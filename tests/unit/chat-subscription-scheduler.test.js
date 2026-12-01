'use strict';

const {
	ChatSubscriptionSchedulerService,
} = require('../../src/services/chatSubscriptions/ChatSubscriptionSchedulerService');

describe('ChatSubscriptionSchedulerService', () => {
	let service;
	let savedEnv;
	let mockJobService;
	let mockSubscriptionService;

	beforeEach(() => {
		savedEnv = { ...process.env };
		process.env.ENABLE_CHAT_SUBSCRIPTION_SCHEDULER = 'true';
		process.env.CHAT_SUBSCRIPTION_SCHEDULER_ROLE = 'web';
		process.env.CHAT_SUBSCRIPTION_SCHEDULER_INTERVAL_MS = '60000';
		process.env.CHAT_SUBSCRIPTION_SCHEDULER_BATCH_LIMIT = '5';

		mockJobService = {
			createJob: jest.fn(async (type, payload) => ({ jobId: `job-${type}`, status: 'pending' })),
		};
		mockSubscriptionService = {
			listSubscriptions: jest.fn(async () => []),
			markRunResult: jest.fn(async () => true),
		};

		service = new ChatSubscriptionSchedulerService({
			subscriptionService: mockSubscriptionService,
			jobService: mockJobService,
			workerId: 'test-worker',
		});
	});

	afterEach(() => {
		process.env = savedEnv;
		jest.clearAllMocks();
	});

	it('reports enabled status with scheduler role', () => {
		expect(service.isEnabled()).toBe(true);
		expect(service.getWorkerRole()).toBe('web');
		const status = service.getStatus();
		expect(status.enabled).toBe(true);
		expect(status.role).toBe('web');
	});

	it('returns disabled status when role=disabled', () => {
		process.env.CHAT_SUBSCRIPTION_SCHEDULER_ROLE = 'disabled';
		const status = service.getStatus();
		expect(status.ready).toBe(false);
		expect(status.status).toBe('disabled');
	});

	it('returns disabled status when feature flag is off', () => {
		process.env.ENABLE_CHAT_SUBSCRIPTION_SCHEDULER = 'false';
		const status = service.getStatus();
		expect(status.ready).toBe(false);
		expect(status.status).toBe('disabled');
	});

	it('reports ready when enabled with role=worker without local web loop', () => {
		process.env.CHAT_SUBSCRIPTION_SCHEDULER_ROLE = 'worker';
		const status = service.getStatus();
		expect(status.ready).toBe(true);
		expect(status.status).toBe('ready');
		expect(status.running).toBe(false);
	});

	it('clears nextSweepAt when stopWorker stops an active scheduler', async () => {
		await service.startWorker({ source: 'web' });
		expect(service.nextSweepAt).not.toBeNull();
		await service.stopWorker();
		expect(service.nextSweepAt).toBeNull();
	});

	it('executes due scanner subscriptions through the job service', async () => {
		mockSubscriptionService.listSubscriptions.mockResolvedValueOnce([
			{
				subscriptionId: 'sub-1',
				chatId: 'chat-1',
				type: 'scanner',
				params: { exchange: 'BINANCE', timeframe: '4h', scans: ['top_gainers', 'top_losers'] },
				intervalMs: 4 * 3600 * 1000,
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			},
		]);
		await service._runSweep();
		expect(mockJobService.createJob).toHaveBeenCalledTimes(1);
		const [type, payload] = mockJobService.createJob.mock.calls[0];
		expect(type).toBe('market-scanner');
		expect(payload.channels).toEqual(['telegram']);
		expect(payload.telegramChatId).toBe('chat-1');
		expect(payload.scans).toEqual(['top_gainers', 'top_losers']);
		expect(mockSubscriptionService.markRunResult).toHaveBeenCalledWith(expect.objectContaining({
			chatId: 'chat-1',
			subscriptionId: 'sub-1',
			jobId: 'job-market-scanner',
		}));
	});

	it('executes due analysis subscriptions through the job service', async () => {
		mockSubscriptionService.listSubscriptions.mockResolvedValueOnce([
			{
				subscriptionId: 'sub-2',
				chatId: 'chat-2',
				type: 'analysis',
				params: { exchange: 'BINANCE', timeframe: '1D', symbols: ['BINANCE:BTCUSDT'] },
				intervalMs: 24 * 3600 * 1000,
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			},
		]);
		await service._runSweep();
		expect(mockJobService.createJob).toHaveBeenCalledTimes(1);
		const [type, payload] = mockJobService.createJob.mock.calls[0];
		expect(type).toBe('expanded-analysis');
		expect(payload.symbols).toEqual(['BINANCE:BTCUSDT']);
	});

	it('skips subscriptions whose nextRunAt is in the future', async () => {
		mockSubscriptionService.listSubscriptions.mockResolvedValueOnce([
			{
				subscriptionId: 'sub-3',
				chatId: 'chat-3',
				type: 'scanner',
				params: { exchange: 'BINANCE', timeframe: '4h', scans: ['top_gainers'] },
				intervalMs: 4 * 3600 * 1000,
				nextRunAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			},
		]);
		await service._runSweep();
		expect(mockJobService.createJob).not.toHaveBeenCalled();
	});

	it('counts failed executions without throwing and advances nextRunAt', async () => {
		mockSubscriptionService.listSubscriptions.mockResolvedValueOnce([
			{
				subscriptionId: 'sub-fail',
				chatId: 'chat-x',
				type: 'unknown',
				params: {},
				intervalMs: 4 * 3600 * 1000,
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			},
		]);
		await service._runSweep();
		expect(service.lastRunErrorCount).toBe(1);
		expect(service.lastRunExecutedCount).toBe(0);
		expect(mockSubscriptionService.markRunResult).toHaveBeenCalledWith(expect.objectContaining({
			chatId: 'chat-x',
			subscriptionId: 'sub-fail',
			jobId: null,
		}));
	});

	it('gates startWorker by source against CHAT_SUBSCRIPTION_SCHEDULER_ROLE', async () => {
		process.env.CHAT_SUBSCRIPTION_SCHEDULER_ROLE = 'worker';
		expect(await service.startWorker({ source: 'web' })).toBe(false);
		expect(service.running).toBe(false);

		expect(await service.startWorker({ source: 'worker' })).toBe(true);
		expect(service.running).toBe(true);
		await service.stopWorker();

		process.env.CHAT_SUBSCRIPTION_SCHEDULER_ROLE = 'web';
		expect(await service.startWorker({ source: 'worker' })).toBe(false);
		expect(service.running).toBe(false);
	});

	it('halts _runSweep and increments leaseHeldSkipCount when lease ownership is lost before execution', async () => {
		mockSubscriptionService.listSubscriptions.mockResolvedValueOnce([
			{
				subscriptionId: 'sub-lease-1',
				chatId: 'chat-1',
				type: 'scanner',
				params: { exchange: 'BINANCE', timeframe: '4h', scans: ['top_gainers'] },
				intervalMs: 4 * 3600 * 1000,
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			},
			{
				subscriptionId: 'sub-lease-2',
				chatId: 'chat-2',
				type: 'scanner',
				params: { exchange: 'BINANCE', timeframe: '4h', scans: ['top_losers'] },
				intervalMs: 4 * 3600 * 1000,
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			},
		]);
		const acquireSpy = jest.spyOn(service, '_acquireSweepLease').mockResolvedValueOnce({ acquired: true, reason: 'acquired' });
		const renewSpy = jest.spyOn(service, '_renewSweepLease')
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);

		await service._runSweep();

		expect(acquireSpy).toHaveBeenCalledTimes(1);
		expect(renewSpy).toHaveBeenCalledTimes(2);
		expect(mockJobService.createJob).toHaveBeenCalledTimes(1);
		expect(service.lastRunExecutedCount).toBe(1);
		expect(service.leaseHeldSkipCount).toBe(1);
	});

	it('_renewSweepLease returns false when Firestore lock is owned by another worker', async () => {
		let isolatedRenewed = true;
		await jest.isolateModulesAsync(async () => {
			const fc = require('../../src/services/storage/firestoreConfig');
			jest.spyOn(fc, 'isFirestoreConfigured').mockReturnValue(true);
			const storage = require('../../src/services/storage/AlertStorageService');
			jest.spyOn(storage, 'getFirestore').mockReturnValue({
				collection: () => ({
					doc: () => ({ id: 'sweep' }),
				}),
				runTransaction: async (fn) => fn({
					get: async () => ({
						exists: true,
						data: () => ({ ownerId: 'other-worker' }),
					}),
					set: jest.fn(),
				}),
			});
			const { ChatSubscriptionSchedulerService: IsolatedCls } = require('../../src/services/chatSubscriptions/ChatSubscriptionSchedulerService');
			const isolated = new IsolatedCls({ workerId: 'worker-a' });
			isolatedRenewed = await isolated._renewSweepLease();
		});
		expect(isolatedRenewed).toBe(false);
	});

	it('skips creating a job for a queued candidate cancelled mid-sweep while an earlier candidate is executing', async () => {
		const { ChatSubscriptionService } = require('../../src/services/chatSubscriptions/ChatSubscriptionService');
		const realSubService = new ChatSubscriptionService({ minIntervalMs: 60 * 1000 });
		const first = await realSubService.createSubscription({
			chatId: 'chat-cancel-race-1',
			type: 'scanner',
			params: { scans: 'top_gainers' },
			intervalMs: 60 * 1000,
		});
		const second = await realSubService.createSubscription({
			chatId: 'chat-cancel-race-2',
			type: 'scanner',
			params: { scans: 'top_losers' },
			intervalMs: 60 * 1000,
		});
		// Force both subscriptions due immediately.
		const past = new Date(Date.now() - 5000);
		realSubService._byId.get(first.subscription.subscriptionId).nextRunAt = past;
		realSubService._byId.get(second.subscription.subscriptionId).nextRunAt = past;

		let releaseFirstJob;
		const firstJobStarted = new Promise((resolve) => {
			mockJobService.createJob.mockImplementationOnce(async () => {
				resolve();
				await new Promise((done) => {
					releaseFirstJob = done;
				});
				return { jobId: 'job-first', status: 'pending' };
			});
		});

		const localScheduler = new ChatSubscriptionSchedulerService({
			subscriptionService: realSubService,
			jobService: mockJobService,
			workerId: 'race-worker',
		});

		const sweepPromise = localScheduler._runSweep();
		await firstJobStarted;
		await realSubService.deleteSubscription({
			chatId: 'chat-cancel-race-2',
			subscriptionId: second.subscription.subscriptionId,
		});
		releaseFirstJob();
		await sweepPromise;

		expect(mockJobService.createJob).toHaveBeenCalledTimes(1);
		expect(mockJobService.createJob.mock.calls[0][1].subscriptionId).toBe(first.subscription.subscriptionId);
		expect(localScheduler.lastRunExecutedCount).toBe(1);
	});

	it('records read-health failures and recovery for sweep lease transactions', async () => {
		let snapshotAfterFail = null;
		let snapshotAfterRecover = null;
		await jest.isolateModulesAsync(async () => {
			const fc = require('../../src/services/storage/firestoreConfig');
			jest.spyOn(fc, 'isFirestoreConfigured').mockReturnValue(true);
			const storage = require('../../src/services/storage/AlertStorageService');
			const { firestoreWriteMetricsService } = require('../../src/services/storage/FirestoreWriteMetricsService');
			firestoreWriteMetricsService.resetForTesting();

			let failRead = true;
			jest.spyOn(storage, 'getFirestore').mockReturnValue({
				collection: () => ({
					doc: () => ({ id: 'sweep' }),
				}),
				runTransaction: async (fn) => fn({
					get: async () => {
						if (failRead) {
							throw Object.assign(new Error('lease-secret-path PERMISSION_DENIED'), { code: 7 });
						}
						return { exists: false, data: () => null };
					},
					set: jest.fn(),
				}),
			});

			const { ChatSubscriptionSchedulerService: IsolatedCls } = require('../../src/services/chatSubscriptions/ChatSubscriptionSchedulerService');
			const isolated = new IsolatedCls({ workerId: 'worker-metrics' });
			const lease1 = await isolated._acquireSweepLease();
			expect(lease1).toEqual({ acquired: true, reason: 'fail-open' });
			snapshotAfterFail = firestoreWriteMetricsService.getReadSnapshot();

			failRead = false;
			const lease2 = await isolated._acquireSweepLease();
			expect(lease2).toEqual({ acquired: true, reason: 'acquired' });
			snapshotAfterRecover = firestoreWriteMetricsService.getReadSnapshot();
			firestoreWriteMetricsService.resetForTesting();
		});

		expect(snapshotAfterFail).toMatchObject({
			readHealth: 'degraded',
			readsFailed: 1,
			lastErrorCategory: 'permission_denied',
			byDomain: { chatSubscriptions: { failure: 1, success: 0 } },
		});
		expect(JSON.stringify(snapshotAfterFail)).not.toContain('lease-secret-path');
		expect(snapshotAfterRecover).toMatchObject({
			readHealth: 'healthy',
			readsFailed: 1,
			readsSucceeded: 1,
			consecutiveReadFailures: 0,
			byDomain: { chatSubscriptions: { failure: 1, success: 1 } },
		});
	});
});
