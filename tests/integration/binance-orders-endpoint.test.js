'use strict';

jest.mock('binance', () => ({
	MainClient: jest.fn(),
}));

// Default to an open control service so the existing API surface keeps
// passing. Pause/unavailable behavior is exercised by the dedicated
// kill-switch describe block at the bottom of this file.
const mockTradingControl = {
	paused: false,
	unavailable: false,
	pausedBy: null,
	pausedAt: null,
	pausedReason: null,
};

jest.mock('../../src/services/trading/TradingControlService', () => {
	const actual = jest.requireActual('../../src/services/trading/TradingControlService');
	const openState = () => new actual.TradingControlState({
		paused: mockTradingControl.paused,
		pausedBy: mockTradingControl.pausedBy,
		pausedAt: mockTradingControl.pausedAt,
		pausedReason: mockTradingControl.pausedReason,
		resumedBy: null,
		resumedAt: null,
		lastChangedAt: null,
		lastChangedBy: null,
		lastAction: mockTradingControl.paused ? 'pause' : null,
		unavailable: mockTradingControl.unavailable,
		unavailableReason: mockTradingControl.unavailable ? 'read_timeout' : null,
		inactive: false,
		storage: 'memory',
	});
	const realHelper = actual.createTradingControlService({
		firestoreFactory: () => null,
	});
	const tradingControlService = {
		async getPauseState() { return openState(); },
		async pause({ reason } = {}) {
			realHelper.normalizeReason(reason);
			return openState();
		},
		async resume({ reason } = {}) {
			realHelper.normalizeReason(reason);
			return openState();
		},
		getStatus() {
			return {
				enabled: true,
				storage: 'memory',
				paused: mockTradingControl.paused,
				pausedBy: mockTradingControl.pausedBy,
				pausedAt: mockTradingControl.pausedAt,
				pausedReason: mockTradingControl.pausedReason,
				lastChangedAt: null,
				lastChangedBy: null,
				lastAction: mockTradingControl.paused ? 'pause' : null,
				unavailable: mockTradingControl.unavailable,
				blocked: Boolean(mockTradingControl.paused || mockTradingControl.unavailable),
				firestoreReady: false,
			};
		},
		readAction: (body) => realHelper.readAction(body),
		readReason: (body) => realHelper.readReason(body),
		normalizeActor: (a) => realHelper.normalizeActor(a),
		normalizeReason: (r) => realHelper.normalizeReason(r),
	};
	return {
		...actual,
		tradingControlService,
		createTradingControlService: () => tradingControlService,
	};
});

const express = require('express');
const request = require('supertest');
const { startTestServer, closeTestServer } = require('../helpers/supertestLoopback');
const { assertWithinBudget } = require('../helpers/perfBudget');
const { MainClient } = require('binance');
const { getRoutes } = require('../../src/routes');
const { idempotencyService } = require('../../src/services/storage/IdempotencyService');
const { binanceOrderAuditService } = require('../../src/services/trading/BinanceOrderAuditService');
const { tradeLedgerService } = require('../../src/services/trading/TradeLedgerService');
const { bracketOrderStorageService } = require('../../src/services/trading/BinanceOrderService');
const AlertStorageService = require('../../src/services/storage/AlertStorageService');

function exchangeInfo() {
	return {
		symbols: [{
			symbol: 'BTCUSDT',
			status: 'TRADING',
			isSpotTradingAllowed: true,
			quoteOrderQtyMarketAllowed: true,
			orderTypes: ['MARKET', 'LIMIT'],
			filters: [
				{ filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '1000000', tickSize: '0.01' },
				{ filterType: 'LOT_SIZE', minQty: '0.0001', maxQty: '100', stepSize: '0.0001' },
				{ filterType: 'MIN_NOTIONAL', minNotional: '10' },
			],
		}],
	};
}

function configureTrading() {
	Object.assign(process.env, {
		WEBHOOK_API_KEY: 'test-key',
		ENABLE_BINANCE_TRADING: 'true',
		BINANCE_API_KEY: 'fake-key',
		BINANCE_API_SECRET: 'fake-secret',
		BINANCE_TRADING_ENV: 'testnet',
		BINANCE_TRADING_ALLOWED_SYMBOLS: 'BTCUSDT',
		BINANCE_TRADING_MAX_NOTIONAL: '1000',
	});
}

function saveEnv() {
	return { ...process.env };
}

function restoreEnv(saved) {
	for (const key of Object.keys(process.env)) {
		if (!(key in saved)) delete process.env[key];
	}
	Object.assign(process.env, saved);
}

