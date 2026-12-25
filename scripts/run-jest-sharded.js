'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_SHARDS = 4;
const MIN_SHARDS = 1;
const MAX_SHARDS = 32;

const PASSTHROUGH_FLAGS = new Set([
	'--watch',
	'--watchAll',
	'--shard',
	'--listTests',
	'--version',
	'-v',
	'--help',
	'-h',
	'--testNamePattern',
	'-t',
	'--testPathPatterns',
	'--testPathPattern',
	'--runTestsByPath',
	'--findRelatedTests',
	'--changedSince',
	'--onlyChanged',
	'-o',
	'--lastCommit',
	'--selectProjects',
	'--json',
	'--outputFile',
	'--coverage',
	'--coverageDirectory',
]);

function parseShardCount(rawValue, fallback = DEFAULT_SHARDS) {
	if (rawValue === undefined || rawValue === null || rawValue === '') {
		return fallback;
	}
	const parsed = Number(rawValue);
	if (!Number.isInteger(parsed) || parsed < MIN_SHARDS || parsed > MAX_SHARDS) {
		throw new Error(
			`Invalid shard count "${rawValue}". Expected an integer between ${MIN_SHARDS} and ${MAX_SHARDS}.`,
		);
	}
	return parsed;
}

function parseArgs(argv, env = process.env) {
	const jestArgs = [];
	let shards = parseShardCount(env.JEST_SHARDS, DEFAULT_SHARDS);
	let detectOpenHandles = false;
	let logHeapUsage = true;
	let jsonReportPath = null;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--') {
			continue;
		}
		if (arg.startsWith('--shards=')) {
			shards = parseShardCount(arg.slice('--shards='.length));
			continue;
		}
		if (arg === '--shards') {
			shards = parseShardCount(argv[i + 1]);
			i += 1;
			continue;
		}
		if (arg === '--detectOpenHandles') {
			detectOpenHandles = true;
			continue;
		}
		if (arg === '--no-detectOpenHandles') {
			detectOpenHandles = false;
			continue;
		}
		if (arg === '--no-logHeapUsage') {
			logHeapUsage = false;
			continue;
		}
		if (arg === '--logHeapUsage') {
			logHeapUsage = true;
			continue;
		}
		if (arg.startsWith('--json-report=')) {
			jsonReportPath = arg.slice('--json-report='.length) || null;
			continue;
		}
		if (arg === '--json-report') {
			jsonReportPath = argv[i + 1] || null;
			i += 1;
			continue;
		}
		jestArgs.push(arg);
	}

	return {
		shards,
		detectOpenHandles,
		logHeapUsage,
		jsonReportPath,
		jestArgs,
	};
}

function shouldRunSharded(jestArgs) {
	if (!Array.isArray(jestArgs) || jestArgs.length === 0) {
		return true;
	}
	for (const arg of jestArgs) {
		const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
		if (PASSTHROUGH_FLAGS.has(flagName)) {
			return false;
		}
		if (!arg.startsWith('-')) {
			// Positional test path / pattern filter.
			return false;
		}
	}
	return true;
}

function extractPeakHeapMb(output) {
	if (typeof output !== 'string' || output.length === 0) {
		return null;
	}
	let peak = null;
	const regex = /\((\d+)\s+MB heap size\)/g;
	let match;
	while ((match = regex.exec(output)) !== null) {
		const value = Number(match[1]);
		if (Number.isFinite(value) && (peak === null || value > peak)) {
			peak = value;
		}
	}
	return peak;
}

function extractHeapSamples(output) {
	if (typeof output !== 'string' || output.length === 0) {
		return { firstMb: null, lastMb: null, peakMb: null };
	}
	let firstMb = null;
	let lastMb = null;
	let peakMb = null;
	const regex = /\((\d+)\s+MB heap size\)/g;
	let match;
	while ((match = regex.exec(output)) !== null) {
		const value = Number(match[1]);
		if (!Number.isFinite(value)) continue;
		if (firstMb === null) firstMb = value;
		lastMb = value;
		if (peakMb === null || value > peakMb) peakMb = value;
	}
	return { firstMb, lastMb, peakMb };
}

function verifyShardCoverage(expectedTests, shardTestLists) {
	const expectedSet = new Set(expectedTests);
	const seenCounts = new Map();

	for (const list of shardTestLists) {
		for (const file of list) {
			seenCounts.set(file, (seenCounts.get(file) || 0) + 1);
		}
	}

	const missing = [];
	for (const file of expectedSet) {
		if (!seenCounts.has(file)) {
			missing.push(file);
		}
	}

	const duplicates = [];
	for (const [file, count] of seenCounts.entries()) {
		if (count > 1) {
			duplicates.push({ file, count });
		}
	}

	const unexpected = [];
	for (const file of seenCounts.keys()) {
		if (!expectedSet.has(file)) {
			unexpected.push(file);
		}
	}

	return {
		ok: missing.length === 0 && duplicates.length === 0 && unexpected.length === 0,
		expectedCount: expectedSet.size,
		executedUniqueCount: seenCounts.size,
		missing: missing.sort(),
		duplicates: duplicates.sort((a, b) => a.file.localeCompare(b.file)),
		unexpected: unexpected.sort(),
	};
}

