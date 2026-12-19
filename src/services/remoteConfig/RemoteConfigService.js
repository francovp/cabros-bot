'use strict';

const admin = require('firebase-admin');
const { isFirestoreConfigured } = require('../storage/firestoreConfig');
const alertStorageService = require('../storage/AlertStorageService');
const sentryService = require('../monitoring/SentryService');
const { parseEntryPriceSources } = require('../../lib/signalOutcomeEntryPriceSources');
const { createManagedInterval } = require('../../lib/backgroundTimerRegistry');
const {
	applyStartupJitter,
	getStartupJitterDelayMs,
	resolveStartupJitterMs,
} = require('../../lib/startupJitter');

const DEFAULT_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_LOAD_TIMEOUT_MS = 10 * 1000;
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;
const DEFAULT_ALERT_FAILURE_THRESHOLD = 3;
const DEFAULT_PAGE_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_LOAD_TIMEOUT_MS = 30 * 1000;
const MAX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ALERT_FAILURE_THRESHOLD = 100;
const MIN_PAGE_COOLDOWN_MS = 1000;
const MAX_PAGE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const PARAMETER_SCHEMA = Object.freeze({
	ENABLE_ALERT_COALESCE: { type: 'boolean', defaultValue: false },
	ALERT_COALESCE_WINDOW_MS: { type: 'number', defaultValue: 5000, integer: true, min: 1, max: 60000 },
	PROMPT_FALLBACK_ON_DRIFT: { type: 'boolean', defaultValue: false },
	NEWS_SYMBOLS_CRYPTO: { type: 'string', defaultValue: '', allowEmpty: true },
	NEWS_SYMBOLS_STOCKS: { type: 'string', defaultValue: '', allowEmpty: true },
	MARKET_SCANNER_DEFAULT_EXCHANGE: {
		type: 'string', defaultValue: 'BINANCE', validate: (value) => value.length > 0,
	},
	MARKET_SCANNER_TIMEOUT_MS: { type: 'number', defaultValue: 90000, integer: true, min: 1000, max: 120000 },
	NEWS_ALERT_THRESHOLD: { type: 'number', defaultValue: 0.7, min: 0, max: 1 },
	NEWS_TIMEOUT_MS: { type: 'number', defaultValue: 30000, integer: true, min: 1000, max: 120000 },
	NEWS_GEMINI_CONCURRENCY: { type: 'number', defaultValue: Infinity, integer: true, min: 1, max: 50 },
	NEWS_GEMINI_QUOTA_MAX_RETRIES: { type: 'number', defaultValue: 2, integer: true, min: 1, max: 5 },
	NEWS_GEMINI_QUOTA_RETRY_BASE_MS: { type: 'number', defaultValue: 1000, integer: true, min: 1, max: 60000 },
	NEWS_GEMINI_QUOTA_MAX_COOLDOWN_MS: { type: 'number', defaultValue: 1800000, integer: true, min: 1000, max: 86400000 },
	NEWS_MAX_ALERTS_PER_BATCH: { type: 'number', defaultValue: 10, integer: true, min: 1, max: 50 },
	NEWS_MAX_ALERTS_PER_WINDOW: { type: 'number', defaultValue: 20, integer: true, min: 1, max: 200 },
	NEWS_MAX_ALERTS_PER_WINDOW_MS: { type: 'number', defaultValue: 300000, integer: true, min: 1000, max: 3600000 },
	TRADINGVIEW_MCP_TIMEOUT_MS: { type: 'number', defaultValue: 12000, integer: true, min: 1000, max: 120000 },
	TRADINGVIEW_MCP_MAX_RETRIES: { type: 'number', defaultValue: 3, integer: true, min: 1, max: 5 },
	TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS: { type: 'number', defaultValue: 12000, integer: true, min: 1000, max: 120000 },
	TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD: { type: 'number', defaultValue: 5, integer: true, min: 1, max: 100 },
	TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS: { type: 'number', defaultValue: 600000, integer: true, min: 1000, max: 86400000 },
	TRADINGVIEW_MCP_PAGE_COOLDOWN_MS: { type: 'number', defaultValue: 3600000, integer: true, min: 1000, max: 86400000 },
	TRADINGVIEW_MCP_CACHE_TTL_MS: { type: 'number', defaultValue: 90000, integer: true, min: 10000, max: 600000 },
	CIRCUIT_BREAKER_THRESHOLD: { type: 'number', defaultValue: 5, integer: true, min: 1, max: 100 },
	CIRCUIT_BREAKER_COOLDOWN_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 86400000 },
	ENABLE_TRADINGVIEW_MCP_WARMUP: { type: 'boolean', defaultValue: true },
	TRADINGVIEW_MCP_WARMUP_INTERVAL_MS: { type: 'number', defaultValue: 600000, integer: true, min: 60000, max: 3600000 },
	TRADINGVIEW_MCP_WARMUP_TIMEOUT_MS: { type: 'number', defaultValue: 60000, integer: true, min: 5000, max: 120000 },
	ENABLE_MESSAGE_FOOTER_METADATA: { type: 'boolean', defaultValue: true },
	ENABLE_ENVIRONMENT_BANNER: { type: 'boolean', defaultValue: true },
	GROUNDING_MAX_SOURCES: { type: 'number', defaultValue: 3, integer: true, min: 1, max: 20 },
	GROUNDING_TIMEOUT_MS: { type: 'number', defaultValue: 30000, integer: true, min: 1, max: 120000 },
	GROUNDING_MAX_LENGTH: { type: 'number', defaultValue: 2000, integer: true, min: 1, max: 10000 },
	// Credentials (GEMINI_API_KEY and BRAVE_SEARCH_API_KEY), external endpoints,
	// and provider-routing controls remain environment-only.
	GEMINI_MODEL_NAME: {
		type: 'string',
		defaultValue: '',
		validate: (value) => value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value),
	},
	GEMINI_MODEL_NAME_FALLBACK: {
		type: 'string',
		defaultValue: 'gemini-2.5-flash-lite',
		validate: (value) => value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value),
	},
	GROUNDING_MODEL_NAME: {
		type: 'string',
		defaultValue: 'gemini-2.5-flash',
		validate: (value) => value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value),
	},
	ALERT_GROUNDING_COALESCE_MS: { type: 'number', defaultValue: 0, integer: true, min: 0, max: 60000 },
	// Opt-in secondary LLM alert enrichment toggle (GH-722).
	// Note: Sentry controls (ENABLE_SENTRY, SENTRY_DSN, SENTRY_TRACES_SAMPLE_RATE,
	// SENTRY_PROFILE_SESSION_SAMPLE_RATE) and ENABLE_CLOUDFLARE_AIG remain environment-only
	// because they are secrets, startup initialization gates, or provider-routing status flags.
	ENABLE_LLM_ALERT_ENRICHMENT: { type: 'boolean', defaultValue: false },
	NEWS_CACHE_TTL_HOURS: { type: 'number', defaultValue: 6, min: 0, max: 720 },
	NEWS_CACHE_MAX_ENTRIES: { type: 'number', defaultValue: 5000, integer: true, min: 1, max: 1000000 },
	NEWS_DELIVERY_LOCK_MAX_ENTRIES: { type: 'number', defaultValue: 1000, integer: true, min: 1, max: 100000 },
	URL_SHORTENER_CACHE_MAX_ENTRIES: { type: 'number', defaultValue: 1000, integer: true, min: 1, max: 100000 },
	URL_SHORTENER_SERVICE_FAILURES_MAX_ENTRIES: { type: 'number', defaultValue: 32, integer: true, min: 1, max: 1024 },
	BINANCE_FETCH_TIMEOUT_MS: { type: 'number', defaultValue: 5000, integer: true, min: 1, max: 60000 },
	// Strategy research (TradingView MCP backtest / compare / walk-forward).
	// Default false: these endpoints call paid upstream MCP tools.
	ENABLE_STRATEGY_RESEARCH: { type: 'boolean', defaultValue: false },
	STRATEGY_RESEARCH_CACHE_TTL_MS: { type: 'number', defaultValue: 300000, integer: true, min: 0, max: 86400000 },
	BINANCE_BALANCE_CACHE_MS: { type: 'number', defaultValue: 3000, integer: true, min: 1000, max: 60000 },
	TRADINGVIEW_MCP_DEFAULT_EXCHANGE: {
		type: 'string',
		defaultValue: 'BINANCE',
		validate: (value) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value),
	},
	TRADINGVIEW_MCP_DEFAULT_TIMEFRAME: {
		type: 'string',
		defaultValue: '1h',
		allowedValues: ['5m', '15m', '1h', '4h', '1D', '1W', '1M'],
	},
	EXPANDED_ANALYSIS_ALERT_TIMEOUT_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1, max: 120000 },
	EXPANDED_ANALYSIS_ALERT_CONCURRENCY: { type: 'number', defaultValue: 3, integer: true, min: 1, max: 10 },
	SYMBOL_ANALYSIS_MIN_RISK_REWARD_RATIO: { type: 'number', defaultValue: 1.5, min: 0.1, max: 10 },
	SCANNER_ATR_MULTIPLIER: { type: 'number', defaultValue: 2, min: 0.1, max: 10 },
	SCANNER_ACCOUNT_RISK_PCT: { type: 'number', defaultValue: 1, min: 0.01, max: 5 },
	DISCORD_MAX_RETRIES: { type: 'number', defaultValue: 2, integer: true, min: 0, max: 10 },
	DISCORD_FALLBACK_RETRY_DELAY_MS: { type: 'number', defaultValue: 500, integer: true, min: 1, max: 30000 },
	DISCORD_MAX_RETRY_DELAY_MS: { type: 'number', defaultValue: 5000, integer: true, min: 1, max: 60000 },
	DISCORD_MAX_TOTAL_RETRY_WAIT_MS: { type: 'number', defaultValue: 10000, integer: true, min: 1, max: 120000 },
	WEBHOOK_IDEMPOTENCY_TTL_MS: { type: 'number', defaultValue: 300000, integer: true, min: 1, max: 86400000 },
	JOB_CALLBACK_RETRY_DELAY_MS: { type: 'number', defaultValue: 1000, integer: true, min: 1, max: 60000 },
	JOB_POLL_INTERVAL_MS: { type: 'number', defaultValue: 15000, integer: true, min: 1000, max: 300000 },
	JOB_QUEUE_ATTEMPTS: { type: 'number', defaultValue: 5, integer: true, min: 1, max: 50 },
	JOB_QUEUE_BACKOFF_MS: { type: 'number', defaultValue: 30000, integer: true, min: 1000, max: 300000 },
	JOB_QUEUE_CONCURRENCY: { type: 'number', defaultValue: 1, integer: true, min: 1, max: 100 },
	JOB_QUEUE_CLAIM_LEASE_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 300000 },
	JOB_QUEUE_CONNECT_TIMEOUT_MS: { type: 'number', defaultValue: 5000, integer: true, min: 1000, max: 60000 },
	JOB_QUEUE_PROBE_TIMEOUT_MS: { type: 'number', defaultValue: 5000, integer: true, min: 1000, max: 120000 },
	SIGNAL_OUTCOME_EVALUATION_BATCH_LIMIT: { type: 'number', defaultValue: 50, integer: true, min: 1, max: 500 },
	SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS: { type: 'number', defaultValue: 30000, integer: true, min: 1, max: 300000 },
	SIGNAL_OUTCOME_WINDOWS: { type: 'string', defaultValue: '1h,4h,1D,1W' },
	SIGNAL_OUTCOME_WINDOW_LABELS: { type: 'string', defaultValue: '' },
	SIGNAL_OUTCOME_MAX_RETRY_ATTEMPTS: { type: 'number', defaultValue: 3, integer: true, min: 1, max: 20 },
	SIGNAL_OUTCOME_MAX_RETRY_AGE_MS: { type: 'number', defaultValue: 604800000, integer: true, min: 60000, max: 2592000000 },
	SIGNAL_OUTCOME_RETENTION_DAYS: { type: 'number', defaultValue: 365, integer: true, min: 1, max: 3650 },
	SIGNAL_OUTCOME_ROLLUP_ENABLED: { type: 'boolean', defaultValue: true },
	SIGNAL_OUTCOME_ROLLUP_TTL_DAYS: { type: 'number', defaultValue: 180, integer: true, min: 30, max: 365 },
	SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES: {
		type: 'string',
		defaultValue: '',
		validate: (value) => {
			try {
				parseEntryPriceSources(value);
				return true;
			} catch (error) {
				return false;
			}
		},
	},
	EQUITY_MARKET_DATA_RPM: { type: 'number', defaultValue: 8, integer: true, min: 0, max: 1200 },
	NOTIFICATION_REDRIVE_INTERVAL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 3600000 },
	NOTIFICATION_REDRIVE_BATCH_LIMIT: { type: 'number', defaultValue: 50, integer: true, min: 1, max: 500 },
	NOTIFICATION_REDRIVE_MAX_ATTEMPTS: { type: 'number', defaultValue: 5, integer: true, min: 1, max: 20 },
	NOTIFICATION_REDRIVE_MAX_AGE_MS: { type: 'number', defaultValue: 3600000, integer: true, min: 60000, max: 86400000 },
	SCANNER_PRESET_SCHEDULER_INTERVAL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 3600000 },
	SCANNER_PRESET_SCHEDULER_BATCH_LIMIT: { type: 'number', defaultValue: 50, integer: true, min: 1, max: 500 },
	SCANNER_PRESET_SCHEDULER_LEASE_MS: { type: 'number', defaultValue: 120000, integer: true, min: 10000, max: 600000 },
	NEWS_MONITOR_SCHEDULER_INTERVAL_MS: { type: 'number', defaultValue: 300000, integer: true, min: 10000, max: 3600000 },
	NEWS_MONITOR_SCHEDULER_BATCH_LIMIT: { type: 'number', defaultValue: 50, integer: true, min: 1, max: 500 },
	ALERT_SCHEDULER_INTERVAL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 3600000 },
	ALERT_SCHEDULER_BATCH_LIMIT: { type: 'number', defaultValue: 10, integer: true, min: 1, max: 100 },
	CHAT_SUBSCRIPTION_SCHEDULER_INTERVAL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 3600000 },
	CHAT_SUBSCRIPTION_SCHEDULER_BATCH_LIMIT: { type: 'number', defaultValue: 25, integer: true, min: 1, max: 100 },
	CHAT_SUBSCRIPTION_SCHEDULER_LEASE_MS: { type: 'number', defaultValue: 120000, integer: true, min: 10000, max: 600000 },
	ENABLE_GEMINI_GROUNDING: { type: 'boolean', defaultValue: false },
	ENABLE_TRADINGVIEW_MCP_ENRICHMENT: { type: 'boolean', defaultValue: false },
	ENABLE_TRADINGVIEW_MCP_CACHE: { type: 'boolean', defaultValue: false },
	MARKET_ANALYSIS_PROVIDER: { type: 'string', defaultValue: 'auto', allowedValues: ['auto', 'native', 'mcp'] },
	ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION: { type: 'boolean', defaultValue: false },
	ENABLE_MARKET_SCANNER: { type: 'boolean', defaultValue: false },
	ENABLE_NEWS_MONITOR_PERSISTENT_DEDUP: { type: 'boolean', defaultValue: false },
	ZERO_CHANNEL_ALERT_COOLDOWN_MS: { type: 'number', defaultValue: 300000, integer: true, min: 1000, max: 86400000 },
	ADMIN_PAGE_DEDUP_TTL_MS: { type: 'number', defaultValue: 300000, integer: true, min: 0, max: 86400000 },
	ENABLE_API_ONLY_MODE: { type: 'boolean', defaultValue: false },
	ENABLE_ALERT_HTF_RENDER: { type: 'boolean', defaultValue: true },
	ENABLE_SIGNAL_CLASS_MARKER: { type: 'boolean', defaultValue: true },
	ENABLE_CHART_ATTACHMENTS: { type: 'boolean', defaultValue: false },
	CHART_RENDER_TIMEOUT_MS: { type: 'number', defaultValue: 5000, integer: true, min: 100, max: 60000 },
	CHART_CACHE_TTL_SECONDS: { type: 'number', defaultValue: 300, integer: true, min: 0, max: 86400 },
	ENABLE_EQUITY_SESSION_TAG: { type: 'boolean', defaultValue: true },
	ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION: { type: 'boolean', defaultValue: false },
	ALERT_SIGNAL_COOLDOWN_BARS: { type: 'number', defaultValue: 1, integer: true, min: 1, max: 10 },
	ENABLE_NEWS_NARRATIVE_CLUSTERING: { type: 'boolean', defaultValue: false },
	NEWS_NARRATIVE_CLUSTER_WINDOW_MS: { type: 'number', defaultValue: 600000, integer: true, min: 60000, max: 3600000 },
	ENABLE_HTTP_CONDITIONAL_GET: { type: 'boolean', defaultValue: true },
	LLM_GLOBAL_MAX_CONCURRENT: { type: 'number', defaultValue: Number.POSITIVE_INFINITY, integer: true, min: 1, max: 50 },
	LLM_GLOBAL_QUEUE_TIMEOUT_MS: { type: 'number', defaultValue: 0, integer: true, min: 0, max: 30000 },
	GLOBAL_ALERT_BUDGET_PER_24H: { type: 'number', defaultValue: 500, integer: true, min: 0, max: 1000000 },
	PRICE_CACHE_TTL_MS_CRYPTO: { type: 'number', defaultValue: 15000, integer: true, min: 1000, max: 600000 },
	PRICE_CACHE_TTL_MS_EQUITY: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 600000 },
	PRICE_CACHE_MAX_ENTRIES_PER_BUCKET: { type: 'number', defaultValue: 256, integer: true, min: 1, max: 10000 },
	ENABLE_MIN_ALERT_CONTEXT: { type: 'boolean', defaultValue: false },
	MIN_ALERT_PROVISIONAL_STOP_PERCENT: { type: 'number', defaultValue: 2.5, min: 0.1, max: 20 },
	MIN_ALERT_PROVISIONAL_TARGET_PERCENT: { type: 'number', defaultValue: 5.0, min: 0.1, max: 40 },
	WORKER_STARTUP_JITTER_MS: { type: 'number', defaultValue: 5000, integer: true, min: 0, max: 30000 },
	SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS: { type: 'number', defaultValue: 5000, integer: true, min: 0, max: 30000 },
	NOTIFICATION_REDRIVE_WORKER_STARTUP_JITTER_MS: { type: 'number', defaultValue: 5000, integer: true, min: 0, max: 30000 },
	SCANNER_PRESET_SCHEDULER_STARTUP_JITTER_MS: { type: 'number', defaultValue: 5000, integer: true, min: 0, max: 30000 },
	REMOTE_CONFIG_REFRESH_JITTER_MS: { type: 'number', defaultValue: 5000, integer: true, min: 0, max: 30000 },
	ENABLE_ALERT_DECISION_AUDIT: { type: 'boolean', defaultValue: false },
	ENABLE_OUTCOME_INFORMED_DELIVERY: { type: 'boolean', defaultValue: false },
	ENABLE_OUTCOME_SUPPRESSION: { type: 'boolean', defaultValue: false },
	OUTCOME_SUPPRESSION_MIN_SAMPLE: { type: 'number', defaultValue: 10, integer: true, min: 1, max: 100 },
	OUTCOME_SUPPRESSION_MAX_EXPECTANCY_R: { type: 'number', defaultValue: -0.25, min: -10, max: 0 },
	// Non-secret runtime kill-switch for the outcomes leaderboard (/api/outcomes/leaderboard + /top).
	// Still requires ENABLE_SIGNAL_OUTCOME_TRACKING=true on the deployment.
	ENABLE_OUTCOMES_LEADERBOARD: { type: 'boolean', defaultValue: true },
	OUTCOME_ANNOTATION_LOOKBACK_DAYS: { type: 'number', defaultValue: 30, integer: true, min: 1, max: 365 },
	OUTCOME_ANNOTATION_MIN_SAMPLE: { type: 'number', defaultValue: 5, integer: true, min: 1, max: 100 },
	OUTCOME_ANNOTATION_TIMEOUT_MS: { type: 'number', defaultValue: 2000, integer: true, min: 50, max: 10000 },
	ENABLE_ALERT_CROSS_TF_SUPPRESSION: { type: 'boolean', defaultValue: false },
	ALERT_CROSS_TF_WINDOW_MS: { type: 'number', defaultValue: 60000, integer: true, min: 0, max: 600000 },
	ENABLE_ALERT_SYNTH_BURST_AGGREGATION: { type: 'boolean', defaultValue: false },
	ALERT_BURST_WINDOW_MS: { type: 'number', defaultValue: 3000, integer: true, min: 1000, max: 15000 },
	ALERT_BURST_MIN_SIGNALS: { type: 'number', defaultValue: 3, integer: true, min: 2, max: 20 },
	JOB_BACKLOG_ALERT_THRESHOLD_MS: { type: 'number', defaultValue: 900000, integer: true, min: 1000, max: 86400000 },
	JOB_BACKLOG_PAGE_COOLDOWN_MS: { type: 'number', defaultValue: 900000, integer: true, min: 1000, max: 86400000 },
	JOB_BACKLOG_PROBE_INTERVAL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 3600000 },
	ENABLE_USER_PRICE_ALERTS: { type: 'boolean', defaultValue: false },
	USER_PRICE_ALERT_EVALUATION_INTERVAL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 3600000 },
	USER_PRICE_ALERT_EVALUATION_BATCH_LIMIT: { type: 'number', defaultValue: 50, integer: true, min: 1, max: 500 },
	USER_PRICE_ALERT_MAX_PER_CHAT: { type: 'number', defaultValue: 20, integer: true, min: 1, max: 100 },
	ENABLE_WATCHLIST_FEED: { type: 'boolean', defaultValue: false },
	WATCHLIST_FEED_RETENTION_DAYS: { type: 'number', defaultValue: 30, integer: true, min: 1, max: 365 },
	// WATCHLIST_FEED_API_KEY (secret) and WATCHLIST_FEED_SYMBOLS (access
	// scope) are environment-only credentials/security controls and stay
	// out of Remote Config (issue #1599).
	ENABLE_UT_BOT_ALERTS: { type: 'boolean', defaultValue: false },
	UT_BOT_SYMBOLS: { type: 'string', defaultValue: '', allowEmpty: true },
	UT_BOT_POLL_INTERVAL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 15000, max: 3600000 },
	UT_BOT_WARMUP_CANDLES: { type: 'number', defaultValue: 200, integer: true, min: 12, max: 1000 },
	REQUEST_TIMEOUT_MS: { type: 'number', defaultValue: 30000, integer: true, min: 1000, max: 120000 },
	ENABLE_BINANCE_ORDER_AUDIT: { type: 'boolean', defaultValue: false },
	BINANCE_ORDER_AUDIT_RETENTION_DAYS: { type: 'number', defaultValue: 30, integer: true, min: 1, max: 365 },
	TRADE_LEDGER_MAX_SCAN: { type: 'number', defaultValue: 5000, integer: true, min: 1, max: 20000 },
	// ENABLE_TRADE_LEDGER excluded: environment-only gate controlling durable persistence.
	// ENABLE_SYMBOL_ANALYSIS_STORAGE, SYMBOL_ANALYSIS_RETENTION_DAYS excluded:
	// a process-startup gate that decides where a collection lives and its TTL
	// horizon are deployment-controlled, matching ENABLE_FIRESTORE_IDEMPOTENCY,
	// ENABLE_FIRESTORE_SCANNER_PRESETS and ENABLE_SIGNAL_OUTCOME_TRACKING. A
	// published template outranks render.yaml, so an allow-listed gate here
	// would silently override the blueprint's enablement (issue #1179).
	ENABLE_SYMBOL_ANALYSIS_MULTI_AGENT: { type: 'boolean', defaultValue: false },
	// ENABLE_FIRESTORE_NEWS_ANALYSIS excluded (issue #1180): it is a process-startup
	// gate that decides where the news_analysis collection lives, like every other
	// ENABLE_FIRESTORE_* storage gate. A published template parameter reports its
	// defaultValue with source `remote`, so leaving the gate here would let the
	// template silently override render.yaml and re-disable persistence the moment
	// a template load recovered. NEWS_ANALYSIS_RETENTION_DAYS stays eligible.
	NEWS_ANALYSIS_RETENTION_DAYS: { type: 'number', defaultValue: 30, integer: true, min: 1, max: 365 },
	ENABLE_FIRESTORE_CHAT_PREFERENCES: { type: 'boolean', defaultValue: false },
	CHAT_PREFERENCES_RETENTION_DAYS: { type: 'number', defaultValue: 90, integer: true, min: 1, max: 365 },
	CHAT_PREFERENCES_CACHE_TTL_MS: { type: 'number', defaultValue: 60000, integer: true, min: 1000, max: 3600000 },
	GENERIC_MESSAGE_MAX_LENGTH: { type: 'number', defaultValue: 4000, integer: true, min: 1, max: 20000 },
	// WHATSAPP_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANGUAGE, WHATSAPP_TEMPLATE_NAMESPACE excluded:
	// notification destinations — must remain deployment-controlled.
	WHATSAPP_TEMPLATE_PARAM_ORDER: { type: 'string', defaultValue: 'symbol,price,action,setup,timeframe,source' },
	WHATSAPP_COMMAND_POLL_INTERVAL_MS: { type: 'number', defaultValue: 3000, integer: true, min: 500, max: 60000 },
	// ENABLE_TEST_ALERT, TEST_ALERT_DAILY_LIMIT, PREMARKET_DAILY_LIMIT, ENABLE_ADMIN_SSE excluded:
	// route-enablement gates and abuse rate-limiting controls must remain deployment-controlled.
	ADMIN_SSE_MAX_CLIENT_CONNECTIONS: { type: 'number', defaultValue: 5, integer: true, min: 1, max: 20 },
	ADMIN_SSE_MAX_TOTAL_CONNECTIONS: { type: 'number', defaultValue: 100, integer: true, min: 10, max: 1000 },
	ADMIN_SSE_HEARTBEAT_MS: { type: 'number', defaultValue: 30000, integer: true, min: 5000, max: 120000 },
	ADMIN_SSE_DRAIN_TIMEOUT_MS: { type: 'number', defaultValue: 15000, integer: true, min: 1000, max: 60000 },
	ENABLE_TOKEN_COST_BUDGET: { type: 'boolean', defaultValue: false },
	TOKEN_COST_DAILY_BUDGET_USD: { type: 'number', defaultValue: 5.0, min: 0.01, max: 10000 },
	TOKEN_COST_WARN_THRESHOLD_PCT: { type: 'number', defaultValue: 80, integer: true, min: 1, max: 100 },
	ENABLE_MAINTENANCE_MODE: { type: 'boolean', defaultValue: false },
	// Opt-in opposite-signal flip guard. Both are non-secret runtime tuning
	// (issue #268 / CB-268), so they are Remote Config eligible.
	ENABLE_ALERT_FLIP_GUARD: { type: 'boolean', defaultValue: false },
	ALERT_FLIP_COOLDOWN_HOURS: { type: 'number', defaultValue: 24, integer: true, min: 1, max: 168 },
	// Issue #745 — pre-flight cost estimation. Non-secret runtime tuning; the
	// rate table is public pricing data and ships useInAppDefault in the
	// Firebase template so publishing preserves env/default fallbacks.
	ENABLE_DRY_RUN_COST: { type: 'boolean', defaultValue: true },
	COST_ESTIMATION_OUTPUT_TOKENS_NEWS: { type: 'number', defaultValue: 400, integer: true, min: 10, max: 8000 },
	COST_ESTIMATION_OUTPUT_TOKENS_ANALYSIS: { type: 'number', defaultValue: 800, integer: true, min: 10, max: 8000 },
	COST_ESTIMATION_OUTPUT_TOKENS_SCANNER: { type: 'number', defaultValue: 600, integer: true, min: 10, max: 8000 },
	COST_ESTIMATION_DAILY_QUOTA_TOKENS: { type: 'number', defaultValue: 1000000, integer: true, min: 1000, max: 100000000 },
	LLM_COST_RATES_JSON: {
		type: 'string',
		defaultValue: '',
		allowEmpty: true,
		validate: (value) => {
			if (value === '') {
				return true;
			}
			try {
				const parsed = JSON.parse(value);
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
					return false;
				}
				for (const rate of Object.values(parsed)) {
					if (!rate || typeof rate !== 'object') {
						return false;
					}
					const input = Number(rate.input);
					const output = Number(rate.output);
					if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0 || input > 1000 || output > 1000) {
						return false;
					}
				}
				return true;
			} catch (error) {
				return false;
			}
		},
	},
	// Issue #721 — Firestore storage gates. Each is resolved per call (the gate is
	// checked before the cached `db` handle), so a remote value flips it at runtime
	// rather than only at process start. Consumers must read `remote ?? env`, never
	// `env || remote`: `getRuntimeConfig()` always yields a boolean for these keys, so
	// the `||` form would let a `true` render.yaml pin mask a remote `false` and make
	// the flag impossible to turn off in production.
	//
	// These remain environment-only for *startup* control in one respect: a preview
	// deployment has ENABLE_FIREBASE_REMOTE_CONFIG=false, so it keeps the render.yaml
	// value and can never mutate the production collection through a remote toggle.
	ENABLE_FIRESTORE_ALERT_STORAGE: { type: 'boolean', defaultValue: false },
	ENABLE_FIRESTORE_ALERT_SUBSCRIBERS: { type: 'boolean', defaultValue: false },
	ENABLE_FIRESTORE_IDEMPOTENCY: { type: 'boolean', defaultValue: false },
	ENABLE_FIRESTORE_JOB_STORAGE: { type: 'boolean', defaultValue: false },
	ENABLE_FIRESTORE_SCANNER_PRESETS: { type: 'boolean', defaultValue: false },
});

