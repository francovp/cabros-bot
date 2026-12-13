'use strict';

const { v4: uuidv4 } = require('uuid');
const alertStorageService = require('../storage/AlertStorageService');
const { isFirestoreConfigured } = require('../storage/firestoreConfig');
const { firestoreWriteMetricsService } = require('../storage/FirestoreWriteMetricsService');
const { classifyFirestoreError } = require('../storage/firestoreErrorCategories');
const {
	normalizeTradingViewTimeframe,
	SUPPORTED_MCP_TIMEFRAMES,
} = require('../tradingview/parseTradingViewSignal');
const { SUPPORTED_SCAN_TYPES } = require('../tradingview/marketScannerReport');
const { parseSymbolIdentifier } = require('../tradingview/expandedAnalysisAlertReport');

const COLLECTION_NAME = 'chatSubscriptions';
const READ_METRICS_DOMAIN = 'chatSubscriptions';
const DEFAULT_MIN_INTERVAL_MS = 3600000;

async function readWithMetrics(work) {
	let result;
	try {
		result = await work();
	} catch (error) {
		try {
			firestoreWriteMetricsService.recordReadFailure(READ_METRICS_DOMAIN, classifyFirestoreError(error));
		} catch {
			// Monitoring must remain fail-open.
		}
		throw error;
	}
	try {
		firestoreWriteMetricsService.recordReadSuccess(READ_METRICS_DOMAIN);
	} catch {
		// Monitoring must remain fail-open.
	}
	return result;
}
const MAX_SUBSCRIPTION_INTERVAL_MS = 365 * 24 * 3600 * 1000;
const MAX_SUBSCRIPTIONS_PER_CHAT = 10;
const MAX_LIST_ENTRIES = 50;
const MAX_ANALYSIS_SYMBOLS = 50;
const MAX_RESULT_SUMMARY_LENGTH = 100;

const SUPPORTED_TYPES = new Set(['scanner', 'analysis']);
const SUPPORTED_TIMEFRAME_ALIASES = new Set([
	'5', '5M', '15', '15M', '60', '1H', '240', '4H',
	'1440', 'D', '1D', '10080', 'W', '1W', '43200', 'M', '1M',
]);

class ChatSubscriptionValidationError extends Error {
	constructor(message, code = 'INVALID_REQUEST') {
		super(message);
		this.name = 'ChatSubscriptionValidationError';
		this.code = code;
		this.statusCode = 400;
	}
}

function stripUndefinedFieldsDeep(value) {
	if (value === null || typeof value !== 'object' || value instanceof Date) {
		return value;
	}
	if (Array.isArray(value)) {
		return value
			.map((item) => stripUndefinedFieldsDeep(item))
			.filter((item) => item !== undefined);
	}
	const result = {};
	for (const [key, val] of Object.entries(value)) {
		if (val !== undefined) {
			result[key] = stripUndefinedFieldsDeep(val);
		}
	}
	return result;
}

function toDateValue(value) {
	if (value === undefined || value === null || value === '') {
		return null;
	}
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value;
	}
	if (typeof value.toDate === 'function') {
		const converted = value.toDate();
		return converted instanceof Date && !Number.isNaN(converted.getTime()) ? converted : null;
	}
	if (typeof value === 'string' || typeof value === 'number') {
		const parsed = new Date(value);
		return Number.isNaN(parsed.getTime()) ? null : parsed;
	}
	return null;
}

function isRecordExpired(record, nowMs = Date.now()) {
	const expiresAt = toDateValue(record && record.expiresAt);
	return expiresAt !== null && expiresAt.getTime() <= nowMs;
}

function parseEnvInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
	if (value === undefined || value === null || value === '') {
		return fallback;
	}
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
		return fallback;
	}
	return Math.max(min, Math.min(parsed, max));
}

/**
 * Environment-only burst-abuse guardrail (excluded from Remote Config so remote
 * overrides cannot bypass the MCP/Gemini rate floor).
 */
function getMinIntervalMs() {
	const raw = process.env.CHAT_SUBSCRIPTION_MIN_INTERVAL_MS;
	return parseEnvInt(raw, DEFAULT_MIN_INTERVAL_MS, 60000, 24 * 3600 * 1000);
}

function normalizeTimeframe(raw) {
	if (raw === undefined) {
		return '1D';
	}
	if (raw === null || typeof raw !== 'string') {
		throw new ChatSubscriptionValidationError('timeframe must be a non-empty string');
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new ChatSubscriptionValidationError('timeframe must be a non-empty string');
	}
	const upper = trimmed.toUpperCase();
	if (!SUPPORTED_TIMEFRAME_ALIASES.has(upper)) {
		throw new ChatSubscriptionValidationError(
			`Unsupported timeframe '${trimmed}'. Supported: ${Array.from(SUPPORTED_MCP_TIMEFRAMES).join(', ')}`,
		);
	}
	return normalizeTradingViewTimeframe(trimmed) || '1D';
}

