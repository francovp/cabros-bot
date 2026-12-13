const genaiClient = require('./genaiClient');
const { NonRetryableProviderError } = genaiClient;
const { validateGeminiResponse } = require('../../lib/validation');
const {
	ENABLE_NEWS_MONITOR_TEST_MODE,
	GROUNDING_MAX_LENGTH,
} = require('./config');
const { getGroundingModelName, getGeminiModelName, getGeminiFallbackModelName } = require('./runtimeModels');
const { EventCategory } = require('../../controllers/webhooks/handlers/newsMonitor/constants');
const { getPromptService, PromptKeys } = require('../prompts');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const { registerGlobalUsage, tokenCostBudgetService } = require('../../lib/tokenUsage');
const { createGroundingSearchError } = require('./geminiQuotaManager');
const { createSentimentScoreWindow } = require('./sentimentDistribution');

const promptService = getPromptService();

function usesGeminiModelProvider() {
	const provider = typeof process.env.MODEL_PROVIDER === 'string'
		? process.env.MODEL_PROVIDER.trim().toLowerCase()
		: '';
	return provider === '' || provider === 'gemini';
}

function getEffectiveGroundingMaxLength() {
	return getRuntimeConfig().GROUNDING_MAX_LENGTH;
}

function getLanguageDirective(preserveLanguage) {
	return preserveLanguage
		? 'Respond in the same language as the Alert text.'
		: '';
}

function buildContextPrompt(searchResults = []) {
	return searchResults.length > 0
		? `\n\nContext from verified sources:\n${searchResults
			.map(result => `- ${result.title}\n  ${result.snippet}`)
			.join('\n')}`
		: '';
}

function buildContextSnippet(searchResultText = '') {
	return searchResultText
		? `\n\nAdditional context for the sources:\n${searchResultText}`
		: '';
}

const SETUP_TYPES = new Set([
	'breakout',
	'mean_reversion',
	'trend_continuation',
	'reversal',
]);

const STRUCTURAL_KEYWORDS_REGEX = /\b(trend|tendencia|uptrend|downtrend|alcista|bajista|breakout|ruptura|revers|mean[-_\s]?reversion|support|soporte|resistance|resistencia|range|rango|channel|canal|pullback|consolidat|momentum|bounce|rebote|structure|estructura|moving\s+average|promedio\s+m[oó]vil|rsi|macd|bollinger|atr|volatility|volatilidad|level|nivel|pivot)\b/i;

function hasStructuralEvidenceInSources(sources) {
	if (!Array.isArray(sources) || sources.length === 0) {
		return false;
	}
	return sources.some(source => {
		if (!source) return false;
		if (typeof source === 'string') {
			return STRUCTURAL_KEYWORDS_REGEX.test(source);
		}
		const text = [
			source.title,
			source.snippet,
			source.text,
			source.content,
			source.description,
			source.summary,
		].filter(Boolean).join(' ');
		return STRUCTURAL_KEYWORDS_REGEX.test(text);
	});
}

function parseOptionalRiskValue(value) {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value;
	}

	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed ? trimmed : undefined;
	}

	return undefined;
}

function parseOptionalSetupType(value) {
	if (typeof value !== 'string') {
		return undefined;
	}

	const normalized = value.trim().toLowerCase();
	return SETUP_TYPES.has(normalized) ? normalized : undefined;
}

const PRICE_CURRENCY_PATTERN = /^[A-Z]{2,5}$/;

// Normalize current_price to a finite, strictly-positive number. Strings that
// already encode a clean positive finite number (e.g. "3240.51") are accepted;
// everything else — null, NaN, negatives, zero, boolean, objects, arrays — is
// silently dropped so a malformed response can never persist a wrong price.
// Re-introduced by GH-599 / CB-XXX: alert-enrichment prompt now asks the model
// for an optional `current_price` sourced from grounded snippets; this guard
// keeps it from leaking into R:R math, outcome eligibility, and storage.
function parseOptionalCurrentPrice(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		return value;
	}

	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (!trimmed) {
			return undefined;
		}
		const numeric = Number(trimmed);
		return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
	}

	return undefined;
}

