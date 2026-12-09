const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const WORKSPACE_YAML_PATH = path.join(REPO_ROOT, 'pnpm-workspace.yaml');
const LOCKFILE_PATH = path.join(REPO_ROOT, 'pnpm-lock.yaml');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/node.js.yml');
const AUDIT_GATE_PATH = path.join(REPO_ROOT, 'scripts/audit-advisories.js');

const readOverrides = () => fs.readFileSync(WORKSPACE_YAML_PATH, 'utf8');
const readLockfile = () => fs.readFileSync(LOCKFILE_PATH, 'utf8');
const readPackageJson = () => JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));

const resolvedVersions = (lockfile, name) => {
	const versions = new Set();
	const escaped = name.replace(/[/*?+[\]^$()|\\]/g, '\\$&');
	const pattern = new RegExp(`^ {2}'?${escaped}@(\\d[^:']*)'?:\\s*$`, 'gm');
	let match = pattern.exec(lockfile);
	while (match !== null) {
		versions.add(match[1]);
		match = pattern.exec(lockfile);
	}
	return [...versions];
};

describe('Dependency advisory remediation (issue #872)', () => {
	describe('overrides live where pnpm actually reads them', () => {
		it('declares no pnpm.overrides block in package.json, which pnpm 10 ignores', () => {
			expect(readPackageJson().pnpm?.overrides).toBeUndefined();
		});

		it('keeps the allowBuilds block pnpm already required', () => {
			expect(readOverrides()).toMatch(/^allowBuilds:/m);
			expect(readOverrides()).toMatch(/protobufjs: true/);
		});
	});

	describe('every runtime-reachable advisory is pinned past its patched floor', () => {
		const lockfile = readLockfile();

		const CASES = [
			{
				name: 'protobufjs',
				reason: 'Firestore wire decoder, arbitrary code execution (GHSA-xq3m-2v4x-88gg)',
				floor: '7.6.5',
			},
			{
				name: 'path-to-regexp',
				reason: 'Express 4 route ReDoS (GHSA-37ch-88jc-xwx2)',
				floor: '0.1.13',
			},
			{
				name: 'axios',
				reason: 'binance REST client SSRF and prototype-pollution credential leak',
				floor: '1.20.0',
			},
			{
				name: 'proxy-addr',
				reason: 'trusted-proxy header spoofing (GHSA-jqcg-44mw-7w3h)',
				floor: '2.0.8',
			},
			{
				name: '@fastify/busboy',
				reason: 'firebase-admin multipart parser DoS',
				floor: '3.2.2',
			},
			{
				name: '@protobufjs/utf8',
				reason: 'overlong UTF-8 decoding (GHSA-q6x5-8v7m-xcrf)',
				floor: '1.1.1',
			},
			{
				name: 'qs',
				reason: 'prototype pollution in query parsing',
				floor: '6.16.0',
			},
			{
				name: 'source-map-js',
				reason: 'event-loop denial of service',
				floor: '1.2.2',
			},
			{
				name: 'body-parser',
				reason: 'the express 4 pin is 1.20.3',
				floor: '1.20.6',
			},
			{
				name: 'uuid',
				reason: 'missing buffer bounds check in v3/v5/v6',
				floor: '11.1.1',
			},
			{
				name: 'websocket-driver',
				reason: 'faye-websocket message corruption / DoS / memory exhaustion advisories',
				floor: '0.8.1',
			},
		];

		for (const { name, reason, floor } of CASES) {
			it(`${name} resolves at or above ${floor} (${reason})`, () => {
				const versions = resolvedVersions(lockfile, name);
				expect(versions.length).toBeGreaterThan(0);
				const below = versions.filter(
					(v) => /^\d/.test(v) && v.localeCompare(floor, undefined, { numeric: true }) < 0,
				);
				expect(below).toEqual([]);
			});
		}

		it('drops the binance build toolchain instead of pinning it', () => {
			const overrides = readOverrides();
			for (const dep of ['webpack', 'ts-loader', 'source-map-loader', 'webpack-cli']) {
				expect(overrides).toContain(`binance>${dep}: '-'`);
				expect(resolvedVersions(lockfile, dep)).toEqual([]);
			}
		});

		it('pins ws per major line past GHSA-37g9-w4hg-h9qr without cross-major drift', () => {
			const resolved = resolvedVersions(lockfile, 'ws');
			const floors = { 7: '7.5.14', 8: '8.23.0' };
			expect(resolved.length).toBeGreaterThan(0);
			for (const version of resolved) {
				const major = version.split('.')[0];
				expect(floors[major]).toBeDefined();
				expect(version.localeCompare(floors[major], undefined, { numeric: true })).toBeGreaterThanOrEqual(0);
			}
		});

		it('pins tar at 7.5.24 and verifies firebase-tools reaches only tar.create, never extraction', () => {
			expect(readOverrides()).toMatch(/^\s+tar: 7\.5\.24$/m);
			expect(resolvedVersions(lockfile, 'tar')).toEqual(['7.5.24']);
			expect(readOverrides()).toMatch(/^\s+re2: false$/m);
			const firebaseConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'firebase.json'), 'utf8'));
			expect(firebaseConfig).not.toHaveProperty('apphosting');

			const snapshots = lockfile.split('\nsnapshots:\n')[1];
			expect(snapshots).toBeDefined();
			const parents = snapshots.split(/^ {2}(?=\S)/m);
			const tarParents = parents.filter((entry) => /^ {6}tar:/m.test(entry));
			expect(tarParents.map((entry) => entry.split('@')[0]).sort()).toEqual(['firebase-tools', 'node-gyp']);
			const nodeGypParents = parents.filter((entry) => /^ {6}node-gyp:/m.test(entry));
			expect(nodeGypParents.map((entry) => entry.split('@')[0])).toEqual(['re2']);

			const ftLib = path.join(REPO_ROOT, 'node_modules/firebase-tools/lib');
			const tarCallers = [];
			const walk = (dir) => {
				for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
					const fullPath = path.join(dir, ent.name);
					if (ent.isDirectory()) {
						walk(fullPath);
					} else if (/\.(js|cjs|mjs)$/.test(ent.name)) {
						const src = fs.readFileSync(fullPath, 'utf8');
						if (/require\(['"]tar['"]\)|from ['"]tar['"]/.test(src)) {
							tarCallers.push({ fullPath, src });
						}
					}
				}
			};
			walk(ftLib);
			expect(tarCallers.length).toBe(1);
			expect(path.relative(ftLib, tarCallers[0].fullPath).replace(/\\/g, '/')).toBe(
				'deploy/apphosting/util.js',
			);
			expect(tarCallers[0].src).toContain('tar.create(');
			expect(tarCallers[0].src).not.toMatch(/tar\.(x|extract|Unpack)/);
		});
	});

	describe('minimatch is scoped per consumer, never pinned to one major', () => {
		// A bare `minimatch:` override forces a semver-major onto every consumer.
		// minimatch 10's CommonJS entry point is a namespace object rather than the
		// directly-callable export the 3.x/6.x lines ship, so nodemon, test-exclude@6
		// and superstatic each throw `TypeError: minimatch is not a function` -- which
		// broke `pnpm run start-dev` on the first watched-file change.
		const PATCHED_FLOOR = { 3: '3.1.4', 5: '5.1.8', 6: '6.2.2', 9: '9.0.7', 10: '10.2.3' };

		it('declares no global minimatch override', () => {
			expect(readOverrides()).not.toMatch(/^\s+minimatch:/m);
		});

		it('keeps every consumer on its own major at that line’s patched floor', () => {
			// pnpm quotes override keys containing `@`, so compare without the quotes.
			const overrides = readOverrides().replace(/'/g, '');
			for (const scope of [
				'firebase-tools>minimatch',
				'nodemon>minimatch',
				'superstatic>minimatch',
				'glob@10>minimatch',
				'test-exclude@6>minimatch',
			]) {
				expect(overrides).toContain(`${scope}: ^`);
			}

			const resolved = resolvedVersions(readLockfile(), 'minimatch');
			for (const major of Object.keys(PATCHED_FLOOR)) {
				const onLine = resolved.filter((v) => v.split('.')[0] === major);
				expect(onLine.length).toBeGreaterThan(0);
				for (const version of onLine) {
					expect(version.localeCompare(PATCHED_FLOOR[major], undefined, { numeric: true }))
						.toBeGreaterThanOrEqual(0);
				}
			}
		});

		it('leaves the callable minimatch export intact for nodemon and superstatic', () => {
			// The live assertion the broken override failed: these two consumers call
			// `minimatch(...)` directly, so a namespace-object export is a TypeError.
			// Resolve from the store copy rather than from `node_modules/<consumer>`:
			// superstatic is not a direct dependency so no root symlink exists for it,
			// and createRequire() on a missing literal path walks up past the repo and
			// resolves an unrelated minimatch -- different one locally than in CI.
			const { createRequire } = require('module');
			const store = path.join(REPO_ROOT, 'node_modules/.pnpm');
			for (const [consumer, entry] of [
				['nodemon', 'lib/monitor/match.js'],
				['superstatic', 'lib/utils/patterns.js'],
			]) {
				const storeDir = fs
					.readdirSync(store)
					.find((d) => d.startsWith(`${consumer}@`) && fs.existsSync(path.join(store, d)));
				expect([consumer, storeDir !== undefined]).toEqual([consumer, true]);

				const consumerDir = fs.realpathSync(
					path.join(store, storeDir, 'node_modules', consumer),
				);
				const requireFrom = createRequire(path.join(consumerDir, entry));
				expect([consumer, typeof requireFrom('minimatch')]).toEqual([consumer, 'function']);
			}
		});
	});

	describe('firebase-admin stays on the 12.x line', () => {
		it('is not upgraded to the API-breaking 13/14 line', () => {
			const range = readPackageJson().dependencies['firebase-admin'];
			expect(range).toMatch(/\^12\./);
		});

		it('keeps the credential and Firestore API surface the codebase calls', () => {
			// jest's moduleNameMapper rewrites every `firebase-admin` specifier to
			// __mocks__/, including require.resolve, so load the real entry point by
			// path. Asserting the mock instead would defeat the purpose of the test.
			const realAdmin = require(path.join(
				REPO_ROOT,
				'node_modules/firebase-admin/lib/index.js',
			));
			expect(typeof realAdmin.initializeApp).toBe('function');
			expect(typeof realAdmin.credential.cert).toBe('function');
			expect(typeof realAdmin.credential.applicationDefault).toBe('function');
			expect(typeof realAdmin.firestore).toBe('function');
			expect(typeof realAdmin.firestore.FieldPath.documentId).toBe('function');
			expect(typeof realAdmin.firestore.FieldValue.serverTimestamp).toBe('function');
			expect(typeof realAdmin.auth).toBe('function');
			expect(typeof realAdmin.remoteConfig).toBe('function');
			expect(typeof realAdmin.appCheck).toBe('function');
		});

		it('reaches only the node-forge parser, never signature verification', () => {
			const credentialInternal = fs.readFileSync(
				path.join(REPO_ROOT, 'node_modules/firebase-admin/lib/app/credential-internal.js'),
				'utf8',
			);
			const forgeCalls = [...credentialInternal.matchAll(/forge\.\w+/g)].map((m) => m[0]);
			expect(new Set(forgeCalls)).toEqual(new Set(['forge.pki']));
			expect(credentialInternal).not.toMatch(/verify|createSignature/i);
		});
	});

	describe('auditConfig suppressions are strictly allowlisted and reachability-proven', () => {
		const EXPECTED_IGNORES = [
			'GHSA-86w9-cpqp-85rv',
			'GHSA-mhqm-9wj8-w7r4',
			'GHSA-jmj2-9c5q-vw73',
			'GHSA-hqgx-p3r3-2cfg',
			'GHSA-gvrf-jx37-rjv5',
			'GHSA-4pf9-5fpx-xmr6',
			'GHSA-3wwj-8j6r-q339',
			'GHSA-wpwg-r92p-fjjh',
			'GHSA-rgjp-p5j7-w36x',
			'GHSA-qv2w-fc3h-pm27',
			'GHSA-mpg7-vg3p-wc3m',
			'GHSA-ffhw-4r4q-5cwv',
			'GHSA-7c32-79xj-j3jp',
			'GHSA-xm6h-2993-3ch9',
			'GHSA-9hmx-4f52-v64x',
			'GHSA-9239-v992-p74f',
			'GHSA-5qxq-cgm8-6j7r',
			'GHSA-343g-5v7x-x325',
			'GHSA-25mm-r35j-6hgm',
			'GHSA-6wwr-g865-f46r',
			'GHSA-98v3-7xjr-fg83',
			'GHSA-72fp-85cc-g945',
		];

		it('ignores only the reachability-proven node-forge and tar archive-reading advisories', () => {
			const ignored = readOverrides()
				.split('ignoreGhsas:')[1]
				.split('ignoreCves:')[0]
				.split('\n')
				.map((line) => line.trim())
				.filter((line) => line.startsWith('- '))
				.map((line) => line.slice(2));
			expect(ignored).toEqual(EXPECTED_IGNORES);
		});

		it('records the reachability argument next to every ignore it justifies', () => {
			const workspaceYaml = readOverrides();
			expect(workspaceYaml).toMatch(/GHSA-86w9-cpqp-85rv[\s\S]{0,600}unreachable here/);
			expect(workspaceYaml).toMatch(
				/GHSA-mhqm-9wj8-w7r4[\s\S]{0,900}all six extraction-only paths are unreachable here/,
			);
		});
	});

	describe('the advisory gate itself', () => {
		it('does not run the registry-backed audit inside the default suite', () => {
			// docs/environment-configuration.md promises `pnpm test` needs no external
			// network. A live `pnpm audit` here would break that on any registry outage.
			const suite = fs.readFileSync(__filename, 'utf8');
			expect(suite).not.toContain(['child', 'process'].join('_'));
		});

		it('keeps the gate as a dedicated command that CI runs as its own step', () => {
			expect(readPackageJson().scripts['audit:gate']).toBe('node scripts/audit-advisories.js');
			expect(fs.existsSync(AUDIT_GATE_PATH)).toBe(true);
			expect(fs.readFileSync(CI_WORKFLOW_PATH, 'utf8')).toMatch(/run: pnpm run audit:gate/);
		});

		it('fails closed when the audit report is unparsable', () => {
			const gate = fs.readFileSync(AUDIT_GATE_PATH, 'utf8');
			expect(gate).toMatch(/no parsable report/);
			expect(gate).toMatch(/--ignore-registry-errors/);
		});
	});
});
