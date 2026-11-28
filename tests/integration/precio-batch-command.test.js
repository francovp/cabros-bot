'use strict';

jest.mock('binance', () => {
	const mockGetAvgPrice = jest.fn();
	const mockGet24hrChangeStatistics = jest.fn();
	return {
		MainClient: jest.fn().mockImplementation(() => ({
			getAvgPrice: mockGetAvgPrice,
			get24hrChangeStatistics: mockGet24hrChangeStatistics,
		})),
		mockGetAvgPrice,
		mockGet24hrChangeStatistics,
	};
});

const { mockGetAvgPrice, mockGet24hrChangeStatistics } = require('binance');
const equityMarketDataService = require('../../src/services/storage/EquityMarketDataService');
const priceQuoteCache = require('../../src/services/cache/PriceQuoteCache');
const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');
const { findPotentialInvalidLines } = require('../../src/services/notification/formatters/markdownV2Formatter');
const { getPrice } = require('../../src/controllers/commands');
const { fetchSymbolsPrices } = require('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol');

describe('/precio batch integration (issue #626)', () => {
	const originalEnv = { ...process.env };
	const originalFetch = global.fetch;

	beforeEach(() => {
		jest.clearAllMocks();
		priceQuoteCache._resetForTesting();
		remoteConfigService._resetForTesting();
		equityMarketDataService._resetPacerForTesting();
		equityMarketDataService._resetReadinessForTesting();
		equityMarketDataService._resetCircuitBreakerForTesting();

		process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
		process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
		process.env.TWELVE_DATA_API_KEY = 'test-td-key';
		// Force spacing (200ms at 300 RPM) > base request timeout (120ms) so the test
		// proves serialized batch equity lookups receive a pacing-aware budget with safe CI margin.
		process.env.EQUITY_MARKET_DATA_RPM = '300';
		process.env.EQUITY_MARKET_DATA_TIMEOUT_MS = '120';
		delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
	});

	afterEach(() => {
		global.fetch = originalFetch;
		Object.keys(process.env).forEach((key) => {
			if (!(key in originalEnv)) delete process.env[key];
		});
		Object.assign(process.env, originalEnv);
	});

	it('executes mixed crypto and paced equity batch lookup end-to-end with valid MarkdownV2 reply', async () => {
		mockGetAvgPrice.mockResolvedValue({ price: 65432.1 });
		mockGet24hrChangeStatistics.mockResolvedValue({
			priceChangePercent: '2.4',
			highPrice: '66000',
			lowPrice: '64000',
			quoteVolume: '1234567890',
		});

		global.fetch = jest.fn(async (url) => {
			const parsed = new URL(url);
			const symbol = parsed.searchParams.get('symbol');
			return {
				ok: true,
				status: 200,
				headers: new Map(),
				json: async () => ({
					symbol,
					name: `${symbol} Corp`,
					exchange: 'NASDAQ',
					currency: 'USD',
					close: symbol === 'NVDA' ? '125.50' : '210.25',
					change: '1.20',
					percent_change: '1.35',
				}),
			};
		});

		const context = {
			message: { text: '/precio BTCUSDT, NVDA AAPL' },
			update: { message: { chat: { id: 4242 } } },
			reply: jest.fn().mockResolvedValue(undefined),
		};

		await getPrice(context);

		expect(context.reply).toHaveBeenCalledTimes(1);
		const [replyText, replyOptions] = context.reply.mock.calls[0];
		expect(replyOptions).toEqual({ parse_mode: 'MarkdownV2' });
		expect(replyText).toContain('Precios');
		expect(replyText).toContain('BTCUSDT');
		expect(replyText).toContain('NVDA');
		expect(replyText).toContain('AAPL');
		expect(replyText).not.toContain('tiempo de espera agotado');
		expect(findPotentialInvalidLines(replyText)).toEqual([]);
	});

	it('cancels expired queued equity pacing reservations when overlapping batches expire', async () => {
		global.fetch = jest.fn(async (url) => {
			const parsed = new URL(url);
			const symbol = parsed.searchParams.get('symbol');
			return {
				ok: true,
				status: 200,
				headers: new Map(),
				json: async () => ({
					symbol,
					name: `${symbol} Corp`,
					exchange: 'NASDAQ',
					currency: 'USD',
					close: '125.50',
					change: '1.00',
					percent_change: '0.80',
				}),
			};
		});

		const [batchA, batchB] = await Promise.all([
			fetchSymbolsPrices(['NVDA', 'AAPL', 'MSFT']),
			fetchSymbolsPrices(['TSLA', 'AMZN', 'GOOG']),
		]);

		const callsAtReturn = global.fetch.mock.calls.length;
		const failedEntries = [...batchA, ...batchB].filter((entry) => !entry.success);
		expect(failedEntries.length).toBeGreaterThan(0);
		expect(failedEntries.every((entry) => /tiempo de espera agotado/i.test(entry.error))).toBe(true);
		expect(callsAtReturn).toBeLessThan(6);
		await new Promise((resolve) => setTimeout(resolve, 450));
		expect(global.fetch.mock.calls.length).toBe(callsAtReturn);
		const status = equityMarketDataService.getStatus();
		expect(status.requestsFailed).toBe(0);
		expect(status.circuitBreaker.state).toBe('closed');
	});
});
