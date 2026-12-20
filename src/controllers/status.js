const packageJson = require('../../package.json');
const { sendErrorFrom } = require('../lib/errorEnvelope');
const sentryService = require('../services/monitoring/SentryService');
const {
	scannerPresetService,
	scannerPresetSchedulerService,
} = require('../services/scannerPresets');
const { MAX_DESTINATIONS_PER_CHANNEL } = require('../services/scannerPresets/scannerPresetRouting');
const { newsMonitorSchedulerService } = require('../services/newsMonitorScheduler');
const { chatSubscriptionSchedulerService } = require('../services/chatSubscriptions/ChatSubscriptionSchedulerService');
const { alertSchedulerService } = require('../services/scheduler');
const { dailyDigestService } = require('../services/digest');
const { alertSubscriberService } = require('../services/subscribers/AlertSubscriberService');
const idempotencyStorageService = require('../services/storage/IdempotencyStorageService');
const alertFeedbackStorageService = require('../services/storage/AlertFeedbackStorageService');
const { isFirestoreConfigured } = require('../services/storage/firestoreConfig');
const { getAuthKeyStatus } = require('../lib/auth');
const { resolveRemoteOverride } = require('../services/remoteConfig/resolveRemoteOverride');
const SignalOutcomeService = require('../services/storage/SignalOutcomeService');
const { jobQueue } = require('../services/jobs/JobQueue');
const { jobBacklogService } = require('../services/jobs/JobBacklogService');
const equityMarketDataService = require('../services/storage/EquityMarketDataService');
const remoteConfigService = require('../services/remoteConfig/RemoteConfigService');
const { ChartRendererService } = require('../services/notification/charts/chartRenderer');

/**
 * Non-sensitive chart-renderer readiness for `/api/status` and `/api/capabilities`.
 *
 * The shared delivery singleton is used so counters reflect real traffic.
 * `enabled` tracks the Remote-Config-resolved runtime value.
 */
function getChartRendererStatus() {
	const enabled = remoteConfigService.getRuntimeConfig().ENABLE_CHART_ATTACHMENTS === true;
	const { getChartRendererService } = require('../services/notification/charts/chartRenderer');
	const shared = getChartRendererService();
	return {
		...shared.getStatus(),
		enabled,
		channels: { telegram: true, whatsapp: true, discord: false },
		note: 'Discord webhooks have no inline image upload path; Discord always falls back to text.',
	};
}
const { tradingViewMcpService } = require('../services/tradingview/TradingViewMcpService');
const { nativeMarketAnalysisService } = require('../services/marketData/NativeMarketAnalysisService');
const { resolveProviderMode } = require('../services/marketData/capabilityMatrix');
const { binanceOrderService } = require('../services/trading/BinanceOrderService');
const { getDemoStatus } = require('./demo');
const { binanceMarginAdapter } = require('../services/trading/BinanceMarginAdapter');
const { binanceOrderAuditService } = require('../services/trading/BinanceOrderAuditService');
const autoTradeReservationService = require('../services/trading/AutoTradeReservationService');
const { tradeLedgerService } = require('../services/trading/TradeLedgerService');
const {
	isEnabled: isAutoTradeEnabled,
	getAutoTradeConfig,
} = require('../services/trading/AlertSignalRouter');
const { portfolioRiskGuardService } = require('../services/trading/PortfolioRiskGuardService');
const symbolAnalysisStorageService = require('../services/storage/SymbolAnalysisStorageService');
const { chatPreferenceService } = require('../services/preferences/ChatPreferenceService');
const { watchlistService } = require('../services/watchlist/WatchlistService');
const chatEnrollmentsService = require('../services/enrollments/ChatEnrollmentsService');
const bootstrapReadiness = require('../lib/bootstrapReadiness');
const { notificationRedriveService } = require('../services/notification/NotificationRedriveService');
const { getAdminPagingStatus } = require('../services/notification/adminPagingStatus');
const { deliveryMetricsService } = require('../services/notification/DeliveryMetricsService');
const { firestoreWriteMetricsService, READ_HEALTH } = require('../services/storage/FirestoreWriteMetricsService');
const { getPromptService } = require('../services/prompts');
const { promptDriftService } = require('../services/prompts/PromptDriftService');
const { signalClassMetrics } = require('../services/alerts/signalClassifier');
const { whatsAppCommandBridgeService } = require('../services/notification/WhatsAppCommandBridgeService');
const { snoozeService } = require('../services/notification/SnoozeService');
const { globalAlertBudget } = require('../services/notifications/globalAlertBudget');
const { adminPagingDeduplicator } = require('../services/notification/adminPagingDeduplicator');
const { getWhatsAppTemplateStatus } = require('../services/notification/WhatsAppService');
const geminiQuotaManager = require('../services/grounding/geminiQuotaManager');
const llmConcurrencyGate = require('../services/llm/LlmConcurrencyGate');
const groundingMetrics = require('../services/grounding/metrics');
const { signalRepeatCooldown } = require('../services/alerts/signalRepeatCooldown');
const { signalFlipGuard } = require('../services/alerts/signalFlipGuard');
const portfolioAnalyticsService = require('../services/portfolio/PortfolioAnalyticsService');
const priceQuoteCache = require('../services/cache/PriceQuoteCache');
const { resolveStartupJitterMs } = require('../lib/startupJitter');
const { getBackgroundTimerStats } = require('../lib/backgroundTimerRegistry');
const { outcomeAnnotationService } = require('../services/alerts/outcomeAnnotationService');
const { crossTimeframeCooldown } = require('../services/alerts/crossTimeframeCooldown');
const { burstAggregator } = require('../services/alerts/burstAggregator');
const { userPriceAlertService } = require('../services/alerts/UserPriceAlertService');
const { utBotAlertService } = require('../services/utBot/UtBotAlertService');
const { watchlistFeedService } = require('../services/watchlist/WatchlistFeedService');
const { alertModeration } = require('../services/alerts/alertModeration');
const { getCoalescingStatus } = require('../services/grounding/grounding');
const conditionalGet = require('../lib/conditionalGet');
const { workerHeartbeatMonitor } = require('../services/workerHeartbeat/WorkerHeartbeatMonitor');
const { isFeatureEnabled: isMarketCalendarGatingEnabled, getDatasetMetadata: getMarketCalendarMetadata } = require('../services/marketCalendar/notificationGate');
const aliasResolver = require('../services/symbols/aliasResolver');
const { getPromptReadiness } = require('../services/prompts/promptReadiness');
const newsAnalysisStorageService = require('../services/storage/NewsAnalysisStorageService');
const {
	isNewsMonitorPaused,
	getNewsMonitorPauseState,
	syncNewsMonitorPauseState,
} = require('./webhooks/handlers/newsMonitor/pauseState');
const { getVolumeTracker } = require('./webhooks/handlers/newsMonitor/volumeTracker');
const { getSelfTestService } = require('./diagnostics/selftest');
const telegramCommandAuth = require('../lib/telegramCommandAuth');
const { getAdminAuthStatus } = require('../lib/adminAuth');
const { getNotificationManager } = require('./webhooks/handlers/alert/alert');
const {
	getDeploymentCommit,
	resolveDeploymentEnvironment,
	getBuildInfo,
	isPreviewEnvironment,
	isProductionLikeEnvironment,
} = require('../lib/deploymentEnvironment');
const {
	getEnvironmentBannerPayload,
	isEnvironmentBannerEnabled,
} = require('../lib/environmentBanner');
const { getAggregateStats: getDiscordSourceRoutingAggregateStats } = require('../services/notification/discordSourceRouting');
const {
	getLastRunAt: getTestAlertLastRunAt,
	getLastRunStatus: getTestAlertLastRunStatus,
	getRateLimitState: getTestAlertRateLimitState,
	isTestAlertEnabled,
} = require('./admin/testAlert');
const { tokenCostBudgetService } = require('../lib/tokenUsage');
const costEstimationService = require('../services/cost/CostEstimationService');
const { isMaintenanceModeEnabled } = require('../lib/maintenanceMode');
const DEFAULT_AZURE_LLM_ENDPOINT = 'https://models.github.ai/inference';
const DEFAULT_OPENROUTER_MODEL = 'google/gemini-2.0-flash-001';
const DEFAULT_CF_AIG_MODEL = 'google-ai-studio/gemini-2.5-flash';

