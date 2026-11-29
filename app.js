const express = require('express');
const { setupTrustProxy } = require('./src/lib/trustProxy');

const app = express();
const { createCorsMiddleware } = require('./src/lib/cors');
const helmet = require('helmet');
const { getOpenApiDocsRouter } = require('./src/openapi/docs');
const { createCompressionMiddleware } = require('./src/lib/compression');
const bootstrapReadiness = require('./src/lib/bootstrapReadiness');
const { buildEnvironmentBannerMiddleware } = require('./src/lib/environmentBanner');
const { getPublicStatus } = require('./src/controllers/publicStatus');
const { getStatus: getAdminStatus } = require('./src/controllers/status');
const { withConditionalGet } = require('./src/lib/conditionalGet');
const requestDeadline = require('./src/lib/requestDeadline');
const requestLogger = require('./src/lib/requestLogger');
const { buildWebhookBodySize } = require('./src/lib/webhookBodySize');

function captureRawBody(req, _res, buffer) {
	req.rawBody = Buffer.from(buffer);
}

// Configure trusted proxies (e.g. Render reverse proxy or TRUST_PROXY setting)
setupTrustProxy(app);

// Structured request logging — mounted as the outermost middleware so the
// emitted line covers every terminal outcome, including CORS rejections,
// body-parser 413s, request-deadline 408s, rate-limit 429s, and route
// handlers. It only observes the response lifecycle, so mounting it first
// never changes status codes, headers, or body content.
//
// The logger reuses `req.requestId` when the request deadline already stamped
// one, so a logged line and the 408 payload always share the same id.
app.use(requestLogger);
app.use(buildEnvironmentBannerMiddleware());

// Apply CORS before body parsers so parser errors, including structured 413
// responses, retain the same browser-visible headers as successful requests.
app.use(createCorsMiddleware());

// Start the request deadline before body parsing so slow uploads are bounded too.
app.use(requestDeadline);

// Webhook body size limits (configurable via WEBHOOK_MAX_BODY_SIZE; default 256kb).
// Centralized so both JSON and text/plain parsers share the same effective limit and
// the structured 413 error handler is wired in one place.
const webhookBodySize = buildWebhookBodySize();
const webhookBodyPaths = ['/api/webhook', /^\/api\/news-monitor\/?$/];

// Apply the configurable limit only to webhook-style request bodies. Other API
// routes retain Express' existing parser behavior and limit.
app.use(webhookBodyPaths, express.urlencoded({ extended: false, limit: webhookBodySize.jsonLimit, verify: captureRawBody }));
app.use(webhookBodyPaths, express.text({ type: 'text/plain', limit: webhookBodySize.textLimit, verify: captureRawBody }));
app.use(webhookBodyPaths, express.json({ limit: webhookBodySize.jsonLimit, verify: captureRawBody }));
app.use(webhookBodyPaths, webhookBodySize.middleware);
// Fallback parsers for non-webhook routes. The limit is set explicitly rather
// than relying on body-parser's implicit 100kb default, so an oversized payload
// is rejected deterministically instead of tracking an undocumented value.
const BODY_PARSER_LIMIT = '100kb';
app.use(express.urlencoded({ extended: false, limit: BODY_PARSER_LIMIT, verify: captureRawBody }));
app.use(express.text({ type: 'text/plain', limit: BODY_PARSER_LIMIT, verify: captureRawBody }));
app.use(express.json({ limit: BODY_PARSER_LIMIT, verify: captureRawBody }));

// Use helmet for improved security
const contentSecurityPolicy = helmet.contentSecurityPolicy.getDefaultDirectives();
contentSecurityPolicy['script-src'] = ['\'self\'', 'https://www.gstatic.com'];
contentSecurityPolicy['connect-src'] = [
	'\'self\'',
	'https://identitytoolkit.googleapis.com',
	'https://securetoken.googleapis.com',
	'https://www.googleapis.com',
	'https://*.web.app',
	'https://*.firebaseapp.com',
	'https://cabros-bot-production.up.railway.app',
	'https://openclaw.tail5e4271.ts.net',
];
app.use(helmet({ contentSecurityPolicy: { directives: contentSecurityPolicy } }));
app.use(requestDeadline.guard);

const { getDeepHealthcheckHandler } = require('./src/controllers/healthcheck');
const { handleDependencyReadiness } = require('./src/controllers/readiness');
const { getLiveness, getWebReadiness } = require('./src/controllers/webProbes');

// `depth=readiness` runs external provider probes; bare requests keep the
// legacy liveness / `?deep=true` channel contract from master. The deep
// handler is built once at mount time, not per request.
//
// Each route owns its own depth vocabulary and tests only that value, so
// `?depth=dependencies` on /healthcheck and `?depth=readiness` on /ready both
// fall through to the master contract instead of cross-hijacking.
const deepHealthcheckHandler = getDeepHealthcheckHandler();
// Compression is enabled unless explicitly disabled at process startup.
if (process.env.ENABLE_RESPONSE_COMPRESSION !== 'false') {
	app.use(createCompressionMiddleware());
}

app.use('/healthcheck', (req, res, next) => {
	if (req.query.depth === 'readiness') {
		return handleDependencyReadiness(req, res, { failClosed: false });
	}
	return deepHealthcheckHandler(req, res, next);
});

app.get('/ready', (req, res) => {
	if (req.query.depth === 'dependencies') {
		// Layer the dependency verdict on top of the bootstrap gate rather than
		// replacing it, so a pending or failed bootstrap can never be reported
		// as a healthy 200 to a load balancer.
		return handleDependencyReadiness(req, res, {
			failClosed: true,
			bootstrap: () => bootstrapReadiness.getStatus(),
		});
	}
	const status = bootstrapReadiness.getStatus();
	return res.status(status.ready ? 200 : 503).json(status);
});

app.get('/livez', getLiveness);
app.get('/readyz', getWebReadiness);

// The performance harness needs process-local diagnostics during local test runs.
// Keep the endpoint unavailable in development and production, and retain API-key auth.
if (process.env.NODE_ENV === 'test' && process.env.ENABLE_API_ONLY_MODE === 'true') {
	const { validateApiKey } = require('./src/lib/auth');
	const { performanceDiagnosticsHandler } = require('./src/lib/performanceDiagnostics');
	app.get('/diag', validateApiKey, performanceDiagnosticsHandler);
}

// Public, unauthenticated, read-only status snapshot. Mounted before the
// rate limiter so monitoring traffic and embedded status widgets never hit
// the global bucket and never require operator credentials.
app.get('/api/public/status', withConditionalGet(getPublicStatus(getAdminStatus)));

// Public, read-only API contract and interactive documentation (mounted before
// the rate limiter so browsing documentation and the admin console does not consume
// the protected /api budget).
app.use(getOpenApiDocsRouter());

// Rate Limiter (must be after healthcheck, public status, and public docs to avoid limiting them)
app.use(require('./src/lib/rateLimiter'));

module.exports = app;
