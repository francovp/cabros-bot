'use strict';

/**
 * Resumable watchlist feed for new and invalidated signals (issue #1599).
 *
 * Publication model:
 *   - `watchlistSignals` holds one document per signal occurrence with its
 *     lifecycle status (`active` | `superseded` | `expired`), independent of
 *     notification fan-out: one occurrence produces exactly one `new` event
 *     no matter how many chat destinations receive it.
 *   - `watchlistSignalEvents` is the durable publication-ordered log
 *     (`new` | `superseded` | `expired`). Event ids are deterministic
 *     (`new:<signalId>`, `superseded:<signalId>:<bySignalId>`,
 *     `expired:<signalId>`), so two replicas publishing the same confirmed
 *     close converge on the same documents instead of duplicating events.
 *   - An opposite direction supersedes only an active occurrence with the
 *     same strategy, venue, symbol, and timeframe (`seriesKey`).
 *
 * Failure model: publication is fail-open. It must never interrupt alert
 * delivery, so every failure is swallowed into a returned result and a
 * sanitized error category. Reads are explicit: persistence problems throw
 * coded errors the controller maps to HTTP statuses. Reads never dispatch
 * orders or notifications; the only write a read may perform is the bounded
 * lazy expiry sweep that materializes `expired` events.
 */

const alertStorageService = require('../storage/AlertStorageService');
const { firestoreWriteMetricsService } = require('../storage/FirestoreWriteMetricsService');

const SIGNALS_COLLECTION = 'watchlistSignals';
const EVENTS_COLLECTION = 'watchlistSignalEvents';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_SYMBOLS = 50;
const SCAN_PAGE_SIZE = 100;
const MAX_SCAN_PAGES = 10;
const SWEEP_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const SYMBOL_PATTERN = /^[A-Z0-9._/-]{1,30}$/;

const TIMEFRAME_TTL_MS = {
	'1m': 60 * 1000,
	'5m': 5 * 60 * 1000,
	'15m': 15 * 60 * 1000,
	'30m': 30 * 60 * 1000,
	'1h': 60 * 60 * 1000,
	'4h': 4 * 60 * 60 * 1000,
	'1D': DAY_MS,
	'1W': 7 * DAY_MS,
	'1M': 30 * DAY_MS,
};
const DEFAULT_TTL_MS = DAY_MS;

function readSetting(key) {
	let runtime = {};
	try {

		const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
		runtime = (typeof getRuntimeConfig === 'function' ? getRuntimeConfig() : {}) || {};
	} catch {
		runtime = {};
	}
	return runtime[key] !== undefined ? runtime[key] : process.env[key];
}

function codedError(message, code, extra = {}) {
	const error = new Error(message);
	error.code = code;
	Object.assign(error, extra);
	return error;
}

function isValidFirestoreDocumentId(id) {
	if (typeof id !== 'string' || !id) return false;
	if (id === '.' || id === '..') return false;
	if (id.includes('/')) return false;
	if (/^__.*__$/.test(id)) return false;
	if (Buffer.byteLength(id, 'utf8') > 1500) return false;
	return true;
}

function encodeWatchlistFeedCursor({ publishedAtMs, id } = {}) {
	if (!Number.isInteger(publishedAtMs) || publishedAtMs < 0 || !isValidFirestoreDocumentId(id)) {
		return null;
	}
	return Buffer.from(JSON.stringify({ v: 1, publishedAtMs, id }), 'utf8').toString('base64url');
}

function parseWatchlistFeedCursor(rawCursor) {
	if (typeof rawCursor !== 'string' || !rawCursor.trim()) return null;
	try {
		const payload = JSON.parse(Buffer.from(rawCursor.trim(), 'base64url').toString('utf8'));
		if (
			payload
			&& payload.v === 1
			&& Number.isInteger(payload.publishedAtMs)
			&& payload.publishedAtMs >= 0
			&& isValidFirestoreDocumentId(payload.id)
		) {
			return { v: 1, publishedAtMs: payload.publishedAtMs, id: payload.id };
		}
	} catch {
		return null;
	}
	return null;
}

