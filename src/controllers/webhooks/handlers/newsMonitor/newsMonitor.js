/**
 * News Monitor Webhook Handler
 * Main HTTP endpoint for /api/news-monitor
 * Handles POST and GET requests
 * 003-news-monitor: User Story 1 (endpoint & analysis), User Story 2 (alert delivery)
 */

const { resolveRemoteOverride } = require('../../../../services/remoteConfig/resolveRemoteOverride');
const { sendErrorFrom } = require('../../../../lib/errorEnvelope');
const { getAnalyzer, setNotificationManager } = require('./analyzer');
const { getCacheInstance } = require('./cache');
const { AnalysisStatus, ALLOWED_EVENT_CATEGORIES } = require('./constants');
const { getVolumeTracker } = require('./volumeTracker');
const {
	getNotificationManager,
	getOrInitializeNotificationManager,
} = require('../alert/alert');
const sentryService = require('../../../../services/monitoring/SentryService');
const { TokenUsageTracker } = require('../../../../lib/tokenUsage');
const {
	NotificationRoutingValidationError,
	parseNotificationRouting,
	validateNotificationRouting,
	getRequestedChannels,
	getDeliveredChannels,
} = require('../../../../services/notification/requestRouting');
const alertStorageService = require('../../../../services/storage/AlertStorageService');
const newsAnalysisStorageService = require('../../../../services/storage/NewsAnalysisStorageService');
const { isFirestoreErrorCategory } = require('../../../../services/storage/firestoreErrorCategories');
const { isNewsMonitorPaused, getNewsMonitorPauseState } = require('./pauseState');
const { resolveRequestId } = require('../../../../lib/requestDeadline');
const { resolveDryRun, resolveDryRunCost, hasUnrecognisedCostFlag } = require('../../../../lib/dryRunRequest');
const { trackBackgroundTask } = require('../../../../lib/backgroundTaskTracker');
const costEstimationService = require('../../../../services/cost/CostEstimationService');

class NewsMonitorHandler {
	constructor() {
		this.analyzer = getAnalyzer();
		this.cache = getCacheInstance();
		this.volumeTracker = getVolumeTracker();
		this.maxSymbols = 100;
	}

	/**
   * Initialize the news monitor (called on app startup)
   */
	initialize() {
		this.cache.initialize();
		console.debug('[NewsMonitor] Handler initialized');
	}