describe('Binance orders API', () => {
	let app;
	let server;
	let savedEnv;
	let client;

	beforeEach(async () => {
		savedEnv = saveEnv();
		configureTrading();
		idempotencyService.clear();
		client = {
			getExchangeInfo: jest.fn().mockResolvedValue(exchangeInfo()),
			getAvgPrice: jest.fn().mockResolvedValue({ price: '100' }),
			getOrder: jest.fn().mockRejectedValue({ code: -2013, message: 'Unknown order sent.' }),
			submitNewOrder: jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 42,
				clientOrderId: 'client-1',
				status: 'FILLED',
				type: 'MARKET',
				side: 'BUY',
				secret: 'must-not-leak',
			}),
		};
		MainClient.mockImplementation(() => client);
		app = express();
		app.use(express.json());
		app.use('/api', getRoutes(null));
		server = await startTestServer(app);
	});

	afterEach(async () => {
		await closeTestServer(server);
		restoreEnv(savedEnv);
		jest.clearAllMocks();
		mockTradingControl.paused = false;
		mockTradingControl.unavailable = false;
		mockTradingControl.pausedBy = null;
		mockTradingControl.pausedAt = null;
		mockTradingControl.pausedReason = null;
	});

	it('requires operator authentication before touching Binance', async () => {
		const response = await request(server)
			.post('/api/trading/binance/orders')
			.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.1, dryRun: true })
			.expect(401);

		expect(response.body.error).toContain('Missing API key');
		expect(MainClient).not.toHaveBeenCalled();
	});

	it('fails closed when no operator authentication mechanism is configured', async () => {
		delete process.env.WEBHOOK_API_KEY;
		delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;

		const response = await request(server)
			.post('/api/trading/binance/orders')
			.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: 0.1, price: 100, dryRun: true })
			.expect(503);

		expect(response.body.code).toBe('ADMIN_AUTH_UNAVAILABLE');
		expect(MainClient).not.toHaveBeenCalled();
	});

	it('fails closed when the feature is disabled', async () => {
		process.env.ENABLE_BINANCE_TRADING = 'false';

		const start = process.hrtime.bigint();
		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.1, dryRun: true })
			.expect(403);
		const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
		assertWithinBudget('/api/trading/binance/orders', durationMs);

		expect(response.body.code).toBe('FEATURE_DISABLED');
		expect(MainClient).not.toHaveBeenCalled();
	});

	it('validates and returns dry-run orders without submitting', async () => {
		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'LIMIT',
				quantity: 0.1,
				price: 100,
				dryRun: true,
			})
			.expect(200);

		expect(response.body).toMatchObject({ success: true, dryRun: true, environment: 'testnet' });
		expect(client.submitNewOrder).not.toHaveBeenCalled();
	});

	it('validates and executes quantity-based MARKET orders using average price notional check', async () => {
		client.getAvgPrice = jest.fn().mockResolvedValue({ price: '50000.00' });
		client.submitNewOrder = jest.fn().mockResolvedValue({
			symbol: 'BTCUSDT',
			orderId: 1002,
			clientOrderId: 'custom-sell-1',
			transactTime: 1700000000000,
			price: '0.00000000',
			origQty: '0.00100000',
			executedQty: '0.00100000',
			cummulativeQuoteQty: '50.00000000',
			status: 'FILLED',
			timeInForce: 'GTC',
			type: 'MARKET',
			side: 'SELL',
			fills: [],
		});

		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'SELL',
				type: 'MARKET',
				quantity: 0.001,
				clientOrderId: 'custom-sell-1',
				dryRun: false,
			})
			.expect(201);

		expect(client.getAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
		expect(response.body).toMatchObject({
			success: true,
			dryRun: false,
			environment: 'testnet',
			order: {
				symbol: 'BTCUSDT',
				orderId: 1002,
				side: 'SELL',
				type: 'MARKET',
			},
		});
		expect(client.submitNewOrder).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT',
			side: 'SELL',
			type: 'MARKET',
			quantity: 0.001,
		}));
		expect(client.submitNewOrder.mock.calls[0][0].quoteOrderQty).toBeUndefined();
	});

	it('bounds live quantity-based MARKET BUYs with exchange-enforced quoteOrderQty', async () => {
		process.env.BINANCE_TRADING_MAX_NOTIONAL = '1000';
		client.getAvgPrice = jest.fn().mockResolvedValue({ price: '50000.00' });
		client.submitNewOrder = jest.fn().mockResolvedValue({
			symbol: 'BTCUSDT',
			orderId: 1003,
			clientOrderId: 'cb_267ef7d4f4c1a898bffebf85a138d98b',
			transactTime: 1700000000000,
			origQuoteOrderQty: '50.00000000',
			executedQty: '0.00100000',
			cummulativeQuoteQty: '50.00000000',
			status: 'FILLED',
			type: 'MARKET',
			side: 'BUY',
			fills: [],
		});

		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				quantity: 0.001, // 0.001 * 50000 = 50 <= 1000
				idempotencyKey: 'bounded-buy-1',
				dryRun: false,
			})
			.expect(201);

		expect(client.getAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
		expect(client.submitNewOrder).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT',
			side: 'BUY',
			type: 'MARKET',
			quoteOrderQty: '50',
		}));
		expect(client.submitNewOrder.mock.calls[0][0].quantity).toBeUndefined();
		expect(response.body).toMatchObject({
			success: true,
			dryRun: false,
			order: { orderId: 1003, side: 'BUY', type: 'MARKET' },
		});
	});

	it('records fills with normalized provenance values when spaced origin and mixed-case setupType are supplied', async () => {
		const { tradeLedgerService } = require('../../src/services/trading/TradeLedgerService');
		const recordSpy = jest.spyOn(tradeLedgerService, 'recordOrderFills').mockResolvedValue({ written: 1, duplicates: 0, failed: 0 });
		const alertEnabledSpy = jest.spyOn(AlertStorageService, 'isEnabled').mockReturnValue(true);
		const alertFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue({});
		const alertDocSpy = jest.spyOn(AlertStorageService, 'getAlertById').mockResolvedValue({
			id: 'alert-123',
			symbol: 'BINANCE:BTCUSDT',
			setupType: 'Breakout',
		});

		await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				quoteOrderQty: 50,
				idempotencyKey: 'prov-test-1',
				dryRun: false,
				origin: '  ALERT  ',
				setupType: '  Breakout  ',
				alertId: '  alert-123  ',
			})
			.expect(201);

		expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({
			origin: 'alert',
			setupType: 'breakout',
			alertId: 'alert-123',
		}));

		recordSpy.mockRestore();
		alertEnabledSpy.mockRestore();
		alertFirestoreSpy.mockRestore();
		alertDocSpy.mockRestore();
	});

	describe('alertId linkage and origin validation (issue #1276)', () => {
		it('rejects with 400 when alertId is whitespace', async () => {
			const res = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					quoteOrderQty: 50,
					alertId: '   ',
					dryRun: true,
				})
				.expect(400);

			expect(res.body.code).toBe('INVALID_REQUEST');
		});

		it('rejects with 409 ALERT_LINK_UNAVAILABLE when alertId is provided but alert storage is disabled', async () => {
			const alertEnabledSpy = jest.spyOn(AlertStorageService, 'isEnabled').mockReturnValue(false);

			const res = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					quoteOrderQty: 50,
					alertId: 'alert-123',
					dryRun: true,
				})
				.expect(409);

			expect(res.body.code).toBe('ALERT_LINK_UNAVAILABLE');
			alertEnabledSpy.mockRestore();
		});

		it('rejects with 409 ALERT_LINK_UNAVAILABLE when alertId is provided but firestore is unavailable', async () => {
			const alertEnabledSpy = jest.spyOn(AlertStorageService, 'isEnabled').mockReturnValue(true);
			const alertFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue(null);

			const res = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					quoteOrderQty: 50,
					alertId: 'alert-123',
					dryRun: true,
				})
				.expect(409);

			expect(res.body.code).toBe('ALERT_LINK_UNAVAILABLE');
			alertEnabledSpy.mockRestore();
			alertFirestoreSpy.mockRestore();
		});

		it('rejects with 404 ALERT_NOT_FOUND when alert does not exist', async () => {
			const alertEnabledSpy = jest.spyOn(AlertStorageService, 'isEnabled').mockReturnValue(true);
			const alertFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue({});
			const alertDocSpy = jest.spyOn(AlertStorageService, 'getAlertById').mockResolvedValue(null);

			const res = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					quoteOrderQty: 50,
					alertId: 'missing-alert',
					dryRun: true,
				})
				.expect(404);

			expect(res.body.code).toBe('ALERT_NOT_FOUND');
			alertEnabledSpy.mockRestore();
			alertFirestoreSpy.mockRestore();
			alertDocSpy.mockRestore();
		});

		it('succeeds on dryRun with valid alertId and adopts alert setupType when omitted', async () => {
			const alertEnabledSpy = jest.spyOn(AlertStorageService, 'isEnabled').mockReturnValue(true);
			const alertFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue({});
			const alertDocSpy = jest.spyOn(AlertStorageService, 'getAlertById').mockResolvedValue({
				id: 'alert-123',
				symbol: 'BINANCE:BTCUSDT',
				setupType: 'breakout',
			});

			const res = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'LIMIT',
					quantity: 0.1,
					price: 100,
					dryRun: true,
					origin: 'admin_alert',
					alertId: 'alert-123',
				})
				.expect(200);

			expect(res.body.success).toBe(true);
			expect(res.body.origin).toBe('admin_alert');
			expect(res.body.alertId).toBe('alert-123');
			expect(res.body.setupType).toBe('breakout');

			alertEnabledSpy.mockRestore();
			alertFirestoreSpy.mockRestore();
			alertDocSpy.mockRestore();
		});
	});

	it('rejects quantity-based MARKET BUYs above the configured ceiling before submission', async () => {
		process.env.BINANCE_TRADING_MAX_NOTIONAL = '10';
		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				quantity: 1, // 1 * 50000 = 50000 > 10
				dryRun: true,
			})
			.expect(400);

		expect(response.body.error).toContain('configured maximum');
		expect(client.submitNewOrder).not.toHaveBeenCalled();
	});

	it('submits once and replays the cached result for an idempotency key', async () => {
		const payload = {
			symbol: 'BTCUSDT',
			side: 'BUY',
			type: 'MARKET',
			quoteOrderQty: 50,
			dryRun: false,
		};

		const first = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-1')
			.send(payload)
			.expect(201);
		const second = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-1')
			.send(payload)
			.expect(201);

		expect(first.body).toMatchObject({ success: true, dryRun: false, order: { orderId: 42 } });
		expect(second.body).toMatchObject({ success: true, idempotencyReplayed: true });
		expect(second.body.order.secret).toBeUndefined();
		expect(client.submitNewOrder).toHaveBeenCalledTimes(1);
	});

	it('replays an indeterminate submission result instead of resubmitting an order', async () => {
		client.submitNewOrder.mockRejectedValue(new Error('provider timeout'));
		const payload = {
			symbol: 'BTCUSDT',
			side: 'SELL',
			type: 'LIMIT',
			quantity: 0.1,
			price: 100,
			dryRun: false,
		};

		const first = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-timeout')
			.send(payload)
			.expect(503);
		const second = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-timeout')
			.send(payload)
			.expect(503);

		expect(first.body).toMatchObject({ success: false, code: 'BINANCE_ORDER_STATUS_UNKNOWN' });
		expect(second.body).toMatchObject({ success: false, code: 'BINANCE_ORDER_STATUS_UNKNOWN', idempotencyReplayed: true });
		expect(client.submitNewOrder).toHaveBeenCalledTimes(1);
	});

	it('requires a stable identifier before live submission', async () => {
		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'LIMIT',
				quantity: 0.1,
				price: 100,
				dryRun: false,
			})
			.expect(400);

		expect(response.body.code).toBe('LIVE_ORDER_ID_REQUIRED');
		expect(client.submitNewOrder).not.toHaveBeenCalled();
	});

	it('reconciles an ambiguous order after the idempotency cache is lost', async () => {
		client.submitNewOrder.mockRejectedValueOnce(new Error('provider timeout'));
		client.getOrder
			.mockRejectedValueOnce({ code: -2013, message: 'Unknown order sent.' })
			.mockImplementationOnce(async (params) => ({
				symbol: 'BTCUSDT',
				orderId: 43,
				clientOrderId: params.origClientOrderId,
				status: 'FILLED',
				side: 'SELL',
				type: 'LIMIT',
				timeInForce: 'GTC',
				origQty: '0.1',
				price: '100',
			}));
		const payload = {
			symbol: 'BTCUSDT',
			side: 'SELL',
			type: 'LIMIT',
			quantity: 0.1,
			price: 100,
			dryRun: false,
		};

		await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-reconcile')
			.send(payload)
			.expect(503);
		idempotencyService.clear();

		const reconciled = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-reconcile')
			.send(payload)
			.expect(201);

		expect(reconciled.body).toMatchObject({ success: true, dryRun: false, order: { orderId: 43 } });
		expect(client.getOrder).toHaveBeenNthCalledWith(2, {
			symbol: 'BTCUSDT',
			origClientOrderId: expect.stringMatching(/^cb_[a-f0-9]{32}$/),
		});
		expect(client.submitNewOrder).toHaveBeenCalledTimes(1);
		expect(client.submitNewOrder.mock.calls[0][0].newClientOrderId).toMatch(/^cb_[a-f0-9]{32}$/);
	});

	it('reconciles an ambiguous bounded MARKET BUY after the idempotency cache is lost', async () => {
		client.submitNewOrder.mockRejectedValueOnce(new Error('provider timeout'));
		client.getOrder
			.mockRejectedValueOnce({ code: -2013, message: 'Unknown order sent.' })
			.mockImplementationOnce(async (params) => ({
				symbol: 'BTCUSDT',
				orderId: 44,
				clientOrderId: params.origClientOrderId,
				status: 'FILLED',
				side: 'BUY',
				type: 'MARKET',
				origQty: '0.00000000',
				origQuoteOrderQty: '50.00',
				cummulativeQuoteQty: '50.00',
				executedQty: '0.50000000',
			}));
		const payload = {
			symbol: 'BTCUSDT',
			side: 'BUY',
			type: 'MARKET',
			quantity: 0.5,
			dryRun: false,
		};

		await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-reconcile')
			.send(payload)
			.expect(503);
		idempotencyService.clear();

		const reconciled = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-reconcile')
			.send(payload)
			.expect(201);

		expect(reconciled.body).toMatchObject({ success: true, dryRun: false, order: { orderId: 44 } });
		expect(client.getOrder).toHaveBeenNthCalledWith(2, {
			symbol: 'BTCUSDT',
			origClientOrderId: expect.stringMatching(/^cb_[a-f0-9]{32}$/),
		});
		expect(client.submitNewOrder).toHaveBeenCalledTimes(1);
	});

	it('rejects changed quantity during quote-sized MARKET BUY reconciliation with 409 conflict', async () => {
		client.getOrder.mockResolvedValueOnce({
			symbol: 'BTCUSDT',
			orderId: 45,
			clientOrderId: 'cb_267ef7d4f4c1a898bffebf85a138d98b',
			status: 'FILLED',
			side: 'BUY',
			type: 'MARKET',
			origQty: '0.00000000',
			origQuoteOrderQty: '50.00',
			cummulativeQuoteQty: '50.00',
			executedQty: '0.50000000',
		});
		idempotencyService.clear();

		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.set('idempotency-key', 'order-375-reconcile')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				quantity: 0.1,
				dryRun: false,
			})
			.expect(409);

		expect(response.body).toMatchObject({
			success: false,
			code: 'BINANCE_ORDER_CONFLICT',
			error: expect.stringContaining('Reconciled Binance order does not match the request'),
		});
	});

	it('exposes Binance trading readiness in status and capabilities', async () => {
		const status = await request(server)
			.get('/api/status')
			.set('x-api-key', 'test-key')
			.expect(200);
		const capabilities = await request(server)
			.get('/api/capabilities')
			.set('x-api-key', 'test-key')
			.expect(200);

		expect(status.body.featureFlags.binanceTrading).toBe(true);
		expect(status.body.featureFlags.binanceOrderAudit).toBe(false);
		expect(status.body.dependencies.binanceTrading).toMatchObject({
			enabled: true,
			configured: true,
			ready: true,
			environment: 'testnet',
		});
		expect(status.body.dependencies.binanceOrderAudit).toMatchObject({
			enabled: false,
			collection: 'binanceOrderAudit',
			retentionDays: 30,
		});
		expect(capabilities.body.dependencies.binanceTrading).toEqual(status.body.dependencies.binanceTrading);
	});

	describe('GET /api/trading/binance/orders', () => {
		it('requires authentication before querying Binance', async () => {
			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT')
				.expect(401);

			expect(response.body.error).toContain('Missing API key');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('fails closed when no authentication mechanism is configured', async () => {
			delete process.env.WEBHOOK_API_KEY;
			delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT')
				.expect(503);

			expect(response.body.code).toBe('ADMIN_AUTH_UNAVAILABLE');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('fails closed when the feature is disabled', async () => {
			process.env.ENABLE_BINANCE_TRADING = 'false';

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT')
				.set('x-api-key', 'test-key')
				.expect(403);

			expect(response.body.code).toBe('FEATURE_DISABLED');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('rejects missing or disallowed symbols with 400', async () => {
			const missing = await request(server)
				.get('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(missing.body.code).toBe('INVALID_ORDER_REQUEST');

			const disallowed = await request(server)
				.get('/api/trading/binance/orders?symbol=DOGEUSDT')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(disallowed.body.code).toBe('INVALID_ORDER_REQUEST');
		});

		it('returns recent order history for allowed symbol', async () => {
			client.allOrders = jest.fn().mockResolvedValue([
				{
					symbol: 'BTCUSDT',
					orderId: 101,
					clientOrderId: 'client-1',
					status: 'FILLED',
					type: 'MARKET',
					side: 'BUY',
					price: '0.00000000',
					origQty: '0.00100000',
					executedQty: '0.00100000',
					cummulativeQuoteQty: '50.00000000',
					time: 1700000000000,
				},
			]);

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT&limit=10')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(client.allOrders).toHaveBeenCalledWith({ symbol: 'BTCUSDT', limit: 10 });
			expect(response.body).toEqual({
				success: true,
				environment: 'testnet',
				orders: [
					{
						symbol: 'BTCUSDT',
						orderId: 101,
						clientOrderId: 'client-1',
						status: 'FILLED',
						type: 'MARKET',
						side: 'BUY',
						price: '0.00000000',
						origQty: '0.00100000',
						executedQty: '0.00100000',
						cummulativeQuoteQty: '50.00000000',
						time: 1700000000000,
					},
				],
				count: 1,
			});
		});

		it('returns single order status when orderId is provided', async () => {
			client.getOrder = jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 42,
				clientOrderId: 'client-1',
				status: 'FILLED',
				type: 'LIMIT',
				side: 'BUY',
				price: '60000.00000000',
				origQty: '0.00100000',
				executedQty: '0.00100000',
				cummulativeQuoteQty: '60.00000000',
				time: 1700000000000,
				updateTime: 1700000005000,
				isWorking: true,
			});

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT&orderId=42')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(client.getOrder).toHaveBeenCalledWith({ symbol: 'BTCUSDT', orderId: 42 });
			expect(response.body).toMatchObject({
				success: true,
				environment: 'testnet',
				order: {
					symbol: 'BTCUSDT',
					orderId: 42,
					status: 'FILLED',
					side: 'BUY',
				},
			});
		});

		it('audits and records fills when reconciling an OTOCO order list', async () => {
			client.getOCO = jest.fn().mockResolvedValue({
				orderListId: 77,
				symbol: 'BTCUSDT',
				listClientOrderId: 'cb-list-77',
				listStatusType: 'EXEC_STARTED',
				listOrderStatus: 'EXECUTING',
				orders: [{ symbol: 'BTCUSDT', orderId: 78, clientOrderId: 'cb-working-77' }],
				orderReports: [{
					symbol: 'BTCUSDT',
					orderId: 78,
					clientOrderId: 'cb-working-77',
					status: 'FILLED',
					type: 'LIMIT',
					side: 'BUY',
					origQty: '0.001',
					price: '60000',
					fills: [{ tradeId: 1, price: '60000', qty: '0.001', commission: '0.000001', commissionAsset: 'BTC' }],
				}],
			});
			const auditSpy = jest.spyOn(binanceOrderAuditService, 'recordMutation').mockResolvedValue({});
			const ledgerSpy = jest.spyOn(tradeLedgerService, 'recordOrderFills').mockResolvedValue({});
			const bracketStorageSpy = jest.spyOn(bracketOrderStorageService, 'recordOrderList').mockResolvedValue({
				orderListId: 77,
				terminal: false,
				request: { origin: 'admin_alert', alertId: 'alert-77', setupType: 'breakout' },
			});

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(client.getOCO).toHaveBeenCalledWith({ origClientOrderId: 'cb-list-77' });
			expect(response.body.orderList).toMatchObject({ orderListId: 77, listClientOrderId: 'cb-list-77' });
			expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
				status: 'confirmed',
				binanceOrderId: 77,
				clientOrderId: 'cb-list-77',
			}));
			expect(ledgerSpy).toHaveBeenCalledWith(expect.objectContaining({
				environment: 'testnet',
				order: expect.objectContaining({ orderId: 78, fills: expect.any(Array) }),
				origin: 'admin_alert',
				alertId: 'alert-77',
				setupType: 'breakout',
			}));
			auditSpy.mockRestore();
			ledgerSpy.mockRestore();
			bracketStorageSpy.mockRestore();
		});

		it('reconciles an OTOCO order list by exchange orderListId', async () => {
			client.getOCO = jest.fn().mockResolvedValue({
				orderListId: 77,
				symbol: 'BTCUSDT',
				listClientOrderId: 'cb-list-77',
				listOrderStatus: 'EXECUTING',
				orders: [],
				orderReports: [],
			});

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT&orderListId=77')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(client.getOCO).toHaveBeenCalledWith({ orderListId: 77 });
			expect(response.body.orderList).toMatchObject({ orderListId: 77, listClientOrderId: 'cb-list-77' });
		});

		it('does not return an order list when Binance resolves the ID to another symbol', async () => {
			client.getOCO = jest.fn().mockResolvedValue({
				orderListId: 77,
				symbol: 'ETHUSDT',
				listClientOrderId: 'cb-list-77',
				listOrderStatus: 'EXECUTING',
				orders: [],
				orderReports: [],
			});

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT&orderListId=77')
				.set('x-api-key', 'test-key')
				.expect(404);

			expect(client.getOCO).toHaveBeenCalledWith({ orderListId: 77 });
			expect(response.body).toMatchObject({ success: false, code: 'ORDER_LIST_NOT_FOUND' });
		});

		it('returns 404 when order is not found on Binance', async () => {
			client.getOrder = jest.fn().mockRejectedValue({ code: -2013, message: 'Unknown order sent.' });

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT&orderId=999')
				.set('x-api-key', 'test-key')
				.expect(404);

			expect(response.body).toMatchObject({
				success: false,
				code: 'ORDER_NOT_FOUND',
				error: 'Binance order not found',
			});
		});

		describe('observation mode (issue #1622)', () => {
			const orderListFixture = {
				orderListId: 77,
				symbol: 'BTCUSDT',
				listClientOrderId: 'cb-list-77',
				listStatusType: 'EXEC_STARTED',
				listOrderStatus: 'EXECUTING',
				orders: [{ symbol: 'BTCUSDT', orderId: 78, clientOrderId: 'cb-working-77' }],
				orderReports: [{
					symbol: 'BTCUSDT',
					orderId: 78,
					clientOrderId: 'cb-working-77',
					status: 'FILLED',
					type: 'LIMIT',
					side: 'BUY',
					origQty: '0.001',
					price: '60000',
					fills: [{ tradeId: 1, price: '60000', qty: '0.001', commission: '0.000001', commissionAsset: 'BTC' }],
				}],
			};

			function spyOnWriters() {
				return {
					auditSpy: jest.spyOn(binanceOrderAuditService, 'recordMutation').mockResolvedValue({}),
					ledgerSpy: jest.spyOn(tradeLedgerService, 'recordOrderFills').mockResolvedValue({}),
					bracketStorageSpy: jest.spyOn(bracketOrderStorageService, 'recordOrderList').mockResolvedValue({
						orderListId: 77,
						terminal: false,
						request: { origin: 'admin_alert', alertId: 'alert-77', setupType: 'breakout' },
					}),
					getBracketSpy: jest.spyOn(bracketOrderStorageService, 'getBracketOrder').mockResolvedValue({
						request: { origin: 'admin_alert', alertId: 'alert-77', setupType: 'breakout' },
					}),
				};
			}

			function restoreWriters(spies) {
				Object.values(spies).forEach((spy) => spy.mockRestore());
			}

			function expectZeroStateChangingCalls(spies) {
				expect(spies.bracketStorageSpy).not.toHaveBeenCalled();
				expect(spies.getBracketSpy).not.toHaveBeenCalled();
				expect(spies.auditSpy).not.toHaveBeenCalled();
				expect(spies.ledgerSpy).not.toHaveBeenCalled();
				expect(client.submitNewOrder).not.toHaveBeenCalled();
				if (client.cancelOrder) expect(client.cancelOrder).not.toHaveBeenCalled();
			}

			it('returns sanitized order-list evidence with zero persistence calls when found', async () => {
				client.getOCO = jest.fn().mockResolvedValue(orderListFixture);
				client.cancelOrder = jest.fn().mockResolvedValue({});
				const spies = spyOnWriters();
				try {
					const response = await request(server)
						.get('/api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77&mode=observation')
						.set('x-api-key', 'test-key')
						.expect(200);

					expect(client.getOCO).toHaveBeenCalledWith({ origClientOrderId: 'cb-list-77' });
					expect(response.body).toMatchObject({
						success: true,
						environment: 'testnet',
						mode: 'observation',
						reconciled: false,
						persisted: false,
						orderList: { orderListId: 77, listClientOrderId: 'cb-list-77' },
					});
					// Persisted provenance must not be invented from storage in observation mode.
					expect(response.body).not.toHaveProperty('origin');
					expect(response.body).not.toHaveProperty('alertId');
					expect(response.body).not.toHaveProperty('setupType');
					expectZeroStateChangingCalls(spies);
				} finally {
					restoreWriters(spies);
				}
			});

			it('distinguishes Binance-not-found as 404 with zero persistence calls', async () => {
				const notFound = new Error('Unknown order sent.');
				notFound.code = -2013;
				client.getOCO = jest.fn().mockRejectedValue(notFound);
				const spies = spyOnWriters();
				try {
					const response = await request(server)
						.get('/api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77&mode=observation')
						.set('x-api-key', 'test-key')
						.expect(404);

					expect(response.body).toMatchObject({
						success: false,
						code: 'ORDER_LIST_NOT_FOUND',
						mode: 'observation',
						reconciled: false,
						persisted: false,
						retryable: false,
					});
					expectZeroStateChangingCalls(spies);
				} finally {
					restoreWriters(spies);
				}
			});

			it('distinguishes status-unavailable timeout as retryable 502 with zero persistence calls', async () => {
				const timeoutError = new Error('operation timed out after 10000ms');
				timeoutError.code = 'ETIMEDOUT';
				client.getOCO = jest.fn().mockRejectedValue(timeoutError);
				const spies = spyOnWriters();
				try {
					const response = await request(server)
						.get('/api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77&mode=observation')
						.set('x-api-key', 'test-key')
						.expect(502);

					expect(response.body).toMatchObject({
						success: false,
						code: 'BINANCE_QUERY_FAILED',
						mode: 'observation',
						reconciled: false,
						persisted: false,
						retryable: true,
					});
					expectZeroStateChangingCalls(spies);
				} finally {
					restoreWriters(spies);
				}
			});

			it('rejects unrecognised mode values with 400 before touching Binance or writers', async () => {
				client.getOCO = jest.fn().mockResolvedValue(orderListFixture);
				const spies = spyOnWriters();
				try {
					const response = await request(server)
						.get('/api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77&mode=observaton')
						.set('x-api-key', 'test-key')
						.expect(400);

					expect(response.body.code).toBe('INVALID_ORDER_REQUEST');
					expect(MainClient).not.toHaveBeenCalled();
					expect(client.getOCO).not.toHaveBeenCalled();
					expectZeroStateChangingCalls(spies);
				} finally {
					restoreWriters(spies);
				}
			});

			it('rejects mode=observation combined with reconciliation=ambiguous', async () => {
				const response = await request(server)
					.get('/api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77&mode=observation&reconciliation=ambiguous')
					.set('x-api-key', 'test-key')
					.expect(400);

				expect(response.body.code).toBe('INVALID_ORDER_REQUEST');
				expect(MainClient).not.toHaveBeenCalled();
			});

			it('still requires authentication in observation mode', async () => {
				const response = await request(server)
					.get('/api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77&mode=observation')
					.expect(401);

				expect(response.body.error).toContain('Missing API key');
				expect(MainClient).not.toHaveBeenCalled();
			});
		});
	});

	describe('demo environment integration', () => {
		beforeEach(() => {
			process.env.BINANCE_TRADING_ENV = 'demo';
		});

		it('dry-run order in demo env returns environment:demo and routes to demo-api.binance.com', async () => {
			const response = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'LIMIT',
					quantity: '0.1',
					price: '100',
					dryRun: true,
				})
				.expect(200);

			expect(response.body).toMatchObject({
				success: true,
				dryRun: true,
				environment: 'demo',
			});

			expect(MainClient).toHaveBeenCalledWith(
				expect.objectContaining({ baseUrl: 'https://demo-api.binance.com' }),
				expect.any(Object),
			);
		});

		it('capabilities endpoint reports environment:demo when BINANCE_TRADING_ENV=demo', async () => {
			const response = await request(server)
				.get('/api/capabilities')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(response.body.dependencies.binanceTrading).toMatchObject({
				enabled: true,
				configured: true,
				environment: 'demo',
			});
		});
	});

	describe('Spot Demo BUY bracket protection', () => {
		const bracket = {
			symbol: 'BTCUSDT', side: 'BUY', type: 'BRACKET_LIMIT', quantity: '1.000',
			price: '100', takeProfitPrice: '110', stopPrice: '95', stopLimitPrice: '94',
			timeInForce: 'GTC', dryRun: false,
		};

		function orderList(params, {
			entryStatus = 'FILLED', entryQty = '1.000', executedQty = entryQty, exitStatus = 'NEW', exitQty = '0.999',
			listOrderStatus = 'EXECUTING', contingencyType = 'OTOCO',
		} = {}) {
			const orders = [params.workingClientOrderId, params.pendingAboveClientOrderId, params.pendingBelowClientOrderId]
				.map((clientOrderId, i) => ({ clientOrderId, orderId: 101 + i, symbol: params.symbol }));
			return {
				orderListId: 77, listClientOrderId: params.listClientOrderId, symbol: params.symbol,
				contingencyType, listOrderStatus, orders,
				orderReports: [
					{ ...orders[0], type: 'LIMIT', side: 'BUY', status: entryStatus, origQty: entryQty, executedQty },
					{ ...orders[1], type: 'LIMIT_MAKER', side: 'SELL', status: exitStatus, origQty: exitQty, executedQty: '0' },
					{ ...orders[2], type: 'STOP_LOSS_LIMIT', side: 'SELL', status: exitStatus, origQty: exitQty, executedQty: '0' },
				],
			};
		}

		const trade = (commissionAsset, commission = '0.001', qty = '1.000', id = 1) => ({
			id, qty, commission, commissionAsset, price: '100',
		});

		function postBracket(body = bracket) {
			return request(server).post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.set('Idempotency-Key', 'spot-demo-bracket-1634')
				.send(body);
		}

		function observeOrderList({ orderReports, ...list }, fills, missingOrderId, unavailableOrderId) {
			client.getOCO.mockResolvedValue(list);
			client.getOrder.mockImplementation(({ origClientOrderId }) => {
				const report = orderReports.find((item) => item.clientOrderId === origClientOrderId);
				if (report && report.orderId === unavailableOrderId) return Promise.reject(new Error('order query unavailable'));
				if (!report || report.orderId === missingOrderId) return Promise.reject({ code: -2013 });
				return Promise.resolve(report);
			});
			client.getAccountTradeList.mockResolvedValue(fills);
			return request(server).get('/api/trading/binance/orders')
				.query({ symbol: list.symbol, listClientOrderId: list.listClientOrderId, mode: 'observation' })
				.set('x-api-key', 'test-key');
		}

		beforeEach(() => {
			process.env.BINANCE_TRADING_ENV = 'demo';
			const info = exchangeInfo();
			info.symbols[0].orderTypes.push('LIMIT_MAKER', 'STOP_LOSS_LIMIT');
			Object.assign(info.symbols[0], { baseAsset: 'BTC', opoAllowed: true, otoAllowed: true, ocoAllowed: true });
			Object.assign(info.symbols[0].filters[1], { minQty: '0.001', stepSize: '0.001' });
			client.getExchangeInfo.mockResolvedValue(info);
			client.getOCO = jest.fn();
			client.getAccountTradeList = jest.fn();
			client.postPrivate = jest.fn();
			client.submitNewOrderListOTOCO = jest.fn();
			jest.spyOn(bracketOrderStorageService, 'getReservation').mockResolvedValue(null);
			jest.spyOn(bracketOrderStorageService, 'reserve').mockResolvedValue({ outcome: 'reserved', keyHash: 'a'.repeat(64) });
			jest.spyOn(bracketOrderStorageService, 'updateReservation').mockResolvedValue({});
			jest.spyOn(bracketOrderStorageService, 'recordOrderList').mockResolvedValue({});
			jest.spyOn(binanceOrderAuditService, 'recordMutation').mockResolvedValue({});
			jest.spyOn(tradeLedgerService, 'recordOrderFills').mockResolvedValue({});
		});

		afterEach(() => jest.restoreAllMocks());

		it.each([
			{ label: 'base-asset fee deducted from proceeds', fills: [trade('BTC')], exitQty: '0.999', expected: 'unknown' },
			{ label: 'base-asset fee paid from free balance', fills: [trade('BTC')], exitQty: '1.000', expected: 'unknown' },
			{ label: 'quote-asset fee', fills: [trade('USDT')], exitQty: '1.000', expected: 'protected' },
			{ label: 'third-asset fee', fills: [trade('BNB')], exitQty: '1.000', expected: 'protected' },
			{
				label: 'several fills with lot rounding',
				fills: [trade('BTC', '0.0014', '0.400'), trade('BNB', '0.001', '0.600', 2)],
				exitQty: '0.998', expected: 'unknown',
			},
		])('delegates sizing for $label and reports $expected', async ({ fills, exitQty, expected }) => {
			let params;
			client.postPrivate.mockImplementation(async (_path, orderParams) => {
				params = orderParams;
				return orderList(params, { contingencyType: 'OTO', entryStatus: 'NEW', executedQty: '0', exitStatus: 'PENDING_NEW', exitQty: '0' });
			});
			const submitted = await postBracket().expect(201);
			expect(submitted.body.orderList.protectionStatus).toBe('no_fill');
			expect(client.postPrivate).toHaveBeenCalledTimes(1);
			expect(client.postPrivate).toHaveBeenCalledWith('api/v3/orderList/opoco', expect.objectContaining({
				workingSide: 'BUY', workingQuantity: '1.000', pendingSide: 'SELL',
				pendingAboveType: 'LIMIT_MAKER', pendingBelowType: 'STOP_LOSS_LIMIT',
			}));
			expect(params).not.toHaveProperty('pendingQuantity');
			expect(MainClient).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://demo-api.binance.com' }), expect.any(Object));

			bracketOrderStorageService.recordOrderList.mockClear();
			binanceOrderAuditService.recordMutation.mockClear();
			const activeList = orderList(params, { contingencyType: 'OTO', exitQty });
			const observed = await observeOrderList(activeList, fills).expect(200);
			expect(observed.body).toMatchObject({
				mode: 'observation', persisted: false,
				orderList: { protectionStatus: expected, orderReports: [
					{ orderId: 101, fills: fills.map(({ id, ...fill }) => ({ ...fill, tradeId: id })) },
					{ orderId: 102, status: 'NEW', origQty: exitQty },
					{ orderId: 103, status: 'NEW', origQty: exitQty },
				] },
			});
			expect(client.getAccountTradeList).toHaveBeenCalledWith({ symbol: 'BTCUSDT', orderId: 101 });
			expect(bracketOrderStorageService.recordOrderList).not.toHaveBeenCalled();
			expect(binanceOrderAuditService.recordMutation).not.toHaveBeenCalled();
			expect(tradeLedgerService.recordOrderFills).not.toHaveBeenCalled();
			expect(client.postPrivate).toHaveBeenCalledTimes(1);
			expect(client.submitNewOrderListOTOCO).not.toHaveBeenCalled();
			expect(client.submitNewOrder).not.toHaveBeenCalled();
		});

		it('confirms net-sized protection when the acquired and commission asset is BNB', async () => {
			process.env.BINANCE_TRADING_ALLOWED_SYMBOLS = 'BNBUSDT';
			const info = await client.getExchangeInfo();
			Object.assign(info.symbols[0], { symbol: 'BNBUSDT', baseAsset: 'BNB' });
			const list = orderList({
				symbol: 'BNBUSDT', listClientOrderId: 'fixture-list', workingClientOrderId: 'fixture-entry',
				pendingAboveClientOrderId: 'fixture-profit', pendingBelowClientOrderId: 'fixture-stop',
			}, { contingencyType: 'OTO' });
			const observed = await observeOrderList(list, [trade('BNB')]).expect(200);
			expect(observed.body.orderList.protectionStatus).toBe('protected');
		});

		it.each([
			{
				label: 'legacy gross-sized rejected exits',
				status: { listOrderStatus: 'ALL_DONE', exitStatus: 'REJECTED', exitQty: '1.000' },
				fills: [trade('BTC')],
			},
			{
				label: 'working legacy exits larger than the net entry',
				status: { exitQty: '1.000' },
				fills: [trade('BTC')],
			},
			{
				label: 'working OPOCO exits amended below both lot-rounded bounds',
				status: { contingencyType: 'OTO', exitQty: '0.100' },
				fills: [trade('BTC')],
			},
			{
				label: 'partially filled entry',
				status: { entryStatus: 'PARTIALLY_FILLED', executedQty: '0.400', exitStatus: 'PENDING_NEW', exitQty: '0' },
				fills: [trade('BTC', '0.001', '0.400')],
			},
			{
				label: 'partial fill after entry cancellation',
				status: { entryStatus: 'CANCELED', executedQty: '0.400', listOrderStatus: 'ALL_DONE', exitStatus: 'CANCELED', exitQty: '0' },
				fills: [trade('BTC', '0.001', '0.400')],
			},
			{
				label: 'net notional below minimum at activation',
				status: { entryQty: '0.107', listOrderStatus: 'ALL_DONE', exitStatus: 'EXPIRED', exitQty: '0.106' },
				fills: [trade('BTC', '0.001', '0.107')],
			},
			{
				label: 'missing stop report',
				status: {},
				fills: [trade('BTC')],
				missingOrderId: 103,
			},
		])('reports $label as unprotected and retains fill evidence', async ({ status, fills, missingOrderId }) => {
			const list = orderList({
				symbol: 'BTCUSDT', listClientOrderId: 'fixture-list', workingClientOrderId: 'fixture-entry',
				pendingAboveClientOrderId: 'fixture-profit', pendingBelowClientOrderId: 'fixture-stop',
			}, status);
			const observed = await observeOrderList(list, fills, missingOrderId).expect(200);
			expect(observed.body.orderList).toMatchObject({
				protectionStatus: 'unprotected',
				listOrderStatus: list.listOrderStatus,
				orderReports: [
					{ orderId: 101, status: list.orderReports[0].status, fills: [expect.objectContaining({ commission: fills[0].commission, tradeId: 1 })] },
					{ orderId: 102, status: list.orderReports[1].status, origQty: list.orderReports[1].origQty },
					missingOrderId ? { orderId: 103 } : { orderId: 103, status: list.orderReports[2].status },
				],
			});
			expect(client.postPrivate).not.toHaveBeenCalled();
			expect(client.submitNewOrder).not.toHaveBeenCalled();
			expect(client.submitNewOrderListOTOCO).not.toHaveBeenCalled();
		});

		it.each([
			{ label: 'complete fill evidence', fills: [trade('BTC', '0.001', '0.500')] },
			{ label: 'the symbol lot filter', fills: [trade('BTC')], exchangeInfoUnavailable: true },
			{ label: 'a definitive stop order lookup', fills: [trade('BTC')], unavailableOrderId: 103 },
		])('requires $label before confirming protection', async ({ fills, exchangeInfoUnavailable, unavailableOrderId }) => {
			if (exchangeInfoUnavailable) client.getExchangeInfo.mockRejectedValue(new Error('exchangeInfo unavailable'));
			const list = orderList({
				symbol: 'BTCUSDT', listClientOrderId: 'fixture-list', workingClientOrderId: 'fixture-entry',
				pendingAboveClientOrderId: 'fixture-profit', pendingBelowClientOrderId: 'fixture-stop',
			});
			const observed = await observeOrderList(list, fills, undefined, unavailableOrderId).expect(200);
			expect(observed.body.orderList.protectionStatus).toBe('unknown');
			expect(client.postPrivate).not.toHaveBeenCalled();
		});

		it.each([
			{ label: 'missing', missingOrderId: 101 },
			{ label: 'unavailable', unavailableOrderId: 101 },
		])('reports $label entry evidence on a three-order list returned as OTO', async ({ missingOrderId, unavailableOrderId }) => {
			const list = orderList({
				symbol: 'BTCUSDT', listClientOrderId: 'fixture-list', workingClientOrderId: 'fixture-entry',
				pendingAboveClientOrderId: 'fixture-profit', pendingBelowClientOrderId: 'fixture-stop',
			}, { contingencyType: 'OTO' });
			const observed = await observeOrderList(list, [], missingOrderId, unavailableOrderId).expect(200);
			expect(observed.body.orderList.protectionStatus).toBe('unknown');
		});

		it.each([
			{ label: 'legacy net-sized', exitQty: '0.999', contingencyType: 'OTOCO', fills: [trade('BTC')], expected: 'exit_filled' },
			{ label: 'OPOCO undersized', exitQty: '0.100', contingencyType: 'OTO', fills: [trade('BTC')], expected: 'unprotected' },
			{ label: 'OPOCO net-sized with uncertain funding', exitQty: '0.999', contingencyType: 'OTO', fills: [trade('BTC')], expected: 'unknown' },
			{ label: 'OPOCO gross-sized with uncertain funding', exitQty: '1.000', contingencyType: 'OTO', fills: [trade('BTC')], expected: 'unknown' },
			{ label: 'OPOCO above both bounds', exitQty: '1.001', contingencyType: 'OTO', fills: [trade('BTC')], expected: 'unprotected' },
			{ label: 'OPOCO with a quote fee', exitQty: '1.000', contingencyType: 'OTO', fills: [trade('USDT')], expected: 'exit_filled' },
		])('reports a filled $label exit as $expected', async ({ exitQty, contingencyType, fills, expected }) => {
			const list = orderList({
				symbol: 'BTCUSDT', listClientOrderId: 'fixture-list', workingClientOrderId: 'fixture-entry',
				pendingAboveClientOrderId: 'fixture-profit', pendingBelowClientOrderId: 'fixture-stop',
			}, { listOrderStatus: 'ALL_DONE', contingencyType, exitQty });
			Object.assign(list.orderReports[1], { status: 'FILLED', executedQty: exitQty });
			list.orderReports[2].status = 'CANCELED';
			const observed = await observeOrderList(list, fills).expect(200);
			expect(observed.body.orderList.protectionStatus).toBe(expected);
		});

		it.each([
			{ label: 'working exits funded by an entry with a quote fee', feeAsset: 'USDT', expected: 'protected' },
			{ label: 'gross-sized working exits with uncertain fee funding', feeAsset: 'BTC', expected: 'unknown' },
			{ label: 'an unavailable exit read', feeAsset: 'USDT', expected: 'unknown', unavailableOrderId: 103 },
		])('persists the immediate fill observation with $label', async ({ feeAsset, expected, unavailableOrderId }) => {
			client.postPrivate.mockImplementation(async (_path, params) => {
				const list = orderList(params, { contingencyType: 'OTO', exitStatus: 'PENDING_NEW', exitQty: '0' });
				list.orderReports[0].fills = [{ ...trade(feeAsset), tradeId: 1 }];
				client.getOrder.mockImplementation(({ origClientOrderId }) => {
					const report = list.orderReports.find((item) => item.clientOrderId === origClientOrderId);
					if (report.orderId === unavailableOrderId) throw new Error('order query unavailable');
					return { ...report, status: 'NEW', origQty: '1.000' };
				});
				return list;
			});
			const response = await postBracket().expect(201);
			expect(response.body.orderList.protectionStatus).toBe(expected);
			expect(bracketOrderStorageService.recordOrderList).toHaveBeenCalledWith(expect.objectContaining({
				orderList: response.body.orderList,
			}));
		});

		it.each([
			{ label: 'a confirmed submission', ambiguous: false },
			{ label: 'a lost submission response', ambiguous: true },
		])('reconciles $label with the same key without submitting another entry', async ({ ambiguous }) => {
			client.postPrivate.mockImplementation(async (_path, params) => {
				const list = orderList(params, { listOrderStatus: 'ALL_DONE', exitStatus: 'REJECTED' });
				list.orderReports[0].fills = [{ ...trade('BTC'), tradeId: 1 }];
				client.getOCO.mockResolvedValue(list);
				if (ambiguous) throw new Error('submission response unavailable');
				return list;
			});

			const original = await postBracket().expect(ambiguous ? 503 : 201);
			if (ambiguous) {
				expect(original.body.code).toBe('BINANCE_ORDER_STATUS_UNKNOWN');
				expect(bracketOrderStorageService.updateReservation).toHaveBeenCalledWith({ keyHash: 'a'.repeat(64), state: 'AMBIGUOUS' });
			} else {
				expect(original.body.orderList.protectionStatus).toBe('unprotected');
			}
			const [reservation] = bracketOrderStorageService.reserve.mock.calls[0];
			bracketOrderStorageService.getReservation.mockResolvedValue({
				...reservation, state: ambiguous ? 'AMBIGUOUS' : 'COMPLETED', keyHash: 'a'.repeat(64),
			});
			idempotencyService.clear();
			const replayed = await postBracket().expect(201);
			expect(replayed.body.orderList.protectionStatus).toBe('unprotected');
			expect(bracketOrderStorageService.recordOrderList).toHaveBeenLastCalledWith(expect.objectContaining({
				orderList: expect.objectContaining({ protectionStatus: 'unprotected' }),
			}));
			expect(client.getOCO).toHaveBeenCalledWith({ origClientOrderId: reservation.listClientOrderId });
			expect(client.postPrivate).toHaveBeenCalledTimes(1);
			expect(client.submitNewOrderListOTOCO).not.toHaveBeenCalled();
			expect(client.submitNewOrder).not.toHaveBeenCalled();
		});

		it('rejects an unsupported symbol before reservation or submission', async () => {
			const info = exchangeInfo();
			info.symbols[0].orderTypes.push('LIMIT_MAKER', 'STOP_LOSS_LIMIT');
			client.getExchangeInfo.mockResolvedValue(info);
			const response = await postBracket().expect(400);
			expect(response.body.error).toContain('OPOCO');
			expect(bracketOrderStorageService.reserve).not.toHaveBeenCalled();
			expect(client.postPrivate).not.toHaveBeenCalled();
			expect(client.submitNewOrderListOTOCO).not.toHaveBeenCalled();
		});
	});

	describe('DELETE /api/trading/binance/orders', () => {
		it('requires operator authentication before touching Binance', async () => {
			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.send({ symbol: 'BTCUSDT', orderId: 42 })
				.expect(401);

			expect(response.body.error).toContain('Missing API key');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('fails closed when no operator authentication mechanism is configured', async () => {
			delete process.env.WEBHOOK_API_KEY;
			delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.send({ symbol: 'BTCUSDT', orderId: 42 })
				.expect(503);

			expect(response.body.code).toBe('ADMIN_AUTH_UNAVAILABLE');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('fails closed when the feature is disabled', async () => {
			process.env.ENABLE_BINANCE_TRADING = 'false';

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', orderId: 42 })
				.expect(403);

			expect(response.body.code).toBe('FEATURE_DISABLED');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('cancels a resting order via orderId and returns a sanitized response', async () => {
			client.cancelOrder = jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 42,
				clientOrderId: 'cabros-574-1',
				status: 'CANCELED',
				type: 'LIMIT',
				side: 'SELL',
				price: '60000.00000000',
				origQty: '0.00100000',
				executedQty: '0.00000000',
				secret: 'must-not-leak',
			});

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', orderId: 42 })
				.expect(200);

			expect(client.cancelOrder).toHaveBeenCalledWith({ symbol: 'BTCUSDT', orderId: 42 });
			expect(response.body).toMatchObject({
				success: true,
				cancelled: true,
				environment: 'testnet',
				order: {
					symbol: 'BTCUSDT',
					orderId: 42,
					clientOrderId: 'cabros-574-1',
					status: 'CANCELED',
				},
			});
			expect(response.body.order.secret).toBeUndefined();
		});

		it('cancels a resting order via origClientOrderId', async () => {
			client.cancelOrder = jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 99,
				clientOrderId: 'cabros-574-2',
				status: 'CANCELED',
			});

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', origClientOrderId: 'cabros-574-2' })
				.expect(200);

			expect(client.cancelOrder).toHaveBeenCalledWith({
				symbol: 'BTCUSDT',
				origClientOrderId: 'cabros-574-2',
			});
			expect(response.body.order.clientOrderId).toBe('cabros-574-2');
		});

		it('returns 404 when the order is already terminal on Binance', async () => {
			client.cancelOrder = jest.fn().mockRejectedValue({
				code: -2011,
				message: 'Unknown order sent.',
			});

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', orderId: 42 })
				.expect(404);

			expect(response.body).toMatchObject({
				success: false,
				code: 'ORDER_NOT_FOUND',
				error: 'Binance order not found',
			});
		});

		it('returns 400 when the request supplies neither orderId nor origClientOrderId', async () => {
			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT' })
				.expect(400);

			expect(response.body.code).toBe('INVALID_ORDER_REQUEST');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('returns 400 when the request supplies both orderId and origClientOrderId', async () => {
			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', orderId: 42, origClientOrderId: 'cabros-574-both' })
				.expect(400);

			expect(response.body.code).toBe('INVALID_ORDER_REQUEST');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('returns 400 when the symbol is not in the configured allow-list', async () => {
			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'ETHUSDT', orderId: 42 })
				.expect(400);

			expect(response.body.error).toContain('not allowed for Binance trading');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('returns 502 when the Binance provider fails transiently', async () => {
			client.cancelOrder = jest.fn().mockRejectedValue(new Error('ETIMEDOUT'));

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', orderId: 42 })
				.expect(502);

			expect(response.body.code).toBe('BINANCE_QUERY_FAILED');
		});
	});

	describe('audit logging for Binance mutations', () => {
		let recordMutationSpy;

		beforeEach(() => {
			recordMutationSpy = jest.spyOn(binanceOrderAuditService, 'recordMutation').mockResolvedValue({});
		});

		afterEach(() => {
			recordMutationSpy.mockRestore();
		});

		it('records an audit log for live order placement', async () => {
			client.getAvgPrice = jest.fn().mockResolvedValue({ price: '50000.00' });
			client.submitNewOrder = jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 991,
				clientOrderId: 'cabros-audit-live',
				transactTime: 1710000000000,
				price: '0.00000000',
				origQty: '0.00500000',
				executedQty: '0.00500000',
				cummulativeQuoteQty: '250.00000000',
				status: 'FILLED',
				timeInForce: 'GTC',
				type: 'MARKET',
				side: 'BUY',
			});

			const response = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					quantity: 0.005,
					clientOrderId: 'cabros-audit-live',
					dryRun: false,
				})
				.expect(201);

			expect(response.body.success).toBe(true);
			expect(recordMutationSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'PLACE',
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					status: 'FILLED',
					binanceOrderId: 991,
				}),
			);
		});

		it('records an audit log for dry-run order placement', async () => {
			const response = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'LIMIT',
					quantity: '0.005',
					price: '50000',
					dryRun: true,
				})
				.expect(200);

			expect(response.body.dryRun).toBe(true);
			expect(recordMutationSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'PLACE',
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'LIMIT',
					dryRun: true,
					status: 'dry_run',
				}),
			);
		});

		it('records an audit log for order rejection', async () => {
			client.submitNewOrder = jest.fn().mockRejectedValue(new Error('MIN_NOTIONAL'));

			const response = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					quantity: '0.00001',
					dryRun: false,
				})
				.expect(400);

			expect(response.body.success).toBe(false);
			expect(recordMutationSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'PLACE',
					symbol: 'BTCUSDT',
					status: expect.stringMatching(/rejected|MIN_NOTIONAL/i),
				}),
			);
		});

		it('records an audit log for order query reconciliation', async () => {
			client.getOrder = jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 101,
				clientOrderId: 'cabros-reconcile-1',
				price: '50000.00000000',
				origQty: '0.00500000',
				executedQty: '0.00500000',
				cummulativeQuoteQty: '250.00000000',
				status: 'FILLED',
				timeInForce: 'GTC',
				type: 'LIMIT',
				side: 'BUY',
			});

			const response = await request(server)
				.get('/api/trading/binance/orders?symbol=BTCUSDT&orderId=101')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(recordMutationSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'RECONCILE',
					symbol: 'BTCUSDT',
					status: 'confirmed',
					binanceOrderId: 101,
				}),
			);
		});

		it('records an audit log for order cancellation', async () => {
			client.cancelOrder = jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 42,
				origClientOrderId: 'cabros-cancel-audit',
				clientOrderId: 'cancel-client-order',
				price: '50000.00000000',
				origQty: '0.00500000',
				executedQty: '0.00000000',
				cummulativeQuoteQty: '0.00000000',
				status: 'CANCELED',
				timeInForce: 'GTC',
				type: 'LIMIT',
				side: 'BUY',
			});

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', orderId: 42 })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(recordMutationSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'CANCEL',
					symbol: 'BTCUSDT',
					status: 'CANCELED',
					binanceOrderId: 42,
					clientOrderId: 'cancel-client-order',
				}),
			);
		});

		it('records clientOrderId and normalized rejected status on cancel rejection', async () => {
			client.cancelOrder = jest.fn().mockRejectedValue({
				code: -2011,
				message: 'Unknown order sent.',
			});

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', origClientOrderId: 'my-client-order-123' })
				.expect(404);

			expect(response.body.success).toBe(false);
			expect(recordMutationSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'CANCEL',
					symbol: 'BTCUSDT',
					status: 'rejected',
					errorCode: 'ORDER_NOT_FOUND',
					clientOrderId: 'my-client-order-123',
				}),
			);
		});

		it('records clientOrderId when using clientOrderId property alias in cancel request', async () => {
			client.cancelOrder = jest.fn().mockRejectedValue({
				code: -2011,
				message: 'Unknown order sent.',
			});

			const response = await request(server)
				.delete('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', clientOrderId: 'my-alias-order-456' })
				.expect(404);

			expect(response.body.success).toBe(false);
			expect(recordMutationSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'CANCEL',
					symbol: 'BTCUSDT',
					status: 'rejected',
					errorCode: 'ORDER_NOT_FOUND',
					clientOrderId: 'my-alias-order-456',
				}),
			);
		});

		it('fails open without failing the order when audit logging rejects', async () => {
			recordMutationSpy.mockRejectedValue(new Error('Firestore unavailable'));
			client.getAvgPrice = jest.fn().mockResolvedValue({ price: '50000.00' });
			client.submitNewOrder = jest.fn().mockResolvedValue({
				symbol: 'BTCUSDT',
				orderId: 992,
				clientOrderId: 'cabros-audit-failopen',
				transactTime: 1710000000000,
				price: '0.00000000',
				origQty: '0.00500000',
				executedQty: '0.00500000',
				cummulativeQuoteQty: '250.00000000',
				status: 'FILLED',
				timeInForce: 'GTC',
				type: 'MARKET',
				side: 'BUY',
			});

			const response = await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					quantity: 0.005,
					clientOrderId: 'cabros-audit-failopen',
					dryRun: false,
				})
				.expect(201);

			expect(response.body.success).toBe(true);
			expect(response.body.order.orderId).toBe(992);
		});
	});

	describe('GET /api/trading/binance/orders/audit', () => {
		it('returns 403 FEATURE_DISABLED when binanceOrderAuditService is disabled', async () => {
			const isEnabledSpy = jest.spyOn(binanceOrderAuditService, 'isEnabled').mockReturnValue(false);

			const response = await request(server)
				.get('/api/trading/binance/orders/audit')
				.set('x-api-key', 'test-key')
				.expect(403);

			expect(response.body).toEqual(expect.objectContaining({
				success: false,
				error: 'Binance order audit trail is disabled',
				code: 'FEATURE_DISABLED',
			}));
			expect(response.body).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));

			isEnabledSpy.mockRestore();
		});

		it('returns 503 STORAGE_UNAVAILABLE when binanceOrderAuditService is enabled but not configured', async () => {
			const isEnabledSpy = jest.spyOn(binanceOrderAuditService, 'isEnabled').mockReturnValue(true);
			const isConfiguredSpy = jest.spyOn(binanceOrderAuditService, 'isConfigured').mockReturnValue(false);

			const response = await request(server)
				.get('/api/trading/binance/orders/audit')
				.set('x-api-key', 'test-key')
				.expect(503);

			expect(response.body).toEqual(expect.objectContaining({
				success: false,
				error: 'Binance order audit trail is enabled but Firestore is not configured',
				code: 'STORAGE_UNAVAILABLE',
			}));
			expect(response.body).toEqual(expect.objectContaining({
				success: false,
				retryable: true,
				requestId: expect.any(String),
			}));

			isEnabledSpy.mockRestore();
			isConfiguredSpy.mockRestore();
		});

		it('returns 400 INVALID_REQUEST when from date is malformed', async () => {
			const isEnabledSpy = jest.spyOn(binanceOrderAuditService, 'isEnabled').mockReturnValue(true);
			const isConfiguredSpy = jest.spyOn(binanceOrderAuditService, 'isConfigured').mockReturnValue(true);

			const response = await request(server)
				.get('/api/trading/binance/orders/audit?from=invalid-date')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(response.body.code).toBe('INVALID_REQUEST');

			isEnabledSpy.mockRestore();
			isConfiguredSpy.mockRestore();
		});

		it('returns 200 with records, audit, and pagination when enabled and configured', async () => {
			const isEnabledSpy = jest.spyOn(binanceOrderAuditService, 'isEnabled').mockReturnValue(true);
			const isConfiguredSpy = jest.spyOn(binanceOrderAuditService, 'isConfigured').mockReturnValue(true);
			const listAuditRecordsSpy = jest.spyOn(binanceOrderAuditService, 'listAuditRecords').mockResolvedValue({
				records: [
					{
						id: 'audit-event-1',
						orderId: 'audit-event-1',
						symbol: 'BTCUSDT',
						side: 'BUY',
						type: 'LIMIT',
						status: 'dry_run',
						dryRun: true,
						timestamp: '2026-09-10T12:00:00.000Z',
					},
				],
				hasMore: false,
				nextBefore: null,
			});

			const response = await request(server)
				.get('/api/trading/binance/orders/audit?symbol=BTCUSDT&status=dry_run&limit=25')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.records).toHaveLength(1);
			expect(response.body.audit).toHaveLength(1);
			expect(response.body.records[0].symbol).toBe('BTCUSDT');
			expect(response.body.pagination).toEqual({
				hasMore: false,
				limit: 25,
				nextBefore: null,
				scanTruncated: false,
			});
			expect(listAuditRecordsSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					symbol: 'BTCUSDT',
					status: 'dry_run',
					limit: 25,
					signal: expect.anything(),
				}),
			);
			const callArg = listAuditRecordsSpy.mock.calls[0][0];
			expect(callArg.signal).toBeDefined();
			expect(typeof callArg.signal?.aborted).toBe('boolean');

			isEnabledSpy.mockRestore();
			isConfiguredSpy.mockRestore();
			listAuditRecordsSpy.mockRestore();
		});

		it('forwards req.requestDeadlineSignal to listAuditRecords and handles abort', async () => {
			const isEnabledSpy = jest.spyOn(binanceOrderAuditService, 'isEnabled').mockReturnValue(true);
			const isConfiguredSpy = jest.spyOn(binanceOrderAuditService, 'isConfigured').mockReturnValue(true);

			const customSignal = new AbortController().signal;
			const listAuditRecordsSpy = jest.spyOn(binanceOrderAuditService, 'listAuditRecords').mockResolvedValue({
				records: [],
				hasMore: false,
				nextBefore: null,
			});

			const customApp = express();
			customApp.use((req, res, next) => {
				req.requestDeadlineSignal = customSignal;
				next();
			});
			customApp.use('/api', getRoutes(null));

			await request(customApp)
				.get('/api/trading/binance/orders/audit?symbol=BTCUSDT&limit=10')
				.set('x-api-key', 'test-key')
				.expect(200);

			const callArg = listAuditRecordsSpy.mock.calls[0][0];
			expect(callArg.signal === customSignal).toBe(true);

			isEnabledSpy.mockRestore();
			isConfiguredSpy.mockRestore();
			listAuditRecordsSpy.mockRestore();
		});

		it('returns 400 INVALID_REQUEST when limit is out of range or not an integer', async () => {
			const isEnabledSpy = jest.spyOn(binanceOrderAuditService, 'isEnabled').mockReturnValue(true);
			const isConfiguredSpy = jest.spyOn(binanceOrderAuditService, 'isConfigured').mockReturnValue(true);

			const resTooHigh = await request(server)
				.get('/api/trading/binance/orders/audit?limit=101')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(resTooHigh.body).toEqual(expect.objectContaining({
				success: false,
				error: 'limit must be an integer between 1 and 100',
				code: 'INVALID_REQUEST',
			}));
			expect(resTooHigh.body).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));

			const resTooLow = await request(server)
				.get('/api/trading/binance/orders/audit?limit=0')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(resTooLow.body.code).toBe('INVALID_REQUEST');

			const resInvalid = await request(server)
				.get('/api/trading/binance/orders/audit?limit=abc')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(resInvalid.body.code).toBe('INVALID_REQUEST');

			isEnabledSpy.mockRestore();
			isConfiguredSpy.mockRestore();
		});

		it('records clientOrderId and execution fields on ambiguous order submission audit mutation', async () => {
			const recordMutationSpy = jest.spyOn(binanceOrderAuditService, 'recordMutation').mockResolvedValue(null);

			client.getOrder.mockRejectedValue(new Error('Order not found'));
			const timeoutError = new Error('Socket timed out');
			timeoutError.code = 'ECONNRESET';
			client.submitNewOrder.mockRejectedValue(timeoutError);

			await request(server)
				.post('/api/trading/binance/orders')
				.set('x-api-key', 'test-key')
				.set('idempotency-key', 'audit-ambiguous-test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'LIMIT',
					quantity: 0.1,
					price: 100,
					timeInForce: 'GTC',
					dryRun: false,
				})
				.expect(503);

			expect(recordMutationSpy).toHaveBeenCalledWith(expect.objectContaining({
				action: 'PLACE',
				symbol: 'BTCUSDT',
				status: 'ambiguous',
				errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
				clientOrderId: expect.stringMatching(/^cb_/),
				timeInForce: 'GTC',
			}));

			recordMutationSpy.mockRestore();
		});
	});

	describe('POST /api/trading/binance/orders/preview', () => {
		it('requires authentication before generating a preview', async () => {
			const response = await request(server)
				.post('/api/trading/binance/orders/preview')
				.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.1 })
				.expect(401);

			expect(response.body.error).toContain('Missing API key');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('fails closed when the feature is disabled', async () => {
			process.env.ENABLE_BINANCE_TRADING = 'false';

			const response = await request(server)
				.post('/api/trading/binance/orders/preview')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.1 })
				.expect(403);

			expect(response.body.code).toBe('FEATURE_DISABLED');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('returns a preview without touching submitNewOrder', async () => {
			client.depth = jest.fn().mockResolvedValue({
				asks: [
					['100.10', '5'],
				],
				limit: 20,
			});

			const response = await request(server)
				.post('/api/trading/binance/orders/preview')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.1, maxSlippageBps: 75 })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.preview).toBe(true);
			expect(response.body.order.symbol).toBe('BTCUSDT');
			expect(response.body.adjustedQuantity).toBe('0.1');
			expect(response.body.feeEstimate.appliedFeeBps).toBe(10);
			expect(response.body.depthSnapshot.available).toBe(true);
			expect(client.submitNewOrder).not.toHaveBeenCalled();
		});

		it('rejects contingent previews before querying Binance', async () => {
			const response = await request(server)
				.post('/api/trading/binance/orders/preview')
				.set('x-api-key', 'test-key')
				.send({
					symbol: 'BTCUSDT',
					side: 'SELL',
					type: 'STOP_LOSS_LIMIT',
					quantity: '0.01',
					price: '57900',
					stopPrice: '58000',
					timeInForce: 'GTC',
				})
				.expect(400);

			expect(response.body).toMatchObject({
				success: false,
				preview: true,
				code: 'INVALID_ORDER_REQUEST',
				error: 'Preview supports only MARKET and LIMIT orders',
			});
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('rejects preview with 400 when the order does not match the LOT_SIZE filter', async () => {
			const response = await request(server)
				.post('/api/trading/binance/orders/preview')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: 0.00015, price: 100 })
				.expect(400);

			expect(response.body.success).toBe(false);
			expect(response.body.preview).toBe(true);
			expect(response.body.code).toBe('INVALID_ORDER_REQUEST');
		});

		it('rejects preview with 403 when the order exceeds the configured maximum notional', async () => {
			client.getAvgPrice = jest.fn().mockResolvedValue({ price: '5000' });

			const response = await request(server)
				.post('/api/trading/binance/orders/preview')
				.set('x-api-key', 'test-key')
				.send({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.5 })
				.expect(403);

			expect(response.body.code).toBe('MAX_NOTIONAL_EXCEEDED');
		});
	});

	describe('GET /api/trading/binance/account/balances', () => {
		it('requires authentication before querying balances', async () => {
			const response = await request(server)
				.get('/api/trading/binance/account/balances')
				.expect(401);

			expect(response.body.error).toContain('Missing API key');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('fails closed when no authentication mechanism is configured', async () => {
			delete process.env.WEBHOOK_API_KEY;
			delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;

			const response = await request(server)
				.get('/api/trading/binance/account/balances')
				.set('x-api-key', 'test-key')
				.expect(503);

			expect(response.body.code).toBe('ADMIN_AUTH_UNAVAILABLE');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('fails closed when the feature is disabled', async () => {
			process.env.ENABLE_BINANCE_TRADING = 'false';

			const response = await request(server)
				.get('/api/trading/binance/account/balances')
				.set('x-api-key', 'test-key')
				.expect(403);

			expect(response.body.code).toBe('FEATURE_DISABLED');
			expect(MainClient).not.toHaveBeenCalled();
		});

		it('returns 200 with balances for allowed assets preserving decimal precision', async () => {
			client.getAccountInformation = jest.fn().mockResolvedValue({
				accountType: 'SPOT',
				balances: [
					{ asset: 'BTC', free: '1.234567890123456789', locked: '0.000000000000000000' },
					{ asset: 'USDT', free: '5000.500000000000000000', locked: '100.000000000000000000' },
					{ asset: 'DOGE', free: '99999.0', locked: '0.0' },
				],
			});

			const response = await request(server)
				.get('/api/trading/binance/account/balances?refresh=true')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.environment).toBe('testnet');
			expect(response.body.balances).toEqual([
				{ asset: 'BTC', free: '1.234567890123456789', locked: '0.000000000000000000' },
				{ asset: 'USDT', free: '5000.500000000000000000', locked: '100.000000000000000000' },
			]);
			expect(response.body.accountType).toBeUndefined();
		});

		it('supports asset filter query parameter', async () => {
			client.getAccountInformation = jest.fn().mockResolvedValue({
				balances: [
					{ asset: 'BTC', free: '1.0', locked: '0.0' },
					{ asset: 'USDT', free: '500.0', locked: '0.0' },
				],
			});

			const response = await request(server)
				.get('/api/trading/binance/account/balances?asset=BTC&refresh=true')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(response.body.balances).toHaveLength(1);
			expect(response.body.balances[0].asset).toBe('BTC');
			expect(client.getAccountInformation).toHaveBeenCalledTimes(1);
		});

		it('supports symbol filter query parameter', async () => {
			client.getAccountInformation = jest.fn().mockResolvedValue({
				balances: [
					{ asset: 'BTC', free: '1.0', locked: '0.0' },
					{ asset: 'USDT', free: '500.0', locked: '0.0' },
				],
			});

			const response = await request(server)
				.get('/api/trading/binance/account/balances?symbol=BTCUSDT&refresh=true')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(response.body.balances).toHaveLength(2);
			expect(response.body.balances.map((b) => b.asset)).toEqual(['BTC', 'USDT']);
			expect(client.getAccountInformation).toHaveBeenCalledTimes(1);
		});

		it('rejects disallowed asset with 400', async () => {
			const response = await request(server)
				.get('/api/trading/binance/account/balances?asset=DOGE')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(response.body.code).toBe('INVALID_ORDER_REQUEST');
		});

		it('rejects disallowed symbol with 400', async () => {
			const response = await request(server)
				.get('/api/trading/binance/account/balances?symbol=DOGEUSDT')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(response.body.code).toBe('INVALID_ORDER_REQUEST');
		});

		it('returns 502 when Binance returns an error or times out without leaking secrets', async () => {
			client.getAccountInformation = jest.fn().mockRejectedValue(new Error('Network timeout'));

			const response = await request(server)
				.get('/api/trading/binance/account/balances?refresh=true')
				.set('x-api-key', 'test-key')
				.expect(502);

			expect(response.body.code).toBe('BINANCE_BALANCE_QUERY_FAILED');
			expect(JSON.stringify(response.body)).not.toContain('fake-key');
			expect(JSON.stringify(response.body)).not.toContain('fake-secret');
		});

		it('returns 502 when the Binance account call exceeds the configured request timeout', async () => {
			process.env.BINANCE_TRADING_TIMEOUT_MS = '1';
			client.getAccountInformation = jest.fn().mockReturnValue(new Promise(() => {}));

			const response = await request(server)
				.get('/api/trading/binance/account/balances?refresh=true')
				.set('x-api-key', 'test-key')
				.expect(502);

			expect(response.body.code).toBe('BINANCE_BALANCE_QUERY_FAILED');
			expect(JSON.stringify(response.body)).not.toContain('fake-key');
			expect(JSON.stringify(response.body)).not.toContain('fake-secret');
		});
	});
});

describe('Binance runtime kill-switch API', () => {
	let app;
	let server;
	let savedEnv;

	beforeEach(async () => {
		savedEnv = saveEnv();
		configureTrading();
		idempotencyService.clear();
		mockTradingControl.paused = false;
		mockTradingControl.unavailable = false;
		mockTradingControl.pausedBy = null;
		mockTradingControl.pausedAt = null;
		mockTradingControl.pausedReason = null;
		app = express();
		app.use(express.json());
		app.use('/api', getRoutes(null));
		server = await startTestServer(app);
	});

	afterEach(async () => {
		await closeTestServer(server);
		restoreEnv(savedEnv);
		mockTradingControl.paused = false;
		mockTradingControl.unavailable = false;
		mockTradingControl.pausedBy = null;
		mockTradingControl.pausedAt = null;
		mockTradingControl.pausedReason = null;
	});

	it('blocks live orders with 503 TRADING_PAUSED when paused', async () => {
		mockTradingControl.paused = true;
		mockTradingControl.pausedBy = 'incident-commander';
		mockTradingControl.pausedReason = 'suspected credential leak';
		mockTradingControl.pausedAt = '2026-08-30T12:00:00Z';

		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				quoteOrderQty: 50,
				dryRun: false,
			})
			.expect(503);

		expect(response.body).toMatchObject({
			success: false,
			code: 'TRADING_PAUSED',
		});
		expect(response.body.error).toContain('paused');
		expect(MainClient).not.toHaveBeenCalled();
	});

	it('blocks dryRun orders with 503 TRADING_PAUSED when paused', async () => {
		mockTradingControl.paused = true;
		mockTradingControl.pausedBy = 'incident-commander';

		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				quoteOrderQty: 50,
				dryRun: true,
			})
			.expect(503);

		expect(response.body).toMatchObject({
			success: false,
			code: 'TRADING_PAUSED',
		});
	});

	it('fails closed with 503 TRADING_PAUSED when the pause state is unavailable', async () => {
		mockTradingControl.unavailable = true;

		const response = await request(server)
			.post('/api/trading/binance/orders')
			.set('x-api-key', 'test-key')
			.send({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				quoteOrderQty: 50,
				dryRun: false,
			})
			.expect(503);

		expect(response.body).toMatchObject({
			success: false,
			code: 'TRADING_PAUSED',
		});
	});

	it('requires admin operator auth to pause Binance submissions', async () => {
		await request(server)
			.post('/api/trading/binance/pause')
			.send({ reason: 'test' })
			.expect(401);
	});

	it('rejects unauthenticated callers attempting to resume', async () => {
		await request(server)
			.post('/api/trading/binance/resume')
			.send({ reason: 'test' })
			.expect(401);
	});

	it('accepts operator pause and updates the control state', async () => {
		const response = await request(server)
			.post('/api/trading/binance/pause')
			.set('x-api-key', 'test-key')
			.send({ reason: 'strategy rollback' })
			.expect(200);

		expect(response.body).toMatchObject({
			success: true,
			action: 'pause',
		});
		expect(response.body.state).toBeDefined();
	});

	it('accepts operator resume and clears the paused state', async () => {
		mockTradingControl.paused = true;
		mockTradingControl.pausedBy = 'incident-commander';
		mockTradingControl.pausedReason = 'previous incident';

		const response = await request(server)
			.post('/api/trading/binance/resume')
			.set('x-api-key', 'test-key')
			.send({ reason: 'mitigation complete' })
			.expect(200);

		expect(response.body).toMatchObject({
			success: true,
			action: 'resume',
		});
	});

	it('returns the current pause state via GET /api/trading/binance/pause', async () => {
		mockTradingControl.paused = true;
		mockTradingControl.pausedBy = 'incident-commander';
		mockTradingControl.pausedReason = 'lockdown';

		const response = await request(server)
			.get('/api/trading/binance/pause')
			.set('x-api-key', 'test-key')
			.expect(200);

		expect(response.body).toMatchObject({
			success: true,
			state: {
				paused: true,
				pausedBy: 'incident-commander',
				pausedReason: 'lockdown',
				blocked: true,
				effectiveState: 'paused',
				unavailableReason: null,
			},
		});
	});

	it('reports a read timeout as blocked without exposing backend details', async () => {
		mockTradingControl.unavailable = true;
		const response = await request(server)
			.get('/api/trading/binance/pause')
			.set('x-api-key', 'test-key')
			.expect(200);
		expect(response.body.state).toMatchObject({
			paused: false, unavailable: true, blocked: true,
			effectiveState: 'unavailable', unavailableReason: 'read_timeout',
		});
	});

	it('rejects non-string or >280-char reason on pause/resume with 400 INVALID_CONTROL_REQUEST', async () => {
		const nonStringPause = await request(server)
			.post('/api/trading/binance/pause')
			.set('x-api-key', 'test-key')
			.send({ reason: 123 })
			.expect(400);

		expect(nonStringPause.body).toMatchObject({
			success: false,
			code: 'INVALID_CONTROL_REQUEST',
		});

		const overlongResume = await request(server)
			.post('/api/trading/binance/resume')
			.set('x-api-key', 'test-key')
			.send({ reason: 'x'.repeat(281) })
			.expect(400);

		expect(overlongResume.body).toMatchObject({
			success: false,
			code: 'INVALID_CONTROL_REQUEST',
		});
	});

	it('reports ready: false and status: unavailable on GET /api/status when control state is unavailable', async () => {
		mockTradingControl.unavailable = true;

		const response = await request(server)
			.get('/api/status')
			.set('x-api-key', 'test-key')
			.expect(200);

		expect(response.body.dependencies.binanceTrading).toMatchObject({
			enabled: true,
			configured: true,
			ready: false,
			status: 'unavailable',
			paused: false,
			unavailable: true,
			blocked: true,
		});
	});
});
