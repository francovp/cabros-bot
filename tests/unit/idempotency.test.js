'use strict';

const httpMocks = require('node-mocks-http');
const { idempotencyService } = require('../../src/services/storage/IdempotencyService');
const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
const { idempotencyMiddleware } = require('../../src/lib/idempotency');
const requestDeadline = require('../../src/lib/requestDeadline');
const { waitForBackgroundTasks, resetForTesting } = require('../../src/lib/backgroundTaskTracker');

describe('Idempotency Service & Middleware', () => {
	beforeEach(() => {
		idempotencyService.clear();
		resetForTesting();
		jest.restoreAllMocks();
		delete process.env.WEBHOOK_IDEMPOTENCY_TTL_MS;
	});

	it('tracks durable completion writes until shutdown drain observes them', async () => {
		let releaseWrite;
		const durableWrite = new Promise((resolve) => { releaseWrite = resolve; });
		jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
		jest.spyOn(idempotencyStorageService, 'setEntry').mockReturnValue(durableWrite);

		idempotencyService.set('durable-key', { body: 'body' }, {
			statusCode: 200,
			body: { success: true },
			headers: {},
		});

		const drain = waitForBackgroundTasks();
		let drained = false;
		drain.then(() => { drained = true; });
		await Promise.resolve();
		expect(drained).toBe(false);

		releaseWrite();
		await drain;
		expect(drained).toBe(true);
	});

	describe('IdempotencyService', () => {
		test('should store and retrieve cached response details', async () => {
			const key = 'test-key-1';
			const payload = { body: { text: 'alert-1' }, query: {} };
			const response = {
				statusCode: 200,
				body: { success: true, results: [] },
				headers: { 'content-type': 'application/json' },
			};

			idempotencyService.set(key, payload, response);

			const cached = await idempotencyService.get(key, payload);
			expect(cached).not.toBeNull();
			expect(cached.statusCode).toBe(200);
			expect(cached.responseBody).toEqual({ success: true, results: [] });
			expect(cached.headers['content-type']).toBe('application/json');
		});

		test('should throw IDEMPOTENCY_CONFLICT when payload does not match the cached hash', () => {
			const key = 'test-key-2';
			const response = {
				statusCode: 200,
				body: { success: true },
				headers: {},
			};

			idempotencyService.set(key, { body: { text: 'alert-2' }, query: {} }, response);

			expect(
				() => idempotencyService.reserve(key, { body: { text: 'different-alert' }, query: {} }),
			).toThrow('Idempotency key was reused with a different payload');
		});

		test('should canonicalize nested object keys while preserving array order', () => {
			const firstPayload = {
				body: { type: 'expanded-analysis', options: { timeframe: '1D', mode: 'standard' }, symbols: ['BINANCE:BTCUSDT', 'BINANCE:ETHUSDT'] },
				query: {},
			};
			const equivalentPayload = {
				query: {},
				body: { symbols: ['BINANCE:BTCUSDT', 'BINANCE:ETHUSDT'], options: { mode: 'standard', timeframe: '1D' }, type: 'expanded-analysis' },
			};
			const reorderedArrayPayload = {
				body: { type: 'expanded-analysis', options: { timeframe: '1D', mode: 'standard' }, symbols: ['BINANCE:ETHUSDT', 'BINANCE:BTCUSDT'] },
				query: {},
			};

			expect(idempotencyService.hashPayload(firstPayload)).toBe(idempotencyService.hashPayload(equivalentPayload));
			expect(idempotencyService.hashPayload(firstPayload)).not.toBe(idempotencyService.hashPayload(reorderedArrayPayload));
		});

		test('should honor custom TTL from environment', async () => {
			process.env.WEBHOOK_IDEMPOTENCY_TTL_MS = '1000';
			expect(idempotencyService.getTtlMs()).toBe(1000);

			const key = 'test-key-ttl';
			const payload = { body: { text: 'ttl-test' }, query: {} };
			const response = { statusCode: 200, body: 'ok', headers: {} };

			idempotencyService.set(key, payload, response);

			// Mock Date.now to simulate expiration
			const now = Date.now();
			const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(now + 1001);

			const cached = await idempotencyService.get(key, payload);
			expect(cached).toBeNull();
			dateSpy.mockRestore();
		});

		test('should evict oldest key when cache size exceeds limit', async () => {
			// Mock max keys to a smaller number for testing eviction
			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 3;

			try {
				idempotencyService.set('key-1', { body: 'body-1', query: {} }, { statusCode: 200, body: '1' });
				idempotencyService.set('key-2', { body: 'body-2', query: {} }, { statusCode: 200, body: '2' });
				idempotencyService.set('key-3', { body: 'body-3', query: {} }, { statusCode: 200, body: '3' });

				expect(await idempotencyService.get('key-1', { body: 'body-1', query: {} })).not.toBeNull();

				// Adding 4th key should evict 'key-1' (as it was the oldest inserted)
				idempotencyService.set('key-4', { body: 'body-4', query: {} }, { statusCode: 200, body: '4' });

				expect(await idempotencyService.get('key-1', { body: 'body-1', query: {} })).toBeNull();
				expect(await idempotencyService.get('key-2', { body: 'body-2', query: {} })).not.toBeNull();
				expect(await idempotencyService.get('key-4', { body: 'body-4', query: {} })).not.toBeNull();
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});

		test('should keep retries pending until the first matching request completes', async () => {
			const key = 'pending-key';
			const payload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert-1' }, query: { useTradingViewData: 'true' } };

			expect(await idempotencyService.reserve(key, payload)).toEqual({ state: 'fresh' });

			const pendingRetry = await idempotencyService.reserve(key, payload);
			expect(pendingRetry.state).toBe('pending');

			idempotencyService.set(key, payload, { statusCode: 200, body: { success: true }, headers: {} });

			await expect(pendingRetry.promise).resolves.toMatchObject({
				state: 'completed',
				statusCode: 200,
				responseBody: { success: true },
			});
		});

		test('should release failed reservations without rejecting when nobody is waiting', async () => {
			const key = 'released-without-waiters';
			const payload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert-1' }, query: {} };

			expect(await idempotencyService.reserve(key, payload)).toEqual({ state: 'fresh' });

			expect(() => {
				idempotencyService.release(key, payload, new Error('boom'));
			}).not.toThrow();

			expect(await idempotencyService.get(key, payload)).toBeNull();
			expect(await idempotencyService.reserve(key, payload)).toEqual({ state: 'fresh' });
		});

		test('should preserve pending reservations during cleanup and after ttl expiry', async () => {
			process.env.WEBHOOK_IDEMPOTENCY_TTL_MS = '1';

			const key = 'pending-cleanup-key';
			const payload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert-1' }, query: {} };

			expect(await idempotencyService.reserve(key, payload)).toEqual({ state: 'fresh' });

			const now = Date.now();
			const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(now + 10);

			idempotencyService.cleanup();

			const pendingRetry = await idempotencyService.reserve(key, payload);
			expect(pendingRetry.state).toBe('pending');

			idempotencyService.set(key, payload, { statusCode: 200, body: { success: true }, headers: {} });

			await expect(pendingRetry.promise).resolves.toMatchObject({
				state: 'completed',
				statusCode: 200,
				responseBody: { success: true },
			});

			dateSpy.mockRestore();
		});

		test('should not evict pending reservations when cache reaches max size', async () => {
			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 2;

			try {
				const pendingKey = 'pending-eviction-key';
				const pendingPayload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert-1' }, query: {} };

				expect(await idempotencyService.reserve(pendingKey, pendingPayload)).toEqual({ state: 'fresh' });

				idempotencyService.set('completed-key', { method: 'POST', path: '/api/webhook/alert', body: { text: 'done' }, query: {} }, {
					statusCode: 200,
					body: { success: true },
					headers: {},
				});

				const pendingRetry = await idempotencyService.reserve(pendingKey, pendingPayload);
				expect(pendingRetry.state).toBe('pending');

				expect(await idempotencyService.reserve('new-key', {
					method: 'POST',
					path: '/api/webhook/market-scanner-alert',
					body: { text: 'fresh' },
					query: {},
				})).toEqual({ state: 'fresh' });

				idempotencyService.set(pendingKey, pendingPayload, { statusCode: 202, body: { success: true }, headers: {} });

				await expect(pendingRetry.promise).resolves.toMatchObject({
					state: 'completed',
					statusCode: 202,
					responseBody: { success: true },
				});
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});

		test('should throw IDEMPOTENCY_LIMIT_EXCEEDED when cache size exceeds maxKeys and no completed keys can be evicted', () => {
			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 2;

			try {
				idempotencyService.reserve('pending-1', { text: '1' });
				idempotencyService.reserve('pending-2', { text: '2' });

				expect(
					() => idempotencyService.reserve('pending-3', { text: '3' }),
				).toThrow(expect.objectContaining({
					code: 'IDEMPOTENCY_LIMIT_EXCEEDED',
					statusCode: 429,
				}));
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});
	});

	describe('idempotencyMiddleware', () => {
		let req, res, next;

		beforeEach(() => {
			req = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				body: { text: 'test alert' },
			});
			res = httpMocks.createResponse();
			next = jest.fn();
		});

		test('should call next() directly if no idempotency key is present', async () => {
			await idempotencyMiddleware(req, res, next);
			expect(next).toHaveBeenCalled();
			expect(res.getHeader('Idempotency-Replay')).toBeUndefined();
		});

		test('should set Idempotency-Replay to false for fresh request with header key', async () => {
			req.headers['idempotency-key'] = 'unique-key-header';

			await idempotencyMiddleware(req, res, next);

			expect(next).toHaveBeenCalled();
			expect(res.getHeader('Idempotency-Replay')).toBe('false');
		});

		test('should set Idempotency-Replay to false for fresh request with body key', async () => {
			delete req.body.text;
			req.body.idempotencyKey = 'unique-key-body';

			await idempotencyMiddleware(req, res, next);

			expect(next).toHaveBeenCalled();
			expect(res.getHeader('Idempotency-Replay')).toBe('false');
		});

		test('caches a late successful response after the request deadline', async () => {
			jest.useFakeTimers();
			requestDeadline.setTestOverrides({ timeoutMs: 20 });
			const key = 'deadline-idempotency-key';
			const payload = { value: 'same-payload' };
			const firstReq = httpMocks.createRequest({
				method: 'POST',
				url: '/api/slow',
				headers: { 'idempotency-key': key },
				body: payload,
			});
			const firstRes = httpMocks.createResponse();
			const firstNext = jest.fn();

			try {
				requestDeadline(firstReq, firstRes, () => idempotencyMiddleware(firstReq, firstRes, firstNext));
				expect(firstNext).toHaveBeenCalled();

				jest.advanceTimersByTime(20);
				expect(firstReq.requestDeadlineExceeded).toBe(true);

				firstRes.status(201).json({ success: true, orderId: 'order-1' });

				const retryReq = httpMocks.createRequest({
					method: 'POST',
					url: '/api/slow',
					headers: { 'idempotency-key': key },
					body: payload,
				});
				const retryRes = httpMocks.createResponse();
				const retryNext = jest.fn();
				await idempotencyMiddleware(retryReq, retryRes, retryNext);

				expect(retryNext).not.toHaveBeenCalled();
				expect(retryRes.statusCode).toBe(201);
				expect(JSON.parse(retryRes._getData())).toEqual(expect.objectContaining({
					success: true,
					orderId: 'order-1',
					idempotencyReplayed: true,
				}));
			} finally {
				requestDeadline.resetForTests();
				jest.useRealTimers();
			}
		});

		test('caches a late bare JSON response with its intended 200 status', async () => {
			jest.useFakeTimers();
			requestDeadline.setTestOverrides({ timeoutMs: 20 });
			const key = 'deadline-idempotency-bare-json-key';
			const payload = { value: 'same-payload' };
			const firstReq = httpMocks.createRequest({
				method: 'POST',
				url: '/api/slow',
				headers: { 'idempotency-key': key },
				body: payload,
			});
			const firstRes = httpMocks.createResponse();
			const firstNext = jest.fn();

			try {
				requestDeadline(firstReq, firstRes, () => idempotencyMiddleware(firstReq, firstRes, firstNext));
				expect(firstNext).toHaveBeenCalled();

				jest.advanceTimersByTime(20);
				expect(firstReq.requestDeadlineExceeded).toBe(true);

				firstRes.json({ success: true, orderId: 'order-2' });

				const retryReq = httpMocks.createRequest({
					method: 'POST',
					url: '/api/slow',
					headers: { 'idempotency-key': key },
					body: payload,
				});
				const retryRes = httpMocks.createResponse();
				const retryNext = jest.fn();
				await idempotencyMiddleware(retryReq, retryRes, retryNext);

				expect(retryNext).not.toHaveBeenCalled();
				expect(retryRes.statusCode).toBe(200);
				expect(JSON.parse(retryRes._getData())).toEqual(expect.objectContaining({
					success: true,
					orderId: 'order-2',
					idempotencyReplayed: true,
				}));
			} finally {
				requestDeadline.resetForTests();
				jest.useRealTimers();
			}
		});

		test('does not enter the controller when an async reservation resolves after the deadline', async () => {
			jest.useFakeTimers();
			requestDeadline.setTestOverrides({ timeoutMs: 20 });
			const key = 'deadline-idempotency-reservation-key';
			const payload = { value: 'reservation-payload' };
			const req = httpMocks.createRequest({
				method: 'POST',
				url: '/api/slow',
				headers: { 'idempotency-key': key },
				body: payload,
			});
			const res = httpMocks.createResponse();
			const next = jest.fn();
			let resolveReservation;
			jest.spyOn(idempotencyService, 'reserve').mockReturnValue(new Promise((resolve) => {
				resolveReservation = resolve;
			}));
			const release = jest.spyOn(idempotencyService, 'release');

			try {
				requestDeadline(req, res, () => idempotencyMiddleware(req, res, next));
				jest.advanceTimersByTime(20);
				expect(req.requestDeadlineExceeded).toBe(true);

				resolveReservation({ state: 'fresh' });
				await Promise.resolve();
				await Promise.resolve();

				expect(next).not.toHaveBeenCalled();
				expect(release).toHaveBeenCalledWith(
					key,
					expect.objectContaining({ body: payload }),
					expect.objectContaining({ code: 'IDEMPOTENCY_RELEASED' }),
				);
			} finally {
				requestDeadline.resetForTests();
				jest.useRealTimers();
			}
		});

		test('does not enter the controller when an async reservation resolves after client disconnect', async () => {
			const key = 'disconnect-idempotency-reservation-key';
			const payload = { value: 'disconnect-reservation-payload' };
			const req = httpMocks.createRequest({
				method: 'POST',
				url: '/api/slow-disconnect',
				headers: { 'idempotency-key': key },
				body: payload,
			});
			const res = httpMocks.createResponse({ eventEmitter: require('events').EventEmitter });
			const next = jest.fn();
			let resolveReservation;
			jest.spyOn(idempotencyService, 'reserve').mockReturnValue(new Promise((resolve) => {
				resolveReservation = resolve;
			}));
			const release = jest.spyOn(idempotencyService, 'release');

			try {
				requestDeadline(req, res, () => idempotencyMiddleware(req, res, next));
				res.emit('close');
				expect(req.requestDeadlineClientDisconnected).toBe(true);

				resolveReservation({ state: 'fresh' });
				await Promise.resolve();
				await Promise.resolve();

				expect(next).not.toHaveBeenCalled();
				expect(release).toHaveBeenCalledWith(
					key,
					expect.objectContaining({ body: payload }),
					expect.objectContaining({ code: 'IDEMPOTENCY_RELEASED' }),
				);
			} finally {
				requestDeadline.resetForTests();
			}
		});

		test('should cache and replay a response on second call with same key', async () => {
			const key = 'test-replay-key';
			req.headers['idempotency-key'] = key;
			req.body = { text: 'replay-alert' };

			// First request processes
			await idempotencyMiddleware(req, res, next);
			expect(next).toHaveBeenCalled();
			expect(res.getHeader('Idempotency-Replay')).toBe('false');

			// Controller sends JSON response
			res.status(202).json({ success: true, details: 'alert sent' });

			// Second request with same key/payload
			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'replay-alert' },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(202);
			expect(res2.getHeader('Idempotency-Replay')).toBe('true');

			const responseBody = JSON.parse(res2._getData());
			expect(responseBody.success).toBe(true);
			expect(responseBody.idempotencyReplayed).toBe(true);
		});

		test('should replay an indeterminate queue acceptance response instead of releasing the key', async () => {
			const key = 'queue-acceptance-unknown-key';
			req.headers['idempotency-key'] = key;
			req.body = { type: 'expanded-analysis', symbols: ['BINANCE:BTCUSDT'] };

			await idempotencyMiddleware(req, res, next);
			res.status(503).json({
				error: 'The queue acceptance state could not be determined.',
				code: 'JOB_QUEUE_ACCEPTANCE_UNKNOWN',
				jobId: 'job-123',
			});

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { type: 'expanded-analysis', symbols: ['BINANCE:BTCUSDT'] },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(503);
			expect(JSON.parse(res2._getData())).toEqual(expect.objectContaining({
				code: 'JOB_QUEUE_ACCEPTANCE_UNKNOWN',
				jobId: 'job-123',
				idempotencyReplayed: true,
			}));
		});

		test('should return 409 Conflict if payload changes for the same key', async () => {
			const key = 'conflict-key';
			req.headers['idempotency-key'] = key;
			req.body = { text: 'alert-a' };

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ success: true });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'alert-b' }, // different body!
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(409);
			const responseBody = JSON.parse(res2._getData());
			expect(responseBody.error).toBe('Idempotency key was reused with a different payload');
			expect(responseBody.code).toBe('IDEMPOTENCY_CONFLICT');
		});

		test('should NOT cache error responses with status code >= 500', async () => {
			const key = 'transient-error-key';
			req.headers['idempotency-key'] = key;

			await idempotencyMiddleware(req, res, next);
			res.status(503).json({ error: 'Service Unavailable' });

			// Check that key is not in cache
			const record = await idempotencyService.get(key, {
				method: req.method,
				path: req.url,
				body: req.body,
				query: req.query || {},
			});
			expect(record).toBeNull();
		});

		test('should NOT cache transient rate-limit responses with status code 429 and should release reservation', async () => {
			const key = 'transient-rate-limit-key';
			req.headers['idempotency-key'] = key;

			await idempotencyMiddleware(req, res, next);
			res.status(429).json({ error: 'Too Many Requests', code: 'RATE_LIMITED' });

			// Check that key is not in cache
			const record = await idempotencyService.get(key, {
				method: req.method,
				path: req.url,
				body: req.body,
				query: req.query || {},
			});
			expect(record).toBeNull();

			// Subsequent request with the same key should be treated as fresh (not waiting/pending/completed)
			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'test alert' },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);
			expect(next2).toHaveBeenCalledTimes(1);
			expect(res2.getHeader('Idempotency-Replay')).toBe('false');
		});


		test('should cache successful error responses with status code < 500 (e.g. 400)', async () => {
			const key = 'client-error-key';
			req.headers['idempotency-key'] = key;

			await idempotencyMiddleware(req, res, next);
			res.status(400).json({ error: 'Bad Request' });

			// Check that key is in cache
			const record = await idempotencyService.get(key, {
				method: req.method,
				path: req.url,
				body: req.body,
				query: req.query || {},
			});
			expect(record).not.toBeNull();
			expect(record.statusCode).toBe(400);
		});

		test('should wait for in-flight request and replay once the first response is available', async () => {
			const key = 'in-flight-key';
			req.headers['idempotency-key'] = key;

			await idempotencyMiddleware(req, res, next);
			expect(next).toHaveBeenCalledTimes(1);

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'test alert' },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			const p2 = idempotencyMiddleware(req2, res2, next2);
			expect(next2).not.toHaveBeenCalled();
			expect(res2._isEndCalled()).toBe(false);

			res.status(202).json({ success: true, details: 'alert sent' });

			await p2;

			expect(res2.statusCode).toBe(202);
			expect(res2.getHeader('Idempotency-Replay')).toBe('true');
			expect(JSON.parse(res2._getData())).toEqual({
				success: true,
				details: 'alert sent',
				idempotencyReplayed: true,
			});
		});

		test('should treat request query as part of the idempotency fingerprint', async () => {
			const key = 'query-sensitive-key';
			req.headers['idempotency-key'] = key;
			req.query = { useTradingViewData: 'true' };

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ enriched: true });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'test alert' },
				query: {},
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(409);
			// The middleware now emits the standard error envelope, which adds
			// success/retryable/requestId on top of the original {error, code}.
			expect(JSON.parse(res2._getData())).toEqual({
				success: false,
				retryable: false,
				requestId: expect.any(String),
				error: 'Idempotency key was reused with a different payload',
				code: 'IDEMPOTENCY_CONFLICT',
			});
		});

		test('should treat the endpoint path as part of the idempotency fingerprint', async () => {
			const key = 'path-sensitive-key';
			req.headers['idempotency-key'] = key;
			req.url = '/api/webhook/alert';

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ endpoint: 'alert' });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/market-scanner-alert',
				headers: { 'idempotency-key': key },
				body: { text: 'test alert' },
				query: {},
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(409);
			// The middleware now emits the standard error envelope, which adds
			// success/retryable/requestId on top of the original {error, code}.
			expect(JSON.parse(res2._getData())).toEqual({
				success: false,
				retryable: false,
				requestId: expect.any(String),
				error: 'Idempotency key was reused with a different payload',
				code: 'IDEMPOTENCY_CONFLICT',
			});
		});

		test('should return 429 Too Many Requests in middleware when cache size is exceeded', async () => {
			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 1;

			try {
				req.headers['idempotency-key'] = 'key-1';
				await idempotencyMiddleware(req, res, next);

				const req2 = httpMocks.createRequest({
					method: 'POST',
					url: '/api/webhook/alert',
					headers: { 'idempotency-key': 'different-key' },
					body: { text: 'test alert 2' },
				});
				const res2 = httpMocks.createResponse();
				const next2 = jest.fn();

				await idempotencyMiddleware(req2, res2, next2);

				expect(next2).not.toHaveBeenCalled();
				expect(res2.statusCode).toBe(429);
				expect(JSON.parse(res2._getData())).toEqual({
					success: false,
					retryable: true,
					requestId: expect.any(String),
					error: 'Server is currently processing too many requests with idempotency keys',
					code: 'IDEMPOTENCY_LIMIT_EXCEEDED',
				});
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});

		test('should normalize fingerprint and succeed for header-to-body location transition', async () => {
			const key = 'test-header-to-body';
			req.headers['idempotency-key'] = key;
			req.body = { text: 'my business alert' };

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ success: true, details: 'header request processed' });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				body: { text: 'my business alert', idempotencyKey: key },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(200);
			expect(res2.getHeader('Idempotency-Replay')).toBe('true');
			expect(JSON.parse(res2._getData())).toEqual({
				success: true,
				details: 'header request processed',
				idempotencyReplayed: true,
			});
		});

		test('should normalize fingerprint and succeed for body-to-header location transition', async () => {
			const key = 'test-body-to-header';
			req.body = { text: 'my business alert', idempotencyKey: key };

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ success: true, details: 'body request processed' });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'my business alert' },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(200);
			expect(res2.getHeader('Idempotency-Replay')).toBe('true');
			expect(JSON.parse(res2._getData())).toEqual({
				success: true,
				details: 'body request processed',
				idempotencyReplayed: true,
			});
		});

		test('should normalize fingerprint and succeed for query-to-header location transition', async () => {
			const key = 'test-query-to-header';
			req.query = { idempotency_key: key };
			req.body = { text: 'my business alert' };

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ success: true, details: 'query request processed' });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'my business alert' },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(200);
			expect(res2.getHeader('Idempotency-Replay')).toBe('true');
			expect(JSON.parse(res2._getData())).toEqual({
				success: true,
				details: 'query request processed',
				idempotencyReplayed: true,
			});
		});

		test('should return 409 Conflict if business text payload changes for the same key', async () => {
			const key = 'test-payload-mismatch';
			req.headers['idempotency-key'] = key;
			req.body = { text: 'alert-a' };

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ success: true });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'alert-b' },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(409);
			// The middleware now emits the standard error envelope, which adds
			// success/retryable/requestId on top of the original {error, code}.
			expect(JSON.parse(res2._getData())).toEqual({
				success: false,
				retryable: false,
				requestId: expect.any(String),
				error: 'Idempotency key was reused with a different payload',
				code: 'IDEMPOTENCY_CONFLICT',
			});
		});

		test('should return 409 Conflict if business query flags change for the same key', async () => {
			const key = 'test-query-mismatch';
			req.headers['idempotency-key'] = key;
			req.body = { text: 'alert-same' };
			req.query = { useTradingViewData: 'true' };

			await idempotencyMiddleware(req, res, next);
			res.status(200).json({ success: true });

			const req2 = httpMocks.createRequest({
				method: 'POST',
				url: '/api/webhook/alert',
				headers: { 'idempotency-key': key },
				body: { text: 'alert-same' },
				query: { useTradingViewData: 'false' },
			});
			const res2 = httpMocks.createResponse();
			const next2 = jest.fn();

			await idempotencyMiddleware(req2, res2, next2);

			expect(next2).not.toHaveBeenCalled();
			expect(res2.statusCode).toBe(409);
			// The middleware now emits the standard error envelope, which adds
			// success/retryable/requestId on top of the original {error, code}.
			expect(JSON.parse(res2._getData())).toEqual({
				success: false,
				retryable: false,
				requestId: expect.any(String),
				error: 'Idempotency key was reused with a different payload',
				code: 'IDEMPOTENCY_CONFLICT',
			});
		});

		test('should capture content-type correctly when res.json is called', async () => {
			const key = 'test-header-capture';
			req.headers['idempotency-key'] = key;
			req.body = { text: 'header test' };

			await idempotencyMiddleware(req, res, next);
			res.json({ success: true });

			const cached = await idempotencyService.get(key, {
				method: req.method,
				path: req.path || '/api/webhook/alert',
				body: req.body,
				query: req.query || {},
			});

			expect(cached).not.toBeNull();
			expect(cached.headers).not.toHaveProperty('undefined');
			expect(cached.headers['content-type']).toBeDefined();
		});

		test('should throw IDEMPOTENCY_LIMIT_EXCEEDED when durable pending claim cannot evict completed keys', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			jest.spyOn(idempotencyStorageService, 'reserveEntry').mockResolvedValue({ state: 'pending' });
			jest.spyOn(idempotencyStorageService, 'waitForPendingCompletion').mockReturnValue(new Promise(() => {}));

			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 1;

			try {
				await idempotencyService.reserve('pending-durable-1', { text: '1' });
				await expect(
					idempotencyService.reserve('pending-durable-2', { text: '2' }),
				).rejects.toThrow(expect.objectContaining({
					code: 'IDEMPOTENCY_LIMIT_EXCEEDED',
					statusCode: 429,
				}));
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});

		test('should pass the durable claim token when completing a reservation', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			const setEntryMock = jest.spyOn(idempotencyStorageService, 'setEntry').mockResolvedValue();
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			jest.spyOn(idempotencyStorageService, 'reserveEntry').mockResolvedValue({
				state: 'fresh',
				claimToken: 'claim-token',
			});

			const key = 'durable-claim-token';
			const payload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert' }, query: {} };
			await expect(idempotencyService.reserve(key, payload)).resolves.toEqual({ state: 'fresh' });

			idempotencyService.set(key, payload, { statusCode: 200, body: { ok: true }, headers: {} });

			expect(setEntryMock).toHaveBeenCalledWith(
				key,
				expect.any(String),
				expect.objectContaining({ statusCode: 200 }),
				expect.any(Number),
				'claim-token',
			);
		});

		test('should serialize concurrent durable reservations behind a fresh owner', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			const setEntryMock = jest.spyOn(idempotencyStorageService, 'setEntry').mockResolvedValue();
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry').mockResolvedValue({
				state: 'fresh',
				claimToken: 'owner-token',
			});

			const key = 'durable-claim-race';
			const payload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert' }, query: {} };
			const firstReservation = idempotencyService.reserve(key, payload);
			const concurrentReservation = idempotencyService.reserve(key, payload);

			await expect(firstReservation).resolves.toEqual({ state: 'fresh' });
			const pendingResult = await concurrentReservation;
			expect(pendingResult.state).toBe('pending');
			expect(reserveEntryMock).toHaveBeenCalledTimes(1);
			expect(idempotencyService.cache.get(key).claimToken).toBe('owner-token');

			idempotencyService.set(key, payload, { statusCode: 200, body: { ok: true }, headers: {} });
			await expect(pendingResult.promise).resolves.toMatchObject({
				state: 'completed',
				responseBody: { ok: true },
			});
			expect(setEntryMock).toHaveBeenCalledWith(
				key,
				expect.any(String),
				expect.objectContaining({ statusCode: 200 }),
				expect.any(Number),
				'owner-token',
			);
		});

		test('should serialize a fallback owner before allowing a durable claimant', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			const setEntryMock = jest.spyOn(idempotencyStorageService, 'setEntry').mockResolvedValue();
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry').mockResolvedValue(null);

			const key = 'durable-fallback-first-race';
			const payload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert' }, query: {} };
			const fallbackReservation = idempotencyService.reserve(key, payload);
			const durableReservation = idempotencyService.reserve(key, payload);

			await expect(fallbackReservation).resolves.toEqual({ state: 'fresh' });
			const durableResult = await durableReservation;
			expect(durableResult.state).toBe('pending');
			expect(reserveEntryMock).toHaveBeenCalledTimes(1);
			expect(idempotencyService.cache.get(key).claimToken).toBeUndefined();

			idempotencyService.set(key, payload, { statusCode: 200, body: { ok: true }, headers: {} });
			await expect(durableResult.promise).resolves.toMatchObject({
				state: 'completed',
				responseBody: { ok: true },
			});
			expect(setEntryMock).toHaveBeenCalledWith(
				key,
				expect.any(String),
				expect.objectContaining({ statusCode: 200 }),
				expect.any(Number),
				undefined,
			);
		});

		test('should serialize concurrent observers of an external pending reservation', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			const pollResolvers = [];
			jest.spyOn(idempotencyStorageService, 'waitForPendingCompletion').mockImplementation(() => new Promise((resolve) => {
				pollResolvers.push(resolve);
			}));
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry').mockResolvedValue({ state: 'pending' });

			const key = 'durable-pending-serialization';
			const payload = { method: 'POST', path: '/api/webhook/alert', body: { text: 'alert' }, query: {} };
			const firstReservation = idempotencyService.reserve(key, payload);
			const secondReservation = idempotencyService.reserve(key, payload);
			const firstResult = await firstReservation;
			const secondResult = await secondReservation;

			expect(pollResolvers).toHaveLength(1);
			expect(reserveEntryMock).toHaveBeenCalledTimes(1);
			expect(firstResult.state).toBe('pending');
			expect(secondResult.state).toBe('pending');
			expect(secondResult.promise).toBe(firstResult.promise);
			firstResult.promise.catch(() => {});
			pollResolvers[0]({ state: 'released' });
			await Promise.resolve();
			await expect(firstResult.promise).rejects.toMatchObject({ code: 'IDEMPOTENCY_RELEASED' });
		});

		test('should retry the durable lookup after a predecessor payload conflict', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry')
				.mockResolvedValueOnce({ state: 'conflict' })
				.mockResolvedValueOnce({
					state: 'completed',
					record: {
						payloadHash: 'payload-b-hash',
						state: 'completed',
						statusCode: 200,
						responseBody: { ok: 'b' },
						headers: {},
					},
				});

			const key = 'durable-payload-conflict-race';
			const payloadA = { method: 'POST', path: '/api/webhook/alert', body: { text: 'a' }, query: {} };
			const payloadB = { method: 'POST', path: '/api/webhook/alert', body: { text: 'b' }, query: {} };
			const firstReservation = idempotencyService.reserve(key, payloadA);
			const secondReservation = idempotencyService.reserve(key, payloadB);

			await expect(firstReservation).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
			await expect(secondReservation).resolves.toMatchObject({
				state: 'completed',
				record: { responseBody: { ok: 'b' } },
			});
			expect(reserveEntryMock).toHaveBeenCalledTimes(2);
		});

		test('should enforce maxKeys on completed durable replays via get()', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			const setEntryMock = jest.spyOn(idempotencyStorageService, 'setEntry').mockResolvedValue();
			const releaseEntryMock = jest.spyOn(idempotencyStorageService, 'releaseEntry').mockResolvedValue();
			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry');

			const now = Date.now();
			const records = new Map();
			const getEntryMock = jest.spyOn(idempotencyStorageService, 'getEntry').mockImplementation(async (key, payloadHash) => {
				const record = {
					payloadHash,
					state: 'completed',
					statusCode: 200,
					responseBody: { key },
					headers: {},
					createdAt: now,
					expiresAt: now + 60000,
				};
				records.set(key, record);
				return record;
			});

			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 2;

			try {
				for (let i = 1; i <= 10; i += 1) {
					const key = `durable-get-cap-${i}`;
					const result = await idempotencyService.get(key, { index: i });
					expect(result).toBe(records.get(key));
					expect(idempotencyService.cache.size).toBeLessThanOrEqual(2);
				}

				expect(idempotencyService.cache.size).toBe(2);
				expect(Array.from(idempotencyService.cache.keys())).toEqual([
					'durable-get-cap-9',
					'durable-get-cap-10',
				]);
				expect(getEntryMock).toHaveBeenCalledTimes(10);
				expect(reserveEntryMock).not.toHaveBeenCalled();
				expect(setEntryMock).not.toHaveBeenCalled();
				expect(releaseEntryMock).not.toHaveBeenCalled();
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});

		test('should enforce maxKeys on completed durable replays via reserve()', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			const setEntryMock = jest.spyOn(idempotencyStorageService, 'setEntry').mockResolvedValue();
			const releaseEntryMock = jest.spyOn(idempotencyStorageService, 'releaseEntry').mockResolvedValue();

			const now = Date.now();
			const records = new Map();
			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry').mockImplementation(async (key, payloadHash) => {
				const record = {
					payloadHash,
					state: 'completed',
					statusCode: 200,
					responseBody: { key },
					headers: {},
					createdAt: now,
					expiresAt: now + 60000,
				};
				records.set(key, record);
				return { state: 'completed', record };
			});

			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 2;

			try {
				for (let i = 1; i <= 10; i += 1) {
					const key = `durable-reserve-cap-${i}`;
					const result = await idempotencyService.reserve(key, { index: i });
					expect(result).toEqual({ state: 'completed', record: records.get(key) });
					expect(result.record).toBe(records.get(key));
					expect(idempotencyService.cache.size).toBeLessThanOrEqual(2);
				}

				expect(idempotencyService.cache.size).toBe(2);
				expect(Array.from(idempotencyService.cache.keys())).toEqual([
					'durable-reserve-cap-9',
					'durable-reserve-cap-10',
				]);
				expect(reserveEntryMock).toHaveBeenCalledTimes(10);
				expect(setEntryMock).not.toHaveBeenCalled();
				expect(releaseEntryMock).not.toHaveBeenCalled();
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});

		test('should preserve pending owner and skip local caching when completed durable replay arrives at pending-only cap', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);
			const setEntryMock = jest.spyOn(idempotencyStorageService, 'setEntry').mockResolvedValue();
			const releaseEntryMock = jest.spyOn(idempotencyStorageService, 'releaseEntry').mockResolvedValue();

			const now = Date.now();
			const getCompletedRecord = {
				payloadHash: idempotencyService.hashPayload({ index: 2 }),
				state: 'completed',
				statusCode: 200,
				responseBody: { source: 'get' },
				headers: {},
				createdAt: now,
				expiresAt: now + 60000,
			};
			const reserveCompletedRecord = {
				payloadHash: idempotencyService.hashPayload({ index: 3 }),
				state: 'completed',
				statusCode: 200,
				responseBody: { source: 'reserve' },
				headers: {},
				createdAt: now,
				expiresAt: now + 60000,
			};

			const getEntryMock = jest.spyOn(idempotencyStorageService, 'getEntry').mockResolvedValue(getCompletedRecord);
			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry')
				.mockResolvedValueOnce({ state: 'fresh', claimToken: 'pending-owner-token' })
				.mockResolvedValueOnce({ state: 'completed', record: reserveCompletedRecord });

			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 1;

			try {
				await expect(idempotencyService.reserve('pending-owner', { index: 1 })).resolves.toEqual({ state: 'fresh' });
				const pendingOwner = idempotencyService.cache.get('pending-owner');
				expect(pendingOwner).toMatchObject({ state: 'pending', claimToken: 'pending-owner-token' });

				const getReplay = await idempotencyService.get('durable-completed-get', { index: 2 });
				expect(getReplay).toBe(getCompletedRecord);
				expect(idempotencyService.cache.size).toBe(1);
				expect(idempotencyService.cache.get('pending-owner')).toBe(pendingOwner);
				expect(idempotencyService.cache.has('durable-completed-get')).toBe(false);

				const reserveReplay = await idempotencyService.reserve('durable-completed-reserve', { index: 3 });
				expect(reserveReplay).toEqual({ state: 'completed', record: reserveCompletedRecord });
				expect(reserveReplay.record).toBe(reserveCompletedRecord);
				expect(idempotencyService.cache.size).toBe(1);
				expect(idempotencyService.cache.get('pending-owner')).toBe(pendingOwner);
				expect(idempotencyService.cache.has('durable-completed-reserve')).toBe(false);

				expect(getEntryMock).toHaveBeenCalledTimes(1);
				expect(reserveEntryMock).toHaveBeenCalledTimes(2);
				expect(setEntryMock).not.toHaveBeenCalled();
				expect(releaseEntryMock).not.toHaveBeenCalled();
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});

		test('should validate waiting payload hash when completed durable replay caching is skipped', async () => {
			const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
			jest.spyOn(idempotencyStorageService, 'isEnabled').mockReturnValue(true);

			const payloadA = { index: 'A' };
			const payloadB = { index: 'B' };
			const recordA = {
				payloadHash: idempotencyService.hashPayload(payloadA),
				state: 'completed',
				statusCode: 200,
				responseBody: { source: 'A' },
				headers: {},
				createdAt: Date.now(),
				expiresAt: Date.now() + 60000,
			};

			const reserveEntryMock = jest.spyOn(idempotencyStorageService, 'reserveEntry')
				.mockResolvedValueOnce({ state: 'fresh', claimToken: 'pending-owner-token' })
				.mockResolvedValueOnce({ state: 'completed', record: recordA })
				.mockResolvedValueOnce({ state: 'conflict' });

			const originalMaxKeys = idempotencyService.maxKeys;
			idempotencyService.maxKeys = 1;

			try {
				await expect(idempotencyService.reserve('pending-owner', { index: 0 })).resolves.toEqual({ state: 'fresh' });
				const pendingOwner = idempotencyService.cache.get('pending-owner');

				const firstReservation = idempotencyService.reserve('shared-uncached-key', payloadA);
				const secondReservation = idempotencyService.reserve('shared-uncached-key', payloadB);

				await expect(firstReservation).resolves.toEqual({ state: 'completed', record: recordA });
				await expect(secondReservation).rejects.toMatchObject({
					code: 'IDEMPOTENCY_CONFLICT',
					statusCode: 409,
				});
				expect(reserveEntryMock).toHaveBeenCalledTimes(3);
				expect(idempotencyService.cache.size).toBe(1);
				expect(idempotencyService.cache.get('pending-owner')).toBe(pendingOwner);
				expect(idempotencyService.cache.has('shared-uncached-key')).toBe(false);
			} finally {
				idempotencyService.maxKeys = originalMaxKeys;
			}
		});
	});
});
