const { GoogleGenAI } = require('@google/genai');
const config = require('./config');
const {
	GEMINI_API_KEY,
	ENABLE_NEWS_MONITOR_TEST_MODE,
	MODEL_PROVIDER,
	BRAVE_SEARCH_API_KEY,
	BRAVE_SEARCH_ENDPOINT,
	FORCE_BRAVE_SEARCH,
	GROUNDING_TIMEOUT_MS,
	AZURE_LLM_MODEL,
	OPENROUTER_MODEL,
	CF_AIG_MODEL,
} = config;
const { getGroundingModelName, getGeminiModelName, getGeminiFallbackModelName } = require('./runtimeModels');
const { getAzureAIClient } = require('../inference/azureAiClient');
const { getOpenRouterClient } = require('../inference/openRouterClient');
const { getCloudflareAiClient } = require('../inference/cloudflareAiClient');
const { normalizeUsageMetadata, tokenCostBudgetService } = require('../../lib/tokenUsage');
const sentryService = require('../monitoring/SentryService');
const geminiQuotaManager = require('./geminiQuotaManager');
const llmConcurrencyGate = require('../llm/LlmConcurrencyGate');
const { braveRateLimiter, parseRawBraveRetryDelayMs } = require('./braveRateLimiter');

function isGeminiQuotaError(error) {
	return geminiQuotaManager.isQuotaError(error);
}

/**
 * Error class for non-retryable provider configuration failures.
 * Thrown when an LLM provider returns a known permanent error
 * (e.g., 400 FAILED_PRECONDITION for unsupported location) that
 * should not trigger failover or retry.
 */
class NonRetryableProviderError extends Error {
	/**
	 * @param {string} message - Human-readable error description
	 * @param {object} [originalError] - The original provider error
	 */
	constructor(message, originalError) {
		super(message);
		this.name = 'NonRetryableProviderError';
		/** @type {number|undefined} */
		this.statusCode = originalError?.status || undefined;
		/** @type {string|undefined} */
		this.provider = originalError?.provider || 'gemini';
	}
}

class GenaiClient {
	constructor() {
		this.genAI = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
		this.llmConcurrencyGate = llmConcurrencyGate;
		this.braveRateLimiter = braveRateLimiter;
	}

	_attachBraveFailure(results, failure) {
		if (!failure) {
			return results;
		}
		Object.defineProperty(results, '_searchFailure', {
			value: failure,
			enumerable: false,
			configurable: true,
		});
		return results;
	}

	_createAttemptSignalContext(signal, deadline) {
		if (!Number.isFinite(deadline)) {
			return {
				fetchSignal: signal || null,
				cleanup: () => {},
			};
		}

		const attemptController = new AbortController();
		let onParentAbort = null;
		if (signal) {
			if (signal.aborted) {
				attemptController.abort(signal.reason);
			} else {
				onParentAbort = () => attemptController.abort(signal.reason);
				signal.addEventListener('abort', onParentAbort, { once: true });
			}
		}

		const remainingMs = Math.max(1, deadline - Date.now());
		const deadlineError = new Error('Brave search deadline exceeded');
		deadlineError.code = 'BRAVE_DEADLINE_EXCEEDED';
		deadlineError.status = 504;

		const timer = setTimeout(() => {
			attemptController.abort(deadlineError);
		}, remainingMs);

		return {
			fetchSignal: attemptController.signal,
			cleanup: () => {
				clearTimeout(timer);
				if (signal && onParentAbort) {
					signal.removeEventListener('abort', onParentAbort);
				}
			},
		};
	}

	_cancelResponseBody(res) {
		if (res?.body && typeof res.body.cancel === 'function') {
			Promise.resolve(res.body.cancel()).catch(() => {});
		}
	}

	async _raceWithSignal(promise, fetchSignal) {
		if (!fetchSignal) {
			return promise;
		}
		// Prevent UnhandledPromiseRejection if fetchSignal aborts before or after race settles.
		Promise.resolve(promise).catch(() => {});
		if (fetchSignal.aborted) {
			throw fetchSignal.reason || new Error('Grounding timeout');
		}
		let onAbort;
		const abortPromise = new Promise((_, reject) => {
			onAbort = () => reject(fetchSignal.reason || new Error('Grounding timeout'));
			fetchSignal.addEventListener('abort', onAbort, { once: true });
		});
		try {
			return await Promise.race([promise, abortPromise]);
		} finally {
			fetchSignal.removeEventListener('abort', onAbort);
		}
	}

