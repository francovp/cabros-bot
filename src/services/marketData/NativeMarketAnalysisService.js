'use strict';

/* global fetch, AbortController */

/**
 * Native Market Analysis Service (issue #1590).
 *
 * Replaces TradingView MCP calls for supported crypto (Binance Spot) and
 * equity/FX (Twelve Data) markets using deterministic indicator, volume,
 * scanner, and strategy-research calculations over real OHLCV candles.
 *
 * Unsupported markets, exchanges, or strategies return an explicit
 * `{ supported: false, status: 'unsupported', reason, provider }` payload
 * rather than fabricating prices, risk levels, or backtest metrics.
 */

const {
	analyzeCandles,
	computeSmaSeries,
	computeEmaSeries,
	computeRsi,
	computeBollingerBands,
	computeVolumeProfile,
	roundNumber,
} = require('./nativeIndicators');
const {
	SUPPORTED_CRYPTO_EXCHANGES,
	SUPPORTED_EQUITY_EXCHANGES,
	SUPPORTED_NATIVE_STRATEGIES,
} = require('./capabilityMatrix');
const { evaluateUtBot } = require('../utBot/utBotEvaluator');
const { normalizeTradingViewTimeframe } = require('../tradingview/parseTradingViewSignal');
const { calculateFallbackRiskLevels } = require('../tradingview/fallbackTradePlan');
const equityMarketDataService = require('../storage/EquityMarketDataService');

const PROVIDER_NAME = 'native-market-analysis';
const DEFAULT_BINANCE_DATA_BASE_URL = 'https://api.binance.com';
const DEFAULT_HTTP_TIMEOUT_MS = 10000;
const DEFAULT_MTF_TIMEFRAMES = Object.freeze(['15m', '1h', '4h', '1D']);

const BINANCE_INTERVAL_MAP = Object.freeze({
	'1m': '1m',
	'5m': '5m',
	'15m': '15m',
	'30m': '30m',
	'1h': '1h',
	'4h': '4h',
	'1D': '1d',
	'1W': '1w',
	'1M': '1M',
});

const TIMEFRAME_MS = Object.freeze({
	'1m': 60_000,
	'5m': 5 * 60_000,
	'15m': 15 * 60_000,
	'30m': 30 * 60_000,
	'1h': 60 * 60_000,
	'4h': 4 * 60 * 60_000,
	'1D': 24 * 60 * 60_000,
	'1W': 7 * 24 * 60 * 60_000,
	'1M': 30 * 24 * 60 * 60_000,
});

function normalizeNativeTimeframe(raw, fallback = '1h') {
	if (raw === undefined || raw === null || raw === '') return fallback;
	const trimmed = String(raw).trim();
	if (trimmed === '1M') return '1M';
	if (trimmed === '1m' || trimmed === '1') return '1m';
	if (trimmed === '5m' || trimmed === '5') return '5m';
	if (trimmed === '15m' || trimmed === '15') return '15m';
	if (trimmed === '30m' || trimmed === '30') return '30m';
	if (trimmed.toLowerCase() === '1h' || trimmed === '60') return '1h';
	if (trimmed.toLowerCase() === '4h' || trimmed === '240') return '4h';
	const upper = trimmed.toUpperCase();
	if (upper === '1D' || upper === 'D') return '1D';
	if (upper === '1W' || upper === 'W') return '1W';
	return normalizeTradingViewTimeframe(trimmed, fallback);
}

function parsePeriodDays(period) {
	if (period === undefined || period === null || period === '') return null;
	const match = String(period).trim().toLowerCase().match(/^(\d+)(d|w|m|y)$/);
	if (!match) return false;
	const amount = Number(match[1]);
	const unit = match[2];
	if (!Number.isFinite(amount) || amount <= 0) return false;
	if (unit === 'd') return amount;
	if (unit === 'w') return amount * 7;
	if (unit === 'm') return amount * 30;
	if (unit === 'y') return amount * 365;
	return false;
}

const CRYPTO_EXCHANGE_SET = new Set(SUPPORTED_CRYPTO_EXCHANGES);
const EQUITY_EXCHANGE_SET = new Set(SUPPORTED_EQUITY_EXCHANGES);
const STRATEGY_SET = new Set(SUPPORTED_NATIVE_STRATEGIES);

function resolveBinanceBaseUrl() {
	const raw = process.env.BINANCE_DATA_BASE_URL;
	if (!raw || !String(raw).trim()) return DEFAULT_BINANCE_DATA_BASE_URL;
	try {
		const parsed = new URL(String(raw).trim());
		if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
			return parsed.origin + parsed.pathname.replace(/\/+$/, '');
		}
	} catch {
		// fall through to default
	}
	return DEFAULT_BINANCE_DATA_BASE_URL;
}

function normalizeSymbol(rawSymbol) {
	if (typeof rawSymbol !== 'string') return '';
	const trimmed = rawSymbol.trim().toUpperCase();
	if (!trimmed) return '';
	const parts = trimmed.split(':');
	return parts.length > 1 ? parts[parts.length - 1] : trimmed;
}

function normalizeExchange(rawExchange, symbol) {
	if (typeof rawExchange === 'string' && rawExchange.trim()) {
		return rawExchange.trim().toUpperCase();
	}
	if (typeof symbol === 'string' && /(USDT|USDC|BUSD|FDUSD|BTC|ETH|BNB)$/i.test(symbol.trim())) {
		return 'BINANCE';
	}
	return '';
}

function isSupportedExchange(exchange) {
	return CRYPTO_EXCHANGE_SET.has(exchange) || EQUITY_EXCHANGE_SET.has(exchange);
}

function unsupportedPayload({ symbol, exchange, capability, reason }) {
	return {
		supported: false,
		status: 'unsupported',
		provider: PROVIDER_NAME,
		capability: capability || 'analysis',
		symbol: symbol || null,
		exchange: exchange || null,
		reason: reason || `Unsupported exchange or market: ${exchange || 'unknown'}`,
	};
}

function buildAbortSignal(externalSignal, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
	const controller = new AbortController();
	const timerId = setTimeout(() => controller.abort(new Error(`Native market data timeout after ${timeoutMs}ms`)), timeoutMs);
	let onAbort = null;
	if (externalSignal) {
		if (externalSignal.aborted) {
			controller.abort(externalSignal.reason);
		} else {
			onAbort = () => controller.abort(externalSignal.reason);
			externalSignal.addEventListener('abort', onAbort, { once: true });
		}
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timerId);
			if (externalSignal && onAbort) {
				externalSignal.removeEventListener('abort', onAbort);
			}
		},
	};
}

function parseBinanceKlines(rows) {
	if (!Array.isArray(rows)) return [];
	return rows
		.map((row) => {
			if (!Array.isArray(row) || row.length < 7) return null;
			const openTime = Number(row[0]);
			const open = Number(row[1]);
			const high = Number(row[2]);
			const low = Number(row[3]);
			const close = Number(row[4]);
			const volume = Number(row[5]);
			const closeTime = Number(row[6]);
			if (![openTime, open, high, low, close, volume, closeTime].every(Number.isFinite)) {
				return null;
			}
			return { openTime, closeTime, open, high, low, close, volume };
		})
		.filter(Boolean);
}

