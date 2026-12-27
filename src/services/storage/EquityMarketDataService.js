'use strict';

const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const { CircuitBreaker } = require('../../lib/circuitBreaker');

const twelveDataCircuitBreaker = new CircuitBreaker({ name: 'twelve-data' });

const PROVIDER_NAME = 'twelve-data';
const DEFAULT_BASE_URL = 'https://api.twelvedata.com';
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 30000;
const DEFAULT_RPM = 8;
const SUPPORTED_EXCHANGES = Object.freeze(['BATS', 'NASDAQ', 'NYSE', 'AMEX', 'NYSE ARCA', 'FX_IDC', 'SPCFD']);
const INTERVALS = Object.freeze({
	'1m': '1min',
	'5m': '5min',
	'15m': '15min',
	'30m': '30min',
	'1h': '1h',
	'4h': '4h',
	'1D': '1day',
	'1W': '1week',
	'1M': '1month',
});

const REASONS = Object.freeze({
	NOT_CONFIGURED: 'twelve_data_not_configured',
	TIMEOUT: 'twelve_data_timeout',
	RATE_LIMITED: 'twelve_data_rate_limited',
	MISCONFIGURED: 'twelve_data_misconfigured',
	INVALID_RESPONSE: 'twelve_data_invalid_response',
	NO_DATA: 'twelve_data_no_data',
	UNAVAILABLE: 'twelve_data_unavailable',
	CIRCUIT_BREAKER_OPEN: 'twelve_data_circuit_breaker_open',
});

const TRANSIENT_REASONS = Object.freeze(new Set([
	REASONS.RATE_LIMITED,
	REASONS.TIMEOUT,
	REASONS.UNAVAILABLE,
	REASONS.CIRCUIT_BREAKER_OPEN,
	'binance_unavailable',
	'market_data_unavailable',
]));

const STRUCTURAL_REASONS = Object.freeze(new Set([
	REASONS.NOT_CONFIGURED,
	REASONS.MISCONFIGURED,
	REASONS.INVALID_RESPONSE,
	REASONS.NO_DATA,
	'unparseable_symbol',
	'unsupported_exchange',
	'missing_barrier',
	'binance_invalid_symbol',
]));

/**
 * Provider readiness states. `unverified` is deliberately distinct from `ready`
 * (and from `degraded`): before the first observed call there is no evidence the
 * credentials work, and calling that "ready" is what made this flag lie.
 */
const READINESS = Object.freeze({
	UNVERIFIED: 'unverified',
	VERIFIED: 'verified',
	DEGRADED: 'degraded',
});

const KNOWN_REASONS = new Set(Object.values(REASONS));

function isTransientReason(reason) {
	return typeof reason === 'string' && TRANSIENT_REASONS.has(reason);
}

function isStructuralReason(reason) {
	return typeof reason === 'string' && STRUCTURAL_REASONS.has(reason);
}

class EquityMarketDataError extends Error {
	constructor(reason, options = {}) {
		super(reason);
		this.name = 'EquityMarketDataError';
		this.reason = reason;
		if (typeof options.status === 'number') {
			this.status = options.status;
		}
		if (typeof options.retryAfterSeconds === 'number' && Number.isFinite(options.retryAfterSeconds)) {
			this.retryAfterSeconds = options.retryAfterSeconds;
		}
		if (options.cause) {
			this.cause = options.cause;
		}
	}
}

let pacingQueue = Promise.resolve();
let lastScheduledAtMs = 0;
let cooldownUntilMs = 0;

/**
 * Process-local provider outcome window. Readiness is derived from observed calls
 * rather than credential shape, so a present-but-broken key (typo, revoked,
 * quota-exhausted, wrong plan, unreachable region) cannot report itself as ready.
 * Counters reset on restart and every recorder is fail-open: telemetry must never
 * block an equity outcome evaluation.
 */
const providerReadiness = {
	requestsAttempted: 0,
	requestsSucceeded: 0,
	requestsFailed: 0,
	consecutiveFailures: 0,
	lastSuccessAt: null,
	lastFailureAt: null,
	lastErrorReason: null,
};

function _resetPacerForTesting() {
	pacingQueue = Promise.resolve();
	lastScheduledAtMs = 0;
	cooldownUntilMs = 0;
}

