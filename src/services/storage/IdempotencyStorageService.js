'use strict';

/**
 * IdempotencyStorageService — Firestore-backed persistence layer for IdempotencyService.
 *
 * Feature-gated: ENABLE_FIRESTORE_IDEMPOTENCY=true (or ENABLE_FIRESTORE_IDEMPOTENCY_STORAGE=true).
 * Fail-open: all Firestore operations catch errors and log warnings using hashed keys.
 *   API endpoints and alert delivery will fail-open to in-memory idempotency.
 *
 * Collection: idempotency_keys
 * Document ID: SHA-256 hash of "idempotency:<rawKey>" (raw caller keys are never stored as document IDs or logged).
 *
 * Document Schema:
 *   docId         - string (SHA-256 of idempotency:<key>)
 *   payloadHash   - string (SHA-256 of canonicalized request fingerprint)
 *   state         - string ('pending' | 'completed')
 *   claimToken    - string, unique token for the current pending reservation
 *   statusCode    - number (e.g. 200, 202, 400)
 *   responseBody  - object|string|null
 *   headers       - object
 *   createdAt     - Timestamp
 *   expiresAt     - Timestamp
 *   updatedAt     - Timestamp
 */

const crypto = require('crypto');
const admin = require('firebase-admin');
const { isFirestoreConfigured } = require('./firestoreConfig');
const { initializeFirebaseAdminApp } = require('./firebaseAdminCredentials');
const { resolveRemoteOverride } = require('../remoteConfig/resolveRemoteOverride');

const COLLECTION_NAME = 'idempotency_keys';
const PENDING_STALE_TIMEOUT_MS = 180000; // 3 minutes max pending claim lifetime to cover 120s webhook limits

/**
 * Closed enum for `lastErrorReason`. Every Firestore failure in this service is
 * swallowed so the caller can fall back to in-memory idempotency, which means an
 * operator has no other way to learn that durability silently stopped working. The
 * reason is constrained to this enum so a Firestore error message — which embeds the
 * fully-qualified project/database path — can never leak into a status response.
 */
const REASONS = Object.freeze({
	NOT_INITIALIZED: 'firestore_not_initialized',
	UNAVAILABLE: 'firestore_unavailable',
});

const KNOWN_REASONS = new Set(Object.values(REASONS));

/**
 * Durable-readiness states. `unverified` is deliberately distinct from `ready`
 * (and from `degraded`): before the first observed durable operation there is no
 * evidence that reservations actually persist, and reporting that as "ready" is
 * what would make the production enablement unverifiable.
 */
const READINESS = Object.freeze({
	UNVERIFIED: 'unverified',
	VERIFIED: 'verified',
	DEGRADED: 'degraded',
});

let db = null;

/**
 * Process-local window of observed durable idempotency outcomes. Readiness is
 * derived from real Firestore work rather than credential shape, so a deployment
 * whose credentials look valid but cannot reach Firestore reports `degraded`
 * instead of `ready`. Counters reset on restart and every recorder is fail-open:
 * telemetry must never reject a webhook.
 */
const durableReadiness = {
	operationsAttempted: 0,
	operationsSucceeded: 0,
	operationsFailed: 0,
	consecutiveFailures: 0,
	lastSuccessAt: null,
	lastFailureAt: null,
	lastErrorReason: null,
};

function _resetReadinessForTesting() {
	durableReadiness.operationsAttempted = 0;
	durableReadiness.operationsSucceeded = 0;
	durableReadiness.operationsFailed = 0;
	durableReadiness.consecutiveFailures = 0;
	durableReadiness.lastSuccessAt = null;
	durableReadiness.lastFailureAt = null;
	durableReadiness.lastErrorReason = null;
}

// A durable use attempt is counted even when Firebase initialization fails, because
// asking for durable storage and not getting it is exactly the event an operator
// needs to see. `operationsFailed` therefore never exceeds `operationsAttempted`.
function _recordDurableAttempt() {
	durableReadiness.operationsAttempted += 1;
}

function _recordDurableSuccess() {
	durableReadiness.operationsSucceeded += 1;
	durableReadiness.consecutiveFailures = 0;
	durableReadiness.lastSuccessAt = new Date().toISOString();
}

