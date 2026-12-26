'use strict';

const mockBroadcast = jest.fn();
const mockPlaceOrder = jest.fn();
const mockCancelOrder = jest.fn();
const mockPause = jest.fn();
const mockResume = jest.fn();
const mockReadReason = jest.fn((body) => body?.reason ?? null);
const mockResolveAmbiguousReservation = jest.fn();
const mockGetAmbiguousCount = jest.fn(() => 0);

jest.mock('../../src/services/sse/AdminSseService', () => ({
	adminSseService: {
		broadcast: (...args) => mockBroadcast(...args),
	},
}));

jest.mock('../../src/services/trading/BinanceOrderService', () => {
	class BinanceOrderRequestError extends Error {}
	class BinanceOrderServiceError extends Error {}
	return {
		BinanceOrderRequestError,
		BinanceOrderServiceError,
		deriveClientOrderId: () => 'derived-cid',
		binanceOrderService: {
			placeOrder: (...args) => mockPlaceOrder(...args),
			cancelOrder: (...args) => mockCancelOrder(...args),
		},
	};
});

jest.mock('../../src/services/trading/BinanceOrderAuditService', () => ({
	binanceOrderAuditService: {
		recordMutation: jest.fn().mockResolvedValue(null),
	},
}));

jest.mock('../../src/services/trading/TradeLedgerService', () => ({
	tradeLedgerService: {
		recordOrderFills: jest.fn().mockResolvedValue({ written: 0, duplicates: 0, failed: 0 }),
	},
}));

jest.mock('../../src/services/trading/TradingControlService', () => {
	const actual = jest.requireActual('../../src/services/trading/TradingControlService');
	return {
		...actual,
		tradingControlService: {
			pause: (...args) => mockPause(...args),
			resume: (...args) => mockResume(...args),
			readReason: (...args) => mockReadReason(...args),
		},
	};
});

jest.mock('../../src/services/trading/AutoTradeReservationService', () => ({
	resolveAmbiguousReservation: (...args) => mockResolveAmbiguousReservation(...args),
	getAmbiguousCount: () => mockGetAmbiguousCount(),
}));

const {
	postBinanceOrder,
	deleteBinanceOrder,
} = require('../../src/controllers/trading/binanceOrders');
const {
	postBinancePause,
	postBinanceResume,
} = require('../../src/controllers/trading/binanceTradingControl');
const {
	postResolveAmbiguousReservation,
} = require('../../src/controllers/trading/binanceReconciliation');
const { TradingControlState } = require('../../src/services/trading/TradingControlService');

const FORBIDDEN_KEYS = [
	'actor',
	'email',
	'uid',
	'pausedBy',
	'resumedBy',
	'lastChangedBy',
	'apiKey',
	'rawText',
	'chatId',
];

function createMockRes() {
	return {
		statusCode: 200,
		body: null,
		status(code) {
			this.statusCode = code;
			return this;
		},
		json(payload) {
			this.body = payload;
			return this;
		},
	};
}

function assertNoForbiddenKeys(payload) {
	for (const key of FORBIDDEN_KEYS) {
		expect(payload).not.toHaveProperty(key);
	}
}

