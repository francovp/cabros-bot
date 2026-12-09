/**
 * Contract tests for the external uptime monitoring workflows (#1107).
 *
 * The six-day production outage happened because a scheduled monitor was hollow:
 * it died before making a request (issue #971) and nothing in CI failed when it
 * stopped working. These assertions are the guard rail that keeps the two
 * workflows from being edited back into that shape — a future change that drops
 * the checkout, swallows the exit code, reintroduces a secret, or re-phases the
 * watchdog onto the monitor's own cron must fail `pnpm test`, not production.
 *
 * No YAML dependency exists in this repository, so the assertions are made
 * against the file text. That is deliberate: these tests check the guarantees a
 * YAML parse would not enforce anyway (pinned refs, absence of `|| true`,
 * presence of specific env wiring).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { EXIT_CODES } = require('../../ops/external-uptime-monitor.js');

const WORKFLOWS_DIR = path.join(__dirname, '../../.github/workflows');
const MONITOR_FILE = path.join(WORKFLOWS_DIR, 'external-uptime-monitor.yml');
const WATCHDOG_FILE = path.join(WORKFLOWS_DIR, 'external-uptime-watchdog.yml');
const MONITOR_SCRIPT = 'ops/external-uptime-monitor.js';
const DEFAULT_BASE_URL = 'https://cabros-crypto-bot-telegram.onrender.com';
const DEFAULT_CHECK_DOCS = 'true';
const DEFAULT_TIMEOUT_MS = '10000';
const PINNED_CHECKOUT = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262';

function readWorkflow(filePath) {
	return fs.readFileSync(filePath, 'utf8');
}

// Absence assertions run against comment-stripped YAML: these workflows
// document their own guarantees in comments, and a comment that says
// "no continue-on-error here" must not be mistaken for a violation.
function stripComments(content) {
	return content
		.split('\n')
		.map((line) => line.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, ''))
		.join('\n');
}

function stepBlock(content, stepName) {
	const start = content.indexOf(`- name: ${stepName}`);
	if (start === -1) {
		return null;
	}
	const next = content.indexOf('\n      - ', start + 1);
	return next === -1 ? content.slice(start) : content.slice(start, next);
}

function scheduleCron(content) {
	const scheduleBlock = content.slice(content.indexOf('schedule:'), content.indexOf('workflow_dispatch'));
	const match = scheduleBlock.match(/cron:\s*'([^']+)'/);
	return match ? match[1] : null;
}

describe('external uptime monitor workflow', () => {
	let content;

	beforeAll(() => {
		content = readWorkflow(MONITOR_FILE);
	});

	it('exists on the default branch so the schedule actually fires', () => {
		expect(fs.existsSync(MONITOR_FILE)).toBe(true);
		expect(content).toContain('name: External Uptime Monitor');
		expect(content).toMatch(/^on:$/m);
	});

	it('polls every five minutes and stays manually dispatchable', () => {
		expect(scheduleCron(content)).toBe('*/5 * * * *');
		expect(content).toContain('workflow_dispatch');
	});

	it('checks out the repository with a SHA-pinned action and no persisted credentials', () => {
		// Without checkout the job dies at exit 127 before probing anything:
		// the #971 hollow-monitor failure.
		expect(content).toContain(PINNED_CHECKOUT);
		expect(content).toContain('persist-credentials: false');
	});

	it('runs the monitor script from the checked-out repository', () => {
		expect(content).toContain(`node ${MONITOR_SCRIPT}`);
	});

	it('never swallows a failing verdict', () => {
		const code = stripComments(content);
		expect(code).not.toContain('continue-on-error');
		const probeStep = stepBlock(code, 'Run the external uptime monitor');
		expect(probeStep).not.toBeNull();
		expect(probeStep).not.toContain('|| true');
		expect(probeStep).not.toContain('set +e');
		expect(probeStep).not.toContain('exit 0');
	});

	it('degrades to a documented default rather than failing when the run history is unreadable', () => {
		const historyStep = stepBlock(stripComments(content), 'Read the previous run conclusion');
		expect(historyStep).toContain('::notice::');
		expect(historyStep).toContain('conclusion="none"');
	});

	it('reads the previous run conclusion to drive down/recovery paging', () => {
		expect(content).toContain('actions: read');
		expect(content).toContain('--previous-conclusion');
		expect(content).toContain('UPTIME_MONITOR_PREVIOUS_CONCLUSION');
	});

	it('wires every documented repository variable with a default', () => {
		expect(content).toContain('vars.UPTIME_MONITOR_BASE_URL');
		expect(content).toContain('vars.UPTIME_MONITOR_CHECK_DOCS');
		expect(content).toContain('vars.UPTIME_MONITOR_TIMEOUT_MS');
		// A missing variable must degrade to the documented default rather than to
		// an empty target that silently reports DOWN.
		expect(content).toContain(`|| '${DEFAULT_BASE_URL}'`);
		expect(content).toContain(`|| '${DEFAULT_CHECK_DOCS}'`);
		expect(content).toContain(`|| '${DEFAULT_TIMEOUT_MS}'`);
	});

	it('exposes the optional Telegram paging secrets only as secret references', () => {
		expect(content).toContain('secrets.TELEGRAM_BOT_TOKEN');
		expect(content).toContain('secrets.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID');
	});

	it('stays secretless — no API key may reach a third-party monitor', () => {
		expect(stripComments(content)).not.toContain('WEBHOOK_API_KEY');
		expect(content).not.toMatch(/x-api-key/);
		expect(content).not.toMatch(/secrets\.[A-Z_]*API_KEY/);
	});

	it('defaults manual runs to no paging so an operator test cannot page the admin chat', () => {
		expect(content).toContain('UPTIME_MONITOR_DISABLE_PAGE');
		expect(content).toContain('force_page');
	});

	it('still allows scheduled runs to page', () => {
		// `inputs` is empty on a schedule event, so a condition keyed only on
		// `inputs.force_page` would evaluate to "disabled" and silently switch the
		// paging channel off for every scheduled run.
		const code = stripComments(content);
		expect(code).toContain('github.event_name == \'workflow_dispatch\'');
		expect(code).toMatch(/UPTIME_MONITOR_DISABLE_PAGE:.*event_name[^\n]*&&[^\n]*&& '1' \|\| '0'/);
	});

	it('documents exactly the exit codes the script implements', () => {
		Object.entries(EXIT_CODES).forEach(([name, code]) => {
			expect(content).toContain(`${code} ${name}`);
		});
	});

	it('never cancels an in-flight probe', () => {
		expect(content).toContain('cancel-in-progress: false');
	});
});

