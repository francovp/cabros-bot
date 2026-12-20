'use strict';

/**
 * Durable, hash-only Firestore persistence and atomic reservation layer for
 * the isolated Binance Margin simulator (issue #1604).
 *
 * Isolation guarantees:
 * - Uses dedicated `marginSimulator*` collections; never touches Spot
 *   `tradingControl/state`, `autoTradeReservations`, or `futuresSandbox*`.
 * - Never persists raw `idempotencyKey` values or credentials; idempotency
 *   records are keyed by SHA-256(idempotencyKey).
 * - Fails closed when Firestore is unavailable or a transaction cannot commit.
 */

const crypto = require('crypto');

const LOANS_COLLECTION = 'marginSimulatorLoans';
const IDEMPOTENCY_COLLECTION = 'marginSimulatorIdempotency';
const STATE_COLLECTION = 'marginSimulatorState';
const STATE_DOC_ID = 'default';

const SENSITIVE_FIELD_PATTERN = /(password|secret|token|api[-_]?key|authorization|cookie|dsn|webhookUrl|private[-_]?key|idempotencyKey)/i;

class BinanceMarginStorageError extends Error {
	constructor(message, code = 'MARGIN_STORAGE_UNAVAILABLE', statusCode = 503) {
		super(message);
		this.name = 'BinanceMarginStorageError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

function hashValue(value) {
	return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function sanitizeFirestoreValue(value) {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== 'object') return value;
	if (value instanceof Date) return value;
	if (value.constructor && (
		value.constructor.name === 'Timestamp'
		|| value.constructor.name === 'FieldValue'
		|| value._type === 'timestamp'
		|| value._type === 'serverTimestamp'
	)) return value;
	if (Array.isArray(value)) {
		return value.map(sanitizeFirestoreValue).filter((item) => item !== undefined);
	}
	const sanitized = {};
	for (const [key, child] of Object.entries(value)) {
		if (SENSITIVE_FIELD_PATTERN.test(key)) continue;
		const safeChild = sanitizeFirestoreValue(child);
		if (safeChild !== undefined) sanitized[key] = safeChild;
	}
	return sanitized;
}

function createBinanceMarginReservationService({
	getFirestore,
	now = Date.now,
	isOutstandingLoan = (loan) => Boolean(loan && (loan.requiresReconciliation || loan.pendingAttempt || !['repaid', 'failed'].includes(loan.state))),
} = {}) {
	function requireFirestore() {
		let firestore;
		try {
			firestore = typeof getFirestore === 'function' ? getFirestore() : null;
		} catch {
			firestore = null;
		}
		if (!firestore || typeof firestore.collection !== 'function' || typeof firestore.runTransaction !== 'function') {
			throw new BinanceMarginStorageError('Binance Margin simulator storage is unavailable');
		}
		return firestore;
	}

	async function loadState() {
		const firestore = requireFirestore();
		try {
			const [stateSnap, loansSnap, idempotencySnap] = await Promise.all([
				firestore.collection(STATE_COLLECTION).doc(STATE_DOC_ID).get(),
				firestore.collection(LOANS_COLLECTION).get(),
				firestore.collection(IDEMPOTENCY_COLLECTION).get(),
			]);
			const stateDoc = stateSnap && stateSnap.exists ? (stateSnap.data() || {}) : null;
			const loans = (loansSnap?.docs || []).map((doc) => ({
				loanRef: doc.id,
				...(typeof doc.data === 'function' ? doc.data() : doc),
			}));
			const idempotencyKeys = (idempotencySnap?.docs || []).map((doc) => ({
				keyHash: doc.id,
				...(typeof doc.data === 'function' ? doc.data() : doc),
			}));
			return { stateDoc, loans, idempotencyKeys };
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError('Binance Margin simulator state could not be loaded');
		}
	}

	async function seedState({ stateDoc, loans = [], idempotencyKeys = [] } = {}) {
		const firestore = requireFirestore();
		try {
			await firestore.runTransaction(async (transaction) => {
				const stateRef = firestore.collection(STATE_COLLECTION).doc(STATE_DOC_ID);
				const existingState = await transaction.get(stateRef);
				if (stateDoc && (!existingState || !existingState.exists)) {
					transaction.set(stateRef, sanitizeFirestoreValue({
						...stateDoc,
						updatedAt: new Date(now()).toISOString(),
					}));
				}
				for (const loan of loans) {
					if (!loan || !loan.loanRef) continue;
					const loanRef = firestore.collection(LOANS_COLLECTION).doc(loan.loanRef);
					const snap = await transaction.get(loanRef);
					if (!snap || !snap.exists) {
						transaction.set(loanRef, sanitizeFirestoreValue(loan));
					}
				}
				for (const entry of idempotencyKeys) {
					if (!entry || !entry.keyHash) continue;
					const idRef = firestore.collection(IDEMPOTENCY_COLLECTION).doc(entry.keyHash);
					const snap = await transaction.get(idRef);
					if (!snap || !snap.exists) {
						transaction.set(idRef, sanitizeFirestoreValue(entry));
					}
				}
			});
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError('Binance Margin simulator state could not be seeded');
		}
	}

	async function reserveBorrow({ keyHash, fingerprint, loan, attemptId, statePatch } = {}) {
		const firestore = requireFirestore();
		const idRef = firestore.collection(IDEMPOTENCY_COLLECTION).doc(keyHash);
		const loanRef = firestore.collection(LOANS_COLLECTION).doc(loan.loanRef);
		const stateRef = firestore.collection(STATE_COLLECTION).doc(STATE_DOC_ID);
		const createdAt = loan.createdAt || new Date(now()).toISOString();
		try {
			return await firestore.runTransaction(async (transaction) => {
				const [idSnap, loanSnap, allLoansSnap] = await Promise.all([
					transaction.get(idRef),
					transaction.get(loanRef),
					firestore.collection(LOANS_COLLECTION).get(),
				]);
				let replacePreflightClaim = false;
				if (idSnap && idSnap.exists) {
					const existingId = idSnap.data() || {};
					if (existingId.fingerprint !== fingerprint) {
						return { outcome: 'conflict' };
					}
					const targetLoanRef = existingId.loanRef || loan.loanRef;
					const targetSnap = targetLoanRef === loan.loanRef
						? loanSnap
						: await transaction.get(firestore.collection(LOANS_COLLECTION).doc(targetLoanRef));
					const existingLoan = targetSnap && targetSnap.exists ? (targetSnap.data() || {}) : null;
					if (!existingLoan && existingId.state === 'PREFLIGHT_CLAIMED') {
						replacePreflightClaim = true;
					} else {
						return { outcome: 'existing', idempotency: existingId, loan: existingLoan };
					}
				}
				if (loanSnap && loanSnap.exists) {
					const existingLoan = loanSnap.data() || {};
					if (existingLoan.requestFingerprint !== fingerprint) {
						return { outcome: 'conflict' };
					}
					return { outcome: 'existing', loan: existingLoan };
				}
				const existingLoans = (allLoansSnap?.docs || []).map((doc) => (
					typeof doc.data === 'function' ? doc.data() : doc
				));
				if (existingLoans.some(isOutstandingLoan)) {
					return { outcome: 'active_loan_exists' };
				}

				const pendingAttempt = {
					attemptId,
					action: 'borrow',
					status: 'RESERVED',
					createdAt,
				};
				const reservedLoan = sanitizeFirestoreValue({
					...loan,
					state: 'borrow_requested',
					requiresReconciliation: true,
					pendingAttempt,
					lastAttemptId: attemptId,
					version: 1,
					createdAt,
					updatedAt: createdAt,
				});
				const idRecord = sanitizeFirestoreValue({
					keyHash,
					fingerprint,
					loanRef: loan.loanRef,
					attemptId,
					state: 'RESERVED',
					createdAt,
					updatedAt: createdAt,
				});
				if (replacePreflightClaim) {
					transaction.set(idRef, idRecord);
				} else {
					transaction.create(idRef, idRecord);
				}
				transaction.create(loanRef, reservedLoan);
				transaction.set(stateRef, sanitizeFirestoreValue({
					...(statePatch || {}),
					activeLoanRef: loan.loanRef,
					updatedAt: createdAt,
				}), { merge: true });
				return { outcome: 'reserved', loan: reservedLoan, idempotency: idRecord };
			});
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError('Binance Margin borrow reservation could not be written');
		}
	}

	async function commitBorrow({ keyHash, loan, counters, lastErrorCategory, indeterminate } = {}) {
		const firestore = requireFirestore();
		const idRef = firestore.collection(IDEMPOTENCY_COLLECTION).doc(keyHash);
		const loanRef = firestore.collection(LOANS_COLLECTION).doc(loan.loanRef);
		const stateRef = firestore.collection(STATE_COLLECTION).doc(STATE_DOC_ID);
		const updatedAt = loan.updatedAt || new Date(now()).toISOString();
		try {
			return await firestore.runTransaction(async (transaction) => {
				const loanData = sanitizeFirestoreValue({
					...loan,
					updatedAt,
				});
				transaction.set(loanRef, loanData, { merge: true });
				transaction.set(idRef, sanitizeFirestoreValue({
					state: indeterminate ? 'AMBIGUOUS' : 'COMPLETED',
					updatedAt,
				}), { merge: true });
				transaction.set(stateRef, sanitizeFirestoreValue({
					activeLoanRef: loan.loanRef,
					counters,
					lastErrorCategory,
					updatedAt,
				}), { merge: true });
				return loanData;
			});
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError('Binance Margin borrow result could not be persisted');
		}
	}

	async function reserveMutation({ loanRef, action, attemptId, expectedVersion } = {}) {
		const firestore = requireFirestore();
		const ref = firestore.collection(LOANS_COLLECTION).doc(loanRef);
		const updatedAt = new Date(now()).toISOString();
		try {
			return await firestore.runTransaction(async (transaction) => {
				const snap = await transaction.get(ref);
				if (!snap || !snap.exists) {
					return { outcome: 'not_found' };
				}
				const current = snap.data() || {};
				if (current.requiresReconciliation || current.pendingAttempt
					|| ['indeterminate', 'borrow_requested', 'sell_failed', 'buyback_failed', 'repay_failed'].includes(current.state)) {
					return { outcome: 'reconciliation_required', loan: current };
				}
				if (expectedVersion !== undefined && current.version !== expectedVersion) {
					return { outcome: 'reconciliation_required', loan: current };
				}
				const pendingAttempt = {
					attemptId,
					action,
					status: 'RESERVED',
					createdAt: updatedAt,
				};
				const next = sanitizeFirestoreValue({
					...current,
					pendingAttempt,
					lastAttemptId: attemptId,
					version: Number(current.version || 0) + 1,
					updatedAt,
				});
				transaction.set(ref, next, { merge: true });
				return { outcome: 'reserved', loan: next };
			});
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError(`Binance Margin ${action} reservation could not be written`);
		}
	}

	async function commitMutation({ loan, exchangePatch, counters, lastErrorCategory, activeLoanRef } = {}) {
		const firestore = requireFirestore();
		const ref = firestore.collection(LOANS_COLLECTION).doc(loan.loanRef);
		const stateRef = firestore.collection(STATE_COLLECTION).doc(STATE_DOC_ID);
		const updatedAt = loan.updatedAt || new Date(now()).toISOString();
		try {
			return await firestore.runTransaction(async (transaction) => {
				const loanData = sanitizeFirestoreValue({
					...loan,
					updatedAt,
				});
				transaction.set(ref, loanData);
				const stateData = sanitizeFirestoreValue({
					activeLoanRef: activeLoanRef !== undefined ? activeLoanRef : loan.loanRef,
					counters,
					lastErrorCategory,
					...(exchangePatch ? { exchange: exchangePatch } : {}),
					updatedAt,
				});
				transaction.set(stateRef, stateData, { merge: true });
				return loanData;
			});
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError('Binance Margin mutation could not be persisted');
		}
	}

	async function commitReconcile({ loan, keyHash, idempotencyState, counters, lastErrorCategory, activeLoanRef } = {}) {
		const firestore = requireFirestore();
		const ref = firestore.collection(LOANS_COLLECTION).doc(loan.loanRef);
		const stateRef = firestore.collection(STATE_COLLECTION).doc(STATE_DOC_ID);
		const updatedAt = loan.updatedAt || new Date(now()).toISOString();
		try {
			return await firestore.runTransaction(async (transaction) => {
				const loanData = sanitizeFirestoreValue({
					...loan,
					updatedAt,
				});
				transaction.set(ref, loanData);
				if (keyHash && idempotencyState) {
					const idRef = firestore.collection(IDEMPOTENCY_COLLECTION).doc(keyHash);
					const idSnap = await transaction.get(idRef);
					if (idSnap && idSnap.exists) {
						transaction.set(idRef, sanitizeFirestoreValue({
							state: idempotencyState,
							updatedAt,
						}), { merge: true });
					}
				}
				transaction.set(stateRef, sanitizeFirestoreValue({
					activeLoanRef: activeLoanRef !== undefined ? activeLoanRef : loan.loanRef,
					counters,
					lastErrorCategory,
					updatedAt,
				}), { merge: true });
				return loanData;
			});
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError('Binance Margin reconciliation could not be persisted');
		}
	}

	async function persistState(patch = {}) {
		const firestore = requireFirestore();
		const stateRef = firestore.collection(STATE_COLLECTION).doc(STATE_DOC_ID);
		try {
			await stateRef.set(sanitizeFirestoreValue({
				...patch,
				updatedAt: new Date(now()).toISOString(),
			}), { merge: true });
		} catch (error) {
			if (error instanceof BinanceMarginStorageError) throw error;
			throw new BinanceMarginStorageError('Binance Margin state could not be persisted');
		}
	}

	return {
		hashValue,
		loadState,
		seedState,
		reserveBorrow,
		commitBorrow,
		reserveMutation,
		commitMutation,
		commitReconcile,
		persistState,
	};
}

module.exports = {
	LOANS_COLLECTION,
	IDEMPOTENCY_COLLECTION,
	STATE_COLLECTION,
	STATE_DOC_ID,
	BinanceMarginStorageError,
	hashValue,
	sanitizeFirestoreValue,
	createBinanceMarginReservationService,
};
