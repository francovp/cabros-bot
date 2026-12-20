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
 *   - Publication order is a durable monotonic `seq` allocated from the
 *     `watchlistFeedCounters/publication` document inside the same Firestore
 *     transaction that writes the signal, its supersessions, and the events
 *     (Codex P1s on PR #1610): a delayed commit can never land behind an
 *     already-issued cursor, and the supersession read + lifecycle writes
 *     for a series are serialized atomically. Wall-clock `publishedAtMs`
 *     is display/retention metadata only, never the ordering key.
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
const COUNTERS_COLLECTION = 'watchlistFeedCounters';
const COUNTER_DOC_ID = 'publication';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_SYMBOLS = 50;
const SCAN_PAGE_SIZE = 100;
const MAX_SCAN_PAGES = 10;
const SWEEP_LIMIT = 50;
const MAX_ACTIVE_SERIES_SIGNALS = 200;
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

function encodeWatchlistFeedCursor({ seq, publishedAtMs, id, mode } = {}) {
	if (
		!Number.isInteger(seq) || seq < 0
		|| !Number.isInteger(publishedAtMs) || publishedAtMs < 0
		|| !isValidFirestoreDocumentId(id)
		|| (mode !== undefined && mode !== 'snapshot')
	) {
		return null;
	}
	const payload = { v: 1, seq, publishedAtMs, id };
	if (mode) payload.mode = mode;
	return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function parseWatchlistFeedCursor(rawCursor) {
	if (typeof rawCursor !== 'string' || !rawCursor.trim()) return null;
	try {
		const payload = JSON.parse(Buffer.from(rawCursor.trim(), 'base64url').toString('utf8'));
		if (
			payload
			&& payload.v === 1
			&& Number.isInteger(payload.seq)
			&& payload.seq >= 0
			&& Number.isInteger(payload.publishedAtMs)
			&& payload.publishedAtMs >= 0
			&& isValidFirestoreDocumentId(payload.id)
		) {
			if (payload.mode !== undefined && payload.mode !== 'snapshot') return null;
			const parsed = { v: 1, seq: payload.seq, publishedAtMs: payload.publishedAtMs, id: payload.id };
			if (payload.mode) parsed.mode = payload.mode;
			return parsed;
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
			return trimmed === '1M' ? '1M' : `${match[1]}m`;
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
	if (Number.isInteger(data.seq) && data.seq >= 0) event.publicationSeq = data.seq;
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

function eventFieldsFromSignal(signalData, kind, eventId, publishedAtMs, seq, extra = {}, retentionDays = 30) {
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
		seq,
		publishedAt: new Date(publishedAtMs).toISOString(),
		expiresAt: signalData.expiresAt,
		expiresAtMs: signalData.expiresAtMs,
		// Retention runs from this lifecycle event's own publication time,
		// not the original signal's deadline (Codex P2 on PR #1610): an
		// `expired` event for a long-lived signal must not be born expired.
		retentionExpiresAtMs: publishedAtMs + (retentionDays * DAY_MS),
		retentionExpiresAt: retentionTimestamp(publishedAtMs + (retentionDays * DAY_MS)),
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

	/** Read execution evidence from the durable active occurrence, fail closed. */
	async getExecutionOccurrence(signalId) {
		if (typeof signalId !== 'string' || !isValidFirestoreDocumentId(signalId)) return null;
		let timer;
		try {
			const firestore = this.deps.getFirestore();
			if (!firestore) return null;
			const snapshot = await Promise.race([
				firestore.collection(SIGNALS_COLLECTION).doc(signalId).get(),
				new Promise((resolve) => { timer = setTimeout(() => resolve(null), 2000); }),
			]);
			const data = snapshot && snapshot.exists ? snapshot.data() : null;
			if (!data || data.signalId !== signalId || data.status !== 'active'
				|| !Number.isFinite(data.expiresAtMs) || data.expiresAtMs <= this.deps.now()
				|| !Number.isFinite(data.observedAtMs) || data.observedAtMs !== Date.parse(data.observedAt)
				|| data.observedAtMs > this.deps.now()
				|| data.informational === true || !data.executionEvidence) return null;
			return data;
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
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
			const rawSignalId = cleanString(input.signalId, 500);
			const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : '';
			const side = normalizeSide(input.direction || input.side);
			// Caller-supplied ids (e.g. a webhook x-request-id such as
			// `provider/run-123`) may not be valid Firestore document ids
			// (Codex P2 on PR #1610). Already-valid ids pass through
			// unchanged; anything else is encoded wholesale so the stored
			// signalId and every derived event id are valid and unique.
			const signalId = rawSignalId && isValidFirestoreDocumentId(rawSignalId)
				? rawSignalId
				: (rawSignalId ? `encoded-${Buffer.from(rawSignalId, 'utf8').toString('base64url')}` : rawSignalId);
			if (!signalId || !SYMBOL_PATTERN.test(symbol) || !side || !isValidFirestoreDocumentId(signalId)) {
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
				// Signal documents retain through lifecycle expiry plus the
				// retention window (Codex P2 on PR #1610): retention shorter
				// than the signal lifetime must not hide an active signal or
				// let TTL delete it before the sweep emits `expired`.
				retentionExpiresAtMs: Math.max(nowMs, expiresAtMs) + (retentionDays * DAY_MS),
				retentionExpiresAt: retentionTimestamp(Math.max(nowMs, expiresAtMs) + (retentionDays * DAY_MS)),
			};
			// Internal webhook ingestion owns this private field. It is intentionally
			// omitted by formatEvent and can never be added to an existing occurrence.
			const evidence = input.executionEvidence;
			if (evidence && evidence.provenance === 'original-webhook' && evidence.executionOptIn === true
				&& typeof evidence.fingerprint === 'string' && evidence.fingerprint.length <= 1024
				&& typeof evidence.strategy === 'string' && evidence.strategy.length <= 64
				&& typeof evidence.sentiment === 'number' && Number.isFinite(evidence.sentiment)
				&& !isExcludedSource(input.source) && String(input.source || '').trim().toLowerCase() !== 'ut-bot') {
				signalData.executionEvidence = {
					provenance: 'original-webhook', executionOptIn: true, fingerprint: evidence.fingerprint,
					strategy: evidence.strategy, sentiment: evidence.sentiment,
				};
			}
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

			const opposite = side === 'buy' ? 'sell' : 'buy';
			const countersRef = firestore.collection(COUNTERS_COLLECTION).doc(COUNTER_DOC_ID);

			if (typeof firestore.runTransaction === 'function') {
				// Atomic path (Codex P1 #1/#4): the counter read, duplicate check,
				// supersession query, and every lifecycle write happen in one
				// transaction, so publication order is durable commit order and a
				// series can never gain two contradictory actives. The callback
				// only allocates seqs from reads inside the transaction, which
				// makes Firestore contention retries safe.
				const outcome = await firestore.runTransaction(async (tx) => {
					const counterSnap = await tx.get(countersRef);
					const existingSnap = await tx.get(signals.doc(signalId));
					if (existingSnap && existingSnap.exists) return { duplicate: true };
					const seqBase = counterSnap && counterSnap.exists
						? (Number(counterSnap.data().seq) || 0)
						: 0;
					const snap = await tx.get(signals
						.where('seriesKey', '==', seriesKey)
						.where('status', '==', 'active')
						.orderBy('seq', 'desc')
						.orderBy(documentIdOrderField(), 'desc')
						.limit(MAX_ACTIVE_SERIES_SIGNALS + 1));
					if (snap.docs.length > MAX_ACTIVE_SERIES_SIGNALS) {
						throw new Error('Watchlist series exceeds transaction capacity');
					}
					const supersededEntries = (snap && Array.isArray(snap.docs) ? snap.docs : [])
						.map((doc) => ({ id: doc.id, data: doc.data() || {} }))
						.filter((entry) => entry.data.side === opposite
							&& Number.isFinite(entry.data.expiresAtMs)
							&& entry.data.expiresAtMs > nowMs);
					let seq = seqBase;
					tx.set(countersRef, { seq: seqBase + 1 + supersededEntries.length, updatedAtMs: nowMs });
					for (const entry of supersededEntries) {
						seq += 1;
						const supersededEvent = eventFieldsFromSignal(
							entry.data,
							'superseded',
							`superseded:${entry.id}:${signalId}`,
							nowMs,
							seq,
							{ supersededBySignalId: signalId },
							retentionDays,
						);
						tx.set(events.doc(supersededEvent.eventId), supersededEvent, { merge: false });
						tx.set(signals.doc(entry.id), {
							...entry.data,
							status: 'superseded',
							supersededBySignalId: signalId,
							supersededAtMs: nowMs,
							statusSeq: seq,
						}, { merge: false });
					}
					seq += 1;
					const newEvent = eventFieldsFromSignal(
						signalData,
						'new',
						`new:${signalId}`,
						nowMs,
						seq,
						{},
						retentionDays,
					);
					tx.set(events.doc(newEvent.eventId), newEvent, { merge: false });
					tx.set(signals.doc(signalId), {
						...signalData,
						publishedAtMs: nowMs,
						seq,
					}, { merge: false });
					return { published: true, eventId: newEvent.eventId };
				});
				if (outcome && outcome.duplicate) {
					this.counters.duplicateCount += 1;
					return { published: false, reason: 'duplicate', duplicate: true };
				}
				this.counters.publishedCount += 1;
				this.lastPublishedAtMs = nowMs;
				this.lastErrorCategory = null;
				this._recordWriteSuccess();
				return { published: true, eventId: outcome.eventId };
			}

			// Fallback for Firestore doubles without transactions: ms-based
			// pseudo-seq preserves local ordering within one process but cannot
			// serialize concurrent publishers. Production Firestore always has
			// runTransaction and takes the atomic path above.
			let superseded = [];
			try {
				const snap = await signals
					.where('seriesKey', '==', seriesKey)
					.where('status', '==', 'active')
					.orderBy('seq', 'desc')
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
					atMs,
					{ supersededBySignalId: signalId },
					retentionDays,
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
				newEventAtMs,
				{},
				retentionDays,
			);
			await writeDoc(EVENTS_COLLECTION, newEvent.eventId, newEvent);
			await writeDoc(SIGNALS_COLLECTION, signalId, {
				...signalData,
				publishedAtMs: newEventAtMs,
				seq: newEventAtMs,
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
			const retentionDays = this.getRetentionDays();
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

			if (typeof firestore.runTransaction === 'function') {
				const signalsCol = firestore.collection(SIGNALS_COLLECTION);
				const eventsCol = firestore.collection(EVENTS_COLLECTION);
				const expiredCount = await firestore.runTransaction(async (tx) => {
					const counterRef = firestore.collection(COUNTERS_COLLECTION).doc(COUNTER_DOC_ID);
					const counterSnap = await tx.get(counterRef);
					let seq = counterSnap && counterSnap.exists ? (Number(counterSnap.data().seq) || 0) : 0;
					const expiring = [];
					const snapshots = await Promise.all(docs.map((doc) => tx.get(signalsCol.doc(doc.id))));
					for (let i = 0; i < docs.length; i += 1) {
						const doc = docs[i];

						const snapDoc = snapshots[i];
						if (!snapDoc || !snapDoc.exists) continue;
						const data = snapDoc.data() || {};
						if (data.status !== 'active') continue;
						seq += 1;
						const event = eventFieldsFromSignal(data, 'expired', `expired:${doc.id}`, nowMs, seq, {}, retentionDays);
						tx.set(eventsCol.doc(event.eventId), event, { merge: false });
						tx.set(signalsCol.doc(doc.id), {
							...data, status: 'expired', expiredAtMs: nowMs, statusSeq: seq,
						}, { merge: false });
						expiring.push(doc.id);
					}
					if (expiring.length > 0) tx.set(counterRef, { seq, updatedAtMs: nowMs });
					return expiring.length;
				});
				this._recordWriteSuccess();
				return { expiredCount };
			}

			const batch = typeof firestore.batch === 'function' ? firestore.batch() : null;
			let seq = 0;
			for (const doc of docs) {
				const data = doc.data() || {};
				const atMs = nowMs + seq;
				seq += 1;
				const event = eventFieldsFromSignal(data, 'expired', `expired:${doc.id}`, atMs, atMs, {}, retentionDays);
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

	async _listActiveSignals(firestore, symbols, limit, maxSeq = 0, afterSeq = 0, afterId = '') {
		const matches = [];
		// Exclusive seek position: snapshot continuation cursors carry the
		// last returned signal's document id (`new:<signalId>`), so the
		// boundary document itself is not re-delivered.
		let pageCursor = afterSeq > 0 ? { seq: afterSeq, id: afterId } : null;
		let lastScanned = null;
		let complete = false;
		for (let page = 0; page < MAX_SCAN_PAGES && matches.length <= limit; page += 1) {
			let query = firestore.collection(SIGNALS_COLLECTION)
				.where('status', '==', 'active')
				.orderBy('seq', 'asc')
				.orderBy(documentIdOrderField(), 'asc')
				.limit(SCAN_PAGE_SIZE);
			if (pageCursor) query = query.startAfter(pageCursor.seq, pageCursor.id);


			const snap = await query.get();
			const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
			if (docs.length === 0) {
				complete = true;
				break;
			}
			const nowMs = this.deps.now();
			for (const doc of docs) {
				const data = doc.data() || {};
				pageCursor = { seq: data.seq, id: doc.id };
				// Continuation must never advance past the snapshot watermark
				// (Codex P1 on PR #1610): paging still traverses post-watermark
				// documents, but they stay ahead of the resume cursor.
				if (Number.isInteger(data.seq) && data.seq <= maxSeq) {
					lastScanned = { seq: data.seq, publishedAtMs: data.publishedAtMs, id: doc.id };
				}
				// Published after the snapshot watermark: excluded here and
				// delivered by resume from the watermark cursor (Codex P1 #2).
				if (!Number.isInteger(data.seq) || data.seq > maxSeq) continue;
				if (Number.isFinite(data.retentionExpiresAtMs) && data.retentionExpiresAtMs <= nowMs) continue;
				if (!Number.isFinite(data.expiresAtMs) || data.expiresAtMs <= nowMs) continue;
				if (symbols && !symbols.includes(data.symbol)) continue;
				matches.push({ id: doc.id, data });
				if (matches.length > limit) break;
			}
			if (matches.length > limit) break;
			if (docs.length < SCAN_PAGE_SIZE) {
				complete = true;
				break;
			}
		}
		return { matches, complete, lastScanned };
	}

	async _headCursor(firestore) {
		try {
			const nowMs = this.deps.now();
			const snap = await firestore.collection(EVENTS_COLLECTION)
				.where('seq', '>', 0)
				.orderBy('seq', 'desc')
				.orderBy(documentIdOrderField(), 'desc')
				.limit(5)
				.get();
			const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
			for (const doc of docs) {
				const data = doc.data() || {};
				if (!Number.isInteger(data.seq) || !Number.isInteger(data.publishedAtMs)) continue;
				if (Number.isFinite(data.retentionExpiresAtMs) && data.retentionExpiresAtMs <= nowMs) continue;
				return { seq: data.seq, publishedAtMs: data.publishedAtMs, id: doc.id };
			}
			// Empty but readable feed: issue a valid zero-position checkpoint
			// (Codex P2) so the first subscription can resume later publications
			// instead of re-snapshotting forever. Its timestamp keeps the
			// cursor inside the retention window from issuance.
			return { seq: 0, publishedAtMs: nowMs, id: 'watchlist-feed:genesis' };
		} catch (cause) {
			this._recordReadFailure('firestore_unavailable');
			throw codedError('Watchlist feed persistence is unavailable', 'PERSISTENCE_UNAVAILABLE', { cause });
		}
	}

	/**
	 * One snapshot page over active signal documents. Watermark is captured
	 * BEFORE the scan (Codex P1 #2); continuation uses snapshot-mode cursors
	 * positioned in signal-document seq space so paging still works when the
	 * signals' events have aged out of event retention (Codex P2 on PR
	 * #1610). A completed snapshot transitions to a retention-valid event
	 * resume checkpoint at the watermark.
	 */
	async _runSnapshotPage(firestore, { symbolFilter, limit, retentionDays, afterSeq = 0, afterId = '' }) {
		const watermark = await this._snapshotWatermark(firestore);
		let scan;
		try {
			scan = await this._listActiveSignals(firestore, symbolFilter, limit, watermark ? watermark.seq : 0, afterSeq, afterId);
			this._recordReadSuccess();
		} catch (cause) {
			this._recordReadFailure('firestore_unavailable');
			throw codedError('Watchlist feed persistence is unavailable', 'PERSISTENCE_UNAVAILABLE', { cause });
		}
		const { matches: actives, complete, lastScanned } = scan;
		// A capped scan is never a complete snapshot (Codex P1 #3): report
		// continuation positioned at the last scanned record at/below the
		// watermark so unscanned actives are delivered on the next page.
		const hasMore = actives.length > limit || !complete;
		const pageSignals = actives.slice(0, limit);
		const events = pageSignals.map(({ id, data }) => formatEvent(`new:${id}`, {
			...data,
			eventId: `new:${id}`,
			kind: 'new',
		}));
		const issuedAtMs = this.deps.now();
		let nextCursor = null;
		if (actives.length > limit && pageSignals.length > 0) {
			const last = pageSignals[pageSignals.length - 1];
			nextCursor = encodeWatchlistFeedCursor({
				seq: last.data.seq,
				publishedAtMs: issuedAtMs,
				id: `new:${last.id}`,
				mode: 'snapshot',
			});
		} else if (!complete && lastScanned) {
			nextCursor = encodeWatchlistFeedCursor({
				seq: lastScanned.seq,
				publishedAtMs: issuedAtMs,
				id: `new:${lastScanned.id}`,
				mode: 'snapshot',
			});
		} else if (watermark) {
			// Completion checkpoint: resume position at the watermark with a
			// freshly issued timestamp, so retained signals whose events aged
			// out do not yield an instantly CURSOR_EXPIRED cursor.
			nextCursor = encodeWatchlistFeedCursor({
				seq: watermark.seq,
				publishedAtMs: issuedAtMs,
				id: watermark.id,
			});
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

	/**
	 * Snapshot watermark: the latest retained event position, falling back
	 * to the latest signal document when every event has aged out of event
	 * retention but signal documents are retained longer (through lifecycle
	 * expiry). Without the fallback a short event retention would collapse
	 * the watermark to genesis and hide still-active signals whose seq is
	 * above it (Codex P2 on PR #1610).
	 */
	async _snapshotWatermark(firestore) {
		const eventHead = await this._headCursor(firestore);
		if (eventHead && eventHead.seq > 0) return eventHead;
		try {
			const nowMs = this.deps.now();
			const snap = await firestore.collection(SIGNALS_COLLECTION)
				.where('seq', '>', 0)
				.orderBy('seq', 'desc')
				.orderBy(documentIdOrderField(), 'desc')
				.limit(5)
				.get();
			const docs = snap && Array.isArray(snap.docs) ? snap.docs : [];
			for (const doc of docs) {
				const data = doc.data() || {};
				if (!Number.isInteger(data.seq) || !Number.isInteger(data.publishedAtMs)) continue;
				if (Number.isFinite(data.retentionExpiresAtMs) && data.retentionExpiresAtMs <= nowMs) continue;
				return { seq: data.seq, publishedAtMs: data.publishedAtMs, id: `new:${doc.id}` };
			}
		} catch (cause) {
			this._recordReadFailure('firestore_unavailable');
			throw codedError('Watchlist feed persistence is unavailable', 'PERSISTENCE_UNAVAILABLE', { cause });
		}
		return eventHead;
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

		if (!parsedCursor || parsedCursor.mode === 'snapshot') {
			return this._runSnapshotPage(firestore, {
				symbolFilter,
				limit: normalizedLimit,
				retentionDays,
				afterSeq: parsedCursor ? parsedCursor.seq : 0,
				afterId: parsedCursor && parsedCursor.id.startsWith('new:')
					? parsedCursor.id.slice('new:'.length)
					: '',
			});
		}


		// Resume scan. The cursor advances over every record actually
		// inspected (#1598): filtered-out records are behind the cursor,
		// but the first matching lookahead record is never passed.
		const matches = [];
		const targetCount = normalizedLimit + 1;
		let pageCursor = { seq: parsedCursor.seq, id: parsedCursor.id };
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
				.where('seq', '>', 0)
				.orderBy('seq', 'asc')
				.orderBy(documentIdOrderField(), 'asc')
				.limit(SCAN_PAGE_SIZE);
			if (pageCursor) query = query.startAfter(pageCursor.seq, pageCursor.id);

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
				lastScanned = { seq: data.seq, publishedAtMs: data.publishedAtMs, id: doc.id };
				if (Number.isFinite(data.retentionExpiresAtMs) && data.retentionExpiresAtMs <= nowMs) continue;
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
		const refreshIfAged = (pos) => (pos && pos.publishedAtMs <= retentionCutoffMs
			? { ...pos, publishedAtMs: nowMs }
			: pos);
		if (cursorBeforeLookahead) {
			nextCursor = encodeWatchlistFeedCursor(refreshIfAged(cursorBeforeLookahead));
		} else if (lastScanned) {
			nextCursor = encodeWatchlistFeedCursor(refreshIfAged(lastScanned));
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
	COUNTERS_COLLECTION,
};
