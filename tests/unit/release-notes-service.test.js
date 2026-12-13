'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
	ReleaseNotesService,
	DEFAULT_LIMIT,
	MAX_LIMIT,
} = require('../../src/services/releaseNotes/ReleaseNotesService');

function createTempChangelog(entries) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-notes-'));
	const file = path.join(dir, 'changelog.json');
	const payload = {
		version: '0.1.0',
		generatedAt: '2026-09-01T00:00:00.000Z',
		branch: 'master',
		sinceTag: 'v0.1.0',
		sinceDate: null,
		entries,
	};
	fs.writeFileSync(file, JSON.stringify(payload, null, 2));
	return { dir, file };
}

describe('ReleaseNotesService', () => {
	let service;
	let tempFile;
	let tempDir;

	afterEach(() => {
		if (tempDir) {
			fs.rmSync(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
	});

	describe('loadChangelog', () => {
		it('returns an empty changelog when the file does not exist', () => {
			const fakePath = path.join(os.tmpdir(), `nonexistent-${Date.now()}.json`);
			service = new ReleaseNotesService({ changelogPath: fakePath });
			const changelog = service.loadChangelog();
			expect(changelog.entries).toEqual([]);
			expect(changelog.reason).toBe('changelog_not_generated');
		});

		it('parses a valid changelog file', () => {
			const created = createTempChangelog([
				{
					type: 'feat',
					scope: 'webhook',
					summary: 'add alert enrichment (#100)',
					breaking: false,
					pr: 100,
					author: 'a',
					mergedAt: '2026-09-01T00:00:00Z',
					commitSha: 'abc',
					shortSha: 'abc123',
					issues: [100],
				},
			]);
			tempDir = created.dir;
			tempFile = created.file;
			service = new ReleaseNotesService({ changelogPath: tempFile });
			const changelog = service.loadChangelog();
			expect(changelog.entries).toHaveLength(1);
			expect(changelog.entries[0].type).toBe('feat');
			expect(changelog.version).toBe('0.1.0');
		});

		it('redacts webhook URLs, API keys, env-style secrets, and tokens from changelog entries', () => {
			const created = createTempChangelog([
				{
					type: 'fix',
					scope: 'https://hooks.example.com/hook',
					summary: 'rotate WEBHOOK_API_KEY=supersecret123 BOT_TOKEN=123456789:ABCdefGHIjklMNOpqrsTUVwxyz1234567890 and redis://user:pass@redis.internal:6379 Bearer tok_12345',
					author: 'alice',
					mergedAt: '2026-09-01T00:00:00Z',
					commitSha: 'sec1',
				},
			]);
			tempDir = created.dir;
			service = new ReleaseNotesService({ changelogPath: created.file });
			const changelog = service.loadChangelog();
			expect(changelog.entries[0].scope).toBe('[REDACTED_URL]');
			expect(changelog.entries[0].summary).not.toContain('supersecret123');
			expect(changelog.entries[0].summary).not.toContain('ABCdefGHIjklMNOpqrsTUVwxyz1234567890');
			expect(changelog.entries[0].summary).not.toContain('user:pass@redis.internal');
			expect(changelog.entries[0].summary).not.toContain('tok_12345');
			expect(changelog.entries[0].summary).toContain('Bearer [REDACTED]');
		});

		it('returns malformed payload when entries is missing and ignores malformed entry items', () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-notes-'));
			const file = path.join(dir, 'changelog.json');
			fs.writeFileSync(file, JSON.stringify({ version: '1.0.0' }));
			tempDir = dir;
			service = new ReleaseNotesService({ changelogPath: file });
			const changelog = service.loadChangelog();
			expect(changelog.entries).toEqual([]);
			expect(changelog.reason).toBe('changelog_malformed');

			fs.writeFileSync(
				file,
				JSON.stringify({
					version: '1.0.0',
					entries: [null, 'bad-entry', { type: 123, summary: 'valid', mergedAt: 'not-a-date' }],
				}),
			);
			const sanitized = service.loadChangelog();
			expect(sanitized.entries).toHaveLength(1);
			expect(sanitized.entries[0].type).toBe('other');
			const summary = service.getSummary({ limit: 5 });
			expect(summary.total).toBe(1);
			expect(summary.days).toEqual({});
		});

		it('returns changelog_parse_failed when JSON is invalid', () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-notes-'));
			const file = path.join(dir, 'changelog.json');
			fs.writeFileSync(file, '{invalid json');
			tempDir = dir;
			service = new ReleaseNotesService({ changelogPath: file, logger: { warn: jest.fn() } });
			const changelog = service.loadChangelog();
			expect(changelog.entries).toEqual([]);
			expect(changelog.reason).toBe('changelog_parse_failed');
		});

		it('returns changelog_read_failed when path is a directory', () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-notes-'));
			tempDir = dir;
			service = new ReleaseNotesService({ changelogPath: dir, logger: { warn: jest.fn() } });
			const changelog = service.loadChangelog();
			expect(changelog.entries).toEqual([]);
			expect(changelog.reason).toBe('changelog_read_failed');
		});
	});

	describe('loadChangelogCached', () => {
		it('invalidates cache when file mtime/size changes and on clearCache', () => {
			const created = createTempChangelog([
				{ type: 'feat', summary: 'first', mergedAt: '2026-09-01T00:00:00Z', commitSha: '1' },
			]);
			tempDir = created.dir;
			tempFile = created.file;
			service = new ReleaseNotesService({ changelogPath: tempFile });

			expect(service.loadChangelogCached().entries).toHaveLength(1);

			fs.writeFileSync(
				tempFile,
				JSON.stringify({
					version: '0.1.0',
					entries: [
						{ type: 'feat', summary: 'first', mergedAt: '2026-09-01T00:00:00Z', commitSha: '1' },
						{ type: 'fix', summary: 'second', mergedAt: '2026-09-02T00:00:00Z', commitSha: '2' },
					],
				}),
			);

			expect(service.loadChangelogCached().entries).toHaveLength(2);
			service.clearCache();
			expect(service._cached).toBeNull();
		});

		it('returns cloned entry arrays so external mutation does not corrupt cache', () => {
			const created = createTempChangelog([
				{ type: 'feat', summary: 'first', mergedAt: '2026-09-01T00:00:00Z', commitSha: '1', issues: [10] },
			]);
			tempDir = created.dir;
			service = new ReleaseNotesService({ changelogPath: created.file });

			const snap1 = service.getVersion('0.1.0');
			snap1.entries[0].issues.push(999);
			snap1.entries.pop();

			const snap2 = service.getVersion('0.1.0');
			expect(snap2.entries).toHaveLength(1);
			expect(snap2.entries[0].issues).toEqual([10]);
		});
	});

	describe('parseLimit', () => {
		beforeEach(() => {
			service = new ReleaseNotesService({ changelogPath: '/dev/null' });
		});

		it('returns the default when undefined', () => {
			expect(service.parseLimit(undefined)).toBe(DEFAULT_LIMIT);
		});

		it('accepts integers in range', () => {
			expect(service.parseLimit('10')).toBe(10);
			expect(service.parseLimit('1')).toBe(1);
			expect(service.parseLimit(String(MAX_LIMIT))).toBe(MAX_LIMIT);
		});

		it('rejects out-of-range, partial-numeric, decimal, and array values', () => {
			expect(service.parseLimit('0')).toBeNull();
			expect(service.parseLimit('-1')).toBeNull();
			expect(service.parseLimit(String(MAX_LIMIT + 1))).toBeNull();
			expect(service.parseLimit('abc')).toBeNull();
			expect(service.parseLimit('10abc')).toBeNull();
			expect(service.parseLimit('10.5')).toBeNull();
			expect(service.parseLimit(['10', '20'])).toBeNull();
		});
	});

	describe('parseTypes', () => {
		beforeEach(() => {
			service = new ReleaseNotesService({ changelogPath: '/dev/null' });
		});

		it('returns undefined when not provided', () => {
			expect(service.parseTypes(undefined)).toBeUndefined();
		});

		it('splits comma-separated values', () => {
			expect(service.parseTypes('feat,fix,perf')).toEqual(['feat', 'fix', 'perf']);
		});

		it('lowercases values', () => {
			expect(service.parseTypes('FEAT,Fix')).toEqual(['feat', 'fix']);
		});

		it('rejects invalid types and array inputs', () => {
			expect(service.parseTypes('feat,bogus').error).toMatch(/Invalid changelog type/);
			expect(service.parseTypes(['feat', 'fix']).error).toMatch(/Invalid changelog type/);
		});
	});

	describe('parseSince', () => {
		beforeEach(() => {
			service = new ReleaseNotesService({ changelogPath: '/dev/null' });
		});

		it('returns undefined when not provided', () => {
			expect(service.parseSince(undefined)).toBeUndefined();
		});

		it('accepts strict ISO-8601 and YYYY-MM-DD strings', () => {
			expect(service.parseSince('2026-09-01T00:00:00Z')).toBe('2026-09-01T00:00:00.000Z');
			expect(service.parseSince('2026-09-01')).toBe('2026-09-01T00:00:00.000Z');
		});

		it('rejects non-ISO strings and invalid calendar dates', () => {
			expect(service.parseSince('not a date').error).toMatch(/Invalid since/);
			expect(service.parseSince('').error).toMatch(/Invalid since/);
			expect(service.parseSince('test-1').error).toMatch(/Invalid since/);
			expect(service.parseSince('1').error).toMatch(/Invalid since/);
			expect(service.parseSince('2026-02-31').error).toMatch(/Invalid since/);
		});
	});

	describe('listEntries', () => {
		beforeEach(() => {
			const created = createTempChangelog([
				{
					type: 'feat',
					summary: 'add A',
					mergedAt: '2026-09-03T00:00:00Z',
					commitSha: 'a',
				},
				{
					type: 'fix',
					summary: 'fix B',
					mergedAt: '2026-09-02T00:00:00Z',
					commitSha: 'b',
				},
				{
					type: 'feat',
					summary: 'add C',
					mergedAt: '2026-09-01T00:00:00Z',
					commitSha: 'c',
				},
			]);
			tempDir = created.dir;
			tempFile = created.file;
			service = new ReleaseNotesService({ changelogPath: tempFile });
		});

		it('sorts newest first', () => {
			const entries = service.listEntries({ limit: 5 });
			expect(entries.map((e) => e.commitSha)).toEqual(['a', 'b', 'c']);
		});

		it('filters by type', () => {
			const entries = service.listEntries({ limit: 5, types: ['feat'] });
			expect(entries.every((e) => e.type === 'feat')).toBe(true);
			expect(entries).toHaveLength(2);
		});

		it('filters by since date', () => {
			const entries = service.listEntries({
				limit: 5,
				since: '2026-09-02T00:00:00Z',
			});
			expect(entries).toHaveLength(2);
		});

		it('caps by limit', () => {
			const entries = service.listEntries({ limit: 1 });
			expect(entries).toHaveLength(1);
			expect(entries[0].commitSha).toBe('a');
		});
	});

	describe('getSummary', () => {
		beforeEach(() => {
			const created = createTempChangelog([
				{
					type: 'feat',
					summary: 'add A',
					mergedAt: '2026-09-03T00:00:00Z',
					commitSha: 'a',
				},
				{
					type: 'fix',
					summary: 'fix B',
					mergedAt: '2026-09-02T00:00:00Z',
					commitSha: 'b',
				},
			]);
			tempDir = created.dir;
			tempFile = created.file;
			service = new ReleaseNotesService({ changelogPath: tempFile });
		});

		it('returns counts and day buckets', () => {
			const summary = service.getSummary({ limit: 5 });
			expect(summary.total).toBe(2);
			expect(summary.counts).toEqual({ feat: 1, fix: 1 });
			expect(summary.days).toEqual({
				'2026-09-03': 1,
				'2026-09-02': 1,
			});
			expect(summary.entries).toHaveLength(2);
		});
	});

	describe('getVersion', () => {
		beforeEach(() => {
			const created = createTempChangelog([
				{
					type: 'feat',
					summary: 'add B',
					mergedAt: '2026-08-15T00:00:00Z',
					commitSha: 'b',
				},
				{
					type: 'feat',
					summary: 'add A',
					mergedAt: '2026-09-03T00:00:00Z',
					commitSha: 'a',
				},
			]);
			tempDir = created.dir;
			tempFile = created.file;
			service = new ReleaseNotesService({ changelogPath: tempFile });
		});

		it('returns the full snapshot sorted newest-first for the configured version', () => {
			const snapshot = service.getVersion('0.1.0');
			expect(snapshot).not.toBeNull();
			expect(snapshot.version).toBe('0.1.0');
			expect(snapshot.entries.map((e) => e.commitSha)).toEqual(['a', 'b']);
		});

		it('returns entries merged on or after a date version', () => {
			const snapshot = service.getVersion('2026-09-01');
			expect(snapshot.entries).toHaveLength(1);
			expect(snapshot.entries[0].commitSha).toBe('a');
		});

		it('returns null for invalid identifiers and permissive V8 date strings', () => {
			expect(service.getVersion('not a date and not the version')).toBeNull();
			expect(service.getVersion('test-1')).toBeNull();
			expect(service.getVersion('1')).toBeNull();
			expect(service.getVersion('2026-02-31')).toBeNull();
		});

		it('returns null for 0.0.0 when changelog.json has not been generated', () => {
			const missingService = new ReleaseNotesService({
				changelogPath: path.join(os.tmpdir(), `missing-${Date.now()}.json`),
			});
			expect(missingService.getVersion('0.0.0')).toBeNull();
		});
	});
});
