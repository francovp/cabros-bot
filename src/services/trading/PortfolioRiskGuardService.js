'use strict';

/**
 * Portfolio-level risk guardrails for auto-trade BUY orders (#1497).
 *
 * Evaluates concurrent open auto-trade positions, total open exposure (quote),
 * realized loss per UTC day (quote), and consecutive losing trades against
 * environment-only limits before durable order reservation.
 *
 * Exits (SELLs) are never blocked by these guardrails.
 * Daily-loss and loss-streak breaches auto-pause Binance trading via
 * TradingControlService (`auto_risk_limit`) and send one operator notification.
 * When any guardrail is configured and auto-trade is live, an unavailable or
 * unreadable trade ledger fails closed (`RISK_STATE_UNAVAILABLE`).
 */

const { tradeLedgerService } = require('./TradeLedgerService');
const { tradingControlService } = require('./TradingControlService');
const { matchFifo, toUnits, fromUnits } = require('./tradePnl');
const { notifyOperator: defaultNotifyOperator } = require('./autoTradeOutcomeRecorder');
const { adminSseService } = require('../sse/AdminSseService');

const AUTO_PAUSE_REASON = 'auto_risk_limit';
const QUOTE_DP = 8;

function readPositiveIntEnv(name) {
	const raw = process.env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return null;
	const parsed = Number(String(raw).trim());
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) return null;
	return parsed;
}

function readPositiveFloatEnv(name) {
	const raw = process.env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return null;
	const parsed = Number(String(raw).trim());
	if (!Number.isFinite(parsed) || parsed <= 0) return null;
	return parsed;
}

function getRiskGuardLimits() {
	return {
		maxOpenPositions: readPositiveIntEnv('AUTO_TRADE_MAX_OPEN_POSITIONS'),
		maxTotalExposure: readPositiveFloatEnv('AUTO_TRADE_MAX_TOTAL_EXPOSURE'),
		maxDailyLoss: readPositiveFloatEnv('AUTO_TRADE_MAX_DAILY_LOSS'),
		maxConsecutiveLosses: readPositiveIntEnv('AUTO_TRADE_MAX_CONSECUTIVE_LOSSES'),
	};
}

function hasAnyLimitConfigured(limits) {
	return limits.maxOpenPositions !== null
		|| limits.maxTotalExposure !== null
		|| limits.maxDailyLoss !== null
		|| limits.maxConsecutiveLosses !== null;
}

