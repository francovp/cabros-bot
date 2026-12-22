/* global jest, describe, it, expect, beforeEach */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
	parseSemver,
	normalizeVersion,
	matchesEnginesRange,
	readRepoPins,
	getNodeVersionInfo,
	warnOnNodeVersionDrift,
	_resetCacheForTesting,
} = require('../../src/lib/nodeVersionGuard');

describe('nodeVersionGuard', () => {
	beforeEach(() => {
		_resetCacheForTesting();
	});

	describe('parseSemver', () => {
		it('parses standard v-prefixed and bare semver strings', () => {
			expect(parseSemver('v24.18.0')).toEqual({ major: 24, minor: 18, patch: 0 });
			expect(parseSemver('22.22.2')).toEqual({ major: 22, minor: 22, patch: 2 });
			expect(parseSemver('24.18')).toEqual({ major: 24, minor: 18, patch: 0 });
			expect(parseSemver('24')).toEqual({ major: 24, minor: 0, patch: 0 });
		});

		it('returns null for invalid inputs', () => {
			expect(parseSemver(null)).toBeNull();
			expect(parseSemver('')).toBeNull();
			expect(parseSemver('node-24')).toBeNull();
		});
	});

	describe('normalizeVersion', () => {
		it('adds a leading v when absent and trims whitespace', () => {
			expect(normalizeVersion('24.18.0\n')).toBe('v24.18.0');
			expect(normalizeVersion('v24.18.0')).toBe('v24.18.0');
			expect(normalizeVersion('invalid')).toBeNull();
		});
	});

	describe('matchesEnginesRange', () => {
		it('evaluates space-separated comparator ranges', () => {
			expect(matchesEnginesRange('v24.18.0', '>=24.18.0 <27')).toBe(true);
			expect(matchesEnginesRange('v26.7.0', '>=24.18.0 <27')).toBe(true);
			expect(matchesEnginesRange('v22.22.2', '>=24.18.0 <27')).toBe(false);
			expect(matchesEnginesRange('v27.0.0', '>=24.18.0 <27')).toBe(false);
		});

		it('returns null for empty or unsupported ranges', () => {
			expect(matchesEnginesRange('v24.18.0', '')).toBeNull();
			expect(matchesEnginesRange('v24.18.0', '>=24 || >=26')).toBeNull();
		});
	});

	describe('readRepoPins', () => {
		it('reads the repository .node-version and package.json engines.node', () => {
			const pins = readRepoPins();
			expect(pins.pinned).toMatch(/^v\d+\.\d+\.\d+$/);
			expect(pins.engines).toContain('>=');
		});

		it('fails safe when files are missing in a custom root', () => {
			const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-guard-empty-'));
			try {
				expect(readRepoPins(emptyDir)).toEqual({ pinned: null, engines: null });
			} finally {
				fs.rmSync(emptyDir, { recursive: true, force: true });
			}
		});
	});

	describe('getNodeVersionInfo', () => {
		it('reports no drift when current matches pinned and engines', () => {
			expect(getNodeVersionInfo({
				currentVersion: 'v24.18.0',
				pinnedVersion: '24.18.0',
				enginesRange: '>=24.18.0 <27',
			})).toEqual({
				current: 'v24.18.0',
				pinned: 'v24.18.0',
				engines: '>=24.18.0 <27',
				majorMatch: true,
				exactMatch: true,
				enginesMatch: true,
				drift: false,
			});
		});

		it('flags drift on major mismatch (e.g. OpenClaw v22.22.2 vs v24.18.0)', () => {
			const info = getNodeVersionInfo({
				currentVersion: 'v22.22.2',
				pinnedVersion: '24.18.0',
				enginesRange: '>=24.18.0 <27',
			});
			expect(info.majorMatch).toBe(false);
			expect(info.exactMatch).toBe(false);
			expect(info.enginesMatch).toBe(false);
			expect(info.drift).toBe(true);
		});

		it('flags drift when outside engines range even if major matches', () => {
			const info = getNodeVersionInfo({
				currentVersion: 'v24.1.0',
				pinnedVersion: '24.18.0',
				enginesRange: '>=24.18.0 <27',
			});
			expect(info.majorMatch).toBe(true);
			expect(info.exactMatch).toBe(false);
			expect(info.enginesMatch).toBe(false);
			expect(info.drift).toBe(true);
		});

		it('does not flag drift when pin and engines are unavailable', () => {
			const info = getNodeVersionInfo({
				currentVersion: 'v24.18.0',
				pinnedVersion: null,
				enginesRange: null,
			});
			expect(info.drift).toBe(false);
		});
	});

	describe('warnOnNodeVersionDrift', () => {
		it('logs a structured warning when drift is detected', () => {
			const logger = { warn: jest.fn() };
			const info = warnOnNodeVersionDrift({
				logger,
				currentVersion: 'v22.22.2',
				pinnedVersion: '24.18.0',
				enginesRange: '>=24.18.0 <27',
			});
			expect(info.drift).toBe(true);
			expect(logger.warn).toHaveBeenCalledTimes(1);
			expect(logger.warn).toHaveBeenCalledWith(
				'[NodeVersionGuard] Runtime Node.js version drift detected',
				expect.objectContaining({
					current: 'v22.22.2',
					pinned: 'v24.18.0',
					engines: '>=24.18.0 <27',
					majorMatch: false,
					enginesMatch: false,
				}),
			);
		});

		it('does not log when runtime matches pin and engines', () => {
			const logger = { warn: jest.fn() };
			const info = warnOnNodeVersionDrift({
				logger,
				currentVersion: 'v24.18.0',
				pinnedVersion: '24.18.0',
				enginesRange: '>=24.18.0 <27',
			});
			expect(info.drift).toBe(false);
			expect(logger.warn).not.toHaveBeenCalled();
		});
	});
});
