const {
	GROUNDING_MAX_SOURCES,
	GROUNDING_TIMEOUT_MS,
	GROUNDING_MAX_LENGTH,
	NEWS_ANALYSIS_SYSTEM_PROMPT,
} = require('./config');
const { getGroundingModelName, getGeminiModelName } = require('./runtimeModels');
const gemini = require('./gemini');
const genaiClient = require('./genaiClient');
const { getPromptService, PromptKeys } = require('../prompts');
const metrics = require('./metrics');
const sentryService = require('../monitoring/SentryService');
const { deriveAssetContext, deriveCleanSearchQuery } = require('../tradingview/parseTradingViewSignal');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const { registerGlobalUsage, tokenCostBudgetService } = require('../../lib/tokenUsage');
const { CircuitBreaker } = require('../../lib/circuitBreaker');

const geminiCircuitBreaker = new CircuitBreaker({ name: 'gemini' });
const promptService = getPromptService();
const coalescedSearches = new Map();

function startSearch({ searchQuery, maxSources, signal, timeoutMs }) {
	return genaiClient.search({
		query: searchQuery,
		model: getGroundingModelName(),
		maxResults: maxSources,
		signal,
		timeoutMs,
		...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { deadline: Date.now() + timeoutMs } : {}),
	});
}

function getCoalescedSearch({ assetContext, searchQuery, maxSources, signal, timeoutMs, promptType, coalesceWindowMs }) {
	const canCoalesce = promptType === 'ALERT_ENRICHMENT'
		&& assetContext?.assetClass === 'stock'
		&& coalesceWindowMs > 0;
	if (!canCoalesce) {
		return { promise: startSearch({ searchQuery, maxSources, signal, timeoutMs }), shared: false };
	}

	const normalizedQuery = (searchQuery || '').trim().toLowerCase();
	const symbol = (assetContext?.symbol || '').trim().toUpperCase();
	const key = `${getGroundingModelName()}:${maxSources}:stock:${symbol || 'query'}:${normalizedQuery}`;
	const now = Date.now();
	const existing = coalescedSearches.get(key);
	if (existing && now - existing.createdAt <= coalesceWindowMs) {
		metrics.recordCoalescingHit();
		return { promise: existing.promise, shared: true };
	}

	const entry = {
		createdAt: now,
		promise: startSearch({ searchQuery, maxSources, signal, timeoutMs }),
	};
	coalescedSearches.set(key, entry);
	metrics.recordCoalescingMiss();
	entry.promise.catch(() => {
		if (coalescedSearches.get(key) === entry) {
			coalescedSearches.delete(key);
			metrics.recordCoalescingFailure();
		}
	});
	return { promise: entry.promise, shared: false };
}

function getCoalescingStatus() {
	const windowMs = getRuntimeConfig().ALERT_GROUNDING_COALESCE_MS;
	if (!(windowMs > 0)) {
		coalescedSearches.clear();
	}
	const now = Date.now();
	for (const [key, entry] of coalescedSearches) {
		if (now - entry.createdAt > windowMs) coalescedSearches.delete(key);
	}
	return {
		enabled: windowMs > 0,
		windowMs,
		activeEntries: coalescedSearches.size,
		...metrics.getCoalescingSnapshot(),
	};
}

/**
 * Derives a search query from alert text using an LLM
 * @param {string} alertText - Raw alert text
 * @param {object} options - Optional parameters
 * @returns {Promise<string>} Optimized search query
 */
