'use strict';

/**
 * Pure, deterministic technical-indicator calculations over OHLCV candles.
 *
 * Semantics:
 *   - Reuses `computeWilderAtr` from `src/services/utBot/utBotEvaluator.js` so
 *     ATR calculations stay identical across UT Bot and native analysis.
 *   - Returns `null` for any indicator lacking enough warm-up bars; never
 *     fabricates values on missing or short series.
 *   - Candle arrays are expected oldest-first.
 */

const { computeWilderAtr } = require('../utBot/utBotEvaluator');

const MIN_ANALYSIS_CANDLES = 15;

function roundNumber(value, decimals = 6) {
	if (!Number.isFinite(value)) return null;
	const effectiveDecimals = (decimals >= 6 && value !== 0 && Math.abs(value) < 1)
		? Math.min(12, Math.max(decimals, Math.ceil(-Math.log10(Math.abs(value))) + 5))
		: decimals;
	const factor = 10 ** effectiveDecimals;
	return Math.round(value * factor) / factor;
}

function computeSmaSeries(values, period) {
	if (!Array.isArray(values) || !Number.isInteger(period) || period <= 0 || values.length < period) {
		return [];
	}
	const series = new Array(values.length).fill(null);
	let sum = 0;
	for (let i = 0; i < values.length; i += 1) {
		const v = values[i];
		if (!Number.isFinite(v)) return series;
		sum += v;
		if (i >= period) {
			sum -= values[i - period];
		}
		if (i >= period - 1) {
			series[i] = sum / period;
		}
	}
	return series;
}

function computeSma(values, period) {
	const series = computeSmaSeries(values, period);
	return series.length > 0 ? roundNumber(series[series.length - 1]) : null;
}

function computeEmaSeries(values, period) {
	if (!Array.isArray(values) || !Number.isInteger(period) || period <= 0 || values.length < period) {
		return [];
	}
	const series = new Array(values.length).fill(null);
	let sum = 0;
	for (let i = 0; i < period; i += 1) {
		if (!Number.isFinite(values[i])) return [];
		sum += values[i];
	}
	let prev = sum / period;
	series[period - 1] = prev;
	const k = 2 / (period + 1);
	for (let i = period; i < values.length; i += 1) {
		if (!Number.isFinite(values[i])) break;
		prev = values[i] * k + prev * (1 - k);
		series[i] = prev;
	}
	return series;
}

function computeEma(values, period) {
	const series = computeEmaSeries(values, period);
	if (series.length === 0) return null;
	return roundNumber(series[series.length - 1]);
}

function computeRsi(closes, period = 14) {
	if (!Array.isArray(closes) || closes.length <= period) {
		return null;
	}
	let avgGain = 0;
	let avgLoss = 0;
	for (let i = 1; i <= period; i += 1) {
		const diff = closes[i] - closes[i - 1];
		if (diff >= 0) avgGain += diff;
		else avgLoss += Math.abs(diff);
	}
	avgGain /= period;
	avgLoss /= period;

	for (let i = period + 1; i < closes.length; i += 1) {
		const diff = closes[i] - closes[i - 1];
		const gain = diff > 0 ? diff : 0;
		const loss = diff < 0 ? Math.abs(diff) : 0;
		avgGain = (avgGain * (period - 1) + gain) / period;
		avgLoss = (avgLoss * (period - 1) + loss) / period;
	}

	if (avgGain === 0 && avgLoss === 0) return 50;
	if (avgLoss === 0) return 100;
	const rs = avgGain / avgLoss;
	return roundNumber(100 - (100 / (1 + rs)), 2);
}

