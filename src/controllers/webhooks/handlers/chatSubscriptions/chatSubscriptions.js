'use strict';

const {
	chatSubscriptionService,
	ChatSubscriptionValidationError,
} = require('../../../../services/chatSubscriptions/ChatSubscriptionService');
const {
	chatSubscriptionSchedulerService,
} = require('../../../../services/chatSubscriptions/ChatSubscriptionSchedulerService');
const { sendErrorFrom } = require('../../../../lib/errorEnvelope');
const sentryService = require('../../../../services/monitoring/SentryService');

function handleError(res, error) {
	if (error && (error instanceof ChatSubscriptionValidationError || error.name === 'ChatSubscriptionValidationError')) {
		return sendErrorFrom(res, error.statusCode || 400, {
			error: error.message,
			code: error.code || 'INVALID_REQUEST',
		});
	}
	console.error('[chatSubscriptionsController] failed:', error && error.message);
	try {
		sentryService.captureRuntimeError({
			channel: 'api',
			feature: 'chat-subscriptions',
			error,
		});
	} catch (_) {
		// Fail-safe: Sentry reporting must never block HTTP error response
	}
	return sendErrorFrom(res, 500, {
		error: 'Internal server error',
		code: 'INTERNAL_ERROR',
	});
}

function isMissingChatId(chatId) {
	return chatId === undefined || chatId === null || (typeof chatId === 'string' && chatId.trim() === '');
}

function listChatSubscriptions(req, res) {
	const { chatId, limit } = req.query;
	if (
		isMissingChatId(chatId)
		|| (typeof chatId !== 'string' && typeof chatId !== 'number')
		|| (typeof chatId === 'number' && !Number.isFinite(chatId))
	) {
		return sendErrorFrom(res, 400, {
			error: 'chatId query parameter is required',
			code: 'INVALID_REQUEST',
		});
	}
	const safeChatId = String(chatId).trim();
	if (!safeChatId || safeChatId === '[object Object]') {
		return sendErrorFrom(res, 400, {
			error: 'chatId query parameter is required',
			code: 'INVALID_REQUEST',
		});
	}
	let parsedLimit = 50;
	if (limit !== undefined) {
		if (typeof limit !== 'string' || !/^\d+$/.test(limit.trim())) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid limit. Use a digit-only integer between 1 and 50.',
				code: 'INVALID_REQUEST',
			});
		}
		parsedLimit = Number.parseInt(limit.trim(), 10);
		if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid limit. Use a digit-only integer between 1 and 50.',
				code: 'INVALID_REQUEST',
			});
		}
	}
	chatSubscriptionService
		.listSubscriptions({ chatId: safeChatId, limit: parsedLimit })
		.then((subscriptions) => res.json({ subscriptions, count: subscriptions.length }))
		.catch((error) => handleError(res, error));
}

function createChatSubscription(req, res) {
	const { chatId, type, params, interval } = req.body || {};
	if (isMissingChatId(chatId)) {
		return sendErrorFrom(res, 400, {
			error: 'chatId is required',
			code: 'INVALID_REQUEST',
		});
	}
	chatSubscriptionService
		.createSubscription({
			chatId,
			type,
			params: params || {},
			intervalMs: interval,
		})
		.then((result) => {
			const status = result.created ? 201 : 200;
			return res.status(status).json({
				subscription: result.subscription,
				replayed: !result.created,
				clamped: result.clamped,
			});
		})
		.catch((error) => handleError(res, error));
}

/**
 * Requires `chatId` in the request body to scope cancellation to the owning chat.
 */
function deleteChatSubscription(req, res) {
	const { chatId } = req.body || {};
	const { subscriptionId } = req.params || {};
	if (isMissingChatId(chatId)) {
		return sendErrorFrom(res, 400, {
			error: 'chatId is required',
			code: 'INVALID_REQUEST',
		});
	}
	const all = !subscriptionId || subscriptionId === 'all';
	chatSubscriptionService
		.deleteSubscription({ chatId, subscriptionId, all })
		.then((result) => res.json(result))
		.catch((error) => handleError(res, error));
}

function getChatSubscriptionStatus(_req, res) {
	return res.json(chatSubscriptionSchedulerService.getStatus());
}

module.exports = {
	listChatSubscriptions,
	createChatSubscription,
	deleteChatSubscription,
	getChatSubscriptionStatus,
};
