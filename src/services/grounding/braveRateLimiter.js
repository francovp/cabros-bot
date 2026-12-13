'use strict';

const DEFAULT_MIN_INTERVAL_MS = 1100; // > 1000ms for Brave Search 1 req/s limit
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_COOLDOWN_MS = 15000;

function createDeadlineError(message = 'Brave search pacing wait exceeds caller deadline') {
	const error = new Error(message);
	error.code = 'BRAVE_DEADLINE_EXCEEDED';
	error.status = 504;
	return error;
}

function createAbortError(signal) {
	if (signal?.reason instanceof Error) {
		return signal.reason;
	}
	const error = new Error(typeof signal?.reason === 'string' ? signal.reason : 'Grounding timeout');
	error.name = 'AbortError';
	return error;
}

/**
 * Parse Retry-After or x-ratelimit-reset headers from a Brave 429 response
 * without clamping to maxCooldownMs so callers can detect excessive cooldowns.
 * @param {{ get?: Function }|null|undefined} headers
 * @param {number} fallbackMs
 * @returns {number}
 */
function parseRawBraveRetryDelayMs(headers, fallbackMs = DEFAULT_MIN_INTERVAL_MS) {
	const safeFallback = Number.isFinite(fallbackMs) && fallbackMs >= 0 ? fallbackMs : DEFAULT_MIN_INTERVAL_MS;
	if (!headers || typeof headers.get !== 'function') {
		return safeFallback;
	}

	const retryAfter = headers.get('retry-after');
	if (retryAfter !== null && retryAfter !== undefined && String(retryAfter).trim() !== '') {
		const trimmed = String(retryAfter).trim();
		const numericSeconds = Number(trimmed);
		if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
			return Math.max(Math.ceil(numericSeconds * 1000), safeFallback);
		}
		const dateMs = Date.parse(trimmed);
		if (Number.isFinite(dateMs)) {
			const deltaMs = dateMs - Date.now();
			if (deltaMs > 0) {
				return Math.max(deltaMs, safeFallback);
			}
		}
	}

	const resetHeader = headers.get('x-ratelimit-reset');
	if (resetHeader !== null && resetHeader !== undefined && String(resetHeader).trim() !== '') {
		const firstToken = String(resetHeader).split(',')[0].trim();
		if (firstToken !== '') {
			const resetSeconds = Number(firstToken);
			if (Number.isFinite(resetSeconds) && resetSeconds >= 0) {
				return Math.max(Math.ceil(resetSeconds * 1000) + 50, safeFallback);
			}
		}
	}

	return safeFallback;
}

/**
 * Parse Retry-After or x-ratelimit-reset headers from a Brave 429 response,
 * bounded to maxCooldownMs.
 * @param {{ get?: Function }|null|undefined} headers
 * @param {number} fallbackMs
 * @param {number} maxCooldownMs
 * @returns {number}
 */
function parseBraveRetryDelayMs(headers, fallbackMs = DEFAULT_MIN_INTERVAL_MS, maxCooldownMs = DEFAULT_MAX_COOLDOWN_MS) {
	const safeMax = Number.isFinite(maxCooldownMs) && maxCooldownMs > 0 ? maxCooldownMs : DEFAULT_MAX_COOLDOWN_MS;
	return Math.min(parseRawBraveRetryDelayMs(headers, fallbackMs), safeMax);
}

class BraveRateLimiter {
	constructor(options = {}) {
		this._applyOptions(options);
		this._waiters = [];
		this._pumping = false;
		this._pumpToken = 0;
		this._sleepTimer = null;
		this._wakePump = null;
		this._nextAllowedAt = 0;
	}

	_applyOptions(options = {}) {
		this.minIntervalMs = Number.isFinite(options.minIntervalMs) && options.minIntervalMs >= 0
			? options.minIntervalMs
			: DEFAULT_MIN_INTERVAL_MS;
		this.maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0
			? options.maxRetries
			: DEFAULT_MAX_RETRIES;
		this.maxCooldownMs = Number.isFinite(options.maxCooldownMs) && options.maxCooldownMs > 0
			? options.maxCooldownMs
			: DEFAULT_MAX_COOLDOWN_MS;
	}

	_clearSleepAndWake() {
		if (this._sleepTimer) {
			clearTimeout(this._sleepTimer);
			this._sleepTimer = null;
		}
		if (this._wakePump) {
			const wake = this._wakePump;
			this._wakePump = null;
			wake();
		}
	}

	_abortPendingWaiters(message, code = null) {
		this._pumpToken += 1;
		this._clearSleepAndWake();
		const waiters = this._waiters;
		this._waiters = [];
		this._pumping = false;
		for (const waiter of waiters) {
			if (waiter.settled) {
				continue;
			}
			waiter.settled = true;
			waiter.cleanup();
			const error = new Error(message);
			if (code) {
				error.code = code;
			}
			waiter.reject(error);
		}
	}

