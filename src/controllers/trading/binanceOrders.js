'use strict';

const sentryService = require('../../services/monitoring/SentryService');
const { sendErrorFrom } = require('../../lib/errorEnvelope');
const {
	BinanceOrderRequestError,
	BinanceOrderServiceError,
	binanceOrderService,
	deriveClientOrderId,
} = require('../../services/trading/BinanceOrderService');
const { getIdempotencyKey } = require('../../lib/idempotency');
const { binanceOrderAuditService } = require('../../services/trading/BinanceOrderAuditService');
const { tradeLedgerService } = require('../../services/trading/TradeLedgerService');
const { trackBackgroundTask } = require('../../lib/backgroundTaskTracker');
const autoTradeReservationService = require('../../services/trading/AutoTradeReservationService');
const { auditLog, AUDIT_CATEGORIES } = require('../../lib/auditLogger');
const { adminSseService } = require('../../services/sse/AdminSseService');

function emitOrderUpdatedSse(payload) {
	try {
		adminSseService?.broadcast?.('trading-order-updated', payload);
	} catch {
		// Fail-open: never let SSE errors affect order endpoints
	}
}

function normalizeOrderListId(value) {
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) && value >= 0 ? value : null;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (!/^\d+$/.test(trimmed)) return null;
		const parsed = Number(trimmed);
		return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
	}
	return null;
}

function resolveDryRun(body) {
	if (body && body.dryRun !== undefined) {
		if (body.dryRun === false || body.dryRun === 'false') return false;
		if (body.dryRun === true || body.dryRun === 'true') return true;
	}
	return true;
}

