'use strict';

jest.mock('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol', () => {
	const actual = jest.requireActual('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol');
	return {
		...actual,
		fetchCryptoPrice: jest.fn(),
		fetchEquityPrice: jest.fn(),
	};
});

jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({
	tradingViewMcpService: {
		isEnabled: jest.fn(),
		isBreakerOpen: jest.fn(),
		callCoinAnalysis: jest.fn(),
		callMultiTimeframeAnalysis: jest.fn(),
	},
}));

jest.mock('../../src/services/marketData/NativeMarketAnalysisService', () => ({
	nativeMarketAnalysisService: {
		analyzeSymbol: jest.fn(),
		analyzeMultiTimeframe: jest.fn(),
	},
}));

jest.mock('../../src/services/storage/NewsAnalysisStorageService', () => ({
	isEnabled: jest.fn(() => false),
	listAnalyses: jest.fn(async () => ({ analyses: [] })),
	stripUndefinedFieldsDeep: (obj) => obj,
}));

jest.mock('../../src/services/storage/firestoreConfig', () => ({
	isFirestoreConfigured: jest.fn(() => false),
}));

const { fetchCryptoPrice } = require('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol');
const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const { nativeMarketAnalysisService } = require('../../src/services/marketData/NativeMarketAnalysisService');
const {
	PremarketBriefService,
	extractHtfAlignmentDetails,
	formatPremarketMessages,
	formatSymbolSectionMarkdownV2,
} = require('../../src/services/premarket/PremarketBriefService');