	getNextAllowedAt() {
		return this._nextAllowedAt;
	}

	recordRateLimit(delayMs = this.minIntervalMs) {
		const fallbackDelay = Number.isFinite(delayMs) ? delayMs : this.minIntervalMs;
		const clamped = Math.min(
			Math.max(fallbackDelay, this.minIntervalMs),
			this.maxCooldownMs,
		);
		this._nextAllowedAt = Math.max(this._nextAllowedAt, Date.now() + clamped);
	}

	shutdown(reason = 'Brave rate limiter shut down') {
		this._abortPendingWaiters(reason, 'BRAVE_SHUTDOWN');
	}

	resetForTesting(options = {}) {
		this._abortPendingWaiters('Brave rate limiter reset for testing');
		this._nextAllowedAt = 0;
		this._applyOptions(options);
	}

	_cancelWaiter(waiter, err) {
		if (waiter.settled) {
			return;
		}
		waiter.settled = true;
		waiter.cleanup();
		const idx = this._waiters.indexOf(waiter);
		const isHead = idx === 0;
		if (idx !== -1) {
			this._waiters.splice(idx, 1);
		}
		if (isHead) {
			this._clearSleepAndWake();
		}
		waiter.reject(err);
	}

	schedule(fn, options = {}) {
		const signal = options.signal || null;
		const deadline = Number.isFinite(options.deadline) ? options.deadline : null;

		if (signal?.aborted) {
			return Promise.reject(createAbortError(signal));
		}

		const projectedStart = Math.max(Date.now(), this._nextAllowedAt);
		if (deadline !== null && projectedStart > deadline) {
			return Promise.reject(createDeadlineError());
		}

		return new Promise((resolve, reject) => {
			let onAbort = null;
			let deadlineTimer = null;

			const waiter = {
				fn,
				signal,
				deadline,
				resolve,
				reject,
				settled: false,
				cleanup: () => {
					if (signal && onAbort) {
						signal.removeEventListener('abort', onAbort);
						onAbort = null;
					}
					if (deadlineTimer) {
						clearTimeout(deadlineTimer);
						deadlineTimer = null;
					}
				},
			};

			if (signal) {
				onAbort = () => this._cancelWaiter(waiter, createAbortError(signal));
				signal.addEventListener('abort', onAbort, { once: true });
			}

			if (deadline !== null) {
				const remainingMs = Math.max(0, deadline - Date.now());
				deadlineTimer = setTimeout(() => {
					deadlineTimer = null;
					this._cancelWaiter(waiter, createDeadlineError());
				}, remainingMs);
				deadlineTimer.unref?.();
			}

			this._waiters.push(waiter);
			this._pump();
		});
	}

	async _pump() {
		if (this._pumping) {
			return;
		}
		this._pumping = true;
		const pumpId = this._pumpToken;

		try {
			while (this._waiters.length > 0 && pumpId === this._pumpToken) {
				const waiter = this._waiters[0];
				if (waiter.settled) {
					this._waiters.shift();
					continue;
				}

				if (waiter.signal?.aborted) {
					this._waiters.shift();
					waiter.settled = true;
					waiter.cleanup();
					waiter.reject(createAbortError(waiter.signal));
					continue;
				}

				const now = Date.now();
				const waitMs = Math.max(0, this._nextAllowedAt - now);
				if (waiter.deadline !== null && (now + waitMs) > waiter.deadline) {
					this._waiters.shift();
					waiter.settled = true;
					waiter.cleanup();
					waiter.reject(createDeadlineError());
					continue;
				}

				if (waitMs > 0) {
					await new Promise((resolve) => {
						this._wakePump = resolve;
						this._sleepTimer = setTimeout(() => {
							this._sleepTimer = null;
							this._wakePump = null;
							resolve();
						}, waitMs);
						this._sleepTimer.unref?.();
					});
					continue;
				}

				this._waiters.shift();
				waiter.settled = true;
				waiter.cleanup();
				this._nextAllowedAt = Math.max(this._nextAllowedAt, Date.now() + this.minIntervalMs);

				try {
					const result = await waiter.fn();
					waiter.resolve(result);
				} catch (error) {
					waiter.reject(error);
				}
			}
		} finally {
			if (pumpId === this._pumpToken) {
				this._pumping = false;
				if (this._waiters.length > 0) {
					this._pump();
				}
			}
		}
	}
}

const braveRateLimiter = new BraveRateLimiter();

module.exports = {
	BraveRateLimiter,
	braveRateLimiter,
	parseBraveRetryDelayMs,
	parseRawBraveRetryDelayMs,
	DEFAULT_MIN_INTERVAL_MS,
	DEFAULT_MAX_RETRIES,
	DEFAULT_MAX_COOLDOWN_MS,
};
