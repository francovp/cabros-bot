const crypto = require('crypto');

const API_KEY_COMPARISON_LENGTH = 4096;
const sentryService = require('../services/monitoring/SentryService');
const { isProductionLikeEnvironment, isPreviewEnvironment } = require('./deploymentEnvironment');
const { sendErrorFrom } = require('./errorEnvelope');
const { auditLog, AUDIT_CATEGORIES, stripQueryFromPath } = require('./auditLogger');

const QUERY_DEPRECATION_FLAG_KEY = '__cabrosApiKeyQueryDeprecationWarned';
let previousExpiryLogged = false;
let malformedPreviousExpiryWarned = false;

function parseApiKeyQuerySunset(value) {
	const raw = value === undefined ? process.env.API_KEY_QUERY_SUNSET : value;
	if (!raw) return null;
	const match = String(raw).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
	if (month < 1 || month > 12 || day < 1 || day > 31) return null;
	// Compare against UTC midnight to keep the boundary deterministic across deployments.
	return Date.UTC(year, month - 1, day);
}

function isQueryAuthSunsetReached() {
	const sunset = parseApiKeyQuerySunset();
	if (sunset === null) return false;
	return Date.now() >= sunset;
}

function isQueryApiKeyPresent(req) {
	if (!req || !req.query) return false;
	const value = req.query['api-key'];
	return typeof value === 'string' || Array.isArray(value);
}

/**
 * Strip the query string so deprecation logging cannot echo a credential.
 * `api-key` is the value this warning discourages, so the whole query is
 * dropped rather than redacting selected keys.
 */
function safeRouteForLogging(req) {
	const raw = (req && (req.originalUrl || req.url)) || 'unknown';
	if (typeof raw !== 'string') return 'unknown';
	const queryIndex = raw.indexOf('?');
	return queryIndex === -1 ? raw : raw.slice(0, queryIndex);
}

function warnQueryApiKeyDeprecationOnce(req) {
	if (process.env[QUERY_DEPRECATION_FLAG_KEY] === '1') return;
	process.env[QUERY_DEPRECATION_FLAG_KEY] = '1';
	const route = safeRouteForLogging(req);
	const sunset = process.env.API_KEY_QUERY_SUNSET;
	const sunsetNote = sunset
		? `API_KEY_QUERY_SUNSET=${sunset} has passed; remove the query parameter from your client.`
		: ' Migrate to the x-api-key header before the announced sunset date.';
	console.warn(`[auth] The api-key query parameter is deprecated and may leak through reverse-proxy access logs. Route: ${route}.${sunsetNote}`);
}

function rejectQueryApiKeyAfterSunset(req, res) {
	if (!isQueryApiKeyPresent(req) || !isQueryAuthSunsetReached()) return false;
	sendErrorFrom(res, 401, {
		error: 'The api-key query parameter support has been removed; use the x-api-key header instead.',
		code: 'API_KEY_QUERY_REMOVED',
	});
	return true;
}

const SLOT_CURRENT = 'current';
const SLOT_PREVIOUS = 'previous';
const SLOT_NEXT = 'next';

const slotRequestCounts = {
	[SLOT_CURRENT]: 0,
	[SLOT_PREVIOUS]: 0,
	[SLOT_NEXT]: 0,
};

function isRotationEnabled() {
	return process.env.ENABLE_API_KEY_ROTATION === 'true';
}

