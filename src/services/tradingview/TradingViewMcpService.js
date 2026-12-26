/* global fetch, AbortController */

const { sendWithRetry } = require('../../lib/retryHelper');
const {
	parseTradingViewSignal,
	normalizeTradingViewTimeframe,
	resolveMcpExchange,
} = require('./parseTradingViewSignal');

// The MCP server answers an unresolvable symbol/venue pair with a "no data"
// payload naming the venue it silently fell back to. That answer is a property
// of the (symbol, exchange) pair, not of the transport, so retrying it can
// never succeed (#591).
const DETERMINISTIC_NO_DATA_PATTERN = /\bno data found for\b|\bsymbol not found\b|\bunknown symbol\b|\binvalid symbol\b|\bticker not found\b/i;

/**
 * @param {Error|unknown} error
 * @returns {boolean} True when the MCP response is a deterministic symbol/venue miss.
 */
function isDeterministicNoDataError(error) {
	const message = error && typeof error.message === 'string' ? error.message : '';
	return DETERMINISTIC_NO_DATA_PATTERN.test(message);
}
const {
	getStopLossMeta,
	getTakeProfitTarget,
	getRiskRewardRatio,
} = require('./expandedAnalysisAlertReport');
const { McpToolInventory } = require('./mcpToolInventory');
const { appendEnvironmentFooter } = require('../../lib/environmentBanner');

const { normalizeUsageMetadata } = require('../../lib/tokenUsage');
const { hasConfluenceEvidence, resolveEnrichmentConfidence } = require('./confluenceEvidence');
const remoteConfigService = require('../remoteConfig/RemoteConfigService');
const { getRuntimeConfig } = remoteConfigService;
const alertStorageService = require('../storage/AlertStorageService');
const { nativeMarketAnalysisService } = require('../marketData/NativeMarketAnalysisService');
const { resolveProviderMode } = require('../marketData/capabilityMatrix');

// GH-1229: the heuristic risk plan is a SECONDARY source only. It is loaded lazily
// so this module never pulls in the market-data clients at require time.
let fallbackTradePlanModule = null;
function getFallbackTradePlan() {
	if (!fallbackTradePlanModule) {
		fallbackTradePlanModule = require('./fallbackTradePlan');
	}
	return fallbackTradePlanModule;
}

const DEFAULT_TRADINGVIEW_MCP_URL = 'https://tradingview-mcp-yp6b.onrender.com/mcp';
const DEFAULT_TRADINGVIEW_MCP_CACHE_TTL_MS = 90000;
const MAX_TRADINGVIEW_MCP_CACHE_ENTRIES = 100;
const ENRICHMENT_WINDOW_MS = 24 * 60 * 60 * 1000;
// Upper bound on distinct tool names kept in toolMetrics. MCP tools are a fixed,
// allowlisted set today, so this only guards against a future dynamic tool name
// growing the map without limit. Least-recently-called entries are evicted.
const MAX_TRACKED_MCP_TOOLS = 50;
// #948: floor below which a base retry cannot complete `callCoinAnalysis`, which
// is THREE sequential HTTP hops each bounded by `TRADINGVIEW_MCP_TIMEOUT_MS`.
// A retry issued under it aborts on OUR deadline, and that abort used to charge
// the circuit breaker until five of them suppressed enrichment for a full
// cooldown against a host that was answering. Config-derived on purpose: the
// observed production attempt window (~1.9s) is not hard-coded as a threshold.
const MIN_VIABLE_RETRY_ATTEMPT_FRACTION = 0.25;
// Upper bound on retained base-attempt durations backing the p50/p95 projection.
// The counters above are cumulative and never trimmed by it; only the percentile
// basis is bounded, so an applied-rate denominator cannot silently under-report.
const MAX_TRACKED_BASE_ATTEMPTS = 200;
const HEARTBEAT_COLLECTION_NAME = 'workerHeartbeats';
const TRADINGVIEW_MCP_HEARTBEAT_DOCUMENT_ID = 'tradingview-mcp';
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 2000;

let adminModule = null;
function getFirebaseAdmin() {
	if (!adminModule) {
		try {
			adminModule = require('firebase-admin');
		} catch {
			adminModule = null;
		}
	}
	return adminModule;
}

function awaitWithTimeout(promise, timeoutMs, message) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const timerId = setTimeout(() => {
			settled = true;
			reject(new Error(message));
		}, timeoutMs);

		Promise.resolve(promise).then((value) => {
			if (settled) return;
			settled = true;
			globalThis.clearTimeout?.(timerId);
			resolve(value);
		}, (error) => {
			if (settled) return;
			settled = true;
			globalThis.clearTimeout?.(timerId);
			reject(error);
		});
	});
}

// Only definitive provider-outage signals are terminal. Tool payload errors such as
// "Analysis failed: Expecting value: line 1 column 1" describe one bad upstream result and
// are frequently transient, so they must stay on the retry path.
const TERMINAL_PROVIDER_ERROR_PATTERN = /service suspended|suspended by its owner/i;

function canonicalize(value) {
	if (Array.isArray(value)) {
		return value.map(canonicalize);
	}
	if (value && typeof value === 'object') {
		return Object.keys(value).sort().reduce((result, key) => {
			result[key] = canonicalize(value[key]);
			return result;
		}, {});
	}
	return value;
}

function getAbortMessage(signal, fallback) {
	const reason = signal && signal.reason;
	if (reason instanceof Error && reason.message) {
		return reason.message;
	}

	if (typeof reason === 'string' && reason) {
		return reason;
	}

	return fallback;
}

function createBudgetExhaustedError(message) {
	// GH-630: tag the error structurally rather than relying on message text.
	// Provider-controlled text is composed into our wrapper messages
	// (`TradingView MCP scan ... failed: <provider text>`), so a prefix anchor
	// can be spoofed by a provider that merely mentions a budget.
	const error = new Error(message);
	error.mcpBudgetExhausted = true;
	return error;
}

function createMcpError(message, options = {}) {
	const text = String(message);
	const error = new Error(text);
	if (Number.isInteger(options.httpStatusCode)) {
		error.httpStatusCode = options.httpStatusCode;
	}
	if (options.retryable === false) {
		error.retryable = false;
	}
	if (TERMINAL_PROVIDER_ERROR_PATTERN.test(text)) {
		error.category = 'provider_unavailable';
		error.retryable = false;
	} else if (isDeterministicNoDataError(error)) {
		error.category = 'not_found';
		error.retryable = false;
	} else if (options.isToolError || options.isToolResultError || options.category === 'upstream_tool_error') {
		error.category = 'upstream_tool_error';
		if (options.retryable === false) {
			error.retryable = false;
		}
	} else if (options.category) {
		error.category = options.category;
		if (options.retryable === false) {
			error.retryable = false;
		}
	}
	return error;
}

function createEmptyConfluenceEnrichmentStatus() {
	return {
		enabled: process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT === 'true',
		attemptedCount: 0,
		appliedCount: 0,
		failedCount: 0,
		budgetExhaustedCount: 0,
		lastAppliedAt: null,
		lastFailureCategory: null,
	};
}

function createEmptyBaseAttemptStats() {
	return {
		attemptedCount: 0,
		appliedCount: 0,
		failedCount: 0,
		skippedNonViableCount: 0,
		lastAttemptMs: null,
	};
}

function createRequestCancelledError(signal, fallback = 'TradingView MCP request aborted') {
	const error = new Error(getAbortMessage(signal, fallback));
	error.category = 'request_cancelled';
	return error;
}

function awaitSharedToolCall(state, signal, validateResult, onInvalidResult) {
	if (signal?.aborted) {
		if (!state.settled && state.subscribers === 0 && !state.controller.signal.aborted) {
			state.controller.abort(createRequestCancelledError(signal));
		}
		state.promise.catch(() => {});
		return Promise.reject(createRequestCancelledError(signal));
	}

	state.subscribers += 1;
	return new Promise((resolve, reject) => {
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			if (signal) signal.removeEventListener('abort', onAbort);
			state.subscribers -= 1;
			if (!state.settled && state.subscribers === 0 && !state.controller.signal.aborted) {
				const reason = new Error('All TradingView MCP request subscribers cancelled');
				reason.category = 'request_cancelled';
				state.controller.abort(reason);
			}
		};
		const onAbort = () => {
			release();
			reject(createRequestCancelledError(signal));
		};

		if (signal) {
			signal.addEventListener('abort', onAbort, { once: true });
			if (signal.aborted) onAbort();
		}

		state.promise.then((value) => {
			try {
				if (validateResult) validateResult(value);
			} catch (error) {
				onInvalidResult?.();
				release();
				reject(error);
				return;
			}
			release();
			resolve(value);
		}, (error) => {
			release();
			reject(error);
		});
	});
}

function createRuntimeStatus({ includeEnrichment = true } = {}) {
	const status = {
		status: 'unknown',
		lastCheckedAt: null,
		lastSuccessAt: null,
		lastFailureAt: null,
		lastErrorCategory: null,
		lastHttpStatusCode: null,
		successCount: 0,
		failureCount: 0,
		errorCategoryCounts: createEmptyErrorCategoryCounts(),
	};
	if (includeEnrichment) {
		status.enrichment = {
			lastStatus: null,
			lastProvider: null,
			fullCount: 0,
			partialCount: 0,
			failedCount: 0,
			byPath: {
				mcp: { fullCount: 0, partialCount: 0, failedCount: 0 },
				nativeFallback: { fullCount: 0, partialCount: 0, failedCount: 0 },
				native: { fullCount: 0, partialCount: 0, failedCount: 0 },
			},
			confluence: createEmptyConfluenceEnrichmentStatus(),
		};
	}

	return status;
}

function createEmptyWarmupTelemetry(options = {}) {
	return {
		enabled: options.enabled ?? false,
		running: false,
		intervalMs: options.intervalMs || 600000,
		timeoutMs: options.timeoutMs || 60000,
		lastProbeAt: null,
		lastSuccessAt: null,
		lastFailureAt: null,
		lastDurationMs: null,
		lastStatus: 'not_attempted',
		lastErrorReason: null,
		consecutiveFailures: 0,
		totalProbes: 0,
		successCount: 0,
		failureCount: 0,
	};
}

function createEmptyErrorCategoryCounts() {
	return {
		circuit_breaker_open: 0,
		provider_unavailable: 0,
		upstream_tool_error: 0,
		not_found: 0,
		http_5xx: 0,
		http_4xx: 0,
		timeout: 0,
		invalid_response: 0,
		request_failed: 0,
	};
}

function getPercentage(value, total) {
	return total === 0 ? 0 : Number(((value / total) * 100).toFixed(2));
}

function createToolResultError(errorMessage, options = {}) {
	return createMcpError(errorMessage, { ...options, isToolResultError: true });
}

const SETUP_TYPES = new Set(['breakout', 'mean_reversion', 'trend_continuation', 'reversal']);

function inferSetupType(analysis, side) {
	const explicit = typeof analysis.setup_type === 'string' ? analysis.setup_type.trim().toLowerCase() : '';
	if (SETUP_TYPES.has(explicit)) {
		return explicit;
	}

	const trend = String(analysis.market_structure?.trend || '').toLowerCase();
	const aligned = side === 'SELL'
		? /bearish|downtrend|bajista/.test(trend)
		: /bullish|uptrend|alcista/.test(trend);
	if (aligned) {
		return 'trend_continuation';
	}

	const bollingerPosition = String(
		analysis.bollinger_bands?.position || analysis.bollinger_analysis?.position || '',
	).toLowerCase();
	const meanReversionAligned = side === 'SELL'
		? /upper|overbought/.test(bollingerPosition)
		: /lower|oversold/.test(bollingerPosition);
	if (meanReversionAligned) {
		return 'mean_reversion';
	}

	return null;
}

function isValidRiskLevel(value, price, side, role) {
	if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(price) || price <= 0) {
		return false;
	}

	const isShort = side === 'SELL';
	return role === 'stop'
		? (isShort ? value > price : value < price)
		: (isShort ? value < price : value > price);
}

class TradingViewMcpService {
	constructor(config = {}) {
		this.config = config;
		this.logger = config.logger || console;
		this.requestCounter = 0;
		this.runtimeStatus = createRuntimeStatus();
		this.volumeRuntimeStatus = createRuntimeStatus({ includeEnrichment: false });
		this.strategyResearchRuntimeStatus = createRuntimeStatus({ includeEnrichment: false });
		this.consecutiveFailures = 0;
		this.breakerState = 'closed';
		this.breakerProbeInFlight = false;
		this.breakerOpenedAt = null;
		this.lastBreakerStateChangeAt = null;
		this.lastAdminPageSentAt = null;
		this.hasActiveOutagePage = false;
		this.enrichmentEvents = [];
		this.baseAttemptStats = createEmptyBaseAttemptStats();
		this.baseAttemptDurations = [];
		this.notifyAdmin = config.notifyAdmin || null;
		this.notificationManager = config.notificationManager || null;
		this.toolMetrics = {};
		this.toolCache = new Map();
		this.toolInFlight = new Map();
		this.sharedToolFailureErrors = new WeakSet();
		this.recordedSharedToolFailureErrors = new WeakSet();
		this.warmupIntervalMs = config.warmupIntervalMs || null;
		this.warmupTimeoutMs = config.warmupTimeoutMs || null;
		this.warmupTelemetry = createEmptyWarmupTelemetry();
		this.warmupSchedulerTimer = null;
		this.isWarmupSchedulerRunning = false;
		this._warmupInFlightPromise = null;
		this._lastEnrichmentFailureReason = null;
		this.mcpToolInventory = new McpToolInventory({
			url: config.url || process.env.TRADINGVIEW_MCP_URL || DEFAULT_TRADINGVIEW_MCP_URL,
			logger: this.logger,
		});
	}

	_resetForTesting() {
		this.stopWarmupScheduler();
		this.warmupTelemetry = createEmptyWarmupTelemetry();
		this._warmupInFlightPromise = null;
		this.runtimeStatus = createRuntimeStatus();
		this.volumeRuntimeStatus = createRuntimeStatus({ includeEnrichment: false });
		this.strategyResearchRuntimeStatus = createRuntimeStatus({ includeEnrichment: false });
		this.consecutiveFailures = 0;
		this.breakerState = 'closed';
		this.breakerProbeInFlight = false;
		this.breakerOpenedAt = null;
		this.lastBreakerStateChangeAt = null;
		this.lastAdminPageSentAt = null;
		this.hasActiveOutagePage = false;
		this.enrichmentEvents = [];
		this._lastEnrichmentFailureReason = null;
		this.baseAttemptStats = createEmptyBaseAttemptStats();
		this.baseAttemptDurations = [];
		this.toolMetrics = {};
		this.toolCache.clear();
		this.toolInFlight.clear();
		this.sharedToolFailureErrors = new WeakSet();
		this.recordedSharedToolFailureErrors = new WeakSet();
		if (this.mcpToolInventory && typeof this.mcpToolInventory._resetForTesting === 'function') {
			this.mcpToolInventory._resetForTesting();
		}
	}

