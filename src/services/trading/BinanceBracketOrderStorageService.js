'use strict';

const crypto = require('crypto');
const { firestoreWriteMetricsService } = require('../storage/FirestoreWriteMetricsService');
const { classifyFirestoreError } = require('../storage/firestoreErrorCategories');

const RESERVATION_COLLECTION = 'binanceBracketReservations';
const ORDER_COLLECTION = 'binanceBracketOrders';
const READ_METRICS_DOMAIN = 'binanceBracketOrders';
const TERMINAL_RETENTION_MS = 60 * 60 * 1000;
const TERMINAL_ORDER_STATUSES = new Set([
	'FILLED',
	'CANCELED',
	'REJECTED',
	'EXPIRED',
	'EXPIRED_IN_MATCH',
]);
const SENSITIVE_FIELD_PATTERN = /(password|secret|token|api[-_]?key|authorization|cookie|dsn|webhookUrl|private[-_]?key|idempotencyKey)/i;
const CANCEL_RECONCILE_ALLOWED_STATES = new Set([
	'PENDING_CONFIRMATION',
	'AMBIGUOUS',
	'CONFIRMED',
	'NOT_CANCELLED',
]);

function sanitizeCancelReconciliation(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const state = typeof value.state === 'string' && CANCEL_RECONCILE_ALLOWED_STATES.has(value.state.trim().toUpperCase())
		? value.state.trim().toUpperCase()
		: null;
	if (!state) return undefined;
	const safeString = (input, maxLen = 80) => (
		typeof input === 'string' && input.trim()
			? input.trim().slice(0, maxLen)
			: null
	);
	const safeOrderId = (input) => {
		if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0) return input;
		if (typeof input === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(input.trim())) return input.trim();
		return null;
	};
	const safeTimestamp = (input) => {
		if (input instanceof Date && Number.isFinite(input.getTime())) return input.toISOString();
		if (typeof input === 'string' && input.trim() && Number.isFinite(Date.parse(input.trim()))) return input.trim();
		return null;
	};
	const result = { state };
	const workingOrderId = safeOrderId(value.workingOrderId);
	if (workingOrderId !== null) result.workingOrderId = workingOrderId;
	const workingClientOrderId = safeString(value.workingClientOrderId, 64);
	if (workingClientOrderId !== null) result.workingClientOrderId = workingClientOrderId;
	const ackStatus = safeString(value.ackStatus, 40);
	if (ackStatus !== null) result.ackStatus = ackStatus;
	const acknowledgedAt = safeTimestamp(value.acknowledgedAt);
	if (acknowledgedAt !== null) result.acknowledgedAt = acknowledgedAt;
	const attemptedAt = safeTimestamp(value.attemptedAt);
	if (attemptedAt !== null) result.attemptedAt = attemptedAt;
	if (typeof value.expiresAtMs === 'number' && Number.isFinite(value.expiresAtMs) && value.expiresAtMs > 0) {
		result.expiresAtMs = value.expiresAtMs;
	}
	const lastErrorCode = safeString(value.lastErrorCode, 80);
	if (lastErrorCode !== null) result.lastErrorCode = lastErrorCode;
	const reason = safeString(value.reason, 80);
	if (reason !== null) result.reason = reason;
	const resolvedAt = safeTimestamp(value.resolvedAt);
	if (resolvedAt !== null) result.resolvedAt = resolvedAt;
	const notifiedAt = safeTimestamp(value.notifiedAt);
	if (notifiedAt !== null) result.notifiedAt = notifiedAt;
	return sanitizeFirestoreValue(result);
}

