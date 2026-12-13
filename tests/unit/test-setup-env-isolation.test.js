'use strict';

const path = require('path');
const { execFileSync } = require('node:child_process');

const SETUP_PATH = path.resolve(__dirname, '../setup.js');

function runSimulatedSequentialSuites(env = {}) {
	const script = `
		globalThis.afterEach = () => {};
		globalThis.jest = {
			fn: (impl = () => {}) => {
				const mock = (...args) => impl(...args);
				mock.mockResolvedValue = () => mock;
				return mock;
			},
			mock: () => {},
			setTimeout: () => {},
		};
		const setupPath = ${JSON.stringify(SETUP_PATH)};
		require(setupPath);

		// Simulate Suite 1 mutating process.env at module or test scope
		process.env.LEAKED_SUITE_FLAG = 'true';
		process.env.WEBHOOK_API_KEY = 'leaked-secret';
		process.env.LOG_LEVEL = 'debug';
		delete process.env.SEARCH_MAX_RESULTS;
		delete process.env.BASELINE_HOST_VAR;

		// Simulate Jest starting Suite 2 in the same worker with a fresh module cache
		delete require.cache[require.resolve(setupPath)];
		require(setupPath);

		process.stdout.write(JSON.stringify({
			leakedFlag: process.env.LEAKED_SUITE_FLAG ?? null,
			webhookApiKeyType: typeof process.env.WEBHOOK_API_KEY,
			hasWebhookApiKeyProp: Object.prototype.hasOwnProperty.call(process.env, 'WEBHOOK_API_KEY'),
			logLevel: process.env.LOG_LEVEL,
			searchMaxResults: process.env.SEARCH_MAX_RESULTS,
			baselineHostVar: process.env.BASELINE_HOST_VAR,
			pristineFrozen: Object.isFrozen(globalThis.__PRISTINE_ENV__),
		}));
	`;

	const output = execFileSync(process.execPath, ['-e', script], {
		env: {
			PATH: process.env.PATH,
			BASELINE_HOST_VAR: 'keep-me',
			...env,
		},
		encoding: 'utf8',
	});

	return JSON.parse(output);
}

describe('tests/setup.js process.env isolation (#1371)', () => {
	it('resets process.env from a frozen pristine baseline between suites without leaking mutations', () => {
		const result = runSimulatedSequentialSuites();

		expect(result.leakedFlag).toBeNull();
		expect(result.webhookApiKeyType).toBe('undefined');
		expect(result.hasWebhookApiKeyProp).toBe(true);
		expect(result.logLevel).toBe('error');
		expect(result.searchMaxResults).toBe('3');
		expect(result.baselineHostVar).toBe('keep-me');
		expect(result.pristineFrozen).toBe(true);
	});

	it('preserves a startup LOG_LEVEL override across suites even if an earlier suite changed LOG_LEVEL', () => {
		const result = runSimulatedSequentialSuites({ LOG_LEVEL: 'warn' });

		expect(result.logLevel).toBe('warn');
	});
});