function _resetReadinessForTesting() {
	providerReadiness.requestsAttempted = 0;
	providerReadiness.requestsSucceeded = 0;
	providerReadiness.requestsFailed = 0;
	providerReadiness.consecutiveFailures = 0;
	providerReadiness.lastSuccessAt = null;
	providerReadiness.lastFailureAt = null;
	providerReadiness.lastErrorReason = null;
}

function _resetCircuitBreakerForTesting() {
	twelveDataCircuitBreaker.reset();
}

function _recordProviderSuccess() {
	providerReadiness.requestsSucceeded += 1;
	providerReadiness.consecutiveFailures = 0;
	providerReadiness.lastSuccessAt = new Date().toISOString();
}

function _recordProviderFailure(reason, { affectsReadiness = true } = {}) {
	providerReadiness.requestsFailed += 1;
	if (affectsReadiness) {
		providerReadiness.consecutiveFailures += 1;
	}
	providerReadiness.lastFailureAt = new Date().toISOString();
	providerReadiness.lastErrorReason = typeof reason === 'string' && KNOWN_REASONS.has(reason)
		? reason
		: REASONS.UNAVAILABLE;
}

function _resolveReadiness() {
	if (providerReadiness.consecutiveFailures > 0) {
		return READINESS.DEGRADED;
	}
	if (providerReadiness.requestsSucceeded > 0) {
		return READINESS.VERIFIED;
	}
	return READINESS.UNVERIFIED;
}

// Telemetry must never be able to fail an equity evaluation: every readiness
// mutation runs through this guard so a counter error cannot reject a caller.
function recordReadinessSafely(record) {
	try {
		record();
	} catch (error) {
		console.warn('[EquityMarketDataService] readiness recording failed:', error && error.message);
	}
}

function parseRpm(value) {
	if (value !== undefined && value !== null && value !== '') {
		const parsed = Number(value);
		if (Number.isSafeInteger(parsed) && parsed >= 0) {
			return Math.min(parsed, 1200);
		}
	}
	return process.env.NODE_ENV === 'test' ? 0 : DEFAULT_RPM;
}

function parseTimeout(value) {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		return DEFAULT_TIMEOUT_MS;
	}
	return Math.min(parsed, MAX_TIMEOUT_MS);
}

function normalizeExchange(exchange) {
	if (!exchange || typeof exchange !== 'string') {
		return null;
	}
	let normalized = exchange.trim().toUpperCase();
	if (normalized.endsWith('_DLY')) {
		normalized = normalized.slice(0, -4);
	}
	if (normalized === 'NYSE_ARCA' || normalized === 'ARCA') {
		return 'NYSE ARCA';
	}
	if (normalized === 'FX' || normalized === 'FOREX') {
		return 'FX_IDC';
	}
	return normalized;
}

function normalizeSymbol(symbol) {
	if (!symbol || typeof symbol !== 'string') {
		return null;
	}
	let cleaned = symbol.trim().toUpperCase();
	if (cleaned.endsWith(')')) {
		const openParenIndex = cleaned.lastIndexOf('(');
		if (openParenIndex > 0 && /^[A-Za-z0-9]+$/.test(cleaned.slice(openParenIndex + 1, -1))) {
			cleaned = cleaned.slice(0, openParenIndex).trim();
		}
	}
	if (/^[A-Z]{6}$/.test(cleaned) && !cleaned.includes('/')) {
		cleaned = `${cleaned.slice(0, 3)}/${cleaned.slice(3)}`;
	}
	return cleaned;
}

function resolveQueryExchange(exchange) {
	const normalized = normalizeExchange(exchange);
	if (!normalized || normalized === 'UNKNOWN' || normalized === 'FX_IDC' || normalized === 'SPCFD') {
		return undefined;
	}
	return normalized;
}

function parseRetryAfter(headerValue) {
	if (!headerValue || typeof headerValue !== 'string') return null;
	const trimmed = headerValue.trim();
	const asSeconds = Number(trimmed);
	if (Number.isFinite(asSeconds) && asSeconds >= 0) {
		return Math.ceil(asSeconds);
	}
	const asDate = Date.parse(trimmed);
	if (!Number.isNaN(asDate)) {
		const diffSeconds = Math.ceil((asDate - Date.now()) / 1000);
		return Math.max(0, diffSeconds);
	}
	return null;
}

