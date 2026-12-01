'use strict';

const mockDefaultTestConfig = {
	GEMINI_API_KEY: 'test-key',
	GROUNDING_MODEL_NAME: 'brave-search',
	ENABLE_NEWS_MONITOR_TEST_MODE: false,
	GEMINI_MODEL_NAME: 'test-gemini-model',
	MODEL_PROVIDER: 'gemini',
	BRAVE_SEARCH_API_KEY: 'test-brave-key',
	BRAVE_SEARCH_ENDPOINT: 'https://api.search.brave.com/res/v1/web/search',
	FORCE_BRAVE_SEARCH: true,
	AZURE_LLM_MODEL: null,
	OPENROUTER_MODEL: null,
	GEMINI_MODEL_NAME_FALLBACK: 'gemini-2.5-flash-lite',
};

jest.mock('../../src/services/grounding/config', () => mockDefaultTestConfig);

const { BraveRateLimiter, parseBraveRetryDelayMs } = require('../../src/services/grounding/braveRateLimiter');

describe('BraveRateLimiter (#1177)', () => {
	afterEach(() => {
		jest.useRealTimers();
	});

	it('serializes concurrent dispatches and spaces them by at least minIntervalMs', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const limiter = new BraveRateLimiter({ minIntervalMs: 1100 });
		const dispatchTimes = [];

		const makeTask = (label) => limiter.schedule(async () => {
			dispatchTimes.push({ label, at: Date.now() });
			return label;
		});

		const p1 = makeTask('a');
		const p2 = makeTask('b');
		const p3 = makeTask('c');

		await jest.advanceTimersByTimeAsync(0);
		expect(dispatchTimes).toHaveLength(1);
		expect(dispatchTimes[0]).toEqual({ label: 'a', at: Date.parse('2026-12-01T18:00:00.000Z') });

		await jest.advanceTimersByTimeAsync(1099);
		expect(dispatchTimes).toHaveLength(1);

		await jest.advanceTimersByTimeAsync(1);
		expect(dispatchTimes).toHaveLength(2);
		expect(dispatchTimes[1].label).toBe('b');
		expect(dispatchTimes[1].at - dispatchTimes[0].at).toBeGreaterThanOrEqual(1100);

		await jest.advanceTimersByTimeAsync(1100);
		expect(dispatchTimes).toHaveLength(3);
		expect(dispatchTimes[2].label).toBe('c');
		expect(dispatchTimes[2].at - dispatchTimes[1].at).toBeGreaterThanOrEqual(1100);

		await expect(Promise.all([p1, p2, p3])).resolves.toEqual(['a', 'b', 'c']);
	});

	it('aborts a queued waiter immediately without blocking subsequent waiters', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const limiter = new BraveRateLimiter({ minIntervalMs: 1000 });
		const controller = new AbortController();
		const executed = [];

		const p1 = limiter.schedule(async () => {
			executed.push('first');
			return 'first';
		});
		const p2 = limiter.schedule(async () => {
			executed.push('second');
			return 'second';
		}, { signal: controller.signal });
		const p3 = limiter.schedule(async () => {
			executed.push('third');
			return 'third';
		});

		await jest.advanceTimersByTimeAsync(0);
		expect(executed).toEqual(['first']);

		controller.abort(new Error('Grounding timeout'));
		await expect(p2).rejects.toThrow('Grounding timeout');

		await jest.advanceTimersByTimeAsync(1000);
		await expect(p1).resolves.toBe('first');
		await expect(p3).resolves.toBe('third');
		expect(executed).toEqual(['first', 'third']);
	});

	it('rejects immediately when pacing wait would exceed caller deadline', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const limiter = new BraveRateLimiter({ minIntervalMs: 1100 });
		await limiter.schedule(async () => 'first');

		const deadline = Date.now() + 300;
		await expect(
			limiter.schedule(async () => 'second', { deadline }),
		).rejects.toMatchObject({
			code: 'BRAVE_DEADLINE_EXCEEDED',
		});
	});

	it('parses Retry-After and x-ratelimit-reset headers safely', () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const headerMap = (obj) => ({
			get: (k) => obj[k.toLowerCase()] ?? null,
		});

		expect(parseBraveRetryDelayMs(headerMap({ 'retry-after': '2' }), 1100)).toBe(2000);
		expect(parseBraveRetryDelayMs(headerMap({ 'retry-after': new Date('2026-12-01T18:00:03.000Z').toUTCString() }), 1100)).toBe(3000);
		expect(parseBraveRetryDelayMs(headerMap({ 'x-ratelimit-reset': '2, 1459' }), 1100)).toBe(2050);
		expect(parseBraveRetryDelayMs(headerMap({ 'x-ratelimit-reset': '1, 1459' }), 0)).toBe(1050);
		expect(parseBraveRetryDelayMs(headerMap({ 'x-ratelimit-reset': ', 1459' }), 0)).toBe(0);
		expect(parseBraveRetryDelayMs(headerMap({ 'retry-after': '9999' }), 1100, 15000)).toBe(15000);
		expect(parseBraveRetryDelayMs(headerMap({}), 1100)).toBe(1100);
	});

	it('rejects immediately on pre-aborted signal and aborts head waiter while sleeping', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const limiter = new BraveRateLimiter({ minIntervalMs: 1000 });
		const preAborted = new AbortController();
		preAborted.abort(new Error('Pre-aborted'));
		await expect(limiter.schedule(async () => 'never', { signal: preAborted.signal })).rejects.toThrow('Pre-aborted');

		await limiter.schedule(async () => 'seed');

		const headCtrl = new AbortController();
		const headPromise = limiter.schedule(async () => 'head', { signal: headCtrl.signal });
		const tailPromise = limiter.schedule(async () => 'tail');

		await jest.advanceTimersByTimeAsync(200);
		headCtrl.abort(new Error('Head aborted mid-sleep'));
		await expect(headPromise).rejects.toThrow('Head aborted mid-sleep');

		await jest.advanceTimersByTimeAsync(800);
		await expect(tailPromise).resolves.toBe('tail');
	});

	it('rejects a queued waiter at its deadline even while an earlier task is still in flight', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const limiter = new BraveRateLimiter({ minIntervalMs: 100 });
		let resolveFirst;
		const firstPromise = limiter.schedule(() => new Promise((resolve) => {
			resolveFirst = resolve;
		}));

		const shortDeadline = Date.now() + 250;
		const secondOutcomePromise = limiter.schedule(async () => 'late', { deadline: shortDeadline })
			.then(
				(value) => ({ rejected: false, value }),
				(error) => ({ rejected: true, error }),
			);

		await jest.advanceTimersByTimeAsync(250);
		await expect(secondOutcomePromise).resolves.toMatchObject({
			rejected: true,
			error: { code: 'BRAVE_DEADLINE_EXCEEDED' },
		});

		resolveFirst('done');
		await expect(firstPromise).resolves.toBe('done');
	});
});