function normalizeScans(scans) {
	if (scans === undefined) {
		return ['top_gainers', 'top_losers', 'volume_breakout_scanner'];
	}
	if (scans === null) {
		throw new ChatSubscriptionValidationError('scans must be an array or comma-separated string');
	}
	let list;
	if (Array.isArray(scans)) {
		list = scans;
	} else if (typeof scans === 'string') {
		list = scans.split(',').map((s) => s.trim()).filter(Boolean);
	} else {
		throw new ChatSubscriptionValidationError('scans must be an array or comma-separated string');
	}
	if (list.length === 0) {
		throw new ChatSubscriptionValidationError('scans must contain at least one entry');
	}
	const normalized = [];
	for (const scan of list) {
		if (typeof scan !== 'string') {
			throw new ChatSubscriptionValidationError('scans entries must be strings');
		}
		if (!SUPPORTED_SCAN_TYPES.has(scan)) {
			throw new ChatSubscriptionValidationError(
				`Unsupported scan type '${scan}'. Supported: ${Array.from(SUPPORTED_SCAN_TYPES).join(', ')}`,
			);
		}
		normalized.push(scan);
	}
	return Array.from(new Set(normalized));
}

function normalizeSymbols(symbols, defaultExchange = 'BINANCE') {
	if (symbols === undefined || symbols === null) {
		throw new ChatSubscriptionValidationError('analysis subscriptions require symbols');
	}
	let list;
	if (Array.isArray(symbols)) {
		list = symbols;
	} else if (typeof symbols === 'string') {
		list = symbols.split(',').map((s) => s.trim()).filter(Boolean);
	} else {
		throw new ChatSubscriptionValidationError('symbols must be an array or comma-separated string');
	}
	if (list.length === 0) {
		throw new ChatSubscriptionValidationError('symbols must contain at least one entry');
	}
	const normalized = [];
	for (const sym of list) {
		if (typeof sym !== 'string') {
			throw new ChatSubscriptionValidationError('symbols entries must be strings');
		}
		const upper = sym.toUpperCase().trim();
		if (!upper) {
			throw new ChatSubscriptionValidationError('symbols entries must be non-empty');
		}
		if (!/^[A-Z0-9._:-]{1,40}$/.test(upper)) {
			throw new ChatSubscriptionValidationError(
				`Invalid symbol '${sym}'. Use exchange-qualified tickers such as BINANCE:BTCUSDT`,
			);
		}
		// Qualify bare tickers with the subscription exchange because JobService
		// expanded-analysis expects EXCHANGE:SYMBOL identifiers.
		const qualified = upper.includes(':') ? upper : `${defaultExchange}:${upper}`;
		try {
			parseSymbolIdentifier(qualified);
		} catch (error) {
			throw new ChatSubscriptionValidationError(error.message);
		}
		normalized.push(qualified);
	}
	const deduped = Array.from(new Set(normalized));
	if (deduped.length > MAX_ANALYSIS_SYMBOLS) {
		throw new ChatSubscriptionValidationError(
			`Too many symbols (${deduped.length}); maximum allowed is ${MAX_ANALYSIS_SYMBOLS}`,
		);
	}
	return deduped;
}

function parseIntervalMs(raw) {
	if (raw === undefined || raw === null || raw === '') {
		return null;
	}
	let parsedMs;
	if (typeof raw === 'number') {
		if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
			throw new ChatSubscriptionValidationError('interval must be a positive integer number of ms');
		}
		parsedMs = raw;
	} else if (typeof raw !== 'string') {
		throw new ChatSubscriptionValidationError('interval must be a string like "4h" or a number');
	} else {
		const trimmed = raw.trim().toLowerCase();
		if (!trimmed) {
			return null;
		}
		const match = trimmed.match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/);
		if (!match) {
			if (/^\d+$/.test(trimmed)) {
				parsedMs = parseInt(trimmed, 10);
			} else {
				throw new ChatSubscriptionValidationError(
					'interval must match "<n>m|<n>h|<n>d|<n>w" (e.g. 4h, 24h) or be a millisecond integer',
				);
			}
		} else {
			const val = parseInt(match[1], 10);
			const unit = match[2];
			if (unit.startsWith('m')) {
				parsedMs = val * 60 * 1000;
			} else if (unit.startsWith('h')) {
				parsedMs = val * 3600 * 1000;
			} else if (unit.startsWith('d')) {
				parsedMs = val * 86400 * 1000;
			} else if (unit.startsWith('w')) {
				parsedMs = val * 7 * 86400 * 1000;
			} else {
				throw new ChatSubscriptionValidationError('unsupported interval unit');
			}
		}
	}

	if (!Number.isSafeInteger(parsedMs) || parsedMs <= 0 || parsedMs > MAX_SUBSCRIPTION_INTERVAL_MS) {
		throw new ChatSubscriptionValidationError(
			`interval must be between 1ms and ${MAX_SUBSCRIPTION_INTERVAL_MS}ms (365 days)`,
		);
	}
	return parsedMs;
}

