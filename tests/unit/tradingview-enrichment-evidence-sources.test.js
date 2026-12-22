/* global describe, it, expect */

'use strict';

const { TradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');

describe('TradingView enrichment evidence sources (issue #1636)', () => {
	it('populates TradingView chart evidence source for MCP-backed enrichment', () => {
		const service = new TradingViewMcpService();
		const enriched = service._toEnrichedAlert(
			'BINANCE:BTCUSDT(240) pasó a señal de COMPRA',
			{ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '4h', side: 'BUY' },
			{
				price_data: { current_price: 90000, high: 91000, low: 89000 },
				rsi: { value: 55, signal: 'neutral' },
			},
			null,
			null,
			null,
			'full',
			{ requestedExchange: 'BINANCE', requestedExchangeMappedTo: null },
		);

		expect(Array.isArray(enriched.sources)).toBe(true);
		expect(enriched.sources.length).toBeGreaterThanOrEqual(1);
		expect(enriched.sources[0]).toEqual(
			expect.objectContaining({
				title: expect.stringContaining('TradingView'),
				url: 'https://www.tradingview.com/symbols/BINANCE-BTCUSDT/',
			}),
		);
	});

	it('populates accurate Binance Spot evidence source for native-market-analysis crypto fallback', () => {
		const service = new TradingViewMcpService();
		const enriched = service._toEnrichedAlert(
			'BINANCE:BTCUSDT(240) pasó a señal de VENTA',
			{ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '4h', side: 'SELL' },
			{
				provider: 'native-market-analysis',
				dataSource: 'binance-spot',
				price_data: { current_price: 89500, high: 90000, low: 89000 },
				rsi: { value: 42.8 },
			},
			null,
			null,
			{
				supported: true,
				status: 'ok',
				provider: 'native-market-analysis',
				timeframes: { '15m': { bias: 'bearish' } },
			},
			'full',
			{ requestedExchange: 'BINANCE', requestedExchangeMappedTo: null },
		);

		expect(Array.isArray(enriched.sources)).toBe(true);
		expect(enriched.sources.length).toBeGreaterThanOrEqual(1);
		expect(enriched.sources[0]).toEqual(
			expect.objectContaining({
				title: expect.stringContaining('Binance Spot'),
				url: 'https://www.binance.com/en/trade/BTCUSDT',
			}),
		);
		// Must not claim TradingView as the source when analysis came from native fallback.
		expect(enriched.sources.some((s) => {
			if (!s.url) return false;
			const host = new URL(s.url).hostname.toLowerCase();
			return host === 'tradingview.com' || host.endsWith('.tradingview.com');
		})).toBe(false);
	});

	it('populates accurate Twelve Data evidence source for native-market-analysis equity fallback', () => {
		const service = new TradingViewMcpService();
		const enriched = service._toEnrichedAlert(
			'NASDAQ:AAPL(60) pasó a señal de COMPRA',
			{ symbol: 'AAPL', exchange: 'NASDAQ', timeframe: '1h', side: 'BUY' },
			{
				provider: 'native-market-analysis',
				dataSource: 'twelve-data',
				price_data: { current_price: 250, high: 252, low: 248 },
				rsi: { value: 58 },
			},
			null,
			null,
			null,
			'partial',
			{ requestedExchange: 'NASDAQ', requestedExchangeMappedTo: null },
		);

		expect(Array.isArray(enriched.sources)).toBe(true);
		expect(enriched.sources.length).toBe(1);
		expect(enriched.sources[0]).toEqual(
			expect.objectContaining({
				title: expect.stringContaining('Twelve Data'),
				url: 'https://twelvedata.com/',
			}),
		);
	});

	it('uses URL-safe encoding for symbols with special characters', () => {
		const service = new TradingViewMcpService();
		const enriched = service._toEnrichedAlert(
			'BTC/USDT (1h) BUY',
			{ symbol: 'BTC/USDT', exchange: 'BINANCE', timeframe: '1h', side: 'BUY' },
			{
				price_data: { current_price: 90000 },
			},
		);

		expect(enriched.sources.length).toBe(1);
		expect(() => new URL(enriched.sources[0].url)).not.toThrow();
	});
});
