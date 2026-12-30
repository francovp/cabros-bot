'use strict';

jest.mock('../../src/services/storage/SignalOutcomeService', () => ({
	isEnabled: jest.fn(),
	isLeaderboardEnabled: jest.fn(() => true),
	listOutcomes: jest.fn(),
	summarizeOutcomes: jest.fn(),
	getOutcomesLeaderboard: jest.fn(),
	getOutcomesCooccurrence: jest.fn(),
	getOutcomesTrend: jest.fn(),
	getOutcomeById: jest.fn(),
	exportOutcomes: jest.fn(),
	STORAGE_UNAVAILABLE_CODE: 'STORAGE_UNAVAILABLE',
	INVALID_CURSOR_MESSAGE: 'Invalid before cursor. Use an ISO-8601 timestamp or the nextBefore cursor from a previous response.',
}));

jest.mock('../../src/services/storage/AlertAcknowledgementService', () => ({
	isEnabled: jest.fn(),
	summarizeAcknowledgements: jest.fn(),
}));

const request = require('supertest');
const { startTestServer, closeTestServer } = require('../helpers/supertestLoopback');
const { assertWithinBudget } = require('../helpers/perfBudget');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');
const alertAcknowledgementService = require('../../src/services/storage/AlertAcknowledgementService');
const { encodeAlertPaginationCursor } = require('../../src/services/storage/alertPaginationCursor');