async function postBinanceOrder(req, res) {
	const startTime = Date.now();
	const idempotencyKey = getIdempotencyKey(req);
	auditLog(
		AUDIT_CATEGORIES.ORDER_SUBMITTED,
		null,
		'binance_order',
		{
			symbol: req.body?.symbol,
			side: req.body?.side,
			type: req.body?.type,
			quantity: req.body?.quantity ?? null,
			quoteOrderQty: req.body?.quoteOrderQty ?? null,
			price: req.body?.price ?? null,
			dryRun: resolveDryRun(req.body),
		},
		'submitted',
		req,
	);
	try {
		const result = await binanceOrderService.placeOrder(req.body, {
			idempotencyKey,
		});
		const processingMs = Date.now() - startTime;
		const resultOrder = result.order || null;
		const resultOrderList = result.orderList || null;
		try {
			console.log('[BinanceOrdersController] order processed', {
				symbol: resultOrder?.symbol || resultOrderList?.symbol || req.body?.symbol,
				side: resultOrder?.side || req.body?.side,
				type: resultOrder?.type || req.body?.type,
				dryRun: result.dryRun,
				environment: result.environment,
			});
		} catch {
			// Audit logging is best effort; never turn a confirmed order into a false failure.
		}

		auditLog(
			AUDIT_CATEGORIES.ORDER_COMPLETED,
			null,
			'binance_order',
			{
				symbol: resultOrder?.symbol || resultOrderList?.symbol || req.body?.symbol,
				side: resultOrder?.side || req.body?.side,
				type: resultOrder?.type || req.body?.type,
				status: result.dryRun ? 'dry_run' : (resultOrder?.status || resultOrderList?.listOrderStatus || 'COMPLETED'),
				binanceOrderId: resultOrder?.orderId ?? resultOrderList?.orderListId ?? null,
				clientOrderId: resultOrder?.clientOrderId ?? resultOrderList?.listClientOrderId ?? null,
				dryRun: Boolean(result.dryRun),
				processingMs,
			},
			'success',
			req,
		);

		binanceOrderAuditService.recordMutation({
			req,
			request: req.body,
			action: 'PLACE',
			symbol: resultOrder?.symbol || resultOrderList?.symbol || req.body?.symbol,
			side: resultOrder?.side || req.body?.side || null,
			type: resultOrder?.type || req.body?.type || null,
			quantity: resultOrder?.origQty ?? resultOrder?.quantity ?? req.body?.quantity ?? null,
			quoteOrderQty: resultOrder?.quoteOrderQty ?? req.body?.quoteOrderQty ?? null,
			price: resultOrder?.price ?? req.body?.price ?? null,
			timeInForce: resultOrder?.timeInForce ?? req.body?.timeInForce ?? null,
			status: result.dryRun ? 'dry_run' : (resultOrder?.status || resultOrderList?.listOrderStatus || 'SUBMITTED'),
			dryRun: Boolean(result.dryRun),
			environment: result.environment,
			binanceOrderId: resultOrder?.orderId ?? resultOrderList?.orderListId ?? null,
			clientOrderId: resultOrder?.clientOrderId ?? resultOrderList?.listClientOrderId ?? null,
			origin: result.origin ?? req.body?.origin ?? 'manual',
			alertId: result.alertId ?? req.body?.alertId ?? null,
			setupType: result.setupType ?? req.body?.setupType ?? null,
			response: result,
			processingMs,
		}).catch((err) => {
			console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
		});

		if (!result.dryRun && resultOrder) {
			trackBackgroundTask(
				tradeLedgerService.recordOrderFills({
					environment: result.environment,
					order: resultOrder,
					origin: result.origin,
					alertId: result.alertId,
					setupType: result.setupType,
				}).catch((err) => {
					console.warn('[BinanceOrdersController] trade ledger fill recording failed:', err?.message || err);
				}),
			);
		}
		if (!result.dryRun && Array.isArray(resultOrderList?.orderReports)) {
			for (const order of resultOrderList.orderReports) {
				if (!Array.isArray(order?.fills) || order.fills.length === 0) continue;
				trackBackgroundTask(
					tradeLedgerService.recordOrderFills({
						environment: result.environment,
						order,
						origin: result.origin,
						alertId: result.alertId,
						setupType: result.setupType,
					}).catch((err) => {
						console.warn('[BinanceOrdersController] bracket fill recording failed:', err?.message || err);
					}),
				);
			}
		}

		if (!result.dryRun) {
			const entryReport = Array.isArray(resultOrderList?.orderReports)
				? (resultOrderList.orderReports.find((r) => String(r?.type || '').toUpperCase() === 'LIMIT') || null)
				: null;
			emitOrderUpdatedSse({
				environment: result.environment ?? null,
				symbol: resultOrder?.symbol || resultOrderList?.symbol || req.body?.symbol || null,
				side: resultOrder?.side || req.body?.side || entryReport?.side || null,
				type: resultOrder?.type || (resultOrderList ? (req.body?.type || 'BRACKET_LIMIT') : null) || req.body?.type || null,
				action: 'PLACE',
				status: resultOrder?.status || resultOrderList?.listOrderStatus || resultOrderList?.listStatusType || 'SUBMITTED',
				orderId: resultOrder?.orderId ?? null,
				orderListId: normalizeOrderListId(resultOrderList?.orderListId) ?? normalizeOrderListId(resultOrder?.orderListId),
				origin: result.origin ?? req.body?.origin ?? 'manual',
				timestamp: new Date().toISOString(),
			});
		}

		return res.status(result.dryRun ? 200 : 201).json(result);
	} catch (error) {
		const processingMs = Date.now() - startTime;
		const clientOrderId = error.clientOrderId
			|| error.listClientOrderId
			|| req.body?.clientOrderId
			|| (req.body?.type !== 'BRACKET_LIMIT' && idempotencyKey ? deriveClientOrderId(idempotencyKey, req.body) : null);

		const isAmbiguous = error.code === 'BINANCE_ORDER_STATUS_UNKNOWN';
		const hasRejectionDetails = error instanceof BinanceOrderRequestError
			&& typeof error.reasonCategory === 'string';
		const rejectionDetails = hasRejectionDetails ? {
			exchangeErrorCode: error.exchangeErrorCode ?? null,
			reasonCategory: error.reasonCategory,
			retryable: Boolean(error.retryable),
			...(typeof error.recommendation === 'string' ? { recommendation: error.recommendation } : {}),
		} : null;
		auditLog(
			isAmbiguous ? AUDIT_CATEGORIES.ORDER_AMBIGUOUS : AUDIT_CATEGORIES.ORDER_REJECTED,
			null,
			'binance_order',
			{
				symbol: req.body?.symbol,
				side: req.body?.side || null,
				type: req.body?.type || null,
				errorCode: error.code || 'BINANCE_ORDER_FAILED',
				...(rejectionDetails ? {
					exchangeErrorCode: rejectionDetails.exchangeErrorCode,
					reasonCategory: rejectionDetails.reasonCategory,
				} : {}),
				error: error.message || String(error),
				dryRun: resolveDryRun(req.body),
				processingMs,
			},
			isAmbiguous ? 'ambiguous' : 'rejected',
			req,
		);

		if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) {
			console.warn('[BinanceOrdersController] order rejected', {
				code: error.code,
				...(rejectionDetails ? {
					exchangeErrorCode: rejectionDetails.exchangeErrorCode,
					reasonCategory: rejectionDetails.reasonCategory,
				} : {}),
			});
			const status = isAmbiguous ? 'ambiguous' : 'rejected';
			binanceOrderAuditService.recordMutation({
				req,
				request: req.body,
				action: 'PLACE',
				symbol: req.body?.symbol,
				side: req.body?.side || null,
				type: req.body?.type || null,
				quantity: req.body?.quantity ?? null,
				quoteOrderQty: req.body?.quoteOrderQty ?? null,
				price: req.body?.price ?? null,
				timeInForce: req.body?.timeInForce ?? null,
				status,
				errorCode: error.code,
				...(rejectionDetails ? {
					exchangeErrorCode: rejectionDetails.exchangeErrorCode,
					reasonCategory: rejectionDetails.reasonCategory,
				} : {}),
				dryRun: Boolean(req.body?.dryRun),
				environment: error.environment,
				binanceOrderId: null,
				clientOrderId: clientOrderId ?? null,
				origin: req.body?.origin || 'manual',
				alertId: typeof req.body?.alertId === 'string' && req.body?.alertId.trim() ? req.body.alertId.trim() : null,
				setupType: typeof req.body?.setupType === 'string' && req.body?.setupType.trim() ? req.body.setupType.trim().toLowerCase() : null,
				response: {
					error: error.message,
					code: error.code,
					...(rejectionDetails ? rejectionDetails : {}),
				},
				processingMs,
			}).catch((err) => {
				console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
			});
			return sendErrorFrom(res, error.statusCode || 400, {
				success: false,
				error: error.message,
				code: error.code,
				...(rejectionDetails ? rejectionDetails : {}),
			});
		}

		console.error('[BinanceOrdersController] order failed', { code: 'BINANCE_ORDER_FAILED' });
		binanceOrderAuditService.recordMutation({
			req,
			request: req.body,
			action: 'PLACE',
			symbol: req.body?.symbol,
			side: req.body?.side || null,
			type: req.body?.type || null,
			quantity: req.body?.quantity ?? null,
			quoteOrderQty: req.body?.quoteOrderQty ?? null,
			price: req.body?.price ?? null,
			timeInForce: req.body?.timeInForce ?? null,
			status: 'rejected',
			errorCode: 'BINANCE_ORDER_FAILED',
			dryRun: Boolean(req.body?.dryRun),
			binanceOrderId: null,
			clientOrderId: clientOrderId ?? null,
			origin: req.body?.origin || 'manual',
			alertId: typeof req.body?.alertId === 'string' && req.body?.alertId.trim() ? req.body.alertId.trim() : null,
			setupType: typeof req.body?.setupType === 'string' && req.body?.setupType.trim() ? req.body.setupType.trim().toLowerCase() : null,
			response: { error: error.message, code: 'BINANCE_ORDER_FAILED' },
			processingMs,
		}).catch((err) => {
			console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
		});
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/orders',
				method: 'POST',
				statusCode: 502,
			},
		});
		return sendErrorFrom(res, 502, {
			success: false,
			error: 'Binance order request failed',
			code: 'BINANCE_ORDER_FAILED',
		});
	}
}