describe('GenaiClient Brave pacing, 429 retry, and failure surfacing (#1177)', () => {
	const originalFetch = global.fetch;

	beforeEach(() => {
		jest.resetModules();
		jest.doMock('../../src/services/grounding/config', () => mockDefaultTestConfig);
		global.fetch = jest.fn();
	});

	afterEach(() => {
		jest.useRealTimers();
		global.fetch = originalFetch;
	});

	it('paces concurrent forced Brave searches and retries 429 within budget', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const genaiClient = require('../../src/services/grounding/genaiClient');
		genaiClient.braveRateLimiter.resetForTesting({ minIntervalMs: 100, maxRetries: 1 });

		global.fetch
			.mockResolvedValueOnce({
				ok: false,
				status: 429,
				statusText: 'Too Many Requests',
				headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '1' : null) },
			})
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({
					web: { results: [{ title: 'BTC News', url: 'https://reuters.com/btc', description: 'Surge' }] },
				}),
			});

		const searchPromise = genaiClient.search({ query: 'BTCUSDT news', maxResults: 3 });
		await jest.advanceTimersByTimeAsync(1200);

		const res = await searchPromise;
		expect(global.fetch).toHaveBeenCalledTimes(2);
		expect(res.results).toHaveLength(1);
		expect(res.searchFailed).toBeFalsy();
	});

	it('paces concurrent forced Brave searches so multiple callers never fire simultaneously', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const genaiClient = require('../../src/services/grounding/genaiClient');
		genaiClient.braveRateLimiter.resetForTesting({ minIntervalMs: 1100, maxRetries: 1 });

		const callTimestamps = [];
		global.fetch.mockImplementation(async () => {
			callTimestamps.push(Date.now());
			return {
				ok: true,
				status: 200,
				json: async () => ({
					web: { results: [{ title: 'BTC News', url: 'https://reuters.com/btc', description: 'Surge' }] },
				}),
			};
		});

		const p1 = genaiClient.search({ query: 'BTCUSDT news', maxResults: 3 });
		const p2 = genaiClient.search({ query: 'BNBUSDT news', maxResults: 3 });
		const p3 = genaiClient.search({ query: 'NVDA news', maxResults: 3 });

		await jest.advanceTimersByTimeAsync(2500);
		const results = await Promise.all([p1, p2, p3]);

		expect(results.every(r => r.results.length === 1)).toBe(true);
		expect(callTimestamps).toHaveLength(3);
		expect(callTimestamps[1] - callTimestamps[0]).toBeGreaterThanOrEqual(1100);
		expect(callTimestamps[2] - callTimestamps[1]).toBeGreaterThanOrEqual(1100);
	});

	it('applies 429 cooldown before dispatching next waiter even when slow 429 fetch exceeded minIntervalMs', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const genaiClient = require('../../src/services/grounding/genaiClient');
		genaiClient.braveRateLimiter.resetForTesting({ minIntervalMs: 100, maxRetries: 0 });

		const fetchStarts = [];
		global.fetch
			.mockImplementationOnce(async () => {
				fetchStarts.push({ call: 1, at: Date.now() });
				await new Promise(resolve => setTimeout(resolve, 300));
				return {
					ok: false,
					status: 429,
					statusText: 'Too Many Requests',
					headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '1' : null) },
				};
			})
			.mockImplementationOnce(async () => {
				fetchStarts.push({ call: 2, at: Date.now() });
				return {
					ok: true,
					status: 200,
					json: async () => ({ web: { results: [] } }),
				};
			});

		const p1 = genaiClient.search({ query: 'q1' });
		const p2 = genaiClient.search({ query: 'q2' });

		await jest.advanceTimersByTimeAsync(350);
		expect(fetchStarts).toHaveLength(1);

		await jest.advanceTimersByTimeAsync(950);
		expect(fetchStarts).toHaveLength(2);
		expect(fetchStarts[1].at - fetchStarts[0].at).toBeGreaterThanOrEqual(1300);

		await Promise.all([p1, p2]);
	});

	it('aborts hanging Brave fetch or json read when deadline expires and does not trigger Gemini quota cooldown', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const genaiClient = require('../../src/services/grounding/genaiClient');
		const geminiQuotaManager = require('../../src/services/grounding/geminiQuotaManager');
		geminiQuotaManager.resetForTesting();
		genaiClient.braveRateLimiter.resetForTesting({ minIntervalMs: 50, maxRetries: 1 });

		global.fetch.mockImplementationOnce((_url, opts) => new Promise((resolve, reject) => {
			opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
		}));

		const searchPromise = genaiClient.search({
			query: 'stalled-fetch',
			deadline: Date.now() + 250,
		});

		await jest.advanceTimersByTimeAsync(250);
		const res = await searchPromise;
		expect(res.searchFailed).toBe(true);
		expect(res.searchErrorCode).toBe('BRAVE_DEADLINE_EXCEEDED');
		expect(geminiQuotaManager.isCooldownActive()).toBe(false);
	});

	it('marks searchFailed on Brave 429 and 503 without triggering Gemini quota cooldown', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const genaiClient = require('../../src/services/grounding/genaiClient');
		const geminiQuotaManager = require('../../src/services/grounding/geminiQuotaManager');
		geminiQuotaManager.resetForTesting();
		genaiClient.braveRateLimiter.resetForTesting({ minIntervalMs: 50, maxRetries: 1 });

		global.fetch.mockResolvedValue({
			ok: false,
			status: 429,
			statusText: 'Too Many Requests',
			headers: { get: () => null },
		});

		const searchPromise = genaiClient.search({ query: 'BTCUSDT news', maxResults: 3 });
		await jest.advanceTimersByTimeAsync(200);

		const res = await searchPromise;
		expect(global.fetch).toHaveBeenCalledTimes(2);
		expect(res.results).toEqual([]);
		expect(res.searchFailed).toBe(true);
		expect(res.searchErrorStatus).toBe(429);
		expect(res.searchErrorCode).toBe('BRAVE_RATE_LIMITED');
		expect(geminiQuotaManager.isCooldownActive()).toBe(false);

		global.fetch.mockResolvedValueOnce({
			ok: false,
			status: 503,
			statusText: 'Service Unavailable',
		});
		const err503Promise = genaiClient.search({ query: 'ETHUSDT news', maxResults: 3 });
		await jest.advanceTimersByTimeAsync(100);
		const err503 = await err503Promise;
		expect(err503.searchFailed).toBe(true);
		expect(err503.searchErrorStatus).toBe(503);
		expect(err503.searchErrorCode).toBe('BRAVE_HTTP_ERROR');
	});

	it('keeps unconfigured Brave fallback fail-open when Google returns 0 results and FORCE_BRAVE_SEARCH is false', async () => {
		let unconfiguredClient;
		jest.isolateModules(() => {
			jest.doMock('../../src/services/grounding/config', () => ({
				GEMINI_API_KEY: 'test-key',
				GROUNDING_MODEL_NAME: 'gemini-2.5-flash',
				ENABLE_NEWS_MONITOR_TEST_MODE: false,
				GEMINI_MODEL_NAME: 'test-gemini-model',
				MODEL_PROVIDER: 'gemini',
				BRAVE_SEARCH_API_KEY: '',
				BRAVE_SEARCH_ENDPOINT: 'https://api.search.brave.com/res/v1/web/search',
				FORCE_BRAVE_SEARCH: false,
				AZURE_LLM_MODEL: null,
				OPENROUTER_MODEL: null,
				GEMINI_MODEL_NAME_FALLBACK: 'gemini-2.5-flash-lite',
			}));
			unconfiguredClient = require('../../src/services/grounding/genaiClient');
		});
		unconfiguredClient.genAI = {
			models: {
				generateContent: jest.fn().mockResolvedValueOnce({
					response: { candidates: [{ groundingMetadata: { groundingChunks: [] } }] },
				}),
			},
		};

		const res = await unconfiguredClient.search({ query: 'no-results-fallback' });
		expect(res.results).toEqual([]);
		expect(res.searchFailed).toBeFalsy();
	});

	it('skips retrying when 429 Retry-After exceeds maxCooldownMs and cancels response body', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const genaiClient = require('../../src/services/grounding/genaiClient');
		genaiClient.braveRateLimiter.resetForTesting({ minIntervalMs: 100, maxRetries: 2, maxCooldownMs: 5000 });

		const cancelMock = jest.fn().mockResolvedValue(undefined);
		global.fetch.mockResolvedValueOnce({
			ok: false,
			status: 429,
			statusText: 'Too Many Requests',
			headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '60' : null) },
			body: { cancel: cancelMock },
		});

		const result = await genaiClient._executeBraveSearch('BTC news', 3, null, { requireConfigured: true });
		expect(global.fetch).toHaveBeenCalledTimes(1);
		expect(cancelMock).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({
			results: [],
			searchFailed: true,
			searchErrorCode: 'BRAVE_RATE_LIMITED',
			searchErrorStatus: 429,
			searchErrorProvider: 'brave-search',
		});
		expect(genaiClient.braveRateLimiter.getNextAllowedAt()).toBe(Date.now() + 5000);
	});

	it('bounds fetch with a fallback AbortSignal when called without signal or deadline and tags transport errors', async () => {
		const genaiClient = require('../../src/services/grounding/genaiClient');
		const geminiQuotaManager = require('../../src/services/grounding/geminiQuotaManager');
		genaiClient.braveRateLimiter.resetForTesting({ minIntervalMs: 10, maxRetries: 0 });
		geminiQuotaManager.resetForTesting();

		global.fetch.mockImplementationOnce((_url, opts) => {
			expect(opts.signal).toBeInstanceOf(AbortSignal);
			const netErr = new Error('socket reset 429');
			netErr.code = 'ECONNRESET';
			netErr.status = 429;
			return Promise.reject(netErr);
		});

		const result = await genaiClient._executeBraveSearch('BTC news', 3);
		expect(result).toMatchObject({
			searchFailed: true,
			searchErrorCode: 'ECONNRESET',
			searchErrorStatus: 429,
			searchErrorProvider: 'brave-search',
		});

		const reconstructed = geminiQuotaManager.createGroundingSearchError(result);
		expect(reconstructed.provider).toBe('brave-search');
		expect(geminiQuotaManager.isQuotaError(reconstructed)).toBe(false);
	});
});

