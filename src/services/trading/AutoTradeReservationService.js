const crypto = require('crypto');
const { getFirestore } = require('../storage/AlertStorageService');
const ambiguousReservationNotifier = require('../notification/ambiguousReservationNotifier');
const { adminSseService } = require('../sse/AdminSseService');

const COLLECTION = 'autoTradeReservations';
const COOLDOWN_COLLECTION = 'autoTradeCooldowns';
const CAPACITY_COLLECTION = 'autoTradePortfolioCapacity';
const HTF_STATE_COLLECTION = 'autoTradeHtfState';
const HTF_STATE_READ_TIMEOUT_MS = 2000;
const MAX_PAGED_RESERVATIONS = 1000;

const pagedReservations = new Set();
const activeAmbiguousIds = new Set();
let cachedDurableCount = null;
let lastCountRefreshedAt = 0;

function digest(value) {
	return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function toIsoString(val) {
	if (!val) return null;
	if (typeof val.toDate === 'function') return val.toDate().toISOString();
	if (typeof val.toISOString === 'function') return val.toISOString();
	const d = new Date(val);
	return isNaN(d.getTime()) ? null : d.toISOString();
}

function serializeReservation(data) {
	if (!data || typeof data !== 'object') return data;
	const res = { ...data };
	if (res.createdAt !== undefined) res.createdAt = toIsoString(res.createdAt);
	if (res.updatedAt !== undefined) res.updatedAt = toIsoString(res.updatedAt);
	if (res.resolvedAt !== undefined) res.resolvedAt = toIsoString(res.resolvedAt);
	if (res.lastAttempt && typeof res.lastAttempt === 'object') {
		res.lastAttempt = {
			...res.lastAttempt,
			attemptedAt: toIsoString(res.lastAttempt.attemptedAt),
		};
	}
	return res;
}

function trackAmbiguous(id) {
	if (id) {
		activeAmbiguousIds.add(String(id));
		if (cachedDurableCount !== null) cachedDurableCount = activeAmbiguousIds.size;
	}
}

function untrackAmbiguous(id) {
	if (id) {
		activeAmbiguousIds.delete(String(id));
		if (cachedDurableCount !== null) cachedDurableCount = activeAmbiguousIds.size;
	}
}

async function refreshAmbiguousCount() {
	const firestore = getFirestore();
	if (!firestore) return cachedDurableCount ?? activeAmbiguousIds.size;
	try {
		const collection = firestore.collection(COLLECTION);
		const ambQuery = collection.where('ambiguous', '==', true);
		const unkQuery = collection.where('status', '==', 'unknown');
		if (typeof ambQuery?.get !== 'function' || typeof unkQuery?.get !== 'function') {
			return cachedDurableCount ?? activeAmbiguousIds.size;
		}
		const [ambResult, unkResult] = await Promise.allSettled([
			ambQuery.get(),
			unkQuery.get(),
		]);
		if (ambResult.status !== 'fulfilled' || unkResult.status !== 'fulfilled') {
			return cachedDurableCount ?? activeAmbiguousIds.size;
		}
		const ambSnap = ambResult.value;
		const unkSnap = unkResult.value;
		if (!ambSnap || !Array.isArray(ambSnap.docs) || !unkSnap || !Array.isArray(unkSnap.docs)) {
			return cachedDurableCount ?? activeAmbiguousIds.size;
		}
		const docsMap = new Map();
		for (const snap of [ambSnap, unkSnap]) {
			for (const doc of snap.docs) {
				const data = typeof doc.data === 'function' ? doc.data() : doc;
				if (data.ambiguous === true || (data.status === 'unknown' && data.ambiguous !== false)) {
					docsMap.set(doc.id, true);
				}
			}
		}
		activeAmbiguousIds.clear();
		for (const id of docsMap.keys()) {
			activeAmbiguousIds.add(id);
		}
		cachedDurableCount = activeAmbiguousIds.size;
		lastCountRefreshedAt = Date.now();
		return cachedDurableCount;
	} catch {
		return cachedDurableCount ?? activeAmbiguousIds.size;
	}
}

function getAmbiguousCount() {
	if (cachedDurableCount === null || Date.now() - lastCountRefreshedAt > 30000) {
		refreshAmbiguousCount().catch(() => {});
	}
	return cachedDurableCount !== null ? cachedDurableCount : activeAmbiguousIds.size;
}

/**
 * Read the durable Daily (1D) HTF signal side for an exchange|symbol pair.
 * Fail-open and bounded by HTF_STATE_READ_TIMEOUT_MS: returns
 * `{ found: false, unavailable: true }` when Firestore is unavailable, slow,
 * or errors, never throwing.
 */
async function getDurableHtfState(htfKey) {
	const key = typeof htfKey === 'string' ? htfKey.trim().toUpperCase() : '';
	const firestore = getFirestore();
	if (!key || !firestore || typeof firestore.collection !== 'function') {
		return { found: false, unavailable: true };
	}
	let timer = null;
	try {
		const readPromise = Promise.resolve().then(() => (
			firestore.collection(HTF_STATE_COLLECTION).doc(digest(key)).get()
		));
		// Prevent unhandledRejection if timeout settles first and the read later fails.
		readPromise.catch(() => {});
		const timeoutPromise = new Promise((_, reject) => {
			timer = setTimeout(() => {
				reject(Object.assign(new Error('Durable HTF state read timeout'), { code: 'DEADLINE_EXCEEDED' }));
			}, HTF_STATE_READ_TIMEOUT_MS);
			if (typeof timer.unref === 'function') timer.unref();
		});
		const snap = await Promise.race([readPromise, timeoutPromise]);
		if (!snap || !snap.exists) {
			return { found: false, unavailable: false };
		}
		const data = typeof snap.data === 'function' ? snap.data() : snap;
		const side = String(data?.side || '').trim().toUpperCase();
		if (side !== 'BUY' && side !== 'SELL') {
			return { found: false, unavailable: false };
		}
		return {
			found: true,
			unavailable: false,
			side,
			observedAtMs: Number.isFinite(data?.observedAtMs)
				? data.observedAtMs
				: (Number.isFinite(data?.updatedAtMs) ? data.updatedAtMs : null),
		};
	} catch (error) {
		console.warn('[AutoTradeReservationService] durable HTF state read failed (fail-open)', { code: error?.code });
		return { found: false, unavailable: true };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Atomically claim a permanent occurrence and a shared cooldown slot. */
async function reserveAutoTrade(signalId, intentFingerprint, options = {}) {
	const {
		cooldownKey,
		cooldownMs,
		flipCooldownKey,
		flipCooldownMs,
		htfCheckKey,
		htfRecord,
		context,
		intent,
		portfolioCapacity,
	} = options;
	const firestore = getFirestore();
	if (!firestore || typeof firestore.runTransaction !== 'function' || !cooldownKey
		|| !Number.isFinite(cooldownMs) || cooldownMs <= 0) return { state: 'unavailable' };
	const docId = digest(signalId);
	const docRef = firestore.collection(COLLECTION).doc(docId);
	const cooldownDocId = digest(cooldownKey);
	const cooldownRef = firestore.collection(COOLDOWN_COLLECTION).doc(cooldownDocId);
	const enforceFlipCooldown = Boolean(
		flipCooldownKey && Number.isFinite(flipCooldownMs) && flipCooldownMs > 0,
	);
	const flipCooldownRef = enforceFlipCooldown
		? firestore.collection(COOLDOWN_COLLECTION).doc(digest(flipCooldownKey))
		: null;
	const normalizedHtfCheckKey = typeof htfCheckKey === 'string' ? htfCheckKey.trim().toUpperCase() : '';
	const htfCheckRef = normalizedHtfCheckKey
		? firestore.collection(HTF_STATE_COLLECTION).doc(digest(normalizedHtfCheckKey))
		: null;
	const htfRecordObj = htfRecord && typeof htfRecord === 'object' ? htfRecord : null;
	const htfRecordKey = htfRecordObj && typeof htfRecordObj.htfKey === 'string'
		? htfRecordObj.htfKey.trim().toUpperCase()
		: '';
	const normalizedHtfRecordSide = htfRecordObj
		? String(htfRecordObj.side || '').trim().toUpperCase()
		: '';
	const htfRecordRef = htfRecordKey && (normalizedHtfRecordSide === 'BUY' || normalizedHtfRecordSide === 'SELL')
		? firestore.collection(HTF_STATE_COLLECTION).doc(digest(htfRecordKey))
		: null;
	const enforceCapacity = Boolean(
		portfolioCapacity
		&& portfolioCapacity.environment
		&& (portfolioCapacity.maxOpenPositions !== null || portfolioCapacity.maxTotalExposure !== null),
	);
	const capacityRef = enforceCapacity
		? firestore.collection(CAPACITY_COLLECTION).doc(String(portfolioCapacity.environment))
		: null;
	const fingerprint = digest(intentFingerprint);
	try {
		const outcome = await firestore.runTransaction(async (transaction) => {
			// Firestore requires all transaction reads before writes. A concurrent
			// reservation retries against the latest cooldown document.
			const reads = [transaction.get(docRef), transaction.get(cooldownRef)];
			const flipIdx = flipCooldownRef ? reads.push(transaction.get(flipCooldownRef)) - 1 : -1;
			const htfCheckIdx = htfCheckRef ? reads.push(transaction.get(htfCheckRef)) - 1 : -1;
			const htfRecordIdx = htfRecordRef ? reads.push(transaction.get(htfRecordRef)) - 1 : -1;
			const capacityIdx = capacityRef ? reads.push(transaction.get(capacityRef)) - 1 : -1;
			const snaps = await Promise.all(reads);
			const [occurrence, cooldown] = snaps;
			const flipCooldownSnap = flipIdx >= 0 ? snaps[flipIdx] : null;
			const htfCheckSnap = htfCheckIdx >= 0 ? snaps[htfCheckIdx] : null;
			const htfRecordSnap = htfRecordIdx >= 0 ? snaps[htfRecordIdx] : null;
			const capacitySnap = capacityIdx >= 0 ? snaps[capacityIdx] : null;
			if (occurrence.exists) {
				const existing = occurrence.data();
				return existing.fingerprint === fingerprint
					? { state: 'duplicate', status: existing.status }
					: { state: 'conflict' };
			}
			const nowMs = Date.now();
			if (cooldown.exists && nowMs - cooldown.data().firedAtMs < cooldownMs) {
				return { state: 'cooldown' };
			}
			if (flipCooldownSnap && flipCooldownSnap.exists) {
				const flipFiredAtMs = flipCooldownSnap.data()?.firedAtMs;
				if (Number.isFinite(flipFiredAtMs) && nowMs - flipFiredAtMs < flipCooldownMs) {
					return { state: 'flip_cooldown' };
				}
			}
			if (htfCheckSnap && htfCheckSnap.exists) {
				const existingHtfSide = String(htfCheckSnap.data()?.side || '').trim().toUpperCase();
				if (existingHtfSide === 'SELL') {
					return { state: 'htf_misaligned', htfSide: existingHtfSide };
				}
			}
			let nextPendingReservations = null;
			if (capacityRef) {
				const existingCapacity = capacitySnap && capacitySnap.exists ? (capacitySnap.data() || {}) : {};
				const pendingMap = existingCapacity.pendingReservations && typeof existingCapacity.pendingReservations === 'object'
					? { ...existingCapacity.pendingReservations }
					: {};
				const pendingEntries = Object.values(pendingMap).filter((entry) => entry && typeof entry === 'object');
				if (portfolioCapacity.maxOpenPositions !== null && portfolioCapacity.maxOpenPositions !== undefined) {
					const openSymbols = new Set(Array.isArray(portfolioCapacity.baseOpenSymbols) ? portfolioCapacity.baseOpenSymbols : []);
					for (const entry of pendingEntries) {
						if (entry.symbol) openSymbols.add(entry.symbol);
					}
					if (openSymbols.size >= portfolioCapacity.maxOpenPositions) {
						return { state: 'risk_limit', reason: 'MAX_OPEN_POSITIONS_REACHED' };
					}
				}
				if (portfolioCapacity.maxTotalExposure !== null && portfolioCapacity.maxTotalExposure !== undefined) {
					let pendingExposure = 0;
					for (const entry of pendingEntries) {
						const qty = Number(entry.quoteOrderQty);
						if (Number.isFinite(qty) && qty > 0) pendingExposure += qty;
					}
					const baseExposure = Number.isFinite(portfolioCapacity.baseExposureQuote) ? portfolioCapacity.baseExposureQuote : 0;
					const totalExposure = baseExposure + pendingExposure;
					const orderNotional = Number.isFinite(portfolioCapacity.orderNotional) ? portfolioCapacity.orderNotional : 0;
					if (totalExposure >= portfolioCapacity.maxTotalExposure
						|| (orderNotional > 0 && totalExposure + orderNotional > portfolioCapacity.maxTotalExposure)) {
						return { state: 'risk_limit', reason: 'MAX_EXPOSURE_REACHED' };
					}
				}
				pendingMap[docId] = {
					symbol: String(portfolioCapacity.symbol || ''),
					quoteOrderQty: Number.isFinite(portfolioCapacity.orderNotional) ? portfolioCapacity.orderNotional : 0,
					createdAtMs: nowMs,
				};
				nextPendingReservations = pendingMap;
			}
			const now = new Date(nowMs);
			const document = {
				fingerprint,
				signalId: String(signalId),
				status: 'pending',
				ambiguous: false,
				cooldownKey: cooldownKey || null,
				cooldownDocId,
				cooldownMs: cooldownMs || null,
				createdAt: now,
				updatedAt: now,
			};
			if (context && typeof context === 'object') {
				document.signalContext = context;
			} else {
				try {
					const parsed = JSON.parse(intentFingerprint);
					if (parsed && typeof parsed === 'object') {
						document.intent = parsed;
						document.signalContext = {
							signalId: String(signalId),
							...(parsed.symbol !== undefined ? { symbol: parsed.symbol } : {}),
							...(parsed.side !== undefined ? { side: parsed.side } : {}),
							...(parsed.timeframe !== undefined ? { timeframe: parsed.timeframe } : {}),
							...(parsed.exchange !== undefined ? { exchange: parsed.exchange } : {}),
							...(parsed.type !== undefined ? { type: parsed.type } : {}),
							...(parsed.quoteOrderQty !== undefined ? { quoteOrderQty: parsed.quoteOrderQty } : {}),
							...(parsed.quantity !== undefined ? { quantity: parsed.quantity } : {}),
							...(parsed.price !== undefined ? { price: parsed.price } : {}),
							...(parsed.stopPrice !== undefined ? { stopPrice: parsed.stopPrice } : {}),
							...(parsed.takeProfitPrice !== undefined ? { takeProfitPrice: parsed.takeProfitPrice } : {}),
						};
					}
				} catch {
					// not a JSON string, fallback
				}
			}
			if (intent && typeof intent === 'object') document.intent = intent;

			transaction.set(docRef, document);
			transaction.set(cooldownRef, {
				firedAtMs: nowMs,
				updatedAt: now,
				reservationId: docId,
				signalId: String(signalId),
			});
			if (htfRecordRef) {
				const incomingObservedAtMs = Number.isFinite(htfRecordObj.observedAtMs) ? htfRecordObj.observedAtMs : nowMs;
				const existingData = htfRecordSnap && htfRecordSnap.exists ? (htfRecordSnap.data() || {}) : null;
				const existingObservedAtMs = existingData
					? (Number.isFinite(existingData.observedAtMs)
						? existingData.observedAtMs
						: (Number.isFinite(existingData.updatedAtMs) ? existingData.updatedAtMs : -Infinity))
					: -Infinity;
				if (incomingObservedAtMs >= existingObservedAtMs) {
					const rawExchange = typeof htfRecordObj.exchange === 'string' ? htfRecordObj.exchange.trim().toUpperCase() : '';
					transaction.set(htfRecordRef, {
						htfKey: htfRecordKey,
						exchange: rawExchange || 'BINANCE',
						symbol: String(htfRecordObj.symbol || '').trim().toUpperCase(),
						side: normalizedHtfRecordSide,
						signalId: String(signalId),
						reservationId: docId,
						observedAtMs: incomingObservedAtMs,
						updatedAtMs: nowMs,
						updatedAt: now,
					});
				}
			}
			if (capacityRef && nextPendingReservations) {
				transaction.set(capacityRef, {
					pendingReservations: nextPendingReservations,
					updatedAt: now,
				}, { merge: true });
			}
			return {
				state: 'reserved',
				...(document.signalContext ? { signalContext: document.signalContext } : {}),
			};
		});
		return outcome.state === 'reserved'
			? { ...outcome, docRef, id: docId, signalId: String(signalId), cooldownKey, capacityRef }
			: outcome;
	} catch (error) {
		console.warn('[AutoTradeReservationService] reservation failed', { code: error?.code });
		return { state: 'unavailable' };
	}
}

async function notifyAdminOfAmbiguousReservation(payload = {}) {
	const resId = String(payload.reservationId || payload.signalId || '');
	if (!resId) return false;

	// #827 Dedup pattern: page only on first report of a new ambiguous row
	if (pagedReservations.has(resId)) {
		return false;
	}
	if (pagedReservations.size >= MAX_PAGED_RESERVATIONS) {
		const oldest = pagedReservations.values().next().value;
		pagedReservations.delete(oldest);
	}
	pagedReservations.add(resId);

	return ambiguousReservationNotifier.notifyAdminOfAmbiguousReservation(payload);
}

/**
 * Update a claimed reservation once the Binance order lifecycle outcome is known.
 * Supports marking indeterminate submissions as ambiguous for operator reconciliation.
 */
async function finishAutoTrade(reservation, status, details = {}) {
	if (!reservation || !reservation.docRef || !status) return false;
	const isIndeterminate = status === 'unknown' || details.ambiguous === true;
	const now = new Date();
	const document = {
		status: isIndeterminate ? 'unknown' : status,
		ambiguous: Boolean(isIndeterminate),
		resolvedAt: null,
		updatedAt: now,
	};
	if (isIndeterminate) {
		document.ambiguousReason = details.errorCode || details.reason || 'BINANCE_ORDER_STATUS_UNKNOWN';
		document.lastAttempt = {
			attemptedAt: now,
			errorCode: details.errorCode || null,
			clientOrderId: details.clientOrderId || null,
			error: details.error || null,
		};
	}
	if (details.orderId !== undefined && details.orderId !== null) {
		document.orderId = details.orderId;
	}
	try {
		await reservation.docRef.update(document);
		if (isIndeterminate) {
			const reservationId = reservation.id || reservation.docRef.id;
			trackAmbiguous(reservationId);
			try {
				adminSseService?.broadcast?.('trading-reconciliation-updated', {
					action: 'created',
					reservationId,
					symbol: reservation.symbol || reservation.signalContext?.symbol || reservation.intent?.symbol || details.symbol || null,
					resolvedAs: null,
					ambiguousCount: getAmbiguousCount(),
					timestamp: new Date().toISOString(),
				});
			} catch {
				// Fail-open: never let SSE errors affect reservation updates
			}
			notifyAdminOfAmbiguousReservation({
				reservationId,
				signalId: reservation.signalId,
				signalContext: reservation.signalContext,
				reason: document.ambiguousReason,
				details,
			}).catch((err) => {
				console.warn('[AutoTradeReservationService] admin notification failed:', err?.message || err);
			});
		} else if (reservation.capacityRef) {
			const reservationId = reservation.id || reservation.docRef.id;
			const firestore = getFirestore();
			if (firestore && typeof firestore.runTransaction === 'function') {
				try {
					await firestore.runTransaction(async (tx) => {
						const snap = await tx.get(reservation.capacityRef);
						if (!snap.exists) return;
						const data = snap.data() || {};
						if (!data.pendingReservations || !Object.prototype.hasOwnProperty.call(data.pendingReservations, reservationId)) return;
						const next = { ...data.pendingReservations };
						delete next[reservationId];
						tx.set(reservation.capacityRef, { pendingReservations: next, updatedAt: new Date() }, { merge: true });
					});
				} catch (capErr) {
					console.warn('[AutoTradeReservationService] capacity release failed (fail-open):', capErr?.message || capErr);
				}
			}
		}
		return true;
	} catch (error) {
		// Keep the pending claim. A status write failure must never permit a second order.
		console.warn('[AutoTradeReservationService] reservation status update failed', { code: error?.code });
		return false;
	}
}

async function listAmbiguousReservations({ limit = 50, symbol, status = 'ambiguous' } = {}) {
	const firestore = getFirestore();
	if (!firestore) return { success: false, error: 'Firestore unavailable', code: 'STORAGE_UNAVAILABLE', reservations: [], count: 0, ambiguousCount: getAmbiguousCount() };

	if (limit !== undefined && limit !== null && limit !== '') {
		const str = String(limit).trim();
		if (!/^\d+$/.test(str)) {
			const error = new Error('limit must be an integer between 1 and 100');
			error.code = 'INVALID_REQUEST';
			error.statusCode = 400;
			throw error;
		}
		const parsed = parseInt(str, 10);
		if (parsed < 1 || parsed > 100) {
			const error = new Error('limit must be an integer between 1 and 100');
			error.code = 'INVALID_REQUEST';
			error.statusCode = 400;
			throw error;
		}
	}
	const boundedLimit = Math.max(1, Math.min(Number(limit) || 50, 100));

	try {
		const docsMap = new Map();
		if (status === 'ambiguous') {
			let ambQuery = firestore.collection(COLLECTION).where('ambiguous', '==', true);
			let unkQuery = firestore.collection(COLLECTION).where('status', '==', 'unknown');
			if (symbol) {
				const sym = String(symbol).toUpperCase();
				ambQuery = ambQuery.where('signalContext.symbol', '==', sym);
				unkQuery = unkQuery.where('signalContext.symbol', '==', sym);
			}
			const [ambSnap, unkSnap] = await Promise.all([
				(ambQuery.get ? ambQuery.get() : Promise.resolve(null)).catch(() => null),
				(unkQuery.get ? unkQuery.get() : Promise.resolve(null)).catch(() => null),
			]);
			for (const snap of [ambSnap, unkSnap]) {
				if (snap && Array.isArray(snap.docs)) {
					for (const doc of snap.docs) {
						const data = typeof doc.data === 'function' ? doc.data() : doc;
						if (data.ambiguous === true || (data.status === 'unknown' && data.ambiguous !== false)) {
							docsMap.set(doc.id, { id: doc.id, ...data });
						}
					}
				}
			}
		} else {
			let query = firestore.collection(COLLECTION).where('status', '==', status);
			if (symbol) {
				query = query.where('signalContext.symbol', '==', String(symbol).toUpperCase());
			}
			const snapshot = await (query.get ? query.get() : Promise.resolve(null));
			if (snapshot && Array.isArray(snapshot.docs)) {
				for (const doc of snapshot.docs) {
					const data = typeof doc.data === 'function' ? doc.data() : doc;
					docsMap.set(doc.id, { id: doc.id, ...data });
				}
			}
		}

		const reservations = Array.from(docsMap.values());
		reservations.sort((a, b) => {
			const timeA = a.createdAt?.toMillis ? a.createdAt.toMillis() : new Date(a.createdAt || 0).getTime();
			const timeB = b.createdAt?.toMillis ? b.createdAt.toMillis() : new Date(b.createdAt || 0).getTime();
			return timeB - timeA;
		});

		if (status === 'ambiguous' && !symbol) {
			activeAmbiguousIds.clear();
			for (const r of reservations) {
				activeAmbiguousIds.add(r.id);
			}
			cachedDurableCount = activeAmbiguousIds.size;
			lastCountRefreshedAt = Date.now();
		}

		const sliced = reservations.slice(0, boundedLimit).map(serializeReservation);
		return {
			success: true,
			reservations: sliced,
			count: sliced.length,
			ambiguousCount: getAmbiguousCount(),
		};
	} catch (error) {
		console.warn('[AutoTradeReservationService] listAmbiguousReservations failed:', error?.message || error);
		return { success: false, error: error.message, code: 'STORAGE_UNAVAILABLE', reservations: [], count: 0, ambiguousCount: getAmbiguousCount() };
	}
}

async function getAmbiguousReservation(reservationId) {
	if (!reservationId || typeof reservationId !== 'string') return null;
	const firestore = getFirestore();
	if (!firestore) {
		const error = new Error('Storage unavailable');
		error.code = 'STORAGE_UNAVAILABLE';
		error.statusCode = 503;
		throw error;
	}
	const trimmed = reservationId.trim();
	try {
		let doc = await firestore.collection(COLLECTION).doc(trimmed).get();
		if (!doc || !doc.exists) {
			const hashedDoc = await firestore.collection(COLLECTION).doc(digest(trimmed)).get();
			if (hashedDoc && hashedDoc.exists) {
				doc = hashedDoc;
			} else {
				return null;
			}
		}
		const raw = { id: doc.id, ...(typeof doc.data === 'function' ? doc.data() : doc) };
		return serializeReservation(raw);
	} catch (error) {
		console.warn('[AutoTradeReservationService] getAmbiguousReservation failed:', error?.message || error);
		const err = new Error(error.message || 'Storage unavailable');
		err.code = 'STORAGE_UNAVAILABLE';
		err.statusCode = 503;
		throw err;
	}
}

async function resolveAmbiguousReservation(reservationId, { resolvedAs, orderId, notes, actor } = {}) {
	if (!['placed', 'not_placed'].includes(resolvedAs)) {
		const error = new Error('resolvedAs must be \'placed\' or \'not_placed\'');
		error.code = 'INVALID_REQUEST';
		error.statusCode = 400;
		throw error;
	}
	const isPlaced = resolvedAs === 'placed';
	let validatedOrderId = null;
	if (isPlaced && orderId !== undefined && orderId !== null) {
		const isInteger = (typeof orderId === 'number' && Number.isSafeInteger(orderId) && orderId > 0)
			|| (typeof orderId === 'string' && /^\d+$/.test(orderId.trim()) && Number.isSafeInteger(Number(orderId.trim())) && Number(orderId.trim()) > 0);
		if (!isInteger) {
			const error = new Error('orderId must be a positive integer');
			error.code = 'INVALID_REQUEST';
			error.statusCode = 400;
			throw error;
		}
		validatedOrderId = typeof orderId === 'number' ? orderId : parseInt(orderId.trim(), 10);
	}

	const firestore = getFirestore();
	if (!firestore || typeof firestore.runTransaction !== 'function') {
		const error = new Error('Storage unavailable');
		error.code = 'STORAGE_UNAVAILABLE';
		error.statusCode = 503;
		throw error;
	}
	const trimmed = String(reservationId || '').trim();
	let docId = trimmed;
	let docRef = firestore.collection(COLLECTION).doc(docId);

	const outcome = await firestore.runTransaction(async (transaction) => {
		let doc = await transaction.get(docRef);
		if (!doc || !doc.exists) {
			const hashedDocRef = firestore.collection(COLLECTION).doc(digest(trimmed));
			const hashedDoc = await transaction.get(hashedDocRef);
			if (hashedDoc && hashedDoc.exists) {
				doc = hashedDoc;
				docRef = hashedDocRef;
				docId = doc.id;
			} else {
				const error = new Error('Reservation not found');
				error.code = 'RESERVATION_NOT_FOUND';
				error.statusCode = 404;
				throw error;
			}
		} else {
			docId = doc.id;
		}
		const data = typeof doc.data === 'function' ? doc.data() : doc;
		if (!data.ambiguous && data.status !== 'unknown') {
			if (data.resolvedAs === resolvedAs) {
				return { idempotent: true, reservation: serializeReservation({ id: doc.id, ...data }) };
			}
			if (data.resolvedAs && data.resolvedAs !== resolvedAs) {
				const error = new Error(`Reservation already resolved as ${data.resolvedAs}`);
				error.code = 'RESERVATION_ALREADY_RESOLVED';
				error.statusCode = 409;
				throw error;
			}
			const error = new Error('Reservation is not ambiguous');
			error.code = 'NOT_AMBIGUOUS';
			error.statusCode = 400;
			throw error;
		}

		const now = new Date();
		const updateData = {
			status: isPlaced ? 'submitted' : 'failed',
			ambiguous: false,
			resolvedAs,
			resolvedAt: now,
			resolvedBy: actor || 'operator',
			updatedAt: now,
		};
		if (notes !== undefined && notes !== null) updateData.notes = String(notes);
		if (isPlaced) {
			if (validatedOrderId !== null) updateData.orderId = validatedOrderId;
		} else {
			// not_placed: settle cooldown with ownership verification
			const cooldownDocId = data.cooldownDocId || (data.cooldownKey ? digest(data.cooldownKey) : null);
			if (cooldownDocId) {
				const cooldownRef = firestore.collection(COOLDOWN_COLLECTION).doc(cooldownDocId);
				const cooldownDoc = await transaction.get(cooldownRef);
				if (cooldownDoc && cooldownDoc.exists) {
					const cdData = typeof cooldownDoc.data === 'function' ? cooldownDoc.data() : cooldownDoc;
					const matches = !cdData.reservationId
						|| cdData.reservationId === docId
						|| cdData.signalId === String(data.signalId);
					if (matches) {
						transaction.delete(cooldownRef);
					}
				}
			}
		}
		transaction.update(docRef, updateData);
		return { idempotent: false, reservation: serializeReservation({ id: doc.id, ...data, ...updateData }) };
	});

	if (resolvedAs === 'not_placed' && outcome?.reservation?.cooldownKey) {
		try {
			const { clearAutoTradeCooldown } = require('./AlertSignalRouter');
			if (typeof clearAutoTradeCooldown === 'function') {
				clearAutoTradeCooldown(outcome.reservation.cooldownKey, {
					reservationId: docId,
					signalId: outcome.reservation.signalId,
				});
			}
		} catch {
			// fail-open
		}
	}

	untrackAmbiguous(docId);
	return outcome;
}

module.exports = {
	reserveAutoTrade,
	finishAutoTrade,
	listAmbiguousReservations,
	getAmbiguousReservation,
	resolveAmbiguousReservation,
	notifyAdminOfAmbiguousReservation,
	getAmbiguousCount,
	refreshAmbiguousCount,
	trackAmbiguous,
	untrackAmbiguous,
	serializeReservation,
	getDurableHtfState,
	digest,
	__resetForTesting: () => {
		activeAmbiguousIds.clear();
		pagedReservations.clear();
		cachedDurableCount = null;
		lastCountRefreshedAt = 0;
	},
};
