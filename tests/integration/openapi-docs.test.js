const request = require('supertest');
const { startTestServer, closeTestServer } = require('../helpers/supertestLoopback');
const { saveEnv, restoreEnv } = global;

describe('public OpenAPI documentation', () => {
	let app;
	let server;
	let savedEnv;

	beforeAll(async () => {
		savedEnv = saveEnv();
		process.env.WEBHOOK_API_KEY = 'must-not-appear-in-docs';
		app = require('../../app');
		server = await startTestServer(app);
	});

	afterAll(async () => {
		await closeTestServer(server);
		restoreEnv(savedEnv);
	});

	it('serves the raw contract without API-key authentication', async () => {
		const response = await request(server).get('/openapi.json');

		expect(response.status).toBe(200);
		expect(response.headers['content-type']).toMatch(/application\/json/);
		expect(response.body.openapi).toMatch(/^3\./);
		expect(response.body.components.securitySchemes.ApiKeyHeader).toEqual(expect.objectContaining({
			type: 'apiKey',
			in: 'header',
			name: 'x-api-key',
			description: expect.stringContaining('X-Cabros-Key-Slot'),
		}));
		expect(response.body.components.securitySchemes.AdminApiKeyHeader).toEqual(expect.objectContaining({
			type: 'apiKey',
			in: 'header',
			name: 'x-api-key',
		}));
		expect(response.body.components.securitySchemes.BinanceTradingApiKeyHeader).toEqual(expect.objectContaining({
			type: 'apiKey',
			in: 'header',
			name: 'x-api-key',
		}));
		expect(response.body.components.securitySchemes.ApiKeyHeader.description).toContain(
			'Admin routes accept it only when ADMIN_API_KEY is unset',
		);
		expect(response.body.components.securitySchemes.ApiKeyQuery.description).toContain(
			'BINANCE_TRADING_API_KEY is unset and the admin-auth fallback also accepts the query',
		);
		const binanceOperations = Object.entries(response.body.paths)
			.filter(([path]) => path.startsWith('/api/trading/binance/'))
			.flatMap(([, pathItem]) => Object.values(pathItem).filter((operation) => operation.operationId));
		expect(binanceOperations.length).toBeGreaterThan(0);
		for (const operation of binanceOperations) {
			expect(operation.description).toContain(
				'when BINANCE_TRADING_API_KEY is configured, only the BinanceTradingApiKeyHeader is accepted',
			);
			expect(operation.description).toContain(
				'accepts Firebase bearer tokens when enabled',
			);
		}
		expect(response.text).not.toContain(process.env.WEBHOOK_API_KEY);
	});

	it('renders self-hosted Swagger UI without API-key authentication', async () => {
		const page = await request(server).get('/docs');
		const stylesheet = await request(server).get('/docs/swagger-ui.css');

		expect(page.status).toBe(200);
		expect(page.headers['content-type']).toMatch(/text\/html/);
		expect(page.text).toContain('Cabros Bot API');
		expect(page.text).toContain('/docs/swagger-ui-bundle.js');
		expect(page.text).not.toContain(process.env.WEBHOOK_API_KEY);
		expect(stylesheet.status).toBe(200);
		expect(stylesheet.headers['content-type']).toMatch(/text\/css/);
	});

	it('serves the API admin shell and external assets without an API key', async () => {
		const page = await request(server).get('/admin/');
		const script = await request(server).get('/admin/admin.js');

		expect(page.status).toBe(200);
		expect(page.headers['content-type']).toMatch(/text\/html/);
		expect(page.text).toContain('Cabros Bot Console');
		expect(page.text).toContain('./admin.js');
		expect(page.text).toContain('./i18n.js');
		expect(page.text).toContain('./admin-request.js');
		expect(page.text).toContain('./admin.css');
		expect(page.text).toContain('./vue.runtime.global.prod.js');
		expect(page.text).toContain('./admin-components.js');
		expect(page.text).not.toContain('https://www.gstatic.com/firebasejs/');
		expect(page.text).not.toMatch(/admin\.(?:js|css)\?v=/);
		expect(page.text).not.toContain(process.env.WEBHOOK_API_KEY);
		expect(script.status).toBe(200);
		expect(script.headers['content-type']).toMatch(/javascript/);
		expect(script.headers['cache-control']).toBe('no-cache');
	});

	it('serves static admin JS and CSS assets without API-key authentication', async () => {
		for (const asset of ['admin-request.js', 'vue.runtime.global.prod.js', 'admin-components.js', 'i18n.js']) {
			const assetRes = await request(server).get(`/admin/${asset}`);
			expect(assetRes.status).toBe(200);
			expect(assetRes.headers['content-type']).toMatch(/javascript/);
		}

		const cssRes = await request(server).get('/admin/admin.css');
		expect(cssRes.status).toBe(200);
		expect(cssRes.headers['content-type']).toMatch(/text\/css/);
	});

	it('allows only the pinned Firebase Auth browser origins in the admin CSP', async () => {
		const page = await request(server).get('/admin/');
		const policy = page.headers['content-security-policy'];

		expect(policy).toContain('script-src \'self\' https://www.gstatic.com');
		expect(policy).toContain('https://identitytoolkit.googleapis.com');
		expect(policy).toContain('https://securetoken.googleapis.com');
		expect(policy).toContain('https://*.web.app');
		expect(policy).toContain('https://*.firebaseapp.com');
		expect(policy).toContain('https://openclaw.tail5e4271.ts.net');
		expect(policy).not.toContain('script-src \'self\' https:;');
		expect(policy).not.toContain('\'unsafe-eval\'');
	});

	it('keeps the admin client contract-driven without exposing the configured API key', async () => {
		const client = await request(server).get('/admin/admin.js');

		expect(client.status).toBe(200);
		expect(client.text).toContain('fetchWithTimeout(`${prefix}/openapi.json`');
		expect(client.text).toContain('CONTRACT_TIMEOUT_MS');
		expect(client.text).not.toContain(process.env.WEBHOOK_API_KEY);
	});

	it('serves the public RUNBOOK.md without API-key authentication', async () => {
		const response = await request(server).get('/RUNBOOK.md');

		expect(response.status).toBe(200);
		expect(response.headers['content-type']).toMatch(/text\/markdown/);
		expect(response.text).toContain('# Cabros Bot Operator Runbook');
		expect(response.text).not.toContain(process.env.WEBHOOK_API_KEY);
	});

	describe('hosting asset sync', () => {
		const fs = require('fs');
		const path = require('path');

		// Compares the source asset with its generated copy in memory. It must
		// NOT call buildHosting(): the copier writes into the worktree, and the
		// clean-worktree invariant forbids a test from mutating tracked files.
		const ASSETS = ['admin.js', 'admin.css', 'admin-request.js', 'admin-components.js', 'index.html'];

		it.each(ASSETS)('public/admin/%s matches its src/admin source byte for byte', (file) => {
			const source = fs.readFileSync(path.join(__dirname, '../../src/admin', file));
			const built = fs.readFileSync(path.join(__dirname, '../../public/admin', file));

			expect(built.equals(source)).toBe(true);
		});

		it('serves the same bytes that the source asset declares', async () => {
			const served = await request(server).get('/admin/admin.js');
			const source = fs.readFileSync(path.join(__dirname, '../../src/admin/admin.js'), 'utf8');

			expect(served.status).toBe(200);
			expect(served.text).toBe(source);
		});
	});

	describe('rate limit exemption', () => {
		const rateLimiter = require('../../src/lib/rateLimiter');

		beforeEach(() => {
			rateLimiter.enableTestMode();
			rateLimiter.reset();
			process.env.RATE_LIMIT_MAX = '2';
		});

		afterEach(() => {
			rateLimiter.disableTestMode();
			rateLimiter.reset();
		});

		it('serves docs and admin routes even when the global rate limit is exhausted', async () => {
			// Exhaust rate limit on a non-exempt path that reaches the rate limiter
			await request(server).get('/api/unregistered-path-for-rate-limit');
			await request(server).get('/api/unregistered-path-for-rate-limit');
			const blocked = await request(server).get('/api/unregistered-path-for-rate-limit');
			expect(blocked.status).toBe(429);

			// Public OpenAPI and Swagger UI routes remain accessible
			const openApiResponse = await request(server).get('/openapi.json');
			expect(openApiResponse.status).toBe(200);

			const docsResponse = await request(server).get('/docs');
			expect(docsResponse.status).toBe(200);

			const docsCssResponse = await request(server).get('/docs/swagger-ui.css');
			expect(docsCssResponse.status).toBe(200);

			// Admin console HTML, auth config, and static JS/CSS remain accessible
			const adminResponse = await request(server).get('/admin/');
			expect(adminResponse.status).toBe(200);

			const adminConfigResponse = await request(server).get('/admin/auth-config');
			expect(adminConfigResponse.status).toBe(200);

			const adminJsResponse = await request(server).get('/admin/admin.js');
			expect(adminJsResponse.status).toBe(200);

			const adminCssResponse = await request(server).get('/admin/admin.css');
			expect(adminCssResponse.status).toBe(200);
		});

		it('does not consume the global rate limiter budget when accessing docs or admin routes', async () => {
			// Make multiple requests to public docs and admin routes
			for (let i = 0; i < 5; i++) {
				const openApi = await request(server).get('/openapi.json');
				expect(openApi.status).toBe(200);

				const docs = await request(server).get('/docs');
				expect(docs.status).toBe(200);

				const admin = await request(server).get('/admin/');
				expect(admin.status).toBe(200);
			}

			// The rate limit budget for non-exempt paths is still fresh (limit is 2)
			const res1 = await request(server).get('/api/fresh-budget-check');
			expect(res1.status).toBe(404); // reached route handler past rateLimiter

			const res2 = await request(server).get('/api/fresh-budget-check');
			expect(res2.status).toBe(404);

			// Third non-exempt request hits the limit
			const res3 = await request(server).get('/api/fresh-budget-check');
			expect(res3.status).toBe(429);
		});
	});
});