function parseEquityCandles(rows, tfMs = 0) {
	if (!Array.isArray(rows)) return [];
	const closeOffset = tfMs > 0 ? tfMs - 1 : 0;
	return rows
		.map((row) => {
			if (Array.isArray(row) && row.length >= 5) {
				const openTime = Number(row[0]);
				const open = Number(row[1]);
				const high = Number(row[2]);
				const low = Number(row[3]);
				const close = Number(row[4]);
				const volume = row.length >= 6 && Number.isFinite(Number(row[5])) ? Number(row[5]) : 0;
				if (![openTime, open, high, low, close].every(Number.isFinite)) return null;
				return { openTime, closeTime: openTime + closeOffset, open, high, low, close, volume };
			}
			if (!row || typeof row !== 'object') return null;
			const open = Number(row.open);
			const high = Number(row.high);
			const low = Number(row.low);
			const close = Number(row.close);
			const volume = Number.isFinite(Number(row.volume)) ? Number(row.volume) : 0;
			const timeMs = row.datetime ? Date.parse(row.datetime) : Number(row.openTime || row.timestamp || 0);
			if (![open, high, low, close].every(Number.isFinite)) return null;
			const safeOpen = Number.isFinite(timeMs) ? timeMs : 0;
			return {
				openTime: safeOpen,
				closeTime: safeOpen + closeOffset,
				open,
				high,
				low,
				close,
				volume,
			};
		})
		.filter(Boolean)
		.sort((a, b) => a.openTime - b.openTime);
}

/**
 * Normalizes corporate-action split events to `{ effectiveTime: number, ratio: number }`,
 * sorted ascending by `effectiveTime`. Invalid entries are excluded.
 * Ratio semantics: `newShares = oldShares * ratio`, `adjustedPrice = oldPrice / ratio`
 * (e.g., 2-for-1 split -> ratio = 2; 1-for-4 reverse split -> ratio = 0.25).
 */
function normalizeSplitEvents(splitEvents) {
	if (!Array.isArray(splitEvents)) return [];
	return splitEvents
		.map((event) => {
			if (!event || typeof event !== 'object') return null;
			const rawTime = event.effectiveTime ?? event.effective_time ?? event.date ?? event.timestamp;
			const effectiveTime = typeof rawTime === 'number'
				? rawTime
				: (typeof rawTime === 'string' && rawTime.trim() !== '' ? Date.parse(rawTime) : NaN);
			const ratio = Number(event.ratio);
			if (!Number.isFinite(effectiveTime) || !Number.isFinite(ratio) || ratio <= 0 || ratio === 1) {
				return null;
			}
			return { effectiveTime, ratio };
		})
		.filter(Boolean)
		.sort((a, b) => a.effectiveTime - b.effectiveTime);
}

/**
 * Backward-adjusts bars strictly before each split event using ONLY splits
 * known at or before `candles[asOfIndex].openTime` (causal / point-in-time).
 * Future corporate actions (> asOfTime) never alter historical features.
 */
function adjustCandlesForSplitsPointInTime(candles, splitEvents, asOfIndex) {
	const prefix = candles.slice(0, asOfIndex + 1);
	if (prefix.length === 0 || splitEvents.length === 0) return prefix;
	const firstTime = prefix[0].openTime;
	const asOfTime = prefix[prefix.length - 1].openTime;
	if (!Number.isFinite(firstTime) || !Number.isFinite(asOfTime)) return prefix;
	const activeSplits = splitEvents.filter(
		(s) => s.effectiveTime > firstTime && s.effectiveTime <= asOfTime,
	);
	if (activeSplits.length === 0) return prefix;

	return prefix.map((candle) => {
		let factor = 1;
		for (let i = 0; i < activeSplits.length; i += 1) {
			if (candle.openTime < activeSplits[i].effectiveTime) {
				factor *= activeSplits[i].ratio;
			}
		}
		if (factor === 1) return candle;
		return {
			...candle,
			open: candle.open / factor,
			high: candle.high / factor,
			low: candle.low / factor,
			close: candle.close / factor,
			volume: candle.volume * factor,
		};
	});
}

function buildPriceBasis({
	isEquity,
	adjustment = 'none',
	adjustmentCoverage = 'unknown',
	adjustmentAnchor = null,
	dividendsModeled = false,
	splitsApplied = 0,
}) {
	if (!isEquity) {
		return {
			market_type: 'crypto',
			adjustment: 'none',
			adjustment_coverage: 'not_applicable',
			adjustment_anchor: null,
			dividends_modeled: false,
			return_type: 'price_return',
			splits_applied: 0,
		};
	}
	return {
		market_type: 'equity',
		adjustment,
		adjustment_coverage: adjustmentCoverage,
		adjustment_anchor: adjustmentAnchor,
		dividends_modeled: Boolean(dividendsModeled),
		return_type: dividendsModeled ? 'total_return' : 'price_return',
		splits_applied: splitsApplied,
	};
}

function computeSignalsForCandles(candles, normalizedStrategy) {
	const closes = candles.map((c) => c.close);
	const signals = new Array(candles.length).fill(null);

	if (normalizedStrategy === 'ut_bot') {
		const ut = evaluateUtBot(candles);
		ut.bars.forEach((bar, i) => {
			if (bar.signal === 'long') signals[i] = 'BUY';
			else if (bar.signal === 'short') signals[i] = 'SELL';
		});
	} else if (normalizedStrategy === 'ema_cross') {
		const fast = computeEmaSeries(closes, 9);
		const slow = computeEmaSeries(closes, 21);
		for (let i = 1; i < closes.length; i += 1) {
			if (fast[i] !== null && slow[i] !== null && fast[i - 1] !== null && slow[i - 1] !== null) {
				if (fast[i] > slow[i] && fast[i - 1] <= slow[i - 1]) signals[i] = 'BUY';
				else if (fast[i] < slow[i] && fast[i - 1] >= slow[i - 1]) signals[i] = 'SELL';
			}
		}
	} else if (normalizedStrategy === 'rsi_reversion') {
		for (let i = 15; i < closes.length; i += 1) {
			const rsi = computeRsi(closes.slice(0, i + 1), 14);
			if (rsi !== null && rsi < 30) signals[i] = 'BUY';
			else if (rsi !== null && rsi > 70) signals[i] = 'SELL';
		}
	} else if (normalizedStrategy === 'bollinger_breakout') {
		const sma = computeSmaSeries(closes, 20);
		for (let i = 20; i < closes.length; i += 1) {
			const bb = computeBollingerBands(closes.slice(0, i + 1), 20, 2);
			if (bb && closes[i] > bb.upper) signals[i] = 'BUY';
			else if (sma[i] !== null && closes[i] < sma[i]) signals[i] = 'SELL';
		}
	}
	return signals;
}

/**
 * Evaluates only the strategy signal at `index` using `candles[0..index]`.
 * Avoids recomputing the entire signal history for every prefix during
 * causal point-in-time split adjustment.
 */
function computeSignalAtIndex(candles, normalizedStrategy, index) {
	if (index < 0 || index >= candles.length) return null;
	if (normalizedStrategy === 'ut_bot') {
		const ut = evaluateUtBot(candles);
		const bar = ut.bars[index];
		if (!bar) return null;
		if (bar.signal === 'long') return 'BUY';
		if (bar.signal === 'short') return 'SELL';
		return null;
	}
	if (normalizedStrategy === 'ema_cross') {
		if (index < 1) return null;
		const closes = candles.map((c) => c.close);
		const fast = computeEmaSeries(closes, 9);
		const slow = computeEmaSeries(closes, 21);
		if (fast[index] !== null && slow[index] !== null && fast[index - 1] !== null && slow[index - 1] !== null) {
			if (fast[index] > slow[index] && fast[index - 1] <= slow[index - 1]) return 'BUY';
			if (fast[index] < slow[index] && fast[index - 1] >= slow[index - 1]) return 'SELL';
		}
		return null;
	}
	if (normalizedStrategy === 'rsi_reversion') {
		if (index < 15) return null;
		const closes = candles.slice(0, index + 1).map((c) => c.close);
		const rsi = computeRsi(closes, 14);
		if (rsi !== null && rsi < 30) return 'BUY';
		if (rsi !== null && rsi > 70) return 'SELL';
		return null;
	}
	if (normalizedStrategy === 'bollinger_breakout') {
		if (index < 20) return null;
		const closes = candles.slice(0, index + 1).map((c) => c.close);
		const bb = computeBollingerBands(closes, 20, 2);
		if (bb && closes[index] > bb.upper) return 'BUY';
		const sma = computeSmaSeries(closes, 20);
		if (sma[index] !== null && closes[index] < sma[index]) return 'SELL';
		return null;
	}
	return null;
}

