'use strict';

/**
 * GET /api/watchlist/feed — resumable, read-only opportunity feed
 * (issue #1599). Reads never dispatch orders or notifications and never
 * return chat ids, balances, or raw payloads: the service stores only
 * whitelisted signal fields.
 */

const { watchlistFeedService } = require('../../services/watchlist/WatchlistFeedService');
const { parseLimit } = require('../outcomes/outcomes');
const { sendErrorFrom } = require('../../lib/errorEnvelope');

const MAX_SYMBOLS = 20;
const SYMBOL_PATTERN = /^[A-Z0-9._/-]{1,30}$/;

function handleFeedError(error, res) {
	if (error && error.code === 'PERSISTENCE_UNAVAILABLE') {
		return sendErrorFrom(res, 503, { error: error.message, code: 'PERSISTENCE_UNAVAILABLE' });
	}
	if (error && error.code === 'CURSOR_EXPIRED') {
		return sendErrorFrom(res, 410, {
			error: error.message,
			code: 'CURSOR_EXPIRED',
			...(error.retentionDays !== undefined ? { retentionDays: error.retentionDays } : {}),
		});
	}
	if (error && error.code === 'INVALID_CURSOR') {
		return sendErrorFrom(res, 400, { error: error.message, code: 'INVALID_CURSOR' });
	}
	if (error && error.code === 'INVALID_REQUEST') {
		return sendErrorFrom(res, 400, { error: error.message, code: 'INVALID_REQUEST' });
	}
	if (error && error.name === 'AbortError') return undefined;
	console.error('[WatchlistFeedController] Request failed:', error && error.message);
	return sendErrorFrom(res, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
}

function parseSymbols(raw) {
	if (raw === undefined) return { symbols: undefined };
	const values = Array.isArray(raw) ? raw : String(raw).split(',');
	const symbols = [];
	for (const value of values) {
		const symbol = String(value || '').trim().toUpperCase();
		if (!symbol || !SYMBOL_PATTERN.test(symbol)) return { error: true };
		symbols.push(symbol);
		if (symbols.length > MAX_SYMBOLS) return { error: true };
	}
	if (symbols.length === 0) return { error: true };
	return { symbols: [...new Set(symbols)] };
}

function parseReset(raw) {
	if (raw === undefined) return { reset: false };
	if (raw === true || raw === 'true') return { reset: true };
	if (raw === false || raw === 'false') return { reset: false };
	return { error: true };
}

async function listWatchlistFeed(req, res) {
	try {
		if (!watchlistFeedService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Watchlist feed feature is disabled. Set ENABLE_WATCHLIST_FEED=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const limit = parseLimit(req.query.limit);
		if (limit === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid limit parameter. Must be an integer between 1 and 100.',
				code: 'INVALID_REQUEST',
			});
		}

		const { symbols: requestedSymbols, error: symbolsError } = parseSymbols(req.query.symbols);
		if (symbolsError) {
			return sendErrorFrom(res, 400, {
				error: `Invalid symbols parameter. Provide at most ${MAX_SYMBOLS} comma-separated symbols.`,
				code: 'INVALID_REQUEST',
			});
		}

		const { reset, error: resetError } = parseReset(req.query.reset);
		if (resetError) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid reset parameter. Use reset=true for an explicit cursor reset.',
				code: 'INVALID_REQUEST',
				details: { field: 'reset' },
			});
		}

		let effectiveSymbols = requestedSymbols;
		if (req.watchlistFeedScope === 'scoped') {
			const scope = watchlistFeedService.getScopedSymbols();
			if (scope.length === 0) {
				return sendErrorFrom(res, 403, {
					error: 'Watchlist feed access is not configured for any symbols.',
					code: 'WATCHLIST_FEED_SCOPE_NOT_CONFIGURED',
				});
			}
			if (requestedSymbols && requestedSymbols.some((s) => !scope.includes(s))) {
				return sendErrorFrom(res, 403, {
					error: 'Requested symbols are outside the watchlist feed scope.',
					code: 'SYMBOL_SCOPE_VIOLATION',
				});
			}
			effectiveSymbols = requestedSymbols || scope;
		}

		const rawCursor = typeof req.query.cursor === 'string' && req.query.cursor.trim()
			? req.query.cursor.trim()
			: undefined;
		// Explicit reset wins over a stale cursor: a fresh subscription
		// starts from active signals only, never from history.
		const cursor = reset ? undefined : rawCursor;

		const result = await watchlistFeedService.listFeed({
			cursor,
			limit,
			symbols: effectiveSymbols,
			signal: req.requestDeadlineSignal,
		});

		return res.status(200).json({
			events: result.events,
			count: result.count,
			hasMore: result.hasMore,
			nextCursor: result.nextCursor,
			mode: result.mode,
			retentionDays: result.retentionDays,
			...(effectiveSymbols ? { symbols: effectiveSymbols } : {}),
		});
	} catch (error) {
		return handleFeedError(error, res);
	}
}

module.exports = {
	listWatchlistFeed,
	parseSymbols,
	parseReset,
};
