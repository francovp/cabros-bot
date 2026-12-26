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

const SYMBOL_FILTER_PATTERN = /^[A-Z0-9._:-]{1,32}$/;

function listAutoTradeGateDecisions(req, res) {
	const query = req.query || {};

	let limit = 50;
	if (query.limit !== undefined && query.limit !== null && query.limit !== '') {
		const rawLimit = String(query.limit).trim();
		if (!/^\d+$/.test(rawLimit)) {
			return sendErrorFrom(res, 400, {
				error: 'limit must be an integer between 1 and 100',
				code: 'INVALID_REQUEST',
			}, { req });
		}
		const parsed = Number.parseInt(rawLimit, 10);
		if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
			return sendErrorFrom(res, 400, {
				error: 'limit must be an integer between 1 and 100',
				code: 'INVALID_REQUEST',
			}, { req });
		}
		limit = parsed;
	}

	let symbol;
	if (query.symbol !== undefined && query.symbol !== null && query.symbol !== '') {
		if (typeof query.symbol !== 'string') {
			return sendErrorFrom(res, 400, {
				error: 'symbol must match /^[A-Z0-9._:-]{1,32}$/',
				code: 'INVALID_REQUEST',
			}, { req });
		}
		const normalizedSymbol = query.symbol.trim().toUpperCase();
		if (!SYMBOL_FILTER_PATTERN.test(normalizedSymbol)) {
			return sendErrorFrom(res, 400, {
				error: 'symbol must match /^[A-Z0-9._:-]{1,32}$/',
				code: 'INVALID_REQUEST',
			}, { req });
		}
		symbol = normalizedSymbol;
	}

	let targetDecision;
	const hasDecisionParam = query.decision !== undefined && query.decision !== null && query.decision !== '';
	const hasVerdictParam = query.verdict !== undefined && query.verdict !== null && query.verdict !== '';
	if (hasDecisionParam || hasVerdictParam) {
		const decisionStr = hasDecisionParam
			? (typeof query.decision === 'string' ? query.decision.trim().toLowerCase() : null)
			: null;
		const verdictStr = hasVerdictParam
			? (typeof query.verdict === 'string' ? query.verdict.trim().toLowerCase() : null)
			: null;
		if ((hasDecisionParam && (!decisionStr || !executionGate.VERDICTS.includes(decisionStr)))
			|| (hasVerdictParam && (!verdictStr || !executionGate.VERDICTS.includes(verdictStr)))) {
			return sendErrorFrom(res, 400, {
				error: `decision must be one of: ${executionGate.VERDICTS.join(', ')}`,
				code: 'INVALID_REQUEST',
			}, { req });
		}
		if (decisionStr && verdictStr && decisionStr !== verdictStr) {
			return sendErrorFrom(res, 400, {
				error: 'decision and verdict query parameters cannot conflict',
				code: 'INVALID_REQUEST',
			}, { req });
		}
		targetDecision = decisionStr || verdictStr;
	}

	let state;
	if (query.state !== undefined && query.state !== null && query.state !== '') {
		if (typeof query.state !== 'string') {
			return sendErrorFrom(res, 400, {
				error: `state must be one of: ${executionGate.LIFECYCLE_STATES.join(', ')}`,
				code: 'INVALID_REQUEST',
			}, { req });
		}
		const normalizedState = query.state.trim().toLowerCase();
		if (!executionGate.LIFECYCLE_STATES.includes(normalizedState)) {
			return sendErrorFrom(res, 400, {
				error: `state must be one of: ${executionGate.LIFECYCLE_STATES.join(', ')}`,
				code: 'INVALID_REQUEST',
			}, { req });
		}
		state = normalizedState;
	}

	try {
		const { decisions, totalTracked } = executionGate.listDecisions({
			symbol,
			decision: targetDecision,
			state,
			limit,
		});
		return res.status(200).json({
			success: true,
			decisions,
			count: decisions.length,
			totalTracked,
			requestId: req.requestId,
		});
	} catch (error) {
		console.error('[AutoTradeGateController] decisions listing failed:', error);
		sentryService.captureRuntimeError({
			channel: 'auto-trade-gate-controller',
			error,
			http: {
				endpoint: '/api/trading/auto-trade/decisions',
				method: 'GET',
				statusCode: 500,
			},
		});
		return sendErrorFrom(res, 500, {
			error: 'Failed to list execution decisions',
			code: 'INTERNAL_ERROR',
		}, { req });
	}
}

module.exports = { getAutoTradeGateStatus, listAutoTradeGateDecisions };
