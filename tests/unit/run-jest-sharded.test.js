'use strict';

const {
	DEFAULT_SHARDS,
	parseShardCount,
	parseArgs,
	shouldRunSharded,
	extractPeakHeapMb,
	extractHeapSamples,
	verifyShardCoverage,
	formatSummary,
} = require('../../scripts/run-jest-sharded');

describe('run-jest-sharded', () => {
	describe('package.json scripts', () => {
		it('do not hardcode --shards so JEST_SHARDS remains effective', () => {
			const pkg = require('../../package.json');
			expect(pkg.scripts.test).toBe('node scripts/run-jest-sharded.js');
			expect(pkg.scripts['test:open-handles']).toBe('node scripts/run-jest-sharded.js --detectOpenHandles');
		});
	});

	describe('parseShardCount', () => {
		it('returns fallback for missing values', () => {
			expect(parseShardCount(undefined)).toBe(DEFAULT_SHARDS);
			expect(parseShardCount('')).toBe(DEFAULT_SHARDS);
		});

		it('parses valid integer shard counts', () => {
			expect(parseShardCount('1')).toBe(1);
			expect(parseShardCount('4')).toBe(4);
			expect(parseShardCount('32')).toBe(32);
		});

		it('rejects out-of-range or non-integer shard counts', () => {
			expect(() => parseShardCount('0')).toThrow(/Invalid shard count/);
			expect(() => parseShardCount('33')).toThrow(/Invalid shard count/);
			expect(() => parseShardCount('2.5')).toThrow(/Invalid shard count/);
			expect(() => parseShardCount('abc')).toThrow(/Invalid shard count/);
		});
	});

	describe('parseArgs', () => {
		it('uses JEST_SHARDS env var as default', () => {
			const parsed = parseArgs([], { JEST_SHARDS: '6' });
			expect(parsed.shards).toBe(6);
			expect(parsed.detectOpenHandles).toBe(false);
			expect(parsed.logHeapUsage).toBe(true);
		});

		it('parses runner options and preserves jest args', () => {
			const parsed = parseArgs([
				'--shards=3',
				'--detectOpenHandles',
				'--no-logHeapUsage',
				'--json-report=/tmp/out.json',
				'--',
				'tests/unit/foo.test.js',
				'--verbose',
			], {});
			expect(parsed).toEqual({
				shards: 3,
				detectOpenHandles: true,
				logHeapUsage: false,
				jsonReportPath: '/tmp/out.json',
				jestArgs: ['tests/unit/foo.test.js', '--verbose'],
			});
		});

		it('supports --no-detectOpenHandles override', () => {
			const parsed = parseArgs(['--detectOpenHandles', '--no-detectOpenHandles'], {});
			expect(parsed.detectOpenHandles).toBe(false);
		});
	});

	describe('shouldRunSharded', () => {
		it('enables sharding for full-suite runs', () => {
			expect(shouldRunSharded([])).toBe(true);
			expect(shouldRunSharded(['--ci', '--no-colors'])).toBe(true);
		});

		it('delegates directly for focused paths and incompatible flags', () => {
			expect(shouldRunSharded(['tests/unit/price-parsing.test.js'])).toBe(false);
			expect(shouldRunSharded(['--testNamePattern=should parse'])).toBe(false);
			expect(shouldRunSharded(['-t', 'foo'])).toBe(false);
			expect(shouldRunSharded(['--watch'])).toBe(false);
			expect(shouldRunSharded(['--shard=1/2'])).toBe(false);
			expect(shouldRunSharded(['--listTests'])).toBe(false);
			expect(shouldRunSharded(['--json'])).toBe(false);
			expect(shouldRunSharded(['--outputFile=results.json'])).toBe(false);
			expect(shouldRunSharded(['--coverage'])).toBe(false);
			expect(shouldRunSharded(['--coverageDirectory=coverage'])).toBe(false);
		});
	});

	describe('heap parsing', () => {
		it('extracts first, last, and peak heap MB from Jest logHeapUsage output', () => {
			const sample = [
				'PASS tests/a.test.js (240 MB heap size)',
				'PASS tests/b.test.js (1085 MB heap size)',
				'PASS tests/c.test.js (612 MB heap size)',
			].join('\n');
			expect(extractPeakHeapMb(sample)).toBe(1085);
			expect(extractHeapSamples(sample)).toEqual({
				firstMb: 240,
				lastMb: 612,
				peakMb: 1085,
			});
		});

		it('returns null when no heap samples are present', () => {
			expect(extractPeakHeapMb('PASS tests/a.test.js')).toBeNull();
			expect(extractHeapSamples('')).toEqual({
				firstMb: null,
				lastMb: null,
				peakMb: null,
			});
		});
	});

	describe('verifyShardCoverage', () => {
		it('passes for an exact disjoint partition', () => {
			const coverage = verifyShardCoverage(
				['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js'],
				[['a.test.js', 'b.test.js'], ['c.test.js', 'd.test.js']],
			);
			expect(coverage).toEqual({
				ok: true,
				expectedCount: 4,
				executedUniqueCount: 4,
				missing: [],
				duplicates: [],
				unexpected: [],
			});
		});

		it('detects missing, duplicate, and unexpected test files', () => {
			const coverage = verifyShardCoverage(
				['a.test.js', 'b.test.js', 'c.test.js'],
				[['a.test.js', 'b.test.js'], ['b.test.js', 'extra.test.js']],
			);
			expect(coverage.ok).toBe(false);
			expect(coverage.missing).toEqual(['c.test.js']);
			expect(coverage.duplicates).toEqual([{ file: 'b.test.js', count: 2 }]);
			expect(coverage.unexpected).toEqual(['extra.test.js']);
		});
	});

	describe('formatSummary', () => {
		it('formats bounded summary evidence cleanly', () => {
			const text = formatSummary({
				revision: 'c6687083fb49c2bf89c6b81e4e78752ce371d00c',
				nodeVersion: 'v24.18.0',
				shards: 2,
				detectOpenHandles: false,
				totalDurationMs: 120000,
				totalSuites: 4,
				totalPassedSuites: 4,
				totalFailedSuites: 0,
				totalPendingSuites: 0,
				totalTests: 40,
				totalPassedTests: 40,
				totalFailedTests: 0,
				totalPendingTests: 0,
				overallPeakHeapMb: 900,
				coverage: {
					ok: true,
					expectedCount: 4,
					executedUniqueCount: 4,
					missing: [],
					duplicates: [],
					unexpected: [],
				},
				shardResults: [
					{
						index: 1,
						exitCode: 0,
						signal: null,
						durationMs: 60000,
						totalSuites: 2,
						passedSuites: 2,
						totalTests: 20,
						passedTests: 20,
						firstHeapMb: 220,
						lastHeapMb: 540,
						peakHeapMb: 780,
						openHandleWarning: false,
					},
					{
						index: 2,
						exitCode: 0,
						signal: null,
						durationMs: 60000,
						totalSuites: 2,
						passedSuites: 2,
						totalTests: 20,
						passedTests: 20,
						firstHeapMb: 230,
						lastHeapMb: 600,
						peakHeapMb: 900,
						openHandleWarning: false,
					},
				],
			});
			expect(text).toContain('Revision: c6687083fb49c2bf89c6b81e4e78752ce371d00c');
			expect(text).toContain('Node: v24.18.0');
			expect(text).toContain('Peak heap: 900 MB');
			expect(text).toContain('Inventory coverage: OK (4/4 unique, 0 missing, 0 duplicate, 0 unexpected)');
			expect(text).toContain('shard 1/2: exit=0');
			expect(text).toContain('shard 2/2: exit=0');
		});
	});
});