function unitsToNumber(units) {
	const str = fromUnits(units, QUOTE_DP);
	if (str === null) return 0;
	const parsed = Number(str);
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Compute portfolio risk utilization from normalized ledger fills.
 * Pure function (throws only if `matchFifo` receives mixed environments).
 */
function computePortfolioRiskMetrics({ fills = [], now } = {}) {
	const nowDate = now ? new Date(now) : new Date();
	const utcDay = Number.isNaN(nowDate.getTime())
		? new Date().toISOString().slice(0, 10)
		: nowDate.toISOString().slice(0, 10);

	const { roundTrips, openLots } = matchFifo(fills);

	const openQtyBySymbol = new Map();
	let totalExposureUnits = 0n;
	for (const lot of openLots) {
		if (lot.origin !== 'auto_trade') continue;
		const qty = toUnits(lot.qty) ?? 0n;
		if (qty <= 0n) continue;
		openQtyBySymbol.set(lot.symbol, (openQtyBySymbol.get(lot.symbol) || 0n) + qty);
		totalExposureUnits += toUnits(lot.cost) ?? 0n;
	}
	let openPositions = 0;
	for (const qty of openQtyBySymbol.values()) {
		if (qty > 0n) openPositions += 1;
	}

	let dailyNetPnlUnits = 0n;
	for (const trip of roundTrips) {
		if (typeof trip.exitAt === 'string' && trip.exitAt.slice(0, 10) === utcDay) {
			dailyNetPnlUnits += toUnits(trip.realizedPnl) ?? 0n;
		}
	}
	const dailyRealizedLossUnits = dailyNetPnlUnits < 0n ? -dailyNetPnlUnits : 0n;

	const sortedTrips = [...roundTrips].sort((a, b) => {
		const aMs = Date.parse(a.exitAt || 0) || 0;
		const bMs = Date.parse(b.exitAt || 0) || 0;
		return aMs - bMs;
	});
	let consecutiveLosses = 0;
	for (let i = sortedTrips.length - 1; i >= 0; i -= 1) {
		const pnl = toUnits(sortedTrips[i].realizedPnl) ?? 0n;
		if (pnl < 0n) {
			consecutiveLosses += 1;
		} else {
			break;
		}
	}

	return {
		openPositions,
		openSymbols: [...openQtyBySymbol.keys()].filter((sym) => (openQtyBySymbol.get(sym) || 0n) > 0n),
		totalExposureQuote: unitsToNumber(totalExposureUnits),
		dailyRealizedLossQuote: unitsToNumber(dailyRealizedLossUnits),
		consecutiveLosses,
		utcDay,
	};
}

function createPortfolioRiskGuardService({
	tradeLedger = tradeLedgerService,
	tradingControl = tradingControlService,
	notifyOperator = defaultNotifyOperator,
	sseService = adminSseService,
	log = console,
} = {}) {
	const state = {
		ledgerAvailable: null,
		utilization: {
			openPositions: null,
			totalExposureQuote: null,
			dailyRealizedLossQuote: null,
			consecutiveLosses: null,
			utcDay: new Date().toISOString().slice(0, 10),
		},
		lastEvaluatedAt: null,
		lastTriggeredGuard: null,
		autoPausedAt: null,
	};

	async function handleAutoPause({ reason, environment, metrics, limits }) {
		let alreadyPaused = false;
		try {
			const current = await tradingControl.getPauseState();
			alreadyPaused = Boolean(current && current.paused);
		} catch (error) {
			log.warn?.('[PortfolioRiskGuardService] getPauseState failed (fail-open):', error?.message || error);
		}

		try {
			await tradingControl.pause({
				actor: AUTO_PAUSE_REASON,
				reason: AUTO_PAUSE_REASON,
			});
			state.autoPausedAt = new Date().toISOString();
		} catch (error) {
			log.warn?.('[PortfolioRiskGuardService] tradingControl.pause failed (fail-open):', error?.message || error);
			return;
		}

		if (!alreadyPaused) {
			const detail = reason === 'DAILY_LOSS_LIMIT_REACHED'
				? `Daily realized loss ${metrics.dailyRealizedLossQuote} >= ${limits.maxDailyLoss} (${metrics.utcDay} UTC)`
				: `Consecutive losing trades ${metrics.consecutiveLosses} >= ${limits.maxConsecutiveLosses}`;
			const message = [
				`🛑 Auto-trade PAUSED (${AUTO_PAUSE_REASON})`,
				`Reason: ${reason}`,
				detail,
				`Environment: ${environment}`,
				'Resume manually via POST /api/trading/binance/resume',
			].join('\n');

			try {
				await notifyOperator(message);
			} catch (error) {
				log.warn?.('[PortfolioRiskGuardService] operator notification failed (fail-open):', error?.message || error);
			}

			try {
				const sanitizedMetrics = metrics && typeof metrics === 'object' ? {
					openPositions: metrics.openPositions ?? null,
					openSymbols: Array.isArray(metrics.openSymbols) ? [...metrics.openSymbols] : [],
					totalExposureQuote: metrics.totalExposureQuote ?? null,
					dailyRealizedLossQuote: metrics.dailyRealizedLossQuote ?? null,
					consecutiveLosses: metrics.consecutiveLosses ?? null,
					utcDay: metrics.utcDay ?? null,
				} : null;
				sseService?.broadcast?.('trading-auto-paused', {
					reason,
					pauseReason: AUTO_PAUSE_REASON,
					environment,
					metrics: sanitizedMetrics,
					timestamp: new Date().toISOString(),
				});
			} catch {
				// Fail-open
			}
		}
	}

	async function readMetrics({ environment, now } = {}) {
		if (!tradeLedger || typeof tradeLedger.isEnabled !== 'function' || !tradeLedger.isEnabled()
			|| typeof tradeLedger.isConfigured !== 'function' || !tradeLedger.isConfigured()) {
			state.ledgerAvailable = false;
			state.lastEvaluatedAt = new Date().toISOString();
			return { available: false, metrics: null };
		}

		try {
			const result = await tradeLedger.listFills({ environment });
			if (result && result.scanTruncated === true) {
				log.warn?.('[PortfolioRiskGuardService] trade ledger scan truncated; failing closed for risk state');
				state.ledgerAvailable = false;
				state.lastEvaluatedAt = new Date().toISOString();
				return { available: false, metrics: null, scanTruncated: true };
			}
			const fills = Array.isArray(result?.fills) ? result.fills : [];
			const metrics = computePortfolioRiskMetrics({ fills, now });
			state.ledgerAvailable = true;
			state.utilization = metrics;
			state.lastEvaluatedAt = new Date().toISOString();
			return { available: true, metrics };
		} catch (error) {
			log.warn?.('[PortfolioRiskGuardService] trade ledger read failed:', error?.message || error);
			state.ledgerAvailable = false;
			state.lastEvaluatedAt = new Date().toISOString();
			return { available: false, metrics: null };
		}
	}

	async function evaluateBuyGuardrails({ environment = 'testnet', orderNotional = 0, dryRun = true, now } = {}) {
		const limits = getRiskGuardLimits();
		if (!hasAnyLimitConfigured(limits)) {
			return { allowed: true, configured: false };
		}

		const { available, metrics } = await readMetrics({ environment, now });
		if (!available || !metrics) {
			if (!dryRun) {
				state.lastTriggeredGuard = 'RISK_STATE_UNAVAILABLE';
				return { allowed: false, reason: 'RISK_STATE_UNAVAILABLE' };
			}
			return { allowed: true, reason: 'RISK_STATE_UNAVAILABLE_DRY_RUN' };
		}

		if (limits.maxDailyLoss !== null && metrics.dailyRealizedLossQuote >= limits.maxDailyLoss) {
			state.lastTriggeredGuard = 'DAILY_LOSS_LIMIT_REACHED';
			if (!dryRun) {
				await handleAutoPause({ reason: 'DAILY_LOSS_LIMIT_REACHED', environment, metrics, limits });
			}
			return { allowed: false, reason: 'DAILY_LOSS_LIMIT_REACHED', metrics, limits };
		}

		if (limits.maxConsecutiveLosses !== null && metrics.consecutiveLosses >= limits.maxConsecutiveLosses) {
			state.lastTriggeredGuard = 'LOSS_STREAK_LIMIT_REACHED';
			if (!dryRun) {
				await handleAutoPause({ reason: 'LOSS_STREAK_LIMIT_REACHED', environment, metrics, limits });
			}
			return { allowed: false, reason: 'LOSS_STREAK_LIMIT_REACHED', metrics, limits };
		}

		if (limits.maxOpenPositions !== null && metrics.openPositions >= limits.maxOpenPositions) {
			state.lastTriggeredGuard = 'MAX_OPEN_POSITIONS_REACHED';
			return { allowed: false, reason: 'MAX_OPEN_POSITIONS_REACHED', metrics, limits };
		}

		if (
			limits.maxTotalExposure !== null
			&& (
				metrics.totalExposureQuote >= limits.maxTotalExposure
				|| (Number.isFinite(orderNotional) && orderNotional > 0 && metrics.totalExposureQuote + orderNotional > limits.maxTotalExposure)
			)
		) {
			state.lastTriggeredGuard = 'MAX_EXPOSURE_REACHED';
			return { allowed: false, reason: 'MAX_EXPOSURE_REACHED', metrics, limits };
		}

		return { allowed: true, metrics, limits };
	}

	async function refreshStatus({ environment = 'testnet', now } = {}) {
		const limits = getRiskGuardLimits();
		if (!tradeLedger || !tradeLedger.isEnabled?.() || !tradeLedger.isConfigured?.()) {
			state.ledgerAvailable = false;
			state.utilization = {
				...state.utilization,
				utcDay: (now ? new Date(now) : new Date()).toISOString().slice(0, 10),
			};
			return getStatus();
		}
		if (hasAnyLimitConfigured(limits) || tradeLedger.isEnabled()) {
			await readMetrics({ environment, now });
		}
		return getStatus();
	}

	function getStatus() {
		const limits = getRiskGuardLimits();
		return {
			configured: hasAnyLimitConfigured(limits),
			ledgerAvailable: state.ledgerAvailable,
			limits,
			utilization: {
				...state.utilization,
			},
			lastEvaluatedAt: state.lastEvaluatedAt,
			lastTriggeredGuard: state.lastTriggeredGuard,
			autoPausedAt: state.autoPausedAt,
		};
	}

	function __resetForTesting() {
		state.ledgerAvailable = null;
		state.utilization = {
			openPositions: null,
			totalExposureQuote: null,
			dailyRealizedLossQuote: null,
			consecutiveLosses: null,
			utcDay: new Date().toISOString().slice(0, 10),
		};
		state.lastEvaluatedAt = null;
		state.lastTriggeredGuard = null;
		state.autoPausedAt = null;
	}

	return {
		evaluateBuyGuardrails,
		refreshStatus,
		getStatus,
		__resetForTesting,
	};
}

const portfolioRiskGuardService = createPortfolioRiskGuardService();

module.exports = {
	AUTO_PAUSE_REASON,
	computePortfolioRiskMetrics,
	createPortfolioRiskGuardService,
	getRiskGuardLimits,
	portfolioRiskGuardService,
};