// Currency must be a short ISO-4217-style uppercase code (USD, USDT, USDC, EUR, …).
// Anything else — lowercase, mixed case with whitespace, free-form text — is dropped.
function parseOptionalPriceCurrency(value, hasCurrentPrice) {
	if (!hasCurrentPrice || typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim().toUpperCase();
	return PRICE_CURRENCY_PATTERN.test(trimmed) ? trimmed : undefined;
}

const MAX_TECHNICAL_LEVELS_PER_SIDE = 6;
const ZERO_SOURCE_SENTIMENT_SCORE_CAP = 0.55;
const MAX_SENTIMENT_SCORE_EVIDENCE_LENGTH = 240;

/**
 * Sentiment saturation telemetry (issue #1031).
 *
 * Process-local early warning: a restart clears the window, so it stays silent
 * until it holds enough fresh observations. The durable view of the same signal
 * is `enrichment.sentimentCalibration` in `GET /api/alerts/summary`.
 *
 * Fail-open by construction — a saturated window only produces a log line and
 * can never block enrichment or notification delivery.
 */
const sentimentScoreWindow = createSentimentScoreWindow();
let lastSentimentSaturationWarningAtMs = 0;

// Suppresses repeats for an hour: re-warning on every alert would flood the
// log during exactly the condition the operator needs to read. A recovery
// always logs, because that state change is what closes the incident.
const SENTIMENT_SATURATION_WARNING_COOLDOWN_MS = 60 * 60 * 1000;

function observeSentimentScore(sentimentScore) {
	try {
		sentimentScoreWindow.record(sentimentScore);

		const report = sentimentScoreWindow.snapshot();
		if (!report.saturated) {
			if (lastSentimentSaturationWarningAtMs !== 0) {
				lastSentimentSaturationWarningAtMs = 0;
				console.log('[Gemini] Sentiment score distribution recovered', JSON.stringify({
					sampleCount: report.sampleCount,
					spread: report.spread,
					bucketCount: report.bucketCount,
				}));
			}
			return;
		}

		const now = Date.now();
		if (now - lastSentimentSaturationWarningAtMs < SENTIMENT_SATURATION_WARNING_COOLDOWN_MS) {
			return;
		}
		lastSentimentSaturationWarningAtMs = now;
		console.warn('[Gemini] Sentiment score distribution looks saturated; score cannot rank alerts', JSON.stringify({
			reason: report.reason,
			sampleCount: report.sampleCount,
			distinctValueCount: report.distinctValueCount,
			bucketCount: report.bucketCount,
			min: report.min,
			max: report.max,
			p10: report.p10,
			p50: report.p50,
			p90: report.p90,
			spread: report.spread,
			topBandCount: report.topBandCount,
			topBandShare: report.topBandShare,
			buckets: report.buckets,
		}));
	} catch (error) {
		console.warn('[Gemini] Sentiment score distribution observation failed:', error.message);
	}
}

function getSentimentScoreDistribution() {
	try {
		return sentimentScoreWindow.snapshot();
	} catch (error) {
		console.warn('[Gemini] Sentiment score distribution snapshot failed:', error.message);
		return null;
	}
}

function resetSentimentScoreDistribution() {
	sentimentScoreWindow.reset();
	lastSentimentSaturationWarningAtMs = 0;
}

// Validates one raw level entry: finite numbers and non-empty strings are kept as-is,
// everything else (objects, arrays, blanks, NaN) is dropped so no fabricated structure persists.
function parseTechnicalLevelEntry(value) {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value;
	}

	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed ? trimmed : undefined;
	}

	return undefined;
}

const NUMERIC_LEVEL_STRING_OPTIONS = { useGrouping: false, maximumFractionDigits: 20 };

// Formatters expect string levels (smartEscapeMarkdownV2 only accepts strings), so
// numeric entries are normalized to their exact decimal representation here.
// String() preserves full double precision (e.g. 1e-21 stays "1e-21") where
// toLocaleString with a 20-digit cap would round tiny values to "0".
function formatTechnicalLevelEntry(entry) {
	if (typeof entry === 'number') {
		return Number.isInteger(entry)
			? entry.toLocaleString('en-US', NUMERIC_LEVEL_STRING_OPTIONS)
			: String(entry);
	}

	return entry;
}

// Re-introduced by GH-509 / CB-226: the alert-enrichment prompt asks the model for a
// technical_levels object, but PR #34 stopped parsing it. Levels are only surfaced
// downstream when TradingView MCP data is absent/failed (see alert handler merge),
// and are provenance-tagged there so consumers can distinguish provider quality.
function parseOptionalTechnicalLevels(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}

	// Validate/normalize every entry first, deduplicate, then cap — malformed or
	// duplicated early entries must not consume the per-side quota.
	const parseLevelSide = side => (Array.isArray(value[side])
		? [...new Set(
			value[side]
				.map(parseTechnicalLevelEntry)
				.filter(entry => entry !== undefined)
				.map(formatTechnicalLevelEntry),
		)].slice(0, MAX_TECHNICAL_LEVELS_PER_SIDE)
		: []);

	const supports = parseLevelSide('supports');
	const resistances = parseLevelSide('resistances');

	if (supports.length === 0 && resistances.length === 0) {
		return undefined;
	}

	return { supports, resistances };
}

function getPromptProvenance(prompt) {
	const name = typeof prompt?.name === 'string' && prompt.name.trim()
		? prompt.name.trim()
		: null;
	const source = ['langfuse', 'local'].includes(prompt?.source)
		? prompt.source
		: null;

	if (!name || !source) {
		return null;
	}

	return {
		name,
		source,
		label: typeof prompt.label === 'string' && prompt.label.trim() ? prompt.label.trim() : null,
		version: Number.isInteger(prompt.version) ? prompt.version : null,
		schemaDriftDetected: Boolean(prompt && prompt.schemaDriftDetected),
	};
}

const domainQuality = require('./domainQuality');
const { isGateError } = require('../llm/LlmConcurrencyGate');

function shouldRetryGeminiWithFallback(error) {
	if (!error || isGateError(error)) {
		return false;
	}

	const status = Number(error.status);
	if ([500, 503, 504].includes(status)) {
		return true;
	}

	const errorMessage = String(error.message || '').toUpperCase();
	return (
		errorMessage.includes('500')
		|| errorMessage.includes('503')
		|| errorMessage.includes('504')
		|| errorMessage.includes('INTERNAL')
		|| errorMessage.includes('UNAVAILABLE')
		|| errorMessage.includes('DEADLINE_EXCEEDED')
		|| errorMessage.includes('OVERLOADED')
	);
}

/**
 * Generates a summary with citations given an alert text and optional context
 * @param {string} text - Alert text to summarize
 * @param {Array<SearchResult>} searchResults - Optional search results to use as grounding context
 * @param {object} options - Additional options like maxLength, language preservation
 * @returns {Promise<GeminiResponse>} Generated summary with citations
 */
