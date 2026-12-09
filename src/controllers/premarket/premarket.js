'use strict';

const {
	premarketBriefService,
	parseSymbolsInput,
} = require('../../services/premarket/PremarketBriefService');
const sentryService = require('../../services/monitoring/SentryService');

function badRequest(res, message, code = 'INVALID_REQUEST') {
	return res.status(400).json({ error: message, code });
}

function postPremarket() {
	return async (req, res) => {
		const body = (req && req.body && typeof req.body === 'object') ? req.body : {};
		const rawSymbols = body.symbols !== undefined ? body.symbols : body.symbol;

		if (rawSymbols === undefined || rawSymbols === null) {
			return badRequest(res, '`symbols` is required (string or array of strings).', 'INVALID_REQUEST');
		}

		if (typeof rawSymbols !== 'string' && !Array.isArray(rawSymbols)) {
			return badRequest(res, '`symbols` must be a comma-separated string or an array of strings.', 'INVALID_REQUEST');
		}
		if (Array.isArray(rawSymbols) && rawSymbols.some((item) => typeof item !== 'string' || item.trim() === '')) {
			return badRequest(res, 'Every element in `symbols` must be a non-empty string.', 'INVALID_REQUEST');
		}

		const parsed = parseSymbolsInput(rawSymbols);
		if (parsed.length === 0) {
			return badRequest(res, '`symbols` must contain at least one valid symbol.', 'INVALID_REQUEST');
		}

		const fresh = body.fresh === true
			|| body.fresh === 'true'
			|| (req.query && req.query.fresh === 'true');

		if (body.chatId !== undefined && body.chatId !== null && body.chatId !== '') {
			const quota = premarketBriefService.checkAndConsumeQuota(body.chatId);
			if (!quota.allowed) {
				return res.status(429).json({
					error: `Premarket daily limit reached (${quota.used}/${quota.limit} in 24h).`,
					code: 'PREMARKET_DAILY_LIMIT_REACHED',
					quota,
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
			return res.status(statusCode).json({
				error: safeMessage,
				code: (error && error.code) || 'PREMARKET_ERROR',
			});
		}
	};
}

module.exports = {
	postPremarket,
};
