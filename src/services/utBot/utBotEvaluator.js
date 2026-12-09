'use strict';

/**
 * Pure, deterministic port of the "UT Bot Alerts" Pine Script v4 indicator.
 *
 *   xATR  = atr(c)                       // Wilder RMA of true range
 *   nLoss = a * xATR
 *   stop := src > nz(stop[1]) and src[1] > nz(stop[1]) ? max(nz(stop[1]), src - nLoss)
 *         : src < nz(stop[1]) and src[1] < nz(stop[1]) ? min(nz(stop[1]), src + nLoss)
 *         : src > nz(stop[1]) ? src - nLoss : src + nLoss
 *   ema   = ema(src, 1)                  // identical to src
 *   buy   = src > stop and crossover(ema, stop)
 *   sell  = src < stop and crossover(stop, ema)
 *
 * Pine semantics preserved:
 *   - `atr()` is `na` until `period` true ranges exist; the seed is their SMA.
 *     The first bar's true range is high-low because the prior close is `na`.
 *   - While ATR is `na` the stop is `na`; `nz()` treats a prior `na` stop as 0.
 *   - `crossover(a, b)` is `a > b and a[1] <= b[1]`; any `na` operand is false,
 *     so the seed bar (prior stop `na`) can never emit.
 *
 * Standard (non Heikin Ashi) candles only. UT Long / UT Short are informational
 * labels, not trade instructions.
 */

const DEFAULT_KEY_VALUE = 1;
const DEFAULT_ATR_PERIOD = 10;

function assertCandles(candles) {
	if (!Array.isArray(candles)) {
		throw new TypeError('UT Bot evaluator expects an array of candles');
	}
	candles.forEach((c, i) => {
		if (!c || ![c.high, c.low, c.close].every((v) => typeof v === 'number' && Number.isFinite(v))) {
			throw new TypeError(`Invalid candle at index ${i}`);
		}
	});
}

function computeWilderAtr(candles, period = DEFAULT_ATR_PERIOD) {
	assertCandles(candles);
	const atr = new Array(candles.length).fill(null);
	let sum = 0;
	let prevAtr = null;
	for (let i = 0; i < candles.length; i += 1) {
		const { high, low } = candles[i];
		const tr = i === 0
			? high - low
			: Math.max(high - low, Math.abs(high - candles[i - 1].close), Math.abs(low - candles[i - 1].close));
		if (i < period) {
			sum += tr;
			if (i === period - 1) {
				prevAtr = sum / period;
				atr[i] = prevAtr;
			}
			continue;
		}
		prevAtr = (prevAtr * (period - 1) + tr) / period;
		atr[i] = prevAtr;
	}
	return atr;
}

function evaluateUtBot(candles, options = {}) {
	const keyValue = Number.isFinite(options.keyValue) ? options.keyValue : DEFAULT_KEY_VALUE;
	const period = Number.isInteger(options.atrPeriod) && options.atrPeriod > 0 ? options.atrPeriod : DEFAULT_ATR_PERIOD;
	const atr = computeWilderAtr(candles, period);
	const bars = [];
	let prevStop = null;

	for (let i = 0; i < candles.length; i += 1) {
		const src = candles[i].close;
		const prevSrc = i > 0 ? candles[i - 1].close : null;
		let stop = null;
		if (atr[i] !== null) {
			const nLoss = keyValue * atr[i];
			const p = prevStop === null ? 0 : prevStop;
			const prevSrcValid = prevSrc !== null;
			if (src > p && prevSrcValid && prevSrc > p) {
				stop = Math.max(p, src - nLoss);
			} else if (src < p && prevSrcValid && prevSrc < p) {
				stop = Math.min(p, src + nLoss);
			} else {
				stop = src > p ? src - nLoss : src + nLoss;
			}
		}

		let signal = null;
		if (stop !== null && prevStop !== null && prevSrc !== null) {
			const above = src > stop && prevSrc <= prevStop;
			const below = stop > src && prevStop <= prevSrc;
			if (src > stop && above) signal = 'long';
			else if (src < stop && below) signal = 'short';
		}

		bars.push({
			openTime: candles[i].openTime,
			closeTime: candles[i].closeTime,
			close: src,
			atr: atr[i],
			stop,
			signal,
		});
		prevStop = stop;
	}

	return {
		keyValue,
		atrPeriod: period,
		bars,
		latest: bars.length > 0 ? bars[bars.length - 1] : null,
	};
}

module.exports = {
	DEFAULT_KEY_VALUE,
	DEFAULT_ATR_PERIOD,
	computeWilderAtr,
	evaluateUtBot,
};
