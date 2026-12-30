'use strict';

/**
 * AlertAcknowledgementService — records and reads trader acknowledgements
 * for stored webhook alerts, joining the trader-action signal to outcome
 * attribution that the signal-outcome tracker evaluates at +1h/4h/1D/1W.
 *
 * Mirrors the AlertStorageService fail-open pattern: when Firestore is
 * enabled the durable collection is used, and any Firestore write/read
 * failure falls back to a process-local in-memory store. Only validation
 * errors (INVALID_REQUEST) reject; storage errors never block the caller.
 * The in-memory fallback is per-process and non-durable: a record served
 * from it is degraded evidence, not durable attribution.
 *
 * Collection: alertAcknowledgements
 * Document ID: <alertId>__<sha256(chatId).slice(0, 32)> so the same
 *   (alert, chat) pair maps to a single, idempotent record. The chat side
 *   is hashed (full SHA-256 hex, truncated to 32 hex chars) rather than
 *   sanitized so two distinct chatIds can never collide through character
 *   replacement — "a/b" and "a_b" produced the same document id before.
 *
 * Document schema:
 *   alertId         - string  - alerts/<id>
 *   chatId          - string  - Telegram chat id; server-side only, never returned
 *   chatIdHash      - string  - SHA-256 hex of chatId for safe aggregation
 *   action          - string  - took_trade | skipped | no_trade_no_signal | snoozed
 *   notes           - string  - optional, capped 280 chars
 *   symbol          - string  - optional uppercase symbol for outcome join
 *   exchange        - string  - optional uppercase exchange for outcome join
 *   acknowledgedAt  - server timestamp on first write
 *   updatedAt       - server timestamp on every write
 *   expiresAt       - timestamp - acknowledgedAt + ALERT_STORAGE_RETENTION_DAYS
 */
const crypto = require('crypto');
const admin = require('firebase-admin');
const alertStorageService = require('./AlertStorageService');

const COLLECTION_NAME = 'alertAcknowledgements';
const DEFAULT_NOTES_MAX_LENGTH = 280;
const VALID_ACTIONS = new Set(['took_trade', 'skipped', 'no_trade_no_signal', 'snoozed']);
const DAY_MS = 24 * 60 * 60 * 1000;
const STORAGE_UNAVAILABLE_CODE = 'STORAGE_UNAVAILABLE';
const INVALID_REQUEST_CODE = 'INVALID_REQUEST';
const CHAT_HASH_LENGTH = 32;

let memoryStore = new Map();

function isEnabled() {
	return process.env.ENABLE_FIRESTORE_ALERT_STORAGE === 'true';
}

function getFirestore() {
	return alertStorageService.getFirestore
		? alertStorageService.getFirestore()
		: null;
}

function createInvalidRequestError(message) {
	const error = new Error(message);
	error.code = INVALID_REQUEST_CODE;
	return error;
}

function getAlertStorageRetentionDays() {
	return alertStorageService.getAlertStorageRetentionDays
		? alertStorageService.getAlertStorageRetentionDays()
		: 90;
}

function getTimestampMillis(value) {
	if (value && typeof value.toMillis === 'function') {
		const millis = value.toMillis();
		return Number.isFinite(millis) ? millis : null;
	}
	if (value && typeof value.toDate === 'function') {
		const millis = value.toDate().getTime();
		return Number.isFinite(millis) ? millis : null;
	}
	if (value instanceof Date) {
		return value.getTime();
	}
	if (typeof value === 'string' && value && !Number.isNaN(Date.parse(value))) {
		return Date.parse(value);
	}
	return null;
}

function buildRetentionExpiryTimestamp(baseMillis) {
	const days = getAlertStorageRetentionDays();
	const start = Number.isFinite(baseMillis) ? baseMillis : Date.now();
	return admin.firestore.Timestamp.fromDate(new Date(start + (days * DAY_MS)));
}

function normalizeNotes(rawNotes) {
	if (rawNotes === undefined || rawNotes === null) {
		return null;
	}
	if (typeof rawNotes !== 'string') {
		return null;
	}
	const trimmed = rawNotes.trim();
	if (!trimmed) {
		return null;
	}
	return trimmed.length > DEFAULT_NOTES_MAX_LENGTH ? trimmed.slice(0, DEFAULT_NOTES_MAX_LENGTH) : trimmed;
}

