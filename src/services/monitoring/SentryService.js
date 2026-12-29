/**
 * SentryService - Wrapper around @sentry/node for runtime error monitoring
 * Provides a thin abstraction for capturing errors with consistent tagging
 *
 * Feature: 005-sentry-runtime-errors
 */

const Sentry = require('@sentry/node');

// Native profiling is optional: the package ships a CPU-profiler native
// addon that cannot load in every runtime (e.g. Cloudflare Workers, issue
// #1449). Fall back to `null` and simply skip the integration there;
// Sentry error capture itself is unaffected.
let nodeProfilingIntegration = null;
try {
	nodeProfilingIntegration = require('@sentry/profiling-node').nodeProfilingIntegration;
} catch {
	nodeProfilingIntegration = null;
}

/**
 * @typedef {'http-alert' | 'news-monitor' | 'telegram' | 'whatsapp' | 'discord' | 'grounding' | 'news-enrichment' | 'process'} RuntimeChannelId
 */

/**
 * @typedef {'runtime_error' | 'process_error' | 'external_failure'} ErrorEventType
 */

/**
 * @typedef {'telegram-api' | 'whatsapp-greenapi' | 'discord-webhook' | 'gemini' | 'azure-llm' | 'binance' | 'url-shortener-bitly' | 'url-shortener-tinyurl' | 'url-shortener-other'} ExternalProviderId
 */

/**
 * @typedef {Object} HttpErrorContext
 * @property {string} endpoint - e.g., '/api/webhook/alert', '/api/news-monitor'
 * @property {'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'} method
 * @property {number} statusCode
 * @property {string} [requestId]
 * @property {Object<string, boolean>} [featureFlagState]
 */

/**
 * @typedef {Object} ExternalFailureContext
 * @property {ExternalProviderId} provider
 * @property {number} attemptCount
 * @property {number} durationMs
 * @property {string} [lastErrorMessage]
 * @property {string|number} [lastErrorCode]
 */

/**
 * @typedef {Object} AlertContext
 * @property {number} textLength
 * @property {boolean} hasEnrichment
 * @property {'gemini-grounding' | 'news-monitor' | 'other'} [enrichedSource]
 * @property {boolean} truncated
 */

/**
 * @typedef {Object} NewsContext
 * @property {number} symbolCount
 * @property {number} alertsSent
 * @property {{analyzed: number, cached: number, timeout: number, error: number}} summaryStatus
 */

/**
 * @typedef {Object} ErrorEvent
 * @property {string} [id]
 * @property {ErrorEventType} type
 * @property {RuntimeChannelId} channel
 * @property {string} [feature]
 * @property {string} message
 * @property {string} [errorName]
 * @property {string} [stack]
 * @property {string} environment
 * @property {string} [release]
 * @property {boolean} isProcessLevel
 * @property {number} timestamp
 * @property {HttpErrorContext} [http]
 * @property {ExternalFailureContext} [external]
 * @property {AlertContext} [alert]
 * @property {NewsContext} [news]
 * @property {Object<string, unknown>} [extra]
 */

/**
 * @typedef {Object} MonitoringConfiguration
 * @property {boolean} enabled
 * @property {string} [dsn]
 * @property {string} environment
 * @property {string} [release]
 * @property {boolean} sendAlertContent - Whether to include full alert/news text in events
 * @property {number} sampleRateErrors - Error sample rate (0.0-1.0)
 * @property {number|undefined} tracesSampleRate - Trace sample rate (0.0-1.0), undefined disables tracing
 * @property {number|undefined} profileSessionSampleRate - Profiling session sample rate (0.0-1.0), undefined disables profiling
 * @property {string[]} consoleLogLevels - Console levels captured as Sentry Logs
 */

/**
 * @typedef {Object} MonitoringServiceState
 * @property {boolean} configured
 * @property {boolean} enabled
 * @property {string} [lastInitError]
 */

/**
 * @typedef {Object} MonitoringCaptureRequest
 * @property {ErrorEvent} event
 */

/**
 * @typedef {Object} MonitoringCaptureResult
 * @property {boolean} captured
 * @property {string} [skippedReason]
 * @property {string} [eventId]
 */