function computeMacd(closes, fastPeriod = 12, slowPeriod = 26, signalPeriod = 9) {
	if (!Array.isArray(closes) || closes.length < slowPeriod + signalPeriod) {
		return null;
	}
	const fastSeries = computeEmaSeries(closes, fastPeriod);
	const slowSeries = computeEmaSeries(closes, slowPeriod);
	if (fastSeries.length === 0 || slowSeries.length === 0) return null;

	const macdValues = [];
	for (let i = 0; i < closes.length; i += 1) {
		if (fastSeries[i] !== null && slowSeries[i] !== null) {
			macdValues.push(fastSeries[i] - slowSeries[i]);
		}
	}
	if (macdValues.length < signalPeriod) return null;

	const signalSeries = computeEmaSeries(macdValues, signalPeriod);
	const macd = macdValues[macdValues.length - 1];
	const signal = signalSeries[signalSeries.length - 1];
	if (!Number.isFinite(macd) || !Number.isFinite(signal)) return null;

	return {
		macd: roundNumber(macd),
		signal: roundNumber(signal),
		histogram: roundNumber(macd - signal),
	};
}

function computeBollingerBands(closes, period = 20, stdDevMultiplier = 2) {
	if (!Array.isArray(closes) || closes.length < period) {
		return null;
	}
	const window = closes.slice(-period);
	const mean = window.reduce((acc, v) => acc + v, 0) / period;
	const variance = window.reduce((acc, v) => acc + ((v - mean) ** 2), 0) / period;
	const stdDev = Math.sqrt(variance);
	const upper = mean + stdDevMultiplier * stdDev;
	const lower = mean - stdDevMultiplier * stdDev;
	const bandwidth = mean > 0 ? (upper - lower) / mean : 0;

	return {
		upper: roundNumber(upper),
		middle: roundNumber(mean),
		lower: roundNumber(lower),
		bandwidth: roundNumber(bandwidth, 4),
	};
}

function computeAdx(candles, period = 14) {
	if (!Array.isArray(candles) || candles.length < period * 2) {
		return null;
	}
	const trList = [];
	const plusDmList = [];
	const minusDmList = [];

	for (let i = 1; i < candles.length; i += 1) {
		const curr = candles[i];
		const prev = candles[i - 1];
		const upMove = curr.high - prev.high;
		const downMove = prev.low - curr.low;
		const tr = Math.max(
			curr.high - curr.low,
			Math.abs(curr.high - prev.close),
			Math.abs(curr.low - prev.close),
		);
		trList.push(tr);
		plusDmList.push(upMove > downMove && upMove > 0 ? upMove : 0);
		minusDmList.push(downMove > upMove && downMove > 0 ? downMove : 0);
	}

	if (trList.length < period * 2 - 1) return null;

	let smTr = trList.slice(0, period).reduce((a, b) => a + b, 0);
	let smPlus = plusDmList.slice(0, period).reduce((a, b) => a + b, 0);
	let smMinus = minusDmList.slice(0, period).reduce((a, b) => a + b, 0);

	const dxValues = [];
	const pushDx = () => {
		const plusDi = smTr > 0 ? (100 * smPlus) / smTr : 0;
		const minusDi = smTr > 0 ? (100 * smMinus) / smTr : 0;
		const denom = plusDi + minusDi;
		const dx = denom > 0 ? (100 * Math.abs(plusDi - minusDi)) / denom : 0;
		dxValues.push({ dx, plusDi, minusDi });
	};
	pushDx();

	for (let i = period; i < trList.length; i += 1) {
		smTr = smTr - (smTr / period) + trList[i];
		smPlus = smPlus - (smPlus / period) + plusDmList[i];
		smMinus = smMinus - (smMinus / period) + minusDmList[i];
		pushDx();
	}

	if (dxValues.length < period) return null;

	let adx = dxValues.slice(0, period).reduce((a, b) => a + b.dx, 0) / period;
	for (let i = period; i < dxValues.length; i += 1) {
		adx = ((adx * (period - 1)) + dxValues[i].dx) / period;
	}
	const latest = dxValues[dxValues.length - 1];

	return {
		adx: roundNumber(adx, 2),
		plusDi: roundNumber(latest.plusDi, 2),
		minusDi: roundNumber(latest.minusDi, 2),
	};
}