	/**
   * Handle incoming request (POST or GET)
   * @param {Express.Request} req - HTTP request
   * @param {Express.Response} res - HTTP response
   * @returns {void}
   */
	async handleRequest(req, res) {
		const requestId = (req && req.requestId) || resolveRequestId(req);
		const startTime = (req && typeof req.startTime === 'number' && Number.isFinite(req.startTime))
			? req.startTime
			: Date.now();
		const tokenUsage = new TokenUsageTracker('news-analysis');

		try {
			const requestSpan = sentryService.getActiveSpan();
			const dryRun = resolveDryRun(req);

			// Check feature flag
			if (process.env.ENABLE_NEWS_MONITOR !== 'true') {
				return sendErrorFrom(res, 403, {
					error: 'News monitor feature is disabled. Set ENABLE_NEWS_MONITOR=true to enable.',
					code: 'FEATURE_DISABLED',
					requestId,
				});
			}

			// Issue #745: pre-flight cost estimation makes zero billable calls.
			if (hasUnrecognisedCostFlag(req)) {
				return sendErrorFrom(res, 400, {
					error: 'Unrecognised dryRun/estimate value. Supported: true, false, cost, or estimate.',
					code: 'INVALID_REQUEST',
					requestId,
				});
			}
			if (resolveDryRunCost(req) && !costEstimationService.isEnabled()) {
				return sendErrorFrom(res, 404, {
					error: 'Cost estimation is disabled. Set ENABLE_DRY_RUN_COST=true to enable.',
					code: 'FEATURE_DISABLED',
					requestId,
				});
			}
			if (resolveDryRunCost(req) && costEstimationService.isEnabled()) {
				const { crypto, stocks, categories } = this.parseRequest(req);
				const categoriesError = this.validateCategories(categories);
				if (categoriesError) {
					return sendErrorFrom(res, 400, {
						error: categoriesError,
						code: 'INVALID_REQUEST',
						requestId,
					});
				}
				const allSymbols = [...(crypto || []), ...(stocks || [])];
				const symbolsToAnalyze = allSymbols.length === 0 ? this.getDefaultSymbols() : allSymbols;
				const validationError = this.validateRequest(symbolsToAnalyze);
				if (validationError) {
					return sendErrorFrom(res, 400, {
						error: validationError,
						code: 'INVALID_REQUEST',
						requestId,
					});
				}
				const costEstimate = costEstimationService.estimate({
					operation: 'news-monitor',
					symbols: symbolsToAnalyze,
					body: { crypto, stocks },
				});
				return res.status(200).json({
					success: true,
					dryRun: 'cost',
					costEstimate,
					tokensIn: costEstimate.tokensIn,
					tokensOut: costEstimate.tokensOut,
					estimatedTotalTokens: costEstimate.estimatedTotalTokens,
					estimatedCostUsd: costEstimate.estimatedCostUsd,
					results: [],
					summary: { total: symbolsToAnalyze.length, analyzed: 0, cached: 0, throttled: 0, timeout: 0, error: 0, quota_exhausted: 0, alerts_sent: 0, narrativeClustered: 0 },
					requestedChannels: [],
					deliveredChannels: [],
					requestId,
				});
			}

			if (isNewsMonitorPaused()) {
				const pauseState = getNewsMonitorPauseState();
				return sendErrorFrom(res, 503, {
					error: pauseState.reason
						? `News monitor analysis is temporarily paused: ${pauseState.reason}`
						: 'News monitor analysis is temporarily paused.',
					code: 'NEWS_MONITOR_PAUSED',
					paused: true,
					pausedAt: pauseState.pausedAt,
					reason: pauseState.reason,
					requestId,
				});
			}

			// Join any startup bootstrap already in progress before analysis can
			// dispatch alerts. A constructed manager is not ready until every
			// channel has completed validation.
			const notificationManager = getNotificationManager()
				|| await getOrInitializeNotificationManager();
			setNotificationManager(notificationManager);

			// Parse request
			const routing = req.method === 'GET'
				? parseNotificationRouting(req.query, { allowQueryChannels: true })
				: parseNotificationRouting(req.body);
			validateNotificationRouting(notificationManager, routing);
			const { crypto, stocks, categories } = this.parseRequest(req);
			const categoriesError = this.validateCategories(categories);
			if (categoriesError) {
				return sendErrorFrom(res, 400, {
					error: categoriesError,
					code: 'INVALID_REQUEST',
					requestId,
				});
			}
			const normalizedCategories = categories
				? [...new Set(categories.map(c => c.trim().toLowerCase()))]
				: undefined;
			const allSymbols = [...(crypto || []), ...(stocks || [])];
			const useDefaultSymbols = allSymbols.length === 0;
			const symbolsToAnalyze = useDefaultSymbols
				? this.getDefaultSymbols()
				: allSymbols;
			const validationError = this.validateRequest(symbolsToAnalyze);
			if (validationError) {
				return sendErrorFrom(res, 400, {
					error: validationError,
					code: 'INVALID_REQUEST',
					requestId,
				});
			}

			const assetClassBySymbol = this.getAssetClassBySymbol(crypto, stocks, useDefaultSymbols);

			console.info('[NewsMonitor] Analyzing symbols:', symbolsToAnalyze);
			if (symbolsToAnalyze.length === 0) {
				return sendErrorFrom(res, 400, {
					error: 'No symbols to analyze. Provide crypto/stocks or set env defaults.',
					code: 'NO_SYMBOLS',
					requestId,
				});
			}

			const analysisSpan = sentryService.startInactiveSpan({
				name: 'news_monitor.analyze_symbols',
				op: 'news.analysis',
				onlyIfParent: true,
				parentSpan: requestSpan,
				attributes: {
					'news.symbol_count': symbolsToAnalyze.length,
					'news.request_id': requestId,
				},
			});

			let results;
			let summary;
			try {
				results = await sentryService.withActiveSpan(
					analysisSpan,
					() => this.analyzer.analyzeSymbols(symbolsToAnalyze, requestId, tokenUsage, routing, {
						dryRun,
						assetClassBySymbol,
						categories: normalizedCategories,
					}),
				);
				summary = this.generateSummary(results);
				if (analysisSpan && typeof analysisSpan.setAttribute === 'function') {
					analysisSpan.setAttribute('news.quota_exhausted', summary.quota_exhausted);
					analysisSpan.setAttribute('news.error_count', summary.error);
					analysisSpan.setAttribute('news.throttled_count', summary.throttled);
				}
			} finally {
				sentryService.endSpan(analysisSpan);
			}

			const notificationManagerForResponse = getNotificationManager();
			// attemptedDeliveryResults and originalPersistedState are storage-only
			// bookkeeping for the post-response persistence pass; keep them out of
			// the public contract.
			const analysisResults = results;
			const responseResults = (results || []).map(
				({
					attemptedDeliveryResults,
					originalPersistedState,
					analysisRecord,
					_collapsedIntoCluster,
					_clusterDeliveryResults,
					_alertSent,
					_isClusterPrimary,
					...publicResult
				}) => publicResult,
			);
			const tracker = this.volumeTracker || getVolumeTracker();
			const response = {
				success: summary.analyzed > 0 || summary.cached > 0 || summary.throttled > 0,
				partial_success: summary.timeout > 0 || summary.error > 0,
				results: responseResults,
				summary,
				requestedChannels: getRequestedChannels(notificationManagerForResponse, routing),
				deliveredChannels: getDeliveredChannels(results.flatMap((result) => result.deliveryResults || [])),
				totalDurationMs: Date.now() - startTime,
				requestId,
				tokenUsage: tokenUsage.toJSON(),
				windowUsage: tracker.getWindowUsage(),
			};

			if (dryRun) {
				response.dryRun = true;
			}

			if (!response.partial_success) {
				delete response.partial_success;
			}

			console.info('[NewsMonitor] Request complete', {
				requestId,
				totalMs: response.totalDurationMs,
				summary,
			});

			res.status(200).json(response);

			// Fire-and-forget: persist delivered alerts to Firestore after responding to the caller.
			// Failures are caught and logged — delivery is never blocked by storage.
			if (!dryRun && alertStorageService.isEnabled()) {
				const requestedChannels = response.requestedChannels || [];
				// The whole ordered pending-state -> saveAlert -> terminal-state
				// sequence is registered as ONE background task. The response is
				// already finished by this point, so nothing else keeps the
				// process alive: a SIGTERM arriving during the awaited pending
				// transaction would otherwise let waitForBackgroundTasks() observe
				// an empty set and complete shutdown before saveAlert() was ever
				// scheduled, losing the stored alert and its usage data.
				trackBackgroundTask((async () => {
					for (const result of analysisResults || []) {
						if (!result || !result.alert) {
							continue;
						}

						const isCachedRedelivery = result.status === AnalysisStatus.CACHED
							&& Array.isArray(result.attemptedDeliveryResults)
							&& result.attemptedDeliveryResults.some((delivery) => delivery && delivery.success === true);
						const currentDeliveryResults = isCachedRedelivery
							? result.attemptedDeliveryResults
							: (result._collapsedIntoCluster && Array.isArray(result._clusterDeliveryResults)
								? result._clusterDeliveryResults
								: (result.deliveryResults || []));
						if (result.status !== AnalysisStatus.ANALYZED && !isCachedRedelivery) {
							continue;
						}
						if (!currentDeliveryResults.some((delivery) => delivery && delivery.success === true)) {
							continue;
						}

						const persistSymbol = result.alert.symbol || result.symbol;
						const persistCategory = result.alert.eventCategory;
						if (!isCachedRedelivery) {
						// 'pending' closes the double-count window while the write is in flight;
						// a failed outcome ('none') lets the next redelivery own it. Awaited so
						// the durable terminal state can never be buried by this write landing
						// late, and guarded so it cannot overwrite a terminal state another
						// replica already committed.
							await this.cache.markOriginalPersistState(persistSymbol, persistCategory, 'pending', {
								allowedCurrentStates: ['none', 'pending'],
							}).catch(err => console.warn('[NewsMonitor] Failed to record pending storage state:', err.message));
						}
						// Fallback redeliveries embed usage only when they win the ownership
						// claim (process-local and cross-replica atomic), so concurrent
						// channel expansions cannot duplicate it.
						const usageClaimToken = isCachedRedelivery
							? await this.cache.claimUsageOwnership(persistSymbol, persistCategory)
							: null;
						const usageClaimed = !isCachedRedelivery || usageClaimToken !== null;
						const includeUsage = usageClaimed;
						// The Firestore write below has no application deadline, so a slow
						// save could outlive the fixed usage-claim lease and let another
						// replica reclaim the state and persist a second document carrying
						// the same usage. Renew the claim while the write is in flight; a
						// crashed owner stops renewing and is reclaimed within the lease.
						// Only cached redeliveries hold a claim token — fresh writes use
						// the 'pending' state (no lease) and must not start a renewal timer.
						const usageClaimRenewInterval = usageClaimToken
							? setInterval(() => {
								this.cache.renewUsageOwnership(persistSymbol, persistCategory, usageClaimToken)
									.catch(() => {});
							}, this.cache.getUsageClaimRenewIntervalMs())
							: null;
						if (usageClaimRenewInterval && typeof usageClaimRenewInterval.unref === 'function') {
							usageClaimRenewInterval.unref();
						}
						try {
							const savedId = await alertStorageService.saveAlert({
								text: result.alert.text || '',
								symbol: result.alert.symbol || result.symbol,
								// All documents from one request share requestId, so the summary
								// counts this request as a single batch with its full symbol set.
								symbols: symbolsToAnalyze,
								batchId: requestId,
								requestId,
								exchange: result.alert.marketContext && result.alert.marketContext.source === 'binance' ? 'BINANCE' : undefined,
								enriched: Boolean(result.alert.enriched),
								enrichmentData: result.alert.enriched || null,
								tokenUsage: includeUsage ? ((result.alert.enriched && result.alert.enriched.tokenUsage) || null) : null,
								channels: requestedChannels,
								deliveryResults: currentDeliveryResults,
								source: 'news-monitor',
								eventCategory: persistCategory,
								confidence: result.alert.confidence,
								sentimentScore: result.alert.sentimentScore,
								dedupStatus: isCachedRedelivery ? 'cached' : 'fresh',
								telegramChatId: routing.telegramChatId,
								telegramThreadId: routing.telegramThreadId,
								whatsappChatId: routing.whatsappChatId,
								discordWebhookUrl: routing.discordWebhookUrl,
								processingTimeMs: result.totalDurationMs,
							});
							const terminalState = savedId ? 'owned' : 'none';
							if (isCachedRedelivery) {
								if (!usageClaimed) {
									continue;
								}
								await this.cache.markOriginalPersistState(
									persistSymbol,
									persistCategory,
									terminalState,
									{ allowedCurrentStates: ['claimed'], claimToken: usageClaimToken },
								);
							} else {
								await this.cache.markOriginalPersistState(
									persistSymbol,
									persistCategory,
									terminalState,
									{ allowedCurrentStates: ['pending', 'none'] },
								);
							}
						} catch (err) {
							if (isCachedRedelivery) {
								if (usageClaimed) {
									await this.cache.releaseUsageOwnershipClaim(persistSymbol, persistCategory, usageClaimToken)
										.catch(markErr => console.warn('[NewsMonitor] Failed to release usage claim:', markErr.message));
								}
							} else {
								await this.cache.markOriginalPersistState(persistSymbol, persistCategory, 'none', {
									allowedCurrentStates: ['pending', 'none'],
								})
									.catch(markErr => console.warn('[NewsMonitor] Failed to record failed storage state:', markErr.message));
							}
							console.warn('[NewsMonitor] Failed to persist alert to storage:', err.message);
						} finally {
							if (usageClaimRenewInterval) {
								clearInterval(usageClaimRenewInterval);
							}
						}
					}
				})()).catch((err) => {
					// Fail-open: one unusable result must not abort the remaining
					// results in the same batch, nor surface after the response.
					console.warn('[NewsMonitor] Failed to run alert persistence pass:', err.message);
				});
			}

			// Fire-and-forget: persist analysis results to Firestore
			if (!dryRun && newsAnalysisStorageService.isEnabled()) {
				const recordsToPersist = [];
				for (const result of analysisResults || []) {
					if (!result || result.status !== AnalysisStatus.ANALYZED) {
						continue;
					}
					if (result.analysisRecord) {
						recordsToPersist.push(result.analysisRecord);
					}
				}
				if (recordsToPersist.length > 0) {
					newsAnalysisStorageService.recordAnalyses(recordsToPersist)
						.catch((err) => console.warn('[NewsMonitor] Failed to persist news analysis to storage:', err.message));
				}
			}

			return;
		} catch (error) {
			if (error instanceof NotificationRoutingValidationError) {
				return sendErrorFrom(res, 400, {
					error: error.message,
					code: 'INVALID_REQUEST',
					requestId,
				});
			}

			console.error('[NewsMonitor] Unexpected error:', error);

			// Capture runtime error to Sentry (T013) - only for 500 errors
			sentryService.captureRuntimeError({
				channel: 'news-monitor',
				error,
				http: {
					endpoint: '/api/news-monitor',
					method: req.method,
					statusCode: 500,
					requestId,
					featureFlagState: {
						ENABLE_NEWS_MONITOR: process.env.ENABLE_NEWS_MONITOR === 'true',
					},
				},
			});

			return sendErrorFrom(res, 500, {
				error: 'Internal server error. Please try again later.',
				code: 'INTERNAL_ERROR',
				requestId,
			});
		}
	}

