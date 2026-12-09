const { createProcessLifecycle, parseShutdownTimeout } = require('../../src/lib/processLifecycle');

describe('process lifecycle coordinator', () => {
	it('bounds configured shutdown timeouts and falls back for invalid values', () => {
		expect(parseShutdownTimeout('1500')).toBe(1500);
		expect(parseShutdownTimeout('60000')).toBe(30000);
		expect(parseShutdownTimeout('invalid')).toBe(10000);
		expect(parseShutdownTimeout('0')).toBe(10000);
	});

	it('drains the server and runs cleanup once when signals repeat', async () => {
		const server = { close: jest.fn((callback) => callback()) };
		const bot = { stop: jest.fn().mockResolvedValue(undefined) };
		const stopWorker = jest.fn().mockResolvedValue(undefined);
		const stopNewsMonitorScheduler = jest.fn().mockResolvedValue(undefined);
		const stopAlertScheduler = jest.fn().mockResolvedValue(undefined);
		const shutdownNewsMonitor = jest.fn();
		const flushSentry = jest.fn().mockResolvedValue(true);
		const forceExit = jest.fn();

		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			getBot: () => bot,
			stopSignalOutcomeWorker: stopWorker,
			stopNewsMonitorScheduler,
			stopAlertScheduler,
			shutdownNewsMonitor,
			flushSentry,
			timeoutMs: 100,
			forceExit,
		});

		const firstShutdown = lifecycle.handleSignal('SIGTERM');
		const secondShutdown = lifecycle.handleSignal('SIGINT');

		expect(lifecycle.isShuttingDown()).toBe(true);
		expect(secondShutdown).toBe(firstShutdown);
		await firstShutdown;

		expect(server.close).toHaveBeenCalledTimes(1);
		expect(stopWorker).toHaveBeenCalledWith({ drain: true });
		expect(stopNewsMonitorScheduler).toHaveBeenCalledWith({ drain: true });
		expect(stopAlertScheduler).toHaveBeenCalledWith({ drain: true });
		expect(shutdownNewsMonitor).toHaveBeenCalledTimes(1);
		expect(bot.stop).toHaveBeenCalledWith('SIGTERM');
		expect(flushSentry).toHaveBeenCalledWith(100);
		expect(forceExit).toHaveBeenCalledWith(0);
	});

	it('forces exit and closes remaining connections after the deadline', async () => {
		const server = {
			close: jest.fn(),
			closeAllConnections: jest.fn(),
		};
		const forceExit = jest.fn();
		const finalizeBackgroundJobs = jest.fn().mockResolvedValue(undefined);

		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			finalizeBackgroundJobs,
			timeoutMs: 5,
			forceExit,
		});

		await expect(lifecycle.handleSignal('SIGTERM')).resolves.toEqual({ timedOut: true });

		expect(server.closeAllConnections).toHaveBeenCalledTimes(1);
		expect(finalizeBackgroundJobs).toHaveBeenCalledTimes(1);
		expect(forceExit).toHaveBeenCalledWith(1);
	});

	it('starts Telegram shutdown while HTTP connections drain', async () => {
		const events = [];
		let releaseServerClose;
		const server = {
			close: jest.fn((callback) => {
				events.push('server-start');
				releaseServerClose = callback;
			}),
		};
		const bot = { stop: jest.fn(() => events.push('bot')) };
		const forceExit = jest.fn();
		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			getBot: () => bot,
			forceExit,
		});

		const shutdown = lifecycle.handleSignal('SIGTERM');
		await new Promise((resolve) => setImmediate(resolve));

		expect(events).toEqual(['server-start', 'bot']);
		releaseServerClose();
		await shutdown;
		expect(forceExit).toHaveBeenCalledWith(0);
	});

	it('retries Telegram stop if polling starts after shutdown begins', async () => {
		let releaseLaunch;
		let stopAttempts = 0;
		const launchPromise = new Promise((resolve) => { releaseLaunch = resolve; });
		const bot = {
			stop: jest.fn(() => {
				stopAttempts += 1;
				if (stopAttempts === 1) {
					throw new Error('Bot is not running!');
				}
				releaseLaunch();
			}),
		};
		const server = { close: jest.fn((callback) => callback()) };
		const forceExit = jest.fn();
		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			getBot: () => bot,
			getBotLaunchPromise: () => launchPromise,
			forceExit,
		});

		await lifecycle.handleSignal('SIGTERM');

		expect(stopAttempts).toBeGreaterThanOrEqual(2);
		expect(forceExit).toHaveBeenCalledWith(0);
	});

	it('bounds unfinished-job finalization before forced exit', async () => {
		const server = { close: jest.fn() };
		const finalizeBackgroundJobs = jest.fn(() => new Promise(() => {}));
		const forceExit = jest.fn();
		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			finalizeBackgroundJobs,
			timeoutMs: 5,
			finalizationTimeoutMs: 5,
			forceExit,
		});

		await lifecycle.handleSignal('SIGTERM');

		expect(finalizeBackgroundJobs).toHaveBeenCalledTimes(1);
		expect(forceExit).toHaveBeenCalledWith(1);
	});

	it('waits for background jobs and Telegram polling before flushing Sentry', async () => {
		const events = [];
		let releaseJobs;
		let releasePolling;
		const jobsPromise = new Promise((resolve) => { releaseJobs = resolve; });
		const pollingPromise = new Promise((resolve) => { releasePolling = resolve; });
		const server = { close: jest.fn((callback) => {
			events.push('server');
			callback();
		}) };
		const bot = { stop: jest.fn(() => events.push('bot')) };
		const forceExit = jest.fn((code) => events.push(`exit:${code}`));

		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			getBot: () => bot,
			getBotLaunchPromise: () => pollingPromise,
			waitForBackgroundJobs: () => {
				events.push('jobs');
				return jobsPromise;
			},
			stopSignalOutcomeWorker: () => events.push('worker'),
			shutdownNewsMonitor: () => events.push('news'),
			flushSentry: () => events.push('sentry'),
			forceExit,
		});

		const shutdown = lifecycle.handleSignal('SIGTERM');
		await new Promise((resolve) => setImmediate(resolve));

		expect(events).toEqual(['server', 'bot']);
		expect(forceExit).not.toHaveBeenCalled();

		releasePolling();
		await new Promise((resolve) => setImmediate(resolve));
		expect(events.slice(0, 5)).toEqual(['server', 'bot', 'worker', 'news', 'jobs']);
		expect(events).not.toContain('sentry');

		releaseJobs();
		await shutdown;

		expect(events).toEqual(['server', 'bot', 'worker', 'news', 'jobs', 'sentry', 'exit:0']);
	});

	it('stops the backlog monitor before tearing down Telegram', async () => {
		const events = [];
		const server = { close: jest.fn((callback) => callback()) };
		const bot = { stop: jest.fn(async () => { events.push('bot'); }) };
		let releaseMonitor;
		const monitorDrain = new Promise((resolve) => { releaseMonitor = resolve; });
		const forceExit = jest.fn();

		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			getBot: () => bot,
			stopJobBacklogMonitor: async () => {
				events.push('monitor:stop');
				await monitorDrain;
				events.push('monitor:drained');
			},
			flushSentry: jest.fn().mockResolvedValue(true),
			timeoutMs: 5000,
			forceExit,
		});

		const shutdown = lifecycle.handleSignal('SIGTERM');
		await new Promise((resolve) => setImmediate(resolve));

		// The monitor's timer is cleared in the same turn shutdown begins, before
		// the bot is stopped. A probe armed during the shutdown window would page
		// an operator through a bot that is already shutting down, so the stop must
		// be initiated first rather than after the bot teardown is awaited.
		expect(events).toEqual(['monitor:stop', 'bot']);

		// The in-flight probe is still drained before cleanup completes.
		releaseMonitor();
		await shutdown;

		expect(events).toEqual(['monitor:stop', 'bot', 'monitor:drained']);
		expect(bot.stop).toHaveBeenCalledTimes(1);
		expect(forceExit).toHaveBeenCalledWith(0);
	});

	it('waits for post-response persistence before flushing Sentry', async () => {
		const events = [];
		let releasePersistence;
		const persistence = new Promise((resolve) => { releasePersistence = resolve; });
		const server = { close: jest.fn((callback) => {
			events.push('server');
			callback();
		}) };
		const forceExit = jest.fn((code) => events.push(`exit:${code}`));

		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			waitForBackgroundTasks: () => {
				events.push('persistence');
				return persistence;
			},
			flushSentry: () => events.push('sentry'),
			forceExit,
		});

		const shutdown = lifecycle.handleSignal('SIGTERM');
		await new Promise((resolve) => setImmediate(resolve));

		expect(events).toEqual(['server', 'persistence']);
		expect(forceExit).not.toHaveBeenCalled();

		releasePersistence();
		await shutdown;

		expect(events).toEqual(['server', 'persistence', 'sentry', 'exit:0']);
	});

	it('waits for asynchronous bootstrap before exiting', async () => {
		let releaseBootstrap;
		const bootstrap = new Promise((resolve) => { releaseBootstrap = resolve; });
		const server = { close: jest.fn((callback) => callback()) };
		const forceExit = jest.fn();
		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			getBootstrapPromise: () => bootstrap,
			forceExit,
		});

		const shutdown = lifecycle.handleSignal('SIGTERM');
		await new Promise((resolve) => setImmediate(resolve));

		expect(forceExit).not.toHaveBeenCalled();
		releaseBootstrap();
		await shutdown;

		expect(forceExit).toHaveBeenCalledWith(0);
	});

	it('waits for background jobs before draining tracked persistence tasks', async () => {
		const events = [];
		let releaseJobs;
		const jobs = new Promise((resolve) => { releaseJobs = resolve; });
		const server = { close: jest.fn((callback) => callback()) };
		const forceExit = jest.fn();

		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			waitForBackgroundJobs: () => {
				events.push('jobs');
				return jobs;
			},
			waitForBackgroundTasks: () => {
				events.push('persistence');
				return undefined;
			},
			forceExit,
		});

		const shutdown = lifecycle.handleSignal('SIGTERM');
		await new Promise((resolve) => setImmediate(resolve));

		expect(events).toEqual(['jobs']);
		expect(forceExit).not.toHaveBeenCalled();

		releaseJobs();
		await shutdown;

		expect(events).toEqual(['jobs', 'persistence']);
		expect(forceExit).toHaveBeenCalledWith(0);
	});

	it('stops service timers before draining tasks and reports the bounded timer result', async () => {
		const events = [];
		let timerTimeoutMs;
		const timerDrain = { registered: 2, drained: 1, failed: 1 };
		const server = { close: jest.fn((callback) => {
			events.push('server');
			callback();
		}) };
		const lifecycle = createProcessLifecycle({
			getServer: () => server,
			stopSignalOutcomeWorker: ({ drain }) => {
				events.push('worker-stop');
				expect(drain).toBe(true);
			},
			waitForBackgroundJobs: () => { events.push('jobs'); },
			waitForBackgroundTasks: () => { events.push('tasks'); },
			stopBackgroundTimers: ({ timeoutMs }) => {
				events.push('timer-drain');
				timerTimeoutMs = timeoutMs;
				return timerDrain;
			},
			reportBackgroundTimerDrain: (stats) => {
				events.push('timer-report');
				expect(stats).toEqual(timerDrain);
			},
			flushSentry: () => { events.push('sentry-flush'); },
			timeoutMs: 5000,
			finalizationTimeoutMs: 4000,
			forceExit: (code) => events.push(`exit:${code}`),
		});

		await lifecycle.handleSignal('SIGTERM');

		expect(events.indexOf('worker-stop')).toBeLessThan(events.indexOf('jobs'));
		expect(events.indexOf('jobs')).toBeLessThan(events.indexOf('tasks'));
		expect(events.indexOf('tasks')).toBeLessThan(events.indexOf('timer-drain'));
		expect(events.indexOf('timer-drain')).toBeLessThan(events.indexOf('timer-report'));
		expect(events.indexOf('timer-report')).toBeLessThan(events.indexOf('sentry-flush'));
		expect(timerTimeoutMs).toBe(2000);
		expect(events).toContain('exit:0');
	});

	it('continues shutdown when the background timer registry fails', async () => {
		const forceExit = jest.fn();
		const flushSentry = jest.fn();
		const reportBackgroundTimerDrain = jest.fn();
		const lifecycle = createProcessLifecycle({
			stopBackgroundTimers: jest.fn().mockRejectedValue(new Error('timer drain failed')),
			reportBackgroundTimerDrain,
			flushSentry,
			forceExit,
			logger: { info: jest.fn(), warn: jest.fn() },
		});

		await expect(lifecycle.handleSignal('SIGTERM')).resolves.toEqual({ timedOut: false });

		expect(reportBackgroundTimerDrain).not.toHaveBeenCalled();
		expect(flushSentry).toHaveBeenCalledTimes(1);
		expect(forceExit).toHaveBeenCalledWith(0);
	});
});
