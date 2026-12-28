'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');
const AlertStorageService = require('./AlertStorageService');
const { adminSseService } = require('../sse/AdminSseService');
const {
	classifyLifetimeDeliveryHealth,
	classifyRecentDeliveryHealth,
} = require('../notification/deliveryHealthClassifier');

const COMPONENT_STATES_COLLECTION = 'deliveryHealthComponentStates';
const TRANSITIONS_COLLECTION = 'deliveryHealthTransitions';
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_STALE_AFTER_MS = 15 * 60 * 1000;
const DEFAULT_SAMPLING_GAP_THRESHOLD_MS = 15 * 60 * 1000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const SCAN_PAGE_SIZE = 100;
const MAX_SCAN_PAGES = 10;

const VALID_OBSERVED_STATES = new Set(['healthy', 'degraded', 'failing', 'unknown']);

const ALLOWED_REASON_CATEGORIES = new Set([
	'RATE_LIMITED',
	'PROVIDER_ERROR',
	'PAYLOAD_ERROR',
	'AUTH_ERROR',
	'TIMEOUT',
	'NETWORK_ERROR',
	'SNOOZED',
	'CONFIG_ERROR',
	'UNDELIVERABLE',
	'RECOVERED',
	'UNKNOWN',
]);

/**
 * Classify channel delivery health from recent observations when available, falling back
 * to cumulative counters only for legacy callers without observation history.
 * @param {{success?: number, failure?: number, recentObservations?: Array<{success: boolean, at: number}>}} counters
 * @param {Object} [options]
 * @returns {'healthy'|'degraded'|'failing'|'unknown'}
 */
function classifyDeliveryHealthState(counters = {}, options = {}) {
	if (counters && Array.isArray(counters.recentObservations)) {
		return classifyRecentDeliveryHealth(counters.recentObservations, options).state;
	}
	return classifyLifetimeDeliveryHealth(counters);
}

/**
 * Sanitize reason category to a bounded, non-sensitive enum string.
 * Never preserves raw provider error bodies, URLs, or destination IDs.
 * @param {unknown} category
 * @returns {string}
 */
function sanitizeReasonCategory(category) {
	if (typeof category !== 'string') {
		return 'UNKNOWN';
	}
	const normalized = category.trim().toUpperCase();
	if (ALLOWED_REASON_CATEGORIES.has(normalized)) {
		return normalized;
	}
	return 'PROVIDER_ERROR';
}

/**
 * Sanitize component identifier to an allow-listed non-secret label.
 * @param {unknown} component
 * @returns {string|null}
 */
function sanitizeComponent(component) {
	if (typeof component !== 'string') {
		return null;
	}
	const trimmed = component.trim().toLowerCase();
	if (!trimmed || !/^[a-z0-9:_-]{2,64}$/.test(trimmed)) {
		return null;
	}
	return trimmed;
}

/**
 * Map component and reason category to the relevant RUNBOOK.md section.
 * @param {string} component
 * @param {string} [reasonCategory]
 * @param {string} [channelHint]
 * @returns {string}
 */
function resolveRunbookRef(component, reasonCategory, channelHint) {
	const normalizedChannel = typeof channelHint === 'string' ? channelHint.trim().toLowerCase() : '';
	if (component === 'delivery:telegram' || (component === 'admin-paging' && normalizedChannel === 'telegram')) {
		if (reasonCategory === 'PAYLOAD_ERROR') {
			return 'RUNBOOK.md#12-telegram-deep-link-chat-id-discovery';
		}
		return 'RUNBOOK.md#2-telegram-429-exhaustion';
	}
	if (component === 'delivery:whatsapp' || (component === 'admin-paging' && normalizedChannel === 'whatsapp')) {
		return 'RUNBOOK.md#3-whatsapp-greenapi-outage';
	}
	if (component === 'delivery:discord' || (component === 'admin-paging' && normalizedChannel === 'discord')) {
		return 'RUNBOOK.md#4-discord-429-exhausted';
	}
	if (component === 'admin-paging') {
		return 'RUNBOOK.md#before-paging--decision-tree';
	}
	return 'RUNBOOK.md#appendix--paging-surface--section-map';
}