function getGitRevision(cwd) {
	const result = spawnSync('git', ['rev-parse', 'HEAD'], {
		cwd,
		encoding: 'utf8',
	});
	if (result.status === 0 && result.stdout) {
		return result.stdout.trim();
	}
	return 'unknown';
}

function resolveJestBin(cwd) {
	const localBin = path.join(cwd, 'node_modules', 'jest', 'bin', 'jest.js');
	if (fs.existsSync(localBin)) {
		return localBin;
	}
	return null;
}

function formatSummary(summary) {
	const lines = [
		'',
		'=== Sharded Jest Summary ===',
		`Revision: ${summary.revision}`,
		`Node: ${summary.nodeVersion}`,
		`Shards: ${summary.shards} (detectOpenHandles=${summary.detectOpenHandles})`,
		`Suites: ${summary.totalPassedSuites}/${summary.totalSuites} passed, ${summary.totalFailedSuites} failed, ${summary.totalPendingSuites} pending`,
		`Tests: ${summary.totalPassedTests}/${summary.totalTests} passed, ${summary.totalFailedTests} failed, ${summary.totalPendingTests} pending`,
		`Peak heap: ${summary.overallPeakHeapMb !== null ? `${summary.overallPeakHeapMb} MB` : 'n/a'}`,
		`Total duration: ${(summary.totalDurationMs / 1000).toFixed(1)} s`,
		`Inventory coverage: ${summary.coverage.ok ? 'OK' : 'MISMATCH'} (${summary.coverage.executedUniqueCount}/${summary.coverage.expectedCount} unique, ${summary.coverage.missing.length} missing, ${summary.coverage.duplicates.length} duplicate, ${summary.coverage.unexpected.length} unexpected)`,
	];

	for (const shard of summary.shardResults) {
		const peak = shard.peakHeapMb !== null ? `${shard.peakHeapMb}MB` : 'n/a';
		const first = shard.firstHeapMb !== null ? `${shard.firstHeapMb}MB` : 'n/a';
		const last = shard.lastHeapMb !== null ? `${shard.lastHeapMb}MB` : 'n/a';
		lines.push(
			`  shard ${shard.index}/${summary.shards}: exit=${shard.exitCode}${shard.signal ? `(${shard.signal})` : ''} time=${(shard.durationMs / 1000).toFixed(1)}s suites=${shard.passedSuites}/${shard.totalSuites} tests=${shard.passedTests}/${shard.totalTests} heap=${first}->${last} peak=${peak}${shard.openHandleWarning ? ' [open-handles]' : ''}`,
		);
	}

	if (!summary.coverage.ok) {
		if (summary.coverage.missing.length > 0) {
			lines.push(`Missing test files (${summary.coverage.missing.length}): ${summary.coverage.missing.slice(0, 10).join(', ')}`);
		}
		if (summary.coverage.duplicates.length > 0) {
			lines.push(`Duplicate test files (${summary.coverage.duplicates.length}): ${summary.coverage.duplicates.slice(0, 10).map((d) => `${d.file} (x${d.count})`).join(', ')}`);
		}
		if (summary.coverage.unexpected.length > 0) {
			lines.push(`Unexpected test files (${summary.coverage.unexpected.length}): ${summary.coverage.unexpected.slice(0, 10).join(', ')}`);
		}
	}

	return lines.join('\n');
}