	async _searchBrave(query, count = 3, signal = null, searchOptions = {}) {
		if (!BRAVE_SEARCH_API_KEY) {
			console.warn('[genaiClient] BRAVE_SEARCH_API_KEY is not set. Returning empty results.');
			if (searchOptions?.requireConfigured) {
				return this._attachBraveFailure([], {
					message: 'BRAVE_SEARCH_API_KEY is not set',
					status: null,
					code: 'BRAVE_NOT_CONFIGURED',
					provider: 'brave-search',
				});
			}
			return [];
		}

		const defaultTimeoutMs = Number.isFinite(GROUNDING_TIMEOUT_MS) && GROUNDING_TIMEOUT_MS > 0
			? GROUNDING_TIMEOUT_MS
			: 30000;
		const deadline = Number.isFinite(searchOptions?.deadline)
			? searchOptions.deadline
			: (!signal ? Date.now() + defaultTimeoutMs : null);
		const maxRetries = Number.isInteger(this.braveRateLimiter?.maxRetries)
			? this.braveRateLimiter.maxRetries
			: 0;

		try {
			const url = new URL(BRAVE_SEARCH_ENDPOINT);
			url.searchParams.append('q', query);
			url.searchParams.append('count', count);

			let response = null;
			let parsedData = null;

			for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
				let retryDelayMs = null;
				let exceededMaxCooldown = false;

				const outcome = await this.braveRateLimiter.schedule(async () => {
					const { fetchSignal, cleanup } = this._createAttemptSignalContext(signal, deadline);
					try {
						if (fetchSignal?.aborted) {
							throw fetchSignal.reason || new Error('Grounding timeout');
						}
						const fetchOptions = {
							method: 'GET',
							headers: {
								'Accept': 'application/json',
								'Accept-Encoding': 'gzip',
								'X-Subscription-Token': BRAVE_SEARCH_API_KEY,
							},
						};
						if (fetchSignal) {
							fetchOptions.signal = fetchSignal;
						}

						const res = await this._raceWithSignal(fetch(url.toString(), fetchOptions), fetchSignal);
						if (res && res.status === 429) {
							const requestedDelayMs = parseRawBraveRetryDelayMs(
								res.headers,
								this.braveRateLimiter.minIntervalMs,
							);
							const maxCooldownMs = this.braveRateLimiter.maxCooldownMs;
							exceededMaxCooldown = Number.isFinite(maxCooldownMs) && requestedDelayMs > maxCooldownMs;
							retryDelayMs = Number.isFinite(maxCooldownMs)
								? Math.min(requestedDelayMs, maxCooldownMs)
								: requestedDelayMs;
							// Record inside the scheduled task before _pump advances to the next waiter.
							this.braveRateLimiter.recordRateLimit(retryDelayMs);
							this._cancelResponseBody(res);
							return { res, data: null };
						}
						if (!res.ok) {
							this._cancelResponseBody(res);
							return { res, data: null };
						}
						if (fetchSignal?.aborted) {
							this._cancelResponseBody(res);
							throw fetchSignal.reason || new Error('Grounding timeout');
						}
						const data = await this._raceWithSignal(res.json(), fetchSignal);
						return { res, data };
					} finally {
						cleanup();
					}
				}, { signal, deadline });

				response = outcome.res;
				parsedData = outcome.data;

				if (response && response.status === 429) {
					const nextAllowedAt = typeof this.braveRateLimiter.getNextAllowedAt === 'function'
						? this.braveRateLimiter.getNextAllowedAt()
						: Date.now() + retryDelayMs;
					const canRetry = attempt < maxRetries
						&& !signal?.aborted
						&& !exceededMaxCooldown
						&& (deadline === null || nextAllowedAt < deadline);
					if (canRetry) {
						console.warn(
							`[genaiClient] Brave Search rate-limited (429); retrying after cooldown (${retryDelayMs}ms, attempt ${attempt + 1}/${maxRetries})`,
						);
						continue;
					}

					const rateLimitError = new Error(
						`Brave Search API failed with status ${response.status}: ${response.statusText || 'Too Many Requests'}`,
					);
					rateLimitError.status = 429;
					rateLimitError.code = 'BRAVE_RATE_LIMITED';
					rateLimitError.provider = 'brave-search';
					throw rateLimitError;
				}

				break;
			}

			if (!response.ok) {
				const httpError = new Error(`Brave Search API failed with status ${response.status}: ${response.statusText}`);
				httpError.status = response.status;
				httpError.code = 'BRAVE_HTTP_ERROR';
				httpError.provider = 'brave-search';
				throw httpError;
			}

			const data = parsedData || {};

			// Parse Brave results
			// Brave structure: { web: { results: [ { title, url, description, profile: { name } } ] } }
			const results = data.web?.results?.map(result => {
				// Prefer the URL hostname. `profile.name` is a human-readable display
				// label ("Reuters", "Medium"), not a domain, and domainQuality
				// classifies on domain strings — passing the display name through made
				// essentially every Brave-sourced result classify as `unknown`.
				let sourceDomain = '';
				if (result.url) {
					try {
						sourceDomain = new URL(result.url).hostname;
					} catch (e) {
						sourceDomain = '';
					}
				}

				return {
					title: result.title || 'Unknown Source',
					snippet: result.description || '',
					url: result.url || '',
					sourceDomain: sourceDomain,
				};
			}) || [];

			return results;
		} catch (error) {
			if (signal?.aborted || (error.code !== 'BRAVE_DEADLINE_EXCEEDED' && (error.name === 'AbortError' || error.message === 'Grounding timeout'))) {
				throw error;
			}
			console.error('[genaiClient] Brave Search error:', error);
			return this._attachBraveFailure([], {
				message: error.message || 'Brave Search failed',
				status: error.status ?? null,
				code: error.code || 'BRAVE_SEARCH_ERROR',
				provider: 'brave-search',
			});
		}
	}

	async _executeBraveSearch(query, maxResults, signal = null, searchOptions = {}) {
		console.debug(`[genaiClient] Performing search with query: "${query}" using Brave Search API`);

		// 1. Get search results from Brave
		const results = await this._searchBrave(query, maxResults, signal, searchOptions);
		const failure = results && results._searchFailure ? results._searchFailure : null;

		// 2. Generate text grounded in these results using LLM
		let searchResultText = '';

		if (results.length > 0) {
			const context = results.map((r, i) => `[${i + 1}] Title: ${r.title}\nSource: ${r.sourceDomain}\nURL: ${r.url}\nSnippet: ${r.snippet}`).join('\n\n');

			searchResultText = context;
		} else {
			searchResultText = 'No search results found.';
		}

		return {
			results,
			totalResults: results.length,
			searchResultText: searchResultText,
			...(failure ? {
				searchFailed: true,
				searchError: failure.message,
				searchErrorStatus: failure.status,
				searchErrorCode: failure.code,
				searchErrorProvider: failure.provider || 'brave-search',
			} : {}),
		};
	}

	async _executeGoogleSearch(query, model, maxResults, textWithCitations, signal = null) {
		console.debug(`[genaiClient] Performing search with query: "${query}" using Google Search Tool (model: "${model}")`);

		const groundingTool = {
			googleSearch: {},
		};

		const toolConfig = {
			tools: [groundingTool],
			temperature: 0.2,
			...(signal ? { abortSignal: signal } : {}),
		};

		if (signal?.aborted) {
			throw signal.reason || new Error('Grounding timeout');
		}

		// Acquire a process-wide LLM concurrency slot so search calls respect
		// the same cross-surface cap as llmCall().
		const releaseGate = await llmConcurrencyGate.acquire({ signal });
		// Recheck abort state immediately after acquire - a caller can release
		// an active slot and abort a queued waiter in the same synchronous turn
		// after _drainOne() removes the waiter's abort listener.
		if (signal?.aborted) {
			releaseGate();
			throw signal.reason || new Error('Grounding timeout');
		}
		// Recheck cooldown after acquire - another queued caller may have
		// observed a 429 and opened the cooldown while we were waiting.
		if (geminiQuotaManager.isCooldownActive()) {
			releaseGate();
			const remainingMs = geminiQuotaManager.getRemainingCooldownMs();
			const error = new Error(`Gemini quota cooldown active (${remainingMs}ms remaining)`);
			error.code = 'GEMINI_QUOTA_EXHAUSTED';
			error.status = 429;
			error.retryDelay = remainingMs;
			throw error;
		}

		let abortCleanup = null;
		let result;
		try {
			geminiQuotaManager.recordRequest();
			let generatePromise = this.genAI.models.generateContent({
				model: model,
				contents: query,
				config: toolConfig,
			});

			if (signal) {
				const abortPromise = new Promise((_, reject) => {
					const onAbort = () => reject(signal.reason || new Error('Grounding timeout'));
					signal.addEventListener('abort', onAbort, { once: true });
					abortCleanup = () => signal.removeEventListener('abort', onAbort);
				});
				generatePromise = Promise.race([generatePromise, abortPromise]);
			}

			result = await generatePromise;
			if (abortCleanup) abortCleanup();
			releaseGate();
		} catch (error) {
			if (abortCleanup) abortCleanup();
			if (isGeminiQuotaError(error)) {
				geminiQuotaManager.triggerQuotaCooldown(error);
			}
			releaseGate();
			throw error;
		}

		// Handle response structure - could be direct or wrapped in response property
		const response = result?.response || result || {};

		console.debug('[genaiClient] search full response usageMetadata: ', response.usageMetadata);

		let searchResultText = response.text || '';

		// Safely access first candidate (result may be unexpected shape)
		const candidate = response?.candidates?.[0];

		// Extract search results from grounding chunks safely (default empty arrays)
		const groundingChunks = candidate?.groundingMetadata?.groundingChunks || [];
		const groundingSupports = candidate?.groundingMetadata?.groundingSupports || [];

		if (textWithCitations) {
			searchResultText = this._addCitations(searchResultText, groundingSupports, groundingChunks);
		}

		// Map to normalized SearchResult objects
		const results = groundingChunks
			.filter(chunk => chunk && chunk.web)
			.map(chunk => {
				const uri = chunk.web.uri || '';
				let sourceDomain = chunk.web.domain;
				if (!sourceDomain && uri) {
					try {
						sourceDomain = new URL(uri).hostname;
					} catch (e) {
						sourceDomain = '';
					}
				}

				return {
					title: chunk.web.title || 'Unknown Source',
					snippet: chunk.web.snippet || '',
					url: uri,
					sourceDomain: sourceDomain || '',
				};
			})
			.slice(0, maxResults);

		return {
			results,
			totalResults: groundingChunks.length,
			searchResultText: searchResultText,
			usage: response?.usageMetadata || null,
			modelUsed: model,
		};
	}

	async search({ query, model = getGroundingModelName(), maxResults = 3, textWithCitations = false, rethrowQuotaErrors = false, signal = null, deadline = null }) {
		if (ENABLE_NEWS_MONITOR_TEST_MODE) {
			console.debug('[genaiClient] News Monitor Test Mode enabled - returning mock search results');
			return {
				results: [
					{
						title: 'Test Article 1',
						snippet: 'This is a snippet from test article 1.',
						url: 'https://example.com/test-article-1',
						sourceDomain: 'example.com',
					},
					{
						title: 'Test Article 2',
						snippet: 'This is a snippet from test article 2.',
						url: 'https://example.com/test-article-2',
						sourceDomain: 'example.com',
					},
				],
				totalResults: 2,
				searchResultText: 'Mock search results for testing purposes.',
			};
		}

		if (signal?.aborted) {
			throw signal.reason || new Error('Grounding timeout');
		}

		if (await tokenCostBudgetService.isBudgetExceededAsync()) {
			console.warn('[genaiClient] Daily token cost budget exceeded. Falling back to Brave Search for grounding.');
			return this._executeBraveSearch(query, maxResults, signal, { deadline, requireConfigured: true });
		}

		// Logic: Force Brave -> Google -> Fallback Brave
		// Access FORCE_BRAVE_SEARCH dynamically from config object
		if (FORCE_BRAVE_SEARCH) {
			return this._executeBraveSearch(query, maxResults, signal, { deadline, requireConfigured: true });
		}

		if (geminiQuotaManager.isCooldownActive()) {
			// Callers passing rethrowQuotaErrors (such as geminiPriceService or news
			// analyzer) require structured LLM completion/price extraction that raw web
			// search cannot fulfill. They manage their own backoff loops and fail-open
			// policies, so they deliberately bypass Brave Search fallback and rethrow
			// 429 immediately. Thus, braveFallbacksDuringCooldown accurately records
			// only paths where Brave Search fallback was actually executed.
			if (rethrowQuotaErrors) {
				const remainingMs = geminiQuotaManager.getRemainingCooldownMs();
				const error = new Error(`Gemini quota cooldown active (${remainingMs}ms remaining)`);
				error.code = 'GEMINI_QUOTA_EXHAUSTED';
				error.status = 429;
				error.retryDelay = remainingMs;
				throw error;
			}
			geminiQuotaManager.recordBraveFallbackDuringCooldown();
			console.warn('[genaiClient] Gemini process quota cooldown active. Falling back immediately to Brave Search.');
			return this._executeBraveSearch(query, maxResults, signal, { deadline, requireConfigured: true });
		}

		// Tracks whether quota exhaustion (rather than an empty result set or a
		// non-quota error) is what actually selected the Brave fallback, so the
		// first quota-triggered fallback is counted too (#718).
		let braveFallbackCausedByQuota = false;
		let googleSearchFailed = false;

		try {
			const googleResult = await this._executeGoogleSearch(query, model, maxResults, textWithCitations, signal);
			if (googleResult.results && googleResult.results.length > 0) {
				return googleResult;
			}
			console.warn('[genaiClient] Google Search returned no results. Falling back to Brave Search.');
		} catch (error) {
			googleSearchFailed = true;
			const isGateTimeout = error?.code === 'LLM_GATE_TIMEOUT';
			if (!isGateTimeout && (signal?.aborted || error.name === 'AbortError' || error.message === 'Grounding timeout' || (typeof error.message === 'string' && error.message.includes('timeout')))) {
				throw error;
			}
			if (isGeminiQuotaError(error)) {
				// _executeGoogleSearch triggers the cooldown before releasing its
				// gate slot so queued waiters observe it immediately; avoid
				// double-counting the same rejection in triggersTotal (#718).
				if (!geminiQuotaManager.recordedQuotaErrors?.has?.(error)) {
					geminiQuotaManager.triggerQuotaCooldown(error);
				}
				braveFallbackCausedByQuota = true;
			}
			if (rethrowQuotaErrors && isGeminiQuotaError(error)) {
				throw error;
			}
			console.warn(`[genaiClient] Google Search failed: ${error.message}. Falling back to Brave Search.`);
		}

		if (signal?.aborted) {
			throw signal.reason || new Error('Grounding timeout');
		}

		// Fallback to Brave
		if (braveFallbackCausedByQuota) {
			geminiQuotaManager.recordBraveFallbackDuringCooldown();
		}
		return this._executeBraveSearch(query, maxResults, signal, { deadline, requireConfigured: googleSearchFailed });
	}

	/**
	 * Check if a Gemini API error is a non-retryable configuration/precondition failure.
	 * 4xx errors (except 429 rate-limit) indicate permanent provider config issues
	 * that should not trigger retry or failover.
	 * @param {Error} error - The raw error from the Gemini SDK
	 * @returns {boolean}
	 */
	_isNonRetryableGeminiError(error) {
		if (!error) {
			return false;
		}
		const status = Number(error.status);
		if (status >= 400 && status < 500 && status !== 429) {
			return true;
		}
		const errorMessage = String(error.message || '').toUpperCase();
		return (
			errorMessage.includes('FAILED_PRECONDITION')
			|| errorMessage.includes('PERMISSION_DENIED')
			|| errorMessage.includes('NOT_FOUND')
			|| (errorMessage.includes('400') && errorMessage.includes('LOCATION'))
		);
	}

	async llmCall({ prompt, context = {}, opts = {} }) {
		const { model = getGeminiModelName(), temperature = 0.2, signal } = opts;

		if (signal?.aborted) {
			throw signal.reason || new Error('Grounding timeout');
		}

		if (geminiQuotaManager.isCooldownActive()) {
			const remainingMs = geminiQuotaManager.getRemainingCooldownMs();
			const error = new Error(`Gemini quota cooldown active (${remainingMs}ms remaining)`);
			error.code = 'GEMINI_QUOTA_EXHAUSTED';
			error.status = 429;
			error.retryDelay = remainingMs;
			throw error;
		}

		// Acquire a process-wide LLM concurrency slot before contacting the
		// provider. Shed / queue-timeout failures are typed errors callers
		// catch and fail-open into the un-enriched path.
		const releaseGate = await llmConcurrencyGate.acquire({
			timeoutMs: opts.gateTimeoutMs,
			signal,
		});
		// Recheck abort state immediately after acquire - a caller can release
		// an active slot and abort a queued waiter in the same synchronous turn
		// after _drainOne() removes the waiter's abort listener.
		if (signal?.aborted) {
			releaseGate();
			throw signal.reason || new Error('Grounding timeout');
		}
		// Recheck cooldown after acquire - another queued caller may have
		// observed a 429 and opened the cooldown while we were waiting.
		if (geminiQuotaManager.isCooldownActive()) {
			releaseGate();
			const remainingMs = geminiQuotaManager.getRemainingCooldownMs();
			const error = new Error(`Gemini quota cooldown active (${remainingMs}ms remaining)`);
			error.code = 'GEMINI_QUOTA_EXHAUSTED';
			error.status = 429;
			error.retryDelay = remainingMs;
			throw error;
		}

		let abortCleanup = null;
		try {
			geminiQuotaManager.recordRequest();
			let generatePromise = this.genAI.models.generateContent({
				model,
				contents: prompt,
				config: {
					maxOutputTokens: opts.maxTokens !== undefined ? opts.maxTokens : null,
					temperature,
					...(signal ? { abortSignal: signal } : {}),
				},
				context,
			});

			if (signal) {
				const abortPromise = new Promise((_, reject) => {
					const onAbort = () => reject(signal.reason || new Error('Grounding timeout'));
					signal.addEventListener('abort', onAbort, { once: true });
					abortCleanup = () => signal.removeEventListener('abort', onAbort);
				});
				generatePromise = Promise.race([generatePromise, abortPromise]);
			}

			const response = await generatePromise;
			if (abortCleanup) abortCleanup();
			if (releaseGate) releaseGate();

			// Handle response structure - could be direct or wrapped in response property
			const result = response?.response || response || {};
			const usage = normalizeUsageMetadata(result.usageMetadata);

			// Prefer the text() helper if available (can be a function or property)
			let text = '';
			console.debug('[genaiClient] llmCall result candidates: ', result.candidates?.[0]);
			console.debug('[genaiClient] llmCall full response usageMetadata: ', result.usageMetadata);

			if (result) {
				// Try text() as a function first
				if (typeof result.text === 'function') {
					text = result.text();
				} else if (typeof result.text === 'string') {
					text = result.text;
				} else if (result.candidates && result.candidates[0]) {
					// attempt to find text in candidate structure
					const cand = result.candidates[0];
					if (cand.content && Array.isArray(cand.content.parts) && cand.content.parts[0] && cand.content.parts[0].text) {
						text = cand.content.parts[0].text;
						console.debug('[genaiClient] extracted text via candidate.content.parts: ', text);
					} else if (cand.content && Array.isArray(cand.content) && cand.content[0] && cand.content[0].text) {
						text = cand.content[0].text;
						console.debug('[genaiClient] extracted text via candidate.content[0].text: ', text);
					} else if (cand.output && Array.isArray(cand.output) && cand.output[0] && cand.output[0].text) {
						text = cand.output[0].text;
						console.debug('[genaiClient] extracted text via candidate.output: ', text);
					}
				}
			}

			console.debug('[genaiClient] llmCall success');

			return {
				text,
				citations: context.citations || [],
				usage,
			};
		} catch (error) {
			if (abortCleanup) abortCleanup();
			if (isGeminiQuotaError(error)) {
				geminiQuotaManager.triggerQuotaCooldown(error);
			}
			if (releaseGate) releaseGate();
			if (signal?.aborted || error.name === 'AbortError' || error.message === 'Grounding timeout' || (typeof error.message === 'string' && error.message.includes('timeout'))) {
				throw error;
			}
			if (this._isNonRetryableGeminiError(error)) {
				throw new NonRetryableProviderError(
					`LLM provider configuration error: ${error.message}`,
					{ ...error, provider: 'gemini' },
				);
			}
			const wrappedError = new Error(`LLM call failed: ${error.message}`);
			if (isGeminiQuotaError(error)) {
				geminiQuotaManager.markQuotaErrorCounted(wrappedError);
			}
			throw wrappedError;
		}
	}

	/**
         * Helper to switch between Gemini, Azure LLM, and OpenRouter based on configuration and availability.
         * Priority: Gemini -> Azure -> OpenRouter
         * @param {object} params
         * @param {string} params.systemPrompt - System prompt
         * @param {string} params.userPrompt - User prompt
         * @param {object} params.context - Context (citations) for Gemini
         * @param {object} params.opts - Options (model, temperature) for Gemini
         * @returns {Promise<{text: string, citations: Array}>} Response text and citations
         */
	async llmCallv2({ systemPrompt, userPrompt, context = {}, opts = {} }) {
		if (await tokenCostBudgetService.isBudgetExceededAsync()) {
			const error = new Error('Daily token cost budget exceeded');
			error.code = 'TOKEN_BUDGET_EXCEEDED';
			error.status = 429;
			throw error;
		}

		let lastError;
		const geminiModelName = getGeminiModelName();

		// 1. Try Gemini
		if (MODEL_PROVIDER === 'gemini' && geminiModelName) {
			try {
				// Previous calls were like: prompt = `${systemPrompt}\n\n${userPrompt}`.
				const startTime = Date.now();
				const combinedPrompt = `${systemPrompt}\n\n${userPrompt}`;
				const modelUsed = opts.model || geminiModelName || getGeminiFallbackModelName();
				console.debug('[GenaiClient] Attempting Gemini LLM call');
				const response = await this.llmCall({
					prompt: combinedPrompt,
					context,
					opts,
				});
				const durationMs = Date.now() - startTime;
				sentryService.captureLlmMetric({
					model: modelUsed,
					inputTokens: response.usage?.inputTokens || 0,
					outputTokens: response.usage?.outputTokens || 0,
					durationMs,
				});

				return {
					...response,
					modelUsed,
				};
			} catch (error) {
				if (
					error instanceof NonRetryableProviderError
					|| error?.code === 'LLM_GATE_ABORTED'
					|| opts.signal?.aborted
					|| error?.name === 'AbortError'
					|| error?.message === 'Grounding timeout'
				) {
					if (error instanceof NonRetryableProviderError) {
						console.warn('[GenaiClient] Gemini non-retryable provider error, skipping failover:', error.message);
					}
					throw error;
				}
				console.warn('[GenaiClient] Gemini call failed, attempting failover:', error.message);
				lastError = error;
			}
		} else {
			console.debug('[GenaiClient] GEMINI_MODEL_NAME not defined, skipping Gemini');
		}

		// 2. Try Azure
		if (MODEL_PROVIDER === 'azure') {
			try {
				const azureClient = getAzureAIClient();
				if (azureClient.validate()) {
					const startTime = Date.now();
					console.debug('[GenaiClient] Attempting Azure AI Client');
					const { text, usage } = await azureClient.chatCompletion(systemPrompt, userPrompt, opts);
					const durationMs = Date.now() - startTime;
					const usageNorm = normalizeUsageMetadata(usage);
					sentryService.captureLlmMetric({ model: AZURE_LLM_MODEL || 'azure-llm', inputTokens: usageNorm?.inputTokens || 0, outputTokens: usageNorm?.outputTokens || 0, durationMs });
					return {
						text,
						citations: context.citations || [],
						usage: usageNorm,
						modelUsed: AZURE_LLM_MODEL || 'azure-llm',
					};
				} else {
					console.debug('[GenaiClient] Azure AI Client not configured, skipping');
				}
			} catch (error) {
				if (opts.signal?.aborted || error.name === 'AbortError' || error.name === 'AbortSignalError' || error.message === 'Grounding timeout' || (typeof error.message === 'string' && error.message.includes('timeout'))) {
					throw error;
				}
				console.warn('[GenaiClient] Azure call failed, attempting failover:', error.message);
				lastError = error;
			}
		}

		// 3. Try OpenRouter
		if (MODEL_PROVIDER === 'openrouter') {
			try {
				const openRouterClient = getOpenRouterClient();
				if (openRouterClient.validate()) {
					const startTime = Date.now();
					console.debug('[GenaiClient] Attempting OpenRouter Client');
					const { text, usage } = await openRouterClient.chatCompletion(systemPrompt, userPrompt, opts);
					const durationMs = Date.now() - startTime;
					const usageNorm = normalizeUsageMetadata(usage);
					sentryService.captureLlmMetric({ model: OPENROUTER_MODEL || 'openrouter-model', inputTokens: usageNorm?.inputTokens || 0, outputTokens: usageNorm?.outputTokens || 0, durationMs });
					return {
						text,
						citations: context.citations || [],
						usage: usageNorm,
						modelUsed: OPENROUTER_MODEL || 'openrouter-model',
					};
				} else {
					console.debug('[GenaiClient] OpenRouter Client not configured, skipping');
				}
			} catch (error) {
				if (opts.signal?.aborted || error.name === 'AbortError' || error.name === 'AbortSignalError' || error.message === 'Grounding timeout' || (typeof error.message === 'string' && error.message.includes('timeout'))) {
					throw error;
				}
				console.warn('[GenaiClient] OpenRouter call failed:', error.message);
				lastError = error;
			}
		}

		// 4. Try Cloudflare AI Gateway
		if (MODEL_PROVIDER === 'cloudflare') {
			try {
				const cfClient = getCloudflareAiClient();
				if (cfClient.validate()) {
					const startTime = Date.now();
					console.debug('[GenaiClient] Attempting Cloudflare AI Gateway Client');
					const { text, usage } = await cfClient.chatCompletion(systemPrompt, userPrompt, opts);
					const durationMs = Date.now() - startTime;
					const usageNorm = normalizeUsageMetadata(usage);
					sentryService.captureLlmMetric({ model: CF_AIG_MODEL || 'cloudflare-aig', inputTokens: usageNorm?.inputTokens || 0, outputTokens: usageNorm?.outputTokens || 0, durationMs });
					return {
						text,
						citations: context.citations || [],
						usage: usageNorm,
						modelUsed: CF_AIG_MODEL || 'cloudflare-aig',
					};
				} else {
					console.debug('[GenaiClient] Cloudflare AI Gateway not configured, skipping');
				}
			} catch (error) {
				if (opts.signal?.aborted || error.name === 'AbortError' || error.name === 'AbortSignalError' || error.message === 'Grounding timeout' || (typeof error.message === 'string' && error.message.includes('timeout'))) {
					throw error;
				}
				console.warn('[GenaiClient] Cloudflare AI Gateway call failed:', error.message);
				lastError = error;
			}
		}

		// If we reach here, all configured providers failed
		const finalError = new Error(`All LLM providers failed. Last error: ${lastError ? lastError.message : 'No providers configured'}`);
		if (
			lastError?.code === 'GEMINI_QUOTA_EXHAUSTED'
			|| lastError?.code === 'LLM_GATE_SHED'
			|| lastError?.code === 'LLM_GATE_TIMEOUT'
			|| lastError?.code === 'LLM_GATE_ABORTED'
		) {
			finalError.code = lastError.code;
			if (lastError.status !== undefined) finalError.status = lastError.status;
			if (lastError.shed) finalError.shed = true;
			if (lastError.timedOut) finalError.timedOut = true;
		} else if (lastError && isGeminiQuotaError(lastError)) {
			geminiQuotaManager.markQuotaErrorCounted(finalError);
		}
		throw finalError;
	}

	_addCitations(text, supports, chunks) {
		// Sort supports by end_index in descending order to avoid shifting issues when inserting.
		const sortedSupports = [...supports].sort(
			(a, b) => (b.segment?.endIndex ?? 0) - (a.segment?.endIndex ?? 0),
		);

		for (const support of sortedSupports) {
			const endIndex = support.segment?.endIndex;
			if (endIndex === undefined || !support.groundingChunkIndices?.length) {
				continue;
			}

			const citationLinks = support.groundingChunkIndices
				.map(i => {
					const uri = chunks[i]?.web?.uri;
					if (uri) {
						return `[${i + 1}](${uri})`;
					}
					return null;
				})
				.filter(Boolean);

			if (citationLinks.length > 0) {
				const citationString = citationLinks.join(', ');
				text = text.slice(0, endIndex) + citationString + text.slice(endIndex);
			}
		}

		return text;
	}
}

module.exports = new GenaiClient();
module.exports.NonRetryableProviderError = NonRetryableProviderError;
module.exports.GenaiClient = GenaiClient;
