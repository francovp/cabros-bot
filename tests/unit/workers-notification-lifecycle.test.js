const esbuild = require('esbuild');
const vm = require('vm');
const path = require('path');

async function loadWorker(stubs) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(__dirname, '../../workers/api/src/index.mjs')],
		bundle: true,
		platform: 'node',
		format: 'cjs',
		write: false,
		plugins: [{
			name: 'worker-dependencies',
			setup(build) {
				build.onResolve({ filter: /.*/ }, (args) => {
					if (args.kind === 'entry-point') return undefined;
					return { path: args.path, namespace: 'stub' };
				});
				build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
					contents: `module.exports = globalThis.stubs[${JSON.stringify(args.path)}];`,
					loader: 'js',
				}));
			},
		}],
	});
	const sandbox = { module: { exports: {} }, exports: {}, process: { env: {} }, console, stubs };
	vm.runInNewContext(result.outputFiles[0].text, sandbox);
	return sandbox.module.exports.default;
}

test('a fast first request keeps notification initialization alive', async () => {
	let finishValidation;
	const validation = new Promise((resolve) => { finishValidation = resolve; });
	const readiness = { begin: jest.fn(), markReady: jest.fn(), fail: jest.fn() };
	const stubs = {
		'cloudflare:node': { httpServerHandler: () => ({ fetch: async () => 'healthy' }) },
		'cloudflare:workers': { env: {} },
		'../../../instrument.js': {},
		'../../../src/lib/bootstrapReadiness.js': readiness,
		'../../../app.js': { use: jest.fn(), listen: jest.fn() },
		'../../../src/routes/index.js': { getRoutes: () => () => {} },
		'../../../src/lib/workersTarget.js': { workersRouteGate: () => {}, deploymentTargetHeader: () => {} },
		'../../../src/controllers/webhooks/handlers/alert/alert.js': { initializeNotificationServices: jest.fn(() => validation) },
		'@sentry/node': { setupExpressErrorHandler: () => {} },
		'../../../src/lib/expressErrorHandler.js': () => {},
	};
	const worker = await loadWorker(stubs);
	const context = { waitUntil: jest.fn() };
	expect(await worker.fetch(new Request('https://example.test/healthcheck'), {}, context)).toBe('healthy');
	expect(context.waitUntil).toHaveBeenCalledTimes(1);
	const retained = context.waitUntil.mock.calls[0][0];
	const secondContext = { waitUntil: jest.fn() };
	expect(await worker.fetch(new Request('https://example.test/healthcheck'), {}, secondContext)).toBe('healthy');
	expect(stubs['../../../src/controllers/webhooks/handlers/alert/alert.js'].initializeNotificationServices).toHaveBeenCalledTimes(1);
	expect(readiness.markReady).not.toHaveBeenCalled();
	finishValidation();
	await retained;
	expect(readiness.markReady).toHaveBeenCalledWith('notificationServices');
});
