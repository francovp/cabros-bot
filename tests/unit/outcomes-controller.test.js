'use strict';

const httpMocks = require('node-mocks-http');
const {
	listOutcomes,
	summarizeOutcomes,
	getOutcomesCalibration,
	getOutcomesTrend,
	getOutcomesLeaderboard,
	getOutcomesCooccurrence,
	getOutcomeById,
	exportOutcomes,
	parseExportLimit,
	parseExportFormat,
	parseOptionalSetupType,
	escapeCsvValue,
	buildOutcomeCsv,
	parseLimit,
	parseStatus,
	parseWindow,
	parseTrendWindow,
	parseOptionalTimestamp,
	parseGroupBy,
	parseCompare,
} = require('../../src/controllers/outcomes/outcomes');
const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');
const sentryService = require('../../src/services/monitoring/SentryService');

jest.mock('../../src/services/storage/SignalOutcomeService', () => ({
	isEnabled: jest.fn(),
	isLeaderboardEnabled: jest.fn(() => true),
	listOutcomes: jest.fn(),
	summarizeOutcomes: jest.fn(),
	getOutcomesLeaderboard: jest.fn(),
	getOutcomesCooccurrence: jest.fn(),
	getOutcomesCalibration: jest.fn(),
	getOutcomesTrend: jest.fn(),
	getOutcomeById: jest.fn(),
	exportOutcomes: jest.fn(),
	STORAGE_UNAVAILABLE_CODE: 'STORAGE_UNAVAILABLE',
	INVALID_CURSOR_MESSAGE: 'Invalid before cursor. Use an ISO-8601 timestamp or the nextBefore cursor from a previous response.',
}));

jest.mock('../../src/services/monitoring/SentryService', () => ({
	captureRuntimeError: jest.fn(),
}));