describe('analyzeNewsForSymbol and NewsAnalyzer grounding failure handling (#1177)', () => {
	beforeEach(() => {
		jest.resetModules();
	});

	it('throws instead of returning fake none when searchFailed is true and forwards signal/deadline', async () => {
		const genaiClient = require('../../src/services/grounding/genaiClient');
		const searchSpy = jest.spyOn(genaiClient, 'search').mockResolvedValue({
			results: [],
			totalResults: 0,
			searchResultText: 'No search results found.',
			searchFailed: true,
			searchError: 'Brave Search API failed with status 429: Too Many Requests',
			searchErrorStatus: 429,
			searchErrorCode: 'BRAVE_RATE_LIMITED',
		});
		const llmSpy = jest.spyOn(genaiClient, 'llmCallv2');
		const { analyzeNewsForSymbol } = require('../../src/services/grounding/gemini');

		const controller = new AbortController();
		const deadline = Date.now() + 5000;

		await expect(
			analyzeNewsForSymbol('BTCUSDT', 'context', { signal: controller.signal, deadline }),
		).rejects.toMatchObject({
			code: 'BRAVE_RATE_LIMITED',
			status: 429,
		});

		expect(searchSpy).toHaveBeenCalledWith(expect.objectContaining({
			signal: controller.signal,
			deadline,
		}));
		expect(llmSpy).not.toHaveBeenCalled();
	});

	it('forwards options.signal into llmCallv2 during analyzeNewsForSymbol', async () => {
		const genaiClient = require('../../src/services/grounding/genaiClient');
		jest.spyOn(genaiClient, 'search').mockResolvedValue({
			results: [{ title: 'Reuters', url: 'https://reuters.com/1', sourceDomain: 'reuters.com' }],
			totalResults: 1,
			searchResultText: 'Market news',
		});
		const llmSpy = jest.spyOn(genaiClient, 'llmCallv2').mockResolvedValue({
			text: JSON.stringify({
				event_category: 'none',
				event_significance: 0,
				sentiment_score: 0,
				headline: 'No event',
				source_count: 1,
				source_freshness: 0.9,
				source_quality: 0.9,
				event_age_hours: 1,
				time_horizon: 'short_term',
			}),
		});
		const { analyzeNewsForSymbol } = require('../../src/services/grounding/gemini');
		const controller = new AbortController();

		await analyzeNewsForSymbol('BTCUSDT', 'context', { signal: controller.signal });
		expect(llmSpy).toHaveBeenCalledWith(expect.objectContaining({
			opts: expect.objectContaining({ signal: controller.signal }),
		}));
	});

	it('returns status error, does not trigger Gemini quota cooldown, and does not cache none when grounding search fails', async () => {
		const gemini = require('../../src/services/grounding/gemini');
		const geminiQuotaManager = require('../../src/services/grounding/geminiQuotaManager');
		geminiQuotaManager.resetForTesting();
		const err = Object.assign(new Error('Brave Search API failed with status 429'), {
			code: 'BRAVE_RATE_LIMITED',
			status: 429,
			provider: 'brave-search',
		});
		expect(geminiQuotaManager.isQuotaError(err)).toBe(false);
		jest.spyOn(gemini, 'analyzeNewsForSymbol').mockRejectedValue(err);

		const { NewsAnalyzer } = require('../../src/controllers/webhooks/handlers/newsMonitor/analyzer');
		const analyzer = new NewsAnalyzer();
		analyzer.cache.get = jest.fn().mockResolvedValue(null);
		analyzer.cache.set = jest.fn().mockResolvedValue(true);
		analyzer.getMarketContext = jest.fn().mockResolvedValue({ price: 90000, change24h: 1.5, source: 'binance' });

		const results = await analyzer.analyzeSymbols(['BTCUSDT'], 'req-grounding-fail');
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			symbol: 'BTCUSDT',
			status: 'error',
			error: {
				code: 'BRAVE_RATE_LIMITED',
				message: 'Brave Search API failed with status 429',
			},
		});
		expect(analyzer.cache.set).not.toHaveBeenCalled();
		expect(geminiQuotaManager.isCooldownActive()).toBe(false);
	});

	it('aborts pending waiters cleanly on braveRateLimiter.shutdown()', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));

		const limiter = new BraveRateLimiter({ minIntervalMs: 1000 });
		await limiter.schedule(async () => 'first');
		const pending = limiter.schedule(async () => 'second');

		limiter.shutdown('SIGTERM shutdown');
		await expect(pending).rejects.toMatchObject({
			message: 'SIGTERM shutdown',
			code: 'BRAVE_SHUTDOWN',
		});
	});
});
