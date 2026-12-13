/**
 * Workers bundle step (issue #1449).
 *
 * Wrangler's own bundler can resolve the whole Express dependency graph
 * except native addons: `@sentry/profiling-node` (via
 * `@sentry/node-cpu-profiler`) ships `.node` binaries for every platform
 * and esbuild fails with "No loader is configured for .node files".
 * CPU profiling is meaningless in the Workers runtime, so this build
 * stubs that single package and bundles everything else unchanged.
 * `SentryService` already treats a missing/unloadable profiling
 * integration as optional, so Node behaviour is unaffected.
 *
 * Run by Wrangler via the `[build] command` in wrangler.toml; the output
 * (`dist/index.mjs`) becomes the Worker entry point.
 */

import { build } from 'esbuild';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir as mkdirAsync } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Local prompt defaults are read from disk (`fs.readFileSync`) at module
// load on Node; the Workers runtime has no such files. Bundle their
// contents into the banner (see the transform below) so prompt
// resolution behaves identically on both targets.
function loadBundledPrompts() {
	const defaultsDir = path.join(here, '../../src/services/prompts/defaults');
	const prompts = {};
	for (const entry of readdirSync(defaultsDir)) {
		if (entry.endsWith('.txt')) {
			prompts[entry] = readFileSync(path.join(defaultsDir, entry), 'utf8');
		}
	}
	return prompts;
}
const bundledPrompts = loadBundledPrompts();
const bundledAliases = readFileSync(path.join(here, '../../src/services/symbols/aliases.json'), 'utf8');

// Request validators are precompiled at build time. `src/lib/requestValidator.js`
// compiles AJV validators from the OpenAPI schemas at module load on Node;
// workerd forbids the resulting `new Function` code generation, so the
// Workers bundle stubs `ajv/dist/2020` with a lookup over validators
// generated here (AJV standalone code, keyed by the exact schema JSON the
// runtime passes to `compile()`). Generation mirrors requestValidator's
// setup (same AJV options, same registered component schemas, same
// validated paths derived from its exported routeValidators) so inbound
// validation behavior is identical; it is verified against live AJV
// compilation in the PR evidence.
const GENERATED_VALIDATORS_PATH = path.join(here, '../../src/lib/.generated/validators.cjs');

function generateBundledValidators() {
	// Resolve ajv the same way requestValidator.js does at runtime.
	const repoRequire = createRequire(path.join(here, '../../src/lib/requestValidator.js'));
	const Ajv2020 = repoRequire('ajv/dist/2020');
	const addFormats = repoRequire('ajv-formats');
	const standalone = repoRequire('ajv/dist/standalone').default;
	const openApiSpec = repoRequire('../../src/openapi/openapi.json');
	const { routeValidators } = repoRequire('../../src/lib/requestValidator.js');

	const ajv = new Ajv2020({
		allErrors: false,
		coerceTypes: false,
		strict: false,
		code: { source: true },
	});
	addFormats(ajv);
	for (const [name, schema] of Object.entries(openApiSpec.components?.schemas || {})) {
		ajv.addSchema(schema, `#/components/schemas/${name}`);
	}

	function resolveRef(value) {
		let resolved = value;
		let depth = 0;
		while (resolved && typeof resolved === 'object' && typeof resolved.$ref === 'string') {
			if (!resolved.$ref.startsWith('#/')) throw new Error(`Workers build: non-local ref ${resolved.$ref}`);
			if (depth++ >= 8) throw new Error('Workers build: OpenAPI reference chain too deep');
			resolved = resolved.$ref.slice(2).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
				.reduce((current, key) => current && current[key], openApiSpec);
			if (!resolved) throw new Error(`Workers build: unresolved ref ${value.$ref}`);
		}
		return resolved;
	}

	const schemasByJson = new Map();
	for (const validatedPath of routeValidators.keys()) {
		const pathItem = openApiSpec.paths[validatedPath];
		const operation = pathItem?.post;
		const parameters = routeValidators.get(validatedPath).parameters || [];
		for (const parameter of parameters) {
			schemasByJson.set(JSON.stringify(parameter.schema), parameter.schema);
		}
		const requestBody = operation?.requestBody ? resolveRef(operation.requestBody) : null;
		for (const media of Object.values(requestBody?.content || {})) {
			if (media?.schema) schemasByJson.set(JSON.stringify(media.schema), media.schema);
		}
	}

	const parts = [];
	for (const [schemaJson, schema] of schemasByJson.entries()) {
		const compiled = ajv.compile(schema);
		const code = standalone(ajv, compiled);
		parts.push(`module.exports[${JSON.stringify(schemaJson)}] = (() => { const module = { exports: {} }; ${code} return module.exports; })();`);
	}
	return parts.join('\n');
}

