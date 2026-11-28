'use strict';

const express = require('express');
const request = require('supertest');
const conditionalGet = require('../../src/lib/conditionalGet');

function buildApp(handler) {
	const app = express();
	app.get('/probe', conditionalGet.withConditionalGet(handler));
	return app;
}

describe('conditionalGet middleware', () => {
	beforeEach(() => {
		conditionalGet.resetForTesting();
		delete process.env.ENABLE_HTTP_CONDITIONAL_GET;
	});

	afterEach(() => {
		conditionalGet.resetForTesting();
		delete process.env.ENABLE_HTTP_CONDITIONAL_GET;
	});

	it('emits ETag and Cache-Control on a 200 response when enabled', async () => {
		const app = buildApp((req, res) => res.json({ value: 1 }));
		const response = await request(app).get('/probe');

		expect(response.status).toBe(200);
		expect(response.headers.etag).toMatch(/^W\/"[A-Za-z0-9+/=]+"$/);
		expect(response.headers['cache-control']).toBe('private, max-age=0, must-revalidate');
		expect(response.body).toEqual({ value: 1 });
	});

	it('returns 304 with empty body when If-None-Match matches the ETag', async () => {
		const app = buildApp((req, res) => res.json({ value: 1 }));

		const first = await request(app).get('/probe');
		expect(first.status).toBe(200);
		const etag = first.headers.etag;

		const second = await request(app).get('/probe').set('If-None-Match', etag);
		expect(second.status).toBe(304);
		expect(second.body).toEqual({});
		expect(second.headers.etag).toBe(etag);
		expect(second.headers['x-conditional-get']).toBe('hit');
	});

	it('accepts weak-validator-prefixed ETag values in If-None-Match', async () => {
		const app = buildApp((req, res) => res.json({ value: 1 }));

		const first = await request(app).get('/probe');
		const etag = first.headers.etag.replace(/^W\//, '');

		const second = await request(app).get('/probe').set('If-None-Match', etag);
		expect(second.status).toBe(304);
	});

	it('returns 200 with a new body when If-None-Match does not match', async () => {
		const app = buildApp((req, res) => res.json({ value: 1 }));

		const second = await request(app)
			.get('/probe')
			.set('If-None-Match', 'W/"definitely-not-matching"');
		expect(second.status).toBe(200);
		expect(second.body).toEqual({ value: 1 });
		expect(second.headers['x-conditional-get']).toBe('miss');
	});

	it('preserves native Express ETag behavior globally when gate flag is disabled', async () => {
		process.env.ENABLE_HTTP_CONDITIONAL_GET = 'false';
		const app = express();
		app.get('/probe', conditionalGet.withConditionalGet((req, res) => res.json({ value: 1 })));
		app.get('/unwrapped', (req, res) => res.json({ ok: true }));

		const first = await request(app).get('/probe');
		expect(first.status).toBe(200);
		expect(conditionalGet.isEnabled()).toBe(false);
		expect(app.get('etag')).toBe('weak');
		// Native Express ETag is preserved, while middleware headers are absent.
		expect(first.headers.etag).toBeDefined();
		expect(first.headers['x-conditional-get']).toBeUndefined();
		expect(first.headers['cache-control']).toBeUndefined();

		const second = await request(app)
			.get('/probe')
			.set('If-None-Match', first.headers.etag);
		expect(second.status).toBe(304);

		// Unwrapped routes continue using Express's default weak ETag untouched.
		const unwrapped = await request(app).get('/unwrapped');
		expect(unwrapped.status).toBe(200);
		expect(unwrapped.headers.etag).toBeDefined();
	});

	it('honors Remote Config toggling ENABLE_HTTP_CONDITIONAL_GET dynamically', async () => {
		const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');
		const savedRc = process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		try {
			const app = buildApp((req, res) => res.json({ value: 1 }));
			remoteConfigService._setRemoteOverridesForTesting({ ENABLE_HTTP_CONDITIONAL_GET: true }, Date.now());
			const enabledRes = await request(app).get('/probe');
			expect(enabledRes.headers['x-conditional-get']).toBe('miss');
			expect(app.get('etag')).toBe('weak');

			remoteConfigService._setRemoteOverridesForTesting({ ENABLE_HTTP_CONDITIONAL_GET: false }, Date.now());
			const disabledRes = await request(app).get('/probe');
			expect(disabledRes.status).toBe(200);
			expect(disabledRes.headers['x-conditional-get']).toBeUndefined();
			expect(disabledRes.headers.etag).toBeDefined();
		} finally {
			remoteConfigService._resetForTesting();
			if (savedRc === undefined) delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
			else process.env.ENABLE_FIREBASE_REMOTE_CONFIG = savedRc;
		}
	});

	it('treats `*` as a match for If-None-Match', async () => {
		const app = buildApp((req, res) => res.json({ value: 1 }));

		const first = await request(app).get('/probe');
		expect(first.status).toBe(200);

		const second = await request(app).get('/probe').set('If-None-Match', '*');
		expect(second.status).toBe(304);
	});

	it('does not wrap POST handlers', async () => {
		const app = express();
		app.post('/probe', conditionalGet.withConditionalGet((req, res) => res.json({ ok: true })));

		const response = await request(app).post('/probe').send({});
		expect(response.status).toBe(200);
		expect(response.headers['x-conditional-get']).toBeUndefined();
		expect(response.headers['cache-control']).toBeUndefined();
	});

	it('supports trackStats: false without mutating hit/miss counters', async () => {
		const app = express();
		app.get('/probe', conditionalGet.withConditionalGet((req, res) => res.json({ value: 1 }), { trackStats: false }));

		const first = await request(app).get('/probe');
		expect(first.status).toBe(200);
		expect(first.headers['x-conditional-get']).toBe('miss');

		const second = await request(app).get('/probe').set('If-None-Match', first.headers.etag);
		expect(second.status).toBe(304);
		expect(second.headers['x-conditional-get']).toBe('hit');

		const stats = conditionalGet.snapshotStats();
		expect(stats.etagHits).toBe(0);
		expect(stats.etagMisses).toBe(0);
		expect(stats.shortCircuitedResponses).toBe(0);
		expect(stats.bodyBytesSaved).toBe(0);
	});

	it('records hit and miss counters in snapshotStats', async () => {
		const app = buildApp((req, res) => res.json({ value: 1 }));

		const first = await request(app).get('/probe');
		await request(app).get('/probe').set('If-None-Match', first.headers.etag);
		await request(app).get('/probe');

		const stats = conditionalGet.snapshotStats();
		expect(stats.enabled).toBe(true);
		expect(stats.etagHits).toBe(1);
		expect(stats.etagMisses).toBeGreaterThanOrEqual(1);
		expect(stats.shortCircuitedResponses).toBe(1);
		expect(stats.bodyBytesSaved).toBeGreaterThan(0);
	});

	it('etagFor derives a stable ETag from version metadata', () => {
		const first = conditionalGet.etagFor({ updatedAt: '2026-01-01T00:00:00Z', count: 5, version: 2 });
		const second = conditionalGet.etagFor({ updatedAt: '2026-01-01T00:00:00Z', count: 5, version: 2 });
		const different = conditionalGet.etagFor({ updatedAt: '2026-01-01T00:00:00Z', count: 6, version: 2 });

		expect(first).toBe(second);
		expect(first).not.toBe(different);
	});

	it('etagFor returns null for missing updatedAt', () => {
		expect(conditionalGet.etagFor({ count: 5, version: 2 })).toBeNull();
		expect(conditionalGet.etagFor({})).toBeNull();
	});

	it('buildCacheControl emits a default must-revalidate header', () => {
		expect(conditionalGet.buildCacheControl()).toBe('private, max-age=0, must-revalidate');
		expect(conditionalGet.buildCacheControl({ maxAge: 30 })).toBe(
			'private, max-age=30, must-revalidate',
		);
		expect(conditionalGet.buildCacheControl({ maxAge: 30, mustRevalidate: false })).toBe(
			'private, max-age=30',
		);
	});

	it('parseIfNoneMatch splits, trims, and filters empty tokens', () => {
		expect(conditionalGet.parseIfNoneMatch(' W/"a" , , W/"b" ,')).toEqual(['W/"a"', 'W/"b"']);
		expect(conditionalGet.parseIfNoneMatch('')).toEqual([]);
		expect(conditionalGet.parseIfNoneMatch(undefined)).toEqual([]);
	});

	it('ifNoneMatchMatches handles wildcards, exact matches, and weak-validator stripping', () => {
		expect(conditionalGet.ifNoneMatchMatches('*', 'W/"abc"')).toBe(true);
		expect(conditionalGet.ifNoneMatchMatches('W/"abc"', 'W/"abc"')).toBe(true);
		expect(conditionalGet.ifNoneMatchMatches('"abc"', 'W/"abc"')).toBe(true);
		expect(conditionalGet.ifNoneMatchMatches('W/"xyz"', 'W/"abc"')).toBe(false);
		expect(conditionalGet.ifNoneMatchMatches('', 'W/"abc"')).toBe(false);
		expect(conditionalGet.ifNoneMatchMatches(null, 'W/"abc"')).toBe(false);
	});

	it('preserves a handler-set ETag (e.g. optimistic-concurrency) and still emits Cache-Control', async () => {
		const app = buildApp((req, res) => {
			res.setHeader('ETag', '"42"');
			res.json({ value: 1 });
		});

		const response = await request(app).get('/probe');
		expect(response.status).toBe(200);
		expect(response.headers.etag).toBe('"42"');
		expect(response.headers['cache-control']).toBe('private, max-age=0, must-revalidate');
		expect(response.headers['x-conditional-get']).toBe('pass-through');
	});

	it('forwards rejected promises and sync errors to next(error) on bypass and enabled paths', async () => {
		const boom = new Error('boom');
		const app = express();
		app.get('/disabled', conditionalGet.withConditionalGet(async () => {
			throw boom;
		}));
		app.post('/non-get', conditionalGet.withConditionalGet(async () => {
			throw boom;
		}));
		app.use((err, req, res, _next) => {
			res.status(500).json({ error: err.message });
		});

		process.env.ENABLE_HTTP_CONDITIONAL_GET = 'false';
		const disabledRes = await request(app).get('/disabled');
		expect(disabledRes.status).toBe(500);
		expect(disabledRes.body).toEqual({ error: 'boom' });

		delete process.env.ENABLE_HTTP_CONDITIONAL_GET;
		const postRes = await request(app).post('/non-get');
		expect(postRes.status).toBe(500);
		expect(postRes.body).toEqual({ error: 'boom' });
	});

	it('skips ETag evaluation when res.statusCode is set directly to non-2xx or request timed out', async () => {
		const app = express();
		app.get('/direct-404', conditionalGet.withConditionalGet((req, res) => {
			res.statusCode = 404;
			res.json({ error: 'missing' });
		}));
		app.get('/timed-out', conditionalGet.withConditionalGet((req, res) => {
			req.requestDeadlineExceeded = true;
			res.status(200).json({ ok: true });
		}));

		const notFoundRes = await request(app).get('/direct-404');
		expect(notFoundRes.status).toBe(404);
		expect(notFoundRes.headers['x-conditional-get']).toBeUndefined();

		const timedOutRes = await request(app).get('/timed-out');
		expect(timedOutRes.status).toBe(200);
		expect(timedOutRes.headers['x-conditional-get']).toBeUndefined();
		expect(conditionalGet.snapshotStats().etagMisses).toBe(0);
	});

	it('checks UTF-8 byte length against MAX_ETAG_BODY_BYTES and clears Content-Type on 304', async () => {
		const app = express();
		// 60,000 2-byte UTF-8 chars = 60,000 JS chars (< 100 KB) but 120,000 UTF-8 bytes (> 100 KB).
		const largeUtf8 = 'é'.repeat(60000);
		app.get('/large-utf8', conditionalGet.withConditionalGet((req, res) => {
			res.type('text/plain').send(largeUtf8);
		}));
		app.get('/csv-export', conditionalGet.withConditionalGet((req, res) => {
			res.type('text/csv').send('col1,col2\n1,2\n');
		}));

		const largeRes = await request(app).get('/large-utf8');
		expect(largeRes.status).toBe(200);
		expect(largeRes.headers['x-conditional-get']).toBeUndefined();

		const firstCsv = await request(app).get('/csv-export');
		expect(firstCsv.status).toBe(200);
		const secondCsv = await request(app)
			.get('/csv-export')
			.set('If-None-Match', firstCsv.headers.etag);
		expect(secondCsv.status).toBe(304);
		expect(secondCsv.headers['content-type']).toBeUndefined();
	});
});