function validateAction(rawAction) {
	if (typeof rawAction !== 'string' || !rawAction.trim()) {
		return null;
	}
	const normalized = rawAction.trim().toLowerCase();
	return VALID_ACTIONS.has(normalized) ? normalized : null;
}

function normalizeSymbolField(rawValue) {
	if (typeof rawValue !== 'string' || !rawValue.trim()) {
		return null;
	}
	const normalized = rawValue.trim().toUpperCase();
	if (!/^[A-Z0-9._/-]{1,30}$/.test(normalized)) {
		return null;
	}
	return normalized;
}

function hashChatId(chatId) {
	return crypto
		.createHash('sha256')
		.update(String(chatId).trim())
		.digest('hex');
}

function sanitizeAlertSegment(alertId) {
	const trimmed = String(alertId).trim();
	return trimmed.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
}

function toAcknowledgementDocumentId(alertId, chatId) {
	if (typeof alertId !== 'string' || !alertId.trim()) {
		throw createInvalidRequestError('alertId is required.');
	}
	if (typeof chatId !== 'string' || !chatId.trim()) {
		throw createInvalidRequestError('chatId is required.');
	}
	const safeAlert = sanitizeAlertSegment(alertId);
	const chatHash = hashChatId(chatId).slice(0, CHAT_HASH_LENGTH);
	return `${safeAlert}__${chatHash}`;
}