	/**
   * Parse request (POST body or GET query params)
   * @param {Express.Request} req - HTTP request
   * @returns {Object} Parsed crypto and stocks arrays
   */
	parseRequest(req) {
		if (req.method === 'GET') {
			return this.parseGetRequest(req);
		}
		return this.parsePostRequest(req);
	}

	/**
   * Parse POST request body
   * @param {Express.Request} req - HTTP request
   * @returns {Object} Parsed crypto, stocks, and categories arrays
   */
	parsePostRequest(req) {
		const body = req.body || {};
		const crypto = Array.isArray(body.crypto) ? body.crypto : undefined;
		const stocks = Array.isArray(body.stocks) ? body.stocks : undefined;
		const categories = body.categories !== undefined ? body.categories : undefined;
		return {
			crypto,
			stocks,
			categories,
		};
	}

	/**
   * Parse GET query parameters
   * @param {Express.Request} req - HTTP request
   * @returns {Object} Parsed crypto, stocks, and categories arrays
   */
	parseGetRequest(req) {
		const { crypto, stocks, categories } = req.query || {};
		let parsedCategories;
		if (typeof categories === 'string') {
			parsedCategories = categories.split(',').map(s => s.trim());
		} else if (Array.isArray(categories)) {
			parsedCategories = categories.map(s => (typeof s === 'string' ? s.trim() : s));
		} else if (categories !== undefined) {
			parsedCategories = categories;
		}
		return {
			crypto: typeof crypto === 'string' ? crypto.split(',').map(s => s.trim()) : undefined,
			stocks: typeof stocks === 'string' ? stocks.split(',').map(s => s.trim()) : undefined,
			categories: parsedCategories,
		};
	}