describe('Signal Outcomes API Integration Tests', () => {
	let server;
	beforeAll(async () => { server = await startTestServer(app); });
	afterAll(async () => { await closeTestServer(server); });
	let savedEnv;

	beforeEach(() => {
		savedEnv = saveEnv();
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-key',
			ENABLE_SIGNAL_OUTCOME_TRACKING: 'true',
		});

		jest.clearAllMocks();
		signalOutcomeService.isEnabled.mockReturnValue(true);
		app.use('/api', getRoutes(null));
	});

	afterEach(() => {
		restoreEnv(savedEnv);
		if (app._router && app._router.stack && app._router.stack.length > 0) {
			app._router.stack.pop();
		}
	});

	it('returns 401 when GET /api/outcomes lacks a valid api key', async () => {
		const start = process.hrtime.bigint();
		const res = await request(server)
			.get('/api/outcomes')
			.expect(401);
		const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
		assertWithinBudget('/api/outcomes', durationMs);

		expect(res.body.error).toContain('Unauthorized');
	});

	it('returns 403 when signal outcome tracking is disabled', async () => {
		signalOutcomeService.isEnabled.mockReturnValue(false);

		const res = await request(server)
			.get('/api/outcomes')
			.set('x-api-key', 'test-key')
			.expect(403);

		expect(res.body).toEqual(expect.objectContaining({
			error: 'Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.',
			code: 'FEATURE_DISABLED',
		}));
		expect(res.body).toEqual(expect.objectContaining({
			success: false,
			retryable: false,
			requestId: expect.any(String),
		}));
	});

	it('returns 503 when Firestore is unavailable', async () => {
		const error = new Error('Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.');
		error.code = 'STORAGE_UNAVAILABLE';
		signalOutcomeService.listOutcomes.mockRejectedValue(error);

		const res = await request(server)
			.get('/api/outcomes')
			.set('x-api-key', 'test-key')
			.expect(503);

		expect(res.body).toEqual(expect.objectContaining({
			error: 'Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.',
			code: 'STORAGE_UNAVAILABLE',
		}));
		expect(res.body).toEqual(expect.objectContaining({
			success: false,
			retryable: true,
			requestId: expect.any(String),
		}));
	});

	it('returns 400 for invalid query parameters', async () => {
		// Invalid limit
		let res = await request(server)
			.get('/api/outcomes?limit=0')
			.set('x-api-key', 'test-key')
			.expect(400);
		expect(res.body.code).toBe('INVALID_REQUEST');

		// Invalid status
		res = await request(server)
			.get('/api/outcomes?status=unknown')
			.set('x-api-key', 'test-key')
			.expect(400);
		expect(res.body.code).toBe('INVALID_REQUEST');

		// Invalid window
		res = await request(server)
			.get('/api/outcomes?window=2h')
			.set('x-api-key', 'test-key')
			.expect(400);
		expect(res.body.code).toBe('INVALID_REQUEST');

		// Invalid before
		res = await request(server)
			.get('/api/outcomes?before=bad-cursor')
			.set('x-api-key', 'test-key')
			.expect(400);
		expect(res.body.code).toBe('INVALID_REQUEST');

		// Invalid from date
		res = await request(server)
			.get('/api/outcomes?from=not-a-date')
			.set('x-api-key', 'test-key')
			.expect(400);
		expect(res.body.code).toBe('INVALID_REQUEST');

		// from > to
		res = await request(server)
			.get('/api/outcomes?from=2026-08-23T20:00:00.000Z&to=2026-08-23T10:00:00.000Z')
			.set('x-api-key', 'test-key')
			.expect(400);
		expect(res.body.code).toBe('INVALID_REQUEST');
	});

	it('returns 200 with outcomes list and pagination for valid query', async () => {
		const nextBefore = encodeAlertPaginationCursor({
			receivedAt: '2026-08-23T12:00:00.000Z',
			id: 'doc-1',
		});
		signalOutcomeService.listOutcomes.mockResolvedValue({
			outcomes: [
				{
					id: 'doc-1',
					receivedAt: '2026-08-23T12:00:00.000Z',
					requestId: 'req-1',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					assetClass: 'crypto',
					timeframe: '1h',
					setupType: 'breakout',
					score: 0.9,
					side: 'BUY',
					price: 65000,
					entryPriceSource: 'tradingview-mcp',
					stop: 63000,
					target: 68000,
					marketDataProvider: 'binance',
					eligibilityState: 'supported_provider',
					eligibilityReason: null,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							reason: null,
							targetTime: '2026-08-23T13:00:00.000Z',
							price: 66000,
							return: 1.5385,
							maxFavorableExcursion: 2.0,
							maxAdverseExcursion: -0.2,
							firstHit: null,
							targetHit: false,
							stopHit: false,
							firstHitTime: null,
							rMultiple: 0.5,
						},
					},
					sources: [],
					tokenUsage: {
						inputTokens: 100,
						outputTokens: 40,
						totalTokens: 140,
						totalCost: 0.00003,
					},
					processingTimeMs: 150,
				},
			],
			hasMore: true,
			nextBefore,
		});

		const res = await request(server)
			.get('/api/outcomes?symbol=BTCUSDT&exchange=BINANCE&status=evaluated&window=1h&limit=10')
			.set('x-api-key', 'test-key')
			.expect(200);

		expect(signalOutcomeService.listOutcomes).toHaveBeenCalledWith({
			before: undefined,
			limit: 10,
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			status: 'evaluated',
			window: '1h',
			from: undefined,
			to: undefined,
		});
		expect(res.body).toEqual({
			success: true,
			outcomes: [
				{
					id: 'doc-1',
					receivedAt: '2026-08-23T12:00:00.000Z',
					requestId: 'req-1',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					assetClass: 'crypto',
					timeframe: '1h',
					setupType: 'breakout',
					score: 0.9,
					side: 'BUY',
					price: 65000,
					entryPriceSource: 'tradingview-mcp',
					stop: 63000,
					target: 68000,
					marketDataProvider: 'binance',
					eligibilityState: 'supported_provider',
					eligibilityReason: null,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							reason: null,
							targetTime: '2026-08-23T13:00:00.000Z',
							price: 66000,
							return: 1.5385,
							maxFavorableExcursion: 2.0,
							maxAdverseExcursion: -0.2,
							firstHit: null,
							targetHit: false,
							stopHit: false,
							firstHitTime: null,
							rMultiple: 0.5,
						},
					},
					sources: [],
					tokenUsage: {
						inputTokens: 100,
						outputTokens: 40,
						totalTokens: 140,
						totalCost: 0.00003,
					},
					processingTimeMs: 150,
				},
			],
			pagination: {
				hasMore: true,
				limit: 10,
				nextBefore,
			},
		});
	});

	it('accepts api key in query parameters for client compatibility', async () => {
		signalOutcomeService.listOutcomes.mockResolvedValue({
			outcomes: [],
			hasMore: false,
			nextBefore: null,
		});

		const res = await request(server)
			.get('/api/outcomes?api-key=test-key')
			.expect(200);

		expect(res.body.success).toBe(true);
	});

	describe('GET /api/outcomes/summary', () => {
		it('returns 401 when request lacks a valid api key', async () => {
			const start = process.hrtime.bigint();
			const res = await request(server)
				.get('/api/outcomes/summary')
				.expect(401);
			const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
			assertWithinBudget('/api/outcomes/summary', durationMs);

			expect(res.body.error).toContain('Unauthorized');
		});

		it('returns 403 when signal outcome tracking is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);

			const res = await request(server)
				.get('/api/outcomes/summary')
				.set('x-api-key', 'test-key')
				.expect(403);

			expect(res.body).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.',
				code: 'FEATURE_DISABLED',
			}));
			expect(res.body).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 503 when Firestore is unavailable', async () => {
			const error = new Error('Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.summarizeOutcomes.mockRejectedValue(error);

			const res = await request(server)
				.get('/api/outcomes/summary')
				.set('x-api-key', 'test-key')
				.expect(503);

			expect(res.body).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.',
				code: 'STORAGE_UNAVAILABLE',
			}));
			expect(res.body).toEqual(expect.objectContaining({
				success: false,
				retryable: true,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid query parameters', async () => {
			let res = await request(server)
				.get('/api/outcomes/summary?limit=0')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?status=unknown')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?window=2h')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?from=not-a-date')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?from=2026-08-23T20:00:00.000Z&to=2026-08-23T10:00:00.000Z')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?breakdown=unknown')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?breakdown=symbol&breakdown=setup')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?setupType=breakout&setupType=mean-reversion')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');

			res = await request(server)
				.get('/api/outcomes/summary?setupType=')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');
		});

		it('returns 200 with summary for valid query with filters', async () => {
			const mockSummary = {
				available: true,
				totalSignalsReceived: 5,
				totalSignalsEligible: 5,
				totalSignalsEvaluated: 5,
				totalSignalsPending: 0,
				totalSignalsUnavailable: 0,
				coveragePercent: 100,
				isCoverageComplete: true,
				targetHitRatePercent: 80,
				stopHitRatePercent: 20,
				expectancyR: 1.2,
				populationNote: 'Metrics represent 100% of received signals.',
				exchangeBreakdown: { BINANCE: { received: 5, eligible: 5, evaluated: 5, pending: 0, unavailable: 0 } },
				providerBreakdown: { binance: { received: 5, eligible: 5, evaluated: 5, pending: 0, unavailable: 0 } },
				entryPriceSourceBreakdown: { 'tradingview-mcp': 5 },
				eligibilityBreakdown: { supported_provider: 5 },
				windows: {
					'1h': {
						totalSignals: 5,
						hitRatePercent: 80,
						targetEligibleWindows: 5,
						stopEligibleWindows: 5,
						targetHitRatePercent: 80,
						stopHitRatePercent: 20,
						expectancyR: 1.2,
						averageReturnPercent: 2.1,
						averageMfePercent: 3.0,
						averageMaePercent: -0.4,
						maxAdverseExcursionPercent: -1.0,
					},
				},
				drawdownProxy: {
					averageMaxAdverseExcursionPercent: -0.4,
					absoluteMaxAdverseExcursionPercent: -1.0,
				},
				falsePositiveCandidatesCount: 0,
				falsePositiveCandidates: [],
				latencyCostMetadata: {
					averageProcessingTimeMs: 110,
					tokenUsage: { inputTokens: 400, outputTokens: 150, totalCost: 0.00012 },
				},
			};
			signalOutcomeService.summarizeOutcomes.mockResolvedValue(mockSummary);

			const res = await request(server)
				.get('/api/outcomes/summary?symbol=BTCUSDT&exchange=BINANCE&setupType=breakout&status=evaluated&window=1h&limit=10&breakdown=symbol,setup')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(signalOutcomeService.summarizeOutcomes).toHaveBeenCalledWith({
				limit: 10,
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				setupType: 'breakout',
				breakdown: ['symbol', 'setup'],
				status: 'evaluated',
				window: '1h',
				from: undefined,
				to: undefined,
			});
			expect(res.body).toEqual({
				success: true,
				summary: mockSummary,
			});
		});

		it('returns 200 with typed empty summary when dataset is empty', async () => {
			const emptySummary = {
				available: false,
				totalSignalsReceived: 0,
				totalSignalsEligible: 0,
				totalSignalsEvaluated: 0,
				totalSignalsPending: 0,
				totalSignalsUnavailable: 0,
				coveragePercent: 0,
				isCoverageComplete: true,
				targetHitRatePercent: 0,
				stopHitRatePercent: 0,
				expectancyR: null,
				populationNote: 'No outcome measurements found for the requested criteria.',
				exchangeBreakdown: {},
				providerBreakdown: {},
				entryPriceSourceBreakdown: {},
				eligibilityBreakdown: {},
				windows: {},
				drawdownProxy: {
					averageMaxAdverseExcursionPercent: 0,
					absoluteMaxAdverseExcursionPercent: 0,
				},
				falsePositiveCandidatesCount: 0,
				falsePositiveCandidates: [],
				latencyCostMetadata: {
					averageProcessingTimeMs: null,
					tokenUsage: { inputTokens: 0, outputTokens: 0, totalCost: 0 },
				},
			};
			signalOutcomeService.summarizeOutcomes.mockResolvedValue(emptySummary);

			const res = await request(server)
				.get('/api/outcomes/summary')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.body).toEqual({
				success: true,
				summary: emptySummary,
			});
		});

		it('accepts api key in query parameters', async () => {
			signalOutcomeService.summarizeOutcomes.mockResolvedValue({
				available: false,
				totalSignalsReceived: 0,
			});

			const res = await request(server)
				.get('/api/outcomes/summary?api-key=test-key')
				.expect(200);

			expect(res.body.success).toBe(true);
		});

		it('returns 400 INVALID_REQUEST when groupBy is unsupported', async () => {
			const res = await request(server)
				.get('/api/outcomes/summary?groupBy=symbol')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(res.body).toMatchObject({
				code: 'INVALID_REQUEST',
			});
			expect(res.body.error).toContain('groupBy');
		});

		it('returns 400 INVALID_REQUEST when more than two groupBy axes are supplied', async () => {
			const res = await request(server)
				.get('/api/outcomes/summary?groupBy=setupType&groupBy=timeframe&groupBy=exchange')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(res.body).toMatchObject({
				code: 'INVALID_REQUEST',
			});
		});

		it('returns 400 INVALID_REQUEST for invalid compare values', async () => {
			const res = await request(server)
				.get('/api/outcomes/summary?compare=last30d')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(res.body).toMatchObject({
				code: 'INVALID_REQUEST',
			});
			expect(res.body.error).toContain('compare');
		});

		it('returns 400 INVALID_REQUEST when compare is combined with from/to', async () => {
			const res = await request(server)
				.get('/api/outcomes/summary?compare=last7d&from=2026-08-20T00:00:00.000Z')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(res.body).toMatchObject({
				code: 'INVALID_REQUEST',
			});
			expect(res.body.error).toContain('from/to');
		});

		it('passes normalized groupBy and compare to the service and returns buckets', async () => {
			const mockSummary = {
				available: true,
				totalSignalsReceived: 50,
				totalSignalsEvaluated: 45,
				coveragePercent: 90,
				exchangeBreakdown: {},
				providerBreakdown: {},
				entryPriceSourceBreakdown: {},
				eligibilityBreakdown: {},
				windows: {},
				drawdownProxy: {
					averageMaxAdverseExcursionPercent: 0,
					absoluteMaxAdverseExcursionPercent: 0,
				},
				falsePositiveCandidatesCount: 0,
				falsePositiveCandidates: [],
				latencyCostMetadata: {
					averageProcessingTimeMs: 100,
					tokenUsage: { inputTokens: 0, outputTokens: 0, totalCost: 0 },
				},
				buckets: [
					{
						groupKey: { setupType: 'breakout' },
						count: 30,
						evaluatedCount: 28,
						coveragePercent: 93.33,
						confidence: 'low',
						targetHitRatePercent: 70,
						stopHitRatePercent: 20,
						expectancyR: 1.2,
						hitRatePercent: 60,
						targetEligibleWindows: 25,
						stopEligibleWindows: 25,
						populationNote: null,
					},
				],
				comparisonWindow: {
					current: { from: '2026-08-27T00:00:00.000Z', to: '2026-09-03T00:00:00.000Z', durationMs: 604800000 },
					baseline: { from: '2026-08-20T00:00:00.000Z', to: '2026-08-27T00:00:00.000Z', durationMs: 604800000 },
				},
			};
			signalOutcomeService.summarizeOutcomes.mockResolvedValue(mockSummary);

			const res = await request(server)
				.get('/api/outcomes/summary?groupBy=setupType&compare=last7d')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(signalOutcomeService.summarizeOutcomes).toHaveBeenCalledWith(expect.objectContaining({
				groupBy: ['setupType'],
				compare: 'last7d',
			}));
			expect(res.body.success).toBe(true);
			expect(res.body.summary.buckets).toHaveLength(1);
			expect(res.body.summary.comparisonWindow).toBeDefined();
		});

		it('includes acknowledgementBreakdown when includeAcknowledgments=true', async () => {
			signalOutcomeService.summarizeOutcomes.mockResolvedValue({ totalSignalsReceived: 5 });
			alertAcknowledgementService.isEnabled.mockReturnValue(true);
			alertAcknowledgementService.summarizeAcknowledgements.mockResolvedValue({
				total: 3,
				breakdown: { took_trade: 2, skipped: 1, no_trade_no_signal: 0, snoozed: 0 },
				bySymbol: { BTCUSDT: 3 },
				byExchange: { BINANCE: 3 },
				storage: 'firestore',
				window: { from: null, to: null, limit: 1000 },
			});

			const res = await request(server)
				.get('/api/outcomes/summary?includeAcknowledgments=true')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.body.summary.acknowledgementBreakdown.total).toBe(3);
			expect(res.body.summary.acknowledgementBreakdown.breakdown.took_trade).toBe(2);
		});

		it('omits acknowledgementBreakdown when includeAcknowledgments is absent', async () => {
			signalOutcomeService.summarizeOutcomes.mockResolvedValue({ totalSignalsReceived: 5 });
			alertAcknowledgementService.isEnabled.mockReturnValue(true);

			const res = await request(server)
				.get('/api/outcomes/summary')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.body.summary.acknowledgementBreakdown).toBeUndefined();
			expect(alertAcknowledgementService.summarizeAcknowledgements).not.toHaveBeenCalled();
		});

		it('returns 400 when includeAcknowledgments has an invalid value', async () => {
			signalOutcomeService.summarizeOutcomes.mockResolvedValue({ totalSignalsReceived: 5 });

			const res = await request(server)
				.get('/api/outcomes/summary?includeAcknowledgments=yes')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(res.body.code).toBe('INVALID_REQUEST');
		});
	});

	describe('GET /api/outcomes/:outcomeId', () => {
		it('returns 401 when request lacks a valid api key', async () => {
			const res = await request(server)
				.get('/api/outcomes/outcome-123')
				.expect(401);

			expect(res.body.error).toContain('Unauthorized');
		});

		it('returns 403 when signal outcome tracking is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);

			const res = await request(server)
				.get('/api/outcomes/outcome-123')
				.set('x-api-key', 'test-key')
				.expect(403);

			expect(res.body).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.',
				code: 'FEATURE_DISABLED',
			}));
		});

		it('returns 404 when outcomeId does not exist', async () => {
			signalOutcomeService.getOutcomeById.mockResolvedValue(null);

			const res = await request(server)
				.get('/api/outcomes/unknown-id')
				.set('x-api-key', 'test-key')
				.expect(404);

			expect(res.body).toEqual(expect.objectContaining({
				error: 'Outcome not found',
				code: 'NOT_FOUND',
			}));
			expect(signalOutcomeService.getOutcomeById).toHaveBeenCalledWith('unknown-id');
		});

		it('returns 503 when Firestore read fails', async () => {
			const error = new Error('Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomeById.mockRejectedValue(error);

			const res = await request(server)
				.get('/api/outcomes/outcome-123')
				.set('x-api-key', 'test-key')
				.expect(503);

			expect(res.body).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.',
				code: 'STORAGE_UNAVAILABLE',
			}));
		});

		it('returns the sanitized outcome document when found', async () => {
			signalOutcomeService.getOutcomeById.mockResolvedValue({
				id: 'outcome-123',
				receivedAt: '2026-08-23T12:00:00.000Z',
				requestId: 'req-1',
				source: 'news-monitor',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				assetClass: 'crypto',
				timeframe: '1h',
				setupType: 'breakout',
				score: 0.9,
				side: 'BUY',
				price: 65000,
				entryPriceSource: 'tradingview-mcp',
				stop: 63000,
				target: 68000,
				marketDataProvider: 'binance',
				eligibilityState: 'supported_provider',
				eligibilityReason: null,
				outcomeEvaluated: true,
				outcomes: {
					'1h': { status: 'evaluated', return: 1.5 },
				},
				sources: [],
				tokenUsage: { totalTokens: 140 },
				processingTimeMs: 150,
			});

			const res = await request(server)
				.get('/api/outcomes/outcome-123')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.body).toEqual({
				success: true,
				outcome: {
					id: 'outcome-123',
					receivedAt: '2026-08-23T12:00:00.000Z',
					requestId: 'req-1',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					assetClass: 'crypto',
					timeframe: '1h',
					setupType: 'breakout',
					score: 0.9,
					side: 'BUY',
					price: 65000,
					entryPriceSource: 'tradingview-mcp',
					stop: 63000,
					target: 68000,
					marketDataProvider: 'binance',
					eligibilityState: 'supported_provider',
					eligibilityReason: null,
					outcomeEvaluated: true,
					outcomes: { '1h': { status: 'evaluated', return: 1.5 } },
					sources: [],
					tokenUsage: { totalTokens: 140 },
					processingTimeMs: 150,
				},
			});
		});
	});

	describe('GET /api/outcomes/export', () => {
		it('returns 401 when request lacks a valid api key', async () => {
			const res = await request(server)
				.get('/api/outcomes/export?from=2026-08-23T00:00:00.000Z&to=2026-08-24T00:00:00.000Z')
				.expect(401);

			expect(res.body.error).toContain('Unauthorized');
		});

		it('returns 403 when signal outcome tracking is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);

			const res = await request(server)
				.get('/api/outcomes/export?from=2026-08-23T00:00:00.000Z&to=2026-08-24T00:00:00.000Z')
				.set('x-api-key', 'test-key')
				.expect(403);

			expect(res.body).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.',
				code: 'FEATURE_DISABLED',
			}));
		});

		it('returns 400 when from/to bounds are missing', async () => {
			const res = await request(server)
				.get('/api/outcomes/export?format=jsonl')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body).toEqual(expect.objectContaining({
				error: 'Export requests require bounded from and to ISO-8601 timestamps.',
				code: 'INVALID_REQUEST',
			}));
			expect(signalOutcomeService.exportOutcomes).not.toHaveBeenCalled();
		});

		it('returns 400 when window exceeds 31 days', async () => {
			const res = await request(server)
				.get('/api/outcomes/export?from=2026-01-01T00:00:00.000Z&to=2026-03-01T00:00:00.000Z')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(res.body.code).toBe('INVALID_REQUEST');
		});

		it('returns 400 when format is invalid', async () => {
			const res = await request(server)
				.get('/api/outcomes/export?format=xlsx&from=2026-08-23T00:00:00.000Z&to=2026-08-24T00:00:00.000Z')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body).toEqual(expect.objectContaining({
				error: 'Invalid export format. Use jsonl or csv.',
				code: 'INVALID_REQUEST',
			}));
			expect(signalOutcomeService.exportOutcomes).not.toHaveBeenCalled();
		});

		it('returns 503 when Firestore read fails', async () => {
			const error = new Error('Signal outcome tracking is enabled but Firestore is unavailable. Check Firestore credentials and project configuration.');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.exportOutcomes.mockRejectedValue(error);

			const res = await request(server)
				.get('/api/outcomes/export?from=2026-08-23T00:00:00.000Z&to=2026-08-24T00:00:00.000Z')
				.set('x-api-key', 'test-key')
				.expect(503);

			expect(res.body.code).toBe('STORAGE_UNAVAILABLE');
		});

		it('exports outcomes as JSONL with filters', async () => {
			signalOutcomeService.exportOutcomes.mockResolvedValue({
				window: {
					from: '2026-08-23T00:00:00.000Z',
					to: '2026-08-24T00:00:00.000Z',
					limit: 100,
					maxDays: 31,
				},
				outcomes: [
					{
						id: 'outcome-1',
						receivedAt: '2026-08-23T12:00:00.000Z',
						source: 'webhook',
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						side: 'BUY',
						price: 65000,
						score: 0.9,
						outcomes: { '1h': { status: 'evaluated', return: 1.5 } },
					},
				],
			});

			const res = await request(server)
				.get('/api/outcomes/export?format=jsonl&from=2026-08-23T00:00:00.000Z&to=2026-08-24T00:00:00.000Z&symbol=BTCUSDT&exchange=BINANCE&limit=100')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(signalOutcomeService.exportOutcomes).toHaveBeenCalledWith({
				from: '2026-08-23T00:00:00.000Z',
				to: '2026-08-24T00:00:00.000Z',
				limit: 100,
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				setupType: undefined,
				signal: expect.any(AbortSignal),
			});
			expect(res.headers['content-type']).toContain('application/x-ndjson');
			expect(res.headers['content-disposition']).toMatch(/^attachment; filename="outcomes-/);
			const lines = res.text.trim().split('\n').map((line) => JSON.parse(line));
			expect(lines).toEqual([
				{
					id: 'outcome-1',
					receivedAt: '2026-08-23T12:00:00.000Z',
					source: 'webhook',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 65000,
					score: 0.9,
					outcomes: { '1h': { status: 'evaluated', return: 1.5 } },
				},
			]);
		});

		it('exports outcomes as CSV and neutralizes formula-leading strings', async () => {
			signalOutcomeService.exportOutcomes.mockResolvedValue({
				window: {
					from: '2026-08-23T00:00:00.000Z',
					to: '2026-08-24T00:00:00.000Z',
					limit: 50,
					maxDays: 31,
				},
				outcomes: [
					{
						id: '=outcome-1',
						receivedAt: '\t@received-at',
						source: 'webhook',
						symbol: '-BTCUSDT',
						exchange: '@BINANCE',
						side: 'BUY',
						price: 65000,
						setupType: '=SUM(1,1)',
						score: 0.9,
						outcomes: { '1h': { status: 'evaluated' } },
					},
				],
			});

			const res = await request(server)
				.get('/api/outcomes/export?format=csv&from=2026-08-23T00:00:00.000Z&to=2026-08-24T00:00:00.000Z')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.headers['content-type']).toContain('text/csv');
			expect(res.text).toContain('id,receivedAt,source,symbol,exchange,side,price,setupType,score,outcomes');
			expect(res.text).toContain('\'=outcome-1');
			expect(res.text).toContain('\'\t@received-at');
			expect(res.text).toContain('\'-BTCUSDT');
			expect(res.text).toContain('\'@BINANCE');
			expect(res.text).toContain('\'=SUM(1,1)');
		});
	});

	describe('GET /api/outcomes/trend', () => {
		it('returns 401 when API key is missing', async () => {
			await request(server)
				.get('/api/outcomes/trend')
				.expect(401);
		});

		it('returns 403 when outcome tracking is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);

			const res = await request(server)
				.get('/api/outcomes/trend?window=1D')
				.set('x-api-key', 'test-key')
				.expect(403);

			expect(res.body.code).toBe('FEATURE_DISABLED');
		});

		it('returns 400 when window is unsupported', async () => {
			const res = await request(server)
				.get('/api/outcomes/trend?window=5m')
				.set('x-api-key', 'test-key')
				.expect(400);

			expect(res.body.code).toBe('INVALID_REQUEST');
		});

		it('returns 200 with daily trend points when valid', async () => {
			signalOutcomeService.getOutcomesTrend.mockResolvedValue({
				success: true,
				window: '1D',
				bucket: 'all',
				from: '2026-08-01',
				to: '2026-08-20',
				totalDays: 2,
				trend: [
					{
						date: '2026-08-19',
						window: '1D',
						bucket: 'all',
						sampleSize: 12,
						wins: 8,
						losses: 4,
						hitRatePercent: 66.67,
						avgMfe: 2.45,
						avgMae: -0.85,
						finalized: true,
					},
					{
						date: '2026-08-20',
						window: '1D',
						bucket: 'all',
						sampleSize: 10,
						wins: 7,
						losses: 3,
						hitRatePercent: 70.0,
						avgMfe: 2.8,
						avgMae: -0.65,
						finalized: true,
					},
				],
			});

			const res = await request(server)
				.get('/api/outcomes/trend?window=1D&bucket=all&from=2026-08-01&to=2026-08-20')
				.set('x-api-key', 'test-key')
				.expect(200);

			expect(res.body.success).toBe(true);
			expect(res.body.totalDays).toBe(2);
			expect(res.body.trend).toHaveLength(2);
			expect(res.body.trend[0].date).toBe('2026-08-19');
			expect(res.body.trend[1].hitRatePercent).toBe(70.0);
			expect(signalOutcomeService.getOutcomesTrend).toHaveBeenCalledWith(
				expect.objectContaining({
					window: '1D',
					bucket: 'all',
					from: '2026-08-01T00:00:00.000Z',
					to: '2026-08-20T00:00:00.000Z',
				}),
			);
		});

		it('returns 503 when Firestore is unavailable', async () => {
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomesTrend.mockRejectedValue(error);

			const res = await request(server)
				.get('/api/outcomes/trend?window=1D')
				.set('x-api-key', 'test-key')
				.expect(503);

			expect(res.body.code).toBe('STORAGE_UNAVAILABLE');
		});
	});

	describe('GET /api/outcomes/leaderboard', () => {
		it('returns 401 when unauthenticated', async () => {
			const res = await request(server)
				.get('/api/outcomes/leaderboard')
				.expect(401);
			expect(res.body.error).toContain('Unauthorized');
		});

		it('returns 403 when feature is disabled or Remote Config disables leaderboard', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const res1 = await request(server)
				.get('/api/outcomes/leaderboard')
				.set('x-api-key', 'test-key')
				.expect(403);
			expect(res1.body.code).toBe('FEATURE_DISABLED');

			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValueOnce(false);
			const res2 = await request(server)
				.get('/api/outcomes/leaderboard')
				.set('x-api-key', 'test-key')
				.expect(403);
			expect(res2.body.code).toBe('FEATURE_DISABLED');
			expect(signalOutcomeService.getOutcomeById).not.toHaveBeenCalled();
		});

		it('returns 400 on invalid query bounds', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValue(true);

			const res = await request(server)
				.get('/api/outcomes/leaderboard?sort=bad&minTrades=1001')
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body.code).toBe('INVALID_REQUEST');
		});

		it('returns 200 with ranked leaderboard and echoes X-Request-Id', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomesLeaderboard.mockResolvedValue({
				success: true,
				groupBy: ['setupType'],
				window: '1D',
				from: '2026-08-21T00:00:00.000Z',
				to: '2026-08-28T00:00:00.000Z',
				minTradesApplied: 10,
				sort: 'expectancy',
				order: 'desc',
				limit: 20,
				ranked: [
					{
						rank: 1,
						key: 'pullback',
						components: { setupType: 'pullback' },
						trades: 42,
						wins: 28,
						losses: 12,
						breakeven: 2,
						hitRate: 0.6667,
						hitRateCI95: { lower: 0.5155, upper: 0.7899 },
						expectancyR: 0.42,
						expectancyRCI95: { lower: 0.12, upper: 0.72 },
						averageMAEPercent: -1.8,
						averageMFEPercent: 3.1,
						averageReturnPercent: 1.6,
						firstHitBreakdown: { target: 28, stop: 12, neither: 2 },
						isStatisticallyReliable: true,
						reliabilityNote: 'n=42 >= 30; normal 95% CI excludes zero (net-positive).',
					},
				],
				excludedBelowThreshold: 1,
				unreliableCohorts: [
					{ key: 'scalp', components: { setupType: 'scalp' }, trades: 4, reason: 'below minTrades=10' },
				],
				coverage: {
					scannedDocs: 47,
					docsWithEvaluatedWindow: 46,
					docsWithoutEvaluatedWindow: 1,
					totalCohorts: 2,
					unreliableCohortsCount: 1,
					maxScanDocs: 1000,
					truncatedByScanLimit: false,
				},
				warnings: [],
				requestId: 'lb-int-req-1',
			});

			const res = await request(server)
				.get('/api/outcomes/leaderboard?groupBy=setupType&window=1D&minTrades=10')
				.set('x-api-key', 'test-key')
				.set('X-Request-Id', 'lb-int-req-1')
				.expect(200);

			expect(res.headers['x-request-id']).toBe('lb-int-req-1');
			expect(res.body.success).toBe(true);
			expect(res.body.ranked).toHaveLength(1);
			expect(res.body.unreliableCohorts).toHaveLength(1);
		});

		it('returns 503 when Firestore is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValue(true);
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomesLeaderboard.mockRejectedValue(error);

			const res = await request(server)
				.get('/api/outcomes/leaderboard')
				.set('x-api-key', 'test-key')
				.expect(503);
			expect(res.body.code).toBe('STORAGE_UNAVAILABLE');
		});
	});

	describe('GET /api/outcomes/cooccurrence', () => {
		it('returns 401 when unauthenticated', async () => {
			const res = await request(server)
				.get('/api/outcomes/cooccurrence')
				.expect(401);
			expect(res.body.error).toContain('Unauthorized');
		});

		it('returns 403 when signal outcome tracking is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const res = await request(server)
				.get('/api/outcomes/cooccurrence')
				.set('x-api-key', 'test-key')
				.expect(403);
			expect(res.body.code).toBe('FEATURE_DISABLED');
			expect(signalOutcomeService.getOutcomesCooccurrence).not.toHaveBeenCalled();
		});

		it('returns 400 on invalid query parameters', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);

			for (const query of [
				'minSamples=0',
				'bucketMinutes=61',
				'limit=51',
				'limit=1e1',
				'window=2D',
				'enriched=maybe',
				'from=2026-11-10T00:00:00.000Z&to=2026-11-01T00:00:00.000Z',
			]) {
				const res = await request(server)
					.get(`/api/outcomes/cooccurrence?${query}`)
					.set('x-api-key', 'test-key')
					.expect(400);
				expect(res.body.code).toBe('INVALID_REQUEST');
			}
			expect(signalOutcomeService.getOutcomesCooccurrence).not.toHaveBeenCalled();
		});

		it('returns 200 with co-occurrence pairs and echoes X-Request-Id', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomesCooccurrence.mockResolvedValue({
				success: true,
				window: '1D',
				bucketMinutes: 5,
				from: '2026-10-29T12:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				minSamplesApplied: 20,
				overallHitRate: 0.54,
				cooccurrence: [
					{
						sourceA: 'market-scanner',
						sourceB: 'webhook-alert',
						pair: 'market-scanner + webhook-alert',
						alignedCount: 18,
						contradictedCount: 4,
						sampleCount: 22,
						agreementRate: 0.8182,
						alignedEvaluatedCount: 18,
						contradictedEvaluatedCount: 4,
						hitRateWhenAligned: 0.7222,
						hitRateWhenContradicted: 0.25,
						overallHitRate: 0.54,
						lift: 1.3374,
					},
				],
				excludedBelowThreshold: 1,
				pagination: {
					limit: 10,
					offset: 0,
					totalPairs: 1,
					returnedPairs: 1,
					hasMore: false,
					nextOffset: null,
				},
				coverage: {
					scannedDocs: 48,
					filteredDocs: 48,
					docsParticipatingInBuckets: 44,
					bucketsEvaluated: 24,
					multiSourceBuckets: 22,
					overallEvaluated: 48,
					maxScanDocs: 1000,
					truncatedByScanLimit: false,
				},
				warnings: [],
				requestId: 'cooc-int-req-1',
			});

			const res = await request(server)
				.get('/api/outcomes/cooccurrence?from=2026-10-29T12:00:00.000Z&to=2026-11-28T12:00:00.000Z&minSamples=20')
				.set('x-api-key', 'test-key')
				.set('X-Request-Id', 'cooc-int-req-1')
				.expect(200);

			expect(res.headers['x-request-id']).toBe('cooc-int-req-1');
			expect(res.body.success).toBe(true);
			expect(res.body.cooccurrence).toHaveLength(1);
			expect(res.body.cooccurrence[0].lift).toBe(1.3374);
		});

		it('returns 503 when Firestore is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomesCooccurrence.mockRejectedValue(error);

			const res = await request(server)
				.get('/api/outcomes/cooccurrence')
				.set('x-api-key', 'test-key')
				.expect(503);
			expect(res.body.code).toBe('STORAGE_UNAVAILABLE');
		});
	});
});
