/**
 * Cloudflare Workers deployment target (issue #1449).
 *
 * The Workers entry point is opt-in and HTTP-only: it must never start the
 * process-owned work that the Node entry point owns (Telegram polling,
 * schedulers, BullMQ consumers, the signal-outcome evaluator, MCP warmup),
 * and routes that depend on that work or on Firestore must be explicitly
 * gated on the Workers target instead of silently degrading.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '../..');

function readRepoFile(relativePath) {
	return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

describe('workers deployment target gate', () => {
	const originalTarget = process.env.CABROS_DEPLOYMENT_TARGET;

	beforeEach(() => {
		jest.resetModules();
	});

	afterEach(() => {
		if (originalTarget === undefined) {
			delete process.env.CABROS_DEPLOYMENT_TARGET;
		} else {
			process.env.CABROS_DEPLOYMENT_TARGET = originalTarget;
		}
		jest.resetModules();
	});

	function loadGateModule() {

		return require('../../src/lib/workersTarget');
	}

	function mockRes() {
		return {
			headers: {},
			statusCode: null,
			body: null,
			setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
			status(code) { this.statusCode = code; return this; },
			json(payload) { this.body = payload; return this; },
		};
	}

	it('detects the Workers target only from the explicit deployment target', () => {
		const gate = loadGateModule();

		delete process.env.CABROS_DEPLOYMENT_TARGET;
		expect(gate.isWorkersDeploymentTarget()).toBe(false);

		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		expect(gate.isWorkersDeploymentTarget()).toBe(true);

		process.env.CABROS_DEPLOYMENT_TARGET = 'node';
		expect(gate.isWorkersDeploymentTarget()).toBe(false);
	});

	it('gates process-owned and Firestore-backed routes on the Workers target', () => {
		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		const gate = loadGateModule();

		const gatedPaths = [
			'/api/jobs',
			'/api/jobs/tradingview-analysis',
			'/api/trading/binance/orders',
			'/api/trading/binance/pause',
			'/api/alerts',
			'/api/alerts/summary',
			'/api/alerts/abc123/replay',
			'/api/outcomes',
			'/api/outcomes/summary',
			'/api/symbol-analyses',
			'/api/scanner-presets',
			'/api/alert-subscribers',
			'/api/preferences/telegram/123',
			'/api/admin/events',
			'/api/news-monitor/analyses',
			'/api/news-monitor/summary',
			'/api/news-monitor/pause',
			'/api/news-monitor/status',
			'/api/chat-subscriptions',
			'/api/chat-subscriptions/status',
			'/api/delivery-incidents',
			'/api/enrollments',
			'/api/portfolio/snapshot',
			'/api/research/backtest',
			'/api/research/strategies',
			'/api/release-notes',
			'/api/ops/snooze',
			'/api/pretrade-check',
		];

		for (const gatedPath of gatedPaths) {
			const req = { path: gatedPath, headers: {}, requestId: 'req-workers-gate' };
			const res = mockRes();
			const next = jest.fn();
			gate.workersRouteGate(req, res, next);
			expect({ gatedPath, nextCalled: next.mock.calls.length, status: res.statusCode, code: res.body && res.body.code })
				.toEqual({ gatedPath, nextCalled: 0, status: 503, code: 'WORKERS_TARGET_UNAVAILABLE' });
			expect(res.body.success).toBe(false);
			expect(res.body.retryable).toBe(false);
		}
	});

	it('passes request-scoped routes through on the Workers target', () => {
		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		const gate = loadGateModule();

		const supportedPaths = [
			'/api/status',
			'/api/capabilities',
			'/api/webhook/alert',
			'/api/webhook/message',
			'/api/webhook/expanded-analysis-alert',
			'/api/webhook/market-scanner-alert',
			'/api/webhook/volume-confirmation',
			'/api/webhook/symbol-analysis',
			'/api/news-monitor',
			'/api/symbols/resolve',
			'/api/symbols/aliases',
			'/api/admin/test-alert',
			'/api/selftest',
			'/api/banner',
			'/api/demo/alert',
			'/api/demo/outcomes',
			'/api/demo/scanner',
			'/api/metrics',
			'/api/operations/estimate',
			'/api/premarket',
			'/api/webhook/canary-alert',
		];

		for (const supportedPath of supportedPaths) {
			const req = { path: supportedPath, headers: {}, requestId: 'req-workers-supported' };
			const res = mockRes();
			const next = jest.fn();
			gate.workersRouteGate(req, res, next);
			expect({ supportedPath, nextCalled: next.mock.calls.length }).toEqual({ supportedPath, nextCalled: 1 });
		}
	});

	it('gates mixed-case paths because Express routing is case-insensitive', async () => {
		const request = require('supertest');
		const express = require('express');
		const gate = loadGateModule();

		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		const app = express();
		const router = express.Router();
		router.get('/jobs', (req, res) => res.status(200).json({ ok: true }));
		router.get('/status', (req, res) => res.status(200).json({ ok: true }));
		app.use('/api', gate.workersRouteGate, router);

		const gated = await request(app).get('/api/JOBS');
		expect(gated.status).toBe(503);
		expect(gated.body.code).toBe('WORKERS_TARGET_UNAVAILABLE');

		const gatedTrading = await request(app).get('/Api/TrAdInG/binance/orders');
		// No trading route is mounted in this probe app; the gate must
		// still answer 503 rather than falling through to a 404.
		expect(gatedTrading.status).toBe(503);

		const supported = await request(app).get('/API/STATUS');
		expect(supported.status).toBe(200);
	});

	it('never gates on the Node/Render target', () => {
		delete process.env.CABROS_DEPLOYMENT_TARGET;
		const gate = loadGateModule();

		const req = { path: '/api/jobs', headers: {}, requestId: 'req-node-target' };
		const res = mockRes();
		const next = jest.fn();
		gate.workersRouteGate(req, res, next);
		expect(next).toHaveBeenCalledTimes(1);
		expect(res.statusCode).toBeNull();
	});

	it('documents an owner for every process-owned capability', () => {
		const gate = loadGateModule();
		const owners = gate.PROCESS_OWNED_WORK.map((item) => item.capability);

		expect(owners).toEqual(expect.arrayContaining([
			'telegram-long-polling',
			'whatsapp-inbound-command-bridge',
			'news-monitor-scheduler',
			'scanner-preset-scheduler',
			'alert-scheduler',
			'notification-redrive',
			'bullmq-job-consumers',
			'signal-outcome-evaluator',
			'tradingview-mcp-warmup',
			'user-price-alert-worker',
			'job-backlog-monitor',
			'chat-subscription-scheduler',
		]));

		for (const item of gate.PROCESS_OWNED_WORK) {
			expect(item.owner).toEqual(expect.stringContaining('Render'));
		}
	});

	it('stamps the deployment target header only on the Workers target', () => {
		const gate = loadGateModule();

		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		const workersRes = mockRes();
		gate.deploymentTargetHeader({ headers: {} }, workersRes, jest.fn());
		expect(workersRes.headers['x-cabros-deployment-target']).toBe('cloudflare-workers');

		delete process.env.CABROS_DEPLOYMENT_TARGET;
		const nodeRes = mockRes();
		gate.deploymentTargetHeader({ headers: {} }, nodeRes, jest.fn());
		expect(nodeRes.headers['x-cabros-deployment-target']).toBeUndefined();
	});
});

describe('workers entry point and configuration contract', () => {
	it('ships a Worker entry point that reuses the Express app without the Node process entry', () => {
		const entry = readRepoFile('workers/api/src/index.mjs');

		expect(entry).toContain('from \'cloudflare:node\'');
		expect(entry).toContain('httpServerHandler');
		expect(entry).toContain('workersRouteGate');
		expect(entry).not.toMatch(/require\(['"]\.\.\/\.\.\/\.\.\/index\.js['"]\)|from\s+['"][^'"]*\/index\.js['"]/);
		expect(entry).not.toMatch(/worker\.js|signalOutcomeWorker/i);
	});

	it('never starts process-owned work from the Worker entry point', () => {
		const entry = readRepoFile('workers/api/src/index.mjs');

		// No Telegraf launch/polling, scheduler/worker starts, or timers that
		// would run once per isolate.
		expect(entry).not.toMatch(/\.launch\(/);
		expect(entry).not.toMatch(/startWorker\(/);
		expect(entry).not.toMatch(/startWarmupScheduler\(/);
		expect(entry).not.toMatch(/whatsAppCommandBridgeService\.start\(/);
		expect(entry).not.toMatch(/setInterval\(/);
	});

	it('ships wrangler config with nodejs_compat and no secret values', () => {
		const wrangler = readRepoFile('workers/api/wrangler.toml');

		expect(wrangler).toContain('nodejs_compat');
		expect(wrangler).toContain('dist/index.mjs');
		expect(wrangler).toContain('node build.mjs');
		expect(wrangler).toContain('cabros-bot-api');

		// The custom bundle step stubs only the native Sentry profiler,
		// which ships .node addons that cannot load in Workers.
		const buildScript = readRepoFile('workers/api/build.mjs');
		expect(buildScript).toContain('@sentry/profiling-node');

		// AJV validators are precompiled at build time because workerd
		// forbids runtime code generation (`new Function`).
		expect(buildScript).toContain('ajv/dist/standalone');
		expect(buildScript).toContain('ajv/dist/2020');

		// Secrets are provisioned with `wrangler secret put`, never committed:
		// no assignment may carry a credential-shaped value.
		expect(wrangler).not.toMatch(/(BOT_TOKEN|WEBHOOK_API_KEY|SENTRY_DSN|FIREBASE_SERVICE_ACCOUNT_JSON|BINANCE_API)\s*=/);
		expect(wrangler).not.toMatch(/[0-9]{8,}:[A-Za-z0-9_-]{30,}/);
	});

	it('documents the feature matrix, owners, smoke checks, and rollback', () => {
		const doc = readRepoFile('docs/cloudflare-workers.md');

		for (const required of [
			'Telegram',
			'BullMQ',
			'signal-outcome',
			'MCP warmup',
			'wrangler secret put',
			'wrangler dev',
			'rollback',
			'/healthcheck',
			'/ready',
			'/api/status',
			'WORKERS_TARGET_UNAVAILABLE',
		]) {
			expect(doc).toContain(required);
		}
	});
});

describe('production auth semantics on the Workers target', () => {
	const originalTarget = process.env.CABROS_DEPLOYMENT_TARGET;
	const originalWebhookKey = process.env.WEBHOOK_API_KEY;
	const originalNodeEnv = process.env.NODE_ENV;

	afterEach(() => {
		if (originalTarget === undefined) delete process.env.CABROS_DEPLOYMENT_TARGET;
		else process.env.CABROS_DEPLOYMENT_TARGET = originalTarget;
		if (originalWebhookKey === undefined) delete process.env.WEBHOOK_API_KEY;
		else process.env.WEBHOOK_API_KEY = originalWebhookKey;
		if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = originalNodeEnv;
		jest.resetModules();
	});

	it('treats the Workers target as production-like', () => {
		const { isProductionLikeEnvironment } = require('../../src/lib/deploymentEnvironment');
		expect(isProductionLikeEnvironment({})).toBe(false);
		expect(isProductionLikeEnvironment({ CABROS_DEPLOYMENT_TARGET: 'cloudflare-workers' })).toBe(true);
		expect(isProductionLikeEnvironment({ CABROS_DEPLOYMENT_TARGET: 'node' })).toBe(false);
	});

	it('fails closed with 503 when WEBHOOK_API_KEY is absent on the Workers target', async () => {
		const request = require('supertest');
		const express = require('express');

		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		delete process.env.WEBHOOK_API_KEY;
		// validateApiKey only fails closed outside dev/test; a deployed
		// Worker does not set NODE_ENV=test, so exercise that semantics.
		process.env.NODE_ENV = 'production';
		jest.resetModules();
		const { validateApiKey } = require('../../src/lib/auth');

		const app = express();
		app.post('/webhook/alert', validateApiKey, (req, res) => res.json({ ok: true }));

		const res = await request(app).post('/webhook/alert').send({ text: 'x' });
		expect(res.status).toBe(503);
		expect(res.body.code).toBe('WEBHOOK_API_KEY_UNSET');
	});
});

describe('openapi docs router on the Workers target', () => {
	const originalTarget = process.env.CABROS_DEPLOYMENT_TARGET;

	afterEach(() => {
		if (originalTarget === undefined) {
			delete process.env.CABROS_DEPLOYMENT_TARGET;
		} else {
			process.env.CABROS_DEPLOYMENT_TARGET = originalTarget;
		}
		jest.resetModules();
	});

	it('serves /openapi.json but gates filesystem-backed docs assets', async () => {
		const request = require('supertest');
		const express = require('express');

		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		jest.resetModules();
		const { getOpenApiDocsRouter } = require('../../src/openapi/docs');

		const app = express();
		app.use(getOpenApiDocsRouter());

		const openapiRes = await request(app).get('/openapi.json');
		expect(openapiRes.status).toBe(200);

		const openapiMixedCaseRes = await request(app).get('/OPENAPI.JSON');
		expect(openapiMixedCaseRes.status).toBe(200);

		const docsRes = await request(app).get('/docs');
		expect(docsRes.status).toBe(503);
		expect(docsRes.body.code).toBe('WORKERS_TARGET_UNAVAILABLE');

		delete process.env.CABROS_DEPLOYMENT_TARGET;
		const nodeDocsRes = await request(app).get('/docs');
		expect(nodeDocsRes.status).toBe(200);
	});

	it('does not intercept non-docs routes when composed with the /api router', async () => {
		const request = require('supertest');
		const express = require('express');

		process.env.CABROS_DEPLOYMENT_TARGET = 'cloudflare-workers';
		jest.resetModules();
		const { getOpenApiDocsRouter } = require('../../src/openapi/docs');

		// Mirror app.js composition: docs router at the root, API after it.
		const app = express();
		app.use(getOpenApiDocsRouter());
		app.get('/api/status', (req, res) => res.json({ ok: true }));
		app.get('/api/jobs', (req, res) => res.json({ ok: true }));

		const statusRes = await request(app).get('/api/status');
		expect(statusRes.status).toBe(200);

		const jobsRes = await request(app).get('/api/JOBS');
		expect(jobsRes.status).toBe(200);
	});
});
