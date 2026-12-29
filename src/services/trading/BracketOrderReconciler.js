'use strict';

/**
 * Background reconciler for non-terminal Binance Spot BRACKET_LIMIT (OTOCO) orders (#1646).
 *
 * Read-only against Binance: never submits, cancels, or modifies orders.
 * Reuses `binanceOrderService.getOrders()` (reconciling mode, never `mode=observation`)
 * to fetch exchange truth (`getOCO` + `hydrateOrderListReports`), persist updated
 * sanitized state into `binanceBracketOrders`, and idempotently record any newly
 * executed entry/exit fills into `tradeFills`.
 *
 * Strictly opt-in and environment-only (excluded from Firebase Remote Config):
 *   ENABLE_BRACKET_AUTO_RECONCILE=true
 *   ENABLE_BINANCE_TRADING=true
 */

const {
	binanceOrderService,
	bracketOrderStorageService: defaultBracketOrderStorageService,
	getConfig: defaultGetBinanceConfig,
} = require('./BinanceOrderService');
const { isTerminalOrderList } = require('./BinanceBracketOrderStorageService');
const { tradeLedgerService: defaultTradeLedgerService } = require('./TradeLedgerService');
const { portfolioRiskGuardService: defaultPortfolioRiskGuardService } = require('./PortfolioRiskGuardService');
const { toUnits } = require('./tradePnl');
const { TIMEFRAME_BAR_MS } = require('../alerts/signalRepeatCooldown');
const { resolveStartupJitterMs, applyStartupJitter } = require('../../lib/startupJitter');
const { isPreviewEnvironment } = require('../../lib/deploymentEnvironment');
const { adminSseService } = require('../sse/AdminSseService');

const STALE_ENTRY_TTL_CANCEL_REASON = 'STALE_ENTRY_TTL_EXPIRED';
const CANCEL_RECONCILE_STATES = Object.freeze({
	PENDING_CONFIRMATION: 'PENDING_CONFIRMATION',
	AMBIGUOUS: 'AMBIGUOUS',
	CONFIRMED: 'CONFIRMED',
	NOT_CANCELLED: 'NOT_CANCELLED',
});
const CANCELLED_ORDER_STATUSES = new Set(['CANCELED', 'EXPIRED', 'EXPIRED_IN_MATCH']);
const DEFINITIVE_CANCEL_NON_AMBIGUOUS_CODES = new Set([
	'CANCEL_RESTRICTIONS_NOT_MET',
	'ORDER_NOT_FOUND',
	'BINANCE_REQUEST_REJECTED',
	'INVALID_ORDER_REQUEST',
	'FEATURE_DISABLED',
	'BINANCE_TRADING_UNAVAILABLE',
	'BINANCE_CLIENT_UNAVAILABLE',
]);
const DEFAULT_ENTRY_TTL_BARS = 0;
const MAX_ENTRY_TTL_BARS = 100;
const DEFAULT_ENTRY_TTL_MS = 0;
const MAX_ENTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const DEFAULT_INTERVAL_MS = 60 * 1000;
const MIN_INTERVAL_MS = 10 * 1000;
const MAX_INTERVAL_MS = 60 * 60 * 1000;

const DEFAULT_BATCH_SIZE = 5;
const MIN_BATCH_SIZE = 1;
const MAX_BATCH_SIZE = 25;

const DEFAULT_SWEEP_TIMEOUT_MS = 15 * 1000;
const MIN_SWEEP_TIMEOUT_MS = 1000;
const MAX_SWEEP_TIMEOUT_MS = 60 * 1000;

const DEFAULT_STARTUP_JITTER_MS = 5000;

function parseBoundedIntEnv(name, defaultValue, min, max) {
	const raw = process.env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
	const parsed = Number(String(raw).trim());
	if (!Number.isSafeInteger(parsed)) return defaultValue;
	return Math.max(min, Math.min(max, parsed));
}

function isEnabled(env = process.env) {
	const targetEnv = env && typeof env === 'object' ? env : {};
	if (isPreviewEnvironment(targetEnv)) return false;
	return targetEnv.ENABLE_BRACKET_AUTO_RECONCILE === 'true'
		&& targetEnv.ENABLE_BINANCE_TRADING === 'true';
}

function getReconcilerSettings(env = process.env) {
	return {
		enabled: isEnabled(env),
		intervalMs: parseBoundedIntEnv('BRACKET_AUTO_RECONCILE_INTERVAL_MS', DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS),
		batchSize: parseBoundedIntEnv('BRACKET_AUTO_RECONCILE_BATCH_SIZE', DEFAULT_BATCH_SIZE, MIN_BATCH_SIZE, MAX_BATCH_SIZE),
		sweepTimeoutMs: parseBoundedIntEnv('BRACKET_AUTO_RECONCILE_TIMEOUT_MS', DEFAULT_SWEEP_TIMEOUT_MS, MIN_SWEEP_TIMEOUT_MS, MAX_SWEEP_TIMEOUT_MS),
		startupJitterMs: resolveStartupJitterMs({
			envVar: 'BRACKET_AUTO_RECONCILE_STARTUP_JITTER_MS',
			defaultValue: DEFAULT_STARTUP_JITTER_MS,
		}),
	};
}

function hasReportFills(report) {
	if (!report || typeof report !== 'object') return false;
	if (Array.isArray(report.fills) && report.fills.length > 0) return true;
	const executedQty = Number(report.executedQty);
	return Number.isFinite(executedQty) && executedQty > 0;
}

function hasAnyOrderListFills(orderList) {
	const reports = Array.isArray(orderList?.orderReports) ? orderList.orderReports : [];
	return reports.some((report) => {
		if (hasReportFills(report)) return true;
		const executedUnits = toUnits(report?.executedQty);
		return executedUnits !== null && executedUnits > 0n;
	});
}

function sanitizeErrorCode(error, fallback = 'cancel_failed') {
	const raw = error?.code || error?.message || fallback;
	return String(raw).trim().slice(0, 80) || fallback;
}

