'use strict';

const crypto = require('crypto');
const alertStorageService = require('../storage/AlertStorageService');
const { isFirestoreConfigured } = require('../storage/firestoreConfig');
const {
	chatSubscriptionService,
	parseEnvInt,
	readWithMetrics,
	stripUndefinedFieldsDeep,
} = require('./ChatSubscriptionService');
const { jobService } = require('../jobs/JobService');
const sentryService = require('../monitoring/SentryService');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');

const DEFAULT_SCHEDULER_INTERVAL_MS = 60000;
const MIN_SCHEDULER_INTERVAL_MS = 1000;
const MAX_SCHEDULER_INTERVAL_MS = 3600000;
const DEFAULT_BATCH_LIMIT = 25;
const MIN_BATCH_LIMIT = 1;
const MAX_BATCH_LIMIT = 100;
const DEFAULT_LEASE_MS = 120000;
const HEARTBEAT_DOC = 'workerHeartbeats/chat-subscription';
const LOCK_COLLECTION = 'chatSubscriptionSchedulerLocks';
const LOCK_DOC_ID = 'sweep';

function resolveBot(botOrGetter) {
	if (typeof botOrGetter === 'function') {
		return botOrGetter();
	}
	return botOrGetter || null;
}

class ChatSubscriptionSchedulerService {
	constructor(options = {}) {
		this.subscriptionService = options.subscriptionService || chatSubscriptionService;
		this.jobService = options.jobService || jobService;
		this.workerId = options.workerId || `${process.pid}-${crypto.randomUUID()}`;
		this.botGetter = options.botGetter || null;
		this.running = false;
		this.timer = null;
		this.activeSweepPromise = null;
		this.shutdownRequested = false;

		this.lastRunAt = null;
		this.lastRunDurationMs = null;
		this.lastRunScannedCount = 0;
		this.lastRunExecutedCount = 0;
		this.lastRunErrorCount = 0;
		this.nextSweepAt = null;
		this.leaseHeldSkipCount = 0;
	}

	isEnabled() {
		return process.env.ENABLE_CHAT_SUBSCRIPTION_SCHEDULER === 'true';
	}

	getWorkerRole() {
		const rawRole = (process.env.CHAT_SUBSCRIPTION_SCHEDULER_ROLE || 'web').toLowerCase().trim();
		if (rawRole === 'worker' || rawRole === 'disabled') {
			return rawRole;
		}
		return 'web';
	}

	getIntervalMs() {
		const runtime = getRuntimeConfig();
		const raw = runtime.CHAT_SUBSCRIPTION_SCHEDULER_INTERVAL_MS !== undefined
			? runtime.CHAT_SUBSCRIPTION_SCHEDULER_INTERVAL_MS
			: process.env.CHAT_SUBSCRIPTION_SCHEDULER_INTERVAL_MS;
		return parseEnvInt(raw, DEFAULT_SCHEDULER_INTERVAL_MS, MIN_SCHEDULER_INTERVAL_MS, MAX_SCHEDULER_INTERVAL_MS);
	}

	getBatchLimit() {
		const runtime = getRuntimeConfig();
		const raw = runtime.CHAT_SUBSCRIPTION_SCHEDULER_BATCH_LIMIT !== undefined
			? runtime.CHAT_SUBSCRIPTION_SCHEDULER_BATCH_LIMIT
			: process.env.CHAT_SUBSCRIPTION_SCHEDULER_BATCH_LIMIT;
		return parseEnvInt(raw, DEFAULT_BATCH_LIMIT, MIN_BATCH_LIMIT, MAX_BATCH_LIMIT);
	}

	getLeaseMs() {
		const runtime = getRuntimeConfig();
		const raw = runtime.CHAT_SUBSCRIPTION_SCHEDULER_LEASE_MS !== undefined
			? runtime.CHAT_SUBSCRIPTION_SCHEDULER_LEASE_MS
			: process.env.CHAT_SUBSCRIPTION_SCHEDULER_LEASE_MS;
		return parseEnvInt(raw, DEFAULT_LEASE_MS, 10000, 600000);
	}