async function waitForPacing(maxWaitMs, signal) {
	if (signal && signal.aborted) {
		throw new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 });
	}
	const config = getConfig();
	const rpm = config.rpm;
	const enteredAtMs = Date.now();

	const reservation = pacingQueue.then(async () => {
		if (signal && signal.aborted) {
			throw new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 });
		}
		const now = Date.now();
		const remainingWaitMs = maxWaitMs !== undefined ? Math.max(0, maxWaitMs - (now - enteredAtMs)) : undefined;
		if (remainingWaitMs !== undefined && remainingWaitMs <= 0) {
			throw new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 });
		}
		if (rpm <= 0 && cooldownUntilMs <= now) {
			lastScheduledAtMs = now;
			return;
		}

		const minIntervalMs = rpm > 0 ? Math.ceil(60000 / rpm) : 0;
		const nextAllowedTime = Math.max(lastScheduledAtMs + minIntervalMs, cooldownUntilMs, now);
		const delayMs = nextAllowedTime - now;

		if (delayMs > 0) {
			if (remainingWaitMs !== undefined && delayMs >= remainingWaitMs) {
				throw new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 });
			}
			const previousScheduledAtMs = lastScheduledAtMs;
			lastScheduledAtMs = nextAllowedTime;
			try {
				await new Promise((resolve, reject) => {
					let settled = false;
					const onAbort = () => {
						if (settled) return;
						settled = true;
						clearTimeout(sleepId);
						reject(new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 }));
					};
					const sleepId = setTimeout(() => {
						if (settled) return;
						settled = true;
						if (signal && typeof signal.removeEventListener === 'function') {
							signal.removeEventListener('abort', onAbort);
						}
						resolve();
					}, delayMs);
					if (signal) {
						if (signal.aborted) {
							onAbort();
							return;
						}
						if (typeof signal.addEventListener === 'function') {
							signal.addEventListener('abort', onAbort, { once: true });
						}
					}
				});
			} catch (error) {
				if (lastScheduledAtMs === nextAllowedTime) {
					lastScheduledAtMs = previousScheduledAtMs;
				}
				throw error;
			}
			return;
		}
		lastScheduledAtMs = nextAllowedTime;
	});

	pacingQueue = reservation.catch(() => {});
	if (!signal || typeof signal.addEventListener !== 'function') {
		await reservation;
		return;
	}
	let onAbort;
	const abortPromise = new Promise((_, reject) => {
		onAbort = () => reject(new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 }));
		signal.addEventListener('abort', onAbort, { once: true });
	});
	try {
		await Promise.race([reservation, abortPromise]);
	} finally {
		if (onAbort && typeof signal.removeEventListener === 'function') {
			signal.removeEventListener('abort', onAbort);
		}
	}
}

function getConfig() {
	const rawProvider = typeof process.env.EQUITY_MARKET_DATA_PROVIDER === 'string'
		? process.env.EQUITY_MARKET_DATA_PROVIDER.trim().toLowerCase()
		: '';
	const provider = rawProvider === 'twelvedata' || rawProvider === 'twelve_data'
		? PROVIDER_NAME
		: rawProvider;
	const enabled = process.env.ENABLE_EQUITY_MARKET_DATA === 'true';
	const apiKey = typeof process.env.TWELVE_DATA_API_KEY === 'string'
		? process.env.TWELVE_DATA_API_KEY.trim()
		: '';

	const rc = getRuntimeConfig?.();
	const rcRpm = rc?.EQUITY_MARKET_DATA_RPM;
	const effectiveRpm = rcRpm !== undefined ? rcRpm : parseRpm(process.env.EQUITY_MARKET_DATA_RPM || process.env.TWELVE_DATA_RPM);

	return {
		enabled,
		provider,
		apiKey,
		configured: enabled && provider === PROVIDER_NAME && apiKey.length > 0,
		timeoutMs: parseTimeout(process.env.EQUITY_MARKET_DATA_TIMEOUT_MS),
		rpm: effectiveRpm,
	};
}

/**
 * `configured` reports credential *shape* only (gate on, provider selected, key
 * present). `ready` requires a proven successful provider call, so `configured:
 * true` never on its own reads as "equity outcomes are working". Gate state wins
 * over provider health: a disabled or keyless deployment is `disabled` /
 * `misconfigured` regardless of what an earlier call observed.
 */