function resolveWorkingEntryReport(orderList, record) {
	const reports = Array.isArray(orderList?.orderReports) ? orderList.orderReports : [];
	const expectedOrderId = record?.cancelReconciliation?.workingOrderId ?? null;
	const expectedClientOrderId = record?.cancelReconciliation?.workingClientOrderId || null;
	if (expectedOrderId !== null || expectedClientOrderId) {
		const matched = reports.find((report) => (
			(expectedOrderId !== null && report?.orderId !== undefined && report?.orderId !== null && String(report.orderId) === String(expectedOrderId))
			|| (expectedClientOrderId && typeof report?.clientOrderId === 'string' && report.clientOrderId === expectedClientOrderId)
		)) || null;
		if (matched) return matched;
	}
	const entrySide = String(record?.request?.side || 'BUY').toUpperCase();
	const candidates = reports.filter((report) => (
		String(report?.type || '').toUpperCase() === 'LIMIT'
		&& String(report?.side || '').toUpperCase() === entrySide
	));
	return candidates.length === 1 ? candidates[0] : null;
}

/**
 * Returns true only when the authoritative order list is terminal, hydrated,
 * has zero fills across every report, and the working entry order is in a
 * cancelled/expired terminal state.
 */
function isConfirmedCancelledEntry(orderList, record) {
	if (!orderList || typeof orderList !== 'object') return false;
	if (orderList.reportReadUnavailable === true || orderList.reportReadMissing === true) return false;
	if (!isTerminalOrderList(orderList)) return false;
	const reports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
	if (reports.length === 0) return false;

	for (const report of reports) {
		if (hasReportFills(report)) return false;
		const executedUnits = toUnits(report?.executedQty);
		if (executedUnits === null || executedUnits > 0n) return false;
	}

	const workingReport = resolveWorkingEntryReport(orderList, record);
	if (!workingReport) return false;

	return CANCELLED_ORDER_STATUSES.has(String(workingReport?.status || '').toUpperCase());
}

/**
 * Returns true only when an order list provides authoritative evidence that
 * the working entry was NOT cancelled (observed fills or hydrated terminal
 * FILLED/REJECTED working report with valid executedQty).
 */
function isConfirmedNotCancelledEntry(orderList, record) {
	if (!orderList || typeof orderList !== 'object') return false;
	if (hasAnyOrderListFills(orderList)) return true;
	if (orderList.reportReadUnavailable === true || orderList.reportReadMissing === true) return false;
	const reports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
	if (reports.length === 0) return false;
	const workingReport = resolveWorkingEntryReport(orderList, record);
	if (!workingReport) return false;
	if (toUnits(workingReport?.executedQty) === null) return false;
	const status = String(workingReport?.status || '').toUpperCase();
	return status === 'FILLED' || status === 'REJECTED';
}

/**
 * Returns true only when hydration succeeded, every listed order has a report,
 * and every report either explicitly declares zero executedQty (with no fills)
 * or carries valid, unique, positive-priced fills matching executedQty with no
 * contradictory duplicate trade identities.
 */
function hasCompleteFillEvidence(orderList) {
	if (!orderList || typeof orderList !== 'object') return false;
	if (orderList.reportReadUnavailable === true || orderList.reportReadMissing === true) return false;
	const reports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
	if (reports.length === 0) return false;

	if (Array.isArray(orderList.orders) && orderList.orders.length > 0) {
		const reportedOrderIds = new Set();
		const reportedClientOrderIds = new Set();
		for (const report of reports) {
			if (!report || typeof report !== 'object') return false;
			if (report.orderId !== undefined && report.orderId !== null) {
				reportedOrderIds.add(String(report.orderId));
			}
			if (typeof report.clientOrderId === 'string' && report.clientOrderId.trim() !== '') {
				reportedClientOrderIds.add(report.clientOrderId.trim());
			}
		}
		for (const order of orderList.orders) {
			if (!order || typeof order !== 'object') return false;
			const hasOrderIdMatch = order.orderId !== undefined && order.orderId !== null
				&& reportedOrderIds.has(String(order.orderId));
			const hasClientOrderIdMatch = typeof order.clientOrderId === 'string'
				&& order.clientOrderId.trim() !== ''
				&& reportedClientOrderIds.has(order.clientOrderId.trim());
			if (!hasOrderIdMatch && !hasClientOrderIdMatch) return false;
		}
	}

	const defaultSymbol = typeof orderList.symbol === 'string' ? orderList.symbol.trim().toUpperCase() : '';
	const seenTrades = new Map();

	for (const report of reports) {
		if (!report || typeof report !== 'object') return false;
		const executedUnits = toUnits(report.executedQty);
		if (executedUnits === null || executedUnits < 0n) return false;
		if (executedUnits === 0n) {
			if (Array.isArray(report.fills) && report.fills.length > 0) return false;
			continue;
		}
		if (!Array.isArray(report.fills) || report.fills.length === 0) return false;
		const symbol = (typeof report.symbol === 'string' ? report.symbol.trim().toUpperCase() : '') || defaultSymbol;
		let reportFillUnits = 0n;
		for (const fill of report.fills) {
			if (!fill || typeof fill !== 'object') return false;
			const rawTradeId = fill.tradeId !== undefined && fill.tradeId !== null ? fill.tradeId : fill.id;
			const tradeId = rawTradeId !== undefined && rawTradeId !== null ? String(rawTradeId).trim() : '';
			if (!tradeId) return false;
			const qtyUnits = toUnits(fill.qty);
			const priceUnits = toUnits(fill.price);
			if (qtyUnits === null || qtyUnits <= 0n || priceUnits === null || priceUnits <= 0n) return false;

			const tradeKey = `${symbol}:${tradeId}`;
			const existingTrade = seenTrades.get(tradeKey);
			if (existingTrade) {
				if (existingTrade.qtyUnits !== qtyUnits || existingTrade.priceUnits !== priceUnits) {
					return false;
				}
				continue;
			}
			seenTrades.set(tradeKey, { qtyUnits, priceUnits });
			reportFillUnits += qtyUnits;
		}
		if (reportFillUnits !== executedUnits) return false;
	}
	return true;
}

function withAbortSignal(promise, signal, message = 'Bracket reconciliation aborted') {
	if (!signal) return promise;
	if (signal.aborted) {
		// Prevent unhandledRejection if caller passed an already-started promise.
		Promise.resolve(promise).catch(() => {});
		const error = new Error(message);
		error.name = 'AbortError';
		return Promise.reject(error);
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			const error = new Error(message);
			error.name = 'AbortError';
			reject(error);
		};
		signal.addEventListener('abort', onAbort, { once: true });
		Promise.resolve(promise).then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			},
		);
	});
}

