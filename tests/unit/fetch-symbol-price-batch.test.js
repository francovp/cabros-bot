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

jest.mock('../../src/services/storage/EquityMarketDataService', () => ({
	getStatus: jest.fn(),
	isSupportedExchange: jest.fn(),
	normalizeExchange: jest.fn((e) => (e === 'BATS' ? 'BATS' : e)),
	getQuote: jest.fn(),
	REASONS: {
		DISABLED: 'equity_market_data_disabled',
		NOT_CONFIGURED: 'equity_market_data_not_configured',
		TIMEOUT: 'equity_market_data_timeout',
		RATE_LIMITED: 'equity_market_data_rate_limited',
		NO_DATA: 'equity_market_data_no_data',
		INVALID_RESPONSE: 'equity_market_data_invalid_response',
	},
}));

jest.mock('../../src/services/monitoring/SentryService', () => ({
	startInactiveSpan: jest.fn(() => ({ span: true })),
	endSpan: jest.fn(),
	captureRuntimeError: jest.fn(),
	captureExternalFailure: jest.fn(),
}));

const { mockGetAvgPrice, mockGet24hrChangeStatistics } = require('binance');
const equityMarketDataService = require('../../src/services/storage/EquityMarketDataService');
const sentryService = require('../../src/services/monitoring/SentryService');
const priceQuoteCache = require('../../src/services/cache/PriceQuoteCache');
const { findPotentialInvalidLines } = require('../../src/services/notification/formatters/markdownV2Formatter');
const {
	parseSymbolList,
	fetchSymbolPrice,
	fetchSymbolsPrices,
	MAX_BATCH_SYMBOLS,
} = require('../../src/controllers/commands/handlers/core/fetchPriceCryptoSymbol');
const { getPrice, buildHelpMessage } = require('../../src/controllers/commands');

function buildContext(text) {
	return {
		message: { text },
		update: {
			message: {
				chat: { id: 987 },
			},
		},
		reply: jest.fn().mockResolvedValue(undefined),
	};
}

