'use strict';

const { binanceOrderService, getConfig } = require('./BinanceOrderService');
const { TIMEFRAME_BAR_MS } = require('../alerts/signalRepeatCooldown');
const { TIMEFRAME_MAP } = require('../tradingview/parseTradingViewSignal');
const { reserveAutoTrade, finishAutoTrade } = require('./AutoTradeReservationService');
const { trackBackgroundTask } = require('../../lib/backgroundTaskTracker');
const sentryService = require('../monitoring/SentryService');
const executionGate = require('./AutoTradeExecutionGate');
const tradingControlService = require('./TradingControlService');

const DEFAULT_MAX_NOTIONAL = 100;
const DEFAULT_MIN_ABS_SENTIMENT = 0.3;
const DEFAULT_COOLDOWN_BARS = 1;
const MAX_TRACKED_ENTRIES = 500;

// Process-local cooldown for auto-trade. Deliberately separate from the
// notification signalRepeatCooldown store so order suppression can never
// interfere with alert delivery suppression (or the reverse).
const autoTradeCooldown = new Map();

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

function readFloatEnv(name, fallback, { min, max }) {
	const raw = process.env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
	const parsed = Number(String(raw).trim());
	if (!Number.isFinite(parsed)) return fallback;
	if (min !== undefined && parsed < min) return fallback;
	if (max !== undefined && parsed > max) return fallback;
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
		minAbsSentiment: readFloatEnv('AUTO_TRADE_MIN_ABS_SENTIMENT', DEFAULT_MIN_ABS_SENTIMENT, { min: 0, max: 1 }),
		cooldownBars: readIntEnv('AUTO_TRADE_COOLDOWN_BARS', DEFAULT_COOLDOWN_BARS, { min: 1, max: 10 }),
		// Preserve the alert repeat-suppression defense in depth for live mode.
		requireRepeatSuppression: readBoolEnv('ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION', false),
	};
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

function toPositiveNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
	if (typeof value === 'string' && String(value).trim() !== '') {
		const parsed = Number(String(value).trim());
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return null;
}

/**
 * Map an enriched alert + parsed TradingView signal to a Binance order intent.
 * Pure function: no I/O, never throws.
 *
 * @returns {{order: object, side: string, symbol: string}|{skip: string}}
 */
function deriveOrderIntent({ alert, parsed, config }) {
	const enriched = alert && typeof alert.enriched === 'object' && alert.enriched !== null ? alert.enriched : null;
	if (!enriched) return { skip: 'NO_ENRICHED_ALERT' };

	const symbol = parsed && typeof parsed.symbol === 'string' ? parsed.symbol.trim().toUpperCase() : '';
	if (!symbol) return { skip: 'NO_SYMBOL' };

	// Only a parsed TradingView signal carries an explicit side. Inferring one from
	// sentiment would risk silently inverting a trader's intent.
	const side = parsed && typeof parsed.side === 'string' ? parsed.side.trim().toUpperCase() : '';
	if (side !== 'BUY' && side !== 'SELL') return { skip: 'NO_PARSED_SIDE' };

	const rawScore = enriched.sentiment_score;
	if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) return { skip: 'SENTIMENT_SCORE_REQUIRED' };
	if (Math.abs(rawScore) < config.minAbsSentiment) return { skip: 'SENTIMENT_BELOW_THRESHOLD' };
	if ((side === 'BUY' && rawScore <= 0) || (side === 'SELL' && rawScore >= 0)) {
		return { skip: 'SENTIMENT_DIRECTION_MISMATCH' };
	}

	if (side === 'SELL') {
		// No balance/holdings lookup exists, so a SELL cannot be sized safely and
		// could oversell. Phase 1 intentionally defers this to #955 Phase 2.
		return { skip: 'SELL_NOT_SUPPORTED_PENDING_BALANCE_LOOKUP' };
	}

	// Require an observed price so the caller has a defensible record of the
	// conditions that triggered execution.
	const currentPrice = toPositiveNumber(enriched.current_price)
		|| toPositiveNumber(enriched.price_data && enriched.price_data.current_price);
	if (currentPrice === null) return { skip: 'NO_CURRENT_PRICE' };

	const binanceConfig = getConfig();
	const candidates = [
		config.maxNotional,
		binanceConfig.maxNotional,
	].filter((value) => Number.isFinite(value) && value > 0);
	if (candidates.length === 0) return { skip: 'INVALID_MAX_NOTIONAL' };
	const maxNotional = Math.min(...candidates);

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

/**
 * Stable fingerprint of the actual order intent. The gate compares the stored,
 * verified occurrence against this value so a replayed or edited signal can
 * never inherit authority from an earlier occurrence. The same value is used
 * for the durable reservation, keeping one source of truth for the intent.
 */
function buildExecutionFingerprint({ parsed, order, binanceConfig }) {
	return JSON.stringify({
		exchange: (parsed && parsed.exchange) || 'BINANCE',
		symbol: order && order.symbol,
		timeframe: parsed && parsed.timeframe,
		side: order && order.side,
		quoteOrderQty: order && order.quoteOrderQty,
		environment: binanceConfig && binanceConfig.environment,
	});
}

/**
 * Assemble the revalidation evidence consumed by the policy gate immediately
 * before submission. Fields the router cannot prove itself are taken only from
 * the verified occurrence (an operator preauthorization), never inferred from
 * alert text. Missing evidence stays undefined so the gate returns `unknown`.
 */
