'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/;
const COMPARATOR_RE = /^(>=|<=|>|<|=)?\s*v?(\d+(?:\.\d+){0,2})$/;

let cachedPins = null;

function parseSemver(version) {
	if (typeof version !== 'string') return null;
	const trimmed = version.trim();
	const match = SEMVER_RE.exec(trimmed);
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: match[2] !== undefined ? Number(match[2]) : 0,
		patch: match[3] !== undefined ? Number(match[3]) : 0,
	};
}

function normalizeVersion(version) {
	const trimmed = typeof version === 'string' ? version.trim() : '';
	if (!trimmed) return null;
	if (!SEMVER_RE.test(trimmed)) return null;
	return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

function compareSemver(a, b) {
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	return a.patch - b.patch;
}

function matchesEnginesRange(currentVersion, enginesRange) {
	if (typeof enginesRange !== 'string' || !enginesRange.trim()) return null;
	const current = parseSemver(currentVersion);
	if (!current) return null;

	const tokens = enginesRange.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return null;

	for (const token of tokens) {
		const match = COMPARATOR_RE.exec(token);
		if (!match) return null;
		const operator = match[1] || '=';
		const target = parseSemver(match[2]);
		if (!target) return null;
		const cmp = compareSemver(current, target);
		if (operator === '>=' && cmp < 0) return false;
		if (operator === '<=' && cmp > 0) return false;
		if (operator === '>' && cmp <= 0) return false;
		if (operator === '<' && cmp >= 0) return false;
		if (operator === '=' && cmp !== 0) return false;
	}
	return true;
}

function readRepoPins(repoRoot = REPO_ROOT) {
	if (repoRoot === REPO_ROOT && cachedPins) return cachedPins;

	let pinned = null;
	let engines = null;

	try {
		const rawPinned = fs.readFileSync(path.join(repoRoot, '.node-version'), 'utf8');
		pinned = normalizeVersion(rawPinned);
	} catch (_) {
		// fail-safe when .node-version is missing or unreadable
	}

	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
		if (pkg && pkg.engines && typeof pkg.engines.node === 'string' && pkg.engines.node.trim()) {
			engines = pkg.engines.node.trim();
		}
	} catch (_) {
		// fail-safe when package.json is missing or unreadable
	}

	const result = { pinned, engines };
	if (repoRoot === REPO_ROOT) cachedPins = result;
	return result;
}

function getNodeVersionInfo(options = {}) {
	const current = normalizeVersion(options.currentVersion ?? process.version) || (typeof process.version === 'string' ? process.version : null);
	const pins = (options.pinnedVersion !== undefined || options.enginesRange !== undefined)
		? {
			pinned: options.pinnedVersion !== undefined ? normalizeVersion(options.pinnedVersion) : readRepoPins(options.repoRoot).pinned,
			engines: options.enginesRange !== undefined
				? (typeof options.enginesRange === 'string' && options.enginesRange.trim() ? options.enginesRange.trim() : null)
				: readRepoPins(options.repoRoot).engines,
		}
		: readRepoPins(options.repoRoot);

	const parsedCurrent = parseSemver(current);
	const parsedPinned = parseSemver(pins.pinned);

	const majorMatch = (parsedCurrent && parsedPinned) ? parsedCurrent.major === parsedPinned.major : null;
	const exactMatch = (parsedCurrent && parsedPinned) ? compareSemver(parsedCurrent, parsedPinned) === 0 : null;
	const enginesMatch = pins.engines ? matchesEnginesRange(current, pins.engines) : null;
	const drift = majorMatch === false || enginesMatch === false;

	return {
		current,
		pinned: pins.pinned,
		engines: pins.engines,
		majorMatch,
		exactMatch,
		enginesMatch,
		drift,
	};
}

function warnOnNodeVersionDrift(options = {}) {
	const logger = options.logger || console;
	const info = getNodeVersionInfo(options);
	if (info.drift && logger && typeof logger.warn === 'function') {
		logger.warn('[NodeVersionGuard] Runtime Node.js version drift detected', {
			current: info.current,
			pinned: info.pinned,
			engines: info.engines,
			majorMatch: info.majorMatch,
			enginesMatch: info.enginesMatch,
		});
	}
	return info;
}

function _resetCacheForTesting() {
	cachedPins = null;
}

module.exports = {
	parseSemver,
	normalizeVersion,
	matchesEnginesRange,
	readRepoPins,
	getNodeVersionInfo,
	warnOnNodeVersionDrift,
	_resetCacheForTesting,
};