async function getBinanceOrders(req, res) {
	// Explicit opt-in observation mode (issue #1622), mirroring the
	// reconciliation=ambiguous mode parameter on this same handler. In
	// observation mode this GET is a no-write diagnostic read: no audit
	// record and no fill-ledger recording on success or failure. Any other
	// mode value is a 400 instead of a silent fall-back to reconciliation.
	const rawMode = req.query?.mode;
	if (rawMode !== undefined && rawMode !== null && rawMode !== 'observation') {
		return sendErrorFrom(res, 400, {
			success: false,
			error: 'mode must be "observation" when provided; omit mode for default reconciliation',
			code: 'INVALID_ORDER_REQUEST',
		});
	}
	const observation = rawMode === 'observation';
	if (observation && req.query?.reconciliation === 'ambiguous') {
		return sendErrorFrom(res, 400, {
			success: false,
			error: 'mode=observation cannot be combined with reconciliation=ambiguous',
			code: 'INVALID_ORDER_REQUEST',
		});
	}
	if (req.query?.reconciliation === 'ambiguous') {
		let limit = 50;
		if (req.query.limit !== undefined && req.query.limit !== null && req.query.limit !== '') {
			const str = String(req.query.limit).trim();
			if (!/^\d+$/.test(str)) {
				return sendErrorFrom(res, 400, {
					error: 'limit must be an integer between 1 and 100',
					code: 'INVALID_REQUEST',
				}, { req });
			}
			const parsed = parseInt(str, 10);
			if (parsed < 1 || parsed > 100) {
				return sendErrorFrom(res, 400, {
					error: 'limit must be an integer between 1 and 100',
					code: 'INVALID_REQUEST',
				}, { req });
			}
			limit = parsed;
		}
		try {
			const result = await autoTradeReservationService.listAmbiguousReservations({
				limit,
				symbol: req.query.symbol,
				status: 'ambiguous',
			});
			if (!result || !result.success) {
				return sendErrorFrom(res, 503, {
					error: result?.error || 'Storage unavailable',
					code: result?.code || 'STORAGE_UNAVAILABLE',
					retryable: true,
				}, { req });
			}
			return res.status(200).json({
				success: true,
				reconciliation: true,
				reservations: result.reservations,
				count: result.count,
				ambiguousCount: result.ambiguousCount,
			});
		} catch (error) {
			console.error('[BinanceOrdersController] ambiguous reconciliation query failed:', error);
			return sendErrorFrom(res, error.statusCode || 500, {
				error: error.message || 'Failed to retrieve ambiguous reservations',
				code: error.code || 'INTERNAL_ERROR',
				retryable: error.statusCode === 503,
			}, { req });
		}
	}
	const startTime = Date.now();
	try {
		const result = await binanceOrderService.getOrders(req.query);
		const processingMs = Date.now() - startTime;
		const resultOrderList = result.orderList || null;
		if (!observation) {
			binanceOrderAuditService.recordMutation({
				req,
				request: req.query,
				action: 'RECONCILE',
				symbol: req.query?.symbol,
				status: result.order || resultOrderList ? 'confirmed' : 'queried',
				environment: result.environment,
				binanceOrderId: result.order?.orderId ?? resultOrderList?.orderListId ?? req.query?.orderId ?? req.query?.orderListId ?? null,
				clientOrderId: result.order?.clientOrderId ?? resultOrderList?.listClientOrderId ?? req.query?.origClientOrderId ?? req.query?.listClientOrderId ?? null,
				response: result,
				processingMs,
			}).catch((err) => {
				console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
			});
		}

		const orderOrigin = result.origin ?? resultOrderList?.origin;
		const orderAlertId = result.alertId ?? resultOrderList?.alertId;
		const orderSetupType = result.setupType ?? resultOrderList?.setupType;
		const reconciledOrders = observation ? [] : [result.order, ...(Array.isArray(resultOrderList?.orderReports) ? resultOrderList.orderReports : [])];
		for (const order of reconciledOrders) {
			if (!Array.isArray(order?.fills) || order.fills.length === 0) continue;
			trackBackgroundTask(
				tradeLedgerService.recordOrderFills({
					environment: result.environment,
					order,
					...(orderOrigin ? { origin: orderOrigin } : {}),
					...(orderAlertId ? { alertId: orderAlertId } : {}),
					...(orderSetupType ? { setupType: orderSetupType } : {}),
				}).catch((err) => {
					console.warn('[BinanceOrdersController] trade ledger fill recording failed on reconcile:', err?.message || err);
				}),
			);
		}

		return res.status(200).json(result);
	} catch (error) {
		const processingMs = Date.now() - startTime;
		if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) {
			console.warn('[BinanceOrdersController] order query rejected', { code: error.code });
			if (!observation) {
				binanceOrderAuditService.recordMutation({
					req,
					request: req.query,
					action: 'RECONCILE',
					symbol: req.query?.symbol,
					status: 'rejected',
					errorCode: error.code,
					environment: error.environment,
					binanceOrderId: req.query?.orderId ?? req.query?.orderListId ?? null,
					clientOrderId: req.query?.origClientOrderId ?? req.query?.listClientOrderId ?? null,
					response: { error: error.message, code: error.code },
					processingMs,
				}).catch((err) => {
					console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
				});
			}
			return sendErrorFrom(res, error.statusCode || 400, {
				success: false,
				error: error.message,
				code: error.code,
				...(observation ? { mode: 'observation', reconciled: false, persisted: false } : {}),
			});
		}

		console.error('[BinanceOrdersController] order query failed', { code: 'BINANCE_ORDER_QUERY_FAILED' });
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/orders',
				method: 'GET',
				statusCode: 502,
			},
		});
		return sendErrorFrom(res, 502, {
			success: false,
			error: 'Binance order query failed',
			code: 'BINANCE_ORDER_QUERY_FAILED',
			...(observation ? { mode: 'observation', reconciled: false, persisted: false } : {}),
		});
	}
}