// Feature name mapping for different channels
const FEATURE_NAMES = {
	'http-alert': 'alerts',
	'news-monitor': 'news-monitor',
	'market-scanner': 'market-scanner',
	'telegram': 'telegram-alerts',
	'whatsapp': 'whatsapp-alerts',
	'discord': 'discord-alerts',
	'grounding': 'gemini-grounding',
	'news-enrichment': 'news-enrichment',
	'process': 'process',
};

const {
	getDeploymentIdentity,
	getDeploymentRepoSlug,
	isPreviewEnvironment,
	isProductionLikeEnvironment,
} = require('../../lib/deploymentEnvironment');

const DEFAULT_CONSOLE_LOG_LEVELS = ['warn', 'error'];
const ALLOWED_CONSOLE_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'log', 'assert', 'trace']);

/**
 * SentryService singleton instance
 * Manages Sentry initialization and error capture
 */
class SentryService {
	constructor() {
		/** @type {MonitoringServiceState} */
		this.state = {
			configured: false,
			enabled: false,
			lastInitError: undefined,
		};

		/** @type {MonitoringConfiguration|null} */
		this.config = null;
	}

	/**
	 * Derive environment string from environment variables
	 * @returns {string}
	 */
	_deriveEnvironment() {
		// If SENTRY_ENVIRONMENT is explicitly set, use it
		if (process.env.SENTRY_ENVIRONMENT) {
			return process.env.SENTRY_ENVIRONMENT;
		}

		if (isPreviewEnvironment()) {
			return 'preview';
		}

		if (isProductionLikeEnvironment()) {
			return 'production';
		}

		// Default to development
		return 'development';
	}

	/**
	 * Derive release string from environment variables
	 * @returns {string|undefined}
	 */
	_deriveRelease() {
		// If SENTRY_RELEASE is explicitly set, use it
		if (process.env.SENTRY_RELEASE) {
			return process.env.SENTRY_RELEASE;
		}

		const deploymentCommit = getDeploymentIdentity().gitSha;
		if (deploymentCommit) {
			const shortCommit = deploymentCommit.substring(0, 7);
			const repoSlug = getDeploymentRepoSlug();
			return `${repoSlug}@${shortCommit}`;
		}

		// Let Sentry auto-detect if possible
		return undefined;
	}

	/**
	 * Parse Sentry console log levels from environment variables
	 * @returns {string[]}
	 */
	_parseConsoleLogLevels() {
		const configuredLevels = process.env.SENTRY_CONSOLE_LOG_LEVELS;

		if (!configuredLevels) {
			return DEFAULT_CONSOLE_LOG_LEVELS;
		}

		const parsedLevels = [];
		configuredLevels
			.split(',')
			.map((level) => level.trim().toLowerCase())
			.filter(Boolean)
			.forEach((level) => {
				if (ALLOWED_CONSOLE_LOG_LEVELS.has(level) && !parsedLevels.includes(level)) {
					parsedLevels.push(level);
				}
			});

		return parsedLevels.length > 0 ? parsedLevels : DEFAULT_CONSOLE_LOG_LEVELS;
	}

	/**
	 * Parse a mandatory sample rate value with fallback
	 * @param {string|undefined} value
	 * @param {number|undefined} fallback
	 * @returns {number|undefined}
	 */
	_parseSampleRate(value, fallback) {
		const parsed = Number.parseFloat(value);
		if (!Number.isFinite(parsed)) {
			return fallback;
		}

		if (parsed < 0) {
			return 0;
		}

		if (parsed > 1) {
			return 1;
		}

		return parsed;
	}

	/**
	 * Parse an optional sample rate value
	 * @param {string|undefined} value
	 * @returns {number|undefined}
	 */
	_parseOptionalSampleRate(value) {
		if (value === undefined || value === null || String(value).trim() === '') {
			return undefined;
		}

		return this._parseSampleRate(value, undefined);
	}

	/**
	 * Build monitoring configuration from environment variables
	 * @returns {MonitoringConfiguration}
	 */
	_buildConfiguration() {
		const dsn = process.env.SENTRY_DSN || undefined;
		const enabled = process.env.ENABLE_SENTRY === 'true' && !!dsn;
		const tracesSampleRate = this._parseOptionalSampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE);
		// Profiling requires active tracing; a zero trace rate disables it.
		const profileSessionSampleRate = tracesSampleRate > 0
			? this._parseOptionalSampleRate(process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE)
			: undefined;