function safeIsoTimestamp(value) {
	if (value && typeof value.toDate === 'function') {
		return value.toDate().toISOString();
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (typeof value === 'string' && value && !Number.isNaN(Date.parse(value))) {
		return new Date(value).toISOString();
	}
	return null;
}

function buildSafeRecord(stored) {
	if (!stored) {
		return null;
	}
	return {
		ackId: stored.id,
		alertId: typeof stored.alertId === 'string' ? stored.alertId : null,
		action: typeof stored.action === 'string' ? stored.action : null,
		notes: typeof stored.notes === 'string' ? stored.notes : null,
		symbol: typeof stored.symbol === 'string' ? stored.symbol : null,
		exchange: typeof stored.exchange === 'string' ? stored.exchange : null,
		acknowledgedAt: safeIsoTimestamp(stored.acknowledgedAt) || safeIsoTimestamp(stored.updatedAt),
		updatedAt: safeIsoTimestamp(stored.updatedAt),
	};
}

function readMemoryRecord(documentId) {
	const stored = memoryStore.get(documentId);
	if (!stored) {
		return null;
	}
	const now = Date.now();
	const expiry = getTimestampMillis(stored.expiresAt);
	if (expiry !== null && expiry <= now) {
		memoryStore.delete(documentId);
		return null;
	}
	return stored;
}

function emptyBreakdown() {
	return {
		took_trade: 0,
		skipped: 0,
		no_trade_no_signal: 0,
		snoozed: 0,
	};
}

async function saveAcknowledgement({ alertId, chatId, action, notes, symbol, exchange }) {
	if (!isEnabled()) {
		throw createInvalidRequestError('Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.');
	}
	const normalizedAction = validateAction(action);
	if (!normalizedAction) {
		throw createInvalidRequestError(`Invalid action. Must be one of: ${[...VALID_ACTIONS].join(', ')}.`);
	}
	const documentId = toAcknowledgementDocumentId(alertId, chatId);
	const normalizedNotes = normalizeNotes(notes);
	const normalizedSymbol = normalizeSymbolField(symbol);
	const normalizedExchange = normalizeSymbolField(exchange);
	const chatIdHash = hashChatId(chatId);
	const firestore = getFirestore();
	if (firestore) {
		try {
			const docRef = firestore.collection(COLLECTION_NAME).doc(documentId);
			const existing = await docRef.get();
			const nowMillis = Date.now();
			const existingData = (existing && existing.exists) ? (existing.data() || {}) : null;
			const isUpdate = Boolean(existingData);
			const existingExpiryMs = existingData ? getTimestampMillis(existingData.expiresAt) : null;
			const existingAckMs = existingData ? getTimestampMillis(existingData.acknowledgedAt) : null;
			const document = {
				alertId: alertId.trim(),
				chatId: chatId.trim(),
				chatIdHash,
				action: normalizedAction,
				notes: normalizedNotes,
				symbol: normalizedSymbol,
				exchange: normalizedExchange,
				updatedAt: admin.firestore.FieldValue.serverTimestamp(),
				// expiresAt anchors to acknowledgedAt (first write), never to the
				// latest update, so re-acknowledgements cannot extend retention.
				expiresAt: existingExpiryMs !== null
					? admin.firestore.Timestamp.fromMillis(existingExpiryMs)
					: buildRetentionExpiryTimestamp(existingAckMs ?? nowMillis),
			};
			if (!isUpdate) {
				document.acknowledgedAt = admin.firestore.FieldValue.serverTimestamp();
			}
			await docRef.set(document, { merge: true });
			const stored = await docRef.get();
			return {
				...buildSafeRecord({ id: documentId, ...(stored.data() || {}) }),
				storage: 'firestore',
			};
		} catch (error) {
			console.warn('[AlertAcknowledgementService] Failed to persist acknowledgement to Firestore, falling back to memory store:', error.message);
		}
	}
	const now = Date.now();
	const existing = readMemoryRecord(documentId);
	const anchorMs = existing && getTimestampMillis(existing.acknowledgedAt) !== null
		? getTimestampMillis(existing.acknowledgedAt)
		: now;
	const record = {
		id: documentId,
		alertId: alertId.trim(),
		chatId: chatId.trim(),
		chatIdHash,
		action: normalizedAction,
		notes: normalizedNotes,
		symbol: normalizedSymbol,
		exchange: normalizedExchange,
		acknowledgedAt: existing && existing.acknowledgedAt ? existing.acknowledgedAt : new Date(now).toISOString(),
		updatedAt: new Date(now).toISOString(),
		expiresAt: new Date(anchorMs + (getAlertStorageRetentionDays() * DAY_MS)),
	};
	memoryStore.set(documentId, record);
	return {
		...buildSafeRecord(record),
		storage: 'memory',
	};
}

async function getAcknowledgement({ alertId, chatId }) {
	if (!isEnabled()) {
		return null;
	}
	let documentId;
	try {
		documentId = toAcknowledgementDocumentId(alertId, chatId);
	} catch (validationError) {
		return null;
	}
	const firestore = getFirestore();
	if (firestore) {
		try {
			const snapshot = await firestore.collection(COLLECTION_NAME).doc(documentId).get();
			if (!snapshot || !snapshot.exists) {
				return null;
			}
			const data = snapshot.data() || {};
			if (getTimestampMillis(data.expiresAt) !== null && getTimestampMillis(data.expiresAt) <= Date.now()) {
				return null;
			}
			return {
				...buildSafeRecord({ id: documentId, ...data }),
				storage: 'firestore',
			};
		} catch (error) {
			console.warn('[AlertAcknowledgementService] Failed to read acknowledgement from Firestore, falling back to memory store:', error.message);
		}
	}
	const stored = readMemoryRecord(documentId);
	if (!stored) {
		return null;
	}
	return {
		...buildSafeRecord(stored),
		storage: 'memory',
	};
}

function buildCoverage({
	complete = true,
	truncated = false,
	degraded = false,
	reason = null,
	scope = 'global',
	scannedCount = 0,
	matchedCount = 0,
	excludedExpiredCount = 0,
	excludedFilterCount = 0,
	limit = null,
} = {}) {
	const isTruncated = Boolean(truncated);
	const isDegraded = Boolean(degraded);
	return {
		complete: Boolean(complete && !isTruncated && !isDegraded),
		truncated: isTruncated,
		degraded: isDegraded,
		reason: reason || (isDegraded ? 'memory_fallback' : (isTruncated ? 'scan_limit_reached' : null)),
		scope,
		scannedCount,
		matchedCount,
		excludedExpiredCount,
		excludedFilterCount,
		limit,
	};
}

function getAlertRecordTimestampMs(record, field = 'updatedAt') {
	if (!record) return 0;
	const primary = getTimestampMillis(record[field]);
	if (primary !== null) return primary;
	const fallback = field === 'acknowledgedAt'
		? getTimestampMillis(record.updatedAt)
		: getTimestampMillis(record.acknowledgedAt);
	return fallback !== null ? fallback : 0;
}

async function listAcknowledgements({ alertId, limit } = {}) {
	const trimmedAlertId = typeof alertId === 'string' && alertId.trim() ? alertId.trim() : null;
	const scope = trimmedAlertId ? 'alert' : 'global';
	const maxLimit = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 50, 1000));
	if (!isEnabled()) {
		return {
			records: [],
			storage: 'memory',
			coverage: buildCoverage({
				complete: false,
				degraded: true,
				reason: 'feature_disabled',
				scope,
				limit: maxLimit,
			}),
		};
	}
	const nowMs = Date.now();
	const firestore = getFirestore();
	let readFailed = false;
	if (firestore) {
		try {
			// Single-field filter/order only: never combines where('alertId') with
			// orderBy('updatedAt'), so no composite index is ever required.
			// Request maxLimit + 1 to detect truncation without unbounded reads.
			let query = firestore.collection(COLLECTION_NAME);
			if (trimmedAlertId) {
				query = query.where('alertId', '==', trimmedAlertId);
			} else {
				query = query.orderBy('updatedAt', 'desc');
			}
			const snapshot = await query.limit(maxLimit + 1).get();
			const rawDocs = [];
			snapshot.forEach((doc) => {
				const data = doc.data() || {};
				rawDocs.push({ id: doc.id, ...data });
			});
			if (trimmedAlertId) {
				rawDocs.sort((a, b) => getAlertRecordTimestampMs(b, 'updatedAt') - getAlertRecordTimestampMs(a, 'updatedAt'));
			}
			const truncated = rawDocs.length > maxLimit;
			const docsToScan = truncated ? rawDocs.slice(0, maxLimit) : rawDocs;
			const records = [];
			let excludedExpiredCount = 0;
			let excludedFilterCount = 0;
			for (const data of docsToScan) {
				if (trimmedAlertId && data.alertId !== trimmedAlertId) {
					excludedFilterCount += 1;
					continue;
				}
				const expiresMs = getTimestampMillis(data.expiresAt);
				if (expiresMs !== null && expiresMs <= nowMs) {
					excludedExpiredCount += 1;
					continue;
				}
				records.push(buildSafeRecord(data));
			}
			if (!trimmedAlertId) {
				records.sort((a, b) => getAlertRecordTimestampMs(b, 'updatedAt') - getAlertRecordTimestampMs(a, 'updatedAt'));
			}
			return {
				records,
				storage: 'firestore',
				coverage: buildCoverage({
					complete: !truncated,
					truncated,
					degraded: false,
					reason: truncated ? 'scan_limit_reached' : null,
					scope,
					scannedCount: docsToScan.length,
					matchedCount: records.length,
					excludedExpiredCount,
					excludedFilterCount,
					limit: maxLimit,
				}),
			};
		} catch (error) {
			readFailed = true;
			console.warn('[AlertAcknowledgementService] Failed to list acknowledgements from Firestore, falling back to memory store:', error.message);
		}
	}
	const matching = [];
	let excludedExpiredCount = 0;
	let excludedFilterCount = 0;
	for (const stored of memoryStore.values()) {
		if (trimmedAlertId && stored.alertId !== trimmedAlertId) {
			excludedFilterCount += 1;
			continue;
		}
		const expiresMs = getTimestampMillis(stored.expiresAt);
		if (expiresMs !== null && expiresMs <= nowMs) {
			excludedExpiredCount += 1;
			continue;
		}
		matching.push(buildSafeRecord(stored));
	}
	matching.sort((a, b) => getAlertRecordTimestampMs(b, 'updatedAt') - getAlertRecordTimestampMs(a, 'updatedAt'));
	const truncated = matching.length > maxLimit;
	const records = truncated ? matching.slice(0, maxLimit) : matching;
	return {
		records,
		storage: 'memory',
		coverage: buildCoverage({
			complete: false,
			truncated,
			degraded: true,
			reason: readFailed ? 'read_error' : 'memory_fallback',
			scope,
			scannedCount: records.length + excludedExpiredCount + excludedFilterCount,
			matchedCount: records.length,
			excludedExpiredCount,
			excludedFilterCount,
			limit: maxLimit,
		}),
	};
}