function isEnabled(value) {
	return value === 'true';
}

/**
 * Resolve a Firestore storage gate the way the storage services do (issue #721):
 * a published Remote Config value wins, and its absence falls back to the
 * environment. `/api/status` reporting `process.env` would describe a gate the
 * services are not actually evaluating.
 */
function resolveStorageGate(key) {
	const remote = resolveRemoteOverride(key);
	return typeof remote === 'boolean' ? remote : isEnabled(process.env[key]);
}

function hasValue(value) {
	return typeof value === 'string' ? value.trim().length > 0 : value != null;
}

function getModelProvider() {
	return typeof process.env.MODEL_PROVIDER === 'string' && process.env.MODEL_PROVIDER.trim().length > 0
		? process.env.MODEL_PROVIDER.trim().toLowerCase()
		: 'gemini';
}

function getCommit(env = process.env) {
	return getDeploymentCommit(env);
}

function isPreview(env = process.env) {
	return isPreviewEnvironment(env);
}

function getEnvironment(env = process.env) {
	return resolveDeploymentEnvironment(env);
}

function getReadinessStatus({ enabled, configured }) {
	if (!enabled) {
		return 'disabled';
	}

	return configured ? 'ready' : 'misconfigured';
}

function dependencyStatus({ enabled, configured }) {
	return {
		enabled,
		configured,
		ready: enabled && configured,
		status: getReadinessStatus({ enabled, configured }),
	};
}

function providerDependencyStatus({ enabled, configured, provider = null }) {
	return {
		provider,
		...dependencyStatus({ enabled, configured }),
	};
}

/**
 * Issue #1178. `ready` comes from observed prompt resolutions, not from credential
 * shape, so flipping `ENABLE_LANGFUSE_PROMPTS=true` cannot make a deployment that
 * falls back to the local prompt file report itself as ready.
 *
 * `schemaDrift` is the rollout signal for a Langfuse prompt that has not been
 * republished after a local-fallback contract change (#1031): it is not a failure,
 * but it does mean the managed prompt is behind the code.
 */
function getLangfusePromptDependencyStatus(langfusePromptsEnabled) {
	const status = getPromptReadiness().getStatus();

	if (!langfusePromptsEnabled) {
		return status;
	}

	const drift = getPromptService().getSchemaDriftStatus();
	if (Object.keys(drift).length === 0) {
		return status;
	}

	return {
		...status,
		schemaDrift: Object.values(drift),
	};
}

/**
 * Fold observed read health into the Firestore dependency verdict.
 *
 * Issue #1285: `dependencies.firestore.ready` was derived purely from
 * `enabled && configured`, and `configured` only checks that a credential blob
 * parses with a valid private key. So a deployment whose writes succeeded 29/29
 * and whose every read query was rejected still reported `ready: true` — the
 * status endpoint could not distinguish a working Firestore from a broken one.
 *
 * Read health is applied only once a read has actually been observed, so the
 * pre-existing `{ enabled, configured, ready, status }` shape is byte-identical
 * for deployments that have not read yet. An untouched read path stays
 * `ready: true` rather than flipping to a state that would imply breakage.
 */
function withFirestoreReadHealth(status) {
	const readMetrics = firestoreWriteMetricsService.getReadSnapshot();
	if (!readMetrics) {
		return status;
	}
	const base = {
		...status,
		readHealth: readMetrics.readHealth,
	};
	if (readMetrics.readHealth !== READ_HEALTH.DEGRADED) {
		return base;
	}
	return {
		...base,
		ready: false,
		status: 'degraded',
		readsFailed: readMetrics.readsFailed,
		consecutiveReadFailures: readMetrics.consecutiveReadFailures,
		lastReadErrorCategory: readMetrics.lastErrorCategory,
		lastReadFailureAt: readMetrics.lastReadFailureAt,
	};
}

/**
 * Cloudflare AI Gateway readiness, including whether the gateway is in the
 * runtime request path at all.
 *
 * Issue #1115: `ENABLE_CLOUDFLARE_AIG` never selected the runtime provider —
 * `MODEL_PROVIDER` does — so deriving `ready` from `enabled && configured` alone
 * let the documented enablement steps report `ready: true` while
 * `MODEL_PROVIDER=gemini` sent every LLM call straight to Google and no request
 * touched the gateway. Credentials present but unrouted now report
 * `status: "inactive"` and `ready: false`.
 */
function cloudflareAigDependencyStatus({ enabled, configured }) {
	const provider = getModelProvider();
	const routed = provider === 'cloudflare';
	if (!enabled) {
		return { enabled, configured, routed, provider, ready: false, status: 'disabled' };
	}
	if (!configured) {
		return { enabled, configured, routed, provider, ready: false, status: 'misconfigured' };
	}
	return {
		enabled,
		configured,
		routed,
		provider,
		ready: routed,
		status: routed ? 'ready' : 'inactive',
	};
}

function getNewsMonitorLlmDependency({ enabled, provider }) {
	switch (provider) {
	case 'gemini':
		return providerDependencyStatus({
			enabled,
			provider,
			configured: hasValue(process.env.GEMINI_API_KEY)
				&& hasValue(resolveRemoteOverride('GEMINI_MODEL_NAME') ?? process.env.GEMINI_MODEL_NAME),
		});
	case 'azure':
		return providerDependencyStatus({
			enabled,
			provider,
			configured:
				hasValue(process.env.AZURE_LLM_ENDPOINT || DEFAULT_AZURE_LLM_ENDPOINT)
				&& hasValue(process.env.AZURE_LLM_KEY)
				&& hasValue(process.env.AZURE_LLM_MODEL),
		});
	case 'openrouter':
		return providerDependencyStatus({
			enabled,
			provider,
			configured:
				hasValue(process.env.OPENROUTER_API_KEY)
				&& hasValue(process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL),
		});
	case 'cloudflare':
		return providerDependencyStatus({
			enabled,
			provider,
			configured:
				hasValue(process.env.CF_AIG_TOKEN)
				&& hasValue(process.env.CF_AIG_BASE_URL)
				&& hasValue(process.env.CF_AIG_MODEL || DEFAULT_CF_AIG_MODEL),
		});
	default:
		return providerDependencyStatus({
			enabled,
			provider,
			configured: false,
		});
	}
}

