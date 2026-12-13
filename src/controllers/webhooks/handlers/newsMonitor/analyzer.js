/**
 * News Analyzer Orchestrator
 * Manages parallel symbol analysis with timeout handling
 * Integrates Gemini, Binance, and notification services
 * 003-news-monitor: User Stories 1-6
 */

const { analyzeNewsForSymbol } = require('../../../../services/grounding/gemini');
const { getCacheInstance } = require('./cache');
const classifierDevClient = require('../../../../services/classifierDevClient');
const { getEnrichmentService } = require('../../../../services/inference/enrichmentService');
const { getRuntimeConfig } = require('../../../../services/remoteConfig/RemoteConfigService');
const { AnalysisStatus, EventCategory } = require('./constants');
const {
	getVolumeTracker,
	parseNewsMaxAlertsPerBatch,
	parseNewsMaxAlertsPerWindow,
	parseNewsMaxAlertsPerWindowMs,
} = require('./volumeTracker');
const { ENABLE_NEWS_MONITOR_TEST_MODE } = require('../../../../services/grounding/config');
const { getGroundingModelName } = require('../../../../services/grounding/runtimeModels');
const geminiQuotaManager = require('../../../../services/grounding/geminiQuotaManager');
const geminiPriceService = require('../../../../services/grounding/geminiPriceService');
const { getPromptService, PromptKeys } = require('../../../../services/prompts');
const { smartEscapeMarkdownV2 } = require('../../../../services/notification/formatters/markdownV2Formatter');
const { MainClient } = require('binance');
const { createHash } = require('node:crypto');
const { TokenUsageTracker } = require('../../../../lib/tokenUsage');
const {
	sendWithNotificationRouting,
	getRequestedChannels,
	validateNotificationRouting,
} = require('../../../../services/notification/requestRouting');
const MarkdownV2Formatter = require('../../../../services/notification/formatters/markdownV2Formatter');
const {
	isEnabled: isNarrativeClusteringEnabled,
	clusterAlerts,
	attachNarrativeClusterToAlert,
	buildConsolidatedStoryAlert,
} = require('../../../../services/newsMonitor/narrativeClustering');


const promptService = getPromptService();
const CLASSIFIER_EVENT_INSTRUCTIONS = [
	'Classify whether this asset headline describes a specific, material financial event.',
	'price_surge means an event credibly associated with a significant price increase; price_decline means a significant decrease.',
	'public_figure means a market-moving statement or action by a public figure or company leader.',
	'regulatory means a law, regulator, or policy action affecting the asset or market.',
	'none means the headline does not describe a material financial event.',
].join(' ');

const markdownV2Formatter = new MarkdownV2Formatter();

// Placeholder for NotificationManager - will be injected
let notificationManager = null;

// Binance client singleton
let binanceClient = null;

function resolveBinanceBaseUrl() {
	const configured = process.env.BINANCE_DATA_BASE_URL;
	if (typeof configured === 'string' && configured.trim() !== '') {
		const trimmed = configured.trim();
		if (/^https?:\/\//i.test(trimmed)) {
			return trimmed;
		}
		console.warn(
			`[newsMonitor/analyzer] Ignoring BINANCE_DATA_BASE_URL="${configured}" — must be an http(s) URL. Falling back to https://api.binance.com.`,
		);
	}
	return 'https://api.binance.com';
}

function getBinanceClient() {
	if (!binanceClient) {
		const clientOptions = {
			beautifyResponses: true,
		};
		const baseUrl = resolveBinanceBaseUrl();
		if (baseUrl) {
			clientOptions.baseUrl = baseUrl;
		}
		binanceClient = new MainClient(clientOptions);
	}
	return binanceClient;
}

function setNotificationManager(manager) {
	notificationManager = manager;
}

function getNotificationManager() {
	return notificationManager;
}

const ROUTING_IDENTITY_FIELDS = {
	telegram: 'telegramChatId',
	whatsapp: 'whatsappChatId',
	discord: 'discordWebhookFingerprint',
};

function hashDiscordWebhook(webhookUrl) {
	if (typeof webhookUrl !== 'string' || webhookUrl.length === 0) {
		return undefined;
	}
	return createHash('sha256').update(webhookUrl).digest('hex');
}

function getChannelDefaultDestination(notificationMgr, channel) {
	const service = notificationMgr?.channels?.get(channel);
	if (channel === 'telegram') return service?.chatId;
	if (channel === 'whatsapp') return service?.chatId;
	if (channel === 'discord') return service?.webhookUrl;
	return undefined;
}

function getRoutingDestination(notificationMgr, routing = {}, channel) {
	if (channel === 'discord') {
		if (typeof routing.discordWebhookFingerprint === 'string') return routing.discordWebhookFingerprint;
		return hashDiscordWebhook(routing.discordWebhookUrl || getChannelDefaultDestination(notificationMgr, channel));
	}

	if (channel === 'telegram') {
		const chatId = (typeof routing.telegramChatId === 'string' && routing.telegramChatId)
			? routing.telegramChatId
			: getChannelDefaultDestination(notificationMgr, channel);
		if (!chatId) return undefined;
		const threadId = (typeof routing.telegramThreadId === 'number' && Number.isSafeInteger(routing.telegramThreadId))
			? routing.telegramThreadId
			: undefined;
		return threadId !== undefined ? `${chatId}:${threadId}` : String(chatId);
	}

	const field = ROUTING_IDENTITY_FIELDS[channel];
	if (field && typeof routing[field] === 'string') return routing[field];
	return getChannelDefaultDestination(notificationMgr, channel);
}

function getStoredRoutingIdentity(routing = {}, channel) {
	if (channel === 'discord') {
		return routing.discordWebhookFingerprint || hashDiscordWebhook(routing.discordWebhookUrl);
	}
	if (channel === 'telegram') {
		const chatId = routing.telegramChatId;
		if (!chatId) return undefined;
		const threadId = (typeof routing.telegramThreadId === 'number' && Number.isSafeInteger(routing.telegramThreadId))
			? routing.telegramThreadId
			: undefined;
		return threadId !== undefined ? `${chatId}:${threadId}` : String(chatId);
	}
	return routing[ROUTING_IDENTITY_FIELDS[channel]];
}

function getCachedRoutingMetadata(routing = {}, previousRouting = {}, notificationMgr) {
	const isRequestedChannel = (channel) => !Array.isArray(routing.channels) || routing.channels.includes(channel);
	const getIdentity = (channel) => isRequestedChannel(channel)
		? getRoutingDestination(notificationMgr, routing, channel)
		: getStoredRoutingIdentity(previousRouting, channel);
	const metadata = {};
	if (Array.isArray(routing.channels)) {
		metadata.channels = [...routing.channels];
	}
	for (const [channel, field] of Object.entries(ROUTING_IDENTITY_FIELDS)) {
		const identity = getIdentity(channel);
		if (identity !== undefined) {
			metadata[field] = identity;
		}
	}
	const threadId = typeof routing.telegramThreadId === 'number'
		? routing.telegramThreadId
		: (typeof previousRouting.telegramThreadId === 'number' ? previousRouting.telegramThreadId : undefined);
	if (threadId !== undefined) {
		metadata.telegramThreadId = threadId;
	}
	return metadata;
}

function getCachedRedeliveryChannels(notificationMgr, cachedEntry = {}, routing = {}) {
	if (!notificationMgr) {
		return [];
	}

	const requestedChannels = getRequestedChannels(notificationMgr, routing);
	const cachedResults = new Map(
		(Array.isArray(cachedEntry.deliveryResults) ? cachedEntry.deliveryResults : [])
			.filter((result) => result && result.channel)
			.map((result) => [result.channel, result]),
	);

	return requestedChannels.filter((channel) => {
		const cachedResult = cachedResults.get(channel);
		const destinationDiffers = getRoutingDestination(notificationMgr, cachedEntry.routing, channel)
			!== getRoutingDestination(notificationMgr, routing, channel);
		return !cachedResult || !cachedResult.success || destinationDiffers;
	});
}

function getActiveCachedDeliveryResults(
	cachedEntry = {},
	requestedChannels = [],
	retryChannels = [],
	routing = {},
	notificationMgr,
) {
	const requestedSet = new Set(requestedChannels);
	const retrySet = new Set(retryChannels);

	return (Array.isArray(cachedEntry.deliveryResults) ? cachedEntry.deliveryResults : [])
		.filter((result) => {
			if (!result || !requestedSet.has(result.channel)) {
				return false;
			}
			if (!retrySet.has(result.channel)) {
				return true;
			}
			return getRoutingDestination(notificationMgr, cachedEntry.routing, result.channel)
				=== getRoutingDestination(notificationMgr, routing, result.channel);
		});
}

function mergeDeliveryResults(cachedResults = [], retryResults = [], requestedChannels = []) {
	const resultByChannel = new Map();
	for (const result of [...cachedResults, ...retryResults]) {
		if (result && result.channel) {
			resultByChannel.set(result.channel, result);
		}
	}

	return requestedChannels
		.map((channel) => resultByChannel.get(channel))
		.filter(Boolean);
}

function parseNewsTimeoutMs(value, fallback = 30000) {
	if (value === undefined) {
		return fallback;
	}
	const str = String(value).trim();
	if (str === '') {
		return fallback;
	}
	if (!/^\d+$/.test(str)) {
		console.warn('[Analyzer] Invalid NEWS_TIMEOUT_MS configuration, using default');
		return fallback;
	}
	const parsed = Number(str);
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
		console.warn('[Analyzer] Invalid NEWS_TIMEOUT_MS configuration, using default');
		return fallback;
	}
	return parsed;
}

function parseNewsAlertThreshold(value, fallback = 0.7) {
	if (value === undefined) {
		return fallback;
	}
	const str = String(value).trim();
	if (str === '') {
		return fallback;
	}
	if (!/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(str)) {
		console.warn('[Analyzer] Invalid NEWS_ALERT_THRESHOLD configuration, using default');
		return fallback;
	}
	const parsed = Number(str);
	if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
		console.warn('[Analyzer] Invalid NEWS_ALERT_THRESHOLD configuration, using default');
		return fallback;
	}
	return parsed;
}

function isGeminiQuotaError(error) {
	return geminiQuotaManager.isQuotaError(error);
}

function getQuotaRetryDelayMs(error, attempt, baseDelayMs) {
	return geminiQuotaManager.extractRetryDelayMs(error, attempt, baseDelayMs);
}

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function getKlineClose(kline) {
	if (typeof kline === 'object' && kline !== null && !Array.isArray(kline)) {
		return parseFloat(kline.close);
	}
	if (Array.isArray(kline)) {
		return parseFloat(kline[4]);
	}
	return 0;
}

function getKlineCloseTime(kline) {
	if (typeof kline === 'object' && kline !== null && !Array.isArray(kline)) {
		return Number(kline.closeTime);
	}
	if (Array.isArray(kline)) {
		return Number(kline[6]);
	}
	return NaN;
}

function getKlineVolume(kline) {
	if (typeof kline === 'object' && kline !== null && !Array.isArray(kline)) {
		return parseFloat(kline.volume);
	}
	if (Array.isArray(kline)) {
		return parseFloat(kline[5]);
	}
	return 0;
}

function isKlineOpen(kline, now = Date.now()) {
	if (!kline) {
		return false;
	}

	if (typeof kline === 'object' && !Array.isArray(kline)) {
		if (typeof kline.isClosed === 'boolean') return !kline.isClosed;
		if (typeof kline.closed === 'boolean') return !kline.closed;
		if (typeof kline.open === 'boolean') return kline.open;
		if (typeof kline.isComplete === 'boolean') return !kline.isComplete;

		const closeTime = Number(kline.closeTime);
		if (Number.isFinite(closeTime) && closeTime > 0) {
			return now <= closeTime;
		}

		const openTime = Number(kline.openTime);
		if (Number.isFinite(openTime) && openTime > 0) {
			return now < openTime + 3600000;
		}

		return false;
	}

	if (Array.isArray(kline)) {
		const closeTime = Number(kline[6]);
		if (Number.isFinite(closeTime) && closeTime > 0) {
			return now <= closeTime;
		}

		const openTime = Number(kline[0]);
		if (Number.isFinite(openTime) && openTime > 0) {
			return now < openTime + 3600000;
		}

		return false;
	}

	return false;
}

