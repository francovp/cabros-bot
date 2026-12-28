'use strict';

const { binanceOrderService, getConfig, sellableQuantity, multiplyDecimals, formatDecimalParts, roundDownToStep: binanceRoundDownToStep } = require('./BinanceOrderService');
const { TIMEFRAME_BAR_MS } = require('../alerts/signalRepeatCooldown');
const { TIMEFRAME_MAP } = require('../tradingview/parseTradingViewSignal');
const { reserveAutoTrade, finishAutoTrade, getDurableHtfState } = require('./AutoTradeReservationService');
const { nativeMarketAnalysisService } = require('../marketData/NativeMarketAnalysisService');
const { trackBackgroundTask } = require('../../lib/backgroundTaskTracker');
const sentryService = require('../monitoring/SentryService');
const executionGate = require('./AutoTradeExecutionGate');
const { tradingControlService } = require('./TradingControlService');
const { recordAutoTradeOutcome } = require('./autoTradeOutcomeRecorder');
const { outcomeAnnotationService } = require('../alerts/outcomeAnnotationService');
const { portfolioRiskGuardService } = require('./PortfolioRiskGuardService');
const { classifySignal } = require('../alerts/signalClassifier');
const { watchlistFeedService } = require('../watchlist/WatchlistFeedService');
const { executionSignalFingerprint } = require('./executionSignalEvidence');

const DEFAULT_MAX_NOTIONAL = 100;
const DEFAULT_MIN_ABS_SENTIMENT = 0.3;
const DEFAULT_MIN_CONFIDENCE = 0;
const MIN_CONFIDENCE_RISK_SCALE = 0.25;
const DEFAULT_COOLDOWN_BARS = 1;
const DEFAULT_FLIP_COOLDOWN_BARS = 0;
const DEFAULT_RISK_PER_TRADE_QUOTE = 10;
const DEFAULT_MIN_RISK_REWARD = 1.5;
const DEFAULT_STOP_LIMIT_OFFSET_BPS = 0;
const MIN_STOP_LIMIT_OFFSET_BPS = 0;
const MAX_STOP_LIMIT_OFFSET_BPS = 500;
const DEFAULT_ENTRY_LIMIT_OFFSET_BPS = 0;
const MIN_ENTRY_LIMIT_OFFSET_BPS = -50;
const MAX_ENTRY_LIMIT_OFFSET_BPS = 50;
const DEFAULT_FEE_BPS_PER_LEG = 0;
const DEFAULT_STOP_SLIPPAGE_BPS = 0;
const DEFAULT_ENTRY_TTL_BARS = 0;
const MAX_ENTRY_TTL_BARS = 100;
const DEFAULT_ENTRY_TTL_MS = 0;
const MAX_ENTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TRACKED_ENTRIES = 500;
const HTF_NATIVE_CACHE_TTL_MS = 15 * 60 * 1000;
const HTF_NATIVE_TIMEOUT_MS = 5000;

// Process-local cooldown for auto-trade. Deliberately separate from the
// notification signalRepeatCooldown store so order suppression can never
// interfere with alert delivery suppression (or the reverse).
const autoTradeCooldown = new Map();

// Process-local latest Daily (1D) signal side per exchange|symbol for dry-run
// and read-unavailable fallback when AUTO_TRADE_REQUIRE_HTF_ALIGNMENT=true.
// Live mode persists and checks durable state in Firestore (`autoTradeHtfState`).
const htfSignalSide = new Map();

// Bounded LRU cache for opt-in native 1D candle HTF fallback analyses.
const htfNativeCache = new Map();

// Mirrors resolveCooldownBars() in signalRepeatCooldown.js: out-of-range integers
// are clamped to the documented bounds rather than discarded, so an operator typo
// degrades to a safe value instead of silently reverting to the default.
function readIntEnv(name, fallback, { min, max }) {
	const raw = process.env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
	const parsed = Number(String(raw).trim());
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
	if (min !== undefined && parsed < min) return min;
	if (max !== undefined && parsed > max) return max;
	return parsed;
}

function readFloatEnv(name, fallback, { min, max, clamp = false }) {
	const raw = process.env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
	const parsed = Number(String(raw).trim());
	if (!Number.isFinite(parsed)) return fallback;
	if (min !== undefined && parsed < min) return clamp ? min : fallback;
	if (max !== undefined && parsed > max) return clamp ? max : fallback;
	return parsed;
}

function readBoolEnv(name, fallback = false) {
	const raw = process.env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
	const normalized = String(raw).trim().toLowerCase();
	if (normalized === 'true') return true;
	if (normalized === 'false') return false;
	return fallback;
}

function getAutoTradeConfig() {
	return {
		enabled: readBoolEnv('ENABLE_AUTO_TRADE'),
		// Dry-run is the safe default; live submission requires an explicit opt-out.
		dryRun: readBoolEnv('AUTO_TRADE_DRY_RUN', true),
		maxNotional: readFloatEnv('AUTO_TRADE_MAX_NOTIONAL', DEFAULT_MAX_NOTIONAL, { min: 1e-8, max: 1000000 }),
		// By default SELL closes the full free balance; opt in to cap SELL to AUTO_TRADE_MAX_NOTIONAL.
		sellCapToMaxNotional: readBoolEnv('AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL', false),
		// By default SELL exits require direction-aligned bearish LLM sentiment; set false to allow risk-reducing exits when enrichment is missing or neutral.
		sellRequireSentiment: readBoolEnv('AUTO_TRADE_SELL_REQUIRE_SENTIMENT', true),
		minAbsSentiment: readFloatEnv('AUTO_TRADE_MIN_ABS_SENTIMENT', DEFAULT_MIN_ABS_SENTIMENT, { min: 0, max: 1 }),
		// Confidence gate and <=1.0x confidence-weighted risk scaling (#1679); environment-only, excluded from Remote Config.
		minConfidence: readFloatEnv('AUTO_TRADE_MIN_CONFIDENCE', DEFAULT_MIN_CONFIDENCE, {
			min: 0,
			max: 1,
			clamp: true,
		}) || 0,
		riskScaleByConfidence: readBoolEnv('AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE', false),
		cooldownBars: readIntEnv('AUTO_TRADE_COOLDOWN_BARS', DEFAULT_COOLDOWN_BARS, { min: 1, max: 10 }),
		// Cross-side flip hysteresis and HTF alignment controls (#1642); environment-only, excluded from Remote Config.
		flipCooldownBars: readIntEnv('AUTO_TRADE_FLIP_COOLDOWN_BARS', DEFAULT_FLIP_COOLDOWN_BARS, { min: 0, max: 10 }),
		requireHtfAlignment: readBoolEnv('AUTO_TRADE_REQUIRE_HTF_ALIGNMENT', false),
		htfNativeFallback: readBoolEnv('AUTO_TRADE_HTF_NATIVE_FALLBACK', false),
		// Monetary-risk & protective-exit controls (environment-only, excluded from Remote Config).
		riskPerTradeQuote: readFloatEnv('AUTO_TRADE_RISK_PER_TRADE_QUOTE', DEFAULT_RISK_PER_TRADE_QUOTE, { min: 1e-8, max: 1000000 }),
		minRiskReward: readFloatEnv('AUTO_TRADE_MIN_RISK_REWARD', DEFAULT_MIN_RISK_REWARD, { min: 0, max: 100 }),
		stopLimitOffsetBps: readFloatEnv('AUTO_TRADE_STOP_LIMIT_OFFSET_BPS', DEFAULT_STOP_LIMIT_OFFSET_BPS, {
			min: MIN_STOP_LIMIT_OFFSET_BPS,
			max: MAX_STOP_LIMIT_OFFSET_BPS,
			clamp: true,
		}),
		entryLimitOffsetBps: readFloatEnv('AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS', DEFAULT_ENTRY_LIMIT_OFFSET_BPS, {
			min: MIN_ENTRY_LIMIT_OFFSET_BPS,
			max: MAX_ENTRY_LIMIT_OFFSET_BPS,
			clamp: true,
		}) || 0,
		feeBpsPerLeg: readFloatEnv('AUTO_TRADE_FEE_BPS_PER_LEG', DEFAULT_FEE_BPS_PER_LEG, {
			min: 0,
			max: 100,
			clamp: true,
		}) || 0,
		stopSlippageBps: readFloatEnv('AUTO_TRADE_STOP_SLIPPAGE_BPS', DEFAULT_STOP_SLIPPAGE_BPS, {
			min: 0,
			max: 100,
			clamp: true,
		}) || 0,
		requireProtectiveExit: readBoolEnv('AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT', true),
		// Opt-in TTL for unfilled GTC BRACKET_LIMIT entries (#1647); environment-only, excluded from Remote Config.
		entryTtlBars: readIntEnv('AUTO_TRADE_ENTRY_TTL_BARS', DEFAULT_ENTRY_TTL_BARS, { min: 0, max: MAX_ENTRY_TTL_BARS }),
		entryTtlMs: readIntEnv('AUTO_TRADE_ENTRY_TTL_MS', DEFAULT_ENTRY_TTL_MS, { min: 0, max: MAX_ENTRY_TTL_MS }),
		// Preserve the alert repeat-suppression defense in depth for live mode.
		requireRepeatSuppression: readBoolEnv('ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION', false),
	};
}

function resolveEntryTtlMs(config, timeframe) {
	if (!config || typeof config !== 'object') return 0;
	const explicitMs = Number(config.entryTtlMs);
	if (Number.isSafeInteger(explicitMs) && explicitMs > 0) return explicitMs;
	const bars = Number(config.entryTtlBars);
	const barMs = TIMEFRAME_BAR_MS[timeframe];
	if (Number.isSafeInteger(bars) && bars > 0 && Number.isFinite(barMs) && barMs > 0) {
		return bars * barMs;
	}
	return 0;
}

function attachEntryTtlMetadata(order, config, timeframe) {
	if (!order || order.type !== 'BRACKET_LIMIT') return;
	const ttlMs = resolveEntryTtlMs(config, timeframe);
	if (ttlMs <= 0) return;
	if (timeframe) order.signalTimeframe = timeframe;
	order.entryExpiresAt = new Date(Date.now() + ttlMs).toISOString();
}

