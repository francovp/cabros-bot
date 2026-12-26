'use strict';

const express = require('express');
const request = require('supertest');
const { getRoutes } = require('../../src/routes');
const { idempotencyService } = require('../../src/services/storage/IdempotencyService');
const { binanceOrderAuditService } = require('../../src/services/trading/BinanceOrderAuditService');
const autoTradeReservationService = require('../../src/services/trading/AutoTradeReservationService');
const { getStatus } = require('../../src/controllers/status');

const mockRecords = new Map();
let mockUnavailable = false;

const mockFirestore = {
	collection: (name) => ({
		doc: (id) => ({
			id: `${name}/${id}`,
			get: async () => ({
				exists: mockRecords.has(`${name}/${id}`),
				id,
				data: () => mockRecords.get(`${name}/${id}`),
			}),
			update: async (data) => mockRecords.set(`${name}/${id}`, { ...mockRecords.get(`${name}/${id}`), ...data }),
			delete: async () => mockRecords.delete(`${name}/${id}`),
		}),
		where: (field, op, value) => {
			const filters = [{ field, op, value }];
			const createQuery = () => ({
				where: (nextField, nextOp, nextValue) => {
					filters.push({ field: nextField, op: nextOp, value: nextValue });
					return createQuery();
				},
				limit: (lim) => ({
					get: async () => {
						const docs = [];
						for (const [key, data] of mockRecords.entries()) {
							if (!key.startsWith(`${name}/`)) continue;
							const match = filters.every((f) => {
								if (f.field.includes('.')) {
									const parts = f.field.split('.');
									let val = data;
									for (const part of parts) {
										val = val?.[part];
									}
									return f.op === '==' ? val === f.value : false;
								}
								return f.op === '==' ? data[f.field] === f.value : false;
							});
							if (match) docs.push({ id: key.replace(`${name}/`, ''), data: () => data });
							if (docs.length >= lim) break;
						}
						return { docs };
					},
				}),
				get: async () => {
					const docs = [];
					for (const [key, data] of mockRecords.entries()) {
						if (!key.startsWith(`${name}/`)) continue;
						const match = filters.every((f) => {
							if (f.field.includes('.')) {
								const parts = f.field.split('.');
								let val = data;
								for (const part of parts) {
									val = val?.[part];
								}
								return f.op === '==' ? val === f.value : false;
							}
							return f.op === '==' ? data[f.field] === f.value : false;
						});
						if (match) docs.push({ id: key.replace(`${name}/`, ''), data: () => data });
					}
					return { docs };
				},
			});
			return createQuery();
		},
		limit: (lim) => ({
			get: async () => {
				const docs = [];
				for (const [key, data] of mockRecords.entries()) {
					if (!key.startsWith(`${name}/`)) continue;
					docs.push({ id: key.replace(`${name}/`, ''), data: () => data });
					if (docs.length >= lim) break;
				}
				return { docs };
			},
		}),
	}),
	runTransaction: async (callback) => {
		return callback({
			get: async (ref) => ({
				exists: mockRecords.has(ref.id),
				id: ref.id.includes('/') ? ref.id.split('/')[1] : ref.id,
				data: () => mockRecords.get(ref.id),
			}),
			set: (ref, data) => mockRecords.set(ref.id, data),
			update: (ref, data) => mockRecords.set(ref.id, { ...mockRecords.get(ref.id), ...data }),
			delete: (ref) => mockRecords.delete(ref.id),
		});
	},
};

jest.mock('../../src/services/storage/AlertStorageService', () => ({
	getFirestore: () => mockUnavailable ? null : mockFirestore,
	isEnabled: () => true,
	isConfigured: () => true,
}));