async function generateGroundedSummary({ text, searchResults = [], searchResultText = '', options = {} }) {
	const {
		maxLength = 250,
		preserveLanguage = true,
		systemPrompt: systemPromptOverride,
		tokenUsage,
		signal,
	} = options;

	if (ENABLE_NEWS_MONITOR_TEST_MODE) {
		console.debug('[Gemini][generateGroundedSummary] Test mode enabled, returning fixed summary.');
		// In test mode, return a fixed summary for consistent testing
		return {
			summary: 'This is a test summary for news monitoring.',
			citations: searchResults,
			confidence: 0.9,
		};
	}

	const languageDirective = getLanguageDirective(preserveLanguage);
	const contextPrompt = buildContextPrompt(searchResults);
	const contextSnippet = buildContextSnippet(searchResultText);
	const { systemPrompt, userPrompt } = await promptService.getChatPrompt(
		PromptKeys.GROUNDED_SUMMARY,
		{
			alertText: text,
			maxLength,
			languageDirective,
			contextPrompt,
			contextSnippet,
		},
		{ systemPromptOverride },
	);

	if (tokenCostBudgetService.isBudgetExceeded()) {
		console.warn('[Gemini] Daily token cost budget exceeded, returning fallback summary');
		return validateGeminiResponse({
			summary: text.slice(0, maxLength),
			citations: searchResults || [],
			confidence: 0.5,
			budgetExceeded: true,
		});
	}

	try {
		const { text: summary, usage, modelUsed } = await genaiClient.llmCallv2({
			systemPrompt,
			userPrompt,
			context: { citations: searchResults },
			opts: { temperature: 0.2, signal },
		});

		if (usage) {
			const effectiveModel = modelUsed || getGeminiModelName() || 'gemini';
			registerGlobalUsage(usage, effectiveModel);
			if (tokenUsage) {
				tokenUsage.addUsage(usage, effectiveModel);
			}
		}

		const response = {
			summary: summary.slice(0, maxLength),
			citations: searchResults,
			confidence: searchResults.length > 0 ? 0.85 : 0.5,
		};

		return validateGeminiResponse(response);
	} catch (error) {
		if (isGateError(error) || signal?.aborted || error.name === 'AbortError' || error.message === 'Grounding timeout' || (typeof error.message === 'string' && error.message.includes('timeout'))) {
			throw error;
		}
		throw new Error(`Summary generation failed: ${error.message}`);
	}
}

/**
 * Analyze news/context for a symbol and detect market events using Gemini GoogleSearch
 * 003-news-monitor: User Story 5 (event detection)
 * @param {string} symbol - Financial symbol
 * @param {string} context - News/context text to analyze
 * @returns {Promise<Object>} Analysis result with event_category, sentiment, confidence
 */
