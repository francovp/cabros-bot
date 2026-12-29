'use strict';

/**
 * Watchlist decision explanations (issue #1600).
 *
 * Read-only and advisory: given normalized signals (for example from the
 * #1599 watchlist feed), this service explains whether each signal warrants
 * an entry review, an exit review, or waiting. It never places orders,
 * reserves idempotency/cooldown state, persists anything, or sends messages.
 * The only outbound work happens through the injected providers (current
 * quote, historical outcomes, optional Spot account context), each called
 * at most once per distinct key and bounded by MAX_SIGNALS. Provider
 * failures degrade to explicit per-signal `unavailable` evidence instead of
 * failing the whole shortlist.
 *
 * Account context is only consulted when the caller explicitly requests
 * account mode (the route additionally gates that mode behind the Binance
 * trading access check). Market-only mode never infers holdings: a bearish
 * signal there can only ever be `wait`, never a Spot exit and never an
 * implied short.
 */

const crypto = require('crypto');
const { tradeLedgerService, ENVIRONMENTS } = require('../trading/TradeLedgerService');
const { binanceOrderService, deriveSymbolAssets } = require('../trading/BinanceOrderService');
const SignalOutcomeService = require('../storage/SignalOutcomeService');
const equityMarketDataService = require('../storage/EquityMarketDataService');
const {
	parseVerifiedObservedAt,
	normalizeObservedAtRaw,
} = require('../../controllers/commands/handlers/core/fetchPriceCryptoSymbol');

const MAX_SIGNALS = 20;
const MIN_SUPPORTED_HISTORY_SAMPLE = 10;
const QUOTE_STALE_MS = 5 * 60 * 1000;
const QUOTE_MAX_FUTURE_SKEW_MS = 60 * 1000;
const SIGNAL_STALE_MS = 24 * 60 * 60 * 1000;
const PRICE_MOVE_BAND_PERCENT = 0.5;

const HORIZON_CANONICAL = new Map([
	['1m', '1m'],
	['5m', '5m'],
	['15m', '15m'],
	['30m', '30m'],
	['1h', '1h'],
	['4h', '4h'],
	['1d', '1D'],
	['1w', '1W'],
]);

function canonicalizeHorizon(value) {
	if (typeof value !== 'string' || !value.trim()) return null;
	const trimmed = value.trim();
	if (trimmed === '1M') return '1M';
	return HORIZON_CANONICAL.get(trimmed.toLowerCase()) || null;
}

const VALID_HORIZONS = ['1m', '5m', '15m', '30m', '1h', '4h', '1D', '1W', '1M'];
const DEFAULT_HORIZON = '1D';

const PROVISIONAL_LEVEL_SOURCES = new Set(['derived-quote', 'fallback-trade-plan', 'fallback', 'provisional']);
const OBSERVED_LEVEL_SOURCES = new Set([
	'tradingview-mcp', 'gemini-grounding', 'observed', 'provider', 'binance', 'twelve-data', 'mcp',
]);

const REASON_PRECEDENCE = [
	'QUOTE_UNAVAILABLE',
	'STALE_QUOTE',
	'QUOTE_TIME_UNTRUSTED',
	'EXPIRED',
	'STALE_SIGNAL',
	'MISSING_DETECTED_AT',
	'CONFLICTING_SIGNAL',
	'MISSING_LEVELS',
	'INVALID_LEVELS',
	'INVALIDATED',
	'TARGET_ALREADY_REACHED',
	'NEGATIVE_EXPECTANCY',
	'ACCOUNT_STATE_UNKNOWN',
	'ACCOUNT_ACCESS_UNAVAILABLE',
	'NO_HOLDINGS',
	'INSUFFICIENT_AVAILABLE_INVENTORY',
	'LEDGER_DISCREPANCY',
	'PROVISIONAL_LEVELS',
	'LEVELS_PROVENANCE_UNKNOWN',
	'SPARSE_HISTORY',
	'HISTORY_UNAVAILABLE',
	'INCOMPATIBLE_HORIZON',
	'MISSING_REFERENCE_PRICE',
	'INVALID_REFERENCE_PRICE',
	'INVALID_TRIGGER_PRICE',
	'INVALID_LEVEL_PRICE',
];
const REASON_ORDER = new Map(REASON_PRECEDENCE.map((code, index) => [code, index]));

const ORDERING_EXPLANATION = 'Exit-review decisions first, then entry-review, then wait. '
	+ 'Within each group, higher supported historical expectancy first (unsupported expectancy last), '
	+ 'then larger matching sample, then more recently detected signals, then signalId ascending. '
	+ 'Historical expectancy is descriptive only and is not a forecast.';

class WatchlistDecisionValidationError extends Error {
	constructor(message) {
		super(message);
		this.name = 'WatchlistDecisionValidationError';
		this.code = 'INVALID_REQUEST';
		this.statusCode = 400;
	}
}

function invalid(message) {
	throw new WatchlistDecisionValidationError(message);
}

function positiveFiniteOrNull(value) {
	if (typeof value === 'string' && value.trim() === '') return null;
	const num = Number(value);
	return Number.isFinite(num) && num > 0 ? num : null;
}

// Number(null) is 0 and Number('') is 0, so missing evidence must be
// rejected before numeric conversion or it is fabricated as a real zero.
function finiteNumberOrNull(value) {
	if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
	if (typeof value === 'string' && value.trim() === '') return null;
	const num = Number(value);
	return Number.isFinite(num) ? num : null;
}

