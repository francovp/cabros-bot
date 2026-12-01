'use strict';

/**
 * Shared bounded query, validation, and TTL memoization helpers for
 * `/api/outcomes/*` analytics modules (`outcomesLeaderboard`, `outcomesCooccurrence`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 30;
const MAX_LOOKBACK_DAYS = 31;
const DEFAULT_RANGE_SENTINEL = '__DEFAULT__';
const ANALYTICS_WINDOWS = Object.freeze(['1h', '4h', '1D', '1W']);
const DEFAULT_ANALYTICS_WINDOW = '1D';
const DEFAULT_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_MAX_CACHE_ENTRIES = 128;

const WINDOW_NORMALIZATION_MAP = Object.freeze({
	'1h': '1h',
	'4h': '4h',
	'1d': '1D',
	'1w': '1W',
});

function createInvalidRequestError(message) {
	const error = new Error(message);
	error.code = 'INVALID_REQUEST';
	error.statusCode = 400;
	return error;
}

function roundTo(value, decimals = 4) {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return null;
	}
	const rounded = parseFloat(value.toFixed(decimals));
	return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeBoundedInt(rawValue, { name, defaultValue, min = 1, max, allowEmpty = false }) {
	if (rawValue === undefined || (allowEmpty && (rawValue === null || rawValue === ''))) {
		return defaultValue;
	}

	const invalidMsg = `Invalid ${name}. Expected an integer between ${min} and ${max}.`;
	let parsed;
	if (typeof rawValue === 'number') {
		parsed = rawValue;
	} else if (typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim())) {
		parsed = Number.parseInt(rawValue.trim(), 10);
	} else {
		throw createInvalidRequestError(invalidMsg);
	}

	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
		throw createInvalidRequestError(invalidMsg);
	}
	return parsed;
}

function normalizeHorizonWindow(rawWindow, { defaultValue = DEFAULT_ANALYTICS_WINDOW, allowEmpty = false } = {}) {
	if (rawWindow === undefined || (allowEmpty && (rawWindow === null || rawWindow === ''))) {
		return defaultValue;
	}
	if (typeof rawWindow !== 'string' || !rawWindow.trim()) {
		throw createInvalidRequestError(
			`Invalid window. Supported values: ${ANALYTICS_WINDOWS.join(', ')}.`,
		);
	}
	const normalized = WINDOW_NORMALIZATION_MAP[rawWindow.trim().toLowerCase()];
	if (!normalized) {
		throw createInvalidRequestError(
			`Invalid window '${rawWindow}'. Supported values: ${ANALYTICS_WINDOWS.join(', ')}.`,
		);
	}
	return normalized;
}

function parseTimestampParam(rawValue, fieldName, { allowEmpty = false } = {}) {
	if (rawValue === undefined || (allowEmpty && (rawValue === null || rawValue === ''))) {
		return null;
	}
	if (rawValue instanceof Date) {
		if (Number.isNaN(rawValue.getTime())) {
			throw createInvalidRequestError(`Invalid ${fieldName} timestamp.`);
		}
		return new Date(rawValue.getTime());
	}
	if (typeof rawValue !== 'string' || !rawValue.trim()) {
		throw createInvalidRequestError(`Invalid ${fieldName} timestamp. Use ISO-8601 format.`);
	}
	const parsed = new Date(rawValue.trim());
	if (Number.isNaN(parsed.getTime())) {
		throw createInvalidRequestError(`Invalid ${fieldName} timestamp. Use ISO-8601 format.`);
	}
	return parsed;
}

function resolveBoundedDateRange(rawFrom, rawTo, nowMs = Date.now(), { allowEmpty = false, invalidOrderMessage = 'from must be before or equal to to.' } = {}) {
	const parsedFrom = parseTimestampParam(rawFrom, 'from', { allowEmpty });
	const parsedTo = parseTimestampParam(rawTo, 'to', { allowEmpty });
	const maxSpanMs = MAX_LOOKBACK_DAYS * DAY_MS;
	const defaultLookbackMs = DEFAULT_LOOKBACK_DAYS * DAY_MS;

	const effectiveTo = parsedTo || new Date(nowMs);
	const effectiveFrom = parsedFrom || new Date(effectiveTo.getTime() - defaultLookbackMs);

	if (effectiveFrom.getTime() > effectiveTo.getTime()) {
		throw createInvalidRequestError(invalidOrderMessage);
	}

	if (effectiveTo.getTime() - effectiveFrom.getTime() > maxSpanMs) {
		throw createInvalidRequestError(
			`Date range cannot exceed ${MAX_LOOKBACK_DAYS} days.`,
		);
	}

	return {
		parsedFrom: effectiveFrom,
		parsedTo: effectiveTo,
		fromCacheKey: parsedFrom ? parsedFrom.toISOString() : DEFAULT_RANGE_SENTINEL,
		toCacheKey: parsedTo ? parsedTo.toISOString() : DEFAULT_RANGE_SENTINEL,
	};
}

function getOutcomeTimestampMillis(rawValue) {
	if (rawValue && typeof rawValue.toMillis === 'function') {
		const millis = rawValue.toMillis();
		return Number.isFinite(millis) ? millis : null;
	}
	if (rawValue && typeof rawValue.toDate === 'function') {
		const millis = rawValue.toDate().getTime();
		return Number.isFinite(millis) ? millis : null;
	}
	if (rawValue instanceof Date) {
		const millis = rawValue.getTime();
		return Number.isFinite(millis) ? millis : null;
	}
	if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
		return rawValue;
	}
	if (typeof rawValue === 'string' && rawValue.trim()) {
		const millis = Date.parse(rawValue);
		return Number.isFinite(millis) ? millis : null;
	}
	return null;
}

/**
 * Create a bounded in-process TTL cache keyed by serialized filter options.
 * @param {Object} [options]
 * @returns {Object}
 */