function calculateVolumeRatio(klines, options = {}) {
	if (!Array.isArray(klines) || klines.length < 2) {
		return null;
	}

	const now = typeof options === 'number' ? options : (options && options.now) || Date.now();

	let completedKlines = klines;
	while (completedKlines.length > 0 && isKlineOpen(completedKlines[completedKlines.length - 1], now)) {
		completedKlines = completedKlines.slice(0, completedKlines.length - 1);
	}

	if (completedKlines.length < 2) {
		return null;
	}

	const latestVolume = getKlineVolume(completedKlines[completedKlines.length - 1]);
	const previousKlines = completedKlines.slice(0, completedKlines.length - 1);
	const sumPreviousVolume = previousKlines.reduce((sum, k) => sum + getKlineVolume(k), 0);
	const avgPreviousVolume = sumPreviousVolume / previousKlines.length;

	if (avgPreviousVolume <= 0) {
		return null;
	}

	const ratio = latestVolume / avgPreviousVolume;
	return Math.round(ratio * 100) / 100;
}

function calculateRSI(closes, period = 14) {
	if (!Array.isArray(closes) || closes.length <= period) {
		return null;
	}

	const changes = [];
	for (let i = 1; i < closes.length; i++) {
		changes.push(closes[i] - closes[i - 1]);
	}

	let gainSum = 0;
	let lossSum = 0;

	for (let i = 0; i < period; i++) {
		const change = changes[i];
		if (change > 0) {
			gainSum += change;
		} else {
			lossSum += Math.abs(change);
		}
	}

	let avgGain = gainSum / period;
	let avgLoss = lossSum / period;

	for (let i = period; i < changes.length; i++) {
		const change = changes[i];
		const gain = change > 0 ? change : 0;
		const loss = change < 0 ? Math.abs(change) : 0;

		avgGain = (avgGain * (period - 1) + gain) / period;
		avgLoss = (avgLoss * (period - 1) + loss) / period;
	}

	if (avgLoss === 0) {
		return 100;
	}

	const rs = avgGain / avgLoss;
	const rsi = 100 - (100 / (1 + rs));
	return Math.round(rsi * 10) / 10;
}

class NewsAnalyzer {
	constructor(options = {}) {
		this.cache = getCacheInstance();
		this.enrichmentService = getEnrichmentService();
		this.volumeTracker = options.volumeTracker || getVolumeTracker();
		// Do NOT store notificationManager in constructor - get it dynamically
		// to handle delayed initialization in tests and app startup

		this.enableBinance = process.env.ENABLE_BINANCE_PRICE_CHECK === 'true';
	}

	get timeout() {
		return this._timeoutOverride ?? parseNewsTimeoutMs(getRuntimeConfig().NEWS_TIMEOUT_MS);
	}

	set timeout(value) {
		this._timeoutOverride = value;
	}

	get alertThreshold() {
		return this._alertThresholdOverride ?? parseNewsAlertThreshold(getRuntimeConfig().NEWS_ALERT_THRESHOLD);
	}

	set alertThreshold(value) {
		this._alertThresholdOverride = value;
	}

	get geminiConcurrency() {
		return getRuntimeConfig().NEWS_GEMINI_CONCURRENCY;
	}

	get geminiQuotaMaxRetries() {
		return getRuntimeConfig().NEWS_GEMINI_QUOTA_MAX_RETRIES;
	}

	get geminiQuotaRetryBaseMs() {
		return getRuntimeConfig().NEWS_GEMINI_QUOTA_RETRY_BASE_MS;
	}

	calculateAdjustedConfidence(baseConfidence, marketContext) {
		if (!marketContext || (typeof marketContext.volumeRatio !== 'number' && typeof marketContext.rsi !== 'number')) {
			return baseConfidence;
		}

		let confidence = baseConfidence;

		if (typeof marketContext.volumeRatio === 'number') {
			if (marketContext.volumeRatio > 1.5) {
				confidence += 0.10;
			} else if (marketContext.volumeRatio < 1.0) {
				confidence -= 0.10;
			}
		}

		if (typeof marketContext.rsi === 'number') {
			if (marketContext.rsi >= 40 && marketContext.rsi <= 65) {
				confidence += 0.05;
			} else if (marketContext.rsi > 75) {
				confidence -= 0.15;
			} else if (marketContext.rsi < 25) {
				confidence -= 0.15;
			}
		}

		return Math.min(1.0, Math.max(0.0, Math.round(confidence * 100) / 100));
	}

	/**
   * Analyze multiple symbols in parallel
   * Returns results even if some timeout or error
   * @param {string[]} symbols - Financial symbols to analyze
   * @param {string} requestId - Correlation ID for tracing
   * @returns {Promise<Object[]>} Array of AnalysisResult objects
   */
	async analyzeSymbols(symbols, requestId, tokenUsage, routing = {}, options = {}) {
		const limit = Math.min(this.geminiConcurrency, symbols.length);
		const results = [];
		let nextIndex = 0;
		const batchStartedAt = Date.now();

		// Preserve the configured analysis budget; delivery gets a separate bounded deadline.
		const totalTimeout = options.timeout ?? this.timeout;
		const deliveryBudgetMs = options.deliveryBudgetMs ?? Math.floor(totalTimeout / 3);
		const configuredAnalysisDeadline = batchStartedAt + totalTimeout;
		const overallDeadline = Number.isFinite(options.deadline) ? options.deadline : null;
		const scheduledAnalysisDeadline = options.scheduledSweep && overallDeadline !== null
			? Math.max(batchStartedAt + 1, overallDeadline - deliveryBudgetMs)
			: null;
		const analysisDeadline = scheduledAnalysisDeadline !== null
			? Math.min(configuredAnalysisDeadline, scheduledAnalysisDeadline)
			: overallDeadline !== null
				? Math.min(configuredAnalysisDeadline, overallDeadline)
				: configuredAnalysisDeadline;
		const defaultDeliveryDeadline = overallDeadline !== null
			? Math.min(overallDeadline, analysisDeadline + deliveryBudgetMs)
			: analysisDeadline + deliveryBudgetMs;
		const deliveryDeadline = Number.isFinite(options.deliveryDeadline)
			? options.deliveryDeadline
			: defaultDeliveryDeadline;

		const symbolOptions = {
			...options,
			deferDelivery: true,
			analysisDeadline,
			deadline: options.deadline,
		};

		const runNext = async () => {
			while (nextIndex < symbols.length) {
				const currentIndex = nextIndex;
				nextIndex += 1;
				const symbol = symbols[currentIndex];
				const symbolTokenUsage = new TokenUsageTracker('news-analysis');
				results[currentIndex] = await this.analyzeSymbol(symbol, requestId, symbolTokenUsage, routing, batchStartedAt, symbolOptions)
					.then((result) => {
						if (tokenUsage) {
							tokenUsage.merge(symbolTokenUsage);
						}
						return result;
					})
					.catch(error => {
						if (tokenUsage) {
							tokenUsage.merge(symbolTokenUsage);
						}
						return {
							symbol,
							status: AnalysisStatus.ERROR,
							error: {
								code: isGeminiQuotaError(error)
									? 'GEMINI_QUOTA_EXHAUSTED'
									: (typeof error?.code === 'string' && error.code.startsWith('BRAVE_')
										? error.code
										: 'ANALYSIS_ERROR'),
								message: error.message,
							},
							totalDurationMs: 0,
							cached: false,
							requestId,
						};
					});
			}
		};

		await Promise.all(Array.from({ length: limit }, runNext));

		await this.applyVolumeThrottling(results, requestId, routing, {
			...options,
			deliveryDeadline,
		});

		return results;
	}

	async applyVolumeThrottling(results, requestId, routing = {}, options = {}) {
		if (!Array.isArray(results) || results.length === 0) {
			return;
		}

		const candidates = [];
		for (let i = 0; i < results.length; i++) {
			const res = results[i];
			if (!res || !res.alert) {
				continue;
			}
			const isNewAlert = res.status === AnalysisStatus.ANALYZED && !res.cached;
			const isCachedRetry = res._pendingDelivery?.type === 'cached_retry';
			if (isNewAlert || isCachedRetry) {
				const conf = typeof res.alert.confidence === 'number' ? res.alert.confidence : 0;
				candidates.push({
					result: res,
					index: i,
					confidence: conf,
					type: isCachedRetry ? 'cached_retry' : 'new',
				});
			}
		}

		if (candidates.length === 0) {
			return;
		}

		// Prioritize candidate alerts by confidence score descending
		candidates.sort((a, b) => {
			if (b.confidence !== a.confidence) {
				return b.confidence - a.confidence;
			}
			return a.index - b.index;
		});

		const hasSymbolRoutes = Boolean(
			(routing && routing.symbolRoutes && typeof routing.symbolRoutes === 'object' && Object.keys(routing.symbolRoutes).length > 0)
			|| candidates.some((c) => {
				const pendingRoutes = c.result?._pendingDelivery?.routing?.symbolRoutes;
				return pendingRoutes && typeof pendingRoutes === 'object' && Object.keys(pendingRoutes).length > 0;
			}),
		);
		const deliveryUnits = (isNarrativeClusteringEnabled() && !hasSymbolRoutes)
			? this.buildNarrativeDeliveryUnits(candidates)
			: candidates;

		const tracker = this.volumeTracker || getVolumeTracker();
		const effectiveCap = tracker.getEffectiveBatchCapacity();

		const throttleDeliveryUnit = (unit) => {
			const unitMembers = unit.type === 'clustered_story' ? unit.members : [unit];
			for (const item of unitMembers) {
				const memberRes = item.result;
				if (item.type === 'new') {
					memberRes.status = AnalysisStatus.THROTTLED;
					memberRes.reason = 'alert_volume_cap';
					memberRes.deliveryResults = [];
				} else {
					memberRes.status = AnalysisStatus.CACHED;
					memberRes.deliveryResults = memberRes._pendingDelivery?.activeCachedDeliveryResults || [];
				}
				delete memberRes._pendingDelivery;
			}
			return unitMembers.length;
		};

		if (options.dryRun) {
			const allowed = deliveryUnits.slice(0, effectiveCap);
			const throttled = deliveryUnits.slice(effectiveCap);
			for (const unit of throttled) {
				throttleDeliveryUnit(unit);
			}
			for (const unit of allowed) {
				if (unit.type === 'clustered_story') {
					for (const member of unit.members) {
						member.result.deliveryResults = [];
						if (member !== unit.primary) {
							member.result._collapsedIntoCluster = true;
						} else {
							member.result._isClusterPrimary = true;
						}
						delete member.result._pendingDelivery;
					}
				} else {
					const res = unit.result;
					res.deliveryResults = [];
					delete res._pendingDelivery;
				}
			}
			return;
		}

		// Synchronously reserve window quota before starting asynchronous deliveries
		const reservationTtl = typeof options.deadline === 'number'
			? Math.max(options.deadline - Date.now() + 60000, 600000)
			: 600000;
		const targetReservation = Math.min(effectiveCap, deliveryUnits.length);
		const reservation = tracker.reserveCapacity(targetReservation, Date.now(), reservationTtl);
		const maxDeliveriesAllowed = reservation ? reservation.count : 0;

		if (maxDeliveriesAllowed === 0) {
			let initialThrottledCount = 0;
			for (const unit of deliveryUnits) {
				initialThrottledCount += throttleDeliveryUnit(unit);
			}
			tracker.recordThrottled(initialThrottledCount);
			if (reservation) {
				tracker.commitReservation(reservation, 0);
			}
			return;
		}

		let deliveredCount = 0;
		let throttledCount = 0;
		const deliveryDeadline = options.deliveryDeadline
			?? (typeof options.deadline === 'number'
				? options.deadline
				: Date.now() + (options.deliveryTimeoutMs ?? this.timeout));
		const deliverySignals = [];
		if (options.signal) {
			deliverySignals.push(options.signal);
		}
		if (Number.isFinite(deliveryDeadline)) {
			deliverySignals.push(AbortSignal.timeout(Math.max(0, deliveryDeadline - Date.now())));
		}
		const deliverySignal = deliverySignals.length === 0
			? undefined
			: deliverySignals.length === 1
				? deliverySignals[0]
				: AbortSignal.any(deliverySignals);
		const deliveryCallOptions = {
			...options,
			deadline: deliveryDeadline,
			signal: deliverySignal,
		};

		const clearUnitPendingDelivery = (unit) => {
			const unitMembers = unit.type === 'clustered_story' ? unit.members : [unit];
			for (const member of unitMembers) {
				delete member.result._pendingDelivery;
			}
		};

		try {
			const signal = deliverySignal;

			for (let i = 0; i < deliveryUnits.length; i++) {
				const unit = deliveryUnits[i];
				const res = unit.result;

				if (deliveredCount < maxDeliveriesAllowed) {
					if (signal?.aborted) {
						console.warn('[Analyzer] Volume delivery aborted by signal');
						for (let j = i; j < deliveryUnits.length; j++) {
							clearUnitPendingDelivery(deliveryUnits[j]);
						}
						break;
					}
					if (typeof deliveryDeadline === 'number' && Date.now() >= deliveryDeadline) {
						console.warn('[Analyzer] Volume delivery aborted: deadline exceeded');
						for (let j = i; j < deliveryUnits.length; j++) {
							clearUnitPendingDelivery(deliveryUnits[j]);
						}
						break;
					}

					if (reservation && typeof tracker.renewReservation === 'function') {
						tracker.renewReservation(reservation, Date.now(), reservationTtl);
					}

					if (unit.type === 'clustered_story') {
						await this.executeClusteredDelivery(unit, requestId, deliveryCallOptions);
						const unitSent = unit.members.some(
							(m) => m.result._alertSent === true
								|| (!m.result.cached && Array.isArray(m.result.deliveryResults) && m.result.deliveryResults.some((d) => d && d.success === true)),
						);
						if (unitSent) {
							deliveredCount++;
						}
						continue;
					}

					if (res._pendingDelivery) {
						await this.executePendingDelivery(res, requestId, deliveryCallOptions);
					}

					const alertDelivered = unit.type === 'cached_retry'
						? (res._redelivered === true || (Array.isArray(res.attemptedDeliveryResults) && res.attemptedDeliveryResults.some((d) => d && d.success === true)))
						: (res._alertSent === true || (!res.cached && Array.isArray(res.deliveryResults) && res.deliveryResults.some((d) => d && d.success === true)));

					if (alertDelivered) {
						deliveredCount++;
					}
				} else {
					// Cap reached: throttle remaining candidates
					throttledCount += throttleDeliveryUnit(unit);
				}
			}
		} finally {
			if (throttledCount > 0) {
				tracker.recordThrottled(throttledCount);
			}
			if (reservation) {
				tracker.commitReservation(reservation, deliveredCount);
			}
		}
	}