async function deriveSearchQuery(alertText, opts = {}) {
	if (tokenCostBudgetService.isBudgetExceeded()) {
		console.warn('[Grounding] Daily token cost budget exceeded, returning raw alert text as search query');
		return alertText;
	}

	const attempt = typeof geminiCircuitBreaker.acquireAttempt === 'function'
		? geminiCircuitBreaker.acquireAttempt()
		: { allowed: geminiCircuitBreaker.canExecute(), token: geminiCircuitBreaker.isHalfOpen() ? Symbol('probe') : null };
	if (!attempt.allowed) {
		console.warn('[Grounding] Gemini circuit breaker is unavailable, falling back to raw alert text');
		return alertText;
	}
	const probeToken = attempt.token;

	try {
		const { systemPrompt, userPrompt } = await promptService.getChatPrompt(
			PromptKeys.SEARCH_QUERY_DERIVATION,
			{ alertText },
		);
		console.debug('Deriving search query with prompt: ', userPrompt);
		const response = await genaiClient.llmCallv2({
			systemPrompt,
			userPrompt,
			opts: { temperature: opts.temperature, signal: opts.signal },
		});

		if (response && response.usage) {
			const effectiveModel = response.modelUsed || getGeminiModelName() || 'gemini';
			registerGlobalUsage(response.usage, effectiveModel);
			if (opts.tokenUsage) {
				opts.tokenUsage.addUsage(response.usage, effectiveModel);
			}
		}

		if (!response || !response.text) {
			throw new Error('Invalid response from LLM');
		}

		geminiCircuitBreaker.recordSuccess(probeToken);
		return response.text;
	} catch (error) {
		console.warn('[Grounding] Query derivation failed:', error.message);
		const isGateRejected = error?.code === 'LLM_GATE_SHED'
			|| error?.code === 'LLM_GATE_TIMEOUT'
			|| error?.code === 'LLM_GATE_ABORTED'
			|| Boolean(error?.shed)
			|| Boolean(error?.timedOut);
		if (!opts.signal?.aborted && !isGateRejected) {
			geminiCircuitBreaker.recordFailure(error, probeToken);
		} else if (probeToken) {
			geminiCircuitBreaker.releaseProbe(probeToken);
		}
		// Fall back to truncated alert text
		return alertText;
	}
}

function getEffectiveGroundingMaxLength() {
	return getRuntimeConfig().GROUNDING_MAX_LENGTH;
}

/**
 * Main grounding flow: derive query, collect evidence, generate summary
 * @param {string} text - Alert text to ground
 * @param {object} options - Optional parameters
 * @returns {Promise<GeminiResponse>} Summary with citations
 */