function normalizeSlotValue(value) {
	return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function extractHeaderApiKey(req) {
	return req && req.headers ? (req.headers['x-api-key'] || req.headers['X-API-Key']) : undefined;
}

function isPreviousSlotExpired({ logMalformed = true } = {}) {
	const raw = normalizeSlotValue(process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT);
	if (!raw) return false;
	const parsed = Date.parse(raw);
	if (Number.isNaN(parsed)) {
		if (logMalformed && !malformedPreviousExpiryWarned) {
			malformedPreviousExpiryWarned = true;
			console.warn('[auth] WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT is not a valid ISO timestamp; ignoring expiry and keeping previous slot active.');
		}
		return false;
	}
	return parsed <= Date.now();
}

function logPreviousSlotExpiredOnce() {
	if (previousExpiryLogged) return;
	previousExpiryLogged = true;
	console.info('[auth] WEBHOOK_API_KEY_PREVIOUS has expired based on WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT; previous slot is revoked.');
}

function getActiveSlots({ logExpired = true, logMalformed = true } = {}) {
	const slots = [];
	const current = normalizeSlotValue(process.env.WEBHOOK_API_KEY);
	if (!current) {
		return slots;
	}
	slots.push({ name: SLOT_CURRENT, value: current });

	if (!isRotationEnabled()) {
		return slots;
	}

	const previous = normalizeSlotValue(process.env.WEBHOOK_API_KEY_PREVIOUS);
	if (previous) {
		if (isPreviousSlotExpired({ logMalformed })) {
			if (logExpired) logPreviousSlotExpiredOnce();
		} else {
			slots.push({ name: SLOT_PREVIOUS, value: previous });
		}
	}

	const next = normalizeSlotValue(process.env.WEBHOOK_API_KEY_NEXT);
	if (next) {
		slots.push({ name: SLOT_NEXT, value: next });
	}

	return slots;
}

function recordSlotUsage(slotName) {
	if (Object.prototype.hasOwnProperty.call(slotRequestCounts, slotName)) {
		slotRequestCounts[slotName] += 1;
	}
}

function applyAcceptedSlotMetadata(req, res, slotName) {
	req.apiKeySlot = slotName;
	if (isRotationEnabled()) {
		recordSlotUsage(slotName);
		if (res && typeof res.setHeader === 'function') {
			res.setHeader('X-Cabros-Key-Slot', slotName);
		}
	}
}

function _resetSlotUsageForTests() {
	slotRequestCounts[SLOT_CURRENT] = 0;
	slotRequestCounts[SLOT_PREVIOUS] = 0;
	slotRequestCounts[SLOT_NEXT] = 0;
	previousExpiryLogged = false;
	malformedPreviousExpiryWarned = false;
}

function getAuthKeyStatus() {
	const current = normalizeSlotValue(process.env.WEBHOOK_API_KEY);
	const enabled = isRotationEnabled();
	const slots = getActiveSlots({ logExpired: false, logMalformed: false }).map((slot) => slot.name);

	return {
		enabled,
		configured: Boolean(current),
		slots,
		previousExpiresAt: enabled ? normalizeSlotValue(process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT) : null,
		metrics: {
			requestsBySlot: { ...slotRequestCounts },
		},
	};
}

/**
 * Middleware to validate API key for webhook endpoints.
 * Requires `x-api-key` header to match `WEBHOOK_API_KEY` environment variable.
 * When `ENABLE_API_KEY_ROTATION=true`, also accepts `WEBHOOK_API_KEY_PREVIOUS`
 * and `WEBHOOK_API_KEY_NEXT` (when configured) so operators can roll the
 * active credential with an overlap window instead of a hard cutover.
 * The legacy `api-key` query parameter is accepted for backward compatibility but emits a
 * one-time deprecation warning per process; when `API_KEY_QUERY_SUNSET` (YYYY-MM-DD, UTC) is
 * reached or passed, query-parameter auth is rejected with `401 API_KEY_QUERY_REMOVED`.
 */
function validateApiKey(req, res, next) {
	const validApiKey = normalizeSlotValue(process.env.WEBHOOK_API_KEY);

	if (!validApiKey) {
		const isProdLike = isProductionLikeEnvironment(process.env);
		const isPreview = isPreviewEnvironment(process.env);
		const isDevOrTest = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';

		if (isProdLike && !isPreview && !isDevOrTest) {
			console.error('ERROR: WEBHOOK_API_KEY is not set in production environment. Webhook endpoints are disabled.');
			try {
				if (sentryService && typeof sentryService.captureRuntimeError === 'function') {
					sentryService.captureRuntimeError({
						channel: 'api',
						feature: 'auth',
						error: new Error('WEBHOOK_API_KEY is unset in production environment'),
						http: {
							method: req.method,
							url: req.originalUrl || req.url,
							statusCode: 503,
						},
						extra: {
							route: req.originalUrl || req.url,
							method: req.method,
							environment: process.env.NODE_ENV || 'production',
							type: 'auth-fail-open',
						},
					});
				}
			} catch (_) {
				// Fail-safe
			}
			return sendErrorFrom(res, 503, {
				error: 'Service Misconfigured: WEBHOOK_API_KEY is not set in production',
				code: 'WEBHOOK_API_KEY_UNSET',
			});
		}

		console.warn('WARNING: WEBHOOK_API_KEY is not set. Webhook endpoints are insecure.');
		return next();
	}

	// Sunset has passed: query-parameter auth is no longer accepted.
	if (rejectQueryApiKeyAfterSunset(req, res)) return;

	// Get API key from headers (recommended) or query params. Headers is recommended, query params are less secure.
	const apiKey = extractHeaderApiKey(req) || (req.query && req.query['api-key']);

	if (!apiKey) {
		auditLog(
			AUDIT_CATEGORIES.AUTH_FAILURE,
			'anonymous',
			'validate_api_key',
			{ reason: 'missing_api_key', path: stripQueryFromPath(req.originalUrl || req.url) },
			'failure',
			req,
		);
		return sendErrorFrom(res, 401, { error: 'Unauthorized: Missing API key' });
	}

	let matchedSlot = SLOT_CURRENT;
	if (!isValidApiKey(req, (slotName) => { matchedSlot = slotName; })) {
		auditLog(
			AUDIT_CATEGORIES.AUTH_FAILURE,
			'anonymous',
			'validate_api_key',
			{ reason: 'invalid_api_key', path: stripQueryFromPath(req.originalUrl || req.url) },
			'failure',
			req,
		);
		return sendErrorFrom(res, 403, { error: 'Forbidden: Invalid API key' });
	}

	if (isQueryApiKeyPresent(req)) {
		warnQueryApiKeyDeprecationOnce(req);
	}

	applyAcceptedSlotMetadata(req, res, matchedSlot);

	next();
}

function findMatchingKeySlot(supplied) {
	const slots = getActiveSlots();
	if (slots.length === 0) return null;
	const keyToCheck = Array.isArray(supplied) ? supplied[0] : supplied;
	if (typeof keyToCheck !== 'string' || keyToCheck.length === 0) return null;
	// Evaluate every active slot without early break to avoid leaking matched slot index via timing.
	let matched = null;
	for (const slot of slots) {
		if (isValidConfiguredApiKey(keyToCheck, slot.value) && !matched) {
			matched = slot;
		}
	}
	return matched;
}

function isValidApiKey(req, onMatch) {
	const validApiKey = normalizeSlotValue(process.env.WEBHOOK_API_KEY);
	if (!validApiKey) return false;

	const apiKey = req && req.headers && (req.headers['x-api-key'] || req.headers['X-API-Key'])
		|| req && req.query && req.query['api-key'];
	const match = findMatchingKeySlot(apiKey);
	if (!match) return false;
	if (typeof onMatch === 'function') onMatch(match.name);
	return true;
}

// Replay protection: each valid signature verifies once. Bounded in-memory
// seen-set keyed by timestamp+signature hash; entries expire after the
// tolerance window. Fail-open on store errors; never log secrets.
const seenSignatures = new Map();
const SEEN_SIGNATURE_MAX_ENTRIES = 10000;

function getSigningToleranceMs() {
	const parsed = Number.parseInt(process.env.WEBHOOK_SIGNING_TOLERANCE_MS || '300000', 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 300000;
}

function pruneSeenSignatures(now) {
	for (const [key, expiresAt] of seenSignatures) {
		if (expiresAt <= now) seenSignatures.delete(key);
	}
}

function validateWebhookSignature(req, res, next) {
	const secret = process.env.WEBHOOK_SIGNING_SECRET;
	if (!secret) return next();

	const timestamp = req.headers && req.headers['x-webhook-timestamp'];
	const signature = req.headers && req.headers['x-webhook-signature'];
	if (typeof timestamp !== 'string' || typeof signature !== 'string') {
		return res.status(401).json({
			error: 'Unauthorized: Missing webhook signature',
			code: 'WEBHOOK_SIGNATURE_MISSING',
		});
	}

	// Signed bytes are captured post-inflation, so compressed bodies cannot
	// verify against the sender's bytes. Reject them explicitly.
	const contentEncoding = req.headers && req.headers['content-encoding'];
	if (typeof contentEncoding === 'string' && /(?:^|,)\s*(?:gzip|deflate)\s*(?:,|$)/i.test(contentEncoding)) {
		return res.status(400).json({
			error: 'Bad Request: Compressed webhook bodies are not supported with signing',
			code: 'WEBHOOK_SIGNATURE_COMPRESSED_BODY',
		});
	}

	const timestampMs = Number(timestamp);
	const toleranceMs = getSigningToleranceMs();
	if (!Number.isSafeInteger(timestampMs)
		|| Math.abs(Date.now() - timestampMs) > toleranceMs) {
		return res.status(403).json({
			error: 'Forbidden: Invalid webhook signature',
			code: 'WEBHOOK_SIGNATURE_INVALID',
		});
	}

	// Hash the raw body bytes directly (no UTF-8 round-trip) so non-UTF-8
	// charsets verify against the exact bytes the sender signed.
	const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0);
	const canonicalPrefix = Buffer.from(`${timestamp}\n${req.method}\n${req.originalUrl || req.url}\n`, 'utf8');
	const expected = `sha256=${crypto.createHmac('sha256', secret).update(Buffer.concat([canonicalPrefix, rawBody])).digest('hex')}`;
	const provided = Buffer.from(signature);
	const expectedBuffer = Buffer.from(expected);
	if (provided.length !== expectedBuffer.length || !crypto.timingSafeEqual(provided, expectedBuffer)) {
		return res.status(403).json({
			error: 'Forbidden: Invalid webhook signature',
			code: 'WEBHOOK_SIGNATURE_INVALID',
		});
	}

	// Replay check: a valid signature may be used only once within its window.
	try {
		const now = Date.now();
		pruneSeenSignatures(now);
		const seenKey = crypto.createHash('sha256').update(`${timestamp}:${signature}`).digest('hex');
		if (seenSignatures.has(seenKey)) {
			return res.status(403).json({
				error: 'Forbidden: Webhook signature already used',
				code: 'WEBHOOK_SIGNATURE_REPLAY',
			});
		}
		if (seenSignatures.size >= SEEN_SIGNATURE_MAX_ENTRIES) {
			// Evict oldest entry to stay bounded.
			const oldest = seenSignatures.keys().next().value;
			if (oldest !== undefined) seenSignatures.delete(oldest);
		}
		// Retain through the signature's own validity window (inclusive
		// boundary) so a future-dated timestamp cannot be replayed after a
		// first-receipt-based expiry.
		seenSignatures.set(seenKey, timestampMs + toleranceMs + 1);
	} catch (_) {
		// Fail-open: store errors must never block a valid request.
	}

	return next();
}

function isAdminApiKeyScoped() {
	return Boolean(String(process.env.ADMIN_API_KEY || '').trim());
}

function getAdminApiKey() {
	const adminKey = String(process.env.ADMIN_API_KEY || '').trim();
	return adminKey || String(process.env.WEBHOOK_API_KEY || '');
}

function isValidConfiguredApiKey(supplied, configured) {
	if (!configured) return false;
	const keyToCheck = Array.isArray(supplied) ? supplied[0] : supplied;
	if (typeof keyToCheck !== 'string') return false;

	const sourceApiKey = Buffer.from(keyToCheck);
	const sourceConfiguredApiKey = Buffer.from(configured);
	const bufferApiKey = Buffer.alloc(API_KEY_COMPARISON_LENGTH);
	const bufferConfiguredApiKey = Buffer.alloc(API_KEY_COMPARISON_LENGTH);
	sourceApiKey.copy(bufferApiKey, 0, 0, API_KEY_COMPARISON_LENGTH);
	sourceConfiguredApiKey.copy(bufferConfiguredApiKey, 0, 0, API_KEY_COMPARISON_LENGTH);
	const buffersMatch = crypto.timingSafeEqual(bufferApiKey, bufferConfiguredApiKey);
	return buffersMatch
		&& sourceApiKey.length === sourceConfiguredApiKey.length
		&& sourceApiKey.length <= API_KEY_COMPARISON_LENGTH
		&& sourceConfiguredApiKey.length <= API_KEY_COMPARISON_LENGTH;
}

function isValidAdminApiKey(req, res) {
	const adminKey = String(process.env.ADMIN_API_KEY || '').trim();
	if (adminKey) {
		// Dedicated credentials stay out of URLs; only the legacy fallback below
		// preserves query compatibility.
		const supplied = extractHeaderApiKey(req);
		return isValidConfiguredApiKey(supplied, adminKey);
	}
	// Preserve legacy webhook-key behavior, including query compatibility,
	// until the operator configures the dedicated admin credential.
	if (normalizeSlotValue(process.env.WEBHOOK_API_KEY)) {
		return isValidApiKey(req, (slotName) => {
			if (res) applyAcceptedSlotMetadata(req, res, slotName);
		});
	}
	// The permissive local/test behavior is handled by validateApiKey only when
	// Firebase auth is disabled. With Firebase auth enabled, no key is valid.
	return false;
}

function isValidBinanceTradingApiKey(req) {
	const tradingKey = String(process.env.BINANCE_TRADING_API_KEY || '').trim();
	if (!tradingKey) return false;
	// Dedicated trading credentials are header-only to avoid URL exposure.
	const supplied = extractHeaderApiKey(req);
	return isValidConfiguredApiKey(supplied, tradingKey);
}

function isValidOutcomeChangesApiKey(req) {
	const changesKey = String(process.env.OUTCOME_CHANGES_API_KEY || '').trim();
	if (!changesKey) return false;
	// Dedicated read-only integration credentials are header-only.
	const supplied = extractHeaderApiKey(req);
	return isValidConfiguredApiKey(supplied, changesKey);
}

function isValidWatchlistFeedApiKey(req) {
	const feedKey = String(process.env.WATCHLIST_FEED_API_KEY || '').trim();
	if (!feedKey) return false;
	// Dedicated read-only integration credentials are header-only. This key
	// is scoped to GET /api/watchlist/feed and stays isolated from the
	// outcome-changes credential (issue #1599).
	const supplied = extractHeaderApiKey(req);
	return isValidConfiguredApiKey(supplied, feedKey);
}

function _resetQueryDeprecationFlagForTests() {
	delete process.env[QUERY_DEPRECATION_FLAG_KEY];
}

module.exports = {
	_isQueryApiKeyPresent: isQueryApiKeyPresent,
	_isQueryAuthSunsetReached: isQueryAuthSunsetReached,
	_parseApiKeyQuerySunset: parseApiKeyQuerySunset,
	_resetQueryDeprecationFlagForTests,
	_resetSlotUsageForTests,
	getAuthKeyStatus,
	rejectQueryApiKeyAfterSunset,
	getAdminApiKey,
	isAdminApiKeyScoped,
	isValidAdminApiKey,
	isValidApiKey,
	isValidBinanceTradingApiKey,
	isValidOutcomeChangesApiKey,
	isValidWatchlistFeedApiKey,
	warnQueryApiKeyDeprecationOnce,
	validateApiKey,
	validateWebhookSignature,
};