function getStatus() {
	const config = getConfig();
	const readiness = _resolveReadiness();
	const breakerStatus = twelveDataCircuitBreaker.getStatus();

	let status;
	if (!config.enabled) {
		status = 'disabled';
	} else if (!config.configured) {
		status = 'misconfigured';
	} else if (readiness === READINESS.DEGRADED) {
		status = 'degraded';
	} else if (readiness === READINESS.VERIFIED) {
		status = 'ready';
	} else {
		status = READINESS.UNVERIFIED;
	}

	if (status === 'ready' && breakerStatus.state === 'open') {
		status = 'degraded';
	}

	return {
		provider: config.provider || null,
		enabled: config.enabled,
		configured: config.configured,
		ready: status === 'ready',
		status,
		readiness,
		requestsAttempted: providerReadiness.requestsAttempted,
		requestsSucceeded: providerReadiness.requestsSucceeded,
		requestsFailed: providerReadiness.requestsFailed,
		consecutiveFailures: providerReadiness.consecutiveFailures,
		lastSuccessAt: providerReadiness.lastSuccessAt,
		lastFailureAt: providerReadiness.lastFailureAt,
		lastErrorReason: providerReadiness.lastErrorReason,
		circuitBreaker: breakerStatus,
		supportedExchanges: [...SUPPORTED_EXCHANGES],
		timeoutMs: config.timeoutMs,
		rpm: config.rpm,
	};
}

function isSupportedExchange(exchange) {
	const normalized = normalizeExchange(exchange);
	return normalized ? SUPPORTED_EXCHANGES.includes(normalized) : false;
}

function getProviderName(exchange, assetClass) {
	const normalizedExchange = normalizeExchange(exchange) || String(exchange || '').trim().toUpperCase();
	const normalizedAssetClass = String(assetClass || '').trim().toLowerCase();
	const isClassifiedBareStock = normalizedExchange === 'UNKNOWN' && normalizedAssetClass === 'stock';
	return (isSupportedExchange(normalizedExchange) || isClassifiedBareStock) && getConfig().configured
		? PROVIDER_NAME
		: null;
}

function buildUrl(pathname, params = {}) {
	const configuredBaseUrl = process.env.TWELVE_DATA_BASE_URL || DEFAULT_BASE_URL;
	const baseUrl = configuredBaseUrl.endsWith('/') ? configuredBaseUrl : `${configuredBaseUrl}/`;
	const url = new URL(pathname.replace(/^\//, ''), baseUrl);
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined && value !== null && value !== '') {
			url.searchParams.set(key, String(value));
		}
	}
	return url.toString();
}

function classifyResponseError(statusCode, body) {
	const providerCode = Number(body && body.code);
	if (statusCode === 429 || providerCode === 429) {
		return REASONS.RATE_LIMITED;
	}
	if (statusCode === 401 || statusCode === 403 || providerCode === 401 || providerCode === 403) {
		return REASONS.MISCONFIGURED;
	}
	if (statusCode === 400 || statusCode === 404 || providerCode === 400 || providerCode === 404) {
		return REASONS.INVALID_RESPONSE;
	}
	return REASONS.UNAVAILABLE;
}

