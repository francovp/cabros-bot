'use strict';

const fs = require('fs');
const path = require('path');

describe('Render BullMQ job queue blueprint (#1117)', () => {
	const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');

	function serviceBlock(name) {
		const start = blueprint.indexOf(`\n  name: ${name}\n`);
		expect(start).toBeGreaterThan(-1);
		const nextService = blueprint.indexOf('\n- type: ', start);
		return nextService === -1 ? blueprint.slice(start) : blueprint.slice(start, nextService);
	}

	const QUEUE_CONTRACT_VARS = [
		'JOB_QUEUE_ATTEMPTS',
		'JOB_QUEUE_BACKOFF_MS',
		'JOB_QUEUE_CONCURRENCY',
		'JOB_QUEUE_CLAIM_LEASE_MS',
		'JOB_QUEUE_CONNECT_TIMEOUT_MS',
		'JOB_QUEUE_PROBE_TIMEOUT_MS',
	];

	it('declares the whole BullMQ queue contract on the web service', () => {
		// These were previously undeclared in render.yaml, so the queue ran on
		// invisible in-code defaults with no dashboard-visible way to change them.
		const web = serviceBlock('cabros-crypto-bot-telegram-iac');
		for (const key of QUEUE_CONTRACT_VARS) {
			expect(web).toContain(`- key: ${key}\n`);
		}
	});

	it('mirrors the queue contract onto the jobs worker so both sides agree', () => {
		// A fromService reference for a key the web service does not declare makes
		// a Render blueprint apply fail, so the two blocks have to move together.
		const worker = serviceBlock('cabros-crypto-bot-telegram-worker');
		for (const key of QUEUE_CONTRACT_VARS) {
			expect(worker).toContain(`- key: ${key}\n    fromService:`);
			expect(worker).toContain(`envVarKey: ${key}`);
		}
	});

	it('runs web and worker in firestore-poller mode without a broker (#710)', () => {
		// Issue #710: durable TradingView job execution must not depend on the paid
		// Key Value broker. The blueprint therefore declares the Redis-free
		// firestore-poller mode on BOTH services coherently — a split mode would
		// leave queued jobs with no consumer. Previews stay in local mode so a
		// throwaway PR deploy never queues against the production collection, and
		// the REDIS_URL wiring asserted below remains available for an operator
		// who later chooses the render-worker override on both services.
		const web = serviceBlock('cabros-crypto-bot-telegram-iac');
		const worker = serviceBlock('cabros-crypto-bot-telegram-worker');

		expect(web).toContain('- key: JOB_EXECUTION_MODE\n    value: firestore-poller');
		expect(web).toContain('- key: JOB_EXECUTION_MODE\n    value: firestore-poller\n    previewValue: local');
		expect(web).not.toContain('- key: JOB_EXECUTION_MODE\n    value: render-worker');
		expect(worker).toContain('- key: JOB_EXECUTION_MODE\n    value: firestore-poller');
		expect(worker).not.toContain('- key: JOB_EXECUTION_MODE\n    value: render-worker');
	});

	it('wires both services to the same Key Value broker', () => {
		for (const name of ['cabros-crypto-bot-telegram-iac', 'cabros-crypto-bot-telegram-worker']) {
			expect(serviceBlock(name)).toContain(
				'- key: REDIS_URL\n    fromService:\n      name: cabros-crypto-bot-telegram-queue\n      type: keyvalue\n      property: connectionString',
			);
		}
		expect(serviceBlock('cabros-crypto-bot-telegram-iac')).toContain('pnpm run build:changelog');
		expect(blueprint).toContain('maxmemoryPolicy: noeviction');
	});
});