class NativeMarketAnalysisService {
	constructor(options = {}) {
		this._fetch = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
		this._equityService = options.equityMarketDataService || equityMarketDataService;
		this._now = options.now || (() => Date.now());
		this._metrics = {
			requests: 0,
			successes: 0,
			unsupported: 0,
			failures: 0,
			lastSuccessAt: null,
			lastError: null,
		};
	}

	getStatus() {
		return {
			provider: PROVIDER_NAME,
			enabled: true,
			supportedCryptoExchanges: SUPPORTED_CRYPTO_EXCHANGES,
			supportedEquityExchanges: SUPPORTED_EQUITY_EXCHANGES,
			supportedStrategies: SUPPORTED_NATIVE_STRATEGIES,
			metrics: { ...this._metrics },
		};
	}

	async _fetchBinanceJson(path, signal) {
		if (!this._fetch) {
			throw new Error('Global fetch is unavailable for Binance market data');
		}
		const url = `${resolveBinanceBaseUrl()}${path}`;
		const { signal: combinedSignal, cleanup } = buildAbortSignal(signal);
		try {
			const res = await this._fetch(url, {
				method: 'GET',
				headers: { Accept: 'application/json' },
				signal: combinedSignal,
			});
			if (!res.ok) {
				const err = new Error(`Binance HTTP ${res.status}`);
				err.status = res.status;
				throw err;
			}
			return await res.json();
		} finally {
			cleanup();
		}
	}

	async fetchCandles({ symbol, exchange, timeframe = '1h', limit = 200, adjust, signal }) {
		const normSymbol = normalizeSymbol(symbol);
		const normExchange = normalizeExchange(exchange, normSymbol);
		const normTf = normalizeNativeTimeframe(timeframe, '1h');

		if (!normSymbol) {
			return { supported: false, reason: 'missing_symbol', symbol: normSymbol, exchange: normExchange };
		}
		if (!isSupportedExchange(normExchange)) {
			return {
				supported: false,
				reason: `unsupported_exchange:${normExchange || 'unknown'}`,
				symbol: normSymbol,
				exchange: normExchange,
			};
		}

		if (CRYPTO_EXCHANGE_SET.has(normExchange)) {
			const interval = BINANCE_INTERVAL_MAP[normTf] || '1h';
			const safeLimit = Math.max(20, Math.min(Number(limit) || 200, 10000));
			if (safeLimit <= 1000) {
				const rows = await this._fetchBinanceJson(
					`/api/v3/klines?symbol=${encodeURIComponent(normSymbol)}&interval=${encodeURIComponent(interval)}&limit=${safeLimit}`,
					signal,
				);
				return {
					supported: true,
					dataSource: 'binance-spot',
					symbol: normSymbol,
					exchange: normExchange,
					timeframe: normTf,
					candles: parseBinanceKlines(rows),
				};
			}
			// Paginate backwards via endTime so long backtest periods (e.g., 1y of 1h = 8,760 bars) are not silently truncated at 1,000.
			const allRows = [];
			let endTimeMs = null;
			let remaining = safeLimit;
			const maxPages = 12;
			for (let page = 0; page < maxPages && remaining > 0; page += 1) {
				const pageLimit = Math.min(remaining, 1000);
				const qs = new URLSearchParams({
					symbol: normSymbol,
					interval,
					limit: String(pageLimit),
				});
				if (endTimeMs !== null) qs.set('endTime', String(endTimeMs));
				const rows = await this._fetchBinanceJson(`/api/v3/klines?${qs.toString()}`, signal);
				if (!Array.isArray(rows) || rows.length === 0) break;
				allRows.push(...rows);
				remaining -= rows.length;
				const oldestOpenTime = Number(rows[0] && rows[0][0]);
				if (!Number.isFinite(oldestOpenTime) || rows.length < pageLimit) break;
				endTimeMs = oldestOpenTime - 1;
			}
			return {
				supported: true,
				dataSource: 'binance-spot',
				symbol: normSymbol,
				exchange: normExchange,
				timeframe: normTf,
				candles: parseBinanceKlines(allRows)
					.sort((a, b) => a.openTime - b.openTime)
					.slice(-safeLimit),
			};
		}

		// Equity / FX via Twelve Data
		const status = this._equityService && typeof this._equityService.getStatus === 'function'
			? this._equityService.getStatus()
			: { configured: false, enabled: false };
		if (!status.configured || !status.enabled || typeof this._equityService.getHistoricalBars !== 'function') {
			return {
				supported: false,
				reason: 'twelve_data_not_configured',
				symbol: normSymbol,
				exchange: normExchange,
			};
		}
		const safeLimit = Math.max(20, Math.min(Number(limit) || 200, 5000));
		const tfMs = TIMEFRAME_MS[normTf] || TIMEFRAME_MS['1h'];
		const endTime = this._now();
		// Pad lookback window for market-closed hours/weekends on equities.
		const lookbackMs = Math.max(safeLimit * tfMs * 3, 7 * 24 * 60 * 60 * 1000);
		const serviceSupportsSplits = Array.isArray(this._equityService.ALLOWED_ADJUST_MODES)
			&& this._equityService.ALLOWED_ADJUST_MODES.includes('splits');
		const requestedAdjust = adjust === 'splits' && serviceSupportsSplits ? 'splits' : undefined;
		const barRequest = {
			symbol: normSymbol,
			exchange: normExchange,
			interval: normTf,
			startTime: endTime - lookbackMs,
			endTime,
			signal,
		};
		if (requestedAdjust) {
			barRequest.adjust = requestedAdjust;
		}
		const rawResponse = await this._equityService.getHistoricalBars(barRequest);
		const isMetadataEnvelope = rawResponse && !Array.isArray(rawResponse) && Array.isArray(rawResponse.bars);
		const rawCandles = isMetadataEnvelope ? rawResponse.bars : rawResponse;
		const parsed = parseEquityCandles(rawCandles, tfMs).slice(-safeLimit);
		const effectiveAdjust = isMetadataEnvelope
			? (rawResponse.adjust || 'none')
			: (requestedAdjust || 'none');
		return {
			supported: true,
			dataSource: 'twelve-data',
			symbol: normSymbol,
			exchange: normExchange,
			timeframe: normTf,
			candles: parsed,
			adjust: effectiveAdjust,
			adjustmentAnchor: isMetadataEnvelope ? (rawResponse.adjustmentAnchor || null) : null,
			splitEvents: isMetadataEnvelope ? normalizeSplitEvents(rawResponse.splitEvents) : [],
			splitCoverage: isMetadataEnvelope ? (rawResponse.splitCoverage || null) : null,
		};
	}

