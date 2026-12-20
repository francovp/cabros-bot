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
 * The simulator keeps a truthful liability ledger. A short is not flat until
 * borrowed inventory is repurchased/returned AND principal plus interest are
 * repaid; a failed or indeterminate step blocks every further mutation until
 * `reconcile()` confirms the exchange state. All decimal arithmetic is
 * BigInt fixed-point, matching the Spot trading services (no float rounding).
 */

const crypto = require('crypto');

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
		restore(saved) { if (saved && typeof saved === 'object') state = clone(saved); },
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
	let exchange = { ...defaultExchange, ...(options.exchange && typeof options.exchange === 'object' ? options.exchange : {}) };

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
	let controlSnapshot = {
		paused: false, unavailable: false, inactive: false, storage: 'memory',
		pausedBy: null, pausedAt: null, pausedReason: null,
		lastChangedAt: null, lastChangedBy: null, lastAction: null,
	};

	function setError(category) {
		lastErrorCategory = ERROR_CATEGORIES.includes(category) ? category : 'MARGIN_INVALID_REQUEST';
	}

	function countFailure() {
		counters.failures += 1;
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
			if (!snapshot || typeof snapshot !== 'object'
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

	async function preflight({ symbol, scope, notional, enforceNotionalCap = true } = {}) {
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

		if (exchange.available !== true || exchange.balancesAvailable !== true || exchange.debtVerified !== true) {
			unverifiableState('Binance Margin balances, debt or exchange availability could not be verified');
		}
		// Every numeric exchange/config field a mutation will arithmetic on
		// must be verifiable first: compareDecimals() returns null for
		// malformed values, and a null comparison must never read as
		// "within limits" or silently collapse a balance to '0'.
		assertDecimalVerifiable(exchange.borrowableQty, 'Binance Margin borrowable quantity could not be verified');
		assertDecimalVerifiable(exchange.quoteBalance, 'Binance Margin quote balance could not be verified');
		assertDecimalVerifiable(exchange.marginRatio, 'Binance Margin ratio could not be verified');
		assertDecimalVerifiable(minMarginRatio, 'Binance Margin minimum ratio configuration could not be verified');
		assertDecimalVerifiable(maxNotional, 'Binance Margin maximum notional configuration could not be verified');
		if (compareDecimals(exchange.marginRatio, minMarginRatio) < 0) {
			setError('MARGIN_MINIMUM_NOT_MET');
			countFailure();
			throw new BinanceMarginRequestError(
				`Binance Margin ratio is below the configured minimum of ${minMarginRatio}`,
				'MARGIN_MINIMUM_NOT_MET',
				400,
			);
		}
		if (notional !== undefined) {
			if (!isPositiveDecimal(notional)) {
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('notional must be a positive decimal', 'MARGIN_INVALID_REQUEST', 400);
			}
			// The cap bounds new entry exposure only. Repayment passes
			// enforceNotionalCap:false: accrued interest can legitimately push
			// an opened-at-cap loan above maxNotional, and debt-reducing
			// repayment must never be blocked by the entry cap.
			if (enforceNotionalCap && compareDecimals(notional, maxNotional) > 0) {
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
		if (active.requiresReconciliation || active.state === 'indeterminate' || active.state === 'borrow_requested') {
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
	// no lastAccrualMs advance). Mutation-time accrual therefore agrees
	// exactly with what readers already saw. Malformed stored amounts fall
	// back to the stored values rather than a silently-zeroed projection.
	function projectedAccrual(active) {
		if (!active || !decimalParts(active.principal) || !decimalParts(active.interest)
			|| typeof active.lastAccrualMs !== 'number' || !Number.isFinite(active.lastAccrualMs)) {
			return { interest: active ? active.interest : '0', residualDebt: active ? active.residualDebt : '0' };
		}
		const elapsed = Math.max(0, Math.floor((clock() - active.lastAccrualMs) / HOUR_MS));
		if (elapsed === 0) return { interest: active.interest, residualDebt: active.residualDebt };
		const accrued = multiplyDecimals(multiplyDecimals(active.principal, String(interestRatePerHour)), String(elapsed));
		const interest = addDecimals(active.interest, accrued);
		return { interest, residualDebt: addDecimals(active.principal, interest) };
	}

	// A loan is outstanding until it reaches a terminal repaid/failed state
	// with reconciliation settled; a terminal-but-indeterminate record must
	// still block a new borrow and stay the status projection.
	function isOutstandingLoan(loan) {
		return Boolean(loan && (loan.requiresReconciliation || !['repaid', 'failed'].includes(loan.state)));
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

	function isFlat(active) {
		return compareDecimals(active.residualDebt, '0') === 0
			&& compareDecimals(active.availableInventory, '0') === 0
			&& active.requiresReconciliation === false
			&& !['borrow_requested', 'indeterminate', 'sell_failed', 'buyback_failed', 'repay_failed'].includes(active.state);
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

	const service = {
		getStatus() {
			const enabled = Boolean(enable());
			const pause = effectivePause();
			const blocked = Boolean(pause.paused || pause.unavailable);
			let status = 'ready';
			if (!enabled) status = 'disabled';
			else if (mode !== 'simulator') status = 'misconfigured';
			else if (pause.unavailable) status = 'unavailable';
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
			const loanRef = deriveRef('loan', [key, fingerprint]);

			const claimed = idempotencyKeys.get(key);
			if (claimed && claimed.fingerprint !== fingerprint) {
				setError('MARGIN_IDEMPOTENCY_CONFLICT');
				countFailure();
				throw new BinanceMarginServiceError(
					'idempotencyKey was already used for a different margin loan request',
					'MARGIN_IDEMPOTENCY_CONFLICT',
					409,
				);
			}
			const reservation = borrowReservations.get(key);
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
					borrowReservations.delete(key);
					idempotencyKeys.delete(key);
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
			let entryResolve;
			let entryReject;
			const entryPromise = new Promise((resolvePromise, rejectPromise) => {
				entryResolve = resolvePromise;
				entryReject = rejectPromise;
			});
			entryPromise.catch(() => {});
			const entry = { fingerprint, loanRef, promise: entryPromise, settled: false };
			borrowReservations.set(key, entry);
			// Claim the idempotency key synchronously with the reservation, so
			// a snapshot taken mid-preflight preserves the fingerprint: after
			// restart a conflicting reuse still conflicts instead of creating
			// a second loan under a key whose first attempt never landed.
			idempotencyKeys.set(key, { loanRef, fingerprint });
			try {
				await preflight({ symbol: normalizedSymbol, scope, notional });
				counters.borrowAttempts += 1;

				if (compareDecimals(exchange.borrowableQty, qty) === null) {
					unverifiableState('Binance Margin borrowable quantity could not be verified');
				}
				if (compareDecimals(exchange.borrowableQty, qty) < 0) {
					setError('MARGIN_INSUFFICIENT_BORROWABLE');
					countFailure();
					throw new BinanceMarginServiceError(
						'insufficient borrowable inventory; no margin loan was created',
						'MARGIN_INSUFFICIENT_BORROWABLE',
						409,
					);
				}

				const borrowIndeterminate = Boolean(takeEffect('borrowIndeterminate'));
				const at = new Date(clock()).toISOString();
				const active = {
					loanRef,
					requestFingerprint: fingerprint,
					symbol: normalizedSymbol,
					scope: MARGIN_SCOPE,
					state: borrowIndeterminate ? 'indeterminate' : 'borrowed',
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
					requiresReconciliation: borrowIndeterminate,
					version: 1,
					createdAt: at,
					updatedAt: at,
					lastAccrualMs: clock(),
					entryPrice,
					flat: false,
					complete: false,
				};
				refreshDerived(active);
				idempotencyKeys.set(key, { loanRef, fingerprint });
				if (!borrowIndeterminate) {
					counters.borrowSuccesses += 1;
					lastErrorCategory = 'NONE';
				} else {
					setError('MARGIN_RECONCILIATION_REQUIRED');
				}
				entry.settled = true;
				const result = sanitize(loans.get(loanRef));
				entryResolve(result);
				return result;
			} catch (error) {
				borrowReservations.delete(key);
				// A definitively rejected attempt releases its claim so the key
				// can be reused; only a snapshot taken before this catch (a
				// restart mid-preflight) keeps the claim, handled on restore.
				if (!loans.has(loanRef)) idempotencyKeys.delete(key);
				entryReject(error);
				throw error;
			}
		},

		async sell({ loanRef, quantity, price } = {}) {
			const active = requireRecord(loanRef);
			assertNotIndeterminate(active);
			assertLoanVerifiable(active);
			const qty = readPositive(quantity, 'quantity');
			const fillPrice = readPositive(price, 'price');
			const notional = multiplyDecimals(qty, fillPrice);
			await preflight({ symbol: active.symbol, scope: MARGIN_SCOPE, notional });
			assertNotIndeterminate(active);
			counters.sellAttempts += 1;
			if (compareDecimals(active.availableInventory, qty) < 0) {
				setError('MARGIN_INSUFFICIENT_INVENTORY');
				countFailure();
				throw new BinanceMarginServiceError(
					'insufficient borrowed inventory for the short sell',
					'MARGIN_INSUFFICIENT_INVENTORY',
					409,
				);
			}
			if (takeEffect('sellError')) {
				active.state = 'sell_failed';
				active.requiresReconciliation = true;
				setError('MARGIN_ORDER_FAILED');
				countFailure();
				refreshDerived(active);
				return sanitize(active);
			}
			accrueInterest(active);
			const fillValue = takeEffect('sellFill');
			const fill = fillValue && typeof fillValue === 'object' ? fillValue : {};
			const executed = fill.executedQty !== undefined ? String(fill.executedQty).trim() : qty;
			if (!isPositiveDecimal(executed) || compareDecimals(executed, qty) > 0) {
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('sell fill quantity is invalid', 'MARGIN_INVALID_REQUEST', 400);
			}
			exchange.quoteBalance = addDecimals(exchange.quoteBalance, multiplyDecimals(executed, fillPrice));
			active.soldQty = addDecimals(active.soldQty, executed);
			active.orderRefs.sell = deriveRef('order', [active.loanRef, 'sell', executed, fillPrice]);
			active.state = compareDecimals(active.soldQty, active.borrowedQty) >= 0 ? 'sold' : 'sell_partial';
			if (compareDecimals(executed, qty) < 0) counters.partialFills += 1;
			counters.sellSuccesses += 1;
			lastErrorCategory = 'NONE';
			refreshDerived(active);
			return sanitize(active);
		},

		async buyback({ loanRef, quantity, price } = {}) {
			const active = requireRecord(loanRef);
			assertNotIndeterminate(active);
			assertLoanVerifiable(active);
			const qty = readPositive(quantity, 'quantity');
			const fillPrice = readPositive(price, 'price');
			const notional = multiplyDecimals(qty, fillPrice);
			await preflight({ symbol: active.symbol, scope: MARGIN_SCOPE, notional });
			assertNotIndeterminate(active);
			counters.buybackAttempts += 1;
			const outstanding = subtractDecimals(active.soldQty, active.repurchasedQty);
			if (compareDecimals(outstanding, qty) < 0) {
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
				setError('MARGIN_INSUFFICIENT_BALANCE');
				countFailure();
				throw new BinanceMarginServiceError(
					'insufficient quote balance to cover the buyback',
					'MARGIN_INSUFFICIENT_BALANCE',
					409,
				);
			}
			if (takeEffect('buybackError')) {
				active.state = 'buyback_failed';
				active.requiresReconciliation = true;
				setError('MARGIN_ORDER_FAILED');
				countFailure();
				refreshDerived(active);
				return sanitize(active);
			}
			accrueInterest(active);
			const fillValue = takeEffect('buybackFill');
			const fill = fillValue && typeof fillValue === 'object' ? fillValue : {};
			const executed = fill.executedQty !== undefined ? String(fill.executedQty).trim() : qty;
			if (!isPositiveDecimal(executed) || compareDecimals(executed, qty) > 0) {
				setError('MARGIN_INVALID_REQUEST');
				countFailure();
				throw new BinanceMarginRequestError('buyback fill quantity is invalid', 'MARGIN_INVALID_REQUEST', 400);
			}
			exchange.quoteBalance = subtractDecimals(exchange.quoteBalance, multiplyDecimals(executed, fillPrice));
			active.repurchasedQty = addDecimals(active.repurchasedQty, executed);
			active.orderRefs.buyback = deriveRef('order', [active.loanRef, 'buyback', executed, fillPrice]);
			active.state = compareDecimals(active.repurchasedQty, active.soldQty) >= 0 ? 'buyback_filled' : 'buyback_partial';
			if (compareDecimals(executed, qty) < 0) counters.partialFills += 1;
			counters.buybackSuccesses += 1;
			lastErrorCategory = 'NONE';
			refreshDerived(active);
			return sanitize(active);
		},

		async repay({ loanRef } = {}) {
			const active = requireRecord(loanRef);
			assertNotIndeterminate(active);
			assertLoanVerifiable(active);
			accrueInterest(active);
			refreshDerived(active);
			await preflight({
				symbol: active.symbol, scope: MARGIN_SCOPE, notional: active.residualDebt, enforceNotionalCap: false,
			});
			assertNotIndeterminate(active);
			counters.repayAttempts += 1;
			if (compareDecimals(active.soldQty, active.repurchasedQty) !== 0) {
				setError('MARGIN_BUYBACK_INCOMPLETE');
				countFailure();
				throw new BinanceMarginServiceError('the short must be fully bought back before repayment', 'MARGIN_BUYBACK_INCOMPLETE', 409);
			}
			const fillValue = takeEffect('repayFill');
			const fill = fillValue && typeof fillValue === 'object' ? fillValue : {};
			const principalPart = fill.principal !== undefined
				? String(fill.principal).trim()
				: active.principal;
			const interestPart = fill.interest !== undefined
				? String(fill.interest).trim()
				: active.interest;
			if (!decimalParts(principalPart) || compareDecimals(principalPart, '0') < 0 || compareDecimals(principalPart, active.principal) > 0
				|| !decimalParts(interestPart) || compareDecimals(interestPart, '0') < 0 || compareDecimals(interestPart, active.interest) > 0
				|| compareDecimals(addDecimals(principalPart, interestPart), '0') <= 0) {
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
				setError('MARGIN_INSUFFICIENT_BALANCE');
				countFailure();
				throw new BinanceMarginServiceError('insufficient quote balance to repay debt', 'MARGIN_INSUFFICIENT_BALANCE', 409);
			}
			if (takeEffect('repayError')) {
				active.state = 'repay_failed';
				active.requiresReconciliation = true;
				setError('MARGIN_REPAY_FAILED');
				countFailure();
				refreshDerived(active);
				return sanitize(active);
			}
			exchange.quoteBalance = subtractDecimals(exchange.quoteBalance, interestPart);
			active.principal = subtractDecimals(active.principal, principalPart);
			active.interest = subtractDecimals(active.interest, interestPart);
			active.repaid = addDecimals(active.repaid, addDecimals(principalPart, interestPart));
			// The final principal payment settles against the exact remaining
			// borrowed base instead of another truncated quotient, so repeated
			// divisions (e.g. price 3) cannot strand inventory at zero debt.
			const returnedBase = compareDecimals(active.principal, '0') === 0
				? subtractDecimals(active.borrowedQty, active.repaidQty)
				: divideDecimals(principalPart, active.entryPrice);
			active.repaidQty = addDecimals(active.repaidQty, returnedBase);
			active.orderRefs.repay = deriveRef('repay', [active.loanRef, principalPart, interestPart]);
			active.state = compareDecimals(addDecimals(active.principal, active.interest), '0') === 0 ? 'repaid' : 'repay_partial';
			counters.repaySuccesses += 1;
			lastErrorCategory = 'NONE';
			refreshDerived(active);
			return sanitize(active);
		},

		async reconcile({ loanRef } = {}) {
			requireEnabled();
			const active = requireRecord(loanRef);
			assertLoanVerifiable(active);
			if (takeEffect('reconcileUnavailable')) {
				active.requiresReconciliation = true;
				setError('MARGIN_RECONCILIATION_UNAVAILABLE');
				countFailure();
				refreshDerived(active);
				throw new BinanceMarginServiceError(
					'exchange reconciliation is unavailable; margin state remains indeterminate',
					'MARGIN_RECONCILIATION_UNAVAILABLE',
					503,
				);
			}
			counters.reconciliations += 1;
			const exchangeDebt = exchange.debts && exchange.debts[active.loanRef];
			if (exchangeDebt !== undefined && compareDecimals(exchangeDebt, active.residualDebt) !== 0) {
				active.requiresReconciliation = true;
				setError('MARGIN_RECONCILIATION_UNAVAILABLE');
				countFailure();
				refreshDerived(active);
				throw new BinanceMarginServiceError(
					'exchange debt does not match the local ledger; refusing to retry',
					'MARGIN_RECONCILIATION_UNAVAILABLE',
					503,
				);
			}
			const confirmedState = exchange.loanStates && exchange.loanStates[active.loanRef];
			if (typeof confirmedState === 'string' && confirmedState.length > 0) {
				active.state = confirmedState;
			} else if (active.state === 'indeterminate' || active.state === 'borrow_requested') {
				active.state = 'borrowed';
			} else if (active.state === 'sell_failed') {
				active.state = 'sell_ready';
			} else if (active.state === 'buyback_failed') {
				active.state = 'buyback_ready';
			} else if (active.state === 'repay_failed') {
				active.state = 'repay_ready';
			}
			active.requiresReconciliation = false;
			lastErrorCategory = 'NONE';
			refreshDerived(active);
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
			for (const [key, value] of saved.idempotencyKeys) idempotencyKeys.set(key, clone(value));
			for (const [key, value] of idempotencyKeys.entries()) {
				borrowReservations.set(key, { fingerprint: value.fingerprint, loanRef: value.loanRef, promise: Promise.resolve(null), settled: true });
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
