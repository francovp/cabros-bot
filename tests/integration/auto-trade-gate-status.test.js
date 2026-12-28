'use strict';

/* global describe, it, beforeAll, beforeEach, afterAll, expect */

const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/trading/TradingControlService', () => {
	const actual = jest.requireActual('../../src/services/trading/TradingControlService');
	const state = () => ({
		paused: false,
		unavailable: false,
		inactive: false,
		pausedBy: null,
		pausedAt: null,
		pausedReason: null,
		resumedBy: null,
		resumedAt: null,
		lastChangedAt: null,
		lastChangedBy: null,
		lastAction: null,
		storage: 'memory',
		isBlocked() { return false; },
	});
	return {
		...actual,
		tradingControlService: {
			async getPauseState() { return state(); },
			getStatus() { return {}; },
			readAction: () => '',
			readReason: () => null,
			normalizeActor: (a) => a,
			normalizeReason: (r) => r,
		},
		createTradingControlService: () => ({
			async getPauseState() { return state(); },
		}),
	};
});

const gate = require('../../src/services/trading/AutoTradeExecutionGate');
const { getRoutes } = require('../../src/routes');

describe('GET /api/trading/auto-trade/status/:signalId (issue #1601)', () => {
	let app;
	let savedEnv;

	beforeAll(() => {
		savedEnv = { ...process.env };
		// Scoped admin credentials leaked by an earlier suite in this worker
		// would make validateAdminAccess reject the legacy webhook key (403),
		// so pin the exact auth environment this suite relies on.
		delete process.env.ADMIN_API_KEY;
		delete process.env.BINANCE_TRADING_API_KEY;
		delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;
		process.env.WEBHOOK_API_KEY = 'test-key';
		app = express();
		app.use(express.json());
		app.use('/api', getRoutes(() => null));
	});

	afterAll(() => {
		for (const key of Object.keys(process.env)) {
			if (!(key in savedEnv)) delete process.env[key];
		}
		Object.assign(process.env, savedEnv);
	});

	beforeEach(() => {
		gate.resetExecutionGateForTesting();
	});

	it('returns the scoped sanitized status for a recorded signal', async () => {
		gate.recordDecision('gate-signal-1', {
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			signalId: 'gate-signal-1',
			policyVersion: 'operator-v2',
			evidenceTime: '2026-12-12T11:59:59.000Z',
			sizingBasis: { symbol: 'BTCUSDT', side: 'BUY', maxNotional: 100 },
			deferredChecks: ['pause'],
		});
		gate.recordLifecycle('gate-signal-1', 'submitted', { orderId: '777' });

		const res = await request(app)
			.get('/api/trading/auto-trade/status/gate-signal-1')
			.set('x-api-key', 'test-key');

		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({
			success: true,
			signalId: 'gate-signal-1',
			status: {
				signalId: 'gate-signal-1',
				verdict: 'would-submit',
				reason: 'ELIGIBLE',
				policyVersion: 'operator-v2',
				state: 'submitted',
				authorization: {
					verdict: 'would-submit',
					reason: 'ELIGIBLE',
					policyVersion: 'operator-v2',
					evidenceTime: '2026-12-12T11:59:59.000Z',
				},
				latestEvaluation: {
					verdict: 'would-submit',
					reason: 'ELIGIBLE',
					policyVersion: 'operator-v2',
					evidenceTime: '2026-12-12T11:59:59.000Z',
				},
			},
		});
		expect(JSON.stringify(res.body)).not.toContain('alertText');
	});

	it('keeps original authorization evidence distinct from a later blocked/stale retry over HTTP', async () => {
		gate.recordDecision('gate-signal-retry', {
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			signalId: 'gate-signal-retry',
			policyVersion: 'policy-a',
			evidenceTime: '2026-12-27T10:00:00.000Z',
			sizingBasis: { symbol: 'BTCUSDT', side: 'BUY', maxNotional: 100 },
		});
		gate.recordLifecycle('gate-signal-retry', 'filled', {
			reservationId: 'res-1',
			orderId: 'fixture-order',
		});
		gate.recordDecision('gate-signal-retry', {
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			signalId: 'gate-signal-retry',
			policyVersion: 'policy-b',
			evidenceTime: '2026-12-27T10:05:00.000Z',
			alertText: 'secret-text',
		});

		const res = await request(app)
			.get('/api/trading/auto-trade/status/gate-signal-retry')
			.set('x-api-key', 'test-key');

		expect(res.status).toBe(200);
		expect(res.body.status).toMatchObject({
			state: 'filled',
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			policyVersion: 'policy-b',
			details: { reservationId: 'res-1', orderId: 'fixture-order' },
			authorization: {
				verdict: 'would-submit',
				reason: 'ELIGIBLE',
				policyVersion: 'policy-a',
				evidenceTime: '2026-12-27T10:00:00.000Z',
			},
			latestEvaluation: {
				verdict: 'blocked',
				reason: 'STALE_EVIDENCE',
				policyVersion: 'policy-b',
				evidenceTime: '2026-12-27T10:05:00.000Z',
			},
		});
		expect(JSON.stringify(res.body)).not.toContain('secret-text');
	});

	it('returns 404 SIGNAL_NOT_FOUND for an unknown signal ID', async () => {
		const res = await request(app)
			.get('/api/trading/auto-trade/status/unknown-signal')
			.set('x-api-key', 'test-key');

		expect(res.status).toBe(404);
		expect(res.body).toMatchObject({ success: false, code: 'SIGNAL_NOT_FOUND' });
	});

	it('returns 400 INVALID_REQUEST for a malformed signal ID', async () => {
		const res = await request(app)
			.get('/api/trading/auto-trade/status/bad%20id')
			.set('x-api-key', 'test-key');

		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({ success: false, code: 'INVALID_REQUEST' });
	});

	it('rejects unauthenticated requests', async () => {
		const res = await request(app).get('/api/trading/auto-trade/status/gate-signal-1');

		expect([401, 403]).toContain(res.status);
	});
});