describe('Render signal outcome worker blueprint', () => {
	it('defines an explicit paid worker with dedicated scheduler role', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');

		expect(blueprint).toContain('- type: worker');
		expect(blueprint).toContain('startCommand: corepack enable && pnpm run start:signal-outcome-worker');
		expect(blueprint).toContain('SIGNAL_OUTCOME_WORKER_ROLE');
		expect(blueprint).toContain('value: worker');
		expect(blueprint).toContain('plan: starter');
		expect(blueprint).toContain('maxShutdownDelaySeconds: 60');
		expect(blueprint).toContain('numInstances: 1');
		expect(blueprint).toContain('generation: off');
		expect(blueprint).toContain('- key: ENABLE_EQUITY_MARKET_DATA');
		expect(blueprint).toContain('- key: ENABLE_FIREBASE_REMOTE_CONFIG\n    value: \'true\'');
		expect(blueprint).toContain('- key: EQUITY_MARKET_DATA_PROVIDER');
		expect(blueprint).toContain('- key: TWELVE_DATA_API_KEY');
		expect(blueprint).toContain('- key: TWELVE_DATA_BASE_URL');
		expect(blueprint).toContain('- key: EQUITY_MARKET_DATA_TIMEOUT_MS');
	});

	it('passes Sentry opt-in settings to the worker without enabling them by default', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const workerBlueprint = blueprint.slice(blueprint.indexOf('- type: worker'));

		expect(workerBlueprint).toContain('- key: ENABLE_SENTRY\n    sync: false');
		expect(workerBlueprint).toContain('- key: SENTRY_DSN\n    sync: false');
		expect(workerBlueprint).not.toMatch(/- key: ENABLE_SENTRY\s+value:\s*['"]?true['"]?/);
	});

	// Issue #1110 enables signal outcome tracking in production. The flag gates
	// signal recording, the evaluation sweep and the whole /api/outcomes surface,
	// so it must be reviewable in the blueprint rather than dashboard-only.
	// Previews stay off: a preview would record and evaluate against the
	// production `tradingSignalOutcomes` collection.
	it('pins signal outcome tracking on the web service with previews off', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain(
			'- key: ENABLE_SIGNAL_OUTCOME_TRACKING\n    value: \'true\'\n    previewValue: \'false\'',
		);
	});

	// The web service sweeps and the dedicated worker below is the cutover target.
	// `SignalOutcomeService` claims the sweep with a Firestore lease, so only one of
	// them acts on a pending signal even while both are enabled.
	it('declares the web sweep role and the lease duration that keeps the sweep single-writer', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain('- key: SIGNAL_OUTCOME_WORKER_ROLE\n    value: web');
		expect(webBlueprint).toContain('- key: SIGNAL_OUTCOME_EVALUATION_LEASE_MS\n    value: 120000');
	});

	// Issue #1111 enables durable webhook idempotency in production. Previews share the
	// production Firestore project, so a preview that reserved keys would make a
	// throwaway deployment suppress real production replays.
	it('enables durable idempotency on the web service with previews off', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));
		const workerBlueprint = blueprint.slice(blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain(
			'- key: ENABLE_FIRESTORE_IDEMPOTENCY\n    value: \'true\'\n    previewValue: \'false\'',
		);
		// `IdempotencyStorageService` is reached only through the HTTP route layer in
		// `src/routes/index.js`; `worker.js` never mounts routes, so the worker keeps
		// the ephemeral default instead of opening a second writer on the collection.
		expect(workerBlueprint).not.toContain('ENABLE_FIRESTORE_IDEMPOTENCY');
	});

	// Issue #1180 pins durable news-monitor analysis records. The gate was already
	// true in the Render dashboard, so nothing in the repository said so — and
	// `ENABLE_FIRESTORE_NEWS_ANALYSIS` was simultaneously listed in the Remote Config
	// allow-list and published in the server template as `"false"`. Because a template
	// parameter's defaultValue is reported with source `remote`, that template entry
	// would have overridden this env var and silently re-disabled persistence the first
	// time a Remote Config load succeeded.
	it('enables durable news analysis on the web service with previews off', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));
		const workerBlueprint = blueprint.slice(blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain(
			'- key: ENABLE_FIRESTORE_NEWS_ANALYSIS\n    value: \'true\'\n    previewValue: \'false\'',
		);
		// Only the web service mounts /api/news-monitor. A worker declaration would be
		// either a second writer or a `fromService` mirror of nothing.
		expect(workerBlueprint).not.toContain('ENABLE_FIRESTORE_NEWS_ANALYSIS');
		// The retention window stays Remote Config eligible, so it is declared for
		// dashboard visibility only.
		expect(webBlueprint).toContain('- key: NEWS_ANALYSIS_RETENTION_DAYS\n    value: 30');
	});

	// Issue #1109 enables confluence enrichment in production. Both flags were already
	// present in the worker block as `fromService` mirrors of values the web service
	// never set, so the Blueprint looked configured while the only service that reaches
	// them — the one serving POST /api/webhook/alert — kept the `false` default.
	it('enables confluence enrichment on the web service with previews off', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain(
			'- key: ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT\n    value: \'true\'\n    previewValue: \'false\'',
		);
	});

	// MTF is a separate key, so it needs its own web-service declaration. Leaving it
	// as a worker-only mirror made the README's multi-timeframe / "partial" behaviour
	// unreachable from the merged Blueprint, because a `fromService` mirror whose
	// `envVarKey` source is never declared upstream resolves to nothing.
	it('enables the multi-timeframe follow-up call on the web service too', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain(
			'- key: ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME\n    value: \'true\'\n    previewValue: \'false\'',
		);
	});

	// A `fromService` mirror is only meaningful when the web service declares the key it
	// points at. Asserting the pair together is what stops the dangling-mirror shape from
	// coming back one key at a time.
	it.each([
		'ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT',
		'ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME',
	])('resolves the worker %s mirror to a real web-service value', key => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));
		const workerBlueprint = blueprint.slice(blueprint.indexOf('- type: worker'));

		expect(workerBlueprint).toContain(
			`- key: ${key}\n    fromService:\n      name: cabros-crypto-bot-telegram-iac\n      type: web\n      envVarKey: ${key}`,
		);
		expect(webBlueprint).toContain(`- key: ${key}\n    value: 'true'`);
	});

	// Issue #1179 enables symbol-analysis persistence in production. Previews share the
	// production Firestore project, so a preview that recorded analyses would write
	// throwaway rows into the collection the operator reads in `/api/symbol-analyses`.
	it('enables symbol analysis storage on the web service with previews off', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));
		const workerBlueprint = blueprint.slice(blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain(
			'- key: ENABLE_SYMBOL_ANALYSIS_STORAGE\n    value: \'true\'\n    previewValue: \'false\'',
		);
		// `recordAnalysis()` is reached only from the HTTP route layer in
		// `src/controllers/webhooks/handlers/symbolAnalysis/symbolAnalysis.js`; `worker.js`
		// never mounts routes, so the worker stays off instead of becoming a second writer.
		expect(workerBlueprint).not.toContain('ENABLE_SYMBOL_ANALYSIS_STORAGE');
	});

	// Issue #708 enables Twelve Data equity outcomes in production. The four keys
	// were declared only on the signal-outcome worker below, so the web service —
	// the process that records signals, resolves entry prices in `recordSignal()`,
	// and serves equity `/precio` lookups — kept the disabled default even with a
	// key in its dashboard (the dangling-mirror shape from #1109). Previews stay
	// off so a throwaway PR deploy cannot spend the production provider quota.
	it('enables equity market data on the web service with previews off', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain(
			'- key: ENABLE_EQUITY_MARKET_DATA\n    value: \'true\'\n    previewValue: \'false\'',
		);
		expect(webBlueprint).toContain('- key: EQUITY_MARKET_DATA_PROVIDER\n    value: twelve-data');
		expect(webBlueprint).toContain('- key: TWELVE_DATA_BASE_URL\n    value: https://api.twelvedata.com');
		expect(webBlueprint).toContain('- key: EQUITY_MARKET_DATA_TIMEOUT_MS\n    value: 5000');
		// The key is an operator secret: declared for dashboard visibility only,
		// never inlined into the blueprint.
		expect(webBlueprint).toContain('- key: TWELVE_DATA_API_KEY\n    sync: false');
		expect(webBlueprint).not.toMatch(/TWELVE_DATA_API_KEY\n\s+value:/);
	});

	it('declares the symbol analysis retention window so the TTL horizon is dashboard-visible', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const webBlueprint = blueprint.slice(0, blueprint.indexOf('- type: worker'));

		expect(webBlueprint).toContain('- key: SYMBOL_ANALYSIS_RETENTION_DAYS\n    value: 7');
	});
});