async function getAcknowledgementBreakdown(targetAlertId) {
	if (typeof targetAlertId !== 'string' || !targetAlertId.trim()) {
		return {
			alertId: null,
			total: 0,
			breakdown: emptyBreakdown(),
			storage: 'memory',
			coverage: buildCoverage({
				complete: true,
				truncated: false,
				degraded: false,
				reason: null,
				scope: 'alert',
				limit: 1000,
			}),
		};
	}
	const { records, storage, coverage } = await listAcknowledgements({ alertId: targetAlertId, limit: 1000 });
	const breakdown = emptyBreakdown();
	let total = 0;
	for (const record of records) {
		if (!record || !record.action || !VALID_ACTIONS.has(record.action)) {
			continue;
		}
		breakdown[record.action] += 1;
		total += 1;
	}
	return { alertId: targetAlertId.trim(), total, breakdown, storage, coverage };
}

async function summarizeAcknowledgements({ symbol, exchange, from, to, limit } = {}) {
	const breakdown = emptyBreakdown();
	const effectiveLimit = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 1000, 1000));
	const resultBase = {
		total: 0,
		breakdown,
		bySymbol: {},
		byExchange: {},
		storage: 'memory',
		window: {},
		coverage: buildCoverage({
			complete: false,
			degraded: true,
			reason: 'feature_disabled',
			scope: 'window',
			limit: effectiveLimit,
		}),
	};
	if (!isEnabled()) {
		return resultBase;
	}
	const fromMs = from ? Date.parse(from) : Date.now() - (30 * DAY_MS);
	const toMs = to ? Date.parse(to) : Date.now();
	const normSymbol = normalizeSymbolField(symbol);
	const normExchange = normalizeSymbolField(exchange);
	const nowMs = Date.now();
	const windowMeta = {
		from: Number.isFinite(fromMs) ? new Date(fromMs).toISOString() : null,
		to: Number.isFinite(toMs) ? new Date(toMs).toISOString() : null,
		limit: effectiveLimit,
	};
	const firestore = getFirestore();
	let readFailed = false;
	if (firestore) {
		try {
			// Single-field range on acknowledgedAt only (no composite index).
			// Symbol/exchange stay in-memory filters so no where+orderBy
			// composite is ever required. Request effectiveLimit + 1 to detect
			// truncation without unbounded reads.
			let query = firestore.collection(COLLECTION_NAME);
			if (Number.isFinite(fromMs)) {
				query = query.where('acknowledgedAt', '>=', admin.firestore.Timestamp.fromMillis(fromMs));
			}
			if (Number.isFinite(toMs)) {
				query = query.where('acknowledgedAt', '<=', admin.firestore.Timestamp.fromMillis(toMs));
			}
			const snapshot = await query
				.orderBy('acknowledgedAt', 'desc')
				.limit(effectiveLimit + 1)
				.get();
			const rawDocs = [];
			snapshot.forEach((doc) => {
				const data = doc.data() || {};
				rawDocs.push({ id: doc.id, ...data });
			});
			const truncated = rawDocs.length > effectiveLimit;
			const docsToScan = truncated ? rawDocs.slice(0, effectiveLimit) : rawDocs;
			let excludedExpiredCount = 0;
			let excludedFilterCount = 0;

			function applyAck(data) {
				breakdown[data.action] += 1;
				resultBase.total += 1;
				if (typeof data.symbol === 'string' && data.symbol.trim()) {
					resultBase.bySymbol[data.symbol.trim().toUpperCase()] = (resultBase.bySymbol[data.symbol.trim().toUpperCase()] || 0) + 1;
				}
				if (typeof data.exchange === 'string' && data.exchange.trim()) {
					resultBase.byExchange[data.exchange.trim().toUpperCase()] = (resultBase.byExchange[data.exchange.trim().toUpperCase()] || 0) + 1;
				}
			}

			for (const data of docsToScan) {
				if (!VALID_ACTIONS.has(data.action)) {
					excludedFilterCount += 1;
					continue;
				}
				const ackMs = getTimestampMillis(data.acknowledgedAt) ?? getTimestampMillis(data.updatedAt);
				if (Number.isFinite(fromMs) && ackMs !== null && ackMs < fromMs) {
					excludedFilterCount += 1;
					continue;
				}
				if (Number.isFinite(toMs) && ackMs !== null && ackMs > toMs) {
					excludedFilterCount += 1;
					continue;
				}
				const expiresMs = getTimestampMillis(data.expiresAt);
				if (expiresMs !== null && expiresMs <= nowMs) {
					excludedExpiredCount += 1;
					continue;
				}
				if (normSymbol && String(data.symbol || '').toUpperCase() !== normSymbol) {
					excludedFilterCount += 1;
					continue;
				}
				if (normExchange && String(data.exchange || '').toUpperCase() !== normExchange) {
					excludedFilterCount += 1;
					continue;
				}
				applyAck(data);
			}
			resultBase.storage = 'firestore';
			resultBase.window = windowMeta;
			resultBase.coverage = buildCoverage({
				complete: !truncated,
				truncated,
				degraded: false,
				reason: truncated ? 'scan_limit_reached' : null,
				scope: 'window',
				scannedCount: docsToScan.length,
				matchedCount: resultBase.total,
				excludedExpiredCount,
				excludedFilterCount,
				limit: effectiveLimit,
			});
			return resultBase;
		} catch (error) {
			readFailed = true;
			console.warn('[AlertAcknowledgementService] Failed to summarize acknowledgements from Firestore, falling back to memory store:', error.message);
		}
	}

	const windowDocs = [];
	for (const stored of memoryStore.values()) {
		const ackMs = getTimestampMillis(stored.acknowledgedAt);
		if (Number.isFinite(fromMs) && ackMs !== null && ackMs < fromMs) continue;
		if (Number.isFinite(toMs) && ackMs !== null && ackMs > toMs) continue;
		windowDocs.push(stored);
	}
	windowDocs.sort((a, b) => getAlertRecordTimestampMs(b, 'acknowledgedAt') - getAlertRecordTimestampMs(a, 'acknowledgedAt'));
	const truncated = windowDocs.length > effectiveLimit;
	const docsToScan = truncated ? windowDocs.slice(0, effectiveLimit) : windowDocs;

	let total = 0;
	let excludedExpiredCount = 0;
	let excludedFilterCount = 0;
	const bySymbol = {};
	const byExchange = {};
	for (const stored of docsToScan) {
		if (!VALID_ACTIONS.has(stored.action)) {
			excludedFilterCount += 1;
			continue;
		}
		const expiresMs = getTimestampMillis(stored.expiresAt);
		if (expiresMs !== null && expiresMs <= nowMs) {
			excludedExpiredCount += 1;
			continue;
		}
		if (normSymbol && String(stored.symbol || '').toUpperCase() !== normSymbol) {
			excludedFilterCount += 1;
			continue;
		}
		if (normExchange && String(stored.exchange || '').toUpperCase() !== normExchange) {
			excludedFilterCount += 1;
			continue;
		}
		breakdown[stored.action] += 1;
		total += 1;
		if (typeof stored.symbol === 'string' && stored.symbol.trim()) {
			bySymbol[stored.symbol.trim().toUpperCase()] = (bySymbol[stored.symbol.trim().toUpperCase()] || 0) + 1;
		}
		if (typeof stored.exchange === 'string' && stored.exchange.trim()) {
			byExchange[stored.exchange.trim().toUpperCase()] = (byExchange[stored.exchange.trim().toUpperCase()] || 0) + 1;
		}
	}
	return {
		total,
		breakdown,
		bySymbol,
		byExchange,
		storage: 'memory',
		window: windowMeta,
		coverage: buildCoverage({
			complete: false,
			truncated,
			degraded: true,
			reason: readFailed ? 'read_error' : 'memory_fallback',
			scope: 'window',
			scannedCount: docsToScan.length,
			matchedCount: total,
			excludedExpiredCount,
			excludedFilterCount,
			limit: effectiveLimit,
		}),
	};
}