function isEnabled() {
	return getAutoTradeConfig().enabled;
}

// Namespaced by side so an opposite-side flip is never suppressed, mirroring the
// notification repeat-cooldown semantics.
function buildAutoTradeKey({ exchange, symbol, timeframe, side }) {
	if (!symbol || !side) return null;
	return [
		'autotrade',
		String(exchange || 'BINANCE').toUpperCase(),
		String(symbol).toUpperCase(),
		String(timeframe || '').toLowerCase(),
		String(side).toUpperCase(),
	].join('|');
}

function isInCooldown(key, bars) {
	const entry = autoTradeCooldown.get(key);
	if (!entry) return false;
	const barMs = TIMEFRAME_BAR_MS[entry.timeframe];
	if (!Number.isFinite(barMs)) return false;
	return Date.now() - entry.firedAt < bars * barMs;
}

function recordAutoTradeFire(key, timeframe, { reservationId, signalId } = {}) {
	if (autoTradeCooldown.size >= MAX_TRACKED_ENTRIES) {
		const oldest = autoTradeCooldown.keys().next();
		if (!oldest.done) autoTradeCooldown.delete(oldest.value);
	}
	autoTradeCooldown.set(key, { firedAt: Date.now(), timeframe, reservationId, signalId });
}

function buildHtfKey({ exchange, symbol }) {
	if (!symbol) return null;
	return [
		String(exchange || 'BINANCE').toUpperCase(),
		String(symbol).toUpperCase(),
	].join('|');
}

function setBoundedCacheEntry(cache, key, value) {
	if (cache.has(key)) {
		cache.delete(key);
	} else if (cache.size >= MAX_TRACKED_ENTRIES) {
		const oldest = cache.keys().next();
		if (!oldest.done) cache.delete(oldest.value);
	}
	cache.set(key, value);
}

function recordHtfSignal({ exchange, symbol, side, observedAtMs } = {}) {
	const key = buildHtfKey({ exchange, symbol });
	const normalizedSide = typeof side === 'string' ? side.trim().toUpperCase() : '';
	if (!key || (normalizedSide !== 'BUY' && normalizedSide !== 'SELL')) return;
	const ts = Number.isFinite(observedAtMs) ? observedAtMs : Date.now();
	const existing = htfSignalSide.get(key);
	if (existing && Number.isFinite(existing.observedAtMs) && ts < existing.observedAtMs) {
		return;
	}
	setBoundedCacheEntry(htfSignalSide, key, { side: normalizedSide, observedAtMs: ts });
}

function readLocalHtfAlignment(htfKey) {
	if (!htfSignalSide.has(htfKey)) return null;
	const entry = htfSignalSide.get(htfKey);
	return { misaligned: entry.side === 'SELL', source: 'local-signal' };
}

async function resolveNativeHtfSide({ exchange, symbol }) {
	const key = buildHtfKey({ exchange, symbol });
	if (!key) return { side: null, source: null };

	const cached = htfNativeCache.get(key);
	if (cached && Date.now() - cached.fetchedAtMs < HTF_NATIVE_CACHE_TTL_MS) {
		setBoundedCacheEntry(htfNativeCache, key, cached);
		return { side: cached.side, source: 'native-1d-candles-cache' };
	}

	const controller = new AbortController();
	let timer = null;
	const timeoutPromise = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const timeoutError = new Error('Native 1D HTF analysis timeout');
			controller.abort(timeoutError);
			reject(timeoutError);
		}, HTF_NATIVE_TIMEOUT_MS);
		if (typeof timer.unref === 'function') timer.unref();
	});
	try {
		const analysisPromise = Promise.resolve().then(() => nativeMarketAnalysisService.analyzeSymbol({
			symbol,
			exchange: exchange || 'BINANCE',
			timeframe: '1D',
			signal: controller.signal,
		}));
		// Prevent unhandled rejection if timeoutPromise settles first.
		analysisPromise.catch(() => {});
		const analysis = await Promise.race([analysisPromise, timeoutPromise]);
		if (controller.signal.aborted || !analysis || analysis.supported === false || analysis.status !== 'ok') {
			return { side: null, source: null };
		}
		const rec = typeof analysis.recommendation === 'string' ? analysis.recommendation.trim().toUpperCase() : '';
		let side = null;
		if (rec === 'SELL' || rec === 'STRONG_SELL') side = 'SELL';
		else if (rec === 'BUY' || rec === 'STRONG_BUY') side = 'BUY';
		else if (rec !== 'NEUTRAL') return { side: null, source: null };
		setBoundedCacheEntry(htfNativeCache, key, { side, fetchedAtMs: Date.now() });
		return { side, source: 'native-1d-candles' };
	} catch (error) {
		console.warn('[AlertSignalRouter] native 1D HTF fallback failed (fail-open)', {
			exchange,
			symbol,
			message: error?.message || String(error),
		});
		return { side: null, source: null };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function resolveHtfAlignment({ exchange, symbol, config }) {
	const htfKey = buildHtfKey({ exchange, symbol });
	if (!htfKey) return { misaligned: false, source: null };

	const readDurable = async () => {
		if (typeof getDurableHtfState !== 'function') return { found: false, unavailable: false };
		return getDurableHtfState(htfKey);
	};

	if (!config.dryRun) {
		const durable = await readDurable();
		if (durable?.found === true) {
			return { misaligned: durable.side === 'SELL', source: 'durable-signal' };
		}
		if (durable?.unavailable === true) {
			return readLocalHtfAlignment(htfKey) || { misaligned: false, source: null };
		}
		if (typeof getDurableHtfState !== 'function') {
			const local = readLocalHtfAlignment(htfKey);
			if (local) return local;
		}
	} else {
		const local = readLocalHtfAlignment(htfKey);
		if (local) return local;
		const durable = await readDurable();
		if (durable?.found === true) {
			return { misaligned: durable.side === 'SELL', source: 'durable-signal' };
		}
	}

	if (config.htfNativeFallback === true) {
		const native = await resolveNativeHtfSide({ exchange, symbol });
		return { misaligned: native.side === 'SELL', source: native.source };
	}

	return { misaligned: false, source: null };
}

function toPositiveNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
	if (typeof value === 'string' && String(value).trim() !== '') {
		const parsed = Number(String(value).trim());
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return null;
}

function resolveEffectiveMaxNotional(config) {
	const binanceConfig = getConfig();
	const candidates = [
		config.maxNotional,
		binanceConfig.maxNotional,
	].filter((value) => Number.isFinite(value) && value > 0);
	if (candidates.length === 0) return null;
	return Math.min(...candidates);
}

function roundStepFallback(value, stepSize) {
	if (!stepSize || Number(stepSize) <= 0) {
		const num = Number(value);
		if (!Number.isFinite(num) || num <= 0) return null;
		return String(Number(Math.floor(num * 1e8) / 1e8));
	}
	if (typeof binanceRoundDownToStep === 'function') {
		return binanceRoundDownToStep(String(value), String(stepSize));
	}
	const step = Number(stepSize);
	const num = Number(value);
	if (!Number.isFinite(num) || !Number.isFinite(step) || step <= 0) return String(value);
	const decimals = (String(stepSize).split('.')[1] || '').length;
	const stepped = Math.floor((num + 1e-12) / step) * step;
	return String(Number(stepped.toFixed(decimals)));
}

function normalizeStopLimitOffsetBps(value) {
	if (!Number.isFinite(value) || value <= MIN_STOP_LIMIT_OFFSET_BPS) return MIN_STOP_LIMIT_OFFSET_BPS;
	if (value > MAX_STOP_LIMIT_OFFSET_BPS) return MAX_STOP_LIMIT_OFFSET_BPS;
	return value;
}

function normalizeEntryLimitOffsetBps(value) {
	if (!Number.isFinite(value) || value === 0) return DEFAULT_ENTRY_LIMIT_OFFSET_BPS;
	if (value < MIN_ENTRY_LIMIT_OFFSET_BPS) return MIN_ENTRY_LIMIT_OFFSET_BPS;
	if (value > MAX_ENTRY_LIMIT_OFFSET_BPS) return MAX_ENTRY_LIMIT_OFFSET_BPS;
	return value;
}

function normalizeMinConfidence(value) {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MIN_CONFIDENCE;
	return Math.min(1, Math.max(0, value)) || 0;
}

function parseEnrichedConfidence(enriched) {
	if (!enriched || typeof enriched !== 'object') return null;
	const raw = enriched.confidence;
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) return null;
	return raw || 0;
}

function resolveConfidenceRiskScale(confidence) {
	if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return MIN_CONFIDENCE_RISK_SCALE;
	return Math.min(1, Math.max(MIN_CONFIDENCE_RISK_SCALE, confidence));
}

function formatQuoteAmount(value, maxValue) {
	if (!Number.isFinite(value) || value <= 0) return value;
	const formatted = Number.parseFloat(value.toPrecision(12));
	return formatted <= maxValue ? formatted : value;
}