let remoteOverrides = {};
let remoteLoadedAt = null;
let templateVersion = null;
let lastSuccessfulLoad = null;
let lastErrorCategory = null;
let refreshTimer = null;
let expirationTimer = null;
let refreshTimeout = null;
let refreshStartPending = false;
let refreshStartGeneration = 0;
let refreshStartAbortController = null;
let loadingPromise = null;
let consecutiveFailures = 0;
let lastFailureAlertSentAt = null;
let lastSentryAlertSentAt = null;
let hasActiveFailureAlert = false;
const changeListeners = new Set();

function addChangeListener(fn) {
	if (typeof fn === 'function') {
		changeListeners.add(fn);
	}
	return () => {
		changeListeners.delete(fn);
	};
}

function notifyChangeListeners(prevOverrides, nextOverrides, version) {
	for (const fn of changeListeners) {
		try {
			fn({ prevOverrides, nextOverrides, templateVersion: version });
		} catch (err) {
			console.warn('[RemoteConfigService] Change listener failed:', err?.message);
		}
	}
}

function clearExpirationTimer() {
	if (expirationTimer) {
		clearTimeout(expirationTimer);
		expirationTimer = null;
	}
}

function scheduleExpirationTimer(delayMs) {
	clearExpirationTimer();
	if (!isEnabled()) {
		return;
	}
	const timeout = typeof delayMs === 'number' ? delayMs : getMaxAgeMs();
	if (timeout <= 0) {
		applyRuntimeConfig();
		return;
	}
	expirationTimer = setTimeout(() => {
		expirationTimer = null;
		applyRuntimeConfig();
		maybeAlertStaleExpiration();
	}, timeout + 1);
	if (typeof expirationTimer.unref === 'function') {
		expirationTimer.unref();
	}
}

