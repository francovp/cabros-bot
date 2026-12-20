'use strict';

const sentryService = require('../../services/monitoring/SentryService');
const { sendErrorFrom } = require('../../lib/errorEnvelope');
const executionGate = require('../../services/trading/AutoTradeExecutionGate');

const SIGNAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Operator-facing, read-only status for one verified signal occurrence.
 *
 * Returns only allow-listed fields from the gate's bounded status store. It
 * never exposes alert text, symbols inferred from text, chat ids, credentials,
 * order payloads or provider responses, and it performs no side effects.
 */
function getAutoTradeGateStatus(req, res) {
	const raw = req.params && req.params.signalId;
	if (typeof raw !== 'string' || !SIGNAL_ID_PATTERN.test(raw)) {
		return sendErrorFrom(res, 400, {
			error: 'signalId must match /^[A-Za-z0-9._:-]{1,128}$/',
			code: 'INVALID_REQUEST',
		}, { req });
	}

	try {
		const status = executionGate.getStatus(raw);
		if (!status) {
			return sendErrorFrom(res, 404, {
				error: 'No execution decision recorded for this signal ID',
				code: 'SIGNAL_NOT_FOUND',
			}, { req });
		}
		const decision = executionGate.getDecisionBySignalId(raw);
		return res.status(200).json({
			success: true,
			signalId: raw,
			status: {
				...status,
				...(decision ? { decision } : {}),
			},
			requestId: req.requestId,
		});
	} catch (error) {
		console.error('[AutoTradeGateController] status lookup failed:', error);
		sentryService.captureRuntimeError({
			channel: 'auto-trade-gate-controller',
			error,
			http: {
				endpoint: '/api/trading/auto-trade/status/:signalId',
				method: 'GET',
				statusCode: 500,
			},
		});
		return sendErrorFrom(res, 500, {
			error: 'Failed to read execution decision status',
			code: 'INTERNAL_ERROR',
		}, { req });
	}
}

module.exports = { getAutoTradeGateStatus };