function _recordDurableFailure(reason) {
	durableReadiness.operationsFailed += 1;
	durableReadiness.consecutiveFailures += 1;
	durableReadiness.lastFailureAt = new Date().toISOString();
	durableReadiness.lastErrorReason = typeof reason === 'string' && KNOWN_REASONS.has(reason)
		? reason
		: REASONS.UNAVAILABLE;
}

function _resolveDurableReadiness() {
	if (durableReadiness.consecutiveFailures > 0) {
		return READINESS.DEGRADED;
	}
	if (durableReadiness.operationsSucceeded > 0) {
		return READINESS.VERIFIED;
	}
	return READINESS.UNVERIFIED;
}

// Telemetry must never be able to fail a webhook: every readiness mutation runs
// through this guard so a counter error cannot reject the caller.
function recordReadinessSafely(record) {
	try {
		record();
	} catch (error) {
		console.warn('[IdempotencyStorageService] readiness recording failed:', error && error.message);
	}
}

function isEnabled() {
	// Issue #721: a published remote value wins over the deployment value, so a
	// remote `false` can switch durable idempotency off despite the `render.yaml`
	// pin. `undefined` means no published value — gate off, stale, or key absent —
	// which is not evidence, so the environment decides and the deprecated alias
	// still applies.
	const remote = resolveRemoteOverride('ENABLE_FIRESTORE_IDEMPOTENCY');
	if (typeof remote === 'boolean') {
		return remote;
	}
	return process.env.ENABLE_FIRESTORE_IDEMPOTENCY === 'true'
		|| process.env.ENABLE_FIRESTORE_IDEMPOTENCY_STORAGE === 'true';
}

function hashKey(key) {
	if (typeof key !== 'string') {
		key = String(key || '');
	}
	return crypto.createHash('sha256').update(`idempotency:${key}`).digest('hex');
}

/**
 * Initialize Firebase Admin (idempotent) and return Firestore client.
 * Reuses existing admin app if initialized by other storage services.
 * Returns null when feature is disabled, or when configured Firebase credentials
 * fail validation (in-memory fallback without touching the SDK).
 *
 * A rejected initialization is recorded as a durable failure so status reports
 * `degraded` rather than an unproven `ready`.
 *
 * @returns {FirebaseFirestore.Firestore | null}
 */
function getFirestore() {
	if (!isEnabled()) {
		return null;
	}

	if (db) {
		return db;
	}

	try {
		const initialization = initializeFirebaseAdminApp({ admin });
		if (!initialization.ok) {
			console.warn(
				`[IdempotencyStorageService] Firebase credentials are configured but invalid (${initialization.error.code}); skipping Firestore and using in-memory fallback.`,
			);
			db = null;
			recordReadinessSafely(() => {
				_recordDurableAttempt();
				_recordDurableFailure(REASONS.NOT_INITIALIZED);
			});
			return null;
		}

		db = admin.firestore();
		console.debug('[IdempotencyStorageService] Firestore client initialized');
	} catch (error) {
		console.warn('[IdempotencyStorageService] Failed to initialize Firestore client:', error.message);
		db = null;
		recordReadinessSafely(() => {
			_recordDurableAttempt();
			_recordDurableFailure(REASONS.NOT_INITIALIZED);
		});
	}

	return db;
}

/**
 * Whether durable storage is usable *right now*. This is intentionally the
 * availability question, not the proof question: `IdempotencyService` must take the
 * durable path on a freshly restarted process that has not yet served a keyed
 * request, so this must never require a prior success. Only `getStorageStatus()`
 * reports proven readiness.
 */
function isReady() {
	if (!isEnabled()) {
		return false;
	}
	return isFirestoreConfigured() && getFirestore() !== null;
}

/**
 * Reported storage state for `/api/status` and `/api/capabilities`.
 *
 * `mode` and `backend` describe configured **intent** — what the service will use
 * once it can — and keep their historical values so existing consumers do not
 * change meaning. `ready` is the proof question: true only after an observed
 * successful durable operation, and cleared by the first failure.
 *
 * `failOpen` is always `true` and is stated rather than implied: every Firestore
 * error in this service is swallowed, so a `degraded` verdict still delivers
 * alerts, it just cannot suppress a duplicate after a restart or across replicas.
 */