	/**
	 * Group new pending alert candidates into intra-batch narrative clusters before
	 * notification dispatch. Singletons and errors fail open to per-symbol delivery.
	 */
	buildNarrativeDeliveryUnits(candidates) {
		const newItems = candidates.filter((item) => item.type === 'new' && item.result && item.result.alert);
		const otherItems = candidates.filter((item) => item.type !== 'new' || !item.result || !item.result.alert);
		if (newItems.length === 0) {
			return candidates;
		}

		try {
			const now = Date.now();
			const clusterInputs = newItems.map((item) => ({
				...item.result.alert,
				symbol: item.result.alert.symbol || item.result.symbol,
				timestamp: item.result.alert.timestamp ?? item.result.timestamp ?? now,
				__candidateRef: item,
			}));
			const clusters = clusterAlerts(clusterInputs, { now });
			if (!Array.isArray(clusters) || clusters.length === 0) {
				return candidates;
			}

			const units = [];
			const clusteredCandidateSet = new Set();

			for (const cluster of clusters) {
				const members = (cluster.alerts || [])
					.map((entry) => entry && entry.__candidateRef)
					.filter(Boolean);
				if (members.length === 0) {
					continue;
				}
				for (const member of members) {
					clusteredCandidateSet.add(member);
					attachNarrativeClusterToAlert(member.result.alert, cluster);
				}

				if (members.length >= 2) {
					const primary = (cluster.primary && cluster.primary.__candidateRef && members.includes(cluster.primary.__candidateRef))
						? cluster.primary.__candidateRef
						: members[0];
					units.push({
						type: 'clustered_story',
						cluster,
						members,
						primary,
						result: primary.result,
						confidence: primary.confidence,
						index: primary.index,
					});
				} else {
					units.push(members[0]);
				}
			}

			for (const item of newItems) {
				if (!clusteredCandidateSet.has(item)) {
					units.push(item);
				}
			}
			units.push(...otherItems);
			units.sort((a, b) => {
				if (b.confidence !== a.confidence) {
					return b.confidence - a.confidence;
				}
				return a.index - b.index;
			});
			return units;
		} catch (error) {
			console.warn('[Analyzer] Narrative clustering failed open, using per-symbol delivery:', error.message);
			return candidates;
		}
	}

	async runSymbolAnalysisWithRetry(symbol, requestId, tokenUsage, routing, startedAt, options = {}) {
		let attempt = 0;
		let lastQuotaError = null;
		const analysisDeadline = options.analysisDeadline ?? (options.deadline ?? (startedAt + this.timeout));

		while (attempt <= this.geminiQuotaMaxRetries) {
			let timeoutHandle;
			const remainingMs = analysisDeadline - Date.now();
			if (remainingMs <= 0) {
				throw new Error('TIMEOUT');
			}

			await geminiQuotaManager.waitForCooldownIfNeeded({ maxWaitMs: remainingMs, throwOnExceeded: true });

			const remainingAfterWaitMs = analysisDeadline - Date.now();
			if (remainingAfterWaitMs <= 0) {
				throw new Error('TIMEOUT');
			}

			const attemptController = new AbortController();
			let onParentAbort = null;
			if (options.signal) {
				if (options.signal.aborted) {
					attemptController.abort(options.signal.reason);
				} else {
					onParentAbort = () => attemptController.abort(options.signal.reason);
					options.signal.addEventListener('abort', onParentAbort, { once: true });
				}
			}

			try {
				const timeoutPromise = new Promise((_, reject) => {
					timeoutHandle = setTimeout(() => {
						const timeoutErr = new Error('TIMEOUT');
						attemptController.abort(timeoutErr);
						reject(timeoutErr);
					}, remainingAfterWaitMs);
				});
				return await Promise.race([
					this.analyzeSymbolInternal(symbol, requestId, tokenUsage, routing, {
						...options,
						signal: attemptController.signal,
						deadline: analysisDeadline,
					}),
					timeoutPromise,
				]);
			} catch (error) {
				if (!isGeminiQuotaError(error) || attempt >= this.geminiQuotaMaxRetries) {
					throw error;
				}

				lastQuotaError = error;
				attempt += 1;
				// The rejection may already have been counted by a lower layer
				// (genaiClient.search / geminiPriceService) that triggered the
				// cooldown before rethrowing. Counting it again here inflated
				// `triggersTotal` for a single provider rejection (#718), so
				// extend the cooldown without recording a new incident and let
				// the lowest layer that observes the rejection own the count.
				const delayMs = geminiQuotaManager.extendQuotaCooldown(error, attempt, this.geminiQuotaRetryBaseMs);
				const remainingAfterAttemptMs = analysisDeadline - Date.now();
				if (delayMs >= remainingAfterAttemptMs) {
					console.warn('[Analyzer] Gemini quota retry skipped; delay exceeds remaining budget:', symbol);
					throw lastQuotaError;
				}

				console.warn('[Analyzer] Gemini quota exhausted, retrying symbol analysis:', {
					symbol,
					attempt,
					delayMs,
					remainingMs: remainingAfterAttemptMs,
				});
				await geminiQuotaManager.waitForCooldownIfNeeded({ maxWaitMs: remainingAfterAttemptMs, throwOnExceeded: true });
			} finally {
				clearTimeout(timeoutHandle);
				if (options.signal && onParentAbort) {
					options.signal.removeEventListener('abort', onParentAbort);
				}
			}
		}

		throw lastQuotaError;
	}

	/**
   * Analyze single symbol with timeout
   * Checks cache first, then runs full analysis if cache miss
   * @param {string} symbol - Financial symbol
   * @param {string} requestId - Correlation ID
   * @returns {Promise<Object>} AnalysisResult object
   */
	async analyzeSymbol(symbol, requestId, tokenUsage, routing = {}, startedAt = Date.now(), options = {}) {
		const startTime = startedAt;
		const analysis = {
			symbol,
			status: AnalysisStatus.ANALYZED,
			totalDurationMs: 0,
			cached: false,
			requestId,
		};

		try {
			// Attempt to run analysis with timeout
			const result = await this.runSymbolAnalysisWithRetry(symbol, requestId, tokenUsage, routing, startTime, options);

			return {
				...analysis,
				...result,
				totalDurationMs: Date.now() - startTime,
			};
		} catch (error) {
			if (error.message === 'TIMEOUT') {
				console.warn('[Analyzer] Symbol analysis timeout:', symbol);
				return {
					...analysis,
					status: AnalysisStatus.TIMEOUT,
					error: {
						code: 'ANALYSIS_TIMEOUT',
						message: `Analysis exceeded ${this.timeout}ms budget`,
					},
					totalDurationMs: Date.now() - startTime,
				};
			}
			throw error;
		}
	}

