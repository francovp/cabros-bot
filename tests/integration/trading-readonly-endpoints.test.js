'use strict';

jest.mock('binance', () => ({
	MainClient: jest.fn(),
}));

jest.mock('firebase-admin');

jest.mock('../../src/services/trading/TradingControlService', () => {
	const actual = jest.requireActual('../../src/services/trading/TradingControlService');
	const openState = () => new actual.TradingControlState({
		paused: false,
		pausedBy: null,
		pausedAt: null,
		pausedReason: null,
		resumedBy: null,
		resumedAt: null,
		lastChangedAt: null,
		lastChangedBy: null,
		lastAction: null,
		unavailable: false,
		unavailableReason: null,
		inactive: false,
		storage: 'memory',
	});
	const tradingControlService = {
		async getPauseState() { return openState(); },
		getStatus() {
			return {
				enabled: true,
				storage: 'memory',
				paused: false,
				unavailable: false,
				blocked: false,
				firestoreReady: false,
			};
		},
		readAction: () => '',
		readReason: () => null,
		normalizeActor: (a) => a,
		normalizeReason: (r) => r,
	};
	return {
		...actual,
		tradingControlService,
		createTradingControlService: () => tradingControlService,
	};
});

const express = require('express');
const request = require('supertest');
const { generateKeyPairSync } = require('crypto');
const { MainClient } = require('binance');
const { getRoutes } = require('../../src/routes');
const { binanceOrderAuditService } = require('../../src/services/trading/BinanceOrderAuditService');
const { tradeLedgerService } = require('../../src/services/trading/TradeLedgerService');
const { bracketOrderStorageService } = require('../../src/services/trading/BinanceOrderService');
const { BinanceBracketStorageError } = require('../../src/services/trading/BinanceBracketOrderStorageService');
const gate = require('../../src/services/trading/AutoTradeExecutionGate');

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
	type: 'pkcs1',
	format: 'pem',
});

function saveEnv() {
	return { ...process.env };
}

function restoreEnv(saved) {
	for (const key of Object.keys(process.env)) {
		if (!(key in saved)) delete process.env[key];
	}
	Object.assign(process.env, saved);
}

function configureTrading(overrides = {}) {
	Object.assign(process.env, {
		WEBHOOK_API_KEY: 'test-key',
		ENABLE_BINANCE_TRADING: 'true',
		BINANCE_API_KEY: 'fake-binance-key',
		BINANCE_API_SECRET: 'fake-binance-secret',
		BINANCE_TRADING_ENV: 'testnet',
		BINANCE_TRADING_ALLOWED_SYMBOLS: 'BTCUSDT,ETHUSDT',
		BINANCE_TRADING_MAX_NOTIONAL: '1000',
		...overrides,
	});
}

function configureFirebaseViewerAuth(roles = ['admin.viewer']) {
	const admin = require('firebase-admin');
	admin.__resetApps();
	admin.auth = jest.fn(() => ({
		verifyIdToken: jest.fn().mockResolvedValue({
			uid: 'viewer-uid-1',
			email: 'operator@example.com',
			roles,
		}),
	}));
	process.env.ENABLE_FIREBASE_ADMIN_AUTH = 'true';
	process.env.FIREBASE_PROJECT_ID = 'test-project';
	process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
		type: 'service_account',
		project_id: 'test-project',
		private_key_id: 'key-1',
		private_key: privateKey,
		client_email: 'firebase-adminsdk@test-project.iam.gserviceaccount.com',
		client_id: '123456',
		auth_uri: 'https://accounts.google.com/o/oauth2/auth',
		token_uri: 'https://oauth2.googleapis.com/token',
	});
}

function createApp() {
	const app = express();
	app.use(express.json());
	app.use('/api', getRoutes(() => null));
	return app;
}