function getStorageStatus() {
	const enabled = isEnabled();
	const configured = isFirestoreConfigured();
	const durableIntent = enabled && configured;
	const readiness = _resolveDurableReadiness();

	let status;
	if (!enabled) {
		status = 'disabled';
	} else if (!configured) {
		status = 'misconfigured';
	} else if (readiness === READINESS.DEGRADED) {
		status = 'degraded';
	} else if (readiness === READINESS.VERIFIED) {
		status = 'ready';
	} else {
		status = READINESS.UNVERIFIED;
	}

	return {
		enabled,
		configured,
		ready: status === 'ready',
		status,
		mode: durableIntent ? 'durable' : 'ephemeral',
		backend: durableIntent ? 'firestore' : 'memory',
		failOpen: true,
		readiness,
		collection: COLLECTION_NAME,
		operationsAttempted: durableReadiness.operationsAttempted,
		operationsSucceeded: durableReadiness.operationsSucceeded,
		operationsFailed: durableReadiness.operationsFailed,
		consecutiveFailures: durableReadiness.consecutiveFailures,
		lastSuccessAt: durableReadiness.lastSuccessAt,
		lastFailureAt: durableReadiness.lastFailureAt,
		lastErrorReason: durableReadiness.lastErrorReason,
	};
}

/**
 * Atomically claim or reserve an idempotency key in Firestore.
 *
 * @param {string} key - Raw idempotency key (hashed internally)
 * @param {string} payloadHash - SHA-256 hash of canonicalized request payload
 * @param {number} ttlMs - Time to live in ms
 * @returns {Promise<{state: 'fresh' | 'pending' | 'completed' | 'conflict', claimToken?: string, record?: Object}|null>}
 */
async function reserveEntry(key, payloadHash, ttlMs) {
	const firestore = getFirestore();
	if (!firestore) {
		return null;
	}

	const docId = hashKey(key);
	const docRef = firestore.collection(COLLECTION_NAME).doc(docId);
	const claimToken = crypto.randomUUID();
	recordReadinessSafely(_recordDurableAttempt);

	try {
		const result = await firestore.runTransaction(async (transaction) => {
			const snapshot = await transaction.get(docRef);
			const nowMs = Date.now();
			const nowTimestamp = admin.firestore.Timestamp.fromMillis(nowMs);
			// Pending claims must remain alive for at least PENDING_STALE_TIMEOUT_MS so that
			// Firestore native TTL cannot delete an active pending document before reserveEntry
			// considers it stale. Without this guard a short WEBHOOK_IDEMPOTENCY_TTL_MS (< 180 s)
			// would let another replica re-reserve the same key and produce a duplicate response.
			const pendingExpiresAtMs = nowMs + Math.max(ttlMs, PENDING_STALE_TIMEOUT_MS);
			const pendingExpiresAtTimestamp = admin.firestore.Timestamp.fromMillis(pendingExpiresAtMs);
			const expiresAtTimestamp = admin.firestore.Timestamp.fromMillis(nowMs + ttlMs);

			if (snapshot.exists) {
				const data = snapshot.data();
				const expiresAtMs = data.expiresAt && typeof data.expiresAt.toMillis === 'function'
					? data.expiresAt.toMillis()
					: 0;
				const createdAtMs = data.createdAt && typeof data.createdAt.toMillis === 'function'
					? data.createdAt.toMillis()
					: 0;

				if (data.state === 'pending') {
					// Pending claims are kept alive for PENDING_STALE_TIMEOUT_MS regardless of replay TTL
					if (nowMs - createdAtMs < PENDING_STALE_TIMEOUT_MS) {
						if (data.payloadHash !== payloadHash) {
							return { state: 'conflict' };
						}
						return { state: 'pending', record: data };
					}
					// Stale pending claim: overwrite below
				} else if (data.state === 'completed') {
					// Completed records are valid until replay TTL expires
					if (expiresAtMs > nowMs) {
						if (data.payloadHash !== payloadHash) {
							return { state: 'conflict' };
						}
						return {
							state: 'completed',
							record: {
								payloadHash: data.payloadHash,
								state: 'completed',
								statusCode: data.statusCode,
								responseBody: data.responseBody,
								headers: data.headers || {},
								createdAt: createdAtMs || nowMs,
								expiresAt: expiresAtMs,
							},
						};
					}
					// Expired completed record: overwrite below
				}
			}

			// Create fresh pending claim
			transaction.set(docRef, {
				docId,
				payloadHash,
				state: 'pending',
				claimToken,
				createdAt: nowTimestamp,
				expiresAt: pendingExpiresAtTimestamp,
				updatedAt: nowTimestamp,
			});

			return { state: 'fresh', claimToken };
		});

		recordReadinessSafely(_recordDurableSuccess);
		return result;
	} catch (error) {
		console.warn(`[IdempotencyStorageService] reserveEntry error for hash ${docId} (fail-open):`, error.message);
		recordReadinessSafely(() => _recordDurableFailure(REASONS.UNAVAILABLE));
		return null;
	}
}