function extractRiskPlan({
	enriched,
	currentPrice,
	minRiskReward,
	feeBpsPerLeg = DEFAULT_FEE_BPS_PER_LEG,
	stopSlippageBps = DEFAULT_STOP_SLIPPAGE_BPS,
	symbolFilters,
	stopLimitOffsetBps = 0,
	entryLimitOffsetBps = DEFAULT_ENTRY_LIMIT_OFFSET_BPS,
}) {
	const rawStop = toPositiveNumber(enriched.invalidation_level);
	const rawTarget = toPositiveNumber(enriched.target_level);
	if (rawStop === null || rawTarget === null) {
		return { valid: false, reason: 'PROTECTIVE_EXIT_UNAVAILABLE' };
	}

	const tickSize = symbolFilters && symbolFilters.tickSize ? symbolFilters.tickSize : null;
	const appliedEntryLimitOffsetBps = normalizeEntryLimitOffsetBps(entryLimitOffsetBps);
	const rawEntry = appliedEntryLimitOffsetBps === 0
		? currentPrice
		: (currentPrice * (10000 + appliedEntryLimitOffsetBps)) / 10000;
	const referenceEntryStr = appliedEntryLimitOffsetBps !== 0
		? roundStepFallback(currentPrice, tickSize)
		: null;
	const entryStr = roundStepFallback(rawEntry, tickSize);
	const stopStr = roundStepFallback(rawStop, tickSize);
	const targetStr = roundStepFallback(rawTarget, tickSize);
	const entryPrice = Number(entryStr);
	const stopPrice = Number(stopStr);
	const takeProfitPrice = Number(targetStr);

	if (!Number.isFinite(entryPrice) || !Number.isFinite(stopPrice) || !Number.isFinite(takeProfitPrice)
		|| !(stopPrice < entryPrice && entryPrice < takeProfitPrice)) {
		return { valid: false, reason: 'PROTECTIVE_EXIT_UNAVAILABLE' };
	}

	const offsetBps = normalizeStopLimitOffsetBps(stopLimitOffsetBps);
	let stopLimitStr = stopStr;
	let stopLimitPrice = stopPrice;
	if (offsetBps > 0) {
		const rawStopLimit = stopPrice * (1 - offsetBps / 10000);
		stopLimitStr = roundStepFallback(rawStopLimit, tickSize);
		stopLimitPrice = Number(stopLimitStr);
		if (Number.isFinite(stopLimitPrice) && stopLimitPrice >= stopPrice && tickSize) {
			const tickNum = Number(tickSize);
			if (Number.isFinite(tickNum) && tickNum > 0 && stopPrice > tickNum) {
				const tickDecimals = (String(tickSize).split('.')[1] || '').replace(/0+$/, '').length;
				const steppedDown = (stopPrice - tickNum).toFixed(tickDecimals);
				stopLimitStr = roundStepFallback(steppedDown, tickSize);
				stopLimitPrice = Number(stopLimitStr);
			}
		}
		if (!Number.isFinite(stopLimitPrice) || stopLimitPrice <= 0 || stopLimitPrice > stopPrice) {
			return { valid: false, reason: 'PROTECTIVE_EXIT_UNAVAILABLE' };
		}
	}

	const feeRate = feeBpsPerLeg / 10000;
	const slippageRate = stopSlippageBps / 10000;
	const grossRewardPerUnit = takeProfitPrice - entryPrice;
	const grossRiskPerUnit = entryPrice - stopPrice;
	const entryFeePerUnit = entryPrice * feeRate;
	const takeProfitFeePerUnit = takeProfitPrice * feeRate;
	const stopFeePerUnit = stopPrice * feeRate;
	const stopSlippagePerUnit = stopPrice * slippageRate;
	const estimatedRoundTripCostAtStopPerUnit = entryFeePerUnit + stopFeePerUnit + stopSlippagePerUnit;
	const estimatedRoundTripCostAtTargetPerUnit = entryFeePerUnit + takeProfitFeePerUnit;
	const netRewardPerUnit = grossRewardPerUnit - estimatedRoundTripCostAtTargetPerUnit;
	const netRiskPerUnit = grossRiskPerUnit + estimatedRoundTripCostAtStopPerUnit;
	if (!Number.isFinite(netRiskPerUnit) || netRiskPerUnit <= 0) {
		return { valid: false, reason: 'PROTECTIVE_EXIT_UNAVAILABLE' };
	}

	if (!Number.isFinite(netRewardPerUnit) || netRewardPerUnit < 0) {
		return { valid: false, reason: 'RISK_REWARD_BELOW_THRESHOLD' };
	}

	const grossRiskRewardRatio = Number((grossRewardPerUnit / grossRiskPerUnit).toFixed(9)) || 0;
	const netRiskRewardRatio = Number((netRewardPerUnit / netRiskPerUnit).toFixed(9)) || 0;
	if (!Number.isFinite(netRiskRewardRatio) || netRiskRewardRatio < minRiskReward) {
		return { valid: false, reason: 'RISK_REWARD_BELOW_THRESHOLD' };
	}

	return {
		valid: true,
		entryStr,
		stopStr,
		stopLimitStr,
		targetStr,
		entryPrice,
		stopPrice,
		stopLimitPrice,
		stopLimitOffsetBps: offsetBps,
		entryLimitOffsetBps: appliedEntryLimitOffsetBps,
		...(appliedEntryLimitOffsetBps !== 0 && referenceEntryStr !== null ? { referenceEntryPrice: referenceEntryStr } : {}),
		takeProfitPrice,
		riskRewardRatio: netRiskRewardRatio,
		grossRiskRewardRatio,
		netRiskRewardRatio,
		grossRiskPerUnit,
		netRiskPerUnit,
		feeBpsPerLeg,
		stopSlippageBps,
		estimatedRoundTripCostAtStopPerUnit,
		estimatedRoundTripCostAtTargetPerUnit,
	};
}

/**
 * Map an enriched alert + parsed TradingView signal to a Binance order intent.
 * Pure function: no I/O, never throws.
 *
 * @returns {{order: object, side: string, symbol: string, plan?: object}|{skip: string}}
 */
function deriveOrderIntent({ alert, parsed, config, symbolFilters = null }) {
	const enriched = alert && typeof alert.enriched === 'object' && alert.enriched !== null ? alert.enriched : null;
	const symbol = parsed && typeof parsed.symbol === 'string' ? parsed.symbol.trim().toUpperCase() : '';
	const side = parsed && typeof parsed.side === 'string' ? parsed.side.trim().toUpperCase() : '';
	const sellSentimentBypassed = side === 'SELL' && config.sellRequireSentiment === false;

	if (!enriched && !sellSentimentBypassed) return { skip: 'NO_ENRICHED_ALERT' };
	if (!symbol) return { skip: 'NO_SYMBOL' };

	// Only a parsed TradingView signal carries an explicit side. Inferring one from
	// sentiment would risk silently inverting a trader's intent.
	if (side !== 'BUY' && side !== 'SELL') return { skip: 'NO_PARSED_SIDE' };

	if (!sellSentimentBypassed) {
		const rawScore = enriched.sentiment_score;
		if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) return { skip: 'SENTIMENT_SCORE_REQUIRED' };
		if (Math.abs(rawScore) < config.minAbsSentiment) return { skip: 'SENTIMENT_BELOW_THRESHOLD' };
		if ((side === 'BUY' && rawScore <= 0) || (side === 'SELL' && rawScore >= 0)) {
			return { skip: 'SENTIMENT_DIRECTION_MISMATCH' };
		}
	}

	const currentPrice = enriched
		? (toPositiveNumber(enriched.current_price) || toPositiveNumber(enriched.price_data && enriched.price_data.current_price))
		: null;

	if (side === 'SELL') {
		let maxNotional = null;
		if (config.sellCapToMaxNotional) {
			maxNotional = resolveEffectiveMaxNotional(config);
			if (maxNotional === null) return { skip: 'INVALID_MAX_NOTIONAL' };
		}
		return {
			symbol,
			side,
			needsBalanceLookup: true,
			currentPrice,
			maxNotional,
			...(sellSentimentBypassed ? { sentimentGateBypassed: true } : {}),
			order: {
				symbol,
				side,
				type: 'MARKET',
				origin: 'auto_trade',
				dryRun: config.dryRun,
			},
		};
	}

	// Require an observed price for BUY so the caller has a defensible record of the
	// conditions that triggered execution.
	if (currentPrice === null) return { skip: 'NO_CURRENT_PRICE' };

	const minConfidence = normalizeMinConfidence(config.minConfidence);
	const riskScaleByConfidence = config.riskScaleByConfidence === true;
	const confidence = parseEnrichedConfidence(enriched);
	if (minConfidence > 0 && (confidence === null || confidence < minConfidence)) {
		return { skip: 'CONFIDENCE_BELOW_THRESHOLD' };
	}

	const maxNotional = resolveEffectiveMaxNotional(config);
	if (maxNotional === null) return { skip: 'INVALID_MAX_NOTIONAL' };

	const requireProtectiveExit = config.requireProtectiveExit !== false;
	const minRiskReward = Number.isFinite(config.minRiskReward) ? config.minRiskReward : DEFAULT_MIN_RISK_REWARD;
	const feeBpsPerLeg = Number.isFinite(config.feeBpsPerLeg)
		? Math.min(100, Math.max(0, config.feeBpsPerLeg)) || 0
		: DEFAULT_FEE_BPS_PER_LEG;
	const stopSlippageBps = Number.isFinite(config.stopSlippageBps)
		? Math.min(100, Math.max(0, config.stopSlippageBps)) || 0
		: DEFAULT_STOP_SLIPPAGE_BPS;
	const riskPerTradeQuote = Number.isFinite(config.riskPerTradeQuote) && config.riskPerTradeQuote > 0
		? config.riskPerTradeQuote
		: DEFAULT_RISK_PER_TRADE_QUOTE;

	const riskPlan = extractRiskPlan({
		enriched,
		currentPrice,
		minRiskReward,
		feeBpsPerLeg,
		stopSlippageBps,
		symbolFilters,
		stopLimitOffsetBps: config.stopLimitOffsetBps,
		entryLimitOffsetBps: config.entryLimitOffsetBps,
	});
	if (!riskPlan.valid) {
		if (requireProtectiveExit) {
			return { skip: riskPlan.reason };
		}
		return {
			symbol,
			side,
			order: {
				symbol,
				side,
				type: 'MARKET',
				origin: 'auto_trade',
				quoteOrderQty: maxNotional,
				dryRun: config.dryRun,
			},
		};
	}

	const confidenceScale = riskScaleByConfidence ? resolveConfidenceRiskScale(confidence) : 1;
	const effectiveRiskPerTradeQuote = Math.min(riskPerTradeQuote, riskPerTradeQuote * confidenceScale);
	const riskPerUnit = riskPlan.netRiskPerUnit;
	const rawQty = effectiveRiskPerTradeQuote / riskPerUnit;
	// placeBracketOrder() enforces maxNotional on every leg (entry, stop, take-profit).
	const maxLegPrice = Math.max(riskPlan.entryPrice, riskPlan.takeProfitPrice);
	const maxQtyByNotional = maxNotional / maxLegPrice;
	const cappedQty = Math.min(rawQty, maxQtyByNotional);
	const qtyStr = roundStepFallback(cappedQty, symbolFilters && symbolFilters.stepSize ? symbolFilters.stepSize : null);
	const quantity = Number(qtyStr);
	const minQty = symbolFilters && symbolFilters.minQty ? Number(symbolFilters.minQty) : 0;
	const minNotional = symbolFilters && symbolFilters.minNotional ? Number(symbolFilters.minNotional) : 0;

	const minLegNotional = quantity * Math.min(riskPlan.entryPrice, riskPlan.stopLimitPrice);
	if (!Number.isFinite(quantity) || quantity <= 0
		|| (minQty > 0 && quantity < minQty)
		|| (minNotional > 0 && minLegNotional < minNotional)) {
		if (requireProtectiveExit) {
			return { skip: 'RISK_QUANTITY_BELOW_MINIMUM' };
		}
		return {
			symbol,
			side,
			order: {
				symbol,
				side,
				type: 'MARKET',
				origin: 'auto_trade',
				quoteOrderQty: maxNotional,
				dryRun: config.dryRun,
			},
		};
	}

	return {
		symbol,
		side,
		plan: {
			entryPrice: riskPlan.entryStr,
			stopPrice: riskPlan.stopStr,
			stopLimitPrice: riskPlan.stopLimitStr,
			stopLimitOffsetBps: riskPlan.stopLimitOffsetBps,
			entryLimitOffsetBps: riskPlan.entryLimitOffsetBps,
			...(riskPlan.referenceEntryPrice !== undefined ? { referenceEntryPrice: riskPlan.referenceEntryPrice } : {}),
			takeProfitPrice: riskPlan.targetStr,
			quantity: qtyStr,
			riskQuote: Number((quantity * riskPerUnit).toFixed(8)),
			notionalQuote: Number((quantity * riskPlan.entryPrice).toFixed(8)),
			riskRewardRatio: Number(riskPlan.riskRewardRatio.toFixed(4)),
			grossRiskRewardRatio: Number(riskPlan.grossRiskRewardRatio.toFixed(4)),
			netRiskRewardRatio: Number(riskPlan.netRiskRewardRatio.toFixed(4)),
			feeBpsPerLeg: riskPlan.feeBpsPerLeg,
			stopSlippageBps: riskPlan.stopSlippageBps,
			estimatedRoundTripCostAtStopQuote: Number((quantity * riskPlan.estimatedRoundTripCostAtStopPerUnit).toFixed(8)),
			estimatedRoundTripCostAtTargetQuote: Number((quantity * riskPlan.estimatedRoundTripCostAtTargetPerUnit).toFixed(8)),
			...(confidence !== null ? { confidence } : {}),
			...(riskScaleByConfidence ? { effectiveRiskPerTradeQuote: formatQuoteAmount(effectiveRiskPerTradeQuote, riskPerTradeQuote) } : {}),
		},
		order: {
			symbol,
			side,
			type: 'BRACKET_LIMIT',
			timeInForce: 'GTC',
			origin: 'auto_trade',
			quantity: qtyStr,
			price: riskPlan.entryStr,
			stopPrice: riskPlan.stopStr,
			stopLimitPrice: riskPlan.stopLimitStr,
			takeProfitPrice: riskPlan.targetStr,
			dryRun: config.dryRun,
		},
	};
}