describe('Read-only trading endpoints (issue #1682)', () => {
	let savedEnv;
	let app;
	let client;

	beforeEach(() => {
		savedEnv = saveEnv();
		delete process.env.ADMIN_API_KEY;
		delete process.env.BINANCE_TRADING_API_KEY;
		delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;
		configureTrading();
		gate.resetExecutionGateForTesting();
		client = {
			getOpenOrders: jest.fn().mockResolvedValue([]),
			getExchangeInfo: jest.fn(),
			submitNewOrder: jest.fn(),
			cancelOrder: jest.fn(),
			getOCO: jest.fn(),
		};
		MainClient.mockClear();
		MainClient.mockImplementation(() => client);
		app = createApp();
	});

	afterEach(() => {
		jest.restoreAllMocks();
		restoreEnv(savedEnv);
	});

	describe('GET /api/trading/binance/orders/open', () => {
		it('does not dispatch queued symbols after the request deadline', async () => {
			process.env.BINANCE_TRADING_ALLOWED_SYMBOLS = 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,ADAUSDT,XRPUSDT,DOGEUSDT';
			const controller = new AbortController();
			const pending = [];
			client.getOpenOrders.mockImplementation(() => pending.length < 5
				? new Promise((resolve) => pending.push(resolve)) : Promise.resolve([]));
			const deadlineApp = express();
			deadlineApp.use((req, res, next) => {
				req.requestDeadlineSignal = controller.signal;
				next();
			});
			deadlineApp.use('/api', getRoutes(() => null));
			const response = request(deadlineApp).get('/api/trading/binance/orders/open').set('x-api-key', 'test-key').then((res) => res);
			while (pending.length < 5) await new Promise((resolve) => setTimeout(resolve, 5));
			controller.abort();
			pending.forEach((resolve) => resolve([]));
			await response;
			expect(client.getOpenOrders).toHaveBeenCalledTimes(5);
		});
		it('rejects unauthenticated requests and allows admin.viewer + API key', async () => {
			const unauthRes = await request(app).get('/api/trading/binance/orders/open');
			expect(unauthRes.status).toBe(401);

			client.getOpenOrders.mockResolvedValue([]);
			const apiKeyRes = await request(app)
				.get('/api/trading/binance/orders/open')
				.set('x-api-key', 'test-key');
			expect(apiKeyRes.status).toBe(200);
			expect(apiKeyRes.body.success).toBe(true);

			configureFirebaseViewerAuth();
			const viewerRes = await request(app)
				.get('/api/trading/binance/orders/open')
				.set('Authorization', 'Bearer valid-viewer-token');
			expect(viewerRes.status).toBe(200);
			expect(viewerRes.body.success).toBe(true);
		});

		it('returns sanitized open orders for a single explicit symbol with zero audit/ledger writes', async () => {
			const auditSpy = jest.spyOn(binanceOrderAuditService, 'recordMutation');
			const ledgerSpy = jest.spyOn(tradeLedgerService, 'recordOrderFills');
			client.getOpenOrders.mockResolvedValue([
				{
					symbol: 'BTCUSDT',
					orderId: 101,
					orderListId: 77,
					clientOrderId: 'cb_open_1',
					price: '61000.00',
					origQty: '0.01000000',
					executedQty: '0.00000000',
					status: 'NEW',
					timeInForce: 'GTC',
					type: 'LIMIT',
					side: 'BUY',
					isWorking: true,
					rawProviderSecret: 'must-be-stripped',
				},
			]);

			const res = await request(app)
				.get('/api/trading/binance/orders/open?symbol=btcusdt')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.body).toEqual({
				success: true,
				environment: 'testnet',
				orders: [
					expect.objectContaining({
						symbol: 'BTCUSDT',
						orderId: 101,
						orderListId: 77,
						clientOrderId: 'cb_open_1',
						price: '61000.00',
						origQty: '0.01000000',
						status: 'NEW',
						type: 'LIMIT',
						side: 'BUY',
						isWorking: true,
					}),
				],
				count: 1,
				symbolsQueried: ['BTCUSDT'],
				errors: [],
			});
			expect(res.body.orders[0]).not.toHaveProperty('rawProviderSecret');
			expect(client.getOpenOrders).toHaveBeenCalledTimes(1);
			expect(client.getOpenOrders).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
			expect(auditSpy).not.toHaveBeenCalled();
			expect(ledgerSpy).not.toHaveBeenCalled();
			expect(client.submitNewOrder).not.toHaveBeenCalled();
			expect(client.cancelOrder).not.toHaveBeenCalled();
		});

		it('fans out across allowed symbols with bounded concurrency and collects partial failures fail-open', async () => {
			process.env.BINANCE_TRADING_ALLOWED_SYMBOLS = 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,ADAUSDT,XRPUSDT,DOGEUSDT';
			let inFlight = 0;
			let maxInFlight = 0;
			client.getOpenOrders.mockImplementation(async ({ symbol }) => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 10));
				inFlight -= 1;
				if (symbol === 'ETHUSDT') {
					const err = new Error('timeout reading fake-binance-secret from ETHUSDT');
					err.statusCode = 504;
					throw err;
				}
				if (symbol === 'BTCUSDT') {
					return [{ symbol: 'BTCUSDT', orderId: 202, status: 'NEW', type: 'LIMIT', side: 'BUY', price: '60000', origQty: '0.01' }];
				}
				return [];
			});

			const res = await request(app)
				.get('/api/trading/binance/orders/open')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(maxInFlight).toBeLessThanOrEqual(5);
			expect(res.body.success).toBe(true);
			expect(res.body.symbolsQueried).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'ADAUSDT', 'XRPUSDT', 'DOGEUSDT']);
			expect(res.body.count).toBe(1);
			expect(res.body.orders[0].orderId).toBe(202);
			expect(res.body.errors).toEqual([
				{
					symbol: 'ETHUSDT',
					code: 'BINANCE_QUERY_FAILED',
					error: expect.any(String),
				},
			]);
			expect(JSON.stringify(res.body)).not.toContain('fake-binance-secret');
			expect(JSON.stringify(res.body)).not.toContain('fake-binance-key');
		});

		it('propagates single-symbol errors as 502 BINANCE_QUERY_FAILED, timeout as 502, and definitive rejection as 400', async () => {
			client.getOpenOrders.mockRejectedValueOnce(new Error('network error'));
			const transientRes = await request(app)
				.get('/api/trading/binance/orders/open?symbol=BTCUSDT')
				.set('x-api-key', 'test-key')
				.expect(502);
			expect(transientRes.body.code).toBe('BINANCE_QUERY_FAILED');

			process.env.BINANCE_TRADING_TIMEOUT_MS = '5';
			client.getOpenOrders.mockImplementationOnce(() => new Promise(() => {}));
			const timeoutRes = await request(app)
				.get('/api/trading/binance/orders/open?symbol=BTCUSDT')
				.set('x-api-key', 'test-key')
				.expect(502);
			expect(timeoutRes.body.code).toBe('BINANCE_QUERY_FAILED');

			const rejectedErr = new Error('Invalid symbol');
			rejectedErr.code = -1121;
			rejectedErr.statusCode = 400;
			client.getOpenOrders.mockRejectedValueOnce(rejectedErr);
			const rejectedRes = await request(app)
				.get('/api/trading/binance/orders/open?symbol=BTCUSDT')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(rejectedRes.body.code).toBe('BINANCE_REQUEST_REJECTED');
		});

		it('skips malformed non-object elements in open orders responses', async () => {
			client.getOpenOrders.mockResolvedValue([
				null,
				'bad-entry',
				['array-entry'],
				{ symbol: 'BTCUSDT', orderId: 303, status: 'NEW', type: 'LIMIT', side: 'BUY', fills: [null, 'bad', { price: '60000', qty: '0.01' }] },
			]);

			const res = await request(app)
				.get('/api/trading/binance/orders/open?symbol=BTCUSDT')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.body.count).toBe(1);
			expect(res.body.orders[0]).toMatchObject({
				symbol: 'BTCUSDT',
				orderId: 303,
				fills: [{ price: '60000', qty: '0.01' }],
			});
		});

		it('validates symbol format/allowlist (400), rejects Firebase token without admin.viewer (403), and checks disabled/unconfigured states (403/503)', async () => {
			const badFormat = await request(app)
				.get('/api/trading/binance/orders/open?symbol=BTC-USDT')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(badFormat.body.code).toBe('INVALID_ORDER_REQUEST');

			const blankSymbol = await request(app)
				.get('/api/trading/binance/orders/open?symbol=')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(blankSymbol.body.code).toBe('INVALID_ORDER_REQUEST');

			const disallowed = await request(app)
				.get('/api/trading/binance/orders/open?symbol=DOGEUSDT')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(disallowed.body.code).toBe('INVALID_ORDER_REQUEST');

			configureFirebaseViewerAuth([]);
			const noRoleRes = await request(app)
				.get('/api/trading/binance/orders/open')
				.set('Authorization', 'Bearer token-without-role')
				.expect(403);
			expect(noRoleRes.body.code).toBe('ADMIN_ROLE_REQUIRED');
			delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;

			process.env.ENABLE_BINANCE_TRADING = 'false';
			const disabled = await request(app)
				.get('/api/trading/binance/orders/open')
				.set('x-api-key', 'test-key')
				.expect(403);
			expect(disabled.body.code).toBe('FEATURE_DISABLED');

			process.env.ENABLE_BINANCE_TRADING = 'true';
			delete process.env.BINANCE_API_KEY;
			const unconfigured = await request(app)
				.get('/api/trading/binance/orders/open')
				.set('x-api-key', 'test-key')
				.expect(503);
			expect(unconfigured.body.code).toBe('BINANCE_TRADING_UNAVAILABLE');

			configureTrading({ BINANCE_TRADING_API_KEY: 'trading-only-key' });
			await request(app)
				.get('/api/trading/binance/orders/open')
				.set('x-api-key', 'test-key')
				.expect(403);
			await request(app)
				.get('/api/trading/binance/orders/open')
				.set('x-api-key', 'trading-only-key')
				.expect(200);

			delete process.env.BINANCE_TRADING_API_KEY;
			client.getOpenOrders = undefined;
			const missingMethod = await request(app)
				.get('/api/trading/binance/orders/open')
				.set('x-api-key', 'test-key')
				.expect(503);
			expect(missingMethod.body.code).toBe('BINANCE_CLIENT_UNAVAILABLE');
		});
	});

	describe('GET /api/trading/binance/brackets', () => {
		it('rejects unauthenticated requests and allows admin.viewer + API key', async () => {
			jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockResolvedValue({
				orders: [],
				nextCursor: null,
				nextCursorId: null,
			});

			const unauthRes = await request(app).get('/api/trading/binance/brackets');
			expect(unauthRes.status).toBe(401);

			const apiKeyRes = await request(app)
				.get('/api/trading/binance/brackets')
				.set('x-api-key', 'test-key');
			expect(apiKeyRes.status).toBe(200);
			expect(apiKeyRes.body.success).toBe(true);

			configureFirebaseViewerAuth();
			const viewerRes = await request(app)
				.get('/api/trading/binance/brackets')
				.set('Authorization', 'Bearer valid-viewer-token');
			expect(viewerRes.status).toBe(200);
			expect(viewerRes.body.success).toBe(true);
		});

		it('returns sanitized brackets without docSnapshot or secrets and makes zero Binance calls or writes', async () => {
			const recordOrderListSpy = jest.spyOn(bracketOrderStorageService, 'recordOrderList');
			const listSpy = jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockResolvedValue({
				orders: [
					{
						id: 'demo_abc123',
						environment: 'demo',
						symbol: 'BTCUSDT',
						orderListId: 77,
						listClientOrderId: 'cb_list_77',
						status: 'EXECUTING',
						pendingFillReconcile: false,
						cancelReason: null,
						request: {
							symbol: 'BTCUSDT',
							side: 'BUY',
							type: 'BRACKET_LIMIT',
							quantity: '0.01',
							price: '60000',
							stopPrice: '58000',
							stopLimitPrice: '57900',
							takeProfitPrice: '65000',
							timeInForce: 'GTC',
							signalTimeframe: '4h',
							entryExpiresAt: '2026-12-26T00:00:00.000Z',
							origin: 'auto_trade',
							alertId: 'alert-1',
							setupType: 'breakout',
							idempotencyKey: 'secret-idempotency-key',
							apiSecret: 'secret-leak',
						},
						orderList: {
							orderListId: 77,
							contingencyType: 'OTOCO',
							listStatusType: 'EXEC_STARTED',
							listOrderStatus: 'EXECUTING',
							listClientOrderId: 'cb_list_77',
							symbol: 'BTCUSDT',
							orders: [null, { symbol: 'BTCUSDT', orderId: 11, clientOrderId: 'cb_w', secret: 'strip-me' }],
							orderReports: ['bad', { symbol: 'BTCUSDT', orderId: 11, status: 'FILLED', price: '60000', rawSecret: 'strip-me' }],
							protectionStatus: 'protected',
							extraProviderSecret: 'strip-me',
						},
						createdAtMs: Date.parse('2026-12-25T10:00:00.000Z'),
						updatedAtMs: Date.parse('2026-12-25T10:05:00.000Z'),
						docSnapshot: { id: 'demo_abc123', ref: { path: 'binanceBracketOrders/demo_abc123' } },
					},
				],
				nextCursor: { id: 'demo_abc123' },
				nextCursorId: 'demo_abc123',
			});

			const res = await request(app)
				.get('/api/trading/binance/brackets?environment=demo&limit=10&cursor=demo_prev_1')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({
				environment: 'demo',
				limit: 10,
				afterId: 'demo_prev_1',
			}));
			expect(res.body).toEqual({
				success: true,
				environment: 'demo',
				brackets: [
					{
						id: 'demo_abc123',
						environment: 'demo',
						symbol: 'BTCUSDT',
						orderListId: 77,
						listClientOrderId: 'cb_list_77',
						status: 'EXECUTING',
						pendingFillReconcile: false,
						cancelReason: null,
						request: {
							symbol: 'BTCUSDT',
							side: 'BUY',
							type: 'BRACKET_LIMIT',
							quantity: '0.01',
							price: '60000',
							stopPrice: '58000',
							stopLimitPrice: '57900',
							takeProfitPrice: '65000',
							timeInForce: 'GTC',
							signalTimeframe: '4h',
							entryExpiresAt: '2026-12-26T00:00:00.000Z',
							origin: 'auto_trade',
							alertId: 'alert-1',
							setupType: 'breakout',
						},
						orderList: {
							orderListId: 77,
							contingencyType: 'OTOCO',
							listStatusType: 'EXEC_STARTED',
							listOrderStatus: 'EXECUTING',
							listClientOrderId: 'cb_list_77',
							symbol: 'BTCUSDT',
							orders: [{ symbol: 'BTCUSDT', orderId: 11, clientOrderId: 'cb_w' }],
							orderReports: [{ symbol: 'BTCUSDT', orderId: 11, price: '60000', status: 'FILLED' }],
							protectionStatus: 'protected',
						},
						createdAt: '2026-12-25T10:00:00.000Z',
						updatedAt: '2026-12-25T10:05:00.000Z',
					},
				],
				count: 1,
				pagination: {
					limit: 10,
					nextCursor: 'demo_abc123',
					hasMore: true,
					scanTruncated: false,
				},
			});
			expect(JSON.stringify(res.body)).not.toContain('docSnapshot');
			expect(JSON.stringify(res.body)).not.toContain('secret-idempotency-key');
			expect(JSON.stringify(res.body)).not.toContain('strip-me');
			expect(MainClient).not.toHaveBeenCalled();
			expect(recordOrderListSpy).not.toHaveBeenCalled();
		});

		it('filters by symbol (including request.symbol-only records) and supports multi-request cursor continuation', async () => {
			const allOrders = [
				{ id: 'doc-1', environment: 'testnet', symbol: 'ETHUSDT', orderListId: 1, listClientOrderId: 'c1', status: 'EXECUTING', orderList: { symbol: 'ETHUSDT', listClientOrderId: 'c1' }, createdAtMs: 1000, updatedAtMs: 2000 },
				{ id: 'doc-2', environment: 'testnet', orderListId: 2, listClientOrderId: 'c2', status: 'EXECUTING', request: { symbol: 'BTCUSDT', side: 'BUY', type: 'BRACKET_LIMIT' }, orderList: { listClientOrderId: 'c2' }, createdAtMs: 1000, updatedAtMs: 3000 },
				{ id: 'doc-3', environment: 'testnet', symbol: 'BTCUSDT', orderListId: 3, listClientOrderId: 'c3', status: 'EXECUTING', orderList: { symbol: 'BTCUSDT', listClientOrderId: 'c3' }, createdAtMs: 1000, updatedAtMs: 4000 },
			];
			jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockImplementation(async ({ afterId } = {}) => {
				const startIdx = afterId ? allOrders.findIndex((o) => o.id === afterId) + 1 : 0;
				return {
					orders: allOrders.slice(startIdx),
					nextCursor: null,
					nextCursorId: null,
				};
			});

			const page1 = await request(app)
				.get('/api/trading/binance/brackets?symbol=btcusdt&limit=1')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(page1.body.count).toBe(1);
			expect(page1.body.brackets[0].id).toBe('doc-2');
			expect(page1.body.brackets[0].symbol).toBe('BTCUSDT');
			expect(page1.body.pagination).toEqual({
				limit: 1,
				nextCursor: 'doc-2',
				hasMore: true,
				scanTruncated: false,
			});

			const page2 = await request(app)
				.get(`/api/trading/binance/brackets?symbol=btcusdt&limit=1&cursor=${page1.body.pagination.nextCursor}`)
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(page2.body.count).toBe(1);
			expect(page2.body.brackets[0].id).toBe('doc-3');
			expect(page2.body.pagination).toEqual({
				limit: 1,
				nextCursor: null,
				hasMore: false,
				scanTruncated: false,
			});
		});

		it('scans subsequent storage pages when earlier page has no symbol matches', async () => {
			const listSpy = jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists')
				.mockResolvedValueOnce({
					orders: [
						{ id: 'p1-eth', environment: 'testnet', symbol: 'ETHUSDT', orderListId: 1, listClientOrderId: 'e1', status: 'EXECUTING', orderList: { symbol: 'ETHUSDT', listClientOrderId: 'e1' }, createdAtMs: 1000, updatedAtMs: 2000 },
					],
					nextCursor: { id: 'p1-eth' },
					nextCursorId: 'p1-eth',
				})
				.mockResolvedValueOnce({
					orders: [
						{ id: 'p2-btc', environment: 'testnet', symbol: 'BTCUSDT', orderListId: 2, listClientOrderId: 'b2', status: 'EXECUTING', orderList: { symbol: 'BTCUSDT', listClientOrderId: 'b2' }, createdAtMs: 1000, updatedAtMs: 3000 },
					],
					nextCursor: null,
					nextCursorId: null,
				});

			const res = await request(app)
				.get('/api/trading/binance/brackets?symbol=BTCUSDT&limit=5')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(listSpy).toHaveBeenCalledTimes(2);
			expect(res.body.count).toBe(1);
			expect(res.body.brackets[0].id).toBe('p2-btc');
			expect(res.body.pagination).toEqual({
				limit: 5,
				nextCursor: null,
				hasMore: false,
				scanTruncated: false,
			});
		});

		it('preserves nextCursor and sets scanTruncated when hitting max scan pages with remaining docs', async () => {
			let pageCounter = 0;
			const listSpy = jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockImplementation(async () => {
				pageCounter += 1;
				const cursorId = `testnet_page_${pageCounter}`;
				return {
					orders: [
						{ id: cursorId, environment: 'testnet', symbol: 'ETHUSDT', orderListId: pageCounter, listClientOrderId: `e${pageCounter}`, status: 'EXECUTING', orderList: { symbol: 'ETHUSDT', listClientOrderId: `e${pageCounter}` }, createdAtMs: 1000, updatedAtMs: 2000 },
					],
					nextCursor: { id: cursorId },
					nextCursorId: cursorId,
				};
			});

			const res = await request(app)
				.get('/api/trading/binance/brackets?symbol=BTCUSDT&limit=5')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(listSpy).toHaveBeenCalledTimes(10);
			expect(res.body.count).toBe(0);
			expect(res.body.pagination).toEqual({
				limit: 5,
				nextCursor: 'testnet_page_10',
				hasMore: true,
				scanTruncated: true,
			});
		});

		it('breaks immediately on repeated nextCursor ID or cursor document identity without scanning 10 pages', async () => {
			const listIdSpy = jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockResolvedValue({
				orders: [{ id: 'eth-1', environment: 'testnet', symbol: 'ETHUSDT', orderList: { symbol: 'ETHUSDT', listClientOrderId: 'e1' } }],
				nextCursor: { id: 'stuck-cursor' },
				nextCursorId: 'stuck-cursor',
			});

			const idRes = await request(app)
				.get('/api/trading/binance/brackets?symbol=BTCUSDT&limit=5')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(listIdSpy).toHaveBeenCalledTimes(2);
			expect(idRes.body.pagination).toEqual({
				limit: 5,
				nextCursor: null,
				hasMore: false,
				scanTruncated: false,
			});

			listIdSpy.mockRestore();
			const sameDocCursor = { marker: 'same-doc-no-id' };
			const listDocSpy = jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockResolvedValue({
				orders: [{ id: 'eth-1', environment: 'testnet', symbol: 'ETHUSDT', orderList: { symbol: 'ETHUSDT', listClientOrderId: 'e1' } }],
				nextCursor: sameDocCursor,
				nextCursorId: null,
			});

			const docRes = await request(app)
				.get('/api/trading/binance/brackets?symbol=BTCUSDT&limit=5')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(listDocSpy).toHaveBeenCalledTimes(2);
			expect(docRes.body.pagination).toEqual({
				limit: 5,
				nextCursor: null,
				hasMore: false,
				scanTruncated: false,
			});
		});

		it('validates parameters (400), rejects cross-env cursors and missing viewer roles (400/403), enforces BINANCE_TRADING_API_KEY, and maps 503', async () => {
			for (const badQuery of [
				'environment=sandbox',
				'environment=',
				'symbol=BTC-USDT',
				'symbol=',
				'limit=0',
				'limit=51',
				'limit=abc',
				'limit=',
				'cursor=',
				'environment=demo&cursor=testnet_abc123',
			]) {
				const res = await request(app)
					.get(`/api/trading/binance/brackets?${badQuery}`)
					.set('x-api-key', 'test-key')
					.expect(400);
				expect(res.body.code).toBe('INVALID_REQUEST');
			}

			jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockRejectedValueOnce(
				new BinanceBracketStorageError('Cursor does not belong to the requested environment', 'INVALID_REQUEST', 400),
			);
			const storageCrossEnv = await request(app)
				.get('/api/trading/binance/brackets?environment=demo&cursor=opaque_cursor_from_testnet')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(storageCrossEnv.body.code).toBe('INVALID_REQUEST');

			configureFirebaseViewerAuth([]);
			const noRoleRes = await request(app)
				.get('/api/trading/binance/brackets')
				.set('Authorization', 'Bearer token-without-role')
				.expect(403);
			expect(noRoleRes.body.code).toBe('ADMIN_ROLE_REQUIRED');
			delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;

			jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockResolvedValue({
				orders: [],
				nextCursor: null,
				nextCursorId: null,
			});
			configureTrading({ BINANCE_TRADING_API_KEY: 'trading-only-key' });
			await request(app)
				.get('/api/trading/binance/brackets')
				.set('x-api-key', 'test-key')
				.expect(403);
			await request(app)
				.get('/api/trading/binance/brackets')
				.set('x-api-key', 'trading-only-key')
				.expect(200);
			delete process.env.BINANCE_TRADING_API_KEY;

			jest.spyOn(bracketOrderStorageService, 'listNonTerminalOrderLists').mockRejectedValue(
				new BinanceBracketStorageError('Bracket order storage is unavailable'),
			);
			const storageErr = await request(app)
				.get('/api/trading/binance/brackets')
				.set('x-api-key', 'test-key')
				.expect(503);
			expect(storageErr.body.code).toBe('STORAGE_UNAVAILABLE');

			process.env.ENABLE_BINANCE_TRADING = 'false';
			const disabled = await request(app)
				.get('/api/trading/binance/brackets')
				.set('x-api-key', 'test-key')
				.expect(403);
			expect(disabled.body.code).toBe('FEATURE_DISABLED');
		});
	});

	describe('GET /api/trading/auto-trade/decisions', () => {
		it('rejects unauthenticated requests and allows admin.viewer + API key', async () => {
			const unauthRes = await request(app).get('/api/trading/auto-trade/decisions');
			expect(unauthRes.status).toBe(401);

			const apiKeyRes = await request(app)
				.get('/api/trading/auto-trade/decisions')
				.set('x-api-key', 'test-key');
			expect(apiKeyRes.status).toBe(200);
			expect(apiKeyRes.body.success).toBe(true);

			configureFirebaseViewerAuth();
			const viewerRes = await request(app)
				.get('/api/trading/auto-trade/decisions')
				.set('Authorization', 'Bearer valid-viewer-token');
			expect(viewerRes.status).toBe(200);
			expect(viewerRes.body.success).toBe(true);
		});

		it('returns newest-first sanitized decisions with filtering by symbol, decision/verdict, state, and limit', async () => {
			gate.recordDecision('sig-1', {
				signalId: 'sig-1',
				verdict: 'blocked',
				reason: 'STALE_EVIDENCE',
				policyVersion: 'v1',
				symbol: 'ETHUSDT',
				side: 'BUY',
				alertText: 'raw secret alert text',
				chatId: '99999@g.us',
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
			gate.recordDecision('sig-2', {
				signalId: 'sig-2',
				verdict: 'would-submit',
				reason: 'ELIGIBLE',
				policyVersion: 'v1',
				sizingBasis: { symbol: 'BTCUSDT', side: 'BUY', maxNotional: 100 },
			});
			gate.recordLifecycle('sig-2', 'submitted', { orderId: '555' });
			await new Promise((resolve) => setTimeout(resolve, 5));
			gate.recordDecision('sig-3', {
				signalId: 'sig-3',
				verdict: 'unknown',
				reason: 'MISSING_REQUIRED_EVIDENCE',
				symbol: 'BTCUSDT',
				side: 'SELL',
			});

			const allRes = await request(app)
				.get('/api/trading/auto-trade/decisions')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(allRes.body.success).toBe(true);
			expect(allRes.body.totalTracked).toBe(3);
			expect(allRes.body.count).toBe(3);
			expect(allRes.body.decisions.map((d) => d.signalId)).toEqual(['sig-3', 'sig-2', 'sig-1']);
			expect(JSON.stringify(allRes.body)).not.toContain('raw secret alert text');
			expect(JSON.stringify(allRes.body)).not.toContain('99999@g.us');

			const filtered = await request(app)
				.get('/api/trading/auto-trade/decisions?symbol=btcusdt&decision=would-submit&state=submitted&limit=10')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(filtered.body.count).toBe(1);
			expect(filtered.body.totalTracked).toBe(3);
			expect(filtered.body.decisions[0]).toMatchObject({
				signalId: 'sig-2',
				symbol: 'BTCUSDT',
				side: 'BUY',
				verdict: 'would-submit',
				state: 'submitted',
			});
		});

		it('rejects invalid query params with 400 INVALID_REQUEST', async () => {
			for (const badQuery of [
				'limit=0',
				'limit=101',
				'limit=abc',
				'symbol=bad%20symbol!',
				'decision=approve',
				'verdict=allow',
				'decision=blocked&verdict=would-submit',
				'state=unknown_state',
			]) {
				const res = await request(app)
					.get(`/api/trading/auto-trade/decisions?${badQuery}`)
					.set('x-api-key', 'test-key')
					.expect(400);
				expect(res.body.code).toBe('INVALID_REQUEST');
			}
		});
	});
});
