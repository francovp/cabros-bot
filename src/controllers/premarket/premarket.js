'use strict';

const {
	premarketBriefService,
	parseSymbolsInput,
} = require('../../services/premarket/PremarketBriefService');
const { sendError } = require('../../lib/errorEnvelope');
const sentryService = require('../../services/monitoring/SentryService');

function postPremarket() {
	return async (req, res) => {
		const body = (req && req.body && typeof req.body === 'object') ? req.body : {};
		const rawSymbols = body.symbols !== undefined ? body.symbols : body.symbol;

		if (rawSymbols === undefined || rawSymbols === null) {
			return sendError(res, 400, {
				error: '`symbols` is required (string or array of strings).',
				code: 'INVALID_REQUEST',
				req,
			});
		}

		if (typeof rawSymbols !== 'string' && !Array.isArray(rawSymbols)) {
			return sendError(res, 400, {
				error: '`symbols` must be a comma-separated string or an array of strings.',
				code: 'INVALID_REQUEST',
				req,
			});
		}
		if (Array.isArray(rawSymbols) && rawSymbols.some((item) => typeof item !== 'string' || item.trim() === '')) {
			return sendError(res, 400, {
				error: 'Every element in `symbols` must be a non-empty string.',
				code: 'INVALID_REQUEST',
				req,
			});
		}

		const parsed = parseSymbolsInput(rawSymbols);
		if (parsed.length === 0) {
			return sendError(res, 400, {
				error: '`symbols` must contain at least one valid symbol.',
				code: 'INVALID_REQUEST',
				req,
			});
		}

		const fresh = body.fresh === true
			|| body.fresh === 'true'
			|| (req.query && req.query.fresh === 'true');

		if (body.chatId !== undefined && body.chatId !== null && body.chatId !== '') {
			const quota = premarketBriefService.checkAndConsumeQuota(body.chatId);
			if (!quota.allowed) {
				return sendError(res, 429, {
					error: `Premarket daily limit reached (${quota.used}/${quota.limit} in 24h).`,
					code: 'PREMARKET_DAILY_LIMIT_REACHED',
					req,
					details: { quota },
				});
			}
		}

		try {
			const brief = await premarketBriefService.generateBrief({
				symbols: rawSymbols,
				fresh,
				signal: req.requestDeadlineSignal,
			});
			return res.status(200).json(brief);
		} catch (error) {
			sentryService.captureRuntimeError({
				channel: 'api',
				error,
				extra: { endpoint: '/api/premarket' },
			});
			const statusCode = Number.isInteger(error && error.statusCode) ? error.statusCode : 500;
			const safeMessage = statusCode < 500 && error && error.message
				? error.message
				: 'Failed to generate premarket brief.';
			return sendError(res, statusCode, {
				error: safeMessage,
				code: (error && error.code) || 'INTERNAL_ERROR',
				req,
			});
		}
	};
}

module.exports = {
	postPremarket,
};