/**
 * Poll Firestore for an in-flight pending claim created by another replica.
 *
 * @param {string} key - Raw key
 * @param {string} payloadHash - Canonical request hash
 * @param {number} [maxWaitMs=15000] - Bounded maximum wait time in ms
 * @param {number} [pollIntervalMs=300] - Polling interval in ms
 * @returns {Promise<{state: 'completed' | 'conflict' | 'released' | 'timeout', record?: Object}>}
 */
async function waitForPendingCompletion(key, payloadHash, maxWaitMs = 15000, pollIntervalMs = 300) {
	const firestore = getFirestore();
	if (!firestore) {
		return { state: 'released' };
	}

	const docId = hashKey(key);
	const docRef = firestore.collection(COLLECTION_NAME).doc(docId);
	const startTime = Date.now();
	recordReadinessSafely(_recordDurableAttempt);

	while (Date.now() - startTime < maxWaitMs) {
		try {
			await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
			const snapshot = await docRef.get();
			if (!snapshot.exists) {
				recordReadinessSafely(_recordDurableSuccess);
				return { state: 'released' };
			}

			const data = snapshot.data();
			if (data.payloadHash !== payloadHash) {
				recordReadinessSafely(_recordDurableSuccess);
				return { state: 'conflict' };
			}

			if (data.state === 'completed') {
				recordReadinessSafely(_recordDurableSuccess);
				return {
					state: 'completed',
					record: {
						payloadHash: data.payloadHash,
						state: 'completed',
						statusCode: data.statusCode,
						responseBody: data.responseBody,
						headers: data.headers || {},
						createdAt: data.createdAt ? data.createdAt.toMillis() : Date.now(),
						expiresAt: data.expiresAt ? data.expiresAt.toMillis() : Date.now(),
					},
				};
			}
		} catch (error) {
			console.warn(`[IdempotencyStorageService] waitForPendingCompletion poll error for hash ${docId}:`, error.message);
			recordReadinessSafely(() => _recordDurableFailure(REASONS.UNAVAILABLE));
			return { state: 'released' };
		}
	}

	recordReadinessSafely(_recordDurableSuccess);
	return { state: 'timeout' };
}

/**
 * Update or set a completed response in Firestore.
 *
 * @param {string} key - Raw key
 * @param {string} payloadHash - Canonical request hash
 * @param {Object} responseDetails - { statusCode, body, headers }
 * @param {number} ttlMs - TTL in ms
 * @param {string} claimToken - Token returned by the matching fresh reservation
 * @returns {Promise<void>}
 */
async function setEntry(key, payloadHash, { statusCode, body, headers }, ttlMs, claimToken) {
	const firestore = getFirestore();
	if (!firestore || !claimToken) {
		return;
	}

	const docId = hashKey(key);
	const docRef = firestore.collection(COLLECTION_NAME).doc(docId);
	recordReadinessSafely(_recordDurableAttempt);

	try {
		const nowMs = Date.now();
		const now = admin.firestore.Timestamp.fromMillis(nowMs);
		const expiresAt = admin.firestore.Timestamp.fromMillis(nowMs + ttlMs);

		const cleanHeaders = {};
		if (headers && typeof headers === 'object') {
			for (const [k, v] of Object.entries(headers)) {
				if (v !== undefined) {
					cleanHeaders[k] = v;
				}
			}
		}

		const stored = await firestore.runTransaction(async (transaction) => {
			const snapshot = await transaction.get(docRef);
			if (!snapshot.exists) {
				return false;
			}

			const data = snapshot.data();
			if (data.state !== 'pending' || data.payloadHash !== payloadHash || data.claimToken !== claimToken) {
				return false;
			}

			transaction.set(docRef, {
				docId,
				payloadHash,
				state: 'completed',
				statusCode,
				responseBody: body !== undefined ? body : null,
				headers: cleanHeaders,
				createdAt: data.createdAt || now,
				expiresAt,
				updatedAt: now,
			});
			return true;
		});

		if (stored) {
			console.debug(`[IdempotencyStorageService] Completed record stored for hash: ${docId}`);
		}
	} catch (error) {
		console.warn(`[IdempotencyStorageService] setEntry error for hash ${docId} (fail-open):`, error.message);
		recordReadinessSafely(() => _recordDurableFailure(REASONS.UNAVAILABLE));
		return;
	}

	recordReadinessSafely(_recordDurableSuccess);
}

