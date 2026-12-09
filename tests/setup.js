/* global jest */

// Capture worker startup environment once before any suite mutates process.env (#1371)
globalThis.__PRISTINE_ENV__ ||= Object.freeze({ ...process.env });

// Mock environment variables from the pristine baseline for each test file
process.env = {
	...globalThis.__PRISTINE_ENV__,
	NODE_ENV: 'test',
	// Legacy suites opt out explicitly; request-validation suites set true.
	ENABLE_REQUEST_VALIDATION: 'false',
	ENABLE_GEMINI_GROUNDING: 'true',
	SEARCH_API_KEY: 'test-search-key',
	SEARCH_CX: 'test-search-cx',
	GEMINI_API_KEY: 'test-gemini-key',
	TELEGRAM_CHAT_ID: '123456789',
	TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: '987654321',
	SEARCH_MAX_RESULTS: '3',
	GROUNDING_TIMEOUT_MS: '8000',
	BOT_TOKEN: 'test-bot-token',
	ENABLE_LANGFUSE_PROMPTS: 'false',
	LANGFUSE_PUBLIC_KEY: '',
	LANGFUSE_SECRET_KEY: '',
	LANGFUSE_BASE_URL: 'https://cloud.langfuse.com',
	LANGFUSE_PROMPT_LABEL: 'latest',
	LANGFUSE_PROMPT_CACHE_TTL_SECONDS: '0',
	// Sentry disabled by default in tests
	ENABLE_SENTRY: 'false',
	SENTRY_DSN: undefined,
	WEBHOOK_API_KEY: undefined,
	// Silence verbose logging in tests (only errors shown by default)
	// Set LOG_LEVEL=debug to enable verbose test output when debugging
	LOG_LEVEL: globalThis.__PRISTINE_ENV__.LOG_LEVEL || 'error',
};

global.saveEnv = function saveEnv() {
	return { ...process.env };
};

global.restoreEnv = function restoreEnv(savedEnv) {
	if (!savedEnv || typeof savedEnv !== 'object') return;
	for (const key of Object.keys(process.env)) {
		if (!Object.prototype.hasOwnProperty.call(savedEnv, key)) {
			delete process.env[key];
		}
	}
	Object.assign(process.env, savedEnv);
};

// Configure logging early to apply level filtering in tests
const { configureLogging } = require('../src/lib/logging');
configureLogging();

// Mock Telegram bot globally
global.bot = {
	telegram: {
		sendMessage: jest.fn().mockResolvedValue({ message_id: 'test-message-id' }),
	},
};

// Mock @sentry/node globally to prevent real network calls
const createMockSpan = () => ({
	end: jest.fn(),
	setAttribute: jest.fn(),
	setStatus: jest.fn(),
	setHttpStatus: jest.fn(),
});

jest.mock('@sentry/node', () => ({
	init: jest.fn(),
	isEnabled: jest.fn(() => false),
	consoleIntegration: jest.fn(() => 'console-breadcrumb-integration'),
	consoleLoggingIntegration: jest.fn(() => 'console-logging-integration'),
	startSpan: jest.fn((_options, callback) => callback(createMockSpan())),
	startSpanManual: jest.fn((_options, callback) => callback(createMockSpan())),
	startInactiveSpan: jest.fn(() => createMockSpan()),
	getActiveSpan: jest.fn(() => createMockSpan()),
	withActiveSpan: jest.fn((_span, callback) => callback()),
	captureException: jest.fn(() => 'mock-event-id'),
	captureMessage: jest.fn(() => 'mock-event-id'),
	flush: jest.fn().mockResolvedValue(true),
	withScope: jest.fn((callback) => callback({
		setTag: jest.fn(),
		setContext: jest.fn(),
		setExtra: jest.fn(),
	})),
	setTag: jest.fn(),
	setContext: jest.fn(),
	setExtra: jest.fn(),
	metrics: {
		count: jest.fn(),
		distribution: jest.fn(),
		gauge: jest.fn(),
		set: jest.fn(),
	},
}), { virtual: true });

// Mock @sentry/profiling-node to prevent loading native binary in tests
jest.mock('@sentry/profiling-node', () => ({
	nodeProfilingIntegration: jest.fn(() => 'node-profiling-integration'),
}), { virtual: true });

// Increase timeout for all tests
jest.setTimeout(15000);

const rateLimiter = require('../src/lib/rateLimiter');
const geminiQuotaManager = require('../src/services/grounding/geminiQuotaManager');
const { resetVolumeTrackerForTesting } = require('../src/controllers/webhooks/handlers/newsMonitor/volumeTracker');
afterEach(() => {
	rateLimiter.disableTestMode();
	rateLimiter.reset();
	geminiQuotaManager.resetForTesting();
	resetVolumeTrackerForTesting();
});
