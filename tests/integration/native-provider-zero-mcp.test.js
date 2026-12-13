'use strict';

const { TradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const { nativeMarketAnalysisService } = require('../../src/services/marketData/NativeMarketAnalysisService');
const { createReadinessService } = require('../../src/lib/readiness');

function makeKlines(count = 60, base = 30000, intervalMs = 3600_000) {
	const t0 = 1700000000000;
	return Array.from({ length: count }, (_, i) => {
		const c = base + i * 50;
		return [t0 + i * intervalMs, String(c - 10), String(c + 40), String(c - 40), String(c), '250', t0 + (i + 1) * intervalMs - 1];
	});
}

describe('Zero TradingView MCP outbound calls in native provider mode (#1590)', () => {
	const originalProvider = process.env.MARKET_ANALYSIS_PROVIDER;
	const originalFetch = global.fetch;

	beforeEach(() => {
		process.env.MARKET_ANALYSIS_PROVIDER = 'native';
		global.fetch = jest.fn(async (url) => {
			if (String(url).toLowerCase().includes('tradingview')) {
				throw new Error(`Unexpected outbound TradingView MCP call: ${url}`);
			}
			if (String(url).includes('/api/v3/ticker/24hr')) {
				return {
					ok: true,
					status: 200,
					json: async () => [
						{ symbol: 'BTCUSDT', lastPrice: '33000', priceChangePercent: '3.2', quoteVolume: '90000000' },
						{ symbol: 'ETHUSDT', lastPrice: '2200', priceChangePercent: '-1.5', quoteVolume: '40000000' },
					],
				};
			}
			if (String(url).includes('/api/v3/klines')) {
				const interval = new URL(url).searchParams.get('interval');
				const hours = { '15m': 0.25, '1h': 1, '4h': 4, '1d': 24 };
				return {
					ok: true,
					status: 200,
					json: async () => makeKlines(60, 30000, hours[interval] * 3600_000),
				};
			}
			throw new Error(`Unexpected fetch URL: ${url}`);
		});
		nativeMarketAnalysisService._fetch = global.fetch;
	});

	afterEach(() => {
		if (originalProvider === undefined) delete process.env.MARKET_ANALYSIS_PROVIDER;
		else process.env.MARKET_ANALYSIS_PROVIDER = originalProvider;
		global.fetch = originalFetch;
		nativeMarketAnalysisService._fetch = originalFetch;
	});

	test('executes analysis, MTF, volume confirmation, scanner, strategy research, and readiness with zero TradingView calls', async () => {
		const mcpService = new TradingViewMcpService({
			fetchImpl: global.fetch,
			url: 'https://tradingview-mcp.blocked.example/mcp',
		});

		expect(mcpService.startWarmupScheduler()).toBe(false);

		const coin = await mcpService.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '4h' });
		expect(coin.provider).toBe('native-market-analysis');
		expect(coin.status).toBe('ok');

		const mtf = await mcpService.callMultiTimeframeAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE' });
		expect(mtf.provider).toBe('native-market-analysis');
		expect(mtf.status).toBe('ok');

		const vol = await mcpService.callVolumeConfirmation({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		expect(vol.provider).toBe('native-market-analysis');
		expect(vol.status).toBe('ok');

		const scan = await mcpService.callScanTool('top_gainers', { exchange: 'BINANCE', limit: 1 });
		expect(scan.provider).toBe('native-market-analysis');
		expect(scan.results[0].symbol).toBe('BTCUSDT');

		const research = await mcpService.callStrategyResearch('backtest_strategy', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategy: 'ut_bot',
			timeframe: '4h',
		});
		expect(research.provider).toBe('native-strategy-research');
		expect(research.status).toBe('ok');

		const multiAgent = await mcpService.callMultiAgentAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		expect(multiAgent.supported).toBe(false);
		expect(multiAgent.status).toBe('unsupported');

		const readinessService = createReadinessService({ cacheTtlMs: 0 });
		const readiness = await readinessService.collectReadiness({ force: true });
		expect(readiness.dependencies.tradingViewMcp.skipped).toBe(true);
		expect(readiness.dependencies.tradingViewMcp.reason).toBe('native_provider_active');

		const calledUrls = global.fetch.mock.calls.map((c) => String(c[0]));
		expect(calledUrls.some((u) => u.includes('tradingview'))).toBe(false);
	});
});