async function buildExecutionContext({ alert, parsed, order, binanceConfig, occurrence, fingerprint, simulation = false }) {
	const enriched = alert && typeof alert.enriched === 'object' && alert.enriched !== null
		? alert.enriched
		: {};
	const fromOccurrence = (field) => (occurrence && typeof occurrence[field] === 'boolean'
		? occurrence[field]
		: undefined);
	// Simulation performs no submission, so there is nothing for the kill-switch
	// to pause; it must not issue the extra state read. A real submission fails
	// closed when the pause state cannot be proven.
	let paused = false;
	if (!simulation) {
		paused = true;
		try {
			const state = await tradingControlService.getPauseState();
			paused = Boolean(state && (state.paused === true || state.unavailable === true));
		} catch (error) {
			console.warn('[AlertSignalRouter] pause state unavailable (failing closed)', { message: error && error.message });
		}
	}
	return {
		expectedFingerprint: fingerprint,
		currentPrice: toPositiveNumber(enriched.current_price)
			|| toPositiveNumber(enriched.price_data && enriched.price_data.current_price),
		sentiment: typeof enriched.sentiment_score === 'number' ? enriched.sentiment_score : undefined,
		environment: binanceConfig && binanceConfig.environment,
		expectedEnvironment: binanceConfig && binanceConfig.environment,
		allowedSymbols: binanceConfig && binanceConfig.allowedSymbols,
		paused,
		superseded: fromOccurrence('superseded'),
		outcomeSuppressed: fromOccurrence('outcomeSuppressed'),
		portfolioWithinLimit: fromOccurrence('portfolioWithinLimit'),
		protectionSatisfied: fromOccurrence('protectionSatisfied'),
		filtersPass: fromOccurrence('filtersPass'),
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
async function routeAlertToOrder({ alert, parsed, requestId, signalId, signalOccurrence }) {
	if (!isEnabled()) {
		return { executed: false, reason: 'AUTO_TRADE_DISABLED' };
	}

	const config = getAutoTradeConfig();
	const binanceConfig = getConfig();
	if (!binanceConfig.enabled || !binanceConfig.configured) {
		return { executed: false, reason: 'BINANCE_TRADING_NOT_CONFIGURED' };
	}

	const intent = deriveOrderIntent({ alert, parsed, config });
	if (intent.skip) {
		return { executed: false, reason: intent.skip };
	}

	const { symbol, side, order } = intent;
	if (!config.dryRun && parsed.exchange !== 'BINANCE') {
		return { executed: false, reason: 'EXCHANGE_NOT_SUPPORTED' };
	}

	if (!binanceConfig.allowedSymbols.includes(symbol)) {
		return { executed: false, reason: 'SYMBOL_NOT_ALLOWED' };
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
	// actually submitted. Simulation short-circuits before any side effect.
	const fingerprint = buildExecutionFingerprint({ parsed, order, binanceConfig });
	if (executionGate.isGateEnabled()) {
		const gateArgs = {
			occurrence: signalOccurrence,
			policy: executionGate.getConfiguredPolicy(),
			fingerprint,
		};
		if (config.dryRun) {
			const simulation = executionGate.simulateExecution({
				...gateArgs,
				context: await buildExecutionContext({
					alert, parsed, order, binanceConfig,
					occurrence: signalOccurrence, fingerprint, simulation: true,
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
				occurrence: signalOccurrence, fingerprint,
			}),
			nowMs: Date.now(),
		});
		// A missing occurrence has no verified id of its own; still scope the
		// status to the request's occurrence id so operators can find the block.
		const requestOccurrenceId = typeof signalId === 'string' && signalId
			? signalId
			: (signalOccurrence && signalOccurrence.signalId);
		if (!decision.signalId && requestOccurrenceId) {
			executionGate.recordDecision(requestOccurrenceId, decision);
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
		const reservation = await reserveAutoTrade(signalId, fingerprint, {
			cooldownKey, cooldownMs: config.cooldownBars * TIMEFRAME_BAR_MS[timeframe],
		});
		if (reservation.state === 'unavailable') return { executed: false, reason: 'DURABLE_RESERVATION_UNAVAILABLE' };
		if (reservation.state === 'conflict') return { executed: false, reason: 'SIGNAL_ID_CONFLICT' };
		if (reservation.state === 'duplicate') return { executed: false, reason: 'SIGNAL_ALREADY_RESERVED' };
		if (reservation.state === 'cooldown') return { executed: false, reason: 'COOLDOWN_ACTIVE' };
		if (reservation.state !== 'reserved') return { executed: false, reason: 'DURABLE_RESERVATION_UNAVAILABLE' };

		if (executionGate.isGateEnabled()) {
			executionGate.recordLifecycle(signalId, 'reserved', { reservationId: reservation.id });
		}

		// The durable claim is committed before Binance work starts. The task is
		// tracked for shutdown; retries see the claim even after a process crash.
		const submission = (async () => {
			try {
				const result = await binanceOrderService.placeOrder(order, { idempotencyKey });
				await finishAutoTrade(reservation, 'submitted', { orderId: result?.order?.orderId });
				if (executionGate.isGateEnabled()) {
					executionGate.recordLifecycle(signalId, 'submitted', { orderId: result?.order?.orderId });
				}
				console.info('[AlertSignalRouter] live auto-trade submitted', { symbol, side, requestId, orderId: result?.order?.orderId });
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
			}
		})();
		trackBackgroundTask(submission);
		return { executed: false, reason: 'ORDER_PENDING', symbol, side, dryRun: false };
	}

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
			orderId: result && result.order ? result.order.orderId : null,
		});

		return {
			executed: true,
			symbol,
			side,
			dryRun: Boolean(result && result.dryRun),
			environment: result && result.environment,
			orderId: result && result.order ? result.order.orderId : null,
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
	},
};
