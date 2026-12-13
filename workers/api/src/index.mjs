/* global process, console */
/**
 * Cloudflare Workers entry point for the Cabros Bot HTTP API (issue #1449).
 *
 * Opt-in, HTTP-only counterpart to the Node/Render entry point (`index.js`).
 * It mounts the same Express app (`app.js`) and the same `/api` router
 * (`src/routes/index.js`) behind Cloudflare's Node HTTP adapter, with two
 * deliberate differences:
 *
 * 1. No process-owned work is started. Telegram long polling, the
 *    schedulers, BullMQ consumers, the signal-outcome evaluator, MCP
 *    warmup, and every other timer stay owned by the Render Node services
 *    (see `PROCESS_OWNED_WORK` in `src/lib/workersTarget.js` and
 *    `docs/cloudflare-workers.md`). A Telegraf instance is constructed
 *    purely as a Bot API client when Telegram delivery is enabled; it is
 *    never launched, so it never polls.
 * 2. Routes that need a long-running process owner or Firestore are
 *    explicitly gated with `503 WORKERS_TARGET_UNAVAILABLE` instead of
 *    silently degrading (`workersRouteGate`).
 *
 * Secrets are Cloudflare secret bindings (`wrangler secret put ...`),
 * surfaced through `env` and copied onto `process.env` before the Express
 * app loads, because the existing services read configuration from
 * `process.env`. Non-secret settings live in `wrangler.toml` `[vars]`.
 * No credential is ever logged.
 *
 * Initialization runs in a single promise that the exported `fetch`
 * handler awaits once (no top-level await, so the bundle step can emit
 * either module format). Dynamic `import()` calls inside it also
 * guarantee the environment bindings are in place before any application
 * module evaluates.
 */

import { httpServerHandler } from 'cloudflare:node';
import { env } from 'cloudflare:workers';

async function initializeWorker(context) {
	// 1. Configuration first: the app and services read `process.env` at
	//    load and per request, so secret/var bindings must be in place
	//    before any application module is imported.
	process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
	for (const [key, value] of Object.entries(env || {})) {
		if (typeof value === 'string' && value.length > 0) {
			process.env[key] = value;
		}
	}

	// Logging/monitoring bootstrap (fail-open inside SentryService.init).
	await import('../../../instrument.js');

	// Readiness parity with the Node entry point: Telegram polling and the
	// news-monitor scheduler are not owned by this target, so they are
	// explicitly not required; notification services become the one
	// required component (marked ready below once initialized).
	const bootstrapReadiness = (await import('../../../src/lib/bootstrapReadiness.js')).default;
	bootstrapReadiness.begin({ telegramRequired: false, newsMonitorRequired: false });

	const app = (await import('../../../app.js')).default;
	const { getRoutes } = await import('../../../src/routes/index.js');
	const { workersRouteGate, deploymentTargetHeader } = await import('../../../src/lib/workersTarget.js');
	const { initializeNotificationServices } = await import('../../../src/controllers/webhooks/handlers/alert/alert.js');

	// 2. Telegram delivery client (Bot API only — never launched/polled
	//    here). Construction failures fail open to `null`: handlers then
	//    report the Telegram channel as disabled instead of failing the
	//    whole Worker.
	let telegramBotClient = null;
	if (process.env.ENABLE_TELEGRAM_BOT === 'true' && process.env.BOT_TOKEN) {
		try {
			const { Telegraf } = await import('telegraf');
			telegramBotClient = new Telegraf(process.env.BOT_TOKEN);
		} catch (error) {
			telegramBotClient = null;
			console.warn(`[workers] Telegram API client unavailable; Telegram delivery disabled: ${error.message}`);
		}
	}

	// 3. Mount the existing API router behind the Workers-target gate.
	//    The bot getter resolves to the API client above (or null),
	//    matching the disabled-bot branch of the Node entry point.
	app.use('/api', deploymentTargetHeader, workersRouteGate, getRoutes(() => telegramBotClient));

	// 4. Error handling parity with index.js (no-op when Sentry is
	//    disabled).
	try {
		const Sentry = (await import('@sentry/node')).default;
		Sentry.setupExpressErrorHandler(app);
		const expressErrorHandler = (await import('../../../src/lib/expressErrorHandler.js')).default;
		app.use(expressErrorHandler);
	} catch (error) {
		console.warn(`[workers] Express error handler registration skipped: ${error.message}`);
	}

	// 5. Keep provider validation alive after a fast first response without
	//    blocking Workers startup.
	//    Handlers lazily await the same initialization via
	//    getOrInitialize.
	context.waitUntil(initializeNotificationServices(telegramBotClient)
		.then(() => {
			bootstrapReadiness.markReady('notificationServices');
		})
		.catch((error) => {
			console.warn(`[workers] Notification services initialization failed; handlers will retry lazily: ${error.message}`);
			bootstrapReadiness.fail(error);
		}));

	// 6. Hand the Express server to the Workers Node HTTP adapter.
	//    `httpServerHandler` must be created first: calling it registers
	//    the adapter that makes `http.createServer` (used by `listen`)
	//    work in the Workers runtime. `listen` only registers the server
	//    with the adapter; no sockets are bound.
	const handler = httpServerHandler({ port: 3000 });
	app.listen(3000);
	return handler;
}

// Initialization is deferred to the first fetch: module evaluation must
// happen inside a handler, because workerd rejects operations such as
// `crypto.randomUUID()` (used at load time by some services) in global
// scope. The check-and-assign below is synchronous, so concurrent first
// requests share a single initialization.
let workerReady = null;

export default {
	async fetch(request, bindings, context) {
		if (!workerReady) {
			workerReady = initializeWorker(context);
		}
		const handler = await workerReady;
		return handler.fetch(request, bindings, context);
	},
};
