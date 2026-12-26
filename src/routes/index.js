const express = require('express');
const { postAlert } = require('../controllers/webhooks/handlers/alert/alert');
const { postMessage } = require('../controllers/webhooks/handlers/message/message');
const { postExpandedAnalysisAlert } = require('../controllers/webhooks/handlers/expandedAnalysisAlert/expandedAnalysisAlert');
const { postMarketScannerAlert } = require('../controllers/webhooks/handlers/marketScanner/marketScanner');
const {
	postPreset,
	listPresets,
	getPreset,
	deletePreset,
	updatePreset,
	postRunPreset,
} = require('../controllers/webhooks/handlers/scannerPresets/scannerPresets');
const {
	listChatSubscriptions,
	createChatSubscription,
	deleteChatSubscription,
	getChatSubscriptionStatus,
} = require('../controllers/webhooks/handlers/chatSubscriptions/chatSubscriptions');
const { postVolumeConfirmation } = require('../controllers/webhooks/handlers/volumeConfirmation/volumeConfirmation');
const { postSymbolAnalysis } = require('../controllers/webhooks/handlers/symbolAnalysis/symbolAnalysis');
const { postCanaryAlert } = require('../controllers/webhooks/handlers/canaryAlert/canaryAlert');
const {
	postCreateJob,
	getJobList,
	getJobStatus,
	postCancelJob,
	postRetryJob,
	postRetryFailedJob,
} = require('../controllers/webhooks/handlers/jobs/jobs');
const { getSnooze, postSnooze, deleteSnooze } = require('../controllers/ops/snooze');
const { postOperationEstimate } = require('../controllers/operations/estimate');
const {
	listAlerts,
	getAlertById,
	replayAlert,
	batchReplayAlerts,
	batchExportAlerts,
	batchDeleteAlerts,
	summarizeAlerts,
	exportAlerts,
	listReplays,
	submitFeedback,
	getFeedbackSummary,
	acknowledgeAlert,
	getAcknowledgementBreakdown,
} = require('../controllers/alerts/alerts');
const {
	postResolveSymbol,
	getAliases,
} = require('../controllers/webhooks/handlers/symbols/symbols');
const { postPremarket } = require('../controllers/premarket/premarket');
const {
	listOutcomes,
	listOutcomeChanges,
	summarizeOutcomes,
	getOutcomesLeaderboard,
	getOutcomesCooccurrence,
	getOutcomesCalibration,
	getOutcomesTrend,
	getOutcomeById,
	exportOutcomes,
} = require('../controllers/outcomes/outcomes');
const { getPortfolioSnapshot } = require('../controllers/portfolio/portfolio');
const { listSymbolAnalyses, summarizeSymbolAnalyses } = require('../controllers/symbolAnalyses/symbolAnalyses');
const { listWatchlistFeed } = require('../controllers/watchlistFeed/watchlistFeed');
const { listEnrollments } = require('../controllers/webhooks/handlers/enrollments/enrollments');
const { getPreferencesHandler, putPreferencesHandler, deletePreferencesHandler } = require('../controllers/preferences/preferences');
const {
	getCompareStrategies,
	postWalkForward,
	postBacktest,
} = require('../controllers/research/strategyResearch');
const {
	listSubscribers,
	postSubscriber,
	getSubscriber,
	updateSubscriber,
	deleteSubscriber,
	testSubscriber,
} = require('../controllers/subscribers/alertSubscribers');
const { validateApiKey, validateWebhookSignature } = require('../lib/auth');
const { validateRequest } = require('../lib/requestValidator');
const { getPretradeCheckHandler } = require('../controllers/pretradeCheck/pretradeCheck');
const { getApiStatus } = require('../controllers/status');
const { getMetrics } = require('../controllers/observability/metrics');
const { listDeliveryIncidents } = require('../controllers/observability/deliveryIncidents');
const {
	postBinanceOrder,
	getBinanceOrders,
	getBinanceOpenOrders,
	getBinanceBrackets,
	deleteBinanceOrder,
	getBinanceOrderAudit,
	postBinanceOrderPreview,
	getBinanceAccountBalances,
} = require('../controllers/trading/binanceOrders');
const {
	postBinancePause,
	postBinanceResume,
	getBinancePause,
} = require('../controllers/trading/binanceTradingControl');
const {
	getPositions,
	getPnlSummary,
	getTrades,
} = require('../controllers/trading/tradeLedger');
const {
	getBinanceReconciliation,
	getBinanceReconciliationById,
	postResolveAmbiguousReservation,
} = require('../controllers/trading/binanceReconciliation');
const {
	getAutoTradeGateStatus,
	listAutoTradeGateDecisions,
} = require('../controllers/trading/autoTradeGate');
const { postWatchlistDecisions } = require('../controllers/watchlist/watchlistDecisions');
const {
	requireFuturesSandboxEnabled,
	getFuturesSandboxStatus,
	getFuturesSandboxPosition,
	postFuturesSandboxShort,
	deleteFuturesSandboxShort,
	postFuturesSandboxProtection,
	getFuturesSandboxReconciliation,
	postResolveFuturesSandboxReconciliation,
} = require('../controllers/trading/futuresSandbox');
const { postTestAlert } = require('../controllers/admin/testAlert');
const { handleSseStream } = require('../controllers/admin/sseEvents');
const { idempotencyMiddleware } = require('../lib/idempotency');
const { withConditionalGet } = require('../lib/conditionalGet');
const {
	ADMIN_OPERATOR,
	ADMIN_VIEWER,
	requireAdminRole,
	requireConfiguredAdminAccess,
	requireConfiguredBinanceTradingAccess,
	requireConfiguredSseAccess,
	validateAdminAccess,
	validateOutcomeChangesAccess,
	validateWatchlistFeedAccess,
} = require('../lib/adminAuth');
const { maintenanceModeMiddleware, setBotGetter } = require('../lib/maintenanceMode');

