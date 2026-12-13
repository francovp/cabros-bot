'use strict';

jest.mock('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol', () => {
	const actual = jest.requireActual('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol');
	return {
		...actual,
		fetchCryptoPrice: jest.fn(),
		fetchEquityPrice: jest.fn(),
	};
});

jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({ tradingViewMcpService: {
	isEnabled: jest.fn(),
	isBreakerOpen: jest.fn(),
	callCoinAnalysis: jest.fn(),
	callMultiTimeframeAnalysis: jest.fn(),
} }));

jest.mock('../../src/services/marketData/NativeMarketAnalysisService', () => ({
	nativeMarketAnalysisService: { analyzeSymbol: jest.fn(), analyzeMultiTimeframe: jest.fn() },
}));

jest.mock('../../src/services/storage/NewsAnalysisStorageService', () => ({
	isEnabled: jest.fn(),
	listAnalyses: jest.fn(),
	stripUndefinedFieldsDeep: (obj) => obj,
}));

jest.mock('../../src/services/storage/firestoreConfig', () => ({
	isFirestoreConfigured: jest.fn(() => false),
}));

const {
	fetchCryptoPrice,
	fetchEquityPrice,
} = require('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol');
const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const { nativeMarketAnalysisService } = require('../../src/services/marketData/NativeMarketAnalysisService');
const newsAnalysisStorageService = require('../../src/services/storage/NewsAnalysisStorageService');
const {
	premarketBriefService,
	parseSymbolsInput,
	formatPremarketMessages,
} = require('../../src/services/premarket/PremarketBriefService');
const { premarketCommand } = require('../../src/controllers/commands');