function clampIntervalMs(requested, minOverride) {
	const min = minOverride !== undefined ? minOverride : getMinIntervalMs();
	if (requested < min) {
		console.warn(`[ChatSubscriptionService] Requested interval ${requested}ms is below minimum ${min}ms; clamping up.`);
		return { value: min, clamped: true };
	}
	return { value: requested, clamped: false };
}

function normalizeExchange(raw) {
	if (raw === undefined) {
		return 'BINANCE';
	}
	if (raw === null || typeof raw !== 'string') {
		throw new ChatSubscriptionValidationError('exchange must be a non-empty string');
	}
	const trimmed = raw.trim().toUpperCase();
	if (!trimmed) {
		throw new ChatSubscriptionValidationError('exchange must be a non-empty string');
	}
	if (!/^[A-Z0-9._:-]{2,30}$/.test(trimmed)) {
		throw new ChatSubscriptionValidationError(`Invalid exchange '${raw}'`);
	}
	return trimmed;
}

function canonicalizeValue(value) {
	if (value === null || typeof value !== 'object' || value instanceof Date) {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeValue(item));
	}
	const sorted = {};
	for (const key of Object.keys(value).sort()) {
		if (value[key] !== undefined) {
			sorted[key] = canonicalizeValue(value[key]);
		}
	}
	return sorted;
}

function buildSubscriptionKey(chatId, type, params, intervalMs) {
	return JSON.stringify({
		chatId: String(chatId),
		type,
		params: canonicalizeValue(stripUndefinedFieldsDeep(params || {})),
		intervalMs,
	});
}

function normalizeChatId(chatId) {
	if (typeof chatId !== 'string' && typeof chatId !== 'number') {
		throw new ChatSubscriptionValidationError('chatId must be a non-empty string or number');
	}
	if (typeof chatId === 'number' && !Number.isFinite(chatId)) {
		throw new ChatSubscriptionValidationError('chatId must be a finite number');
	}
	const safeChatId = String(chatId).trim();
	if (!safeChatId || safeChatId === '[object Object]') {
		throw new ChatSubscriptionValidationError('chatId is required');
	}
	return safeChatId;
}

function retentionDays() {
	return parseEnvInt(process.env.ALERT_STORAGE_RETENTION_DAYS, 90, 1, 3650);
}

/**
 * Computes Firestore TTL expiration (`expiresAt`). In-memory reads also filter
 * expired entries via `isRecordExpired` when Firestore TTL is absent.
 */
function computeExpiresAt(baseDate, intervalMs = 0) {
	const days = retentionDays();
	const retentionMs = days * 86400 * 1000;
	const minRunTtlMs = Number.isFinite(intervalMs) && intervalMs > 0
		? intervalMs + 86400 * 1000
		: 0;
	return new Date(baseDate.getTime() + Math.max(retentionMs, minRunTtlMs));
}

function serializeSubscription(record) {
	if (!record) {
		return null;
	}
	const createdAt = toDateValue(record.createdAt);
	const nextRunAt = toDateValue(record.nextRunAt);
	const updatedAt = toDateValue(record.updatedAt);
	const expiresAt = toDateValue(record.expiresAt);
	return {
		subscriptionId: record.subscriptionId,
		chatId: record.chatId,
		type: record.type,
		params: record.params || {},
		intervalMs: record.intervalMs,
		nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
		lastJobId: record.lastJobId || null,
		lastResultSummary: record.lastResultSummary || null,
		createdAt: createdAt ? createdAt.toISOString() : null,
		updatedAt: updatedAt ? updatedAt.toISOString() : null,
		expiresAt: expiresAt ? expiresAt.toISOString() : null,
	};
}

class ChatSubscriptionService {
	constructor(options = {}) {
		this._explicitMinIntervalMs = options.minIntervalMs;
		this.minIntervalMs = options.minIntervalMs !== undefined ? options.minIntervalMs : getMinIntervalMs();
		this._isFirestoreConfigured = options.isFirestoreConfigured || isFirestoreConfigured;
		this._getFirestore = options.getFirestore || (() => alertStorageService.getFirestore());
		this._byId = new Map();
		this._keyToId = new Map();
		this._inFlightCreates = new Map();
		this._chatQueues = new Map();
		this._pendingScheduleUpdates = new Map();
		this._pendingCreates = new Set();
	}

	async _withChatLock(chatId, fn) {
		const key = String(chatId);
		const prev = this._chatQueues.get(key) || Promise.resolve();
		let release;
		const next = new Promise((resolve) => {
			release = resolve;
		});
		const tail = prev.then(() => next, () => next);
		this._chatQueues.set(key, tail);
		await prev.catch(() => {});
		try {
			return await fn();
		} finally {
			release();
			if (this._chatQueues.get(key) === tail) {
				this._chatQueues.delete(key);
			}
		}
	}