	isEnabled() {
		return getRuntimeConfig().ENABLE_TRADINGVIEW_MCP_ENRICHMENT;
	}

	getConfig() {
		const runtimeConfig = getRuntimeConfig();
		const timeoutOverride = remoteConfigService.getRemoteOverride?.('TRADINGVIEW_MCP_TIMEOUT_MS');
		const rawTimeout = this.config.timeoutMs ?? timeoutOverride ?? runtimeConfig.TRADINGVIEW_MCP_TIMEOUT_MS;
		const timeoutMs = parseInt(rawTimeout, 10);
		const maxRetries = parseInt(this.config.maxRetries || runtimeConfig.TRADINGVIEW_MCP_MAX_RETRIES, 10);
		const defaultExchange = (
			this.config.defaultExchange || runtimeConfig.TRADINGVIEW_MCP_DEFAULT_EXCHANGE || 'BINANCE'
		).toUpperCase();
		const defaultTimeframe = normalizeTradingViewTimeframe(
			this.config.defaultTimeframe || runtimeConfig.TRADINGVIEW_MCP_DEFAULT_TIMEFRAME || '1h',
			'1h',
		);
		const enrichmentBudgetOverride = remoteConfigService.getRemoteOverride?.('TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS');
		const rawEnrichmentBudget = this.config.enrichmentBudgetMs ?? enrichmentBudgetOverride ?? runtimeConfig.TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS;
		const enrichmentBudgetMs = parseInt(
			rawEnrichmentBudget,
			10,
		);
		const getExplicitBreakerSetting = (key) => {
			const remoteValue = remoteConfigService.getRemoteOverride?.(key);
			if (remoteValue !== undefined) return remoteValue;

			const rawEnvironmentValue = process.env[key];
			if (rawEnvironmentValue === undefined) return undefined;
			const parsedEnvironmentValue = Number(rawEnvironmentValue);
			if (!Number.isSafeInteger(parsedEnvironmentValue)
				|| parsedEnvironmentValue <= 0
				|| runtimeConfig[key] !== parsedEnvironmentValue) {
				return undefined;
			}
			return runtimeConfig[key];
		};
		const breakerThreshold = parseInt(
			this.config.breakerThreshold
				?? getExplicitBreakerSetting('TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD')
				?? getExplicitBreakerSetting('CIRCUIT_BREAKER_THRESHOLD')
				?? runtimeConfig.TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD,
			10,
		);
		const breakerCooldownMs = parseInt(
			this.config.breakerCooldownMs
				?? getExplicitBreakerSetting('TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS')
				?? getExplicitBreakerSetting('CIRCUIT_BREAKER_COOLDOWN_MS')
				?? runtimeConfig.TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS,
			10,
		);
		const pageCooldownMs = parseInt(
			this.config.pageCooldownMs || runtimeConfig.TRADINGVIEW_MCP_PAGE_COOLDOWN_MS,
			10,
		);
		const cacheTtlMs = parseInt(
			this.config.cacheTtlMs ?? runtimeConfig.TRADINGVIEW_MCP_CACHE_TTL_MS,
			10,
		);
		const cacheEnabled = typeof this.config.cacheEnabled === 'boolean'
			? this.config.cacheEnabled
			: runtimeConfig.ENABLE_TRADINGVIEW_MCP_CACHE;

		const url = this.config.url || process.env.TRADINGVIEW_MCP_URL || DEFAULT_TRADINGVIEW_MCP_URL;
		if (this.mcpToolInventory) {
			this.mcpToolInventory.setUrl(url);
		}

		return {
			url,
			timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 12000,
			maxRetries: Number.isFinite(maxRetries) && maxRetries >= 0 ? maxRetries : 3,
			defaultExchange,
			defaultTimeframe,
			enrichmentBudgetMs: Number.isFinite(enrichmentBudgetMs) && enrichmentBudgetMs > 0 ? enrichmentBudgetMs : 12000,
			breakerThreshold: Number.isFinite(breakerThreshold) && breakerThreshold > 0 ? breakerThreshold : 5,
			breakerCooldownMs: Number.isFinite(breakerCooldownMs) && breakerCooldownMs > 0 ? breakerCooldownMs : 600000,
			pageCooldownMs: Number.isFinite(pageCooldownMs) && pageCooldownMs > 0 ? pageCooldownMs : 3600000,
			cacheEnabled,
			cacheTtlMs: Number.isFinite(cacheTtlMs) && cacheTtlMs > 0 ? cacheTtlMs : DEFAULT_TRADINGVIEW_MCP_CACHE_TTL_MS,
		};
	}

	getBreakerState() {
		if (this.breakerState === 'open') {
			const { breakerCooldownMs } = this.getConfig();
			const openedTime = this.breakerOpenedAt ? new Date(this.breakerOpenedAt).getTime() : 0;
			if (Date.now() - openedTime >= breakerCooldownMs) {
				this.breakerState = 'half-open';
				this.breakerProbeInFlight = false;
				this.lastBreakerStateChangeAt = new Date().toISOString();
				this._resetToolMetricsLastErrorCategory();
			}
		}
		return this.breakerState;
	}

	isBreakerOpen() {
		return this.getBreakerState() === 'open';
	}

	getCircuitBreakerStatus() {
		const state = this.getBreakerState();
		const { breakerThreshold, breakerCooldownMs } = this.getConfig();
		return {
			state,
			consecutiveFailures: this.consecutiveFailures,
			openedAt: this.breakerOpenedAt,
			lastStateChangeAt: this.lastBreakerStateChangeAt,
			failureThreshold: breakerThreshold,
			cooldownMs: breakerCooldownMs,
		};
	}

	_getConfigParamSource(paramName) {
		if (this.config && this.config[paramName] !== undefined) {
			return 'override';
		}
		const envMap = {
			timeoutMs: 'TRADINGVIEW_MCP_TIMEOUT_MS',
			enrichmentBudgetMs: 'TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS',
		};
		const envKey = envMap[paramName];
		if (envKey) {
			const remoteVal = remoteConfigService.getRemoteOverride?.(envKey);
			if (remoteVal !== undefined) {
				return 'remote';
			}
			if (process.env[envKey] !== undefined) {
				return 'env';
			}
		}
		return 'default';
	}

	isWarmupEnabled() {
		const runtimeConfig = getRuntimeConfig();
		return typeof this.config.warmupEnabled === 'boolean'
			? this.config.warmupEnabled
			: Boolean(runtimeConfig.ENABLE_TRADINGVIEW_MCP_WARMUP);
	}

	getWarmupConfig() {
		const runtimeConfig = getRuntimeConfig();
		const rawInterval = this.warmupIntervalMs || this.config.warmupIntervalMs || runtimeConfig.TRADINGVIEW_MCP_WARMUP_INTERVAL_MS;
		const rawTimeout = this.warmupTimeoutMs || this.config.warmupTimeoutMs || runtimeConfig.TRADINGVIEW_MCP_WARMUP_TIMEOUT_MS;
		const intervalMs = parseInt(rawInterval, 10);
		const timeoutMs = parseInt(rawTimeout, 10);
		return {
			enabled: this.isWarmupEnabled(),
			intervalMs: Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 600000,
			timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000,
		};
	}

	getWarmupStatus() {
		const cfg = this.getWarmupConfig();
		return {
			enabled: cfg.enabled,
			running: this.isWarmupSchedulerRunning,
			intervalMs: cfg.intervalMs,
			timeoutMs: cfg.timeoutMs,
			lastProbeAt: this.warmupTelemetry.lastProbeAt,
			lastSuccessAt: this.warmupTelemetry.lastSuccessAt,
			lastFailureAt: this.warmupTelemetry.lastFailureAt,
			lastDurationMs: this.warmupTelemetry.lastDurationMs,
			lastStatus: this.warmupTelemetry.lastStatus,
			lastErrorReason: this.warmupTelemetry.lastErrorReason,
			consecutiveFailures: this.warmupTelemetry.consecutiveFailures,
			totalProbes: this.warmupTelemetry.totalProbes,
			successCount: this.warmupTelemetry.successCount,
			failureCount: this.warmupTelemetry.failureCount,
		};
	}

	async probeWarmup(options = {}) {
		if (this._warmupInFlightPromise) {
			return this._warmupInFlightPromise;
		}
		this._warmupInFlightPromise = this._executeWarmupProbe(options).finally(() => {
			this._warmupInFlightPromise = null;
		});
		return this._warmupInFlightPromise;
	}

	async _executeWarmupProbe(options = {}) {
		const startedAt = Date.now();
		const probeAt = new Date().toISOString();
		this.warmupTelemetry.lastProbeAt = probeAt;
		this.warmupTelemetry.totalProbes += 1;
		this.warmupTelemetry.lastStatus = 'running';

		const cfg = this.getWarmupConfig();
		const timeoutMs = options.timeoutMs || cfg.timeoutMs;

		try {
			const initPayload = {
				jsonrpc: '2.0',
				id: ++this.requestCounter,
				method: 'initialize',
				params: {
					protocolVersion: '2024-11-05',
					capabilities: {},
					clientInfo: { name: 'cabros-bot-warmup', version: '1.0.0' },
				},
			};

			await this._rpcRequest(initPayload, { timeoutMs, isWarmup: true });

			const durationMs = Math.max(0, Date.now() - startedAt);
			this.warmupTelemetry.lastSuccessAt = new Date().toISOString();
			this.warmupTelemetry.lastDurationMs = durationMs;
			this.warmupTelemetry.lastStatus = 'success';
			this.warmupTelemetry.lastErrorReason = null;
			this.warmupTelemetry.consecutiveFailures = 0;
			this.warmupTelemetry.successCount += 1;

			if (this.breakerState === 'open' || this.breakerState === 'half-open') {
				this.breakerState = 'closed';
				this.breakerProbeInFlight = false;
				this.breakerOpenedAt = null;
				this.lastBreakerStateChangeAt = new Date().toISOString();
				this.consecutiveFailures = 0;
			}

			return { success: true, durationMs };
		} catch (error) {
			const durationMs = Math.max(0, Date.now() - startedAt);
			const isTimeout = error.name === 'AbortError' || /timeout|aborted/i.test(error.message);
			this.warmupTelemetry.lastFailureAt = new Date().toISOString();
			this.warmupTelemetry.lastDurationMs = durationMs;
			this.warmupTelemetry.lastStatus = isTimeout ? 'timeout' : 'failed';
			this.warmupTelemetry.lastErrorReason = error.message;
			this.warmupTelemetry.consecutiveFailures += 1;
			this.warmupTelemetry.failureCount += 1;
			this.logger?.warn?.(`[TradingViewMcpService] Warmup probe failed: ${error.message}`);
			return { success: false, error: error.message, durationMs };
		}
	}

	_shouldUseNativeProvider() {
		return resolveProviderMode() === 'native';
	}

	shouldFallbackToNative() {
		const mode = resolveProviderMode();
		if (mode === 'native') return true;
		if (mode === 'mcp') return false;
		const remoteOverride = remoteConfigService.getRemoteOverride?.('ENABLE_TRADINGVIEW_MCP_ENRICHMENT');
		const envExplicitlyDisabled = String(process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT || '').trim().toLowerCase() === 'false';
		const explicitlyDisabled = !this.isEnabled() && (remoteOverride === false || envExplicitlyDisabled);
		return explicitlyDisabled || this.isBreakerOpen();
	}

	startWarmupScheduler() {
		if (resolveProviderMode() === 'native') {
			return false;
		}
		if (this.isWarmupSchedulerRunning) {
			return true;
		}
		if (!this.isWarmupEnabled()) {
			return false;
		}
		this.isWarmupSchedulerRunning = true;
		const scheduleNext = () => {
			if (!this.isWarmupSchedulerRunning) return;
			const { intervalMs } = this.getWarmupConfig();
			this.warmupSchedulerTimer = setTimeout(async () => {
				if (!this.isWarmupSchedulerRunning) return;
				if (resolveProviderMode() === 'native') {
					scheduleNext();
					return;
				}
				try {
					await this.probeWarmup();
				} catch (err) {
					this.logger?.warn?.(`[TradingViewMcpService] Scheduled warmup probe error: ${err.message}`);
				}
				scheduleNext();
			}, intervalMs);
			if (typeof this.warmupSchedulerTimer?.unref === 'function') {
				this.warmupSchedulerTimer.unref();
			}
		};
		scheduleNext();
		return true;
	}

	async stopWarmupScheduler() {
		this.isWarmupSchedulerRunning = false;
		if (this.warmupSchedulerTimer) {
			clearTimeout(this.warmupSchedulerTimer);
			this.warmupSchedulerTimer = null;
		}
		if (this._warmupInFlightPromise) {
			try {
				await this._warmupInFlightPromise;
			} catch {
				// Shutdown still completes if the warmup failed.
			}
		}
	}

	getStatus({ enabled = this.isEnabled(), runtimeStatus = this.runtimeStatus } = {}) {
		const { url } = this.getConfig();
		const configured = typeof url === 'string' && url.trim().length > 0;
		const circuitBreaker = this.getCircuitBreakerStatus();
		const baseStatus = !enabled ? 'disabled' : !configured ? 'misconfigured' : runtimeStatus.status;
		const status = baseStatus === 'ready' && circuitBreaker.state === 'open' ? 'degraded' : baseStatus;

		const cfg = this.getConfig();
		const statusDetails = {
			enabled,
			configured,
			...runtimeStatus,
			circuitBreaker,
			ready: enabled && configured && status === 'ready' && circuitBreaker.state !== 'open',
			status,
		};
		if (runtimeStatus === this.runtimeStatus) {
			statusDetails.timeoutMs = cfg.timeoutMs;
			statusDetails.timeoutSource = this._getConfigParamSource('timeoutMs');
			statusDetails.enrichmentBudgetMs = cfg.enrichmentBudgetMs;
			statusDetails.enrichmentBudgetSource = this._getConfigParamSource('enrichmentBudgetMs');
			statusDetails.warmup = this.getWarmupStatus();
			statusDetails.mcpTools = this.getMcpToolsSync();
		}
		if (statusDetails.enrichment && runtimeStatus === this.runtimeStatus) {
			statusDetails.enrichment = {
				...statusDetails.enrichment,
				alertPath: this._getAlertPathEnrichmentStatus(),
				baseAttempts: this._getBaseAttemptStats(),
			};
		}
		if (enabled && runtimeStatus === this.runtimeStatus) {
			statusDetails.toolMetrics = this.getToolMetrics();
		}

		return statusDetails;
	}

	getVolumeConfirmationStatus({ enabled = this.isEnabled() } = {}) {
		return this.getStatus({ enabled, runtimeStatus: this.volumeRuntimeStatus });
	}

	getStrategyResearchStatus({ enabled = this.isEnabled() } = {}) {
		return this.getStatus({ enabled, runtimeStatus: this.strategyResearchRuntimeStatus });
	}

