'use strict';

const { JobService } = require('../../src/services/jobs/JobService');
const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('queued job execution', () => {
	afterEach(() => jest.restoreAllMocks());
	it('renders bearish async levels that match normal and recovered outcomes', async () => {
		const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
		jest.spyOn(tradingViewMcpService, 'analyzeSymbolIdentifier').mockResolvedValue({
			sentiment: 'bearish',
			price_data: { close: 100 },
			technical_indicators: { ATR: 2 },
		});
		jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
		const record = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue('outcome-1');
		const job = { jobId: 'bearish-job', type: 'expanded-analysis', status: 'processing', progress: {} };
		let persisted;
		const service = new JobService({
			get: async () => job,
			save: async (current) => { persisted = JSON.parse(JSON.stringify(current)); return current.jobId; },
		});
		service._sendQueuedNotification = async (current, manager, payload) => {
			expect(payload.text).toContain('por encima');
			return [{ success: true, channel: 'telegram' }];
		};
		await service._executeExpandedAnalysis(job, {
			symbols: [{ raw: 'BINANCE:BTCUSDT', exchange: 'BINANCE', symbol: 'BTCUSDT' }],
			timeframe: '1D', includeMultiTimeframe: false,
		});
		expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ side: 'SELL', stop: 103, target: 94 }));
		service._recordJobOutcomes(persisted, { timeframe: '1D' });
		expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ side: 'SELL', stop: 103, target: 94 }));
	});
	it('keeps the originally rendered BUY levels for legacy bearish checkpoints without side', () => {
		jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
		const record = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue('outcome-1');
		const service = new JobService({});
		service._recordJobOutcomes({
			jobId: 'legacy-bearish', type: 'expanded-analysis',
			fullResults: [{
				status: 'analyzed', input: { symbol: 'BTCUSDT', exchange: 'BINANCE' },
				analysis: { sentiment: 'bearish', price_data: { close: 100 }, technical_indicators: { ATR: 2 } },
			}],
		}, { timeframe: '1D' });
		expect(record).toHaveBeenCalledWith(expect.objectContaining({ side: 'BUY', stop: 97, target: 106 }));
	});
	it('preserves the custom Bollinger threshold from queued metadata', () => {
		const service = new JobService({});

		const parsed = service._parseQueuedJob({
			type: 'market-scanner',
			requestMetadata: {
				type: 'market-scanner',
				exchange: 'BINANCE',
				timeframe: '4h',
				scans: ['bollinger_scan'],
				limit: 5,
				bbwThreshold: 0.12,
				ranked: false,
				includeMultiTimeframe: false,
			},
		});

		expect(parsed.bbwThreshold).toBe(0.12);
	});

	it('claims a durable job before starting its domain work', async () => {
		const job = {
			jobId: 'job-123',
			type: 'expanded-analysis',
			status: 'processing',
			requestMetadata: {
				type: 'expanded-analysis',
				symbols: ['BINANCE:BTCUSDT'],
				timeframe: '1D',
				includeMultiTimeframe: false,
				analysisMode: 'standard',
			},
		};
		const repository = {
			claim: jest.fn().mockResolvedValue({ claimed: true, job }),
		};
		const service = new JobService(repository);
		service._runBackgroundJob = jest.fn().mockResolvedValue(undefined);

		await service.processQueuedJob('job-123', null, 'worker-1');

		expect(repository.claim).toHaveBeenCalledWith('job-123', 'worker-1');
		expect(service._runBackgroundJob).toHaveBeenCalledWith(
			'job-123',
			expect.objectContaining({
				symbols: [expect.objectContaining({ raw: 'BINANCE:BTCUSDT' })],
			}),
			job.requestMetadata,
			null,
			'worker-1',
		);
	});

	it('asks BullMQ to retry when another worker still owns the claim', async () => {
		const repository = {
			claim: jest.fn().mockResolvedValue({ claimed: false, reason: 'active' }),
		};
		const service = new JobService(repository);

		await expect(service.processQueuedJob('job-123', null, 'worker-2')).rejects.toMatchObject({
			code: 'JOB_CLAIM_ACTIVE',
		});
	});

	it('reconciles callbacks when a terminal job is redelivered', async () => {
		const terminalJob = {
			jobId: 'job-123',
			status: 'completed',
			callbackUrl: 'https://example.com/callback',
			callbackEvents: ['completed'],
			callbackStatus: { status: 'pending', attempts: [] },
		};
		const repository = {
			claim: jest.fn().mockResolvedValue({ claimed: false, reason: 'terminal' }),
			get: jest.fn().mockResolvedValue(terminalJob),
		};
		const service = new JobService(repository);
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);

		await expect(service.processQueuedJob('job-123', null, 'worker-1')).resolves.toEqual({
			skipped: true,
			reason: 'terminal',
		});

		expect(service._triggerCallbackIfConfigured).toHaveBeenCalledWith(
			terminalJob,
			{ awaitDelivery: true },
		);
	});

	it('records outcomes when an already-completed job is redelivered', async () => {
		jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
		const record = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue('outcome-1');
		const job = {
			jobId: 'terminal-job', type: 'expanded-analysis', status: 'completed',
			startedAt: '2026-10-02T12:00:00.000Z',
			requestMetadata: { timeframe: '4h' },
			deliveryCheckpoint: { status: 'completed', completedAt: '2026-10-02T12:00:05.500Z' },
			fullResults: [{ status: 'analyzed', input: { symbol: 'BTCUSDT', exchange: 'BINANCE' }, analysis: { price_data: { close: 50000 } } }],
		};
		const service = new JobService({ claim: async () => ({ claimed: false, reason: 'terminal' }), get: async () => job });
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);
		await service.processQueuedJob(job.jobId);
		expect(record).toHaveBeenCalledWith(expect.objectContaining({ price: 50000, timeframe: '4h', idempotencyKey: 'job:terminal-job:expanded-analysis:0', receivedAt: '2026-10-02T12:00:05.500Z', processingTimeMs: 5500 }));
	});

	it('waits for callback reconciliation before acknowledging terminal redelivery', async () => {
		const terminalJob = {
			jobId: 'job-123',
			status: 'completed',
			callbackUrl: 'https://example.com/callback',
			callbackEvents: ['completed'],
			callbackStatus: { status: 'pending', attempts: [] },
		};
		const repository = {
			claim: jest.fn().mockResolvedValue({ claimed: false, reason: 'terminal' }),
			get: jest.fn().mockResolvedValue(terminalJob),
		};
		const service = new JobService(repository);
		let resolveCallback;
		service._sendCallbackWithRetry = jest.fn(() => new Promise((resolve) => {
			resolveCallback = resolve;
		}));

		let settled = false;
		const run = service.processQueuedJob('job-123', null, 'worker-1').then((result) => {
			settled = true;
			return result;
		});
		await Promise.resolve();
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));

		expect(settled).toBe(false);
		resolveCallback();
		await expect(run).resolves.toEqual({ skipped: true, reason: 'terminal' });
	});

	it.each(['expanded-analysis', 'market-scanner'])('records recovered %s outcomes without replaying delivery', async (type) => {
		const enabled = jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
		const record = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue('outcome-1');
		const job = {
			jobId: 'job-123',
			type,
			status: 'processing',
			createdAt: '2026-10-02T11:59:00.000Z',
			startedAt: '2026-10-02T12:00:00.000Z',
			execution: {
				mode: 'render-worker',
				status: 'claimed',
				workerId: 'worker-1',
				attempt: 2,
			},
			requestMetadata: {
				type: 'expanded-analysis',
				symbols: ['BINANCE:BTCUSDT'],
			},
			fullResults: [{ symbol: 'BINANCE:BTCUSDT', status: 'analyzed', input: { exchange: 'BINANCE', symbol: 'BTCUSDT' }, analysis: { price_data: { close: 50000 } } }],
			fullScanResults: [{ scan: 'top_gainers', status: 'success', items: [{ symbol: 'BINANCE:BTCUSDT', changePercent: 5, indicators: { close: 50000 } }] }],
			deliveryCheckpoint: {
				status: 'completed',
				completedAt: '2026-10-02T12:00:05.500Z',
				results: [{ success: true, channel: 'telegram', messageId: 'message-1' }],
			},
		};
		const repository = {
			get: jest.fn().mockResolvedValue(job),
			save: jest.fn().mockResolvedValue(job.jobId),
		};
		const service = new JobService(repository);
		service._executeExpandedAnalysis = jest.fn();
		service._executeMarketScanner = jest.fn();
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);

		await service._runBackgroundJob(
			job.jobId,
			{ symbols: [{ raw: 'BINANCE:BTCUSDT' }] },
			job.requestMetadata,
			null,
			'worker-1',
		);

		expect(service._executeExpandedAnalysis).not.toHaveBeenCalled();
		expect(service._executeMarketScanner).not.toHaveBeenCalled();
		expect(record).toHaveBeenCalledTimes(1);
		expect(record).toHaveBeenCalledWith(expect.objectContaining({ source: type, price: 50000, idempotencyKey: expect.any(String), receivedAt: '2026-10-02T12:00:05.500Z', processingTimeMs: 5500 }));
		expect(job.startedAt).toBe('2026-10-02T12:00:00.000Z');
		record.mockRestore();
		enabled.mockRestore();
		expect(service._triggerCallbackIfConfigured).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'completed' }),
			{ awaitDelivery: true },
		);
	});

	it('persists execution start before domain work so queue wait is excluded from latency', async () => {
		jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-02T12:00:00.000Z'));
		const job = { jobId: 'fresh-job', type: 'expanded-analysis', createdAt: '2026-10-02T11:00:00.000Z' };
		let persisted;
		const service = new JobService({
			get: async () => job,
			save: async (current) => { persisted = JSON.parse(JSON.stringify(current)); return current.jobId; },
		});
		service._executeExpandedAnalysis = async () => {
			expect(persisted.startedAt).toBe('2026-10-02T12:00:00.000Z');
			job.status = 'completed';
		};
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);
		await service._runBackgroundJob(job.jobId, {}, {}, null);
		expect(job.status).toBe('completed');
		expect(persisted.startedAt).toBe('2026-10-02T12:00:00.000Z');
	});

	it('stops a redelivered job when the prior notification outcome is unknown', async () => {
		const job = {
			jobId: 'job-123',
			type: 'expanded-analysis',
			status: 'processing',
			createdAt: new Date().toISOString(),
			execution: {
				mode: 'render-worker',
				status: 'claimed',
				workerId: 'worker-1',
				attempt: 2,
			},
			requestMetadata: {
				type: 'expanded-analysis',
				symbols: ['BINANCE:BTCUSDT'],
			},
			deliveryCheckpoint: { status: 'in_flight', deliveryId: 'delivery-1' },
		};
		const repository = {
			get: jest.fn().mockResolvedValue(job),
			save: jest.fn().mockResolvedValue(job.jobId),
		};
		const service = new JobService(repository);
		service._executeExpandedAnalysis = jest.fn();

		await expect(service._runBackgroundJob(
			job.jobId,
			{ symbols: [{ raw: 'BINANCE:BTCUSDT' }] },
			job.requestMetadata,
			null,
			'worker-1',
		)).rejects.toMatchObject({ code: 'JOB_DELIVERY_RECONCILIATION_REQUIRED' });

		expect(service._executeExpandedAnalysis).not.toHaveBeenCalled();
	});

	it('persists a durable delivery checkpoint around notification sending', async () => {
		const job = {
			jobId: 'job-123',
			status: 'processing',
			execution: {
				mode: 'render-worker',
				status: 'running',
				workerId: 'worker-1',
				attempt: 2,
			},
			_workerId: 'worker-1',
		};
		const savedJobs = [];
		const repository = {
			get: jest.fn().mockResolvedValue(job),
			save: jest.fn().mockImplementation(async (currentJob) => {
				savedJobs.push(JSON.parse(JSON.stringify(currentJob)));
				return currentJob.jobId;
			}),
		};
		const service = new JobService(repository);
		const results = [{ success: true, channel: 'telegram', messageId: 'message-1' }];
		const notificationManager = {
			sendToAll: jest.fn().mockResolvedValue(results),
			getEnabledChannels: () => ['telegram'],
		};

		await expect(service._sendQueuedNotification(
			job,
			notificationManager,
			{ text: 'BTC alert' },
			{},
		)).resolves.toEqual(results);

		expect(savedJobs[0]).toEqual(
			expect.objectContaining({
				deliveryCheckpoint: expect.objectContaining({ status: 'in_flight' }),
			}),
		);
		expect(notificationManager.sendToAll).toHaveBeenCalledTimes(1);
		expect(savedJobs[1]).toEqual(
			expect.objectContaining({
				deliveryCheckpoint: expect.objectContaining({
					status: 'completed',
					results,
				}),
			}),
		);
	});

	it('aborts queued delivery when a terminal state wins before the checkpoint', async () => {
		const job = {
			jobId: 'job-123',
			status: 'processing',
			execution: {
				mode: 'render-worker',
				status: 'running',
				workerId: 'worker-1',
				attempt: 2,
			},
			_workerId: 'worker-1',
		};
		const repository = {
			get: jest.fn().mockResolvedValue({ ...job, status: 'cancelled' }),
			save: jest.fn(),
		};
		const service = new JobService(repository);
		const notificationManager = {
			sendToAll: jest.fn().mockResolvedValue([]),
			getEnabledChannels: () => ['telegram'],
		};

		await expect(service._sendQueuedNotification(
			job,
			notificationManager,
			{ text: 'BTC alert' },
			{},
		)).rejects.toMatchObject({ code: 'JOB_CLAIM_LOST' });

		expect(notificationManager.sendToAll).not.toHaveBeenCalled();
		expect(repository.save).not.toHaveBeenCalled();
	});

	it('preserves a completed delivery when checkpoint persistence fails after sending', async () => {
		jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
		const record = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue('outcome-1');
		const job = {
			jobId: 'job-123',
			type: 'expanded-analysis',
			status: 'processing',
			execution: {
				mode: 'render-worker',
				status: 'claimed',
				workerId: 'worker-1',
				attempt: 2,
			},
			_workerId: 'worker-1',
			fullResults: [{ status: 'analyzed', input: { exchange: 'BINANCE', symbol: 'BTCUSDT' }, analysis: { price_data: { close: 50000 } } }],
			fullScanResults: [],
		};
		const savedJobs = [];
		const checkpointError = new Error('Firestore checkpoint unavailable');
		const repository = {
			get: jest.fn().mockResolvedValue(job),
			save: jest.fn().mockImplementation(async currentJob => {
				savedJobs.push(JSON.parse(JSON.stringify(currentJob)));
				return currentJob.jobId;
			}),
		};
		const service = new JobService(repository);
		const results = [{ success: true, channel: 'telegram', messageId: 'message-1' }];
		service._executeExpandedAnalysis = jest.fn(async currentJob => {
			currentJob.deliveryResults = results;
			currentJob.deliveryCheckpoint = {
				status: 'completed',
				results,
			};
			throw checkpointError;
		});
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);

		await expect(service._runBackgroundJob(
			job.jobId,
			{},
			null,
			null,
			'worker-1',
		)).resolves.toBeUndefined();

		expect(savedJobs.at(-1)).toEqual(expect.objectContaining({
			status: 'completed',
			deliveryCheckpoint: expect.objectContaining({ status: 'completed', results }),
		}));
		expect(record).toHaveBeenCalledWith(expect.objectContaining({ price: 50000, idempotencyKey: 'job:job-123:expanded-analysis:0' }));
		expect(service._triggerCallbackIfConfigured).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'completed' }),
			{ awaitDelivery: true },
		);
	});

	it('binds processor failures to the Firestore claim attempt', async () => {
		const job = {
			jobId: 'job-123',
			type: 'expanded-analysis',
			status: 'processing',
			execution: { mode: 'render-worker', status: 'claimed', workerId: 'worker-1', attempt: 4 },
			requestMetadata: {
				type: 'expanded-analysis',
				symbols: ['BINANCE:BTCUSDT'],
			},
		};
		const repository = {
			claim: jest.fn().mockResolvedValue({ claimed: true, job }),
		};
		const service = new JobService(repository);
		const error = new Error('worker failed');
		service._runBackgroundJob = jest.fn().mockRejectedValue(error);

		await expect(service.processQueuedJob('job-123', null, 'worker-1')).rejects.toMatchObject({
			claimAttempt: 4,
		});
	});

	it('persists a terminal failure for a final worker attempt', async () => {
		const repository = {
			failClaim: jest.fn().mockResolvedValue(true),
			get: jest.fn().mockResolvedValue({ jobId: 'job-123', status: 'failed' }),
		};
		const service = new JobService(repository);
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);
		const error = Object.assign(new Error('permanent failure'), { code: 'PERMANENT_FAILURE' });

		await expect(service.failQueuedJob('job-123', 'worker-1', error)).resolves.toBe(true);

		expect(repository.failClaim).toHaveBeenCalledWith('job-123', 'worker-1', error);
		expect(service._triggerCallbackIfConfigured).toHaveBeenCalledWith(
			expect.objectContaining({ jobId: 'job-123', status: 'failed' }),
			{ awaitDelivery: true },
		);
	});

	it('reconciles a pending callback when terminal failure was already persisted', async () => {
		const terminalJob = {
			jobId: 'job-123',
			status: 'failed',
			callbackUrl: 'https://example.com/callback',
			callbackEvents: ['failed'],
			callbackStatus: { status: 'pending', attempts: [] },
		};
		const repository = {
			failClaim: jest.fn().mockResolvedValue(false),
			get: jest.fn().mockResolvedValue(terminalJob),
		};
		const service = new JobService(repository);
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);
		const error = Object.assign(new Error('permanent failure'), { code: 'PERMANENT_FAILURE' });

		await expect(service.failQueuedJob('job-123', 'worker-1', error, 3)).resolves.toBe(true);

		expect(service._triggerCallbackIfConfigured).toHaveBeenCalledWith(
			terminalJob,
			{ awaitDelivery: true },
		);
	});

	it('rejects worker persistence when the durable save loses ownership', async () => {
		const repository = {
			get: jest.fn().mockResolvedValue({ jobId: 'job-123' }),
			save: jest.fn().mockResolvedValue(null),
		};
		const service = new JobService(repository);
		const job = {
			jobId: 'job-123',
			status: 'processing',
			execution: { mode: 'render-worker', status: 'running', workerId: 'worker-1' },
			_workerId: 'worker-1',
		};

		await expect(service._persistJob(job)).rejects.toMatchObject({ code: 'JOB_CLAIM_LOST' });
	});

	it('renews a render-worker claim while processing a job', async () => {
		const previousLeaseMs = process.env.JOB_QUEUE_CLAIM_LEASE_MS;
		process.env.JOB_QUEUE_CLAIM_LEASE_MS = '20';
		const job = {
			jobId: 'job-123',
			type: 'expanded-analysis',
			status: 'processing',
			execution: { mode: 'render-worker', status: 'claimed', workerId: 'worker-1', attempt: 3 },
			createdAt: new Date().toISOString(),
		};
		const repository = {
			get: jest.fn().mockResolvedValue(job),
			save: jest.fn().mockResolvedValue('job-123'),
			renewClaim: jest.fn().mockResolvedValue(true),
		};
		const service = new JobService(repository);
		let finishExecution;
		service._executeExpandedAnalysis = jest.fn().mockReturnValue(new Promise((resolve) => {
			finishExecution = resolve;
		}));
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);

		try {
			const runPromise = service._runBackgroundJob('job-123', {}, null, null, 'worker-1');
			await delay(30);
			expect(service._executeExpandedAnalysis).toHaveBeenCalled();
			expect(repository.renewClaim).toHaveBeenCalledWith('job-123', 'worker-1', 3);
			finishExecution();
			await runPromise;
		} finally {
			if (previousLeaseMs === undefined) {
				delete process.env.JOB_QUEUE_CLAIM_LEASE_MS;
			} else {
				process.env.JOB_QUEUE_CLAIM_LEASE_MS = previousLeaseMs;
			}
		}
	});

	it('aborts and skips persistence when a render-worker claim is lost', async () => {
		const previousLeaseMs = process.env.JOB_QUEUE_CLAIM_LEASE_MS;
		process.env.JOB_QUEUE_CLAIM_LEASE_MS = '20';
		const job = {
			jobId: 'job-123',
			type: 'expanded-analysis',
			status: 'processing',
			execution: { mode: 'render-worker', status: 'claimed', workerId: 'worker-1' },
			createdAt: new Date().toISOString(),
		};
		const repository = {
			get: jest.fn().mockResolvedValue(job),
			save: jest.fn().mockResolvedValue('job-123'),
			renewClaim: jest.fn().mockResolvedValue(false),
		};
		const service = new JobService(repository);
		const execution = new Promise((resolve) => {
			service._executeExpandedAnalysis = jest.fn((currentJob, parsed, signal) => {
				signal.addEventListener('abort', resolve, { once: true });
				return execution;
			});
		});

		try {
			const run = service._runBackgroundJob(
				'job-123',
				{ symbols: [{ raw: 'BINANCE:BTCUSDT' }] },
				job.requestMetadata,
				null,
				'worker-1',
			);
			await delay(30);
			await execution;
			await run;
			expect(repository.renewClaim).toHaveBeenCalled();
			expect(repository.save).toHaveBeenCalledTimes(1);
		} finally {
			if (previousLeaseMs === undefined) delete process.env.JOB_QUEUE_CLAIM_LEASE_MS;
			else process.env.JOB_QUEUE_CLAIM_LEASE_MS = previousLeaseMs;
		}
	});

	it('rejects queued execution when claim renewal storage fails', async () => {
		const previousLeaseMs = process.env.JOB_QUEUE_CLAIM_LEASE_MS;
		process.env.JOB_QUEUE_CLAIM_LEASE_MS = '20';
		const job = {
			jobId: 'job-123',
			type: 'expanded-analysis',
			status: 'processing',
			execution: { mode: 'render-worker', status: 'claimed', workerId: 'worker-1' },
			createdAt: new Date().toISOString(),
		};
		const renewalError = Object.assign(new Error('Firestore unavailable'), {
			code: 'JOB_CLAIM_RENEWAL_UNAVAILABLE',
		});
		const repository = {
			get: jest.fn().mockResolvedValue(job),
			save: jest.fn().mockResolvedValue('job-123'),
			renewClaim: jest.fn().mockRejectedValue(renewalError),
		};
		const service = new JobService(repository);
		const execution = new Promise((resolve) => {
			service._executeExpandedAnalysis = jest.fn((currentJob, parsed, signal) => {
				signal.addEventListener('abort', resolve, { once: true });
				return execution;
			});
		});

		try {
			const run = service._runBackgroundJob(
				'job-123',
				{ symbols: [{ raw: 'BINANCE:BTCUSDT' }] },
				job.requestMetadata,
				null,
				'worker-1',
			);
			const runOutcome = run.then(
				() => ({ code: 'UNEXPECTED_SUCCESS' }),
				(error) => error,
			);
			await delay(30);
			await execution;
			await expect(runOutcome).resolves.toMatchObject({ code: 'JOB_CLAIM_RENEWAL_UNAVAILABLE' });
			expect(repository.save).toHaveBeenCalledTimes(1);
		} finally {
			if (previousLeaseMs === undefined) delete process.env.JOB_QUEUE_CLAIM_LEASE_MS;
			else process.env.JOB_QUEUE_CLAIM_LEASE_MS = previousLeaseMs;
		}
	});

	it('does not hide an error reading job state when final state is cancelled', async () => {
		const job = { jobId: 'job-read-failure', type: 'expanded-analysis', status: 'processing' };
		const readError = new Error('job state unavailable');
		const repository = {
			get: jest.fn().mockResolvedValueOnce(job).mockRejectedValueOnce(readError)
				.mockResolvedValueOnce({ ...job, status: 'cancelled' }),
			save: jest.fn().mockResolvedValue(job.jobId),
		};
		const service = new JobService(repository);
		service._persistJob = jest.fn().mockResolvedValue(true);
		service._executeExpandedAnalysis = jest.fn().mockRejectedValue(new Error('analysis failed'));
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);
		await expect(service._runBackgroundJob(job.jobId, {}, null, null)).rejects.toThrow('job state unavailable');
	});

	it('gracefully finalizes queued job cancellation during expanded analysis without claim loss', async () => {
		const jobRecord = {
			jobId: 'job-cancel-test',
			type: 'expanded-analysis',
			status: 'processing',
			progress: { current: 0, total: 2, status: 'Starting' },
			execution: { mode: 'render-worker', status: 'claimed', workerId: 'worker-1', attempt: 1 },
			createdAt: new Date().toISOString(),
			callbackUrl: 'https://example.com/callback',
			callbackEvents: ['cancelled'],
			callbackStatus: { status: 'pending', attempts: [] },
		};

		const repository = {
			get: jest.fn(async () => JSON.parse(JSON.stringify(jobRecord))),
			save: jest.fn(async (savedJob) => {
				Object.assign(jobRecord, JSON.parse(JSON.stringify(savedJob)));
				return savedJob.jobId;
			}),
		};

		const service = new JobService(repository);
		service._triggerCallbackIfConfigured = jest.fn().mockResolvedValue(undefined);

		const parsed = {
			symbols: [
				{ raw: 'BINANCE:BTCUSDT', exchange: 'BINANCE', symbol: 'BTCUSDT' },
				{ raw: 'BINANCE:ETHUSDT', exchange: 'BINANCE', symbol: 'ETHUSDT' },
			],
			timeframe: '1D',
			includeMultiTimeframe: false,
		};

		const run = service._runBackgroundJob(
			jobRecord.jobId,
			parsed,
			jobRecord,
			null,
			'worker-1',
		);

		// Simulate cancelJob arriving after starting
		await delay(10);
		jobRecord.status = 'cancelled';
		const controller = service.activeControllers.get(jobRecord.jobId);
		if (controller) {
			controller.abort(new Error('Job was cancelled by user'));
		}

		await run;

		expect(jobRecord.status).toBe('cancelled');
		expect(jobRecord.execution.status).toBe('cancelled');
		expect(service._triggerCallbackIfConfigured).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'cancelled' }),
			{ awaitDelivery: true },
		);
	});
});
