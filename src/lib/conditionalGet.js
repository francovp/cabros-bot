'use strict';

const crypto = require('crypto');

const MAX_ETAG_BODY_BYTES = 100 * 1024;

const CONDITIONAL_GET_FLAG = Symbol.for('cabros-bot.conditionalGet.applied');

const stats = {
	etagHits: 0,
	etagMisses: 0,
	bodyBytesSaved: 0,
	shortCircuitedResponses: 0,
	shortCircuitErrors: 0,
	lastResetAt: null,
};

function resetForTesting() {
	stats.etagHits = 0;
	stats.etagMisses = 0;
	stats.bodyBytesSaved = 0;
	stats.shortCircuitedResponses = 0;
	stats.shortCircuitErrors = 0;
	stats.lastResetAt = null;
}

function isEnabled() {
	try {
		const remoteConfigService = require('../services/remoteConfig/RemoteConfigService');
		const runtimeConfig = remoteConfigService.getRuntimeConfig();
		if (typeof runtimeConfig.ENABLE_HTTP_CONDITIONAL_GET === 'boolean') {
			return runtimeConfig.ENABLE_HTTP_CONDITIONAL_GET;
		}
	} catch (error) {
		// Remote config not available; fall back to env.
	}
	return process.env.ENABLE_HTTP_CONDITIONAL_GET !== 'false';
}

function computeEtag(body) {
	const hash = crypto.createHash('sha1').update(body).digest('base64');
	return `W/"${hash}"`;
}

function etagFor({ updatedAt, count, version }) {
	if (updatedAt === null || updatedAt === undefined) {
		return null;
	}
	const normalized = typeof updatedAt === 'string' || typeof updatedAt === 'number'
		? String(updatedAt)
		: (updatedAt instanceof Date ? updatedAt.toISOString() : String(updatedAt));
	const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
	const safeVersion = Number.isFinite(version) ? Math.max(0, Math.floor(version)) : 0;
	const raw = `${normalized}|${safeCount}|${safeVersion}`;
	const hash = crypto.createHash('sha1').update(raw).digest('base64');
	return `W/"${hash}"`;
}

function buildCacheControl({ maxAge = 0, mustRevalidate = true } = {}) {
	const parts = ['private', `max-age=${Math.max(0, Math.floor(maxAge))}`];
	if (mustRevalidate) {
		parts.push('must-revalidate');
	}
	return parts.join(', ');
}

function parseIfNoneMatch(header) {
	if (!header) return [];
	return String(header)
		.split(',')
		.map((token) => token.trim())
		.filter((token) => token.length > 0);
}

