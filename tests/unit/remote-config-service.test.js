const fs = require('fs');
const path = require('path');

const admin = require('firebase-admin');
const alertStorageService = require('../../src/services/storage/AlertStorageService');
const { isFirestoreConfigured } = require('../../src/services/storage/firestoreConfig');
const sentryService = require('../../src/services/monitoring/SentryService');
const notificationManagerBootstrap = require('../../src/services/notification/NotificationManagerBootstrap');
const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');

jest.mock('firebase-admin', () => ({
	remoteConfig: jest.fn(),
}));

jest.mock('../../src/services/storage/AlertStorageService', () => ({
	getFirestore: jest.fn(),
}));

jest.mock('../../src/services/storage/firestoreConfig', () => ({
	isFirestoreConfigured: jest.fn(() => true),
}));

jest.mock('../../src/services/monitoring/SentryService', () => ({
	captureExternalFailure: jest.fn(() => ({ captured: true })),
}));

jest.mock('../../src/services/notification/NotificationManagerBootstrap', () => ({
	getInitialized: jest.fn(() => null),
}));

describe('RemoteConfigService', () => {
	let savedEnv;
	it('validates opt-in alert coalescing defaults, bounds and template parity', () => {
		const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));
		for (const [key, value] of Object.entries({ ENABLE_ALERT_COALESCE: false, ALERT_COALESCE_WINDOW_MS: 5000 })) {
			expect(remoteConfigService.PARAMETER_SCHEMA[key].defaultValue).toBe(value);
			expect(template.parameters[key].defaultValue).toEqual({ useInAppDefault: true });
			expect(remoteConfigService.getRuntimeConfig()[key]).toBe(value);
		}
		process.env.ALERT_COALESCE_WINDOW_MS = '1.5';
		expect(remoteConfigService.getRuntimeConfig().ALERT_COALESCE_WINDOW_MS).toBe(5000);
		process.env.ALERT_COALESCE_WINDOW_MS = '60001';
		expect(remoteConfigService.getRuntimeConfig().ALERT_COALESCE_WINDOW_MS).toBe(5000);
		process.env.ENABLE_ALERT_COALESCE = 'true';
		process.env.ALERT_COALESCE_WINDOW_MS = '1000';
		expect(remoteConfigService.getRuntimeConfig().ENABLE_ALERT_COALESCE).toBe(true);
		expect(remoteConfigService.getRuntimeConfig().ALERT_COALESCE_WINDOW_MS).toBe(1000);
	});

	it('bounds scanner sizing settings and publishes both template defaults', () => {
		const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));
		for (const [key, value] of Object.entries({ SCANNER_ATR_MULTIPLIER: 2, SCANNER_ACCOUNT_RISK_PCT: 1 })) {
			expect(remoteConfigService.PARAMETER_SCHEMA[key].defaultValue).toBe(value);
			expect(template.parameters[key].defaultValue.value).toBe(String(value));
		}
		process.env.SCANNER_ATR_MULTIPLIER = 'Infinity';
		process.env.SCANNER_ACCOUNT_RISK_PCT = '200';
		expect(remoteConfigService.getRuntimeConfig().SCANNER_ATR_MULTIPLIER).toBe(2);
		expect(remoteConfigService.getRuntimeConfig().SCANNER_ACCOUNT_RISK_PCT).toBe(1);
	});

	beforeEach(() => {
		savedEnv = { ...process.env };
		Object.keys(process.env).forEach((key) => delete process.env[key]);
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'false';
		process.env.WORKER_STARTUP_JITTER_MS = '0';
		process.env.NEWS_ALERT_THRESHOLD = '0.7';
		process.env.TRADINGVIEW_MCP_TIMEOUT_MS = '12000';
		process.env.SIGNAL_OUTCOME_WINDOWS = '1h,4h,1D,1W';
		process.env.SIGNAL_OUTCOME_WINDOW_LABELS = '';
		jest.clearAllMocks();
		isFirestoreConfigured.mockReturnValue(true);
		remoteConfigService._resetForTesting();
	});

	afterEach(() => {
		remoteConfigService.stop();
		Object.keys(process.env).forEach((key) => delete process.env[key]);
		Object.assign(process.env, savedEnv);
	});

	function mockTemplate(values, { versionNumber = '7', load = jest.fn().mockResolvedValue(undefined) } = {}) {
		const template = {
			load,
			evaluate: jest.fn(() => ({
				getNumber: jest.fn((key) => values[key]),
				getBoolean: jest.fn((key) => values[key]),
				getValue: jest.fn((key) => ({
					getSource: jest.fn(() => Object.prototype.hasOwnProperty.call(values, key) ? 'remote' : 'default'),
					asString: jest.fn(() => String(values[key] ?? '')),
				})),
			})),
			toJSON: jest.fn(() => ({ version: { versionNumber } })),
		};
		const initServerTemplate = jest.fn(() => template);
		admin.remoteConfig.mockReturnValue({ initServerTemplate });
		return { template, initServerTemplate };
	}

	it('keeps circuit breaker defaults in app code so only explicit remote values override them', () => {
		const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));
		const defaults = {
			TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD: 5,
			TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS: 600000,
			CIRCUIT_BREAKER_THRESHOLD: 5,
			CIRCUIT_BREAKER_COOLDOWN_MS: 60000,
		};

		for (const [key, defaultValue] of Object.entries(defaults)) {
			expect(remoteConfigService.PARAMETER_SCHEMA[key].defaultValue).toBe(defaultValue);
			expect(template.parameters[key].defaultValue).toEqual({ useInAppDefault: true });
		}
	});

	it('loads news/scanner runtime defaults without publishing startup or worker gates', async () => {
		const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));
		const values = {
			NEWS_SYMBOLS_CRYPTO: 'ETHUSDT, SOLUSDT', NEWS_SYMBOLS_STOCKS: '',
			MARKET_SCANNER_DEFAULT_EXCHANGE: 'NYSE ARCA', MARKET_SCANNER_TIMEOUT_MS: 12000,
		};
		for (const key of Object.keys(values)) {
			expect(template.parameters[key].defaultValue).toEqual({ useInAppDefault: true });
		}
		for (const key of ['ENABLE_NEWS_MONITOR', 'ENABLE_NEWS_MONITOR_TEST_MODE', 'SCANNER_PRESET_SCHEDULER_WORKER_ROLE']) {
			expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty(key);
			expect(template.parameters).not.toHaveProperty(key);
		}
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.NEWS_SYMBOLS_STOCKS = 'AAPL';
		mockTemplate(values);
		alertStorageService.getFirestore.mockReturnValue({});
		await remoteConfigService.start();
		for (const [key, value] of Object.entries(values)) {
			expect(remoteConfigService.getRemoteOverride(key)).toBe(value);
		}
	});

	it.each([999, 120001, 1.5, 'invalid'])(
		'ignores an invalid published scanner timeout %s while preserving its environment budget', async (value) => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.MARKET_SCANNER_TIMEOUT_MS = '5000';
			mockTemplate({ MARKET_SCANNER_TIMEOUT_MS: value, MARKET_SCANNER_DEFAULT_EXCHANGE: '   ' });
			alertStorageService.getFirestore.mockReturnValue({});
			await remoteConfigService.start();
			expect(remoteConfigService.getRemoteOverride('MARKET_SCANNER_TIMEOUT_MS')).toBeUndefined();
			expect(remoteConfigService.getRemoteOverride('MARKET_SCANNER_DEFAULT_EXCHANGE')).toBeUndefined();
		},
	);

	it('keeps environment behavior and performs no fetch when disabled', async () => {
		await remoteConfigService.start();

		expect(remoteConfigService.getRuntimeConfig().NEWS_ALERT_THRESHOLD).toBe(0.7);
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_TIMEOUT_MS).toBe(12000);
		expect(admin.remoteConfig).not.toHaveBeenCalled();
	});

	it('delays Remote Config startup by its configured jitter and cancels pending startup on stop', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WORKER_STARTUP_JITTER_MS = '1000';
		process.env.REMOTE_CONFIG_REFRESH_JITTER_MS = '50';
		const load = jest.fn().mockResolvedValue(undefined);
		mockTemplate({}, { load });
		alertStorageService.getFirestore.mockReturnValue({});
		jest.useFakeTimers();
		const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(50);

		try {
			const startPromise = remoteConfigService.start();
			expect(load).not.toHaveBeenCalled();
			await jest.advanceTimersByTimeAsync(49);
			expect(load).not.toHaveBeenCalled();
			remoteConfigService.stop();
			await jest.advanceTimersByTimeAsync(1);
			await expect(startPromise).resolves.toBe(false);
			expect(load).not.toHaveBeenCalled();
		} finally {
			remoteConfigService.stop();
			randomIntSpy.mockRestore();
			jest.useRealTimers();
		}
	});

	it('cancels the referenced startup jitter timer immediately when stopped', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WORKER_STARTUP_JITTER_MS = '1000';
		process.env.REMOTE_CONFIG_REFRESH_JITTER_MS = '50';
		const load = jest.fn().mockResolvedValue(undefined);
		mockTemplate({}, { load });
		alertStorageService.getFirestore.mockReturnValue({});
		jest.useFakeTimers();
		const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(50);

		let startPromise;
		try {
			startPromise = remoteConfigService.start();
			expect(jest.getTimerCount()).toBe(1);

			remoteConfigService.stop();
			expect(jest.getTimerCount()).toBe(0);
			await expect(startPromise).resolves.toBe(false);
			expect(load).not.toHaveBeenCalled();
		} finally {
			remoteConfigService.stop();
			if (jest.getTimerCount() > 0) {
				await jest.runOnlyPendingTimersAsync();
			}
			randomIntSpy.mockRestore();
			jest.useRealTimers();
		}
	});

	it('loads the template only after Remote Config startup jitter expires', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WORKER_STARTUP_JITTER_MS = '1000';
		process.env.REMOTE_CONFIG_REFRESH_JITTER_MS = '50';
		const load = jest.fn().mockResolvedValue(undefined);
		mockTemplate({}, { load });
		alertStorageService.getFirestore.mockReturnValue({});
		jest.useFakeTimers();
		const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(50);

		try {
			const startPromise = remoteConfigService.start();
			expect(load).not.toHaveBeenCalled();
			await jest.advanceTimersByTimeAsync(49);
			expect(load).not.toHaveBeenCalled();
			await jest.advanceTimersByTimeAsync(1);
			await expect(startPromise).resolves.toBe(true);
			expect(load).toHaveBeenCalledTimes(1);
		} finally {
			remoteConfigService.stop();
			randomIntSpy.mockRestore();
			jest.useRealTimers();
		}
	});

	it('applies the published Remote Config jitter to its first scheduled refresh', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WORKER_STARTUP_JITTER_MS = '1000';
		process.env.FIREBASE_REMOTE_CONFIG_REFRESH_INTERVAL_MS = '1000';
		const load = jest.fn().mockResolvedValue(undefined);
		mockTemplate({ REMOTE_CONFIG_REFRESH_JITTER_MS: 50 }, { load });
		alertStorageService.getFirestore.mockReturnValue({});
		jest.useFakeTimers();
		const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(25);

		try {
			const startPromise = remoteConfigService.start();
			await jest.advanceTimersByTimeAsync(25);
			await expect(startPromise).resolves.toBe(true);
			expect(load).toHaveBeenCalledTimes(1);

			await jest.advanceTimersByTimeAsync(1024);
			expect(load).toHaveBeenCalledTimes(1);
			await jest.advanceTimersByTimeAsync(1);
			expect(load).toHaveBeenCalledTimes(2);
			await jest.advanceTimersByTimeAsync(1000);
			expect(load).toHaveBeenCalledTimes(3);
		} finally {
			remoteConfigService.stop();
			randomIntSpy.mockRestore();
			jest.useRealTimers();
		}
	});

	it('uses the global fallback for the first scheduled refresh when its override is absent', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WORKER_STARTUP_JITTER_MS = '1000';
		process.env.FIREBASE_REMOTE_CONFIG_REFRESH_INTERVAL_MS = '1000';
		const load = jest.fn().mockResolvedValue(undefined);
		mockTemplate({}, { load });
		alertStorageService.getFirestore.mockReturnValue({});
		jest.useFakeTimers();
		const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt')
			.mockReturnValueOnce(50)
			.mockReturnValueOnce(25);

		try {
			const startPromise = remoteConfigService.start();
			await jest.advanceTimersByTimeAsync(50);
			await expect(startPromise).resolves.toBe(true);
			expect(load).toHaveBeenCalledTimes(1);
			expect(randomIntSpy).toHaveBeenNthCalledWith(2, 0, 1001);

			await jest.advanceTimersByTimeAsync(1024);
			expect(load).toHaveBeenCalledTimes(1);
			await jest.advanceTimersByTimeAsync(1);
			expect(load).toHaveBeenCalledTimes(2);
		} finally {
			remoteConfigService.stop();
			randomIntSpy.mockRestore();
			jest.useRealTimers();
		}
	});

	it('lets global zero disable a published Remote Config refresh jitter', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WORKER_STARTUP_JITTER_MS = '0';
		process.env.FIREBASE_REMOTE_CONFIG_REFRESH_INTERVAL_MS = '1000';
		const load = jest.fn().mockResolvedValue(undefined);
		mockTemplate({ REMOTE_CONFIG_REFRESH_JITTER_MS: 50 }, { load });
		alertStorageService.getFirestore.mockReturnValue({});
		jest.useFakeTimers();
		const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(25);

		try {
			await expect(remoteConfigService.start()).resolves.toBe(true);
			expect(randomIntSpy).not.toHaveBeenCalled();
			await jest.advanceTimersByTimeAsync(1000);
			expect(load).toHaveBeenCalledTimes(2);
		} finally {
			remoteConfigService.stop();
			randomIntSpy.mockRestore();
			jest.useRealTimers();
		}
	});

	it('resolves the generic message limit to the bounded environment value or safe default', () => {
		expect(remoteConfigService.getRuntimeConfig().GENERIC_MESSAGE_MAX_LENGTH).toBe(4000);

		process.env.GENERIC_MESSAGE_MAX_LENGTH = '1';
		expect(remoteConfigService.getRuntimeConfig().GENERIC_MESSAGE_MAX_LENGTH).toBe(1);

		process.env.GENERIC_MESSAGE_MAX_LENGTH = '20000';
		expect(remoteConfigService.getRuntimeConfig().GENERIC_MESSAGE_MAX_LENGTH).toBe(20000);

		['not-a-number', '0', '20001', '1.5', '-1'].forEach((value) => {
			process.env.GENERIC_MESSAGE_MAX_LENGTH = value;
			expect(remoteConfigService.getRuntimeConfig().GENERIC_MESSAGE_MAX_LENGTH).toBe(4000);
		});
	});

	it('uses a fresh Remote Config generic message limit over the environment fallback', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.GENERIC_MESSAGE_MAX_LENGTH = '5000';
		mockTemplate({ GENERIC_MESSAGE_MAX_LENGTH: 7500 });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig().GENERIC_MESSAGE_MAX_LENGTH).toBe(7500);
	});

	it('ignores an invalid Remote Config generic message limit and preserves the environment value', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.GENERIC_MESSAGE_MAX_LENGTH = '5000';
		mockTemplate({ GENERIC_MESSAGE_MAX_LENGTH: 20001 });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig().GENERIC_MESSAGE_MAX_LENGTH).toBe(5000);
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	it('supports the request-time alert decision audit gate in environment and Remote Config', async () => {
		expect(remoteConfigService.PARAMETER_SCHEMA.ENABLE_ALERT_DECISION_AUDIT).toEqual({
			type: 'boolean',
			defaultValue: false,
		});
		expect(remoteConfigService.getRuntimeConfig().ENABLE_ALERT_DECISION_AUDIT).toBe(false);

		process.env.ENABLE_ALERT_DECISION_AUDIT = 'true';
		expect(remoteConfigService.getRuntimeConfig().ENABLE_ALERT_DECISION_AUDIT).toBe(true);

		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({ ENABLE_ALERT_DECISION_AUDIT: false });
		alertStorageService.getFirestore.mockReturnValue({});
		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig().ENABLE_ALERT_DECISION_AUDIT).toBe(false);
	});

	it('falls back to bounded defaults for invalid TradingView MCP environment values', () => {
		[
			['TRADINGVIEW_MCP_TIMEOUT_MS', 'not-a-number', 12000],
			['TRADINGVIEW_MCP_MAX_RETRIES', '0', 3],
			['TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS', 'Infinity', 12000],
			['EXPANDED_ANALYSIS_ALERT_CONCURRENCY', '0', 3],
			['EXPANDED_ANALYSIS_ALERT_CONCURRENCY', '11', 3],
			['TRADINGVIEW_MCP_TIMEOUT_MS', '999', 12000],
			['TRADINGVIEW_MCP_MAX_RETRIES', '6', 3],
			['TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS', '-1', 12000],
			['REQUEST_TIMEOUT_MS', 'not-a-number', 30000],
			['REQUEST_TIMEOUT_MS', '999', 30000],
			['REQUEST_TIMEOUT_MS', '120001', 30000],
			['ALERT_SCHEDULER_INTERVAL_MS', 'not-a-number', 60000],
			['ALERT_SCHEDULER_INTERVAL_MS', '500', 60000],
			['ALERT_SCHEDULER_INTERVAL_MS', '4000000', 60000],
			['ALERT_SCHEDULER_BATCH_LIMIT', '0', 10],
			['ALERT_SCHEDULER_BATCH_LIMIT', '101', 10],
			['TRADINGVIEW_MCP_CACHE_TTL_MS', '9999', 90000],
			['TRADINGVIEW_MCP_CACHE_TTL_MS', '600001', 90000],
			['SYMBOL_ANALYSIS_MIN_RISK_REWARD_RATIO', 'not-a-number', 1.5],
			['SYMBOL_ANALYSIS_MIN_RISK_REWARD_RATIO', '0', 1.5],
			['SYMBOL_ANALYSIS_MIN_RISK_REWARD_RATIO', '20', 1.5],
		].forEach(([key, value, expected]) => {
			process.env[key] = value;
			expect(remoteConfigService.getRuntimeConfig()[key]).toBe(expected);
		});
	});

	it('preserves valid TradingView MCP cache environment settings', () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		process.env.TRADINGVIEW_MCP_CACHE_TTL_MS = '120000';

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			ENABLE_TRADINGVIEW_MCP_CACHE: true,
			TRADINGVIEW_MCP_CACHE_TTL_MS: 120000,
		}));
	});

	it('preserves valid environment values when Remote Config is disabled', async () => {
		process.env.NEWS_ALERT_THRESHOLD = '1.5';
		process.env.NEWS_TIMEOUT_MS = '180000';
		process.env.NEWS_GEMINI_CONCURRENCY = '9';
		process.env.TRADINGVIEW_MCP_TIMEOUT_MS = '15000';
		process.env.TRADINGVIEW_MCP_MAX_RETRIES = '4';
		process.env.TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS = '20000';
		process.env.EXPANDED_ANALYSIS_ALERT_CONCURRENCY = '2';
		process.env.REQUEST_TIMEOUT_MS = '45000';
		process.env.SYMBOL_ANALYSIS_MIN_RISK_REWARD_RATIO = '2.5';

		await remoteConfigService.start();

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			NEWS_ALERT_THRESHOLD: 1.5,
			NEWS_TIMEOUT_MS: 180000,
			NEWS_GEMINI_CONCURRENCY: 9,
			TRADINGVIEW_MCP_TIMEOUT_MS: 15000,
			TRADINGVIEW_MCP_MAX_RETRIES: 4,
			TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS: 20000,
			EXPANDED_ANALYSIS_ALERT_CONCURRENCY: 2,
			REQUEST_TIMEOUT_MS: 45000,
			SYMBOL_ANALYSIS_MIN_RISK_REWARD_RATIO: 2.5,
		}));
	});

	it('accepts the documented TradingView MCP environment boundaries', () => {
		process.env.TRADINGVIEW_MCP_TIMEOUT_MS = '1000';
		process.env.TRADINGVIEW_MCP_MAX_RETRIES = '5';
		process.env.TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS = '120000';

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			TRADINGVIEW_MCP_TIMEOUT_MS: 1000,
			TRADINGVIEW_MCP_MAX_RETRIES: 5,
			TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS: 120000,
		}));
	});

	it('preserves environment values above Remote Config override bounds', () => {
		process.env.WEBHOOK_IDEMPOTENCY_TTL_MS = '604800000';

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			WEBHOOK_IDEMPOTENCY_TTL_MS: 604800000,
		}));
	});

	it('rejects out-of-range remote overrides without discarding environment values', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WEBHOOK_IDEMPOTENCY_TTL_MS = '604800000';
		mockTemplate({
			WEBHOOK_IDEMPOTENCY_TTL_MS: 604800001,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			WEBHOOK_IDEMPOTENCY_TTL_MS: 604800000,
		}));
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	it('rejects invalid remote entry-price chains and preserves the environment chain', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'binance';
		mockTemplate({ SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES: 'wat' });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig().SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES).toBe('binance');
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	/**
	 * `firebase-remote-config-template.json` publishes
	 * `SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES` with an intentional empty default,
	 * which is exactly that parameter's schema default. A blank remote value
	 * carries no tuning, so it must not be reported as a misconfiguration: once
	 * the production template is published this would otherwise pin
	 * `lastErrorCategory: "invalid_value"` on every load and make a genuinely
	 * malformed value indistinguishable from the shipped default.
	 */
	it('treats a blank remote value as no override instead of an invalid value', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = '';
		const template = JSON.parse(fs.readFileSync(
			path.join(__dirname, '../../firebase-remote-config-template.json'),
			'utf8',
		));
		mockTemplate({
			SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES: '',
			NEWS_ALERT_THRESHOLD: 0.75,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		expect(template.parameters.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES.defaultValue.value).toBe('');
		await remoteConfigService.loadNow();

		expect(remoteConfigService.getStatus().lastErrorCategory).toBeNull();
		expect(remoteConfigService.getStatus().ready).toBe(true);
		expect(remoteConfigService.getStatus().source).toBe('remote');
		expect(remoteConfigService.getRuntimeConfig().NEWS_ALERT_THRESHOLD).toBe(0.75);
	});

	it('applies validated allow-listed values and records safe template metadata', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{"not-a-secret":"redacted-in-test"}';
		const { template, initServerTemplate } = mockTemplate({
			NEWS_ALERT_THRESHOLD: 0.85,
			TRADINGVIEW_MCP_TIMEOUT_MS: 15000,
			ENABLE_MESSAGE_FOOTER_METADATA: false,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(template.load).toHaveBeenCalledTimes(1);
		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			NEWS_ALERT_THRESHOLD: 0.85,
			TRADINGVIEW_MCP_TIMEOUT_MS: 15000,
			ENABLE_MESSAGE_FOOTER_METADATA: false,
		}));
		expect(initServerTemplate).toHaveBeenCalledWith(expect.objectContaining({
			defaultConfig: expect.objectContaining({ NEWS_ALERT_THRESHOLD: '0.7' }),
		}));
		const defaultConfig = initServerTemplate.mock.calls[0][0].defaultConfig;
		expect(defaultConfig).not.toHaveProperty('FIREBASE_SERVICE_ACCOUNT_JSON');
		expect(remoteConfigService.getStatus()).toEqual(expect.objectContaining({
			enabled: true,
			source: 'remote',
			templateVersion: '7',
			lastErrorCategory: null,
			lastSuccessfulLoad: expect.any(String),
		}));

		remoteConfigService.getRuntimeConfig();
		remoteConfigService.getRuntimeConfig();
		expect(template.load).toHaveBeenCalledTimes(1);
	});

	it('rejects out-of-range remote values and preserves environment fallbacks', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.NEWS_ALERT_THRESHOLD = '0.65';
		process.env.TRADINGVIEW_MCP_TIMEOUT_MS = '9000';
		mockTemplate({
			NEWS_ALERT_THRESHOLD: 1.5,
			TRADINGVIEW_MCP_TIMEOUT_MS: -1,
			NEWS_GEMINI_QUOTA_MAX_RETRIES: Number.NaN,
			WEBHOOK_API_KEY: 'must-never-be-read',
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			NEWS_ALERT_THRESHOLD: 0.65,
			TRADINGVIEW_MCP_TIMEOUT_MS: 9000,
		}));
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	it('validates raw remote values before typed coercion', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.NEWS_ALERT_THRESHOLD = '0.65';
		process.env.ENABLE_MESSAGE_FOOTER_METADATA = 'true';
		const template = {
			load: jest.fn().mockResolvedValue(undefined),
			evaluate: jest.fn(() => ({
				getNumber: jest.fn(() => 0),
				getBoolean: jest.fn(() => false),
				getValue: jest.fn((key) => {
					const rawValues = {
						NEWS_ALERT_THRESHOLD: 'not-a-number',
						ENABLE_MESSAGE_FOOTER_METADATA: 'not-a-boolean',
					};
					const rawValue = rawValues[key];
					return {
						getSource: jest.fn(() => rawValue === undefined ? 'default' : 'remote'),
						asString: jest.fn(() => rawValue ?? ''),
					};
				}),
			})),
			toJSON: jest.fn(() => ({ version: { versionNumber: '8' } })),
		};
		admin.remoteConfig.mockReturnValue({ initServerTemplate: jest.fn(() => template) });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			NEWS_ALERT_THRESHOLD: 0.65,
			ENABLE_MESSAGE_FOOTER_METADATA: true,
			NEWS_GEMINI_CONCURRENCY: Infinity,
		}));
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	it('fails open when the Remote Config template load rejects', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		const load = jest.fn().mockRejectedValue(new Error('permission denied'));
		mockTemplate({}, { load });
		alertStorageService.getFirestore.mockReturnValue({});

		await expect(remoteConfigService.loadNow()).resolves.toBe(false);

		expect(remoteConfigService.getRuntimeConfig().NEWS_ALERT_THRESHOLD).toBe(0.7);
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('load_failed');
	});

	it('fails open on load timeout and expires cached overrides', async () => {
		jest.useFakeTimers();
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.FIREBASE_REMOTE_CONFIG_MAX_AGE_MS = '10';
		const load = jest.fn(() => new Promise(() => {}));
		mockTemplate({ NEWS_ALERT_THRESHOLD: 0.9 }, { load });
		alertStorageService.getFirestore.mockReturnValue({});

		const loadPromise = remoteConfigService.loadNow({ timeoutMs: 5 });
		await jest.advanceTimersByTimeAsync(5);
		await loadPromise;

		expect(remoteConfigService.getRuntimeConfig().NEWS_ALERT_THRESHOLD).toBe(0.7);
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('timeout');

		remoteConfigService._setRemoteOverridesForTesting({ NEWS_ALERT_THRESHOLD: 0.9 }, Date.now());
		expect(remoteConfigService.getRuntimeConfig().NEWS_ALERT_THRESHOLD).toBe(0.9);
		jest.advanceTimersByTime(11);
		expect(remoteConfigService.getRuntimeConfig().NEWS_ALERT_THRESHOLD).toBe(0.7);
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('stale');
		jest.useRealTimers();
	});

	it('validates string enum parameters like TRADINGVIEW_MCP_DEFAULT_TIMEFRAME', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			TRADINGVIEW_MCP_DEFAULT_TIMEFRAME: '15m',
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_DEFAULT_TIMEFRAME).toBe('15m');

		// Invalid enum value should be rejected and fall back to env/default
		mockTemplate({
			TRADINGVIEW_MCP_DEFAULT_TIMEFRAME: 'invalid-timeframe',
		});
		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_DEFAULT_TIMEFRAME).toBe('1h');
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	it('applies the TradingView default exchange from Remote Config with environment fallback', async () => {
		process.env.TRADINGVIEW_MCP_DEFAULT_EXCHANGE = 'NYSE';
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_DEFAULT_EXCHANGE).toBe('NYSE');

		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({ TRADINGVIEW_MCP_DEFAULT_EXCHANGE: 'NASDAQ' });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_DEFAULT_EXCHANGE).toBe('NASDAQ');

		mockTemplate({ TRADINGVIEW_MCP_DEFAULT_EXCHANGE: '   ' });
		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_DEFAULT_EXCHANGE).toBe('NYSE');

		mockTemplate({ TRADINGVIEW_MCP_DEFAULT_EXCHANGE: 'NASDAQ:NVDA' });
		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_DEFAULT_EXCHANGE).toBe('NYSE');
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');

		mockTemplate({ TRADINGVIEW_MCP_DEFAULT_EXCHANGE: '.' });
		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().TRADINGVIEW_MCP_DEFAULT_EXCHANGE).toBe('NYSE');
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	it('validates and applies expanded operational parameters from remote config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			GROUNDING_MAX_SOURCES: 5,
			GROUNDING_TIMEOUT_MS: 45000,
			GROUNDING_MAX_LENGTH: 3000,
			ALERT_GROUNDING_COALESCE_MS: 2500,
			NEWS_CACHE_TTL_HOURS: 12,
			BINANCE_FETCH_TIMEOUT_MS: 8000,
			EXPANDED_ANALYSIS_ALERT_TIMEOUT_MS: 90000,
			EXPANDED_ANALYSIS_ALERT_CONCURRENCY: 4,
			DISCORD_MAX_RETRIES: 5,
			DISCORD_FALLBACK_RETRY_DELAY_MS: 1000,
			DISCORD_MAX_RETRY_DELAY_MS: 8000,
			DISCORD_MAX_TOTAL_RETRY_WAIT_MS: 20000,
			WEBHOOK_IDEMPOTENCY_TTL_MS: 600000,
			JOB_CALLBACK_RETRY_DELAY_MS: 2500,
			JOB_POLL_INTERVAL_MS: 20000,
			SIGNAL_OUTCOME_EVALUATION_BATCH_LIMIT: 100,
			SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS: 60000,
			SIGNAL_OUTCOME_MAX_RETRY_ATTEMPTS: 5,
			SIGNAL_OUTCOME_MAX_RETRY_AGE_MS: 1209600000,
			EQUITY_MARKET_DATA_RPM: 12,
			NOTIFICATION_REDRIVE_INTERVAL_MS: 120000,
			NOTIFICATION_REDRIVE_BATCH_LIMIT: 75,
			NOTIFICATION_REDRIVE_MAX_ATTEMPTS: 8,
			NOTIFICATION_REDRIVE_MAX_AGE_MS: 7200000,
			TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD: 10,
			TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS: 300000,
			TRADINGVIEW_MCP_PAGE_COOLDOWN_MS: 1800000,
			CIRCUIT_BREAKER_THRESHOLD: 8,
			CIRCUIT_BREAKER_COOLDOWN_MS: 45000,
			PRICE_CACHE_TTL_MS_CRYPTO: 30000,
			PRICE_CACHE_TTL_MS_EQUITY: 120000,
			PRICE_CACHE_MAX_ENTRIES_PER_BUCKET: 512,
			NEWS_MAX_ALERTS_PER_BATCH: 15,
			NEWS_MAX_ALERTS_PER_WINDOW: 30,
			NEWS_MAX_ALERTS_PER_WINDOW_MS: 600000,
			NEWS_GEMINI_QUOTA_MAX_COOLDOWN_MS: 3600000,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.NEWS_MAX_ALERTS_PER_BATCH).toBe(15);
		expect(config.NEWS_MAX_ALERTS_PER_WINDOW).toBe(30);
		expect(config.NEWS_MAX_ALERTS_PER_WINDOW_MS).toBe(600000);
		expect(config.NEWS_GEMINI_QUOTA_MAX_COOLDOWN_MS).toBe(3600000);
		expect(config.GROUNDING_MAX_SOURCES).toBe(5);
		expect(config.GROUNDING_TIMEOUT_MS).toBe(45000);
		expect(config.GROUNDING_MAX_LENGTH).toBe(3000);
		expect(config.ALERT_GROUNDING_COALESCE_MS).toBe(2500);
		expect(config.NEWS_CACHE_TTL_HOURS).toBe(12);
		expect(config.BINANCE_FETCH_TIMEOUT_MS).toBe(8000);
		expect(config.EXPANDED_ANALYSIS_ALERT_TIMEOUT_MS).toBe(90000);
		expect(config.EXPANDED_ANALYSIS_ALERT_CONCURRENCY).toBe(4);
		expect(config.DISCORD_MAX_RETRIES).toBe(5);
		expect(config.DISCORD_FALLBACK_RETRY_DELAY_MS).toBe(1000);
		expect(config.DISCORD_MAX_RETRY_DELAY_MS).toBe(8000);
		expect(config.DISCORD_MAX_TOTAL_RETRY_WAIT_MS).toBe(20000);
		expect(config.WEBHOOK_IDEMPOTENCY_TTL_MS).toBe(600000);
		expect(config.JOB_CALLBACK_RETRY_DELAY_MS).toBe(2500);
		expect(config.JOB_POLL_INTERVAL_MS).toBe(20000);
		expect(config.SIGNAL_OUTCOME_EVALUATION_BATCH_LIMIT).toBe(100);
		expect(config.SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS).toBe(60000);
		expect(config.SIGNAL_OUTCOME_MAX_RETRY_ATTEMPTS).toBe(5);
		expect(config.SIGNAL_OUTCOME_MAX_RETRY_AGE_MS).toBe(1209600000);
		expect(config.EQUITY_MARKET_DATA_RPM).toBe(12);
		expect(config.NOTIFICATION_REDRIVE_INTERVAL_MS).toBe(120000);
		expect(config.NOTIFICATION_REDRIVE_BATCH_LIMIT).toBe(75);
		expect(config.NOTIFICATION_REDRIVE_MAX_ATTEMPTS).toBe(8);
		expect(config.NOTIFICATION_REDRIVE_MAX_AGE_MS).toBe(7200000);
		expect(config.TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD).toBe(10);
		expect(config.TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS).toBe(300000);
		expect(config.TRADINGVIEW_MCP_PAGE_COOLDOWN_MS).toBe(1800000);
		expect(config.CIRCUIT_BREAKER_THRESHOLD).toBe(8);
		expect(config.CIRCUIT_BREAKER_COOLDOWN_MS).toBe(45000);
		expect(config.PRICE_CACHE_TTL_MS_CRYPTO).toBe(30000);
		expect(config.PRICE_CACHE_TTL_MS_EQUITY).toBe(120000);
		expect(config.PRICE_CACHE_MAX_ENTRIES_PER_BUCKET).toBe(512);
	});

	it('supports configurable signal outcome windows and labels in Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			SIGNAL_OUTCOME_WINDOWS: '5m,1h,1M',
			SIGNAL_OUTCOME_WINDOW_LABELS: '{"5m":"5 minutos","1h":"1 hora","1M":"1 mes"}',
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			SIGNAL_OUTCOME_WINDOWS: '5m,1h,1M',
			SIGNAL_OUTCOME_WINDOW_LABELS: '{"5m":"5 minutos","1h":"1 hora","1M":"1 mes"}',
		}));
	});

	it('validates and applies safe request-time feature flags from remote config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			ENABLE_GEMINI_GROUNDING: true,
			ENABLE_TRADINGVIEW_MCP_ENRICHMENT: true,
			ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION: true,
			ENABLE_MARKET_SCANNER: true,
			ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP: true,
			ENABLE_ALERT_HTF_RENDER: false,
			ENABLE_SYMBOL_ANALYSIS_MULTI_AGENT: true,
			ENABLE_FIRESTORE_CHAT_PREFERENCES: true,
			CHAT_PREFERENCES_RETENTION_DAYS: 45,
			CHAT_PREFERENCES_CACHE_TTL_MS: 30000,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.ENABLE_GEMINI_GROUNDING).toBe(true);
		expect(config.ENABLE_TRADINGVIEW_MCP_ENRICHMENT).toBe(true);
		expect(config.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION).toBe(true);
		expect(config.ENABLE_MARKET_SCANNER).toBe(true);
		expect(config.ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP).toBe(true);
		expect(config.ENABLE_ALERT_HTF_RENDER).toBe(false);
		expect(config.ENABLE_SYMBOL_ANALYSIS_MULTI_AGENT).toBe(true);
		expect(config.ENABLE_FIRESTORE_CHAT_PREFERENCES).toBe(true);
		expect(config.CHAT_PREFERENCES_RETENTION_DAYS).toBe(45);
		expect(config.CHAT_PREFERENCES_CACHE_TTL_MS).toBe(30000);
	});

	it('supports alert model selectors while keeping credentials and provider routing environment-only', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.GEMINI_MODEL_NAME = 'env-primary';
		process.env.GEMINI_MODEL_NAME_FALLBACK = 'env-fallback';
		process.env.GROUNDING_MODEL_NAME = 'env-grounding';
		mockTemplate({
			GEMINI_MODEL_NAME: 'remote-primary',
			GEMINI_MODEL_NAME_FALLBACK: 'remote-fallback',
			GROUNDING_MODEL_NAME: 'remote-grounding',
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			GEMINI_MODEL_NAME: 'remote-primary',
			GEMINI_MODEL_NAME_FALLBACK: 'remote-fallback',
			GROUNDING_MODEL_NAME: 'remote-grounding',
		}));
		for (const key of ['GEMINI_MODEL_NAME', 'GEMINI_MODEL_NAME_FALLBACK', 'GROUNDING_MODEL_NAME']) {
			expect(remoteConfigService.PARAMETER_SCHEMA[key]).toEqual(expect.objectContaining({ type: 'string' }));
		}
		for (const key of ['GEMINI_API_KEY', 'BRAVE_SEARCH_API_KEY', 'BRAVE_SEARCH_ENDPOINT', 'FORCE_BRAVE_SEARCH']) {
			expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty(key);
		}

		const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));
		for (const key of ['GEMINI_MODEL_NAME', 'GEMINI_MODEL_NAME_FALLBACK', 'GROUNDING_MODEL_NAME']) {
			expect(template.parameters[key]).toEqual(expect.objectContaining({
				defaultValue: { useInAppDefault: true },
				valueType: 'STRING',
			}));
		}
		for (const key of ['GEMINI_API_KEY', 'BRAVE_SEARCH_API_KEY', 'BRAVE_SEARCH_ENDPOINT', 'FORCE_BRAVE_SEARCH']) {
			expect(template.parameters).not.toHaveProperty(key);
		}

		mockTemplate({
			GEMINI_MODEL_NAME: 'invalid model name',
			GEMINI_MODEL_NAME_FALLBACK: 'invalid fallback',
			GROUNDING_MODEL_NAME: 'invalid grounding model',
		});
		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig()).toEqual(expect.objectContaining({
			GEMINI_MODEL_NAME: 'env-primary',
			GEMINI_MODEL_NAME_FALLBACK: 'env-fallback',
			GROUNDING_MODEL_NAME: 'env-grounding',
		}));
		expect(remoteConfigService.getStatus().lastErrorCategory).toBe('invalid_value');
	});

	it('keeps the startup-only signal outcome cadence out of Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.SIGNAL_OUTCOME_EVALUATION_INTERVAL_MS = '60000';
		mockTemplate({ SIGNAL_OUTCOME_EVALUATION_INTERVAL_MS: 120000 });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('SIGNAL_OUTCOME_EVALUATION_INTERVAL_MS');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('SIGNAL_OUTCOME_EVALUATION_INTERVAL_MS');
	});

	it('keeps test-alert security controls and enablement gate out of Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.ENABLE_TEST_ALERT = 'true';
		process.env.TEST_ALERT_DAILY_LIMIT = '30';
		mockTemplate({ ENABLE_TEST_ALERT: false, TEST_ALERT_DAILY_LIMIT: 50 });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('ENABLE_TEST_ALERT');
		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('TEST_ALERT_DAILY_LIMIT');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('ENABLE_TEST_ALERT');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('TEST_ALERT_DAILY_LIMIT');
	});

	it('keeps the request-time signal outcome entry-price chain eligible for Remote Config', () => {
		process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'mcp,binance,gemini';

		expect(remoteConfigService.PARAMETER_SCHEMA.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES).toEqual(expect.objectContaining({
			type: 'string',
			defaultValue: '',
		}));
		expect(remoteConfigService.getRuntimeConfig().SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES).toBe('mcp,binance,gemini');
	});

	it('enforces bounds on new operational parameters in env parsing', () => {
		process.env.GROUNDING_MAX_SOURCES = '50'; // max 20
		process.env.GROUNDING_TIMEOUT_MS = '-5'; // min 1
		process.env.BINANCE_FETCH_TIMEOUT_MS = '100000'; // max 60000
		process.env.DISCORD_MAX_RETRIES = '-1'; // min 0
		process.env.TRADINGVIEW_MCP_DEFAULT_TIMEFRAME = 'unknown'; // invalid enum
		process.env.TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD = '0'; // min 1
		process.env.TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS = '500'; // min 1000
		process.env.TRADINGVIEW_MCP_PAGE_COOLDOWN_MS = '999999999'; // max 86400000
		process.env.SIGNAL_OUTCOME_MAX_RETRY_ATTEMPTS = '25'; // max 20
		process.env.SIGNAL_OUTCOME_MAX_RETRY_AGE_MS = '3000000000'; // max 2592000000
		process.env.SIGNAL_OUTCOME_RETENTION_DAYS = '5000'; // max 3650
		process.env.EQUITY_MARKET_DATA_RPM = '2000'; // max 1200
		process.env.PRICE_CACHE_TTL_MS_CRYPTO = '-5'; // min 1000
		process.env.PRICE_CACHE_TTL_MS_EQUITY = '999999'; // max 600000
		process.env.PRICE_CACHE_MAX_ENTRIES_PER_BUCKET = '0'; // min 1
		process.env.URL_SHORTENER_CACHE_MAX_ENTRIES = '500000'; // max 100000
		process.env.URL_SHORTENER_SERVICE_FAILURES_MAX_ENTRIES = '2000'; // max 1024

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.GROUNDING_MAX_SOURCES).toBe(3); // fallback to default
		expect(config.GROUNDING_TIMEOUT_MS).toBe(30000); // fallback to default
		expect(config.BINANCE_FETCH_TIMEOUT_MS).toBe(5000); // fallback to default
		expect(config.DISCORD_MAX_RETRIES).toBe(2); // fallback to default
		expect(config.TRADINGVIEW_MCP_DEFAULT_TIMEFRAME).toBe('1h'); // fallback to default
		expect(config.TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD).toBe(5); // fallback to default
		expect(config.TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS).toBe(600000); // fallback to default
		expect(config.TRADINGVIEW_MCP_PAGE_COOLDOWN_MS).toBe(3600000); // fallback to default
		expect(config.SIGNAL_OUTCOME_MAX_RETRY_ATTEMPTS).toBe(3); // fallback to default
		expect(config.SIGNAL_OUTCOME_MAX_RETRY_AGE_MS).toBe(604800000); // fallback to default
		expect(config.SIGNAL_OUTCOME_RETENTION_DAYS).toBe(365); // fallback to default
		expect(config.EQUITY_MARKET_DATA_RPM).toBe(8); // fallback to default
		expect(config.PRICE_CACHE_TTL_MS_CRYPTO).toBe(15000); // fallback to default
		expect(config.PRICE_CACHE_TTL_MS_EQUITY).toBe(60000); // fallback to default
		expect(config.PRICE_CACHE_MAX_ENTRIES_PER_BUCKET).toBe(256); // fallback to default
		expect(config.URL_SHORTENER_CACHE_MAX_ENTRIES).toBe(1000); // fallback to default
		expect(config.URL_SHORTENER_SERVICE_FAILURES_MAX_ENTRIES).toBe(32); // fallback to default
	});

	it('validates chart attachment parameters and falls back on out-of-range values', () => {
		process.env.CHART_RENDER_TIMEOUT_MS = '50'; // min 100
		process.env.CHART_CACHE_TTL_SECONDS = '999999'; // max 86400

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.CHART_RENDER_TIMEOUT_MS).toBe(5000); // fallback to default
		expect(config.CHART_CACHE_TTL_SECONDS).toBe(300); // fallback to default
	});

	it('accepts in-range chart attachment environment values including the boundaries', () => {
		process.env.CHART_RENDER_TIMEOUT_MS = '100'; // min boundary
		process.env.CHART_CACHE_TTL_SECONDS = '0'; // 0 disables caching

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.CHART_RENDER_TIMEOUT_MS).toBe(100);
		expect(config.CHART_CACHE_TTL_SECONDS).toBe(0);
	});

	it('supports chart attachment tuning via Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			ENABLE_CHART_ATTACHMENTS: true,
			CHART_RENDER_TIMEOUT_MS: 2500,
			CHART_CACHE_TTL_SECONDS: 60,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.ENABLE_CHART_ATTACHMENTS).toBe(true);
		expect(config.CHART_RENDER_TIMEOUT_MS).toBe(2500);
		expect(config.CHART_CACHE_TTL_SECONDS).toBe(60);
	});

	it('rejects out-of-range chart overrides from Remote Config and keeps the environment value', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.CHART_RENDER_TIMEOUT_MS = '4000';
		mockTemplate({ CHART_RENDER_TIMEOUT_MS: 10, CHART_CACHE_TTL_SECONDS: 999999 });
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.CHART_RENDER_TIMEOUT_MS).toBe(4000); // invalid override rejected
		expect(config.CHART_CACHE_TTL_SECONDS).toBe(300); // invalid override rejected
	});

	it('supports ZERO_CHANNEL_ALERT_COOLDOWN_MS and ENABLE_API_ONLY_MODE via Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			ZERO_CHANNEL_ALERT_COOLDOWN_MS: 600000,
			ADMIN_PAGE_DEDUP_TTL_MS: 120000,
			ENABLE_API_ONLY_MODE: true,
			SIGNAL_OUTCOME_RETENTION_DAYS: 180,
			URL_SHORTENER_CACHE_MAX_ENTRIES: 2000,
			URL_SHORTENER_SERVICE_FAILURES_MAX_ENTRIES: 64,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.ZERO_CHANNEL_ALERT_COOLDOWN_MS).toBe(600000);
		expect(config.ADMIN_PAGE_DEDUP_TTL_MS).toBe(120000);
		expect(config.ENABLE_API_ONLY_MODE).toBe(true);
		expect(config.SIGNAL_OUTCOME_RETENTION_DAYS).toBe(180);
		expect(config.URL_SHORTENER_CACHE_MAX_ENTRIES).toBe(2000);
		expect(config.URL_SHORTENER_SERVICE_FAILURES_MAX_ENTRIES).toBe(64);
	});

	it('validates and applies Admin SSE operational parameters and keeps enablement gate out', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.ADMIN_SSE_MAX_CLIENT_CONNECTIONS = '3';
		process.env.ADMIN_SSE_MAX_TOTAL_CONNECTIONS = '50';
		process.env.ADMIN_SSE_HEARTBEAT_MS = '20000';
		process.env.ADMIN_SSE_DRAIN_TIMEOUT_MS = '10000';
		mockTemplate({
			ADMIN_SSE_MAX_CLIENT_CONNECTIONS: 8,
			ADMIN_SSE_MAX_TOTAL_CONNECTIONS: 200,
			ADMIN_SSE_HEARTBEAT_MS: 15000,
			ADMIN_SSE_DRAIN_TIMEOUT_MS: 5000,
			ENABLE_ADMIN_SSE: true,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.ADMIN_SSE_MAX_CLIENT_CONNECTIONS).toBe(8);
		expect(config.ADMIN_SSE_MAX_TOTAL_CONNECTIONS).toBe(200);
		expect(config.ADMIN_SSE_HEARTBEAT_MS).toBe(15000);
		expect(config.ADMIN_SSE_DRAIN_TIMEOUT_MS).toBe(5000);

		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('ENABLE_ADMIN_SSE');
		expect(config).not.toHaveProperty('ENABLE_ADMIN_SSE');
	});

	it('supports job queue and scanner scheduler parameters via Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			SCANNER_PRESET_SCHEDULER_LEASE_MS: 180000,
			JOB_QUEUE_ATTEMPTS: 8,
			JOB_QUEUE_BACKOFF_MS: 45000,
			JOB_QUEUE_CONCURRENCY: 4,
			JOB_QUEUE_CLAIM_LEASE_MS: 90000,
			JOB_QUEUE_CONNECT_TIMEOUT_MS: 8000,
			JOB_QUEUE_PROBE_TIMEOUT_MS: 10000,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.SCANNER_PRESET_SCHEDULER_LEASE_MS).toBe(180000);
		expect(config.JOB_QUEUE_ATTEMPTS).toBe(8);
		expect(config.JOB_QUEUE_BACKOFF_MS).toBe(45000);
		expect(config.JOB_QUEUE_CONCURRENCY).toBe(4);
		expect(config.JOB_QUEUE_CLAIM_LEASE_MS).toBe(90000);
		expect(config.JOB_QUEUE_CONNECT_TIMEOUT_MS).toBe(8000);
		expect(config.JOB_QUEUE_PROBE_TIMEOUT_MS).toBe(10000);
	});

	it('enforces bounds on job queue and scanner scheduler parameters', () => {
		process.env.SCANNER_PRESET_SCHEDULER_LEASE_MS = '700000'; // max 600000
		process.env.JOB_QUEUE_ATTEMPTS = '60'; // max 50
		process.env.JOB_QUEUE_BACKOFF_MS = '500'; // min 1000
		process.env.JOB_QUEUE_CONCURRENCY = '150'; // max 100
		process.env.JOB_QUEUE_CLAIM_LEASE_MS = '400000'; // max 300000
		process.env.JOB_QUEUE_CONNECT_TIMEOUT_MS = '100000'; // max 60000
		process.env.JOB_QUEUE_PROBE_TIMEOUT_MS = '200000'; // max 120000

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.SCANNER_PRESET_SCHEDULER_LEASE_MS).toBe(120000); // fallback to default
		expect(config.JOB_QUEUE_ATTEMPTS).toBe(5); // fallback to default
		expect(config.JOB_QUEUE_BACKOFF_MS).toBe(30000); // fallback to default
		expect(config.JOB_QUEUE_CONCURRENCY).toBe(1); // fallback to default
		expect(config.JOB_QUEUE_CLAIM_LEASE_MS).toBe(60000); // fallback to default
		expect(config.JOB_QUEUE_CONNECT_TIMEOUT_MS).toBe(5000); // fallback to default
		expect(config.JOB_QUEUE_PROBE_TIMEOUT_MS).toBe(5000); // fallback to default
	});

	it('supports WHATSAPP_COMMAND_POLL_INTERVAL_MS via Remote Config with bounds enforcement', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.WHATSAPP_COMMAND_POLL_INTERVAL_MS = '4000';
		mockTemplate({
			WHATSAPP_COMMAND_POLL_INTERVAL_MS: 10000,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.WHATSAPP_COMMAND_POLL_INTERVAL_MS).toBe(10000);

		// Test out of range remote values fall back to environment/default
		mockTemplate({
			WHATSAPP_COMMAND_POLL_INTERVAL_MS: 100, // below min: 500
		});
		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().WHATSAPP_COMMAND_POLL_INTERVAL_MS).toBe(4000);

		mockTemplate({
			WHATSAPP_COMMAND_POLL_INTERVAL_MS: 70000, // above max: 60000
		});
		await remoteConfigService.loadNow();
		expect(remoteConfigService.getRuntimeConfig().WHATSAPP_COMMAND_POLL_INTERVAL_MS).toBe(4000);
	});

	it('enforces bounds on WHATSAPP_COMMAND_POLL_INTERVAL_MS in environment parsing', () => {
		process.env.WHATSAPP_COMMAND_POLL_INTERVAL_MS = '200'; // min: 500
		expect(remoteConfigService.getRuntimeConfig().WHATSAPP_COMMAND_POLL_INTERVAL_MS).toBe(3000);

		process.env.WHATSAPP_COMMAND_POLL_INTERVAL_MS = '90000'; // max: 60000
		expect(remoteConfigService.getRuntimeConfig().WHATSAPP_COMMAND_POLL_INTERVAL_MS).toBe(3000);

		process.env.WHATSAPP_COMMAND_POLL_INTERVAL_MS = '5000';
		expect(remoteConfigService.getRuntimeConfig().WHATSAPP_COMMAND_POLL_INTERVAL_MS).toBe(5000);
	});

	it('keeps process-startup gates and security controls out of Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.JOB_EXECUTION_MODE = 'local';
		process.env.NOTIFICATION_REDRIVE_WORKER_ROLE = 'web';
		process.env.SCANNER_PRESET_SCHEDULER_WORKER_ROLE = 'web';
		process.env.ALLOW_HTTP_CALLBACKS = 'false';
		process.env.ALLOW_PRIVATE_CALLBACKS = 'false';
		mockTemplate({
			JOB_EXECUTION_MODE: 'render-worker',
			NOTIFICATION_REDRIVE_WORKER_ROLE: 'worker',
			SCANNER_PRESET_SCHEDULER_WORKER_ROLE: 'worker',
			ALLOW_HTTP_CALLBACKS: true,
			ALLOW_PRIVATE_CALLBACKS: true,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		// Process-startup execution mode and role gates must remain environment-only
		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('JOB_EXECUTION_MODE');
		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('NOTIFICATION_REDRIVE_WORKER_ROLE');
		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('SCANNER_PRESET_SCHEDULER_WORKER_ROLE');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('JOB_EXECUTION_MODE');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('NOTIFICATION_REDRIVE_WORKER_ROLE');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('SCANNER_PRESET_SCHEDULER_WORKER_ROLE');

		// Security controls (SSRF protection / callback protocols) must remain environment-only
		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('ALLOW_HTTP_CALLBACKS');
		expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('ALLOW_PRIVATE_CALLBACKS');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('ALLOW_HTTP_CALLBACKS');
		expect(remoteConfigService.getRuntimeConfig()).not.toHaveProperty('ALLOW_PRIVATE_CALLBACKS');
	});

	it('restores fallback LLM gate configuration when Remote Config load fails', async () => {
		const llmConcurrencyGate = require('../../src/services/llm/LlmConcurrencyGate');
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';

		// Step 1: Initial successful load sets finite gate
		mockTemplate({
			LLM_GLOBAL_MAX_CONCURRENT: 5,
			LLM_GLOBAL_QUEUE_TIMEOUT_MS: 2500,
		});
		alertStorageService.getFirestore.mockReturnValue({});
		await remoteConfigService.loadNow();
		expect(llmConcurrencyGate.maxConcurrent).toBe(5);
		expect(llmConcurrencyGate.queueTimeoutMs).toBe(2500);

		// Step 2: Second load fails (e.g. timeout or rejected)
		const rejectingLoad = jest.fn().mockRejectedValue(new Error('network error'));
		mockTemplate({}, { load: rejectingLoad });
		await remoteConfigService.loadNow();

		// Gate should restore environment/default fallback (unbounded / 0)
		expect(llmConcurrencyGate.maxConcurrent).toBe(Number.POSITIVE_INFINITY);
		expect(llmConcurrencyGate.queueTimeoutMs).toBe(0);
	});

	it('restores fallback LLM gate configuration when Remote Config expires past max age', async () => {
		jest.useFakeTimers();
		try {
			const llmConcurrencyGate = require('../../src/services/llm/LlmConcurrencyGate');
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.FIREBASE_REMOTE_CONFIG_MAX_AGE_MS = '3600000'; // 1 hour

			// Step 1: Initial successful load sets finite gate
			mockTemplate({
				LLM_GLOBAL_MAX_CONCURRENT: 5,
				LLM_GLOBAL_QUEUE_TIMEOUT_MS: 2500,
			});
			alertStorageService.getFirestore.mockReturnValue({});
			await remoteConfigService.loadNow();
			expect(llmConcurrencyGate.maxConcurrent).toBe(5);
			expect(llmConcurrencyGate.queueTimeoutMs).toBe(2500);

			// Step 2: Time passes past max age without a fresh network load
			jest.advanceTimersByTime(3600000 + 1000);

			// Gate should passively restore environment/default fallback (unbounded / 0)
			expect(llmConcurrencyGate.maxConcurrent).toBe(Number.POSITIVE_INFINITY);
			expect(llmConcurrencyGate.queueTimeoutMs).toBe(0);
		} finally {
			jest.clearAllTimers();
			jest.useRealTimers();
		}
	});

	it('applies environment LLM gate configuration when start() is called and Remote Config is disabled', async () => {
		const llmConcurrencyGate = require('../../src/services/llm/LlmConcurrencyGate');
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'false';
		process.env.LLM_GLOBAL_MAX_CONCURRENT = '4';
		process.env.LLM_GLOBAL_QUEUE_TIMEOUT_MS = '1200';

		const started = await remoteConfigService.start();
		expect(started).toBe(false);
		expect(llmConcurrencyGate.maxConcurrent).toBe(4);
		expect(llmConcurrencyGate.queueTimeoutMs).toBe(1200);
	});

	describe('getStatus readiness and lifecycle states', () => {
		it('reports disabled readiness status when Remote Config is disabled', () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'false';
			alertStorageService.getFirestore.mockReturnValue({});

			const status = remoteConfigService.getStatus();
			expect(status).toEqual(expect.objectContaining({
				enabled: false,
				configured: true,
				ready: false,
				status: 'disabled',
				source: 'disabled',
				lastSuccessfulLoad: null,
				lastErrorCategory: null,
				consecutiveFailures: 0,
			}));
		});

		it('reports misconfigured status when Remote Config is enabled but Firestore is not configured', () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			isFirestoreConfigured.mockReturnValue(false);
			alertStorageService.getFirestore.mockReturnValue(null);

			const status = remoteConfigService.getStatus();
			expect(status).toEqual(expect.objectContaining({
				enabled: true,
				configured: false,
				ready: false,
				status: 'misconfigured',
				lastSuccessfulLoad: null,
				lastErrorCategory: null,
				consecutiveFailures: 0,
			}));
		});

		it('reports unknown status and ready: false when enabled and configured before initial load attempt', () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			alertStorageService.getFirestore.mockReturnValue({});

			const status = remoteConfigService.getStatus();
			expect(status).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				ready: false,
				status: 'unknown',
				lastSuccessfulLoad: null,
				lastErrorCategory: null,
				consecutiveFailures: 0,
			}));
		});

		it('reports degraded status and increments consecutiveFailures on load failure', async () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			const load = jest.fn().mockRejectedValue(new Error('Firebase Remote Config template not published'));
			mockTemplate({}, { load });
			alertStorageService.getFirestore.mockReturnValue({});

			await expect(remoteConfigService.loadNow()).resolves.toBe(false);

			const status1 = remoteConfigService.getStatus();
			expect(status1).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				ready: false,
				status: 'degraded',
				lastErrorCategory: 'load_failed',
				consecutiveFailures: 1,
			}));

			// Subsequent failure increments consecutiveFailures
			await expect(remoteConfigService.loadNow()).resolves.toBe(false);
			const status2 = remoteConfigService.getStatus();
			expect(status2.consecutiveFailures).toBe(2);
			expect(status2.ready).toBe(false);
			expect(status2.status).toBe('degraded');
		});

		it('reports ready: true on success, resets consecutiveFailures, and degrades on subsequent failure', async () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			alertStorageService.getFirestore.mockReturnValue({});

			// First, successful load
			const { template } = mockTemplate({ NEWS_ALERT_THRESHOLD: 0.85 }, { versionNumber: '12' });
			await expect(remoteConfigService.loadNow()).resolves.toBe(true);

			const readyStatus = remoteConfigService.getStatus();
			expect(readyStatus).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				ready: true,
				status: 'ready',
				source: 'remote',
				templateVersion: '12',
				lastErrorCategory: null,
				consecutiveFailures: 0,
				lastSuccessfulLoad: expect.any(String),
			}));
			const previousSuccessfulLoad = readyStatus.lastSuccessfulLoad;

			// Next, refresh fails
			template.load.mockRejectedValueOnce(new Error('Network error during refresh'));
			await expect(remoteConfigService.loadNow()).resolves.toBe(false);

			const degradedStatus = remoteConfigService.getStatus();
			expect(degradedStatus).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				ready: false,
				status: 'degraded',
				lastSuccessfulLoad: previousSuccessfulLoad,
				lastErrorCategory: 'load_failed',
				consecutiveFailures: 1,
			}));

			// Next, refresh recovers
			template.load.mockResolvedValueOnce(undefined);
			await expect(remoteConfigService.loadNow()).resolves.toBe(true);

			const recoveredStatus = remoteConfigService.getStatus();
			expect(recoveredStatus.ready).toBe(true);
			expect(recoveredStatus.status).toBe('ready');
			expect(recoveredStatus.consecutiveFailures).toBe(0);
		});

		it('reports degraded status and stale category when cache max age expires', () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			alertStorageService.getFirestore.mockReturnValue({});

			const loadedAt = Date.now() - 3700000; // 3700s ago (> 3600s maxAgeMs)
			remoteConfigService._setRemoteOverridesForTesting({ NEWS_ALERT_THRESHOLD: 0.85 }, loadedAt);

			const status = remoteConfigService.getStatus();
			expect(status).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				ready: false,
				status: 'degraded',
				lastErrorCategory: 'stale',
				lastSuccessfulLoad: new Date(loadedAt).toISOString(),
			}));
		});

		it('applies REQUEST_TIMEOUT_MS remote override within bounds', () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			remoteConfigService._setRemoteOverridesForTesting({ REQUEST_TIMEOUT_MS: 50000 });

			expect(remoteConfigService.getRuntimeConfig().REQUEST_TIMEOUT_MS).toBe(50000);
		});

		it('maintains parity between PARAMETER_SCHEMA and firebase-remote-config-template.json', () => {
			const fs = require('fs');
			const path = require('path');
			const templatePath = path.join(__dirname, '../../firebase-remote-config-template.json');
			const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));

			const schemaKeys = Object.keys(remoteConfigService.PARAMETER_SCHEMA);
			const templateKeys = Object.keys(template.parameters || {});

			for (const key of schemaKeys) {
				expect(templateKeys).toContain(key);
			}
			expect(template.parameters.REQUEST_TIMEOUT_MS).toEqual(expect.objectContaining({
				defaultValue: { value: '30000' },
				valueType: 'NUMBER',
			}));
			for (const key of [
				'WORKER_STARTUP_JITTER_MS',
				'SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS',
				'NOTIFICATION_REDRIVE_WORKER_STARTUP_JITTER_MS',
				'SCANNER_PRESET_SCHEDULER_STARTUP_JITTER_MS',
				'REMOTE_CONFIG_REFRESH_JITTER_MS',
			]) {
				expect(remoteConfigService.PARAMETER_SCHEMA[key]).toEqual({
					type: 'number',
					defaultValue: 5000,
					integer: true,
					min: 0,
					max: 30000,
				});
				expect(template.parameters[key]).toEqual(expect.objectContaining({
					defaultValue: { useInAppDefault: true },
					valueType: 'NUMBER',
				}));
			}
		});

		// A published template value outranks render.yaml for every allow-listed key,
		// so disagreeing literal defaults make a flag report one thing while doing
		// another (issue #1179). `useInAppDefault` explicitly means there is no remote
		// value, so the deployment remains authoritative for that parameter.
		it('never lets render.yaml and the published template disagree on an allow-listed key', () => {
			const fs = require('fs');
			const path = require('path');
			const root = path.join(__dirname, '../..');
			const template = JSON.parse(fs.readFileSync(path.join(root, 'firebase-remote-config-template.json'), 'utf8'));
			const blueprint = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');

			const blueprintValues = new Map(
				[...blueprint.matchAll(/- key: ([A-Z0-9_]+)\n\s+value: (\S+)/g)].map((match) => [
					match[1],
					match[2].replace(/^(['"])(.*)\1$/, '$2'),
				]),
			);

			for (const [key, parameter] of Object.entries(template.parameters)) {
				const blueprintValue = blueprintValues.get(key);
				if (blueprintValue === undefined) {
					continue;
				}
				if (parameter.defaultValue?.useInAppDefault === true) {
					expect(parameter.defaultValue).toEqual({ useInAppDefault: true });
					continue;
				}
				expect({ [key]: parameter.defaultValue?.value }).toEqual({ [key]: blueprintValue });
			}
		});

		it('keeps symbol-analysis storage out of Remote Config so the blueprint is authoritative', () => {
			expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('ENABLE_SYMBOL_ANALYSIS_STORAGE');
			expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('SYMBOL_ANALYSIS_RETENTION_DAYS');
		});

		it('keeps RELEASE_NOTES_TELEGRAM_NOTIFY out of Remote Config as a process-startup gate', () => {
			const fs = require('fs');
			const path = require('path');
			const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));
			expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty('RELEASE_NOTES_TELEGRAM_NOTIFY');
			expect(template.parameters || {}).not.toHaveProperty('RELEASE_NOTES_TELEGRAM_NOTIFY');
		});

		it('includes ENABLE_LLM_ALERT_ENRICHMENT with useInAppDefault and excludes Sentry and Cloudflare AIG controls (GH-722)', () => {
			const fs = require('fs');
			const path = require('path');
			const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));

			expect(remoteConfigService.PARAMETER_SCHEMA.ENABLE_LLM_ALERT_ENRICHMENT).toEqual({
				type: 'boolean',
				defaultValue: false,
			});
			expect(template.parameters.ENABLE_LLM_ALERT_ENRICHMENT).toEqual(expect.objectContaining({
				defaultValue: { useInAppDefault: true },
				valueType: 'BOOLEAN',
			}));

			for (const excludedKey of [
				'ENABLE_SENTRY',
				'SENTRY_DSN',
				'SENTRY_TRACES_SAMPLE_RATE',
				'SENTRY_PROFILE_SESSION_SAMPLE_RATE',
				'ENABLE_CLOUDFLARE_AIG',
			]) {
				expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty(excludedKey);
				expect(template.parameters || {}).not.toHaveProperty(excludedKey);
			}
		});

		it('notifies registered change listeners when remote overrides change', () => {
			const listener = jest.fn();
			const unsubscribe = remoteConfigService.addChangeListener(listener);

			remoteConfigService._setRemoteOverridesForTesting({ ENABLE_MAINTENANCE_MODE: true }, Date.now(), '42');

			expect(listener).toHaveBeenCalledWith(expect.objectContaining({
				prevOverrides: {},
				nextOverrides: { ENABLE_MAINTENANCE_MODE: true },
				templateVersion: '42',
			}));

			unsubscribe();
			remoteConfigService._setRemoteOverridesForTesting({ ENABLE_MAINTENANCE_MODE: false });
			expect(listener).toHaveBeenCalledTimes(1);
		});

		// Regression coverage for issue #598: the server template has never been
		// published, so initServerTemplate().load() rejects with
		// remote-config/not-found on every refresh. The status must stay
		// explicitly unready, must not claim the feature is live, and must
		// surface a distinguishable category instead of the opaque
		// `load_failed` that hid an unpublishable template.
		describe('unpublished server template (issue #598)', () => {
			function notFoundError() {
				const error = new Error('Server template not found');
				error.code = 'remote-config/not-found';
				error.hasCode = (code) => `remote-config/${code}` === error.code;
				return error;
			}

			it('classifies remote-config/not-found as template_not_published instead of load_failed', async () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				mockTemplate({}, { load: jest.fn().mockRejectedValue(notFoundError()) });
				alertStorageService.getFirestore.mockReturnValue({});

				await expect(remoteConfigService.loadNow()).resolves.toBe(false);

				expect(remoteConfigService.getStatus().lastErrorCategory).toBe('template_not_published');
			});

			it('classifies hasCode-based not-found errors without a .code string', async () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				const error = new Error('Server template not found');
				error.code = 'remote-config/not-found';
				error.hasCode = (code) => code === 'not-found';
				mockTemplate({}, { load: jest.fn().mockRejectedValue(error) });
				alertStorageService.getFirestore.mockReturnValue({});

				await expect(remoteConfigService.loadNow()).resolves.toBe(false);

				expect(remoteConfigService.getStatus().lastErrorCategory).toBe('template_not_published');
			});

			it('keeps remote-config/permission-denied and /unauthenticated distinct from not-found', async () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				mockTemplate({}, { load: jest.fn().mockRejectedValue(Object.assign(new Error('denied'), {
					code: 'remote-config/permission-denied',
				})) });
				alertStorageService.getFirestore.mockReturnValue({});

				await expect(remoteConfigService.loadNow()).resolves.toBe(false);

				expect(remoteConfigService.getStatus().lastErrorCategory).toBe('permission_denied');
			});

			it('never reports ready or status ready while the template has never loaded', async () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				mockTemplate({}, { load: jest.fn().mockRejectedValue(notFoundError()) });
				alertStorageService.getFirestore.mockReturnValue({});

				await remoteConfigService.loadNow();
				const status = remoteConfigService.getStatus();

				expect(status.enabled).toBe(true);
				expect(status.configured).toBe(true);
				expect(status.ready).toBe(false);
				expect(status.status).toBe('degraded');
				expect(status.lastSuccessfulLoad).toBeNull();
				expect(status.source).toBe('environment');
				expect(status.consecutiveFailures).toBe(1);
				// Distinguishes "wired up" from "actually serving remote values".
				expect(status.templatePublished).toBe(false);
			});

			it('marks templatePublished true only after a real load', () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				alertStorageService.getFirestore.mockReturnValue({});

				expect(remoteConfigService.getStatus().templatePublished).toBe(false);

				remoteConfigService._setRemoteOverridesForTesting({ NEWS_ALERT_THRESHOLD: 0.9 });
				expect(remoteConfigService.getStatus().templatePublished).toBe(true);
			});

			it('does not report ready for a stale template even though it once loaded', () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				process.env.FIREBASE_REMOTE_CONFIG_MAX_AGE_MS = '10';
				alertStorageService.getFirestore.mockReturnValue({});

				remoteConfigService._setRemoteOverridesForTesting(
					{ NEWS_ALERT_THRESHOLD: 0.9 },
					Date.now() - 5000,
				);

				const status = remoteConfigService.getStatus();
				expect(status.ready).toBe(false);
				expect(status.status).toBe('degraded');
				expect(status.lastErrorCategory).toBe('stale');
				expect(status.templatePublished).toBe(true);
			});

			it('stays fail-open: environment defaults are used and no startup is blocked', async () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				mockTemplate({}, { load: jest.fn().mockRejectedValue(notFoundError()) });
				alertStorageService.getFirestore.mockReturnValue({});

				await expect(remoteConfigService.start()).resolves.toBe(true);

				const config = remoteConfigService.getRuntimeConfig();
				expect(config.NEWS_ALERT_THRESHOLD).toBe(0.7);
				expect(config.TRADINGVIEW_MCP_TIMEOUT_MS).toBe(12000);
				remoteConfigService.stop();
			});

			it('reports ready only after an actual successful load following an unpublished failure', async () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				const load = jest.fn()
					.mockRejectedValueOnce(notFoundError())
					.mockResolvedValueOnce(undefined);
				mockTemplate({ NEWS_ALERT_THRESHOLD: 0.9 }, { load, versionNumber: '3' });
				alertStorageService.getFirestore.mockReturnValue({});

				await expect(remoteConfigService.loadNow()).resolves.toBe(false);
				expect(remoteConfigService.getStatus().ready).toBe(false);
				expect(remoteConfigService.getStatus().lastErrorCategory).toBe('template_not_published');

				await expect(remoteConfigService.loadNow()).resolves.toBe(true);
				const status = remoteConfigService.getStatus();
				expect(status.ready).toBe(true);
				expect(status.status).toBe('ready');
				expect(status.source).toBe('remote');
				expect(status.lastErrorCategory).toBeNull();
				expect(status.consecutiveFailures).toBe(0);
			});

			it('recovers from template_not_published to load_failed only on a genuinely different failure', async () => {
				process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
				const load = jest.fn()
					.mockRejectedValueOnce(notFoundError())
					.mockRejectedValueOnce(new Error('socket hang up'));
				mockTemplate({}, { load });
				alertStorageService.getFirestore.mockReturnValue({});

				await remoteConfigService.loadNow();
				expect(remoteConfigService.getStatus().lastErrorCategory).toBe('template_not_published');

				await remoteConfigService.loadNow();
				const status = remoteConfigService.getStatus();
				expect(status.lastErrorCategory).toBe('load_failed');
				expect(status.consecutiveFailures).toBe(2);
				expect(status.ready).toBe(false);
			});
		});
	});

	it('supports user price alert parameters via Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			ENABLE_USER_PRICE_ALERTS: true,
			USER_PRICE_ALERT_EVALUATION_INTERVAL_MS: 30000,
			USER_PRICE_ALERT_EVALUATION_BATCH_LIMIT: 25,
			USER_PRICE_ALERT_MAX_PER_CHAT: 15,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.ENABLE_USER_PRICE_ALERTS).toBe(true);
		expect(config.USER_PRICE_ALERT_EVALUATION_INTERVAL_MS).toBe(30000);
		expect(config.USER_PRICE_ALERT_EVALUATION_BATCH_LIMIT).toBe(25);
		expect(config.USER_PRICE_ALERT_MAX_PER_CHAT).toBe(15);
	});

	it('supports JOB_BACKLOG_* parameters via Remote Config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		mockTemplate({
			JOB_BACKLOG_ALERT_THRESHOLD_MS: 600000,
			JOB_BACKLOG_PAGE_COOLDOWN_MS: 1200000,
			JOB_BACKLOG_PROBE_INTERVAL_MS: 30000,
		});
		alertStorageService.getFirestore.mockReturnValue({});

		await remoteConfigService.loadNow();

		const config = remoteConfigService.getRuntimeConfig();
		expect(config.JOB_BACKLOG_ALERT_THRESHOLD_MS).toBe(600000);
		expect(config.JOB_BACKLOG_PAGE_COOLDOWN_MS).toBe(1200000);
		expect(config.JOB_BACKLOG_PROBE_INTERVAL_MS).toBe(30000);
	});

	describe('consecutive failure and staleness alerting (issue #1303)', () => {
		let sendAdminPage;

		beforeEach(() => {
			sendAdminPage = jest.fn().mockResolvedValue({ delivered: true, channel: 'telegram', attempts: [] });
			notificationManagerBootstrap.getInitialized.mockReturnValue({
				sendAdminPage,
			});
			sentryService.captureExternalFailure.mockReset();
			sentryService.captureExternalFailure.mockImplementation(() => ({ captured: true }));
		});

		afterEach(() => {
			notificationManagerBootstrap.getInitialized.mockReturnValue(null);
			sentryService.captureExternalFailure.mockImplementation(() => ({ captured: true }));
			jest.useRealTimers();
		});

		it('does not alert below the consecutive failure threshold and alerts at threshold', async () => {
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			const load = jest.fn().mockRejectedValue(new Error('network timeout'));
			mockTemplate({}, { load });
			alertStorageService.getFirestore.mockReturnValue({});

			await expect(remoteConfigService.loadNow()).resolves.toBe(false);
			await expect(remoteConfigService.loadNow()).resolves.toBe(false);
			expect(sendAdminPage).not.toHaveBeenCalled();
			expect(sentryService.captureExternalFailure).not.toHaveBeenCalled();

			await expect(remoteConfigService.loadNow()).resolves.toBe(false);
			expect(remoteConfigService.getStatus().consecutiveFailures).toBe(3);
			expect(sentryService.captureExternalFailure).toHaveBeenCalledTimes(1);
			expect(sentryService.captureExternalFailure).toHaveBeenCalledWith(expect.objectContaining({
				channel: 'remote-config',
				feature: 'firebase-remote-config',
				external: expect.objectContaining({
					provider: 'firebase-remote-config',
					attemptCount: 3,
					lastErrorCode: 'load_failed',
				}),
				extra: expect.objectContaining({
					consecutiveFailures: 3,
					lastErrorCategory: 'load_failed',
					templatePublished: false,
				}),
			}));
			expect(sendAdminPage).toHaveBeenCalledTimes(1);
			expect(sendAdminPage).toHaveBeenCalledWith(expect.objectContaining({
				pageType: 'remote-config-degraded',
				dedupChecked: true,
				message: expect.stringMatching(/Firebase Remote Config.*3.*load_failed/s),
			}));
		});

		it('does not arm operator page cooldown when NotificationManager is not initialized yet at startup', async () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-02T00:00:00Z'));

			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.FIREBASE_REMOTE_CONFIG_ALERT_FAILURE_THRESHOLD = '1';
			process.env.FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS = '3600000';
			const load = jest.fn().mockRejectedValue(new Error('startup failure'));
			mockTemplate({}, { load });
			alertStorageService.getFirestore.mockReturnValue({});
			notificationManagerBootstrap.getInitialized.mockReturnValue(null);
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			try {
				await remoteConfigService.loadNow();
				expect(sentryService.captureExternalFailure).toHaveBeenCalledTimes(1);
				expect(sendAdminPage).not.toHaveBeenCalled();
				expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('NotificationManager not initialized'));

				// Second failure while still uninitialized should not spam Sentry
				jest.advanceTimersByTime(10000);
				await remoteConfigService.loadNow();
				expect(sentryService.captureExternalFailure).toHaveBeenCalledTimes(1);

				// Once NotificationManager finishes initializing, the next refresh failure still pages immediately
				notificationManagerBootstrap.getInitialized.mockReturnValue({ sendAdminPage });
				jest.advanceTimersByTime(10000);
				await remoteConfigService.loadNow();
				expect(sendAdminPage).toHaveBeenCalledTimes(1);
			} finally {
				warnSpy.mockRestore();
			}
		});

		it('suppresses repeat alerts during cooldown, re-alerts after cooldown, and sends recovery notification', async () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-02T00:00:00Z'));

			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.FIREBASE_REMOTE_CONFIG_ALERT_FAILURE_THRESHOLD = '2';
			process.env.FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS = '60000';
			const load = jest.fn().mockRejectedValue(Object.assign(new Error('denied'), {
				code: 'remote-config/permission-denied',
			}));
			const { template } = mockTemplate({ NEWS_ALERT_THRESHOLD: 0.85 }, { load, versionNumber: '9' });
			alertStorageService.getFirestore.mockReturnValue({});

			await remoteConfigService.loadNow();
			expect(sendAdminPage).not.toHaveBeenCalled();

			// 2nd failure crosses threshold -> alerts once
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(1);
			expect(sentryService.captureExternalFailure).toHaveBeenCalledTimes(1);

			// 3rd failure within 60s cooldown -> suppressed
			jest.advanceTimersByTime(30000);
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(1);
			expect(sentryService.captureExternalFailure).toHaveBeenCalledTimes(1);

			// 4th failure after cooldown -> re-alerts
			jest.advanceTimersByTime(31000);
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(2);
			expect(sentryService.captureExternalFailure).toHaveBeenCalledTimes(2);

			// Recovery sends recovery page and resets consecutiveFailures
			template.load.mockResolvedValueOnce(undefined);
			await expect(remoteConfigService.loadNow()).resolves.toBe(true);
			expect(remoteConfigService.getStatus().consecutiveFailures).toBe(0);
			expect(sendAdminPage).toHaveBeenCalledTimes(3);
			expect(sendAdminPage).toHaveBeenLastCalledWith(expect.objectContaining({
				pageType: 'remote-config-recovered',
				dedupChecked: true,
				message: expect.stringMatching(/Firebase Remote Config.*Recovered.*version.*9/is),
			}));

			// New failure streak after recovery waits until threshold (2) again
			template.load.mockRejectedValue(new Error('transient'));
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(3);
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(4);
		});

		it('alerts and logs when cached Remote Config expires past max age and stays fail-open when alerting fails', async () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-02T00:00:00Z'));

			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.FIREBASE_REMOTE_CONFIG_MAX_AGE_MS = '5000';
			process.env.FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS = '60000';
			alertStorageService.getFirestore.mockReturnValue({});
			sendAdminPage.mockRejectedValue(new Error('Telegram unavailable'));
			sentryService.captureExternalFailure.mockImplementation(() => {
				throw new Error('Sentry down');
			});
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			try {
				remoteConfigService._setRemoteOverridesForTesting({ NEWS_ALERT_THRESHOLD: 0.9 }, Date.now(), '4');
				expect(remoteConfigService.getStatus().ready).toBe(true);

				jest.advanceTimersByTime(5002);
				await Promise.resolve();

				expect(remoteConfigService.getStatus().status).toBe('degraded');
				expect(remoteConfigService.getStatus().lastErrorCategory).toBe('stale');
				expect(remoteConfigService.getRuntimeConfig().NEWS_ALERT_THRESHOLD).toBe(0.7);
				expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('expired'));
				expect(sentryService.captureExternalFailure).toHaveBeenCalledWith(expect.objectContaining({
					channel: 'remote-config',
					external: expect.objectContaining({
						lastErrorCode: 'stale',
					}),
				}));
				expect(sendAdminPage).toHaveBeenCalledWith(expect.objectContaining({
					pageType: 'remote-config-stale',
				}));
			} finally {
				warnSpy.mockRestore();
			}
		});

		it('skips stale-cache alert if Remote Config is disabled before the expiration timer fires', () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-02T00:00:00Z'));

			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.FIREBASE_REMOTE_CONFIG_MAX_AGE_MS = '5000';
			alertStorageService.getFirestore.mockReturnValue({});

			remoteConfigService._setRemoteOverridesForTesting({ NEWS_ALERT_THRESHOLD: 0.9 }, Date.now(), '4');
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'false';

			jest.advanceTimersByTime(5002);
			expect(sendAdminPage).not.toHaveBeenCalled();
			expect(sentryService.captureExternalFailure).not.toHaveBeenCalled();
		});

		it('bounds failure alert threshold and cooldown loader options and excludes them from Remote Config', async () => {
			jest.useFakeTimers();
			jest.setSystemTime(new Date('2026-12-02T00:00:00Z'));

			const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../../firebase-remote-config-template.json'), 'utf8'));
			for (const key of [
				'FIREBASE_REMOTE_CONFIG_ALERT_FAILURE_THRESHOLD',
				'FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS',
			]) {
				expect(remoteConfigService.PARAMETER_SCHEMA).not.toHaveProperty(key);
				expect(template.parameters || {}).not.toHaveProperty(key);
			}

			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.FIREBASE_REMOTE_CONFIG_ALERT_FAILURE_THRESHOLD = '0';
			process.env.FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS = '500';
			const load = jest.fn().mockRejectedValue(new Error('offline'));
			mockTemplate({}, { load });
			alertStorageService.getFirestore.mockReturnValue({});

			// Invalid threshold 0 falls back to default 3
			await remoteConfigService.loadNow();
			await remoteConfigService.loadNow();
			expect(sendAdminPage).not.toHaveBeenCalled();
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(1);

			// Invalid cooldown 500 (< 1000ms min) falls back to default 3600000ms
			jest.advanceTimersByTime(60000);
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(1);

			// Out-of-range upper cooldown clamps to 86400000ms
			process.env.FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS = '999999999';
			jest.advanceTimersByTime(86340000);
			await remoteConfigService.loadNow();
			expect(sendAdminPage).toHaveBeenCalledTimes(2);
		});
	});
});