	getEffectiveMinIntervalMs() {
		return this._explicitMinIntervalMs !== undefined ? this._explicitMinIntervalMs : getMinIntervalMs();
	}

	_storeInMemory(record) {
		if (!record || !record.subscriptionId) return;
		const key = buildSubscriptionKey(record.chatId, record.type, record.params, record.intervalMs);
		this._byId.set(record.subscriptionId, record);
		this._keyToId.set(key, record.subscriptionId);
	}

	_deleteFromMemory(subscriptionId) {
		const existing = this._byId.get(subscriptionId);
		if (!existing) return false;
		this._byId.delete(subscriptionId);
		const key = buildSubscriptionKey(existing.chatId, existing.type, existing.params, existing.intervalMs);
		if (this._keyToId.get(key) === subscriptionId) {
			this._keyToId.delete(key);
		}
		return true;
	}

	validateParams(type, params) {
		if (!SUPPORTED_TYPES.has(type)) {
			throw new ChatSubscriptionValidationError(
				`type must be one of: ${Array.from(SUPPORTED_TYPES).join(', ')}`,
			);
		}
		const safeParams = params && typeof params === 'object' ? params : {};
		const out = {};
		const exchange = normalizeExchange(safeParams.exchange);
		out.exchange = exchange;
		out.timeframe = normalizeTimeframe(safeParams.timeframe);
		if (type === 'scanner') {
			out.scans = normalizeScans(safeParams.scans);
		} else {
			out.symbols = normalizeSymbols(safeParams.symbols, exchange);
		}
		return out;
	}

	validateInterval(rawInterval) {
		const effectiveMin = this.getEffectiveMinIntervalMs();
		const parsed = parseIntervalMs(rawInterval);
		if (parsed === null) {
			throw new ChatSubscriptionValidationError(
				`interval is required. Use "<n>h" or "<n>m" with a minimum of ${effectiveMin / 60000} minutes`,
			);
		}
		const { value, clamped } = clampIntervalMs(parsed, effectiveMin);
		return { intervalMs: value, clamped };
	}

	buildRequestPayload(chatId, type, params, intervalMs) {
		const safeChatId = normalizeChatId(chatId);
		const cleanParams = this.validateParams(type, params);
		const { intervalMs: cleanInterval, clamped } = this.validateInterval(intervalMs);
		return {
			chatId: safeChatId,
			type,
			params: cleanParams,
			intervalMs: cleanInterval,
			clamped,
		};
	}

	async createSubscription({ chatId, type, params, intervalMs }) {
		const payload = this.buildRequestPayload(chatId, type, params, intervalMs);
		const key = buildSubscriptionKey(payload.chatId, payload.type, payload.params, payload.intervalMs);

		if (this._inFlightCreates.has(key)) {
			return this._inFlightCreates.get(key);
		}

		// Serialize admission per chat so concurrent distinct /subscribe calls cannot
		// read the same count and exceed MAX_SUBSCRIPTIONS_PER_CHAT.
		const createPromise = this._withChatLock(
			payload.chatId,
			() => this._createSubscriptionInternal(payload, key),
		).finally(() => {
			if (this._inFlightCreates.get(key) === createPromise) {
				this._inFlightCreates.delete(key);
			}
		});
		this._inFlightCreates.set(key, createPromise);
		return createPromise;
	}

	_countActivePendingCreates(chatId, durableIds, nowMs) {
		let count = 0;
		for (const pendingId of Array.from(this._pendingCreates)) {
			const pendingRec = this._byId.get(pendingId);
			if (!pendingRec || isRecordExpired(pendingRec, nowMs)) {
				this._pendingCreates.delete(pendingId);
				continue;
			}
			if (pendingRec.chatId === chatId && !durableIds.has(pendingId)) {
				count += 1;
			}
		}
		return count;
	}

	_evaluateDurableAdmission(snap, payload, key, nowMs) {
		let activeCount = 0;
		let reused = null;
		const durableIds = new Set();
		snap.forEach((doc) => {
			const data = doc.data() || {};
			if (isRecordExpired(data, nowMs)) {
				return;
			}
			durableIds.add(doc.id);
			activeCount += 1;
			if (!reused && buildSubscriptionKey(payload.chatId, data.type, data.params || {}, data.intervalMs) === key) {
				reused = { id: doc.id, data };
			}
		});
		if (reused) {
			return { reused };
		}
		const pendingCount = this._countActivePendingCreates(payload.chatId, durableIds, nowMs);
		if (activeCount + pendingCount >= MAX_SUBSCRIPTIONS_PER_CHAT) {
			throw new ChatSubscriptionValidationError(
				`Chat already has ${MAX_SUBSCRIPTIONS_PER_CHAT} subscriptions; unsubscribe before adding more.`,
			);
		}
		return { reused: null };
	}