	/**
   * Validate categories parameter
   * @param {string[]|undefined} categories - Array of categories
   * @returns {string|null} Error message or null if valid
   */
	validateCategories(categories) {
		if (categories === undefined) {
			return null;
		}

		if (!Array.isArray(categories)) {
			return 'Categories must be an array';
		}

		if (categories.length === 0) {
			return 'Categories must not be empty';
		}

		for (const cat of categories) {
			if (typeof cat !== 'string' || !cat.trim()) {
				return 'Categories must contain non-empty strings';
			}
			const normalized = cat.trim().toLowerCase();
			if (!ALLOWED_EVENT_CATEGORIES.includes(normalized)) {
				return `Invalid category: "${cat}". Allowed categories: ${ALLOWED_EVENT_CATEGORIES.join(', ')}`;
			}
		}

		return null;
	}

	/**
   * Validate request parameters
   * @param {string[]} symbols - Array of symbols
   * @returns {string|null} Error message or null if valid
   */
	validateRequest(symbols) {
		if (!Array.isArray(symbols)) {
			return 'Symbols must be an array';
		}

		if (symbols.length > this.maxSymbols) {
			return `Too many symbols requested (max: ${this.maxSymbols})`;
		}

		for (const symbol of symbols) {
			if (typeof symbol !== 'string') {
				return 'All symbols must be strings';
			}
			if (symbol.length === 0 || symbol.length > 20) {
				return `Symbol must be 1-20 characters: ${symbol}`;
			}
			if (!/^[A-Z0-9_]+$/i.test(symbol)) {
				return `Symbol must be alphanumeric (with underscore): ${symbol}`;
			}
		}

		return null;
	}

