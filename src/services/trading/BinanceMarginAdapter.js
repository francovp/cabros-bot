'use strict';

/**
 * Isolated Binance Margin simulator adapter (issue #1604).
 *
 * Scope boundary
 * --------------
 * This module is deliberately NOT a live trading client. Binance's margin
 * borrow/repay endpoints live under `/sapi`, which is production-only:
 *
 *   - Spot Testnet documents `/api` endpoints only
 *     (https://github.com/binance/binance-spot-api-docs/blob/master/testnet/general-info.md)
 *   - Demo Mode documents Spot `/api` endpoints only
 *     (https://github.com/binance/binance-spot-api-docs/blob/master/demo-mode/general-info.md)
 *   - Margin borrow/repay is documented at
 *     https://developers.binance.com/docs/margin_trading/borrow-and-repay/Margin-Account-Borrow-Repay
 *
 * There is therefore no supported non-production API for isolated margin
 * account/borrow/order/repay. Per the issue, there is NO live fallback: the
 * only supported mode is `simulator`, and any other mode fails closed with
 * MARGIN_SANDBOX_UNAVAILABLE before a client is built or a credential read.
 * The adapter never requires `binance`, never reads Spot credentials and
 * never touches the Spot `tradingControl/state` document. Cross margin is
 * unreachable: only `scope: 'isolated'` is accepted.
 *
 * The simulator keeps a truthful, Firestore-backed liability ledger. A short
 * is not flat until borrowed inventory is repurchased/returned AND principal
 * plus interest are repaid; a failed or indeterminate step writes a durable
 * reservation/lock before simulated execution and blocks every further
 * mutation (including across restarts) until `reconcile()` confirms terminal
 * exchange state tied to the exact attempt ID. All decimal arithmetic is
 * BigInt fixed-point, matching the Spot trading services (no float rounding).
 */

const crypto = require('crypto');
const { getFirestore: getDefaultFirestore } = require('../storage/AlertStorageService');
const {
	BinanceMarginStorageError,
	hashValue,
	createBinanceMarginReservationService,
} = require('./BinanceMarginReservationService');

const MARGIN_MODES = Object.freeze(['simulator']);
const MARGIN_SCOPE = 'isolated';
const HOUR_MS = 3600000;
const DEFAULT_ALLOWED_SYMBOLS = Object.freeze(['BTCUSDT']);
const DEFAULT_MAX_NOTIONAL = '10000';
const DEFAULT_MIN_MARGIN_RATIO = '1.5';
const DEFAULT_INTEREST_RATE_PER_HOUR = '0';
const ERROR_CATEGORIES = Object.freeze([
	'NONE',
	'MARGIN_SANDBOX_UNAVAILABLE',
	'MARGIN_SCOPE_NOT_ALLOWED',
	'MARGIN_SYMBOL_NOT_ALLOWED',
	'MARGIN_ACCOUNT_PAUSED',
	'MARGIN_CONTROL_UNAVAILABLE',
	'MARGIN_STATE_UNVERIFIABLE',
	'MARGIN_STORAGE_UNAVAILABLE',
	'MARGIN_MINIMUM_NOT_MET',
	'MARGIN_NOTIONAL_EXCEEDED',
	'MARGIN_INVALID_REQUEST',
	'MARGIN_INSUFFICIENT_BORROWABLE',
	'MARGIN_INSUFFICIENT_INVENTORY',
	'MARGIN_INSUFFICIENT_BALANCE',
	'MARGIN_BUYBACK_INCOMPLETE',
	'MARGIN_ORDER_FAILED',
	'MARGIN_REPAY_FAILED',
	'MARGIN_RECONCILIATION_REQUIRED',
	'MARGIN_RECONCILIATION_UNAVAILABLE',
	'MARGIN_IDEMPOTENCY_CONFLICT',
	'MARGIN_ACTIVE_LOAN_EXISTS',
	'MARGIN_UNKNOWN_LOAN',
]);