/**
 * Firebase Remote Config is a single project-wide server template read by every
 * process that calls `remoteConfigService.start()`. `getRuntimeConfig()` only
 * merges remote overrides when the gate is on, so a process that reads runtime
 * config with the gate off silently evaluates a *different* effective config
 * from one with the gate on. `SIGNAL_OUTCOME_RETENTION_DAYS` is the sharpest
 * case: the web service stamps `expiresAt` on Firestore documents while the
 * signal-outcome worker applies the same window when evaluating them, so a
 * split gate makes the two processes disagree about document lifecycle.
 *
 * These assertions therefore require the gate on every compute service that
 * starts the loader, not just on the web service.
 */
describe('Render Firebase Remote Config blueprint (issue #1113)', () => {
	const readBlueprint = () => fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');

	/**
	 * Slice one service block out of the blueprint by its `name:` so an
	 * assertion cannot be satisfied by a sibling service that happens to
	 * declare the same key.
	 */
	const serviceBlock = (blueprint, serviceName) => {
		const start = blueprint.indexOf(`  name: ${serviceName}\n`);
		expect(start).toBeGreaterThan(-1);
		const nextService = blueprint.indexOf('\n- type: ', start);
		return nextService === -1 ? blueprint.slice(start) : blueprint.slice(start, nextService);
	};

	const COMPUTE_SERVICES = [
		'cabros-crypto-bot-telegram-iac',
		'cabros-crypto-bot-telegram-worker',
		'cabros-crypto-bot-signal-outcome-worker',
	];

	it.each(COMPUTE_SERVICES)('enables the server template loader on %s', (serviceName) => {
		expect(serviceBlock(readBlueprint(), serviceName)).toContain(
			'- key: ENABLE_FIREBASE_REMOTE_CONFIG\n    value: \'true\'',
		);
	});

	it.each(COMPUTE_SERVICES)('does not leave %s dashboard-managed', (serviceName) => {
		// `sync: false` defers the value to the Render dashboard, so the shared
		// template would be read by an unknown subset of processes.
		expect(serviceBlock(readBlueprint(), serviceName)).not.toContain(
			'- key: ENABLE_FIREBASE_REMOTE_CONFIG\n    sync: false',
		);
	});

	it('keeps the flag off in pull-request previews', () => {
		const blueprint = readBlueprint();

		// Previews are throwaway environments. A preview must not honour the
		// production namespace, otherwise a PR deploy changes behaviour based on
		// production runtime tuning.
		for (const serviceName of COMPUTE_SERVICES) {
			const block = serviceBlock(blueprint, serviceName);
			if (!block.includes('- key: ENABLE_FIREBASE_REMOTE_CONFIG')) {
				continue;
			}
			expect(block).toContain('- key: ENABLE_FIREBASE_REMOTE_CONFIG\n    value: \'true\'\n    previewValue: \'false\'');
		}

		expect(serviceBlock(blueprint, 'cabros-crypto-bot-telegram-iac')).toContain(
			'- key: ENABLE_FIREBASE_REMOTE_CONFIG\n    value: \'true\'\n    previewValue: \'false\'',
		);
	});
});