function createTtlQueryCache({ defaultTtlMs = DEFAULT_CACHE_TTL_MS, maxEntries = DEFAULT_MAX_CACHE_ENTRIES } = {}) {
	const store = new Map();

	return {
		get(cacheKey, nowMs, requestId = null) {
			const entry = store.get(cacheKey);
			if (!entry || entry.expiresAt <= nowMs) {
				return null;
			}
			const cloned = structuredClone(entry.payload);
			cloned.requestId = requestId || null;
			return cloned;
		},
		set(cacheKey, payload, nowMs, ttlMs = defaultTtlMs) {
			if (ttlMs <= 0) return;
			for (const [key, entry] of store.entries()) {
				if (entry.expiresAt <= nowMs) {
					store.delete(key);
				}
			}
			if (store.size >= maxEntries) {
				const oldestKey = store.keys().next().value;
				if (oldestKey !== undefined) {
					store.delete(oldestKey);
				}
			}
			const cachedPayload = structuredClone(payload);
			cachedPayload.requestId = null;
			store.set(cacheKey, {
				expiresAt: nowMs + ttlMs,
				payload: cachedPayload,
			});
		},
		clear() {
			store.clear();
		},
		size() {
			return store.size;
		},
	};
}

module.exports = {
	DAY_MS,
	DEFAULT_LOOKBACK_DAYS,
	MAX_LOOKBACK_DAYS,
	ANALYTICS_WINDOWS,
	DEFAULT_ANALYTICS_WINDOW,
	WINDOW_NORMALIZATION_MAP,
	DEFAULT_CACHE_TTL_MS,
	DEFAULT_MAX_CACHE_ENTRIES,
	createInvalidRequestError,
	roundTo,
	normalizeBoundedInt,
	normalizeHorizonWindow,
	parseTimestampParam,
	resolveBoundedDateRange,
	getOutcomeTimestampMillis,
	createTtlQueryCache,
};