	async getMcpTools({ discover = true } = {}) {
		if (!this.mcpToolInventory) {
			return {
				discovered: [],
				wired: {},
				discoveredAt: null,
				discoveredSource: 'fallback-static-catalog',
			};
		}
		return this.mcpToolInventory.snapshot({ discover });
	}

	getMcpToolsSync() {
		if (this._shouldUseNativeProvider()) {
			return {
				discovered: [],
				wired: {},
				discoveredAt: null,
				discoveredSource: 'native-provider-active',
			};
		}
		if (!this.mcpToolInventory) {
			return {
				discovered: [],
				wired: {},
				discoveredAt: null,
				discoveredSource: 'fallback-static-catalog',
			};
		}
		return this.mcpToolInventory.snapshotSync();
	}

	getScannerErrorCategoryCounts() {
		const counts = (this.runtimeStatus && this.runtimeStatus.errorCategoryCounts) || createEmptyErrorCategoryCounts();
		return { ...counts };
	}

	getToolMetrics() {
		const result = {};
		for (const [toolName, metric] of Object.entries(this.toolMetrics)) {
			result[toolName] = { ...metric };
		}
		return result;
	}

	_evictToolMetricsIfAtCapacity() {
		if (Object.keys(this.toolMetrics).length < MAX_TRACKED_MCP_TOOLS) {
			return;
		}
		let oldestTool = null;
		let oldestCallAt = null;
		for (const [toolName, metric] of Object.entries(this.toolMetrics)) {
			if (oldestCallAt === null || (metric.lastCallAt || '') < oldestCallAt) {
				oldestTool = toolName;
				oldestCallAt = metric.lastCallAt || '';
			}
		}
		if (oldestTool !== null) {
			delete this.toolMetrics[oldestTool];
		}
	}

	_ensureToolMetric(toolName) {
		if (!Object.prototype.hasOwnProperty.call(this.toolMetrics, toolName)) {
			this._evictToolMetricsIfAtCapacity();
			this.toolMetrics[toolName] = {
				callCount: 0,
				successCount: 0,
				failureCount: 0,
				timeoutCount: 0,
				totalDurationMs: 0,
				averageDurationMs: 0,
				lastCallAt: null,
				lastErrorCategory: null,
			};
		}
		return this.toolMetrics[toolName];
	}

	_recordToolSuccess(toolName, durationMs) {
		const metric = this._ensureToolMetric(toolName);
		metric.callCount += 1;
		metric.successCount += 1;
		metric.totalDurationMs += durationMs;
		metric.averageDurationMs = Math.round(metric.totalDurationMs / metric.callCount);
		metric.lastCallAt = new Date().toISOString();
		metric.lastErrorCategory = null;
	}

	_recordToolFailure(toolName, durationMs, error) {
		const metric = this._ensureToolMetric(toolName);
		const errorCategory = this._getErrorCategory(error);
		metric.callCount += 1;
		metric.failureCount += 1;
		if (errorCategory === 'timeout') {
			metric.timeoutCount += 1;
		}
		metric.totalDurationMs += durationMs;
		metric.averageDurationMs = Math.round(metric.totalDurationMs / metric.callCount);
		metric.lastCallAt = new Date().toISOString();
		metric.lastErrorCategory = errorCategory;
	}

	_resetToolMetricsLastErrorCategory() {
		for (const metric of Object.values(this.toolMetrics)) {
			metric.lastErrorCategory = null;
		}
	}

	async _instrumentToolCall(toolName, operation, { signal } = {}) {
		const startTime = Date.now();
		try {
			const result = await operation();
			const durationMs = Math.max(0, Date.now() - startTime);
			this._recordToolSuccess(toolName, durationMs);
			return result;
		} catch (error) {
			if (signal && signal.aborted && getAbortMessage(signal, '') === 'Job cancelled by user') {
				throw error;
			}
			const durationMs = Math.max(0, Date.now() - startTime);
			this._recordToolFailure(toolName, durationMs, error);
			throw error;
		}
	}

	async persistRuntimeStatus(options = {}) {
		const firestore = options.firestore || alertStorageService.getFirestore();
		if (!firestore) {
			return false;
		}
		const timeoutMs = options.timeoutMs || DEFAULT_HEARTBEAT_TIMEOUT_MS;
		const status = this.getStatus({ enabled: true });
		const adminMod = getFirebaseAdmin();
		const payload = {
			worker: 'tradingview-mcp',
			status: status.status,
			lastCheckedAt: status.lastCheckedAt || null,
			lastSuccessAt: status.lastSuccessAt || null,
			lastFailureAt: status.lastFailureAt || null,
			lastErrorCategory: status.lastErrorCategory || null,
			consecutiveFailures: this.consecutiveFailures,
			circuitBreaker: this.getCircuitBreakerStatus(),
			updatedAt: adminMod?.firestore?.Timestamp?.fromDate
				? adminMod.firestore.Timestamp.fromDate(new Date())
				: new Date().toISOString(),
		};
		try {
			const writePromise = firestore
				.collection(HEARTBEAT_COLLECTION_NAME)
				.doc(TRADINGVIEW_MCP_HEARTBEAT_DOCUMENT_ID)
				.set(payload, { merge: true });
			await awaitWithTimeout(writePromise, timeoutMs, 'TradingView MCP status persist timed out');
			return true;
		} catch (error) {
			this.logger?.warn?.(`[TradingViewMcpService] Failed to persist runtime status: ${error.message}`);
			return false;
		}
	}

	async syncDurableStatus(options = {}) {
		const firestore = options.firestore || alertStorageService.getFirestore();
		if (!firestore) {
			return null;
		}
		const timeoutMs = options.timeoutMs || DEFAULT_HEARTBEAT_TIMEOUT_MS;
		try {
			const docPromise = firestore
				.collection(HEARTBEAT_COLLECTION_NAME)
				.doc(TRADINGVIEW_MCP_HEARTBEAT_DOCUMENT_ID)
				.get();
			const snapshot = await awaitWithTimeout(docPromise, timeoutMs, 'TradingView MCP status fetch timed out');
			if (!snapshot || !snapshot.exists) {
				return null;
			}
			const data = (typeof snapshot.data === 'function' ? snapshot.data() : snapshot.data) || {};
			if (data.status) {
				const remoteCheckedAtMs = data.lastCheckedAt ? new Date(data.lastCheckedAt).getTime() : 0;
				const localCheckedAtMs = this.runtimeStatus.lastCheckedAt ? new Date(this.runtimeStatus.lastCheckedAt).getTime() : 0;
				if (this.runtimeStatus.status === 'unknown' || remoteCheckedAtMs >= localCheckedAtMs) {
					this.runtimeStatus = {
						...this.runtimeStatus,
						status: data.status,
						lastCheckedAt: data.lastCheckedAt || this.runtimeStatus.lastCheckedAt,
						lastSuccessAt: data.lastSuccessAt || this.runtimeStatus.lastSuccessAt,
						lastFailureAt: data.lastFailureAt || this.runtimeStatus.lastFailureAt,
						lastErrorCategory: data.lastErrorCategory !== undefined ? data.lastErrorCategory : this.runtimeStatus.lastErrorCategory,
					};
					if (Number.isFinite(data.consecutiveFailures)) {
						this.consecutiveFailures = Math.max(this.consecutiveFailures, data.consecutiveFailures);
					}
					if (data.circuitBreaker && data.circuitBreaker.state === 'open') {
						this.breakerState = 'open';
						if (data.circuitBreaker.openedAt) {
							this.breakerOpenedAt = data.circuitBreaker.openedAt;
						}
					}
				}
			}
			return this.getStatus({ enabled: true });
		} catch (error) {
			this.logger?.warn?.(`[TradingViewMcpService] Failed to sync durable status: ${error.message}`);
			return null;
		}
	}

	async enrichFromAlertText(alertText, options = {}) {
		const { defaultTimeframe } = this.getConfig();
		const parsed = parseTradingViewSignal(alertText, { defaultTimeframe });
		if (!parsed) {
			return null;
		}

		return this.enrichFromSignal(parsed, options);
	}

	async enrichFromAlertTextWithNative(alertText, options = {}) {
		const { defaultTimeframe } = this.getConfig();
		const parsed = parseTradingViewSignal(alertText, { defaultTimeframe });
		if (!parsed) {
			return null;
		}

		return this.enrichFromSignalWithNative(parsed, options);
	}

	async enrichFromSignalWithNative(parsedSignal, options = {}) {
		const cfg = this.getConfig();
		const budgetMs = options.budgetMs || cfg.enrichmentBudgetMs;
		const budgetController = new AbortController();
		let budgetTimer = null;
		if (budgetMs > 0) {
			budgetTimer = setTimeout(() => {
				budgetController.abort(createBudgetExhaustedError(`TradingView native enrichment budget exceeded (${budgetMs}ms)`));
			}, budgetMs);
		}
		const cleanBudget = () => {
			if (budgetTimer) {
				clearTimeout(budgetTimer);
				budgetTimer = null;
			}
		};
		return this._enrichFromSignalWithNative(parsedSignal, cfg, budgetController, cleanBudget, options);
	}

	async _enrichFromSignalWithNative(parsedSignal, cfg, budgetController, cleanBudget, options = {}) {
		const shouldRecordStatus = options.recordStatus !== false;
		const nativeSignal = options.signal
			? AbortSignal.any([options.signal, budgetController.signal])
			: budgetController.signal;
		try {
			const symbol = parsedSignal.symbol.toUpperCase();
			const requestedExchange = (parsedSignal.exchange || cfg.defaultExchange).toUpperCase();
			const timeframe = normalizeTradingViewTimeframe(parsedSignal.timeframe || parsedSignal.rawTimeframe, cfg.defaultTimeframe);
			const nativeAnalysis = await nativeMarketAnalysisService.analyzeSymbol({
				symbol,
				exchange: requestedExchange,
				timeframe,
				signal: nativeSignal,
			});
			if (nativeAnalysis && nativeAnalysis.supported !== false && nativeAnalysis.status === 'ok') {
				const volumeConfirmationEnabled = Boolean(getRuntimeConfig().ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION);
				const confluenceEnabled = process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT === 'true';
				const multiTimeframeEnabled = process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME === 'true';

				let volumeAnalysis = null;
				if (volumeConfirmationEnabled) {
					try {
						const volRes = await nativeMarketAnalysisService.analyzeVolumeConfirmation({
							symbol,
							exchange: requestedExchange,
							timeframe,
							signal: nativeSignal,
						});
						if (volRes && volRes.supported !== false && volRes.status === 'ok') {
							volumeAnalysis = volRes;
						}
					} catch (err) {
						this.logger?.warn?.(`[TradingViewMcpService] Native volume confirmation fallback failed: ${err.message}`);
					}
				}

				let multiTimeframeAnalysis = null;
				if (multiTimeframeEnabled || confluenceEnabled) {
					try {
						const mtfRes = await nativeMarketAnalysisService.analyzeMultiTimeframe({
							symbol,
							exchange: requestedExchange,
							signal: nativeSignal,
						});
						if (mtfRes && mtfRes.supported !== false && mtfRes.status === 'ok') {
							multiTimeframeAnalysis = mtfRes;
						}
					} catch (err) {
						this.logger?.warn?.(`[TradingViewMcpService] Native multi-timeframe fallback failed: ${err.message}`);
					}
				}

				const confluenceAnalysis = confluenceEnabled && multiTimeframeAnalysis
					? {
						recommendation: multiTimeframeAnalysis.recommendation?.action || 'HOLD',
						action: multiTimeframeAnalysis.recommendation?.action || 'HOLD',
						confidence: multiTimeframeAnalysis.alignment?.confidence || 'medium',
						htf_alignment: multiTimeframeAnalysis.htf_alignment,
					}
					: null;

				const anyOptionalMissing = (volumeConfirmationEnabled && !volumeAnalysis)
					|| (multiTimeframeEnabled && !multiTimeframeAnalysis)
					|| (confluenceEnabled && !confluenceAnalysis);
				const enrichmentStatus = anyOptionalMissing ? 'partial' : 'full';

				if (shouldRecordStatus) {
					const nativeProvider = resolveProviderMode() === 'native' ? 'native' : 'native-fallback';
					this._recordEnrichmentStatus(enrichmentStatus, null, { provider: nativeProvider });
				}
				return this._toEnrichedAlert(
					parsedSignal.rawText || '',
					{
						symbol,
						exchange: requestedExchange,
						timeframe,
						side: parsedSignal.side,
					},
					nativeAnalysis,
					volumeAnalysis,
					confluenceAnalysis,
					multiTimeframeAnalysis,
					enrichmentStatus,
					{
						requestedExchange,
						mappedExchange: requestedExchange,
						mapped: false,
					},
				);
			}
		} catch (err) {
			this.logger?.warn?.(`[TradingViewMcpService] Native enrichment fallback failed: ${err.message}`);
		} finally {
			cleanBudget();
		}
		if (shouldRecordStatus) {
			const nativeProvider = resolveProviderMode() === 'native' ? 'native' : 'native-fallback';
			this._recordEnrichmentStatus('failed', 'native_unavailable', { provider: nativeProvider });
		}
		return null;
	}

