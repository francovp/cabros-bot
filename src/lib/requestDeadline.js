// src/lib/requestDeadline.js
// Global request-deadline middleware. Enforces a hard ceiling on the
// duration of any handler that opts in, so slow external providers
// (Gemini, TradingView MCP, Twelve Data, etc.) cannot hold the connection
// open past the reverse-proxy timeout.
//
// Behavior:
//   - Wraps response lifecycle in a setTimeout that fires after
//     REQUEST_TIMEOUT_MS (default 30000, integer 1000-120000).
//   - When the deadline is exceeded the middleware writes
//     `408 REQUEST_TIMEOUT` with a structured payload and a per-request
//     `requestId` (re-uses `req.requestId` if the request-id middleware
//     has already stamped it; otherwise generates one).
//   - If the response has already been sent before the deadline, the
//     timeout is a no-op (no double-send).
//   - Exempts `/healthcheck`, `/ready`, `/livez`, `/readyz`, `/openapi.json`, `/docs`, and any
//     path in REQUEST_DEADLINE_EXEMPT_PATHS (comma-separated).
//   - Honors `REQUEST_TIMEOUT_MS` malformed/non-finite/out-of-range values
//     by falling back to the documented default and logging a single
//     structured warning.

const { randomUUID } = require('crypto');

const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const invalidConfigWarnings = new Set();

const DEFAULT_EXEMPT_PATHS = new Set([
	'/healthcheck',
	'/ready',
	'/livez',
	'/readyz',
	'/openapi.json',
	'/docs',
]);

function readPositiveInteger(name, fallback) {
	const rawValue = process.env[name];
	if (rawValue === undefined) return fallback;

	const trimmed = String(rawValue).trim();
	if (!/^\d+$/.test(trimmed)) {
		if (!invalidConfigWarnings.has(name)) {
			invalidConfigWarnings.add(name);
			console.warn(
				`[RequestDeadline] Invalid ${name}; using the safe default of ${fallback}ms.`,
			);
		}
		return fallback;
	}

	const value = Number(trimmed);
	if (
		!Number.isFinite(value) ||
		!Number.isSafeInteger(value) ||
		value < MIN_TIMEOUT_MS ||
		value > MAX_TIMEOUT_MS
	) {
		if (!invalidConfigWarnings.has(name)) {
			invalidConfigWarnings.add(name);
			console.warn(
				`[RequestDeadline] ${name}=${trimmed} outside ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}; using default ${fallback}ms.`,
			);
		}
		return fallback;
	}

	return value;
}

/**
 * `/docs` serves a Swagger UI page that then pulls `swagger-ui.css`,
 * `swagger-ui-bundle.js`, `swagger-ui-standalone-preset.js`, and
 * `swagger-initializer.js` from the same router. Exact set membership exempts
 * none of those, so treating `/docs` as a subtree keeps the deadline and the
 * structured request log in agreement about what counts as a probe route.
 */
const EXEMPT_SUBTREES = ['/docs'];

/**
 * Single normalization rule for both the exemption set and the incoming
 * request: lower-case, then drop trailing slashes. Applying the same rule to
 * configured entries is what makes `REQUEST_DEADLINE_EXEMPT_PATHS=/api/slow/`
 * match a request for `/api/slow`; storing the configured slash while the
 * request normalizer removes it silently exempts nothing while the operator
 * believes it worked.
 */
function normalizeExemptPath(rawPath) {
	const lowered = String(rawPath).trim().toLowerCase();
	if (lowered.length === 0) return '';
	const withLeadingSlash = lowered.startsWith('/') ? lowered : `/${lowered}`;
	// `/` normalizes to `/` rather than the empty string, so the root path stays
	// expressible as a configuration value.
	return withLeadingSlash.replace(/\/+$/, '') || '/';
}

/**
 * The single exemption predicate, shared with `src/lib/requestLogger.js` so the
 * deadline and the request log cannot drift on what counts as a probe route.
 */