// Watchlist decisions (issue #1600): market-only reads use the standard
// admin-viewer gate. Explicit account mode additionally requires the
// Binance trading access gate, mirroring the balances endpoint, so
// market-only credentials can never infer Spot account state.
function watchlistReadAccess(req, res, next) {
	const accountModeRequested = req.query?.accountMode === 'true' || req.body?.accountMode === true;
	const access = accountModeRequested ? requireConfiguredBinanceTradingAccess : validateAdminAccess;
	return access(req, res, () => requireAdminRole(ADMIN_VIEWER)(req, res, next));
}

function getRoutes(botOrGetter) {
	setBotGetter(botOrGetter);
	const router = express.Router();
	const adminRead = [validateAdminAccess, requireAdminRole(ADMIN_VIEWER)];
	const adminWrite = [validateAdminAccess, requireAdminRole(ADMIN_OPERATOR)];
	const conditionalGet = withConditionalGet;
	const sseRead = [requireConfiguredSseAccess, requireAdminRole(ADMIN_VIEWER)];
	const binanceOrderRead = [requireConfiguredBinanceTradingAccess, requireAdminRole(ADMIN_VIEWER)];
	const binanceOrderWrite = [requireConfiguredBinanceTradingAccess, requireAdminRole(ADMIN_OPERATOR)];
	router.post('/webhook/alert', validateApiKey, validateWebhookSignature, maintenanceModeMiddleware, validateRequest('/api/webhook/alert'), idempotencyMiddleware, postAlert(botOrGetter));
	router.post('/webhook/message', validateApiKey, validateWebhookSignature, maintenanceModeMiddleware, validateRequest('/api/webhook/message'), idempotencyMiddleware, postMessage(botOrGetter));
	router.post('/webhook/expanded-analysis-alert', validateApiKey, validateWebhookSignature, maintenanceModeMiddleware, validateRequest('/api/webhook/expanded-analysis-alert'), idempotencyMiddleware, postExpandedAnalysisAlert(botOrGetter));
	router.post('/webhook/market-scanner-alert', validateApiKey, validateWebhookSignature, maintenanceModeMiddleware, validateRequest('/api/webhook/market-scanner-alert'), idempotencyMiddleware, postMarketScannerAlert(botOrGetter));
	// Rate limited by the app-wide src/lib/rateLimiter (app.use): volume confirmation
	// uses the standard tier (30/minute), and symbol analysis uses the heavy tier (5/minute).
	// CodeQL's js/missing-rate-limiting cannot see the app-level middleware.
	/* codeql[js/missing-rate-limiting] */
	router.post('/webhook/volume-confirmation', validateApiKey, validateWebhookSignature, maintenanceModeMiddleware, validateRequest('/api/webhook/volume-confirmation'), idempotencyMiddleware, postVolumeConfirmation());
	/* codeql[js/missing-rate-limiting] */
	router.post('/webhook/symbol-analysis', validateApiKey, validateWebhookSignature, maintenanceModeMiddleware, validateRequest('/api/webhook/symbol-analysis'), idempotencyMiddleware, postSymbolAnalysis());
	router.post('/webhook/canary-alert', validateApiKey, postCanaryAlert(botOrGetter));
	router.get('/alerts', ...adminRead, conditionalGet(listAlerts));
	router.get('/alerts/replays', ...adminRead, conditionalGet(listReplays));
	router.get('/alerts/summary', ...adminRead, conditionalGet(summarizeAlerts));
	router.get('/alerts/export', ...adminRead, conditionalGet(exportAlerts));
	router.post('/alerts/batch/replay', ...adminWrite, idempotencyMiddleware, batchReplayAlerts(botOrGetter));
	router.post('/alerts/batch/export', ...adminRead, batchExportAlerts);
	router.post('/alerts/batch/delete', ...adminWrite, batchDeleteAlerts);
	router.post('/alerts/:alertId/replay', ...adminWrite, idempotencyMiddleware, replayAlert(botOrGetter));
	router.get('/alerts/:alertId', ...adminRead, conditionalGet(getAlertById));
	router.post('/alerts/feedback', ...adminWrite, idempotencyMiddleware, submitFeedback);
	router.get('/alerts/feedback/summary', ...adminRead, conditionalGet(getFeedbackSummary));
	router.post('/alerts/:alertId/acknowledge', ...adminWrite, idempotencyMiddleware, acknowledgeAlert);
	router.get('/alerts/:alertId/acknowledgements/breakdown', ...adminRead, conditionalGet(getAcknowledgementBreakdown));
	router.post('/admin/test-alert', ...adminWrite, idempotencyMiddleware, postTestAlert(botOrGetter));
	router.get('/admin/events', ...sseRead, handleSseStream);
	/* codeql[js/missing-rate-limiting] */
	router.post('/watchlist/decisions', watchlistReadAccess, postWatchlistDecisions);
	router.get('/outcomes', ...adminRead, conditionalGet(listOutcomes));
	router.get('/outcomes/changes', validateOutcomeChangesAccess, conditionalGet(listOutcomeChanges));
	router.get('/watchlist/feed', validateWatchlistFeedAccess, conditionalGet(listWatchlistFeed));
	router.get('/outcomes/summary', ...adminRead, conditionalGet(summarizeOutcomes));
	router.get('/outcomes/leaderboard', ...adminRead, conditionalGet(getOutcomesLeaderboard));
	router.get('/outcomes/cooccurrence', ...adminRead, conditionalGet(getOutcomesCooccurrence));
	router.get('/pretrade-check', ...adminRead, conditionalGet(getPretradeCheckHandler()));
	router.post('/premarket', ...adminWrite, postPremarket());
	router.get('/portfolio/snapshot', ...adminRead, conditionalGet(getPortfolioSnapshot));
	router.get('/outcomes/trend', ...adminRead, conditionalGet(getOutcomesTrend));
	router.get('/enrollments', ...adminRead, conditionalGet(listEnrollments));
	router.get('/outcomes/calibration', ...adminRead, conditionalGet(getOutcomesCalibration));
	router.get('/outcomes/export', ...adminRead, conditionalGet(exportOutcomes));
	router.get('/outcomes/:outcomeId', ...adminRead, conditionalGet(getOutcomeById));
	router.get('/symbol-analyses', ...adminRead, conditionalGet(listSymbolAnalyses));
	router.get('/symbol-analyses/summary', ...adminRead, conditionalGet(summarizeSymbolAnalyses));
	router.post('/scanner-presets', ...adminWrite, postPreset);
	router.get('/scanner-presets', ...adminRead, conditionalGet(listPresets));
	router.get('/scanner-presets/:id', ...adminRead, conditionalGet(getPreset));
	router.put('/scanner-presets/:id', ...adminWrite, updatePreset);
	router.delete('/scanner-presets/:id', ...adminWrite, deletePreset);
	router.post('/scanner-presets/:id/run', ...adminWrite, idempotencyMiddleware, postRunPreset(botOrGetter));
	router.get('/chat-subscriptions', ...adminRead, listChatSubscriptions);
	router.post('/chat-subscriptions', ...adminWrite, idempotencyMiddleware, createChatSubscription);
	router.delete('/chat-subscriptions/:subscriptionId', ...adminWrite, deleteChatSubscription);
	router.delete('/chat-subscriptions', ...adminWrite, deleteChatSubscription);
	router.get('/chat-subscriptions/status', ...adminRead, getChatSubscriptionStatus);

	// Issue #745 — pre-flight cost estimate. validateApiKey keeps admin tier; no idempotency (probes mutate nothing).
	router.post('/operations/estimate', validateApiKey, postOperationEstimate);

	// Strategy research (TradingView MCP backtest / compare / walk-forward).
	// Gated by validateApiKey plus the ENABLE_STRATEGY_RESEARCH feature flag:
	// read-only analytics over upstream MCP results, not operator data, so
	// adminRead would be the wrong tier. Each handler is a factory that
	// returns the express handler.
	// Rate limited by the app-wide src/lib/rateLimiter (app.use).
	// CodeQL's js/missing-rate-limiting cannot see the app-level middleware.
	/* codeql[js/missing-rate-limiting] */
	router.get('/research/strategies', validateApiKey, getCompareStrategies());
	/* codeql[js/missing-rate-limiting] */
	router.post('/research/walk-forward', validateApiKey, postWalkForward());
	/* codeql[js/missing-rate-limiting] */
	router.post('/research/backtest', validateApiKey, postBacktest());

	// Symbol alias resolver (issue #845) — operator-only lookup endpoints.
	router.post('/symbols/resolve', ...adminWrite, postResolveSymbol());
	router.get('/symbols/aliases', ...adminRead, conditionalGet(getAliases()));

	// Alert subscriber webhook endpoints
	router.get('/alert-subscribers', ...adminRead, conditionalGet(listSubscribers));
	router.post('/alert-subscribers', ...adminWrite, idempotencyMiddleware, postSubscriber);
	router.get('/alert-subscribers/:id', ...adminRead, conditionalGet(getSubscriber));
	router.put('/alert-subscribers/:id', ...adminWrite, updateSubscriber);
	router.patch('/alert-subscribers/:id', ...adminWrite, updateSubscriber);
	router.delete('/alert-subscribers/:id', ...adminWrite, deleteSubscriber);
	router.post('/alert-subscribers/:id/test', ...adminWrite, idempotencyMiddleware, testSubscriber);

	// Per-chat alert preferences endpoints
	router.get('/preferences/:channel/:chatId', ...adminRead, conditionalGet(getPreferencesHandler));
	router.put('/preferences/:channel/:chatId', ...adminWrite, putPreferencesHandler);
	router.delete('/preferences/:channel/:chatId', ...adminWrite, deletePreferencesHandler);

	// Async job endpoints
	router.post('/jobs/tradingview-analysis', ...adminWrite, idempotencyMiddleware, postCreateJob(botOrGetter));
	router.get('/jobs', ...adminRead, conditionalGet(getJobList));
	router.get('/jobs/:jobId', ...adminRead, conditionalGet(getJobStatus));
	router.post('/jobs/:jobId/cancel', ...adminWrite, postCancelJob);
	router.post('/jobs/:jobId/retry', ...adminWrite, idempotencyMiddleware, postRetryJob(botOrGetter));
	router.post('/jobs/:jobId/retry-failed', ...adminWrite, idempotencyMiddleware, postRetryFailedJob(botOrGetter));
	router.get('/trading/binance/orders/open', ...binanceOrderRead, conditionalGet(getBinanceOpenOrders));
	router.get('/trading/binance/orders', ...binanceOrderRead, conditionalGet(getBinanceOrders));
	router.get('/trading/binance/brackets', ...binanceOrderRead, conditionalGet(getBinanceBrackets));
	router.get('/trading/binance/orders/audit', ...binanceOrderRead, conditionalGet(getBinanceOrderAudit));
	router.post('/trading/binance/orders/preview', ...binanceOrderRead, postBinanceOrderPreview);
	router.get('/trading/binance/account/balances', ...binanceOrderRead, conditionalGet(getBinanceAccountBalances));
	router.post('/trading/binance/orders', ...binanceOrderWrite, idempotencyMiddleware, postBinanceOrder);
	router.delete('/trading/binance/orders', ...binanceOrderWrite, deleteBinanceOrder);
	router.get('/trading/binance/pause', ...binanceOrderRead, conditionalGet(getBinancePause));
	router.post('/trading/binance/pause', ...binanceOrderWrite, idempotencyMiddleware, postBinancePause);
	router.post('/trading/binance/resume', ...binanceOrderWrite, idempotencyMiddleware, postBinanceResume);
	router.get('/trading/auto-trade/decisions', ...adminRead, conditionalGet(listAutoTradeGateDecisions));
	router.get('/trading/auto-trade/status/:signalId', ...adminRead, getAutoTradeGateStatus);
	router.get('/trading/binance/reconciliation', ...binanceOrderRead, conditionalGet(getBinanceReconciliation));
	router.get('/trading/binance/reconciliation/:reservationId', ...binanceOrderRead, conditionalGet(getBinanceReconciliationById));
	router.post('/trading/binance/reconciliation/:reservationId', ...binanceOrderWrite, idempotencyMiddleware, postResolveAmbiguousReservation);
	router.get('/trading/positions', ...adminRead, conditionalGet(getPositions));
	router.get('/trading/pnl/summary', ...adminRead, conditionalGet(getPnlSummary));
	router.get('/trading/trades', ...adminRead, conditionalGet(getTrades));

	// Isolated sandbox-only USDⓈ-M futures adapter (issue #1605). Separate
	// credential, fixed sandbox host, own namespace and own reservations. The
	// Spot pilot routes above are untouched. No automation is wired here.
	const futuresSandboxRead = [...adminRead, requireFuturesSandboxEnabled];
	const futuresSandboxWrite = [...adminWrite, requireFuturesSandboxEnabled];
	router.get('/trading/futures-sandbox/status', ...adminRead, getFuturesSandboxStatus);
	router.get('/trading/futures-sandbox/position', ...futuresSandboxRead, getFuturesSandboxPosition);
	router.post('/trading/futures-sandbox/shorts', ...futuresSandboxWrite, idempotencyMiddleware, postFuturesSandboxShort);
	router.delete('/trading/futures-sandbox/shorts', ...futuresSandboxWrite, idempotencyMiddleware, deleteFuturesSandboxShort);
	router.post('/trading/futures-sandbox/protection', ...futuresSandboxWrite, idempotencyMiddleware, postFuturesSandboxProtection);
	router.get('/trading/futures-sandbox/reconciliation', ...futuresSandboxRead, getFuturesSandboxReconciliation);
	router.post('/trading/futures-sandbox/reconciliation/:reservationId', ...futuresSandboxWrite, idempotencyMiddleware, postResolveFuturesSandboxReconciliation);

	const { getNewsMonitor } = require('../controllers/webhooks/handlers/newsMonitor/newsMonitor');
	const {
		postPauseNewsMonitor,
		postResumeNewsMonitor,
		getNewsMonitorStatus,
	} = require('../controllers/webhooks/handlers/newsMonitor/pauseState');
	const newsMonitor = getNewsMonitor();
	router.get('/news-monitor/summary', ...adminRead, conditionalGet(newsMonitor.handleSummary.bind(newsMonitor)));
	router.get('/news-monitor/analyses', ...adminRead, conditionalGet(newsMonitor.handleListAnalyses.bind(newsMonitor)));
	router.post('/news-monitor', validateApiKey, maintenanceModeMiddleware, newsMonitor.handleRequest.bind(newsMonitor));
	router.get('/news-monitor', validateApiKey, maintenanceModeMiddleware, newsMonitor.handleRequest.bind(newsMonitor));
	router.post('/news-monitor/pause', ...adminWrite, postPauseNewsMonitor);
	router.post('/news-monitor/resume', ...adminWrite, postResumeNewsMonitor);
	router.get('/news-monitor/status', ...adminRead, conditionalGet(getNewsMonitorStatus));

	router.get('/status', ...adminRead, conditionalGet(getApiStatus, { trackStats: false }));
	router.get('/capabilities', ...adminRead, conditionalGet(getApiStatus, { trackStats: false }));
	router.get('/metrics', ...adminRead, conditionalGet(getMetrics));
	router.get('/delivery-incidents', ...adminRead, conditionalGet(listDeliveryIncidents));

	const { getSelfTest, postSelfTestRun } = require('../controllers/diagnostics/selftest');
	router.get('/selftest', ...adminRead, conditionalGet(getSelfTest(botOrGetter)));
	router.post('/selftest/run', ...adminWrite, postSelfTestRun(botOrGetter));

	// Public, unauthenticated deployment banner snapshot for external
	// status pages / badge generators. Mounted under /api so the path
	// appears in the OpenAPI contract but explicitly opts out of API-key
	// auth via `security: []` (see src/openapi/openapi.json).
	const { getEnvironmentBannerPayload } = require('../lib/environmentBanner');
	router.get('/banner', conditionalGet((req, res) => {
		return res.status(200).json(getEnvironmentBannerPayload());
	}));

	const { getDemoAlert, getDemoOutcomes, getDemoScanner } = require('../controllers/demo');
	router.get('/demo/alert', validateApiKey, getDemoAlert());
	router.get('/demo/outcomes', validateApiKey, getDemoOutcomes());
	router.get('/demo/scanner', validateApiKey, getDemoScanner());

	router.get('/ops/snooze', ...adminRead, conditionalGet(getSnooze));
	router.post('/ops/snooze', ...adminWrite, postSnooze);
	router.delete('/ops/snooze', ...adminWrite, deleteSnooze);

	const {
		getReleaseNotes,
		getReleaseNotesVersion,
	} = require('../controllers/releaseNotes/releaseNotes');
	router.get('/release-notes', ...adminRead, conditionalGet(getReleaseNotes));
	router.get('/release-notes/:version', ...adminRead, conditionalGet(getReleaseNotesVersion));

	return router;
}

module.exports = { getRoutes };
