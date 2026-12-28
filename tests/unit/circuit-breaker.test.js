'use strict';

const { CircuitBreaker, CircuitBreakerError } = require('../../src/lib/circuitBreaker');

describe('CircuitBreaker', () => {
	let originalEnv;

	beforeEach(() => {
		originalEnv = { ...process.env };
		delete process.env.CIRCUIT_BREAKER_THRESHOLD;
		delete process.env.CIRCUIT_BREAKER_COOLDOWN_MS;
		delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
	});

	afterEach(() => {
		process.env = originalEnv;
	});

	describe('state transitions', () => {
		it('initializes in CLOSED state with 0 failures', () => {
			const cb = new CircuitBreaker({ name: 'test-service' });

			expect(cb.getState()).toBe('closed');
			expect(cb.isOpen()).toBe(false);
			expect(cb.isHalfOpen()).toBe(false);
			expect(cb.isClosed()).toBe(true);
			expect(cb.canExecute()).toBe(true);

			const status = cb.getStatus();
			expect(status).toEqual({
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
				lastStateChangeAt: null,
				failureThreshold: 5,
				cooldownMs: 60000,
			});
		});

		it('stays CLOSED when failures are below threshold', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 3 });

			cb.recordFailure(new Error('fail 1'));
			expect(cb.getState()).toBe('closed');
			expect(cb.getStatus().consecutiveFailures).toBe(1);

			cb.recordFailure(new Error('fail 2'));
			expect(cb.getState()).toBe('closed');
			expect(cb.getStatus().consecutiveFailures).toBe(2);
			expect(cb.isOpen()).toBe(false);
		});

		it('trips from CLOSED to OPEN when failures reach threshold', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 3 });

			cb.recordFailure(new Error('fail 1'));
			cb.recordFailure(new Error('fail 2'));
			cb.recordFailure(new Error('fail 3'));

			expect(cb.getState()).toBe('open');
			expect(cb.isOpen()).toBe(true);
			expect(cb.canExecute()).toBe(false);

			const status = cb.getStatus();
			expect(status.state).toBe('open');
			expect(status.consecutiveFailures).toBe(3);
			expect(status.openedAt).not.toBeNull();
			expect(status.lastStateChangeAt).toBe(status.openedAt);
		});

		it('resets consecutive failures when a success is recorded in CLOSED state', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 3 });

			cb.recordFailure(new Error('fail 1'));
			cb.recordFailure(new Error('fail 2'));
			expect(cb.getStatus().consecutiveFailures).toBe(2);

			cb.recordSuccess();
			expect(cb.getStatus().consecutiveFailures).toBe(0);
			expect(cb.getState()).toBe('closed');
		});

		it('transitions from OPEN to HALF-OPEN after cooldown expires', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 2, cooldownMs: 1000 });

			cb.recordFailure(new Error('fail 1'));
			cb.recordFailure(new Error('fail 2'));
			expect(cb.getState()).toBe('open');

			// Fast forward time past cooldown
			const pastTime = Date.now() - 1500;
			cb.openedAt = new Date(pastTime).toISOString();

			expect(cb.getState()).toBe('half-open');
			expect(cb.isHalfOpen()).toBe(true);
			expect(cb.isOpen()).toBe(false);
			expect(cb.canExecute()).toBe(true);
		});

		it('transitions from HALF-OPEN to CLOSED on successful probe', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 2, cooldownMs: 1000 });

			cb.recordFailure(new Error('fail 1'));
			cb.recordFailure(new Error('fail 2'));

			// Simulate cooldown elapsed
			cb.openedAt = new Date(Date.now() - 1500).toISOString();
			expect(cb.getState()).toBe('half-open');

			cb.recordSuccess();
			expect(cb.getState()).toBe('closed');
			expect(cb.getStatus().consecutiveFailures).toBe(0);
			expect(cb.getStatus().openedAt).toBeNull();
		});

		it('releases a half-open probe without counting a provider failure', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 1000 });
			cb.recordFailure(new Error('provider outage'));
			cb.openedAt = new Date(Date.now() - 1500).toISOString();

			expect(cb.canExecute()).toBe(true);
			cb.releaseProbe();

			expect(cb.getState()).toBe('half-open');
			expect(cb.getStatus().consecutiveFailures).toBe(1);
			expect(cb.canExecute()).toBe(true);
		});

		it('associates half-open probe lock with an attempt token and ignores mismatched token releases', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 1000 });
			cb.recordFailure(new Error('outage'));
			cb.openedAt = new Date(Date.now() - 1500).toISOString();

			const attempt1 = cb.acquireAttempt();
			expect(attempt1.allowed).toBe(true);
			expect(attempt1.isProbe).toBe(true);
			expect(typeof attempt1.token).toBe('symbol');

			// Second attempt while probe in flight is blocked
			const attempt2 = cb.acquireAttempt();
			expect(attempt2.allowed).toBe(false);

			// Releasing with a stale or different token does NOT release the probe
			cb.releaseProbe(Symbol('stale-token'));
			expect(cb.acquireAttempt().allowed).toBe(false);

			// Releasing with the correct token frees the probe slot
			cb.releaseProbe(attempt1.token);
			const attempt3 = cb.acquireAttempt();
			expect(attempt3.allowed).toBe(true);
			expect(attempt3.isProbe).toBe(true);
		});

		it('transitions from HALF-OPEN to OPEN on failed probe (restarts cooldown)', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 2, cooldownMs: 1000 });

			cb.recordFailure(new Error('fail 1'));
			cb.recordFailure(new Error('fail 2'));

			// Simulate cooldown elapsed
			cb.openedAt = new Date(Date.now() - 1500).toISOString();
			expect(cb.getState()).toBe('half-open');

			cb.recordFailure(new Error('probe failed'));
			expect(cb.getState()).toBe('open');
			expect(cb.isOpen()).toBe(true);
			expect(cb.canExecute()).toBe(false);
		});
	});

	describe('execute helper', () => {
		it('executes operation successfully in CLOSED state', async () => {
			const cb = new CircuitBreaker({ name: 'test-service' });
			const fn = jest.fn().mockResolvedValue('ok');

			const result = await cb.execute(fn);
			expect(result).toBe('ok');
			expect(fn).toHaveBeenCalledTimes(1);
			expect(cb.getStatus().consecutiveFailures).toBe(0);
		});

		it('records failure and rethrows error when operation fails', async () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 2 });
			const error = new Error('network timeout');
			const fn = jest.fn().mockRejectedValue(error);

			await expect(cb.execute(fn)).rejects.toThrow('network timeout');
			expect(cb.getStatus().consecutiveFailures).toBe(1);
			expect(cb.getState()).toBe('closed');

			await expect(cb.execute(fn)).rejects.toThrow('network timeout');
			expect(cb.getStatus().consecutiveFailures).toBe(2);
			expect(cb.getState()).toBe('open');
		});

		it('fast-fails immediately without calling operation when OPEN', async () => {
			const cb = new CircuitBreaker({ name: 'gemini', threshold: 1 });
			const fn = jest.fn().mockResolvedValue('ok');

			cb.recordFailure(new Error('outage'));
			expect(cb.isOpen()).toBe(true);

			await expect(cb.execute(fn)).rejects.toThrow(CircuitBreakerError);
			expect(fn).not.toHaveBeenCalled();
		});

		it('allows probe execution in HALF-OPEN and closes breaker on success', async () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 500 });
			cb.recordFailure(new Error('outage'));
			expect(cb.isOpen()).toBe(true);

			// Fast-forward cooldown
			cb.openedAt = new Date(Date.now() - 1000).toISOString();
			expect(cb.getState()).toBe('half-open');

			const fn = jest.fn().mockResolvedValue('recovered');
			const result = await cb.execute(fn);

			expect(result).toBe('recovered');
			expect(cb.getState()).toBe('closed');
			expect(cb.getStatus().consecutiveFailures).toBe(0);
		});
	});

	describe('configuration', () => {
		it('reads threshold and cooldown from process.env when options omitted', () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = '8';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '30000';

			const cb = new CircuitBreaker({ name: 'env-test' });
			expect(cb.getThreshold()).toBe(8);
			expect(cb.getCooldownMs()).toBe(30000);
		});

		it('uses safe defaults when process.env values are invalid', () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = 'not-a-number';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '-100';

			const cb = new CircuitBreaker({ name: 'invalid-env-test' });
			expect(cb.getThreshold()).toBe(5);
			expect(cb.getCooldownMs()).toBe(60000);
		});
	});

	describe('epoch fencing for concurrent admissions (#1737)', () => {
		afterEach(() => {
			jest.useRealTimers();
		});

		it('issues a symbol token for CLOSED admissions and ignores explicit null tokens', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 1000 });
			const attempt = cb.acquireAttempt();
			expect(attempt.allowed).toBe(true);
			expect(attempt.isProbe).toBe(false);
			expect(typeof attempt.token).toBe('symbol');

			cb.recordFailure(new Error('trip'), attempt.token);
			expect(cb.getState()).toBe('open');

			cb.recordSuccess(null);
			expect(cb.getState()).toBe('open');
			cb.recordFailure(new Error('stale null'), null);
			expect(cb.getStatus().consecutiveFailures).toBe(1);
		});

		it('ignores late CLOSED success and failure after a newer failure opens the breaker', () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));

			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 1000 });
			const oldAttempt = cb.acquireAttempt();
			const newerAttempt = cb.acquireAttempt();

			cb.recordFailure(new Error('new outage'), newerAttempt.token);
			const openedAtAfterTrip = cb.getStatus().openedAt;
			expect(cb.getState()).toBe('open');
			expect(cb.acquireAttempt().allowed).toBe(false);

			// Late success from old CLOSED request before cooldown must not close breaker
			jest.advanceTimersByTime(500);
			cb.recordSuccess(oldAttempt.token);
			expect(cb.getState()).toBe('open');
			expect(cb.acquireAttempt().allowed).toBe(false);

			// Late failure from old CLOSED request must not extend cooldown
			cb.recordFailure(new Error('late fail'), oldAttempt.token);
			expect(cb.getState()).toBe('open');
			expect(cb.getStatus().openedAt).toBe(openedAtAfterTrip);
			expect(cb.getStatus().consecutiveFailures).toBe(1);
		});

		it('ignores late CLOSED completion and release during HALF_OPEN without disturbing active probe', () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));

			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 1000 });
			const oldAttempt = cb.acquireAttempt();
			const tripAttempt = cb.acquireAttempt();

			cb.recordFailure(new Error('outage'), tripAttempt.token);
			expect(cb.getState()).toBe('open');

			jest.advanceTimersByTime(1000);
			const probeAttempt = cb.acquireAttempt();
			expect(probeAttempt.allowed).toBe(true);
			expect(probeAttempt.isProbe).toBe(true);
			expect(cb.acquireAttempt().allowed).toBe(false);

			// Late CLOSED success must not close breaker or revoke probe
			cb.recordSuccess(oldAttempt.token);
			expect(cb.getState()).toBe('half-open');
			expect(cb.getProbeToken()).toBe(probeAttempt.token);
			expect(cb.acquireAttempt().allowed).toBe(false);

			// Late CLOSED release must not release active probe
			cb.releaseProbe(oldAttempt.token);
			expect(cb.getProbeToken()).toBe(probeAttempt.token);
			expect(cb.acquireAttempt().allowed).toBe(false);

			// Late CLOSED failure must not reopen breaker or revoke probe
			cb.recordFailure(new Error('late fail'), oldAttempt.token);
			expect(cb.getState()).toBe('half-open');
			expect(cb.getProbeToken()).toBe(probeAttempt.token);

			// Active probe can still close the breaker
			cb.recordSuccess(probeAttempt.token);
			expect(cb.getState()).toBe('closed');
			expect(cb.getStatus().consecutiveFailures).toBe(0);
			expect(cb.getProbeToken()).toBeNull();
		});

		it('allows current HALF_OPEN probe failure to reopen breaker and restart cooldown', () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));

			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 1000 });
			const oldAttempt = cb.acquireAttempt();
			const tripAttempt = cb.acquireAttempt();
			cb.recordFailure(new Error('outage'), tripAttempt.token);

			jest.advanceTimersByTime(1000);
			const probeAttempt = cb.acquireAttempt();
			expect(probeAttempt.isProbe).toBe(true);

			jest.advanceTimersByTime(250);
			cb.recordFailure(new Error('probe still failing'), probeAttempt.token);
			expect(cb.getState()).toBe('open');
			const reopenedAt = cb.getStatus().openedAt;

			// Stale probe success or old CLOSED success must not close reopened breaker
			cb.recordSuccess(probeAttempt.token);
			cb.recordSuccess(oldAttempt.token);
			expect(cb.getState()).toBe('open');
			expect(cb.getStatus().openedAt).toBe(reopenedAt);
		});

		it('ignores stale CLOSED completions after reset()', () => {
			const cb = new CircuitBreaker({ name: 'test-service', threshold: 2, cooldownMs: 1000 });
			const oldAttempt = cb.acquireAttempt();
			cb.recordFailure(new Error('old fail'), oldAttempt.token);
			expect(cb.getStatus().consecutiveFailures).toBe(1);

			cb.reset();
			expect(cb.getStatus().consecutiveFailures).toBe(0);

			cb.recordFailure(new Error('late fail after reset'), oldAttempt.token);
			expect(cb.getStatus().consecutiveFailures).toBe(0);
			expect(cb.getState()).toBe('closed');

			const freshAttempt = cb.acquireAttempt();
			cb.recordFailure(new Error('fresh fail'), freshAttempt.token);
			expect(cb.getStatus().consecutiveFailures).toBe(1);

			cb.recordSuccess(oldAttempt.token);
			expect(cb.getStatus().consecutiveFailures).toBe(1);

			cb.recordSuccess(freshAttempt.token);
			expect(cb.getStatus().consecutiveFailures).toBe(0);
		});

		it('fences execute() helper deferred promises against epoch transitions', async () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));

			const cb = new CircuitBreaker({ name: 'test-service', threshold: 1, cooldownMs: 1000 });
			let resolveOld;
			let rejectNew;
			const oldPromise = cb.execute(() => new Promise((resolve) => { resolveOld = resolve; }));
			const newPromise = cb.execute(() => new Promise((_, reject) => { rejectNew = reject; }));

			rejectNew(new Error('new outage'));
			await expect(newPromise).rejects.toThrow('new outage');
			expect(cb.getState()).toBe('open');

			jest.advanceTimersByTime(1000);
			let resolveProbe;
			const probePromise = cb.execute(() => new Promise((resolve) => { resolveProbe = resolve; }));
			expect(cb.getState()).toBe('half-open');
			const probeToken = cb.getProbeToken();
			expect(probeToken).not.toBeNull();

			resolveOld('stale ok');
			await expect(oldPromise).resolves.toBe('stale ok');
			expect(cb.getState()).toBe('half-open');
			expect(cb.getProbeToken()).toBe(probeToken);

			resolveProbe('fresh recovery');
			await expect(probePromise).resolves.toBe('fresh recovery');
			expect(cb.getState()).toBe('closed');
		});
	});
});