	/**
   * Get default symbols from environment variables
   * @returns {string[]} Array of default symbols
   */
	getDefaultSymbols() {
		const crypto = this.getSymbolsFromEnv('NEWS_SYMBOLS_CRYPTO');
		const stocks = this.getSymbolsFromEnv('NEWS_SYMBOLS_STOCKS');

		return [...crypto, ...stocks];
	}

	getSymbolsFromEnv(name) {
		return (resolveRemoteOverride(name) ?? process.env[name] ?? '').split(',').map(s => s.trim()).filter(Boolean);
	}

	getAssetClassBySymbol(crypto, stocks, useDefaults) {
		const cryptoSymbols = useDefaults ? this.getSymbolsFromEnv('NEWS_SYMBOLS_CRYPTO') : (crypto || []);
		const stockSymbols = useDefaults ? this.getSymbolsFromEnv('NEWS_SYMBOLS_STOCKS') : (stocks || []);
		const assetClassBySymbol = {};

		for (const symbol of cryptoSymbols) {
			assetClassBySymbol[String(symbol).trim().toUpperCase()] = 'crypto';
		}
		for (const symbol of stockSymbols) {
			assetClassBySymbol[String(symbol).trim().toUpperCase()] = 'stock';
		}

		return assetClassBySymbol;
	}