function computeVolumeProfile(candles, period = 20) {
	if (!Array.isArray(candles) || candles.length === 0) {
		return null;
	}
	const volumes = candles.map((c) => (Number.isFinite(c.volume) ? c.volume : 0));
	const latest = candles[candles.length - 1];
	const prior = candles.length > 1 ? candles[candles.length - 2] : null;
	const volWindow = volumes.slice(-period);
	const volumeSma = volWindow.reduce((a, b) => a + b, 0) / volWindow.length;
	const volumeRatio = volumeSma > 0 ? roundNumber(latest.volume / volumeSma, 2) : null;

	let obv = 0;
	const obvSeries = [0];
	for (let i = 1; i < candles.length; i += 1) {
		if (candles[i].close > candles[i - 1].close) obv += volumes[i];
		else if (candles[i].close < candles[i - 1].close) obv -= volumes[i];
		obvSeries.push(obv);
	}
	const obvLookback = Math.min(5, obvSeries.length - 1);
	const obvDelta = obvLookback > 0 ? obvSeries[obvSeries.length - 1] - obvSeries[obvSeries.length - 1 - obvLookback] : 0;
	const obvTrend = obvDelta > 0 ? 'bullish' : obvDelta < 0 ? 'bearish' : 'neutral';

	let pvSum = 0;
	let vSum = 0;
	for (const c of candles.slice(-period)) {
		const typical = (c.high + c.low + c.close) / 3;
		const v = Number.isFinite(c.volume) ? c.volume : 0;
		pvSum += typical * v;
		vSum += v;
	}
	const vwap = vSum > 0 ? roundNumber(pvSum / vSum) : null;

	const priceUp = prior ? latest.close > prior.close : false;
	const priceDown = prior ? latest.close < prior.close : false;
	let confirmation = 'neutral';
	if (volumeRatio !== null && volumeRatio >= 1.2) {
		if ((priceUp && obvTrend === 'bullish') || (priceDown && obvTrend === 'bearish')) {
			confirmation = 'confirmed';
		} else if ((priceUp && obvTrend === 'bearish') || (priceDown && obvTrend === 'bullish')) {
			confirmation = 'divergent';
		}
	}

	return {
		current_volume: roundNumber(latest.volume, 4),
		volume_sma: roundNumber(volumeSma, 4),
		volume_ratio: volumeRatio,
		obv_trend: obvTrend,
		vwap,
		price_volume_confirmation: confirmation,
	};
}

function computeSupportResistance(candles, lookback = 20) {
	if (!Array.isArray(candles) || candles.length === 0) {
		return { support_levels: [], resistance_levels: [], pivot: null };
	}
	const window = candles.slice(-Math.max(5, lookback));
	const lows = window.map((c) => c.low).filter(Number.isFinite);
	const highs = window.map((c) => c.high).filter(Number.isFinite);
	const latest = window[window.length - 1];

	const minLow = Math.min(...lows);
	const maxHigh = Math.max(...highs);
	const pivot = roundNumber((latest.high + latest.low + latest.close) / 3);
	const s1 = roundNumber((2 * pivot) - latest.high);
	const r1 = roundNumber((2 * pivot) - latest.low);

	const supportLevels = Array.from(new Set([roundNumber(minLow), s1].filter((v) => Number.isFinite(v))))
		.sort((a, b) => a - b);
	const resistanceLevels = Array.from(new Set([r1, roundNumber(maxHigh)].filter((v) => Number.isFinite(v))))
		.sort((a, b) => a - b);

	return {
		support_levels: supportLevels,
		resistance_levels: resistanceLevels,
		pivot,
	};
}