function parseTimestampMs(value, field) {
	if (value === undefined || value === null) return null;
	const ms = new Date(value).getTime();
	if (!Number.isFinite(ms)) invalid(`${field} must be an ISO-8601 timestamp`);
	return ms;
}

function optionalString(value, maxLength) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, maxLength) : null;
}

function firstPresent(obj, keys) {
	for (const key of keys) {
		if (obj[key] !== undefined && obj[key] !== null) return obj[key];
	}
	return undefined;
}

function parseLevelPrice(value, field) {
	if (value === undefined || value === null) return { price: null, invalid: false };
	const price = positiveFiniteOrNull(value);
	return { price, invalid: price === null };
}

function normalizeSignal(raw, index) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		invalid(`signals[${index}] must be an object`);
	}
	const signalId = typeof raw.signalId === 'string' ? raw.signalId.trim() : '';
	if (!signalId || signalId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(signalId)) {
		invalid(`signals[${index}].signalId must be a stable identifier of 1-128 characters`);
	}
	const side = typeof raw.side === 'string' ? raw.side.trim().toUpperCase() : '';
	if (side !== 'BUY' && side !== 'SELL') {
		invalid(`signals[${index}].side must be BUY or SELL`);
	}
	let symbol = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
	if (!symbol) invalid(`signals[${index}].symbol is required`);
	let exchangeFromSymbol = null;
	if (symbol.includes(':')) {
		const [prefix, ...rest] = symbol.split(':');
		exchangeFromSymbol = prefix || null;
		symbol = rest.join(':');
	}
	if (!/^[A-Z0-9][A-Z0-9._/-]{0,24}$/.test(symbol)) {
		invalid(`signals[${index}].symbol has an invalid format`);
	}
	const exchange = optionalString(raw.exchange, 32)?.toUpperCase() || exchangeFromSymbol;

	const referenceRaw = firstPresent(raw, ['referencePrice']);
	const referenceInvalid = referenceRaw !== undefined && positiveFiniteOrNull(referenceRaw) === null;
	const referencePrice = referenceRaw === undefined ? null : positiveFiniteOrNull(referenceRaw);

	const triggerRaw = firstPresent(raw, ['triggerPrice']);
	const triggerInvalid = triggerRaw !== undefined && positiveFiniteOrNull(triggerRaw) === null;
	const triggerPrice = triggerRaw === undefined ? null : positiveFiniteOrNull(triggerRaw);

	const invalidation = parseLevelPrice(firstPresent(raw, ['invalidationLevel', 'invalidation_level', 'stopLoss', 'stop']), 'invalidationLevel');
	const target = parseLevelPrice(firstPresent(raw, ['targetLevel', 'target_level', 'takeProfit', 'target']), 'targetLevel');

	const detectedAtMs = parseTimestampMs(raw.detectedAt, `signals[${index}].detectedAt`);
	const expiresAtMs = parseTimestampMs(raw.expiresAt, `signals[${index}].expiresAt`);

	const levelsSource = optionalString(firstPresent(raw, ['levelsSource', 'levels_source']), 64);
	const levelsProvenance = !levelsSource
		? 'unknown'
		: PROVISIONAL_LEVEL_SOURCES.has(levelsSource.toLowerCase())
			? 'provisional'
			: OBSERVED_LEVEL_SOURCES.has(levelsSource.toLowerCase())
				? 'observed'
				: 'unknown';

	return {
		signalId,
		source: optionalString(raw.source, 64),
		exchange,
		symbol,
		timeframe: optionalString(raw.timeframe, 16)?.toLowerCase() || null,
		side,
		setupType: optionalString(firstPresent(raw, ['setupType', 'setup_type']), 64)?.toLowerCase() || null,
		detectedAt: detectedAtMs === null ? null : new Date(detectedAtMs).toISOString(),
		detectedAtMs,
		expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(),
		expiresAtMs,
		referencePrice,
		referencePriceInvalid: referenceInvalid,
		referencePriceSource: optionalString(firstPresent(raw, ['referencePriceSource', 'priceSource']), 64),
		triggerPrice,
		triggerPriceInvalid: triggerInvalid,
		triggerSource: optionalString(raw.triggerSource, 64),
		invalidationLevel: invalidation.price,
		invalidationInvalid: invalidation.invalid,
		targetLevel: target.price,
		targetInvalid: target.invalid,
		levelsSource,
		levelsProvenance,
	};
}

function validateWatchlistDecisionRequest(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		invalid('Request body must be a JSON object');
	}
	if (!Array.isArray(body.signals) || body.signals.length === 0) {
		invalid('signals must be a non-empty array');
	}
	if (body.signals.length > MAX_SIGNALS) {
		invalid(`signals must contain at most ${MAX_SIGNALS} entries`);
	}
	if (body.accountMode !== undefined && typeof body.accountMode !== 'boolean') {
		invalid('accountMode must be a boolean');
	}
	let horizon = DEFAULT_HORIZON;
	if (body.horizon !== undefined) {
		horizon = canonicalizeHorizon(body.horizon);
		if (!horizon) invalid(`horizon must be one of: ${VALID_HORIZONS.join(', ')}`);
	}
	const signals = body.signals.map((raw, index) => normalizeSignal(raw, index));
	const seen = new Set();
	for (const signal of signals) {
		if (seen.has(signal.signalId)) invalid(`duplicate signalId: ${signal.signalId}`);
		seen.add(signal.signalId);
	}
	return { signals, accountMode: body.accountMode === true, horizon };
}

const QUOTE_SUFFIXES = ['FDUSD', 'USDT', 'USDC', 'BUSD', 'TUSD', 'USD', 'EUR', 'GBP', 'BRL', 'PERP'];