await mkdirAsync(path.join(here, '../../src/lib/.generated'), { recursive: true });
writeFileSync(GENERATED_VALIDATORS_PATH, generateBundledValidators());

// `debug` is a transitive dependency (several versions under .pnpm), so
// resolve its browser build from the pnpm store instead of a fixed path.
function resolveDebugBrowserBuild() {
	const pnpmStore = path.join(here, '../../node_modules/.pnpm');
	const candidates = readdirSync(pnpmStore)
		.filter((entry) => entry.startsWith('debug@4.'))
		.map((entry) => path.join(pnpmStore, entry, 'node_modules/debug/src/browser.js'))
		.sort();
	if (candidates.length === 0) {
		throw new Error('Workers build: could not locate debug@4 browser build in node_modules/.pnpm');
	}
	return candidates[candidates.length - 1];
}

// Builtins whose `require()` calls are rewritten to the banner registry
// (see the banner below). `worker_threads`/`tty` are excluded: they are
// served by the stub plugin instead because workerd cannot import them
// at all.
const REGISTRY_BUILTINS = [
	'http', 'https', 'fs', 'path', 'events', 'stream', 'util', 'crypto',
	'url', 'os', 'zlib', 'querystring', 'buffer', 'assert', 'module',
	'net', 'tls', 'diagnostics_channel', 'process', 'timers',
	'string_decoder', 'readline', 'perf_hooks', 'async_hooks', 'dns',
	'fs/promises', 'stream/promises', 'stream/web', 'util/types',
	'timers/promises', 'readline/promises', 'punycode', 'console',
];
const REGISTRY_BUILTIN_PATTERN = new RegExp(
	`\\brequire\\(\\s*(['"])((?:node:)?(?:${REGISTRY_BUILTINS.join('|')}))\\1\\s*\\)`,
	'g',
);

