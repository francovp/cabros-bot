#!/usr/bin/env node
// scripts/generate-changelog.mjs
//
// Build a structured, machine-readable changelog from git log on master
// (or any branch passed via --branch). Output is changelog.json at the
// repository root, with entries classified by Conventional Commits prefix.

import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const OUTPUT_PATH = join(REPO_ROOT, 'changelog.json');

const require = createRequire(import.meta.url);
const { sanitizeReleaseNoteText } = require('../src/services/releaseNotes/ReleaseNotesService');

const VALID_TYPES = new Set([
	'feat', 'fix', 'perf', 'chore', 'docs', 'refactor',
	'test', 'build', 'style', 'ci', 'revert',
]);

export function parseArgs(argv) {
	const args = { branch: 'master', since: null, limit: 200, tag: null, ifMissing: false };
	for (const arg of argv.slice(2)) {
		if (arg.startsWith('--branch=')) args.branch = arg.slice('--branch='.length);
		else if (arg.startsWith('--since=')) args.since = arg.slice('--since='.length);
		else if (arg.startsWith('--limit=')) {
			const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
			if (Number.isInteger(parsed) && parsed > 0) args.limit = parsed;
		}
		else if (arg.startsWith('--tag=')) args.tag = arg.slice('--tag='.length);
		else if (arg === '--if-missing') args.ifMissing = true;
		else if (arg === '--help' || arg === '-h') args.help = true;
	}
	return args;
}