	/**
   * Internal symbol analysis (with full flow)
   * @param {string} symbol - Financial symbol
   * @param {string} requestId - Correlation ID
   * @returns {Promise<Object>} Partial AnalysisResult (status, alert, etc.)
   */
	async analyzeSymbolInternal(symbol, requestId, tokenUsage, routing = {}, options = {}) {
		const { dryRun = false } = options;
		const classifierDevEnabled = classifierDevClient.isEnabled();
		let classifierDevChecked = false;

		// Try cache first
		if (!dryRun) {
			const allowedCategories = options.categories && Array.isArray(options.categories)
				? options.categories
				: null;
			for (const category of Object.values(EventCategory)) {
				const cached = await this.cache.get(symbol, category);
				if (cached) {
					if (category === EventCategory.NONE && classifierDevEnabled && cached.classifierDevChecked !== true) {
						console.debug('[Analyzer] Skipping cached no-event result without classifier.dev check:', symbol);
						continue;
					}
					if (allowedCategories && cached.alert && !allowedCategories.includes(category)) {
						console.debug('[Analyzer] Cached event category filtered out:', symbol, category, 'not in', allowedCategories);
						return {
							symbol,
							status: AnalysisStatus.CACHED,
							alert: null,
							deliveryResults: [],
							cached: true,
							analysisRecord: {
								symbol,
								eventCategory: category,
								sentiment: cached.alert?.sentimentScore ?? 0,
								confidence: cached.alert?.confidence ?? 0,
								headline: cached.alert?.headline || '',
								alertSent: false,
								promptVersion: cached.alert?.promptVersion,
								tokens: null,
							},
							originalPersistedState: cached.originalPersistedState,
						};
					}
					console.debug('[Analyzer] Returning cached result:', symbol, category);
					let deliveryResults = cached.deliveryResults;
					let redelivered = false;
					let attemptedDeliveryResults = [];
					if (cached.alert) {
						const notificationMgr = getNotificationManager();
						if (notificationMgr) {
							validateNotificationRouting(notificationMgr, routing);
							const requestedChannels = getRequestedChannels(notificationMgr, routing);
							const retryChannels = getCachedRedeliveryChannels(notificationMgr, cached, routing);
							const activeCachedDeliveryResults = getActiveCachedDeliveryResults(
								cached,
								requestedChannels,
								retryChannels,
								routing,
								notificationMgr,
							);
							if (retryChannels.length > 0 && options.deferDelivery) {
								return {
									symbol,
									status: AnalysisStatus.CACHED,
									alert: cached.alert,
									deliveryResults: activeCachedDeliveryResults,
									cached: true,
									_pendingDelivery: {
										type: 'cached_retry',
										symbol,
										category,
										cached,
										routing,
										notificationMgr,
										requestedChannels,
										retryChannels,
										activeCachedDeliveryResults,
										options,
									},
									analysisRecord: {
										symbol,
										eventCategory: category,
										sentiment: cached.alert?.sentimentScore ?? 0,
										confidence: cached.alert?.confidence ?? 0,
										headline: cached.alert?.headline || '',
										alertSent: false,
										promptVersion: cached.alert?.promptVersion,
										tokens: null,
									},
									originalPersistedState: cached.originalPersistedState,
								};
							}
							const claimedRetryChannels = [];
							for (const channel of retryChannels) {
								if (await this.cache.claimDelivery(symbol, category, channel, options)) {
									claimedRetryChannels.push(channel);
								}
							}
							if (claimedRetryChannels.length > 0) {
								const leaseAbortControllers = new Map(
									claimedRetryChannels.map((channel) => [channel, new AbortController()]),
								);
								const leaseOwnership = new Map(
									claimedRetryChannels.map((channel) => [channel, true]),
								);
								const persistenceOwnership = new Map(
									claimedRetryChannels.map((channel) => [channel, true]),
								);
								const markLeaseOwnershipLost = (channel) => {
									if (leaseOwnership.get(channel)) {
										leaseOwnership.set(channel, false);
										persistenceOwnership.set(channel, false);
										leaseAbortControllers.get(channel)?.abort('Cached delivery lease ownership lost');
									}
								};
								const markPersistenceOwnershipLost = (channel) => {
									persistenceOwnership.set(channel, false);
								};
								const renewLease = async (channel) => {
									try {
										const renewed = await this.cache.renewDelivery(symbol, category, channel);
										if (renewed === false) {
											markLeaseOwnershipLost(channel);
										} else if (renewed !== true) {
											markPersistenceOwnershipLost(channel);
										}
									} catch (error) {
										markPersistenceOwnershipLost(channel);
										console.warn('[Analyzer] Cached delivery lease renewal indeterminate:', error.message);
									}
								};
								const leaseDeadline = options.deadline ?? Date.now() + this.timeout;
								const waitForLeaseRenewals = async (renewalEntries) => {
									const pending = renewalEntries
										.filter(([, renewal]) => renewal)
										.map(([channel, renewal]) => {
											const state = { channel, settled: false };
											state.promise = Promise.resolve(renewal).finally(() => { state.settled = true; });
											return state;
										});
									if (pending.length === 0) return [];
									const remainingMs = leaseDeadline - Date.now();
									if (remainingMs <= 0) return pending.map(({ channel }) => channel);
									let timeoutHandle;
									try {
										const completed = await Promise.race([
											Promise.all(pending.map(({ promise }) => promise)).then(() => true),
											new Promise(resolve => {
												timeoutHandle = setTimeout(() => resolve(false), remainingMs);
											}),
										]);
										return completed ? [] : pending.filter(({ settled }) => !settled).map(({ channel }) => channel);
									} finally {
										clearTimeout(timeoutHandle);
									}
								};
								const pendingLeaseRenewals = new Map(
									claimedRetryChannels.map((channel) => [channel, null]),
								);
								const queueLeaseRenewal = (channel) => {
									if (pendingLeaseRenewals.get(channel)) {
										return;
									}
									const renewal = renewLease(channel).finally(() => pendingLeaseRenewals.set(channel, null));
									pendingLeaseRenewals.set(channel, renewal);
								};
								const leaseRenewalIntervals = claimedRetryChannels.map((channel) => setInterval(
									() => queueLeaseRenewal(channel),
									this.cache.getDeliveryLeaseRenewIntervalMs(),
								));
								try {
									const signalByChannel = Object.fromEntries(
										claimedRetryChannels.map((channel) => {
											const leaseSignal = leaseAbortControllers.get(channel).signal;
											const signals = [leaseSignal, options.signal].filter(Boolean);
											return [channel, signals.length > 1 ? AbortSignal.any(signals) : leaseSignal];
										}),
									);
									const retryResults = await sendWithNotificationRouting(
										notificationMgr,
										cached.alert,
										{ ...routing, channels: claimedRetryChannels },
										{ signalByChannel, signal: options.signal },
									);
									leaseRenewalIntervals.forEach(clearInterval);
									const timedOutPendingChannels = await waitForLeaseRenewals([...pendingLeaseRenewals.entries()],
									);
									timedOutPendingChannels.forEach(markPersistenceOwnershipLost);
									const finalRenewals = claimedRetryChannels
										.filter(channel => !pendingLeaseRenewals.get(channel))
										.map(channel => [channel, renewLease(channel)]);
									const timedOutFinalChannels = await waitForLeaseRenewals(finalRenewals);
									timedOutFinalChannels.forEach(markPersistenceOwnershipLost);
									const ownedRetryChannels = claimedRetryChannels.filter((channel) => leaseOwnership.get(channel));
									const persistenceRetryChannels = claimedRetryChannels.filter((channel) => persistenceOwnership.get(channel));
									const successfulRetryChannels = new Set(
										retryResults.filter(result => result.success).map(result => result.channel),
									);
									attemptedDeliveryResults = retryResults.filter((result) => ownedRetryChannels.includes(result.channel));
									redelivered = attemptedDeliveryResults.some((result) => result && result.success);
									deliveryResults = mergeDeliveryResults(
										activeCachedDeliveryResults,
										retryResults.filter((result) => ownedRetryChannels.includes(result.channel)),
										requestedChannels,
									);
									if (ownedRetryChannels.length > 0) {
										await this.cache.set(symbol, category, {
											...cached,
											routing: getCachedRoutingMetadata(routing, cached.routing, notificationMgr),
											deliveryResults,
										}, {
											preserveTtl: true,
											deliveryChannels: persistenceRetryChannels,
											localDeliveryChannels: ownedRetryChannels,
											localOnlyChannels: ownedRetryChannels.filter(
												channel => successfulRetryChannels.has(channel) && !persistenceRetryChannels.includes(channel),
											),
											awaitPersistence: persistenceRetryChannels.length > 0,
											skipPersistence: persistenceRetryChannels.length === 0,
										});
									}
								} finally {
									leaseRenewalIntervals.forEach(clearInterval);
									claimedRetryChannels.forEach((channel) => this.cache.releaseDelivery(symbol, category, channel));
								}
							} else {
								deliveryResults = activeCachedDeliveryResults;
							}
						} else {
							deliveryResults = [];
						}
					}
					return {
						status: AnalysisStatus.CACHED,
						alert: cached.alert,
						deliveryResults,
						cached: true,
						redelivered,
						attemptedDeliveryResults,
						originalPersistedState: cached.originalPersistedState,
					};
				}
			}
		}

		const analysisDeadline = options.analysisDeadline ?? options.deadline;

		// Fetch market context (price, 24h change, etc.)
		const marketContext = await this.getMarketContext(symbol, tokenUsage, {
			signal: options.signal,
			deadline: analysisDeadline,
		});

		// Build analysis context for Gemini
		const analysisContext = this.buildAnalysisContext(symbol, marketContext);

		// Call Gemini for sentiment analysis
		const geminiAnalysis = await analyzeNewsForSymbol(symbol, analysisContext, {
			tokenUsage,
			signal: options.signal,
			deadline: analysisDeadline,
		});

		// Adjust confidence score with volume expansion & RSI filters if marketContext contains them
		geminiAnalysis.confidence = this.calculateAdjustedConfidence(geminiAnalysis.confidence, marketContext);

		if (geminiAnalysis.event_category === EventCategory.NONE && classifierDevEnabled) {
			const headline = typeof geminiAnalysis.headline === 'string' ? geminiAnalysis.headline.trim() : '';
			classifierDevChecked = !headline;
			if (headline) {
				const classified = await classifierDevClient.classifyHeadline(`${symbol}: ${headline}`, {
					labels: Object.values(EventCategory),
					instructions: CLASSIFIER_EVENT_INSTRUCTIONS,
					signal: options.signal,
					deadline: options.analysisDeadline ?? options.deadline,
				});
				const recognizedLabel = classified && Object.values(EventCategory).includes(classified.label);
				classifierDevChecked = Boolean(recognizedLabel);
				if (recognizedLabel
					&& classified.label !== EventCategory.NONE
					&& classified.confidence >= this.alertThreshold) {
					geminiAnalysis.event_category = classified.label;
					geminiAnalysis.confidence = this.calculateAdjustedConfidence(classified.confidence, marketContext);
					geminiAnalysis.confidence_reason = 'Confidence score from classifier.dev';
					geminiAnalysis.confidence_source = 'classifier.dev';
					delete geminiAnalysis.calibration;
					if ([EventCategory.PRICE_SURGE, EventCategory.PRICE_DECLINE].includes(classified.label)
						&& Number.isFinite(geminiAnalysis.sentiment_score)) {
						geminiAnalysis.sentiment_score = Math.abs(geminiAnalysis.sentiment_score)
							* (classified.label === EventCategory.PRICE_DECLINE ? -1 : 1);
					}
					console.info('[Analyzer] classifier.dev promoted a no-event result:', symbol, classified.label, classified.confidence);
				}
			}
		}

		// If no event detected, cache and return
		if (geminiAnalysis.event_category === EventCategory.NONE) {
			if (!dryRun) {
				await this.cache.set(symbol, EventCategory.NONE, {
					alert: null,
					classifierDevChecked,
					analysisResult: {
						symbol,
						status: AnalysisStatus.ANALYZED,
						cached: false,
						requestId,
					},
				});
			}
			return {
				status: AnalysisStatus.ANALYZED,
				alert: null,
				cached: false,
				analysisRecord: {
					symbol,
					eventCategory: EventCategory.NONE,
					sentiment: geminiAnalysis.sentiment_score ?? 0,
					confidence: geminiAnalysis.confidence ?? 0,
					headline: geminiAnalysis.headline || '',
					alertSent: false,
					promptVersion: geminiAnalysis.promptVersion,
					tokens: tokenUsage ? tokenUsage.toJSON().totalTokens : null,
				},
			};
		}

		// Check confidence threshold
		if (geminiAnalysis.confidence < this.alertThreshold) {
			console.info('[Analyzer] Confidence below threshold for', symbol, '-', geminiAnalysis.confidence.toFixed(2), '<', this.alertThreshold);
			if (!dryRun) {
				await this.cache.set(symbol, geminiAnalysis.event_category, {
					alert: null,
					analysisResult: {
						symbol,
						status: AnalysisStatus.ANALYZED,
						cached: false,
						requestId,
					},
				});
			}
			return {
				status: AnalysisStatus.ANALYZED,
				alert: null,
				cached: false,
				analysisRecord: {
					symbol,
					eventCategory: geminiAnalysis.event_category,
					sentiment: geminiAnalysis.sentiment_score ?? 0,
					confidence: geminiAnalysis.confidence ?? 0,
					headline: geminiAnalysis.headline || '',
					alertSent: false,
					promptVersion: geminiAnalysis.promptVersion,
					tokens: tokenUsage ? tokenUsage.toJSON().totalTokens : null,
				},
			};
		}

		// Optional LLM enrichment
		let enrichmentMetadata = null;
		if (this.enrichmentService.isEnabled() && ENABLE_NEWS_MONITOR_TEST_MODE !== true) {
			enrichmentMetadata = await this.enrichmentService.enrichAlert(geminiAnalysis, { tokenUsage });
			if (enrichmentMetadata && enrichmentMetadata.enriched_confidence < this.alertThreshold) {
				console.debug('[Analyzer] Enrichment lowered confidence below threshold');
				return {
					status: AnalysisStatus.ANALYZED,
					alert: null,
					cached: false,
					analysisRecord: {
						symbol,
						eventCategory: geminiAnalysis.event_category,
						sentiment: geminiAnalysis.sentiment_score ?? 0,
						confidence: enrichmentMetadata.enriched_confidence,
						headline: geminiAnalysis.headline || '',
						alertSent: false,
						promptVersion: geminiAnalysis.promptVersion,
						tokens: tokenUsage ? tokenUsage.toJSON().totalTokens : null,
					},
				};
			}
		}

		// Build alert object
		const tokenUsageSummary = tokenUsage ? tokenUsage.toJSON() : null;
		const alert = this.buildAlert(symbol, geminiAnalysis, marketContext, enrichmentMetadata, tokenUsageSummary);

		const allowedCategories = options.categories && Array.isArray(options.categories)
			? options.categories
			: null;

		if (allowedCategories && !allowedCategories.includes(alert.eventCategory)) {
			console.debug('[Analyzer] Event category filtered out:', symbol, alert.eventCategory, 'not in', allowedCategories);
			if (!dryRun) {
				await this.cache.set(symbol, alert.eventCategory, {
					alert,
					analysisResult: {
						symbol,
						status: AnalysisStatus.ANALYZED,
						cached: false,
						requestId,
					},
					deliveryResults: [],
				});
			}
			return {
				symbol,
				status: AnalysisStatus.ANALYZED,
				alert: null,
				deliveryResults: [],
				cached: false,
				analysisRecord: {
					symbol,
					eventCategory: alert.eventCategory,
					sentiment: alert.sentimentScore ?? 0,
					confidence: alert.confidence,
					headline: alert.headline || geminiAnalysis.headline || '',
					alertSent: false,
					promptVersion: alert.promptVersion || geminiAnalysis.promptVersion,
					tokens: tokenUsage ? tokenUsage.toJSON().totalTokens : null,
				},
			};
		}

		if (dryRun) {
			console.debug('[Analyzer] Dry-run mode: skipping delivery, signal outcome, and cache persistence');
			return {
				status: AnalysisStatus.ANALYZED,
				alert,
				deliveryResults: [],
				cached: false,
				analysisRecord: {
					symbol,
					eventCategory: alert.eventCategory,
					sentiment: alert.sentimentScore ?? 0,
					confidence: alert.confidence,
					headline: alert.headline || geminiAnalysis.headline || '',
					alertSent: false,
					promptVersion: alert.promptVersion || geminiAnalysis.promptVersion,
					tokens: tokenUsage ? tokenUsage.toJSON().totalTokens : null,
				},
			};
		}

		if (options.deferDelivery) {
			return {
				symbol,
				status: AnalysisStatus.ANALYZED,
				alert,
				deliveryResults: [],
				cached: false,
				_pendingDelivery: {
					notificationMgr: getNotificationManager(),
					alert,
					routing,
					geminiAnalysis,
					options,
					tokenUsage,
				},
				analysisRecord: {
					symbol,
					eventCategory: alert.eventCategory,
					sentiment: alert.sentimentScore ?? 0,
					confidence: alert.confidence,
					headline: alert.headline || geminiAnalysis.headline || '',
					alertSent: false,
					promptVersion: alert.promptVersion || geminiAnalysis.promptVersion,
					tokens: tokenUsage ? tokenUsage.toJSON().totalTokens : null,
				},
			};
		}

		const candidate = {
			symbol,
			status: AnalysisStatus.ANALYZED,
			alert,
			deliveryResults: [],
			cached: false,
			_pendingDelivery: {
				notificationMgr: getNotificationManager(),
				alert,
				routing,
				geminiAnalysis,
				options,
				tokenUsage,
			},
			analysisRecord: {
				symbol,
				eventCategory: alert.eventCategory,
				sentiment: alert.sentimentScore ?? 0,
				confidence: alert.confidence,
				headline: alert.headline || geminiAnalysis.headline || '',
				alertSent: false,
				promptVersion: alert.promptVersion || geminiAnalysis.promptVersion,
				tokens: tokenUsage ? tokenUsage.toJSON().totalTokens : null,
			},
		};

		await this.executePendingDelivery(candidate, requestId);
		return candidate;
	}