function isEnabled() {
	return process.env.ENABLE_FIREBASE_REMOTE_CONFIG === 'true';
}

function parseBoundedNumber(value, schema, fallback) {
	if (value === undefined || value === null || value === '') {
		return fallback;
	}

	const parsed = typeof value === 'number' ? value : Number(String(value).trim());
	if (!Number.isFinite(parsed) || (schema.integer && !Number.isSafeInteger(parsed))) {
		return fallback;
	}
	if (parsed < schema.min || parsed > schema.max) {
		return fallback;
	}
	return parsed;
}

function parseEnvironmentNumber(value, schema, fallback) {
	if (value === undefined || value === null || value === '') {
		return fallback;
	}

	const parsed = typeof value === 'number' ? value : Number(String(value).trim());
	if (!Number.isFinite(parsed) || (schema.integer && !Number.isSafeInteger(parsed)) || parsed < schema.min) {
		return fallback;
	}
	return parsed;
}

function parseBoolean(value, fallback) {
	if (value === undefined || value === null || value === '') {
		return fallback;
	}
	if (value === true || value === false) {
		return value;
	}
	if (value === 'true' || value === 'false') {
		return value === 'true';
	}
	return fallback;
}

function parseString(value, schema, fallback) {
	if (value === '' && schema.allowEmpty) {
		return '';
	}
	if (value === undefined || value === null || value === '') {
		return fallback;
	}
	const str = String(value).trim();
	if (Array.isArray(schema.allowedValues) && !schema.allowedValues.includes(str)) {
		return fallback;
	}
	if (typeof schema.validate === 'function' && !schema.validate(str)) {
		return fallback;
	}
	return str;
}