	async _createSubscriptionInternal(payload, key) {
		const nowMs = Date.now();
		const firestoreReady = this._isFirestoreConfigured();
		const existingId = this._keyToId.get(key);
		const existing = existingId ? this._byId.get(existingId) : null;
		if (existing && !isRecordExpired(existing, nowMs)) {
			// Skip memory shortcut when Firestore is configured (unless locally pending)
			// so multi-replica deletions are verified against durable storage.
			if (!firestoreReady || this._pendingCreates.has(existing.subscriptionId)) {
				return { subscription: serializeSubscription(existing), created: false, clamped: payload.clamped };
			}
		} else if (existing) {
			this._deleteFromMemory(existing.subscriptionId);
		}

		if (firestoreReady) {
			try {
				const db = this._getFirestore();
				const collection = db.collection(COLLECTION_NAME);
				const now = new Date();
				const newId = uuidv4();
				const newDocData = stripUndefinedFieldsDeep({
					chatId: payload.chatId,
					type: payload.type,
					params: payload.params,
					intervalMs: payload.intervalMs,
					nextRunAt: new Date(now.getTime() + payload.intervalMs),
					lastJobId: null,
					lastResultSummary: null,
					createdAt: now,
					updatedAt: now,
					expiresAt: computeExpiresAt(now, payload.intervalMs),
				});

				if (typeof db.runTransaction === 'function') {
					const txResult = await db.runTransaction(async (tx) => {
						const q = collection.where('chatId', '==', payload.chatId);
						const snap = await readWithMetrics(() => tx.get(q));
						const admission = this._evaluateDurableAdmission(snap, payload, key, nowMs);
						if (admission.reused) {
							return { reused: admission.reused };
						}
						tx.set(collection.doc(newId), newDocData);
						return { createdRecord: { subscriptionId: newId, ...newDocData } };
					});
					if (txResult.reused) {
						const r = txResult.reused;
						const restored = {
							subscriptionId: r.id,
							chatId: r.data.chatId,
							type: r.data.type,
							params: r.data.params || {},
							intervalMs: r.data.intervalMs,
							nextRunAt: r.data.nextRunAt,
							lastJobId: r.data.lastJobId || null,
							lastResultSummary: r.data.lastResultSummary || null,
							createdAt: r.data.createdAt,
							updatedAt: r.data.updatedAt,
							expiresAt: r.data.expiresAt,
						};
						this._storeInMemory(restored);
						return { subscription: serializeSubscription(restored), created: false, clamped: payload.clamped };
					}
					if (existing && existing.subscriptionId !== txResult.createdRecord.subscriptionId) {
						this._deleteFromMemory(existing.subscriptionId);
					}
					this._storeInMemory(txResult.createdRecord);
					return { subscription: serializeSubscription(txResult.createdRecord), created: true, clamped: payload.clamped };
				}

				// Fallback for Firestore mocks without runTransaction (still single-field indexed).
				const existingSnap = await readWithMetrics(() => collection.where('chatId', '==', payload.chatId).get());
				const admission = this._evaluateDurableAdmission(existingSnap, payload, key, nowMs);
				if (admission.reused) {
					const restored = {
						subscriptionId: admission.reused.id,
						chatId: admission.reused.data.chatId,
						type: admission.reused.data.type,
						params: admission.reused.data.params || {},
						intervalMs: admission.reused.data.intervalMs,
						nextRunAt: admission.reused.data.nextRunAt,
						lastJobId: admission.reused.data.lastJobId || null,
						lastResultSummary: admission.reused.data.lastResultSummary || null,
						createdAt: admission.reused.data.createdAt,
						updatedAt: admission.reused.data.updatedAt,
						expiresAt: admission.reused.data.expiresAt,
					};
					this._storeInMemory(restored);
					return {
						subscription: serializeSubscription(restored),
						created: false,
						clamped: payload.clamped,
					};
				}
				await collection.doc(newId).set(newDocData);
				const createdRecord = { subscriptionId: newId, ...newDocData };
				if (existing && existing.subscriptionId !== newId) {
					this._deleteFromMemory(existing.subscriptionId);
				}
				this._storeInMemory(createdRecord);
				return { subscription: serializeSubscription(createdRecord), created: true, clamped: payload.clamped };
			} catch (error) {
				if (error instanceof ChatSubscriptionValidationError) {
					throw error;
				}
				console.warn('[ChatSubscriptionService] Firestore create failed; using memory:', error.message);
			}
		}

		const existingForChat = await this.listSubscriptions({ chatId: payload.chatId, limit: 1000 });
		const matchedExisting = existingForChat.find(
			(sub) => buildSubscriptionKey(payload.chatId, sub.type, sub.params || {}, sub.intervalMs) === key,
		);
		if (matchedExisting) {
			return { subscription: matchedExisting, created: false, clamped: payload.clamped };
		}
		if (existing) {
			this._deleteFromMemory(existing.subscriptionId);
		}
		if (existingForChat.length >= MAX_SUBSCRIPTIONS_PER_CHAT) {
			throw new ChatSubscriptionValidationError(
				`Chat already has ${MAX_SUBSCRIPTIONS_PER_CHAT} subscriptions; unsubscribe before adding more.`,
			);
		}

		const now = new Date();
		const record = {
			subscriptionId: uuidv4(),
			chatId: payload.chatId,
			type: payload.type,
			params: payload.params,
			intervalMs: payload.intervalMs,
			nextRunAt: new Date(now.getTime() + payload.intervalMs),
			lastJobId: null,
			lastResultSummary: null,
			createdAt: now,
			updatedAt: now,
			expiresAt: computeExpiresAt(now, payload.intervalMs),
		};

		this._storeInMemory(record);
		if (firestoreReady) {
			this._pendingCreates.add(record.subscriptionId);
		}
		return { subscription: serializeSubscription(record), created: true, clamped: payload.clamped };
	}

