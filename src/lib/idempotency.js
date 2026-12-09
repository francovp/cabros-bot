'use strict';

const { idempotencyService } = require('../services/storage/IdempotencyService');
const requestDeadline = require('./requestDeadline');
const { sendErrorFrom } = require('./errorEnvelope');
const { resolveDryRun, resolveDryRunCost } = require('./dryRunRequest');

// Surfaces whose dry-run response must stay side-effect free, so a probe never
// reserves or caches a key. Path-scoped rather than global: /webhook/alert
// keeps its existing idempotent dry-run behaviour unchanged.
const DRY_RUN_IDEMPOTENCY_BYPASS_PATHS = new Set(['/api/webhook/message']);

// Issue #745: cost probes bypass idempotency only on the four endpoints that
// actually implement dryRun=cost. A global flag bypass would let
// ?estimate=true skip replay protection on unrelated routes (e.g. job
// retry), allowing duplicate side effects under the same key.
const COST_IDEMPOTENCY_BYPASS_PATHS = new Set([
	'/api/news-monitor',
	'/api/jobs/tradingview-analysis',
	'/api/webhook/expanded-analysis-alert',
	'/api/webhook/market-scanner-alert',
]);

function getRequestPath(req) {
	if (typeof req.path === 'string' && req.path.length > 0) {
		return req.path;
	}

	if (typeof req.originalUrl === 'string' && req.originalUrl.length > 0) {
		return req.originalUrl.split('?')[0];
	}

	if (typeof req.url === 'string' && req.url.length > 0) {
		return req.url.split('?')[0];
	}

	return '';
}

// Inside a mounted router req.path is relative to the mount point, so the
// effective route is only visible once the baseUrl prefix is put back. Both
// spellings are accepted so the allowlist works mounted or unmounted.
function matchesBypassPath(req) {
	const relative = getRequestPath(req);
	if (DRY_RUN_IDEMPOTENCY_BYPASS_PATHS.has(relative)) {
		return true;
	}
	const baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
	return Boolean(baseUrl) && DRY_RUN_IDEMPOTENCY_BYPASS_PATHS.has(`${baseUrl}${relative}`);
}

function matchesCostBypassPath(req) {
	const relative = getRequestPath(req);
	if (COST_IDEMPOTENCY_BYPASS_PATHS.has(relative)) {
		return true;
	}
	const baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
	return Boolean(baseUrl) && COST_IDEMPOTENCY_BYPASS_PATHS.has(`${baseUrl}${relative}`);
}

function buildRequestFingerprint(req) {
	let body = req.body || {};
	if (body && typeof body === 'object') {
		body = { ...body };
		delete body.idempotencyKey;
		delete body.idempotency_key;
	}

	let query = req.query || {};
	if (query && typeof query === 'object') {
		query = { ...query };
		delete query.idempotencyKey;
		delete query.idempotency_key;
	}

	return {
		method: req.method || 'GET',
		path: getRequestPath(req),
		body,
		query,
	};
}

function sendCachedResponse(req, res, cachedRecord) {
	res.set('Idempotency-Replay', 'true');

	if (cachedRecord.headers) {
		for (const [hk, hv] of Object.entries(cachedRecord.headers)) {
			if (hv) res.set(hk, hv);
		}
	}

	res.status(cachedRecord.statusCode);

	// The cached body carries the ORIGINAL request's `requestId`, but the replay
	// is a distinct HTTP request: the request deadline resolved a fresh id for
	// it, stamped it on `req.requestId`, returned it in the `X-Request-Id`
	// header, and the structured access log emitted that same id. Replaying the
	// original id in the body would split one response across two correlation
	// surfaces, so an operator searching logs by the body's advertised id would
	// never find the replay. Rewrite it to the current request's id; the
	// original remains available in the stored record and in the alert audit.
	const replayedRequestId = req && req.requestId;
	let finalBody = cachedRecord.responseBody;
	if (finalBody && typeof finalBody === 'object') {
		finalBody = { ...finalBody, idempotencyReplayed: true };
		if (replayedRequestId && typeof finalBody.requestId === 'string') {
			finalBody.requestId = replayedRequestId;
		}
		return res.json(finalBody);
	} else if (typeof finalBody === 'string') {
		try {
			const parsed = JSON.parse(finalBody);
			parsed.idempotencyReplayed = true;
			if (replayedRequestId && typeof parsed.requestId === 'string') {
				parsed.requestId = replayedRequestId;
			}
			return res.json(parsed);
		} catch (error) {
			// Leave as plain string/text
		}
	}

	return res.send(finalBody);
}