function parseValue(value, schema, fallback) {
	if (schema.type === 'boolean') {
		return parseBoolean(value, fallback);
	}
	if (schema.type === 'string' || schema.allowedValues) {
		return parseString(value, schema, fallback);
	}
	return parseBoundedNumber(value, schema, fallback);
}

function getEnvironmentConfig() {
	const parseLegacyPositiveInteger = (value, fallback) => {
		const parsed = Number.parseInt(value, 10);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
	};

	const config = {};
	for (const [key, schema] of Object.entries(PARAMETER_SCHEMA)) {
		if (key === 'NEWS_ALERT_THRESHOLD') {
			config[key] = Number.parseFloat(process.env.NEWS_ALERT_THRESHOLD || 0.7);
		} else if (key === 'NEWS_TIMEOUT_MS') {
			config[key] = parseLegacyPositiveInteger(process.env.NEWS_TIMEOUT_MS, 30000);
		} else if (key === 'NEWS_GEMINI_CONCURRENCY') {
			config[key] = parseLegacyPositiveInteger(process.env.NEWS_GEMINI_CONCURRENCY, Infinity);
		} else if (key === 'NEWS_GEMINI_QUOTA_MAX_RETRIES') {
			config[key] = parseLegacyPositiveInteger(process.env.NEWS_GEMINI_QUOTA_MAX_RETRIES, 2);
		} else if (key === 'NEWS_GEMINI_QUOTA_RETRY_BASE_MS') {
			config[key] = parseLegacyPositiveInteger(process.env.NEWS_GEMINI_QUOTA_RETRY_BASE_MS, 1000);
		} else if (key === 'NEWS_GEMINI_QUOTA_MAX_COOLDOWN_MS') {
			config[key] = parseLegacyPositiveInteger(process.env.NEWS_GEMINI_QUOTA_MAX_COOLDOWN_MS, 1800000);
		} else if (key === 'WEBHOOK_IDEMPOTENCY_TTL_MS') {
			config[key] = parseEnvironmentNumber(process.env[key], schema, schema.defaultValue);
		} else if (key === 'EQUITY_MARKET_DATA_RPM') {
			const envVal = process.env.EQUITY_MARKET_DATA_RPM ?? process.env.TWELVE_DATA_RPM;
			config[key] = process.env.NODE_ENV === 'test' && envVal === undefined
				? 0
				: parseValue(envVal, schema, schema.defaultValue);
		} else {
			config[key] = parseValue(process.env[key], schema, schema.defaultValue);
		}
	}
	return config;
}