async function analyzeNewsForSymbol(symbol, context, options = {}) {
	const tokenUsage = options.tokenUsage;
	if (ENABLE_NEWS_MONITOR_TEST_MODE) {
		console.debug('[Gemini][analyzeNewsForSymbol] Test mode enabled, returning fixed analysis.');
		// In test mode, return a fixed analysis for consistent testing
		return {
			event_category: EventCategory.PRICE_SURGE,
			event_significance: 0.8,
			sentiment_score: 0.7,
			headline: 'Test Event: Positive Market Movement',
			description: 'This is a test event analysis for news monitoring.',
			confidence: 0.9,
			promptVersion: 'test-v1',
			sources: [
				{ title: 'Test Source 1', snippet: 'This is a test snippet.', url: 'https://example.com/test1', sourceDomain: 'example.com' },
				{ title: 'Test Source 2', snippet: 'This is another test snippet.', url: 'https://example.com/test2', sourceDomain: 'example.com' },
			],
		};
	}

	if (tokenCostBudgetService.isBudgetExceeded()) {
		console.warn('[Gemini][analyzeNewsForSymbol] Daily token cost budget exceeded, returning fallback analysis');
		return {
			event_category: EventCategory.NONE,
			event_significance: 0,
			sentiment_score: 0,
			headline: 'Token cost budget ceiling reached',
			description: 'Skipping news analysis due to daily token cost budget ceiling.',
			confidence: 0,
			promptVersion: 'fallback-budget',
			sources: [],
			budgetExceeded: true,
		};
	}

	try {
		const { text: searchQuery } = await promptService.getTextPrompt(
			PromptKeys.NEWS_ANALYSIS_SEARCH_QUERY,
			{ symbol },
		);

		// Use Gemini GoogleSearch to fetch market news and sentiment
		// Note: We still rely on genaiClient for search. If Gemini is not configured, this might fail or return empty
		// depending on how genaiClient handles missing config, but here we focus on switching the LLM call.
		const searchResult = await genaiClient.search({
			query: searchQuery,
			maxResults: 3,
			rethrowQuotaErrors: true,
			signal: options.signal ?? null,
			deadline: options.deadline ?? null,
		});
		if (searchResult?.searchFailed) {
			throw createGroundingSearchError(searchResult, 'Grounding search failed');
		}
		if (searchResult.usage) {
			const searchModel = searchResult.modelUsed || getGroundingModelName() || 'gemini';
			registerGlobalUsage(searchResult.usage, searchModel);
			if (tokenUsage) {
				tokenUsage.addUsage(searchResult.usage, searchModel);
			}
		}
		console.debug('[Gemini][analyzeNewsForSymbol] Grounding market news and sentiment search results:', searchResult);

		// Build enriched context from grounding results
		const groundingContext = searchResult.searchResultText || '';
		// Store full SearchResult objects with title, snippet, url, and sourceDomain for formatting
		/** @type {SearchResult[]} */
		const sourcesList = searchResult.results
			.map(r => r.title || null)
			.filter(Boolean);

		const enrichedContext = `${context}\n\nGrounded Context from Search:\n${groundingContext}\n\nSources: ${sourcesList.join(', ')}`;
		console.debug('[Gemini][analyzeNewsForSymbol] Enriched context for analysis:', enrichedContext);

		const prompt = await promptService.getChatPrompt(
			PromptKeys.NEWS_ANALYSIS,
			{ symbol, enrichedContext },
		);

		let response;
		const llmSignalOpt = options.signal ? { signal: options.signal } : {};
		try {
			const result = await genaiClient.llmCallv2({
				systemPrompt: prompt.systemPrompt,
				userPrompt: prompt.userPrompt,
				opts: { model: getGeminiModelName(), temperature: 0.3, ...llmSignalOpt },
			});
			if (result.usage) {
				const effectiveModel = result.modelUsed || getGeminiModelName() || 'gemini';
				registerGlobalUsage(result.usage, effectiveModel);
				if (tokenUsage) {
					tokenUsage.addUsage(result.usage, effectiveModel);
				}
			}
			response = result.text;
		} catch (primaryError) {
			// Check if error is due to model overload (503 UNAVAILABLE)
			// Note: This logic is specific to Gemini errors, but keeping it for safety if we are in Gemini path.
			// Azure client might throw different errors.
			const errorMessage = primaryError.message || '';
			const fallbackModelName = getGeminiFallbackModelName();
			if (usesGeminiModelProvider()
				&& getGeminiModelName()
				&& (errorMessage.includes('503') || errorMessage.includes('UNAVAILABLE') || errorMessage.includes('overloaded'))) {
				console.warn('[Gemini] Primary model overloaded, attempting fallback model:', fallbackModelName);
				try {
					const fallbackResult = await genaiClient.llmCallv2({
						systemPrompt: prompt.systemPrompt,
						userPrompt: prompt.userPrompt,
						opts: { model: fallbackModelName, temperature: 0.3, ...llmSignalOpt },
					});
					if (fallbackResult.usage) {
						const fallbackModel = fallbackResult.modelUsed || fallbackModelName || 'gemini';
						registerGlobalUsage(fallbackResult.usage, fallbackModel);
						if (tokenUsage) {
							tokenUsage.addUsage(fallbackResult.usage, fallbackModel);
						}
					}
					response = fallbackResult.text;
				} catch (fallbackError) {
					console.error('[Gemini] Fallback model also failed:', fallbackError.message);
					throw fallbackError;
				}
			} else {
				throw primaryError;
			}
		}

		// Parse and validate JSON response
		const analysisResult = parseNewsAnalysisResponse(response);

		// Use grounded sources if available (store full SearchResult objects, not just URLs)
		const groundedSources = Array.isArray(searchResult.results) ? searchResult.results : [];
		analysisResult.sources = groundedSources;

		// Calculate calibrated confidence with source metadata penalties
		const { confidence, confidence_reason, calibration } = calibrateNewsConfidence(analysisResult, groundedSources);
		analysisResult.confidence = confidence;
		analysisResult.confidence_reason = confidence_reason;
		if (calibration) {
			analysisResult.calibration = calibration;
		}
		if (prompt && prompt.metadata && prompt.metadata.version != null) {
			analysisResult.promptVersion = String(prompt.metadata.version);
		} else if (prompt && prompt.version != null) {
			analysisResult.promptVersion = String(prompt.version);
		}
		const promptProvenance = getPromptProvenance(prompt);
		if (promptProvenance) {
			analysisResult.promptProvenance = promptProvenance;
			analysisResult.prompt_provenance = promptProvenance;
		}

		console.info('[Gemini] News analysis complete with grounding', {
			symbol,
			category: analysisResult.event_category,
			confidence: analysisResult.confidence,
			confidence_reason: analysisResult.confidence_reason,
			groundedSources: groundedSources.length,
		});

		return analysisResult;
	} catch (error) {
		const isBudgetError = error?.code === 'TOKEN_BUDGET_EXCEEDED'
			|| (typeof error?.message === 'string' && error.message.includes('TOKEN_BUDGET_EXCEEDED'));

		if (isBudgetError) {
			console.warn('[Gemini][analyzeNewsForSymbol] Daily token cost budget exceeded during analysis, returning fallback analysis');
			return {
				event_category: EventCategory.NONE,
				event_significance: 0,
				sentiment_score: 0,
				headline: 'Token cost budget ceiling reached',
				description: 'Skipping news analysis due to daily token cost budget ceiling.',
				confidence: 0,
				promptVersion: 'fallback-budget',
				sources: [],
				budgetExceeded: true,
			};
		}

		console.error('[Gemini] News analysis failed:', error.message);
		throw error;
	}
}

/**
 * Parse and validate Gemini news analysis response
 * @param {string} response - Raw Gemini response
 * @returns {Object} Validated analysis result
 */
