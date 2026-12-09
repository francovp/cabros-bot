'use strict';

const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');

const QUEUE_NAME = 'tradingview-jobs';
const JOB_NAME = 'tradingview-job';
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS = 30000;
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;

function getPositiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		return fallback;
	}

	return Math.min(parsed, max);
}

function isQueueExecutionEnabled() {
	return process.env.JOB_EXECUTION_MODE === 'render-worker';
}

function isBrokerConfigured() {
	return typeof process.env.REDIS_URL === 'string' && process.env.REDIS_URL.trim().length > 0;
}

function withTimeout(promise, timeoutMs) {
	let timer;
	const timeout = new Promise((_resolve, reject) => {
		timer = setTimeout(() => {
			const error = new Error('The job queue broker probe timed out.');
			error.code = 'JOB_QUEUE_PROBE_TIMEOUT';
			reject(error);
		}, timeoutMs);
		if (typeof timer.unref === 'function') {
			timer.unref();
		}
	});

	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class JobQueueUnavailableError extends Error {
	constructor(message = 'The asynchronous job queue is unavailable.') {
		super(message);
		this.name = 'JobQueueUnavailableError';
		this.code = 'JOB_QUEUE_UNAVAILABLE';
		this.statusCode = 503;
	}
}

class JobQueueAcceptanceUnknownError extends JobQueueUnavailableError {
	constructor(cause) {
		super('The queue acceptance state could not be determined.');
		this.name = 'JobQueueAcceptanceUnknownError';
		this.code = 'JOB_QUEUE_ACCEPTANCE_UNKNOWN';
		this.cause = cause;
	}
}

class JobQueue {
	constructor({ QueueClass, WorkerClass, RedisClass } = {}) {
		this.QueueClass = QueueClass;
		this.WorkerClass = WorkerClass;
		this.RedisClass = RedisClass;
		this.queue = null;
		this.queueConnection = null;
		this.worker = null;
		this.workerConnections = new Map();
		this.pendingFailureHandlers = new Set();
		this.queueReady = false;
		this.accepting = true;
		this.readyPromise = null;
		// reachable is null until a probe has actually run, which is deliberately
		// distinct from false: an unprobed queue has no evidence either way, and
		// collapsing the two would let a dead broker read as an unstarted one.
		this.brokerProbe = {
			reachable: null,
			lastProbeAt: null,
			lastErrorCode: null,
		};
		this.probePromise = null;
		this.metrics = {
			enqueued: 0,
			claimed: 0,
			completed: 0,
			failed: 0,
			lastErrorCode: null,
			lastEnqueuedAt: null,
		};
	}

	isEnabled() {
		return isQueueExecutionEnabled();
	}

	isConfigured() {
		return isBrokerConfigured();
	}

	async enqueue(jobId) {
		if (!this.isEnabled()) {
			return { queued: false, mode: 'local' };
		}

		this._assertAvailable();
		if (typeof jobId !== 'string' || !jobId) {
			throw new JobQueueUnavailableError('A jobId is required to enqueue an asynchronous job.');
		}

		try {
			const queue = await this._getQueue();
			const config = getRuntimeConfig();
			await queue.add(
				JOB_NAME,
				{ jobId },
				{
					jobId,
					attempts: getPositiveInteger(config.JOB_QUEUE_ATTEMPTS ?? process.env.JOB_QUEUE_ATTEMPTS, DEFAULT_ATTEMPTS, 50),
					backoff: {
						type: 'exponential',
						delay: getPositiveInteger(config.JOB_QUEUE_BACKOFF_MS ?? process.env.JOB_QUEUE_BACKOFF_MS, DEFAULT_BACKOFF_MS, 300000),
					},
					removeOnComplete: { count: 1000 },
					removeOnFail: { count: 1000 },
				},
			);
			this.metrics.enqueued += 1;
			this.metrics.lastEnqueuedAt = new Date().toISOString();
			return { queued: true, jobId };
		} catch (error) {
			this._recordError(error);
			if (typeof this.queue?.getJob === 'function') {
				try {
					if (await this.queue.getJob(jobId)) {
						this.metrics.enqueued += 1;
						this.metrics.lastEnqueuedAt = new Date().toISOString();
						return { queued: true, jobId };
					}
				} catch (reconciliationError) {
					this._recordError(reconciliationError);
					throw new JobQueueAcceptanceUnknownError(reconciliationError);
				}
			}
			throw new JobQueueUnavailableError();
		}
	}

	async retryFailed(jobId) {
		if (!this.isEnabled()) {
			return false;
		}

		this._assertAvailable();
		if (typeof jobId !== 'string' || !jobId) {
			throw new JobQueueUnavailableError('A jobId is required to retry an asynchronous job.');
		}

		const queue = await this._getQueue();
		if (typeof queue.getJob !== 'function') {
			return false;
		}

		const job = await queue.getJob(jobId);
		if (!job || typeof job.getState !== 'function' || typeof job.retry !== 'function') {
			return false;
		}

		if (await job.getState() !== 'failed') {
			return false;
		}

		await job.retry('failed');
		this.metrics.enqueued += 1;
		this.metrics.lastEnqueuedAt = new Date().toISOString();
		return true;
	}

	createWorker(processor, { onFailed } = {}) {
		this._assertAvailable();
		if (typeof processor !== 'function') {
			throw new TypeError('A queue worker processor is required.');
		}

		const Worker = this.WorkerClass || require('bullmq').Worker;
		const connection = this._createRedisConnection(true);
		const worker = new Worker(
			QUEUE_NAME,
			async (job) => {
				const jobId = job && job.data && job.data.jobId;
				if (typeof jobId !== 'string' || !jobId) {
					const error = new Error('Queue job is missing its jobId.');
					error.code = 'INVALID_QUEUE_PAYLOAD';
					throw error;
				}

				this.metrics.claimed += 1;
				const result = await processor(jobId, job);
				this.metrics.completed += 1;
				return result;
			},
			{
				connection,
				concurrency: getPositiveInteger(getRuntimeConfig().JOB_QUEUE_CONCURRENCY ?? process.env.JOB_QUEUE_CONCURRENCY, DEFAULT_CONCURRENCY, 100),
			},
		);

		if (typeof worker.on === 'function') {
			worker.on('failed', (job, error) => {
				this.metrics.failed += 1;
				if (typeof onFailed === 'function') {
					const failurePromise = Promise.resolve()
						.then(() => onFailed(job, error))
						.catch((failure) => {
							console.warn('[JobQueue] Failed to release a queue claim:', failure.message);
						});
					this.pendingFailureHandlers.add(failurePromise);
					failurePromise.then(() => this.pendingFailureHandlers.delete(failurePromise));
				}
			});
			worker.on('error', (error) => this._recordError(error));
		}

		this.worker = worker;
		this.workerConnections.set(worker, connection);
		return worker;
	}

	async closeWorker(worker = this.worker) {
		this.accepting = false;
		if (!worker) {
			return;
		}

		try {
			if (typeof worker.close === 'function') {
				await worker.close();
			}
		} finally {
			while (this.pendingFailureHandlers.size > 0) {
				await Promise.all([...this.pendingFailureHandlers]);
			}
			await this._closeConnection(this.workerConnections.get(worker));
			this.workerConnections.delete(worker);
			if (this.worker === worker) {
				this.worker = null;
			}
		}
	}

	async close() {
		await this.closeWorker();
		if (this.queue && typeof this.queue.close === 'function') {
			await this.queue.close();
		}
		await this._closeConnection(this.queueConnection);
		this.queue = null;
		this.queueConnection = null;
		this.queueReady = false;
		this.readyPromise = null;
		this.brokerProbe = { reachable: null, lastProbeAt: null, lastErrorCode: null };
		this.probePromise = null;
		this.backlogService = null;
	}

	setBacklogService(backlogService) {
		this.backlogService = backlogService;
	}

	async getJobCounts() {
		if (!this.isEnabled() || !this.isConfigured()) {
			return { waiting: 0, delayed: 0, failed: 0, active: 0, paused: 0 };
		}

		try {
			const queue = await this._getQueue();
			if (typeof queue.getJobCounts === 'function') {
				const counts = await queue.getJobCounts('waiting', 'delayed', 'failed', 'active', 'paused');
				return {
					waiting: counts?.waiting || 0,
					delayed: counts?.delayed || 0,
					failed: counts?.failed || 0,
					active: counts?.active || 0,
					paused: counts?.paused || 0,
				};
			}
		} catch (error) {
			this._recordError(error);
		}

		return { waiting: 0, delayed: 0, failed: 0, active: 0, paused: 0 };
	}

	async probeBrokerReadiness() {
		if (!this.isEnabled() || !this.isConfigured()) {
			return { reachable: false, skipped: true };
		}

		if (this.probePromise) {
			return this.probePromise;
		}

		const probe = (async () => {
			const timeoutMs = getPositiveInteger(
				getRuntimeConfig().JOB_QUEUE_PROBE_TIMEOUT_MS ?? process.env.JOB_QUEUE_PROBE_TIMEOUT_MS,
				DEFAULT_PROBE_TIMEOUT_MS,
				120000,
			);
			try {
				await withTimeout(this._getQueue(), timeoutMs);
				this._markBrokerReachable();
				return { reachable: true };
			} catch (error) {
				this._recordError(error);
				this.brokerProbe = {
					reachable: false,
					lastProbeAt: new Date().toISOString(),
					lastErrorCode: this.metrics.lastErrorCode,
				};
				return { reachable: false, errorCode: this.metrics.lastErrorCode };
			} finally {
				this.probePromise = null;
			}
		})();

		this.probePromise = probe;
		return probe;
	}

	_markBrokerReachable() {
		// Any successful connect is authoritative, not just the boot-time probe.
		// probeBrokerReadiness() runs exactly once (index.js bootstrap), so without
		// this a broker that merely blipped during deploy stayed 'unreachable' for
		// the process lifetime even after JobBacklogService's periodic
		// getJobCounts() re-proved the same connectivity -- and the cutover runbook
		// tells operators to roll back to `local` on 'unreachable'. Because
		// queueReady is only set on the same branch as this call, it also keeps
		// `ready: true` from ever being published beside `status: 'unreachable'`.
		if (this.brokerProbe.reachable === true) {
			return;
		}
		this.brokerProbe = {
			reachable: true,
			lastProbeAt: new Date().toISOString(),
			lastErrorCode: null,
		};
	}

	getStatus(backlog = null) {
		const mode = process.env.JOB_EXECUTION_MODE || 'local';
		const enabled = this.isEnabled();
		const configured = this.isConfigured();
		// Stays null unless the broker is actually expected to be probed, so a
		// disabled or unconfigured queue never claims a broker verdict it has no
		// evidence for.
		const brokerReachable = enabled && configured ? this.brokerProbe.reachable : null;
		let status = 'disabled';
		if (enabled) {
			if (!configured) {
				status = 'misconfigured';
			} else if (this.brokerProbe.reachable === false) {
				status = 'unreachable';
			} else {
				status = this.queueReady ? 'ready' : 'not_started';
			}
		}

		let resolvedBacklog = backlog;
		if (!resolvedBacklog) {
			try {
				const service = this.backlogService || require('./JobBacklogService').jobBacklogService;
				if (service && typeof service.getStatus === 'function') {
					resolvedBacklog = service.getStatus();
				}
			} catch (error) {
				// fail-open
			}
		}

		return {
			mode,
			enabled,
			configured,
			ready: enabled && this.queueReady,
			status,
			queueName: QUEUE_NAME,
			// Proven broker connectivity from an actual probe, as opposed to
			// `configured`, which only string-checks REDIS_URL.
			brokerReachable,
			lastBrokerProbeAt: this.brokerProbe.lastProbeAt,
			lastBrokerProbeErrorCode: this.brokerProbe.lastErrorCode,
			enqueued: this.metrics.enqueued,
			claimed: this.metrics.claimed,
			completed: this.metrics.completed,
			failed: this.metrics.failed,
			lastErrorCode: this.metrics.lastErrorCode,
			lastEnqueuedAt: this.metrics.lastEnqueuedAt,
			waitingCount: resolvedBacklog?.waitingCount ?? 0,
			delayedCount: resolvedBacklog?.delayedCount ?? 0,
			failedCount: resolvedBacklog?.failedCount ?? 0,
			activeCount: resolvedBacklog?.activeCount ?? 0,
			// Null when the durable depth is unknown rather than zero, so a reader
			// can tell an unreadable backlog from an empty one.
			// Default to 0 only when the field is ABSENT (no backlog service ran). An
			// explicit null means the last sweep could not observe durable state, and
			// `?? 0` would collapse that unknown into an apparently empty backlog
			// published next to durableProbeSucceeded: false.
			durableQueuedCount: resolvedBacklog?.durableQueuedCount === undefined
				? 0
				: resolvedBacklog.durableQueuedCount,
			// True when the bounded durable scan hit its page cap.
			durableQueuedTruncated: resolvedBacklog?.durableQueuedTruncated ?? false,
			// True when the durable scan resumed from a rotation cursor, so it saw
			// only part of the collection and the depth and age are lower bounds.
			durableScanRotated: resolvedBacklog?.durableScanRotated ?? false,
			// True when this sweep closed a rotation cycle, so the buffered windows
			// and the tail together tile the whole collection. Part of the documented
			// status payload, so it is projected rather than dropped.
			durableCycleComplete: resolvedBacklog?.durableCycleComplete ?? false,
			// False when the last sweep could not observe durable state.
			durableProbeSucceeded: resolvedBacklog?.durableProbeSucceeded ?? null,
			oldestQueuedAgeMs: resolvedBacklog?.oldestQueuedAgeMs ?? null,
			// Surfaces ENABLE_JOB_BACKLOG_MONITOR so a disabled monitor is not read
			// as a running monitor observing an empty queue.
			backlogMonitorEnabled: resolvedBacklog?.enabled ?? null,
			backlogMonitorRunning: resolvedBacklog?.running ?? false,
			backlogAlert: resolvedBacklog?.backlogAlert ?? {
				active: false,
				// Mirrors JobBacklogService.DEFAULT_ALERT_THRESHOLD_MS, inlined
				// rather than imported because the two modules already reference each
				// other lazily to avoid a require cycle (see the backlogService lookup
				// below and the jobQueue getter in JobBacklogService). Keep the two
				// values in sync.
				thresholdMs: 900000,
				pagedAt: null,
				lastRecoveryAt: null,
				isLeaseHolder: false,
			},
		};
	}

	_assertAvailable() {
		if (!this.isEnabled() || !this.isConfigured() || !this.accepting) {
			throw new JobQueueUnavailableError(
				!this.accepting
					? 'The asynchronous job queue is shutting down.'
					: 'JOB_EXECUTION_MODE=render-worker requires REDIS_URL.',
			);
		}
	}

	async _getQueue() {
		if (this.queue) {
			if (this.readyPromise) {
				await this.readyPromise;
			}
			return this.queue;
		}

		const Queue = this.QueueClass || require('bullmq').Queue;
		this.queueConnection = this._createRedisConnection(false);
		this.queue = new Queue(QUEUE_NAME, { connection: this.queueConnection });
		if (typeof this.queue.on === 'function') {
			this.queue.on('error', (error) => this._recordError(error));
		}

		this.readyPromise = typeof this.queue.waitUntilReady === 'function'
			? this.queue.waitUntilReady()
			: Promise.resolve();

		try {
			await this.readyPromise;
			this.queueReady = true;
			this._markBrokerReachable();
			return this.queue;
		} catch (error) {
			this._recordError(error);
			const failedQueue = this.queue;
			const failedConnection = this.queueConnection;
			this.queue = null;
			this.queueConnection = null;
			this.queueReady = false;
			this.readyPromise = null;
			try {
				if (failedQueue && typeof failedQueue.close === 'function') {
					await failedQueue.close();
				}
			} catch (closeError) {
				this._recordError(closeError);
			}
			await this._closeConnection(failedConnection);
			throw new JobQueueUnavailableError();
		}
	}

	_createRedisConnection(forWorker) {
		const Redis = this.RedisClass || require('ioredis');
		return new Redis(process.env.REDIS_URL, {
			connectTimeout: getPositiveInteger(
				getRuntimeConfig().JOB_QUEUE_CONNECT_TIMEOUT_MS ?? process.env.JOB_QUEUE_CONNECT_TIMEOUT_MS,
				5000,
				60000,
			),
			lazyConnect: true,
			maxRetriesPerRequest: forWorker ? null : 1,
		});
	}

	_recordError(error) {
		this.metrics.lastErrorCode = error && error.code ? error.code : 'JOB_QUEUE_ERROR';
	}

	async _closeConnection(connection) {
		if (!connection) {
			return;
		}

		try {
			if (typeof connection.quit === 'function') {
				await connection.quit();
			} else if (typeof connection.disconnect === 'function') {
				connection.disconnect();
			}
		} catch (error) {
			if (typeof connection.disconnect === 'function') {
				connection.disconnect();
			}
		}
	}
}

const jobQueue = new JobQueue();

module.exports = {
	JobQueue,
	JobQueueUnavailableError,
	JobQueueAcceptanceUnknownError,
	QUEUE_NAME,
	JOB_NAME,
	isQueueExecutionEnabled,
	jobQueue,
};
