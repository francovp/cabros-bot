#!/usr/bin/env node
'use strict';

/**
 * external-uptime-watchdog.js
 *
 * Role-aware probe schedule freshness evaluator (GitHub issue #1701).
 *
 * Independently checks whether each active production monitor target has a
 * recent completed run within its bounded deadline, without treating optional
 * standby targets (e.g. suspended Render) as active outage failures.
 *
 * Statuses per target:
 *   fresh    latest completed run age <= maxAgeMinutes
 *   stale    latest completed run age > maxAgeMinutes (e.g. 182 min > 30 min)
 *   absent   no completed run has ever been recorded
 *   unknown  run metadata was unavailable or invalid
 *
 * Exit codes:
 *   0  all active targets are fresh
 *   1  one or more active targets are stale, absent, or unknown
 *   6  invalid watchdog target configuration
 */

const fs = require('fs');

const DEFAULT_MAX_AGE_MINUTES = 30;
const VALID_ROLES = new Set(['active', 'standby']);

function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveNumber(value, fallback) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return fallback;
	}
	return parsed;
}

function evaluateTargetFreshness(target, runs, options = {}) {
	const rawNow = options.nowMs !== undefined ? options.nowMs : Date.now();
	const nowMs = Number(rawNow);
	const defaultMaxAge = parsePositiveNumber(options.defaultMaxAgeMinutes, DEFAULT_MAX_AGE_MINUTES);
	const maxAgeMinutes = parsePositiveNumber(target.maxAgeMinutes, defaultMaxAge);
	const id = String(target.id || 'unknown').trim() || 'unknown';
	const role = String(target.role || 'active').trim().toLowerCase();

	if (!Number.isFinite(nowMs)) {
		return {
			id,
			role,
			workflow: target.workflow || null,
			runnerVantage: target.runnerVantage || 'github-hosted',
			status: 'unknown',
			reason: 'invalid_now_timestamp',
			ageMinutes: null,
			maxAgeMinutes,
			lastRunAt: null,
			lastSuccessAt: null,
			lastConclusion: 'none',
			runUrl: null,
		};
	}

	if (!VALID_ROLES.has(role)) {
		return {
			id,
			role,
			workflow: target.workflow || null,
			runnerVantage: target.runnerVantage || 'github-hosted',
			status: 'unknown',
			reason: 'invalid_role',
			ageMinutes: null,
			maxAgeMinutes,
			lastRunAt: null,
			lastSuccessAt: null,
			lastConclusion: 'none',
			runUrl: null,
		};
	}

	if (!Array.isArray(runs)) {
		return {
			id,
			role,
			workflow: target.workflow || null,
			runnerVantage: target.runnerVantage || 'github-hosted',
			status: 'unknown',
			reason: 'runs_unavailable',
			ageMinutes: null,
			maxAgeMinutes,
			lastRunAt: null,
			lastSuccessAt: null,
			lastConclusion: 'none',
			runUrl: null,
		};
	}

	const completed = runs
		.filter((run) => isPlainObject(run) && run.status === 'completed' && typeof run.created_at === 'string')
		.map((run) => ({ run, ms: Date.parse(run.created_at) }))
		.filter((entry) => Number.isFinite(entry.ms))
		.sort((a, b) => b.ms - a.ms);

	if (completed.length === 0) {
		const hadCompleted = runs.some((run) => isPlainObject(run) && run.status === 'completed');
		return {
			id,
			role,
			workflow: target.workflow || null,
			runnerVantage: target.runnerVantage || 'github-hosted',
			status: hadCompleted ? 'unknown' : 'absent',
			reason: hadCompleted ? 'invalid_run_timestamp' : 'no_completed_run',
			ageMinutes: null,
			maxAgeMinutes,
			lastRunAt: null,
			lastSuccessAt: null,
			lastConclusion: 'none',
			runUrl: null,
		};
	}

	const latest = completed[0].run;
	const latestMs = completed[0].ms;
	const lastSuccessEntry = completed.find((entry) => entry.run.conclusion === 'success');
	const ageMinutes = Math.max(0, Math.floor((nowMs - latestMs) / 60000));
	const isStale = ageMinutes > maxAgeMinutes;

	return {
		id,
		role,
		workflow: target.workflow || null,
		runnerVantage: target.runnerVantage || 'github-hosted',
		status: isStale ? 'stale' : 'fresh',
		reason: isStale ? `age_${ageMinutes}m_exceeds_${maxAgeMinutes}m` : 'ok',
		ageMinutes,
		maxAgeMinutes,
		lastRunAt: new Date(latestMs).toISOString(),
		lastSuccessAt: lastSuccessEntry ? new Date(lastSuccessEntry.ms).toISOString() : null,
		lastConclusion: latest.conclusion || latest.status || 'none',
		runUrl: latest.html_url || null,
	};
}