async function groundAlert({ text, options = {} }) {
	if (tokenCostBudgetService.isBudgetExceeded()) {
		console.warn('[Grounding] Daily token cost budget exceeded, returning ungrounded alert fallback');
		return {
			text,
			sentiment: 'NEUTRAL',
			sentiment_score: 0,
			insights: [],
			sources: [],
			confidence: 0.5,
			budgetExceeded: true,
		};
	}

	const runtimeConfig = getRuntimeConfig();
	const {
		maxSources = runtimeConfig.GROUNDING_MAX_SOURCES,
		timeoutMs = runtimeConfig.GROUNDING_TIMEOUT_MS,
		preserveLanguage = true,
		maxLength = getEffectiveGroundingMaxLength(),
		promptType = 'ALERT_ENRICHMENT',
		tokenUsage,
	} = options;

	const startTime = Date.now();
	const systemPromptOverride = promptType === 'NEWS_ANALYSIS'
		? NEWS_ANALYSIS_SYSTEM_PROMPT
		: undefined;

	const attempt = typeof geminiCircuitBreaker.acquireAttempt === 'function'
		? geminiCircuitBreaker.acquireAttempt()
		: { allowed: geminiCircuitBreaker.canExecute(), token: geminiCircuitBreaker.isHalfOpen?.() ? Symbol('probe') : null };
	if (!attempt.allowed) {
		const cbError = new Error('Grounding failed: Gemini circuit breaker is OPEN');
		cbError.category = 'circuit_breaker_open';
		cbError.status = 503;
		metrics.recordFailure('circuit_breaker_open', cbError, promptType);
		throw cbError;
	}
	const probeToken = attempt.token;

	let currentPhase = 'search';
	const controller = new AbortController();
	const signal = controller.signal;

	let timeoutId;
	const timeoutPromise = new Promise((_, reject) => {
		timeoutId = setTimeout(() => {
			controller.abort(new Error('Grounding timeout'));
			reject(new Error('Grounding timeout'));
		}, timeoutMs);
	});

	try {
		const assetContext = deriveAssetContext(text);
		const searchQuery = deriveCleanSearchQuery(text) || text;

		// 1. Search for evidence using clean query with bounded timeout & signal
		const coalescedSearch = getCoalescedSearch({
			assetContext,
			searchQuery,
			maxSources,
			signal,
			timeoutMs,
			promptType,
			coalesceWindowMs: runtimeConfig.ALERT_GROUNDING_COALESCE_MS,
		});
		let searchResponse;
		let ownsSearchUsage = !coalescedSearch.shared;
		try {
			searchResponse = await Promise.race([coalescedSearch.promise, timeoutPromise]);
		} catch (searchError) {
			if (!coalescedSearch.shared || signal.aborted) throw searchError;
			const remainingSearchMs = Math.max(1, timeoutMs - (Date.now() - startTime));
			searchResponse = await Promise.race([
				startSearch({ searchQuery, maxSources, signal, timeoutMs: remainingSearchMs }),
				timeoutPromise,
			]);
			ownsSearchUsage = true;
		}

		const { results: searchResults, totalResults, searchResultText, usage: searchUsage, modelUsed: searchModelUsed } = searchResponse;

		if (ownsSearchUsage && searchUsage) {
			const effectiveSearchModel = searchModelUsed || getGroundingModelName() || 'gemini';
			registerGlobalUsage(searchUsage, effectiveSearchModel);
			if (tokenUsage) {
				tokenUsage.addUsage(searchUsage, effectiveSearchModel);
			}
		}
		console.debug(`[Grounding] Retrieved ${searchResults.length}/${totalResults} search results for query: ${searchQuery}`);

		// 2. Generate enriched alert with remaining timeout budget
		currentPhase = 'generation';
		const remainingMs = Math.max(0, timeoutMs - (Date.now() - startTime));

		const generationPromise = gemini.generateEnrichedAlert({
			text: text,
			searchResults,
			searchResultText,
			options: {
				preserveLanguage,
				maxLength,
				systemPrompt: systemPromptOverride,
				tokenUsage,
				assetContext,
				signal,
				timeoutMs: remainingMs,
			},
		});

		const result = await Promise.race([
			generationPromise,
			timeoutPromise,
		]);

		clearTimeout(timeoutId);

		const response = {
			...result,
			sources: searchResults,
			truncated: text.length > 4000,
			...(assetContext ? {
				symbol: assetContext.symbol,
				exchange: assetContext.exchange,
				assetClass: assetContext.assetClass,
			} : {}),
		};

		geminiCircuitBreaker.recordSuccess(probeToken);
		metrics.recordSuccess(Date.now() - startTime, promptType);
		return response;
	} catch (error) {
		clearTimeout(timeoutId);
		if (error && (error.category === 'circuit_breaker_open' || error.code === 'LLM_GATE_SHED' || error.code === 'LLM_GATE_TIMEOUT' || error.code === 'LLM_GATE_ABORTED' || error.shed || error.timedOut)) {
			if (probeToken) {
				geminiCircuitBreaker.releaseProbe(probeToken);
			}
			if (error.code === 'LLM_GATE_SHED' || error.code === 'LLM_GATE_TIMEOUT' || error.shed || error.timedOut) {
				metrics.recordFailure('error', error, promptType);
			}
			throw error;
		}
		const isTimeout = error.message === 'Grounding timeout' ||
			error.name === 'AbortError' ||
			signal.aborted ||
			(typeof error.message === 'string' && error.message.includes('timeout'));

		if (isTimeout) {
			const phaseError = new Error(`Grounding ${currentPhase} timeout`);
			geminiCircuitBreaker.recordFailure(phaseError, probeToken);
			metrics.recordFailure('timeout', phaseError, promptType);
			sentryService.captureRuntimeError({
				channel: 'grounding',
				error: phaseError,
				feature: 'gemini-grounding',
				extra: { phase: currentPhase, promptType, timeoutMs },
			});
			throw new Error('Grounding timeout');
		}

		geminiCircuitBreaker.recordFailure(error, probeToken);
		metrics.recordFailure('error', error, promptType);
		throw new Error(`Grounding failed: ${error.message}`);
	}
}

module.exports = {
	groundAlert,
	deriveSearchQuery,
	getCoalescingStatus,
	getCircuitBreakerStatus: () => geminiCircuitBreaker.getStatus(),
	_getCircuitBreakerForTesting: () => geminiCircuitBreaker,
	_resetForTesting: () => {
		coalescedSearches.clear();
		geminiCircuitBreaker.reset();
	},
};
