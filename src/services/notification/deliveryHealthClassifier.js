'use strict';

/**
 * Shared deterministic recent-evidence delivery health classifier (#1710).
 *
 * Separates cumulative lifetime SLA counters from current channel reachability.
 * Only bounded recent observations within `maxAgeMs` determine current state:
 * - No observations -> `unknown` (`evidenceStatus: 'missing'`, `stale: false`)
 * - Latest observation older than `maxAgeMs` -> `unknown` (`evidenceStatus: 'stale'`, `stale: true`)
 * - Fresh window with 0 successes -> `failing`
 * - Fresh window with >= FAILING_CONSECUTIVE_FAILURES tail failures -> `failing`
 * - Fresh window with >= DEGRADED_CONSECUTIVE_FAILURES tail failures -> `degraded`
 * - Fresh window with 0 failures -> `healthy`
 * - Fresh window with >= RECOVERY_CONSECUTIVE_SUCCESSES tail successes -> `healthy`
 * - Otherwise -> `healthy` if fresh successRate >= HEALTHY_MIN_SUCCESS_RATE, else `degraded`
 */

const RECENT_WINDOW_SIZE = 20;
const RECENT_EVIDENCE_MAX_AGE_MS = 15 * 60 * 1000;
const FAILING_CONSECUTIVE_FAILURES = 3;
const DEGRADED_CONSECUTIVE_FAILURES = 2;
const RECOVERY_CONSECUTIVE_SUCCESSES = 2;
const HEALTHY_MIN_SUCCESS_RATE = 0.5;

/**
 * Append a delivery observation to a bounded ring buffer (returns a new array).
 * @param {Array<{success: boolean, at: number}>} existing
 * @param {boolean} success
 * @param {number} observedAtMs
 * @param {number} [windowSize]
 * @returns {Array<{success: boolean, at: number}>}
 */
function appendRecentObservation(existing, success, observedAtMs, windowSize = RECENT_WINDOW_SIZE) {
	const limit = Number.isInteger(windowSize) && windowSize > 0 ? windowSize : RECENT_WINDOW_SIZE;
	const list = Array.isArray(existing) ? existing.slice() : [];
	if (!Number.isFinite(observedAtMs)) {
		return list.length > limit ? list.slice(list.length - limit) : list;
	}
	list.push({ success: success === true, at: observedAtMs });
	return list.length > limit ? list.slice(list.length - limit) : list;
}

/**
 * Classify lifetime cumulative counters (legacy SLA helper).
 * @param {{success?: number, failure?: number}} counters
 * @returns {'healthy'|'degraded'|'failing'|'unknown'}
 */
function classifyLifetimeDeliveryHealth(counters = {}) {
	const success = Number.isFinite(counters.success) && counters.success > 0 ? counters.success : 0;
	const failure = Number.isFinite(counters.failure) && counters.failure > 0 ? counters.failure : 0;
	const total = success + failure;
	if (total <= 0) {
		return 'unknown';
	}
	if (success === 0) {
		return 'failing';
	}
	if (failure === 0) {
		return 'healthy';
	}
	return (success / total) >= HEALTHY_MIN_SUCCESS_RATE ? 'healthy' : 'degraded';
}

/**
 * Classify current channel health from bounded recent observations.
 * @param {Array<{success: boolean, at: number}>} observations
 * @param {Object} [options]
 * @param {number} [options.nowMs]
 * @param {number} [options.maxAgeMs]
 * @param {number} [options.windowSize]
 * @returns {{
 *   state: 'healthy'|'degraded'|'failing'|'unknown',
 *   lastObservedAt: string|null,
 *   lastObservedAtMs: number|null,
 *   stale: boolean,
 *   evidenceStatus: 'fresh'|'stale'|'missing',
 *   recent: {
 *     windowSize: number,
 *     maxAgeMs: number,
 *     sampleCount: number,
 *     freshCount: number,
 *     success: number,
 *     failure: number,
 *     successRate: number|null,
 *     consecutiveFailures: number,
 *     consecutiveSuccesses: number
 *   }
 * }}
 */