	async executePendingDelivery(candidate, requestId, callOptions = {}) {
		if (!candidate || !candidate._pendingDelivery) {
			return;
		}

		if (candidate._pendingDelivery.type === 'cached_retry') {
			await this.executePendingCachedRedelivery(candidate, requestId, callOptions);
			return;
		}

		const {
			notificationMgr,
			alert,
			routing,
			geminiAnalysis,
			options = {},
			tokenUsage,
		} = candidate._pendingDelivery;
		const symbol = candidate.symbol;
		const mergedOptions = { ...options, ...callOptions };

		if (mergedOptions.signal?.aborted) {
			console.warn('[Analyzer] Pending delivery aborted by signal for:', symbol);
			if (mergedOptions.skipClaim === true) {
				await this.cache.releaseClaim(symbol, geminiAnalysis.event_category);
			}
			delete candidate._pendingDelivery;
			return;
		}
		if (typeof mergedOptions.deadline === 'number' && Date.now() >= mergedOptions.deadline) {
			console.warn('[Analyzer] Pending delivery aborted: deadline exceeded for:', symbol);
			if (mergedOptions.skipClaim === true) {
				await this.cache.releaseClaim(symbol, geminiAnalysis.event_category);
			}
			delete candidate._pendingDelivery;
			return;
		}

		// Claim the cache key atomically before delivering the alert to prevent race conditions
		const claimed = mergedOptions.skipClaim === true
			? true
			: await this.cache.claim(symbol, geminiAnalysis.event_category, mergedOptions);
		if (!claimed) {
			await this._applyCachedClaimFallback(candidate, symbol, geminiAnalysis.event_category, alert);
			return;
		}

		if (!notificationMgr) {
			console.warn('[Analyzer] NotificationManager not initialized - skipping alert delivery');
			await this.cache.releaseClaim(symbol, geminiAnalysis.event_category);
			candidate.deliveryResults = [];
			delete candidate._pendingDelivery;
			return;
		}

		if (mergedOptions.signal?.aborted) {
			console.warn('[Analyzer] Pending delivery aborted by signal before notification dispatch for:', symbol);
			await this.cache.releaseClaim(symbol, geminiAnalysis.event_category);
			delete candidate._pendingDelivery;
			return;
		}
		if (typeof mergedOptions.deadline === 'number' && Date.now() >= mergedOptions.deadline) {
			console.warn('[Analyzer] Pending delivery aborted: deadline exceeded before notification dispatch for:', symbol);
			await this.cache.releaseClaim(symbol, geminiAnalysis.event_category);
			delete candidate._pendingDelivery;
			return;
		}

		let deliveryResults;
		try {
			console.info('[Analyzer] Sending alert:', symbol, 'confidence:', typeof alert?.confidence === 'number' ? alert.confidence.toFixed(2) : 'N/A', 'event:', alert?.eventCategory || geminiAnalysis?.event_category);
			deliveryResults = await sendWithNotificationRouting(notificationMgr, alert, routing, { signal: mergedOptions.signal });
			console.info('[Analyzer] Alert delivery results for', symbol, ':', deliveryResults);
			candidate.deliveryResults = deliveryResults;

			this._recordSignalOutcomeForAlert(alert, requestId, mergedOptions);
			await this._persistDeliveredCacheEntry(candidate, geminiAnalysis.event_category, requestId, routing, notificationMgr, deliveryResults);
		} catch (error) {
			await this.cache.releaseClaim(symbol, geminiAnalysis.event_category).catch(() => {});
			delete candidate._pendingDelivery;
			throw error;
		}

		const alertSent = Array.isArray(deliveryResults) && deliveryResults.some((d) => d && d.success === true);
		if (candidate.analysisRecord) {
			candidate.analysisRecord.alertSent = alertSent;
		}
		candidate._alertSent = alertSent;
		delete candidate._pendingDelivery;
	}

	async _applyCachedClaimFallback(candidate, symbol, eventCategory, fallbackAlert) {
		console.info('[Analyzer] Duplicate alert detected during claim, suppressing delivery for:', symbol, eventCategory);
		const cached = await this.cache.get(symbol, eventCategory);
		candidate.status = AnalysisStatus.CACHED;
		candidate.alert = cached?.alert ?? fallbackAlert;
		candidate.deliveryResults = Array.isArray(cached?.deliveryResults) ? cached.deliveryResults : [];
		candidate.cached = true;
		delete candidate._pendingDelivery;
	}

	async _persistDeliveredCacheEntry(candidate, eventCategory, requestId, routing, notificationMgr, deliveryResults) {
		await this.cache.set(candidate.symbol, eventCategory, {
			alert: candidate.alert,
			analysisResult: {
				symbol: candidate.symbol,
				status: AnalysisStatus.ANALYZED,
				cached: false,
				requestId,
			},
			routing: getCachedRoutingMetadata(routing || {}, {}, notificationMgr),
			deliveryResults,
		});
	}

	_recordSignalOutcomeForAlert(alert, requestId, mergedOptions = {}) {
		const signalOutcomeService = require('../../../../services/storage/SignalOutcomeService');
		if (!signalOutcomeService.isEnabled()) {
			return;
		}
		const sentimentScore = typeof alert.sentimentScore === 'number' ? alert.sentimentScore : 0;
		const hasUncertainty = typeof alert.uncertainty_reason === 'string' && alert.uncertainty_reason.trim().length > 0;
		const meetsConviction = Math.abs(sentimentScore) >= 0.15 && !hasUncertainty;
		if (!meetsConviction) {
			return;
		}

		const side = sentimentScore > 0 ? 'BUY' : 'SELL';
		const outcomeScore = typeof alert.confidence === 'number' && Number.isFinite(alert.confidence)
			? (side === 'SELL' ? -1 : 1) * Math.abs(alert.confidence)
			: null;
		const stop = (alert.marketContext && typeof alert.marketContext.stop === 'number')
			? alert.marketContext.stop
			: (typeof alert.stop === 'number' ? alert.stop : null);
		const target = (alert.marketContext && typeof alert.marketContext.target === 'number')
			? alert.marketContext.target
			: (typeof alert.target === 'number' ? alert.target : null);
		const barriers = alert.barriers || null;

		signalOutcomeService.recordSignal({
			requestId,
			source: 'news-monitor',
			symbol: alert.symbol,
			assetClass: mergedOptions.assetClassBySymbol
				? mergedOptions.assetClassBySymbol[String(alert.symbol).trim().toUpperCase()]
				: null,
			exchange: alert.marketContext && alert.marketContext.source === 'binance' ? 'BINANCE' : 'UNKNOWN',
			timeframe: null,
			setupType: 'news-alert',
			score: outcomeScore,
			confidenceScore: typeof alert.confidence === 'number' && Number.isFinite(alert.confidence) ? Math.abs(alert.confidence) : null,
			side,
			price: alert.marketContext ? alert.marketContext.price : null,
			priceSource: alert.marketContext ? alert.marketContext.source : null,
			stop,
			target,
			barriers,
			sources: alert.sources || [],
			tokenUsage: alert.enriched ? alert.enriched.tokenUsage : null,
			...(alert.enriched?.promptProvenance
				? { promptProvenance: alert.enriched.promptProvenance }
				: (alert.enriched?.prompt_provenance ? { promptProvenance: alert.enriched.prompt_provenance } : {})),
		}).catch(() => {});
	}

