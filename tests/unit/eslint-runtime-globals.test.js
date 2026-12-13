const { execFileSync } = require('child_process');
const path = require('path');

it.each([
	['scripts/audit-advisories.js', ['require', 'process', '__dirname']],
	['scripts/generate-changelog.mjs', ['process']],
	['.agents/skills/langfuse-prompt-sync/scripts/sync-prompts.js', ['require', 'process', '__dirname']],
	['__mocks__/firebase-admin.js', ['require', 'module', 'jest']],
	['tests/integration/admin-auth-config.test.js', ['saveEnv', 'restoreEnv']],
	['src/openapi/swagger-initializer.js', ['window', 'SwaggerUIBundle', 'SwaggerUIStandalonePreset']],
	['src/admin/admin-request.js', ['window']],
	['tests/performance/load/k6-alert-pipeline.js', ['__ENV', '__VU', '__ITER', 'open']],
])('configures runtime globals for %s', (filePath, expected) => {
	const cli = path.join(process.cwd(), 'node_modules/eslint/bin/eslint.js');
	const config = JSON.parse(execFileSync(process.execPath, [cli, '--print-config', filePath], { encoding: 'utf8' }));
	for (const name of expected) expect(config.languageOptions.globals).toHaveProperty(name);
	expect(config.rules['no-undef'][0]).toBe(2);
});

it('parses k6 load scripts as modules', () => {
	const cli = path.join(process.cwd(), 'node_modules/eslint/bin/eslint.js');
	const config = JSON.parse(execFileSync(process.execPath, [cli, '--print-config', 'tests/performance/load/k6-alert-pipeline.js'], { encoding: 'utf8' }));
	expect(config.languageOptions.sourceType).toBe('module');
	for (const name of ['require', 'module', 'process', 'jest', 'describe']) {
		expect(config.languageOptions.globals).not.toHaveProperty(name);
	}
	expect(config.rules['no-unused-vars'][0]).toBe(0);
	for (const rule of ['no-var', 'curly', 'semi', 'quotes']) {
		expect(config.rules[rule][0]).toBe(2);
	}
});
