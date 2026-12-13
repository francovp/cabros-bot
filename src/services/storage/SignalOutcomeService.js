'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');
const { createHash } = require('node:crypto');
const AlertStorageService = require('./AlertStorageService');
const dailyRollupService = require('./SignalOutcomeDailyRollupService');
const { firestoreWriteMetricsService } = require('./FirestoreWriteMetricsService');
const { classifyFirestoreError, FIRESTORE_ERROR_CATEGORIES } = require('./firestoreErrorCategories');
const equityMarketDataService = require('./EquityMarketDataService');
const geminiPriceService = require('../grounding/geminiPriceService');
const { trackBackgroundTask } = require('../../lib/backgroundTaskTracker');
const { fireAndForget } = require('../../lib/fireAndForget');
const { createManagedInterval } = require('../../lib/backgroundTimerRegistry');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const { applyStartupJitter, resolveStartupJitterMs } = require('../../lib/startupJitter');
const { MainClient } = require('binance');
const tradingViewMcpService = require('../tradingview/TradingViewMcpService');
const {
	parseEntryPriceSources,
	getEntryPriceSourceChains: buildEntryPriceSourceChains,
} = require('../../lib/signalOutcomeEntryPriceSources');
const { getDeploymentIdentity } = require('../../lib/deploymentEnvironment');
const { validateTraderIntent, isCompleteTraderIntent } = require('../../lib/traderIntent');

const { encodeAlertPaginationCursor, parseAlertPaginationCursor } = require('./alertPaginationCursor');
const {
	encodeOutcomeChangeCursor,
	isOutcomeChangeCursorExpired,
	parseOutcomeChangeCursor,
} = require('./outcomeChangeCursor');

const COLLECTION_NAME = 'tradingSignalOutcomes';
const CHANGES_COLLECTION_NAME = 'signalOutcomeChanges';
const TRACKED_CHANGE_WINDOWS = Object.freeze(['1h', '4h', '1D', '1W']);
const DEFAULT_CHANGE_LIMIT = 50;
const MAX_CHANGE_LIMIT = 100;
const CHANGE_SCAN_PAGE_SIZE = 100;
const MAX_CHANGE_SCAN_PAGES = 10;
const HEARTBEAT_COLLECTION_NAME = 'workerHeartbeats';
const HEARTBEAT_DOCUMENT_ID = 'signal-outcome';
const HEARTBEAT_WRITE_TIMEOUT_MS = 5000;
// Exactly one evaluator may sweep at a time; see acquireSweepLease() (GH-1110).
const LOCK_COLLECTION_NAME = 'signalOutcomeLocks';
const LOCK_DOCUMENT_ID = 'singleton';
const CALIBRATION_NON_SCANNER_SOURCES = ['expanded-analysis', 'news-monitor', 'unknown', 'webhook-alert'];
const CALIBRATION_SCANNER_SOURCES = ['market-scanner', 'scanner-preset'];
const CALIBRATION_RECOVERY_NON_SCANNER_SCAN_LIMIT = 1000;
const CALIBRATION_RECOVERY_EXPLICIT_SCANNER_SCAN_LIMIT = 2000;
const CALIBRATION_RECOVERY_LEGACY_SCANNER_SCAN_LIMIT = 2105;
const CALIBRATION_SOURCE_RECOVERY_QUERIES = [
	...CALIBRATION_NON_SCANNER_SOURCES.map(source => ({
		applySourceFilters: query => query.where('source', '==', source),
		maxScannedDocs: CALIBRATION_RECOVERY_NON_SCANNER_SCAN_LIMIT,
	})),
	...CALIBRATION_SCANNER_SOURCES.map(source => ({
		applySourceFilters: query => query.where('source', '==', source).where('confidenceScoreOrigin', '==', 'explicit'),
		maxScannedDocs: CALIBRATION_RECOVERY_EXPLICIT_SCANNER_SCAN_LIMIT,
	})),
	...CALIBRATION_SCANNER_SOURCES.map(source => ({
		applySourceFilters: query => query.where('source', '==', source),
		maxScannedDocs: CALIBRATION_RECOVERY_LEGACY_SCANNER_SCAN_LIMIT,
	})),
];
const CALIBRATION_RECOVERY_TOTAL_SCAN_LIMIT = CALIBRATION_SOURCE_RECOVERY_QUERIES
	.reduce((total, query) => total + query.maxScannedDocs, 0);
const CALIBRATION_SCAN_BATCH_SIZE_FLOOR = 50;
const CALIBRATION_SCAN_BATCH_SIZE_CEILING = 100;

function computeCalibrationBatchSize(targetLimit) {
	const numericLimit = Number(targetLimit);
	const parsedLimit = Number.isFinite(numericLimit) && numericLimit > 0 ? numericLimit : CALIBRATION_SCAN_BATCH_SIZE_CEILING;
	return Math.min(
		Math.max(parsedLimit, CALIBRATION_SCAN_BATCH_SIZE_FLOOR),
		CALIBRATION_SCAN_BATCH_SIZE_CEILING,
	);
}

const DEFAULT_LEASE_MS = 120000;
const MIN_LEASE_MS = 10000;
const MAX_LEASE_MS = 600000;
// Renewal cadence floor, and the fallback for an invalid explicit override.
// `options.leaseRenewIntervalMs` exists so a test can drive a renewal inside a
// sweep without waiting out the production cadence.
const MIN_LEASE_RENEW_INTERVAL_MS = 1000;
const LEASE_RENEWAL = Object.freeze({
	ACQUIRED: 'acquired',
	LOST: 'lost',
	UNDETERMINED: 'undetermined',
});
const LEASE_WRITE_TIMEOUT_MS = 5000;
// Lease ownership identity. Not a secret; never log it.
const LEASE_WORKER_ID = crypto.randomUUID();
const MAX_WORKER_DRAIN_TIMEOUT_MS = 30000;
const MAX_TIMER_DELAY_MS = 2147483647;
const MAX_CONFIGURED_INTERVAL_MS = 3600000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const DEFAULT_EXPORT_LIMIT = 100;
const MAX_EXPORT_LIMIT = 1000;
const MAX_EXPORT_WINDOW_DAYS = 31;
const MAX_EXPORT_SCAN_DOCS = 10000;
const STORAGE_UNAVAILABLE_CODE = 'STORAGE_UNAVAILABLE';
const INVALID_CURSOR_MESSAGE = 'Invalid before cursor. Use an ISO-8601 timestamp or the nextBefore cursor from a previous response.';
const WORKER_ROLES = new Set(['web', 'worker', 'disabled']);
const DEFAULT_BINANCE_DATA_BASE_URL = 'https://api.binance.com';
const REASON_BINANCE_UNAVAILABLE = 'binance_unavailable';
const REASON_BINANCE_REGION_BLOCKED = 'binance_region_blocked';
const REASON_GEMINI_UNAVAILABLE = 'gemini_unavailable';
const REASON_MARKET_DATA_REGION_BLOCKED = 'market_data_region_blocked';
const REASON_MCP_PRICE_FAILED = 'mcp_price_failed';
const REASON_MCP_BREAKER_OPEN = 'mcp_breaker_open';
const ENTRY_PRICE_SOURCE_MCP = 'tradingview_mcp';
const MCP_ENTRY_PRICE_TIMEOUT_MS = 5000;
const REGION_BLOCK_MESSAGE_PATTERNS = [
	'restricted location',
	'service unavailable from restricted',
	'451',
];
const DEFAULT_SIGNAL_OUTCOME_RETENTION_DAYS = 365;
const MAX_SIGNAL_OUTCOME_RETENTION_DAYS = 3650;
const MAX_OUTCOME_BREAKDOWN_BUCKETS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_GROUP_BY_AXES = new Set(['setupType', 'timeframe', 'exchange', 'window']);
const VALID_COMPARE_MODES = new Set(['last7d', 'previous7d']);
const DEFAULT_GROUP_BY_BUCKET_MIN_SIZE = 20;
const GROUP_BY_BUCKET_CONFIDENCE_THRESHOLDS = { high: 100, medium: 50 };
const GROUP_BY_MAX_AXES = 2;
const COMPARE_WINDOW_MS = 7 * DAY_MS;
const SESSION_TIME_ZONE = 'America/New_York';
const SESSION_ANCHOR_VERSION = 'v1';
const REGULAR_EQUITY_EXCHANGES = new Set(['AMEX', 'BATS', 'NASDAQ', 'NYSE', 'NYSE ARCA']);
const DEFAULT_OUTCOME_WINDOWS = Object.freeze(['1h', '4h', '1D', '1W']);
const SUPPORTED_OUTCOME_WINDOWS = Object.freeze(['1m', '5m', '15m', '30m', '1h', '4h', '1D', '1W', '1M']);
const DEFAULT_OUTCOME_WINDOW_LABELS = Object.freeze({ '1h': '1h', '4h': '4h', '1D': '1D', '1W': '1W' });

let binanceClient = null;
let isEvaluating = false;
let workerTimer = null;
let workerStartupPending = false;
let workerStartupGeneration = 0;
let workerStartupAbortController = null;
let activeEvaluationPromise = null;
let activeSweepPromise = null;
let shutdownRequested = false;
let activeIntervalMs = null;
let lastRunAt = null;
let lastRunDurationMs = null;
let lastRunScannedCount = 0;
let lastRunEvaluatedCount = 0;
let lastRunPendingCount = 0;
let lastRunErrorCount = 0;
let lastRunRegionBlockedCount = 0;
let lastRunLeaseHeld = false;
let leaseHeldSkipCount = 0;
let lastEvaluatedDoc = null;
let lastRetentionWarningValue = null;
let lastEntryPriceSourcesWarningValue = null;
let lastBreakdownBucketCount = 0;
let lastBreakdownTruncated = false;
let breakdownTruncationCount = 0;

function getEntryPriceSourceChains() {
	const rawValue = getRuntimeConfig?.().SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES;
	try {
		const chains = buildEntryPriceSourceChains(rawValue);
		lastEntryPriceSourcesWarningValue = null;
		return chains;
	} catch (error) {
		if (lastEntryPriceSourcesWarningValue !== rawValue) {
			console.warn('[SignalOutcomeService] Invalid SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES configuration, using existing fallback chains');
			lastEntryPriceSourcesWarningValue = rawValue;
		}
		return buildEntryPriceSourceChains();
	}
}

function getEntryPriceSourceChain(exchange, assetClass) {
	const chains = getEntryPriceSourceChains();
	return exchange === 'BINANCE' || assetClass === 'crypto' ? chains.crypto : chains.equity;
}

let lastWindowsWarningValue = null;
let lastWindowLabelsWarningValue = null;

function warnInvalidWindowConfig(name, rawValue) {
	const lastValue = name === 'SIGNAL_OUTCOME_WINDOWS' ? lastWindowsWarningValue : lastWindowLabelsWarningValue;
	if (lastValue !== rawValue) {
		console.warn(`[SignalOutcomeService] Invalid ${name} configuration, using default`);
		if (name === 'SIGNAL_OUTCOME_WINDOWS') {
			lastWindowsWarningValue = rawValue;
		} else {
			lastWindowLabelsWarningValue = rawValue;
		}
	}
}

function defaultOutcomeWindowLabels(windows) {
	return Object.fromEntries(windows.map(window => [window, DEFAULT_OUTCOME_WINDOW_LABELS[window] || window]));
}

function getConfiguredOutcomeWindows(runtimeConfig = getRuntimeConfig()) {
	const rawValue = runtimeConfig.SIGNAL_OUTCOME_WINDOWS;
	if (rawValue === undefined || rawValue === null) {
		return [...DEFAULT_OUTCOME_WINDOWS];
	}
	if (String(rawValue).trim() === '') {
		warnInvalidWindowConfig('SIGNAL_OUTCOME_WINDOWS', rawValue);
		return [...DEFAULT_OUTCOME_WINDOWS];
	}

	const values = String(rawValue).split(',').map(value => value.trim());
	const isValid = values.length > 0
		&& values.every(value => SUPPORTED_OUTCOME_WINDOWS.includes(value))
		&& new Set(values).size === values.length;
	if (!isValid) {
		warnInvalidWindowConfig('SIGNAL_OUTCOME_WINDOWS', rawValue);
		return [...DEFAULT_OUTCOME_WINDOWS];
	}

	lastWindowsWarningValue = null;
	return values;
}

function getOutcomeWindowLabels(windows = getConfiguredOutcomeWindows(), runtimeConfig = getRuntimeConfig()) {
	const labels = defaultOutcomeWindowLabels(windows);
	const rawValue = runtimeConfig.SIGNAL_OUTCOME_WINDOW_LABELS;
	if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
		lastWindowLabelsWarningValue = null;
		return labels;
	}

	let parsed;
	try {
		parsed = JSON.parse(String(rawValue));
	} catch (error) {
		parsed = null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
		|| Object.entries(parsed).some(([window, label]) => !SUPPORTED_OUTCOME_WINDOWS.includes(window) || typeof label !== 'string' || !label.trim() || label.length > 80)) {
		warnInvalidWindowConfig('SIGNAL_OUTCOME_WINDOW_LABELS', rawValue);
		return labels;
	}

	lastWindowLabelsWarningValue = null;
	for (const window of windows) {
		if (typeof parsed[window] === 'string' && parsed[window].trim()) {
			labels[window] = parsed[window].trim();
		}
	}
	return labels;
}

function getSignalOutcomeRetentionDays() {
	const rawValue = process.env.SIGNAL_OUTCOME_RETENTION_DAYS;
	if (rawValue !== undefined && rawValue !== null) {
		const normalizedValue = String(rawValue).trim();
		const parsedValue = Number(normalizedValue);
		if (!/^\d+$/.test(normalizedValue)
			|| !Number.isSafeInteger(parsedValue)
			|| parsedValue < 1
			|| parsedValue > MAX_SIGNAL_OUTCOME_RETENTION_DAYS) {
			if (lastRetentionWarningValue !== rawValue) {
				console.warn('[SignalOutcomeService] Invalid SIGNAL_OUTCOME_RETENTION_DAYS configuration, using default');
				lastRetentionWarningValue = rawValue;
			}
			const runtimeDays = getRuntimeConfig?.().SIGNAL_OUTCOME_RETENTION_DAYS;
			if (typeof runtimeDays === 'number' && Number.isSafeInteger(runtimeDays) && runtimeDays >= 1 && runtimeDays <= MAX_SIGNAL_OUTCOME_RETENTION_DAYS) {
				return runtimeDays;
			}
			return DEFAULT_SIGNAL_OUTCOME_RETENTION_DAYS;
		}
		lastRetentionWarningValue = null;
	}

	const runtimeDays = getRuntimeConfig?.().SIGNAL_OUTCOME_RETENTION_DAYS;
	if (typeof runtimeDays === 'number' && Number.isSafeInteger(runtimeDays) && runtimeDays >= 1 && runtimeDays <= MAX_SIGNAL_OUTCOME_RETENTION_DAYS) {
		return runtimeDays;
	}

	return DEFAULT_SIGNAL_OUTCOME_RETENTION_DAYS;
}

function getTimestampMillis(value) {
	if (value && typeof value.toMillis === 'function') {
		const millis = value.toMillis();
		return Number.isFinite(millis) ? millis : null;
	}

	if (value && typeof value.toDate === 'function') {
		const millis = value.toDate().getTime();
		return Number.isFinite(millis) ? millis : null;
	}

	if (value instanceof Date) {
		const millis = value.getTime();
		return Number.isFinite(millis) ? millis : null;
	}

	if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
		const millis = new Date(value).getTime();
		return Number.isFinite(millis) ? millis : null;
	}

	return null;
}

function buildRetentionExpiryTimestamp(baseDate = new Date()) {
	const baseTime = baseDate instanceof Date ? baseDate.getTime() : Date.now();
	return admin.firestore.Timestamp.fromDate(
		new Date(baseTime + (getSignalOutcomeRetentionDays() * DAY_MS)),
	);
}

function isRetentionExpired(data) {
	if (data && data.retentionPolicy === 'archive') {
		return false;
	}

	const now = Date.now();
	const explicitExpiry = getTimestampMillis(data && data.expiresAt);
	if (explicitExpiry !== null && explicitExpiry <= now) {
		return true;
	}

	const receivedAtMs = getTimestampMillis(data && data.receivedAt);
	if (receivedAtMs !== null && receivedAtMs + (getSignalOutcomeRetentionDays() * DAY_MS) <= now) {
		return true;
	}

	return false;
}

function getLocalDateParts(date) {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone: SESSION_TIME_ZONE,
		calendar: 'gregory',
		weekday: 'short',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	}).formatToParts(date).reduce((result, part) => {
		if (part.type !== 'literal') result[part.type] = part.value;
		return result;
	}, {});

	return {
		year: Number(parts.year),
		month: Number(parts.month),
		day: Number(parts.day),
		weekday: parts.weekday,
		hour: Number(parts.hour),
		minute: Number(parts.minute),
	};
}