function parseBoundedIntFromEnv(env, name, defaultValue, min, max) {
	const raw = env && typeof env === 'object' ? env[name] : undefined;
	if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
	const parsed = Number(String(raw).trim());
	if (!Number.isSafeInteger(parsed)) return defaultValue;
	return Math.max(min, Math.min(max, parsed));
}

function getEntryTtlConfig(env = process.env) {
	const targetEnv = env && typeof env === 'object' ? env : {};
	const ttlBars = parseBoundedIntFromEnv(targetEnv, 'AUTO_TRADE_ENTRY_TTL_BARS', DEFAULT_ENTRY_TTL_BARS, 0, MAX_ENTRY_TTL_BARS);
	const ttlMs = parseBoundedIntFromEnv(targetEnv, 'AUTO_TRADE_ENTRY_TTL_MS', DEFAULT_ENTRY_TTL_MS, 0, MAX_ENTRY_TTL_MS);
	return {
		enabled: ttlMs > 0 || ttlBars > 0,
		ttlBars,
		ttlMs,
	};
}

function resolveEntryTtlMs(timeframe, ttlConfig) {
	if (!ttlConfig || !ttlConfig.enabled) return 0;
	if (Number.isSafeInteger(ttlConfig.ttlMs) && ttlConfig.ttlMs > 0) return ttlConfig.ttlMs;
	const barMs = TIMEFRAME_BAR_MS[timeframe];
	if (Number.isSafeInteger(ttlConfig.ttlBars) && ttlConfig.ttlBars > 0 && Number.isFinite(barMs) && barMs > 0) {
		return ttlConfig.ttlBars * barMs;
	}
	return 0;
}