function documentIdOrderField() {
	try {

		const admin = require('firebase-admin');
		return admin.firestore.FieldPath.documentId();
	} catch {
		return '__name__';
	}
}

function normalizeTimeframe(raw) {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	const trimmed = raw.trim();
	const match = /^(\d+)([A-Za-z])$/.exec(trimmed);
	if (match) {
		const unit = match[2].toLowerCase();
		if (unit === 'd') return `${match[1]}D`;
		if (unit === 'w') return `${match[1]}W`;
		if (unit === 'm') {
			// 'm' alone means minutes in TradingView notation unless the
			// value is exactly the monthly alias used by outcome windows.
			return trimmed.toUpperCase() === '1M' ? '1M' : `${match[1]}m`;
		}
		return `${match[1]}${unit}`;
	}
	return trimmed;
}

function ttlMsForTimeframe(timeframe) {
	return TIMEFRAME_TTL_MS[timeframe] || DEFAULT_TTL_MS;
}

function normalizeSide(direction) {
	const value = typeof direction === 'string' ? direction.trim().toLowerCase() : '';
	if (value === 'long' || value === 'buy') return 'buy';
	if (value === 'short' || value === 'sell') return 'sell';
	return null;
}

function normalizeDirection(direction, side) {
	const value = typeof direction === 'string' ? direction.trim().toLowerCase() : '';
	if (['long', 'short', 'buy', 'sell'].includes(value)) return value;
	return side;
}

function parseSymbolList(raw) {
	const values = Array.isArray(raw) ? raw : String(raw || '').split(',');
	const seen = new Set();
	for (const value of values) {
		const symbol = String(value || '').trim().toUpperCase();
		if (symbol && SYMBOL_PATTERN.test(symbol)) seen.add(symbol);
		if (seen.size >= MAX_SYMBOLS) break;
	}
	return [...seen];
}

