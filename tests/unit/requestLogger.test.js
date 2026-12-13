// tests/unit/requestLogger.test.js
const httpMocks = require('node-mocks-http');
const requestLogger = require('../../src/lib/requestLogger');
const {
	configureLogging,
	_resetLoggingForTests,
} = require('../../src/lib/logging');

const {
	createRequestLogger,
} = requestLogger;

describe('Request Logger Middleware', () => {
	let output;
	let savedEnv;

	beforeEach(() => {
		savedEnv = {
			LOG_LEVEL: process.env.LOG_LEVEL,
			SERVICE_NAME: process.env.SERVICE_NAME,
		};
		process.env.LOG_LEVEL = 'debug';
		process.env.SERVICE_NAME = 'cabros-bot-test';

		_resetLoggingForTests();

		output = {
			debug: jest.fn(),
			info: jest.fn(),
			log: jest.fn(),
			warn: jest.fn(),
			error: jest.fn(),
		};
		console.debug = output.debug;
		console.info = output.info;
		console.log = output.log;
		console.warn = output.warn;
		console.error = output.error;

		configureLogging();
		output.debug.mockClear();
		output.info.mockClear();
		output.log.mockClear();
		output.warn.mockClear();
		output.error.mockClear();
	});

	afterEach(() => {
		_resetLoggingForTests();
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	function parseLast(callMock) {
		const call = callMock.mock.calls[callMock.mock.calls.length - 1];
		expect(call).toBeDefined();
		expect(Array.isArray(call)).toBe(true);
		expect(call.length).toBeGreaterThanOrEqual(1);
		return JSON.parse(call[0]);
	}

	function buildReq(overrides = {}) {
		return httpMocks.createRequest({
			method: overrides.method || 'GET',
			url: overrides.url || '/api/test',
			ip: overrides.ip || '127.0.0.1',
			headers: overrides.headers || {},
		});
	}

	function buildRes() {
		const res = httpMocks.createResponse();
		res.on = jest.fn((event, cb) => {
			if (event === 'finish') res._finishCb = cb;
			if (event === 'close') res._closeCb = cb;
			return res;
		});
		// Real Node initializes `headersSent` to false and flips it once headers
		// are written; `node-mocks-http` declares it as a plain writable `false`
		// and never updates it. The logger relies on it to report 0 for a response
		// that never began, so drive it from the mocked write/end.
		for (const method of ['write', 'end', 'send', 'json']) {
			const original = res[method];
			res[method] = jest.fn((...args) => {
				res.headersSent = true;
				return typeof original === 'function' ? original.apply(res, args) : res;
			});
		}
		res.headersSent = false;
		return res;
	}

	function triggerFinish(res) {
		if (typeof res._finishCb === 'function') res._finishCb();
	}

	it('emits an info log with method, path, statusCode, durationMs and requestId', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ headers: { 'x-request-id': 'req-abc' } });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 200;
		res.end();
		triggerFinish(res);

		const log = parseLast(output.info);
		expect(log.level).toBe('info');
		expect(log.message).toBe('Request completed');
		expect(log.attributes).toEqual(expect.objectContaining({
			method: 'GET',
			path: '/api/test',
			statusCode: 200,
			requestId: 'req-abc',
			durationMs: expect.any(Number),
		}));
		expect(log.attributes.durationMs).toBeGreaterThanOrEqual(0);
		expect(req.requestId).toBe('req-abc');
	});

	it('emits one log when finish and close both fire', () => {
		const middleware = createRequestLogger();
		const req = buildReq();
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 200;
		res.end();
		triggerFinish(res);
		res._closeCb();

		expect(output.info).toHaveBeenCalledTimes(1);
	});

	it('skips /healthcheck and /openapi.json paths', () => {
		const middleware = createRequestLogger();
		for (const path of ['/healthcheck', '/openapi.json', '/healthcheck/', '/openapi.json?foo=bar']) {
			const req = buildReq({ url: path });
			const res = buildRes();
			middleware(req, res, jest.fn());
			res.statusCode = 200;
			triggerFinish(res);
		}
		expect(output.info).not.toHaveBeenCalled();
		expect(output.warn).not.toHaveBeenCalled();
		expect(output.error).not.toHaveBeenCalled();
	});

	it('stamps req.requestId on exempt paths so headers stay consistent', () => {
		// An operator can exempt an API route through REQUEST_DEADLINE_EXEMPT_PATHS.
		// requestDeadline also skips that route, so it never sets X-Request-Id. The
		// handler still returns a requestId in its body, and the OpenAPI contract
		// promises the header — so the correlation id must be stamped even though
		// the request itself is never logged.
		const savedExempt = process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
		process.env.REQUEST_DEADLINE_EXEMPT_PATHS = '/api/webhook/expanded-analysis-alert';
		jest.resetModules();
		const freshLogger = require('../../src/lib/requestLogger');
		const middleware = freshLogger.createRequestLogger();

		const req = buildReq({
			url: '/api/webhook/expanded-analysis-alert',
			headers: { 'x-request-id': 'client-supplied-1' },
		});
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 200;
		res.end();
		triggerFinish(res);

		expect(req.requestId).toBe('client-supplied-1');
		expect(output.info).not.toHaveBeenCalled();
		expect(output.warn).not.toHaveBeenCalled();
		expect(output.error).not.toHaveBeenCalled();

		if (savedExempt === undefined) {
			delete process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
		} else {
			process.env.REQUEST_DEADLINE_EXEMPT_PATHS = savedExempt;
		}
		jest.resetModules();
	});

	it('treats a trailing slash in a configured exemption as equivalent', () => {
		// Both middlewares strip trailing slashes from the request, so a configured
		// `/api/slow/` must be normalized the same way or it silently exempts
		// nothing while the operator believes it is configured.
		const savedExempt = process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
		process.env.REQUEST_DEADLINE_EXEMPT_PATHS = '/api/slow/';
		jest.resetModules();
		const middleware = require('../../src/lib/requestLogger').createRequestLogger();

		for (const url of ['/api/slow', '/api/slow/']) {
			const res = buildRes();
			middleware(buildReq({ url }), res, jest.fn());
			res.statusCode = 200;
			res.end();
			triggerFinish(res);
		}

		expect(output.info).not.toHaveBeenCalled();
		expect(output.warn).not.toHaveBeenCalled();
		expect(output.error).not.toHaveBeenCalled();

		if (savedExempt === undefined) {
			delete process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
		} else {
			process.env.REQUEST_DEADLINE_EXEMPT_PATHS = savedExempt;
		}
		jest.resetModules();
	});

	it('uses warn level for 4xx status codes', () => {
		const middleware = createRequestLogger();
		const req = buildReq();
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 404;
		res.end();
		triggerFinish(res);

		expect(output.warn).toHaveBeenCalled();
		const log = parseLast(output.warn);
		expect(log.level).toBe('warn');
		expect(log.attributes.statusCode).toBe(404);
	});

	it('uses error level for 5xx status codes', () => {
		const middleware = createRequestLogger();
		const req = buildReq();
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 500;
		res.end();
		triggerFinish(res);

		expect(output.error).toHaveBeenCalled();
		const log = parseLast(output.error);
		expect(log.level).toBe('error');
		expect(log.attributes.statusCode).toBe(500);
	});

	it('generates a UUID requestId when header is missing', () => {
		const middleware = createRequestLogger();
		const req = buildReq();
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 200;
		res.end();
		triggerFinish(res);

		const log = parseLast(output.info);
		expect(log.attributes.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
	});

	it('sanitizes the clientIp by masking the last octet of IPv4', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ ip: '203.0.113.7' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 200;
		res.end();
		triggerFinish(res);

		const log = parseLast(output.info);
		expect(log.attributes.clientIp).toBeDefined();
		expect(log.attributes.clientIp).not.toContain('203.0.113.7');
	});

	it('never emits a usable client address for any address family', () => {
		const cases = [
			['203.0.113.7', '203.0.113.x'],
			['127.0.0.1', '127.0.0.x'],
			['::ffff:203.0.113.9', '203.0.113.x'],
			['::1', 'loopback'],
			['2001:db8::1', 'ipv6-redacted'],
		];

		for (const [input, expected] of cases) {
			const middleware = createRequestLogger();
			const res = buildRes();
			middleware(buildReq({ ip: input }), res, jest.fn());
			res.statusCode = 200;
			res.end();
			triggerFinish(res);

			expect(parseLast(output.info).attributes.clientIp).toBe(expected);
		}
	});

	it('records duration in milliseconds within the request span', () => {
		const middleware = createRequestLogger();
		const req = buildReq();
		const res = buildRes();

		const before = Date.now();
		middleware(req, res, jest.fn());
		res.statusCode = 200;
		res.end();
		triggerFinish(res);
		const after = Date.now();

		const log = parseLast(output.info);
		expect(log.attributes.durationMs).toBeGreaterThanOrEqual(0);
		expect(log.attributes.durationMs).toBeLessThanOrEqual(after - before + 5);
	});

	it('does not log if the response never finishes or closes', () => {
		const middleware = createRequestLogger();
		const req = buildReq();
		const res = httpMocks.createResponse();
		res.on = jest.fn();

		middleware(req, res, jest.fn());

		expect(output.info).not.toHaveBeenCalled();
		expect(output.warn).not.toHaveBeenCalled();
		expect(output.error).not.toHaveBeenCalled();
	});

	it('emits a warn log with Request aborted when close fires before response finishes', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ headers: { 'x-request-id': 'req-abort-123' } });
		const res = buildRes();
		res.writableEnded = false;
		res.finished = false;

		middleware(req, res, jest.fn());
		res._closeCb();

		expect(output.info).not.toHaveBeenCalled();
		expect(output.warn).toHaveBeenCalledTimes(1);
		const log = parseLast(output.warn);
		expect(log.level).toBe('warn');
		expect(log.message).toBe('Request aborted');
		expect(log.attributes).toEqual(expect.objectContaining({
			method: 'GET',
			path: '/api/test',
			requestId: 'req-abort-123',
			aborted: true,
			outcome: 'aborted',
		}));
	});

	// `writableEnded` flips when the handler calls res.end(), before the bytes
	// reach the socket. A client that disconnects in that window leaves
	// writableEnded=true but writableFinished=false. Reading writableEnded would
	// report a truncated download as a clean completion with a short duration.
	it('reports an abort when the handler ended but the response was never flushed', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ headers: { 'x-request-id': 'req-truncated-1' } });
		const res = buildRes();
		// Exactly the state Node reports after a mid-download client disconnect.
		res.writableEnded = true;
		res.finished = true;
		res.writableFinished = false;

		middleware(req, res, jest.fn());
		res._closeCb();

		expect(output.info).not.toHaveBeenCalled();
		expect(output.warn).toHaveBeenCalledTimes(1);
		const log = parseLast(output.warn);
		expect(log.message).toBe('Request aborted');
		expect(log.attributes).toEqual(expect.objectContaining({
			requestId: 'req-truncated-1',
			aborted: true,
			outcome: 'aborted',
		}));
	});

	it('reports a completion when close observes an already-flushed response', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ headers: { 'x-request-id': 'req-clean-1' } });
		const res = buildRes();
		res.writableEnded = true;
		res.finished = true;
		res.writableFinished = true;

		middleware(req, res, jest.fn());
		res._closeCb();

		expect(output.warn).not.toHaveBeenCalled();
		const log = parseLast(output.info);
		expect(log.attributes).toEqual(expect.objectContaining({
			requestId: 'req-clean-1',
			aborted: false,
			outcome: 'completed',
		}));
	});

	// Express routing is case-insensitive, so `/HEALTHCHECK` reaches the
	// healthcheck handler and must not re-enter the logs as a way around the
	// probe skip list.
	it('matches the exemption set case-insensitively', () => {
		const middleware = createRequestLogger();

		const probeRes = buildRes();
		middleware(buildReq({ url: '/HEALTHCHECK' }), probeRes, jest.fn());
		triggerFinish(probeRes);
		expect(output.info).not.toHaveBeenCalled();
	});

	// Firestore document ids are mixed case and case-sensitive, so the emitted
	// path must preserve case. Lower-casing it would make /api/alerts/:alertId
	// unsearchable — an operator could not match the log line against the id they
	// saw in a 404 body or a Firestore doc.
	it('preserves path case in the emitted line', () => {
		const middleware = createRequestLogger();
		const res = buildRes();
		middleware(buildReq({ url: '/api/alerts/aB3xK9mQ2pL7zR4tY8wC' }), res, jest.fn());
		triggerFinish(res);

		expect(parseLast(output.info).attributes.path).toBe('/api/alerts/aB3xK9mQ2pL7zR4tY8wC');
	});

	// `/docs` serves a Swagger UI page that then pulls several static assets from
	// the same router. Exempting only `/docs` left every documentation visit
	// producing multiple low-signal records.
	it('stays silent for the whole /docs asset subtree', () => {
		const middleware = createRequestLogger();
		for (const url of [
			'/docs',
			'/docs/swagger-ui.css',
			'/docs/swagger-ui-bundle.js',
			'/docs/swagger-ui-standalone-preset.js',
			'/docs/swagger-initializer.js',
		]) {
			const res = buildRes();
			middleware(buildReq({ url }), res, jest.fn());
			triggerFinish(res);
		}
		expect(output.info).not.toHaveBeenCalled();
	});

	// REQUEST_DEADLINE_EXEMPT_PATHS=/Internal/Ping never matched, because the
	// request was lower-cased and the configured entry was not. Both middlewares
	// would then disagree about what is exempt.
	it('matches a configured exempt path regardless of the case it was declared in', () => {
		const previous = process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
		process.env.REQUEST_DEADLINE_EXEMPT_PATHS = '/Internal/Ping';
		try {
			const deadline = require('../../src/lib/requestDeadline');
			const configured = deadline.resolveExemptPaths();
			// The deadline lower-cases the incoming request, so the set it tests
			// membership against must be lower-cased too.
			expect(configured.has('/internal/ping')).toBe(true);
			expect(configured.has('/Internal/Ping')).toBe(false);

			const middleware = createRequestLogger();
			for (const url of ['/Internal/Ping', '/internal/ping']) {
				const res = buildRes();
				middleware(buildReq({ url }), res, jest.fn());
				triggerFinish(res);
			}
			expect(output.info).not.toHaveBeenCalled();
		} finally {
			if (previous === undefined) delete process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
			else process.env.REQUEST_DEADLINE_EXEMPT_PATHS = previous;
		}
	});

	// A Telegram or WhatsApp chat id is a personal destination and the only
	// parameterized segment that is not an opaque document or job id.
	it('redacts the chatId segment of preference routes', () => {
		const middleware = createRequestLogger();
		for (const url of [
			'/api/preferences/telegram/123456789',
			'/api/preferences/whatsapp/120363422033474991@g.us',
		]) {
			const res = buildRes();
			middleware(buildReq({ url }), res, jest.fn());
			triggerFinish(res);
		}

		for (const call of output.info.mock.calls) {
			const entry = JSON.parse(call[0]);
			expect(entry.attributes.path).not.toMatch(/123456789|120363422033474991/);
		}
		expect(parseLast(output.info).attributes.path).toBe('/api/preferences/whatsapp/:redacted');
	});

	// Masking must not make other routes unsearchable: alert ids are mixed-case
	// Firestore document ids and job ids are UUIDs, both needed during triage.
	it('keeps non-sensitive path parameters intact', () => {
		const middleware = createRequestLogger();
		const res = buildRes();
		middleware(buildReq({ url: '/api/jobs/3f1c8e2a-0b1d-4a7e-9c11-abcdef012345' }), res, jest.fn());
		triggerFinish(res);

		expect(parseLast(output.info).attributes.path).toBe('/api/jobs/3f1c8e2a-0b1d-4a7e-9c11-abcdef012345');
	});

	// Masking must not run before exemption matching, or an operator who
	// configured a concrete preference path would still see it logged: the
	// masked form `:redacted` cannot match the configured entry `/123`.
	it('matches a configured exempt path that contains a masked segment', () => {
		const previous = process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
		process.env.REQUEST_DEADLINE_EXEMPT_PATHS = '/api/preferences/telegram/123';
		try {
			const middleware = createRequestLogger();
			const res = buildRes();
			middleware(buildReq({ url: '/api/preferences/telegram/123' }), res, jest.fn());
			triggerFinish(res);

			expect(output.info).not.toHaveBeenCalled();
		} finally {
			if (previous === undefined) delete process.env.REQUEST_DEADLINE_EXEMPT_PATHS;
			else process.env.REQUEST_DEADLINE_EXEMPT_PATHS = previous;
		}
	});

	// A response that never began must not report Node's default 200.
	it('treats a closed SSE stream as a completion, not an abort', () => {
		// The admin console aborts its EventSource on teardown and on stream
		// replacement, so a closed event stream is routine and must not inflate
		// the aborted-request signal an operator alerts on. The stream has to
		// have actually been established for that suppression to apply, so this
		// drives the same `writeHead` handshake the real SSE handler uses.
		const middleware = createRequestLogger();
		const req = buildReq({ url: '/api/admin/events' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		res.writableFinished = false;
		res._closeCb();

		expect(output.warn).not.toHaveBeenCalled();
		expect(output.error).not.toHaveBeenCalled();
		const log = parseLast(output.info);
		expect(log.attributes.outcome).toBe('completed');
		expect(log.attributes.aborted).toBe(false);
	});

	it('still reports a genuine abort on non-stream routes', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ url: '/api/alerts' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.statusCode = 200;
		res.headersSent = true;
		res.writableFinished = false;
		res._closeCb();

		expect(output.warn).toHaveBeenCalled();
		const log = parseLast(output.warn);
		expect(log.attributes.outcome).toBe('aborted');
		expect(log.attributes.aborted).toBe(true);
	});

	// A client that drops the SSE route before the stream opens is a genuine
	// failure — e.g. disconnecting while async Firebase token verification is
	// pending, or while a 401/403/503 body is still flushing. Suppressing that
	// because the URL merely looks like an event stream would hide it behind
	// info-level completions.
	it('reports an abort when the SSE route drops before a stream was established', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ url: '/api/admin/events' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		// No `text/event-stream` content type was ever set: the handshake never
		// completed, so this is not the routine console-initiated close.
		res.statusCode = 503;
		res.headersSent = true;
		res.getHeader = jest.fn(() => undefined);
		res.writableFinished = false;
		res._closeCb();

		expect(output.warn).toHaveBeenCalled();
		const log = parseLast(output.warn);
		expect(log.attributes.outcome).toBe('aborted');
		expect(log.attributes.aborted).toBe(true);
	});

	// Covers the `setHeader` + bare `writeHead(status)` handshake, which is the
	// other way a response can become an event stream. Without this the
	// fallback branch in `trackEventStream` would be unexercised production code.
	it('establishes a stream that sets Content-Type via setHeader then a bare writeHead', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ url: '/api/admin/events' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
		res.writeHead(200);
		res.writableFinished = false;
		res._closeCb();

		expect(output.warn).not.toHaveBeenCalled();
		const log = parseLast(output.info);
		expect(log.attributes.outcome).toBe('completed');
		expect(log.attributes.aborted).toBe(false);
	});

	// HTTP header names are case-insensitive and `writeHead` matches its own map
	// that way, so an exact-case lookup would be stricter than the API it wraps.
	// Any of these forms produces a genuine event stream; missing one silently
	// reclassifies a routine console teardown as a warn-level abort.
	it.each([
		['a lowercase header key', { 'content-type': 'text/event-stream' }],
		['the flat rawHeaders array', ['Content-Type', 'text/event-stream']],
	])('establishes a stream declared with %s', (_label, headers) => {
		const middleware = createRequestLogger();
		const req = buildReq({ url: '/api/admin/events' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.writeHead(200, headers);
		res.writableFinished = false;
		res._closeCb();

		expect(output.warn).not.toHaveBeenCalled();
		const log = parseLast(output.info);
		expect(log.attributes.outcome).toBe('completed');
		expect(log.attributes.aborted).toBe(false);
	});

	// `writeHead(status, message, headers)` shifts the header map to the 3rd
	// argument, so reading only `args[1]` would inspect the reason phrase.
	it('establishes a stream declared via the 3-arg writeHead signature', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ url: '/api/admin/events' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.writeHead(200, 'OK', { 'Content-Type': 'text/event-stream' });
		res.writableFinished = false;
		res._closeCb();

		expect(output.warn).not.toHaveBeenCalled();
		const log = parseLast(output.info);
		expect(log.attributes.outcome).toBe('completed');
		expect(log.attributes.aborted).toBe(false);
	});

	// The suppression must key on the response that actually began, not on the
	// request path, so a real disconnect that happens to arrive mid-handshake
	// is still counted. Here the handshake committed a JSON 401 body, never an
	// event stream.
	it('reports an abort when the SSE route drops during the handshake', () => {
		const middleware = createRequestLogger();
		const req = buildReq({ url: '/api/admin/events' });
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.writeHead(401, { 'Content-Type': 'application/json' });
		res.writableFinished = false;
		res._closeCb();

		expect(output.warn).toHaveBeenCalled();
		const log = parseLast(output.warn);
		expect(log.attributes.aborted).toBe(true);
		expect(log.attributes.outcome).toBe('aborted');
	});

	// Regression guard for the production runtime, not the test double.
	// `writeHead()` serializes headers into its own buffer and leaves the live
	// header store empty, so a `close`-time `res.getHeader('Content-Type')` returns
	// `undefined` unless some *earlier* `setHeader` ran first. That made the
	// classification depend on an unrelated middleware: exempting the route via
	// REQUEST_DEADLINE_EXEMPT_PATHS, or disabling `x-powered-by`, was enough to
	// turn every routine admin-console teardown into a warn-level abort. This runs
	// the real SSE handshake against a real `http.ServerResponse` with no prior
	// setHeader and no stubbed getHeader, which is exactly the case that failed.
	it('suppresses the abort on a real SSE handshake with no prior setHeader', async () => {
		const http = require('node:http');

		await new Promise((resolve, reject) => {
			const server = http.createServer((req, res) => {
				const middleware = createRequestLogger();
				middleware(req, res, () => {
					// The real AdminSseService handshake.
					res.writeHead(200, {
						'Content-Type': 'text/event-stream',
						'Cache-Control': 'no-cache, no-transform',
						Connection: 'keep-alive',
					});
					res.flushHeaders();
					res.write(':connected\n\n');
				});
				// The admin console tears the stream down on purpose: the connection
				// is dropped while the response is still open.
				setTimeout(() => res.destroy(), 50);
			});

			server.listen(0, () => {
				const { port } = server.address();
				const req = http.get({ port, path: '/api/admin/events' }, (r) => r.resume());
				req.on('error', () => { /* client-initiated destroy */ });
				setTimeout(() => server.close(() => resolve()), 300);
			});
			server.on('error', reject);
		});

		const entry = output.info.mock.calls
			.map((call) => String(call[0]))
			.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return null;
				}
			})
			.find((line) => line && line.attributes && line.attributes.path === '/api/admin/events');

		expect(entry).toBeDefined();
		expect(entry.attributes.outcome).toBe('completed');
		expect(entry.attributes.aborted).toBe(false);
		expect(output.warn).not.toHaveBeenCalled();
	});

	it('reports statusCode 0 when no response was ever sent', () => {
		const middleware = createRequestLogger();
		const req = buildReq();
		const res = buildRes();

		middleware(req, res, jest.fn());
		res.headersSent = false;
		res.statusCode = 200;
		res._closeCb();

		const log = parseLast(output.warn);
		expect(log.message).toBe('Request aborted');
		expect(log.attributes).toEqual(expect.objectContaining({
			aborted: true,
			outcome: 'aborted',
			statusCode: 0,
		}));
	});

	it('never lets a throwing log sink escape into the request lifecycle', () => {
		const throwing = jest.fn(() => {
			throw new Error('log sink exploded');
		});
		console.info = throwing;
		console.warn = throwing;
		console.error = throwing;

		const middleware = createRequestLogger();
		const req = buildReq();
		const res = buildRes();

		expect(() => {
			middleware(req, res, jest.fn());
			triggerFinish(res);
		}).not.toThrow();
	});

	it('stamps req.startTime and req.requestContext when none is provided', () => {
		const middleware = createRequestLogger();
		const before = Date.now();
		const req = buildReq();
		const res = buildRes();
		const next = jest.fn();

		middleware(req, res, next);
		const after = Date.now();

		expect(next).toHaveBeenCalledTimes(1);
		expect(typeof req.startTime).toBe('number');
		expect(req.startTime).toBeGreaterThanOrEqual(before);
		expect(req.startTime).toBeLessThanOrEqual(after);
		expect(req.requestContext).toEqual({
			requestId: req.requestId,
			startTime: req.startTime,
		});
	});

	it('preserves upstream req.startTime in req.requestContext and durationMs', () => {
		const middleware = createRequestLogger();
		const explicitStartTime = Date.now() - 500;
		const req = buildReq({ headers: { 'x-request-id': 'req-ctx-explicit' } });
		req.startTime = explicitStartTime;
		const res = buildRes();
		const next = jest.fn();

		middleware(req, res, next);

		expect(next).toHaveBeenCalledTimes(1);
		expect(req.startTime).toBe(explicitStartTime);
		expect(req.requestContext).toEqual({
			requestId: 'req-ctx-explicit',
			startTime: explicitStartTime,
		});

		triggerFinish(res);
		const log = parseLast(output.info);
		expect(log.attributes.durationMs).toBeGreaterThanOrEqual(500);
	});
});