const { JOB_EXECUTION_MIRRORED_KEYS } = require('../../scripts/sync-production-env');

describe('Render job worker env controls parity (#855)', () => {
	const readBlueprint = () => fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');

	const serviceBlock = (blueprint, serviceName) => {
		const start = blueprint.indexOf(`  name: ${serviceName}\n`);
		expect(start).toBeGreaterThan(-1);
		const nextService = blueprint.indexOf('\n- type: ', start);
		return nextService === -1 ? blueprint.slice(start) : blueprint.slice(start, nextService);
	};

	it.each(JOB_EXECUTION_MIRRORED_KEYS)(
		'declares %s on the web service so mirrors are never dangling',
		key => {
			const blueprint = readBlueprint();
			const web = serviceBlock(blueprint, 'cabros-crypto-bot-telegram-iac');
			expect(web).toContain(`- key: ${key}\n`);
		},
	);

	it.each(JOB_EXECUTION_MIRRORED_KEYS)(
		'mirrors %s onto the jobs worker via fromService',
		key => {
			const blueprint = readBlueprint();
			const worker = serviceBlock(blueprint, 'cabros-crypto-bot-telegram-worker');
			expect(worker).toContain(
				`- key: ${key}\n    fromService:\n      name: cabros-crypto-bot-telegram-iac\n      type: web\n      envVarKey: ${key}`,
			);
		},
	);
});