function parseTimestampMs(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
	if (value instanceof Date && Number.isFinite(value.getTime()) && value.getTime() > 0) return value.getTime();
	if (typeof value?.toMillis === 'function') {
		const ms = value.toMillis();
		return Number.isFinite(ms) && ms > 0 ? ms : null;
	}
	if (typeof value === 'string' && value.trim()) {
		const parsed = Date.parse(value.trim());
		return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
}

/**
 * Pure, fail-closed decision helper for stale unfilled GTC BRACKET_LIMIT entries (#1647).
 * Returns `{ cancel: true, expiresAtMs, reason: 'STALE_ENTRY_TTL_EXPIRED' }` only when:
 * - TTL policy is explicitly enabled,
 * - origin is 'auto_trade',
 * - order list is non-terminal and hydrated (`reportReadUnavailable !== true`),
 * - exactly one working LIMIT report matches the entry side and is `NEW` with zero fills,
 * - no report in the order list has positive executedQty or fills, and
 * - `nowMs >= expiresAtMs` from either stored `request.entryExpiresAt` or `createdAtMs + ttlMs`.
 */
function evaluateStaleEntryExpiry({ record, orderList, origin, nowMs, ttlConfig } = {}) {
	if (!ttlConfig || !ttlConfig.enabled) return { cancel: false, expiresAtMs: null, reason: 'ttl_disabled' };
	const resolvedOrigin = origin || record?.request?.origin || orderList?.origin || null;
	if (resolvedOrigin !== 'auto_trade') return { cancel: false, expiresAtMs: null, reason: 'not_auto_trade' };
	if (!orderList || typeof orderList !== 'object') return { cancel: false, expiresAtMs: null, reason: 'missing_order_list' };
	if (orderList.reportReadUnavailable === true) return { cancel: false, expiresAtMs: null, reason: 'reports_unavailable' };
	if (isTerminalOrderList(orderList)) return { cancel: false, expiresAtMs: null, reason: 'already_terminal' };

	const reports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
	if (reports.length === 0) return { cancel: false, expiresAtMs: null, reason: 'reports_missing' };

	for (const report of reports) {
		if (hasReportFills(report)) {
			return { cancel: false, expiresAtMs: null, reason: 'entry_or_leg_has_fills' };
		}
		const executedUnits = toUnits(report?.executedQty);
		if (executedUnits === null || executedUnits > 0n) {
			return { cancel: false, expiresAtMs: null, reason: 'executed_qty_unverified_or_nonzero' };
		}
	}

	const entrySide = String(record?.request?.side || 'BUY').toUpperCase();
	const workingCandidates = reports.filter((report) => (
		String(report?.type || '').toUpperCase() === 'LIMIT'
		&& String(report?.side || '').toUpperCase() === entrySide
	));
	if (workingCandidates.length !== 1) {
		return { cancel: false, expiresAtMs: null, reason: 'working_order_ambiguous' };
	}

	const workingOrder = workingCandidates[0];
	const workingStatus = String(workingOrder?.status || '').toUpperCase();
	if (workingStatus !== 'NEW') {
		return { cancel: false, expiresAtMs: null, reason: `working_status_${workingStatus.toLowerCase() || 'unknown'}` };
	}

	const explicitExpiresAtMs = parseTimestampMs(record?.request?.entryExpiresAt);
	let expiresAtMs = explicitExpiresAtMs;
	if (expiresAtMs === null) {
		const ttlMs = resolveEntryTtlMs(record?.request?.signalTimeframe, ttlConfig);
		const createdAtMs = parseTimestampMs(record?.createdAtMs)
			?? parseTimestampMs(workingOrder?.time)
			?? parseTimestampMs(orderList?.transactionTime);
		if (ttlMs > 0 && createdAtMs !== null) {
			expiresAtMs = createdAtMs + ttlMs;
		}
	}
	if (expiresAtMs === null || !Number.isFinite(nowMs)) {
		return { cancel: false, expiresAtMs: null, reason: 'expiry_unavailable' };
	}
	if (nowMs < expiresAtMs) {
		return { cancel: false, expiresAtMs, reason: 'not_expired' };
	}
	return {
		cancel: true,
		expiresAtMs,
		reason: STALE_ENTRY_TTL_CANCEL_REASON,
		workingOrder: {
			orderId: workingOrder.orderId ?? null,
			clientOrderId: workingOrder.clientOrderId || null,
		},
	};
}

function createBracketOrderReconciler({
	orderService = binanceOrderService,
	bracketStorage = defaultBracketOrderStorageService,
	tradeLedger = defaultTradeLedgerService,
	portfolioRiskGuard = defaultPortfolioRiskGuardService,
	getBinanceConfig = defaultGetBinanceConfig,
	onStaleEntryCancelled = null,
	sseService = adminSseService,
	now = Date.now,
	log = console,
} = {}) {
	let timer = null;
	let running = false;
	let shuttingDown = false;
	let activeAbortController = null;
	let inFlightSweep = null;
	const inFlightOps = new Set();
	let rotationCursor = null;
	let rotationCursorDoc = null;

	function trackOperation(promise) {
		const wrapped = Promise.resolve(promise)
			.catch(() => {})
			.finally(() => {
				inFlightOps.delete(wrapped);
			});
		inFlightOps.add(wrapped);
		return promise;
	}

	const stats = {
		sweepsRun: 0,
		ordersChecked: 0,
		ordersTransitionedTerminal: 0,
		ordersExpiredCancelled: 0,
		ordersExpiredCancelPending: 0,
		fillsWritten: 0,
		fillsDuplicate: 0,
		fillsFailed: 0,
		errors: 0,
		lastSweepAt: null,
		lastSweepDurationMs: null,
		lastError: null,
	};

	function getStatus() {
		const settings = getReconcilerSettings();
		const entryTtl = getEntryTtlConfig();
		return {
			enabled: settings.enabled,
			running,
			entryTtlEnabled: entryTtl.enabled,
			intervalMs: settings.intervalMs,
			batchSize: settings.batchSize,
			sweepTimeoutMs: settings.sweepTimeoutMs,
			rotationCursor,
			...stats,
		};
	}

	async function runSweep({ signal, currentTime = now() } = {}) {
		const settings = getReconcilerSettings();
		const summary = {
			skipped: false,
			reason: null,
			environment: null,
			checked: 0,
			terminal: 0,
			expiredCancelled: 0,
			expiredCancelPending: 0,
			fillsWritten: 0,
			fillsDuplicate: 0,
			fillsFailed: 0,
			errors: 0,
		};

		if (!settings.enabled) {
			summary.skipped = true;
			summary.reason = 'disabled';
			return summary;
		}
		if (signal?.aborted) {
			summary.skipped = true;
			summary.reason = 'aborted';
			return summary;
		}
		if (inFlightOps.size > 0) {
			summary.skipped = true;
			summary.reason = 'previous_operation_pending';
			return summary;
		}

		let config;
		try {
			config = getBinanceConfig();
		} catch (error) {
			summary.skipped = true;
			summary.reason = 'config_unavailable';
			stats.errors += 1;
			stats.lastError = String(error?.code || error?.message || 'config_unavailable').slice(0, 120);
			log.warn?.('[BracketOrderReconciler] Binance config unavailable (fail-open):', stats.lastError);
			return summary;
		}

		if (!config || !config.enabled || !config.environment) {
			summary.skipped = true;
			summary.reason = 'trading_disabled';
			return summary;
		}

		summary.environment = config.environment;
		const sweepStartedAt = now();
		const sweepController = new AbortController();
		const sweepTimer = setTimeout(() => sweepController.abort(), settings.sweepTimeoutMs);
		if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

		const onParentAbort = () => sweepController.abort();
		if (signal) {
			if (signal.aborted) sweepController.abort();
			else signal.addEventListener('abort', onParentAbort, { once: true });
		}

		let shouldRefreshRiskGuard = false;

		try {
			if (typeof bracketStorage?.listNonTerminalOrderLists !== 'function') {
				summary.skipped = true;
				summary.reason = 'storage_unavailable';
				return summary;
			}

			const { orders = [], nextCursor = null, nextCursorId = null } = await withAbortSignal(
				trackOperation(bracketStorage.listNonTerminalOrderLists({
					environment: config.environment,
					limit: settings.batchSize,
					afterDoc: rotationCursorDoc,
					afterId: rotationCursor,
				})),
				sweepController.signal,
				'Bracket reconciliation list aborted',
			);

			const ledgerEnabled = Boolean(tradeLedger && typeof tradeLedger.isEnabled === 'function' && tradeLedger.isEnabled());
			const ledgerConfigured = Boolean(tradeLedger && typeof tradeLedger.isConfigured === 'function' && tradeLedger.isConfigured());
			const canPersistFillState = typeof bracketStorage?.setReconciliationFillState === 'function';
			const canPersistCancelState = typeof bracketStorage?.setReconciliationCancelState === 'function';
			const entryTtlConfig = getEntryTtlConfig();

			async function persistCancelState({ listClientOrderId, pendingCancelReconcile, cancelReconciliation }) {
				if (!canPersistCancelState || !listClientOrderId) return;
				try {
					await withAbortSignal(
						trackOperation(bracketStorage.setReconciliationCancelState({
							environment: config.environment,
							listClientOrderId,
							pendingCancelReconcile,
							cancelReconciliation,
						})),
						sweepController.signal,
						'Bracket reconciliation cancel-state update aborted',
					);
				} catch (stateError) {
					if (stateError?.name === 'AbortError' && sweepController.signal.aborted) throw stateError;
					log.warn?.('[BracketOrderReconciler] pendingCancelReconcile update failed (fail-open):', stateError?.message || stateError);
				}
			}

			async function finalizeConfirmedStaleCancel({
				record,
				result,
				symbol,
				orderListId,
				listClientOrderId,
				orderList,
				workingOrderId,
				workingClientOrderId,
				expiresAtMs,
				baseMeta,
			}) {
				const alreadyConfirmed = record?.cancelReconciliation?.state === CANCEL_RECONCILE_STATES.CONFIRMED
					|| (record?.cancelReason === STALE_ENTRY_TTL_CANCEL_REASON && Boolean(record?.cancelledAt));
				if (alreadyConfirmed) {
					await persistCancelState({
						listClientOrderId,
						pendingCancelReconcile: false,
						cancelReconciliation: {
							...(baseMeta || record?.cancelReconciliation || {}),
							state: CANCEL_RECONCILE_STATES.CONFIRMED,
							resolvedAt: record?.cancelReconciliation?.resolvedAt || new Date(currentTime).toISOString(),
						},
					});
					return;
				}
				const resolvedAtIso = new Date(currentTime).toISOString();
				const confirmedMeta = {
					...(baseMeta || record?.cancelReconciliation || {}),
					state: CANCEL_RECONCILE_STATES.CONFIRMED,
					workingOrderId: workingOrderId ?? baseMeta?.workingOrderId ?? record?.cancelReconciliation?.workingOrderId ?? null,
					workingClientOrderId: workingClientOrderId || baseMeta?.workingClientOrderId || record?.cancelReconciliation?.workingClientOrderId || null,
					expiresAtMs: expiresAtMs ?? baseMeta?.expiresAtMs ?? record?.cancelReconciliation?.expiresAtMs ?? null,
					reason: STALE_ENTRY_TTL_CANCEL_REASON,
					resolvedAt: resolvedAtIso,
					notifiedAt: resolvedAtIso,
				};
				summary.expiredCancelled += 1;
				stats.ordersExpiredCancelled += 1;
				shouldRefreshRiskGuard = true;
				if (typeof bracketStorage?.recordOrderList === 'function') {
					try {
						await withAbortSignal(
							trackOperation(bracketStorage.recordOrderList({
								environment: config.environment,
								symbol,
								request: result.request || record?.request || undefined,
								orderList,
								cancelReason: STALE_ENTRY_TTL_CANCEL_REASON,
								cancelledAt: new Date(currentTime),
								pendingCancelReconcile: false,
								cancelReconciliation: confirmedMeta,
							})),
							sweepController.signal,
							'Bracket stale-entry cancellation record aborted',
						);
					} catch (persistError) {
						if (persistError?.name === 'AbortError' && sweepController.signal.aborted) throw persistError;
						log.warn?.('[BracketOrderReconciler] failed to persist stale-entry cancelReason (fail-open):', persistError?.message || persistError);
					}
				} else {
					await persistCancelState({
						listClientOrderId,
						pendingCancelReconcile: false,
						cancelReconciliation: confirmedMeta,
					});
				}
				log.info?.('[BracketOrderReconciler] cancelled stale unfilled entry', {
					symbol,
					orderListId: orderListId ?? null,
					orderId: confirmedMeta.workingOrderId,
					reason: STALE_ENTRY_TTL_CANCEL_REASON,
					expiresAt: confirmedMeta.expiresAtMs ? new Date(confirmedMeta.expiresAtMs).toISOString() : null,
				});
				if (typeof onStaleEntryCancelled === 'function') {
					try {
						await Promise.resolve(onStaleEntryCancelled({
							environment: config.environment,
							symbol,
							orderListId: orderListId ?? null,
							listClientOrderId: listClientOrderId || null,
							orderId: confirmedMeta.workingOrderId,
							expiresAtMs: confirmedMeta.expiresAtMs,
							reason: STALE_ENTRY_TTL_CANCEL_REASON,
							orderList,
						}));
					} catch (notifyError) {
						log.warn?.('[BracketOrderReconciler] stale-entry cancel notification failed (fail-open):', notifyError?.message || notifyError);
					}
				}
			}

			let attemptedCount = 0;
			let lastAttemptedRecord = null;
			let stoppedEarly = false;

			for (const record of orders) {
				if (sweepController.signal.aborted) {
					stoppedEarly = true;
					break;
				}
				const symbol = String(record?.symbol || record?.orderList?.symbol || '').toUpperCase();
				const listClientOrderId = record?.listClientOrderId || record?.orderList?.listClientOrderId || undefined;
				const orderListId = record?.orderListId ?? record?.orderList?.orderListId ?? undefined;
				const previousStatus = String(record?.status || record?.orderList?.listOrderStatus || record?.orderList?.listStatusType || '').toUpperCase() || null;
				attemptedCount += 1;
				lastAttemptedRecord = record;
				if (!symbol || (listClientOrderId === undefined && orderListId === undefined)) {
					continue;
				}

				summary.checked += 1;
				stats.ordersChecked += 1;

				try {
					if (ledgerEnabled && ledgerConfigured && canPersistFillState && listClientOrderId) {
						// Mark pending BEFORE getOrders() writes ALL_DONE so even a mid-sweep crash
						// or transient ledger failure keeps terminal orders eligible until fills persist.
						try {
							await withAbortSignal(
								trackOperation(bracketStorage.setReconciliationFillState({
									environment: config.environment,
									listClientOrderId,
									pendingFillReconcile: true,
								})),
								sweepController.signal,
								'Bracket reconciliation pending-fill mark aborted',
							);
						} catch (stateError) {
							if (stateError?.name === 'AbortError' && sweepController.signal.aborted) throw stateError;
							summary.errors += 1;
							stats.errors += 1;
							stats.lastError = String(stateError?.code || stateError?.message || 'pending_mark_failed').slice(0, 120);
							log.warn?.('[BracketOrderReconciler] pendingFillReconcile mark failed; skipping order to preserve eligibility:', stats.lastError);
							continue;
						}
					}

					if (sweepController.signal.aborted) {
						stoppedEarly = true;
						break;
					}

					const query = {
						symbol,
						...(orderListId !== undefined && orderListId !== null
							? { orderListId }
							: { listClientOrderId }),
					};
					const result = await withAbortSignal(
						trackOperation(orderService.getOrders(query)),
						sweepController.signal,
						'Bracket reconciliation lookup aborted',
					);
					let orderList = result?.orderList;
					if (!orderList) continue;

					let terminal = isTerminalOrderList(orderList);
					// Require explicit auto_trade provenance for automatic TTL cancellation so
					// manual orders submitted without an origin field are never cancelled.
					const explicitOrigin = result.origin || record?.request?.origin || null;
					const ledgerOrigin = explicitOrigin || 'auto_trade';
					const hasPendingCancel = record?.pendingCancelReconcile === true;

					if (hasPendingCancel) {
						// Read-only reconciliation for a previously acknowledged or ambiguous TTL
						// cancel. Never issue another cancelOrderIfNew request here.
						if (terminal) {
							if (isConfirmedCancelledEntry(orderList, record)) {
								await finalizeConfirmedStaleCancel({
									record,
									result,
									symbol,
									orderListId,
									listClientOrderId,
									orderList,
									workingOrderId: record?.cancelReconciliation?.workingOrderId ?? null,
									workingClientOrderId: record?.cancelReconciliation?.workingClientOrderId || null,
									expiresAtMs: record?.cancelReconciliation?.expiresAtMs ?? null,
									baseMeta: record?.cancelReconciliation || null,
								});
							} else if (isConfirmedNotCancelledEntry(orderList, record)) {
								const notCancelledMeta = {
									...(record?.cancelReconciliation || {}),
									state: CANCEL_RECONCILE_STATES.NOT_CANCELLED,
									resolvedAt: new Date(currentTime).toISOString(),
									reason: hasAnyOrderListFills(orderList) ? 'entry_or_leg_has_fills' : 'terminal_non_cancelled',
								};
								await persistCancelState({
									listClientOrderId,
									pendingCancelReconcile: false,
									cancelReconciliation: notCancelledMeta,
								});
							} else {
								// Terminal header without sufficient hydrated report evidence: keep
								// cancellation pending until authoritative reports confirm outcome.
								summary.expiredCancelPending += 1;
								stats.ordersExpiredCancelPending += 1;
							}
						} else if (hasAnyOrderListFills(orderList)) {
							const notCancelledMeta = {
								...(record?.cancelReconciliation || {}),
								state: CANCEL_RECONCILE_STATES.NOT_CANCELLED,
								resolvedAt: new Date(currentTime).toISOString(),
								reason: 'entry_or_leg_has_fills',
							};
							await persistCancelState({
								listClientOrderId,
								pendingCancelReconcile: false,
								cancelReconciliation: notCancelledMeta,
							});
						} else {
							summary.expiredCancelPending += 1;
							stats.ordersExpiredCancelPending += 1;
						}
					} else if (!terminal && entryTtlConfig.enabled && typeof orderService.cancelOrderIfNew === 'function') {
						const expiryDecision = evaluateStaleEntryExpiry({
							record,
							orderList,
							origin: explicitOrigin,
							nowMs: currentTime,
							ttlConfig: entryTtlConfig,
						});
						const workingOrderId = expiryDecision.workingOrder?.orderId ?? null;
						const workingClientOrderId = expiryDecision.workingOrder?.clientOrderId || null;
						if (expiryDecision.cancel && (workingOrderId !== null || workingClientOrderId !== null)) {
							try {
								const cancelAck = await withAbortSignal(
									trackOperation(orderService.cancelOrderIfNew({
										symbol,
										...(workingOrderId !== null
											? { orderId: workingOrderId }
											: { origClientOrderId: workingClientOrderId }),
									})),
									sweepController.signal,
									'Bracket stale-entry conditional cancellation aborted',
								);
								const attemptedAtIso = new Date(currentTime).toISOString();
								const pendingCancelMeta = {
									state: CANCEL_RECONCILE_STATES.PENDING_CONFIRMATION,
									workingOrderId,
									workingClientOrderId,
									ackStatus: cancelAck?.order?.status || null,
									acknowledgedAt: attemptedAtIso,
									attemptedAt: attemptedAtIso,
									expiresAtMs: expiryDecision.expiresAtMs,
									lastErrorCode: null,
									reason: STALE_ENTRY_TTL_CANCEL_REASON,
								};
								// Re-fetch authoritative order-list state after atomic ONLY_NEW cancellation.
								let refreshFailed = false;
								let refreshMissing = false;
								try {
									const refreshed = await withAbortSignal(
										trackOperation(orderService.getOrders(query)),
										sweepController.signal,
										'Bracket post-cancel reconciliation lookup aborted',
									);
									if (refreshed?.orderList) {
										orderList = refreshed.orderList;
									} else {
										refreshMissing = true;
										pendingCancelMeta.lastErrorCode = 'ORDER_LIST_MISSING';
									}
								} catch (refreshError) {
									if (refreshError?.name === 'AbortError' && sweepController.signal.aborted) throw refreshError;
									refreshFailed = true;
									pendingCancelMeta.lastErrorCode = sanitizeErrorCode(refreshError, 'refresh_failed');
									log.warn?.('[BracketOrderReconciler] post-cancel reconciliation lookup failed (keeping pending):', refreshError?.message || refreshError);
								}
								terminal = isTerminalOrderList(orderList);
								if (!refreshFailed && !refreshMissing && isConfirmedCancelledEntry(orderList, { ...record, cancelReconciliation: pendingCancelMeta })) {
									await finalizeConfirmedStaleCancel({
										record,
										result,
										symbol,
										orderListId,
										listClientOrderId,
										orderList,
										workingOrderId,
										workingClientOrderId,
										expiresAtMs: expiryDecision.expiresAtMs,
										baseMeta: pendingCancelMeta,
									});
								} else if (!refreshFailed && !refreshMissing && hasAnyOrderListFills(orderList)) {
									// Authoritative order list shows fills despite cancel acknowledgment;
									// do not record a stale-entry cancellation or suppress fill reconciliation.
									await persistCancelState({
										listClientOrderId,
										pendingCancelReconcile: false,
										cancelReconciliation: {
											...pendingCancelMeta,
											state: CANCEL_RECONCILE_STATES.NOT_CANCELLED,
											resolvedAt: attemptedAtIso,
											reason: 'entry_or_leg_has_fills',
										},
									});
								} else {
									summary.expiredCancelPending += 1;
									stats.ordersExpiredCancelPending += 1;
									await persistCancelState({
										listClientOrderId,
										pendingCancelReconcile: true,
										cancelReconciliation: pendingCancelMeta,
									});
									log.info?.('[BracketOrderReconciler] stale-entry cancel acknowledged; awaiting authoritative reconciliation', {
										symbol,
										orderListId: orderListId ?? null,
										orderId: workingOrderId,
										refreshFailed,
										refreshMissing,
										terminal,
										lastErrorCode: pendingCancelMeta.lastErrorCode,
									});
								}
							} catch (cancelError) {
								if (cancelError?.name === 'AbortError' && sweepController.signal.aborted) {
									stoppedEarly = true;
									break;
								}
								const code = cancelError?.code || null;
								if (code === 'CANCEL_RESTRICTIONS_NOT_MET' || code === 'ORDER_NOT_FOUND') {
									// Entry transitioned out of NEW between lookup and cancel (e.g. filled
									// concurrently). Reconcile fresh exchange truth so fills are recorded
									// and protective TP/SL legs remain untouched.
									log.info?.('[BracketOrderReconciler] conditional ONLY_NEW cancel skipped; reconciling current order state', {
										symbol,
										orderListId: orderListId ?? null,
										orderId: workingOrderId,
										code,
									});
									try {
										const refreshed = await withAbortSignal(
											trackOperation(orderService.getOrders(query)),
											sweepController.signal,
											'Bracket cancel-rejected reconciliation lookup aborted',
										);
										if (refreshed?.orderList) {
											orderList = refreshed.orderList;
										}
										terminal = isTerminalOrderList(orderList);
									} catch (refreshError) {
										if (refreshError?.name === 'AbortError' && sweepController.signal.aborted) throw refreshError;
										summary.errors += 1;
										stats.errors += 1;
										stats.lastError = String(refreshError?.code || refreshError?.message || 'reconcile_after_reject_failed').slice(0, 120);
										log.warn?.('[BracketOrderReconciler] reconcile after ONLY_NEW reject failed (fail-open):', stats.lastError);
									}
								} else if (DEFINITIVE_CANCEL_NON_AMBIGUOUS_CODES.has(code)) {
									summary.errors += 1;
									stats.errors += 1;
									stats.lastError = String(code || cancelError?.message || 'cancel_failed').slice(0, 120);
									log.warn?.('[BracketOrderReconciler] stale-entry conditional cancel failed (fail-open):', {
										symbol,
										code,
										message: String(cancelError?.message || cancelError).slice(0, 120),
									});
								} else {
									// Ambiguous transport/timeout failure: keep pending until exchange truth
									// resolves it without repeating cancelOrderIfNew blindly.
									const ambiguousCode = sanitizeErrorCode(cancelError, 'cancel_ambiguous');
									summary.errors += 1;
									stats.errors += 1;
									summary.expiredCancelPending += 1;
									stats.ordersExpiredCancelPending += 1;
									stats.lastError = ambiguousCode.slice(0, 120);
									await persistCancelState({
										listClientOrderId,
										pendingCancelReconcile: true,
										cancelReconciliation: {
											state: CANCEL_RECONCILE_STATES.AMBIGUOUS,
											workingOrderId,
											workingClientOrderId,
											ackStatus: null,
											acknowledgedAt: null,
											attemptedAt: new Date(currentTime).toISOString(),
											expiresAtMs: expiryDecision.expiresAtMs,
											lastErrorCode: ambiguousCode,
											reason: STALE_ENTRY_TTL_CANCEL_REASON,
										},
									});
									log.warn?.('[BracketOrderReconciler] stale-entry cancel outcome ambiguous; awaiting read-only reconciliation', {
										symbol,
										orderListId: orderListId ?? null,
										orderId: workingOrderId,
										code: ambiguousCode,
									});
								}
							}
						}
					}

					if (terminal) {
						summary.terminal += 1;
						stats.ordersTransitionedTerminal += 1;
						shouldRefreshRiskGuard = true;
					}

					let orderFillFailed = 0;
					let orderFillsWritten = 0;
					let ledgerError = false;
					if (ledgerEnabled && ledgerConfigured && Array.isArray(orderList.orderReports)) {
						const origin = ledgerOrigin;
						const alertId = result.alertId || record?.request?.alertId || null;
						const setupType = result.setupType || record?.request?.setupType || null;

						for (const report of orderList.orderReports) {
							if (sweepController.signal.aborted) {
								stoppedEarly = true;
								break;
							}
							if (!hasReportFills(report)) continue;
							try {
								const fillResult = await withAbortSignal(
									trackOperation(tradeLedger.recordOrderFills({
										environment: config.environment,
										order: report,
										origin,
										alertId,
										setupType,
									})),
									sweepController.signal,
									'Bracket reconciliation fill recording aborted',
								);
								const written = Number(fillResult?.written) || 0;
								const duplicates = Number(fillResult?.duplicates) || 0;
								const failed = Number(fillResult?.failed) || 0;
								summary.fillsWritten += written;
								summary.fillsDuplicate += duplicates;
								summary.fillsFailed += failed;
								stats.fillsWritten += written;
								stats.fillsDuplicate += duplicates;
								stats.fillsFailed += failed;
								orderFillFailed += failed;
								if (written > 0) {
									orderFillsWritten += written;
									shouldRefreshRiskGuard = true;
								}
							} catch (fillError) {
								if (fillError?.name === 'AbortError' && sweepController.signal.aborted) {
									stoppedEarly = true;
									break;
								}
								ledgerError = true;
								orderFillFailed += 1;
								summary.fillsFailed += 1;
								stats.fillsFailed += 1;
								log.warn?.('[BracketOrderReconciler] fill recording threw (will retry):', fillError?.message || fillError);
							}
						}
					}

					const updatedStatus = String(orderList.listOrderStatus || orderList.listStatusType || '').toUpperCase() || null;
					const statusTransitioned = Boolean(updatedStatus && (previousStatus ? previousStatus !== updatedStatus : terminal));
					if (statusTransitioned || orderFillsWritten > 0) {
						const entryReport = Array.isArray(orderList.orderReports)
							? (orderList.orderReports.find((r) => String(r?.type || '').toUpperCase() === 'LIMIT') || null)
							: null;
						const side = record?.request?.side || entryReport?.side || null;
						try {
							sseService?.broadcast?.('trading-order-updated', {
								environment: config.environment,
								symbol,
								side,
								type: 'BRACKET_LIMIT',
								action: 'RECONCILE',
								status: updatedStatus || 'UNKNOWN',
								orderId: null,
								orderListId: orderList.orderListId ?? orderListId ?? null,
								origin: explicitOrigin || null,
								timestamp: new Date().toISOString(),
							});
						} catch {
							// Fail-open: never let SSE errors affect reconciliation sweeps
						}
					}

					if (stoppedEarly || sweepController.signal.aborted) {
						stoppedEarly = true;
						break;
					}

					if (terminal && ledgerEnabled && ledgerConfigured && canPersistFillState && listClientOrderId) {
						const fillsConfirmed = hasCompleteFillEvidence(orderList) && orderFillFailed === 0 && !ledgerError;
						try {
							await withAbortSignal(
								trackOperation(bracketStorage.setReconciliationFillState({
									environment: config.environment,
									listClientOrderId,
									pendingFillReconcile: !fillsConfirmed,
								})),
								sweepController.signal,
								'Bracket reconciliation pending-fill update aborted',
							);
						} catch (stateError) {
							if (stateError?.name === 'AbortError' && sweepController.signal.aborted) throw stateError;
							log.warn?.('[BracketOrderReconciler] pendingFillReconcile update failed (fail-open):', stateError?.message || stateError);
						}
					}
				} catch (error) {
					if (error?.name === 'AbortError' && sweepController.signal.aborted) {
						stoppedEarly = true;
						break;
					}
					summary.errors += 1;
					stats.errors += 1;
					stats.lastError = String(error?.code || error?.message || 'reconcile_failed').slice(0, 120);
					log.warn?.('[BracketOrderReconciler] order reconciliation failed (fail-open):', {
						symbol,
						code: error?.code || null,
						message: String(error?.message || error).slice(0, 120),
					});
				}
			}

			// Advance the cursor only past orders that were actually attempted so a
			// partial/timed-out sweep never skips or starves the unattempted remainder.
			if (!stoppedEarly && attemptedCount === orders.length) {
				rotationCursorDoc = nextCursor;
				rotationCursor = nextCursorId !== null ? nextCursorId : (typeof nextCursor === 'string' ? nextCursor : null);
			} else if (lastAttemptedRecord) {
				rotationCursorDoc = lastAttemptedRecord.docSnapshot || null;
				rotationCursor = lastAttemptedRecord.id || null;
			}

			if (shouldRefreshRiskGuard && !sweepController.signal.aborted && portfolioRiskGuard && typeof portfolioRiskGuard.refreshStatus === 'function') {
				try {
					await withAbortSignal(
						trackOperation(portfolioRiskGuard.refreshStatus({
							environment: config.environment,
							now: currentTime,
						})),
						sweepController.signal,
						'Bracket reconciliation risk guard refresh aborted',
					);
				} catch (error) {
					if (!(error?.name === 'AbortError' && sweepController.signal.aborted)) {
						log.warn?.('[BracketOrderReconciler] risk guard refresh failed (fail-open):', error?.message || error);
					}
				}
			}
		} catch (error) {
			if (!(error?.name === 'AbortError' && sweepController.signal.aborted)) {
				summary.errors += 1;
				stats.errors += 1;
				stats.lastError = String(error?.code || error?.message || 'sweep_failed').slice(0, 120);
				log.warn?.('[BracketOrderReconciler] sweep failed (fail-open):', stats.lastError);
			}
		} finally {
			clearTimeout(sweepTimer);
			if (signal) signal.removeEventListener('abort', onParentAbort);
			stats.sweepsRun += 1;
			stats.lastSweepAt = new Date(now()).toISOString();
			stats.lastSweepDurationMs = Math.max(0, now() - sweepStartedAt);
		}

		return summary;
	}

	function scheduleNext(delayMs) {
		if (!running || shuttingDown) return;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		timer = setTimeout(() => {
			timer = null;
			if (!running || shuttingDown) return;
			const controller = new AbortController();
			activeAbortController = controller;
			const promise = runSweep({ signal: controller.signal }).finally(() => {
				if (inFlightSweep === promise) inFlightSweep = null;
				if (activeAbortController === controller) activeAbortController = null;
				if (running && !shuttingDown) {
					scheduleNext(getReconcilerSettings().intervalMs);
				}
			});
			inFlightSweep = promise;
		}, delayMs);
		if (typeof timer.unref === 'function') timer.unref();
	}

	function startWorker({ source = 'web' } = {}) {
		if (running) return false;
		const settings = getReconcilerSettings();
		if (!settings.enabled) return false;

		shuttingDown = false;
		running = true;
		const controller = new AbortController();
		activeAbortController = controller;
		log.info?.(`[BracketOrderReconciler] Starting (${source}) interval=${settings.intervalMs}ms batch=${settings.batchSize}`);

		void applyStartupJitter(settings.startupJitterMs, { unref: true, signal: controller.signal })
			.then(() => {
				if (!running || shuttingDown || controller.signal.aborted) return;
				const promise = runSweep({ signal: controller.signal }).finally(() => {
					if (inFlightSweep === promise) inFlightSweep = null;
					if (activeAbortController === controller) activeAbortController = null;
					if (running && !shuttingDown) {
						scheduleNext(getReconcilerSettings().intervalMs);
					}
				});
				inFlightSweep = promise;
			})
			.catch((error) => {
				if (error?.name !== 'AbortError') {
					log.warn?.('[BracketOrderReconciler] startup jitter failed:', error?.message || error);
				}
			});

		return true;
	}

	async function stopWorker({ drain = true } = {}) {
		shuttingDown = true;
		running = false;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (activeAbortController) {
			activeAbortController.abort();
		}
		if (drain && inFlightSweep) {
			try {
				await inFlightSweep;
			} catch {
				// Fail-open on shutdown drain
			}
		}
		if (drain && inFlightOps.size > 0) {
			await Promise.allSettled([...inFlightOps]);
		}
		activeAbortController = null;
	}

	function __resetForTesting() {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (activeAbortController) {
			activeAbortController.abort();
			activeAbortController = null;
		}
		running = false;
		shuttingDown = false;
		inFlightSweep = null;
		inFlightOps.clear();
		rotationCursor = null;
		rotationCursorDoc = null;
		stats.sweepsRun = 0;
		stats.ordersChecked = 0;
		stats.ordersTransitionedTerminal = 0;
		stats.ordersExpiredCancelled = 0;
		stats.ordersExpiredCancelPending = 0;
		stats.fillsWritten = 0;
		stats.fillsDuplicate = 0;
		stats.fillsFailed = 0;
		stats.errors = 0;
		stats.lastSweepAt = null;
		stats.lastSweepDurationMs = null;
		stats.lastError = null;
	}

	return {
		isEnabled,
		getStatus,
		runSweep,
		startWorker,
		stopWorker,
		__resetForTesting,
	};
}

const bracketOrderReconciler = createBracketOrderReconciler();

module.exports = {
	DEFAULT_INTERVAL_MS,
	DEFAULT_BATCH_SIZE,
	DEFAULT_SWEEP_TIMEOUT_MS,
	STALE_ENTRY_TTL_CANCEL_REASON,
	CANCEL_RECONCILE_STATES,
	isConfirmedCancelledEntry,
	hasCompleteFillEvidence,
	getEntryTtlConfig,
	resolveEntryTtlMs,
	evaluateStaleEntryExpiry,
	isEnabled,
	getReconcilerSettings,
	createBracketOrderReconciler,
	bracketOrderReconciler,
};
