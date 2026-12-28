const NotificationChannel = require('./NotificationChannel');
const WhatsAppMarkdownFormatter = require('./formatters/whatsappMarkdownFormatter');
const { splitMessageIntoChunks } = require('../../lib/messageHelper');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const {
	parseDiscordSourceRouting,
	resolveDiscordWebhookForAlert,
	getAggregateStats: getDiscordSourceRoutingAggregateStats,
} = require('./discordSourceRouting');
const sleepWithSignal = require('../../lib/sleepWithSignal');

const DEFAULT_TIMEOUT_MS = 10000;
const DISCORD_MESSAGE_LIMIT = 2000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_FALLBACK_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 5000;
const DEFAULT_MAX_TOTAL_RETRY_WAIT_MS = 10000;
const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 5000;
const DEFAULT_HEALTH_CHECK_CACHE_MS = 60000;
const DEFAULT_MAX_UNHEALTHY_DURATION_MS = 300000;
const DISCORD_WEBHOOK_HOST_PATTERN = /^(?:[a-z0-9-]+\.)*discord(?:app)?\.com$/i;
const DISCORD_WEBHOOK_PATH_PATTERN = /^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+(?:\/.*)?$/;
const ROTATION_STRATEGIES = new Set(['round-robin', 'random']);

function parseEnvInt(envVar, defaultValue) {
	if (!process.env[envVar]) return defaultValue;
	const val = parseInt(process.env[envVar], 10);
	return Number.isNaN(val) ? defaultValue : val;
}