	async analyzeSymbol({ symbol, exchange, timeframe = '1h', signal } = {}) {
		this._metrics.requests += 1;
		const normSymbol = normalizeSymbol(symbol);
		const normExchange = normalizeExchange(exchange, normSymbol);
		const normTf = normalizeNativeTimeframe(timeframe, '1h');

		try {
			const feed = await this.fetchCandles({
				symbol: normSymbol,
				exchange: normExchange,
				timeframe: normTf,
				limit: 220,
				signal,
			});

			if (!feed.supported) {
				this._metrics.unsupported += 1;
				return unsupportedPayload({
					symbol: normSymbol,
					exchange: normExchange,
					capability: 'coin_analysis',
					reason: feed.reason,
				});
			}

			const analysis = analyzeCandles(feed.candles, { timeframe: normTf });
			if (analysis.status !== 'ok') {
				this._metrics.failures += 1;
				return {
					supported: true,
					status: analysis.status,
					provider: PROVIDER_NAME,
					dataSource: feed.dataSource,
					symbol: normSymbol,
					exchange: normExchange,
					timeframe: normTf,
					recommendation: 'UNAVAILABLE',
					reason: analysis.status,
				};
			}

			const latestCandle = feed.candles[feed.candles.length - 1];
			const prevCandle = feed.candles.length > 1 ? feed.candles[feed.candles.length - 2] : null;
			const changePct = prevCandle && prevCandle.close > 0
				? roundNumber(((latestCandle.close - prevCandle.close) / prevCandle.close) * 100, 2)
				: null;

			const riskSide = (analysis.recommendation === 'SELL' || analysis.recommendation === 'STRONG_SELL')
				? 'SELL'
				: 'BUY';
			const riskPlan = calculateFallbackRiskLevels(analysis.currentPrice, normTf, riskSide);
			const atr = analysis.indicators && analysis.indicators.atr;

			this._metrics.successes += 1;
			this._metrics.lastSuccessAt = new Date(this._now()).toISOString();

			const ind = analysis.indicators || {};
			const technicalIndicators = {
				rsi: ind.rsi ?? null,
				ema20: ind.ema20 ?? null,
				ema50: ind.ema50 ?? null,
				ema200: ind.ema200 ?? null,
				sma20: ind.sma20 ?? null,
				atr: ind.atr ?? null,
				adx: ind.adx ? ind.adx.adx : null,
				macd: ind.macd ? ind.macd.macd : null,
				macd_signal: ind.macd ? ind.macd.signal : null,
				macd_histogram: ind.macd ? ind.macd.histogram : null,
				bb_upper: ind.bollinger ? ind.bollinger.upper : null,
				bb_middle: ind.bollinger ? ind.bollinger.middle : null,
				bb_lower: ind.bollinger ? ind.bollinger.lower : null,
				BB_upper: ind.bollinger ? ind.bollinger.upper : null,
				BB_middle: ind.bollinger ? ind.bollinger.middle : null,
				BB_lower: ind.bollinger ? ind.bollinger.lower : null,
				volume_ratio: ind.volume_ratio ?? null,
			};

			const overallSentiment = riskSide === 'SELL'
				? 'BEARISH'
				: (analysis.recommendation === 'BUY' || analysis.recommendation === 'STRONG_BUY')
					? 'BULLISH'
					: 'NEUTRAL';

			return {
				supported: true,
				status: 'ok',
				provider: PROVIDER_NAME,
				dataSource: feed.dataSource,
				freshness: {
					fetchedAt: this._metrics.lastSuccessAt,
					latestCandleTime: analysis.latestCandleTime,
				},
				symbol: normSymbol,
				exchange: normExchange,
				timeframe: normTf,
				sentiment: overallSentiment,
				market_sentiment: {
					overall_sentiment: overallSentiment,
				},
				current_price: analysis.currentPrice,
				price_data: {
					current_price: analysis.currentPrice,
					open: roundNumber(latestCandle.open),
					high: roundNumber(latestCandle.high),
					low: roundNumber(latestCandle.low),
					close: roundNumber(latestCandle.close),
					volume: roundNumber(latestCandle.volume, 4),
					change_percent: changePct,
				},
				indicators: analysis.indicators,
				technical_indicators: technicalIndicators,
				bollinger_bands: ind.bollinger || null,
				volume_profile: analysis.volumeProfile,
				volume_analysis: analysis.volumeProfile ? {
					...analysis.volumeProfile,
					confirmed: analysis.volumeProfile.price_volume_confirmation === 'confirmed',
				} : null,
				support_levels: analysis.support_levels,
				resistance_levels: analysis.resistance_levels,
				support_resistance: {
					supports: analysis.support_levels,
					resistances: analysis.resistance_levels,
				},
				expected_opening_range: Number.isFinite(atr) && atr > 0
					? { status: 'available', atr, provider: PROVIDER_NAME }
					: { status: 'unavailable', reason: 'ATR unavailable' },
				recommendation: analysis.recommendation,
				confidence: analysis.confidence,
				reasons: analysis.reasons,
				invalidation_level: riskPlan ? riskPlan.invalidation_level : null,
				target_level: riskPlan ? riskPlan.target_level : null,
				risk_reward_ratio: riskPlan ? riskPlan.risk_reward_ratio : null,
				levelsSource: riskPlan ? riskPlan.levelsSource : null,
			};
		} catch (error) {
			this._metrics.failures += 1;
			this._metrics.lastError = error.message;
			throw error;
		}
	}

	async analyzeMultiTimeframe({ symbol, exchange, timeframes = DEFAULT_MTF_TIMEFRAMES, signal } = {}) {
		const normSymbol = normalizeSymbol(symbol);
		const normExchange = normalizeExchange(exchange, normSymbol);
		if (!isSupportedExchange(normExchange)) {
			this._metrics.unsupported += 1;
			return unsupportedPayload({
				symbol: normSymbol,
				exchange: normExchange,
				capability: 'multi_timeframe_analysis',
				reason: `unsupported_exchange:${normExchange || 'unknown'}`,
			});
		}

		const tfList = Array.isArray(timeframes) && timeframes.length > 0 ? timeframes : DEFAULT_MTF_TIMEFRAMES;
		const settled = await Promise.allSettled(
			tfList.map((tf) => this.analyzeSymbol({ symbol: normSymbol, exchange: normExchange, timeframe: tf, signal })),
		);

		const timeframeResults = {};
		let bullishCount = 0;
		let bearishCount = 0;
		let validCount = 0;

		tfList.forEach((tf, index) => {
			const outcome = settled[index];
			if (outcome.status === 'fulfilled' && outcome.value && outcome.value.status === 'ok') {
				const val = outcome.value;
				validCount += 1;
				let bias = 'neutral';
				if (val.recommendation === 'BUY' || val.recommendation === 'STRONG_BUY') {
					bias = 'bullish';
					bullishCount += 1;
				} else if (val.recommendation === 'SELL' || val.recommendation === 'STRONG_SELL') {
					bias = 'bearish';
					bearishCount += 1;
				}
				timeframeResults[tf] = {
					bias,
					recommendation: val.recommendation,
					current_price: val.current_price,
					rsi: val.indicators ? val.indicators.rsi : null,
					ema20: val.indicators ? val.indicators.ema20 : null,
					ema50: val.indicators ? val.indicators.ema50 : null,
				};
			} else {
				timeframeResults[tf] = {
					bias: 'unavailable',
					recommendation: 'UNAVAILABLE',
					error: outcome.status === 'rejected' ? outcome.reason.message : (outcome.value && outcome.value.reason) || 'unavailable',
				};
			}
		});

		const totalCount = tfList.length;
		const missingCount = Math.max(0, totalCount - validCount);
		const coverageRatio = totalCount > 0 ? roundNumber(validCount / totalCount, 4) : 0;
		const hasMultipleFrames = validCount >= 2;
		const isPartialCoverage = validCount > 0 && validCount < totalCount;
		const dominantCount = Math.max(bullishCount, bearishCount);
		let alignmentStatus = 'unavailable';
		let alignmentConfidence = 'N/A';
		let alignmentReason = validCount === 0 ? 'no_available_timeframes' : null;
		let overallAction = 'N/A';
		if (validCount > 0) {
			if (bullishCount > bearishCount && bullishCount >= Math.ceil(validCount / 2)) {
				alignmentStatus = 'bullish';
				overallAction = 'BUY';
			} else if (bearishCount > bullishCount && bearishCount >= Math.ceil(validCount / 2)) {
				alignmentStatus = 'bearish';
				overallAction = 'SELL';
			} else if (bullishCount > 0 && bearishCount > 0) {
				alignmentStatus = 'mixed';
				overallAction = 'HOLD';
			} else {
				alignmentStatus = 'neutral';
				overallAction = 'HOLD';
			}

			if (totalCount < 2) {
				alignmentConfidence = 'low';
				alignmentReason = 'single_timeframe_request';
			} else if (!hasMultipleFrames) {
				alignmentConfidence = 'low';
				alignmentReason = 'insufficient_timeframe_coverage';
			} else if (dominantCount === totalCount && (alignmentStatus === 'bullish' || alignmentStatus === 'bearish')) {
				alignmentConfidence = 'high';
				alignmentReason = 'full_timeframe_agreement';
			} else if (isPartialCoverage) {
				const majorityOfTotal = dominantCount >= Math.ceil(totalCount / 2) && dominantCount > 0;
				alignmentConfidence = coverageRatio >= 0.75 && majorityOfTotal ? 'medium' : 'low';
				alignmentReason = 'partial_timeframe_coverage';
			} else if (dominantCount > Math.floor(validCount / 2) && (alignmentStatus === 'bullish' || alignmentStatus === 'bearish')) {
				alignmentConfidence = 'medium';
				alignmentReason = 'majority_timeframe_agreement';
			} else {
				alignmentConfidence = 'low';
				alignmentReason = alignmentStatus === 'mixed' ? 'mixed_timeframe_signals' : 'insufficient_directional_consensus';
			}
		}

		const confirmedMultiTimeframe = hasMultipleFrames
			&& totalCount >= 2
			&& (alignmentStatus === 'bullish' || alignmentStatus === 'bearish')
			&& dominantCount > totalCount / 2;

		return {
			supported: true,
			status: validCount > 0 ? 'ok' : 'unavailable',
			provider: PROVIDER_NAME,
			symbol: normSymbol,
			exchange: normExchange,
			timeframes: timeframeResults,
			alignment: {
				status: alignmentStatus,
				confidence: alignmentConfidence,
				reason: alignmentReason,
				partial: isPartialCoverage,
				coverage: coverageRatio,
				confirmedMultiTimeframe,
			},
			htf_alignment: alignmentStatus,
			recommendation: {
				action: overallAction,
			},
			summary: {
				evaluated: validCount,
				total: totalCount,
				missing: missingCount,
				coverage: coverageRatio,
				bullish: bullishCount,
				bearish: bearishCount,
			},
		};
	}