function deriveBaseAsset(symbol, exchange) {
	if (typeof symbol !== 'string' || !symbol.trim()) return null;
	const normalized = symbol.trim().toUpperCase();
	if (normalized.includes('/')) {
		const base = normalized.split('/')[0].trim();
		return base || null;
	}
	// Binance Spot pairs can be quoted in BTC, ETH, BNB, EUR, or TRY
	// (ETHBTC resolves to ETH); reuse the order service's resolver rather
	// than a USDT-only suffix guess that mistreats those pairs.
	if (String(exchange || '').toUpperCase() === 'BINANCE' && typeof deriveSymbolAssets === 'function') {
		const { baseAsset } = deriveSymbolAssets(normalized);
		if (baseAsset) return baseAsset;
	}
	for (const suffix of QUOTE_SUFFIXES) {
		if (normalized.length > suffix.length && normalized.endsWith(suffix)) {
			return normalized.slice(0, -suffix.length);
		}
	}
	return normalized;
}

function isPositiveDecimal(value) {
	if (value === null || value === undefined) return false;
	const text = String(value).trim();
	if (!text) return false;
	return /[1-9]/.test(text) && Number.isFinite(Number(text)) && Number(text) > 0;
}

function round4(value) {
	return Math.abs(value) < 1e-12 ? 0 : parseFloat(value.toFixed(4));
}

function computeRiskRewardRatio({ side, triggerPrice, invalidationLevel, targetLevel }) {
	if (triggerPrice === null || invalidationLevel === null || targetLevel === null) return null;
	if (side === 'BUY') {
		const risk = triggerPrice - invalidationLevel;
		if (risk <= 0 || targetLevel <= triggerPrice) return null;
		return round4((targetLevel - triggerPrice) / risk);
	}
	const risk = invalidationLevel - triggerPrice;
	if (risk <= 0 || targetLevel >= triggerPrice) return null;
	return round4((triggerPrice - targetLevel) / risk);
}

async function callProviderSafely(fn, arg) {
	try {
		return await fn(arg);
	} catch {
		return null;
	}
}

function createWatchlistDecisionService(providers) {
	const {
		quoteProvider = async () => null,
		historyProvider = async () => null,
		accountProvider = async () => null,
	} = providers || {};

	async function explainDecisions(input, options = {}) {
		const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
		const evaluatedAt = new Date(nowMs).toISOString();
		const { signals, accountMode, horizon } = validateWatchlistDecisionRequest(input);
		// The request deadline bounds every provider phase: historical scans
		// can read many non-matching documents, and no new phase may launch
		// for a request the middleware has already timed out.
		const deadlineSignal = options.signal && typeof options.signal.aborted === 'boolean'
			? options.signal
			: null;
		const deadlineAborted = () => Boolean(deadlineSignal && deadlineSignal.aborted);

		// Conflicting setups: opposite sides on the same exchange/symbol/timeframe.
		const groups = new Map();
		for (const signal of signals) {
			const key = `${signal.exchange || ''}:${signal.symbol}:${signal.timeframe || ''}`;
			if (!groups.has(key)) groups.set(key, new Set());
			groups.get(key).add(signal.side);
		}
		const conflictingKeys = new Set([...groups.entries()].filter(([, sides]) => sides.size > 1).map(([key]) => key));

		// Bounded, deduped provider calls: one quote per distinct venue/symbol,
		// one history lookup per distinct matching key, one account read total.
		const quoteByKey = new Map();
		if (!deadlineAborted()) {
			await Promise.all([...new Set(signals.map((s) => `${s.exchange || ''}:${s.symbol}`))].map(async (key) => {
				const signal = signals.find((s) => `${s.exchange || ''}:${s.symbol}` === key);
				const raw = await callProviderSafely(quoteProvider, { symbol: signal.symbol, exchange: signal.exchange, signal: deadlineSignal });
				quoteByKey.set(key, normalizeQuote(raw));
			}));
		}

		const historyByKey = new Map();
		const historyKeys = new Map();
		for (const signal of signals) {
			const key = JSON.stringify([signal.symbol, signal.exchange, signal.setupType, signal.side, horizon]);
			if (!historyKeys.has(key)) historyKeys.set(key, signal);
		}
		if (!deadlineAborted()) {
			await Promise.all([...historyKeys.entries()].map(async ([key, signal]) => {
				const raw = await callProviderSafely(historyProvider, {
					symbol: signal.symbol,
					exchange: signal.exchange,
					setupType: signal.setupType,
					side: signal.side,
					horizon,
					signal: deadlineSignal,
				});
				historyByKey.set(key, normalizeHistory(raw, horizon));
			}));
		}

		let accountByAsset = null;
		let accountFailed = false;
		if (accountMode && deadlineAborted()) {
			accountFailed = true;
		} else if (accountMode) {
			const raw = await callProviderSafely(accountProvider, { signal: deadlineSignal });
			if (raw && typeof raw === 'object') accountByAsset = raw;
			else accountFailed = true;
		}

		const decisions = signals.map((signal) => buildDecision({
			signal,
			nowMs,
			evaluatedAt,
			horizon,
			accountMode,
			accountFailed,
			accountByAsset,
			quote: quoteByKey.get(`${signal.exchange || ''}:${signal.symbol}`) || normalizeQuote(null),
			history: historyByKey.get(JSON.stringify([signal.symbol, signal.exchange, signal.setupType, signal.side, horizon]))
				|| normalizeHistory(null, horizon),
			conflicting: conflictingKeys.has(`${signal.exchange || ''}:${signal.symbol}:${signal.timeframe || ''}`),
		}));

		decisions.sort(compareDecisions);
		decisions.forEach((item, index) => { item.rank = index + 1; });

		const summary = { total: decisions.length, entryReview: 0, exitReview: 0, wait: 0 };
		for (const item of decisions) {
			if (item.decision === 'entry-review') summary.entryReview++;
			else if (item.decision === 'exit-review') summary.exitReview++;
			else summary.wait++;
		}
		const partial = decisions.some((item) => item.quote.price === null
			|| item.history.status === 'unavailable'
			|| item.account.status === 'unavailable');

		return {
			evaluatedAt,
			horizon,
			accountMode,
			partial,
			orderingExplanation: ORDERING_EXPLANATION,
			summary,
			decisions,
		};
	}

	return { explainDecisions };
}

