'use strict';

const { NativeMarketAnalysisService } = require('../../src/services/marketData/NativeMarketAnalysisService');

function makeBinanceKlines(count = 60, startPrice = 50000, step = 120, intervalMs = 3600_000) {
	const baseTime = 1700000000000;
	return Array.from({ length: count }, (_, i) => {
		const open = startPrice + i * step;
		const close = open + step * 0.8;
		const high = Math.max(open, close) * 1.008;
		const low = Math.min(open, close) * 0.992;
		const vol = 100 + (i === count - 1 ? 250 : i % 10);
		return [
			baseTime + i * intervalMs,
			String(open),
			String(high),
			String(low),
			String(close),
			String(vol),
			baseTime + (i + 1) * intervalMs - 1,
		];
	});
}

describe('NativeMarketAnalysisService', () => {
	test('UT Bot rejects a feed that substitutes a different interval', async () => {
		const service = new NativeMarketAnalysisService({
			fetchImpl: async () => ({ ok: true, json: async () => makeBinanceKlines(40) }),
		});
		const result = await service.runStrategyResearch('backtest_strategy', {
			symbol: 'BTCUSDT',
			strategy: 'ut_bot',
			interval: '240',
		});
		expect(result).toMatchObject({ supported: false, status: 'unsupported', reason: 'unsupported_interval:4h' });
	});

	test('4h UT Bot rejects an equity feed without verifiable closing timestamps', async () => {
		const getHistoricalBars = jest.fn();
		const service = new NativeMarketAnalysisService({
			equityMarketDataService: {
				getStatus: () => ({ configured: true, enabled: true }),
				getHistoricalBars,
			},
		});
		const result = await service.runStrategyResearch('backtest_strategy', {
			symbol: 'AAPL', exchange: 'NASDAQ', strategy: 'ut_bot', interval: '4h',
		});
		expect(result).toMatchObject({ status: 'unsupported', reason: 'unsupported_interval:4h' });
		expect(getHistoricalBars).not.toHaveBeenCalled();
	});

	test('analyzeSymbol computes indicators and risk plan from Binance Spot klines with zero MCP calls', async () => {
		const klines = makeBinanceKlines(60, 40000, 100);
		const fetchMock = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => klines,
		});

		const service = new NativeMarketAnalysisService({ fetchImpl: fetchMock });
		const res = await service.analyzeSymbol({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '4h' });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][0]).toContain('/api/v3/klines');
		expect(fetchMock.mock.calls[0][0]).not.toContain('tradingview');
		expect(res.supported).toBe(true);
		expect(res.status).toBe('ok');
		expect(res.provider).toBe('native-market-analysis');
		expect(res.dataSource).toBe('binance-spot');
		expect(res.price_data.current_price).toBeGreaterThan(40000);
		expect(res.indicators.rsi).toBeGreaterThan(0);
		expect(res.technical_indicators.rsi).toBe(res.indicators.rsi);
		expect(res.technical_indicators.macd).toBe(res.indicators.macd.macd);
		expect(res.support_levels.length).toBeGreaterThan(0);
		expect(res.resistance_levels.length).toBeGreaterThan(0);
		expect(res.invalidation_level).toBeGreaterThan(0);
		expect(res.target_level).toBeGreaterThan(0);
	});

	test('analyzeSymbol supports equity/FX exchanges via EquityMarketDataService.getHistoricalBars', async () => {
		const baseTs = 1700000000000;
		const equityBars = Array.from({ length: 40 }, (_, i) => [
			baseTs + i * 86400_000,
			String(180 + i * 0.5),
			String(182 + i * 0.5),
			String(179 + i * 0.5),
			String(181 + i * 0.5),
		]);
		const equityMock = {
			getStatus: () => ({ configured: true, enabled: true }),
			getHistoricalBars: jest.fn().mockResolvedValue(equityBars),
		};

		const service = new NativeMarketAnalysisService({
			fetchImpl: jest.fn(),
			equityMarketDataService: equityMock,
		});
		const res = await service.analyzeSymbol({ symbol: 'AAPL', exchange: 'NASDAQ', timeframe: '1D' });

		expect(equityMock.getHistoricalBars).toHaveBeenCalledTimes(1);
		expect(equityMock.getHistoricalBars.mock.calls[0][0].interval).toBe('1D');
		expect(res.supported).toBe(true);
		expect(res.dataSource).toBe('twelve-data');
		expect(res.price_data.current_price).toBeGreaterThan(180);
	});

	test('returns explicit unsupported status for unsupported exchanges without fabricating data', async () => {
		const service = new NativeMarketAnalysisService({ fetchImpl: jest.fn() });
		const res = await service.analyzeSymbol({ symbol: 'BTCUSDT', exchange: 'BYBIT', timeframe: '1h' });

		expect(res.supported).toBe(false);
		expect(res.status).toBe('unsupported');
		expect(res.provider).toBe('native-market-analysis');
		expect(res.price_data).toBeUndefined();
		expect(res.current_price).toBeUndefined();
	});

	test('analyzeMultiTimeframe evaluates multiple timeframes and computes alignment', async () => {
		const klines = makeBinanceKlines(60, 100, 1);
		const fetchMock = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => klines,
		});

		const service = new NativeMarketAnalysisService({ fetchImpl: fetchMock });
		const res = await service.analyzeMultiTimeframe({
			symbol: 'ETHUSDT',
			exchange: 'BINANCE',
			timeframes: ['1h', '4h', '1D'],
		});

		expect(res.supported).toBe(true);
		expect(res.status).toBe('ok');
		expect(Object.keys(res.timeframes)).toEqual(['1h', '4h', '1D']);
		expect(res.alignment).toEqual(expect.objectContaining({
			status: expect.stringMatching(/^(bullish|bearish|mixed|neutral)$/),
			confidence: expect.stringMatching(/^(high|medium|low)$/),
		}));
		expect(['bullish', 'bearish', 'mixed', 'neutral']).toContain(res.htf_alignment);
		expect(['BUY', 'SELL', 'HOLD', 'N/A']).toContain(res.recommendation.action);
		expect(['bullish', 'bearish', 'neutral']).toContain(res.timeframes['1h'].bias);
	});

	describe('analyzeMultiTimeframe coverage-aware confidence (#1672)', () => {
		const requestedFrames = ['15m', '1h', '4h', '1D'];

		function stubAnalyzeSymbol(outcomes) {
			const service = new NativeMarketAnalysisService({ fetchImpl: jest.fn() });
			jest.spyOn(service, 'analyzeSymbol').mockImplementation(async ({ timeframe }) => {
				const spec = outcomes[timeframe];
				if (spec instanceof Error) {
					throw spec;
				}
				return spec || { status: 'unavailable', reason: 'provider_unavailable' };
			});
			return service;
		}

		function okFrame(recommendation) {
			return {
				status: 'ok',
				recommendation,
				current_price: 100,
				indicators: { rsi: 60, ema20: 99, ema50: 95 },
			};
		}

		test('0/4 available frames remains unavailable with no confidence', async () => {
			const service = stubAnalyzeSymbol({
				'15m': new Error('network timeout'),
				'1h': { status: 'unavailable', reason: 'http_421' },
			});
			const res = await service.analyzeMultiTimeframe({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframes: requestedFrames,
			});

			expect(res.status).toBe('unavailable');
			expect(res.alignment).toMatchObject({
				status: 'unavailable',
				confidence: 'N/A',
				reason: 'no_available_timeframes',
				partial: false,
				coverage: 0,
				confirmedMultiTimeframe: false,
			});
			expect(res.recommendation.action).toBe('N/A');
			expect(res.summary).toMatchObject({
				evaluated: 0,
				total: 4,
				missing: 4,
				coverage: 0,
				bullish: 0,
				bearish: 0,
			});
		});

		test.each([
			['bullish', 'BUY', 'BUY'],
			['bearish', 'SELL', 'SELL'],
		])('1/4 available %s frame cannot produce high confidence', async (expectedStatus, frameRec, expectedAction) => {
			const service = stubAnalyzeSymbol({
				'1h': okFrame(frameRec),
				'4h': new Error('provider rejected'),
			});
			const res = await service.analyzeMultiTimeframe({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframes: requestedFrames,
			});

			expect(res.status).toBe('ok');
			expect(res.alignment).toMatchObject({
				status: expectedStatus,
				confidence: 'low',
				reason: 'insufficient_timeframe_coverage',
				partial: true,
				coverage: 0.25,
				confirmedMultiTimeframe: false,
			});
			expect(res.recommendation.action).toBe(expectedAction);
			expect(res.summary).toMatchObject({ evaluated: 1, total: 4, missing: 3, coverage: 0.25 });
		});

		test.each([
			['bullish', 'BUY'],
			['bearish', 'SELL'],
		])('2/4 available %s frames cannot produce high confidence', async (expectedStatus, frameRec) => {
			const service = stubAnalyzeSymbol({
				'15m': okFrame(frameRec),
				'1h': okFrame(frameRec),
				'4h': new Error('timeout'),
				'1D': { status: 'unavailable', reason: 'rate_limited' },
			});
			const res = await service.analyzeMultiTimeframe({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframes: requestedFrames,
			});

			expect(res.status).toBe('ok');
			expect(res.alignment).toMatchObject({
				status: expectedStatus,
				confidence: 'low',
				reason: 'partial_timeframe_coverage',
				partial: true,
				coverage: 0.5,
				confirmedMultiTimeframe: false,
			});
			expect(res.alignment.confidence).not.toBe('high');
			expect(res.summary).toMatchObject({ evaluated: 2, total: 4, missing: 2, coverage: 0.5 });
		});

		test('3/4 available aligned frames cap confidence at medium with partial reason', async () => {
			const service = stubAnalyzeSymbol({
				'15m': okFrame('BUY'),
				'1h': okFrame('BUY'),
				'4h': okFrame('BUY'),
				'1D': { status: 'unavailable', reason: 'rate_limited' },
			});
			const res = await service.analyzeMultiTimeframe({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframes: requestedFrames,
			});

			expect(res.alignment).toMatchObject({
				status: 'bullish',
				confidence: 'medium',
				reason: 'partial_timeframe_coverage',
				partial: true,
				coverage: 0.75,
				confirmedMultiTimeframe: true,
			});
			expect(res.summary).toMatchObject({ evaluated: 3, total: 4, missing: 1, coverage: 0.75 });
		});

		test.each([
			['bullish', 'BUY', 'BUY'],
			['bearish', 'SELL', 'SELL'],
		])('4/4 available %s agreement retains high confidence', async (expectedStatus, frameRec, expectedAction) => {
			const service = stubAnalyzeSymbol({
				'15m': okFrame(frameRec),
				'1h': okFrame(frameRec),
				'4h': okFrame(frameRec),
				'1D': okFrame(frameRec),
			});
			const res = await service.analyzeMultiTimeframe({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframes: requestedFrames,
			});

			expect(res.alignment).toMatchObject({
				status: expectedStatus,
				confidence: 'high',
				reason: 'full_timeframe_agreement',
				partial: false,
				coverage: 1,
				confirmedMultiTimeframe: true,
			});
			expect(res.recommendation.action).toBe(expectedAction);
			expect(res.summary).toMatchObject({ evaluated: 4, total: 4, missing: 0, coverage: 1 });
		});

		test('4/4 conflicting frames report mixed status and low confidence', async () => {
			const service = stubAnalyzeSymbol({
				'15m': okFrame('BUY'),
				'1h': okFrame('BUY'),
				'4h': okFrame('SELL'),
				'1D': okFrame('SELL'),
			});
			const res = await service.analyzeMultiTimeframe({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframes: requestedFrames,
			});

			expect(res.alignment).toMatchObject({
				status: 'mixed',
				confidence: 'low',
				reason: 'mixed_timeframe_signals',
				partial: false,
				coverage: 1,
				confirmedMultiTimeframe: false,
			});
			expect(res.recommendation.action).toBe('HOLD');
		});

		test('single-timeframe request is never represented as multi-timeframe confirmation', async () => {
			const service = stubAnalyzeSymbol({ '1h': okFrame('BUY') });
			const res = await service.analyzeMultiTimeframe({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframes: ['1h'],
			});

			expect(res.status).toBe('ok');
			expect(res.alignment).toMatchObject({
				status: 'bullish',
				confidence: 'low',
				reason: 'single_timeframe_request',
				partial: false,
				coverage: 1,
				confirmedMultiTimeframe: false,
			});
			expect(res.recommendation.action).toBe('BUY');
			expect(res.summary).toMatchObject({ evaluated: 1, total: 1, missing: 0, coverage: 1 });
		});
	});

	test('analyzeVolumeConfirmation returns volume ratio, OBV trend, and confirmation status', async () => {
		const klines = makeBinanceKlines(40, 200, 2);
		const fetchMock = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => klines,
		});

		const service = new NativeMarketAnalysisService({ fetchImpl: fetchMock });
		const res = await service.analyzeVolumeConfirmation({
			symbol: 'SOLUSDT',
			exchange: 'BINANCE',
			timeframe: '1h',
		});

		expect(res.supported).toBe(true);
		expect(res.status).toBe('ok');
		expect(res.volume_ratio).toBeGreaterThan(1);
		expect(res.volume_analysis).toEqual(expect.objectContaining({
			volume_ratio: res.volume_ratio,
			obv_trend: res.obv_trend,
			price_volume_confirmation: res.price_volume_confirmation,
		}));
		expect(['bullish', 'bearish', 'neutral']).toContain(res.obv_trend);
		expect(['confirmed', 'divergent', 'neutral']).toContain(res.price_volume_confirmation);
	});

	test('runScanner handles top_gainers/top_losers on BINANCE and rejects non-Binance exchanges', async () => {
		const tickers = [
			{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '4.5', quoteVolume: '50000000' },
			{ symbol: 'ETHUSDT', lastPrice: '3200', priceChangePercent: '-2.1', quoteVolume: '30000000' },
			{ symbol: 'SOLUSDT', lastPrice: '210', priceChangePercent: '8.2', quoteVolume: '20000000' },
			{ symbol: 'ILLIQUIDUSDT', lastPrice: '1', priceChangePercent: '99.0', quoteVolume: '100' },
		];
		const fetchMock = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => tickers,
		});

		const service = new NativeMarketAnalysisService({ fetchImpl: fetchMock });
		const gainers = await service.runScanner('top_gainers', { exchange: 'BINANCE', limit: 2 });
		expect(gainers.supported).toBe(true);
		expect(gainers.results.map((r) => r.symbol)).toEqual(['SOLUSDT', 'BTCUSDT']);
		expect(gainers.result.map((r) => r.symbol)).toEqual(['SOLUSDT', 'BTCUSDT']);
		expect(gainers.result[0].changePercent).toBe(8.2);

		const losers = await service.runScanner('top_losers', { exchange: 'BINANCE', limit: 1 });
		expect(losers.results.map((r) => r.symbol)).toEqual(['ETHUSDT']);

		const equityScan = await service.runScanner('top_gainers', { exchange: 'NASDAQ' });
		expect(equityScan.supported).toBe(false);
		expect(equityScan.status).toBe('unsupported');
	});

	test('runStrategyResearch backtests supported strategies and rejects unsupported ones', async () => {
		const oscillatingKlines = makeBinanceKlines(120, 100, 0, 4 * 3600_000).map((row, i) => {
			const price = 100 + Math.sin(i / 4) * 10;
			return [row[0], String(price), String(price * 1.02), String(price * 0.98), String(price), row[5], row[6]];
		});
		const fetchMock = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => oscillatingKlines,
		});

		const service = new NativeMarketAnalysisService({ fetchImpl: fetchMock });
		const btNoCost = await service.runStrategyResearch('backtest_strategy', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategy: 'ut_bot',
			timeframe: '4h',
		});
		expect(btNoCost.supported).toBe(true);
		expect(btNoCost.status).toBe('ok');
		expect(btNoCost.provider).toBe('native-strategy-research');
		expect(typeof btNoCost.win_rate).toBe('number');
		expect(typeof btNoCost.total_return_pct).toBe('number');

		const btWithCost = await service.runStrategyResearch('backtest_strategy', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategy: 'ut_bot',
			timeframe: '4h',
			commission_pct: 5,
			slippage_pct: 2,
		});
		expect(btWithCost.total_return_pct).toBeLessThan(btNoCost.total_return_pct);

		const wf = await service.runStrategyResearch('walk_forward_backtest_strategy', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategy: 'ut_bot',
			timeframe: '4h',
			n_splits: 2,
			train_ratio: 0.6,
		});
		expect(wf.status).toBe('ok');
		expect(wf.n_splits).toBe(2);
		expect(wf.train_ratio).toBe(0.6);
		expect(wf.folds).toHaveLength(2);

		const cmp = await service.runStrategyResearch('compare_strategies', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategies: ['ut_bot', 'ema_cross'],
			interval: '1d',
			period: '1y',
		});
		expect(cmp.supported).toBe(true);
		expect(cmp.timeframe).toBe('1D');
		expect(cmp.results).toHaveLength(2);
		expect(cmp.execution_assumptions).toMatchObject({ version: 1, fill_model: 'same_close', timeframe: '1D', commission_pct: 0, slippage_pct: 0 });
		expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('interval=1d') && String(c[0]).includes('limit=366'))).toBe(true);

		const unsupported = await service.runStrategyResearch('backtest_strategy', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategy: 'custom_pine_v5_magic',
		});
		expect(unsupported.supported).toBe(false);
		expect(unsupported.status).toBe('unsupported');
	});

	test.each([
		['next open', 0, 0, 0, 1, -4.55],
		['next open with costs', 1, 2, 0, 1, -10.1],
		['missing next bar', 0, 0, 1, 0, -9.09],
		['exit signal on the last bar', 0, 0, 2, 0, 9.09],
		['still-open next bar', 0, 0, 3, 0, 9.09],
		['walk-forward training boundary', 0, 0, 4, 0, 0],
		['compare retains close fills', 0, 0, 5, 1, 20],
		['causal comparison uses next open', 0, 0, 6, 1, -4.55],
		['causal comparison with costs', 1, 2, 10, 1, -10.1],
		['causal mixed strategies', 0, 0, 11, 1, -4.55],
		['causal comparison missing next open price', 0, 0, 12, 0, 9.09],
		['causal comparison missing next close price', 0, 0, 13, 0, 9.09],
		['causal comparison missing next bar', 0, 0, 7, 0, -9.09],
		['causal comparison final signal', 0, 0, 8, 0, 9.09],
		['causal comparison in-flight candle', 0, 0, 9, 0, 9.09],
	])('UT Bot fill uses closed, contiguous candles: %s', async (_case, commission, slippage, variant, trades, returnPct) => {
		const isWalkForward = variant === 4;
		const isCompare = variant >= 5;
		const candleVariant = variant >= 7 && variant <= 9 ? variant - 6 : variant;
		const history = makeBinanceKlines(isWalkForward ? 68 : 34, 100, 0, 4 * 3600_000);
		// The dip warms the stop into a short state. The last four bars then
		// signal long at 100 and short at 120, with next opens at 110 and 105.
		const prices = [[100, 80], [80, 100], [110, 145], [145, 120], [105, 100]];
		const klines = history.map((row, index) => {
			const [open, close] = prices[index - (isWalkForward ? 22 : 29)] || [100, 100];
			return [row[0], String(open), String(Math.max(open, close) + 1), String(Math.min(open, close) - 1), String(close), row[5], row[6]];
		});
		if (variant === 12) klines.at(-1)[1] = null;
		if (variant === 13) klines.at(-1)[4] = null;
		const lastClose = klines.at(-1)[6];
		let now = candleVariant === 3 ? lastClose - 1 : lastClose + 1;
		const rows = klines.filter((_row, index) => index !== 33 || (candleVariant !== 1 && candleVariant !== 2));
		if (candleVariant === 1) {
			const later = rows.length * 4 * 3600_000 + 4 * 3600_000;
			rows.push([history[0][0] + later, '105', '106', '99', '100', '100', history[0][0] + later + 4 * 3600_000 - 1]);
			now = rows[33][6] + 1;
		}
		const service = new NativeMarketAnalysisService({
			now: () => now,
			fetchImpl: async (url) => {
				expect(new URL(url).searchParams.get('interval')).toBe('4h');
				// The response can arrive after its still-open snapshot crosses the closing boundary.
				if (candleVariant === 3) now += 2;
				return { ok: true, json: async () => rows };
			},
		});
		const tool = isWalkForward ? 'walk_forward_backtest_strategy' : isCompare ? 'compare_strategies' : 'backtest_strategy';
		const result = await service.runStrategyResearch(tool, {
			symbol: 'BTCUSDT',
			strategy: 'ut_bot',
			strategies: variant === 11 ? ['ut_bot', 'rsi_reversion'] : ['ut_bot'],
			...(variant >= 6 ? { fill_model: 'next_open' } : {}),
			interval: '4h',
			commission_pct: commission,
			slippage_pct: slippage,
			n_splits: 2,
			train_ratio: 0.75,
		});
		expect(result.timeframe).toBe('4h');
		const metrics = isWalkForward ? result.folds[0].out_of_sample : isCompare ? result.results.find((entry) => entry.strategy === 'ut_bot') : result;
		if (variant === 11) {
			expect(result.results.map((entry) => entry.strategy).sort()).toEqual(['rsi_reversion', 'ut_bot']);
			expect(result.execution_assumptions.fill_model).toBe('next_open');
		}
		expect(metrics).toMatchObject({ trades_count: trades, total_return_pct: returnPct });
		if (isWalkForward) {
			expect(result.folds[0].in_sample).toMatchObject({ trades_count: 0, total_return_pct: 0 });
		}
		if (trades && !isCompare) {
			expect(result.trades).toEqual([{
				entryPrice: commission ? 112.2 : 110,
				exitPrice: commission ? 102.9 : 105,
				returnPct,
			}]);
		}
	});

	test('causal equity comparison refuses unverified market-session gaps', async () => {
		const service = new NativeMarketAnalysisService({ fetchImpl: jest.fn() });
		const result = await service.runStrategyResearch('compare_strategies', { symbol: 'AAPL', exchange: 'NASDAQ', interval: '1D', fill_model: 'next_open' });
		expect(result).toMatchObject({ supported: false, status: 'unsupported', reason: 'unsupported_equity_session_calendar' });
	});

	test('comparison rejects unknown fill models', async () => {
		const service = new NativeMarketAnalysisService();
		const result = await service.runStrategyResearch('compare_strategies', { symbol: 'BTCUSDT', fill_model: 'typo' });
		expect(result).toMatchObject({ supported: false, status: 'unsupported', reason: 'Unsupported fill model: typo' });
	});

	test('fetchCandles forwards AbortSignal to equity historical-data adapter', async () => {
		const controller = new AbortController();
		const getHistoricalBars = jest.fn().mockResolvedValue([
			[1700000000000, '100', '101', '99', '100.5', '1000'],
		]);
		const service = new NativeMarketAnalysisService({
			equityMarketDataService: {
				getStatus: () => ({ configured: true, enabled: true }),
				getHistoricalBars,
			},
		});

		await service.fetchCandles({
			symbol: 'AAPL',
			exchange: 'NASDAQ',
			timeframe: '1h',
			limit: 50,
			signal: controller.signal,
		});

		expect(getHistoricalBars).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'AAPL',
			exchange: 'NASDAQ',
			signal: controller.signal,
		}));
	});

	test('runScanner rejects unimplemented scan types before fetching market tickers', async () => {
		const fetchMock = jest.fn();
		const service = new NativeMarketAnalysisService({ fetchImpl: fetchMock });

		const ratingRes = await service.runScanner('rating_filter', { exchange: 'BINANCE' });
		expect(ratingRes.supported).toBe(false);
		expect(ratingRes.status).toBe('unsupported');

		const candlesRes = await service.runScanner('consecutive_candles_scan', { exchange: 'BINANCE' });
		expect(candlesRes.supported).toBe(false);
		expect(candlesRes.status).toBe('unsupported');

		expect(fetchMock).not.toHaveBeenCalled();
	});

	test('_simulateStrategy captures intra-trade drawdown while positions remain open', () => {
		const candles = [];
		for (let i = 0; i < 20; i += 1) {
			candles.push({ open: 100, high: 101, low: 99, close: 100, volume: 1000 });
		}
		const path = [96, 95, 80, 65, 50, 60, 75, 90, 105, 120, 140, 160, 180];
		for (const p of path) {
			candles.push({ open: p, high: p, low: p, close: p, volume: 1000 });
		}

		const service = new NativeMarketAnalysisService({ fetchImpl: jest.fn() });
		const sim = service._simulateStrategy(candles, 'rsi_reversion');
		expect(sim.trades_count).toBeGreaterThanOrEqual(1);
		expect(sim.max_drawdown_pct).toBeGreaterThan(20);
	});

	test('_simulateStrategy includes terminal open-position value in total_return_pct', () => {
		const candles = [];
		for (let i = 0; i < 20; i += 1) {
			candles.push({ open: 100, high: 101, low: 99, close: 100, volume: 1000 });
		}
		// Drop to trigger RSI < 30 entry and stay depressed at 50 without exiting
		for (const p of [96, 95, 80, 65, 50, 50, 50]) {
			candles.push({ open: p, high: p, low: p, close: p, volume: 1000 });
		}
		const service = new NativeMarketAnalysisService({ fetchImpl: jest.fn() });
		const sim = service._simulateStrategy(candles, 'rsi_reversion');
		expect(sim.total_return_pct).toBeLessThan(-10);
	});

	test('runScanner populates indicators.close, honors bbw_threshold, and fails when all technical candidates reject', async () => {
		const tickers = [
			{ symbol: 'BTCUSDT', lastPrice: '100', priceChangePercent: '3.2', quoteVolume: '50000000' },
		];
		// Tight-bandwidth candles (~0.008)
		const flatKlines = makeBinanceKlines(60, 100, 0).map((row, idx) => {
			const p = 100 + (idx % 2 === 0 ? 0.2 : -0.2);
			return [row[0], String(p), String(p + 0.1), String(p - 0.1), String(p), row[5], row[6]];
		});

		const fetchOk = jest.fn(async (url) => ({
			ok: true,
			status: 200,
			json: async () => (String(url).includes('/ticker/24hr') ? tickers : flatKlines),
		}));

		const service = new NativeMarketAnalysisService({ fetchImpl: fetchOk });
		const gainers = await service.runScanner('top_gainers', { exchange: 'BINANCE', limit: 1 });
		expect(gainers.results[0].indicators).toEqual({ close: 100 });

		const tight = await service.runScanner('bollinger_scan', { exchange: 'BINANCE', bbw_threshold: 0.001 });
		expect(tight.results).toHaveLength(0);

		const loose = await service.runScanner('bollinger_scan', { exchange: 'BINANCE', bbw_threshold: 0.1 });
		expect(loose.results).toHaveLength(1);
		expect(loose.results[0].indicators.close).toBe(100);
		expect(loose.results[0].bbw).toBe(loose.results[0].bandwidth);

		const fetchFailKlines = jest.fn(async (url) => {
			if (String(url).includes('/ticker/24hr')) {
				return { ok: true, status: 200, json: async () => tickers };
			}
			throw new Error('kline network failure');
		});
		const failService = new NativeMarketAnalysisService({ fetchImpl: fetchFailKlines });
		await expect(failService.runScanner('bollinger_scan', { exchange: 'BINANCE' })).rejects.toThrow('kline network failure');
	});

	test('top_losers excludes positive-return tickers, analyzeSymbol emits BB_upper/BB_lower, and fetchCandles paginates >1000 bars', async () => {
		const onlyGainers = [
			{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '3.2', quoteVolume: '50000000' },
			{ symbol: 'ETHUSDT', lastPrice: '3200', priceChangePercent: '1.1', quoteVolume: '30000000' },
		];
		const service = new NativeMarketAnalysisService({
			fetchImpl: jest.fn(async () => ({ ok: true, status: 200, json: async () => onlyGainers })),
		});
		const losers = await service.runScanner('top_losers', { exchange: 'BINANCE', limit: 5 });
		expect(losers.results).toHaveLength(0);

		const klines = makeBinanceKlines(60, 100, 1);
		const analysisService = new NativeMarketAnalysisService({
			fetchImpl: jest.fn(async () => ({ ok: true, status: 200, json: async () => klines })),
		});
		const analysis = await analysisService.analyzeSymbol({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		expect(analysis.technical_indicators.BB_upper).toBeGreaterThan(0);
		expect(analysis.technical_indicators.BB_lower).toBeGreaterThan(0);
		expect(analysis.bollinger_bands).toEqual(expect.objectContaining({ upper: analysis.technical_indicators.BB_upper }));
		expect(analysis.support_resistance).toEqual({
			supports: analysis.support_levels,
			resistances: analysis.resistance_levels,
		});

		const lowerBreakoutTickers = [
			{ symbol: 'BTCUSDT', lastPrice: '50', priceChangePercent: '-5.0', quoteVolume: '50000000' },
		];
		const flatKlines = makeBinanceKlines(60, 100, 0);
		const lowerService = new NativeMarketAnalysisService({
			fetchImpl: jest.fn(async (url) => ({
				ok: true,
				status: 200,
				json: async () => (String(url).includes('/ticker/24hr') ? lowerBreakoutTickers : flatKlines),
			})),
		});
		const lowerScan = await lowerService.runScanner('bollinger_scan', { exchange: 'BINANCE' });
		expect(lowerScan.results[0]).toEqual(expect.objectContaining({
			signal: 'lower_breakout',
			breakout_type: 'bearish',
			trading_recommendation: 'SELL',
		}));

		// Uptrend then sharp reversal in last 6 bars (RSI ~38, EMA bearish, MACD negative -> SELL -> BEARISH)
		const fallingKlines = makeBinanceKlines(60, 200, 1).map((row, idx) => {
			const p = idx < 35 ? 200 + idx : 235 - (idx - 34) * 1.2;
			const vol = idx === 59 ? '50000' : row[5];
			return [row[0], String(p), String(p + 1), String(p - 1), String(p), vol, row[6]];
		});
		const volService = new NativeMarketAnalysisService({
			fetchImpl: jest.fn(async (url) => ({
				ok: true,
				status: 200,
				json: async () => (String(url).includes('/ticker/24hr') ? lowerBreakoutTickers : fallingKlines),
			})),
		});
		const volScan = await volService.runScanner('volume_breakout_scanner', { exchange: 'BINANCE' });
		expect(volScan.results[0]).toEqual(expect.objectContaining({
			obv_trend: 'bearish',
			breakout_type: 'bearish',
			trading_recommendation: 'SELL',
		}));

		const bearishAnalysis = await volService.analyzeSymbol({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		expect(bearishAnalysis.sentiment).toBe('BEARISH');
		expect(bearishAnalysis.market_sentiment.overall_sentiment).toBe('BEARISH');

		const page1 = makeBinanceKlines(1000, 100, 0.1);
		const page2 = makeBinanceKlines(500, 50, 0.1).map((row, idx) => [row[0] - 1000 * 3600000 + idx * 3600000, ...row.slice(1)]);
		const pagedFetch = jest.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => page1 })
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => page2 });
		const pagedService = new NativeMarketAnalysisService({ fetchImpl: pagedFetch });
		const feed = await pagedService.fetchCandles({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h', limit: 1500 });
		expect(pagedFetch).toHaveBeenCalledTimes(2);
		expect(feed.candles.length).toBe(1500);
		expect(feed.candles[0].openTime).toBeLessThan(feed.candles[feed.candles.length - 1].openTime);
		for (let i = 1; i < feed.candles.length; i += 1) {
			expect(feed.candles[i].openTime).toBeGreaterThanOrEqual(feed.candles[i - 1].openTime);
		}
	});

	test('walk forward marks a gap at the training to test boundary as incomplete', async () => {
		const bars = makeBinanceKlines(100, 100, 0, 3600000).map((row, i) => i >= 35 ? [row[0] + 3600000, ...row.slice(1, 6), row[6] + 3600000] : row);
		const service = new NativeMarketAnalysisService({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => bars }) });
		const result = await service.runStrategyResearch('walk_forward_backtest_strategy', {
			symbol: 'BTCUSDT', exchange: 'BINANCE', strategy: 'ema_cross', timeframe: '1h', n_splits: 2, train_ratio: 0.7,
		});
		expect(result.status).toBe('ok');
		expect(result.aggregate_out_of_sample.windows[0].gaps).toBe(1);
		expect(result.aggregate_out_of_sample.incomplete).toBe(true);
	});

	test('walk forward reports missing training candles that affect indicator warmup', async () => {
		const bars = makeBinanceKlines(100, 100, 0, 3600000).map((row, i) => i >= 10 ? [row[0] + 3600000, ...row.slice(1, 6), row[6] + 3600000] : row);
		const service = new NativeMarketAnalysisService({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => bars }) });
		const result = await service.runStrategyResearch('walk_forward_backtest_strategy', {
			symbol: 'BTCUSDT', exchange: 'BINANCE', strategy: 'ema_cross', timeframe: '1h', n_splits: 2, train_ratio: 0.7,
		});
		expect(result.aggregate_out_of_sample.windows[0].training_gaps).toBe(1);
		expect(result.aggregate_out_of_sample.incomplete).toBe(true);
	});

	test('walk forward detects a gap between adjacent folds', async () => {
		const bars = makeBinanceKlines(100, 100, 0, 3600000).map((row, i) => i >= 50 ? [row[0] + 3600000, ...row.slice(1, 6), row[6] + 3600000] : row);
		const service = new NativeMarketAnalysisService({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => bars }) });
		const result = await service.runStrategyResearch('walk_forward_backtest_strategy', {
			symbol: 'BTCUSDT', exchange: 'BINANCE', strategy: 'ema_cross', timeframe: '1h', n_splits: 2, train_ratio: 0.7,
		});
		expect(result.aggregate_out_of_sample.windows[1].training_gaps).toBe(1);
		expect(result.aggregate_out_of_sample.incomplete).toBe(true);
	});

	test('walk forward reports zero closed trades for flat prices and insufficient history separately', async () => {
		const bars = makeBinanceKlines(100, 100, 0, 3600000);
		const service = new NativeMarketAnalysisService({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => bars }) });
		const args = { symbol: 'BTCUSDT', exchange: 'BINANCE', strategy: 'ema_cross', timeframe: '1h', n_splits: 2 };
		const result = await service.runStrategyResearch('walk_forward_backtest_strategy', args);
		expect(result.aggregate_out_of_sample).toEqual(expect.objectContaining({ closed_trades: 0, wins: 0, losses: 0, net_compounded_return_pct: 0, small_sample: true }));
		const insufficient = await service.runStrategyResearch('walk_forward_backtest_strategy', { ...args, n_splits: 5 });
		expect(insufficient.status).toBe('insufficient_history');
		expect(insufficient.aggregate_out_of_sample).toBeUndefined();
	});

	test('walk_forward_backtest_strategy warms OOS indicators with preceding training bars', async () => {
		// 100 bars with sinusoidal oscillation so EMA(9/21) crosses inside short 15-bar OOS partitions
		const oscillating = makeBinanceKlines(100, 100, 0).map((row, i) => {
			const price = 100 + Math.sin(i / 3) * 15;
			return [row[0], String(price), String(price * 1.01), String(price * 0.99), String(price), row[5], row[6]];
		});
		const service = new NativeMarketAnalysisService({
			fetchImpl: jest.fn(async () => ({ ok: true, status: 200, json: async () => oscillating })),
		});
		const wf = await service.runStrategyResearch('walk_forward_backtest_strategy', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategy: 'ema_cross',
			timeframe: '4h',
			n_splits: 2,
			train_ratio: 0.7,
		});
		expect(wf.status).toBe('ok');
		const totalOosTrades = wf.folds.reduce((sum, f) => sum + f.out_of_sample.trades_count, 0);
		expect(totalOosTrades).toBeGreaterThan(0);
		expect(wf.aggregate_out_of_sample.closed_trades).toBe(totalOosTrades);
		expect(wf.aggregate_out_of_sample.windows).toHaveLength(2);
		expect(wf.out_of_sample).toEqual(wf.folds[1].out_of_sample);
	});

	test('walk forward compounds contrasting test windows without counting training trades', async () => {
		const bars = makeBinanceKlines(100, 100, 0, 3600000).map((row, i) => {
			const price = i < 50 ? 100 + Math.sin(i / 3) * 15 : 100;
			return [row[0], String(price), String(price * 1.01), String(price * 0.99), String(price), row[5], row[6]];
		});
		const service = new NativeMarketAnalysisService({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => bars }) });
		const result = await service.runStrategyResearch('walk_forward_backtest_strategy', {
			symbol: 'BTCUSDT', exchange: 'BINANCE', strategy: 'ema_cross', timeframe: '1h', n_splits: 2, train_ratio: 0.7,
		});
		const [first, second] = result.folds.map((fold) => fold.out_of_sample);
		// This fixture has one completed training trade and one completed OOS trade.
		// The OOS entry and exit occur at bars 40 and 49; training P&L is excluded.
		const expectedReturn = ((100 + Math.sin(49 / 3) * 15) / (100 + Math.sin(40 / 3) * 15) - 1) * 100;
		expect(result.folds[0].in_sample.trades_count).toBe(1);
		expect(result.aggregate_out_of_sample).toEqual(expect.objectContaining({ closed_trades: 1, wins: 0, losses: 1 }));
		expect(result.aggregate_out_of_sample.net_compounded_return_pct).toBeCloseTo(expectedReturn, 2);
		expect(first.total_return_pct).not.toBe(second.total_return_pct);
		expect(result.aggregate_out_of_sample.net_compounded_return_pct).toBeCloseTo(((1 + first.total_return_pct / 100) * (1 + second.total_return_pct / 100) - 1) * 100, 1);
		expect(result.aggregate_out_of_sample.closed_trades).toBe(first.trades_count + second.trades_count);
		expect(result.aggregate_out_of_sample.windows.map((window) => window.bar_count)).toEqual([15, 15]);
		expect(result.out_of_sample).toEqual(second);
	});

	test('walk forward compounds two nonzero fold returns without intermediate rounding', async () => {
		const price = (i) => 100 + Math.sin(i / 3) * 15;
		const bars = makeBinanceKlines(100, 100, 0, 3600000).map((row, i) => [row[0], String(price(i)), String(price(i) * 1.01), String(price(i) * 0.99), String(price(i)), row[5], row[6]]);
		const service = new NativeMarketAnalysisService({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => bars }) });
		const result = await service.runStrategyResearch('walk_forward_backtest_strategy', {
			symbol: 'BTCUSDT', exchange: 'BINANCE', strategy: 'ema_cross', timeframe: '1h', n_splits: 2, train_ratio: 0.7,
		});
		// The first window closes bars 40 to 49; the second marks an open position from 96 to 99.
		const expected = (price(49) / price(40) * price(99) / price(96) - 1) * 100;
		expect(result.folds[0].out_of_sample.total_return_pct).not.toBe(0);
		expect(result.folds[1].out_of_sample.total_return_pct).not.toBe(0);
		expect(result.aggregate_out_of_sample.net_compounded_return_pct).toBeCloseTo(expected, 2);
	});

	test('preserves low-priced precision, returns neutral RSI on flat series, and excludes unfinished candles from research', async () => {
		const { computeRsi, analyzeCandles } = require('../../src/services/marketData/nativeIndicators');
		const flatCloses = new Array(60).fill(100);
		expect(computeRsi(flatCloses, 14)).toBe(50);
		const flatCandles = flatCloses.map((p, idx) => ({
			openTime: idx * 3600000,
			closeTime: idx * 3600000 + 3599999,
			open: p,
			high: p,
			low: p,
			close: p,
			volume: 1000,
		}));
		expect(analyzeCandles(flatCandles).recommendation).toBe('NEUTRAL');

		const microCandles = Array.from({ length: 40 }, (_, i) => ({
			openTime: i * 3600000,
			closeTime: i * 3600000 + 3599999,
			open: 0.00000042,
			high: 0.00000044,
			low: 0.00000040,
			close: 0.00000042 + (i % 2) * 0.00000001,
			volume: 1000,
		}));
		const microAnalysis = analyzeCandles(microCandles);
		expect(microAnalysis.currentPrice).toBeGreaterThan(0);
		expect(microAnalysis.indicators.atr).toBeGreaterThan(0);
		expect(microAnalysis.indicators.bollinger.upper).toBeGreaterThan(0);

		const nowMs = 1700000000000;
		const klinesWithUnfinished = makeBinanceKlines(40, 100, 0).map((row, i) => [
			nowMs - (40 - i) * 3600000,
			row[1],
			row[2],
			row[3],
			row[4],
			row[5],
			i === 39 ? nowMs + 1800000 : nowMs - (39 - i) * 3600000 - 1,
		]);
		const spySim = jest.spyOn(NativeMarketAnalysisService.prototype, '_simulateStrategy');
		const service = new NativeMarketAnalysisService({
			now: () => nowMs,
			fetchImpl: jest.fn(async () => ({ ok: true, status: 200, json: async () => klinesWithUnfinished })),
		});
		await service.runStrategyResearch('backtest_strategy', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			strategy: 'ut_bot',
			interval: '1h',
		});
		expect(spySim).toHaveBeenCalledWith(expect.arrayContaining([]), 'ut_bot', expect.anything());
		expect(spySim.mock.calls[0][0]).toHaveLength(39);
		spySim.mockRestore();

		const minFetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => klinesWithUnfinished.slice(0, 35) }));
		const minService = new NativeMarketAnalysisService({ now: () => nowMs, fetchImpl: minFetch });
		await minService.fetchCandles({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1m', limit: 35 });
		await minService.fetchCandles({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '30m', limit: 35 });
		expect(String(minFetch.mock.calls[0][0])).toContain('interval=1m');
		expect(String(minFetch.mock.calls[1][0])).toContain('interval=30m');

		const cmpCoverage = await minService.runStrategyResearch('compare_strategies', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			interval: '1h',
			period: '1y',
		});
		expect(cmpCoverage.coverage).toEqual(expect.objectContaining({
			complete: false,
			actual_bars: 35,
			requested_bars: 8760,
		}));
	});

	describe('equity corporate-action / split accounting (#1711)', () => {
		const DAY_MS = 86400_000;
		const BASE_TS = Date.parse('2026-01-01T00:00:00Z');

		function makeDailyBars(closes) {
			return closes.map((price, i) => [
				BASE_TS + i * DAY_MS,
				String(price),
				String(price),
				String(price),
				String(price),
				'1000',
			]);
		}

		function makeDailyCandles(closes) {
			return closes.map((price, i) => ({
				openTime: BASE_TS + i * DAY_MS,
				closeTime: BASE_TS + (i + 1) * DAY_MS - 1,
				open: price,
				high: price,
				low: price,
				close: price,
				volume: 1000,
			}));
		}

		test('fails closed with unsupported status when raw equity adjustment coverage is unknown', async () => {
			const bars = makeDailyBars([...new Array(25).fill(100), 102, 51, 51, 51, 51]);
			const service = new NativeMarketAnalysisService({
				now: () => BASE_TS + 40 * DAY_MS,
				equityMarketDataService: {
					getStatus: () => ({ configured: true, enabled: true }),
					getHistoricalBars: jest.fn().mockResolvedValue(bars),
				},
			});

			const res = await service.runStrategyResearch('backtest_strategy', {
				symbol: 'NVDA',
				exchange: 'NASDAQ',
				strategy: 'ema_cross',
				timeframe: '1D',
			});

			expect(res).toMatchObject({
				supported: false,
				status: 'unsupported',
				reason: 'unverified_corporate_action_adjustment',
				price_basis: {
					market_type: 'equity',
					adjustment: 'none',
					adjustment_coverage: 'unknown',
					adjustment_anchor: null,
					dividends_modeled: false,
					return_type: 'price_return',
					splits_applied: 0,
				},
			});
		});

		test('2-for-1 split with verified corporate-action event produces zero split-only loss, drawdown, or spurious trade', async () => {
			const closes = [...new Array(25).fill(100), 102, 51, 51, 51, 51];
			const splitTime = BASE_TS + 26 * DAY_MS;
			const service = new NativeMarketAnalysisService({
				now: () => BASE_TS + 40 * DAY_MS,
				equityMarketDataService: {
					getStatus: () => ({ configured: true, enabled: true }),
					getHistoricalBars: jest.fn().mockResolvedValue(makeDailyBars(closes)),
				},
			});

			const res = await service.runStrategyResearch('backtest_strategy', {
				symbol: 'NVDA',
				exchange: 'NASDAQ',
				strategy: 'ema_cross',
				timeframe: '1D',
				splitEvents: [{ effectiveTime: splitTime, ratio: 2 }],
			});

			expect(res.supported).toBe(true);
			expect(res.status).toBe('ok');
			expect(res.trades_count).toBe(0);
			expect(res.total_return_pct).toBe(0);
			expect(res.max_drawdown_pct).toBe(0);
			expect(res.price_basis).toMatchObject({
				market_type: 'equity',
				adjustment: 'event_adjusted',
				adjustment_coverage: 'verified_splits',
				dividends_modeled: false,
				return_type: 'price_return',
				splits_applied: 1,
			});
			expect(res.price_basis.adjustment_anchor).toBe(new Date(BASE_TS + 29 * DAY_MS).toISOString());
		});

		test('does not double-apply splitEvents when metadata envelope already reports adjust=splits', async () => {
			// Prices are already split-adjusted (flat 50 -> 51 -> 51). Applying ratio=2 again would fabricate a +100% return.
			const adjustedCloses = [...new Array(25).fill(50), 51, 51, 51, 51, 51];
			const splitTime = BASE_TS + 26 * DAY_MS;
			const service = new NativeMarketAnalysisService({
				now: () => BASE_TS + 40 * DAY_MS,
				equityMarketDataService: {
					getStatus: () => ({ configured: true, enabled: true }),
					getHistoricalBars: jest.fn().mockResolvedValue({
						bars: makeDailyBars(adjustedCloses),
						adjust: 'splits',
						splitEvents: [{ effectiveTime: splitTime, ratio: 2 }],
					}),
				},
			});

			const res = await service.runStrategyResearch('backtest_strategy', {
				symbol: 'NVDA',
				exchange: 'NASDAQ',
				strategy: 'ema_cross',
				timeframe: '1D',
			});

			expect(res.supported).toBe(true);
			expect(res.status).toBe('ok');
			expect(res.trades_count).toBe(0);
			expect(res.total_return_pct).toBe(0);
			expect(res.max_drawdown_pct).toBe(0);
			expect(res.price_basis).toMatchObject({
				market_type: 'equity',
				adjustment: 'splits',
				adjustment_coverage: 'provider_split_adjusted',
				dividends_modeled: false,
				return_type: 'price_return',
				splits_applied: 0,
			});
		});

		test('1-for-4 reverse split with verified corporate-action event produces zero split-only return or drawdown', async () => {
			const closes = [...new Array(25).fill(25), 26, 104, 104, 104, 104];
			const splitTime = BASE_TS + 26 * DAY_MS;
			const service = new NativeMarketAnalysisService({
				now: () => BASE_TS + 40 * DAY_MS,
				equityMarketDataService: {
					getStatus: () => ({ configured: true, enabled: true }),
					getHistoricalBars: jest.fn().mockResolvedValue(makeDailyBars(closes)),
				},
			});

			const res = await service.runStrategyResearch('backtest_strategy', {
				symbol: 'REVCO',
				exchange: 'NASDAQ',
				strategy: 'ema_cross',
				timeframe: '1D',
				splitEvents: [{ effectiveTime: splitTime, ratio: 0.25 }],
			});

			expect(res.status).toBe('ok');
			expect(res.trades_count).toBe(0);
			expect(res.total_return_pct).toBe(0);
			expect(res.max_drawdown_pct).toBe(0);
			expect(res.price_basis.splits_applied).toBe(1);
		});

		test('genuine -50% price gap with verified_none split coverage preserves real loss and drawdown', async () => {
			const closes = [...new Array(25).fill(100), 102, 51, 51, 51, 51];
			const service = new NativeMarketAnalysisService({
				now: () => BASE_TS + 40 * DAY_MS,
				equityMarketDataService: {
					getStatus: () => ({ configured: true, enabled: true }),
					getHistoricalBars: jest.fn().mockResolvedValue(makeDailyBars(closes)),
				},
			});

			const res = await service.runStrategyResearch('backtest_strategy', {
				symbol: 'GAPCO',
				exchange: 'NASDAQ',
				strategy: 'ema_cross',
				timeframe: '1D',
				splitCoverage: 'verified_none',
			});

			expect(res.status).toBe('ok');
			expect(res.trades_count).toBe(1);
			expect(res.total_return_pct).toBe(-50);
			expect(res.max_drawdown_pct).toBe(50);
			expect(res.price_basis).toMatchObject({
				market_type: 'equity',
				adjustment: 'none',
				adjustment_coverage: 'verified_none',
				dividends_modeled: false,
				return_type: 'price_return',
				splits_applied: 0,
			});
		});

		test('causal point-in-time adjustment ensures future splits cannot alter prior decisions', () => {
			const { adjustCandlesForSplitsPointInTime } = require('../../src/services/marketData/NativeMarketAnalysisService');
			const candles = makeDailyCandles([...new Array(25).fill(100), 102, 51, 51, 51, 51]);
			const futureSplit = [{ effectiveTime: BASE_TS + 26 * DAY_MS, ratio: 2 }];

			const beforeWithoutSplit = adjustCandlesForSplitsPointInTime(candles, [], 25);
			const beforeWithFutureSplit = adjustCandlesForSplitsPointInTime(candles, futureSplit, 25);
			expect(beforeWithFutureSplit).toEqual(beforeWithoutSplit);

			const service = new NativeMarketAnalysisService({ fetchImpl: jest.fn() });
			const simWithout = service._simulateStrategy(candles.slice(0, 26), 'ema_cross');
			const simWithFuture = service._simulateStrategy(candles.slice(0, 26), 'ema_cross', {
				splitEvents: futureSplit,
			});
			expect(simWithFuture).toEqual(simWithout);

			// Out-of-window splits must bypass per-prefix recomputation (regression guard for Codex P2).
			const longCandles = makeDailyCandles(Array.from({ length: 400 }, (_, i) => 100 + Math.sin(i / 5) * 10));
			const farFutureSplit = [{ effectiveTime: BASE_TS + 500 * DAY_MS, ratio: 2 }];
			const rsiWithout = service._simulateStrategy(longCandles, 'rsi_reversion');
			const start = Date.now();
			const rsiWithFuture = service._simulateStrategy(longCandles, 'rsi_reversion', {
				splitEvents: farFutureSplit,
			});
			expect(rsiWithFuture).toEqual(rsiWithout);
			expect(Date.now() - start).toBeLessThan(1000);
		});

		test('compare_strategies and walk_forward_backtest_strategy include price_basis for equities and crypto', async () => {
			const equityCloses = [...new Array(60).fill(100), 102, 103, 104, 105, 106, 107];
			const getHistoricalBars = jest.fn().mockResolvedValue(makeDailyBars(equityCloses));
			const equityService = new NativeMarketAnalysisService({
				now: () => BASE_TS + 80 * DAY_MS,
				equityMarketDataService: {
					ALLOWED_ADJUST_MODES: ['none', 'splits'],
					getStatus: () => ({ configured: true, enabled: true }),
					getHistoricalBars,
				},
			});

			const cmp = await equityService.runStrategyResearch('compare_strategies', {
				symbol: 'AAPL',
				exchange: 'NASDAQ',
				timeframe: '1D',
				strategies: ['ema_cross'],
			});
			expect(getHistoricalBars).toHaveBeenCalledWith(expect.objectContaining({ adjust: 'splits' }));
			expect(cmp.status).toBe('ok');
			expect(cmp.price_basis).toMatchObject({
				market_type: 'equity',
				adjustment: 'splits',
				adjustment_coverage: 'provider_split_adjusted',
				dividends_modeled: false,
				return_type: 'price_return',
			});

			const wf = await equityService.runStrategyResearch('walk_forward_backtest_strategy', {
				symbol: 'AAPL',
				exchange: 'NASDAQ',
				timeframe: '1D',
				strategy: 'ema_cross',
				n_splits: 2,
			});
			expect(wf.status).toBe('ok');
			expect(wf.aggregate_out_of_sample.gap_detection).toBe('unknown_market_calendar');
			expect(wf.aggregate_out_of_sample.windows[0].gaps).toBeNull();
			expect(wf.aggregate_out_of_sample.windows[0].training_gaps).toBeNull();
			expect(wf.price_basis).toMatchObject({
				market_type: 'equity',
				adjustment: 'splits',
				adjustment_coverage: 'provider_split_adjusted',
				dividends_modeled: false,
				return_type: 'price_return',
			});

			const cryptoService = new NativeMarketAnalysisService({
				fetchImpl: jest.fn().mockResolvedValue({
					ok: true,
					status: 200,
					json: async () => makeBinanceKlines(40, 50000, 100),
				}),
			});
			const cryptoBt = await cryptoService.runStrategyResearch('backtest_strategy', {
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				strategy: 'ema_cross',
				timeframe: '1h',
			});
			expect(cryptoBt.status).toBe('ok');
			expect(cryptoBt.price_basis).toEqual({
				market_type: 'crypto',
				adjustment: 'none',
				adjustment_coverage: 'not_applicable',
				adjustment_anchor: null,
				dividends_modeled: false,
				return_type: 'price_return',
				splits_applied: 0,
			});
		});
	});
});