describe('/precio batch symbol support (issue #626)', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockGetAvgPrice.mockReset();
		mockGet24hrChangeStatistics.mockReset();
		equityMarketDataService.getQuote.mockReset();
		priceQuoteCache._resetForTesting();
		equityMarketDataService.isSupportedExchange.mockImplementation((ex) =>
			['BATS', 'NASDAQ', 'NYSE', 'AMEX', 'NYSE ARCA', 'FX_IDC', 'SPCFD'].includes(ex),
		);
		equityMarketDataService.getStatus.mockReturnValue({
			enabled: true,
			configured: true,
			ready: true,
			timeoutMs: 5000,
			rpm: 8,
		});
	});

	describe('parseSymbolList', () => {
		it('returns empty array for null/empty/whitespace input', () => {
			expect(parseSymbolList(null)).toEqual([]);
			expect(parseSymbolList('')).toEqual([]);
			expect(parseSymbolList('   ')).toEqual([]);
		});

		it('returns single symbol as one-element array', () => {
			expect(parseSymbolList('BTCUSDT')).toEqual(['BTCUSDT']);
			expect(parseSymbolList('  ETHUSDT  ')).toEqual(['ETHUSDT']);
		});

		it('splits comma-separated symbols into multiple entries', () => {
			expect(parseSymbolList('BTCUSDT,ETHUSDT,NVDA')).toEqual([
				'BTCUSDT',
				'ETHUSDT',
				'NVDA',
			]);
		});

		it('splits space-separated symbols into multiple entries', () => {
			expect(parseSymbolList('BTCUSDT ETHUSDT NVDA')).toEqual([
				'BTCUSDT',
				'ETHUSDT',
				'NVDA',
			]);
		});

		it('handles mixed comma and space delimiters', () => {
			expect(parseSymbolList('BTCUSDT, ETHUSDT NVDA,AAPL')).toEqual([
				'BTCUSDT',
				'ETHUSDT',
				'NVDA',
				'AAPL',
			]);
		});

		it('preserves exchange-prefixed symbols', () => {
			expect(parseSymbolList('BINANCE:BTCUSDT,NASDAQ:NVDA')).toEqual([
				'BINANCE:BTCUSDT',
				'NASDAQ:NVDA',
			]);
		});

		it('removes duplicates while preserving first occurrence', () => {
			expect(parseSymbolList('BTCUSDT,ETHUSDT,BTCUSDT')).toEqual([
				'BTCUSDT',
				'ETHUSDT',
			]);
		});

		it('strips trailing parenthesized timeframe suffixes from symbols', () => {
			expect(parseSymbolList('TSLA (1D)')).toEqual(['TSLA']);
			expect(parseSymbolList('TSLA (1D) (4h)')).toEqual(['TSLA']);
			expect(parseSymbolList('TSLA (1D)(4h)')).toEqual(['TSLA']);
			expect(parseSymbolList('BTCUSDT (1h), NVDA (1D)')).toEqual([
				'BTCUSDT',
				'NVDA',
			]);
			expect(parseSymbolList('TSLA (1D), TSLA')).toEqual(['TSLA']);
		});
	});

	describe('fetchSymbolsPrices (batch)', () => {
		it('fetches multiple crypto prices in parallel', async () => {
			mockGetAvgPrice.mockImplementation(({ symbol }) => {
				if (symbol === 'BTCUSDT') return Promise.resolve({ price: 65000 });
				if (symbol === 'ETHUSDT') return Promise.resolve({ price: 3500 });
				return Promise.reject(new Error('Unknown symbol'));
			});

			const results = await fetchSymbolsPrices(['BTCUSDT', 'ETHUSDT']);

			expect(results).toHaveLength(2);
			expect(results[0]).toMatchObject({
				symbol: 'BTCUSDT',
				price: 65000,
				assetClass: 'crypto',
				success: true,
			});
			expect(results[1]).toMatchObject({
				symbol: 'ETHUSDT',
				price: 3500,
				assetClass: 'crypto',
				success: true,
			});
			expect(mockGetAvgPrice).toHaveBeenCalledTimes(2);
		});

		it('serializes equity lookups and forwards a pacing-aware timeout budget', async () => {
			let activeLookups = 0;
			let maxActiveLookups = 0;
			equityMarketDataService.getQuote.mockImplementation(async ({ symbol }) => {
				activeLookups += 1;
				maxActiveLookups = Math.max(maxActiveLookups, activeLookups);
				await new Promise((resolve) => setImmediate(resolve));
				activeLookups -= 1;
				return { symbol, exchange: 'NASDAQ', price: 125.5, percentChange: 1.2 };
			});

			await fetchSymbolsPrices(['NVDA', 'AAPL']);

			expect(maxActiveLookups).toBe(1);
			expect(equityMarketDataService.getQuote).toHaveBeenCalledWith(
				expect.objectContaining({ symbol: 'NVDA', timeoutMs: 12500 }),
			);
			expect(equityMarketDataService.getQuote).toHaveBeenCalledWith(
				expect.objectContaining({ symbol: 'AAPL', timeoutMs: 12500 }),
			);
		});

		it('does not report external failure to Sentry when a batch deadline aborts an equity lookup', async () => {
			let capturedSignal;
			equityMarketDataService.getQuote.mockImplementation(({ signal }) => {
				capturedSignal = signal;
				return new Promise((_resolve, reject) => {
					signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
				});
			});

			const results = await fetchSymbolsPrices(['NVDA'], { timeoutMs: 30 });

			expect(capturedSignal?.aborted).toBe(true);
			expect(results[0]).toMatchObject({ symbol: 'NVDA', success: false });
			expect(sentryService.captureExternalFailure).not.toHaveBeenCalled();
		});

		it('returns cached equity entries immediately without waiting on uncached equityQueue', async () => {
			priceQuoteCache.set(priceQuoteCache.PROVIDERS.EQUITY, 'AAPL:default', {
				symbol: 'AAPL',
				price: 210,
				assetClass: 'equity',
				message: 'Precio de AAPL es 210',
			});
			equityMarketDataService.getQuote.mockImplementation(
				() => new Promise(() => {}),
			);

			const results = await fetchSymbolsPrices(['NVDA', 'AAPL'], { timeoutMs: 40 });

			expect(results[0]).toMatchObject({ symbol: 'NVDA', success: false });
			expect(results[1]).toMatchObject({ symbol: 'AAPL', price: 210, success: true });
			expect(equityMarketDataService.getQuote).toHaveBeenCalledTimes(1);
		});

		it('bounds each stalled lookup by deadline without blocking fast entries', async () => {
			mockGetAvgPrice.mockImplementation(({ symbol }) => {
				if (symbol === 'BTCUSDT') return Promise.resolve({ price: 65000 });
				return new Promise(() => {});
			});

			const results = await fetchSymbolsPrices(['BTCUSDT', 'STALLUSDT'], { timeoutMs: 40 });

			expect(results).toHaveLength(2);
			expect(results[0]).toMatchObject({ symbol: 'BTCUSDT', price: 65000, success: true });
			expect(results[1]).toMatchObject({
				symbol: 'STALLUSDT',
				success: false,
				error: expect.stringContaining('tiempo de espera agotado'),
			});
		});

		it('keeps bare price when optional 24h ticker stalls inside batch deadline', async () => {
			mockGetAvgPrice.mockResolvedValue({ price: 65000 });
			mockGet24hrChangeStatistics.mockImplementation(() => new Promise(() => {}));

			const results = await fetchSymbolsPrices(['BTCUSDT'], { timeoutMs: 80 });

			expect(mockGet24hrChangeStatistics).toHaveBeenCalledTimes(1);
			expect(results).toHaveLength(1);
			expect(results[0]).toMatchObject({
				symbol: 'BTCUSDT',
				price: 65000,
				success: true,
				message: 'Precio de BTCUSDT es 65000',
			});
		});

		it('rejects standalone parenthesized suffix tokens without calling Binance', async () => {
			mockGetAvgPrice.mockResolvedValue({ price: 65000 });

			const results = await fetchSymbolsPrices(['BTCUSDT', '(1D)', '(1D) (4h)']);

			expect(mockGetAvgPrice).toHaveBeenCalledTimes(1);
			expect(mockGetAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
			expect(results[1]).toMatchObject({
				symbol: '(1D)',
				success: false,
				isUserFriendly: true,
				error: expect.stringContaining('inválido'),
			});
			expect(results[2]).toMatchObject({
				symbol: '(1D) (4h)',
				success: false,
				isUserFriendly: true,
				error: expect.stringContaining('inválido'),
			});
		});

		it('returns failed entries without rejecting for partial failures', async () => {
			mockGetAvgPrice.mockImplementation(({ symbol }) => {
				if (symbol === 'BTCUSDT') return Promise.resolve({ price: 65000 });
				const err = new Error('Invalid symbol.');
				err.code = -1121;
				return Promise.reject(err);
			});

			const results = await fetchSymbolsPrices(['BTCUSDT', 'BADUSDT']);

			expect(results).toHaveLength(2);
			expect(results[0]).toMatchObject({ symbol: 'BTCUSDT', success: true });
			expect(results[1]).toMatchObject({
				symbol: 'BADUSDT',
				success: false,
			});
		});

		it('captures non-user-friendly batch failures in Sentry', async () => {
			mockGetAvgPrice.mockRejectedValue(new Error('Binance unavailable'));

			await fetchSymbolsPrices(['BTCUSDT']);

			expect(sentryService.captureRuntimeError).toHaveBeenCalledWith(expect.objectContaining({
				channel: 'telegram',
				extra: expect.objectContaining({
					command: 'getPrice',
					symbol: 'BTCUSDT',
				}),
			}));
		});

		it('throws when batch exceeds MAX_BATCH_SYMBOLS', async () => {
			const symbols = Array.from({ length: MAX_BATCH_SYMBOLS + 1 }, (_, i) => `SYM${i}USDT`);
			await expect(fetchSymbolsPrices(symbols)).rejects.toMatchObject({
				userMessage: expect.stringContaining('ximo'),
			});
			expect(mockGetAvgPrice).not.toHaveBeenCalled();
		});

		it('returns single-element array when only one symbol is provided', async () => {
			mockGetAvgPrice.mockResolvedValueOnce({ price: 65000 });
			const results = await fetchSymbolsPrices(['BTCUSDT']);
			expect(results).toHaveLength(1);
			expect(results[0]).toMatchObject({
				symbol: 'BTCUSDT',
				price: 65000,
				assetClass: 'crypto',
				success: true,
			});
		});

		it('handles mixed crypto and equity symbols in a single batch', async () => {
			mockGetAvgPrice.mockResolvedValueOnce({ price: 65000 });
			equityMarketDataService.getQuote.mockResolvedValueOnce({
				symbol: 'NVDA',
				exchange: 'NASDAQ',
				price: 125.5,
				percentChange: 2.32,
			});

			const results = await fetchSymbolsPrices(['BTCUSDT', 'NVDA']);

			expect(results).toHaveLength(2);
			expect(results[0]).toMatchObject({ symbol: 'BTCUSDT', assetClass: 'crypto', success: true });
			expect(results[1]).toMatchObject({ symbol: 'NVDA', assetClass: 'equity', success: true });
		});
	});

	describe('getPrice Telegram command end-to-end (batch)', () => {
		it('replies with consolidated price list for comma-separated symbols', async () => {
			mockGetAvgPrice.mockImplementation(({ symbol }) => {
				if (symbol === 'BTCUSDT') return Promise.resolve({ price: 65000 });
				if (symbol === 'ETHUSDT') return Promise.resolve({ price: 3500 });
				return Promise.reject(new Error('Unknown symbol'));
			});
			const context = buildContext('/precio BTCUSDT,ETHUSDT');

			await getPrice(context);

			expect(context.reply).toHaveBeenCalledTimes(1);
			const [replyText, replyOptions] = context.reply.mock.calls[0];
			expect(replyOptions).toEqual({ parse_mode: 'MarkdownV2' });
			expect(replyText).toContain('Precios');
			expect(replyText).toContain('BTCUSDT');
			expect(replyText).toContain('ETHUSDT');
			expect(findPotentialInvalidLines(replyText)).toEqual([]);
		});

		it('uses the parsed normalized token for non-canonical single-symbol inputs', async () => {
			mockGetAvgPrice.mockResolvedValue({ price: 65000 });
			equityMarketDataService.getQuote.mockResolvedValue({
				symbol: 'TSLA',
				exchange: 'NASDAQ',
				price: 250,
				percentChange: 1.5,
			});

			await getPrice(buildContext('/precio BTCUSDT,'));
			expect(mockGetAvgPrice).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });

			priceQuoteCache._resetForTesting();
			await getPrice(buildContext('/precio BTCUSDT,BTCUSDT'));
			expect(mockGetAvgPrice).toHaveBeenLastCalledWith({ symbol: 'BTCUSDT' });

			await getPrice(buildContext('/precio TSLA (1D)'));
			expect(equityMarketDataService.getQuote).toHaveBeenCalledWith(
				expect.objectContaining({ symbol: 'TSLA' }),
			);
		});

		it('escapes MarkdownV2 special characters and caps batch replies at 4096 chars', async () => {
			mockGetAvgPrice.mockImplementation(({ symbol }) => Promise.resolve({ price: 123.45 }));
			equityMarketDataService.getQuote.mockImplementation(async ({ symbol }) => ({
				symbol,
				exchange: 'NASDAQ',
				price: 125.5,
				percentChange: -1.25,
			}));

			const context = buildContext('/precio BTCUSDT,NVDA');
			await getPrice(context);
			const [replyText, replyOptions] = context.reply.mock.calls[0];
			expect(replyOptions).toEqual({ parse_mode: 'MarkdownV2' });
			expect(findPotentialInvalidLines(replyText)).toEqual([]);

			const longBatch = Array.from({ length: 10 }, (_, i) => `EQ${i}`);
			equityMarketDataService.getQuote.mockImplementation(async ({ symbol }) => ({
				symbol: `${symbol}_${'LONG_NAME_WITH_CHARS_'.repeat(24)}`,
				exchange: 'NASDAQ',
				price: 125.5,
				percentChange: -1.25,
			}));
			const longContext = buildContext(`/precio ${longBatch.join(',')}`);
			await getPrice(longContext);
			const [longReply, longOptions] = longContext.reply.mock.calls[0];
			expect(longOptions).toEqual({ parse_mode: 'MarkdownV2' });
			expect(longReply.length).toBeLessThanOrEqual(4096);
			expect(longReply).toContain('EQ0\\_');
			expect(longReply).toContain('Respuesta truncada');
			expect(findPotentialInvalidLines(longReply)).toEqual([]);
		});

		it('documents batch /precio syntax in /help output', () => {
			const help = buildHelpMessage();
			expect(help).toContain('/precio <simbolo>');
			expect(help).toContain('BTCUSDT,ETHUSDT,NVDA');
		});

		it('includes every whitespace-separated symbol in the batch', async () => {
			mockGetAvgPrice.mockImplementation(({ symbol }) =>
				Promise.resolve({ price: symbol === 'BTCUSDT' ? 65000 : 3500 }));
			const context = buildContext('/precio BTCUSDT ETHUSDT');

			await getPrice(context);

			expect(context.reply.mock.calls[0][0]).toContain('ETHUSDT');
			expect(mockGetAvgPrice).toHaveBeenCalledTimes(2);
		});

		it('rejects batches over the cap with a helpful error', async () => {
			const symbols = Array.from({ length: MAX_BATCH_SYMBOLS + 1 }, (_, i) => `S${i}USDT`).join(',');
			const context = buildContext(`/precio ${symbols}`);

			await getPrice(context);

			expect(context.reply).toHaveBeenCalledWith(
				expect.stringContaining('ximo'),
			);
			expect(mockGetAvgPrice).not.toHaveBeenCalled();
		});

		it('preserves single-symbol behavior byte-for-byte', async () => {
			mockGetAvgPrice.mockResolvedValueOnce({ price: 65000 });
			const context = buildContext('/precio BTCUSDT');

			await getPrice(context);
			expect(context.reply).toHaveBeenCalledWith('Precio de BTCUSDT es 65000');
		});

		it('rejects multi-symbol input in single-symbol fetchSymbolPrice callers instead of dropping extra symbols', async () => {
			await expect(
				fetchSymbolPrice(buildContext('!precio BTCUSDT,ETHUSDT')),
			).rejects.toMatchObject({
				isUserFriendly: true,
				userMessage: expect.stringContaining('solo símbolo'),
			});
			expect(mockGetAvgPrice).not.toHaveBeenCalled();
		});

		it('reports invalid symbols inline without blocking valid ones', async () => {
			mockGetAvgPrice.mockImplementation(({ symbol }) => {
				if (symbol === 'BTCUSDT') return Promise.resolve({ price: 65000 });
				const err = new Error('Invalid symbol.');
				err.code = -1121;
				return Promise.reject(err);
			});
			const context = buildContext('/precio BTCUSDT,BADUSDT');

			await getPrice(context);
			const replyText = context.reply.mock.calls[0][0];
			expect(replyText).toContain('BTCUSDT');
			expect(replyText).toContain('BADUSDT');
		});
	});
});
