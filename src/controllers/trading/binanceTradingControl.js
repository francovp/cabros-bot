'use strict';

const sentryService = require('../../services/monitoring/SentryService');
const {
	tradingControlService,
	TradingControlError,
} = require('../../services/trading/TradingControlService');
const {
	BinanceOrderServiceError,
} = require('../../services/trading/BinanceOrderService');
const { auditLog, AUDIT_CATEGORIES } = require('../../lib/auditLogger');
const { adminSseService } = require('../../services/sse/AdminSseService');

function emitTradingControlChangedSse({ action, snapshot, reason }) {
	try {
		const effectiveState = typeof snapshot?.toJSON === 'function'
			? snapshot.toJSON().effectiveState
			: (snapshot?.effectiveState ?? (snapshot?.paused ? 'paused' : 'open'));
		adminSseService?.broadcast?.('trading-control-changed', {
			action,
			paused: Boolean(snapshot?.paused),
			effectiveState,
			reason: reason ?? null,
			timestamp: new Date().toISOString(),
		});
	} catch {
		// Fail-open: never let SSE errors affect trading control mutations
	}
}

function sendTradingControlError(res, error) {
	if (error instanceof TradingControlError) {
		console.warn('[BinanceTradingControlController] rejected', { code: error.code });
		return res.status(error.statusCode || 500).json({
			success: false,
			error: error.message,
			code: error.code,
		});
	}
	if (error instanceof BinanceOrderServiceError) {
		console.warn('[BinanceTradingControlController] binance order error reused', { code: error.code });
		return res.status(error.statusCode || 500).json({
			success: false,
			error: error.message,
			code: error.code,
		});
	}

	console.error('[BinanceTradingControlController] unexpected error', { code: 'TRADING_CONTROL_ERROR' });
	sentryService.captureRuntimeError({
		channel: 'binance-trading-control-controller',
		error,
		http: {
			endpoint: '/api/trading/binance/control',
			method: 'POST',
			statusCode: 500,
		},
	});
	return res.status(500).json({
		success: false,
		error: 'Trading control request failed',
		code: 'TRADING_CONTROL_ERROR',
	});
}

function readActor(req) {
	if (req?.adminUser?.email) return String(req.adminUser.email);
	if (req?.adminUser?.uid) return String(req.adminUser.uid);
	if (req?.adminRole) return String(req.adminRole);
	if (req?.headers?.['x-api-key']) return 'api_key_shared';
	if (req?.headers && req.headers.authorization) return 'firebase-bearer';
	return 'unknown';
}

function buildStatePayload(snapshot) {
	return {
		paused: snapshot.paused,
		pausedBy: snapshot.pausedBy,
		pausedAt: snapshot.pausedAt,
		pausedReason: snapshot.pausedReason,
		resumedBy: snapshot.resumedBy,
		resumedAt: snapshot.resumedAt,
		lastChangedAt: snapshot.lastChangedAt,
		lastChangedBy: snapshot.lastChangedBy,
		lastAction: snapshot.lastAction,
		unavailable: snapshot.unavailable,
		storage: snapshot.storage,
	};
}

async function postBinancePause(req, res) {
	try {
		const reason = tradingControlService.readReason(req.body);
		const actor = readActor(req);
		const snapshot = await tradingControlService.pause({
			actor,
			reason,
		});
		auditLog(
			AUDIT_CATEGORIES.CONFIG_CHANGE,
			null,
			'pause_binance_trading',
			{ reason },
			'success',
			req,
		);
		emitTradingControlChangedSse({ action: 'pause', snapshot, reason });
		return res.status(200).json({
			success: true,
			action: 'pause',
			state: buildStatePayload(snapshot),
		});
	} catch (error) {
		return sendTradingControlError(res, error);
	}
}

async function postBinanceResume(req, res) {
	try {
		const reason = tradingControlService.readReason(req.body);
		const actor = readActor(req);
		const snapshot = await tradingControlService.resume({
			actor,
			reason,
		});
		auditLog(
			AUDIT_CATEGORIES.CONFIG_CHANGE,
			null,
			'resume_binance_trading',
			{ reason },
			'success',
			req,
		);
		emitTradingControlChangedSse({ action: 'resume', snapshot, reason });
		return res.status(200).json({
			success: true,
			action: 'resume',
			state: buildStatePayload(snapshot),
		});
	} catch (error) {
		return sendTradingControlError(res, error);
	}
}

async function getBinancePause(req, res) {
	try {
		const snapshot = await tradingControlService.getPauseState();
		const { blocked, effectiveState, unavailableReason } = snapshot.toJSON();
		return res.status(200).json({
			success: true,
			state: {
				...buildStatePayload(snapshot),
				blocked,
				effectiveState,
				unavailableReason,
			},
		});
	} catch (error) {
		return sendTradingControlError(res, error);
	}
}

module.exports = {
	postBinancePause,
	postBinanceResume,
	getBinancePause,
};