function classifyRecentDeliveryHealth(observations, options = {}) {
	const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
	const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
		? options.maxAgeMs
		: RECENT_EVIDENCE_MAX_AGE_MS;
	const windowSize = Number.isInteger(options.windowSize) && options.windowSize > 0
		? options.windowSize
		: RECENT_WINDOW_SIZE;

	const valid = Array.isArray(observations)
		? observations
			.filter((obs) => obs && typeof obs === 'object' && Number.isFinite(obs.at))
			.slice(-windowSize)
			.sort((a, b) => a.at - b.at)
		: [];

	if (valid.length === 0) {
		return {
			state: 'unknown',
			lastObservedAt: null,
			lastObservedAtMs: null,
			stale: false,
			evidenceStatus: 'missing',
			recent: {
				windowSize,
				maxAgeMs,
				sampleCount: 0,
				freshCount: 0,
				success: 0,
				failure: 0,
				successRate: null,
				consecutiveFailures: 0,
				consecutiveSuccesses: 0,
			},
		};
	}

	const lastObs = valid[valid.length - 1];
	const lastObservedAtMs = lastObs.at;
	const lastObservedAt = new Date(lastObservedAtMs).toISOString();
	const ageMs = nowMs - lastObservedAtMs;
	const stale = ageMs > maxAgeMs;

	if (stale) {
		return {
			state: 'unknown',
			lastObservedAt,
			lastObservedAtMs,
			stale: true,
			evidenceStatus: 'stale',
			recent: {
				windowSize,
				maxAgeMs,
				sampleCount: valid.length,
				freshCount: 0,
				success: 0,
				failure: 0,
				successRate: null,
				consecutiveFailures: 0,
				consecutiveSuccesses: 0,
			},
		};
	}

	const cutoffMs = nowMs - maxAgeMs;
	const fresh = valid.filter((obs) => obs.at >= cutoffMs);
	let success = 0;
	let failure = 0;
	let inFailureRecovery = false;
	let runFailures = 0;
	let runSuccesses = 0;
	for (const obs of fresh) {
		if (obs.success === true) {
			success += 1;
			runFailures = 0;
			runSuccesses += 1;
			if (inFailureRecovery && runSuccesses >= RECOVERY_CONSECUTIVE_SUCCESSES) {
				inFailureRecovery = false;
			}
		} else {
			failure += 1;
			runSuccesses = 0;
			runFailures += 1;
			if (runFailures >= FAILING_CONSECUTIVE_FAILURES) {
				inFailureRecovery = true;
			}
		}
	}

	const consecutiveFailures = runFailures;
	const consecutiveSuccesses = runSuccesses;

	const freshCount = fresh.length;
	const successRate = freshCount > 0 ? success / freshCount : null;

	let state;
	if (freshCount === 0) {
		state = 'unknown';
	} else if (success === 0 || consecutiveFailures >= FAILING_CONSECUTIVE_FAILURES) {
		state = 'failing';
	} else if (consecutiveFailures >= DEGRADED_CONSECUTIVE_FAILURES) {
		state = 'degraded';
	} else if (inFailureRecovery) {
		// After a sustained failure streak, require RECOVERY_CONSECUTIVE_SUCCESSES
		// before returning healthy so a single intermittent success cannot bypass recovery.
		state = 'degraded';
	} else if (failure === 0 || consecutiveSuccesses >= RECOVERY_CONSECUTIVE_SUCCESSES) {
		state = 'healthy';
	} else {
		state = successRate >= HEALTHY_MIN_SUCCESS_RATE ? 'healthy' : 'degraded';
	}

	return {
		state,
		lastObservedAt,
		lastObservedAtMs,
		stale: false,
		evidenceStatus: 'fresh',
		recent: {
			windowSize,
			maxAgeMs,
			sampleCount: valid.length,
			freshCount,
			success,
			failure,
			successRate,
			consecutiveFailures,
			consecutiveSuccesses,
		},
	};
}

module.exports = {
	RECENT_WINDOW_SIZE,
	RECENT_EVIDENCE_MAX_AGE_MS,
	FAILING_CONSECUTIVE_FAILURES,
	DEGRADED_CONSECUTIVE_FAILURES,
	RECOVERY_CONSECUTIVE_SUCCESSES,
	HEALTHY_MIN_SUCCESS_RATE,
	appendRecentObservation,
	classifyLifetimeDeliveryHealth,
	classifyRecentDeliveryHealth,
};