function localDateKey({ year, month, day }) {
	return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addLocalDays(dateKey, days) {
	const [year, month, day] = dateKey.split('-').map(Number);
	const date = new Date(Date.UTC(year, month - 1, day + days));
	return localDateKey({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() });
}

function getWeekday(dateKey) {
	const [year, month, day] = dateKey.split('-').map(Number);
	return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function getNthWeekday(year, month, weekday, occurrence) {
	const first = new Date(Date.UTC(year, month - 1, 1));
	const day = 1 + ((weekday - first.getUTCDay() + 7) % 7) + ((occurrence - 1) * 7);
	return localDateKey({ year, month, day });
}

function getLastWeekday(year, month, weekday) {
	const last = new Date(Date.UTC(year, month, 0));
	const day = last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7);
	return localDateKey({ year, month, day });
}

function getEasterSunday(year) {
	const a = year % 19;
	const b = Math.floor(year / 100);
	const c = year % 100;
	const d = Math.floor(b / 4);
	const e = b % 4;
	const f = Math.floor((b + 8) / 25);
	const g = Math.floor((b - f + 1) / 3);
	const h = (19 * a + b - d - g + 15) % 30;
	const i = Math.floor(c / 4);
	const k = c % 4;
	const l = (32 + 2 * e + 2 * i - h - k) % 7;
	const m = Math.floor((a + 11 * h + 22 * l) / 451);
	const month = Math.floor((h + l - 7 * m + 114) / 31);
	const day = ((h + l - 7 * m + 114) % 31) + 1;
	return localDateKey({ year, month, day });
}

function getObservedFixedHoliday(year, month, day) {
	const dateKey = localDateKey({ year, month, day });
	const weekday = getWeekday(dateKey);
	if (weekday === 6) return addLocalDays(dateKey, -1);
	if (weekday === 0) return addLocalDays(dateKey, 1);
	return dateKey;
}

function isUsMarketHoliday(dateKey) {
	const [year, month, day] = dateKey.split('-').map(Number);
	const fixed = new Set([
		getObservedFixedHoliday(year, 1, 1),
		getObservedFixedHoliday(year + 1, 1, 1),
		getObservedFixedHoliday(year, 6, 19),
		getObservedFixedHoliday(year, 7, 4),
		getObservedFixedHoliday(year, 12, 25),
	]);
	const movable = new Set([
		getNthWeekday(year, 1, 1, 3),
		getNthWeekday(year, 2, 1, 3),
		addLocalDays(getEasterSunday(year), -2),
		getLastWeekday(year, 5, 1),
		getNthWeekday(year, 9, 1, 1),
		getNthWeekday(year, 11, 4, 4),
	]);
	return fixed.has(dateKey) || movable.has(dateKey) || getWeekday(dateKey) === 0 || getWeekday(dateKey) === 6;
}

function isUsMarketHalfDay(dateKey) {
	const [year, month, day] = dateKey.split('-').map(Number);
	const thanksgiving = getNthWeekday(year, 11, 4, 4);
	const julyFourth = localDateKey({ year, month: 7, day: 4 });
	const julyFourthWeekday = getWeekday(julyFourth);
	const isJulyEarlyClose = (julyFourthWeekday === 6 || julyFourthWeekday === 0)
		? dateKey === localDateKey({ year, month: 7, day: 2 })
		: (julyFourthWeekday >= 2 && julyFourthWeekday <= 5 && dateKey === localDateKey({ year, month: 7, day: 3 }));
	return dateKey === addLocalDays(thanksgiving, 1)
		|| isJulyEarlyClose
		|| (dateKey === localDateKey({ year, month: 12, day: 24 }) && getWeekday(localDateKey({ year, month: 12, day: 25 })) >= 1 && getWeekday(localDateKey({ year, month: 12, day: 25 })) <= 5);
}

function localTimeToDate(dateKey, hour, minute) {
	const [year, month, day] = dateKey.split('-').map(Number);
	let utcMillis = Date.UTC(year, month - 1, day, hour, minute);
	for (let attempt = 0; attempt < 2; attempt++) {
		const local = getLocalDateParts(new Date(utcMillis));
		const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
		const wantedAsUtc = Date.UTC(year, month - 1, day, hour, minute);
		utcMillis += wantedAsUtc - localAsUtc;
	}
	return new Date(utcMillis);
}

function getSessionSchedule(dateKey) {
	if (isUsMarketHoliday(dateKey)) return null;
	const closeHour = isUsMarketHalfDay(dateKey) ? 13 : 16;
	return {
		openAt: localTimeToDate(dateKey, 9, 30),
		closeAt: localTimeToDate(dateKey, closeHour, 0),
	};
}

function getNextSessionOpen(dateKey) {
	for (let offset = 1; offset <= 14; offset++) {
		const candidate = addLocalDays(dateKey, offset);
		const schedule = getSessionSchedule(candidate);
		if (schedule) return schedule.openAt;
	}
	return null;
}

function getSessionContext({ exchange, assetClass, receivedAt = new Date() } = {}) {
	const observedDate = receivedAt instanceof Date ? receivedAt : new Date(receivedAt);
	const observedAt = Number.isNaN(observedDate.getTime()) ? new Date() : observedDate;
	const base = {
		observedAt: observedAt.toISOString(),
		decisionBarClosedAt: null,
		tradableAt: observedAt.toISOString(),
		anchorMode: 'raw_received_at',
		anchorVersion: SESSION_ANCHOR_VERSION,
		calendarId: null,
		calendarTimeZone: null,
		measurementCohort: 'raw_received_at',
	};

	if (String(assetClass || '').toLowerCase() === 'crypto' || String(exchange || '').toUpperCase() === 'BINANCE') {
		return { ...base, sessionContext: 'crypto_24_7' };
	}

	const normalizedExchange = equityMarketDataService.normalizeExchange(exchange)
		|| String(exchange || '').trim().toUpperCase().replace(/_DLY$/, '');
	if (!REGULAR_EQUITY_EXCHANGES.has(normalizedExchange)) {
		return { ...base, sessionContext: 'non_regular_market' };
	}

	const local = getLocalDateParts(observedAt);
	const dateKey = localDateKey(local);
	const nextSessionOpen = getNextSessionOpen(dateKey);
	const calendarFields = {
		calendarId: 'nyse',
		calendarTimeZone: SESSION_TIME_ZONE,
	};
	const schedule = getSessionSchedule(dateKey);
	if (!schedule) {
		return {
			...base,
			...calendarFields,
			sessionContext: 'market_holiday',
			tradableAt: nextSessionOpen ? nextSessionOpen.toISOString() : null,
			measurementCohort: 'raw_market_closed',
		};
	}

	const observedMillis = observedAt.getTime();
	if (observedMillis < schedule.openAt.getTime()) {
		return {
			...base,
			...calendarFields,
			sessionContext: 'pre_open',
			tradableAt: schedule.openAt.toISOString(),
			measurementCohort: 'raw_pre_open',
		};
	}
	if (observedMillis >= schedule.closeAt.getTime()) {
		return {
			...base,
			...calendarFields,
			sessionContext: 'after_hours',
			decisionBarClosedAt: schedule.closeAt.toISOString(),
			tradableAt: nextSessionOpen ? nextSessionOpen.toISOString() : null,
			measurementCohort: 'raw_received_at_after_hours',
		};
	}

	return {
		...base,
		...calendarFields,
		sessionContext: 'regular',
		tradableAt: observedAt.toISOString(),
		measurementCohort: 'raw_received_at',
	};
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

function getBinanceClient(requestOptions = {}) {
	const baseUrl = resolveBinanceBaseUrl();
	const clientOptions = {
		beautifyResponses: true,
	};
	if (baseUrl) {
		clientOptions.baseUrl = baseUrl;
	}
	if (!binanceClient || (requestOptions && Object.keys(requestOptions).length > 0)) {
		return new MainClient(clientOptions, requestOptions);
	}
	return binanceClient;
}

function resolveBinanceBaseUrl() {
	const configured = process.env.BINANCE_DATA_BASE_URL;
	if (typeof configured === 'string' && configured.trim() !== '') {
		const trimmed = configured.trim();
		if (/^https?:\/\//i.test(trimmed)) {
			return trimmed;
		}
		console.warn(
			`[SignalOutcomeService] Ignoring BINANCE_DATA_BASE_URL="${configured}" — must be an http(s) URL. Falling back to ${DEFAULT_BINANCE_DATA_BASE_URL}.`,
		);
	}
	return DEFAULT_BINANCE_DATA_BASE_URL;
}

const { resolveProviderMode } = require('../marketData/capabilityMatrix');

function isMcpOutcomePriceEnabled() {
	if (resolveProviderMode() === 'native') {
		return false;
	}
	return process.env.ENABLE_MCP_OUTCOME_PRICES === 'true';
}

function parseCoinAnalysisPrice(analysis) {
	if (!analysis || typeof analysis !== 'object') {
		return null;
	}
	const priceData = analysis.price_data && typeof analysis.price_data === 'object' ? analysis.price_data : null;
	const candidates = [];
	if (priceData) {
		candidates.push(priceData.current_price, priceData.close);
	}
	candidates.push(analysis.current_price, analysis.close, analysis.price);
	for (const candidate of candidates) {
		if (candidate === null || candidate === undefined) continue;
		const parsed = typeof candidate === 'number' ? candidate : parseFloat(candidate);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return null;
}

async function fetchEntryPriceFromMcp({ symbol, exchange, timeframe }) {
	if (!tradingViewMcpService || typeof tradingViewMcpService.callCoinAnalysis !== 'function') {
		return { price: null, reason: REASON_MCP_PRICE_FAILED };
	}
	if (typeof tradingViewMcpService.isBreakerOpen === 'function' && tradingViewMcpService.isBreakerOpen()) {
		return { price: null, reason: REASON_MCP_BREAKER_OPEN };
	}
	const safeTimeframe = typeof timeframe === 'string' && timeframe.trim() !== '' ? timeframe : '1D';
	const abortController = new AbortController();
	const timerId = setTimeout(() => abortController.abort(), MCP_ENTRY_PRICE_TIMEOUT_MS);
	try {
		const analysis = await tradingViewMcpService.callCoinAnalysis({
			symbol,
			exchange,
			timeframe: safeTimeframe,
			signal: abortController.signal,
		});
		const price = parseCoinAnalysisPrice(analysis);
		if (price === null) {
			return { price: null, reason: REASON_MCP_PRICE_FAILED };
		}
		return { price, reason: null };
	} catch (err) {
		const category = err && err.category === 'circuit_breaker_open' ? REASON_MCP_BREAKER_OPEN : REASON_MCP_PRICE_FAILED;
		console.warn(`[SignalOutcomeService] Failed to fetch entry price from TradingView MCP for ${exchange}:${symbol}: ${err.message}`);
		return { price: null, reason: category };
	} finally {
		clearTimeout(timerId);
	}
}

function isRegionBlockedError(err) {
	if (!err) {
		return false;
	}
	const message = typeof err.message === 'string' ? err.message : '';
	const code = err.code;
	if (code === 451) {
		return true;
	}
	if (typeof code === 'string' && code.trim() === '451') {
		return true;
	}
	const lower = message.toLowerCase();
	return REGION_BLOCK_MESSAGE_PATTERNS.some((pattern) => lower.includes(pattern));
}

const {
	queryOutcomesLeaderboard,
	clearLeaderboardCache,
	DEFAULT_LEADERBOARD_WINDOW,
} = require('./outcomesLeaderboard');
const {
	queryOutcomesCooccurrence,
	buildSummaryCooccurrenceSection,
	clearCooccurrenceCache,
	DEFAULT_COOCCURRENCE_WINDOW,
} = require('./outcomesCooccurrence');

function normalizeOutcomePromptProvenance(provenance) {
	if (!provenance || typeof provenance !== 'object') {
		return null;
	}
	const source = typeof provenance.source === 'string' && provenance.source.trim()
		? provenance.source.trim()
		: null;
	const name = typeof provenance.name === 'string' && provenance.name.trim()
		? provenance.name.trim()
		: null;
	if (!source) {
		return null;
	}
	return {
		...(name ? { name } : {}),
		source,
		...(typeof provenance.label === 'string' && provenance.label.trim() ? { label: provenance.label.trim() } : {}),
		...(Number.isInteger(provenance.version) ? { version: provenance.version } : {}),
		...(typeof provenance.schemaDriftDetected === 'boolean' ? { schemaDriftDetected: provenance.schemaDriftDetected } : {}),
	};
}

function isEnabled() {
	return process.env.ENABLE_SIGNAL_OUTCOME_TRACKING === 'true';
}

/**
 * Check whether the outcomes leaderboard feature is enabled via master tracking gate
 * and non-secret Remote Config override (`ENABLE_OUTCOMES_LEADERBOARD`).
 * @returns {boolean}
 */
function isLeaderboardEnabled() {
	if (!isEnabled()) {
		return false;
	}
	const runtimeConfig = getRuntimeConfig();
	return runtimeConfig?.ENABLE_OUTCOMES_LEADERBOARD !== false;
}

function getWorkerRole() {
	const configuredRole = String(process.env.SIGNAL_OUTCOME_WORKER_ROLE || 'web').trim().toLowerCase();
	return WORKER_ROLES.has(configuredRole) ? configuredRole : 'web';
}

async function persistWorkerHeartbeat() {
	if (getWorkerRole() === 'disabled') {
		return;
	}

	try {
		const firestore = AlertStorageService.getFirestore();
		if (!firestore) {
			return;
		}

		const status = getWorkerStatus();
		await awaitWithTimeout(firestore.collection(HEARTBEAT_COLLECTION_NAME).doc(HEARTBEAT_DOCUMENT_ID).set({
			worker: 'signal-outcome',
			role: status.role,
			enabled: status.enabled,
			running: status.running,
			shutdownRequested: status.shutdownRequested,
			intervalMs: status.intervalMs,
			batchLimit: status.batchLimit,
			maxDurationMs: status.maxDurationMs,
			isEvaluating: status.isEvaluating,
			lastRunAt: status.lastRunAt
				? admin.firestore.Timestamp.fromDate(status.lastRunAt)
				: null,
			lastRunDurationMs: status.lastRunDurationMs,
			lastRunScannedCount: status.lastRunScannedCount,
			lastRunEvaluatedCount: status.lastRunEvaluatedCount,
			lastRunPendingCount: status.lastRunPendingCount,
			lastRunErrorCount: status.lastRunErrorCount,
			updatedAt: admin.firestore.Timestamp.fromDate(new Date()),
		}, { merge: true }), HEARTBEAT_WRITE_TIMEOUT_MS, `Heartbeat write timed out after ${HEARTBEAT_WRITE_TIMEOUT_MS}ms`);
	} catch (error) {
		console.warn('[SignalOutcomeService] Failed to persist worker heartbeat:', error.message);
	}
}

function parsePositiveInteger(val, defaultVal) {
	if (val === undefined || val === null || val === '') {
		return defaultVal;
	}
	const parsed = typeof val === 'number' ? val : Number(String(val).trim());
	if (Number.isSafeInteger(parsed) && parsed > 0) {
		return parsed;
	}
	return defaultVal;
}

function parseTimerInterval(val, defaultVal) {
	const parsed = parsePositiveInteger(val, defaultVal);
	return parsed <= MAX_TIMER_DELAY_MS ? parsed : defaultVal;
}

function parseBoundedInteger(val, defaultVal, minVal, maxVal) {
	const parsed = parsePositiveInteger(val, defaultVal);
	if (parsed < minVal || parsed > maxVal) {
		return defaultVal;
	}
	return parsed;
}

function getLeaseMs() {
	return parseBoundedInteger(
		process.env.SIGNAL_OUTCOME_EVALUATION_LEASE_MS,
		DEFAULT_LEASE_MS,
		MIN_LEASE_MS,
		MAX_LEASE_MS,
	);
}

function getLeaseFirestore() {
	try {
		return AlertStorageService.getFirestore();
	} catch {
		return null;
	}
}

async function acquireSweepLease(nowMs, leaseMs) {
	// `render.yaml` declares two candidate evaluators: the web service
	// (SIGNAL_OUTCOME_WORKER_ROLE=web) and the dedicated worker
	// (SIGNAL_OUTCOME_WORKER_ROLE=worker). startWorker() only compares a
	// process's own role, so without a shared lock two enabled replicas both
	// sweep and re-price every pending signal, doubling Binance / Gemini /
	// Twelve Data quota spend. The lease makes the winner a function of live
	// lock ownership instead of a per-service dashboard flag.
	const firestore = getLeaseFirestore();
	if (!firestore || typeof firestore.runTransaction !== 'function') {
		return true;
	}

	const durationMs = parseBoundedInteger(leaseMs, DEFAULT_LEASE_MS, MIN_LEASE_MS, MAX_LEASE_MS);

	try {
		const acquired = await awaitWithTimeout(
			firestore.runTransaction(async (tx) => {
				const docRef = firestore.collection(LOCK_COLLECTION_NAME).doc(LOCK_DOCUMENT_ID);
				const doc = await tx.get(docRef);
				const data = doc.exists ? (doc.data() || {}) : {};
				const lockedUntilMs = data.lockedUntil ? new Date(data.lockedUntil).getTime() : 0;
				const lockedBy = data.lockedBy || null;

				if (lockedUntilMs > nowMs && lockedBy && lockedBy !== LEASE_WORKER_ID) {
					return false;
				}

				tx.set(docRef, {
					lockedUntil: new Date(nowMs + durationMs).toISOString(),
					lockedBy: LEASE_WORKER_ID,
					updatedAt: new Date(nowMs).toISOString(),
				}, { merge: true });
				return true;
			}),
			LEASE_WRITE_TIMEOUT_MS,
			`Signal outcome lease acquire timed out after ${LEASE_WRITE_TIMEOUT_MS}ms`,
		);
		return Boolean(acquired);
	} catch (error) {
		console.warn('[SignalOutcomeService] Lease acquire failed:', error.message);
		// Fail open: a lease write blip must never disable outcome evaluation.
		return true;
	}
}

async function renewSweepLease(nowMs, leaseMs) {
	// Renewal answers two different questions, and they must not collapse into one
	// boolean: LOST means this process provably does not own the sweep and must stop
	// acting, while UNDETERMINED means the lease could not be checked at all, which
	// stays fail-open so a Firestore blip cannot disable outcome evaluation.
	const firestore = getLeaseFirestore();
	if (!firestore || typeof firestore.runTransaction !== 'function') {
		return LEASE_RENEWAL.UNDETERMINED;
	}

	const durationMs = parseBoundedInteger(leaseMs, DEFAULT_LEASE_MS, MIN_LEASE_MS, MAX_LEASE_MS);

	try {
		const renewal = await awaitWithTimeout(
			firestore.runTransaction(async (tx) => {
				const docRef = firestore.collection(LOCK_COLLECTION_NAME).doc(LOCK_DOCUMENT_ID);
				const doc = await tx.get(docRef);
				if (!doc.exists) return LEASE_RENEWAL.LOST;
				const data = doc.data() || {};
				if (data.lockedBy && data.lockedBy !== LEASE_WORKER_ID) {
					return LEASE_RENEWAL.LOST;
				}
				tx.set(docRef, {
					lockedUntil: new Date(nowMs + durationMs).toISOString(),
					updatedAt: new Date(nowMs).toISOString(),
				}, { merge: true });
				return LEASE_RENEWAL.ACQUIRED;
			}),
			LEASE_WRITE_TIMEOUT_MS,
			`Signal outcome lease renew timed out after ${LEASE_WRITE_TIMEOUT_MS}ms`,
		);
		return renewal;
	} catch (error) {
		console.warn('[SignalOutcomeService] Lease renew failed:', error.message);
		return LEASE_RENEWAL.UNDETERMINED;
	}
}

async function releaseSweepLease(completedAtMs) {
	const firestore = getLeaseFirestore();
	if (!firestore || typeof firestore.runTransaction !== 'function') {
		return;
	}

	try {
		await awaitWithTimeout(
			firestore.runTransaction(async (tx) => {
				const docRef = firestore.collection(LOCK_COLLECTION_NAME).doc(LOCK_DOCUMENT_ID);
				const doc = await tx.get(docRef);
				if (!doc.exists) return;
				const data = doc.data() || {};
				// Never clear a lease a different replica has taken over.
				if (data.lockedBy && data.lockedBy !== LEASE_WORKER_ID) {
					return;
				}
				tx.set(docRef, {
					lockedUntil: null,
					lockedBy: null,
					lastCompletedAt: new Date(completedAtMs).toISOString(),
					updatedAt: new Date().toISOString(),
				}, { merge: true });
			}),
			LEASE_WRITE_TIMEOUT_MS,
			`Signal outcome lease release timed out after ${LEASE_WRITE_TIMEOUT_MS}ms`,
		);
	} catch (error) {
		console.warn('[SignalOutcomeService] Lease release failed:', error.message);
	}
}

function getConfiguredInterval(defaultVal) {
	const intervalMs = parseTimerInterval(
		process.env.SIGNAL_OUTCOME_EVALUATION_INTERVAL_MS || process.env.SIGNAL_OUTCOME_EVALUATION_CADENCE_MS,
		defaultVal,
	);
	return intervalMs <= MAX_CONFIGURED_INTERVAL_MS ? intervalMs : defaultVal;
}

function normalizeSide(side) {
	if (!side || typeof side !== 'string') {
		return 'BUY';
	}
	const upper = side.trim().toUpperCase();
	if (['SELL', 'VENTA', 'BEARISH', 'SHORT', 'BAJISTA'].includes(upper)) {
		return 'SELL';
	}
	return 'BUY';
}

function normalizeSymbolAndExchange(rawSymbol, rawExchange) {
	if (!rawSymbol || typeof rawSymbol !== 'string' || rawSymbol.trim().toUpperCase() === 'UNKNOWN') {
		return { symbol: 'UNKNOWN', exchange: 'UNKNOWN' };
	}
	const parts = rawSymbol.trim().toUpperCase().split(':');
	if (parts.length === 2) {
		const symbol = parts[1].replace(/\s*\([A-Za-z0-9]+\)$/, '');
		return { exchange: parts[0], symbol };
	}
	const exchange = rawExchange ? String(rawExchange).trim().toUpperCase() : 'BINANCE';
	const symbol = parts[0].replace(/\s*\([A-Za-z0-9]+\)$/, '');
	return { exchange, symbol };
}

function normalizeAssetClass(rawAssetClass) {
	const assetClass = String(rawAssetClass || '').trim().toLowerCase();
	return ['crypto', 'stock', 'forex', 'index'].includes(assetClass) ? assetClass : null;
}

const DEFAULT_MAX_RETRY_ATTEMPTS = 3;
const DEFAULT_MAX_RETRY_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function determineEligibility(normSymbolInfo, assetClass, entryPrice, equityProviderName = null, entryPriceReason = null, resolvedEntryPriceSource = null) {
	const isClassifiedBareStock = normSymbolInfo.exchange === 'UNKNOWN' && assetClass === 'stock';
	if (normSymbolInfo.symbol === 'UNKNOWN' || (normSymbolInfo.exchange === 'UNKNOWN' && !isClassifiedBareStock)) {
		return {
			state: 'unparseable_symbol',
			reason: 'Symbol or exchange unparseable or unknown',
		};
	}
	if (resolvedEntryPriceSource === ENTRY_PRICE_SOURCE_MCP && entryPrice !== null && entryPrice !== undefined) {
		return {
			state: 'supported_provider',
			reason: 'TradingView MCP market data supported',
		};
	}
	if (normSymbolInfo.exchange !== 'BINANCE'
		&& !isClassifiedBareStock
		&& !equityMarketDataService.isSupportedExchange(normSymbolInfo.exchange)) {
		return {
			state: 'unsupported_exchange',
			reason: `Exchange ${normSymbolInfo.exchange} not supported by Binance market-data evaluator`,
		};
	}
	if (normSymbolInfo.exchange !== 'BINANCE' && !equityProviderName) {
		return {
			state: equityMarketDataService.REASONS.NOT_CONFIGURED,
			reason: 'Twelve Data equity market-data provider is not configured',
		};
	}
	if (entryPrice === null || entryPrice === undefined) {
		const isTransient = equityMarketDataService.isTransientReason(entryPriceReason)
			|| entryPriceReason === 'historical_entry_price_unavailable'
			|| entryPriceReason === REASON_BINANCE_UNAVAILABLE
			|| entryPriceReason === REASON_BINANCE_REGION_BLOCKED
			|| entryPriceReason === REASON_GEMINI_UNAVAILABLE
			|| entryPriceReason === 'twelve_data_unavailable'
			|| entryPriceReason === 'twelve_data_rate_limited'
			|| entryPriceReason === 'twelve_data_timeout'
			|| entryPriceReason === REASON_MCP_PRICE_FAILED
			|| entryPriceReason === REASON_MCP_BREAKER_OPEN;
		if (isTransient) {
			return {
				state: 'pending_entry_price',
				reason: entryPriceReason || 'Entry price temporarily unavailable; will resolve on sweep',
			};
		}
		return {
			state: equityProviderName ? 'equity_provider_unavailable' : 'missing_entry_price',
			reason: entryPriceReason || (equityProviderName
				? `${equityProviderName} entry price unavailable for symbol`
				: 'Entry price unavailable for symbol'),
		};
	}
	return {
		state: 'supported_provider',
		reason: equityProviderName ? `${equityProviderName} market data supported` : 'Binance market data supported',
	};
}

const WINDOW_CONFIGS = {
	'1m': { durationMs: 1 * 60 * 1000, interval: '1m', intervalMs: 60 * 1000 },
	'5m': { durationMs: 5 * 60 * 1000, interval: '5m', intervalMs: 5 * 60 * 1000 },
	'15m': { durationMs: 15 * 60 * 1000, interval: '15m', intervalMs: 15 * 60 * 1000 },
	'30m': { durationMs: 30 * 60 * 1000, interval: '30m', intervalMs: 30 * 60 * 1000 },
	'1h': { durationMs: 1 * 60 * 60 * 1000, interval: '5m', intervalMs: 5 * 60 * 1000 },
	'4h': { durationMs: 4 * 60 * 60 * 1000, interval: '15m', intervalMs: 15 * 60 * 1000 },
	'1D': { durationMs: 24 * 60 * 60 * 1000, interval: '1h', intervalMs: 60 * 60 * 1000 },
	'1W': { durationMs: 7 * 24 * 60 * 60 * 1000, interval: '4h', intervalMs: 4 * 60 * 60 * 1000 },
	'1M': { durationMs: 30 * DAY_MS, interval: '1D', intervalMs: DAY_MS },
};

function evaluateTraderPlan(sortedKlines, intent) {
	if (!Array.isArray(sortedKlines) || sortedKlines.length === 0) {
		return null;
	}
	let exitPrice = parseFloat(sortedKlines[sortedKlines.length - 1][4]);
	let firstHit = null;
	let firstHitTime = null;
	for (const kline of sortedKlines) {
		const timestamp = Number(kline[0]);
		const high = parseFloat(kline[2]);
		const low = parseFloat(kline[3]);
		const stopHit = intent.side === 'BUY' ? low <= intent.invalidation : high >= intent.invalidation;
		const targetHit = intent.side === 'BUY' ? high >= intent.target : low <= intent.target;
		if (stopHit || targetHit) {
			firstHit = stopHit ? 'stop' : 'target';
			exitPrice = stopHit ? intent.invalidation : intent.target;
			firstHitTime = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
			break;
		}
	}
	const realizedGain = intent.side === 'BUY' ? exitPrice - intent.entry : intent.entry - exitPrice;
	const initialRisk = Math.abs(intent.entry - intent.invalidation);
	return {
		price: exitPrice,
		return: parseFloat(((realizedGain / intent.entry) * 100).toFixed(4)),
		firstHit,
		targetHit: firstHit === 'target',
		stopHit: firstHit === 'stop',
		firstHitTime,
		rMultiple: parseFloat((realizedGain / initialRisk).toFixed(4)),
	};
}

function normalizeConfidenceScore(val) {
	if (typeof val !== 'number' || !Number.isFinite(val)) return null;
	if (val >= 0 && val <= 1) return val;
	if (val >= -1 && val < 0) return Math.abs(val);
	return null;
}

/**
 * Persist signal metadata to Firestore.
 */
async function recordSignalInternal({
	idempotencyKey,
	requestId,
	receivedAt,
	source,
	symbol,
	exchange,
	timeframe,
	setupType,
	setup_type,
	score,
	confidenceScore,
	side,
	price,
	priceSource,
	stop,
	target,
	barriers,
	invalidationLevel,
	invalidation_level,
	targetLevel,
	target_level,
	riskRewardRatio,
	risk_reward_ratio,
	sources,
	tokenUsage,
	processingTimeMs,
	assetClass,
	session,
	traderIntent,
	promptProvenance,
} = {}) {
	if (!isEnabled()) {
		return null;
	}

	const firestore = AlertStorageService.getFirestore();
	if (!firestore) {
		return null;
	}

	try {
		const normSymbolInfo = normalizeSymbolAndExchange(symbol, exchange);
		const normAssetClass = normalizeAssetClass(assetClass);
		const normSide = normalizeSide(side);
		const suppliedTime = receivedAt == null ? NaN : new Date(receivedAt).getTime();
		const now = Number.isFinite(suppliedTime) ? new Date(suppliedTime) : new Date();
		const sessionContext = getSessionContext({
			exchange: normSymbolInfo.exchange,
			assetClass: normAssetClass,
			timeframe,
			receivedAt: now,
		});
		const equityProviderName = equityMarketDataService.getProviderName(normSymbolInfo.exchange, normAssetClass);
		const entryPriceSourceChains = getEntryPriceSourceChains();
		const entryPriceSourceChain = normSymbolInfo.exchange === 'BINANCE' || normAssetClass === 'crypto'
			? entryPriceSourceChains.crypto
			: entryPriceSourceChains.equity;

		let entryPrice = typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : null;
		let entryPriceSource = entryPrice !== null
			? (priceSource || (normSymbolInfo.exchange === 'BINANCE' ? 'tradingview-mcp' : (equityProviderName || 'direct')))
			: null;
		let entryPriceReason = null;
		let suppliedEntryPrice = null;
		let suppliedEntryPriceSource = null;
		let entryPriceProvidersToTry = entryPriceSourceChain;
		if (entryPrice !== null && entryPriceSourceChains.configured) {
			const incomingProvider = {
				'tradingview-mcp': 'mcp',
				'gemini-grounding': 'gemini',
				'twelve-data': 'twelve-data',
				binance: 'binance',
			}[entryPriceSource] || entryPriceSource;
			const incomingProviderIndex = entryPriceSourceChain.indexOf(incomingProvider);
			if (incomingProviderIndex === -1) {
				entryPrice = null;
				entryPriceSource = null;
			} else if (incomingProviderIndex > 0) {
				suppliedEntryPrice = entryPrice;
				suppliedEntryPriceSource = entryPriceSource;
				entryPrice = null;
				entryPriceSource = null;
				entryPriceProvidersToTry = entryPriceSourceChain.slice(0, incomingProviderIndex);
			} else {
				entryPriceProvidersToTry = [];
			}
		}

		// A persisted delivery anchor must not be paired with a current quote.
		if (Number.isFinite(suppliedTime)) {
			entryPriceProvidersToTry = [];
			if (entryPrice === null) entryPriceReason = 'historical_entry_price_unavailable';
		}

		for (const provider of entryPriceProvidersToTry) {
			if (entryPrice !== null) break;
			if (provider === 'mcp') continue;

			if (provider === 'binance' && normSymbolInfo.exchange === 'BINANCE') {
				let abortController = null;
				let timerId = null;
				try {
					abortController = new AbortController();
					const requestOptions = {
						timeout: 5000,
						signal: abortController.signal,
					};
					const client = getBinanceClient(requestOptions);
					const timeoutPromise = new Promise((_, reject) => {
						timerId = setTimeout(() => {
							abortController.abort();
							reject(new Error('Binance getAvgPrice timeout (5000ms)'));
						}, 5000);
					});
					const avgPriceResult = await Promise.race([client.getAvgPrice({ symbol: normSymbolInfo.symbol }), timeoutPromise]);
					if (avgPriceResult && avgPriceResult.price) {
						const parsedAvg = parseFloat(avgPriceResult.price);
						if (Number.isFinite(parsedAvg) && parsedAvg > 0) {
							entryPrice = parsedAvg;
							entryPriceSource = 'binance';
						}
					}
				} catch (err) {
					const isRegionBlocked = isRegionBlockedError(err);
					const isInvalidSymbol = err.message
						&& (err.message.includes('400')
							|| err.message.includes('UNKNOWN_SYMBOL')
							|| err.message.includes('Invalid symbol'));
					if (isRegionBlocked) {
						entryPriceReason = REASON_BINANCE_REGION_BLOCKED;
					} else if (isInvalidSymbol) {
						entryPriceReason = 'binance_invalid_symbol';
					} else {
						entryPriceReason = REASON_BINANCE_UNAVAILABLE;
					}
					console.warn('[SignalOutcomeService] Failed to fetch entry price from Binance:', err.message);
					if (isInvalidSymbol) break;
				} finally {
					if (timerId) clearTimeout(timerId);
				}
				continue;
			}

			if (provider === 'gemini' && normSymbolInfo.exchange === 'BINANCE'
				&& geminiPriceService.isGeminiGroundingEnabled({ requireGroundingFlag: true })) {
				try {
					const geminiResult = await geminiPriceService.fetchGeminiPrice(normSymbolInfo.symbol, {
						timeoutMs: 5000,
						tokenUsage,
						requireGroundingFlag: true,
					});
					if (geminiResult && typeof geminiResult.price === 'number' && Number.isFinite(geminiResult.price) && geminiResult.price > 0) {
						entryPrice = geminiResult.price;
						entryPriceSource = 'gemini-grounding';
						entryPriceReason = null;
					}
					if (entryPrice === null && !entryPriceReason) entryPriceReason = REASON_GEMINI_UNAVAILABLE;
				} catch (geminiErr) {
					if (!entryPriceReason) entryPriceReason = geminiErr.reason || REASON_GEMINI_UNAVAILABLE;
					console.warn('[SignalOutcomeService] Failed to fetch entry price from Gemini:', geminiErr.message);
				}
				continue;
			}

			if (provider === 'twelve-data' && normSymbolInfo.exchange !== 'BINANCE' && equityProviderName) {
				try {
					entryPrice = await equityMarketDataService.getEntryPrice({
						symbol: normSymbolInfo.symbol,
						exchange: normSymbolInfo.exchange === 'UNKNOWN' ? undefined : normSymbolInfo.exchange,
					});
					if (entryPrice !== null) entryPriceSource = equityProviderName;
				} catch (err) {
					entryPriceReason = err.reason || equityMarketDataService.REASONS.UNAVAILABLE;
					console.warn('[SignalOutcomeService] Failed to fetch equity entry price:', entryPriceReason);
				}
			}
		}
		if (entryPrice === null && suppliedEntryPrice !== null) {
			entryPrice = suppliedEntryPrice;
			entryPriceSource = suppliedEntryPriceSource;
			entryPriceReason = null;
		}

		if (entryPrice === null && entryPriceReason !== 'binance_invalid_symbol' && isMcpOutcomePriceEnabled()) {
			const mcpResult = await fetchEntryPriceFromMcp({
				symbol: normSymbolInfo.symbol,
				exchange: normSymbolInfo.exchange,
				timeframe,
			});
			if (mcpResult.price !== null) {
				entryPrice = mcpResult.price;
				entryPriceSource = ENTRY_PRICE_SOURCE_MCP;
				entryPriceReason = null;
			} else if (entryPriceReason === null || entryPriceReason === equityMarketDataService.REASONS.UNAVAILABLE) {
				entryPriceReason = mcpResult.reason || REASON_MCP_PRICE_FAILED;
			}
		}

		const eligibility = determineEligibility(normSymbolInfo, normAssetClass, entryPrice, equityProviderName, entryPriceReason, entryPriceSource);
		const isEligible = eligibility.state === 'supported_provider' || eligibility.state === 'pending_entry_price';
		const normalizedConfidenceScore = normalizeConfidenceScore(confidenceScore);
		const isScannerSource = CALIBRATION_SCANNER_SOURCES.includes(source);
		const confidenceScoreFromLegacyScore = isScannerSource ? null : normalizeConfidenceScore(score);

		const runtimeConfig = getRuntimeConfig();
		const outcomeWindows = getConfiguredOutcomeWindows(runtimeConfig);
		const outcomeWindowLabels = getOutcomeWindowLabels(outcomeWindows, runtimeConfig);
		const outcomes = {};
		for (const winKey of outcomeWindows) {
			const config = WINDOW_CONFIGS[winKey];
			outcomes[winKey] = {
				status: isEligible ? 'pending' : 'unavailable',
				reason: isEligible ? null : eligibility.state,
				targetTime: new Date(now.getTime() + config.durationMs).toISOString(),
				anchorMode: sessionContext.anchorMode,
				anchorVersion: sessionContext.anchorVersion,
				measurementCohort: sessionContext.measurementCohort,
				price: null,
				return: null,
				maxFavorableExcursion: null,
				maxAdverseExcursion: null,
			};
		}

		const rawSetupType = setupType !== undefined ? setupType : setup_type;
		const cleanTraderIntent = traderIntent === undefined ? undefined : validateTraderIntent(traderIntent);
		const cleanSetupType = typeof rawSetupType === 'string' && rawSetupType.trim()
			? rawSetupType.trim().toLowerCase()
			: null;

		const rawInvalidation = invalidationLevel !== undefined
			? invalidationLevel
			: (invalidation_level !== undefined ? invalidation_level : stop);
		const cleanInvalidation = typeof rawInvalidation === 'number' && Number.isFinite(rawInvalidation) && rawInvalidation > 0
			? rawInvalidation
			: (typeof rawInvalidation === 'string' && rawInvalidation.trim() && Number.isFinite(Number(rawInvalidation)) && Number(rawInvalidation) > 0
				? Number(rawInvalidation)
				: null);

		const rawTarget = targetLevel !== undefined
			? targetLevel
			: (target_level !== undefined ? target_level : target);
		const cleanTarget = typeof rawTarget === 'number' && Number.isFinite(rawTarget) && rawTarget > 0
			? rawTarget
			: (typeof rawTarget === 'string' && rawTarget.trim() && Number.isFinite(Number(rawTarget)) && Number(rawTarget) > 0
				? Number(rawTarget)
				: null);

		const rawRrr = riskRewardRatio !== undefined ? riskRewardRatio : risk_reward_ratio;
		let cleanRrr = null;
		if (typeof rawRrr === 'number' && Number.isFinite(rawRrr) && rawRrr > 0) {
			cleanRrr = rawRrr;
		} else if (typeof rawRrr === 'string' && rawRrr.trim()) {
			const cleaned = rawRrr.replace(/:1$/, '').trim();
			const num = Number(cleaned);
			if (Number.isFinite(num) && num > 0) {
				cleanRrr = num;
			}
		}

		let cleanBarriers = null;
		if (barriers && typeof barriers === 'object' && typeof barriers.source === 'string' && barriers.source.trim()) {
			cleanBarriers = { source: barriers.source.trim() };
			if (typeof barriers.stop === 'number' && Number.isFinite(barriers.stop)) {
				cleanBarriers.stop = barriers.stop;
			}
			if (typeof barriers.target === 'number' && Number.isFinite(barriers.target)) {
				cleanBarriers.target = barriers.target;
			}
			if (typeof barriers.side === 'string' && barriers.side.trim()) {
				cleanBarriers.side = barriers.side.trim();
			}
			if (typeof barriers.stopPct === 'number' && Number.isFinite(barriers.stopPct)) {
				cleanBarriers.stopPct = barriers.stopPct;
			}
			if (typeof barriers.rewardMultiplier === 'number' && Number.isFinite(barriers.rewardMultiplier)) {
				cleanBarriers.rewardMultiplier = barriers.rewardMultiplier;
			}
			if (typeof barriers.timeHorizon === 'string' && barriers.timeHorizon.trim()) {
				cleanBarriers.timeHorizon = barriers.timeHorizon.trim();
			}
		}

		const document = {
			receivedAt: admin.firestore.Timestamp.fromDate(now),
			...(Number.isFinite(suppliedTime) ? { requiresHistoricalEntryPrice: true } : {}),
			observedAt: admin.firestore.Timestamp.fromDate(now),
			decisionBarClosedAt: sessionContext.decisionBarClosedAt
				? admin.firestore.Timestamp.fromDate(new Date(sessionContext.decisionBarClosedAt))
				: null,
			tradableAt: sessionContext.tradableAt
				? admin.firestore.Timestamp.fromDate(new Date(sessionContext.tradableAt))
				: null,
			anchorMode: sessionContext.anchorMode,
			anchorVersion: sessionContext.anchorVersion,
			calendarId: sessionContext.calendarId,
			calendarTimeZone: sessionContext.calendarTimeZone,
			sessionContext: sessionContext.sessionContext,
			session: typeof session === 'string' && session.trim()
				? session.trim()
				: (normSymbolInfo.exchange && require('./EquitySessionService').isEquityExchange(normSymbolInfo.exchange)
					? require('./EquitySessionService').classifySession({ exchange: normSymbolInfo.exchange, symbol: normSymbolInfo.symbol, timestamp: now })
					: '24/7'),
			measurementCohort: sessionContext.measurementCohort,
			expiresAt: buildRetentionExpiryTimestamp(now),
			requestId: typeof requestId === 'string' ? requestId : 'unknown',
			source: typeof source === 'string' ? source : 'unknown',
			symbol: normSymbolInfo.symbol,
			exchange: normSymbolInfo.exchange,
			assetClass: normAssetClass || null,
			timeframe: timeframe ? String(timeframe).toLowerCase() : null,
			setupType: cleanSetupType,
			score: typeof score === 'number' && Number.isFinite(score) ? score : null,
			confidenceScore: normalizedConfidenceScore ?? confidenceScoreFromLegacyScore,
			...(isScannerSource && normalizedConfidenceScore !== null
				? { confidenceScoreOrigin: 'explicit' }
				: {}),
			side: normSide,
			price: entryPrice,
			observedPrice: entryPrice,
			tradablePrice: sessionContext.sessionContext === 'crypto_24_7' || sessionContext.sessionContext === 'regular'
				? entryPrice
				: null,
			entryPriceSource: entryPriceSource || null,
			stop: cleanInvalidation,
			target: cleanTarget,
			invalidationLevel: cleanInvalidation,
			targetLevel: cleanTarget,
			riskRewardRatio: cleanRrr,
			barriers: cleanBarriers,
			sources: Array.isArray(sources) ? sources : [],
			tokenUsage: tokenUsage || null,
			processingTimeMs: typeof processingTimeMs === 'number' && Number.isFinite(processingTimeMs) ? processingTimeMs : null,
			...(cleanTraderIntent ? { traderIntent: cleanTraderIntent } : {}),
			...(() => {
				const cleanProvenance = normalizeOutcomePromptProvenance(promptProvenance);
				return cleanProvenance ? { promptProvenance: cleanProvenance } : {};
			})(),
			marketDataProvider: normSymbolInfo.exchange === 'BINANCE' ? 'binance' : (equityProviderName || null),
			outcomeWindows,
			outcomeWindowLabels,
			eligibilityState: eligibility.state,
			eligibilityReason: eligibility.reason || null,
			outcomeEvaluated: !isEligible,
			outcomes,
			deployment: getDeploymentIdentity(),
		};

		let docRef;
		if (idempotencyKey) {
			const id = createHash('sha256').update(idempotencyKey).digest('hex');
			docRef = firestore.collection(COLLECTION_NAME).doc(id);
			const write = await fireAndForget('signalOutcomes', async () => {
				try {
					return await docRef.create(document);
				} catch (error) {
					if (error.code !== 6) throw error;
					// Already recorded: never overwrite a concurrently evaluated outcome.
					return null;
				}
			});
			if (!write.ok) throw write.error;
		} else {
			const write = await fireAndForget('signalOutcomes', () => firestore.collection(COLLECTION_NAME).add(document));
			if (!write.ok) throw write.error;
			docRef = write.value;
		}
		console.debug(`[SignalOutcomeService] Signal outcome recorded with ID: ${docRef.id}`);
		return docRef.id;
	} catch (error) {
		console.warn('[SignalOutcomeService] Failed to record signal outcome:', error.message);
		return null;
	}
}

function recordSignal(params) {
	return trackBackgroundTask(
		recordSignalInternal(params).then((id) => {
			if (id) {
				clearLeaderboardCache();
				clearCooccurrenceCache();
			}
			return id;
		}),
	);
}

/**
 * Scan for pending signals and evaluate outcomes that have passed their target time.
 * Accepts optional options to control batch limit and duration budget.
 */
async function evaluatePendingOutcomesInternal(options = {}) {
	if (!isEnabled()) {
		return { scannedCount: 0, evaluatedCount: 0, skipped: true, reason: 'disabled' };
	}

	if (isEvaluating) {
		return { scannedCount: 0, evaluatedCount: 0, skipped: true, reason: 'already_evaluating' };
	}

	isEvaluating = true;
	const startTime = Date.now();
	let scannedCount = 0;
	let evaluatedCount = 0;
	let pendingCount = 0;
	let errorCount = 0;
	let regionBlockedCount = 0;
	let leaseRenewHandle = null;
	let leaseRenewPromise = Promise.resolve();
	let leaseAcquired = false;
	let leaseLost = false;

	try {
		const firestore = AlertStorageService.getFirestore();
		if (!firestore) {
			return { scannedCount: 0, evaluatedCount: 0, skipped: true, reason: 'no_firestore' };
		}

		const effectiveLimit = parsePositiveInteger(
			options.limit !== undefined ? options.limit : getRuntimeConfig().SIGNAL_OUTCOME_EVALUATION_BATCH_LIMIT,
			50,
		);

		const effectiveMaxDurationMs = parseTimerInterval(
			options.maxDurationMs !== undefined ? options.maxDurationMs : getRuntimeConfig().SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS,
			30000,
		);

		const maxRetryAttempts = parsePositiveInteger(
			options.maxRetryAttempts !== undefined ? options.maxRetryAttempts : getRuntimeConfig().SIGNAL_OUTCOME_MAX_RETRY_ATTEMPTS,
			DEFAULT_MAX_RETRY_ATTEMPTS,
		);

		const maxRetryAgeMs = parsePositiveInteger(
			options.maxRetryAgeMs !== undefined ? options.maxRetryAgeMs : getRuntimeConfig().SIGNAL_OUTCOME_MAX_RETRY_AGE_MS,
			DEFAULT_MAX_RETRY_AGE_MS,
		);

		const leaseMs = options.leaseMs !== undefined && options.leaseMs !== null
			? parseBoundedInteger(options.leaseMs, DEFAULT_LEASE_MS, MIN_LEASE_MS, MAX_LEASE_MS)
			: getLeaseMs();
		leaseAcquired = await acquireSweepLease(startTime, leaseMs);
		if (!leaseAcquired) {
			leaseHeldSkipCount++;
			lastRunLeaseHeld = true;
			return { scannedCount: 0, evaluatedCount: 0, skipped: true, reason: 'lease-held' };
		}
		lastRunLeaseHeld = false;

		const renewIntervalMs = options.leaseRenewIntervalMs !== undefined && options.leaseRenewIntervalMs !== null
			? parsePositiveInteger(options.leaseRenewIntervalMs, MIN_LEASE_RENEW_INTERVAL_MS)
			: Math.max(MIN_LEASE_RENEW_INTERVAL_MS, Math.floor(leaseMs / 2));
		// The renewal verdict is the only proof this process still owns the sweep,
		// so it is recorded instead of discarded. Renewals are serialized on one
		// chain, and `finally` awaits it, so ownership is never classified while a
		// renewal is still in flight.
		leaseRenewHandle = createManagedInterval('signal-outcome-lease-renewal', () => {
			leaseRenewPromise = leaseRenewPromise
				.then(() => renewSweepLease(Date.now(), leaseMs))
				.then((renewal) => {
					if (renewal !== LEASE_RENEWAL.LOST) {
						return;
					}
					leaseLost = true;
					console.warn('[SignalOutcomeService] Lost signal outcome sweep lease ownership mid-sweep. Halting sweep so only one replica prices signals.');
				})
				.catch((error) => {
					console.warn('[SignalOutcomeService] Lease renewal sweep failed:', error.message);
				});
			return leaseRenewPromise;
		}, renewIntervalMs);
		if (leaseRenewHandle && typeof leaseRenewHandle.unref === 'function') {
			leaseRenewHandle.unref();
		}

		let query = firestore.collection(COLLECTION_NAME).where('outcomeEvaluated', '==', false);
		if (lastEvaluatedDoc) {
			query = query.startAfter(lastEvaluatedDoc);
		}
		if (effectiveLimit && typeof effectiveLimit === 'number' && effectiveLimit > 0) {
			query = query.limit(effectiveLimit);
		}

		let snapshot = await query.get();

		if (snapshot.empty && lastEvaluatedDoc) {
			lastEvaluatedDoc = null;
			query = firestore.collection(COLLECTION_NAME).where('outcomeEvaluated', '==', false);
			if (effectiveLimit && typeof effectiveLimit === 'number' && effectiveLimit > 0) {
				query = query.limit(effectiveLimit);
			}
			snapshot = await query.get();
		}

		if (snapshot.empty) {
			return { scannedCount: 0, evaluatedCount: 0 };
		}

		const now = Date.now();
		let sweepDeadlineExceeded = false;

		for (const doc of snapshot.docs) {
			if (leaseLost) {
				break;
			}
			if (Date.now() - startTime >= effectiveMaxDurationMs || sweepDeadlineExceeded) {
				console.warn(`[SignalOutcomeService] Outcome evaluation sweep max duration budget (${effectiveMaxDurationMs}ms) exceeded. Halting sweep.`);
				break;
			}

			scannedCount++;
			const data = doc.data() || {};
			if (isRetentionExpired(data)) {
				lastEvaluatedDoc = doc;
				continue;
			}
			let entryPrice = data.price;
			const side = data.side;
			const receivedAtMs = data.receivedAt ? (typeof data.receivedAt.toDate === 'function' ? data.receivedAt.toDate().getTime() : new Date(data.receivedAt).getTime()) : Date.now();
			const equityProviderName = data.exchange === 'BINANCE'
				? null
				: equityMarketDataService.getProviderName(data.exchange, data.assetClass);

			let docUpdated = false;
			let allResolved = true;

			if (!entryPrice || typeof entryPrice !== 'number') {
				// Check structural eligibility first
				if (data.exchange !== 'BINANCE' && !equityProviderName) {
					const isClassifiedBareStock = data.exchange === 'UNKNOWN' && data.assetClass === 'stock';
					const state = (data.symbol === 'UNKNOWN' || (data.exchange === 'UNKNOWN' && !isClassifiedBareStock))
						? 'unparseable_symbol'
						: ((equityMarketDataService.isSupportedExchange(data.exchange) || isClassifiedBareStock) && !equityProviderName
							? equityMarketDataService.REASONS.NOT_CONFIGURED
							: 'unsupported_exchange');
					const previousStatuses = Object.fromEntries(
						Object.entries(data.outcomes || {}).map(([k, v]) => [k, v && v.status]),
					);
					const outcomes = { ...data.outcomes };
					for (const winKey of Object.keys(outcomes)) {
						if (outcomes[winKey].status === 'pending') {
							outcomes[winKey].status = 'unavailable';
							outcomes[winKey].reason = state;
						}
					}
					await commitOutcomeUpdateWithChanges({
						firestore,
						docRef: doc.ref,
						docId: doc.id,
						data,
						previousStatuses,
						outcomes,
						updateFields: {
							outcomeEvaluated: true,
							eligibilityState: state,
							eligibilityReason: state === 'unparseable_symbol'
								? 'Symbol or exchange unparseable or unknown'
								: state === equityMarketDataService.REASONS.NOT_CONFIGURED
									? 'Twelve Data equity market-data provider is not configured'
									: `Exchange ${data.exchange} not supported by Binance market-data evaluator`,
							marketDataProvider: data.marketDataProvider || equityProviderName,
							outcomes,
						},
					});
					evaluatedCount++;
					lastEvaluatedDoc = doc;
					continue;
				}

				// Attempt to resolve entry price
				let resolvedPrice = null;
				let resolvedPriceSource = null;
				let entryPriceError = null;

				const remainingMs = effectiveMaxDurationMs - (Date.now() - startTime);
				if (remainingMs <= 0) {
					allResolved = false;
					sweepDeadlineExceeded = true;
					break;
				}

				for (const source of getEntryPriceSourceChain(data.exchange, data.assetClass)) {
					if (resolvedPrice !== null) break;
					if (source === 'mcp') continue;
					const sourceRemainingMs = effectiveMaxDurationMs - (Date.now() - startTime);
					if (sourceRemainingMs <= 0) {
						allResolved = false;
						sweepDeadlineExceeded = true;
						break;
					}

					if (source === 'binance' && data.exchange === 'BINANCE') {
						let abortController = null;
						let timerId = null;
						try {
							abortController = new AbortController();
							const sweepClient = getBinanceClient({
								timeout: Math.max(1, sourceRemainingMs),
								signal: abortController.signal,
							});
							const timeoutPromise = new Promise((_, reject) => {
								timerId = setTimeout(() => {
									abortController.abort();
									reject(new Error(`Signal outcome sweep deadline exceeded (${effectiveMaxDurationMs}ms)`));
								}, sourceRemainingMs);
							});
							const klines = await Promise.race([sweepClient.getKlines({
								symbol: data.symbol,
								interval: '5m',
								startTime: receivedAtMs,
								limit: 1,
							}), timeoutPromise]);
							if (Array.isArray(klines) && klines.length > 0 && klines[0][1]) {
								const parsed = parseFloat(klines[0][1]);
								if (Number.isFinite(parsed) && parsed > 0) {
									resolvedPrice = parsed;
									resolvedPriceSource = 'binance';
								}
							}
							if (!resolvedPrice && !data.requiresHistoricalEntryPrice) {
								const remainingAfterKlines = effectiveMaxDurationMs - (Date.now() - startTime);
								if (remainingAfterKlines <= 0) throw new Error(`Signal outcome sweep deadline exceeded (${effectiveMaxDurationMs}ms)`);
								const avgRes = await Promise.race([sweepClient.getAvgPrice({ symbol: data.symbol }), timeoutPromise]);
								if (avgRes && avgRes.price) {
									const parsed = parseFloat(avgRes.price);
									if (Number.isFinite(parsed) && parsed > 0) {
										resolvedPrice = parsed;
										resolvedPriceSource = 'binance';
									}
								}
							}
						} catch (err) {
							entryPriceError = err;
						} finally {
							if (timerId) clearTimeout(timerId);
						}
						continue;
					}

					if (source === 'gemini' && data.exchange === 'BINANCE' && !data.requiresHistoricalEntryPrice
						&& geminiPriceService.isGeminiGroundingEnabled({ requireGroundingFlag: true })) {
						try {
							const geminiResult = await geminiPriceService.fetchGeminiPrice(data.symbol, {
								timeoutMs: sourceRemainingMs,
								tokenUsage: data.tokenUsage,
								requireGroundingFlag: true,
							});
							if (geminiResult && typeof geminiResult.price === 'number'
								&& Number.isFinite(geminiResult.price) && geminiResult.price > 0) {
								resolvedPrice = geminiResult.price;
								resolvedPriceSource = 'gemini-grounding';
							}
							if (resolvedPrice === null) entryPriceError = new Error(REASON_GEMINI_UNAVAILABLE);
						} catch (err) {
							entryPriceError = err;
						}
						continue;
					}

					if (source === 'twelve-data' && data.exchange !== 'BINANCE' && equityProviderName) {
						try {
							const bars = await equityMarketDataService.getHistoricalBars({
								symbol: data.symbol,
								exchange: data.exchange === 'UNKNOWN' ? undefined : data.exchange,
								interval: '5m',
								startTime: receivedAtMs,
								endTime: receivedAtMs + 2 * 60 * 60 * 1000,
								timeoutMs: sourceRemainingMs,
							});
							if (Array.isArray(bars) && bars.length > 0 && bars[0][1]) {
								const parsed = parseFloat(bars[0][1]);
								if (Number.isFinite(parsed) && parsed > 0) {
									resolvedPrice = parsed;
									resolvedPriceSource = equityProviderName;
								}
							}
						} catch (err) {
							entryPriceError = err;
						}
						if (!resolvedPrice && !data.requiresHistoricalEntryPrice) {
							try {
								const quotePrice = await equityMarketDataService.getEntryPrice({
									symbol: data.symbol,
									exchange: data.exchange === 'UNKNOWN' ? undefined : data.exchange,
									timeoutMs: Math.max(1, effectiveMaxDurationMs - (Date.now() - startTime)),
								});
								if (typeof quotePrice === 'number' && Number.isFinite(quotePrice) && quotePrice > 0) {
									resolvedPrice = quotePrice;
									resolvedPriceSource = equityProviderName;
									entryPriceError = null;
								}
							} catch (err) {
								if (!entryPriceError) entryPriceError = err;
							}
						}
					}
				}

				if (resolvedPrice !== null) {
					entryPrice = resolvedPrice;
					data.price = resolvedPrice;
					data.entryPriceSource = resolvedPriceSource;
					data.eligibilityState = 'supported_provider';
					data.eligibilityReason = data.exchange === 'BINANCE' ? 'Binance market data supported' : 'Twelve Data market data supported';
					docUpdated = true;
				} else {
					const isStructural = entryPriceError && (
						(entryPriceError instanceof equityMarketDataService.EquityMarketDataError && equityMarketDataService.isStructuralReason(entryPriceError.reason))
						|| (entryPriceError.message && (entryPriceError.message.includes('400') || entryPriceError.message.includes('Invalid symbol') || entryPriceError.message.includes('UNKNOWN_SYMBOL')))
					);

					const entryAttempts = (data.entryPriceAttempts || 0) + 1;
					const lastAttemptAt = new Date().toISOString();
					const isExpired = (now - receivedAtMs) > maxRetryAgeMs || entryAttempts >= maxRetryAttempts;

					if (isStructural || isExpired) {
						const previousStatuses = Object.fromEntries(
							Object.entries(data.outcomes || {}).map(([k, v]) => [k, v && v.status]),
						);
						const outcomes = { ...data.outcomes };
						for (const winKey of Object.keys(outcomes)) {
							if (outcomes[winKey].status === 'pending') {
								outcomes[winKey].status = 'unavailable';
								outcomes[winKey].reason = (entryPriceError && entryPriceError.reason) || 'missing_entry_price';
								if (isExpired && !isStructural) {
									outcomes[winKey].retryExhausted = true;
								}
							}
						}
						await commitOutcomeUpdateWithChanges({
							firestore,
							docRef: doc.ref,
							docId: doc.id,
							data,
							previousStatuses,
							outcomes,
							updateFields: {
								outcomeEvaluated: true,
								eligibilityState: isStructural && entryPriceError ? (entryPriceError.reason || 'missing_entry_price') : 'missing_entry_price',
								eligibilityReason: 'Entry price unavailable for symbol',
								entryPriceAttempts: entryAttempts,
								lastEntryPriceAttemptAt: lastAttemptAt,
								outcomes,
							},
						});
						evaluatedCount++;
						lastEvaluatedDoc = doc;
						continue;
					} else {
						await doc.ref.update({
							entryPriceAttempts: entryAttempts,
							lastEntryPriceAttemptAt: lastAttemptAt,
						});
						pendingCount++;
						lastEvaluatedDoc = doc;
						continue;
					}
				}
			}

			const previousStatuses = Object.fromEntries(
				Object.entries(data.outcomes || {}).map(([k, v]) => [k, v && v.status]),
			);
			const outcomes = { ...data.outcomes };

			for (const [winKey, outcome] of Object.entries(outcomes)) {
				if (outcome.status !== 'pending') {
					continue;
				}

				const targetTimeMs = Date.parse(outcome.targetTime);
				if (targetTimeMs > now) {
					allResolved = false; // still waiting for this window to mature
					continue;
				}

				const remainingMs = effectiveMaxDurationMs - (Date.now() - startTime);
				if (remainingMs <= 0) {
					console.warn(`[SignalOutcomeService] Outcome evaluation sweep max duration budget (${effectiveMaxDurationMs}ms) exceeded before window ${winKey} for ${data.symbol}. Halting sweep.`);
					allResolved = false;
					sweepDeadlineExceeded = true;
					break;
				}

				const config = WINDOW_CONFIGS[winKey];
				if (!config) {
					outcome.status = 'unavailable';
					outcome.reason = 'unsupported_outcome_window';
					docUpdated = true;
					continue;
				}

				let abortController = null;
				let timerId = null;

				try {
					let klines;
					if (data.exchange === 'BINANCE') {
						abortController = new AbortController();
						const requestOptions = {
							timeout: Math.max(1, remainingMs),
							signal: abortController.signal,
						};
						const sweepClient = getBinanceClient(requestOptions);
						const klinesPromise = sweepClient.getKlines({
							symbol: data.symbol,
							interval: config.interval,
							startTime: receivedAtMs,
							endTime: targetTimeMs,
							limit: 1000,
						});
						const timeoutPromise = new Promise((_, reject) => {
							timerId = setTimeout(() => {
								abortController.abort();
								reject(new Error(`Signal outcome sweep deadline exceeded (${effectiveMaxDurationMs}ms)`));
							}, remainingMs);
						});
						klines = await Promise.race([klinesPromise, timeoutPromise]);
					} else {
						klines = await equityMarketDataService.getHistoricalBars({
							symbol: data.symbol,
							exchange: data.exchange === 'UNKNOWN' ? undefined : data.exchange,
							interval: config.interval,
							startTime: receivedAtMs,
							endTime: targetTimeMs,
							timeoutMs: remainingMs,
						});
					}

					if (data.exchange === 'BINANCE' && Array.isArray(klines)) {
						const hasValidInterval = Number.isFinite(config.intervalMs) && config.intervalMs > 0;
						if (Number.isFinite(receivedAtMs)) {
							if (hasValidInterval) {
								outcome.firstBarPartial = receivedAtMs % config.intervalMs !== 0;
							}
							if (Number.isFinite(targetTimeMs) && hasValidInterval) {
								outcome.lastBarPartial = targetTimeMs % config.intervalMs !== 0;
							}
							klines = klines.filter((kline) => {
								if (!Array.isArray(kline) || kline[0] === null || kline[0] === '' || typeof kline[0] === 'boolean') {
									return false;
								}
								const openTime = Number(kline[0]);
								if (!Number.isFinite(openTime) || openTime < receivedAtMs) {
									return false;
								}
								if (Number.isFinite(targetTimeMs) && hasValidInterval && openTime + config.intervalMs > targetTimeMs) {
									return false;
								}
								return true;
							});
						}
					}

					if (!Array.isArray(klines) || klines.length === 0) {
						const attempts = (outcome.attempts || 0) + 1;
						outcome.attempts = attempts;
						outcome.lastAttemptAt = new Date().toISOString();
						outcome.lastError = 'no_data';
						const isExpired = (now - targetTimeMs) > maxRetryAgeMs || attempts >= maxRetryAttempts;
						if (isExpired) {
							outcome.status = 'unavailable';
							outcome.reason = 'market_data_unavailable';
							outcome.retryExhausted = true;
							docUpdated = true;
						} else {
							allResolved = false;
							docUpdated = true;
						}
						continue;
					}

					const sortedKlines = [...klines].sort((a, b) => (Number(a[0]) || 0) - (Number(b[0]) || 0));
					const lastKline = sortedKlines[sortedKlines.length - 1];
					let exitPrice = parseFloat(lastKline[4]); // close price of last kline

					const stop = typeof data.stop === 'number' && Number.isFinite(data.stop) && data.stop > 0 ? data.stop : null;
					const target = typeof data.target === 'number' && Number.isFinite(data.target) && data.target > 0 ? data.target : null;

					let highestHigh = -Infinity;
					let lowestLow = Infinity;
					let firstHit = null;
					let firstHitTime = null;
					let targetHit = false;
					let stopHit = false;

					for (let i = 0; i < sortedKlines.length; i++) {
						const kline = sortedKlines[i];
						const barTimestamp = typeof kline[0] === 'number' ? kline[0] : parseInt(kline[0], 10);
						const high = parseFloat(kline[2]);
						const low = parseFloat(kline[3]);
						if (high > highestHigh) highestHigh = high;
						if (low < lowestLow) lowestLow = low;

						if (side === 'BUY') {
							const isStopHit = stop !== null && low <= stop;
							const isTargetHit = target !== null && high >= target;

							if (isStopHit && isTargetHit) {
								// Both hit on same candle: conservative assumption is stop hit
								firstHit = 'stop';
								stopHit = true;
								exitPrice = stop;
								firstHitTime = Number.isFinite(barTimestamp) ? new Date(barTimestamp).toISOString() : null;
								break;
							} else if (isStopHit) {
								firstHit = 'stop';
								stopHit = true;
								exitPrice = stop;
								firstHitTime = Number.isFinite(barTimestamp) ? new Date(barTimestamp).toISOString() : null;
								break;
							} else if (isTargetHit) {
								firstHit = 'target';
								targetHit = true;
								exitPrice = target;
								firstHitTime = Number.isFinite(barTimestamp) ? new Date(barTimestamp).toISOString() : null;
								break;
							}
						} else { // SELL
							const isStopHit = stop !== null && high >= stop;
							const isTargetHit = target !== null && low <= target;

							if (isStopHit && isTargetHit) {
								firstHit = 'stop';
								stopHit = true;
								exitPrice = stop;
								firstHitTime = Number.isFinite(barTimestamp) ? new Date(barTimestamp).toISOString() : null;
								break;
							} else if (isStopHit) {
								firstHit = 'stop';
								stopHit = true;
								exitPrice = stop;
								firstHitTime = Number.isFinite(barTimestamp) ? new Date(barTimestamp).toISOString() : null;
								break;
							} else if (isTargetHit) {
								firstHit = 'target';
								targetHit = true;
								exitPrice = target;
								firstHitTime = Number.isFinite(barTimestamp) ? new Date(barTimestamp).toISOString() : null;
								break;
							}
						}
					}

					let returnVal = 0;
					let mfe = 0;
					let mae = 0;

					if (side === 'BUY') {
						returnVal = ((exitPrice - entryPrice) / entryPrice) * 100;
						mfe = ((highestHigh - entryPrice) / entryPrice) * 100;
						mae = ((lowestLow - entryPrice) / entryPrice) * 100;
					} else {
						returnVal = ((entryPrice - exitPrice) / entryPrice) * 100;
						mfe = ((entryPrice - lowestLow) / entryPrice) * 100;
						mae = ((entryPrice - highestHigh) / entryPrice) * 100;
					}

					let rMultiple = null;
					if (stop !== null) {
						const initialRisk = side === 'BUY' ? (entryPrice - stop) : (stop - entryPrice);
						if (initialRisk > 0) {
							const realizedGain = side === 'BUY' ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
							rMultiple = parseFloat((realizedGain / initialRisk).toFixed(4));
						}
					}

					outcome.status = 'evaluated';
					outcome.price = exitPrice;
					outcome.return = parseFloat(returnVal.toFixed(4));
					outcome.maxFavorableExcursion = parseFloat(Math.max(0, mfe).toFixed(4));
					outcome.maxAdverseExcursion = parseFloat(Math.min(0, mae).toFixed(4));
					outcome.firstHit = firstHit;
					outcome.targetHit = targetHit;
					outcome.stopHit = stopHit;
					outcome.firstHitTime = firstHitTime;
					if (rMultiple !== null) {
						outcome.rMultiple = rMultiple;
					}
					if (isCompleteTraderIntent(data.traderIntent) && data.traderIntent.horizon === winKey) {
						outcome.traderPlanOutcome = evaluateTraderPlan(sortedKlines, data.traderIntent);
					}
					docUpdated = true;
				} catch (error) {
					if (abortController) {
						abortController.abort();
					}
					errorCount++;
					console.warn(`[SignalOutcomeService] Error evaluating window ${winKey} for ${data.symbol}:`, error.message);

					if (error.message && (error.message.includes('deadline exceeded') || error.name === 'AbortError')) {
						allResolved = false;
						sweepDeadlineExceeded = true;
						break;
					}

					let isStructural = false;
					let reason = 'market_data_unavailable';
					let errorIdentifier = error.message;

					if (error instanceof equityMarketDataService.EquityMarketDataError) {
						isStructural = equityMarketDataService.isStructuralReason(error.reason);
						reason = error.reason;
						errorIdentifier = error.reason;
					} else if (data.exchange === 'BINANCE') {
						const isBinanceRegionBlocked = isRegionBlockedError(error);
						const isBinanceStructural = !isBinanceRegionBlocked && Boolean(error.message && (
							error.message.includes('400') ||
							error.message.includes('Invalid symbol') ||
							error.message.includes('UNKNOWN_SYMBOL')
						));
						if (isBinanceRegionBlocked) {
							isStructural = false;
							reason = REASON_MARKET_DATA_REGION_BLOCKED;
							errorIdentifier = REASON_MARKET_DATA_REGION_BLOCKED;
							regionBlockedCount++;
						} else {
							isStructural = isBinanceStructural;
							reason = isBinanceStructural ? 'binance_invalid_symbol' : REASON_BINANCE_UNAVAILABLE;
							errorIdentifier = reason;
						}
					} else {
						isStructural = Boolean(error.message && (
							error.message.includes('400') ||
							error.message.includes('Invalid symbol') ||
							error.message.includes('UNKNOWN_SYMBOL')
						));
						reason = 'market_data_unavailable';
						errorIdentifier = error.message;
					}

					if (isStructural) {
						outcome.status = 'unavailable';
						outcome.reason = reason;
						docUpdated = true;
					} else {
						const attempts = (outcome.attempts || 0) + 1;
						outcome.attempts = attempts;
						outcome.lastAttemptAt = new Date().toISOString();
						outcome.lastError = errorIdentifier;

						const isExpired = (now - targetTimeMs) > maxRetryAgeMs || attempts >= maxRetryAttempts;
						if (isExpired) {
							outcome.status = 'unavailable';
							outcome.reason = reason;
							outcome.retryExhausted = true;
							docUpdated = true;
						} else {
							outcome.status = 'pending';
							// Surface the region-blocked classification to operators without
							// forcing a terminal unavailable state. Replaced on the next
							// transient attempt if the host becomes reachable.
							if (reason) {
								outcome.reason = reason;
							}
							allResolved = false;
							docUpdated = true;
						}
					}
				} finally {
					if (timerId) {
						clearTimeout(timerId);
					}
				}
			}

			if (docUpdated) {
				const updateFields = { outcomes };
				if (data.price !== undefined && data.price !== null) {
					updateFields.price = data.price;
					const tradableAtMs = getTimestampMillis(data.tradableAt);
					const isRegularOrCrypto = data.sessionContext === 'crypto_24_7' || data.sessionContext === 'regular';
					if (isRegularOrCrypto) {
						updateFields.observedPrice = data.price;
						updateFields.tradablePrice = data.price;
					} else if (tradableAtMs !== null && Date.now() >= tradableAtMs) {
						updateFields.tradablePrice = data.price;
					} else {
						updateFields.observedPrice = data.price;
					}
				}
				if (data.entryPriceSource) {
					updateFields.entryPriceSource = data.entryPriceSource;
				}
				if (data.eligibilityState) {
					updateFields.eligibilityState = data.eligibilityState;
				}
				if (data.eligibilityReason) {
					updateFields.eligibilityReason = data.eligibilityReason;
				}
				if (allResolved) {
					updateFields.outcomeEvaluated = true;
				}
				await commitOutcomeUpdateWithChanges({
					firestore,
					docRef: doc.ref,
					docId: doc.id,
					data,
					previousStatuses,
					outcomes,
					updateFields,
				});
				evaluatedCount++;
			}

			if (!allResolved) {
				pendingCount++;
			}

			if (!sweepDeadlineExceeded) {
				lastEvaluatedDoc = doc;
			}

			if (sweepDeadlineExceeded) {
				break;
			}
		}

		return { scannedCount, evaluatedCount, durationMs: Date.now() - startTime };
	} catch (error) {
		errorCount++;
		console.warn('[SignalOutcomeService] Failed to evaluate pending outcomes:', error.message);
		return { scannedCount, evaluatedCount, error: error.message };
	} finally {
		if (evaluatedCount > 0) {
			clearLeaderboardCache();
			clearCooccurrenceCache();
		}
		if (leaseRenewHandle) {
			await leaseRenewHandle.stop();
			leaseRenewHandle = null;
		}
		// Settle the renewal already in flight before deciding whether this sweep
		// ran as the lease holder; renewSweepLease never rejects.
		await leaseRenewPromise;
		if (leaseAcquired) {
			if (leaseLost) {
				leaseHeldSkipCount++;
				lastRunLeaseHeld = true;
			}
			await releaseSweepLease(Date.now());
		}
		isEvaluating = false;
		lastRunAt = new Date();
		lastRunDurationMs = Date.now() - startTime;
		lastRunScannedCount = scannedCount;
		lastRunEvaluatedCount = evaluatedCount;
		lastRunPendingCount = pendingCount;
		lastRunErrorCount = errorCount;
		lastRunRegionBlockedCount = regionBlockedCount;
	}
}

function evaluatePendingOutcomes(options = {}) {
	if (isEvaluating) {
		return Promise.resolve({ scannedCount: 0, evaluatedCount: 0, skipped: true, reason: 'already_evaluating' });
	}

	const evaluationPromise = evaluatePendingOutcomesInternal(options);
	const trackedPromise = evaluationPromise.finally(() => {
		if (activeEvaluationPromise === trackedPromise) {
			activeEvaluationPromise = null;
		}
	});
	activeEvaluationPromise = trackedPromise;
	return trackedPromise;
}

function runScheduledSweep() {
	if (shutdownRequested) {
		return undefined;
	}

	if (activeSweepPromise) {
		return activeSweepPromise;
	}

	const sweepPromise = (async () => {
		const sweepStartTime = Date.now();
		const maxDurationMs = parseTimerInterval(getRuntimeConfig().SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS, 30000);
		const sweepResult = await evaluatePendingOutcomes({ maxDurationMs });
		if (sweepResult && sweepResult.skipped && sweepResult.reason === 'already_evaluating') {
			return sweepResult;
		}
		try {
			const firestore = AlertStorageService.getFirestore();
			if (firestore && dailyRollupService.isOutcomeRollupEnabled()) {
				const elapsed = Date.now() - sweepStartTime;
				const remainingBudgetMs = Math.max(0, maxDurationMs - elapsed);
				if (remainingBudgetMs > 0) {
					await dailyRollupService.rollupOutcomesDaily({
						firestore,
						maxDurationMs: remainingBudgetMs,
						deadline: sweepStartTime + maxDurationMs,
					});
				}
			}
		} catch (rollupErr) {
			console.warn('[SignalOutcomeService] Daily outcome rollup failed:', rollupErr.message);
		}
		await persistWorkerHeartbeat();
		return sweepResult;
	})()
		.catch((err) => {
			console.warn('[SignalOutcomeService] Scheduled worker sweep failed:', err.message);
		})
		.finally(() => {
			if (activeSweepPromise === sweepPromise) {
				activeSweepPromise = null;
			}
		});

	activeSweepPromise = sweepPromise;
	return sweepPromise;
}

/**
 * A sweep that outlives its own lease can be legitimately taken over mid-run, which
 * is the only way two replicas both price the same pending signal. Neither value is
 * validated against the other anywhere, and the sweep budget is Remote Config
 * eligible while the lease is environment-only, so warn rather than clamp.
 */
function warnIfLeaseDoesNotOutliveSweepBudget() {
	const leaseMs = getLeaseMs();
	const maxDurationMs = parseTimerInterval(getRuntimeConfig().SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS, 30000);
	if (leaseMs > maxDurationMs) {
		return;
	}
	console.warn(`[SignalOutcomeService] SIGNAL_OUTCOME_EVALUATION_LEASE_MS (${leaseMs}ms) does not exceed the sweep duration budget (${maxDurationMs}ms). A sweep can outlive its lease and be taken over mid-run.`);
}

/**
 * Start background autonomous evaluation worker if signal outcome tracking is enabled.
 */
function startWorker(options = {}) {
	if (!isEnabled()) {
		return false;
	}

	const source = options.source === 'worker' ? 'worker' : 'web';
	if (getWorkerRole() !== source) {
		return false;
	}

	const outcomeWindows = getConfiguredOutcomeWindows();
	getOutcomeWindowLabels(outcomeWindows);

	if (workerTimer || workerStartupPending) {
		return true;
	}

	shutdownRequested = false;

	const DEFAULT_INTERVAL_MS = 300000;
	let intervalMs;
	if (options.intervalMs !== undefined && options.intervalMs !== null) {
		intervalMs = parseTimerInterval(options.intervalMs, DEFAULT_INTERVAL_MS);
	} else {
		intervalMs = getConfiguredInterval(DEFAULT_INTERVAL_MS);
	}

	activeIntervalMs = intervalMs;

	warnIfLeaseDoesNotOutliveSweepBudget();
	const startupJitterMs = resolveStartupJitterMs({
		envVar: 'SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS',
		runtimeKey: 'SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS',
		globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
		globalRuntimeKey: 'WORKER_STARTUP_JITTER_MS',
	});
	if (startupJitterMs > 0) {
		console.info(`[SignalOutcomeService] Applying startup jitter (${startupJitterMs}ms max)`);
	}
	workerStartupPending = true;
	const startupGeneration = ++workerStartupGeneration;
	const startupAbortController = new AbortController();
	workerStartupAbortController = startupAbortController;
	const scheduleSweeps = () => {
		if (startupGeneration !== workerStartupGeneration || shutdownRequested) {
			return;
		}
		if (workerStartupAbortController === startupAbortController) {
			workerStartupAbortController = null;
		}
		workerStartupPending = false;
		workerTimer = createManagedInterval('signal-outcome-worker-sweep', runScheduledSweep, intervalMs);
		if (workerTimer && options.unref !== false && typeof workerTimer.unref === 'function') {
			workerTimer.unref();
		}
		void persistWorkerHeartbeat();
		// Trigger the initial sweep non-blockingly after server readiness and jitter.
		Promise.resolve().then(() => {
			runScheduledSweep();
		});
	};
	if (startupJitterMs > 0) {
		applyStartupJitter(startupJitterMs, {
			unref: options.unref !== false,
			signal: startupAbortController.signal,
		}).then(scheduleSweeps).catch((error) => {
			if (workerStartupAbortController === startupAbortController) {
				workerStartupAbortController = null;
			}
			if (!startupAbortController.signal.aborted) {
				console.warn('[SignalOutcomeService] Startup jitter failed:', error.message);
			}
			scheduleSweeps();
		});
	} else {
		workerStartupAbortController = null;
		scheduleSweeps();
	}

	return true;
}

/**
 * Stop background autonomous evaluation worker and clear timers.
 */
function stopWorker(options = {}) {
	shutdownRequested = true;
	workerStartupGeneration += 1;
	if (workerStartupAbortController) {
		workerStartupAbortController.abort();
		workerStartupAbortController = null;
	}
	workerStartupPending = false;
	if (workerTimer) {
		workerTimer.clear();
		workerTimer = null;
	}
	activeIntervalMs = null;
	lastEvaluatedDoc = null;

	const activeDrainPromise = activeSweepPromise || activeEvaluationPromise;
	if (options.drain !== true || !activeDrainPromise) {
		isEvaluating = false;
		return persistWorkerHeartbeat();
	}

	const drainTimeoutMs = Math.min(getWorkerStatus().maxDurationMs, MAX_WORKER_DRAIN_TIMEOUT_MS);
	return awaitWithTimeout(
		activeDrainPromise,
		drainTimeoutMs,
		`Dedicated worker drain timed out after ${drainTimeoutMs}ms`,
	)
		.catch((error) => {
			console.warn('[SignalOutcomeService] Dedicated worker drain failed:', error.message);
		})
		.then(() => {
			isEvaluating = false;
			return persistWorkerHeartbeat();
		});
}

/**
 * Get operational status of the evaluation worker.
 */
function getWorkerStatus() {
	const DEFAULT_INTERVAL_MS = 300000;
	const runtimeConfig = getRuntimeConfig();
	const intervalMs = activeIntervalMs || getConfiguredInterval(DEFAULT_INTERVAL_MS);

	const batchLimit = parsePositiveInteger(runtimeConfig.SIGNAL_OUTCOME_EVALUATION_BATCH_LIMIT, 50);

	const maxDurationMs = parseTimerInterval(runtimeConfig.SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS, 30000);
	const maxRetryAttempts = parsePositiveInteger(runtimeConfig.SIGNAL_OUTCOME_MAX_RETRY_ATTEMPTS, DEFAULT_MAX_RETRY_ATTEMPTS);
	const maxRetryAgeMs = parsePositiveInteger(runtimeConfig.SIGNAL_OUTCOME_MAX_RETRY_AGE_MS, DEFAULT_MAX_RETRY_AGE_MS);

	return {
		enabled: isEnabled(),
		role: getWorkerRole(),
		running: workerTimer !== null || workerStartupPending,
		shutdownRequested,
		intervalMs,
		batchLimit,
		maxDurationMs,
		maxRetryAttempts,
		maxRetryAgeMs,
		entryPriceSources: getEntryPriceSourceChains(),
		isEvaluating,
		lastRunAt,
		lastRunDurationMs,
		lastRunScannedCount,
		lastRunEvaluatedCount,
		lastRunPendingCount,
		lastRunErrorCount,
		lastRunRegionBlockedCount,
		lastRunLeaseHeld,
		leaseHeldSkipCount,
		leaseMs: getLeaseMs(),
		breakdownBucketCap: MAX_OUTCOME_BREAKDOWN_BUCKETS,
		lastBreakdownBucketCount,
		lastBreakdownTruncated,
		breakdownTruncationCount,
		timerId: workerTimer ? true : null,
	};
}

function recordBreakdownRuntimeMetrics(bucketCount, truncated) {
	lastBreakdownBucketCount = bucketCount;
	lastBreakdownTruncated = truncated;
	if (truncated) {
		breakdownTruncationCount++;
	}
}

function createCoverageBucket() {
	return {
		received: 0,
		eligible: 0,
		evaluated: 0,
		pending: 0,
		unavailable: 0,
	};
}

function createEmptyMetricsSummary(breakdownTypes = [], window = undefined) {
	const summary = {
		available: false,
		totalSignalsReceived: 0,
		totalSignalsEligible: 0,
		totalSignalsEvaluated: 0,
		totalSignalsPending: 0,
		totalSignalsUnavailable: 0,
		coveragePercent: 0,
		isCoverageComplete: true,
		targetHitRatePercent: 0,
		stopHitRatePercent: 0,
		expectancyR: null,
		byTraderPlan: { samples: 0, hitRatePercent: 0, averageRMultiple: null },
		populationNote: 'No outcome measurements found for the requested criteria.',
		exchangeBreakdown: {},
		providerBreakdown: {},
		entryPriceSourceBreakdown: {},
		eligibilityBreakdown: {},
		bySession: {},
		barrierSourceBreakdown: {
			derived: { received: 0, eligible: 0, targetEligible: 0, stopEligible: 0, targetHits: 0, stopHits: 0, targetHitRatePercent: 0, stopHitRatePercent: 0 },
			marketContext: { received: 0, eligible: 0, targetEligible: 0, stopEligible: 0, targetHits: 0, stopHits: 0, targetHitRatePercent: 0, stopHitRatePercent: 0 },
			none: { received: 0, eligible: 0, targetEligible: 0, stopEligible: 0, targetHits: 0, stopHits: 0, targetHitRatePercent: 0, stopHitRatePercent: 0 },
		},
		windows: {},
		drawdownProxy: {
			averageMaxAdverseExcursionPercent: 0,
			absoluteMaxAdverseExcursionPercent: 0,
		},
		falsePositiveCandidatesCount: 0,
		falsePositiveCandidates: [],
		reactions: {
			total: 0,
			approve: 0,
			reject: 0,
			approveRate: 0,
			weightedScore: null,
		},
		latencyCostMetadata: {
			averageProcessingTimeMs: null,
			tokenUsage: {
				inputTokens: 0,
				outputTokens: 0,
				totalCost: 0,
				pricing: {
					unknownModelPricing: false,
					unknownModels: [],
				},
			},
		},
		cooccurrence: buildSummaryCooccurrenceSection([], { window }),
	};
	if (breakdownTypes.includes('symbol')) {
		summary.symbolBreakdown = [];
	}
	if (breakdownTypes.includes('setup')) {
		summary.setupBreakdown = [];
	}
	if (breakdownTypes.length > 0) {
		summary.truncated = false;
		recordBreakdownRuntimeMetrics(0, false);
	}
	return summary;
}

function createOutcomeBreakdownBucket(dimensions) {
	return {
		...dimensions,
		...createCoverageBucket(),
		dimensions,
		targetHits: 0,
		targetEligibleWindows: 0,
		stopHits: 0,
		stopEligibleWindows: 0,
		windows: {},
	};
}

function getOutcomeBreakdownBucket(buckets, key, dimensions, state) {
	const existing = buckets.get(key);
	if (existing) {
		return existing;
	}
	if (buckets.size >= MAX_OUTCOME_BREAKDOWN_BUCKETS) {
		state.truncated = true;
		return null;
	}
	const bucket = createOutcomeBreakdownBucket(dimensions);
	buckets.set(key, bucket);
	return bucket;
}

function normalizeBreakdownTypes(breakdown) {
	if (!Array.isArray(breakdown)) {
		return [];
	}
	return [...new Set(breakdown
		.filter((value) => typeof value === 'string')
		.map((value) => value.trim().toLowerCase())
		.filter((value) => value === 'symbol' || value === 'setup'))];
}

function getOutcomeBreakdownIdentity(type, signal) {
	const exchange = typeof signal.exchange === 'string' && signal.exchange.trim()
		? signal.exchange.trim().toUpperCase()
		: 'UNKNOWN';
	if (type === 'symbol') {
		const symbol = typeof signal.symbol === 'string' && signal.symbol.trim()
			? signal.symbol.trim().toUpperCase()
			: 'UNKNOWN';
		return {
			key: JSON.stringify([symbol, exchange]),
			dimensions: { symbol, exchange },
		};
	}
	const setupType = typeof signal.setupType === 'string' && signal.setupType.trim()
		? signal.setupType.trim().toLowerCase()
		: 'UNKNOWN';
	return {
		key: JSON.stringify([setupType, exchange]),
		dimensions: { setupType, exchange },
	};
}

function accumulateBreakdownWindow(bucket, signal, outcome, windowKey) {
	if (!bucket.windows[windowKey]) {
		bucket.windows[windowKey] = {
			evaluatedWindows: 0,
			targetHits: 0,
			targetEligibleWindows: 0,
			stopHits: 0,
			stopEligibleWindows: 0,
			barrierEligibleWindows: 0,
			totalMfe: 0,
			mfeCount: 0,
			totalMae: 0,
			maeCount: 0,
		};
	}
	const windowBucket = bucket.windows[windowKey];
	windowBucket.evaluatedWindows++;
	const hasTargetBarrier = typeof signal.target === 'number' && Number.isFinite(signal.target) && signal.target > 0;
	const hasStopBarrier = typeof signal.stop === 'number' && Number.isFinite(signal.stop) && signal.stop > 0;
	if (hasTargetBarrier) {
		windowBucket.targetEligibleWindows++;
		bucket.targetEligibleWindows++;
		if (outcome.targetHit === true || outcome.firstHit === 'target') {
			windowBucket.targetHits++;
			bucket.targetHits++;
		}
	}
	if (hasStopBarrier) {
		windowBucket.stopEligibleWindows++;
		bucket.stopEligibleWindows++;
		if (outcome.stopHit === true || outcome.firstHit === 'stop') {
			windowBucket.stopHits++;
			bucket.stopHits++;
		}
	}
	if (hasTargetBarrier || hasStopBarrier) {
		windowBucket.barrierEligibleWindows++;
		if (typeof outcome.maxFavorableExcursion === 'number' && Number.isFinite(outcome.maxFavorableExcursion)) {
			windowBucket.totalMfe += outcome.maxFavorableExcursion;
			windowBucket.mfeCount++;
		}
		if (typeof outcome.maxAdverseExcursion === 'number' && Number.isFinite(outcome.maxAdverseExcursion)) {
			windowBucket.totalMae += outcome.maxAdverseExcursion;
			windowBucket.maeCount++;
		}
	}
}

function formatOutcomeBreakdownBucket(bucket) {
	const windows = Object.fromEntries(Object.entries(bucket.windows).map(([windowKey, windowBucket]) => ([windowKey, {
		evaluatedWindows: windowBucket.evaluatedWindows,
		targetEligibleWindows: windowBucket.targetEligibleWindows,
		stopEligibleWindows: windowBucket.stopEligibleWindows,
		targetHitRate: windowBucket.targetEligibleWindows > 0
			? parseFloat((windowBucket.targetHits / windowBucket.targetEligibleWindows).toFixed(4))
			: 0,
		stopHitRate: windowBucket.stopEligibleWindows > 0
			? parseFloat((windowBucket.stopHits / windowBucket.stopEligibleWindows).toFixed(4))
			: 0,
		barrierEligibleWindows: windowBucket.barrierEligibleWindows,
		averageMfePercent: windowBucket.mfeCount > 0
			? parseFloat((windowBucket.totalMfe / windowBucket.mfeCount).toFixed(4))
			: null,
		averageMaePercent: windowBucket.maeCount > 0
			? parseFloat((windowBucket.totalMae / windowBucket.maeCount).toFixed(4))
			: null,
	}])));
	return {
		...bucket.dimensions,
		received: bucket.received,
		eligible: bucket.eligible,
		evaluated: bucket.evaluated,
		pending: bucket.pending,
		unavailable: bucket.unavailable,
		targetEligibleWindows: bucket.targetEligibleWindows,
		stopEligibleWindows: bucket.stopEligibleWindows,
		targetHitRate: bucket.targetEligibleWindows > 0
			? parseFloat((bucket.targetHits / bucket.targetEligibleWindows).toFixed(4))
			: 0,
		stopHitRate: bucket.stopEligibleWindows > 0
			? parseFloat((bucket.stopHits / bucket.stopEligibleWindows).toFixed(4))
			: 0,
		windows,
	};
}

function sortOutcomeBreakdown(buckets, dimension) {
	return [...buckets.values()]
		.sort((left, right) => right.received - left.received
			|| left[dimension].localeCompare(right[dimension])
			|| left.exchange.localeCompare(right.exchange))
		.map(formatOutcomeBreakdownBucket);
}

function createWindowAccumulator() {
	return {
		ALL: createWindowBucket(),
		BUY: createWindowBucket(),
		SELL: createWindowBucket(),
	};
}

function createWindowBucket() {
	return {
		totalWinsEvaluated: 0,
		hits: 0,
		targetHits: 0,
		stopHits: 0,
		targetEligibleWindows: 0,
		stopEligibleWindows: 0,
		totalReturn: 0,
		totalMfe: 0,
		totalMae: 0,
		maxMae: 0,
		totalR: 0,
		rCount: 0,
		totalRiskRewardRatio: 0,
		riskRewardRatioCount: 0,
	};
}

function accumulateWindowBucket(accumulator, signal, outcome, key) {
	if (!accumulator[key]) {
		accumulator[key] = createWindowBucket();
	}
	const bucket = accumulator[key];
	bucket.totalWinsEvaluated++;
	if (outcome.return > 0) {
		bucket.hits++;
	}
	const hasTargetBarrier = typeof signal.target === 'number' && Number.isFinite(signal.target) && signal.target > 0;
	const hasStopBarrier = typeof signal.stop === 'number' && Number.isFinite(signal.stop) && signal.stop > 0;
	if (hasTargetBarrier) {
		bucket.targetEligibleWindows++;
	}
	if (hasStopBarrier) {
		bucket.stopEligibleWindows++;
	}
	if (outcome.targetHit === true || outcome.firstHit === 'target') {
		bucket.targetHits++;
	}
	if (outcome.stopHit === true || outcome.firstHit === 'stop') {
		bucket.stopHits++;
	}
	if (typeof outcome.rMultiple === 'number' && Number.isFinite(outcome.rMultiple)) {
		bucket.totalR += outcome.rMultiple;
		bucket.rCount++;
	}
	const rrr = typeof signal.riskRewardRatio === 'number' && Number.isFinite(signal.riskRewardRatio) && signal.riskRewardRatio > 0
		? signal.riskRewardRatio
		: (typeof signal.risk_reward_ratio === 'number' && Number.isFinite(signal.risk_reward_ratio) && signal.risk_reward_ratio > 0
			? signal.risk_reward_ratio
			: null);
	if (rrr !== null) {
		bucket.totalRiskRewardRatio += rrr;
		bucket.riskRewardRatioCount++;
	}
	bucket.totalReturn += outcome.return;
	bucket.totalMfe += outcome.maxFavorableExcursion;
	bucket.totalMae += outcome.maxAdverseExcursion;
	if (outcome.maxAdverseExcursion < bucket.maxMae) {
		bucket.maxMae = outcome.maxAdverseExcursion;
	}
}

function buildWindowStatsShape(bucket) {
	const total = bucket.totalWinsEvaluated;
	return {
		totalSignals: total,
		hitRatePercent: parseFloat(((bucket.hits / total) * 100).toFixed(2)),
		targetEligibleWindows: bucket.targetEligibleWindows,
		stopEligibleWindows: bucket.stopEligibleWindows,
		targetHitRatePercent: bucket.targetEligibleWindows > 0
			? parseFloat(((bucket.targetHits / bucket.targetEligibleWindows) * 100).toFixed(2))
			: 0,
		stopHitRatePercent: bucket.stopEligibleWindows > 0
			? parseFloat(((bucket.stopHits / bucket.stopEligibleWindows) * 100).toFixed(2))
			: 0,
		expectancyR: bucket.rCount > 0 ? parseFloat((bucket.totalR / bucket.rCount).toFixed(4)) : null,
		expectancySampleCount: bucket.rCount,
		averageRiskRewardRatio: bucket.riskRewardRatioCount > 0
			? parseFloat((bucket.totalRiskRewardRatio / bucket.riskRewardRatioCount).toFixed(2))
			: null,
		avgRrr: bucket.riskRewardRatioCount > 0
			? parseFloat((bucket.totalRiskRewardRatio / bucket.riskRewardRatioCount).toFixed(2))
			: null,
		averageReturnPercent: parseFloat((bucket.totalReturn / total).toFixed(4)),
		averageMfePercent: parseFloat((bucket.totalMfe / total).toFixed(4)),
		averageMaePercent: parseFloat((bucket.totalMae / total).toFixed(4)),
		maxAdverseExcursionPercent: parseFloat(bucket.maxMae.toFixed(4)),
	};
}

function normalizeGroupBy(rawGroupBy) {
	if (rawGroupBy === undefined || rawGroupBy === null || rawGroupBy === '') {
		return { value: [] };
	}
	const list = Array.isArray(rawGroupBy)
		? rawGroupBy
		: (typeof rawGroupBy === 'string' ? [rawGroupBy] : null);
	if (list === null) {
		return {
			error: buildInvalidGroupByError(),
		};
	}
	const normalized = [];
	for (const entry of list) {
		if (typeof entry !== 'string') {
			return { error: buildInvalidGroupByError() };
		}
		const trimmed = entry.trim();
		if (!trimmed) {
			return { error: buildInvalidGroupByError() };
		}
		let canonical = null;
		for (const candidate of VALID_GROUP_BY_AXES) {
			if (candidate.toLowerCase() === trimmed.toLowerCase()) {
				canonical = candidate;
				break;
			}
		}
		if (!canonical) {
			return { error: buildInvalidGroupByError() };
		}
		if (!normalized.includes(canonical)) {
			normalized.push(canonical);
		}
	}
	if (normalized.length === 0 || normalized.length > GROUP_BY_MAX_AXES) {
		return { error: buildInvalidGroupByError() };
	}
	return { value: normalized };
}

function buildInvalidGroupByError() {
	const supported = Array.from(VALID_GROUP_BY_AXES).join(', ');
	const error = new Error(`Invalid groupBy. Provide one or two axes from: ${supported}.`);
	error.code = 'INVALID_REQUEST';
	return error;
}

function normalizeCompare(rawCompare) {
	if (rawCompare === undefined || rawCompare === null || rawCompare === '') {
		return { value: null };
	}
	if (typeof rawCompare !== 'string') {
		return {
			error: buildInvalidCompareError(),
		};
	}
	const trimmed = rawCompare.trim();
	let canonical = null;
	for (const candidate of VALID_COMPARE_MODES) {
		if (candidate.toLowerCase() === trimmed.toLowerCase()) {
			canonical = candidate;
			break;
		}
	}
	if (!canonical) {
		return { error: buildInvalidCompareError() };
	}
	return { value: canonical };
}

function buildInvalidCompareError() {
	const supported = Array.from(VALID_COMPARE_MODES).join(', ');
	const error = new Error(`Invalid compare. Use one of: ${supported}.`);
	error.code = 'INVALID_REQUEST';
	return error;
}

function deriveGroupByBucketConfidence(count) {
	if (count >= GROUP_BY_BUCKET_CONFIDENCE_THRESHOLDS.high) {
		return 'high';
	}
	if (count >= GROUP_BY_BUCKET_CONFIDENCE_THRESHOLDS.medium) {
		return 'medium';
	}
	return 'low';
}

function bucketKeyFromAxes(axes, doc) {
	const key = {};
	let skip = false;
	for (const axis of axes) {
		let rawValue;
		if (axis === 'setupType') {
			rawValue = typeof doc.setupType === 'string' && doc.setupType.trim()
				? doc.setupType.trim()
				: null;
		} else if (axis === 'timeframe') {
			rawValue = typeof doc.timeframe === 'string' && doc.timeframe.trim()
				? doc.timeframe.trim()
				: null;
		} else if (axis === 'exchange') {
			rawValue = doc.exchange || null;
		} else if (axis === 'window') {
			rawValue = doc.outcomeWindow || (Array.isArray(doc.outcomes) && doc.outcomes[0] && doc.outcomes[0].window) || null;
		}
		if (!rawValue) {
			skip = true;
			break;
		}
		key[axis] = rawValue;
	}
	if (skip) {
		return null;
	}
	return key;
}

function buildBucketFromGroup(evaluatedDocs) {
	const accumulator = createWindowAccumulator();
	for (const doc of evaluatedDocs) {
		const outcomes = doc.outcomes || {};
		for (const outcome of Object.values(outcomes)) {
			if (outcome && outcome.status === 'evaluated') {
				accumulateWindowBucket(accumulator, doc, outcome, 'ALL');
			}
		}
	}
	if (!accumulator.ALL || accumulator.ALL.totalWinsEvaluated === 0) {
		return {
			totalSignals: 0,
			hitRatePercent: 0,
			targetEligibleWindows: 0,
			stopEligibleWindows: 0,
			targetHitRatePercent: 0,
			stopHitRatePercent: 0,
			expectancyR: null,
			expectancySampleCount: 0,
			averageRiskRewardRatio: null,
			avgRrr: null,
			averageReturnPercent: 0,
			averageMfePercent: 0,
			averageMaePercent: 0,
			maxAdverseExcursionPercent: 0,
		};
	}
	return buildWindowStatsShape(accumulator.ALL);
}

function buildComparisonWindow(parsedFrom, parsedTo) {
	const toMs = parsedTo.getTime();
	const fromMs = parsedFrom.getTime();
	return {
		current: {
			from: parsedFrom.toISOString(),
			to: parsedTo.toISOString(),
			durationMs: Math.max(0, toMs - fromMs),
		},
		baseline: {
			from: new Date(fromMs - COMPARE_WINDOW_MS).toISOString(),
			to: new Date(toMs - COMPARE_WINDOW_MS).toISOString(),
			durationMs: COMPARE_WINDOW_MS,
		},
	};
}

async function fetchOutcomeDocs(firestore, parsedFrom, parsedTo, { filters = null, abortSignal = null } = {}) {
	const retentionDays = getSignalOutcomeRetentionDays();
	const retentionCutoffMs = Date.now() - (retentionDays * DAY_MS);
	const effectiveFromMs = Math.max(parsedFrom.getTime(), retentionCutoffMs);
	if (effectiveFromMs > parsedTo.getTime()) {
		return [];
	}
	const effectiveFrom = new Date(effectiveFromMs);
	const targetLimit = 1000;
	const batchSize = Math.min(targetLimit, 100);
	const activeDocs = [];
	let lastDoc = null;
	const hasFilters = Boolean(filters && (filters.symbol || filters.exchange || filters.setupType || filters.status || filters.window));

	while (activeDocs.length < targetLimit) {
		if (abortSignal && abortSignal.aborted) {
			const abortError = abortSignal.reason instanceof Error
				? abortSignal.reason
				: new Error('Outcome query aborted');
			throw abortError;
		}

		let query = firestore
			.collection(COLLECTION_NAME)
			.where('receivedAt', '>=', admin.firestore.Timestamp.fromDate(effectiveFrom))
			.where('receivedAt', '<=', admin.firestore.Timestamp.fromDate(parsedTo))
			.limit(batchSize);

		if (lastDoc) {
			query = query.startAfter(lastDoc);
		}

		let snapshot;
		try {
			snapshot = await query.get();
		} catch (error) {
			throw createStorageUnavailableError(error);
		}

		if (!snapshot || snapshot.empty) {
			break;
		}

		for (const doc of snapshot.docs) {
			const data = doc.data() || {};
			if (isRetentionExpired(data)) {
				continue;
			}
			const receivedAtMs = getTimestampMillis(data.receivedAt);
			if (receivedAtMs !== null && (receivedAtMs < effectiveFromMs || receivedAtMs > parsedTo.getTime())) {
				continue;
			}
			const formatted = {
				...data,
				id: doc.id,
				receivedAt: getDocTimestamp(data),
			};
			if (hasFilters && !matchesOutcomeFilters(formatted, filters)) {
				continue;
			}
			activeDocs.push(formatted);
			if (activeDocs.length >= targetLimit) {
				break;
			}
		}

		if (snapshot.docs.length < batchSize) {
			break;
		}
		lastDoc = snapshot.docs[snapshot.docs.length - 1];
	}

	return activeDocs;
}

function computeRateDelta(currentRate, previousRate, currentEligible, previousEligible) {
	if (currentEligible === 0 || previousEligible === 0) {
		return null;
	}
	return parseFloat((currentRate - previousRate).toFixed(2));
}

function computeScalarDelta(currentValue, previousValue) {
	if (currentValue === null || currentValue === undefined
		|| previousValue === null || previousValue === undefined) {
		return null;
	}
	return parseFloat((currentValue - previousValue).toFixed(4));
}

function buildGroupByBuckets(docs, evaluatedDocs, axes) {
	const groups = new Map();
	const evaluatedSet = new Set(evaluatedDocs);
	for (const doc of docs) {
		const key = bucketKeyFromAxes(axes, doc);
		if (!key) continue;
		const keyStr = JSON.stringify(key);
		if (!groups.has(keyStr)) {
			groups.set(keyStr, { key, members: [], evaluatedMembers: [] });
		}
		groups.get(keyStr).members.push(doc);
		if (evaluatedSet.has(doc)) {
			groups.get(keyStr).evaluatedMembers.push(doc);
		}
	}

	const buckets = [];
	for (const group of groups.values()) {
		const stats = buildBucketFromGroup(group.evaluatedMembers);
		const bucket = {
			groupKey: group.key,
			count: group.members.length,
			evaluatedCount: group.evaluatedMembers.length,
			coveragePercent: group.members.length > 0
				? parseFloat(((group.evaluatedMembers.length / group.members.length) * 100).toFixed(2))
				: 0,
			confidence: deriveGroupByBucketConfidence(group.members.length),
			targetHitRatePercent: stats.targetHitRatePercent,
			stopHitRatePercent: stats.stopHitRatePercent,
			expectancyR: stats.expectancyR,
			hitRatePercent: stats.hitRatePercent,
			targetEligibleWindows: stats.targetEligibleWindows,
			stopEligibleWindows: stats.stopEligibleWindows,
			populationNote: group.members.length < DEFAULT_GROUP_BY_BUCKET_MIN_SIZE
				? `Bucket has ${group.members.length} signals, below the ${DEFAULT_GROUP_BY_BUCKET_MIN_SIZE}-signal noise floor; treat confidence as low.`
				: null,
		};
		buckets.push(bucket);
	}
	buckets.sort((a, b) => (b.count - a.count) || JSON.stringify(a.groupKey).localeCompare(JSON.stringify(b.groupKey)));
	return buckets;
}

function buildSummaryDelta(currentSummary, baselineSummary) {
	return {
		targetHitRatePercent: computeRateDelta(
			currentSummary.targetHitRatePercent,
			baselineSummary.targetHitRatePercent,
			currentSummary.targetEligibleSignalWindows,
			baselineSummary.targetEligibleSignalWindows,
		),
		stopHitRatePercent: computeRateDelta(
			currentSummary.stopHitRatePercent,
			baselineSummary.stopHitRatePercent,
			currentSummary.stopEligibleSignalWindows,
			baselineSummary.stopEligibleSignalWindows,
		),
		expectancyR: computeScalarDelta(currentSummary.expectancyR, baselineSummary.expectancyR),
		count: currentSummary.totalSignalsEvaluated - baselineSummary.totalSignalsEvaluated,
	};
}

function projectBaselineForDelta(baselineDocs) {
	let allTargetHits = 0;
	let allStopHits = 0;
	let allEvaluatedWindows = 0;
	let allTargetEligible = 0;
	let allStopEligible = 0;
	let allTotalR = 0;
	let allRCount = 0;
	const evaluatedDocs = [];
	for (const doc of baselineDocs) {
		const hasTargetBarrier = typeof doc.target === 'number' && Number.isFinite(doc.target) && doc.target > 0;
		const hasStopBarrier = typeof doc.stop === 'number' && Number.isFinite(doc.stop) && doc.stop > 0;
		const outcomesValues = doc.outcomes ? Object.values(doc.outcomes) : [];
		const hasEvaluated = outcomesValues.some((o) => o && o.status === 'evaluated');
		if (hasEvaluated) {
			evaluatedDocs.push(doc);
		}
		for (const outcome of outcomesValues) {
			if (outcome && outcome.status === 'evaluated') {
				allEvaluatedWindows++;
				if (hasTargetBarrier) allTargetEligible++;
				if (hasStopBarrier) allStopEligible++;
				if (outcome.targetHit === true || outcome.firstHit === 'target') allTargetHits++;
				if (outcome.stopHit === true || outcome.firstHit === 'stop') allStopHits++;
				if (typeof outcome.rMultiple === 'number' && Number.isFinite(outcome.rMultiple)) {
					allTotalR += outcome.rMultiple;
					allRCount++;
				}
			}
		}
	}
	const targetHitRatePercent = allTargetEligible > 0 ? parseFloat(((allTargetHits / allTargetEligible) * 100).toFixed(2)) : 0;
	const stopHitRatePercent = allStopEligible > 0 ? parseFloat(((allStopHits / allStopEligible) * 100).toFixed(2)) : 0;
	const expectancyR = allRCount > 0 ? parseFloat((allTotalR / allRCount).toFixed(4)) : null;
	return {
		evaluatedDocs,
		summaryShape: {
			targetHitRatePercent,
			stopHitRatePercent,
			expectancyR,
			totalSignalsEvaluated: evaluatedDocs.length,
			targetEligibleSignalWindows: allTargetEligible,
			stopEligibleSignalWindows: allStopEligible,
		},
	};
}

async function finalizeSummaryWithGroupingAndCompare(summary, axes, compare, groupingContext, compareContext) {
	const finalSummary = { ...summary };
	let baselineDocs = null;
	let baselineEvaluatedByKey = null;

	if (compare && compareContext) {
		baselineDocs = await fetchBaselineDocsForContext(compareContext, groupingContext ? groupingContext.docs : null);
		finalSummary.comparisonWindow = buildComparisonWindow(compareContext.parsedFrom, compareContext.parsedTo);
		if (axes && axes.length > 0) {
			baselineEvaluatedByKey = new Map();
			for (const doc of baselineDocs) {
				const key = bucketKeyFromAxes(axes, doc);
				if (!key) continue;
				const keyStr = JSON.stringify(key);
				if (!baselineEvaluatedByKey.has(keyStr)) {
					baselineEvaluatedByKey.set(keyStr, []);
				}
				const hasEvaluated = Object.values(doc.outcomes || {}).some((o) => o && o.status === 'evaluated');
				if (hasEvaluated) {
					baselineEvaluatedByKey.get(keyStr).push(doc);
				}
			}
		}
	}

	if (axes && axes.length > 0) {
		const buckets = buildGroupByBuckets(
			groupingContext ? groupingContext.docs : [],
			groupingContext ? groupingContext.evaluatedDocs : [],
			axes,
		);
		if (compare && baselineEvaluatedByKey) {
			for (const bucket of buckets) {
				const baselineBucketMembers = baselineEvaluatedByKey.get(JSON.stringify(bucket.groupKey)) || [];
				if (baselineBucketMembers.length === 0) {
					bucket.delta = {
						count: null,
						targetHitRatePercent: null,
						stopHitRatePercent: null,
						expectancyR: null,
					};
					continue;
				}
				const baselineStats = buildBucketFromGroup(baselineBucketMembers);
				bucket.delta = {
					count: bucket.count - baselineBucketMembers.length,
					targetHitRatePercent: computeRateDelta(
						bucket.targetHitRatePercent,
						baselineStats.targetHitRatePercent,
						bucket.targetEligibleWindows,
						baselineStats.targetEligibleWindows,
					),
					stopHitRatePercent: computeRateDelta(
						bucket.stopHitRatePercent,
						baselineStats.stopHitRatePercent,
						bucket.stopEligibleWindows,
						baselineStats.stopEligibleWindows,
					),
					expectancyR: computeScalarDelta(bucket.expectancyR, baselineStats.expectancyR),
				};
			}
		}
		finalSummary.buckets = buckets;
	}

	if (compare && baselineDocs && (!axes || axes.length === 0)) {
		const baseline = projectBaselineForDelta(baselineDocs);
		finalSummary.delta = buildSummaryDelta(compareContext.topLevelSummaryShape, baseline.summaryShape);
	}

	return finalSummary;
}

async function fetchBaselineDocsForContext(compareContext, currentDocs) {
	const { firestore, parsedFrom, filters = null, abortSignal = null } = compareContext;
	if (!firestore) {
		return [];
	}
	const retentionDays = getSignalOutcomeRetentionDays();
	const retentionCutoffMs = Date.now() - (retentionDays * DAY_MS);
	const baselineTo = new Date(parsedFrom.getTime() - 1);
	const baselineFromMs = Math.max(parsedFrom.getTime() - COMPARE_WINDOW_MS, retentionCutoffMs);
	if (baselineFromMs >= baselineTo.getTime()) {
		return [];
	}
	const baselineFrom = new Date(baselineFromMs);
	const baselineDocs = await fetchOutcomeDocs(firestore, baselineFrom, baselineTo, { filters, abortSignal });
	if (currentDocs && currentDocs.length > 0) {
		const currentIds = new Set(currentDocs.map((doc) => doc.id).filter(Boolean));
		return baselineDocs.filter((doc) => !currentIds.has(doc.id));
	}
	return baselineDocs;
}

/**
 * Compute aggregated metrics.
 *
 * Optional grouping/compare support:
 * - `groupBy` accepts a list of axes (1D or 2D) drawn from `setupType`,
 *   `timeframe`, `exchange`, and `window`. When supplied, the response
 *   additionally returns a `buckets[]` array with per-axis `groupKey`,
 *   `count`, `targetHitRatePercent`, `stopHitRatePercent`, `expectancyR`,
 *   `coveragePercent`, and a `confidence` label derived from `count`.
 * - `compare` accepts `last7d` (paired with `previous7d`) to attach a
 *   `delta` object to each bucket and to the top-level rates when no
 *   grouping is supplied. `compare` is mutually exclusive with the
 *   `from`/`to` filters because the response would otherwise be ambiguous.
 */
async function summarizeOutcomes({ from, to, limit, symbol, exchange, setupType, status, window, breakdown, groupBy, compare, signal: abortSignal } = {}) {
	const firestore = AlertStorageService.getFirestore();
	if (!firestore) {
		throw createStorageUnavailableError();
	}
	const requestedBreakdowns = normalizeBreakdownTypes(breakdown);

	const normalizedGroupBy = normalizeGroupBy(groupBy);
	if (normalizedGroupBy.error) {
		throw normalizedGroupBy.error;
	}
	const normalizedCompare = normalizeCompare(compare);
	if (normalizedCompare.error) {
		throw normalizedCompare.error;
	}
	if (normalizedCompare.value && (from || to)) {
		const error = new Error('compare=last7d cannot be combined with from/to filters; pick one or the other so the baseline window stays unambiguous.');
		error.code = 'INVALID_REQUEST';
		throw error;
	}

	const parsedFrom = from ? new Date(from) : new Date(Date.now() - 30 * DAY_MS);
	const parsedTo = to ? new Date(to) : new Date();

	const retentionDays = getSignalOutcomeRetentionDays();
	const retentionCutoffMs = Date.now() - (retentionDays * DAY_MS);
	const effectiveFromMs = from
		? parsedFrom.getTime()
		: Math.max(parsedFrom.getTime(), retentionCutoffMs);
	if (effectiveFromMs > parsedTo.getTime()) {
		return finalizeSummaryWithGroupingAndCompare(
			createEmptyMetricsSummary(requestedBreakdowns, window),
			normalizedGroupBy.value,
			normalizedCompare.value,
			null,
			null,
		);
	}
	const effectiveFrom = new Date(effectiveFromMs);

	const targetLimit = limit || 1000;
	const batchSize = Math.min(targetLimit, 100);
	const matchedDocs = [];
	let lastDoc = null;

	const hasFilters = Boolean(symbol || exchange || setupType || status || window);

	while (matchedDocs.length < targetLimit) {
		if (abortSignal && abortSignal.aborted) {
			const abortError = abortSignal.reason instanceof Error
				? abortSignal.reason
				: new Error('Outcome query aborted');
			throw abortError;
		}

		let query = firestore
			.collection(COLLECTION_NAME)
			.where('receivedAt', '>=', admin.firestore.Timestamp.fromDate(effectiveFrom))
			.where('receivedAt', '<=', admin.firestore.Timestamp.fromDate(parsedTo))
			.limit(batchSize);

		if (lastDoc) {
			query = query.startAfter(lastDoc);
		}

		let snapshot;
		try {
			snapshot = await query.get();
		} catch (error) {
			throw createStorageUnavailableError(error);
		}

		if (!snapshot || snapshot.empty) {
			break;
		}

		for (const doc of snapshot.docs) {
			const data = doc.data() || {};
			if (isRetentionExpired(data)) {
				continue;
			}
			if (normalizedCompare.value) {
				const receivedAtMs = getTimestampMillis(data.receivedAt);
				if (receivedAtMs !== null && (receivedAtMs < effectiveFromMs || receivedAtMs > parsedTo.getTime())) {
					continue;
				}
			}
			if (hasFilters) {
				const formatted = {
					...data,
					id: doc.id,
					receivedAt: getDocTimestamp(data),
				};
				if (!matchesOutcomeFilters(formatted, { symbol, exchange, setupType, status, window, from, to })) {
					continue;
				}
			}
			matchedDocs.push(doc);
			if (matchedDocs.length >= targetLimit) {
				break;
			}
		}

		if (snapshot.docs.length < batchSize) {
			break;
		}
		lastDoc = snapshot.docs[snapshot.docs.length - 1];
	}

	if (matchedDocs.length === 0) {
		return finalizeSummaryWithGroupingAndCompare(
			createEmptyMetricsSummary(requestedBreakdowns, window),
			normalizedGroupBy.value,
			normalizedCompare.value,
			null,
			null,
		);
	}

	const docs = matchedDocs.map(doc => ({
		...doc.data(),
		id: doc.id,
		receivedAt: getDocTimestamp(doc.data()),
	}));

	if (docs.length === 0) {
		return finalizeSummaryWithGroupingAndCompare(
			createEmptyMetricsSummary(requestedBreakdowns, window),
			normalizedGroupBy.value,
			normalizedCompare.value,
			null,
			null,
		);
	}

	const totalSignalsReceived = docs.length;
	let totalSignalsEligible = 0;
	let totalSignalsEvaluated = 0;
	let totalSignalsPending = 0;
	let totalSignalsUnavailable = 0;

	const exchangeBreakdown = {};
	const providerBreakdown = {};
	const entryPriceSourceBreakdown = {};
	const eligibilityBreakdown = {};
	const bySession = {};
	const symbolBreakdownBuckets = new Map();
	const setupBreakdownBuckets = new Map();
	const breakdownState = { truncated: false };

	// Barrier provenance breakdown (issue #809 / CB-???). Mirrors the
	// entryPriceSourceBreakdown shape so operators can see whether
	// target/stop outcomes came from a provider (marketContext) or the
	// NewsAnalyzer.deriveBarriers() heuristic, and how many signals had
	// no barrier provenance recorded at all.
	const barrierSourceBreakdown = {
		derived: { received: 0, eligible: 0, targetHits: 0, stopHits: 0, targetEligible: 0, stopEligible: 0 },
		marketContext: { received: 0, eligible: 0, targetHits: 0, stopHits: 0, targetEligible: 0, stopEligible: 0 },
		none: { received: 0, eligible: 0, targetHits: 0, stopHits: 0, targetEligible: 0, stopEligible: 0 },
	};

	const evaluatedSignals = [];

	for (const doc of docs) {
		const docExchange = doc.exchange || 'UNKNOWN';
		const docSymbol = doc.symbol || 'UNKNOWN';
		const marketDataProvider = doc.marketDataProvider || (docExchange === 'BINANCE' ? 'binance' : 'none');
		const entryPriceSource = doc.entryPriceSource || (doc.price !== null && doc.price !== undefined ? (doc.marketDataProvider || 'unknown') : 'none');

		let docSession = doc.session;
		if (!docSession || typeof docSession !== 'string') {
			if (doc.sessionContext) {
				const map = {
					regular: 'regular',
					pre_open: 'pre',
					after_hours: 'post',
					market_holiday: 'closed',
					crypto_24_7: '24/7',
				};
				docSession = map[doc.sessionContext] || 'unknown';
			} else {
				docSession = 'unknown';
			}
		} else {
			docSession = docSession.toLowerCase();
		}

		if (docSymbol !== 'UNKNOWN') {
			if (!bySession[docSymbol]) {
				bySession[docSymbol] = { regular: 0, pre: 0, post: 0, closed: 0, total: 0 };
			}
			if (Object.prototype.hasOwnProperty.call(bySession[docSymbol], docSession)) {
				bySession[docSymbol][docSession]++;
			}
			bySession[docSymbol].total++;
		}

		const barrierSource = (doc.barriers && typeof doc.barriers.source === 'string')
			? doc.barriers.source
			: 'none';
		if (!barrierSourceBreakdown[barrierSource]) {
			barrierSourceBreakdown[barrierSource] = { received: 0, eligible: 0, targetHits: 0, stopHits: 0, targetEligible: 0, stopEligible: 0 };
		}

		let eligibilityState = doc.eligibilityState;
		if (!eligibilityState) {
			if (docSymbol === 'UNKNOWN' || docExchange === 'UNKNOWN') {
				eligibilityState = 'unparseable_symbol';
			} else if (docExchange !== 'BINANCE' && !equityMarketDataService.isSupportedExchange(docExchange)) {
				eligibilityState = 'unsupported_exchange';
			} else if (doc.price === null || doc.price === undefined) {
				eligibilityState = 'missing_entry_price';
			} else {
				eligibilityState = 'supported_provider';
			}
		}

		const isEligible = eligibilityState === 'supported_provider';
		if (isEligible) {
			totalSignalsEligible++;
		}
		const breakdownBuckets = [];
		if (requestedBreakdowns.includes('symbol')) {
			const identity = getOutcomeBreakdownIdentity('symbol', doc);
			const bucket = getOutcomeBreakdownBucket(symbolBreakdownBuckets, identity.key, identity.dimensions, breakdownState);
			if (bucket) breakdownBuckets.push(bucket);
		}
		if (requestedBreakdowns.includes('setup')) {
			const identity = getOutcomeBreakdownIdentity('setup', doc);
			const bucket = getOutcomeBreakdownBucket(setupBreakdownBuckets, identity.key, identity.dimensions, breakdownState);
			if (bucket) breakdownBuckets.push(bucket);
		}
		for (const bucket of breakdownBuckets) {
			bucket.received++;
			if (isEligible) bucket.eligible++;
		}

		eligibilityBreakdown[eligibilityState] = (eligibilityBreakdown[eligibilityState] || 0) + 1;
		entryPriceSourceBreakdown[entryPriceSource] = (entryPriceSourceBreakdown[entryPriceSource] || 0) + 1;
		barrierSourceBreakdown[barrierSource].received++;
		if (isEligible) {
			barrierSourceBreakdown[barrierSource].eligible++;
		}

		if (!exchangeBreakdown[docExchange]) {
			exchangeBreakdown[docExchange] = createCoverageBucket();
		}
		if (!providerBreakdown[marketDataProvider]) {
			providerBreakdown[marketDataProvider] = createCoverageBucket();
		}
		exchangeBreakdown[docExchange].received++;
		providerBreakdown[marketDataProvider].received++;
		if (isEligible) {
			exchangeBreakdown[docExchange].eligible++;
			providerBreakdown[marketDataProvider].eligible++;
		}

		const outcomesValues = doc.outcomes ? Object.values(doc.outcomes) : [];
		// When a window filter is set, "evaluated" only counts windows that match the requested filter
		const winOutcomeKeys = window
			? [Object.keys(WINDOW_CONFIGS).find(k => k.toLowerCase() === window.toLowerCase()) || window]
			: Object.keys(doc.outcomes || {});
		const winOutcomeValues = winOutcomeKeys.map(k => doc.outcomes ? doc.outcomes[k] : null).filter(Boolean);
		const hasEvaluated = winOutcomeValues.length > 0 && winOutcomeValues.some(o => o.status === 'evaluated');
		const hasPending = doc.outcomeEvaluated === false && winOutcomeValues.some(o => o.status === 'pending');

		if (hasEvaluated) {
			totalSignalsEvaluated++;
			exchangeBreakdown[docExchange].evaluated++;
			providerBreakdown[marketDataProvider].evaluated++;
			evaluatedSignals.push(doc);
			for (const bucket of breakdownBuckets) bucket.evaluated++;
		} else if (hasPending) {
			totalSignalsPending++;
			exchangeBreakdown[docExchange].pending++;
			providerBreakdown[marketDataProvider].pending++;
			for (const bucket of breakdownBuckets) bucket.pending++;
		} else {
			totalSignalsUnavailable++;
			exchangeBreakdown[docExchange].unavailable++;
			providerBreakdown[marketDataProvider].unavailable++;
			for (const bucket of breakdownBuckets) bucket.unavailable++;
		}
	}

	const configuredWindows = getConfiguredOutcomeWindows();
	const windowStats = {};
	const windowKeysToAggregate = window
		? [configuredWindows.find(k => k.toLowerCase() === window.toLowerCase()) || window]
		: configuredWindows;
	if (evaluatedSignals.length > 0) {
		for (const winKey of windowKeysToAggregate) {
			const accumulator = createWindowAccumulator();

			for (const signal of evaluatedSignals) {
				const outcome = signal.outcomes ? signal.outcomes[winKey] : null;
				if (outcome && outcome.status === 'evaluated') {
					if (requestedBreakdowns.includes('symbol')) {
						const identity = getOutcomeBreakdownIdentity('symbol', signal);
						const bucket = symbolBreakdownBuckets.get(identity.key);
						if (bucket) accumulateBreakdownWindow(bucket, signal, outcome, winKey);
					}
					if (requestedBreakdowns.includes('setup')) {
						const identity = getOutcomeBreakdownIdentity('setup', signal);
						const bucket = setupBreakdownBuckets.get(identity.key);
						if (bucket) accumulateBreakdownWindow(bucket, signal, outcome, winKey);
					}
					accumulateWindowBucket(accumulator, signal, outcome, 'ALL');
					const side = signal.side === 'SELL' ? 'SELL' : 'BUY';
					accumulateWindowBucket(accumulator, signal, outcome, side);
					const setupKey = typeof signal.setupType === 'string' && signal.setupType.trim()
						? signal.setupType.trim().toLowerCase()
						: null;
					if (setupKey) {
						accumulateWindowBucket(accumulator, signal, outcome, setupKey);
					}
					// Barrier provenance (issue #809 / CB-???). Aggregate
					// target/stop hits and eligible-window counts per source so
					// summarizeOutcomes() can compare derived vs supplied
					// barriers without flattening the populations.
					const sourceForSignal = (signal.barriers && typeof signal.barriers.source === 'string')
						? signal.barriers.source
						: 'none';
					if (!barrierSourceBreakdown[sourceForSignal]) {
						barrierSourceBreakdown[sourceForSignal] = {
							received: 0,
							eligible: 0,
							targetHits: 0,
							stopHits: 0,
							targetEligible: 0,
							stopEligible: 0,
						};
					}
					const hasTargetBarrier = typeof signal.target === 'number' && Number.isFinite(signal.target) && signal.target > 0;
					const hasStopBarrier = typeof signal.stop === 'number' && Number.isFinite(signal.stop) && signal.stop > 0;
					if (hasTargetBarrier) {
						barrierSourceBreakdown[sourceForSignal].targetEligible++;
						if (outcome.targetHit === true || outcome.firstHit === 'target') {
							barrierSourceBreakdown[sourceForSignal].targetHits++;
						}
					}
					if (hasStopBarrier) {
						barrierSourceBreakdown[sourceForSignal].stopEligible++;
						if (outcome.stopHit === true || outcome.firstHit === 'stop') {
							barrierSourceBreakdown[sourceForSignal].stopHits++;
						}
					}
				}
			}

			if (accumulator.ALL.totalWinsEvaluated > 0) {
				const built = buildWindowStatsShape(accumulator.ALL);
				const bySide = {};
				if (accumulator.BUY.totalWinsEvaluated > 0) {
					bySide.BUY = buildWindowStatsShape(accumulator.BUY);
				}
				if (accumulator.SELL.totalWinsEvaluated > 0) {
					bySide.SELL = buildWindowStatsShape(accumulator.SELL);
				}
				const bySetupType = {};
				for (const [setupKey, bucket] of Object.entries(accumulator)) {
					if (setupKey === 'ALL' || setupKey === 'BUY' || setupKey === 'SELL') continue;
					if (bucket.totalWinsEvaluated > 0) {
						bySetupType[setupKey] = buildWindowStatsShape(bucket);
					}
				}
				windowStats[winKey] = {
					...built,
					...(Object.keys(bySide).length > 0 ? { bySide } : {}),
					...(Object.keys(bySetupType).length > 0 ? { bySetupType } : {}),
				};
			}
		}
	}

	let totalAllMae = 0;
	let maeCount = 0;
	let absoluteMaxMae = 0;
	let totalTokenCost = 0;
	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	let unknownModelPricing = false;
	const unknownModelsSet = new Set();
	let totalProcessingTime = 0;
	let processingTimeCount = 0;

	const falsePositiveCandidates = [];

	for (const signal of evaluatedSignals) {
		if (signal.tokenUsage) {
			totalTokenCost += signal.tokenUsage.totalCost || 0;
			totalInputTokens += signal.tokenUsage.inputTokens || signal.tokenUsage.promptTokens || 0;
			totalOutputTokens += signal.tokenUsage.outputTokens || signal.tokenUsage.completionTokens || 0;
			if (signal.tokenUsage.pricing) {
				if (signal.tokenUsage.pricing.unknownModelPricing) {
					unknownModelPricing = true;
				}
				if (Array.isArray(signal.tokenUsage.pricing.unknownModels)) {
					for (const model of signal.tokenUsage.pricing.unknownModels) {
						if (typeof model === 'string' && model.trim()) {
							unknownModelsSet.add(model.trim());
						}
					}
				}
			}
		}
		if (typeof signal.processingTimeMs === 'number') {
			totalProcessingTime += signal.processingTimeMs;
			processingTimeCount++;
		}

		let worstMae = 0;
		let bestReturn = -Infinity;
		let resolvedReturn = null;

		for (const winKey of windowKeysToAggregate) {
			const outcome = signal.outcomes && signal.outcomes[winKey];
			if (outcome && outcome.status === 'evaluated') {
				if (outcome.maxAdverseExcursion < worstMae) {
					worstMae = outcome.maxAdverseExcursion;
				}
				if (outcome.return > bestReturn) {
					bestReturn = outcome.return;
				}
				resolvedReturn = outcome.return;
			}
		}

		totalAllMae += worstMae;
		maeCount++;
		if (worstMae < absoluteMaxMae) {
			absoluteMaxMae = worstMae;
		}

		const rawScore = typeof signal.score === 'number' && Number.isFinite(signal.score) ? signal.score : null;
		const confidence = rawScore !== null ? Math.abs(rawScore) : null;
		const isHighConfidence = (confidence !== null && confidence >= 0.75)
			|| (signal.source === 'news-monitor' && confidence !== null && confidence >= 0.7);
		// Backward compatibility: Historical records (e.g. news-monitor before score signing)
		// stored unsigned scores (rawScore > 0) for SELL signals. Treat positive SELL scores as legacy
		// unversioned records rather than dropping them as sign-incoherent.
		const isLegacyUnsignedSell = signal.side === 'SELL' && rawScore !== null && rawScore > 0;
		const hasSideSignCoherence = isLegacyUnsignedSell
			|| (signal.side === 'BUY' ? (rawScore === null || rawScore >= 0)
				: signal.side === 'SELL' ? (rawScore === null || rawScore <= 0)
					: true);
		if (isHighConfidence && !hasSideSignCoherence) {
			console.warn(`[signal-outcome] dropping false-positive candidate for ${signal.symbol} (${signal.side}) due to sign-coherence mismatch (score=${rawScore})`);
		} else if (isHighConfidence && (resolvedReturn < -1 || worstMae < -3)) {
			falsePositiveCandidates.push({
				symbol: signal.symbol,
				source: signal.source,
				side: signal.side,
				score: rawScore,
				price: signal.price,
				confidence,
				worstReturn: resolvedReturn,
				worstMae,
			});
		}
	}

	const averageWorstMae = maeCount > 0 ? parseFloat((totalAllMae / maeCount).toFixed(4)) : 0;
	const averageProcessingTimeMs = processingTimeCount > 0 ? Math.round(totalProcessingTime / processingTimeCount) : null;
	let traderPlanSamples = 0;
	let traderPlanHits = 0;
	let traderPlanTotalR = 0;
	let traderPlanRCount = 0;
	for (const signal of evaluatedSignals) {
		if (!isCompleteTraderIntent(signal.traderIntent)) continue;
		const traderOutcome = signal.outcomes?.[signal.traderIntent.horizon]?.traderPlanOutcome;
		if (!traderOutcome) continue;
		traderPlanSamples++;
		if (traderOutcome.targetHit === true) traderPlanHits++;
		if (typeof traderOutcome.rMultiple === 'number' && Number.isFinite(traderOutcome.rMultiple)) {
			traderPlanTotalR += traderOutcome.rMultiple;
			traderPlanRCount++;
		}
	}
	const byTraderPlan = {
		samples: traderPlanSamples,
		hitRatePercent: traderPlanSamples > 0 ? parseFloat(((traderPlanHits / traderPlanSamples) * 100).toFixed(2)) : 0,
		averageRMultiple: traderPlanRCount > 0 ? parseFloat((traderPlanTotalR / traderPlanRCount).toFixed(4)) : null,
	};
	const coveragePercent = totalSignalsReceived > 0 ? parseFloat(((totalSignalsEvaluated / totalSignalsReceived) * 100).toFixed(2)) : 0;
	const isCoverageComplete = totalSignalsEvaluated === totalSignalsReceived;

	let allTargetHits = 0;
	let allStopHits = 0;
	let allEvaluatedWindows = 0;
	let allTargetEligible = 0;
	let allStopEligible = 0;
	let allTotalR = 0;
	let allRCount = 0;

	for (const signal of evaluatedSignals) {
		const hasTargetBarrier = typeof signal.target === 'number' && Number.isFinite(signal.target) && signal.target > 0;
		const hasStopBarrier = typeof signal.stop === 'number' && Number.isFinite(signal.stop) && signal.stop > 0;
		for (const winKey of windowKeysToAggregate) {
			const outcome = signal.outcomes && signal.outcomes[winKey];
			if (outcome && outcome.status === 'evaluated') {
				allEvaluatedWindows++;
				if (hasTargetBarrier) {
					allTargetEligible++;
				}
				if (hasStopBarrier) {
					allStopEligible++;
				}
				if (outcome.targetHit === true || outcome.firstHit === 'target') {
					allTargetHits++;
				}
				if (outcome.stopHit === true || outcome.firstHit === 'stop') {
					allStopHits++;
				}
				if (typeof outcome.rMultiple === 'number' && Number.isFinite(outcome.rMultiple)) {
					allTotalR += outcome.rMultiple;
					allRCount++;
				}
			}
		}
	}

	const overallTargetHitRatePercent = allTargetEligible > 0
		? parseFloat(((allTargetHits / allTargetEligible) * 100).toFixed(2))
		: 0;
	const overallStopHitRatePercent = allStopEligible > 0
		? parseFloat(((allStopHits / allStopEligible) * 100).toFixed(2))
		: 0;
	const overallExpectancyR = allRCount > 0
		? parseFloat((allTotalR / allRCount).toFixed(4))
		: null;

	let totalReactionApprove = 0;
	let totalReactionReject = 0;
	let confidenceSum = 0;
	let confidenceCount = 0;

	for (const doc of docs) {
		const rawScore = typeof doc.score === 'number' && Number.isFinite(doc.score) ? Math.abs(doc.score) : null;
		if (rawScore !== null) {
			confidenceSum += rawScore;
			confidenceCount++;
		}
		if (doc.reactions && typeof doc.reactions === 'object') {
			for (const r of Object.values(doc.reactions)) {
				if (!r || typeof r !== 'object') continue;
				if (r.weight > 0) totalReactionApprove++;
				else if (r.weight < 0) totalReactionReject++;
			}
		}
	}

	const totalReactions = totalReactionApprove + totalReactionReject;
	const avgConfidence = confidenceCount > 0 ? (confidenceSum / confidenceCount) : 0.5;
	const prior = avgConfidence;
	const weightedReactionScore = totalReactions > 0
		? Math.max(0, Math.min(1, parseFloat(((totalReactionApprove + 4 * prior) / (totalReactions + 4)).toFixed(4))))
		: null;

	const reactionsSummary = {
		total: totalReactions,
		approve: totalReactionApprove,
		reject: totalReactionReject,
		approveRate: totalReactions > 0 ? parseFloat((totalReactionApprove / totalReactions).toFixed(4)) : 0,
		weightedScore: weightedReactionScore,
	};

	const summary = {
		available: true,
		totalSignalsReceived,
		totalSignalsEligible,
		totalSignalsEvaluated,
		totalSignalsPending,
		totalSignalsUnavailable,
		coveragePercent,
		isCoverageComplete,
		targetHitRatePercent: overallTargetHitRatePercent,
		stopHitRatePercent: overallStopHitRatePercent,
		expectancyR: overallExpectancyR,
		byTraderPlan,
		populationNote: !isCoverageComplete
			? `Metrics represent ${totalSignalsEvaluated} evaluated signals out of ${totalSignalsReceived} total received signals (${coveragePercent}% coverage).`
			: 'Metrics represent 100% of received signals.',
		exchangeBreakdown,
		providerBreakdown,
		entryPriceSourceBreakdown,
		eligibilityBreakdown,
		bySession,
		barrierSourceBreakdown: Object.fromEntries(
			Object.entries(barrierSourceBreakdown).map(([key, val]) => [
				key,
				{
					received: val.received,
					eligible: val.eligible,
					targetEligible: val.targetEligible || 0,
					stopEligible: val.stopEligible || 0,
					targetHits: val.targetHits || 0,
					stopHits: val.stopHits || 0,
					targetHitRatePercent: (val.targetEligible || 0) > 0
						? parseFloat(((val.targetHits / val.targetEligible) * 100).toFixed(2))
						: 0,
					stopHitRatePercent: (val.stopEligible || 0) > 0
						? parseFloat(((val.stopHits / val.stopEligible) * 100).toFixed(2))
						: 0,
				},
			]),
		),
		windows: windowStats,
		drawdownProxy: {
			averageMaxAdverseExcursionPercent: averageWorstMae,
			absoluteMaxAdverseExcursionPercent: parseFloat(absoluteMaxMae.toFixed(4)),
		},
		falsePositiveCandidatesCount: falsePositiveCandidates.length,
		falsePositiveCandidates: falsePositiveCandidates.slice(0, 5),
		reactions: reactionsSummary,
		latencyCostMetadata: {
			averageProcessingTimeMs,
			tokenUsage: {
				inputTokens: totalInputTokens,
				outputTokens: totalOutputTokens,
				totalCost: parseFloat(totalTokenCost.toFixed(6)),
				pricing: {
					unknownModelPricing,
					unknownModels: Array.from(unknownModelsSet),
				},
			},
		},
		cooccurrence: buildSummaryCooccurrenceSection(docs, {
			window,
			parsedFrom: effectiveFrom,
			parsedTo,
		}),
	};
	if (requestedBreakdowns.includes('symbol')) {
		summary.symbolBreakdown = sortOutcomeBreakdown(symbolBreakdownBuckets, 'symbol');
	}
	if (requestedBreakdowns.includes('setup')) {
		summary.setupBreakdown = sortOutcomeBreakdown(setupBreakdownBuckets, 'setupType');
	}
	if (requestedBreakdowns.length > 0) {
		summary.truncated = breakdownState.truncated;
		recordBreakdownRuntimeMetrics(
			(symbolBreakdownBuckets.size + setupBreakdownBuckets.size),
			breakdownState.truncated,
		);
	}

	const topLevelSummaryShape = {
		targetHitRatePercent: overallTargetHitRatePercent,
		stopHitRatePercent: overallStopHitRatePercent,
		expectancyR: overallExpectancyR,
		totalSignalsEvaluated,
		targetEligibleSignalWindows: allTargetEligible,
		stopEligibleSignalWindows: allStopEligible,
	};

	const groupingContext = normalizedGroupBy.value.length > 0
		? {
			axes: normalizedGroupBy.value,
			docs,
			evaluatedDocs: evaluatedSignals,
		}
		: null;

	const compareFilters = hasFilters
		? { symbol, exchange, setupType, status, window }
		: null;

	return finalizeSummaryWithGroupingAndCompare(
		summary,
		normalizedGroupBy.value,
		normalizedCompare.value,
		groupingContext,
		{
			topLevelSummaryShape,
			parsedFrom,
			parsedTo,
			firestore,
			filters: compareFilters,
			abortSignal,
		},
	);
}

async function getMetricsSummary({ from, to, limit, breakdown } = {}) {
	if (!isEnabled()) {
		return 'No measurements found';
	}

	try {
		const summary = await summarizeOutcomes({ from, to, limit, breakdown });
		if (!summary || !summary.available || summary.totalSignalsReceived === 0) {
			return 'No measurements found';
		}
		const { available, ...rest } = summary;
		return rest;
	} catch (error) {
		console.warn('[SignalOutcomeService] Failed to compute metrics summary:', error.message);
		return 'No measurements found';
	}
}

function createStorageUnavailableError(cause) {
	const error = new Error('Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.');
	error.code = STORAGE_UNAVAILABLE_CODE;
	if (cause) {
		error.cause = cause;
	}
	return error;
}

function createExportAbortedError() {
	const error = new Error('Signal outcome export query was aborted');
	error.name = 'AbortError';
	error.code = 'ABORTED';
	return error;
}

function clampOutcomeLimit(limit) {
	if (!Number.isInteger(limit) || limit < 1) {
		return DEFAULT_LIMIT;
	}
	return Math.min(limit, MAX_LIMIT);
}

function getNumericValue(value) {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function summarizeTokenUsage(tokenUsage) {
	if (!tokenUsage || typeof tokenUsage !== 'object') {
		return null;
	}

	const result = {
		inputTokens: getNumericValue(tokenUsage.inputTokens || tokenUsage.promptTokens),
		outputTokens: getNumericValue(tokenUsage.outputTokens || tokenUsage.completionTokens),
		totalTokens: getNumericValue(tokenUsage.totalTokens || tokenUsage.total),
		totalCost: getNumericValue(tokenUsage.totalCost),
	};

	if (tokenUsage.pricing && typeof tokenUsage.pricing === 'object') {
		result.pricing = {
			unknownModelPricing: Boolean(tokenUsage.pricing.unknownModelPricing),
			unknownModels: Array.isArray(tokenUsage.pricing.unknownModels)
				? [...tokenUsage.pricing.unknownModels]
				: [],
		};
	}

	return result;
}

function getDocTimestamp(data) {
	if (!data || typeof data !== 'object') {
		return null;
	}

	return getTimestampIso(data.receivedAt);
}

function getTimestampIso(value) {
	if (value && typeof value.toDate === 'function') {
		return value.toDate().toISOString();
	}

	if (value instanceof Date) {
		return value.toISOString();
	}

	if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
		return new Date(value).toISOString();
	}

	return null;
}

function getDocCursorValues(doc) {
	if (!doc || typeof doc.data !== 'function') {
		return null;
	}

	const data = doc.data() || {};
	const receivedAt = getDocTimestamp(data);
	if (!receivedAt || typeof doc.id !== 'string' || !doc.id) {
		return null;
	}

	return {
		receivedAt,
		documentId: doc.id,
	};
}

function buildParsedCursorTimestamp(parsedCursor) {
	return admin.firestore.Timestamp.fromDate(new Date(parsedCursor.receivedAt));
}

function formatOutcomeDocument(doc) {
	const data = doc.data() || {};
	const receivedAt = getDocTimestamp(data);

	const formatted = {
		id: doc.id,
		receivedAt,
		requestId: typeof data.requestId === 'string' ? data.requestId : 'unknown',
		source: typeof data.source === 'string' ? data.source : 'unknown',
		symbol: typeof data.symbol === 'string' ? data.symbol : 'UNKNOWN',
		exchange: typeof data.exchange === 'string' ? data.exchange : 'UNKNOWN',
		assetClass: typeof data.assetClass === 'string' ? data.assetClass : null,
		timeframe: typeof data.timeframe === 'string' ? data.timeframe : null,
		setupType: typeof data.setupType === 'string' ? data.setupType : null,
		score: typeof data.score === 'number' && Number.isFinite(data.score) ? data.score : null,
		side: data.side === 'SELL' ? 'SELL' : 'BUY',
		price: typeof data.price === 'number' && Number.isFinite(data.price) ? data.price : null,
		entryPriceSource: typeof data.entryPriceSource === 'string' ? data.entryPriceSource : null,
		stop: typeof data.stop === 'number' && Number.isFinite(data.stop) ? data.stop : null,
		target: typeof data.target === 'number' && Number.isFinite(data.target) ? data.target : null,
		invalidationLevel: typeof data.invalidationLevel === 'number' && Number.isFinite(data.invalidationLevel)
			? data.invalidationLevel
			: (typeof data.stop === 'number' && Number.isFinite(data.stop) ? data.stop : null),
		targetLevel: typeof data.targetLevel === 'number' && Number.isFinite(data.targetLevel)
			? data.targetLevel
			: (typeof data.target === 'number' && Number.isFinite(data.target) ? data.target : null),
		riskRewardRatio: typeof data.riskRewardRatio === 'number' && Number.isFinite(data.riskRewardRatio)
			? data.riskRewardRatio
			: null,
		marketDataProvider: typeof data.marketDataProvider === 'string' ? data.marketDataProvider : null,
		eligibilityState: typeof data.eligibilityState === 'string' ? data.eligibilityState : null,
		eligibilityReason: typeof data.eligibilityReason === 'string' ? data.eligibilityReason : null,
		outcomeEvaluated: Boolean(data.outcomeEvaluated),
		outcomes: data.outcomes && typeof data.outcomes === 'object' ? data.outcomes : {},
		sources: Array.isArray(data.sources) ? data.sources : [],
		tokenUsage: summarizeTokenUsage(data.tokenUsage),
		processingTimeMs: typeof data.processingTimeMs === 'number' && Number.isFinite(data.processingTimeMs) ? data.processingTimeMs : null,
		...(data.traderIntent && typeof data.traderIntent === 'object' ? { traderIntent: data.traderIntent } : {}),
		...((data.promptProvenance && typeof data.promptProvenance === 'object')
			? { promptProvenance: data.promptProvenance }
			: (data.prompt_provenance && typeof data.prompt_provenance === 'object'
				? { promptProvenance: data.prompt_provenance }
				: {})),
	};

	if (Object.prototype.hasOwnProperty.call(data, 'sessionContext')) {
		Object.assign(formatted, {
			observedAt: getTimestampIso(data.observedAt),
			decisionBarClosedAt: getTimestampIso(data.decisionBarClosedAt),
			tradableAt: getTimestampIso(data.tradableAt),
			anchorMode: typeof data.anchorMode === 'string' ? data.anchorMode : null,
			anchorVersion: typeof data.anchorVersion === 'string' ? data.anchorVersion : null,
			calendarId: typeof data.calendarId === 'string' ? data.calendarId : null,
			calendarTimeZone: typeof data.calendarTimeZone === 'string' ? data.calendarTimeZone : null,
			sessionContext: typeof data.sessionContext === 'string' ? data.sessionContext : null,
			measurementCohort: typeof data.measurementCohort === 'string' ? data.measurementCohort : null,
			observedPrice: typeof data.observedPrice === 'number' && Number.isFinite(data.observedPrice) ? data.observedPrice : null,
			tradablePrice: typeof data.tradablePrice === 'number' && Number.isFinite(data.tradablePrice) ? data.tradablePrice : null,
		});
	}

	if (data.deployment && typeof data.deployment === 'object') {
		formatted.deployment = {
			platform: typeof data.deployment.platform === 'string' ? data.deployment.platform : null,
			gitSha: typeof data.deployment.gitSha === 'string' ? data.deployment.gitSha : null,
			service: typeof data.deployment.service === 'string' ? data.deployment.service : null,
			runtimeVersion: typeof data.deployment.runtimeVersion === 'string' ? data.deployment.runtimeVersion : null,
		};
	}

	return formatted;
}

function matchesOutcomeFilters(outcome, { symbol, exchange, setupType, status, window, from, to }) {
	if (from && outcome.receivedAt && new Date(outcome.receivedAt) < new Date(from)) {
		return false;
	}
	if (to && outcome.receivedAt && new Date(outcome.receivedAt) > new Date(to)) {
		return false;
	}
	if (symbol) {
		const targetSymbol = symbol.includes(':') ? symbol.split(':')[1].toUpperCase() : symbol.toUpperCase();
		if ((outcome.symbol || '').toUpperCase() !== targetSymbol) {
			return false;
		}
		if (symbol.includes(':') && !exchange) {
			const inferredExchange = symbol.split(':')[0].toUpperCase();
			if ((outcome.exchange || '').toUpperCase() !== inferredExchange) {
				return false;
			}
		}
	}
	if (exchange) {
		if ((outcome.exchange || '').toUpperCase() !== exchange.toUpperCase()) {
			return false;
		}
	}
	if (typeof setupType === 'string' && setupType.trim()) {
		if ((outcome.setupType || '').trim().toLowerCase() !== setupType.trim().toLowerCase()) {
			return false;
		}
	}
	if (window && status) {
		const winKey = window === '1M' ? '1M' : Object.keys(WINDOW_CONFIGS).find(k => k.toLowerCase() === window.toLowerCase()) || window;
		const winOutcome = outcome.outcomes && outcome.outcomes[winKey];
		if (!winOutcome || winOutcome.status !== status) {
			return false;
		}
	} else if (window) {
		const winKey = window === '1M' ? '1M' : Object.keys(WINDOW_CONFIGS).find(k => k.toLowerCase() === window.toLowerCase()) || window;
		if (!outcome.outcomes || !outcome.outcomes[winKey]) {
			return false;
		}
	} else if (status) {
		const outcomesList = Object.values(outcome.outcomes || {});
		if (status === 'evaluated') {
			const hasEvaluated = outcomesList.some(o => o.status === 'evaluated');
			if (!hasEvaluated) return false;
		} else if (status === 'pending') {
			const hasPending = outcome.outcomeEvaluated === false && outcomesList.some(o => o.status === 'pending');
			if (!hasPending) return false;
		} else if (status === 'unavailable') {
			const hasEvaluated = outcomesList.some(o => o.status === 'evaluated');
			const hasPending = outcome.outcomeEvaluated === false && outcomesList.some(o => o.status === 'pending');
			if (hasEvaluated || hasPending) return false;
		}
	}
	return true;
}

async function listOutcomes({
	before,
	limit = DEFAULT_LIMIT,
	symbol,
	exchange,
	status,
	window,
	from,
	to,
	signal,
	maxScanDocs,
} = {}) {
	if (!isEnabled()) {
		return null;
	}

	const firestore = AlertStorageService.getFirestore();
	if (!firestore) {
		throw createStorageUnavailableError();
	}

	const pageSize = clampOutcomeLimit(limit);
	const targetCount = pageSize + 1;
	const scanLimit = Math.max(targetCount, MAX_LIMIT);
	const matches = [];
	const parsedBeforeCursor = before
		? parseAlertPaginationCursor(before)
		: null;
	if (before && !parsedBeforeCursor) {
		const error = new Error(INVALID_CURSOR_MESSAGE);
		error.code = 'INVALID_REQUEST';
		throw error;
	}

	let pageCursor = parsedBeforeCursor
		? {
			receivedAt: parsedBeforeCursor.receivedAt,
			documentId: parsedBeforeCursor.documentId,
		}
		: null;

	let totalScanned = 0;

	while (matches.length < targetCount) {
		if (signal && signal.aborted) {
			const abortErr = new Error('Signal outcome listing query was aborted');
			abortErr.name = 'AbortError';
			abortErr.code = 'ABORTED';
			throw abortErr;
		}

		let query = firestore
			.collection(COLLECTION_NAME)
			.orderBy('receivedAt', 'desc')
			.orderBy(admin.firestore.FieldPath.documentId(), 'desc')
			.limit(scanLimit);

		if (pageCursor) {
			const cursorTimestamp = buildParsedCursorTimestamp(pageCursor);
			if (pageCursor.documentId) {
				query = query.startAfter(cursorTimestamp, pageCursor.documentId);
			} else {
				query = query.where('receivedAt', '<', cursorTimestamp);
			}
		}

		let snapshot;
		try {
			snapshot = await query.get();
		} catch (error) {
			console.warn('[SignalOutcomeService] Failed to read signal outcomes from Firestore:', error.message);
			throw createStorageUnavailableError(error);
		}

		if (signal && signal.aborted) {
			const abortErr = new Error('Signal outcome listing query was aborted');
			abortErr.name = 'AbortError';
			abortErr.code = 'ABORTED';
			throw abortErr;
		}

		if (!snapshot || snapshot.empty || !Array.isArray(snapshot.docs) || snapshot.docs.length === 0) {
			break;
		}

		totalScanned += snapshot.docs.length;

		for (const doc of snapshot.docs) {
			if (isRetentionExpired(doc.data() || {})) {
				continue;
			}
			const formatted = formatOutcomeDocument(doc);
			if (matchesOutcomeFilters(formatted, { symbol, exchange, status, window, from, to })) {
				matches.push(formatted);
				if (matches.length >= targetCount) {
					break;
				}
			}
		}

		const lastDocCursor = getDocCursorValues(snapshot.docs[snapshot.docs.length - 1]);
		if (!lastDocCursor) {
			break;
		}

		pageCursor = lastDocCursor;
		if (snapshot.docs.length < scanLimit || (maxScanDocs && totalScanned >= maxScanDocs)) {
			break;
		}
	}

	const outcomes = matches.slice(0, pageSize);
	return {
		outcomes,
		hasMore: matches.length > pageSize,
		nextBefore: outcomes.length > 0
			? encodeAlertPaginationCursor(outcomes[outcomes.length - 1])
			: null,
	};
}

async function getOutcomeById(outcomeId) {
	if (!isEnabled() || typeof outcomeId !== 'string' || !outcomeId.trim()) {
		return null;
	}
	const firestore = AlertStorageService.getFirestore();
	if (!firestore) {
		throw createStorageUnavailableError();
	}
	let snapshot;
	try {
		snapshot = await firestore.collection(COLLECTION_NAME).doc(outcomeId.trim()).get();
	} catch (error) {
		console.warn('[SignalOutcomeService] Failed to read signal outcome from Firestore:', error.message);
		throw createStorageUnavailableError(error);
	}
	if (!snapshot || !snapshot.exists || isRetentionExpired(snapshot.data() || {})) {
		return null;
	}
	return formatOutcomeDocument(snapshot);
}

function buildOutcomeExportWindow({ from, to, limit } = {}) {
	if (!from || !to) {
		const error = new Error('Export requests require bounded from and to ISO-8601 timestamps.');
		error.code = 'INVALID_REQUEST';
		throw error;
	}
	const parsedFrom = new Date(from);
	const parsedTo = new Date(to);
	if (Number.isNaN(parsedFrom.getTime()) || Number.isNaN(parsedTo.getTime())) {
		const error = new Error('Invalid export window. Use ISO-8601 timestamps.');
		error.code = 'INVALID_REQUEST';
		throw error;
	}
	if (parsedFrom.getTime() > parsedTo.getTime()) {
		const error = new Error('Invalid export window. from must be before or equal to to.');
		error.code = 'INVALID_REQUEST';
		throw error;
	}
	if (parsedTo.getTime() - parsedFrom.getTime() > MAX_EXPORT_WINDOW_DAYS * 24 * 60 * 60 * 1000) {
		const error = new Error(`Invalid export window. Maximum export window is ${MAX_EXPORT_WINDOW_DAYS} days.`);
		error.code = 'INVALID_REQUEST';
		throw error;
	}
	const normalizedLimit = Number.isInteger(limit) && limit >= 1
		? Math.min(limit, MAX_EXPORT_LIMIT)
		: DEFAULT_EXPORT_LIMIT;
	return {
		from: parsedFrom.toISOString(),
		to: parsedTo.toISOString(),
		limit: normalizedLimit,
		maxDays: MAX_EXPORT_WINDOW_DAYS,
	};
}

function formatOutcomeExportRecord(doc) {
	const outcome = formatOutcomeDocument(doc);
	return {
		id: outcome.id,
		receivedAt: outcome.receivedAt,
		source: outcome.source,
		symbol: outcome.symbol,
		exchange: outcome.exchange,
		side: outcome.side,
		price: outcome.price,
		setupType: outcome.setupType,
		score: outcome.score,
		traderIntent: outcome.traderIntent,
		outcomes: outcome.outcomes,
	};
}

async function exportOutcomes({ from, to, limit, symbol, exchange, setupType, signal, maxScanDocs } = {}) {
	if (!isEnabled()) {
		return null;
	}
	const firestore = AlertStorageService.getFirestore();
	if (!firestore) {
		throw createStorageUnavailableError();
	}
	const window = buildOutcomeExportWindow({ from, to, limit });
	const scanLimit = Math.max(window.limit, MAX_LIMIT);
	const scanBudget = Number.isSafeInteger(maxScanDocs) && maxScanDocs > 0
		? Math.min(maxScanDocs, MAX_EXPORT_SCAN_DOCS)
		: MAX_EXPORT_SCAN_DOCS;
	const outcomes = [];
	let totalScanned = 0;
	let pageCursor = null;
	while (outcomes.length < window.limit) {
		if (signal && signal.aborted) {
			throw createExportAbortedError();
		}
		const remainingScanBudget = scanBudget - totalScanned;
		const queryLimit = Math.min(scanLimit, remainingScanBudget);
		let query = firestore
			.collection(COLLECTION_NAME)
			.where('receivedAt', '>=', admin.firestore.Timestamp.fromDate(new Date(window.from)))
			.where('receivedAt', '<=', admin.firestore.Timestamp.fromDate(new Date(window.to)))
			.orderBy('receivedAt', 'desc')
			.orderBy(admin.firestore.FieldPath.documentId(), 'desc');
		if (pageCursor) {
			query = query.startAfter(buildParsedCursorTimestamp(pageCursor), pageCursor.documentId);
		}
		let snapshot;
		try {
			snapshot = await query.limit(queryLimit).get();
		} catch (error) {
			if (signal && signal.aborted) {
				throw createExportAbortedError();
			}
			console.warn('[SignalOutcomeService] Failed to export signal outcomes from Firestore:', error.message);
			throw createStorageUnavailableError(error);
		}
		if (signal && signal.aborted) {
			throw createExportAbortedError();
		}
		if (!snapshot || !Array.isArray(snapshot.docs) || snapshot.docs.length === 0) {
			break;
		}
		totalScanned += snapshot.docs.length;
		for (const doc of snapshot.docs) {
			if (isRetentionExpired(doc.data() || {})) {
				continue;
			}
			const outcome = formatOutcomeExportRecord(doc);
			if (!matchesOutcomeFilters(outcome, {
				symbol,
				exchange,
				setupType,
				from: window.from,
				to: window.to,
			})) {
				continue;
			}
			outcomes.push(outcome);
			if (outcomes.length >= window.limit) {
				break;
			}
		}
		if (outcomes.length >= window.limit) {
			break;
		}
		if (snapshot.docs.length < queryLimit) {
			break;
		}
		if (totalScanned >= scanBudget) {
			const error = new Error(`Outcome export could not complete within the ${scanBudget}-document scan limit. Narrow the time range or add a filter and retry.`);
			error.code = 'INVALID_REQUEST';
			throw error;
		}
		pageCursor = getDocCursorValues(snapshot.docs[snapshot.docs.length - 1]);
		if (!pageCursor) {
			const error = new Error(`Outcome export could not complete within the ${scanBudget}-document scan limit. Narrow the time range or add a filter and retry.`);
			error.code = 'INVALID_REQUEST';
			throw error;
		}
	}
	return { window, outcomes };
}

const CALIBRATION_DEFAULT_BUCKETS = [
	{ range: '0.70-0.75', min: 0.70, max: 0.75 },
	{ range: '0.75-0.80', min: 0.75, max: 0.80 },
	{ range: '0.80-0.85', min: 0.80, max: 0.85 },
	{ range: '0.85-0.90', min: 0.85, max: 0.90 },
	{ range: '0.90-1.00', min: 0.90, max: 1.00 },
];

function getSignalConfidenceScore(doc) {
	const conf = normalizeConfidenceScore(doc?.confidenceScore);
	if (CALIBRATION_SCANNER_SOURCES.includes(doc?.source)) {
		if (doc?.confidenceScoreOrigin === 'explicit') return conf;
		if (doc?.confidenceScoreOrigin !== undefined && doc?.confidenceScoreOrigin !== null) return null;

		// Legacy rows with a different or unusable score could only have an explicit confidence value.
		const legacyScore = normalizeConfidenceScore(doc?.score);
		return conf !== null && (legacyScore === null || legacyScore !== conf) ? conf : null;
	}
	if (conf !== null) return conf;
	const sc = normalizeConfidenceScore(doc?.score);
	if (sc !== null) return sc;
	return null;
}

/**
 * Computes confidence calibration buckets, hit rates, and threshold suggestion from evaluated signal outcome docs.
 */
function computeCalibration(docs = [], options = {}) {
	const targetWindow = (options.window && typeof options.window === 'string' ? options.window.toLowerCase() : '4h');
	const targetWindowKey = Object.keys(WINDOW_CONFIGS).find(k => k.toLowerCase() === targetWindow) || targetWindow;
	const minOutcomes = options.minOutcomes !== undefined ? options.minOutcomes : 20;

	const scoredDocs = [];
	let hasSub70 = false;
	for (const doc of docs) {
		if (!doc) continue;
		const targetOutcome = doc.outcomes && doc.outcomes[targetWindowKey];
		if (!targetOutcome || targetOutcome.status !== 'evaluated') continue;
		const score = getSignalConfidenceScore(doc);
		if (score === null) continue;
		if (score < 0.70) hasSub70 = true;
		scoredDocs.push({ doc, score });
	}

	function isTargetHit(doc) {
		const outcome = doc.outcomes && doc.outcomes[targetWindowKey];
		if (!outcome) return false;
		if (outcome.targetHit === true || outcome.firstHit === 'target') return true;
		const hasTargetBarrier = typeof doc.target === 'number' && Number.isFinite(doc.target) && doc.target > 0;
		if (!hasTargetBarrier && typeof outcome.return === 'number' && outcome.return > 0) return true;
		return false;
	}

	const bucketDefs = hasSub70
		? [{ range: '<0.70', min: 0.00, max: 0.70 }, ...CALIBRATION_DEFAULT_BUCKETS]
		: CALIBRATION_DEFAULT_BUCKETS.map(b => ({ ...b }));

	const buckets = bucketDefs.map(def => {
		const matching = scoredDocs.filter(({ score }) => {
			if (def.max === 1.00) {
				return score >= def.min && score <= def.max;
			}
			return score >= def.min && score < def.max;
		});

		const bucketDocs = matching.map(m => m.doc);
		const count = bucketDocs.length;

		// 1h returns
		const docs1h = bucketDocs.filter(d => d.outcomes && d.outcomes['1h'] && d.outcomes['1h'].status === 'evaluated' && typeof d.outcomes['1h'].return === 'number' && Number.isFinite(d.outcomes['1h'].return));
		const avgReturn1h = docs1h.length > 0
			? parseFloat((docs1h.reduce((acc, d) => acc + d.outcomes['1h'].return, 0) / docs1h.length).toFixed(2))
			: null;

		// 4h returns
		const docs4h = bucketDocs.filter(d => d.outcomes && d.outcomes['4h'] && d.outcomes['4h'].status === 'evaluated' && typeof d.outcomes['4h'].return === 'number' && Number.isFinite(d.outcomes['4h'].return));
		const avgReturn4h = docs4h.length > 0
			? parseFloat((docs4h.reduce((acc, d) => acc + d.outcomes['4h'].return, 0) / docs4h.length).toFixed(2))
			: null;

		// Target hit rate for targetWindowKey
		const targetHits = bucketDocs.filter(d => isTargetHit(d)).length;
		const targetHitRate = bucketDocs.length > 0
			? parseFloat((targetHits / bucketDocs.length).toFixed(2))
			: 0;

		return {
			range: def.range,
			count,
			avgReturn1h,
			avgReturn4h,
			targetHitRate,
			_min: def.min,
			_max: def.max,
		};
	});

	const totalScoredAlerts = scoredDocs.length;
	const cleanBuckets = buckets.map(({ _min, _max, ...rest }) => rest);

	if (totalScoredAlerts < minOutcomes) {
		return {
			available: false,
			totalScoredAlerts,
			buckets: cleanBuckets,
			suggestedThreshold: null,
			suggestedThresholdRationale: `Insufficient data: fewer than ${minOutcomes} evaluated outcomes with confidence scores (found ${totalScoredAlerts})`,
		};
	}

	// Evaluate candidate thresholds (bucket minimums) based on cumulative population (score >= threshold)
	const candidates = buckets.map(b => {
		const cumulativeDocs = scoredDocs.filter(d => d.score >= b._min);
		const cumulativeHits = cumulativeDocs.filter(d => isTargetHit(d.doc)).length;
		const cumulativeHitRate = cumulativeDocs.length > 0
			? parseFloat((cumulativeHits / cumulativeDocs.length).toFixed(4))
			: 0;
		return {
			bucket: b,
			threshold: b._min,
			cumulativeCount: cumulativeDocs.length,
			cumulativeHitRate,
		};
	});

	const minCandidateSample = options.minCandidateSample !== undefined ? options.minCandidateSample : Math.min(minOutcomes, 5);

	// Find the lowest candidate threshold where both the individual bucket and cumulative population achieve >= 50% hit rate with sufficient sample
	const qualifyingIndex = candidates.findIndex(c =>
		c.cumulativeCount >= minCandidateSample &&
		c.cumulativeHitRate >= 0.50 &&
		c.bucket.targetHitRate >= 0.50,
	);
	if (qualifyingIndex === -1) {
		return {
			available: true,
			totalScoredAlerts,
			buckets: cleanBuckets,
			suggestedThreshold: null,
			suggestedThresholdRationale: `No confidence threshold achieved ≥50% cumulative target hit rate at ${targetWindowKey} window`,
		};
	}

	const qualifyingCandidate = candidates[qualifyingIndex];
	let suggestedThreshold = qualifyingCandidate.threshold;

	// Linearly interpolate if a preceding bucket with data had < 50% hit rate
	if (qualifyingIndex > 0) {
		const prevCandidate = candidates[qualifyingIndex - 1];
		if (prevCandidate && prevCandidate.bucket.count > 0 && prevCandidate.bucket.targetHitRate < 0.50 && qualifyingCandidate.bucket.targetHitRate > prevCandidate.bucket.targetHitRate) {
			const interpolated = qualifyingCandidate.threshold +
				((0.50 - prevCandidate.bucket.targetHitRate) / (qualifyingCandidate.bucket.targetHitRate - prevCandidate.bucket.targetHitRate)) *
				(qualifyingCandidate.bucket._max - qualifyingCandidate.bucket._min);
			const roundedInterpolated = parseFloat(interpolated.toFixed(2));

			// Verify cumulative performance and sample size at the interpolated threshold
			const atOrAboveDocs = scoredDocs.filter(d => d.score >= roundedInterpolated);
			const atOrAboveHits = atOrAboveDocs.filter(d => isTargetHit(d.doc)).length;
			const atOrAboveHitRate = atOrAboveDocs.length > 0 ? (atOrAboveHits / atOrAboveDocs.length) : 0;
			if (atOrAboveDocs.length >= minCandidateSample && atOrAboveHitRate >= 0.50) {
				suggestedThreshold = roundedInterpolated;
			}
		}
	}

	const finalAtOrAboveDocs = scoredDocs.filter(d => d.score >= suggestedThreshold);
	if (finalAtOrAboveDocs.length < minCandidateSample) {
		return {
			available: true,
			totalScoredAlerts,
			buckets: cleanBuckets,
			suggestedThreshold: null,
			suggestedThresholdRationale: `No confidence threshold achieved ≥50% cumulative target hit rate at ${targetWindowKey} window`,
		};
	}
	const finalAtOrAboveHits = finalAtOrAboveDocs.filter(d => isTargetHit(d.doc)).length;
	const finalHitRate = finalAtOrAboveDocs.length > 0 ? (finalAtOrAboveHits / finalAtOrAboveDocs.length) : qualifyingCandidate.cumulativeHitRate;
	const hitRatePct = Math.round(finalHitRate * 100);
	const suggestedThresholdRationale = `Alerts at ${suggestedThreshold}+ show ${hitRatePct}%+ target hit rate at ${targetWindowKey} window`;

	return {
		available: true,
		totalScoredAlerts,
		buckets: cleanBuckets,
		suggestedThreshold,
		suggestedThresholdRationale,
	};
}

/**
 * Retrieve calibration data and threshold recommendation for evaluated signal outcomes.
 */
async function getOutcomesCalibration({
	symbol,
	exchange,
	window,
	from,
	to,
	limit,
	signal,
} = {}) {
	if (!isEnabled()) {
		const err = new Error('Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.');
		err.code = 'FEATURE_DISABLED';
		throw err;
	}

	const firestore = AlertStorageService.getFirestore();
	if (!firestore) {
		throw createStorageUnavailableError(new Error('Firestore is unavailable'));
	}

	const parsedFrom = from ? new Date(from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
	const parsedTo = to ? new Date(to) : new Date();

	const retentionDays = getSignalOutcomeRetentionDays();
	const retentionCutoffMs = Date.now() - (retentionDays * DAY_MS);
	const effectiveFromMs = from
		? parsedFrom.getTime()
		: Math.max(parsedFrom.getTime(), retentionCutoffMs);
	if (effectiveFromMs > parsedTo.getTime()) {
		return computeCalibration([], { window, minOutcomes: 20 });
	}
	const effectiveFrom = new Date(effectiveFromMs);

	const targetWindow = (window && typeof window === 'string' ? window.toLowerCase() : '4h');
	const targetWindowKey = Object.keys(WINDOW_CONFIGS).find(k => k.toLowerCase() === targetWindow) || targetWindow;

	const targetLimit = limit || 1000;
	const batchSize = CALIBRATION_SCAN_BATCH_SIZE_CEILING;
	const hasFilters = Boolean(symbol || exchange);
	const maxScannedDocs = Math.max(targetLimit * 5, 2000);
	const scanCalibrationQuery = async (applySourceFilters, scanLimit = maxScannedDocs) => {
		const docs = [];
		let lastDoc = null;
		let totalScanned = 0;
		let scanCapReached = false;

		while (docs.length < targetLimit) {
			if (signal && signal.aborted) {
				break;
			}
			if (totalScanned >= scanLimit) {
				scanCapReached = true;
				break;
			}

			let query = firestore
				.collection(COLLECTION_NAME)
				.where('receivedAt', '>=', admin.firestore.Timestamp.fromDate(effectiveFrom))
				.where('receivedAt', '<=', admin.firestore.Timestamp.fromDate(parsedTo));
			if (applySourceFilters) {
				query = applySourceFilters(query);
			}
			// Bound the first request and any pages after eligible rows have been
			// found by the remaining result count, while ensuring a minimum floor of
			// CALIBRATION_SCAN_BATCH_SIZE_FLOOR (50) via computeCalibrationBatchSize
			// so small limit queries do not trigger one-by-one sequential Firestore RPCs.
			const pageSize = totalScanned === 0 || docs.length > 0
				? computeCalibrationBatchSize(targetLimit - docs.length)
				: batchSize;
			const pageLimit = Math.min(pageSize, scanLimit - totalScanned);
			query = query.orderBy('receivedAt', 'desc').limit(pageLimit);

			if (lastDoc) {
				query = query.startAfter(lastDoc);
			}

			let snapshot;
			try {
				snapshot = await query.get();
			} catch (error) {
				throw createStorageUnavailableError(error);
			}

			if (!snapshot || snapshot.empty) {
				break;
			}

			totalScanned += snapshot.docs.length;

			for (const doc of snapshot.docs) {
				const docData = doc.data() || {};
				if (isRetentionExpired(docData)) {
					continue;
				}
				if (hasFilters) {
					const formatted = {
						...docData,
						id: doc.id,
						receivedAt: getDocTimestamp(docData),
					};
					if (!matchesOutcomeFilters(formatted, { symbol, exchange, from, to })) {
						continue;
					}
				}

				// Apply limit after selecting calibration-eligible outcomes:
				// 1. Requested window outcome must be present and evaluated
				const targetOutcome = docData.outcomes && docData.outcomes[targetWindowKey];
				if (!targetOutcome || targetOutcome.status !== 'evaluated') {
					continue;
				}

				// 2. Must possess a valid normalized confidence score in [0, 1]
				if (getSignalConfidenceScore(docData) === null) {
					continue;
				}

				docs.push(doc);
				if (docs.length >= targetLimit) {
					break;
				}
			}

			if (docs.length >= targetLimit) {
				break;
			}

			if (snapshot.docs.length < pageLimit) {
				break;
			}
			lastDoc = snapshot.docs[snapshot.docs.length - 1];
			if (totalScanned >= scanLimit) {
				scanCapReached = true;
				break;
			}
		}

		return { docs, scanCapReached, totalScanned };
	};

	const primaryScan = await scanCalibrationQuery(null);
	const matchedDocs = new Map(primaryScan.docs.map(doc => [doc.id, doc]));
	let recoveryIncomplete = false;

	if (primaryScan.scanCapReached && matchedDocs.size < targetLimit && !(signal && signal.aborted)) {
		let recoveryReadBudgetRemaining = CALIBRATION_RECOVERY_TOTAL_SCAN_LIMIT;
		for (const recoveryQuery of CALIBRATION_SOURCE_RECOVERY_QUERIES) {
			if (recoveryReadBudgetRemaining <= 0) {
				recoveryIncomplete = true;
				break;
			}

			const recoveryScan = await scanCalibrationQuery(
				recoveryQuery.applySourceFilters,
				Math.min(recoveryQuery.maxScannedDocs, recoveryReadBudgetRemaining),
			);
			recoveryReadBudgetRemaining -= recoveryScan.totalScanned;
			for (const doc of recoveryScan.docs) {
				matchedDocs.set(doc.id, doc);
			}
			if (recoveryScan.scanCapReached) {
				recoveryIncomplete = true;
			}
		}
		if (recoveryReadBudgetRemaining <= 0 && matchedDocs.size < targetLimit) {
			recoveryIncomplete = true;
		}
	}
	const docs = Array.from(matchedDocs.values()).map(doc => ({
		...doc.data(),
		id: doc.id,
		receivedAt: getDocTimestamp(doc.data()),
	}))
		.sort((left, right) => {
			const leftTime = Date.parse(left.receivedAt || '') || 0;
			const rightTime = Date.parse(right.receivedAt || '') || 0;
			const timeDifference = rightTime - leftTime;
			return timeDifference || String(right.id).localeCompare(String(left.id));
		})
		.slice(0, targetLimit);

	if (recoveryIncomplete) {
		const partialCalibration = computeCalibration(docs, { window, minOutcomes: 20 });
		return {
			...partialCalibration,
			available: false,
			suggestedThreshold: null,
			suggestedThresholdRationale: 'Calibration sample is incomplete because a source scan reached its safety limit; counts reflect a partial sample.',
		};
	}

	return computeCalibration(docs, { window, minOutcomes: 20 });
}

function _resetForTesting() {
	lastRetentionWarningValue = null;
	lastEntryPriceSourcesWarningValue = null;
	lastBreakdownBucketCount = 0;
	lastBreakdownTruncated = false;
	breakdownTruncationCount = 0;
	lastWindowsWarningValue = null;
	lastWindowLabelsWarningValue = null;
	binanceClient = null;
	lastEvaluatedDoc = null;
	isEvaluating = false;
	activeSweepPromise = null;
	activeEvaluationPromise = null;
	shutdownRequested = false;
	workerStartupGeneration += 1;
	if (workerStartupAbortController) {
		workerStartupAbortController.abort();
		workerStartupAbortController = null;
	}
	workerStartupPending = false;
	activeIntervalMs = null;
	lastRunAt = null;
	lastRunDurationMs = null;
	lastRunScannedCount = 0;
	lastRunEvaluatedCount = 0;
	lastRunPendingCount = 0;
	lastRunErrorCount = 0;
	lastRunRegionBlockedCount = 0;
	lastRunLeaseHeld = false;
	leaseHeldSkipCount = 0;
	clearLeaderboardCache();
	clearCooccurrenceCache();
}

async function rollupOutcomesDaily(options = {}) {
	const firestore = AlertStorageService.getFirestore();
	return dailyRollupService.rollupOutcomesDaily({ firestore, ...options });
}

async function getOutcomesTrend(options = {}) {
	const firestore = AlertStorageService.getFirestore();
	return dailyRollupService.getOutcomesTrend({ firestore, ...options });
}

function createOutcomeDocsFetcher(defaultSignal = null) {
	return async (parsedFrom, parsedTo, abortSignal) => {
		const firestore = AlertStorageService.getFirestore();
		if (!firestore) {
			throw createStorageUnavailableError();
		}
		return fetchOutcomeDocs(firestore, parsedFrom, parsedTo, {
			abortSignal: abortSignal || defaultSignal || null,
		});
	};
}

/**
 * Return a ranked, statistically-guarded cohort leaderboard over bounded `tradingSignalOutcomes` reads.
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
async function getOutcomesLeaderboard(options = {}) {
	return queryOutcomesLeaderboard(options, {
		fetchDocs: createOutcomeDocsFetcher(options.signal || null),
	});
}

/**
 * Return source-pair co-occurrence analytics over bounded `tradingSignalOutcomes` reads.
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
async function getOutcomesCooccurrence(options = {}) {
	return queryOutcomesCooccurrence(options, {
		fetchDocs: createOutcomeDocsFetcher(options.signal || null),
	});
}

function toIsoTimestamp(value) {
	const ms = getTimestampMillis(value);
	return ms !== null ? new Date(ms).toISOString() : null;
}

/**
 * Build a sanitized, deterministic outcome change record for `signalOutcomeChanges`.
 * @param {Object} params
 * @returns {Object}
 */
function buildOutcomeChangeRecord({
	outcomeId,
	exchange,
	symbol,
	horizon,
	outcome = {},
	receivedAt = null,
	recordedAt = undefined,
} = {}) {
	const hasExplicitRecordedAt = recordedAt !== undefined && recordedAt !== null;
	const rawDate = hasExplicitRecordedAt
		? (recordedAt instanceof Date ? recordedAt : new Date(recordedAt))
		: new Date();
	const recordedDate = Number.isNaN(rawDate.getTime()) ? new Date() : rawDate;
	const safeExchange = typeof exchange === 'string' && exchange.trim() ? exchange.trim().toUpperCase() : null;
	const safeSymbol = typeof symbol === 'string' && symbol.trim() ? symbol.trim().toUpperCase() : null;
	const state = outcome && outcome.status ? String(outcome.status) : 'unavailable';
	const eventId = `${outcomeId}:${horizon}`;
	const serverTimestamp = !hasExplicitRecordedAt
		&& admin.firestore
		&& admin.firestore.FieldValue
		&& typeof admin.firestore.FieldValue.serverTimestamp === 'function'
		? admin.firestore.FieldValue.serverTimestamp()
		: null;
	const record = {
		eventId,
		outcomeId,
		exchange: safeExchange,
		symbol: safeSymbol,
		horizon,
		state,
		recordedAt: serverTimestamp || admin.firestore.Timestamp.fromDate(recordedDate),
		expiresAt: buildRetentionExpiryTimestamp(recordedDate),
	};
	if (typeof receivedAt === 'string' && receivedAt.trim()) {
		record.receivedAt = receivedAt.trim();
	}
	if (state === 'evaluated') {
		if (typeof outcome.price === 'number' && Number.isFinite(outcome.price)) {
			record.price = outcome.price;
		}
		if (typeof outcome.return === 'number' && Number.isFinite(outcome.return)) {
			record.return = outcome.return;
		}
	} else if (outcome && typeof outcome.reason === 'string' && outcome.reason.trim()) {
		record.reason = outcome.reason.trim();
	}
	return record;
}

async function commitOutcomeUpdateWithChanges({
	firestore,
	docRef,
	docId,
	data,
	previousStatuses,
	outcomes,
	updateFields,
	recordedAt = undefined,
}) {
	const changeRecords = TRACKED_CHANGE_WINDOWS
		.filter((winKey) => {
			const prev = previousStatuses[winKey];
			const next = outcomes[winKey] && outcomes[winKey].status;
			return prev === 'pending' && (next === 'evaluated' || next === 'unavailable');
		})
		.map((winKey) => buildOutcomeChangeRecord({
			outcomeId: docId,
			exchange: data.exchange,
			symbol: data.symbol,
			horizon: winKey,
			outcome: outcomes[winKey],
			receivedAt: toIsoTimestamp(data.receivedAt),
			recordedAt,
		}));

	if (changeRecords.length > 0 && typeof firestore.batch === 'function') {
		const batch = firestore.batch();
		batch.update(docRef, updateFields);
		for (const record of changeRecords) {
			batch.set(firestore.collection(CHANGES_COLLECTION_NAME).doc(record.eventId), record, { merge: false });
		}
		await batch.commit();
		return;
	}

	await docRef.update(updateFields);
	for (const record of changeRecords) {
		await firestore.collection(CHANGES_COLLECTION_NAME).doc(record.eventId).set(record);
	}
}

function extractTimestampCursorFields(value) {
	const recordedAt = toIsoTimestamp(value);
	if (!recordedAt) {
		return null;
	}
	const result = { recordedAt };
	if (
		value
		&& Number.isInteger(value.seconds)
		&& value.seconds >= 0
		&& Number.isInteger(value.nanoseconds)
		&& value.nanoseconds >= 0
		&& value.nanoseconds < 1000000000
	) {
		result.recordedAtSeconds = value.seconds;
		result.recordedAtNanoseconds = value.nanoseconds;
	}
	return result;
}

function formatOutcomeChangeDocument(doc) {
	const data = (doc && typeof doc.data === 'function' ? doc.data() : doc) || {};
	const eventId = data.eventId || (doc && doc.id) || null;
	const formatted = {
		eventId,
		outcomeId: data.outcomeId || null,
		exchange: data.exchange || null,
		symbol: data.symbol || null,
		horizon: data.horizon || null,
		state: data.state || null,
		recordedAt: toIsoTimestamp(data.recordedAt),
	};
	if (data.receivedAt) {
		formatted.receivedAt = toIsoTimestamp(data.receivedAt) || data.receivedAt;
	}
	if (typeof data.price === 'number' && Number.isFinite(data.price)) {
		formatted.price = data.price;
	}
	if (typeof data.return === 'number' && Number.isFinite(data.return)) {
		formatted.return = data.return;
	}
	if (typeof data.reason === 'string' && data.reason.trim()) {
		formatted.reason = data.reason;
	}
	return formatted;
}

function isChangeRecordExpired(data, retentionDays) {
	if (!data) return false;
	const now = Date.now();
	const explicitExpiry = getTimestampMillis(data.expiresAt);
	if (explicitExpiry !== null && explicitExpiry <= now) {
		return true;
	}
	const recordedMs = getTimestampMillis(data.recordedAt);
	if (recordedMs !== null && recordedMs + (retentionDays * DAY_MS) <= now) {
		return true;
	}
	return false;
}

/**
 * List persisted terminal outcome changes in ascending chronological order with
 * opaque cursor resumption and bounded page/scan limits.
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
async function listOutcomeChanges({ cursor, limit = DEFAULT_CHANGE_LIMIT, exchange, symbol, signal } = {}) {
	const normalizedLimit = Number.isInteger(limit) ? limit : Number.parseInt(limit, 10);
	if (!Number.isInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > MAX_CHANGE_LIMIT) {
		const error = new Error(`limit must be an integer between 1 and ${MAX_CHANGE_LIMIT}`);
		error.code = 'INVALID_REQUEST';
		throw error;
	}

	const retentionDays = getSignalOutcomeRetentionDays();
	const parsedCursor = cursor ? parseOutcomeChangeCursor(cursor) : null;
	if (cursor && !parsedCursor) {
		const error = new Error(INVALID_CURSOR_MESSAGE);
		error.code = 'INVALID_CURSOR';
		throw error;
	}
	if (parsedCursor && isOutcomeChangeCursorExpired(parsedCursor, retentionDays)) {
		const error = new Error('Cursor has expired beyond the outcome change retention window');
		error.code = 'CURSOR_EXPIRED';
		error.retentionDays = retentionDays;
		throw error;
	}

	const firestore = AlertStorageService.getFirestore();
	if (!firestore) {
		firestoreWriteMetricsService.recordReadFailure('signalOutcomes', FIRESTORE_ERROR_CATEGORIES.UNINITIALIZED);
		const error = new Error('Signal outcome change persistence is unavailable');
		error.code = 'PERSISTENCE_UNAVAILABLE';
		throw error;
	}

	const exchangeFilter = typeof exchange === 'string' && exchange.trim()
		? exchange.trim().toUpperCase()
		: null;
	const symbolFilter = typeof symbol === 'string' && symbol.trim()
		? symbol.trim().toUpperCase()
		: null;

	const matches = [];
	const targetCount = normalizedLimit + 1;
	const retentionCutoffTs = admin.firestore.Timestamp.fromDate(
		new Date(Date.now() - (retentionDays * DAY_MS)),
	);
	let pageCursor = parsedCursor
		? {
			recordedAt: parsedCursor.recordedAt,
			...(Number.isInteger(parsedCursor.recordedAtSeconds) && Number.isInteger(parsedCursor.recordedAtNanoseconds)
				? {
					recordedAtSeconds: parsedCursor.recordedAtSeconds,
					recordedAtNanoseconds: parsedCursor.recordedAtNanoseconds,
				}
				: {}),
			id: parsedCursor.id,
		}
		: null;
	// Cursor of the last document that was fully inspected and is safe to skip
	// on the next poll. It advances past expired/filtered non-matches as well as
	// returned matches, but never past the unreturned lookahead match.
	let lastScannedCursor = null;
	let scanBudgetExhausted = false;

	for (let page = 0; page < MAX_CHANGE_SCAN_PAGES && matches.length < targetCount; page++) {
		if (signal && signal.aborted) {
			const abortErr = new Error('Signal outcome changes query was aborted');
			abortErr.name = 'AbortError';
			abortErr.code = 'ABORTED';
			throw abortErr;
		}

		let query = firestore
			.collection(CHANGES_COLLECTION_NAME)
			.where('recordedAt', '>', retentionCutoffTs)
			.orderBy('recordedAt', 'asc')
			.orderBy(admin.firestore.FieldPath.documentId(), 'asc')
			.limit(CHANGE_SCAN_PAGE_SIZE);

		if (pageCursor) {
			const cursorTs = (
				Number.isInteger(pageCursor.recordedAtSeconds)
				&& Number.isInteger(pageCursor.recordedAtNanoseconds)
				&& admin.firestore
				&& typeof admin.firestore.Timestamp === 'function'
			)
				? new admin.firestore.Timestamp(pageCursor.recordedAtSeconds, pageCursor.recordedAtNanoseconds)
				: admin.firestore.Timestamp.fromDate(new Date(pageCursor.recordedAt));
			query = query.startAfter(cursorTs, pageCursor.id);
		}

		let snapshot;
		try {
			snapshot = await query.get();
			firestoreWriteMetricsService.recordReadSuccess('signalOutcomes');
		} catch (cause) {
			firestoreWriteMetricsService.recordReadFailure('signalOutcomes', classifyFirestoreError(cause));
			const error = new Error('Signal outcome change persistence is unavailable');
			error.code = 'PERSISTENCE_UNAVAILABLE';
			error.cause = cause;
			throw error;
		}

		if (!snapshot || snapshot.empty || !Array.isArray(snapshot.docs) || snapshot.docs.length === 0) {
			break;
		}

		for (const doc of snapshot.docs) {
			const rawData = doc.data() || {};
			const docCursorFields = extractTimestampCursorFields(rawData.recordedAt);
			const markScanned = (id) => {
				// Only advance when the document can be represented by an opaque
				// cursor; an unencodable document leaves the last valid cursor intact.
				if (docCursorFields) {
					lastScannedCursor = { ...docCursorFields, id };
					return;
				}
				const fallbackIso = toIsoTimestamp(rawData.recordedAt);
				if (fallbackIso) {
					lastScannedCursor = { recordedAt: fallbackIso, id };
				}
			};

			if (isChangeRecordExpired(rawData, retentionDays)) {
				markScanned(doc.id);
				continue;
			}
			const formatted = formatOutcomeChangeDocument(doc);
			if (exchangeFilter && String(formatted.exchange || '').toUpperCase() !== exchangeFilter) {
				markScanned(doc.id);
				continue;
			}
			if (symbolFilter && String(formatted.symbol || '').toUpperCase() !== symbolFilter) {
				markScanned(doc.id);
				continue;
			}

			matches.push(formatted);
			if (matches.length >= targetCount) {
				// This match is lookahead for `hasMore` only. It was not returned,
				// so the cursor must not move past it.
				break;
			}
			markScanned(formatted.eventId || doc.id);
		}

		if (snapshot.docs.length < CHANGE_SCAN_PAGE_SIZE) {
			break;
		}

		const lastDoc = snapshot.docs[snapshot.docs.length - 1];
		const lastTsFields = extractTimestampCursorFields((lastDoc.data() || {}).recordedAt);
		if (!lastTsFields) {
			break;
		}
		pageCursor = { ...lastTsFields, id: lastDoc.id };
		if (page === MAX_CHANGE_SCAN_PAGES - 1 && matches.length < targetCount) {
			scanBudgetExhausted = true;
		}
	}

	const hasMore = matches.length > normalizedLimit || scanBudgetExhausted;
	const changes = matches.length > normalizedLimit ? matches.slice(0, normalizedLimit) : matches;
	// An empty page may still advance nextCursor past non-matching records that
	// were safely inspected during the scan. Consumers should persist nextCursor
	// only after they have successfully processed the returned changes.
	const nextCursor = encodeOutcomeChangeCursor(lastScannedCursor || {})
		|| (cursor ? String(cursor).trim() : null);

	return {
		changes,
		count: changes.length,
		hasMore,
		nextCursor,
		retentionDays,
	};
}

module.exports = {
	isEnabled,
	isLeaderboardEnabled,
	getOutcomesLeaderboard,
	clearLeaderboardCache,
	DEFAULT_LEADERBOARD_WINDOW,
	getOutcomesCooccurrence,
	clearCooccurrenceCache,
	DEFAULT_COOCCURRENCE_WINDOW,
	recordSignal,
	getSessionContext,
	evaluatePendingOutcomes,
	evaluateTraderPlan,
	rollupOutcomesDaily,
	getOutcomesTrend,
	dailyRollupService,
	getMetricsSummary,
	summarizeOutcomes,
	listOutcomes,
	listOutcomeChanges,
	buildOutcomeChangeRecord,
	getOutcomeById,
	exportOutcomes,
	computeCalibration,
	getOutcomesCalibration,
	computeCalibrationBatchSize,
	CALIBRATION_SCAN_BATCH_SIZE_FLOOR,
	CALIBRATION_SCAN_BATCH_SIZE_CEILING,
	normalizeSide,
	normalizeSymbolAndExchange,
	startWorker,
	stopWorker,
	getWorkerStatus,
	getWorkerRole,
	isMcpOutcomePriceEnabled,
	REASON_MCP_PRICE_FAILED,
	REASON_MCP_BREAKER_OPEN,
	ENTRY_PRICE_SOURCE_MCP,
	getLeaseMs,
	acquireSweepLease,
	renewSweepLease,
	releaseSweepLease,
	LEASE_RENEWAL,
	parseEntryPriceSources,
	getEntryPriceSourceChains,
	getConfiguredOutcomeWindows,
	getOutcomeWindowLabels,
	COLLECTION_NAME,
	CHANGES_COLLECTION_NAME,
	HEARTBEAT_COLLECTION_NAME,
	LOCK_COLLECTION_NAME,
	STORAGE_UNAVAILABLE_CODE,
	INVALID_CURSOR_MESSAGE,
	isUsMarketHalfDay,
	isUsMarketHoliday,
	_resetForTesting,
	_runScheduledSweepForTesting: runScheduledSweep,
};