function getGeminiDependency({
	enabled,
	geminiGroundingEnabled,
	modelProvider,
}) {
	const requiresGeminiModel = geminiGroundingEnabled && modelProvider === 'gemini';

	const base = dependencyStatus({
		enabled,
		configured:
			hasValue(process.env.GEMINI_API_KEY)
			&& (!requiresGeminiModel || hasValue(
				resolveRemoteOverride('GEMINI_MODEL_NAME') ?? process.env.GEMINI_MODEL_NAME,
			)),
	});

	let circuitBreaker = null;
	try {
		const grounding = require('../services/grounding/grounding');
		if (typeof grounding.getCircuitBreakerStatus === 'function') {
			circuitBreaker = grounding.getCircuitBreakerStatus();
		}
	} catch (_) {
		circuitBreaker = null;
	}

	const isDegraded = base.ready && circuitBreaker && circuitBreaker.state === 'open';

	return {
		...base,
		status: isDegraded ? 'degraded' : base.status,
		ready: isDegraded ? false : base.ready,
		circuitBreaker,
	};
}

function getGeminiQuotaDependency({ gemini }) {
	const snapshot = geminiQuotaManager.getSnapshot();
	const gateSnapshot = llmConcurrencyGate.getSnapshot();
	const status = !gemini.enabled
		? 'disabled'
		: (!gemini.configured
			? 'misconfigured'
			: (snapshot.cooldownActive ? 'degraded' : 'ready'));

	return {
		enabled: gemini.enabled,
		configured: gemini.configured,
		ready: gemini.ready && !snapshot.cooldownActive,
		status,
		windowStartedAt: snapshot.windowStartedAt,
		windowDurationMs: snapshot.windowDurationMs,
		requestsInWindow: snapshot.requestsInWindow,
		exhaustedEventsInWindow: snapshot.exhaustedEventsInWindow,
		lastExhaustedAt: snapshot.lastExhaustedAt,
		quotaStatus: snapshot.quotaStatus,
		cooldownActive: snapshot.cooldownActive,
		remainingCooldownMs: snapshot.remainingCooldownMs,
		lastTriggeredAt: snapshot.lastTriggeredAt,
		triggersTotal: snapshot.triggersTotal,
		braveFallbacksDuringCooldown: snapshot.braveFallbacksDuringCooldown,
		lastBraveFallbackAt: snapshot.lastBraveFallbackAt,
		concurrencyGate: gateSnapshot,
		metrics: groundingMetrics.getSnapshot(),
	};
}