	async analyzeVolumeConfirmation({ symbol, exchange, timeframe = '1h', signal } = {}) {
		const analysis = await this.analyzeSymbol({ symbol, exchange, timeframe, signal });
		if (analysis.supported === false) {
			return { ...analysis, capability: 'volume_confirmation_analysis' };
		}
		if (analysis.status !== 'ok') {
			return analysis;
		}
		const vp = analysis.volume_profile || {};
		if (!Number.isFinite(vp.volume_sma) || vp.volume_sma <= 0) {
			return {
				supported: true,
				status: 'unavailable',
				provider: PROVIDER_NAME,
				dataSource: analysis.dataSource,
				symbol: analysis.symbol,
				exchange: analysis.exchange,
				timeframe: analysis.timeframe,
				reason: 'volume_data_unavailable',
			};
		}
		const confirmed = vp.price_volume_confirmation === 'confirmed';
		const volumeAnalysis = {
			volume_ratio: vp.volume_ratio ?? null,
			volume_sma: vp.volume_sma ?? null,
			current_volume: vp.current_volume ?? null,
			obv_trend: vp.obv_trend ?? 'neutral',
			vwap: vp.vwap ?? null,
			price_volume_confirmation: vp.price_volume_confirmation ?? 'neutral',
			confirmed,
		};
		return {
			supported: true,
			status: 'ok',
			provider: PROVIDER_NAME,
			dataSource: analysis.dataSource,
			symbol: analysis.symbol,
			exchange: analysis.exchange,
			timeframe: analysis.timeframe,
			price_data: analysis.price_data,
			indicators: analysis.indicators,
			volume_analysis: volumeAnalysis,
			volume_ratio: volumeAnalysis.volume_ratio,
			volume_sma: volumeAnalysis.volume_sma,
			obv_trend: volumeAnalysis.obv_trend,
			vwap: volumeAnalysis.vwap,
			price_volume_confirmation: volumeAnalysis.price_volume_confirmation,
			recommendation: analysis.recommendation,
			confirmed,
		};
	}

	async analyzeCombined({ symbol, exchange, timeframe = '1h', includeMultiTimeframe = false, signal } = {}) {
		const primary = await this.analyzeSymbol({ symbol, exchange, timeframe, signal });
		if (primary.supported === false || primary.status !== 'ok') {
			return primary;
		}
		let multiTimeframe = null;
		if (includeMultiTimeframe) {
			multiTimeframe = await this.analyzeMultiTimeframe({ symbol, exchange, signal });
		}
		return {
			...primary,
			volume_confirmation: {
				volume_ratio: primary.volume_profile ? primary.volume_profile.volume_ratio : null,
				obv_trend: primary.volume_profile ? primary.volume_profile.obv_trend : 'neutral',
				price_volume_confirmation: primary.volume_profile ? primary.volume_profile.price_volume_confirmation : 'neutral',
			},
			...(multiTimeframe ? { multi_timeframe: multiTimeframe } : {}),
		};
	}