	async enrichFromSignal(parsedSignal, options = {}) {
		const shouldRecordStatus = options.recordStatus !== false;
		const cfg = this.getConfig();
		const budgetMs = options.budgetMs || cfg.enrichmentBudgetMs;
		const budgetController = new AbortController();
		let budgetTimer = null;
		if (budgetMs > 0) {
			budgetTimer = setTimeout(() => {
				budgetController.abort(createBudgetExhaustedError(`TradingView MCP enrichment budget exceeded (${budgetMs}ms)`));
			}, budgetMs);
		}
		const cleanBudget = () => {
			if (budgetTimer) {
				clearTimeout(budgetTimer);
				budgetTimer = null;
			}
		};

		if (resolveProviderMode() === 'native') {
			return this._enrichFromSignalWithNative(parsedSignal, cfg, budgetController, cleanBudget, options);
		}
		if (this.isBreakerOpen()) {
			cleanBudget();
			this.logger?.info?.(`[TradingViewMcpService] Circuit breaker is OPEN (${this.consecutiveFailures} consecutive failures); skipping enrichment to fail open immediately.`);
			if (shouldRecordStatus) {
				this._recordEnrichmentStatus('failed', 'circuit_breaker_open');
			}
			return null;
		}

		const budgetStartedAt = Date.now();
		const budgetDeadlineAt = budgetMs > 0 ? budgetStartedAt + budgetMs : null;
		const volumeConfirmationEnabled = getRuntimeConfig().ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION;
		const confluenceEnabled = process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT === 'true';
		const multiTimeframeEnabled = process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME === 'true';
		const optionalEnrichmentEnabled = volumeConfirmationEnabled || confluenceEnabled || multiTimeframeEnabled;
		const baseBudgetMs = budgetDeadlineAt
			? Math.max(1, Math.floor(budgetMs * (optionalEnrichmentEnabled ? 0.75 : 1)))
			: null;
		const baseDeadlineAt = budgetDeadlineAt ? Math.min(budgetDeadlineAt, budgetStartedAt + baseBudgetMs) : null;
		const symbol = parsedSignal.symbol.toUpperCase();
		const requestedExchange = (parsedSignal.exchange || cfg.defaultExchange).toUpperCase();
		// #591: the MCP server cannot resolve several TradingView exchange prefixes
		// and silently falls back to a crypto venue. Resolving the outbound venue
		// here fixes the call without touching the exchange recorded on the alert.
		const resolvedExchange = resolveMcpExchange(requestedExchange);
		const exchange = resolvedExchange.mappedExchange || requestedExchange;
		if (resolvedExchange.mapped && this.logger?.debug) {
			this.logger.debug(`[TradingViewMcpService] ${resolvedExchange.reason} (${requestedExchange} -> ${exchange})`);
		} else if (resolvedExchange.unsupported && this.logger?.debug) {
			this.logger.debug(`[TradingViewMcpService] ${resolvedExchange.reason} for ${symbol}; attempting original venue and failing open if unresolvable`);
		}
		const timeframe = normalizeTradingViewTimeframe(parsedSignal.timeframe || parsedSignal.rawTimeframe, cfg.defaultTimeframe);

		// Create an overall budget controller for the enrichment timeout.
		// When the budget is exceeded, all in-flight MCP calls are aborted.
		const baseBudgetController = new AbortController();
		const retryDelayCapMs = baseBudgetMs ? Math.max(1, Math.floor(baseBudgetMs / Math.max(1, cfg.maxRetries))) : null;
		// #948: window below which a retry cannot complete the three-hop tool
		// call. Capped at half the base sub-budget so an operator who deliberately
		// configured a small budget keeps its retries instead of silently losing
		// them. Zero (retry always allowed) when there is no budget to divide.
		const minViableRetryAttemptMs = baseBudgetMs
			? Math.max(1, Math.min(
				Math.floor(cfg.timeoutMs * MIN_VIABLE_RETRY_ATTEMPT_FRACTION),
				Math.floor(baseBudgetMs / 2),
			))
			: 0;
		const baseBudgetTimer = baseDeadlineAt
			? setTimeout(() => {
				baseBudgetController.abort(createBudgetExhaustedError(`TradingView MCP base analysis budget exceeded (${baseBudgetMs}ms)`));
			}, Math.max(1, baseDeadlineAt - Date.now()))
			: null;
		const baseSignal = AbortSignal.any([budgetController.signal, baseBudgetController.signal]);

		const cleanBaseBudget = () => {
			if (baseBudgetTimer) {
				clearTimeout(baseBudgetTimer);
			}
		};

		const result = await sendWithRetry(async ({ signal: retrySignal, attempt }) => {
			const remainingBaseMs = baseDeadlineAt ? baseDeadlineAt - Date.now() : cfg.timeoutMs;
			if (remainingBaseMs <= 0) {
				return {
					success: false,
					channel: 'tradingview-mcp',
					error: 'TradingView MCP base analysis budget exhausted',
					mcpBudgetExhausted: true,
					retryable: false,
				};
			}
			const attemptController = new AbortController();
			// GH-630: give this attempt whatever is left in the base sub-budget.
			//
			// There is deliberately NO reservation for the remaining backoffs and NO
			// division by the remaining attempt count. Both starved a single tool
			// call, which needs three sequential HTTP hops (initialize,
			// notifications/initialized, tools/call):
			//
			//  - Dividing by the remaining attempts capped attempt 1 at ~679ms per hop
			//    against a call measured at 431-770ms in total, so any marginally slow
			//    hop aborted and the healthy host was reported as `request_failed`.
			//  - Reserving backoff was worse on later attempts, because the reserve is
			//    a FIXED sum while the remaining budget shrinks. After a first attempt
			//    that used its full budget the reserve exceeded what was left and
			//    `Math.max(1, ...)` collapsed attempt 2 to a 1ms timeout - a retry
			//    guaranteed to fail. Measured with production settings (base budget
			//    9000ms, maxRetries=3, backoff cap 3000ms):
			//        attempt 1 fast (770ms)  -> attempt 2 capped 3830ms
			//        attempt 1 slow (2100ms) -> attempt 2 capped 2500ms
			//        attempt 1 timed out     -> attempt 2 capped    1ms  <-- wasted
			//
			// The reserve was redundant anyway: `waitForRetryDelay` in retryHelper
			// already aborts a pending backoff when the shared signal fires, and
			// `remainingBaseMs` is measured against the same base deadline, so an
			// attempt can never outlive the envelope regardless.
			//
			// #948 removes the remaining starvation mode. Handing the retry the whole
			// remainder guaranteed a window too short to finish the tool call, and
			// the resulting abort is our own deadline: it charged the circuit breaker
			// against a healthy host and the generic budget-exhausted result replaced
			// the real provider error, masking the cause. Retries are now issued only
			// while the residual can still fund a viable attempt.
			const attemptTimeoutMs = Math.min(cfg.timeoutMs, Math.max(1, remainingBaseMs));
			const attemptStartedAt = Date.now();
			const attemptTimeoutId = setTimeout(() => {
				// A per-attempt deadline is the same class of event as a drained budget:
				// a client-side time limit, not a provider fault.
				attemptController.abort(createBudgetExhaustedError(
					`TradingView MCP base analysis attempt timeout after ${attemptTimeoutMs}ms`,
				));
			}, attemptTimeoutMs);
			try {
				const combinedSignal = AbortSignal.any([retrySignal || baseSignal, attemptController.signal]);
				const analysis = await this.callCoinAnalysis({ symbol, exchange, timeframe, signal: combinedSignal });
				this._recordBaseAttempt({ durationMs: Date.now() - attemptStartedAt, applied: true });
				return { success: true, channel: 'tradingview-mcp', analysis };
			} catch (error) {
				// A "no data for this symbol/venue" answer is deterministic, not
				// transient (#591): retrying it only burns the enrichment budget.
				const terminal = isDeterministicNoDataError(error) || error?.category === 'not_found';
				// #948: decline the retry when the residual base budget can no longer
				// fund a window that completes the tool call. Decided on THIS
				// attempt's own result so `retryable: false` returns the real
				// provider failure immediately instead of a generic budget message.
				const residualMs = baseDeadlineAt ? baseDeadlineAt - Date.now() : cfg.timeoutMs;
				const nonViableRetry = !terminal && residualMs < minViableRetryAttemptMs;
				this._recordBaseAttempt({ durationMs: Date.now() - attemptStartedAt, nonViableRetry });
				if (nonViableRetry) {
					// Info level: the remedy is a budget change, and a declined retry is
					// otherwise invisible until enrichment is missing from a whole batch.
					this.logger?.info?.(
						`[TradingViewMcpService] Declined non-viable base retry for ${exchange}:${symbol}; residual ${Math.max(0, Math.floor(residualMs))}ms is below the ${minViableRetryAttemptMs}ms viable-attempt floor`,
					);
				}
				return {
					success: false,
					channel: 'tradingview-mcp',
					error: error.message,
					...(error && error.category ? { category: error.category } : {}),
					...(error && Number.isInteger(error.httpStatusCode) ? { httpStatusCode: error.httpStatusCode } : {}),
					// Carry the structural budget marker out of the abort reason so the
					// retry/caller chain can still recognise our own deadline (GH-630).
					...(error && error.mcpBudgetExhausted === true ? { mcpBudgetExhausted: true } : {}),
					nonViableRetry,
					// A deterministic "no data for this symbol/venue" answer will never
					// succeed on a retry, so stop the chain here rather than adding a
					// second stop mechanism - retryHelper already halts on retryable:false.
					retryable: (terminal || nonViableRetry || error?.retryable === false || error?.category === 'provider_unavailable') ? false : true,
				};
			} finally {
				clearTimeout(attemptTimeoutId);
			}
		}, cfg.maxRetries, this.logger, {
			signal: baseSignal,
			maxRetryDelayMs: retryDelayCapMs,
		});
		cleanBaseBudget();

		// Budget still applies for volume confirmation, but the budget timer
		// is stopped after the entire enrichment (coin + volume) completes.
		if (!result.success) {
			cleanBudget();
			// Preserve the budget-exhaustion marker across the wrapper message, so the
			// classifier still recognises our own deadline after the error is re-wrapped.
			const failure = new Error(`TradingView MCP call failed: ${result.error || 'unknown error'}`);
			if (result.category) {
				failure.category = result.category;
			}
			if (Number.isInteger(result.httpStatusCode)) {
				failure.httpStatusCode = result.httpStatusCode;
			}
			if (result.mcpBudgetExhausted === true) {
				failure.mcpBudgetExhausted = true;
			}
			if (result.retryable === false) {
				failure.retryable = false;
			}
			if (shouldRecordStatus) {
				this._recordEnrichmentStatus('failed', this._formatFailureReason(failure));
			}
			throw failure;
		}

		let volumeAnalysis = null;
		let optionalEnrichmentPartial = false;
		if (volumeConfirmationEnabled) {
			const remainingBudgetMs = budgetDeadlineAt ? budgetDeadlineAt - Date.now() : cfg.timeoutMs;
			if (remainingBudgetMs <= 0) {
				optionalEnrichmentPartial = true;
			} else {
				const volumeTimeoutMs = Math.min(5000, Math.max(1, remainingBudgetMs));
				const controller = new AbortController();
				const timeoutId = setTimeout(() => {
					controller.abort(createBudgetExhaustedError(`TradingView MCP volume confirmation timeout after ${volumeTimeoutMs}ms`));
				}, volumeTimeoutMs);

				const vResult = await sendWithRetry(async ({ signal: retrySignal }) => {
					try {
						const combinedSignal = AbortSignal.any([retrySignal || controller.signal, controller.signal, budgetController.signal]);
						const volConfirm = await this.callVolumeConfirmation({ symbol, exchange, timeframe, signal: combinedSignal });
						return { success: true, channel: 'tradingview-mcp', volConfirm };
					} catch (error) {
						return {
							success: false,
							channel: 'tradingview-mcp',
							error: error.message,
							...(error && error.category ? { category: error.category } : {}),
							...(error && Number.isInteger(error.httpStatusCode) ? { httpStatusCode: error.httpStatusCode } : {}),
							retryable: (error?.retryable === false || error?.category === 'provider_unavailable') ? false : true,
						};
					}
				}, 1, this.logger, { signal: AbortSignal.any([controller.signal, budgetController.signal]) });

				clearTimeout(timeoutId);

				if (vResult.success) {
					volumeAnalysis = vResult.volConfirm;
				} else {
					optionalEnrichmentPartial = true;
					this.logger.warn(`[TradingViewMcpService] Volume confirmation failed for ${symbol}: ${vResult.error || 'unknown error'}`);
				}
			}
		}

		// Confluence enrichment: optional call to combined_analysis for broader context
		// Gated by ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT=true (fail-open: errors do not block delivery).
		// The confluence call is wired to BOTH its own per-call timeout AND the overall budget signal
		// (via AbortSignal.any) so an exhausted enrichment budget cancels it immediately.
		let confluenceAnalysis = null;
		if (confluenceEnabled && !budgetController.signal.aborted) {
			const remainingBudgetMs = budgetDeadlineAt ? budgetDeadlineAt - Date.now() : cfg.timeoutMs;
			if (remainingBudgetMs <= 0) {
				optionalEnrichmentPartial = true;
				this._recordConfluenceOutcome({ budgetExhausted: true });
			} else {
				const confluenceTimeoutMs = Math.min(8000, Math.max(1, remainingBudgetMs));
				const confluenceController = new AbortController();
				const confluenceTimeoutId = setTimeout(() => {
					confluenceController.abort(new Error(`TradingView MCP confluence timeout after ${confluenceTimeoutMs}ms`));
				}, confluenceTimeoutMs);

				// Respect both the per-call timeout and the overall enrichment budget
				const combinedSignal = AbortSignal.any([confluenceController.signal, budgetController.signal]);
				// These counters count CALLS, not enrichments. One alert enrichment issues up
				// to two confluence calls (combined_analysis, then multi_timeframe_analysis when
				// enabled), so each call records its own attempt and exactly one outcome. The
				// alternative - one attempt per enrichment - makes applied+failed<=attempted
				// arithmetically impossible, because a budget-starved second call would then be
				// charged to the first call's attempt and be reported as both applied and failed.
				this._recordConfluenceOutcome({ attempted: true });

				try {
					confluenceAnalysis = await this.callCombinedAnalysis({
						symbol,
						exchange,
						timeframe,
						signal: combinedSignal,
					});
					this._recordConfluenceOutcome({ applied: true });
					console.debug(`[TradingViewMcpService] Confluence analysis fetched for ${symbol}`);
				} catch (error) {
					optionalEnrichmentPartial = true;
					this._recordConfluenceOutcome({ failed: true, error });
					this.logger.warn(`[TradingViewMcpService] Confluence enrichment failed for ${symbol} (fail-open): ${error.message}`);
				} finally {
					clearTimeout(confluenceTimeoutId);
				}
			}
		} else if (confluenceEnabled) {
			optionalEnrichmentPartial = true;
			this._recordConfluenceOutcome({ budgetExhausted: true });
		}

		// Multi-timeframe enrichment: optional call to multi_timeframe_analysis for higher-timeframe
		// trend alignment. Gated independently by ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME=true
		// so it runs whether or not confluence enrichment is enabled (fail-open: errors do not block
		// delivery). Respects both the per-call timeout and the overall enrichment budget signal.
		let multiTimeframeAnalysis = null;
		if (multiTimeframeEnabled) {
			const remainingBudgetMs = budgetDeadlineAt ? budgetDeadlineAt - Date.now() : cfg.timeoutMs;
			if (budgetController.signal.aborted || remainingBudgetMs <= 0) {
				optionalEnrichmentPartial = true;
				this._recordConfluenceOutcome({ budgetExhausted: true });
			} else {
				const multiTimeframeTimeoutMs = Math.min(8000, Math.max(1, remainingBudgetMs));
				const multiTimeframeController = new AbortController();
				const multiTimeframeTimeoutId = setTimeout(() => {
					multiTimeframeController.abort(new Error(`TradingView MCP multi-timeframe timeout after ${multiTimeframeTimeoutMs}ms`));
				}, multiTimeframeTimeoutMs);
				const combinedSignal = AbortSignal.any([multiTimeframeController.signal, budgetController.signal]);
				this._recordConfluenceOutcome({ attempted: true });

				try {
					multiTimeframeAnalysis = await this.callMultiTimeframeAnalysis({
						symbol,
						exchange,
						signal: combinedSignal,
					});
					this._recordConfluenceOutcome({ applied: true });
					console.debug(`[TradingViewMcpService] Multi-timeframe confluence analysis fetched for ${symbol}`);
				} catch (error) {
					optionalEnrichmentPartial = true;
					this._recordConfluenceOutcome({ failed: true, error });
					this.logger.warn(`[TradingViewMcpService] Multi-timeframe enrichment failed for ${symbol} (fail-open): ${error.message}`);
				} finally {
					clearTimeout(multiTimeframeTimeoutId);
				}
			}
		}

		cleanBudget();
		const enrichmentStatus = optionalEnrichmentPartial ? 'partial' : 'full';
		if (shouldRecordStatus) {
			this._recordEnrichmentStatus(enrichmentStatus);
		}

		if (options.tokenUsage) {
			if (typeof options.tokenUsage.addSource === 'function') {
				if (result.analysis?.tokenUsage) {
					options.tokenUsage.addSource('tradingviewMcp', result.analysis.tokenUsage);
				}
				if (volumeAnalysis?.tokenUsage) {
					options.tokenUsage.addSource('volumeConfirmation', volumeAnalysis.tokenUsage);
				}
				if (confluenceAnalysis?.tokenUsage) {
					options.tokenUsage.addSource('confluence', confluenceAnalysis.tokenUsage);
				}
			} else if (typeof options.tokenUsage.addUsage === 'function') {
				if (result.analysis?.tokenUsage) options.tokenUsage.addUsage(result.analysis.tokenUsage);
				if (volumeAnalysis?.tokenUsage) options.tokenUsage.addUsage(volumeAnalysis.tokenUsage);
				if (confluenceAnalysis?.tokenUsage) options.tokenUsage.addUsage(confluenceAnalysis.tokenUsage);
			}
		}

		return this._toEnrichedAlert(parsedSignal.rawText || '', { symbol, exchange, timeframe, side: parsedSignal.side }, result.analysis, volumeAnalysis, confluenceAnalysis, multiTimeframeAnalysis, enrichmentStatus, {
			requestedExchange,
			requestedExchangeMappedTo: resolvedExchange.mapped ? exchange : null,
		});
	}

