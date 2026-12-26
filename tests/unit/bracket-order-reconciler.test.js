'use strict';

const {
	createBracketOrderReconciler,
	getReconcilerSettings,
} = require('../../src/services/trading/BracketOrderReconciler');
const {
	createBinanceBracketOrderStorageService,
	ORDER_COLLECTION,
} = require('../../src/services/trading/BinanceBracketOrderStorageService');
const { TradeLedgerService } = require('../../src/services/trading/TradeLedgerService');
const { createPortfolioRiskGuardService } = require('../../src/services/trading/PortfolioRiskGuardService');

function createInMemoryFirestore() {
	const collections = new Map();

	function getCol(name) {
		if (!collections.has(name)) collections.set(name, new Map());
		return collections.get(name);
	}

	function makeDocSnapshot(id, data) {
		return {
			id,
			exists: data !== undefined,
			data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))),
		};
	}

	function makeDocRef(colName, id) {
		return {
			id,
			async get() {
				const col = getCol(colName);
				return makeDocSnapshot(id, col.get(id));
			},
			async create(data) {
				const col = getCol(colName);
				if (col.has(id)) {
					const err = new Error('ALREADY_EXISTS');
					err.code = 6;
					throw err;
				}
				col.set(id, JSON.parse(JSON.stringify(data)));
			},
			async set(data, options = {}) {
				const col = getCol(colName);
				const prev = options.merge && col.has(id) ? col.get(id) : {};
				col.set(id, JSON.parse(JSON.stringify({ ...prev, ...data })));
			},
		};
	}

	function makeQuery(colName, filters = [], maxDocs = null, afterDoc = null) {
		const query = {
			where(field, op, value) {
				return makeQuery(colName, [...filters, { field, op, value }], maxDocs, afterDoc);
			},
			orderBy() {
				return query;
			},
			startAfter(doc) {
				return makeQuery(colName, filters, maxDocs, doc);
			},
			limit(n) {
				return makeQuery(colName, filters, n, afterDoc);
			},
			async get() {
				const col = getCol(colName);
				let entries = [...col.entries()];
				for (const { field, op, value } of filters) {
					if (op === '==') {
						entries = entries.filter(([, data]) => data && data[field] === value);
					}
				}
				if (afterDoc && afterDoc.id) {
					const idx = entries.findIndex(([id]) => id === afterDoc.id);
					entries = idx >= 0 ? entries.slice(idx + 1) : [];
				}
				if (maxDocs !== null) entries = entries.slice(0, maxDocs);
				return {
					docs: entries.map(([id, data]) => makeDocSnapshot(id, data)),
				};
			},
		};
		return query;
	}

	return {
		_collections: collections,
		collection(name) {
			return {
				doc(id) {
					return makeDocRef(name, id);
				},
				where(field, op, value) {
					return makeQuery(name, [{ field, op, value }], null);
				},
				limit(n) {
					return makeQuery(name, [], n);
				},
			};
		},
		async runTransaction(fn) {
			const tx = {
				async get(ref) {
					return ref.get();
				},
				create(ref, data) {
					return ref.create(data);
				},
				set(ref, data, options) {
					return ref.set(data, options);
				},
			};
			return fn(tx);
		},
	};
}

function makeBracketDoc({
	environment = 'demo',
	symbol = 'BTCUSDT',
	listClientOrderId = 'bkt-1',
	orderListId = 1001,
	status = 'EXECUTING',
	updatedAt = '2026-12-21T01:00:00.000Z',
	origin = 'auto_trade',
	alertId = 'alert-1',
	setupType = 'breakout',
} = {}) {
	return {
		environment,
		symbol,
		type: 'BRACKET_LIMIT',
		status,
		updatedAt,
		request: { origin, alertId, setupType },
		orderList: {
			orderListId,
			listClientOrderId,
			symbol,
			listOrderStatus: status,
			listStatusType: 'EXEC_STARTED',
			orderReports: [
				{
					orderId: 1,
					clientOrderId: `${listClientOrderId}-entry`,
					symbol,
					side: 'BUY',
					type: 'LIMIT',
					status: 'NEW',
					executedQty: '0',
					fills: [],
				},
			],
		},
	};
}

function makeFilledOrderList({
	symbol = 'BTCUSDT',
	listClientOrderId = 'bkt-1',
	orderListId = 1001,
	entryPrice = '100',
	exitPrice = '90',
	qty = '1',
	exitType = 'STOP_LOSS_LIMIT',
	tradeBaseId = 100,
	entryTime = Date.parse('2026-12-21T01:05:00.000Z'),
	exitTime = Date.parse('2026-12-21T02:00:00.000Z'),
} = {}) {
	return {
		orderListId,
		listClientOrderId,
		symbol,
		listOrderStatus: 'ALL_DONE',
		listStatusType: 'ALL_DONE',
		orderReports: [
			{
				orderId: 1,
				clientOrderId: `${listClientOrderId}-entry`,
				symbol,
				side: 'BUY',
				type: 'LIMIT',
				status: 'FILLED',
				executedQty: qty,
				transactTime: entryTime,
				fills: [
					{
						tradeId: tradeBaseId,
						price: entryPrice,
						qty,
						commission: '0',
						commissionAsset: 'USDT',
						time: entryTime,
					},
				],
			},
			{
				orderId: 2,
				clientOrderId: `${listClientOrderId}-tp`,
				symbol,
				side: 'SELL',
				type: 'LIMIT_MAKER',
				status: exitType === 'LIMIT_MAKER' ? 'FILLED' : 'EXPIRED',
				executedQty: exitType === 'LIMIT_MAKER' ? qty : '0',
				transactTime: exitTime,
				fills: exitType === 'LIMIT_MAKER'
					? [{
						tradeId: tradeBaseId + 1,
						price: exitPrice,
						qty,
						commission: '0',
						commissionAsset: 'USDT',
						time: exitTime,
					}]
					: [],
			},
			{
				orderId: 3,
				clientOrderId: `${listClientOrderId}-sl`,
				symbol,
				side: 'SELL',
				type: 'STOP_LOSS_LIMIT',
				status: exitType === 'STOP_LOSS_LIMIT' ? 'FILLED' : 'EXPIRED',
				executedQty: exitType === 'STOP_LOSS_LIMIT' ? qty : '0',
				transactTime: exitTime,
				fills: exitType === 'STOP_LOSS_LIMIT'
					? [{
						tradeId: tradeBaseId + 2,
						price: exitPrice,
						qty,
						commission: '0',
						commissionAsset: 'USDT',
						time: exitTime,
					}]
					: [],
			},
		],
	};
}

