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
	const entryClaims = new Map();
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
		getReservation: jest.fn(async (idempotencyKey) => {
			const keyHash = hash(idempotencyKey);
			const existing = reservations.get(keyHash);
			return existing ? { existingState: existing.state, ...existing, keyHash } : null;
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
		getReservationByHash: jest.fn(async (keyHash) => {
			const existing = reservations.get(keyHash);
			return existing ? { existingState: existing.state, ...existing, keyHash } : null;
		}),
		releaseTerminalEntryClaim: jest.fn(async (keyHash) => {
			const existing = reservations.get(keyHash);
			if (!existing) return { outcome: 'not_found' };
			if (existing.action !== 'open_short' || !['SUBMITTED', 'COMPLETED'].includes(existing.state)) {
				const err = new Error('not eligible');
				err.code = 'FUTURES_RELEASE_NOT_ELIGIBLE';
				err.statusCode = 409;
				throw err;
			}
			const claim = entryClaims.get(existing.symbol);
			if (!claim) return { outcome: 'already_released' };
			if (claim.clientOrderId !== existing.clientOrderId) return { outcome: 'claim_owned_by_other' };
			entryClaims.delete(existing.symbol);
			reservations.set(keyHash, { ...existing, entryClaimReleasedAt: 'test' });
			return { outcome: 'released' };
		}),
		entryClaims,
		beginEntry: jest.fn(async ({ symbol, clientOrderId, ttlMs }) => {
			const existing = entryClaims.get(symbol);
			if (existing && existing.clientOrderId !== clientOrderId && existing.expiresAt > Date.now()) {
				const err = new Error('entry in progress');
				err.code = 'FUTURES_ENTRY_IN_PROGRESS';
				err.statusCode = 409;
				throw err;
			}
			entryClaims.set(symbol, { clientOrderId, expiresAt: Date.now() + (ttlMs || 120000) });
			return { claimed: true };
		}),
		endEntry: jest.fn(async ({ symbol, clientOrderId }) => {
			const existing = entryClaims.get(symbol);
			if (existing && (!clientOrderId || existing.clientOrderId === clientOrderId)) entryClaims.delete(symbol);
			return true;
		}),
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
	const algoOrders = [];
	const client = {
		getExchangeInfo: jest.fn(async () => ({
			symbols: [Object.assign({
				symbol: 'BTCUSDT',
				status: 'TRADING',
				contractType: 'PERPETUAL',
				quoteAsset: 'USDT',
				filters: [
					{ filterType: 'PRICE_FILTER', minPrice: '0.1', maxPrice: '1000000', tickSize: '0.1' },
					{ filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '100', stepSize: '0.001' },
				],
			}, options.symbolInfo || {})],
		})),
		getCurrentPositionMode: jest.fn(async () => ({ dualSidePosition: options.dualSidePosition === true })),
		getPositions: jest.fn(async () => [{
			symbol: 'BTCUSDT',
			...state,
			unRealizedProfit: state.unrealizedProfit,
		}]),
		getAllOpenOrders: jest.fn(async () => openOrders),
		postPrivate: jest.fn(async (url, params) => {
			if (url !== 'fapi/v1/algoOrder') throw new Error(`unexpected postPrivate ${url}`);
			const order = {
				algoId: nextAlgoId++,
				clientAlgoId: params.clientAlgoId,
				symbol: params.symbol,
				side: params.side,
				orderType: params.type,
				triggerPrice: params.triggerPrice,
				quantity: params.quantity,
				origQty: params.quantity,
				reduceOnly: params.reduceOnly,
				positionSide: params.positionSide,
				algoType: params.algoType,
			};
			algoOrders.push(order);
			submittedOrders.set(params.clientAlgoId, order);
			return order;
		}),
		getPrivate: jest.fn(async (url) => {
			if (url !== 'fapi/v1/openAlgoOrders') throw new Error(`unexpected getPrivate ${url}`);
			return algoOrders;
		}),
		deletePrivate: jest.fn(async (url, params) => {
			if (url !== 'fapi/v1/algoOrder') throw new Error(`unexpected deletePrivate ${url}`);
			const idx = algoOrders.findIndex((o) => o.algoId === params.algoId || o.clientAlgoId === params.clientAlgoId);
			if (idx >= 0) algoOrders.splice(idx, 1);
			return { success: true };
		}),
		getIncomeHistory: jest.fn(async () => [
			{ incomeType: 'REALIZED_PNL', income: '12.5' },
			{ incomeType: 'COMMISSION', income: '-0.25' },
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
				const owned = Math.abs(Number(state.positionAmt || '0'));
				const remaining = owned - Number(params.quantity || '0');
				state.positionAmt = remaining > 0 ? `-${remaining}` : '0';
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
	let nextAlgoId = 5000;
	if (options.submitError) client.submitNewOrder.mockRejectedValueOnce(options.submitError);
	if (options.getPositionsError) client.getPositions.mockRejectedValueOnce(options.getPositionsError);
	return { client, state, openOrders, algoOrders, submittedOrders };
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
			expect(opened.order.newOrderRespType).toBeUndefined();
			expect(opened.protection).toMatchObject({ status: 'protected' });
			// Protective stops go through the Algo Order API, not /fapi/v1/order.
			const algoCall = client.postPrivate.mock.calls.find(([url]) => url === 'fapi/v1/algoOrder');
			expect(algoCall).toBeDefined();
			expect(algoCall[1]).toMatchObject({ algoType: 'CONDITIONAL', side: 'BUY', type: 'STOP_MARKET', reduceOnly: true, positionSide: 'BOTH', triggerPrice: '51000' });
			// Entry/close use the futures RESULT response type, never Spot FULL.
			const entryParams = client.submitNewOrder.mock.calls[0][0];
			expect(entryParams.newOrderRespType).toBe('RESULT');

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

		it('rejects an entry stop below the limit price even when above mark', async () => {
			const { adapter } = createAdapter({ client: { markPrice: '50000' } });
			await expectFuturesError(adapter.openShort({ quantity: '0.01', price: '52000', stopPrice: '51000', dryRun: true }), 'FUTURES_STOP_SIDE_INVALID', FuturesSandboxRequestError);
		});

		it('rejects a stop with invalid price or quantity filters before entry', async () => {
			const { adapter, client } = createAdapter();
			await expect(adapter.openShort({ quantity: '0.01', stopPrice: '51000.123', dryRun: false }, { idempotencyKey: 'bad-tick' })).rejects.toMatchObject({ code: 'FUTURES_FILTER_INVALID' });
			await expect(adapter.openShort({ quantity: '0.0101', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'bad-step' })).rejects.toMatchObject({ code: 'FUTURES_FILTER_INVALID' });
			expect(client.submitNewOrder).not.toHaveBeenCalled();
		});

		it('checks the market quantity filter for the planned stop', async () => {
			const filters = [
				{ filterType: 'PRICE_FILTER', minPrice: '0.1', maxPrice: '1000000', tickSize: '0.1' },
				{ filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '100', stepSize: '0.001' },
				{ filterType: 'MARKET_LOT_SIZE', minQty: '0.02', maxQty: '100', stepSize: '0.001' },
			];
			const { adapter, client } = createAdapter({ client: { symbolInfo: { filters } } });
			await expect(adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'market-lot' })).rejects.toMatchObject({ code: 'FUTURES_FILTER_INVALID' });
			expect(client.submitNewOrder).not.toHaveBeenCalled();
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
			const { adapter, client, algoOrders } = createAdapter({ client: { positionAmt: '-0.01' } });
			algoOrders.push({
				algoId: 77, clientAlgoId: 'old-stop', symbol: 'BTCUSDT', side: 'BUY',
				orderType: 'STOP_MARKET', triggerPrice: '51000', quantity: '0.01', origQty: '0.01', reduceOnly: true,
			});
			client.getAllOpenOrders.mockResolvedValue([
				{ orderId: 78, symbol: 'BTCUSDT', side: 'SELL', reduceOnly: false, type: 'LIMIT' },
			]);
			const result = await adapter.closeShort({ dryRun: false }, { idempotencyKey: 'sibling-1' });
			expect(client.deletePrivate).toHaveBeenCalledWith('fapi/v1/algoOrder', expect.objectContaining({ algoId: 77 }));
			expect(client.cancelOrder).not.toHaveBeenCalledWith(expect.objectContaining({ orderId: 78 }));
			expect(result.siblingExitsCancelled).toBe(1);
		});

		it('does not count or cancel a non-reduce-only Algo stop', async () => {
			const { adapter, client, algoOrders } = createAdapter({ client: { positionAmt: '-0.01' } });
			algoOrders.push({ algoId: 99, symbol: 'BTCUSDT', side: 'BUY', orderType: 'STOP_MARKET', triggerPrice: '51000', quantity: '0.01', reduceOnly: false });
			const result = await adapter.closeShort({ dryRun: false }, { idempotencyKey: 'non-reduce' });
			expect(client.deletePrivate).not.toHaveBeenCalledWith('fapi/v1/algoOrder', expect.objectContaining({ algoId: 99 }));
			expect(result.siblingExitsCancelled).toBe(0);
		});

		it('restores protection for the remainder after a partial close', async () => {
			const { adapter, algoOrders } = createAdapter({ client: { positionAmt: '-0.01', entryPrice: '50000', liquidationPrice: '46000' } });
			algoOrders.push({
				algoId: 88, clientAlgoId: 'full-stop', symbol: 'BTCUSDT', side: 'BUY',
				orderType: 'STOP_MARKET', triggerPrice: '51000', quantity: '0.01', origQty: '0.01', reduceOnly: true,
			});
			const result = await adapter.closeShort({ quantity: '0.005', dryRun: false }, { idempotencyKey: 'pc1' });
			expect(result.positionAfter).toMatchObject({ side: 'SHORT' });
			expect(result.protectionRestored).toBe(true);
			expect(result.protection).toMatchObject({ status: 'protected' });
			const restored = algoOrders.find((o) => o.quantity === '0.005');
			expect(restored).toMatchObject({ triggerPrice: '51000', orderType: 'STOP_MARKET' });
		});

		it('reports unprotected when stop coverage is below the owned short', async () => {
			const { adapter } = createAdapter({ client: { positionAmt: '-0.01', entryPrice: '50000', liquidationPrice: '46000' } });
			const result = await adapter.placeProtection({ quantity: '0.001', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'ts1' });
			expect(result.protection.status).toBe('unprotected');
			expect(result.protection.reason).toMatch(/coverage/);
		});

		it('rejects a protective stop that violates the symbol PRICE_FILTER tick size before submitting', async () => {
			const { adapter, client, storage } = createAdapter({
				client: {
					symbolInfo: {
						filters: [{ filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '1000000', tickSize: '1' }, { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '100', stepSize: '0.001' }],
					},
				},
			});
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000.5', dryRun: false }, { idempotencyKey: 'tick1' }),
				'FUTURES_FILTER_INVALID',
				FuturesSandboxRequestError,
			);
			expect(client.submitNewOrder).not.toHaveBeenCalled();
			expect(client.postPrivate).not.toHaveBeenCalled();
			expect(storage.reserve).not.toHaveBeenCalled();
			// A tick-aligned stop on the same symbol still validates.
			const ok = createAdapter({
				client: {
					symbolInfo: {
						filters: [{ filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '1000000', tickSize: '1' }, { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '100', stepSize: '0.001' }],
					},
				},
			});
			await expect(ok.adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true })).resolves.toMatchObject({ dryRun: true });
		});

		it('does not count or cancel an algo stop that explicitly has reduceOnly false', async () => {
			const { adapter, client, algoOrders } = createAdapter({ client: { positionAmt: '-0.01', entryPrice: '50000', liquidationPrice: '46000' } });
			algoOrders.push({
				algoId: 99, clientAlgoId: 'unrelated-stop', symbol: 'BTCUSDT', side: 'BUY',
				type: 'STOP_MARKET', triggerPrice: '51000', quantity: '0.01', origQty: '0.01', reduceOnly: false,
			});
			const report = await adapter.getPosition();
			expect(report.protection.status).toBe('unprotected');
			const closed = await adapter.closeShort({ dryRun: false }, { idempotencyKey: 'close1' });
			expect(closed.success).toBe(true);
			expect(client.deletePrivate).not.toHaveBeenCalledWith('fapi/v1/algoOrder', expect.objectContaining({ algoId: 99 }));
		});

		it('rejects a limit entry whose mark notional exceeds the cap', async () => {
			process.env.BINANCE_FUTURES_SANDBOX_MAX_NOTIONAL = '100';
			const { adapter } = createAdapter({ client: { markPrice: '51000' } });
			await expectFuturesError(adapter.openShort({ quantity: '0.002', price: '50000', stopPrice: '52000', dryRun: true }), 'FUTURES_EXPOSURE_EXCEEDED', FuturesSandboxRequestError);
		});

		it('rejects an entry without a positive market reference even when a limit is provided', async () => {
			const { adapter } = createAdapter({ client: { markPrice: '0' } });
			await expect(adapter.openShort({ quantity: '0.01', price: '50000', stopPrice: '51000', dryRun: true })).rejects.toMatchObject({ code: 'FUTURES_EXPOSURE_UNKNOWN' });
		});

		it('allows reduce-only exits even when the grown short exceeds the entry cap', async () => {
			process.env.BINANCE_FUTURES_SANDBOX_MAX_NOTIONAL = '100';
			const { adapter } = createAdapter({ client: { positionAmt: '-0.002', entryPrice: '50000', markPrice: '51000', liquidationPrice: '46000' } });
			await expect(adapter.closeShort({ dryRun: true })).resolves.toMatchObject({ dryRun: true });
			await expect(adapter.placeProtection({ stopPrice: '52000', dryRun: true })).resolves.toMatchObject({ dryRun: true });
			const flat = createAdapter({ client: { markPrice: '51000' } });
			await expectFuturesError(flat.adapter.openShort({ quantity: '0.003', stopPrice: '52000', dryRun: true }), 'FUTURES_EXPOSURE_EXCEEDED', FuturesSandboxRequestError);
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
			// Same exchange state (short still open): the retry must reconcile
			// the durable reservation BEFORE the flat-position precondition.
			first.client.submitNewOrder.mockClear();
			const restarted = createBinanceFuturesSandboxAdapter({
				createClient: () => first.client,
				storageService: storage,
			});
			const result = await restarted.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'restart-1' });
			expect(result.replayed).toBe(true);
			expect(first.client.submitNewOrder).not.toHaveBeenCalled();
		});

		it('detects a changed timeInForce on durable retry as an idempotency conflict', async () => {
			const { adapter } = createAdapter();
			await adapter.openShort({ quantity: '0.01', price: '50000', stopPrice: '51000', timeInForce: 'GTC', dryRun: false }, { idempotencyKey: 'tif1' });
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', price: '50000', stopPrice: '51000', timeInForce: 'IOC', dryRun: false }, { idempotencyKey: 'tif1' }),
				'FUTURES_IDEMPOTENCY_CONFLICT',
				FuturesSandboxRequestError,
			);
		});

		it('serializes concurrent entries so only one short is opened', async () => {
			const { adapter, client } = createAdapter();
			const results = await Promise.allSettled([
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'r1' }),
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'r2' }),
			]);
			const fulfilled = results.filter((r) => r.status === 'fulfilled');
			const rejected = results.filter((r) => r.status === 'rejected');
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			expect(['FUTURES_POSITION_NOT_FLAT', 'FUTURES_ENTRY_IN_PROGRESS']).toContain(rejected[0].reason.code);
			const entries = client.submitNewOrder.mock.calls.filter(([params]) => params.side === 'SELL');
			expect(entries).toHaveLength(1);
		});

		it('retains a resting entry claim across replicas until the same order is terminal', async () => {
			const { adapter, client, storage } = createAdapter();
			client.submitNewOrder.mockResolvedValueOnce({ orderId: 123, status: 'NEW', executedQty: '0' });
			const body = { quantity: '0.01', price: '50000', stopPrice: '51000', dryRun: false };
			await adapter.openShort(body, { idempotencyKey: 'resting' });
			const replica = createBinanceFuturesSandboxAdapter({ createClient: () => client, storageService: storage });
			await expectFuturesError(replica.openShort(body, { idempotencyKey: 'other' }), 'FUTURES_ENTRY_IN_PROGRESS', FuturesSandboxRequestError);
			client.getOrder.mockResolvedValueOnce({ orderId: 123, status: 'CANCELED', executedQty: '0' });
			await replica.openShort(body, { idempotencyKey: 'resting' });
			expect(storage.entryClaims.has('BTCUSDT')).toBe(false);
		});

		it('retains a filled entry claim when position visibility has not caught up', async () => {
			const { adapter, client, storage } = createAdapter();
			client.submitNewOrder.mockResolvedValueOnce({ orderId: 456, status: 'FILLED', executedQty: '0.01' });
			await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'stale-position' });
			expect(storage.entryClaims.has('BTCUSDT')).toBe(true);
		});

		it('marks an uncertain submission ambiguous and refuses retry with the same key', async () => {
			const { adapter, storage } = createAdapter({ client: { submitError: Object.assign(new Error('gateway timeout'), { code: undefined }) } });
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'uncertain-1' }),
				'FUTURES_ORDER_UNCONFIRMED',
				FuturesSandboxServiceError,
			);
			expect([...storage.reservations.values()][0].state).toBe('AMBIGUOUS');
			expect(storage.entryClaims.has('BTCUSDT')).toBe(true);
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

		it('rejects a position response that omits positionAmt instead of treating it as verified flat', async () => {
			const { adapter, client } = createAdapter();
			const base = { symbol: 'BTCUSDT', marginType: 'ISOLATED', leverage: '1', markPrice: '50000', entryPrice: '0', liquidationPrice: '0', positionSide: 'BOTH' };
			client.getPositions.mockResolvedValue([{ ...base }]);
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'missing-amt' }),
				'FUTURES_POSITION_STATE_UNKNOWN',
				FuturesSandboxServiceError,
			);
			expect(client.submitNewOrder).not.toHaveBeenCalled();
			client.getPositions.mockResolvedValue([{ ...base, positionAmt: null }]);
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: true }),
				'FUTURES_POSITION_STATE_UNKNOWN',
				FuturesSandboxServiceError,
			);
		});

		it('releases a terminal filled entry claim only on operator-confirmed release while flat', async () => {
			const { adapter, client, storage, state } = createAdapter();
			client.submitNewOrder.mockResolvedValueOnce({ orderId: 789, status: 'FILLED', executedQty: '0.01' });
			await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'filled-then-closed' });
			// Automatic release stays blocked: executedQty > 0 and the position
			// reads flat, which is indistinguishable from delayed visibility.
			expect(storage.entryClaims.has('BTCUSDT')).toBe(true);
			expect(state.positionAmt).toBe('0');
			// Exchange now confirms: terminal FILLED order, flat position.
			client.getOrder.mockResolvedValue({ orderId: 789, status: 'FILLED', executedQty: '0.01' });
			const released = await adapter.releaseTerminalEntryClaim(hash('filled-then-closed'), { notes: 'operator flattened manually' });
			expect(released).toMatchObject({ outcome: 'released' });
			expect(storage.entryClaims.has('BTCUSDT')).toBe(false);
			// A subsequent entry with a fresh key is no longer blocked forever.
			const reopened = await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'after-release' });
			expect(reopened).toMatchObject({ success: true, fill: 'FULL' });
		});

		it('refuses operator release while the entry order is not terminal or a short is still open', async () => {
			const { adapter, client, storage, state } = createAdapter();
			client.submitNewOrder.mockResolvedValueOnce({ orderId: 790, status: 'FILLED', executedQty: '0.01' });
			await adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'not-yet' });
			expect(storage.entryClaims.has('BTCUSDT')).toBe(true);
			client.getOrder.mockResolvedValue({ orderId: 790, status: 'NEW', executedQty: '0' });
			await expectFuturesError(adapter.releaseTerminalEntryClaim(hash('not-yet')), 'FUTURES_RELEASE_NOT_ELIGIBLE', FuturesSandboxRequestError);
			client.getOrder.mockResolvedValue({ orderId: 790, status: 'FILLED', executedQty: '0.01' });
			state.positionAmt = '-0.01';
			await expectFuturesError(adapter.releaseTerminalEntryClaim(hash('not-yet')), 'FUTURES_RELEASE_NOT_ELIGIBLE', FuturesSandboxRequestError);
			expect(storage.entryClaims.has('BTCUSDT')).toBe(true);
			await expect(adapter.releaseTerminalEntryClaim(hash('does-not-exist'))).resolves.toMatchObject({ outcome: 'not_found' });
		});

		it('refuses operator release for an ambiguous reservation, which uses reconciliation instead', async () => {
			const { adapter, storage } = createAdapter({ client: { submitError: Object.assign(new Error('gateway timeout'), { code: undefined }) } });
			await expectFuturesError(
				adapter.openShort({ quantity: '0.01', stopPrice: '51000', dryRun: false }, { idempotencyKey: 'ambiguous-release' }),
				'FUTURES_ORDER_UNCONFIRMED',
				FuturesSandboxServiceError,
			);
			expect([...storage.reservations.values()][0].state).toBe('AMBIGUOUS');
			await expectFuturesError(adapter.releaseTerminalEntryClaim(hash('ambiguous-release')), 'FUTURES_RELEASE_NOT_ELIGIBLE', FuturesSandboxRequestError);
			expect(storage.entryClaims.has('BTCUSDT')).toBe(true);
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
