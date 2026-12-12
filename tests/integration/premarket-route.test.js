'use strict';

const request = require('supertest');

jest.mock('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol', () => {
	const actual = jest.requireActual('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol');
	return {
		...actual,
		fetchCryptoPrice: jest.fn(async () => ({ price: 95000, changePercent24h: 1.8, symbol: 'BTCUSDT' })),
		fetchEquityPrice: jest.fn(async () => ({ price: 142.5, change: 1.2, percentChange: 0.85, currency: 'USD', symbol: 'NVDA', exchange: 'NASDAQ' })),
	};
});

jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({ tradingViewMcpService: {
	isEnabled: jest.fn(() => true),
	isBreakerOpen: jest.fn(() => false),
	callCoinAnalysis: jest.fn(async () => ({
		key_levels: { support: [140], resistance: [150] },
		recommendation: 'bullish',
	})),
	callMultiTimeframeAnalysis: jest.fn(async () => ({ alignment: 'bullish' })),
} }));

jest.mock('../../src/services/storage/NewsAnalysisStorageService', () => ({
	isEnabled: jest.fn(() => false),
	listAnalyses: jest.fn(async () => ({ analyses: [] })),
	stripUndefinedFieldsDeep: (obj) => obj,
}));

jest.mock('../../src/services/storage/firestoreConfig', () => ({
	isFirestoreConfigured: jest.fn(() => false),
}));

const app = require('../../app');
const { getRoutes } = require('../../src/routes');
app.use('/api', getRoutes());
const { premarketBriefService } = require('../../src/services/premarket/PremarketBriefService');

describe('POST /api/premarket (#849)', () => {
	const originalKey = process.env.WEBHOOK_API_KEY;

	beforeEach(() => {
		process.env.WEBHOOK_API_KEY = 'test-premarket-api-key';
		premarketBriefService.resetForTesting();
	});

	afterAll(() => {
		if (originalKey === undefined) delete process.env.WEBHOOK_API_KEY;
		else process.env.WEBHOOK_API_KEY = originalKey;
	});

	test('returns 401 without API key', async () => {
		const res = await request(app)
			.post('/api/premarket')
			.send({ symbols: 'NVDA' });
		expect(res.status).toBe(401);
	});

	test('returns 400 when symbols are missing or contain non-string elements', async () => {
		const res = await request(app)
			.post('/api/premarket')
			.set('x-api-key', 'test-premarket-api-key')
			.send({});
		expect(res.status).toBe(400);
		expect(res.body.success).toBe(false);
		expect(res.body.code).toBe('INVALID_REQUEST');
		expect(typeof res.body.requestId).toBe('string');
		expect(res.body.retryable).toBe(false);

		const objRes = await request(app)
			.post('/api/premarket')
			.set('x-api-key', 'test-premarket-api-key')
			.send({ symbols: [{}] });
		expect(objRes.status).toBe(400);
		expect(objRes.body.success).toBe(false);
		expect(objRes.body.code).toBe('INVALID_REQUEST');
	});

	test('returns 200 with combined premarket brief and caches subsequent calls', async () => {
		const first = await request(app)
			.post('/api/premarket')
			.set('x-api-key', 'test-premarket-api-key')
			.send({ symbols: 'NVDA,BINANCE:BTCUSDT,XAUUSD' });

		expect(first.status).toBe(200);
		expect(first.body.ok).toBe(true);
		expect(first.body.cached).toBe(false);
		expect(first.body.symbols).toHaveLength(3);

		const second = await request(app)
			.post('/api/premarket')
			.set('x-api-key', 'test-premarket-api-key')
			.send({ symbols: ['NVDA', 'BINANCE:BTCUSDT', 'XAUUSD'] });

		expect(second.status).toBe(200);
		expect(second.body.cached).toBe(true);
	});

	test('enforces daily quota when chatId is provided', async () => {
		for (let i = 0; i < 3; i += 1) {
			const okRes = await request(app)
				.post('/api/premarket')
				.set('x-api-key', 'test-premarket-api-key')
				.send({ symbols: 'NVDA', chatId: 'chat-api-1' });
			expect(okRes.status).toBe(200);
		}

		const limited = await request(app)
			.post('/api/premarket')
			.set('x-api-key', 'test-premarket-api-key')
			.send({ symbols: 'NVDA', chatId: 'chat-api-1' });
		expect(limited.status).toBe(429);
		expect(limited.body.code).toBe('PREMARKET_DAILY_LIMIT_REACHED');
	});
});