/**
 * Release a pending claim from Firestore on failure so retries can process normally.
 *
 * @param {string} key - Raw key
 * @param {string} payloadHash - Canonical request hash
 * @param {string} claimToken - Token returned by the matching fresh reservation
 * @returns {Promise<void>}
 */
async function releaseEntry(key, payloadHash, claimToken) {
	const firestore = getFirestore();
	if (!firestore || !claimToken) {
		return;
	}

	const docId = hashKey(key);
	const docRef = firestore.collection(COLLECTION_NAME).doc(docId);
	recordReadinessSafely(_recordDurableAttempt);

	try {
		const released = await firestore.runTransaction(async (transaction) => {
			const snapshot = await transaction.get(docRef);
			if (!snapshot.exists) {
				return false;
			}

			const data = snapshot.data();
			if (data.state !== 'pending' || data.payloadHash !== payloadHash || data.claimToken !== claimToken) {
				return false;
			}

			transaction.delete(docRef);
			return true;
		});

		if (released) {
			console.debug(`[IdempotencyStorageService] Released pending record for hash: ${docId}`);
		}
	} catch (error) {
		console.warn(`[IdempotencyStorageService] releaseEntry error for hash ${docId} (fail-open):`, error.message);
		recordReadinessSafely(() => _recordDurableFailure(REASONS.UNAVAILABLE));
		return;
	}

	recordReadinessSafely(_recordDurableSuccess);
}

/**
 * Retrieve a stored record from Firestore if valid and completed.
 *
 * @param {string} key
 * @param {string} payloadHash
 * @returns {Promise<Object|null>}
 */
async function getEntry(key, payloadHash) {
	const firestore = getFirestore();
	if (!firestore) {
		return null;
	}

	const docId = hashKey(key);
	const docRef = firestore.collection(COLLECTION_NAME).doc(docId);
	recordReadinessSafely(_recordDurableAttempt);

	try {
		const snapshot = await docRef.get();
		// The read is the only Firestore call in this function, so success is
		// recorded here — once — before any early return or the conflict throw.
		recordReadinessSafely(_recordDurableSuccess);
		if (!snapshot.exists) {
			return null;
		}

		const data = snapshot.data();
		const nowMs = Date.now();
		const expiresAtMs = data.expiresAt && typeof data.expiresAt.toMillis === 'function'
			? data.expiresAt.toMillis()
			: 0;

		if (expiresAtMs <= nowMs) {
			docRef.delete().catch(() => {});
			return null;
		}

		if (data.payloadHash !== payloadHash) {
			const error = new Error('Idempotency key was reused with a different payload');
			error.code = 'IDEMPOTENCY_CONFLICT';
			error.statusCode = 409;
			throw error;
		}

		if (data.state === 'completed') {
			return {
				payloadHash: data.payloadHash,
				state: 'completed',
				statusCode: data.statusCode,
				responseBody: data.responseBody,
				headers: data.headers || {},
				createdAt: data.createdAt ? data.createdAt.toMillis() : nowMs,
				expiresAt: expiresAtMs,
			};
		}

		return null;
	} catch (error) {
		if (error.code === 'IDEMPOTENCY_CONFLICT') {
			throw error;
		}
		console.warn(`[IdempotencyStorageService] getEntry error for hash ${docId} (fail-open):`, error.message);
		return null;
	}
}

module.exports = {
	isEnabled,
	isReady,
	hashKey,
	getStorageStatus,
	reserveEntry,
	waitForPendingCompletion,
	setEntry,
	releaseEntry,
	getEntry,
	COLLECTION_NAME,
	REASONS,
	READINESS,
	getFirestore,
	_resetForTesting() {
		db = null;
		_resetReadinessForTesting();
	},
};