	getStatus() {
		const enabled = this.isEnabled();
		const role = this.getWorkerRole();
		const baseMetrics = {
			lastRunAt: this.lastRunAt ? this.lastRunAt.toISOString() : null,
			lastRunDurationMs: this.lastRunDurationMs,
			lastRunScannedCount: this.lastRunScannedCount,
			lastRunExecutedCount: this.lastRunExecutedCount,
			lastRunErrorCount: this.lastRunErrorCount,
			nextSweepAt: this.nextSweepAt ? this.nextSweepAt.toISOString() : null,
			leaseHeldSkipCount: this.leaseHeldSkipCount,
		};

		if (role === 'disabled' || !enabled) {
			return {
				enabled,
				configured: true,
				ready: false,
				status: 'disabled',
				role,
				running: false,
				intervalMs: this.getIntervalMs(),
				batchLimit: this.getBatchLimit(),
				...baseMetrics,
			};
		}
		if (!this.running) {
			const delegatedToWorker = role === 'worker';
			return {
				enabled: true,
				configured: true,
				ready: delegatedToWorker,
				status: delegatedToWorker ? 'ready' : 'idle',
				role,
				running: false,
				intervalMs: this.getIntervalMs(),
				batchLimit: this.getBatchLimit(),
				...baseMetrics,
			};
		}
		return {
			enabled: true,
			configured: true,
			ready: true,
			status: this.activeSweepPromise ? 'sweeping' : 'running',
			role,
			running: true,
			intervalMs: this.getIntervalMs(),
			batchLimit: this.getBatchLimit(),
			...baseMetrics,
		};
	}

	async startWorker(options = {}) {
		if (this.running) {
			return false;
		}
		const role = this.getWorkerRole();
		if (!this.isEnabled() || role === 'disabled') {
			return false;
		}
		if (options.source === 'web' && role === 'worker') {
			return false;
		}
		if (options.source === 'worker' && role === 'web') {
			return false;
		}
		this.running = true;
		this.shutdownRequested = false;
		this._scheduleNextSweep();
		await this._persistHeartbeat();
		return true;
	}

	async stopWorker(options = {}) {
		const { drain = true, timeoutMs = 10000 } = options;
		if (!this.running && !this.activeSweepPromise) {
			return;
		}
		this.shutdownRequested = true;
		this.running = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.nextSweepAt = null;
		if (drain && this.activeSweepPromise) {
			const boundedMs = Math.max(100, Number(timeoutMs) || 10000);
			let drainTimer;
			try {
				await Promise.race([
					this.activeSweepPromise,
					new Promise((resolve) => {
						drainTimer = setTimeout(resolve, boundedMs);
						if (typeof drainTimer.unref === 'function') {
							drainTimer.unref();
						}
					}),
				]);
			} catch (_) {
				// ignore — the active sweep already logged its own error
			} finally {
				if (drainTimer) clearTimeout(drainTimer);
			}
		}
		await this._persistHeartbeat();
	}

	_scheduleNextSweep() {
		if (this.shutdownRequested || !this.running) {
			return;
		}
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		const interval = this.getIntervalMs();
		this.nextSweepAt = new Date(Date.now() + interval);
		this.timer = setTimeout(() => {
			this._runSweep().catch((error) => {
				console.error('[ChatSubscriptionScheduler] sweep failed:', error.message);
			});
		}, interval);
		// Allow the process to exit even if a sweep is pending.
		if (typeof this.timer.unref === 'function') {
			this.timer.unref();
		}
	}

	async _acquireSweepLease() {
		if (!isFirestoreConfigured()) {
			return { acquired: true, reason: 'no-firestore' };
		}
		try {
			const db = alertStorageService.getFirestore();
			if (!db || typeof db.runTransaction !== 'function') {
				return { acquired: true, reason: 'no-transaction' };
			}
			const lockRef = db.collection(LOCK_COLLECTION).doc(LOCK_DOC_ID);
			const nowMs = Date.now();
			const leaseMs = this.getLeaseMs();
			const acquired = await db.runTransaction(async (tx) => {
				const snap = await readWithMetrics(() => tx.get(lockRef));
				const data = snap.exists ? (snap.data() || {}) : null;
				const lockedUntilMs = data && data.lockedUntil && typeof data.lockedUntil.toDate === 'function'
					? data.lockedUntil.toDate().getTime()
					: (data && data.lockedUntil ? new Date(data.lockedUntil).getTime() : 0);
				if (data && data.ownerId !== this.workerId && lockedUntilMs > nowMs) {
					return false;
				}
				tx.set(lockRef, {
					ownerId: this.workerId,
					lockedUntil: new Date(nowMs + leaseMs),
					updatedAt: new Date(nowMs),
				}, { merge: true });
				return true;
			});
			return { acquired, reason: acquired ? 'acquired' : 'lease-held' };
		} catch (error) {
			// Fail-open so a transient Firestore lock error never halts subscriptions.
			console.warn('[ChatSubscriptionScheduler] Lease acquisition failed-open:', error.message);
			return { acquired: true, reason: 'fail-open' };
		}
	}