	async callCoinAnalysis({ symbol, exchange, timeframe, signal, providerMode }) {
		if (providerMode !== 'mcp' && this._shouldUseNativeProvider()) {
			return nativeMarketAnalysisService.analyzeSymbol({ symbol, exchange, timeframe, signal });
		}
		const cacheOutcome = { hit: false };
		return this._withRuntimeStatus(async () => {
			const rpcResult = await this._callTool('coin_analysis', {
				symbol,
				exchange,
				timeframe,
			}, {
				signal,
				validateResult: result => this._validateAnalysisPayload(result, 'coin_analysis'),
				onCacheHit: () => { cacheOutcome.hit = true; },
			});
			const normalizedResult = this._unwrapSchemaResult(rpcResult);

			if (normalizedResult && normalizedResult.error) {
				throw createToolResultError(normalizedResult.error);
			}

			if (!normalizedResult || typeof normalizedResult !== 'object' || Array.isArray(normalizedResult)) {
				throw new Error('TradingView MCP coin_analysis returned invalid payload');
			}

			return normalizedResult;
		}, { signal, shouldRecordSuccess: () => !cacheOutcome.hit, toolName: 'coin_analysis' });
	}

	async analyzeSymbolIdentifier({ raw, exchange, symbol, timeframe, analysisMode, signal }) {
		if (this._shouldUseNativeProvider()) {
			const nativeResult = analysisMode === 'combined'
				? await nativeMarketAnalysisService.analyzeCombined({ symbol, exchange, timeframe, signal })
				: await nativeMarketAnalysisService.analyzeSymbol({ symbol, exchange, timeframe, signal });
			return {
				...nativeResult,
				requested_symbol: raw,
				requested_exchange: exchange,
				requested_timeframe: timeframe,
			};
		}
		const cfg = this.getConfig();
		const result = await sendWithRetry(async () => {
			try {
				let analysis;
				if (analysisMode === 'combined') {
					analysis = await this.callCombinedAnalysis({ symbol, exchange, timeframe, signal });
				} else {
					analysis = await this.callCoinAnalysis({ symbol, exchange, timeframe, signal });
				}
				return { success: true, channel: 'tradingview-mcp', analysis };
			} catch (error) {
				return {
					success: false,
					channel: 'tradingview-mcp',
					error: error.message,
					...(error && error.category ? { category: error.category } : {}),
					...(error && Number.isInteger(error.httpStatusCode) ? { httpStatusCode: error.httpStatusCode } : {}),
					retryable: (error?.retryable === false || error?.category === 'provider_unavailable') ? false : true,
				};
			}
		}, cfg.maxRetries, this.logger, { signal });

		if (!result.success) {
			const error = new Error(`TradingView MCP call failed for ${raw || `${exchange}:${symbol}`}: ${result.error || 'unknown error'}`);
			if (result.category) error.category = result.category;
			if (Number.isInteger(result.httpStatusCode)) error.httpStatusCode = result.httpStatusCode;
			if (result.retryable === false) error.retryable = false;
			throw error;
		}

		return {
			...result.analysis,
			requested_symbol: raw,
			requested_exchange: exchange,
			requested_timeframe: timeframe,
		};
	}

	async callCombinedAnalysis({ symbol, exchange, timeframe, signal }) {
		if (this._shouldUseNativeProvider()) {
			return nativeMarketAnalysisService.analyzeCombined({ symbol, exchange, timeframe, signal });
		}
		const cacheOutcome = { hit: false };
		return this._withRuntimeStatus(async () => {
			const rpcResult = await this._callTool('combined_analysis', {
				symbol,
				exchange,
				timeframe,
			}, {
				signal,
				validateResult: result => this._validateAnalysisPayload(result, 'combined_analysis'),
				onCacheHit: () => { cacheOutcome.hit = true; },
			});
			const normalizedResult = this._unwrapSchemaResult(rpcResult);

			if (normalizedResult && normalizedResult.error) {
				throw createToolResultError(normalizedResult.error);
			}

			if (!normalizedResult || typeof normalizedResult !== 'object' || Array.isArray(normalizedResult)) {
				throw new Error('TradingView MCP combined_analysis returned invalid payload');
			}

			return normalizedResult;
		}, { signal, shouldRecordSuccess: () => !cacheOutcome.hit, toolName: 'combined_analysis' });
	}

	async callMultiTimeframeAnalysis({ symbol, exchange, signal, providerMode }) {
		if (providerMode !== 'mcp' && this._shouldUseNativeProvider()) {
			return nativeMarketAnalysisService.analyzeMultiTimeframe({ symbol, exchange, signal });
		}
		const cacheOutcome = { hit: false };
		return this._withRuntimeStatus(async () => {
			const rpcResult = await this._callTool('multi_timeframe_analysis', {
				symbol,
				exchange,
			}, {
				signal,
				validateResult: result => this._validateAnalysisPayload(result, 'multi_timeframe_analysis'),
				onCacheHit: () => { cacheOutcome.hit = true; },
			});
			const normalizedResult = this._unwrapSchemaResult(rpcResult);

			if (normalizedResult && normalizedResult.error) {
				throw createToolResultError(normalizedResult.error);
			}

			if (!normalizedResult || typeof normalizedResult !== 'object' || Array.isArray(normalizedResult)) {
				throw new Error('TradingView MCP multi_timeframe_analysis returned invalid payload');
			}

			return normalizedResult;
		}, { signal, shouldRecordSuccess: () => !cacheOutcome.hit, toolName: 'multi_timeframe_analysis' });
	}

	async callMultiAgentAnalysis({ symbol, exchange, timeframe, signal }) {
		if (this._shouldUseNativeProvider()) {
			return {
				supported: false,
				status: 'unsupported',
				provider: 'native-market-analysis',
				symbol,
				exchange,
				timeframe,
				reason: 'multi_agent_analysis requires TradingView MCP',
			};
		}
		const cacheOutcome = { hit: false };
		return this._withRuntimeStatus(async () => {
			const rpcResult = await this._callTool('multi_agent_analysis', {
				symbol,
				exchange,
				timeframe,
			}, { signal, onCacheHit: () => { cacheOutcome.hit = true; } });
			const normalizedResult = this._unwrapSchemaResult(rpcResult);

			if (normalizedResult && normalizedResult.error) {
				throw new Error(normalizedResult.error);
			}

			if (!normalizedResult || typeof normalizedResult !== 'object' || Array.isArray(normalizedResult)) {
				throw new Error('TradingView MCP multi_agent_analysis returned invalid payload');
			}

			return normalizedResult;
		}, { signal, shouldRecordSuccess: () => !cacheOutcome.hit });
	}

	async callVolumeConfirmation({ symbol, exchange, timeframe, signal }) {
		if (this._shouldUseNativeProvider()) {
			return nativeMarketAnalysisService.analyzeVolumeConfirmation({ symbol, exchange, timeframe, signal });
		}
		const cacheOutcome = { hit: false };
		return this._withRuntimeStatus(async () => {
			const fullSymbol = symbol.includes(':') ? symbol : `${exchange}:${symbol}`;
			const rpcResult = await this._callTool('volume_confirmation_analysis', {
				symbol: fullSymbol,
				exchange,
				timeframe,
			}, {
				signal,
				validateResult: result => this._validateAnalysisPayload(result, 'volume_confirmation_analysis'),
				onCacheHit: () => { cacheOutcome.hit = true; },
			});
			const normalizedResult = this._unwrapSchemaResult(rpcResult);

			if (normalizedResult && normalizedResult.error) {
				throw createToolResultError(normalizedResult.error);
			}

			if (!normalizedResult || typeof normalizedResult !== 'object' || Array.isArray(normalizedResult)) {
				throw new Error('TradingView MCP volume_confirmation_analysis returned invalid payload');
			}

			return normalizedResult;
		}, {
			signal,
			runtimeStatusKey: 'volumeRuntimeStatus',
			shouldRecordSuccess: () => !cacheOutcome.hit,
			toolName: 'volume_confirmation_analysis',
		});
	}

	async callStrategyResearch(toolName, args = {}, options = {}) {
		if (this._shouldUseNativeProvider()) {
			return nativeMarketAnalysisService.runStrategyResearch(toolName, args, options);
		}
		const { signal } = options;

		try {
			const rpcResult = await this._callTool(toolName, args, { signal });

			const timestamp = new Date().toISOString();
			this.strategyResearchRuntimeStatus = {
				...this.strategyResearchRuntimeStatus,
				status: 'ready',
				lastCheckedAt: timestamp,
				lastSuccessAt: timestamp,
				lastErrorCategory: null,
				successCount: this.strategyResearchRuntimeStatus.successCount + 1,
			};

			return rpcResult && Object.prototype.hasOwnProperty.call(rpcResult, 'result')
				? rpcResult.result
				: rpcResult;
		} catch (error) {
			if (signal && signal.aborted && getAbortMessage(signal, '') === 'Job cancelled by user') {
				throw error;
			}

			const timestamp = new Date().toISOString();
			const errorCategory = this._getErrorCategory(error);
			const prevCounts = this.strategyResearchRuntimeStatus.errorCategoryCounts
				|| createEmptyErrorCategoryCounts();
			const nextCounts = { ...prevCounts };
			if (Object.prototype.hasOwnProperty.call(nextCounts, errorCategory)) {
				nextCounts[errorCategory] += 1;
			} else {
				nextCounts.request_failed = (nextCounts.request_failed || 0) + 1;
			}
			this.strategyResearchRuntimeStatus = {
				...this.strategyResearchRuntimeStatus,
				status: 'degraded',
				lastCheckedAt: timestamp,
				lastFailureAt: timestamp,
				lastErrorCategory: errorCategory,
				failureCount: this.strategyResearchRuntimeStatus.failureCount + 1,
				errorCategoryCounts: nextCounts,
			};

			error.message = `TradingView MCP strategy research ${toolName} failed: ${error.message}`;
			throw error;
		}
	}

	async callScanTool(toolName, args = {}, options = {}) {
		if (this._shouldUseNativeProvider()) {
			return nativeMarketAnalysisService.runScanner(toolName, args, options);
		}
		const { signal } = options;
		const cfg = this.getConfig();
		const cacheOutcome = { hit: false };

		return this._withRuntimeStatus(async () => {
			const result = await sendWithRetry(async () => {
				try {
					const rpcResult = await this._callTool(toolName, args, {
						signal,
						onCacheHit: () => { cacheOutcome.hit = true; },
					});
					const normalizedResult = this._unwrapSchemaResult(rpcResult);
					if (normalizedResult && normalizedResult.error) {
						throw createToolResultError(normalizedResult.error);
					}
					return { success: true, channel: 'tradingview-mcp', data: rpcResult };
				} catch (error) {
					return {
						success: false,
						channel: 'tradingview-mcp',
						error: error.message,
						...(error && typeof error === 'object' && this.sharedToolFailureErrors.has(error)
							? { sharedToolFailureError: error }
							: {}),
						...(error && error.category ? { category: error.category } : {}),
						...(error && Number.isInteger(error.httpStatusCode) ? { httpStatusCode: error.httpStatusCode } : {}),
						// Preserve the structural budget marker so the runtime status
						// classifier still sees our own deadline, not a provider fault.
						mcpBudgetExhausted: error.mcpBudgetExhausted === true,
						retryable: (error?.retryable === false || error?.category === 'provider_unavailable') ? false : true,
					};
				}
			}, cfg.maxRetries, this.logger, { signal });

			if (!result.success) {
				const error = new Error(`TradingView MCP scan ${toolName} failed: ${result.error || 'unknown error'}`);
				if (result.sharedToolFailureError) error.sharedToolFailureCause = result.sharedToolFailureError;
				if (result.category) error.category = result.category;
				if (Number.isInteger(result.httpStatusCode)) error.httpStatusCode = result.httpStatusCode;
				error.mcpBudgetExhausted = result.mcpBudgetExhausted === true;
				if (result.retryable === false) error.retryable = false;
				throw error;
			}

			return this._normalizeScanResult(result.data);
		}, { signal, shouldRecordSuccess: () => !cacheOutcome.hit, toolName });
	}

	_normalizeScanResult(data) {
		if (Array.isArray(data)) {
			return data;
		}

		if (data && typeof data === 'object' && Array.isArray(data.result)) {
			return data.result;
		}

		if (data && typeof data === 'object' && !Array.isArray(data)) {
			const unwrapped = this._unwrapSchemaResult(data);
			if (Array.isArray(unwrapped)) {
				return unwrapped;
			}

			if (unwrapped && typeof unwrapped === 'object' && Array.isArray(unwrapped.result)) {
				return unwrapped.result;
			}

			return [unwrapped];
		}

		return [];
	}

	async _callTool(toolName, args = {}, options = {}) {
		return this._instrumentToolCall(toolName, () => this._executeCallTool(toolName, args, options), options);
	}