function run(argv = process.argv.slice(2)) {
	const cwd = process.cwd();
	const options = parseArgs(argv);
	const jestBin = resolveJestBin(cwd);
	if (!jestBin) {
		console.error('Could not locate local Jest binary at node_modules/jest/bin/jest.js');
		return 1;
	}

	if (!shouldRunSharded(options.jestArgs)) {
		const passthroughArgs = [];
		if (options.detectOpenHandles) {
			passthroughArgs.push('--detectOpenHandles');
		}
		passthroughArgs.push(...options.jestArgs);
		const result = spawnSync(process.execPath, [jestBin, ...passthroughArgs], {
			cwd,
			stdio: 'inherit',
		});
		return result.status === null ? 1 : result.status;
	}

	const listResult = spawnSync(process.execPath, [jestBin, '--listTests', ...options.jestArgs], {
		cwd,
		encoding: 'utf8',
		maxBuffer: 50 * 1024 * 1024,
	});
	if (listResult.status !== 0) {
		process.stderr.write(listResult.stderr || listResult.stdout || 'Failed to list Jest tests.\n');
		return listResult.status || 1;
	}

	const expectedTests = listResult.stdout
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);

	const revision = getGitRevision(cwd);
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabros-jest-shards-'));
	const shardResults = [];
	const shardTestLists = [];
	let exitCode = 0;

	console.log(
		`[jest-sharded] rev=${revision} node=${process.version} shards=${options.shards} discoveredTests=${expectedTests.length} detectOpenHandles=${options.detectOpenHandles}`,
	);

	try {
		for (let index = 1; index <= options.shards; index += 1) {
			const outputFile = path.join(tmpDir, `shard-${index}.json`);
			const args = [
				jestBin,
				`--shard=${index}/${options.shards}`,
				'--json',
				`--outputFile=${outputFile}`,
				...options.jestArgs,
			];
			if (options.logHeapUsage) {
				args.push('--logHeapUsage');
			}
			if (options.detectOpenHandles) {
				args.push('--detectOpenHandles');
			}

			const startedAt = Date.now();
			const child = spawnSync(process.execPath, args, {
				cwd,
				encoding: 'utf8',
				maxBuffer: 100 * 1024 * 1024,
			});
			const durationMs = Date.now() - startedAt;
			const combinedOutput = `${child.stdout || ''}\n${child.stderr || ''}`;
			const heap = extractHeapSamples(combinedOutput);
			const openHandleWarning = /Jest did not exit one second after the test run has completed/i.test(combinedOutput);

			let report = null;
			if (fs.existsSync(outputFile)) {
				report = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
			}

			const executedFiles = report && Array.isArray(report.testResults)
				? report.testResults.map((entry) => entry.name).filter(Boolean)
				: [];
			shardTestLists.push(executedFiles);

			const shardExit = child.status === null ? 1 : child.status;
			if (shardExit !== 0 && exitCode === 0) {
				exitCode = shardExit;
			}

			const resultEntry = {
				index,
				exitCode: shardExit,
				signal: child.signal || null,
				durationMs,
				totalSuites: report ? report.numTotalTestSuites : 0,
				passedSuites: report ? report.numPassedTestSuites : 0,
				failedSuites: report ? report.numFailedTestSuites : 0,
				pendingSuites: report ? report.numPendingTestSuites : 0,
				totalTests: report ? report.numTotalTests : 0,
				passedTests: report ? report.numPassedTests : 0,
				failedTests: report ? report.numFailedTests : 0,
				pendingTests: report ? report.numPendingTests : 0,
				firstHeapMb: heap.firstMb,
				lastHeapMb: heap.lastMb,
				peakHeapMb: heap.peakMb,
				openHandleWarning,
			};
			shardResults.push(resultEntry);

			console.log(
				`[jest-sharded] shard ${index}/${options.shards} exit=${shardExit} time=${(durationMs / 1000).toFixed(1)}s suites=${resultEntry.passedSuites}/${resultEntry.totalSuites} tests=${resultEntry.passedTests}/${resultEntry.totalTests} peakHeap=${heap.peakMb !== null ? `${heap.peakMb}MB` : 'n/a'}`,
			);

			if (shardExit !== 0) {
				// Emit failure tail without flooding CI logs.
				const tailLines = combinedOutput
					.split('\n')
					.filter((line) => line.length > 0)
					.slice(-120);
				process.stderr.write(`\n--- Shard ${index}/${options.shards} failure tail ---\n${tailLines.join('\n')}\n`);
			}
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	const coverage = verifyShardCoverage(expectedTests, shardTestLists);
	if (!coverage.ok && exitCode === 0) {
		exitCode = 1;
	}

	const summary = {
		revision,
		nodeVersion: process.version,
		shards: options.shards,
		detectOpenHandles: options.detectOpenHandles,
		totalDurationMs: shardResults.reduce((sum, s) => sum + s.durationMs, 0),
		totalSuites: shardResults.reduce((sum, s) => sum + s.totalSuites, 0),
		totalPassedSuites: shardResults.reduce((sum, s) => sum + s.passedSuites, 0),
		totalFailedSuites: shardResults.reduce((sum, s) => sum + s.failedSuites, 0),
		totalPendingSuites: shardResults.reduce((sum, s) => sum + s.pendingSuites, 0),
		totalTests: shardResults.reduce((sum, s) => sum + s.totalTests, 0),
		totalPassedTests: shardResults.reduce((sum, s) => sum + s.passedTests, 0),
		totalFailedTests: shardResults.reduce((sum, s) => sum + s.failedTests, 0),
		totalPendingTests: shardResults.reduce((sum, s) => sum + s.pendingTests, 0),
		overallPeakHeapMb: shardResults.reduce((max, s) => {
			if (s.peakHeapMb === null) return max;
			return max === null || s.peakHeapMb > max ? s.peakHeapMb : max;
		}, null),
		coverage,
		shardResults,
		exitCode,
	};

	console.log(formatSummary(summary));

	if (options.jsonReportPath) {
		fs.writeFileSync(options.jsonReportPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
	}

	return exitCode;
}

if (require.main === module) {
	process.exitCode = run();
}

module.exports = {
	DEFAULT_SHARDS,
	parseShardCount,
	parseArgs,
	shouldRunSharded,
	extractPeakHeapMb,
	extractHeapSamples,
	verifyShardCoverage,
	formatSummary,
	run,
};
