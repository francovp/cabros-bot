'use strict';

const crypto = require('node:crypto');
const documents = new Map();
jest.mock('firebase-admin', () => ({ firestore: jest.fn() }));
jest.mock('../../src/services/storage/firestoreConfig', () => ({ isFirestoreConfigured: () => true }));
jest.mock('../../src/services/storage/firebaseAdminCredentials', () => ({ initializeFirebaseAdminApp: jest.fn() }));
jest.mock('../../src/lib/fireAndForget', () => ({ fireAndForget: (_name, fn) => fn() }));
jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({ tradingViewMcpService: {
	isEnabled: jest.fn(() => true), isBreakerOpen: jest.fn(() => false),
	callCoinAnalysis: jest.fn(async () => ({ recommendation: 'bullish' })),
	callMultiTimeframeAnalysis: jest.fn(async () => ({ alignment: 'bullish' })),
} }));
jest.mock('../../src/services/marketData/NativeMarketAnalysisService', () => ({ nativeMarketAnalysisService: {
	analyzeSymbol: jest.fn(async () => ({ recommendation: 'bearish' })),
	analyzeMultiTimeframe: jest.fn(async () => ({ alignment: 'bearish' })),
} }));
jest.mock('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol', () => ({
	...jest.requireActual('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol'),
	fetchCryptoPrice: jest.fn(async () => ({ price: 1 })), fetchEquityPrice: jest.fn(),
}));
jest.mock('../../src/services/storage/NewsAnalysisStorageService', () => ({
	isEnabled: () => false, stripUndefinedFieldsDeep: obj => obj,
}));

const admin = require('firebase-admin');
const { tradingViewMcpService: tv } = require('../../src/services/tradingview/TradingViewMcpService');
const { PremarketBriefService } = require('../../src/services/premarket/PremarketBriefService');

test('Firestore entries survive a restart without crossing providers or using the legacy key', async () => {
	documents.clear();
	admin.firestore.mockReturnValue({ collection: () => ({ doc: key => ({
		get: async () => ({ exists: documents.has(key), data: () => documents.get(key) }),
		set: async value => documents.set(key, value),
	}) }) });
	const legacyKey = crypto.createHash('sha256').update('BINANCE:BTCUSDT').digest('hex');
	documents.set(legacyKey, { expiresAt: '2999-01-01T00:00:00Z', symbols: [{ HTFAlignment: 'legacy' }] });
	const tvBrief = await new PremarketBriefService().generateBrief({ symbols: 'BINANCE:BTCUSDT' });
	expect(tvBrief.cached).toBe(false);
	expect(tvBrief.symbols[0].analysisProvider).toBe('tradingview-mcp');
	tv.isBreakerOpen.mockReturnValue(true);
	const native = await new PremarketBriefService().generateBrief({ symbols: 'BINANCE:BTCUSDT' });
	expect(native.cached).toBe(false);
	expect(native.symbols[0].analysisProvider).toBe('native-market-analysis');
	const nativeCached = await new PremarketBriefService().generateBrief({ symbols: 'BINANCE:BTCUSDT' });
	expect(nativeCached.cached).toBe(true);
	expect(nativeCached.asOf).toBe(native.asOf);
	tv.isBreakerOpen.mockReturnValue(false);
	const tvCached = await new PremarketBriefService().generateBrief({ symbols: 'BINANCE:BTCUSDT' });
	expect(tvCached.cached).toBe(true);
	expect(tvCached.symbols[0].analysisProvider).toBe('tradingview-mcp');
});