function buildExpectancySnapshot(annotation) {
	if (!annotation || typeof annotation !== 'object') return null;
	return {
		exchange: annotation.exchange || null,
		symbol: annotation.symbol || null,
		side: annotation.side || null,
		setupType: annotation.setupType || null,
		windowLabel: annotation.windowLabel || null,
		sampleSize: Number.isFinite(annotation.sampleSize) ? annotation.sampleSize : null,
		hitRatePercent: Number.isFinite(annotation.hitRatePercent) ? annotation.hitRatePercent : null,
		expectancyR: Number.isFinite(annotation.expectancyR) ? annotation.expectancyR : null,
		suppressed: Boolean(annotation.suppressed),
	};
}

async function resolveOutcomeAnnotation({ alert, parsed, symbol, side }) {
	const existing = (alert && typeof alert.outcomeAnnotation === 'object' && alert.outcomeAnnotation !== null)
		? alert.outcomeAnnotation
		: (alert && alert.enriched && typeof alert.enriched.outcomeAnnotation === 'object' && alert.enriched.outcomeAnnotation !== null ? alert.enriched.outcomeAnnotation : null);
	if (existing) return existing;
	if (alert && alert.outcomeAnnotationEvaluated === true) return null;

	if (!outcomeAnnotationService || typeof outcomeAnnotationService.isEnabled !== 'function' || !outcomeAnnotationService.isEnabled()) {
		return null;
	}
	try {
		const setupType = alert?.enriched && typeof alert.enriched.setup_type === 'string'
			? alert.enriched.setup_type
			: null;
		return await outcomeAnnotationService.annotate({
			exchange: parsed?.exchange || null,
			symbol,
			side,
			setupType,
		});
	} catch (error) {
		console.warn('[AlertSignalRouter] outcome annotation lookup failed (fail-open):', error?.message || error);
		return null;
	}
}

function mapUnsellableReason(reason) {
	if (reason === 'BELOW_MIN_NOTIONAL') return 'SELL_BELOW_MIN_NOTIONAL';
	return 'NO_POSITION_TO_SELL';
}

async function resolveSellOrderQuantity({ symbol, intent, refresh = false, useProviderPrice = false }) {
	const priceHint = (intent.maxNotional || useProviderPrice) ? null : intent.currentPrice;
	const options = {
		orderType: 'MARKET',
		...(priceHint !== null && priceHint !== undefined ? { price: priceHint } : {}),
		...(refresh ? { refresh: true } : {}),
	};
	let sellable = await binanceOrderService.getSellableQuantity(symbol, undefined, options);
	if (intent.maxNotional && sellable && sellable.sellable) {
		const effectivePrice = toPositiveNumber(sellable.effectivePrice);
		if (!effectivePrice) {
			throw Object.assign(
				new Error('Cannot enforce AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL without provider price'),
				{ code: 'SELL_CAP_PRICE_UNAVAILABLE' },
			);
		}
		const cappedQty = String(intent.maxNotional / effectivePrice);
		sellable = await binanceOrderService.getSellableQuantity(symbol, cappedQty, {
			...options,
			price: effectivePrice,
		});
	}
	return sellable;
}

/**
 * Project the sellable quantity after protective orders are cancelled and
 * locked inventory becomes free, mirroring the full-position exit flow in
 * the submission task. Returns null when projection is not applicable or the
 * filter inputs needed for sizing are unavailable. Used by the policy gate
 * so authorization covers the quantity that will actually be submitted
 * (including all-locked positions), and by the pre-cancel recheck so a
 * predictable post-unlock mismatch rejects before protection is cancelled.
 */
/**
 * Exact sum of two non-negative decimal strings via BigInt scaling. Float
 * addition (0.0001 + 0.0003 = 0.00039999999999999996) would project one step
 * less than the exact unlocked balance and spuriously reject the exit.
 */
function addDecimalStrings(a, b) {
	const parse = (value) => {
		if (typeof value !== 'string' && typeof value !== 'number') return null;
		const text = String(value).trim();
		if (!/^\d+(\.\d+)?$/.test(text)) return null;
		const [intPart, fracPart = ''] = text.split('.');
		return { intPart, fracPart };
	};
	const pa = parse(a);
	const pb = parse(b);
	if (!pa || !pb) return null;
	const scale = Math.max(pa.fracPart.length, pb.fracPart.length);
	const toScaled = (p) => BigInt(p.intPart + p.fracPart.padEnd(scale, '0'));
	const digits = (toScaled(pa) + toScaled(pb)).toString().padStart(scale + 1, '0');
	const intPart = digits.slice(0, digits.length - scale) || '0';
	const fracPart = scale ? digits.slice(digits.length - scale).replace(/0+$/, '') : '';
	return fracPart ? `${intPart}.${fracPart}` : intPart;
}

function projectUnlockedSellable(base) {
	if (!base || typeof sellableQuantity !== 'function') return null;
	const freeBal = toPositiveNumber(base.freeBalance) || 0;
	const lockedBal = toPositiveNumber(base.lockedBalance) || 0;
	const totalBal = freeBal + lockedBal;
	if (lockedBal <= 0 || totalBal <= 0) return null;
	if (!base.stepSize || (base.minNotionalApplies !== false && !base.minNotional)) return null;
	try {
		return sellableQuantity({
			symbol: base.symbol,
			freeBalance: addDecimalStrings(base.freeBalance, base.lockedBalance) ?? String(totalBal),
			stepSize: base.stepSize,
			minQty: base.minQty,
			maxQty: base.maxQty,
			minNotional: base.minNotionalApplies === false ? null : base.minNotional,
			price: toPositiveNumber(base.effectivePrice),
			orderType: 'MARKET',
		});
	} catch {
		return null;
	}
}

/**
 * Stable fingerprint of the actual order intent. The gate compares the stored,
 * verified occurrence against this value so a replayed or edited signal can
 * never inherit authority from an earlier occurrence. The same value is used
 * for the durable reservation, keeping one source of truth for the intent.
 */
function buildExecutionFingerprint({ parsed, order, binanceConfig, intent }) {
	return JSON.stringify({
		exchange: (parsed && parsed.exchange) || 'BINANCE',
		symbol: order && order.symbol,
		timeframe: parsed && parsed.timeframe,
		side: order && order.side,
		type: order && order.type,
		...(intent && intent.needsBalanceLookup
			? { sellCapToMaxNotional: Boolean(intent.maxNotional), maxNotional: intent.maxNotional }
			: {}),
		...(order && order.quoteOrderQty !== undefined ? { quoteOrderQty: order.quoteOrderQty } : {}),
		...(order && order.quantity !== undefined ? { quantity: order.quantity } : {}),
		...(order && order.price !== undefined ? { price: order.price } : {}),
		...(order && order.stopPrice !== undefined ? { stopPrice: order.stopPrice } : {}),
		...(order && order.stopLimitPrice !== undefined && order.stopLimitPrice !== order.stopPrice ? { stopLimitPrice: order.stopLimitPrice } : {}),
		...(order && order.takeProfitPrice !== undefined ? { takeProfitPrice: order.takeProfitPrice } : {}),
		environment: binanceConfig && binanceConfig.environment,
	});
}

