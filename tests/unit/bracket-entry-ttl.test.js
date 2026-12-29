'use strict';

const {
	STALE_ENTRY_TTL_CANCEL_REASON,
	getEntryTtlConfig,
	resolveEntryTtlMs,
	evaluateStaleEntryExpiry,
	createBracketOrderReconciler,
} = require('../../src/services/trading/BracketOrderReconciler');

const { createBinanceOrderService } = require('../../src/services/trading/BinanceOrderService');

const SAVED_ENV = { ...process.env };
const ENV_KEYS = [
	'ENABLE_BRACKET_AUTO_RECONCILE',
	'ENABLE_BINANCE_TRADING',
	'AUTO_TRADE_ENTRY_TTL_BARS',
	'AUTO_TRADE_ENTRY_TTL_MS',
	'BINANCE_TRADING_ENV',
	'BINANCE_API_KEY',
	'BINANCE_API_SECRET',
	'BINANCE_TRADING_ALLOWED_SYMBOLS',
	'BINANCE_TRADING_MAX_NOTIONAL',
];

function makeOpenBracketOrderList({
	orderListId = 42,
	listClientOrderId = 'list-ttl-1',
	symbol = 'BTCUSDT',
	workingStatus = 'NEW',
	workingExecutedQty = '0.00000000',
	workingFills = undefined,
	reportReadUnavailable = undefined,
	listOrderStatus = 'EXECUTING',
} = {}) {
	return {
		orderListId,
		listClientOrderId,
		symbol,
		contingencyType: 'OTOCO',
		listOrderStatus,
		transactionTime: 1_700_000_000_000,
		...(reportReadUnavailable !== undefined ? { reportReadUnavailable } : {}),
		orderReports: [
			{
				symbol,
				orderId: 101,
				side: 'BUY',
				type: 'LIMIT',
				status: workingStatus,
				executedQty: workingExecutedQty,
				...(workingFills !== undefined ? { fills: workingFills } : {}),
			},
			{
				symbol,
				orderId: 102,
				side: 'SELL',
				type: 'STOP_LOSS_LIMIT',
				status: 'PENDING_NEW',
				executedQty: '0.00000000',
			},
			{
				symbol,
				orderId: 103,
				side: 'SELL',
				type: 'LIMIT_MAKER',
				status: 'PENDING_NEW',
				executedQty: '0.00000000',
			},
		],
	};
}

function makeCancelledBracketOrderList({
	orderListId = 42,
	listClientOrderId = 'list-ttl-1',
	symbol = 'BTCUSDT',
	workingStatus = 'CANCELED',
	workingExecutedQty = '0.00000000',
	workingFills = undefined,
} = {}) {
	return {
		orderListId,
		listClientOrderId,
		symbol,
		contingencyType: 'OTOCO',
		listOrderStatus: 'ALL_DONE',
		transactionTime: 1_700_005_000_000,
		orderReports: [
			{
				symbol,
				orderId: 101,
				side: 'BUY',
				type: 'LIMIT',
				status: workingStatus,
				executedQty: workingExecutedQty,
				...(workingFills !== undefined ? { fills: workingFills } : {}),
			},
			{
				symbol,
				orderId: 102,
				side: 'SELL',
				type: 'STOP_LOSS_LIMIT',
				status: 'CANCELED',
				executedQty: '0.00000000',
			},
			{
				symbol,
				orderId: 103,
				side: 'SELL',
				type: 'LIMIT_MAKER',
				status: 'CANCELED',
				executedQty: '0.00000000',
			},
		],
	};
}