describe('PremarketBriefService HTF coverage and confirmation (#1736)', () => {
	let service;

	beforeEach(() => {
		jest.clearAllMocks();
		service = new PremarketBriefService();
		tradingViewMcpService.isEnabled.mockReturnValue(true);
		tradingViewMcpService.isBreakerOpen.mockReturnValue(true); // route auto mode to native
		fetchCryptoPrice.mockResolvedValue({ price: 95000, changePercent24h: 1.5, symbol: 'BTCUSDT' });
	});

	test('distinguishes 1-of-4 partial native MTF result from 4-of-4 confirmed native MTF result', async () => {
		nativeMarketAnalysisService.analyzeSymbol.mockResolvedValue({ status: 'ok', recommendation: 'BUY' });
		nativeMarketAnalysisService.analyzeMultiTimeframe.mockResolvedValueOnce({
			supported: true,
			status: 'ok',
			provider: 'native-market-analysis',
			alignment: {
				status: 'bullish',
				confidence: 'low',
				reason: 'insufficient_timeframe_coverage',
				partial: true,
				coverage: 0.25,
				confirmedMultiTimeframe: false,
			},
			summary: {
				evaluated: 1,
				total: 4,
				missing: 3,
				coverage: 0.25,
				bullish: 1,
				bearish: 0,
			},
		});

		const partialBrief = await service.generateBrief({ symbols: 'BINANCE:BTCUSDT', fresh: true });
		const partialSym = partialBrief.symbols[0];
		expect(partialSym.HTFAlignment).toBe('bullish');
		expect(partialSym.HTFAlignmentDetails).toEqual({
			status: 'bullish',
			source: 'multi_timeframe',
			confidence: 'low',
			reason: 'insufficient_timeframe_coverage',
			partial: true,
			coverage: 0.25,
			evaluated: 1,
			total: 4,
			missing: 3,
			confirmedMultiTimeframe: false,
		});
		const partialText = formatPremarketMessages(partialBrief)[0];
		expect(partialText).toContain('• HTF: `bullish` \\(1/4, 25%, confidence: low, partial, unconfirmed\\)');

		nativeMarketAnalysisService.analyzeMultiTimeframe.mockResolvedValueOnce({
			supported: true,
			status: 'ok',
			provider: 'native-market-analysis',
			alignment: {
				status: 'bullish',
				confidence: 'high',
				reason: 'full_timeframe_agreement',
				partial: false,
				coverage: 1,
				confirmedMultiTimeframe: true,
			},
			summary: {
				evaluated: 4,
				total: 4,
				missing: 0,
				coverage: 1,
				bullish: 4,
				bearish: 0,
			},
		});

		const fullBrief = await service.generateBrief({ symbols: 'BINANCE:BTCUSDT', fresh: true });
		const fullSym = fullBrief.symbols[0];
		expect(fullSym.HTFAlignment).toBe('bullish');
		expect(fullSym.HTFAlignmentDetails).toEqual({
			status: 'bullish',
			source: 'multi_timeframe',
			confidence: 'high',
			reason: 'full_timeframe_agreement',
			partial: false,
			coverage: 1,
			evaluated: 4,
			total: 4,
			missing: 0,
			confirmedMultiTimeframe: true,
		});
		const fullText = formatPremarketMessages(fullBrief)[0];
		expect(fullText).toContain('• HTF: `bullish` \\(4/4, 100%, confidence: high, confirmed\\)');
		expect(partialText).not.toEqual(fullText);
	});

	test('preserves mixed multi-timeframe evidence without flattening to neutral or confirmed', () => {
		const details = extractHtfAlignmentDetails(
			{
				alignment: {
					status: 'mixed',
					confidence: 'low',
					reason: 'mixed_timeframe_signals',
					partial: false,
					coverage: 1,
					confirmedMultiTimeframe: true, // invalid for mixed; must clamp to false
				},
				summary: {
					evaluated: 4,
					total: 4,
					missing: 0,
					coverage: 1,
					bullish: 2,
					bearish: 2,
				},
			},
			null,
			null,
		);
		expect(details.status).toBe('mixed');
		expect(details.confirmedMultiTimeframe).toBe(false);
		expect(details.confidence).toBe('low');
		const line = formatSymbolSectionMarkdownV2({
			canonical: 'BINANCE:BTCUSDT',
			data: 'available',
			price: { available: false },
			keyLevels: { status: 'unavailable' },
			HTFAlignment: details.status,
			HTFAlignmentDetails: details,
			expectedOpeningRange: { status: 'unavailable' },
			overnightNews: [],
		});
		expect(line).toContain('• HTF: `mixed` \\(4/4, 100%, confidence: low, unconfirmed\\)');
	});

	test('marks single-timeframe fallback as partial, low confidence, and unconfirmed', async () => {
		nativeMarketAnalysisService.analyzeSymbol
			.mockResolvedValueOnce({ status: 'ok', recommendation: 'BUY' }) // 1D
			.mockRejectedValueOnce(new Error('4h unavailable')); // 4h
		nativeMarketAnalysisService.analyzeMultiTimeframe.mockRejectedValueOnce(new Error('MTF unavailable'));

		const brief = await service.generateBrief({ symbols: 'BINANCE:BTCUSDT', fresh: true });
		const sym = brief.symbols[0];
		expect(sym.HTFAlignment).toBe('bullish');
		expect(sym.HTFAlignmentDetails).toEqual({
			status: 'bullish',
			source: 'single_timeframe_fallback',
			confidence: 'low',
			reason: 'single_timeframe_fallback',
			partial: true,
			coverage: 0.5,
			evaluated: 1,
			total: 2,
			missing: 1,
			confirmedMultiTimeframe: false,
		});
		const text = formatPremarketMessages(brief)[0];
		expect(text).toContain('• HTF: `bullish` \\(1/2, 50%, confidence: low, partial, unconfirmed\\)');
	});

	test('keeps dual-timeframe fallback unconfirmed (unknown confirmation) and preserves conflict reason', () => {
		const agreed = extractHtfAlignmentDetails(
			null,
			{ recommendation: 'BUY' },
			{ recommendation: 'STRONG_BUY' },
		);
		expect(agreed.status).toBe('bullish');
		expect(agreed.source).toBe('dual_timeframe_fallback');
		expect(agreed.confidence).toBe('unknown');
		expect(agreed.confirmedMultiTimeframe).toBeNull();

		const conflicted = extractHtfAlignmentDetails(
			null,
			{ recommendation: 'BUY' },
			{ recommendation: 'SELL' },
		);
		expect(conflicted.status).toBe('neutral');
		expect(conflicted.reason).toBe('conflicting_timeframe_signals');
		expect(conflicted.confirmedMultiTimeframe).toBeNull();
	});

	test('keeps unknown MCP metadata explicit and never labels it confirmed', async () => {
		tradingViewMcpService.isBreakerOpen.mockReturnValue(false); // route auto mode to MCP
		tradingViewMcpService.callCoinAnalysis.mockResolvedValue({ recommendation: 'bullish' });
		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValue({ alignment: 'bullish' });

		const brief = await service.generateBrief({ symbols: 'BINANCE:BTCUSDT', fresh: true });
		const sym = brief.symbols[0];
		expect(sym.HTFAlignment).toBe('bullish');
		expect(sym.HTFAlignmentDetails).toEqual({
			status: 'bullish',
			source: 'multi_timeframe',
			confidence: 'unknown',
			reason: null,
			partial: null,
			coverage: null,
			evaluated: null,
			total: null,
			missing: null,
			confirmedMultiTimeframe: null,
		});
		const text = formatPremarketMessages(brief)[0];
		expect(text).toContain('• HTF: `bullish` \\(confidence: unknown, confirmation: unknown\\)');
	});

	test('preserves numeric confidence supplied by the MCP provider and rejects out-of-range numbers', async () => {
		tradingViewMcpService.isBreakerOpen.mockReturnValue(false); // route auto mode to MCP
		tradingViewMcpService.callCoinAnalysis.mockResolvedValue({ recommendation: 'bullish' });
		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValue({
			alignment: { status: 'bullish', confidence: 78 },
			recommendation: { action: 'BUY' },
			confluences: ['Weekly and Daily aligned'],
		});

		const brief = await service.generateBrief({ symbols: 'BINANCE:BTCUSDT', fresh: true });
		const sym = brief.symbols[0];
		expect(sym.HTFAlignment).toBe('bullish');
		expect(sym.HTFAlignmentDetails).toEqual({
			status: 'bullish',
			source: 'multi_timeframe',
			confidence: 78,
			reason: null,
			partial: null,
			coverage: null,
			evaluated: null,
			total: null,
			missing: null,
			confirmedMultiTimeframe: null,
		});
		const text = formatPremarketMessages(brief)[0];
		expect(text).toContain('• HTF: `bullish` \\(confidence: 78, confirmation: unknown\\)');

		const invalidNum = extractHtfAlignmentDetails(
			{ alignment: { status: 'bullish', confidence: 150 } },
			null,
			null,
		);
		expect(invalidNum.confidence).toBe('unknown');

		const stringNum = extractHtfAlignmentDetails(
			{ alignment: { status: 'bullish', confidence: '64.5' } },
			null,
			null,
		);
		expect(stringNum.confidence).toBe(64.5);
	});

	test('never confirms when evaluated < 2 or total < 2 even if source claims confirmedMultiTimeframe=true', () => {
		const single = extractHtfAlignmentDetails(
			{
				alignment: { status: 'bullish', confidence: 'high', confirmedMultiTimeframe: true },
				summary: { evaluated: 1, total: 4, missing: 3, coverage: 0.25 },
			},
			null,
			null,
		);
		expect(single.confirmedMultiTimeframe).toBe(false);

		const singleRequest = extractHtfAlignmentDetails(
			{
				alignment: { status: 'bullish', confidence: 'high', confirmedMultiTimeframe: true },
				summary: { evaluated: 1, total: 1, missing: 0, coverage: 1 },
			},
			null,
			null,
		);
		expect(singleRequest.confirmedMultiTimeframe).toBe(false);
	});

	test('formats cached legacy brief without HTFAlignmentDetails as metadata: unknown', () => {
		const legacyBrief = {
			cached: true,
			asOf: '2026-12-20T12:00:00.000Z',
			symbols: [{
				requested: 'BTCUSDT',
				canonical: 'BINANCE:BTCUSDT',
				data: 'available',
				price: { available: true, price: 95000 },
				keyLevels: { status: 'unavailable', support: [], resistance: [] },
				HTFAlignment: 'bullish',
				expectedOpeningRange: { status: 'unavailable' },
				overnightNews: [],
				macroEvents: { status: 'unavailable', events: [] },
			}],
		};
		const text = formatPremarketMessages(legacyBrief)[0];
		expect(text).toContain('• HTF: `bullish` \\(metadata: unknown\\)');
		expect(text).not.toContain(', confirmed');
	});

	test('leaves missing data as unavailable rather than falsely bearish or neutral', () => {
		const details = extractHtfAlignmentDetails(null, null, null);
		expect(details.status).toBe('unavailable');
		expect(details.source).toBe('unavailable');
		expect(details.confirmedMultiTimeframe).toBe(false);
		const line = formatSymbolSectionMarkdownV2({
			canonical: 'BINANCE:BTCUSDT',
			data: 'unavailable',
			price: { available: false },
			keyLevels: { status: 'unavailable' },
			HTFAlignment: 'unavailable',
			HTFAlignmentDetails: details,
			expectedOpeningRange: { status: 'unavailable' },
			overnightNews: [],
		});
		expect(line).toContain('• HTF: `unavailable`');
	});
});