async function requestJson(path, params, timeoutOverride, requestOptions = {}) {
	const config = getConfig();
	if (!config.configured) {
		throw new EquityMarketDataError(REASONS.NOT_CONFIGURED);
	}

	const callerSignal = requestOptions && requestOptions.signal;
	if (callerSignal && callerSignal.aborted) {
		throw new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 });
	}

	const attempt = typeof twelveDataCircuitBreaker.acquireAttempt === 'function'
		? twelveDataCircuitBreaker.acquireAttempt()
		: { allowed: twelveDataCircuitBreaker.canExecute(), token: twelveDataCircuitBreaker.isHalfOpen() ? Symbol('probe') : null };
	if (!attempt.allowed) {
		throw new EquityMarketDataError(REASONS.CIRCUIT_BREAKER_OPEN, { status: 503 });
	}
	const probeToken = attempt.token;

	const totalTimeoutMs = timeoutOverride === undefined ? config.timeoutMs : parseTimeout(timeoutOverride);
	const startMs = Date.now();

	try {
		await waitForPacing(totalTimeoutMs, callerSignal);
	} catch (error) {
		if (probeToken) twelveDataCircuitBreaker.releaseProbe(probeToken);
		throw error;
	}

	if (callerSignal && callerSignal.aborted) {
		if (probeToken) twelveDataCircuitBreaker.releaseProbe(probeToken);
		throw new EquityMarketDataError(REASONS.TIMEOUT, { status: 408 });
	}

	const elapsedMs = Date.now() - startMs;
	const remainingFetchTimeoutMs = Math.max(1, totalTimeoutMs - elapsedMs);

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), remainingFetchTimeoutMs);
	const onCallerAbort = () => controller.abort();
	if (callerSignal && typeof callerSignal.addEventListener === 'function') {
		callerSignal.addEventListener('abort', onCallerAbort, { once: true });
	}

	// Counted only once pacing has granted a slot: a local pacing rejection happens
	// before any network call and is therefore no evidence about the provider.
	recordReadinessSafely(() => {
		providerReadiness.requestsAttempted += 1;
	});

	try {
		const response = await fetch(buildUrl(path, params), {
			headers: {
				Accept: 'application/json',
				Authorization: `apikey ${config.apiKey}`,
			},
			signal: controller.signal,
		});

		let body;
		try {
			body = await response.json();
		} catch {
			throw new EquityMarketDataError(REASONS.INVALID_RESPONSE, { status: response.status });
		}

		if (response.status === 429) {
			const rawHeader = response.headers && typeof response.headers.get === 'function'
				? response.headers.get('retry-after')
				: null;
			const retryAfterSeconds = parseRetryAfter(rawHeader);
			if (retryAfterSeconds && retryAfterSeconds > 0) {
				cooldownUntilMs = Date.now() + (retryAfterSeconds * 1000);
				throw new EquityMarketDataError(REASONS.RATE_LIMITED, { retryAfterSeconds, status: response.status });
			}
			cooldownUntilMs = Date.now() + (config.rpm > 0 ? Math.ceil(60000 / config.rpm) : 7500);
			throw new EquityMarketDataError(REASONS.RATE_LIMITED, { status: response.status });
		}

		if (!response.ok || !body || body.status === 'error') {
			const reason = classifyResponseError(response.status, body);
			if (reason === REASONS.RATE_LIMITED) {
				cooldownUntilMs = Date.now() + (config.rpm > 0 ? Math.ceil(60000 / config.rpm) : 7500);
			}
			throw new EquityMarketDataError(reason, { status: response.status });
		}

		const validated = typeof requestOptions.validateResponse === 'function'
			? requestOptions.validateResponse(body)
			: body;

		twelveDataCircuitBreaker.recordSuccess(probeToken);
		recordReadinessSafely(() => _recordProviderSuccess());
		return validated;
	} catch (error) {
		let normalized;
		if (error instanceof EquityMarketDataError) {
			normalized = error;
		} else if (error && error.name === 'AbortError') {
			normalized = new EquityMarketDataError(REASONS.TIMEOUT);
		} else {
			normalized = new EquityMarketDataError(REASONS.UNAVAILABLE, { cause: error });
		}
		const requestSpecificRejection = normalized.status === 400 || normalized.status === 404;
		const isNoData = normalized.reason === REASONS.NO_DATA;
		if (!isNoData
			&& normalized.reason !== REASONS.CIRCUIT_BREAKER_OPEN
			&& !requestSpecificRejection) {
			twelveDataCircuitBreaker.recordFailure(normalized, probeToken);
		} else if (probeToken) {
			twelveDataCircuitBreaker.releaseProbe(probeToken);
		}
		recordReadinessSafely(() => _recordProviderFailure(normalized.reason, {
			affectsReadiness: !requestSpecificRejection && !isNoData,
		}));
		throw normalized;
	} finally {
		clearTimeout(timeoutId);
		if (callerSignal && typeof callerSignal.removeEventListener === 'function') {
			callerSignal.removeEventListener('abort', onCallerAbort);
		}
	}
}

function parsePrice(value) {
	const price = Number(value);
	return Number.isFinite(price) && price > 0 ? price : null;
}

function parseTimestamp(value) {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value < 1e12 ? value * 1000 : value;
	}

	if (typeof value !== 'string' || value.trim() === '') {
		return null;
	}

	const text = value.trim();
	const normalized = text.includes('T') ? text : text.replace(' ', 'T');
	const date = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : `${normalized}Z`);
	const timestamp = date.getTime();
	return Number.isFinite(timestamp) ? timestamp : null;
}