function parseVerifiedTimestampIso(value) {
	if (value instanceof Date) {
		const ms = value.getTime();
		return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	}
	return parseVerifiedObservedAt(value);
}

function normalizeQuote(raw) {
	const empty = {
		price: null,
		source: null,
		observedAt: null,
		observedAtMs: null,
		observedAtRaw: null,
		fetchedAt: null,
		fetchedAtMs: null,
		timestampSource: 'unknown',
		isMarketOpen: null,
	};
	if (!raw || typeof raw !== 'object') return empty;
	const price = positiveFiniteOrNull(raw.price);
	if (price === null) return empty;
	const observedAt = parseVerifiedTimestampIso(raw.observedAt);
	const observedAtMs = observedAt !== null ? Date.parse(observedAt) : null;
	const observedAtRaw = raw.observedAtRaw !== undefined
		? normalizeObservedAtRaw(raw.observedAtRaw)
		: (raw.observedAt instanceof Date
			? (Number.isFinite(raw.observedAt.getTime()) ? raw.observedAt.toISOString() : null)
			: normalizeObservedAtRaw(raw.observedAt));
	const fetchedAt = parseVerifiedTimestampIso(raw.fetchedAt);
	const fetchedAtMs = fetchedAt !== null ? Date.parse(fetchedAt) : null;
	let timestampSource = 'unknown';
	if (raw.timestampSource === 'receipt') {
		if (fetchedAtMs !== null) timestampSource = 'receipt';
	} else if (raw.timestampSource === 'unknown') {
		timestampSource = 'unknown';
	} else if ((raw.timestampSource === undefined || raw.timestampSource === 'provider') && observedAtMs !== null) {
		timestampSource = 'provider';
	}
	const isMarketOpen = typeof raw.isMarketOpen === 'boolean' ? raw.isMarketOpen : null;
	return {
		price,
		source: optionalString(raw.source, 64),
		observedAt,
		observedAtMs,
		observedAtRaw,
		fetchedAt,
		fetchedAtMs,
		timestampSource,
		isMarketOpen,
	};
}

function normalizeHistory(raw, requestedHorizon) {
	const base = { horizon: requestedHorizon, sampleSize: null, expectancyR: null, supported: false, status: 'unavailable' };
	if (!raw || typeof raw !== 'object') return base;
	const returnedHorizon = canonicalizeHorizon(raw.horizon);
	// Only compatible horizons may be compared; anything else stays explicit.
	if (returnedHorizon !== requestedHorizon) {
		return {
			...base,
			sampleSize: finiteNumberOrNull(raw.sampleSize),
			status: 'incompatible_horizon',
		};
	}
	const sampleSize = finiteNumberOrNull(raw.sampleSize);
	if (sampleSize === null || sampleSize < 0) return base;
	if (sampleSize < MIN_SUPPORTED_HISTORY_SAMPLE) {
		return { ...base, sampleSize, status: 'sparse' };
	}
	const expectancyR = finiteNumberOrNull(raw.expectancyR);
	if (expectancyR === null) return { ...base, sampleSize, status: 'unavailable' };
	return { ...base, sampleSize, expectancyR: round4(expectancyR), supported: true, status: 'supported' };
}

