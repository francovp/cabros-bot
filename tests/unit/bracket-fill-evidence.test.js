'use strict';

const {
	hydrateOrderListReports,
} = require('../../src/services/trading/BinanceOrderService');
const {
	hasCompleteFillEvidence,
	createBracketOrderReconciler,
} = require('../../src/services/trading/BracketOrderReconciler');
const {
	createBinanceBracketOrderStorageService,
} = require('../../src/services/trading/BinanceBracketOrderStorageService');
const { TradeLedgerService } = require('../../src/services/trading/TradeLedgerService');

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

describe('bracket fill evidence completeness (#1752)', () => {
	describe('hydrateOrderListReports', () => {
		test('marks reportReadMissing when reconcileOrder returns null and no report exists', async () => {
			const client = {
				getOrder: jest.fn(async () => {
					const err = new Error('Order does not exist.');
					err.code = -2013;
					throw err;
				}),
			};
			const orderList = {
				orderListId: 9001,
				listClientOrderId: 'bkt-meta-only',
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				orders: [{ symbol: 'BTCUSDT', orderId: 101, clientOrderId: 'fixture-101' }],
			};

			const hydrated = await hydrateOrderListReports(client, orderList, 1000);
			expect(hydrated.reportReadUnavailable).toBe(false);
			expect(hydrated.reportReadMissing).toBe(true);
			expect(hasCompleteFillEvidence(hydrated)).toBe(false);
		});

		test('preserves reportReadUnavailable=false for an explicit zero CANCELED report when lookup returns null', async () => {
			const client = {
				getOrder: jest.fn(async () => {
					const err = new Error('Order does not exist.');
					err.code = -2013;
					throw err;
				}),
			};
			const orderList = {
				orderListId: 9002,
				listClientOrderId: 'bkt-explicit-zero',
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				orders: [{ symbol: 'BTCUSDT', orderId: 102, clientOrderId: 'fixture-102' }],
				orderReports: [
					{
						orderId: 102,
						clientOrderId: 'fixture-102',
						symbol: 'BTCUSDT',
						side: 'BUY',
						status: 'CANCELED',
						executedQty: '0',
						fills: [],
					},
				],
			};

			const hydrated = await hydrateOrderListReports(client, orderList, 1000);
			expect(hydrated.reportReadUnavailable).toBe(false);
			expect(hasCompleteFillEvidence(hydrated)).toBe(true);
		});

		test('marks reportReadMissing when existing report has missing or invalid executedQty and lookup returns null', async () => {
			const client = {
				getOrder: jest.fn(async () => {
					const err = new Error('Order does not exist.');
					err.code = -2013;
					throw err;
				}),
			};
			for (const executedQty of [undefined, null, '', 'invalid', '-0.001']) {
				const orderList = {
					orderListId: 9003,
					listClientOrderId: 'bkt-bad-qty',
					symbol: 'BTCUSDT',
					listOrderStatus: 'ALL_DONE',
					orders: [{ symbol: 'BTCUSDT', orderId: 103, clientOrderId: 'fixture-103' }],
					orderReports: [
						{
							orderId: 103,
							clientOrderId: 'fixture-103',
							symbol: 'BTCUSDT',
							side: 'BUY',
							status: 'FILLED',
							executedQty,
						},
					],
				};
				const hydrated = await hydrateOrderListReports(client, orderList, 1000);
				expect(hydrated.reportReadUnavailable).toBe(false);
				expect(hydrated.reportReadMissing).toBe(true);
				expect(hasCompleteFillEvidence(hydrated)).toBe(false);
			}
		});

		test('marks reportReadUnavailable when getOrder throws on a terminal report lacking executedQty', async () => {
			const client = {
				getOrder: jest.fn(async () => {
					throw new Error('timeout');
				}),
			};
			const orderList = {
				orderListId: 9004,
				listClientOrderId: 'bkt-throw',
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				orders: [{ symbol: 'BTCUSDT', orderId: 104, clientOrderId: 'fixture-104' }],
				orderReports: [
					{
						orderId: 104,
						clientOrderId: 'fixture-104',
						symbol: 'BTCUSDT',
						side: 'BUY',
						status: 'FILLED',
					},
				],
			};

			const hydrated = await hydrateOrderListReports(client, orderList, 1000);
			expect(hydrated.reportReadUnavailable).toBe(true);
			expect(hasCompleteFillEvidence(hydrated)).toBe(false);
		});

		test('hydrates positive executedQty order with unique fills cleanly', async () => {
			const client = {
				getOrder: jest.fn(async () => ({
					orderId: 105,
					clientOrderId: 'fixture-105',
					symbol: 'BTCUSDT',
					side: 'BUY',
					status: 'FILLED',
					executedQty: '0.002',
				})),
				getAccountTradeList: jest.fn(async () => [
					{ id: 7, orderId: 105, symbol: 'BTCUSDT', qty: '0.001', price: '50000', commission: '0', commissionAsset: 'USDT' },
					{ id: 8, orderId: 105, symbol: 'BTCUSDT', qty: '0.001', price: '50100', commission: '0', commissionAsset: 'USDT' },
				]),
			};
			const orderList = {
				orderListId: 9005,
				listClientOrderId: 'bkt-hydrated-ok',
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				orders: [{ symbol: 'BTCUSDT', orderId: 105, clientOrderId: 'fixture-105' }],
			};

			const hydrated = await hydrateOrderListReports(client, orderList, 1000);
			expect(hydrated.reportReadUnavailable).toBe(false);
			expect(hasCompleteFillEvidence(hydrated)).toBe(true);
		});
	});

	describe('hasCompleteFillEvidence', () => {
		test('rejects metadata-only terminal leg without executedQty', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orders: [{ symbol: 'BTCUSDT', orderId: 101, clientOrderId: 'fixture-101' }],
				orderReports: [{ symbol: 'BTCUSDT', orderId: 101, clientOrderId: 'fixture-101' }],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(false);
		});

		test('rejects invalid or negative executedQty values', () => {
			for (const executedQty of [undefined, null, '', 'abc', '-0.001', '-1']) {
				const orderList = {
					symbol: 'BTCUSDT',
					listOrderStatus: 'ALL_DONE',
					reportReadUnavailable: false,
					orderReports: [
						{ symbol: 'BTCUSDT', orderId: 101, status: 'CANCELED', executedQty, fills: [] },
					],
				};
				expect(hasCompleteFillEvidence(orderList)).toBe(false);
			}
		});

		test('accepts legitimate explicit zero CANCELED leg without fills', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orderReports: [
					{ symbol: 'BTCUSDT', orderId: 101, status: 'CANCELED', executedQty: '0', fills: [] },
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(true);
		});

		test('rejects contradictory explicit zero leg carrying fills', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orderReports: [
					{
						symbol: 'BTCUSDT',
						orderId: 101,
						status: 'CANCELED',
						executedQty: '0',
						fills: [{ tradeId: 1, qty: '0.001', price: '50000' }],
					},
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(false);
		});

		test('counts distinct valid trade identities so duplicate fills below executedQty stay incomplete', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orderReports: [
					{
						symbol: 'BTCUSDT',
						orderId: 101,
						status: 'FILLED',
						executedQty: '0.002',
						fills: [
							{ tradeId: 7, qty: '0.001', price: '50000' },
							{ tradeId: 7, qty: '0.001', price: '50000' },
						],
					},
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(false);
		});

		test('deduplicates identical tradeId across reports in the same orderList', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orderReports: [
					{
						symbol: 'BTCUSDT',
						orderId: 101,
						status: 'FILLED',
						executedQty: '0.001',
						fills: [{ tradeId: 7, qty: '0.001', price: '50000' }],
					},
					{
						symbol: 'BTCUSDT',
						orderId: 102,
						status: 'FILLED',
						executedQty: '0.001',
						fills: [{ tradeId: 7, qty: '0.001', price: '50000' }],
					},
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(false);
		});

		test('accepts identical duplicate fills when unique sum equals executedQty', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orderReports: [
					{
						symbol: 'BTCUSDT',
						orderId: 101,
						status: 'FILLED',
						executedQty: '0.001',
						fills: [
							{ tradeId: 7, qty: '0.001', price: '50000' },
							{ tradeId: 7, qty: '0.001', price: '50000' },
						],
					},
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(true);
		});

		test('rejects contradictory duplicate fills sharing tradeId', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orderReports: [
					{
						symbol: 'BTCUSDT',
						orderId: 101,
						status: 'FILLED',
						executedQty: '0.001',
						fills: [
							{ tradeId: 7, qty: '0.001', price: '50000' },
							{ tradeId: 7, qty: '0.001', price: '51000' },
						],
					},
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(false);
		});

		test('rejects fills with zero/negative price or quantity, missing tradeId, or non-object entries', () => {
			const badFills = [
				null,
				{ tradeId: '', qty: '0.001', price: '50000' },
				{ qty: '0.001', price: '50000' },
				{ tradeId: 1, qty: '0', price: '50000' },
				{ tradeId: 1, qty: '-0.001', price: '50000' },
				{ tradeId: 1, qty: '0.001', price: '0' },
				{ tradeId: 1, qty: '0.001', price: '-50000' },
				{ tradeId: 1, qty: 'bad', price: '50000' },
			];
			for (const badFill of badFills) {
				const orderList = {
					symbol: 'BTCUSDT',
					listOrderStatus: 'ALL_DONE',
					reportReadUnavailable: false,
					orderReports: [
						{
							symbol: 'BTCUSDT',
							orderId: 101,
							status: 'FILLED',
							executedQty: '0.001',
							fills: [badFill],
						},
					],
				};
				expect(hasCompleteFillEvidence(orderList)).toBe(false);
			}
		});

		test('rejects fills whose unique total exceeds executedQty', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orderReports: [
					{
						symbol: 'BTCUSDT',
						orderId: 101,
						status: 'FILLED',
						executedQty: '0.001',
						fills: [
							{ tradeId: 7, qty: '0.001', price: '50000' },
							{ tradeId: 8, qty: '0.001', price: '50000' },
						],
					},
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(false);
		});

		test('rejects when an order in orders has no matching report in orderReports', () => {
			const orderList = {
				symbol: 'BTCUSDT',
				listOrderStatus: 'ALL_DONE',
				reportReadUnavailable: false,
				orders: [
					{ symbol: 'BTCUSDT', orderId: 101, clientOrderId: 'c-101' },
					{ symbol: 'BTCUSDT', orderId: 102, clientOrderId: 'c-102' },
				],
				orderReports: [
					{ symbol: 'BTCUSDT', orderId: 101, clientOrderId: 'c-101', status: 'CANCELED', executedQty: '0', fills: [] },
				],
			};
			expect(hasCompleteFillEvidence(orderList)).toBe(false);
		});
	});

	describe('reconciler pendingFillReconcile state transitions', () => {
		const originalEnv = process.env;

		beforeEach(() => {
			process.env = {
				...originalEnv,
				ENABLE_BRACKET_AUTO_RECONCILE: 'true',
				ENABLE_BINANCE_TRADING: 'true',
				ENABLE_TRADE_LEDGER: 'true',
			};
		});

		afterEach(() => {
			process.env = originalEnv;
		});

		test('keeps pendingFillReconcile true for metadata-only and duplicated incomplete fills, then clears on valid unique fills', async () => {
			const firestore = createInMemoryFirestore();
			const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
			const tradeLedger = new TradeLedgerService({
				firestore,
				metrics: {
					recordWriteSuccess: jest.fn(),
					recordWriteFailure: jest.fn(),
					recordReadSuccess: jest.fn(),
					recordReadFailure: jest.fn(),
				},
			});

			await bracketStorage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				orderList: {
					orderListId: 7771,
					listClientOrderId: 'bkt-1752',
					symbol: 'BTCUSDT',
					listOrderStatus: 'EXECUTING',
					listStatusType: 'EXEC_STARTED',
					orderReports: [
						{ orderId: 1, clientOrderId: 'bkt-1752-1', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', status: 'NEW', executedQty: '0', fills: [] },
					],
				},
				request: { origin: 'auto_trade', alertId: 'alert-1752' },
			});

			let callCount = 0;
			const orderService = {
				getOrders: jest.fn(async () => {
					callCount += 1;
					if (callCount === 1) {
						// Metadata-only terminal leg even when reportReadUnavailable is false.
						return {
							success: true,
							environment: 'demo',
							origin: 'auto_trade',
							orderList: {
								orderListId: 7771,
								listClientOrderId: 'bkt-1752',
								symbol: 'BTCUSDT',
								listOrderStatus: 'ALL_DONE',
								listStatusType: 'ALL_DONE',
								reportReadUnavailable: false,
								orders: [{ symbol: 'BTCUSDT', orderId: 1, clientOrderId: 'bkt-1752-1' }],
								orderReports: [{ symbol: 'BTCUSDT', orderId: 1, clientOrderId: 'bkt-1752-1' }],
							},
						};
					}
					if (callCount === 2) {
						// Duplicate fills totaling only 0.001 unique qty against executedQty 0.002.
						return {
							success: true,
							environment: 'demo',
							origin: 'auto_trade',
							orderList: {
								orderListId: 7771,
								listClientOrderId: 'bkt-1752',
								symbol: 'BTCUSDT',
								listOrderStatus: 'ALL_DONE',
								listStatusType: 'ALL_DONE',
								reportReadUnavailable: false,
								orders: [{ symbol: 'BTCUSDT', orderId: 1, clientOrderId: 'bkt-1752-1' }],
								orderReports: [
									{
										orderId: 1,
										clientOrderId: 'bkt-1752-1',
										symbol: 'BTCUSDT',
										side: 'BUY',
										type: 'LIMIT',
										status: 'FILLED',
										executedQty: '0.002',
										fills: [
											{ tradeId: 7, qty: '0.001', price: '50000', commission: '0', commissionAsset: 'USDT' },
											{ tradeId: 7, qty: '0.001', price: '50000', commission: '0', commissionAsset: 'USDT' },
										],
									},
								],
							},
						};
					}
					// Valid complete unique fills summing exactly to 0.002.
					return {
						success: true,
						environment: 'demo',
						origin: 'auto_trade',
						orderList: {
							orderListId: 7771,
							listClientOrderId: 'bkt-1752',
							symbol: 'BTCUSDT',
							listOrderStatus: 'ALL_DONE',
							listStatusType: 'ALL_DONE',
							reportReadUnavailable: false,
							orders: [{ symbol: 'BTCUSDT', orderId: 1, clientOrderId: 'bkt-1752-1' }],
							orderReports: [
								{
									orderId: 1,
									clientOrderId: 'bkt-1752-1',
									symbol: 'BTCUSDT',
									side: 'BUY',
									type: 'LIMIT',
									status: 'FILLED',
									executedQty: '0.002',
									fills: [
										{ tradeId: 7, qty: '0.001', price: '50000', commission: '0', commissionAsset: 'USDT' },
										{ tradeId: 8, qty: '0.001', price: '50100', commission: '0', commissionAsset: 'USDT' },
									],
								},
							],
						},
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

			await reconciler.runSweep();
			let stored = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-1752' });
			expect(stored.pendingFillReconcile).toBe(true);

			await reconciler.runSweep();
			stored = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-1752' });
			expect(stored.pendingFillReconcile).toBe(true);

			await reconciler.runSweep();
			stored = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-1752' });
			expect(stored.pendingFillReconcile).toBe(false);
		});

		test('clears pendingFillReconcile for legitimate explicit zero CANCELED terminal leg', async () => {
			const firestore = createInMemoryFirestore();
			const bracketStorage = createBinanceBracketOrderStorageService({ getFirestore: () => firestore });
			const tradeLedger = new TradeLedgerService({
				firestore,
				metrics: {
					recordWriteSuccess: jest.fn(),
					recordWriteFailure: jest.fn(),
					recordReadSuccess: jest.fn(),
					recordReadFailure: jest.fn(),
				},
			});

			await bracketStorage.recordOrderList({
				environment: 'demo',
				symbol: 'BTCUSDT',
				orderList: {
					orderListId: 7772,
					listClientOrderId: 'bkt-1752-zero',
					symbol: 'BTCUSDT',
					listOrderStatus: 'EXECUTING',
					listStatusType: 'EXEC_STARTED',
					orderReports: [
						{ orderId: 1, clientOrderId: 'bkt-1752-zero-1', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', status: 'NEW', executedQty: '0', fills: [] },
					],
				},
				request: { origin: 'auto_trade', alertId: 'alert-1752-zero' },
			});

			const orderService = {
				getOrders: jest.fn(async () => ({
					success: true,
					environment: 'demo',
					origin: 'auto_trade',
					orderList: {
						orderListId: 7772,
						listClientOrderId: 'bkt-1752-zero',
						symbol: 'BTCUSDT',
						listOrderStatus: 'ALL_DONE',
						listStatusType: 'ALL_DONE',
						reportReadUnavailable: false,
						orders: [{ symbol: 'BTCUSDT', orderId: 1, clientOrderId: 'bkt-1752-zero-1' }],
						orderReports: [
							{
								orderId: 1,
								clientOrderId: 'bkt-1752-zero-1',
								symbol: 'BTCUSDT',
								side: 'BUY',
								type: 'LIMIT',
								status: 'CANCELED',
								executedQty: '0',
								fills: [],
							},
						],
					},
				})),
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
			const stored = await bracketStorage.getBracketOrder({ environment: 'demo', listClientOrderId: 'bkt-1752-zero' });
			expect(stored.pendingFillReconcile).toBe(false);
		});
	});
});
