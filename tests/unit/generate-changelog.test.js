'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const SCRIPT_PATH = path.resolve(__dirname, '../../scripts/generate-changelog.mjs');
const SCRIPT_URL = pathToFileURL(SCRIPT_PATH).href;

function runGeneratorModule(fnBody, args = []) {
	const code = `
		import * as mod from ${JSON.stringify(SCRIPT_URL)};
		const input = JSON.parse(process.argv[1]);
		const result = await (${fnBody})(mod, input);
		process.stdout.write(JSON.stringify(result));
	`;
	const out = execFileSync(
		process.execPath,
		['--input-type=module', '-e', code, JSON.stringify(args)],
		{ encoding: 'utf8' },
	);
	return JSON.parse(out);
}

describe('scripts/generate-changelog.mjs', () => {
	let tempRepo;

	afterEach(() => {
		if (tempRepo) {
			fs.rmSync(tempRepo, { recursive: true, force: true });
			tempRepo = null;
		}
	});

	function initTempRepo() {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-gen-'));
		execFileSync('git', ['init', '-b', 'master'], { cwd: dir });
		execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
		execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }));
		return dir;
	}

	it('parses multi-commit git logs without leading newlines on commitSha and handles tagged HEAD', () => {
		tempRepo = initTempRepo();
		fs.writeFileSync(path.join(tempRepo, 'a.txt'), 'a');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'feat(api): first feature (#10)'], { cwd: tempRepo });

		fs.writeFileSync(path.join(tempRepo, 'b.txt'), 'b');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'fix(auth): second fix WEBHOOK_API_KEY=secret123 (#11)'], { cwd: tempRepo });
		execFileSync('git', ['tag', 'v1.2.3'], { cwd: tempRepo });

		const outPath = path.join(tempRepo, 'changelog.json');
		const { payload, failed } = runGeneratorModule(
			'(mod, input) => mod.generateChangelog({}, { cwd: input.cwd, outputPath: input.outPath })',
			{ cwd: tempRepo, outPath },
		);

		expect(failed).toBe(false);
		expect(payload.version).toBe('1.2.3');
		expect(payload.entries).toHaveLength(2);
		for (const entry of payload.entries) {
			expect(entry.commitSha).toMatch(/^[0-9a-f]{40}$/);
			expect(entry.shortSha).toMatch(/^[0-9a-f]{7,}$/);
		}
		expect(payload.entries[0].summary).not.toContain('secret123');
		expect(payload.entries[0].issues).toEqual([11]);
		expect(payload.entries[0].pr).toBe(11);
	});

	it('respects explicit --since without pulling unrelated older entries from existing changelog.json', () => {
		tempRepo = initTempRepo();
		fs.writeFileSync(path.join(tempRepo, 'a.txt'), 'a');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'feat: current commit (#20)'], { cwd: tempRepo });

		const outPath = path.join(tempRepo, 'changelog.json');
		fs.writeFileSync(outPath, JSON.stringify({
			version: '1.2.3',
			entries: [{ commitSha: 'oldsha', summary: 'old entry', mergedAt: '2020-01-01T00:00:00Z' }],
		}));

		const { payload } = runGeneratorModule(
			'(mod, input) => mod.generateChangelog({ since: "2025-01-01", limit: 10 }, { cwd: input.cwd, outputPath: input.outPath })',
			{ cwd: tempRepo, outPath },
		);
		expect(payload.entries.some((e) => e.commitSha === 'oldsha')).toBe(false);
	});

	it('applies --since even when an older reachable tag exists and supports --if-missing', () => {
		tempRepo = initTempRepo();
		const envOld = { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
		const envFeb = { ...process.env, GIT_AUTHOR_DATE: '2026-02-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-02-01T00:00:00Z' };
		const envMar = { ...process.env, GIT_AUTHOR_DATE: '2026-03-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-03-01T00:00:00Z' };

		fs.writeFileSync(path.join(tempRepo, 'a.txt'), 'a');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'chore: initial tag commit (#1)'], { cwd: tempRepo, env: envOld });
		execFileSync('git', ['tag', 'v0.1.0'], { cwd: tempRepo });

		fs.writeFileSync(path.join(tempRepo, 'b.txt'), 'b');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'feat: feb commit (#2)'], { cwd: tempRepo, env: envFeb });

		fs.writeFileSync(path.join(tempRepo, 'c.txt'), 'c');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'feat: mar commit (#3)'], { cwd: tempRepo, env: envMar });

		const outPath = path.join(tempRepo, 'changelog.json');
		const { payload } = runGeneratorModule(
			'(mod, input) => mod.generateChangelog({ since: "2026-02-15T00:00:00Z", limit: 10 }, { cwd: input.cwd, outputPath: input.outPath })',
			{ cwd: tempRepo, outPath },
		);
		expect(payload.entries.map((e) => e.issues)).toEqual([[3]]);

		const skipped = runGeneratorModule(
			'(mod, input) => mod.generateChangelog({ ifMissing: true }, { cwd: input.cwd, outputPath: input.outPath })',
			{ cwd: tempRepo, outPath },
		);
		expect(skipped.skipped).toBe(true);
	});

	it('uses committer timestamp (%cI) as mergedAt so rebased commits honor integration --since windows', () => {
		tempRepo = initTempRepo();
		const envJan = { ...process.env, GIT_AUTHOR_DATE: '2026-01-15T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-15T00:00:00Z' };
		const envRebased = { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-03-01T00:00:00Z' };

		fs.writeFileSync(path.join(tempRepo, 'jan.txt'), 'jan');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'chore: january baseline (#40)'], { cwd: tempRepo, env: envJan });

		fs.writeFileSync(path.join(tempRepo, 'rebased.txt'), 'rebased');
		execFileSync('git', ['add', '.'], { cwd: tempRepo });
		execFileSync('git', ['commit', '-m', 'feat: rebased integration (#41)'], { cwd: tempRepo, env: envRebased });

		const outPath = path.join(tempRepo, 'changelog.json');
		const { payload } = runGeneratorModule(
			'(mod, input) => mod.generateChangelog({ since: "2026-02-01T00:00:00Z", limit: 10 }, { cwd: input.cwd, outputPath: input.outPath })',
			{ cwd: tempRepo, outPath },
		);

		expect(payload.entries).toHaveLength(1);
		expect(payload.entries[0].issues).toEqual([41]);
		expect(Date.parse(payload.entries[0].mergedAt)).toBe(Date.parse('2026-03-01T00:00:00Z'));
	});

	it('fails open with git_enumeration_failed when git directory is invalid', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-nogit-'));
		tempRepo = dir;
		const outPath = path.join(dir, 'changelog.json');
		const { payload, failed } = runGeneratorModule(
			'(mod, input) => mod.generateChangelog({ branch: "nonexistent-branch" }, { cwd: input.cwd, outputPath: input.outPath })',
			{ cwd: dir, outPath },
		);
		expect(failed).toBe(true);
		expect(payload.reason).toBe('git_enumeration_failed');
		expect(payload.entries).toEqual([]);
	});
});
