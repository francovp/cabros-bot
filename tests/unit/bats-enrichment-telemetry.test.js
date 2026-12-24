'use strict';

jest.mock('../../src/services/grounding/grounding', () => {
	const fn = jest.fn();
	fn.deriveSearchQuery = jest.fn();
	return { groundAlert: fn };
});

jest.mock('../../src/services/remoteConfig/RemoteConfigService', () => ({
	getRuntimeConfig: jest.fn(() => ({
		ENABLE_GEMINI_GROUNDING: false,
		ENABLE_TRADINGVIEW_MCP_ENRICHMENT: true,
		ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION: false,
		ENABLE_MESSAGE_FOOTER_METADATA: false,
		MARKET_ANALYSIS_PROVIDER: 'auto',
	})),
}));

const mockFirestoreState = { docs: [] };
jest.mock('firebase-admin', () => {
	const mockQuery = {
		where: jest.fn(() => mockQuery),
		orderBy: jest.fn(() => mockQuery),
		limit: jest.fn(() => mockQuery),
		get: jest.fn(async () => ({ docs: mockFirestoreState.docs })),
	};
	return {
		apps: [{}],
		initializeApp: jest.fn(),
		credential: { cert: jest.fn() },
		firestore: Object.assign(
			jest.fn(() => ({ collection: jest.fn(() => mockQuery) })),
			{
				Timestamp: {
					fromDate: (d) => ({ toDate: () => d, toMillis: () => d.getTime() }),
				},
				FieldPath: {
					documentId: () => '__name__',
				},
			},
		),
	};
});

