'use strict';

// Issue #1605 — isolated USDⓈ-M sandbox adapter for protected shorts.
// Everything is driven through injected client/storage doubles: no network and
// no Spot order service is ever constructed by these tests.

const crypto = require('crypto');

const {
	FuturesSandboxRequestError,
	FuturesSandboxServiceError,
	SANDBOX_BASE_URL,
	SANDBOX_HOST,
	createBinanceFuturesSandboxAdapter,
	binanceFuturesSandboxAdapter,
} = require('../../src/services/trading/BinanceFuturesSandboxAdapter');
const { binanceOrderService } = require('../../src/services/trading/BinanceOrderService');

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
];

function hash(value) {
	return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function seedValidEnv() {
	for (const key of ENV_KEYS) delete process.env[key];
	process.env.ENABLE_BINANCE_FUTURES_SANDBOX = 'true';
	process.env.BINANCE_FUTURES_SANDBOX_API_KEY = 'sandbox-only-key';
	process.env.BINANCE_FUTURES_SANDBOX_API_SECRET = 'sandbox-only-secret';
	process.env.BINANCE_FUTURES_SANDBOX_SYMBOL = 'BTCUSDT';
	process.env.BINANCE_FUTURES_SANDBOX_MAX_NOTIONAL = '1000';
	process.env.BINANCE_FUTURES_SANDBOX_TIMEOUT_MS = '1000';
}

function createMemoryStorage(overrides = {}) {
	const reservations = new Map();
	const storage = {
		reservations,
		reserve: jest.fn(async ({ idempotencyKey, fingerprint, clientOrderId, symbol, action }) => {
			const keyHash = hash(idempotencyKey);
			if (reservations.has(keyHash)) {
				const existing = reservations.get(keyHash);
				if (existing.fingerprint !== fingerprint) {
					const err = new Error('conflict');
					err.code = 'FUTURES_IDEMPOTENCY_CONFLICT';
					err.statusCode = 409;
					throw err;
				}
				return { outcome: 'existing', existingState: existing.state, ...existing, keyHash };
			}
			const reservation = { keyHash, fingerprint, clientOrderId, symbol, action, state: 'RESERVED' };
			reservations.set(keyHash, reservation);
			return { outcome: 'reserved', ...reservation };
		}),
		updateReservation: jest.fn(async ({ keyHash, state, orderId }) => {
			const existing = reservations.get(keyHash) || {};
			reservations.set(keyHash, { ...existing, state, ...(orderId ? { orderId } : {}) });
			return { state };
		}),
		listAmbiguous: jest.fn(async () => {
			const rows = [...reservations.values()].filter((r) => r.state === 'AMBIGUOUS');
			return { success: true, reservations: rows, count: rows.length, ambiguousCount: rows.length };
		}),
		resolveAmbiguous: jest.fn(async (id, { resolvedAs }) => ({ outcome: 'resolved', reservation: { keyHash: id, state: resolvedAs } })),
	};
	return Object.assign(storage, overrides);
}

function createFakeClient(options = {}) {
	const submittedOrders = options.submittedOrders || new Map();
	const state = {
		positionAmt: options.positionAmt || '0',
		marginType: options.marginType || 'ISOLATED',
		leverage: options.leverage === undefined ? '1' : String(options.leverage),
		markPrice: options.markPrice || '50000',
		entryPrice: options.entryPrice || '0',
		liquidationPrice: options.liquidationPrice || '0',
		unrealizedProfit: options.unrealizedProfit || '0',
		positionSide: 'BOTH',
	};
	const openOrders = [];
	const client = {
		getExchangeInfo: jest.fn(async () => ({
			symbols: [Object.assign({
				symbol: 'BTCUSDT',
				status: 'TRADING',
				contractType: 'PERPETUAL',
				quoteAsset: 'USDT',
			}, options.symbolInfo || {})],
		})),
		getCurrentPositionMode: jest.fn(async () => ({ dualSidePosition: options.dualSidePosition === true })),
		getPositions: jest.fn(async () => [{ symbol: 'BTCUSDT', ...state }]),
		getAllOpenOrders: jest.fn(async () => openOrders),
		getIncomeHistory: jest.fn(async () => [
			{ incomeType: 'REALIZED_PNL', income: '12.5' },
			{ incomeType: 'FEE', income: '-0.25' },
			{ incomeType: 'FUNDING_FEE', income: '-0.05' },
		]),
		getFundingRates: jest.fn(async () => [{ fundingRate: '0.0001' }]),
		getOrder: jest.fn(async ({ origClientOrderId }) => {
			const submitted = submittedOrders.get(origClientOrderId);
			if (!submitted) {
				const err = new Error('Unknown order sent');
				err.code = -2013;
				throw err;
			}
			return submitted;
		}),
		submitNewOrder: jest.fn(async (params) => {
			const order = {
				orderId: nextOrderId++,
				clientOrderId: params.newClientOrderId,
				origClientOrderId: params.newClientOrderId,
				symbol: params.symbol,
				side: params.side,
				type: params.type,
				status: (options.executedQty !== undefined && options.executedQty !== params.quantity) ? 'PARTIALLY_FILLED' : 'FILLED',
				origQty: String(params.quantity),
				executedQty: String(options.executedQty ?? params.quantity),
				price: params.price,
				stopPrice: params.stopPrice,
				reduceOnly: params.reduceOnly,
				positionSide: params.positionSide,
			};
			submittedOrders.set(params.newClientOrderId, order);
			if (params.type === 'STOP_MARKET') {
				openOrders.push(order);
			} else if (params.side === 'SELL' && !params.reduceOnly) {
				state.positionAmt = `-${params.quantity}`;
				state.entryPrice = params.price || '50000';
				state.liquidationPrice = '46000';
			} else if (params.side === 'BUY' && params.reduceOnly) {
				state.positionAmt = '0';
			}
			return order;
		}),
		cancelOrder: jest.fn(async ({ orderId }) => {
			const idx = openOrders.findIndex((o) => o.orderId === orderId);
			if (idx >= 0) openOrders.splice(idx, 1);
			return { orderId, status: 'CANCELED' };
		}),
	};
	let nextOrderId = 1000;
	if (options.submitError) client.submitNewOrder.mockRejectedValueOnce(options.submitError);
	if (options.getPositionsError) client.getPositions.mockRejectedValueOnce(options.getPositionsError);
	return { client, state, openOrders, submittedOrders };
}

function createAdapter(options = {}) {
	const fake = createFakeClient({ ...(options.client || {}), submittedOrders: options.submittedOrders });
	const storage = createMemoryStorage(options.storage || {});
	const adapter = createBinanceFuturesSandboxAdapter({
		createClient: () => fake.client,
		storageService: storage,
	});
	return { adapter, storage, ...fake };
}

async function expectFuturesError(promise, code, ErrorClass) {
	try {
		await promise;
		throw new Error('expected rejection');
	} catch (error) {
		expect(error).toBeInstanceOf(ErrorClass);
		expect(error.code).toBe(code);
	}
}

describe('Binance USDⓈ-M sandbox adapter (issue #1605)', () => {
	beforeEach(() => {
		seedValidEnv();
		jest.spyOn(console, 'warn').mockImplementation(() => {});
		jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		for (const key of ENV_KEYS) delete process.env[key];
		jest.restoreAllMocks();
	});

	describe('sandbox-only enforcement and fail-closed validation', () => {
		it('is off by default and never creates a client or durable reservation when disabled', async () => {
			delete process.env.ENABLE_BINANCE_FUTURES_SANDBOX;
			const createClient = jest.fn();
			const storage = createMemoryStorage();
			const adapter = createBinanceFuturesSandboxAdapter({ createClient, storageService: storage });
			expect(adapter.getStatus()).toMatchObject({ enabled: false, status: 'disabled', sandbox: true, automationEnabled: false });
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'k1' }),
				'FUTURES_SANDBOX_DISABLED',
				FuturesSandboxRequestError,
			);
			expect(createClient).not.toHaveBeenCalled();
			expect(storage.reserve).not.toHaveBeenCalled();
		});

		it('uses the fixed approved sandbox host and never a production or Spot host', () => {
			expect(SANDBOX_BASE_URL).toBe('https://testnet.binancefuture.com');
			expect(SANDBOX_HOST).toBe('testnet.binancefuture.com');
			expect(SANDBOX_BASE_URL).not.toMatch(/api\.binance\.com|fapi\.binance\.com|testnet\.binance\.vision/);
			const status = binanceFuturesSandboxAdapter.getStatus();
			expect(status).toMatchObject({ host: SANDBOX_HOST, product: 'USDS_M_PERPETUAL', contractType: 'PERPETUAL', positionMode: 'one-way', marginType: 'isolated', leverage: 1, automationEnabled: false, spotRouterTouched: false });
		});

		it('fails closed on a production endpoint override', async () => {
			process.env.BINANCE_FUTURES_SANDBOX_BASE_URL = 'https://fapi.binance.com';
			const { adapter, storage } = createAdapter();
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'k2' }),
				'FUTURES_PRODUCTION_ENDPOINT_REJECTED',
				FuturesSandboxServiceError,
			);
			expect(storage.reserve).not.toHaveBeenCalled();
		});

		it('fails closed when sandbox credentials overlap the Spot pilot credentials', async () => {
			process.env.BINANCE_API_KEY = 'sandbox-only-key';
			const { adapter } = createAdapter();
			expect(adapter.getStatus().blockers).toContain('FUTURES_CREDENTIAL_CROSSOVER');
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'k3' }),
				'FUTURES_CREDENTIAL_CROSSOVER',
				FuturesSandboxServiceError,
			);
		});

		it('fails closed on COIN-M / non-USDT perpetual products', async () => {
			const { adapter } = createAdapter({ client: { symbolInfo: { quoteAsset: 'BTC', contractType: 'PERPETUAL' } } });
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }),
				'FUTURES_PRODUCT_UNSUPPORTED',
				FuturesSandboxRequestError,
			);
		});

		it('fails closed on hedge mode, cross margin, leverage above 1x and unknown position state', async () => {
			const hedge = createAdapter({ client: { dualSidePosition: true } });
			await expectFuturesError(hedge.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }), 'FUTURES_HEDGE_MODE_REJECTED', FuturesSandboxRequestError);

			const cross = createAdapter({ client: { marginType: 'CROSSED' } });
			await expectFuturesError(cross.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }), 'FUTURES_MARGIN_MODE_REJECTED', FuturesSandboxRequestError);

			const levered = createAdapter({ client: { leverage: 2 } });
			await expectFuturesError(levered.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }), 'FUTURES_LEVERAGE_REJECTED', FuturesSandboxRequestError);

			const unknown = createAdapter({ client: { getPositionsError: new Error('exchange down') } });
			await expectFuturesError(unknown.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }), 'FUTURES_POSITION_STATE_UNKNOWN', FuturesSandboxServiceError);
		});

		it('fails closed on a symbol outside the fixed BTCUSDT-only allow-list', async () => {
			process.env.BINANCE_FUTURES_SANDBOX_SYMBOL = 'ETHUSDT';
			const { adapter } = createAdapter();
			expect(adapter.getStatus().blockers).toContain('FUTURES_SYMBOL_NOT_ALLOWED');
			await expectFuturesError(adapter.getPosition(), 'FUTURES_SANDBOX_MISCONFIGURED', FuturesSandboxServiceError);
			expect(adapter.getStatus().blockers).toContain('FUTURES_SYMBOL_NOT_ALLOWED');
		});

		it('never calls the Spot order service while running a sandbox order', async () => {
			const spotSpy = jest.spyOn(binanceOrderService, 'placeOrder').mockResolvedValue({ success: true });
			const { adapter } = createAdapter();
			await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'spot-untouched' });
			expect(spotSpy).not.toHaveBeenCalled();
		});
	});

	describe('protected short rules', () => {
		it('opens a short from flat, places a reduce-only protective stop and closes back to flat', async () => {
			const { adapter, storage, client } = createAdapter();
			const opened = await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'flow-1' });
			expect(opened).toMatchObject({ success: true, sandbox: true, fill: 'FULL' });
			expect(opened.order).toMatchObject({ side: 'SELL', reduceOnly: false, positionSide: 'BOTH' });
			expect(opened.protection).toMatchObject({ status: 'protected' });
			const protectionOrder = client.submitNewOrder.mock.calls[1][0];
			expect(protectionOrder).toMatchObject({ side: 'BUY', type: 'STOP_MARKET', reduceOnly: true, positionSide: 'BOTH', stopPrice: '51000' });

			const closed = await adapter.closeShort({ dryRun: false }, { idempotencyKey: 'flow-2' });
			expect(closed.order).toMatchObject({ side: 'BUY', reduceOnly: true, positionSide: 'BOTH' });
			expect(closed.positionAfter).toMatchObject({ side: 'FLAT', quantity: '0' });
			expect([...storage.reservations.values()].map((r) => r.state)).toEqual(['COMPLETED', 'COMPLETED']);
		});

		it('refuses to open while a position exists and refuses to close or protect while flat', async () => {
			const short = createAdapter({ client: { positionAmt: '-0.01', entryPrice: '50000', liquidationPrice: '46000' } });
			await expectFuturesError(short.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }), 'FUTURES_POSITION_NOT_FLAT', FuturesSandboxRequestError);

			const flat = createAdapter();
			await expectFuturesError(flat.adapter.closeShort({ dryRun: true }), 'FUTURES_NO_SHORT_POSITION', FuturesSandboxRequestError);
			await expectFuturesError(flat.adapter.placeProtection({ stopPrice: '51000', dryRun: true }), 'FUTURES_NO_SHORT_POSITION', FuturesSandboxRequestError);
		});

		it('never lets a close exceed the owned short and never reverses it', async () => {
			const { adapter } = createAdapter({ client: { positionAmt: '-0.01' } });
			await expectFuturesError(adapter.closeShort({ quantity: '1', dryRun: true }), 'FUTURES_EXPOSURE_EXCEEDED', FuturesSandboxRequestError);
			const result = await adapter.closeShort({ quantity: '0.005', dryRun: true });
			expect(result.order).toMatchObject({ side: 'BUY', reduceOnly: true, quantity: '0.005' });
			expect(String(result.order.quantity)).not.toMatch(/^-/);
		});

		it('rejects a protective stop on the wrong side of a short', async () => {
			const { adapter } = createAdapter({ client: { positionAmt: '-0.01', entryPrice: '50000', markPrice: '50000' } });
			await expectFuturesError(adapter.placeProtection({ stopPrice: '49000', dryRun: true }), 'FUTURES_STOP_SIDE_INVALID', FuturesSandboxRequestError);
		});

		it('reports an explicit unprotected state after a partial fill and never claims protection', async () => {
			const { adapter, storage } = createAdapter({ client: { executedQty: '0.004' } });
			const result = await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'partial-1' });
			expect(result.fill).toBe('PARTIAL');
			expect(result.protection.status).toBe('unprotected');
			expect(result.requiresAttention).toBe(true);
			// The entry itself was accepted (partial), so its reservation is
			// SUBMITTED — but it must never be marked COMPLETED while unprotected.
			expect([...storage.reservations.values()][0].state).toBe('SUBMITTED');
			expect(result).not.toMatchObject({ protection: { status: 'protected' } });
		});

		it('reconciles competing reduce-only exits before submitting a close', async () => {
			const { adapter, client } = createAdapter({ client: { positionAmt: '-0.01' } });
			client.getAllOpenOrders.mockResolvedValueOnce([
				{ orderId: 77, symbol: 'BTCUSDT', side: 'BUY', reduceOnly: true, type: 'MARKET' },
				{ orderId: 78, symbol: 'BTCUSDT', side: 'SELL', reduceOnly: false, type: 'LIMIT' },
			]);
			const result = await adapter.closeShort({ dryRun: false }, { idempotencyKey: 'sibling-1' });
			expect(client.cancelOrder).toHaveBeenCalledWith({ symbol: 'BTCUSDT', orderId: 77 });
			expect(client.cancelOrder).not.toHaveBeenCalledWith(expect.objectContaining({ orderId: 78 }));
			expect(result.siblingExitsCancelled).toBe(1);
		});
	});

	describe('idempotency, reconciliation and failure paths', () => {
		it('does not reserve or submit anything on an explicit dry run', async () => {
			const { adapter, storage, client } = createAdapter();
			const result = await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }, { idempotencyKey: 'dry-1' });
			expect(result).toMatchObject({ success: true, dryRun: true, sandbox: true });
			expect(result.protection.status).toBe('not_applicable_dry_run');
			expect(client.submitNewOrder).not.toHaveBeenCalled();
			expect(storage.reserve).not.toHaveBeenCalled();
			expect(JSON.stringify(result)).not.toMatch(/apiKey|api_secret|sandbox-only-secret/);
		});

		it('deduplicates concurrent live requests with the same idempotency key', async () => {
			const { adapter, client } = createAdapter();
			const body = { quantity: '0.01', stopPrice: '51000', dryRun: false };
			const [first, second] = await Promise.all([
				adapter.openShort(body, { idempotencyKey: 'concurrent-1' }),
				adapter.openShort(body, { idempotencyKey: 'concurrent-1' }),
			]);
			const entries = client.submitNewOrder.mock.calls.filter(([params]) => params.type !== 'STOP_MARKET');
			expect(entries).toHaveLength(1);
			expect([first, second].some((r) => r.replayed === true)).toBe(true);
		});

		it('replays a durable reservation after a simulated restart without resubmitting', async () => {
			const storage = createMemoryStorage();
			const submittedOrders = new Map();
			const first = createAdapter({ storage, submittedOrders });
			await first.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'restart-1' });
			const restarted = createAdapter({ storage, submittedOrders });
			const result = await restarted.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'restart-1' });
			expect(result.replayed).toBe(true);
			expect(restarted.client.submitNewOrder).not.toHaveBeenCalled();
		});

		it('marks an uncertain submission ambiguous and refuses retry with the same key', async () => {
			const { adapter, storage } = createAdapter({ client: { submitError: Object.assign(new Error('gateway timeout'), { code: undefined }) } });
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'uncertain-1' }),
				'FUTURES_ORDER_UNCONFIRMED',
				FuturesSandboxServiceError,
			);
			expect([...storage.reservations.values()][0].state).toBe('AMBIGUOUS');
			const retry = createBinanceFuturesSandboxAdapter({
				createClient: () => createFakeClient().client,
				storageService: storage,
			});
			await expectFuturesError(
				retry.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'uncertain-1' }),
				'FUTURES_ORDER_UNCONFIRMED',
				FuturesSandboxServiceError,
			);
		});

		it('fails closed when durable reservation storage is unavailable for a live order but keeps dry run usable', async () => {
			const storage = createMemoryStorage();
			storage.reserve.mockRejectedValue(new Error('firestore down'));
			const adapter = createBinanceFuturesSandboxAdapter({
				createClient: () => createFakeClient().client,
				storageService: storage,
			});
			await expectFuturesError(adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'no-storage' }), 'FUTURES_RESERVATION_UNAVAILABLE', FuturesSandboxServiceError);
			await expect(adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true })).resolves.toMatchObject({ dryRun: true });
		});

		it('requires an idempotency key for a live order', async () => {
			const { adapter } = createAdapter();
			await expectFuturesError(adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }), 'FUTURES_IDEMPOTENCY_REQUIRED', FuturesSandboxRequestError);
		});

		it('fails closed on a definitive Binance rejection and records it on the reservation', async () => {
			const rejection = Object.assign(new Error('filter failure'), { code: -1015 });
			const { adapter, storage } = createAdapter({ client: { submitError: rejection } });
			await expectFuturesError(adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'reject-1' }), 'FUTURES_ORDER_REJECTED', FuturesSandboxRequestError);
			expect([...storage.reservations.values()][0].state).toBe('REJECTED');
		});
	});

	describe('reporting', () => {
		it('separates realized P&L from mark-to-market and exposes fees, funding and liquidation risk', async () => {
			const { adapter } = createAdapter({ client: { positionAmt: '-0.01', entryPrice: '50000', liquidationPrice: '46000', unrealizedProfit: '3.5' } });
			const report = await adapter.getPosition();
			expect(report).toMatchObject({ success: true, sandbox: true, environment: 'sandbox' });
			expect(report.position).toMatchObject({ side: 'SHORT', marginType: 'isolated', leverage: 1, liquidationRisk: 'available', unrealizedPnl: 3.5 });
			expect(report.pnl).toMatchObject({ currency: 'USDT', realized: 12.5, fees: -0.25, funding: -0.05, fundingRate: 0.0001 });
			expect(report.pnl.basis).toMatch(/realized.*unrealized/);
			expect(report.protection.status).toBe('unprotected');
			expect(JSON.stringify(report)).not.toMatch(/sandbox-only-secret|sandbox-only-key|balances|apiKey/);
		});

		it('marks liquidation risk unavailable when Binance omits the price', async () => {
			const { adapter } = createAdapter({ client: { positionAmt: '-0.01' } });
			const report = await adapter.getPosition();
			expect(report.position.liquidationRisk).toBe('unavailable');
		});
	});
});