	async _executeCallTool(toolName, args = {}, options = {}) {
		const { signal, validateResult, onCacheHit } = options;
		if (signal?.aborted) throw createRequestCancelledError(signal);
		const cfg = this.getConfig();
		let cacheKey = null;
		const cacheResult = (value) => {
			if (validateResult) {
				validateResult(value);
			}
			if (cacheKey) {
				try {
					const now = Date.now();
					for (const [key, entry] of this.toolCache) {
						if (entry.expiresAt <= now) this.toolCache.delete(key);
					}
					if (!this.toolCache.has(cacheKey) && this.toolCache.size >= MAX_TRADINGVIEW_MCP_CACHE_ENTRIES) {
						this.toolCache.delete(this.toolCache.keys().next().value);
					}
					this.toolCache.set(cacheKey, { value, expiresAt: Date.now() + cfg.cacheTtlMs });
				} catch {
					// Cache failures are intentionally fail-open.
				}
			}
			return value;
		};
		if (cfg.cacheEnabled) {
			try {
				cacheKey = `${toolName}:${JSON.stringify(canonicalize(args))}`;
			} catch {
				cacheKey = null;
			}
		}

		if (cacheKey) {
			let cached = null;
			try {
				cached = this.toolCache.get(cacheKey) || null;
			} catch {
				cacheKey = null;
			}
			if (cached && cacheKey) {
				if (cached.expiresAt <= Date.now()) {
					this.toolCache.delete(cacheKey);
				} else {
					if (signal?.aborted) throw createRequestCancelledError(signal);
					try {
						if (validateResult) validateResult(cached.value);
					} catch (error) {
						this.toolCache.delete(cacheKey);
						throw error;
					}
					onCacheHit?.();
					return cached.value;
				}
			}

			const inFlight = this.toolInFlight.get(cacheKey);
			if (inFlight && !inFlight.controller.signal.aborted) {
				return awaitSharedToolCall(
					inFlight,
					signal,
					validateResult,
					() => this.toolCache.delete(cacheKey),
				);
			}
		}

		const executeToolCall = async (requestSignal) => {
			const initializeRequest = {
				jsonrpc: '2.0',
				id: this._nextRequestId('initialize'),
				method: 'initialize',
				params: {
					protocolVersion: '2024-11-05',
					capabilities: {},
					clientInfo: {
						name: 'cabros-bot',
						version: '0.1.0',
					},
				},
			};

			const initResponse = await this._rpcRequest(initializeRequest, { signal: requestSignal });
			const sessionId = initResponse.sessionId;

			if (!sessionId) {
				throw new Error('TradingView MCP did not return mcp-session-id header');
			}

			await this._rpcRequest({
				jsonrpc: '2.0',
				method: 'notifications/initialized',
				params: {},
			}, { sessionId, expectResponse: false, signal: requestSignal });

			const toolCallRequest = {
				jsonrpc: '2.0',
				id: this._nextRequestId('tool'),
				method: 'tools/call',
				params: {
					name: toolName,
					arguments: args,
				},
			};

			const toolResponse = await this._rpcRequest(toolCallRequest, { sessionId, signal: requestSignal });
			const callResult = toolResponse.rpc && toolResponse.rpc.result;

			if (!callResult) {
				throw new Error(`TradingView MCP tool ${toolName} returned empty result`);
			}

			if (callResult.isError) {
				const errorMessage = this._extractContentText(callResult) || `TradingView MCP tool ${toolName} returned isError=true`;
				throw createToolResultError(errorMessage);
			}

			const attachUsage = (parsed) => {
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
				const rawUsage = callResult.usage
					|| callResult._meta?.usage
					|| callResult.meta?.usage
					|| toolResponse.usage
					|| parsed.usage
					|| parsed.tokenUsage;
				if (rawUsage && !parsed.tokenUsage) {
					const normalized = normalizeUsageMetadata(rawUsage);
					if (normalized) parsed.tokenUsage = normalized;
				}
				return parsed;
			};

			if (callResult.structuredContent && typeof callResult.structuredContent === 'object') {
				return attachUsage(callResult.structuredContent);
			}

			const contentText = this._extractContentText(callResult);
			if (!contentText) {
				throw new Error(`TradingView MCP tool ${toolName} returned empty content`);
			}

			return attachUsage(this._parseToolJson(contentText));
		};

		if (!cacheKey) {
			const value = await executeToolCall(signal);
			return validateResult ? (validateResult(value), value) : value;
		}

		const controller = new AbortController();
		const state = { controller, subscribers: 0, settled: false, promise: null };
		state.promise = Promise.resolve()
			.then(() => executeToolCall(controller.signal))
			.then(cacheResult)
			.catch((error) => {
				if (controller.signal.aborted && state.subscribers === 0) {
					throw createRequestCancelledError(controller.signal, 'All TradingView MCP request subscribers cancelled');
				}
				if (error && typeof error === 'object' && error.category !== 'request_cancelled') {
					this.sharedToolFailureErrors.add(error);
				}
				throw error;
			})
			.finally(() => {
				state.settled = true;
				if (this.toolInFlight.get(cacheKey) === state) {
					this.toolInFlight.delete(cacheKey);
				}
			});
		this.toolInFlight.set(cacheKey, state);

		return awaitSharedToolCall(
			state,
			signal,
			validateResult,
			() => this.toolCache.delete(cacheKey),
		);
	}

	_validateAnalysisPayload(result, toolName) {
		const normalizedResult = this._unwrapSchemaResult(result);
		if (normalizedResult && normalizedResult.error) {
			throw createToolResultError(normalizedResult.error);
		}

		if (!normalizedResult || typeof normalizedResult !== 'object' || Array.isArray(normalizedResult)) {
			throw new Error(`TradingView MCP ${toolName} returned invalid payload`);
		}
	}

	_extractContentText(callResult) {
		if (!callResult || !Array.isArray(callResult.content)) {
			return '';
		}

		const textBlock = callResult.content.find(item => item && item.type === 'text' && typeof item.text === 'string');
		return textBlock ? textBlock.text : '';
	}

	_parseToolJson(text) {
		try {
			return JSON.parse(text);
		} catch (error) {
			throw new Error(`TradingView MCP returned non-JSON tool content: ${error.message}`);
		}
	}

	async _rpcRequest(payload, options = {}) {
		const cfg = this.getConfig();
		const timeoutMs = options.timeoutMs || cfg.timeoutMs;
		const { sessionId, expectResponse = true, signal } = options;
		const controller = new AbortController();
		const timeoutId = setTimeout(() => {
			// Our own per-fetch deadline, so it carries the same marker as the budget and
			// attempt aborts: a client time limit, not a provider fault.
			controller.abort(createBudgetExhaustedError(`TradingView MCP timeout after ${timeoutMs}ms`));
		}, timeoutMs);
		let onAbort = null;

		if (signal) {
			if (signal.aborted) {
				clearTimeout(timeoutId);
				// Preserve the abort reason's marker. When the budget already fired
				// before this call started, `signal.reason` IS our marked error and a
				// fresh Error() here would drop it, misclassifying the deadline.
				const aborted = new Error(getAbortMessage(signal, 'TradingView MCP request aborted'));
				if (signal.reason && signal.reason.mcpBudgetExhausted === true) {
					aborted.mcpBudgetExhausted = true;
				}
				throw aborted;
			}

			onAbort = () => {
				controller.abort(signal.reason || new Error('TradingView MCP request aborted'));
			};
			signal.addEventListener('abort', onAbort, { once: true });
		}

		const headers = {
			'Content-Type': 'application/json',
			Accept: 'text/event-stream, application/json',
		};

		if (sessionId) {
			headers['mcp-session-id'] = sessionId;
		}

		let response;
		let bodyText;
		try {
			response = await fetch(cfg.url, {
				method: 'POST',
				headers,
				body: JSON.stringify(payload),
				signal: controller.signal,
			});
			bodyText = await response.text();
		} catch (error) {
			if (controller.signal.aborted || error.name === 'AbortError') {
				// The abort reason IS our marked deadline error; re-wrapping it in a
				// fresh Error() would discard the marker and make a client timeout
				// indistinguishable from a provider fault.
				const reason = (signal && signal.reason) || controller.signal.reason || error;
				if (signal && signal.aborted) {
					const aborted = new Error(getAbortMessage(signal, 'TradingView MCP request aborted'));
					if (reason && reason.mcpBudgetExhausted === true) {
						aborted.mcpBudgetExhausted = true;
					}
					throw aborted;
				}

				const timedOut = new Error(`TradingView MCP timeout after ${timeoutMs}ms`);
				if (reason && reason.mcpBudgetExhausted === true) {
					timedOut.mcpBudgetExhausted = true;
				}
				throw timedOut;
			}

			// Re-wrap for context, but keep the structural budget marker: our own
			// deadline must still classify as a timeout after this hop re-wraps it.
			const wrapped = new Error(`TradingView MCP request failed: ${error.message}`);
			if (error && error.mcpBudgetExhausted === true) {
				wrapped.mcpBudgetExhausted = true;
			}
			throw wrapped;
		} finally {
			clearTimeout(timeoutId);
			if (signal && onAbort) {
				signal.removeEventListener('abort', onAbort);
			}
		}

		const nextSessionId = response.headers.get('mcp-session-id') || sessionId;

		if (!response.ok && !(response.status === 202 && !expectResponse)) {
			const error = createMcpError(`TradingView MCP HTTP ${response.status}: ${bodyText || 'empty response'}`, {
				httpStatusCode: response.status,
				...(response.status === 421 ? { retryable: false } : {}),
			});
			error.httpStatusCode = response.status;
			throw error;
		}

		if (!expectResponse) {
			return {
				rpc: null,
				sessionId: nextSessionId,
				status: response.status,
				raw: bodyText,
			};
		}

		const rpc = this._decodeRpcBody(bodyText, response.headers.get('content-type'), payload.id);

		if (rpc && rpc.error) {
			throw createMcpError(rpc.error.message || 'TradingView MCP returned an RPC error');
		}

		return {
			rpc,
			sessionId: nextSessionId,
			status: response.status,
			raw: bodyText,
		};
	}

	_decodeRpcBody(bodyText, contentType = '', expectedId = null) {
		if (!bodyText) {
			throw new Error('TradingView MCP returned an empty body');
		}

		if (contentType && contentType.includes('application/json')) {
			try {
				return JSON.parse(bodyText);
			} catch {
				throw new Error('TradingView MCP returned invalid JSON response');
			}
		}

		const dataLines = bodyText
			.split('\n')
			.map(line => line.trim())
			.filter(line => line.startsWith('data:'))
			.map(line => line.substring(5).trim())
			.filter(Boolean);

		if (dataLines.length === 0) {
			throw new Error(`TradingView MCP returned non-SSE response: ${bodyText.substring(0, 200)}`);
		}

		const parsedPayloads = dataLines
			.map(line => {
				try {
					return JSON.parse(line);
				} catch {
					return null;
				}
			})
			.filter(Boolean);

		if (parsedPayloads.length === 0) {
			throw new Error('TradingView MCP SSE payload could not be parsed as JSON');
		}

		if (expectedId) {
			const matched = parsedPayloads.find(item => String(item.id) === String(expectedId));
			if (matched) {
				return matched;
			}
		}

		return parsedPayloads[0];
	}

