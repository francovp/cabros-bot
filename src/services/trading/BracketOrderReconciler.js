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
const { resolveStartupJitterMs, applyStartupJitter } = require('../../lib/startupJitter');
const { isPreviewEnvironment } = require('../../lib/deploymentEnvironment');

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

/**
 * Returns true only when hydration succeeded and every report with positive
 * executedQty carries valid fill records covering the executed quantity.
 */
function hasCompleteFillEvidence(orderList) {
	if (!orderList || typeof orderList !== 'object') return false;
	if (orderList.reportReadUnavailable === true) return false;
	const reports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
	if (reports.length === 0) return false;

	for (const report of reports) {
		if (!report || typeof report !== 'object') return false;
		const executedUnits = toUnits(report.executedQty) ?? 0n;
		if (executedUnits <= 0n) continue;
		if (!Array.isArray(report.fills) || report.fills.length === 0) return false;
		let fillUnits = 0n;
		for (const fill of report.fills) {
			if (!fill || typeof fill !== 'object') continue;
			const hasTradeId = (fill.tradeId !== undefined && fill.tradeId !== null)
				|| (fill.id !== undefined && fill.id !== null);
			const qtyUnits = toUnits(fill.qty);
			const priceUnits = toUnits(fill.price);
			if (!hasTradeId || qtyUnits === null || priceUnits === null) continue;
			fillUnits += qtyUnits;
		}
		if (fillUnits < executedUnits) return false;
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

function createBracketOrderReconciler({
	orderService = binanceOrderService,
	bracketStorage = defaultBracketOrderStorageService,
	tradeLedger = defaultTradeLedgerService,
	portfolioRiskGuard = defaultPortfolioRiskGuardService,
	getBinanceConfig = defaultGetBinanceConfig,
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
		return {
			enabled: settings.enabled,
			running,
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
					const orderList = result?.orderList;
					if (!orderList) continue;

					const terminal = isTerminalOrderList(orderList);
					if (terminal) {
						summary.terminal += 1;
						stats.ordersTransitionedTerminal += 1;
						shouldRefreshRiskGuard = true;
					}

					let orderFillFailed = 0;
					let ledgerError = false;
					if (ledgerEnabled && ledgerConfigured && Array.isArray(orderList.orderReports)) {
						const origin = result.origin || record?.request?.origin || 'auto_trade';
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
	hasCompleteFillEvidence,
	isEnabled,
	getReconcilerSettings,
	createBracketOrderReconciler,
	bracketOrderReconciler,
};