async function deleteBinanceOrder(req, res) {
	const startTime = Date.now();
	try {
		const result = await binanceOrderService.cancelOrder(req.body || {});
		const processingMs = Date.now() - startTime;
		try {
			console.log('[BinanceOrdersController] order cancelled', {
				symbol: result.order?.symbol,
				orderId: result.order?.orderId,
				clientOrderId: result.order?.clientOrderId,
				environment: result.environment,
			});
		} catch {
			// Audit logging is best effort; never turn a confirmed cancel into a false failure.
		}

		binanceOrderAuditService.recordMutation({
			req,
			request: req.body,
			action: 'CANCEL',
			symbol: result.order?.symbol || req.body?.symbol,
			side: result.order?.side || null,
			type: result.order?.type || null,
			quantity: result.order?.origQty ?? result.order?.quantity ?? null,
			price: result.order?.price ?? null,
			status: result.order?.status || 'CANCELED',
			environment: result.environment,
			binanceOrderId: result.order?.orderId ?? req.body?.orderId ?? null,
			clientOrderId: result.order?.clientOrderId ?? req.body?.origClientOrderId ?? req.body?.clientOrderId ?? null,
			response: result,
			processingMs,
		}).catch((err) => {
			console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
		});

		emitOrderUpdatedSse({
			environment: result.environment ?? null,
			symbol: result.order?.symbol || req.body?.symbol || null,
			side: result.order?.side || null,
			type: result.order?.type || null,
			action: 'CANCEL',
			status: result.order?.status || 'CANCELED',
			orderId: result.order?.orderId ?? req.body?.orderId ?? null,
			orderListId: normalizeOrderListId(result.order?.orderListId),
			origin: null,
			timestamp: new Date().toISOString(),
		});

		return res.status(200).json(result);
	} catch (error) {
		const processingMs = Date.now() - startTime;
		const clientOrderId = error.clientOrderId ?? req.body?.origClientOrderId ?? req.body?.clientOrderId ?? null;
		if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) {
			console.warn('[BinanceOrdersController] order cancel rejected', { code: error.code });
			binanceOrderAuditService.recordMutation({
				req,
				request: req.body,
				action: 'CANCEL',
				symbol: req.body?.symbol,
				side: null,
				type: null,
				quantity: null,
				price: null,
				status: 'rejected',
				errorCode: error.code,
				environment: error.environment,
				binanceOrderId: req.body?.orderId ?? null,
				clientOrderId,
				response: { error: error.message, code: error.code },
				processingMs,
			}).catch((err) => {
				console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
			});
			return sendErrorFrom(res, error.statusCode || 400, {
				success: false,
				error: error.message,
				code: error.code,
			});
		}

		console.error('[BinanceOrdersController] order cancel failed', { code: 'BINANCE_ORDER_CANCEL_FAILED' });
		binanceOrderAuditService.recordMutation({
			req,
			request: req.body,
			action: 'CANCEL',
			symbol: req.body?.symbol,
			side: null,
			type: null,
			quantity: null,
			price: null,
			status: 'failed',
			errorCode: 'BINANCE_ORDER_CANCEL_FAILED',
			binanceOrderId: req.body?.orderId ?? null,
			clientOrderId,
			response: { error: error.message, code: 'BINANCE_ORDER_CANCEL_FAILED' },
			processingMs,
		}).catch((err) => {
			console.warn('[BinanceOrdersController] audit logging failed:', err?.message || err);
		});
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/orders',
				method: 'DELETE',
				statusCode: 502,
			},
		});
		return sendErrorFrom(res, 502, {
			success: false,
			error: 'Binance cancel request failed',
			code: 'BINANCE_ORDER_CANCEL_FAILED',
		});
	}
}