	async _renewSweepLease() {
		if (!isFirestoreConfigured()) {
			return true;
		}
		try {
			const db = alertStorageService.getFirestore();
			if (!db || typeof db.runTransaction !== 'function') {
				return true;
			}
			const lockRef = db.collection(LOCK_COLLECTION).doc(LOCK_DOC_ID);
			const nowMs = Date.now();
			const leaseMs = this.getLeaseMs();
			return await db.runTransaction(async (tx) => {
				const snap = await readWithMetrics(() => tx.get(lockRef));
				if (!snap.exists) {
					return false;
				}
				const data = snap.data() || {};
				if (data.ownerId !== this.workerId) {
					return false;
				}
				tx.set(lockRef, {
					ownerId: this.workerId,
					lockedUntil: new Date(nowMs + leaseMs),
					updatedAt: new Date(nowMs),
				}, { merge: true });
				return true;
			});
		} catch (error) {
			// Fail-open on transient Firestore errors; only proven ownership loss halts the sweep.
			console.warn('[ChatSubscriptionScheduler] Lease renewal failed-open:', error.message);
			return true;
		}
	}

	async _releaseSweepLease() {
		if (!isFirestoreConfigured()) {
			return;
		}
		try {
			const db = alertStorageService.getFirestore();
			if (!db || typeof db.runTransaction !== 'function') {
				return;
			}
			const lockRef = db.collection(LOCK_COLLECTION).doc(LOCK_DOC_ID);
			await db.runTransaction(async (tx) => {
				const snap = await readWithMetrics(() => tx.get(lockRef));
				if (!snap.exists) return;
				const data = snap.data() || {};
				if (data.ownerId === this.workerId) {
					tx.set(lockRef, { lockedUntil: new Date(0), updatedAt: new Date() }, { merge: true });
				}
			});
		} catch (error) {
			console.warn('[ChatSubscriptionScheduler] Lease release failed:', error.message);
		}
	}

	async sweep() {
		return this._runSweep();
	}

	async _runSweep() {
		if (this.shutdownRequested) {
			return;
		}
		if (this.activeSweepPromise) {
			return this.activeSweepPromise;
		}

		const startedAt = Date.now();
		let scanned = 0;
		let executed = 0;
		let errors = 0;
		let heldLease = false;

		const promise = (async () => {
			const lease = await this._acquireSweepLease();
			if (!lease.acquired) {
				this.leaseHeldSkipCount += 1;
				return;
			}
			heldLease = lease.reason === 'acquired';

			const candidates = await this._collectDueCandidates();
			scanned = candidates.length;
			for (const sub of candidates) {
				if (this.shutdownRequested) {
					break;
				}
				if (heldLease) {
					const renewed = await this._renewSweepLease();
					if (!renewed) {
						this.leaseHeldSkipCount += 1;
						break;
					}
				}
				try {
					const didExecute = await this._executeSubscription(sub);
					if (didExecute) {
						executed += 1;
					}
				} catch (error) {
					errors += 1;
					console.warn('[ChatSubscriptionScheduler] subscription execution failed:', error.message);
					try {
						sentryService.captureRuntimeError({
							channel: 'chat-subscription-scheduler',
							error,
							extra: { subscriptionId: sub.subscriptionId, chatId: sub.chatId, type: sub.type },
						});
					} catch (_) {
						// fail-open
					}
					// Advance nextRunAt on execution failure so a failing subscription
					// does not remain permanently pinned at the head of the batch.
					try {
						await this.subscriptionService.markRunResult({
							chatId: sub.chatId,
							subscriptionId: sub.subscriptionId,
							jobId: null,
							summary: `Error: ${error.message || 'execution failed'}`,
						});
					} catch (_) {
						// fail-open
					}
				}
			}
		})();

		this.activeSweepPromise = promise;
		try {
			await promise;
		} finally {
			if (heldLease) {
				await this._releaseSweepLease();
			}
			this.activeSweepPromise = null;
			this.lastRunAt = new Date();
			this.lastRunDurationMs = Date.now() - startedAt;
			this.lastRunScannedCount = scanned;
			this.lastRunExecutedCount = executed;
			this.lastRunErrorCount = errors;
			try {
				await this._persistHeartbeat();
			} catch (error) {
				console.warn('[ChatSubscriptionScheduler] heartbeat persist failed:', error.message);
			}
			this._scheduleNextSweep();
		}
	}

