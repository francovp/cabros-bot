'use strict';

// Issue #1605 — HTTP surface for the isolated USDⓈ-M sandbox adapter.
// The signed client is mocked at the `binance` module boundary (USDMClient);
// no network call is made and the Spot MainClient is never constructed here.

jest.mock('binance', () => ({
	MainClient: jest.fn(),
	USDMClient: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { USDMClient } = require('binance');
const { getRoutes } = require('../../src/routes');

const ENV_KEYS = [
	'ENABLE_BINANCE_FUTURES_SANDBOX',
	'BINANCE_FUTURES_SANDBOX_API_KEY',
	'BINANCE_FUTURES_SANDBOX_API_SECRET',
	'BINANCE_FUTURES_SANDBOX_SYMBOL',
	'BINANCE_FUTURES_SANDBOX_MAX_NOTIONAL',
	'BINANCE_FUTURES_SANDBOX_TIMEOUT_MS',
	'BINANCE_FUTURES_SANDBOX_BASE_URL',
	'BINANCE_API_KEY',
	'BINANCE_API_SECRET',
	'WEBHOOK_API_KEY',
	'ADMIN_API_KEY',
];

function createFakeUsdmClient() {
	return {
		getExchangeInfo: jest.fn(async () => ({
			symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', filters: [
				{ filterType: 'PRICE_FILTER', minPrice: '0.1', maxPrice: '1000000', tickSize: '0.1' },
				{ filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '100', stepSize: '0.001' },
			] }],
		})),
		getCurrentPositionMode: jest.fn(async () => ({ dualSidePosition: false })),
		getPositions: jest.fn(async () => [{
			symbol: 'BTCUSDT', positionAmt: '0', marginType: 'ISOLATED', leverage: '1',
			entryPrice: '0', markPrice: '50000', liquidationPrice: '0', unrealizedProfit: '0', positionSide: 'BOTH',
		}]),
		getAllOpenOrders: jest.fn(async () => []),
		getIncomeHistory: jest.fn(async () => []),
		getFundingRates: jest.fn(async () => []),
		submitNewOrder: jest.fn(async () => { throw new Error('must not submit in dry-run tests'); }),
	};
}

function buildApp() {
	const app = express();
	app.use(express.json());
	app.use('/api', getRoutes(null));
	return app;
}

describe('futures sandbox endpoints (issue #1605)', () => {
	let app;
	let fakeClient;
	let savedEnv;

	beforeEach(() => {
		savedEnv = { ...process.env };
		for (const key of ENV_KEYS) delete process.env[key];
		process.env.WEBHOOK_API_KEY = 'test-key';
		fakeClient = createFakeUsdmClient();
		USDMClient.mockImplementation(() => fakeClient);
		app = buildApp();
	});

	afterEach(() => {
		for (const key of ENV_KEYS) delete process.env[key];
		Object.assign(process.env, savedEnv);
		jest.clearAllMocks();
	});

	function enableSandbox() {
		process.env.ENABLE_BINANCE_FUTURES_SANDBOX = 'true';
		process.env.BINANCE_FUTURES_SANDBOX_API_KEY = 'sandbox-key';
		process.env.BINANCE_FUTURES_SANDBOX_API_SECRET = 'sandbox-secret';
		process.env.BINANCE_FUTURES_SANDBOX_SYMBOL = 'BTCUSDT';
		process.env.BINANCE_FUTURES_SANDBOX_MAX_NOTIONAL = '1000';
	}

	it('reports disabled status without creating a futures client', async () => {
		const res = await request(app).get('/api/trading/futures-sandbox/status').set('x-api-key', 'test-key');
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ enabled: false, status: 'disabled', sandbox: true, host: 'testnet.binancefuture.com', automationEnabled: false });
		expect(USDMClient).not.toHaveBeenCalled();
	});

	it('requires authentication for the status endpoint', async () => {
		const res = await request(app).get('/api/trading/futures-sandbox/status');
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(res.body.success).toBe(false);
	});

	it('blocks position and order routes with 403 while the adapter is disabled', async () => {
		const position = await request(app).get('/api/trading/futures-sandbox/position').set('x-api-key', 'test-key');
		expect(position.status).toBe(403);
		expect(position.body.code).toBe('FUTURES_SANDBOX_DISABLED');

		const open = await request(app)
			.post('/api/trading/futures-sandbox/shorts')
			.set('x-api-key', 'test-key')
			.send({ quantity: '0.01', stopPrice: '51000', dryRun: false });
		expect(open.status).toBe(403);
		expect(open.body.code).toBe('FUTURES_SANDBOX_DISABLED');
		expect(fakeClient.submitNewOrder).not.toHaveBeenCalled();
	});

	it('validates a dry-run short without submitting or reserving when enabled', async () => {
		enableSandbox();
		const res = await request(app)
			.post('/api/trading/futures-sandbox/shorts')
			.set('x-api-key', 'test-key')
			.set('Idempotency-Key', 'dry-run-1')
			.send({ quantity: '0.01', stopPrice: '51000', dryRun: true });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ success: true, dryRun: true, sandbox: true, action: 'open_short' });
		expect(res.body.protectionPlan).toMatchObject({ side: 'BUY', type: 'STOP_MARKET', reduceOnly: true });
		expect(res.body.protection.status).toBe('not_applicable_dry_run');
		expect(fakeClient.submitNewOrder).not.toHaveBeenCalled();
	});

	it('fails closed for a live submission when durable reservation storage is unavailable', async () => {
		enableSandbox();
		const res = await request(app)
			.post('/api/trading/futures-sandbox/shorts')
			.set('x-api-key', 'test-key')
			.set('Idempotency-Key', 'live-1')
			.send({ quantity: '0.01', stopPrice: '51000', dryRun: false });
		expect(res.status).toBe(503);
		expect(res.body.code).toBe('FUTURES_RESERVATION_UNAVAILABLE');
		expect(fakeClient.submitNewOrder).not.toHaveBeenCalled();
	});

	it('accepts terminal_closed as an operator-confirmed entry-claim release and rejects unknown resolutions', async () => {
		enableSandbox();
		const invalid = await request(app)
			.post(`/api/trading/futures-sandbox/reconciliation/${'a'.repeat(64)}`)
			.set('x-api-key', 'test-key')
			.set('Idempotency-Key', 'release-1')
			.send({ resolvedAs: 'bogus' });
		expect(invalid.status).toBe(400);
		expect(invalid.body.code).toBe('INVALID_REQUEST');
		// No durable reservation storage in this harness: the release fails
		// closed with 503 before any claim could be cleared, never 200.
		const release = await request(app)
			.post(`/api/trading/futures-sandbox/reconciliation/${'a'.repeat(64)}`)
			.set('x-api-key', 'test-key')
			.set('Idempotency-Key', 'release-2')
			.send({ resolvedAs: 'terminal_closed', notes: 'flattened manually' });
		expect(release.status).toBe(503);
		expect(release.body.code).toBe('FUTURES_RESERVATION_UNAVAILABLE');
	});

	it('never exposes sandbox credentials in status or dry-run responses', async () => {
		enableSandbox();
		const status = await request(app).get('/api/trading/futures-sandbox/status').set('x-api-key', 'test-key');
		const dry = await request(app)
			.post('/api/trading/futures-sandbox/shorts')
			.set('x-api-key', 'test-key')
			.send({ quantity: '0.01', stopPrice: '51000', dryRun: true });
		for (const body of [JSON.stringify(status.body), JSON.stringify(dry.body)]) {
			expect(body).not.toContain('sandbox-secret');
			expect(body).not.toContain('sandbox-key');
		}
	});
});