function ifNoneMatchMatches(headerValue, etag) {
	if (!headerValue || !etag) return false;
	const candidates = parseIfNoneMatch(headerValue);
	if (candidates.includes('*')) return true;
	return candidates.some((candidate) => candidate === etag || candidate === `W/${etag}` || candidate === etag.replace(/^W\//, ''));
}

function snapshotStats() {
	return {
		enabled: isEnabled(),
		etagHits: stats.etagHits,
		etagMisses: stats.etagMisses,
		bodyBytesSaved: stats.bodyBytesSaved,
		shortCircuitedResponses: stats.shortCircuitedResponses,
		shortCircuitErrors: stats.shortCircuitErrors,
		lastResetAt: stats.lastResetAt,
	};
}

function withConditionalGet(handler, options = {}) {
	const maxAge = Number.isFinite(options.maxAge) ? options.maxAge : 0;
	const cacheControl = options.cacheControl || buildCacheControl({ maxAge });
	// Introspection endpoints (e.g. /api/status, /api/capabilities) embed
	// snapshotStats() in their own JSON representation. Disabling stats
	// recording on those routes avoids self-invalidating etagMisses/etagHits
	// churn so steady state achieves 304 without altering ETag semantics.
	const trackStats = options.trackStats !== false;

	function shortCircuitTo304(res, etag, byteLength) {
		if (trackStats) {
			stats.etagHits += 1;
			stats.bodyBytesSaved += byteLength;
			stats.shortCircuitedResponses += 1;
		}
		if (typeof res.removeHeader === 'function') {
			res.removeHeader('Content-Type');
			res.removeHeader('Content-Length');
		}
		res.setHeader('ETag', etag);
		res.setHeader('Cache-Control', cacheControl);
		res.setHeader('X-Conditional-Get', 'hit');
		return res.status(304).end();
	}

	function applyEtag(req, res, body) {
		if (body === undefined || body === null) {
			return false;
		}
		const isBuffer = Buffer.isBuffer(body);
		const serialized = isBuffer ? body : (typeof body === 'string' ? body : JSON.stringify(body));
		if ((!isBuffer && typeof serialized !== 'string') || serialized.length === 0) {
			if (trackStats) stats.etagMisses += 1;
			return false;
		}
		const byteLength = isBuffer ? body.length : Buffer.byteLength(serialized, 'utf8');
		if (byteLength > MAX_ETAG_BODY_BYTES) {
			if (trackStats) stats.etagMisses += 1;
			return false;
		}
		// Respect a handler-set ETag (e.g. scanner-presets version-based
		// optimistic concurrency) by skipping our deterministic SHA-1 weak
		// validator for this response. The Cache-Control header is still
		// applied so conditional GET clients get a coherent cache directive.
		const presetEtag = res.getHeader && res.getHeader('ETag');
		if (presetEtag && typeof presetEtag === 'string' && presetEtag.length > 0) {
			res.setHeader('Cache-Control', cacheControl);
			if (trackStats) stats.etagMisses += 1;
			res.setHeader('X-Conditional-Get', 'pass-through');
			return false;
		}
		const etag = computeEtag(serialized);
		res.setHeader('ETag', etag);
		res.setHeader('Cache-Control', cacheControl);
		if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
			shortCircuitTo304(res, etag, byteLength);
			return true;
		}
		if (trackStats) stats.etagMisses += 1;
		res.setHeader('X-Conditional-Get', 'miss');
		return false;
	}

	async function invokeHandler(req, res, next) {
		try {
			return await handler(req, res, next);
		} catch (error) {
			return next(error);
		}
	}

	return function conditionalGetMiddleware(req, res, next) {
		// Preserve native Express ETag/freshness semantics globally whenever the
		// gate is disabled (never mutate app.set('etag', false)). When enabled,
		// applyEtag sets ETag before originalSend so Express skips generating its
		// own default weak validator for this response.
		if (req.method !== 'GET' || !isEnabled()) {
			return invokeHandler(req, res, next);
		}

		const originalJson = res.json.bind(res);
		const originalSend = res.send.bind(res);

		function canEvaluateConditionalGet() {
			if (res.headersSent || req.requestDeadlineExceeded || res[CONDITIONAL_GET_FLAG]) {
				return false;
			}
			const effectiveStatus = Number.isInteger(res.statusCode) ? res.statusCode : 200;
			return effectiveStatus >= 200 && effectiveStatus < 300 && effectiveStatus !== 204;
		}

		function tryApplyEtag(body) {
			if (!canEvaluateConditionalGet()) {
				return false;
			}
			try {
				const shortCircuited = applyEtag(req, res, body);
				res[CONDITIONAL_GET_FLAG] = true;
				return shortCircuited;
			} catch (error) {
				if (trackStats) stats.shortCircuitErrors += 1;
				if (process.env.NODE_ENV !== 'test') {
					console.warn('[conditionalGet] ETag computation failed', error.message);
				}
				return false;
			}
		}

		// Track whether applyEtag already ran for this response. Express's
		// res.json() internally calls res.send() — without this guard, our
		// patched res.send would see the ETag we just set and treat it as a
		// "preset" ETag from the handler, suppressing a second evaluation.
		// Stash the flag on the response object itself so each new request
		// gets a fresh middleware invocation state.
		res[CONDITIONAL_GET_FLAG] = false;

		res.json = function patchedJson(body) {
			if (tryApplyEtag(body)) {
				return res;
			}
			return originalJson(body);
		};

		res.send = function patchedSend(body) {
			if (tryApplyEtag(body)) {
				return res;
			}
			return originalSend(body);
		};

		if (stats.lastResetAt === null) {
			stats.lastResetAt = new Date().toISOString();
		}

		return invokeHandler(req, res, next);
	};
}

module.exports = {
	withConditionalGet,
	etagFor,
	computeEtag,
	buildCacheControl,
	parseIfNoneMatch,
	ifNoneMatchMatches,
	snapshotStats,
	resetForTesting,
	isEnabled,
	MAX_ETAG_BODY_BYTES,
};
