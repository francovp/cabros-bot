'use strict';

// Operator-only controllers for the isolated USDⓈ-M sandbox adapter. These
// routes never touch the Spot order router and are gated by a separate adapter
// enable flag in addition to the standard admin auth stack.

const sentryService = require('../../services/monitoring/SentryService');
const { sendErrorFrom } = require('../../lib/errorEnvelope');
const { getIdempotencyKey } = require('../../lib/idempotency');
const {
	FuturesSandboxRequestError,
	FuturesSandboxServiceError,
	binanceFuturesSandboxAdapter,
} = require('../../services/trading/BinanceFuturesSandboxAdapter');

function handleKnownError(res, error, req, endpoint, method) {
	if (error instanceof FuturesSandboxRequestError || error instanceof FuturesSandboxServiceError) {
		return sendErrorFrom(res, error.statusCode || 400, {
			success: false,
			error: error.message,
			code: error.code,
		}, { req });
	}
	console.error('[FuturesSandboxController] unexpected failure', { endpoint, code: 'FUTURES_SANDBOX_FAILED' });
	sentryService.captureRuntimeError({
		channel: 'futures-sandbox-controller',
		error,
		http: { endpoint, method, statusCode: 502 },
	});
	return sendErrorFrom(res, 502, {
		success: false,
		error: 'Sandbox futures request failed',
		code: 'FUTURES_SANDBOX_FAILED',
	}, { req });
}

async function getFuturesSandboxStatus(req, res) {
	return res.status(200).json(binanceFuturesSandboxAdapter.getStatus());
}

async function getFuturesSandboxPosition(req, res) {
	try {
		const result = await binanceFuturesSandboxAdapter.getPosition(req.query?.symbol);
		return res.status(200).json(result);
	} catch (error) {
		return handleKnownError(res, error, req, '/api/trading/futures-sandbox/position', 'GET');
	}
}

async function postFuturesSandboxShort(req, res) {
	try {
		const result = await binanceFuturesSandboxAdapter.openShort(req.body || {}, {
			idempotencyKey: getIdempotencyKey(req),
		});
		return res.status(result.dryRun ? 200 : 201).json(result);
	} catch (error) {
		return handleKnownError(res, error, req, '/api/trading/futures-sandbox/shorts', 'POST');
	}
}

async function deleteFuturesSandboxShort(req, res) {
	try {
		const result = await binanceFuturesSandboxAdapter.closeShort(req.body || {}, {
			idempotencyKey: getIdempotencyKey(req),
		});
		return res.status(result.dryRun ? 200 : 201).json(result);
	} catch (error) {
		return handleKnownError(res, error, req, '/api/trading/futures-sandbox/shorts', 'DELETE');
	}
}

async function postFuturesSandboxProtection(req, res) {
	try {
		const result = await binanceFuturesSandboxAdapter.placeProtection(req.body || {}, {
			idempotencyKey: getIdempotencyKey(req),
		});
		return res.status(result.dryRun ? 200 : 201).json(result);
	} catch (error) {
		return handleKnownError(res, error, req, '/api/trading/futures-sandbox/protection', 'POST');
	}
}

async function getFuturesSandboxReconciliation(req, res) {
	try {
		const result = await binanceFuturesSandboxAdapter.listAmbiguous(req.query?.limit);
		return res.status(200).json(result);
	} catch (error) {
		return handleKnownError(res, error, req, '/api/trading/futures-sandbox/reconciliation', 'GET');
	}
}

async function postResolveFuturesSandboxReconciliation(req, res) {
	const { reservationId } = req.params || {};
	const { resolvedAs, orderId, notes } = req.body || {};
	if (!['placed', 'not_placed', 'terminal_closed'].includes(resolvedAs)) {
		return sendErrorFrom(res, 400, {
			success: false,
			error: 'resolvedAs must be \'placed\', \'not_placed\' or \'terminal_closed\'',
			code: 'INVALID_REQUEST',
		}, { req });
	}
	try {
		if (resolvedAs === 'terminal_closed') {
			// Operator-confirmed release of a terminal entry's retained claim:
			// the adapter re-verifies terminal order + flat position on the
			// exchange before the durable claim is deleted.
			const outcome = await binanceFuturesSandboxAdapter.releaseTerminalEntryClaim(reservationId, { notes });
			if (outcome.outcome === 'not_found') {
				return sendErrorFrom(res, 404, {
					success: false,
					error: 'Sandbox futures reservation not found',
					code: 'RESERVATION_NOT_FOUND',
				}, { req });
			}
			return res.status(200).json({
				success: true,
				action: 'release_entry_claim',
				idempotent: outcome.outcome === 'already_released',
				resolvedAs,
				outcome: outcome.outcome,
				reservation: outcome.reservation,
			});
		}
		const outcome = await binanceFuturesSandboxAdapter.resolveAmbiguous(reservationId, { resolvedAs, orderId, notes });
		if (outcome.outcome === 'not_found') {
			return sendErrorFrom(res, 404, {
				success: false,
				error: 'Ambiguous sandbox futures reservation not found',
				code: 'RESERVATION_NOT_FOUND',
			}, { req });
		}
		return res.status(200).json({
			success: true,
			action: outcome.outcome === 'already_resolved' ? 'already_resolved' : 'reconcile_resolve',
			idempotent: outcome.outcome === 'already_resolved',
			resolvedAs,
			reservation: outcome.reservation,
		});
	} catch (error) {
		return handleKnownError(res, error, req, `/api/trading/futures-sandbox/reconciliation/${reservationId}`, 'POST');
	}
}

// Extra namespace gate. It runs AFTER the standard admin auth stack and
// fails closed before any adapter method is reached. The status route is
// deliberately exempt so an operator can always see why the adapter is off.
function requireFuturesSandboxEnabled(req, res, next) {
	const status = binanceFuturesSandboxAdapter.getStatus();
	if (!status.enabled) {
		return sendErrorFrom(res, 403, {
			success: false,
			error: 'Sandbox futures adapter is disabled',
			code: 'FUTURES_SANDBOX_DISABLED',
		}, { req });
	}
	if (!status.configured) {
		return sendErrorFrom(res, 503, {
			success: false,
			error: 'Sandbox futures adapter is enabled but not configured',
			code: 'FUTURES_SANDBOX_MISCONFIGURED',
			blockers: status.blockers,
		}, { req });
	}
	return next();
}

module.exports = {
	requireFuturesSandboxEnabled,
	getFuturesSandboxStatus,
	getFuturesSandboxPosition,
	postFuturesSandboxShort,
	deleteFuturesSandboxShort,
	postFuturesSandboxProtection,
	getFuturesSandboxReconciliation,
	postResolveFuturesSandboxReconciliation,
};