	async _collectDueCandidates() {
		const all = await this.subscriptionService.listSubscriptions({ limit: 1000 });
		const now = Date.now();
		const limit = this.getBatchLimit();
		return all
			.filter((sub) => {
				if (!sub || !sub.nextRunAt) return false;
				const next = new Date(sub.nextRunAt).getTime();
				return Number.isFinite(next) && next <= now;
			})
			.slice(0, limit);
	}

	async _executeSubscription(sub) {
		const bot = resolveBot(this.botGetter);
		const params = sub.params || {};
		const basePayload = {
			...(params.exchange ? { exchange: params.exchange } : {}),
			...(params.timeframe ? { timeframe: params.timeframe } : {}),
		};
		let jobType;
		if (sub.type === 'scanner') {
			jobType = 'market-scanner';
			Object.assign(basePayload, {
				scans: params.scans || ['top_gainers', 'top_losers', 'volume_breakout_scanner'],
			});
		} else if (sub.type === 'analysis') {
			jobType = 'expanded-analysis';
			Object.assign(basePayload, {
				symbols: params.symbols || [],
			});
		} else {
			throw new Error(`unsupported subscription type: ${sub.type}`);
		}

		const enqueueJob = () => this.jobService.createJob(jobType, {
			...basePayload,
			channels: ['telegram'],
			telegramChatId: sub.chatId,
			requestedBy: 'chat-subscription',
			subscriptionId: sub.subscriptionId,
		}, bot);

		let result;
		if (this.subscriptionService && typeof this.subscriptionService.runIfActive === 'function') {
			const guarded = await this.subscriptionService.runIfActive(
				{ chatId: sub.chatId, subscriptionId: sub.subscriptionId },
				enqueueJob,
			);
			if (!guarded || guarded.skipped) {
				return false;
			}
			result = guarded.result;
		} else {
			result = await enqueueJob();
		}

		const summary = `Job ${result.jobId} (${jobType}) for chat ${sub.chatId} via subscription ${sub.subscriptionId}`;
		await this.subscriptionService.markRunResult({
			chatId: sub.chatId,
			subscriptionId: sub.subscriptionId,
			jobId: result.jobId,
			summary,
		});
		return true;
	}

	async _persistHeartbeat() {
		if (!isFirestoreConfigured()) {
			return;
		}
		const role = this.getWorkerRole();
		const status = this.getStatus();
		const payload = stripUndefinedFieldsDeep({
			lastRunAt: this.lastRunAt || null,
			lastRunDurationMs: this.lastRunDurationMs,
			lastRunScannedCount: this.lastRunScannedCount,
			lastRunExecutedCount: this.lastRunExecutedCount,
			lastRunErrorCount: this.lastRunErrorCount,
			ready: status.ready,
			status: status.status,
			role,
			workerId: this.workerId,
			updatedAt: new Date(),
		});
		try {
			const db = alertStorageService.getFirestore();
			if (!db) {
				return;
			}
			const doc = db.doc(HEARTBEAT_DOC);
			await doc.set(payload, { merge: true });
		} catch (error) {
			console.warn('[ChatSubscriptionScheduler] heartbeat persist failed:', error.message);
		}
	}
}

const chatSubscriptionSchedulerService = new ChatSubscriptionSchedulerService();

module.exports = {
	ChatSubscriptionSchedulerService,
	chatSubscriptionSchedulerService,
	HEARTBEAT_DOC,
	LOCK_COLLECTION,
	LOCK_DOC_ID,
};