	/**
   * Generate analysis summary statistics
   * @param {Object[]} results - Array of AnalysisResult objects
   * @returns {Object} Summary object
   */
	generateSummary(results) {
		const summary = {
			total: results.length,
			analyzed: 0,
			cached: 0,
			throttled: 0,
			timeout: 0,
			error: 0,
			quota_exhausted: 0,
			alerts_sent: 0,
			narrativeClustered: 0,
		};

		let derivedAlertsCount = 0;
		let marketContextAlertsCount = 0;
		let collapsedCount = 0;

		for (const result of results) {
			if (result.status === AnalysisStatus.ANALYZED) {
				summary.analyzed++;
				if (result.alert && !result._collapsedIntoCluster) {
					summary.alerts_sent++;
				}
				if (result._collapsedIntoCluster) {
					collapsedCount++;
				}
			} else if (result.status === AnalysisStatus.CACHED) {
				summary.cached++;
				if (result.alert) {
					summary.alerts_sent++;
				}
			} else if (result.status === AnalysisStatus.THROTTLED) {
				summary.throttled++;
			} else if (result.status === AnalysisStatus.TIMEOUT) {
				summary.timeout++;
			} else if (result.status === AnalysisStatus.ERROR) {
				summary.error++;
				if (result.error && result.error.code === 'GEMINI_QUOTA_EXHAUSTED') {
					summary.quota_exhausted++;
				}
			}

			// Barrier provenance tally (issue #809 / CB-???): report how
			// many alerts carried derived (heuristic) vs provider-supplied
			// (marketContext) barriers so operators can see at a glance
			// whether news alerts are relying on heuristic stop/targets.
			const alertWithBarriers = result && result.alert;
			const barriers = alertWithBarriers ? result.alert.barriers : null;
			if (barriers && barriers.source === 'derived') {
				derivedAlertsCount++;
			} else if (barriers && barriers.source === 'marketContext') {
				marketContextAlertsCount++;
			}
		}

		summary.narrativeClustered = collapsedCount;

		const totalAlertsWithBarriers = derivedAlertsCount + marketContextAlertsCount;
		if (totalAlertsWithBarriers > 0) {
			summary.barrierProvenance = {
				derivedAlertsCount,
				marketContextAlertsCount,
				totalAlertsWithBarriers,
			};
		}

		return summary;
	}