const { enrichAlert } = require('../../src/controllers/webhooks/handlers/alert/grounding');
const { TradingViewMcpService, tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const { nativeMarketAnalysisService } = require('../../src/services/marketData/NativeMarketAnalysisService');
const { getRuntimeConfig } = require('../../src/services/remoteConfig/RemoteConfigService');
const alertStorageService = require('../../src/services/storage/AlertStorageService');

describe('Issue #1670: BATS equity enrichment, native fallback, and path-aware telemetry', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		getRuntimeConfig.mockReturnValue({
			ENABLE_GEMINI_GROUNDING: false,
			ENABLE_TRADINGVIEW_MCP_ENRICHMENT: true,
			ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION: false,
			ENABLE_MESSAGE_FOOTER_METADATA: false,
			MARKET_ANALYSIS_PROVIDER: 'auto',
		});
		tradingViewMcpService._resetForTesting();
		mockFirestoreState.docs = [];
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('resolves BATS -> NASDAQ on outbound MCP calls while preserving requestedExchange=BATS', async () => {
		const service = new TradingViewMcpService({ url: 'https://example.invalid/mcp' });
		const coinSpy = jest.spyOn(service, 'callCoinAnalysis').mockResolvedValue({
			symbol: 'AMD',
			exchange: 'NASDAQ',
			timeframe: '1D',
			current_price: 125.5,
			recommendation: { action: 'SELL' },
			indicators: { rsi: 61 },
		});

		const result = await service.enrichFromAlertText('BATS:AMD(D) cambió a señal de VENTA');

		expect(coinSpy).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'AMD',
			exchange: 'NASDAQ',
			timeframe: '1D',
		}));
		expect(result).toBeTruthy();
		expect(result.tradingViewEnrichmentStatus).toBe('full');
		expect(result.requestedExchange).toBe('BATS');
		expect(result.requestedExchangeMappedTo).toBe('NASDAQ');
	});

	it('falls back to native equity analysis when MCP returns null with http_421 in auto mode', async () => {
		const recordSpy = jest.spyOn(tradingViewMcpService, '_recordEnrichmentStatus');
		const mcpSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockImplementationOnce(async () => {
			tradingViewMcpService._lastEnrichmentFailureReason = 'http_421';
			return null;
		});
		const nativeSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertTextWithNative').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			sentiment: 'BEARISH',
			sentiment_score: -0.68,
			current_price: 125.5,
			insights: ['Twelve Data native technicals'],
			sources: [{ title: 'Twelve Data (BATS:AMD)', url: 'https://twelvedata.com/', snippet: '1D' }],
		});

		const result = await enrichAlert({ text: 'BATS:AMD(D) cambió a señal de VENTA' }, { useTradingViewData: true });

		expect(mcpSpy).toHaveBeenCalledTimes(1);
		expect(nativeSpy).toHaveBeenCalledWith('BATS:AMD(D) cambió a señal de VENTA', expect.objectContaining({ recordStatus: false }));
		expect(result).toBeTruthy();
		expect(result.tradingViewEnrichmentStatus).toBe('full');
		expect(recordSpy).toHaveBeenCalledWith('full', null, { provider: 'native-fallback' });
	});

	it('tracks MCP vs nativeFallback counts separately in getStatus() and alertPath', () => {
		const service = new TradingViewMcpService({ url: 'https://example.invalid/mcp' });
		service._recordEnrichmentStatus('failed', 'http_421', { provider: 'mcp' });
		service._recordEnrichmentStatus('full', null, { provider: 'native-fallback' });
		service._recordEnrichmentStatus('partial', null, { provider: 'native-fallback' });
		service._recordEnrichmentStatus('full', null, { provider: 'mcp' });

		const status = service.getStatus({ enabled: true });

		expect(status.enrichment.fullCount).toBe(2);
		expect(status.enrichment.partialCount).toBe(1);
		expect(status.enrichment.failedCount).toBe(1);
		expect(status.enrichment.byPath).toEqual({
			mcp: { fullCount: 1, partialCount: 0, failedCount: 1 },
			nativeFallback: { fullCount: 1, partialCount: 1, failedCount: 0 },
			native: { fullCount: 0, partialCount: 0, failedCount: 0 },
		});
		expect(status.enrichment.alertPath.appliedCount).toBe(3);
		expect(status.enrichment.alertPath.mcpAppliedCount).toBe(1);
		expect(status.enrichment.alertPath.nativeFallbackAppliedCount).toBe(2);
		expect(status.enrichment.alertPath.nativeAppliedCount).toBe(0);
		expect(status.enrichment.alertPath.mcpFailedCount).toBe(1);
		expect(status.enrichment.alertPath.nativeFallbackFailedCount).toBe(0);
	});

	it('records failed with http_421 and throws fail-open when both MCP and native equity fallback fail', async () => {
		const httpError = new Error('TradingView MCP HTTP 421: Invalid Host header');
		httpError.category = 'http_4xx';
		httpError.httpStatusCode = 421;
		httpError.retryable = false;

		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockRejectedValueOnce(httpError);
		jest.spyOn(nativeMarketAnalysisService, 'analyzeSymbol').mockResolvedValueOnce({
			supported: false,
			status: 'unsupported',
			reason: 'equity_data_disabled',
		});
		const recordSpy = jest.spyOn(tradingViewMcpService, '_recordEnrichmentStatus');
		const onReason = jest.fn();

		await expect(
			enrichAlert({ text: 'BATS:AMD(D) cambió a señal de VENTA' }, { useTradingViewData: true, onTradingViewFailureReason: onReason }),
		).rejects.toThrow('TradingView MCP enrichment failed');

		expect(onReason).toHaveBeenCalledWith('http_421');
		expect(recordSpy).toHaveBeenCalledWith('failed', 'http_421', { provider: 'native-fallback' });
	});

	it('breaks out tradingViewStatusByExchange in summarizeAlerts()', async () => {
		const now = new Date('2026-12-23T12:00:00Z');
		const makeDoc = (id, data) => ({
			id,
			data: () => ({
				receivedAt: { toDate: () => now, toMillis: () => now.getTime() },
				deliveryResults: [],
				tokenUsage: null,
				useTradingViewData: true,
				source: 'webhook',
				...data,
			}),
		});

		const mockDocs = [
			makeDoc('a1', {
				text: 'BINANCE:BTCUSDT (1h) BUY',
				exchange: 'BINANCE',
				symbol: 'BTCUSDT',
				enriched: true,
				tradingViewEnrichmentApplied: true,
				tradingViewEnrichmentStatus: 'full',
			}),
			makeDoc('a2', {
				text: 'BATS:AMD(D) cambió a señal de VENTA',
				exchange: 'BATS',
				symbol: 'AMD',
				enriched: false,
				tradingViewEnrichmentApplied: false,
				tradingViewEnrichmentStatus: 'failed',
				tradingViewEnrichmentFailureReason: 'http_421',
			}),
			makeDoc('a3', {
				text: 'BATS:MU(D) cambió a señal de COMPRA',
				exchange: 'BATS',
				symbol: 'MU',
				enriched: true,
				tradingViewEnrichmentApplied: true,
				tradingViewEnrichmentStatus: 'partial',
			}),
		];

		mockFirestoreState.docs = mockDocs;

		const prevEnv = process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
		alertStorageService._resetForTesting();
		try {
			const summary = await alertStorageService.summarizeAlerts({
				from: '2026-12-20T00:00:00Z',
				to: '2026-12-24T00:00:00Z',
			});
			expect(summary.enrichment.tradingViewStatusCounts).toMatchObject({
				full: 1,
				partial: 1,
				failed: 1,
				not_applicable: 0,
				unrecorded: 0,
			});
			expect(summary.enrichment.tradingViewStatusByExchange).toEqual({
				BINANCE: { full: 1, partial: 0, failed: 0, not_applicable: 0, unrecorded: 0 },
				BATS: { full: 0, partial: 1, failed: 1, not_applicable: 0, unrecorded: 0 },
			});
		} finally {
			alertStorageService._resetForTesting();
			if (prevEnv === undefined) {
				delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
			} else {
				process.env.ENABLE_FIRESTORE_ALERT_STORAGE = prevEnv;
			}
		}
	});
});