	async listSubscriptions({ chatId, limit = MAX_LIST_ENTRIES } = {}) {
		const nowMs = Date.now();
		const hasChatFilter = chatId !== undefined && chatId !== null;
		const safeChatId = hasChatFilter ? String(chatId).trim() : null;
		if (hasChatFilter && !safeChatId) {
			return [];
		}
		const byId = new Map();
		let firestoreLoaded = false;

		if (this._isFirestoreConfigured()) {
			try {
				const collection = this._getFirestore().collection(COLLECTION_NAME);
				let query = collection;
				if (safeChatId) {
					query = query.where('chatId', '==', safeChatId);
				}
				const snap = await readWithMetrics(() => query.get());
				firestoreLoaded = true;
				snap.forEach((doc) => {
					const data = doc.data() || {};
					let rec = { subscriptionId: doc.id, ...data };
					if (!isRecordExpired(rec, nowMs)) {
						// Preserve unresolved schedule updates whose durable write failed so
						// a subsequent read cannot rewind nextRunAt and re-fire every sweep.
						const pending = this._pendingScheduleUpdates.get(doc.id);
						if (pending) {
							const docNext = toDateValue(rec.nextRunAt);
							const pendingNext = toDateValue(pending.nextRunAt);
							if (!docNext || (pendingNext && pendingNext.getTime() >= docNext.getTime())) {
								rec = { ...rec, ...pending };
							} else {
								this._pendingScheduleUpdates.delete(doc.id);
							}
						}
						this._pendingCreates.delete(doc.id);
						byId.set(doc.id, rec);
						this._storeInMemory(rec);
					}
				});
				// Preserve memory-fallback creates whose initial Firestore write failed so
				// a subsequent healthy read does not prune them before delivery/cancellation.
				for (const pendingId of Array.from(this._pendingCreates)) {
					const pendingRec = this._byId.get(pendingId);
					if (!pendingRec || isRecordExpired(pendingRec, nowMs)) {
						this._pendingCreates.delete(pendingId);
						continue;
					}
					if ((!safeChatId || pendingRec.chatId === safeChatId) && !byId.has(pendingId)) {
						byId.set(pendingId, pendingRec);
					}
				}
				// Prune local cache entries removed from Firestore by other replicas.
				for (const [cachedId, cachedRec] of Array.from(this._byId.entries())) {
					if ((!safeChatId || cachedRec.chatId === safeChatId) && !byId.has(cachedId) && !this._pendingCreates.has(cachedId)) {
						this._deleteFromMemory(cachedId);
					}
				}
			} catch (error) {
				console.warn('[ChatSubscriptionService] Firestore list failed; falling back to memory:', error.message);
			}
		}

		if (!firestoreLoaded) {
			for (const rec of this._byId.values()) {
				if (safeChatId && rec.chatId !== safeChatId) {
					continue;
				}
				if (isRecordExpired(rec, nowMs)) {
					this._deleteFromMemory(rec.subscriptionId);
					continue;
				}
				byId.set(rec.subscriptionId, rec);
			}
		}

		const records = Array.from(byId.values());
		records.sort((a, b) => {
			const aDate = toDateValue(a.nextRunAt);
			const bDate = toDateValue(b.nextRunAt);
			const aNext = aDate ? aDate.getTime() : 0;
			const bNext = bDate ? bDate.getTime() : 0;
			return aNext - bNext;
		});

		return records.slice(0, limit).map(serializeSubscription);
	}