describe('Binance Reconciliation Endpoints (#1466)', () => {
	let app;
	let savedEnv;

	beforeEach(() => {
		savedEnv = { ...process.env };
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-api-key',
			ADMIN_API_KEY: 'test-admin-key',
			ENABLE_BINANCE_TRADING: 'true',
			BINANCE_API_KEY: 'fake-key',
			BINANCE_API_SECRET: 'fake-secret',
			BINANCE_TRADING_ALLOWED_SYMBOLS: 'BTCUSDT,ETHUSDT',
			ENABLE_BINANCE_ORDER_AUDIT: 'true',
		});

		mockRecords.clear();
		mockUnavailable = false;
		autoTradeReservationService.__resetForTesting();
		idempotencyService.clear();

		app = express();
		app.use(express.json());
		app.use('/api', getRoutes());
	});

	afterEach(() => {
		for (const key of Object.keys(process.env)) {
			if (!(key in savedEnv)) delete process.env[key];
		}
		Object.assign(process.env, savedEnv);
	});

	it('requires authentication for reconciliation endpoints', async () => {
		const res = await request(app).get('/api/trading/binance/reconciliation');
		expect([401, 403]).toContain(res.status);
	});

	it('lists ambiguous reservations via GET /api/trading/binance/reconciliation', async () => {
		const reservation = await autoTradeReservationService.reserveAutoTrade('sig-recon-1', 'fingerprint-1', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|BUY',
			cooldownMs: 3600000,
			context: { symbol: 'BTCUSDT', side: 'BUY', timeframe: '1h' },
		});
		await autoTradeReservationService.finishAutoTrade(reservation, 'unknown', {
			errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
			errorMessage: 'Execution unknown',
		});

		const res = await request(app)
			.get('/api/trading/binance/reconciliation')
			.set('x-api-key', 'test-admin-key');

		expect(res.status).toBe(200);
		expect(res.body.success).toBe(true);
		expect(res.body.reservations).toHaveLength(1);
		expect(res.body.reservations[0]).toMatchObject({
			signalId: 'sig-recon-1',
			ambiguous: true,
			ambiguousReason: 'BINANCE_ORDER_STATUS_UNKNOWN',
		});
		expect(res.body.ambiguousCount).toBe(1);
	});

	it('returns an ambiguous reservation by id via GET /api/trading/binance/reconciliation/:reservationId', async () => {
		const reservation = await autoTradeReservationService.reserveAutoTrade('sig-recon-2', 'fingerprint-2', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|BUY',
			cooldownMs: 3600000,
			context: { symbol: 'BTCUSDT', side: 'BUY' },
		});
		await autoTradeReservationService.finishAutoTrade(reservation, 'unknown', {
			errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
		});

		const res = await request(app)
			.get(`/api/trading/binance/reconciliation/${reservation.id}`)
			.set('x-api-key', 'test-admin-key');

		expect(res.status).toBe(200);
		expect(res.body.success).toBe(true);
		expect(res.body.reservation.id).toBe(reservation.id);
		expect(res.body.reservation.ambiguous).toBe(true);
	});

	it('returns 404 when reservation is not found', async () => {
		const res = await request(app)
			.get('/api/trading/binance/reconciliation/nonexistent-id')
			.set('x-api-key', 'test-admin-key');

		expect(res.status).toBe(404);
		expect(res.body.code).toBe('RESERVATION_NOT_FOUND');
	});

	it('resolves an ambiguous reservation as placed via POST', async () => {
		const reservation = await autoTradeReservationService.reserveAutoTrade('sig-recon-placed', 'fingerprint-p', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|BUY',
			cooldownMs: 3600000,
			context: { symbol: 'BTCUSDT', side: 'BUY' },
		});
		await autoTradeReservationService.finishAutoTrade(reservation, 'unknown', {
			errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
		});

		const auditSpy = jest.spyOn(binanceOrderAuditService, 'recordMutation');

		const res = await request(app)
			.post(`/api/trading/binance/reconciliation/${reservation.id}`)
			.set('x-api-key', 'test-admin-key')
			.send({
				resolvedAs: 'placed',
				orderId: 554433,
				notes: 'Matched with Binance order 554433',
			});

		expect(res.status).toBe(200);
		expect(res.body.success).toBe(true);
		expect(res.body.action).toBe('reconcile_resolve');
		expect(res.body.resolvedAs).toBe('placed');
		expect(res.body.reservation).toMatchObject({
			status: 'submitted',
			ambiguous: false,
			orderId: 554433,
			notes: 'Matched with Binance order 554433',
		});
		expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
			action: 'RECONCILE',
			status: 'PLACED',
		}));
		auditSpy.mockRestore();
	});

	it('resolves an ambiguous reservation as not_placed and settles cooldown', async () => {
		const reservation = await autoTradeReservationService.reserveAutoTrade('sig-recon-notplaced', 'fingerprint-np', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|BUY',
			cooldownMs: 3600000,
			context: { symbol: 'BTCUSDT', side: 'BUY' },
		});
		await autoTradeReservationService.finishAutoTrade(reservation, 'unknown', {
			errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
		});

		const res = await request(app)
			.post(`/api/trading/binance/reconciliation/${reservation.id}`)
			.set('x-api-key', 'test-admin-key')
			.send({
				resolvedAs: 'not_placed',
				notes: 'Order never appeared in open or historical orders',
			});

		expect(res.status).toBe(200);
		expect(res.body.success).toBe(true);
		expect(res.body.resolvedAs).toBe('not_placed');
		expect(res.body.reservation.status).toBe('failed');
		expect(res.body.reservation.ambiguous).toBe(false);
	});

	it('rejects invalid resolvedAs values with 400', async () => {
		const res = await request(app)
			.post('/api/trading/binance/reconciliation/some-id')
			.set('x-api-key', 'test-admin-key')
			.send({ resolvedAs: 'invalid_choice' });

		expect(res.status).toBe(400);
		expect(res.body.code).toBe('INVALID_REQUEST');
	});

	it('exposes ambiguous reservations on GET /api/trading/binance/orders?reconciliation=ambiguous', async () => {
		const reservation = await autoTradeReservationService.reserveAutoTrade('sig-orders-filter', 'fingerprint-f', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|BUY',
			cooldownMs: 3600000,
			context: { symbol: 'BTCUSDT', side: 'BUY' },
		});
		await autoTradeReservationService.finishAutoTrade(reservation, 'unknown', {
			errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
		});

		const res = await request(app)
			.get('/api/trading/binance/orders?reconciliation=ambiguous')
			.set('x-api-key', 'test-admin-key');

		expect(res.status).toBe(200);
		expect(res.body.success).toBe(true);
		expect(res.body.reconciliation).toBe(true);
		expect(res.body.reservations).toHaveLength(1);
	});

	it('exposes ambiguousCount in status endpoint', () => {
		autoTradeReservationService.trackAmbiguous('res-1');
		autoTradeReservationService.trackAmbiguous('res-2');

		const status = getStatus();
		expect(status.dependencies.binanceTrading.ambiguousCount).toBe(2);
		expect(status.dependencies.binanceTrading.ambiguousReservationsCount).toBe(2);
	});

	it('rejects invalid limit query parameters with 400 on reconciliation and orders', async () => {
		const res1 = await request(app)
			.get('/api/trading/binance/reconciliation?limit=invalid')
			.set('x-api-key', 'test-admin-key');
		expect(res1.status).toBe(400);
		expect(res1.body.code).toBe('INVALID_REQUEST');

		const res2 = await request(app)
			.get('/api/trading/binance/orders?reconciliation=ambiguous&limit=0')
			.set('x-api-key', 'test-admin-key');
		expect(res2.status).toBe(400);
		expect(res2.body.code).toBe('INVALID_REQUEST');

		const res3 = await request(app)
			.get('/api/trading/binance/reconciliation?limit=101')
			.set('x-api-key', 'test-admin-key');
		expect(res3.status).toBe(400);
		expect(res3.body.code).toBe('INVALID_REQUEST');
	});

	it('propagates storage failure as 503 instead of false 200', async () => {
		jest.spyOn(autoTradeReservationService, 'listAmbiguousReservations').mockResolvedValueOnce({
			success: false,
			error: 'Firestore unavailable',
			code: 'STORAGE_UNAVAILABLE',
			reservations: [],
			count: 0,
			ambiguousCount: 0,
		});

		const res = await request(app)
			.get('/api/trading/binance/reconciliation')
			.set('x-api-key', 'test-admin-key');
		expect(res.status).toBe(503);
		expect(res.body.code).toBe('STORAGE_UNAVAILABLE');
	});

	it('emits trading-reconciliation-updated on non-idempotent resolve, skips on idempotent repeat, and fails open on SSE error', async () => {
		const { adminSseService } = require('../../src/services/sse/AdminSseService');
		const broadcastSpy = jest.spyOn(adminSseService, 'broadcast').mockImplementation(() => {});
		try {
			const reservation = await autoTradeReservationService.reserveAutoTrade('sig-recon-sse', 'fp-sse', {
				cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|BUY',
				cooldownMs: 3600000,
				context: { symbol: 'BTCUSDT', side: 'BUY' },
			});
			await autoTradeReservationService.finishAutoTrade(reservation, 'unknown', {
				errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
			});
			broadcastSpy.mockClear();

			const firstRes = await request(app)
				.post(`/api/trading/binance/reconciliation/${reservation.id}`)
				.set('x-api-key', 'test-admin-key')
				.send({ resolvedAs: 'placed', orderId: 112233 });
			expect(firstRes.status).toBe(200);
			expect(firstRes.body.idempotent).toBe(false);
			expect(broadcastSpy).toHaveBeenCalledTimes(1);
			expect(broadcastSpy).toHaveBeenCalledWith('trading-reconciliation-updated', {
				action: 'resolved',
				reservationId: reservation.id,
				symbol: 'BTCUSDT',
				resolvedAs: 'placed',
				ambiguousCount: 0,
				timestamp: expect.any(String),
			});
			const payload = broadcastSpy.mock.calls[0][1];
			expect(Object.keys(payload).sort()).toEqual([
				'action', 'ambiguousCount', 'reservationId', 'resolvedAs', 'symbol', 'timestamp',
			]);
			for (const forbidden of ['actor', 'email', 'pausedBy', 'apiKey', 'rawText', 'chatId']) {
				expect(payload).not.toHaveProperty(forbidden);
			}

			// Idempotent repeat must NOT emit duplicate SSE event
			const secondRes = await request(app)
				.post(`/api/trading/binance/reconciliation/${reservation.id}`)
				.set('x-api-key', 'test-admin-key')
				.send({ resolvedAs: 'placed', orderId: 112233 });
			expect(secondRes.status).toBe(200);
			expect(secondRes.body.idempotent).toBe(true);
			expect(broadcastSpy).toHaveBeenCalledTimes(1);

			// Fail-open when broadcast throws synchronously
			const res2 = await autoTradeReservationService.reserveAutoTrade('sig-recon-sse-2', 'fp-sse-2', {
				cooldownKey: 'autotrade|BINANCE|ETHUSDT|1h|BUY',
				cooldownMs: 3600000,
				context: { symbol: 'ETHUSDT', side: 'BUY' },
			});
			await autoTradeReservationService.finishAutoTrade(res2, 'unknown', {
				errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
			});
			broadcastSpy.mockImplementation(() => {
				throw new Error('SSE down');
			});

			const failOpenRes = await request(app)
				.post(`/api/trading/binance/reconciliation/${res2.id}`)
				.set('x-api-key', 'test-admin-key')
				.send({ resolvedAs: 'not_placed' });
			expect(failOpenRes.status).toBe(200);
			expect(failOpenRes.body.success).toBe(true);
		} finally {
			broadcastSpy.mockRestore();
		}
	});
});