function normalizeWebhookList(value) {
	if (!value) return [];
	const items = Array.isArray(value) ? value : String(value).split(',');
	const seen = new Set();
	const result = [];
	for (const raw of items) {
		const trimmed = String(raw || '').trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function isValidDiscordWebhookUrl(value) {
	if (typeof value !== 'string' || !value) return false;
	let parsed;
	try {
		parsed = new URL(value);
	} catch (_) {
		return false;
	}
	if (parsed.protocol !== 'https:') return false;
	if (!DISCORD_WEBHOOK_HOST_PATTERN.test(parsed.hostname.toLowerCase())) return false;
	if (!DISCORD_WEBHOOK_PATH_PATTERN.test(parsed.pathname)) return false;
	return true;
}

function hasDeliveredDiscordChunk(result) {
	if (!result || typeof result !== 'object') return false;
	if (Array.isArray(result.messageIds) && result.messageIds.length > 0) return true;
	if (Number.isFinite(result.messageCount) && result.messageCount > 0) return true;
	if (Number.isFinite(result.deliveredCount) && result.deliveredCount > 0) return true;
	return Boolean(result.messageId);
}

function isAmbiguousDiscordResult(result) {
	if (!result || result.success === true || result.skipped === true) {
		return false;
	}
	if (result.ambiguous === true || hasDeliveredDiscordChunk(result)) {
		return true;
	}
	const category = String(result.category || result.errorCategory || '').toUpperCase();
	const errorCode = String(result.errorCode || '').toUpperCase();
	const errorText = String(result.error || '');
	if (
		category === 'TIMEOUT'
		|| category === 'AMBIGUOUS_OUTCOME'
		|| category === 'INVALID_RESPONSE'
		|| category === 'PROVIDER_ERROR'
		|| errorCode === 'ETIMEDOUT'
		|| errorCode === 'ABORT_ERR'
		|| /timeout|timed out/i.test(errorText)
	) {
		return true;
	}
	const statusCode = Number(result.statusCode);
	const isConfirmed4xx = Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500 && statusCode !== 408;
	return !isConfirmed4xx && result.ambiguous !== false;
}

class DiscordService extends NotificationChannel {
	constructor(config = {}) {
		super();
		this.name = 'discord';
		const envList = normalizeWebhookList(process.env.DISCORD_WEBHOOK_URLS);
		const configList = normalizeWebhookList(config.webhookUrls);
		const singleWebhook = config.webhookUrl || (!configList.length && !envList.length ? process.env.DISCORD_WEBHOOK_URL : undefined);
		const allCandidates = [
			...normalizeWebhookList(singleWebhook ? [singleWebhook] : []),
			...configList,
			...envList,
		];
		this.webhookUrls = allCandidates.filter(isValidDiscordWebhookUrl);
		this.webhookUrl = this.webhookUrls[0] || null;
		this.timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;
		this.healthCheckTimeoutMs = config.healthCheckTimeoutMs || DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
		this.healthCheckCacheMs = config.healthCheckCacheMs || DEFAULT_HEALTH_CHECK_CACHE_MS;
		this.maxUnhealthyDurationMs = config.maxUnhealthyDurationMs || DEFAULT_MAX_UNHEALTHY_DURATION_MS;
		this.rotationStrategy = ROTATION_STRATEGIES.has(config.rotationStrategy)
			? config.rotationStrategy
			: 'round-robin';
		this.logger = config.logger;
		this.urlShortener = config.urlShortener || null;
		this.formatter = config.formatter || new WhatsAppMarkdownFormatter({
			logger: this.logger,
			urlShortener: this.urlShortener,
		});
		if (config.formatter && !this.formatter.urlShortener && this.urlShortener) {
			this.formatter.urlShortener = this.urlShortener;
		}
		this.enabled = false;
		this.rotationIndex = 0;
		this.healthState = new Map();
		this._configMaxRetries = config.maxRetries;
		this._configFallbackRetryDelayMs = config.fallbackRetryDelayMs;
		this._configMaxRetryDelayMs = config.maxRetryDelayMs;
		this._configMaxTotalRetryWaitMs = config.maxTotalRetryWaitMs;
		this.sourceRoutingEnabled = config.sourceRoutingEnabled !== undefined
			? Boolean(config.sourceRoutingEnabled)
			: process.env.ENABLE_DISCORD_SOURCE_ROUTING === 'true';
		this.sourceRoutes = config.sourceRoutes !== undefined
			? config.sourceRoutes
			: parseDiscordSourceRouting(process.env.DISCORD_SOURCE_ROUTING_JSON, this.logger);
		this._healthCheckInFlight = null;
	}

	get maxRetries() {
		if (this._maxRetries !== undefined) return this._maxRetries;
		if (this._configMaxRetries !== undefined) return this._configMaxRetries;
		return getRuntimeConfig().DISCORD_MAX_RETRIES;
	}

	set maxRetries(val) {
		this._maxRetries = val;
	}

	get fallbackRetryDelayMs() {
		if (this._fallbackRetryDelayMs !== undefined) return this._fallbackRetryDelayMs;
		if (this._configFallbackRetryDelayMs !== undefined) return this._configFallbackRetryDelayMs;
		return getRuntimeConfig().DISCORD_FALLBACK_RETRY_DELAY_MS;
	}

	set fallbackRetryDelayMs(val) {
		this._fallbackRetryDelayMs = val;
	}

	get maxRetryDelayMs() {
		if (this._maxRetryDelayMs !== undefined) return this._maxRetryDelayMs;
		if (this._configMaxRetryDelayMs !== undefined) return this._configMaxRetryDelayMs;
		return getRuntimeConfig().DISCORD_MAX_RETRY_DELAY_MS;
	}

	set maxRetryDelayMs(val) {
		this._maxRetryDelayMs = val;
	}

	get maxTotalRetryWaitMs() {
		if (this._maxTotalRetryWaitMs !== undefined) return this._maxTotalRetryWaitMs;
		if (this._configMaxTotalRetryWaitMs !== undefined) return this._configMaxTotalRetryWaitMs;
		return getRuntimeConfig().DISCORD_MAX_TOTAL_RETRY_WAIT_MS;
	}

	set maxTotalRetryWaitMs(val) {
		this._maxTotalRetryWaitMs = val;
	}

	async validate() {
		if (process.env.ENABLE_DISCORD_ALERTS !== 'true') {
			this.enabled = false;
			return { valid: true, message: 'Discord disabled via env' };
		}

		if (!this.webhookUrls.length) {
			this.enabled = false;
			return { valid: false, message: 'Missing DISCORD_WEBHOOK_URL or DISCORD_WEBHOOK_URLS' };
		}

		let probeResult = [];
		try {
			probeResult = await this.probeHealth({ force: true });
		} catch (error) {
			this.logger?.warn?.(`Discord health probe failed during validate: ${error.message}`);
		}

		const anyHealthy = probeResult.some((entry) => entry.healthy);
		if (probeResult.length && !anyHealthy) {
			this.logger?.warn?.(
				`All ${probeResult.length} Discord webhooks failed startup health probe; service will stay enabled and degrade to per-request probes.`,
			);
		}

		this.enabled = true;
		const result = { valid: true, message: 'Discord configured' };
		if (probeResult.length) {
			result.webhooks = probeResult;
		}
		return result;
	}

	isEnabled() {
		return this.enabled;
	}

	async probeHealth({ force = false } = {}) {
		if (!this.webhookUrls.length) return [];
		if (!force && this._healthCheckInFlight) {
			return this._healthCheckInFlight;
		}

		const probe = async () => {
			const now = Date.now();
			const results = [];
			for (const url of this.webhookUrls) {
				const cached = this.healthState.get(url);
				if (!force && cached && now - cached.checkedAt < this.healthCheckCacheMs) {
					results.push({ url, ...cached.summary });
					continue;
				}
				const summary = await this.probeSingleWebhook(url);
				this.healthState.set(url, { checkedAt: now, summary });
				results.push({ url, ...summary });
			}
			return results;
		};

		const inFlight = probe().finally(() => {
			this._healthCheckInFlight = null;
		});
		this._healthCheckInFlight = inFlight;
		return inFlight;
	}

	async probeSingleWebhook(url) {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), this.healthCheckTimeoutMs);
		try {
			const response = await fetch(url, {
				method: 'GET',
				signal: controller.signal,
			});
			if (!response || typeof response.status !== 'number') {
				return {
					healthy: false,
					statusCode: null,
					checkedAt: Date.now(),
					error: 'invalid probe response',
					lastError: 'invalid probe response',
				};
			}
			const isHealthy = response.ok || response.status === 405;
			const errorText = isHealthy ? undefined : `HTTP ${response.status}`;
			return {
				healthy: isHealthy,
				statusCode: response.status,
				checkedAt: Date.now(),
				error: errorText,
				lastError: errorText,
			};
		} catch (error) {
			const errMessage = error.name === 'AbortError' ? 'probe timeout' : (error?.message || String(error));
			return {
				healthy: false,
				statusCode: null,
				checkedAt: Date.now(),
				error: errMessage,
				lastError: errMessage,
			};
		} finally {
			clearTimeout(timeoutId);
		}
	}

	getHealthyWebhookUrls() {
		if (!this.webhookUrls.length) return [];
		const now = Date.now();
		const candidates = [];
		for (const url of this.webhookUrls) {
			const state = this.healthState.get(url);
			if (!state || state.summary.healthy) {
				candidates.push(url);
				continue;
			}
			const summaryCheckedAt = state.summary.checkedAt || state.checkedAt || 0;
			if (now - summaryCheckedAt > this.maxUnhealthyDurationMs) {
				candidates.push(url);
			}
		}
		return candidates.length ? candidates : this.webhookUrls.slice();
	}

	pickNextWebhookUrl() {
		const candidates = this.getHealthyWebhookUrls();
		if (!candidates.length) return this.webhookUrl;
		if (this.rotationStrategy === 'random') {
			const index = Math.floor(Math.random() * candidates.length);
			return candidates[index];
		}
		const index = this.rotationIndex % candidates.length;
		this.rotationIndex = (this.rotationIndex + 1) % candidates.length;
		return candidates[index];
	}

	recordWebhookOutcome(url, success, error) {
		if (!url) return;
		const previous = this.healthState.get(url) || {};
		const summary = { ...previous.summary, checkedAt: Date.now() };
		if (success) {
			summary.healthy = true;
			summary.lastError = undefined;
			summary.error = undefined;
			summary.lastSuccessAt = Date.now();
		} else {
			summary.healthy = false;
			summary.lastError = error?.message || error || 'unknown error';
			summary.lastFailureAt = Date.now();
		}
		this.healthState.set(url, { checkedAt: Date.now(), summary });
	}

	getStatus() {
		return {
			enabled: this.enabled,
			rotationStrategy: this.rotationStrategy,
			webhookCount: this.webhookUrls.length,
			webhooks: this.webhookUrls.map((url) => {
				const state = this.healthState.get(url);
				return {
					url,
					healthy: state ? state.summary.healthy : true,
					lastError: state?.summary?.lastError,
					lastCheckedAt: state?.checkedAt || null,
					lastSuccessAt: state?.summary?.lastSuccessAt || null,
					lastFailureAt: state?.summary?.lastFailureAt || null,
				};
			}),
			healthCheckTimeoutMs: this.healthCheckTimeoutMs,
			healthCheckCacheMs: this.healthCheckCacheMs,
		};
	}

	/**
	 * Check if Discord is configured for alert delivery by operator intent.
	 * Requires the ENABLE_DISCORD_ALERTS flag and a webhook URL.
	 * @returns {boolean}
	 */
	isConfigured() {
		return (
			process.env.ENABLE_DISCORD_ALERTS === 'true' &&
			Boolean(
				this.webhookUrl ||
				process.env.DISCORD_WEBHOOK_URL ||
				(this.webhookUrls && this.webhookUrls.length > 0) ||
				process.env.DISCORD_WEBHOOK_URLS,
			)
		);
	}

	async send(alert = {}, options = {}) {
		const startedAt = Date.now();
		let totalAttempts = 0;
		const abortResult = (attemptCount = totalAttempts) => ({
			success: false,
			channel: 'discord',
			error: options.signal?.reason?.message || options.signal?.reason || 'Operation aborted',
			aborted: true,
			attemptCount,
			durationMs: Date.now() - startedAt,
		});
		try {
			this._logChartAttachmentSkipped(alert);
			if (options.signal?.aborted) {
				return abortResult(0);
			}

			const overrideUrl = alert.discordWebhookUrl;
			if (overrideUrl) {
				if (!isValidDiscordWebhookUrl(overrideUrl)) {
					return {
						success: false,
						channel: 'discord',
						error: 'Invalid DISCORD_WEBHOOK_URL override',
						attemptCount: 0,
						durationMs: Date.now() - startedAt,
					};
				}
				const content = await this.formatAlert(alert, options);
				if (options.signal?.aborted) return abortResult(0);
				const overrideResult = await this.sendWithWebhookUrl(alert, overrideUrl, options, startedAt, content);
				return {
					...overrideResult,
					routeKey: 'per-request',
				};
			}

			const routingResult = this._resolveWebhookUrl(alert);
			const routeKey = routingResult.routeKey;

			let targetWebhookUrl = null;
			if (routingResult.webhookUrl && routingResult.routeKey && routingResult.routeKey !== 'default') {
				targetWebhookUrl = routingResult.webhookUrl;
			}

			if (targetWebhookUrl) {
				const content = await this.formatAlert(alert, options);
				if (options.signal?.aborted) return abortResult(0);
				const routeResult = await this.sendWithWebhookUrl(alert, targetWebhookUrl, options, startedAt, content);
				return {
					...routeResult,
					routeKey,
				};
			}

			const candidates = this.getHealthyWebhookUrls();
			if (!candidates.length) {
				return {
					success: false,
					channel: 'discord',
					error: 'Missing DISCORD_WEBHOOK_URL',
					attemptCount: 0,
					durationMs: Date.now() - startedAt,
				};
			}

			const content = await this.formatAlert(alert, options);
			if (options.signal?.aborted) return abortResult(0);

			let lastResult = null;
			let hadAmbiguousAttempt = false;
			const tried = new Set();
			for (let attempt = 0; attempt < candidates.length; attempt += 1) {
				if (options.signal?.aborted) {
					return {
						...abortResult(),
						...(hadAmbiguousAttempt ? { ambiguous: true } : {}),
					};
				}
				const url = this.pickNextWebhookUrl();
				if (!url || tried.has(url)) break;
				tried.add(url);
				const result = await this.sendWithWebhookUrl(alert, url, options, startedAt, content);
				totalAttempts += result.attemptCount || 0;
				lastResult = result;
				if (result.success) {
					return {
						...result,
						attemptCount: totalAttempts,
						routeKey,
					};
				}
				if (isAmbiguousDiscordResult(result)) {
					hadAmbiguousAttempt = true;
				}
				if (options.signal?.aborted || result.aborted) {
					return {
						...result,
						...abortResult(totalAttempts),
						...(hadAmbiguousAttempt ? { ambiguous: true } : {}),
						routeKey,
					};
				}
				if (result.statusCode === 429) {
					return {
						...result,
						...(hadAmbiguousAttempt ? { ambiguous: true } : {}),
						attemptCount: totalAttempts,
						routeKey,
					};
				}
			}

			return lastResult
				? {
					...lastResult,
					...(hadAmbiguousAttempt ? { ambiguous: true } : {}),
					attemptCount: totalAttempts,
					routeKey,
				}
				: {
					success: false,
					channel: 'discord',
					error: 'All Discord webhooks failed',
					...(hadAmbiguousAttempt ? { ambiguous: true } : {}),
					attemptCount: totalAttempts,
					durationMs: Date.now() - startedAt,
					routeKey,
				};
		} catch (error) {
			this.logger?.error?.(`Failed to send to Discord: ${error.message}`);
			return {
				success: false,
				channel: 'discord',
				error: error.message,
				attemptCount: totalAttempts,
				durationMs: Date.now() - startedAt,
			};
		}
	}

	_resolveWebhookUrl(alert = {}) {
		if (alert.discordWebhookUrl) {
			return { webhookUrl: alert.discordWebhookUrl, routeKey: 'per-request' };
		}

		if (!this.sourceRoutingEnabled) {
			return { webhookUrl: this.webhookUrl, routeKey: null };
		}

		if (!this.sourceRoutes || Object.keys(this.sourceRoutes).length === 0) {
			return { webhookUrl: this.webhookUrl, routeKey: null };
		}

		return resolveDiscordWebhookForAlert(
			alert,
			this.sourceRoutes,
			this.webhookUrl,
			this.logger,
		);
	}

	getSourceRoutingStatus() {
		const aggregate = getDiscordSourceRoutingAggregateStats();
		return {
			enabled: this.sourceRoutingEnabled,
			routesConfigured: this.sourceRoutes ? Object.keys(this.sourceRoutes).length : 0,
			decisions: aggregate.decisions,
			fallbacks: aggregate.fallbacks,
		};
	}

	async sendWithWebhookUrl(alert, webhookUrl, options = {}, startedAt = Date.now(), formattedContent) {
		const content = formattedContent ?? await this.formatAlert(alert, options);
		const chunks = splitMessageIntoChunks(content, DISCORD_MESSAGE_LIMIT);
		const isChunked = chunks.length > 1;
		const resumeFromChunk = Number.isInteger(options.startChunk) && options.startChunk > 0
			? Math.min(options.startChunk, chunks.length - 1)
			: 0;
		const messageIds = [];
		let totalAttempts = 0;

		for (let index = resumeFromChunk; index < chunks.length; index += 1) {
			const result = await this.sendChunk(chunks[index], webhookUrl, options.signal);
			totalAttempts += result.attemptCount || 0;
			if (!result.success) {
				this.recordWebhookOutcome(webhookUrl, false, result.error);
				if (result.statusCode === 429) {
					return {
						...result,
						attemptCount: totalAttempts,
						durationMs: Date.now() - startedAt,
						messageIds,
						messageCount: messageIds.length,
						...(isChunked ? {
							splitMessageCount: chunks.length,
							failedPart: index + 1,
							resumedFromChunk: resumeFromChunk,
						} : {}),
					};
				}
				return {
					...result,
					attemptCount: totalAttempts,
					durationMs: Date.now() - startedAt,
					messageIds,
					messageCount: messageIds.length,
					...(isChunked ? {
						splitMessageCount: chunks.length,
						failedPart: index + 1,
						resumedFromChunk: resumeFromChunk,
					} : {}),
				};
			}
			messageIds.push(result.messageId);
		}

		this.recordWebhookOutcome(webhookUrl, true);
		return {
			success: true,
			channel: 'discord',
			messageId: messageIds.join(','),
			messageIds,
			messageCount: messageIds.length,
			attemptCount: totalAttempts,
			durationMs: Date.now() - startedAt,
			...(isChunked ? {
				splitMessageCount: chunks.length,
				resumedFromChunk: resumeFromChunk,
			} : {}),
		};
	}

	getExecutionUrl(webhookUrl = this.webhookUrl) {
		const targetUrl = webhookUrl || this.webhookUrl;
		if (!targetUrl) return '';
		return targetUrl.includes('?')
			? `${targetUrl}&wait=true`
			: `${targetUrl}?wait=true`;
	}

	/**
	 * Discord webhooks accept only remote image URLs in `embeds[].image`; there is
	 * no inline-upload path. Rather than inventing a temporary-bucket dependency
	 * for one notification channel, chart attachments are explicitly skipped here
	 * and the text-only payload is delivered unchanged. This log line is the
	 * documented "chart attachment skipped: discord" behavior.
	 * @private
	 */
	_logChartAttachmentSkipped(alert = {}) {
		if (alert.chartBars?.length && process.env.ENABLE_CHART_ATTACHMENTS === 'true') {
			this.logger?.debug?.('chart attachment skipped: discord has no inline image upload path');
		}
	}

	async formatAlert(alert = {}, options = {}) {
		const signalClass = alert.signalClass || (alert.enriched && typeof alert.enriched === 'object' ? alert.enriched.signalClass : undefined);
		const session = alert.session || (alert.enriched && typeof alert.enriched === 'object' ? alert.enriched.session : undefined);
		const formatOptions = { signalClass, session };
		if (options.signal) formatOptions.signal = options.signal;
		if (alert.enriched && typeof alert.enriched === 'object') {
			return await this.formatter.formatEnriched(alert.enriched, formatOptions);
		}

		return typeof alert.text === 'string'
			? this.formatter.format(alert.text, formatOptions)
			: '';
	}

	extractRetryAfterMs(response, bodyText) {
		let retryHeader = null;
		if (response && response.headers) {
			if (typeof response.headers.get === 'function') {
				retryHeader = response.headers.get('retry-after') || response.headers.get('Retry-After');
			} else if (typeof response.headers === 'object') {
				retryHeader = response.headers['retry-after'] || response.headers['Retry-After'];
			}
		}

		if (retryHeader) {
			const parsed = parseFloat(retryHeader);
			if (!Number.isNaN(parsed) && parsed > 0) {
				return parsed < 500 ? Math.round(parsed * 1000) : Math.round(parsed);
			}
			const dateMs = Date.parse(retryHeader);
			if (!Number.isNaN(dateMs)) {
				const diffMs = dateMs - Date.now();
				if (diffMs > 0) {
					return Math.round(diffMs);
				}
			}
		}

		if (bodyText) {
			try {
				const json = JSON.parse(bodyText);
				const val = json.retry_after ?? json.retryAfter;
				if (typeof val === 'number' && val > 0) {
					return val < 500 ? Math.round(val * 1000) : Math.round(val);
				}
				if (typeof val === 'string') {
					const parsed = parseFloat(val);
					if (!Number.isNaN(parsed) && parsed > 0) {
						return parsed < 500 ? Math.round(parsed * 1000) : Math.round(parsed);
					}
				}
			} catch (_) {
				// Ignore non-JSON body
			}
		}

		return this.fallbackRetryDelayMs;
	}

	async sendChunk(content, webhookUrl = this.webhookUrl, signal) {
		let attempt = 0;
		let totalWaitMs = 0;

		while (attempt <= this.maxRetries) {
			if (signal?.aborted) {
				return {
					success: false,
					channel: 'discord',
					error: signal.reason?.message || signal.reason || 'Operation aborted',
					aborted: true,
				};
			}
			attempt++;
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
			const forwardAbort = () => controller.abort(signal.reason);
			signal?.addEventListener('abort', forwardAbort, { once: true });

			try {
				const response = await fetch(this.getExecutionUrl(webhookUrl), {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ content }),
					signal: controller.signal,
				});

				if (response.ok) {
					const data = await response.json();
					return {
						success: true,
						channel: 'discord',
						messageId: data.id || 'discord-webhook',
						attemptCount: attempt,
					};
				}

				const errorText = await response.text();

				if (response.status !== 429) {
					return {
						success: false,
						channel: 'discord',
						error: `Discord webhook ${response.status}: ${errorText}`,
						statusCode: response.status,
						attemptCount: attempt,
					};
				}

				if (attempt > this.maxRetries) {
					return {
						success: false,
						channel: 'discord',
						error: `Discord webhook 429: ${errorText}`,
						statusCode: 429,
						attemptCount: attempt,
					};
				}

				const requiredDelayMs = this.extractRetryAfterMs(response, errorText);

				if (requiredDelayMs > this.maxRetryDelayMs) {
					this.logger?.warn?.(
						`Discord 429 retry delay (${requiredDelayMs}ms) exceeds max retry delay limit (${this.maxRetryDelayMs}ms). Aborting retries.`,
					);
					return {
						success: false,
						channel: 'discord',
						error: `Discord webhook 429: ${errorText}`,
						statusCode: 429,
						attemptCount: attempt,
					};
				}

				if (totalWaitMs + requiredDelayMs > this.maxTotalRetryWaitMs) {
					this.logger?.warn?.(
						`Discord 429 retry delay (${requiredDelayMs}ms) exceeds remaining total wait budget (${this.maxTotalRetryWaitMs - totalWaitMs}ms). Aborting retries.`,
					);
					return {
						success: false,
						channel: 'discord',
						error: `Discord webhook 429: ${errorText}`,
						statusCode: 429,
						attemptCount: attempt,
					};
				}

				this.logger?.warn?.(
					`Discord webhook rate limited (429). Retrying in ${requiredDelayMs}ms (attempt ${attempt}/${this.maxRetries + 1})...`,
				);

				await sleepWithSignal(requiredDelayMs, signal);
				totalWaitMs += requiredDelayMs;
			} catch (error) {
				if (signal?.aborted) {
					return {
						success: false,
						channel: 'discord',
						error: signal.reason?.message || signal.reason || 'Operation aborted',
						aborted: true,
						attemptCount: attempt,
					};
				}
				if (error && error.name === 'AbortError') {
					return {
						success: false,
						channel: 'discord',
						error: 'Discord webhook request timeout',
						category: 'TIMEOUT',
						attemptCount: attempt,
					};
				}

				throw error;
			} finally {
				clearTimeout(timeoutId);
				signal?.removeEventListener('abort', forwardAbort);
			}
		}

		return {
			success: false,
			channel: 'discord',
			error: 'Discord webhook 429 retries exhausted',
			statusCode: 429,
			attemptCount: attempt,
		};
	}
}

module.exports = DiscordService;