	async deleteSubscription({ chatId, subscriptionId, all = false }) {
		const safeChatId = normalizeChatId(chatId);
		const targetId = subscriptionId ? String(subscriptionId).trim() : null;

		return this._withChatLock(safeChatId, async () => {
			const deletedIds = new Set();

			const findTargetIds = (candidates) => {
				if (all) {
					return candidates.map((rec) => rec.subscriptionId);
				}
				if (!targetId) return [];
				const exact = candidates.filter((rec) => rec.subscriptionId === targetId);
				if (exact.length > 0) {
					return exact.map((rec) => rec.subscriptionId);
				}
				if (targetId.length >= 4) {
					const prefixMatches = candidates.filter((rec) => rec.subscriptionId.startsWith(targetId));
					if (prefixMatches.length === 1) {
						return [prefixMatches[0].subscriptionId];
					}
				}
				return [];
			};

			if (this._isFirestoreConfigured()) {
				try {
					const collection = this._getFirestore().collection(COLLECTION_NAME);
					const snap = await readWithMetrics(() => collection.where('chatId', '==', safeChatId).get());
					const fsCandidates = [];
					snap.forEach((doc) => {
						fsCandidates.push({ subscriptionId: doc.id, ref: doc.ref });
					});
					const idsToDelete = new Set(findTargetIds(fsCandidates));
					const deletes = [];
					for (const candidate of fsCandidates) {
						if (idsToDelete.has(candidate.subscriptionId)) {
							deletes.push(
								candidate.ref.delete().then(() => {
									deletedIds.add(candidate.subscriptionId);
									this._deleteFromMemory(candidate.subscriptionId);
									this._pendingScheduleUpdates.delete(candidate.subscriptionId);
									this._pendingCreates.delete(candidate.subscriptionId);
								}),
							);
						}
					}
					await Promise.all(deletes);
					const pendingMemCandidates = Array.from(this._pendingCreates)
						.map((id) => this._byId.get(id))
						.filter((rec) => rec && rec.chatId === safeChatId && !deletedIds.has(rec.subscriptionId));
					for (const idToDelete of findTargetIds(pendingMemCandidates)) {
						if (this._deleteFromMemory(idToDelete)) {
							deletedIds.add(idToDelete);
							this._pendingScheduleUpdates.delete(idToDelete);
							this._pendingCreates.delete(idToDelete);
						}
					}
				} catch (error) {
					const category = classifyFirestoreError(error);
					console.error('[ChatSubscriptionService] Durable subscription cancellation failed:', {
						category,
						message: error && error.message ? error.message : String(error),
					});
					// Fail honestly rather than claiming durable deletion succeeded when
					// Firestore failed; otherwise the subscription would reappear on next read.
					const err = new ChatSubscriptionValidationError(
						`Durable subscription cancellation is temporarily unavailable (${category}).`,
						'CHAT_SUBSCRIPTION_STORAGE_UNAVAILABLE',
					);
					err.statusCode = 503;
					throw err;
				}
				return { deleted: deletedIds.size, requested: all ? 'all' : subscriptionId };
			}

			const memCandidates = Array.from(this._byId.values()).filter((rec) => rec.chatId === safeChatId);
			for (const idToDelete of findTargetIds(memCandidates)) {
				if (this._deleteFromMemory(idToDelete)) {
					deletedIds.add(idToDelete);
					this._pendingScheduleUpdates.delete(idToDelete);
				}
			}

			return { deleted: deletedIds.size, requested: all ? 'all' : subscriptionId };
		});
	}

	async markRunResult({ chatId, subscriptionId, jobId, summary }) {
		if (!chatId || !subscriptionId) {
			return false;
		}
		const safeChatId = String(chatId).trim();
		if (!safeChatId) {
			return false;
		}

		return this._withChatLock(safeChatId, async () => {
			const memoryRec = this._byId.get(subscriptionId);
			if (memoryRec && memoryRec.chatId !== safeChatId) {
				return false;
			}

			const firestoreReady = this._isFirestoreConfigured();
			if (!memoryRec && !firestoreReady) {
				return false;
			}

			let intervalMs = memoryRec ? memoryRec.intervalMs : null;
			if (!memoryRec && firestoreReady) {
				try {
					const docRef = this._getFirestore().collection(COLLECTION_NAME).doc(subscriptionId);
					if (typeof docRef.get === 'function') {
						const doc = await readWithMetrics(() => docRef.get());
						if (!doc.exists) {
							return false;
						}
						const data = doc.data() || {};
						if (data.chatId !== safeChatId) {
							return false;
						}
						intervalMs = data.intervalMs;
					}
				} catch (error) {
					console.warn('[ChatSubscriptionService] Firestore ownership/interval read failed:', error.message);
				}
			}

			const effectiveInterval = intervalMs || this.getEffectiveMinIntervalMs();
			const now = new Date();
			const nextRunAt = new Date(now.getTime() + effectiveInterval);
			const truncatedSummary = typeof summary === 'string'
				? summary.slice(0, MAX_RESULT_SUMMARY_LENGTH)
				: null;
			const update = {
				lastJobId: jobId || null,
				lastResultSummary: truncatedSummary,
				nextRunAt,
				updatedAt: now,
				expiresAt: computeExpiresAt(now, effectiveInterval),
			};

			if (memoryRec) {
				Object.assign(memoryRec, update);
			}

			if (firestoreReady) {
				try {
					const collection = this._getFirestore().collection(COLLECTION_NAME);
					await collection.doc(subscriptionId).update(stripUndefinedFieldsDeep(update));
					this._pendingScheduleUpdates.delete(subscriptionId);
					this._pendingCreates.delete(subscriptionId);
				} catch (error) {
					const errorMessage = String(error && error.message ? error.message : '');
					const isNotFound = Boolean(error && (
						error.code === 5
						|| error.code === 'not-found'
						|| error.code === 'NOT_FOUND'
						|| /\b(?:5\s+not_found|no entity to update)\b/i.test(errorMessage)
						|| /^not[- ]?found$/i.test(errorMessage.trim())
					));
					if (isNotFound) {
						if (memoryRec && memoryRec.chatId === safeChatId && this._pendingCreates.has(subscriptionId)) {
							try {
								const { subscriptionId: _omitId, ...durableRecord } = memoryRec;
								const docRef = this._getFirestore().collection(COLLECTION_NAME).doc(subscriptionId);
								await docRef.set(stripUndefinedFieldsDeep(durableRecord));
								this._pendingCreates.delete(subscriptionId);
								this._pendingScheduleUpdates.delete(subscriptionId);
							} catch (reconcileError) {
								console.warn('[ChatSubscriptionService] Firestore pending-create reconciliation failed; retaining in memory:', reconcileError.message);
							}
							return true;
						}
						this._deleteFromMemory(subscriptionId);
						this._pendingScheduleUpdates.delete(subscriptionId);
						this._pendingCreates.delete(subscriptionId);
						return false;
					}
					console.warn('[ChatSubscriptionService] Firestore update failed; preserving schedule update in memory:', errorMessage);
					this._pendingScheduleUpdates.set(subscriptionId, update);
				}
			}
			return true;
		});
	}

