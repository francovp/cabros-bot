'use strict';

const admin = require('firebase-admin');
const http = require('http');
const { JobService } = require('../../src/services/jobs/JobService');
const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const JobRepository = require('../../src/services/jobs/JobRepository');
const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nativeFetch = globalThis.fetch;

jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({
	tradingViewMcpService: {
		analyzeSymbolIdentifier: jest.fn(),
		callMultiTimeframeAnalysis: jest.fn(),
		callScanTool: jest.fn(),
	},
}));

jest.mock('../../src/controllers/webhooks/handlers/alert/alert', () => {
	const mockSend = jest.fn().mockResolvedValue([{ success: true, channel: 'telegram' }]);
	const mockManager = {
		sendToAll: mockSend,
		getEnabledChannels: () => ['telegram'],
	};
	return {
		getNotificationManager: jest.fn(() => mockManager),
		initializeNotificationServices: jest.fn(() => mockManager),
	};
});

describe('JobService Unit Tests', () => {
	let jobService;
	const originalEnv = process.env;

	beforeEach(() => {
		process.env = {
			...originalEnv,
			ENABLE_MARKET_SCANNER: 'true',
		};
		delete process.env.ENABLE_FIRESTORE_JOB_STORAGE;
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		admin.__resetApps();
		admin.__resetCollectionState();
		JobRepository._resetForTesting();
		jest.clearAllMocks();
		jobService = new JobService();
	});

	afterEach(() => {
		process.env = originalEnv;
	});

	describe('createJob', () => {
		it('throws UNSUPPORTED_TYPE for invalid job type', async () => {
			await expect(jobService.createJob('invalid-type', {}))
				.rejects.toThrow('Unsupported job type: invalid-type');
		});

		it('throws FEATURE_DISABLED if market-scanner is requested but disabled', async () => {
			process.env.ENABLE_MARKET_SCANNER = 'false';
			await expect(jobService.createJob('market-scanner', {}))
				.rejects.toThrow('Market scanner is not enabled');
		});

		it('throws validation error if request payload is invalid', async () => {
			await expect(jobService.createJob('expanded-analysis', { symbols: 'not-an-array' }))
				.rejects.toThrow();
		});

		it('throws validation error if timeoutMs is not a positive integer', async () => {
			await expect(jobService.createJob('expanded-analysis', { symbols: ['BINANCE:BTCUSDT'], timeoutMs: 'invalid' }))
				.rejects.toThrow('timeoutMs must be a positive integer');

			await expect(jobService.createJob('expanded-analysis', { symbols: ['BINANCE:BTCUSDT'], timeoutMs: -100 }))
				.rejects.toThrow('timeoutMs must be a positive integer');
		});

		it('creates a job and returns metadata on success', async () => {
			const result = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});

			expect(result.success).toBe(true);
			expect(result.jobId).toBeDefined();
			expect(result.status).toBe('processing');
		});

		it('persists market-scanner scan-specific options for background execution', async () => {
			const metadata = await jobService.createJob('market-scanner', {
				scans: ['rating_filter', 'consecutive_candles_scan'],
				rating: -2,
				pattern_type: 'bearish',
				candle_count: 4,
				min_growth: 1.5,
			});

			const rawJob = await jobService.repository.get(metadata.jobId);
			expect(rawJob.requestMetadata).toEqual(expect.objectContaining({
				rating: -2,
				pattern_type: 'bearish',
				candle_count: 4,
				min_growth: 1.5,
			}));
		});

		it('persists preset destination arrays and restores them for worker delivery', async () => {
			const runBackgroundJobSpy = jest.spyOn(jobService, '_runBackgroundJob').mockResolvedValue();
			const metadata = await jobService.createJob('market-scanner', {
				scans: ['top_gainers'],
				channels: ['telegram'],
				destinations: { telegramChatIds: ['-1001234567890', '-1009876543210'] },
			}, undefined, { scannerPresetId: 'preset-1' });

			expect(runBackgroundJobSpy).toHaveBeenCalledWith(metadata.jobId, expect.any(Object), expect.any(Object), undefined);
			const rawJob = await jobService.repository.get(metadata.jobId);
			expect(rawJob.requestMetadata.destinations).toEqual({
				telegramChatIds: ['-1001234567890', '-1009876543210'],
			});
			expect(rawJob.requestMetadata.scannerPresetId).toBe('preset-1');
			expect(jobService._getRoutingFromJob(rawJob)).toMatchObject({
				channels: ['telegram'],
				destinations: { telegramChatIds: ['-1001234567890', '-1009876543210'] },
			});
			const publicJob = await jobService.getJob(metadata.jobId);
			expect(JSON.stringify(publicJob)).not.toContain('-1001234567890');
			expect(publicJob).not.toHaveProperty('destinations');
		});

		it('does not persist destinations submitted to the general market-scanner job endpoint', async () => {
			const runBackgroundJobSpy = jest.spyOn(jobService, '_runBackgroundJob').mockResolvedValue();
			const metadata = await jobService.createJob('market-scanner', {
				scans: ['top_gainers'],
				channels: ['telegram'],
				destinations: { telegramChatIds: ['-1001234567890'] },
			});

			const rawJob = await jobService.repository.get(metadata.jobId);
			expect(rawJob.requestMetadata).not.toHaveProperty('destinations');
			expect(rawJob.requestMetadata).not.toHaveProperty('scannerPresetId');
			expect(jobService._getRoutingFromJob(rawJob)).not.toHaveProperty('destinations');
			runBackgroundJobSpy.mockRestore();
		});

		it('correctly validates and parses timeoutMs string format like 1e3', async () => {
			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				timeoutMs: '1e3',
			});

			const rawJob = await jobService.repository.get(metadata.jobId);
			expect(rawJob.timeoutMs).toBe(1000);
		});
	});

	describe('Telegram job visibility', () => {
		it('filters job reads by the originating Telegram chat', async () => {
			const createdAt = new Date().toISOString();
			await jobService.repository.save({
				jobId: 'telegram-chat-a',
				type: 'expanded-analysis',
				status: 'processing',
				progress: { current: 0, total: 1 },
				createdAt,
				updatedAt: createdAt,
				requestMetadata: { telegramChatId: '123' },
				fullResults: [],
				fullScanResults: [],
			});
			await jobService.repository.save({
				jobId: 'telegram-chat-b',
				type: 'expanded-analysis',
				status: 'processing',
				progress: { current: 0, total: 1 },
				createdAt,
				updatedAt: createdAt,
				requestMetadata: { telegramChatId: '456' },
				fullResults: [],
				fullScanResults: [],
			});

			expect((await jobService.listJobs({ limit: 10, telegramChatId: '123' })).map((job) => job.jobId))
				.toEqual(['telegram-chat-a']);
			expect(await jobService.getJob('telegram-chat-b', { telegramChatId: '123' })).toBeNull();
			expect((await jobService.getJob('telegram-chat-a', { telegramChatId: '123' })).jobId)
				.toBe('telegram-chat-a');
		});
	});

	describe('Shutdown draining', () => {
		it('tracks background jobs until they finish', async () => {
			let releaseJob;
			const runningJob = new Promise((resolve) => { releaseJob = resolve; });
			jobService._runBackgroundJob = jest.fn(() => runningJob);

			const result = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});

			expect(jobService.activeJobs.has(result.jobId)).toBe(true);
			const drain = jobService.waitForActiveJobs();
			let drained = false;
			drain.then(() => { drained = true; });
			await Promise.resolve();
			expect(drained).toBe(false);

			releaseJob();
			await drain;

			expect(jobService.activeJobs.size).toBe(0);
		});

		it('does not block job creation on processing callbacks while tracking them', async () => {
			process.env.NODE_ENV = 'test';
			let releaseCallback;
			let callbackStartedResolve;
			const callbackStarted = new Promise((resolve) => { callbackStartedResolve = resolve; });
			jobService._runBackgroundJob = jest.fn().mockResolvedValue(undefined);
			jobService._sendCallbackWithRetry = jest.fn(() => new Promise((resolve) => {
				callbackStartedResolve();
				releaseCallback = resolve;
			}));

			const creation = jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				callbackUrl: 'http://localhost:8080/callback',
				callbackEvents: ['processing'],
			});
			await callbackStarted;
			const result = await creation;

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(jobService.activeCallbacks.size).toBe(1);

			const drain = jobService.waitForActiveJobs();
			let drained = false;
			drain.then(() => { drained = true; });
			await Promise.resolve();
			expect(drained).toBe(false);

			releaseCallback();
			await drain;
			expect(jobService.activeCallbacks.size).toBe(0);
		});

		it('persists active jobs as cancelled before forced shutdown', async () => {
			let releaseJob;
			let releaseCallback;
			const runningJob = new Promise((resolve) => { releaseJob = resolve; });
			const callbackPromise = new Promise((resolve) => { releaseCallback = resolve; });
			const abort = jest.fn();
			jobService._runBackgroundJob = jest.fn(() => runningJob);
			jobService._sendCallbackWithRetry = jest.fn(() => callbackPromise);

			const result = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				callbackUrl: 'http://localhost:8080/callback',
				callbackEvents: ['cancelled'],
			});
			jobService.activeControllers.set(result.jobId, { abort });

			const finalization = jobService.finalizeActiveJobsForShutdown();
			let finalized = false;
			finalization.then(() => { finalized = true; });
			await Promise.resolve();
			expect(finalized).toBe(false);
			releaseCallback();
			await finalization;

			const persistedJob = await jobService.repository.get(result.jobId);
			expect(persistedJob).toEqual(expect.objectContaining({
				status: 'cancelled',
				code: 'PROCESS_SHUTDOWN_TIMEOUT',
				error: expect.stringContaining('shutdown'),
				shutdownFinalized: true,
			}));
			expect(abort).toHaveBeenCalledTimes(1);
			expect(jobService._sendCallbackWithRetry).toHaveBeenCalledWith(
				expect.objectContaining({ jobId: result.jobId, status: 'cancelled' }),
				expect.any(String),
			);

			await jobService._persistJob({
				...persistedJob,
				status: 'completed',
			});
			expect((await jobService.repository.get(result.jobId)).status).toBe('cancelled');

			releaseJob();
			await jobService.waitForActiveJobs();
		});

		it('tracks job creation before its initial persistence completes', async () => {
			let releaseInitialSave;
			let saveStartedResolve;
			let initialSaveStarted = false;
			const saveStarted = new Promise((resolve) => { saveStartedResolve = resolve; });
			const initialSave = new Promise((resolve) => { releaseInitialSave = resolve; });
			const realSave = jobService.repository.save.bind(jobService.repository);
			jest.spyOn(jobService.repository, 'save').mockImplementation((job) => {
				if (!initialSaveStarted) {
					initialSaveStarted = true;
					saveStartedResolve();
					return initialSave.then(() => realSave(job));
				}
				return realSave(job);
			});

			const creation = jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});
			await saveStarted;
			expect(jobService.activeCreations.size).toBe(1);

			const finalization = jobService.finalizeActiveJobsForShutdown();
			await Promise.resolve();
			expect([...jobService.activeCreations.values()][0].job.status).toBe('cancelled');

			releaseInitialSave();
			await finalization;
			const result = await creation;
			expect(result.status).toBe('cancelled');
			expect((await jobService.repository.get(result.jobId)).status).toBe('cancelled');
		});

		it('starts cancellation persistence without waiting for the initial save', async () => {
			let releaseInitialSave;
			let saveStartedResolve;
			let initialSaveStarted = false;
			const saveStarted = new Promise((resolve) => { saveStartedResolve = resolve; });
			const initialSave = new Promise((resolve) => { releaseInitialSave = resolve; });
			const realSave = JobRepository.JobRepository.prototype.save.bind(jobService.repository);
			const save = jest.fn((job) => {
				if (!initialSaveStarted) {
					initialSaveStarted = true;
					saveStartedResolve();
					return initialSave;
				}
				return realSave(job);
			});
			jobService.repository.save = save;

			const creation = jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});
			await saveStarted;

			const finalization = jobService.finalizeActiveJobsForShutdown();
			let finalized = false;
			finalization.then(() => { finalized = true; });
			await Promise.resolve();

			expect(save).toHaveBeenCalledTimes(2);
			expect(finalized).toBe(false);
			expect(save.mock.calls[1][0]).toEqual(expect.objectContaining({
				status: 'cancelled',
				shutdownFinalized: true,
			}));

			releaseInitialSave();
			await finalization;
			const result = await creation;
			expect(result.status).toBe('cancelled');
			expect((await jobService.repository.get(result.jobId)).status).toBe('cancelled');
			expect(save).toHaveBeenCalledTimes(3);
			expect(save.mock.calls[2][0]).toEqual(expect.objectContaining({
				status: 'cancelled',
				shutdownFinalized: true,
			}));
			jobService.repository.save = JobRepository.JobRepository.prototype.save;
		});

		it('does not resend a shutdown-owned cancellation callback from job finalization', async () => {
			const jobId = 'shutdown-owned-callback-job';
			await jobService.repository.save({
				jobId,
				type: 'expanded-analysis',
				status: 'cancelled',
				shutdownFinalized: true,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 0, current: 0, status: 'Cancelled during process shutdown' },
				fullResults: [],
				fullScanResults: [],
				totalDurationMs: 0,
			});
			jobService._executeExpandedAnalysis = jest.fn().mockResolvedValue(undefined);
			jobService._triggerCallbackIfConfigured = jest.fn();

			await jobService._runBackgroundJob(jobId, { symbols: [] }, null, null);

			expect(jobService._triggerCallbackIfConfigured).not.toHaveBeenCalled();
		});

		it('does not send a cancellation callback when persistence rejects the stale shutdown claim', async () => {
			const jobId = 'stale-shutdown-claim-job';
			await jobService.repository.save({
				jobId,
				type: 'expanded-analysis',
				status: 'processing',
				callbackUrl: 'http://localhost:8080/callback',
				callbackEvents: ['cancelled'],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
				totalDurationMs: 0,
			});
			jobService._persistJob = jest.fn().mockResolvedValue(false);
			jobService._triggerCallbackIfConfigured = jest.fn();

			await jobService._finalizeActiveJobForShutdown(jobId);

			expect(jobService._triggerCallbackIfConfigured).not.toHaveBeenCalled();
		});

		it('does not block terminal reads on superseded Firestore saves', async () => {
			process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
			let releaseInitialSave;
			const initialSave = new Promise((resolve) => { releaseInitialSave = resolve; });
			admin.__mockDocSet.mockImplementationOnce(() => initialSave);

			const processingJob = {
				jobId: 'superseded-firestore-save-job',
				type: 'expanded-analysis',
				status: 'processing',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
			};
			const cancellationJob = {
				...processingJob,
				status: 'cancelled',
				shutdownFinalized: true,
			};

			const firstSave = jobService.repository.save(processingJob);
			const cancellationSave = jobService.repository.save(cancellationJob);
			await cancellationSave;

			let readResolved = false;
			const terminalRead = jobService.repository.get(processingJob.jobId).then((job) => {
				readResolved = true;
				return job;
			});
			try {
				await delay(10);
				expect(readResolved).toBe(true);
				await expect(terminalRead).resolves.toEqual(expect.objectContaining({ status: 'cancelled' }));
			} finally {
				releaseInitialSave();
				await firstSave;
				await terminalRead;
			}
		});

		it('drains superseded Firestore saves during shutdown wait', async () => {
			process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
			let releaseInitialSave;
			const initialSave = new Promise((resolve) => { releaseInitialSave = resolve; });
			admin.__mockDocSet.mockImplementationOnce(() => initialSave);

			const processingJob = {
				jobId: 'explicit-firestore-save-drain-job',
				type: 'expanded-analysis',
				status: 'processing',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
			};
			const cancellationJob = { ...processingJob, status: 'cancelled' };

			const firstSave = jobService.repository.save(processingJob);
			const cancellationSave = jobService.repository.save(cancellationJob);
			await cancellationSave;

			let drainResolved = false;
			const drain = jobService.waitForActiveJobs().then(() => {
				drainResolved = true;
			});
			try {
				await delay(10);
				expect(drainResolved).toBe(false);
			} finally {
				releaseInitialSave();
				await drain;
				await firstSave;
			}
		});

		it('drains pending saves before forced shutdown finalization returns', async () => {
			process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
			let releaseInitialSave;
			const initialSave = new Promise((resolve) => { releaseInitialSave = resolve; });
			admin.__mockDocSet.mockImplementationOnce(() => initialSave);

			const processingJob = {
				jobId: 'forced-shutdown-save-drain-job',
				type: 'expanded-analysis',
				status: 'processing',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
			};
			const cancellationJob = { ...processingJob, status: 'cancelled' };
			const firstSave = jobService.repository.save(processingJob);
			const cancellationSave = jobService.repository.save(cancellationJob);
			await cancellationSave;
			jobService.activeJobs.set(processingJob.jobId, new Promise(() => {}));

			let finalized = false;
			const finalization = jobService.finalizeActiveJobsForShutdown().then(() => {
				finalized = true;
			});
			try {
				await delay(10);
				expect(finalized).toBe(false);
			} finally {
				releaseInitialSave();
				await finalization;
				await firstSave;
				jobService.activeJobs.delete(processingJob.jobId);
			}
		});

		it('rescans active creations added during the pending-save drain', async () => {
			process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
			let releaseInitialSave;
			const initialSave = new Promise((resolve) => { releaseInitialSave = resolve; });
			admin.__mockDocSet.mockImplementationOnce(() => initialSave);

			const processingJob = {
				jobId: 'late-forced-shutdown-job',
				type: 'expanded-analysis',
				status: 'processing',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
			};
			const cancellationJob = { ...processingJob, status: 'cancelled' };
			const firstSave = jobService.repository.save(processingJob);
			const cancellationSave = jobService.repository.save(cancellationJob);
			await cancellationSave;

			const lateCreation = {
				job: { ...processingJob, jobId: 'late-active-creation-job' },
				persistencePromise: Promise.resolve(),
				finalizationPromise: null,
			};
			const finalization = jobService.finalizeActiveJobsForShutdown();
			await delay(10);
			jobService.activeCreations.set(lateCreation.job.jobId, lateCreation);
			releaseInitialSave();

			try {
				await finalization;
				expect(lateCreation.job).toEqual(expect.objectContaining({
					status: 'cancelled',
					shutdownFinalized: true,
				}));
				expect((await jobService.repository.get(lateCreation.job.jobId)).status).toBe('cancelled');
			} finally {
				jobService.activeCreations.delete(lateCreation.job.jobId);
				await firstSave;
			}
		});

		it('does not send a cancellation callback when the terminal save is rejected', async () => {
			const jobId = 'terminal-save-rejection-job';
			const processingJob = {
				jobId,
				type: 'expanded-analysis',
				status: 'processing',
				callbackUrl: 'http://localhost:8080/callback',
				callbackEvents: ['cancelled'],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
			};
			await jobService.repository.save(processingJob);

			const realSave = jobService.repository.save.bind(jobService.repository);
			const saveSpy = jest.spyOn(jobService.repository, 'save').mockImplementation(async (job) => {
				if (job.status === 'cancelled') {
					await realSave({ ...job, status: 'completed' });
				}
				return realSave(job);
			});
			jobService._triggerCallbackIfConfigured = jest.fn();

			try {
				await jobService._finalizeActiveJobForShutdown(jobId);
				expect(jobService._triggerCallbackIfConfigured).not.toHaveBeenCalled();
				expect((await jobService.repository.get(jobId)).status).toBe('completed');
			} finally {
				saveSpy.mockRestore();
			}
		});

		it('reapplies a newer cancellation after a stale Firestore save settles', async () => {
			process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
			let releaseInitialSave;
			const initialSave = new Promise((resolve) => { releaseInitialSave = resolve; });
			admin.__mockDocSet.mockImplementationOnce(() => initialSave);

			const processingJob = {
				jobId: 'stale-firestore-save-job',
				type: 'expanded-analysis',
				status: 'processing',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
				totalDurationMs: 0,
			};
			const cancellationJob = {
				...processingJob,
				status: 'cancelled',
				shutdownFinalized: true,
				code: 'PROCESS_SHUTDOWN_TIMEOUT',
			};

			const firstSave = jobService.repository.save(processingJob);
			const cancellationSave = jobService.repository.save(cancellationJob);
			await cancellationSave;
			releaseInitialSave();
			await firstSave;
			admin.__mockDocGet.mockResolvedValueOnce({
				exists: true,
				id: processingJob.jobId,
				data: () => processingJob,
			});
			expect((await jobService.repository.get(processingJob.jobId)).status).toBe('cancelled');

			expect(admin.__mockDocSet).toHaveBeenCalledTimes(2);
			expect(admin.__mockDocSet.mock.calls[1][0]).toEqual(expect.objectContaining({
				status: 'cancelled',
				shutdownFinalized: true,
			}));
		});

		it('does not regress a terminal job from a stale callback snapshot', async () => {
			process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
			const terminalJob = {
				jobId: 'terminal-callback-merge-job',
				type: 'expanded-analysis',
				status: 'completed',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 1, status: 'completed' },
				fullResults: [],
				fullScanResults: [],
				totalDurationMs: 1,
			};
			const staleJob = { ...terminalJob, status: 'processing' };

			await jobService.repository.save(terminalJob);
			admin.__mockDocGet.mockResolvedValueOnce({
				exists: true,
				id: terminalJob.jobId,
				data: () => staleJob,
			});

			expect((await jobService.repository.get(terminalJob.jobId)).status).toBe('completed');
			const writesBeforeStaleSave = admin.__mockDocSet.mock.calls.length;
			await jobService.repository.save(staleJob);

			expect(admin.__mockDocSet).toHaveBeenCalledTimes(writesBeforeStaleSave);
			expect((await jobService.repository.get(terminalJob.jobId)).status).toBe('completed');
		});

		it('preserves callback delivery state when a stale job snapshot is persisted', async () => {
			const job = {
				jobId: 'callback-state-merge-job',
				type: 'expanded-analysis',
				status: 'processing',
				callbackStatus: { status: 'pending', attempts: [] },
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
				totalDurationMs: 0,
			};
			await jobService.repository.save(job);

			const delivered = {
				...job,
				callbackStatus: {
					status: 'success',
					attempts: [{ event: 'processing', deliveryId: 'delivery-1', statusCode: 200 }],
					events: {
						processing: { status: 'success', attempts: [] },
					},
				},
			};
			await jobService.repository.save(delivered);

			await jobService._persistJob({
				...job,
				progress: { total: 1, current: 1, status: 'Completed analysis' },
			});

			const persisted = await jobService.repository.get(job.jobId);
			expect(persisted.callbackStatus.status).toBe('success');
			expect(persisted.callbackStatus.events.processing.status).toBe('success');
			expect(persisted.callbackStatus.attempts).toEqual([
				expect.objectContaining({ deliveryId: 'delivery-1' }),
			]);
		});

		it('finalizes jobs that become active during shutdown finalization', async () => {
			const releaseJobs = [];
			jobService._runBackgroundJob = jest.fn(() => new Promise((resolve) => {
				releaseJobs.push(resolve);
			}));

			const first = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});
			const persistJob = jobService._persistJob.bind(jobService);
			let second;
			jobService._persistJob = jest.fn(async (job) => {
				await persistJob(job);
				if (!second) {
					second = await jobService.createJob('expanded-analysis', {
						symbols: ['BINANCE:ETHUSDT'],
					});
				}
			});

			await jobService.finalizeActiveJobsForShutdown();

			expect((await jobService.repository.get(first.jobId)).status).toBe('cancelled');
			expect(second).toBeDefined();
			expect((await jobService.repository.get(second.jobId)).status).toBe('cancelled');

			releaseJobs.forEach((release) => release());
			await jobService.waitForActiveJobs();
		});
	});

	describe('Background execution and retrieval', () => {
		it('completes expanded-analysis job successfully', async () => {
			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 1.5 },
				rsi: { value: 45 },
			});
			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});

			const jobId = metadata.jobId;

			// Poll until completed
			let job = await jobService.getJob(jobId);
			let attempts = 0;
			while (job.status !== 'completed' && attempts < 10) {
				await delay(20);
				job = await jobService.getJob(jobId);
				attempts++;
			}

			expect(job.status).toBe('completed');
			expect(job.alertText).toContain('BTCUSDT');
			expect(job.results).toHaveLength(1);
			expect(job.results[0]).toEqual({
				symbol: 'BINANCE:BTCUSDT',
				status: 'analyzed',
				price: 65000,
				rsi: 45,
			});
			expect(job.deliveryResults).toBeDefined();
			expect(job.summary).toEqual({
				total: 1,
				analyzed: 1,
				error: 0,
				delivered: 1,
			});
		});

		it('fails expanded-analysis job when all symbols fail', async () => {
			tradingViewMcpService.analyzeSymbolIdentifier.mockRejectedValueOnce(new Error('MCP Failed'));

			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});

			const jobId = metadata.jobId;

			// Poll until failed
			let job = await jobService.getJob(jobId);
			let attempts = 0;
			while (job.status !== 'failed' && attempts < 10) {
				await delay(20);
				job = await jobService.getJob(jobId);
				attempts++;
			}

			expect(job.status).toBe('failed');
			expect(job.error).toContain('TradingView MCP failed for all requested symbols.');
			expect(job.code).toBe('ALL_SYMBOLS_FAILED');
			expect(job.results[0]).toEqual({
				symbol: 'BINANCE:BTCUSDT',
				status: 'error',
				error: 'MCP Failed',
			});
		});

		it('completes market-scanner job successfully', async () => {
			tradingViewMcpService.callScanTool.mockResolvedValueOnce([
				{ symbol: 'BINANCE:ETHUSDT', changePercent: 5.0, indicators: { close: 3200, RSI: 55 } },
			]);

			const metadata = await jobService.createJob('market-scanner', {
				scans: ['top_gainers'],
			});

			const jobId = metadata.jobId;

			// Poll until completed
			let job = await jobService.getJob(jobId);
			let attempts = 0;
			while (job.status !== 'completed' && attempts < 10) {
				await delay(20);
				job = await jobService.getJob(jobId);
				attempts++;
			}

			expect(job.status).toBe('completed');
			expect(job.alertText).toContain('ETHUSDT');
			expect(job.scanResults).toHaveLength(1);
			expect(job.scanResults[0]).toEqual({
				scan: 'top_gainers',
				status: 'success',
				itemCount: 1,
			});
			expect(job.deliveryResults).toBeDefined();
		});

		it('preserves scanner-preset source for async preset jobs', async () => {
			const notificationManager = require('../../src/controllers/webhooks/handlers/alert/alert').getNotificationManager();
			tradingViewMcpService.callScanTool.mockResolvedValue([
				{ symbol: 'BINANCE:ETHUSDT', changePercent: 5.0, indicators: { close: 3200, RSI: 55 } },
			]);

			await jobService.createJob('market-scanner', { scans: ['top_gainers'] });
			await jobService.waitForActiveJobs();
			expect(notificationManager.sendToAll).toHaveBeenCalledWith(
				expect.objectContaining({ source: 'tradingview-analysis', category: 'scanner' }),
				expect.any(Object),
			);

			notificationManager.sendToAll.mockClear();
			await jobService.createJob('market-scanner', { scans: ['top_gainers'] }, undefined, {
				scannerPresetId: 'preset-1',
			});
			await jobService.waitForActiveJobs();

			expect(notificationManager.sendToAll).toHaveBeenCalledWith(
				expect.objectContaining({ source: 'scanner-preset', category: 'scanner' }),
				expect.any(Object),
			);
		});

		it('preserves market-scanner enrichment options for background execution', async () => {
			process.env.SCANNER_ATR_MULTIPLIER = '3';
			process.env.SCANNER_ACCOUNT_RISK_PCT = '0.5';
			tradingViewMcpService.callScanTool.mockResolvedValueOnce([
				{
					symbol: 'BINANCE:BTCUSDT',
					changePercent: 3.5,
					indicators: { close: 65000, RSI: 62, ATR: 1300 },
					volume_ratio: 1.8,
					breakout_type: 'bullish',
				},
			]);
			tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValueOnce({
				alignment: { status: 'bullish', confidence: 82 },
			});

			const metadata = await jobService.createJob('market-scanner', {
				scans: ['top_gainers'],
				ranked: true,
				includeMultiTimeframe: true,
			});

			let job = await jobService.getJob(metadata.jobId);
			let attempts = 0;
			while (job.status !== 'completed' && attempts < 10) {
				await delay(20);
				job = await jobService.getJob(metadata.jobId);
				attempts++;
			}

			const rawJob = await jobService.repository.get(metadata.jobId);
			expect(job.status).toBe('completed');
			expect(rawJob.requestMetadata).toEqual(expect.objectContaining({
				ranked: true,
				includeMultiTimeframe: true,
			}));
			expect(tradingViewMcpService.callMultiTimeframeAnalysis).toHaveBeenCalledWith({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				signal: expect.any(AbortSignal),
			});
			expect(job.alertText).toContain('🔥 HTF ALIGNED 82%');
			expect(job.alertText).toContain('Pos: 8.33% @ 0.50% risk');
			process.env.SCANNER_ACCOUNT_RISK_PCT = '2';
			job = await jobService.getJob(metadata.jobId);
			expect(job.scanResults[0].scores[0]).toEqual(expect.objectContaining({
				symbol: 'BINANCE:BTCUSDT',
				score: expect.any(Number),
				reason: expect.stringContaining('HTF aligned +10'),
				trendConfluence: expect.objectContaining({ status: 'aligned', confidence: 82 }),
				positionSizing: expect.objectContaining({ suggestedStopPct: 6, suggestedPositionPct: 8.33 }),
			}));
		});

		it('records signal outcomes for async expanded-analysis jobs when enabled', async () => {
			jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
			const recordSpy = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue({});

			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 2.0 },
				rsi: { value: 50 },
				atr: 500,
				market_sentiment: { overall_sentiment: 'Bearish', overall_rating: 0.75 },
			});

			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				timeframe: '4h',
			});

			await jobService.waitForActiveJobs();
			const job = await jobService.getJob(metadata.jobId);

			expect(job.status).toBe('completed');
			expect(recordSpy).toHaveBeenCalledTimes(1);
			const recorded = recordSpy.mock.calls[0][0];
			expect(recorded.source).toBe('expanded-analysis');
			expect(recorded.symbol).toBe('BTCUSDT');
			expect(recorded.exchange).toBe('BINANCE');
			expect(recorded.timeframe).toBe('4h');
			expect(recorded.setupType).toBe('expanded-analysis');
			expect(recorded.side).toBe('SELL');
			expect(recorded.price).toBe(65000);
			expect(recorded.stop).toBe(65750);
			expect(recorded.target).toBe(63500);
			expect(recorded.score).toBe(-0.75);
			expect(recorded.confidenceScore).toBe(0.75);

			recordSpy.mockRestore();
			signalOutcomeService.isEnabled.mockRestore();
		});

		it('records signal outcomes for async market-scanner jobs when enabled', async () => {
			jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
			const recordSpy = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue({});

			tradingViewMcpService.callScanTool.mockResolvedValueOnce([
				{
					symbol: 'BINANCE:SOLUSDT',
					changePercent: 12.4,
					indicators: { close: 150, atr: 5, bb_lower: 140, bb_upper: 160 },
				},
			]);

			const metadata = await jobService.createJob('market-scanner', {
				scans: ['top_gainers'],
				timeframe: '1D',
				exchange: 'BINANCE',
			});

			await jobService.waitForActiveJobs();
			const job = await jobService.getJob(metadata.jobId);

			expect(job.status).toBe('completed');
			expect(recordSpy).toHaveBeenCalledTimes(1);
			const recorded = recordSpy.mock.calls[0][0];
			expect(recorded.source).toBe('market-scanner');
			expect(recorded.symbol).toBe('BINANCE:SOLUSDT');
			expect(recorded.exchange).toBe('BINANCE');
			expect(recorded.timeframe).toBe('1D');
			expect(recorded.setupType).toBe('top_gainers');
			expect(recorded.side).toBe('BUY');
			expect(recorded.price).toBe(150);
			expect(recorded.stop).toBe(142.5);
			expect(recorded.score).toBe(12.4);

			recordSpy.mockRestore();
			signalOutcomeService.isEnabled.mockRestore();
		});
	});

	describe('Job eviction / cleanup', () => {
		it('evicts jobs older than 1 hour if status is terminal', async () => {
			const jobId = 'expired-completed-job';
			const rawJob = {
				jobId,
				type: 'expanded-analysis',
				status: 'completed',
				progress: { total: 1, current: 1, status: 'Completed analysis' },
				fullResults: [],
				fullScanResults: [],
				createdAt: new Date(Date.now() - 7200000).toISOString(),
				updatedAt: new Date(Date.now() - 7200000).toISOString(),
				totalDurationMs: 1000,
			};
			await jobService.repository.save(rawJob);

			// Querying job should clean it up and return null
			const job = await jobService.getJob(jobId);
			expect(job).toBeNull();
			expect(jobService.repository.has(jobId)).toBe(false);
		});

		it('evicts jobs older than 1 hour if status is cancelled or timed_out', async () => {
			const statuses = ['cancelled', 'timed_out'];

			for (const status of statuses) {
				const jobId = `expired-${status}-job`;
				const rawJob = {
					jobId,
					type: 'expanded-analysis',
					status,
					progress: { total: 1, current: 1, status },
					fullResults: [],
					fullScanResults: [],
					createdAt: new Date(Date.now() - 7200000).toISOString(),
					updatedAt: new Date(Date.now() - 7200000).toISOString(),
					totalDurationMs: 1000,
				};
				await jobService.repository.save(rawJob);

				const job = await jobService.getJob(jobId);
				expect(job).toBeNull();
				expect(jobService.repository.has(jobId)).toBe(false);
			}
		});

		it('does not evict jobs older than 1 hour if they are not terminal', async () => {
			const jobId = 'old-processing-job';
			const rawJob = {
				jobId,
				type: 'expanded-analysis',
				status: 'processing',
				progress: { total: 1, current: 0, status: 'processing' },
				fullResults: [],
				fullScanResults: [],
				createdAt: new Date(Date.now() - 7200000).toISOString(),
				updatedAt: new Date(Date.now() - 7200000).toISOString(),
				totalDurationMs: 0,
			};
			await jobService.repository.save(rawJob);

			// Querying job should NOT clean it up
			const job = await jobService.getJob(jobId);
			expect(job).not.toBeNull();
			expect(jobService.repository.has(jobId)).toBe(true);

			// Now set status to completed, querying it should clean it up
			rawJob.status = 'completed';
			await jobService.repository.save(rawJob);
			const jobAfterComplete = await jobService.getJob(jobId);
			expect(jobAfterComplete).toBeNull();
			expect(jobService.repository.has(jobId)).toBe(false);
		});
	});

	describe('Durable persistence', () => {
		it('reads a completed job from Firestore after a service restart', async () => {
			process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';
			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 1.5 },
				rsi: { value: 45 },
			});
			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});

			let job = await jobService.getJob(metadata.jobId);
			let attempts = 0;
			while (job.status !== 'completed' && attempts < 10) {
				await delay(20);
				job = await jobService.getJob(metadata.jobId);
				attempts++;
			}

			JobRepository._resetForTesting();
			const restartedService = new JobService();
			const restored = await restartedService.getJob(metadata.jobId);

			expect(restored).toMatchObject({
				jobId: metadata.jobId,
				type: 'expanded-analysis',
				status: 'completed',
			});
			expect(restored.alertText).toContain('BTCUSDT');
			expect(restored.results).toHaveLength(1);
		});
	});

	describe('Cancellation and retry operations', () => {
		it('cancels a running job and returns 409 if already completed', async () => {
			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
			});
			const jobId = metadata.jobId;

			// Cancel it
			const cancelResult = await jobService.cancelJob(jobId);
			expect(cancelResult.success).toBe(true);
			expect(cancelResult.status).toBe('cancelled');

			// Re-cancelling should return terminal error
			const cancelAgain = await jobService.cancelJob(jobId);
			expect(cancelAgain.success).toBe(false);
			expect(cancelAgain.code).toBe('TERMINAL_JOB');

			// Check job state
			const job = await jobService.getJob(jobId);
			expect(job.status).toBe('cancelled');
		});

		it('reports the terminal state when cancellation persistence is rejected', async () => {
			const jobId = 'cancel-persistence-conflict-job';
			const processingJob = {
				jobId,
				status: 'processing',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};
			const completedJob = { ...processingJob, status: 'completed' };
			const getSpy = jest.spyOn(jobService.repository, 'get')
				.mockResolvedValueOnce(processingJob)
				.mockResolvedValue(completedJob);
			const abort = jest.fn();
			jobService.activeControllers.set(jobId, { abort });
			jobService._triggerCallbackIfConfigured = jest.fn();

			try {
				const result = await jobService.cancelJob(jobId);

				expect(result).toEqual(expect.objectContaining({
					success: false,
					code: 'TERMINAL_JOB',
					status: 'completed',
				}));
				expect(abort).not.toHaveBeenCalled();
				expect(jobService._triggerCallbackIfConfigured).not.toHaveBeenCalled();
			} finally {
				getSpy.mockRestore();
			}
		});

		it('does not overwrite a cancellation with stale worker completion', async () => {
			const cancelledJob = {
				jobId: 'cancelled-job',
				status: 'cancelled',
				execution: { mode: 'render-worker', status: 'cancelled' },
			};
			const repository = {
				get: jest.fn().mockResolvedValue(cancelledJob),
				save: jest.fn(),
			};
			const service = new JobService(repository);

			await service._persistJob({
				...cancelledJob,
				status: 'completed',
				execution: { mode: 'render-worker', status: 'completed' },
			});

			expect(repository.save).not.toHaveBeenCalled();
		});

		it('reports the terminal state when cancellation loses a durable write race', async () => {
			const processingJob = {
				jobId: 'race-job',
				status: 'processing',
				createdAt: new Date().toISOString(),
			};
			const terminalJob = {
				jobId: 'race-job',
				status: 'completed',
				createdAt: new Date().toISOString(),
			};
			const repository = {
				get: jest.fn()
					.mockResolvedValueOnce(processingJob)
					.mockResolvedValue(terminalJob),
				save: jest.fn().mockResolvedValue(null),
			};
			const service = new JobService(repository);

			await expect(service.cancelJob('race-job')).resolves.toMatchObject({
				success: false,
				code: 'TERMINAL_JOB',
				status: 'completed',
			});
		});

		it('rejects cancellation when its durable save is rejected without a worker claim', async () => {
			const processingJob = {
				jobId: 'cancel-save-rejected-job',
				status: 'processing',
				createdAt: new Date().toISOString(),
			};
			const repository = {
				get: jest.fn().mockImplementation(() => Promise.resolve({ ...processingJob })),
				save: jest.fn().mockResolvedValue(null),
			};
			const service = new JobService(repository);

			await expect(service.cancelJob(processingJob.jobId)).resolves.toMatchObject({
				success: false,
				code: 'CANCEL_REJECTED',
				status: 'processing',
			});
		});

		it('retries a failed/cancelled job and creates a new one with requestMetadata', async () => {
			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				timeframe: '1H',
			});
			const jobId = metadata.jobId;

			// Cancel it so it is terminal and retryable
			await jobService.cancelJob(jobId);

			// Retry it
			const retryResult = await jobService.retryJob(jobId);
			expect(retryResult.success).toBe(true);
			expect(retryResult.oldJobId).toBe(jobId);
			expect(retryResult.newJobId).toBeDefined();
			expect(retryResult.status).toBe('processing');

			// Check that the new job has the same metadata
			const newJob = await jobService.repository.get(retryResult.newJobId);
			expect(newJob.requestMetadata).toEqual(
				expect.objectContaining({
					type: 'expanded-analysis',
					symbols: ['BINANCE:BTCUSDT'],
					timeframe: '1h',
				}),
			);
		});

		it('returns null when retrying expired retryable terminal jobs', async () => {
			for (const status of ['cancelled', 'timed_out']) {
				const jobId = `expired-${status}-retry-job`;
				await jobService.repository.save({
					jobId,
					type: 'expanded-analysis',
					status,
					progress: { total: 1, current: 1, status },
					requestMetadata: {
						type: 'expanded-analysis',
						symbols: ['BINANCE:BTCUSDT'],
						timeframe: '1h',
					},
					fullResults: [],
					fullScanResults: [],
					createdAt: new Date(Date.now() - 7200000).toISOString(),
					updatedAt: new Date(Date.now() - 7200000).toISOString(),
					totalDurationMs: 1000,
				});

				const result = await jobService.retryJob(jobId);

				expect(result).toBeNull();
				expect(jobService.repository.has(jobId)).toBe(false);
			}
		});

		it('returns null when cancelling an expired terminal job', async () => {
			const jobId = 'expired-cancelled-cancel-job';
			await jobService.repository.save({
				jobId,
				type: 'expanded-analysis',
				status: 'cancelled',
				progress: { total: 1, current: 1, status: 'cancelled' },
				fullResults: [],
				fullScanResults: [],
				createdAt: new Date(Date.now() - 7200000).toISOString(),
				updatedAt: new Date(Date.now() - 7200000).toISOString(),
				totalDurationMs: 1000,
			});

			const result = await jobService.cancelJob(jobId);

			expect(result).toBeNull();
			expect(jobService.repository.has(jobId)).toBe(false);
		});

		it('retries only failed items via retryFailedJob', async () => {
			// Save a job that is completed with mixed status
			const jobId = 'mixed-job';
			const rawJob = {
				jobId,
				type: 'expanded-analysis',
				status: 'completed',
				progress: { total: 3, current: 3, status: 'Completed' },
				requestMetadata: {
					type: 'expanded-analysis',
					symbols: ['BINANCE:BTCUSDT', 'BINANCE:ETHUSDT', 'BINANCE:SOLUSDT'],
					timeframe: '60',
				},
				fullResults: [
					{ symbol: 'BINANCE:BTCUSDT', status: 'analyzed' },
					{ symbol: 'BINANCE:ETHUSDT', status: 'error', error: 'MCP error' },
					{ symbol: 'BINANCE:SOLUSDT', status: 'timeout', error: 'Timed out' },
				],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};
			await jobService.repository.save(rawJob);

			const retryResult = await jobService.retryFailedJob(jobId);
			expect(retryResult.success).toBe(true);
			expect(retryResult.oldJobId).toBe(jobId);

			const newJob = await jobService.repository.get(retryResult.newJobId);
			expect(newJob.requestMetadata.symbols).toEqual(['BINANCE:ETHUSDT', 'BINANCE:SOLUSDT']);
		});
	});

	describe('Async job completion callbacks', () => {
		let fetchMock;

		beforeEach(() => {
			fetchMock = jest.fn();
			globalThis.fetch = fetchMock;
		});

		afterEach(() => {
			delete globalThis.fetch;
		});

		it('waits for callback deliveries already in flight', async () => {
			let resolveCallback;
			jobService._sendCallbackWithRetry = jest.fn(() => new Promise((resolve) => {
				resolveCallback = resolve;
			}));
			const job = {
				jobId: 'pending-callback',
				status: 'completed',
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['completed'],
				callbackStatus: { status: 'pending', attempts: [] },
			};

			await jobService._triggerCallbackIfConfigured(job, { background: true });
			let settled = false;
			const wait = jobService.waitForCallbacks().then(() => {
				settled = true;
			});

			await Promise.resolve();
			expect(settled).toBe(false);
			resolveCallback();
			await wait;
			expect(settled).toBe(true);
		});

		it('skips a callback event reserved by another durable worker', async () => {
			const claimCallbackDelivery = jest.fn().mockResolvedValue(false);
			const service = new JobService({
				isDurable: () => true,
				claimCallbackDelivery,
			});
			service._sendCallbackWithRetry = jest.fn().mockResolvedValue(undefined);

			await service._triggerCallbackIfConfigured({
				jobId: 'claimed-callback',
				status: 'completed',
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['completed'],
				callbackStatus: { status: 'pending', attempts: [] },
			});

			expect(claimCallbackDelivery).toHaveBeenCalledWith(
				'claimed-callback',
				'completed',
				expect.any(String),
			);
			expect(service._sendCallbackWithRetry).not.toHaveBeenCalled();
		});

		it('propagates callback claim storage failures when delivery is awaited', async () => {
			const claimError = Object.assign(new Error('Firestore unavailable'), {
				code: 'JOB_CALLBACK_CLAIM_UNAVAILABLE',
			});
			const service = new JobService({
				isDurable: () => true,
				claimCallbackDelivery: jest.fn().mockRejectedValue(claimError),
			});
			service._sendCallbackWithRetry = jest.fn().mockResolvedValue(undefined);

			await expect(service._triggerCallbackIfConfigured({
				jobId: 'unavailable-callback',
				status: 'completed',
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['completed'],
				callbackStatus: { status: 'pending', attempts: [] },
			}, { awaitDelivery: true })).rejects.toBe(claimError);
			expect(service._sendCallbackWithRetry).not.toHaveBeenCalled();
		});

		it('propagates active callback claims when delivery is awaited', async () => {
			const claimError = Object.assign(new Error('Callback delivery is still in flight'), {
				code: 'JOB_CALLBACK_DELIVERY_IN_FLIGHT',
			});
			const service = new JobService({
				isDurable: () => true,
				claimCallbackDelivery: jest.fn().mockRejectedValue(claimError),
			});
			service._sendCallbackWithRetry = jest.fn().mockResolvedValue(undefined);

			await expect(service._triggerCallbackIfConfigured({
				jobId: 'active-callback',
				status: 'completed',
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['completed'],
				callbackStatus: { status: 'in_flight', attempts: [] },
			}, { awaitDelivery: true })).rejects.toBe(claimError);
			expect(service._sendCallbackWithRetry).not.toHaveBeenCalled();
		});

		it('propagates callback status persistence failures when delivery is awaited', async () => {
			const statusError = Object.assign(new Error('Firestore unavailable'), {
				code: 'JOB_CALLBACK_STATUS_UNAVAILABLE',
			});
			const service = new JobService({
				isDurable: () => true,
				claimCallbackDelivery: jest.fn().mockResolvedValue(true),
				updateCallbackStatus: jest.fn().mockRejectedValue(statusError),
			});
			fetchMock.mockResolvedValue({ ok: true, status: 200 });

			await expect(service._triggerCallbackIfConfigured({
				jobId: 'status-unavailable-callback',
				status: 'completed',
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['completed'],
				callbackStatus: { status: 'pending', attempts: [] },
			}, { awaitDelivery: true })).rejects.toBe(statusError);
		});

		it('validates callbackUrl protocol and format', async () => {
			const prevEnv = process.env.NODE_ENV;
			const prevAllow = process.env.ALLOW_HTTP_CALLBACKS;
			process.env.NODE_ENV = 'production';
			process.env.ALLOW_HTTP_CALLBACKS = 'false';

			try {
				await expect(jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'http://example.com/callback',
				})).rejects.toThrow('callbackUrl must be a valid HTTPS URL');

				await expect(jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'not-a-url',
				})).rejects.toThrow('callbackUrl must be a valid HTTPS URL');
			} finally {
				process.env.NODE_ENV = prevEnv;
				process.env.ALLOW_HTTP_CALLBACKS = prevAllow;
			}
		});

		it('allows http for localhost in local environments', async () => {
			const prevEnv = process.env.NODE_ENV;
			process.env.NODE_ENV = 'test';
			try {
				const res = await jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'http://localhost:8080/callback',
				});
				expect(res.success).toBe(true);
			} finally {
				process.env.NODE_ENV = prevEnv;
			}
		});

		describe('private-network blocking (SSRF protection)', () => {
			let dnsSpy;

			beforeAll(() => {
				const dns = require('dns');
				dnsSpy = jest.spyOn(dns.promises, 'lookup').mockImplementation(async (hostname, options) => {
					if (hostname === 'example.com') {
						return options?.all
							? [{ address: '93.184.216.34', family: 4 }]
							: { address: '93.184.216.34', family: 4 };
					}
					if (hostname === 'localhost') {
						return options?.all
							? [{ address: '127.0.0.1', family: 4 }]
							: { address: '127.0.0.1', family: 4 };
					}
					if (hostname === 'mixed.example.com') {
						return [
							{ address: '93.184.216.34', family: 4 },
							{ address: '169.254.169.254', family: 4 },
						];
					}
					throw new Error('ENOTFOUND');
				});
			});

			afterAll(() => {
				if (dnsSpy) {
					dnsSpy.mockRestore();
				}
			});

			it('rejects loopback, link-local, RFC1918, multicast, and metadata-service callback URLs in production', async () => {
				const prevEnv = process.env.NODE_ENV;
				const prevAllow = process.env.ALLOW_HTTP_CALLBACKS;
				const prevPrivate = process.env.ALLOW_PRIVATE_CALLBACKS;

				process.env.NODE_ENV = 'production';
				process.env.ALLOW_HTTP_CALLBACKS = 'false';
				delete process.env.ALLOW_PRIVATE_CALLBACKS;

				try {
					const blockedUrls = [
						'https://0.0.0.1/callback',
						'https://localhost/callback',
						'https://127.0.0.1/callback',
						'https://[::1]/callback',
						'https://10.0.0.1/callback',
						'https://172.16.5.5/callback',
						'https://192.0.0.8/callback',
						'https://192.0.2.1/callback',
						'https://192.168.1.100/callback',
						'https://100.64.0.1/callback',
						'https://169.254.169.254/callback',
						'https://198.18.0.1/callback',
						'https://240.0.0.1/callback',
						'https://[fe80::1]/callback',
						'https://[fc00::]/callback',
						'https://[ff02::1]/callback',
						'https://[::ffff:127.0.0.1]/callback',
						'https://[::ffff:7f00:0001]/callback',
					];

					for (const urlStr of blockedUrls) {
						await expect(jobService.createJob('expanded-analysis', {
							symbols: ['BINANCE:BTCUSDT'],
							callbackUrl: urlStr,
						})).rejects.toThrow('callbackUrl must be a valid HTTPS URL');
					}

					// Verify a public URL passes
					const successRes = await jobService.createJob('expanded-analysis', {
						symbols: ['BINANCE:BTCUSDT'],
						callbackUrl: 'https://example.com/callback',
					});
					expect(successRes.success).toBe(true);
				} finally {
					process.env.NODE_ENV = prevEnv;
					process.env.ALLOW_HTTP_CALLBACKS = prevAllow;
					if (prevPrivate !== undefined) {
						process.env.ALLOW_PRIVATE_CALLBACKS = prevPrivate;
					} else {
						delete process.env.ALLOW_PRIVATE_CALLBACKS;
					}
				}
			});

			it('rejects private HTTP callback URLs even when HTTP callbacks are enabled', async () => {
				const prevEnv = process.env.NODE_ENV;
				const prevAllow = process.env.ALLOW_HTTP_CALLBACKS;
				const prevPrivate = process.env.ALLOW_PRIVATE_CALLBACKS;

				process.env.NODE_ENV = 'production';
				process.env.ALLOW_HTTP_CALLBACKS = 'true';
				delete process.env.ALLOW_PRIVATE_CALLBACKS;

				try {
					await expect(jobService.createJob('expanded-analysis', {
						symbols: ['BINANCE:BTCUSDT'],
						callbackUrl: 'http://169.254.169.254/callback',
					})).rejects.toThrow('callbackUrl must be a valid HTTPS URL');
				} finally {
					process.env.NODE_ENV = prevEnv;
					process.env.ALLOW_HTTP_CALLBACKS = prevAllow;
					if (prevPrivate !== undefined) {
						process.env.ALLOW_PRIVATE_CALLBACKS = prevPrivate;
					} else {
						delete process.env.ALLOW_PRIVATE_CALLBACKS;
					}
				}
			});

			it('allows private-network callback URLs if ALLOW_PRIVATE_CALLBACKS override is set', async () => {
				const prevEnv = process.env.NODE_ENV;
				const prevAllow = process.env.ALLOW_HTTP_CALLBACKS;
				const prevPrivate = process.env.ALLOW_PRIVATE_CALLBACKS;

				process.env.NODE_ENV = 'production';
				process.env.ALLOW_HTTP_CALLBACKS = 'false';
				process.env.ALLOW_PRIVATE_CALLBACKS = 'true';

				try {
					const res = await jobService.createJob('expanded-analysis', {
						symbols: ['BINANCE:BTCUSDT'],
						callbackUrl: 'https://127.0.0.1/callback',
					});
					expect(res.success).toBe(true);
				} finally {
					process.env.NODE_ENV = prevEnv;
					process.env.ALLOW_HTTP_CALLBACKS = prevAllow;
					if (prevPrivate !== undefined) {
						process.env.ALLOW_PRIVATE_CALLBACKS = prevPrivate;
					} else {
						delete process.env.ALLOW_PRIVATE_CALLBACKS;
					}
				}
			});

			it('rejects a hostname when any resolved address is private', async () => {
				process.env.NODE_ENV = 'production';
				delete process.env.ALLOW_PRIVATE_CALLBACKS;

				await expect(jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'https://mixed.example.com/callback',
				})).rejects.toThrow('callbackUrl must be a valid HTTPS URL');

				expect(dnsSpy).toHaveBeenCalledWith('mixed.example.com', { all: true, verbatim: true });
			});

			it('accepts public 192.0.0.0/16 addresses outside the IETF special-purpose /24', async () => {
				process.env.NODE_ENV = 'production';
				delete process.env.ALLOW_PRIVATE_CALLBACKS;

				const result = await jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'https://192.0.3.1/callback',
				});

				expect(result.success).toBe(true);
			});

			it('accepts a public bracketed IPv6 literal without DNS lookup', async () => {
				process.env.NODE_ENV = 'production';
				delete process.env.ALLOW_PRIVATE_CALLBACKS;
				dnsSpy.mockClear();

				const result = await jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'https://[2606:4700:4700::1111]/callback',
				});

				expect(result.success).toBe(true);
				expect(dnsSpy).not.toHaveBeenCalled();
			});
		});

		it('validates callbackSecret is a string', async () => {
			await expect(jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				callbackUrl: 'https://example.com/callback',
				callbackSecret: 12345,
			})).rejects.toThrow('callbackSecret must be a string');
		});

		it('validates callbackEvents is an array of strings with valid event types', async () => {
			await expect(jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				callbackUrl: 'https://example.com/callback',
				callbackEvents: 'completed',
			})).rejects.toThrow('callbackEvents must be an array of strings');

			await expect(jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['completed', 'invalid-event'],
			})).rejects.toThrow('Invalid event in callbackEvents');
		});

		it('sends separate callbacks for processing and completed events', async () => {
			fetchMock
				.mockResolvedValueOnce({ ok: true, status: 200 })
				.mockResolvedValueOnce({ ok: true, status: 200 });

			const job = {
				jobId: 'job-callback-events',
				type: 'expanded-analysis',
				status: 'processing',
				requestMetadata: {
					type: 'expanded-analysis',
					symbols: ['BINANCE:BTCUSDT'],
					timeframe: '1D',
					includeMultiTimeframe: false,
					analysisMode: 'standard',
					timeoutMs: 300000,
					callbackUrl: 'https://example.com/callback',
					callbackEvents: ['processing', 'completed'],
				},
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
				alertText: null,
				deliveryResults: [],
				summary: null,
				error: null,
				code: null,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				totalDurationMs: 0,
				timeoutMs: 300000,
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['processing', 'completed'],
				callbackStatus: { status: 'pending', attempts: [] },
			};

			await jobService.repository.save(job);
			await jobService._triggerCallbackIfConfigured(job);

			let freshJob = await jobService.repository.get(job.jobId);
			let pollAttempts = 0;
			while (
				(!freshJob.callbackStatus || freshJob.callbackStatus.status !== 'success')
				&& pollAttempts < 20
			) {
				await delay(20);
				freshJob = await jobService.repository.get(job.jobId);
				pollAttempts++;
			}

			expect(fetchMock).toHaveBeenCalledTimes(1);

			freshJob.status = 'completed';
			freshJob.updatedAt = new Date().toISOString();
			await jobService.repository.save(freshJob);
			await jobService._triggerCallbackIfConfigured(freshJob);

			pollAttempts = 0;
			while (fetchMock.mock.calls.length < 2 && pollAttempts < 20) {
				await delay(20);
				pollAttempts++;
			}

			expect(fetchMock).toHaveBeenCalledTimes(2);
			const statuses = fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body).status);
			expect(statuses).toEqual(['processing', 'completed']);
		});

		it('delivers terminal callbacks after a background processing callback', async () => {
			let releaseProcessing;
			let processingStartedResolve;
			const processingStarted = new Promise((resolve) => { processingStartedResolve = resolve; });
			const callbackEvents = [];
			jobService._sendCallbackWithRetry = jest.fn((callbackJob) => {
				callbackEvents.push(callbackJob.status);
				if (callbackJob.status === 'processing') {
					processingStartedResolve();
					return new Promise((resolve) => { releaseProcessing = resolve; });
				}
				return Promise.resolve();
			});

			const job = {
				jobId: 'job-callback-ordering',
				type: 'expanded-analysis',
				status: 'processing',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				callbackUrl: 'https://example.com/callback',
				callbackEvents: ['processing', 'completed'],
				callbackStatus: { status: 'pending', attempts: [] },
				progress: { total: 1, current: 0, status: 'pending' },
				fullResults: [],
				fullScanResults: [],
			};

			await jobService.repository.save(job);
			await jobService._triggerCallbackIfConfigured(job, { background: true });
			await processingStarted;

			const completedJob = {
				...job,
				status: 'completed',
				updatedAt: new Date().toISOString(),
			};
			await jobService.repository.save(completedJob);
			const terminalCallback = jobService._triggerCallbackIfConfigured(completedJob);
			await new Promise((resolve) => setImmediate(resolve));
			expect(callbackEvents).toEqual(['processing']);

			releaseProcessing();
			await terminalCallback;

			expect(callbackEvents).toEqual(['processing', 'completed']);
		});

		it('sends callback when job reaches terminal state and records success', async () => {
			fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 1.5 },
				rsi: { value: 45 },
			});

			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				callbackUrl: 'https://example.com/callback',
			});

			let job = await jobService.getJob(metadata.jobId);
			let attempts = 0;
			while (job.status !== 'completed' && attempts < 10) {
				await delay(20);
				job = await jobService.getJob(metadata.jobId);
				attempts++;
			}

			expect(job.status).toBe('completed');

			await delay(100);

			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [url, options] = fetchMock.mock.calls[0];
			expect(url).toBe('https://example.com/callback');
			expect(options.method).toBe('POST');
			expect(options.headers['Content-Type']).toBe('application/json');
			expect(options.headers['x-callback-timestamp']).toMatch(/^\d{4}-\d{2}-\d{2}T/);
			expect(options.headers['x-callback-event']).toBe('completed');
			expect(options.headers['x-callback-delivery-id']).toMatch(/^[0-9a-f-]{36}$/);
			expect(options.redirect).toBe('error');

			const body = JSON.parse(options.body);
			expect(body.jobId).toBe(metadata.jobId);
			expect(body.status).toBe('completed');
			expect(body.totalDurationMs).toBeGreaterThanOrEqual(0);

			const freshJob = await jobService.getJob(metadata.jobId);
			expect(freshJob.callbackStatus).toBeDefined();
			expect(freshJob.callbackStatus.status).toBe('success');
			expect(freshJob.callbackStatus.attempts).toHaveLength(1);
			expect(freshJob.callbackStatus.attempts[0].statusCode).toBe(200);
			expect(freshJob.callbackStatus.attempts[0].deliveryId)
				.toBe(options.headers['x-callback-delivery-id']);
		});

		it('sanitizes blocked callback URLs before logging delivery failures', async () => {
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
			const prevEnv = process.env.NODE_ENV;
			process.env.NODE_ENV = 'production';
			delete process.env.ALLOW_PRIVATE_CALLBACKS;
			const job = {
				jobId: 'job-callback-blocked-log',
				type: 'expanded-analysis',
				status: 'completed',
				requestMetadata: {
					type: 'expanded-analysis',
					symbols: ['BINANCE:BTCUSDT'],
					timeframe: '1D',
					includeMultiTimeframe: false,
					analysisMode: 'standard',
					timeoutMs: 300000,
					callbackUrl: 'https://198.18.0.1/secret/path?token=super-secret',
				},
				progress: { total: 1, current: 1, status: 'completed' },
				fullResults: [],
				fullScanResults: [],
				alertText: null,
				deliveryResults: [],
				summary: null,
				error: null,
				code: null,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				totalDurationMs: 0,
				timeoutMs: 300000,
				callbackUrl: 'https://198.18.0.1/secret/path?token=super-secret',
				callbackStatus: { status: 'pending', attempts: [] },
			};

			await jobService.repository.save(job);
			try {
				await jobService._triggerCallbackIfConfigured(job);

				let freshJob = await jobService.repository.get(job.jobId);
				let pollAttempts = 0;
				while ((!freshJob.callbackStatus || freshJob.callbackStatus.status === 'pending') && pollAttempts < 20) {
					await delay(20);
					freshJob = await jobService.repository.get(job.jobId);
					pollAttempts++;
				}

				expect(fetchMock).not.toHaveBeenCalled();
				expect(freshJob.callbackStatus.status).toBe('failed');
				expect(warnSpy).toHaveBeenCalledWith(
					expect.stringContaining('Aborting callback to unsafe URL'),
					'https://198.18.0.1/...',
				);
				const loggedText = warnSpy.mock.calls.flat().join(' ');
				expect(loggedText).not.toContain('super-secret');
				expect(loggedText).not.toContain('/secret/path');
			} finally {
				process.env.NODE_ENV = prevEnv;
				warnSpy.mockRestore();
			}
		});

		it('revalidates DNS before each retry and stops after rebinding to a private address', async () => {
			const dns = require('dns');
			const lookupSpy = jest.spyOn(dns.promises, 'lookup')
				.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
				.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]);
			process.env.NODE_ENV = 'production';
			process.env.JOB_CALLBACK_RETRY_DELAY_MS = '1';
			delete process.env.ALLOW_PRIVATE_CALLBACKS;
			fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

			const job = {
				jobId: 'job-dns-rebinding',
				type: 'expanded-analysis',
				status: 'completed',
				callbackUrl: 'https://rebind.example.com/callback',
				callbackStatus: { status: 'pending', attempts: [] },
				fullResults: [],
				fullScanResults: [],
				deliveryResults: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};
			await jobService.repository.save(job);

			try {
				await jobService._sendCallbackWithRetry(job);

				expect(fetchMock).toHaveBeenCalledTimes(1);
				expect(lookupSpy).toHaveBeenCalledTimes(2);
				const freshJob = await jobService.repository.get(job.jobId);
				expect(freshJob.callbackStatus.status).toBe('failed');
				expect(freshJob.callbackStatus.attempts).toHaveLength(2);
				expect(freshJob.callbackStatus.attempts[1].error).toBe('Callback URL is blocked (private network)');
			} finally {
				lookupSpy.mockRestore();
			}
		});

		it('pins native callback delivery to the DNS answer validated for that attempt', async () => {
			const lookupSpy = jest.spyOn(require('dns').promises, 'lookup')
				.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
			const receivedRequests = [];
			const server = http.createServer((request, response) => {
				let body = '';
				request.setEncoding('utf8');
				request.on('data', (chunk) => {
					body += chunk;
				});
				request.on('end', () => {
					receivedRequests.push({ headers: request.headers, body });
					response.writeHead(200);
					response.end();
				});
			});
			const previousEnv = process.env.NODE_ENV;
			const previousDelay = process.env.JOB_CALLBACK_RETRY_DELAY_MS;
			process.env.NODE_ENV = 'test';
			process.env.JOB_CALLBACK_RETRY_DELAY_MS = '1';

			await new Promise((resolve, reject) => {
				server.once('error', reject);
				server.listen(0, '127.0.0.1', resolve);
			});

			try {
				const { port } = server.address();
				const job = {
					jobId: 'job-dns-pinned-delivery',
					type: 'expanded-analysis',
					status: 'completed',
					callbackUrl: `http://rebind.test:${port}/callback`,
					callbackStatus: { status: 'pending', attempts: [] },
					fullResults: [],
					fullScanResults: [],
					deliveryResults: [],
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
				};
				await jobService.repository.save(job);
				globalThis.fetch = nativeFetch;

				await jobService._sendCallbackWithRetry(job);

				const freshJob = await jobService.repository.get(job.jobId);
				expect(lookupSpy).toHaveBeenCalledTimes(1);
				expect(lookupSpy).toHaveBeenCalledWith('rebind.test', { all: true, verbatim: true });
				expect(receivedRequests).toHaveLength(1);
				expect(receivedRequests[0].headers.host).toBe(`rebind.test:${port}`);
				expect(JSON.parse(receivedRequests[0].body).jobId).toBe(job.jobId);
				expect(freshJob.callbackStatus.status).toBe('success');
			} finally {
				globalThis.fetch = fetchMock;
				await new Promise((resolve) => server.close(resolve));
				process.env.NODE_ENV = previousEnv;
				if (previousDelay === undefined) {
					delete process.env.JOB_CALLBACK_RETRY_DELAY_MS;
				} else {
					process.env.JOB_CALLBACK_RETRY_DELAY_MS = previousDelay;
				}
				lookupSpy.mockRestore();
			}
		});

		it('retries delivery when DNS validation has a transient failure', async () => {
			const dns = require('dns');
			const lookupSpy = jest.spyOn(dns.promises, 'lookup')
				.mockRejectedValueOnce(new Error('ENOTFOUND'))
				.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
			const prevEnv = process.env.NODE_ENV;
			const prevDelay = process.env.JOB_CALLBACK_RETRY_DELAY_MS;
			process.env.NODE_ENV = 'production';
			process.env.JOB_CALLBACK_RETRY_DELAY_MS = '1';
			delete process.env.ALLOW_PRIVATE_CALLBACKS;
			fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

			const job = {
				jobId: 'job-transient-dns-failure',
				type: 'expanded-analysis',
				status: 'completed',
				callbackUrl: 'https://flaky-dns.example.com/callback',
				callbackStatus: { status: 'pending', attempts: [] },
				fullResults: [],
				fullScanResults: [],
				deliveryResults: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};
			await jobService.repository.save(job);

			try {
				await jobService._sendCallbackWithRetry(job);

				expect(lookupSpy).toHaveBeenCalledTimes(2);
				expect(fetchMock).toHaveBeenCalledTimes(1);
				const freshJob = await jobService.repository.get(job.jobId);
				expect(freshJob.callbackStatus.status).toBe('success');
				expect(freshJob.callbackStatus.attempts).toHaveLength(2);
				expect(freshJob.callbackStatus.attempts[0].error).toBe('Callback URL validation failed');
				expect(freshJob.callbackStatus.attempts[1].statusCode).toBe(200);
			} finally {
				process.env.NODE_ENV = prevEnv;
				process.env.JOB_CALLBACK_RETRY_DELAY_MS = prevDelay;
				lookupSpy.mockRestore();
			}
		});

		it('signs payload with HMAC signature if callbackSecret is provided', async () => {
			fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 1.5 },
				rsi: { value: 45 },
			});

			const metadata = await jobService.createJob('expanded-analysis', {
				symbols: ['BINANCE:BTCUSDT'],
				callbackUrl: 'https://example.com/callback',
				callbackSecret: 'super-secret',
			});

			let job = await jobService.getJob(metadata.jobId);
			let attempts = 0;
			while (job.status !== 'completed' && attempts < 10) {
				await delay(20);
				job = await jobService.getJob(metadata.jobId);
				attempts++;
			}

			await delay(100);

			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [, options] = fetchMock.mock.calls[0];
			const signature = options.headers['x-callback-signature'];
			expect(signature).toBeDefined();

			const crypto = require('crypto');
			const expectedSignature = crypto
				.createHmac('sha256', 'super-secret')
				.update([
					options.headers['x-callback-timestamp'],
					options.headers['x-callback-event'],
					options.headers['x-callback-delivery-id'],
					options.body,
				].join('\n'))
				.digest('hex');
			expect(signature).toBe(expectedSignature);
		});

		it('signs payload with server-side configured secret if no client secret is provided', async () => {
			const prevSecret = process.env.JOB_CALLBACK_SIGNING_SECRET;
			process.env.JOB_CALLBACK_SIGNING_SECRET = 'server-secret';
			fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 1.5 },
				rsi: { value: 45 },
			});

			try {
				const metadata = await jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'https://example.com/callback',
				});

				let job = await jobService.getJob(metadata.jobId);
				let attempts = 0;
				while (job.status !== 'completed' && attempts < 10) {
					await delay(20);
					job = await jobService.getJob(metadata.jobId);
					attempts++;
				}

				await delay(100);

				expect(fetchMock).toHaveBeenCalledTimes(1);
				const [, options] = fetchMock.mock.calls[0];
				const signature = options.headers['x-callback-signature'];
				expect(signature).toBeDefined();

				const crypto = require('crypto');
				const expectedSignature = crypto
					.createHmac('sha256', 'server-secret')
					.update([
						options.headers['x-callback-timestamp'],
						options.headers['x-callback-event'],
						options.headers['x-callback-delivery-id'],
						options.body,
					].join('\n'))
					.digest('hex');
				expect(signature).toBe(expectedSignature);
			} finally {
				process.env.JOB_CALLBACK_SIGNING_SECRET = prevSecret;
			}
		});

		it('retries up to 3 times on transient failure and fails open without affecting job status', async () => {
			const prevDelay = process.env.JOB_CALLBACK_RETRY_DELAY_MS;
			process.env.JOB_CALLBACK_RETRY_DELAY_MS = '1';

			fetchMock
				.mockRejectedValueOnce(new Error('Network error'))
				.mockResolvedValueOnce({ ok: false, status: 502, statusText: 'Bad Gateway' })
				.mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Service Unavailable' })
				.mockRejectedValueOnce(new Error('Timeout'));

			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 1.5 },
				rsi: { value: 45 },
			});

			try {
				const metadata = await jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'https://example.com/callback',
				});

				let job = await jobService.getJob(metadata.jobId);
				let attempts = 0;
				while (job.status !== 'completed' && attempts < 10) {
					await delay(20);
					job = await jobService.getJob(metadata.jobId);
					attempts++;
				}

				expect(job.status).toBe('completed');

				let freshJob = await jobService.getJob(metadata.jobId);
				let pollAttempts = 0;
				while ((!freshJob.callbackStatus || freshJob.callbackStatus.status === 'pending') && pollAttempts < 20) {
					await delay(20);
					freshJob = await jobService.getJob(metadata.jobId);
					pollAttempts++;
				}

				expect(fetchMock).toHaveBeenCalledTimes(4);
				const deliveryIds = fetchMock.mock.calls.map(([, options]) => options.headers['x-callback-delivery-id']);
				expect(deliveryIds).toHaveLength(4);
				expect(new Set(deliveryIds).size).toBe(4);
				expect(fetchMock.mock.calls.every(([, options]) => options.headers['x-callback-event'] === 'completed'))
					.toBe(true);

				expect(freshJob.callbackStatus.status).toBe('failed');
				expect(freshJob.callbackStatus.attempts).toHaveLength(4);
				expect(freshJob.callbackStatus.attempts[0].error).toBe('Network error');
				expect(freshJob.callbackStatus.attempts[1].error).toBe('HTTP 502 Bad Gateway');
				expect(freshJob.callbackStatus.attempts[2].error).toBe('HTTP 503 Service Unavailable');
				expect(freshJob.callbackStatus.attempts[3].error).toBe('Timeout');
			} finally {
				process.env.JOB_CALLBACK_RETRY_DELAY_MS = prevDelay;
			}
		});

		it('stops retrying once a retry succeeds', async () => {
			const prevDelay = process.env.JOB_CALLBACK_RETRY_DELAY_MS;
			process.env.JOB_CALLBACK_RETRY_DELAY_MS = '1';

			fetchMock
				.mockRejectedValueOnce(new Error('Network error'))
				.mockResolvedValueOnce({ ok: true, status: 200 });

			tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
				symbol: 'BINANCE:BTCUSDT',
				price_data: { close: 65000, change_percent: 1.5 },
				rsi: { value: 45 },
			});

			try {
				const metadata = await jobService.createJob('expanded-analysis', {
					symbols: ['BINANCE:BTCUSDT'],
					callbackUrl: 'https://example.com/callback',
				});

				let job = await jobService.getJob(metadata.jobId);
				let attempts = 0;
				while (job.status !== 'completed' && attempts < 10) {
					await delay(20);
					job = await jobService.getJob(metadata.jobId);
					attempts++;
				}

				let freshJob = await jobService.getJob(metadata.jobId);
				let pollAttempts = 0;
				while ((!freshJob.callbackStatus || freshJob.callbackStatus.status === 'pending') && pollAttempts < 20) {
					await delay(20);
					freshJob = await jobService.getJob(metadata.jobId);
					pollAttempts++;
				}

				expect(fetchMock).toHaveBeenCalledTimes(2);

				expect(freshJob.callbackStatus.status).toBe('success');
				expect(freshJob.callbackStatus.attempts).toHaveLength(2);
			} finally {
				process.env.JOB_CALLBACK_RETRY_DELAY_MS = prevDelay;
			}
		});

		it.each([400, 401, 403, 404, 422])('stops after one attempt on non-retryable HTTP %s callback', async (statusCode) => {
			const prevDelay = process.env.JOB_CALLBACK_RETRY_DELAY_MS;
			process.env.JOB_CALLBACK_RETRY_DELAY_MS = '1';
			const dns = require('dns');
			const lookupSpy = jest.spyOn(dns.promises, 'lookup')
				.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

			fetchMock.mockResolvedValue({ ok: false, status: statusCode, statusText: 'Client Error' });

			const job = {
				jobId: `job-callback-4xx-${statusCode}`,
				type: 'expanded-analysis',
				status: 'completed',
				callbackUrl: 'https://client-error.example.com/callback',
				callbackStatus: { status: 'pending', attempts: [] },
				fullResults: [],
				fullScanResults: [],
				deliveryResults: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};
			await jobService.repository.save(job);

			try {
				await jobService._sendCallbackWithRetry(job);

				expect(fetchMock).toHaveBeenCalledTimes(1);
				const freshJob = await jobService.repository.get(job.jobId);
				expect(freshJob.callbackStatus.status).toBe('failed');
				expect(freshJob.callbackStatus.attempts).toHaveLength(1);
				expect(freshJob.callbackStatus.attempts[0].statusCode).toBe(statusCode);
				expect(freshJob.callbackStatus.attempts[0].error).toBe(`HTTP ${statusCode} Client Error`);
			} finally {
				process.env.JOB_CALLBACK_RETRY_DELAY_MS = prevDelay;
				lookupSpy.mockRestore();
			}
		});

		it('keeps retrying transient 4xx callbacks (408, 421, 425, 429) up to maxAttempts', async () => {
			const prevDelay = process.env.JOB_CALLBACK_RETRY_DELAY_MS;
			process.env.JOB_CALLBACK_RETRY_DELAY_MS = '1';
			const dns = require('dns');
			const lookupSpy = jest.spyOn(dns.promises, 'lookup')
				.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

			fetchMock
				.mockResolvedValueOnce({ ok: false, status: 408, statusText: 'Request Timeout' })
				.mockResolvedValueOnce({ ok: false, status: 421, statusText: 'Misdirected Request' })
				.mockResolvedValueOnce({ ok: false, status: 425, statusText: 'Too Early' })
				.mockResolvedValue({ ok: false, status: 429, statusText: 'Too Many Requests' });

			const job = {
				jobId: 'job-callback-retryable-4xx',
				type: 'expanded-analysis',
				status: 'completed',
				callbackUrl: 'https://rate-limited.example.com/callback',
				callbackStatus: { status: 'pending', attempts: [] },
				fullResults: [],
				fullScanResults: [],
				deliveryResults: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};
			await jobService.repository.save(job);

			try {
				await jobService._sendCallbackWithRetry(job);

				expect(fetchMock).toHaveBeenCalledTimes(4);
				const freshJob = await jobService.repository.get(job.jobId);
				expect(freshJob.callbackStatus.status).toBe('failed');
				expect(freshJob.callbackStatus.attempts).toHaveLength(4);
				const retriedStatuses = freshJob.callbackStatus.attempts.map((attempt) => attempt.statusCode);
				expect(retriedStatuses).toEqual([408, 421, 425, 429]);
			} finally {
				process.env.JOB_CALLBACK_RETRY_DELAY_MS = prevDelay;
				lookupSpy.mockRestore();
			}
		});
	});

	describe('_broadcastJobProgress', () => {
		it('broadcasts job-progress and scanner-result with persisted job.summary', () => {
			const { adminSseService } = require('../../src/services/sse/AdminSseService');
			const broadcastSpy = jest.spyOn(adminSseService, 'broadcast').mockImplementation(() => {});

			try {
				jobService._broadcastJobProgress({
					jobId: 'job-summary-test',
					type: 'market-scanner',
					status: 'completed',
					summary: { total: 5, passed: 3 },
				});

				expect(broadcastSpy).toHaveBeenCalledWith('job-progress', expect.objectContaining({
					jobId: 'job-summary-test',
					summary: { total: 5, passed: 3 },
				}));

				expect(broadcastSpy).toHaveBeenCalledWith('scanner-result', expect.objectContaining({
					jobId: 'job-summary-test',
					summary: { total: 5, passed: 3 },
				}));
			} finally {
				broadcastSpy.mockRestore();
			}
		});
	});
});