function clearMemoryStore() {
	memoryStore = new Map();
}

function _resetForTests() {
	clearMemoryStore();
}

function buildEmptyAcknowledgementSummary({ degraded = false, reason = null, limit = null } = {}) {
	return {
		total: 0,
		breakdown: emptyBreakdown(),
		bySymbol: {},
		byExchange: {},
		storage: 'memory',
		window: { from: null, to: null, limit },
		coverage: buildCoverage({
			complete: !degraded,
			truncated: false,
			degraded,
			reason,
			scope: 'window',
			scannedCount: 0,
			matchedCount: 0,
			excludedExpiredCount: 0,
			excludedFilterCount: 0,
			limit,
		}),
	};
}

module.exports = {
	isEnabled,
	saveAcknowledgement,
	getAcknowledgement,
	listAcknowledgements,
	getAcknowledgementBreakdown,
	summarizeAcknowledgements,
	buildEmptyAcknowledgementSummary,
	clearMemoryStore,
	_resetForTests,
	VALID_ACTIONS,
	COLLECTION_NAME,
	STORAGE_UNAVAILABLE_CODE,
	INVALID_REQUEST_CODE,
	DEFAULT_NOTES_MAX_LENGTH,
	hashChatId,
	toAcknowledgementDocumentId,
};