	/**
	 * Handle GET /api/news-monitor/summary
	 */
	async handleSummary(req, res) {
		try {
			if (!newsAnalysisStorageService.isEnabled()) {
				return sendErrorFrom(res, 403, {
					error: 'News analysis storage feature is disabled. Set ENABLE_FIRESTORE_NEWS_ANALYSIS=true to enable.',
					code: 'FEATURE_DISABLED',
				});
			}

			const { from, to, limit, symbol, threshold } = req.query || {};

			let parsedFrom;
			if (from !== undefined) {
				if (typeof from !== 'string' || !from.trim() || Number.isNaN(Date.parse(from))) {
					return sendErrorFrom(res, 400, {
						error: 'Invalid from timestamp. Use an ISO-8601 timestamp.',
						code: 'INVALID_REQUEST',
					});
				}
				parsedFrom = new Date(from).toISOString();
			}

			let parsedTo;
			if (to !== undefined) {
				if (typeof to !== 'string' || !to.trim() || Number.isNaN(Date.parse(to))) {
					return sendErrorFrom(res, 400, {
						error: 'Invalid to timestamp. Use an ISO-8601 timestamp.',
						code: 'INVALID_REQUEST',
					});
				}
				parsedTo = new Date(to).toISOString();
			}

			let parsedLimit = 500;
			if (limit !== undefined) {
				const n = Number(limit);
				if (!Number.isInteger(n) || n < 1 || n > 1000) {
					return sendErrorFrom(res, 400, {
						error: 'Invalid limit. Use an integer between 1 and 1000.',
						code: 'INVALID_REQUEST',
					});
				}
				parsedLimit = n;
			}

			let parsedThreshold = 0.7;
			if (threshold !== undefined) {
				const th = Number(threshold);
				if (!Number.isFinite(th) || th < 0 || th > 1) {
					return sendErrorFrom(res, 400, {
						error: 'Invalid threshold. Use a number between 0 and 1.',
						code: 'INVALID_REQUEST',
					});
				}
				parsedThreshold = th;
			}

			const parsedSymbol = typeof symbol === 'string' && symbol.trim() ? symbol.trim().toUpperCase() : undefined;

			const summary = await newsAnalysisStorageService.summarizeAnalyses({
				from: parsedFrom,
				to: parsedTo,
				limit: parsedLimit,
				symbol: parsedSymbol,
				threshold: parsedThreshold,
			});

			return res.status(200).json({ success: true, ...summary });
		} catch (error) {
			if (error && error.code === 'FEATURE_DISABLED') {
				return sendErrorFrom(res, 403, {
					error: error.message,
					code: 'FEATURE_DISABLED',
				});
			}
			if (error && (error.code === 'STORAGE_UNAVAILABLE' || isFirestoreErrorCategory(error?.category) || error?.name === 'FirebaseError')) {
				const body = {
					error: error.message || 'News analysis storage is unavailable.',
					code: 'STORAGE_UNAVAILABLE',
				};
				if (isFirestoreErrorCategory(error?.category)) {
					body.category = error.category;
				}
				if (error?.missingIndex === true) {
					body.missingIndex = true;
				}
				return sendErrorFrom(res, 503, body);
			}
			console.error('[NewsMonitor] Error in handleSummary:', error);
			return sendErrorFrom(res, 500, {
				error: 'Internal server error while summarizing news analyses.',
				code: 'INTERNAL_ERROR',
			});
		}
	}

