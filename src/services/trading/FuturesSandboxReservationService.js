'use strict';

// Durable, hash-only idempotency reservations for the isolated USDⓈ-M sandbox
// adapter. Modelled after BinanceBracketOrderStorageService: every reservation
// is keyed by SHA-256(idempotencyKey), the raw key is never persisted, and a
// concurrent or replayed request can only ever reuse the same deterministic
// client order id. This service is intentionally separate from the Spot
// reservation collections so a sandbox experiment can never touch the pilot.

const crypto = require('crypto');

const RESERVATION_COLLECTION = 'futuresSandboxReservations';
const ENTRY_CLAIM_COLLECTION = 'futuresSandboxEntryClaims';
const STATES = new Set(['RESERVED', 'SUBMITTED', 'COMPLETED', 'AMBIGUOUS', 'REJECTED']);
const SENSITIVE_FIELD_PATTERN = /(password|secret|token|api[-_]?key|authorization|cookie|dsn|webhookUrl|private[-_]?key|idempotencyKey)/i;

class FuturesSandboxStorageError extends Error {
	constructor(message, code = 'STORAGE_UNAVAILABLE', statusCode = 503) {
		super(message);
		this.name = 'FuturesSandboxStorageError';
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

function createFuturesSandboxReservationService({
	getFirestore,
	now = Date.now,
} = {}) {
	function requireFirestore() {
		let firestore;
		try {
			firestore = typeof getFirestore === 'function' ? getFirestore() : null;
		} catch {
			firestore = null;
		}
		if (!firestore || typeof firestore.collection !== 'function' || typeof firestore.runTransaction !== 'function') {
			// Execution is fail-closed: without a durable reservation no futures
			// order may be submitted.
			throw new FuturesSandboxStorageError('Sandbox futures reservation storage is unavailable');
		}
		return firestore;
	}

	function normalizeReservationInput(input = {}) {
		const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
		const fingerprint = typeof input.fingerprint === 'string' ? input.fingerprint.trim() : '';
		if (!idempotencyKey || idempotencyKey.length > 256 || !/^[a-f0-9]{64}$/i.test(fingerprint)) {
			throw new FuturesSandboxStorageError('Sandbox futures idempotency identity is invalid', 'INVALID_REQUEST', 400);
		}
		if (typeof input.clientOrderId !== 'string' || !/^[A-Za-z0-9._:-]{1,36}$/.test(input.clientOrderId)) {
			throw new FuturesSandboxStorageError('Sandbox futures client order id is invalid', 'INVALID_REQUEST', 400);
		}
		if (typeof input.symbol !== 'string' || !/^[A-Z0-9]{5,20}$/.test(input.symbol)) {
			throw new FuturesSandboxStorageError('Sandbox futures symbol is invalid', 'INVALID_REQUEST', 400);
		}
		return {
			keyHash: hashValue(idempotencyKey),
			fingerprint,
			clientOrderId: input.clientOrderId,
			symbol: input.symbol,
			action: String(input.action || 'unknown'),
			environment: String(input.environment || 'sandbox'),
		};
	}

	async function reserve(input = {}) {
		const normalized = normalizeReservationInput(input);
		const firestore = requireFirestore();
		const ref = firestore.collection(RESERVATION_COLLECTION).doc(normalized.keyHash);
		const timestamp = new Date(now());
		try {
			return await firestore.runTransaction(async (transaction) => {
				const snapshot = await transaction.get(ref);
				if (snapshot.exists) {
					const existing = snapshot.data() || {};
					if (existing.fingerprint !== normalized.fingerprint) {
						throw new FuturesSandboxStorageError(
							'Sandbox futures idempotency key was reused with a different request',
							'FUTURES_IDEMPOTENCY_CONFLICT',
							409,
						);
					}
					return { outcome: 'existing', existingState: existing.state, ...existing, keyHash: normalized.keyHash };
				}
				const reservation = sanitizeFirestoreValue({
					keyHash: normalized.keyHash,
					fingerprint: normalized.fingerprint,
					clientOrderId: normalized.clientOrderId,
					symbol: normalized.symbol,
					action: normalized.action,
					environment: normalized.environment,
					state: 'RESERVED',
					createdAt: timestamp,
					updatedAt: timestamp,
				});
				transaction.create(ref, reservation);
				return { outcome: 'reserved', ...reservation };
			});
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError) throw error;
			throw new FuturesSandboxStorageError('Sandbox futures reservation could not be written');
		}
	}

	async function getReservation(idempotencyKey) {
		if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
			throw new FuturesSandboxStorageError('Sandbox futures idempotency key is required', 'INVALID_REQUEST', 400);
		}
		const firestore = requireFirestore();
		try {
			const keyHash = hashValue(idempotencyKey.trim());
			const snapshot = await firestore.collection(RESERVATION_COLLECTION).doc(keyHash).get();
			return snapshot.exists ? { keyHash, ...(snapshot.data() || {}) } : null;
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError) throw error;
			throw new FuturesSandboxStorageError('Sandbox futures reservation could not be read');
		}
	}

	async function getReservationByHash(keyHash) {
		if (!/^[a-f0-9]{64}$/i.test(String(keyHash || ''))) {
			throw new FuturesSandboxStorageError('reservationId must be a SHA-256 hash', 'INVALID_REQUEST', 400);
		}
		const firestore = requireFirestore();
		try {
			const snapshot = await firestore.collection(RESERVATION_COLLECTION).doc(keyHash).get();
			return snapshot.exists ? { keyHash, ...(snapshot.data() || {}) } : null;
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError) throw error;
			throw new FuturesSandboxStorageError('Sandbox futures reservation could not be read');
		}
	}

	// Operator-confirmed release of a terminal entry's durable claim. The
	// adapter verifies the exchange-side terminal/flat facts before calling
	// this; the transaction re-checks reservation state and claim ownership so
	// a release can never clear another order's in-flight entry.
	async function releaseTerminalEntryClaim(reservationId, { notes } = {}) {
		if (!/^[a-f0-9]{64}$/i.test(String(reservationId || ''))) {
			throw new FuturesSandboxStorageError('reservationId must be a SHA-256 hash', 'INVALID_REQUEST', 400);
		}
		const firestore = requireFirestore();
		const ref = firestore.collection(RESERVATION_COLLECTION).doc(reservationId);
		try {
			return await firestore.runTransaction(async (transaction) => {
				const snapshot = await transaction.get(ref);
				if (!snapshot.exists) return { outcome: 'not_found' };
				const current = snapshot.data() || {};
				if (current.action !== 'open_short' || !['SUBMITTED', 'COMPLETED'].includes(current.state)) {
					throw new FuturesSandboxStorageError(
						'Only a submitted or completed open_short reservation can release its entry claim',
						'FUTURES_RELEASE_NOT_ELIGIBLE',
						409,
					);
				}
				const entryRef = firestore.collection(ENTRY_CLAIM_COLLECTION).doc(hashValue(`entry:${current.symbol}`));
				const entrySnapshot = await transaction.get(entryRef);
				if (!entrySnapshot?.exists) {
					return { outcome: 'already_released', reservation: { keyHash: reservationId, ...current } };
				}
				if (entrySnapshot.data()?.clientOrderId !== current.clientOrderId) {
					return { outcome: 'claim_owned_by_other', reservation: { keyHash: reservationId, ...current } };
				}
				const update = sanitizeFirestoreValue({
					entryClaimReleasedAt: new Date(now()),
					entryClaimReleaseReason: 'operator_confirmed_terminal_closed',
					entryClaimReleaseNotes: typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 280) : null,
				});
				transaction.delete(entryRef);
				transaction.set(ref, update, { merge: true });
				return { outcome: 'released', reservation: { keyHash: reservationId, ...current, ...update } };
			});
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError) throw error;
			throw new FuturesSandboxStorageError('Sandbox futures entry claim could not be released');
		}
	}

	async function updateReservation({ keyHash, state, orderId, errorCode } = {}) {
		if (!/^[a-f0-9]{64}$/i.test(String(keyHash || '')) || !STATES.has(state)) {
			throw new FuturesSandboxStorageError('Sandbox futures reservation update is invalid', 'INVALID_REQUEST', 400);
		}
		const firestore = requireFirestore();
		const ref = firestore.collection(RESERVATION_COLLECTION).doc(keyHash);
		const update = sanitizeFirestoreValue({ state, updatedAt: new Date(now()) });
		if (Number.isSafeInteger(Number(orderId)) && Number(orderId) > 0) update.orderId = Number(orderId);
		if (typeof errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(errorCode)) update.errorCode = errorCode;
		try {
			await ref.set(update, { merge: true });
			return update;
		} catch {
			throw new FuturesSandboxStorageError('Sandbox futures reservation could not be updated');
		}
	}

	async function listAmbiguous(limit = 50) {
		const firestore = requireFirestore();
		const bounded = Math.max(1, Math.min(100, Number(limit) || 50));
		try {
			const snapshot = await firestore.collection(RESERVATION_COLLECTION)
				.where('state', '==', 'AMBIGUOUS')
				.limit(bounded)
				.get();
			const reservations = (snapshot?.docs || []).map((doc) => ({
				reservationId: doc.id,
				...(typeof doc.data === 'function' ? doc.data() : doc),
			}));
			return {
				success: true,
				reservations,
				count: reservations.length,
				ambiguousCount: reservations.length,
			};
		} catch {
			throw new FuturesSandboxStorageError('Ambiguous sandbox futures reservations could not be read');
		}
	}

	async function resolveAmbiguous(reservationId, { resolvedAs, orderId, notes } = {}) {
		if (!/^[a-f0-9]{64}$/i.test(String(reservationId || ''))) {
			throw new FuturesSandboxStorageError('reservationId must be a SHA-256 hash', 'INVALID_REQUEST', 400);
		}
		if (!['placed', 'not_placed'].includes(resolvedAs)) {
			throw new FuturesSandboxStorageError('resolvedAs must be placed or not_placed', 'INVALID_REQUEST', 400);
		}
		const firestore = requireFirestore();
		const ref = firestore.collection(RESERVATION_COLLECTION).doc(reservationId);
		try {
			return await firestore.runTransaction(async (transaction) => {
				const snapshot = await transaction.get(ref);
				if (!snapshot.exists) return { outcome: 'not_found' };
				const current = snapshot.data() || {};
				if (current.state !== 'AMBIGUOUS') {
					return { outcome: 'already_resolved', state: current.state, reservation: { keyHash: reservationId, ...current } };
				}
				let entryRef;
				let entrySnapshot;
				if (resolvedAs === 'not_placed' && current.action === 'open_short' && current.symbol && current.clientOrderId) {
					entryRef = firestore.collection(ENTRY_CLAIM_COLLECTION).doc(hashValue(`entry:${current.symbol}`));
					entrySnapshot = await transaction.get(entryRef);
				}
				const update = sanitizeFirestoreValue({
					state: resolvedAs === 'placed' ? 'COMPLETED' : 'REJECTED',
					resolvedAs,
					resolvedAt: new Date(now()),
					orderId: Number.isSafeInteger(Number(orderId)) && Number(orderId) > 0 ? Number(orderId) : null,
					notes: typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 280) : null,
				});
				transaction.set(ref, update, { merge: true });
				if (entrySnapshot?.exists && entrySnapshot.data()?.clientOrderId === current.clientOrderId) transaction.delete(entryRef);
				return { outcome: 'resolved', reservation: { keyHash: reservationId, ...current, ...update } };
			});
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError) throw error;
			throw new FuturesSandboxStorageError('Ambiguous sandbox futures reservation could not be resolved');
		}
	}

	// Retain the claim across crashes until the owning order is reconciled.
	async function beginEntry({ symbol, clientOrderId } = {}) {
		if (typeof symbol !== 'string' || !/^[A-Z0-9]{5,20}$/.test(symbol)
			|| typeof clientOrderId !== 'string' || !/^[A-Za-z0-9._:-]{1,36}$/.test(clientOrderId)) {
			throw new FuturesSandboxStorageError('Sandbox futures entry claim is invalid', 'INVALID_REQUEST', 400);
		}
		const firestore = requireFirestore();
		const ref = firestore.collection(ENTRY_CLAIM_COLLECTION).doc(hashValue(`entry:${symbol}`));
		const timestamp = new Date(now());
		try {
			return await firestore.runTransaction(async (transaction) => {
				const snapshot = await transaction.get(ref);
				if (snapshot.exists) {
					const existing = snapshot.data() || {};
					if (existing.clientOrderId !== clientOrderId) {
						throw new FuturesSandboxStorageError(
							'Another sandbox futures entry is already in progress for this symbol',
							'FUTURES_ENTRY_IN_PROGRESS',
							409,
						);
					}
				}
				const claim = sanitizeFirestoreValue({
					symbol,
					clientOrderId,
					createdAt: timestamp,
					updatedAt: timestamp,
				});
				transaction.set(ref, claim);
				return { claimed: true, clientOrderId };
			});
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError) throw error;
			throw new FuturesSandboxStorageError('Sandbox futures entry claim could not be written');
		}
	}

	async function endEntry({ symbol, clientOrderId } = {}) {
		if (typeof symbol !== 'string' || !symbol || typeof clientOrderId !== 'string' || !clientOrderId) return false;
		const firestore = requireFirestore();
		const ref = firestore.collection(ENTRY_CLAIM_COLLECTION).doc(hashValue(`entry:${symbol}`));
		try {
			return await firestore.runTransaction(async (transaction) => {
				const snapshot = await transaction.get(ref);
				if (!snapshot.exists) return false;
				const existing = snapshot.data() || {};
				if (existing.clientOrderId !== clientOrderId) return false;
				transaction.delete(ref);
				return true;
			});
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError) throw error;
			throw new FuturesSandboxStorageError('Sandbox futures entry claim could not be released');
		}
	}

	return {
		reserve,
		getReservation,
		getReservationByHash,
		releaseTerminalEntryClaim,
		updateReservation,
		listAmbiguous,
		resolveAmbiguous,
		beginEntry,
		endEntry,
	};
}

module.exports = {
	FuturesSandboxStorageError,
	RESERVATION_COLLECTION,
	ENTRY_CLAIM_COLLECTION,
	STATES,
	createFuturesSandboxReservationService,
};