function toComponentDocId(component) {
	return component.replace(/[^a-z0-9_-]/g, '_');
}

function toIsoString(value) {
	if (!value) {
		return null;
	}
	if (typeof value.toDate === 'function') {
		return value.toDate().toISOString();
	}
	if (typeof value.seconds === 'number') {
		const ns = typeof value.nanoseconds === 'number' ? value.nanoseconds : 0;
		return new Date((value.seconds * 1000) + Math.floor(ns / 1e6)).toISOString();
	}
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value.toISOString();
	}
	if (typeof value === 'string' || typeof value === 'number') {
		const parsed = new Date(value);
		return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
	}
	return null;
}

function toMillis(value) {
	if (!value) {
		return null;
	}
	if (typeof value.toMillis === 'function') {
		return value.toMillis();
	}
	if (typeof value.seconds === 'number') {
		const ns = typeof value.nanoseconds === 'number' ? value.nanoseconds : 0;
		return (value.seconds * 1000) + Math.floor(ns / 1e6);
	}
	const iso = toIsoString(value);
	if (!iso) {
		return null;
	}
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}

function makeTimestamp(date) {
	if (admin.firestore && typeof admin.firestore.Timestamp?.fromDate === 'function') {
		return admin.firestore.Timestamp.fromDate(date);
	}
	return {
		seconds: Math.floor(date.getTime() / 1000),
		nanoseconds: (date.getTime() % 1000) * 1e6,
		toDate: () => date,
		toMillis: () => date.getTime(),
	};
}

function encodeCursor(cursorPayload) {
	return Buffer.from(JSON.stringify(cursorPayload), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
	if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) {
		return null;
	}
	try {
		const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
		if (
			!parsed
			|| typeof parsed !== 'object'
			|| typeof parsed.recordedAt !== 'string'
			|| typeof parsed.id !== 'string'
			|| parsed.id.length === 0
		) {
			return null;
		}
		const ms = Date.parse(parsed.recordedAt);
		if (!Number.isFinite(ms)) {
			return null;
		}
		return {
			recordedAt: parsed.recordedAt,
			recordedAtMs: ms,
			recordedAtSeconds: Number.isInteger(parsed.recordedAtSeconds) ? parsed.recordedAtSeconds : null,
			recordedAtNanoseconds: Number.isInteger(parsed.recordedAtNanoseconds) ? parsed.recordedAtNanoseconds : null,
			id: parsed.id,
		};
	} catch {
		return null;
	}
}

function sanitizeTransitionOutput(docId, data) {
	return {
		id: docId,
		incidentId: data.incidentId,
		component: data.component,
		transition: data.transition,
		observedState: data.observedState,
		previousState: data.previousState || 'unknown',
		incidentOnsetAt: toIsoString(data.incidentOnsetAt),
		observedAt: toIsoString(data.observedAt),
		firstObservedAt: toIsoString(data.firstObservedAt),
		lastObservedAt: toIsoString(data.lastObservedAt),
		reasonCategory: sanitizeReasonCategory(data.reasonCategory),
		runbookRef: typeof data.runbookRef === 'string'
			? data.runbookRef
			: resolveRunbookRef(data.component, data.reasonCategory),
	};
}

class DeliveryHealthIncidentService {
	constructor(options = {}) {
		this.retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
			? options.retentionDays
			: DEFAULT_RETENTION_DAYS;
		this.staleAfterMs = Number.isFinite(options.staleAfterMs) && options.staleAfterMs > 0
			? options.staleAfterMs
			: DEFAULT_STALE_AFTER_MS;
		this.samplingGapThresholdMs = Number.isFinite(options.samplingGapThresholdMs) && options.samplingGapThresholdMs > 0
			? options.samplingGapThresholdMs
			: DEFAULT_SAMPLING_GAP_THRESHOLD_MS;
		this.componentQueues = new Map();
	}