function buildDefaultConfig() {
	return Object.entries(PARAMETER_SCHEMA).reduce((config, [key, schema]) => {
		const value = process.env[key] === undefined
			? schema.defaultValue
			: parseValue(process.env[key], schema, schema.defaultValue);
		if (value !== Infinity) {
			config[key] = String(value);
		}
		return config;
	}, {});
}

function getLoaderOption(name, fallback, max, min = 1) {
	const raw = process.env[name];
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < min) {
		return fallback;
	}
	return Math.min(parsed, max);
}

function getRefreshIntervalMs() {
	return getLoaderOption('FIREBASE_REMOTE_CONFIG_REFRESH_INTERVAL_MS', DEFAULT_REFRESH_INTERVAL_MS, MAX_REFRESH_INTERVAL_MS);
}

function getLoadTimeoutMs() {
	return getLoaderOption('FIREBASE_REMOTE_CONFIG_LOAD_TIMEOUT_MS', DEFAULT_LOAD_TIMEOUT_MS, MAX_LOAD_TIMEOUT_MS);
}

function getMaxAgeMs() {
	return getLoaderOption('FIREBASE_REMOTE_CONFIG_MAX_AGE_MS', DEFAULT_MAX_AGE_MS, MAX_MAX_AGE_MS);
}