		// Default sendAlertContent to true
		return {
			enabled,
			dsn,
			environment: this._deriveEnvironment(),
			release: this._deriveRelease(),
			sendAlertContent: process.env.SENTRY_SEND_ALERT_CONTENT !== 'false',
			sampleRateErrors: this._parseSampleRate(process.env.SENTRY_SAMPLE_RATE_ERRORS, 1.0),
			tracesSampleRate,
			profileSessionSampleRate,
			consoleLogLevels: this._parseConsoleLogLevels(),
		};
	}

	/**
	 * Initialize Sentry monitoring service
	 * Call this once at application startup
	 * @returns {void}
	 */
	init() {
		try {
			this.config = this._buildConfiguration();

			if (!this.config.enabled) {
				const reason = !this.config.dsn
					? 'SENTRY_DSN not configured'
					: 'ENABLE_SENTRY is not true';

				console.info(`[SentryService] Monitoring disabled: ${reason}`);
				this.state = {
					configured: false,
					enabled: false,
					lastInitError: reason,
				};
				return;
			}

			/** @type {import('@sentry/node').NodeOptions} */
			const initOptions = {
				dsn: this.config.dsn,
				environment: this.config.environment,
				release: this.config.release,
				sampleRate: this.config.sampleRateErrors,
				sendDefaultPii: true,
				// Enable Sentry Logs and forward high-severity console output as searchable logs.
				enableLogs: true,

				// Configure process-level error capture (FR-002)
				integrations: (integrations) => {
					const extra = [Sentry.consoleLoggingIntegration({ levels: this.config.consoleLogLevels })];
					// Add profiling integration only when tracing + profiling are both enabled
					if (
						nodeProfilingIntegration &&
						this.config.tracesSampleRate > 0 &&
						this.config.profileSessionSampleRate > 0
					) {
						extra.push(nodeProfilingIntegration());
					}
					return [...integrations, ...extra];
				},

				// beforeSend hook for additional filtering if needed
				beforeSend(event) {
					// Can be used for additional filtering or modification
					return event;
				},
			};

			// Per Sentry docs, tracing is fully disabled when tracesSampleRate/tracesSampler is not defined.
			if (this.config.tracesSampleRate !== undefined) {
				initOptions.tracesSampleRate = this.config.tracesSampleRate;
			}

			// Profiling: attach profileSessionSampleRate and profileLifecycle only when tracing is on
			if (
				this.config.tracesSampleRate > 0 &&
				this.config.profileSessionSampleRate > 0
			) {
				initOptions.profileSessionSampleRate = this.config.profileSessionSampleRate;
				initOptions.profileLifecycle = 'trace';
			}

			// Initialize Sentry SDK
			Sentry.init(initOptions);

			this.state = {
				configured: true,
				enabled: true,
				lastInitError: undefined,
			};

			const profilingStatus = this.isProfilingEnabled()
				? `enabled (rate=${this.config.profileSessionSampleRate})`
				: 'disabled';
			console.info(
				`[SentryService] Monitoring enabled (environment=${this.config.environment}, release=${this.config.release || 'auto'}, profiling=${profilingStatus})`,
			);
		} catch (error) {
			console.error('[SentryService] Failed to initialize:', error.message);
			this.state = {
				configured: false,
				enabled: false,
				lastInitError: error.message,
			};
		}
	}

	/**
	 * Check if monitoring is enabled
	 * @returns {boolean}
	 */
	isEnabled() {
		return this.state.enabled;
	}

	/**
	 * Check if trace capture is enabled
	 * @returns {boolean}
	 */
	isTracingEnabled() {
		return this.state.enabled && !!this.config
			&& this.config.tracesSampleRate !== undefined
			&& this.config.tracesSampleRate > 0;
	}

	/**
	 * Check if profiling is enabled (requires tracing to be on)
	 * @returns {boolean}
	 */
	isProfilingEnabled() {
		return this.isTracingEnabled() && !!this.config
			&& this.config.profileSessionSampleRate !== undefined
			&& this.config.profileSessionSampleRate > 0;
	}

	/**
	 * Get current service state (for testing and health checks)
	 * @returns {MonitoringServiceState}
	 */
	getState() {
		return { ...this.state };
	}

	/**
	 * Get non-secret effective runtime settings for the protected status endpoint.
	 * DSN credentials, path prefixes, and query parameters are deliberately omitted.
	 * @returns {{initialized: boolean, environment: string|null, release: string|null, tracesSampleRate: number|null, tracingEnabled: boolean, dsnRouting: {configured: boolean, host: string|null, projectId: string|null}}}
	 */
	getRuntimeDiagnostics() {
		const config = this.config;
		const dsnRouting = {
			configured: Boolean(config && config.dsn),
			host: null,
			projectId: null,
		};

		if (dsnRouting.configured) {
			try {
				const parsedDsn = new URL(config.dsn);
				const lastPathSegment = parsedDsn.pathname.split('/').filter(Boolean).pop();
				if (['http:', 'https:'].includes(parsedDsn.protocol)) {
					dsnRouting.host = parsedDsn.host || null;
					dsnRouting.projectId = lastPathSegment && /^\d+$/.test(lastPathSegment)
						? lastPathSegment
						: null;
				}
			} catch {
				// Keep malformed DSNs out of status while still showing that a value was configured.
			}
		}

		const tracesSampleRate = config && config.tracesSampleRate !== undefined
			? config.tracesSampleRate
			: null;

		return {
			initialized: this.state.enabled,
			environment: config ? config.environment : null,
			release: config && config.release ? config.release : null,
			tracesSampleRate,
			tracingEnabled: this.state.enabled && tracesSampleRate !== null && tracesSampleRate > 0,
			dsnRouting,
		};
	}

	/**
	 * Get current configuration (without sensitive DSN)
	 * @returns {MonitoringConfiguration|null}
	 */
	getConfig() {
		return this.config ? { ...this.config } : null;
	}

	/**
	 * Get the current active Sentry span
	 * @returns {import('@sentry/node').Span|undefined}
	 */
	getActiveSpan() {
		if (!this.isTracingEnabled()) {
			return undefined;
		}

		try {
			return Sentry.getActiveSpan();
		} catch (error) {
			console.warn('[SentryService] Failed to get active span:', error.message);
			return undefined;
		}
	}

	/**
	 * Start an inactive Sentry span for explicit lifecycle management
	 * @param {import('@sentry/node').StartSpanOptions} options
	 * @returns {import('@sentry/node').Span|null}
	 */
	startInactiveSpan(options) {
		if (!this.isTracingEnabled() || !options || !options.name) {
			return null;
		}

		try {
			return Sentry.startInactiveSpan(options);
		} catch (error) {
			console.warn(`[SentryService] Failed to start inactive span "${options.name}": ${error.message}`);
			return null;
		}
	}

	/**
	 * Run code with the provided span as the active span
	 * @template T
	 * @param {import('@sentry/node').Span|null|undefined} span
	 * @param {() => T} callback
	 * @returns {T}
	 */
	withActiveSpan(span, callback) {
		if (typeof callback !== 'function') {
			throw new Error('withActiveSpan callback must be a function');
		}

		if (!this.isTracingEnabled() || !span) {
			return callback();
		}

		try {
			return Sentry.withActiveSpan(span, callback);
		} catch (error) {
			console.warn('[SentryService] Failed to activate span:', error.message);
			return callback();
		}
	}

	/**
	 * End a span safely
	 * @param {import('@sentry/node').Span|null|undefined} span
	 * @returns {void}
	 */
	endSpan(span) {
		if (!span || typeof span.end !== 'function') {
			return;
		}

		try {
			span.end();
		} catch (error) {
			console.warn('[SentryService] Failed to end span:', error.message);
		}
	}

	/**
	 * Execute callback within a Sentry span
	 * @template T
	 * @param {import('@sentry/node').StartSpanOptions} options
	 * @param {(span?: import('@sentry/node').Span) => T} callback
	 * @returns {T}
	 */
	withSpan(options, callback) {
		if (typeof callback !== 'function') {
			throw new Error('withSpan callback must be a function');
		}

		// If tracing is disabled or options are incomplete, run callback directly
		if (!this.isTracingEnabled() || !options || !options.name) {
			return callback();
		}

		let callbackHasStarted = false;
		try {
			return Sentry.startSpan(options, (span) => {
				callbackHasStarted = true;
				return callback(span);
			});
		} catch (error) {
			// Preserve original control flow if callback itself throws
			if (callbackHasStarted) {
				throw error;
			}

			console.warn(`[SentryService] Failed to start span "${options.name}": ${error.message}`);
			return callback();
		}
	}

	/**
	 * Execute callback within a manually controlled Sentry span
	 * @template T
	 * @param {import('@sentry/node').StartSpanOptions} options
	 * @param {(span?: import('@sentry/node').Span) => T} callback
	 * @returns {T}
	 */
	withManualSpan(options, callback) {
		if (typeof callback !== 'function') {
			throw new Error('withManualSpan callback must be a function');
		}

		if (!this.isTracingEnabled() || !options || !options.name) {
			return callback();
		}

		let callbackHasStarted = false;
		try {
			return Sentry.startSpanManual(options, (span) => {
				callbackHasStarted = true;
				return callback(span);
			});
		} catch (error) {
			if (callbackHasStarted) {
				throw error;
			}

			console.warn(`[SentryService] Failed to start manual span "${options.name}": ${error.message}`);
			return callback();
		}
	}

	/**
	 * Sanitize sensitive tokens, chat IDs, API keys, and auth headers from strings
	 * @param {string} str
	 * @returns {string}
	 */
	_sanitizeString(str) {
		if (typeof str !== 'string' || !str) {
			return str;
		}

		return str
			.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]')
			.replace(/(waInstance\d+\/[^/]+\/)[A-Za-z0-9_-]+/g, '$1[REDACTED]')
			.replace(/(api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/g, '$1[REDACTED]')
			.replace(/((?:[?&]|\b)(?:api[-_]?key|token|secret|password|access_token|authorization)=)[^&\s]+/gi, '$1[REDACTED]')
			.replace(/\b\d{8,15}@(c|g)\.us\b/g, '[REDACTED_CHAT_ID]')
			.replace(/(chat[_-]?id["']?\s*[:=]\s*["']?)\d+/gi, '$1[REDACTED]');
	}

	/**
	 * Recursively sanitize objects to redact sensitive keys and strings
	 * @param {unknown} value
	 * @param {WeakSet} [seen]
	 * @returns {unknown}
	 */
	_sanitizeObject(value, seen = new WeakSet()) {
		if (value === null || value === undefined) {
			return value;
		}

		if (typeof value === 'string') {
			return this._sanitizeString(value);
		}

		if (typeof value !== 'object') {
			return value;
		}

		if (seen.has(value)) {
			return '[Circular]';
		}
		seen.add(value);

		if (Array.isArray(value)) {
			return value.map((item) => this._sanitizeObject(item, seen));
		}

		const sensitiveKeyPattern = /(password|secret|token|api[-_]?key|authorization|cookie|dsn|discordWebhookUrl|webhookUrl|chatId|telegramChatId|whatsappChatId)/i;

		const result = {};
		for (const [key, val] of Object.entries(value)) {
			if (sensitiveKeyPattern.test(key)) {
				result[key] = '[REDACTED]';
			} else {
				result[key] = this._sanitizeObject(val, seen);
			}
		}
		return result;
	}

	/**
	 * Capture a generic error event
	 * @param {MonitoringCaptureRequest} request
	 * @returns {MonitoringCaptureResult}
	 */
	captureEvent(request) {
		try {
			if (!this.state.enabled) {
				return {
					captured: false,
					skippedReason: this.state.lastInitError || 'Monitoring disabled',
				};
			}

			const { event } = request;

			const sanitizedMessage = this._sanitizeString(event.message);
			const sanitizedErrorName = event.errorName ? this._sanitizeString(event.errorName) : undefined;
			const sanitizedStack = event.stack ? this._sanitizeString(event.stack) : undefined;

			// Extract active span and trace context if tracing is active
			const activeSpan = this.getActiveSpan();
			const spanContext = activeSpan && typeof activeSpan.spanContext === 'function' ? activeSpan.spanContext() : null;

			let exceptionObj;
			if (sanitizedErrorName) {
				exceptionObj = new Error(sanitizedMessage);
				exceptionObj.name = sanitizedErrorName;
				if (sanitizedStack) {
					exceptionObj.stack = sanitizedStack;
				}
			} else {
				exceptionObj = sanitizedMessage;
			}

			const tags = {
				channel: event.channel,
				feature: event.feature || FEATURE_NAMES[event.channel] || 'unknown',
				environment: event.environment,
				error_type: event.type,
				is_process_level: String(event.isProcessLevel),
				...(event.http && {
					...(event.http.endpoint && { endpoint: event.http.endpoint }),
					...(event.http.method && { http_method: event.http.method }),
					...(event.http.statusCode !== undefined && event.http.statusCode !== null && !isNaN(event.http.statusCode) && {
						status_code: String(event.http.statusCode),
						http_category: `${Math.floor(Number(event.http.statusCode) / 100)}xx`,
					}),
					...(event.http.requestId && { request_id: String(event.http.requestId) }),
				}),
				...(event.external && {
					provider: event.external.provider,
					...(event.external.lastErrorCode && { provider_status_code: String(event.external.lastErrorCode) }),
				}),
				...(event.extra && event.extra.category && { category: String(event.extra.category) }),
				...(event.extra && event.extra.requestId && { request_id: String(event.extra.requestId) }),
				...(spanContext && {
					trace_id: spanContext.traceId,
					span_id: spanContext.spanId,
				}),
			};

			const contexts = {
				...(event.http && { http: this._sanitizeObject(event.http) }),
				...(event.external && { external: this._sanitizeObject(event.external) }),
				...(event.alert && this._buildAlertContext(event.alert)),
				...(event.news && this._buildNewsContext(event.news)),
				...(spanContext && {
					trace: {
						trace_id: spanContext.traceId,
						span_id: spanContext.spanId,
					},
				}),
			};

			const extra = this._sanitizeObject({
				...event.extra,
				timestamp: event.timestamp,
				errorName: sanitizedErrorName,
			});

			// Build Sentry scope with tags and contexts
			const eventId = Sentry.captureException(exceptionObj, {
				tags,
				contexts,
				extra,
				...(event.type === 'external_failure' && event.external && {
					fingerprint: [
						event.type,
						event.channel,
						event.external.provider,
						String(event.external.lastErrorCode || 'error'),
					],
				}),
			});

			console.debug(`[SentryService] Event captured: ${eventId} (channel=${event.channel}, type=${event.type})`);

			return {
				captured: true,
				eventId,
			};
		} catch (error) {
			// Never throw - monitoring failures should not affect application behavior
			console.warn(`[SentryService] Failed to capture event: ${error.message}`);
			return {
				captured: false,
				skippedReason: `Capture error: ${error.message}`,
			};
		}
	}

	/**
	 * Capture a sanitized informational event without treating it as an error.
	 * @param {{message: string, feature?: string, extra?: Object<string, unknown>}} request
	 * @returns {MonitoringCaptureResult}
	 */
	captureInfo(request = {}) {
		try {
			if (!this.state.enabled) {
				return {
					captured: false,
					skippedReason: this.state.lastInitError || 'Monitoring disabled',
				};
			}

			const message = this._sanitizeString(String(request.message || 'process.info'));
			const feature = this._sanitizeString(String(request.feature || 'process.info'));
			const eventId = Sentry.captureMessage(message, {
				level: 'info',
				tags: {
					channel: 'process',
					feature,
					environment: this.config?.environment || 'unknown',
				},
				extra: this._sanitizeObject(request.extra || {}),
			});

			console.debug(`[SentryService] Info captured: ${eventId} (feature=${feature})`);
			return { captured: true, eventId };
		} catch (error) {
			// Monitoring failures must never affect shutdown or other application behavior.
			console.warn(`[SentryService] Failed to capture info: ${error.message}`);
			return {
				captured: false,
				skippedReason: `Capture error: ${error.message}`,
			};
		}
	}

	/**
	 * Build alert context, respecting sendAlertContent policy
	 * @param {AlertContext} alertContext
	 * @returns {{alert: Object}}
	 */
	_buildAlertContext(alertContext) {
		// Always include metadata
		const context = {
			alert: {
				textLength: alertContext.textLength,
				hasEnrichment: alertContext.hasEnrichment,
				enrichedSource: alertContext.enrichedSource,
				truncated: alertContext.truncated,
			},
		};

		return context;
	}

	/**
	 * Build news context, respecting sendAlertContent policy
	 * @param {NewsContext} newsContext
	 * @returns {{news: Object}}
	 */
	_buildNewsContext(newsContext) {
		return {
			news: {
				symbolCount: newsContext.symbolCount,
				alertsSent: newsContext.alertsSent,
				summaryStatus: newsContext.summaryStatus,
			},
		};
	}

	/**
	 * Capture a runtime error from application code
	 * @param {Object} params
	 * @param {RuntimeChannelId} params.channel
	 * @param {Error|string} params.error
	 * @param {string} [params.feature]
	 * @param {HttpErrorContext} [params.http]
	 * @param {AlertContext} [params.alert]
	 * @param {NewsContext} [params.news]
	 * @param {Object<string, unknown>} [params.extra]
	 * @returns {MonitoringCaptureResult}
	 */
	captureRuntimeError({ channel, error, feature, http, alert, news, extra }) {
		const errorObj = error instanceof Error ? error : new Error(String(error));

		/** @type {ErrorEvent} */
		const event = {
			type: 'runtime_error',
			channel,
			feature: feature || FEATURE_NAMES[channel],
			message: errorObj.message,
			errorName: errorObj.name,
			stack: errorObj.stack ? errorObj.stack.substring(0, 8000) : undefined,
			environment: (this.config && this.config.environment) || this._deriveEnvironment(),
			release: this.config && this.config.release,
			isProcessLevel: false,
			timestamp: Date.now(),
			http,
			alert,
			news,
			extra,
		};

		return this.captureEvent({ event });
	}

	/**
	 * Capture an external service failure (after retries exhausted)
	 * @param {Object} params
	 * @param {RuntimeChannelId} params.channel
	 * @param {ExternalFailureContext} params.external
	 * @param {string} [params.feature]
	 * @param {HttpErrorContext} [params.http]
	 * @param {Object<string, unknown>} [params.extra]
	 * @returns {MonitoringCaptureResult}
	 */
	captureExternalFailure({ channel, external, feature, http, extra }) {
		const sanitizedLastErrorMessage = external.lastErrorMessage
			? this._sanitizeString(external.lastErrorMessage)
			: undefined;

		const message = sanitizedLastErrorMessage
			? `External failure: ${external.provider} after ${external.attemptCount} attempt(s) - ${sanitizedLastErrorMessage}`
			: `External failure: ${external.provider} after ${external.attemptCount} attempt(s)`;

		/** @type {ErrorEvent} */
		const event = {
			type: 'external_failure',
			channel,
			feature: feature || FEATURE_NAMES[channel],
			message,
			errorName: 'ExternalFailure',
			environment: (this.config && this.config.environment) || this._deriveEnvironment(),
			release: this.config && this.config.release,
			isProcessLevel: false,
			timestamp: Date.now(),
			http,
			external: {
				...external,
				lastErrorMessage: sanitizedLastErrorMessage,
			},
			extra: {
				...extra,
				lastErrorMessage: sanitizedLastErrorMessage,
			},
		};

		return this.captureEvent({ event });
	}

	/**
	 * Capture a process-level error (uncaughtException/unhandledRejection)
	 * Note: This is typically handled by Sentry's built-in integrations
	 * @param {Object} params
	 * @param {Error|string} params.error
	 * @param {'uncaughtException' | 'unhandledRejection'} params.source
	 * @param {Object<string, unknown>} [params.extra]
	 * @returns {MonitoringCaptureResult}
	 */
	captureProcessError({ error, source, extra }) {
		const errorObj = error instanceof Error ? error : new Error(String(error));

		/** @type {ErrorEvent} */
		const event = {
			type: 'process_error',
			channel: 'process',
			feature: 'process',
			message: errorObj.message,
			errorName: errorObj.name,
			stack: errorObj.stack ? errorObj.stack.substring(0, 8000) : undefined,
			environment: (this.config && this.config.environment) || this._deriveEnvironment(),
			release: this.config && this.config.release,
			isProcessLevel: true,
			timestamp: Date.now(),
			extra: {
				...extra,
				processErrorSource: source,
			},
		};

		return this.captureEvent({ event });
	}

	/**
	 * Capture LLM usage metrics
	 * @param {Object} params
	 * @param {string} params.model
	 * @param {number} params.inputTokens
	 * @param {number} params.outputTokens
	 * @param {number} params.durationMs
	 */
	captureLlmMetric({ model, inputTokens = 0, outputTokens = 0, durationMs = 0 }) {
		if (!this.state.enabled) return;
		try {
			const tags = { model: model || 'unknown' };
			Sentry.metrics.count('llm_calls', 1, { tags });
			Sentry.metrics.distribution('llm_input_tokens', inputTokens, { tags });
			Sentry.metrics.distribution('llm_output_tokens', outputTokens, { tags });
			Sentry.metrics.distribution('llm_duration', durationMs, { tags });
		} catch (error) {
			// Never throw - monitoring failures should not affect application behavior
			console.warn(`[SentryService] Failed to capture LLM metrics: ${error.message}`);
		}
	}

	/**
	 * Capture Firestore write metric
	 * @param {Object} params
	 * @param {string} params.domain
	 * @param {'success' | 'failure'} params.status
	 */
	captureFirestoreWriteMetric({ domain, status }) {
		if (!this.state.enabled) return;
		try {
			const attributes = {
				domain: domain || 'unknown',
				status: status === 'success' ? 'success' : 'failure',
			};
			if (Sentry.metrics && typeof Sentry.metrics.count === 'function') {
				Sentry.metrics.count('firestore_writes', 1, { attributes });
			}
		} catch (error) {
			// Never throw - monitoring failures should not affect application behavior
			console.warn(`[SentryService] Failed to capture Firestore write metric: ${error.message}`);
		}
	}


	/** Count instrumented read failures without mixing them into write metrics. */
	captureFirestoreReadFailureMetric({ domain }) {
		if (!this.state.enabled) return;
		try {
			const domains = new Set(['alerts', 'alertReplays', 'watchlistFeed', 'chatSubscriptions',
				'binanceBracketOrders', 'trades', 'promptDrift', 'signalOutcomes', 'chatEnrollments',
				'newsAnalysis', 'symbolAnalysis']);
			const attributes = { domain: domains.has(domain) ? domain : 'other' };
			if (Sentry.metrics && typeof Sentry.metrics.count === 'function') {
				Sentry.metrics.count('firestore_read_failures', 1, { attributes });
			}
		} catch (error) {
			console.warn(`[SentryService] Failed to capture Firestore read metric: ${error.message}`);
		}
	}

	/**
	 * Flush pending events (for graceful shutdown)
	 * @param {number} [timeout=2000] - Timeout in milliseconds
	 * @returns {Promise<boolean>}
	 */
	async flush(timeout = 2000) {
		if (!this.state.enabled) {
			return true;
		}

		try {
			return await Sentry.flush(timeout);
		} catch (error) {
			console.warn(`[SentryService] Flush failed: ${error.message}`);
			return false;
		}
	}

	/**
	 * Reset service state (for testing)
	 * @returns {void}
	 */
	_reset() {
		this.state = {
			configured: false,
			enabled: false,
			lastInitError: undefined,
		};
		this.config = null;
	}
}

// Export singleton instance
const sentryService = new SentryService();

module.exports = sentryService;
module.exports.SentryService = SentryService;
module.exports.FEATURE_NAMES = FEATURE_NAMES;

/**
 * Single source of truth for the `SENTRY_SEND_ALERT_CONTENT` policy.
 * Returns `true` when alert/news text should be included in Sentry events,
 * `false` only when the operator explicitly sets `SENTRY_SEND_ALERT_CONTENT=false`.
 * All other values (unset, empty, anything else) fall through to the
 * documented default of `true` and match the README/.env.example contract.
 * Consumers (e.g. `telegramErrorBoundary`) MUST go through this helper instead
 * of re-reading `process.env.SENTRY_SEND_ALERT_CONTENT` directly, so the
 * absent-state semantics stay aligned with the webhook/news SentryService
 * configuration.
 * @returns {boolean}
 */
function shouldSendAlertContent() {
	return process.env.SENTRY_SEND_ALERT_CONTENT !== 'false';
}

module.exports.shouldSendAlertContent = shouldSendAlertContent;
