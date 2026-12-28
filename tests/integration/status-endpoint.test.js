/* global saveEnv, restoreEnv */
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const realSupertest = require('supertest');
const http = require('http');

let persistentServer;
let currentApp;

const request = (app) => {
	currentApp = app;
	return realSupertest(persistentServer || app);
};
const express = require('express');
const { generateKeyPairSync } = require('crypto');
const { tmpdir } = require('os');
const { join } = require('path');
jest.mock('firebase-admin');
const admin = require('firebase-admin');
const alertStorageService = require('../../src/services/storage/AlertStorageService');
const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');
const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const geminiQuotaManager = require('../../src/services/grounding/geminiQuotaManager');
const groundingMetrics = require('../../src/services/grounding/metrics');
const { deliveryMetricsService } = require('../../src/services/notification/DeliveryMetricsService');
const { snoozeService } = require('../../src/services/notification/SnoozeService');
const { firestoreWriteMetricsService } = require('../../src/services/storage/FirestoreWriteMetricsService');
const persistentWriteHealthSchema = require('../../src/openapi/openapi.json')
	.components.schemas.PersistentWriteDomainHealth;
const backgroundTimerStatsSchema = require('../../src/openapi/openapi.json')
	.components.schemas.BackgroundTimerStats;
const { getPromptService } = require('../../src/services/prompts');
const { signalClassMetrics } = require('../../src/services/alerts/signalClassifier');
const groundingService = require('../../src/services/grounding/grounding');
const equityMarketDataService = require('../../src/services/storage/EquityMarketDataService');
const { resetAdminAuthReadinessForTesting } = require('../../src/lib/adminAuth');
const idempotencyStorageService = require('../../src/services/storage/IdempotencyStorageService');
const newsAnalysisStorageService = require('../../src/services/storage/NewsAnalysisStorageService');
const promptReadiness = require('../../src/services/prompts/promptReadiness');
const symbolAnalysisStorageService = require('../../src/services/storage/SymbolAnalysisStorageService');
const sentryService = require('../../src/services/monitoring/SentryService');
const { getRoutes } = require('../../src/routes');
const conditionalGet = require('../../src/lib/conditionalGet');
const bootstrapReadiness = require('../../src/lib/bootstrapReadiness');
const { workerHeartbeatMonitor } = require('../../src/services/workerHeartbeat/WorkerHeartbeatMonitor');
const { assertWithinBudget } = require('../helpers/perfBudget');

const defaultCircuitBreaker = Object.freeze({
	state: 'closed',
	consecutiveFailures: 0,
	openedAt: null,
	lastStateChangeAt: null,
	failureThreshold: 5,
	cooldownMs: 60000,
});

const testPrivateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
	type: 'pkcs1',
	format: 'pem',
});
const validFirestoreServiceAccountJson = JSON.stringify({
	type: 'service_account',
	project_id: 'x',
	client_email: 'firebase-adminsdk@test-project.iam.gserviceaccount.com',
	private_key: testPrivateKey,
});