function buildDecision({ signal, nowMs, evaluatedAt, horizon, accountMode, accountFailed, accountByAsset, quote, history, conflicting }) {
	const reasons = [];
	const add = (code, blocking, detail) => reasons.push({ code, blocking, detail });

	const triggerPrice = signal.triggerPrice;
	const triggerSource = signal.triggerSource || signal.referencePriceSource;
	const effectiveTrigger = triggerPrice !== null ? triggerPrice : signal.referencePrice;
	const levelsPresent = signal.invalidationLevel !== null && signal.targetLevel !== null;

	// Freshness and identity of the evidence itself.
	if (signal.detectedAtMs === null) {
		add('MISSING_DETECTED_AT', true, 'Signal has no detection timestamp; its evidence cannot be aged.');
	} else if (nowMs - signal.detectedAtMs > SIGNAL_STALE_MS) {
		add('STALE_SIGNAL', true, `Signal was detected more than ${SIGNAL_STALE_MS / 3600000} hours ago.`);
	}
	if (signal.expiresAtMs !== null && signal.expiresAtMs <= nowMs) {
		add('EXPIRED', true, 'Signal expiry has passed.');
	}
	if (conflicting) {
		add('CONFLICTING_SIGNAL', true, 'Opposite-side signals exist for the same exchange, symbol and timeframe.');
	}

	// Quote freshness.
	if (quote.price === null) {
		add('QUOTE_UNAVAILABLE', true, 'No current quote is available for this symbol.');
	} else {
		const freshnessTimeMs = quote.timestampSource === 'receipt'
			? quote.fetchedAtMs
			: (quote.timestampSource === 'provider' ? quote.observedAtMs : null);
		if (freshnessTimeMs === null) {
			add('QUOTE_TIME_UNTRUSTED', true, 'Quote observation time is missing, invalid, or lacks an explicit timezone; freshness cannot be verified.');
		} else if (freshnessTimeMs - nowMs > QUOTE_MAX_FUTURE_SKEW_MS) {
			add('QUOTE_TIME_UNTRUSTED', true, `Quote timestamp is more than ${QUOTE_MAX_FUTURE_SKEW_MS / 1000} seconds in the future; freshness cannot be verified.`);
		} else if (nowMs - freshnessTimeMs > QUOTE_STALE_MS) {
			add('STALE_QUOTE', true, 'Current quote is older than the freshness limit.');
		}
	}

	// Levels.
	if (signal.invalidationInvalid || signal.targetInvalid) {
		add('INVALID_LEVEL_PRICE', true, 'A level price is not a finite positive number.');
	}
	if (!levelsPresent) {
		add('MISSING_LEVELS', true, 'Invalidation and target levels are both required to explain this setup.');
	} else {
		if (effectiveTrigger !== null) {
			const geometryOk = signal.side === 'BUY'
				? signal.invalidationLevel < effectiveTrigger && signal.targetLevel > effectiveTrigger
				: signal.invalidationLevel > effectiveTrigger && signal.targetLevel < effectiveTrigger;
			if (!geometryOk) add('INVALID_LEVELS', true, 'Levels are not on the correct side of the trigger for this direction.');
		}
		if (signal.levelsProvenance === 'provisional') {
			add('PROVISIONAL_LEVELS', false, `Levels come from a provisional source (${signal.levelsSource}).`);
		} else if (signal.levelsProvenance === 'unknown') {
			add('LEVELS_PROVENANCE_UNKNOWN', false, 'Level provenance is unknown; observed and provisional levels cannot be distinguished.');
		}
	}
	if (signal.referencePriceInvalid) {
		add('INVALID_REFERENCE_PRICE', false, 'Reference price is not a finite positive number and was ignored.');
	} else if (signal.referencePrice === null) {
		add('MISSING_REFERENCE_PRICE', false, 'No reference price at detection; movement since detection is unknown.');
	}
	if (signal.triggerPriceInvalid) {
		add('INVALID_TRIGGER_PRICE', false, 'Trigger price is not a finite positive number and was ignored.');
	}

	// Price already travelled through the plan.
	if (quote.price !== null && levelsPresent) {
		if (signal.side === 'BUY') {
			if (quote.price <= signal.invalidationLevel) add('INVALIDATED', true, 'Current price is at or below the invalidation level.');
			if (quote.price >= signal.targetLevel) add('TARGET_ALREADY_REACHED', true, 'Current price has already reached the target level.');
		} else {
			if (quote.price >= signal.invalidationLevel) add('INVALIDATED', true, 'Current price is at or above the invalidation level.');
			if (quote.price <= signal.targetLevel) add('TARGET_ALREADY_REACHED', true, 'Current price has already reached the target level.');
		}
	}

	// Historical evidence (descriptive, never a forecast).
	if (history.status === 'sparse') {
		add('SPARSE_HISTORY', false, `Only ${history.sampleSize} matching evaluated samples (< ${MIN_SUPPORTED_HISTORY_SAMPLE}); expectancy is not supported.`);
	} else if (history.status === 'unavailable') {
		add('HISTORY_UNAVAILABLE', false, 'No matching historical outcome evidence is available for this horizon.');
	} else if (history.status === 'incompatible_horizon') {
		add('INCOMPATIBLE_HORIZON', false, 'Historical evidence was returned for a different horizon and was not compared.');
	} else if (history.supported && history.expectancyR !== null && history.expectancyR < 0) {
		add('NEGATIVE_EXPECTANCY', true, 'Matching historical expectancy for this horizon is negative over a supported sample.');
	}

	// Account context.
	const asset = deriveBaseAsset(signal.symbol, signal.exchange);
	const account = buildAccountContext({ asset, side: signal.side, exchange: signal.exchange, accountMode, accountFailed, accountByAsset, add });

	reasons.sort((a, b) => (REASON_ORDER.get(a.code) ?? 999) - (REASON_ORDER.get(b.code) ?? 999));
	const hasBlocking = reasons.some((r) => r.blocking);
	const decision = hasBlocking ? 'wait' : signal.side === 'SELL' ? 'exit-review' : 'entry-review';

	const priceMovement = buildPriceMovement(signal.referencePrice, quote.price);
	const levels = {
		trigger: { price: triggerPrice, source: triggerSource },
		invalidation: { price: signal.invalidationLevel, source: signal.levelsSource },
		target: { price: signal.targetLevel, source: signal.levelsSource },
		levelsSource: signal.levelsSource,
		levelsProvenance: signal.levelsProvenance,
		riskRewardRatio: computeRiskRewardRatio({
			side: signal.side,
			triggerPrice: effectiveTrigger,
			invalidationLevel: signal.invalidationLevel,
			targetLevel: signal.targetLevel,
		}),
	};

	const item = {
		signalId: signal.signalId,
		source: signal.source,
		exchange: signal.exchange,
		symbol: signal.symbol,
		timeframe: signal.timeframe,
		side: signal.side,
		setupType: signal.setupType,
		decision,
		decisionRevision: null,
		rank: null,
		reasons,
		evidence: {
			detectedAt: signal.detectedAt,
			expiresAt: signal.expiresAt,
			quoteObservedAt: quote.observedAt,
			evaluatedAt,
		},
		quote: {
			price: quote.price,
			source: quote.source,
			observedAt: quote.observedAt,
			observedAtRaw: quote.observedAtRaw,
			fetchedAt: quote.fetchedAt,
			timestampSource: quote.timestampSource,
			isMarketOpen: quote.isMarketOpen,
		},
		priceMovement,
		levels,
		history: {
			horizon: history.horizon,
			sampleSize: history.sampleSize,
			expectancyR: history.expectancyR,
			supported: history.supported,
			status: history.status,
		},
		account,
	};
	item.decisionRevision = computeDecisionRevision(signal, item);
	return item;
}

