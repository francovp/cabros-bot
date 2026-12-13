'use strict';

/* global describe, it, beforeAll, beforeEach, expect */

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

	beforeAll(() => {
		process.env.WEBHOOK_API_KEY = 'test-key';
		delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;
		app = express();
		app.use(express.json());
		app.use('/api', getRoutes(() => null));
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
			},
		});
		expect(JSON.stringify(res.body)).not.toContain('alertText');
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