describe('BracketOrderReconciler (#1646)', () => {
	const savedEnv = {};
	const envKeys = [
		'ENABLE_BRACKET_AUTO_RECONCILE',
		'ENABLE_BINANCE_TRADING',
		'ENABLE_TRADE_LEDGER',
		'BRACKET_AUTO_RECONCILE_INTERVAL_MS',
		'BRACKET_AUTO_RECONCILE_BATCH_SIZE',
		'BRACKET_AUTO_RECONCILE_TIMEOUT_MS',
		'BRACKET_AUTO_RECONCILE_STARTUP_JITTER_MS',
		'AUTO_TRADE_MAX_OPEN_POSITIONS',
		'AUTO_TRADE_MAX_DAILY_LOSS',
		'AUTO_TRADE_MAX_CONSECUTIVE_LOSSES',
	];

	beforeEach(() => {
		for (const key of envKeys) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const key of envKeys) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	test('is disabled by default and requires both ENABLE_BRACKET_AUTO_RECONCILE and ENABLE_BINANCE_TRADING', async () => {
		const orderService = { getOrders: jest.fn() };
		const reconciler = createBracketOrderReconciler({ orderService });

		expect(reconciler.isEnabled()).toBe(false);
		expect(reconciler.startWorker()).toBe(false);
		expect(await reconciler.runSweep()).toMatchObject({ skipped: true, reason: 'disabled' });

		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		expect(reconciler.isEnabled()).toBe(false);
		expect(await reconciler.runSweep()).toMatchObject({ skipped: true, reason: 'disabled' });
		expect(orderService.getOrders).not.toHaveBeenCalled();
	});

	test('clamps optional interval, batch size, and timeout env settings', () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.BRACKET_AUTO_RECONCILE_INTERVAL_MS = '100';
		process.env.BRACKET_AUTO_RECONCILE_BATCH_SIZE = '999';
		process.env.BRACKET_AUTO_RECONCILE_TIMEOUT_MS = '999999';

		const settings = getReconcilerSettings();
		expect(settings.intervalMs).toBe(10000);
		expect(settings.batchSize).toBe(25);
		expect(settings.sweepTimeoutMs).toBe(60000);
	});

	test('reconciles a resting order that stays open without writing fills', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const tradeLedger = new TradeLedgerService({ firestore, metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() } });
		const riskGuard = createPortfolioRiskGuardService({ tradeLedger, tradingControl: { getPauseState: async () => ({ paused: false }), pause: jest.fn() }, notifyOperator: jest.fn(), sseService: { broadcast: jest.fn() }, log: { warn: jest.fn() } });

		await firestore.collection(ORDER_COLLECTION).doc('demo_1').set(makeBracketDoc());

		const orderService = {
			getOrders: jest.fn(async () => ({
				success: true,
				environment: 'demo',
				origin: 'auto_trade',
				alertId: 'alert-1',
				setupType: 'breakout',
				orderList: makeBracketDoc().orderList,
			})),
		};

		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage,
			tradeLedger,
			portfolioRiskGuard: riskGuard,
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep();
		expect(summary).toMatchObject({
			skipped: false,
			environment: 'demo',
			checked: 1,
			terminal: 0,
			fillsWritten: 0,
			errors: 0,
		});
		expect(orderService.getOrders).toHaveBeenCalledWith({
			symbol: 'BTCUSDT',
			orderListId: 1001,
		});
	});

	test('reconciles TP filled order idempotently and updates tradeFills once', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const tradeLedger = new TradeLedgerService({ firestore, metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() } });
		const riskGuard = createPortfolioRiskGuardService({ tradeLedger, tradingControl: { getPauseState: async () => ({ paused: false }), pause: jest.fn() }, notifyOperator: jest.fn(), sseService: { broadcast: jest.fn() }, log: { warn: jest.fn() } });

		await firestore.collection(ORDER_COLLECTION).doc('demo_tp').set(makeBracketDoc({ listClientOrderId: 'bkt-tp', orderListId: 2001 }));
		const filledOrderList = makeFilledOrderList({
			listClientOrderId: 'bkt-tp',
			orderListId: 2001,
			entryPrice: '100',
			exitPrice: '115',
			qty: '2',
			exitType: 'LIMIT_MAKER',
			tradeBaseId: 500,
		});

		const orderService = {
			getOrders: jest.fn(async () => ({
				success: true,
				environment: 'demo',
				origin: 'auto_trade',
				alertId: 'alert-tp',
				setupType: 'breakout',
				orderList: filledOrderList,
			})),
		};

		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage,
			tradeLedger,
			portfolioRiskGuard: riskGuard,
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const first = await reconciler.runSweep();
		expect(first).toMatchObject({
			checked: 1,
			terminal: 1,
			fillsWritten: 2,
			fillsDuplicate: 0,
			errors: 0,
		});

		const second = await reconciler.runSweep();
		expect(second).toMatchObject({
			checked: 1,
			terminal: 1,
			fillsWritten: 0,
			fillsDuplicate: 2,
			errors: 0,
		});

		const listed = await tradeLedger.listFills({ environment: 'demo' });
		expect(listed.fills).toHaveLength(2);
		expect(listed.fills.map((f) => f.side).sort()).toEqual(['BUY', 'SELL']);
	});

	test('SL fill triggers PortfolioRiskGuardService loss limit, streak, and frees open-position slot', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';
		process.env.AUTO_TRADE_MAX_OPEN_POSITIONS = '1';
		process.env.AUTO_TRADE_MAX_DAILY_LOSS = '10';
		process.env.AUTO_TRADE_MAX_CONSECUTIVE_LOSSES = '1';

		const nowIso = '2026-12-21T03:00:00.000Z';
		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const tradeLedger = new TradeLedgerService({ firestore, metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() } });
		const pause = jest.fn(async () => ({ paused: true }));
		const notifyOperator = jest.fn(async () => true);
		const riskGuard = createPortfolioRiskGuardService({
			tradeLedger,
			tradingControl: { getPauseState: async () => ({ paused: false }), pause },
			notifyOperator,
			sseService: { broadcast: jest.fn() },
			log: { warn: jest.fn() },
		});

		await firestore.collection(ORDER_COLLECTION).doc('demo_sl').set(makeBracketDoc({ listClientOrderId: 'bkt-sl', orderListId: 3001 }));
		const slOrderList = makeFilledOrderList({
			listClientOrderId: 'bkt-sl',
			orderListId: 3001,
			entryPrice: '100',
			exitPrice: '85',
			qty: '1',
			exitType: 'STOP_LOSS_LIMIT',
			tradeBaseId: 900,
			entryTime: Date.parse('2026-12-21T01:00:00.000Z'),
			exitTime: Date.parse('2026-12-21T02:00:00.000Z'),
		});

		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders: jest.fn(async () => ({
					success: true,
					environment: 'demo',
					origin: 'auto_trade',
					orderList: slOrderList,
				})),
			},
			bracketStorage,
			tradeLedger,
			portfolioRiskGuard: riskGuard,
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			now: () => Date.parse(nowIso),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		await reconciler.runSweep({ currentTime: nowIso });

		const evaluation = await riskGuard.evaluateBuyGuardrails({
			environment: 'demo',
			orderNotional: 50,
			dryRun: false,
			now: nowIso,
		});
		expect(evaluation.allowed).toBe(false);
		expect(evaluation.reason).toBe('DAILY_LOSS_LIMIT_REACHED');
		expect(evaluation.metrics.openPositions).toBe(0);
		expect(evaluation.metrics.dailyRealizedLossQuote).toBe(15);
		expect(evaluation.metrics.consecutiveLosses).toBe(1);
		expect(pause).toHaveBeenCalledTimes(1);
		expect(notifyOperator).toHaveBeenCalledTimes(1);
	});

	test('records partial fills idempotently while keeping order non-terminal', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const tradeLedger = new TradeLedgerService({ firestore, metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() } });
		const riskGuard = createPortfolioRiskGuardService({ tradeLedger, tradingControl: { getPauseState: async () => ({ paused: false }), pause: jest.fn() }, notifyOperator: jest.fn(), sseService: { broadcast: jest.fn() }, log: { warn: jest.fn() } });

		await firestore.collection(ORDER_COLLECTION).doc('demo_partial').set(makeBracketDoc({ listClientOrderId: 'bkt-p', orderListId: 4001 }));
		const partialOrderList = {
			orderListId: 4001,
			listClientOrderId: 'bkt-p',
			symbol: 'BTCUSDT',
			listOrderStatus: 'EXECUTING',
			listStatusType: 'EXEC_STARTED',
			orderReports: [
				{
					orderId: 11,
					clientOrderId: 'bkt-p-entry',
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'LIMIT',
					status: 'PARTIALLY_FILLED',
					executedQty: '0.5',
					transactTime: Date.parse('2026-12-21T01:10:00.000Z'),
					fills: [{ tradeId: 701, price: '100', qty: '0.5', commission: '0', commissionAsset: 'USDT', time: Date.parse('2026-12-21T01:10:00.000Z') }],
				},
			],
		};

		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders: jest.fn(async () => ({
					success: true,
					environment: 'demo',
					origin: 'auto_trade',
					orderList: partialOrderList,
				})),
			},
			bracketStorage,
			tradeLedger,
			portfolioRiskGuard: riskGuard,
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep();
		expect(summary).toMatchObject({ checked: 1, terminal: 0, fillsWritten: 1, errors: 0 });
		const status = riskGuard.getStatus();
		expect(status.utilization.openPositions).toBe(1);
	});

	test('handles transient Binance errors fail-open and rotates batch without starvation', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';
		process.env.BRACKET_AUTO_RECONCILE_BATCH_SIZE = '2';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const tradeLedger = new TradeLedgerService({ firestore, metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() } });

		await firestore.collection(ORDER_COLLECTION).doc('demo_a').set(makeBracketDoc({ listClientOrderId: 'a', orderListId: 1, updatedAt: '2026-12-21T01:00:00.000Z' }));
		await firestore.collection(ORDER_COLLECTION).doc('demo_b').set(makeBracketDoc({ listClientOrderId: 'b', orderListId: 2, updatedAt: '2026-12-21T01:01:00.000Z' }));
		await firestore.collection(ORDER_COLLECTION).doc('demo_c').set(makeBracketDoc({ listClientOrderId: 'c', orderListId: 3, updatedAt: '2026-12-21T01:02:00.000Z' }));
		// Different environment must be ignored
		await firestore.collection(ORDER_COLLECTION).doc('live_x').set(makeBracketDoc({ environment: 'live', listClientOrderId: 'x', orderListId: 99, updatedAt: '2026-12-20T01:00:00.000Z' }));

		const checkedIds = [];
		const orderService = {
			getOrders: jest.fn(async ({ orderListId }) => {
				const idMap = { 1: 'a', 2: 'b', 3: 'c' };
				const label = idMap[orderListId] || String(orderListId);
				checkedIds.push(label);
				if (label === 'a') {
					throw new Error('Binance timeout');
				}
				return {
					success: true,
					environment: 'demo',
					orderList: makeBracketDoc({ listClientOrderId: label, orderListId }).orderList,
				};
			}),
		};

		const warn = jest.fn();
		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage,
			tradeLedger,
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn },
		});

		const first = await reconciler.runSweep();
		expect(first.checked).toBe(2);
		expect(first.errors).toBe(1);
		expect(checkedIds).toEqual(['a', 'b']);
		expect(warn).toHaveBeenCalled();

		const second = await reconciler.runSweep();
		expect(second.checked).toBe(1);
		expect(checkedIds).toEqual(['a', 'b', 'c']);

		const third = await reconciler.runSweep();
		expect(third.checked).toBe(2);
		expect(checkedIds).toEqual(['a', 'b', 'c', 'a', 'b']);
	});

	test('stopWorker drains an in-flight sweep cleanly', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.BRACKET_AUTO_RECONCILE_STARTUP_JITTER_MS = '0';

		let resolveLookup;
		const lookupStarted = new Promise((resolve) => {
			resolveLookup = resolve;
		});
		let finished = false;

		const reconciler = createBracketOrderReconciler({
			orderService: {
				getOrders: jest.fn(async () => {
					resolveLookup();
					await new Promise((r) => setTimeout(r, 25));
					finished = true;
					return { success: true, environment: 'demo', orderList: makeBracketDoc().orderList };
				}),
			},
			bracketStorage: {
				listNonTerminalOrderLists: jest.fn(async () => ({
					orders: [{ symbol: 'BTCUSDT', listClientOrderId: 'bkt-1', orderListId: 1001, orderList: makeBracketDoc().orderList }],
					nextCursor: null,
				})),
			},
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		expect(reconciler.startWorker({ source: 'test' })).toBe(true);
		await lookupStarted;
		await reconciler.stopWorker({ drain: true });
		expect(reconciler.getStatus().running).toBe(false);
		expect(finished || reconciler.getStatus().sweepsRun >= 1).toBe(true);
	});

	test('keeps terminal orders eligible until fills persist after a transient ledger failure', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const filledOrderList = makeFilledOrderList({
			listClientOrderId: 'bkt-retry',
			orderListId: 6001,
			entryPrice: '100',
			exitPrice: '92',
			qty: '1',
			exitType: 'STOP_LOSS_LIMIT',
			tradeBaseId: 1200,
		});

		await bracketStorage.recordOrderList({
			environment: 'demo',
			symbol: 'BTCUSDT',
			orderList: makeBracketDoc({ listClientOrderId: 'bkt-retry', orderListId: 6001 }).orderList,
			request: { origin: 'auto_trade', alertId: 'alert-retry' },
		});

		let failWrites = true;
		const tradeLedger = new TradeLedgerService({
			firestore,
			metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() },
		});
		const origRecordOrderFills = tradeLedger.recordOrderFills.bind(tradeLedger);
		tradeLedger.recordOrderFills = jest.fn(async (params) => {
			if (failWrites) return { written: 0, duplicates: 0, failed: 1 };
			return origRecordOrderFills(params);
		});

		const orderService = {
			getOrders: jest.fn(async () => {
				// Mirror real BinanceOrderService behavior: persist ALL_DONE before returning.
				await bracketStorage.recordOrderList({
					environment: 'demo',
					symbol: 'BTCUSDT',
					orderList: filledOrderList,
				});
				return {
					success: true,
					environment: 'demo',
					origin: 'auto_trade',
					orderList: filledOrderList,
				};
			}),
		};

		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage,
			tradeLedger,
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const first = await reconciler.runSweep();
		expect(first.terminal).toBe(1);
		expect(first.fillsFailed).toBeGreaterThan(0);

		const docAfterFail = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-retry' });
		expect(docAfterFail.status).toBe('ALL_DONE');
		expect(docAfterFail.pendingFillReconcile).toBe(true);

		// Retry after ledger recovers: the terminal doc must STILL be picked up!
		failWrites = false;
		const second = await reconciler.runSweep();
		expect(second.checked).toBe(1);
		expect(second.fillsWritten).toBe(2);
		expect(second.fillsFailed).toBe(0);

		const docAfterRetry = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-retry' });
		expect(docAfterRetry.pendingFillReconcile).toBe(false);

		// Third sweep skips it now that it is terminal and fills are confirmed.
		const third = await reconciler.runSweep();
		expect(third.checked).toBe(0);
	});

	test('paginates Firestore candidate scans past 50 documents without starving orders', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'false';
		process.env.BRACKET_AUTO_RECONCILE_BATCH_SIZE = '10';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });

		for (let i = 1; i <= 55; i += 1) {
			const id = `bkt-${String(i).padStart(2, '0')}`;
			await firestore.collection(ORDER_COLLECTION).doc(`demo_${String(i).padStart(2, '0')}`).set(
				makeBracketDoc({ listClientOrderId: id, orderListId: i }),
			);
		}

		const visited = new Set();
		const orderService = {
			getOrders: jest.fn(async ({ orderListId }) => {
				const label = `bkt-${String(orderListId).padStart(2, '0')}`;
				visited.add(label);
				return {
					success: true,
					environment: 'demo',
					orderList: makeBracketDoc({ listClientOrderId: label, orderListId }).orderList,
				};
			}),
		};

		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage,
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		for (let sweep = 0; sweep < 6; sweep += 1) {
			await reconciler.runSweep();
		}

		expect(visited.size).toBe(55);
		expect(visited.has('bkt-51')).toBe(true);
		expect(visited.has('bkt-55')).toBe(true);
	});

	test('keeps terminal order pending when executedQty lacks complete fill evidence or reportReadUnavailable is set', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		const tradeLedger = new TradeLedgerService({
			firestore,
			metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() },
		});

		await bracketStorage.recordOrderList({
			environment: 'demo',
			symbol: 'BTCUSDT',
			orderList: makeBracketDoc({ listClientOrderId: 'bkt-missing-fills', orderListId: 7001 }).orderList,
			request: { origin: 'auto_trade', alertId: 'alert-missing' },
		});

		// First sweep: ALL_DONE with executedQty > 0 but empty fills (e.g. getAccountTradeList failed).
		const incompleteOrderList = makeFilledOrderList({
			listClientOrderId: 'bkt-missing-fills',
			orderListId: 7001,
			exitType: 'STOP_LOSS_LIMIT',
			tradeBaseId: 1500,
		});
		incompleteOrderList.orderReports[2].fills = [];

		let callCount = 0;
		const orderService = {
			getOrders: jest.fn(async () => {
				callCount += 1;
				if (callCount === 1) {
					await bracketStorage.recordOrderList({
						environment: 'demo',
						symbol: 'BTCUSDT',
						orderList: incompleteOrderList,
					});
					return { success: true, environment: 'demo', origin: 'auto_trade', orderList: incompleteOrderList };
				}
				const completeOrderList = makeFilledOrderList({
					listClientOrderId: 'bkt-missing-fills',
					orderListId: 7001,
					exitType: 'STOP_LOSS_LIMIT',
					tradeBaseId: 1500,
				});
				if (callCount === 2) {
					return { success: true, environment: 'demo', origin: 'auto_trade', orderList: { ...completeOrderList, reportReadUnavailable: true } };
				}
				return { success: true, environment: 'demo', origin: 'auto_trade', orderList: completeOrderList };
			}),
		};

		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage,
			tradeLedger,
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		await reconciler.runSweep();
		let stored = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-missing-fills' });
		expect(stored.pendingFillReconcile).toBe(true);
		expect(stored.expiresAt).toBeNull();

		// Second sweep: reportReadUnavailable still prevents clearing and keeps TTL suspended.
		await reconciler.runSweep();
		stored = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-missing-fills' });
		expect(stored.pendingFillReconcile).toBe(true);
		expect(stored.expiresAt).toBeNull();

		// Third sweep: complete fills + hydration OK clears the marker and restores TTL.
		await reconciler.runSweep();
		stored = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-missing-fills' });
		expect(stored.pendingFillReconcile).toBe(false);
		expect(stored.expiresAt).toBeTruthy();
	});

	test('advances cursor only past attempted orders when a sweep times out mid-batch', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'false';
		process.env.BRACKET_AUTO_RECONCILE_BATCH_SIZE = '5';
		process.env.BRACKET_AUTO_RECONCILE_TIMEOUT_MS = '1000';

		const firestore = createInMemoryFirestore();
		const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
		await firestore.collection(ORDER_COLLECTION).doc('demo_1').set(makeBracketDoc({ listClientOrderId: 'first', orderListId: 1 }));
		await firestore.collection(ORDER_COLLECTION).doc('demo_2').set(makeBracketDoc({ listClientOrderId: 'second', orderListId: 2 }));

		const attempted = [];
		const abortController = new AbortController();
		const orderService = {
			getOrders: jest.fn(async ({ orderListId }) => {
				const label = orderListId === 1 ? 'first' : 'second';
				attempted.push(label);
				if (label === 'first' && !abortController.signal.aborted) {
					abortController.abort();
					const err = new Error('aborted');
					err.name = 'AbortError';
					throw err;
				}
				return {
					success: true,
					environment: 'demo',
					orderList: makeBracketDoc({ listClientOrderId: label, orderListId }).orderList,
				};
			}),
		};

		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage,
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		await reconciler.runSweep({ signal: abortController.signal });
		expect(attempted).toEqual(['first']);

		// Next sweep must advance to 'second', NOT restart at 'first'.
		await reconciler.runSweep();
		expect(attempted).toEqual(['first', 'second']);
	});

	test('records candidate-query success and classified failure in Firestore read health metrics', async () => {
		const metrics = {
			recordReadSuccess: jest.fn(),
			recordReadFailure: jest.fn(),
		};

		const okFirestore = createInMemoryFirestore();
		const okStorage = createBinanceBracketOrderStorageService({
			getFirestore: () => okFirestore,
			metrics,
		});
		await okStorage.listNonTerminalOrderLists({ environment: 'demo', limit: 5 });
		expect(metrics.recordReadSuccess).toHaveBeenCalledWith(ORDER_COLLECTION);
		expect(metrics.recordReadFailure).not.toHaveBeenCalled();

		const failingFirestore = {
			collection() {
				return {
					where() {
						return {
							limit() {
								return {
									async get() {
										const err = new Error('DEADLINE_EXCEEDED: upstream timeout');
										err.code = 4;
										throw err;
									},
								};
							},
						};
					},
				};
			},
			async runTransaction(fn) {
				return fn({});
			},
		};
		const failingStorage = createBinanceBracketOrderStorageService({
			getFirestore: () => failingFirestore,
			metrics,
		});
		await expect(failingStorage.listNonTerminalOrderLists({ environment: 'demo', limit: 5 }))
			.rejects.toThrow('Non-terminal bracket orders could not be listed');
		expect(metrics.recordReadFailure).toHaveBeenCalledWith(ORDER_COLLECTION, expect.any(String));
		expect(metrics.recordReadFailure.mock.calls[0][1]).not.toBe('unknown');
	});

	test('enforces sweep timeout on stalled persistence operations and skips subsequent getOrders', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';
		process.env.BRACKET_AUTO_RECONCILE_TIMEOUT_MS = '1000';

		let releaseWrite;
		const stalledStorage = {
			listNonTerminalOrderLists: jest.fn(async () => ({
				orders: [makeBracketDoc({ listClientOrderId: 'bkt-stall', orderListId: 8001 })],
				nextCursor: null,
				nextCursorId: null,
			})),
			setReconciliationFillState: jest.fn(() => new Promise((resolve) => {
				releaseWrite = resolve;
			})),
		};
		const orderService = { getOrders: jest.fn() };
		const tradeLedger = {
			isEnabled: () => true,
			isConfigured: () => true,
			recordOrderFills: jest.fn(),
		};

		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage: stalledStorage,
			tradeLedger,
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const started = Date.now();
		await reconciler.runSweep();
		const elapsed = Date.now() - started;

		expect(elapsed).toBeLessThan(1500);
		if (releaseWrite) releaseWrite();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(orderService.getOrders).not.toHaveBeenCalled();
	});

	test('skips getOrders when durable pendingFillReconcile mark fails', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const storage = {
			listNonTerminalOrderLists: jest.fn(async () => ({
				orders: [makeBracketDoc({ listClientOrderId: 'bkt-mark-fail', orderListId: 9001 })],
				nextCursor: null,
				nextCursorId: null,
			})),
			setReconciliationFillState: jest.fn(async () => {
				throw new Error('UNAVAILABLE: Firestore write rejected');
			}),
		};
		const orderService = { getOrders: jest.fn() };
		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage: storage,
			tradeLedger: { isEnabled: () => true, isConfigured: () => true, recordOrderFills: jest.fn() },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		const summary = await reconciler.runSweep();
		expect(summary.errors).toBe(1);
		expect(orderService.getOrders).not.toHaveBeenCalled();
	});

	test('records read-health success and classified failure for terminal-retention lookup in setReconciliationFillState', async () => {
		const metrics = {
			recordReadSuccess: jest.fn(),
			recordReadFailure: jest.fn(),
		};

		const okFirestore = createInMemoryFirestore();
		const okStorage = createBinanceBracketOrderStorageService({
			getFirestore: () => okFirestore,
			metrics,
		});
		await okStorage.setReconciliationFillState({
			environment: 'demo',
			listClientOrderId: 'bkt-ok-clear',
			pendingFillReconcile: false,
		});
		expect(metrics.recordReadSuccess).toHaveBeenCalledWith(ORDER_COLLECTION);
		expect(metrics.recordReadFailure).not.toHaveBeenCalled();

		const failingFirestore = {
			collection() {
				return {
					doc() {
						return {
							async get() {
								const err = new Error('UNAVAILABLE: Firestore read failed');
								err.code = 14;
								throw err;
							},
							async set() {},
						};
					},
				};
			},
			async runTransaction(fn) {
				return fn({});
			},
		};
		const failingStorage = createBinanceBracketOrderStorageService({
			getFirestore: () => failingFirestore,
			metrics,
		});
		await expect(failingStorage.setReconciliationFillState({
			environment: 'demo',
			listClientOrderId: 'bkt-fail-clear',
			pendingFillReconcile: false,
		})).rejects.toThrow('Bracket fill reconciliation state could not be updated');
		expect(metrics.recordReadFailure).toHaveBeenCalledWith(ORDER_COLLECTION, expect.any(String));
		expect(metrics.recordReadFailure.mock.calls[0][1]).not.toBe('unknown');
	});

	test('prevents overlapping sweeps and drains timed-out in-flight lookups on stopWorker', async () => {
		process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_TRADE_LEDGER = 'false';
		process.env.BRACKET_AUTO_RECONCILE_TIMEOUT_MS = '1000';

		let releaseLookup;
		let lookupSettled = false;
		const storage = {
			listNonTerminalOrderLists: jest.fn(async () => ({
				orders: [makeBracketDoc({ listClientOrderId: 'bkt-slow', orderListId: 9901 })],
				nextCursor: null,
				nextCursorId: null,
			})),
		};
		const orderService = {
			getOrders: jest.fn(() => new Promise((resolve) => {
				releaseLookup = () => {
					lookupSettled = true;
					resolve({
						success: true,
						environment: 'demo',
						orderList: makeBracketDoc({ listClientOrderId: 'bkt-slow', orderListId: 9901 }).orderList,
					});
				};
			})),
		};
		const reconciler = createBracketOrderReconciler({
			orderService,
			bracketStorage: storage,
			tradeLedger: { isEnabled: () => false, isConfigured: () => false },
			portfolioRiskGuard: { refreshStatus: jest.fn() },
			getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
			log: { info: jest.fn(), warn: jest.fn() },
		});

		// First sweep times out while getOrders() is still running.
		await reconciler.runSweep();
		expect(lookupSettled).toBe(false);

		// A follow-up sweep must skip while the detached lookup is still in flight.
		const overlapSummary = await reconciler.runSweep();
		expect(overlapSummary).toMatchObject({ skipped: true, reason: 'previous_operation_pending' });
		expect(orderService.getOrders).toHaveBeenCalledTimes(1);

		// stopWorker({ drain: true }) must wait until the detached lookup settles.
		let drainFinished = false;
		const stopPromise = reconciler.stopWorker({ drain: true }).then(() => {
			drainFinished = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(drainFinished).toBe(false);

		releaseLookup();
		await stopPromise;
		expect(lookupSettled).toBe(true);
		expect(drainFinished).toBe(true);

		// Once settled, a subsequent sweep runs normally.
		orderService.getOrders.mockResolvedValueOnce({
			success: true,
			environment: 'demo',
			orderList: makeBracketDoc({ listClientOrderId: 'bkt-slow', orderListId: 9901 }).orderList,
		});
		const nextSummary = await reconciler.runSweep();
		expect(nextSummary.skipped).toBe(false);
	});

	describe('preview environment isolation (#1659)', () => {
		const previewEnvKeys = [
			'OPENCLAW_PREVIEW',
			'OPENCLAW_IS_PREVIEW',
			'OPENCLAW_PREVIEW_NAME',
			'OPENCLAW_BRANCH_NAME',
			'OPENCLAW_HOST',
			'IS_PULL_REQUEST',
			'RENDER',
			'VERCEL_ENV',
			'RAILWAY_GIT_PULL_REQUEST_NUMBER',
			'RAILWAY_ENVIRONMENT_NAME',
			'FIRESTORE_EMULATOR_HOST',
			'pm_id',
			'pm_cwd',
			'name',
			'NODE_ENV',
		];
		const savedPreviewEnv = {};

		beforeEach(() => {
			for (const key of previewEnvKeys) {
				savedPreviewEnv[key] = process.env[key];
				delete process.env[key];
			}
			process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
			process.env.ENABLE_BINANCE_TRADING = 'true';
			process.env.BRACKET_AUTO_RECONCILE_STARTUP_JITTER_MS = '0';
		});

		afterEach(() => {
			for (const key of previewEnvKeys) {
				if (savedPreviewEnv[key] === undefined) delete process.env[key];
				else process.env[key] = savedPreviewEnv[key];
			}
		});

		test.each([
			['explicit OPENCLAW_PREVIEW=true', { OPENCLAW_PREVIEW: 'true' }],
			['explicit OPENCLAW_IS_PREVIEW=true', { OPENCLAW_IS_PREVIEW: 'true' }],
			['OpenClaw preview branch name', { OPENCLAW_BRANCH_NAME: 'feature-pr-1659' }],
			['OpenClaw host with IS_PULL_REQUEST=true', { OPENCLAW_HOST: 'openclaw.tail5e4271.ts.net', IS_PULL_REQUEST: 'true' }],
			['PM2 PR preview identity by name and cwd', { pm_id: '7', name: 'cabros-bot-pr-1659', pm_cwd: '/srv/cabros-bot/pr-1659', IS_PULL_REQUEST: 'true' }],
			['PM2 PR preview identity by name with pm_id only', { pm_id: '12', name: 'cabros-bot-pr-42' }],
			['Render PR preview', { RENDER: 'true', IS_PULL_REQUEST: 'true' }],
			['Vercel preview', { VERCEL_ENV: 'preview' }],
			['Railway PR preview', { RAILWAY_GIT_PULL_REQUEST_NUMBER: '1659' }],
			['OpenClaw preview even with FIRESTORE_EMULATOR_HOST set', { OPENCLAW_PREVIEW: 'true', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }],
		])('stays disabled in %s with zero sweeps and zero storage/venue calls', async (_label, previewEnv) => {
			Object.assign(process.env, previewEnv);

			const orderService = { getOrders: jest.fn() };
			const bracketStorage = { listNonTerminalOrderLists: jest.fn(), recordOrderList: jest.fn() };
			const tradeLedger = { isEnabled: jest.fn(() => true), isConfigured: jest.fn(() => true), recordOrderFills: jest.fn() };
			const portfolioRiskGuard = { refreshStatus: jest.fn() };
			const getBinanceConfig = jest.fn(() => ({ enabled: true, environment: 'demo' }));
			const reconciler = createBracketOrderReconciler({
				orderService,
				bracketStorage,
				tradeLedger,
				portfolioRiskGuard,
				getBinanceConfig,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			try {
				expect(reconciler.isEnabled()).toBe(false);
				expect(getReconcilerSettings().enabled).toBe(false);
				expect(reconciler.getStatus()).toMatchObject({ enabled: false, running: false, sweepsRun: 0 });
				expect(reconciler.startWorker({ source: 'web' })).toBe(false);
				expect(await reconciler.runSweep()).toMatchObject({ skipped: true, reason: 'disabled' });
				await new Promise((resolve) => setTimeout(resolve, 25));

				expect(reconciler.getStatus()).toMatchObject({ enabled: false, running: false, sweepsRun: 0 });
				expect(bracketStorage.listNonTerminalOrderLists).not.toHaveBeenCalled();
				expect(bracketStorage.recordOrderList).not.toHaveBeenCalled();
				expect(orderService.getOrders).not.toHaveBeenCalled();
				expect(tradeLedger.recordOrderFills).not.toHaveBeenCalled();
				expect(portfolioRiskGuard.refreshStatus).not.toHaveBeenCalled();
				expect(getBinanceConfig).not.toHaveBeenCalled();
			} finally {
				await reconciler.stopWorker({ drain: true });
			}
		});

		test('keeps production opt-in enabled when both flags are true outside preview', () => {
			process.env.NODE_ENV = 'production';
			process.env.pm_id = '0';
			process.env.name = 'cabros-bot';
			process.env.pm_cwd = '/srv/cabros-bot/prod';
			process.env.IS_PULL_REQUEST = 'false';

			const reconciler = createBracketOrderReconciler({
				orderService: { getOrders: jest.fn() },
				log: { info: jest.fn(), warn: jest.fn() },
			});

			expect(reconciler.isEnabled()).toBe(true);
			expect(getReconcilerSettings().enabled).toBe(true);
		});
	});

	describe('trading-order-updated SSE events (#1683)', () => {
		test('emits trading-order-updated on status transition with allow-listed fields and skips unchanged resting orders', async () => {
			process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
			process.env.ENABLE_BINANCE_TRADING = 'true';
			process.env.ENABLE_TRADE_LEDGER = 'true';

			const firestore = createInMemoryFirestore();
			const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
			const sseService = { broadcast: jest.fn() };
			const tradeLedger = new TradeLedgerService({
				firestore,
				sseService,
				metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() },
			});

			await bracketStorage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				orderList: makeBracketDoc({ listClientOrderId: 'bkt-sse-1', orderListId: 7701, status: 'EXECUTING' }).orderList,
				request: { origin: 'auto_trade', alertId: 'alert-sse-1' },
			});

			const restingList = makeBracketDoc({ listClientOrderId: 'bkt-sse-1', orderListId: 7701, status: 'EXECUTING' }).orderList;
			const filledList = makeFilledOrderList({ listClientOrderId: 'bkt-sse-1', orderListId: 7701, exitType: 'LIMIT_MAKER', tradeBaseId: 2100 });

			let callIdx = 0;
			const orderService = {
				getOrders: jest.fn(async () => {
					callIdx += 1;
					const orderList = callIdx === 1 ? restingList : filledList;
					await bracketStorage.recordOrderList({ environment: 'demo', symbol: 'BTCUSDT', orderList });
					return {
						success: true,
						environment: 'demo',
						origin: 'auto_trade',
						orderList,
					};
				}),
			};

			const reconciler = createBracketOrderReconciler({
				orderService,
				bracketStorage,
				tradeLedger,
				portfolioRiskGuard: { refreshStatus: jest.fn() },
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				sseService,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			// First sweep: status unchanged (EXECUTING -> EXECUTING), 0 fills -> no trading-order-updated
			await reconciler.runSweep();
			expect(sseService.broadcast).not.toHaveBeenCalled();

			// Second sweep: transitions EXECUTING -> ALL_DONE and records 2 fills
			await reconciler.runSweep();
			const orderCalls = sseService.broadcast.mock.calls.filter(([evt]) => evt === 'trading-order-updated');
			expect(orderCalls).toHaveLength(1);
			const payload = orderCalls[0][1];
			expect(payload).toEqual({
				environment: 'demo',
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'BRACKET_LIMIT',
				action: 'RECONCILE',
				status: 'ALL_DONE',
				orderId: null,
				orderListId: 7701,
				origin: 'auto_trade',
				timestamp: expect.any(String),
			});
			expect(Object.keys(payload).sort()).toEqual([
				'action', 'environment', 'orderId', 'orderListId', 'origin', 'side', 'status', 'symbol', 'timestamp', 'type',
			]);
			for (const forbidden of ['actor', 'email', 'pausedBy', 'apiKey', 'rawText', 'chatId']) {
				expect(payload).not.toHaveProperty(forbidden);
			}
		});

		test('emits trading-order-updated when partial fills are recorded even if list status stays EXECUTING, and fails open if broadcast throws', async () => {
			process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
			process.env.ENABLE_BINANCE_TRADING = 'true';
			process.env.ENABLE_TRADE_LEDGER = 'true';

			const firestore = createInMemoryFirestore();
			const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
			const sseService = {
				broadcast: jest.fn(() => {
					throw new Error('sse failure');
				}),
			};
			const tradeLedger = new TradeLedgerService({
				firestore,
				sseService,
				metrics: { recordWriteSuccess: jest.fn(), recordWriteFailure: jest.fn(), recordReadSuccess: jest.fn(), recordReadFailure: jest.fn() },
			});

			await firestore.collection(ORDER_COLLECTION).doc('demo_sse_partial').set(makeBracketDoc({ listClientOrderId: 'bkt-sse-p', orderListId: 7702, status: 'EXECUTING' }));
			const partialOrderList = {
				orderListId: 7702,
				listClientOrderId: 'bkt-sse-p',
				symbol: 'BTCUSDT',
				listOrderStatus: 'EXECUTING',
				listStatusType: 'EXEC_STARTED',
				orderReports: [
					{
						orderId: 21,
						clientOrderId: 'bkt-sse-p-entry',
						symbol: 'BTCUSDT',
						side: 'BUY',
						type: 'LIMIT',
						status: 'PARTIALLY_FILLED',
						executedQty: '0.5',
						transactTime: Date.parse('2026-12-21T01:10:00.000Z'),
						fills: [{ tradeId: 8801, price: '100', qty: '0.5', commission: '0', commissionAsset: 'USDT', time: Date.parse('2026-12-21T01:10:00.000Z') }],
					},
				],
			};

			const reconciler = createBracketOrderReconciler({
				orderService: {
					getOrders: jest.fn(async () => ({
						success: true,
						environment: 'demo',
						origin: 'auto_trade',
						orderList: partialOrderList,
					})),
				},
				bracketStorage,
				tradeLedger,
				portfolioRiskGuard: { refreshStatus: jest.fn() },
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				sseService,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const summary = await reconciler.runSweep();
			expect(summary).toMatchObject({ checked: 1, fillsWritten: 1, errors: 0 });
			expect(sseService.broadcast).toHaveBeenCalledWith('trading-order-updated', expect.objectContaining({
				environment: 'demo',
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'BRACKET_LIMIT',
				action: 'RECONCILE',
				status: 'EXECUTING',
				orderId: null,
				orderListId: 7702,
				origin: 'auto_trade',
			}));
		});

		test('emits side: null rather than fabricating an inverted side when record.request.side is missing and orderReports has only exit legs', async () => {
			process.env.ENABLE_BRACKET_AUTO_RECONCILE = 'true';
			process.env.ENABLE_BINANCE_TRADING = 'true';
			process.env.ENABLE_TRADE_LEDGER = 'false';

			const sseService = { broadcast: jest.fn() };
			const exitOnlyOrderList = {
				orderListId: 7703,
				listClientOrderId: 'bkt-sse-exit-only',
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				listStatusType: 'ALL_DONE',
				orderReports: [
					{
						orderId: 31,
						clientOrderId: 'bkt-sse-exit-only-tp',
						symbol: 'BTCUSDT',
						side: 'SELL',
						type: 'LIMIT_MAKER',
						status: 'FILLED',
						executedQty: '1',
					},
					{
						orderId: 32,
						clientOrderId: 'bkt-sse-exit-only-sl',
						symbol: 'BTCUSDT',
						side: 'SELL',
						type: 'STOP_LOSS_LIMIT',
						status: 'EXPIRED',
						executedQty: '0',
					},
				],
			};

			const bracketStorage = {
				listNonTerminalOrderLists: jest.fn(async () => ({
					orders: [{
						id: 'demo:bkt-sse-exit-only',
						environment: 'demo',
						symbol: 'BTCUSDT',
						listClientOrderId: 'bkt-sse-exit-only',
						orderListId: 7703,
						status: 'EXECUTING',
						request: { origin: 'auto_trade' },
						orderList: {
							orderListId: 7703,
							listClientOrderId: 'bkt-sse-exit-only',
							symbol: 'BTCUSDT',
							listOrderStatus: 'EXECUTING',
							orderReports: exitOnlyOrderList.orderReports,
						},
					}],
					nextCursor: null,
					nextCursorId: null,
				})),
			};

			const reconciler = createBracketOrderReconciler({
				orderService: {
					getOrders: jest.fn(async () => ({
						success: true,
						environment: 'demo',
						origin: 'auto_trade',
						orderList: exitOnlyOrderList,
					})),
				},
				bracketStorage,
				tradeLedger: { isEnabled: () => false, isConfigured: () => false },
				portfolioRiskGuard: { refreshStatus: jest.fn() },
				getBinanceConfig: () => ({ enabled: true, environment: 'demo' }),
				sseService,
				log: { info: jest.fn(), warn: jest.fn() },
			});

			const summary = await reconciler.runSweep();
			expect(summary).toMatchObject({ checked: 1, terminal: 1, errors: 0 });
			expect(sseService.broadcast).toHaveBeenCalledTimes(1);
			expect(sseService.broadcast).toHaveBeenCalledWith('trading-order-updated', expect.objectContaining({
				environment: 'demo',
				symbol: 'BTCUSDT',
				side: null,
				type: 'BRACKET_LIMIT',
				action: 'RECONCILE',
				status: 'ALL_DONE',
				orderId: null,
				orderListId: 7703,
				origin: 'auto_trade',
			}));
		});
	});
});