function getStatus({ skipTelemetrySync = false, env = process.env } = {}) {
	const previewEnvironment = isPreview(env);
	const modelProvider = getModelProvider();
	const runtimeConfig = remoteConfigService.getRuntimeConfig();
	const notificationManager = notificationRedriveService.getNotificationManager();
	const channelStatuses = notificationManager && typeof notificationManager.getChannelStatuses === 'function'
		? notificationManager.getChannelStatuses()
		: {};
	const telegramFlagEnabled = isEnabled(process.env.ENABLE_TELEGRAM_BOT);
	const telegramEnabled = telegramFlagEnabled && !previewEnvironment;
	const whatsappEnabled = isEnabled(process.env.ENABLE_WHATSAPP_ALERTS);
	const discordEnabled = isEnabled(process.env.ENABLE_DISCORD_ALERTS);
	const geminiGroundingEnabled = runtimeConfig.ENABLE_GEMINI_GROUNDING;
	const newsMonitorEnabled = isEnabled(process.env.ENABLE_NEWS_MONITOR);
	const newsMonitorTestModeEnabled = isEnabled(process.env.ENABLE_NEWS_MONITOR_TEST_MODE);
	const forceBraveSearch = isEnabled(process.env.FORCE_BRAVE_SEARCH);
	const newsMonitorUsesGeminiSearch = newsMonitorEnabled && !forceBraveSearch;
	const newsMonitorUsesGeminiLlm = newsMonitorEnabled && modelProvider === 'gemini';
	const geminiEnabled = geminiGroundingEnabled || newsMonitorUsesGeminiSearch || newsMonitorUsesGeminiLlm;
	const marketScannerEnabled = runtimeConfig.ENABLE_MARKET_SCANNER;
	const tradingViewMcpEnrichmentEnabled = runtimeConfig.ENABLE_TRADINGVIEW_MCP_ENRICHMENT;
	const tradingViewVolumeConfirmationFlagEnabled = runtimeConfig.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION;
	const tradingViewVolumeConfirmationEnabled = tradingViewVolumeConfirmationFlagEnabled && tradingViewMcpEnrichmentEnabled;
	const strategyResearchEnabled = runtimeConfig.ENABLE_STRATEGY_RESEARCH;
	const observedTradingViewMcpStatus = tradingViewMcpService.getStatus({ enabled: true });
	const tradingViewMcpEnabled =
		tradingViewMcpEnrichmentEnabled
		|| marketScannerEnabled
		|| strategyResearchEnabled
		|| observedTradingViewMcpStatus.lastCheckedAt !== null;
	// Issue #721: report the gate that actually runs, not the raw environment value.
	// These gates are runtime-resolved, so a published remote value is what the
	// services evaluate — reporting `process.env` here would tell an operator their
	// toggle failed (or that it worked) when the opposite is true.
	const firestoreEnabled = resolveStorageGate('ENABLE_FIRESTORE_ALERT_STORAGE');
	const firestoreScannerPresetsEnabled = resolveStorageGate('ENABLE_FIRESTORE_SCANNER_PRESETS');
	const firestoreAlertSubscribersEnabled = resolveStorageGate('ENABLE_FIRESTORE_ALERT_SUBSCRIBERS');
	const firestoreJobStorageEnabled = resolveStorageGate('ENABLE_FIRESTORE_JOB_STORAGE')
		|| firestoreEnabled;
	const sentryEnabled = isEnabled(process.env.ENABLE_SENTRY);
	const langfusePromptsEnabled = isEnabled(process.env.ENABLE_LANGFUSE_PROMPTS);
	const binancePriceCheckEnabled = isEnabled(process.env.ENABLE_BINANCE_PRICE_CHECK);
	const binanceTradingEnabled = isEnabled(process.env.ENABLE_BINANCE_TRADING);
	const binanceTradingStatus = binanceOrderService.getStatus();
	const binanceTradingKillSwitchEnabled = binanceTradingEnabled;
	let binanceMarginStatus = null;
	try {
		binanceMarginStatus = binanceMarginAdapter.getStatus();
	} catch {
		binanceMarginStatus = null;
	}
	const llmAlertEnrichmentEnabled = typeof runtimeConfig.ENABLE_LLM_ALERT_ENRICHMENT === 'boolean'
		? runtimeConfig.ENABLE_LLM_ALERT_ENRICHMENT
		: isEnabled(process.env.ENABLE_LLM_ALERT_ENRICHMENT);
	const canaryAlertEnabled = Boolean(runtimeConfig.ENABLE_CANARY_ALERT) || isEnabled(process.env.ENABLE_CANARY_ALERT);
	const cloudflareAigEnabled = isEnabled(process.env.ENABLE_CLOUDFLARE_AIG);
	const messageFooterMetadataEnabled = runtimeConfig.ENABLE_MESSAGE_FOOTER_METADATA;
	const signalClassMarkerEnabled = runtimeConfig.ENABLE_SIGNAL_CLASS_MARKER;
	const chartAttachmentsEnabled = runtimeConfig.ENABLE_CHART_ATTACHMENTS === true;
	const remoteConfigStatus = remoteConfigService.getStatus();
	const signalOutcomeTrackingEnabled = isEnabled(process.env.ENABLE_SIGNAL_OUTCOME_TRACKING);
	const equityMarketDataStatus = equityMarketDataService.getStatus();
	const adminAuthStatus = getAdminAuthStatus();
	const llmAlertEnrichmentDependencyEnabled = llmAlertEnrichmentEnabled && newsMonitorEnabled;

	const telegram = {
		...dependencyStatus({
			enabled: telegramEnabled,
			configured: hasValue(process.env.BOT_TOKEN) && hasValue(process.env.TELEGRAM_CHAT_ID),
		}),
		commandRateLimiting: process.env.ENABLE_TELEGRAM_COMMAND_RATE_LIMITING !== 'false',
	};
	const whatsappChatId = previewEnvironment
		? process.env.WHATSAPP_PREVIEW_CHAT_ID || process.env.WHATSAPP_CHAT_ID
		: process.env.WHATSAPP_CHAT_ID;
	const whatsapp = dependencyStatus({
		enabled: whatsappEnabled,
		configured:
			hasValue(process.env.WHATSAPP_API_URL)
			&& hasValue(process.env.WHATSAPP_API_KEY)
			&& hasValue(whatsappChatId),
	});
	const discord = dependencyStatus({
		enabled: discordEnabled,
		configured: hasValue(process.env.DISCORD_WEBHOOK_URL),
	});
	const discordSourceRoutingEnabled = isEnabled(process.env.ENABLE_DISCORD_SOURCE_ROUTING);
	const discordSourceRouting = (() => {
		if (!discordSourceRoutingEnabled) {
			return {
				enabled: false,
				configured: false,
				ready: false,
				status: 'disabled',
				routesConfigured: 0,
				hasDefault: false,
			};
		}
		const rawRoutes = process.env.DISCORD_SOURCE_ROUTING_JSON;
		let parsedKeys = [];
		let hasDefault = false;
		if (typeof rawRoutes === 'string' && rawRoutes.trim().length > 0) {
			const trimmed = rawRoutes.trim();
			if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
				try {
					const parsed = JSON.parse(trimmed);
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
						parsedKeys = Object.keys(parsed).map((k) => k.toLowerCase());
						hasDefault = parsedKeys.includes('default') || parsedKeys.includes('*');
					}
				} catch (_) {
					// invalid JSON; surfaced via discordSourceRouting warning logs in the service
				}
			}
		}
		const configured = parsedKeys.length > 0;
		const aggregate = getDiscordSourceRoutingAggregateStats();
		return {
			enabled: discordSourceRoutingEnabled,
			configured,
			ready: configured,
			status: configured ? 'ready' : 'misconfigured',
			routesConfigured: parsedKeys.length,
			hasDefault,
			keys: parsedKeys.sort(),
			decisions: aggregate.decisions || 0,
			fallbacks: aggregate.fallbacks || 0,
		};
	})();
	const gemini = getGeminiDependency({
		enabled: geminiEnabled,
		geminiGroundingEnabled,
		modelProvider,
	});
	const geminiQuota = getGeminiQuotaDependency({ gemini });
	const grounding = geminiGroundingEnabled
		? {
			enabled: true,
			configured: gemini.configured,
			ready: gemini.ready,
			status: gemini.status,
			metrics: groundingMetrics.getMetrics(),
		}
		: null;
	const tradingViewRuntimeStatus = tradingViewMcpService.getStatus({ enabled: tradingViewMcpEnabled });
	const tradingViewMcp = {
		...tradingViewRuntimeStatus,
		errorCategoryCounts: tradingViewMcpService.getScannerErrorCategoryCounts(),
	};
	if (tradingViewMcpEnrichmentEnabled) {
		tradingViewMcp.toolMetrics = tradingViewMcpService.getToolMetrics();
	} else {
		delete tradingViewMcp.toolMetrics;
	}
	const tradingViewVolumeConfirmation = tradingViewMcpService.getVolumeConfirmationStatus({
		enabled: tradingViewVolumeConfirmationEnabled,
	});
	const tradingViewStrategyResearch = typeof tradingViewMcpService.getStrategyResearchStatus === 'function'
		? tradingViewMcpService.getStrategyResearchStatus({
			enabled: strategyResearchEnabled,
		})
		: dependencyStatus({
			enabled: strategyResearchEnabled,
			configured: false,
		});
	const firestore = withFirestoreReadHealth(dependencyStatus({
		enabled: firestoreEnabled,
		configured: isFirestoreConfigured(),
	}));
	const firestoreJobStorage = dependencyStatus({
		enabled: firestoreJobStorageEnabled,
		configured: firestore.configured,
	});
	const sentryProfilingEnabled = sentryService.isProfilingEnabled();
	const sentry = {
		...dependencyStatus({
			enabled: sentryEnabled,
			configured: hasValue(process.env.SENTRY_DSN),
		}),
		runtime: sentryService.getRuntimeDiagnostics(),
		profiling: dependencyStatus({
			enabled: sentryProfilingEnabled,
			configured: hasValue(process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE),
		}),
	};
	const langfuse = getLangfusePromptDependencyStatus(langfusePromptsEnabled);
	// Configuration/reachability (dependencies.langfuse) says nothing about whether
	// prompts are actually served remotely. Keep the two facts apart so a 100%
	// local-fallback regression is visible instead of silent.
	let langfusePrompts;
	try {
		langfusePrompts = getPromptService().getPromptResolutionStatus();
	} catch (error) {
		console.warn(`[status] Failed to read prompt-resolution telemetry: ${error.message}`);
		// Emit the documented fail-open verdict rather than omitting the key: a
		// consumer reading status.dependencies.langfusePrompts.servingStatus would
		// otherwise get a TypeError on exactly the path where telemetry is broken.
		langfusePrompts = {
			enabled: langfusePromptsEnabled,
			configured: hasValue(process.env.LANGFUSE_PUBLIC_KEY) && hasValue(process.env.LANGFUSE_SECRET_KEY),
			ready: false,
			servingStatus: 'unknown',
			servingPrompts: false,
			lastErrorCategory: null,
			consecutiveFailures: 0,
			prompts: [],
		};
	}
	const braveSearch = dependencyStatus({
		enabled: newsMonitorEnabled && forceBraveSearch,
		configured: hasValue(process.env.BRAVE_SEARCH_API_KEY),
	});
	const newsMonitorLlm = getNewsMonitorLlmDependency({
		enabled: newsMonitorEnabled,
		provider: newsMonitorEnabled ? modelProvider : null,
	});
	const llmAlertEnrichment = dependencyStatus({
		enabled: llmAlertEnrichmentDependencyEnabled,
		configured:
			hasValue(process.env.AZURE_LLM_ENDPOINT || DEFAULT_AZURE_LLM_ENDPOINT)
			&& hasValue(process.env.AZURE_LLM_KEY)
			&& hasValue(process.env.AZURE_LLM_MODEL),
	});
	const { getCacheInstance } = require('./webhooks/handlers/newsMonitor/cache');
	const { getURLShortener } = require('./webhooks/handlers/newsMonitor/urlShortener');
	const cache = getCacheInstance();
	const urlShortener = getURLShortener();
	const newsMonitorDedupEnabled = runtimeConfig.ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP;
	const newsMonitorDedupConfigured = newsMonitorDedupEnabled && firestore.configured;
	const newsMonitorCacheSize = {
		entries: cache.cache.size,
		maxEntries: cache.maxEntries,
		evictionCount: cache._evictionCount,
		deliveryLocks: cache.deliveryLocks.size,
		deliveryLockMaxEntries: cache.deliveryLockMaxEntries,
		deliveryLockEvictionCount: cache._deliveryLockEvictionCount,
		urlShortenerCache: urlShortener.cache.getStats(),
		urlShortenerServiceFailures: urlShortener.serviceFailuresStats,
	};
	const newsMonitorDedup = {
		enabled: newsMonitorDedupEnabled,
		configured: newsMonitorDedupConfigured,
		ready: cache.dedupMode.mode === 'persistent',
		status: getReadinessStatus({
			enabled: newsMonitorDedupEnabled,
			configured: cache.dedupMode.mode === 'persistent',
		}),
		mode: cache.dedupMode.mode,
		backend: cache.dedupMode.backend,
		cacheSize: newsMonitorCacheSize,
	};
	const newsMonitorCache = newsMonitorEnabled ? cache.getStatus(newsMonitorEnabled) : null;

	const signalOutcomeWorkerStatus = SignalOutcomeService.getWorkerStatus();
	const jobExecutionQueueStatus = jobQueue.getStatus();
	const signalOutcomeWorkerDependency = dependencyStatus({
		enabled: signalOutcomeWorkerStatus.enabled,
		configured: firestore.configured,
	});
	if (signalOutcomeWorkerStatus.role === 'disabled') {
		signalOutcomeWorkerDependency.ready = false;
		signalOutcomeWorkerDependency.status = 'disabled';
	}
	const signalOutcomeHeartbeat = workerHeartbeatMonitor.getSignalOutcomeSnapshot();
	const scannerPresetSchedulerStatus = scannerPresetSchedulerService.getStatus();
	const scannerPresetSchedulerHeartbeat = workerHeartbeatMonitor.getScannerPresetSchedulerSnapshot();

	const authKeyStatus = getAuthKeyStatus();
	const webhookAuth = {
		...dependencyStatus({
			enabled: true,
			configured: authKeyStatus.configured,
		}),
		rotationEnabled: authKeyStatus.enabled,
		slots: authKeyStatus.slots,
		previousExpiresAt: authKeyStatus.previousExpiresAt,
		...(authKeyStatus.enabled ? { metrics: authKeyStatus.metrics } : {}),
		scope: 'webhook',
	};

	const adminApiKey = {
		...dependencyStatus({
			enabled: hasValue(process.env.ADMIN_API_KEY),
			configured: hasValue(process.env.ADMIN_API_KEY),
		}),
		scope: 'admin',
		legacyFallback: hasValue(process.env.WEBHOOK_API_KEY) && !hasValue(process.env.ADMIN_API_KEY),
	};

	const binanceTradingApiKey = {
		...dependencyStatus({
			enabled: hasValue(process.env.BINANCE_TRADING_API_KEY),
			configured: hasValue(process.env.BINANCE_TRADING_API_KEY),
		}),
		scope: 'binance-trading',
	};

	const readiness = bootstrapReadiness.getStatus();
	return {
		readiness,
		service: {
			name: env.SERVICE_NAME || packageJson.name || 'cabros-bot',
			version: packageJson.version || null,
			commit: getCommit(env),
			environment: getEnvironment(env),
		},
		build: getBuildInfo(env),
		featureFlags: {
			watchlist: true,
			firestoreWatchlist: watchlistService.isEnabled(),
			telegramBot: telegramFlagEnabled,
			whatsappAlerts: whatsappEnabled,
			discordAlerts: discordEnabled,
			discordSourceRouting: discordSourceRoutingEnabled,
			geminiGrounding: geminiGroundingEnabled,
			newsMonitor: newsMonitorEnabled,
			newsMonitorPaused: isNewsMonitorPaused(),
			newsMonitorTestMode: newsMonitorTestModeEnabled,
			newsMonitorClassifier: isEnabled(process.env.ENABLE_NEWS_MONITOR_CLASSIFIER),
			tradingViewMcpEnrichment: tradingViewMcpEnrichmentEnabled,
			tradingViewVolumeConfirmation: tradingViewVolumeConfirmationFlagEnabled,
			tradingViewConfluenceEnrichment: isEnabled(process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT),
			tradingViewConfluenceMultiTimeframe: isEnabled(process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME),
			strategyResearch: strategyResearchEnabled,
			firestoreAlertStorage: firestoreEnabled,
			firestoreScannerPresets: firestoreScannerPresetsEnabled,
			firestoreAlertSubscribers: firestoreAlertSubscribersEnabled,
			firestoreJobStorage: firestoreJobStorageEnabled,
			firestoreNewsAnalysis: newsAnalysisStorageService.isEnabled(),
			firestoreChatPreferences: chatPreferenceService.isEnabled(),
			scannerPresetScheduler: scannerPresetSchedulerService.isEnabled(),
			presetBoundDestinations: true,
			newsMonitorScheduler: newsMonitorSchedulerService.isEnabled(),
			chatSubscriptions: chatSubscriptionSchedulerService.isEnabled(),
			alertScheduler: alertSchedulerService.isEnabled(),
			dailyDigest: dailyDigestService.isEnabled(),
			sentryMonitoring: sentryEnabled,
			sentryProfiling: sentryService.isProfilingEnabled(),
			langfusePrompts: langfusePromptsEnabled,
			marketScanner: marketScannerEnabled,
			binancePriceCheck: binancePriceCheckEnabled,
			binanceTrading: binanceTradingEnabled,
			binanceOrderAudit: binanceOrderAuditService.isEnabled(),
			tradeLedger: tradeLedgerService.isEnabled(),
			binanceTradingKillSwitch: binanceTradingKillSwitchEnabled,
			canaryAlert: canaryAlertEnabled,
			binanceMarginSimulator: binanceMarginStatus ? Boolean(binanceMarginStatus.enabled) : isEnabled(process.env.ENABLE_BINANCE_MARGIN_SIMULATOR),
			llmAlertEnrichment: llmAlertEnrichmentEnabled,
			cloudflareAig: cloudflareAigEnabled,
			messageFooterMetadata: messageFooterMetadataEnabled,
			signalOutcomeTracking: signalOutcomeTrackingEnabled,
			outcomesLeaderboard: signalOutcomeTrackingEnabled && runtimeConfig.ENABLE_OUTCOMES_LEADERBOARD !== false,
			mcpOutcomePrices: isEnabled(process.env.ENABLE_MCP_OUTCOME_PRICES),
			equityMarketData: equityMarketDataStatus.enabled,
			firestoreIdempotency: idempotencyStorageService.isEnabled(),
			firebaseRemoteConfig: remoteConfigStatus.enabled,
			jobExecutionWorker: jobExecutionQueueStatus.enabled || process.env.JOB_EXECUTION_MODE === 'firestore-poller',
			notificationRedrive: notificationRedriveService.isEnabled(),
			alertSignalRepeatSuppression: signalRepeatCooldown.isEnabled(),
			alertFlipGuard: signalFlipGuard.isEnabled(),
			newsNarrativeClustering: runtimeConfig.ENABLE_NEWS_NARRATIVE_CLUSTERING === true,
			priceQuoteCache: priceQuoteCache.isEnabled(),
			outcomeInformedDelivery: outcomeAnnotationService.isEnabled(),
			outcomeInformedSuppression: outcomeAnnotationService.isSuppressionEnabled(),
			alertCrossTimeframeSuppression: crossTimeframeCooldown.isEnabled(),
			alertBurstAggregation: burstAggregator.isEnabled(),
			alertHtfRender: runtimeConfig.ENABLE_ALERT_HTF_RENDER,
			alertModeration: alertModeration.isEnabled(),
			whatsappCommands: whatsAppCommandBridgeService.isEnabled(),
			httpConditionalGet: runtimeConfig.ENABLE_HTTP_CONDITIONAL_GET !== false,
			demoMode: isEnabled(process.env.ENABLE_DEMO_MODE),
			globalAlertBudget: globalAlertBudget.isEnabled(),
			portfolioAnalytics: portfolioAnalyticsService.isEnabled(),
			marketCalendarGating: isMarketCalendarGatingEnabled(env),
			environmentBanner: isEnvironmentBannerEnabled(),
			symbolAliasResolver: aliasResolver.isEnabled(),
			userPriceAlerts: userPriceAlertService.isEnabled(),
			utBotAlerts: utBotAlertService.isEnabled(),
			watchlistFeed: watchlistFeedService.isEnabled(),
			alertFeedback: alertFeedbackStorageService.isEnabled(),
			symbolAnalysisStorage: symbolAnalysisStorageService.isEnabled(),
			symbolAnalysisMultiAgent: runtimeConfig.ENABLE_SYMBOL_ANALYSIS_MULTI_AGENT,
			apiOnlyMode: runtimeConfig.ENABLE_API_ONLY_MODE,
			whatsappTemplateMode: !!process.env.WHATSAPP_TEMPLATE_NAME,
			testAlert: isTestAlertEnabled(),
			tokenCostBudget: tokenCostBudgetService.isEnabled(),
			costEstimation: costEstimationService.isEnabled(),
			signalClassMarker: signalClassMarkerEnabled,
			chartAttachments: chartAttachmentsEnabled,
			equitySessionTag: runtimeConfig.ENABLE_EQUITY_SESSION_TAG,
			maintenanceMode: isMaintenanceModeEnabled(),
			telegramCommandAuth: telegramCommandAuth.getStatus().enabled,
			telegramCommandRateLimiting: process.env.ENABLE_TELEGRAM_COMMAND_RATE_LIMITING !== 'false',
			chatEnrollments: isEnabled(process.env.ENABLE_CHAT_ENROLLMENTS),
			firebaseAdminAuth: adminAuthStatus.enabled,
		},
		deliveryChannels: {
			telegram: {
				enabled: telegram.ready,
				status: telegram.status,
			},
			whatsapp: {
				enabled: whatsapp.ready,
				status: whatsapp.status,
			},
			discord: {
				enabled: discord.ready,
				status: discord.status,
			},
		},
		deliveryHealth: getNotificationManager()?.getDeliveryHealth?.() || {},
		channelHealth: channelStatuses,
		// Operator intent, not runtime reachability. Mirrors
		// NotificationChannel.isConfigured(), which is the enable flag AND the
		// required credentials — i.e. exactly the `ready` semantics of
		// dependencyStatus. Deriving this from `ready` (not `configured` alone)
		// is what keeps this consistent with the zero-channel admin page, which
		// calls the same method; using `configured` alone would report a channel
		// with a webhook URL but a disabled flag as "configured" and contradict
		// the page that reported it as unconfigured.
		notificationChannelIntent: {
			configured: [
				{ name: 'telegram', ready: telegram.ready },
				{ name: 'whatsapp', ready: whatsapp.ready },
				{ name: 'discord', ready: discord.ready },
			].filter((channel) => channel.ready).map((channel) => channel.name),
			unconfigured: [
				{ name: 'telegram', ready: telegram.ready },
				{ name: 'whatsapp', ready: whatsapp.ready },
				{ name: 'discord', ready: discord.ready },
			].filter((channel) => !channel.ready).map((channel) => channel.name),
		},
		...(deliveryMetricsService.getSnapshot()
			? { deliveryMetrics: deliveryMetricsService.getSnapshot() }
			: {}),
		// Non-secret operator-paging health. Lets an operator tell a working admin path from
		// a silent one: readiness alone reports "ready" for a channel that is 0/N at runtime.
		// Channel names and counters only — never tokens, webhook URLs, or chat IDs.
		...(getAdminPagingStatus()
			? { adminPaging: getAdminPagingStatus() }
			: {}),
		dependencies: {
			watchlist: watchlistService.getStatus(),
			telegram: (readiness.components.telegramBot.status === 'failed'
				|| (readiness.status === 'failed' && readiness.components.telegramBot.status === 'pending'))
				? { ...telegram, ready: false, status: 'failed' }
				: telegram,
			chartRenderer: getChartRendererStatus(),
			whatsapp,
			discord,
			discordSourceRouting,
			webhookAuth,
			adminApiKey,
			binanceTradingApiKey,
			whatsappCommandBridge: whatsAppCommandBridgeService.getStatus(),
			whatsappTemplate: getWhatsAppTemplateStatus(),
			gemini,
			geminiQuota,
			groundingCoalescing: getCoalescingStatus(),
			...(grounding ? { grounding } : {}),
			tradingViewMcp,
			nativeMarketAnalysis: nativeMarketAnalysisService.getStatus(),
			marketAnalysisProvider: resolveProviderMode(),
			tradingViewVolumeConfirmation,
			tradingViewStrategyResearch,
			firestore,
			firestoreJobStorage,
			...(firestoreWriteMetricsService.getSnapshot()
				? { firestoreWriteMetrics: firestoreWriteMetricsService.getSnapshot() }
				: {}),
			// `featureFlags.signalClassMarker: true` only says the badge marker
			// is allowed to render; it says nothing about whether alerts are
			// actually being classified. Expose the population rate so a silent
			// regression back to 100% `unknown` is detectable from /api/status
			// instead of looking healthy.
			...(signalClassMetrics.getSnapshot()
				? { signalClassClassification: signalClassMetrics.getSnapshot() }
				: {}),
			...(firestoreWriteMetricsService.getReadSnapshot()
				? { firestoreReadMetrics: firestoreWriteMetricsService.getReadSnapshot() }
				: {}),
			persistentWriteHealth: firestoreWriteMetricsService.getPersistentWriteHealthSnapshot(),
			backgroundTimers: getBackgroundTimerStats(),
			sentry,
			langfuse,
			promptLifecycle: promptDriftService.getStatus(),
			...(langfusePrompts ? { langfusePrompts } : {}),
			braveSearch,
			newsMonitor: {
				enabled: newsMonitorEnabled,
				...getNewsMonitorPauseState(),
				...getVolumeTracker().getWindowUsage(),
			},
			newsMonitorLlm,
			llmAlertEnrichment,
			cloudflareAig: cloudflareAigDependencyStatus({
				enabled: isEnabled(process.env.ENABLE_CLOUDFLARE_AIG),
				configured:
					hasValue(process.env.CF_AIG_TOKEN)
					&& hasValue(process.env.CF_AIG_BASE_URL)
					&& hasValue(process.env.CF_AIG_MODEL || DEFAULT_CF_AIG_MODEL),
			}),
			newsMonitorDedup,
			...(newsMonitorCache ? { newsMonitorCache } : {}),
			idempotencyStorage: idempotencyStorageService.getStorageStatus(),
			firebaseRemoteConfig: remoteConfigStatus,
			chatPreferences: chatPreferenceService.getStatus(),
			scannerPresetStorage: scannerPresetService.getStorageStatus(),
			presetBoundDestinations: {
				enabled: true,
				configured: true,
				ready: true,
				status: 'ready',
				channels: ['telegram', 'whatsapp', 'discord'],
				maxDestinationsPerChannel: MAX_DESTINATIONS_PER_CHANNEL,
			},
			alertSubscribers: alertSubscriberService.getStorageStatus(),
			newsAnalysisStorage: newsAnalysisStorageService.getStorageStatus(),
			scannerPresetScheduler: {
				...scannerPresetSchedulerStatus,
				heartbeat: scannerPresetSchedulerHeartbeat,
			},
			chatEnrollments: chatEnrollmentsService.getStorageStatus(),
			userPriceAlertWorker: userPriceAlertService.getStatus(),
			utBotAlertWorker: utBotAlertService.getStatus(),
			watchlistFeed: watchlistFeedService.getStatus(),
			newsMonitorScheduler: newsMonitorSchedulerService.getStatus(),
			chatSubscriptionWorker: chatSubscriptionSchedulerService.getStatus(),
			alertScheduler: alertSchedulerService.getStatus(),
			dailyDigest: dailyDigestService.getStatus(),
			equityMarketData: equityMarketDataStatus,
			signalOutcomeWorker: {
				...signalOutcomeWorkerDependency,
				breakdownBucketCap: signalOutcomeWorkerStatus.breakdownBucketCap,
				lastBreakdownBucketCount: signalOutcomeWorkerStatus.lastBreakdownBucketCount,
				lastBreakdownTruncated: signalOutcomeWorkerStatus.lastBreakdownTruncated,
				breakdownTruncationCount: signalOutcomeWorkerStatus.breakdownTruncationCount,
				entryPriceSources: signalOutcomeWorkerStatus.entryPriceSources,
				role: signalOutcomeWorkerStatus.role,
				running: signalOutcomeWorkerStatus.running,
				shutdownRequested: signalOutcomeWorkerStatus.shutdownRequested,
				intervalMs: signalOutcomeWorkerStatus.intervalMs,
				batchLimit: signalOutcomeWorkerStatus.batchLimit,
				maxDurationMs: signalOutcomeWorkerStatus.maxDurationMs,
				isEvaluating: signalOutcomeWorkerStatus.isEvaluating,
				lastRunAt: signalOutcomeWorkerStatus.lastRunAt,
				lastRunDurationMs: signalOutcomeWorkerStatus.lastRunDurationMs,
				lastRunScannedCount: signalOutcomeWorkerStatus.lastRunScannedCount,
				lastRunEvaluatedCount: signalOutcomeWorkerStatus.lastRunEvaluatedCount,
				lastRunPendingCount: signalOutcomeWorkerStatus.lastRunPendingCount,
				lastRunErrorCount: signalOutcomeWorkerStatus.lastRunErrorCount,
				leaseMs: signalOutcomeWorkerStatus.leaseMs,
				lastRunLeaseHeld: signalOutcomeWorkerStatus.lastRunLeaseHeld,
				leaseHeldSkipCount: signalOutcomeWorkerStatus.leaseHeldSkipCount,
				heartbeat: signalOutcomeHeartbeat,
			},
			notificationRedrive: notificationRedriveService.getStatus({ skipTelemetrySync }),
			snooze: snoozeService.getStatus(),
			alertSignalRepeatSuppression: {
				enabled: signalRepeatCooldown.isEnabled(),
				...signalRepeatCooldown.getStats(),
			},
			narrativeClustering: {
				enabled: runtimeConfig.ENABLE_NEWS_NARRATIVE_CLUSTERING === true,
				windowMs: runtimeConfig.NEWS_NARRATIVE_CLUSTER_WINDOW_MS,
			},
			globalAlertBudget: globalAlertBudget.getStatus(),
			telegramAdminPaging: adminPagingDeduplicator.getStatus(),
			priceQuoteCache: priceQuoteCache.getStatus(),
			symbolAliasResolver: {
				enabled: aliasResolver.isEnabled(),
				totalEntries: aliasResolver.listAliases().length,
			},
			outcomeInformedDelivery: {
				enabled: outcomeAnnotationService.isEnabled(),
				suppressionEnabled: outcomeAnnotationService.isSuppressionEnabled(),
				...outcomeAnnotationService.getStats(),
			},
			alertCrossTimeframeSuppression: {
				enabled: crossTimeframeCooldown.isEnabled(),
				...crossTimeframeCooldown.getStats(),
			},
			alertBurstAggregation: {
				enabled: burstAggregator.isEnabled(),
				...burstAggregator.getStats(),
			},
			alertModeration: {
				enabled: alertModeration.isEnabled(),
				...alertModeration.getStats(),
			},
			alertFlipGuard: {
				enabled: signalFlipGuard.isEnabled(),
				...signalFlipGuard.getStats(),
			},
			alertFeedback: alertFeedbackStorageService.getStatus(),
			jobExecutionQueue: jobExecutionQueueStatus,
			httpCache: conditionalGet.snapshotStats(),
			demo: getDemoStatus(),
			binanceTrading: {
				enabled: binanceTradingStatus.enabled,
				configured: binanceTradingStatus.configured,
				ready: binanceTradingStatus.ready,
				status: binanceTradingStatus.status,
				environment: binanceTradingStatus.environment,
				allowedSymbols: binanceTradingStatus.allowedSymbols,
				supportedOrderTypes: binanceTradingStatus.supportedOrderTypes,
				maxNotionalConfigured: binanceTradingStatus.maxNotionalConfigured,
				paused: binanceTradingStatus.paused,
				pausedBy: binanceTradingStatus.pausedBy,
				pausedAt: binanceTradingStatus.pausedAt,
				pausedReason: binanceTradingStatus.pausedReason,
				lastChangedAt: binanceTradingStatus.lastChangedAt,
				lastChangedBy: binanceTradingStatus.lastChangedBy,
				lastAction: binanceTradingStatus.lastAction,
				controlStorage: binanceTradingStatus.controlStorage,
				unavailable: binanceTradingStatus.unavailable,
				blocked: binanceTradingStatus.blocked,
				ambiguousCount: autoTradeReservationService.getAmbiguousCount(),
				ambiguousReservationsCount: autoTradeReservationService.getAmbiguousCount(),
			},
			portfolioAnalytics: {
				enabled: portfolioAnalyticsService.isEnabled(),
				ready: portfolioAnalyticsService.isEnabled() && firestore.configured,
				status: portfolioAnalyticsService.isEnabled()
					? (firestore.configured ? 'ready' : 'storage_unavailable')
					: 'disabled',
				storage: firestore.configured ? 'firestore' : 'memory',
				alertStorageEnabled: firestore.enabled,
			},
			binanceMargin: binanceMarginStatus || {
				enabled: false,
				mode: 'simulator',
				supportedModes: ['simulator'],
				noLiveFallback: true,
				scope: 'isolated',
				allowedSymbols: [],
				maxNotional: '10000',
				minMarginRatio: '1.5',
				status: 'disabled',
				state: 'idle',
				loanRef: null,
				flat: false,
				complete: false,
				residualDebt: '0',
				paused: false,
				blocked: true,
				lastErrorCategory: 'NONE',
				borrowAttempts: 0,
				borrowSuccesses: 0,
				sellAttempts: 0,
				sellSuccesses: 0,
				buybackAttempts: 0,
				buybackSuccesses: 0,
				repayAttempts: 0,
				repaySuccesses: 0,
				partialFills: 0,
				duplicateLoanRequests: 0,
				reconciliations: 0,
				retriesBlocked: 0,
				failures: 0,
			},
			startupJitter: (() => {
				const global = resolveStartupJitterMs({
					globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
					globalRuntimeKey: 'WORKER_STARTUP_JITTER_MS',
				});
				return {
					global,
					signalOutcome: resolveStartupJitterMs({
						envVar: 'SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS',
						runtimeKey: 'SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS',
						globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
						globalRuntimeKey: 'WORKER_STARTUP_JITTER_MS',
					}),
					redrive: resolveStartupJitterMs({
						envVar: 'NOTIFICATION_REDRIVE_WORKER_STARTUP_JITTER_MS',
						runtimeKey: 'NOTIFICATION_REDRIVE_WORKER_STARTUP_JITTER_MS',
						globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
						globalRuntimeKey: 'WORKER_STARTUP_JITTER_MS',
					}),
					scannerPreset: resolveStartupJitterMs({
						envVar: 'SCANNER_PRESET_SCHEDULER_STARTUP_JITTER_MS',
						runtimeKey: 'SCANNER_PRESET_SCHEDULER_STARTUP_JITTER_MS',
						globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
						globalRuntimeKey: 'WORKER_STARTUP_JITTER_MS',
					}),
					remoteConfig: resolveStartupJitterMs({
						envVar: 'REMOTE_CONFIG_REFRESH_JITTER_MS',
						runtimeKey: 'REMOTE_CONFIG_REFRESH_JITTER_MS',
						globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
						globalRuntimeKey: 'WORKER_STARTUP_JITTER_MS',
					}),
				};
			})(),
			binanceOrderAudit: binanceOrderAuditService.getStatus(),
			environmentBanner: getEnvironmentBannerPayload(env),
			tradeLedger: tradeLedgerService.getStatus(),
			symbolAnalysisStorage: symbolAnalysisStorageService.getStatus(),
			testAlert: {
				enabled: isTestAlertEnabled(),
				lastRunAt: getTestAlertLastRunAt(),
				lastRunStatus: getTestAlertLastRunStatus(),
				rateLimitState: getTestAlertRateLimitState(),
			},
			tokenCostBudget: tokenCostBudgetService.getBudgetStatus(),
			costEstimation: costEstimationService.getStatus(),
			selfTest: getSelfTestService().getStatus(),
			telegramCommandAuth: telegramCommandAuth.getStatus(),
			adminAuth: adminAuthStatus,
			marketCalendar: {
				enabled: isMarketCalendarGatingEnabled(env),
				gatesDelivery: isMarketCalendarGatingEnabled(env),
				dataset: getMarketCalendarMetadata(),
			},
		},
		trading: {
			autoTrade: {
				enabled: isAutoTradeEnabled(),
				dryRun: getAutoTradeConfig().dryRun,
				riskGuards: portfolioRiskGuardService.getStatus(),
			},
		},
	};
}