function computeRecommendation(indicators, currentPrice) {
	if (!indicators || !Number.isFinite(currentPrice) || currentPrice <= 0) {
		return { recommendation: 'UNAVAILABLE', score: 0, confidence: 0, reasons: ['missing_indicators'] };
	}
	let score = 0;
	let signals = 0;
	const reasons = [];

	if (Number.isFinite(indicators.rsi)) {
		signals += 1;
		if (indicators.rsi < 35) {
			score += 1;
			reasons.push('rsi_oversold');
		} else if (indicators.rsi > 65) {
			score -= 1;
			reasons.push('rsi_overbought');
		} else if (indicators.rsi >= 52) {
			score += 0.5;
			reasons.push('rsi_bullish_momentum');
		} else if (indicators.rsi <= 48) {
			score -= 0.5;
			reasons.push('rsi_bearish_momentum');
		}
	}

	if (Number.isFinite(indicators.ema20) && Number.isFinite(indicators.ema50)) {
		signals += 1;
		if (indicators.ema20 > indicators.ema50 && currentPrice >= indicators.ema20) {
			score += 1;
			reasons.push('ema_bullish_alignment');
		} else if (indicators.ema20 < indicators.ema50 && currentPrice <= indicators.ema20) {
			score -= 1;
			reasons.push('ema_bearish_alignment');
		}
	}

	if (indicators.macd && Number.isFinite(indicators.macd.histogram)) {
		signals += 1;
		if (indicators.macd.histogram > 0) {
			score += 1;
			reasons.push('macd_positive_histogram');
		} else if (indicators.macd.histogram < 0) {
			score -= 1;
			reasons.push('macd_negative_histogram');
		}
	}

	let recommendation = 'NEUTRAL';
	if (score >= 2) recommendation = 'STRONG_BUY';
	else if (score >= 0.75) recommendation = 'BUY';
	else if (score <= -2) recommendation = 'STRONG_SELL';
	else if (score <= -0.75) recommendation = 'SELL';

	const confidence = signals > 0 ? roundNumber(Math.min(1, Math.abs(score) / signals), 2) : 0;
	return { recommendation, score: roundNumber(score, 2), confidence, reasons };
}

function analyzeCandles(candles, options = {}) {
	if (!Array.isArray(candles) || candles.length < MIN_ANALYSIS_CANDLES) {
		return {
			status: 'insufficient_history',
			candleCount: Array.isArray(candles) ? candles.length : 0,
			requiredCandles: MIN_ANALYSIS_CANDLES,
			recommendation: 'UNAVAILABLE',
			indicators: null,
		};
	}

	const closes = candles.map((c) => c.close);
	const latest = candles[candles.length - 1];
	const atrSeries = computeWilderAtr(candles, 14);
	const atr = atrSeries.length > 0 ? roundNumber(atrSeries[atrSeries.length - 1]) : null;
	const rsi = computeRsi(closes, 14);
	const ema20 = computeEma(closes, 20);
	const ema50 = computeEma(closes, 50);
	const ema200 = computeEma(closes, 200);
	const sma20 = computeSma(closes, 20);
	const macd = computeMacd(closes, 12, 26, 9);
	const bollinger = computeBollingerBands(closes, 20, 2);
	const adx = computeAdx(candles, 14);
	const volumeProfile = computeVolumeProfile(candles, 20);
	const levels = computeSupportResistance(candles, 20);

	const indicators = {
		rsi,
		ema20,
		ema50,
		ema200,
		sma20,
		atr,
		macd,
		bollinger,
		adx,
		volume_ratio: volumeProfile ? volumeProfile.volume_ratio : null,
	};

	const rec = computeRecommendation(indicators, latest.close);

	return {
		status: 'ok',
		timeframe: options.timeframe || null,
		candleCount: candles.length,
		latestCandleTime: latest.closeTime || latest.openTime || null,
		currentPrice: roundNumber(latest.close),
		indicators,
		volumeProfile,
		support_levels: levels.support_levels,
		resistance_levels: levels.resistance_levels,
		pivot: levels.pivot,
		recommendation: rec.recommendation,
		confidence: rec.confidence,
		score: rec.score,
		reasons: rec.reasons,
	};
}

module.exports = {
	MIN_ANALYSIS_CANDLES,
	computeSma,
	computeSmaSeries,
	computeEma,
	computeEmaSeries,
	computeRsi,
	computeMacd,
	computeBollingerBands,
	computeAdx,
	computeVolumeProfile,
	computeSupportResistance,
	computeRecommendation,
	analyzeCandles,
	roundNumber,
};
