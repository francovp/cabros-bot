#!/usr/bin/env node
'use strict';

/**
 * Offline, read-only CLI for the UT Bot coverage vs Spot Demo fill report (#1626).
 *
 * Reads operator-supplied normalized observation events from a JSON/JSONL file
 * (or stdin via `--input -`) and prints a JSON or Markdown report to stdout.
 * Performs zero network, exchange, Firestore, or credential access and never
 * mutates input files.
 */

const fs = require('fs');
const path = require('path');
const {
	buildUtBotCoverageReport,
	formatCoverageReportMarkdown,
	DEFAULT_MAX_EVENTS,
} = require('../src/services/utBot/utBotCoverageReport');

function parseArgs(argv) {
	const args = {
		input: null,
		format: 'json',
		conflictMode: 'report',
		maxEvents: DEFAULT_MAX_EVENTS,
		help: false,
	};

	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (token === '--help' || token === '-h') {
			args.help = true;
		} else if (token === '--input' || token === '-i') {
			args.input = argv[++i] || null;
		} else if (token === '--format' || token === '-f') {
			args.format = (argv[++i] || '').toLowerCase();
		} else if (token === '--conflict-mode') {
			args.conflictMode = (argv[++i] || '').toLowerCase();
		} else if (token === '--max-events') {
			const raw = argv[++i];
			const parsed = Number(raw);
			if (!Number.isInteger(parsed) || parsed <= 0) {
				throw new Error(`Invalid --max-events value: ${raw}`);
			}
			args.maxEvents = parsed;
		} else {
			throw new Error(`Unknown argument: ${token}`);
		}
	}

	return args;
}

function parseInputPayload(rawText) {
	const trimmed = String(rawText || '').trim();
	if (!trimmed) {
		throw new Error('Input is empty');
	}

	if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
		try {
			return JSON.parse(trimmed);
		} catch {
			// Fall through to JSONL parsing if multiple JSON objects appear per line.
		}
	}

	const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	const events = [];
	for (let i = 0; i < lines.length; i += 1) {
		try {
			events.push(JSON.parse(lines[i]));
		} catch (error) {
			throw new Error(`Invalid JSON on line ${i + 1}: ${error.message}`, { cause: error });
		}
	}
	return { events };
}

function readInputSync(inputPath) {
	if (inputPath === '-') {
		return fs.readFileSync(0, 'utf8');
	}
	const resolved = path.resolve(inputPath);
	return fs.readFileSync(resolved, 'utf8');
}

function printUsage() {
	process.stderr.write([
		'Usage: node scripts/report-ut-bot-coverage.js --input <file|-> [options]',
		'',
		'Options:',
		'  --input, -i <path|->         JSON or JSONL file path, or - for stdin',
		'  --format, -f <json|markdown> Output format (default: json)',
		'  --conflict-mode <report|reject> Conflicting duplicate handling (default: report)',
		`  --max-events <n>             Maximum input events (default: ${DEFAULT_MAX_EVENTS})`,
		'  --help, -h                   Show this help text',
		'',
	].join('\n'));
}

function main(argv = process.argv.slice(2)) {
	try {
		const args = parseArgs(argv);
		if (args.help) {
			printUsage();
			return 0;
		}
		if (!args.input) {
			printUsage();
			process.stderr.write('Error: --input is required\n');
			return 1;
		}
		if (args.format !== 'json' && args.format !== 'markdown') {
			process.stderr.write(`Error: unsupported --format "${args.format}" (expected json or markdown)\n`);
			return 1;
		}
		if (args.conflictMode !== 'report' && args.conflictMode !== 'reject') {
			process.stderr.write(`Error: unsupported --conflict-mode "${args.conflictMode}" (expected report or reject)\n`);
			return 1;
		}

		const rawText = readInputSync(args.input);
		const payload = parseInputPayload(rawText);
		const report = buildUtBotCoverageReport(payload, {
			conflictMode: args.conflictMode,
			maxEvents: args.maxEvents,
		});

		if (args.format === 'markdown') {
			process.stdout.write(`${formatCoverageReportMarkdown(report)}\n`);
		} else {
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		}
		return 0;
	} catch (error) {
		process.stderr.write(`Error: ${error.message}\n`);
		return 1;
	}
}

if (require.main === module) {
	process.exitCode = main();
}

module.exports = {
	parseArgs,
	parseInputPayload,
	main,
};