describe('Render blueprint envVar schema compatibility (#1344)', () => {
	const Ajv2020 = require('ajv/dist/2020');

	function stripYamlComment(rawLine) {
		let inSingle = false;
		let inDouble = false;
		for (let i = 0; i < rawLine.length; i += 1) {
			const ch = rawLine[i];
			if (ch === '\'' && !inDouble) {
				if (inSingle && rawLine[i + 1] === '\'') {
					i += 1;
					continue;
				}
				inSingle = !inSingle;
			} else if (ch === '"' && !inSingle) {
				if (rawLine[i - 1] !== '\\') {
					inDouble = !inDouble;
				}
			} else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(rawLine[i - 1]))) {
				return rawLine.slice(0, i);
			}
		}
		return rawLine;
	}

	function parseYamlScalar(rawScalar) {
		const trimmed = rawScalar.trim();
		if (
			(trimmed.startsWith('\'') && trimmed.endsWith('\'')) ||
			(trimmed.startsWith('"') && trimmed.endsWith('"'))
		) {
			const quote = trimmed[0];
			const inner = trimmed.slice(1, -1);
			return quote === '\'' ? inner.replace(/''/g, '\'') : inner;
		}
		if (/^(true|false|yes|no|on|off)$/i.test(trimmed)) {
			return /^(true|yes|on)$/i.test(trimmed);
		}
		if (/^(null|~)$/i.test(trimmed) || trimmed === '') {
			return null;
		}
		if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(trimmed)) {
			return Number(trimmed);
		}
		return trimmed;
	}

	function parseServiceEnvVars(blueprint) {
		const services = [];
		let section = null;
		let currentService = null;
		let envVarsIndent = -1;
		let currentEnvVar = null;

		const lines = blueprint.replace(/\r\n/g, '\n').split('\n');
		for (const rawLine of lines) {
			const line = stripYamlComment(rawLine).replace(/\s+$/, '');
			if (!line.trim()) {
				continue;
			}

			const indent = line.match(/^\s*/)[0].length;
			const trimmed = line.trim();

			if (indent === 0) {
				if (/^(services|envVarGroups):$/.test(trimmed)) {
					section = trimmed.slice(0, -1);
					currentService = null;
					envVarsIndent = -1;
					currentEnvVar = null;
					continue;
				}
				if (/^[a-zA-Z0-9_]+:/.test(trimmed)) {
					section = null;
					currentService = null;
					envVarsIndent = -1;
					currentEnvVar = null;
					continue;
				}
			}

			if (section !== 'services' && section !== 'envVarGroups') {
				continue;
			}

			if (indent <= 2 && /^- (type|name):\s*\S+/.test(trimmed)) {
				const nameMatch = trimmed.match(/^- name:\s*(.+)$/);
				currentService = { name: nameMatch ? parseYamlScalar(nameMatch[1]) : null, envVars: [] };
				services.push(currentService);
				envVarsIndent = -1;
				currentEnvVar = null;
				continue;
			}

			if (!currentService) {
				continue;
			}

			if (indent <= 4 && trimmed.startsWith('name:') && currentService.name === null) {
				currentService.name = parseYamlScalar(trimmed.slice('name:'.length));
				continue;
			}

			if (/^envVars:\s*$/.test(trimmed)) {
				envVarsIndent = indent;
				currentEnvVar = null;
				continue;
			}

			if (envVarsIndent !== -1 && indent <= envVarsIndent && !trimmed.startsWith('-')) {
				envVarsIndent = -1;
				currentEnvVar = null;
				continue;
			}

			if (envVarsIndent === -1) {
				continue;
			}

			if (trimmed.startsWith('- ')) {
				const keyMatch = trimmed.match(/^- key:\s*(.+)$/);
				currentEnvVar = keyMatch ? { key: parseYamlScalar(keyMatch[1]) } : null;
				if (currentEnvVar) {
					currentService.envVars.push(currentEnvVar);
				}
				continue;
			}

			if (!currentEnvVar) {
				continue;
			}

			const propMatch = trimmed.match(/^(value|previewValue|sync|generateValue):\s*(.*)$/);
			if (propMatch) {
				currentEnvVar[propMatch[1]] = parseYamlScalar(propMatch[2]);
			}
		}

		return services;
	}

	const envVarScalarSchema = {
		type: 'object',
		required: ['key'],
		properties: {
			key: { type: 'string' },
			value: { anyOf: [{ type: 'string' }, { type: 'number' }] },
			previewValue: { anyOf: [{ type: 'string' }, { type: 'number' }] },
			sync: { type: 'boolean' },
			generateValue: { type: 'boolean' },
		},
	};

	it('quotes boolean envVar value and previewValue entries as strings for Render JSON Schema', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		const services = parseServiceEnvVars(blueprint);
		const ajv = new Ajv2020({ strict: false, allErrors: true });
		const validateEnvVar = ajv.compile(envVarScalarSchema);

		let validatedEnvVars = 0;
		const failures = [];
		for (const service of services) {
			for (const envVar of service.envVars) {
				validatedEnvVars += 1;
				if (!validateEnvVar(envVar)) {
					failures.push({
						service: service.name,
						key: envVar.key,
						valueType: typeof envVar.value,
						previewValueType: typeof envVar.previewValue,
						errors: validateEnvVar.errors.map((err) => `${err.instancePath || '/'} ${err.message}`),
					});
				}
			}
		}

		expect(services.length).toBeGreaterThanOrEqual(3);
		expect(validatedEnvVars).toBeGreaterThan(0);
		expect(failures).toEqual([]);
	});

	it('keeps non-envVar YAML booleans such as previewsEnabled and sync unquoted', () => {
		const blueprint = fs.readFileSync(path.join(__dirname, '../../render.yaml'), 'utf8');
		expect(blueprint).toMatch(/^previewsEnabled: true$/m);
		expect(blueprint).toMatch(/^ {2}pullRequestPreviewsEnabled: true$/m);
		expect(blueprint).toMatch(/^ {4}sync: false$/m);
	});
});