function buildAccountContext({ asset, side, exchange, accountMode, accountFailed, accountByAsset, add }) {
	if (!accountMode) {
		const blocking = side === 'SELL';
		add('ACCOUNT_STATE_UNKNOWN', blocking, blocking
			? 'Account mode is off, so Spot holdings are unknown and a bearish signal cannot become a Spot exit.'
			: 'Account mode is off; Spot holdings are unknown and were not inferred.');
		return {
			mode: 'market-only', status: 'unknown', asset,
			available: null, locked: null, ledgerQuantity: null, ledgerDiscrepancy: null,
		};
	}
	// Binance Spot balances only prove holdings of Binance instruments; a
	// same-named asset on another venue (equity BTC vs Spot BTC) is a
	// different instrument and its holdings stay unknown.
	if (accountMode && String(exchange || '').toUpperCase() !== 'BINANCE') {
		const blocking = side === 'SELL';
		add('ACCOUNT_STATE_UNKNOWN', blocking, 'Spot account evidence only covers BINANCE instruments; holdings on this venue are unknown.');
		return {
			mode: 'account', status: 'unknown', asset,
			available: null, locked: null, ledgerQuantity: null, ledgerDiscrepancy: null,
		};
	}
	if (accountFailed || !accountByAsset) {
		const blocking = side === 'SELL';
		add('ACCOUNT_ACCESS_UNAVAILABLE', blocking, 'Spot account access is unavailable; holdings stay unknown.');
		return {
			mode: 'account', status: 'unavailable', asset,
			available: null, locked: null, ledgerQuantity: null, ledgerDiscrepancy: null,
		};
	}
	const entry = asset ? accountByAsset[asset] : undefined;
	if (!entry || entry.available == null && entry.locked == null) {
		const blocking = side === 'SELL';
		add('ACCOUNT_STATE_UNKNOWN', blocking, 'No Spot balance is available for the base asset of this symbol.');
		return {
			mode: 'account', status: 'unknown', asset,
			available: null, locked: null, ledgerQuantity: null, ledgerDiscrepancy: null,
		};
	}
	const available = entry.available == null ? null : String(entry.available);
	const locked = entry.locked == null ? null : String(entry.locked);
	const ledgerQuantity = entry.ledgerQuantity == null ? null : String(entry.ledgerQuantity);
	const discrepancy = typeof entry.discrepancy === 'boolean' ? entry.discrepancy : null;
	const positiveAvailable = isPositiveDecimal(available);
	const positiveLocked = isPositiveDecimal(locked);
	if (side === 'SELL') {
		if (discrepancy === true) {
			add('LEDGER_DISCREPANCY', true, 'Ledger-implied quantity disagrees with Spot inventory for this asset.');
		} else if (!positiveAvailable && !positiveLocked) {
			add('NO_HOLDINGS', true, 'No Spot holdings of the base asset are available to exit; a short order is never inferred.');
		} else if (!positiveAvailable) {
			add('INSUFFICIENT_AVAILABLE_INVENTORY', true, 'Holdings exist only as locked inventory and cannot be sold now.');
		}
	} else if (discrepancy === true) {
		add('LEDGER_DISCREPANCY', false, 'Ledger-implied quantity disagrees with Spot inventory for this asset.');
	}
	return {
		mode: 'account', status: 'available', asset,
		available, locked, ledgerQuantity, ledgerDiscrepancy: discrepancy,
	};
}

function buildPriceMovement(referencePrice, currentPrice) {
	if (referencePrice === null || currentPrice === null) {
		return {
			referencePrice, currentPrice,
			absoluteChange: null, percentChange: null, direction: 'unknown',
		};
	}
	const absoluteChange = round4(currentPrice - referencePrice);
	const percentChange = round4(((currentPrice - referencePrice) / referencePrice) * 100);
	return {
		referencePrice,
		currentPrice,
		absoluteChange,
		percentChange,
		direction: absoluteChange > 0 ? 'up' : absoluteChange < 0 ? 'down' : 'unchanged',
	};
}