	async executeClusteredDelivery(unit, requestId, callOptions = {}) {
		const primaryCandidate = unit.primary?.result;
		const pendingBase = primaryCandidate?._pendingDelivery;
		if (!pendingBase) {
			return;
		}
		const mergedOptions = { ...(pendingBase.options || {}), ...callOptions };

		if (mergedOptions.signal?.aborted || (typeof mergedOptions.deadline === 'number' && Date.now() >= mergedOptions.deadline)) {
			for (const member of unit.members) {
				delete member.result._pendingDelivery;
			}
			return;
		}

		// Claim cache keys for all cluster members before sending any notification.
		const claimedMembers = [];
		for (const member of unit.members) {
			const candidate = member.result;
			const pending = candidate._pendingDelivery;
			if (!pending) {
				continue;
			}
			const memberOptions = { ...(pending.options || {}), ...callOptions };
			const claimed = await this.cache.claim(candidate.symbol, pending.geminiAnalysis.event_category, memberOptions);
			if (!claimed) {
				await this._applyCachedClaimFallback(candidate, candidate.symbol, pending.geminiAnalysis.event_category, pending.alert);
			} else {
				claimedMembers.push(member);
			}
		}

		if (claimedMembers.length === 0) {
			return;
		}

		if (claimedMembers.length === 1) {
			const survivor = claimedMembers[0].result;
			const singleCluster = {
				...unit.cluster,
				alerts: [survivor.alert],
				symbols: [survivor.alert.symbol || survivor.symbol],
				primarySymbols: [survivor.alert.symbol || survivor.symbol],
				articleCount: 1,
				primary: survivor.alert,
			};
			attachNarrativeClusterToAlert(survivor.alert, singleCluster);
			await this.executePendingDelivery(survivor, requestId, { ...callOptions, skipClaim: true });
			return;
		}

		const persistedMembers = new Set();
		const releaseUnreleasedClaims = async () => {
			for (const member of claimedMembers) {
				const candidate = member.result;
				const pending = candidate._pendingDelivery;
				if (!persistedMembers.has(member) && pending) {
					await this.cache.releaseClaim(candidate.symbol, pending.geminiAnalysis.event_category).catch(() => {});
				}
				delete candidate._pendingDelivery;
			}
		};

		const notificationMgr = pendingBase.notificationMgr;
		if (!notificationMgr) {
			console.warn('[Analyzer] NotificationManager not initialized - skipping clustered alert delivery');
			await releaseUnreleasedClaims();
			for (const member of claimedMembers) {
				member.result.deliveryResults = [];
			}
			return;
		}

		if (mergedOptions.signal?.aborted || (typeof mergedOptions.deadline === 'number' && Date.now() >= mergedOptions.deadline)) {
			await releaseUnreleasedClaims();
			return;
		}

		const activePrimaryMember = claimedMembers.includes(unit.primary) ? unit.primary : claimedMembers[0];
		const claimedSymbols = claimedMembers.map((m) => m.result.alert.symbol || m.result.symbol);
		const effectiveCluster = {
			...unit.cluster,
			alerts: claimedMembers.map((m) => m.result.alert),
			symbols: claimedSymbols,
			primarySymbols: claimedSymbols,
			articleCount: claimedMembers.length,
			primary: activePrimaryMember.result.alert,
		};
		for (const member of claimedMembers) {
			attachNarrativeClusterToAlert(member.result.alert, effectiveCluster);
		}

		const consolidatedAlert = buildConsolidatedStoryAlert(effectiveCluster);
		const routing = pendingBase.routing || {};
		try {
			console.info('[Analyzer] Sending consolidated narrative cluster:', claimedSymbols.join(', '), 'headline:', effectiveCluster.headline);
			const deliveryResults = await sendWithNotificationRouting(notificationMgr, consolidatedAlert, routing, { signal: mergedOptions.signal });
			const alertSent = Array.isArray(deliveryResults) && deliveryResults.some((d) => d && d.success === true);

			for (const member of claimedMembers) {
				const candidate = member.result;
				const pending = candidate._pendingDelivery;
				const isPrimary = member === activePrimaryMember;
				candidate.deliveryResults = isPrimary ? deliveryResults : [];
				candidate._alertSent = isPrimary ? alertSent : false;
				if (isPrimary) {
					candidate._isClusterPrimary = true;
				} else {
					candidate._collapsedIntoCluster = true;
					candidate._clusterDeliveryResults = deliveryResults;
				}

				this._recordSignalOutcomeForAlert(candidate.alert, requestId, { ...(pending.options || {}), ...callOptions });
				await this._persistDeliveredCacheEntry(candidate, pending.geminiAnalysis.event_category, requestId, pending.routing, notificationMgr, deliveryResults);
				persistedMembers.add(member);

				if (candidate.analysisRecord) {
					candidate.analysisRecord.alertSent = alertSent;
				}
				delete candidate._pendingDelivery;
			}
		} catch (error) {
			await releaseUnreleasedClaims();
			throw error;
		}
	}

	async executePendingCachedRedelivery(candidate, requestId, callOptions = {}) {
		const {
			symbol,
			category,
			cached,
			routing,
			notificationMgr,
			requestedChannels,
			retryChannels,
			activeCachedDeliveryResults,
			options = {},
		} = candidate._pendingDelivery;
		const mergedOptions = { ...options, ...callOptions };
		const activeCachedResults = Array.isArray(activeCachedDeliveryResults)
			? activeCachedDeliveryResults
			: (Array.isArray(cached?.deliveryResults) ? cached.deliveryResults : []);
		const resolvedRetryChannels = Array.isArray(retryChannels)
			? retryChannels
			: (() => {
				const successfulChannels = new Set(
					activeCachedResults.filter((r) => r.success).map((r) => r.channel),
				);
				const targetChannels = Array.isArray(requestedChannels)
					? requestedChannels
					: (routing?.channels && routing.channels.length > 0
						? routing.channels
						: (notificationMgr?.getAllChannelNames?.() || []));
				return targetChannels.filter((c) => !successfulChannels.has(c));
			})();

		if (mergedOptions.signal?.aborted || (typeof mergedOptions.deadline === 'number' && Date.now() >= mergedOptions.deadline)) {
			console.warn('[Analyzer] Cached redelivery aborted by signal/deadline for:', symbol);
			candidate.deliveryResults = activeCachedResults;
			delete candidate._pendingDelivery;
			return;
		}

		const claimedRetryChannels = [];
		for (const channel of resolvedRetryChannels) {
			if (mergedOptions.signal?.aborted || (typeof mergedOptions.deadline === 'number' && Date.now() >= mergedOptions.deadline)) {
				break;
			}
			if (await this.cache.claimDelivery(symbol, category, channel, mergedOptions)) {
				claimedRetryChannels.push(channel);
			}
		}

		if (claimedRetryChannels.length === 0) {
			candidate.deliveryResults = activeCachedResults;
			delete candidate._pendingDelivery;
			return;
		}

		const leaseAbortControllers = new Map(
			claimedRetryChannels.map((channel) => [channel, new AbortController()]),
		);
		const leaseOwnership = new Map(
			claimedRetryChannels.map((channel) => [channel, true]),
		);
		const persistenceOwnership = new Map(
			claimedRetryChannels.map((channel) => [channel, true]),
		);
		const markLeaseOwnershipLost = (channel) => {
			if (leaseOwnership.get(channel)) {
				leaseOwnership.set(channel, false);
				persistenceOwnership.set(channel, false);
				leaseAbortControllers.get(channel)?.abort('Cached delivery lease ownership lost');
			}
		};
		const markPersistenceOwnershipLost = (channel) => {
			persistenceOwnership.set(channel, false);
		};
		const renewLease = async (channel) => {
			try {
				const renewed = await this.cache.renewDelivery(symbol, category, channel);
				if (renewed === false) {
					markLeaseOwnershipLost(channel);
				} else if (renewed !== true) {
					markPersistenceOwnershipLost(channel);
				}
			} catch (error) {
				markPersistenceOwnershipLost(channel);
				console.warn('[Analyzer] Cached delivery lease renewal indeterminate:', error.message);
			}
		};
		const leaseDeadline = mergedOptions.deadline ?? Date.now() + this.timeout;
		const waitForLeaseRenewals = async (renewalEntries) => {
			const pending = renewalEntries
				.filter(([, renewal]) => renewal)
				.map(([channel, renewal]) => {
					const state = { channel, settled: false };
					state.promise = Promise.resolve(renewal).finally(() => { state.settled = true; });
					return state;
				});
			if (pending.length === 0) return [];
			const remainingMs = leaseDeadline - Date.now();
			if (remainingMs <= 0) return pending.map(({ channel }) => channel);
			let timeoutHandle;
			try {
				const completed = await Promise.race([
					Promise.all(pending.map(({ promise }) => promise)).then(() => true),
					new Promise((resolve) => {
						timeoutHandle = setTimeout(() => resolve(false), remainingMs);
					}),
				]);
				return completed ? [] : pending.filter(({ settled }) => !settled).map(({ channel }) => channel);
			} finally {
				clearTimeout(timeoutHandle);
			}
		};

		const pendingLeaseRenewals = new Map(
			claimedRetryChannels.map((channel) => [channel, null]),
		);
		const queueLeaseRenewal = (channel) => {
			if (pendingLeaseRenewals.get(channel)) {
				return;
			}
			const renewal = renewLease(channel).finally(() => pendingLeaseRenewals.set(channel, null));
			pendingLeaseRenewals.set(channel, renewal);
		};
		const leaseRenewalIntervals = claimedRetryChannels.map((channel) => setInterval(
			() => queueLeaseRenewal(channel),
			this.cache.getDeliveryLeaseRenewIntervalMs(),
		));

		try {
			const signalByChannel = Object.fromEntries(
				claimedRetryChannels.map((channel) => {
					const leaseSignal = leaseAbortControllers.get(channel).signal;
					const signals = [leaseSignal, mergedOptions.signal].filter(Boolean);
					return [channel, signals.length > 1 ? AbortSignal.any(signals) : leaseSignal];
				}),
			);
			const retryResults = await sendWithNotificationRouting(
				notificationMgr,
				cached.alert,
				{ ...routing, channels: claimedRetryChannels },
				{ signalByChannel, signal: mergedOptions.signal },
			);
			leaseRenewalIntervals.forEach(clearInterval);
			const timedOutPendingChannels = await waitForLeaseRenewals([...pendingLeaseRenewals.entries()]);
			timedOutPendingChannels.forEach(markPersistenceOwnershipLost);
			const finalRenewals = claimedRetryChannels
				.filter((channel) => !pendingLeaseRenewals.get(channel))
				.map((channel) => [channel, renewLease(channel)]);
			const timedOutFinalChannels = await waitForLeaseRenewals(finalRenewals);
			timedOutFinalChannels.forEach(markPersistenceOwnershipLost);
			const ownedRetryChannels = claimedRetryChannels.filter((channel) => leaseOwnership.get(channel));
			const persistenceRetryChannels = claimedRetryChannels.filter((channel) => persistenceOwnership.get(channel));
			const successfulRetryChannels = new Set(
				retryResults.filter((result) => result.success).map((result) => result.channel),
			);
			const attemptedDeliveryResults = retryResults.filter((result) => ownedRetryChannels.includes(result.channel));
			const redelivered = attemptedDeliveryResults.some((result) => result && result.success);
			candidate.deliveryResults = mergeDeliveryResults(
				activeCachedDeliveryResults,
				retryResults.filter((result) => ownedRetryChannels.includes(result.channel)),
				requestedChannels,
			);
			candidate.attemptedDeliveryResults = attemptedDeliveryResults;
			if (redelivered) {
				candidate._redelivered = true;
			}
			if (ownedRetryChannels.length > 0) {
				await this.cache.set(symbol, category, {
					...cached,
					routing: getCachedRoutingMetadata(routing, cached.routing, notificationMgr),
					deliveryResults: candidate.deliveryResults,
				}, {
					preserveTtl: true,
					deliveryChannels: persistenceRetryChannels,
					localDeliveryChannels: ownedRetryChannels,
					localOnlyChannels: ownedRetryChannels.filter(
						(channel) => successfulRetryChannels.has(channel) && !persistenceRetryChannels.includes(channel),
					),
					awaitPersistence: persistenceRetryChannels.length > 0,
					skipPersistence: persistenceRetryChannels.length === 0,
				});
			}
		} finally {
			leaseRenewalIntervals.forEach(clearInterval);
			claimedRetryChannels.forEach((channel) => this.cache.releaseDelivery(symbol, category, channel));
			delete candidate._pendingDelivery;
		}
	}

