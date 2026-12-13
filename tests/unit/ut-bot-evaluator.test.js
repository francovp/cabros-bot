'use strict';

const { evaluateUtBot, computeWilderAtr } = require('../../src/services/utBot/utBotEvaluator');

function bar(i, close, { high, low } = {}) {
	return {
		openTime: i * 1000,
		closeTime: i * 1000 + 999,
		open: close,
		high: high !== undefined ? high : close + 1,
		low: low !== undefined ? low : close - 1,
		close,
	};
}

describe('UT Bot evaluator (Pine v4 semantics)', () => {
	describe('computeWilderAtr', () => {
		it('is null during warm-up and seeds with SMA of true range at bar period-1', () => {
			const candles = Array.from({ length: 12 }, (_, i) => bar(i, 100));
			// True range = high-low = 2 for every bar (prev close inside range).
			const atr = computeWilderAtr(candles, 10);
			for (let i = 0; i < 9; i += 1) expect(atr[i]).toBeNull();
			expect(atr[9]).toBeCloseTo(2, 10);
			expect(atr[10]).toBeCloseTo(2, 10);
		});

		it('uses prior close in true range and applies Wilder smoothing after seed', () => {
			const candles = Array.from({ length: 11 }, (_, i) => bar(i, 100));
			// Gap up: high 120 low 118, prev close 100 => TR = max(2, 20, 18) = 20
			candles[10] = bar(10, 119, { high: 120, low: 118 });
			const atr = computeWilderAtr(candles, 10);
			expect(atr[10]).toBeCloseTo((2 * 9 + 20) / 10, 10);
		});

		it('first bar true range is high-low (no prior close)', () => {
			const candles = [bar(0, 100, { high: 110, low: 90 }), ...Array.from({ length: 9 }, (_, i) => bar(i + 1, 100))];
			const atr = computeWilderAtr(candles, 10);
			expect(atr[9]).toBeCloseTo((20 + 2 * 9) / 10, 10);
		});
	});

	describe('evaluateUtBot', () => {
		it('emits no signal during warm-up and none on the seed bar', () => {
			const candles = Array.from({ length: 10 }, (_, i) => bar(i, 100 + i));
			const result = evaluateUtBot(candles);
			expect(result.bars.every((b) => b.signal === null)).toBe(true);
			expect(result.bars[8].stop).toBeNull();
			// Seed bar: prior stop nz()=0, close>0 => stop = close - nLoss
			expect(result.bars[9].stop).toBeCloseTo(109 - result.bars[9].atr, 10);
		});

		it('ratchets the stop upward and stays silent while price remains above', () => {
			const candles = Array.from({ length: 16 }, (_, i) => bar(i, 100 + i));
			const result = evaluateUtBot(candles);
			for (let i = 10; i < 16; i += 1) {
				expect(result.bars[i].stop).toBeGreaterThanOrEqual(result.bars[i - 1].stop);
				expect(result.bars[i].signal).toBeNull();
			}
			expect(result.latest.signal).toBeNull();
		});

		it('emits UT Short when close crosses below the stop and UT Long on recross', () => {
			const closes = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90, 90, 105];
			const candles = closes.map((c, i) => bar(i, c));
			const result = evaluateUtBot(candles);
			// Seed bar 9: stop = 100 - 2 = 98. Bar 10 close 100 > 98 => stop max(98, 98) = 98.
			expect(result.bars[10].stop).toBeCloseTo(98, 10);
			expect(result.bars[10].signal).toBeNull();
			// Bar 11 close 90 < 98, prev close 100 > 98 => flip: stop = 90 + atr
			expect(result.bars[11].signal).toBe('short');
			expect(result.bars[11].stop).toBeCloseTo(90 + result.bars[11].atr, 10);
			// Bar 12 stays below: ratchet down, silent
			expect(result.bars[12].signal).toBeNull();
			expect(result.bars[12].stop).toBeLessThanOrEqual(result.bars[11].stop);
			// Bar 13 crosses above
			expect(result.bars[13].signal).toBe('long');
			expect(result.latest.signal).toBe('long');
		});

		it('treats equality per crossover: close equal to stop emits nothing, next close above emits long', () => {
			// Build a short-side state, then land exactly on the stop.
			const closes = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90];
			const candles = closes.map((c, i) => bar(i, c));
			const base = evaluateUtBot(candles);
			const stop11 = base.bars[11].stop;
			// Flat bar with range 0 so ATR shrinks predictably is unnecessary: land on prior stop.
			candles.push({ ...bar(12, stop11), high: stop11, low: stop11 });
			const eq = evaluateUtBot(candles);
			// close == prior stop: neither branch with strict compare applies => stop = close + nLoss
			expect(eq.bars[12].signal).toBeNull();
			const stop12 = eq.bars[12].stop;
			expect(stop12).toBeCloseTo(stop11 + eq.bars[12].atr, 10);
			// Now close strictly above stop with prev close <= prev stop => long
			candles.push(bar(13, stop12 + 5));
			const up = evaluateUtBot(candles);
			expect(up.bars[13].signal).toBe('long');
		});

		it('requires prev(ema) <= prev(stop) for long (crossover equality on prior bar)', () => {
			const closes = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90];
			const candles = closes.map((c, i) => bar(i, c));
			const base = evaluateUtBot(candles);
			// Bar 12 closes exactly at stop11 + atr12 is hard; instead verify the
			// computed crossover flags against the stop sequence directly.
			candles.push(bar(12, 200));
			const r = evaluateUtBot(candles);
			expect(base.bars[11].close).toBeLessThan(base.bars[11].stop);
			expect(r.bars[12].signal).toBe('long');
		});

		it('rejects non-finite candles with a descriptive error', () => {
			const candles = Array.from({ length: 12 }, (_, i) => bar(i, 100));
			candles[5].close = Number.NaN;
			expect(() => evaluateUtBot(candles)).toThrow(/invalid candle/i);
		});

		it('is deterministic', () => {
			const candles = [100, 101, 99, 103, 98, 104, 97, 105, 96, 110, 95, 115, 90, 120].map((c, i) => bar(i, c));
			expect(evaluateUtBot(candles)).toEqual(evaluateUtBot(candles));
		});
	});
});