function computeDecisionRevision(signal, item) {
	const percentChange = item.priceMovement.percentChange;
	const priceBandPercent = percentChange === null
		? null
		: Math.round(percentChange / PRICE_MOVE_BAND_PERCENT) * PRICE_MOVE_BAND_PERCENT + 0;
	// Direction must come from the quantized band: hashing the raw
	// direction would churn the revision when insignificant quote noise
	// oscillates across the reference price inside the same band.
	const movementDirection = priceBandPercent === null
		? 'unknown'
		: priceBandPercent > 0 ? 'up' : priceBandPercent < 0 ? 'down' : 'unchanged';
	const account = item.account;
	const accountBucket = account.status !== 'available'
		? account.status
		: isPositiveDecimal(account.available)
			? 'available'
			: isPositiveDecimal(account.locked)
				? 'locked-only'
				: 'none';
	// Material facts only: no raw quote, no timestamps of evaluation, and
	// price movement is quantized into bands so insignificant quote noise
	// does not churn the revision a scheduled reader compares against.
	const material = {
		v: 1,
		signalId: item.signalId,
		side: item.side,
		decision: item.decision,
		blockingCodes: item.reasons.filter((r) => r.blocking).map((r) => r.code),
		priceBandPercent,
		movementDirection,
		triggerPrice: item.levels.trigger.price,
		invalidationLevel: item.levels.invalidation.price,
		targetLevel: item.levels.target.price,
		levelsProvenance: item.levels.levelsProvenance,
		historyHorizon: item.history.horizon,
		historySupported: item.history.supported,
		expectancyBand: item.history.supported && item.history.expectancyR !== null
			? Math.round(item.history.expectancyR * 100) / 100
			: null,
		accountMode: account.mode,
		accountBucket,
		ledgerDiscrepancy: account.ledgerDiscrepancy,
		detectedAt: signal.detectedAt,
		expiresAt: signal.expiresAt,
	};
	const digest = crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex');
	return `rev_${digest.slice(0, 20)}`;
}

const DECISION_GROUP_ORDER = { 'exit-review': 0, 'entry-review': 1, wait: 2 };

function compareDecisions(left, right) {
	const groupDelta = DECISION_GROUP_ORDER[left.decision] - DECISION_GROUP_ORDER[right.decision];
	if (groupDelta !== 0) return groupDelta;
	const leftExpectancy = left.history.supported && left.history.expectancyR !== null ? left.history.expectancyR : -Infinity;
	const rightExpectancy = right.history.supported && right.history.expectancyR !== null ? right.history.expectancyR : -Infinity;
	if (leftExpectancy !== rightExpectancy) return rightExpectancy - leftExpectancy;
	const leftSample = left.history.sampleSize || 0;
	const rightSample = right.history.sampleSize || 0;
	if (leftSample !== rightSample) return rightSample - leftSample;
	const leftDetected = left.evidence.detectedAt ? Date.parse(left.evidence.detectedAt) : -Infinity;
	const rightDetected = right.evidence.detectedAt ? Date.parse(right.evidence.detectedAt) : -Infinity;
	if (leftDetected !== rightDetected) return rightDetected - leftDetected;
	return left.signalId.localeCompare(right.signalId);
}

function resolveTraderEnvironment() {
	const raw = String(process.env.BINANCE_TRADING_ENV || 'testnet').trim().toLowerCase();
	return ENVIRONMENTS && typeof ENVIRONMENTS.has === 'function' && ENVIRONMENTS.has(raw) ? raw : 'testnet';
}