function positiveFinite(value) {
	const n = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

function cleanString(value, maxLength = 128) {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return trimmed.slice(0, maxLength);
}

function isExcludedSource(source) {
	if (typeof source !== 'string') return false;
	return /(^|[-_\s])(test|canary|smoke|shadow|replay)([-_\s]|$)/i.test(source.trim())
		|| /test-alert/i.test(source);
}

function formatEvent(docId, data = {}) {
	const event = {
		eventId: data.eventId || docId || null,
		signalId: data.signalId || null,
		kind: data.kind || null,
		source: data.source || null,
		strategy: data.strategy || null,
		venue: data.venue || null,
		symbol: data.symbol || null,
		timeframe: data.timeframe || null,
		direction: data.direction || null,
		observedAt: data.observedAt || null,
		publishedAt: data.publishedAt
			|| (Number.isInteger(data.publishedAtMs) ? new Date(data.publishedAtMs).toISOString() : null),
		expiresAt: data.expiresAt || null,
	};
	if (data.informational === true) event.informational = true;
	const referencePrice = positiveFinite(data.referencePrice);
	if (referencePrice !== undefined) event.referencePrice = referencePrice;
	for (const field of ['invalidationLevel', 'targetLevel']) {
		const level = positiveFinite(data[field]);
		if (level !== undefined) event[field] = level;
	}
	const provenance = cleanString(data.levelProvenance);
	if (provenance) event.levelProvenance = provenance;
	const priceSource = cleanString(data.priceSource);
	if (priceSource) event.priceSource = priceSource;
	const supersededBy = cleanString(data.supersededBySignalId);
	if (supersededBy) event.supersededBySignalId = supersededBy;
	return event;
}

function retentionTimestamp(retentionExpiresAtMs) {
	try {

		const admin = require('firebase-admin');
		return admin.firestore.Timestamp.fromMillis(retentionExpiresAtMs);
	} catch {
		return new Date(retentionExpiresAtMs).toISOString();
	}
}

function eventFieldsFromSignal(signalData, kind, eventId, publishedAtMs, extra = {}) {
	const fields = {
		eventId,
		signalId: signalData.signalId,
		kind,
		source: signalData.source,
		strategy: signalData.strategy,
		venue: signalData.venue,
		symbol: signalData.symbol,
		timeframe: signalData.timeframe,
		direction: signalData.direction,
		side: signalData.side,
		seriesKey: signalData.seriesKey,
		observedAt: signalData.observedAt,
		observedAtMs: signalData.observedAtMs,
		publishedAtMs,
		publishedAt: new Date(publishedAtMs).toISOString(),
		expiresAt: signalData.expiresAt,
		expiresAtMs: signalData.expiresAtMs,
		retentionExpiresAtMs: signalData.retentionExpiresAtMs,
		retentionExpiresAt: retentionTimestamp(signalData.retentionExpiresAtMs),
		...extra,
	};
	for (const field of ['referencePrice', 'invalidationLevel', 'targetLevel', 'levelProvenance', 'priceSource', 'informational']) {
		if (signalData[field] !== undefined) fields[field] = signalData[field];
	}
	// Sanitise undefined before any Firestore write.
	for (const key of Object.keys(fields)) {
		if (fields[key] === undefined) delete fields[key];
	}
	return fields;
}

class WatchlistFeedService {
	constructor(deps = {}) {
		this.deps = {
			getFirestore: deps.getFirestore || (() => alertStorageService.getFirestore()),
			now: deps.now || (() => Date.now()),
		};
		this.counters = {
			publishedCount: 0,
			duplicateCount: 0,
			excludedCount: 0,
			failureCount: 0,
		};
		this.lastErrorCategory = null;
		this.lastPublishedAtMs = null;
	}

	isEnabled() {
		const raw = readSetting('ENABLE_WATCHLIST_FEED');
		return raw === true || raw === 'true';
	}

	getRetentionDays() {
		const raw = readSetting('WATCHLIST_FEED_RETENTION_DAYS');
		const parsed = typeof raw === 'number' ? raw : Number(raw);
		if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) return 30;
		return parsed;
	}

	getScopedSymbols() {
		return parseSymbolList(process.env.WATCHLIST_FEED_SYMBOLS);
	}

	isConfigured() {
		return Boolean(String(process.env.WATCHLIST_FEED_API_KEY || '').trim())
			&& this.getScopedSymbols().length > 0;
	}

	getStatus() {
		const enabled = this.isEnabled();
		const configured = this.isConfigured();
		return {
			enabled,
			configured,
			ready: enabled && configured,
			status: enabled ? (configured ? 'ready' : 'misconfigured') : 'disabled',
			collection: EVENTS_COLLECTION,
			retentionDays: this.getRetentionDays(),
			scopedSymbolCount: this.getScopedSymbols().length,
			publishedCount: this.counters.publishedCount,
			duplicateCount: this.counters.duplicateCount,
			failureCount: this.counters.failureCount,
			lastErrorCategory: this.lastErrorCategory,
			lastPublishedAtMs: this.lastPublishedAtMs,
		};
	}

	_fail(category) {
		this.counters.failureCount += 1;
		this.lastErrorCategory = category;
		try {
			firestoreWriteMetricsService.recordWriteFailure('watchlistFeed');
		} catch { /* telemetry must never break publication */ }
	}

	_recordWriteSuccess() {
		try {
			firestoreWriteMetricsService.recordWriteSuccess('watchlistFeed');
		} catch { /* telemetry must never break publication */ }
	}

	_recordReadSuccess() {
		try {
			firestoreWriteMetricsService.recordReadSuccess('watchlistFeed');
		} catch { /* telemetry must never break reads */ }
	}

	_recordReadFailure(category) {
		try {
			firestoreWriteMetricsService.recordReadFailure('watchlistFeed', category);
		} catch { /* telemetry must never break reads */ }
	}

	/**
	 * Publish one confirmed occurrence. Never throws.
	 * @returns {Promise<{published: boolean, reason?: string, eventId?: string}>}
	 */
	async publishSignal(input = {}) {
		try {
			if (
				input.shadow === true
				|| input.dryRun === true
				|| input.replay === true
				|| input.test === true
				|| isExcludedSource(input.source)
			) {
				this.counters.excludedCount += 1;
				return { published: false, reason: 'excluded_traffic' };
			}
			if (!this.isEnabled()) {
				return { published: false, reason: 'disabled' };
			}
			const signalId = cleanString(input.signalId, 500);
			const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : '';
			const side = normalizeSide(input.direction || input.side);
			if (!signalId || !SYMBOL_PATTERN.test(symbol) || !side || !isValidFirestoreDocumentId(`${signalId}`.replace(/\//g, '_'))) {
				this.counters.excludedCount += 1;
				return { published: false, reason: 'invalid_signal' };
			}

			const firestore = this.deps.getFirestore();
			if (!firestore) {
				this._fail('uninitialized');
				return { published: false, reason: 'persistence_unavailable' };
			}

			const signals = firestore.collection(SIGNALS_COLLECTION);
			const events = firestore.collection(EVENTS_COLLECTION);
			const existing = await signals.doc(signalId).get();
			if (existing && existing.exists) {
				this.counters.duplicateCount += 1;
				return { published: false, reason: 'duplicate', duplicate: true };
			}

			const nowMs = this.deps.now();
			const observedMs = Number.isFinite(Date.parse(input.observedAt))
				? Date.parse(input.observedAt)
				: nowMs;
			const timeframe = normalizeTimeframe(input.timeframe);
			const retentionDays = this.getRetentionDays();
			const expiresAtMs = observedMs + ttlMsForTimeframe(timeframe);
			const venue = cleanString(input.venue || input.exchange, 64) || 'unknown';
			const strategy = cleanString(input.strategy, 64) || cleanString(input.source, 64) || 'unknown';
			const seriesKey = `${strategy.toLowerCase()}:${venue.toLowerCase()}:${symbol}:${timeframe || 'unknown'}`;

			const signalData = {
				signalId,
				source: cleanString(input.source, 64) || 'unknown',
				strategy,
				venue,
				symbol,
				timeframe,
				direction: normalizeDirection(input.direction, side),
				side,
				seriesKey,
				status: 'active',
				observedAt: new Date(observedMs).toISOString(),
				observedAtMs: observedMs,
				expiresAt: new Date(expiresAtMs).toISOString(),
				expiresAtMs,
				retentionExpiresAtMs: nowMs + (retentionDays * DAY_MS),
				retentionExpiresAt: retentionTimestamp(nowMs + (retentionDays * DAY_MS)),
			};
			const referencePrice = positiveFinite(input.referencePrice);
			if (referencePrice !== undefined) signalData.referencePrice = referencePrice;
			for (const field of ['invalidationLevel', 'targetLevel']) {
				const level = positiveFinite(input[field]);
				if (level !== undefined) signalData[field] = level;
			}
			const provenance = cleanString(input.levelProvenance);
			if (provenance) signalData.levelProvenance = provenance;
			const priceSource = cleanString(input.priceSource);
			if (priceSource) signalData.priceSource = priceSource;
			if (strategy.toLowerCase() === 'ut-bot' || signalData.source === 'ut-bot') {
				signalData.informational = true;
			}
			for (const key of Object.keys(signalData)) {
				if (signalData[key] === undefined) delete signalData[key];
			}

			// Opposite-direction actives on the same series are superseded.
			let superseded = [];
			try {
				const opposite = side === 'buy' ? 'sell' : 'buy';
				const snap = await signals
					.where('seriesKey', '==', seriesKey)
					.where('status', '==', 'active')
					.orderBy('publishedAtMs', 'desc')
					.orderBy(documentIdOrderField(), 'desc')
					.limit(20)
					.get();
				superseded = (snap && Array.isArray(snap.docs) ? snap.docs : [])
					.map((doc) => ({ id: doc.id, data: doc.data() || {} }))
					.filter((entry) => entry.data.side === opposite
						&& Number.isFinite(entry.data.expiresAtMs)
						&& entry.data.expiresAtMs > nowMs);
			} catch {
				superseded = [];
			}

			let seq = 0;
			const nextPublishedAtMs = () => {
				const value = nowMs + seq;
				seq += 1;
				return value;
			};

			const newEventAtMs = nowMs + superseded.length;
			const batch = typeof firestore.batch === 'function' ? firestore.batch() : null;
			const writeDoc = async (collectionName, id, data) => {
				if (batch) batch.set(firestore.collection(collectionName).doc(id), data, { merge: false });
				else await firestore.collection(collectionName).doc(id).set(data, { merge: false });
			};

			for (const entry of superseded) {
				const atMs = nextPublishedAtMs();
				const supersededEvent = eventFieldsFromSignal(
					entry.data,
					'superseded',
					`superseded:${entry.id}:${signalId}`,
					atMs,
					{ supersededBySignalId: signalId },
				);

				await writeDoc(EVENTS_COLLECTION, supersededEvent.eventId, supersededEvent);

				await writeDoc(SIGNALS_COLLECTION, entry.id, {
					...entry.data,
					status: 'superseded',
					supersededBySignalId: signalId,
					supersededAtMs: atMs,
				});
			}

			const newEvent = eventFieldsFromSignal(
				signalData,
				'new',
				`new:${signalId}`,
				newEventAtMs,
				{},
			);
			await writeDoc(EVENTS_COLLECTION, newEvent.eventId, newEvent);
			await writeDoc(SIGNALS_COLLECTION, signalId, {
				...signalData,
				publishedAtMs: newEventAtMs,
			});
			if (batch) await batch.commit();

			this.counters.publishedCount += 1;
			this.lastPublishedAtMs = newEventAtMs;
			this.lastErrorCategory = null;
			this._recordWriteSuccess();
			return { published: true, eventId: newEvent.eventId };
		} catch (error) {
			this._fail('firestore_unavailable');
			console.warn(`[WatchlistFeedService] Publication failed (fail-open): ${error && error.message}`);
			return { published: false, reason: 'persistence_unavailable' };
		}
	}

	async sweepExpirations({ limit = SWEEP_LIMIT } = {}) {
		try {
			if (!this.isEnabled()) return { expiredCount: 0, skipped: 'disabled' };
			const firestore = this.deps.getFirestore();
			if (!firestore) {
				this.lastErrorCategory = 'uninitialized';
				return { expiredCount: 0, skipped: 'persistence_unavailable' };
			}
			const nowMs = this.deps.now();
			const bounded = Number.isInteger(limit) ? Math.max(1, Math.min(limit, SWEEP_LIMIT)) : SWEEP_LIMIT;
			const snap = await firestore.collection(SIGNALS_COLLECTION)
				.where('status', '==', 'active')
				.where('expiresAtMs', '<=', nowMs)
				.orderBy('expiresAtMs', 'asc')
				.orderBy(documentIdOrderField(), 'asc')
				.limit(bounded)
				.get();
			const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
			if (docs.length === 0) return { expiredCount: 0 };

			const batch = typeof firestore.batch === 'function' ? firestore.batch() : null;
			let seq = 0;
			for (const doc of docs) {
				const data = doc.data() || {};
				const atMs = nowMs + seq;
				seq += 1;
				const event = eventFieldsFromSignal(data, 'expired', `expired:${doc.id}`, atMs, {});
				if (batch) {
					batch.set(firestore.collection(EVENTS_COLLECTION).doc(event.eventId), event, { merge: false });
					batch.set(firestore.collection(SIGNALS_COLLECTION).doc(doc.id), {
						...data, status: 'expired', expiredAtMs: atMs,
					}, { merge: false });
				} else {

					await firestore.collection(EVENTS_COLLECTION).doc(event.eventId).set(event, { merge: false });

					await firestore.collection(SIGNALS_COLLECTION).doc(doc.id).set({
						...data, status: 'expired', expiredAtMs: atMs,
					}, { merge: false });
				}
			}
			if (batch) await batch.commit();
			this._recordWriteSuccess();
			return { expiredCount: docs.length };
		} catch (error) {
			this.lastErrorCategory = 'firestore_unavailable';
			console.warn(`[WatchlistFeedService] Expiry sweep failed (fail-open): ${error && error.message}`);
			return { expiredCount: 0, skipped: 'persistence_unavailable' };
		}
	}

	async _listActiveSignals(firestore, symbols, limit) {
		const matches = [];
		let pageCursor = null;
		for (let page = 0; page < MAX_SCAN_PAGES && matches.length <= limit; page += 1) {
			let query = firestore.collection(SIGNALS_COLLECTION)
				.where('status', '==', 'active')
				.orderBy('publishedAtMs', 'asc')
				.orderBy(documentIdOrderField(), 'asc')
				.limit(SCAN_PAGE_SIZE);
			if (pageCursor) query = query.startAfter(pageCursor.publishedAtMs, pageCursor.id);

			const snap = await query.get();
			const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
			if (docs.length === 0) break;
			const nowMs = this.deps.now();
			for (const doc of docs) {
				const data = doc.data() || {};
				pageCursor = { publishedAtMs: data.publishedAtMs, id: doc.id };
				if (!Number.isFinite(data.expiresAtMs) || data.expiresAtMs <= nowMs) continue;
				if (symbols && !symbols.includes(data.symbol)) continue;
				matches.push({ id: doc.id, data });
				if (matches.length > limit) break;
			}
			if (docs.length < SCAN_PAGE_SIZE) break;
		}
		return matches;
	}

	async _headCursor(firestore, retentionCutoffMs) {
		try {
			const snap = await firestore.collection(EVENTS_COLLECTION)
				.where('publishedAtMs', '>', retentionCutoffMs)
				.orderBy('publishedAtMs', 'desc')
				.orderBy(documentIdOrderField(), 'desc')
				.limit(1)
				.get();
			const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
			if (docs.length === 0) return null;
			const data = docs[0].data() || {};
			if (!Number.isInteger(data.publishedAtMs)) return null;
			return encodeWatchlistFeedCursor({ publishedAtMs: data.publishedAtMs, id: docs[0].id });
		} catch {
			return null;
		}
	}

	/**
	 * List feed events. Without a cursor this is a fresh snapshot of active
	 * signals only; with a cursor it resumes in durable publication order.
	 */
	async listFeed({ cursor, limit = DEFAULT_LIMIT, symbols, signal } = {}) {
		const normalizedLimit = Number.isInteger(limit) ? limit : Number.parseInt(limit, 10);
		if (!Number.isInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > MAX_LIMIT) {
			throw codedError(`limit must be an integer between 1 and ${MAX_LIMIT}`, 'INVALID_REQUEST');
		}
		let symbolFilter = null;
		if (symbols !== undefined && symbols !== null) {
			const list = Array.isArray(symbols)
				? symbols.map((s) => String(s).trim().toUpperCase())
				: String(symbols).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
			if (list.length === 0 || list.length > MAX_SYMBOLS || list.some((s) => !SYMBOL_PATTERN.test(s))) {
				throw codedError(`symbols must contain at most ${MAX_SYMBOLS} valid symbols`, 'INVALID_REQUEST');
			}
			symbolFilter = [...new Set(list)];
		}

		const retentionDays = this.getRetentionDays();
		const nowMs = this.deps.now();
		const retentionCutoffMs = nowMs - (retentionDays * DAY_MS);
		let parsedCursor = null;
		if (cursor) {
			parsedCursor = parseWatchlistFeedCursor(cursor);
			if (!parsedCursor) {
				throw codedError('Cursor is invalid', 'INVALID_CURSOR');
			}
			if (parsedCursor.publishedAtMs <= retentionCutoffMs) {
				throw codedError(
					'Cursor has expired beyond the watchlist feed retention window',
					'CURSOR_EXPIRED',
					{ retentionDays },
				);
			}
		}

		const firestore = this.deps.getFirestore();
		if (!firestore) {
			this._recordReadFailure('uninitialized');
			throw codedError('Watchlist feed persistence is unavailable', 'PERSISTENCE_UNAVAILABLE');
		}

		await this.sweepExpirations();

		if (!parsedCursor) {
			let actives;
			try {
				actives = await this._listActiveSignals(firestore, symbolFilter, normalizedLimit);
				this._recordReadSuccess();
			} catch (cause) {
				this._recordReadFailure('firestore_unavailable');
				throw codedError('Watchlist feed persistence is unavailable', 'PERSISTENCE_UNAVAILABLE', { cause });
			}
			const hasMore = actives.length > normalizedLimit;
			const pageSignals = hasMore ? actives.slice(0, normalizedLimit) : actives;
			const events = pageSignals.map(({ id, data }) => formatEvent(`new:${id}`, {
				...data,
				eventId: `new:${id}`,
				kind: 'new',
			}));
			let nextCursor = null;
			if (hasMore) {
				const last = pageSignals[pageSignals.length - 1];
				nextCursor = encodeWatchlistFeedCursor({
					publishedAtMs: last.data.publishedAtMs,
					id: `new:${last.id}`,
				});
			} else {
				nextCursor = await this._headCursor(firestore, retentionCutoffMs);
			}
			return {
				events,
				count: events.length,
				hasMore,
				nextCursor,
				mode: 'snapshot',
				retentionDays,
			};
		}

		// Resume scan. The cursor advances over every record actually
		// inspected (#1598): filtered-out records are behind the cursor,
		// but the first matching lookahead record is never passed.
		const matches = [];
		const targetCount = normalizedLimit + 1;
		let pageCursor = { publishedAtMs: parsedCursor.publishedAtMs, id: parsedCursor.id };
		let lastScanned = null;
		let prevScanned = null;
		let cursorBeforeLookahead = null;
		let reachedEnd = false;

		for (let page = 0; page < MAX_SCAN_PAGES && matches.length < targetCount; page += 1) {
			if (signal && signal.aborted) {
				const abortErr = new Error('Watchlist feed query was aborted');
				abortErr.name = 'AbortError';
				abortErr.code = 'ABORTED';
				throw abortErr;
			}
			let query = firestore.collection(EVENTS_COLLECTION)
				.where('publishedAtMs', '>', retentionCutoffMs)
				.orderBy('publishedAtMs', 'asc')
				.orderBy(documentIdOrderField(), 'asc')
				.limit(SCAN_PAGE_SIZE);
			if (pageCursor) query = query.startAfter(pageCursor.publishedAtMs, pageCursor.id);

			let snap;
			try {

				snap = await query.get();
				this._recordReadSuccess();
			} catch (cause) {
				this._recordReadFailure('firestore_unavailable');
				throw codedError('Watchlist feed persistence is unavailable', 'PERSISTENCE_UNAVAILABLE', { cause });
			}
			const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
			if (docs.length === 0) {
				reachedEnd = true;
				break;
			}
			for (const doc of docs) {
				const data = doc.data() || {};
				prevScanned = lastScanned;
				lastScanned = { publishedAtMs: data.publishedAtMs, id: doc.id };
				if (symbolFilter && !symbolFilter.includes(data.symbol)) continue;
				matches.push(formatEvent(doc.id, data));
				if (matches.length >= targetCount) {
					cursorBeforeLookahead = prevScanned;
					break;
				}
			}
			if (matches.length >= targetCount) break;
			if (docs.length < SCAN_PAGE_SIZE) {
				reachedEnd = true;
				break;
			}
			pageCursor = lastScanned;
		}

		const hasMore = matches.length > normalizedLimit || (!reachedEnd && lastScanned !== null);
		const events = matches.length > normalizedLimit ? matches.slice(0, normalizedLimit) : matches;
		let nextCursor;
		if (cursorBeforeLookahead) {
			nextCursor = encodeWatchlistFeedCursor(cursorBeforeLookahead);
		} else if (lastScanned) {
			nextCursor = encodeWatchlistFeedCursor(lastScanned);
		} else {
			nextCursor = String(cursor).trim();
		}
		return {
			events,
			count: events.length,
			hasMore,
			nextCursor,
			mode: 'resume',
			retentionDays,
		};
	}
}

const watchlistFeedService = new WatchlistFeedService();

module.exports = {
	WatchlistFeedService,
	watchlistFeedService,
	encodeWatchlistFeedCursor,
	parseWatchlistFeedCursor,
	SIGNALS_COLLECTION,
	EVENTS_COLLECTION,
	TIMEFRAME_TTL_MS,
	MAX_SYMBOLS,
};