function isExemptPath(rawPath, exemptPaths) {
	const normalized = normalizeExemptPath(rawPath);
	if (!normalized) return false;
	if (exemptPaths.has(normalized)) return true;
	for (const prefix of EXEMPT_SUBTREES) {
		if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
	}
	return false;
}

function parseExemptPaths() {
	// Normalized through `normalizeExemptPath` so configured entries follow the
	// same rule as incoming requests.
	const paths = new Set();
	for (const path of DEFAULT_EXEMPT_PATHS) {
		paths.add(normalizeExemptPath(path));
	}

	const raw = process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
	if (!raw) return paths;

	for (const part of String(raw).split(',')) {
		const trimmed = part.trim();
		if (trimmed) paths.add(normalizeExemptPath(trimmed));
	}
	return paths;
}

const remoteConfigService = require('../services/remoteConfig/RemoteConfigService');

let testOverrides = null;

function resolveTimeoutMs() {
	if (testOverrides && typeof testOverrides.timeoutMs === 'number') {
		return testOverrides.timeoutMs;
	}
	const envTimeout = readPositiveInteger('REQUEST_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
	try {
		const status = remoteConfigService.getStatus();
		if (status && status.enabled) {
			const runtimeConfig = remoteConfigService.getRuntimeConfig();
			if (runtimeConfig && typeof runtimeConfig.REQUEST_TIMEOUT_MS === 'number') {
				return runtimeConfig.REQUEST_TIMEOUT_MS;
			}
		}
	} catch (_) {
		// fail-open to environment variable and fallback
	}
	return envTimeout;
}

function resolveExemptPaths() {
	if (testOverrides && testOverrides.exemptPaths instanceof Set) {
		return testOverrides.exemptPaths;
	}
	return parseExemptPaths();
}

function resolveRequestId(req) {
	const headers = req && req.headers;
	const candidates = [
		req && req.requestId,
		headers && headers['x-request-id'],
		headers && headers['X-Request-Id'],
		headers && headers['x-request-ID'],
	];

	for (const raw of candidates) {
		if (typeof raw !== 'string') continue;
		const trimmed = raw.trim();
		if (trimmed.length > 0 && trimmed.length <= 128 && /^[\x21-\x7E]+$/.test(trimmed)) {
			return trimmed;
		}
	}

	return randomUUID();
}

function normalizePath(req) {
	const raw = req.originalUrl || req.url || req.path || '';
	return normalizeExemptPath(String(raw).split('?')[0]);
}

function requestDeadline(req, res, next) {
	const exemptPaths = resolveExemptPaths();
	const requestPath = normalizePath(req);
	if (isExemptPath(requestPath, exemptPaths)) {
		return next();
	}

	const timeoutMs = resolveTimeoutMs();
	const requestId = resolveRequestId(req);
	req.requestId = requestId;
	res.setHeader('X-Request-Id', requestId);

	const startTime = typeof req.startTime === 'number' && Number.isFinite(req.startTime)
		? req.startTime
		: Date.now();
	req.startTime = startTime;
	req.requestContext = { requestId, startTime };
	req.requestDeadlineAt = startTime + timeoutMs;
	const deadlineController = new AbortController();
	let deadlineFired = false;
	let responseFinished = false;
	let allowDeadlineResponse = false;
	const originalSetHeader = res.setHeader;
	const originalSend = res.send;
	const originalJson = res.json;
	const originalEnd = res.end;
	const originalWrite = res.write;
	const originalWriteHead = res.writeHead;
	const originalStatus = res.status;
	const canWrite = () => !req.requestDeadlineExceeded || allowDeadlineResponse;
	req.requestDeadlineSignal = deadlineController.signal;
	req.requestDeadlineLateStatusCode = 200;

	res.setHeader = function(...args) {
		if (!canWrite()) return this;
		return originalSetHeader.apply(this, args);
	};
	res.send = function(...args) {
		if (!canWrite()) return this;
		return originalSend.apply(this, args);
	};
	res.json = function(...args) {
		if (!canWrite()) return this;
		return originalJson.apply(this, args);
	};
	res.end = function(...args) {
		if (!canWrite()) return this;
		return originalEnd.apply(this, args);
	};
	res.write = function(...args) {
		if (!canWrite()) return false;
		return originalWrite.apply(this, args);
	};
	res.writeHead = function(...args) {
		if (!canWrite()) return this;
		return originalWriteHead.apply(this, args);
	};
	if (typeof originalStatus === 'function') {
		res.status = function(...args) {
			if (req.requestDeadlineExceeded && !allowDeadlineResponse) {
				const statusCode = Number(args[0]);
				if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
					req.requestDeadlineLateStatusCode = statusCode;
				}
				return this;
			}
			return originalStatus.apply(this, args);
		};
	}

	const closeIncompleteRequest = () => {
		if (req.requestDeadlineExceeded && !req.complete && !req.destroyed && typeof req.destroy === 'function') {
			req.destroy();
		}
	};
	const timer = setTimeout(() => {
		deadlineFired = true;
		if (responseFinished || res.headersSent || res.writableEnded) return;
		req.requestDeadlineExceeded = true;
		deadlineController.abort(new Error(`Request deadline exceeded after ${timeoutMs}ms`));

		const durationMs = Date.now() - startTime;
		console.warn(
			`[RequestDeadline] 408 REQUEST_TIMEOUT after ${durationMs}ms on ${req.method} ${requestPath} (requestId=${requestId})`,
		);

		allowDeadlineResponse = true;
		req.requestDeadlineResponse = true;
		try {
			res.setHeader('Content-Type', 'application/json; charset=utf-8');
			res.setHeader('Connection', 'close');
			res.status(408).json({
				error: 'Request Timeout',
				code: 'REQUEST_TIMEOUT',
				requestId,
				deadlineMs: timeoutMs,
				durationMs,
			});
		} catch (err) {
			console.warn(
				`[RequestDeadline] failed to send 408 for ${requestPath}: ${err && err.message ? err.message : err}`,
			);
		} finally {
			req.requestDeadlineResponse = false;
			allowDeadlineResponse = false;
		}
	}, timeoutMs);

	if (typeof timer.unref === 'function') {
		timer.unref();
	}

	const finalize = () => {
		responseFinished = true;
		if (!deadlineFired) clearTimeout(timer);
	};
	const abortOnPrematureClose = () => {
		if (responseFinished || res.writableFinished || res.writableEnded || res.finished) {
			finalize();
			return;
		}

		req.requestDeadlineClientDisconnected = true;
		deadlineController.abort(new Error('Request client disconnected before the response finished'));
		finalize();
	};

	res.once('finish', finalize);
	res.once('close', abortOnPrematureClose);
	res.once('finish', closeIncompleteRequest);
	res.once('close', closeIncompleteRequest);

	next();
}