	async runScanner(scanType, args = {}, options = {}) {
		const exchange = normalizeExchange(args.exchange || 'BINANCE', '');
		if (!CRYPTO_EXCHANGE_SET.has(exchange)) {
			this._metrics.unsupported += 1;
			return unsupportedPayload({
				symbol: null,
				exchange,
				capability: scanType,
				reason: `Native scanner supports BINANCE Spot only (requested: ${exchange || 'unknown'})`,
			});
		}

		const SUPPORTED_SCAN_TYPES = new Set([
			'top_gainers',
			'top_losers',
			'bollinger_scan',
			'volume_breakout_scanner',
			'smart_volume_scanner',
		]);
		if (!SUPPORTED_SCAN_TYPES.has(scanType)) {
			this._metrics.unsupported += 1;
			return unsupportedPayload({
				symbol: null,
				exchange,
				capability: scanType,
				reason: `Unsupported native scanner type: ${scanType}`,
			});
		}

		const limit = Math.max(1, Math.min(Number(args.limit) || 10, 25));
		const minQuoteVolume = Number(args.min_volume) > 0 ? Number(args.min_volume) : 5_000_000;
		const timeframe = normalizeNativeTimeframe(args.timeframe || '1h', '1h');
		const tickers = await this._fetchBinanceJson('/api/v3/ticker/24hr', options.signal);
		if (!Array.isArray(tickers)) {
			throw new Error('Unexpected Binance 24hr ticker payload');
		}

		const liquidUsdt = tickers
			.filter((t) => (
				t
				&& typeof t.symbol === 'string'
				&& t.symbol.endsWith('USDT')
				&& !/(UPUSDT|DOWNUSDT|BULLUSDT|BEARUSDT)$/.test(t.symbol)
				&& Number(t.quoteVolume) >= minQuoteVolume
				&& Number(t.lastPrice) > 0
			))
			.map((t) => {
				const changePct = roundNumber(Number(t.priceChangePercent), 2);
				const price = Number(t.lastPrice);
				return {
					symbol: t.symbol,
					exchange: 'BINANCE',
					price,
					changePercent: changePct,
					change_percent: changePct,
					volume: roundNumber(Number(t.quoteVolume), 2),
					indicators: {
						close: price,
					},
				};
			});

		if (scanType === 'top_gainers') {
			const items = liquidUsdt
				.sort((a, b) => (b.change_percent || 0) - (a.change_percent || 0))
				.slice(0, limit);
			return {
				supported: true,
				status: 'ok',
				provider: PROVIDER_NAME,
				dataSource: 'binance-spot',
				scanType,
				exchange: 'BINANCE',
				timeframe,
				result: items,
				results: items,
			};
		}

		if (scanType === 'top_losers') {
			const items = liquidUsdt
				.filter((t) => (t.change_percent || 0) < 0)
				.sort((a, b) => (a.change_percent || 0) - (b.change_percent || 0))
				.slice(0, limit);
			return {
				supported: true,
				status: 'ok',
				provider: PROVIDER_NAME,
				dataSource: 'binance-spot',
				scanType,
				exchange: 'BINANCE',
				timeframe,
				result: items,
				results: items,
			};
		}

		// Technical scanners: evaluate top liquid symbols by 24h quote volume (bounded to 15 symbols)
		const candidates = liquidUsdt
			.sort((a, b) => (b.volume || 0) - (a.volume || 0))
			.slice(0, Math.min(15, Math.max(limit, 8)));

		const evaluations = await Promise.allSettled(
			candidates.map((c) => this.fetchCandles({
				symbol: c.symbol,
				exchange: 'BINANCE',
				timeframe,
				limit: 60,
				signal: options.signal,
			})),
		);

		const bbwThreshold = Number.isFinite(Number(args.bbw_threshold)) && Number(args.bbw_threshold) > 0
			? Number(args.bbw_threshold)
			: 0.05;

		const matched = [];
		let evaluatedCount = 0;
		let firstError = null;
		evaluations.forEach((outcome, idx) => {
			if (outcome.status === 'rejected') {
				if (!firstError) firstError = outcome.reason;
				return;
			}
			if (!outcome.value || !Array.isArray(outcome.value.candles)) {
				return;
			}
			evaluatedCount += 1;
			const candles = outcome.value.candles;
			const base = candidates[idx];
			const vp = computeVolumeProfile(candles, 20);
			const closes = candles.map((c) => c.close);
			const bb = computeBollingerBands(closes, 20, 2);
			const rsi = computeRsi(closes, 14);
			const indicators = {
				...base.indicators,
				...(rsi !== null ? { RSI: rsi, rsi } : {}),
			};

			if (scanType === 'bollinger_scan' && bb) {
				const squeeze = bb.bandwidth <= bbwThreshold;
				const upperBreakout = base.price > bb.upper;
				const lowerBreakout = base.price < bb.lower;
				if (squeeze || upperBreakout || lowerBreakout) {
					matched.push({
						...base,
						indicators,
						bandwidth: bb.bandwidth,
						bbw: bb.bandwidth,
						signal: upperBreakout ? 'upper_breakout' : lowerBreakout ? 'lower_breakout' : 'squeeze',
						breakout_type: upperBreakout ? 'bullish' : lowerBreakout ? 'bearish' : 'neutral',
						trading_recommendation: upperBreakout ? 'BUY' : lowerBreakout ? 'SELL' : 'HOLD',
						rsi,
					});
				}
			} else if ((scanType === 'volume_breakout_scanner' || scanType === 'smart_volume_scanner') && vp) {
				if ((vp.volume_ratio || 0) >= 1.2) {
					const volumeDir = vp.obv_trend === 'bearish' ? 'bearish' : vp.obv_trend === 'bullish' ? 'bullish' : 'neutral';
					const volumeRec = vp.obv_trend === 'bearish' ? 'SELL' : vp.obv_trend === 'bullish' ? 'BUY' : 'HOLD';
					matched.push({
						...base,
						indicators,
						volume_ratio: vp.volume_ratio,
						obv_trend: vp.obv_trend,
						price_volume_confirmation: vp.price_volume_confirmation,
						breakout_type: volumeDir,
						trading_recommendation: volumeRec,
						rsi,
					});
				}
			}
		});

		if (options.signal && options.signal.aborted) {
			const abortErr = new Error('Scanner aborted');
			abortErr.name = 'AbortError';
			throw abortErr;
		}
		if (candidates.length > 0 && evaluatedCount === 0) {
			throw firstError instanceof Error ? firstError : new Error('All technical scanner candidate evaluations failed');
		}

		const items = matched.slice(0, limit);
		return {
			supported: true,
			status: 'ok',
			provider: PROVIDER_NAME,
			dataSource: 'binance-spot',
			scanType,
			exchange: 'BINANCE',
			timeframe,
			result: items,
			results: items,
		};
	}

	_simulateStrategy(candles, strategyName, simOptions = {}) {
		const normalized = String(strategyName || '').trim().toLowerCase();
		if (!STRATEGY_SET.has(normalized)) {
			return null;
		}
		const commissionPct = Number.isFinite(Number(simOptions.commission_pct)) && Number(simOptions.commission_pct) >= 0
			? Number(simOptions.commission_pct)
			: 0;
		const slippagePct = Number.isFinite(Number(simOptions.slippage_pct)) && Number(simOptions.slippage_pct) >= 0
			? Number(simOptions.slippage_pct)
			: 0;
		const feeRate = commissionPct / 100;
		const slipRate = slippagePct / 100;
		const splitEvents = normalizeSplitEvents(simOptions.splitEvents);
		const firstTime = candles.length > 0 ? candles[0].openTime : NaN;
		const lastTime = candles.length > 0 ? candles[candles.length - 1].openTime : NaN;
		const activeInWindow = (Number.isFinite(firstTime) && Number.isFinite(lastTime) && splitEvents.length > 0)
			? splitEvents.filter((s) => s.effectiveTime > firstTime && s.effectiveTime <= lastTime)
			: [];

		const signals = computeSignalsForCandles(candles, normalized);
		if (activeInWindow.length > 0) {
			// Causal point-in-time signal evaluation: only bars at or after the first
			// in-window split need backward-adjusted history, and only the current bar
			// signal is computed per prefix.
			const firstSplitTime = activeInWindow[0].effectiveTime;
			for (let i = 0; i < candles.length; i += 1) {
				if (candles[i].openTime >= firstSplitTime) {
					const adjustedPrefix = adjustCandlesForSplitsPointInTime(candles, activeInWindow, i);
					signals[i] = computeSignalAtIndex(adjustedPrefix, normalized, i);
				}
			}
		}

		// Long-only spot simulation over closed bars
		const startIndex = Number.isInteger(simOptions.startIndex) && simOptions.startIndex > 0
			? Math.min(simOptions.startIndex, candles.length)
			: 0;
		let entryPrice = null;
		let shares = 0;
		let equity = 100;
		let peak = 100;
		let maxDrawdown = 0;
		let wins = 0;
		let losses = 0;
		let grossProfit = 0;
		let grossLoss = 0;
		const trades = [];

		for (let i = startIndex; i < candles.length; i += 1) {
			const candle = candles[i];
			// Apply any verified split event whose effectiveTime falls into (prevBar.openTime, candle.openTime]
			// before evaluating orders or mark-to-market on this bar.
			if (entryPrice !== null && shares > 0 && splitEvents.length > 0 && i > 0) {
				const prevTime = candles[i - 1].openTime;
				const currTime = candle.openTime;
				if (Number.isFinite(prevTime) && Number.isFinite(currTime)) {
					for (let s = 0; s < splitEvents.length; s += 1) {
						const ev = splitEvents[s];
						if (ev.effectiveTime > prevTime && ev.effectiveTime <= currTime) {
							shares *= ev.ratio;
							entryPrice /= ev.ratio;
						}
					}
				}
			}

			let sig = signals[i];
			let price = candle.close;
			if (simOptions.useNextOpen) {
				// Warmup bars inform the indicator but cannot generate trades for this window.
				const previous = candles[i - 1];
				sig = i > startIndex && candle.openTime === previous.openTime + simOptions.intervalMs
					? signals[i - 1]
					: null;
				price = candle.open;
			}
			if (sig === 'BUY' && entryPrice === null) {
				entryPrice = price * (1 + slipRate);
				shares = 1;
			} else if (sig === 'SELL' && entryPrice !== null) {
				const exitPrice = price * (1 - slipRate);
				const entryCost = entryPrice * shares * (1 + feeRate);
				const exitProceeds = exitPrice * shares * (1 - feeRate);
				const ret = entryCost > 0 ? (exitProceeds - entryCost) / entryCost : 0;
				equity *= (1 + ret);
				if (ret >= 0) {
					wins += 1;
					grossProfit += ret;
				} else {
					losses += 1;
					grossLoss += Math.abs(ret);
				}
				trades.push({ entryPrice: roundNumber(entryPrice), exitPrice: roundNumber(exitPrice), returnPct: roundNumber(ret * 100, 2) });
				entryPrice = null;
				shares = 0;
			}

			// Mark open positions to market on every bar so intra-trade drawdowns are captured.
			let markEquity = equity;
			if (entryPrice !== null) {
				const entryCost = entryPrice * shares * (1 + feeRate);
				const markProceeds = candle.close * shares * (1 - slipRate) * (1 - feeRate);
				const unrealizedRet = entryCost > 0 ? (markProceeds - entryCost) / entryCost : 0;
				markEquity = equity * (1 + unrealizedRet);
			}
			if (markEquity > peak) peak = markEquity;
			const dd = peak > 0 ? ((peak - markEquity) / peak) * 100 : 0;
			if (dd > maxDrawdown) maxDrawdown = dd;
		}

		let finalEquity = equity;
		if (entryPrice !== null && candles.length > 0) {
			const lastPrice = candles[candles.length - 1].close;
			const entryCost = entryPrice * shares * (1 + feeRate);
			const markProceeds = lastPrice * shares * (1 - slipRate) * (1 - feeRate);
			const unrealizedRet = entryCost > 0 ? (markProceeds - entryCost) / entryCost : 0;
			finalEquity = equity * (1 + unrealizedRet);
		}

		const totalTrades = wins + losses;
		const winRate = totalTrades > 0 ? roundNumber((wins / totalTrades) * 100, 2) : 0;
		const profitFactor = grossLoss > 0 ? roundNumber(grossProfit / grossLoss, 2) : (grossProfit > 0 ? 99 : 0);
		if (simOptions.onAccounting) simOptions.onAccounting({ wins, losses, finalEquity });

		return {
			strategy: normalized,
			trades_count: totalTrades,
			win_rate: winRate,
			total_return_pct: roundNumber(finalEquity - 100, 2),
			max_drawdown_pct: roundNumber(maxDrawdown, 2),
			profit_factor: profitFactor,
			trades: trades.slice(-20),
		};
	}

