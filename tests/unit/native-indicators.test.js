'use strict';

const {
	computeSma,
	computeEma,
	computeRsi,
	computeMacd,
	computeBollingerBands,
	computeAdx,
	computeVolumeProfile,
	computeSupportResistance,
	computeRecommendation,
	analyzeCandles,
} = require('../../src/services/marketData/nativeIndicators');

function makeCandles(closes, baseVolume = 1000, stepMs = 3600_000, startMs = 1700000000000) {
	return closes.map((close, idx) => {
		const open = idx > 0 ? closes[idx - 1] : close * 0.995;
		const high = Math.max(open, close) * 1.01;
		const low = Math.min(open, close) * 0.99;
		return {
			openTime: startMs + idx * stepMs,
			closeTime: startMs + (idx + 1) * stepMs - 1,
			open,
			high,
			low,
			close,
			volume: baseVolume * (1 + (idx % 5) * 0.1),
		};
	});
}

describe('nativeIndicators', () => {
	test('computeSma and computeEma return null when history is insufficient', () => {
		expect(computeSma([100, 102], 5)).toBeNull();
		expect(computeEma([100, 102], 5)).toBeNull();
		expect(computeSma([10, 20, 30, 40, 50], 5)).toBe(30);
	});

	test('computeRsi returns bounded 0-100 Wilder RSI and null on insufficient history', () => {
		expect(computeRsi([100, 101, 102], 14)).toBeNull();
		const uptrend = Array.from({ length: 30 }, (_, i) => 100 + i * 2);
		const rsiUp = computeRsi(uptrend, 14);
		expect(rsiUp).toBeGreaterThan(70);
		expect(rsiUp).toBeLessThanOrEqual(100);

		const downtrend = Array.from({ length: 30 }, (_, i) => 200 - i * 2);
		const rsiDown = computeRsi(downtrend, 14);
		expect(rsiDown).toBeLessThan(30);
		expect(rsiDown).toBeGreaterThanOrEqual(0);
	});

	test('computeMacd returns macd, signal, and histogram for sufficient series', () => {
		expect(computeMacd(Array.from({ length: 20 }, (_, i) => 100 + i))).toBeNull();
		const closes = Array.from({ length: 50 }, (_, i) => 100 + Math.sin(i / 4) * 5 + i * 0.4);
		const macd = computeMacd(closes);
		expect(macd).toEqual(expect.objectContaining({
			macd: expect.any(Number),
			signal: expect.any(Number),
			histogram: expect.any(Number),
		}));
	});

	test('computeBollingerBands computes upper > middle > lower and width', () => {
		expect(computeBollingerBands([10, 11], 20)).toBeNull();
		const closes = Array.from({ length: 25 }, (_, i) => 100 + (i % 2 === 0 ? 2 : -2));
		const bb = computeBollingerBands(closes, 20, 2);
		expect(bb.middle).toBeCloseTo(100, 1);
		expect(bb.upper).toBeGreaterThan(bb.middle);
		expect(bb.lower).toBeLessThan(bb.middle);
		expect(bb.bandwidth).toBeGreaterThan(0);
	});

	test('computeAdx computes adx, plusDi, minusDi and returns null when short', () => {
		const shortCandles = makeCandles([100, 101, 102]);
		expect(computeAdx(shortCandles, 14)).toBeNull();

		const trendCandles = makeCandles(Array.from({ length: 40 }, (_, i) => 100 + i * 1.5));
		const adx = computeAdx(trendCandles, 14);
		expect(adx.adx).toBeGreaterThan(20);
		expect(adx.plusDi).toBeGreaterThan(adx.minusDi);
	});

	test('computeVolumeProfile calculates volume ratio, obv trend, and confirmation', () => {
		const closes = Array.from({ length: 25 }, (_, i) => 100 + i * 0.5);
		const candles = makeCandles(closes, 1000);
		candles[candles.length - 1].volume = 3000;
		const profile = computeVolumeProfile(candles, 20);
		expect(profile.volume_ratio).toBeGreaterThan(2);
		expect(profile.obv_trend).toBe('bullish');
		expect(profile.price_volume_confirmation).toBe('confirmed');
		expect(profile.vwap).toBeGreaterThan(0);
	});

	test('computeSupportResistance extracts bounded support and resistance levels', () => {
		const closes = [100, 105, 102, 108, 101, 110, 103, 107, 99, 104, 106, 102, 109, 105, 103, 107, 101, 106, 104, 105];
		const candles = makeCandles(closes);
		const sr = computeSupportResistance(candles, 20);
		expect(sr.support_levels.length).toBeGreaterThan(0);
		expect(sr.resistance_levels.length).toBeGreaterThan(0);
		expect(sr.support_levels[0]).toBeLessThanOrEqual(sr.resistance_levels[0]);
	});

	test('analyzeCandles returns insufficient_history when fewer than 15 candles are given', () => {
		const result = analyzeCandles(makeCandles([100, 101, 102]), { timeframe: '1h' });
		expect(result.status).toBe('insufficient_history');
		expect(result.recommendation).toBe('UNAVAILABLE');
	});

	test('analyzeCandles produces deterministic indicators and recommendation on valid candles', () => {
		const closes = Array.from({ length: 60 }, (_, i) => (
			i < 48 ? 100 + (i % 3) * 0.3 : 101 + (i - 48) * 0.6
		));
		const result = analyzeCandles(makeCandles(closes), { timeframe: '4h' });
		expect(result.status).toBe('ok');
		expect(result.indicators.rsi).toBeGreaterThan(50);
		expect(result.indicators.ema20).toBeGreaterThan(result.indicators.ema50);
		expect(result.indicators.atr).toBeGreaterThan(0);
		expect(['BUY', 'STRONG_BUY']).toContain(result.recommendation);
		expect(computeRecommendation(result.indicators, closes[closes.length - 1]).recommendation).toBe(result.recommendation);
	});
});
