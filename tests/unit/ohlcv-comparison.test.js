'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
	compareOhlcvSeries,
	formatComparisonText,
} = require('../../src/services/marketData/ohlcvComparison');
const fixtures = require('../fixtures/ohlcv-comparison/synthetic-fixtures.json');

const CLI_PATH = path.resolve(__dirname, '../../scripts/compare-ohlcv.js');

function writeTempFixture(dir, name, data) {
	const filePath = path.join(dir, name);
	fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
	return filePath;
}

describe('ohlcvComparison helper (#1625)', () => {
	test('reports same close with different high, bar range, and volume as discrepancy', () => {
		const fx = fixtures.sameCloseDifferentOhlcv;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf, mode: 'exact' });

		expect(report.parityStatus).toBe('discrepancy');
		expect(report.summary).toMatchObject({
			pairedCount: 1,
			closeEqualCount: 1,
			ohlcParityCount: 0,
			ohlcMismatchCount: 1,
			fullParityCount: 0,
			sameCloseDifferentOhlcvCount: 1,
			volumeComparedCount: 1,
			volumeMismatchCount: 1,
			volumeIncompatibleUnitsCount: 0,
			coverageRatio: 1,
		});

		const pair = report.pairs[0];
		expect(pair.closeEqual).toBe(true);
		expect(pair.ohlcParity).toBe(false);
		expect(pair.volumeParity).toBe(false);
		expect(pair.fullParity).toBe(false);
		expect(pair.sameCloseDifferentOhlcv).toBe(true);
		expect(pair.ohlc.high).toMatchObject({ left: 105, right: 106, signedDiff: 1, absDiff: 1, withinTolerance: false });
		expect(pair.barRange).toMatchObject({ left: 10, right: 11, signedDiff: 1, absDiff: 1, withinTolerance: false });
		expect(pair.volume).toMatchObject({ status: 'compared', left: 40, right: 41, signedDiff: 1, absDiff: 1, withinTolerance: false });
		expect(pair.provenance.sourcesDiffer).toBe(true);
		expect(pair.provenance.venuesDiffer).toBe(true);
	});

	test('passes sameCloseDifferentOhlcv when within explicit tolerance mode', () => {
		const fx = fixtures.sameCloseDifferentOhlcv;
		const report = compareOhlcvSeries(fx.left, fx.right, {
			asOf: fx.asOf,
			mode: 'tolerance',
			tolerances: { priceAbs: 1, volumeAbs: 1 },
		});

		expect(report.parityStatus).toBe('full_parity');
		expect(report.comparisonConfig.mode).toBe('tolerance');
		expect(report.pairs[0].fullParity).toBe(true);
		expect(report.pairs[0].sameCloseDifferentOhlcv).toBe(false);
	});

	test('refuses to compare unlike volume units while still reporting OHLC parity', () => {
		const fx = fixtures.incompatibleUnits;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf });

		expect(report.parityStatus).toBe('discrepancy');
		expect(report.summary.ohlcParityCount).toBe(1);
		expect(report.summary.volumeComparedCount).toBe(0);
		expect(report.summary.volumeIncompatibleUnitsCount).toBe(1);
		expect(report.summary.fullParityCount).toBe(0);

		const pair = report.pairs[0];
		expect(pair.ohlcParity).toBe(true);
		expect(pair.volumeParity).toBeNull();
		expect(pair.fullParity).toBe(false);
		expect(pair.volume).toMatchObject({
			status: 'incompatible_units',
			reason: 'volume_unit_mismatch',
			leftUnit: 'base',
			rightUnit: 'quote',
			signedDiff: null,
			absDiff: null,
		});
	});

	test('reports missing volume unit on one side as incompatible_units', () => {
		const report = compareOhlcvSeries(
			{
				meta: { symbol: 'TESTUSDT', interval: '1h', volumeUnit: 'base' },
				candles: [{ openTime: '2026-01-01T19:00:00Z', closeTime: '2026-01-01T20:00:00Z', open: 1, high: 2, low: 1, close: 2, volume: 10 }],
			},
			{
				meta: { symbol: 'TESTUSDT', interval: '1h' },
				candles: [{ openTime: '2026-01-01T19:00:00Z', closeTime: '2026-01-01T20:00:00Z', open: 1, high: 2, low: 1, close: 2, volume: 10 }],
			},
			{ asOf: '2026-01-02T00:00:00Z' },
		);

		expect(report.pairs[0].volume).toMatchObject({
			status: 'incompatible_units',
			reason: 'missing_volume_unit_on_one_side',
		});
		expect(report.parityStatus).toBe('discrepancy');
	});

	test('reports timestamp mismatches distinctly as onlyLeft and onlyRight', () => {
		const fx = fixtures.timestampMismatch;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf });

		expect(report.parityStatus).toBe('discrepancy');
		expect(report.summary).toMatchObject({
			pairedCount: 1,
			unionKeysCount: 3,
			onlyLeftCount: 1,
			onlyRightCount: 1,
			fullParityCount: 1,
		});
		expect(report.summary.coverageRatio).toBeCloseTo(1 / 3, 5);
		expect(report.missing.onlyLeft[0].openTime).toBe('2026-01-01T19:00:00.000Z');
		expect(report.missing.onlyRight[0].openTime).toBe('2026-01-01T19:30:00.000Z');
	});

	test('rejects duplicate bar keys and excludes all duplicate occurrences from parity', () => {
		const fx = fixtures.duplicates;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf });

		expect(report.parityStatus).toBe('discrepancy');
		expect(report.summary).toMatchObject({
			leftTotalRows: 3,
			leftClosedValidUnique: 1,
			duplicateLeftCount: 2,
			duplicateRightCount: 0,
			pairedCount: 1,
			onlyRightCount: 1,
		});
		expect(report.duplicates.left).toHaveLength(2);
		expect(report.duplicates.left.every((d) => d.reason === 'duplicate_bar_key')).toBe(true);
	});

	test('excludes explicitly open candles and candles closing after asOf cutoff', () => {
		const fx = fixtures.openCandle;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf });

		expect(report.parityStatus).toBe('discrepancy');
		expect(report.summary).toMatchObject({
			pairedCount: 1,
			incompleteLeftCount: 2,
			incompleteRightCount: 0,
			onlyRightCount: 1,
		});
		expect(report.incomplete.left.map((x) => x.reason)).toEqual([
			'explicitly_open',
			'after_as_of_cutoff',
		]);
	});

	test('preserves valid pairs despite benign source metadata differences', () => {
		const fx = fixtures.metadataDifferenceValidPair;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf });

		expect(report.parityStatus).toBe('full_parity');
		expect(report.summary.fullParityCount).toBe(1);
		expect(report.provenance.sourcesDiffer).toBe(true);
		expect(report.provenance.venuesDiffer).toBe(true);
		expect(report.provenance.metadataDifferences.length).toBeGreaterThanOrEqual(4);
	});

	test('rejects invalid rows without crashing and validates required options', () => {
		expect(() => compareOhlcvSeries([], [], {})).toThrow(TypeError);
		expect(() => compareOhlcvSeries([], [], { asOf: '2026-01-01T00:00:00' })).toThrow(TypeError);
		expect(() => compareOhlcvSeries([], [], { asOf: '2026-01-01T00:00:00Z', mode: 'fuzzy' })).toThrow(TypeError);
		expect(() => compareOhlcvSeries([{}, {}], [], { asOf: '2026-01-01T00:00:00Z', maxBars: 1 })).toThrow(RangeError);

		const report = compareOhlcvSeries(
			[
				null,
				{ symbol: 'TESTUSDT', interval: '1h', openTime: '2026-01-01T10:00:00Z', closeTime: '2026-01-01T09:00:00Z', open: 10, high: 11, low: 9, close: 10, volume: 1 },
				{ symbol: 'TESTUSDT', interval: '1h', openTime: '2026-01-01T10:00:00Z', closeTime: '2026-01-01T11:00:00Z', open: 10, high: 9, low: 8, close: 9, volume: 1 },
				{ symbol: 'TESTUSDT', interval: '1h', openTime: '2026-01-01T10:00:00Z', closeTime: '2026-01-01T11:00:00Z', open: 10, high: 12, low: 9, close: 11, volume: -1 },
			],
			[],
			{ asOf: '2026-01-02T00:00:00Z' },
		);

		expect(report.parityStatus).toBe('no_comparable_bars');
		expect(report.rejected.left.map((r) => r.reason)).toEqual([
			'invalid_row_type',
			'invalid_time_range',
			'ohlc_invariant_violation',
			'invalid_volume_value',
		]);
	});

	test('formats concise text output', () => {
		const fx = fixtures.sameCloseDifferentOhlcv;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf });
		const text = formatComparisonText(report);

		expect(text).toContain('OHLCV Comparison Status: discrepancy');
		expect(text).toContain('sameCloseDifferentOhlcv=1');
		expect(text).toContain('Observed pair coverage');
		expect(text).toContain('Expected coverage: unassessed');
	});

	test('distinguishes observed parity from expected coverage on a common missing candle (#1705)', () => {
		const candles = [
			{
				symbol: 'TESTUSDT',
				interval: '1h',
				openTime: '2026-01-01T10:00:00Z',
				closeTime: '2026-01-01T11:00:00Z',
				open: 100,
				high: 102,
				low: 99,
				close: 101,
				volume: 10,
				volumeUnit: 'base',
			},
			{
				symbol: 'TESTUSDT',
				interval: '1h',
				openTime: '2026-01-01T12:00:00Z',
				closeTime: '2026-01-01T13:00:00Z',
				open: 101,
				high: 104,
				low: 100,
				close: 103,
				volume: 15,
				volumeUnit: 'base',
			},
		];

		const report = compareOhlcvSeries(candles, candles, {
			asOf: '2026-01-01T13:00:00Z',
			symbol: 'TESTUSDT',
			interval: '1h',
			expectedRange: {
				start: '2026-01-01T10:00:00Z',
				end: '2026-01-01T13:00:00Z',
				cadence: 'continuous',
			},
		});

		// Observed pair agreement remains 100%
		expect(report.parityStatus).toBe('full_parity');
		expect(report.summary.pairedCount).toBe(2);
		expect(report.summary.unionKeysCount).toBe(2);
		expect(report.summary.coverageRatio).toBe(1);
		expect(report.summary.observedCoverageRatio).toBe(1);
		expect(report.summary.fullParityCount).toBe(2);
		expect(report.missing.onlyLeft).toHaveLength(0);
		expect(report.missing.onlyRight).toHaveLength(0);

		// Expected coverage reports 2/3 and missing-on-both
		const missingKey = `TESTUSDT|1h|${Date.parse('2026-01-01T11:00:00Z')}|${Date.parse('2026-01-01T12:00:00Z')}`;
		expect(report.expectedCoverage).toMatchObject({
			status: 'incomplete',
			source: 'expected_range',
			isComplete: false,
			expectedClosedCount: 3,
			excludedAfterAsOfCount: 0,
			pairedCount: 2,
			missingOnBothCount: 1,
			onlyLeftInExpectedCount: 0,
			onlyRightInExpectedCount: 0,
			coverageRatio: 0.666667,
		});
		expect(report.expectedCoverage.missingOnBoth.map((m) => m.key)).toEqual([missingKey]);
		expect(report.missing.both.map((m) => m.key)).toEqual([missingKey]);
		expect(report.summary).toMatchObject({
			completenessStatus: 'incomplete',
			expectedClosedCount: 3,
			expectedPairedCount: 2,
			expectedCoverageRatio: 0.666667,
			missingOnBothCount: 1,
			isExpectedCoverageComplete: false,
		});

		const text = formatComparisonText(report);
		expect(text).toContain('Observed pair coverage (union): 2/2 (1)');
		expect(text).toContain('Expected coverage (expected_range): 2/3 (0.666667)');
		expect(text).toContain('status=incomplete');
	});

	test('detects leading and trailing missing closed bars and excludes open buckets after asOf (#1705)', () => {
		const candles = [
			{
				symbol: 'TESTUSDT',
				interval: '1h',
				openTime: '2026-01-01T11:00:00Z',
				closeTime: '2026-01-01T12:00:00Z',
				open: 100,
				high: 102,
				low: 99,
				close: 101,
				volume: 10,
				volumeUnit: 'base',
			},
		];

		const report = compareOhlcvSeries(candles, candles, {
			asOf: '2026-01-01T13:00:00Z',
			symbol: 'TESTUSDT',
			interval: '1h',
			expectedRange: {
				start: '2026-01-01T10:00:00Z',
				end: '2026-01-01T15:00:00Z',
				cadence: 'continuous',
			},
		});

		// Closed expected buckets: 10-11 (leading miss), 11-12 (present), 12-13 (trailing miss)
		// Excluded after asOf (13:00): 13-14, 14-15 (2 buckets)
		expect(report.expectedCoverage).toMatchObject({
			status: 'incomplete',
			isComplete: false,
			expectedClosedCount: 3,
			excludedAfterAsOfCount: 2,
			pairedCount: 1,
			missingOnBothCount: 2,
			coverageRatio: 0.333333,
		});
		expect(report.expectedCoverage.missingOnBoth.map((m) => m.openTime)).toEqual([
			'2026-01-01T10:00:00.000Z',
			'2026-01-01T12:00:00.000Z',
		]);
	});

	test('marks completeness unassessed when neither expectedKeys nor expectedRange is supplied (#1705)', () => {
		const fx = fixtures.metadataDifferenceValidPair;
		const report = compareOhlcvSeries(fx.left, fx.right, { asOf: fx.asOf });

		expect(report.parityStatus).toBe('full_parity');
		expect(report.summary.coverageRatio).toBe(1);
		expect(report.expectedCoverage).toMatchObject({
			status: 'unassessed',
			source: null,
			isComplete: null,
			expectedClosedCount: null,
			coverageRatio: null,
			missingOnBothCount: null,
		});
		expect(report.summary.completenessStatus).toBe('unassessed');
		expect(report.summary.isExpectedCoverageComplete).toBeNull();
	});

	test('supports session-aware expectedKeys excluding weekends and holidays without assuming 24/7 (#1705)', () => {
		// Synthetic equity bars: Thursday regular session and Friday half-day/early-close;
		// weekend (Sat/Sun) and holiday are omitted from expectedKeys and must NOT be flagged missing.
		const sessionBars = [
			{
				symbol: 'TESTEQ',
				interval: '1d',
				openTime: '2026-01-02T14:30:00Z',
				closeTime: '2026-01-02T21:00:00Z',
				open: 50,
				high: 52,
				low: 49,
				close: 51,
				volume: 1000,
				volumeUnit: 'shares',
			},
			{
				symbol: 'TESTEQ',
				interval: '1d',
				openTime: '2026-01-05T14:30:00Z',
				closeTime: '2026-01-05T21:00:00Z',
				open: 51,
				high: 53,
				low: 50,
				close: 52,
				volume: 1200,
				volumeUnit: 'shares',
			},
		];

		const report = compareOhlcvSeries(sessionBars, sessionBars, {
			asOf: '2026-01-06T22:00:00Z',
			symbol: 'TESTEQ',
			interval: '1d',
			expectedKeys: [
				{ openTime: '2026-01-02T14:30:00Z', closeTime: '2026-01-02T21:00:00Z' },
				{ openTime: '2026-01-05T14:30:00Z', closeTime: '2026-01-05T21:00:00Z' },
				// Future/unclosed bucket after asOf must be excluded
				{ openTime: '2026-01-06T14:30:00Z', closeTime: '2026-01-07T21:00:00Z' },
			],
		});

		expect(report.parityStatus).toBe('full_parity');
		expect(report.expectedCoverage).toMatchObject({
			status: 'complete',
			source: 'expected_keys',
			isComplete: true,
			expectedClosedCount: 2,
			excludedAfterAsOfCount: 1,
			pairedCount: 2,
			missingOnBothCount: 0,
			coverageRatio: 1,
		});
		expect(report.missing.both).toEqual([]);
	});

	test('bounds expectedRange computation and rejects conflicting expected options (#1705)', () => {
		expect(() => compareOhlcvSeries([], [], {
			asOf: '2026-01-10T00:00:00Z',
			symbol: 'TESTUSDT',
			interval: '1h',
			maxBars: 5,
			expectedRange: {
				start: '2026-01-01T00:00:00Z',
				end: '2026-01-02T00:00:00Z',
			},
		})).toThrow(RangeError);

		expect(() => compareOhlcvSeries([], [], {
			asOf: '2026-01-02T00:00:00Z',
			symbol: 'TESTUSDT',
			interval: '1h',
			expectedKeys: [],
			expectedRange: {
				start: '2026-01-01T00:00:00Z',
				end: '2026-01-01T02:00:00Z',
			},
		})).toThrow(TypeError);
	});
});

