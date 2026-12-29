#!/usr/bin/env node
'use strict';

/**
 * Explicit, bounded offline CLI for comparing two operator-supplied JSON files
 * containing already-normalized synthetic or permitted OHLCV candles (#1625).
 *
 * Exit codes:
 *   0 — comparison completed with full_parity and expected coverage not incomplete
 *   2 — comparison completed with discrepancy, no_comparable_bars, or incomplete expected coverage
 *   1 — usage, file read, JSON parse, or validation error
 */

const fs = require('node:fs');
const path = require('node:path');
const {
	DEFAULT_MAX_BARS,
	compareOhlcvSeries,
	formatComparisonText,
} = require('../src/services/marketData/ohlcvComparison');

const MAX_INPUT_BYTES = 10 * 1024 * 1024; // 10 MiB explicit offline bound

const USAGE = `Usage: node scripts/compare-ohlcv.js --left <file.json> --right <file.json> --as-of <UTC-ISO> [options]

Options:
  --left <path>          Left series JSON file (array or { meta, candles })
  --right <path>         Right series JSON file (array or { meta, candles })
  --as-of <iso-utc>      Required UTC cutoff (e.g. 2026-01-02T00:00:00Z)
  --mode <mode>          exact (default) | tolerance
  --price-abs <number>   Absolute tolerance for OHLC and bar range (default 0)
  --price-rel <number>   Relative tolerance for OHLC and bar range (default 0)
  --volume-abs <number>  Absolute tolerance for volume (default 0)
  --volume-rel <number>  Relative tolerance for volume (default 0)
  --symbol <symbol>      Optional symbol filter
  --interval <interval>  Optional interval filter
  --expected-keys <path> Optional JSON file with expected candle keys (array or { keys })
  --expected-start <iso> Optional continuous UTC range start (first bar openTime)
  --expected-end <iso>   Optional continuous UTC range end (last bar closeTime)
  --expected-interval-ms <int> Optional explicit interval duration in ms for expected range
  --max-bars <int>       Max rows per side (default ${DEFAULT_MAX_BARS})
  --left-label <label>   Optional provenance label for left series
  --right-label <label>  Optional provenance label for right series
  --format <fmt>         json (default) | text
  --help                 Show this help message
`;

function parseArgs(argv) {
	const args = {};
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (token === '--help' || token === '-h') {
			args.help = true;
			continue;
		}
		if (!token.startsWith('--')) {
			throw new Error(`Unexpected positional argument: ${token}`);
		}
		const key = token.slice(2);
		const value = argv[i + 1];
		if (value === undefined || value.startsWith('--')) {
			throw new Error(`Missing value for --${key}`);
		}
		args[key] = value;
		i += 1;
	}
	return args;
}

function parseNumberOption(raw, name) {
	if (raw === undefined) return undefined;
	const num = Number(raw);
	if (!Number.isFinite(num)) {
		throw new Error(`Invalid numeric value for --${name}: ${raw}`);
	}
	return num;
}

function parseIntOption(raw, name) {
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw)) {
		throw new Error(`Invalid integer value for --${name}: ${raw}`);
	}
	return Number.parseInt(raw, 10);
}

function readJsonFileBounded(filePath, label) {
	const resolved = path.resolve(process.cwd(), filePath);
	const stat = fs.statSync(resolved);
	if (!stat.isFile()) {
		throw new Error(`${label} path is not a regular file: ${filePath}`);
	}
	if (stat.size > MAX_INPUT_BYTES) {
		throw new Error(`${label} file exceeds max size (${stat.size} > ${MAX_INPUT_BYTES} bytes): ${filePath}`);
	}
	const raw = fs.readFileSync(resolved, 'utf8');
	try {
		return JSON.parse(raw);
	} catch (err) {
		throw new Error(`Invalid JSON in ${label} file (${filePath}): ${err.message}`, { cause: err });
	}
}

function main(argv = process.argv.slice(2)) {
	let args;
	try {
		args = parseArgs(argv);
	} catch (err) {
		process.stderr.write(`${err.message}\n${USAGE}`);
		return 1;
	}

	if (args.help) {
		process.stdout.write(USAGE);
		return 0;
	}

	try {
		if (!args.left || !args.right || !args['as-of']) {
			throw new Error('--left, --right, and --as-of are required');
		}
		const format = args.format || 'json';
		if (format !== 'json' && format !== 'text') {
			throw new Error("--format must be 'json' or 'text'");
		}

		const leftInput = readJsonFileBounded(args.left, 'left');
		const rightInput = readJsonFileBounded(args.right, 'right');

		let expectedKeys;
		if (args['expected-keys']) {
			const rawExpected = readJsonFileBounded(args['expected-keys'], 'expected-keys');
			expectedKeys = Array.isArray(rawExpected)
				? rawExpected
				: (rawExpected && Array.isArray(rawExpected.keys) ? rawExpected.keys : rawExpected);
		}

		let expectedRange;
		const hasExpectedStart = args['expected-start'] !== undefined;
		const hasExpectedEnd = args['expected-end'] !== undefined;
		const hasExpectedIntervalMs = args['expected-interval-ms'] !== undefined;
		if (hasExpectedStart || hasExpectedEnd || hasExpectedIntervalMs) {
			if (!hasExpectedStart || !hasExpectedEnd) {
				throw new Error('--expected-start and --expected-end must both be supplied for an expected range');
			}
			expectedRange = {
				start: args['expected-start'],
				end: args['expected-end'],
				cadence: 'continuous',
				intervalMs: parseIntOption(args['expected-interval-ms'], 'expected-interval-ms'),
			};
		}

		const report = compareOhlcvSeries(leftInput, rightInput, {
			asOf: args['as-of'],
			mode: args.mode,
			symbol: args.symbol,
			interval: args.interval,
			expectedKeys,
			expectedRange,
			maxBars: parseIntOption(args['max-bars'], 'max-bars'),
			leftLabel: args['left-label'],
			rightLabel: args['right-label'],
			tolerances: {
				priceAbs: parseNumberOption(args['price-abs'], 'price-abs'),
				priceRel: parseNumberOption(args['price-rel'], 'price-rel'),
				volumeAbs: parseNumberOption(args['volume-abs'], 'volume-abs'),
				volumeRel: parseNumberOption(args['volume-rel'], 'volume-rel'),
			},
		});

		if (format === 'text') {
			process.stdout.write(`${formatComparisonText(report)}\n`);
		} else {
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		}
		const expectedIncomplete = report.expectedCoverage && report.expectedCoverage.status === 'incomplete';
		return report.parityStatus === 'full_parity' && !expectedIncomplete ? 0 : 2;
	} catch (err) {
		process.stderr.write(`Error: ${err.message}\n`);
		return 1;
	}
}

if (require.main === module) {
	process.exitCode = main();
}

module.exports = { main };