	/**
   * Get market context (price, 24h change) from Binance or Gemini
   * @param {string} symbol - Financial symbol
   * @returns {Promise<Object|null>} MarketContext or null if unavailable
   */
	async getMarketContext(symbol, tokenUsage, options = {}) {
		// Try Binance if enabled
		if (this.enableBinance) {
			try {
				const binanceContext = await this.fetchBinancePrice(symbol);
				if (binanceContext) return binanceContext;
			} catch (error) {
				// Fall back to Gemini
			}
		}

		// Fall back to Gemini
		try {
			return await this.fetchGeminiPrice(symbol, tokenUsage, options);
		} catch (error) {
			if (isGeminiQuotaError(error)) {
				throw error;
			}
			console.warn('[Analyzer] Price context fetch failed:', error.message);
			return null;
		}
	}

	/**
	 * Fetch price from Binance API (crypto only)
	 * @param {string} symbol - Crypto symbol (e.g., BTCUSDT)
	 * @returns {Promise<Object>} MarketContext or null
	 */
	async fetchBinancePrice(symbol) {
		try {
			const timeoutMs = getRuntimeConfig().BINANCE_FETCH_TIMEOUT_MS;
			const client = getBinanceClient();

			const withTimeout = (promise, ms, fallbackValue, isReject = false) => {
				let timerId;
				const timeoutPromise = new Promise((resolve, reject) => {
					timerId = setTimeout(() => {
						if (isReject) {
							reject(new Error('Binance fetch timeout'));
						} else {
							resolve(fallbackValue);
						}
					}, ms);
				});

				return Promise.race([promise, timeoutPromise]).finally(() => {
					if (timerId) {
						clearTimeout(timerId);
					}
				});
			};

			const pricePromise = withTimeout(
				client.getAvgPrice({ symbol }),
				timeoutMs,
				null,
				true,
			);

			const klinesPromise = (typeof client.getKlines === 'function')
				? withTimeout(
					client.getKlines({ symbol, interval: '1h', limit: 30 }).catch(() => null),
					timeoutMs,
					null,
					false,
				)
				: Promise.resolve(null);

			const [data, klines] = await Promise.all([pricePromise, klinesPromise]);

			console.debug(`[Analyzer] Binance price for ${symbol}: $${data.price}`);
			const price = parseFloat(data.price);
			const priceCloseTime = Number(data.closeTime);
			const targetCloseTime = (Number.isFinite(priceCloseTime) && priceCloseTime > 0
				? priceCloseTime
				: Date.now()) - 24 * 60 * 60 * 1000;
			const referenceKline = Array.isArray(klines)
				? klines.reduce((closest, kline) => {
					const closeTime = getKlineCloseTime(kline);
					const closestCloseTime = getKlineCloseTime(closest);
					return Number.isFinite(closeTime)
						&& (!Number.isFinite(closestCloseTime)
							|| Math.abs(closeTime - targetCloseTime) < Math.abs(closestCloseTime - targetCloseTime))
						? kline
						: closest;
				}, null)
				: null;
			const referenceCloseTime = getKlineCloseTime(referenceKline);
			const price24hAgo = Number.isFinite(referenceCloseTime)
				&& Math.abs(referenceCloseTime - targetCloseTime) <= 60 * 60 * 1000
				? getKlineClose(referenceKline)
				: null;
			const change24h = Number.isFinite(price24hAgo) && price24hAgo > 0 && Number.isFinite(price)
				? Math.round(((price - price24hAgo) / price24hAgo) * 10000) / 100
				: null;

			let volumeRatio = null;
			let rsi = null;

			if (Array.isArray(klines) && klines.length > 0) {
				volumeRatio = calculateVolumeRatio(klines);
				const closes = klines.map(getKlineClose);
				rsi = calculateRSI(closes);
			}

			return {
				price,
				change24h,
				volumeRatio,
				rsi,
				source: 'binance',
				timestamp: Date.now(),
			};
		} catch (error) {
			// Binance fetch failed - will fall back to Gemini
			return null;
		}
	}

	/**
	 * Fetch price via Gemini GoogleSearch
	 * Extracts numeric price data from grounded search snippets
	 * @param {string} symbol - Financial symbol
	 * @param {TokenUsageTracker} [tokenUsage] - Optional token usage tracker
	 * @returns {Promise<Object>} MarketContext with parsed price/change or null
	 */
	async fetchGeminiPrice(symbol, tokenUsage, options = {}) {
		const remainingBudgetMs = Number.isFinite(options?.deadline)
			? Math.max(1, Math.min(30000, options.deadline - Date.now()))
			: 30000;
		return geminiPriceService.fetchGeminiPrice(symbol, {
			tokenUsage,
			timeoutMs: remainingBudgetMs,
			signal: options?.signal ?? null,
			rethrowQuotaErrors: true,
		});
	}

	/**
	 * Build analysis context for Gemini
	 * @param {string} symbol - Financial symbol
	 * @param {Object} marketContext - Optional market context
	 * @returns {string} Analysis context string
	 */
	buildAnalysisContext(symbol, marketContext) {
		let context = `Analyze recent news and market sentiment for ${symbol}.`;

		if (marketContext) {
			context += `\n\nCurrent Market Data:
- Price: $${marketContext.price}
- 24h Change: ${marketContext.change24h}%
- Context: ${marketContext.context || 'N/A'}`;
		}

		context += '\n\nDetect any significant market-moving events.';
		return context;
	}

	/**
   * Build NewsAlert from analysis result
   * @param {string} symbol - Financial symbol
   * @param {Object} geminiAnalysis - Gemini analysis result
   * @param {Object} marketContext - Optional market context
   * @param {Object} enrichmentMetadata - Optional enrichment metadata
   * @returns {Object} NewsAlert object
   */
	buildAlert(symbol, geminiAnalysis, marketContext, enrichmentMetadata, tokenUsageSummary) {
		// Use enriched confidence if available
		const finalConfidence = enrichmentMetadata
			? enrichmentMetadata.enriched_confidence
			: geminiAnalysis.confidence;

		// Use geminiAnalysis confidence_reason unless enrichment provides its own
		const confidenceReason = enrichmentMetadata && enrichmentMetadata.confidence_reason
			? enrichmentMetadata.confidence_reason
			: (geminiAnalysis.confidence_reason || '');

		// Include confidence calibration fields in alert for downstream delivery
		const calibrationFields = {
			source_count: geminiAnalysis.source_count,
			source_freshness: geminiAnalysis.source_freshness,
			source_quality: geminiAnalysis.source_quality,
			event_age_hours: geminiAnalysis.event_age_hours,
			time_horizon: geminiAnalysis.time_horizon,
			uncertainty_reason: geminiAnalysis.uncertainty_reason,
			invalidation_hint: geminiAnalysis.invalidation_hint,
			confidence_reason: confidenceReason,
		};
		if (geminiAnalysis.calibration) {
			calibrationFields.grounding_calibration = geminiAnalysis.calibration;
		}

		// Issue #1230: surface the source-quality tier so an operator can audit
		// WHY an alert cleared the threshold. Unresolved tier => omitted.
		// NOTE: deliberately NOT written into `calibrationFields` — that object is
		// never spread into the returned alert, so a write there is inert. The value
		// is surfaced via the `sourceQualityTier` shorthand on the alert instead.
		const sourceQualityTier = (geminiAnalysis.calibration
			&& typeof geminiAnalysis.calibration.qualityTier === 'string'
			&& geminiAnalysis.calibration.qualityTier.trim())
			? geminiAnalysis.calibration.qualityTier.trim()
			: undefined;

		// Build the title/original text
		const eventLabel = this.eventCategoryLabel(geminiAnalysis.event_category);
		const headline = (geminiAnalysis.headline && geminiAnalysis.headline.trim())
			? geminiAnalysis.headline
			: `${eventLabel} event detected`;
		const alertTitle = `${symbol}: ${headline}`;

		// Build the context (includes sentiment, confidence, price context)
		const sentimentScore = geminiAnalysis.sentiment_score ?? 0;
		const confidense = (finalConfidence * 100).toFixed(0);

		let context = (geminiAnalysis.description && geminiAnalysis.description.trim())
			? `${geminiAnalysis.description}\n\n`
			: '';

		context += `*Sentiment:* ${this.sentimentLabel(sentimentScore)} (${sentimentScore.toFixed(2)})`;

		if (marketContext) {
			if (marketContext.price) {
				const change = marketContext.change24h ?? 0;
				context += `\n*Price:* $${marketContext.price} (${change > 0 ? '+' : ''}${change.toFixed(1)}%)`;
			}
			if (typeof marketContext.volumeRatio === 'number') {
				context += `\n*Volume Ratio:* ${marketContext.volumeRatio.toFixed(2)}x`;
			}
			if (typeof marketContext.rsi === 'number') {
				context += `\n*RSI (14):* ${marketContext.rsi.toFixed(1)}`;
			}
		}

		if (geminiAnalysis.time_horizon && typeof geminiAnalysis.time_horizon === 'string' && geminiAnalysis.time_horizon.trim()) {
			const horizonLabel = this.timeHorizonLabel(geminiAnalysis.time_horizon);
			if (horizonLabel) {
				context += `\n*Horizonte:* ${horizonLabel}`;
			}
		}

		if (geminiAnalysis.invalidation_hint && typeof geminiAnalysis.invalidation_hint === 'string' && geminiAnalysis.invalidation_hint.trim()) {
			const escapedInvalidationHint = new MarkdownV2Formatter().format(geminiAnalysis.invalidation_hint.trim());
			context += `\n*Invalidación:* ${escapedInvalidationHint}`;
		}

		// Derive outcome barriers when marketContext has a valid numeric price
		let derivedBarriers = null;
		if (marketContext && typeof marketContext.price === 'number' && Number.isFinite(marketContext.price) && marketContext.price > 0) {
			derivedBarriers = this.deriveBarriers(marketContext.price, geminiAnalysis.sentiment_score, geminiAnalysis.time_horizon);
		}

		// Build citations from sources
		const citations = [];
		if (geminiAnalysis.sources && Array.isArray(geminiAnalysis.sources)) {
			geminiAnalysis.sources.slice(0, 3).forEach(source => {
				if (typeof source === 'object' && source.title && source.url) {
					citations.push({
						title: source.title,
						url: source.url,
					});
				} else if (typeof source === 'string') {
					// Fallback for plain URLs
					citations.push({
						title: source,
						url: source,
					});
				}
			});
		}

		// Build enriched object for formatEnriched methods
		const confidenceProvenance = geminiAnalysis.confidence_source
			? `_Confidence source: ${geminiAnalysis.confidence_source}_`
			: `_Model used: ${getGroundingModelName()}_`;
		// Issue #1230: the tier is appended to `extraText` because that is what
		// `formatEnriched()` actually renders to the trader. `formatAlertMessage()`
		// has no production call site, so a line added only there would never be seen.
		// `extraText` is emitted verbatim by MarkdownV2Formatter, so the penalty value
		// must be escaped — `(` `)` and `.` are MarkdownV2-reserved and would make
		// Telegram reject the entire message.
		const qualityAuditLine = sourceQualityTier
			? (typeof geminiAnalysis.calibration?.qualityPenalty === 'number'
				? `_Source Quality: ${smartEscapeMarkdownV2(sourceQualityTier)} (x${smartEscapeMarkdownV2(String(geminiAnalysis.calibration.qualityPenalty))})_`
				: `_Source Quality: ${smartEscapeMarkdownV2(sourceQualityTier)}_`)
			: '';
		const enrichedExtraText = [
			confidenceReason
				? `_Model Confidence: ${confidense}%_\n_Reason: ${confidenceReason}_\n${confidenceProvenance}`
				: `_Model Confidence: ${confidense}%_\n${confidenceProvenance}`,
			qualityAuditLine,
		].filter(Boolean).join('\n');

		// Preserve barrier provenance so downstream delivery, outcome tracking,
		// and summary rollups can distinguish derived vs. supplied vs. absent
		// barriers. When marketContext supplies explicit stop/target levels,
		// those take precedence over heuristic deriveBarriers(). See issue #809.
		const hasMarketContextBarriers = marketContext
			&& (typeof marketContext.stop === 'number' || typeof marketContext.target === 'number');
		let barriers = null;
		if (hasMarketContextBarriers) {
			barriers = { source: 'marketContext' };
		} else if (derivedBarriers) {
			barriers = {
				stop: derivedBarriers.stop,
				target: derivedBarriers.target,
				side: derivedBarriers.side,
				stopPct: derivedBarriers.stopPct,
				rewardMultiplier: derivedBarriers.rewardMultiplier,
				source: 'derived',
				timeHorizon: geminiAnalysis.time_horizon || 'short_term',
			};
		}
		const promptProvenance = geminiAnalysis?.promptProvenance || geminiAnalysis?.prompt_provenance || null;
		const enriched = {
			originalText: alertTitle,
			summary: context,
			citations,
			extraText: enrichedExtraText,
			tokenUsage: tokenUsageSummary || undefined,
			time_horizon: geminiAnalysis.time_horizon,
			invalidation_hint: geminiAnalysis.invalidation_hint,
			barriers,
			...(promptProvenance ? { promptProvenance } : {}),
		};

		return {
			symbol,
			source: 'news-monitor',
			eventCategory: geminiAnalysis.event_category,
			headline: geminiAnalysis.headline,
			sentimentScore: geminiAnalysis.sentiment_score,
			confidence: finalConfidence,
			confidence_reason: confidenceReason,
			sources: geminiAnalysis.sources,
			text: alertTitle,
			enriched,
			volumeRatio: (marketContext && typeof marketContext.volumeRatio === 'number') ? marketContext.volumeRatio : undefined,
			rsi: (marketContext && typeof marketContext.rsi === 'number') ? marketContext.rsi : undefined,
			// Include calibration fields at top level for backward compatibility
			source_count: geminiAnalysis.source_count,
			source_freshness: geminiAnalysis.source_freshness,
			source_quality: geminiAnalysis.source_quality,
			event_age_hours: geminiAnalysis.event_age_hours,
			time_horizon: geminiAnalysis.time_horizon,
			uncertainty_reason: geminiAnalysis.uncertainty_reason,
			invalidation_hint: geminiAnalysis.invalidation_hint,
			calibration: geminiAnalysis.calibration || undefined,
			sourceQualityTier,
			promptVersion: geminiAnalysis.promptVersion || undefined,
			timestamp: Date.now(),
			marketContext: marketContext || undefined,
			enrichmentMetadata: enrichmentMetadata || undefined,
			stop: (marketContext && typeof marketContext.stop === 'number')
				? marketContext.stop
				: (derivedBarriers ? derivedBarriers.stop : undefined),
			target: (marketContext && typeof marketContext.target === 'number')
				? marketContext.target
				: (derivedBarriers ? derivedBarriers.target : undefined),
			barriers,
		};
	}

