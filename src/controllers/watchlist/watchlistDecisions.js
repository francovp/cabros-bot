'use strict';

/**
 * POST /api/watchlist/decisions (issue #1600).
 *
 * Read-only decision explanations: validates the bounded signal list, then
 * delegates to WatchlistDecisionService. This handler never places orders,
 * reserves cooldown/idempotency state, persists records, or sends messages.
 * Market-only requests are served to admin viewers; `accountMode: true`
 * additionally requires the Binance trading access gate at the route layer,
 * and account state stays `unknown` whenever that access cannot be proven.
 */

const sentryService = require('../../services/monitoring/SentryService');
const { sendErrorFrom } = require('../../lib/errorEnvelope');
const { resolveRequestId } = require('../../lib/requestDeadline');
const {
	watchlistDecisionService,
	validateWatchlistDecisionRequest,
	WatchlistDecisionValidationError,
} = require('../../services/watchlist/WatchlistDecisionService');

function createPostWatchlistDecisions(service = watchlistDecisionService) {
	return async function postWatchlistDecisions(req, res) {
		const startTime = Date.now();
		try {
			const validated = validateWatchlistDecisionRequest(req.body);
			const result = await service.explainDecisions(validated, { nowMs: Date.now(), signal: req.requestDeadlineSignal });
			return res.status(200).json({
				success: true,
				...result,
				requestId: resolveRequestId(req),
				processingTimeMs: Math.max(0, Date.now() - startTime),
			});
		} catch (error) {
			if (error instanceof WatchlistDecisionValidationError || error?.code === 'INVALID_REQUEST') {
				return sendErrorFrom(res, 400, {
					error: error.message,
					code: 'INVALID_REQUEST',
				}, { req });
			}
			console.error('[WatchlistDecisionsController] Request failed:', error?.message || error);
			try {
				sentryService.captureRuntimeError({
					channel: 'watchlist-decisions-controller',
					error,
					http: { endpoint: '/api/watchlist/decisions', method: 'POST', statusCode: 500 },
				});
			} catch (monitoringError) {
				console.warn('[WatchlistDecisionsController] Sentry capture failed:', monitoringError.message);
			}
			return sendErrorFrom(res, 500, {
				error: 'Internal server error',
				code: 'INTERNAL_ERROR',
			}, { req });
		}
	};
}

const postWatchlistDecisions = createPostWatchlistDecisions();

module.exports = {
	postWatchlistDecisions,
	createPostWatchlistDecisions,
};