describe('PremarketBriefService and /premarket command (#849)', () => {
	const originalLimit = process.env.PREMARKET_DAILY_LIMIT;

	beforeEach(() => {
		jest.clearAllMocks();
		premarketBriefService.resetForTesting();
		delete process.env.PREMARKET_DAILY_LIMIT;

		tradingViewMcpService.isEnabled.mockReturnValue(true);
		tradingViewMcpService.isBreakerOpen.mockReturnValue(false);
		newsAnalysisStorageService.isEnabled.mockReturnValue(true);
		newsAnalysisStorageService.listAnalyses.mockResolvedValue({
			analyses: [
				{ title: 'Overnight catalyst headline', eventCategory: 'earnings', sentiment: 'positive', createdAt: '2026-12-09T08:00:00.000Z' },
			],
		});
		fetchCryptoPrice.mockResolvedValue({ price: 95000, changePercent24h: 2.5, symbol: 'BTCUSDT' });
		fetchEquityPrice.mockResolvedValue({ price: 142.5, change: 1.5, percentChange: 1.06, currency: 'USD', symbol: 'NVDA', exchange: 'NASDAQ' });
	});

	afterAll(() => {
		if (originalLimit === undefined) delete process.env.PREMARKET_DAILY_LIMIT;
		else process.env.PREMARKET_DAILY_LIMIT = originalLimit;
	});

	test('resolves exact aliases, ignores prefix-only aliases, and preserves explicit exchange', () => {
		const parsed = parseSymbolsInput('NVDA, BINANCE:BTCUSDT, XAUUSD, GOLD, EUR, BYBIT:BTCUSDT');
		expect(parsed.map((p) => p.canonical)).toEqual([
			'NASDAQ:NVDA',
			'BINANCE:BTCUSDT',
			'TVC:GOLD',
			'NASDAQ:EUR',
			'BYBIT:BTCUSDT',
		]);
		expect(parsed[2].aliasMatched).toBe(true);
		expect(parsed[3].aliasMatched).toBe(false);
	});

	test('escapes brackets in MarkdownV2 keyLevels', () => {
		const messages = formatPremarketMessages({
			cached: false,
			asOf: '2026-12-09T12:00:00.000Z',
			symbols: [{
				requested: 'NVDA',
				canonical: 'NASDAQ:NVDA',
				data: 'available',
				price: { available: true, price: 142.5 },
				keyLevels: { status: 'available', support: [140], resistance: [150] },
				HTFAlignment: 'bullish',
				expectedOpeningRange: { status: 'unavailable' },
				overnightNews: [],
				macroEvents: { status: 'unavailable', events: [] },
			}],
		});
		expect(messages[0]).toContain('S \\[140\\] \\| R \\[150\\]');
	});

	test('generates combined brief in parallel and fails open per symbol when TradingView has no data', async () => {
		tradingViewMcpService.callCoinAnalysis.mockImplementation(async ({ symbol }) => {
			if (symbol === 'GOLD') {
				throw new Error('Symbol not found in TradingView');
			}
			return {
				support_resistance: { nearest_support: 100, support_1: 95, nearest_resistance: 150 },
				indicators: { atr: 4.5 },
				recommendation: 'bullish',
			};
		});
		tradingViewMcpService.callMultiTimeframeAnalysis.mockImplementation(async ({ symbol }) => {
			if (symbol === 'GOLD') {
				throw new Error('Symbol not found in TradingView');
			}
			return { alignment: 'bullish' };
		});

		const brief = await premarketBriefService.generateBrief({
			symbols: 'NVDA,BINANCE:BTCUSDT,XAUUSD',
		});

		expect(brief.ok).toBe(true);
		expect(brief.cached).toBe(false);
		expect(brief.generatedAt).toBeTruthy();
		expect(brief.asOf).toBe(brief.generatedAt);
		expect(brief.symbols).toHaveLength(3);

		const nvda = brief.symbols.find((s) => s.canonical === 'NASDAQ:NVDA');
		const btc = brief.symbols.find((s) => s.canonical === 'BINANCE:BTCUSDT');
		const gold = brief.symbols.find((s) => s.canonical === 'TVC:GOLD');

		expect(nvda.data).toBe('available');
		expect(nvda.HTFAlignment).toBe('bullish');
		expect(nvda.keyLevels.support).toEqual([100, 95]);
		expect(nvda.keyLevels.resistance).toEqual([150]);
		expect(nvda.expectedOpeningRange).toEqual({ status: 'available', atr: 4.5 });
		expect(nvda.overnightNews[0].title).toBe('Overnight catalyst headline');
		expect(nvda.macroEvents.status).toBe('unavailable');

		expect(btc.data).toBe('available');
		expect(gold.data).toBe('unavailable');
		expect(gold.HTFAlignment).toBe('unavailable');
	});

	test('returns 24h cached brief on second call and bypasses cache when fresh=true', async () => {
		tradingViewMcpService.callCoinAnalysis.mockResolvedValue({
			key_levels: { support: [90000], resistance: [98000] },
		});
		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValue({ alignment: 'bullish' });

		const first = await premarketBriefService.generateBrief({ symbols: 'BINANCE:BTCUSDT' });
		expect(first.cached).toBe(false);
		const firstCallCount = tradingViewMcpService.callCoinAnalysis.mock.calls.length;

		const second = await premarketBriefService.generateBrief({ symbols: 'BINANCE:BTCUSDT' });
		expect(second.cached).toBe(true);
		expect(second.asOf).toBe(first.asOf);
		expect(tradingViewMcpService.callCoinAnalysis.mock.calls.length).toBe(firstCallCount);

		const refreshed = await premarketBriefService.generateBrief({ symbols: 'BINANCE:BTCUSDT', fresh: true });
		expect(refreshed.cached).toBe(false);
		expect(tradingViewMcpService.callCoinAnalysis.mock.calls.length).toBeGreaterThan(firstCallCount);
	});

	test('isolates cached briefs when auto mode switches providers and switches back', async () => {
		tradingViewMcpService.callCoinAnalysis.mockResolvedValue({ recommendation: 'bullish' });
		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValue({ alignment: 'bullish' });
		nativeMarketAnalysisService.analyzeSymbol.mockResolvedValue({ recommendation: 'bearish' });
		nativeMarketAnalysisService.analyzeMultiTimeframe.mockResolvedValue({ alignment: 'bearish' });
		const first = await premarketBriefService.generateBrief({ symbols: 'BINANCE:BTCUSDT' });
		expect(first.cached).toBe(false);
		expect(first.symbols[0].analysisProvider).toBe('tradingview-mcp');
		const calls = tradingViewMcpService.callCoinAnalysis.mock.calls.length;
		tradingViewMcpService.isBreakerOpen.mockReturnValue(true);
		const native = await premarketBriefService.generateBrief({ symbols: 'BINANCE:BTCUSDT' });
		expect(native.cached).toBe(false);
		expect(native.symbols[0].analysisProvider).toBe('native-market-analysis');
		expect(native.symbols[0].HTFAlignment).toBe('bearish');
		expect(tradingViewMcpService.callCoinAnalysis).toHaveBeenCalledTimes(calls);
		tradingViewMcpService.isBreakerOpen.mockReturnValue(false);
		const again = await premarketBriefService.generateBrief({ symbols: 'BINANCE:BTCUSDT' });
		expect(again.cached).toBe(true);
		expect(again.asOf).toBe(first.asOf);
		expect(again.symbols[0].HTFAlignment).toBe('bullish');
	});

	test('chunks MarkdownV2 messages when >20 symbols are provided', () => {
		const symbols = Array.from({ length: 25 }, (_, i) => ({
			requested: `SYM${i + 1}`,
			canonical: `NASDAQ:SYM${i + 1}`,
			data: 'available',
			price: { available: true, price: 100 + i },
			keyLevels: { status: 'unavailable', support: [], resistance: [] },
			HTFAlignment: 'neutral',
			expectedOpeningRange: { status: 'unavailable' },
			overnightNews: [],
			macroEvents: { status: 'unavailable', events: [] },
		}));

		const chunks = formatPremarketMessages({
			cached: false,
			asOf: '2026-12-09T12:00:00.000Z',
			symbols,
		});

		expect(chunks.length).toBe(2);
		expect(chunks[0]).toContain('SYM1');
		expect(chunks[0]).toContain('SYM20');
		expect(chunks[1]).toContain('SYM21');
		expect(chunks[1]).toContain('SYM25');
	});

	test('extracts object-shaped MTF alignment and bounds oversized headlines under 4096 chars', async () => {
		tradingViewMcpService.callCoinAnalysis.mockResolvedValue({
			market_structure: { trend: 'bearish' },
		});
		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValue({
			alignment: { status: 'bullish' },
			recommendation: { action: 'BUY' },
		});
		newsAnalysisStorageService.listAnalyses.mockResolvedValue({
			analyses: [{ title: 'A'.repeat(5000), createdAt: '2026-12-09T08:00:00.000Z' }],
		});

		const brief = await premarketBriefService.generateBrief({ symbols: 'NVDA' });
		expect(brief.symbols[0].HTFAlignment).toBe('bullish');

		const messages = formatPremarketMessages(brief);
		expect(messages).toHaveLength(1);
		expect(messages[0].length).toBeLessThanOrEqual(4096);
	});

	test('/premarket Telegram command enforces PREMARKET_DAILY_LIMIT (default 3) per chat', async () => {
		tradingViewMcpService.callCoinAnalysis.mockResolvedValue({ recommendation: 'bullish' });
		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValue({ alignment: 'bullish' });

		const replies = [];
		const ctx = {
			chat: { id: 987654 },
			message: { text: '/premarket BINANCE:BTCUSDT', chat: { id: 987654 } },
			update: { message: { text: '/premarket BINANCE:BTCUSDT', chat: { id: 987654 } } },
			reply: jest.fn(async (text, opts) => {
				replies.push({ text, opts });
			}),
		};

		await premarketCommand(ctx);
		await premarketCommand(ctx);
		await premarketCommand(ctx);
		await premarketCommand(ctx); // 4th call should hit daily limit

		expect(replies).toHaveLength(4);
		expect(replies[0].opts.parse_mode).toBe('MarkdownV2');
		expect(replies[3].text.toLowerCase()).toContain('daily limit reached');
		expect(replies[3].text).toContain('\\~');
	});

	test('preserves equity price routing for forex aliases like EURUSD', async () => {
		tradingViewMcpService.callCoinAnalysis.mockResolvedValue({ recommendation: 'neutral' });
		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValue({ alignment: 'neutral' });

		const brief = await premarketBriefService.generateBrief({ symbols: 'EURUSD' });
		expect(brief.symbols[0].canonical).toBe('FX_IDC:EURUSD');
		expect(brief.symbols[0].assetClass).toBe('fx');
		expect(fetchEquityPrice).toHaveBeenCalledWith('EURUSD', 'FX_IDC', expect.any(Object));
	});
});
