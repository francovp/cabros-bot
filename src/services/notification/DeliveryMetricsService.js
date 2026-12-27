/**
 * DeliveryMetricsService - tracks in-memory per-channel delivery counters
 * and latencies for the alert delivery SLA exposed through /api/status.
 *
 * Counters reset on process restart (acceptable for operational monitoring).
 * Fail-open: all methods swallow errors so metric tracking never blocks delivery.
 */

const {
	RECENT_WINDOW_SIZE,
	RECENT_EVIDENCE_MAX_AGE_MS,
	appendRecentObservation,
	classifyLifetimeDeliveryHealth,
	classifyRecentDeliveryHealth,
} = require('./deliveryHealthClassifier');

class DeliveryMetricsService {
	constructor(options = {}) {
		this.windowStartedAt = Date.now();
		this.recentWindowSize = Number.isInteger(options.recentWindowSize) && options.recentWindowSize > 0
			? options.recentWindowSize
			: RECENT_WINDOW_SIZE;
		this.recentMaxAgeMs = Number.isFinite(options.recentMaxAgeMs) && options.recentMaxAgeMs > 0
			? options.recentMaxAgeMs
			: RECENT_EVIDENCE_MAX_AGE_MS;
		// Map<channel, { success: number, failure: number, totalDurationMs: number, samples: number, recentObservations: Array<{success: boolean, at: number}> }>
		this.channelCounters = new Map();
	}

	_ensureChannel(channel) {
		if (!this.channelCounters.has(channel)) {
			this.channelCounters.set(channel, {
				success: 0,
				failure: 0,
				totalDurationMs: 0,
				samples: 0,
				recentObservations: [],
			});
		}
		return this.channelCounters.get(channel);
	}

	record(result) {
		try {
			if (!result || typeof result !== 'object') {
				return;
			}
			const { channel, success, durationMs, observedAt } = result;
			if (typeof channel !== 'string' || channel.length === 0) {
				return;
			}
			const nowMs = typeof observedAt === 'number' && Number.isFinite(observedAt)
				? observedAt
				: (typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt))
					? Date.parse(observedAt)
					: Date.now());
			const counters = this._ensureChannel(channel);
			if (success === true) {
				counters.success += 1;
			} else {
				counters.failure += 1;
			}
			counters.recentObservations = appendRecentObservation(
				counters.recentObservations,
				success === true,
				nowMs,
				this.recentWindowSize,
			);
			if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
				counters.totalDurationMs += durationMs;
				counters.samples += 1;
			}
		} catch (error) {
			// Fail-open: metric recording must never throw
			console.warn('[DeliveryMetricsService] record failed:', error.message);
		}
	}

	getSnapshot() {
		let totalSuccess = 0;
		let totalFailure = 0;
		const byChannel = {};

		for (const [channel, counters] of this.channelCounters.entries()) {
			if (counters.success === 0 && counters.failure === 0) {
				continue;
			}
			const total = counters.success + counters.failure;
			const averageDeliveryMs = counters.samples > 0
				? Number((counters.totalDurationMs / counters.samples).toFixed(2))
				: null;
			byChannel[channel] = {
				success: counters.success,
				failure: counters.failure,
				total,
				successRate: total > 0 ? Number((counters.success / total).toFixed(4)) : null,
				averageDeliveryMs,
			};
			totalSuccess += counters.success;
			totalFailure += counters.failure;
		}

		if (totalSuccess === 0 && totalFailure === 0) {
			return null;
		}

		const totalDeliveries = totalSuccess + totalFailure;
		return {
			window: {
				startedAt: new Date(this.windowStartedAt).toISOString(),
				durationMs: Date.now() - this.windowStartedAt,
			},
			success: totalSuccess,
			failure: totalFailure,
			total: totalDeliveries,
			successRate: totalDeliveries > 0
				? Number((totalSuccess / totalDeliveries).toFixed(4))
				: null,
			averageDeliveryMs: this._globalAverage(),
			byChannel,
		};
	}

	/**
	 * Classify the current health of a single channel from bounded recent broadcast
	 * delivery observations while preserving cumulative lifetime counters separately.
	 * Stale or missing recent evidence returns `unknown` instead of stale success/failure.
	 * @param {string} channel
	 * @param {Object} [options]
	 * @param {number} [options.nowMs]
	 * @param {number} [options.maxAgeMs]
	 * @returns {Object}
	 */
	getChannelHealth(channel, options = {}) {
		const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
			? options.maxAgeMs
			: this.recentMaxAgeMs;
		const emptyRecent = {
			windowSize: this.recentWindowSize,
			maxAgeMs,
			sampleCount: 0,
			freshCount: 0,
			success: 0,
			failure: 0,
			successRate: null,
			consecutiveFailures: 0,
			consecutiveSuccesses: 0,
		};
		if (typeof channel !== 'string' || channel.length === 0) {
			return {
				state: 'unknown',
				lifetimeState: 'unknown',
				total: 0,
				success: 0,
				failure: 0,
				successRate: null,
				lastObservedAt: null,
				stale: false,
				evidenceStatus: 'missing',
				evidenceSource: 'broadcast',
				recent: emptyRecent,
			};
		}
		const counters = this.channelCounters.get(channel);
		if (!counters || counters.success + counters.failure === 0) {
			return {
				state: 'unknown',
				lifetimeState: 'unknown',
				total: 0,
				success: 0,
				failure: 0,
				successRate: null,
				lastObservedAt: null,
				stale: false,
				evidenceStatus: 'missing',
				evidenceSource: 'broadcast',
				recent: emptyRecent,
			};
		}
		const total = counters.success + counters.failure;
		const successRate = counters.success / total;
		const lifetimeState = classifyLifetimeDeliveryHealth(counters);
		const recentClassification = classifyRecentDeliveryHealth(counters.recentObservations, {
			nowMs: options.nowMs,
			maxAgeMs,
			windowSize: this.recentWindowSize,
		});
		return {
			state: recentClassification.state,
			lifetimeState,
			total,
			success: counters.success,
			failure: counters.failure,
			successRate,
			lastObservedAt: recentClassification.lastObservedAt,
			stale: recentClassification.stale,
			evidenceStatus: recentClassification.evidenceStatus,
			evidenceSource: 'broadcast',
			recent: recentClassification.recent,
		};
	}

	_globalAverage() {
		let totalDuration = 0;
		let totalSamples = 0;
		for (const counters of this.channelCounters.values()) {
			totalDuration += counters.totalDurationMs;
			totalSamples += counters.samples;
		}
		return totalSamples > 0
			? Number((totalDuration / totalSamples).toFixed(2))
			: null;
	}

	resetForTesting() {
		this.windowStartedAt = Date.now();
		this.channelCounters.clear();
	}
}

const deliveryMetricsService = new DeliveryMetricsService();

module.exports = {
	DeliveryMetricsService,
	deliveryMetricsService,
};
