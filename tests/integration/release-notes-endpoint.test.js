'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const request = require('supertest');

function createTempChangelog(entries) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-notes-it-'));
	const file = path.join(dir, 'changelog.json');
	fs.writeFileSync(
		file,
		JSON.stringify({
			version: '0.1.0',
			generatedAt: '2026-09-01T00:00:00.000Z',
			branch: 'master',
			sinceTag: 'v0.1.0',
			sinceDate: null,
			entries,
		}),
	);
	return { dir, file };
}

describe('Release Notes API Integration Tests', () => {
	let savedEnv;
	let tempDir;
	let tempFile;
	let activeService;
	let app;

	beforeAll(() => {
		savedEnv = { ...process.env };
		process.env.WEBHOOK_API_KEY = 'test-key';
		delete process.env.ADMIN_API_KEY;
		delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;

		const created = createTempChangelog([
			{
				type: 'feat',
				scope: 'webhook',
				summary: 'add alert enrichment (#100)',
				breaking: false,
				pr: 100,
				author: 'alice',
				mergedAt: '2026-09-03T00:00:00Z',
				commitSha: 'aaa',
				shortSha: 'aaa',
				issues: [100],
			},
			{
				type: 'fix',
				summary: 'fix webhook 401 (#101)',
				breaking: false,
				pr: 101,
				author: 'bob',
				mergedAt: '2026-09-02T00:00:00Z',
				commitSha: 'bbb',
				shortSha: 'bbb',
				issues: [101],
			},
			{
				type: 'chore',
				summary: 'bump deps (#102)',
				breaking: false,
				pr: 102,
				author: 'carol',
				mergedAt: '2026-08-15T00:00:00Z',
				commitSha: 'ccc',
				shortSha: 'ccc',
				issues: [102],
			},
		]);
		tempDir = created.dir;
		tempFile = created.file;

		const actual = require('../../src/services/releaseNotes/ReleaseNotesService');
		activeService = new actual.ReleaseNotesService({ changelogPath: tempFile });
		jest.doMock('../../src/services/releaseNotes/ReleaseNotesService', () => ({
			...actual,
			releaseNotesService: activeService,
		}));

		app = require('../../app');
		const { getRoutes } = require('../../src/routes');
		app.use('/api', getRoutes(null));
	});

	afterAll(() => {
		if (savedEnv) {
			for (const key of Object.keys(process.env)) {
				if (!(key in savedEnv)) {
					delete process.env[key];
				}
			}
			Object.assign(process.env, savedEnv);
		}
		if (tempDir) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it('returns 401 when GET /api/release-notes lacks an api key', async () => {
		await request(app).get('/api/release-notes').expect(401);
	});

	it('returns summary entries with counts and day buckets', async () => {
		const res = await request(app)
			.get('/api/release-notes')
			.set('x-api-key', 'test-key')
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(res.body.summary.total).toBe(3);
		expect(res.body.summary.entries).toHaveLength(3);
		expect(res.body.summary.entries[0].commitSha).toBe('aaa');
		expect(res.body.summary.counts.feat).toBe(1);
		expect(res.body.summary.counts.fix).toBe(1);
		expect(res.body.summary.counts.chore).toBe(1);
	});

	it('filters by type and limits results', async () => {
		const res = await request(app)
			.get('/api/release-notes?type=feat,fix&limit=1')
			.set('x-api-key', 'test-key')
			.expect(200);

		expect(res.body.summary.total).toBe(1);
		expect(res.body.summary.entries[0].type).toBe('feat');
	});

	it('returns structured error envelopes for invalid limit, type, array type, and since', async () => {
		for (const url of [
			'/api/release-notes?limit=9999',
			'/api/release-notes?limit=10abc',
			'/api/release-notes?type=feat,bogus',
			'/api/release-notes?type=feat&type=fix',
			'/api/release-notes?since=test-1',
		]) {
			const res = await request(app)
				.get(url)
				.set('x-api-key', 'test-key')
				.expect(400);
			expect(res.body).toEqual(expect.objectContaining({
				success: false,
				code: 'INVALID_REQUEST',
				retryable: false,
				requestId: expect.any(String),
				error: expect.any(String),
			}));
		}
	});

	it('filters by since date', async () => {
		const res = await request(app)
			.get('/api/release-notes?since=2026-09-01')
			.set('x-api-key', 'test-key')
			.expect(200);
		expect(res.body.summary.entries).toHaveLength(2);
	});

	it('returns the version snapshot by configured version and date string', async () => {
		const byVersion = await request(app)
			.get('/api/release-notes/0.1.0')
			.set('x-api-key', 'test-key')
			.expect(200);
		expect(byVersion.body.snapshot.version).toBe('0.1.0');
		expect(byVersion.body.snapshot.entries).toHaveLength(3);

		const byDate = await request(app)
			.get('/api/release-notes/2026-09-01')
			.set('x-api-key', 'test-key')
			.expect(200);
		expect(byDate.body.snapshot.entries).toHaveLength(2);
		expect(byDate.body.snapshot.entries[0].commitSha).toBe('aaa');
	});

	it('returns structured 404 error envelope for unknown or permissive-date version identifiers', async () => {
		for (const ver of ['not-a-valid-version', 'test-1', '1']) {
			const res = await request(app)
				.get(`/api/release-notes/${ver}`)
				.set('x-api-key', 'test-key')
				.expect(404);
			expect(res.body).toEqual(expect.objectContaining({
				success: false,
				code: 'NOT_FOUND',
				retryable: false,
				requestId: expect.any(String),
				error: expect.any(String),
			}));
		}
	});

	it('emits ETag and honors If-None-Match on both release-notes endpoints', async () => {
		const listFirst = await request(app)
			.get('/api/release-notes')
			.set('x-api-key', 'test-key')
			.expect(200);
		expect(listFirst.headers.etag).toBeDefined();

		await request(app)
			.get('/api/release-notes')
			.set('x-api-key', 'test-key')
			.set('If-None-Match', listFirst.headers.etag)
			.expect(304);

		const snapFirst = await request(app)
			.get('/api/release-notes/0.1.0')
			.set('x-api-key', 'test-key')
			.expect(200);
		expect(snapFirst.headers.etag).toBeDefined();

		await request(app)
			.get('/api/release-notes/0.1.0')
			.set('x-api-key', 'test-key')
			.set('If-None-Match', snapFirst.headers.etag)
			.expect(304);
	});

	it('fails open with HTTP 200 and reason when changelog.json is missing', async () => {
		const originalPath = activeService.changelogPath;
		activeService.changelogPath = path.join(tempDir, 'does-not-exist.json');
		activeService.clearCache();

		try {
			const res = await request(app)
				.get('/api/release-notes')
				.set('x-api-key', 'test-key')
				.expect(200);
			expect(res.body.success).toBe(true);
			expect(res.body.summary.entries).toEqual([]);
			expect(res.body.summary.reason).toBe('changelog_not_generated');
		} finally {
			activeService.changelogPath = originalPath;
			activeService.clearCache();
		}
	});
});
