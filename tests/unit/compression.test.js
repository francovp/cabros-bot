'use strict';

const express = require('express');
const request = require('supertest');
const {
	DEFAULT_COMPRESSION_OPTIONS,
	isEventStream,
	isSensitiveResponse,
	shouldCompress,
	createCompressionMiddleware,
} = require('../../src/lib/compression');

describe('Response Compression Middleware', () => {
	describe('DEFAULT_COMPRESSION_OPTIONS', () => {
		it('defines threshold of 1024 bytes and level 6', () => {
			expect(DEFAULT_COMPRESSION_OPTIONS.threshold).toBe(1024);
			expect(DEFAULT_COMPRESSION_OPTIONS.level).toBe(6);
		});
	});

	describe('isEventStream', () => {
		it('returns false for null or undefined res or res without getHeader', () => {
			expect(isEventStream(null)).toBe(false);
			expect(isEventStream(undefined)).toBe(false);
			expect(isEventStream({})).toBe(false);
		});

		it('returns false when Content-Type is missing', () => {
			const res = { getHeader: jest.fn().mockReturnValue(undefined) };
			expect(isEventStream(res)).toBe(false);
		});

		it('returns false for non-SSE content types', () => {
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'application/json';
					return undefined;
				}),
			};
			expect(isEventStream(res)).toBe(false);
		});

		it('returns true when Content-Type is text/event-stream', () => {
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'text/event-stream';
					return undefined;
				}),
			};
			expect(isEventStream(res)).toBe(true);
		});

		it('returns true when Content-Type includes text/event-stream with parameters', () => {
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'text/event-stream; charset=utf-8';
					return undefined;
				}),
			};
			expect(isEventStream(res)).toBe(true);
		});

		it('returns true when Content-Type is uppercase TEXT/EVENT-STREAM', () => {
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'TEXT/EVENT-STREAM';
					return undefined;
				}),
			};
			expect(isEventStream(res)).toBe(true);
		});

		it('returns true when Content-Type is provided as an array', () => {
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return ['text/event-stream', 'boundary=something'];
					return undefined;
				}),
			};
			expect(isEventStream(res)).toBe(true);
		});
	});

	describe('shouldCompress', () => {
		it('returns false when response is an event stream', () => {
			const req = { headers: { 'accept-encoding': 'gzip' } };
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'text/event-stream';
					return undefined;
				}),
			};
			expect(shouldCompress(req, res)).toBe(false);
		});

		it('returns false when x-no-compression header is present', () => {
			const req = { headers: { 'x-no-compression': '1' } };
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'application/json';
					return undefined;
				}),
			};
			expect(shouldCompress(req, res)).toBe(false);
		});

		it('returns true for compressible JSON responses when client accepts gzip', () => {
			const req = { headers: { 'accept-encoding': 'gzip' } };
			const res = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'application/json; charset=utf-8';
					return undefined;
				}),
			};
			expect(shouldCompress(req, res)).toBe(true);
		});

		it('returns false for /auth/* routes, Set-Cookie responses, and Cache-Control: no-store responses', () => {
			const jsonRes = {
				getHeader: jest.fn().mockImplementation((h) => (
					h.toLowerCase() === 'content-type' ? 'application/json' : undefined
				)),
			};
			expect(isSensitiveResponse({ path: '/auth/token', headers: {} }, jsonRes)).toBe(true);
			expect(shouldCompress({ path: '/auth/token', headers: { 'accept-encoding': 'gzip' } }, jsonRes)).toBe(false);
			expect(shouldCompress({ originalUrl: '/api/auth/session', headers: { 'accept-encoding': 'gzip' } }, jsonRes)).toBe(false);

			const cookieRes = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'application/json';
					if (h.toLowerCase() === 'set-cookie') return 'sid=abc; HttpOnly';
					return undefined;
				}),
			};
			expect(shouldCompress({ path: '/api/status', headers: { 'accept-encoding': 'gzip' } }, cookieRes)).toBe(false);

			const noStoreRes = {
				getHeader: jest.fn().mockImplementation((h) => {
					if (h.toLowerCase() === 'content-type') return 'application/json';
					if (h.toLowerCase() === 'cache-control') return 'private, no-store';
					return undefined;
				}),
			};
			expect(shouldCompress({ path: '/api/status', headers: { 'accept-encoding': 'gzip' } }, noStoreRes)).toBe(false);
		});
	});

	describe('createCompressionMiddleware', () => {
		it('returns an Express middleware function', () => {
			const middleware = createCompressionMiddleware();
			expect(typeof middleware).toBe('function');
		});

		it('allows custom threshold and level overrides', () => {
			const middleware = createCompressionMiddleware({ threshold: 2048, level: 9 });
			expect(typeof middleware).toBe('function');
		});

		it('selectively compresses >1KB JSON while skipping <1KB JSON, binary, auth, no-store, Set-Cookie, and SSE', async () => {
			const testApp = express();
			testApp.use(createCompressionMiddleware());

			const largePayload = { data: 'x'.repeat(2048) };
			testApp.get('/large-json', (req, res) => res.json(largePayload));
			testApp.get('/small-json', (req, res) => res.json({ ok: true }));
			testApp.get('/binary', (req, res) => {
				res.set('Content-Type', 'image/png');
				res.send(Buffer.alloc(2048, 0x42));
			});
			testApp.get('/auth/login', (req, res) => res.json({ token: 'secret-token', pad: 'x'.repeat(2048) }));
			testApp.get('/no-store', (req, res) => {
				res.set('Cache-Control', 'no-store');
				res.json(largePayload);
			});
			testApp.get('/with-cookie', (req, res) => {
				res.set('Set-Cookie', 'session=xyz; HttpOnly');
				res.json(largePayload);
			});
			testApp.get('/sse', (req, res) => {
				res.setHeader('Content-Type', 'text/event-stream');
				res.write(`data: ${'x'.repeat(2048)}\n\n`);
				res.end();
			});

			const largeRes = await request(testApp).get('/large-json').set('Accept-Encoding', 'gzip');
			expect(largeRes.status).toBe(200);
			expect(largeRes.headers['content-encoding']).toBe('gzip');

			const smallRes = await request(testApp).get('/small-json').set('Accept-Encoding', 'gzip');
			expect(smallRes.status).toBe(200);
			expect(smallRes.headers['content-encoding']).toBeUndefined();

			const binRes = await request(testApp).get('/binary').set('Accept-Encoding', 'gzip');
			expect(binRes.status).toBe(200);
			expect(binRes.headers['content-encoding']).toBeUndefined();

			const authRes = await request(testApp).get('/auth/login').set('Accept-Encoding', 'gzip');
			expect(authRes.status).toBe(200);
			expect(authRes.headers['content-encoding']).toBeUndefined();

			const noStoreRes = await request(testApp).get('/no-store').set('Accept-Encoding', 'gzip');
			expect(noStoreRes.status).toBe(200);
			expect(noStoreRes.headers['content-encoding']).toBeUndefined();

			const cookieRes = await request(testApp).get('/with-cookie').set('Accept-Encoding', 'gzip');
			expect(cookieRes.status).toBe(200);
			expect(cookieRes.headers['content-encoding']).toBeUndefined();

			const sseRes = await request(testApp).get('/sse').set('Accept-Encoding', 'gzip');
			expect(sseRes.status).toBe(200);
			expect(sseRes.headers['content-encoding']).toBeUndefined();
		});
	});
});