function safeExec(args, cwd = REPO_ROOT) {
	try {
		return execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			maxBuffer: 32 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch (error) {
		return { error: error.message || String(error) };
	}
}

export function readLatestTag(cwd = REPO_ROOT) {
	try {
		const out = execFileSync('git', ['describe', '--tags', '--abbrev=0'],
			{ cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
		return out.trim() || null;
	} catch { return null; }
}

function revParse(ref, cwd = REPO_ROOT) {
	const res = safeExec(['rev-parse', '--verify', '--quiet', ref], cwd);
	return typeof res === 'string' ? res.trim() : null;
}

function refExists(ref, cwd = REPO_ROOT) {
	return Boolean(ref && revParse(ref, cwd));
}

export function resolveGitRef(branch, cwd = REPO_ROOT) {
	if (refExists(branch, cwd)) return branch;
	if (branch && !branch.startsWith('origin/') && refExists(`origin/${branch}`, cwd)) {
		return `origin/${branch}`;
	}
	if (refExists('HEAD', cwd)) return 'HEAD';
	return branch;
}

export function listCommits({ branch, since, limit, tag, explicitTag = false, cwd = REPO_ROOT }) {
	const resolvedRef = resolveGitRef(branch, cwd);
	const rangeArgs = [];
	let effectiveTag = tag;
	if (effectiveTag && !explicitTag) {
		const tagSha = revParse(`${effectiveTag}^{commit}`, cwd);
		const refSha = revParse(resolvedRef, cwd);
		if (tagSha && refSha && tagSha === refSha) {
			effectiveTag = null;
		}
	}

	if (since) rangeArgs.push(`--since=${since}`);
	if (effectiveTag) rangeArgs.push(`${effectiveTag}..${resolvedRef}`);
	else rangeArgs.push(resolvedRef);

	const result = safeExec(['log', '--no-merges',
		'--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e',
		'-n', String(limit), ...rangeArgs], cwd);

	if (typeof result !== 'string') return result;
	if (!result.trim()) return [];

	return result
		.split('\x1e')
		.map(l => l.trim())
		.filter(Boolean)
		.map(line => {
			const [sha, shortSha, author, isoDate, subject] = line.split('\x1f');
			return { sha: (sha || '').trim(), shortSha: (shortSha || '').trim(), author, isoDate, subject };
		});
}

export function classifyEntry(subject) {
	const match = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<bang>!)?: (?<summary>.+)$/i.exec(subject || '');
	if (!match || !match.groups) return { type: 'other', scope: null, summary: subject || '', breaking: false };
	const type = match.groups.type.toLowerCase();
	if (!VALID_TYPES.has(type)) return { type: 'other', scope: null, summary: subject || '', breaking: false };
	return { type, scope: match.groups.scope || null, summary: match.groups.summary.trim(), breaking: Boolean(match.groups.bang) };
}

export function extractIssueNumbers(text) {
	const m = (text || '').match(/#\d+/g) || [];
	return Array.from(new Set(m.map(s => Number.parseInt(s.slice(1), 10))));
}

export function extractPrNumbers(text) {
	const m = (text || '').match(/\(#(\d+)\)/g) || [];
	return Array.from(new Set(m.map(s => Number.parseInt(s.match(/\d+/)[0], 10))));
}

export function sanitizeCommitText(text) {
	if (typeof text !== 'string') return '';
	return sanitizeReleaseNoteText(text);
}

export function buildEntries(commits) {
	return commits.map(commit => {
		const classification = classifyEntry(commit.subject);
		return {
			type: classification.type,
			scope: classification.scope ? sanitizeCommitText(classification.scope) : null,
			summary: sanitizeCommitText(classification.summary),
			breaking: classification.breaking,
			pr: extractPrNumbers(commit.subject)[0] || null,
			author: sanitizeCommitText(commit.author),
			mergedAt: commit.isoDate,
			commitSha: commit.sha,
			shortSha: commit.shortSha,
			issues: extractIssueNumbers(commit.subject),
		};
	});
}

export function mergeWithExisting(entries, { outputPath = OUTPUT_PATH, limit = 200 } = {}) {
	if (!existsSync(outputPath)) return entries.slice(0, limit);
	try {
		const raw = JSON.parse(readFileSync(outputPath, 'utf8'));
		const seen = new Set(entries.map(e => e.commitSha));
		const older = (raw.entries || []).filter(e => e && !seen.has(e.commitSha));
		return [...entries, ...older].slice(0, limit);
	} catch { return entries.slice(0, limit); }
}

function readPackageVersion(cwd = REPO_ROOT) {
	try {
		const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
		return pkg.version || '0.0.0';
	} catch { return '0.0.0'; }
}

export function generateChangelog(options = {}, { cwd = REPO_ROOT, outputPath = OUTPUT_PATH } = {}) {
	const args = { branch: 'master', since: null, limit: 200, tag: null, ifMissing: false, ...options };
	if (args.ifMissing && existsSync(outputPath)) {
		return { payload: null, failed: false, skipped: true };
	}
	const explicitTag = Boolean(options.tag);
	const tag = args.tag || readLatestTag(cwd);
	const commitsOrError = listCommits({
		branch: args.branch,
		since: args.since,
		limit: args.limit,
		tag,
		explicitTag,
		cwd,
	});

	if (commitsOrError && commitsOrError.error) {
		const payload = {
			version: readPackageVersion(cwd),
			generatedAt: new Date().toISOString(),
			branch: args.branch,
			sinceTag: tag,
			sinceDate: args.since,
			entries: [],
			reason: 'git_enumeration_failed',
			error: sanitizeCommitText(commitsOrError.error),
		};
		writeFileSync(outputPath, JSON.stringify(payload, null, 2));
		return { payload, failed: true };
	}

	const entries = buildEntries(commitsOrError);
	const shouldMergeExisting = !args.since && !explicitTag;
	const finalEntries = shouldMergeExisting
		? mergeWithExisting(entries, { outputPath, limit: args.limit })
		: entries.slice(0, args.limit);

	const payload = {
		version: readPackageVersion(cwd),
		generatedAt: new Date().toISOString(),
		branch: args.branch,
		sinceTag: tag,
		sinceDate: args.since,
		entries: finalEntries,
	};

	writeFileSync(outputPath, JSON.stringify(payload, null, 2));
	return { payload, failed: false };
}

function main() {
	const args = parseArgs(process.argv);
	if (args.help) {
		process.stdout.write('Usage: generate-changelog.mjs [--branch=BRANCH] [--since=DATE] [--limit=N] [--tag=TAG]\n');
		return 0;
	}

	const { payload, failed, skipped } = generateChangelog(args);
	if (skipped) {
		return 0;
	}
	if (failed) {
		process.stderr.write(`[generate-changelog] git enumeration failed: ${payload.error}\n`);
		return 0;
	}
	process.stdout.write(`[generate-changelog] wrote ${payload.entries.length} entries to ${OUTPUT_PATH} (branch=${args.branch}, tag=${payload.sinceTag || 'none'})\n`);
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
	process.exit(main());
}
