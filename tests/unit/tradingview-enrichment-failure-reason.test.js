/* global jest, describe, it, beforeEach, afterEach, expect */

'use strict';

jest.mock('../../src/lib/validation', () => ({
	validateAlert: jest.fn((text) => ({ text })),
}));

jest.mock('../../src/services/grounding/grounding', () => ({
	groundAlert: jest.fn(),
}));

jest.mock('../../src/services/remoteConfig/RemoteConfigService', () => ({
	getRuntimeConfig: jest.fn(() => ({
		ENABLE_GEMINI_GROUNDING: true,
		ENABLE_MESSAGE_FOOTER_METADATA: false,
	})),
}));

jest.mock('../../src/services/tradingview/fallbackTradePlan', () => ({
	deriveFallbackTradePlan: jest.fn().mockResolvedValue(null),
	calculateFallbackRiskLevels: jest.fn(),
}));

jest.mock('../../src/lib/tokenUsage', () => ({
	tokenCostBudgetService: { isBudgetExceeded: jest.fn(() => false) },
}));

const { groundAlert } = require('../../src/services/grounding/grounding');
const { getRuntimeConfig } = require('../../src/services/remoteConfig/RemoteConfigService');
const { TradingViewMcpService, tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const {
	enrichAlert,
	ENRICHMENT_FAILURE_REASON,
} = require('../../src/controllers/webhooks/handlers/alert/grounding');

describe('TradingView MCP enrichment failure reason (issue #1636)', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		tradingViewMcpService._resetForTesting();
		jest.spyOn(tradingViewMcpService, 'isEnabled').mockReturnValue(true);
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertTextWithNative').mockResolvedValue(null);
		delete process.env.MARKET_ANALYSIS_PROVIDER;
		getRuntimeConfig.mockReturnValue({
			ENABLE_GEMINI_GROUNDING: true,
			ENABLE_MESSAGE_FOOTER_METADATA: false,
		});
		groundAlert.mockResolvedValue({
			sentiment: 'BULLISH',
			sentiment_score: 0.6,
			insights: ['Fallback Gemini context'],
			sources: [],
		});
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('records circuit_breaker_open when breaker is open and still returns null in enrichFromSignal', async () => {
		const service = new TradingViewMcpService({
			breakerThreshold: 2,
			breakerCooldownMs: 60000,
		});
		service._recordFailure(new Error('timeout'));
		service._recordFailure(new Error('timeout'));

		expect(service.isBreakerOpen()).toBe(true);
		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');
		expect(result).toBeNull();
		expect(service.getLastEnrichmentFailureReason()).toBe('circuit_breaker_open');
		expect(service.runtimeStatus.enrichment.lastFailureReason).toBe('circuit_breaker_open');
	});

	it('formats HTTP 421 Invalid Host header errors as http_421', () => {
		const service = new TradingViewMcpService();
		const err = new Error('TradingView MCP HTTP 421: Invalid Host header');
		err.httpStatusCode = 421;
		expect(service._formatFailureReason(err)).toBe('http_421');
	});

	it('clears lastFailureReason after a successful enrichment status', () => {
		const service = new TradingViewMcpService();
		service._recordEnrichmentStatus('failed', 'http_421');
		expect(service.getLastEnrichmentFailureReason()).toBe('http_421');
		service._recordEnrichmentStatus('full');
		expect(service.getLastEnrichmentFailureReason()).toBeNull();
		expect(service.runtimeStatus.enrichment.lastFailureReason).toBeNull();
	});

	it('propagates timeout failure reason through ENRICHMENT_FAILURE_REASON while failing open to Gemini', async () => {
		const timeoutError = new Error('TradingView MCP base analysis attempt timeout after 12000ms');
		timeoutError.mcpBudgetExhausted = true;
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockRejectedValueOnce(timeoutError);

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(result).toBeTruthy();
		expect(result[ENRICHMENT_FAILURE_REASON]).toBe('timeout');
	});

	it('propagates http_421 failure reason through ENRICHMENT_FAILURE_REASON when MCP returns HTTP 421', async () => {
		const httpError = new Error('TradingView MCP HTTP 421: Invalid Host header');
		httpError.httpStatusCode = 421;
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockRejectedValueOnce(httpError);

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(result).toBeTruthy();
		expect(result[ENRICHMENT_FAILURE_REASON]).toBe('http_421');
	});

	it('propagates circuit_breaker_open when MCP returns null with an open breaker', async () => {
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockResolvedValueOnce(null);
		jest.spyOn(tradingViewMcpService, 'isBreakerOpen').mockReturnValueOnce(true);

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(result).toBeTruthy();
		expect(result[ENRICHMENT_FAILURE_REASON]).toBe('circuit_breaker_open');
	});

	it('does not attach failure reason when TradingView MCP succeeds', async () => {
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			sentiment: 'BULLISH',
			sentiment_score: 0.8,
			insights: ['RSI favorable'],
		});

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(result).toBeTruthy();
		expect(result[ENRICHMENT_FAILURE_REASON]).toBeUndefined();
	});

	it('reports failure reason via onTradingViewFailureReason when renderability gate returns null', async () => {
		const httpError = new Error('TradingView MCP HTTP 421: Invalid Host header');
		httpError.httpStatusCode = 421;
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockRejectedValueOnce(httpError);
		groundAlert.mockResolvedValueOnce({
			sentiment: 'BULLISH',
			sentiment_score: 0.5,
			insights: [],
			sources: [],
		});

		const onTradingViewFailureReason = jest.fn();
		const result = await enrichAlert(
			{ text: 'BINANCE:BTCUSDT (1h) BUY' },
			{ useTradingViewData: true, onTradingViewFailureReason },
		);

		expect(result).toBeNull();
		expect(onTradingViewFailureReason).toHaveBeenCalledWith('http_421');
	});

	it('falls back to native enrichment in auto mode when MCP returns HTTP 421', async () => {
		const httpError = new Error('TradingView MCP HTTP 421: Invalid Host header');
		httpError.httpStatusCode = 421;
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockRejectedValueOnce(httpError);
		const nativeSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertTextWithNative').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			sentiment: 'BULLISH',
			sentiment_score: 0.72,
			insights: ['Native RSI/MACD confluence'],
		});

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(nativeSpy).toHaveBeenCalledTimes(1);
		expect(result).toBeTruthy();
		expect(result.tradingViewEnrichmentApplied).toBe(true);
		expect(result.tradingViewEnrichmentStatus).toBe('full');
		expect(result[ENRICHMENT_FAILURE_REASON]).toBeUndefined();
	});

	it('skips dead MCP call in auto mode when circuit breaker is already open and uses native fallback', async () => {
		const mcpSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertText');
		jest.spyOn(tradingViewMcpService, 'isBreakerOpen').mockReturnValue(true);
		jest.spyOn(tradingViewMcpService, 'shouldFallbackToNative').mockReturnValue(true);
		const nativeSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertTextWithNative').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'partial',
			sentiment: 'BULLISH',
			sentiment_score: 0.65,
			insights: ['Native indicator summary'],
		});

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(mcpSpy).not.toHaveBeenCalled();
		expect(nativeSpy).toHaveBeenCalledTimes(1);
		expect(result).toBeTruthy();
		expect(result.tradingViewEnrichmentApplied).toBe(true);
		expect(result.tradingViewEnrichmentStatus).toBe('partial');
		expect(result[ENRICHMENT_FAILURE_REASON]).toBeUndefined();
	});

	it('does not fall back to native enrichment when MARKET_ANALYSIS_PROVIDER=mcp', async () => {
		process.env.MARKET_ANALYSIS_PROVIDER = 'mcp';
		try {
			const httpError = new Error('TradingView MCP HTTP 421: Invalid Host header');
			httpError.httpStatusCode = 421;
			jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockRejectedValueOnce(httpError);
			const nativeSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertTextWithNative');

			const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
			expect(nativeSpy).not.toHaveBeenCalled();
			expect(result).toBeTruthy();
			expect(result[ENRICHMENT_FAILURE_REASON]).toBe('http_421');
		} finally {
			delete process.env.MARKET_ANALYSIS_PROVIDER;
		}
	});

	it('marks HTTP 421 responses as non-retryable while preserving http_421 failure reason', async () => {
		const service = new TradingViewMcpService({ url: 'https://example.invalid/mcp' });
		const originalFetch = global.fetch;
		global.fetch = jest.fn().mockResolvedValue({
			ok: false,
			status: 421,
			headers: { get: () => null },
			text: async () => 'Invalid Host header',
		});
		try {
			await expect(service._rpcRequest({ jsonrpc: '2.0', id: 1, method: 'ping' }))
				.rejects.toMatchObject({
					httpStatusCode: 421,
					retryable: false,
				});
		} finally {
			global.fetch = originalFetch;
		}
		const err = new Error('TradingView MCP HTTP 421: Invalid Host header');
		err.httpStatusCode = 421;
		err.retryable = false;
		expect(service._formatFailureReason(err)).toBe('http_421');
	});

	it('shouldFallbackToNative honors effective isEnabled() over raw ENABLE_TRADINGVIEW_MCP_ENRICHMENT env', () => {
		const originalFlag = process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT;
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'false';
		try {
			const service = new TradingViewMcpService();
			jest.spyOn(service, 'isEnabled').mockReturnValue(true);
			jest.spyOn(service, 'isBreakerOpen').mockReturnValue(false);
			expect(service.shouldFallbackToNative()).toBe(false);

			service.isEnabled.mockReturnValue(false);
			expect(service.shouldFallbackToNative()).toBe(true);

			delete process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT;
			expect(service.shouldFallbackToNative()).toBe(false);
		} finally {
			if (originalFlag === undefined) delete process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT;
			else process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = originalFlag;
		}
	});

	it('shares remaining enrichmentBudgetMs with native fallback and skips it when budget is exhausted', async () => {
		const nowSpy = jest.spyOn(Date, 'now');
		let currentTime = 1_000_000;
		nowSpy.mockImplementation(() => currentTime);
		jest.spyOn(tradingViewMcpService, 'getConfig').mockReturnValue({
			...tradingViewMcpService.getConfig(),
			enrichmentBudgetMs: 10000,
		});

		const httpError = new Error('TradingView MCP HTTP 421: Invalid Host header');
		httpError.httpStatusCode = 421;
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockImplementationOnce(async () => {
			currentTime += 6500;
			throw httpError;
		});
		const nativeSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertTextWithNative').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			sentiment: 'BULLISH',
			sentiment_score: 0.7,
			insights: ['Native indicator summary'],
		});

		await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(nativeSpy).toHaveBeenCalledWith(
			'BINANCE:BTCUSDT (1h) BUY',
			expect.objectContaining({ budgetMs: 3500 }),
		);

		nativeSpy.mockClear();
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockImplementationOnce(async () => {
			currentTime += 10500;
			throw httpError;
		});
		const exhaustedResult = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(nativeSpy).not.toHaveBeenCalled();
		expect(exhaustedResult[ENRICHMENT_FAILURE_REASON]).toBe('http_421');
	});

	it('records exactly one alert-path enrichment outcome across MCP failure and native fallback', async () => {
		const recordSpy = jest.spyOn(tradingViewMcpService, '_recordEnrichmentStatus');
		const httpError = new Error('TradingView MCP HTTP 421: Invalid Host header');
		httpError.httpStatusCode = 421;

		const mcpSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockRejectedValueOnce(httpError);
		const nativeSpy = jest.spyOn(tradingViewMcpService, 'enrichFromAlertTextWithNative').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			sentiment: 'BULLISH',
			sentiment_score: 0.72,
			insights: ['Native indicator summary'],
		});

		await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(mcpSpy).toHaveBeenCalledWith('BINANCE:BTCUSDT (1h) BUY', expect.objectContaining({ recordStatus: false }));
		expect(nativeSpy).toHaveBeenCalledWith('BINANCE:BTCUSDT (1h) BUY', expect.objectContaining({ recordStatus: false }));
		expect(recordSpy).toHaveBeenCalledTimes(1);
		expect(recordSpy).toHaveBeenCalledWith('full', null, { provider: 'native-fallback' });

		recordSpy.mockClear();
		mcpSpy.mockRejectedValueOnce(httpError);
		nativeSpy.mockResolvedValueOnce(null);

		await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(recordSpy).toHaveBeenCalledTimes(1);
		expect(recordSpy).toHaveBeenCalledWith('failed', 'http_421', { provider: 'native-fallback' });
	});

	it('skips recording status when recordStatus is false and breaker is open', async () => {
		const service = new TradingViewMcpService({
			breakerThreshold: 2,
			breakerCooldownMs: 60000,
		});
		service._recordFailure(new Error('timeout'));
		service._recordFailure(new Error('timeout'));
		const recordSpy = jest.spyOn(service, '_recordEnrichmentStatus');

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA', { recordStatus: false });
		expect(result).toBeNull();
		expect(recordSpy).not.toHaveBeenCalled();
	});

	it('skips recording status when recordStatus is false and MCP enrichment succeeds', async () => {
		const service = new TradingViewMcpService({ url: 'https://example.invalid/mcp' });
		jest.spyOn(service, 'callCoinAnalysis').mockResolvedValue({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '4h',
			current_price: 90000,
			recommendation: { action: 'BUY' },
			indicators: { rsi: 55 },
		});
		const recordSpy = jest.spyOn(service, '_recordEnrichmentStatus');

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA', { recordStatus: false });
		expect(result).toBeTruthy();
		expect(result.tradingViewEnrichmentApplied).toBe(true);
		expect(recordSpy).not.toHaveBeenCalled();
	});

	it('preserves TradingView/native sources when Gemini grounding succeeds with no sources', async () => {
		const providerSource = {
			title: 'Binance Spot (BTCUSDT)',
			url: 'https://www.binance.com/en/trade/BTCUSDT',
			snippet: 'Technical analysis (1h)',
		};
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			sentiment: 'BULLISH',
			sentiment_score: 0.72,
			insights: ['RSI 55'],
			sources: [providerSource],
		});
		groundAlert.mockResolvedValueOnce({
			sentiment: 'BULLISH',
			sentiment_score: 0.65,
			insights: ['Gemini context'],
			sources: [],
		});

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(result).toBeTruthy();
		expect(result.sources).toEqual([providerSource]);
	});

	it('merges and deduplicates provider and Gemini sources by URL through enrichAlert()', async () => {
		const providerSource = {
			title: 'TradingView (BINANCE:BTCUSDT)',
			url: 'https://www.tradingview.com/symbols/BINANCE-BTCUSDT/',
			snippet: 'Technical analysis (1h)',
		};
		const duplicateGeminiSource = {
			title: 'TradingView BTCUSDT Chart',
			url: 'https://www.tradingview.com/symbols/BINANCE-BTCUSDT/',
		};
		const uniqueGeminiSource = {
			title: 'CoinDesk',
			url: 'https://www.coindesk.com/markets/btc',
		};
		jest.spyOn(tradingViewMcpService, 'enrichFromAlertText').mockResolvedValueOnce({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			sentiment: 'BULLISH',
			sentiment_score: 0.8,
			insights: ['RSI 55'],
			sources: [providerSource],
		});
		groundAlert.mockResolvedValueOnce({
			sentiment: 'BULLISH',
			sentiment_score: 0.7,
			insights: ['Gemini context'],
			sources: [duplicateGeminiSource, uniqueGeminiSource],
		});

		const result = await enrichAlert({ text: 'BINANCE:BTCUSDT (1h) BUY' }, { useTradingViewData: true });
		expect(result).toBeTruthy();
		expect(result.sources).toEqual([providerSource, uniqueGeminiSource]);
	});
});