async function getApiStatus(req, res) {
	try {
		await promptDriftService.refresh();
		if (
			notificationRedriveService.isEnabled()
			&& notificationRedriveService.getWorkerRole() !== 'disabled'
			&& notificationRedriveService.hasDurableStore()
		) {
			await notificationRedriveService.syncWorkerTelemetry();
		}
		if (typeof tokenCostBudgetService?.syncSharedSpendThrottled === 'function') {
			try {
				await tokenCostBudgetService.syncSharedSpendThrottled();
			} catch (_) {
				// Fail-open for status endpoint
			}
		}
		// Prove scanner-preset durability with the bounded read that `/api/status` is
		// asserting, instead of reporting credential shape as readiness (#1342). Fail-open
		// and never blocks the response.
		try {
			await scannerPresetService.probeStorageReadiness();
		} catch (_) {
			// Fail-open for status endpoint
		}
		if (typeof binanceOrderService?.getPauseState === 'function') {
			try {
				await binanceOrderService.getPauseState();
			} catch (_) {
				// Fail-open for status endpoint
			}
		}
		if (typeof portfolioRiskGuardService?.refreshStatus === 'function') {
			try {
				await portfolioRiskGuardService.refreshStatus({
					environment: binanceOrderService?.getStatus?.()?.environment || 'testnet',
				});
			} catch (_) {
				// Fail-open for status endpoint
			}
		}
		if (typeof syncNewsMonitorPauseState === 'function') {
			try {
				await syncNewsMonitorPauseState();
			} catch (_) {
				// Fail-open for status endpoint
			}
		}
		try {
			await workerHeartbeatMonitor.getSignalOutcomeStatus();
		} catch (_) {
			// Fail-open for status endpoint
		}
		try {
			await workerHeartbeatMonitor.getScannerPresetSchedulerStatus();
		} catch (_) {
			// Fail-open for status endpoint
		}
		if (typeof jobBacklogService?.syncSharedState === 'function') {
			try {
				await jobBacklogService.syncSharedState();
			} catch (_) {
				// Fail-open for status endpoint
			}
		}
		return res.status(200).json(getStatus({ skipTelemetrySync: true }));
	} catch (error) {
		console.error('[StatusController] getStatus failed:', error);
		return sendErrorFrom(res, 500, { error: error.message, code: 'INTERNAL_ERROR' });
	}
}

module.exports = {
	getApiStatus,
	getStatus,
};