	_enqueueComponent(component, task) {
		const prev = this.componentQueues.get(component) || Promise.resolve();
		const next = prev.then(task, task);
		this.componentQueues.set(component, next.catch(() => {}));
		return next;
	}

	/**
	 * Persist a delivery-health or admin-paging observation fail-open.
	 * Uses a Firestore transaction so concurrent replicas do not create duplicate incidents.
	 * @param {Object} input
	 * @returns {Promise<Object|null>}
	 */
	async recordObservation(input = {}) {
		try {
			const component = sanitizeComponent(input.component);
			const observedState = VALID_OBSERVED_STATES.has(input.state) ? input.state : 'unknown';
			if (!component) {
				return null;
			}

			const firestore = AlertStorageService.getFirestore();
			if (!firestore) {
				return null;
			}

			const observedDate = input.observedAt ? new Date(input.observedAt) : new Date();
			if (Number.isNaN(observedDate.getTime())) {
				return null;
			}
			const observedAtIso = observedDate.toISOString();
			const reasonCategory = sanitizeReasonCategory(input.reasonCategory);
			const runbookRef = resolveRunbookRef(component, reasonCategory, input.channelHint);

			return await this._enqueueComponent(component, async () => {
				const stateDocRef = firestore
					.collection(COMPONENT_STATES_COLLECTION)
					.doc(toComponentDocId(component));

				const result = await firestore.runTransaction(async (tx) => {
					const snap = await tx.get(stateDocRef);
					const prev = snap.exists ? (snap.data() || {}) : {};
					const prevState = VALID_OBSERVED_STATES.has(prev.state) ? prev.state : 'unknown';
					const activeIncidentId = typeof prev.activeIncidentId === 'string' && prev.activeIncidentId.length > 0
						? prev.activeIncidentId
						: null;

					// Ignore out-of-order observations older than the last authoritative observation
					// so delayed evidence never overwrites newer state, emits false transitions, or writes.
					// For equal timestamps, deduplicate matching retries while still permitting distinct
					// same-millisecond transitions (e.g., fast fallback recovery or frozen-clock tests).
					const prevLastObsMs = toMillis(prev.lastObservedAt);
					const observedMs = observedDate.getTime();
					if (prevLastObsMs !== null && observedMs < prevLastObsMs) {
						return { recorded: false, incidentId: activeIncidentId, ignored: 'stale' };
					}
					const nextEvidenceState = observedState === 'unknown' ? 'unknown' : 'fresh';
					const isSameTsDuplicate = (
						prevLastObsMs !== null
						&& observedMs === prevLastObsMs
						&& prevState === (observedState === 'unknown' ? (activeIncidentId ? prevState : 'unknown') : observedState)
						&& prev.lastEvidenceState === nextEvidenceState
						&& (prev.reasonCategory || 'UNKNOWN') === reasonCategory
					);
					if (isSameTsDuplicate) {
						return { recorded: false, incidentId: activeIncidentId, ignored: 'duplicate' };
					}
					const effectiveDate = observedDate;
					const effectiveObservedAtIso = observedAtIso;

					// Unknown evidence must never open an incident or close an active incident as recovered.
					if (observedState === 'unknown') {
						tx.set(stateDocRef, {
							component,
							state: activeIncidentId ? prevState : 'unknown',
							activeIncidentId,
							incidentOnsetAt: prev.incidentOnsetAt || null,
							firstObservedAt: prev.firstObservedAt || effectiveObservedAtIso,
							lastObservedAt: effectiveObservedAtIso,
							lastEvidenceState: 'unknown',
							reasonCategory: prev.reasonCategory || reasonCategory,
							runbookRef: prev.runbookRef || runbookRef,
							updatedAt: makeTimestamp(effectiveDate),
						}, { merge: true });
						return { recorded: false, incidentId: activeIncidentId };
					}

					const isUnhealthy = observedState === 'degraded' || observedState === 'failing';
					const recordedTs = makeTimestamp(effectiveDate);
					const expiresTs = makeTimestamp(new Date(effectiveDate.getTime() + (this.retentionDays * DAY_MS)));

					if (isUnhealthy) {
						if (!activeIncidentId) {
							const suffix = crypto.randomBytes(4).toString('hex');
							const newIncidentId = `inc_${toComponentDocId(component)}_${effectiveDate.getTime()}_${suffix}`;
							const transitionId = `trn_${toComponentDocId(component)}_${effectiveDate.getTime()}_${suffix}`;
							const transitionDoc = {
								incidentId: newIncidentId,
								component,
								transition: 'opened',
								observedState,
								previousState: prevState,
								incidentOnsetAt: effectiveObservedAtIso,
								observedAt: effectiveObservedAtIso,
								firstObservedAt: effectiveObservedAtIso,
								lastObservedAt: effectiveObservedAtIso,
								reasonCategory,
								runbookRef,
								recordedAt: recordedTs,
								expiresAt: expiresTs,
							};

							tx.set(stateDocRef, {
								component,
								state: observedState,
								activeIncidentId: newIncidentId,
								incidentOnsetAt: effectiveObservedAtIso,
								firstObservedAt: effectiveObservedAtIso,
								lastObservedAt: effectiveObservedAtIso,
								lastTransitionAt: effectiveObservedAtIso,
								lastEvidenceState: 'fresh',
								reasonCategory,
								runbookRef,
								updatedAt: recordedTs,
							}, { merge: true });

							const transitionRef = firestore.collection(TRANSITIONS_COLLECTION).doc(transitionId);
							tx.set(transitionRef, transitionDoc);
							return { recorded: true, transition: sanitizeTransitionOutput(transitionId, transitionDoc) };
						}

						// Same unhealthy state while incident is already active: update lastObservedAt only.
						if (prevState === observedState) {
							tx.set(stateDocRef, {
								component,
								state: observedState,
								activeIncidentId,
								lastObservedAt: effectiveObservedAtIso,
								lastEvidenceState: 'fresh',
								reasonCategory,
								runbookRef,
								updatedAt: recordedTs,
							}, { merge: true });
							return { recorded: false, incidentId: activeIncidentId };
						}

						// Escalation or shift between degraded <-> failing on the same incident.
						const suffix = crypto.randomBytes(4).toString('hex');
						const transitionId = `trn_${toComponentDocId(component)}_${effectiveDate.getTime()}_${suffix}`;
						const onsetIso = toIsoString(prev.incidentOnsetAt) || toIsoString(prev.firstObservedAt) || effectiveObservedAtIso;
						const transitionDoc = {
							incidentId: activeIncidentId,
							component,
							transition: observedState === 'failing' ? 'escalated' : 'updated',
							observedState,
							previousState: prevState,
							incidentOnsetAt: onsetIso,
							observedAt: effectiveObservedAtIso,
							firstObservedAt: onsetIso,
							lastObservedAt: effectiveObservedAtIso,
							reasonCategory,
							runbookRef,
							recordedAt: recordedTs,
							expiresAt: expiresTs,
						};

						tx.set(stateDocRef, {
							component,
							state: observedState,
							activeIncidentId,
							lastObservedAt: effectiveObservedAtIso,
							lastTransitionAt: effectiveObservedAtIso,
							lastEvidenceState: 'fresh',
							reasonCategory,
							runbookRef,
							updatedAt: recordedTs,
						}, { merge: true });

						const transitionRef = firestore.collection(TRANSITIONS_COLLECTION).doc(transitionId);
						tx.set(transitionRef, transitionDoc);
						return { recorded: true, transition: sanitizeTransitionOutput(transitionId, transitionDoc) };
					}

					// observedState === 'healthy'
					if (activeIncidentId) {
						const suffix = crypto.randomBytes(4).toString('hex');
						const transitionId = `trn_${toComponentDocId(component)}_${effectiveDate.getTime()}_${suffix}`;
						const onsetIso = toIsoString(prev.incidentOnsetAt) || toIsoString(prev.firstObservedAt) || effectiveObservedAtIso;
						const resolvedRunbookRef = prev.runbookRef || runbookRef;
						const transitionDoc = {
							incidentId: activeIncidentId,
							component,
							transition: 'recovered',
							observedState: 'healthy',
							previousState: prevState,
							incidentOnsetAt: onsetIso,
							observedAt: effectiveObservedAtIso,
							firstObservedAt: onsetIso,
							lastObservedAt: effectiveObservedAtIso,
							reasonCategory: reasonCategory === 'UNKNOWN' ? 'RECOVERED' : reasonCategory,
							runbookRef: resolvedRunbookRef,
							recordedAt: recordedTs,
							expiresAt: expiresTs,
						};

						tx.set(stateDocRef, {
							component,
							state: 'healthy',
							activeIncidentId: null,
							incidentOnsetAt: null,
							firstObservedAt: prev.firstObservedAt || onsetIso,
							lastObservedAt: effectiveObservedAtIso,
							lastTransitionAt: effectiveObservedAtIso,
							lastEvidenceState: 'fresh',
							reasonCategory: 'RECOVERED',
							runbookRef: resolvedRunbookRef,
							updatedAt: recordedTs,
						}, { merge: true });

						const transitionRef = firestore.collection(TRANSITIONS_COLLECTION).doc(transitionId);
						tx.set(transitionRef, transitionDoc);
						return { recorded: true, transition: sanitizeTransitionOutput(transitionId, transitionDoc) };
					}

					tx.set(stateDocRef, {
						component,
						state: 'healthy',
						activeIncidentId: null,
						incidentOnsetAt: null,
						firstObservedAt: prev.firstObservedAt || effectiveObservedAtIso,
						lastObservedAt: effectiveObservedAtIso,
						lastEvidenceState: 'fresh',
						reasonCategory: 'RECOVERED',
						runbookRef,
						updatedAt: recordedTs,
					}, { merge: true });
					return { recorded: false, incidentId: null };
				});

				if (result && result.recorded && result.transition) {
					try {
						adminSseService.broadcast('delivery_health_incident', result.transition);
					} catch {
						// Fail-open: SSE broadcast must never fail persistence
					}
				}

				return result;
			});
		} catch (error) {
			console.warn('[DeliveryHealthIncidentService] Failed to record observation:', error?.message || String(error));
			return null;
		}
	}