describe('Outcomes Controller Unit Tests', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	describe('helpers', () => {
		describe('parseLimit', () => {
			it('returns 50 by default', () => {
				expect(parseLimit(undefined)).toBe(50);
			});

			it('parses valid integer limits within [1, 100]', () => {
				expect(parseLimit('10')).toBe(10);
				expect(parseLimit('1')).toBe(1);
				expect(parseLimit('100')).toBe(100);
			});

			it('returns null for invalid limits', () => {
				expect(parseLimit('0')).toBeNull();
				expect(parseLimit('-5')).toBeNull();
				expect(parseLimit('101')).toBeNull();
				expect(parseLimit('invalid')).toBeNull();
			});
		});

		describe('parseStatus', () => {
			it('returns undefined when omitted', () => {
				expect(parseStatus(undefined)).toBeUndefined();
			});

			it('parses valid statuses case-insensitively', () => {
				expect(parseStatus('pending')).toBe('pending');
				expect(parseStatus('Pending')).toBe('pending');
				expect(parseStatus('evaluated')).toBe('evaluated');
				expect(parseStatus('EVALUATED')).toBe('evaluated');
				expect(parseStatus('unavailable')).toBe('unavailable');
			});

			it('returns null for invalid statuses', () => {
				expect(parseStatus('completed')).toBeNull();
				expect(parseStatus('failed')).toBeNull();
				expect(parseStatus(123)).toBeNull();
			});
		});

		describe('parseWindow', () => {
			it('returns undefined when omitted', () => {
				expect(parseWindow(undefined)).toBeUndefined();
			});

			it('parses and standardizes valid windows', () => {
				expect(parseWindow('1h')).toBe('1h');
				expect(parseWindow('4H')).toBe('4h');
				expect(parseWindow('1d')).toBe('1D');
				expect(parseWindow('1D')).toBe('1D');
				expect(parseWindow('1w')).toBe('1W');
				expect(parseWindow('1W')).toBe('1W');
			});

			it('returns null for invalid windows', () => {
				expect(parseWindow('2h')).toBeNull();
				expect(parseWindow('1m')).toBe('1m');
				expect(parseWindow('5m')).toBe('5m');
				expect(parseWindow('1M')).toBe('1M');
				expect(parseWindow(123)).toBeNull();
			});
		});

		describe('parseOptionalTimestamp', () => {
			it('returns undefined when omitted', () => {
				expect(parseOptionalTimestamp(undefined, 'from')).toEqual({ value: undefined });
			});

			it('returns ISO string for valid date', () => {
				expect(parseOptionalTimestamp('2026-08-23T12:00:00.000Z', 'from')).toEqual({
					value: '2026-08-23T12:00:00.000Z',
				});
			});

			it('returns error object for invalid date string', () => {
				expect(parseOptionalTimestamp('invalid-date', 'from')).toEqual({
					error: {
						error: 'Invalid from timestamp. Use an ISO-8601 timestamp.',
						code: 'INVALID_REQUEST',
					},
				});
			});
		});

		describe('parseGroupBy', () => {
			it('returns empty list when omitted', () => {
				expect(parseGroupBy(undefined)).toEqual({ value: [] });
				expect(parseGroupBy(null)).toEqual({ value: [] });
				expect(parseGroupBy([])).toEqual({ value: [] });
			});

			it('accepts single axis string', () => {
				expect(parseGroupBy('setupType')).toEqual({ value: ['setupType'] });
				expect(parseGroupBy('SETUPTYPE')).toEqual({ value: ['setupType'] });
			});

			it('accepts array of axes (1D and 2D)', () => {
				expect(parseGroupBy(['setupType'])).toEqual({ value: ['setupType'] });
				expect(parseGroupBy(['setupType', 'timeframe'])).toEqual({ value: ['setupType', 'timeframe'] });
				expect(parseGroupBy(['setupType', 'timeframe', 'exchange'])).toMatchObject({
					error: expect.objectContaining({ code: 'INVALID_REQUEST' }),
				});
			});

			it('deduplicates axes and trims whitespace', () => {
				expect(parseGroupBy(['setupType', 'setupType', 'TIMEFRAME'])).toEqual({ value: ['setupType', 'timeframe'] });
			});

			it('rejects unsupported axis', () => {
				expect(parseGroupBy('symbol')).toEqual({
					error: expect.objectContaining({ code: 'INVALID_REQUEST' }),
				});
				expect(parseGroupBy(['setupType', 'invalid_axis'])).toEqual({
					error: expect.objectContaining({ code: 'INVALID_REQUEST' }),
				});
			});

			it('rejects non-string axis entries', () => {
				expect(parseGroupBy([123])).toEqual({
					error: expect.objectContaining({ code: 'INVALID_REQUEST' }),
				});
			});
		});

		describe('parseCompare', () => {
			it('returns undefined when omitted', () => {
				expect(parseCompare(undefined)).toEqual({ value: undefined });
				expect(parseCompare(null)).toEqual({ value: undefined });
				expect(parseCompare('')).toEqual({ value: undefined });
			});

			it('accepts supported compare modes', () => {
				expect(parseCompare('last7d')).toEqual({ value: 'last7d' });
				expect(parseCompare('LAST7D')).toEqual({ value: 'last7d' });
				expect(parseCompare('previous7d')).toEqual({ value: 'previous7d' });
			});

			it('rejects unsupported compare modes', () => {
				expect(parseCompare('last30d')).toEqual({
					error: expect.objectContaining({ code: 'INVALID_REQUEST' }),
				});
			});

			it('rejects non-string compare values', () => {
				expect(parseCompare(123)).toEqual({
					error: expect.objectContaining({ code: 'INVALID_REQUEST' }),
				});
			});
		});
	});

	describe('listOutcomes', () => {
		it('returns 403 when feature is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes' });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(403);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.',
				code: 'FEATURE_DISABLED',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid limit', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes', query: { limit: '0' } });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid limit. Use an integer between 1 and 100.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid before cursor', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes', query: { before: 'not-valid-cursor' } });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid before cursor. Use an ISO-8601 timestamp or the nextBefore cursor from a previous response.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid status', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes', query: { status: 'invalid_status' } });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid status filter. Use pending, evaluated, or unavailable.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid window', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes', query: { window: '2h' } });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid window filter. Use 1m, 5m, 15m, 30m, 1h, 4h, 1D, 1W, or 1M.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid from timestamp', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes', query: { from: 'not-a-date' } });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid from timestamp. Use an ISO-8601 timestamp.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid to timestamp', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes', query: { to: 'not-a-date' } });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid to timestamp. Use an ISO-8601 timestamp.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when from is greater than to', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes',
				query: {
					from: '2026-08-23T15:00:00.000Z',
					to: '2026-08-23T10:00:00.000Z',
				},
			});
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid time window. from must be before or equal to to.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 200 with outcomes list and pagination on success', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const mockOutcomes = [
				{
					id: 'doc-1',
					receivedAt: '2026-08-23T12:00:00.000Z',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 65000,
					outcomes: {
						'1h': { status: 'evaluated', return: 1.5 },
					},
				},
			];
			signalOutcomeService.listOutcomes.mockResolvedValue({
				outcomes: mockOutcomes,
				hasMore: false,
				nextBefore: null,
			});

			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes',
				query: {
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					status: 'evaluated',
					window: '1h',
					limit: '20',
				},
			});
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(200);
			expect(signalOutcomeService.listOutcomes).toHaveBeenCalledWith({
				before: undefined,
				limit: 20,
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				status: 'evaluated',
				window: '1h',
				from: undefined,
				to: undefined,
			});
			expect(res._getJSONData()).toEqual({
				success: true,
				outcomes: mockOutcomes,
				pagination: {
					hasMore: false,
					limit: 20,
					nextBefore: null,
				},
			});
		});

		it('returns 503 when storage is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.listOutcomes.mockRejectedValue(error);

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes' });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Firestore is unavailable',
				code: 'STORAGE_UNAVAILABLE',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: true,
				requestId: expect.any(String),
			}));
			expect(sentryService.captureRuntimeError).toHaveBeenCalled();
		});

		it('returns 500 on unexpected errors', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.listOutcomes.mockRejectedValue(new Error('Unexpected crash'));

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes' });
			const res = httpMocks.createResponse();

			await listOutcomes(req, res);

			expect(res.statusCode).toBe(500);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Internal server error',
				code: 'INTERNAL_ERROR',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: true,
				requestId: expect.any(String),
			}));
			expect(sentryService.captureRuntimeError).toHaveBeenCalled();
		});
	});

	describe('summarizeOutcomes', () => {
		it('returns 403 when feature is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary' });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(403);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.',
				code: 'FEATURE_DISABLED',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when limit is invalid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary', query: { limit: '0' } });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid limit. Use an integer between 1 and 100.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when status is invalid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary', query: { status: 'invalid-status' } });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid status filter. Use pending, evaluated, or unavailable.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when window is invalid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary', query: { window: '2h' } });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid window filter. Use 1m, 5m, 15m, 30m, 1h, 4h, 1D, 1W, or 1M.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when from is not a valid date', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary', query: { from: 'not-a-date' } });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid from timestamp. Use an ISO-8601 timestamp.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when to is not a valid date', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary', query: { to: 'not-a-date' } });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid to timestamp. Use an ISO-8601 timestamp.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when from is greater than to', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: {
					from: '2026-08-23T15:00:00.000Z',
					to: '2026-08-23T10:00:00.000Z',
				},
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid time window. from must be before or equal to to.',
				code: 'INVALID_REQUEST',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 when breakdown contains an unsupported value', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: { breakdown: 'symbol,exchange' },
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual({
				error: 'Invalid breakdown parameter. Allowed values: symbol, setup.',
				code: 'INVALID_REQUEST',
			});
			expect(signalOutcomeService.summarizeOutcomes).not.toHaveBeenCalled();
		});

		it('returns 400 when setupType is repeated', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: { setupType: ['breakout', 'mean-reversion'] },
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual({
				error: 'Invalid setupType parameter. Use a single non-empty value.',
				code: 'INVALID_REQUEST',
			});
			expect(signalOutcomeService.summarizeOutcomes).not.toHaveBeenCalled();
		});

		it('returns 400 when setupType is blank', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: { setupType: '  ' },
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual({
				error: 'Invalid setupType parameter. Use a single non-empty value.',
				code: 'INVALID_REQUEST',
			});
			expect(signalOutcomeService.summarizeOutcomes).not.toHaveBeenCalled();
		});

		it('normalizes breakdown and setupType filters before calling the service', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.summarizeOutcomes.mockResolvedValue({ available: true, symbolBreakdown: [], setupBreakdown: [] });
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: { breakdown: ' Symbol, SETUP,symbol ', setupType: ' Breakout ' },
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(200);
			expect(signalOutcomeService.summarizeOutcomes).toHaveBeenCalledWith(expect.objectContaining({
				setupType: 'Breakout',
				breakdown: ['symbol', 'setup'],
			}));
		});

		it('returns 400 for invalid groupBy value', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: { groupBy: 'symbol' },
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
			expect(res._getJSONData().error).toContain('groupBy');
		});

		it('returns 400 for too many groupBy axes', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: { groupBy: ['setupType', 'timeframe', 'exchange'] },
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
		});

		it('returns 400 for invalid compare value', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: { compare: 'last30d' },
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
			expect(res._getJSONData().error).toContain('compare');
		});

		it('passes groupBy and compare through to the service', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.summarizeOutcomes.mockResolvedValue({
				available: true,
				totalSignalsReceived: 1,
			});
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: {
					groupBy: ['setupType', 'timeframe'],
					compare: 'last7d',
				},
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(200);
			expect(signalOutcomeService.summarizeOutcomes).toHaveBeenCalledWith({
				limit: 50,
				symbol: undefined,
				exchange: undefined,
				status: undefined,
				window: undefined,
				from: undefined,
				to: undefined,
				groupBy: ['setupType', 'timeframe'],
				compare: 'last7d',
			});
		});

		it('returns 200 with aggregate summary on success', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const mockSummary = {
				available: true,
				totalSignalsReceived: 10,
				totalSignalsEligible: 8,
				totalSignalsEvaluated: 8,
				totalSignalsPending: 0,
				totalSignalsUnavailable: 2,
				coveragePercent: 80,
				isCoverageComplete: false,
				targetHitRatePercent: 62.5,
				stopHitRatePercent: 25.0,
				expectancyR: 0.45,
				populationNote: 'Metrics represent 8 evaluated signals out of 10 total received signals (80% coverage).',
				exchangeBreakdown: { BINANCE: { received: 10, eligible: 8, evaluated: 8, pending: 0, unavailable: 2 } },
				providerBreakdown: { binance: { received: 10, eligible: 8, evaluated: 8, pending: 0, unavailable: 2 } },
				entryPriceSourceBreakdown: { 'tradingview-mcp': 8, none: 2 },
				eligibilityBreakdown: { supported_provider: 8, missing_entry_price: 2 },
				windows: {
					'1h': {
						totalSignals: 8,
						hitRatePercent: 75,
						targetEligibleWindows: 8,
						stopEligibleWindows: 8,
						targetHitRatePercent: 62.5,
						stopHitRatePercent: 25.0,
						expectancyR: 0.45,
						averageReturnPercent: 1.25,
						averageMfePercent: 2.1,
						averageMaePercent: -0.5,
						maxAdverseExcursionPercent: -1.2,
					},
				},
				drawdownProxy: {
					averageMaxAdverseExcursionPercent: -0.5,
					absoluteMaxAdverseExcursionPercent: -1.2,
				},
				falsePositiveCandidatesCount: 0,
				falsePositiveCandidates: [],
				latencyCostMetadata: {
					averageProcessingTimeMs: 120,
					tokenUsage: { inputTokens: 500, outputTokens: 200, totalCost: 0.00015 },
				},
			};
			signalOutcomeService.summarizeOutcomes.mockResolvedValue(mockSummary);

			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/summary',
				query: {
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					status: 'evaluated',
					window: '1h',
					limit: '20',
					from: '2026-08-20T00:00:00.000Z',
					to: '2026-08-25T00:00:00.000Z',
				},
			});
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(200);
			expect(signalOutcomeService.summarizeOutcomes).toHaveBeenCalledWith({
				limit: 20,
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				status: 'evaluated',
				window: '1h',
				from: '2026-08-20T00:00:00.000Z',
				to: '2026-08-25T00:00:00.000Z',
			});
			expect(res._getJSONData()).toEqual({
				success: true,
				summary: mockSummary,
			});
		});

		it('returns 200 with typed empty summary when dataset is empty', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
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

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary' });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(200);
			expect(res._getJSONData()).toEqual({
				success: true,
				summary: emptySummary,
			});
		});

		it('returns 503 when storage is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.summarizeOutcomes.mockRejectedValue(error);

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary' });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Firestore is unavailable',
				code: 'STORAGE_UNAVAILABLE',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: true,
				requestId: expect.any(String),
			}));
			expect(sentryService.captureRuntimeError).toHaveBeenCalled();
		});

		it('returns 500 on unexpected errors', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.summarizeOutcomes.mockRejectedValue(new Error('Unexpected database error'));

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/summary' });
			const res = httpMocks.createResponse();

			await summarizeOutcomes(req, res);

			expect(res.statusCode).toBe(500);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Internal server error',
				code: 'INTERNAL_ERROR',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: true,
				requestId: expect.any(String),
			}));
			expect(sentryService.captureRuntimeError).toHaveBeenCalled();
		});
	});

	describe('getOutcomesCalibration', () => {
		it('returns 403 when feature is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/calibration' });
			const res = httpMocks.createResponse();

			await getOutcomesCalibration(req, res);

			expect(res.statusCode).toBe(403);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Signal outcome tracking feature is disabled. Set ENABLE_SIGNAL_OUTCOME_TRACKING=true to enable.',
				code: 'FEATURE_DISABLED',
			}));
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				success: false,
				retryable: false,
				requestId: expect.any(String),
			}));
		});

		it('returns 400 for invalid limit', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);

			for (const invalidLimit of ['9999', '1.9', '10junk', 'abc', '-5', '0']) {
				const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/calibration', query: { limit: invalidLimit } });
				const res = httpMocks.createResponse();

				await getOutcomesCalibration(req, res);

				expect(res.statusCode).toBe(400);
				expect(res._getJSONData().code).toBe('INVALID_REQUEST');
			}
		});

		it('returns 400 for invalid window', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/calibration', query: { window: '2h' } });
			const res = httpMocks.createResponse();

			await getOutcomesCalibration(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
		});

		it('returns 400 when from > to', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);

			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/calibration',
				query: { from: '2026-08-20T00:00:00.000Z', to: '2026-08-10T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await getOutcomesCalibration(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
		});

		it('returns 200 with calibration data when valid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const mockCalibration = {
				available: true,
				totalScoredAlerts: 25,
				buckets: [],
				suggestedThreshold: 0.75,
				suggestedThresholdRationale: 'Alerts at 0.75+ show 55%+ target hit rate at 4h window',
			};
			signalOutcomeService.getOutcomesCalibration.mockResolvedValue(mockCalibration);

			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/calibration',
				query: { window: '4h', symbol: 'BTCUSDT', exchange: 'BINANCE' },
			});
			const res = httpMocks.createResponse();

			await getOutcomesCalibration(req, res);

			expect(res.statusCode).toBe(200);
			expect(res._getJSONData()).toEqual({
				success: true,
				calibration: mockCalibration,
			});
			expect(signalOutcomeService.getOutcomesCalibration).toHaveBeenCalledWith(expect.objectContaining({
				window: '4h',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
			}));
		});

		it('forwards req.requestDeadlineSignal to getOutcomesCalibration', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomesCalibration.mockResolvedValue({ available: false, buckets: [] });

			const mockSignal = { aborted: false };
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/calibration',
				query: { window: '4h' },
			});
			req.requestDeadlineSignal = mockSignal;
			const res = httpMocks.createResponse();

			await getOutcomesCalibration(req, res);

			expect(signalOutcomeService.getOutcomesCalibration).toHaveBeenCalledWith(expect.objectContaining({
				window: '4h',
				signal: mockSignal,
			}));
		});

		it('returns 503 when storage is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomesCalibration.mockRejectedValue(error);

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/calibration' });
			const res = httpMocks.createResponse();

			await getOutcomesCalibration(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData().code).toBe('STORAGE_UNAVAILABLE');
		});
	});

	describe('helpers for export endpoints', () => {
		describe('parseExportLimit', () => {
			it('returns 100 by default', () => {
				expect(parseExportLimit(undefined)).toBe(100);
			});

			it('parses valid integer limits within [1, 1000]', () => {
				expect(parseExportLimit('1')).toBe(1);
				expect(parseExportLimit('500')).toBe(500);
				expect(parseExportLimit('1000')).toBe(1000);
			});

			it('returns null for invalid limits', () => {
				expect(parseExportLimit('0')).toBeNull();
				expect(parseExportLimit('1001')).toBeNull();
				expect(parseExportLimit('abc')).toBeNull();
			});
		});

		describe('parseExportFormat', () => {
			it('returns jsonl by default', () => {
				expect(parseExportFormat(undefined)).toBe('jsonl');
			});

			it('returns the format case-insensitively', () => {
				expect(parseExportFormat('jsonl')).toBe('jsonl');
				expect(parseExportFormat('JSONL')).toBe('jsonl');
				expect(parseExportFormat('csv')).toBe('csv');
				expect(parseExportFormat('CSV')).toBe('csv');
			});

			it('returns null for invalid formats', () => {
				expect(parseExportFormat('xlsx')).toBeNull();
				expect(parseExportFormat('yaml')).toBeNull();
				expect(parseExportFormat(123)).toBeNull();
			});
		});

		describe('parseOptionalSetupType', () => {
			it('returns undefined for non-strings', () => {
				expect(parseOptionalSetupType(undefined)).toBeUndefined();
				expect(parseOptionalSetupType(123)).toBeUndefined();
				expect(parseOptionalSetupType(null)).toBeUndefined();
			});

			it('returns the trimmed value for non-empty strings', () => {
				expect(parseOptionalSetupType('breakout')).toBe('breakout');
				expect(parseOptionalSetupType('  momentum  ')).toBe('momentum');
			});

			it('returns undefined for empty strings', () => {
				expect(parseOptionalSetupType('')).toBeUndefined();
				expect(parseOptionalSetupType('   ')).toBeUndefined();
			});
		});

		describe('escapeCsvValue', () => {
			it('returns empty string for null and undefined', () => {
				expect(escapeCsvValue(null)).toBe('');
				expect(escapeCsvValue(undefined)).toBe('');
			});

			it('serializes objects as JSON', () => {
				expect(escapeCsvValue({ a: 1 })).toBe('"{""a"":1}"');
			});

			it('neutralizes formula-leading strings without breaking numbers', () => {
				expect(escapeCsvValue('=plain')).toBe('\'=plain');
				expect(escapeCsvValue('+boom')).toBe('\'+boom');
				expect(escapeCsvValue('-1')).toBe('-1');
				expect(escapeCsvValue('@host')).toBe('\'@host');
				expect(escapeCsvValue('\t=attack')).toBe('\'\t=attack');
				expect(escapeCsvValue('\r=attack')).toBe('"\'\r=attack"');
				expect(escapeCsvValue('＝formula')).toBe('\'＝formula');
				expect(escapeCsvValue('＋formula')).toBe('\'＋formula');
				expect(escapeCsvValue('－formula')).toBe('\'－formula');
				expect(escapeCsvValue('＠formula')).toBe('\'＠formula');
				expect(escapeCsvValue('=SUM(1,1)')).toBe('"\'=SUM(1,1)"');
				expect(escapeCsvValue('=@SUM(1,1), "quoted"\r\n+next')).toBe('"\'=@SUM(1,1), ""quoted""\r\n+next"');
			});

			it('quotes values containing commas, quotes, or newlines', () => {
				expect(escapeCsvValue('a,b')).toBe('"a,b"');
				expect(escapeCsvValue('say "hi"')).toBe('"say ""hi"""');
				expect(escapeCsvValue('line1\nline2')).toBe('"line1\nline2"');
			});
		});

		describe('buildOutcomeCsv', () => {
			it('returns the header row for an empty list', () => {
				expect(buildOutcomeCsv([])).toBe('id,receivedAt,source,symbol,exchange,side,price,setupType,score,outcomes');
			});

			it('renders one CSV row per outcome', () => {
				const csv = buildOutcomeCsv([
					{
						id: 'outcome-1',
						receivedAt: '2026-08-23T12:00:00.000Z',
						source: 'webhook',
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						side: 'BUY',
						price: 65000,
						setupType: 'breakout',
						score: 0.9,
						outcomes: { '1h': { status: 'evaluated' } },
					},
				]);
				const lines = csv.split('\n');
				expect(lines[0]).toBe('id,receivedAt,source,symbol,exchange,side,price,setupType,score,outcomes');
				expect(lines[1]).toBe('outcome-1,2026-08-23T12:00:00.000Z,webhook,BTCUSDT,BINANCE,BUY,65000,breakout,0.9,"{""1h"":{""status"":""evaluated""}}"');
			});
		});
	});

	describe('getOutcomeById', () => {
		it('returns 403 when feature is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/outcome-1', params: { outcomeId: 'outcome-1' } });
			const res = httpMocks.createResponse();

			await getOutcomeById(req, res);

			expect(res.statusCode).toBe(403);
			expect(res._getJSONData().code).toBe('FEATURE_DISABLED');
		});

		it('returns 400 when outcomeId is missing', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/', params: {} });
			const res = httpMocks.createResponse();

			await getOutcomeById(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Missing outcomeId parameter',
				code: 'INVALID_REQUEST',
			}));
		});

		it('returns 404 when service returns null', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomeById.mockResolvedValue(null);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/missing', params: { outcomeId: 'missing' } });
			const res = httpMocks.createResponse();

			await getOutcomeById(req, res);

			expect(res.statusCode).toBe(404);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Outcome not found',
				code: 'NOT_FOUND',
			}));
			expect(signalOutcomeService.getOutcomeById).toHaveBeenCalledWith('missing');
		});

		it('returns 503 when storage is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomeById.mockRejectedValue(error);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/outcome-1', params: { outcomeId: 'outcome-1' } });
			const res = httpMocks.createResponse();

			await getOutcomeById(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData().code).toBe('STORAGE_UNAVAILABLE');
		});

		it('returns the outcome on success', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomeById.mockResolvedValue({
				id: 'outcome-1',
				receivedAt: '2026-08-23T12:00:00.000Z',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				side: 'BUY',
				price: 65000,
				outcomes: { '1h': { status: 'evaluated' } },
			});

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/outcome-1', params: { outcomeId: 'outcome-1' } });
			const res = httpMocks.createResponse();

			await getOutcomeById(req, res);

			expect(res.statusCode).toBe(200);
			expect(res._getJSONData()).toEqual({
				success: true,
				outcome: {
					id: 'outcome-1',
					receivedAt: '2026-08-23T12:00:00.000Z',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 65000,
					outcomes: { '1h': { status: 'evaluated' } },
				},
			});
		});
	});

	describe('exportOutcomes', () => {
		it('returns 400 for an incomplete export scan', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Outcome export exceeded the scan limit. Narrow the time range or add a filter.');
			error.code = 'INVALID_REQUEST';
			signalOutcomeService.exportOutcomes.mockRejectedValue(error);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: error.message,
				code: 'INVALID_REQUEST',
			}));
		});

		it('returns 403 when feature is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(403);
			expect(res._getJSONData().code).toBe('FEATURE_DISABLED');
		});

		it('returns 400 when format is invalid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { format: 'xml', from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid export format. Use jsonl or csv.',
				code: 'INVALID_REQUEST',
			}));
		});

		it('returns 400 when limit is invalid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { limit: '0', from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Invalid limit. Use an integer between 1 and 1000.',
				code: 'INVALID_REQUEST',
			}));
		});

		it('returns 400 when from/to bounds are missing', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { format: 'jsonl' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData()).toEqual(expect.objectContaining({
				error: 'Export requests require bounded from and to ISO-8601 timestamps.',
				code: 'INVALID_REQUEST',
			}));
		});

		it('returns 400 when window exceeds 31 days', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
		});

		it('returns 200 with jsonl when format is jsonl', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.exportOutcomes.mockResolvedValue({
				window: { from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z', limit: 100, maxDays: 31 },
				outcomes: [
					{ id: 'outcome-1', receivedAt: '2026-08-23T12:00:00.000Z', symbol: 'BTCUSDT', side: 'BUY' },
				],
			});
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { format: 'jsonl', from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(200);
			expect(res.getHeader('Content-Disposition')).toContain('outcomes-2026-08-23-2026-08-24.jsonl');
			expect(res.getHeader('Content-Type')).toContain('application/x-ndjson');
			expect(res._getData().trim().split('\n')).toEqual([
				JSON.stringify({ id: 'outcome-1', receivedAt: '2026-08-23T12:00:00.000Z', symbol: 'BTCUSDT', side: 'BUY' }),
			]);
		});

		it('returns 200 with csv when format is csv', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.exportOutcomes.mockResolvedValue({
				window: { from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z', limit: 100, maxDays: 31 },
				outcomes: [
					{ id: 'outcome-1', receivedAt: '2026-08-23T12:00:00.000Z', symbol: 'BTCUSDT', side: 'BUY' },
				],
			});
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { format: 'csv', from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(200);
			expect(res.getHeader('Content-Disposition')).toContain('outcomes-2026-08-23-2026-08-24.csv');
			expect(res.getHeader('Content-Type')).toContain('text/csv');
			expect(res._getData()).toContain('id,receivedAt,source,symbol,exchange,side,price,setupType,score,outcomes');
			expect(res._getData()).toContain('outcome-1,2026-08-23T12:00:00.000Z,,BTCUSDT,,BUY,');
		});

		it('passes the request deadline signal to the export service', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.exportOutcomes.mockResolvedValue({
				window: { from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z', limit: 100, maxDays: 31 },
				outcomes: [],
			});
			const requestDeadlineSignal = new AbortController().signal;
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			req.requestDeadlineSignal = requestDeadlineSignal;
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(signalOutcomeService.exportOutcomes).toHaveBeenCalledWith(expect.objectContaining({
				signal: requestDeadlineSignal,
			}));
		});

		it('returns 503 when storage is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Firestore is unavailable');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.exportOutcomes.mockRejectedValue(error);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/export',
				query: { from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' },
			});
			const res = httpMocks.createResponse();

			await exportOutcomes(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData().code).toBe('STORAGE_UNAVAILABLE');
		});
	});

	describe('parseTrendWindow', () => {
		it('defaults to 1D when undefined', () => {
			expect(parseTrendWindow(undefined)).toBe('1D');
			expect(parseTrendWindow('')).toBe('1D');
		});

		it('accepts valid windows', () => {
			expect(parseTrendWindow('1h')).toBe('1h');
			expect(parseTrendWindow('4h')).toBe('4h');
			expect(parseTrendWindow('1D')).toBe('1D');
			expect(parseTrendWindow('1W')).toBe('1W');
		});

		it('returns null for unsupported windows', () => {
			expect(parseTrendWindow('5m')).toBeNull();
			expect(parseTrendWindow('15m')).toBeNull();
			expect(parseTrendWindow('bogus')).toBeNull();
		});
	});

	describe('getOutcomesTrend', () => {
		it('returns 403 when outcome tracking is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/trend',
				query: { window: '1D' },
			});
			const res = httpMocks.createResponse();

			await getOutcomesTrend(req, res);

			expect(res.statusCode).toBe(403);
			expect(res._getJSONData().code).toBe('FEATURE_DISABLED');
		});

		it('returns 400 when window is invalid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/trend',
				query: { window: 'invalid' },
			});
			const res = httpMocks.createResponse();

			await getOutcomesTrend(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
			expect(res._getJSONData().error).toContain('Invalid window filter');
		});

		it('returns 400 when from date is invalid', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/trend',
				query: { window: '1D', from: 'not-a-date' },
			});
			const res = httpMocks.createResponse();

			await getOutcomesTrend(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
		});

		it('returns 400 when from > to', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/trend',
				query: {
					window: '1D',
					from: '2026-08-30T00:00:00.000Z',
					to: '2026-08-01T00:00:00.000Z',
				},
			});
			const res = httpMocks.createResponse();

			await getOutcomesTrend(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
			expect(res._getJSONData().error).toContain('from must be before or equal to to');
		});

		it('returns 200 with trend data on success', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomesTrend.mockResolvedValue({
				success: true,
				window: '1D',
				bucket: 'all',
				from: '2026-08-01',
				to: '2026-08-20',
				totalDays: 1,
				trend: [
					{
						date: '2026-08-19',
						window: '1D',
						bucket: 'all',
						sampleSize: 10,
						wins: 7,
						losses: 3,
						hitRatePercent: 70.0,
						avgMfe: 2.5,
						avgMae: -0.8,
						finalized: true,
					},
				],
			});
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/trend',
				query: { window: '1D', bucket: 'all' },
			});
			const res = httpMocks.createResponse();

			await getOutcomesTrend(req, res);

			expect(res.statusCode).toBe(200);
			const data = res._getJSONData();
			expect(data.success).toBe(true);
			expect(data.trend).toHaveLength(1);
			expect(data.trend[0].hitRatePercent).toBe(70.0);
			expect(signalOutcomeService.getOutcomesTrend).toHaveBeenCalledWith(
				expect.objectContaining({ window: '1D', bucket: 'all' }),
			);
		});

		it('returns 503 when storage is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Signal outcome tracking is enabled but Firestore is unavailable.');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomesTrend.mockRejectedValue(error);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/trend',
				query: { window: '1D' },
			});
			const res = httpMocks.createResponse();

			await getOutcomesTrend(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData().code).toBe('STORAGE_UNAVAILABLE');
		});
	});

	describe('getOutcomesLeaderboard', () => {
		it('returns 403 when feature is disabled or Remote Config disables leaderboard', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const req1 = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/leaderboard' });
			const res1 = httpMocks.createResponse();
			await getOutcomesLeaderboard(req1, res1);
			expect(res1.statusCode).toBe(403);
			expect(res1._getJSONData().code).toBe('FEATURE_DISABLED');
			expect(res1._getJSONData().error).toContain('ENABLE_SIGNAL_OUTCOME_TRACKING=true');

			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValueOnce(false);
			const req2 = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/leaderboard' });
			const res2 = httpMocks.createResponse();
			await getOutcomesLeaderboard(req2, res2);
			expect(res2.statusCode).toBe(403);
			expect(res2._getJSONData().code).toBe('FEATURE_DISABLED');
			expect(res2._getJSONData().error).toContain('ENABLE_OUTCOMES_LEADERBOARD=false');
		});

		it('returns 400 INVALID_REQUEST on invalid sort, minTrades > 1000, limit > 100, or > 31 day range', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValue(true);

			const badQueries = [
				{ sort: 'sharpe' },
				{ minTrades: '1001' },
				{ limit: '101' },
				{ groupBy: 'bogus' },
				{ window: '5m' },
				{ from: '2026-07-01T00:00:00.000Z', to: '2026-08-15T00:00:00.000Z' },
			];

			for (const query of badQueries) {
				const req = httpMocks.createRequest({
					method: 'GET',
					url: '/api/outcomes/leaderboard',
					query,
				});
				const res = httpMocks.createResponse();
				await getOutcomesLeaderboard(req, res);
				expect(res.statusCode).toBe(400);
				expect(res._getJSONData().code).toBe('INVALID_REQUEST');
			}
		});

		it('returns 200 with ranked leaderboard and passes normalized params', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomesLeaderboard.mockResolvedValue({
				success: true,
				groupBy: ['setupType', 'side'],
				window: '1D',
				ranked: [{ rank: 1, key: 'pullback:BUY', trades: 42 }],
				excludedBelowThreshold: 1,
				unreliableCohorts: [{ key: 'scalp:SELL', trades: 4, reason: 'below minTrades=10' }],
				warnings: [],
			});

			const controller = new AbortController();
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/leaderboard',
				requestId: 'req-lb-ctrl',
				requestDeadlineSignal: controller.signal,
				query: {
					groupBy: ['setupType', 'side'],
					window: '1d',
					minTrades: '10',
					sort: 'hitRate',
					order: 'asc',
					limit: '15',
				},
			});
			const res = httpMocks.createResponse();

			await getOutcomesLeaderboard(req, res);

			expect(res.statusCode).toBe(200);
			const data = res._getJSONData();
			expect(data.success).toBe(true);
			expect(data.requestId).toBe('req-lb-ctrl');
			expect(data.ranked).toHaveLength(1);
			expect(signalOutcomeService.getOutcomesLeaderboard).toHaveBeenCalledWith(expect.objectContaining({
				groupBy: ['setupType', 'side'],
				window: '1D',
				minTrades: 10,
				sort: 'hitRate',
				order: 'asc',
				limit: 15,
				requestId: 'req-lb-ctrl',
				signal: controller.signal,
				nowMs: expect.any(Number),
			}));
		});

		it('returns 503 STORAGE_UNAVAILABLE when Firestore is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.isLeaderboardEnabled.mockReturnValue(true);
			const error = new Error('Firestore down');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomesLeaderboard.mockRejectedValue(error);

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/leaderboard' });
			const res = httpMocks.createResponse();
			await getOutcomesLeaderboard(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData().code).toBe('STORAGE_UNAVAILABLE');
		});
	});

	describe('getOutcomesCooccurrence', () => {
		it('returns 403 when signal outcome tracking is disabled', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(false);
			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/cooccurrence' });
			const res = httpMocks.createResponse();
			await getOutcomesCooccurrence(req, res);

			expect(res.statusCode).toBe(403);
			expect(res._getJSONData().code).toBe('FEATURE_DISABLED');
			expect(signalOutcomeService.getOutcomesCooccurrence).not.toHaveBeenCalled();
		});

		it('returns 400 INVALID_REQUEST on invalid parameters without calling service', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/cooccurrence',
				query: { minSamples: '0', bucketMinutes: '61' },
			});
			const res = httpMocks.createResponse();
			await getOutcomesCooccurrence(req, res);

			expect(res.statusCode).toBe(400);
			expect(res._getJSONData().code).toBe('INVALID_REQUEST');
			expect(signalOutcomeService.getOutcomesCooccurrence).not.toHaveBeenCalled();
		});

		it('returns 200 and forwards normalized parameters, requestId, and deadline signal', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			signalOutcomeService.getOutcomesCooccurrence.mockResolvedValue({
				success: true,
				window: '1D',
				bucketMinutes: 15,
				minSamplesApplied: 20,
				overallHitRate: 0.5,
				cooccurrence: [{ pair: 'market-scanner + webhook-alert', lift: 1.5 }],
				excludedBelowThreshold: 0,
				warnings: [],
			});

			const controller = new AbortController();
			const req = httpMocks.createRequest({
				method: 'GET',
				url: '/api/outcomes/cooccurrence',
				requestId: 'req-cooc-ctrl',
				requestDeadlineSignal: controller.signal,
				query: {
					window: '1d',
					bucketMinutes: '15',
					minSamples: '20',
					limit: '10',
					offset: '0',
					source: 'webhook-alert',
					enriched: 'true',
					symbol: 'BINANCE:BTCUSDT',
				},
			});
			const res = httpMocks.createResponse();
			await getOutcomesCooccurrence(req, res);

			expect(res.statusCode).toBe(200);
			const data = res._getJSONData();
			expect(data.success).toBe(true);
			expect(data.requestId).toBe('req-cooc-ctrl');
			expect(signalOutcomeService.getOutcomesCooccurrence).toHaveBeenCalledWith(expect.objectContaining({
				window: '1D',
				bucketMinutes: 15,
				minSamples: 20,
				limit: 10,
				offset: 0,
				source: 'webhook-alert',
				enriched: true,
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				requestId: 'req-cooc-ctrl',
				signal: controller.signal,
				nowMs: expect.any(Number),
			}));
		});

		it('returns 503 STORAGE_UNAVAILABLE when Firestore is unavailable', async () => {
			signalOutcomeService.isEnabled.mockReturnValue(true);
			const error = new Error('Firestore down');
			error.code = 'STORAGE_UNAVAILABLE';
			signalOutcomeService.getOutcomesCooccurrence.mockRejectedValue(error);

			const req = httpMocks.createRequest({ method: 'GET', url: '/api/outcomes/cooccurrence' });
			const res = httpMocks.createResponse();
			await getOutcomesCooccurrence(req, res);

			expect(res.statusCode).toBe(503);
			expect(res._getJSONData().code).toBe('STORAGE_UNAVAILABLE');
		});
	});

});