class BinanceBracketStorageError extends Error {
	constructor(message, code = 'STORAGE_UNAVAILABLE', statusCode = 503) {
		super(message);
		this.name = 'BinanceBracketStorageError';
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

function isTerminalOrderList(orderList = {}) {
	const listStatus = String(orderList.listOrderStatus || orderList.listStatusType || '').toUpperCase();
	if (listStatus === 'ALL_DONE') return true;
	const reports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
	return reports.length >= 3
		&& reports.every((report) => TERMINAL_ORDER_STATUSES.has(String(report?.status || '').toUpperCase()));
}

function makeDocumentId(environment, orderList) {
	const environmentPart = String(environment || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
	const identity = hashValue(orderList?.listClientOrderId || 'unknown').slice(0, 32);
	return `${environmentPart}_${identity}`;
}

function createBinanceBracketOrderStorageService({
	getFirestore,
	now = Date.now,
	metrics = firestoreWriteMetricsService,
} = {}) {
	function recordReadSuccess() {
		try {
			metrics?.recordReadSuccess?.(READ_METRICS_DOMAIN);
		} catch {
			// Monitoring must remain fail-open.
		}
	}

	function recordReadFailure(error) {
		try {
			metrics?.recordReadFailure?.(READ_METRICS_DOMAIN, classifyFirestoreError(error));
		} catch {
			// Monitoring must remain fail-open.
		}
	}

	function requireFirestore() {
		let firestore;
		try {
			firestore = typeof getFirestore === 'function' ? getFirestore() : null;
		} catch {
			firestore = null;
		}
		if (!firestore || typeof firestore.collection !== 'function' || typeof firestore.runTransaction !== 'function') {
			throw new BinanceBracketStorageError('Bracket order storage is unavailable');
		}
		return firestore;
	}

	function normalizeReservationInput(input = {}) {
		const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
		const requestFingerprint = typeof input.requestFingerprint === 'string' ? input.requestFingerprint.trim() : '';
		if (!idempotencyKey || idempotencyKey.length > 256 || !/^[a-f0-9]{64}$/i.test(requestFingerprint)) {
			throw new BinanceBracketStorageError('Bracket idempotency identity is invalid', 'INVALID_ORDER_REQUEST', 400);
		}
		if (typeof input.listClientOrderId !== 'string' || !/^[A-Za-z0-9._:-]{1,36}$/.test(input.listClientOrderId)) {
			throw new BinanceBracketStorageError('Bracket list client order ID is invalid', 'INVALID_ORDER_REQUEST', 400);
		}
		if (typeof input.symbol !== 'string' || !/^[A-Z0-9]{5,20}$/.test(input.symbol)) {
			throw new BinanceBracketStorageError('Bracket symbol is invalid', 'INVALID_ORDER_REQUEST', 400);
		}
		return {
			keyHash: hashValue(idempotencyKey),
			requestFingerprint,
			listClientOrderId: input.listClientOrderId,
			symbol: input.symbol,
			environment: String(input.environment || 'unknown'),
		};
	}

	async function reserve(input) {
		const normalized = normalizeReservationInput(input);
		const firestore = requireFirestore();
		const ref = firestore.collection(RESERVATION_COLLECTION).doc(normalized.keyHash);
		const timestamp = new Date(now());

		try {
			return await firestore.runTransaction(async (transaction) => {
				const snapshot = await transaction.get(ref);
				if (snapshot.exists) {
					const existing = snapshot.data() || {};
					if (
						existing.requestFingerprint !== normalized.requestFingerprint
						|| existing.symbol !== normalized.symbol
						|| existing.environment !== normalized.environment
						|| existing.listClientOrderId !== normalized.listClientOrderId
					) {
						throw new BinanceBracketStorageError(
							'Bracket idempotency key was reused with a different request',
							'BINANCE_ORDER_CONFLICT',
							409,
						);
					}
					if (existing.state === 'ABORTED_BEFORE_SUBMIT') {
						const reactivated = { state: 'RESERVED', updatedAt: timestamp };
						transaction.set(ref, reactivated, { merge: true });
						return { outcome: 'reserved', ...existing, ...reactivated, keyHash: normalized.keyHash };
					}
					return { outcome: 'existing', existingState: existing.state, ...existing, keyHash: normalized.keyHash };
				}

				const reservation = {
					keyHash: normalized.keyHash,
					requestFingerprint: normalized.requestFingerprint,
					listClientOrderId: normalized.listClientOrderId,
					symbol: normalized.symbol,
					environment: normalized.environment,
					state: 'RESERVED',
					createdAt: timestamp,
					updatedAt: timestamp,
				};
				transaction.create(ref, reservation);
				return { outcome: 'reserved', ...reservation };
			});
		} catch (error) {
			if (error instanceof BinanceBracketStorageError) throw error;
			throw new BinanceBracketStorageError('Bracket order reservation could not be written');
		}
	}

	async function getReservation(idempotencyKey) {
		if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
			throw new BinanceBracketStorageError('Bracket idempotency key is required', 'INVALID_ORDER_REQUEST', 400);
		}
		const firestore = requireFirestore();
		try {
			const keyHash = hashValue(idempotencyKey.trim());
			const snapshot = await firestore.collection(RESERVATION_COLLECTION).doc(keyHash).get();
			return snapshot.exists ? { keyHash, ...(snapshot.data() || {}) } : null;
		} catch (error) {
			if (error instanceof BinanceBracketStorageError) throw error;
			throw new BinanceBracketStorageError('Bracket order reservation could not be read');
		}
	}

	async function updateReservation({ keyHash, state, orderListId, errorCode, exchangeErrorCode, reasonCategory } = {}) {
		if (!/^[a-f0-9]{64}$/i.test(String(keyHash || '')) || !['SUBMITTED', 'COMPLETED', 'AMBIGUOUS', 'REJECTED', 'ABORTED_BEFORE_SUBMIT'].includes(state)) {
			throw new BinanceBracketStorageError('Bracket reservation update is invalid', 'INVALID_ORDER_REQUEST', 400);
		}
		const firestore = requireFirestore();
		const ref = firestore.collection(RESERVATION_COLLECTION).doc(keyHash);
		const update = { state, updatedAt: new Date(now()) };
		if (Number.isSafeInteger(Number(orderListId)) && Number(orderListId) >= 0) update.orderListId = Number(orderListId);
		if (typeof errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(errorCode)) update.errorCode = errorCode;
		if (typeof exchangeErrorCode === 'number' && Number.isSafeInteger(exchangeErrorCode) && exchangeErrorCode >= -999999 && exchangeErrorCode <= -1) {
			update.exchangeErrorCode = exchangeErrorCode;
		}
		if (typeof reasonCategory === 'string' && /^[A-Z0-9_]{1,40}$/.test(reasonCategory)) {
			update.reasonCategory = reasonCategory;
		}
		try {
			await ref.set(update, { merge: true });
			return update;
		} catch {
			throw new BinanceBracketStorageError('Bracket order reservation could not be updated');
		}
	}

	async function getBracketOrder({ environment, listClientOrderId } = {}) {
		if (typeof listClientOrderId !== 'string' || !listClientOrderId.trim()) {
			return null;
		}
		const firestore = requireFirestore();
		const detailRef = firestore.collection(ORDER_COLLECTION).doc(makeDocumentId(environment, { listClientOrderId: listClientOrderId.trim() }));
		try {
			const snapshot = await detailRef.get();
			return snapshot.exists ? snapshot.data() || {} : null;
		} catch (error) {
			if (error instanceof BinanceBracketStorageError) throw error;
			throw new BinanceBracketStorageError('Bracket order could not be read');
		}
	}

	async function recordOrderList({
		keyHash,
		requestFingerprint,
		symbol,
		environment,
		request,
		orderList,
		cancelReason,
		cancelledAt,
		pendingCancelReconcile,
		cancelReconciliation,
	} = {}) {
		if ((keyHash !== undefined && !/^[a-f0-9]{64}$/i.test(String(keyHash || ''))) || !orderList || typeof orderList !== 'object') {
			throw new BinanceBracketStorageError('Bracket order-list record is invalid', 'INVALID_ORDER_REQUEST', 400);
		}
		const firestore = requireFirestore();
		const timestamp = new Date(now());
		const terminal = isTerminalOrderList(orderList);
		const detailRef = firestore.collection(ORDER_COLLECTION).doc(makeDocumentId(environment, orderList));
		let persistedRequest = request || null;

		try {
			await firestore.runTransaction(async (transaction) => {
				const existingSnapshot = await transaction.get(detailRef);
				const existing = existingSnapshot.exists ? existingSnapshot.data() || {} : {};
				const resolvedKeyHash = keyHash || existing.keyHash;
				const incomingRequest = request || null;
				const existingRequest = existing.request || null;
				if (existingRequest && incomingRequest) {
					// Keep entry TTL metadata immutable once persisted so idempotent replays
					// cannot extend, shorten, or inject expiry on an already-working entry.
					persistedRequest = { ...incomingRequest };
					if (existingRequest.signalTimeframe !== undefined) {
						persistedRequest.signalTimeframe = existingRequest.signalTimeframe;
					} else {
						delete persistedRequest.signalTimeframe;
					}
					if (existingRequest.entryExpiresAt !== undefined) {
						persistedRequest.entryExpiresAt = existingRequest.entryExpiresAt;
					} else {
						delete persistedRequest.entryExpiresAt;
					}
				} else {
					persistedRequest = incomingRequest || existingRequest || null;
				}
				const reservationRef = resolvedKeyHash
					? firestore.collection(RESERVATION_COLLECTION).doc(resolvedKeyHash)
					: null;
				const reservationSnapshot = reservationRef ? await transaction.get(reservationRef) : null;
				const reservation = reservationSnapshot?.exists ? reservationSnapshot.data() || {} : {};
				if (terminal && !resolvedKeyHash && !existingSnapshot.exists) {
					// A status lookup after TTL cleanup must not recreate and extend terminal detail.
					return;
				}
				const terminalAt = existing.terminalAt || reservation.terminalAt || (terminal ? timestamp : undefined);
				const terminalAtMs = typeof terminalAt?.toMillis === 'function'
					? terminalAt.toMillis()
					: terminalAt instanceof Date ? terminalAt.getTime() : Date.parse(terminalAt);
				// Keep Firestore TTL suspended while background fill or cancel reconciliation is pending.
				const pendingFillReconcile = existing.pendingFillReconcile === true;
				const resolvedPendingCancel = typeof pendingCancelReconcile === 'boolean'
					? pendingCancelReconcile
					: existing.pendingCancelReconcile === true;
				const sanitizedCancelReconciliation = cancelReconciliation !== undefined
					? sanitizeCancelReconciliation(cancelReconciliation)
					: existing.cancelReconciliation;
				const expiresAt = (pendingFillReconcile || resolvedPendingCancel)
					? null
					: (existing.expiresAt || reservation.expiresAt || (Number.isFinite(terminalAtMs)
						? new Date(terminalAtMs + TERMINAL_RETENTION_MS)
						: undefined));
				const detail = sanitizeFirestoreValue({
					keyHash: resolvedKeyHash,
					requestFingerprint: requestFingerprint || existing.requestFingerprint,
					environment: environment || existing.environment,
					symbol: symbol || existing.symbol,
					type: 'BRACKET_LIMIT',
					request: persistedRequest,
					orderList,
					status: orderList.listOrderStatus || orderList.listStatusType || 'UNKNOWN',
					createdAt: existing.createdAt || timestamp,
					updatedAt: timestamp,
					terminalAt,
					expiresAt,
					cancelReason: cancelReason !== undefined ? cancelReason : existing.cancelReason,
					cancelledAt: cancelledAt !== undefined ? cancelledAt : existing.cancelledAt,
					...(typeof pendingCancelReconcile === 'boolean' ? { pendingCancelReconcile } : {}),
					...(sanitizedCancelReconciliation !== undefined ? { cancelReconciliation: sanitizedCancelReconciliation } : {}),
				});
				transaction.set(detailRef, detail, { merge: true });
				if (reservationRef) {
					const reservationUpdate = {
						state: terminalAt ? 'COMPLETED' : 'SUBMITTED',
						orderListId: orderList.orderListId ?? null,
						listClientOrderId: orderList.listClientOrderId ?? null,
						updatedAt: timestamp,
					};
					if (terminalAt !== undefined) reservationUpdate.terminalAt = terminalAt;
					if (expiresAt !== undefined) reservationUpdate.expiresAt = expiresAt;
					transaction.set(reservationRef, reservationUpdate, { merge: true });
				}
			});
			return { orderListId: orderList.orderListId ?? null, terminal, request: persistedRequest };
		} catch {
			throw new BinanceBracketStorageError('Bracket order-list result could not be persisted');
		}
	}

	async function setReconciliationFillState({ environment, listClientOrderId, pendingFillReconcile } = {}) {
		if (typeof listClientOrderId !== 'string' || !listClientOrderId.trim()) {
			return null;
		}
		const firestore = requireFirestore();
		const detailRef = firestore.collection(ORDER_COLLECTION).doc(makeDocumentId(environment, { listClientOrderId: listClientOrderId.trim() }));
		const timestamp = new Date(now());
		const isPending = Boolean(pendingFillReconcile);
		const update = {
			pendingFillReconcile: isPending,
			updatedAt: timestamp,
		};
		try {
			if (isPending) {
				// Setting expiresAt to null suspends Firestore TTL while fills remain unconfirmed.
				update.expiresAt = null;
			} else {
				let existingSnap;
				try {
					existingSnap = await detailRef.get();
				} catch (readError) {
					recordReadFailure(readError);
					throw readError;
				}
				recordReadSuccess();
				const existing = existingSnap?.exists ? (existingSnap.data() || {}) : {};
				const terminal = existing.terminalAt !== undefined || isTerminalOrderList(existing.orderList || {});
				if (terminal && existing.pendingCancelReconcile !== true) {
					update.expiresAt = new Date(timestamp.getTime() + TERMINAL_RETENTION_MS);
				}
			}
			await detailRef.set(update, { merge: true });
			return update;
		} catch {
			throw new BinanceBracketStorageError('Bracket fill reconciliation state could not be updated');
		}
	}

	async function setReconciliationCancelState({
		environment,
		listClientOrderId,
		pendingCancelReconcile,
		cancelReconciliation,
	} = {}) {
		if (typeof listClientOrderId !== 'string' || !listClientOrderId.trim()) {
			return null;
		}
		const firestore = requireFirestore();
		const detailRef = firestore.collection(ORDER_COLLECTION).doc(makeDocumentId(environment, { listClientOrderId: listClientOrderId.trim() }));
		const timestamp = new Date(now());
		const isPending = Boolean(pendingCancelReconcile);
		const update = {
			pendingCancelReconcile: isPending,
			updatedAt: timestamp,
		};
		const sanitizedMeta = sanitizeCancelReconciliation(cancelReconciliation);
		if (sanitizedMeta !== undefined) {
			update.cancelReconciliation = sanitizedMeta;
		}
		try {
			if (isPending) {
				// Setting expiresAt to null suspends Firestore TTL while cancel reconciliation remains pending.
				update.expiresAt = null;
			} else {
				let existingSnap;
				try {
					existingSnap = await detailRef.get();
				} catch (readError) {
					recordReadFailure(readError);
					throw readError;
				}
				recordReadSuccess();
				const existing = existingSnap?.exists ? (existingSnap.data() || {}) : {};
				const terminal = existing.terminalAt !== undefined || isTerminalOrderList(existing.orderList || {});
				if (terminal && existing.pendingFillReconcile !== true) {
					update.expiresAt = new Date(timestamp.getTime() + TERMINAL_RETENTION_MS);
				}
			}
			await detailRef.set(update, { merge: true });
			return update;
		} catch {
			throw new BinanceBracketStorageError('Bracket cancel reconciliation state could not be updated');
		}
	}

	async function listNonTerminalOrderLists({ environment, limit = 10, afterDoc = null, afterId = null } = {}) {
		if (typeof environment !== 'string' || !environment.trim()) {
			return { orders: [], nextCursor: null, nextCursorId: null };
		}
		const safeLimit = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 10));
		const firestore = requireFirestore();
		const targetEnv = environment.trim();
		const pageSize = Math.min(50, Math.max(safeLimit * 2, 10));
		const maxPages = 10;
		const eligible = [];
		let cursorDoc = afterDoc || null;
		let lastScannedDoc = null;
		let reachedEnd = false;

		try {
			// If only a string document ID cursor was supplied, resolve its snapshot so
			// Firestore `startAfter()` advances the underlying query instead of re-reading page 1.
			if (!cursorDoc && afterId && typeof firestore.collection(ORDER_COLLECTION).doc === 'function') {
				const cursorSnap = await firestore.collection(ORDER_COLLECTION).doc(afterId).get();
				if (cursorSnap?.exists) {
					const cursorData = typeof cursorSnap.data === 'function' ? (cursorSnap.data() || {}) : {};
					if (cursorData.environment && cursorData.environment !== targetEnv) {
						throw new BinanceBracketStorageError(
							'Cursor does not belong to the requested environment',
							'INVALID_REQUEST',
							400,
						);
					}
					cursorDoc = cursorSnap;
				}
			}

			for (let page = 0; page < maxPages && eligible.length < safeLimit; page += 1) {
				let query = firestore.collection(ORDER_COLLECTION)
					.where('environment', '==', targetEnv);
				if (cursorDoc && typeof query.startAfter === 'function') {
					query = query.startAfter(cursorDoc);
				}
				query = query.limit(pageSize);

				const snapshot = await query.get();
				const docs = Array.isArray(snapshot?.docs) ? snapshot.docs : [];
				if (docs.length === 0) {
					reachedEnd = true;
					break;
				}

				for (const doc of docs) {
					lastScannedDoc = doc;
					const data = doc.data ? (doc.data() || {}) : {};
					if (data.environment && data.environment !== targetEnv) continue;
					const orderList = data.orderList || {};
					const status = String(data.status || orderList.listOrderStatus || orderList.listStatusType || '').toUpperCase();
					const pendingFill = data.pendingFillReconcile === true;
					const pendingCancel = data.pendingCancelReconcile === true;
					const terminal = status === 'ALL_DONE' || isTerminalOrderList(orderList);
					if (terminal && !pendingFill && !pendingCancel) continue;
					if (!orderList.listClientOrderId && orderList.orderListId === undefined) continue;
					const updatedAtRaw = data.updatedAt;
					const updatedAtMs = typeof updatedAtRaw?.toMillis === 'function'
						? updatedAtRaw.toMillis()
						: updatedAtRaw instanceof Date ? updatedAtRaw.getTime() : (Date.parse(updatedAtRaw) || 0);
					const createdAtRaw = data.createdAt;
					const createdAtMs = typeof createdAtRaw?.toMillis === 'function'
						? createdAtRaw.toMillis()
						: createdAtRaw instanceof Date ? createdAtRaw.getTime() : (Date.parse(createdAtRaw) || 0);
					eligible.push({
						id: doc.id || makeDocumentId(targetEnv, orderList),
						environment: targetEnv,
						symbol: data.symbol || orderList.symbol || null,
						listClientOrderId: orderList.listClientOrderId || null,
						orderListId: orderList.orderListId ?? null,
						status: status || 'UNKNOWN',
						pendingFillReconcile: pendingFill,
						pendingCancelReconcile: pendingCancel,
						cancelReconciliation: data.cancelReconciliation || null,
						cancelReason: data.cancelReason || null,
						cancelledAt: data.cancelledAt || null,
						request: data.request || null,
						orderList,
						createdAtMs,
						updatedAtMs,
						docSnapshot: doc,
					});
					if (eligible.length >= safeLimit) break;
				}

				if (docs.length < pageSize || typeof query.startAfter !== 'function') {
					// If we broke early mid-page because eligible reached safeLimit, keep
					// scanning from lastScannedDoc on the next sweep.
					if (eligible.length >= safeLimit && lastScannedDoc && lastScannedDoc !== docs[docs.length - 1]) {
						reachedEnd = false;
					} else {
						reachedEnd = true;
					}
					break;
				}
				cursorDoc = lastScannedDoc;
			}

			const nextCursor = reachedEnd || !lastScannedDoc ? null : lastScannedDoc;
			const nextCursorId = nextCursor ? (nextCursor.id || null) : null;
			recordReadSuccess();
			return { orders: eligible, nextCursor, nextCursorId };
		} catch (error) {
			recordReadFailure(error);
			if (error instanceof BinanceBracketStorageError) throw error;
			throw new BinanceBracketStorageError('Non-terminal bracket orders could not be listed');
		}
	}

	return {
		reserve,
		getReservation,
		updateReservation,
		getBracketOrder,
		recordOrderList,
		setReconciliationFillState,
		setReconciliationCancelState,
		listNonTerminalOrderLists,
	};
}

module.exports = {
	BinanceBracketStorageError,
	RESERVATION_COLLECTION,
	ORDER_COLLECTION,
	TERMINAL_RETENTION_MS,
	createBinanceBracketOrderStorageService,
	isTerminalOrderList,
	sanitizeFirestoreValue,
};