async function getBinanceOrderAudit(req, res) {
	if (!binanceOrderAuditService.isEnabled()) {
		return sendErrorFrom(res, 403, {
			success: false,
			error: 'Binance order audit trail is disabled',
			code: 'FEATURE_DISABLED',
		});
	}

	if (!binanceOrderAuditService.isConfigured()) {
		return sendErrorFrom(res, 503, {
			success: false,
			error: 'Binance order audit trail is enabled but Firestore is not configured',
			code: 'STORAGE_UNAVAILABLE',
		});
	}

	let effectiveLimit = 50;
	if (req.query.limit !== undefined) {
		const parsed = Number(req.query.limit);
		if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
			return sendErrorFrom(res, 400, {
				success: false,
				error: 'limit must be an integer between 1 and 100',
				code: 'INVALID_REQUEST',
			});
		}
		effectiveLimit = parsed;
	}

	const {
		before,
		symbol,
		status,
		from,
		to,
		startDate,
		endDate,
		environment,
		orderId,
	} = req.query;

	const effectiveFrom = from || startDate;
	const effectiveTo = to || endDate;

	if (effectiveFrom && Number.isNaN(Date.parse(effectiveFrom))) {
		return sendErrorFrom(res, 400, {
			success: false,
			error: 'Invalid from date parameter',
			code: 'INVALID_REQUEST',
		});
	}

	if (effectiveTo && Number.isNaN(Date.parse(effectiveTo))) {
		return sendErrorFrom(res, 400, {
			success: false,
			error: 'Invalid to date parameter',
			code: 'INVALID_REQUEST',
		});
	}

	try {
		const result = await binanceOrderAuditService.listAuditRecords({
			limit: effectiveLimit,
			before,
			symbol,
			status,
			from: effectiveFrom,
			to: effectiveTo,
			environment,
			orderId,
			signal: req.requestDeadlineSignal || req.signal,
		});

		const records = result?.records || [];
		const hasMore = Boolean(result?.hasMore);
		const nextBefore = result?.nextBefore || null;

		return res.status(200).json({
			success: true,
			records,
			audit: records,
			pagination: {
				hasMore,
				limit: result?.limit ?? effectiveLimit,
				nextBefore,
				scanTruncated: Boolean(result?.scanTruncated),
			},
		});
	} catch (error) {
		if (error.code === 'INVALID_REQUEST') {
			return sendErrorFrom(res, 400, {
				success: false,
				error: error.message || 'Invalid request parameters',
				code: 'INVALID_REQUEST',
			});
		}

		if (error.code === 'ABORTED' || error.name === 'AbortError') {
			return sendErrorFrom(res, 499, {
				success: false,
				error: 'Request was aborted',
				code: 'ABORTED',
			});
		}

		if (error.code === 'STORAGE_UNAVAILABLE') {
			return sendErrorFrom(res, 503, {
				success: false,
				error: error.message || 'Audit storage unavailable',
				code: 'STORAGE_UNAVAILABLE',
			});
		}

		console.error('[BinanceOrdersController] audit query failed:', error);
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/orders/audit',
				method: 'GET',
				statusCode: 500,
			},
		});

		return sendErrorFrom(res, 500, {
			success: false,
			error: 'Failed to retrieve Binance order audit logs',
			code: 'INTERNAL_ERROR',
		});
	}
}