function parseNewsAnalysisResponse(response) {
	try {
		// Extract JSON from response
		const jsonMatch = response.match(/\{[\s\S]*\}/);
		if (!jsonMatch) {
			throw new Error('No JSON found in response');
		}

		const parsed = JSON.parse(jsonMatch[0]);

		// Validate required fields
		if (!parsed.event_category || !Object.values(EventCategory).includes(parsed.event_category)) {
			throw new Error(`Invalid event_category: ${parsed.event_category}`);
		}

		// Parse source metadata with defaults and clamping
		const sourceCount = Number.isFinite(parsed.source_count)
			? Math.max(0, Math.min(10, Math.round(parsed.source_count)))
			: 0;

		const sourceFreshness = Number.isFinite(parsed.source_freshness)
			? Math.max(0, Math.min(1, parsed.source_freshness))
			: 0.5;

		const sourceQuality = Number.isFinite(parsed.source_quality)
			? Math.max(0, Math.min(1, parsed.source_quality))
			: 0.5;

		const eventAgeHours = Number.isFinite(parsed.event_age_hours)
			? Math.max(0, parsed.event_age_hours)
			: null;

		const timeHorizon = ['very_short_term', 'short_term', 'medium_term', 'long_term'].includes(parsed.time_horizon)
			? parsed.time_horizon
			: 'short_term';

		const uncertaintyReason = typeof parsed.uncertainty_reason === 'string'
			? parsed.uncertainty_reason.trim()
			: '';

		const invalidationHint = typeof parsed.invalidation_hint === 'string'
			? parsed.invalidation_hint.trim()
			: '';

		return {
			event_category: parsed.event_category,
			event_significance: Math.max(0, Math.min(1, parsed.event_significance || 0)),
			sentiment_score: Math.max(-1, Math.min(1, parsed.sentiment_score || 0)),
			headline: (parsed.headline || 'Market event detected').substring(0, 250),
			description: parsed.description || '',
			source_count: sourceCount,
			source_freshness: sourceFreshness,
			source_quality: sourceQuality,
			event_age_hours: eventAgeHours,
			time_horizon: timeHorizon,
			uncertainty_reason: uncertaintyReason,
			invalidation_hint: invalidationHint,
		};
	} catch (error) {
		console.error('[Gemini] Response parsing failed:', error.message);
		// Return neutral/none event on parsing failure
		return {
			event_category: EventCategory.NONE,
			event_significance: 0,
			sentiment_score: 0,
			headline: 'Could not detect market event',
			description: '',
			source_count: 0,
			source_freshness: 0,
			source_quality: 0,
			event_age_hours: null,
			time_horizon: 'short_term',
			uncertainty_reason: 'parse error',
			invalidation_hint: '',
		};
	}
}

/**
 * Derive calibrated source metadata from the actual grounding search results.
 *
 * This is wrapped in try/catch so a malformed grounding payload never blocks
 * the notification path. If derivation throws, we return null and the caller
 * falls back to the existing model-only calibration.
 */
function deriveGroundingCalibration(groundingSources, options = {}) {
	if (!Array.isArray(groundingSources)) {
		return null;
	}
	if (groundingSources.length === 0) {
		return {
			actual_source_count: 0,
			actual_source_quality: 0,
			actual_source_freshness: 0,
			actual_quality_tiers: {
				high: 0,
				medium: 0,
				low: 0,
				unknown: 0,
			},
			actual_source_domains: [],
			actual_freshness_reason: 'no grounding sources returned',
			actual_stale_sources: 0,
			actual_dated_sources: 0,
			has_explicit_dates: false,
		};
	}
	const quality = domainQuality.scoreQuality(groundingSources);
	const freshness = domainQuality.scoreFreshness(groundingSources, options);
	return {
		actual_source_count: quality.count,
		actual_source_quality: Number(quality.qualityScore.toFixed(3)),
		actual_source_freshness: Number(freshness.freshness.toFixed(3)),
		actual_quality_tiers: quality.tierCounts,
		actual_source_domains: quality.domains,
		actual_freshness_reason: freshness.freshnessReason,
		actual_stale_sources: freshness.staleSources,
		actual_dated_sources: freshness.totalDated,
		has_explicit_dates: freshness.hasExplicitDates,
	};
}

/**
 * Calculate calibrated confidence from news analysis result
 *
 * When `groundingSources` is provided, the actual grounding source metadata
 * (count, quality, freshness) overrides the model-emitted values for penalty
 * purposes. The model-emitted values are still preserved as
 * `model_source_count`, `model_source_freshness`, `model_source_quality` on
 * the returned calibration block so callers can compare.
 *
 * @param {Object} analysisResult - Parsed and validated news analysis result
 * @param {Array<Object>} [groundingSources] - Actual SearchResult[] from genaiClient.search()
 * @returns {{ confidence: number, confidence_reason: string, calibration: Object }}
 */
/**
 * Bounded multiplicative confidence penalty per domain-quality tier (issue #1230).
 *
 * HIGH is the baseline and never penalizes. The multipliers are all <= 1 so the
 * quality penalty can only ever reduce a calibrated score — never inflate it.
 *
 * `unknown` deliberately does NOT penalize. It is not a judgment that a source is
 * low quality: it means the domain is absent from the classification lists, which
 * cover only ~56 domains in total (31 high / 20 medium / 5 low). Any reputable
 * outlet that is not enumerated lands here — investing.com, barrons.com,
 * fxstreet.com and kitco.com all classify as `unknown`. Because the weakest tier
 * present wins, a 0.7 multiplier on `unknown` meant that adding ONE extra,
 * perfectly legitimate source to a Reuters+Bloomberg set dropped the alert from
 * 0.60 to 0.42 and pushed it under the alert threshold: more evidence produced
 * less confidence, and the feature penalized the exact signals it exists to
 * promote. Penalty is therefore reserved for tiers positively identified as weak.
 */
const QUALITY_TIER_PENALTIES = Object.freeze({
	unknown: 1,
	low: 0.85,
	medium: 0.95,
	high: 1,
});

/**
 * Resolve the weakest (most penalty-bearing) quality tier present in a source
 * set, so a single blog-spam source cannot be masked by reputable ones.
 *
 * The iteration order is DERIVED from the multiplier table rather than declared
 * separately, so there is exactly one source of truth for the tier set. A tier
 * added to only one of the two used to fail silently: missing from the order it
 * was skipped entirely, and missing from the table it produced an `undefined`
 * multiplier that quietly applied no penalty while still reporting the tier.
 *
 * A tier whose multiplier is 1 is still returned as the reported tier (it remains
 * useful for auditing), it simply carries no penalty. Because the minimum is taken
 * across present tiers, an unclassified `unknown` never masks a genuinely `low`
 * source sitting in the same set.
 *
 * Fails open: any malformed input yields `null`, which callers treat as
 * "no tier resolved" and therefore apply no penalty.
 *
 * @param {Object} tierCounts - domainQuality tierCounts
 * @returns {{ tier: string, penalty: number }|null}
 */