	_toEnrichedAlert(originalText, signal, analysis = {}, volumeAnalysis = null, confluenceAnalysis = null, multiTimeframeAnalysis = null, tradingViewEnrichmentStatus = 'full', exchangeResolution = {}) {
		const { side, symbol, exchange, timeframe } = signal;
		const sideLabel = side === 'SELL' ? 'VENTA' : 'COMPRA';
		const sideSentiment = side === 'SELL' ? -0.55 : 0.55;
		const rawPriceData = (analysis && (analysis.price_data || analysis.price)) || {};
		const validCurrentPrice = typeof rawPriceData.current_price === 'number'
			&& Number.isFinite(rawPriceData.current_price)
			&& rawPriceData.current_price > 0
			? rawPriceData.current_price
			: null;
		const priceData = {
			...rawPriceData,
			current_price: validCurrentPrice,
		};
		const indicators = (analysis && analysis.technical_indicators) || {};
		const rsiData = (analysis && analysis.rsi) || {};
		const adxData = (analysis && analysis.adx) || {};
		const legacyBollinger = (analysis && analysis.bollinger_analysis) || {};
		const bollingerBands = (analysis && analysis.bollinger_bands) || {};
		const supportResistance = (analysis && analysis.support_resistance) || {};
		const marketSentiment = (analysis && analysis.market_sentiment) || {};
		const marketStructure = (analysis && analysis.market_structure) || {};
		const timeframeContext = (analysis && analysis.timeframe_context) || {};
		const atrCandidates = [
			indicators.atr,
			analysis && analysis.atr && typeof analysis.atr === 'object' ? analysis.atr.value : analysis && analysis.atr,
			analysis && analysis.volatility && analysis.volatility.atr,
		];
		const atr = this._firstNumber(atrCandidates.map(value => (
			typeof value === 'string' && value.trim() ? Number(value) : value
		)), null);
		const atrWasProvided = atrCandidates.some(value => value !== null && value !== undefined && value !== '');
		const atrStop = validCurrentPrice === null ? null : side === 'SELL' ? validCurrentPrice + (atr * 1.5) : validCurrentPrice - (atr * 1.5);
		const atrTarget = validCurrentPrice === null ? null : side === 'SELL' ? validCurrentPrice - (atr * 3) : validCurrentPrice + (atr * 3);
		const usableAtr = Number.isFinite(atr)
			&& atr > 0
			&& isValidRiskLevel(atrStop, validCurrentPrice, side, 'stop')
			&& isValidRiskLevel(atrTarget, validCurrentPrice, side, 'target')
			? atr
			: null;
		const stopLossMeta = getStopLossMeta(validCurrentPrice, usableAtr, legacyBollinger, bollingerBands, side);
		const targetLevel = getTakeProfitTarget(validCurrentPrice, usableAtr, legacyBollinger, bollingerBands, analysis, side);
		const riskRewardRatio = getRiskRewardRatio(validCurrentPrice, stopLossMeta.value, targetLevel, side);
		const setupType = inferSetupType(analysis, side);
		const hasValidRiskMetadata = isValidRiskLevel(stopLossMeta.value, validCurrentPrice, side, 'stop')
			&& isValidRiskLevel(targetLevel, validCurrentPrice, side, 'target')
			&& Number.isFinite(riskRewardRatio)
			&& riskRewardRatio > 0
			&& !(atrWasProvided && usableAtr === null);

		// GH-1229: an ATR value we cannot trust (zero, non-finite, or a level that
		// fails the side/positivity checks) suppresses the ATR-derived block, which
		// would otherwise leave a direction-only alert with no invalidation, target,
		// or R:R. The heuristic plan is SECONDARY ONLY: it is computed solely from the
		// price MCP already returned, is never used to replace a valid ATR-derived
		// level, and any failure resolving it stays fail-open.
		let fallbackPlan = null;
		let fallbackLevelsSource;
		if (!hasValidRiskMetadata && validCurrentPrice !== null) {
			const candidate = getFallbackTradePlan().calculateFallbackRiskLevels(validCurrentPrice, timeframe, side);
			if (candidate
				&& isValidRiskLevel(candidate.invalidation_level, validCurrentPrice, side, 'stop')
				&& isValidRiskLevel(candidate.target_level, validCurrentPrice, side, 'target')) {
				fallbackPlan = candidate;
				fallbackLevelsSource = 'fallback-trade-plan';
			}
		}

		const riskMetadata = {
			...(hasValidRiskMetadata ? {
				invalidation_level: stopLossMeta.value,
				target_level: targetLevel,
				risk_reward_ratio: riskRewardRatio,
			} : fallbackPlan ? {
				invalidation_level: fallbackPlan.invalidation_level,
				target_level: fallbackPlan.target_level,
				risk_reward_ratio: getRiskRewardRatio(validCurrentPrice, fallbackPlan.invalidation_level, fallbackPlan.target_level, side),
			} : {}),
			...(setupType ? { setup_type: setupType } : {}),
			...(fallbackLevelsSource ? { levelsSource: fallbackLevelsSource } : hasValidRiskMetadata
				? { levelsSource: stopLossMeta.source === 'fallback' ? 'fallback-trade-plan' : 'tradingview-mcp' } : {}),
		};

		const rating = this._firstNumber([
			marketSentiment.overall_rating,
			marketStructure.trend_score,
			legacyBollinger.rating,
		], 0);
		const ratingBias = Math.max(-0.35, Math.min(0.35, rating / 10));
		let sentimentScore = Math.max(-1, Math.min(1, sideSentiment + ratingBias));

		const rsiValue = this._firstNumber([rsiData.value, indicators.rsi], null);
		const adxValue = this._firstNumber([adxData.value, indicators.adx], null);
		const rsiSignal = rsiData.signal || indicators.rsi_signal || 'N/A';
		const trendStrength = adxData.trend_strength || indicators.trend_strength || 'N/A';
		const bollingerPosition = bollingerBands.position || legacyBollinger.position || 'N/A';
		const momentumLabel = marketSentiment.momentum || marketSentiment.buy_sell_signal || marketStructure.trend || 'N/A';
		const trendLabel = marketStructure.trend || timeframeContext.bias || 'N/A';

		const supports = this._compactUnique([
			this._formatLevel(supportResistance.nearest_support),
			this._formatLevel(supportResistance.support_1),
			this._formatLevel(supportResistance.support_2),
			this._formatLevel(supportResistance.support_3),
			this._formatLevel(bollingerBands.lower),
			this._formatLevel(legacyBollinger.bb_lower),
			this._formatLevel(priceData.low),
		]).slice(0, 4);

		const resistances = this._compactUnique([
			this._formatLevel(supportResistance.nearest_resistance),
			this._formatLevel(supportResistance.resistance_1),
			this._formatLevel(supportResistance.resistance_2),
			this._formatLevel(supportResistance.resistance_3),
			this._formatLevel(bollingerBands.upper),
			this._formatLevel(legacyBollinger.bb_upper),
			this._formatLevel(priceData.high),
		]).slice(0, 4);

		const insights = this._compactUnique([
			`Señal detectada: ${sideLabel} para ${symbol} en ${timeframe} (${exchange})`,
			`Precio actual: ${this._formatLevel(priceData.current_price)} (${this._formatPercent(priceData.change_percent)})`,
			`RSI ${this._formatLevel(rsiValue)} (${rsiSignal}) · ADX ${this._formatLevel(adxValue)} (${trendStrength})`,
			`Tendencia ${trendLabel} · Bollinger ${bollingerPosition} · Momentum ${momentumLabel} · Rating ${rating}`,
		]);

		if (volumeAnalysis && volumeAnalysis.volume_analysis) {
			const volData = volumeAnalysis.volume_analysis;
			const ratio = volData.volume_ratio;
			if (typeof ratio === 'number' && Number.isFinite(ratio)) {
				const confirms = ratio >= 1.2 ? 'YES' : 'NO';
				insights.push(`Volume confirms: ${confirms} (${this._formatRatio(ratio)} avg)`);
			}
		}

		// Confluence insight: append summary line using the .confluence sub-object from combined_analysis.
		// The MCP payload shape (established in expandedAnalysisAlertReport.js) is:
		//   confluenceAnalysis.confluence = { recommendation, confidence, signals_agree }
		if (confluenceAnalysis && hasConfluenceEvidence(confluenceAnalysis)) {
			const conf = confluenceAnalysis.confluence;
			if (conf) {
				const rec = conf.recommendation || conf.action || null;
				const confidence = conf.confidence || null;
				const agree = conf.signals_agree === true || String(conf.signals_agree).toLowerCase() === 'yes';
				const contradictory = this._isContradictoryConfluence(side, rec, conf.signals_agree);
				const confParts = [];
				if (rec) confParts.push(`${contradictory ? 'Confluencia contradictoria' : 'Confluencia'}: ${rec}`);
				if (agree) confParts.push('Señales Alineadas ✅');
				if (contradictory) confParts.push('Señales Mixtas ⚠️');
				if (confidence) confParts.push(`Confianza: ${confidence}`);
				if (confParts.length > 0) {
					insights.push(confParts.join(' · '));
				}
				if (contradictory) {
					sentimentScore = Math.max(-0.15, Math.min(0.15, sentimentScore * 0.15));
				}
			}
		}

		if (multiTimeframeAnalysis) {
			const alignment = this._formatMultiTimeframeSummary(multiTimeframeAnalysis);
			if (alignment) {
				insights.push(`Multi-timeframe: ${alignment}`);
			}
		}

		const sentiment = sentimentScore > 0.15 ? 'BULLISH' : sentimentScore < -0.15 ? 'BEARISH' : 'NEUTRAL';
		const resolvedConfidence = resolveEnrichmentConfidence({
			confluenceData: confluenceAnalysis,
			multiTimeframeData: multiTimeframeAnalysis,
		});
		const extraText = appendEnvironmentFooter(
			getRuntimeConfig().ENABLE_MESSAGE_FOOTER_METADATA
				? '*Grounding*: `tradingview-mcp`'
				: '',
		);

		return {
			original_text: originalText,
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus,
			sentiment,
			sentiment_score: sentimentScore,
			...(resolvedConfidence !== null ? { confidence: resolvedConfidence } : {}),
			current_price: validCurrentPrice,
			...(validCurrentPrice !== null ? { priceSource: 'tradingview-mcp' } : {}),
			price_data: priceData,
			insights,
			technical_levels: {
				supports,
				resistances,
			},
			sources: this._buildEnrichmentSources({ symbol, exchange, timeframe }, analysis),
			truncated: false,
			extraText,
			confluenceData: confluenceAnalysis || null,
			multiTimeframeData: multiTimeframeAnalysis || null,
			...(analysis?.tokenUsage ? { tokenUsage: analysis.tokenUsage } : {}),
			...(volumeAnalysis?.tokenUsage ? { volumeTokenUsage: volumeAnalysis.tokenUsage } : {}),
			...(confluenceAnalysis?.tokenUsage ? { confluenceTokenUsage: confluenceAnalysis.tokenUsage } : {}),
			// Reports the venue the screener sent; the MCP-only alias target is
			// surfaced separately (#591). `exchange` is deliberately NOT emitted:
			// it would be an identical duplicate of `requestedExchange`, and leaving
			// it absent keeps the existing fill-from-parse path unchanged.
			requestedExchange: exchangeResolution.requestedExchange || exchange,
			...(exchangeResolution.requestedExchangeMappedTo
				? { requestedExchangeMappedTo: exchangeResolution.requestedExchangeMappedTo }
				: {}),
			...riskMetadata,
		};
	}

	_buildEnrichmentSources({ symbol, exchange, timeframe } = {}, analysis = {}) {
		const safeSymbol = typeof symbol === 'string' && symbol.trim() ? symbol.trim() : null;
		if (!safeSymbol) {
			return [];
		}
		const safeExchange = typeof exchange === 'string' && exchange.trim() ? exchange.trim() : null;
		const safeTimeframe = typeof timeframe === 'string' && timeframe.trim() ? timeframe.trim() : null;
		const snippet = safeTimeframe ? `Technical analysis (${safeTimeframe})` : 'Technical analysis';
		const isNative = analysis && analysis.provider === 'native-market-analysis';
		if (isNative) {
			const dataSource = String(analysis.dataSource || '').toLowerCase();
			if (dataSource === 'binance-spot') {
				return [{
					title: `Binance Spot (${safeSymbol})`,
					url: `https://www.binance.com/en/trade/${encodeURIComponent(safeSymbol)}`,
					snippet,
				}];
			}
			if (dataSource === 'twelve-data') {
				return [{
					title: `Twelve Data (${safeSymbol})`,
					url: 'https://twelvedata.com/',
					snippet,
				}];
			}
			return [{
				title: `Native Market Analysis (${safeSymbol})`,
				url: '',
				snippet,
			}];
		}
		const tvPair = safeExchange
			? `${safeExchange}:${safeSymbol}`
			: safeSymbol;
		const tvPath = safeExchange
			? `${encodeURIComponent(safeExchange)}-${encodeURIComponent(safeSymbol)}`
			: encodeURIComponent(safeSymbol);
		return [{
			title: `TradingView (${tvPair})`,
			url: `https://www.tradingview.com/symbols/${tvPath}/`,
			snippet,
		}];
	}

	_isContradictoryConfluence(side, recommendation, signalsAgree) {
		const rec = String(recommendation || '').toUpperCase();
		const disagree = signalsAgree === false || ['NO', 'FALSE', '0'].includes(String(signalsAgree).toUpperCase());
		const buyRec = rec.includes('BUY') || rec.includes('COMPRA') || rec.includes('LONG');
		const sellRec = rec.includes('SELL') || rec.includes('VENTA') || rec.includes('SHORT');

		if (side === 'BUY' && sellRec) {
			return true;
		}

		if (side === 'SELL' && buyRec) {
			return true;
		}

		return disagree;
	}

	_formatMultiTimeframeSummary(multiTimeframeAnalysis = {}) {
		const alignment = multiTimeframeAnalysis.alignment;
		if (alignment && typeof alignment === 'object') {
			return alignment.status || alignment.action || alignment.trend || alignment.summary || null;
		}

		if (alignment) {
			return alignment;
		}

		const recommendation = multiTimeframeAnalysis.recommendation;
		if (recommendation && typeof recommendation === 'object') {
			return recommendation.action || recommendation.status || recommendation.summary || null;
		}

		return recommendation || multiTimeframeAnalysis.trend || null;
	}

	_formatRatio(value) {
		if (typeof value !== 'number' || Number.isNaN(value)) {
			return '1.0x';
		}
		return `${value.toFixed(1)}x`;
	}

	_formatPercent(value) {
		if (typeof value !== 'number' || Number.isNaN(value)) {
			return 'N/A';
		}

		const sign = value > 0 ? '+' : '';
		return `${sign}${value.toFixed(2)}%`;
	}

	_formatLevel(value) {
		if (typeof value !== 'number' || Number.isNaN(value)) {
			return 'N/A';
		}

		if (Math.abs(value) >= 1000) {
			return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
		}

		if (Math.abs(value) >= 1) {
			return value.toFixed(2);
		}

		return Number(value.toPrecision(6)).toString();
	}

	_compactUnique(items) {
		return [...new Set((items || []).filter(item => item && item !== 'N/A'))];
	}

	_safeNumber(value, fallback = 0) {
		if (typeof value !== 'number' || Number.isNaN(value)) {
			return fallback;
		}

		return value;
	}

	_firstNumber(values = [], fallback = null) {
		for (const value of values) {
			if (typeof value === 'number' && !Number.isNaN(value)) {
				return value;
			}
		}

		return fallback;
	}

	_unwrapSchemaResult(result) {
		if (!result || typeof result !== 'object' || Array.isArray(result)) {
			return result;
		}

		const keys = Object.keys(result);
		const usage = result.tokenUsage || result.usage;
		if ((keys.length === 1 || (keys.length === 2 && usage)) && Object.prototype.hasOwnProperty.call(result, 'result')) {
			const innerResult = result.result;
			if (innerResult && typeof innerResult === 'object' && !Array.isArray(innerResult)) {
				if (usage && !innerResult.tokenUsage) innerResult.tokenUsage = usage;
				return innerResult;
			}
		}

		return result;
	}

	_nextRequestId(prefix) {
		this.requestCounter += 1;
		return `${prefix}-${Date.now()}-${this.requestCounter}`;
	}

	_recordBaseAttempt({ durationMs, applied = false, nonViableRetry = false } = {}) {
		try {
			this.baseAttemptStats.attemptedCount += 1;
			if (applied) {
				this.baseAttemptStats.appliedCount += 1;
			} else {
				this.baseAttemptStats.failedCount += 1;
			}
			if (nonViableRetry) {
				this.baseAttemptStats.skippedNonViableCount += 1;
			}

			const bounded = Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : null;
			this.baseAttemptStats.lastAttemptMs = bounded;
			if (bounded !== null) {
				this.baseAttemptDurations.push(bounded);
				if (this.baseAttemptDurations.length > MAX_TRACKED_BASE_ATTEMPTS) {
					this.baseAttemptDurations.splice(0, this.baseAttemptDurations.length - MAX_TRACKED_BASE_ATTEMPTS);
				}
			}
		} catch (error) {
			this.logger?.warn?.(`[TradingViewMcpService] Failed to record base attempt telemetry: ${error.message}`);
		}
	}

	_getBaseAttemptStats() {
		try {
			const durations = [...this.baseAttemptDurations].sort((a, b) => a - b);
			const percentile = fraction => (durations.length === 0
				? null
				: durations[Math.min(durations.length - 1, Math.max(0, Math.ceil(fraction * durations.length) - 1))]);

			return {
				...this.baseAttemptStats,
				sampleLimit: MAX_TRACKED_BASE_ATTEMPTS,
				sampledCount: durations.length,
				p50Ms: percentile(0.5),
				p95Ms: percentile(0.95),
				maxMs: durations.length > 0 ? durations[durations.length - 1] : null,
			};
		} catch (error) {
			this.logger?.warn?.(`[TradingViewMcpService] Failed to project base attempt telemetry: ${error.message}`);
			return createEmptyBaseAttemptStats();
		}
	}

	getLastEnrichmentFailureReason() {
		return this._lastEnrichmentFailureReason || null;
	}

	_formatFailureReason(error) {
		const category = this._getErrorCategory(error);
		if ((category === 'http_4xx' || category === 'http_5xx') && Number.isInteger(error?.httpStatusCode)) {
			return `http_${error.httpStatusCode}`;
		}
		return category;
	}

