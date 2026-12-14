'use strict';

jest.mock('../../src/services/watchlist/WatchlistDecisionService', () => {
	const actual = jest.requireActual('../../src/services/watchlist/WatchlistDecisionService');
	return {
		...actual,
		watchlistDecisionService: { explainDecisions: jest.fn() },
	};
});

const request = require('supertest');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const { watchlistDecisionService } = require('../../src/services/watchlist/WatchlistDecisionService');

const VALID_SIGNAL = {
	signalId: 'sig-buy-1',
	source: 'webhook-alert',
	exchange: 'BINANCE',
	symbol: 'BTCUSDT',
	timeframe: '4h',
	side: 'BUY',
	setupType: 'breakout',
	detectedAt: '2026-09-01T11:00:00.000Z',
	expiresAt: '2026-09-01T18:00:00.000Z',
	referencePrice: 100,
	triggerPrice: 100,
	invalidationLevel: 95,
	targetLevel: 110,
	levelsSource: 'tradingview-mcp',
};

function stubDecision() {
	return {
		evaluatedAt: '2026-09-01T12:00:00.000Z',
		horizon: '1D',
		accountMode: false,
		partial: false,
		orderingExplanation: 'Exit-review first.',
		summary: { total: 1, entryReview: 1, exitReview: 0, wait: 0 },
		decisions: [{
			signalId: 'sig-buy-1',
			decision: 'entry-review',
			decisionRevision: 'rev_0123456789abcdef0123',
			rank: 1,
			reasons: [],
		}],
	};
}

describe('Watchlist decisions API integration', () => {
	let savedEnv;

	beforeEach(() => {
		savedEnv = { ...process.env };
		process.env.WEBHOOK_API_KEY = 'test-key';
		delete process.env.ADMIN_API_KEY;
		delete process.env.BINANCE_TRADING_API_KEY;
		delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;
		jest.clearAllMocks();
		watchlistDecisionService.explainDecisions.mockResolvedValue(stubDecision());
		app.use('/api', getRoutes(null));
	});

	afterEach(() => {
		process.env = savedEnv;
		if (app._router && app._router.stack && app._router.stack.length > 0) {
			app._router.stack.pop();
		}
	});

	it('returns 401 without an api key', async () => {
		const res = await request(app)
			.post('/api/watchlist/decisions')
			.send({ signals: [VALID_SIGNAL] });
		expect(res.status).toBe(401);
		expect(watchlistDecisionService.explainDecisions).not.toHaveBeenCalled();
	});

	it('returns a shortlist in market-only mode by default', async () => {
		const res = await request(app)
			.post('/api/watchlist/decisions')
			.set('x-api-key', 'test-key')
			.send({ signals: [VALID_SIGNAL] })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(res.body.summary).toEqual({ total: 1, entryReview: 1, exitReview: 0, wait: 0 });
		expect(res.body.decisions[0].decision).toBe('entry-review');
		expect(res.body.requestId).toBeTruthy();
		expect(watchlistDecisionService.explainDecisions).toHaveBeenCalledTimes(1);
		const validatedInput = watchlistDecisionService.explainDecisions.mock.calls[0][0];
		expect(validatedInput.accountMode).toBe(false);
		expect(validatedInput.signals[0].symbol).toBe('BTCUSDT');
		// The request deadline signal must reach the service so historical
		// scans and later phases stop when the deadline fires (Codex P2).
		const options = watchlistDecisionService.explainDecisions.mock.calls[0][1];
		expect(options.signal).toBeDefined();
		expect(typeof options.signal.aborted).toBe('boolean');
	});

	it('returns the standard 400 envelope for invalid requests', async () => {
		const cases = [
			{},
			{ signals: [] },
			{ signals: [{ ...VALID_SIGNAL, side: 'HOLD' }] },
			{ signals: [{ ...VALID_SIGNAL }, { ...VALID_SIGNAL }] },
			{ signals: [VALID_SIGNAL], accountMode: 'yes' },
			{ signals: [VALID_SIGNAL], horizon: '2h' },
			{ signals: Array.from({ length: 21 }, (_, i) => ({ ...VALID_SIGNAL, signalId: `s${i}` })) },
		];
		for (const body of cases) {
			const res = await request(app)
				.post('/api/watchlist/decisions')
				.set('x-api-key', 'test-key')
				.send(body);
			expect(res.status).toBe(400);
			expect(res.body).toEqual(expect.objectContaining({
				success: false,
				code: 'INVALID_REQUEST',
				retryable: false,
			}));
			expect(res.body.requestId).toBeTruthy();
		}
		expect(watchlistDecisionService.explainDecisions).not.toHaveBeenCalled();
	});

	it('requires Binance trading access for account mode when a trading key is configured', async () => {
		process.env.BINANCE_TRADING_API_KEY = 'trading-key';

		const marketOnly = await request(app)
			.post('/api/watchlist/decisions')
			.set('x-api-key', 'test-key')
			.send({ signals: [VALID_SIGNAL] });
		expect(marketOnly.status).toBe(200);

		const wrongKey = await request(app)
			.post('/api/watchlist/decisions')
			.set('x-api-key', 'test-key')
			.send({ signals: [VALID_SIGNAL], accountMode: true });
		expect(wrongKey.status).toBe(403);
		expect(wrongKey.body.code).toBeTruthy();

		const tradingKey = await request(app)
			.post('/api/watchlist/decisions')
			.set('x-api-key', 'trading-key')
			.send({ signals: [VALID_SIGNAL], accountMode: true });
		expect(tradingKey.status).toBe(200);
		const validatedInput = watchlistDecisionService.explainDecisions.mock.calls.at(-1)[0];
		expect(validatedInput.accountMode).toBe(true);
	});

	it('maps unexpected service failures to a 500 envelope without leaking internals', async () => {
		watchlistDecisionService.explainDecisions.mockRejectedValue(new Error('provider-secret-detail'));
		const res = await request(app)
			.post('/api/watchlist/decisions')
			.set('x-api-key', 'test-key')
			.send({ signals: [VALID_SIGNAL] })
			.expect(500);

		expect(res.body.success).toBe(false);
		expect(res.body.code).toBe('INTERNAL_ERROR');
		expect(JSON.stringify(res.body)).not.toContain('provider-secret-detail');
	});
});