function getAlertFailureThreshold() {
	return getLoaderOption(
		'FIREBASE_REMOTE_CONFIG_ALERT_FAILURE_THRESHOLD',
		DEFAULT_ALERT_FAILURE_THRESHOLD,
		MAX_ALERT_FAILURE_THRESHOLD,
	);
}

function getPageCooldownMs() {
	return getLoaderOption(
		'FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS',
		DEFAULT_PAGE_COOLDOWN_MS,
		MAX_PAGE_COOLDOWN_MS,
		MIN_PAGE_COOLDOWN_MS,
	);
}

function hasPublishedTemplate() {
	return typeof lastSuccessfulLoad === 'string' && lastSuccessfulLoad.length > 0;
}

function dispatchOperatorPage(payload) {
	try {
		// Lazy-require to avoid circular startup dependency with NotificationManager/alert.js.
		const bootstrap = require('../notification/NotificationManagerBootstrap');
		const manager = typeof bootstrap?.getInitialized === 'function' ? bootstrap.getInitialized() : null;
		if (!manager || typeof manager.sendAdminPage !== 'function') {
			console.warn('[RemoteConfigService] NotificationManager not initialized; deferring operator page');
			return false;
		}
		void Promise.resolve(manager.sendAdminPage(payload)).catch((err) => {
			console.warn('[RemoteConfigService] Operator page dispatch failed:', err?.message);
		});
		return true;
	} catch (err) {
		console.warn('[RemoteConfigService] Operator page setup failed:', err?.message);
		return false;
	}
}

function reportExternalFailure({ category, attemptCount, message, extra }) {
	try {
		if (typeof sentryService?.captureExternalFailure === 'function') {
			sentryService.captureExternalFailure({
				channel: 'remote-config',
				feature: 'firebase-remote-config',
				external: {
					provider: 'firebase-remote-config',
					attemptCount,
					durationMs: 0,
					lastErrorCode: category,
					lastErrorMessage: message,
				},
				extra,
			});
		}
	} catch (err) {
		console.warn('[RemoteConfigService] Sentry failure capture failed:', err?.message);
	}
}

function maybeAlertDegraded({ pageType, category, sentryMessage, messageLines, maxAgeMs = getMaxAgeMs() }) {
	const now = Date.now();
	const cooldownMs = getPageCooldownMs();

	if (lastSentryAlertSentAt === null || (now - lastSentryAlertSentAt) >= cooldownMs) {
		lastSentryAlertSentAt = now;
		reportExternalFailure({
			category,
			attemptCount: Math.max(1, consecutiveFailures),
			message: sentryMessage,
			extra: {
				consecutiveFailures,
				lastErrorCategory: category,
				templatePublished: hasPublishedTemplate(),
				lastSuccessfulLoad,
				maxAgeMs,
			},
		});
	}

	if (lastFailureAlertSentAt !== null && (now - lastFailureAlertSentAt) < cooldownMs) {
		return;
	}
	const dispatched = dispatchOperatorPage({
		pageType,
		dedupChecked: true,
		message: messageLines.join('\n'),
	});
	if (dispatched) {
		lastFailureAlertSentAt = now;
		hasActiveFailureAlert = true;
	}
}

function maybeAlertFailure() {
	if (consecutiveFailures < getAlertFailureThreshold()) {
		return;
	}
	const category = lastErrorCategory || 'load_failed';
	maybeAlertDegraded({
		pageType: 'remote-config-degraded',
		category,
		sentryMessage: `Remote Config load failed ${consecutiveFailures} consecutive time(s) (${category})`,
		messageLines: [
			'⚠️ Firebase Remote Config Load Alert',
			`Consecutive failures: ${consecutiveFailures}`,
			`Error category: ${category}`,
			`Last successful load: ${lastSuccessfulLoad || 'never'}`,
			'Failing open to environment/default configuration; remote overrides are inactive.',
		],
	});
}

function maybeAlertStaleExpiration() {
	if (!isEnabled()) {
		return;
	}
	const maxAgeMs = getMaxAgeMs();
	console.warn('[RemoteConfigService] Cached Remote Config template expired; falling back to environment configuration');
	maybeAlertDegraded({
		pageType: 'remote-config-stale',
		category: 'stale',
		maxAgeMs,
		sentryMessage: `Cached Remote Config template expired past maxAgeMs (${maxAgeMs}ms)`,
		messageLines: [
			'⚠️ Firebase Remote Config Stale Cache Alert',
			`Cached template expired after maxAgeMs (${maxAgeMs}ms) without a successful refresh.`,
			`Last successful load: ${lastSuccessfulLoad || 'unknown'}`,
			`Consecutive failures: ${consecutiveFailures}`,
			'Failing open to environment/default configuration; remote overrides are inactive.',
		],
	});
}

function maybeAlertRecovery() {
	lastSentryAlertSentAt = null;
	if (!hasActiveFailureAlert) {
		return;
	}
	hasActiveFailureAlert = false;
	lastFailureAlertSentAt = null;
	dispatchOperatorPage({
		pageType: 'remote-config-recovered',
		dedupChecked: true,
		message: [
			'✅ Firebase Remote Config Recovered',
			`Template loaded successfully (version: ${templateVersion || 'unknown'}).`,
			`Source: ${getSource()}`,
		].join('\n'),
	});
}

function hasFreshRemoteConfig() {
	return remoteLoadedAt !== null && Date.now() - remoteLoadedAt <= getMaxAgeMs();
}

function getRuntimeConfig() {
	const config = getEnvironmentConfig();
	if (isEnabled() && hasFreshRemoteConfig()) {
		Object.assign(config, remoteOverrides);
	}
	return config;
}

/**
 * Apply runtime config to consumers that need it (e.g. LlmConcurrencyGate).
 * Called after environment and remote config are reconciled.
 */
function applyRuntimeConfig() {
	try {
		// Lazy-require to avoid pulling the gate into remote-config tests.
		const llmConcurrencyGate = require('../llm/LlmConcurrencyGate');
		const config = getRuntimeConfig();
		llmConcurrencyGate.configure({
			maxConcurrent: config.LLM_GLOBAL_MAX_CONCURRENT,
			queueTimeoutMs: config.LLM_GLOBAL_QUEUE_TIMEOUT_MS,
		});
	} catch (error) {
		console.warn('[remoteConfig] failed to apply runtime config:', error.message);
	}
}