describe('external uptime watchdog workflow', () => {
	let content;

	beforeAll(() => {
		content = readWorkflow(WATCHDOG_FILE);
	});

	it('exists and declares the read-only permissions it needs', () => {
		expect(fs.existsSync(WATCHDOG_FILE)).toBe(true);
		expect(content).toContain('name: External Uptime Watchdog');
		expect(content).toContain('actions: read');
	});

	it('inspects the monitor workflow by filename', () => {
		expect(content).toContain('external-uptime-monitor.yml');
	});

	it('runs on a different phase than the monitor so it is not sampled in lockstep', () => {
		const watchdogCron = scheduleCron(content);
		const monitorCron = scheduleCron(readWorkflow(MONITOR_FILE));
		expect(watchdogCron).not.toBeNull();
		expect(watchdogCron).not.toBe(monitorCron);
	});

	it('does not check out the repository, so it survives a broken checkout', () => {
		expect(content).not.toContain('actions/checkout');
	});

	it('fails when the monitor has no recent run, naming the age limit', () => {
		const code = stripComments(content);
		expect(code).toContain('::error::');
		expect(code).toContain('UPTIME_WATCHDOG_MAX_AGE_MINUTES');
		expect(code).toContain('GITHUB_STEP_SUMMARY');
	});

	it('reports the last run in the step summary for triage', () => {
		expect(content).toContain('Monitor last run:');
		expect(content).toContain('html_url');
	});

	it('filters the monitor run query to status=completed', () => {
		const code = stripComments(content);
		expect(code).toMatch(/external-uptime-monitor\.yml\/runs\?[^\s"']*status=completed/);
	});

	describe('completed-run freshness behavior', () => {
		function extractWatchdogRunScript(workflowContent) {
			const marker = '        run: |\n';
			const start = workflowContent.indexOf(marker);
			if (start === -1) {
				throw new Error('Could not locate run block in external-uptime-watchdog.yml');
			}
			const rawLines = workflowContent.slice(start + marker.length).split('\n');
			const scriptLines = [];
			for (const line of rawLines) {
				if (line.trim() !== '' && !line.startsWith('          ')) {
					break;
				}
				scriptLines.push(line.startsWith('          ') ? line.slice(10) : line);
			}
			return scriptLines.join('\n').replace(/\$\{\{\s*github\.repository\s*\}\}/g, 'francovp/cabros-bot');
		}

		function runWatchdogWithMockRuns(runs, maxAgeMinutes = '30') {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-test-'));
			try {
				const binDir = path.join(tmpDir, 'bin');
				fs.mkdirSync(binDir);
				const summaryFile = path.join(tmpDir, 'summary.md');
				const runsFile = path.join(tmpDir, 'runs.json');
				fs.writeFileSync(runsFile, JSON.stringify(runs));

				// Fake `gh` simulating GitHub Actions `/runs` query semantics, honoring `status` and `per_page`.
				const ghMockPath = path.join(binDir, 'gh');
				fs.writeFileSync(
					ghMockPath,
					[
						'#!/usr/bin/env node',
						'const fs = require("fs");',
						'const url = process.argv.slice(3).find((arg) => !arg.startsWith("-")) || "";',
						'const query = url.split("?")[1] || "";',
						'const params = new URLSearchParams(query);',
						'let items = JSON.parse(fs.readFileSync(process.env.MOCK_RUNS_FILE, "utf8"));',
						'if (params.get("status")) {',
						'  const wanted = params.get("status");',
						'  items = items.filter((r) => r.status === wanted);',
						'}',
						'const perPage = Number(params.get("per_page"));',
						'if (Number.isFinite(perPage) && perPage > 0) {',
						'  items = items.slice(0, perPage);',
						'}',
						'process.stdout.write(JSON.stringify({ workflow_runs: items }));',
					].join('\n'),
					{ mode: 0o755 },
				);

				// Provide a portable `date` wrapper so `date -u -d <iso> +%s` works identically on macOS and Linux.
				const dateMockPath = path.join(binDir, 'date');
				fs.writeFileSync(
					dateMockPath,
					[
						'#!/usr/bin/env node',
						'const args = process.argv.slice(2);',
						'const dIdx = args.indexOf("-d");',
						'if (dIdx !== -1 && args[dIdx + 1]) {',
						'  const ms = Date.parse(args[dIdx + 1]);',
						'  if (Number.isNaN(ms)) {',
						'    process.stderr.write(`invalid date: ${args[dIdx + 1]}\\n`);',
						'    process.exit(1);',
						'  }',
						'  process.stdout.write(`${Math.floor(ms / 1000)}\\n`);',
						'  process.exit(0);',
						'}',
						'process.stdout.write(`${Math.floor(Date.now() / 1000)}\\n`);',
					].join('\n'),
					{ mode: 0o755 },
				);

				const script = extractWatchdogRunScript(content);
				const env = {
					...process.env,
					PATH: `${binDir}:${process.env.PATH || ''}`,
					GH_TOKEN: 'test-token',
					MAX_AGE_MINUTES: maxAgeMinutes,
					GITHUB_STEP_SUMMARY: summaryFile,
					MOCK_RUNS_FILE: runsFile,
				};

				try {
					const stdout = execFileSync('bash', ['-c', script], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
					return { status: 0, output: stdout, summary: fs.readFileSync(summaryFile, 'utf8') };
				} catch (error) {
					return {
						status: error.status || 1,
						output: `${error.stdout || ''}${error.stderr || ''}`,
						summary: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, 'utf8') : '',
					};
				}
			} finally {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		}

		it.each(['in_progress', 'queued'])(
			'fails when only a fresh %s run and a stale completed run exist',
			(activeStatus) => {
				const now = Date.now();
				const runs = [
					{
						status: activeStatus,
						conclusion: null,
						created_at: new Date(now - 2 * 60 * 1000).toISOString(),
						html_url: 'https://github.com/francovp/cabros-bot/actions/runs/200',
					},
					{
						status: 'completed',
						conclusion: 'success',
						created_at: new Date(now - 45 * 60 * 1000).toISOString(),
						html_url: 'https://github.com/francovp/cabros-bot/actions/runs/100',
					},
				];

				const result = runWatchdogWithMockRuns(runs, '30');
				expect(result.status).not.toBe(0);
				expect(result.output).toContain('::error::');
				expect(result.summary).toContain('runs/100');
			},
		);

		it('fails when only an in_progress run exists and no completed run has been recorded', () => {
			const now = Date.now();
			const runs = [
				{
					status: 'in_progress',
					conclusion: null,
					created_at: new Date(now - 1 * 60 * 1000).toISOString(),
					html_url: 'https://github.com/francovp/cabros-bot/actions/runs/201',
				},
			];

			const result = runWatchdogWithMockRuns(runs, '30');
			expect(result.status).not.toBe(0);
			expect(result.output).toContain('::error::');
		});

		it('passes when a recent completed run exists even if a newer in_progress run is active or the completed run failed', () => {
			const now = Date.now();
			const runs = [
				{
					status: 'in_progress',
					conclusion: null,
					created_at: new Date(now - 1 * 60 * 1000).toISOString(),
					html_url: 'https://github.com/francovp/cabros-bot/actions/runs/202',
				},
				{
					status: 'completed',
					conclusion: 'failure',
					created_at: new Date(now - 5 * 60 * 1000).toISOString(),
					html_url: 'https://github.com/francovp/cabros-bot/actions/runs/102',
				},
			];

			const result = runWatchdogWithMockRuns(runs, '30');
			expect(result.status).toBe(0);
			expect(result.summary).toContain('runs/102');
		});
	});
});

describe('monitor documentation', () => {
	let monitoring;

	beforeAll(() => {
		monitoring = fs.readFileSync(path.join(__dirname, '../../docs/monitoring.md'), 'utf8');
	});

	it('documents both workflows and the probe script', () => {
		expect(monitoring).toContain('external-uptime-monitor.yml');
		expect(monitoring).toContain('external-uptime-watchdog.yml');
		expect(monitoring).toContain('ops/external-uptime-monitor.js');
	});

	it('documents every repository variable the workflows read', () => {
		['UPTIME_MONITOR_BASE_URL', 'UPTIME_MONITOR_CHECK_DOCS', 'UPTIME_MONITOR_TIMEOUT_MS', 'UPTIME_WATCHDOG_MAX_AGE_MINUTES']
			.forEach((name) => {
				expect(monitoring).toContain(name);
			});
	});

	it('documents every exit code the script implements', () => {
		Object.entries(EXIT_CODES).forEach(([name, code]) => {
			expect(monitoring).toContain(`\`${code}\``);
			expect(monitoring).toContain(name);
		});
	});

	it('makes platform migration a checklist item so monitoring cannot drop silently', () => {
		expect(monitoring).toMatch(/re-activation checklist/i);
	});
});