	/**
	 * Page forward over retained delivery health transitions and active incidents.
	 * @param {Object} [options]
	 * @returns {Promise<Object>}
	 */
	async listIncidents({
		cursor,
		limit = DEFAULT_LIMIT,
		component,
		incidentId,
		state,
		nowMs = Date.now(),
		signal,
	} = {}) {
		const normalizedLimit = Number.isInteger(limit) ? limit : Number.parseInt(limit, 10);
		if (!Number.isInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > MAX_LIMIT) {
			const error = new Error(`limit must be an integer between 1 and ${MAX_LIMIT}`);
			error.code = 'INVALID_REQUEST';
			throw error;
		}

		const parsedCursor = cursor ? decodeCursor(cursor) : null;
		if (cursor && !parsedCursor) {
			const error = new Error('Invalid pagination cursor');
			error.code = 'INVALID_CURSOR';
			throw error;
		}
		const retentionCutoffMs = nowMs - (this.retentionDays * DAY_MS);
		if (parsedCursor && parsedCursor.recordedAtMs < retentionCutoffMs) {
			const error = new Error('Cursor has expired beyond the delivery health retention window');
			error.code = 'CURSOR_EXPIRED';
			throw error;
		}

		const componentFilter = component ? sanitizeComponent(component) : null;
		if (component && !componentFilter) {
			const error = new Error('Invalid component filter');
			error.code = 'INVALID_REQUEST';
			throw error;
		}
		const stateFilter = state ? String(state).trim().toLowerCase() : null;
		if (stateFilter && !VALID_OBSERVED_STATES.has(stateFilter)) {
			const error = new Error('Invalid state filter');
			error.code = 'INVALID_REQUEST';
			throw error;
		}
		const incidentIdFilter = typeof incidentId === 'string' && incidentId.trim()
			? incidentId.trim()
			: null;

		const firestore = AlertStorageService.getFirestore();
		if (!firestore) {
			const error = new Error('Delivery health incident history is unavailable');
			error.code = 'PERSISTENCE_UNAVAILABLE';
			throw error;
		}

		const retentionCutoffTs = makeTimestamp(new Date(retentionCutoffMs));
		const matches = [];
		const targetCount = normalizedLimit + 1;
		let pageCursor = parsedCursor;
		let lastRawDoc = null;
		let scanBudgetExhausted = false;

		for (let page = 0; page < MAX_SCAN_PAGES && matches.length < targetCount; page++) {
			if (signal && signal.aborted) {
				const abortErr = new Error('Delivery health incident query was aborted');
				abortErr.name = 'AbortError';
				abortErr.code = 'ABORTED';
				throw abortErr;
			}

			let query = firestore
				.collection(TRANSITIONS_COLLECTION)
				.where('recordedAt', '>', retentionCutoffTs)
				.orderBy('recordedAt', 'asc')
				.orderBy(admin.firestore.FieldPath.documentId(), 'asc')
				.limit(SCAN_PAGE_SIZE);

			if (pageCursor) {
				const cursorTs = (
					Number.isInteger(pageCursor.recordedAtSeconds)
					&& Number.isInteger(pageCursor.recordedAtNanoseconds)
					&& admin.firestore
					&& typeof admin.firestore.Timestamp === 'function'
				)
					? new admin.firestore.Timestamp(pageCursor.recordedAtSeconds, pageCursor.recordedAtNanoseconds)
					: makeTimestamp(new Date(pageCursor.recordedAtMs));
				query = query.startAfter(cursorTs, pageCursor.id);
			}

			const snapshot = await query.get();
			if (!snapshot || snapshot.empty) {
				break;
			}

			for (const doc of snapshot.docs) {
				lastRawDoc = doc;
				const data = doc.data() || {};
				const item = sanitizeTransitionOutput(doc.id, data);
				if (componentFilter && item.component !== componentFilter) {
					continue;
				}
				if (incidentIdFilter && item.incidentId !== incidentIdFilter) {
					continue;
				}
				if (stateFilter && item.observedState !== stateFilter) {
					continue;
				}
				matches.push({ item, rawDoc: doc, rawData: data });
				if (matches.length >= targetCount) {
					break;
				}
			}

			if (snapshot.docs.length < SCAN_PAGE_SIZE) {
				break;
			}
			const tailData = lastRawDoc.data() || {};
			const tailRecordedMs = toMillis(tailData.recordedAt) || nowMs;
			pageCursor = {
				recordedAt: toIsoString(tailData.recordedAt) || new Date(tailRecordedMs).toISOString(),
				recordedAtMs: tailRecordedMs,
				recordedAtSeconds: Number.isInteger(tailData.recordedAt?.seconds) ? tailData.recordedAt.seconds : null,
				recordedAtNanoseconds: Number.isInteger(tailData.recordedAt?.nanoseconds) ? tailData.recordedAt.nanoseconds : null,
				id: lastRawDoc.id,
			};
			if (page === MAX_SCAN_PAGES - 1 && matches.length < targetCount) {
				scanBudgetExhausted = true;
			}
		}

		const hasMore = matches.length > normalizedLimit || scanBudgetExhausted;
		const pageItems = matches.length > normalizedLimit ? matches.slice(0, normalizedLimit) : matches;
		const transitions = pageItems.map((entry) => entry.item);

		let nextCursor = null;
		if (hasMore) {
			if (matches.length > normalizedLimit && pageItems.length > 0) {
				const tail = pageItems[pageItems.length - 1];
				const rec = tail.rawData.recordedAt;
				const recIso = toIsoString(rec) || tail.item.observedAt;
				nextCursor = encodeCursor({
					recordedAt: recIso,
					...(Number.isInteger(rec?.seconds) && Number.isInteger(rec?.nanoseconds)
						? { recordedAtSeconds: rec.seconds, recordedAtNanoseconds: rec.nanoseconds }
						: {}),
					id: tail.rawDoc.id,
				});
			} else if (scanBudgetExhausted && pageCursor) {
				nextCursor = encodeCursor({
					recordedAt: pageCursor.recordedAt,
					...(Number.isInteger(pageCursor.recordedAtSeconds) && Number.isInteger(pageCursor.recordedAtNanoseconds)
						? { recordedAtSeconds: pageCursor.recordedAtSeconds, recordedAtNanoseconds: pageCursor.recordedAtNanoseconds }
						: {}),
					id: pageCursor.id,
				});
			}
		}

		const statesSnap = await firestore.collection(COMPONENT_STATES_COLLECTION).get();
		const activeIncidents = [];
		const gaps = [];

		if (statesSnap && !statesSnap.empty) {
			for (const doc of statesSnap.docs) {
				const data = doc.data() || {};
				if (componentFilter && data.component !== componentFilter) {
					continue;
				}
				const lastObsMs = toMillis(data.lastObservedAt);
				const gapMs = lastObsMs !== null ? Math.max(0, nowMs - lastObsMs) : null;
				const stale = gapMs !== null ? gapMs > this.staleAfterMs : true;
				const isSamplingGap = gapMs !== null && gapMs > this.samplingGapThresholdMs;

				if (isSamplingGap && (!incidentIdFilter || data.activeIncidentId === incidentIdFilter)) {
					gaps.push({
						component: data.component,
						fromObservedAt: toIsoString(data.lastObservedAt),
						toObservedAt: new Date(nowMs).toISOString(),
						gapMs,
						reason: data.activeIncidentId ? 'stale_active_incident' : 'sampling_gap',
					});
				}

				if (!data.activeIncidentId) {
					continue;
				}
				if (incidentIdFilter && data.activeIncidentId !== incidentIdFilter) {
					continue;
				}
				const evidenceStatus = stale
					? 'stale'
					: (data.lastEvidenceState === 'unknown' ? 'unknown' : 'fresh');

				activeIncidents.push({
					incidentId: data.activeIncidentId,
					component: data.component,
					state: data.state,
					incidentOnsetAt: toIsoString(data.incidentOnsetAt),
					firstObservedAt: toIsoString(data.firstObservedAt),
					lastObservedAt: toIsoString(data.lastObservedAt),
					reasonCategory: sanitizeReasonCategory(data.reasonCategory),
					runbookRef: data.runbookRef || resolveRunbookRef(data.component, data.reasonCategory),
					stale,
					evidenceStatus,
				});
			}
		}

		return {
			historyAvailable: true,
			retentionDays: this.retentionDays,
			staleAfterMs: this.staleAfterMs,
			samplingGapThresholdMs: this.samplingGapThresholdMs,
			count: transitions.length,
			hasMore,
			nextCursor,
			transitions,
			activeIncidents,
			samplingGaps: {
				detected: gaps.length > 0,
				count: gaps.length,
				thresholdMs: this.samplingGapThresholdMs,
				gaps,
			},
			filters: {
				...(componentFilter ? { component: componentFilter } : {}),
				...(incidentIdFilter ? { incidentId: incidentIdFilter } : {}),
				...(stateFilter ? { state: stateFilter } : {}),
			},
		};
	}
}

const deliveryHealthIncidentService = new DeliveryHealthIncidentService();

module.exports = {
	DeliveryHealthIncidentService,
	deliveryHealthIncidentService,
	classifyDeliveryHealthState,
	sanitizeReasonCategory,
	resolveRunbookRef,
	COMPONENT_STATES_COLLECTION,
	TRANSITIONS_COLLECTION,
};