async function postBinanceOrderPreview(req, res) {
	try {
		const result = await binanceOrderService.previewOrder(req.body || {});
		try {
			console.log('[BinanceOrdersController] order preview generated', {
				symbol: result.order?.symbol,
				side: result.order?.side,
				type: result.order?.type,
				environment: result.environment,
				wouldExceedBudget: result.slippage?.wouldExceedBudget,
			});
		} catch {
			// Audit logging is best effort; never fail the preview on logging errors.
		}
		return res.status(200).json(result);
	} catch (error) {
		if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) {
			console.warn('[BinanceOrdersController] order preview rejected', { code: error.code });
			return sendErrorFrom(res, error.statusCode || 400, {
				success: false,
				error: error.message,
				code: error.code,
				preview: true,
			});
		}

		console.error('[BinanceOrdersController] order preview failed', { code: 'BINANCE_PREVIEW_FAILED' });
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/orders/preview',
				method: 'POST',
				statusCode: 502,
			},
		});
		return sendErrorFrom(res, 502, {
			success: false,
			error: 'Binance order preview failed',
			code: 'BINANCE_PREVIEW_FAILED',
			preview: true,
		});
	}
}

async function getBinanceAccountBalances(req, res) {
	const startTime = Date.now();
	try {
		const result = await binanceOrderService.getBalances(req.query);
		return res.status(200).json(result);
	} catch (error) {
		const processingMs = Date.now() - startTime;
		if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) {
			console.warn('[BinanceOrdersController] balances query rejected', { code: error.code });
			return res.status(error.statusCode || 400).json({
				success: false,
				error: error.message,
				code: error.code,
			});
		}

		console.error('[BinanceOrdersController] balances query failed', { code: 'BINANCE_BALANCE_QUERY_FAILED' });
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/account/balances',
				method: 'GET',
				statusCode: 502,
			},
		});
		return res.status(502).json({
			success: false,
			error: 'Binance balance query failed',
			code: 'BINANCE_BALANCE_QUERY_FAILED',
		});
	}
}