	_recordEnrichmentStatus(status, failureReason = null, options = {}) {
		if (!['full', 'partial', 'failed'].includes(status)) {
			return;
		}

		const rawProvider = typeof options?.provider === 'string' ? options.provider.trim().toLowerCase() : 'mcp';
		const provider = rawProvider === 'native-fallback' || rawProvider === 'native' ? rawProvider : 'mcp';
		const pathKey = provider === 'native-fallback' ? 'nativeFallback' : provider;

		const now = Date.now();
		this.enrichmentEvents = this.enrichmentEvents
			.filter(event => event.timestamp > now - ENRICHMENT_WINDOW_MS);
		this.enrichmentEvents.push({ status, timestamp: now, provider });

		const normalizedFailureReason = status === 'failed' && typeof failureReason === 'string' && failureReason.trim()
			? failureReason.trim().slice(0, 64)
			: null;
		this._lastEnrichmentFailureReason = status === 'failed' ? normalizedFailureReason : null;

		const countKey = `${status}Count`;
		const enrichment = this.runtimeStatus.enrichment || {
			lastStatus: null,
			lastProvider: null,
			fullCount: 0,
			partialCount: 0,
			failedCount: 0,
		};
		const existingByPath = enrichment.byPath || {
			mcp: { fullCount: 0, partialCount: 0, failedCount: 0 },
			nativeFallback: { fullCount: 0, partialCount: 0, failedCount: 0 },
			native: { fullCount: 0, partialCount: 0, failedCount: 0 },
		};
		const currentPathCounts = existingByPath[pathKey] || { fullCount: 0, partialCount: 0, failedCount: 0 };
		this.runtimeStatus = {
			...this.runtimeStatus,
			enrichment: {
				...enrichment,
				lastStatus: status,
				lastProvider: provider,
				lastFailureReason: status === 'failed' ? normalizedFailureReason : null,
				[countKey]: enrichment[countKey] + 1,
				byPath: {
					...existingByPath,
					[pathKey]: {
						...currentPathCounts,
						[countKey]: currentPathCounts[countKey] + 1,
					},
				},
			},
		};
	}

	_recordConfluenceOutcome(outcome = {}) {
		try {
			const enrichment = this.runtimeStatus.enrichment || {};
			const confluence = enrichment.confluence || createEmptyConfluenceEnrichmentStatus();
			const next = { ...confluence };
			if (outcome.attempted) {
				next.attemptedCount += 1;
			}
			if (outcome.applied) {
				next.appliedCount += 1;
				next.lastAppliedAt = new Date().toISOString();
			}
			if (outcome.failed) {
				next.failedCount += 1;
				next.lastFailureCategory = this._getErrorCategory(outcome.error) || 'unknown_error';
			}
			if (outcome.budgetExhausted) {
				next.budgetExhaustedCount += 1;
			}
			this.runtimeStatus = {
				...this.runtimeStatus,
				enrichment: { ...enrichment, confluence: next },
			};
		} catch (error) {
			this.logger?.warn?.(`[TradingViewMcpService] Failed to record confluence enrichment outcome: ${error.message}`);
		}
	}

	_getAlertPathEnrichmentStatus() {
		const cutoff = Date.now() - ENRICHMENT_WINDOW_MS;
		const events = this.enrichmentEvents.filter(event => event.timestamp > cutoff);
		const isApplied = event => event.status === 'full' || event.status === 'partial';
		const isProvider = (event, target) => (event.provider || 'mcp') === target;
		const fullCount = events.filter(event => event.status === 'full').length;
		const partialCount = events.filter(event => event.status === 'partial').length;
		const failedCount = events.filter(event => event.status === 'failed').length;
		const totalCount = events.length;

		return {
			windowMs: ENRICHMENT_WINDOW_MS,
			totalCount,
			appliedCount: fullCount + partialCount,
			failedCount,
			appliedRate24h: getPercentage(fullCount + partialCount, totalCount),
			failureRate24h: getPercentage(failedCount, totalCount),
			mcpAppliedCount: events.filter(event => isApplied(event) && isProvider(event, 'mcp')).length,
			nativeFallbackAppliedCount: events.filter(event => isApplied(event) && isProvider(event, 'native-fallback')).length,
			nativeAppliedCount: events.filter(event => isApplied(event) && isProvider(event, 'native')).length,
			mcpFailedCount: events.filter(event => event.status === 'failed' && isProvider(event, 'mcp')).length,
			nativeFallbackFailedCount: events.filter(event => event.status === 'failed' && isProvider(event, 'native-fallback')).length,
			nativeFailedCount: events.filter(event => event.status === 'failed' && isProvider(event, 'native')).length,
		};
	}

	async _withRuntimeStatus(operation, { signal, runtimeStatusKey, shouldRecordSuccess, toolName } = {}) {
		const runtimeStatusKeys = runtimeStatusKey ? ['runtimeStatus', runtimeStatusKey] : ['runtimeStatus'];

		const breakerState = this.getBreakerState();
		const canExecute = breakerState === 'closed'
			|| (breakerState === 'half-open' && !this.breakerProbeInFlight);
		if (!canExecute) {
			const error = new Error('TradingView MCP circuit breaker is OPEN');
			error.category = 'circuit_breaker_open';
			if (toolName) {
				this.mcpToolInventory?.recordCall(toolName, { ok: false, category: 'circuit_breaker_open' });
			}
			throw error;
		}
		if (breakerState === 'half-open') this.breakerProbeInFlight = true;

		try {
			const result = await operation();
			if (shouldRecordSuccess && !shouldRecordSuccess()) {
				this.breakerProbeInFlight = false;
				return result;
			}
			const timestamp = new Date().toISOString();
			this._recordSuccess();
			if (toolName) {
				this.mcpToolInventory?.recordCall(toolName, { ok: true, category: null });
			}
			runtimeStatusKeys.forEach((key) => {
				this[key] = {
					...this[key],
					status: 'ready',
					lastCheckedAt: timestamp,
					lastSuccessAt: timestamp,
					lastErrorCategory: null,
					lastHttpStatusCode: null,
					successCount: this[key].successCount + 1,
				};
			});
			void this.persistRuntimeStatus().catch((err) => {
				this.logger?.warn?.(`[TradingViewMcpService] Failed to persist runtime status: ${err.message}`);
			});
			return result;
		} catch (error) {
			if (error?.category === 'request_cancelled'
				|| (signal && signal.aborted && getAbortMessage(signal, '') === 'Job cancelled by user')) {
				this.breakerProbeInFlight = false;
				throw error;
			}

			const timestamp = new Date().toISOString();
			const sharedToolFailure = error
				&& typeof error === 'object'
				&& (this.sharedToolFailureErrors.has(error)
					? error
					: (this.sharedToolFailureErrors.has(error.sharedToolFailureCause)
						? error.sharedToolFailureCause
						: null));
			if (!sharedToolFailure || !this.recordedSharedToolFailureErrors.has(sharedToolFailure)) {
				this._recordFailure(error);
				if (sharedToolFailure) this.recordedSharedToolFailureErrors.add(sharedToolFailure);
			}
			const errorCategory = this._getErrorCategory(error);
			if (toolName) {
				this.mcpToolInventory?.recordCall(toolName, { ok: false, category: errorCategory });
			}
			runtimeStatusKeys.forEach((key) => {
				const prevCounts = (this[key] && this[key].errorCategoryCounts) || createEmptyErrorCategoryCounts();
				const nextCounts = { ...prevCounts };
				if (Object.prototype.hasOwnProperty.call(nextCounts, errorCategory)) {
					nextCounts[errorCategory] += 1;
				} else {
					nextCounts.request_failed = (nextCounts.request_failed || 0) + 1;
				}
				const previousHttpStatusCode = this[key] ? this[key].lastHttpStatusCode : null;
				this[key] = {
					...this[key],
					status: 'degraded',
					lastCheckedAt: timestamp,
					lastFailureAt: timestamp,
					lastErrorCategory: errorCategory,
					// Retain the most recent observed HTTP status when a later failure carries
					// no HTTP evidence (timeout/protocol error), so the only 5xx proof survives.
					lastHttpStatusCode: Number.isInteger(error?.httpStatusCode)
						? error.httpStatusCode
						: (Number.isInteger(previousHttpStatusCode) ? previousHttpStatusCode : null),
					failureCount: this[key].failureCount + 1,
					errorCategoryCounts: nextCounts,
				};
			});
			void this.persistRuntimeStatus().catch((err) => {
				this.logger?.warn?.(`[TradingViewMcpService] Failed to persist runtime status: ${err.message}`);
			});
			throw error;
		}
	}

	_recordSuccess() {
		this.consecutiveFailures = 0;
		this.breakerProbeInFlight = false;
		if (this.breakerState !== 'closed') {
			this.breakerState = 'closed';
			this.breakerOpenedAt = null;
			this.lastBreakerStateChangeAt = new Date().toISOString();
		}
		if (this.hasActiveOutagePage) {
			this.hasActiveOutagePage = false;
			void this._notifyAdminRecovery().catch((err) => {
				this.logger?.warn?.(`[TradingViewMcpService] Failed to send admin recovery page: ${err.message}`);
			});
		}
	}

	_recordFailure(error) {
		if (error && error.category === 'circuit_breaker_open') {
			this.breakerProbeInFlight = false;
			return;
		}
		this.breakerProbeInFlight = false;
		this.consecutiveFailures += 1;
		const { breakerThreshold, pageCooldownMs } = this.getConfig();
		if (this.consecutiveFailures >= breakerThreshold) {
			if (this.breakerState !== 'open') {
				this.breakerState = 'open';
				this.breakerOpenedAt = new Date().toISOString();
				this.lastBreakerStateChangeAt = this.breakerOpenedAt;
			}
			const now = Date.now();
			if (!this.lastAdminPageSentAt || (now - this.lastAdminPageSentAt >= pageCooldownMs)) {
				this.lastAdminPageSentAt = now;
				this.hasActiveOutagePage = true;
				void this._notifyAdminDegradation(error).catch((err) => {
					this.logger?.warn?.(`[TradingViewMcpService] Failed to send admin degradation page: ${err.message}`);
				});
			}
		}
	}

	async _notifyAdminDegradation(error) {
		const adminChatId = process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
		const { breakerCooldownMs } = this.getConfig();
		const cooldownSeconds = Math.round(breakerCooldownMs / 1000);
		const errorCategory = this._getErrorCategory(error);
		const errorMessage = error && error.message ? error.message : 'Unknown error';
		const message = [
			'⚠️ TradingView MCP Sustained Outage Alert',
			`Consecutive failures: ${this.consecutiveFailures}`,
			`Error category: ${errorCategory}`,
			`Error details: ${errorMessage}`,
			`Circuit breaker: OPEN (skipping outbound calls for ${cooldownSeconds}s)`,
		].join('\n');

		if (typeof this.notifyAdmin === 'function') {
			try {
				await this.notifyAdmin({
					type: 'degradation',
					message,
					consecutiveFailures: this.consecutiveFailures,
					errorCategory,
					error,
				});
			} catch (err) {
				this.logger?.warn?.(`[TradingViewMcpService] notifyAdmin callback failed: ${err.message}`);
			}
			return;
		}

		if (!adminChatId) {
			return;
		}

		try {
			const manager = this.notificationManager || this._getNotificationManager();
			const telegramService = manager && manager.channels && manager.channels.get('telegram');
			if (telegramService && telegramService.isEnabled()) {
				await telegramService.send({
					text: message,
					telegramChatId: adminChatId,
				});
			}
		} catch (err) {
			this.logger?.warn?.(`[TradingViewMcpService] Failed to send admin degradation page: ${err.message}`);
		}
	}

	async _notifyAdminRecovery() {
		const adminChatId = process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
		const message = [
			'✅ TradingView MCP Service Recovered',
			'TradingView MCP connection restored successfully.',
			'Circuit breaker: CLOSED (resuming normal enrichment).',
		].join('\n');

		if (typeof this.notifyAdmin === 'function') {
			try {
				await this.notifyAdmin({
					type: 'recovery',
					message,
				});
			} catch (err) {
				this.logger?.warn?.(`[TradingViewMcpService] notifyAdmin callback failed: ${err.message}`);
			}
			return;
		}

		if (!adminChatId) {
			return;
		}

		try {
			const manager = this.notificationManager || this._getNotificationManager();
			const telegramService = manager && manager.channels && manager.channels.get('telegram');
			if (telegramService && telegramService.isEnabled()) {
				await telegramService.send({
					text: message,
					telegramChatId: adminChatId,
				});
			}
		} catch (err) {
			this.logger?.warn?.(`[TradingViewMcpService] Failed to send admin recovery page: ${err.message}`);
		}
	}

	_getNotificationManager() {
		try {
			const { getNotificationManager } = require('../../controllers/webhooks/handlers/alert/alert');
			return typeof getNotificationManager === 'function' ? getNotificationManager() : null;
		} catch {
			return null;
		}
	}

	_getErrorCategory(error) {
		const message = error && typeof error.message === 'string' ? error.message : '';
		const name = error && typeof error.name === 'string' ? error.name : '';
		if (error && error.category === 'circuit_breaker_open') {
			return 'circuit_breaker_open';
		}
		if (error && error.category === 'provider_unavailable') {
			return 'provider_unavailable';
		}
		if (error && (error.category === 'upstream_tool_error' || error.category === 'not_found')) {
			return error.category;
		}
		if (isDeterministicNoDataError(error)) {
			return 'not_found';
		}
		if (/circuit breaker/i.test(message)) {
			return 'circuit_breaker_open';
		}
		if (/HTTP 5\d\d/i.test(message)) {
			return 'http_5xx';
		}
		if (/HTTP 4\d\d/i.test(message)) {
			return 'http_4xx';
		}
		// A drained enrichment budget is a deadline, not an unexplained transport
		// failure. Without this, a client-side budget boundary was reported as
		// `request_failed`, which is indistinguishable from a real provider fault
		// in `/api/status` and hid the actual cause of the zero-enrichment state.
		// Anchored on this client's own `TradingView MCP` prefix so a PROVIDER error
		// that happens to mention a budget is not reclassified as our deadline.
		// GH-630: a drained budget is a deadline, not a transport fault. Detected
		// from the marker the abort sites attach, NOT from message text - provider
		// text is composed into our wrapper messages and can otherwise spoof it.
		if (error && error.mcpBudgetExhausted === true) {
			return 'timeout';
		}
		if (/timeout|timed[ -]?out|aborted|ETIMEDOUT/i.test(message) || /AbortError|TimeoutError/i.test(name)) {
			return 'timeout';
		}
		if (/invalid|empty|non-JSON|non-SSE|mcp-session-id|payload|RPC/i.test(message)) {
			return 'invalid_response';
		}
		return 'request_failed';
	}
}

const tradingViewMcpService = new TradingViewMcpService();

module.exports = {
	TradingViewMcpService,
	tradingViewMcpService,
	DEFAULT_TRADINGVIEW_MCP_URL,
	HEARTBEAT_COLLECTION_NAME,
	TRADINGVIEW_MCP_HEARTBEAT_DOCUMENT_ID,
	isDeterministicNoDataError,
};