function isRequestTerminated(req) {
	return Boolean(
		req && (
			req.requestDeadlineExceeded ||
			req.requestDeadlineClientDisconnected ||
			(req.requestDeadlineSignal && req.requestDeadlineSignal.aborted)
		),
	);
}

function rejectExpiredRequest(req, res, next) {
	if (isRequestTerminated(req)) return;
	return next();
}

requestDeadline.enableTestMode = function() {
	// Preserved for compatibility
};

requestDeadline.disableTestMode = function() {
	testOverrides = null;
};

requestDeadline.setTestOverrides = function(overrides) {
	testOverrides = overrides;
};

requestDeadline.resetForTests = function() {
	invalidConfigWarnings.clear();
	testOverrides = null;
};

requestDeadline.constants = Object.freeze({
	DEFAULT_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
	MAX_TIMEOUT_MS,
	DEFAULT_EXEMPT_PATHS,
});

module.exports = requestDeadline;
requestDeadline.resolveRequestId = resolveRequestId;
requestDeadline.resolveExemptPaths = resolveExemptPaths;
requestDeadline.isExemptPath = isExemptPath;
requestDeadline.normalizeExemptPath = normalizeExemptPath;
requestDeadline.guard = rejectExpiredRequest;
requestDeadline.isTerminated = isRequestTerminated;