/**
 * Assemble the revalidation evidence consumed by the policy gate immediately
 * before submission from server-side state only (enrichment, Binance config,
 * kill-switch). Missing evidence stays undefined so the gate returns `unknown`
 * (fail closed) rather than inferring it from alert text or caller assertions.
 */
async function buildExecutionContext({ alert, parsed, order, binanceConfig, fingerprint, signalId, freshPrice, simulation = false }) {
	const enriched = alert && typeof alert.enriched === 'object' && alert.enriched !== null
		? alert.enriched
		: {};
	// Simulation performs no submission, so there is nothing for the kill-switch
	// to pause; it must not issue the extra state read. A real submission fails
	// closed when the pause state cannot be proven.
	let paused = false;
	if (!simulation) {
		paused = true;
		try {
			const state = await tradingControlService.getPauseState();
			paused = !(state && state.paused === false && state.unavailable === false);
		} catch (error) {
			console.warn('[AlertSignalRouter] pause state unavailable (failing closed)', { message: error && error.message });
		}
	}
	return {
		expectedFingerprint: fingerprint,
		// Bind the authorization to the same identity the durable reservation
		// and idempotency key use; a mismatch is rejected by the gate.
		expectedSignalId: signalId,
		// Fresh dispatch quote when the gate fetched one; comparing the
		// evidence price against itself would always report zero drift.
		currentPrice: toPositiveNumber(freshPrice),
		sentiment: typeof enriched.sentiment_score === 'number' ? enriched.sentiment_score : undefined,
		// Actual environment only. The policy environment is applied inside
		// the gate as an independent constraint and must never be overridden
		// by the actual value.
		environment: binanceConfig && binanceConfig.environment,
		allowedSymbols: binanceConfig && binanceConfig.allowedSymbols,
		paused,
	};
}

/** Build the gate input only after matching independently stored evidence. */
function buildServerOccurrence({ stored, order, intent, signalId, executionOptIn, fingerprint, orderNotional, authorizedFreeInventoryQuote }) {
	return {
		signalId,
		verified: true,
		provenance: stored.executionEvidence.provenance,
		executionOptIn: executionOptIn === true && stored.executionEvidence.executionOptIn === true,
		source: 'webhook',
		strategy: stored.executionEvidence.strategy,
		symbol: order && order.symbol,
		side: order && order.side,
		fingerprint,
		observedAt: stored.observedAt,
		evidencePrice: stored.referencePrice,
		// The actual notional that will be submitted, so the policy cap binds
		// the real order rather than a caller-declared amount.
		quoteNotional: orderNotional,
		// Free-inventory value in quote terms, resolved before evaluation for
		// balance-lookup SELL intents so exits are not disabled by the gate.
		...(Number.isFinite(authorizedFreeInventoryQuote) && authorizedFreeInventoryQuote > 0
			? { authorizedFreeInventory: authorizedFreeInventoryQuote }
			: {}),
		...(intent && intent.needsBalanceLookup ? { short: false } : {}),
	};
}

function gateOutcome(reason, decision) {
	return {
		executed: false,
		reason,
		policyGate: {
			...(executionGate.toPublicDecision(decision) || {}),
			approved: false,
		},
	};
}

/**
 * Bridge an enriched alert signal to a Binance Spot order.
 *
 * Fail-open by contract: never throws, so the calling webhook alert handler can
 * keep delivering notifications regardless of trading state.
 */