	async runStrategyResearch(toolName, args = {}, options = {}) {
		const normSymbol = normalizeSymbol(args.symbol);
		const normExchange = normalizeExchange(args.exchange || 'BINANCE', normSymbol);
		const timeframe = normalizeNativeTimeframe(args.timeframe || args.interval || '4h', '4h');
		const periodDays = parsePeriodDays(args.period);
		if (periodDays === false) {
			return unsupportedPayload({
				symbol: normSymbol,
				exchange: normExchange,
				capability: toolName,
				reason: `Unsupported period format: ${args.period}`,
			});
		}
		const tfMs = TIMEFRAME_MS[timeframe] || TIMEFRAME_MS['4h'];
		const requestedBars = periodDays
			? Math.max(30, Math.min(Math.ceil((periodDays * 24 * 60 * 60 * 1000) / tfMs), 10000))
			: 300;
		if (toolName === 'compare_strategies' && args.fill_model !== undefined && !['same_close', 'next_open'].includes(args.fill_model)) {
			return unsupportedPayload({ symbol: normSymbol, exchange: normExchange, capability: toolName, reason: `Unsupported fill model: ${args.fill_model}` });
		}
		const causalComparison = toolName === 'compare_strategies' && args.fill_model === 'next_open';
		if (causalComparison && !CRYPTO_EXCHANGE_SET.has(normExchange)) {
			return unsupportedPayload({ symbol: normSymbol, exchange: normExchange, capability: toolName, reason: 'unsupported_equity_session_calendar' });
		}
		const isUtBot = toolName !== 'compare_strategies'
			&& String(args.strategy || 'ut_bot').trim().toLowerCase() === 'ut_bot';
		if (isUtBot && timeframe === '4h' && !CRYPTO_EXCHANGE_SET.has(normExchange)) {
			return unsupportedPayload({
				symbol: normSymbol,
				exchange: normExchange,
				capability: toolName,
				reason: 'unsupported_interval:4h',
			});
		}
		// A candle still open when the request starts can arrive after its close with partial OHLC.
		const requestedAt = this._now();

		const isEquity = !CRYPTO_EXCHANGE_SET.has(normExchange);
		const callerSplits = normalizeSplitEvents(args.splitEvents);
		const hasExplicitSplitCoverage = args.splitCoverage === 'verified_none';
		const feed = await this.fetchCandles({
			symbol: normSymbol,
			exchange: normExchange,
			timeframe,
			limit: Math.min(requestedBars + 1, 10000),
			adjust: isEquity && callerSplits.length === 0 && !hasExplicitSplitCoverage ? 'splits' : undefined,
			signal: options.signal,
		});

		if (!feed.supported) {
			return unsupportedPayload({
				symbol: normSymbol,
				exchange: normExchange,
				capability: toolName,
				reason: feed.reason,
			});
		}
		const nowMs = (isUtBot || causalComparison) ? requestedAt : this._now();
		const isClosed = (isUtBot || causalComparison)
			? (c) => c.closeTime < nowMs
			: (c) => !Number.isFinite(c.closeTime) || c.closeTime <= nowMs;
		const closedCandles = (Array.isArray(feed.candles) ? feed.candles : [])
			.filter(isClosed)
			.filter((c) => !causalComparison || [c.open, c.high, c.low, c.close].every((price) => Number.isFinite(price) && price > 0))
			.slice(-requestedBars);
		if ((isUtBot || causalComparison) && (feed.timeframe !== timeframe
			|| closedCandles.some((c) => c.closeTime !== c.openTime + tfMs - 1))) {
			return unsupportedPayload({
				symbol: normSymbol,
				exchange: normExchange,
				capability: toolName,
				reason: `unsupported_interval:${timeframe}`,
			});
		}
		feed.candles = closedCandles;
		const coverage = {
			requested_bars: requestedBars,
			actual_bars: closedCandles.length,
			complete: closedCandles.length >= requestedBars,
		};
		if (closedCandles.length < 30) {
			return {
				supported: true,
				status: 'insufficient_history',
				provider: 'native-strategy-research',
				dataSource: feed.dataSource,
				symbol: normSymbol,
				exchange: normExchange,
				timeframe,
			};
		}

		const latestClosed = closedCandles[closedCandles.length - 1];
		const defaultAnchor = latestClosed && Number.isFinite(latestClosed.openTime)
			? new Date(latestClosed.openTime).toISOString()
			: null;
		const providerAlreadySplitAdjusted = feed.adjust === 'splits';
		const splitEvents = callerSplits.length > 0 ? callerSplits : normalizeSplitEvents(feed.splitEvents);
		const effectiveSplitEvents = providerAlreadySplitAdjusted ? [] : splitEvents;
		const effectiveSplitCoverage = args.splitCoverage || feed.splitCoverage || null;
		const windowStart = closedCandles[0] && Number.isFinite(closedCandles[0].openTime) ? closedCandles[0].openTime : -Infinity;
		const windowEnd = latestClosed && Number.isFinite(latestClosed.openTime) ? latestClosed.openTime : Infinity;
		const splitsInWindow = effectiveSplitEvents.filter((s) => s.effectiveTime > windowStart && s.effectiveTime <= windowEnd);

		let priceBasis;
		if (!isEquity) {
			priceBasis = buildPriceBasis({ isEquity: false });
		} else if (providerAlreadySplitAdjusted) {
			priceBasis = buildPriceBasis({
				isEquity: true,
				adjustment: 'splits',
				adjustmentCoverage: 'provider_split_adjusted',
				adjustmentAnchor: feed.adjustmentAnchor || defaultAnchor,
				dividendsModeled: false,
				splitsApplied: 0,
			});
		} else if (effectiveSplitEvents.length > 0) {
			priceBasis = buildPriceBasis({
				isEquity: true,
				adjustment: 'event_adjusted',
				adjustmentCoverage: 'verified_splits',
				adjustmentAnchor: feed.adjustmentAnchor || defaultAnchor,
				dividendsModeled: false,
				splitsApplied: splitsInWindow.length,
			});
		} else if (effectiveSplitCoverage === 'verified_none') {
			priceBasis = buildPriceBasis({
				isEquity: true,
				adjustment: feed.adjust || 'none',
				adjustmentCoverage: 'verified_none',
				adjustmentAnchor: feed.adjustmentAnchor || defaultAnchor,
				dividendsModeled: false,
				splitsApplied: 0,
			});
		} else {
			return {
				supported: false,
				status: 'unsupported',
				provider: 'native-strategy-research',
				dataSource: feed.dataSource,
				capability: toolName,
				symbol: normSymbol,
				exchange: normExchange,
				timeframe,
				reason: 'unverified_corporate_action_adjustment',
				price_basis: buildPriceBasis({
					isEquity: true,
					adjustment: feed.adjust || 'none',
					adjustmentCoverage: 'unknown',
					adjustmentAnchor: null,
					dividendsModeled: false,
					splitsApplied: 0,
				}),
			};
		}

		const simOptions = {
			commission_pct: args.commission_pct,
			slippage_pct: args.slippage_pct,
			intervalMs: tfMs,
			useNextOpen: isUtBot || causalComparison,
			splitEvents: effectiveSplitEvents,
		};

		if (toolName === 'compare_strategies') {
			const requested = Array.isArray(args.strategies) && args.strategies.length > 0
				? args.strategies
				: SUPPORTED_NATIVE_STRATEGIES;
			const unsupported = requested.filter((s) => !STRATEGY_SET.has(String(s).trim().toLowerCase()));
			if (unsupported.length > 0) {
				return unsupportedPayload({
					symbol: normSymbol,
					exchange: normExchange,
					capability: toolName,
					reason: `Unsupported native strategy: ${unsupported.join(', ')}`,
				});
			}
			const comparisons = requested.map((s) => this._simulateStrategy(feed.candles, s, simOptions));
			const ranked = comparisons.slice().sort((a, b) => b.total_return_pct - a.total_return_pct);
			return {
				supported: true,
				status: 'ok',
				provider: 'native-strategy-research',
				dataSource: feed.dataSource,
				symbol: normSymbol,
				exchange: normExchange,
				timeframe,
				coverage,
				price_basis: priceBasis,
				execution_assumptions: {
					version: 1,
					fill_model: causalComparison ? 'next_open' : 'same_close',
					timeframe,
					data_cutoff: new Date(nowMs).toISOString(),
					commission_pct: Number.isFinite(Number(args.commission_pct)) && Number(args.commission_pct) >= 0 ? Number(args.commission_pct) : 0,
					slippage_pct: Number.isFinite(Number(args.slippage_pct)) && Number(args.slippage_pct) >= 0 ? Number(args.slippage_pct) : 0,
				},
				results: ranked,
				best_strategy: ranked[0] ? ranked[0].strategy : null,
			};
		}

		const strategyName = args.strategy || 'ut_bot';
		if (!STRATEGY_SET.has(String(strategyName).trim().toLowerCase())) {
			return unsupportedPayload({
				symbol: normSymbol,
				exchange: normExchange,
				capability: toolName,
				reason: `Unsupported native strategy: ${strategyName}`,
			});
		}

		if (toolName === 'walk_forward_backtest_strategy') {
			const nSplits = Number.isInteger(args.n_splits) && args.n_splits >= 1 ? args.n_splits : 3;
			const trainRatio = Number.isFinite(args.train_ratio) && args.train_ratio > 0 && args.train_ratio < 1
				? args.train_ratio
				: 0.7;
			const totalBars = feed.candles.length;
			const foldSize = Math.floor(totalBars / nSplits);
			if (foldSize < 25) {
				return {
					supported: true,
					status: 'insufficient_history',
					provider: 'native-strategy-research',
					dataSource: feed.dataSource,
					symbol: normSymbol,
					exchange: normExchange,
					timeframe,
					strategy: strategyName,
					n_splits: nSplits,
					train_ratio: trainRatio,
					price_basis: priceBasis,
				};
			}
			const folds = [];
			const windows = [];
			const canDetectGaps = priceBasis.market_type === 'crypto';
			let compounded = 1;
			let wins = 0;
			let losses = 0;
			for (let f = 0; f < nSplits; f += 1) {
				const start = f * foldSize;
				const end = f === nSplits - 1 ? totalBars : start + foldSize;
				const slice = feed.candles.slice(start, end);
				const splitIdx = Math.max(15, Math.min(slice.length - 10, Math.floor(slice.length * trainRatio)));
				let accounting;
				const oos = this._simulateStrategy(slice, strategyName, { ...simOptions, startIndex: splitIdx, onAccounting: (value) => { accounting = value; } });
				const testBars = slice.slice(splitIdx);
				const gaps = canDetectGaps ? testBars.filter((bar, i) => bar.openTime !== slice[splitIdx + i - 1].openTime + tfMs).length : null;
				const trainingGaps = canDetectGaps ? slice.slice(0, splitIdx).filter((bar, i) => start + i > 0 && bar.openTime !== feed.candles[start + i - 1].openTime + tfMs).length : null;
				windows.push({ start_time: testBars[0].openTime, end_time: testBars[testBars.length - 1].closeTime, bar_count: testBars.length, closed_trades: oos.trades_count, gaps, training_gaps: trainingGaps, max_drawdown_pct: oos.max_drawdown_pct });
				compounded *= accounting.finalEquity / 100;
				wins += accounting.wins;
				losses += accounting.losses;
				folds.push({
					fold: f + 1,
					in_sample: this._simulateStrategy(slice.slice(0, splitIdx), strategyName, simOptions),
					out_of_sample: oos,
				});
			}
			const latestFold = folds[folds.length - 1];
			return {
				supported: true,
				status: 'ok',
				provider: 'native-strategy-research',
				dataSource: feed.dataSource,
				symbol: normSymbol,
				exchange: normExchange,
				timeframe,
				strategy: strategyName,
				n_splits: nSplits,
				train_ratio: trainRatio,
				folds,
				in_sample: latestFold.in_sample,
				out_of_sample: latestFold.out_of_sample,
				aggregate_out_of_sample: {
					windows,
					closed_trades: wins + losses,
					wins,
					losses,
					net_compounded_return_pct: roundNumber((compounded - 1) * 100, 2),
					worst_fold_return_pct: Math.min(...folds.map((fold) => fold.out_of_sample.total_return_pct)),
					accounting: 'Each fold resets positions and compounds its terminal marked equity; drawdown is per fold.',
					gap_detection: canDetectGaps ? 'continuous_market' : 'unknown_market_calendar',
					commission_pct: Number.isFinite(Number(args.commission_pct)) && Number(args.commission_pct) >= 0 ? Number(args.commission_pct) : 0,
					slippage_pct: Number.isFinite(Number(args.slippage_pct)) && Number(args.slippage_pct) >= 0 ? Number(args.slippage_pct) : 0,
					small_sample: wins + losses < 30,
					incomplete: !coverage.complete || windows.some((window) => window.gaps > 0 || window.training_gaps > 0) ? true : (canDetectGaps ? false : null),
				},
				coverage,
				price_basis: priceBasis,
			};
		}

		const backtest = this._simulateStrategy(feed.candles, strategyName, simOptions);
		return {
			supported: true,
			status: 'ok',
			provider: 'native-strategy-research',
			dataSource: feed.dataSource,
			symbol: normSymbol,
			exchange: normExchange,
			timeframe,
			coverage,
			price_basis: priceBasis,
			...backtest,
		};
	}
}

const nativeMarketAnalysisService = new NativeMarketAnalysisService();

module.exports = {
	NativeMarketAnalysisService,
	nativeMarketAnalysisService,
	PROVIDER_NAME,
	normalizeSymbol,
	normalizeExchange,
	isSupportedExchange,
	normalizeSplitEvents,
	adjustCandlesForSplitsPointInTime,
	buildPriceBasis,
};