/**
 * Return the *published remote* value for `key`, or `undefined` when Remote
 * Config has not supplied one.
 *
 * `getRuntimeConfig()` cannot answer this question: it always returns a value for
 * every schema key, environment-derived when the gate is off, so a consumer
 * reading it cannot tell "Remote Config said false" apart from "the environment
 * says false". Gating behaviour on that ambiguity is how a deployment-level
 * `false` silently overrode a published `true`.
 *
 * Consumers that need `remote ?? env` semantics must use this instead. A returned
 * `undefined` is not evidence about the gate, so it must fall through to the
 * environment rather than being coerced to `false`.
 *
 * @param {string} key
 * @returns {boolean|number|string|undefined}
 */
function getRemoteOverride(key) {
	if (!isEnabled() || !hasFreshRemoteConfig()) {
		return undefined;
	}
	if (!Object.prototype.hasOwnProperty.call(PARAMETER_SCHEMA, key)) {
		return undefined;
	}
	return remoteOverrides[key];
}

function getSource() {
	if (!isEnabled()) {
		return 'disabled';
	}
	if (hasFreshRemoteConfig() && Object.keys(remoteOverrides).length > 0) {
		return 'remote';
	}
	return Object.keys(process.env).some(key => Object.prototype.hasOwnProperty.call(PARAMETER_SCHEMA, key))
		? 'environment'
		: 'default';
}

function getStatus() {
	const enabled = isEnabled();
	const configured = isFirestoreConfigured();
	const stale = remoteLoadedAt !== null && !hasFreshRemoteConfig();
	const effectiveErrorCategory = stale ? 'stale' : lastErrorCategory;
	// Readiness requires a proven, successful, still-fresh template load. A
	// feature that is merely `enabled` + `configured` has loaded nothing, so it
	// must never be reported as serving remote values (issue #598).
	const hasSuccessfulLoad = hasPublishedTemplate();
	const isReady = Boolean(enabled && configured && hasSuccessfulLoad && hasFreshRemoteConfig() && !stale);

	let status;
	if (!enabled) {
		status = 'disabled';
	} else if (!configured) {
		status = 'misconfigured';
	} else if (isReady) {
		status = 'ready';
	} else if (lastSuccessfulLoad === null && effectiveErrorCategory === null) {
		status = 'unknown';
	} else {
		status = 'degraded';
	}

	return {
		enabled,
		configured,
		ready: isReady,
		status,
		// True once a server template has actually been fetched at least once. Lets an
		// operator tell "wired up" (enabled+configured) apart from "actually serving
		// remote values" without inspecting error counters.
		//
		// This is deliberately exactly `hasSuccessfulLoad`: an earlier version added
		// `(enabled && configured && !neverLoaded)`, but `neverLoaded` is `!hasSuccessfulLoad`,
		// so the second operand was always `hasSuccessfulLoad` and reduced to a no-op.
		templatePublished: hasSuccessfulLoad,
		source: getSource(),
		templateVersion,
		lastSuccessfulLoad,
		lastErrorCategory: effectiveErrorCategory,
		consecutiveFailures,
		refreshIntervalMs: getRefreshIntervalMs(),
		maxAgeMs: getMaxAgeMs(),
	};
}

function getRemoteValue(config, key, schema) {
	if (!config || typeof config.getValue !== 'function') {
		return { present: false };
	}

	try {
		const value = config.getValue(key);
		if (!value || typeof value.getSource !== 'function' || value.getSource() !== 'remote') {
			return { present: false };
		}
		if (typeof value.asString !== 'function') {
			return { present: false };
		}
		const raw = value.asString();
		// Except for symbol lists that explicitly allow clearing their defaults,
		// a blank remote value carries no tuning, so it is an absent override
		// rather than a malformed one. The published template ships
		// `SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES` as an intentional empty string,
		// which is that parameter's own schema default; reporting it as invalid
		// would pin `lastErrorCategory: "invalid_value"` on every load and mask a
		// genuinely malformed value. `buildDefaultConfig()` already supplies the
		// default for any parameter the template leaves blank.
		if (typeof raw === 'string' && raw.trim() === '' && !schema.allowEmpty) {
			return { present: false };
		}
		const parsed = parseValue(raw, schema, undefined);
		return parsed === undefined ? { present: true, valid: false } : { present: true, value: parsed };
	} catch (error) {
		return { present: true, valid: false };
	}
}

function getTemplateVersion(template) {
	try {
		const data = template.toJSON();
		const version = data && data.version;
		return version && version.versionNumber != null ? String(version.versionNumber) : null;
	} catch (error) {
		return null;
	}
}

function withTimeout(promise, timeoutMs) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			const error = new Error('Remote Config load timed out');
			error.code = 'REMOTE_CONFIG_TIMEOUT';
			reject(error);
		}, timeoutMs);

		Promise.resolve(promise).then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * Maps firebase-admin Remote Config SDK errors (`remote-config/<code>`, a
 * `PrefixedFirebaseError`) onto the sanitized status categories exposed by
 * `/api/status`. Without this, an unpublished server namespace and a genuine
 * network fault both collapsed into the opaque `load_failed`, which hid the
 * fact that the template had simply never been published.
 */
const SDK_ERROR_CATEGORIES = {
	'not-found': 'template_not_published',
	'permission-denied': 'permission_denied',
	'unauthenticated': 'unauthenticated',
	'failed-precondition': 'failed_precondition',
	'internal-error': 'internal_error',
	'aborted': 'aborted',
	'resource-exhausted': 'resource_exhausted',
	'invalid-argument': 'invalid_argument',
	'unknown-error': 'unknown_error',
};

function getSdkErrorCode(error) {
	if (!error) {
		return null;
	}
	// firebase-admin builds codes as `remote-config/<code>` and also exposes
	// `hasCode()` on PrefixedFirebaseError; support both shapes.
	const code = typeof error.code === 'string' ? error.code : null;
	if (code && code.startsWith('remote-config/')) {
		return code.slice('remote-config/'.length);
	}
	// Fallback for SDK-shaped errors that carry `hasCode()` but a non-prefixed `.code`.
	// `PrefixedFirebaseError.hasCode()` is a pure string comparison and cannot throw,
	// so this is a single probe rather than a defensive loop over every category.
	if (typeof error.hasCode === 'function') {
		for (const candidate of Object.keys(SDK_ERROR_CATEGORIES)) {
			if (error.hasCode(candidate)) {
				return candidate;
			}
		}
	}
	return null;
}

function getErrorCategory(error) {
	if (error && error.code === 'REMOTE_CONFIG_TIMEOUT') {
		return 'timeout';
	}
	if (error && error.code === 'REMOTE_CONFIG_NOT_CONFIGURED') {
		return 'credentials';
	}
	if (error && error.code === 'REMOTE_CONFIG_UNSUPPORTED') {
		return 'unsupported_sdk';
	}
	return SDK_ERROR_CATEGORIES[getSdkErrorCode(error)] || 'load_failed';
}