describe('Status endpoints', () => {
	function expectNullHealthFieldsAllowedBySchema(domainHealth) {
		for (const field of ['lastSuccessAt', 'lastFailureAt', 'lastFailureCategory']) {
			const value = domainHealth[field];
			const property = persistentWriteHealthSchema.properties[field];
			expect(property.type).toContain(value === null ? 'null' : 'string');
			if (property.enum) expect(property.enum).toContain(value);
		}
	}

	let savedEnv;
	let savedTradingViewRuntimeStatus;
	let savedTradingViewVolumeRuntimeStatus;
	let savedTradingViewEnrichmentEvents;
	let app;
	let tempDir;
	let promptStatusSpies = [];
	beforeAll(async () => {
		for (let attempt = 0; attempt < 10; attempt++) {
			const candidateServer = http.createServer((req, res) => {
				if (currentApp) {
					currentApp(req, res);
				} else {
					res.writeHead(500);
					res.end('App not initialized');
				}
			});
			await new Promise((resolve) => candidateServer.listen(0, '127.0.0.1', resolve));
			const port = candidateServer.address().port;
			try {
				const probeRes = await new Promise((resolve, reject) => {
					const req = http.get(`http://127.0.0.1:${port}/healthcheck-probe`, (res) => {
						let data = '';
						res.on('data', (c) => { data += c; });
						res.on('end', () => resolve({ status: res.statusCode, data }));
					});
					req.on('error', reject);
				});
				if (probeRes.status !== 400 && !probeRes.data.includes('explicit proxy')) {
					persistentServer = candidateServer;
					break;
				}
			} catch {
				// Retry another candidate server after a failed probe.
			}
			await new Promise((resolve) => candidateServer.close(resolve));
		}
	});

	afterAll(async () => {
		if (persistentServer) {
			await new Promise((resolve) => persistentServer.close(resolve));
			persistentServer = null;
		}
	});

	beforeEach(() => {
		savedEnv = saveEnv();
		savedTradingViewRuntimeStatus = tradingViewMcpService.runtimeStatus;
		savedTradingViewVolumeRuntimeStatus = tradingViewMcpService.volumeRuntimeStatus;
		savedTradingViewEnrichmentEvents = tradingViewMcpService.enrichmentEvents;
		tradingViewMcpService.runtimeStatus = {
			status: 'unknown',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
		};
		tradingViewMcpService.volumeRuntimeStatus = {
			status: 'unknown',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
		};
		tradingViewMcpService.enrichmentEvents = [];
		tradingViewMcpService.toolMetrics = {};
		admin.__resetApps();
		admin.__resetCollectionState();
		alertStorageService._resetForTesting();
		remoteConfigService._resetForTesting();
		geminiQuotaManager.resetForTesting();
		groundingMetrics.resetForTesting();
		Object.keys(process.env).forEach((key) => {
			delete process.env[key];
		});
		process.env.NODE_ENV = 'test';
		tempDir = null;
		app = express();
		app.use(express.json());
		app.use('/api', getRoutes(() => null));

		process.env.WEBHOOK_API_KEY = 'status-key';
		process.env.SERVICE_NAME = 'cabros-bot-test';
		process.env.RENDER_GIT_COMMIT = 'abcdef1234567890';
		process.env.NODE_ENV = 'test';
		delete process.env.SENTRY_ENVIRONMENT;
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		process.env.BOT_TOKEN = 'secret-bot-token';
		process.env.TELEGRAM_CHAT_ID = '123';
		process.env.ENABLE_WHATSAPP_ALERTS = 'true';
		process.env.WHATSAPP_API_URL = 'https://greenapi.example/';
		process.env.WHATSAPP_API_KEY = 'secret-whatsapp-key';
		process.env.WHATSAPP_CHAT_ID = 'chat';
		process.env.ENABLE_GEMINI_GROUNDING = 'true';
		process.env.GEMINI_API_KEY = 'gemini-key';
		process.env.GEMINI_MODEL_NAME = 'gemini-2.5-flash';
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
		delete process.env.TRADINGVIEW_MCP_URL;
		process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = validFirestoreServiceAccountJson;
		workerHeartbeatMonitor._resetForTesting();
		process.env.ENABLE_SENTRY = 'true';
		process.env.SENTRY_DSN = 'https://dsn.example';
		delete process.env.BRAVE_SEARCH_API_KEY;
		delete process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION;
		delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT;
		delete process.env.ENABLE_SIGNAL_OUTCOME_TRACKING;
		delete process.env.ENABLE_SHADOW_MODE_OUTCOME_TRACKING;
		delete process.env.ENABLE_FIREBASE_ADMIN_AUTH;
	});

	afterEach(() => {
		bootstrapReadiness.reset();
		promptStatusSpies.forEach((spy) => spy.mockRestore());
		promptStatusSpies = [];
		remoteConfigService._resetForTesting();
		geminiQuotaManager.resetForTesting();
		groundingMetrics.resetForTesting();
		deliveryMetricsService.resetForTesting();
		conditionalGet.resetForTesting();
		firestoreWriteMetricsService.resetForTesting();
		resetAdminAuthReadinessForTesting();
		tradingViewMcpService.runtimeStatus = savedTradingViewRuntimeStatus;
		tradingViewMcpService.volumeRuntimeStatus = savedTradingViewVolumeRuntimeStatus;
		tradingViewMcpService.enrichmentEvents = savedTradingViewEnrichmentEvents;
		tradingViewMcpService.toolMetrics = {};
		restoreEnv(savedEnv);
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it('requires a valid API key when WEBHOOK_API_KEY is configured', async () => {
		const response = await request(app).get('/api/status');

		expect(response.status).toBe(401);
		expect(response.body.error).toBe('Unauthorized: Missing API key');
	});

	it('reports a Telegram polling conflict without marking outbound delivery unavailable', async () => {
		bootstrapReadiness.begin({ telegramRequired: true });
		bootstrapReadiness.markFailed('telegramBot', new Error('409: terminated by other getUpdates request'));
		for (const path of ['/api/status', '/api/capabilities']) {
			const response = await request(app).get(path).set('x-api-key', 'status-key');
			expect(response.body.dependencies.telegram).toMatchObject({ ready: false, status: 'failed' });
			expect(response.body.readiness.errorCode).toBe('TELEGRAM_POLLING_CONFLICT');
			expect(response.body.deliveryChannels.telegram).toEqual({ enabled: true, status: 'ready' });
		}
	});

	it('marks dependencies.telegram failed when bootstrap fails while telegramBot is still pending', async () => {
		bootstrapReadiness.begin({ telegramRequired: true });
		bootstrapReadiness.fail(new Error('Bootstrap did not complete within 60000ms'));
		for (const path of ['/api/status', '/api/capabilities']) {
			const response = await request(app).get(path).set('x-api-key', 'status-key');
			expect(response.body.dependencies.telegram).toMatchObject({ ready: false, status: 'failed' });
			expect(response.body.readiness.errorCode).toBe('BOOTSTRAP_TIMEOUT');
		}
	});

	it('exposes persistent-write health on both status aliases without provider errors', async () => {
		const providerMessage = 'credential=super-secret Firestore failure';
		firestoreWriteMetricsService.recordPersistentWriteFailure(
			'alertStorage',
			Object.assign(new Error(providerMessage), { code: 7 }),
		);

		const status = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		const capabilities = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(status.status).toBe(200);
		expect(status.body.dependencies.persistentWriteHealth.byDomain.alertStorage).toMatchObject({
			success: 0,
			failure: 1,
			failureRate: 1,
			lastFailureCategory: 'firestore_permission_denied',
			status: 'degraded',
		});
		expect(status.body.dependencies.persistentWriteHealth.byDomain.newsDedup).toMatchObject({
			success: 0,
			failure: 0,
			status: 'unconfigured',
		});
		expectNullHealthFieldsAllowedBySchema(status.body.dependencies.persistentWriteHealth.byDomain.newsDedup);
		expect(capabilities.body.dependencies.persistentWriteHealth.byDomain)
			.toEqual(status.body.dependencies.persistentWriteHealth.byDomain);
		expect(status.body.dependencies).not.toHaveProperty('firestoreWriteMetrics');
		expect(status.text).not.toContain(providerMessage);
		expect(capabilities.text).not.toContain(providerMessage);
	});

	it('returns healthy persistent-write null fields accepted by the OpenAPI schema', async () => {
		firestoreWriteMetricsService.recordPersistentWriteSuccess('signalOutcomes');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		const health = response.body.dependencies.persistentWriteHealth.byDomain.signalOutcomes;
		expect(health.status).toBe('ok');
		expect(health.lastFailureAt).toBeNull();
		expect(health.lastFailureCategory).toBeNull();
		expectNullHealthFieldsAllowedBySchema(health);
	});

	it('exposes non-secret effective Sentry runtime diagnostics on protected status', async () => {
		const runtimeDiagnostics = {
			initialized: true,
			environment: 'production',
			release: 'cabros-bot@abc1234',
			tracesSampleRate: 0.1,
			tracingEnabled: true,
			dsnRouting: {
				configured: true,
				host: 'o123.ingest.sentry.io',
				projectId: '4510434640330752',
			},
		};
		const spy = jest.spyOn(sentryService, 'getRuntimeDiagnostics').mockReturnValue(runtimeDiagnostics);
		promptStatusSpies.push(spy);

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.sentry.runtime).toEqual(runtimeDiagnostics);
		expect(response.text).not.toContain('dsn-secret');
	});

	it('reports profiling disabled when the effective trace sample rate is zero', async () => {
		process.env.SENTRY_TRACES_SAMPLE_RATE = '0';
		process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE = '0.5';
		const profilingEnabledSpy = jest.spyOn(sentryService, 'isProfilingEnabled').mockReturnValue(false);
		promptStatusSpies.push(profilingEnabledSpy);

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(sentryService.isProfilingEnabled).toHaveBeenCalled();
		expect(response.body.dependencies.sentry.profiling).toEqual({
			enabled: false,
			configured: true,
			ready: false,
			status: 'disabled',
		});
	});

	it('returns machine-readable status on /api/status', async () => {
		const start = process.hrtime.bigint();
		process.env.WORKER_STARTUP_JITTER_MS = '1000';
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS = '125';
		remoteConfigService._setRemoteOverridesForTesting({ WORKER_STARTUP_JITTER_MS: 2000 }, Date.now());
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
		assertWithinBudget('/api/status', durationMs);

		expect(response.status).toBe(200);
		expect(response.body.service).toEqual({
			name: 'cabros-bot-test',
			version: expect.any(String),
			commit: 'abcdef1234567890',
			environment: 'test',
		});
		expect(response.body.service).not.toHaveProperty('timestamp');
		expect(response.body.featureFlags.telegramBot).toBe(true);
		expect(response.body.featureFlags.canaryAlert).toBe(false);
		expect(response.body.featureFlags.priceQuoteCache).toBe(true);
		expect(response.body.dependencies.priceQuoteCache).toMatchObject({
			enabled: true, mode: 'in-memory', storage: 'memory',
			ttlMs: { crypto: 15000, equity: 60000 }, maxEntriesPerBucket: 256,
		});
		expect(response.body.readiness).toEqual(expect.objectContaining({
			status: 'pending',
			ready: false,
			components: expect.objectContaining({
				telegramBot: { status: 'pending' },
			}),
		}));
		expect(response.body.deliveryChannels.telegram).toEqual({ enabled: true, status: 'ready' });
		expect(response.body.dependencies.startupJitter).toEqual({
			global: 2000,
			signalOutcome: 125,
			redrive: 2000,
			scannerPreset: 2000,
			remoteConfig: 2000,
		});
		expect(response.body.dependencies.gemini).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			circuitBreaker: defaultCircuitBreaker,
		});
		expect(response.body.dependencies.geminiQuota).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			windowStartedAt: null,
			windowDurationMs: 60000,
			requestsInWindow: 0,
			exhaustedEventsInWindow: 0,
			lastExhaustedAt: null,
			quotaStatus: 'healthy',
			cooldownActive: false,
			remainingCooldownMs: 0,
			lastTriggeredAt: null,
			triggersTotal: 0,
			braveFallbacksDuringCooldown: 0,
			lastBraveFallbackAt: null,
			concurrencyGate: {
				maxConcurrent: null,
				queueTimeoutMs: 0,
				inFlight: 0,
				queueDepth: 0,
				acquiredTotal: 0,
				shedTotal: 0,
				timeoutTotal: 0,
				abortedTotal: 0,
			},
			metrics: {
				totalRequests: 0,
				successRequests: 0,
				failureRequests: 0,
				timeoutRequests: 0,
			},
		});
		expect(response.body.dependencies.groundingCoalescing).toEqual({
			enabled: false,
			windowMs: 0,
			activeEntries: 0,
			hits: 0,
			misses: 0,
			failures: 0,
		});
		expect(response.body.dependencies.tradingViewMcp).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			ready: false,
			status: 'unknown',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
			timeoutMs: 12000,
			timeoutSource: 'default',
			enrichmentBudgetMs: 12000,
			enrichmentBudgetSource: 'default',
			circuitBreaker: {
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
				lastStateChangeAt: null,
				failureThreshold: 5,
				cooldownMs: 600000,
			},
			warmup: {
				enabled: true,
				running: false,
				intervalMs: 600000,
				timeoutMs: 60000,
				lastProbeAt: null,
				lastSuccessAt: null,
				lastFailureAt: null,
				lastDurationMs: null,
				lastStatus: 'not_attempted',
				lastErrorReason: null,
				consecutiveFailures: 0,
				totalProbes: 0,
				successCount: 0,
				failureCount: 0,
			},
			errorCategoryCounts: {
				circuit_breaker_open: 0,
				provider_unavailable: 0,
				upstream_tool_error: 0,
				not_found: 0,
				http_5xx: 0,
				http_4xx: 0,
				timeout: 0,
				invalid_response: 0,
				request_failed: 0,
			},
			toolMetrics: {},
		}));
		expect(response.body.dependencies.tradingViewMcp.mcpTools).toEqual(expect.objectContaining({
			discoveredSource: expect.any(String),
			wired: expect.objectContaining({
				coin_analysis: expect.objectContaining({ wired: true }),
				top_gainers: expect.objectContaining({ wired: true }),
			}),
		}));
		expect(response.body.dependencies.braveSearch).toEqual({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
		});
		expect(response.body.featureFlags.tradingViewConfluenceEnrichment).toBe(false);
		expect(response.body.dependencies.sentry.status).toBe('ready');
		expect(response.body.dependencies.webhookAuth).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			rotationEnabled: false,
			slots: ['current'],
			previousExpiresAt: null,
			scope: 'webhook',
		});
		expect(response.body.dependencies.adminApiKey).toEqual(expect.objectContaining({
			scope: 'admin',
		}));
		expect(response.body.dependencies.binanceTradingApiKey).toEqual(expect.objectContaining({
			scope: 'binance-trading',
		}));
	});

	it('reports API key rotation slots when ENABLE_API_KEY_ROTATION is true', async () => {
		process.env.ENABLE_API_KEY_ROTATION = 'true';
		process.env.WEBHOOK_API_KEY = 'status-key';
		process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
		process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT = '2999-12-31T23:59:59.000Z';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.webhookAuth).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			rotationEnabled: true,
			slots: ['current', 'previous'],
			previousExpiresAt: '2999-12-31T23:59:59.000Z',
			metrics: {
				requestsBySlot: expect.objectContaining({
					current: expect.any(Number),
					previous: expect.any(Number),
					next: expect.any(Number),
				}),
			},
			scope: 'webhook',
		});
		expect(response.body.dependencies.adminApiKey).toEqual(expect.objectContaining({
			scope: 'admin',
		}));
		expect(response.body.dependencies.binanceTradingApiKey).toEqual(expect.objectContaining({
			scope: 'binance-trading',
		}));
	});

	it('reports preset destination routing support without exposing destination data', async () => {
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.presetBoundDestinations).toBe(true);
		expect(response.body.dependencies.presetBoundDestinations).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			channels: ['telegram', 'whatsapp', 'discord'],
			maxDestinationsPerChannel: 20,
		});
		expect(response.text).not.toMatch(/telegramChatIds|whatsappChatIds|discordWebhookUrls/);
	});

	it('publishes supported Binance Spot order types without changing the feature flag shape', async () => {
		const supportedOrderTypes = [
			'MARKET',
			'LIMIT',
			'LIMIT_MAKER',
			'STOP_LOSS',
			'STOP_LOSS_LIMIT',
			'TAKE_PROFIT',
			'TAKE_PROFIT_LIMIT',
			'BRACKET_LIMIT',
		];
		for (const path of ['/api/status', '/api/capabilities']) {
			const response = await request(app).get(path).set('x-api-key', 'status-key');
			expect(response.status).toBe(200);
			expect(response.body.featureFlags.binanceTrading).toEqual(expect.any(Boolean));
			expect(response.body.dependencies.binanceTrading.supportedOrderTypes).toEqual(supportedOrderTypes);
		}
	});

	it('exposes only numeric background timer counts on both status aliases', async () => {
		const status = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		const capabilities = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(status.status).toBe(200);
		expect(capabilities.status).toBe(200);
		const stats = status.body.dependencies.backgroundTimers;
		expect(Object.keys(stats).sort()).toEqual(['drained', 'failed', 'registered']);
		for (const [field, value] of Object.entries(stats)) {
			expect(Number.isInteger(value)).toBe(true);
			expect(value).toBeGreaterThanOrEqual(0);
			expect(backgroundTimerStatsSchema.properties[field].type).toBe('integer');
		}
		expect(capabilities.body.dependencies.backgroundTimers).toEqual(stats);
		expect(status.text).not.toMatch(/notification-redrive|idempotency-cleanup|lease-renewal/);
	});

	it('exposes rolling alert-path MCP enrichment rates', async () => {
		tradingViewMcpService.runtimeStatus = {
			status: 'degraded',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
			enrichment: {
				lastStatus: null,
				fullCount: 0,
				partialCount: 0,
				failedCount: 0,
			},
		};
		tradingViewMcpService._recordEnrichmentStatus('full');
		tradingViewMcpService._recordEnrichmentStatus('failed');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.tradingViewMcp.enrichment.alertPath).toEqual(expect.objectContaining({
			totalCount: 2,
			appliedCount: 1,
			failedCount: 1,
			appliedRate24h: 50,
			failureRate24h: 50,
		}));
	});

	it('reports tradingViewConfluenceEnrichment as true only when explicitly configured to true', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.tradingViewConfluenceEnrichment).toBe(true);
	});

	it('reports canaryAlert as true when enabled', async () => {
		process.env.ENABLE_CANARY_ALERT = 'true';
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.canaryAlert).toBe(true);
	});

	it('exposes deliveryHealth as an empty object when NotificationManager is not initialized', async () => {
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body).toHaveProperty('deliveryHealth');
		expect(response.body.deliveryHealth).toEqual({});
	});

	it('exposes MCP tool inventory under dependencies.tradingViewMcp.mcpTools using the static fallback catalog', async () => {
		const originalFetch = tradingViewMcpService.mcpToolInventory._fetch;
		tradingViewMcpService.mcpToolInventory._fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
		tradingViewMcpService.mcpToolInventory._resetForTesting();
		tradingViewMcpService.mcpToolInventory._url = 'https://example.test/mcp';
		try {
			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			const mcpTools = response.body.dependencies.tradingViewMcp.mcpTools;
			expect(mcpTools).toBeDefined();
			expect(mcpTools.discoveredSource).toBe('fallback-static-catalog');
			expect(Array.isArray(mcpTools.discovered)).toBe(true);
			expect(mcpTools.discovered).toEqual(expect.arrayContaining([
				'coin_analysis',
				'combined_analysis',
				'multi_timeframe_analysis',
				'volume_confirmation_analysis',
				'top_gainers',
				'top_losers',
				'volume_breakout_scanner',
				'smart_volume_scanner',
				'bollinger_scan',
				'backtest_strategy',
				'compare_strategies',
				'walk_forward_backtest_strategy',
				'multi_agent_analysis',
				'market_snapshot',
				'rating_filter',
				'consecutive_candles_scan',
				'advanced_candle_pattern',
			]));
			expect(mcpTools.wired.coin_analysis).toEqual(expect.objectContaining({
				wired: true,
				callers: ['enrichFromSignal', 'alert/grounding'],
				lastSuccessAt: null,
				lastFailureAt: null,
			}));
			expect(mcpTools.wired.top_gainers).toEqual(expect.objectContaining({
				wired: true,
				callers: ['marketScanner'],
			}));
			expect(mcpTools.wired.backtest_strategy).toEqual(expect.objectContaining({ wired: false }));
			expect(mcpTools.wired.multi_agent_analysis).toEqual(expect.objectContaining({ wired: false }));
			expect(typeof mcpTools.discoveredAt).toBe('string');
		} finally {
			tradingViewMcpService.mcpToolInventory._fetch = originalFetch;
		}
	});

	it('records per-tool telemetry in the MCP tool inventory after a successful call', async () => {
		const originalCallTool = tradingViewMcpService._callTool;
		tradingViewMcpService._callTool = jest.fn().mockResolvedValue({
			price_data: { current_price: 70000 },
		});
		try {
			await tradingViewMcpService.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			});

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			const coinTelemetry = response.body.dependencies.tradingViewMcp.mcpTools.wired.coin_analysis;
			expect(coinTelemetry.lastSuccessAt).not.toBeNull();
		} finally {
			tradingViewMcpService._callTool = originalCallTool;
		}
	});

	it('returns an empty wired inventory when TradingView MCP enrichment is disabled and discovery fails', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'false';
		const originalFetch = tradingViewMcpService.mcpToolInventory._fetch;
		tradingViewMcpService.mcpToolInventory._fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
		tradingViewMcpService.mcpToolInventory._resetForTesting();
		tradingViewMcpService.mcpToolInventory._url = 'https://example.test/mcp';
		try {
			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			const mcpTools = response.body.dependencies.tradingViewMcp.mcpTools;
			expect(mcpTools.discoveredSource).toBe('fallback-static-catalog');
			expect(mcpTools.discovered).toEqual(expect.arrayContaining(['coin_analysis', 'multi_agent_analysis']));
			expect(mcpTools.wired.coin_analysis.wired).toBe(true);
			expect(mcpTools.wired.multi_agent_analysis.wired).toBe(false);
		} finally {
			tradingViewMcpService.mcpToolInventory._fetch = originalFetch;
		}
	});

	it('reports scanner presets as ephemeral when no Firestore gate is enabled', async () => {
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		delete process.env.ENABLE_FIRESTORE_SCANNER_PRESETS;
		delete process.env.ENABLE_FIRESTORE_JOB_STORAGE;
		delete process.env.ENABLE_SIGNAL_OUTCOME_TRACKING;
		delete process.env.ENABLE_SHADOW_MODE_OUTCOME_TRACKING;

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');
		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreScannerPresets).toBe(false);
		expect(response.body.dependencies.scannerPresetStorage).toEqual(expect.objectContaining({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			mode: 'ephemeral',
			backend: 'memory',
			failOpen: true,
			collection: 'scannerPresets',
			pendingWrites: 0,
			inFlightWrites: 0,
			pendingDeletes: 0,
			oldestPendingWriteAt: null,
			lastReadFellBack: false,
		}));
	});

	it('reports firestoreChatPreferences feature flag and dependency status when disabled and enabled', async () => {
		delete process.env.ENABLE_FIRESTORE_CHAT_PREFERENCES;
		let res = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(res.status).toBe(200);
		expect(res.body.featureFlags.firestoreChatPreferences).toBe(false);
		expect(res.body.dependencies.chatPreferences.enabled).toBe(false);

		process.env.ENABLE_FIRESTORE_CHAT_PREFERENCES = 'true';
		res = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(res.status).toBe(200);
		expect(res.body.featureFlags.firestoreChatPreferences).toBe(true);
		expect(res.body.dependencies.chatPreferences.enabled).toBe(true);
		expect(res.body.dependencies.chatPreferences.cachedCount).toEqual(expect.any(Number));
	});

	it('reports durable scanner preset storage from its dedicated Firestore gate', async () => {
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		process.env.ENABLE_FIRESTORE_SCANNER_PRESETS = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreScannerPresets).toBe(true);
		// `ready` here is proven by the bounded durable read `/api/status` runs, not
		// inferred from credential shape (#1342). The observed counters are a
		// process-local window that only a restart clears, so they are asserted by type.
		expect(response.body.dependencies.scannerPresetStorage).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			readiness: 'verified',
			mode: 'durable',
			backend: 'firestore',
			failOpen: true,
			collection: 'scannerPresets',
			operationsAttempted: expect.any(Number),
			operationsSucceeded: expect.any(Number),
			operationsFailed: 0,
			consecutiveFailures: 0,
			lastSuccessAt: expect.any(String),
			pendingWrites: 0,
			inFlightWrites: 0,
			pendingDeletes: 0,
			oldestPendingWriteAt: null,
			lastReadFellBack: false,
		}));
	});

	it('does not report durable scanner presets from the alert storage gate', async () => {
		process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
		delete process.env.ENABLE_FIRESTORE_SCANNER_PRESETS;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreScannerPresets).toBe(false);
		expect(response.body.dependencies.scannerPresetStorage).toEqual(expect.objectContaining({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			mode: 'ephemeral',
			backend: 'memory',
			failOpen: true,
			collection: 'scannerPresets',
			pendingWrites: 0,
			inFlightWrites: 0,
			pendingDeletes: 0,
			oldestPendingWriteAt: null,
			lastReadFellBack: false,
		}));
	});

	it('reports scanner preset storage as misconfigured without usable credentials', async () => {
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		process.env.ENABLE_FIRESTORE_SCANNER_PRESETS = 'true';
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.scannerPresetStorage).toEqual(expect.objectContaining({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
			mode: 'ephemeral',
			backend: 'memory',
			failOpen: true,
			collection: 'scannerPresets',
			pendingWrites: 0,
			inFlightWrites: 0,
			pendingDeletes: 0,
			oldestPendingWriteAt: null,
		}));
	});

	it('reports degraded durable scanner preset storage after a durable read failure', async () => {
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		process.env.ENABLE_FIRESTORE_SCANNER_PRESETS = 'true';

		// Prove durability first, which also arms the probe cooldown so the verdict below
		// reflects the read failure rather than a fresh probe.
		await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key')
			.expect(200);

		admin.__mockGet.mockRejectedValueOnce(new Error('Temporary Firestore outage'));
		await request(app)
			.get('/api/scanner-presets')
			.set('x-api-key', 'status-key')
			.expect(200);

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.scannerPresetStorage).toEqual(expect.objectContaining({
			enabled: true,
			// Credentials are valid, so this is a store fault and not `misconfigured`
			// (#1342): the operator must not be sent to fix credentials that work.
			configured: true,
			ready: false,
			status: 'degraded',
			mode: 'durable',
			backend: 'firestore',
			lastErrorReason: 'firestore_unavailable',
			consecutiveFailures: 1,
			lastReadFellBack: true,
		}));
	});

	it('reports Cloudflare AI Gateway as disabled by default', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.cloudflareAig).toBe(false);
		expect(response.body.dependencies.cloudflareAig.enabled).toBe(false);
	});

	it('reports Cloudflare AI Gateway as ready only when it is actually the routed provider', async () => {
		process.env.ENABLE_CLOUDFLARE_AIG = 'true';
		process.env.CF_AIG_TOKEN = 'cloudflare-token';
		process.env.CF_AIG_BASE_URL = 'https://gateway.ai.cloudflare.com/v1/xyz/default/compat';
		process.env.MODEL_PROVIDER = 'cloudflare';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.cloudflareAig).toBe(true);
		expect(response.body.dependencies.cloudflareAig).toEqual({
			enabled: true,
			configured: true,
			routed: true,
			provider: 'cloudflare',
			ready: true,
			status: 'ready',
		});
	});

	it('reports Firebase admin auth as disabled by default', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firebaseAdminAuth).toBe(false);
		expect(response.body.dependencies.adminAuth).toMatchObject({
			enabled: false,
			provider: null,
			signIn: null,
			verifierConfigured: false,
			browserConfigConfigured: false,
			ready: false,
			status: 'disabled',
			verificationSuccessCount: 0,
			verifierUnavailableCount: 0,
			consecutiveFailures: 0,
			lastSuccessAt: null,
			lastUnavailableAt: null,
		});
	});

	it('reports Firebase admin auth when enabled but not yet proven by a sign-in', async () => {
		process.env.ENABLE_FIREBASE_ADMIN_AUTH = 'true';
		process.env.FIREBASE_WEB_API_KEY = 'web-key';
		process.env.FIREBASE_AUTH_DOMAIN = 'test-project.firebaseapp.com';
		process.env.FIREBASE_PROJECT_ID = 'test-project';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firebaseAdminAuth).toBe(true);
		expect(response.body.dependencies.adminAuth).toMatchObject({
			enabled: true,
			provider: 'firebase',
			signIn: 'email-password',
			verifierConfigured: true,
			browserConfigConfigured: true,
			apiKeyFallbackConfigured: true,
			ready: false,
			status: 'unverified',
		});
	});

	it('never leaks Firebase Web configuration values through the status payload', async () => {
		process.env.ENABLE_FIREBASE_ADMIN_AUTH = 'true';
		process.env.FIREBASE_WEB_API_KEY = 'web-key-that-must-not-leak';
		process.env.FIREBASE_AUTH_DOMAIN = 'test-project.firebaseapp.com';
		process.env.FIREBASE_PROJECT_ID = 'test-project';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(JSON.stringify(response.body.dependencies.adminAuth))
			.not.toContain('web-key-that-must-not-leak');
		expect(JSON.stringify(response.body.dependencies.adminAuth))
			.not.toContain('test-project.firebaseapp.com');
	});

	/**
	 * Issue #1115: `ENABLE_CLOUDFLARE_AIG` does not select the runtime provider —
	 * `MODEL_PROVIDER` does. Deriving `ready` from env-var presence alone made the
	 * documented enablement steps report `ready: true` while `MODEL_PROVIDER=gemini`
	 * sent 100% of LLM traffic straight to Google and zero requests touched the
	 * gateway. Credentials present but not routed must not read as ready.
	 */
	it('does not report Cloudflare AI Gateway as ready when credentials are present but it is not the routed provider', async () => {
		process.env.ENABLE_CLOUDFLARE_AIG = 'true';
		process.env.CF_AIG_TOKEN = 'cloudflare-token';
		process.env.CF_AIG_BASE_URL = 'https://gateway.ai.cloudflare.com/v1/xyz/default/compat';
		process.env.MODEL_PROVIDER = 'gemini';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.cloudflareAig).toBe(true);
		expect(response.body.dependencies.cloudflareAig).toEqual({
			enabled: true,
			configured: true,
			routed: false,
			provider: 'gemini',
			ready: false,
			status: 'inactive',
		});
	});

	it('does not report Cloudflare AI Gateway as ready when it is the routed provider but credentials are missing', async () => {
		process.env.ENABLE_CLOUDFLARE_AIG = 'true';
		process.env.MODEL_PROVIDER = 'cloudflare';
		delete process.env.CF_AIG_TOKEN;
		delete process.env.CF_AIG_BASE_URL;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.cloudflareAig).toEqual({
			enabled: true,
			configured: false,
			routed: true,
			provider: 'cloudflare',
			ready: false,
			status: 'misconfigured',
		});
	});

	it('reports TradingView volume confirmation as disabled by default', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.tradingViewVolumeConfirmation).toBe(false);
		expect(response.body.dependencies.tradingViewVolumeConfirmation).toEqual({
			enabled: false,
			configured: true,
			ready: false,
			status: 'disabled',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
			circuitBreaker: {
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
				lastStateChangeAt: null,
				failureThreshold: 5,
				cooldownMs: 600000,
			},
		});
	});

	it('reports news monitor test mode as disabled by default', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.newsMonitorTestMode).toBe(false);
	});

	it('reports news monitor test mode when enabled', async () => {
		process.env.ENABLE_NEWS_MONITOR_TEST_MODE = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.newsMonitorTestMode).toBe(true);
	});

	it('reports the optional news monitor classifier gate', async () => {
		let response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.newsMonitorClassifier).toBe(false);

		process.env.ENABLE_NEWS_MONITOR_CLASSIFIER = 'true';
		response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.newsMonitorClassifier).toBe(true);
	});

	it('reports the isolated Binance Margin simulator gate and read-only status (#1604)', async () => {
		let response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.binanceMarginSimulator).toBe(false);
		expect(response.body.dependencies.binanceMargin).toMatchObject({
			enabled: false,
			mode: 'simulator',
			supportedModes: ['simulator'],
			noLiveFallback: true,
			scope: 'isolated',
			status: 'disabled',
			state: 'idle',
			flat: false,
			complete: false,
			residualDebt: '0',
		});
		expect(JSON.stringify(response.body.dependencies.binanceMargin)).not.toContain('tradingControl/state');
		expect(JSON.stringify(response.body.dependencies.binanceMargin)).not.toContain('BINANCE_API_KEY');

		process.env.ENABLE_BINANCE_MARGIN_SIMULATOR = 'true';
		response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.binanceMarginSimulator).toBe(true);
		expect(response.body.dependencies.binanceMargin).toMatchObject({
			enabled: true,
			status: 'ready',
			noLiveFallback: true,
		});
	});

	it('reports message footer metadata as enabled by default', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.messageFooterMetadata).toBe(true);
	});

	it('reports message footer metadata as disabled when explicitly disabled', async () => {
		process.env.ENABLE_MESSAGE_FOOTER_METADATA = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.messageFooterMetadata).toBe(false);
	});

	it('reports signal class marker as enabled by default', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.signalClassMarker).toBe(true);
	});

	it('reports signal class marker as disabled when explicitly disabled', async () => {
		process.env.ENABLE_SIGNAL_CLASS_MARKER = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.signalClassMarker).toBe(false);
	});

	it('reports telegram command rate limiting as enabled by default in featureFlags and dependencies.telegram', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.telegramCommandRateLimiting).toBe(true);
		expect(response.body.dependencies.telegram.commandRateLimiting).toBe(true);
	});

	it('reports telegram command rate limiting as disabled when explicitly disabled', async () => {
		process.env.ENABLE_TELEGRAM_COMMAND_RATE_LIMITING = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.telegramCommandRateLimiting).toBe(false);
		expect(response.body.dependencies.telegram.commandRateLimiting).toBe(false);
	});

	it('omits signal classification metrics until an alert has been classified', async () => {
		signalClassMetrics.reset();

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.signalClassClassification).toBeUndefined();
	});

	it('reports an honest zero population rate when every alert is unknown', async () => {
		signalClassMetrics.reset();
		signalClassMetrics.record('unknown');
		signalClassMetrics.record('unknown');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		const classification = response.body.dependencies.signalClassClassification;
		expect(classification.populationRate).toBe(0);
		expect(classification.classifiedAlerts).toBe(0);
		expect(classification.unknownAlerts).toBe(2);
		expect(classification.byClass).toEqual({ unknown: 2 });
		// Non-secret operational counters only — no alert text, no symbols.
		expect(JSON.stringify(classification)).not.toMatch(/BTCUSDT|ETHUSDT/i);
	});

	it('reports a non-zero signal classification population rate', async () => {
		signalClassMetrics.reset();
		signalClassMetrics.record('breakout');
		signalClassMetrics.record('unknown');

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		const classification = response.body.dependencies.signalClassClassification;
		expect(classification.totalAlerts).toBe(2);
		expect(classification.classifiedAlerts).toBe(1);
		expect(classification.populationRate).toBe(0.5);
		expect(classification.byClass).toEqual({ breakout: 1, unknown: 1 });
	});

	it('reports alert signal repeat suppression as disabled by default', async () => {
		delete process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.alertSignalRepeatSuppression).toBe(false);
		expect(response.body.dependencies.alertSignalRepeatSuppression).toEqual({
			enabled: false,
			suppressedCount: expect.any(Number),
			lastSuppressedAt: null,
			activeTrackedSignals: 0,
		});
	});

	it('reports alert signal repeat suppression when enabled', async () => {
		process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'true';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.alertSignalRepeatSuppression).toBe(true);
		expect(response.body.dependencies.alertSignalRepeatSuppression.enabled).toBe(true);
	});

	it('reports global alert budget as enabled by default with the default capacity', async () => {
		delete process.env.GLOBAL_ALERT_BUDGET_PER_24H;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.globalAlertBudget).toBe(true);
		expect(response.body.dependencies.globalAlertBudget).toEqual(expect.objectContaining({
			enabled: true,
			used: 0,
			reserved: 0,
			attempted: 0,
			succeeded: 0,
			failed: 0,
			ambiguous: 0,
			capacity: 500,
			remaining: 500,
			resetAt: expect.any(String),
		}));
	});

	it('reports global alert budget as disabled when capacity is set to 0', async () => {
		process.env.GLOBAL_ALERT_BUDGET_PER_24H = '0';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.globalAlertBudget).toBe(false);
		expect(response.body.dependencies.globalAlertBudget).toEqual(expect.objectContaining({
			enabled: false,
			used: 0,
			capacity: 0,
			remaining: 0,
			resetAt: expect.any(String),
		}));
	});

	it('reports global alert budget with a custom capacity', async () => {
		process.env.GLOBAL_ALERT_BUDGET_PER_24H = '100';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.globalAlertBudget).toBe(true);
		expect(response.body.dependencies.globalAlertBudget).toEqual(expect.objectContaining({
			enabled: true,
			used: 0,
			capacity: 100,
			remaining: 100,
			resetAt: expect.any(String),
		}));
	});

	it('reports alert cross-timeframe suppression as disabled by default', async () => {
		delete process.env.ENABLE_ALERT_CROSS_TF_SUPPRESSION;
		delete process.env.ALERT_CROSS_TF_WINDOW_MS;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.alertCrossTimeframeSuppression).toBe(false);
		expect(response.body.dependencies.alertCrossTimeframeSuppression).toEqual({
			enabled: false,
			suppressedCount: expect.any(Number),
			lastSuppressedAt: null,
			activeTrackedSignals: 0,
			windowMs: 60000,
		});
	});

	it('reports alert cross-timeframe suppression and its effective window when enabled', async () => {
		process.env.ENABLE_ALERT_CROSS_TF_SUPPRESSION = 'true';
		process.env.ALERT_CROSS_TF_WINDOW_MS = '45000';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.alertCrossTimeframeSuppression).toBe(true);
		expect(response.body.dependencies.alertCrossTimeframeSuppression).toMatchObject({
			enabled: true,
			windowMs: 45000,
			suppressedCount: expect.any(Number),
			lastSuppressedAt: null,
			activeTrackedSignals: expect.any(Number),
		});
	});

	it('falls back to the default cross-timeframe window for an out-of-range value', async () => {
		process.env.ENABLE_ALERT_CROSS_TF_SUPPRESSION = 'true';
		process.env.ALERT_CROSS_TF_WINDOW_MS = '99999999';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.alertCrossTimeframeSuppression.windowMs).toBe(60000);
	});

	it('reports alert HTF render feature flag as true by default', async () => {
		delete process.env.ENABLE_ALERT_HTF_RENDER;

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.alertHtfRender).toBe(true);
	});

	it('reports alert HTF render feature flag as false when disabled', async () => {
		process.env.ENABLE_ALERT_HTF_RENDER = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.alertHtfRender).toBe(false);
	});

	it('reports symbol analysis multi-agent feature flag as false by default', async () => {
		delete process.env.ENABLE_SYMBOL_ANALYSIS_MULTI_AGENT;

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.symbolAnalysisMultiAgent).toBe(false);
	});

	it('reports symbol analysis multi-agent feature flag as true when enabled via env', async () => {
		process.env.ENABLE_SYMBOL_ANALYSIS_MULTI_AGENT = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.symbolAnalysisMultiAgent).toBe(true);
	});

	it('reports symbol analysis multi-agent feature flag as true when enabled via remote config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		remoteConfigService._setRemoteOverridesForTesting(
			{ ENABLE_SYMBOL_ANALYSIS_MULTI_AGENT: true },
			Date.now(),
		);

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.symbolAnalysisMultiAgent).toBe(true);
	});

	it('reports api-only mode feature flag as false by default', async () => {
		delete process.env.ENABLE_API_ONLY_MODE;

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.apiOnlyMode).toBe(false);
	});

	it('reports api-only mode feature flag as true when enabled via env', async () => {
		process.env.ENABLE_API_ONLY_MODE = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.apiOnlyMode).toBe(true);
	});

	it('reports api-only mode feature flag as true when enabled via remote config', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		remoteConfigService._setRemoteOverridesForTesting(
			{ ENABLE_API_ONLY_MODE: true },
			Date.now(),
		);

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.apiOnlyMode).toBe(true);
	});

	it('reports safe Firebase Remote Config load metadata without values and honest readiness', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firebaseRemoteConfig).toBe(true);
		expect(response.body.dependencies.firebaseRemoteConfig).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			ready: false,
			status: 'unknown',
			source: 'environment',
			templateVersion: null,
			lastSuccessfulLoad: null,
			lastErrorCategory: null,
			consecutiveFailures: 0,
		}));
		expect(JSON.stringify(response.body.dependencies.firebaseRemoteConfig)).not.toContain('gemini-key');

		// When remote overrides are loaded and fresh, status reports ready: true
		const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');
		remoteConfigService._setRemoteOverridesForTesting({ NEWS_ALERT_THRESHOLD: 0.85 }, Date.now());

		const readyResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(readyResponse.status).toBe(200);
		expect(readyResponse.body.dependencies.firebaseRemoteConfig).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			source: 'remote',
			templateVersion: 'test',
			lastSuccessfulLoad: expect.any(String),
			consecutiveFailures: 0,
		}));
	});

	// Issue #598: production reported `enabled: true, configured: true` with a
	// never-loaded server template. The status contract must make the
	// unready-but-configured state explicit so an operator cannot mistake
	// "wired up" for "actually serving remote values".
	it('reports an explicit unready state while the server template has never loaded', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		const remoteConfig = response.body.dependencies.firebaseRemoteConfig;

		expect(remoteConfig.ready).toBe(false);
		expect(remoteConfig.lastSuccessfulLoad).toBeNull();
		expect(remoteConfig.status).not.toBe('ready');
		expect(response.body.featureFlags.firebaseRemoteConfig).toBe(true);
		// `enabled` + `configured` alone must not read as "template is live".
		expect(remoteConfig.templatePublished).toBe(false);
	});

	it('keeps /api/capabilities readiness consistent with /api/status', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';

		const statusResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		const capabilitiesResponse = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(statusResponse.status).toBe(200);
		expect(capabilitiesResponse.status).toBe(200);
		expect(capabilitiesResponse.body.dependencies.firebaseRemoteConfig)
			.toEqual(statusResponse.body.dependencies.firebaseRemoteConfig);
	});

	it('reports signal outcome tracking from the canonical environment variable', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.signalOutcomeTracking).toBe(true);
		expect(response.body.featureFlags.outcomesLeaderboard).toBe(true);
		expect(response.body.dependencies.signalOutcomeWorker.enabled).toBe(true);
	});

	it('derives featureFlags.outcomesLeaderboard from signalOutcomeTracking and allows Remote Config runtime toggle', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'false';
		const disabledRes = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		expect(disabledRes.status).toBe(200);
		expect(disabledRes.body.featureFlags.outcomesLeaderboard).toBe(false);

		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');
		remoteConfigService._setRemoteOverridesForTesting({ ENABLE_OUTCOMES_LEADERBOARD: false });
		try {
			const overriddenRes = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');
			expect(overriddenRes.status).toBe(200);
			expect(overriddenRes.body.featureFlags.signalOutcomeTracking).toBe(true);
			expect(overriddenRes.body.featureFlags.outcomesLeaderboard).toBe(false);
		} finally {
			remoteConfigService._resetForTesting();
		}
	});

	it('separates Langfuse configuration readiness from actual prompt serving', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'true';
		process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-status-public';
		process.env.LANGFUSE_SECRET_KEY = 'sk-lf-status-secret';
		process.env.LANGFUSE_PROMPT_LABEL = 'production';
		process.env.LANGFUSE_PROMPT_CACHE_TTL_SECONDS = '60';

		const { PromptService } = require('../../src/services/prompts');
		// A real, never-used service yields the honest "configured but serving nothing yet" snapshot.
		promptStatusSpies.push(
			jest.spyOn(getPromptService(), 'getPromptResolutionStatus')
				.mockReturnValue(new PromptService({ logger: { warn: jest.fn(), debug: jest.fn() } }).getPromptResolutionStatus()),
		);

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		// Configuration/reachability keeps master's prompt-readiness shape (it answers
		// "is the probe verified", not "were prompts served"). The serving facts live in
		// dependencies.langfusePrompts below.
		expect(response.body.featureFlags.langfusePrompts).toBe(true);
		expect(response.body.dependencies.langfuse).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			readiness: 'unverified',
			failOpen: true,
		}));
		// Prompt serving is a separate, honest fact.
		expect(response.body.dependencies.langfusePrompts).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			servingStatus: 'no_traffic',
			servingPrompts: false,
			label: 'production',
			cacheTtlSeconds: 60,
			totalResolutions: 0,
			langfuseResolutions: 0,
			localResolutions: 0,
			localResolutionRatePercent: null,
			remoteFetchAttempts: 0,
			remoteFetchSuccesses: 0,
			remoteFetchFailures: 0,
			remoteFetchSuccessRatePercent: null,
			lastSuccessfulFetchAt: null,
			lastErrorCategory: null,
			consecutiveFailures: 0,
			prompts: [],
		}));
		expect(JSON.stringify(response.body.dependencies.langfusePrompts)).not.toContain('sk-lf-status-secret');
		expect(JSON.stringify(response.body.dependencies.langfusePrompts)).not.toContain('pk-lf-status-public');
	});

	it('exposes sanitized durable prompt drift status on /api/status', async () => {
		const { promptDriftService } = require('../../src/services/prompts/PromptDriftService');
		promptStatusSpies.push(jest.spyOn(promptDriftService, 'refresh').mockResolvedValue(true));
		promptStatusSpies.push(jest.spyOn(promptDriftService, 'getStatus').mockReturnValue({
			durableReadReady: true,
			driftCount24h: 2,
			lastDriftDetectedAt: '2026-10-28T08:00:00.000Z',
			lastDriftPromptName: 'alert-enrichment',
		}));

		const response = await request(app).get('/api/status').set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(promptDriftService.refresh).toHaveBeenCalled();
		expect(response.body.dependencies.promptLifecycle).toEqual({
			durableReadReady: true,
			driftCount24h: 2,
			lastDriftDetectedAt: '2026-10-28T08:00:00.000Z',
			lastDriftPromptName: 'alert-enrichment',
		});
	});

	it('exposes prompt-resolution telemetry on /api/capabilities with per-prompt resolved source', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'true';
		process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-status-public';
		process.env.LANGFUSE_SECRET_KEY = 'sk-lf-status-secret';

		const { PromptService, PromptKeys } = require('../../src/services/prompts');
		const service = new PromptService({
			logger: { warn: jest.fn(), debug: jest.fn() },
			clientProvider: jest.fn().mockResolvedValue({
				prompt: {
					get: jest.fn().mockResolvedValue({
						version: 12,
						compile: jest.fn().mockReturnValue([
							{
								role: 'system',
								content: 'Remote system prompt with invalidation_level, target_level, setup_type, risk_reward_ratio. 0.9+ only with corroborating sources, 0.6-0.8 partial.',
							},
							{ role: 'user', content: 'Context: {{alertContext}}' },
						]),
					}),
				},
			}),
		});

		await service.getChatPrompt(PromptKeys.ALERT_ENRICHMENT, { alertContext: 'Bitcoin context' });
		service.clientProvider = jest.fn().mockRejectedValue(new Error('connection reset sk-leak-me'));
		await service.getTextPrompt(PromptKeys.MARKET_PRICE_FETCH, { symbol: 'BTCUSDT' });

		promptStatusSpies.push(
			jest.spyOn(getPromptService(), 'getPromptResolutionStatus')
				.mockReturnValue(service.getPromptResolutionStatus()),
		);

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.langfusePrompts).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			servingStatus: 'degraded',
			servingPrompts: true,
			totalResolutions: 2,
			langfuseResolutions: 1,
			localResolutions: 1,
			localResolutionRatePercent: 50,
			remoteFetchAttempts: 2,
			remoteFetchSuccesses: 1,
			remoteFetchFailures: 1,
			remoteFetchSuccessRatePercent: 50,
			lastErrorCategory: 'request_failed',
			consecutiveFailures: 1,
		}));
		expect(response.body.dependencies.langfusePrompts.prompts).toEqual(expect.arrayContaining([
			expect.objectContaining({ name: 'alert-enrichment', lastSource: 'langfuse', lastLangfuseVersion: 12 }),
			expect.objectContaining({ name: 'market-price-fetch', lastSource: 'local' }),
		]));
		// Raw provider error text must never reach the status payload.
		expect(JSON.stringify(response.body.dependencies.langfusePrompts)).not.toContain('sk-leak-me');
	});

	it('surfaces a 100 percent local fallback regression on /api/status', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'true';
		process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-status-public';
		process.env.LANGFUSE_SECRET_KEY = 'sk-lf-status-secret';

		const { PromptService, PromptKeys } = require('../../src/services/prompts');
		const service = new PromptService({
			logger: { warn: jest.fn(), debug: jest.fn() },
			clientProvider: jest.fn().mockResolvedValue({
				prompt: {
					get: jest.fn().mockRejectedValue(new Error('Langfuse prompt not found')),
				},
			}),
		});

		await service.getChatPrompt(PromptKeys.ALERT_ENRICHMENT, { alertContext: 'Bitcoin context' });
		await service.getChatPrompt(PromptKeys.NEWS_ANALYSIS, { symbol: 'BTCUSDT', enrichedContext: 'ctx' });

		promptStatusSpies.push(
			jest.spyOn(getPromptService(), 'getPromptResolutionStatus')
				.mockReturnValue(service.getPromptResolutionStatus()),
		);

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		// Langfuse still reports itself configured/enabled — but the serving fact is
		// now honest and lives in dependencies.langfusePrompts.
		expect(response.body.dependencies.langfuse).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
		}));
		expect(response.body.dependencies.langfusePrompts).toEqual(expect.objectContaining({
			// `ready` is the OBSERVED serving verdict, so a deployment serving nothing
			// from Langfuse must not report ready here - that green light on a
			// local_fallback state is the regression this block exists to expose.
			ready: false,
			servingStatus: 'local_fallback',
			servingPrompts: false,
			langfuseResolutions: 0,
			localResolutions: 2,
			localResolutionRatePercent: 100,
			remoteFetchSuccessRatePercent: 0,
			lastErrorCategory: 'prompt_not_found',
		}));
	});

	it('reports dedicated worker role and heartbeat counters', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
		process.env.SIGNAL_OUTCOME_WORKER_ROLE = 'worker';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.signalOutcomeWorker).toMatchObject({
			role: 'worker',
			running: false,
			breakdownBucketCap: 100,
			lastBreakdownBucketCount: 0,
			lastBreakdownTruncated: false,
			breakdownTruncationCount: 0,
			lastRunScannedCount: 0,
			lastRunPendingCount: 0,
			lastRunErrorCount: 0,
			shutdownRequested: false,
			entryPriceSources: {
				configured: false,
				crypto: ['mcp', 'binance', 'gemini'],
				equity: ['twelve-data'],
			},
			heartbeat: expect.objectContaining({
				worker: 'signal-outcome',
				role: 'worker',
				enabled: true,
				stalenessMultiplier: expect.any(Number),
				thresholdMs: expect.any(Number),
				checkedAt: expect.any(Number),
			}),
		});
	});

	it('marks signal-outcome worker heartbeat as missing when no heartbeat document exists', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
		process.env.SIGNAL_OUTCOME_WORKER_ROLE = 'worker';
		// Reset monitor cache so a stale cached snapshot does not mask the missing state.
		workerHeartbeatMonitor._resetForTesting();

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.signalOutcomeWorker.heartbeat).toMatchObject({
			worker: 'signal-outcome',
			role: 'worker',
			enabled: true,
			hasHeartbeat: false,
			health: 'missing',
		});
	});

	it('reports scanner-preset scheduler heartbeat with role-aware health', async () => {
		process.env.ENABLE_SCANNER_PRESET_SCHEDULER = 'true';
		process.env.SCANNER_PRESET_SCHEDULER_WORKER_ROLE = 'worker';
		workerHeartbeatMonitor._resetForTesting();

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.scannerPresetScheduler.heartbeat).toMatchObject({
			worker: 'scanner-preset-scheduler',
			role: 'worker',
			enabled: true,
			stalenessMultiplier: expect.any(Number),
			checkedAt: expect.any(Number),
		});
	});

	it('reports the sweep lease observability on both status aliases', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
		process.env.SIGNAL_OUTCOME_WORKER_ROLE = 'web';

		const status = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		const capabilities = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(status.status).toBe(200);
		expect(status.body.dependencies.signalOutcomeWorker).toMatchObject({
			leaseMs: 120000,
			lastRunLeaseHeld: false,
			leaseHeldSkipCount: 0,
		});
		expect(capabilities.body.dependencies.signalOutcomeWorker).toMatchObject({
			leaseMs: 120000,
			lastRunLeaseHeld: false,
			leaseHeldSkipCount: 0,
		});
	});

	it('reports the configured sweep lease duration and never lock ownership', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
		process.env.SIGNAL_OUTCOME_WORKER_ROLE = 'web';
		process.env.SIGNAL_OUTCOME_EVALUATION_LEASE_MS = '45000';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.signalOutcomeWorker.leaseMs).toBe(45000);

		// Lease ownership is an internal lock value and must never reach an operator.
		expect(response.text).not.toContain('lockedBy');
		delete process.env.SIGNAL_OUTCOME_EVALUATION_LEASE_MS;
	});

	it('does not report a disabled local scheduler as ready', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
		process.env.SIGNAL_OUTCOME_WORKER_ROLE = 'disabled';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.signalOutcomeWorker).toMatchObject({
			enabled: true,
			role: 'disabled',
			ready: false,
			status: 'disabled',
		});
	});

	it('does not enable signal outcome tracking from the retired legacy environment variable', async () => {
		process.env.ENABLE_SHADOW_MODE_OUTCOME_TRACKING = 'true';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.signalOutcomeTracking).toBe(false);
		expect(response.body.dependencies.signalOutcomeWorker.enabled).toBe(false);
	});

	it('reports equity market-data readiness without exposing provider credentials', async () => {
		process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
		process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
		process.env.TWELVE_DATA_API_KEY = 'secret-equity-key';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.equityMarketData).toBe(true);
		// Credentials have the right shape, but nothing has called the provider yet, so
		// the endpoint must not claim equity outcomes are working (#1116).
		expect(response.body.dependencies.equityMarketData).toEqual({
			provider: 'twelve-data',
			enabled: true,
			configured: true,
			ready: false,
			status: 'unverified',
			readiness: 'unverified',
			requestsAttempted: 0,
			requestsSucceeded: 0,
			requestsFailed: 0,
			consecutiveFailures: 0,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorReason: null,
			circuitBreaker: defaultCircuitBreaker,
			supportedExchanges: ['BATS', 'NASDAQ', 'NYSE', 'AMEX', 'NYSE ARCA', 'FX_IDC', 'SPCFD'],
			timeoutMs: 5000,
			rpm: 0,
		});
		expect(JSON.stringify(response.body)).not.toContain('secret-equity-key');
	});

	it('surfaces an equity market-data provider failure through /api/status', async () => {
		process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
		process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
		process.env.TWELVE_DATA_API_KEY = 'secret-equity-key';

		const originalFetch = global.fetch;
		global.fetch = jest.fn().mockResolvedValue({
			ok: false,
			status: 401,
			headers: new Map(),
			json: async () => ({ code: 401, message: 'Invalid API key' }),
		});
		try {
			await equityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' })
				.catch(() => {});

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.equityMarketData).toMatchObject({
				configured: true,
				ready: false,
				status: 'degraded',
				readiness: 'degraded',
				requestsAttempted: 1,
				requestsFailed: 1,
				lastErrorReason: 'twelve_data_misconfigured',
			});
			expect(JSON.stringify(response.body)).not.toContain('secret-equity-key');
		} finally {
			global.fetch = originalFetch;
			equityMarketDataService._resetReadinessForTesting();
		}
	});

	// Issue #1180 enables durable news-monitor analysis records in production. Every
	// Firestore error in `NewsAnalysisStorageService` is swallowed so alert delivery
	// continues, so `featureFlags.firestoreNewsAnalysis` alone reports what was
	// configured, not what executed: a deployment whose credentials look valid but
	// cannot reach Firestore would have read as working.
	it('reports news analysis storage as unverified while credentials only look valid', async () => {
		process.env.ENABLE_FIRESTORE_NEWS_ANALYSIS = 'true';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = validFirestoreServiceAccountJson;
		newsAnalysisStorageService.__resetFirestoreClient();
		newsAnalysisStorageService.__resetReadinessForTesting();

		try {
			const response = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.firestoreNewsAnalysis).toBe(true);
			expect(response.body.dependencies.newsAnalysisStorage).toEqual({
				enabled: true,
				configured: true,
				ready: false,
				status: 'unverified',
				mode: 'durable',
				backend: 'firestore',
				failOpen: true,
				readiness: 'unverified',
				collection: 'news_analysis',
				retentionDays: 30,
				operationsAttempted: 0,
				operationsSucceeded: 0,
				operationsFailed: 0,
				consecutiveFailures: 0,
				lastSuccessAt: null,
				lastFailureAt: null,
				lastErrorReason: null,
				lastMissingIndex: false,
			});
		} finally {
			newsAnalysisStorageService.__resetFirestoreClient();
			newsAnalysisStorageService.__resetReadinessForTesting();
		}
	});

	it('surfaces a durable news-analysis failure through /api/status as degraded', async () => {
		process.env.ENABLE_FIRESTORE_NEWS_ANALYSIS = 'true';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = validFirestoreServiceAccountJson;
		newsAnalysisStorageService.__resetFirestoreClient();
		newsAnalysisStorageService.__resetReadinessForTesting();

		try {
			// `mockRejectedValue` (not `...Once`) because this suite never calls
			// `clearAllMocks`, so a queued one-shot that went unconsumed would fire
			// inside a later test. The implementation is restored in `finally`.
			admin.__mockDocSet.mockRejectedValue(new Error('firestore unreachable'));
			await newsAnalysisStorageService.recordAnalysis({ symbol: 'BTCUSDT', confidence: 0.9 });

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.newsAnalysisStorage).toMatchObject({
				enabled: true,
				configured: true,
				ready: false,
				status: 'degraded',
				readiness: 'degraded',
				// Intent stays durable so an operator does not read `memory` and
				// conclude the flag is off.
				mode: 'durable',
				backend: 'firestore',
				failOpen: true,
				operationsAttempted: 1,
				operationsFailed: 1,
				consecutiveFailures: 1,
			});
		} finally {
			admin.__mockDocSet.mockReset();
			newsAnalysisStorageService.__resetFirestoreClient();
			newsAnalysisStorageService.__resetReadinessForTesting();
		}
	});

	it('reports news analysis storage as disabled by default', async () => {
		delete process.env.ENABLE_FIRESTORE_NEWS_ANALYSIS;
		newsAnalysisStorageService.__resetFirestoreClient();
		newsAnalysisStorageService.__resetReadinessForTesting();

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreNewsAnalysis).toBe(false);
		expect(response.body.dependencies.newsAnalysisStorage).toMatchObject({
			enabled: false,
			status: 'disabled',
			mode: 'ephemeral',
			backend: 'memory',
			ready: false,
		});
	});

	// Issue #1180 enables durable idempotency in production. Every Firestore error in
	// `IdempotencyStorageService` is swallowed into in-memory fallback, so before the
	// proven-readiness change a deployment that could not reach Firestore reported the
	// same `ready` verdict as a working one and the enablement was unverifiable.
	it('reports idempotency storage as unverified while credentials only look valid', async () => {
		process.env.ENABLE_FIRESTORE_IDEMPOTENCY = 'true';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = validFirestoreServiceAccountJson;
		idempotencyStorageService._resetForTesting();

		try {
			const response = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.firestoreIdempotency).toBe(true);
			expect(response.body.dependencies.idempotencyStorage).toEqual({
				enabled: true,
				configured: true,
				ready: false,
				status: 'unverified',
				mode: 'durable',
				backend: 'firestore',
				failOpen: true,
				readiness: 'unverified',
				collection: 'idempotency_keys',
				operationsAttempted: 0,
				operationsSucceeded: 0,
				operationsFailed: 0,
				consecutiveFailures: 0,
				lastSuccessAt: null,
				lastFailureAt: null,
				lastErrorReason: null,
			});
		} finally {
			idempotencyStorageService._resetForTesting();
		}
	});

	it('surfaces a durable idempotency failure through /api/status as degraded', async () => {
		process.env.ENABLE_FIRESTORE_IDEMPOTENCY = 'true';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = validFirestoreServiceAccountJson;
		idempotencyStorageService._resetForTesting();

		try {
			// The firebase-admin double has no `runTransaction`, so the reservation
			// rejects exactly the way an unreachable Firestore would.
			await idempotencyStorageService.reserveEntry('status-key-replay', 'hash', 300000);

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.idempotencyStorage).toMatchObject({
				enabled: true,
				configured: true,
				ready: false,
				status: 'degraded',
				readiness: 'degraded',
				failOpen: true,
				operationsAttempted: 1,
				operationsFailed: 1,
				consecutiveFailures: 1,
				lastErrorReason: 'firestore_unavailable',
			});
		} finally {
			idempotencyStorageService._resetForTesting();
		}
	});

	// Issue #1178 enables Langfuse dynamic prompts in production. Before the
	// proven-readiness change `dependencies.langfuse` was
	// `dependencyStatus({ enabled, configured })`, so flipping the gate made a
	// deployment report `ready: true` while every alert silently resolved to the
	// local fallback file. `configured` validates credential shape only, which a
	// typo'd, revoked or wrong-project key satisfies.
	it('reports Langfuse prompts as unverified while credentials only look valid', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'true';
		process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-status-public';
		process.env.LANGFUSE_SECRET_KEY = 'sk-lf-status-secret';
		process.env.LANGFUSE_PROMPT_LABEL = 'production';
		process.env.LANGFUSE_PROMPT_CACHE_TTL_SECONDS = '300';
		promptReadiness.resetPromptReadinessForTesting();

		try {
			const response = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.langfusePrompts).toBe(true);
			expect(response.body.dependencies.langfuse).toEqual({
				enabled: true,
				configured: true,
				ready: false,
				status: 'unverified',
				readiness: 'unverified',
				failOpen: true,
				baseUrlHost: 'cloud.langfuse.com',
				label: 'production',
				cacheTtlSeconds: 300,
				promptsAttempted: 0,
				promptsSucceeded: 0,
				promptsFailed: 0,
				localFallbackCount: 0,
				consecutiveFailures: 0,
				lastSuccessAt: null,
				lastFailureAt: null,
				lastErrorReason: null,
				byPrompt: {},
				localFallbackByPrompt: {},
			});
			expect(JSON.stringify(response.body)).not.toContain('sk-lf-status-secret');
			expect(JSON.stringify(response.body)).not.toContain('pk-lf-status-public');
		} finally {
			promptReadiness.resetPromptReadinessForTesting();
		}
	});

	it('surfaces an observed Langfuse prompt failure through /api/status as degraded', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'true';
		process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-status-public';
		process.env.LANGFUSE_SECRET_KEY = 'sk-lf-status-secret';
		promptReadiness.resetPromptReadinessForTesting();

		try {
			promptReadiness.getPromptReadiness().recordAttempt();
			promptReadiness.getPromptReadiness().recordFailure('langfuse_prompt_not_found');
			promptReadiness.getPromptReadiness().recordLocalFallback({ promptName: 'alert-enrichment' });

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.langfuse).toMatchObject({
				enabled: true,
				configured: true,
				ready: false,
				status: 'degraded',
				readiness: 'degraded',
				failOpen: true,
				promptsAttempted: 1,
				promptsFailed: 1,
				localFallbackCount: 1,
				lastErrorReason: 'langfuse_prompt_not_found',
				localFallbackByPrompt: { 'alert-enrichment': 1 },
			});
		} finally {
			promptReadiness.resetPromptReadinessForTesting();
		}
	});

	it('reports Langfuse prompts ready only after an observed successful resolution', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'true';
		process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-status-public';
		process.env.LANGFUSE_SECRET_KEY = 'sk-lf-status-secret';
		promptReadiness.resetPromptReadinessForTesting();

		try {
			promptReadiness.getPromptReadiness().recordAttempt();
			promptReadiness.getPromptReadiness().recordSuccess({
				promptName: 'alert-enrichment',
				label: 'production',
				version: 12,
			});

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.langfuse).toMatchObject({
				ready: true,
				status: 'ready',
				readiness: 'verified',
				promptsSucceeded: 1,
				byPrompt: {
					'alert-enrichment': { langfuse: 1, local: 0, lastVersion: 12, lastLabel: 'production' },
				},
			});
		} finally {
			promptReadiness.resetPromptReadinessForTesting();
		}
	});

	it('reports a disabled Langfuse gate even after successes were recorded', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'false';
		promptReadiness.resetPromptReadinessForTesting();

		try {
			promptReadiness.getPromptReadiness().recordAttempt();
			promptReadiness.getPromptReadiness().recordSuccess({ promptName: 'alert-enrichment', label: 'latest' });

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.langfusePrompts).toBe(false);
			expect(response.body.dependencies.langfuse).toMatchObject({
				enabled: false,
				ready: false,
				status: 'disabled',
			});
		} finally {
			promptReadiness.resetPromptReadinessForTesting();
		}
	});

	it('reports a Langfuse gate with a missing credential as misconfigured, not ready', async () => {
		process.env.ENABLE_LANGFUSE_PROMPTS = 'true';
		process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-status-public';
		process.env.LANGFUSE_SECRET_KEY = '';
		promptReadiness.resetPromptReadinessForTesting();

		try {
			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.langfuse).toMatchObject({
				enabled: true,
				configured: false,
				ready: false,
				status: 'misconfigured',
			});
		} finally {
			promptReadiness.resetPromptReadinessForTesting();
		}
	});

	// Issue #1179 enables symbol-analysis persistence in production. Every Firestore
	// error in `SymbolAnalysisStorageService` drops the record and still answers the
	// analysis, so before the proven-readiness change a deployment that had never
	// persisted an analysis reported the same `ready` verdict as a working one.
	it('reports symbol analysis storage as unverified while credentials only look valid', async () => {
		process.env.ENABLE_SYMBOL_ANALYSIS_STORAGE = 'true';
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = validFirestoreServiceAccountJson;
		symbolAnalysisStorageService.__resetForTesting();

		try {
			const response = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.symbolAnalysisStorage).toBe(true);
			expect(response.body.dependencies.symbolAnalysisStorage).toEqual({
				enabled: true,
				configured: true,
				ready: false,
				status: 'unverified',
				readiness: 'unverified',
				failOpen: true,
				collection: 'symbolAnalyses',
				retentionDays: 7,
				writesAttempted: 0,
				writesSucceeded: 0,
				writesFailed: 0,
				readsAttempted: 0,
				readsSucceeded: 0,
				readsFailed: 0,
				consecutiveFailures: 0,
				lastWriteAt: null,
				lastFailureAt: null,
				lastErrorReason: null,
			});
		} finally {
			symbolAnalysisStorageService.__resetForTesting();
		}
	});

	it('reports symbol analysis storage as ephemeral when the gate is off', async () => {
		delete process.env.ENABLE_SYMBOL_ANALYSIS_STORAGE;
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		symbolAnalysisStorageService.__resetForTesting();

		try {
			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.symbolAnalysisStorage).toBe(false);
			expect(response.body.dependencies.symbolAnalysisStorage).toMatchObject({
				enabled: false,
				ready: false,
				status: 'disabled',
				writesAttempted: 0,
				writesSucceeded: 0,
			});
		} finally {
			symbolAnalysisStorageService.__resetForTesting();
		}
	});

	it('reports idempotency storage as ephemeral when the gate is off', async () => {
		delete process.env.ENABLE_FIRESTORE_IDEMPOTENCY;
		delete process.env.ENABLE_FIRESTORE_IDEMPOTENCY_STORAGE;
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		idempotencyStorageService._resetForTesting();

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreIdempotency).toBe(false);
		expect(response.body.dependencies.idempotencyStorage).toMatchObject({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			mode: 'ephemeral',
			backend: 'memory',
		});
	});

	it('reports Firestore job storage as disabled by default', async () => {
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreJobStorage).toBe(false);
		expect(response.body.dependencies.firestoreJobStorage).toEqual({
			enabled: false,
			configured: true,
			ready: false,
			status: 'disabled',
		});
	});

	it('reports render-worker queue readiness without exposing broker details', async () => {
		process.env.JOB_EXECUTION_MODE = 'render-worker';
		delete process.env.REDIS_URL;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.jobExecutionWorker).toBe(true);
		expect(response.body.dependencies.jobExecutionQueue).toMatchObject({
			mode: 'render-worker',
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
			waitingCount: expect.any(Number),
			delayedCount: expect.any(Number),
			failedCount: expect.any(Number),
			activeCount: expect.any(Number),
			durableQueuedCount: expect.any(Number),
			// Documented in the OpenAPI JobQueueStatus schema and both Postman
			// success examples, so the endpoint must actually surface it. Asserting
			// here pins the published contract rather than one layer's projection.
			durableScanRotated: expect.any(Boolean),
			durableCycleComplete: expect.any(Boolean),
			// A misconfigured queue has no broker to have a verdict about, so the
			// probe fields stay null rather than reporting a fabricated false.
			brokerReachable: null,
			lastBrokerProbeAt: null,
			lastBrokerProbeErrorCode: null,
			backlogAlert: {
				active: false,
				thresholdMs: expect.any(Number),
			},
		});
		expect(JSON.stringify(response.body.dependencies.jobExecutionQueue)).not.toContain('redis://');
	});

	it('reports the broker probe verdict so a render-worker cutover is verifiable', async () => {
		const { jobQueue } = require('../../src/services/jobs/JobQueue');
		const probe = jest.spyOn(jobQueue, 'probeBrokerReadiness').mockResolvedValue({ reachable: true });

		try {
			process.env.JOB_EXECUTION_MODE = 'render-worker';
			process.env.REDIS_URL = 'redis://queue.example:6379';
			// Mirrors a healthy boot probe without needing a live Redis in the suite.
			jobQueue.queueReady = true;
			jobQueue.brokerProbe = {
				reachable: true,
				lastProbeAt: '2026-10-04T12:00:00.000Z',
				lastErrorCode: null,
			};

			const response = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.jobExecutionWorker).toBe(true);
			// This is the payload issue #1117 asks an operator to check after the
			// cutover; it has to read "ready" without a job having been enqueued.
			expect(response.body.dependencies.jobExecutionQueue).toMatchObject({
				mode: 'render-worker',
				enabled: true,
				configured: true,
				ready: true,
				status: 'ready',
				brokerReachable: true,
				lastBrokerProbeAt: '2026-10-04T12:00:00.000Z',
				lastBrokerProbeErrorCode: null,
			});
			expect(JSON.stringify(response.body.dependencies.jobExecutionQueue)).not.toContain('redis://');
		} finally {
			probe.mockRestore();
			jobQueue.queueReady = false;
			jobQueue.brokerProbe = { reachable: null, lastProbeAt: null, lastErrorCode: null };
			delete process.env.REDIS_URL;
		}
	});

	it('reports an unreachable broker as distinct from an unprobed one', async () => {
		const { jobQueue } = require('../../src/services/jobs/JobQueue');

		try {
			process.env.JOB_EXECUTION_MODE = 'render-worker';
			process.env.REDIS_URL = 'redis://queue.example:6379';
			jobQueue.brokerProbe = {
				reachable: false,
				lastProbeAt: '2026-10-04T12:00:00.000Z',
				lastErrorCode: 'JOB_QUEUE_PROBE_TIMEOUT',
			};

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			// `configured` only proves REDIS_URL is a non-empty string, so without a
			// distinct verdict an operator cannot tell this from a healthy cutover.
			expect(response.body.dependencies.jobExecutionQueue).toMatchObject({
				configured: true,
				ready: false,
				status: 'unreachable',
				brokerReachable: false,
				lastBrokerProbeErrorCode: 'JOB_QUEUE_PROBE_TIMEOUT',
			});
			expect(JSON.stringify(response.body.dependencies.jobExecutionQueue)).not.toContain('queue.example');
		} finally {
			jobQueue.brokerProbe = { reachable: null, lastProbeAt: null, lastErrorCode: null };
			delete process.env.REDIS_URL;
		}
	});

	it('reports firestore-poller mode execution readiness without Redis', async () => {
		process.env.JOB_EXECUTION_MODE = 'firestore-poller';
		delete process.env.REDIS_URL;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.jobExecutionWorker).toBe(true);
		expect(response.body.dependencies.jobExecutionQueue).toMatchObject({
			mode: 'firestore-poller',
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
		});
	});

	it('syncs shared backlog alert state onto /api/status and /api/capabilities', async () => {
		const { jobBacklogService } = require('../../src/services/jobs/JobBacklogService');
		const syncSpy = jest.spyOn(jobBacklogService, 'syncSharedState').mockImplementation(async () => {
			jobBacklogService.hasActiveAlert = true;
			jobBacklogService.lastPagedAt = Date.parse('2026-12-01T20:00:00.000Z');
			jobBacklogService.lastRecoveryAt = null;
			jobBacklogService.isLeaseHolder = false;
			return null;
		});

		try {
			const statusRes = await request(app).get('/api/status').set('x-api-key', 'status-key');
			const capRes = await request(app).get('/api/capabilities').set('x-api-key', 'status-key');

			expect(statusRes.status).toBe(200);
			expect(capRes.status).toBe(200);
			expect(syncSpy).toHaveBeenCalledTimes(2);
			for (const body of [statusRes.body, capRes.body]) {
				expect(body.dependencies.jobExecutionQueue.backlogAlert).toMatchObject({
					active: true,
					pagedAt: '2026-12-01T20:00:00.000Z',
					lastRecoveryAt: null,
					isLeaseHolder: false,
				});
			}
		} finally {
			syncSpy.mockRestore();
			jobBacklogService._resetForTesting();
		}
	});

	it('reports Firestore job storage through the legacy alert-storage gate', async () => {
		delete process.env.ENABLE_FIRESTORE_JOB_STORAGE;

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreJobStorage).toBe(true);
		expect(response.body.dependencies.firestoreJobStorage).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('reports Firestore job storage readiness when enabled', async () => {
		delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
		process.env.ENABLE_FIRESTORE_JOB_STORAGE = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.firestoreJobStorage).toBe(true);
		expect(response.body.dependencies.firestoreJobStorage).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('reports TradingView volume confirmation readiness when enabled', async () => {
		process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.tradingViewVolumeConfirmation).toBe(true);
		expect(response.body.dependencies.tradingViewVolumeConfirmation).toEqual({
			enabled: true,
			configured: true,
			ready: false,
			status: 'unknown',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
			circuitBreaker: {
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
				lastStateChangeAt: null,
				failureThreshold: 5,
				cooldownMs: 600000,
			},
		});
	});

	it('does not report volume confirmation ready without MCP enrichment', async () => {
		process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'false';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.tradingViewVolumeConfirmation).toBe(true);
		expect(response.body.dependencies.tradingViewVolumeConfirmation).toEqual({
			enabled: false,
			configured: true,
			ready: false,
			status: 'disabled',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
			circuitBreaker: {
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
				lastStateChangeAt: null,
				failureThreshold: 5,
				cooldownMs: 600000,
			},
		});
	});

	it('treats Gemini grounding as misconfigured without a Gemini model on the Gemini provider path', async () => {
		process.env.MODEL_PROVIDER = 'gemini';
		delete process.env.GEMINI_MODEL_NAME;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.geminiGrounding).toBe(true);
		expect(response.body.dependencies.gemini).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
			circuitBreaker: defaultCircuitBreaker,
		});
		expect(response.body.dependencies.geminiQuota).toEqual(expect.objectContaining({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		}));
	});

	it('reports Gemini grounding configured when the model comes from Remote Config', async () => {
		process.env.MODEL_PROVIDER = 'gemini';
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		delete process.env.GEMINI_MODEL_NAME;
		remoteConfigService._setRemoteOverridesForTesting({ GEMINI_MODEL_NAME: 'published-model' }, Date.now());

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.gemini).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			circuitBreaker: defaultCircuitBreaker,
		});
	});

	it('reports Gemini quota status as degraded when active cooldown is in effect', async () => {
		const before = Date.now();
		geminiQuotaManager.triggerQuotaCooldown({ status: 429, retryDelay: 5000 });
		geminiQuotaManager.recordBraveFallbackDuringCooldown();
		groundingMetrics.recordSuccess(100, 'ALERT_ENRICHMENT');
		groundingMetrics.recordFailure('timeout', new Error('timeout'), 'ALERT_ENRICHMENT');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.geminiQuota).toEqual({
			enabled: true,
			configured: true,
			ready: false,
			status: 'degraded',
			windowStartedAt: expect.any(String),
			windowDurationMs: 60000,
			requestsInWindow: 0,
			exhaustedEventsInWindow: 1,
			lastExhaustedAt: expect.any(String),
			quotaStatus: 'exhausted',
			cooldownActive: true,
			remainingCooldownMs: expect.any(Number),
			lastTriggeredAt: expect.any(String),
			triggersTotal: 1,
			braveFallbacksDuringCooldown: 1,
			lastBraveFallbackAt: expect.any(String),
			concurrencyGate: {
				maxConcurrent: null,
				queueTimeoutMs: 0,
				inFlight: 0,
				queueDepth: 0,
				acquiredTotal: 0,
				shedTotal: 0,
				timeoutTotal: 0,
				abortedTotal: 0,
			},
			metrics: {
				totalRequests: 2,
				successRequests: 1,
				failureRequests: 0,
				timeoutRequests: 1,
			},
		});
		expect(response.body.dependencies.geminiQuota.remainingCooldownMs).toBeGreaterThan(0);
		expect(response.body.dependencies.geminiQuota.remainingCooldownMs).toBeLessThanOrEqual(5000);
		const lastTriggeredTime = new Date(response.body.dependencies.geminiQuota.lastTriggeredAt).getTime();
		expect(lastTriggeredTime).toBeGreaterThanOrEqual(before);
	});

	it('reports Gemini quota status as disabled when Gemini is disabled', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		delete process.env.ENABLE_NEWS_MONITOR;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.geminiQuota).toEqual({
			enabled: false,
			configured: true,
			ready: false,
			status: 'disabled',
			windowStartedAt: null,
			windowDurationMs: 60000,
			requestsInWindow: 0,
			exhaustedEventsInWindow: 0,
			lastExhaustedAt: null,
			quotaStatus: 'healthy',
			cooldownActive: false,
			remainingCooldownMs: 0,
			lastTriggeredAt: null,
			triggersTotal: 0,
			braveFallbacksDuringCooldown: 0,
			lastBraveFallbackAt: null,
			concurrencyGate: {
				maxConcurrent: null,
				queueTimeoutMs: 0,
				inFlight: 0,
				queueDepth: 0,
				acquiredTotal: 0,
				shedTotal: 0,
				timeoutTotal: 0,
				abortedTotal: 0,
			},
			metrics: {
				totalRequests: 0,
				successRequests: 0,
				failureRequests: 0,
				timeoutRequests: 0,
			},
		});
	});


	it('treats Gemini as enabled when news monitor depends on it', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.geminiGrounding).toBe(false);
		expect(response.body.featureFlags.newsMonitor).toBe(true);
		expect(response.body.dependencies.gemini).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			circuitBreaker: defaultCircuitBreaker,
		});
	});

	it('reports news monitor volume tracking status and window usage', async () => {
		process.env.ENABLE_NEWS_MONITOR = 'true';
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitor).toEqual(
			expect.objectContaining({
				enabled: true,
				paused: false,
				alertsDelivered: 0,
				alertsThrottled: 0,
				windowResetsAt: expect.any(String),
			}),
		);
	});

	it('reports the primary news monitor Gemini provider separately from Gemini search readiness', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'gemini';
		delete process.env.GEMINI_MODEL_NAME;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.gemini).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			circuitBreaker: defaultCircuitBreaker,
		});
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'gemini',
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('does not require Gemini when news monitor uses Brave search and Azure', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'azure';
		process.env.FORCE_BRAVE_SEARCH = 'true';
		process.env.BRAVE_SEARCH_API_KEY = 'brave-key';
		process.env.AZURE_LLM_KEY = 'azure-key';
		process.env.AZURE_LLM_MODEL = 'gpt-4o-mini';
		delete process.env.GEMINI_API_KEY;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.newsMonitor).toBe(true);
		expect(response.body.dependencies.gemini).toEqual({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			circuitBreaker: defaultCircuitBreaker,
		});
		expect(response.body.dependencies.braveSearch).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'azure',
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('reports forced Brave search as misconfigured when its API key is missing', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'azure';
		process.env.FORCE_BRAVE_SEARCH = 'true';
		process.env.AZURE_LLM_KEY = 'azure-key';
		process.env.AZURE_LLM_MODEL = 'gpt-4o-mini';
		delete process.env.GEMINI_API_KEY;
		delete process.env.BRAVE_SEARCH_API_KEY;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.braveSearch).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'azure',
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('normalizes mixed-case primary news monitor provider names', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'Azure';
		process.env.FORCE_BRAVE_SEARCH = 'true';
		process.env.BRAVE_SEARCH_API_KEY = 'brave-key';
		process.env.AZURE_LLM_KEY = 'azure-key';
		process.env.AZURE_LLM_MODEL = 'gpt-4o-mini';
		delete process.env.GEMINI_API_KEY;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'azure',
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('reports Azure as misconfigured when the primary news monitor provider is missing credentials', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'azure';
		process.env.FORCE_BRAVE_SEARCH = 'true';
		delete process.env.GEMINI_API_KEY;
		delete process.env.AZURE_LLM_KEY;
		delete process.env.AZURE_LLM_MODEL;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.gemini).toEqual({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			circuitBreaker: defaultCircuitBreaker,
		});
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'azure',
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('reports OpenRouter as the primary news monitor provider', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'openrouter';
		process.env.FORCE_BRAVE_SEARCH = 'true';
		delete process.env.GEMINI_API_KEY;
		delete process.env.OPENROUTER_API_KEY;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.gemini).toEqual({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			circuitBreaker: defaultCircuitBreaker,
		});
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'openrouter',
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('reports Azure LLM enrichment readiness when the feature flag is enabled', async () => {
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.ENABLE_LLM_ALERT_ENRICHMENT = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.llmAlertEnrichment).toBe(true);
		expect(response.body.dependencies).toHaveProperty('llmAlertEnrichment');
		expect(response.body.dependencies.llmAlertEnrichment).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('treats the default Azure LLM endpoint as configured for enrichment readiness', async () => {
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.ENABLE_LLM_ALERT_ENRICHMENT = 'true';
		process.env.AZURE_LLM_KEY = 'azure-key';
		process.env.AZURE_LLM_MODEL = 'gpt-4o-mini';
		delete process.env.AZURE_LLM_ENDPOINT;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.llmAlertEnrichment).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('aliases /api/capabilities to the same payload shape', async () => {
		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body).toHaveProperty('service');
		expect(response.body).toHaveProperty('featureFlags');
		expect(response.body).toHaveProperty('deliveryChannels');
		expect(response.body).toHaveProperty('dependencies');
	});

	it('handles disabled optional integrations without failing', async () => {
		delete process.env.WHATSAPP_API_KEY;
		process.env.ENABLE_WHATSAPP_ALERTS = 'false';
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.whatsapp).toEqual({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
		});
		expect(response.body.dependencies.tradingViewMcp.status).toBe('disabled');
	});

	it('treats TradingView MCP as enabled when market scanner depends on it', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'false';
		process.env.ENABLE_MARKET_SCANNER = 'true';
		delete process.env.TRADINGVIEW_MCP_URL;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.marketScanner).toBe(true);
		expect(response.body.featureFlags.tradingViewMcpEnrichment).toBe(false);
		expect(response.body.dependencies.tradingViewMcp).toEqual(expect.objectContaining({
			enabled: true,
			configured: true,
			ready: false,
			status: 'unknown',
			lastCheckedAt: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
			timeoutMs: 12000,
			timeoutSource: 'default',
			enrichmentBudgetMs: 12000,
			enrichmentBudgetSource: 'default',
			circuitBreaker: {
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
				lastStateChangeAt: null,
				failureThreshold: 5,
				cooldownMs: 600000,
			},
			mcpTools: expect.objectContaining({
				discoveredSource: 'fallback-static-catalog',
			}),
			warmup: {
				enabled: true,
				running: false,
				intervalMs: 600000,
				timeoutMs: 60000,
				lastProbeAt: null,
				lastSuccessAt: null,
				lastFailureAt: null,
				lastDurationMs: null,
				lastStatus: 'not_attempted',
				lastErrorReason: null,
				consecutiveFailures: 0,
				totalProbes: 0,
				successCount: 0,
				failureCount: 0,
			},
			errorCategoryCounts: {
				circuit_breaker_open: 0,
				provider_unavailable: 0,
				upstream_tool_error: 0,
				not_found: 0,
				http_5xx: 0,
				http_4xx: 0,
				timeout: 0,
				invalid_response: 0,
				request_failed: 0,
			},
		}));
	});

	it('keeps observed MCP readiness visible after an always-mounted consumer uses it', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'false';
		delete process.env.ENABLE_MARKET_SCANNER;
		const originalCallTool = tradingViewMcpService._callTool;
		tradingViewMcpService._callTool = jest.fn().mockResolvedValue({
			price_data: { current_price: 70000 },
		});

		try {
			await tradingViewMcpService.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			});

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.tradingViewMcp).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				ready: true,
				status: 'ready',
				successCount: 1,
			}));
		} finally {
			tradingViewMcpService._callTool = originalCallTool;
		}
	});

	it('tracks volume-confirmation readiness independently from generic MCP calls', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
		process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';
		const originalCallTool = tradingViewMcpService._callTool;
		tradingViewMcpService._callTool = jest.fn().mockResolvedValue({
			price_data: { current_price: 70000 },
		});

		try {
			await tradingViewMcpService.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			});

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.dependencies.tradingViewMcp).toEqual(expect.objectContaining({
				ready: true,
				status: 'ready',
				successCount: 1,
			}));
			expect(response.body.dependencies.tradingViewVolumeConfirmation).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				ready: false,
				status: 'unknown',
				successCount: 0,
				failureCount: 0,
			}));

			await tradingViewMcpService.callVolumeConfirmation({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			});

			const volumeResponse = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');
			expect(volumeResponse.body.dependencies.tradingViewVolumeConfirmation).toEqual(expect.objectContaining({
				ready: true,
				status: 'ready',
				successCount: 1,
			}));
		} finally {
			tradingViewMcpService._callTool = originalCallTool;
		}
	});

	it('treats Firestore ADC on Google-managed runtimes as configured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		process.env.K_SERVICE = 'cabros-bot';
		process.env.GOOGLE_CLOUD_PROJECT = 'cabros-project';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	// ── Issue #1285 ──────────────────────────────────────────────────────────
	// `ready` used to be derived from credential *shape* alone, so a deployment
	// whose writes succeeded while every ordered read was rejected still reported
	// `ready: true`. These pin the read-aware verdict.
	it('omits firestoreReadMetrics until a read has actually been observed', async () => {
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies).not.toHaveProperty('firestoreReadMetrics');
	});

	it('reports Firestore not ready with a sanitized category when the read path is broken', async () => {
		firestoreWriteMetricsService.recordReadFailure('alerts', 'failed_precondition');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toMatchObject({
			ready: false,
			status: 'degraded',
			readHealth: 'degraded',
			lastReadErrorCategory: 'failed_precondition',
		});
		expect(response.body.dependencies.firestoreReadMetrics).toMatchObject({
			readHealth: 'degraded',
			readsFailed: 1,
			lastErrorCategory: 'failed_precondition',
		});
		// Alias surface must carry the same verdict.
		const capabilities = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');
		expect(capabilities.body.dependencies.firestore).toMatchObject({
			ready: false,
			status: 'degraded',
		});
	});

	it('keeps Firestore ready when the read path has only ever succeeded', async () => {
		firestoreWriteMetricsService.recordReadSuccess('alerts');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toMatchObject({
			ready: true,
			status: 'ready',
			readHealth: 'healthy',
		});
	});

	it('does not treat a bare Google project id as Firestore ADC readiness', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		process.env.GOOGLE_CLOUD_PROJECT = 'cabros-project';
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-gcloud-empty-'));
		process.env.HOME = tempDir;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('treats an unreadable Firestore credential file path as misconfigured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		process.env.GOOGLE_APPLICATION_CREDENTIALS = '/tmp/cabros-missing-service-account.json';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('treats a readable Firestore credential file path as configured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-firestore-'));
		const credentialsPath = join(tempDir, 'service-account.json');
		writeFileSync(credentialsPath, validFirestoreServiceAccountJson);
		process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('does not treat a service-account file without its type as configured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-firestore-'));
		const credentialsPath = join(tempDir, 'service-account-without-type.json');
		writeFileSync(credentialsPath, JSON.stringify({
			project_id: 'x',
			client_email: 'firebase-adminsdk@test-project.iam.gserviceaccount.com',
			private_key: testPrivateKey,
		}));
		process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('does not treat a readable credential directory as configured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-firestore-'));
		process.env.GOOGLE_APPLICATION_CREDENTIALS = tempDir;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('does not treat malformed credential file JSON as configured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-firestore-'));
		const credentialsPath = join(tempDir, 'service-account.json');
		writeFileSync(credentialsPath, '{"project_id":');
		process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('treats a valid authorized-user ADC file as configured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		process.env.FIREBASE_PROJECT_ID = 'authorized-user-project';
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-firestore-'));
		const credentialsPath = join(tempDir, 'authorized-user.json');
		writeFileSync(credentialsPath, JSON.stringify({
			type: 'authorized_user',
			client_id: 'client-id.apps.googleusercontent.com',
			client_secret: 'client-secret',
			refresh_token: 'refresh-token',
		}));
		process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('rejects authorized-user ADC files without a project id', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.FIREBASE_PROJECT_ID;
		delete process.env.GOOGLE_CLOUD_PROJECT;
		delete process.env.GCLOUD_PROJECT;
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-firestore-'));
		const credentialsPath = join(tempDir, 'authorized-user.json');
		writeFileSync(credentialsPath, JSON.stringify({
			type: 'authorized_user',
			client_id: 'client-id.apps.googleusercontent.com',
			client_secret: 'client-secret',
			refresh_token: 'refresh-token',
		}));
		process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('rejects external-account ADC files unsupported by Firebase Admin', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-firestore-'));
		const credentialsPath = join(tempDir, 'external-account.json');
		writeFileSync(credentialsPath, JSON.stringify({
			type: 'external_account',
			audience: '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/providers/provider',
			subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
			token_url: 'https://sts.googleapis.com/v1/token',
			credential_source: { file: '/tmp/subject-token.txt' },
		}));
		process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		console.log('DEBUG status test line 911:', response.status, response.body);
		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('treats well-known ADC files as configured', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		process.env.GOOGLE_CLOUD_PROJECT = 'well-known-project';
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-gcloud-'));
		const credentialsDirectory = join(tempDir, '.config', 'gcloud');
		mkdirSync(credentialsDirectory, { recursive: true });
		const credentialsPath = join(credentialsDirectory, 'application_default_credentials.json');
		writeFileSync(credentialsPath, validFirestoreServiceAccountJson);
		process.env.HOME = tempDir;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('does not use os.homedir when HOME is unset for ADC discovery', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		delete process.env.HOME;
		delete process.env.APPDATA;
		delete process.env.CLOUDSDK_CONFIG;
		process.env.GOOGLE_CLOUD_PROJECT = 'home-unset-project';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('does not treat CLOUDSDK_CONFIG as Firebase ADC discovery', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		process.env.GOOGLE_CLOUD_PROJECT = 'cloudsdk-config-project';
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-gcloud-config-'));
		writeFileSync(join(tempDir, 'application_default_credentials.json'), validFirestoreServiceAccountJson);
		process.env.CLOUDSDK_CONFIG = tempDir;
		const homeDirectory = join(tempDir, 'home-without-adc');
		mkdirSync(homeDirectory, { recursive: true });
		process.env.HOME = homeDirectory;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('does not fall back to well-known ADC when the explicit path is invalid', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		process.env.GOOGLE_CLOUD_PROJECT = 'well-known-project';
		tempDir = mkdtempSync(join(tmpdir(), 'cabros-gcloud-'));
		const credentialsDirectory = join(tempDir, '.config', 'gcloud');
		mkdirSync(credentialsDirectory, { recursive: true });
		const wellKnownPath = join(credentialsDirectory, 'application_default_credentials.json');
		writeFileSync(wellKnownPath, validFirestoreServiceAccountJson);
		process.env.HOME = tempDir;
		process.env.GOOGLE_APPLICATION_CREDENTIALS = join(tempDir, 'missing-explicit.json');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('treats Compute Engine metadata credentials as configured with a project id', async () => {
		delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		process.env.GCE_METADATA_HOST = 'metadata.google.internal';
		process.env.GOOGLE_CLOUD_PROJECT = 'metadata-project';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key')
			.expect(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('treats malformed inline Firestore credentials as misconfigured', async () => {
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{"project_id":';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('treats incomplete inline Firestore credentials as misconfigured', async () => {
		process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
			project_id: 'x',
		});

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestore).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('does not leak configured secret values', async () => {
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		const serializedBody = JSON.stringify(response.body);

		expect(serializedBody).not.toContain('secret-bot-token');
		expect(serializedBody).not.toContain('secret-whatsapp-key');
		expect(serializedBody).not.toContain('gemini-key');
		expect(serializedBody).not.toContain('https://dsn.example');
		expect(serializedBody).not.toContain('https://greenapi.example/');
	});

	it('reports preview-disabled Telegram delivery separately from the feature flag', async () => {
		process.env.RENDER = 'true';
		process.env.IS_PULL_REQUEST = 'true';
		process.env.NODE_ENV = 'production';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.service.environment).toBe('preview');
		expect(response.body.featureFlags.telegramBot).toBe(true);
		expect(response.body.featureFlags.priceQuoteCache).toBe(true);
		expect(response.body.dependencies.priceQuoteCache).toMatchObject({
			enabled: true, mode: 'in-memory', storage: 'memory',
			ttlMs: { crypto: 15000, equity: 60000 }, maxEntriesPerBucket: 256,
		});
		expect(response.body.deliveryChannels.telegram).toEqual({ enabled: false, status: 'disabled' });
		expect(response.body.dependencies.telegram.ready).toBe(false);
	});

	it('reports Vercel preview deployments consistently', async () => {
		process.env.VERCEL_ENV = 'preview';
		process.env.NODE_ENV = 'production';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.service.environment).toBe('preview');
		expect(response.body.deliveryChannels.telegram).toEqual({ enabled: false, status: 'disabled' });
	});

	it('reports preview WhatsApp readiness from the preview destination', async () => {
		process.env.VERCEL_ENV = 'preview';
		delete process.env.WHATSAPP_CHAT_ID;
		process.env.WHATSAPP_PREVIEW_CHAT_ID = 'preview-chat';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.whatsapp).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('reports news monitor deduplication as process-local (in-memory) by default', async () => {
		process.env.ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorDedup).toMatchObject({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			mode: 'in-memory',
			backend: null,
		});
		expect(response.body.dependencies.newsMonitorDedup.cacheSize).toBeDefined();
		expect(typeof response.body.dependencies.newsMonitorDedup.cacheSize.entries).toBe('number');
	});

	it('reports news monitor deduplication as persistent (firestore) when enabled', async () => {
		process.env.ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP = 'true';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorDedup).toMatchObject({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			mode: 'persistent',
			backend: 'firestore',
		});
	});

	it('reports news monitor deduplication as persistent when enabled via Remote Config while process.env is false', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP = 'false';
		remoteConfigService._setRemoteOverridesForTesting({
			ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP: true,
		});

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorDedup).toMatchObject({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			mode: 'persistent',
			backend: 'firestore',
		});
	});

	it('reports news monitor deduplication as disabled when disabled via Remote Config while process.env is true', async () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP = 'true';
		remoteConfigService._setRemoteOverridesForTesting({
			ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP: false,
		});

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorDedup).toMatchObject({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
			mode: 'in-memory',
			backend: null,
		});
	});

	it('reports newsMonitorCache metrics under dependencies when ENABLE_NEWS_MONITOR is true', async () => {
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorCache).toBeDefined();
		expect(response.body.dependencies.newsMonitorCache).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			mode: 'in-memory',
			backend: null,
			metrics: expect.objectContaining({
				hits: expect.any(Number),
				misses: expect.any(Number),
				hitRate: expect.any(Number),
				totalEntries: expect.any(Number),
				evictions: expect.any(Number),
				estimatedMemoryBytes: expect.any(Number),
				lastHitAt: null,
				lastMissAt: null,
			}),
		});
	});

	it('omits newsMonitorCache from dependencies when ENABLE_NEWS_MONITOR is false', async () => {
		process.env.ENABLE_NEWS_MONITOR = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorCache).toBeUndefined();
	});

	it('reports Cloudflare as the primary news monitor provider and fallback model as configured', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'cloudflare';
		process.env.CF_AIG_TOKEN = 'cloudflare-token';
		process.env.CF_AIG_BASE_URL = 'https://gateway.ai.cloudflare.com/v1/xyz/default/compat';
		delete process.env.CF_AIG_MODEL;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'cloudflare',
			configured: true,
			ready: true,
			status: 'ready',
		});
	});

	it('reports Cloudflare as misconfigured if base URL is missing', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		process.env.ENABLE_NEWS_MONITOR = 'true';
		process.env.MODEL_PROVIDER = 'cloudflare';
		process.env.CF_AIG_TOKEN = 'cloudflare-token';
		delete process.env.CF_AIG_BASE_URL;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.newsMonitorLlm).toEqual({
			enabled: true,
			provider: 'cloudflare',
			configured: false,
			ready: false,
			status: 'misconfigured',
		});
	});

	it('reports notificationRedrive feature flag and dependency status when disabled and enabled', async () => {
		delete process.env.ENABLE_NOTIFICATION_REDRIVE;
		const disabledResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(disabledResponse.status).toBe(200);
		expect(disabledResponse.body.featureFlags.notificationRedrive).toBe(false);
		expect(disabledResponse.body.dependencies.notificationRedrive).toMatchObject({
			enabled: false,
			role: 'web',
			workerRole: 'web',
			running: false,
			pendingCount: 0,
			zeroChannelBroadcasts: 0,
			lastSweepAt: null,
			lastSweepResult: null,
		});

		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
		process.env.NOTIFICATION_REDRIVE_WORKER_ROLE = 'worker';
		const enabledResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(enabledResponse.status).toBe(200);
		expect(enabledResponse.body.featureFlags.notificationRedrive).toBe(true);
		expect(enabledResponse.body.dependencies.notificationRedrive).toMatchObject({
			enabled: true,
			role: 'worker',
			workerRole: 'worker',
			batchLimit: 50,
			maxAttempts: 5,
			zeroChannelBroadcasts: 0,
		});
		expect(enabledResponse.body.dependencies.notificationRedrive.lastSweepAt).toBeNull();
		expect(enabledResponse.body.dependencies.notificationRedrive.lastSweepResult).toBeNull();
	});

	it('reports operator-intent channel configuration for zero-channel triage (GH-713)', async () => {
		// Nothing configured: every channel must be listed as unconfigured so an operator
		// can tell "never configured" apart from "configured but failing".
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		delete process.env.BOT_TOKEN;
		delete process.env.TELEGRAM_CHAT_ID;
		process.env.ENABLE_WHATSAPP_ALERTS = 'true';
		delete process.env.WHATSAPP_API_URL;
		delete process.env.WHATSAPP_API_KEY;
		delete process.env.WHATSAPP_CHAT_ID;
		process.env.ENABLE_DISCORD_ALERTS = 'true';
		delete process.env.DISCORD_WEBHOOK_URL;

		const unconfiguredResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(unconfiguredResponse.status).toBe(200);
		expect(unconfiguredResponse.body.notificationChannelIntent).toEqual({
			configured: [],
			unconfigured: expect.arrayContaining(['telegram', 'whatsapp', 'discord']),
		});

		// Configure Discord only: intent must be Discord-configured, Telegram/WhatsApp unconfigured.
		process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/1/abc';
		const partialResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(partialResponse.status).toBe(200);
		expect(partialResponse.body.notificationChannelIntent).toEqual({
			configured: ['discord'],
			unconfigured: expect.arrayContaining(['telegram', 'whatsapp']),
		});

		// Intent mirrors NotificationChannel.isConfigured() = enable flag AND
		// credentials (dependencyStatus.ready). A channel whose webhook URL is set
		// but whose ENABLE_DISCORD_ALERTS flag is off is therefore NOT configured
		// by operator intent — the same verdict the zero-channel page reaches,
		// since it calls that same method. Reporting it as configured here would
		// contradict the page that reported it as unconfigured.
		process.env.ENABLE_DISCORD_ALERTS = 'false';
		const flagDisabledResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(flagDisabledResponse.body.dependencies.discord.configured).toBe(true);
		expect(flagDisabledResponse.body.dependencies.discord.ready).toBe(false);
		expect(flagDisabledResponse.body.notificationChannelIntent.configured).toEqual([]);
		expect(flagDisabledResponse.body.notificationChannelIntent.unconfigured)
			.toEqual(expect.arrayContaining(['telegram', 'whatsapp', 'discord']));
	});

	it('exposes non-secret admin-paging health so a silent operator path is visible (#1168)', async () => {
		const { registerAdminPagingManager, resetAdminPagingManagerForTesting } =
			require('../../src/services/notification/adminPagingStatus');

		try {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://greenapi.example';
			process.env.WHATSAPP_API_KEY = 'green-key';
			process.env.WHATSAPP_CHAT_ID = '120363000000000000@g.us';

			const manager = {
				getAdminPagingStatus: () => ({
					enabled: true,
					status: 'degraded',
					telegramAdminChatConfigured: true,
					fallbackEnabled: true,
					fallbackChannels: ['whatsapp'],
					attempts: 3,
					successes: 0,
					failures: 3,
					consecutiveFailures: 3,
					lastSuccessAt: null,
					lastFailureAt: '2026-09-28T04:00:00.000Z',
					lastSuccessChannel: null,
					lastAttemptChannel: 'telegram',
					lastErrorCategory: 'PROVIDER_ERROR',
					lastError: 'Bad Request: chat not found',
					byChannel: [{ pageType: 'delivery-failure', channel: 'telegram', success: 0, failure: 3 }],
				}),
			};
			registerAdminPagingManager(manager);

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			// A channel readiness block says "ready"; adminPaging says whether the operator
			// path is actually landing. Both are needed to see a 0/3 blackout.
			expect(response.body.adminPaging).toEqual(expect.objectContaining({
				status: 'degraded',
				consecutiveFailures: 3,
				fallbackChannels: ['whatsapp'],
			}));
			// Never leak destinations.
			const serialized = JSON.stringify(response.body.adminPaging);
			expect(serialized).not.toContain('-100-admin');
			expect(serialized).not.toContain('120363000000000000@g.us');
			expect(serialized).not.toContain('green-key');
		} finally {
			resetAdminPagingManagerForTesting();
		}
	});

	it('omits adminPaging when no NotificationManager has been constructed', async () => {
		const { resetAdminPagingManagerForTesting } =
			require('../../src/services/notification/adminPagingStatus');
		resetAdminPagingManagerForTesting();

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body).not.toHaveProperty('adminPaging');
	});

	it('waits for the initial notification redrive heartbeat before serializing status', async () => {
		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
		process.env.NOTIFICATION_REDRIVE_WORKER_ROLE = 'web';
		const statusController = require('../../src/controllers/status');
		const service = require('../../src/services/notification/NotificationRedriveService').notificationRedriveService;
		let releaseSync;
		let responseSettled = false;
		const response = {
			status: jest.fn().mockReturnThis(),
			json: jest.fn(),
		};
		const getFirestoreSpy = jest.spyOn(service, 'getFirestore').mockReturnValue({});
		const getStatusSpy = jest.spyOn(service, 'getStatus');
		const syncSpy = jest.spyOn(service, 'syncWorkerTelemetry').mockImplementation(() => new Promise((resolve) => {
			releaseSync = () => {
				service.persistedPendingCount = 6;
				service.persistedLastSweepAt = new Date('2026-09-14T08:00:00.000Z');
				resolve(true);
			};
		}));

		try {
			const responsePromise = Promise.resolve(statusController.getApiStatus({}, response))
				.then(() => {
					responseSettled = true;
				});
			await new Promise((resolve) => setImmediate(resolve));
			expect(syncSpy).toHaveBeenCalledTimes(1);
			expect(responseSettled).toBe(false);

			releaseSync();
			await responsePromise;
			expect(response.status).toHaveBeenCalledWith(200);
			expect(response.json).toHaveBeenCalledTimes(1);
			expect(getStatusSpy).toHaveBeenCalledWith({ skipTelemetrySync: true });
			expect(syncSpy).toHaveBeenCalledTimes(1);
			expect(response.json.mock.calls[0][0].dependencies.notificationRedrive.pendingCount).toBe(6);
			expect(response.json.mock.calls[0][0].dependencies.notificationRedrive.lastSweepAt).toBe('2026-09-14T08:00:00.000Z');
		} finally {
			releaseSync?.();
			syncSpy.mockRestore();
			getStatusSpy.mockRestore();
			getFirestoreSpy.mockRestore();
			service._resetForTesting();
		}
	});

	it('exposes structured lastSweepResult with processed/succeeded/exhausted/errors after a sweep', async () => {
		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
		process.env.NOTIFICATION_REDRIVE_WORKER_ROLE = 'web';
		const service = require('../../src/services/notification/NotificationRedriveService').notificationRedriveService;
		service.lastSweepAt = new Date('2026-08-30T00:00:00.000Z');
		service.lastSweepResult = {
			processed: 8,
			succeeded: 3,
			exhausted: 2,
			errors: 1,
		};

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.notificationRedrive.lastSweepAt).toBe('2026-08-30T00:00:00.000Z');
		expect(response.body.dependencies.notificationRedrive.lastSweepResult).toEqual({
			processed: 8,
			succeeded: 3,
			exhausted: 2,
			errors: 1,
		});
		service._resetForTesting();
	});

	it('reports testAlert feature flag and dependency status', async () => {
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.testAlert).toBe(true);
		expect(response.body.dependencies.testAlert).toEqual({
			enabled: true,
			lastRunAt: null,
			lastRunStatus: null,
			rateLimitState: {
				windowMs: 60000,
				dailyLimit: 30,
				dailyRunsToday: 0,
			},
		});
	});

	it('reports snooze dependency as inactive by default and active after activation', async () => {
		snoozeService.resetForTesting();
		const inactiveResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		expect(inactiveResponse.status).toBe(200);
		expect(inactiveResponse.body.dependencies.snooze).toEqual({ active: false });

		snoozeService.activate({ durationMs: 60_000, reason: 'integration-test' });
		const activeResponse = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		expect(activeResponse.status).toBe(200);
		expect(activeResponse.body.dependencies.snooze.active).toBe(true);
		expect(activeResponse.body.dependencies.snooze.reason).toBe('integration-test');
		expect(activeResponse.body.dependencies.snooze.channels).toEqual(['telegram', 'whatsapp', 'discord']);
		expect(typeof activeResponse.body.dependencies.snooze.expiresAt).toBe('string');
		snoozeService.resetForTesting();
	});

	it('omits deliveryMetrics when no deliveries have been recorded', async () => {
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body).not.toHaveProperty('deliveryMetrics');
	});

	it('exposes per-channel deliveryMetrics after recorded results', async () => {
		deliveryMetricsService.record({ channel: 'telegram', success: true, durationMs: 120 });
		deliveryMetricsService.record({ channel: 'telegram', success: false, durationMs: 250 });
		deliveryMetricsService.record({ channel: 'whatsapp', success: true, durationMs: 300 });

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.deliveryMetrics).toEqual(expect.objectContaining({
			success: 2,
			failure: 1,
			total: 3,
			successRate: expect.closeTo(2 / 3, 4),
			byChannel: {
				telegram: expect.objectContaining({
					success: 1,
					failure: 1,
					total: 2,
					successRate: 0.5,
					averageDeliveryMs: 185,
				}),
				whatsapp: expect.objectContaining({
					success: 1,
					failure: 0,
					total: 1,
					successRate: 1.0,
					averageDeliveryMs: 300,
				}),
			},
			window: expect.objectContaining({
				startedAt: expect.any(String),
				durationMs: expect.any(Number),
			}),
		}));
		expect(response.body.deliveryMetrics.averageDeliveryMs).toBeCloseTo((120 + 250 + 300) / 3, 1);
	});

	it('aliases /api/capabilities to expose deliveryMetrics', async () => {
		deliveryMetricsService.record({ channel: 'discord', success: true, durationMs: 80 });

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.deliveryMetrics).toEqual(expect.objectContaining({
			success: 1,
			failure: 0,
			total: 1,
			byChannel: expect.objectContaining({
				discord: expect.objectContaining({ successRate: 1.0 }),
			}),
		}));
	});

	it('returns 304 Not Modified on /api/status when the representation is steady and 200 when httpCache counters change', async () => {
		process.env.ENABLE_HTTP_CONDITIONAL_GET = 'true';
		conditionalGet.resetForTesting();
		const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1760000000000);
		const uptimeSpy = jest.spyOn(process, 'uptime').mockReturnValue(123.45);
		try {
			const first = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');
			expect(first.status).toBe(200);
			expect(first.headers.etag).toMatch(/^W\/"[A-Za-z0-9+/=]+"$/);
			expect(first.headers['cache-control']).toBe('private, max-age=0, must-revalidate');
			expect(first.headers['x-conditional-get']).toBe('miss');
			expect(first.body.featureFlags.httpConditionalGet).toBe(true);
			expect(first.body.dependencies.httpCache).toEqual(expect.objectContaining({
				enabled: true,
				etagHits: 0,
				etagMisses: 0,
			}));

			// Polling /api/status again with matching If-None-Match does not self-churn
			// etagMisses/etagHits, so it achieves 304 Not Modified when steady.
			const second = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key')
				.set('If-None-Match', first.headers.etag);
			expect(second.status).toBe(304);
			expect(second.text).toBe('');
			expect(second.headers.etag).toBe(first.headers.etag);
			expect(second.headers['cache-control']).toBe('private, max-age=0, must-revalidate');
			expect(second.headers['x-conditional-get']).toBe('hit');

			// Traffic on another wrapped read endpoint increments real httpCache stats,
			// so the next /api/status poll sees changed representation -> 200 OK.
			const presetMiss = await request(app)
				.get('/api/scanner-presets')
				.set('x-api-key', 'status-key');
			expect(presetMiss.status).toBe(200);
			const presetHit = await request(app)
				.get('/api/scanner-presets')
				.set('x-api-key', 'status-key')
				.set('If-None-Match', presetMiss.headers.etag);
			expect(presetHit.status).toBe(304);

			const third = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key')
				.set('If-None-Match', first.headers.etag);
			expect(third.status).toBe(200);
			expect(third.headers['x-conditional-get']).toBe('miss');
			expect(third.body.dependencies.httpCache).toEqual(expect.objectContaining({
				enabled: true,
				etagHits: 1,
				etagMisses: 1,
				shortCircuitedResponses: 1,
			}));
			expect(third.body.dependencies.httpCache.bodyBytesSaved).toBeGreaterThan(0);

			// /api/capabilities also emits conditional GET headers and honors 304.
			const capFirst = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');
			expect(capFirst.status).toBe(200);
			expect(capFirst.headers.etag).toMatch(/^W\/"[A-Za-z0-9+/=]+"$/);
			const capSecond = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key')
				.set('If-None-Match', capFirst.headers.etag);
			expect(capSecond.status).toBe(304);
			expect(capSecond.text).toBe('');
			expect(capSecond.headers['x-conditional-get']).toBe('hit');
		} finally {
			nowSpy.mockRestore();
			uptimeSpy.mockRestore();
		}
	});

	it('reports httpCache as disabled and preserves global Express ETag semantics when gate is false', async () => {
		process.env.ENABLE_HTTP_CONDITIONAL_GET = 'false';
		conditionalGet.resetForTesting();

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');
		expect(response.status).toBe(200);
		expect(response.app?.get?.('etag') ?? app.get('etag')).toBe('weak');
		// Native Express ETag remains active rather than being stripped globally.
		expect(response.headers.etag).toBeDefined();
		expect(response.headers['x-conditional-get']).toBeUndefined();
		expect(response.headers['cache-control']).toBeUndefined();
		expect(response.body.featureFlags.httpConditionalGet).toBe(false);
		expect(response.body.dependencies.httpCache.enabled).toBe(false);

		// Other wrapped GET routes also retain native Express ETag/304 behavior when disabled.
		const bannerFirst = await request(app).get('/api/banner');
		expect(bannerFirst.status).toBe(200);
		expect(bannerFirst.headers.etag).toBeDefined();
	});

	describe('discord source routing feature flag', () => {
		afterEach(() => {
			delete process.env.ENABLE_DISCORD_SOURCE_ROUTING;
			delete process.env.DISCORD_SOURCE_ROUTING_JSON;
		});

		it('reports discordSourceRouting as disabled when env var is not set', async () => {
			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.discordSourceRouting).toBe(false);
			expect(response.body.dependencies.discordSourceRouting).toEqual(expect.objectContaining({
				enabled: false,
				configured: false,
				status: 'disabled',
			}));
		});

		it('reports discordSourceRouting as misconfigured when enabled without routes', async () => {
			process.env.ENABLE_DISCORD_SOURCE_ROUTING = 'true';
			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.discordSourceRouting).toBe(true);
			expect(response.body.dependencies.discordSourceRouting).toEqual(expect.objectContaining({
				enabled: true,
				configured: false,
				status: 'misconfigured',
				routesConfigured: 0,
			}));
		});

		it('reports discordSourceRouting as ready when enabled with valid JSON routes', async () => {
			process.env.ENABLE_DISCORD_SOURCE_ROUTING = 'true';
			process.env.DISCORD_SOURCE_ROUTING_JSON = JSON.stringify({
				scanner: 'https://discord.com/api/webhooks/111/scanner',
				'news-monitor': 'https://discord.com/api/webhooks/222/news',
				default: 'https://discord.com/api/webhooks/000/default',
			});
			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.discordSourceRouting).toBe(true);
			expect(response.body.dependencies.discordSourceRouting).toEqual(expect.objectContaining({
				enabled: true,
				configured: true,
				status: 'ready',
				routesConfigured: 3,
				hasDefault: true,
				keys: expect.arrayContaining(['default', 'scanner', 'news-monitor']),
			}));
		});
	});

	it('omits firestoreWriteMetrics when no writes have been recorded', async () => {
		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies).not.toHaveProperty('firestoreWriteMetrics');
	});

	it('exposes firestoreWriteMetrics counters after alert and job writes', async () => {
		firestoreWriteMetricsService.recordWriteSuccess('alerts');
		firestoreWriteMetricsService.recordWriteSuccess('alerts');
		firestoreWriteMetricsService.recordWriteFailure('alerts');
		firestoreWriteMetricsService.recordWriteSuccess('jobs');
		firestoreWriteMetricsService.recordWriteFailure('jobs');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		const metrics = response.body.dependencies.firestoreWriteMetrics;
		expect(metrics).toEqual(expect.objectContaining({
			writesAttempted: 5,
			writesSucceeded: 3,
			writesFailed: 2,
			successRate: 3 / 5,
			window: expect.objectContaining({
				startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
				durationMs: expect.any(Number),
			}),
			byDomain: expect.objectContaining({
				alerts: expect.objectContaining({ success: 2, failure: 1, total: 3, successRate: 2 / 3 }),
				jobs: expect.objectContaining({ success: 1, failure: 1, total: 2, successRate: 0.5 }),
			}),
		}));
	});

	it('aliases /api/capabilities to expose firestoreWriteMetrics', async () => {
		firestoreWriteMetricsService.recordWriteSuccess('alerts');

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.firestoreWriteMetrics).toEqual(expect.objectContaining({
			writesSucceeded: 1,
			writesFailed: 0,
		}));
	});

	it('invokes tokenCostBudgetService.syncSharedSpendThrottled before returning status', async () => {
		const { tokenCostBudgetService } = require('../../src/lib/tokenUsage');
		const syncSpy = jest.spyOn(tokenCostBudgetService, 'syncSharedSpendThrottled').mockResolvedValue();

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(syncSpy).toHaveBeenCalled();
	});


	it('exposes per-tool metrics for TradingView MCP calls in dependencies.tradingViewMcp', async () => {
		tradingViewMcpService._recordToolSuccess('coin_analysis', 150);
		tradingViewMcpService._recordToolSuccess('coin_analysis', 250);
		tradingViewMcpService._recordToolFailure('volume_confirmation_analysis', 500, new Error('ETIMEDOUT: request timed out'));

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.tradingViewMcp.toolMetrics).toEqual({
			coin_analysis: {
				callCount: 2,
				successCount: 2,
				failureCount: 0,
				timeoutCount: 0,
				totalDurationMs: 400,
				averageDurationMs: 200,
				lastCallAt: expect.any(String),
				lastErrorCategory: null,
			},
			volume_confirmation_analysis: {
				callCount: 1,
				successCount: 0,
				failureCount: 1,
				timeoutCount: 1,
				totalDurationMs: 500,
				averageDurationMs: 500,
				lastCallAt: expect.any(String),
				lastErrorCategory: 'timeout',
			},
		});
	});

	it('aliases /api/capabilities to expose TradingView MCP toolMetrics', async () => {
		tradingViewMcpService._recordToolSuccess('coin_analysis', 100);

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.tradingViewMcp.toolMetrics).toEqual({
			coin_analysis: {
				callCount: 1,
				successCount: 1,
				failureCount: 0,
				timeoutCount: 0,
				totalDurationMs: 100,
				averageDurationMs: 100,
				lastCallAt: expect.any(String),
				lastErrorCategory: null,
			},
		});
	});

	it('omits TradingView MCP toolMetrics when ENABLE_TRADINGVIEW_MCP_ENRICHMENT is false', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'false';
		tradingViewMcpService._recordToolSuccess('coin_analysis', 100);

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.tradingViewMcp.toolMetrics).toBeUndefined();
	});

	it('exposes grounding operational metrics in /api/status when ENABLE_GEMINI_GROUNDING is true', async () => {
		groundingMetrics.recordSuccess(100, 'ALERT_ENRICHMENT');
		groundingMetrics.recordFailure('error', new Error('API error'), 'ALERT_ENRICHMENT');

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.grounding).toEqual({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			metrics: {
				totalRequests: 2,
				successRequests: 1,
				failureRequests: 1,
				timeoutRequests: 0,
				successRate: 0.5,
				uptimeSince: expect.any(String),
			},
		});
	});

	it('omits grounding section when ENABLE_GEMINI_GROUNDING is disabled', async () => {
		process.env.ENABLE_GEMINI_GROUNDING = 'false';

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies).not.toHaveProperty('grounding');
	});

	it('reports grounding as misconfigured when credentials are missing but grounding is enabled', async () => {
		delete process.env.GEMINI_API_KEY;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.dependencies.grounding).toEqual({
			enabled: true,
			configured: false,
			ready: false,
			status: 'misconfigured',
			metrics: expect.objectContaining({
				totalRequests: 0,
				successRequests: 0,
				failureRequests: 0,
				timeoutRequests: 0,
				successRate: 0,
				uptimeSince: expect.any(String),
			}),
		});
	});

	// Issue #1118: ENABLE_BINANCE_ORDER_AUDIT gates BinanceOrderAuditService, so the
	// status payload must let an operator distinguish "audit off", "audit on and
	// storing", and "audit on but storage unconfigured".
	describe('Binance order audit observability (issue #1118)', () => {
		it('reports the audit flag as disabled by default', async () => {
			delete process.env.ENABLE_BINANCE_ORDER_AUDIT;

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.binanceOrderAudit).toBe(false);
			// `configured` reports Firestore credential readiness, so an operator can
			// see "credentials present but audit off" instead of a bare `false`.
			expect(response.body.dependencies.binanceOrderAudit).toEqual({
				enabled: false,
				configured: true,
				ready: false,
				status: 'disabled',
				collection: 'binanceOrderAudit',
				retentionDays: 30,
			});
		});

		it('reports the audit flag on /api/capabilities when enabled', async () => {
			process.env.ENABLE_BINANCE_ORDER_AUDIT = 'true';

			const response = await request(app)
				.get('/api/capabilities')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.binanceOrderAudit).toBe(true);
			expect(response.body.dependencies.binanceOrderAudit.enabled).toBe(true);
			expect(response.body.dependencies.binanceOrderAudit.ready).toBe(true);
			expect(response.body.dependencies.binanceOrderAudit.status).toBe('ready');
			expect(response.body.dependencies.binanceOrderAudit.collection).toBe('binanceOrderAudit');
		});

		it('reports misconfigured when enabled without Firestore credentials', async () => {
			process.env.ENABLE_BINANCE_ORDER_AUDIT = 'true';
			delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
			delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.binanceOrderAudit).toBe(true);
			expect(response.body.dependencies.binanceOrderAudit).toEqual({
				enabled: true,
				configured: false,
				ready: false,
				status: 'misconfigured',
				collection: 'binanceOrderAudit',
				retentionDays: 30,
			});
		});

		it('never exposes credentials or operator identifiers in the audit dependency block', async () => {
			process.env.ENABLE_BINANCE_ORDER_AUDIT = 'true';

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(Object.keys(response.body.dependencies.binanceOrderAudit).sort()).toEqual([
				'collection',
				'configured',
				'enabled',
				'ready',
				'retentionDays',
				'status',
			]);
			expect(response.text).not.toContain('status-key');
		});

		it('honors the Remote Config override over a conflicting environment value', async () => {
			// The audit service resolves Remote Config before process.env. A remote
			// override must therefore win, so flipping the flag in Firebase actually
			// turns the reported flag instead of silently being ignored.
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			process.env.ENABLE_BINANCE_ORDER_AUDIT = 'false';
			remoteConfigService._setRemoteOverridesForTesting({ ENABLE_BINANCE_ORDER_AUDIT: true }, Date.now());

			const response = await request(app)
				.get('/api/status')
				.set('x-api-key', 'status-key');

			expect(response.status).toBe(200);
			expect(response.body.featureFlags.binanceOrderAudit).toBe(true);
		});
	});

	it('reports news narrative clustering as disabled by default and exposes the bounded window', async () => {
		delete process.env.ENABLE_NEWS_NARRATIVE_CLUSTERING;
		delete process.env.NEWS_NARRATIVE_CLUSTER_WINDOW_MS;

		const response = await request(app)
			.get('/api/status')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.newsNarrativeClustering).toBe(false);
		expect(response.body.dependencies.narrativeClustering).toEqual({
			enabled: false,
			windowMs: 600000,
		});
	});

	it('reports news narrative clustering when enabled with the configured window', async () => {
		process.env.ENABLE_NEWS_NARRATIVE_CLUSTERING = 'true';
		process.env.NEWS_NARRATIVE_CLUSTER_WINDOW_MS = '900000';

		const response = await request(app)
			.get('/api/capabilities')
			.set('x-api-key', 'status-key');

		expect(response.status).toBe(200);
		expect(response.body.featureFlags.newsNarrativeClustering).toBe(true);
		expect(response.body.dependencies.narrativeClustering).toEqual({
			enabled: true,
			windowMs: 900000,
		});
	});
});
