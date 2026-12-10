'use strict';

const request = require('supertest');
const express = require('express');
const { generateKeyPairSync } = require('crypto');
const admin = require('firebase-admin');
const { getRoutes } = require('../../src/routes');
const { deliveryHealthIncidentService } = require('../../src/services/storage/DeliveryHealthIncidentService');

jest.mock('firebase-admin');

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
	type: 'pkcs1',
	format: 'pem',
});

describe('GET /api/delivery-incidents', () => {
	let savedEnv;
	let app;

	beforeEach(() => {
		savedEnv = saveEnv();
		process.env.ENABLE_FIREBASE_ADMIN_AUTH = 'true';
		process.env.WEBHOOK_API_KEY = 'legacy-key';
		process.env.FIREBASE_PROJECT_ID = 'test-project';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
			type: 'service_account',
			project_id: 'test-project',
			client_email: 'firebase-adminsdk@test-project.iam.gserviceaccount.com',
			private_key: privateKey,
		});
		admin.__resetApps();
		admin.auth = jest.fn(() => ({
			verifyIdToken: jest.fn().mockResolvedValue({
				uid: 'viewer-1',
				roles: ['admin.viewer'],
			}),
		}));
		app = express();
		app.use(express.json());
		app.use('/api', getRoutes(() => null));
	});

	afterEach(() => {
		jest.restoreAllMocks();
		restoreEnv(savedEnv);
	});

	it('rejects unauthenticated requests with 401', async () => {
		const res = await request(app).get('/api/delivery-incidents');
		expect(res.status).toBe(401);
	});

	it('allows a scoped admin.viewer credential to page forward over retained incidents', async () => {
		const mockPayload = {
			historyAvailable: true,
			retentionDays: 30,
			staleAfterMs: 900000,
			samplingGapThresholdMs: 900000,
			count: 1,
			hasMore: true,
			nextCursor: 'opaque-cursor-1',
			transitions: [
				{
					id: 'trn_1',
					incidentId: 'inc_delivery_telegram_1',
					component: 'delivery:telegram',
					transition: 'opened',
					observedState: 'failing',
					previousState: 'healthy',
					incidentOnsetAt: '2026-12-10T10:00:00.000Z',
					observedAt: '2026-12-10T10:00:00.000Z',
					firstObservedAt: '2026-12-10T10:00:00.000Z',
					lastObservedAt: '2026-12-10T10:00:00.000Z',
					reasonCategory: 'RATE_LIMITED',
					runbookRef: 'RUNBOOK.md#2-telegram-429-exhaustion',
				},
			],
			activeIncidents: [],
			samplingGaps: { detected: false, count: 0, thresholdMs: 900000, gaps: [] },
			filters: {},
		};
		const spy = jest.spyOn(deliveryHealthIncidentService, 'listIncidents').mockResolvedValue(mockPayload);

		const res = await request(app)
			.get('/api/delivery-incidents?limit=1&component=delivery:telegram')
			.set('Authorization', 'Bearer firebase-viewer-token');

		expect(res.status).toBe(200);
		expect(res.body).toEqual(mockPayload);
		expect(spy).toHaveBeenCalledWith(expect.objectContaining({
			limit: 1,
			component: 'delivery:telegram',
		}));
	});

	it('returns 400 on invalid limit or invalid cursor', async () => {
		const badLimit = await request(app)
			.get('/api/delivery-incidents?limit=abc')
			.set('x-api-key', 'legacy-key');
		expect(badLimit.status).toBe(400);
		expect(badLimit.body.code).toBe('INVALID_REQUEST');

		const badCursor = await request(app)
			.get('/api/delivery-incidents?cursor=not-valid-base64-json')
			.set('x-api-key', 'legacy-key');
		expect(badCursor.status).toBe(400);
		expect(badCursor.body.code).toBe('INVALID_CURSOR');
	});

	it('returns 503 with historyAvailable: false when persistence is unavailable', async () => {
		const err = new Error('Delivery health incident history is unavailable');
		err.code = 'PERSISTENCE_UNAVAILABLE';
		jest.spyOn(deliveryHealthIncidentService, 'listIncidents').mockRejectedValue(err);

		const res = await request(app)
			.get('/api/delivery-incidents')
			.set('x-api-key', 'legacy-key');

		expect(res.status).toBe(503);
		expect(res.body).toMatchObject({
			code: 'PERSISTENCE_UNAVAILABLE',
			historyAvailable: false,
		});
	});
});