async function routeAlertToOrder({ alert, parsed, requestId, signalId, executionOptIn, observedAt }) {
	if (!isEnabled()) {
		return { executed: false, reason: 'AUTO_TRADE_DISABLED' };
	}

	const config = getAutoTradeConfig();
	const binanceConfig = getConfig();
	if (!binanceConfig.enabled || !binanceConfig.configured) {
		return { executed: false, reason: 'BINANCE_TRADING_NOT_CONFIGURED' };
	}

	let symbolFilters = null;
	if (parsed && typeof parsed.symbol === 'string' && typeof binanceOrderService.getSymbolFilters === 'function') {
		try {
			symbolFilters = await binanceOrderService.getSymbolFilters(parsed.symbol);
		} catch (error) {
			console.warn('[AlertSignalRouter] symbol filter lookup failed (continuing without filters):', error?.message || error);
		}
	}

	const intent = deriveOrderIntent({ alert, parsed, config, symbolFilters });
	if (intent.skip) {
		return { executed: false, reason: intent.skip };
	}

	const { symbol, side, order, plan, sentimentGateBypassed } = intent;
	if (!config.dryRun && parsed.exchange !== 'BINANCE') {
		return { executed: false, reason: 'EXCHANGE_NOT_SUPPORTED' };
	}

	if (!binanceConfig.allowedSymbols.includes(symbol)) {
		return { executed: false, reason: 'SYMBOL_NOT_ALLOWED' };
	}

	const outcomeAnnotation = await resolveOutcomeAnnotation({ alert, parsed, symbol, side });
	const expectancySnapshot = buildExpectancySnapshot(outcomeAnnotation);
	if (outcomeAnnotation && outcomeAnnotation.suppressed === true) {
		console.info('[AlertSignalRouter] auto-trade suppressed by negative expectancy', {
			symbol,
			side,
			timeframe: parsed?.timeframe || null,
			setupType: expectancySnapshot?.setupType || null,
			expectancyR: expectancySnapshot?.expectancyR ?? null,
			sampleSize: expectancySnapshot?.sampleSize ?? null,
			requestId: requestId || null,
		});
		return {
			executed: false,
			reason: 'NEGATIVE_EXPECTANCY_SUPPRESSED',
			symbol,
			side,
			expectancySnapshot,
		};
	}

	const timeframe = parsed && typeof parsed.timeframe === 'string' ? parsed.timeframe.trim() : '';
	if (!config.dryRun) {
		// A live order is only safe when we can bound duplicate submissions.
		// The auto-trade cooldown is expressed in bars, so an unresolvable
		// timeframe means no dedup window at all.
		if (!parsed || !parsed.rawTimeframe || TIMEFRAME_MAP[parsed.rawTimeframe] !== parsed.timeframe
			|| !Number.isFinite(TIMEFRAME_BAR_MS[timeframe])) {
			return { executed: false, reason: 'UNKNOWN_TIMEFRAME_CANNOT_DEDUPLICATE' };
		}
		// Alert repeat suppression remains a defense in depth layer; the
		// Firestore transaction below is authoritative across all replicas.
		if (!config.requireRepeatSuppression) {
			return { executed: false, reason: 'LIVE_ORDER_REQUIRES_REPEAT_SUPPRESSION' };
		}
		if (typeof signalId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(signalId)) {
			return { executed: false, reason: 'SIGNAL_ID_REQUIRED' };
		}
	}

	// Issue #1601: opt-in policy gate. The fingerprint is shared with the durable
	// reservation below, so the occurrence authorizes exactly the intent that is
	// actually submitted. The signal itself must match an independently stored
	// active occurrence; caller-supplied occurrence assertions are never trusted.
	// Simulation short-circuits before any order or reservation.
	const fingerprint = buildExecutionFingerprint({ parsed, order, binanceConfig, intent });
	// Captured at authorization and rechecked inside the submission task:
	// pre-submission waits (portfolio guard, durable reservation, SELL
	// balance refreshes, protective cancellation) must not let evidence or
	// sizing estimates outlive the policy window unchecked.
	let gatePolicy = null;
	let gateAuthorizationDecision = null;
	let gateObservedAtMs = NaN;
	let gateEvidencePrice = null;
	let gateSignalFingerprint = null;
	let gateStoredOccurrence = null;
	const matchesStoredOccurrence = (current) => Boolean(current && gateStoredOccurrence
		&& current.signalId === gateStoredOccurrence.signalId
		&& current.symbol === gateStoredOccurrence.symbol && current.side === gateStoredOccurrence.side
		&& current.venue === gateStoredOccurrence.venue && current.timeframe === gateStoredOccurrence.timeframe
		&& current.observedAt === gateStoredOccurrence.observedAt
		&& current.referencePrice === gateStoredOccurrence.referencePrice
		&& current.executionEvidence?.provenance === 'original-webhook'
		&& current.executionEvidence?.executionOptIn === true
		&& current.executionEvidence?.fingerprint === gateSignalFingerprint
		&& current.executionEvidence?.strategy === gateStoredOccurrence.executionEvidence.strategy
		&& current.executionEvidence?.sentiment === gateStoredOccurrence.executionEvidence.sentiment);
	const isGateEvidenceStale = () => {
		if (!executionGate.isGateEnabled()) return false;
		const maxAgeMs = gatePolicy && Number.isFinite(gatePolicy.maxAgeMs) ? gatePolicy.maxAgeMs : null;
		if (maxAgeMs === null || maxAgeMs <= 0 || !Number.isFinite(gateObservedAtMs)) return true;
		const ageMs = Date.now() - gateObservedAtMs;
		return ageMs < 0 || ageMs > maxAgeMs;
	};
	const gateRefreshedNotionalExceedsCap = (refreshedNotional) => {
		if (!executionGate.isGateEnabled() || !gatePolicy) return false;
		const cap = toPositiveNumber(gatePolicy.maxNotional);
		const refreshed = toPositiveNumber(refreshedNotional);
		return cap !== null && refreshed !== null && refreshed > cap;
	};
	// SELL balance refreshes carry a provider price that can drift from the
	// evidence price after authorization; the policy drift limit must bind
	// those refreshed prices too, not only the initial dispatch quote.
	const gateRefreshedPriceDriftExceeded = (refreshedPrice) => {
		if (!executionGate.isGateEnabled() || !gatePolicy) return false;
		const evidence = toPositiveNumber(gateEvidencePrice);
		const refreshed = toPositiveNumber(refreshedPrice);
		const maxDriftPct = toPositiveNumber(gatePolicy.maxPriceDriftPct);
		if (evidence === null || refreshed === null || maxDriftPct === null) return false;
		return (Math.abs(refreshed - evidence) / evidence) * 100 > maxDriftPct;
	};
	if (executionGate.isGateEnabled()) {
		// Resolve balance-lookup SELL sizing before evaluation so the policy
		// cap and inventory bound are checked against the real exit size
		// instead of disabling every SELL behind the gate.
		let sellResolution = null;
		if (intent && intent.needsBalanceLookup) {
			try {
				sellResolution = await resolveSellOrderQuantity({
					symbol, intent, refresh: true, useProviderPrice: true,
				});
			} catch (sellError) {
				console.warn('[AlertSignalRouter] gate SELL pre-check balance lookup failed', {
					symbol, side, requestId, code: sellError && sellError.code,
				});
			}
			if (sellResolution && sellResolution.sellable && sellResolution.quantity) {
				order.quantity = sellResolution.quantity;
			}
		}
		// Full-position exits cancel protective orders and unlock locked
		// inventory before submitting. Authorize against that projected
		// post-unlock quantity (not just the initial free balance) so the
		// policy cap binds the final order and all-locked positions can exit.
		// Capped partial exits never cancel protection and keep free sizing.
		const projectedSellable = intent && intent.needsBalanceLookup && !intent.maxNotional
			? projectUnlockedSellable(sellResolution)
			: null;
		if (projectedSellable && projectedSellable.sellable && projectedSellable.quantity) {
			order.quantity = projectedSellable.quantity;
		}
		const sellEstimatedNotional = projectedSellable && projectedSellable.sellable
			? (toPositiveNumber(projectedSellable.estimatedNotional)
				?? toPositiveNumber(sellResolution && sellResolution.estimatedNotional))
			: toPositiveNumber(sellResolution && sellResolution.estimatedNotional);
		const actualNotional = sellEstimatedNotional !== null
			? sellEstimatedNotional
			: (Number.isFinite(order.quoteOrderQty)
				? order.quoteOrderQty
				: (Number.isFinite(intent.plan?.notionalQuote) ? intent.plan.notionalQuote : 0));
		const sellPrice = toPositiveNumber(sellResolution && sellResolution.effectivePrice);
		const sellLockedQty = toPositiveNumber(sellResolution && sellResolution.lockedBalance);
		const sellFreeQty = toPositiveNumber(sellResolution && sellResolution.freeBalance);
		const projectedDecimalTotal = projectedSellable && projectedSellable.sellable
			? addDecimalStrings(sellResolution && sellResolution.freeBalance, sellResolution && sellResolution.lockedBalance)
			: null;
		const projectedInventoryQty = projectedDecimalTotal !== null
			? projectedDecimalTotal
			: (projectedSellable && projectedSellable.sellable
				? String((sellFreeQty || 0) + (sellLockedQty || 0))
				: sellResolution && sellResolution.freeBalance);
		const inventoryValue = projectedInventoryQty != null && sellPrice !== null
			? multiplyDecimals(String(projectedInventoryQty), String(sellResolution.effectivePrice))
			: null;
		const authorizedFreeInventoryQuote = inventoryValue ? Number(formatDecimalParts(inventoryValue)) : undefined;
		// Fresh dispatch quote for drift comparison; the evidence price must
		// never be compared against itself.
		let freshPrice;
		if (typeof binanceOrderService.getAveragePrice === 'function') {
			try {
				const quote = await binanceOrderService.getAveragePrice(symbol);
				freshPrice = quote && quote.price !== undefined ? quote.price : undefined;
			} catch (quoteError) {
				console.warn('[AlertSignalRouter] gate fresh quote fetch failed', {
					symbol, side, requestId, code: quoteError && quoteError.code,
				});
			}
		}
		// Execution strategy is resolved from trusted server evidence only:
		// the server-generated enrichment setup type, or classification of the
		// alert text without any caller-supplied explicit class. The handler's
		// forwarded notification classification (caller-overridable via
		// signalClass) is deliberately not used as execution evidence.
		const enrichedForGate = alert && typeof alert.enriched === 'object' && alert.enriched !== null
			? alert.enriched
			: {};
		const serverStrategy = typeof enrichedForGate.setup_type === 'string' && enrichedForGate.setup_type.trim()
			? enrichedForGate.setup_type.trim()
			: classifySignal(alert && alert.text);
		const observedPrice = toPositiveNumber(enrichedForGate.current_price)
			|| toPositiveNumber(enrichedForGate.price_data && enrichedForGate.price_data.current_price);
		gateSignalFingerprint = executionSignalFingerprint(parsed, {
			strategy: serverStrategy, sentiment: enrichedForGate.sentiment_score, price: observedPrice,
			stop: enrichedForGate.invalidation_level, target: enrichedForGate.target_level,
		});
		const stored = await watchlistFeedService.getExecutionOccurrence(signalId);
		const evidence = stored && stored.executionEvidence;
		const identityMatches = stored && stored.signalId === signalId && stored.symbol === symbol
			&& String(stored.side).toUpperCase() === side && stored.venue === parsed.exchange
			&& stored.timeframe === parsed.timeframe;
		const evidenceMatches = evidence && gateSignalFingerprint && evidence.fingerprint === gateSignalFingerprint
			&& evidence.strategy === serverStrategy && evidence.sentiment === enrichedForGate.sentiment_score
			&& stored.referencePrice === observedPrice;
		if (!stored || !evidence || evidence.provenance !== 'original-webhook'
			|| evidence.executionOptIn !== true || !identityMatches || !evidenceMatches) {
			const reason = stored && evidence && (!identityMatches || !evidenceMatches)
				? 'INPUTS_CHANGED' : 'SIGNAL_NOT_VERIFIED';
			executionGate.recordDecision(signalId, { signalId, verdict: 'blocked', reason, symbol, side });
			return { executed: false, reason };
		}
		gateStoredOccurrence = stored;
		const serverOccurrence = buildServerOccurrence({
			stored, order, intent, signalId, executionOptIn, fingerprint,
			orderNotional: actualNotional, authorizedFreeInventoryQuote,
		});
		const resolvedOccurrence = serverOccurrence;
		gatePolicy = executionGate.getConfiguredPolicy();
		gateObservedAtMs = serverOccurrence ? Date.parse(serverOccurrence.observedAt) : NaN;
		gateEvidencePrice = serverOccurrence ? serverOccurrence.evidencePrice : null;
		const gateArgs = {
			occurrence: resolvedOccurrence,
			policy: gatePolicy,
			fingerprint,
		};
		if (config.dryRun) {
			const simulation = executionGate.simulateExecution({
				...gateArgs,
				context: await buildExecutionContext({
					alert, parsed, order, binanceConfig,
					fingerprint, signalId, freshPrice, simulation: true,
				}),
			});
			console.info('[AlertSignalRouter] execution policy simulation', {
				requestId, verdict: simulation.verdict, reason: simulation.reason,
			});
			return {
				executed: false,
				reason: 'SIMULATION_ONLY',
				simulated: simulation,
				symbol,
				side,
			};
		}
		const decision = executionGate.authorizeExecution({
			...gateArgs,
			context: await buildExecutionContext({
				alert, parsed, order, binanceConfig,
				fingerprint, signalId, freshPrice,
			}),
			nowMs: Date.now(),
		});
		gateAuthorizationDecision = decision;
		// Still scope a block that carries no occurrence id to the request's
		// signal ID so operators can find it in the status endpoint.
		if (!decision.signalId && typeof signalId === 'string' && signalId) {
			executionGate.recordDecision(signalId, decision, { symbol, side });
		}
		if (decision.verdict !== 'would-submit') {
			console.info('[AlertSignalRouter] execution policy blocked', {
				requestId, verdict: decision.verdict, reason: decision.reason,
			});
			return gateOutcome(decision.reason, decision);
		}
	}

	const cooldownKey = buildAutoTradeKey({ exchange: parsed.exchange, symbol, timeframe, side });
	if (config.dryRun && cooldownKey && isInCooldown(cooldownKey, config.cooldownBars)) {
		return { executed: false, reason: 'COOLDOWN_ACTIVE' };
	}

	const oppositeCooldownKey = side === 'BUY' && config.flipCooldownBars > 0
		? buildAutoTradeKey({ exchange: parsed.exchange, symbol, timeframe, side: 'SELL' })
		: null;
	if (config.dryRun && oppositeCooldownKey && isInCooldown(oppositeCooldownKey, config.flipCooldownBars)) {
		console.info('[AlertSignalRouter] auto-trade skipped: flip cooldown active', {
			symbol,
			side,
			timeframe: timeframe || null,
			flipCooldownBars: config.flipCooldownBars,
			requestId: requestId || null,
		});
		return {
			executed: false,
			reason: 'FLIP_COOLDOWN_ACTIVE',
			symbol,
			side,
			...(expectancySnapshot ? { expectancySnapshot } : {}),
		};
	}

	const parsedObservedAtMs = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
	const htfObservedAtMs = Number.isFinite(parsedObservedAtMs) ? parsedObservedAtMs : null;

	const skipHtfMisaligned = (htfSource) => {
		console.info('[AlertSignalRouter] auto-trade skipped: HTF trend misaligned', {
			symbol,
			side,
			timeframe: timeframe || null,
			htfSource,
			requestId: requestId || null,
		});
		return {
			executed: false,
			reason: 'HTF_TREND_MISALIGNED',
			symbol,
			side,
			...(expectancySnapshot ? { expectancySnapshot } : {}),
		};
	};

	if (side === 'BUY' && config.requireHtfAlignment && timeframe !== '1D') {
		const htfCheck = await resolveHtfAlignment({
			exchange: parsed.exchange,
			symbol,
			config,
		});
		if (htfCheck.misaligned) {
			return skipHtfMisaligned(htfCheck.source);
		}
	}

	const orderNotional = Number.isFinite(order.quoteOrderQty)
		? order.quoteOrderQty
		: (Number.isFinite(intent.plan?.notionalQuote) ? intent.plan.notionalQuote : 0);
	let guardResult = null;
	if (side === 'BUY') {
		guardResult = await portfolioRiskGuardService.evaluateBuyGuardrails({
			environment: binanceConfig.environment,
			orderNotional,
			dryRun: config.dryRun,
		});
		if (!guardResult.allowed) {
			return {
				executed: false,
				reason: guardResult.reason,
				symbol,
				side,
				...(expectancySnapshot ? { expectancySnapshot } : {}),
			};
		}
	}

	if (config.dryRun && timeframe === '1D') {
		recordHtfSignal({ exchange: parsed.exchange, symbol, side, ...(htfObservedAtMs !== null ? { observedAtMs: htfObservedAtMs } : {}) });
	}

	// The idempotency key MUST be derived from the signal itself, never from the
	// per-request id. resolveRequestId() returns a fresh randomUUID() whenever the
	// caller omits x-request-id (TradingView does not send one), so a key built
	// from requestId would differ on every webhook retry and the existing
	// reconcile-before-submit path in placeOrder() would never match — letting a
	// retried alert submit a second live order.
	//
	// Live keys also include the signal occurrence. A later valid signal can
	// submit a distinct order while retries reconcile against the same client ID.
	const idempotencyKey = `auto-trade:${config.dryRun ? '' : `${signalId}:`}${cooldownKey || symbol}`;

	if (!config.dryRun) {
		const reserveOptions = {
			cooldownKey,
			cooldownMs: config.cooldownBars * TIMEFRAME_BAR_MS[timeframe],
		};
		if (oppositeCooldownKey) {
			reserveOptions.flipCooldownKey = oppositeCooldownKey;
			reserveOptions.flipCooldownMs = config.flipCooldownBars * TIMEFRAME_BAR_MS[timeframe];
		}
		if (config.requireHtfAlignment === true) {
			const htfKey = buildHtfKey({ exchange: parsed.exchange, symbol });
			if (htfKey) {
				if (timeframe === '1D') {
					reserveOptions.htfRecord = {
						htfKey,
						exchange: parsed.exchange || 'BINANCE',
						symbol,
						side,
						...(htfObservedAtMs !== null ? { observedAtMs: htfObservedAtMs } : {}),
					};
				} else if (side === 'BUY') {
					reserveOptions.htfCheckKey = htfKey;
				}
			}
		}
		if (
			side === 'BUY'
			&& guardResult
			&& guardResult.configured !== false
			&& guardResult.limits
			&& (guardResult.limits.maxOpenPositions !== null || guardResult.limits.maxTotalExposure !== null)
		) {
			reserveOptions.portfolioCapacity = {
				environment: binanceConfig.environment,
				symbol,
				orderNotional,
				baseOpenSymbols: guardResult.metrics?.openSymbols || [],
				baseExposureQuote: guardResult.metrics?.totalExposureQuote || 0,
				maxOpenPositions: guardResult.limits.maxOpenPositions,
				maxTotalExposure: guardResult.limits.maxTotalExposure,
			};
		}
		const reservation = await reserveAutoTrade(signalId, fingerprint, reserveOptions);
		if (reservation.state === 'unavailable') return { executed: false, reason: 'DURABLE_RESERVATION_UNAVAILABLE' };
		if (reservation.state === 'conflict') return { executed: false, reason: 'SIGNAL_ID_CONFLICT' };
		if (reservation.state === 'duplicate') return { executed: false, reason: 'SIGNAL_ALREADY_RESERVED' };
		if (reservation.state === 'cooldown') return { executed: false, reason: 'COOLDOWN_ACTIVE' };
		if (reservation.state === 'flip_cooldown') {
			console.info('[AlertSignalRouter] auto-trade skipped: flip cooldown active', {
				symbol,
				side,
				timeframe: timeframe || null,
				flipCooldownBars: config.flipCooldownBars,
				requestId: requestId || null,
			});
			return {
				executed: false,
				reason: 'FLIP_COOLDOWN_ACTIVE',
				symbol,
				side,
				...(expectancySnapshot ? { expectancySnapshot } : {}),
			};
		}
		if (reservation.state === 'htf_misaligned') {
			return skipHtfMisaligned('durable-signal-tx');
		}
		if (reservation.state === 'risk_limit') {
			return {
				executed: false,
				reason: reservation.reason,
				symbol,
				side,
				...(expectancySnapshot ? { expectancySnapshot } : {}),
			};
		}
		if (reservation.state !== 'reserved') return { executed: false, reason: 'DURABLE_RESERVATION_UNAVAILABLE' };

		if (config.requireHtfAlignment === true && timeframe === '1D') {
			recordHtfSignal({ exchange: parsed.exchange, symbol, side, ...(htfObservedAtMs !== null ? { observedAtMs: htfObservedAtMs } : {}) });
		}

		if (executionGate.isGateEnabled()) {
			executionGate.recordLifecycle(signalId, 'reserved', {
				reservationId: reservation.id,
				...(gateAuthorizationDecision ? { authorizationDecision: gateAuthorizationDecision } : {}),
			});
		}

		// The durable claim is committed before Binance work starts. The task is
		// tracked for shutdown; retries see the claim even after a process crash.
		const submission = (async () => {
			const startedAt = Date.now();
			const failLivePreSubmit = async (errorCode, error) => {
				await finishAutoTrade(reservation, 'failed', { errorCode });
				if (executionGate.isGateEnabled()) {
					// Terminal gate lifecycle for every pre-submit failure path
					// (balance lookup, protective cancel, sizing), not only the
					// outer exception handler; otherwise status stays 'reserved'.
					executionGate.recordLifecycle(signalId, 'rejected', { reason: errorCode });
				}
				await recordAutoTradeOutcome({
					status: 'failed',
					order,
					error: error || Object.assign(new Error(errorCode), { code: errorCode }),
					reservation,
					signalId,
					idempotencyKey,
					processingMs: Date.now() - startedAt,
					...(expectancySnapshot ? { expectancySnapshot } : {}),
				});
			};
			try {
				if (gateStoredOccurrence) {
					const current = await watchlistFeedService.getExecutionOccurrence(signalId);
					if (!matchesStoredOccurrence(current)) {
						await failLivePreSubmit('SIGNAL_NOT_VERIFIED');
						return;
					}
				}
				if (intent.needsBalanceLookup) {
					let preCheckSellable = null;
					try {
						preCheckSellable = await resolveSellOrderQuantity({
							symbol,
							intent,
							refresh: true,
							useProviderPrice: true,
						});
					} catch (preBalanceError) {
						console.warn('[AlertSignalRouter] live pre-check balance lookup failed', {
							symbol, side, requestId, code: preBalanceError?.code,
						});
						sentryService.captureRuntimeError({ channel: 'alert-signal-router', error: preBalanceError });
						await failLivePreSubmit('BALANCE_UNAVAILABLE', preBalanceError);
						return;
					}

					// The quantity is part of the policy-approved fingerprint. Abort before
					// cancelling protection if refreshed balances change that intent.
					// For full-position exits the authorized quantity is the projected
					// post-unlock quantity, so compare against that projection here:
					// a predictable mismatch rejects while protection is still intact,
					// instead of cancelling first and then refusing to submit.
					if (executionGate.isGateEnabled()) {
						const projectedPreCheck = !intent.maxNotional
							? projectUnlockedSellable(preCheckSellable)
							: null;
						const candidateQty = projectedPreCheck && projectedPreCheck.sellable
							? projectedPreCheck.quantity
							: (preCheckSellable?.sellable ? preCheckSellable.quantity : null);
						if (candidateQty !== null && String(candidateQty) !== String(order.quantity)) {
							await failLivePreSubmit('INPUTS_CHANGED');
							return;
						}
						// Quantity alone does not keep the policy cap binding: a
						// price rise after authorization grows the refreshed
						// notional for the same quantity. Revalidate against the
						// policy cap before cancelling any protection.
						const refreshedNotional = projectedPreCheck && projectedPreCheck.sellable
							? projectedPreCheck.estimatedNotional
							: preCheckSellable?.estimatedNotional;
						if (gateRefreshedNotionalExceedsCap(refreshedNotional)) {
							await failLivePreSubmit('NOTIONAL_EXCEEDS_CAP');
							return;
						}
						const refreshedPrice = projectedPreCheck && projectedPreCheck.sellable
							? projectedPreCheck.effectivePrice
							: preCheckSellable?.effectivePrice;
						if (gateRefreshedPriceDriftExceeded(refreshedPrice)) {
							await failLivePreSubmit('QUOTE_DRIFT_EXCEEDED');
							return;
						}
						if (isGateEvidenceStale()) {
							await failLivePreSubmit('STALE_EVIDENCE');
							return;
						}
					}

					const freeBal = toPositiveNumber(preCheckSellable?.freeBalance) || 0;
					const lockedBal = toPositiveNumber(preCheckSellable?.lockedBalance) || 0;
					const totalBal = freeBal + lockedBal;
					const effectivePrice = toPositiveNumber(preCheckSellable?.effectivePrice);
					const preEstNotional = toPositiveNumber(preCheckSellable?.estimatedNotional);
					const maxQty = toPositiveNumber(preCheckSellable?.maxQty);

					if (!intent.maxNotional && (preCheckSellable?.exceedsMaxQty || (maxQty !== null && totalBal > maxQty))) {
						await failLivePreSubmit('SELL_EXCEEDS_MAX_QTY');
						return;
					}

					if (!intent.maxNotional && lockedBal > 0 && totalBal > 0 && typeof sellableQuantity === 'function') {
						if (!preCheckSellable?.stepSize || (preCheckSellable?.minNotionalApplies !== false && !preCheckSellable?.minNotional)) {
							await failLivePreSubmit('BALANCE_UNAVAILABLE');
							return;
						}
						const postUnlock = sellableQuantity({
							symbol,
							freeBalance: String(totalBal),
							stepSize: preCheckSellable?.stepSize,
							minQty: preCheckSellable?.minQty,
							maxQty: preCheckSellable?.maxQty,
							minNotional: preCheckSellable?.minNotionalApplies === false ? null : preCheckSellable?.minNotional,
							price: effectivePrice,
							orderType: 'MARKET',
						});
						if (!postUnlock.sellable) {
							await failLivePreSubmit(mapUnsellableReason(postUnlock.reason));
							return;
						}
						if (postUnlock.exceedsMaxQty) {
							await failLivePreSubmit('SELL_EXCEEDS_MAX_QTY');
							return;
						}
					}

					const maxNotionalBounds = [
						binanceConfig.maxNotional,
						preCheckSellable?.exchangeMaxNotional,
					].map(toPositiveNumber).filter((v) => v !== null);
					const effectiveMaxNotional = maxNotionalBounds.length > 0 ? Math.min(...maxNotionalBounds) : null;

					if (effectiveMaxNotional !== null) {
						if (preCheckSellable?.sellable && preEstNotional !== null && preEstNotional > effectiveMaxNotional) {
							await failLivePreSubmit('SELL_EXCEEDS_MAX_NOTIONAL');
							return;
						}
						// For full-position exits, validate post-unlock holdings (free + locked)
						// against the lower of configured and exchange maxNotional using the provider
						// price BEFORE cancelling protective orders.
						if (!intent.maxNotional && lockedBal > 0 && totalBal > 0) {
							if (!effectivePrice || (totalBal * effectivePrice) > effectiveMaxNotional) {
								await failLivePreSubmit('SELL_EXCEEDS_MAX_NOTIONAL');
								return;
							}
						}
					}

					// Only full-position exits cancel open protective orders; capped partial exits
					// preserve existing protection for the unsold remainder.
					let cancelledCount = 0;
					if (!intent.maxNotional
						&& typeof binanceOrderService.cancelOpenProtectiveOrders === 'function'
						&& (preCheckSellable?.sellable || lockedBal > 0)) {
						try {
							const cancelResult = await binanceOrderService.cancelOpenProtectiveOrders(symbol);
							cancelledCount = Number(cancelResult?.cancelled) || 0;
						} catch (cancelError) {
							console.warn('[AlertSignalRouter] protective order cancel failed', {
								symbol, side, requestId, code: cancelError?.code,
							});
							sentryService.captureRuntimeError({ channel: 'alert-signal-router', error: cancelError });
							await failLivePreSubmit(cancelError?.code || 'PROTECTIVE_ORDER_CANCEL_FAILED', cancelError);
							return;
						}
					}

					let sellable = preCheckSellable;
					if (cancelledCount > 0) {
						try {
							sellable = await resolveSellOrderQuantity({
								symbol,
								intent,
								refresh: true,
								useProviderPrice: true,
							});
						} catch (balanceError) {
							console.warn('[AlertSignalRouter] live balance lookup failed', {
								symbol, side, requestId, code: balanceError?.code,
							});
							sentryService.captureRuntimeError({ channel: 'alert-signal-router', error: balanceError });
							await failLivePreSubmit('BALANCE_UNAVAILABLE', balanceError);
							return;
						}
					}

					if (!sellable || !sellable.sellable) {
						const reason = mapUnsellableReason(sellable?.reason);
						await failLivePreSubmit(reason);
						return;
					}

					if (executionGate.isGateEnabled() && String(sellable.quantity) !== String(order.quantity)) {
						await failLivePreSubmit('INPUTS_CHANGED');
						return;
					}
					if (gateRefreshedNotionalExceedsCap(sellable.estimatedNotional)) {
						await failLivePreSubmit('NOTIONAL_EXCEEDS_CAP');
						return;
					}
					if (gateRefreshedPriceDriftExceeded(sellable.effectivePrice)) {
						await failLivePreSubmit('QUOTE_DRIFT_EXCEEDED');
						return;
					}
					order.quantity = sellable.quantity;
				}

				// Final freshness recheck immediately before execution: waits
				// in the portfolio guard, reservation, balance refreshes and
				// protective cancellation must not let expired evidence submit.
				if (isGateEvidenceStale()) {
					await failLivePreSubmit('STALE_EVIDENCE');
					return;
				}

				if (gateStoredOccurrence) {
					const current = await watchlistFeedService.getExecutionOccurrence(signalId);
					if (!matchesStoredOccurrence(current)) {
						await failLivePreSubmit('SIGNAL_NOT_VERIFIED');
						return;
					}
				}
				if (isGateEvidenceStale()) {
					await failLivePreSubmit('STALE_EVIDENCE');
					return;
				}
				attachEntryTtlMetadata(order, config, timeframe);
				const result = await binanceOrderService.placeOrder(order, { idempotencyKey });
				const orderListId = result?.orderList?.orderListId ?? null;
				const orderId = result?.order?.orderId ?? orderListId;
				await finishAutoTrade(reservation, 'submitted', {
					orderId,
					...(orderListId !== null ? { orderListId } : {}),
				});
				if (executionGate.isGateEnabled()) {
					executionGate.recordLifecycle(signalId, 'submitted', { orderId });
				}
				console.info('[AlertSignalRouter] live auto-trade submitted', { symbol, side, requestId, orderId, ...(orderListId !== null ? { orderListId } : {}) });
				await recordAutoTradeOutcome({
					status: 'submitted',
					order,
					result,
					reservation,
					signalId,
					idempotencyKey,
					processingMs: Date.now() - startedAt,
					...(expectancySnapshot ? { expectancySnapshot } : {}),
				});
			} catch (error) {
				const status = error?.code === 'BINANCE_ORDER_STATUS_UNKNOWN' ? 'unknown' : 'failed';
				await finishAutoTrade(reservation, status, { errorCode: error?.code });
				if (executionGate.isGateEnabled()) {
					executionGate.recordLifecycle(signalId, status === 'unknown' ? 'indeterminate' : 'rejected', {
						reason: error?.code,
					});
				}
				console.warn('[AlertSignalRouter] live auto-trade failed', { symbol, side, requestId, code: error?.code });
				sentryService.captureRuntimeError({ channel: 'alert-signal-router', error });
				await recordAutoTradeOutcome({
					status,
					order,
					error,
					reservation,
					signalId,
					idempotencyKey,
					processingMs: Date.now() - startedAt,
					...(expectancySnapshot ? { expectancySnapshot } : {}),
				});
			}
		})();
		trackBackgroundTask(submission);
		return {
			executed: false,
			reason: 'ORDER_PENDING',
			symbol,
			side,
			orderType: order.type,
			dryRun: false,
			...(plan ? { plan } : {}),
			...(expectancySnapshot ? { expectancySnapshot } : {}),
			...(sentimentGateBypassed ? { sentimentGateBypassed: true } : {}),
		};
	}

	if (intent.needsBalanceLookup) {
		let sellable;
		try {
			sellable = await resolveSellOrderQuantity({ symbol, intent });
		} catch (error) {
			console.warn('[AlertSignalRouter] dry-run balance lookup failed (fail-open)', {
				symbol,
				side,
				code: error && error.code,
				message: error && error.message,
			});
			sentryService.captureRuntimeError({
				channel: 'alert-signal-router',
				error,
				http: {
					endpoint: '/api/webhook/alert',
					method: 'POST',
					statusCode: error && error.statusCode,
				},
			});
			return { executed: false, reason: 'BALANCE_UNAVAILABLE', code: error && error.code };
		}

		if (!sellable || !sellable.sellable) {
			return { executed: false, reason: mapUnsellableReason(sellable?.reason) };
		}
		order.quantity = sellable.quantity;
	}

	attachEntryTtlMetadata(order, config, timeframe);

	try {
		const result = await binanceOrderService.placeOrder(order, { idempotencyKey });

		if (cooldownKey) recordAutoTradeFire(cooldownKey, timeframe);

		console.info('[AlertSignalRouter] auto-trade order submitted', {
			symbol,
			side,
			// requestId is log-correlation only; it is deliberately NOT part of
			// idempotencyKey above. See the comment there.
			requestId: requestId || null,
			dryRun: Boolean(result && result.dryRun),
			environment: result && result.environment,
			orderId: result?.order?.orderId ?? result?.orderList?.orderListId ?? null,
			...(sentimentGateBypassed ? { sentimentGateBypassed: true } : {}),
		});

		return {
			executed: true,
			symbol,
			side,
			orderType: order.type,
			dryRun: Boolean(result && result.dryRun),
			environment: result && result.environment,
			orderId: result?.order?.orderId ?? result?.orderList?.orderListId ?? null,
			...(result?.orderList?.orderListId !== undefined ? { orderListId: result.orderList.orderListId } : {}),
			...(plan ? { plan } : {}),
			...(expectancySnapshot ? { expectancySnapshot } : {}),
			...(sentimentGateBypassed ? { sentimentGateBypassed: true } : {}),
		};
	} catch (error) {
		console.warn('[AlertSignalRouter] auto-trade order failed (fail-open)', {
			symbol,
			side,
			code: error && error.code,
			message: error && error.message,
		});
		sentryService.captureRuntimeError({
			channel: 'alert-signal-router',
			error,
			http: {
				endpoint: '/api/webhook/alert',
				method: 'POST',
				statusCode: error && error.statusCode,
			},
		});
		return { executed: false, reason: 'ORDER_FAILED', code: error && error.code };
	}
}

function clearAutoTradeCooldown(key, { reservationId, signalId } = {}) {
	if (!key || !autoTradeCooldown.has(key)) return false;
	const entry = autoTradeCooldown.get(key);
	if (entry) {
		if (reservationId && entry.reservationId && entry.reservationId !== reservationId) return false;
		if (signalId && entry.signalId && entry.signalId !== signalId) return false;
	}
	autoTradeCooldown.delete(key);
	return true;
}

module.exports = {
	routeAlertToOrder,
	deriveOrderIntent,
	buildAutoTradeKey,
	buildExecutionFingerprint,
	getAutoTradeConfig,
	isEnabled,
	clearAutoTradeCooldown,
	__resetForTesting: () => {
		autoTradeCooldown.clear();
		htfSignalSide.clear();
		htfNativeCache.clear();
	},
};