	async runIfActive({ chatId, subscriptionId }, fn) {
		if (!chatId || !subscriptionId) {
			return { executed: false, skipped: true };
		}
		const safeChatId = String(chatId).trim();
		if (!safeChatId) {
			return { executed: false, skipped: true };
		}
		return this._withChatLock(safeChatId, async () => {
			const nowMs = Date.now();
			const memoryRec = this._byId.get(subscriptionId);
			if (memoryRec && memoryRec.chatId !== safeChatId) {
				return { executed: false, skipped: true };
			}
			const isDueAndActive = (rec) => {
				if (!rec || rec.chatId !== safeChatId || isRecordExpired(rec, nowMs)) {
					return false;
				}
				const pending = this._pendingScheduleUpdates.get(subscriptionId);
				const effectiveNext = toDateValue((pending && pending.nextRunAt) || rec.nextRunAt);
				return !effectiveNext || effectiveNext.getTime() <= nowMs;
			};

			let active = false;
			if (this._isFirestoreConfigured()) {
				try {
					const docRef = this._getFirestore().collection(COLLECTION_NAME).doc(subscriptionId);
					if (typeof docRef.get === 'function') {
						const doc = await readWithMetrics(() => docRef.get());
						if (doc.exists) {
							active = isDueAndActive(doc.data() || {});
						} else if (memoryRec && this._pendingCreates.has(subscriptionId)) {
							active = isDueAndActive(memoryRec);
						}
					} else {
						active = isDueAndActive(memoryRec);
					}
				} catch (error) {
					console.warn('[ChatSubscriptionService] Firestore active check failed; falling back to memory:', error.message);
					active = isDueAndActive(memoryRec);
				}
			} else {
				active = isDueAndActive(memoryRec);
			}
			if (!active) {
				return { executed: false, skipped: true };
			}
			const result = await fn();
			return { executed: true, skipped: false, result };
		});
	}

	async getIntervalFor(chatId, subscriptionId) {
		const rec = this._byId.get(subscriptionId);
		if (rec && rec.chatId === String(chatId)) {
			return rec.intervalMs;
		}
		if (this._isFirestoreConfigured()) {
			try {
				const collection = this._getFirestore().collection(COLLECTION_NAME);
				const doc = await readWithMetrics(() => collection.doc(subscriptionId).get());
				if (doc.exists) {
					const data = doc.data() || {};
					if (data.chatId === String(chatId)) {
						return data.intervalMs;
					}
				}
			} catch (error) {
				console.warn('[ChatSubscriptionService] Firestore interval read failed:', error.message);
			}
		}
		return this.getEffectiveMinIntervalMs();
	}

	resetForTests() {
		this._byId.clear();
		this._keyToId.clear();
		this._inFlightCreates.clear();
		this._chatQueues.clear();
		this._pendingScheduleUpdates.clear();
		this._pendingCreates.clear();
	}
}

const chatSubscriptionService = new ChatSubscriptionService();

module.exports = {
	ChatSubscriptionService,
	chatSubscriptionService,
	ChatSubscriptionValidationError,
	COLLECTION_NAME,
	MAX_SUBSCRIPTIONS_PER_CHAT,
	MAX_LIST_ENTRIES,
	SUPPORTED_TYPES,
	getMinIntervalMs,
	parseEnvInt,
	readWithMetrics,
	stripUndefinedFieldsDeep,
};
