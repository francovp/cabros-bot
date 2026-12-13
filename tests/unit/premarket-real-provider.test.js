'use strict';

jest.mock('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol', () => ({
	...jest.requireActual('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol'),
	fetchCryptoPrice: jest.fn(async () => ({ price: 1 })),
}));
jest.mock('../../src/services/storage/NewsAnalysisStorageService', () => ({
	isEnabled: () => false, stripUndefinedFieldsDeep: obj => obj,
}));
jest.mock('../../src/services/storage/firestoreConfig', () => ({ isFirestoreConfigured: () => false }));

const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const { PremarketBriefService } = require('../../src/services/premarket/PremarketBriefService');

test('generates an auto-mode brief through the real TradingView singleton export', async () => {
	jest.spyOn(tradingViewMcpService, 'isEnabled').mockReturnValue(true);
	jest.spyOn(tradingViewMcpService, 'isBreakerOpen').mockReturnValue(false);
	jest.spyOn(tradingViewMcpService, 'callCoinAnalysis').mockResolvedValue({ recommendation: 'bullish' });
	jest.spyOn(tradingViewMcpService, 'callMultiTimeframeAnalysis').mockResolvedValue({ alignment: 'bullish' });
	try {
		const brief = await new PremarketBriefService().generateBrief({ symbols: 'BINANCE:BTCUSDT' });
		expect(brief.symbols[0].analysisProvider).toBe('tradingview-mcp');
		expect(brief.symbols[0].HTFAlignment).toBe('bullish');
	} finally {
		jest.restoreAllMocks();
	}
});