function getIdempotencyKey(req) {
	const headers = req.headers || {};
	if (headers['idempotency-key'] !== undefined) {
		return headers['idempotency-key'];
	}
	if (headers['x-idempotency-key'] !== undefined) {
		return headers['x-idempotency-key'];
	}

	const body = req.body;
	if (body && typeof body === 'object') {
		if (body.idempotencyKey !== undefined) return body.idempotencyKey;
		if (body.idempotency_key !== undefined) return body.idempotency_key;
	}

	const query = req.query;
	if (query && typeof query === 'object') {
		if (query.idempotencyKey !== undefined) return query.idempotencyKey;
		if (query.idempotency_key !== undefined) return query.idempotency_key;
	}

	return undefined;
}

/**
 * Express middleware to handle idempotency key checks and response caching.
 */
function idempotencyMiddleware(req, res, next) {
	// A dry run dispatches nothing, so reserving and completing a key for it
	// would hand the caller a replayable response for work that never happened:
	// a later live request reusing that key would receive the probe's body
	// instead of delivering. Skipping here keeps the probe usable.
	if (matchesBypassPath(req) && resolveDryRun(req)) {
		return next();
	}
	// Issue #745: a cost estimate dispatches nothing and makes zero billable
	// calls, so it must never reserve or cache an idempotency key on any path.
	// When the feature is disabled the probe is a live request and must not bypass.
	if (resolveDryRunCost(req) && matchesCostBypassPath(req)) {
		try {
			// Lazy require: cost module only lazily reads RemoteConfig, no cycle at load.
			// eslint-disable-next-line global-require
			const costEstimationService = require('../services/cost/CostEstimationService');
			if (costEstimationService.isEnabled()) {
				return next();
			}
		} catch (error) {
			return next();
		}
	}

	// 1. Get the key from headers (recommended), request body, or query params
	const key = getIdempotencyKey(req);

	if (key === undefined) {
		return next();
	}

	// Reject non-string values instead of allowing object/array identity keys.
	if (typeof key !== 'string' || !key.trim()) {
		return sendErrorFrom(res, 400, {
			error: 'Idempotency key must be a non-empty string',
			code: 'INVALID_REQUEST',
		});
	}

	const requestFingerprint = buildRequestFingerprint(req);

	const handleReservation = (reservation) => {
		if (requestDeadline.isTerminated ? requestDeadline.isTerminated(req) : req.requestDeadlineExceeded) {
			if (reservation && reservation.state === 'fresh') {
				const releaseError = new Error('Initial idempotent request exceeded its request deadline or disconnected before the controller started');
				releaseError.code = 'IDEMPOTENCY_RELEASED';
				releaseError.statusCode = 409;
				idempotencyService.release(key, requestFingerprint, releaseError);
			}
			return requestDeadline.guard(req, res, () => {});
		}

		if (reservation.state === 'completed') {
			console.debug('[Idempotency] Replaying cached response');
			return sendCachedResponse(req, res, reservation.record);
		}

		if (reservation.state === 'pending') {
			console.debug('[Idempotency] Waiting for in-flight response');
			return reservation.promise
				.then((cachedRecord) => sendCachedResponse(req, res, cachedRecord))
				.catch((error) => {
					if (error && (error.code === 'IDEMPOTENCY_RELEASED' || error.code === 'IDEMPOTENCY_CONFLICT')) {
						return sendErrorFrom(res, 409, {
							error: error.message,
							code: error.code || 'IDEMPOTENCY_CONFLICT',
						});
					}
					return next(error);
				});
		}

		// First-time request: intercept the response methods to cache the output on completion
		res.set('Idempotency-Replay', 'false');

		const originalSend = res.send;
		const originalJson = res.json;
		const originalEnd = res.end;
		let responseCached = false;
		let reservationReleased = false;
		const releaseTimedOutReservation = () => {
			if (reservationReleased || !req.requestDeadlineExceeded || req.requestDeadlineResponse) return;
			reservationReleased = true;
			const releaseError = new Error('Initial idempotent request exceeded its request deadline');
			releaseError.code = 'IDEMPOTENCY_RELEASED';
			releaseError.statusCode = 409;
			idempotencyService.release(key, requestFingerprint, releaseError);
		};

		const releaseReservation = (statusCode) => {
			if (reservationReleased) return;
			reservationReleased = true;
			const isThrottled = statusCode === 429;
			const releaseError = new Error(
				isThrottled
					? 'Initial idempotent request was rate limited or throttled'
					: 'Initial idempotent request failed before a replayable response was available',
			);
			releaseError.code = 'IDEMPOTENCY_RELEASED';
			releaseError.statusCode = 409;
			idempotencyService.release(key, requestFingerprint, releaseError);
		};

		const cacheResponse = (body) => {
			if (responseCached) {
				return;
			}
			// Do not cache the synthetic 408; a late handler response is still
			// authoritative for idempotent side effects and must remain replayable.
			if (req.requestDeadlineExceeded && req.requestDeadlineResponse) {
				return;
			}

			let responseBody = body;
			if (typeof body === 'string') {
				try {
					responseBody = JSON.parse(body);
				} catch (e) {
					// Keep as string
				}
			} else if (Buffer.isBuffer(body)) {
				try {
					responseBody = JSON.parse(body.toString('utf8'));
				} catch (e) {
					responseBody = body.toString('utf8');
				}
			}

			const responseStatusCode = req.requestDeadlineExceeded && !req.requestDeadlineResponse
				? (req.requestDeadlineLateStatusCode || 200)
				: res.statusCode;
			const replayableIndeterminateQueueResponse = responseStatusCode === 503
				&& responseBody
				&& typeof responseBody === 'object'
				&& responseBody.code === 'JOB_QUEUE_ACCEPTANCE_UNKNOWN'
				&& typeof responseBody.jobId === 'string'
				&& responseBody.jobId.length > 0;
			const replayableIndeterminateOrderResponse = responseStatusCode === 503
				&& responseBody
				&& typeof responseBody === 'object'
				&& responseBody.code === 'BINANCE_ORDER_STATUS_UNKNOWN';
			if (responseStatusCode >= 500 && !replayableIndeterminateQueueResponse && !replayableIndeterminateOrderResponse) {
				if (req.requestDeadlineExceeded) releaseTimedOutReservation();
				return;
			}
			if (responseStatusCode === 429) {
				releaseReservation(429);
				return;
			}
			responseCached = true;

			const contentType = res.get('content-type');
			const headers = {};
			if (contentType !== undefined && contentType !== null) {
				headers['content-type'] = contentType;
			}

			idempotencyService.set(key, requestFingerprint, {
				statusCode: responseStatusCode,
				body: responseBody,
				headers,
			});
		};

		res.send = function(body) {
			const result = originalSend.apply(this, arguments);
			cacheResponse(body);
			return result;
		};

		res.json = function(obj) {
			const result = originalJson.apply(this, arguments);
			cacheResponse(obj);
			return result;
		};

		res.on('finish', () => {
			if (!responseCached && (res.statusCode >= 500 || res.statusCode === 429)) {
				releaseReservation(res.statusCode);
			}
		});
		res.end = function(...args) {
			const result = originalEnd.apply(this, args);
			if (req.requestDeadlineExceeded && !req.requestDeadlineResponse) {
				cacheResponse(args[0]);
			}
			return result;
		};

		return next();
	};

	try {
		const reservation = idempotencyService.reserve(key, requestFingerprint);
		if (reservation && typeof reservation.then === 'function') {
			return reservation
				.then(handleReservation)
				.catch((error) => {
					if (requestDeadline.isTerminated ? requestDeadline.isTerminated(req) : req.requestDeadlineExceeded) {
						return requestDeadline.guard(req, res, () => {});
					}
					if (error.code === 'IDEMPOTENCY_CONFLICT') {
						console.warn('[Idempotency] Conflict detected');
						return sendErrorFrom(res, 409, {
							error: error.message,
							code: error.code,
						});
					}
					if (error.code === 'IDEMPOTENCY_LIMIT_EXCEEDED') {
						console.warn('[Idempotency] Limit exceeded');
						return sendErrorFrom(res, 429, {
							error: error.message,
							code: error.code,
						});
					}
					return next(error);
				});
		}
		return handleReservation(reservation);
	} catch (error) {
		if (requestDeadline.isTerminated ? requestDeadline.isTerminated(req) : req.requestDeadlineExceeded) {
			return requestDeadline.guard(req, res, () => {});
		}
		if (error.code === 'IDEMPOTENCY_CONFLICT') {
			console.warn('[Idempotency] Conflict detected');
			return sendErrorFrom(res, 409, {
				error: error.message,
				code: error.code,
			});
		}
		if (error.code === 'IDEMPOTENCY_LIMIT_EXCEEDED') {
			console.warn('[Idempotency] Limit exceeded');
			return sendErrorFrom(res, 429, {
				error: error.message,
				code: error.code,
			});
		}
		return next(error);
	}
}

module.exports = {
	DRY_RUN_IDEMPOTENCY_BYPASS_PATHS,
	getIdempotencyKey,
	idempotencyMiddleware,
};
