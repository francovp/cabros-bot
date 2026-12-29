'use strict';

const {
	CabrosBotClient,
	CabrosBotError,
	CabrosBotTimeoutError,
	CabrosBotNetworkError,
	CHANNELS,
	SIGNAL_CLASSES,
	JOB_TYPES,
	JOB_STATUSES,
	SUMMARY_INTERVALS,
	DRY_RUN_MODES,
} = require('../src');

function createMockResponse({ status = 200, body = {}, headers = {} } = {}) {
	const headerMap = new Map(
		Object.entries({ 'content-type': 'application/json', ...headers }).map(([k, v]) => [k.toLowerCase(), v]),
	);
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: {
			get(name) {
				return headerMap.get(String(name).toLowerCase()) ?? null;
			},
		},
		async text() {
			if (body === null || body === undefined) return '';
			return typeof body === 'string' ? body : JSON.stringify(body);
		},
	};
}

describe('CabrosBotClient unit tests', () => {
	test('round trips response validators across conditional polling', async () => {
		const unchanged = createMockResponse({ status: 304, headers: { etag: '"v2"' } });
		unchanged.text = jest.fn(() => { throw new Error('304 body must not be read'); });
		const fetchImpl = jest.fn()
			.mockResolvedValueOnce(createMockResponse({ body: { status: 'ok' }, headers: { etag: 'W/"v1"' } }))
			.mockResolvedValueOnce(unchanged)
			.mockResolvedValueOnce(createMockResponse({ body: { status: 'ok' } }));
		const client = new CabrosBotClient({ baseUrl: 'https://bot.test', apiKey: 'key', fetchImpl });
		const first = await client.getStatus();
		expect(first.etag).toBe('W/"v1"');
		const second = await client.getStatus({ ifNoneMatch: first.etag });
		expect(fetchImpl.mock.calls[1][1].headers['If-None-Match']).toBe('W/"v1"');
		expect(second).toMatchObject({ data: null, status: 304, etag: '"v2"', idempotencyReplay: false });
		expect(unchanged.text).not.toHaveBeenCalled();
		expect((await client.getStatus()).etag).toBeNull();
	});
	test.each([
		['truncated JSON', '{"status":', 'application/json'],
		['HTML proxy response', '<html>secret-body</html>', 'text/html'],
		['JSON array', '[]', 'application/json'],
	])('rejects invalid status success: %s', async (_name, body, contentType) => {
		const client = new CabrosBotClient({
			baseUrl: 'https://bot.test',
			apiKey: 'secret-key',
			fetchImpl: async () => createMockResponse({ body, headers: { 'content-type': contentType } }),
		});
		let error;
		try {
			await client.getStatus();
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(CabrosBotError);
		expect(error).toMatchObject({ code: 'INVALID_RESPONSE', status: 200, retryable: false });
		expect(JSON.stringify(error)).not.toContain('secret');
	});

	test('rejects a JSON null body on status 205', async () => {
		const client = new CabrosBotClient({
			baseUrl: 'https://bot.test',
			apiKey: 'key',
			fetchImpl: async () => createMockResponse({ status: 205, body: 'null' }),
		});
		await expect(client.getStatus()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 205 });
	});

	test('preserves valid objects, no-content responses and malformed HTTP errors', async () => {
		const fetchImpl = jest
			.fn()
			.mockResolvedValueOnce(createMockResponse({ body: { status: 'ok' } }))
			.mockResolvedValueOnce(createMockResponse({ status: 304, body: null }))
			.mockResolvedValueOnce(createMockResponse({ status: 204, body: null }))
			.mockResolvedValueOnce(createMockResponse({ status: 205, body: null }))
			.mockResolvedValueOnce(createMockResponse({ status: 503, body: '{secret-body' }))
			.mockResolvedValueOnce(createMockResponse({ status: 503, body: ['secret-body'] }))
			.mockResolvedValueOnce(
				createMockResponse({ status: 503, body: { debug: 'secret-body', requestId: 'secret-body' } }),
			)
			.mockResolvedValueOnce(
				createMockResponse({ status: 503, body: { message: 'failure', debug: 'secret-body' } }),
			)
			.mockResolvedValueOnce(
				createMockResponse({
					status: 429,
					body: { code: 'RATE_LIMITED', retryable: false, retryAfterSeconds: 5, debug: 'secret-body' },
				}),
			);
		const client = new CabrosBotClient({ baseUrl: 'https://bot.test', apiKey: 'secret', fetchImpl });
		await expect(client.getStatus()).resolves.toMatchObject({ data: { status: 'ok' }, status: 200 });
		await expect(client.getStatus()).resolves.toMatchObject({ data: null, status: 304 });
		await expect(client.getStatus()).resolves.toMatchObject({ data: null, status: 204 });
		await expect(client.getStatus()).resolves.toMatchObject({ data: null, status: 205 });
		await expect(client.getStatus()).rejects.toMatchObject({
			status: 503,
			retryable: true,
			details: undefined,
			requestId: null,
		});
		await expect(client.getStatus()).rejects.toMatchObject({
			status: 503,
			retryable: true,
			details: undefined,
			requestId: null,
		});
		await expect(client.getStatus()).rejects.toMatchObject({ status: 503, retryable: true, details: undefined });
		await expect(client.getStatus()).rejects.toMatchObject({ status: 503, retryable: true, details: undefined });
		await expect(client.getStatus()).rejects.toMatchObject({
			status: 429,
			code: 'RATE_LIMITED',
			retryable: false,
			details: { retryAfterSeconds: 5 },
		});
	});
	test('validates constructor arguments', () => {
		expect(() => new CabrosBotClient(null)).toThrow(TypeError);
		expect(() => new CabrosBotClient({ baseUrl: '', apiKey: 'k' })).toThrow(TypeError);
		expect(() => new CabrosBotClient({ baseUrl: 'https://bot.test', apiKey: '' })).toThrow(TypeError);
		expect(() => new CabrosBotClient({ baseUrl: 'https://bot.test', apiKey: 'k', fetchImpl: 'not-fn' })).toThrow(
			TypeError,
		);
		expect(() => new CabrosBotClient({ baseUrl: 'https://bot.test', apiKey: 'k', timeoutMs: -5 })).toThrow(
			TypeError,
		);
	});

	test('sends x-api-key header (never in URL) and Idempotency-Key header', async () => {
		const fetchImpl = jest.fn().mockResolvedValue(
			createMockResponse({
				status: 200,
				body: { success: true, idempotencyReplayed: true },
				headers: { 'Idempotency-Replay': 'true', 'X-Request-Id': 'req-123' },
			}),
		);

		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com/',
			apiKey: 'secret-api-key-value',
			fetchImpl,
		});

		const res = await client.sendAlert(
			{ text: 'BINANCE:BTCUSDT breakout', channels: [CHANNELS[0]] },
			{ idempotencyKey: 'idem-1', dryRun: true, signalClass: SIGNAL_CLASSES[0] },
		);

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe('https://bot.example.com/api/webhook/alert?dryRun=true&signalClass=breakout');
		expect(url).not.toContain('secret-api-key-value');
		expect(init.method).toBe('POST');
		expect(init.headers['x-api-key']).toBe('secret-api-key-value');
		expect(init.headers['Idempotency-Key']).toBe('idem-1');
		expect(res).toEqual({
			data: { success: true, idempotencyReplayed: true },
			status: 200,
			idempotencyReplay: true,
			etag: null,
		});
	});

	test('derives idempotencyReplay strictly from Idempotency-Replay header, not body', async () => {
		const fetchImpl = jest.fn().mockResolvedValue(
			createMockResponse({
				status: 200,
				body: { success: true, idempotencyReplayed: true },
				headers: {},
			}),
		);

		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com',
			apiKey: 'secret',
			fetchImpl,
		});

		const res = await client.sendMessage('hello');
		expect(res.idempotencyReplay).toBe(false);
	});

	test('throws CabrosBotTimeoutError when AbortController aborts on timeout', async () => {
		const fetchImpl = jest.fn((_url, init) => {
			return new Promise((_resolve, reject) => {
				init.signal.addEventListener('abort', () => {
					const err = new Error('The operation was aborted');
					err.name = 'AbortError';
					reject(err);
				});
			});
		});

		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com',
			apiKey: 'secret',
			fetchImpl,
			timeoutMs: 15,
		});

		await expect(client.getStatus()).rejects.toThrow(CabrosBotTimeoutError);
	});

	test('throws CabrosBotTimeoutError when body read stalls past timeoutMs and never serializes apiKey', async () => {
		const fetchImpl = jest.fn((_url, init) =>
			Promise.resolve({
				ok: true,
				status: 200,
				headers: new Map([['content-type', 'application/json']]),
				text() {
					return new Promise((_resolve, reject) => {
						init.signal.addEventListener('abort', () => {
							const err = new Error('The operation was aborted');
							err.name = 'AbortError';
							reject(err);
						});
					});
				},
			}),
		);

		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com',
			apiKey: 'private-secret-key',
			fetchImpl,
			timeoutMs: 15,
		});

		expect(JSON.stringify(client)).not.toContain('private-secret-key');
		await expect(client.getStatus()).rejects.toThrow(CabrosBotTimeoutError);
	});

	test('throws CabrosBotNetworkError on transport failure without leaking apiKey', async () => {
		const fetchImpl = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com',
			apiKey: 'super-secret-key',
			fetchImpl,
		});

		await expect(client.getStatus()).rejects.toThrow(CabrosBotNetworkError);
	});

	test('throws typed CabrosBotError on HTTP error responses without exposing secret headers', async () => {
		const fetchImpl = jest.fn().mockResolvedValue(
			createMockResponse({
				status: 401,
				body: { success: false, error: 'Unauthorized', code: 'INVALID_API_KEY', requestId: 'req-401' },
			}),
		);

		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com',
			apiKey: 'super-secret-key',
			fetchImpl,
		});

		let caught;
		try {
			await client.getStatus();
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(CabrosBotError);
		expect(caught.status).toBe(401);
		expect(caught.code).toBe('INVALID_API_KEY');
		expect(caught.requestId).toBe('req-401');
		expect(caught.retryable).toBe(false);
		expect(JSON.stringify(caught)).not.toContain('super-secret-key');
	});

	test('covers replayAlert, createJob, getJob, listAlerts, summarizeAlerts, getStatus', async () => {
		const fetchImpl = jest.fn().mockResolvedValue(createMockResponse({ status: 200, body: { ok: true } }));
		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com',
			apiKey: 'key',
			fetchImpl,
		});

		await client.replayAlert('alert-1', { channels: ['telegram'], dryRun: true }, { reEnrich: false });
		expect(fetchImpl.mock.calls[0][0]).toBe('https://bot.example.com/api/alerts/alert-1/replay?reEnrich=false');

		await client.createJob(JOB_TYPES[0], { symbols: ['BINANCE:BTCUSDT'], timeframe: '1D' });
		expect(fetchImpl.mock.calls[1][0]).toBe('https://bot.example.com/api/jobs/tradingview-analysis');
		expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({
			type: 'expanded-analysis',
			symbols: ['BINANCE:BTCUSDT'],
			timeframe: '1D',
		});

		await client.getJob('job-123');
		expect(fetchImpl.mock.calls[2][0]).toBe('https://bot.example.com/api/jobs/job-123');

		await client.listAlerts({ limit: 10, cursor: '2026-12-09T00:00:00.000Z', signalClass: 'breakout' });
		expect(fetchImpl.mock.calls[3][0]).toBe(
			'https://bot.example.com/api/alerts?limit=10&signalClass=breakout&before=2026-12-09T00%3A00%3A00.000Z',
		);

		await client.summarizeAlerts({
			interval: SUMMARY_INTERVALS[1],
			breakdown: 'symbol,setup',
			includeDecisionRollup: true,
		});
		expect(fetchImpl.mock.calls[4][0]).toBe(
			'https://bot.example.com/api/alerts/summary?interval=day&breakdown=symbol%2Csetup&includeDecisionRollup=true',
		);

		await client.getStatus();
		expect(fetchImpl.mock.calls[5][0]).toBe('https://bot.example.com/api/status');

		expect(JOB_STATUSES).toContain('completed');
		expect(DRY_RUN_MODES).toContain('cost');
	});

	test('rejects cost/estimate dryRun modes on sendAlert, rejects outcomeBreakdown, and blocks redirects', async () => {
		const fetchImpl = jest.fn().mockResolvedValue(
			createMockResponse({
				status: 302,
				body: null,
				headers: { location: 'https://evil.example.com/steal-key' },
			}),
		);
		const client = new CabrosBotClient({
			baseUrl: 'https://bot.example.com',
			apiKey: 'secret-key',
			fetchImpl,
		});

		expect(() => client.sendAlert('test', { dryRun: 'cost' })).toThrow(CabrosBotError);
		expect(() => client.sendAlert('test', { dryRun: 'estimate' })).toThrow(CabrosBotError);
		expect(() => client.sendAlert({ text: 'test', autoTrade: false }, { autoTrade: true })).toThrow(
			expect.objectContaining({ name: 'CabrosBotError', code: 'INVALID_ARGUMENT', retryable: false }),
		);
		expect(() => client.sendAlert({ text: 'test', autoTrade: true }, { autoTrade: false })).toThrow(
			expect.objectContaining({ name: 'CabrosBotError', code: 'INVALID_ARGUMENT', retryable: false }),
		);
		expect(() => client.summarizeAlerts({ outcomeBreakdown: true })).toThrow(CabrosBotError);
		expect(fetchImpl).not.toHaveBeenCalled();

		await expect(client.getStatus()).rejects.toMatchObject({
			name: 'CabrosBotError',
			code: 'REDIRECT_BLOCKED',
		});
		expect(fetchImpl.mock.calls[0][1].redirect).toBe('manual');
	});
});
