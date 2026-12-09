'use strict';

const { batchDeleteAlerts } = require('../../src/controllers/alerts/alerts');
const { postResolveAmbiguousReservation } = require('../../src/controllers/trading/binanceReconciliation');
const alertStorageService = require('../../src/services/storage/AlertStorageService');
const autoTradeReservationService = require('../../src/services/trading/AutoTradeReservationService');
const { binanceOrderAuditService } = require('../../src/services/trading/BinanceOrderAuditService');
const {
	_setAuditLogListenerForTest,
	_resetAuditLoggerForTest,
	AUDIT_CATEGORIES,
} = require('../../src/lib/auditLogger');

describe('Security-Sensitive Audit Logging Coverage (GH-1536)', () => {
	let originalEnv;
	let auditEvents;

	beforeEach(() => {
		originalEnv = { ...process.env };
		auditEvents = [];
		_setAuditLogListenerForTest((evt) => auditEvents.push(evt));
	});

	afterEach(() => {
		process.env = originalEnv;
		_resetAuditLoggerForTest();
		jest.restoreAllMocks();
	});

	describe('batchDeleteAlerts', () => {
		it('audits ADMIN_ACTION on successful batch alert delete', async () => {
			jest.spyOn(alertStorageService, 'isEnabled').mockReturnValue(true);
			jest.spyOn(alertStorageService, 'deleteAlerts').mockResolvedValue({ deleted: 2 });

			const req = {
				body: { alertIds: ['alert-1', 'alert-2'] },
				headers: { 'x-api-key': 'admin-key' },
				requestId: 'req-del-1',
				ip: '127.0.0.1',
			};
			const res = {
				status: jest.fn().mockReturnThis(),
				json: jest.fn(),
			};

			await batchDeleteAlerts(req, res);

			expect(res.status).toHaveBeenCalledWith(200);
			const event = auditEvents.find(
				(e) => e.category === AUDIT_CATEGORIES.ADMIN_ACTION && e.action === 'batch_alert_delete',
			);
			expect(event).toMatchObject({
				stream: 'audit',
				category: 'ADMIN_ACTION',
				action: 'batch_alert_delete',
				actor: 'api_key_shared',
				result: 'success',
				requestId: 'req-del-1',
				details: {
					requestedCount: 2,
					deletedCount: 2,
				},
			});
		});

		it('audits ADMIN_ACTION failure when alert storage is disabled', async () => {
			jest.spyOn(alertStorageService, 'isEnabled').mockReturnValue(false);

			const req = {
				body: { alertIds: ['alert-1'] },
				headers: { 'x-api-key': 'admin-key' },
				requestId: 'req-del-2',
				ip: '127.0.0.1',
			};
			const res = {
				status: jest.fn().mockReturnThis(),
				json: jest.fn(),
			};

			await batchDeleteAlerts(req, res);

			expect(res.status).toHaveBeenCalledWith(403);
			const event = auditEvents.find(
				(e) => e.category === AUDIT_CATEGORIES.ADMIN_ACTION && e.action === 'batch_alert_delete',
			);
			expect(event).toMatchObject({
				stream: 'audit',
				category: 'ADMIN_ACTION',
				action: 'batch_alert_delete',
				actor: 'api_key_shared',
				result: 'failure',
				requestId: 'req-del-2',
				details: {
					reason: 'feature_disabled',
				},
			});
		});

		it('audits ADMIN_ACTION failure when deleteAlerts throws', async () => {
			const err = new Error('Firestore unavailable');
			err.code = alertStorageService.STORAGE_UNAVAILABLE_CODE;
			jest.spyOn(alertStorageService, 'isEnabled').mockReturnValue(true);
			jest.spyOn(alertStorageService, 'deleteAlerts').mockRejectedValue(err);

			const req = {
				body: { alertIds: ['alert-1', 'alert-2'] },
				headers: { 'x-api-key': 'admin-key' },
				requestId: 'req-del-3',
				ip: '127.0.0.1',
			};
			const res = {
				status: jest.fn().mockReturnThis(),
				json: jest.fn(),
			};

			await batchDeleteAlerts(req, res);

			expect(res.status).toHaveBeenCalledWith(503);
			const event = auditEvents.find(
				(e) => e.category === AUDIT_CATEGORIES.ADMIN_ACTION && e.action === 'batch_alert_delete',
			);
			expect(event).toMatchObject({
				stream: 'audit',
				category: 'ADMIN_ACTION',
				action: 'batch_alert_delete',
				actor: 'api_key_shared',
				result: 'failure',
				requestId: 'req-del-3',
				details: {
					requestedCount: 2,
					code: alertStorageService.STORAGE_UNAVAILABLE_CODE,
				},
			});
		});
	});

	describe('postResolveAmbiguousReservation', () => {
		it('audits ADMIN_ACTION on successful reconciliation resolution', async () => {
			jest.spyOn(autoTradeReservationService, 'resolveAmbiguousReservation').mockResolvedValue({
				idempotent: false,
				reservation: {
					symbol: 'BTCUSDT',
					orderId: 98765,
					clientOrderId: 'client-1',
					alertId: 'alert-99',
				},
			});
			jest.spyOn(binanceOrderAuditService, 'recordMutation').mockResolvedValue(undefined);

			const req = {
				params: { reservationId: 'res-123' },
				body: { resolvedAs: 'placed', orderId: 98765, notes: 'Confirmed on Binance' },
				adminUser: { email: 'operator@example.com' },
				requestId: 'req-rec-1',
				ip: '127.0.0.1',
			};
			const res = {
				status: jest.fn().mockReturnThis(),
				json: jest.fn(),
			};

			await postResolveAmbiguousReservation(req, res);

			expect(res.status).toHaveBeenCalledWith(200);
			const event = auditEvents.find(
				(e) => e.category === AUDIT_CATEGORIES.ADMIN_ACTION && e.action === 'binance_reconciliation_resolve',
			);
			expect(event).toMatchObject({
				stream: 'audit',
				category: 'ADMIN_ACTION',
				action: 'binance_reconciliation_resolve',
				actor: 'operator@example.com',
				result: 'success',
				requestId: 'req-rec-1',
				details: {
					reservationId: 'res-123',
					resolvedAs: 'placed',
					idempotent: false,
					symbol: 'BTCUSDT',
					orderId: 98765,
				},
			});
		});

		it('audits ADMIN_ACTION failure when reconciliation resolution throws', async () => {
			const err = new Error('Reservation not found');
			err.statusCode = 404;
			err.code = 'RESERVATION_NOT_FOUND';
			jest.spyOn(autoTradeReservationService, 'resolveAmbiguousReservation').mockRejectedValue(err);

			const req = {
				params: { reservationId: 'res-missing' },
				body: { resolvedAs: 'not_placed' },
				headers: { 'x-api-key': 'admin-key' },
				requestId: 'req-rec-2',
				ip: '127.0.0.1',
			};
			const res = {
				status: jest.fn().mockReturnThis(),
				json: jest.fn(),
			};

			await postResolveAmbiguousReservation(req, res);

			expect(res.status).toHaveBeenCalledWith(404);
			const event = auditEvents.find(
				(e) => e.category === AUDIT_CATEGORIES.ADMIN_ACTION && e.action === 'binance_reconciliation_resolve',
			);
			expect(event).toMatchObject({
				stream: 'audit',
				category: 'ADMIN_ACTION',
				action: 'binance_reconciliation_resolve',
				actor: 'api_key_shared',
				result: 'failure',
				requestId: 'req-rec-2',
				details: {
					reservationId: 'res-missing',
					resolvedAs: 'not_placed',
					code: 'RESERVATION_NOT_FOUND',
					statusCode: 404,
				},
			});
		});
	});
});