async function getBinanceOpenOrders(req, res) {
	try {
		const result = await binanceOrderService.getOpenOrders(req.query, {
			signal: req.requestDeadlineSignal,
			deadlineAt: req.requestDeadlineAt,
		});
		return res.status(200).json(result);
	} catch (error) {
		if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) {
			console.warn('[BinanceOrdersController] open orders query rejected', { code: error.code });
			return sendErrorFrom(res, error.statusCode || 400, {
				success: false,
				error: error.message,
				code: error.code,
			}, { req });
		}

		console.error('[BinanceOrdersController] open orders query failed', { code: 'BINANCE_QUERY_FAILED' });
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/orders/open',
				method: 'GET',
				statusCode: 502,
			},
		});
		return sendErrorFrom(res, 502, {
			success: false,
			error: 'Binance open orders query failed',
			code: 'BINANCE_QUERY_FAILED',
		}, { req });
	}
}

async function getBinanceBrackets(req, res) {
	try {
		const result = await binanceOrderService.listActiveBrackets(req.query);
		return res.status(200).json(result);
	} catch (error) {
		if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) {
			console.warn('[BinanceOrdersController] brackets query rejected', { code: error.code });
			return sendErrorFrom(res, error.statusCode || 400, {
				success: false,
				error: error.message,
				code: error.code,
			}, { req });
		}

		console.error('[BinanceOrdersController] brackets query failed', { code: 'INTERNAL_ERROR' });
		sentryService.captureRuntimeError({
			channel: 'binance-orders-controller',
			error,
			http: {
				endpoint: '/api/trading/binance/brackets',
				method: 'GET',
				statusCode: 500,
			},
		});
		return sendErrorFrom(res, 500, {
			success: false,
			error: 'Failed to retrieve active Binance bracket orders',
			code: 'INTERNAL_ERROR',
		}, { req });
	}
}

module.exports = {
	postBinanceOrder,
	getBinanceOrders,
	getBinanceOpenOrders,
	getBinanceBrackets,
	deleteBinanceOrder,
	getBinanceOrderAudit,
	postBinanceOrderPreview,
	getBinanceAccountBalances,
};