function resolveWeakestQualityTier(tierCounts) {
	if (!tierCounts || typeof tierCounts !== 'object') {
		return null;
	}
	let weakest = null;
	for (const [tier, penalty] of Object.entries(QUALITY_TIER_PENALTIES)) {
		const count = tierCounts[tier];
		if (!Number.isFinite(count) || count <= 0) {
			continue;
		}
		if (weakest === null || penalty < weakest.penalty) {
			weakest = { tier, penalty };
		}
	}
	return weakest;
}

function calibrateNewsConfidence(analysisResult, groundingSources = null, options = {}) {
	const {
		event_significance,
		sentiment_score,
		source_count: modelSourceCount,
		source_freshness: modelSourceFreshness,
		source_quality: modelSourceQuality,
		uncertainty_reason,
		invalidation_hint,
	} = analysisResult;

	// Base confidence from significance and sentiment
	const baseConfidence = 0.6 * event_significance + 0.4 * Math.abs(sentiment_score);

	// Derive actual grounding metadata defensively. A malformed payload
	// must never block the notification path.
	let actualCalibration = null;
	try {
		actualCalibration = deriveGroundingCalibration(groundingSources, options);
	} catch (error) {
		console.warn('[Gemini] grounding calibration derivation failed, falling back to model metadata:', error.message);
		actualCalibration = null;
	}

	// Determine authoritative source count for penalty purposes.
	let effectiveSourceCount = modelSourceCount;
	if (actualCalibration) {
		effectiveSourceCount = actualCalibration.actual_source_count;
	} else if (effectiveSourceCount == null && Array.isArray(analysisResult.sources)) {
		effectiveSourceCount = analysisResult.sources.length;
	}

	// Determine authoritative freshness. Prefer explicit-date score; fall back to model.
	let effectiveFreshness = modelSourceFreshness;
	let freshnessIsUnknown = false;
	if (actualCalibration) {
		effectiveFreshness = actualCalibration.actual_source_freshness;
		freshnessIsUnknown = actualCalibration.has_explicit_dates === false;
	}

	// Determine authoritative quality. Prefer domain-derived score over model.
	let effectiveQuality = modelSourceQuality;
	if (actualCalibration) {
		effectiveQuality = actualCalibration.actual_source_quality;
	}

	// Resolve the domain-quality tier for the multiplicative penalty (#1230).
	// Only meaningful when grounding actually returned sources; the zero-source
	// case is already fully covered by the source-count penalty.
	let qualityTier = null;
	let qualityPenalty = 1;
	if (actualCalibration && actualCalibration.actual_source_count > 0) {
		// `resolveWeakestQualityTier` is a pure function over a plain object, so it
		// cannot throw; the only real failure source (`domainQuality.scoreQuality`)
		// is already handled by the enclosing derivation try/catch.
		const resolved = resolveWeakestQualityTier(actualCalibration.actual_quality_tiers);
		if (resolved) {
			qualityTier = resolved.tier;
			qualityPenalty = resolved.penalty;
		}
	}

	// Apply penalties
	const reasons = [];
	let penalty = 0;

	// Source count penalty: penalize when fewer than 2 sources
	if (effectiveSourceCount == null) {
		const fallbackCount = analysisResult.sources?.length || 0;
		if (fallbackCount === 0) {
			penalty += 0.3;
			reasons.push('no corroborating sources');
		} else if (fallbackCount === 1) {
			penalty += 0.15;
			reasons.push('single source only');
		}
	} else if (effectiveSourceCount === 0) {
		penalty += 0.3;
		reasons.push('no corroborating sources (grounding returned 0)');
	} else if (effectiveSourceCount === 1) {
		penalty += 0.15;
		reasons.push('single source only (grounding returned 1)');
	}

	// Source freshness penalty: penalize stale sources. If explicit dates are
	// missing from actual grounding sources, apply a conservative unknown-freshness
	// penalty and label it. When grounding was used but yielded no sources,
	// the source-count penalty already covers it.
	if (actualCalibration && actualCalibration.actual_source_count > 0 && freshnessIsUnknown) {
		penalty += 0.12;
		reasons.push('unknown freshness (no dates on grounding sources)');
	} else if (effectiveFreshness != null && effectiveFreshness < 0.3) {
		penalty += 0.15;
		reasons.push('sources appear stale');
	} else if (effectiveFreshness != null && effectiveFreshness < 0.6) {
		penalty += 0.08;
		reasons.push('moderate source freshness');
	}

	// Source quality penalty: penalize low-quality/unreliable domains.
	// Skip when there are no sources at all (handled by source-count penalty).
	if (effectiveQuality != null && effectiveQuality < 0.3) {
		penalty += 0.2;
		reasons.push('low source authority');
	} else if (effectiveQuality != null && effectiveQuality < 0.6) {
		penalty += 0.1;
		reasons.push('moderate source authority');
	}

	// Uncertainty penalty
	if (uncertainty_reason && uncertainty_reason.length > 0) {
		penalty += 0.1;
		reasons.push(`uncertain: ${uncertainty_reason}`);
	}

	// Invalidation hint penalty
	if (invalidation_hint && invalidation_hint.length > 0) {
		penalty += 0.15;
		reasons.push(`may invalidate: ${invalidation_hint}`);
	}

	const penaltyAdjustedConfidence = baseConfidence - penalty;

	// Multiplicative quality-tier penalty, applied after the additive penalties
	// and clamped into the existing [0, 1] range. Every multiplier is <= 1, so
	// this step is monotonically non-increasing.
	const finalConfidence = Math.max(
		0,
		Math.min(1, penaltyAdjustedConfidence * qualityPenalty),
	);

	// Every multiplier is <= 1, so this is reached only when a penalised tier was
	// actually resolved. Guarding on the tier keeps the reason self-consistent with
	// the reported `qualityTier` instead of the numeric multiplier.
	if (qualityTier && qualityPenalty < 1) {
		reasons.push(`low source quality tier (${qualityTier}, x${qualityPenalty})`);
	}

	const confidenceReason = reasons.length > 0 ? reasons.join('; ') : 'sufficient corroboration and freshness';

	const calibration = {
		model_source_count: modelSourceCount,
		model_source_freshness: modelSourceFreshness,
		model_source_quality: modelSourceQuality,
		effective_source_count: effectiveSourceCount,
		effective_source_freshness: effectiveFreshness,
		effective_source_quality: effectiveQuality,
		grounding_used: actualCalibration != null,
		freshness_unknown: freshnessIsUnknown,
		qualityTier,
		qualityPenalty,
	};

	if (actualCalibration) {
		calibration.actual_source_count = actualCalibration.actual_source_count;
		calibration.actual_source_quality = actualCalibration.actual_source_quality;
		calibration.actual_source_freshness = actualCalibration.actual_source_freshness;
		calibration.actual_quality_tiers = actualCalibration.actual_quality_tiers;
		calibration.actual_source_domains = actualCalibration.actual_source_domains;
		calibration.actual_stale_sources = actualCalibration.actual_stale_sources;
		calibration.actual_dated_sources = actualCalibration.actual_dated_sources;
		calibration.has_explicit_dates = actualCalibration.has_explicit_dates;
		calibration.actual_freshness_reason = actualCalibration.actual_freshness_reason;
	}

	return {
		confidence: finalConfidence,
		confidence_reason: confidenceReason,
		calibration,
	};
}