describe('BRACKET_LIMIT opt-in entry TTL expiry (#1647)', () => {
	beforeEach(() => {
		for (const key of ENV_KEYS) {
			delete process.env[key];
		}
	});

	afterAll(() => {
		for (const key of ENV_KEYS) {
			if (SAVED_ENV[key] === undefined) delete process.env[key];
			else process.env[key] = SAVED_ENV[key];
		}
	});

	test('getEntryTtlConfig defaults to disabled and clamps bounds', () => {
		expect(getEntryTtlConfig({})).toEqual({
			enabled: false,
			ttlBars: 0,
			ttlMs: 0,
		});
		expect(getEntryTtlConfig({ AUTO_TRADE_ENTRY_TTL_BARS: '2' })).toEqual({
			enabled: true,
			ttlBars: 2,
			ttlMs: 0,
		});
		expect(getEntryTtlConfig({ AUTO_TRADE_ENTRY_TTL_BARS: '999', AUTO_TRADE_ENTRY_TTL_MS: '60000' })).toEqual({
			enabled: true,
			ttlBars: 100,
			ttlMs: 60000,
		});
		expect(getEntryTtlConfig({ AUTO_TRADE_ENTRY_TTL_BARS: '-5' })).toEqual({
			enabled: false,
			ttlBars: 0,
			ttlMs: 0,
		});
	});

	test('resolveEntryTtlMs prefers explicit ms over bars', () => {
		expect(resolveEntryTtlMs('1h', { enabled: false, ttlBars: 2, ttlMs: 5000 })).toBe(0);
		expect(resolveEntryTtlMs('1h', { enabled: true, ttlBars: 2, ttlMs: 5000 })).toBe(5000);
		expect(resolveEntryTtlMs('1h', { enabled: true, ttlBars: 2, ttlMs: 0 })).toBe(2 * 60 * 60 * 1000);
		expect(resolveEntryTtlMs('UNKNOWN', { enabled: true, ttlBars: 2, ttlMs: 0 })).toBe(0);
	});

	test('evaluateStaleEntryExpiry enforces strict fail-closed guards', () => {
		const nowMs = 1_700_010_000_000;
		const ttlConfig = { enabled: true, ttlBars: 1, ttlMs: 0 };
		const baseRecord = {
			createdAtMs: 1_700_000_000_000,
			request: { origin: 'auto_trade', side: 'BUY', signalTimeframe: '1h' },
		};

		expect(evaluateStaleEntryExpiry({
			record: baseRecord,
			orderList: makeOpenBracketOrderList(),
			nowMs,
			ttlConfig: { enabled: false, ttlBars: 0, ttlMs: 0 },
		})).toMatchObject({ cancel: false, reason: 'ttl_disabled' });

		expect(evaluateStaleEntryExpiry({
			record: { ...baseRecord, request: { origin: 'manual', side: 'BUY', signalTimeframe: '1h' } },
			orderList: makeOpenBracketOrderList(),
			nowMs,
			ttlConfig,
		})).toMatchObject({ cancel: false, reason: 'not_auto_trade' });

		expect(evaluateStaleEntryExpiry({
			record: baseRecord,
			orderList: makeOpenBracketOrderList({ reportReadUnavailable: true }),
			nowMs,
			ttlConfig,
		})).toMatchObject({ cancel: false, reason: 'reports_unavailable' });

		expect(evaluateStaleEntryExpiry({
			record: baseRecord,
			orderList: makeOpenBracketOrderList({ listOrderStatus: 'ALL_DONE' }),
			nowMs,
			ttlConfig,
		})).toMatchObject({ cancel: false, reason: 'already_terminal' });

		// Fresh order (before expiry)
		expect(evaluateStaleEntryExpiry({
			record: baseRecord,
			orderList: makeOpenBracketOrderList(),
			nowMs: 1_700_000_500_000,
			ttlConfig,
		})).toMatchObject({ cancel: false, reason: 'not_expired' });

		// Stale NEW zero-fill order (computed from createdAtMs + 1h)
		expect(evaluateStaleEntryExpiry({
			record: baseRecord,
			orderList: makeOpenBracketOrderList(),
			nowMs,
			ttlConfig,
		})).toEqual({
			cancel: true,
			expiresAtMs: 1_700_000_000_000 + 3_600_000,
			reason: STALE_ENTRY_TTL_CANCEL_REASON,
			workingOrder: { orderId: 101, clientOrderId: null },
		});

		// Explicit entryExpiresAt overrides bar computation
		const explicitExpiresAt = new Date(nowMs - 1000).toISOString();
		expect(evaluateStaleEntryExpiry({
			record: {
				createdAtMs: nowMs - 10_000,
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: explicitExpiresAt },
			},
			orderList: makeOpenBracketOrderList(),
			nowMs,
			ttlConfig,
		})).toEqual({
			cancel: true,
			expiresAtMs: Date.parse(explicitExpiresAt),
			reason: STALE_ENTRY_TTL_CANCEL_REASON,
			workingOrder: { orderId: 101, clientOrderId: null },
		});

		// PARTIALLY_FILLED must NEVER be cancelled
		expect(evaluateStaleEntryExpiry({
			record: baseRecord,
			orderList: makeOpenBracketOrderList({
				workingStatus: 'PARTIALLY_FILLED',
				workingExecutedQty: '0.00100000',
			}),
			nowMs,
			ttlConfig,
		})).toMatchObject({ cancel: false, reason: 'entry_or_leg_has_fills' });

		// FILLED must NEVER be cancelled
		expect(evaluateStaleEntryExpiry({
			record: baseRecord,
			orderList: makeOpenBracketOrderList({
				workingStatus: 'FILLED',
				workingExecutedQty: '0.01000000',
			}),
			nowMs,
			ttlConfig,
		})).toMatchObject({ cancel: false, reason: 'entry_or_leg_has_fills' });
	});

	test('runSweep is a no-op for stale orders when TTL is disabled', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';

		const cancelOrderIfNew = jest.fn();
		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders: jest.fn().mockResolvedValue({
					origin: 'auto_trade',
					orderList: makeOpenBracketOrderList(),
				}),
				cancelOrderIfNew,
			},
			bracketStorage: {
				listNonTerminalOrderLists: jest.fn().mockResolvedValue({
					orders: [{
						id: 'demo_1',
						symbol: 'BTCUSDT',
						orderListId: 42,
						listClientOrderId: 'list-ttl-1',
						createdAtMs: 1_700_000_000_000,
						request: { origin: 'auto_trade', side: 'BUY', signalTimeframe: '1h' },
					}],
					nextCursor: null,
					nextCursorId: null,
				}),
			},
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			now: () => 1_700_010_000_000,
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
		expect(summary.expiredCancelled).toBe(0);
		expect(cancelOrderIfNew).not.toHaveBeenCalled();
	});

	test('runSweep never cancels stale orders with omitted/unknown origin', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.AUTO_TRADE_ENTRY_TTL_MS = '60000';

		const cancelOrderIfNew = jest.fn();
		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders: jest.fn().mockResolvedValue({
					origin: null,
					orderList: makeOpenBracketOrderList(),
				}),
				cancelOrderIfNew,
			},
			bracketStorage: {
				listNonTerminalOrderLists: jest.fn().mockResolvedValue({
					orders: [{
						id: 'demo_manual',
						symbol: 'BTCUSDT',
						orderListId: 99,
						listClientOrderId: 'list-manual-no-origin',
						createdAtMs: 1_700_000_000_000,
						request: { side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
					}],
					nextCursor: null,
					nextCursorId: null,
				}),
			},
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			now: () => 1_700_010_000_000,
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
		expect(summary.expiredCancelled).toBe(0);
		expect(cancelOrderIfNew).not.toHaveBeenCalled();
	});

	test('runSweep cancels stale NEW zero-fill entry via ONLY_NEW, re-fetches, records reason, refreshes risk guard, and notifies fail-open', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.AUTO_TRADE_ENTRY_TTL_MS = '60000';

		const cancelledList = makeCancelledBracketOrderList();
		const cancelOrderIfNew = jest.fn().mockResolvedValue({
			success: true,
			cancelled: true,
			order: { orderId: 101, status: 'CANCELED' },
		});
		const getOrders = jest.fn()
			.mockResolvedValueOnce({
				origin: 'auto_trade',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: makeOpenBracketOrderList(),
			})
			.mockResolvedValueOnce({
				origin: 'auto_trade',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: cancelledList,
			});
		const recordOrderList = jest.fn().mockResolvedValue({ orderListId: 42, terminal: true });
		const refreshStatus = jest.fn().mockResolvedValue({});
		const onStaleEntryCancelled = jest.fn().mockRejectedValue(new Error('notify down'));

		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders,
				cancelOrderIfNew,
			},
			bracketStorage: {
				listNonTerminalOrderLists: jest.fn().mockResolvedValue({
					orders: [{
						id: 'demo_1',
						symbol: 'BTCUSDT',
						orderListId: 42,
						listClientOrderId: 'list-ttl-1',
						createdAtMs: 1_700_000_000_000,
						request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
					}],
					nextCursor: null,
					nextCursorId: null,
				}),
				recordOrderList,
			},
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus },
			onStaleEntryCancelled,
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			now: () => 1_700_010_000_000,
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
		expect(cancelOrderIfNew).toHaveBeenCalledWith({ symbol: 'BTCUSDT', orderId: 101 });
		expect(getOrders).toHaveBeenCalledTimes(2);
		expect(recordOrderList).toHaveBeenCalledWith(expect.objectContaining({
			environment: 'demo',
			symbol: 'BTCUSDT',
			cancelReason: STALE_ENTRY_TTL_CANCEL_REASON,
			orderList: cancelledList,
		}));
		expect(onStaleEntryCancelled).toHaveBeenCalledTimes(1);
		expect(refreshStatus).toHaveBeenCalledTimes(1);
		expect(summary.expiredCancelled).toBe(1);
		expect(summary.terminal).toBe(1);
		expect(summary.errors).toBe(0);
	});

	test('runSweep reconciles concurrent fills and preserves protection when ONLY_NEW rejects cancellation', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.AUTO_TRADE_ENTRY_TTL_MS = '60000';

		const filledAfterRace = makeOpenBracketOrderList({
			workingStatus: 'FILLED',
			workingExecutedQty: '0.01000000',
			workingFills: [{ tradeId: 9001, qty: '0.01000000', price: '50000.00' }],
		});
		const recordOrderFills = jest.fn().mockResolvedValue({ written: 1, duplicates: 0, failed: 0 });
		const recordOrderList = jest.fn();

		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders: jest.fn()
					.mockResolvedValueOnce({
						origin: 'auto_trade',
						orderList: makeOpenBracketOrderList(),
					})
					.mockResolvedValueOnce({
						origin: 'auto_trade',
						orderList: filledAfterRace,
					}),
				cancelOrderIfNew: jest.fn().mockRejectedValue(
					Object.assign(new Error('not in NEW status'), { code: 'CANCEL_RESTRICTIONS_NOT_MET', statusCode: 409 }),
				),
			},
			bracketStorage: {
				listNonTerminalOrderLists: jest.fn().mockResolvedValue({
					orders: [{
						id: 'demo_1',
						symbol: 'BTCUSDT',
						orderListId: 42,
						listClientOrderId: 'list-ttl-1',
						createdAtMs: 1_700_000_000_000,
						request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
					}],
					nextCursor: null,
					nextCursorId: null,
				}),
				recordOrderList,
				setReconciliationFillState: jest.fn().mockResolvedValue({}),
			},
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				recordOrderFills,
			},
			portfolioRiskGuard: { refreshStatus: jest.fn().mockResolvedValue({}) },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			now: () => 1_700_010_000_000,
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
		expect(recordOrderFills).toHaveBeenCalledTimes(1);
		expect(recordOrderList).not.toHaveBeenCalled();
		expect(summary.fillsWritten).toBe(1);
		expect(summary.expiredCancelled).toBe(0);
		expect(summary.errors).toBe(0);
	});

	test('runSweep keeps PARTIALLY_FILLED orders open and stays fail-open on cancel error', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.AUTO_TRADE_ENTRY_TTL_MS = '60000';

		const cancelOrderIfNew = jest.fn()
			.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'BINANCE_QUERY_FAILED' }));

		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders: jest.fn()
					.mockResolvedValueOnce({
						origin: 'auto_trade',
						orderList: makeOpenBracketOrderList({
							orderListId: 1,
							listClientOrderId: 'list-partial',
							workingStatus: 'PARTIALLY_FILLED',
							workingExecutedQty: '0.00200000',
						}),
					})
					.mockResolvedValueOnce({
						origin: 'auto_trade',
						orderList: makeOpenBracketOrderList({
							orderListId: 2,
							listClientOrderId: 'list-stale',
						}),
					}),
				cancelOrderIfNew,
			},
			bracketStorage: {
				listNonTerminalOrderLists: jest.fn().mockResolvedValue({
					orders: [
						{
							id: 'demo_1',
							symbol: 'BTCUSDT',
							orderListId: 1,
							listClientOrderId: 'list-partial',
							createdAtMs: 1_700_000_000_000,
							request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
						},
						{
							id: 'demo_2',
							symbol: 'BTCUSDT',
							orderListId: 2,
							listClientOrderId: 'list-stale',
							createdAtMs: 1_700_000_000_000,
							request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
						},
					],
					nextCursor: null,
					nextCursorId: null,
				}),
			},
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			now: () => 1_700_010_000_000,
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
		expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
		expect(cancelOrderIfNew).toHaveBeenCalledWith({ symbol: 'BTCUSDT', orderId: 101 });
		expect(summary.errors).toBe(1);
		expect(summary.expiredCancelled).toBe(0);
	});

	test('BinanceOrderService.cancelOrderIfNew uses ONLY_NEW and maps restriction and not-found errors', async () => {
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.BINANCE_TRADING_ENV = 'demo';
		process.env.BINANCE_API_KEY = 'test-key';
		process.env.BINANCE_API_SECRET = 'test-secret';
		process.env.BINANCE_TRADING_ALLOWED_SYMBOLS = 'BTCUSDT';
		process.env.BINANCE_TRADING_MAX_NOTIONAL = '100';

		const cancelOrder = jest.fn()
			.mockResolvedValueOnce({ symbol: 'BTCUSDT', orderId: 101, status: 'CANCELED' })
			.mockRejectedValueOnce({ code: -2011, message: 'Order was not canceled due to cancel restrictions.' })
			.mockRejectedValueOnce({ code: -2013, message: 'Order does not exist.' });

		const service = createBinanceOrderService({
			createClient: () => ({ cancelOrder }),
		});

		await expect(service.cancelOrderIfNew({ symbol: 'BTCUSDT' })).rejects.toMatchObject({
			code: 'INVALID_ORDER_REQUEST',
		});
		await expect(service.cancelOrderIfNew({ symbol: 'ETHUSDT', orderId: 101 })).rejects.toMatchObject({
			code: 'INVALID_ORDER_REQUEST',
		});

		const res = await service.cancelOrderIfNew({ symbol: 'BTCUSDT', orderId: 101 });
		expect(res.cancelled).toBe(true);
		expect(res.order.orderId).toBe(101);
		expect(cancelOrder).toHaveBeenCalledWith({
			symbol: 'BTCUSDT',
			orderId: 101,
			cancelRestrictions: 'ONLY_NEW',
		});

		await expect(service.cancelOrderIfNew({ symbol: 'BTCUSDT', orderId: 101 }))
			.rejects.toMatchObject({
				code: 'CANCEL_RESTRICTIONS_NOT_MET',
				statusCode: 409,
			});

		await expect(service.cancelOrderIfNew({ symbol: 'BTCUSDT', origClientOrderId: 'order-missing' }))
			.rejects.toMatchObject({
				code: 'ORDER_NOT_FOUND',
				statusCode: 404,
			});
	});

	test('BinanceBracketOrderStorageService.recordOrderList keeps TTL metadata immutable on replay', async () => {
		const { createBinanceBracketOrderStorageService } = require('../../src/services/trading/BinanceBracketOrderStorageService');
		const store = new Map();
		const makeRef = (col, id) => {
			const key = `${col}/${id}`;
			return {
				key,
				async get() {
					return store.has(key)
						? { exists: true, data: () => store.get(key) }
						: { exists: false, data: () => undefined };
				},
			};
		};
		const firestore = {
			collection: (col) => ({ doc: (id) => makeRef(col, id) }),
			async runTransaction(fn) {
				const tx = {
					get: (ref) => ref.get(),
					set: (ref, data, opts) => {
						const prev = opts?.merge && store.has(ref.key) ? store.get(ref.key) : {};
						store.set(ref.key, { ...prev, ...data });
					},
				};
				return fn(tx);
			},
		};
		const storage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const originalExpiresAt = '2026-12-22T00:00:00.000Z';
		const replayExpiresAt = '2026-12-29T00:00:00.000Z';
		const orderList = makeOpenBracketOrderList();

		const first = await storage.recordOrderList({
			environment: 'demo',
			symbol: 'BTCUSDT',
			request: { origin: 'auto_trade', signalTimeframe: '1h', entryExpiresAt: originalExpiresAt },
			orderList,
		});
		expect(first.request.entryExpiresAt).toBe(originalExpiresAt);
		expect(first.request.signalTimeframe).toBe('1h');

		const replay = await storage.recordOrderList({
			environment: 'demo',
			symbol: 'BTCUSDT',
			request: { origin: 'auto_trade', signalTimeframe: '4h', entryExpiresAt: replayExpiresAt },
			orderList,
		});
		expect(replay.request.entryExpiresAt).toBe(originalExpiresAt);
		expect(replay.request.signalTimeframe).toBe('1h');
	});

	describe('pending TTL cancellation reconciliation (#1698)', () => {
		function makeInMemoryBracketStorage(initialDocs = []) {
			const { createBinanceBracketOrderStorageService } = require('../../src/services/trading/BinanceBracketOrderStorageService');
			const store = new Map();
			for (const [id, data] of initialDocs) {
				store.set(`binanceBracketOrders/${id}`, { ...data });
			}
			const makeRef = (col, id) => {
				const key = `${col}/${id}`;
				return {
					key,
					id,
					async get() {
						return store.has(key)
							? { exists: true, id, data: () => ({ ...store.get(key) }) }
							: { exists: false, id, data: () => undefined };
					},
					async set(data, opts) {
						const prev = opts?.merge && store.has(key) ? store.get(key) : {};
						store.set(key, { ...prev, ...data });
					},
				};
			};
			const makeQuery = (col, filters = [], limitVal = null, afterDoc = null) => ({
				where(field, op, value) {
					return makeQuery(col, [...filters, { field, op, value }], limitVal, afterDoc);
				},
				startAfter(doc) {
					return makeQuery(col, filters, limitVal, doc);
				},
				limit(n) {
					return makeQuery(col, filters, n, afterDoc);
				},
				async get() {
					const prefix = `${col}/`;
					let entries = [...store.entries()]
						.filter(([k]) => k.startsWith(prefix))
						.map(([k, v]) => ({ id: k.slice(prefix.length), data: () => ({ ...v }) }));
					for (const f of filters) {
						if (f.op === '==') entries = entries.filter((e) => e.data()[f.field] === f.value);
					}
					if (afterDoc) {
						const idx = entries.findIndex((e) => e.id === afterDoc.id);
						entries = idx >= 0 ? entries.slice(idx + 1) : [];
					}
					if (limitVal !== null) entries = entries.slice(0, limitVal);
					return { docs: entries };
				},
			});
			const firestore = {
				collection: (col) => ({
					doc: (id) => makeRef(col, id),
					where: (field, op, value) => makeQuery(col, [{ field, op, value }]),
				}),
				async runTransaction(fn) {
					const tx = {
						get: (ref) => ref.get(),
						set: (ref, data, opts) => {
							const prev = opts?.merge && store.has(ref.key) ? store.get(ref.key) : {};
							store.set(ref.key, { ...prev, ...data });
						},
					};
					return fn(tx);
				},
			};
			const storage = createBinanceBracketOrderStorageService({
				getFirestore: () => firestore,
				now: () => 1_700_010_000_000,
			});
			return { storage, store };
		}

		function enableTtlEnv() {
			process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
			process.env.ENABLE_BINANCE_TRADING = 'true';
			process.env.AUTO_TRADE_ENTRY_TTL_MS = '60000';
		}

		test('keeps cancellation pending without terminal metrics/notification when post-cancel refresh throws', async () => {
			enableTtlEnv();
			const openList = makeOpenBracketOrderList();
			const { storage } = makeInMemoryBracketStorage();
			await storage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: openList,
			});

			const cancelOrderIfNew = jest.fn().mockResolvedValue({
				success: true,
				cancelled: true,
				order: { orderId: 101, status: 'CANCELED' },
			});
			const getOrders = jest.fn()
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList })
				.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'BINANCE_QUERY_FAILED' }));
			const onStaleEntryCancelled = jest.fn();
			const refreshStatus = jest.fn();

			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders, cancelOrderIfNew },
				bracketStorage: storage,
				tradeLedger: { isEnabled: () => false, isConfigured: () => false },
				portfolioRiskGuard: { refreshStatus },
				onStaleEntryCancelled,
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				now: () => 1_700_010_000_000,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const summary = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(summary.expiredCancelled).toBe(0);
			expect(summary.expiredCancelPending).toBe(1);
			expect(summary.terminal).toBe(0);
			expect(onStaleEntryCancelled).not.toHaveBeenCalled();
			expect(refreshStatus).not.toHaveBeenCalled();

			const stored = await storage.getBracketOrder({ environment: 'demo', listClientOrderId: 'list-ttl-1' });
			expect(stored.pendingCancelReconcile).toBe(true);
			expect(stored.expiresAt).toBeNull();
			expect(stored.cancelReason).toBeUndefined();
			expect(stored.cancelledAt).toBeUndefined();
			expect(stored.cancelReconciliation).toMatchObject({
				state: 'PENDING_CONFIRMATION',
				workingOrderId: 101,
				ackStatus: 'CANCELED',
				lastErrorCode: 'BINANCE_QUERY_FAILED',
			});
		});

		test('keeps cancellation pending when post-cancel refresh returns missing list or stale nonterminal list', async () => {
			enableTtlEnv();
			const openList = makeOpenBracketOrderList();
			const { storage } = makeInMemoryBracketStorage();
			await storage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: openList,
			});

			const cancelOrderIfNew = jest.fn().mockResolvedValue({
				success: true,
				cancelled: true,
				order: { orderId: 101, status: 'CANCELED' },
			});
			const onStaleEntryCancelled = jest.fn();
			const getOrders = jest.fn()
				// Sweep 1: missing orderList on post-cancel refresh
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList })
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: null })
				// Sweep 2: read-only refresh returns stale nonterminal list (must NOT call cancel again)
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList });

			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders, cancelOrderIfNew },
				bracketStorage: storage,
				tradeLedger: { isEnabled: () => false, isConfigured: () => false },
				portfolioRiskGuard: { refreshStatus: jest.fn() },
				onStaleEntryCancelled,
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				now: () => 1_700_010_000_000,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const sweep1 = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
			expect(sweep1.expiredCancelled).toBe(0);
			expect(sweep1.expiredCancelPending).toBe(1);
			expect(onStaleEntryCancelled).not.toHaveBeenCalled();

			const sweep2 = await reconciler.runSweep({ currentTime: 1_700_010_060_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep2.expiredCancelled).toBe(0);
			expect(sweep2.expiredCancelPending).toBe(1);
			expect(onStaleEntryCancelled).not.toHaveBeenCalled();

			const stored = await storage.getBracketOrder({ environment: 'demo', listClientOrderId: 'list-ttl-1' });
			expect(stored.pendingCancelReconcile).toBe(true);
			expect(stored.cancelReason).toBeUndefined();
		});

		test('completes pending cancellation idempotently once authoritative terminal cancelled list arrives', async () => {
			enableTtlEnv();
			const openList = makeOpenBracketOrderList();
			const cancelledList = makeCancelledBracketOrderList();
			const { storage } = makeInMemoryBracketStorage();
			await storage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: openList,
			});

			const cancelOrderIfNew = jest.fn().mockResolvedValue({
				success: true,
				cancelled: true,
				order: { orderId: 101, status: 'CANCELED' },
			});
			const onStaleEntryCancelled = jest.fn().mockResolvedValue();
			const refreshStatus = jest.fn().mockResolvedValue({});
			const getOrders = jest.fn()
				// Sweep 1: ack + refresh timeout
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList })
				.mockRejectedValueOnce(new Error('network blip'))
				// Sweep 2: authoritative terminal cancelled list
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: cancelledList })
				// Sweep 3 (duplicate): already confirmed, must not double-count or double-notify
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: cancelledList });

			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders, cancelOrderIfNew },
				bracketStorage: storage,
				tradeLedger: { isEnabled: () => false, isConfigured: () => false },
				portfolioRiskGuard: { refreshStatus },
				onStaleEntryCancelled,
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				now: () => 1_700_010_000_000,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const sweep1 = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
			expect(sweep1.expiredCancelled).toBe(0);
			expect(sweep1.expiredCancelPending).toBe(1);

			const sweep2 = await reconciler.runSweep({ currentTime: 1_700_010_060_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep2.expiredCancelled).toBe(1);
			expect(sweep2.expiredCancelPending).toBe(0);
			expect(sweep2.terminal).toBe(1);
			expect(onStaleEntryCancelled).toHaveBeenCalledTimes(1);
			expect(refreshStatus).toHaveBeenCalledTimes(1);

			const stored = await storage.getBracketOrder({ environment: 'demo', listClientOrderId: 'list-ttl-1' });
			expect(stored.pendingCancelReconcile).toBe(false);
			expect(stored.cancelReason).toBe(STALE_ENTRY_TTL_CANCEL_REASON);
			expect(stored.cancelledAt).toBeDefined();
			expect(stored.cancelReconciliation.state).toBe('CONFIRMED');
			expect(stored.expiresAt).toBeInstanceOf(Date);

			// Force re-scan as if duplicate sweep sees the same record
			await storage.setReconciliationCancelState({
				environment: 'demo',
				listClientOrderId: 'list-ttl-1',
				pendingCancelReconcile: true,
				cancelReconciliation: stored.cancelReconciliation,
			});
			const sweep3 = await reconciler.runSweep({ currentTime: 1_700_010_120_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep3.expiredCancelled).toBe(0);
			expect(onStaleEntryCancelled).toHaveBeenCalledTimes(1);
		});

		test('reconciles fills and clears pending cancel without cancel notification when entry filled concurrently', async () => {
			enableTtlEnv();
			const openList = makeOpenBracketOrderList();
			const filledTerminalList = makeCancelledBracketOrderList({
				workingStatus: 'FILLED',
				workingExecutedQty: '0.01000000',
				workingFills: [{ tradeId: 7771, qty: '0.01000000', price: '50000.00' }],
			});
			const { storage } = makeInMemoryBracketStorage();
			await storage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: openList,
			});

			const cancelOrderIfNew = jest.fn().mockResolvedValue({
				success: true,
				cancelled: true,
				order: { orderId: 101, status: 'CANCELED' },
			});
			const getOrders = jest.fn()
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList })
				.mockRejectedValueOnce(new Error('timeout'))
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: filledTerminalList });
			const recordOrderFills = jest.fn().mockResolvedValue({ written: 1, duplicates: 0, failed: 0 });
			const onStaleEntryCancelled = jest.fn();

			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders, cancelOrderIfNew },
				bracketStorage: storage,
				tradeLedger: {
					isEnabled: () => true,
					isConfigured: () => true,
					recordOrderFills,
				},
				portfolioRiskGuard: { refreshStatus: jest.fn().mockResolvedValue({}) },
				onStaleEntryCancelled,
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				now: () => 1_700_010_000_000,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const sweep1 = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
			expect(sweep1.expiredCancelPending).toBe(1);

			const sweep2 = await reconciler.runSweep({ currentTime: 1_700_010_060_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep2.expiredCancelled).toBe(0);
			expect(sweep2.fillsWritten).toBe(1);
			expect(onStaleEntryCancelled).not.toHaveBeenCalled();

			const stored = await storage.getBracketOrder({ environment: 'demo', listClientOrderId: 'list-ttl-1' });
			expect(stored.pendingCancelReconcile).toBe(false);
			expect(stored.cancelReason).toBeUndefined();
			expect(stored.cancelReconciliation.state).toBe('NOT_CANCELLED');
		});

		test('marks ambiguous cancel transport failure pending and prevents repeated cancelOrderIfNew calls', async () => {
			enableTtlEnv();
			const openList = makeOpenBracketOrderList();
			const { storage } = makeInMemoryBracketStorage();
			await storage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: openList,
			});

			const cancelOrderIfNew = jest.fn().mockRejectedValue(
				Object.assign(new Error('socket hang up'), { code: 'BINANCE_QUERY_FAILED' }),
			);
			const getOrders = jest.fn()
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList })
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList });
			const onStaleEntryCancelled = jest.fn();

			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders, cancelOrderIfNew },
				bracketStorage: storage,
				tradeLedger: { isEnabled: () => false, isConfigured: () => false },
				portfolioRiskGuard: { refreshStatus: jest.fn() },
				onStaleEntryCancelled,
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				now: () => 1_700_010_000_000,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const sweep1 = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep1.errors).toBe(1);
			expect(sweep1.expiredCancelled).toBe(0);
			expect(sweep1.expiredCancelPending).toBe(1);

			const sweep2 = await reconciler.runSweep({ currentTime: 1_700_010_060_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep2.expiredCancelled).toBe(0);
			expect(sweep2.expiredCancelPending).toBe(1);
			expect(onStaleEntryCancelled).not.toHaveBeenCalled();

			const stored = await storage.getBracketOrder({ environment: 'demo', listClientOrderId: 'list-ttl-1' });
			expect(stored.pendingCancelReconcile).toBe(true);
			expect(stored.expiresAt).toBeNull();
			expect(stored.cancelReconciliation).toMatchObject({
				state: 'AMBIGUOUS',
				workingOrderId: 101,
				lastErrorCode: 'BINANCE_QUERY_FAILED',
			});
		});

		test('keeps cancellation pending when terminal list has unavailable report hydration', async () => {
			enableTtlEnv();
			const openList = makeOpenBracketOrderList();
			const unhydratedTerminalList = {
				...makeCancelledBracketOrderList(),
				reportReadUnavailable: true,
			};
			const cancelledList = makeCancelledBracketOrderList();
			const { storage } = makeInMemoryBracketStorage();
			await storage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: openList,
			});

			const cancelOrderIfNew = jest.fn().mockResolvedValue({
				success: true,
				cancelled: true,
				order: { orderId: 101, status: 'CANCELED' },
			});
			const getOrders = jest.fn()
				// Sweep 1: ack + unhydrated terminal response
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList })
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: unhydratedTerminalList })
				// Sweep 2: still unhydrated terminal list -> must stay pending
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: unhydratedTerminalList })
				// Sweep 3: hydrated terminal cancelled list -> now confirm
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: cancelledList });
			const onStaleEntryCancelled = jest.fn().mockResolvedValue();

			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders, cancelOrderIfNew },
				bracketStorage: storage,
				tradeLedger: { isEnabled: () => false, isConfigured: () => false },
				portfolioRiskGuard: { refreshStatus: jest.fn().mockResolvedValue({}) },
				onStaleEntryCancelled,
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				now: () => 1_700_010_000_000,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const sweep1 = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
			expect(sweep1.expiredCancelled).toBe(0);
			expect(sweep1.expiredCancelPending).toBe(1);

			const sweep2 = await reconciler.runSweep({ currentTime: 1_700_010_060_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep2.expiredCancelled).toBe(0);
			expect(sweep2.expiredCancelPending).toBe(1);
			expect(onStaleEntryCancelled).not.toHaveBeenCalled();

			const stillPending = await storage.getBracketOrder({ environment: 'demo', listClientOrderId: 'list-ttl-1' });
			expect(stillPending.pendingCancelReconcile).toBe(true);
			expect(stillPending.expiresAt).toBeNull();
			expect(stillPending.cancelReconciliation.state).toBe('PENDING_CONFIRMATION');

			const sweep3 = await reconciler.runSweep({ currentTime: 1_700_010_120_000 });
			expect(cancelOrderIfNew).toHaveBeenCalledTimes(1);
			expect(sweep3.expiredCancelled).toBe(1);
			expect(sweep3.expiredCancelPending).toBe(0);
			expect(onStaleEntryCancelled).toHaveBeenCalledTimes(1);
		});

		test('preserves expiresAt null when fill reconciliation completes while cancel reconciliation is still pending', async () => {
			enableTtlEnv();
			const openList = makeOpenBracketOrderList();
			// Terminal header with zero fills, but entry status is still NEW (unconfirmed cancel)
			const unconfirmedTerminalList = makeCancelledBracketOrderList({
				workingStatus: 'NEW',
				workingExecutedQty: '0.00000000',
			});
			const { storage } = makeInMemoryBracketStorage();
			await storage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				request: { origin: 'auto_trade', side: 'BUY', entryExpiresAt: new Date(1_700_005_000_000).toISOString() },
				orderList: openList,
			});

			const cancelOrderIfNew = jest.fn().mockResolvedValue({
				success: true,
				cancelled: true,
				order: { orderId: 101, status: 'CANCELED' },
			});
			const getOrders = jest.fn()
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: openList })
				.mockResolvedValueOnce({ origin: 'auto_trade', orderList: unconfirmedTerminalList });
			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders, cancelOrderIfNew },
				bracketStorage: storage,
				tradeLedger: {
					isEnabled: () => true,
					isConfigured: () => true,
					recordOrderFills: jest.fn(),
				},
				portfolioRiskGuard: { refreshStatus: jest.fn().mockResolvedValue({}) },
				onStaleEntryCancelled: jest.fn(),
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				now: () => 1_700_010_000_000,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const summary = await reconciler.runSweep({ currentTime: 1_700_010_000_000 });
			expect(summary.expiredCancelled).toBe(0);
			expect(summary.expiredCancelPending).toBe(1);

			const stored = await storage.getBracketOrder({ environment: 'demo', listClientOrderId: 'list-ttl-1' });
			expect(stored.pendingFillReconcile).toBe(false);
			expect(stored.pendingCancelReconcile).toBe(true);
			expect(stored.expiresAt).toBeNull();
		});
	});
});