function createDefaultProviders(deps = {}) {
	const fetchMarkPrices = deps.fetchMarkPrices || ((symbols, environment) => tradeLedgerService.fetchMarkPrices(symbols, environment));
	const getEquityQuote = deps.getEquityQuote || ((args) => equityMarketDataService.getQuote(args));
	const summarizeOutcomes = deps.summarizeOutcomes || ((args) => SignalOutcomeService.summarizeOutcomes(args));
	const outcomesEnabled = deps.outcomesEnabled || (() => SignalOutcomeService.isEnabled());
	const getBalances = deps.getBalances || ((args) => binanceOrderService.getBalances(args));
	const listFills = deps.listFills || ((args) => tradeLedgerService.listFills(args));
	const isSupportedEquityExchange = deps.isSupportedEquityExchange
		|| ((exchange) => equityMarketDataService.isSupportedExchange(exchange));

	async function quoteProvider({ symbol, exchange }) {
		const venue = (exchange || '').toUpperCase();
		if (venue === 'BINANCE') {
			const prices = await fetchMarkPrices([symbol], resolveTraderEnvironment());
			const price = positiveFiniteOrNull(prices && prices[symbol]);
			if (price === null) return null;
			return {
				price,
				observedAt: null,
				observedAtRaw: null,
				fetchedAt: new Date().toISOString(),
				timestampSource: 'receipt',
				source: 'binance',
				isMarketOpen: null,
			};
		}
		if (venue && isSupportedEquityExchange(venue)) {
			const quote = await getEquityQuote({ symbol, exchange: venue });
			const price = positiveFiniteOrNull(quote && quote.price);
			if (price === null) return null;
			const fetchedAt = new Date().toISOString();
			const observedAtRaw = normalizeObservedAtRaw(quote && quote.datetime);
			const observedAt = parseVerifiedObservedAt(quote && quote.datetime);
			return {
				price,
				observedAt,
				observedAtRaw,
				fetchedAt,
				timestampSource: observedAt !== null ? 'provider' : 'unknown',
				source: 'twelve-data',
				isMarketOpen: typeof (quote && quote.isMarketOpen) === 'boolean' ? quote.isMarketOpen : null,
			};
		}
		return null;
	}

	async function historyProvider({ symbol, exchange, setupType, side, horizon, signal }) {
		if (!outcomesEnabled()) return null;
		// summarizeOutcomes applies filters after fetching, so the request
		// deadline must bound the scan itself, not just the response.
		const summary = await summarizeOutcomes({
			symbol,
			exchange: exchange || undefined,
			...(setupType ? { setupType } : {}),
			window: horizon,
			limit: 1000,
			signal,
		});
		const win = summary && summary.windows ? summary.windows[horizon] : null;
		const bySide = win && win.bySide ? win.bySide[side] : null;
		if (!bySide) return { sampleSize: 0, expectancyR: null, horizon };
		// Support counts only R-bearing observations: expectancyR averages
		// rMultiple-bearing outcomes (expectancySampleCount), so total
		// evaluated outcomes would overstate the supporting sample.
		const rBearingCount = finiteNumberOrNull(bySide.expectancySampleCount);
		const totalSignals = finiteNumberOrNull(bySide.totalSignals);
		return {
			sampleSize: rBearingCount !== null ? rBearingCount : (totalSignals ?? 0),
			expectancyR: finiteNumberOrNull(bySide.expectancyR),
			horizon,
		};
	}

	async function accountProvider() {
		let balancesByAsset = null;
		try {
			const result = await getBalances({});
			balancesByAsset = {};
			for (const balance of (result && result.balances) || []) {
				if (balance && typeof balance.asset === 'string') {
					balancesByAsset[balance.asset.toUpperCase()] = {
						free: balance.free ?? '0',
						locked: balance.locked ?? '0',
					};
				}
			}
		} catch {
			balancesByAsset = null;
		}

		let ledgerByAsset = null;
		try {
			const { fills, scanTruncated } = await listFills({ environment: resolveTraderEnvironment() });
			// A truncated scan returns only an oldest-first prefix; FIFO
			// quantities from incomplete history are not evidence, so the
			// ledger stays unavailable instead of fabricating discrepancies.
			if (scanTruncated !== true) {
				// Net fill movements per base asset, not per-symbol FIFO lots:
				// a sale through a different pair (ETHBTC) still reduces ETH
				// inventory bought through ETHUSDT, and per-symbol lots
				// would falsely report the full purchase as still open.
				const netByAsset = new Map();
				const addMovement = (asset, delta) => {
					if (!asset || !Number.isFinite(delta)) return;
					netByAsset.set(asset, (netByAsset.get(asset) || 0) + delta);
				};
				for (const fill of fills || []) {
					if (!fill || (fill.side !== 'BUY' && fill.side !== 'SELL')) continue;
					const baseAsset = (typeof fill.baseAsset === 'string' && fill.baseAsset.trim()
						? fill.baseAsset.trim().toUpperCase()
						: deriveBaseAsset(fill.symbol, 'BINANCE'));
					const quoteAsset = (typeof fill.quoteAsset === 'string' && fill.quoteAsset.trim()
						? fill.quoteAsset.trim().toUpperCase()
						: (baseAsset ? deriveSymbolAssets(fill.symbol).quoteAsset : null));
					const qty = finiteNumberOrNull(fill.qty);
					if (qty !== null) {
						addMovement(baseAsset, fill.side === 'BUY' ? qty : -qty);
					}
					// Every fill also moves the quote asset: a buy spends it
					// and a sell receives it (ETHBTC spending BTC counts).
					const quoteQty = finiteNumberOrNull(fill.quoteQty);
					if (quoteAsset && quoteQty !== null) {
						addMovement(quoteAsset, fill.side === 'BUY' ? -quoteQty : quoteQty);
					}
					// Commissions already charged by the venue reduce the
					// charged asset (e.g. 0.001 ETH fee on a 1 ETH buy).
					const commission = finiteNumberOrNull(fill.commission);
					if (commission !== null && typeof fill.commissionAsset === 'string' && fill.commissionAsset.trim()) {
						addMovement(fill.commissionAsset.trim().toUpperCase(), -commission);
					}
				}
				ledgerByAsset = {};
				for (const [asset, net] of netByAsset) {
					ledgerByAsset[asset] = String(parseFloat(Math.max(0, net).toFixed(8)));
				}
			}
		} catch {
			ledgerByAsset = null;
		}

		if (balancesByAsset === null && ledgerByAsset === null) return null;

		const out = {};
		const assets = new Set([
			...Object.keys(balancesByAsset || {}),
			...Object.keys(ledgerByAsset || {}),
		]);
		for (const asset of assets) {
			const balance = balancesByAsset ? balancesByAsset[asset] : undefined;
			const ledgerQuantity = ledgerByAsset && asset in ledgerByAsset ? ledgerByAsset[asset] : null;
			let discrepancy = null;
			if (balance && ledgerQuantity !== null) {
				const spotTotal = Number(balance.free || 0) + Number(balance.locked || 0);
				const ledgerQty = Number(ledgerQuantity);
				if (Number.isFinite(spotTotal) && Number.isFinite(ledgerQty)) {
					const tolerance = Math.max(1e-8, Math.abs(spotTotal) * 1e-6);
					discrepancy = Math.abs(ledgerQty - spotTotal) > tolerance;
				}
			}
			out[asset] = {
				available: balance ? String(balance.free ?? '0') : null,
				locked: balance ? String(balance.locked ?? '0') : null,
				ledgerQuantity,
				discrepancy,
			};
		}
		return out;
	}

	return { quoteProvider, historyProvider, accountProvider };
}

const watchlistDecisionService = createWatchlistDecisionService(createDefaultProviders());

module.exports = {
	createWatchlistDecisionService,
	createDefaultProviders,
	validateWatchlistDecisionRequest,
	canonicalizeHorizon,
	deriveBaseAsset,
	watchlistDecisionService,
	WatchlistDecisionValidationError,
	MAX_SIGNALS,
	MIN_SUPPORTED_HISTORY_SAMPLE,
	QUOTE_STALE_MS,
	QUOTE_MAX_FUTURE_SKEW_MS,
	VALID_HORIZONS,
	ORDERING_EXPLANATION,
};