async function loadNow(options = {}) {
	if (!isEnabled()) {
		return false;
	}
	if (loadingPromise) {
		return loadingPromise;
	}

	loadingPromise = (async () => {
		try {
			if (!alertStorageService.getFirestore()) {
				const error = new Error('Firebase Admin is not configured');
				error.code = 'REMOTE_CONFIG_NOT_CONFIGURED';
				throw error;
			}
			if (!admin.remoteConfig) {
				const error = new Error('Firebase Admin Remote Config is unavailable');
				error.code = 'REMOTE_CONFIG_UNSUPPORTED';
				throw error;
			}

			const remoteConfig = admin.remoteConfig();
			if (!remoteConfig || typeof remoteConfig.initServerTemplate !== 'function') {
				const error = new Error('Firebase Admin server template support is unavailable');
				error.code = 'REMOTE_CONFIG_UNSUPPORTED';
				throw error;
			}

			const template = remoteConfig.initServerTemplate({ defaultConfig: buildDefaultConfig() });
			await withTimeout(template.load(), options.timeoutMs || getLoadTimeoutMs());
			const evaluated = template.evaluate();
			const nextOverrides = {};
			let invalidValue = false;
			Object.entries(PARAMETER_SCHEMA).forEach(([key, schema]) => {
				const remoteValue = getRemoteValue(evaluated, key, schema);
				if (remoteValue.present && remoteValue.valid === false) {
					invalidValue = true;
				} else if (remoteValue.present) {
					nextOverrides[key] = remoteValue.value;
				}
			});

			const prevOverrides = remoteOverrides;
			remoteOverrides = nextOverrides;
			remoteLoadedAt = Date.now();
			templateVersion = getTemplateVersion(template);
			lastSuccessfulLoad = new Date(remoteLoadedAt).toISOString();
			lastErrorCategory = invalidValue ? 'invalid_value' : null;
			consecutiveFailures = 0;
			if (invalidValue) {
				console.warn('[RemoteConfigService] Ignored invalid allow-listed value');
			}
			applyRuntimeConfig();
			scheduleExpirationTimer(getMaxAgeMs());
			maybeAlertRecovery();
			notifyChangeListeners(prevOverrides, remoteOverrides, templateVersion);
			return true;
		} catch (error) {
			const prevOverrides = remoteOverrides;
			remoteOverrides = {};
			remoteLoadedAt = null;
			lastErrorCategory = getErrorCategory(error);
			consecutiveFailures += 1;
			console.warn('[RemoteConfigService] Remote Config load failed:', lastErrorCategory);
			clearExpirationTimer();
			applyRuntimeConfig();
			maybeAlertFailure();
			notifyChangeListeners(prevOverrides, remoteOverrides, null);
			return false;
		} finally {
			loadingPromise = null;
		}
	})();

	return loadingPromise;
}

async function start() {
	if (!isEnabled()) {
		applyRuntimeConfig();
		return false;
	}
	if (refreshTimer || refreshTimeout || refreshStartPending) {
		return false;
	}

	refreshStartPending = true;
	const startupGeneration = ++refreshStartGeneration;
	const startupAbortController = new AbortController();
	refreshStartAbortController = startupAbortController;
	const startupJitterMs = resolveStartupJitterMs({
		envVar: 'REMOTE_CONFIG_REFRESH_JITTER_MS',
		runtimeKey: null,
		globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
		globalRuntimeKey: null,
	});
	if (startupJitterMs > 0) {
		console.info(`[RemoteConfigService] Applying startup jitter (${startupJitterMs}ms max)`);
		try {
			await applyStartupJitter(startupJitterMs, {
				unref: false,
				signal: startupAbortController.signal,
			});
		} catch (error) {
			if (!startupAbortController.signal.aborted) {
				console.warn('[RemoteConfigService] Startup jitter failed:', error.message);
			}
		}
	}
	if (refreshStartAbortController === startupAbortController) {
		refreshStartAbortController = null;
	}
	if (startupGeneration !== refreshStartGeneration || !isEnabled() || refreshTimer || refreshTimeout) {
		if (startupGeneration === refreshStartGeneration) {
			refreshStartPending = false;
		}
		return false;
	}

	try {
		await loadNow();
		if (startupGeneration !== refreshStartGeneration || !isEnabled() || refreshTimer || refreshTimeout) {
			return false;
		}

		// The bootstrap fetch cannot use a published Remote Config value because
		// that value does not exist in this process until loadNow() completes.
		// Use the published setting to offset only the first scheduled refresh.
		const firstRefreshJitterMs = getStartupJitterDelayMs(resolveStartupJitterMs({
			envVar: 'REMOTE_CONFIG_REFRESH_JITTER_MS',
			runtimeKey: 'REMOTE_CONFIG_REFRESH_JITTER_MS',
			globalEnvVar: 'WORKER_STARTUP_JITTER_MS',
			globalRuntimeKey: 'WORKER_STARTUP_JITTER_MS',
			defaultValue: PARAMETER_SCHEMA.REMOTE_CONFIG_REFRESH_JITTER_MS.defaultValue,
		}));
		const startPeriodicRefresh = () => {
			refreshTimeout = null;
			if (startupGeneration !== refreshStartGeneration || !isEnabled()) {
				return;
			}
			void loadNow();
			refreshTimer = createManagedInterval('remote-config-refresh', () => loadNow(), getRefreshIntervalMs());
			if (typeof refreshTimer.unref === 'function') {
				refreshTimer.unref();
			}
		};
		if (firstRefreshJitterMs > 0) {
			refreshTimeout = setTimeout(startPeriodicRefresh, getRefreshIntervalMs() + firstRefreshJitterMs);
			if (typeof refreshTimeout.unref === 'function') {
				refreshTimeout.unref();
			}
		} else {
			refreshTimer = createManagedInterval('remote-config-refresh', () => loadNow(), getRefreshIntervalMs());
			if (typeof refreshTimer.unref === 'function') {
				refreshTimer.unref();
			}
		}
		return true;
	} finally {
		if (startupGeneration === refreshStartGeneration) {
			refreshStartPending = false;
		}
	}
}

function stop() {
	refreshStartGeneration += 1;
	refreshStartPending = false;
	if (refreshStartAbortController) {
		const startupAbortController = refreshStartAbortController;
		refreshStartAbortController = null;
		startupAbortController.abort();
	}
	if (refreshTimeout) {
		clearTimeout(refreshTimeout);
		refreshTimeout = null;
	}
	if (refreshTimer) {
		refreshTimer.clear();
		refreshTimer = null;
	}
	clearExpirationTimer();
}

function resetForTesting() {
	stop();
	remoteOverrides = {};
	remoteLoadedAt = null;
	templateVersion = null;
	lastSuccessfulLoad = null;
	lastErrorCategory = null;
	loadingPromise = null;
	consecutiveFailures = 0;
	lastFailureAlertSentAt = null;
	lastSentryAlertSentAt = null;
	hasActiveFailureAlert = false;
	applyRuntimeConfig();
}

module.exports = {
	PARAMETER_SCHEMA,
	getRuntimeConfig,
	applyRuntimeConfig,
	getRemoteOverride,
	getStatus,
	loadNow,
	start,
	stop,
	addChangeListener,
	_resetForTesting: resetForTesting,
	_setRemoteOverridesForTesting(overrides, loadedAt = Date.now(), version = 'test') {
		const prevOverrides = remoteOverrides;
		remoteOverrides = { ...overrides };
		remoteLoadedAt = loadedAt;
		templateVersion = version;
		lastSuccessfulLoad = new Date(loadedAt).toISOString();
		lastErrorCategory = null;
		consecutiveFailures = 0;
		lastFailureAlertSentAt = null;
		lastSentryAlertSentAt = null;
		hasActiveFailureAlert = false;
		applyRuntimeConfig();
		const remainingMs = (loadedAt + getMaxAgeMs()) - Date.now();
		scheduleExpirationTimer(remainingMs);
		notifyChangeListeners(prevOverrides, remoteOverrides, templateVersion);
	},
};