	/**
   * Format alert message for notification channels
   * @param {string} symbol - Financial symbol
   * @param {Object} analysis - Analysis result
   * @param {Object} marketContext - Optional market context
   * @returns {string} Formatted message
   */
	formatAlertMessage(symbol, analysis, marketContext) {
		// Defensive checks for undefined properties
		if (!analysis) {
			return `*${symbol} Alert*\n\nNo analysis data available`;
		}

		let message = `*${symbol} Alert*\n\n`;

		// Use headline from analysis; provide sensible defaults if missing
		const eventLabel = this.eventCategoryLabel(analysis.event_category);
		const headline = (analysis.headline && analysis.headline.trim())
			? analysis.headline
			: `${eventLabel} event detected`;
		message += `Event: ${headline}\n`;

		const sentimentScore = analysis.sentiment_score ?? 0;
		message += `Sentiment: ${this.sentimentLabel(sentimentScore)} (${sentimentScore.toFixed(2)})\n`;

		const confidence = analysis.confidence ?? 0;
		message += `Confidence: ${(confidence * 100).toFixed(0)}%\n`;
		const reason = analysis.confidence_reason || '';
		if (reason) {
			message += `Reason: ${reason}\n`;
		}

		// Issue #1230: make the source-quality tier auditable in the delivered
		// message, not just in logs. Read from `calibration` rather than
		// `sourceQualityTier`: this formatter is also called with analysis objects
		// that were not produced by `buildAlert` (see tests/unit/news-alert-formatting.test.js),
		// where the shorthand is absent but the calibration block is present.
		const qualityTier = (analysis.calibration
			&& typeof analysis.calibration.qualityTier === 'string'
			&& analysis.calibration.qualityTier.trim())
			? analysis.calibration.qualityTier.trim()
			: '';
		if (qualityTier) {
			const qualityPenalty = typeof analysis.calibration.qualityPenalty === 'number'
				? ` (x${analysis.calibration.qualityPenalty})`
				: '';
			message += `Source Quality: ${qualityTier}${qualityPenalty}\n`;
		}

		if (marketContext) {
			if (marketContext.price) {
				const change = marketContext.change24h ?? 0;
				message += `Price: $${marketContext.price} (${change > 0 ? '+' : ''}${change.toFixed(1)}%)\n`;
			}
			if (typeof marketContext.volumeRatio === 'number') {
				message += `Volume Ratio: ${marketContext.volumeRatio.toFixed(2)}x\n`;
			}
			if (typeof marketContext.rsi === 'number') {
				message += `RSI (14): ${marketContext.rsi.toFixed(1)}\n`;
			}
		}

		if (analysis.time_horizon && typeof analysis.time_horizon === 'string' && analysis.time_horizon.trim()) {
			const horizonLabel = this.timeHorizonLabel(analysis.time_horizon);
			if (horizonLabel) {
				message += `Horizonte: ${horizonLabel}\n`;
			}
		}

		if (analysis.invalidation_hint && typeof analysis.invalidation_hint === 'string' && analysis.invalidation_hint.trim()) {
			message += `Invalidación: ${markdownV2Formatter.format(analysis.invalidation_hint.trim())}\n`;
		}

		if (analysis.sources && Array.isArray(analysis.sources) && analysis.sources.length > 0) {
			const formattedSources = analysis.sources
				.slice(0, 3)
				.map(source => {
					// Handle both full SearchResult objects and plain URLs for backward compatibility
					if (typeof source === 'object' && source.title && source.url) {
						// Escape special chars in title for MarkdownV2
						const escapedTitle = (source.title || 'Source').replace(/[_*\[\]()~`>#+-=|{}.!]/g, '\\$&');
						return `[${escapedTitle}](${source.url})`;
					}
					// Fallback for plain URLs
					return source;
				})
				.join(' | ');
			message += `Sources: ${formattedSources}\n`;
		}

		return message;
	}

	/**
	 * Get event category label
	 * @param {string} category - Event category
	 * @returns {string} Label
	 */
	eventCategoryLabel(category) {
		const labels = {
			price_surge: 'Bullish',
			price_decline: 'Bearish',
			public_figure: 'Public figure mention',
			regulatory: 'Regulatory',
			none: 'Market',
		};
		return labels[category] || 'Market';
	}

	/**
   * Get sentiment label from score
   * @param {number} score - Sentiment score [-1, 1]
   * @returns {string} Label
   */
	sentimentLabel(score) {
		if (score > 0.5) return 'Bullish 🚀';
		if (score > 0) return 'Positive 📈';
		if (score < -0.5) return 'Bearish 📉';
		if (score < 0) return 'Negative 📉';
		return 'Neutral ➡️';
	}

	/**
	 * Get human-friendly label for time horizon
	 * @param {string} horizon - Time horizon
	 * @returns {string} Label
	 */
	timeHorizonLabel(horizon) {
		if (!horizon || typeof horizon !== 'string') return '';
		const labels = {
			very_short_term: 'Muy corto plazo',
			short_term: 'Corto plazo',
			medium_term: 'Medio plazo',
			long_term: 'Largo plazo',
		};
		return labels[horizon.toLowerCase()] || horizon;
	}

	/**
	 * Derive conservative barriers (stop and target) from price, sentiment, and time horizon.
	 * @param {number} price - Entry price
	 * @param {number} sentimentScore - Sentiment score [-1, 1]
	 * @param {string} [timeHorizon='short_term'] - Time horizon string
	 * @param {Object} [options] - Optional overrides for minConviction and rewardMultiplier
	 * @returns {Object|null} { stop, target, side, stopPct, rewardMultiplier } or null if invalid/low conviction
	 */
	deriveBarriers(price, sentimentScore, timeHorizon, options = {}) {
		if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
			return null;
		}
		if (typeof sentimentScore !== 'number' || !Number.isFinite(sentimentScore)) {
			return null;
		}

		const minConviction = typeof options.minConviction === 'number' ? options.minConviction : 0.15;
		if (Math.abs(sentimentScore) < minConviction) {
			return null;
		}

		const side = sentimentScore > 0 ? 'BUY' : 'SELL';
		const TIME_HORIZON_STOP_PCT = {
			very_short_term: 0.01,
			short_term: 0.02,
			medium_term: 0.035,
			long_term: 0.05,
		};
		const normalizedHorizon = typeof timeHorizon === 'string' ? timeHorizon.toLowerCase() : 'short_term';
		const stopPct = TIME_HORIZON_STOP_PCT[normalizedHorizon] || 0.02;
		const rewardMultiplier = typeof options.rewardMultiplier === 'number' ? options.rewardMultiplier : 1.5;
		const riskDistance = price * stopPct;

		if (side === 'BUY') {
			const stop = price - riskDistance;
			const target = price + (rewardMultiplier * riskDistance);
			if (stop > 0 && stop < price && target > price) {
				return {
					stop: parseFloat(stop.toFixed(8)),
					target: parseFloat(target.toFixed(8)),
					side,
					stopPct,
					rewardMultiplier,
				};
			}
		} else {
			const stop = price + riskDistance;
			const target = price - (rewardMultiplier * riskDistance);
			if (target > 0 && stop > price && target < price) {
				return {
					stop: parseFloat(stop.toFixed(8)),
					target: parseFloat(target.toFixed(8)),
					side,
					stopPct,
					rewardMultiplier,
				};
			}
		}

		return null;
	}

	/**
   * Helper for timeout promise
   * @param {number} ms - Timeout milliseconds
   * @returns {Promise} Promise that rejects after timeout
   */
	timeoutPromise(ms) {
		return new Promise((_, reject) =>
			setTimeout(() => reject(new Error('TIMEOUT')), ms),
		);
	}
}

// Singleton instance
let instance = null;

function getAnalyzer() {
	if (!instance) {
		instance = new NewsAnalyzer();
	}
	return instance;
}

module.exports = {
	getAnalyzer,
	NewsAnalyzer,
	setNotificationManager,
	calculateVolumeRatio,
	calculateRSI,
	isKlineOpen,
	parseNewsTimeoutMs,
	parseNewsAlertThreshold,
	parseNewsMaxAlertsPerBatch,
	parseNewsMaxAlertsPerWindow,
	parseNewsMaxAlertsPerWindowMs,
	getCachedRoutingMetadata,
	hashDiscordWebhook,
};