/**
 * Generates a structured enriched alert with sentiment and key insights
 * @param {object} params
 * @param {string} params.text - Alert text
 * @param {Array<import('./types').SearchResult>} params.searchResults - Grounding context
 * @param {string} params.searchResultText - Additional context text
 * @param {object} params.options - Options (maxLength, preserveLanguage)
 * @returns {Promise<Omit<import('./types').EnrichedAlert, 'original_text' | 'sources'>>} Enriched alert data
 */
async function generateEnrichedAlert({ text, searchResults = [], searchResultText = '', options = {} }) {
	const {
		maxLength = getEffectiveGroundingMaxLength(),
		preserveLanguage = true,
		systemPrompt: systemPromptOverride,
		tokenUsage,
		signal,
	} = options;

	// Short alert check (< 15 chars or < 2 words)
	if (text.length < 15 || text.split(/\s+/).length < 2) {
		return {
			sentiment: 'NEUTRAL',
			sentiment_score: 0,
			insights: [],
		};
	}

	const languageDirective = getLanguageDirective(preserveLanguage);
	const contextPrompt = buildContextPrompt(searchResults);
	const contextSnippet = buildContextSnippet(searchResultText);
	const boundedAlertText = (typeof maxLength === 'number' && maxLength > 0 && typeof text === 'string' && text.length > maxLength)
		? text.slice(0, maxLength)
		: text;
	const alertContext = `${boundedAlertText}${contextPrompt}${contextSnippet}`;
	console.debug('[Gemini] Generating enriched alert with context:', alertContext);
	const prompt = await promptService.getChatPrompt(
		PromptKeys.ALERT_ENRICHMENT,
		{
			alertContext,
			languageDirective,
		},
		{ systemPromptOverride },
	);
	const { systemPrompt, userPrompt } = prompt;
	const promptProvenance = getPromptProvenance(prompt);

	if (tokenCostBudgetService.isBudgetExceeded()) {
		console.warn('[Gemini] Daily token cost budget exceeded, returning neutral enrichment fallback');
		return {
			sentiment: 'NEUTRAL',
			sentiment_score: 0,
			insights: [],
			modelUsed: getGeminiModelName() || 'unknown',
			budgetExceeded: true,
			...(promptProvenance ? { promptProvenance, prompt_provenance: promptProvenance } : {}),
		};
	}

	try {
		const llmParams = {
			systemPrompt,
			userPrompt,
			context: { citations: searchResults },
			opts: { temperature: 0.2, signal },
		};
		let llmResult;

		try {
			llmResult = await genaiClient.llmCallv2(llmParams);
		} catch (error) {
			if (signal?.aborted || error.name === 'AbortError' || error.message === 'Grounding timeout' || (typeof error.message === 'string' && error.message.includes('timeout'))) {
				throw error;
			}
			if (error instanceof NonRetryableProviderError) {
				console.warn('[Gemini] Non-retryable provider error, returning neutral enrichment:', error.message);
				return {
					sentiment: 'NEUTRAL',
					sentiment_score: 0,
					insights: [],
					modelUsed: getGeminiModelName() || 'unknown',
					...(promptProvenance ? { promptProvenance, prompt_provenance: promptProvenance } : {}),
				};
			}

			const fallbackModelName = getGeminiFallbackModelName();
			if (!usesGeminiModelProvider()
				|| !fallbackModelName
				|| !shouldRetryGeminiWithFallback(error)) {
				throw error;
			}

			console.warn('[Gemini] Primary enrichment model failed, attempting fallback model:', fallbackModelName);
			const fallbackParams = {
				...llmParams,
				opts: {
					...llmParams.opts,
					model: fallbackModelName,
				},
			};
			llmResult = await genaiClient.llmCallv2(fallbackParams);
		}

		if (llmResult.usage) {
			registerGlobalUsage(llmResult.usage, llmResult.modelUsed || getGeminiModelName() || 'gemini');
			if (tokenUsage) {
				tokenUsage.addUsage(llmResult.usage, llmResult.modelUsed || getGeminiModelName() || 'gemini');
			}
		}

		const parsed = parseEnrichedAlertResponse(llmResult.text, searchResults);
		return {
			...parsed,
			modelUsed: llmResult.modelUsed || getGeminiModelName() || 'unknown',
			...(promptProvenance ? { promptProvenance, prompt_provenance: promptProvenance } : {}),
		};
	} catch (error) {
		console.error('[Gemini] Alert enrichment failed:', error.message);
		throw error;
	}
}

