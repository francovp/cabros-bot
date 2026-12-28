'use strict';

const admin = require('firebase-admin');
const SignalOutcomeService = require('../../src/services/storage/SignalOutcomeService');
const AlertStorageService = require('../../src/services/storage/AlertStorageService');
const EquityMarketDataService = require('../../src/services/storage/EquityMarketDataService');
const { firestoreWriteMetricsService } = require('../../src/services/storage/FirestoreWriteMetricsService');

// Shorthand references to mock internals
const {
	__mockAdd: mockAdd,
	__mockCollection: mockCollection,
	__mockGet: mockGet,
	__mockLimit: mockLimit,
	__mockDocGet: mockDocGet,
	__mockDocSet: mockDocSet,
	__mockDocUpdate: mockDocUpdate,
} = admin;

// Mock the binance client
const mockGetKlines = jest.fn();
const mockGetAvgPrice = jest.fn();
jest.mock('binance', () => {
	return {
		MainClient: jest.fn().mockImplementation(() => {
			return {
				getKlines: mockGetKlines,
				getAvgPrice: mockGetAvgPrice,
			};
		}),
	};
});

// Mock geminiPriceService
const mockFetchGeminiPrice = jest.fn();
const mockIsGeminiGroundingEnabled = jest.fn(() => true);
jest.mock('../../src/services/grounding/geminiPriceService', () => ({
	fetchGeminiPrice: (...args) => mockFetchGeminiPrice(...args),
	extractPriceJson: jest.fn(),
	isGeminiQuotaError: jest.fn(() => false),
	isGeminiGroundingEnabled: () => mockIsGeminiGroundingEnabled(),
}));

// Mock TradingView MCP service for outcome entry-price fallback
const mockCallCoinAnalysis = jest.fn();
const mockIsBreakerOpen = jest.fn(() => false);
jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({
	callCoinAnalysis: (...args) => mockCallCoinAnalysis(...args),
	isBreakerOpen: () => mockIsBreakerOpen(),
	isEnabled: jest.fn(() => true),
	getStatus: jest.fn(() => ({ ready: true })),
}));