describe('scripts/compare-ohlcv.js offline CLI (#1625)', () => {
	let tmpDir;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabros-ohlcv-cmp-'));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	test('exits 2 with structured JSON on same-close/different-OHLCV discrepancy', () => {
		const fx = fixtures.sameCloseDifferentOhlcv;
		const leftPath = writeTempFixture(tmpDir, 'left.json', fx.left);
		const rightPath = writeTempFixture(tmpDir, 'right.json', fx.right);

		const res = spawnSync(process.execPath, [
			CLI_PATH,
			'--left', leftPath,
			'--right', rightPath,
			'--as-of', fx.asOf,
			'--format', 'json',
		], { encoding: 'utf8' });

		expect(res.status).toBe(2);
		const parsed = JSON.parse(res.stdout);
		expect(parsed.parityStatus).toBe('discrepancy');
		expect(parsed.summary.sameCloseDifferentOhlcvCount).toBe(1);
	});

	test('exits 0 on full parity with benign metadata differences', () => {
		const fx = fixtures.metadataDifferenceValidPair;
		const leftPath = writeTempFixture(tmpDir, 'left.json', fx.left);
		const rightPath = writeTempFixture(tmpDir, 'right.json', fx.right);

		const res = spawnSync(process.execPath, [
			CLI_PATH,
			'--left', leftPath,
			'--right', rightPath,
			'--as-of', fx.asOf,
			'--format', 'text',
		], { encoding: 'utf8' });

		expect(res.status).toBe(0);
		expect(res.stdout).toContain('OHLCV Comparison Status: full_parity');
	});

	test('exits 0 in tolerance mode when diffs are within configured bounds', () => {
		const fx = fixtures.sameCloseDifferentOhlcv;
		const leftPath = writeTempFixture(tmpDir, 'left.json', fx.left);
		const rightPath = writeTempFixture(tmpDir, 'right.json', fx.right);

		const res = spawnSync(process.execPath, [
			CLI_PATH,
			'--left', leftPath,
			'--right', rightPath,
			'--as-of', fx.asOf,
			'--mode', 'tolerance',
			'--price-abs', '1',
			'--volume-abs', '1',
		], { encoding: 'utf8' });

		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout).parityStatus).toBe('full_parity');
	});

	test('exits 1 when required flags are missing', () => {
		const res = spawnSync(process.execPath, [CLI_PATH], { encoding: 'utf8' });
		expect(res.status).toBe(1);
		expect(res.stderr).toContain('--left, --right, and --as-of are required');
	});

	test('exits 2 when expected range reveals missing-on-both candle despite full observed parity (#1705)', () => {
		const series = {
			meta: { source: 'synth', symbol: 'TESTUSDT', interval: '1h', volumeUnit: 'base' },
			candles: [
				{ openTime: '2026-01-01T10:00:00Z', closeTime: '2026-01-01T11:00:00Z', open: 100, high: 101, low: 99, close: 100, volume: 10 },
				{ openTime: '2026-01-01T12:00:00Z', closeTime: '2026-01-01T13:00:00Z', open: 100, high: 102, low: 99, close: 101, volume: 12 },
			],
		};
		const leftPath = writeTempFixture(tmpDir, 'left.json', series);
		const rightPath = writeTempFixture(tmpDir, 'right.json', series);

		const res = spawnSync(process.execPath, [
			CLI_PATH,
			'--left', leftPath,
			'--right', rightPath,
			'--as-of', '2026-01-01T13:00:00Z',
			'--symbol', 'TESTUSDT',
			'--interval', '1h',
			'--expected-start', '2026-01-01T10:00:00Z',
			'--expected-end', '2026-01-01T13:00:00Z',
			'--format', 'json',
		], { encoding: 'utf8' });

		expect(res.status).toBe(2);
		const parsed = JSON.parse(res.stdout);
		expect(parsed.parityStatus).toBe('full_parity');
		expect(parsed.expectedCoverage.status).toBe('incomplete');
		expect(parsed.expectedCoverage.expectedClosedCount).toBe(3);
		expect(parsed.expectedCoverage.missingOnBothCount).toBe(1);
	});
});