const nativeStubPlugin = {
	name: 'workers-native-stubs',
	setup(buildApi) {
		// Rewrite `require('<builtin>')` in every JS/TS source file to
		// `__cabrosRequire('<builtin>')`. Wrangler re-bundles this output
		// and its nodejs_compat rewrite cannot see require() calls hidden
		// inside pre-bundled CommonJS wrappers (they become opaque
		// __require2 calls that fail in workerd); a plain identifier call
		// to the banner registry survives that pass untouched.
		buildApi.onLoad({ filter: /\.(?:js|mjs|cjs|ts)$/ }, async (args) => {
			if (args.path.includes('workers-stub')) return undefined;
			const { readFile } = await import('node:fs/promises');
			let contents;
			try {
				contents = await readFile(args.path, 'utf8');
			} catch {
				return undefined;
			}
			if (!contents.includes('require(')) return undefined;
			let transformed = contents.replace(
				REGISTRY_BUILTIN_PATTERN,
				(match, quote, specifier) => `__cabrosRequire(${quote}${specifier}${quote})`,
			);
			// Prompt defaults: prefer the build-time bundled contents
			// (banner global) over the filesystem read.
			if (args.path.endsWith('filePromptLoader.js')) {
				transformed = transformed.replace(
					"fs.readFileSync(filePath, 'utf8')",
					"(globalThis.__cabrosBundledPrompts?.[fileName] ?? fs.readFileSync(filePath, 'utf8'))",
				);
			}
			if (args.path.endsWith('aliasResolver.js')) {
				transformed = transformed.replace(
					"fs.readFileSync(ALIASES_FILE, 'utf8')",
					"(globalThis.__cabrosBundledAliases ?? fs.readFileSync(ALIASES_FILE, 'utf8'))",
				);
			}
			if (transformed === contents) return undefined;
			return { contents: transformed, loader: 'js' };
		});
		// The `debug` package's Node build requires `node:tty`, which the
		// Workers runtime does not provide. Its browser build is API
		// compatible for logging namespaces and has no tty/process deps.
		buildApi.onResolve({ filter: /^debug$/ }, () => ({
			path: resolveDebugBrowserBuild(),
		}));
		// Minimal stubs for node builtins the Workers runtime does not
		// provide but bundled dependencies touch at load time:
		// `import-in-the-middle` (via @sentry/node-core/OpenTelemetry)
		// destructures MessageChannel, and some logging helpers probe
		// `tty.isatty`. Neither capability exists in Workers; the stubs
		// preserve load-time behaviour without pretending to implement them.
		buildApi.onResolve({ filter: /^(node:)?worker_threads$/ }, () => ({
			path: 'worker-threads-stub',
			namespace: 'workers-stub',
		}));
		buildApi.onResolve({ filter: /^(node:)?tty$/ }, () => ({
			path: 'tty-stub',
			namespace: 'workers-stub',
		}));
		// firebase-admin requires `http2` at load and only connects when
		// an auth/token request is made. On Workers there is no http2
		// client; the stub lets the module load and makes any attempted
		// connect fail loudly so callers' existing fail-open paths apply.
		buildApi.onResolve({ filter: /^(node:)?http2$/ }, () => ({
			path: 'http2-stub',
			namespace: 'workers-stub',
		}));
		// google-auth-library (via @google/genai and firebase-admin)
		// requires child_process at load for gcloud ADC subprocess
		// discovery. Workers cannot spawn processes; the stub lets the
		// module load and reports an error through callbacks (or throws)
		// if discovery is ever attempted, which callers treat as
		// "no ADC available" and fail open.
		buildApi.onResolve({ filter: /^(node:)?child_process$/ }, () => ({
			path: 'child-process-stub',
			namespace: 'workers-stub',
		}));
		// `@sentry/node-core` subclasses OpenTelemetry's InstrumentationBase
		// for HTTP/fetch auto-instrumentation. The real package requires
		// node:fs and module-patching hooks that do not exist in Workers.
		// Stub the base class as a no-op: Sentry error capture keeps
		// working, auto-instrumentation spans simply are not created.
		buildApi.onResolve({ filter: /^@opentelemetry\/instrumentation$/ }, () => ({
			path: 'otel-instrumentation-stub',
			namespace: 'workers-stub',
		}));
		// The full @sentry/node SDK pulls OpenTelemetry instrumentation,
		// node:http/fs patches, and diagnostics channels into the bundle;
		// several of those builtins are unavailable or only reachable via
		// static imports in workerd, and the chain fails at load time.
		// On Workers, Sentry is a documented no-op (use Workers Logs /
		// observability instead): this stub implements exactly the
		// surface SentryService and expressErrorHandler call, with spans
		// executed through their callbacks so control flow is preserved.
		// Node/Render builds are unaffected — the stub exists only here.
		buildApi.onResolve({ filter: /^@sentry\/node$/ }, () => ({
			path: 'sentry-node-stub',
			namespace: 'workers-stub',
		}));
		// `depd` (via body-parser/express) wraps functions with
		// `new Function(...)` code generation, which workerd forbids.
		// Deprecation wrapping is warning-only, so pass functions and
		// properties through unchanged.
		buildApi.onResolve({ filter: /^depd$/ }, () => ({
			path: 'depd-stub',
			namespace: 'workers-stub',
		}));
		// AJV compiles validators with `new Function` at runtime, which
		// workerd forbids. Validators for the OpenAPI request schemas are
		// precompiled at build time (see generateBundledValidators above);
		// this stub serves them by exact schema JSON and throws on any
		// schema that was not precompiled, so validation can never
		// silently degrade to accept-everything.
		buildApi.onResolve({ filter: /^ajv\/dist\/2020$/ }, () => ({
			path: 'ajv2020-stub',
			namespace: 'workers-stub',
		}));
		buildApi.onResolve({ filter: /^@sentry\/profiling-node$/ }, () => ({
			path: 'sentry-profiling-stub',
			namespace: 'workers-stub',
		}));
		buildApi.onResolve({ filter: /^@sentry\/node-cpu-profiler$/ }, () => ({
			path: 'sentry-cpu-profiler-stub',
			namespace: 'workers-stub',
		}));
		buildApi.onLoad({ filter: /.*/, namespace: 'workers-stub' }, (args) => {
			if (args.path === 'ajv2020-stub') {
				return {
					resolveDir: path.dirname(GENERATED_VALIDATORS_PATH),
					contents: [
						`const __cabrosValidators = require(${JSON.stringify(GENERATED_VALIDATORS_PATH)});`,
						'class Ajv2020Stub {',
						'  constructor() { this.opts = { code: { source: true } }; this.schemas = {}; }',
						'  addSchema() {}',
						'  addFormat() {}',
						'  addKeyword() {}',
						'  getSchema() { return undefined; }',
						'  compile(schema) {',
						'    const key = JSON.stringify(schema);',
						'    const validate = __cabrosValidators[key];',
						'    if (!validate) throw new Error("Workers build: no precompiled AJV validator for schema " + key.slice(0, 120));',
						'    return validate;',
						'  }',
						'}',
						'module.exports = Ajv2020Stub;',
						'module.exports.default = Ajv2020Stub;',
					].join('\n'),
					loader: 'js',
				};
			}
			if (args.path === 'depd-stub') {
				return {
					contents: [
						'function depd() {',
						'  function deprecate() {}',
						'  deprecate.function = (fn) => fn;',
						'  deprecate.property = (obj) => obj;',
						'  return deprecate;',
						'}',
						'module.exports = depd;',
						'module.exports.default = depd;',
					].join('\n'),
					loader: 'js',
				};
			}
			if (args.path === 'sentry-node-stub') {
				return {
					contents: [
						'function createSpanStub() {',
						'  return { setAttribute() {}, setAttributes() {}, setStatus() {}, setName() {}, addEvent() {}, recordException() {}, end() {}, spanContext: () => ({ traceId: "", spanId: "" }), isRecording: () => false };',
						'}',
						'const api = {',
						'  init() {},',
						'  isEnabled: () => false,',
						'  captureException: () => "",',
						'  captureMessage: () => "",',
						'  captureEvent: () => "",',
						'  flush: async () => true,',
						'  close: async () => true,',
						'  setupExpressErrorHandler() {},',
						'  consoleLoggingIntegration: () => ({ name: "workers-stub-console-logging" }),',
						'  getActiveSpan: () => undefined,',
						'  getCurrentScope: () => ({ setTag() {}, setTags() {}, setExtra() {}, setExtras() {}, setContext() {}, setLevel() {}, setUser() {}, addEventProcessor() {} }),',
						'  withScope: (scopeOrCallback, maybeCallback) => { const cb = typeof scopeOrCallback === "function" ? scopeOrCallback : maybeCallback; return cb(api.getCurrentScope()); },',
						'  startInactiveSpan: () => createSpanStub(),',
						'  startSpan: (options, callback) => callback(createSpanStub()),',
						'  startSpanManual: (options, callback) => callback(createSpanStub()),',
						'  withActiveSpan: (span, callback) => callback(span),',
						'  metrics: { count() {}, distribution() {}, gauge() {}, set() {} },',
						'};',
						'module.exports = api;',
						'module.exports.default = api;',
					].join('\n'),
					loader: 'js',
				};
			}
			if (args.path === 'worker-threads-stub') {
				return {
					contents: [
						"const { EventEmitter } = __cabrosRequire('node:events');",
						'class MessagePort extends EventEmitter {}',
						'class MessageChannel {',
						'  constructor() { this.port1 = new MessagePort(); this.port2 = new MessagePort(); }',
						'}',
						'module.exports = { MessageChannel, MessagePort, isMainThread: true, threadId: 0, parentPort: null, Worker: class Worker { constructor() { throw new Error("worker_threads.Worker is not available in Cloudflare Workers"); } } };',
					].join('\n'),
					loader: 'js',
				};
			}
			if (args.path === 'otel-instrumentation-stub') {
				return {
					contents: [
						'class InstrumentationBase {',
						'  constructor(name, version, config) { this._name = name; this._version = version; this._config = config || {}; }',
						'  getConfig() { return this._config; }',
						'  _wrap() {}',
						'  _unwrap() {}',
						'  _requirePatch() {}',
						'  _init() {}',
						'  enable() {}',
						'  disable() {}',
						'}',
						'module.exports = { InstrumentationBase, isWrapped: () => false, registerInstrumentations: () => ({ disable() {} }), getInstanceByType: () => undefined };',
					].join('\n'),
					loader: 'js',
				};
			}
			if (args.path === 'child-process-stub') {
				return {
					contents: [
						'function unavailable(callback) { const error = new Error("child_process is not available in Cloudflare Workers"); if (typeof callback === "function") { callback(error); return undefined; } throw error; }',
						'function execLike() { const callback = arguments[arguments.length - 1]; return unavailable(typeof callback === "function" ? callback : undefined); }',
						'module.exports = { exec: execLike, execSync: unavailable, execFile: execLike, execFileSync: unavailable, spawn: unavailable, spawnSync: unavailable, fork: unavailable };',
					].join('\n'),
					loader: 'js',
				};
			}
			if (args.path === 'http2-stub') {
				return {
					contents: 'module.exports = { connect: () => { throw new Error("http2 is not available in Cloudflare Workers"); }, constants: {}, createServer: () => { throw new Error("http2 is not available in Cloudflare Workers"); } };',
					loader: 'js',
				};
			}
			if (args.path === 'tty-stub') {
				return {
					contents: 'module.exports = { isatty: () => false, WriteStream: class WriteStream {}, ReadStream: class ReadStream {} };',
					loader: 'js',
				};
			}
			return {
				contents: [
					'module.exports = {',
					'  nodeProfilingIntegration: () => null,',
					'  default: () => null,',
					'};',
				].join('\n'),
				loader: 'js',
			};
		});
	},
};