	/**
	 * Handle GET /api/news-monitor/analyses
	 */
	async handleListAnalyses(req, res) {
		try {
			if (!newsAnalysisStorageService.isEnabled()) {
				return sendErrorFrom(res, 403, {
					error: 'News analysis storage feature is disabled. Set ENABLE_FIRESTORE_NEWS_ANALYSIS=true to enable.',
					code: 'FEATURE_DISABLED',
				});
			}

			// `before` is the published cursor parameter (the shared `BeforeCursor` openapi
			// component, also used by /api/outcomes and /api/symbol-analyses); `beforeCursor`
			// stays accepted as a deprecated alias. Reading only `beforeCursor` made a
			// documented `before` request return page one forever.
			const { from, to, limit, symbol, eventCategory, before: beforeParam, beforeCursor: beforeCursorAlias } = req.query || {};

			let parsedFrom;
			if (from !== undefined) {
				if (typeof from !== 'string' || !from.trim() || Number.isNaN(Date.parse(from))) {
					return sendErrorFrom(res, 400, {
						error: 'Invalid from timestamp. Use an ISO-8601 timestamp.',
						code: 'INVALID_REQUEST',
					});
				}
				parsedFrom = new Date(from).toISOString();
			}

			let parsedTo;
			if (to !== undefined) {
				if (typeof to !== 'string' || !to.trim() || Number.isNaN(Date.parse(to))) {
					return sendErrorFrom(res, 400, {
						error: 'Invalid to timestamp. Use an ISO-8601 timestamp.',
						code: 'INVALID_REQUEST',
					});
				}
				parsedTo = new Date(to).toISOString();
			}

			let parsedLimit = 50;
			if (limit !== undefined) {
				const n = Number(limit);
				if (!Number.isInteger(n) || n < 1 || n > 100) {
					return sendErrorFrom(res, 400, {
						error: 'Invalid limit. Use an integer between 1 and 100.',
						code: 'INVALID_REQUEST',
					});
				}
				parsedLimit = n;
			}

			const parsedSymbol = typeof symbol === 'string' && symbol.trim() ? symbol.trim().toUpperCase() : undefined;
			const parsedCategory = typeof eventCategory === 'string' && eventCategory.trim() ? eventCategory.trim().toLowerCase() : undefined;
			const rawCursor = typeof beforeParam === 'string' && beforeParam.trim() ? beforeParam : beforeCursorAlias;
			const parsedCursor = typeof rawCursor === 'string' && rawCursor.trim() ? rawCursor.trim() : undefined;

			const result = await newsAnalysisStorageService.listAnalyses({
				from: parsedFrom,
				to: parsedTo,
				limit: parsedLimit,
				symbol: parsedSymbol,
				eventCategory: parsedCategory,
				beforeCursor: parsedCursor,
			});

			return res.status(200).json({ success: true, ...result });
		} catch (error) {
			if (error && error.code === 'FEATURE_DISABLED') {
				return sendErrorFrom(res, 403, {
					error: error.message,
					code: 'FEATURE_DISABLED',
				});
			}
			if (error && (error.code === 'STORAGE_UNAVAILABLE' || isFirestoreErrorCategory(error?.category) || error?.name === 'FirebaseError')) {
				const body = {
					error: error.message || 'News analysis storage is unavailable.',
					code: 'STORAGE_UNAVAILABLE',
				};
				if (isFirestoreErrorCategory(error?.category)) {
					body.category = error.category;
				}
				if (error?.missingIndex === true) {
					body.missingIndex = true;
				}
				return sendErrorFrom(res, 503, body);
			}
			console.error('[NewsMonitor] Error in handleListAnalyses:', error);
			return sendErrorFrom(res, 500, {
				error: 'Internal server error while listing news analyses.',
				code: 'INTERNAL_ERROR',
			});
		}
	}
}

// Singleton instance
let instance = null;

function getNewsMonitor() {
	if (!instance) {
		instance = new NewsMonitorHandler();
	}
	return instance;
}

module.exports = {
	getNewsMonitor,
	NewsMonitorHandler,
};
