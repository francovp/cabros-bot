/**
 * Unit tests for role-aware external uptime monitoring and watchdog freshness
 * (GitHub issue #1701).
 *
 * All probes use in-memory fetch stubs and offline fixtures: zero network I/O,
 * zero real deployments, zero notifications, zero credential mutations.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const monitor = require('../../ops/external-uptime-monitor.js');
const watchdog = require('../../ops/external-uptime-watchdog.js');

const OPENCLAW_ORIGIN = 'https://openclaw.tail5e4271.ts.net';
const RENDER_ORIGIN = 'https://cabros-crypto-bot-telegram.onrender.com';

function jsonResponse(body, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => JSON.stringify(body),
	};
}

function htmlResponse(body, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => body,
	};
}

function makeRouter(map) {
	return jest.fn(async (url) => {
		const target = String(url);
		if (Object.prototype.hasOwnProperty.call(map, target)) {
			const val = map[target];
			return typeof val === 'function' ? val(target) : val;
		}
		return jsonResponse({ error: 'unexpected_url', url: target }, 500);
	});
}

describe('role-aware target configuration validation (#1701)', () => {
	it('accepts explicit OpenClaw active and suspended Render standby targets', () => {
		const parsed = monitor.parseTargetConfig([
			{
				id: 'openclaw-prod',
				role: 'active',
				baseUrl: OPENCLAW_ORIGIN,
				requiredVantage: 'openclaw-tailnet',
				readinessPath: '/readyz',
			},
			{
				id: 'render-standby',
				role: 'standby',
				baseUrl: RENDER_ORIGIN,
				expectedState: 'suspended',
				requiredVantage: 'github-hosted',
				checkDocs: false,
			},
		]);
		expect(parsed.error).toBeUndefined();
		expect(parsed.targets).toHaveLength(2);
		expect(parsed.targets[0].role).toBe('active');
		expect(parsed.targets[0].origin).toBe(OPENCLAW_ORIGIN);
		expect(parsed.targets[1].role).toBe('standby');
		expect(parsed.targets[1].expectedState).toBe('suspended');
	});

	it.each([
		['invalid JSON string', '{bad-json'],
		['empty array', []],
		['standby-only list (zero active targets)', [{ id: 'render', role: 'standby', baseUrl: RENDER_ORIGIN }]],
		['duplicate target id', [
			{ id: 'dup', role: 'active', baseUrl: OPENCLAW_ORIGIN },
			{ id: 'dup', role: 'standby', baseUrl: RENDER_ORIGIN },
		]],
		['active and standby sharing same origin', [
			{ id: 'a', role: 'active', baseUrl: RENDER_ORIGIN },
			{ id: 'b', role: 'standby', baseUrl: RENDER_ORIGIN },
		]],
		['invalid role', [{ id: 'a', role: 'canary', baseUrl: OPENCLAW_ORIGIN }]],
		['invalid standby expectedState', [{ id: 'a', role: 'active', baseUrl: OPENCLAW_ORIGIN }, { id: 'b', role: 'standby', baseUrl: RENDER_ORIGIN, expectedState: 'paused' }]],
		['invalid requiredVantage', [{ id: 'a', role: 'active', baseUrl: OPENCLAW_ORIGIN, requiredVantage: 'public-mars' }]],
		['credential-bearing baseUrl', [{ id: 'a', role: 'active', baseUrl: 'https://openclaw.tail5e4271.ts.net/?api-key=secret' }]],
	])('rejects ambiguous configuration: %s', (_label, input) => {
		const parsed = monitor.parseTargetConfig(input);
		expect(parsed.error).toBeDefined();
		expect(typeof parsed.error).toBe('string');
		expect(parsed.error.length).toBeGreaterThan(5);
	});
});

describe('role-aware target evaluation (#1701)', () => {
	const fixedNow = Date.parse('2026-12-26T16:30:00.000Z');
	const priorSuccess = '2026-12-26T16:00:00.000Z';

	it('reports active OpenClaw UP from authorized openclaw-tailnet vantage while Render standby is intentionally suspended (HTTP 503)', async () => {
		const fetchImpl = makeRouter({
			[`${OPENCLAW_ORIGIN}/healthcheck`]: jsonResponse({ uptime: 120 }),
			[`${OPENCLAW_ORIGIN}/readyz`]: jsonResponse({ ready: true }),
			[`${OPENCLAW_ORIGIN}/docs`]: htmlResponse('<html>swagger-ui</html>'),
			[`${RENDER_ORIGIN}/healthcheck`]: jsonResponse({ error: 'suspended' }, 503),
		});

		const result = await monitor.evaluateTargets(
			[
				{
					id: 'openclaw-prod',
					role: 'active',
					baseUrl: OPENCLAW_ORIGIN,
					requiredVantage: 'openclaw-tailnet',
					readinessPath: '/readyz',
					lastSuccessAt: priorSuccess,
				},
				{
					id: 'render-standby',
					role: 'standby',
					baseUrl: RENDER_ORIGIN,
					expectedState: 'suspended',
					requiredVantage: 'github-hosted',
					checkDocs: false,
					lastSuccessAt: '2026-12-20T00:00:00.000Z',
				},
			],
			{ runnerVantage: 'openclaw-tailnet', timeoutMs: 5000 },
			{ fetchImpl, now: () => fixedNow },
		);

		expect(result.exitCode).toBe(monitor.EXIT_CODES.UP);
		expect(result.activeStatus).toBe('up');
		expect(result.standbyStatus).toBe('suspended_standby');

		const openclaw = result.targets.find((t) => t.id === 'openclaw-prod');
		expect(openclaw.role).toBe('active');
		expect(openclaw.origin).toBe(OPENCLAW_ORIGIN);
		expect(openclaw.coverage).toBe('observed');
		expect(openclaw.liveness.ok).toBe(true);
		expect(openclaw.readiness.ok).toBe(true);
		expect(openclaw.lastSuccessAt).toBe('2026-12-26T16:30:00.000Z');

		const render = result.targets.find((t) => t.id === 'render-standby');
		expect(render.role).toBe('standby');
		expect(render.origin).toBe(RENDER_ORIGIN);
		expect(render.status).toBe('suspended_standby');
		expect(render.reason).toBe('STANDBY_SUSPENDED');
		expect(render.intentional).toBe(true);
		expect(render.lastSuccessAt).toBe('2026-12-20T00:00:00.000Z');
	});

	it('reports COVERAGE_UNKNOWN instead of false UP/DOWN when a private tailnet target is evaluated from github-hosted', async () => {
		const fetchImpl = jest.fn();
		const result = await monitor.evaluateTargets(
			[
				{
					id: 'openclaw-prod',
					role: 'active',
					baseUrl: OPENCLAW_ORIGIN,
					requiredVantage: 'openclaw-tailnet',
					lastSuccessAt: priorSuccess,
				},
			],
			{ runnerVantage: 'github-hosted', timeoutMs: 5000 },
			{ fetchImpl, now: () => fixedNow },
		);

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(result.status).toBe('unknown');
		expect(result.reason).toBe('COVERAGE_UNKNOWN');
		expect(result.coverage).toBe('unknown');
		expect(result.exitCode).toBe(monitor.EXIT_CODES.HEALTHCHECK_UNREACHABLE);
		expect(result.targets[0].lastSuccessAt).toBe(priorSuccess);
	});

	it('keeps active service UP when an enabled standby target fails', async () => {
		const fetchImpl = makeRouter({
			[`${OPENCLAW_ORIGIN}/healthcheck`]: jsonResponse({ uptime: 55 }),
			[`${OPENCLAW_ORIGIN}/docs`]: htmlResponse('<html>swagger</html>'),
			[`${RENDER_ORIGIN}/healthcheck`]: jsonResponse({ error: 'down' }, 503),
		});

		const result = await monitor.evaluateTargets(
			[
				{ id: 'openclaw-prod', role: 'active', baseUrl: OPENCLAW_ORIGIN, requiredVantage: 'openclaw-tailnet' },
				{ id: 'render-standby', role: 'standby', baseUrl: RENDER_ORIGIN, expectedState: 'enabled', checkDocs: false },
			],
			{ runnerVantage: 'openclaw-tailnet' },
			{ fetchImpl, now: () => fixedNow },
		);

		expect(result.exitCode).toBe(monitor.EXIT_CODES.UP);
		expect(result.activeStatus).toBe('up');
		expect(result.standbyStatus).toBe('standby_down');
		expect(result.targets[1].intentional).toBe(false);
	});

	it('separates liveness from readiness when /healthcheck is 200 but /readyz is not ready', async () => {
		const fetchImpl = makeRouter({
			[`${OPENCLAW_ORIGIN}/healthcheck`]: jsonResponse({ uptime: 99 }),
			[`${OPENCLAW_ORIGIN}/readyz`]: jsonResponse({ ready: false }, 503),
			[`${OPENCLAW_ORIGIN}/docs`]: htmlResponse('<html>swagger</html>'),
		});

		const result = await monitor.evaluateTargets(
			[
				{
					id: 'openclaw-prod',
					role: 'active',
					baseUrl: OPENCLAW_ORIGIN,
					requiredVantage: 'openclaw-tailnet',
					readinessPath: '/readyz',
					lastSuccessAt: priorSuccess,
				},
			],
			{ runnerVantage: 'openclaw-tailnet' },
			{ fetchImpl, now: () => fixedNow },
		);

		const target = result.targets[0];
		expect(target.liveness.ok).toBe(true);
		expect(target.readiness.ok).toBe(false);
		expect(target.status).toBe('degraded');
		expect(target.reason).toBe('READINESS_NOT_READY');
		expect(target.exitCode).toBe(monitor.EXIT_CODES.HEALTHCHECK_UNREACHABLE);
		expect(target.lastSuccessAt).toBe(priorSuccess);
	});

	it('matches webProbes /readyz contract and rejects 200 non-JSON or status=not_ready', async () => {
		const htmlRes = await monitor.probeReadiness(
			OPENCLAW_ORIGIN,
			{ readinessPath: '/readyz', timeoutMs: 5000 },
			makeRouter({ [`${OPENCLAW_ORIGIN}/readyz`]: htmlResponse('<html>proxy error</html>', 200) }),
		);
		expect(htmlRes.ok).toBe(false);
		expect(htmlRes.check.reason).toBe('body_invalid_readiness_payload');

		const notReadyRes = await monitor.probeReadiness(
			OPENCLAW_ORIGIN,
			{ readinessPath: '/readyz', timeoutMs: 5000 },
			makeRouter({ [`${OPENCLAW_ORIGIN}/readyz`]: jsonResponse({ status: 'not_ready', checks: [] }, 200) }),
		);
		expect(notReadyRes.ok).toBe(false);
		expect(notReadyRes.check.reason).toBe('not_ready');

		const readyRes = await monitor.probeReadiness(
			OPENCLAW_ORIGIN,
			{ readinessPath: '/readyz', timeoutMs: 5000 },
			makeRouter({ [`${OPENCLAW_ORIGIN}/readyz`]: jsonResponse({ status: 'ready', checks: [] }, 200) }),
		);
		expect(readyRes.ok).toBe(true);
	});

	it('attributes top-level origin and checks to the failing non-first active target', async () => {
		const secondOrigin = 'https://secondary.example.com';
		const fetchImpl = makeRouter({
			[`${OPENCLAW_ORIGIN}/healthcheck`]: jsonResponse({ uptime: 12 }),
			[`${OPENCLAW_ORIGIN}/docs`]: htmlResponse('<html>swagger</html>'),
			[`${secondOrigin}/healthcheck`]: jsonResponse({ error: 'down' }, 503),
			[`${secondOrigin}/docs`]: htmlResponse('<html>swagger</html>'),
		});

		const result = await monitor.evaluateTargets(
			[
				{ id: 'first', role: 'active', baseUrl: OPENCLAW_ORIGIN, requiredVantage: 'openclaw-tailnet' },
				{ id: 'second', role: 'active', baseUrl: secondOrigin, requiredVantage: 'github-hosted' },
			],
			{ runnerVantage: 'openclaw-tailnet' },
			{ fetchImpl, now: () => fixedNow },
		);

		expect(result.status).toBe('down');
		expect(result.origin).toBe(secondOrigin);
		expect(result.baseUrl).toBe(secondOrigin);
		expect(result.checks[0].httpStatus).toBe(503);
	});

	it('wires single-target standby suspended mode through monitor.main() without paging or extra probes', async () => {
		const fetchImpl = makeRouter({
			[`${RENDER_ORIGIN}/healthcheck`]: jsonResponse({ error: 'suspended' }, 503),
		});
		const chunks = [];
		const code = await monitor.main({
			argv: ['--base-url', RENDER_ORIGIN, '--target-role', 'standby', '--standby-state', 'suspended', '--readiness-path', '/readyz'],
			env: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: '1' },
			fetchImpl,
			stdout: { write: (s) => chunks.push(s) },
			now: () => fixedNow,
		});

		expect(code).toBe(0);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const parsed = JSON.parse(chunks.join(''));
		expect(parsed.standbyStatus).toBe('suspended_standby');
		expect(parsed.targets[0].intentional).toBe(true);
	});
});

describe('role-aware notification policy (#1701)', () => {
	it('never pages active outage for intentionally suspended standby and deduplicates transitions', () => {
		expect(monitor.shouldPageTarget({ role: 'standby', status: 'suspended_standby', intentional: true, previousState: 'none' })).toBeNull();
		expect(monitor.shouldPageTarget({ role: 'standby', status: 'standby_down', previousState: 'none' })).toBe('standby_down');
		expect(monitor.shouldPageTarget({ role: 'standby', status: 'standby_down', previousState: 'standby_down' })).toBeNull();
		expect(monitor.shouldPageTarget({ role: 'standby', status: 'up', previousState: 'standby_down' })).toBe('standby_recovered');
		expect(monitor.shouldPageTarget({ role: 'active', status: 'unknown', previousState: 'none' })).toBe('coverage_unknown');
		expect(monitor.shouldPageTarget({ role: 'active', status: 'unknown', previousState: 'unknown' })).toBeNull();
		expect(monitor.shouldPageTarget({ role: 'active', status: 'down', previousState: 'none' })).toBe('down');
		expect(monitor.shouldPageTarget({ role: 'active', status: 'down', previousState: 'down' })).toBeNull();
		expect(monitor.shouldPageTarget({ role: 'active', status: 'up', previousState: 'down' })).toBe('recovered');
	});
});

describe('role-aware watchdog schedule freshness (#1701)', () => {
	it('records the 182-minute stale case from issue #1701 and fails with exit code 1', () => {
		const evaluation = watchdog.evaluateWatchdogTargets(
			[
				{
					id: 'openclaw-prod',
					role: 'active',
					workflow: 'external-uptime-monitor.yml',
					runnerVantage: 'openclaw-tailnet',
					maxAgeMinutes: 30,
				},
			],
			{
				'openclaw-prod': [
					{
						status: 'completed',
						conclusion: 'success',
						created_at: '2026-12-26T06:25:00Z',
						html_url: 'https://github.com/francovp/cabros-bot/actions/runs/51908887826',
					},
				],
			},
			{ nowMs: Date.parse('2026-12-26T09:27:00Z') },
		);

		expect(evaluation.ok).toBe(false);
		expect(evaluation.exitCode).toBe(1);
		expect(evaluation.failingActiveIds).toEqual(['openclaw-prod']);
		expect(evaluation.results[0].status).toBe('stale');
		expect(evaluation.results[0].ageMinutes).toBe(182);
		expect(evaluation.results[0].maxAgeMinutes).toBe(30);
	});

	it('classifies absent runs and unreadable runs distinctly without letting stale standby fail active checks', () => {
		const nowMs = Date.parse('2026-12-26T16:30:00Z');
		const evaluation = watchdog.evaluateWatchdogTargets(
			[
				{ id: 'openclaw-fresh', role: 'active', maxAgeMinutes: 30 },
				{ id: 'render-standby', role: 'standby', maxAgeMinutes: 30 },
			],
			{
				'openclaw-fresh': [{ status: 'completed', conclusion: 'success', created_at: '2026-12-26T16:20:00Z' }],
				'render-standby': [{ status: 'completed', conclusion: 'failure', created_at: '2026-12-26T06:24:00Z' }],
			},
			{ nowMs },
		);

		expect(evaluation.ok).toBe(true);
		expect(evaluation.exitCode).toBe(0);
		expect(evaluation.results[1].status).toBe('stale');

		const absentEval = watchdog.evaluateWatchdogTargets(
			[{ id: 'openclaw-prod', role: 'active', maxAgeMinutes: 30 }],
			{ 'openclaw-prod': [] },
			{ nowMs },
		);
		expect(absentEval.ok).toBe(false);
		expect(absentEval.results[0].status).toBe('absent');

		const unknownEval = watchdog.evaluateWatchdogTargets(
			[{ id: 'openclaw-prod', role: 'active', maxAgeMinutes: 30 }],
			{},
			{ nowMs },
		);
		expect(unknownEval.ok).toBe(false);
		expect(unknownEval.results[0].status).toBe('unknown');
	});

	it('runs watchdog CLI against an offline fixture file', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-fixture-'));
		try {
			const fixturePath = path.join(tmpDir, 'fixture.json');
			fs.writeFileSync(fixturePath, JSON.stringify({
				now: '2026-12-26T09:27:00Z',
				targets: [{ id: 'openclaw-prod', role: 'active', maxAgeMinutes: 30 }],
				runsByTarget: {
					'openclaw-prod': [{ status: 'completed', conclusion: 'success', created_at: '2026-12-26T06:25:00Z' }],
				},
			}));
			const chunks = [];
			const code = watchdog.main([`--fixture=${fixturePath}`], {}, { write: (s) => chunks.push(s) });
			expect(code).toBe(1);
			const parsed = JSON.parse(chunks.join(''));
			expect(parsed.results[0].ageMinutes).toBe(182);
			expect(parsed.results[0].status).toBe('stale');

			// Missing fixture returns exit code 6 instead of throwing uncaught.
			const errChunks = [];
			const errCode = watchdog.main([`--fixture=${path.join(tmpDir, 'missing.json')}`], {}, { write: (s) => errChunks.push(s) });
			expect(errCode).toBe(6);
			expect(JSON.parse(errChunks.join('')).ok).toBe(false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('handles invalid timestamps and trims target ids cleanly', () => {
		const invalidNow = watchdog.evaluateWatchdogTargets(
			[{ id: 'openclaw', role: 'active', maxAgeMinutes: 30 }],
			{ openclaw: [{ status: 'completed', conclusion: 'success', created_at: '2026-12-26T06:25:00Z' }] },
			{ nowMs: Number.NaN },
		);
		expect(invalidNow.exitCode).toBe(6);

		const mixedRuns = watchdog.evaluateWatchdogTargets(
			[{ id: ' openclaw ', role: 'active', maxAgeMinutes: 30 }],
			{
				openclaw: [
					{ status: 'completed', conclusion: 'success', created_at: 'not-a-date' },
					{ status: 'completed', conclusion: 'success', created_at: '2026-12-26T16:25:00Z' },
				],
			},
			{ nowMs: Date.parse('2026-12-26T16:30:00Z') },
		);
		expect(mixedRuns.exitCode).toBe(0);
		expect(mixedRuns.results[0].status).toBe('fresh');
	});
});