function evaluateWatchdogTargets(targets, runsByTarget = {}, options = {}) {
	if (!Array.isArray(targets) || targets.length === 0) {
		return { ok: false, exitCode: 6, error: 'watchdog targets must be a non-empty array', results: [] };
	}

	const rawNow = options.nowMs !== undefined ? options.nowMs : Date.now();
	const nowMs = Number(rawNow);
	if (!Number.isFinite(nowMs)) {
		return { ok: false, exitCode: 6, error: 'invalid now timestamp', results: [] };
	}

	const normalizedTargets = [];
	const seenIds = new Set();
	for (const target of targets) {
		if (!isPlainObject(target)) {
			return { ok: false, exitCode: 6, error: 'each watchdog target must be an object', results: [] };
		}
		const id = String(target.id || '').trim();
		if (!id) {
			return { ok: false, exitCode: 6, error: 'each watchdog target requires a non-empty id', results: [] };
		}
		if (seenIds.has(id)) {
			return { ok: false, exitCode: 6, error: `duplicate watchdog target id "${id}"`, results: [] };
		}
		seenIds.add(id);
		const role = String(target.role || 'active').trim().toLowerCase();
		if (!VALID_ROLES.has(role)) {
			return { ok: false, exitCode: 6, error: `target "${id}" has invalid role "${role}"`, results: [] };
		}
		normalizedTargets.push({ ...target, id, role });
	}

	const activeTargets = normalizedTargets.filter((t) => t.role === 'active');
	if (activeTargets.length === 0) {
		return { ok: false, exitCode: 6, error: 'watchdog requires at least one active target', results: [] };
	}

	const safeRuns = isPlainObject(runsByTarget) ? runsByTarget : {};
	const results = normalizedTargets.map((target) => evaluateTargetFreshness(target, safeRuns[target.id], { ...options, nowMs }));
	const failingActive = results.filter((entry) => entry.role === 'active' && entry.status !== 'fresh');

	return {
		ok: failingActive.length === 0,
		exitCode: failingActive.length === 0 ? 0 : 1,
		checkedAt: new Date(nowMs).toISOString(),
		failingActiveIds: failingActive.map((entry) => entry.id),
		results,
	};
}

function formatWatchdogSummary(evaluation) {
	const lines = [
		'### Role-aware uptime watchdog',
		'',
		'| Target | Role | Status | Age (min) | Limit (min) | Vantage | Last conclusion |',
		'| --- | --- | --- | --- | --- | --- | --- |',
	];
	for (const row of evaluation.results || []) {
		const age = row.ageMinutes === null ? 'none' : String(row.ageMinutes);
		lines.push(`| \`${row.id}\` | ${row.role} | **${row.status}** | ${age} | ${row.maxAgeMinutes} | \`${row.runnerVantage}\` | ${row.lastConclusion} |`);
	}
	lines.push('');
	return lines.join('\n');
}

function main(argv = process.argv.slice(2), env = process.env, stdout = process.stdout) {
	const fixtureFlag = argv.find((arg) => arg.startsWith('--fixture='));
	if (!fixtureFlag) {
		stdout.write(`${JSON.stringify({ ok: false, exitCode: 6, error: 'missing --fixture=<path>' })}\n`);
		return 6;
	}
	const fixturePath = fixtureFlag.slice('--fixture='.length);
	let payload;
	try {
		payload = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
	} catch (error) {
		stdout.write(`${JSON.stringify({ ok: false, exitCode: 6, error: `invalid fixture: ${error.message}` })}\n`);
		return 6;
	}
	if (!isPlainObject(payload)) {
		stdout.write(`${JSON.stringify({ ok: false, exitCode: 6, error: 'fixture payload must be an object' })}\n`);
		return 6;
	}
	const nowMs = payload.now !== undefined ? Date.parse(payload.now) : Date.now();
	const evaluation = evaluateWatchdogTargets(payload.targets, payload.runsByTarget, {
		nowMs,
		defaultMaxAgeMinutes: env.UPTIME_WATCHDOG_MAX_AGE_MINUTES || DEFAULT_MAX_AGE_MINUTES,
	});
	stdout.write(`${JSON.stringify(evaluation)}\n`);
	return evaluation.exitCode;
}

module.exports = {
	DEFAULT_MAX_AGE_MINUTES,
	evaluateTargetFreshness,
	evaluateWatchdogTargets,
	formatWatchdogSummary,
	main,
};

if (require.main === module) {
	process.exitCode = main();
}