describe('SignalOutcomeService', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		firestoreWriteMetricsService.resetForTesting();
		mockFetchGeminiPrice.mockResolvedValue(null);
		mockCallCoinAnalysis.mockResolvedValue(null);
		mockIsBreakerOpen.mockReturnValue(false);
		admin.__resetApps();
		admin.__resetCollectionState();
		AlertStorageService._resetForTesting();
		EquityMarketDataService._resetPacerForTesting();
		delete process.env.ENABLE_SHADOW_MODE_OUTCOME_TRACKING;
		delete process.env.SIGNAL_OUTCOME_WORKER_ROLE;
		delete process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES;
		delete process.env.SIGNAL_OUTCOME_WINDOWS;
		delete process.env.SIGNAL_OUTCOME_WINDOW_LABELS;
		delete process.env.ENABLE_SIGNAL_OUTCOME_TRACKING;
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		process.env.WORKER_STARTUP_JITTER_MS = '0';
		delete process.env.ENABLE_EQUITY_MARKET_DATA;
		delete process.env.EQUITY_MARKET_DATA_PROVIDER;
		delete process.env.TWELVE_DATA_API_KEY;
		delete process.env.TWELVE_DATA_BASE_URL;
		delete process.env.EQUITY_MARKET_DATA_TIMEOUT_MS;
		process.env.EQUITY_MARKET_DATA_RPM = '0';
		delete process.env.TWELVE_DATA_RPM;
		delete process.env.ENABLE_MCP_OUTCOME_PRICES;
	});

	afterEach(() => {
		EquityMarketDataService._resetPacerForTesting();
		delete process.env.ENABLE_SHADOW_MODE_OUTCOME_TRACKING;
		delete process.env.SIGNAL_OUTCOME_WORKER_ROLE;
		delete process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES;
		delete process.env.SIGNAL_OUTCOME_WINDOWS;
		delete process.env.SIGNAL_OUTCOME_WINDOW_LABELS;
		delete process.env.ENABLE_SIGNAL_OUTCOME_TRACKING;
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		delete process.env.ENABLE_EQUITY_MARKET_DATA;
		delete process.env.EQUITY_MARKET_DATA_PROVIDER;
		delete process.env.TWELVE_DATA_API_KEY;
		delete process.env.TWELVE_DATA_BASE_URL;
		delete process.env.EQUITY_MARKET_DATA_TIMEOUT_MS;
		process.env.EQUITY_MARKET_DATA_RPM = '0';
		delete process.env.TWELVE_DATA_RPM;
		delete process.env.ENABLE_MCP_OUTCOME_PRICES;
	});

	describe('isEnabled()', () => {
		it('returns false when ENABLE_SIGNAL_OUTCOME_TRACKING is not set', () => {
			expect(SignalOutcomeService.isEnabled()).toBe(false);
		});

		it('returns false when ENABLE_SIGNAL_OUTCOME_TRACKING is "false"', () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'false';
			expect(SignalOutcomeService.isEnabled()).toBe(false);
		});

		it('returns false when only retired ENABLE_SHADOW_MODE_OUTCOME_TRACKING is "true"', () => {
			process.env.ENABLE_SHADOW_MODE_OUTCOME_TRACKING = 'true';
			expect(SignalOutcomeService.isEnabled()).toBe(false);
		});

		it('returns true when ENABLE_SIGNAL_OUTCOME_TRACKING is "true"', () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			expect(SignalOutcomeService.isEnabled()).toBe(true);
		});
	});

	describe('entry price source configuration', () => {
		it('keeps the existing crypto and equity fallback chains by default', () => {
			expect(SignalOutcomeService.getEntryPriceSourceChains()).toEqual({
				configured: false,
				crypto: ['mcp', 'binance', 'gemini'],
				equity: ['twelve-data'],
			});
		});

		it('preserves the configured provider order for both asset classes', () => {
			process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'mcp, twelve-data, binance, gemini';

			expect(SignalOutcomeService.getEntryPriceSourceChains()).toEqual({
				configured: true,
				crypto: ['mcp', 'twelve-data', 'binance', 'gemini'],
				equity: ['mcp', 'twelve-data', 'binance', 'gemini'],
			});
		});

		it('honors the configured provider before an incoming MCP price', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'binance';
			mockGetAvgPrice.mockResolvedValue({ price: '68100.50' });

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-configured-source-order',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: 64863.03,
				side: 'BUY',
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(mockGetAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
			expect(saved.price).toBe(68100.50);
			expect(saved.entryPriceSource).toBe('binance');
		});

		it('tries providers before an incoming price when they precede its source', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'binance,mcp';
			mockGetAvgPrice.mockResolvedValue({ price: '68100.50' });

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-configured-source-prefix',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: 64863.03,
				side: 'BUY',
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(mockGetAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
			expect(saved.price).toBe(68100.50);
			expect(saved.entryPriceSource).toBe('binance');
		});

		it('keeps the incoming price when earlier providers do not resolve', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'binance,mcp';
			mockGetAvgPrice.mockRejectedValue(new Error('Binance unavailable'));

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-configured-source-fallback',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: 64863.03,
				side: 'BUY',
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(mockGetAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
			expect(saved.price).toBe(64863.03);
			expect(saved.entryPriceSource).toBe('tradingview-mcp');
		});

		it('rejects unknown providers', () => {
			expect(() => SignalOutcomeService.parseEntryPriceSources('mcp,unknown')).toThrow(/unknown/i);
		});
	});

	describe('configured outcome windows', () => {
		it('uses the current default windows and labels', () => {
			expect(SignalOutcomeService.getConfiguredOutcomeWindows()).toEqual(['1h', '4h', '1D', '1W']);
			expect(SignalOutcomeService.getOutcomeWindowLabels()).toEqual({
				'1h': '1h',
				'4h': '4h',
				'1D': '1D',
				'1W': '1W',
			});
		});

		it('parses custom supported windows and optional JSON labels', () => {
			process.env.SIGNAL_OUTCOME_WINDOWS = '5m, 1h, 1M';
			process.env.SIGNAL_OUTCOME_WINDOW_LABELS = '{"5m":"5 minutos","1h":"1 hora","1M":"1 mes"}';

			expect(SignalOutcomeService.getConfiguredOutcomeWindows()).toEqual(['5m', '1h', '1M']);
			expect(SignalOutcomeService.getOutcomeWindowLabels()).toEqual({
				'5m': '5 minutos',
				'1h': '1 hora',
				'1M': '1 mes',
			});
		});

		it.each(['', '5m,5m', '1h,2h', '1h,1.5h', '1h,-5m', '1h,1e3m'])('falls back for invalid window configuration %s', (value) => {
			process.env.SIGNAL_OUTCOME_WINDOWS = value;
			expect(SignalOutcomeService.getConfiguredOutcomeWindows()).toEqual(['1h', '4h', '1D', '1W']);
		});

		it('warns once for a repeated invalid window value', () => {
			const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
			process.env.SIGNAL_OUTCOME_WINDOWS = '2h';

			SignalOutcomeService.getConfiguredOutcomeWindows();
			SignalOutcomeService.getConfiguredOutcomeWindows();

			expect(warn).toHaveBeenCalledTimes(1);
			warn.mockRestore();
		});
	});

	describe('normalizeSide()', () => {
		it('normalizes various inputs to BUY or SELL', () => {
			expect(SignalOutcomeService.normalizeSide('buy')).toBe('BUY');
			expect(SignalOutcomeService.normalizeSide('compra')).toBe('BUY');
			expect(SignalOutcomeService.normalizeSide('bullish')).toBe('BUY');
			expect(SignalOutcomeService.normalizeSide('sell')).toBe('SELL');
			expect(SignalOutcomeService.normalizeSide('venta')).toBe('SELL');
			expect(SignalOutcomeService.normalizeSide('bearish')).toBe('SELL');
			expect(SignalOutcomeService.normalizeSide(null)).toBe('BUY');
		});
	});

	describe('normalizeSymbolAndExchange()', () => {
		it('splits exchange and symbol when colon present', () => {
			const res = SignalOutcomeService.normalizeSymbolAndExchange('BINANCE:BTCUSDT');
			expect(res.exchange).toBe('BINANCE');
			expect(res.symbol).toBe('BTCUSDT');
		});

		it('defaults exchange when colon is missing', () => {
			const res = SignalOutcomeService.normalizeSymbolAndExchange('BTCUSDT');
			expect(res.exchange).toBe('BINANCE');
			expect(res.symbol).toBe('BTCUSDT');
		});

		it('respects default exchange argument', () => {
			const res = SignalOutcomeService.normalizeSymbolAndExchange('BTCUSDT', 'COINBASE');
			expect(res.exchange).toBe('COINBASE');
			expect(res.symbol).toBe('BTCUSDT');
		});

		it('strips parenthetical timeframe suffixes from symbol', () => {
			expect(SignalOutcomeService.normalizeSymbolAndExchange('FX_IDC:USDCLP(D)')).toEqual({
				exchange: 'FX_IDC',
				symbol: 'USDCLP',
			});
			expect(SignalOutcomeService.normalizeSymbolAndExchange('SPCFD:SPX(D)')).toEqual({
				exchange: 'SPCFD',
				symbol: 'SPX',
			});
			expect(SignalOutcomeService.normalizeSymbolAndExchange('NASDAQ_DLY:NDX(D)')).toEqual({
				exchange: 'NASDAQ_DLY',
				symbol: 'NDX',
			});
			expect(SignalOutcomeService.normalizeSymbolAndExchange('BTCUSDT(1h)')).toEqual({
				exchange: 'BINANCE',
				symbol: 'BTCUSDT',
			});
		});
	});

	describe('getSessionContext()', () => {
		it('flags a post-close daily equity signal and points to the next session open', () => {
			expect(SignalOutcomeService.getSessionContext({
				exchange: 'NYSE',
				assetClass: 'stock',
				timeframe: '1D',
				receivedAt: new Date('2026-08-25T20:01:00.000Z'),
			})).toEqual(expect.objectContaining({
				sessionContext: 'after_hours',
				measurementCohort: 'raw_received_at_after_hours',
				anchorMode: 'raw_received_at',
				calendarId: 'nyse',
				calendarTimeZone: 'America/New_York',
				decisionBarClosedAt: '2026-08-25T20:00:00.000Z',
				tradableAt: '2026-08-26T13:30:00.000Z',
			}));
		});

		it('preserves DST-aware session times and skips US holidays', () => {
			expect(SignalOutcomeService.getSessionContext({
				exchange: 'NASDAQ_DLY',
				assetClass: 'stock',
				timeframe: '1D',
				receivedAt: new Date('2026-11-26T20:01:00.000Z'),
			})).toEqual(expect.objectContaining({
				sessionContext: 'market_holiday',
				decisionBarClosedAt: null,
				tradableAt: '2026-11-27T14:30:00.000Z',
			}));

			expect(SignalOutcomeService.getSessionContext({
				exchange: 'NYSE',
				assetClass: 'stock',
				timeframe: '1D',
				receivedAt: new Date('2026-11-27T18:01:00.000Z'),
			})).toEqual(expect.objectContaining({
				sessionContext: 'after_hours',
				decisionBarClosedAt: '2026-11-27T18:00:00.000Z',
				tradableAt: '2026-11-30T14:30:00.000Z',
			}));
		});

		it('uses the correct DST offset after a Friday close', () => {
			expect(SignalOutcomeService.getSessionContext({
				exchange: 'BATS',
				assetClass: 'stock',
				timeframe: '1D',
				receivedAt: new Date('2026-11-02T21:01:00.000Z'),
			})).toEqual(expect.objectContaining({
				decisionBarClosedAt: '2026-11-02T21:00:00.000Z',
				tradableAt: '2026-11-03T14:30:00.000Z',
			}));
		});

		it('does not add equity session assumptions to crypto signals', () => {
			const receivedAt = new Date('2026-08-25T20:01:00.000Z');
			expect(SignalOutcomeService.getSessionContext({
				exchange: 'BINANCE',
				assetClass: 'crypto',
				timeframe: '1D',
				receivedAt,
			})).toEqual(expect.objectContaining({
				sessionContext: 'crypto_24_7',
				measurementCohort: 'raw_received_at',
				tradableAt: receivedAt.toISOString(),
			}));
		});

		it('labels pre-open observations as pre_open', () => {
			// Wednesday 2026-08-26 09:00 EDT = 13:00 UTC
			const preOpen = new Date('2026-08-26T13:00:00.000Z');
			const context = SignalOutcomeService.getSessionContext({
				exchange: 'NYSE',
				assetClass: 'stock',
				receivedAt: preOpen,
			});
			expect(context.sessionContext).toBe('pre_open');
			expect(context.measurementCohort).toBe('raw_pre_open');
			expect(context.tradableAt).toBe('2026-08-26T13:30:00.000Z');
		});

		it('normalizes ARCA and ARCA_DLY aliases to regular equity exchange', () => {
			// 10:30 EDT = 14:30 UTC
			const regularTime = new Date('2026-08-26T14:30:00.000Z');
			const arcaContext = SignalOutcomeService.getSessionContext({
				exchange: 'ARCA',
				assetClass: 'stock',
				receivedAt: regularTime,
			});
			expect(arcaContext.sessionContext).toBe('regular');
			expect(arcaContext.calendarId).toBe('nyse');

			const arcaDlyContext = SignalOutcomeService.getSessionContext({
				exchange: 'ARCA_DLY',
				assetClass: 'stock',
				receivedAt: regularTime,
			});
			expect(arcaDlyContext.sessionContext).toBe('regular');
			expect(arcaDlyContext.calendarId).toBe('nyse');
		});

		it('keeps July 2, 2026 as a regular full session (no early close before observed July 3 closure)', () => {
			// In 2026, July 4 is Saturday and Friday July 3 is the observed full-day closure.
			// Per NYSE/NASDAQ official calendar, Thursday July 2 is a normal full session until 16:00 EDT (20:00 UTC).
			const midAfternoon = new Date('2026-07-02T18:00:00.000Z');
			const context = SignalOutcomeService.getSessionContext({
				exchange: 'NYSE',
				assetClass: 'stock',
				receivedAt: midAfternoon,
			});
			expect(context.sessionContext).toBe('regular');
			expect(context.calendarVerified).toBe(true);
			expect(context.tradableAt).toBe('2026-07-02T18:00:00.000Z');

			const afterClose = new Date('2026-07-02T20:00:00.000Z');
			const afterCloseContext = SignalOutcomeService.getSessionContext({
				exchange: 'NYSE',
				assetClass: 'stock',
				receivedAt: afterClose,
			});
			expect(afterCloseContext.sessionContext).toBe('after_hours');
			expect(afterCloseContext.decisionBarClosedAt).toBe('2026-07-02T20:00:00.000Z');
			// Friday July 3 is observed holiday for July 4, so next open is Monday July 6 09:30 EDT = 13:30 UTC
			expect(afterCloseContext.tradableAt).toBe('2026-07-06T13:30:00.000Z');
		});

		it('does not observe Saturday Jan 1, 2028 New Years Day on Friday December 31, 2027', () => {
			// Per NYSE Rule 7.2, when New Year's Day falls on a Saturday (2028-01-01),
			// Friday December 31, 2027 is a regular full trading session until 16:00 EST (21:00 UTC).
			const dec31Regular = new Date('2027-12-31T15:00:00.000Z');
			const context = SignalOutcomeService.getSessionContext({
				exchange: 'NYSE',
				assetClass: 'stock',
				receivedAt: dec31Regular,
			});
			expect(context.sessionContext).toBe('regular');
			expect(context.calendarVerified).toBe(true);
			expect(context.tradableAt).toBe('2027-12-31T15:00:00.000Z');

			const afterClose = new Date('2027-12-31T21:00:00.000Z');
			const afterCloseContext = SignalOutcomeService.getSessionContext({
				exchange: 'NYSE',
				assetClass: 'stock',
				receivedAt: afterClose,
			});
			expect(afterCloseContext.sessionContext).toBe('after_hours');
			expect(afterCloseContext.decisionBarClosedAt).toBe('2027-12-31T21:00:00.000Z');
			expect(afterCloseContext.tradableAt).toBe('2028-01-03T14:30:00.000Z');
		});
	});

	describe('recordSignal()', () => {
		it.each([
			{ price: null, chain: 'binance,gemini', expected: null },
			{ price: 50000, chain: 'binance,mcp', expected: 50000 },
			{ price: 50000, chain: 'binance', expected: null },
		])('never backdates live quotes during recovery: %j', async ({ price, chain, expected }) => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = chain;
			mockGetAvgPrice.mockResolvedValue({ price: '90000' });
			mockFetchGeminiPrice.mockResolvedValue({ price: 90000 });
			mockGetKlines.mockResolvedValue([]);
			const id = await SignalOutcomeService.recordSignal({
				symbol: 'BINANCE:BTCUSDT', price, priceSource: 'tradingview-mcp',
				receivedAt: '2026-10-02T12:00:05.500Z',
			});
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id);
			expect(saved.price).toBe(expected);
			if (expected === null) {
				expect(saved.eligibilityState).toBe('pending_entry_price');
				await SignalOutcomeService.evaluatePendingOutcomes();
				const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id);
				expect(updated.price).toBeNull();
				expect(mockGetKlines).toHaveBeenCalledWith(expect.objectContaining({ startTime: 1790942405500 }));
			}
			expect(mockGetAvgPrice).not.toHaveBeenCalled();
			expect(mockFetchGeminiPrice).not.toHaveBeenCalled();
		});

		it('anchors recovered outcome windows to the original delivery timestamp', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const id = await SignalOutcomeService.recordSignal({
				symbol: 'BINANCE:BTCUSDT', price: 50000,
				receivedAt: '2026-10-02T12:00:05.500Z',
			});
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id);
			expect(saved.receivedAt.toDate().toISOString()).toBe('2026-10-02T12:00:05.500Z');
			expect(saved.observedAt.toDate().toISOString()).toBe('2026-10-02T12:00:05.500Z');
			expect(saved.outcomes['1h'].targetTime).toBe('2026-10-02T13:00:05.500Z');
			expect(saved.outcomes['1D'].targetTime).toBe('2026-10-03T12:00:05.500Z');
		});

		it.each([undefined, null, 'invalid'])('falls back to current time for an unavailable delivery timestamp: %s', async (receivedAt) => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			jest.useFakeTimers().setSystemTime(new Date('2026-10-03T12:00:00.000Z'));
			try {
				const id = await SignalOutcomeService.recordSignal({ symbol: 'BINANCE:BTCUSDT', price: 50000, receivedAt });
				const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id);
				expect(saved.receivedAt.toDate().toISOString()).toBe('2026-10-03T12:00:00.000Z');
				expect(saved.outcomes['1h'].targetTime).toBe('2026-10-03T13:00:00.000Z');
			} finally {
				jest.useRealTimers();
			}
		});

		it('creates one durable outcome for concurrent and later replays without overwriting evaluation', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const documents = new Map();
			const firestore = {
				collection: () => ({
					doc: (id) => ({ id, create: async (document) => {
						if (documents.has(id)) throw Object.assign(new Error('Already exists'), { code: 6 });
						documents.set(id, document);
					} }),
				}),
			};
			const storage = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue(firestore);
			try {
				const signal = { symbol: 'BINANCE:BTCUSDT', price: 50000, idempotencyKey: 'job-1:expanded:0' };
				const [first, replay] = await Promise.all([SignalOutcomeService.recordSignal(signal), SignalOutcomeService.recordSignal(signal)]);
				expect(first).toMatch(/^[a-f0-9]{64}$/);
				expect(replay).toBe(first);
				expect(documents.size).toBe(1);
				documents.get(first).outcomeEvaluated = true;
				expect(await SignalOutcomeService.recordSignal(signal)).toBe(first);
				expect(documents.get(first).outcomeEvaluated).toBe(true);
				expect(await SignalOutcomeService.recordSignal({ ...signal, idempotencyKey: 'job-1:expanded:1' })).not.toBe(first);
				expect(documents.size).toBe(2);
				expect(firestoreWriteMetricsService.getPersistentWriteHealthSnapshot().byDomain.signalOutcomes)
					.toMatchObject({ success: 4, failure: 0 });
			} finally {
				storage.mockRestore();
			}
		});

		it('records a failed Firestore write while preserving the fail-open null result', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const storage = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue({
				collection: () => ({
					doc: () => ({
						create: jest.fn().mockRejectedValue(Object.assign(new Error('write rejected'), { code: 14 })),
					}),
				}),
			});
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				await expect(SignalOutcomeService.recordSignal({
					symbol: 'BINANCE:BTCUSDT', price: 50000, idempotencyKey: 'failed-outcome-write',
				})).resolves.toBeNull();
				expect(firestoreWriteMetricsService.getPersistentWriteHealthSnapshot().byDomain.signalOutcomes)
					.toMatchObject({ success: 0, failure: 1, lastFailureCategory: 'firestore_unavailable' });
			} finally {
				warnSpy.mockRestore();
				storage.mockRestore();
			}
		});

		it('returns null when feature is disabled', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'false';
			const res = await SignalOutcomeService.recordSignal({ symbol: 'BTCUSDT', price: 50000 });
			expect(res).toBeNull();
		});

		it('records a signal when ENABLE_SIGNAL_OUTCOME_TRACKING is enabled', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'test-req-signal-tracking',
				source: 'market-scanner',
				symbol: 'BINANCE:BTCUSDT',
				price: 50000,
			});

			expect(resId).not.toBeNull();
		});

		it('saves a normalised document when only ENABLE_SIGNAL_OUTCOME_TRACKING is enabled', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			// Intentionally NOT setting ENABLE_FIRESTORE_ALERT_STORAGE or ENABLE_FIRESTORE_JOB_STORAGE
			// to verify the fix for issue #155.

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'test-req-signal-only',
				source: 'market-scanner',
				symbol: 'BINANCE:BTCUSDT',
				price: 50000,
				side: 'BUY',
				score: 0.85,
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.requestId).toBe('test-req-signal-only');
			expect(saved.source).toBe('market-scanner');
			expect(saved.price).toBe(50000);
			expect(saved.side).toBe('BUY');
		});

		it('persists a sanitized trader plan without replacing the bot setup', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const resId = await SignalOutcomeService.recordSignal({
				symbol: 'BINANCE:BTCUSDT', price: 50000, side: 'BUY', stop: 48000, target: 55000,
				traderIntent: { side: 'SELL', entry: 51000, target: 49000, invalidation: 52000, horizon: '1h', notes: '  manual plan  ' },
			});
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toMatchObject({ price: 50000, side: 'BUY', stop: 48000, target: 55000 });
			expect(saved.traderIntent).toEqual({ side: 'SELL', entry: 51000, target: 49000, invalidation: 52000, horizon: '1h', notes: 'manual plan' });
		});

		it('persists equity session context without mixing post-close windows into a tradable cohort', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
			process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
			process.env.TWELVE_DATA_API_KEY = 'test-twelve-data-key';
			jest.useFakeTimers().setSystemTime(new Date('2026-08-25T20:01:00.000Z'));

			try {
				const resId = await SignalOutcomeService.recordSignal({
					requestId: 'req-post-close-session',
					source: 'market-scanner',
					symbol: 'NYSE:AAPL',
					timeframe: '1D',
					assetClass: 'stock',
					price: 150,
				});

				const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
				expect(saved.sessionContext).toBe('after_hours');
				expect(saved.measurementCohort).toBe('raw_received_at_after_hours');
				expect(saved.anchorMode).toBe('raw_received_at');
				expect(saved.tradablePrice).toBeNull();
				expect(saved.outcomes['1h'].measurementCohort).toBe('raw_received_at_after_hours');
			} finally {
				jest.useRealTimers();
			}
		});

		it('does not infer market-scanner confidence from a technical score', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'test-req',
				source: 'market-scanner',
				symbol: 'BINANCE:BTCUSDT',
				price: 50000,
				side: 'BUY',
				score: 0.85,
				confidenceScore: null,
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.requestId).toBe('test-req');
			expect(saved.source).toBe('market-scanner');
			expect(saved.symbol).toBe('BTCUSDT');
			expect(saved.exchange).toBe('BINANCE');
			expect(saved.side).toBe('BUY');
			expect(saved.price).toBe(50000);
			expect(saved.score).toBe(0.85);
			expect(saved.confidenceScore).toBeNull();
			expect(saved.confidenceScoreOrigin).toBeUndefined();
			expect(saved.outcomeEvaluated).toBe(false);
			expect(saved.outcomes['1h']).toBeDefined();
			expect(saved.outcomes['1h'].status).toBe('pending');
		});

		it('does not infer scanner-preset confidence from a technical score', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'test-req-scanner-preset',
				source: 'scanner-preset',
				symbol: 'BINANCE:BTCUSDT',
				price: 50000,
				score: 0.85,
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.score).toBe(0.85);
			expect(saved.confidenceScore).toBeNull();
			expect(saved.confidenceScoreOrigin).toBeUndefined();
		});

		it('marks explicitly provided scanner-preset confidence for calibration', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'test-req-scanner-preset-explicit-confidence',
				source: 'scanner-preset',
				symbol: 'BINANCE:BTCUSDT',
				price: 50000,
				score: 0.85,
				confidenceScore: 0.92,
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.confidenceScore).toBe(0.92);
			expect(saved.confidenceScoreOrigin).toBe('explicit');
		});

		it('marks explicitly provided market-scanner confidence for calibration', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'test-req-explicit-confidence',
				source: 'market-scanner',
				symbol: 'BINANCE:BTCUSDT',
				price: 50000,
				score: 0.85,
				confidenceScore: 0.92,
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.confidenceScore).toBe(0.92);
			expect(saved.confidenceScoreOrigin).toBe('explicit');
		});

		it('persists only the configured windows and their labels', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '5m,1h';
			process.env.SIGNAL_OUTCOME_WINDOW_LABELS = '{"5m":"5 minutos","1h":"1 hora"}';

			const resId = await SignalOutcomeService.recordSignal({
				symbol: 'BINANCE:BTCUSDT',
				price: 50000,
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.outcomeWindows).toEqual(['5m', '1h']);
			expect(saved.outcomeWindowLabels).toEqual({ '5m': '5 minutos', '1h': '1 hora' });
			expect(Object.keys(saved.outcomes)).toEqual(['5m', '1h']);
		});

		it('resolves a configured equity entry price without using Binance', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
			process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
			process.env.TWELVE_DATA_API_KEY = 'test-twelve-data-key';
			const originalFetch = global.fetch;
			const mockFetch = jest.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					status: 'ok',
					symbol: 'AAPL',
					exchange: 'NASDAQ',
					close: '150.25',
				}),
			});
			global.fetch = mockFetch;

			try {
				const resId = await SignalOutcomeService.recordSignal({
					symbol: 'NASDAQ:AAPL',
					price: null,
				});

				const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
				expect(saved.price).toBe(150.25);
				expect(saved.marketDataProvider).toBe('twelve-data');
				expect(saved.eligibilityState).toBe('supported_provider');
				expect(saved.outcomeEvaluated).toBe(false);
				expect(global.fetch).toHaveBeenCalledTimes(1);
			} finally {
				global.fetch = originalFetch;
			}
		});

		it('uses the configured provider for a classified bare stock without inventing an exchange', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
			process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
			process.env.TWELVE_DATA_API_KEY = 'test-twelve-data-key';
			const originalFetch = global.fetch;
			const mockFetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '150.25' }),
			});
			global.fetch = mockFetch;

			try {
				const resId = await SignalOutcomeService.recordSignal({
					symbol: 'AAPL',
					exchange: 'UNKNOWN',
					assetClass: 'stock',
					price: null,
				});

				const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
				expect(saved.exchange).toBe('UNKNOWN');
				expect(saved.assetClass).toBe('stock');
				expect(saved.marketDataProvider).toBe('twelve-data');
				expect(saved.eligibilityState).toBe('supported_provider');
				expect(new URL(mockFetch.mock.calls[0][0]).searchParams.has('exchange')).toBe(false);
			} finally {
				global.fetch = originalFetch;
			}
		});

		it('resolves configured equity entry prices for NYSE and AMEX signals', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
			process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
			process.env.TWELVE_DATA_API_KEY = 'test-twelve-data-key';
			const originalFetch = global.fetch;
			const mockFetch = jest.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					status: 'ok',
					symbol: 'TSM',
					exchange: 'NYSE',
					close: '175.50',
				}),
			});
			global.fetch = mockFetch;

			try {
				const nyseId = await SignalOutcomeService.recordSignal({
					symbol: 'NYSE:TSM',
					price: null,
				});

				const nyseSaved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(nyseId);
				expect(nyseSaved.symbol).toBe('TSM');
				expect(nyseSaved.exchange).toBe('NYSE');
				expect(nyseSaved.price).toBe(175.50);
				expect(nyseSaved.marketDataProvider).toBe('twelve-data');
				expect(nyseSaved.eligibilityState).toBe('supported_provider');

				const amexId = await SignalOutcomeService.recordSignal({
					symbol: 'AMEX:SPY',
					price: null,
				});

				const amexSaved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(amexId);
				expect(amexSaved.symbol).toBe('SPY');
				expect(amexSaved.exchange).toBe('AMEX');
				expect(amexSaved.marketDataProvider).toBe('twelve-data');
				expect(amexSaved.eligibilityState).toBe('supported_provider');
			} finally {
				global.fetch = originalFetch;
			}
		});

		it('persists explicit priceSource over the BINANCE tradingview-mcp default', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGetAvgPrice.mockResolvedValue({ price: '12345.67' });

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-explicit-binance-source',
				source: 'news-monitor',
				symbol: 'BINANCE:BTCUSDT',
				price: 64863.03,
				priceSource: 'binance',
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockGetAvgPrice).not.toHaveBeenCalled();

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.price).toBe(64863.03);
			expect(saved.entryPriceSource).toBe('binance');
			expect(saved.eligibilityState).toBe('supported_provider');
		});

		it('reuses structured MCP entry price without calling Binance getAvgPrice', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGetAvgPrice.mockResolvedValue({ price: '12345.67' });

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-mcp-price',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: 64863.03,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockGetAvgPrice).not.toHaveBeenCalled();

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.price).toBe(64863.03);
			expect(saved.entryPriceSource).toBe('tradingview-mcp');
			expect(saved.eligibilityState).toBe('supported_provider');
			expect(saved.outcomeEvaluated).toBe(false);
		});

		it('falls back to Binance getAvgPrice when price is null, zero, negative, or invalid', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGetAvgPrice.mockResolvedValue({ price: '68100.50' });

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-fallback-price',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockGetAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.price).toBe(68100.50);
			expect(saved.entryPriceSource).toBe('binance');
			expect(saved.eligibilityState).toBe('supported_provider');
		});

		it('fails open when Binance getAvgPrice throws due to region block', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGetAvgPrice.mockRejectedValue(new Error('Binance 451: Service unavailable from restricted location'));

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-region-blocked',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.price).toBeNull();
			expect(saved.entryPriceSource).toBeNull();
			expect(saved.eligibilityState).toBe('pending_entry_price');
			expect(saved.outcomeEvaluated).toBe(false);
			expect(saved.outcomes['1h'].status).toBe('pending');
		});

		it('classifies Binance 451 entry fallback as binance_region_blocked reason', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const err = new Error('Service unavailable from restricted location');
			err.code = 451;
			mockGetAvgPrice.mockRejectedValue(err);

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-region-blocked-reason',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.eligibilityState).toBe('pending_entry_price');
			expect(saved.eligibilityReason).toBe('binance_region_blocked');
		});

		it('forwards BINANCE_DATA_BASE_URL to MainClient when set to a valid URL', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.BINANCE_DATA_BASE_URL = 'https://data-api.binance.vision';
			const { MainClient } = require('binance');
			const previousCalls = MainClient.mock.calls.length;
			mockGetAvgPrice.mockResolvedValue({ price: '68000.00' });

			try {
				await SignalOutcomeService.recordSignal({
					requestId: 'req-custom-base-url',
					source: 'webhook-alert',
					symbol: 'BINANCE:BTCUSDT',
					price: null,
					side: 'BUY',
				});

				const latestCall = MainClient.mock.calls[MainClient.mock.calls.length - 1];
				const latestOptions = latestCall[0];
				expect(latestOptions.baseUrl).toBe('https://data-api.binance.vision');
				expect(MainClient.mock.calls.length).toBeGreaterThan(previousCalls);
			} finally {
				delete process.env.BINANCE_DATA_BASE_URL;
			}
		});

		it('falls back to default Binance base URL when BINANCE_DATA_BASE_URL is malformed', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.BINANCE_DATA_BASE_URL = 'not-a-url';
			const { MainClient } = require('binance');
			mockGetAvgPrice.mockResolvedValue({ price: '68000.00' });

			try {
				await SignalOutcomeService.recordSignal({
					requestId: 'req-malformed-base-url',
					source: 'webhook-alert',
					symbol: 'BINANCE:BTCUSDT',
					price: null,
					side: 'BUY',
				});

				const latestCall = MainClient.mock.calls[MainClient.mock.calls.length - 1];
				expect(latestCall[0].baseUrl).toBe('https://api.binance.com');
			} finally {
				delete process.env.BINANCE_DATA_BASE_URL;
			}
		});

		it('resolves entry price from tertiary Gemini source when Binance is region-blocked', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGetAvgPrice.mockRejectedValue(new Error('Binance 451: Service unavailable from restricted location'));
			mockFetchGeminiPrice.mockResolvedValue({
				price: 68250.75,
				change24h: 1.2,
				source: 'gemini-grounding',
			});

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-tertiary-gemini',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockFetchGeminiPrice).toHaveBeenCalledWith('BTCUSDT', expect.objectContaining({
				timeoutMs: 5000,
			}));

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.price).toBe(68250.75);
			expect(saved.entryPriceSource).toBe('gemini-grounding');
			expect(saved.eligibilityState).toBe('supported_provider');
			expect(saved.outcomeEvaluated).toBe(false);
			expect(saved.outcomes['1h'].status).toBe('pending');
		});

		it('keeps Gemini failures retryable when Gemini is the configured source', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'gemini';
			mockFetchGeminiPrice.mockRejectedValue(new Error('Gemini timeout'));

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-gemini-transient',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: null,
				side: 'BUY',
			});

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.eligibilityState).toBe('pending_entry_price');
			expect(saved.outcomeEvaluated).toBe(false);
			expect(saved.outcomes['1h'].status).toBe('pending');
		});

		it('marks signal immediately unavailable when Binance getAvgPrice throws structural invalid symbol error', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGetAvgPrice.mockRejectedValue(new Error('Binance 400: Invalid symbol'));

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-invalid-symbol',
				source: 'webhook-alert',
				symbol: 'BINANCE:INVALID',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockFetchGeminiPrice).not.toHaveBeenCalled();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.price).toBeNull();
			expect(saved.entryPriceSource).toBeNull();
			expect(saved.eligibilityState).toBe('missing_entry_price');
			expect(saved.outcomeEvaluated).toBe(true);
			expect(saved.outcomes['1h'].status).toBe('unavailable');
		});

		it('records and resolves entry price for FX_IDC, SPCFD, and NASDAQ_DLY signals when equity market data is enabled', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
			process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
			process.env.TWELVE_DATA_API_KEY = 'test-twelve-key';

			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '950.25' }),
			});

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-fx-test',
				source: 'webhook-alert',
				symbol: 'FX_IDC:USDCLP(D)',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.exchange).toBe('FX_IDC');
			expect(saved.symbol).toBe('USDCLP');
			expect(saved.price).toBe(950.25);
			expect(saved.entryPriceSource).toBe('twelve-data');
			expect(saved.eligibilityState).toBe('supported_provider');
			expect(saved.outcomeEvaluated).toBe(false);
		});

		it('marks FX_IDC signals as twelve_data_not_configured when equity market data is not enabled and no price is provided', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'false';
			delete process.env.ENABLE_MCP_OUTCOME_PRICES;

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-fx-disabled',
				source: 'webhook-alert',
				symbol: 'FX_IDC:USDCLP(D)',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.exchange).toBe('FX_IDC');
			expect(saved.symbol).toBe('USDCLP');
			expect(saved.eligibilityState).toBe('twelve_data_not_configured');
			expect(saved.outcomeEvaluated).toBe(true);
		});

		it('falls back to TradingView MCP for FX_IDC entries when MCP outcome prices are enabled', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'false';
			process.env.ENABLE_MCP_OUTCOME_PRICES = 'true';

			mockCallCoinAnalysis.mockResolvedValueOnce({
				price_data: { current_price: 951.42, change_percent: 0.5 },
			});

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-mcp-fx-idc',
				source: 'webhook-alert',
				symbol: 'FX_IDC:USDCLP(D)',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockCallCoinAnalysis).toHaveBeenCalledWith(expect.objectContaining({
				symbol: 'USDCLP',
				exchange: 'FX_IDC',
			}));

			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.exchange).toBe('FX_IDC');
			expect(saved.symbol).toBe('USDCLP');
			expect(saved.price).toBe(951.42);
			expect(saved.entryPriceSource).toBe('tradingview_mcp');
			expect(saved.eligibilityState).toBe('supported_provider');
			expect(saved.outcomeEvaluated).toBe(false);
		});

		it('falls back to TradingView MCP for NASDAQ_DLY entries when MCP outcome prices are enabled', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'false';
			process.env.ENABLE_MCP_OUTCOME_PRICES = 'true';

			mockCallCoinAnalysis.mockResolvedValueOnce({
				price_data: { close: '18234.50' },
			});

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-mcp-nasdaq-dly',
				source: 'webhook-alert',
				symbol: 'NASDAQ_DLY:NDX(D)',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.exchange).toBe('NASDAQ_DLY');
			expect(saved.symbol).toBe('NDX');
			expect(saved.price).toBe(18234.50);
			expect(saved.entryPriceSource).toBe('tradingview_mcp');
			expect(saved.eligibilityState).toBe('supported_provider');
		});

		it('marks FX_IDC signals as twelve_data_not_configured when MCP returns no price and equity provider is disabled', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'false';
			process.env.ENABLE_MCP_OUTCOME_PRICES = 'true';

			mockCallCoinAnalysis.mockResolvedValueOnce({ price_data: {} });

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-mcp-fx-no-price',
				source: 'webhook-alert',
				symbol: 'FX_IDC:USDCLP(D)',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockCallCoinAnalysis).toHaveBeenCalled();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.entryPriceSource).toBeNull();
			expect(saved.eligibilityState).toBe('twelve_data_not_configured');
			expect(saved.outcomeEvaluated).toBe(true);
		});

		it('marks BINANCE signals as pending_entry_price when MCP fallback fails after Binance and Gemini', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_MCP_OUTCOME_PRICES = 'true';

			mockGetAvgPrice.mockRejectedValueOnce(new Error('Binance unavailable'));
			mockFetchGeminiPrice.mockResolvedValueOnce(null);
			mockCallCoinAnalysis.mockRejectedValueOnce(new Error('MCP unavailable'));

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-binance-all-fail',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.entryPriceSource).toBeNull();
			expect(saved.eligibilityState).toBe('pending_entry_price');
			expect(['binance_unavailable', 'mcp_price_failed']).toContain(saved.eligibilityReason);
		});

		it('skips MCP fallback when the MCP circuit breaker is open', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'false';
			process.env.ENABLE_MCP_OUTCOME_PRICES = 'true';
			mockIsBreakerOpen.mockReturnValueOnce(true);

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-mcp-breaker-open',
				source: 'webhook-alert',
				symbol: 'FX_IDC:USDCLP(D)',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockCallCoinAnalysis).not.toHaveBeenCalled();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.entryPriceSource).toBeNull();
		});

		it('does not consult MCP fallback when ENABLE_MCP_OUTCOME_PRICES is disabled (default)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'false';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-mcp-disabled',
				source: 'webhook-alert',
				symbol: 'FX_IDC:USDCLP(D)',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockCallCoinAnalysis).not.toHaveBeenCalled();
		});

		it('adds TradingView MCP as a third source after Binance + Gemini for BINANCE signals', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_MCP_OUTCOME_PRICES = 'true';

			mockGetAvgPrice.mockRejectedValueOnce(new Error('Binance unavailable'));
			mockCallCoinAnalysis.mockResolvedValueOnce({
				price_data: { current_price: '67000.10' },
			});

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-mcp-binance-third',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: null,
				side: 'BUY',
			});

			expect(resId).not.toBeNull();
			expect(mockCallCoinAnalysis).toHaveBeenCalled();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved.price).toBe(67000.10);
			expect(saved.entryPriceSource).toBe('tradingview_mcp');
			expect(saved.eligibilityState).toBe('supported_provider');
		});

		it('sanitizes undefined properties to prevent Firestore serialization errors', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'req-sanitize-check',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: 65000,
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();

			const checkNoUndefined = (obj, path = '') => {
				for (const [key, value] of Object.entries(obj)) {
					const currentPath = path ? `${path}.${key}` : key;
					expect(value).not.toBeUndefined();
					if (value && typeof value === 'object' && typeof value.toDate !== 'function') {
						checkNoUndefined(value, currentPath);
					}
				}
			};

			checkNoUndefined(saved);
		});

		it('persists invalidationLevel, targetLevel, riskRewardRatio, and clean setupType from risk metadata (GH-832)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			const resId = await SignalOutcomeService.recordSignal({
				requestId: 'test-req-risk-meta',
				source: 'webhook-alert',
				symbol: 'BINANCE:BTCUSDT',
				price: 65000,
				side: 'BUY',
				invalidationLevel: 63000,
				targetLevel: 68000,
				riskRewardRatio: 2.5,
				setupType: 'BREAKOUT',
			});

			expect(resId).not.toBeNull();
			const saved = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(resId);
			expect(saved).toBeDefined();
			expect(saved.invalidationLevel).toBe(63000);
			expect(saved.targetLevel).toBe(68000);
			expect(saved.stop).toBe(63000);
			expect(saved.target).toBe(68000);
			expect(saved.riskRewardRatio).toBe(2.5);
			expect(saved.setupType).toBe('breakout');
		});
	});

	describe('evaluatePendingOutcomes()', () => {
		it.each([['1h', 300000, 3600000], ['1D', 3600000, 86400000]])('excludes a Binance candle opened before entry in %s', async (window, intervalMs, durationMs) => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = window;
			const entry = Math.floor((Date.now() - durationMs - 3600000) / intervalMs) * intervalMs + 60000;
			const id = 'partial-entry';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([[id, {
				receivedAt: admin.firestore.Timestamp.fromDate(new Date(entry)), symbol: 'BTCUSDT',
				exchange: 'BINANCE', side: 'BUY', price: 100, target: 110, stop: 90,
				outcomeEvaluated: false, outcomes: { [window]: { status: 'pending', targetTime: new Date(entry + durationMs).toISOString() } },
			}]]));
			mockGetKlines.mockResolvedValue([
				[entry - 60000, '100', '115', '95', '101'],
				[entry + intervalMs - 60000, '101', '105', '99.6', '102'],
			]);
			await SignalOutcomeService.evaluatePendingOutcomes();
			const result = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id).outcomes[window];
			expect(result).toMatchObject({ status: 'evaluated', targetHit: false, stopHit: false, firstHitTime: null, firstBarPartial: true, maxAdverseExcursion: -0.4 });
		});

		it.each([
			['boundary', 0, true, false],
			['no eligible candles', 60000, false, true],
		])('handles %s when filtering Binance candles', async (_name, offset, eligible, partial) => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '1h';
			const open = Math.floor((Date.now() - 7200000) / 300000) * 300000;
			const entry = open + offset;
			const id = 'boundary-case';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([[id, {
				receivedAt: admin.firestore.Timestamp.fromDate(new Date(entry)), symbol: 'BTCUSDT',
				exchange: 'BINANCE', side: 'BUY', price: 100, target: 110,
				outcomeEvaluated: false, outcomes: { '1h': { status: 'pending', targetTime: new Date(entry + 3600000).toISOString() } },
			}]]));
			mockGetKlines.mockResolvedValue([[open, '100', '115', '99', '102']]);
			await SignalOutcomeService.evaluatePendingOutcomes();
			const result = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id).outcomes['1h'];
			expect(result.firstBarPartial).toBe(partial);
			if (eligible) expect(result).toMatchObject({ status: 'evaluated', targetHit: true, firstHitTime: new Date(open).toISOString() });
			else expect(result).toMatchObject({ status: 'pending', lastError: 'no_data' });
		});

		it('does not apply Binance partial-bar filtering or set firstBarPartial for non-Binance exchanges', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '1h';
			const open = Math.floor((Date.now() - 7200000) / 300000) * 300000;
			const entry = open + 60000;
			const id = 'equity-non-binance';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([[id, {
				receivedAt: admin.firestore.Timestamp.fromDate(new Date(entry)), symbol: 'AAPL',
				exchange: 'NASDAQ', side: 'BUY', price: 100, target: 110,
				outcomeEvaluated: false, outcomes: { '1h': { status: 'pending', targetTime: new Date(entry + 3600000).toISOString() } },
			}]]));
			const barsSpy = jest.spyOn(EquityMarketDataService, 'getHistoricalBars').mockResolvedValue([[open, '100', '115', '99', '102']]);
			try {
				await SignalOutcomeService.evaluatePendingOutcomes();
			} finally {
				barsSpy.mockRestore();
			}
			const result = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id).outcomes['1h'];
			expect(result.firstBarPartial).toBeUndefined();
			expect(result.lastBarPartial).toBeUndefined();
			expect(result).toMatchObject({ status: 'evaluated', targetHit: true });
		});

		it('excludes Binance candles extending beyond targetTime for both boundary-aligned and between-boundary entries (GH-1541)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '1h';

			const intervalMs = 300000;
			const durationMs = 3600000;
			const baseOpen = Math.floor((Date.now() - durationMs - 3600000) / intervalMs) * intervalMs;

			// Case 1: Entry on candle boundary (00:00 -> target 01:00); 01:00-01:05 candle must be excluded
			const boundaryEntry = baseOpen;
			const boundaryTarget = boundaryEntry + durationMs;
			const boundaryId = 'horizon-on-boundary';

			// Case 2: Entry between boundaries (00:01 -> target 01:01); 00:00-00:05 and 01:00-01:05 must be excluded
			const midEntry = baseOpen + 60000;
			const midTarget = midEntry + durationMs;
			const midId = 'horizon-between-boundaries';

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[boundaryId, {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date(boundaryEntry)),
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 100,
					target: 110,
					stop: 90,
					traderIntent: {
						side: 'BUY',
						entry: 100,
						target: 110,
						invalidation: 90,
						horizon: '1h',
					},
					outcomeEvaluated: false,
					outcomes: { '1h': { status: 'pending', targetTime: new Date(boundaryTarget).toISOString() } },
				}],
				[midId, {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date(midEntry)),
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 100,
					target: 110,
					stop: 90,
					traderIntent: {
						side: 'BUY',
						entry: 100,
						target: 110,
						invalidation: 90,
						horizon: '1h',
					},
					outcomeEvaluated: false,
					outcomes: { '1h': { status: 'pending', targetTime: new Date(midTarget).toISOString() } },
				}],
			]));

			mockGetKlines.mockImplementation(async ({ symbol }) => {
				if (symbol === 'BTCUSDT') {
					return [
						[boundaryEntry, '100', '102', '99', '101', '10', boundaryEntry + intervalMs - 1],
						[boundaryTarget - intervalMs, '101', '103', '98', '101.5', '10', boundaryTarget - 1],
						// Post-horizon candle opening at targetTime (01:00-01:05) spikes through target
						[boundaryTarget, '101.5', '120', '85', '115', '10', boundaryTarget + intervalMs - 1],
					];
				}
				return [
					// Pre-entry partial candle (00:00-00:05)
					[baseOpen, '100', '115', '85', '101', '10', baseOpen + intervalMs - 1],
					// In-horizon candle (00:55-01:00)
					[baseOpen + durationMs - intervalMs, '101', '104', '99', '102.5', '10', baseOpen + durationMs - 1],
					// Post-horizon partial candle (01:00-01:05, extends 4m past 01:01) spikes through target
					[baseOpen + durationMs, '102.5', '120', '85', '118', '10', baseOpen + durationMs + intervalMs - 1],
				];
			});

			await SignalOutcomeService.evaluatePendingOutcomes();

			const boundaryResult = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(boundaryId).outcomes['1h'];
			expect(boundaryResult).toMatchObject({
				status: 'evaluated',
				price: 101.5,
				return: 1.5,
				maxFavorableExcursion: 3,
				maxAdverseExcursion: -2,
				firstHit: null,
				targetHit: false,
				stopHit: false,
				firstHitTime: null,
				firstBarPartial: false,
				lastBarPartial: false,
				traderPlanOutcome: {
					price: 101.5,
					return: 1.5,
					firstHit: null,
					targetHit: false,
					stopHit: false,
					firstHitTime: null,
				},
			});

			const midResult = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(midId).outcomes['1h'];
			expect(midResult).toMatchObject({
				status: 'evaluated',
				price: 102.5,
				return: 2.5,
				maxFavorableExcursion: 4,
				maxAdverseExcursion: -1,
				firstHit: null,
				targetHit: false,
				stopHit: false,
				firstHitTime: null,
				firstBarPartial: true,
				lastBarPartial: true,
				traderPlanOutcome: {
					price: 102.5,
					return: 2.5,
					firstHit: null,
					targetHit: false,
					stopHit: false,
					firstHitTime: null,
				},
			});
		});

		it('does not fabricate outcomes when a short Binance window has no fully contained candle (GH-1541)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '1m';

			const intervalMs = 60000;
			const baseOpen = Math.floor((Date.now() - 300000) / intervalMs) * intervalMs;
			const entry = baseOpen + 30000; // 00:00:30
			const targetTime = entry + intervalMs; // 00:01:30
			const id = 'short-window-no-full-candle';

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([[id, {
				receivedAt: admin.firestore.Timestamp.fromDate(new Date(entry)),
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				side: 'BUY',
				price: 100,
				target: 110,
				stop: 90,
				traderIntent: {
					side: 'BUY',
					entry: 100,
					target: 110,
					invalidation: 90,
					horizon: '1m',
				},
				outcomeEvaluated: false,
				outcomes: { '1m': { status: 'pending', targetTime: new Date(targetTime).toISOString() } },
			}]]));

			mockGetKlines.mockResolvedValue([
				// 00:00-00:01 opened before entry
				[baseOpen, '100', '115', '99', '105'],
				// 00:01-00:02 closes after targetTime (00:01:30)
				[baseOpen + intervalMs, '105', '120', '85', '112'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const result = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id).outcomes['1m'];
			expect(result).toMatchObject({
				status: 'pending',
				attempts: 1,
				lastError: 'no_data',
				firstBarPartial: true,
				lastBarPartial: true,
			});
			expect(result.price).toBeUndefined();
			expect(result.traderPlanOutcome).toBeUndefined();
			expect(SignalOutcomeService.evaluateTraderPlan([], {
				side: 'BUY',
				entry: 100,
				target: 110,
				invalidation: 90,
			})).toBeNull();
		});

		it('preserves conservative same-candle stop ordering for in-horizon Binance candles (GH-1541)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '1h';

			const intervalMs = 300000;
			const durationMs = 3600000;
			const entry = Math.floor((Date.now() - durationMs - 3600000) / intervalMs) * intervalMs;
			const targetTime = entry + durationMs;
			const id = 'same-candle-stop-priority';

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([[id, {
				receivedAt: admin.firestore.Timestamp.fromDate(new Date(entry)),
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				side: 'BUY',
				price: 100,
				target: 110,
				stop: 90,
				outcomeEvaluated: false,
				outcomes: { '1h': { status: 'pending', targetTime: new Date(targetTime).toISOString() } },
			}]]));

			mockGetKlines.mockResolvedValue([
				[entry, '100', '115', '85', '105'],
				[targetTime, '105', '125', '104', '120'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const result = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(id).outcomes['1h'];
			expect(result).toMatchObject({
				status: 'evaluated',
				firstHit: 'stop',
				stopHit: true,
				targetHit: false,
				price: 90,
				firstHitTime: new Date(entry).toISOString(),
			});
		});

		it('evaluates a configured short window using its matching market-data interval', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '5m';

			const receivedAtDate = new Date(Date.now() - 10 * 60 * 1000);
			const mockDocId = 'test-custom-window';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: {
						'5m': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 5 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '52000', '49000', '51000'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			expect(mockGetKlines).toHaveBeenCalledWith(expect.objectContaining({ interval: '5m' }));
			expect(global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId).outcomes['5m'].status).toBe('evaluated');
		});

		it('evaluates pending outcomes using mocked klines', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			// Mock a timestamp in the past for receivedAt
			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2 hours ago
			const outcomes = {
				'1h': {
					status: 'pending',
					targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
					price: null,
					return: null,
				},
				'4h': {
					status: 'pending',
					// target time in the future, should remain pending
					targetTime: new Date(receivedAtDate.getTime() + 4 * 60 * 60 * 1000).toISOString(),
					price: null,
					return: null,
				},
			};

			const mockDocId = 'test-doc-1';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-1',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes,
				}],
			]));

			// Mock getKlines return value: open, high, low, close
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '52000', '49000', '51000'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].price).toBe(51000);
			expect(updated.outcomes['1h'].return).toBe(2); // ((51000-50000)/50000)*100
			expect(updated.outcomes['1h'].maxFavorableExcursion).toBe(4); // ((52000-50000)/50000)*100
			expect(updated.outcomes['1h'].maxAdverseExcursion).toBe(-2); // ((49000-50000)/50000)*100

			// 4h window should still be pending since targetTime is in the future
			expect(updated.outcomes['4h'].status).toBe('pending');
			expect(updated.outcomeEvaluated).toBe(false);
		});

		it('evaluates BUY signal with TP hit first chronologically', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-tp-first-buy';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-tp-buy',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					stop: 48000,
					target: 55000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// Bar 1: hits target (high 56000 >= 55000)
			// Bar 2: subsequent drop (low 47000 <= 48000) after target hit
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '56000', '49500', '55500'],
				[receivedAtDate.getTime() + 1800000, '55500', '55500', '47000', '47500'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].firstHit).toBe('target');
			expect(updated.outcomes['1h'].targetHit).toBe(true);
			expect(updated.outcomes['1h'].stopHit).toBe(false);
			expect(updated.outcomes['1h'].price).toBe(55000);
			expect(updated.outcomes['1h'].return).toBe(10); // ((55000-50000)/50000)*100
			expect(updated.outcomes['1h'].rMultiple).toBe(2.5); // (55000-50000)/(50000-48000) = 5000/2000 = 2.5
			expect(updated.outcomes['1h'].firstHitTime).toBe(new Date(receivedAtDate.getTime()).toISOString());
		});

		it('evaluates BUY signal with SL hit first chronologically despite later price recovery', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-sl-first-buy';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-sl-buy',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					stop: 48000,
					target: 55000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// Bar 1: hits stop (low 47000 <= 48000)
			// Bar 2: bounces to target (high 56000 >= 55000)
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '51000', '47000', '47500'],
				[receivedAtDate.getTime() + 1800000, '47500', '56000', '47500', '55500'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].firstHit).toBe('stop');
			expect(updated.outcomes['1h'].stopHit).toBe(true);
			expect(updated.outcomes['1h'].targetHit).toBe(false);
			expect(updated.outcomes['1h'].price).toBe(48000);
			expect(updated.outcomes['1h'].return).toBe(-4); // ((48000-50000)/50000)*100
			expect(updated.outcomes['1h'].rMultiple).toBe(-1); // (48000-50000)/(50000-48000) = -2000/2000 = -1.0
			expect(updated.outcomes['1h'].firstHitTime).toBe(new Date(receivedAtDate.getTime()).toISOString());
		});

		it('evaluates SELL signal with TP hit first chronologically', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-tp-first-sell';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-tp-sell',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					price: 50000,
					stop: 52000,
					target: 45000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// Bar 1: drops to target (low 44000 <= 45000)
			// Bar 2: rallies to stop (high 53000 >= 52000) after TP hit
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '50500', '44000', '44500'],
				[receivedAtDate.getTime() + 1800000, '44500', '53000', '44000', '52500'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].firstHit).toBe('target');
			expect(updated.outcomes['1h'].targetHit).toBe(true);
			expect(updated.outcomes['1h'].stopHit).toBe(false);
			expect(updated.outcomes['1h'].price).toBe(45000);
			expect(updated.outcomes['1h'].return).toBe(10); // ((50000-45000)/50000)*100
			expect(updated.outcomes['1h'].rMultiple).toBe(2.5); // (50000-45000)/(52000-50000) = 5000/2000 = 2.5
			expect(updated.outcomes['1h'].firstHitTime).toBe(new Date(receivedAtDate.getTime()).toISOString());
		});

		it('evaluates SELL signal with SL hit first chronologically despite later price drop', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-sl-first-sell';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-sl-sell',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					price: 50000,
					stop: 52000,
					target: 45000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// Bar 1: rallies to stop (high 53000 >= 52000)
			// Bar 2: crashes to target (low 44000 <= 45000)
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '53000', '49500', '52500'],
				[receivedAtDate.getTime() + 1800000, '52500', '52500', '44000', '44500'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].firstHit).toBe('stop');
			expect(updated.outcomes['1h'].stopHit).toBe(true);
			expect(updated.outcomes['1h'].targetHit).toBe(false);
			expect(updated.outcomes['1h'].price).toBe(52000);
			expect(updated.outcomes['1h'].return).toBe(-4); // ((50000-52000)/50000)*100
			expect(updated.outcomes['1h'].rMultiple).toBe(-1); // (50000-52000)/(52000-50000) = -2000/2000 = -1.0
			expect(updated.outcomes['1h'].firstHitTime).toBe(new Date(receivedAtDate.getTime()).toISOString());
		});

		it('applies conservative stop-loss priority when both barriers are breached in the same bar', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-both-breached-buy';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-both-buy',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					stop: 48000,
					target: 55000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// Bar 1 has high 56000 (target breached) AND low 47000 (stop breached)
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '56000', '47000', '52000'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].firstHit).toBe('stop');
			expect(updated.outcomes['1h'].stopHit).toBe(true);
			expect(updated.outcomes['1h'].targetHit).toBe(false);
			expect(updated.outcomes['1h'].price).toBe(48000);
			expect(updated.outcomes['1h'].return).toBe(-4);
		});

		it('evaluates signal when neither stop nor target is reached', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-neither-hit';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-neither',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					stop: 45000,
					target: 60000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '52000', '49000', '51000'],
				[receivedAtDate.getTime() + 1800000, '51000', '53000', '50000', '52000'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].firstHit).toBeNull();
			expect(updated.outcomes['1h'].stopHit).toBe(false);
			expect(updated.outcomes['1h'].targetHit).toBe(false);
			expect(updated.outcomes['1h'].price).toBe(52000);
			expect(updated.outcomes['1h'].return).toBe(4); // ((52000-50000)/50000)*100
			expect(updated.outcomes['1h'].rMultiple).toBe(0.4); // (52000-50000)/(50000-45000) = 2000/5000 = 0.4
			expect(updated.outcomes['1h'].firstHitTime).toBeNull();
		});

		it('evaluates a complete trader plan only at its selected horizon without changing bot metrics', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'trader-plan-buy';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([[
				mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate), symbol: 'BTCUSDT', exchange: 'BINANCE',
					side: 'SELL', price: 100, stop: 110, target: 90, outcomeEvaluated: false,
					traderIntent: { side: 'BUY', entry: 100, target: 120, invalidation: 95, horizon: '1h' },
					outcomes: { '1h': { status: 'pending', targetTime: new Date(receivedAtDate.getTime() + 3600000).toISOString() } },
				},
			]]));
			mockGetKlines.mockResolvedValue([[receivedAtDate.getTime(), '100', '121', '99', '119']]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const outcome = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId).outcomes['1h'];
			expect(outcome).toMatchObject({ firstHit: 'stop', return: -10 });
			expect(outcome.traderPlanOutcome).toMatchObject({ firstHit: 'target', targetHit: true, stopHit: false, price: 120, return: 20, rMultiple: 4 });
		});

		it('does not trigger false barrier hits on candle crossing entry price when stop and target are null (incomplete market-scanner setup)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-null-risk-scanner';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-scanner-null-risk',
					source: 'market-scanner',
					symbol: 'SOLUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 100,
					stop: null,
					target: null,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// Candle goes both below entry (98) and above entry (102)
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '100', '102', '98', '101'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].firstHit).toBeNull();
			expect(updated.outcomes['1h'].stopHit).toBe(false);
			expect(updated.outcomes['1h'].targetHit).toBe(false);
			expect(updated.outcomes['1h'].price).toBe(101);
			expect(updated.outcomes['1h'].return).toBe(1);
			expect(updated.outcomes['1h'].rMultiple).toBeUndefined();
		});

		it('marks outcomes as unavailable for non-Binance symbols', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2 hours ago
			const outcomes = {
				'1h': {
					status: 'pending',
					targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
				},
			};

			const mockDocId = 'test-doc-2';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-2',
					source: 'expanded-analysis',
					symbol: 'AAPL',
					exchange: 'NASDAQ',
					side: 'BUY',
					price: 150,
					outcomeEvaluated: false,
					outcomes,
				}],
			]));

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('unavailable');
			expect(updated.outcomeEvaluated).toBe(true); // only 1 window and it's resolved/unavailable
		});

		it('evaluates configured equity outcomes through the provider adapter', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
			process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
			process.env.TWELVE_DATA_API_KEY = 'test-twelve-data-key';

			const receivedAtDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
			const mockDocId = 'test-doc-equity';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-equity',
					source: 'expanded-analysis',
					symbol: 'TSM',
					exchange: 'BATS',
					timeframe: '1D',
					side: 'BUY',
					price: 100,
					marketDataProvider: 'twelve-data',
					outcomeEvaluated: false,
					outcomes: {
						'1D': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 24 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			const originalFetch = global.fetch;
			const mockFetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({
					status: 'ok',
					values: [{
						datetime: new Date(receivedAtDate.getTime() + 12 * 60 * 60 * 1000).toISOString(),
						open: '100',
						high: '110',
						low: '95',
						close: '105',
					}],
				}),
			});
			global.fetch = mockFetch;

			try {
				await SignalOutcomeService.evaluatePendingOutcomes();
			} finally {
				global.fetch = originalFetch;
			}

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated.outcomes['1D'].status).toBe('evaluated');
			expect(updated.outcomes['1D'].price).toBe(105);
			expect(updated.outcomes['1D'].return).toBe(5);
			expect(updated.outcomes['1D'].maxFavorableExcursion).toBe(10);
			expect(updated.outcomes['1D'].maxAdverseExcursion).toBe(-5);
			expect(mockGetKlines).not.toHaveBeenCalled();
			const [requestUrl] = mockFetch.mock.calls[0];
			expect(new URL(requestUrl).searchParams.get('interval')).toBe('1h');

			const metrics = await SignalOutcomeService.getMetricsSummary();
			expect(metrics.exchangeBreakdown.BATS.evaluated).toBe(1);
			expect(metrics.providerBreakdown['twelve-data'].evaluated).toBe(1);
		});

		it('retries transient market data failures and retains pending status with attempts incremented', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-transient-retry';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-transient',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			mockGetKlines.mockRejectedValue(new Error('Binance 503: Service Unavailable'));

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('pending');
			expect(updated.outcomes['1h'].attempts).toBe(1);
			expect(updated.outcomes['1h'].lastAttemptAt).toBeDefined();
			expect(updated.outcomes['1h'].lastError).toBe('binance_unavailable');
			expect(updated.outcomeEvaluated).toBe(false);
		});

		it('marks outcome unavailable when max retry attempts budget is exhausted', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-retry-exhausted';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-exhausted',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
							attempts: 2,
						},
					},
				}],
			]));

			mockGetKlines.mockRejectedValue(new Error('Binance 503: Service Unavailable'));

			await SignalOutcomeService.evaluatePendingOutcomes({ maxRetryAttempts: 3 });

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('unavailable');
			expect(updated.outcomes['1h'].attempts).toBe(3);
			expect(updated.outcomes['1h'].retryExhausted).toBe(true);
			expect(updated.outcomes['1h'].reason).toBe('binance_unavailable');
			expect(updated.outcomeEvaluated).toBe(true);
		});

		it('marks outcome unavailable immediately on structural errors without retrying', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-structural-error';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-structural',
					source: 'news-monitor',
					symbol: 'INVALID',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			mockGetKlines.mockRejectedValue(new Error('Binance 400: Invalid symbol'));

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('unavailable');
			expect(updated.outcomes['1h'].reason).toBe('binance_invalid_symbol');
			expect(updated.outcomeEvaluated).toBe(true);
		});

		it('classifies Binance sweep getKlines 451 as market_data_region_blocked and keeps outcome pending', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-region-block-sweep';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-region-block-sweep',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			const err = new Error('Service unavailable from restricted location');
			err.code = 451;
			mockGetKlines.mockRejectedValue(err);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].reason).toBe('market_data_region_blocked');
			// region-blocked is treated as transient — outcome stays pending, not unavailable
			expect(updated.outcomes['1h'].status).toBe('pending');

			const status = SignalOutcomeService.getWorkerStatus();
			expect(status.lastRunRegionBlockedCount).toBeGreaterThanOrEqual(1);
		});

		it('backfills missing entry price during sweep for pending_entry_price signals', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'test-backfill-entry';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-backfill',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: null,
					eligibilityState: 'pending_entry_price',
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// First call for entry price (getKlines near signal time) or getAvgPrice
			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '52000', '49000', '51000'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.price).toBe(50000);
			expect(updated.entryPriceSource).toBe('binance');
			expect(updated.eligibilityState).toBe('supported_provider');
			expect(updated.outcomes['1h'].status).toBe('evaluated');
			expect(updated.outcomes['1h'].price).toBe(51000);
			expect(updated.outcomes['1h'].return).toBe(2);
		});

		it('stores late-resolved prices in tradablePrice when resolved at or after tradableAt for closed-session equity', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const tradableAtDate = new Date(Date.now() - 1 * 60 * 60 * 1000);
			const mockDocId = 'test-equity-late-resolved';

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-equity-late',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: null,
					observedPrice: null,
					tradablePrice: null,
					sessionContext: 'after_hours',
					tradableAt: tradableAtDate.toISOString(),
					eligibilityState: 'pending_entry_price',
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '52000', '49000', '51000'],
			]);

			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.price).toBe(50000);
			expect(updated.tradablePrice).toBe(50000);
			expect(updated.observedPrice).toBeNull();
		});

		it('enforces sweep max duration budget on slow or hanging getKlines requests', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const outcomes = {
				'1h': {
					status: 'pending',
					targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
				},
			};

			const mockDocId = 'test-doc-slow-kline';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-slow',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes,
				}],
			]));

			// Mock getKlines to hang / take 500ms
			mockGetKlines.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 500)));

			const startTime = Date.now();
			await SignalOutcomeService.evaluatePendingOutcomes({ maxDurationMs: 50 });
			const duration = Date.now() - startTime;

			// Should finish rapidly (bounded by 50ms budget), NOT waiting 500ms
			expect(duration).toBeLessThan(300);

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			// Outcome should remain pending (fail-open state preserved)
			expect(updated.outcomes['1h'].status).toBe('pending');
			expect(updated.outcomeEvaluated).toBe(false);
		});

		it('re-checks deadline before each window request and halts without starting further requests', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 5 * 60 * 60 * 1000);
			const outcomes = {
				'1h': {
					status: 'pending',
					targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
				},
				'4h': {
					status: 'pending',
					targetTime: new Date(receivedAtDate.getTime() + 4 * 60 * 60 * 1000).toISOString(),
				},
			};

			const mockDocId = 'test-doc-multi-win';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-multi-win',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes,
				}],
			]));

			// Mock getKlines to take 80ms for 1h window
			mockGetKlines.mockImplementation(() => new Promise((resolve) => setTimeout(() => {
				resolve([[receivedAtDate.getTime(), '50000', '52000', '49000', '51000']]);
			}, 80)));

			await SignalOutcomeService.evaluatePendingOutcomes({ maxDurationMs: 50 });

			// Because maxDurationMs is 50ms, before or during 1h window processing, budget is exhausted
			// getKlines should not be called more than once (or 0 times if budget expired before call)
			expect(mockGetKlines.mock.calls.length).toBeLessThanOrEqual(1);

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated.outcomes['4h'].status).toBe('pending');
		});
	});

	describe('getMetricsSummary()', () => {
		it('returns "No measurements found" when snapshot is empty', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).toBe('No measurements found');
		});

		it('computes correct aggregate metrics and coverage metadata when evaluated outcomes exist', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const mockDocId = 'evaluated-doc-1';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date()),
					requestId: 'req-3',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					score: 0.8,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: new Date().toISOString(),
							price: 51000,
							return: 2.0,
							maxFavorableExcursion: 3.0,
							maxAdverseExcursion: -1.0,
						},
						'4h': {
							status: 'pending',
							targetTime: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).not.toBe('No measurements found');
			expect(res.totalSignalsReceived).toBe(1);
			expect(res.totalSignalsEligible).toBe(1);
			expect(res.totalSignalsEvaluated).toBe(1);
			expect(res.windows['1h']).toBeDefined();
			expect(res.windows['1h'].hitRatePercent).toBe(100);
			expect(res.windows['1h'].targetHitRatePercent).toBe(0);
			expect(res.windows['1h'].stopHitRatePercent).toBe(0);
			expect(res.windows['1h'].averageReturnPercent).toBe(2);
			expect(res.windows['1h'].averageMfePercent).toBe(3);
			expect(res.windows['1h'].averageMaePercent).toBe(-1);
			expect(res.drawdownProxy.averageMaxAdverseExcursionPercent).toBe(-1);
			expect(res.exchangeBreakdown.BINANCE).toBeDefined();
			expect(res.exchangeBreakdown.BINANCE.received).toBe(1);
			expect(res.exchangeBreakdown.BINANCE.evaluated).toBe(1);
		});

		it('computes targetHitRatePercent, stopHitRatePercent, and expectancyR for evaluated barrier outcomes', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['doc-tp', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-1',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					stop: 48000,
					target: 54000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 54000,
							return: 8.0,
							rMultiple: 2.0,
							firstHit: 'target',
							targetHit: true,
							stopHit: false,
							maxFavorableExcursion: 8.0,
							maxAdverseExcursion: -1.0,
						},
					},
				}],
				['doc-sl', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-2',
					source: 'market-scanner',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 3000,
					stop: 2900,
					target: 3300,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 2900,
							return: -3.3333,
							rMultiple: -1.0,
							firstHit: 'stop',
							targetHit: false,
							stopHit: true,
							maxFavorableExcursion: 1.0,
							maxAdverseExcursion: -3.3333,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res.totalSignalsEvaluated).toBe(2);
			expect(res.windows['1h'].targetHitRatePercent).toBe(50);
			expect(res.windows['1h'].stopHitRatePercent).toBe(50);
			expect(res.windows['1h'].expectancyR).toBe(0.5); // (2.0 + (-1.0)) / 2 = 0.5
			expect(res.targetHitRatePercent).toBe(50);
			expect(res.stopHitRatePercent).toBe(50);
			expect(res.expectancyR).toBe(0.5);
		});

		it('excludes barrierless outcomes from target and stop hit-rate denominators in mixed populations', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['doc-barrier-target', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-tp',
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					stop: 48000,
					target: 54000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 54000,
							return: 8.0,
							rMultiple: 2.0,
							firstHit: 'target',
							targetHit: true,
							stopHit: false,
							maxFavorableExcursion: 8.0,
							maxAdverseExcursion: -1.0,
						},
					},
				}],
				['doc-stop-only', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-sl',
					source: 'expanded-analysis',
					symbol: 'SOLUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					price: 200,
					stop: 210,
					target: null,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 190,
							return: -5.0,
							firstHit: null,
							targetHit: false,
							stopHit: false, // stop never crossed within window; no firstHit recorded
							maxFavorableExcursion: 2.0,
							maxAdverseExcursion: -5.0,
						},
					},
				}],
				['doc-barrierless', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-bare',
					source: 'news-monitor',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 3000,
					stop: null,
					target: null,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 3060,
							return: 2.0,
							firstHit: null,
							targetHit: false,
							stopHit: false,
							maxFavorableExcursion: 3.0,
							maxAdverseExcursion: -1.0,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res.totalSignalsEvaluated).toBe(3);
			// Window-level: only barrier-configured outcomes are denominator-eligible
			expect(res.windows['1h'].totalSignals).toBe(3);
			expect(res.windows['1h'].hitRatePercent).toBe(66.67); // return > 0 for 2 of 3 (barrierless doc also has return 2.0)
			expect(res.windows['1h'].targetEligibleWindows).toBe(1);
			expect(res.windows['1h'].stopEligibleWindows).toBe(2);
			expect(res.windows['1h'].targetHitRatePercent).toBe(100); // 1/1 eligible
		 expect(res.windows['1h'].stopHitRatePercent).toBe(0); // 0/2 eligible
			expect(res.windows['1h'].expectancyR).toBe(2.0); // rCount stays 1 (only doc with rMultiple)
			expect(res.windows['1h'].expectancySampleCount).toBe(1);
			// Overall: eligible denominators exclude barrierless windows
			expect(res.targetHitRatePercent).toBe(100); // 1/1 target-eligible
			expect(res.stopHitRatePercent).toBe(0); // 0/2 stop-eligible
			expect(res.expectancyR).toBe(2.0);
		});

		it('reports non-Binance and missing-entry signals with explicit coverage metadata instead of "No measurements found"', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['doc-bats', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-bats',
					source: 'alert',
					symbol: 'AAPL',
					exchange: 'BATS',
					side: 'BUY',
					price: 150,
					eligibilityState: 'unsupported_exchange',
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'unavailable', reason: 'unsupported_exchange' },
					},
				}],
				['doc-spcfd', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-spcfd',
					source: 'alert',
					symbol: 'SPX',
					exchange: 'SPCFD',
					side: 'BUY',
					price: 4500,
					eligibilityState: 'unsupported_exchange',
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'unavailable', reason: 'unsupported_exchange' },
					},
				}],
				['doc-noprice', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-noprice',
					source: 'alert',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: null,
					eligibilityState: 'missing_entry_price',
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'unavailable', reason: 'missing_entry_price' },
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).not.toBe('No measurements found');
			expect(res.totalSignalsReceived).toBe(3);
			expect(res.totalSignalsEvaluated).toBe(0);
			expect(res.totalSignalsUnavailable).toBe(3);
			expect(res.coveragePercent).toBe(0);
			expect(res.exchangeBreakdown.BATS.received).toBe(1);
			expect(res.exchangeBreakdown.SPCFD.received).toBe(1);
			expect(res.exchangeBreakdown.BINANCE.received).toBe(1);
			expect(res.eligibilityBreakdown.unsupported_exchange).toBe(2);
			expect(res.eligibilityBreakdown.missing_entry_price).toBe(1);
		});

		it('tracks entryPriceSourceBreakdown across MCP, Binance, Twelve Data, and missing sources', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['doc-mcp', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-mcp',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 65000,
					entryPriceSource: 'tradingview-mcp',
					eligibilityState: 'supported_provider',
					outcomeEvaluated: false,
					outcomes: {},
				}],
				['doc-binance', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-binance',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 3500,
					entryPriceSource: 'binance',
					eligibilityState: 'supported_provider',
					outcomeEvaluated: false,
					outcomes: {},
				}],
				['doc-twelve', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-twelve',
					symbol: 'AAPL',
					exchange: 'NASDAQ',
					side: 'BUY',
					price: 180,
					entryPriceSource: 'twelve-data',
					eligibilityState: 'supported_provider',
					outcomeEvaluated: false,
					outcomes: {},
				}],
				['doc-none', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-none',
					symbol: 'SOLUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: null,
					entryPriceSource: null,
					eligibilityState: 'missing_entry_price',
					outcomeEvaluated: true,
					outcomes: {},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).not.toBe('No measurements found');
			expect(res.entryPriceSourceBreakdown).toEqual({
				'tradingview-mcp': 1,
				'binance': 1,
				'twelve-data': 1,
				'none': 1,
			});
		});

		it('reconciles observed 54-alert mix fixture with exact exchange breakdown', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map();

			// 18 Binance signals
			for (let i = 1; i <= 18; i++) {
				map.set(`binance-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: `req-binance-${i}`,
					source: 'alert',
					symbol: `CRYPTO${i}USDT`,
					exchange: 'BINANCE',
					side: 'BUY',
					price: 100 + i,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 105 + i,
							return: 5.0,
							maxFavorableExcursion: 6.0,
							maxAdverseExcursion: -1.0,
						},
					},
				});
			}

			// 33 BATS signals
			for (let i = 1; i <= 33; i++) {
				map.set(`bats-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: `req-bats-${i}`,
					source: 'alert',
					symbol: `STOCK${i}`,
					exchange: 'BATS',
					side: 'BUY',
					price: 50 + i,
					eligibilityState: 'unsupported_exchange',
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'unavailable', reason: 'unsupported_exchange' },
					},
				});
			}

			// 1 SPCFD signal
			map.set('spcfd-1', {
				receivedAt: admin.firestore.Timestamp.fromDate(now),
				requestId: 'req-spcfd-1',
				source: 'alert',
				symbol: 'SPX',
				exchange: 'SPCFD',
				side: 'BUY',
				price: 5000,
				eligibilityState: 'unsupported_exchange',
				outcomeEvaluated: true,
				outcomes: {
					'1h': { status: 'unavailable', reason: 'unsupported_exchange' },
				},
			});

			// 2 UNKNOWN / unparseable signals
			for (let i = 1; i <= 2; i++) {
				map.set(`unknown-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: `req-unknown-${i}`,
					source: 'alert',
					symbol: 'UNKNOWN',
					exchange: 'UNKNOWN',
					side: 'BUY',
					price: null,
					eligibilityState: 'unparseable_symbol',
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'unavailable', reason: 'unparseable_symbol' },
					},
				});
			}

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).not.toBe('No measurements found');
			expect(res.totalSignalsReceived).toBe(54);
			expect(res.totalSignalsEligible).toBe(18);
			expect(res.totalSignalsEvaluated).toBe(18);
			expect(res.totalSignalsUnavailable).toBe(36);
			expect(res.coveragePercent).toBe(33.33);

			expect(res.exchangeBreakdown.BINANCE.received).toBe(18);
			expect(res.exchangeBreakdown.BINANCE.eligible).toBe(18);
			expect(res.exchangeBreakdown.BINANCE.evaluated).toBe(18);

			expect(res.exchangeBreakdown.BATS.received).toBe(33);
			expect(res.exchangeBreakdown.BATS.eligible).toBe(0);
			expect(res.exchangeBreakdown.BATS.unavailable).toBe(33);

			expect(res.exchangeBreakdown.SPCFD.received).toBe(1);
			expect(res.exchangeBreakdown.SPCFD.eligible).toBe(0);

			expect(res.exchangeBreakdown.UNKNOWN.received).toBe(2);
			expect(res.exchangeBreakdown.UNKNOWN.eligible).toBe(0);

			expect(res.eligibilityBreakdown.supported_provider).toBe(18);
			expect(res.eligibilityBreakdown.unsupported_exchange).toBe(34); // 33 BATS + 1 SPCFD
			expect(res.eligibilityBreakdown.unparseable_symbol).toBe(2);
		});

		it('identifies false positive candidates using absolute score for both bullish and bearish signals', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map([
				['sig-bullish-bad', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-bullish',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					score: 0.85,
					price: 60000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 58000,
							return: -3.33,
							maxAdverseExcursion: -4.0,
							maxFavorableExcursion: 0.5,
							targetHit: false,
							stopHit: true,
							rMultiple: -1.0,
							evaluationDurationMs: 120,
						},
					},
				}],
				['sig-bearish-bad', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-bearish',
					source: 'alert',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					score: -0.85,
					price: 3000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 3150,
							return: -5.0,
							maxAdverseExcursion: -6.0,
							maxFavorableExcursion: 0.2,
							targetHit: false,
							stopHit: true,
							rMultiple: -1.0,
							evaluationDurationMs: 110,
						},
					},
				}],
			]);

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).not.toBe('No measurements found');
			expect(res.falsePositiveCandidates).toHaveLength(2);
			expect(res.falsePositiveCandidates).toEqual(expect.arrayContaining([
				expect.objectContaining({ symbol: 'BTCUSDT', score: 0.85, side: 'BUY', confidence: 0.85 }),
				expect.objectContaining({ symbol: 'ETHUSDT', score: -0.85, side: 'SELL', confidence: 0.85 }),
			]));
		});

		it('drops sign-coherence mismatches and null-score candidates from false-positive list', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
			const now = new Date();
			const map = new Map([
				['sign-mismatch-buy', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-sign-mismatch-buy',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					score: -0.85,
					price: 60000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 58000,
							return: -3.33,
							maxAdverseExcursion: -4.0,
							targetHit: false,
							stopHit: true,
							rMultiple: -1.0,
						},
					},
				}],
				['null-score', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-null-score',
					source: 'alert',
					symbol: 'SOLUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 100,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 95,
							return: -5.0,
							maxAdverseExcursion: -6.0,
							targetHit: false,
							stopHit: true,
							rMultiple: -1.0,
						},
					},
				}],
				['aligned-bearish', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-aligned-bearish',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					score: -0.9,
					price: 60000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 62000,
							return: -3.33,
							maxAdverseExcursion: -4.0,
							targetHit: false,
							stopHit: true,
							rMultiple: -1.0,
						},
					},
				}],
			]);

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).not.toBe('No measurements found');
			expect(res.falsePositiveCandidates).toHaveLength(1);
			expect(res.falsePositiveCandidates[0]).toEqual(expect.objectContaining({
				symbol: 'BTCUSDT',
				side: 'SELL',
				score: -0.9,
				confidence: 0.9,
			}));
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sign-coherence mismatch'));
			warnSpy.mockRestore();
		});

		it('preserves legacy unmigrated SELL records with positive scores for backward compatibility', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map([
				['legacy-unsigned-sell', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-legacy-unsigned-sell',
					source: 'news-monitor',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					score: 0.85,
					price: 3000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 3150,
							return: -5.0,
							maxAdverseExcursion: -6.0,
							targetHit: false,
							stopHit: true,
							rMultiple: -1.0,
						},
					},
				}],
			]);

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			const res = await SignalOutcomeService.getMetricsSummary();
			expect(res).not.toBe('No measurements found');
			expect(res.falsePositiveCandidates).toHaveLength(1);
			expect(res.falsePositiveCandidates[0]).toEqual(expect.objectContaining({
				symbol: 'ETHUSDT',
				side: 'SELL',
				score: 0.85,
				confidence: 0.85,
			}));
		});

		it('splits window stats by side and setup type with same metric shape as parent window', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['buy-tp', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-buy-tp',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					setupType: 'trend_continuation',
					price: 50000,
					stop: 48000,
					target: 54000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 54000,
							return: 8.0,
							rMultiple: 2.0,
							firstHit: 'target',
							targetHit: true,
							stopHit: false,
							maxFavorableExcursion: 8.0,
							maxAdverseExcursion: -1.0,
						},
					},
				}],
				['buy-sl', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-buy-sl',
					source: 'alert',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					setupType: 'trend_continuation',
					price: 3000,
					stop: 2900,
					target: 3300,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 2900,
							return: -3.3333,
							rMultiple: -1.0,
							firstHit: 'stop',
							targetHit: false,
							stopHit: true,
							maxFavorableExcursion: 1.0,
							maxAdverseExcursion: -3.3333,
						},
					},
				}],
				['sell-tp', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-sell-tp',
					source: 'alert',
					symbol: 'SOLUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					setupType: 'reversal',
					price: 200,
					stop: 210,
					target: 180,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 180,
							return: 10.0,
							rMultiple: 2.0,
							firstHit: 'target',
							targetHit: true,
							stopHit: false,
							maxFavorableExcursion: 10.0,
							maxAdverseExcursion: -0.5,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();

			const win = res.windows['1h'];
			expect(win).toBeDefined();
			expect(win.totalSignals).toBe(3);

			// bySide: BUY has 2 evaluated, SELL has 1 evaluated
			expect(win.bySide).toBeDefined();
			expect(win.bySide.BUY).toBeDefined();
			expect(win.bySide.SELL).toBeDefined();
			expect(win.bySide.BUY.totalSignals).toBe(2);
			expect(win.bySide.SELL.totalSignals).toBe(1);
			expect(win.bySide.BUY.hitRatePercent).toBe(50); // 1 of 2 BUY hit target
			expect(win.bySide.SELL.hitRatePercent).toBe(100); // 1 of 1 SELL hit target
			expect(win.bySide.BUY.expectancyR).toBe(0.5); // (2.0 + (-1.0)) / 2
			expect(win.bySide.SELL.expectancyR).toBe(2.0);
			expect(win.bySide.BUY.targetHitRatePercent).toBe(50);
			expect(win.bySide.SELL.targetHitRatePercent).toBe(100);

			// bySetupType: trend_continuation has 2 evaluated, reversal has 1
			expect(win.bySetupType).toBeDefined();
			expect(win.bySetupType.trend_continuation).toBeDefined();
			expect(win.bySetupType.reversal).toBeDefined();
			expect(win.bySetupType.trend_continuation.totalSignals).toBe(2);
			expect(win.bySetupType.reversal.totalSignals).toBe(1);
			expect(win.bySetupType.trend_continuation.hitRatePercent).toBe(50);
			expect(win.bySetupType.reversal.hitRatePercent).toBe(100);

			// Existing top-level windowStats shape unchanged (still has the parent metrics)
			expect(win.hitRatePercent).toBeDefined();
			expect(win.expectancyR).toBeDefined();
			expect(win.averageReturnPercent).toBeDefined();
			expect(win.averageMfePercent).toBeDefined();
			expect(win.averageMaePercent).toBeDefined();
			expect(win.maxAdverseExcursionPercent).toBeDefined();
		});

		it('computes win rate, avg RRR, and avg return in bySetupType when riskRewardRatio is present (GH-832)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['breakout-win', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-bo-win',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					setupType: 'breakout',
					riskRewardRatio: 2.0,
					price: 50000,
					stop: 48000,
					target: 54000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 54000,
							return: 8.0,
							rMultiple: 2.0,
							firstHit: 'target',
							targetHit: true,
							stopHit: false,
							maxFavorableExcursion: 8.0,
							maxAdverseExcursion: -1.0,
						},
					},
				}],
				['breakout-loss', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-bo-loss',
					source: 'alert',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					setupType: 'breakout',
					riskRewardRatio: 3.0,
					price: 3000,
					stop: 2900,
					target: 3300,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 2900,
							return: -3.3333,
							rMultiple: -1.0,
							firstHit: 'stop',
							targetHit: false,
							stopHit: true,
							maxFavorableExcursion: 1.0,
							maxAdverseExcursion: -3.3333,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			const boStats = res.windows['1h'].bySetupType.breakout;
			expect(boStats).toBeDefined();
			expect(boStats.totalSignals).toBe(2);
			expect(boStats.hitRatePercent).toBe(50);
			expect(boStats.averageRiskRewardRatio).toBe(2.5);
			expect(boStats.avgRrr).toBe(2.5);
			expect(boStats.averageReturnPercent).toBe(2.3334);
		});

		it('omits empty bySide and bySetupType buckets when only one side or one setupType has signals', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['only-buy', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-only-buy',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					setupType: 'breakout',
					price: 50000,
					stop: 48000,
					target: 54000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 54000,
							return: 8.0,
							rMultiple: 2.0,
							firstHit: 'target',
							targetHit: true,
							stopHit: false,
							maxFavorableExcursion: 8.0,
							maxAdverseExcursion: -1.0,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			const win = res.windows['1h'];
			expect(win).toBeDefined();
			// BUY side present, SELL side omitted
			expect(win.bySide.BUY).toBeDefined();
			expect(win.bySide.SELL).toBeUndefined();
			// breakout setup present (only one)
			expect(win.bySetupType.breakout).toBeDefined();
		});

		it('omits bySide and bySetupType when no signals have setupType metadata', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['no-setup', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-no-setup',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					// no setupType
					price: 50000,
					stop: 48000,
					target: 54000,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							targetTime: now.toISOString(),
							price: 54000,
							return: 8.0,
							rMultiple: 2.0,
							firstHit: 'target',
							targetHit: true,
							stopHit: false,
							maxFavorableExcursion: 8.0,
							maxAdverseExcursion: -1.0,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.getMetricsSummary();
			const win = res.windows['1h'];
			expect(win).toBeDefined();
			expect(win.bySide).toBeDefined();
			expect(win.bySide.BUY).toBeDefined();
			// No setupType anywhere → bySetupType omitted
			expect(win.bySetupType).toBeUndefined();
		});
	});

	describe('summarizeOutcomes()', () => {
		it('returns only the currently configured windows while preserving legacy outcome data', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WINDOWS = '5m';

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['custom-summary', {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date()),
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					price: 50000,
					side: 'BUY',
					outcomeEvaluated: true,
					outcomes: {
						'5m': { status: 'evaluated', return: 1, maxFavorableExcursion: 2, maxAdverseExcursion: -1 },
						'1h': { status: 'evaluated', return: 9, maxFavorableExcursion: 10, maxAdverseExcursion: -2 },
					},
				}],
			]));

			const summary = await SignalOutcomeService.summarizeOutcomes();

			expect(Object.keys(summary.windows)).toEqual(['5m']);
			expect(summary.windows['5m'].averageReturnPercent).toBe(1);
			expect(summary.expectancyR).toBeNull();
		});

		it('reports trader-plan hit rate and average R separately from bot metrics', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['plan-win', { receivedAt: admin.firestore.Timestamp.fromDate(new Date()), symbol: 'BTCUSDT', exchange: 'BINANCE', price: 100, side: 'SELL', outcomeEvaluated: true, traderIntent: { side: 'BUY', entry: 100, target: 110, invalidation: 95, horizon: '1h' }, outcomes: { '1h': { status: 'evaluated', return: -1, maxFavorableExcursion: 1, maxAdverseExcursion: -2, traderPlanOutcome: { targetHit: true, rMultiple: 2 } } } }],
				['plan-loss', { receivedAt: admin.firestore.Timestamp.fromDate(new Date()), symbol: 'ETHUSDT', exchange: 'BINANCE', price: 100, side: 'BUY', outcomeEvaluated: true, traderIntent: { side: 'SELL', entry: 100, target: 90, invalidation: 105, horizon: '1h' }, outcomes: { '1h': { status: 'evaluated', return: 1, maxFavorableExcursion: 2, maxAdverseExcursion: -1, traderPlanOutcome: { targetHit: false, rMultiple: -1 } } } }],
			]));

			const summary = await SignalOutcomeService.summarizeOutcomes();
			expect(summary.byTraderPlan).toEqual({ samples: 2, hitRatePercent: 50, averageRMultiple: 0.5 });
		});

		it('throws STORAGE_UNAVAILABLE when Firestore is unavailable', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const origGetFirestore = AlertStorageService.getFirestore;
			AlertStorageService.getFirestore = () => null;

			try {
				await expect(SignalOutcomeService.summarizeOutcomes())
					.rejects.toMatchObject({
						code: 'STORAGE_UNAVAILABLE',
					});
			} finally {
				AlertStorageService.getFirestore = origGetFirestore;
			}
		});

		it('returns typed empty summary object when snapshot is empty', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const res = await SignalOutcomeService.summarizeOutcomes();
			expect(res).toEqual({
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
				byTraderPlan: { samples: 0, hitRatePercent: 0, averageRMultiple: null },
				populationNote: 'No outcome measurements found for the requested criteria.',
				exchangeBreakdown: {},
				providerBreakdown: {},
				entryPriceSourceBreakdown: {},
				eligibilityBreakdown: {},
				bySession: {},
				barrierSourceBreakdown: {
					derived: { received: 0, eligible: 0, targetEligible: 0, stopEligible: 0, targetHits: 0, stopHits: 0, targetHitRatePercent: 0, stopHitRatePercent: 0 },
					marketContext: { received: 0, eligible: 0, targetEligible: 0, stopEligible: 0, targetHits: 0, stopHits: 0, targetHitRatePercent: 0, stopHitRatePercent: 0 },
					none: { received: 0, eligible: 0, targetEligible: 0, stopEligible: 0, targetHits: 0, stopHits: 0, targetHitRatePercent: 0, stopHitRatePercent: 0 },
				},
				windows: {},
				drawdownProxy: {
					averageMaxAdverseExcursionPercent: 0,
					absoluteMaxAdverseExcursionPercent: 0,
				},
				falsePositiveCandidatesCount: 0,
				falsePositiveCandidates: [],
				reactions: {
					total: 0,
					approve: 0,
					reject: 0,
					approveRate: 0,
					weightedScore: null,
				},
				latencyCostMetadata: {
					averageProcessingTimeMs: null,
					tokenUsage: {
						inputTokens: 0,
						outputTokens: 0,
						totalCost: 0,
						pricing: {
							unknownModelPricing: false,
							unknownModels: [],
						},
					},
				},
				cooccurrence: {
					window: '1D',
					bucketMinutes: 5,
					minSamplesApplied: 20,
					overallHitRate: null,
					topPairs: [],
				},
			});
		});

		it('returns typed empty summary object when filters match no documents', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['doc-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date()),
					requestId: 'req-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: 2.0, maxFavorableExcursion: 2.0, maxAdverseExcursion: -0.5 },
					},
				}],
			]));

			const res = await SignalOutcomeService.summarizeOutcomes({ symbol: 'SOLUSDT' });
			expect(res.available).toBe(false);
			expect(res.totalSignalsReceived).toBe(0);

			const res1h = await SignalOutcomeService.summarizeOutcomes({ symbol: 'SOLUSDT', window: '1h' });
			expect(res1h.cooccurrence.window).toBe('1h');
		});

		it('filters outcomes by symbol, exchange, status, window, and date range', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map([
				['doc-btc', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-btc',
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					score: 0.8,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 2.5,
							targetHit: true,
							stopHit: false,
							rMultiple: 2.0,
							maxFavorableExcursion: 4.0,
							maxAdverseExcursion: -0.5,
						},
					},
					tokenUsage: { inputTokens: 200, outputTokens: 100, totalCost: 0.0001 },
					processingTimeMs: 250,
				}],
				['doc-eth', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-eth',
					source: 'news-monitor',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'SELL',
					price: 3000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: -1.5,
							targetHit: false,
							stopHit: true,
							rMultiple: -1.0,
							maxFavorableExcursion: 0.2,
							maxAdverseExcursion: -2.0,
						},
					},
				}],
			]);

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			// Filter by symbol
			const btcRes = await SignalOutcomeService.summarizeOutcomes({ symbol: 'BINANCE:BTCUSDT' });
			expect(btcRes.available).toBe(true);
			expect(btcRes.totalSignalsReceived).toBe(1);
			expect(btcRes.totalSignalsEvaluated).toBe(1);
			expect(btcRes.windows['1h'].hitRatePercent).toBe(100);
			expect(btcRes.windows['1h'].targetHitRatePercent).toBe(100);
			expect(btcRes.windows['1h'].expectancyR).toBe(2);
			expect(btcRes.latencyCostMetadata.averageProcessingTimeMs).toBe(250);
			expect(btcRes.latencyCostMetadata.tokenUsage.totalCost).toBe(0.0001);

			// Summary over all
			const allRes = await SignalOutcomeService.summarizeOutcomes();
			expect(allRes.available).toBe(true);
			expect(allRes.totalSignalsReceived).toBe(2);
			expect(allRes.totalSignalsEvaluated).toBe(2);
			expect(allRes.windows['1h'].totalSignals).toBe(2);
			expect(allRes.windows['1h'].hitRatePercent).toBe(50);
			expect(allRes.bySession).toBeDefined();
			expect(allRes.bySession.BTCUSDT).toEqual({ regular: 0, pre: 0, post: 0, closed: 0, total: 1 });
			expect(allRes.bySession.ETHUSDT).toEqual({ regular: 0, pre: 0, post: 0, closed: 0, total: 1 });
			expect(allRes.cooccurrence).toEqual(expect.objectContaining({
				bucketMinutes: 5,
				minSamplesApplied: 20,
				topPairs: [],
			}));
		});

		it('includes cooccurrence.topPairs capped at 5 pairs in summarizeOutcomes() and serves getOutcomesCooccurrence()', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const baseMs = Date.now() - 2 * 60 * 60 * 1000;
			const map = new Map();
			// Create 6 distinct source pairs with 20 aligned buckets each so 6 pairs qualify and topPairs caps at 5.
			const sources = ['src-a', 'src-b', 'src-c', 'src-d']; // C(4,2) = 6 pairs
			for (let bucket = 0; bucket < 20; bucket += 1) {
				const bucketTime = new Date(baseMs + bucket * 5 * 60 * 1000);
				for (const src of sources) {
					map.set(`cooc-${bucket}-${src}`, {
						receivedAt: admin.firestore.Timestamp.fromDate(bucketTime),
						requestId: `req-${bucket}-${src}`,
						source: src,
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						side: 'BUY',
						price: 50000,
						outcomeEvaluated: true,
						outcomes: {
							'1D': { status: 'evaluated', return: 2.0, maxFavorableExcursion: 3.0, maxAdverseExcursion: -0.5 },
						},
					});
				}
			}
			// Add 20 losing standalone signals so overallHitRate < 1 and lift > 1
			for (let i = 0; i < 20; i += 1) {
				map.set(`cooc-loss-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date(baseMs - (i + 1) * 10 * 60 * 1000)),
					requestId: `req-loss-${i}`,
					source: 'solo-loss',
					symbol: `SOL${i}USDT`,
					exchange: 'BINANCE',
					side: 'SELL',
					price: 100,
					outcomeEvaluated: true,
					outcomes: {
						'1D': { status: 'evaluated', return: -2.0, maxFavorableExcursion: 0.1, maxAdverseExcursion: -2.0 },
					},
				});
			}

			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			const summary = await SignalOutcomeService.summarizeOutcomes({ window: '1D' });
			expect(summary.cooccurrence.topPairs).toHaveLength(5);
			expect(summary.cooccurrence.minSamplesApplied).toBe(20);
			expect(summary.cooccurrence.topPairs[0].sampleCount).toBe(20);
			expect(summary.cooccurrence.topPairs[0].lift).toBeGreaterThan(1);

			const full = await SignalOutcomeService.getOutcomesCooccurrence({ window: '1D', minSamples: 20, limit: 10 });
			expect(full.cooccurrence).toHaveLength(6);
		});

		it('collects matching records beyond the initial slice when filters are applied (GH-715)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map();
			// 600 non-matching (ETH) docs precede the matching BTC docs
			for (let i = 0; i < 600; i += 1) {
				map.set(`doc-eth-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: `req-eth-${i}`,
					source: 'market-scanner',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 3000,
					score: 0.7,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: -0.5, maxAdverseExcursion: -0.5 },
					},
				});
			}
			// 5 matching (BTC) docs sit beyond the default 100-doc page slice
			for (let i = 0; i < 5; i += 1) {
				map.set(`doc-btc-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: `req-btc-${i}`,
					source: 'market-scanner',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					score: 0.8,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: 1.0, maxAdverseExcursion: -0.1 },
					},
				});
			}
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			// With a small requested limit (50), filter-before-limit must continue scanning
			// past the first batch (100 docs) to surface the 5 BTC matches sitting beyond it
			const res = await SignalOutcomeService.summarizeOutcomes({ symbol: 'BTCUSDT', limit: 50 });
			expect(res.available).toBe(true);
			expect(res.totalSignalsReceived).toBe(5);
			expect(res.totalSignalsEvaluated).toBe(5);
			expect(res.windows['1h'].totalSignals).toBe(5);
		});

		it('scopes window aggregation to the requested window filter (GH-715)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map([
				['doc-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					score: 0.7,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: 1.0, maxAdverseExcursion: -0.1 },
						'4h': { status: 'evaluated', return: -3.0, maxAdverseExcursion: -4.0 },
						'1D': { status: 'evaluated', return: 5.0, maxAdverseExcursion: -1.0 },
					},
				}],
				['doc-2', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-2',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 51000,
					score: 0.7,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: -2.0, maxAdverseExcursion: -2.5 },
						'4h': { status: 'evaluated', return: 4.0, maxAdverseExcursion: -0.5 },
						'1D': { status: 'evaluated', return: -1.0, maxAdverseExcursion: -1.5 },
					},
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			const res = await SignalOutcomeService.summarizeOutcomes({ window: '1h' });
			expect(res.available).toBe(true);
			expect(res.windows['1h'].totalSignals).toBe(2);
			// Only the 1h window should appear — 4h and 1D must not contribute
			expect(res.windows['4h']).toBeUndefined();
			expect(res.windows['1D']).toBeUndefined();
			// hitRatePercent for 1h averages {1.0, -2.0}: 50%
			expect(res.windows['1h'].hitRatePercent).toBe(50);
			expect(res.windows['1h'].averageReturnPercent).toBe(-0.5);
		});

		it('aggregates unknownModelPricing and unknownModels in latencyCostMetadata tokenUsage', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map([
				['doc-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-1',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: 1.0, maxAdverseExcursion: -0.1 },
					},
					tokenUsage: {
						inputTokens: 100,
						outputTokens: 50,
						totalCost: 0.0001,
						pricing: {
							unknownModelPricing: true,
							unknownModels: ['gemini-custom-future-model'],
						},
					},
				}],
				['doc-2', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-2',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 3000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: 0.5, maxAdverseExcursion: -0.2 },
					},
					tokenUsage: {
						inputTokens: 200,
						outputTokens: 80,
						totalCost: 0.0002,
						pricing: {
							unknownModelPricing: false,
							unknownModels: [],
						},
					},
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			const res = await SignalOutcomeService.summarizeOutcomes();
			expect(res.available).toBe(true);
			expect(res.latencyCostMetadata.tokenUsage.pricing).toEqual({
				unknownModelPricing: true,
				unknownModels: ['gemini-custom-future-model'],
			});
		});

		it('scopes status filter to the requested window when both filters are set (GH-715)', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const map = new Map([
				['doc-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					score: 0.7,
					outcomeEvaluated: false,
					outcomes: {
						'1h': { status: 'pending' },
						'4h': { status: 'evaluated', return: 1.0, maxAdverseExcursion: -0.1 },
					},
				}],
				['doc-2', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'req-2',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 51000,
					score: 0.7,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: -2.0, maxAdverseExcursion: -2.5 },
						'4h': { status: 'pending' },
					},
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, map);

			// status=pending + window=1h should match only doc-1 (doc-2 has 1h evaluated)
			const res = await SignalOutcomeService.summarizeOutcomes({ status: 'pending', window: '1h' });
			expect(res.available).toBe(true);
			// doc-1 matches {status: pending, window: 1h}; doc-2 does not
			expect(res.totalSignalsReceived).toBe(1);
			expect(res.totalSignalsPending).toBe(1);
			expect(res.totalSignalsEvaluated).toBe(0);
			// Without window scoping, the 4h evaluated outcome on doc-1 would have marked it as evaluated
		});

		it('returns empty arrays and a false truncation flag for requested breakdowns with no measurements', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const res = await SignalOutcomeService.summarizeOutcomes({ breakdown: ['symbol', 'setup'] });

			expect(res.symbolBreakdown).toEqual([]);
			expect(res.setupBreakdown).toEqual([]);
			expect(res.truncated).toBe(false);
		});

		it('groups requested breakdowns and excludes barrierless outcomes from hit-rate denominators', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			const receivedAt = admin.firestore.Timestamp.fromDate(new Date());
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['btc-breakout', {
					receivedAt,
					symbol: 'btcusdt',
					exchange: 'binance',
					setupType: 'Breakout',
					eligibilityState: 'supported_provider',
					price: 50000,
					target: 52000,
					stop: 49000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', targetHit: true, stopHit: false, maxFavorableExcursion: 1.5, maxAdverseExcursion: -0.4 },
						'4h': { status: 'evaluated', targetHit: false, stopHit: true, maxFavorableExcursion: 2.5, maxAdverseExcursion: -1.0 },
					},
				}],
				['btc-barrierless', {
					receivedAt,
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					setupType: 'breakout',
					eligibilityState: 'supported_provider',
					price: 50000,
					target: null,
					stop: 0,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', targetHit: true, stopHit: true, maxFavorableExcursion: 8, maxAdverseExcursion: -2 },
					},
				}],
				['eth-pending', {
					receivedAt,
					symbol: 'ETHUSDT',
					exchange: 'NASDAQ',
					setupType: 'mean-reversion',
					eligibilityState: 'supported_provider',
					price: 3000,
					target: 3200,
					stop: 2900,
					outcomeEvaluated: false,
					outcomes: { '1h': { status: 'pending' } },
				}],
				['unknown-symbol', {
					receivedAt,
					eligibilityState: 'missing_entry_price',
					outcomeEvaluated: false,
					outcomes: {},
				}],
			]));

			const res = await SignalOutcomeService.summarizeOutcomes({ breakdown: ['symbol', 'setup'] });
			const btc = res.symbolBreakdown.find((item) => item.symbol === 'BTCUSDT' && item.exchange === 'BINANCE');
			const breakout = res.setupBreakdown.find((item) => item.setupType === 'breakout' && item.exchange === 'BINANCE');

			expect(res.totalSignalsReceived).toBe(4);
			expect(btc).toMatchObject({ received: 2, eligible: 2, evaluated: 2, pending: 0, unavailable: 0 });
			expect(breakout).toMatchObject({ received: 2, eligible: 2, evaluated: 2, pending: 0, unavailable: 0 });
			expect(btc.targetEligibleWindows).toBe(2);
			expect(btc.stopEligibleWindows).toBe(2);
			expect(btc.targetHitRate).toBe(0.5);
			expect(btc.stopHitRate).toBe(0.5);
			expect(btc.windows['1h']).toMatchObject({
				targetEligibleWindows: 1,
				stopEligibleWindows: 1,
				targetHitRate: 1,
				stopHitRate: 0,
				averageMfePercent: 1.5,
				averageMaePercent: -0.4,
			});
			expect(res.symbolBreakdown.map((item) => item.symbol)).toEqual(['BTCUSDT', 'ETHUSDT', 'UNKNOWN']);
			expect(res.setupBreakdown.map((item) => item.setupType)).toEqual(['breakout', 'mean-reversion', 'UNKNOWN']);
			expect(res.truncated).toBe(false);
		});

		it('trims stored setupType values before the summary limit and breakdown', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			const receivedAt = admin.firestore.Timestamp.fromDate(new Date());
			const records = new Map();
			for (let index = 0; index < 100; index += 1) {
				records.set(`noise-${index}`, {
					receivedAt,
					symbol: `NOISE${index}`,
					exchange: 'BINANCE',
					setupType: 'noise',
					eligibilityState: 'supported_provider',
					price: 10,
					outcomeEvaluated: false,
					outcomes: { '1h': { status: 'pending' } },
				});
			}
			records.set('breakout-padded-match', {
				receivedAt,
				symbol: 'ETHUSDT',
				exchange: 'BINANCE',
				setupType: ' Breakout ',
				eligibilityState: 'supported_provider',
				price: 3000,
				outcomeEvaluated: true,
				outcomes: { '1h': { status: 'evaluated', targetHit: true, maxFavorableExcursion: 1.5, maxAdverseExcursion: -0.3 } },
			});
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, records);

			const res = await SignalOutcomeService.summarizeOutcomes({ setupType: 'BREAKOUT', breakdown: ['setup'], limit: 1 });

			expect(res.totalSignalsReceived).toBe(1);
			expect(res.setupBreakdown).toHaveLength(1);
			expect(res.setupBreakdown[0]).toMatchObject({ setupType: 'breakout', received: 1 });
			expect(res.symbolBreakdown).toBeUndefined();
		});

		it('caps setup buckets and reports truncation in worker status', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			SignalOutcomeService._resetForTesting();
			const receivedAt = admin.firestore.Timestamp.fromDate(new Date());
			const records = new Map();
			for (let index = 0; index < 101; index += 1) {
				records.set(`setup-${index}`, {
					receivedAt,
					symbol: `COIN${index}`,
					exchange: 'BINANCE',
					setupType: `setup-${index}`,
					eligibilityState: 'supported_provider',
					price: 10,
					outcomeEvaluated: false,
					outcomes: { '1h': { status: 'pending' } },
				});
			}
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, records);

			const res = await SignalOutcomeService.summarizeOutcomes({ breakdown: ['setup'] });
			const status = SignalOutcomeService.getWorkerStatus();

			expect(res.setupBreakdown).toHaveLength(100);
			expect(res.truncated).toBe(true);
			expect(status.breakdownBucketCap).toBe(100);
			expect(status.lastBreakdownBucketCount).toBe(100);
			expect(status.lastBreakdownTruncated).toBe(true);
			expect(status.breakdownTruncationCount).toBe(1);
		});


		it('rejects invalid groupBy values', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map());

			await expect(SignalOutcomeService.summarizeOutcomes({ groupBy: ['symbol'] }))
				.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
			await expect(SignalOutcomeService.summarizeOutcomes({ groupBy: ['setupType', 'timeframe', 'exchange'] }))
				.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		});

		it('rejects invalid compare values', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map());

			await expect(SignalOutcomeService.summarizeOutcomes({ compare: 'last30d' }))
				.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		});

		it('rejects compare combined with from/to filters', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map());

			await expect(SignalOutcomeService.summarizeOutcomes({
				compare: 'last7d',
				from: '2026-08-20T00:00:00.000Z',
			})).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		});

		it('returns 1D buckets with groupKey, count, and confidence when groupBy is supplied', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const docs = new Map();
			// 3 BTC breakouts (BUY, profitable) and 2 ETH reversals (SELL, losing)
			for (let i = 0; i < 3; i += 1) {
				docs.set(`btc-breakout-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: `req-btc-${i}`,
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					timeframe: '4h',
					setupType: 'breakout',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					score: 0.8,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 2.0,
							targetHit: true,
							stopHit: false,
							rMultiple: 1.5,
							maxFavorableExcursion: 3.0,
							maxAdverseExcursion: -0.5,
						},
					},
				});
			}
			for (let i = 0; i < 2; i += 1) {
				docs.set(`eth-reversal-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: `req-eth-${i}`,
					source: 'alert',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					timeframe: '1h',
					setupType: 'reversal',
					side: 'SELL',
					price: 3000,
					target: 3100,
					stop: 2950,
					score: 0.7,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: -1.0,
							targetHit: false,
							stopHit: true,
							rMultiple: -0.7,
							maxFavorableExcursion: 0.3,
							maxAdverseExcursion: -1.2,
						},
					},
				});
			}
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, docs);

			const res = await SignalOutcomeService.summarizeOutcomes({ groupBy: ['setupType'] });
			expect(res.available).toBe(true);
			expect(Array.isArray(res.buckets)).toBe(true);
			expect(res.buckets).toHaveLength(2);

			const breakoutBucket = res.buckets.find((b) => b.groupKey.setupType === 'breakout');
			const reversalBucket = res.buckets.find((b) => b.groupKey.setupType === 'reversal');
			expect(breakoutBucket).toBeDefined();
			expect(reversalBucket).toBeDefined();
			expect(breakoutBucket.count).toBe(3);
			expect(breakoutBucket.evaluatedCount).toBe(3);
			expect(breakoutBucket.targetHitRatePercent).toBe(100);
			expect(breakoutBucket.expectancyR).toBe(1.5);
			expect(breakoutBucket.confidence).toBe('low');
			expect(reversalBucket.count).toBe(2);
			expect(reversalBucket.stopHitRatePercent).toBe(100);
			expect(reversalBucket.expectancyR).toBe(-0.7);
		});

		it('returns 2D buckets with combined groupKey when two axes are supplied', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const docs = new Map();
			for (const setupType of ['breakout', 'reversal']) {
				for (const timeframe of ['1h', '4h']) {
					docs.set(`${setupType}-${timeframe}`, {
						receivedAt: admin.firestore.Timestamp.fromDate(now),
						requestId: `${setupType}-${timeframe}`,
						source: 'alert',
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						timeframe,
						setupType,
						side: 'BUY',
						price: 50000,
						target: 52000,
						stop: 49000,
						score: 0.8,
						outcomeEvaluated: true,
						outcomes: {
							'1h': {
								status: 'evaluated',
								return: 2.0,
								targetHit: true,
								stopHit: false,
								rMultiple: 1.5,
								maxFavorableExcursion: 3.0,
								maxAdverseExcursion: -0.5,
							},
						},
					});
				}
			}
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, docs);

			const res = await SignalOutcomeService.summarizeOutcomes({ groupBy: ['setupType', 'timeframe'] });
			expect(res.buckets).toHaveLength(4);
			for (const bucket of res.buckets) {
				expect(bucket.groupKey).toHaveProperty('setupType');
				expect(bucket.groupKey).toHaveProperty('timeframe');
				expect(bucket.count).toBe(1);
				expect(bucket.confidence).toBe('low');
			}
		});

		it('skips docs missing any required axis in groupKey', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const docs = new Map([
				['with-setup', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'with-setup',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					timeframe: '1h',
					setupType: 'breakout',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 2.0,
							targetHit: true,
							stopHit: false,
							rMultiple: 1.5,
							maxFavorableExcursion: 3.0,
							maxAdverseExcursion: -0.5,
						},
					},
				}],
				['no-setup', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'no-setup',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					timeframe: '1h',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 0.5,
							targetHit: false,
							stopHit: false,
							rMultiple: 0.2,
							maxFavorableExcursion: 1.0,
							maxAdverseExcursion: -0.3,
						},
					},
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, docs);

			const res = await SignalOutcomeService.summarizeOutcomes({ groupBy: ['setupType', 'timeframe'] });
			// Only the doc with both setupType + timeframe should appear
			expect(res.buckets).toHaveLength(1);
			expect(res.buckets[0].groupKey).toEqual({ setupType: 'breakout', timeframe: '1h' });
		});

		it('emits comparisonWindow and per-bucket delta when compare=last7d is supplied', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = Date.now();
			const recentDocs = new Map();
			for (let i = 0; i < 5; i += 1) {
				recentDocs.set(`recent-${i}`, {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date(now - 24 * 60 * 60 * 1000)),
					requestId: `recent-${i}`,
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					timeframe: '1h',
					setupType: 'breakout',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					score: 0.8,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 1.0,
							targetHit: true,
							stopHit: false,
							rMultiple: 1.0,
							maxFavorableExcursion: 2.0,
							maxAdverseExcursion: -0.4,
						},
					},
				});
			}
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, recentDocs);

			const res = await SignalOutcomeService.summarizeOutcomes({
				groupBy: ['setupType'],
				compare: 'last7d',
			});
			expect(res.comparisonWindow).toBeDefined();
			expect(res.comparisonWindow.current.from).toBeDefined();
			expect(res.comparisonWindow.baseline.from).toBeDefined();
			expect(res.buckets).toHaveLength(1);
			expect(res.buckets[0].delta).toBeDefined();
			expect(res.buckets[0].delta.count).toBeNull();
			expect(res.buckets[0].delta.targetHitRatePercent).toBeNull();
		});

		it('emits top-level delta when compare=last7d is used without groupBy', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const docs = new Map([
				['doc-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'doc-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 1.0,
							targetHit: true,
							stopHit: false,
							rMultiple: 1.0,
							maxFavorableExcursion: 2.0,
							maxAdverseExcursion: -0.4,
						},
					},
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, docs);

			const res = await SignalOutcomeService.summarizeOutcomes({ compare: 'last7d' });
			expect(res.delta).toBeDefined();
			expect(res.comparisonWindow).toBeDefined();
			expect(res.delta.count).toBeDefined();
		});

		it('preserves backwards-compatible summary shape when no groupBy/compare is supplied', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			const docs = new Map([
				['doc-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					requestId: 'doc-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 1.0,
							targetHit: true,
							stopHit: false,
							rMultiple: 1.0,
							maxFavorableExcursion: 2.0,
							maxAdverseExcursion: -0.4,
						},
					},
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, docs);

			const res = await SignalOutcomeService.summarizeOutcomes();
			expect(res).not.toHaveProperty('buckets');
			expect(res).not.toHaveProperty('comparisonWindow');
			expect(res).not.toHaveProperty('delta');
			expect(res.totalSignalsReceived).toBe(1);
			expect(res.windows['1h'].totalSignals).toBe(1);
		});
		it('computes non-null delta when baseline docs exist in the prior 7-day window', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = Date.now();
			const dayMs = 24 * 60 * 60 * 1000;
			const docs = new Map([
				['current-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date(now - 2 * dayMs)),
					requestId: 'current-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					setupType: 'breakout',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: 2.0, targetHit: true, stopHit: false, rMultiple: 1.5, maxFavorableExcursion: 2.5, maxAdverseExcursion: -0.2 },
					},
				}],
				['baseline-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date(now - 33 * dayMs)),
					requestId: 'baseline-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					setupType: 'breakout',
					side: 'BUY',
					price: 50000,
					target: 52000,
					stop: 49000,
					outcomeEvaluated: true,
					outcomes: {
						'1h': { status: 'evaluated', return: -1.0, targetHit: false, stopHit: true, rMultiple: -1.0, maxFavorableExcursion: 0.2, maxAdverseExcursion: -1.5 },
					},
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, docs);

			const res = await SignalOutcomeService.summarizeOutcomes({ groupBy: ['setupType'], compare: 'last7d' });
			expect(res.buckets).toHaveLength(1);
			expect(res.buckets[0].delta).toEqual({
				count: 0,
				targetHitRatePercent: 100,
				stopHitRatePercent: -100,
				expectancyR: 2.5,
			});
		});

		it('handles buckets containing only pending signals without NaN metrics', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const docs = new Map([
				['pending-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(new Date()),
					requestId: 'pending-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					setupType: 'breakout',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: { '1h': { status: 'pending' } },
				}],
			]);
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, docs);

			const res = await SignalOutcomeService.summarizeOutcomes({ groupBy: ['setupType'] });
			expect(res.buckets).toHaveLength(1);
			expect(res.buckets[0].hitRatePercent).toBe(0);
			expect(Number.isNaN(res.buckets[0].hitRatePercent)).toBe(false);
			expect(res.buckets[0].expectancyR).toBeNull();
		});

	});

	describe('summarizeOutcomes() barrierSourceBreakdown (issue #809 / CB-???)', () => {
		it('counts received/eligible per barrier source and exposes hit-rate breakdown', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['derived-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					marketDataProvider: 'binance',
					entryPriceSource: 'binance',
					side: 'BUY',
					price: 100,
					stop: 98,
					target: 103,
					eligibilityState: 'supported_provider',
					barriers: { source: 'derived', side: 'BUY', stopPct: 0.02, rewardMultiplier: 1.5 },
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 0.03,
							maxFavorableExcursion: 0.04,
							maxAdverseExcursion: -0.01,
							targetHit: true,
							stopHit: false,
							firstHit: 'target',
							rMultiple: 1.5,
						},
					},
				}],
				['market-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					source: 'news-monitor',
					symbol: 'ETHUSDT',
					exchange: 'BINANCE',
					marketDataProvider: 'binance',
					entryPriceSource: 'binance',
					side: 'SELL',
					price: 200,
					stop: 210,
					target: 185,
					eligibilityState: 'supported_provider',
					barriers: { source: 'marketContext' },
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: -0.02,
							maxFavorableExcursion: 0.01,
							maxAdverseExcursion: -0.03,
							targetHit: false,
							stopHit: true,
							firstHit: 'stop',
							rMultiple: -1.0,
						},
					},
				}],
				['none-1', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					source: 'news-monitor',
					symbol: 'SOLUSDT',
					exchange: 'BINANCE',
					marketDataProvider: 'binance',
					entryPriceSource: 'binance',
					side: 'BUY',
					price: 50,
					// No stop/target and no barriers.source
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 0.01,
							maxFavorableExcursion: 0.02,
							maxAdverseExcursion: -0.005,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.summarizeOutcomes();

			expect(res.available).toBe(true);
			expect(res.barrierSourceBreakdown.derived.received).toBe(1);
			expect(res.barrierSourceBreakdown.derived.eligible).toBe(1);
			expect(res.barrierSourceBreakdown.derived.targetEligible).toBe(1);
			expect(res.barrierSourceBreakdown.derived.targetHits).toBe(1);
			expect(res.barrierSourceBreakdown.derived.targetHitRatePercent).toBe(100);
			expect(res.barrierSourceBreakdown.derived.stopEligible).toBe(1);
			expect(res.barrierSourceBreakdown.derived.stopHits).toBe(0);
			expect(res.barrierSourceBreakdown.derived.stopHitRatePercent).toBe(0);

			expect(res.barrierSourceBreakdown.marketContext.received).toBe(1);
			expect(res.barrierSourceBreakdown.marketContext.targetEligible).toBe(1);
			expect(res.barrierSourceBreakdown.marketContext.targetHits).toBe(0);
			expect(res.barrierSourceBreakdown.marketContext.stopEligible).toBe(1);
			expect(res.barrierSourceBreakdown.marketContext.stopHits).toBe(1);
			expect(res.barrierSourceBreakdown.marketContext.stopHitRatePercent).toBe(100);

			expect(res.barrierSourceBreakdown.none.received).toBe(1);
			expect(res.barrierSourceBreakdown.none.targetEligible).toBe(0);
			expect(res.barrierSourceBreakdown.none.stopEligible).toBe(0);
			expect(res.barrierSourceBreakdown.none.targetHitRatePercent).toBe(0);
			expect(res.barrierSourceBreakdown.none.stopHitRatePercent).toBe(0);
		});

		it('counts signals with no barriers payload under the "none" bucket', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const now = new Date();
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				['no-barriers', {
					receivedAt: admin.firestore.Timestamp.fromDate(now),
					source: 'news-monitor',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					marketDataProvider: 'binance',
					entryPriceSource: 'binance',
					side: 'BUY',
					price: 100,
					eligibilityState: 'supported_provider',
					outcomeEvaluated: true,
					outcomes: {
						'1h': {
							status: 'evaluated',
							return: 0.01,
							maxFavorableExcursion: 0.02,
							maxAdverseExcursion: -0.005,
						},
					},
				}],
			]));

			const res = await SignalOutcomeService.summarizeOutcomes();

			expect(res.barrierSourceBreakdown.none.received).toBe(1);
			expect(res.barrierSourceBreakdown.derived.received).toBe(0);
		});

		it('persists sanitized barriers via recordSignal() and aggregates them in summarizeOutcomes()', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const docId = await SignalOutcomeService.recordSignal({
				requestId: 'req-barriers-persist',
				source: 'news-monitor',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				side: 'BUY',
				price: 100,
				stop: 98,
				target: 103,
				barriers: {
					source: 'derived',
					side: 'BUY',
					stop: 98,
					target: 103,
					stopPct: 0.02,
					rewardMultiplier: 1.5,
					timeHorizon: 'short_term',
					ignoredUndefined: undefined,
				},
			});

			expect(docId).toBeTruthy();
			const storedDocs = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME);
			const storedDoc = storedDocs.get(docId);
			expect(storedDoc.barriers).toEqual({
				source: 'derived',
				side: 'BUY',
				stop: 98,
				target: 103,
				stopPct: 0.02,
				rewardMultiplier: 1.5,
				timeHorizon: 'short_term',
			});
			expect('ignoredUndefined' in storedDoc.barriers).toBe(false);

			const res = await SignalOutcomeService.summarizeOutcomes();
			expect(res.barrierSourceBreakdown.derived.received).toBe(1);
			expect(res.barrierSourceBreakdown.derived.eligible).toBe(1);
		});
	});

	describe('worker lifecycle and scheduling', () => {
		afterEach(() => {
			SignalOutcomeService.stopWorker();
		});

		it('does not start worker when feature is disabled', () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'false';

			const started = SignalOutcomeService.startWorker();
			expect(started).toBe(false);

			const status = SignalOutcomeService.getWorkerStatus();
			expect(status.enabled).toBe(false);
			expect(status.running).toBe(false);
			expect(status.timerId).toBeNull();
		});

		it('starts worker, executes initial sweep and periodic ticks, and reports status', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'worker-doc-1';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-worker',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			mockGetKlines.mockResolvedValue([
				[receivedAtDate.getTime(), '50000', '52000', '49000', '51000'],
			]);

			const started = SignalOutcomeService.startWorker({ intervalMs: 60000 });
			expect(started).toBe(true);

			let status = SignalOutcomeService.getWorkerStatus();
			expect(status.enabled).toBe(true);
			expect(status.running).toBe(true);
			expect(status.intervalMs).toBe(60000);

			// Await the evaluation sweep explicitly
			await SignalOutcomeService.evaluatePendingOutcomes();

			const updated = global.__firebaseAdminMockState.collections.get(SignalOutcomeService.COLLECTION_NAME).get(mockDocId);
			expect(updated).toBeDefined();
			expect(updated.outcomes['1h'].status).toBe('evaluated');

			status = SignalOutcomeService.getWorkerStatus();
			expect(status.lastRunEvaluatedCount).toBe(1);
			expect(status.lastRunScannedCount).toBe(1);
			expect(status.lastRunPendingCount).toBe(0);
			expect(status.lastRunErrorCount).toBe(0);

			// Clean stop
			SignalOutcomeService.stopWorker();
			status = SignalOutcomeService.getWorkerStatus();
			expect(status.running).toBe(false);
			expect(status.timerId).toBeNull();
		});

		it('does not arm the periodic outcome sweep until startup jitter elapses', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.WORKER_STARTUP_JITTER_MS = '1000';
			process.env.SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS = '50';
			jest.useFakeTimers();
			const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(50);
			const setIntervalSpy = jest.spyOn(global, 'setInterval');
			const getFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue(null);

			try {
				const started = SignalOutcomeService.startWorker({ intervalMs: 1000 });
				expect(started).toBe(true);
				expect(setIntervalSpy).not.toHaveBeenCalled();
				expect(getFirestoreSpy).not.toHaveBeenCalled();

				await jest.advanceTimersByTimeAsync(49);
				expect(setIntervalSpy).not.toHaveBeenCalled();
				expect(getFirestoreSpy).not.toHaveBeenCalled();

				await jest.advanceTimersByTimeAsync(1);
				expect(setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1000)).toHaveLength(1);
				expect(getFirestoreSpy).toHaveBeenCalled();
			} finally {
				SignalOutcomeService.stopWorker();
				randomIntSpy.mockRestore();
				setIntervalSpy.mockRestore();
				getFirestoreSpy.mockRestore();
				jest.useRealTimers();
			}
		});

		it('keeps standalone startup jitter referenced and cancels it on stop', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			process.env.SIGNAL_OUTCOME_WORKER_ROLE = 'worker';
			process.env.WORKER_STARTUP_JITTER_MS = '1000';
			process.env.SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS = '50';
			jest.useFakeTimers();
			const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(50);
			const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
			const getFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue(null);

			try {
				SignalOutcomeService.startWorker({ intervalMs: 1000, source: 'worker', unref: false });
				const startupTimer = setTimeoutSpy.mock.results[0].value;
				expect(startupTimer.hasRef()).toBe(true);

				await SignalOutcomeService.stopWorker();
				expect(jest.getTimerCount()).toBe(0);
				const callsAfterStop = getFirestoreSpy.mock.calls.length;
				await jest.advanceTimersByTimeAsync(50);
				expect(getFirestoreSpy).toHaveBeenCalledTimes(callsAfterStop);
			} finally {
				randomIntSpy.mockRestore();
				setTimeoutSpy.mockRestore();
				getFirestoreSpy.mockRestore();
				jest.useRealTimers();
			}
		});

		it('prevents overlapping sweeps when an evaluation is in progress', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			// Trigger a sweep with a slow mocked Firestore call to keep isEvaluating true
			const slowDocRef = {
				ref: { update: jest.fn() },
				data: () => ({
					receivedAt: admin.firestore.Timestamp.fromDate(new Date(Date.now() - 7200000)),
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomes: {
						'1h': { status: 'pending', targetTime: new Date(Date.now() - 3600000).toISOString() },
					},
				}),
			};

			let resolveGet;
			const slowPromise = new Promise((resolve) => { resolveGet = resolve; });

			const firestoreMock = {
				collection: () => ({
					where: () => ({
						limit: () => ({
							get: () => slowPromise,
						}),
					}),
				}),
			};

			const alertStorageService = require('../../src/services/storage/AlertStorageService');
			const origGetFirestore = alertStorageService.getFirestore;
			alertStorageService.getFirestore = () => firestoreMock;

			try {
				// Start first sweep
				const sweep1 = SignalOutcomeService.evaluatePendingOutcomes();

				// Second concurrent sweep should be skipped
				const sweep2 = await SignalOutcomeService.evaluatePendingOutcomes();
				expect(sweep2).toEqual({
					scannedCount: 0,
					evaluatedCount: 0,
					skipped: true,
					reason: 'already_evaluating',
				});

				// Complete first sweep
				resolveGet({ empty: true, docs: [] });
				await sweep1;
			} finally {
				alertStorageService.getFirestore = origGetFirestore;
			}
		});

		it('isolates errors during worker sweep without throwing', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			const alertStorageService = require('../../src/services/storage/AlertStorageService');
			const origGetFirestore = alertStorageService.getFirestore;

			alertStorageService.getFirestore = () => {
				throw new Error('Firestore connection failure');
			};

			const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			try {
				const res = await SignalOutcomeService.evaluatePendingOutcomes();
				expect(res.error).toBe('Firestore connection failure');
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					'[SignalOutcomeService] Failed to evaluate pending outcomes:',
					'Firestore connection failure',
				);
			} finally {
				consoleWarnSpy.mockRestore();
				alertStorageService.getFirestore = origGetFirestore;
			}
		});

		it('aborts Binance request and halts sweep when sweep deadline is exceeded during getKlines', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';

			const receivedAtDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			const mockDocId = 'timeout-doc-1';
			global.__firebaseAdminMockState.collections.set(SignalOutcomeService.COLLECTION_NAME, new Map([
				[mockDocId, {
					receivedAt: admin.firestore.Timestamp.fromDate(receivedAtDate),
					requestId: 'req-timeout-1',
					source: 'alert',
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					side: 'BUY',
					price: 50000,
					outcomeEvaluated: false,
					outcomes: {
						'1h': {
							status: 'pending',
							targetTime: new Date(receivedAtDate.getTime() + 1 * 60 * 60 * 1000).toISOString(),
						},
					},
				}],
			]));

			// Simulate getKlines hanging indefinitely until aborted
			mockGetKlines.mockImplementation(() => new Promise((_, reject) => {
				const timer = setTimeout(() => {}, 10000);
				if (typeof timer.unref === 'function') timer.unref();
			}));

			const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			try {
				const sweepPromise = SignalOutcomeService.evaluatePendingOutcomes({ maxDurationMs: 50 });
				const res = await sweepPromise;

				expect(res.scannedCount).toBe(1);
				expect(res.evaluatedCount).toBe(0);
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					expect.stringContaining('[SignalOutcomeService] Error evaluating window 1h for BTCUSDT:'),
					expect.stringContaining('Signal outcome sweep deadline exceeded (50ms)'),
				);
			} finally {
				consoleWarnSpy.mockRestore();
			}
		});
	});

	describe('listOutcomes()', () => {
		function buildQueryDoc(id, data) {
			return {
				id,
				data: () => data,
			};
		}

		it('returns null when feature is disabled', async () => {
			const res = await SignalOutcomeService.listOutcomes({ limit: 10 });
			expect(res).toBeNull();
		});

		it('throws STORAGE_UNAVAILABLE when Firestore is not available', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const origGetFirestore = AlertStorageService.getFirestore;
			AlertStorageService.getFirestore = () => null;

			try {
				await expect(SignalOutcomeService.listOutcomes({ limit: 10 })).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
				});
			} finally {
				AlertStorageService.getFirestore = origGetFirestore;
			}
		});

		it('throws INVALID_REQUEST when before cursor is malformed', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			await expect(SignalOutcomeService.listOutcomes({
				limit: 10,
				before: 'invalid-before-cursor',
			})).rejects.toMatchObject({
				code: 'INVALID_REQUEST',
				message: SignalOutcomeService.INVALID_CURSOR_MESSAGE,
			});
		});

		it('lists outcomes with formatted fields and pagination metadata', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			const receivedDate1 = new Date('2026-08-23T12:00:00.000Z');
			const receivedDate2 = new Date('2026-08-23T11:00:00.000Z');

			mockGet.mockResolvedValueOnce({
				empty: false,
				docs: [
					buildQueryDoc('doc-1', {
						receivedAt: admin.firestore.Timestamp.fromDate(receivedDate1),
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
						tokenUsage: {
							inputTokens: 100,
							outputTokens: 40,
							totalTokens: 140,
							totalCost: 0.00003,
						},
						processingTimeMs: 150,
					}),
					buildQueryDoc('doc-2', {
						receivedAt: admin.firestore.Timestamp.fromDate(receivedDate2),
						requestId: 'req-2',
						source: 'alert',
						symbol: 'ETHUSDT',
						exchange: 'BINANCE',
						side: 'SELL',
						price: 3500,
						outcomeEvaluated: false,
						outcomes: {
							'1h': { status: 'pending', targetTime: '2026-08-23T12:00:00.000Z' },
						},
					}),
				],
			});

			const res = await SignalOutcomeService.listOutcomes({ limit: 1 });

			expect(res.outcomes).toHaveLength(1);
			expect(res.outcomes[0]).toEqual({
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
				invalidationLevel: 63000,
				targetLevel: 68000,
				riskRewardRatio: null,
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
			});
			expect(res.hasMore).toBe(true);
			expect(res.nextBefore).toBeTruthy();
		});

		it('filters outcomes by symbol, exchange, status, window, and time range', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			mockGet.mockResolvedValueOnce({
				empty: false,
				docs: [
					buildQueryDoc('doc-match', {
						receivedAt: admin.firestore.Timestamp.fromDate(new Date('2026-08-23T12:00:00.000Z')),
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						outcomeEvaluated: true,
						outcomes: {
							'1h': { status: 'evaluated', return: 2.0 },
						},
					}),
					buildQueryDoc('doc-wrong-sym', {
						receivedAt: admin.firestore.Timestamp.fromDate(new Date('2026-08-23T12:00:00.000Z')),
						symbol: 'ETHUSDT',
						exchange: 'BINANCE',
						outcomeEvaluated: true,
						outcomes: {
							'1h': { status: 'evaluated', return: 1.0 },
						},
					}),
					buildQueryDoc('doc-wrong-status', {
						receivedAt: admin.firestore.Timestamp.fromDate(new Date('2026-08-23T12:00:00.000Z')),
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						outcomeEvaluated: false,
						outcomes: {
							'1h': { status: 'pending' },
						},
					}),
					buildQueryDoc('doc-wrong-time', {
						receivedAt: admin.firestore.Timestamp.fromDate(new Date('2026-08-20T12:00:00.000Z')),
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						outcomeEvaluated: true,
						outcomes: {
							'1h': { status: 'evaluated' },
						},
					}),
				],
			});

			const res = await SignalOutcomeService.listOutcomes({
				symbol: 'BINANCE:BTCUSDT',
				exchange: 'BINANCE',
				status: 'evaluated',
				window: '1h',
				from: '2026-08-23T00:00:00.000Z',
				to: '2026-08-23T23:59:59.000Z',
			});

			expect(res.outcomes).toHaveLength(1);
			expect(res.outcomes[0].id).toBe('doc-match');
			expect(res.hasMore).toBe(false);
		});

		it('throws AbortError and stops scanning when signal is aborted', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const ac = new AbortController();
			ac.abort();

			await expect(SignalOutcomeService.listOutcomes({
				limit: 10,
				signal: ac.signal,
			})).rejects.toMatchObject({
				name: 'AbortError',
				code: 'ABORTED',
			});
			expect(mockGet).not.toHaveBeenCalled();
		});

		it('caps the Firestore scan when maxScanDocs is reached', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

			mockGet.mockResolvedValueOnce({
				empty: false,
				docs: [
					buildQueryDoc('doc-1', {
						receivedAt: admin.firestore.Timestamp.fromDate(new Date('2026-08-23T12:00:00.000Z')),
						symbol: 'OTHER',
						exchange: 'BINANCE',
						outcomeEvaluated: true,
						outcomes: {},
					}),
					buildQueryDoc('doc-2', {
						receivedAt: admin.firestore.Timestamp.fromDate(new Date('2026-08-23T11:00:00.000Z')),
						symbol: 'OTHER',
						exchange: 'BINANCE',
						outcomeEvaluated: true,
						outcomes: {},
					}),
				],
			});

			const res = await SignalOutcomeService.listOutcomes({
				symbol: 'TARGET',
				limit: 5,
				maxScanDocs: 2,
			});

			expect(res.outcomes).toHaveLength(0);
			expect(mockGet).toHaveBeenCalledTimes(1);
		});

		it('throws STORAGE_UNAVAILABLE when Firestore query.get() rejects', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGet.mockRejectedValueOnce(new Error('Connection terminated'));

			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			try {
				await expect(SignalOutcomeService.listOutcomes({ limit: 10 })).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
				});
				expect(warnSpy).toHaveBeenCalledWith(
					expect.stringContaining('[SignalOutcomeService]'),
					expect.stringContaining('Connection terminated'),
				);
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

	describe('getOutcomeById()', () => {
		function buildQueryDoc(id, data) {
			return {
				id,
				data: () => data,
				exists: true,
			};
		}

		it('returns null when feature is disabled', async () => {
			const res = await SignalOutcomeService.getOutcomeById('outcome-1');
			expect(res).toBeNull();
		});

		it('returns null for empty or invalid outcomeId', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			expect(await SignalOutcomeService.getOutcomeById(undefined)).toBeNull();
			expect(await SignalOutcomeService.getOutcomeById('')).toBeNull();
			expect(await SignalOutcomeService.getOutcomeById('   ')).toBeNull();
		});

		it('throws STORAGE_UNAVAILABLE when Firestore is not available', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const origGetFirestore = AlertStorageService.getFirestore;
			AlertStorageService.getFirestore = () => null;

			try {
				await expect(SignalOutcomeService.getOutcomeById('outcome-1')).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
				});
			} finally {
				AlertStorageService.getFirestore = origGetFirestore;
			}
		});

		it('returns null when the document does not exist', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockDocGet.mockResolvedValueOnce({ exists: false, id: 'outcome-1', data: () => ({}) });

			const res = await SignalOutcomeService.getOutcomeById('outcome-1');
			expect(res).toBeNull();
			expect(mockDocGet).toHaveBeenCalled();
		});

		it('returns null when the document is retention-expired', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const longAgo = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000);
			mockDocGet.mockResolvedValueOnce(buildQueryDoc('outcome-1', {
				receivedAt: admin.firestore.Timestamp.fromDate(longAgo),
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
			}));

			const res = await SignalOutcomeService.getOutcomeById('outcome-1');
			expect(res).toBeNull();
		});

		it('returns the formatted outcome document when found', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const receivedAt = new Date('2026-08-23T12:00:00.000Z');
			mockDocGet.mockResolvedValueOnce(buildQueryDoc('outcome-1', {
				receivedAt: admin.firestore.Timestamp.fromDate(receivedAt),
				requestId: 'req-1',
				source: 'news-monitor',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				side: 'BUY',
				price: 65000,
				setupType: 'breakout',
				score: 0.9,
				outcomeEvaluated: true,
				outcomes: { '1h': { status: 'evaluated' } },
				tokenUsage: { totalTokens: 140 },
			}));

			const res = await SignalOutcomeService.getOutcomeById('outcome-1');
			expect(res).toMatchObject({
				id: 'outcome-1',
				receivedAt: '2026-08-23T12:00:00.000Z',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				side: 'BUY',
				price: 65000,
				setupType: 'breakout',
				score: 0.9,
				outcomeEvaluated: true,
			});
		});

		it('wraps Firestore read failures as STORAGE_UNAVAILABLE', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockDocGet.mockRejectedValueOnce(new Error('Connection terminated'));

			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			try {
				await expect(SignalOutcomeService.getOutcomeById('outcome-1')).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
				});
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

	describe('exportOutcomes()', () => {
		function buildQueryDoc(id, data) {
			return {
				id,
				data: () => data,
			};
		}

		it('returns null when feature is disabled', async () => {
			const res = await SignalOutcomeService.exportOutcomes({ from: '2026-08-23T00:00:00.000Z', to: '2026-08-24T00:00:00.000Z' });
			expect(res).toBeNull();
		});

		it('throws STORAGE_UNAVAILABLE when Firestore is not available', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const origGetFirestore = AlertStorageService.getFirestore;
			AlertStorageService.getFirestore = () => null;

			try {
				await expect(SignalOutcomeService.exportOutcomes({
					from: '2026-08-23T00:00:00.000Z',
					to: '2026-08-24T00:00:00.000Z',
				})).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
			} finally {
				AlertStorageService.getFirestore = origGetFirestore;
			}
		});

		it('throws INVALID_REQUEST when bounds are missing', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			await expect(SignalOutcomeService.exportOutcomes({})).rejects.toMatchObject({
				code: 'INVALID_REQUEST',
			});
		});

		it('throws INVALID_REQUEST when window exceeds 31 days', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			await expect(SignalOutcomeService.exportOutcomes({
				from: '2026-01-01T00:00:00.000Z',
				to: '2026-03-01T00:00:00.000Z',
			})).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		});

		it('returns empty list when no documents match the bounds', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGet.mockResolvedValueOnce({ empty: true, docs: [] });

			const res = await SignalOutcomeService.exportOutcomes({
				from: '2026-08-23T00:00:00.000Z',
				to: '2026-08-24T00:00:00.000Z',
			});
			expect(res.window.from).toBe('2026-08-23T00:00:00.000Z');
			expect(res.window.to).toBe('2026-08-24T00:00:00.000Z');
			expect(res.window.maxDays).toBe(31);
			expect(res.outcomes).toEqual([]);
		});

		it('rejects incomplete exports when the scan budget is exhausted before the result limit', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const receivedAt = admin.firestore.Timestamp.fromDate(new Date('2026-08-23T12:00:00.000Z'));
			mockGet.mockResolvedValueOnce({
				empty: false,
				docs: Array.from({ length: 3 }, (_, index) => buildQueryDoc(`other-${index}`, {
					receivedAt,
					symbol: 'OTHER',
					exchange: 'BINANCE',
				})),
			});

			await expect(SignalOutcomeService.exportOutcomes({
				from: '2026-08-23T00:00:00.000Z',
				to: '2026-08-24T00:00:00.000Z',
				limit: 10,
				symbol: 'TARGET',
				maxScanDocs: 3,
			})).rejects.toMatchObject({
				code: 'INVALID_REQUEST',
				message: expect.stringContaining('scan limit'),
			});
			expect(mockLimit).toHaveBeenCalledWith(3);
		});

		it('includes a matching document at the end of the scan budget', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const receivedAt = admin.firestore.Timestamp.fromDate(new Date('2026-08-23T12:00:00.000Z'));
			mockGet.mockResolvedValueOnce({
				empty: false,
				docs: [
					buildQueryDoc('other-1', { receivedAt, symbol: 'OTHER', exchange: 'BINANCE' }),
					buildQueryDoc('other-2', { receivedAt, symbol: 'OTHER', exchange: 'BINANCE' }),
					buildQueryDoc('target-3', { receivedAt, symbol: 'TARGET', exchange: 'BINANCE' }),
				],
			});

			const result = await SignalOutcomeService.exportOutcomes({
				from: '2026-08-23T00:00:00.000Z',
				to: '2026-08-24T00:00:00.000Z',
				limit: 1,
				symbol: 'TARGET',
				maxScanDocs: 3,
			});

			expect(result.outcomes).toEqual([expect.objectContaining({ id: 'target-3', symbol: 'TARGET' })]);
			expect(mockLimit).toHaveBeenCalledWith(3);
		});

		it('stops export pagination when the request signal is aborted', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const controller = new AbortController();
			mockGet.mockImplementationOnce(async () => {
				controller.abort();
				return { empty: true, docs: [] };
			});

			await expect(SignalOutcomeService.exportOutcomes({
				from: '2026-08-23T00:00:00.000Z',
				to: '2026-08-24T00:00:00.000Z',
				symbol: 'TARGET',
				signal: controller.signal,
			})).rejects.toMatchObject({ name: 'AbortError', code: 'ABORTED' });
			expect(mockGet).toHaveBeenCalledTimes(1);
		});

		it('returns formatted export records with safe fields only', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const receivedAt = new Date('2026-08-23T12:00:00.000Z');
			mockGet.mockResolvedValueOnce({
				empty: false,
				docs: [
					buildQueryDoc('outcome-1', {
						receivedAt: admin.firestore.Timestamp.fromDate(receivedAt),
						source: 'webhook',
						symbol: 'BTCUSDT',
						exchange: 'BINANCE',
						assetClass: 'crypto',
						side: 'BUY',
						price: 65000,
						stop: 63000,
						target: 68000,
						score: 0.9,
						setupType: 'breakout',
						outcomeEvaluated: true,
						outcomes: { '1h': { status: 'evaluated' } },
						rawMcpPayload: { sensitive: 'must-not-leak' },
					}),
				],
			});

			const res = await SignalOutcomeService.exportOutcomes({
				from: '2026-08-23T00:00:00.000Z',
				to: '2026-08-24T00:00:00.000Z',
			});
			expect(res.outcomes).toHaveLength(1);
			expect(res.outcomes[0]).toMatchObject({
				id: 'outcome-1',
				receivedAt: '2026-08-23T12:00:00.000Z',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				side: 'BUY',
				price: 65000,
				setupType: 'breakout',
				score: 0.9,
			});
			expect(res.outcomes[0]).not.toHaveProperty('rawMcpPayload');
			expect(res.outcomes[0]).not.toHaveProperty('outcomeEvaluated');
		});

		it('wraps Firestore read failures as STORAGE_UNAVAILABLE', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			mockGet.mockRejectedValueOnce(new Error('Connection terminated'));

			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			try {
				await expect(SignalOutcomeService.exportOutcomes({
					from: '2026-08-23T00:00:00.000Z',
					to: '2026-08-24T00:00:00.000Z',
				})).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
			} finally {
				warnSpy.mockRestore();
			}
		});
	});
});
