'use strict';

const { JobBacklogService } = require('../../src/services/jobs/JobBacklogService');
const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');

describe('JobBacklogService', () => {
	const savedEnv = process.env;

	afterEach(() => {
		process.env = savedEnv;
		jest.clearAllMocks();
	});

	it('returns default status when uninitialized', () => {
		const service = new JobBacklogService();
		const status = service.getStatus();

		expect(status).toEqual({
			enabled: true,
			running: false,
			waitingCount: 0,
			delayedCount: 0,
			failedCount: 0,
			activeCount: 0,
			durableQueuedCount: 0,
			durableQueuedTruncated: false,
			durableScanRotated: false,
			durableCycleComplete: false,
			durableProbeSucceeded: null,
			oldestQueuedAgeMs: null,
			oldestCreatedAt: null,
			lastProbedAt: null,
			backlogAlert: {
				active: false,
				thresholdMs: 900000,
				pagedAt: null,
				lastRecoveryAt: null,
				isLeaseHolder: false,
			},
		});
	});

	it('probes memory repository when in local mode', async () => {
		const now = Date.now();
		const repository = {
			isConfigured: jest.fn(() => false),
			getMemoryBacklogDepth: jest.fn(() => ({
				durableQueuedCount: 2,
				oldestQueuedAgeMs: 120000,
				oldestCreatedAt: new Date(now - 120000).toISOString(),
			})),
		};

		const service = new JobBacklogService({ repository });
		const status = await service.probe(now);

		expect(repository.getMemoryBacklogDepth).toHaveBeenCalledWith(now);
		expect(status.durableQueuedCount).toBe(2);
		expect(status.oldestQueuedAgeMs).toBe(120000);
		expect(status.waitingCount).toBe(0);
		expect(status.backlogAlert.active).toBe(false);
	});

	it('probes BullMQ queue counts and Firestore backlog depth in render-worker mode', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			REDIS_URL: 'redis://localhost:6379',
		};

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 5,
				oldestQueuedAgeMs: 300000,
				oldestCreatedAt: new Date(now - 300000).toISOString(),
			}),
		};

		const queue = {
			getJobCounts: jest.fn().mockResolvedValue({
				waiting: 4,
				delayed: 1,
				failed: 0,
				active: 0,
				paused: 0,
			}),
		};

		const service = new JobBacklogService({ repository, queue });
		const status = await service.probe(now);

		expect(queue.getJobCounts).toHaveBeenCalled();
		expect(repository.getBacklogDepth).toHaveBeenCalledWith({ maxScan: 100, now });
		expect(status.waitingCount).toBe(4);
		expect(status.delayedCount).toBe(1);
		expect(status.durableQueuedCount).toBe(5);
		expect(status.oldestQueuedAgeMs).toBe(300000);
	});

	it('pages operators via Telegram when backlog age exceeds threshold', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000', // 10 minutes
			JOB_BACKLOG_PAGE_COOLDOWN_MS: '900000', // 15 minutes
		};

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 3,
				oldestQueuedAgeMs: 700000, // 11.6 minutes > 10m threshold
				oldestCreatedAt: new Date(now - 700000).toISOString(),
			}),
		};

		const queue = {
			getJobCounts: jest.fn().mockResolvedValue({
				waiting: 3,
				delayed: 0,
				failed: 0,
				active: 0,
			}),
		};

		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const botGetter = () => ({
			telegram: { sendMessage },
		});

		const service = new JobBacklogService({ repository, queue, botGetter });
		const status = await service.probe(now);

		expect(status.backlogAlert.active).toBe(true);
		expect(status.backlogAlert.pagedAt).toBe(new Date(now).toISOString());
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(sendMessage).toHaveBeenCalledWith(
			'admin-12345',
			expect.stringContaining('Job Backlog Alert'),
			expect.objectContaining({ parse_mode: 'MarkdownV2' }),
		);
	});

	it('deduplicates operator pages within cooldown window', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000', // 10 minutes
			JOB_BACKLOG_PAGE_COOLDOWN_MS: '900000', // 15 minutes
		};

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 3,
				oldestQueuedAgeMs: 700000,
				oldestCreatedAt: new Date(now - 700000).toISOString(),
			}),
		};

		const queue = {
			getJobCounts: jest.fn().mockResolvedValue({
				waiting: 3,
				delayed: 0,
				failed: 0,
				active: 0,
			}),
		};

		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const botGetter = () => ({
			telegram: { sendMessage },
		});

		const service = new JobBacklogService({ repository, queue, botGetter });

		// First probe: sends alert
		await service.probe(now);
		expect(sendMessage).toHaveBeenCalledTimes(1);

		// Second probe (5 mins later, within 15 min cooldown): no duplicate page
		await service.probe(now + 300000);
		expect(sendMessage).toHaveBeenCalledTimes(1);

		// Third probe (16 mins later, cooldown expired): sends repeat alert
		await service.probe(now + 960000);
		expect(sendMessage).toHaveBeenCalledTimes(2);
	});

	it('sends recovery notification when backlog clears after an active alert', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
			JOB_BACKLOG_PAGE_COOLDOWN_MS: '900000',
		};

		let currentAgeMs = 700000;
		let currentDurable = 3;

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: currentDurable,
				oldestQueuedAgeMs: currentAgeMs,
				oldestCreatedAt: currentAgeMs ? new Date(now - currentAgeMs).toISOString() : null,
			})),
		};

		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({
				waiting: currentDurable,
				delayed: 0,
				failed: 0,
				active: 0,
			})),
		};

		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const botGetter = () => ({
			telegram: { sendMessage },
		});

		const service = new JobBacklogService({ repository, queue, botGetter });

		// Probe 1: Alert triggered
		await service.probe(now);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(service.getStatus().backlogAlert.active).toBe(true);

		// Backlog clears
		currentAgeMs = null;
		currentDurable = 0;

		// Probe 2: Recovery notification sent
		await service.probe(now + 60000);
		expect(sendMessage).toHaveBeenCalledTimes(2);
		expect(sendMessage).toHaveBeenLastCalledWith(
			'admin-12345',
			expect.stringContaining('Job Backlog Cleared'),
			expect.objectContaining({ parse_mode: 'MarkdownV2' }),
		);
		expect(service.getStatus().backlogAlert.active).toBe(false);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).toBe(new Date(now + 60000).toISOString());
	});

	it('does not send a false recovery page when a probe fails transiently after an active alert', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
			JOB_BACKLOG_PAGE_COOLDOWN_MS: '900000',
		};

		let probeShouldFail = false;

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => (probeShouldFail
				? Promise.reject(new Error('firestore blip'))
				: Promise.resolve({
					durableQueuedCount: 3,
					oldestQueuedAgeMs: 700000,
					oldestCreatedAt: new Date(now - 700000).toISOString(),
				}))),
		};

		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 3, delayed: 0, failed: 0, active: 0 })),
		};

		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const service = new JobBacklogService({ repository, queue, botGetter: () => ({ telegram: { sendMessage } }) });

		await service.probe(now);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(service.getStatus().backlogAlert.active).toBe(true);

		// Transient probe failure must NOT be read as "backlog drained".
		probeShouldFail = true;
		await service.probe(now + 60000);

		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(sendMessage).not.toHaveBeenLastCalledWith(
			expect.anything(),
			expect.stringContaining('Job Backlog Cleared'),
			expect.anything(),
		);
		expect(service.getStatus().backlogAlert.active).toBe(true);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).toBeNull();

		// Once the probe recovers, the alert is still latched — no re-page inside cooldown.
		probeShouldFail = false;
		await service.probe(now + 120000);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(service.getStatus().backlogAlert.active).toBe(true);
	});

	it('keeps the alert active and retries the all-clear when the recovery send reports an unsuccessful delivery', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
			JOB_BACKLOG_PAGE_COOLDOWN_MS: '900000',
		};

		let currentAgeMs = 700000;
		let currentDurable = 3;
		let recoveryShouldSucceed = true;

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: currentDurable,
				oldestQueuedAgeMs: currentAgeMs,
				oldestCreatedAt: currentAgeMs ? new Date(now - currentAgeMs).toISOString() : null,
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({
				waiting: currentDurable, delayed: 0, failed: 0, active: 0,
			})),
		};

		const sendMessage = jest.fn()
			.mockResolvedValueOnce({ message_id: 1 })
			// First recovery attempt resolves { success: false } rather than rejecting.
			.mockResolvedValueOnce({ success: false })
			.mockResolvedValueOnce({ message_id: 3 });

		const service = new JobBacklogService({ repository, queue, botGetter: () => ({ telegram: { sendMessage } }) });

		await service.probe(now);
		expect(service.getStatus().backlogAlert.active).toBe(true);

		// Backlog drains, but the recovery notification fails to deliver.
		currentAgeMs = null;
		currentDurable = 0;
		recoveryShouldSucceed = false;
		await service.probe(now + 60000);

		// The latch must survive: clearing it would strand the incident silently.
		expect(service.getStatus().backlogAlert.active).toBe(true);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).toBeNull();

		// The next probe retries the all-clear and only then clears the latch.
		recoveryShouldSucceed = true;
		await service.probe(now + 120000);
		expect(sendMessage).toHaveBeenCalledTimes(3);
		expect(service.getStatus().backlogAlert.active).toBe(false);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).not.toBeNull();
	});

	it('pages when only the admin chat is configured and the broadcast channel is disabled', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			// No TELEGRAM_CHAT_ID: the broadcast channel is legitimately disabled.
			TELEGRAM_CHAT_ID: '',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
		};

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 5,
				oldestQueuedAgeMs: 700000,
				oldestCreatedAt: new Date(now - 700000).toISOString(),
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 5, delayed: 0, failed: 0, active: 0 })),
		};

		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		// isEnabled() is false (no broadcast chat), but admin delivery is eligible.
		const telegramService = {
			isEnabled: () => false,
			isAdminDeliveryEligible: () => true,
			send: sendMessage,
		};

		const service = new JobBacklogService({
			repository,
			queue,
			telegramServiceGetter: () => telegramService,
		});

		await service.probe(now);

		expect(sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				telegramChatId: 'admin-12345',
				text: expect.stringContaining('Job Backlog Alert'),
			}),
		);
		expect(service.getStatus().backlogAlert.active).toBe(true);
	});

	it('bounds a hung broker probe so backlog reporting keeps running fail-open', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			JOB_BACKLOG_PROBE_TIMEOUT_MS: '1000',
		};

		// Simulates a half-open broker connection: getJobCounts() never settles.
		const queue = {
			getJobCounts: jest.fn(() => new Promise(() => {})),
		};
		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 2,
				oldestQueuedAgeMs: 120000,
				oldestCreatedAt: new Date(now - 120000).toISOString(),
			})),
		};

		const service = new JobBacklogService({ repository, queue });
		const started = Date.now();
		const status = await service.probe(now);
		const elapsed = Date.now() - started;

		// The probe returns within its deadline instead of hanging forever.
		expect(elapsed).toBeLessThan(5000);
		expect(status.waitingCount).toBe(0);
		// The broker slot is wedged, but the durable slot is independent, so depth
		// is still reported from Firestore.
		expect(status.durableQueuedCount).toBe(2);
		expect(status.oldestQueuedAgeMs).toBe(120000);
	});

	it('reports backlogMonitorEnabled false so a disabled monitor is distinguishable from a healthy queue', () => {
		const saved = process.env.ENABLE_JOB_BACKLOG_MONITOR;
		process.env = { ...savedEnv, ENABLE_JOB_BACKLOG_MONITOR: 'false' };
		try {
			const service = new JobBacklogService();
			const status = service.getStatus();
			expect(status.enabled).toBe(false);
			expect(status.durableQueuedCount).toBe(0);
		} finally {
			if (saved === undefined) delete process.env.ENABLE_JOB_BACKLOG_MONITOR;
			else process.env.ENABLE_JOB_BACKLOG_MONITOR = saved;
		}
	});

	it('treats a durable probe that fell back to memory as indeterminate, not drained', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
		};

		// getBacklogDepth() swallows its Firestore error and returns an empty
		// memory result, flagged via probeFailed. A web replica's process-local
		// map is empty, so this must not read as "backlog drained".
		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
				source: 'firestore-error',
				probeFailed: true,
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 0, delayed: 0, failed: 0, active: 0 })),
		};
		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const service = new JobBacklogService({ repository, queue, botGetter: () => ({ telegram: { sendMessage } }) });

		await service.probe(now);

		expect(service.getStatus().backlogAlert.active).toBe(false);
		expect(sendMessage).not.toHaveBeenCalled();
		expect(service.getStatus().backlogAlert.lastRecoveryAt).toBeNull();
	});

	it('does not stack a new probe on top of a timed-out one that is still outstanding', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			JOB_BACKLOG_PROBE_TIMEOUT_MS: '1000',
		};

		const getJobCounts = jest.fn(() => new Promise(() => {}));
		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
			})),
		};
		const service = new JobBacklogService({ repository, queue: { getJobCounts } });

		await service.probe(now);
		// The broker call timed out but is still pending internally.
		expect(getJobCounts).toHaveBeenCalledTimes(1);
		expect(service.outstandingProbes.broker.size).toBe(1);

		await service.probe(now + 60000);
		// The second sweep must not open a second connection for the same work.
		expect(getJobCounts).toHaveBeenCalledTimes(1);
	});

	it('keeps the durable probe observable while the broker call is still outstanding', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			JOB_BACKLOG_PROBE_TIMEOUT_MS: '1000',
		};

		const queue = { getJobCounts: jest.fn(() => new Promise(() => {})) };
		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 7,
				oldestQueuedAgeMs: 900000,
				oldestCreatedAt: new Date(now - 900000).toISOString(),
			})),
		};
		const service = new JobBacklogService({ repository, queue });

		const status = await service.probe(now);

		// The broker is wedged, but backlog depth is still reported from Firestore.
		expect(getBacklogCalls()).toBe(1);
		expect(status.durableQueuedCount).toBe(7);
		expect(status.oldestQueuedAgeMs).toBe(900000);
		expect(status.waitingCount).toBe(0);

		function getBacklogCalls() {
			return repository.getBacklogDepth.mock.calls.length;
		}
	});

	it('keeps a skipped durable probe indeterminate so it cannot clear an active alert', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
			JOB_BACKLOG_PROBE_TIMEOUT_MS: '1000',
		};

		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const healthyRepository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 3,
				oldestQueuedAgeMs: 700000,
				oldestCreatedAt: new Date(now - 700000).toISOString(),
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 3, delayed: 0, failed: 0, active: 0 })),
		};
		const service = new JobBacklogService({ repository: healthyRepository, queue, botGetter: () => ({ telegram: { sendMessage } }) });

		// Establish a latched alert from a healthy probe.
		await service.probe(now);
		expect(service.getStatus().backlogAlert.active).toBe(true);
		expect(sendMessage).toHaveBeenCalledTimes(1);

		// The broker now hangs and stays outstanding, so the durable read is skipped.
		// A skipped probe produced no result and must stay indeterminate -- it is
		// unknown, not drained.
		queue.getJobCounts = jest.fn(() => new Promise(() => {}));
		await service.probe(now + 60000);

		expect(service.getStatus().backlogAlert.active).toBe(true);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).toBeNull();
		expect(sendMessage).toHaveBeenCalledTimes(1);
	});

	it('exposes durableQueuedTruncated so a bounded scan is not read as a complete depth', async () => {
		const now = Date.now();
		process.env = { ...savedEnv, JOB_EXECUTION_MODE: 'render-worker' };

		// Drive the real projection path: the repository reports that the scan hit
		// its page cap, and getStatus() must surface that rather than defaulting to
		// false. Seeding lastProbe directly would bypass the naming this covers.
		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 500,
				oldestQueuedAgeMs: 900000,
				oldestCreatedAt: new Date(now - 900000).toISOString(),
				truncated: true,
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 0, delayed: 0, failed: 0, active: 0 })),
		};
		const service = new JobBacklogService({ repository, queue });

		const probed = await service.probe(now);
		expect(probed.durableQueuedTruncated).toBe(true);

		const status = service.getStatus();
		expect(status.durableQueuedCount).toBe(500);
		expect(status.durableQueuedTruncated).toBe(true);
	});

	it('reports durableQueuedTruncated false when the scan completed within its page budget', async () => {
		const now = Date.now();
		process.env = { ...savedEnv, JOB_EXECUTION_MODE: 'render-worker' };

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 2,
				oldestQueuedAgeMs: 1000,
				oldestCreatedAt: new Date(now - 1000).toISOString(),
				truncated: false,
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 0, delayed: 0, failed: 0, active: 0 })),
		};
		const service = new JobBacklogService({ repository, queue });

		await service.probe(now);
		expect(service.getStatus().durableQueuedTruncated).toBe(false);
	});

	it('keeps the alert active when an injected notifyAdmin callback reports an unsuccessful recovery', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
		};

		let age = 700000;
		let recoveryDelivered = true;
		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: age ? 3 : 0,
				oldestQueuedAgeMs: age,
				oldestCreatedAt: age ? new Date(now - age).toISOString() : null,
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: age ? 3 : 0, delayed: 0, failed: 0, active: 0 })),
		};

		// The callback resolves { success: false } rather than rejecting.
		const notifyAdmin = jest.fn(async (payload) => (
			payload.type === 'backlog_recovery' && !recoveryDelivered ? { success: false } : { success: true }
		));

		const service = new JobBacklogService({ repository, queue, notifyAdmin });

		await service.probe(now);
		expect(service.getStatus().backlogAlert.active).toBe(true);

		age = null;
		recoveryDelivered = false;
		await service.probe(now + 60000);

		// A callback that reported failure must not clear the latch.
		expect(service.getStatus().backlogAlert.active).toBe(true);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).toBeNull();

		recoveryDelivered = true;
		await service.probe(now + 120000);
		expect(service.getStatus().backlogAlert.active).toBe(false);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).not.toBeNull();
	});

	it('keeps a truncated scan that observed no queued job indeterminate', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
		};

		let truncated = false;
		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
				truncated,
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 0, delayed: 0, failed: 0, active: 0 })),
		};
		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const service = new JobBacklogService({ repository, queue, botGetter: () => ({ telegram: { sendMessage } }) });

		// Latch an alert from a healthy, non-truncated empty scan.
		repository.getBacklogDepth = jest.fn(() => Promise.resolve({
			durableQueuedCount: 3,
			oldestQueuedAgeMs: 700000,
			oldestCreatedAt: new Date(now - 700000).toISOString(),
			truncated: false,
		}));
		await service.probe(now);
		expect(service.getStatus().backlogAlert.active).toBe(true);

		// The backlog drained, but the scan hit its page cap on actively leased
		// documents and observed nothing -- queued jobs may exist beyond the cap.
		repository.getBacklogDepth = jest.fn(() => Promise.resolve({
			durableQueuedCount: 0,
			oldestQueuedAgeMs: null,
			oldestCreatedAt: null,
			truncated,
		}));
		truncated = true;
		await service.probe(now + 60000);

		// Unknown, not drained: the latch must survive and no all-clear is sent.
		expect(service.getStatus().backlogAlert.active).toBe(true);
		expect(service.getStatus().backlogAlert.lastRecoveryAt).toBeNull();
		expect(sendMessage).toHaveBeenCalledTimes(1);
	});

	it('treats a truncated scan that did observe queued jobs as conclusive', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			JOB_EXECUTION_MODE: 'render-worker',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
		};

		const repository = {
			isConfigured: jest.fn(() => true),
			getBacklogDepth: jest.fn(() => Promise.resolve({
				durableQueuedCount: 500,
				oldestQueuedAgeMs: 700000,
				oldestCreatedAt: new Date(now - 700000).toISOString(),
				truncated: true,
			})),
		};
		const queue = {
			getJobCounts: jest.fn(() => Promise.resolve({ waiting: 0, delayed: 0, failed: 0, active: 0 })),
		};
		const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
		const service = new JobBacklogService({ repository, queue, botGetter: () => ({ telegram: { sendMessage } }) });

		await service.probe(now);
		// A truncated scan that observed an aged job is still real evidence, so it
		// must page and latch rather than be treated as indeterminate.
		expect(service.getStatus().durableQueuedTruncated).toBe(true);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(service.getStatus().backlogAlert.active).toBe(true);
	});

	it('fails open when Telegram sendMessage fails', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '60000',
		};

		const repository = {
			isConfigured: jest.fn(() => false),
			getMemoryBacklogDepth: jest.fn(() => ({
				durableQueuedCount: 2,
				oldestQueuedAgeMs: 120000,
				oldestCreatedAt: new Date(now - 120000).toISOString(),
			})),
		};

		const logger = {
			info: jest.fn(),
			warn: jest.fn(),
			error: jest.fn(),
		};

		const botGetter = () => ({
			telegram: {
				sendMessage: jest.fn().mockRejectedValue(new Error('Network error')),
			},
		});

		const service = new JobBacklogService({ repository, botGetter, logger });

		// Should not throw
		await expect(service.probe(now)).resolves.toBeDefined();
		expect(logger.warn).toHaveBeenCalledWith(
			'[JobBacklogService] Failed to send Telegram backlog alert (fail-open)',
			expect.objectContaining({ error: 'Network error' }),
		);
	});

	it('does not record a page when Telegram reports an unsuccessful delivery', async () => {
		const now = Date.now();
		process.env = {
			...savedEnv,
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: 'admin-12345',
			JOB_BACKLOG_ALERT_THRESHOLD_MS: '60000',
		};

		const repository = {
			isConfigured: jest.fn(() => false),
			getMemoryBacklogDepth: jest.fn(() => ({
				durableQueuedCount: 2,
				oldestQueuedAgeMs: 120000,
				oldestCreatedAt: new Date(now - 120000).toISOString(),
			})),
		};
		const sendMessage = jest.fn().mockResolvedValue({ success: false });
		const service = new JobBacklogService({
			repository,
			botGetter: () => ({ telegram: { sendMessage } }),
		});

		await service.probe(now);

		expect(service.getStatus().backlogAlert.active).toBe(false);
		expect(service.getStatus().backlogAlert.pagedAt).toBeNull();

		await service.probe(now + 120000);
		expect(sendMessage).toHaveBeenCalledTimes(2);
	});

	it('re-reads the probe interval after each scheduled probe', async () => {
		jest.useFakeTimers();
		try {
			process.env.JOB_BACKLOG_PROBE_INTERVAL_MS = '60000';
			const service = new JobBacklogService();
			service.probe = jest.fn().mockImplementation(async () => {
				process.env.JOB_BACKLOG_PROBE_INTERVAL_MS = '120000';
			});

			service.startMonitor({ unref: false });
			expect(service.timer).not.toBeNull();

			jest.advanceTimersByTime(60000);
			await Promise.resolve();
			await Promise.resolve();
			expect(service.probe).toHaveBeenCalledTimes(1);

			jest.advanceTimersByTime(119999);
			expect(service.probe).toHaveBeenCalledTimes(1);
			jest.advanceTimersByTime(1);
			await Promise.resolve();
			await Promise.resolve();
			expect(service.probe).toHaveBeenCalledTimes(2);

			service.stop();
			expect(service.timer).toBeNull();
		} finally {
			jest.useRealTimers();
		}
	});

	it('never treats a rotated sweep that saw nothing as evidence of recovery', async () => {
		// A rotation sweep that observed no queued job covered only a window of the
		// collection: queued jobs can sit in the unscanned prefix. A sweep that
		// reached the end from a cursor reports truncated:false, so the cap check
		// does not catch it. Treating it as conclusive emitted a false "Backlog
		// Cleared" page and then re-paged the same incident.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const agedBacklog = {
			durableQueuedCount: 20,
			oldestQueuedAgeMs: 7200000,
			oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
		};
		const rotatedEmpty = {
			durableQueuedCount: 0,
			oldestQueuedAgeMs: null,
			oldestCreatedAt: null,
			truncated: false,
			scanRotated: true,
		};
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce(agedBacklog)
				.mockResolvedValue(rotatedEmpty),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });

		await service.probe();
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin).toHaveBeenCalledTimes(1);

		// The rotated empty sweep must not clear the latch.
		await service.probe();
		await service.probe();

		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin).toHaveBeenCalledTimes(1);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('does not clear an active alert when a rotated sweep sees only young queued jobs', async () => {
		// The rotated sweep found queued work, but none aged past the threshold, so
		// the old below-threshold branch cleared the latch and paged an all-clear.
		// A stalled job in the unscanned prefix could still be over the threshold, so
		// a partial sweep must never clear an incident.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 8,
					oldestQueuedAgeMs: 7200000,
					oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
					truncated: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 3,
					oldestQueuedAgeMs: 5000,
					oldestCreatedAt: new Date(Date.now() - 5000).toISOString(),
					truncated: false,
					scanRotated: true,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });

		await service.probe();
		expect(service.hasActiveAlert).toBe(true);

		await service.probe();

		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('still pages from a partial sweep that observed an aged job', async () => {
		// Paging is fail-safe, so a rotated sweep that sees an aged job must still
		// alert. Only the recovery direction is gated on conclusive coverage.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 2,
				oldestQueuedAgeMs: 3600000,
				oldestCreatedAt: new Date(Date.now() - 3600000).toISOString(),
				truncated: true,
				scanRotated: true,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });

		await service.probe();

		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin).toHaveBeenCalledTimes(1);
		expect(notifyAdmin.mock.calls[0][0].type).toBe('backlog_alert');
	});

	it('clears the latch once a complete sweep confirms the backlog is drained', async () => {
		// The held latch must not become permanent: a conclusive empty sweep is the
		// only thing that proves the unscanned region is clear.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 4,
					oldestQueuedAgeMs: 7200000,
					oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });

		await service.probe();
		expect(service.hasActiveAlert).toBe(true);

		await service.probe();

		expect(service.hasActiveAlert).toBe(false);
		expect(notifyAdmin).toHaveBeenCalledTimes(2);
		expect(notifyAdmin.mock.calls[1][0].type).toBe('backlog_recovery');
	});

	it('preserves the null durable depth through getStatus after a failed probe', async () => {
		// getStatus() fell back to the memory mirror with `|| 0` whenever
		// lastProbe existed, so a failed probe published 0 next to
		// durableProbeSucceeded:false — claiming an unreadable backlog was empty.
		const repository = {
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: null,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
				truncated: false,
				source: 'firestore-unavailable',
				probeFailed: true,
			}),
		};
		const service = new JobBacklogService({ repository });

		await service.probe();
		const status = service.getStatus();

		expect(status.durableQueuedCount).toBeNull();
		expect(status.durableProbeSucceeded).toBe(false);
	});

	it('keeps the memory-mirror depth in getStatus before any probe has run', () => {
		// The mirror fallback is only for a never-probed service; it must not mask
		// the null a failed probe deliberately reports.
		const repository = {
			getMemoryBacklogDepth: jest.fn(() => ({
				durableQueuedCount: 7,
				oldestQueuedAgeMs: 60000,
				oldestCreatedAt: new Date().toISOString(),
			})),
		};

		const status = new JobBacklogService({ repository }).getStatus();

		expect(status.durableQueuedCount).toBe(7);
		expect(status.durableProbeSucceeded).toBeNull();
	});

	it('clears the latch once a capped front sweep and its tail sweep are both quiet', async () => {
		// A collection larger than the page cap can never produce a single complete
		// sweep: the front sweep is capped and every later sweep resumes from its
		// cursor. Without accumulating evidence across that pair, the incident could
		// never clear.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const quietCappedFront = {
			durableQueuedCount: 3,
			oldestQueuedAgeMs: 1000,
			oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
			truncated: true,
			scanRotated: false,
			cycleComplete: false,
		};
		const quietTail = {
			durableQueuedCount: 0,
			oldestQueuedAgeMs: null,
			oldestCreatedAt: null,
			truncated: false,
			scanRotated: true,
			cycleComplete: true,
		};
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce(quietCappedFront)
				.mockResolvedValue(quietTail),
			// The real repository re-reads the front when a cycle closes, since a
			// claim in the scanned prefix can expire mid-cycle.
			getFrontBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		// The capped front sweep is quiet but partial, so it cannot clear by itself.
		const front = await service.probe();
		expect(front.durableCycleComplete).toBe(false);
		expect(front.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);

		// The tail sweep resumed from the front sweep's cursor and reached the end,
		// so the pair tiles the whole collection.
		const tail = await service.probe();

		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(true);
		expect(service.hasActiveAlert).toBe(false);
		expect(notifyAdmin.mock.calls[0][0].type).toBe('backlog_recovery');
	});

	it('does not clear on a tail sweep that follows an uncapped front sweep', async () => {
		// An uncapped front sweep read the whole collection rather than stopping at
		// a page boundary, so it did not start a two-window cycle. Pairing it with a
		// tail sweep would assert complementary coverage that never happened.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 5,
					oldestQueuedAgeMs: 7200000,
					oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
					truncated: false,
					scanRotated: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });

		await service.probe();
		await service.probe();
		await service.probe();

		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('does not clear on a cycle-complete sweep when the capped front sweep was still aged', async () => {
		// The tail is quiet but the head it never re-read is still over the
		// threshold, so the cycle is not evidence of recovery.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 400,
					oldestQueuedAgeMs: 7200000,
					oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
					truncated: true,
					cycleComplete: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });

		await service.probe();
		await service.probe();
		await service.probe();

		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('does not clear the latch when an aged front window is forgotten by a quiet middle window', async () => {
		// Three consecutive windows tile a collection larger than two page caps: an
		// AGED front, a quiet middle, and a tail that closes the cycle. Evidence must
		// accumulate across every window in the cycle, not only the one immediately
		// before the closing sweep, or the aged prefix is forgotten and the latch is
		// cleared while a real stall is still queued in the unscanned head.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const agedFront = {
			durableQueuedCount: 400,
			oldestQueuedAgeMs: 7200000,
			oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
			truncated: true,
			scanRotated: false,
			cycleComplete: false,
		};
		const quietMiddle = {
			durableQueuedCount: 6,
			oldestQueuedAgeMs: 1000,
			oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
			truncated: true,
			scanRotated: true,
			cycleComplete: false,
		};
		const quietTail = {
			durableQueuedCount: 0,
			oldestQueuedAgeMs: null,
			oldestCreatedAt: null,
			truncated: false,
			scanRotated: true,
			cycleComplete: true,
		};
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce(agedFront)
				.mockResolvedValueOnce(quietMiddle)
				.mockResolvedValue(quietTail),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe(); // aged front window: latches the alert
		await service.probe(); // quiet middle window
		expect(service.hasActiveAlert).toBe(true);

		const tail = await service.probe();

		// The cycle closed, but the aged front window is part of the same cycle, so
		// the cycle does not prove a drained backlog.
		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('re-evaluates the front window age at the closing sweep before sending an all-clear', async () => {
		// A front window sitting just under the threshold is latched as quiet, but it
		// keeps ageing. When the tail sweep closes the cycle later, the front job may
		// already be over the threshold, and an all-clear then a re-page is exactly the
		// false-recovery sequence this must avoid. The front window keeps its creation
		// time so the closing sweep can recompute the age against its own clock.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		process.env.JOB_BACKLOG_ALERT_THRESHOLD_MS = '600000'; // 10m
		const frontCreatedAt = new Date(Date.now() - 540000).toISOString(); // 9m old
		const agedFront = {
			durableQueuedCount: 2,
			oldestQueuedAgeMs: 540000,
			oldestCreatedAt: frontCreatedAt,
			truncated: true,
			scanRotated: false,
			cycleComplete: false,
		};
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce(agedFront)
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();

		// Advance well past the threshold so the same front job is now aged by the
		// time the tail sweep closes the cycle.
		const tail = await service.probe({ now: Date.now() + 600000 });

		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('does not pair buffered windows across a rotation cursor reset', async () => {
		// The arrangement where a stale buffer would actually pair windows from two
		// different cycles: two capped windows accumulate, then an uncapped sweep
		// resets the rotation cursor, and a later closing sweep must not be credited
		// with the discarded windows' coverage. The reset sweep itself still holds
		// the latch because it observed a queued job, so the buffer clearing is what
		// the final closing sweep has to cope with.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const cappedAged = {
			durableQueuedCount: 2,
			oldestQueuedAgeMs: 7200000,
			oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
			truncated: true,
			scanRotated: false,
			cycleComplete: false,
		};
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce(cappedAged)
				.mockResolvedValueOnce(cappedAged)
				// Uncapped: read the whole collection, reset the cursor, but still
				// observed an aged queued job, so this sweep is not a recovery proof.
				.mockResolvedValueOnce({
					durableQueuedCount: 4,
					oldestQueuedAgeMs: 7200000,
					oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
					truncated: false,
					scanRotated: false,
					cycleComplete: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe(); // capped, opens the cycle
		await service.probe(); // capped, extends the cycle
		expect(service._cycleOldestQueuedCreatedAtMs).not.toBeNull();
		await service.probe(); // uncapped, resets the cursor and drops the evidence
		expect(service._cycleOldestQueuedCreatedAtMs).toBeNull();
		expect(service.hasActiveAlert).toBe(true);

		const tail = await service.probe();

		// The closing sweep has no buffered partner from its own cycle, so the
		// discarded windows cannot vouch for the collection.
		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('does not clear on a window that held queued work of unknown age', async () => {
		// Queued work was observed, but with no usable creation time the window cannot
		// be shown to be under the threshold. Reading that as quiet is the unsafe
		// direction, so it must hold the latch rather than emit a false all-clear.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const unageable = {
			durableQueuedCount: 5,
			oldestQueuedAgeMs: null,
			oldestCreatedAt: null,
			truncated: true,
			scanRotated: false,
			cycleComplete: false,
		};
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce(unageable)
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();
		const tail = await service.probe();

		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('still clears for a three-window cycle that is quiet throughout', async () => {
		// The unknown-age guard must not make recovery unreachable. A collection
		// larger than two page caps is tiled by three windows, and once the backlog
		// has genuinely drained every one of them is below the threshold, so the
		// closing sweep must still be able to prove recovery.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const quietWindow = (overrides = {}) => ({
			durableQueuedCount: 2,
			oldestQueuedAgeMs: 1000,
			oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
			truncated: true,
			scanRotated: true,
			cycleComplete: false,
			...overrides,
		});
		const repository = {
			getBacklogDepth: jest.fn()
				// Front window opens the cycle.
				.mockResolvedValueOnce(quietWindow({ scanRotated: false }))
				// Middle window extends it.
				.mockResolvedValueOnce(quietWindow())
				// Tail window reaches the end and closes it.
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
			// The real repository re-reads the front when a cycle closes, since a
			// claim in the scanned prefix can expire mid-cycle.
			getFrontBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();
		await service.probe();
		expect(service.hasActiveAlert).toBe(true);

		const tail = await service.probe();

		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(true);
		expect(service.hasActiveAlert).toBe(false);
		expect(notifyAdmin.mock.calls[0][0].type).toBe('backlog_recovery');
	});

	it('resets the cycle buffer when the monitor state is reset', async () => {
		// _resetForTesting is a real method on the exported singleton, and buffered
		// cycle evidence is per-rotation state: leaving it behind would let a reset
		// service pair windows with a cycle its cursor no longer points at.
		const repository = {
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 1,
				oldestQueuedAgeMs: 1000,
				oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
				truncated: true,
				scanRotated: false,
				cycleComplete: false,
			}),
		};
		const service = new JobBacklogService({ repository });

		await service.probe();
		expect(service._cycleOldestQueuedCreatedAtMs).not.toBeNull();

		service._resetForTesting();
		expect(service._cycleOldestQueuedCreatedAtMs).toBeNull();
	});

	it('does not clear on queued work whose age cannot be determined', async () => {
		// A complete scan that counts queued jobs but cannot date them reports
		// oldestQueuedAgeMs:null. _evaluateAlert reads a null age as "below
		// threshold", so without this guard the sweep would be treated as conclusive,
		// the latch would clear, and the operator would get a false all-clear while
		// real queued work was still waiting.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 3,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: 'not-a-date',
				truncated: false,
				scanRotated: false,
				cycleComplete: false,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		const probe = await service.probe();

		expect(probe.durableQueuedCount).toBe(3);
		expect(probe.durableProbeSucceeded).toBe(false);
		expect(probe.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('revalidates the front of the collection when a rotation cycle closes', async () => {
		// A cycle spanning several probe intervals is not a consistent snapshot: a
		// claimed job in the already-scanned prefix can have its lease expire while
		// the later windows are read, making it an AGED queued job in a region
		// believed drained. The cursor is cleared on completion, so nothing else
		// re-reads that prefix before recovery is claimed.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 2,
					oldestQueuedAgeMs: 1000,
					oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
					truncated: true,
					scanRotated: false,
					cycleComplete: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
			// The prefix is not empty after all: a claim in it expired mid-cycle and
			// is now an aged queued job.
			getFrontBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 1,
				oldestQueuedAgeMs: 7200000,
				oldestCreatedAt: new Date(Date.now() - 7200000).toISOString(),
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();
		const tail = await service.probe();

		expect(tail.durableCycleComplete).toBe(true);
		expect(repository.getFrontBacklogDepth).toHaveBeenCalled();
		// The re-read found queued work, so the cycle does not prove a drained
		// collection even though every window it read was quiet.
		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('still clears when the front revalidation confirms the prefix is drained', async () => {
		// The revalidation is the added gate, so recovery has to remain reachable
		// once it actually confirms the prefix is empty.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 2,
					oldestQueuedAgeMs: 1000,
					oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
					truncated: true,
					scanRotated: false,
					cycleComplete: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
			getFrontBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();
		const tail = await service.probe();

		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(true);
		expect(service.hasActiveAlert).toBe(false);
		expect(notifyAdmin.mock.calls[0][0].type).toBe('backlog_recovery');
	});

	it('holds the latch when the front revalidation stops at a live claim', async () => {
		// The re-read stops at a row that is still claimed, so a row just past it can
		// still expire into newly-queued work — the hazard the re-read exists to
		// catch — so it proves nothing about the prefix and must not read as empty.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 2,
					oldestQueuedAgeMs: 1000,
					oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
					truncated: true,
					scanRotated: false,
					cycleComplete: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
			getFrontBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
				truncated: true,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();
		const tail = await service.probe();

		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('holds the latch when the front revalidation cannot be read', async () => {
		// Fail-safe: an unreadable front is not a drained front. Holding costs a later
		// recovery, whereas clearing on a read failure would be a false all-clear.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 2,
					oldestQueuedAgeMs: 1000,
					oldestCreatedAt: new Date(Date.now() - 1000).toISOString(),
					truncated: true,
					scanRotated: false,
					cycleComplete: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
			getFrontBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: null,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
				probeFailed: true,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();
		const tail = await service.probe();

		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('advances the rotation cursor only for a result it accepted', async () => {
		// A scan abandoned at the probe deadline still resolves, but its result was
		// discarded, so it must not move the shared cursor. If it did, the window it
		// covered would be skipped and the next sweep could close a cycle on evidence
		// with a hole in it.
		// Uses a private instance rather than the shared singleton: this stubs
		// _getFirestore, and leaking that onto the singleton would silently change
		// behaviour for every later test in the run.
		const { jobRepository } = require('../../src/services/jobs/JobRepository');
		const Repository = jobRepository.constructor;
		const repository = new Repository();

		const doc = (id) => ({
			id,
			data: () => ({
				createdAt: new Date(Date.now() - 1000).toISOString(),
				execution: { status: 'queued' },
			}),
		});
		const firestore = {
			collection: () => ({
				where: () => firestore.collection(),
				orderBy: () => firestore.collection(),
				limit: (n) => ({
					startAfter: () => {},
					get: async () => ({ docs: Array.from({ length: n }, (_, i) => doc(`d${i}`)) }),
				}),
			}),
		};
		repository._getFirestore = () => firestore;

		// A result the caller accepts moves the cursor: the scan observed the epoch
		// and nothing has bumped it since.
		const accepted = await repository.getBacklogDepth({ maxScan: 2, maxPages: 1, now: Date.now() });
		expect(accepted.truncated).toBe(true);
		expect(repository._backlogScanCursor).not.toBeNull();

		// Now a scan is abandoned: the caller rejects it at the probe deadline and
		// commits the rejection, so the late resolution must not move the cursor.
		repository._backlogScanCursor = null;
		repository._backlogScanCursorId = null;
		const abandoned = repository.getBacklogDepth({ maxScan: 2, maxPages: 1, now: Date.now() });
		repository.commitBacklogScan(); // the rejection bump, before the scan resolves
		const discarded = await abandoned;
		expect(discarded.truncated).toBe(true);
		expect(repository._backlogScanCursor).toBeNull();
	});

	it('clears a drained collection larger than one page cap', async () => {
		// A capped front sweep that observed nothing queued still proves its own
		// prefix empty — it read that window's documents completely. If such a window
		// is not buffered as evidence, a backlog that has genuinely drained can never
		// be proven recovered: every cycle-completion is rejected, the latch sticks
		// forever, and the operator is paged every cooldown for an empty queue.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: true,
					scanRotated: false,
					cycleComplete: false,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
			// The real repository re-reads the front when a cycle closes, since a
			// claim in the scanned prefix can expire mid-cycle.
			getFrontBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
			}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		const front = await service.probe();
		expect(front.durableProbeSucceeded).toBe(false); // cannot report a total depth
		expect(front.durableQueuedCount).toBe(0);

		const tail = await service.probe();

		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(true);
		expect(service.hasActiveAlert).toBe(false);
		expect(notifyAdmin.mock.calls[0][0].type).toBe('backlog_recovery');
	});

	it('keeps buffered cycle evidence through a mid-cycle storage error', async () => {
		// The buffer must survive an indeterminate sweep. Dropping it on a storage
		// error — the moment the accumulated evidence is most valuable — would let
		// the next successful sweep pair an unrelated closing sweep with windows
		// whose region was never re-observed after the outage.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const frontCreatedAt = new Date(Date.now() - 540000).toISOString(); // 9m old
		const repository = {
			getBacklogDepth: jest.fn()
				.mockResolvedValueOnce({
					durableQueuedCount: 1,
					oldestQueuedAgeMs: 540000,
					oldestCreatedAt: frontCreatedAt,
					truncated: true,
					scanRotated: false,
					cycleComplete: false,
				})
				.mockResolvedValueOnce({
					durableQueuedCount: null,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					probeFailed: true,
				})
				.mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
					truncated: false,
					scanRotated: true,
					cycleComplete: true,
				}),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		await service.probe();
		const evidenceAfterFront = service._cycleOldestQueuedCreatedAtMs;
		expect(evidenceAfterFront).not.toBeNull();

		const outage = await service.probe();
		expect(outage.durableProbeSucceeded).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		// A storage blip must not discard the evidence gathered so far.
		expect(service._cycleOldestQueuedCreatedAtMs).toBe(evidenceAfterFront);

		// The front job has now aged past the default 15m threshold, and the front
		// region was never re-read, so recovery must not be claimed.
		const tail = await service.probe({ now: Date.now() + 600000 });

		expect(tail.durableCycleComplete).toBe(true);
		expect(tail.durableRecoveryProven).toBe(false);
		expect(service.hasActiveAlert).toBe(true);
		expect(notifyAdmin.mock.calls.every(([payload]) => payload.type === 'backlog_alert')).toBe(true);
	});

	it('clears a drained backlog when the repository falls back to the memory mirror', async () => {
		// A memory read is total: nothing is truncated and no cursor is carried, so
		// it is conclusive about the whole collection. It must therefore report a
		// successful durable probe — otherwise a drained local-mode backlog reports
		// durableProbeSucceeded:false next to a real count and the latch can never
		// clear, re-paging the operator every cooldown for a queue that already
		// drained.
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const repository = {
			isConfigured: jest.fn(() => false),
			getMemoryBacklogDepth: jest.fn(() => ({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
			})),
		};
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		const probe = await service.probe();

		expect(probe.durableProbeSucceeded).toBe(true);
		expect(probe.durableQueuedCount).toBe(0);
		expect(probe.durableRecoveryProven).toBe(true);
		expect(service.hasActiveAlert).toBe(false);
		expect(notifyAdmin.mock.calls[0][0].type).toBe('backlog_recovery');
	});

	it('keeps cycle evidence bounded when rotation never reaches the end', async () => {
		// The evidence is a single number rather than a per-window buffer, so a
		// collection that stays capped indefinitely cannot grow anything per probe,
		// and the oldest observation is sticky however long the rotation takes.
		const oldestCreatedAt = new Date(Date.now() - 3600000).toISOString(); // 1h old
		const repository = {
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 1,
				oldestQueuedAgeMs: 3600000,
				oldestCreatedAt,
				truncated: true,
				scanRotated: true,
				cycleComplete: false,
			}),
		};
		const service = new JobBacklogService({ repository });
		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		service.notifyAdmin = notifyAdmin;
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		for (let i = 0; i < 400; i += 1) {
			await service.probe();
		}

		// One scalar: nothing accumulates, and the oldest observation survives.
		expect(typeof service._cycleOldestQueuedCreatedAtMs).toBe('number');
		expect(service._cycleOldestQueuedCreatedAtMs).toBe(Date.parse(oldestCreatedAt));
	});

	// End-to-end against the REAL JobRepository: the recovery gate must not depend
	// on how many rows a page happens to hold. Every queued job is also
	// `status == 'processing'`, so a collection well past the page cap would fill
	// the front window with ordinary finished jobs; treating "page full" as
	// indeterminate would veto recovery forever on any large collection.
	it('clears a drained backlog larger than the page cap, end to end', async () => {
		process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
		const { JobRepository } = require('../../src/services/jobs/JobRepository');
		const repository = new JobRepository();
		const now = Date.now();
		// 1200 finished processing rows: five page caps, so the rotation needs
		// several sweeps to close and the front window is always full.
		const docs = Array.from({ length: 1200 }, (_, i) => ({
			id: `doc${String(i).padStart(5, '0')}`,
			data: () => ({
				createdAt: new Date(now - 1000 * (i + 1)).toISOString(),
				execution: { status: 'completed' },
			}),
		}));
		const collection = (startAfter) => {
			let start = 0;
			if (startAfter) start = docs.findIndex((d) => d.id === startAfter.id) + 1;
			const query = {
				where() { return query; },
				orderBy() { return query; },
				limit(limit) {
					return {
						startAfter: (cursor) => collection(cursor),
						get: async () => ({ docs: docs.slice(start, start + limit) }),
					};
				},
				get: async () => ({ docs: docs.slice(start) }),
			};
			return query;
		};
		repository._getFirestore = jest.fn(() => ({ collection: () => collection(null) }));

		const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
		const service = new JobBacklogService({ repository, notifyAdmin });
		service.hasActiveAlert = true;
		service.lastPagedAt = Date.now();

		try {
			let cleared = false;
			for (let i = 0; i < 12 && !cleared; i += 1) {
				await service.probe();
				cleared = !service.hasActiveAlert;
			}

			expect(cleared).toBe(true);
			expect(notifyAdmin.mock.calls.map(([payload]) => payload.type)).toContain('backlog_recovery');
		} finally {
			delete process.env.ENABLE_FIRESTORE_JOB_STORAGE;
		}
	});

	it('projects durableCycleComplete through getStatus for a closing sweep', async () => {
		// The field has to reach the status layers, not just the probe result, or the
		// documented status contract advertises a field no endpoint returns. The
		// endpoint-level shape is asserted in tests/integration/status-endpoint.test.js.
		const repository = {
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: 0,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
				truncated: false,
				scanRotated: true,
				cycleComplete: true,
			}),
		};
		const service = new JobBacklogService({ repository });

		await service.probe();

		expect(service.getStatus().durableCycleComplete).toBe(true);
	});

	it('reports an unknown durable depth when the durable probe failed', async () => {		// Publishing zero for an unreadable backlog is indistinguishable from a
		// drained one, so the unknown must survive into the status payload.
		const repository = {
			getBacklogDepth: jest.fn().mockResolvedValue({
				durableQueuedCount: null,
				oldestQueuedAgeMs: null,
				oldestCreatedAt: null,
				truncated: false,
				source: 'firestore-unavailable',
				probeFailed: true,
			}),
		};
		const service = new JobBacklogService({ repository });

		const status = await service.probe();

		expect(status.durableQueuedCount).toBeNull();
		expect(status.durableProbeSucceeded).toBe(false);
		expect(service.getStatus().durableProbeSucceeded).toBe(false);
	});

	it('reports a consistent durable depth before the first probe', () => {
		// getStatus() falls back to the memory mirror before any probe runs. Reading
		// durableQueuedCount from a different source made it report 0 while
		// oldestQueuedAgeMs reported the real age, so /api/status contradicted
		// itself on the same object.
		const repository = {
			getMemoryBacklogDepth: jest.fn(() => ({
				durableQueuedCount: 42,
				oldestQueuedAgeMs: 5000,
				oldestCreatedAt: new Date(Date.now() - 5000).toISOString(),
			})),
		};

		const status = new JobBacklogService({ repository }).getStatus();

		expect(status.durableQueuedCount).toBe(42);
		expect(status.oldestQueuedAgeMs).toBe(5000);
	});

	it('applies a Remote Config interval change to the sweep that follows an in-flight probe', async () => {
		jest.useFakeTimers();
		try {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.JOB_BACKLOG_PROBE_INTERVAL_MS = '3600000';
			let releaseProbe;
			const service = new JobBacklogService();
			service.probe = jest.fn(() => new Promise((resolve) => { releaseProbe = resolve; }));

			service.startMonitor({ unref: false });
			jest.advanceTimersByTime(3600000);
			expect(service.probe).toHaveBeenCalledTimes(1);
			expect(service.timer).toBeNull();

			// The interval changes while a probe is running, so there is no pending
			// timer to re-arm.
			remoteConfigService._setRemoteOverridesForTesting({ JOB_BACKLOG_PROBE_INTERVAL_MS: 60000 });

			releaseProbe();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			// The next sweep uses the new cadence, not the original hour.
			expect(service._scheduledIntervalMs).toBe(60000);
			jest.advanceTimersByTime(60000);
			await Promise.resolve();
			await Promise.resolve();
			expect(service.probe).toHaveBeenCalledTimes(2);

			service.stop();
		} finally {
			delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
			jest.useRealTimers();
			remoteConfigService._resetForTesting();
		}
	});

	it('reschedules a pending probe when Remote Config lowers the interval', async () => {
		jest.useFakeTimers();
		try {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.JOB_BACKLOG_PROBE_INTERVAL_MS = '3600000';
			const service = new JobBacklogService();
			service.probe = jest.fn().mockResolvedValue({});

			service.startMonitor({ unref: false });
			expect(service.timer).not.toBeNull();
			expect(service._scheduledIntervalMs).toBe(3600000);

			// The interval is lowered remotely. The pending hour-long timer would
			// otherwise keep its original delay, so the new cadence only took
			// effect an hour later.
			remoteConfigService._setRemoteOverridesForTesting({ JOB_BACKLOG_PROBE_INTERVAL_MS: 60000 });

			// The re-armed timer fires on the new cadence, not the old one.
			jest.advanceTimersByTime(59999);
			expect(service.probe).not.toHaveBeenCalled();
			jest.advanceTimersByTime(1);
			await Promise.resolve();
			await Promise.resolve();
			expect(service.probe).toHaveBeenCalledTimes(1);

			service.stop();
		} finally {
			delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
			jest.useRealTimers();
			remoteConfigService._resetForTesting();
		}
	});

	it('unsubscribes the Remote Config listener when the monitor stops', () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.JOB_BACKLOG_PROBE_INTERVAL_MS = '3600000';
		const service = new JobBacklogService();
		service.probe = jest.fn().mockResolvedValue({});

		try {
			service.startMonitor({ unref: false });
			expect(service._unsubscribeRemoteConfig).toEqual(expect.any(Function));

			service.stop();
			expect(service._unsubscribeRemoteConfig).toBeNull();

			// A later Remote Config change must not re-arm a stopped monitor.
			remoteConfigService._setRemoteOverridesForTesting({ JOB_BACKLOG_PROBE_INTERVAL_MS: 1000 });
			expect(service.timer).toBeNull();
			expect(service.running).toBe(false);
		} finally {
			delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
			remoteConfigService._resetForTesting();
		}
	});

	it('keeps every rescheduled probe timer unref\'d so it cannot hold the process open', async () => {
		const refStates = [];
		const realSetTimeout = global.setTimeout;
		jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...args) => {
			const timer = realSetTimeout(fn, ms, ...args);
			if (ms === 1000) refStates.push(timer.hasRef());
			return timer;
		});

		try {
			process.env.JOB_BACKLOG_PROBE_INTERVAL_MS = '1000';
			const service = new JobBacklogService();
			service.probe = jest.fn().mockResolvedValue({});

			service.startMonitor();

			// Let the first timer fire and self-reschedule into a second 1s timer.
			await new Promise((resolve) => realSetTimeout(resolve, 1300));
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			// Only the *currently live* timer matters for process-exit behaviour;
			// the first already fired and was replaced.
			expect(service.timer).not.toBeNull();
			expect(service.timer.hasRef()).toBe(false);
			expect(refStates.length).toBeGreaterThanOrEqual(2);

			service.stop();
		} finally {
			jest.restoreAllMocks();
		}
	});

	it('keeps rescheduled probe timers referenced when unref is disabled', async () => {
		const refStates = [];
		const realSetTimeout = global.setTimeout;
		jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...args) => {
			const timer = realSetTimeout(fn, ms, ...args);
			if (ms === 1000) refStates.push(timer.hasRef());
			return timer;
		});

		try {
			process.env.JOB_BACKLOG_PROBE_INTERVAL_MS = '1000';
			const service = new JobBacklogService();
			service.probe = jest.fn().mockResolvedValue({});

			service.startMonitor({ unref: false });

			await new Promise((resolve) => realSetTimeout(resolve, 1300));
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect(service.timer).not.toBeNull();
			expect(service.timer.hasRef()).toBe(true);
			expect(refStates.length).toBeGreaterThanOrEqual(2);

			service.stop();
		} finally {
			jest.restoreAllMocks();
		}
	});

	describe('multi-replica Firestore lease coordination (#1271)', () => {
		beforeEach(() => {
			process.env = {
				...savedEnv,
				JOB_BACKLOG_ALERT_THRESHOLD_MS: '600000',
				JOB_BACKLOG_PAGE_COOLDOWN_MS: '900000',
			};
		});

		function createTransactionalFirestoreMock() {
			const store = new Map();
			let queue = Promise.resolve();

			const makeRef = (key) => ({
				_key: key,
				async get() {
					const data = store.get(key);
					return {
						exists: data !== undefined,
						data: () => (data ? { ...data } : undefined),
					};
				},
				async set(value, opts = {}) {
					const prev = opts.merge ? (store.get(key) || {}) : {};
					store.set(key, { ...prev, ...value });
				},
			});

			return {
				_store: store,
				collection(name) {
					return {
						doc(id) {
							return makeRef(`${name}/${id}`);
						},
					};
				},
				runTransaction(fn) {
					const run = queue.then(async () => {
						const staged = new Map();
						const tx = {
							async get(ref) {
								if (staged.has(ref._key)) {
									const d = staged.get(ref._key);
									return { exists: true, data: () => ({ ...d }) };
								}
								return ref.get();
							},
							set(ref, value, opts = {}) {
								const prev = opts.merge
									? (staged.get(ref._key) || store.get(ref._key) || {})
									: {};
								staged.set(ref._key, { ...prev, ...value });
							},
						};
						const result = await fn(tx);
						for (const [k, v] of staged.entries()) {
							store.set(k, v);
						}
						return result;
					});
					queue = run.catch(() => undefined);
					return run;
				},
			};
		}

		function createAgedRepo(now, ageMs = 960000, count = 3) {
			let currentDepth = {
				durableQueuedCount: count,
				oldestQueuedAgeMs: ageMs,
				oldestCreatedAt: new Date(now - ageMs).toISOString(),
				truncated: false,
				scanRotated: false,
				cycleComplete: false,
			};
			return {
				setDepth(next) {
					currentDepth = next;
				},
				isConfigured: jest.fn(() => true),
				getBacklogDepth: jest.fn(async ({ now: probeNow }) => {
					if (currentDepth.durableQueuedCount === 0) {
						return {
							durableQueuedCount: 0,
							oldestQueuedAgeMs: null,
							oldestCreatedAt: null,
							truncated: false,
							scanRotated: false,
							cycleComplete: false,
						};
					}
					const createdMs = Date.parse(currentDepth.oldestCreatedAt);
					return {
						...currentDepth,
						oldestQueuedAgeMs: Math.max(0, probeNow - createdMs),
					};
				}),
			};
		}

		it('elects one lease holder under concurrent multi-replica contention and converges status', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repoA = createAgedRepo(t0, 700000);
			const repoB = createAgedRepo(t0, 700000);
			const repoC = createAgedRepo(t0, 700000);
			const notifyA = jest.fn().mockResolvedValue({ success: true });
			const notifyB = jest.fn().mockResolvedValue({ success: true });
			const notifyC = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 60000, notifyAdmin: notifyA });
			const serviceB = new JobBacklogService({ repository: repoB, firestore, replicaId: 'replica-b', leaseMs: 60000, notifyAdmin: notifyB });
			const serviceC = new JobBacklogService({ repository: repoC, firestore, replicaId: 'replica-c', leaseMs: 60000, notifyAdmin: notifyC });

			await Promise.all([serviceA.probe(t0), serviceB.probe(t0), serviceC.probe(t0)]);

			const totalAlerts = notifyA.mock.calls.length + notifyB.mock.calls.length + notifyC.mock.calls.length;
			expect(totalAlerts).toBe(1);

			// A follow-up probe on the non-holders converges their shared alert state.
			await Promise.all([serviceA.probe(t0 + 1000), serviceB.probe(t0 + 1000), serviceC.probe(t0 + 1000)]);
			expect(notifyA.mock.calls.length + notifyB.mock.calls.length + notifyC.mock.calls.length).toBe(1);

			const statuses = [serviceA.getStatus(), serviceB.getStatus(), serviceC.getStatus()];
			const holders = statuses.filter((s) => s.backlogAlert.isLeaseHolder === true);
			expect(holders).toHaveLength(1);
			for (const status of statuses) {
				expect(status.backlogAlert.active).toBe(true);
				expect(status.backlogAlert.pagedAt).toBe(new Date(t0).toISOString());
			}
		});

		it('respects cooldown across replicas, re-pages once on expiry, and sends one all-clear on recovery', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repoA = createAgedRepo(t0, 700000);
			const repoB = createAgedRepo(t0, 700000);
			const notifyA = jest.fn().mockResolvedValue({ success: true });
			const notifyB = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 120000, notifyAdmin: notifyA });
			const serviceB = new JobBacklogService({ repository: repoB, firestore, replicaId: 'replica-b', leaseMs: 120000, notifyAdmin: notifyB });

			await serviceA.probe(t0);
			await serviceB.probe(t0 + 5000);
			expect(notifyA).toHaveBeenCalledTimes(1);
			expect(notifyB).toHaveBeenCalledTimes(0);

			// Mid-cooldown: neither replica re-pages.
			await serviceA.probe(t0 + 300000);
			await serviceB.probe(t0 + 305000);
			expect(notifyA).toHaveBeenCalledTimes(1);
			expect(notifyB).toHaveBeenCalledTimes(0);

			// Past cooldown: holder re-pages exactly once.
			const tCooldown = t0 + 900000;
			await Promise.all([serviceA.probe(tCooldown), serviceB.probe(tCooldown)]);
			expect(notifyA.mock.calls.length + notifyB.mock.calls.length).toBe(2);
			expect(notifyA.mock.calls.every(([p]) => p.type === 'backlog_alert')).toBe(true);
			expect(notifyB).toHaveBeenCalledTimes(0);

			// Backlog drains: all replicas probe, exactly one all-clear is sent, both converge.
			repoA.setDepth({ durableQueuedCount: 0 });
			repoB.setDepth({ durableQueuedCount: 0 });
			const tRecover = tCooldown + 60000;
			await Promise.all([serviceA.probe(tRecover), serviceB.probe(tRecover)]);
			await serviceB.probe(tRecover + 1000);

			const allCalls = [...notifyA.mock.calls, ...notifyB.mock.calls].map(([p]) => p.type);
			expect(allCalls.filter((t) => t === 'backlog_recovery')).toHaveLength(1);
			expect(serviceA.getStatus().backlogAlert.active).toBe(false);
			expect(serviceB.getStatus().backlogAlert.active).toBe(false);
			expect(serviceA.getStatus().backlogAlert.lastRecoveryAt).toBe(new Date(tRecover).toISOString());
			expect(serviceB.getStatus().backlogAlert.lastRecoveryAt).toBe(new Date(tRecover).toISOString());
		});

		it('fails over after bounded lease expiry when holder dies mid-send without silencing paging', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repoA = createAgedRepo(t0, 700000);
			const repoB = createAgedRepo(t0, 700000);

			// Simulate replica A acquiring the lease and dying/crashing during send (never commits).
			const notifyA = jest.fn().mockRejectedValue(new Error('SIGKILL simulated'));
			const notifyB = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 30000, notifyAdmin: notifyA });
			const serviceB = new JobBacklogService({ repository: repoB, firestore, replicaId: 'replica-b', leaseMs: 30000, notifyAdmin: notifyB });

			await serviceA.probe(t0);
			expect(notifyA).toHaveBeenCalledTimes(1);
			expect(serviceA.getStatus().backlogAlert.active).toBe(false);

			// Before leaseMs expires, replica B respects the lease and does not take over.
			await serviceB.probe(t0 + 20000);
			expect(serviceB.getStatus().backlogAlert.isLeaseHolder).toBe(false);
			expect(notifyB).toHaveBeenCalledTimes(0);

			// After bounded lease expiry, replica B takes over and delivers the page.
			await serviceB.probe(t0 + 30001);
			expect(serviceB.getStatus().backlogAlert.isLeaseHolder).toBe(true);
			expect(notifyB).toHaveBeenCalledTimes(1);
			expect(serviceB.getStatus().backlogAlert.active).toBe(true);
		});

		it('releases the lease on graceful stop() so a peer takes over immediately', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repoA = createAgedRepo(t0, 700000);
			const repoB = createAgedRepo(t0, 700000);
			const notifyA = jest.fn().mockResolvedValue({ success: true });
			const notifyB = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 120000, notifyAdmin: notifyA });
			const serviceB = new JobBacklogService({ repository: repoB, firestore, replicaId: 'replica-b', leaseMs: 120000, notifyAdmin: notifyB });

			await serviceA.probe(t0);
			expect(serviceA.getStatus().backlogAlert.isLeaseHolder).toBe(true);

			await serviceA.stop({ drain: true });
			expect(serviceA.getStatus().backlogAlert.isLeaseHolder).toBe(false);

			// Even within the original 120s window, replica B immediately acquires the released lease.
			await serviceB.probe(t0 + 5000);
			expect(serviceB.getStatus().backlogAlert.isLeaseHolder).toBe(true);
		});

		it('fences a stalled sender whose lease expired before committing', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repoA = createAgedRepo(t0, 700000);
			const repoB = createAgedRepo(t0, 700000);

			let resolveStalledA;
			let markNotifyAEntered;
			const notifyAEntered = new Promise((resolve) => {
				markNotifyAEntered = resolve;
			});
			const notifyA = jest.fn(() => {
				markNotifyAEntered();
				return new Promise((resolve) => {
					resolveStalledA = resolve;
				});
			});
			const notifyB = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 30000, notifyAdmin: notifyA });
			const serviceB = new JobBacklogService({ repository: repoB, firestore, replicaId: 'replica-b', leaseMs: 30000, notifyAdmin: notifyB });

			const probeAPromise = serviceA.probe(t0);
			await notifyAEntered;
			expect(notifyA).toHaveBeenCalledTimes(1);

			// Lease expires while replica A is paused; replica B takes over, sends, and commits at t0 + 35000.
			const tB = t0 + 35000;
			await serviceB.probe(tB);
			expect(notifyB).toHaveBeenCalledTimes(1);
			expect(serviceB.getStatus().backlogAlert.pagedAt).toBe(new Date(tB).toISOString());

			// Now replica A wakes up and finishes; its fenced commit must NOT overwrite replica B's lease or pagedAt.
			resolveStalledA({ success: true });
			await probeAPromise;

			expect(serviceA.getStatus().backlogAlert.isLeaseHolder).toBe(false);
			expect(serviceA.getStatus().backlogAlert.pagedAt).toBe(new Date(tB).toISOString());
			expect(firestore._store.get('jobBacklogMonitorLocks/singleton').lockedBy).toBe('replica-b');
		});

		it('converges /api/status state via syncSharedState() before a replica has probed', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repoA = createAgedRepo(t0, 700000);
			const notifyA = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 60000, notifyAdmin: notifyA });
			const serviceCold = new JobBacklogService({ repository: createAgedRepo(t0, 700000), firestore, replicaId: 'replica-cold', leaseMs: 60000 });

			await serviceA.probe(t0);
			expect(serviceCold.getStatus().backlogAlert.active).toBe(false);

			await serviceCold.syncSharedState({ now: t0 + 1000 });
			expect(serviceCold.getStatus().backlogAlert).toEqual({
				active: true,
				thresholdMs: 600000,
				pagedAt: new Date(t0).toISOString(),
				lastRecoveryAt: null,
				isLeaseHolder: false,
			});
		});

		it('skips Firestore reads in syncSharedState() when the backlog monitor is disabled', async () => {
			process.env.ENABLE_JOB_BACKLOG_MONITOR = 'false';
			const firestore = createTransactionalFirestoreMock();
			const collectionSpy = jest.spyOn(firestore, 'collection');
			const service = new JobBacklogService({ firestore });

			const res = await service.syncSharedState();
			expect(res).toBeNull();
			expect(collectionSpy).not.toHaveBeenCalled();
		});

		it('prevents non-holder blip duplicates while failing open after known lease expiry on Firestore outage', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repoA = createAgedRepo(t0, 500000);
			const repoB = createAgedRepo(t0, 500000);
			const notifyA = jest.fn().mockResolvedValue({ success: true });
			const notifyB = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 30000, notifyAdmin: notifyA });
			const serviceB = new JobBacklogService({ repository: repoB, firestore, replicaId: 'replica-b', leaseMs: 30000, notifyAdmin: notifyB });

			await serviceA.probe(t0);
			await serviceB.probe(t0 + 1000);
			expect(serviceB.getStatus().backlogAlert.isLeaseHolder).toBe(false);

			// Backlog later crosses threshold while Firestore coordination is unavailable.
			repoB.setDepth({
				durableQueuedCount: 3,
				oldestQueuedAgeMs: 700000,
				oldestCreatedAt: new Date(t0 + 10000 - 700000).toISOString(),
				truncated: false,
				scanRotated: false,
				cycleComplete: false,
			});

			// While replica A's known lease is still unexpired, a transient Firestore blip does not promote replica B.
			jest.spyOn(firestore, 'runTransaction').mockRejectedValue(new Error('Firestore unavailable'));
			await serviceB.probe(t0 + 10000);
			expect(serviceB.getStatus().backlogAlert.isLeaseHolder).toBe(false);
			expect(notifyB).toHaveBeenCalledTimes(0);

			// Once the known peer lease would have expired, replica B fails open so paging is not silenced forever.
			await serviceB.probe(t0 + 105000);
			expect(serviceB.getStatus().backlogAlert.isLeaseHolder).toBe(true);
			expect(notifyB).toHaveBeenCalledTimes(1);
		});

		it('coalesces, throttles, and generation-fences syncSharedState() reads', async () => {
			const t0 = 1700000000000;
			let resolveFirstGet;
			const getSpy = jest.fn()
				.mockImplementationOnce(() => new Promise((resolve) => {
					resolveFirstGet = resolve;
				}))
				.mockResolvedValue({
					exists: true,
					data: () => ({
						hasActiveAlert: true,
						lastPagedAt: new Date(t0 + 6000).toISOString(),
						lastRecoveryAt: null,
						lockedBy: 'replica-a',
						lockedUntil: new Date(t0 + 60000).toISOString(),
					}),
				});

			const firestore = {
				collection: () => ({
					doc: () => ({
						get: getSpy,
					}),
				}),
			};
			const service = new JobBacklogService({ firestore, replicaId: 'replica-cold' });

			// Concurrent callers share one single-flight Firestore read.
			const p1 = service.syncSharedState({ now: t0 });
			const p2 = service.syncSharedState({ now: t0 + 100 });
			expect(getSpy).toHaveBeenCalledTimes(1);

			// If a newer local/probe transition occurs while sync is in flight, stale snapshot must not overwrite it.
			service._applyLocalAlertTransition('alert', t0 + 500);
			resolveFirstGet({
				exists: true,
				data: () => ({
					hasActiveAlert: false,
					lastPagedAt: null,
					lastRecoveryAt: new Date(t0 - 1000).toISOString(),
					lockedBy: 'replica-a',
					lockedUntil: new Date(t0 + 60000).toISOString(),
				}),
			});
			await Promise.all([p1, p2]);
			expect(service.getStatus().backlogAlert.active).toBe(true);
			expect(service.getStatus().backlogAlert.pagedAt).toBe(new Date(t0 + 500).toISOString());

			// Within the 5s throttle window, repeated calls reuse cached sync data without another read.
			await service.syncSharedState({ now: t0 + 2000 });
			expect(getSpy).toHaveBeenCalledTimes(1);

			// Past the throttle window, a fresh read converges the shared state.
			await service.syncSharedState({ now: t0 + 6000 });
			expect(getSpy).toHaveBeenCalledTimes(2);
			expect(service.getStatus().backlogAlert.pagedAt).toBe(new Date(t0 + 6000).toISOString());
		});

		it('samples a fresh post-I/O clock for coordinator lease acquisition when probe() has no explicit clock', async () => {
			const tStart = 1700000000000;
			const tAfterIo = tStart + 25000;
			const firestore = createTransactionalFirestoreMock();
			let currentNow = tStart;
			const dateNowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNow);
			const repo = {
				isConfigured: () => true,
				getBacklogDepth: jest.fn(async () => {
					// Simulate slow durable probe I/O advancing wall clock before lease acquisition.
					currentNow = tAfterIo;
					return {
						durableQueuedCount: 1,
						oldestQueuedAgeMs: 700000,
						oldestCreatedAt: new Date(tStart - 700000).toISOString(),
						truncated: false,
						scanRotated: false,
						cycleComplete: false,
					};
				}),
			};
			const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
			const service = new JobBacklogService({ repository: repo, firestore, replicaId: 'replica-a', leaseMs: 30000, notifyAdmin });

			try {
				await service.probe();
				const stored = firestore._store.get('jobBacklogMonitorLocks/singleton');
				expect(stored.lockedUntil).toBe(new Date(tAfterIo + 30000).toISOString());
				expect(service.getStatus().backlogAlert.isLeaseHolder).toBe(true);
			} finally {
				dateNowSpy.mockRestore();
			}
		});

		it('fences an in-flight syncSharedState() snapshot when stop() releases the local lease', async () => {
			const t0 = 1700000000000;
			let resolveGet;
			const firestore = {
				collection: () => ({
					doc: () => ({
						get: jest.fn(() => new Promise((resolve) => {
							resolveGet = resolve;
						})),
					}),
				}),
			};
			const service = new JobBacklogService({ firestore, replicaId: 'replica-a' });
			service.isLeaseHolder = true;

			const syncPromise = service.syncSharedState({ now: t0 });
			await service.stop();
			expect(service.getStatus().backlogAlert.isLeaseHolder).toBe(false);

			resolveGet({
				exists: true,
				data: () => ({
					hasActiveAlert: true,
					lastPagedAt: new Date(t0).toISOString(),
					lastRecoveryAt: null,
					lockedBy: 'replica-a',
					lockedUntil: new Date(t0 + 60000).toISOString(),
				}),
			});
			await syncPromise;
			expect(service.getStatus().backlogAlert.isLeaseHolder).toBe(false);
		});

		it('preserves and reconciles unpersisted confirmed local transitions across Firestore outage recovery', async () => {
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			const repo = createAgedRepo(t0, 700000);
			const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
			const service = new JobBacklogService({ repository: repo, firestore, replicaId: 'replica-a', leaseMs: 60000, notifyAdmin });

			// First probe hits Firestore failure -> fail-open delivers page and records confirmed local transition.
			const txSpy = jest.spyOn(firestore, 'runTransaction').mockRejectedValueOnce(new Error('Firestore transient failure'));
			await service.probe(t0);
			expect(notifyAdmin).toHaveBeenCalledTimes(1);
			expect(service.getStatus().backlogAlert).toMatchObject({
				active: true,
				pagedAt: new Date(t0).toISOString(),
			});

			// Next probe recovers Firestore coordination; persisted doc must adopt the local transition instead of resetting it.
			txSpy.mockRestore();
			await service.probe(t0 + 60000);
			expect(notifyAdmin).toHaveBeenCalledTimes(1);
			expect(service.getStatus().backlogAlert).toMatchObject({
				active: true,
				pagedAt: new Date(t0).toISOString(),
				isLeaseHolder: true,
			});
			expect(firestore._store.get('jobBacklogMonitorLocks/singleton')).toMatchObject({
				hasActiveAlert: true,
				lastPagedAt: new Date(t0).toISOString(),
			});

			// Now simulate post-send transition commit failure on recovery; next probe must preserve and persist recovery.
			repo.setDepth({ durableQueuedCount: 0 });
			jest.spyOn(firestore, 'runTransaction')
				.mockImplementationOnce(firestore.runTransaction.bind(firestore))
				.mockRejectedValueOnce(new Error('Transition commit failed'));
			await service.probe(t0 + 120000);
			expect(notifyAdmin).toHaveBeenCalledTimes(2);
			expect(service.getStatus().backlogAlert.active).toBe(false);

			await service.probe(t0 + 180000);
			expect(notifyAdmin).toHaveBeenCalledTimes(2);
			expect(firestore._store.get('jobBacklogMonitorLocks/singleton')).toMatchObject({
				hasActiveAlert: false,
				lastRecoveryAt: new Date(t0 + 120000).toISOString(),
			});
		});

		it('does not launch another syncSharedState() read while a timed-out read is still outstanding', async () => {
			process.env.JOB_BACKLOG_PROBE_TIMEOUT_MS = '1000';
			let resolveHangingGet;
			const getSpy = jest.fn()
				.mockImplementationOnce(() => new Promise((resolve) => {
					resolveHangingGet = resolve;
				}))
				.mockResolvedValue({
					exists: true,
					data: () => ({
						hasActiveAlert: true,
						lastPagedAt: new Date(1700000000000).toISOString(),
						lastRecoveryAt: null,
						lockedBy: 'replica-a',
						lockedUntil: new Date(1700000060000).toISOString(),
					}),
				});
			const firestore = {
				collection: () => ({
					doc: () => ({
						get: getSpy,
					}),
				}),
			};
			const service = new JobBacklogService({ firestore, replicaId: 'replica-cold' });

			jest.useFakeTimers();
			try {
				const firstSync = service.syncSharedState();
				await jest.advanceTimersByTimeAsync(1100);
				await firstSync;
				expect(getSpy).toHaveBeenCalledTimes(1);

				// Previous read is still hanging in the background; second call must skip without stacking a new read.
				const secondSync = await service.syncSharedState();
				expect(secondSync).toBeNull();
				expect(getSpy).toHaveBeenCalledTimes(1);

				// Once the hanging read finally settles, a subsequent sync can run again.
				resolveHangingGet({ exists: false, data: () => undefined });
				await Promise.resolve();
				await Promise.resolve();

				await service.syncSharedState();
				expect(getSpy).toHaveBeenCalledTimes(2);
				expect(service.getStatus().backlogAlert.active).toBe(true);
			} finally {
				jest.useRealTimers();
			}
		});

		it('does not stack coordinator transactions while a timed-out transaction is still outstanding', async () => {
			process.env.JOB_BACKLOG_PROBE_TIMEOUT_MS = '1000';
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			let resolveHangingTx;
			const origRunTx = firestore.runTransaction.bind(firestore);
			const txSpy = jest.spyOn(firestore, 'runTransaction')
				.mockImplementationOnce(() => new Promise((resolve) => {
					resolveHangingTx = resolve;
				}))
				.mockImplementation(origRunTx);
			const repo = createAgedRepo(t0, 700000);
			const notifyAdmin = jest.fn().mockResolvedValue({ success: true });
			const service = new JobBacklogService({ repository: repo, firestore, replicaId: 'replica-a', leaseMs: 60000, notifyAdmin });

			jest.useFakeTimers();
			try {
				// First probe times out waiting on runTransaction -> fails open and delivers once.
				const p1 = service.probe(t0);
				await jest.advanceTimersByTimeAsync(1100);
				await p1;
				expect(txSpy).toHaveBeenCalledTimes(1);
				expect(notifyAdmin).toHaveBeenCalledTimes(1);

				// Second probe while the first runTransaction is still hanging -> skips starting a second transaction.
				await service.probe(t0 + 60000);
				expect(txSpy).toHaveBeenCalledTimes(1);
				expect(notifyAdmin).toHaveBeenCalledTimes(1);

				// Once the hanging transaction settles, subsequent probes resume coordination cleanly.
				resolveHangingTx({ coordinated: true, isLeaseHolder: false, leaseToken: null, state: {} });
				await Promise.resolve();
				await Promise.resolve();

				await service.probe(t0 + 120000);
				expect(txSpy).toHaveBeenCalledTimes(2);
				expect(firestore._store.get('jobBacklogMonitorLocks/singleton')).toMatchObject({
					lockedBy: 'replica-a',
					hasActiveAlert: true,
				});
			} finally {
				jest.useRealTimers();
			}
		});

		it('yields paging ownership when a holder durable read fails or stalls so a healthy peer takes over', async () => {
			process.env.JOB_BACKLOG_PROBE_TIMEOUT_MS = '1000';
			const t0 = 1700000000000;
			const firestore = createTransactionalFirestoreMock();
			let resolveHangingDepth;
			const repoA = {
				isConfigured: () => true,
				getBacklogDepth: jest.fn()
					// Initial sweep succeeds while queue is young -> replica A acquires the lease.
					.mockResolvedValueOnce({
						durableQueuedCount: 1,
						oldestQueuedAgeMs: 60000,
						oldestCreatedAt: new Date(t0 - 60000).toISOString(),
						truncated: false,
						scanRotated: false,
						cycleComplete: false,
					})
					// Next sweep hangs past probe timeout -> durable read remains outstanding.
					.mockImplementationOnce(() => new Promise((resolve) => {
						resolveHangingDepth = resolve;
					})),
			};
			const repoB = createAgedRepo(t0, 700000);
			const notifyA = jest.fn().mockResolvedValue({ success: true });
			const notifyB = jest.fn().mockResolvedValue({ success: true });

			const serviceA = new JobBacklogService({ repository: repoA, firestore, replicaId: 'replica-a', leaseMs: 80000, notifyAdmin: notifyA });
			const serviceB = new JobBacklogService({ repository: repoB, firestore, replicaId: 'replica-b', leaseMs: 80000, notifyAdmin: notifyB });

			jest.useFakeTimers();
			try {
				await serviceA.probe(t0);
				expect(serviceA.getStatus().backlogAlert.isLeaseHolder).toBe(true);
				expect(notifyA).toHaveBeenCalledTimes(0);

				// Replica A's durable read stalls and times out -> A yields ownership instead of clinging to the lease.
				const pStall = serviceA.probe(t0 + 60000);
				await jest.advanceTimersByTimeAsync(1100);
				await pStall;
				expect(serviceA.getStatus().backlogAlert.isLeaseHolder).toBe(false);

				// Healthy replica B observes the aged backlog and takes over immediately to page the operator.
				await serviceB.probe(t0 + 61000);
				expect(serviceB.getStatus().backlogAlert.isLeaseHolder).toBe(true);
				expect(notifyB).toHaveBeenCalledTimes(1);

				// Even while A's earlier durable read stays hung across another sweep, A does not steal ownership back.
				await serviceA.probe(t0 + 120000);
				expect(serviceA.getStatus().backlogAlert.isLeaseHolder).toBe(false);
				expect(firestore._store.get('jobBacklogMonitorLocks/singleton').lockedBy).toBe('replica-b');

				resolveHangingDepth({ durableQueuedCount: 0, oldestQueuedAgeMs: null, oldestCreatedAt: null });
				await Promise.resolve();
			} finally {
				jest.useRealTimers();
			}
		});
	});

	describe('OpenClaw PR preview isolation (#1632)', () => {
		const previewCases = [
			{
				label: 'explicit OPENCLAW_PREVIEW=true with ENABLE_JOB_BACKLOG_MONITOR unset',
				env: { OPENCLAW_PREVIEW: 'true' },
				deleteKeys: ['ENABLE_JOB_BACKLOG_MONITOR', 'FIRESTORE_EMULATOR_HOST'],
			},
			{
				label: 'explicit OPENCLAW_PREVIEW=true with ENABLE_JOB_BACKLOG_MONITOR=true inherited',
				env: { OPENCLAW_PREVIEW: 'true', ENABLE_JOB_BACKLOG_MONITOR: 'true' },
				deleteKeys: ['FIRESTORE_EMULATOR_HOST'],
			},
			{
				label: 'PM2 PR identity with shared Firestore',
				env: {
					pm_id: '7',
					name: 'cabros-bot-pr-1632',
					pm_cwd: '/srv/cabros-bot/pr-1632',
					IS_PULL_REQUEST: 'true',
					ENABLE_JOB_BACKLOG_MONITOR: 'true',
				},
				deleteKeys: ['RENDER', 'OPENCLAW_PREVIEW', 'OPENCLAW_IS_PREVIEW', 'FIRESTORE_EMULATOR_HOST'],
			},
			{
				label: 'whitespace-only FIRESTORE_EMULATOR_HOST in OpenClaw preview',
				env: {
					OPENCLAW_PREVIEW: 'true',
					ENABLE_JOB_BACKLOG_MONITOR: 'true',
					FIRESTORE_EMULATOR_HOST: '   ',
				},
				deleteKeys: [],
			},
		];

		it.each(previewCases)('keeps monitor off before scheduling timers for $label', async ({ env, deleteKeys }) => {
			for (const key of deleteKeys) {
				delete process.env[key];
			}
			Object.assign(process.env, env);

			const firestore = {
				runTransaction: jest.fn(),
				collection: jest.fn(),
			};
			const repo = {
				isConfigured: () => true,
				getBacklogDepth: jest.fn().mockResolvedValue({
					durableQueuedCount: 0,
					oldestQueuedAgeMs: null,
					oldestCreatedAt: null,
				}),
			};
			const service = new JobBacklogService({ repository: repo, firestore, replicaId: 'preview-replica' });
			const probeSpy = jest.spyOn(service, 'probe');

			jest.useFakeTimers();
			try {
				expect(service.isEnabled()).toBe(false);
				service.startMonitor();

				expect(service.running).toBe(false);
				expect(service.timer).toBeNull();
				expect(service.getStatus()).toEqual(expect.objectContaining({
					enabled: false,
					running: false,
				}));

				await jest.advanceTimersByTimeAsync(180000);
				expect(probeSpy).not.toHaveBeenCalled();
				expect(repo.getBacklogDepth).not.toHaveBeenCalled();
				expect(firestore.runTransaction).not.toHaveBeenCalled();
			} finally {
				await service.stop();
				jest.useRealTimers();
			}
		});

		it('keeps monitor enabled in preview when FIRESTORE_EMULATOR_HOST is configured', () => {
			process.env.OPENCLAW_PREVIEW = 'true';
			process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
			delete process.env.ENABLE_JOB_BACKLOG_MONITOR;

			const service = new JobBacklogService({
				repository: { isConfigured: () => false },
				firestore: null,
			});

			expect(service.isEnabled()).toBe(true);
		});

		it('preserves default-on non-preview production behavior and explicit false disable', () => {
			delete process.env.OPENCLAW_PREVIEW;
			delete process.env.OPENCLAW_IS_PREVIEW;
			delete process.env.OPENCLAW_PREVIEW_NAME;
			delete process.env.OPENCLAW_BRANCH_NAME;
			delete process.env.IS_PULL_REQUEST;
			delete process.env.pm_id;
			delete process.env.pm_cwd;
			delete process.env.FIRESTORE_EMULATOR_HOST;
			delete process.env.ENABLE_JOB_BACKLOG_MONITOR;
			process.env.NODE_ENV = 'production';

			const service = new JobBacklogService({
				repository: { isConfigured: () => false },
				firestore: null,
			});

			expect(service.isEnabled()).toBe(true);
			process.env.ENABLE_JOB_BACKLOG_MONITOR = 'false';
			expect(service.isEnabled()).toBe(false);
		});
	});
});