/**
 * Parse structured enriched alert response from Gemini
 * @param {string} response - Raw JSON string from Gemini
 * @returns {object} Parsed enriched alert data with safe defaults
 */
function parseEnrichedAlertResponse(response, sources) {
	try {
		const jsonMatch = response.match(/\{[\s\S]*\}/);
		if (!jsonMatch) {
			throw new Error('No JSON found in response');
		}

		const parsed = JSON.parse(jsonMatch[0]);

		// Validate required fields
		if (!['BULLISH', 'BEARISH', 'NEUTRAL'].includes(parsed.sentiment)) {
			parsed.sentiment = 'NEUTRAL';
		}

		let sentimentScore = 0;
		if (parsed.sentiment === 'BULLISH') {
			const raw = typeof parsed.sentiment_score === 'number' && Number.isFinite(parsed.sentiment_score)
				? parsed.sentiment_score
				: 0.5;
			const clamped = Math.max(-1, Math.min(1, raw));
			sentimentScore = Math.abs(clamped) || 0.5;
		} else if (parsed.sentiment === 'BEARISH') {
			const raw = typeof parsed.sentiment_score === 'number' && Number.isFinite(parsed.sentiment_score)
				? parsed.sentiment_score
				: -0.5;
			const clamped = Math.max(-1, Math.min(1, raw));
			const absVal = Math.abs(clamped);
			sentimentScore = absVal === 0 ? -0.5 : -absVal;
		} else {
			sentimentScore = 0;
		}
		const shouldCalibrate = Array.isArray(sources)
			&& sources.length === 0
			&& Math.abs(sentimentScore) > ZERO_SOURCE_SENTIMENT_SCORE_CAP;
		const calibratedSentimentScore = shouldCalibrate
			? Math.sign(sentimentScore) * ZERO_SOURCE_SENTIMENT_SCORE_CAP
			: sentimentScore;

		const hasEvidence = Array.isArray(sources) && hasStructuralEvidenceInSources(sources);
		const rawSetupType = parseOptionalSetupType(parsed.setup_type);
		const parsedSetupEvidence = hasEvidence && rawSetupType && typeof parsed.setup_evidence === 'string' && parsed.setup_evidence.trim()
			? parsed.setup_evidence.trim()
			: undefined;
		const parsedSetupType = parsedSetupEvidence ? rawSetupType : undefined;

		const parsedSentimentScoreEvidence = typeof parsed.sentiment_score_evidence === 'string' && parsed.sentiment_score_evidence.trim()
			? parsed.sentiment_score_evidence.trim().substring(0, MAX_SENTIMENT_SCORE_EVIDENCE_LENGTH)
			: undefined;

		// Observe the EFFECTIVE score, not the pre-cap value: `sentiment_score`
		// is what lands on the alert document and what the summary aggregates,
		// so recording the raw value would make a burst of zero-source alerts
		// look saturated at 0.9 while storage reports 0.55.
		observeSentimentScore(calibratedSentimentScore);

		const optionalRiskMetadata = {
			invalidation_level: parseOptionalRiskValue(parsed.invalidation_level),
			target_level: parseOptionalRiskValue(parsed.target_level),
			setup_type: parsedSetupType,
			setup_evidence: parsedSetupEvidence,
			risk_reward_ratio: parseOptionalRiskValue(parsed.risk_reward_ratio),
		};

		const technicalLevels = parseOptionalTechnicalLevels(parsed.technical_levels);
		const parsedCurrentPrice = parseOptionalCurrentPrice(parsed.current_price);
		const parsedPriceCurrency = parseOptionalPriceCurrency(parsed.price_currency, parsedCurrentPrice !== undefined);

		return {
			sentiment: parsed.sentiment,
			sentiment_score: calibratedSentimentScore,
			...(shouldCalibrate ? { sentiment_score_raw: sentimentScore } : {}),
			...(parsedSentimentScoreEvidence ? { sentiment_score_evidence: parsedSentimentScoreEvidence } : {}),
			insights: Array.isArray(parsed.insights) ? parsed.insights : [],
			...(technicalLevels ? { technical_levels: technicalLevels } : {}),
			...(parsedCurrentPrice !== undefined ? { current_price: parsedCurrentPrice } : {}),
			...(parsedPriceCurrency !== undefined ? { price_currency: parsedPriceCurrency } : {}),
			...Object.fromEntries(
				Object.entries(optionalRiskMetadata).filter(([, value]) => value !== undefined),
			),
		};
	} catch (error) {
		console.warn(`[Gemini] Response parsing failed, using safe defaults: ${error.message}`);
		return {
			sentiment: 'NEUTRAL',
			sentiment_score: 0,
			insights: [],
		};
	}
}

module.exports = {
	generateGroundedSummary,
	generateEnrichedAlert,
	parseEnrichedAlertResponse,
	analyzeNewsForSymbol,
	parseNewsAnalysisResponse,
	calibrateNewsConfidence,
	getSentimentScoreDistribution,
	resetSentimentScoreDistribution,
};