await mkdirAsync(path.join(here, 'dist'), { recursive: true });

await build({
	entryPoints: [path.join(here, 'src/index.mjs')],
	outfile: path.join(here, 'dist/index.mjs'),
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'es2022',
	external: ['cloudflare:node', 'cloudflare:workers'],
	plugins: [nativeStubPlugin],
	// CommonJS dependencies call `require()` for node builtins at runtime
	// (e.g. the `methods` package requiring `node:http` for Express).
	// workerd's dynamic-require registry only resolves builtins that were
	// statically imported into the bundle, so the banner statically
	// imports the common builtins and serves them from a registry,
	// falling back to createRequire for anything else. The stubs above
	// keep deliberately-unavailable builtins out of this path.
	banner: {
		js: [
			`globalThis.__cabrosBundledPrompts = ${JSON.stringify(bundledPrompts)};`,
			`globalThis.__cabrosBundledAliases = ${JSON.stringify(bundledAliases)};`,
			"import { createRequire as __cabrosCreateRequire } from 'node:module';",
			"import __cabrosHttp from 'node:http';",
			"import __cabrosHttps from 'node:https';",
			"import __cabrosFs from 'node:fs';",
			"import __cabrosPath from 'node:path';",
			"import __cabrosEvents from 'node:events';",
			"import __cabrosStream from 'node:stream';",
			"import __cabrosUtil from 'node:util';",
			"import __cabrosCrypto from 'node:crypto';",
			"import __cabrosUrl from 'node:url';",
			"import __cabrosOs from 'node:os';",
			"import __cabrosZlib from 'node:zlib';",
			"import __cabrosQuerystring from 'node:querystring';",
			"import __cabrosBuffer from 'node:buffer';",
			"import __cabrosAssert from 'node:assert';",
			"import __cabrosModule from 'node:module';",
			"import __cabrosNet from 'node:net';",
			"import __cabrosTls from 'node:tls';",
			"import __cabrosDiagnosticsChannel from 'node:diagnostics_channel';",
			"import __cabrosTimers from 'node:timers';",
			"import __cabrosStringDecoder from 'node:string_decoder';",
			"import __cabrosReadline from 'node:readline';",
			"import __cabrosPerfHooks from 'node:perf_hooks';",
			"import __cabrosAsyncHooks from 'node:async_hooks';",
			"import __cabrosDns from 'node:dns';",
			"import __cabrosFsPromises from 'node:fs/promises';",
			"import __cabrosStreamPromises from 'node:stream/promises';",
			"import __cabrosStreamWeb from 'node:stream/web';",
			"import __cabrosUtilTypes from 'node:util/types';",
			"import __cabrosTimersPromises from 'node:timers/promises';",
			"import __cabrosReadlinePromises from 'node:readline/promises';",
			"import __cabrosPunycode from 'node:punycode';",
			"const __dirname = '/';",
			"const __filename = '/index.mjs';",
			"const __cabrosPickDefault = (m) => (m && m.default) || m;",
			"const __cabrosBuiltinRegistry = {};",
			"for (const [__cabrosName, __cabrosMod] of Object.entries({ http: __cabrosHttp, https: __cabrosHttps, fs: __cabrosFs, path: __cabrosPath, events: __cabrosEvents, stream: __cabrosStream, util: __cabrosUtil, crypto: __cabrosCrypto, url: __cabrosUrl, os: __cabrosOs, zlib: __cabrosZlib, querystring: __cabrosQuerystring, buffer: __cabrosBuffer, assert: __cabrosAssert, module: __cabrosModule, net: __cabrosNet, tls: __cabrosTls, diagnostics_channel: __cabrosDiagnosticsChannel, timers: __cabrosTimers, string_decoder: __cabrosStringDecoder, readline: __cabrosReadline, perf_hooks: __cabrosPerfHooks, async_hooks: __cabrosAsyncHooks, dns: __cabrosDns, 'fs/promises': __cabrosFsPromises, 'stream/promises': __cabrosStreamPromises, 'stream/web': __cabrosStreamWeb, 'util/types': __cabrosUtilTypes, 'timers/promises': __cabrosTimersPromises, 'readline/promises': __cabrosReadlinePromises, punycode: __cabrosPunycode })) { const __cabrosResolved = __cabrosPickDefault(__cabrosMod); __cabrosBuiltinRegistry[__cabrosName] = __cabrosResolved; __cabrosBuiltinRegistry['node:' + __cabrosName] = __cabrosResolved; }",
			"__cabrosBuiltinRegistry.console = console;",
			"__cabrosBuiltinRegistry['node:console'] = console;",
			"__cabrosBuiltinRegistry.process = process;",
			"__cabrosBuiltinRegistry['node:process'] = process;",
			"const __cabrosRealRequire = __cabrosCreateRequire(import.meta.url || '/index.mjs');",
			"const __cabrosRequire = (id) => (__cabrosBuiltinRegistry[id] !== undefined ? __cabrosBuiltinRegistry[id] : __cabrosRealRequire(id));",
		].join('\n'),
	},
	logLevel: 'warning',
});
