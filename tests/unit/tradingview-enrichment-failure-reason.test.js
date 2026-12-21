/* global jest, describe, it, beforeEach, expect */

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
});
