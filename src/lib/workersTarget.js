/**
 * Cloudflare Workers deployment-target gate (issue #1449).
 *
 * The Workers entry point (`workers/api/src/index.mjs`) is opt-in and
 * HTTP-only: it mounts the same Express app and `/api` router as the Node
 * entry point, but it never starts process-owned work (Telegram polling,
 * schedulers, BullMQ consumers, the signal-outcome evaluator, MCP warmup)
 * and it must never silently degrade routes that depend on that work or on
 * Firestore. Those routes are gated here with an explicit
 * `503 WORKERS_TARGET_UNAVAILABLE` envelope so an operator can tell
 * "not available on this target" apart from a provider outage.
 *
 * The gate is a no-op unless `CABROS_DEPLOYMENT_TARGET=cloudflare-workers`,
 * which only the Workers entry point sets. The Node/Render path is
 * byte-for-byte unchanged when the variable is unset.
 */

const { sendError } = require('./errorEnvelope');

const WORKERS_DEPLOYMENT_TARGET = 'cloudflare-workers';
const WORKERS_TARGET_UNAVAILABLE_CODE = 'WORKERS_TARGET_UNAVAILABLE';

/**
 * Route prefixes (relative to `/api`) that are unavailable on the Workers
 * target because they need a long-running process owner or Firestore
 * (firebase-admin's gRPC transport is not available in the Workers
 * runtime). The documented owner for each group lives in
 * `docs/cloudflare-workers.md`.
 */
const WORKERS_GATED_ROUTE_PREFIXES = Object.freeze([
	'/jobs',
	'/trading',
	'/alerts',
	'/outcomes',
	'/symbol-analyses',
	'/scanner-presets',
	'/alert-subscribers',
	'/preferences',
	'/admin/events',
	'/news-monitor/analyses',
	'/news-monitor/summary',
	'/news-monitor/pause',
	'/news-monitor/resume',
	'/news-monitor/status',
	// Added by master after the initial Workers gate list was written;
	// audited route-by-route on merge (issue #1449 follow-up):
	'/chat-subscriptions',
	'/delivery-incidents',
	'/enrollments',
	'/portfolio',
	'/research',
	'/release-notes',
	'/ops/snooze',
	'/pretrade-check',
]);

/**
 * Process-owned capabilities that the Workers target deliberately does not
 * run. Each entry names the supported owner so the work is neither dropped
 * nor executed once per Worker isolate.
 */
const PROCESS_OWNED_WORK = Object.freeze([
	{
		capability: 'telegram-long-polling',
		owner: 'Render Node web service (index.js bot.launch polling)',
	},
	{
		capability: 'whatsapp-inbound-command-bridge',
		owner: 'Render Node web service (index.js WhatsAppCommandBridgeService poll loop)',
	},
	{
		capability: 'news-monitor-scheduler',
		owner: 'Render Node web service or dedicated worker (NEWS_MONITOR_SCHEDULER_WORKER_ROLE)',
	},
	{
		capability: 'scanner-preset-scheduler',
		owner: 'Render Node web service or dedicated worker (SCANNER_PRESET_SCHEDULER_WORKER_ROLE)',
	},
	{
		capability: 'alert-scheduler',
		owner: 'Render Node web service or dedicated worker (ALERT_SCHEDULER_WORKER_ROLE)',
	},
	{
		capability: 'notification-redrive',
		owner: 'Render Node web service or dedicated worker (notificationRedriveService.startWorker)',
	},
	{
		capability: 'bullmq-job-consumers',
		owner: 'Render jobs worker (worker.js BullMQ Worker consumer)',
	},
	{
		capability: 'signal-outcome-evaluator',
		owner: 'Render Node web service or signal-outcome worker (SignalOutcomeService.startWorker)',
	},
	{
		capability: 'tradingview-mcp-warmup',
		owner: 'Render Node web service (index.js TradingViewMcpService.startWarmupScheduler)',
	},
	{
		capability: 'user-price-alert-worker',
		owner: 'Render Node web service or dedicated worker (UserPriceAlertService.startWorker)',
	},
	{
		capability: 'job-backlog-monitor',
		owner: 'Render Node web service (index.js jobBacklogService.startMonitor)',
	},
	{
		capability: 'chat-subscription-scheduler',
		owner: 'Render Node web service (index.js ChatSubscriptionSchedulerService.startWorker)',
	},
]);

function isWorkersDeploymentTarget(env = process.env) {
	return Boolean(env) && env.CABROS_DEPLOYMENT_TARGET === WORKERS_DEPLOYMENT_TARGET;
}

function resolveApiRelativePath(req) {
	let pathname = '';
	if (req && typeof req.path === 'string' && req.path.length > 0) {
		pathname = req.path;
	} else {
		const rawUrl = (req && (req.originalUrl || req.url)) || '';
		pathname = String(rawUrl).split('?')[0];
	}
	// Express routing is case-insensitive, so the gate must compare
	// case-insensitively too — otherwise `/api/JOBS` would reach the jobs
	// handler that `/api/jobs` correctly gates. Normalize mount-relative
	// (`/jobs`) and full (`/api/jobs`) forms, and drop a trailing slash so
	// `/api/jobs/` gates like `/api/jobs`.
	pathname = pathname.toLowerCase();
	if (pathname === '/api') {
		pathname = '';
	} else if (pathname.startsWith('/api/')) {
		pathname = pathname.slice('/api'.length);
	}
	if (pathname.length > 1 && pathname.endsWith('/')) {
		pathname = pathname.replace(/\/+$/, '');
	}
	return pathname;
}

function isGatedWorkersRoute(req) {
	const relativePath = resolveApiRelativePath(req);
	return WORKERS_GATED_ROUTE_PREFIXES.some(
		(prefix) => relativePath === prefix || relativePath.startsWith(`${prefix}/`),
	);
}

/**
 * Stamp `x-cabros-deployment-target: cloudflare-workers` on Workers
 * responses so smoke checks and log archaeology can prove which target
 * served a response. No-op on the Node target.
 */
function deploymentTargetHeader(req, res, next) {
	if (isWorkersDeploymentTarget() && res && typeof res.setHeader === 'function') {
		res.setHeader('x-cabros-deployment-target', WORKERS_DEPLOYMENT_TARGET);
	}
	return next();
}

/**
 * Express middleware: on the Workers target, explicitly reject gated
 * routes with the shared error envelope. Everywhere else (and on the Node
 * target) it is a pass-through.
 */
function workersRouteGate(req, res, next) {
	if (!isWorkersDeploymentTarget() || !isGatedWorkersRoute(req)) {
		return next();
	}
	return sendError(res, 503, {
		code: WORKERS_TARGET_UNAVAILABLE_CODE,
		error: 'This route is not available on the Cloudflare Workers deployment target; use the Render Node service (see docs/cloudflare-workers.md).',
		retryable: false,
		requestId: req && req.requestId,
	});
}

module.exports = {
	WORKERS_DEPLOYMENT_TARGET,
	WORKERS_TARGET_UNAVAILABLE_CODE,
	WORKERS_GATED_ROUTE_PREFIXES,
	PROCESS_OWNED_WORK,
	isWorkersDeploymentTarget,
	isGatedWorkersRoute,
	deploymentTargetHeader,
	workersRouteGate,
};