describe('Trading controller SSE lifecycle events (#1683)', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	describe('trading-order-updated from binanceOrders', () => {
		it('emits trading-order-updated on live single order PLACE and skips dryRun', async () => {
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: true,
				environment: 'testnet',
				order: { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: '50' },
			});
			const dryRes = createMockRes();
			await postBinanceOrder({
				body: { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: 50, dryRun: true },
				headers: {},
			}, dryRes);
			expect(dryRes.statusCode).toBe(200);
			expect(mockBroadcast).not.toHaveBeenCalled();

			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'testnet',
				origin: 'manual',
				order: {
					symbol: 'BTCUSDT',
					side: 'BUY',
					type: 'MARKET',
					status: 'FILLED',
					orderId: 4242,
				},
			});
			const liveRes = createMockRes();
			await postBinanceOrder({
				body: { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: 50, dryRun: false },
				headers: {},
			}, liveRes);
			expect(liveRes.statusCode).toBe(201);
			expect(mockBroadcast).toHaveBeenCalledTimes(1);
			expect(mockBroadcast).toHaveBeenCalledWith('trading-order-updated', {
				environment: 'testnet',
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'MARKET',
				action: 'PLACE',
				status: 'FILLED',
				orderId: 4242,
				orderListId: null,
				origin: 'manual',
				timestamp: expect.any(String),
			});
			const payload = mockBroadcast.mock.calls[0][1];
			expect(Object.keys(payload).sort()).toEqual([
				'action', 'environment', 'orderId', 'orderListId', 'origin', 'side', 'status', 'symbol', 'timestamp', 'type',
			]);
			assertNoForbiddenKeys(payload);
		});

		it('emits trading-order-updated on live BRACKET_LIMIT PLACE with orderListId and fails open if broadcast throws', async () => {
			mockBroadcast.mockImplementationOnce(() => {
				throw new Error('sse error');
			});
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'demo',
				origin: 'alert',
				orderList: {
					symbol: 'ETHUSDT',
					orderListId: 7788,
					listOrderStatus: 'EXECUTING',
					orderReports: [
						{ orderId: 1, side: 'BUY', type: 'LIMIT', status: 'NEW' },
					],
				},
			});

			const res = createMockRes();
			await postBinanceOrder({
				body: { symbol: 'ETHUSDT', side: 'BUY', type: 'BRACKET_LIMIT', dryRun: false },
				headers: {},
			}, res);

			expect(res.statusCode).toBe(201);
			expect(mockBroadcast).toHaveBeenCalledWith('trading-order-updated', {
				environment: 'demo',
				symbol: 'ETHUSDT',
				side: 'BUY',
				type: 'BRACKET_LIMIT',
				action: 'PLACE',
				status: 'EXECUTING',
				orderId: null,
				orderListId: 7788,
				origin: 'alert',
				timestamp: expect.any(String),
			});
		});

		it('does not invert side from exit-only BRACKET_LIMIT orderReports and normalizes blank/boolean orderListId to null', async () => {
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'demo',
				origin: 'manual',
				orderList: {
					symbol: 'ETHUSDT',
					orderListId: 7789,
					listOrderStatus: 'EXECUTING',
					orderReports: [
						{ orderId: 2, side: 'SELL', type: 'LIMIT_MAKER', status: 'NEW' },
						{ orderId: 3, side: 'SELL', type: 'STOP_LOSS_LIMIT', status: 'NEW' },
					],
				},
			});

			const bracketRes = createMockRes();
			await postBinanceOrder({
				body: { symbol: 'ETHUSDT', side: 'BUY', type: 'BRACKET_LIMIT', dryRun: false },
				headers: {},
			}, bracketRes);

			expect(bracketRes.statusCode).toBe(201);
			expect(mockBroadcast).toHaveBeenCalledWith('trading-order-updated', expect.objectContaining({
				symbol: 'ETHUSDT',
				side: 'BUY',
				type: 'BRACKET_LIMIT',
				action: 'PLACE',
				orderListId: 7789,
			}));

			for (const blankOrderListId of ['', ' ', false]) {
				mockPlaceOrder.mockResolvedValueOnce({
					success: true,
					dryRun: false,
					environment: 'testnet',
					origin: 'manual',
					order: {
						symbol: 'BTCUSDT',
						side: 'BUY',
						type: 'MARKET',
						status: 'FILLED',
						orderId: 5001,
						orderListId: blankOrderListId,
					},
				});

				const singleRes = createMockRes();
				await postBinanceOrder({
					body: { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: 50, dryRun: false },
					headers: {},
				}, singleRes);

				expect(singleRes.statusCode).toBe(201);
				expect(mockBroadcast).toHaveBeenLastCalledWith('trading-order-updated', expect.objectContaining({
					orderId: 5001,
					orderListId: null,
				}));
			}
		});

		it('emits trading-order-updated on CANCEL and fails open if broadcast throws', async () => {
			mockCancelOrder.mockResolvedValueOnce({
				success: true,
				environment: 'testnet',
				cancelled: true,
				order: {
					symbol: 'BTCUSDT',
					side: 'SELL',
					type: 'LIMIT',
					status: 'CANCELED',
					orderId: 9001,
					orderListId: -1,
				},
			});

			const res = createMockRes();
			await deleteBinanceOrder({
				body: { symbol: 'BTCUSDT', orderId: 9001 },
				headers: {},
			}, res);

			expect(res.statusCode).toBe(200);
			expect(mockBroadcast).toHaveBeenCalledTimes(1);
			expect(mockBroadcast).toHaveBeenCalledWith('trading-order-updated', {
				environment: 'testnet',
				symbol: 'BTCUSDT',
				side: 'SELL',
				type: 'LIMIT',
				action: 'CANCEL',
				status: 'CANCELED',
				orderId: 9001,
				orderListId: null,
				origin: null,
				timestamp: expect.any(String),
			});
			const payload = mockBroadcast.mock.calls[0][1];
			expect(Object.keys(payload).sort()).toEqual([
				'action', 'environment', 'orderId', 'orderListId', 'origin', 'side', 'status', 'symbol', 'timestamp', 'type',
			]);
			assertNoForbiddenKeys(payload);

			mockBroadcast.mockImplementationOnce(() => {
				throw new Error('sse error');
			});
			mockCancelOrder.mockResolvedValueOnce({
				success: true,
				environment: 'testnet',
				cancelled: true,
				order: { symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', status: 'CANCELED', orderId: 9002 },
			});
			const res2 = createMockRes();
			await deleteBinanceOrder({ body: { symbol: 'BTCUSDT', orderId: 9002 }, headers: {} }, res2);
			expect(res2.statusCode).toBe(200);
		});
	});

	describe('trading-control-changed from binanceTradingControl', () => {
		it('emits sanitized trading-control-changed on pause and resume without actor/email/UID/API key and fails open', async () => {
			const pausedState = new TradingControlState({
				paused: true,
				pausedBy: 'operator@example.com',
				pausedReason: 'volatility spike',
				lastAction: 'pause',
			});
			mockPause.mockResolvedValueOnce(pausedState);

			const pauseRes = createMockRes();
			await postBinancePause({
				body: { reason: 'operator@example.com token-secret-123' },
				adminUser: { email: 'operator@example.com', uid: 'uid-secret-123' },
				headers: { 'x-api-key': 'secret-api-key' },
			}, pauseRes);

			expect(pauseRes.statusCode).toBe(200);
			expect(mockBroadcast).toHaveBeenCalledTimes(1);
			expect(mockBroadcast).toHaveBeenCalledWith('trading-control-changed', {
				action: 'pause',
				paused: true,
				effectiveState: 'paused',
				reason: null,
				timestamp: expect.any(String),
			});
			const pausePayload = mockBroadcast.mock.calls[0][1];
			expect(Object.keys(pausePayload).sort()).toEqual([
				'action', 'effectiveState', 'paused', 'reason', 'timestamp',
			]);
			assertNoForbiddenKeys(pausePayload);

			const resumedState = new TradingControlState({
				paused: false,
				resumedBy: 'operator@example.com',
				lastAction: 'resume',
			});
			mockResume.mockResolvedValueOnce(resumedState);
			mockBroadcast.mockImplementationOnce(() => {
				throw new Error('sse error');
			});

			const resumeRes = createMockRes();
			await postBinanceResume({
				body: { reason: 'resolved' },
				adminUser: { email: 'operator@example.com', uid: 'uid-secret-123' },
				headers: {},
			}, resumeRes);

			expect(resumeRes.statusCode).toBe(200);
			expect(mockBroadcast).toHaveBeenCalledTimes(2);
			expect(mockBroadcast).toHaveBeenNthCalledWith(2, 'trading-control-changed', {
				action: 'resume',
				paused: false,
				effectiveState: 'open',
				reason: null,
				timestamp: expect.any(String),
			});
			assertNoForbiddenKeys(mockBroadcast.mock.calls[1][1]);
		});
	});

	describe('trading-reconciliation-updated from binanceReconciliation', () => {
		it('emits only when !outcome.idempotent and fails open if broadcast throws', async () => {
			mockGetAmbiguousCount.mockReturnValue(2);
			mockResolveAmbiguousReservation.mockResolvedValueOnce({
				idempotent: false,
				reservation: {
					id: 'res-1',
					symbol: 'BTCUSDT',
					status: 'submitted',
					resolvedAs: 'placed',
				},
			});

			const res1 = createMockRes();
			await postResolveAmbiguousReservation({
				params: { reservationId: 'res-1' },
				body: { resolvedAs: 'placed', orderId: 123 },
				headers: {},
			}, res1);

			expect(res1.statusCode).toBe(200);
			expect(mockBroadcast).toHaveBeenCalledTimes(1);
			expect(mockBroadcast).toHaveBeenCalledWith('trading-reconciliation-updated', {
				action: 'resolved',
				reservationId: 'res-1',
				symbol: 'BTCUSDT',
				resolvedAs: 'placed',
				ambiguousCount: 2,
				timestamp: expect.any(String),
			});
			assertNoForbiddenKeys(mockBroadcast.mock.calls[0][1]);

			mockResolveAmbiguousReservation.mockResolvedValueOnce({
				idempotent: true,
				reservation: { id: 'res-1', symbol: 'BTCUSDT', resolvedAs: 'placed' },
			});
			const res2 = createMockRes();
			await postResolveAmbiguousReservation({
				params: { reservationId: 'res-1' },
				body: { resolvedAs: 'placed', orderId: 123 },
				headers: {},
			}, res2);
			expect(res2.statusCode).toBe(200);
			expect(mockBroadcast).toHaveBeenCalledTimes(1);

			mockResolveAmbiguousReservation.mockResolvedValueOnce({
				idempotent: false,
				reservation: { id: 'res-2', signalContext: { symbol: 'SOLUSDT' }, resolvedAs: 'not_placed' },
			});
			mockBroadcast.mockImplementationOnce(() => {
				throw new Error('sse down');
			});
			const res3 = createMockRes();
			await postResolveAmbiguousReservation({
				params: { reservationId: 'res-2' },
				body: { resolvedAs: 'not_placed' },
				headers: {},
			}, res3);
			expect(res3.statusCode).toBe(200);
			expect(mockBroadcast).toHaveBeenCalledTimes(2);
		});
	});
});