class BinanceMarginRequestError extends Error {
	constructor(message, code = 'INVALID_MARGIN_REQUEST', statusCode = 400) {
		super(message);
		this.name = 'BinanceMarginRequestError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

class BinanceMarginServiceError extends Error {
	constructor(message, code = 'MARGIN_UNAVAILABLE', statusCode = 502) {
		super(message);
		this.name = 'BinanceMarginServiceError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

function decimalParts(value) {
	if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
	if (typeof value === 'number' && !Number.isFinite(value)) return null;
	const source = String(value).trim().toLowerCase();
	if (!/^\+?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:e[+-]?\d+)?$/.test(source)) return null;
	const normalizedSource = source.startsWith('+') ? source.slice(1) : source;
	const [mantissa, exponentText] = normalizedSource.split('e');
	const [whole, fraction = ''] = mantissa.split('.');
	const digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, '');
	const exponent = exponentText ? Number(exponentText) : 0;
	const scale = fraction.length - exponent;
	const integer = BigInt(digits || '0');
	if (scale <= 0) return { integer: integer * (10n ** BigInt(-scale)), scale: 0 };
	return { integer, scale };
}

function formatDecimalParts(parts) {
	if (!parts) return null;
	const digits = String(parts.integer);
	const scale = parts.scale;
	if (scale <= 0) return digits + '0'.repeat(-scale);
	const padded = digits.padStart(scale + 1, '0');
	const whole = padded.slice(0, padded.length - scale);
	const fraction = padded.slice(padded.length - scale).replace(/0+$/, '');
	return fraction ? `${whole}.${fraction}` : whole;
}

function align(left, right) {
	const leftParts = decimalParts(left);
	const rightParts = decimalParts(right);
	if (!leftParts || !rightParts) return null;
	const scale = Math.max(leftParts.scale, rightParts.scale);
	return {
		scale,
		left: leftParts.integer * (10n ** BigInt(scale - leftParts.scale)),
		right: rightParts.integer * (10n ** BigInt(scale - rightParts.scale)),
	};
}

function compareDecimals(left, right) {
	const parts = align(left, right);
	if (!parts) return null;
	return parts.left === parts.right ? 0 : (parts.left < parts.right ? -1 : 1);
}

function addDecimals(left, right) {
	const parts = align(left, right);
	if (!parts) return '0';
	return formatDecimalParts({ integer: parts.left + parts.right, scale: parts.scale });
}

function subtractDecimals(left, right) {
	const parts = align(left, right);
	if (!parts) return '0';
	const result = parts.left - parts.right;
	return formatDecimalParts({ integer: result < 0n ? 0n : result, scale: parts.scale });
}

function multiplyDecimals(left, right) {
	const leftParts = decimalParts(left);
	const rightParts = decimalParts(right);
	if (!leftParts || !rightParts) return '0';
	return formatDecimalParts({ integer: leftParts.integer * rightParts.integer, scale: leftParts.scale + rightParts.scale });
}

function divideDecimals(numerator, denominator, scale = 8) {
	const top = decimalParts(numerator);
	const bottom = decimalParts(denominator);
	if (!top || !bottom || bottom.integer === 0n) return '0';
	const scaledTop = top.integer * (10n ** BigInt(bottom.scale + scale));
	const scaledBottom = bottom.integer * (10n ** BigInt(top.scale));
	return formatDecimalParts({ integer: scaledTop / scaledBottom, scale });
}

function isPositiveDecimal(value) {
	return compareDecimals(value, '0') === 1;
}

function isNonNegativeDecimal(value) {
	const cmp = compareDecimals(value, '0');
	return cmp !== null && cmp >= 0;
}

function clone(value) {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deriveRef(kind, parts) {
	return `cb_margin_${crypto.createHash('sha256')
		.update(`cabros-margin:${kind}:${parts.join(':')}`)
		.digest('hex')
		.slice(0, 24)}`;
}

function createMarginControlService(clock) {
	let state = {
		paused: false,
		pausedBy: null,
		pausedAt: null,
		pausedReason: null,
		resumedBy: null,
		resumedAt: null,
		lastChangedAt: null,
		lastChangedBy: null,
		lastAction: null,
		unavailable: false,
		storage: 'memory',
	};
	return {
		async getPauseState() {
			return { ...state, inactive: false, isBlocked: () => state.paused || state.unavailable };
		},
		async pause({ actor = 'unknown', reason = null } = {}) {
			const at = new Date(clock()).toISOString();
			state = {
				...state,
				paused: true,
				pausedBy: actor,
				pausedAt: at,
				pausedReason: reason,
				lastChangedAt: at,
				lastChangedBy: actor,
				lastAction: 'pause',
			};
			return clone(state);
		},
		async resume({ actor = 'unknown', reason = null } = {}) {
			const at = new Date(clock()).toISOString();
			state = {
				...state,
				paused: false,
				resumedBy: actor,
				resumedAt: at,
				pausedReason: null,
				lastChangedAt: at,
				lastChangedBy: actor,
				lastAction: 'resume',
				...(reason ? { pausedReason: null } : {}),
			};
			return clone(state);
		},
		getStatus() { return clone(state); },
		snapshot() { return clone(state); },
		restore(saved) {
			if (saved && typeof saved === 'object') {
				state = clone(saved);
			}
		},
	};
}

function createBinanceMarginAdapter(options = {}) {
	const {
		enable = () => process.env.ENABLE_BINANCE_MARGIN_SIMULATOR === 'true',
		clock = () => Date.now(),
		mode = 'simulator',
		allowedSymbols = DEFAULT_ALLOWED_SYMBOLS,
		maxNotional = DEFAULT_MAX_NOTIONAL,
		minMarginRatio = DEFAULT_MIN_MARGIN_RATIO,
		interestRatePerHour = DEFAULT_INTEREST_RATE_PER_HOUR,
		effects = {},
		getFirestore = getDefaultFirestore,
	} = options;

	const defaultControlService = createMarginControlService(clock);
	const controlService = options.controlService || defaultControlService;
	const symbolAllowlist = (Array.isArray(allowedSymbols) && allowedSymbols.length > 0
		? allowedSymbols
		: [...DEFAULT_ALLOWED_SYMBOLS])
		.map((symbol) => String(symbol).trim().toUpperCase())
		.filter(Boolean);
	const defaultExchange = {
		available: true,
		balancesAvailable: true,
		debtVerified: true,
		borrowableQty: '10',
		quoteBalance: '1000000',
		marginRatio: '2',
		loanStates: {},
		debts: {},
	};
	const explicitExchange = options.exchange && typeof options.exchange === 'object' ? options.exchange : null;
	let exchange = { ...defaultExchange, ...(explicitExchange || {}) };

	const counters = {
		borrowAttempts: 0,
		borrowSuccesses: 0,
		sellAttempts: 0,
		sellSuccesses: 0,
		buybackAttempts: 0,
		buybackSuccesses: 0,
		repayAttempts: 0,
		repaySuccesses: 0,
		partialFills: 0,
		duplicateLoanRequests: 0,
		reconciliations: 0,
		retriesBlocked: 0,
		failures: 0,
	};

	let record = null;
	const loans = new Map();
	const idempotencyKeys = new Map();
	const borrowReservations = new Map();
	let lastErrorCategory = 'NONE';
	let pauseOverride = null;
	let storageUnavailable = false;
	let hydrated = false;
	let hydrationPromise = null;
	let initialSeeded = false;
	let controlSnapshot = {
		paused: false, unavailable: false, inactive: false, storage: 'memory',
		pausedBy: null, pausedAt: null, pausedReason: null,
		lastChangedAt: null, lastChangedBy: null, lastAction: null,
	};

	// A loan is outstanding until it reaches a terminal repaid/failed state
	// with reconciliation settled and no pending attempt; a terminal-but-
	// indeterminate record must still block a new borrow and stay projected.
	function isOutstandingLoan(loan) {
		return Boolean(loan && (loan.requiresReconciliation || loan.pendingAttempt || !['repaid', 'failed'].includes(loan.state)));
	}

	const reservationService = options.reservationService || createBinanceMarginReservationService({
		getFirestore,
		now: clock,
		isOutstandingLoan,
	});

	function setError(category) {
		lastErrorCategory = ERROR_CATEGORIES.includes(category) ? category : 'MARGIN_INVALID_REQUEST';
	}

	function countFailure() {
		counters.failures += 1;
	}

	function mapStorageError(error) {
		storageUnavailable = true;
		setError('MARGIN_STORAGE_UNAVAILABLE');
		countFailure();
		if (error instanceof BinanceMarginServiceError || error instanceof BinanceMarginRequestError) {
			return error;
		}
		return new BinanceMarginServiceError(
			error?.message || 'Binance Margin simulator storage is unavailable',
			'MARGIN_STORAGE_UNAVAILABLE',
			503,
		);
	}

	function requireEnabled() {
		if (!enable()) {
			throw new BinanceMarginRequestError('Binance Margin simulator is disabled', 'FEATURE_DISABLED', 403);
		}
	}

	function requireSimulatorMode() {
		if (mode !== 'simulator') {
			setError('MARGIN_SANDBOX_UNAVAILABLE');
			countFailure();
			throw new BinanceMarginServiceError(
				'No supported non-production Binance Margin API exists; only simulator mode is available',
				'MARGIN_SANDBOX_UNAVAILABLE',
				503,
			);
		}
	}

	function assertScope(scope) {
		if (scope !== undefined && scope !== MARGIN_SCOPE) {
			setError('MARGIN_SCOPE_NOT_ALLOWED');
			countFailure();
			throw new BinanceMarginRequestError(
				`Binance Margin supports scope ${MARGIN_SCOPE} only; cross margin is not available`,
				'MARGIN_SCOPE_NOT_ALLOWED',
				400,
			);
		}
	}

	function assertSymbol(symbol) {
		if (symbol === undefined) return;
		if (typeof symbol !== 'string' || !symbolAllowlist.includes(symbol.trim().toUpperCase())) {
			setError('MARGIN_SYMBOL_NOT_ALLOWED');
			countFailure();
			throw new BinanceMarginRequestError(
				'symbol is not allowlisted for Binance Margin simulator',
				'MARGIN_SYMBOL_NOT_ALLOWED',
				400,
			);
		}
	}

	function assertVerifiableExchangeState({ requireMinimumMarginRatio = true } = {}) {
		if (exchange.available !== true || exchange.balancesAvailable !== true || exchange.debtVerified !== true) {
			setError('MARGIN_STATE_UNVERIFIABLE');
			countFailure();
			throw new BinanceMarginServiceError(
				'Binance Margin balances, debt or exchange availability could not be verified',
				'MARGIN_STATE_UNVERIFIABLE',
				503,
			);
		}
		if (!isNonNegativeDecimal(exchange.borrowableQty)) {
			setError('MARGIN_STATE_UNVERIFIABLE');
			countFailure();
			throw new BinanceMarginServiceError(
				'Binance Margin borrowable quantity could not be verified',
				'MARGIN_STATE_UNVERIFIABLE',
				503,
			);
		}
		if (!isNonNegativeDecimal(exchange.quoteBalance)) {
			setError('MARGIN_STATE_UNVERIFIABLE');
			countFailure();
			throw new BinanceMarginServiceError(
				'Binance Margin quote balance could not be verified',
				'MARGIN_STATE_UNVERIFIABLE',
				503,
			);
		}
		if (compareDecimals(exchange.marginRatio, minMarginRatio) === null) {
			setError('MARGIN_STATE_UNVERIFIABLE');
			countFailure();
			throw new BinanceMarginServiceError(
				'Binance Margin ratio could not be verified',
				'MARGIN_STATE_UNVERIFIABLE',
				503,
			);
		}
		assertDecimalVerifiable(minMarginRatio, 'Binance Margin minimum ratio configuration could not be verified');
		assertDecimalVerifiable(maxNotional, 'Binance Margin maximum notional configuration could not be verified');
		if (requireMinimumMarginRatio && compareDecimals(exchange.marginRatio, minMarginRatio) < 0) {
			setError('MARGIN_MINIMUM_NOT_MET');
			countFailure();
			throw new BinanceMarginRequestError(
				`Binance Margin ratio is below the configured minimum of ${minMarginRatio}`,
				'MARGIN_MINIMUM_NOT_MET',
				400,
			);
		}
	}

	function effectivePause() {
		// An authoritative control failure always wins over a local resume
		// override: never let a stale override mask unavailable state.
		if (controlSnapshot.unavailable) return controlSnapshot;
		return pauseOverride ? { ...controlSnapshot, ...pauseOverride } : controlSnapshot;
	}

	async function refreshControlState() {
		try {
			const snapshot = await controlService.getPauseState();
			// A resolved-but-absent/malformed snapshot is not evidence of an
			// unpaused account: only an object carrying boolean blocking
			// fields may replace the cached snapshot. Anything else is
			// classified exactly like a thrown read — fail closed.
			if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
				|| typeof snapshot.paused !== 'boolean' || typeof snapshot.unavailable !== 'boolean') {
				throw new Error('malformed pause snapshot');
			}
			controlSnapshot = { ...controlSnapshot, ...clone(snapshot) };
			if (controlSnapshot.unavailable || controlSnapshot.paused) pauseOverride = null;
		} catch {
			pauseOverride = null;
			setError('MARGIN_CONTROL_UNAVAILABLE');
			controlSnapshot = { ...controlSnapshot, unavailable: true };
		}
		return effectivePause();
	}

	function unverifiableState(message) {
		setError('MARGIN_STATE_UNVERIFIABLE');
		countFailure();
		throw new BinanceMarginServiceError(message, 'MARGIN_STATE_UNVERIFIABLE', 503);
	}

	function assertDecimalVerifiable(value, message) {
		if (!decimalParts(value)) unverifiableState(message);
	}

	const LOAN_DECIMAL_FIELDS = [
		'borrowedQty', 'soldQty', 'repurchasedQty', 'repaidQty', 'availableInventory',
		'principal', 'interest', 'repaid', 'residualDebt', 'entryPrice',
	];

	function assertLoanVerifiable(active) {
		for (const field of LOAN_DECIMAL_FIELDS) {
			assertDecimalVerifiable(
				active[field],
				'Binance Margin loan amounts could not be verified; refusing state-changing step',
			);
		}
	}

	async function ensureHydrated() {
		if (hydrated) return;
		if (hydrationPromise) return hydrationPromise;
		hydrationPromise = (async () => {
			try {
				if (options.initialState && !initialSeeded) {
					initialSeeded = true;
					const saved = options.initialState;
					const seedLoans = Array.isArray(saved.loans)
						? saved.loans.map(([, value]) => clone(value)).filter(Boolean)
						: [];
					const seedLoanRefs = new Set(seedLoans.map((l) => l.loanRef));
					const seedIdempotency = Array.isArray(saved.idempotencyKeys)
						? saved.idempotencyKeys.map(([key, value]) => ({
							keyHash: /^[a-f0-9]{64}$/i.test(String(key)) ? key : hashValue(key),
							fingerprint: value.fingerprint,
							loanRef: value.loanRef,
							state: seedLoanRefs.has(value.loanRef) ? 'COMPLETED' : 'PREFLIGHT_CLAIMED',
						}))
						: [];
					await reservationService.seedState({
						stateDoc: {
							activeLoanRef: saved.record ? saved.record.loanRef : null,
							counters: saved.counters || counters,
							lastErrorCategory: saved.lastErrorCategory || 'NONE',
							pauseOverride: saved.pauseOverride !== undefined ? saved.pauseOverride : null,
							exchange: saved.exchange && typeof saved.exchange === 'object'
								? { quoteBalance: saved.exchange.quoteBalance }
								: undefined,
						},
						loans: seedLoans,
						idempotencyKeys: seedIdempotency,
					});
				}
				const loaded = await reservationService.loadState();
				storageUnavailable = false;
				if (Array.isArray(loaded.loans)) {
					for (const loan of loaded.loans) {
						if (loan && loan.loanRef) {
							loans.set(loan.loanRef, clone(loan));
						}
					}
				}
				if (Array.isArray(loaded.idempotencyKeys)) {
					for (const entry of loaded.idempotencyKeys) {
						if (entry && entry.keyHash && entry.loanRef) {
							idempotencyKeys.set(entry.keyHash, clone(entry));
						}
					}
				}
				if (loaded.stateDoc && typeof loaded.stateDoc === 'object') {
					if (loaded.stateDoc.counters && typeof loaded.stateDoc.counters === 'object') {
						for (const key of Object.keys(counters)) {
							if (Number.isFinite(loaded.stateDoc.counters[key])) {
								counters[key] = loaded.stateDoc.counters[key];
							}
						}
					}
					if (typeof loaded.stateDoc.lastErrorCategory === 'string') {
						lastErrorCategory = loaded.stateDoc.lastErrorCategory;
					}
					if (loaded.stateDoc.pauseOverride !== undefined) {
						pauseOverride = clone(loaded.stateDoc.pauseOverride);
					}
					if (loaded.stateDoc.exchange && typeof loaded.stateDoc.exchange === 'object') {
						const persistedExchange = loaded.stateDoc.exchange;
						if (persistedExchange.quoteBalance !== undefined && (!explicitExchange || explicitExchange.quoteBalance === undefined)) {
							exchange.quoteBalance = persistedExchange.quoteBalance;
						}
					}
					if (loaded.stateDoc.activeLoanRef && loans.has(loaded.stateDoc.activeLoanRef)) {
						record = loans.get(loaded.stateDoc.activeLoanRef);
					}
				}
				record = [...loans.values()].find(isOutstandingLoan) || record;
				hydrated = true;
			} catch (error) {
				if (error instanceof BinanceMarginStorageError || error?.code === 'MARGIN_STORAGE_UNAVAILABLE') {
					throw mapStorageError(error);
				}
				throw mapStorageError(error);
			} finally {
				hydrationPromise = null;
			}
		})();
		return hydrationPromise;
	}

	async function preflight({ symbol, scope, notional, enforceMaxNotional = true } = {}) {
		requireEnabled();
		requireSimulatorMode();
		assertScope(scope);
		assertSymbol(symbol);

		const pause = await refreshControlState();
		if (pause.unavailable) {
			setError('MARGIN_CONTROL_UNAVAILABLE');
			countFailure();
			throw new BinanceMarginServiceError(
				'Binance Margin pause state is unverifiable; refusing state-changing step',
				'MARGIN_CONTROL_UNAVAILABLE',
				503,
			);
		}
		if (pause.paused) {
			setError('MARGIN_ACCOUNT_PAUSED');
			countFailure();
			throw new BinanceMarginServiceError(
				'Binance Margin account is paused',
				'MARGIN_ACCOUNT_PAUSED',
				503,
			);
		}

		assertVerifiableExchangeState({ requireMinimumMarginRatio: true });

		if (notional !== undefined) {
			if (!isPositiveDecimal(notional)) {
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('notional must be a positive decimal', 'MARGIN_INVALID_REQUEST', 400);
			}
			// The cap bounds new entry exposure only. Repayment passes
			// enforceMaxNotional:false: accrued interest can legitimately push
			// an opened-at-cap loan above maxNotional, and debt-reducing
			// repayment must never be blocked by the entry cap.
			if (enforceMaxNotional && compareDecimals(notional, maxNotional) > 0) {
				setError('MARGIN_NOTIONAL_EXCEEDED');
				countFailure();
				throw new BinanceMarginRequestError(
					`notional exceeds configured maximum of ${maxNotional}`,
					'MARGIN_NOTIONAL_EXCEEDED',
					400,
				);
			}
		}
	}

	function requireRecord(loanRef) {
		const found = loanRef ? loans.get(loanRef) : (record ? loans.get(record.loanRef) : null);
		if (!found) {
			setError('MARGIN_UNKNOWN_LOAN');
			countFailure();
			throw new BinanceMarginRequestError('loan reference was not found', 'MARGIN_UNKNOWN_LOAN', 404);
		}
		return found;
	}

	function assertNotIndeterminate(active) {
		if (active.requiresReconciliation || active.pendingAttempt || active.state === 'indeterminate' || active.state === 'borrow_requested') {
			setError('MARGIN_RECONCILIATION_REQUIRED');
			counters.retriesBlocked += 1;
			countFailure();
			throw new BinanceMarginServiceError(
				'Binance Margin state is indeterminate; reconcile with the exchange before retrying',
				'MARGIN_RECONCILIATION_REQUIRED',
				409,
			);
		}
	}

	function projectLoan(active) {
		if (!active) return null;
		if (['repaid', 'failed'].includes(active.state) || !decimalParts(active.principal) || !decimalParts(active.interest)) {
			return active;
		}
		const now = clock();
		const elapsed = Math.max(0, Math.floor((now - Number(active.lastAccrualMs || now)) / HOUR_MS));
		if (elapsed === 0 || !decimalParts(interestRatePerHour)) return active;
		const accrued = multiplyDecimals(multiplyDecimals(active.principal, String(interestRatePerHour)), String(elapsed));
		const interest = addDecimals(active.interest, accrued);
		const residualDebt = addDecimals(active.principal, interest);
		return {
			...active,
			interest,
			residualDebt,
		};
	}

	function accrueInterest(active) {
		const now = clock();
		const elapsed = Math.max(0, Math.floor((now - active.lastAccrualMs) / HOUR_MS));
		if (elapsed === 0) return;
		const accrued = multiplyDecimals(multiplyDecimals(active.principal, String(interestRatePerHour)), String(elapsed));
		active.interest = addDecimals(active.interest, accrued);
		active.lastAccrualMs += elapsed * HOUR_MS;
		active.residualDebt = addDecimals(active.principal, active.interest);
		active.version += 1;
	}

	// Read-only twin of accrueInterest(): the same elapsed-hour math applied
	// to a projection, so getStatus()/getPosition() report clock-current
	// liability while idle without mutating stored state (no version bump,
	// no lastAccrualMs advance).
	function projectedAccrual(active) {
		if (!active || ['repaid', 'failed'].includes(active.state)
			|| !decimalParts(active.principal) || !decimalParts(active.interest)
			|| typeof active.lastAccrualMs !== 'number' || !Number.isFinite(active.lastAccrualMs)) {
			return { interest: active ? active.interest : '0', residualDebt: active ? active.residualDebt : '0' };
		}
		const elapsed = Math.max(0, Math.floor((clock() - active.lastAccrualMs) / HOUR_MS));
		if (elapsed === 0 || !decimalParts(interestRatePerHour)) {
			return { interest: active.interest, residualDebt: active.residualDebt };
		}
		const accrued = multiplyDecimals(multiplyDecimals(active.principal, String(interestRatePerHour)), String(elapsed));
		const interest = addDecimals(active.interest, accrued);
		return { interest, residualDebt: addDecimals(active.principal, interest) };
	}

	function isFlat(active) {
		return compareDecimals(active.residualDebt, '0') === 0
			&& compareDecimals(active.availableInventory, '0') === 0
			&& active.requiresReconciliation === false
			&& !active.pendingAttempt
			&& !['borrow_requested', 'indeterminate', 'sell_failed', 'buyback_failed', 'repay_failed'].includes(active.state);
	}

	function refreshDerived(active) {
		// Net inventory is clamped once, after summing every leg, so reselling
		// repurchased base consumes inventory instead of recreating it.
		active.availableInventory = subtractDecimals(
			addDecimals(active.borrowedQty, active.repurchasedQty),
			addDecimals(active.soldQty, active.repaidQty),
		);
		active.residualDebt = addDecimals(active.principal, active.interest);
		active.flat = isFlat(active);
		active.complete = active.flat && active.state === 'repaid';
		active.version += 1;
		active.updatedAt = new Date(clock()).toISOString();
		loans.set(active.loanRef, active);
		// Status projection tracks the outstanding loan, never a historical
		// repaid loan that happened to be touched last.
		record = [...loans.values()].find(isOutstandingLoan) || active;
	}

	function sanitize(active) {
		if (!active) return null;
		const projected = projectedAccrual(active);
		return {
			loanRef: active.loanRef,
			symbol: active.symbol,
			scope: active.scope,
			state: active.state,
			borrowedQty: active.borrowedQty,
			soldQty: active.soldQty,
			repurchasedQty: active.repurchasedQty,
			repaidQty: active.repaidQty,
			availableInventory: active.availableInventory,
			principal: active.principal,
			interest: projected.interest,
			repaid: active.repaid,
			residualDebt: projected.residualDebt,
			orderRefs: clone(active.orderRefs),
			requiresReconciliation: active.requiresReconciliation,
			lastAttemptId: active.lastAttemptId || null,
			lastCompletedAttemptId: active.lastCompletedAttemptId || null,
			pendingAttempt: active.pendingAttempt ? clone(active.pendingAttempt) : null,
			version: active.version,
			createdAt: active.createdAt,
			updatedAt: active.updatedAt,
			flat: Boolean(active.flat),
			complete: Boolean(active.complete),
		};
	}

	function readPositive(value, field) {
		if (!isPositiveDecimal(value)) {
			setError('MARGIN_INVALID_REQUEST');
			countFailure();
			throw new BinanceMarginRequestError(`${field} must be a positive decimal`, 'MARGIN_INVALID_REQUEST', 400);
		}
		return String(value).trim();
	}

	// Effects are consumed once (or in array order) so a simulator fault models
	// one failed attempt, not a permanently broken exchange. A retry is only
	// permitted after reconcile(), which is the acceptance criterion.
	function takeEffect(key) {
		if (!effects || typeof effects !== 'object') return undefined;
		if (!Object.prototype.hasOwnProperty.call(effects, key)) return undefined;
		const value = effects[key];
		if (Array.isArray(value)) {
			const next = value.shift();
			if (value.length === 0) delete effects[key];
			return next;
		}
		delete effects[key];
		return value;
	}

	async function persistMutation(active, { exchangePatch } = {}) {
		try {
			const persisted = await reservationService.commitMutation({
				loan: active,
				exchangePatch,
				counters,
				lastErrorCategory,
				activeLoanRef: record ? record.loanRef : active.loanRef,
			});
			storageUnavailable = false;
			if (persisted && persisted.loanRef) {
				loans.set(persisted.loanRef, clone(persisted));
				record = [...loans.values()].find(isOutstandingLoan) || loans.get(persisted.loanRef);
			}
			return persisted;
		} catch (error) {
			throw mapStorageError(error);
		}
	}

	const service = {
		getStatus() {
			const enabled = Boolean(enable());
			const pause = effectivePause();
			const blocked = Boolean(pause.paused || pause.unavailable || storageUnavailable);
			let status = 'ready';
			if (!enabled) status = 'disabled';
			else if (mode !== 'simulator') status = 'misconfigured';
			else if (pause.unavailable || storageUnavailable) status = 'unavailable';
			else if (pause.paused) status = 'paused';
			const active = record ? loans.get(record.loanRef) : null;
			return {
				enabled,
				mode,
				supportedModes: [...MARGIN_MODES],
				noLiveFallback: true,
				scope: MARGIN_SCOPE,
				allowedSymbols: [...symbolAllowlist],
				maxNotional,
				minMarginRatio,
				status,
				state: active ? active.state : 'idle',
				loanRef: active ? active.loanRef : null,
				flat: active ? Boolean(active.flat) : false,
				complete: active ? Boolean(active.complete) : false,
				residualDebt: active ? projectedAccrual(active).residualDebt : '0',
				paused: Boolean(pause.paused),
				blocked,
				lastErrorCategory,
				...clone(counters),
			};
		},

		async getPauseState() {
			return clone(effectivePause());
		},

		async pause({ actor = 'unknown', reason = null } = {}) {
			requireEnabled();
			if (typeof controlService.pause === 'function') await controlService.pause({ actor, reason });
			const at = new Date(clock()).toISOString();
			pauseOverride = {
				paused: true, pausedBy: actor, pausedAt: at, pausedReason: reason,
				unavailable: false, lastChangedAt: at, lastChangedBy: actor, lastAction: 'pause',
			};
			return clone(pauseOverride);
		},

		async resume({ actor = 'unknown' } = {}) {
			requireEnabled();
			if (typeof controlService.resume === 'function') await controlService.resume({ actor });
			const at = new Date(clock()).toISOString();
			pauseOverride = {
				paused: false, pausedAt: null, pausedReason: null, resumedBy: actor, resumedAt: at,
				unavailable: false, lastChangedAt: at, lastChangedBy: actor, lastAction: 'resume',
			};
			return clone(pauseOverride);
		},

		async borrow({ idempotencyKey, symbol = symbolAllowlist[0], scope = MARGIN_SCOPE, quantity, price } = {}) {
			requireEnabled();
			requireSimulatorMode();
			if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('borrow requires a non-empty idempotencyKey', 'MARGIN_INVALID_REQUEST', 400);
			}
			const normalizedSymbol = typeof symbol === 'string' ? symbol.trim().toUpperCase() : symbol;
			const qty = readPositive(quantity, 'quantity');
			const entryPrice = readPositive(price, 'price');
			const notional = multiplyDecimals(qty, entryPrice);
			const fingerprint = [normalizedSymbol, scope, qty, entryPrice].join(':');
			const key = idempotencyKey.trim();
			const keyHash = hashValue(key);
			const loanRef = deriveRef('loan', [key, fingerprint]);

			function checkInMemoryConflicts() {
				const claimed = idempotencyKeys.get(keyHash);
				if (claimed && claimed.fingerprint !== fingerprint) {
					setError('MARGIN_IDEMPOTENCY_CONFLICT');
					countFailure();
					throw new BinanceMarginServiceError(
						'idempotencyKey was already used for a different margin loan request',
						'MARGIN_IDEMPOTENCY_CONFLICT',
						409,
					);
				}
				const reservation = borrowReservations.get(keyHash);
				if (reservation) {
					if (reservation.fingerprint !== fingerprint) {
						setError('MARGIN_IDEMPOTENCY_CONFLICT');
						countFailure();
						throw new BinanceMarginServiceError(
							'idempotencyKey was already used for a different margin loan request',
							'MARGIN_IDEMPOTENCY_CONFLICT',
							409,
						);
					}
					const reservedLoan = loans.get(reservation.loanRef);
					if (reservedLoan && reservation.settled) {
						assertNotIndeterminate(reservedLoan);
						counters.duplicateLoanRequests += 1;
						return sanitize(reservedLoan);
					}
					if (!reservedLoan && reservation.settled) {
						// Restored claim whose loan never landed (restart during
						// preflight): the fingerprint matched above, so clear the
						// stale entry and let this retry recreate the deterministic
						// loan instead of awaiting a promise that will never settle.
						borrowReservations.delete(keyHash);
						idempotencyKeys.delete(keyHash);
					} else {
						counters.duplicateLoanRequests += 1;
						return reservation.promise;
					}
				}
				const existing = loans.get(claimed && claimed.fingerprint === fingerprint ? claimed.loanRef : loanRef);
				if (existing) {
					if (existing.requestFingerprint !== fingerprint) {
						setError('MARGIN_IDEMPOTENCY_CONFLICT');
						countFailure();
						throw new BinanceMarginServiceError(
							'idempotencyKey was already used for a different margin loan request',
							'MARGIN_IDEMPOTENCY_CONFLICT',
							409,
						);
					}
					assertNotIndeterminate(existing);
					counters.duplicateLoanRequests += 1;
					return sanitize(existing);
				}
				if ([...loans.values()].some(isOutstandingLoan)) {
					setError('MARGIN_ACTIVE_LOAN_EXISTS');
					countFailure();
					throw new BinanceMarginServiceError(
						'an isolated margin loan is already active for this adapter',
						'MARGIN_ACTIVE_LOAN_EXISTS',
						409,
					);
				}
				if ([...borrowReservations.values()].some((r) => !r.settled)) {
					setError('MARGIN_ACTIVE_LOAN_EXISTS');
					countFailure();
					throw new BinanceMarginServiceError(
						'an isolated margin loan is already active for this adapter',
						'MARGIN_ACTIVE_LOAN_EXISTS',
						409,
					);
				}
				return null;
			}

			const earlyMatch = checkInMemoryConflicts();
			if (earlyMatch) return earlyMatch;

			let entryResolve;
			let entryReject;
			const entryPromise = new Promise((resolvePromise, rejectPromise) => {
				entryResolve = resolvePromise;
				entryReject = rejectPromise;
			});
			entryPromise.catch(() => {});
			const entry = { fingerprint, loanRef, promise: entryPromise, settled: false };
			borrowReservations.set(keyHash, entry);
			// Claim the idempotency key synchronously with the reservation, so
			// a snapshot taken mid-preflight preserves the fingerprint: after
			// restart a conflicting reuse still conflicts instead of creating
			// a second loan under a key whose first attempt never landed.
			idempotencyKeys.set(keyHash, { keyHash, loanRef, fingerprint });
			try {
				await ensureHydrated();
				const postHydrateClaim = idempotencyKeys.get(keyHash);
				if (postHydrateClaim && postHydrateClaim.fingerprint !== fingerprint) {
					setError('MARGIN_IDEMPOTENCY_CONFLICT');
					countFailure();
					throw new BinanceMarginServiceError(
						'idempotencyKey was already used for a different margin loan request',
						'MARGIN_IDEMPOTENCY_CONFLICT',
						409,
					);
				}
				await preflight({ symbol: normalizedSymbol, scope, notional });

				if (compareDecimals(exchange.borrowableQty, qty) === null) {
					unverifiableState('Binance Margin borrowable quantity could not be verified');
				}
				if (compareDecimals(exchange.borrowableQty, qty) < 0) {
					counters.borrowAttempts += 1;
					setError('MARGIN_INSUFFICIENT_BORROWABLE');
					countFailure();
					throw new BinanceMarginServiceError(
						'insufficient borrowable inventory; no margin loan was created',
						'MARGIN_INSUFFICIENT_BORROWABLE',
						409,
					);
				}

				const attemptId = deriveRef('attempt', [loanRef, 'borrow', clock(), crypto.randomUUID()]);
				const at = new Date(clock()).toISOString();
				const draftLoan = {
					loanRef,
					idempotencyKeyHash: keyHash,
					requestFingerprint: fingerprint,
					symbol: normalizedSymbol,
					scope: MARGIN_SCOPE,
					state: 'borrow_requested',
					borrowedQty: qty,
					soldQty: '0',
					repurchasedQty: '0',
					repaidQty: '0',
					availableInventory: qty,
					principal: notional,
					interest: '0',
					repaid: '0',
					residualDebt: notional,
					orderRefs: {
						borrow: deriveRef('borrow', [loanRef, qty, entryPrice]),
					},
					requiresReconciliation: true,
					lastAttemptId: attemptId,
					lastCompletedAttemptId: null,
					version: 1,
					createdAt: at,
					updatedAt: at,
					lastAccrualMs: clock(),
					entryPrice,
					flat: false,
					complete: false,
				};

				let reserveOutcome;
				try {
					reserveOutcome = await reservationService.reserveBorrow({
						keyHash,
						fingerprint,
						loan: draftLoan,
						attemptId,
						statePatch: { counters, lastErrorCategory },
					});
					storageUnavailable = false;
				} catch (error) {
					throw mapStorageError(error);
				}

				if (reserveOutcome.outcome === 'conflict') {
					setError('MARGIN_IDEMPOTENCY_CONFLICT');
					countFailure();
					throw new BinanceMarginServiceError(
						'idempotencyKey was already used for a different margin loan request',
						'MARGIN_IDEMPOTENCY_CONFLICT',
						409,
					);
				}
				if (reserveOutcome.outcome === 'active_loan_exists') {
					setError('MARGIN_ACTIVE_LOAN_EXISTS');
					countFailure();
					throw new BinanceMarginServiceError(
						'an isolated margin loan is already active for this adapter',
						'MARGIN_ACTIVE_LOAN_EXISTS',
						409,
					);
				}
				if (reserveOutcome.outcome === 'existing') {
					const existingLoan = reserveOutcome.loan;
					if (existingLoan) {
						loans.set(existingLoan.loanRef, clone(existingLoan));
						idempotencyKeys.set(keyHash, { keyHash, loanRef: existingLoan.loanRef, fingerprint });
						assertNotIndeterminate(existingLoan);
						counters.duplicateLoanRequests += 1;
						entry.settled = true;
						const result = sanitize(existingLoan);
						entryResolve(result);
						return result;
					}
					setError('MARGIN_RECONCILIATION_REQUIRED');
					countFailure();
					throw new BinanceMarginServiceError(
						'Binance Margin state is indeterminate; reconcile with the exchange before retrying',
						'MARGIN_RECONCILIATION_REQUIRED',
						409,
					);
				}

				counters.borrowAttempts += 1;
				const borrowIndeterminate = Boolean(takeEffect('borrowIndeterminate'));
				const active = clone(reserveOutcome.loan);
				active.state = borrowIndeterminate ? 'indeterminate' : 'borrowed';
				active.requiresReconciliation = borrowIndeterminate;
				active.pendingAttempt = borrowIndeterminate
					? { attemptId, action: 'borrow', status: 'AMBIGUOUS', updatedAt: new Date(clock()).toISOString() }
					: null;
				active.lastCompletedAttemptId = borrowIndeterminate ? null : attemptId;
				refreshDerived(active);
				idempotencyKeys.set(keyHash, { keyHash, loanRef, fingerprint });
				if (!borrowIndeterminate) {
					counters.borrowSuccesses += 1;
					lastErrorCategory = 'NONE';
				} else {
					setError('MARGIN_RECONCILIATION_REQUIRED');
				}
				try {
					await reservationService.commitBorrow({
						keyHash,
						loan: active,
						counters,
						lastErrorCategory,
						indeterminate: borrowIndeterminate,
					});
					storageUnavailable = false;
				} catch (error) {
					throw mapStorageError(error);
				}
				entry.settled = true;
				const result = sanitize(loans.get(loanRef));
				entryResolve(result);
				return result;
			} catch (error) {
				borrowReservations.delete(keyHash);
				// A definitively rejected attempt releases its claim so the key
				// can be reused; only a snapshot taken before this catch (a
				// restart mid-preflight) keeps the claim, handled on restore.
				if (!loans.has(loanRef)) idempotencyKeys.delete(keyHash);
				entryReject(error);
				throw error;
			}
		},

		async sell({ loanRef, quantity, price } = {}) {
			requireEnabled();
			requireSimulatorMode();
			await ensureHydrated();
			const active = requireRecord(loanRef);
			assertNotIndeterminate(active);
			assertLoanVerifiable(active);
			const qty = readPositive(quantity, 'quantity');
			const fillPrice = readPositive(price, 'price');
			const notional = multiplyDecimals(qty, fillPrice);
			await preflight({ symbol: active.symbol, scope: MARGIN_SCOPE, notional });
			const latest = requireRecord(loanRef);
			assertNotIndeterminate(latest);
			if (compareDecimals(latest.availableInventory, qty) < 0) {
				counters.sellAttempts += 1;
				setError('MARGIN_INSUFFICIENT_INVENTORY');
				countFailure();
				throw new BinanceMarginServiceError(
					'insufficient borrowed inventory for the short sell',
					'MARGIN_INSUFFICIENT_INVENTORY',
					409,
				);
			}

			const attemptId = deriveRef('attempt', [latest.loanRef, 'sell', latest.version, clock(), crypto.randomUUID()]);
			let reserveResult;
			try {
				reserveResult = await reservationService.reserveMutation({
					loanRef: latest.loanRef,
					action: 'sell',
					attemptId,
					expectedVersion: latest.version,
				});
				storageUnavailable = false;
			} catch (error) {
				throw mapStorageError(error);
			}
			if (reserveResult.outcome === 'not_found') {
				setError('MARGIN_UNKNOWN_LOAN');
				countFailure();
				throw new BinanceMarginRequestError('loan reference was not found', 'MARGIN_UNKNOWN_LOAN', 404);
			}
			if (reserveResult.outcome !== 'reserved') {
				if (reserveResult.loan) loans.set(latest.loanRef, clone(reserveResult.loan));
				assertNotIndeterminate(reserveResult.loan || latest);
			}
			const working = clone(reserveResult.loan);
			loans.set(working.loanRef, clone(working));

			counters.sellAttempts += 1;
			if (takeEffect('sellError')) {
				working.state = 'sell_failed';
				working.requiresReconciliation = true;
				working.pendingAttempt = {
					attemptId,
					action: 'sell',
					status: 'AMBIGUOUS',
					updatedAt: new Date(clock()).toISOString(),
				};
				setError('MARGIN_ORDER_FAILED');
				countFailure();
				refreshDerived(working);
				await persistMutation(working, { failed: true });
				return sanitize(working);
			}
			accrueInterest(working);
			const fillValue = takeEffect('sellFill');
			const fill = fillValue && typeof fillValue === 'object' ? fillValue : {};
			const executed = fill.executedQty !== undefined ? String(fill.executedQty).trim() : qty;
			if (!isPositiveDecimal(executed) || compareDecimals(executed, qty) > 0) {
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('sell fill quantity is invalid', 'MARGIN_INVALID_REQUEST', 400);
			}
			exchange.quoteBalance = addDecimals(exchange.quoteBalance, multiplyDecimals(executed, fillPrice));
			working.soldQty = addDecimals(working.soldQty, executed);
			working.orderRefs.sell = deriveRef('order', [working.loanRef, 'sell', executed, fillPrice]);
			working.state = compareDecimals(working.soldQty, working.borrowedQty) >= 0 ? 'sold' : 'sell_partial';
			working.pendingAttempt = null;
			working.requiresReconciliation = false;
			working.lastCompletedAttemptId = attemptId;
			if (compareDecimals(executed, qty) < 0) counters.partialFills += 1;
			counters.sellSuccesses += 1;
			lastErrorCategory = 'NONE';
			refreshDerived(working);
			await persistMutation(working, { exchangePatch: { quoteBalance: exchange.quoteBalance } });
			return sanitize(working);
		},

		async buyback({ loanRef, quantity, price } = {}) {
			requireEnabled();
			requireSimulatorMode();
			await ensureHydrated();
			const active = requireRecord(loanRef);
			assertNotIndeterminate(active);
			assertLoanVerifiable(active);
			const qty = readPositive(quantity, 'quantity');
			const fillPrice = readPositive(price, 'price');
			const notional = multiplyDecimals(qty, fillPrice);
			await preflight({ symbol: active.symbol, scope: MARGIN_SCOPE, notional });
			const latest = requireRecord(loanRef);
			assertNotIndeterminate(latest);
			const outstanding = subtractDecimals(latest.soldQty, latest.repurchasedQty);
			if (compareDecimals(outstanding, qty) < 0) {
				counters.buybackAttempts += 1;
				setError('MARGIN_INSUFFICIENT_INVENTORY');
				countFailure();
				throw new BinanceMarginServiceError(
					'buyback quantity exceeds the outstanding short',
					'MARGIN_INSUFFICIENT_INVENTORY',
					409,
				);
			}
			if (compareDecimals(exchange.quoteBalance, notional) === null) {
				unverifiableState('Binance Margin quote balance could not be verified');
			}
			if (compareDecimals(exchange.quoteBalance, notional) < 0) {
				counters.buybackAttempts += 1;
				setError('MARGIN_INSUFFICIENT_BALANCE');
				countFailure();
				throw new BinanceMarginServiceError(
					'insufficient quote balance to cover the buyback',
					'MARGIN_INSUFFICIENT_BALANCE',
					409,
				);
			}

			const attemptId = deriveRef('attempt', [latest.loanRef, 'buyback', latest.version, clock(), crypto.randomUUID()]);
			let reserveResult;
			try {
				reserveResult = await reservationService.reserveMutation({
					loanRef: latest.loanRef,
					action: 'buyback',
					attemptId,
					expectedVersion: latest.version,
				});
				storageUnavailable = false;
			} catch (error) {
				throw mapStorageError(error);
			}
			if (reserveResult.outcome === 'not_found') {
				setError('MARGIN_UNKNOWN_LOAN');
				countFailure();
				throw new BinanceMarginRequestError('loan reference was not found', 'MARGIN_UNKNOWN_LOAN', 404);
			}
			if (reserveResult.outcome !== 'reserved') {
				if (reserveResult.loan) loans.set(latest.loanRef, clone(reserveResult.loan));
				assertNotIndeterminate(reserveResult.loan || latest);
			}
			const working = clone(reserveResult.loan);
			loans.set(working.loanRef, clone(working));

			counters.buybackAttempts += 1;
			if (takeEffect('buybackError')) {
				working.state = 'buyback_failed';
				working.requiresReconciliation = true;
				working.pendingAttempt = {
					attemptId,
					action: 'buyback',
					status: 'AMBIGUOUS',
					updatedAt: new Date(clock()).toISOString(),
				};
				setError('MARGIN_ORDER_FAILED');
				countFailure();
				refreshDerived(working);
				await persistMutation(working, { failed: true });
				return sanitize(working);
			}
			accrueInterest(working);
			const fillValue = takeEffect('buybackFill');
			const fill = fillValue && typeof fillValue === 'object' ? fillValue : {};
			const executed = fill.executedQty !== undefined ? String(fill.executedQty).trim() : qty;
			if (!isPositiveDecimal(executed) || compareDecimals(executed, qty) > 0) {
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('buyback fill quantity is invalid', 'MARGIN_INVALID_REQUEST', 400);
			}
			exchange.quoteBalance = subtractDecimals(exchange.quoteBalance, multiplyDecimals(executed, fillPrice));
			working.repurchasedQty = addDecimals(working.repurchasedQty, executed);
			working.orderRefs.buyback = deriveRef('order', [working.loanRef, 'buyback', executed, fillPrice]);
			working.state = compareDecimals(working.repurchasedQty, working.soldQty) >= 0 ? 'buyback_filled' : 'buyback_partial';
			working.pendingAttempt = null;
			working.requiresReconciliation = false;
			working.lastCompletedAttemptId = attemptId;
			if (compareDecimals(executed, qty) < 0) counters.partialFills += 1;
			counters.buybackSuccesses += 1;
			lastErrorCategory = 'NONE';
			refreshDerived(working);
			await persistMutation(working, { exchangePatch: { quoteBalance: exchange.quoteBalance } });
			return sanitize(working);
		},

		async repay({ loanRef } = {}) {
			requireEnabled();
			requireSimulatorMode();
			await ensureHydrated();
			const active = requireRecord(loanRef);
			assertNotIndeterminate(active);
			assertLoanVerifiable(active);
			const working = clone(active);
			accrueInterest(working);
			refreshDerived(working);
			// Separate debt-reducing repayment validation from the entry exposure
			// cap so loans opened at maxNotional remain repayable after interest.
			await preflight({
				symbol: working.symbol,
				scope: MARGIN_SCOPE,
				notional: working.residualDebt,
				enforceMaxNotional: false,
			});
			const latest = requireRecord(loanRef);
			assertNotIndeterminate(latest);
			if (compareDecimals(working.soldQty, working.repurchasedQty) !== 0) {
				counters.repayAttempts += 1;
				countFailure();
				throw new BinanceMarginServiceError('the short must be fully bought back before repayment', 'MARGIN_BUYBACK_INCOMPLETE', 409);
			}
			const fillValue = takeEffect('repayFill');
			const fill = fillValue && typeof fillValue === 'object' ? fillValue : {};
			const principalPart = fill.principal !== undefined
				? String(fill.principal).trim()
				: working.principal;
			const interestPart = fill.interest !== undefined
				? String(fill.interest).trim()
				: working.interest;
			if (!decimalParts(principalPart) || compareDecimals(principalPart, '0') < 0 || compareDecimals(principalPart, working.principal) > 0
				|| !decimalParts(interestPart) || compareDecimals(interestPart, '0') < 0 || compareDecimals(interestPart, working.interest) > 0
				|| compareDecimals(addDecimals(principalPart, interestPart), '0') <= 0) {
				counters.repayAttempts += 1;
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('repay amounts are invalid', 'MARGIN_INVALID_REQUEST', 400);
			}
			// Principal is settled by returning borrowed base (repaidQty), which
			// was never credited to quoteBalance; only the interest portion is
			// payable in quote. Accrual above ensures interestPart is current.
			if (compareDecimals(exchange.quoteBalance, interestPart) === null) {
				unverifiableState('Binance Margin quote balance could not be verified');
			}
			if (compareDecimals(exchange.quoteBalance, interestPart) < 0) {
				counters.repayAttempts += 1;
				setError('MARGIN_INSUFFICIENT_BALANCE');
				countFailure();
				throw new BinanceMarginServiceError('insufficient quote balance to repay debt', 'MARGIN_INSUFFICIENT_BALANCE', 409);
			}

			const attemptId = deriveRef('attempt', [latest.loanRef, 'repay', latest.version, clock(), crypto.randomUUID()]);
			let reserveResult;
			try {
				reserveResult = await reservationService.reserveMutation({
					loanRef: latest.loanRef,
					action: 'repay',
					attemptId,
					expectedVersion: latest.version,
				});
				storageUnavailable = false;
			} catch (error) {
				throw mapStorageError(error);
			}
			if (reserveResult.outcome === 'not_found') {
				setError('MARGIN_UNKNOWN_LOAN');
				countFailure();
				throw new BinanceMarginRequestError('loan reference was not found', 'MARGIN_UNKNOWN_LOAN', 404);
			}
			if (reserveResult.outcome !== 'reserved') {
				if (reserveResult.loan) loans.set(latest.loanRef, clone(reserveResult.loan));
				assertNotIndeterminate(reserveResult.loan || latest);
			}
			// Preserve accrued interest/lastAccrualMs computed above while taking
			// durable pendingAttempt & version from reservation.
			working.pendingAttempt = clone(reserveResult.loan.pendingAttempt);
			working.lastAttemptId = reserveResult.loan.lastAttemptId;
			working.version = reserveResult.loan.version;
			loans.set(working.loanRef, clone(working));

			counters.repayAttempts += 1;
			if (takeEffect('repayError')) {
				working.state = 'repay_failed';
				working.requiresReconciliation = true;
				working.pendingAttempt = {
					attemptId,
					action: 'repay',
					status: 'AMBIGUOUS',
					updatedAt: new Date(clock()).toISOString(),
				};
				setError('MARGIN_REPAY_FAILED');
				countFailure();
				refreshDerived(working);
				await persistMutation(working, { failed: true });
				return sanitize(working);
			}
			exchange.quoteBalance = subtractDecimals(exchange.quoteBalance, interestPart);
			working.principal = subtractDecimals(working.principal, principalPart);
			working.interest = subtractDecimals(working.interest, interestPart);
			working.repaid = addDecimals(working.repaid, addDecimals(principalPart, interestPart));
			// The final principal payment settles against the exact remaining
			// borrowed base instead of another truncated quotient, so repeated
			// divisions (e.g. price 3) cannot strand inventory at zero debt.
			const returnedBase = compareDecimals(working.principal, '0') === 0
				? subtractDecimals(working.borrowedQty, working.repaidQty)
				: divideDecimals(principalPart, working.entryPrice);
			working.repaidQty = addDecimals(working.repaidQty, returnedBase);
			working.orderRefs.repay = deriveRef('repay', [working.loanRef, principalPart, interestPart]);
			working.state = compareDecimals(addDecimals(working.principal, working.interest), '0') === 0 ? 'repaid' : 'repay_partial';
			working.pendingAttempt = null;
			working.requiresReconciliation = false;
			working.lastCompletedAttemptId = attemptId;
			counters.repaySuccesses += 1;
			lastErrorCategory = 'NONE';
			refreshDerived(working);
			await persistMutation(working, { exchangePatch: { quoteBalance: exchange.quoteBalance } });
			return sanitize(working);
		},

		async reconcile({ loanRef, attemptId } = {}) {
			requireEnabled();
			requireSimulatorMode();
			await ensureHydrated();
			const active = requireRecord(loanRef);
			assertLoanVerifiable(active);
			if (takeEffect('reconcileUnavailable')) {
				active.requiresReconciliation = true;
				setError('MARGIN_RECONCILIATION_UNAVAILABLE');
				countFailure();
				refreshDerived(active);
				await persistMutation(active, { failed: true }).catch(() => {});
				throw new BinanceMarginServiceError(
					'exchange reconciliation is unavailable; margin state remains indeterminate',
					'MARGIN_RECONCILIATION_UNAVAILABLE',
					503,
				);
			}

			try {
				assertVerifiableExchangeState({ requireMinimumMarginRatio: false });
			} catch (error) {
				active.requiresReconciliation = true;
				refreshDerived(active);
				await persistMutation(active, { failed: true }).catch(() => {});
				throw error;
			}

			const expectedAttemptId = (active.pendingAttempt && active.pendingAttempt.attemptId)
				|| active.lastAttemptId
				|| null;
			if (attemptId !== undefined) {
				if (typeof attemptId !== 'string' || !attemptId.trim() || !expectedAttemptId || attemptId.trim() !== expectedAttemptId) {
					active.requiresReconciliation = true;
					setError('MARGIN_RECONCILIATION_UNAVAILABLE');
					countFailure();
					refreshDerived(active);
					await persistMutation(active, { failed: true }).catch(() => {});
					throw new BinanceMarginServiceError(
						'reconciliation attemptId does not match the pending attempt',
						'MARGIN_RECONCILIATION_UNAVAILABLE',
						503,
					);
				}
			}

			const attemptEvidenceMap = exchange.attemptEvidence && typeof exchange.attemptEvidence === 'object'
				? exchange.attemptEvidence
				: null;
			let attemptEvidence = null;
			if (attemptEvidenceMap && Object.keys(attemptEvidenceMap).length > 0) {
				attemptEvidence = expectedAttemptId ? attemptEvidenceMap[expectedAttemptId] : null;
				if (!attemptEvidence || typeof attemptEvidence !== 'object'
					|| (attemptEvidence.attemptId && attemptEvidence.attemptId !== expectedAttemptId)
					|| (attemptEvidence.loanRef && attemptEvidence.loanRef !== active.loanRef)) {
					active.requiresReconciliation = true;
					setError('MARGIN_RECONCILIATION_UNAVAILABLE');
					countFailure();
					refreshDerived(active);
					await persistMutation(active, { failed: true }).catch(() => {});
					throw new BinanceMarginServiceError(
						'no terminal reconciliation evidence matches the pending attempt',
						'MARGIN_RECONCILIATION_UNAVAILABLE',
						503,
					);
				}
			}

			const rawLoanState = exchange.loanStates && exchange.loanStates[active.loanRef];
			let stateEvidence = attemptEvidence;
			let confirmedState = null;
			if (rawLoanState && typeof rawLoanState === 'object') {
				if (rawLoanState.attemptId && rawLoanState.attemptId !== expectedAttemptId) {
					active.requiresReconciliation = true;
					setError('MARGIN_RECONCILIATION_UNAVAILABLE');
					countFailure();
					refreshDerived(active);
					await persistMutation(active, { failed: true }).catch(() => {});
					throw new BinanceMarginServiceError(
						'exchange loanStates evidence belongs to a different attempt',
						'MARGIN_RECONCILIATION_UNAVAILABLE',
						503,
					);
				}
				stateEvidence = stateEvidence || rawLoanState;
				if (typeof rawLoanState.state === 'string' && rawLoanState.state.length > 0) {
					confirmedState = rawLoanState.state;
				}
			} else if (typeof rawLoanState === 'string' && rawLoanState.length > 0) {
				confirmedState = rawLoanState;
			}
			if (!confirmedState && attemptEvidence && typeof attemptEvidence.state === 'string' && attemptEvidence.state.length > 0) {
				confirmedState = attemptEvidence.state;
			}

			const outcome = stateEvidence && typeof stateEvidence.outcome === 'string' ? stateEvidence.outcome : null;
			const isBorrowNotPlaced = outcome === 'not_placed' && ['indeterminate', 'borrow_requested'].includes(active.state);

			const exchangeDebt = exchange.debts && exchange.debts[active.loanRef] !== undefined
				? exchange.debts[active.loanRef]
				: (stateEvidence && stateEvidence.debt !== undefined ? stateEvidence.debt : undefined);
			if (exchangeDebt !== undefined) {
				const expectedDebt = isBorrowNotPlaced ? '0' : active.residualDebt;
				if (!isNonNegativeDecimal(exchangeDebt) || compareDecimals(exchangeDebt, expectedDebt) !== 0) {
					active.requiresReconciliation = true;
					setError('MARGIN_RECONCILIATION_UNAVAILABLE');
					countFailure();
					refreshDerived(active);
					await persistMutation(active, { failed: true }).catch(() => {});
					throw new BinanceMarginServiceError(
						'exchange debt does not match the local ledger; refusing to retry',
						'MARGIN_RECONCILIATION_UNAVAILABLE',
						503,
					);
				}
			}

			let nextState = confirmedState;
			if (!nextState) {
				if (isBorrowNotPlaced) {
					nextState = 'failed';
				} else if (active.state === 'indeterminate' || active.state === 'borrow_requested') {
					nextState = 'borrowed';
				} else if (active.state === 'sell_failed') {
					nextState = 'sell_ready';
				} else if (active.state === 'buyback_failed') {
					nextState = 'buyback_ready';
				} else if (active.state === 'repay_failed') {
					nextState = 'repay_ready';
				} else {
					nextState = active.state;
				}
			}

			if (['indeterminate', 'borrow_requested', 'sell_failed', 'buyback_failed', 'repay_failed'].includes(nextState)) {
				active.requiresReconciliation = true;
				setError('MARGIN_RECONCILIATION_UNAVAILABLE');
				countFailure();
				refreshDerived(active);
				await persistMutation(active, { failed: true }).catch(() => {});
				throw new BinanceMarginServiceError(
					'exchange reconciliation returned a non-terminal indeterminate state',
					'MARGIN_RECONCILIATION_UNAVAILABLE',
					503,
				);
			}

			if (isBorrowNotPlaced && nextState === 'failed') {
				active.borrowedQty = '0';
				active.availableInventory = '0';
				active.principal = '0';
				active.interest = '0';
				active.residualDebt = '0';
			}

			const projectedInventory = subtractDecimals(
				addDecimals(active.borrowedQty, active.repurchasedQty),
				addDecimals(active.soldQty, active.repaidQty),
			);
			const projectedDebt = addDecimals(active.principal, active.interest);
			if (['repaid', 'failed'].includes(nextState)
				&& (compareDecimals(projectedDebt, '0') !== 0 || compareDecimals(projectedInventory, '0') !== 0)) {
				active.requiresReconciliation = true;
				setError('MARGIN_RECONCILIATION_UNAVAILABLE');
				countFailure();
				refreshDerived(active);
				await persistMutation(active, { failed: true }).catch(() => {});
				throw new BinanceMarginServiceError(
					'terminal reconciliation state conflicts with outstanding debt or inventory',
					'MARGIN_RECONCILIATION_UNAVAILABLE',
					503,
				);
			}

			counters.reconciliations += 1;
			active.state = nextState;
			active.requiresReconciliation = false;
			active.pendingAttempt = null;
			if (expectedAttemptId) active.lastCompletedAttemptId = expectedAttemptId;
			lastErrorCategory = 'NONE';
			refreshDerived(active);
			try {
				await reservationService.commitReconcile({
					loan: active,
					keyHash: active.idempotencyKeyHash || null,
					idempotencyState: nextState === 'failed' ? 'REJECTED' : 'COMPLETED',
					counters,
					lastErrorCategory,
					activeLoanRef: record ? record.loanRef : active.loanRef,
				});
				storageUnavailable = false;
			} catch (error) {
				throw mapStorageError(error);
			}
			return sanitize(active);
		},

		getPosition({ loanRef } = {}) {
			return sanitize(requireRecord(loanRef));
		},

		snapshot() {
			return {
				version: 1,
				clockMs: clock(),
				record: record ? clone(record) : null,
				loans: Array.from(loans.entries()).map(([key, value]) => [key, clone(value)]),
				idempotencyKeys: Array.from(idempotencyKeys.entries()).map(([key, value]) => [key, clone(value)]),
				counters: clone(counters),
				lastErrorCategory,
				pauseOverride: clone(pauseOverride),
				control: typeof controlService.snapshot === 'function' ? controlService.snapshot() : clone(controlSnapshot),
				exchange: clone(exchange),
			};
		},
	};

	function hydrate(saved) {
		if (!saved || typeof saved !== 'object') return;
		if (saved.control && typeof controlService.restore === 'function') controlService.restore(saved.control);
		if (saved.pauseOverride !== undefined) pauseOverride = clone(saved.pauseOverride);
		if (saved.exchange && typeof saved.exchange === 'object') exchange = { ...exchange, ...saved.exchange };
		if (Array.isArray(saved.loans)) {
			for (const [key, value] of saved.loans) loans.set(key, clone(value));
		}
		if (Array.isArray(saved.idempotencyKeys)) {
			for (const [key, value] of saved.idempotencyKeys) {
				const keyHash = /^[a-f0-9]{64}$/i.test(String(key)) ? key : hashValue(key);
				idempotencyKeys.set(keyHash, clone(value));
				borrowReservations.set(keyHash, { fingerprint: value.fingerprint, loanRef: value.loanRef, promise: Promise.resolve(null), settled: true });
			}
		}
		if (saved.record && loans.has(saved.record.loanRef)) {
			record = loans.get(saved.record.loanRef);
		} else if (saved.record) {
			record = clone(saved.record);
			loans.set(record.loanRef, record);
		}
		// A restored snapshot must project the outstanding loan, not whichever
		// historical loan the saved record happened to point at.
		record = [...loans.values()].find(isOutstandingLoan) || record;
		if (saved.counters && typeof saved.counters === 'object') {
			for (const key of Object.keys(counters)) {
				if (Number.isFinite(saved.counters[key])) counters[key] = saved.counters[key];
			}
		}
		if (typeof saved.lastErrorCategory === 'string') lastErrorCategory = saved.lastErrorCategory;
	}

	hydrate(options.initialState);
	return service;
}

const binanceMarginAdapter = createBinanceMarginAdapter();

module.exports = {
	BinanceMarginRequestError,
	BinanceMarginServiceError,
	MARGIN_MODES,
	MARGIN_SCOPE,
	createBinanceMarginAdapter,
	binanceMarginAdapter,
};