async function getQuote({ symbol, exchange, timeoutMs, signal } = {}) {
	const normSymbol = normalizeSymbol(symbol);
	const queryExchange = resolveQueryExchange(exchange);
	return requestJson('/quote', { symbol: normSymbol, exchange: queryExchange }, timeoutMs, {
		signal,
		validateResponse: (body) => {
			const price = parsePrice(body.close ?? body.price);
			if (price === null) {
				throw new EquityMarketDataError(REASONS.INVALID_RESPONSE);
			}
			const change = body.change !== undefined && body.change !== null && body.change !== '' ? Number(body.change) : null;
			const percentChange = body.percent_change !== undefined && body.percent_change !== null && body.percent_change !== '' ? Number(body.percent_change) : null;

			return {
				symbol: body.symbol || normSymbol,
				name: body.name || null,
				exchange: body.exchange || queryExchange || null,
				currency: body.currency || 'USD',
				price,
				change: Number.isFinite(change) ? change : null,
				percentChange: Number.isFinite(percentChange) ? percentChange : null,
				isMarketOpen: typeof body.is_market_open === 'boolean' ? body.is_market_open : null,
				datetime: body.datetime || null,
			};
		},
	});
}

async function getEntryPrice({ symbol, exchange, timeoutMs } = {}) {
	const quote = await getQuote({ symbol, exchange, timeoutMs });
	return quote.price;
}

const ALLOWED_ADJUST_MODES = Object.freeze(['none', 'splits', 'dividends', 'all']);

async function getHistoricalBars({ symbol, exchange, interval, startTime, endTime, adjust = 'none', timeoutMs, signal } = {}) {
	const providerInterval = INTERVALS[interval];
	const normalizedAdjust = typeof adjust === 'string' && adjust.trim() !== '' ? adjust.trim().toLowerCase() : 'none';
	if (!providerInterval || !Number.isFinite(startTime) || !Number.isFinite(endTime) || !ALLOWED_ADJUST_MODES.includes(normalizedAdjust)) {
		throw new EquityMarketDataError(REASONS.INVALID_RESPONSE);
	}

	const normSymbol = normalizeSymbol(symbol);
	const queryExchange = resolveQueryExchange(exchange);
	return requestJson('/time_series', {
		symbol: normSymbol,
		exchange: queryExchange,
		interval: providerInterval,
		start_date: new Date(startTime).toISOString(),
		end_date: new Date(endTime).toISOString(),
		outputsize: 5000,
		timezone: 'UTC',
		adjust: normalizedAdjust,
		prepost: 'false',
	}, timeoutMs, {
		signal,
		validateResponse: (body) => {
			if (!Array.isArray(body.values)) {
				throw new EquityMarketDataError(REASONS.INVALID_RESPONSE);
			}

			const parsedBars = body.values.map((value) => {
				const timestamp = parseTimestamp(value && value.datetime);
				const open = parsePrice(value && value.open);
				const high = parsePrice(value && value.high);
				const low = parsePrice(value && value.low);
				const close = parsePrice(value && value.close);
				if (timestamp === null || open === null || high === null || low === null || close === null) {
					return null;
				}
				const rawVolume = value && value.volume !== undefined && value.volume !== null ? Number(value.volume) : null;
				if (Number.isFinite(rawVolume) && rawVolume >= 0) {
					return [timestamp, String(open), String(high), String(low), String(close), String(rawVolume)];
				}
				return [timestamp, String(open), String(high), String(low), String(close)];
			}).filter(Boolean);

			if (body.values.length > 0 && parsedBars.length === 0) {
				throw new EquityMarketDataError(REASONS.INVALID_RESPONSE);
			}

			const bars = parsedBars.filter((bar) => bar[0] >= startTime && bar[0] <= endTime);

			if (bars.length === 0) {
				throw new EquityMarketDataError(REASONS.NO_DATA);
			}

			return bars.sort((left, right) => left[0] - right[0]);
		},
	});
}

module.exports = {
	PROVIDER_NAME,
	SUPPORTED_EXCHANGES,
	ALLOWED_ADJUST_MODES,
	REASONS,
	READINESS,
	TRANSIENT_REASONS,
	STRUCTURAL_REASONS,
	isTransientReason,
	isStructuralReason,
	EquityMarketDataError,
	getStatus,
	isSupportedExchange,
	getProviderName,
	getQuote,
	getEntryPrice,
	getHistoricalBars,
	parseTimestamp,
	normalizeExchange,
	normalizeSymbol,
	resolveQueryExchange,
	_resetPacerForTesting,
	_resetReadinessForTesting,
	_resetCircuitBreakerForTesting,
	_recordProviderSuccess,
	getCircuitBreakerStatus: () => twelveDataCircuitBreaker.getStatus(),
	_getCircuitBreakerForTesting: () => twelveDataCircuitBreaker,
};
