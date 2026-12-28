'use strict';

const crypto = require('crypto');
const { MainClient } = require('binance');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const {
	bindOrderProvenance,
	resolveOrderProvenance,
} = require('./orderProvenance');
const AlertStorageService = require('../storage/AlertStorageService');
const { tradingControlService } = require('./TradingControlService');
const {
	BinanceBracketStorageError,
	createBinanceBracketOrderStorageService,
} = require('./BinanceBracketOrderStorageService');
const { fromUnits, toUnits } = require('./tradePnl');

const defaultBracketOrderStorageService = createBinanceBracketOrderStorageService({
	getFirestore: () => AlertStorageService.isEnabled() ? AlertStorageService.getFirestore() : null,
});

const TESTNET_BASE_URL = 'https://testnet.binance.vision';
const DEMO_BASE_URL = 'https://demo-api.binance.com';
const LIVE_BASE_URL = 'https://api.binance.com';
const DEFAULT_BINANCE_DATA_BASE_URL = 'https://api.binance.com';
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 30000;
const PREVIEW_TTL_MS = 5000;
const PREVIEW_DEPTH_TIMEOUT_MS = 4000;
const PREVIEW_DEFAULT_MAKER_BPS = 10;
const PREVIEW_DEFAULT_TAKER_BPS = 10;
const PREVIEW_DEPTH_NOTIONAL_FRACTION = 0.0005;
const DEFAULT_BALANCE_CACHE_MS = 3000;
const MIN_BALANCE_CACHE_MS = 1000;
const MAX_BALANCE_CACHE_MS = 60000;
const CRYPTO_QUOTE_SUFFIXES = ['USDT', 'USDC', 'BUSD', 'FDUSD', 'TUSD', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY'];
const ALLOWED_ORDER_TYPES = new Set([
	'MARKET',
	'LIMIT',
	'LIMIT_MAKER',
	'STOP_LOSS',
	'STOP_LOSS_LIMIT',
	'TAKE_PROFIT',
	'TAKE_PROFIT_LIMIT',
	'BRACKET_LIMIT',
]);
const CONTINGENT_ORDER_TYPES = new Set(['STOP_LOSS', 'STOP_LOSS_LIMIT', 'TAKE_PROFIT', 'TAKE_PROFIT_LIMIT']);
const LIMIT_ORDER_TYPES = new Set(['LIMIT', 'LIMIT_MAKER', 'STOP_LOSS_LIMIT', 'TAKE_PROFIT_LIMIT']);
const MARKET_EXECUTION_ORDER_TYPES = new Set(['MARKET', 'STOP_LOSS', 'TAKE_PROFIT']);
const SUPPORTED_SPOT_ORDER_TYPES = Object.freeze([...ALLOWED_ORDER_TYPES]);
const ALLOWED_SIDES = new Set(['BUY', 'SELL']);
const ALLOWED_TIME_IN_FORCE = new Set(['GTC', 'IOC', 'FOK']);
const ALLOWED_ORIGINS = new Set(['manual', 'auto_trade', 'admin_alert', 'alert']);
const DEFINITIVE_BINANCE_ERROR_CODES = new Set([-1003, -1015, -1021, -1034]);
const RETRYABLE_BINANCE_ERROR_CODES = new Set([-1001, -1006, -1007]);
const BINANCE_REJECTION_REASON_CATEGORIES = new Set([
	'CLOCK_SKEW',
	'RATE_LIMIT',
	'ORDER_RATE_LIMIT',
	'EXCHANGE_REJECTED',
	'UNKNOWN',
]);
const BINANCE_REJECTION_REASONS = Object.freeze({
	[-1003]: Object.freeze({
		exchangeErrorCode: -1003,
		reasonCategory: 'RATE_LIMIT',
		retryable: false,
		recommendation: 'Wait for the Binance request-weight rate limit window to reset before submitting new orders. Do not automatically resubmit.',
	}),
	[-1015]: Object.freeze({
		exchangeErrorCode: -1015,
		reasonCategory: 'ORDER_RATE_LIMIT',
		retryable: false,
		recommendation: 'Too many new orders were submitted within the exchange order-rate interval. Review active orders and slow submission rate before retrying manually.',
	}),
	[-1021]: Object.freeze({
		exchangeErrorCode: -1021,
		reasonCategory: 'CLOCK_SKEW',
		retryable: false,
		recommendation: 'Check host clock synchronization (NTP / chrony / systemd-timesyncd) and compare against Binance server time via GET /api/v3/time. Do not widen recvWindow automatically or resubmit without checking order status.',
	}),
	[-1034]: Object.freeze({
		exchangeErrorCode: -1034,
		reasonCategory: 'ORDER_RATE_LIMIT',
		retryable: false,
		recommendation: 'Binance rejected the request due to exchange order/request rate throttling. Wait for the limit window to reset before placing a new order.',
	}),
	[-2010]: Object.freeze({
		exchangeErrorCode: -2010,
		reasonCategory: 'EXCHANGE_REJECTED',
		retryable: false,
		recommendation: 'Check account balance, symbol permissions, and exchange filter requirements before submitting a new order.',
	}),
});
const UNKNOWN_REJECTION_REASON = Object.freeze({
	exchangeErrorCode: null,
	reasonCategory: 'UNKNOWN',
	retryable: false,
	recommendation: 'Binance returned an unclassified rejection. Do not automatically resubmit; inspect exchange status and order state before retrying manually.',
});
const ACCOUNT_DEPENDENT_FILTERS = new Set([
	'MAX_POSITION',
	'MAX_NUM_ORDERS',
	'MAX_NUM_ALGO_ORDERS',
	'MAX_NUM_ICEBERG_ORDERS',
	'EXCHANGE_MAX_NUM_ORDERS',
	'EXCHANGE_MAX_ALGO_ORDERS',
	'EXCHANGE_MAX_NUM_ICEBERG_ORDERS',
]);

class BinanceOrderRequestError extends Error {
	constructor(message, code = 'INVALID_ORDER_REQUEST', statusCode = 400) {
		super(message);
		this.name = 'BinanceOrderRequestError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

class BinanceOrderServiceError extends Error {
	constructor(message, code = 'BINANCE_ORDER_FAILED', statusCode = 502) {
		super(message);
		this.name = 'BinanceOrderServiceError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

function hasValue(value) {
	return typeof value === 'string' && value.trim().length > 0;
}

function deriveClientOrderId(idempotencyKey, order) {
	if (!hasValue(idempotencyKey)) return undefined;
	const fingerprintParts = order ? [
		order.symbol,
		order.side,
		order.type,
		order.quantity ?? '',
		order.quoteOrderQty ?? '',
		order.price ?? '',
		order.timeInForce ?? '',
	] : [];
	if (order && CONTINGENT_ORDER_TYPES.has(order.type)) {
		fingerprintParts.push(order.stopPrice ?? '', order.trailingDelta ?? '');
	}
	const fingerprint = fingerprintParts.join(':');
	const digest = crypto.createHash('sha256')
		.update(`cabros-binance-order:${idempotencyKey}:${fingerprint}`)
		.digest('hex')
		.slice(0, 32);
	return `cb_${digest}`;
}

function buildBracketIdentity(idempotencyKey, payloadFingerprint) {
	const idForRole = (role) => `cb_${crypto.createHash('sha256')
		.update(`cabros-binance-bracket:${idempotencyKey}:${payloadFingerprint}:${role}`)
		.digest('hex')
		.slice(0, 32)}`;
	return {
		requestFingerprint: payloadFingerprint,
		listClientOrderId: idForRole('list'),
		workingClientOrderId: idForRole('working'),
		pendingAboveClientOrderId: idForRole('above'),
		pendingBelowClientOrderId: idForRole('below'),
	};
}

function createBracketIdentity(idempotencyKey, order) {
	const payloadFingerprint = crypto.createHash('sha256')
		.update(JSON.stringify([
			order.symbol,
			order.side,
			order.type,
			order.quantity,
			order.price,
			order.stopPrice,
			order.stopLimitPrice,
			order.takeProfitPrice,
			order.timeInForce,
			order.alertId || '',
			order.origin || '',
			order.setupType || '',
		]))
		.digest('hex');
	return buildBracketIdentity(idempotencyKey, payloadFingerprint);
}

function createLegacyBracketIdentity(idempotencyKey, order) {
	const payloadFingerprint = crypto.createHash('sha256')
		.update([
			order.symbol,
			order.side,
			order.type,
			order.quantity,
			order.price,
			order.stopPrice,
			order.stopLimitPrice,
			order.takeProfitPrice,
			order.timeInForce,
			order.alertId || '',
		].join(':'))
		.digest('hex');
	return buildBracketIdentity(idempotencyKey, payloadFingerprint);
}

function buildBracketOrderListParams(order, identity, useOpoco) {
	const pendingSide = order.side === 'BUY' ? 'SELL' : 'BUY';
	const takeProfitIsAbove = order.side === 'BUY';
	const params = {
		symbol: order.symbol,
		workingType: 'LIMIT',
		workingSide: order.side,
		workingPrice: order.price,
		workingQuantity: order.quantity,
		workingTimeInForce: order.timeInForce,
		pendingSide,
		...(useOpoco ? {} : { pendingQuantity: order.quantity }),
		pendingAboveType: takeProfitIsAbove ? 'LIMIT_MAKER' : 'STOP_LOSS_LIMIT',
		pendingBelowType: takeProfitIsAbove ? 'STOP_LOSS_LIMIT' : 'TAKE_PROFIT_LIMIT',
		newOrderRespType: 'FULL',
		...(identity.listClientOrderId ? { listClientOrderId: identity.listClientOrderId } : {}),
		...(identity.workingClientOrderId ? { workingClientOrderId: identity.workingClientOrderId } : {}),
		...(identity.pendingAboveClientOrderId ? { pendingAboveClientOrderId: identity.pendingAboveClientOrderId } : {}),
		...(identity.pendingBelowClientOrderId ? { pendingBelowClientOrderId: identity.pendingBelowClientOrderId } : {}),
	};
	if (takeProfitIsAbove) {
		params.pendingAbovePrice = order.takeProfitPrice;
		params.pendingBelowStopPrice = order.stopPrice;
		params.pendingBelowPrice = order.stopLimitPrice;
		params.pendingBelowTimeInForce = order.timeInForce;
	} else {
		params.pendingAboveStopPrice = order.stopPrice;
		params.pendingAbovePrice = order.stopLimitPrice;
		params.pendingAboveTimeInForce = order.timeInForce;
		params.pendingBelowStopPrice = order.takeProfitPrice;
		params.pendingBelowPrice = order.takeProfitPrice;
		params.pendingBelowTimeInForce = order.timeInForce;
	}
	return params;
}

function isOrderNotFoundError(error) {
	const code = error && (error.code ?? error.body?.code);
	return Number(code) === -2013 || /unknown order/i.test(error?.message || '');
}

function isAlreadyTerminalOrderError(error) {
	// Binance returns -2011 ("Unknown order sent") when the cancel target is no
	// longer cancelable (already filled, cancelled, expired, or rejected). Map
	// to ORDER_NOT_FOUND so the operator gets the same clear 404 regardless of
	// which terminal state the order reached.
	const code = error && (error.code ?? error.body?.code);
	return Number(code) === -2011 || /cancel order is not valid|cannot be cancelled|already cancelled|already filled/i.test(error?.message || '');
}

function getBinanceErrorCode(error) {
	const value = error?.code ?? error?.body?.code;
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value);
	return null;
}

function isDefinitiveBinanceRejection(error) {
	const code = getBinanceErrorCode(error);
	if (DEFINITIVE_BINANCE_ERROR_CODES.has(code)) return true;
	if (code === null || RETRYABLE_BINANCE_ERROR_CODES.has(code)) return false;

	const statusCode = Number(error?.statusCode ?? error?.status ?? error?.response?.status);
	return statusCode !== 408 && statusCode !== 429 && (statusCode < 500 || !Number.isFinite(statusCode));
}

function classifyBinanceRejection(error) {
	const code = getBinanceErrorCode(error);
	if (code !== null && Object.prototype.hasOwnProperty.call(BINANCE_REJECTION_REASONS, code)) {
		return { ...BINANCE_REJECTION_REASONS[code] };
	}
	return { ...UNKNOWN_REJECTION_REASON };
}

function attachBinanceRejectionDetails(targetError, sourceError) {
	const details = classifyBinanceRejection(sourceError);
	targetError.exchangeErrorCode = details.exchangeErrorCode;
	targetError.reasonCategory = details.reasonCategory;
	targetError.retryable = details.retryable;
	targetError.recommendation = details.recommendation;
	return targetError;
}

async function reconcileOrder(client, symbol, clientOrderId) {
	if (!clientOrderId || typeof client.getOrder !== 'function') return null;

	try {
		const order = await client.getOrder({ symbol, origClientOrderId: clientOrderId });
		if (order && !order.fills && typeof client.getAccountTradeList === 'function' && Number(order.executedQty) > 0) {
			try {
				const trades = await client.getAccountTradeList({ symbol, orderId: order.orderId });
				if (Array.isArray(trades) && trades.length > 0) {
					order.fills = trades.map((t) => ({
						price: t.price,
						qty: t.qty,
						commission: t.commission,
						commissionAsset: t.commissionAsset,
						tradeId: t.id,
						time: t.time,
					}));
				}
			} catch {
				// fail-open: keep order without extra trade list query
			}
		}
		return order;
	} catch (error) {
		if (isOrderNotFoundError(error)) return null;
		throw new BinanceOrderServiceError(
			'Binance order status could not be reconciled; do not resubmit with a new idempotency key',
			'BINANCE_ORDER_STATUS_UNKNOWN',
			503,
		);
	}
}

function hasValidNonNegativeExecutedQty(value) {
	if (typeof value !== 'number' && typeof value !== 'string') return false;
	if (typeof value === 'number' && !Number.isFinite(value)) return false;
	const comparison = compareDecimals(value, '0');
	return comparison !== null && comparison >= 0;
}

async function hydrateOrderListReports(client, orderList, timeoutMs) {
	if (!orderList || !Array.isArray(orderList.orders) || orderList.orders.length === 0) {
		return orderList;
	}
	const existingReports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
	const reportsByOrderId = new Map(existingReports.map((r) => [r.orderId, r]));
	let reportReadUnavailable = orderList.reportReadUnavailable === true;
	let reportReadMissing = orderList.reportReadMissing === true;

	const hydratedReports = await Promise.all(
		orderList.orders.map(async (item) => {
			const existing = reportsByOrderId.get(item.orderId);
			if (existing && Array.isArray(existing.fills) && existing.fills.length > 0) {
				return existing;
			}
			try {
				const reconciled = typeof withTimeout === 'function' && timeoutMs
					? await withTimeout(reconcileOrder(client, item.symbol || orderList.symbol, item.clientOrderId), timeoutMs)
					: await reconcileOrder(client, item.symbol || orderList.symbol, item.clientOrderId);
				if (reconciled) {
					return reconciled;
				}
				if (!existing?.status || existing.status === 'PENDING_NEW' || !hasValidNonNegativeExecutedQty(existing.executedQty)) {
					reportReadMissing = true;
				}
				return existing || item;
			} catch {
				if (!existing?.status || existing.status === 'PENDING_NEW' || !hasValidNonNegativeExecutedQty(existing.executedQty)) {
					reportReadUnavailable = true;
				}
				return existing || item;
			}
		}),
	);

	return {
		...orderList,
		orderReports: hydratedReports,
		reportReadUnavailable,
		...(reportReadMissing ? { reportReadMissing: true } : {}),
	};
}

function parsePositiveNumber(value, field) {
	if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') {
		throw new BinanceOrderRequestError(`${field} must be a positive number`);
	}

	const source = String(value).trim();
	const parsed = Number(source);
	if (!Number.isFinite(parsed) || parsed <= 0 || !decimalParts(source)) {
		throw new BinanceOrderRequestError(`${field} must be a positive number`);
	}

	return typeof value === 'string' ? source : parsed;
}

function decimalParts(value) {
	const source = String(value).trim().toLowerCase();
	if (!/^\+?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:e[+-]?\d+)?$/.test(source)) return null;

	const normalizedSource = source.startsWith('+') ? source.slice(1) : source;
	const [mantissa, exponentText] = normalizedSource.split('e');
	const [whole, fraction = ''] = mantissa.split('.');
	const digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, '');
	const exponent = exponentText ? Number(exponentText) : 0;
	const scale = fraction.length - exponent;
	const integer = BigInt(digits || '0');

	if (scale <= 0) {
		return { integer: integer * (10n ** BigInt(-scale)), scale: 0 };
	}

	return { integer, scale };
}

function compareDecimals(left, right) {
	const leftParts = decimalParts(left);
	const rightParts = decimalParts(right);
	if (!leftParts || !rightParts) return null;

	const scale = Math.max(leftParts.scale, rightParts.scale);
	const leftInteger = leftParts.integer * (10n ** BigInt(scale - leftParts.scale));
	const rightInteger = rightParts.integer * (10n ** BigInt(scale - rightParts.scale));
	return leftInteger === rightInteger ? 0 : (leftInteger < rightInteger ? -1 : 1);
}

function isDecimalMultiple(value, step) {
	const valueParts = decimalParts(value);
	const stepParts = decimalParts(step);
	if (!valueParts || !stepParts || stepParts.integer === 0n) return true;

	const scale = Math.max(valueParts.scale, stepParts.scale);
	const valueInteger = valueParts.integer * (10n ** BigInt(scale - valueParts.scale));
	const stepInteger = stepParts.integer * (10n ** BigInt(scale - stepParts.scale));
	return valueInteger % stepInteger === 0n;
}

function multiplyDecimals(left, right) {
	const leftParts = decimalParts(left);
	const rightParts = decimalParts(right);
	if (!leftParts || !rightParts) return null;
	return { integer: leftParts.integer * rightParts.integer, scale: leftParts.scale + rightParts.scale };
}

function compareDecimalParts(left, right) {
	if (!left || !right) return null;
	const scale = Math.max(left.scale, right.scale);
	const leftInteger = left.integer * (10n ** BigInt(scale - left.scale));
	const rightInteger = right.integer * (10n ** BigInt(scale - right.scale));
	return leftInteger === rightInteger ? 0 : (leftInteger < rightInteger ? -1 : 1);
}

function parseAllowedSymbols(value) {
	return String(value || '')
		.split(',')
		.map((symbol) => symbol.trim().toUpperCase())
		.filter(Boolean);
}

function parseTimeout(value) {
	const parsed = Number.parseInt(value || `${DEFAULT_TIMEOUT_MS}`, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
	return Math.min(parsed, MAX_TIMEOUT_MS);
}

function resolveLiveBaseUrl() {
	const configured = process.env.BINANCE_DATA_BASE_URL;
	if (typeof configured === 'string' && configured.trim() !== '') {
		const trimmed = configured.trim();
		if (/^https:\/\//i.test(trimmed)) {
			return trimmed;
		}
		console.warn(
			`[BinanceOrderService] Ignoring BINANCE_DATA_BASE_URL="${configured}" — live orders require an https:// URL. Falling back to ${DEFAULT_BINANCE_DATA_BASE_URL}.`,
		);
	}
	return DEFAULT_BINANCE_DATA_BASE_URL;
}

function getConfig() {
	const environment = (process.env.BINANCE_TRADING_ENV || 'testnet').trim().toLowerCase();
	const allowedSymbols = parseAllowedSymbols(process.env.BINANCE_TRADING_ALLOWED_SYMBOLS);
	const maxNotional = hasValue(process.env.BINANCE_TRADING_MAX_NOTIONAL)
		? Number(process.env.BINANCE_TRADING_MAX_NOTIONAL)
		: null;
	const enabled = process.env.ENABLE_BINANCE_TRADING === 'true';
	const configured = hasValue(process.env.BINANCE_API_KEY)
		&& hasValue(process.env.BINANCE_API_SECRET)
		&& (environment === 'testnet' || environment === 'demo' || environment === 'live')
		&& allowedSymbols.length > 0
		&& Number.isFinite(maxNotional)
		&& maxNotional > 0;

	return {
		enabled,
		configured,
		environment,
		baseUrl: environment === 'live' ? resolveLiveBaseUrl() : environment === 'demo' ? DEMO_BASE_URL : TESTNET_BASE_URL,
		allowedSymbols,
		maxNotional,
		timeoutMs: parseTimeout(process.env.BINANCE_TRADING_TIMEOUT_MS),
	};
}

function createBinanceClient(config) {
	return new MainClient({
		api_key: process.env.BINANCE_API_KEY,
		api_secret: process.env.BINANCE_API_SECRET,
		baseUrl: config.baseUrl,
		beautifyResponses: false,
		disableTimeSync: true,
	}, {
		timeout: config.timeoutMs,
	});
}

async function withTimeout(promise, timeoutMs) {
	let timer;
	const timeoutPromise = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`operation timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	try {
		return await Promise.race([promise, timeoutPromise]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function computeSlippageBps(referencePrice, fillPrice, side) {
	const refParts = decimalParts(referencePrice);
	const fillParts = decimalParts(fillPrice);
	if (!refParts || !fillParts) return null;
	const scale = Math.max(refParts.scale, fillParts.scale);
	const refScaled = refParts.integer * (10n ** BigInt(scale - refParts.scale));
	const fillScaled = fillParts.integer * (10n ** BigInt(scale - fillParts.scale));
	if (refScaled === 0n) return null;
	// BUY: slippage = (fillPrice - refPrice) / refPrice (positive = adverse)
	// SELL: slippage = (refPrice - fillPrice) / refPrice (positive = adverse)
	const diff = side === 'BUY'
		? fillScaled - refScaled
		: refScaled - fillScaled;
	if (diff === 0n) return 0;
	const scaledBps = (diff * 10000n) / refScaled;
	return Number(scaledBps);
}

function normalizeRequest(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new BinanceOrderRequestError('Request body must be an object');
	}

	const allowedKeys = new Set([
		'symbol', 'side', 'type', 'quantity', 'quoteOrderQty', 'price',
		'stopPrice', 'trailingDelta', 'stopLimitPrice', 'takeProfitPrice',
		'timeInForce', 'clientOrderId', 'dryRun', 'idempotencyKey', 'idempotency_key',
		'maxSlippageBps', 'origin', 'alertId', 'setupType',
		'signalTimeframe', 'entryExpiresAt',
	]);
	const unknownKey = Object.keys(body).find((key) => !allowedKeys.has(key));
	if (unknownKey) throw new BinanceOrderRequestError(`Unsupported order field: ${unknownKey}`);

	const symbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
	if (!/^[A-Z0-9]{5,20}$/.test(symbol)) {
		throw new BinanceOrderRequestError('symbol must be a Binance Spot symbol such as BTCUSDT');
	}

	const side = typeof body.side === 'string' ? body.side.trim().toUpperCase() : '';
	const type = typeof body.type === 'string' ? body.type.trim().toUpperCase() : '';
	if (!ALLOWED_SIDES.has(side)) throw new BinanceOrderRequestError('side must be BUY or SELL');
	if (!ALLOWED_ORDER_TYPES.has(type)) {
		throw new BinanceOrderRequestError(`type must be one of: ${[...ALLOWED_ORDER_TYPES].join(', ')}`);
	}

	const hasQuantity = body.quantity !== undefined;
	const hasQuoteOrderQty = body.quoteOrderQty !== undefined;
	const isBracket = type === 'BRACKET_LIMIT';
	const isLimitOrder = LIMIT_ORDER_TYPES.has(type);
	const isMarketExecution = MARKET_EXECUTION_ORDER_TYPES.has(type);
	const isContingent = CONTINGENT_ORDER_TYPES.has(type);
	if (type === 'MARKET' && hasQuantity === hasQuoteOrderQty) {
		throw new BinanceOrderRequestError('MARKET orders require exactly one of quantity or quoteOrderQty');
	}
	if (type !== 'MARKET' && (!hasQuantity || hasQuoteOrderQty)) {
		throw new BinanceOrderRequestError(`${type} orders require quantity and do not accept quoteOrderQty`);
	}

	const quantity = hasQuantity ? parsePositiveNumber(body.quantity, 'quantity') : undefined;
	const quoteOrderQty = hasQuoteOrderQty ? parsePositiveNumber(body.quoteOrderQty, 'quoteOrderQty') : undefined;
	const price = body.price === undefined ? undefined : parsePositiveNumber(body.price, 'price');
	const stopPrice = body.stopPrice === undefined ? undefined : parsePositiveNumber(body.stopPrice, 'stopPrice');
	const stopLimitPrice = body.stopLimitPrice === undefined ? undefined : parsePositiveNumber(body.stopLimitPrice, 'stopLimitPrice');
	const takeProfitPrice = body.takeProfitPrice === undefined ? undefined : parsePositiveNumber(body.takeProfitPrice, 'takeProfitPrice');
	let trailingDelta;
	if (body.trailingDelta !== undefined) {
		const rawDelta = String(body.trailingDelta).trim();
		const parsedDelta = Number(rawDelta);
		if (!/^\d+$/.test(rawDelta) || !Number.isSafeInteger(parsedDelta) || parsedDelta <= 0) {
			throw new BinanceOrderRequestError('trailingDelta must be a positive integer number of BIPS');
		}
		trailingDelta = parsedDelta;
	}

	if (isMarketExecution && price !== undefined) throw new BinanceOrderRequestError(`${type} orders do not accept price`);
	if (type === 'MARKET' && (stopPrice !== undefined || trailingDelta !== undefined || stopLimitPrice !== undefined || takeProfitPrice !== undefined)) {
		throw new BinanceOrderRequestError('MARKET orders do not accept contingent order fields');
	}
	if (isLimitOrder && price === undefined) throw new BinanceOrderRequestError(`${type} orders require price`);
	if (!isContingent && !isBracket && (stopPrice !== undefined || trailingDelta !== undefined || stopLimitPrice !== undefined || takeProfitPrice !== undefined)) {
		throw new BinanceOrderRequestError(`${type} orders do not accept contingent order fields`);
	}
	if (isContingent && (stopLimitPrice !== undefined || takeProfitPrice !== undefined)) {
		throw new BinanceOrderRequestError(`${type} orders do not accept bracket price fields`);
	}
	if (isContingent && stopPrice === undefined && trailingDelta === undefined) {
		throw new BinanceOrderRequestError(`${type} orders require stopPrice or trailingDelta`);
	}
	if (isBracket) {
		if (price === undefined) throw new BinanceOrderRequestError('BRACKET_LIMIT requires entry price');
		if (trailingDelta !== undefined) throw new BinanceOrderRequestError('BRACKET_LIMIT does not accept trailingDelta');
		if (stopPrice === undefined || stopLimitPrice === undefined || takeProfitPrice === undefined) {
			throw new BinanceOrderRequestError('BRACKET_LIMIT requires stopPrice, stopLimitPrice, and takeProfitPrice');
		}
		if (body.clientOrderId !== undefined) {
			throw new BinanceOrderRequestError('BRACKET_LIMIT uses the idempotency key for its order-list identity');
		}
		if ((side === 'BUY' && !(compareDecimals(stopPrice, price) < 0 && compareDecimals(stopLimitPrice, stopPrice) <= 0 && compareDecimals(takeProfitPrice, price) > 0))
			|| (side === 'SELL' && !(compareDecimals(stopPrice, price) > 0 && compareDecimals(stopLimitPrice, stopPrice) >= 0 && compareDecimals(takeProfitPrice, price) < 0))) {
			throw new BinanceOrderRequestError('BRACKET_LIMIT stop and take-profit prices must be on the protective sides of the entry price');
		}
	}

	const timeInForce = body.timeInForce === undefined
		? (type === 'LIMIT' ? 'GTC' : undefined)
		: typeof body.timeInForce === 'string' ? body.timeInForce.trim().toUpperCase() : '';
	if (timeInForce !== undefined && !ALLOWED_TIME_IN_FORCE.has(timeInForce)) {
		throw new BinanceOrderRequestError('timeInForce must be GTC, IOC, or FOK');
	}
	if (type === 'MARKET' && timeInForce !== undefined) {
		throw new BinanceOrderRequestError('MARKET orders do not accept timeInForce');
	}
	if (['LIMIT', 'STOP_LOSS_LIMIT', 'TAKE_PROFIT_LIMIT', 'BRACKET_LIMIT'].includes(type) && timeInForce === undefined) {
		throw new BinanceOrderRequestError(`${type} orders require timeInForce`);
	}
	if (type === 'LIMIT_MAKER' && timeInForce !== undefined) {
		throw new BinanceOrderRequestError('LIMIT_MAKER orders do not accept timeInForce');
	}
	if (['STOP_LOSS', 'TAKE_PROFIT'].includes(type) && timeInForce !== undefined) {
		throw new BinanceOrderRequestError(`${type} orders do not accept timeInForce`);
	}

	const clientOrderId = body.clientOrderId === undefined ? undefined : String(body.clientOrderId).trim();
	if (clientOrderId !== undefined && !/^[A-Za-z0-9._:-]{1,36}$/.test(clientOrderId)) {
		throw new BinanceOrderRequestError('clientOrderId must contain 1-36 safe characters');
	}

	let dryRun = true;
	if (body.dryRun !== undefined) {
		if (body.dryRun === true || body.dryRun === 'true') dryRun = true;
		else if (body.dryRun === false || body.dryRun === 'false') dryRun = false;
		else throw new BinanceOrderRequestError('dryRun must be boolean');
	}

	let origin;
	if (body.origin !== undefined) {
		if (typeof body.origin !== 'string' || !body.origin.trim()) {
			throw new BinanceOrderRequestError('origin must be a non-empty string', 'INVALID_REQUEST', 400);
		}
		origin = body.origin.trim().toLowerCase();
		if (!ALLOWED_ORIGINS.has(origin)) {
			throw new BinanceOrderRequestError(`origin must be one of: ${[...ALLOWED_ORIGINS].join(', ')}`, 'INVALID_REQUEST', 400);
		}
	}

	let alertId;
	if (body.alertId !== undefined) {
		if (typeof body.alertId !== 'string' || !body.alertId.trim()) {
			throw new BinanceOrderRequestError('alertId must be a non-empty string', 'INVALID_REQUEST', 400);
		}
		alertId = body.alertId.trim();
	}

	let setupType;
	if (body.setupType !== undefined) {
		if (typeof body.setupType !== 'string' || !body.setupType.trim()) {
			throw new BinanceOrderRequestError('setupType must be a non-empty string', 'INVALID_REQUEST', 400);
		}
		setupType = body.setupType.trim().toLowerCase();
	}

	let signalTimeframe;
	if (body.signalTimeframe !== undefined) {
		if (typeof body.signalTimeframe !== 'string' || !body.signalTimeframe.trim()) {
			throw new BinanceOrderRequestError('signalTimeframe must be a non-empty string', 'INVALID_REQUEST', 400);
		}
		signalTimeframe = body.signalTimeframe.trim();
	}

	let entryExpiresAt;
	if (body.entryExpiresAt !== undefined) {
		if (typeof body.entryExpiresAt !== 'string' || !body.entryExpiresAt.trim() || !Number.isFinite(Date.parse(body.entryExpiresAt.trim()))) {
			throw new BinanceOrderRequestError('entryExpiresAt must be a valid ISO timestamp string', 'INVALID_REQUEST', 400);
		}
		entryExpiresAt = new Date(Date.parse(body.entryExpiresAt.trim())).toISOString();
	}

	return {
		symbol,
		side,
		type,
		quantity,
		quoteOrderQty,
		price,
		stopPrice,
		trailingDelta,
		stopLimitPrice,
		takeProfitPrice,
		timeInForce,
		clientOrderId,
		dryRun,
		origin,
		alertId,
		setupType,
		signalTimeframe,
		entryExpiresAt,
	};
}

function normalizePreviewRequest(body) {
	const order = normalizeRequest(body);
	if (!['MARKET', 'LIMIT'].includes(order.type)) {
		throw new BinanceOrderRequestError('Preview supports only MARKET and LIMIT orders');
	}

	let maxSlippageBps;
	if (body.maxSlippageBps !== undefined) {
		if (typeof body.maxSlippageBps !== 'number' && typeof body.maxSlippageBps !== 'string') {
			throw new BinanceOrderRequestError('maxSlippageBps must be a positive number');
		}
		const parsed = Number(String(body.maxSlippageBps).trim());
		if (!Number.isFinite(parsed) || parsed <= 0) {
			throw new BinanceOrderRequestError('maxSlippageBps must be a positive number');
		}
		maxSlippageBps = parsed;
	}

	return { ...order, maxSlippageBps };
}

function formatDecimalParts(parts) {
	if (!parts) return null;
	const digits = String(parts.integer);
	const scale = parts.scale;
	if (scale <= 0) return digits + '0'.repeat(-scale);
	const padded = digits.padStart(scale + 1, '0');
	const whole = padded.slice(0, padded.length - scale);
	const fraction = padded.slice(padded.length - scale).replace(/0+$/, '');
	return fraction ? `${whole}.${fraction}` : whole;
}

function roundDownToStep(value, stepSize) {
	const valueParts = decimalParts(value);
	const stepParts = decimalParts(stepSize);
	if (!valueParts || !stepParts || stepParts.integer === 0n) return value;

	const scale = Math.max(valueParts.scale, stepParts.scale);
	const valueInteger = valueParts.integer * (10n ** BigInt(scale - valueParts.scale));
	const stepInteger = stepParts.integer * (10n ** BigInt(scale - stepParts.scale));
	const stepped = (valueInteger / stepInteger) * stepInteger;
	const resultParts = { integer: stepped, scale };
	return formatDecimalParts(resultParts);
}

function parseBalanceCacheTtl(value) {
	const parsed = Number.parseInt(value || `${DEFAULT_BALANCE_CACHE_MS}`, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_BALANCE_CACHE_MS;
	return Math.min(Math.max(parsed, MIN_BALANCE_CACHE_MS), MAX_BALANCE_CACHE_MS);
}

function deriveSymbolAssets(symbol, symbolInfo = null) {
	if (symbolInfo?.baseAsset && symbolInfo?.quoteAsset) {
		return {
			baseAsset: String(symbolInfo.baseAsset).toUpperCase(),
			quoteAsset: String(symbolInfo.quoteAsset).toUpperCase(),
		};
	}
	const normalized = String(symbol || '').trim().toUpperCase();
	const quote = CRYPTO_QUOTE_SUFFIXES.find((s) => normalized.endsWith(s));
	if (quote && normalized.length > quote.length) {
		return {
			baseAsset: normalized.slice(0, -quote.length),
			quoteAsset: quote,
		};
	}
	return {
		baseAsset: normalized,
		quoteAsset: null,
	};
}

function deriveAllowedAssets(allowedSymbols = [], exchangeInfo = null) {
	const symbolList = typeof allowedSymbols === 'string'
		? allowedSymbols.split(',').map((s) => s.trim()).filter(Boolean)
		: (Array.isArray(allowedSymbols) ? allowedSymbols : []);
	const assets = new Set();
	for (const symbol of symbolList) {
		const symbolInfo = getSymbolInfo(exchangeInfo, symbol);
		const { baseAsset, quoteAsset } = deriveSymbolAssets(symbol, symbolInfo);
		if (baseAsset) assets.add(baseAsset);
		if (quoteAsset) assets.add(quoteAsset);
	}
	return Array.from(assets).sort();
}

function sellableQuantity(symbolOrParams, requestedQtyArg, optionsArg = {}) {
	let params;
	if (typeof symbolOrParams === 'object' && symbolOrParams !== null) {
		params = symbolOrParams;
	} else {
		params = {
			symbol: symbolOrParams,
			requestedQuantity: requestedQtyArg,
			...optionsArg,
		};
	}

	const symbol = params.symbol ? String(params.symbol).trim().toUpperCase() : null;
	const { baseAsset } = symbol ? deriveSymbolAssets(symbol, params.symbolInfo) : { baseAsset: null };

	let free = null;
	let locked = null;

	if (params.freeBalance !== undefined && params.freeBalance !== null) {
		free = String(params.freeBalance).trim();
	} else if (params.free !== undefined && params.free !== null) {
		free = String(params.free).trim();
	} else if (Array.isArray(params.balances)) {
		const match = params.balances.find((b) => b && (
			(baseAsset && String(b.asset).toUpperCase() === baseAsset)
			|| (!baseAsset && symbol && String(b.asset).toUpperCase() === symbol)
		));
		if (match) {
			free = String(match.free ?? '0').trim();
			locked = String(match.locked ?? '0').trim();
		} else {
			free = '0';
			locked = '0';
		}
	} else {
		free = '0';
	}

	if (locked === null) {
		if (params.lockedBalance !== undefined && params.lockedBalance !== null) {
			locked = String(params.lockedBalance).trim();
		} else if (params.locked !== undefined && params.locked !== null) {
			locked = String(params.locked).trim();
		} else {
			locked = '0';
		}
	}

	let filtersMap = params.filters instanceof Map ? params.filters : null;
	if (!filtersMap && params.symbolInfo) {
		filtersMap = getFilters(params.symbolInfo, params.exchangeInfo);
	}

	const orderType = params.orderType ? String(params.orderType).trim().toUpperCase() : null;
	const baseLotFilter = filtersMap?.get('LOT_SIZE') || {};
	const marketLotFilter = orderType === 'MARKET' ? (filtersMap?.get('MARKET_LOT_SIZE') || {}) : {};
	const pickPositive = (primary, fallback) => (
		primary !== undefined && primary !== null
		&& decimalParts(String(primary).trim())
		&& compareDecimals(String(primary).trim(), '0') > 0
			? primary
			: fallback
	);
	const notFilter = filtersMap?.get('NOTIONAL');
	const minNotionalFilter = filtersMap?.get('MIN_NOTIONAL');
	const notionalFilter = notFilter || minNotionalFilter || {};

	const stepSize = params.stepSize ?? pickPositive(marketLotFilter.stepSize, baseLotFilter.stepSize) ?? null;
	const minQty = params.minQty ?? pickPositive(marketLotFilter.minQty, baseLotFilter.minQty) ?? null;
	const maxQty = params.maxQty ?? pickPositive(marketLotFilter.maxQty, baseLotFilter.maxQty) ?? null;
	const minAppliesToMarket = orderType !== 'MARKET' || (
		notFilter ? notFilter.applyMinToMarket !== false : minNotionalFilter?.applyToMarket !== false
	);
	const minNotional = params.minNotional !== undefined
		? params.minNotional
		: (minAppliesToMarket ? (notionalFilter.minNotional ?? null) : null);
	const minNotionalApplies = params.minNotional !== undefined ? params.minNotional !== null : minAppliesToMarket;
	const applyMaxNotional = orderType !== 'MARKET' || notionalFilter.applyMaxToMarket !== false;
	const exchangeMaxNotional = params.exchangeMaxNotional
		?? (applyMaxNotional ? notionalFilter.maxNotional : null)
		?? null;
	const price = params.price ?? params.currentPrice ?? params.effectivePrice ?? null;

	const rawRequested = params.requestedQuantity ?? params.quantity;
	const requestedStr = (rawRequested !== undefined && rawRequested !== null && rawRequested !== '' && rawRequested !== 'ALL')
		? String(rawRequested).trim()
		: null;

	const freeParts = decimalParts(free);
	const hasFreeBalance = freeParts && compareDecimals(free, '0') > 0;

	if (!hasFreeBalance) {
		const result = {
			symbol,
			sellable: false,
			quantity: '0',
			requestedQuantity: requestedStr,
			freeBalance: free,
			lockedBalance: locked,
			stepSize,
			minQty,
			maxQty,
			minNotional,
			minNotionalApplies,
			effectivePrice: price ? String(price).trim() : null,
			estimatedNotional: '0',
			adjusted: requestedStr !== null && requestedStr !== '0',
			clampedToBalance: requestedStr !== null && compareDecimals(requestedStr, '0') > 0,
			belowMinQty: false,
			belowMinNotional: false,
			exceedsMaxQty: false,
			reason: 'ZERO_BALANCE',
		};
		Object.defineProperty(result, 'toString', { value: () => result.quantity });
		return result;
	}

	let available = free;
	let clampedToBalance = false;
	if (requestedStr) {
		const reqParts = decimalParts(requestedStr);
		if (reqParts && compareDecimals(requestedStr, '0') > 0) {
			if (compareDecimals(requestedStr, free) > 0) {
				available = free;
				clampedToBalance = true;
			} else {
				available = requestedStr;
			}
		}
	}

	let stepped = available;
	if (stepSize && decimalParts(String(stepSize).trim())) {
		stepped = roundDownToStep(available, String(stepSize).trim());
	}

	const steppedParts = decimalParts(stepped);
	if (!steppedParts || compareDecimals(stepped, '0') <= 0) {
		const result = {
			symbol,
			sellable: false,
			quantity: '0',
			requestedQuantity: requestedStr,
			freeBalance: free,
			lockedBalance: locked,
			stepSize,
			minQty,
			maxQty,
			minNotional,
			minNotionalApplies,
			effectivePrice: price ? String(price).trim() : null,
			estimatedNotional: '0',
			adjusted: requestedStr !== null ? requestedStr !== '0' : false,
			clampedToBalance,
			belowMinQty: false,
			belowMinNotional: false,
			exceedsMaxQty: false,
			reason: 'BELOW_STEP_SIZE',
		};
		Object.defineProperty(result, 'toString', { value: () => result.quantity });
		return result;
	}

	let exceedsMaxQty = false;
	if (maxQty && decimalParts(String(maxQty).trim())) {
		if (compareDecimals(stepped, String(maxQty).trim()) > 0) {
			exceedsMaxQty = true;
			stepped = stepSize ? roundDownToStep(String(maxQty).trim(), String(stepSize).trim()) : String(maxQty).trim();
		}
	}

	const belowMinQty = Boolean(minQty && decimalParts(String(minQty).trim()) && compareDecimals(stepped, String(minQty).trim()) < 0);

	let estimatedNotional = null;
	let belowMinNotional = false;
	if (price && decimalParts(String(price).trim())) {
		const priceStr = String(price).trim();
		const notionalParts = multiplyDecimals(stepped, priceStr);
		if (notionalParts) {
			estimatedNotional = formatDecimalParts(notionalParts);
			if (minNotional && decimalParts(String(minNotional).trim())) {
				belowMinNotional = compareDecimals(estimatedNotional, String(minNotional).trim()) < 0;
			}
		}
	}

	let sellable = true;
	let reason = null;
	if (belowMinQty) {
		sellable = false;
		reason = 'BELOW_MIN_QTY';
	} else if (belowMinNotional) {
		sellable = false;
		reason = 'BELOW_MIN_NOTIONAL';
	}

	const adjusted = requestedStr !== null ? stepped !== requestedStr : false;

	const result = {
		symbol,
		sellable,
		quantity: stepped,
		requestedQuantity: requestedStr,
		freeBalance: free,
		lockedBalance: locked,
		stepSize,
		minQty,
		maxQty,
		minNotional,
		minNotionalApplies,
		exchangeMaxNotional,
		effectivePrice: price ? String(price).trim() : null,
		estimatedNotional,
		adjusted,
		clampedToBalance,
		belowMinQty,
		belowMinNotional,
		exceedsMaxQty,
		reason,
	};
	Object.defineProperty(result, 'toString', { value: () => result.quantity });
	return result;
}

function readBps(source, ...keys) {
	for (const key of keys) {
		const value = source && source[key];
		if (typeof value === 'number' && Number.isFinite(value)) return value;
		if (typeof value === 'string' && value.trim() !== '') {
			const parsed = Number(value);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	return null;
}

function calculateDepthFill(asks, quantity) {
	if (!Array.isArray(asks) || asks.length === 0 || !quantity) return null;
	let remaining = decimalParts(quantity);
	if (!remaining) return null;
	let totalQuote = decimalParts('0');
	let totalBase = decimalParts('0');
	let worstPrice = null;

	for (const level of asks) {
		if (!Array.isArray(level) || level.length < 2) continue;
		const priceParts = decimalParts(level[0]);
		const levelQtyParts = decimalParts(level[1]);
		if (!priceParts || !levelQtyParts) continue;
		const availableAtLevel = levelQtyParts;
		const scale = Math.max(remaining.scale, availableAtLevel.scale);
		const remScaled = remaining.integer * (10n ** BigInt(scale - remaining.scale));
		const availScaled = availableAtLevel.integer * (10n ** BigInt(scale - availableAtLevel.scale));
		const fillScaled = remScaled <= availScaled ? remScaled : availScaled;
		if (fillScaled <= 0n) break;
		const fillParts = { integer: fillScaled, scale };
		const levelQuote = multiplyDecimals(formatDecimalParts(fillParts), formatDecimalParts(priceParts));
		if (levelQuote) {
			const newQuoteScale = Math.max(totalQuote.scale, levelQuote.scale);
			totalQuote = {
				integer: totalQuote.integer * (10n ** BigInt(newQuoteScale - totalQuote.scale))
					+ levelQuote.integer * (10n ** BigInt(newQuoteScale - levelQuote.scale)),
				scale: newQuoteScale,
			};
		}
		const newBaseScale = Math.max(totalBase.scale, fillParts.scale);
		totalBase = {
			integer: totalBase.integer * (10n ** BigInt(newBaseScale - totalBase.scale))
				+ fillParts.integer * (10n ** BigInt(newBaseScale - fillParts.scale)),
			scale: newBaseScale,
		};
		remaining = {
			integer: remScaled - fillScaled,
			scale,
		};
		worstPrice = formatDecimalParts(priceParts);
		if (remaining.integer <= 0n) {
			remaining = decimalParts('0');
			break;
		}
	}

	if (totalBase.integer === 0n) return null;
	const filledBase = formatDecimalParts(totalBase);
	const filledQuote = formatDecimalParts(totalQuote);
	const filledNotionalParts = totalQuote;
	const baseParts = totalBase;
	// notional has baseParts.scale decimals after point; we divide notional by base to get
	// a price with the same scale as the inputs. align the scales first.
	const scale = Math.max(baseParts.scale, filledNotionalParts.scale);
	const baseScaled = baseParts.integer * (10n ** BigInt(scale - baseParts.scale));
	const notionalScaled = filledNotionalParts.integer * (10n ** BigInt(scale - filledNotionalParts.scale));
	if (baseScaled === 0n) return null;
	// price = notional_scaled / base_scaled, result has scale == (notional.scale - base.scale) when alignment is preserved.
	// To preserve the notional scale exactly we multiply by 10^(notional.scale) then divide.
	const priceScale = Math.max(filledNotionalParts.scale - baseParts.scale, 0);
	const averageScaled = (notionalScaled * (10n ** BigInt(priceScale))) / baseScaled;
	const averageStr = formatDecimalParts({ integer: averageScaled, scale: priceScale });
	return { filledBase, filledQuote, averagePrice: averageStr, worstPrice, fullyFilled: remaining.integer <= 0n };
}

function getSymbolInfo(exchangeInfo, symbol) {
	const symbols = exchangeInfo && Array.isArray(exchangeInfo.symbols) ? exchangeInfo.symbols : [];
	return symbols.find((entry) => entry && entry.symbol === symbol) || null;
}

function getFilters(symbolInfo, exchangeInfo) {
	const symbolFilters = symbolInfo && Array.isArray(symbolInfo.filters) ? symbolInfo.filters : [];
	const exchangeFilters = exchangeInfo && Array.isArray(exchangeInfo.exchangeFilters) ? exchangeInfo.exchangeFilters : [];
	return new Map([...exchangeFilters, ...symbolFilters].map((filter) => [filter.filterType, filter]));
}

function validateFilterRange(value, filter, field, stepName) {
	if (!filter) return;
	if (filter.minQty && compareDecimals(value, filter.minQty) < 0) {
		throw new BinanceOrderRequestError(`${field} is below Binance minimum`);
	}
	if (filter.maxQty && Number(filter.maxQty) > 0 && compareDecimals(value, filter.maxQty) > 0) {
		throw new BinanceOrderRequestError(`${field} exceeds Binance maximum`);
	}
	if (filter.stepSize && Number(filter.stepSize) > 0 && !isDecimalMultiple(value, filter.stepSize)) {
		throw new BinanceOrderRequestError(`${field} does not match Binance ${stepName} step`);
	}
}

function validatePriceRange(value, filter) {
	if (!filter) return;
	if (filter.minPrice && Number(filter.minPrice) > 0 && compareDecimals(value, filter.minPrice) < 0) {
		throw new BinanceOrderRequestError('price is below Binance minimum');
	}
	if (filter.maxPrice && Number(filter.maxPrice) > 0 && compareDecimals(value, filter.maxPrice) > 0) {
		throw new BinanceOrderRequestError('price exceeds Binance maximum');
	}
	if (filter.tickSize && Number(filter.tickSize) > 0 && !isDecimalMultiple(value, filter.tickSize)) {
		throw new BinanceOrderRequestError('price does not match Binance tick size');
	}
}

function validateNotional(notional, filters, maxNotional, isMarketOrder = false) {
	const notionalFilter = filters.get('NOTIONAL');
	const minFilter = notionalFilter || filters.get('MIN_NOTIONAL');
	const minNotional = minFilter?.minNotional;
	const minAppliesToMarket = !isMarketOrder || (
		notionalFilter ? notionalFilter.applyMinToMarket !== false : minFilter?.applyToMarket !== false
	);
	if (minNotional && minAppliesToMarket && compareDecimalParts(notional, decimalParts(minNotional)) < 0) {
		throw new BinanceOrderRequestError('order notional is below Binance minimum');
	}
	if (
		notionalFilter?.maxNotional
		&& Number(notionalFilter.maxNotional) > 0
		&& (!isMarketOrder || notionalFilter.applyMaxToMarket !== false)
		&& compareDecimalParts(notional, decimalParts(notionalFilter.maxNotional)) > 0
	) {
		throw new BinanceOrderRequestError('order notional exceeds Binance maximum');
	}
	if (compareDecimalParts(notional, decimalParts(maxNotional)) > 0) {
		throw new BinanceOrderRequestError('order notional exceeds configured maximum');
	}
}

function validateTrailingDelta(order, filters) {
	if (order.trailingDelta === undefined) return;
	const filter = filters.get('TRAILING_DELTA');
	if (!filter) {
		throw new BinanceOrderRequestError('Binance trailing-delta filters are unavailable for this symbol');
	}
	const above = (
		(order.type.startsWith('STOP_LOSS') && order.side === 'BUY')
		|| (order.type.startsWith('TAKE_PROFIT') && order.side === 'SELL')
	);
	const minimum = Number(above ? filter.minTrailingAboveDelta : filter.minTrailingBelowDelta);
	const maximum = Number(above ? filter.maxTrailingAboveDelta : filter.maxTrailingBelowDelta);
	if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum <= 0 || maximum < minimum) {
		throw new BinanceOrderRequestError('Binance trailing-delta filter bounds are invalid for this symbol');
	}
	if (order.trailingDelta < minimum || order.trailingDelta > maximum) {
		throw new BinanceOrderRequestError(`trailingDelta must be between ${minimum} and ${maximum} BIPS for this order type and side`);
	}
}

function buildOrderParams(order) {
	return Object.fromEntries(Object.entries({
		symbol: order.symbol,
		side: order.side,
		type: order.type,
		quantity: order.quantity,
		quoteOrderQty: order.quoteOrderQty,
		price: order.price,
		stopPrice: order.stopPrice,
		trailingDelta: order.trailingDelta,
		timeInForce: order.timeInForce,
		newClientOrderId: order.clientOrderId,
		newOrderRespType: 'FULL',
	}).filter(([, value]) => value !== undefined));
}

function reconciledOrderMatchesRequest(order, existingOrder, clientOrderId, requestIdempotencyKey) {
	if (existingOrder.symbol !== order.symbol || existingOrder.clientOrderId !== clientOrderId) return false;
	if (String(existingOrder.side).toUpperCase() !== order.side) return false;
	if (String(existingOrder.type).toUpperCase() !== order.type) return false;
	if (order.timeInForce !== undefined && String(existingOrder.timeInForce || '').toUpperCase() !== order.timeInForce) return false;

	const existingQuantity = existingOrder.origQty ?? existingOrder.quantity;
	const existingQuoteOrderQty = existingOrder.origQuoteOrderQty ?? existingOrder.quoteOrderQty;

	if (order.quantity !== undefined) {
		const isZeroOrigQty = existingQuantity === undefined || compareDecimals(existingQuantity, '0') === 0;
		const hasQuoteQty = existingQuoteOrderQty !== undefined && compareDecimals(existingQuoteOrderQty, '0') > 0;
		// A quantity-based MARKET BUY may have been submitted as quoteOrderQty to bound notional.
		const isConvertedMarketBuy = order.side === 'BUY' && order.type === 'MARKET' && isZeroOrigQty && hasQuoteQty;
		const matchesDerivedFingerprint = isConvertedMarketBuy
			&& Boolean(requestIdempotencyKey)
			&& existingOrder.clientOrderId === deriveClientOrderId(requestIdempotencyKey, order);

		if (!matchesDerivedFingerprint && compareDecimals(existingQuantity, order.quantity) !== 0) {
			return false;
		}
	}

	if (order.quoteOrderQty !== undefined && compareDecimals(existingQuoteOrderQty, order.quoteOrderQty) !== 0) return false;
	if (order.price !== undefined && compareDecimals(existingOrder.price, order.price) !== 0) return false;

	if (order.stopPrice !== undefined) {
		if (existingOrder.stopPrice === undefined || compareDecimals(existingOrder.stopPrice, order.stopPrice) !== 0) return false;
	} else if (existingOrder.stopPrice !== undefined && compareDecimals(existingOrder.stopPrice, '0') > 0) {
		return false;
	}

	if (order.trailingDelta !== undefined) {
		if (Number(existingOrder.trailingDelta || 0) !== order.trailingDelta) return false;
	} else if (existingOrder.trailingDelta !== undefined && Number(existingOrder.trailingDelta) > 0) {
		return false;
	}
	return true;
}

// Exact decimal multiplication serialized without float rounding; returns
// null when either operand is not a valid decimal literal.
function multiplyDecimalsToString(left, right) {
	const parts = multiplyDecimals(left, right);
	if (!parts) return null;
	const digits = String(parts.integer);
	const scale = parts.scale;
	if (scale <= 0) return digits + '0'.repeat(-scale);
	const padded = digits.padStart(scale + 1, '0');
	const whole = padded.slice(0, padded.length - scale);
	const fraction = padded.slice(padded.length - scale).replace(/0+$/, '');
	return fraction ? `${whole}.${fraction}` : whole;
}

function truncateDecimalsToPrecision(decimalString, precision) {
	if (typeof precision !== 'number' || precision < 0) return decimalString;
	const [whole, fraction = ''] = String(decimalString).split('.');
	if (fraction.length <= precision) return decimalString;
	const truncatedFraction = fraction.slice(0, precision).replace(/0+$/, '');
	return truncatedFraction.length > 0 ? `${whole}.${truncatedFraction}` : whole;
}

// Quantity-based MARKET BUYs within budget are submitted as an
// exchange-enforced quoteOrderQty so Binance caps realized quote spend at
// BINANCE_TRADING_MAX_NOTIONAL even if execution price rises. MARKET SELLs
// keep base quantity so position sizing stays exact.
function deriveBoundedMarketBuy(order, maxNotional, averagePrice, symbolInfo, filters) {
	if (order.side !== 'BUY' || order.type !== 'MARKET' || order.quantity === undefined || order.quoteOrderQty !== undefined) {
		return order;
	}
	if (!averagePrice || !Number.isFinite(maxNotional) || maxNotional <= 0) return order;

	const rawQuoteOrderQty = multiplyDecimalsToString(order.quantity, averagePrice);
	if (!rawQuoteOrderQty) return order;

	const quotePrecision = symbolInfo?.quotePrecision ?? symbolInfo?.quoteAssetPrecision;
	const quoteOrderQty = typeof quotePrecision === 'number' && quotePrecision >= 0
		? truncateDecimalsToPrecision(rawQuoteOrderQty, quotePrecision)
		: rawQuoteOrderQty;

	if (!quoteOrderQty || compareDecimals(quoteOrderQty, '0') <= 0) return order;

	const notional = decimalParts(quoteOrderQty);
	if (!notional || compareDecimalParts(notional, decimalParts(maxNotional)) > 0) return order;

	const notionalFilter = filters?.get('NOTIONAL') || filters?.get('MIN_NOTIONAL');
	const minNotional = notionalFilter?.minNotional;
	const minAppliesToMarket = notionalFilter ? notionalFilter.applyMinToMarket !== false : notionalFilter?.applyToMarket !== false;
	if (minNotional && minAppliesToMarket && compareDecimalParts(notional, decimalParts(minNotional)) < 0) {
		return order;
	}

	return { ...order, quantity: undefined, quoteOrderQty };
}

async function validateOrderTestFilters(client, order, orderParams, filters, beforeSignedRequest) {
	const hasDynamicPriceFilters = LIMIT_ORDER_TYPES.has(order.type)
		&& (filters.has('PERCENT_PRICE') || filters.has('PERCENT_PRICE_BY_SIDE'));
	const hasAccountDependentFilters = [...ACCOUNT_DEPENDENT_FILTERS].some((filterType) => filters.has(filterType));
	if (!hasDynamicPriceFilters && !hasAccountDependentFilters) return;
	if (typeof client.testNewOrder !== 'function') {
		throw new BinanceOrderServiceError(
			'Binance order-test filters could not be validated',
			'BINANCE_VALIDATION_FAILED',
		);
	}

	if (typeof beforeSignedRequest === 'function') await beforeSignedRequest();
	try {
		await client.testNewOrder(orderParams);
	} catch (error) {
		if (isDefinitiveBinanceRejection(error)) {
			throw new BinanceOrderRequestError('order fails Binance order-test filters');
		}
		throw new BinanceOrderServiceError(
			'Binance order-test validation failed; retry without changing the order identity',
			'BINANCE_VALIDATION_FAILED',
		);
	}
}

function getTradingPausedError(pauseState) {
	const message = pauseState.paused
		? `Binance order submissions are paused${pauseState.pausedBy ? ` by ${pauseState.pausedBy}` : ''}${pauseState.pausedReason ? `: ${pauseState.pausedReason}` : ''}`
		: pauseState.unavailable
			? 'Binance trading pause state is unavailable; refusing to submit until storage recovers'
			: 'Binance order submissions are blocked';
	return new BinanceOrderServiceError(message, 'TRADING_PAUSED', 503);
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeFill(fill) {
	if (!isPlainObject(fill)) return {};
	return Object.fromEntries(Object.entries({
		price: fill.price,
		qty: fill.qty,
		commission: fill.commission,
		commissionAsset: fill.commissionAsset,
		tradeId: fill.tradeId,
		time: fill.time,
	}).filter(([, value]) => value !== undefined));
}

function sanitizeOrderResponse(response) {
	if (!isPlainObject(response)) return {};
	const order = Object.fromEntries(Object.entries({
		symbol: response.symbol,
		orderId: response.orderId,
		orderListId: response.orderListId,
		clientOrderId: response.clientOrderId,
		transactTime: response.transactTime,
		price: response.price,
		origQty: response.origQty,
		executedQty: response.executedQty,
		origQuoteOrderQty: response.origQuoteOrderQty,
		cummulativeQuoteQty: response.cummulativeQuoteQty,
		status: response.status,
		timeInForce: response.timeInForce,
		type: response.type,
		side: response.side,
		stopPrice: response.stopPrice,
		trailingDelta: response.trailingDelta,
		icebergQty: response.icebergQty,
		time: response.time,
		updateTime: response.updateTime,
		isWorking: response.isWorking,
		workingTime: response.workingTime,
		selfTradePreventionMode: response.selfTradePreventionMode,
		fills: Array.isArray(response.fills) ? response.fills.filter(isPlainObject).map(sanitizeFill) : undefined,
	}).filter(([, value]) => value !== undefined));
	return order;
}

function getEntryFillUnits(entry, baseAsset) {
	if (!entry.fills?.length) return null;
	let gross = 0n;
	let baseFees = 0n;
	for (const fill of entry.fills) {
		const quantity = toUnits(fill.qty);
		const commission = toUnits(fill.commission);
		if (quantity === null || quantity <= 0n || commission === null || commission < 0n
			|| !hasValue(fill.commissionAsset)) return null;
		gross += quantity;
		if (fill.commissionAsset === baseAsset) baseFees += commission;
	}
	// The account-trades response can be incomplete, for example after a timeout or page limit.
	return gross === toUnits(entry.executedQty) ? { gross, net: gross - baseFees } : null;
}

async function getBuyBracketProtectionStatus(list, reportReadUnavailable, resolveSymbolInfo) {
	const reports = list.orderReports || [];
	const entries = reports.filter((report) => report.side === 'BUY' && report.type === 'LIMIT');
	if (entries.length !== 1) return 'unknown';
	const [entry] = entries;
	const hasFill = compareDecimals(entry.executedQty, '0') === 1
		|| entry.status === 'FILLED' || entry.status === 'PARTIALLY_FILLED'
		|| entry.fills?.some((fill) => compareDecimals(fill.qty, '0') === 1);
	if (!hasFill) return compareDecimals(entry.executedQty, '0') === 0 ? 'no_fill' : 'unknown';

	// The pending pair does not activate on a partial entry fill.
	if (entry.status !== 'FILLED') return 'unprotected';
	const sells = reports.filter((report) => report.side === 'SELL');
	const takeProfit = sells.find((report) => report.type === 'LIMIT_MAKER');
	const stop = sells.find((report) => report.type === 'STOP_LOSS_LIMIT');
	const filledExit = [takeProfit, stop].some((report) => report?.status === 'FILLED'
		&& compareDecimals(report.executedQty, '0') === 1);
	const activePair = list.listOrderStatus === 'EXECUTING' && sells.length === 2
		&& takeProfit?.status === 'NEW' && stop?.status === 'NEW'
		&& takeProfit.orderId != null && stop.orderId != null && takeProfit.orderId !== stop.orderId
		&& compareDecimals(takeProfit.origQty, '0') === 1
		&& compareDecimals(takeProfit.origQty, stop.origQty) === 0;
	if (!filledExit && !activePair) return reportReadUnavailable ? 'unknown' : 'unprotected';

	const symbolInfo = await resolveSymbolInfo();
	const lot = symbolInfo?.filters?.find((filter) => filter.filterType === 'LOT_SIZE');
	if (!hasValue(symbolInfo?.baseAsset) || compareDecimals(lot?.stepSize, '0') !== 1) return 'unknown';
	const fill = getEntryFillUnits(entry, symbolInfo.baseAsset);
	if (fill === null) return 'unknown';
	const roundToLot = (units) => toUnits(roundDownToStep(fromUnits(units > 0n ? units : 0n), lot.stepSize));
	const minimum = roundToLot(fill.net);
	// Binance can report both OPOCO and legacy OTOCO as OTO. The trade record says
	// which asset paid commission, but not whether OPOCO debited locked or free funds.
	const mayUseFreeBalance = symbolInfo.baseAsset !== 'BNB' && list.contingencyType !== 'OTOCO';
	const maximum = mayUseFreeBalance ? roundToLot(fill.gross) : minimum;
	const observed = filledExit
		? (toUnits(takeProfit?.executedQty) ?? 0n) + (toUnits(stop?.executedQty) ?? 0n)
		: toUnits(takeProfit.origQty);
	if (minimum === null || maximum === null || observed === null) return 'unknown';

	if (minimum === maximum && minimum > 0n && observed === minimum) {
		return filledExit ? 'exit_filled' : 'protected';
	}
	if (minimum !== maximum && observed >= minimum && observed <= maximum) return 'unknown';
	return filledExit && reportReadUnavailable ? 'unknown' : 'unprotected';
}

async function buildOrderListResponse(response = {}, { client, config, bracketSide, symbolInfo }) {
	const list = Object.fromEntries(Object.entries({
		orderListId: response.orderListId,
		contingencyType: response.contingencyType,
		listStatusType: response.listStatusType,
		listOrderStatus: response.listOrderStatus,
		listClientOrderId: response.listClientOrderId,
		transactionTime: response.transactionTime,
		symbol: response.symbol,
		orders: Array.isArray(response.orders) ? response.orders.map((order) => Object.fromEntries(Object.entries({
			symbol: order?.symbol,
			orderId: order?.orderId,
			clientOrderId: order?.clientOrderId,
		}).filter(([, value]) => value !== undefined))) : undefined,
		orderReports: Array.isArray(response.orderReports) ? response.orderReports.map(sanitizeOrderResponse) : undefined,
		reportReadUnavailable: response.reportReadUnavailable === true ? true : undefined,
	}).filter(([, value]) => value !== undefined));
	const isBracket = ['OTOCO', 'OPOCO'].includes(list.contingencyType)
		|| list.orders?.length === 3 || list.orderReports?.length === 3;
	const workingSide = bracketSide || list.orderReports?.find((report) => report.type === 'LIMIT')?.side;
	const isBuyBracket = bracketSide === 'BUY' || list.contingencyType === 'OPOCO'
		|| (isBracket && workingSide !== 'SELL');
	if (config.environment === 'demo' && isBuyBracket) {
		list.protectionStatus = await getBuyBracketProtectionStatus(list, response.reportReadUnavailable, async () => {
			if (symbolInfo) return symbolInfo;
			try {
				const exchangeInfo = await withTimeout(client.getExchangeInfo({ symbol: list.symbol }), config.timeoutMs);
				return getSymbolInfo(exchangeInfo, list.symbol);
			} catch {
				// Retain the order and fill evidence if the lot-size check is unavailable.
				return null;
			}
		});
	}
	return list;
}

const BRACKET_REQUEST_ALLOWLIST = [
	'symbol',
	'side',
	'type',
	'quantity',
	'price',
	'stopPrice',
	'stopLimitPrice',
	'takeProfitPrice',
	'timeInForce',
	'signalTimeframe',
	'entryExpiresAt',
	'origin',
	'alertId',
	'setupType',
];
const BRACKET_ENVIRONMENTS = new Set(['testnet', 'demo', 'live']);
const OPEN_ORDERS_MAX_CONCURRENCY = 5;
const BRACKET_LIST_MAX_SCAN_PAGES = 10;

function sanitizeStoredBracketRequest(request) {
	if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
	const sanitized = {};
	for (const key of BRACKET_REQUEST_ALLOWLIST) {
		if (request[key] !== undefined) {
			sanitized[key] = request[key];
		}
	}
	return sanitized;
}

function sanitizeStoredOrderList(orderList) {
	if (!orderList || typeof orderList !== 'object' || Array.isArray(orderList)) return null;
	return Object.fromEntries(Object.entries({
		orderListId: orderList.orderListId,
		contingencyType: orderList.contingencyType,
		listStatusType: orderList.listStatusType,
		listOrderStatus: orderList.listOrderStatus,
		listClientOrderId: orderList.listClientOrderId,
		transactionTime: orderList.transactionTime,
		symbol: orderList.symbol,
		orders: Array.isArray(orderList.orders) ? orderList.orders.filter(isPlainObject).map((order) => Object.fromEntries(Object.entries({
			symbol: order.symbol,
			orderId: order.orderId,
			clientOrderId: order.clientOrderId,
		}).filter(([, value]) => value !== undefined))) : undefined,
		orderReports: Array.isArray(orderList.orderReports)
			? orderList.orderReports.filter(isPlainObject).map(sanitizeOrderResponse)
			: undefined,
		reportReadUnavailable: orderList.reportReadUnavailable === true ? true : undefined,
		protectionStatus: orderList.protectionStatus,
	}).filter(([, value]) => value !== undefined));
}

function toIsoTimestamp(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		return new Date(value).toISOString();
	}
	if (value instanceof Date && Number.isFinite(value.getTime())) {
		return value.toISOString();
	}
	if (typeof value === 'string' && value.trim()) {
		const parsed = Date.parse(value.trim());
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return null;
}

function sanitizeBracketRecord(item, fallbackEnvironment) {
	const symbol = item?.symbol || item?.orderList?.symbol || item?.request?.symbol || null;
	return {
		id: item?.id || null,
		environment: item?.environment || fallbackEnvironment,
		symbol,
		orderListId: item?.orderListId ?? item?.orderList?.orderListId ?? null,
		listClientOrderId: item?.listClientOrderId || item?.orderList?.listClientOrderId || null,
		status: item?.status || item?.orderList?.listOrderStatus || item?.orderList?.listStatusType || 'UNKNOWN',
		pendingFillReconcile: Boolean(item?.pendingFillReconcile),
		cancelReason: item?.cancelReason ?? null,
		request: sanitizeStoredBracketRequest(item?.request),
		orderList: sanitizeStoredOrderList(item?.orderList),
		createdAt: toIsoTimestamp(item?.createdAt ?? item?.createdAtMs),
		updatedAt: toIsoTimestamp(item?.updatedAt ?? item?.updatedAtMs),
	};
}

function hasQueryParam(value) {
	if (value === undefined || value === null) return false;
	if (typeof value === 'string') return value.trim().length > 0;
	if (typeof value === 'number') return Number.isFinite(value);
	return false;
}

function normalizeOrderQuery(query = {}) {
	const rawSymbol = query.symbol;
	if (!hasQueryParam(rawSymbol)) {
		throw new BinanceOrderRequestError('symbol is required');
	}
	const symbol = String(rawSymbol).trim().toUpperCase();
	if (!/^[A-Z0-9]{5,20}$/.test(symbol)) {
		throw new BinanceOrderRequestError('symbol must be a Binance Spot symbol such as BTCUSDT');
	}

	let orderId;
	if (hasQueryParam(query.orderId)) {
		const orderIdStr = String(query.orderId).trim();
		if (!/^\d+$/.test(orderIdStr) || Number(orderIdStr) <= 0) {
			throw new BinanceOrderRequestError('orderId must be a positive integer');
		}
		orderId = Number.parseInt(orderIdStr, 10);
	}

	let origClientOrderId;
	const rawClientOrderId = [query.origClientOrderId, query.clientOrderId].find(hasQueryParam);
	if (rawClientOrderId !== undefined) {
		const clientOrderIdStr = String(rawClientOrderId).trim();
		if (!/^[A-Za-z0-9._:-]{1,36}$/.test(clientOrderIdStr)) {
			throw new BinanceOrderRequestError('origClientOrderId must contain 1-36 safe characters');
		}
		origClientOrderId = clientOrderIdStr;
	}

	let orderListId;
	if (hasQueryParam(query.orderListId)) {
		const orderListIdStr = String(query.orderListId).trim();
		if (!/^\d+$/.test(orderListIdStr) || !Number.isSafeInteger(Number(orderListIdStr)) || Number(orderListIdStr) < 0) {
			throw new BinanceOrderRequestError('orderListId must be a non-negative integer');
		}
		orderListId = Number.parseInt(orderListIdStr, 10);
	}

	let listClientOrderId;
	if (hasQueryParam(query.listClientOrderId)) {
		listClientOrderId = String(query.listClientOrderId).trim();
		if (!/^[A-Za-z0-9._:-]{1,36}$/.test(listClientOrderId)) {
			throw new BinanceOrderRequestError('listClientOrderId must contain 1-36 safe characters');
		}
	}
	const identifierCount = [orderId, origClientOrderId, orderListId, listClientOrderId].filter((value) => value !== undefined).length;
	if (identifierCount > 1) {
		throw new BinanceOrderRequestError('order queries may include only one order or order-list identifier');
	}

	// Explicit opt-in observation mode (issue #1622): a read-only exchange
	// lookup with no bracket-storage, audit, or fill-ledger writes. Any
	// other mode value is rejected instead of silently falling back to the
	// default reconciliation path.
	let observation = false;
	if (query.mode !== undefined && query.mode !== null) {
		if (query.mode === 'observation') {
			observation = true;
		} else {
			throw new BinanceOrderRequestError('mode must be "observation" when provided; omit mode for default reconciliation');
		}
	}

	let limit = 50;
	if (hasQueryParam(query.limit)) {
		const limitStr = String(query.limit).trim();
		if (!/^-?\d+$/.test(limitStr)) {
			throw new BinanceOrderRequestError('limit must be an integer between 1 and 100');
		}
		const parsedLimit = Number.parseInt(limitStr, 10);
		limit = Math.max(1, Math.min(100, parsedLimit));
	}

	return {
		symbol,
		orderId,
		origClientOrderId,
		orderListId,
		listClientOrderId,
		limit,
		observation,
	};
}

function normalizeCancelRequest(body = {}) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new BinanceOrderRequestError('Request body must be an object');
	}

	const allowedKeys = new Set([
		'symbol', 'orderId', 'origClientOrderId', 'clientOrderId',
	]);
	const unknownKey = Object.keys(body).find((key) => !allowedKeys.has(key));
	if (unknownKey) throw new BinanceOrderRequestError(`Unsupported cancel field: ${unknownKey}`);

	const symbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
	if (!/^[A-Z0-9]{5,20}$/.test(symbol)) {
		throw new BinanceOrderRequestError('symbol must be a Binance Spot symbol such as BTCUSDT');
	}

	let orderId;
	if (hasQueryParam(body.orderId)) {
		const orderIdStr = String(body.orderId).trim();
		if (!/^\d+$/.test(orderIdStr) || Number(orderIdStr) <= 0) {
			throw new BinanceOrderRequestError('orderId must be a positive integer');
		}
		orderId = Number.parseInt(orderIdStr, 10);
	}

	let origClientOrderId;
	const rawClientOrderId = [body.origClientOrderId, body.clientOrderId].find(hasQueryParam);
	if (rawClientOrderId !== undefined) {
		const clientOrderIdStr = String(rawClientOrderId).trim();
		if (!/^[A-Za-z0-9._:-]{1,36}$/.test(clientOrderIdStr)) {
			throw new BinanceOrderRequestError('origClientOrderId must contain 1-36 safe characters');
		}
		origClientOrderId = clientOrderIdStr;
	}

	const hasOrderId = orderId !== undefined;
	const hasOrigClientOrderId = origClientOrderId !== undefined;
	if (hasOrderId === hasOrigClientOrderId) {
		throw new BinanceOrderRequestError(
			'cancel requests require exactly one of orderId or origClientOrderId',
		);
	}

	return { symbol, orderId, origClientOrderId };
}

function buildBracketStorageRequest(order) {
	return Object.fromEntries(Object.entries({
		symbol: order.symbol,
		side: order.side,
		type: order.type,
		quantity: order.quantity,
		price: order.price,
		stopPrice: order.stopPrice,
		stopLimitPrice: order.stopLimitPrice,
		takeProfitPrice: order.takeProfitPrice,
		timeInForce: order.timeInForce,
		origin: order.origin,
		alertId: order.alertId,
		setupType: order.setupType,
		signalTimeframe: order.signalTimeframe,
		entryExpiresAt: order.entryExpiresAt,
	}).filter(([, value]) => value !== undefined));
}

function makeBracketSuccessResult({ config, order, orderList, dryRun }) {
	const result = {
		success: true,
		dryRun,
		environment: config.environment,
		orderList,
	};
	if (order.origin !== undefined) result.origin = order.origin;
	if (order.alertId !== undefined) result.alertId = order.alertId;
	if (order.setupType !== undefined) result.setupType = order.setupType;
	return result;
}

function mapBracketStorageError(error, action = 'reservation') {
	if (error?.code === 'BINANCE_ORDER_CONFLICT') {
		return new BinanceOrderRequestError(error.message || 'Bracket idempotency key conflicts with another request', 'BINANCE_ORDER_CONFLICT', 409);
	}
	if (error?.statusCode === 400) {
		return new BinanceOrderRequestError(error.message || 'Bracket request is invalid', error.code || 'INVALID_ORDER_REQUEST', 400);
	}
	return new BinanceOrderServiceError(`Bracket ${action} storage is unavailable`, 'STORAGE_UNAVAILABLE', 503);
}

async function placeBracketOrder({
	config,
	order,
	requestIdempotencyKey,
	client: clientArg,
	storage,
	ensureTradingControlOpen,
}) {
	const resolveClient = () => {
		if (typeof clientArg === 'function') return clientArg();
		return clientArg;
	};

	if (!order.dryRun && !hasValue(requestIdempotencyKey)) {
		throw new BinanceOrderRequestError('Live BRACKET_LIMIT orders require an Idempotency-Key header', 'LIVE_ORDER_ID_REQUIRED');
	}

	const identity = !order.dryRun && hasValue(requestIdempotencyKey)
		? createBracketIdentity(requestIdempotencyKey, order)
		: {};
	const persistOrderList = async (orderList, reservation, {
		identity: resultIdentity = identity,
		request: storedRequest = buildBracketStorageRequest(order),
	} = {}) => {
		try {
			await storage.recordOrderList({
				keyHash: reservation.keyHash,
				requestFingerprint: resultIdentity.requestFingerprint,
				symbol: order.symbol,
				environment: config.environment,
				request: storedRequest,
				orderList,
			});
		} catch {
			try {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' });
			} catch {
				// The original reservation remains locked even if the state update fails.
			}
			throw new BinanceOrderServiceError(
				'Binance accepted the bracket but its durable result could not be saved; reconcile before retrying',
				'BINANCE_ORDER_STATUS_UNKNOWN',
				503,
			);
		}
	};
	const reconcileExistingReservation = async (reservation, {
		identity: replayIdentity = identity,
		request: storedRequest = buildBracketStorageRequest(order),
		resultOrder = order,
	} = {}) => {
		if ((reservation.existingState || reservation.state) === 'REJECTED') {
			const reqError = new BinanceOrderRequestError('Binance previously rejected this bracket request', 'BINANCE_ORDER_REJECTED', 400);
			attachBinanceRejectionDetails(reqError, { code: reservation.exchangeErrorCode });
			throw reqError;
		}
		let reconciled;
		try {
			const binanceClient = resolveClient();
			if (typeof binanceClient.getOCO !== 'function') throw new Error('order-list query unavailable');
			reconciled = await withTimeout(binanceClient.getOCO({
				origClientOrderId: reservation.listClientOrderId || replayIdentity.listClientOrderId,
			}), config.timeoutMs);
		} catch {
			try {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' });
			} catch {
				// Preserve the original permanent reservation on storage failure.
			}
			throw new BinanceOrderServiceError(
				'Bracket submission status is unknown; reconcile this idempotency key before any further submission',
				'BINANCE_ORDER_STATUS_UNKNOWN',
				503,
			);
		}
		if (!reconciled || reconciled.listClientOrderId !== replayIdentity.listClientOrderId || reconciled.symbol !== order.symbol) {
			throw new BinanceOrderRequestError('Reconciled Binance order list does not match the request', 'BINANCE_ORDER_CONFLICT', 409);
		}
		const client = resolveClient();
		const reports = await hydrateOrderListReports(client, reconciled, config.timeoutMs);
		const orderList = await buildOrderListResponse(reports, { client, config, bracketSide: order.side });
		await persistOrderList(orderList, reservation, { identity: replayIdentity, request: storedRequest });
		return makeBracketSuccessResult({ config, order: resultOrder, orderList, dryRun: false });
	};

	if (!order.dryRun) {
		const legacyIdentity = createLegacyBracketIdentity(requestIdempotencyKey, order);
		let existingReservation;
		try {
			if (typeof storage.getReservation !== 'function') throw new Error('bracket reservation lookup unavailable');
			existingReservation = await storage.getReservation(requestIdempotencyKey);
		} catch (error) {
			throw mapBracketStorageError(error, 'reservation lookup');
		}
		if (existingReservation) {
			const matchesCurrentIdentity = existingReservation.requestFingerprint === identity.requestFingerprint;
			const matchesLegacyIdentity = existingReservation.requestFingerprint === legacyIdentity.requestFingerprint;
			if (
				(!matchesCurrentIdentity && !matchesLegacyIdentity)
				|| existingReservation.symbol !== order.symbol
				|| existingReservation.environment !== config.environment
			) {
				throw new BinanceOrderRequestError('Bracket idempotency key was reused with a different request', 'BINANCE_ORDER_CONFLICT', 409);
			}
			let replayOptions;
			if (!matchesCurrentIdentity) {
				let storedRequest = null;
				if (typeof storage.getBracketOrder === 'function') {
					try {
						const detail = await storage.getBracketOrder({
							environment: config.environment,
							listClientOrderId: existingReservation.listClientOrderId || legacyIdentity.listClientOrderId,
						});
						storedRequest = detail?.request || null;
					} catch (error) {
						throw mapBracketStorageError(error, 'detail lookup');
					}
				}
				if (
					storedRequest
					&& (storedRequest.origin !== order.origin || storedRequest.setupType !== order.setupType)
				) {
					throw new BinanceOrderRequestError('Bracket idempotency key was reused with different provenance', 'BINANCE_ORDER_CONFLICT', 409);
				}
				if (!storedRequest) {
					throw new BinanceOrderRequestError('Bracket provenance cannot be verified for this legacy reservation', 'BINANCE_ORDER_CONFLICT', 409);
				}
				replayOptions = {
					identity: legacyIdentity,
					request: storedRequest,
					resultOrder: {
						...order,
						origin: storedRequest?.origin,
						alertId: storedRequest?.alertId,
						setupType: storedRequest?.setupType,
					},
				};
			}
			if (existingReservation.state !== 'ABORTED_BEFORE_SUBMIT') {
				return reconcileExistingReservation(existingReservation, replayOptions);
			}
		}
	}

	if (order.timeInForce !== 'GTC') {
		throw new BinanceOrderRequestError('BRACKET_LIMIT requires GTC timeInForce to keep its entry and protective stop active');
	}

	if (!config.allowedSymbols.includes(order.symbol)) {
		throw new BinanceOrderRequestError('symbol is not allowed for Binance trading');
	}

	let exchangeInfo;
	let symbolInfo;
	try {
		exchangeInfo = await resolveClient().getExchangeInfo({ symbol: order.symbol });
		symbolInfo = getSymbolInfo(exchangeInfo, order.symbol);
	} catch {
		throw new BinanceOrderServiceError('Binance symbol validation failed', 'BINANCE_VALIDATION_FAILED');
	}
	if (!symbolInfo || symbolInfo.status !== 'TRADING' || symbolInfo.isSpotTradingAllowed === false) {
		throw new BinanceOrderRequestError('symbol is not available for Spot trading');
	}
	const requiredOrderTypes = ['LIMIT', 'LIMIT_MAKER', 'STOP_LOSS_LIMIT'];
	if (!Array.isArray(symbolInfo.orderTypes) || requiredOrderTypes.some((type) => !symbolInfo.orderTypes.includes(type))) {
		throw new BinanceOrderRequestError('order-list types are not supported for this symbol');
	}

	const filters = getFilters(symbolInfo, exchangeInfo);
	const quantityFilter = filters.get('LOT_SIZE');
	const priceFilter = filters.get('PRICE_FILTER');
	if (!quantityFilter) throw new BinanceOrderRequestError('Binance quantity filters are unavailable for this symbol');
	if (!priceFilter) throw new BinanceOrderRequestError('Binance price filters are unavailable for this symbol');
	if (!filters.has('NOTIONAL') && !filters.has('MIN_NOTIONAL')) {
		throw new BinanceOrderRequestError('Binance notional filters are unavailable for this symbol');
	}
	validateFilterRange(order.quantity, quantityFilter, 'quantity', 'lot-size');
	for (const value of [
		order.price,
		order.stopPrice,
		order.stopLimitPrice,
		order.takeProfitPrice,
	]) {
		validatePriceRange(value, priceFilter);
		validateNotional(multiplyDecimals(order.quantity, value), filters, config.maxNotional, false);
	}

	const useOpoco = config.environment === 'demo' && order.side === 'BUY';
	if (useOpoco && (!symbolInfo.opoAllowed || !symbolInfo.otoAllowed || !symbolInfo.ocoAllowed)) {
		throw new BinanceOrderRequestError('net-funded OPOCO brackets are not supported for this Spot Demo symbol');
	}
	const orderListParams = buildBracketOrderListParams(order, identity, useOpoco);
	const testOrders = [
		{
			type: 'LIMIT',
			symbol: order.symbol,
			side: order.side,
			quantity: order.quantity,
			price: order.price,
			timeInForce: order.timeInForce,
		},
		{
			type: order.side === 'BUY' ? 'LIMIT_MAKER' : 'TAKE_PROFIT_LIMIT',
			symbol: order.symbol,
			side: order.side === 'BUY' ? 'SELL' : 'BUY',
			quantity: order.quantity,
			price: order.takeProfitPrice,
			...(order.side === 'SELL' ? {
				stopPrice: order.takeProfitPrice,
				timeInForce: order.timeInForce,
			} : {}),
		},
		{
			type: 'STOP_LOSS_LIMIT',
			symbol: order.symbol,
			side: order.side === 'BUY' ? 'SELL' : 'BUY',
			quantity: order.quantity,
			price: order.stopLimitPrice,
			stopPrice: order.stopPrice,
			timeInForce: order.timeInForce,
		},
	];
	// OPOCO exits use the actual, locked entry proceeds. Binance evaluates their
	// quantity and filters at activation, when those proceeds are known.
	for (const testOrder of useOpoco ? testOrders.slice(0, 1) : testOrders) {
		await validateOrderTestFilters(resolveClient(), testOrder, buildOrderParams(testOrder), filters, ensureTradingControlOpen);
	}
	if (order.dryRun) {
		return {
			success: true,
			dryRun: true,
			environment: config.environment,
			orderList: orderListParams,
		};
	}

	await ensureTradingControlOpen();
	let reservation;
	try {
		reservation = await storage.reserve({
			idempotencyKey: requestIdempotencyKey,
			requestFingerprint: identity.requestFingerprint,
			listClientOrderId: identity.listClientOrderId,
			symbol: order.symbol,
			environment: config.environment,
		});
	} catch (error) {
		throw mapBracketStorageError(error, 'reservation');
	}

	if (reservation.outcome === 'existing') {
		return reconcileExistingReservation(reservation);
	}

	try {
		await ensureTradingControlOpen();
	} catch (error) {
		try {
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'ABORTED_BEFORE_SUBMIT' });
		} catch {
			throw new BinanceOrderServiceError(
				'Bracket submission was blocked before Binance was called, but retry state could not be saved; reconcile before reusing this key',
				'BINANCE_ORDER_STATUS_UNKNOWN',
				503,
			);
		}
		throw error;
	}
	try {
		const client = resolveClient();
		// The pinned SDK has no OPOCO helper. Use its signed transport on the
		// same Demo client, with the existing reservation and reconciliation.
		const response = useOpoco
			? await client.postPrivate('api/v3/orderList/opoco', orderListParams)
			: await client.submitNewOrderListOTOCO(orderListParams);
		if (!response || response.symbol !== order.symbol || response.listClientOrderId !== identity.listClientOrderId) {
			try {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' });
			} catch {
				// Keep the original reservation locked.
			}
			throw new BinanceOrderServiceError(
				'Binance returned an incomplete bracket response; reconcile before retrying',
				'BINANCE_ORDER_STATUS_UNKNOWN',
				503,
			);
		}
		const responseOptions = { client, config, bracketSide: order.side, symbolInfo };
		if (!useOpoco) await persistOrderList(await buildOrderListResponse(response, responseOptions), reservation);
		const reports = await hydrateOrderListReports(client, response, config.timeoutMs);
		const orderList = await buildOrderListResponse(reports, responseOptions);
		if (useOpoco) await persistOrderList(orderList, reservation);
		return makeBracketSuccessResult({ config, order, orderList, dryRun: false });
	} catch (error) {
		if (error instanceof BinanceOrderServiceError && error.code === 'BINANCE_ORDER_STATUS_UNKNOWN') throw error;
		if (isDefinitiveBinanceRejection(error)) {
			const rejection = classifyBinanceRejection(error);
			try {
				await storage.updateReservation({
					keyHash: reservation.keyHash,
					state: 'REJECTED',
					errorCode: 'BINANCE_ORDER_REJECTED',
					exchangeErrorCode: rejection.exchangeErrorCode,
					reasonCategory: rejection.reasonCategory,
				});
			} catch {
				// The reservation is still present, so replay remains fail-closed.
			}
			const reqError = new BinanceOrderRequestError('Binance rejected the bracket order list', 'BINANCE_ORDER_REJECTED', 400);
			attachBinanceRejectionDetails(reqError, error);
			throw reqError;
		}
		try {
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' });
		} catch {
			// Keep the original reservation locked.
		}
		throw new BinanceOrderServiceError(
			'Binance accepted or may have accepted the bracket order list; reconcile before retrying',
			'BINANCE_ORDER_STATUS_UNKNOWN',
			503,
		);
	}
}

function createBinanceOrderService({
	createClient = createBinanceClient,
	controlService = tradingControlService,
	bracketOrderStorageService = defaultBracketOrderStorageService,
} = {}) {
	let balancesCache = {
		timestamp: 0,
		environment: null,
		rawBalances: null,
	};

	function formatStatus(config, controlStatus = {}) {
		const paused = Boolean(config.enabled && controlStatus.paused);
		const unavailable = Boolean(config.enabled && controlStatus.unavailable && !controlStatus.inactive);
		const blocked = Boolean(
			config.enabled && (
				paused
				|| unavailable
				|| (typeof controlStatus.isBlocked === 'function' && controlStatus.isBlocked())
			),
		);
		let status = 'ready';
		if (!config.enabled) {
			status = 'disabled';
		} else if (!config.configured) {
			status = 'misconfigured';
		} else if (unavailable) {
			status = 'unavailable';
		} else if (paused || blocked) {
			status = 'paused';
		}
		return {
			enabled: config.enabled,
			configured: config.configured,
			ready: Boolean(config.enabled && config.configured && !blocked),
			status,
			environment: config.environment,
			allowedSymbols: config.allowedSymbols,
			supportedOrderTypes: [...SUPPORTED_SPOT_ORDER_TYPES],
			maxNotionalConfigured: Number.isFinite(config.maxNotional) && config.maxNotional > 0,
			paused,
			pausedBy: controlStatus.pausedBy || null,
			pausedAt: controlStatus.pausedAt || null,
			pausedReason: controlStatus.pausedReason || null,
			lastChangedAt: controlStatus.lastChangedAt || null,
			lastChangedBy: controlStatus.lastChangedBy || null,
			lastAction: controlStatus.lastAction || null,
			controlStorage: controlStatus.storage || 'memory',
			unavailable,
			blocked,
			ambiguousCount: (() => {
				try {
					const { getAmbiguousCount } = require('./AutoTradeReservationService');
					return typeof getAmbiguousCount === 'function' ? getAmbiguousCount() : 0;
				} catch {
					return 0;
				}
			})(),
			ambiguousReservationsCount: (() => {
				try {
					const { getAmbiguousCount } = require('./AutoTradeReservationService');
					return typeof getAmbiguousCount === 'function' ? getAmbiguousCount() : 0;
				} catch {
					return 0;
				}
			})(),
		};
	}

	const service = {
		getStatus() {
			const config = getConfig();
			const syncControlStatus = typeof controlService.getStatus === 'function'
				? controlService.getStatus()
				: { paused: false, unavailable: false, storage: 'memory' };
			const statusObj = formatStatus(config, syncControlStatus);
			if (typeof controlService.getPauseState === 'function') {
				Object.defineProperty(statusObj, 'then', {
					enumerable: false,
					configurable: true,
					value(onFulfilled, onRejected) {
						return Promise.resolve(controlService.getPauseState())
							.then((freshControlStatus) => formatStatus(getConfig(), freshControlStatus))
							.then(onFulfilled, onRejected);
					},
				});
			}
			return statusObj;
		},

		async getPauseState() {
			if (typeof controlService.getPauseState !== 'function') {
				return { paused: false, inactive: true, storage: 'memory' };
			}
			return controlService.getPauseState();
		},

		async getOrders(query = {}) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const {
				symbol,
				orderId,
				origClientOrderId,
				orderListId,
				listClientOrderId,
				limit,
				observation,
			} = normalizeOrderQuery(query);

			if (!config.allowedSymbols.includes(symbol)) {
				throw new BinanceOrderRequestError('symbol is not allowed for Binance trading');
			}

			let client;
			try {
				client = createClient(config);
			} catch (error) {
				throw new BinanceOrderServiceError('Binance client could not be initialized', 'BINANCE_CLIENT_UNAVAILABLE', 503);
			}

			if (orderListId !== undefined || listClientOrderId !== undefined) {
				if (typeof client.getOCO !== 'function') {
					throw new BinanceOrderServiceError('Binance order-list query method is unavailable', 'BINANCE_CLIENT_UNAVAILABLE', 503);
				}
				let orderList;
				try {
					orderList = await withTimeout(client.getOCO({
						...(orderListId !== undefined ? { orderListId } : {}),
						...(listClientOrderId !== undefined ? { origClientOrderId: listClientOrderId } : {}),
					}), config.timeoutMs);
				} catch (error) {
					if (isOrderNotFoundError(error)) {
						throw new BinanceOrderRequestError('Binance order list not found', 'ORDER_LIST_NOT_FOUND', 404);
					}
					if (error instanceof BinanceOrderServiceError || error instanceof BinanceOrderRequestError) throw error;
					if (isDefinitiveBinanceRejection(error)) {
						throw new BinanceOrderRequestError('Binance rejected the order-list query', 'BINANCE_REQUEST_REJECTED', 400);
					}
					throw new BinanceOrderServiceError('Binance order-list query failed', 'BINANCE_QUERY_FAILED', 502);
				}
				if (orderList && orderList.symbol && orderList.symbol !== symbol) {
					throw new BinanceOrderRequestError('Binance order list not found', 'ORDER_LIST_NOT_FOUND', 404);
				}
				orderList = await hydrateOrderListReports(client, orderList, config.timeoutMs);
				const sanitizedOrderList = await buildOrderListResponse(orderList || {}, { client, config });
				if (observation) {
					// No-write diagnostic read (issue #1622): return the exchange
					// evidence only. Bracket storage is neither written nor read,
					// so no persisted origin/alert/setup provenance is invented.
					return {
						success: true,
						environment: config.environment,
						mode: 'observation',
						reconciled: false,
						persisted: false,
						orderList: sanitizedOrderList,
					};
				}
				let persistedRecord = null;
				try {
					persistedRecord = await bracketOrderStorageService.recordOrderList({
						environment: config.environment,
						symbol,
						orderList: sanitizedOrderList,
					});
				} catch (error) {
					console.warn('[BinanceOrderService] bracket order-list detail refresh failed:', error?.message || error);
				}
				let storedRequest = persistedRecord?.request || null;
				if (!storedRequest && typeof bracketOrderStorageService.getBracketOrder === 'function') {
					try {
						const storedDetail = await bracketOrderStorageService.getBracketOrder({
							environment: config.environment,
							listClientOrderId: sanitizedOrderList.listClientOrderId,
						});
						storedRequest = storedDetail?.request || null;
					} catch {
						storedRequest = null;
					}
				}
				return {
					success: true,
					environment: config.environment,
					orderList: sanitizedOrderList,
					...(storedRequest?.origin ? { origin: storedRequest.origin } : {}),
					...(storedRequest?.alertId ? { alertId: storedRequest.alertId } : {}),
					...(storedRequest?.setupType ? { setupType: storedRequest.setupType } : {}),
				};
			}

			if (orderId !== undefined || origClientOrderId !== undefined) {
				const params = {
					symbol,
					...(orderId !== undefined ? { orderId } : {}),
					...(origClientOrderId !== undefined ? { origClientOrderId } : {}),
				};
				try {
					const order = await client.getOrder(params);
					return {
						success: true,
						environment: config.environment,
						...(observation ? { mode: 'observation', reconciled: false, persisted: false } : {}),
						order: sanitizeOrderResponse(order || {}),
					};
				} catch (error) {
					if (isOrderNotFoundError(error)) {
						throw new BinanceOrderRequestError('Binance order not found', 'ORDER_NOT_FOUND', 404);
					}
					if (isDefinitiveBinanceRejection(error)) {
						throw new BinanceOrderRequestError('Binance rejected the request', 'BINANCE_REQUEST_REJECTED', 400);
					}
					throw new BinanceOrderServiceError('Binance order query failed', 'BINANCE_QUERY_FAILED', 502);
				}
			}

			try {
				const orders = await client.allOrders({ symbol, limit });
				const sanitizedOrders = Array.isArray(orders) ? orders.map(sanitizeOrderResponse) : [];
				return {
					success: true,
					environment: config.environment,
					...(observation ? { mode: 'observation', reconciled: false, persisted: false } : {}),
					orders: sanitizedOrders,
					count: sanitizedOrders.length,
				};
			} catch (error) {
				if (isDefinitiveBinanceRejection(error)) {
					throw new BinanceOrderRequestError('Binance rejected the request', 'BINANCE_REQUEST_REJECTED', 400);
				}
				throw new BinanceOrderServiceError('Binance order query failed', 'BINANCE_QUERY_FAILED', 502);
			}
		},

		async getOpenOrders(query = {}, { signal, deadlineAt } = {}) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			let targetSymbol = null;
			if (query.symbol !== undefined && query.symbol !== null) {
				if (typeof query.symbol !== 'string') {
					throw new BinanceOrderRequestError('symbol must be a Binance Spot symbol such as BTCUSDT');
				}
				const normalized = query.symbol.trim().toUpperCase();
				if (!/^[A-Z0-9]{5,20}$/.test(normalized)) {
					throw new BinanceOrderRequestError('symbol must be a Binance Spot symbol such as BTCUSDT');
				}
				if (!config.allowedSymbols.includes(normalized)) {
					throw new BinanceOrderRequestError('symbol is not allowed for Binance trading');
				}
				targetSymbol = normalized;
			}

			let client;
			try {
				client = createClient(config);
			} catch {
				throw new BinanceOrderServiceError('Binance client could not be initialized', 'BINANCE_CLIENT_UNAVAILABLE', 503);
			}
			if (!client || typeof client.getOpenOrders !== 'function') {
				throw new BinanceOrderServiceError(
					'Binance open orders query method is unavailable',
					'BINANCE_CLIENT_UNAVAILABLE',
					503,
				);
			}

			const symbolsQueried = targetSymbol ? [targetSymbol] : [...config.allowedSymbols];

			if (targetSymbol) {
				let rawOrders;
				try {
					rawOrders = await withTimeout(client.getOpenOrders({ symbol: targetSymbol }), config.timeoutMs);
				} catch (error) {
					if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) throw error;
					if (isDefinitiveBinanceRejection(error)) {
						throw new BinanceOrderRequestError(
							'Binance rejected the open orders query',
							'BINANCE_REQUEST_REJECTED',
							400,
						);
					}
					throw new BinanceOrderServiceError('Binance open orders query failed', 'BINANCE_QUERY_FAILED', 502);
				}
				const orders = Array.isArray(rawOrders) ? rawOrders.filter(isPlainObject).map(sanitizeOrderResponse) : [];
				return {
					success: true,
					environment: config.environment,
					orders,
					count: orders.length,
					symbolsQueried,
					errors: [],
				};
			}

			const perSymbolResults = new Array(symbolsQueried.length);
			const concurrency = Math.min(OPEN_ORDERS_MAX_CONCURRENCY, symbolsQueried.length);
			let nextIndex = 0;

			async function worker() {
				while (nextIndex < symbolsQueried.length && !signal?.aborted && (!deadlineAt || Date.now() < deadlineAt)) {
					const currentIndex = nextIndex;
					nextIndex += 1;
					const sym = symbolsQueried[currentIndex];
					try {
						const timeoutMs = deadlineAt ? Math.max(1, Math.min(config.timeoutMs, deadlineAt - Date.now())) : config.timeoutMs;
						const rawOrders = await withTimeout(client.getOpenOrders({ symbol: sym }), timeoutMs);
						const sanitized = Array.isArray(rawOrders)
							? rawOrders.filter(isPlainObject).map(sanitizeOrderResponse)
							: [];
						perSymbolResults[currentIndex] = { orders: sanitized, error: null };
					} catch (error) {
						const isRejected = isDefinitiveBinanceRejection(error);
						const isTimeout = typeof error?.message === 'string' && error.message.startsWith('operation timed out after');
						perSymbolResults[currentIndex] = {
							orders: [],
							error: {
								symbol: sym,
								code: isRejected ? 'BINANCE_REQUEST_REJECTED' : 'BINANCE_QUERY_FAILED',
								error: isRejected
									? 'Binance rejected the open orders query'
									: isTimeout
										? 'Binance open orders query timed out'
										: 'Binance open orders query failed',
							},
						};
					}
				}
			}

			if (concurrency > 0) {
				await Promise.all(Array.from({ length: concurrency }, () => worker()));
			}

			const orders = perSymbolResults.flatMap((entry) => (entry ? entry.orders : []));
			const errors = perSymbolResults.map((entry) => (entry ? entry.error : null)).filter(Boolean);

			return {
				success: true,
				environment: config.environment,
				orders,
				count: orders.length,
				symbolsQueried,
				errors,
			};
		},

		async listActiveBrackets(query = {}) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}

			let targetEnvironment = config.environment;
			if (query.environment !== undefined && query.environment !== null) {
				if (typeof query.environment !== 'string') {
					throw new BinanceOrderRequestError('environment must be testnet, demo, or live', 'INVALID_REQUEST', 400);
				}
				const trimmedEnv = query.environment.trim().toLowerCase();
				if (!BRACKET_ENVIRONMENTS.has(trimmedEnv)) {
					throw new BinanceOrderRequestError('environment must be testnet, demo, or live', 'INVALID_REQUEST', 400);
				}
				targetEnvironment = trimmedEnv;
			}
			if (!BRACKET_ENVIRONMENTS.has(targetEnvironment)) {
				throw new BinanceOrderRequestError('environment must be testnet, demo, or live', 'INVALID_REQUEST', 400);
			}

			let targetSymbol = null;
			if (query.symbol !== undefined && query.symbol !== null) {
				if (typeof query.symbol !== 'string') {
					throw new BinanceOrderRequestError('symbol must be a Binance Spot symbol such as BTCUSDT', 'INVALID_REQUEST', 400);
				}
				const normalizedSymbol = query.symbol.trim().toUpperCase();
				if (!/^[A-Z0-9]{5,20}$/.test(normalizedSymbol)) {
					throw new BinanceOrderRequestError('symbol must be a Binance Spot symbol such as BTCUSDT', 'INVALID_REQUEST', 400);
				}
				targetSymbol = normalizedSymbol;
			}

			let limit = 20;
			if (query.limit !== undefined && query.limit !== null) {
				const rawLimit = typeof query.limit === 'number' ? String(query.limit) : String(query.limit).trim();
				if (!/^\d+$/.test(rawLimit)) {
					throw new BinanceOrderRequestError('limit must be an integer between 1 and 50', 'INVALID_REQUEST', 400);
				}
				const parsed = Number.parseInt(rawLimit, 10);
				if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
					throw new BinanceOrderRequestError('limit must be an integer between 1 and 50', 'INVALID_REQUEST', 400);
				}
				limit = parsed;
			}

			let cursor = null;
			if (query.cursor !== undefined && query.cursor !== null) {
				if (typeof query.cursor !== 'string') {
					throw new BinanceOrderRequestError('cursor must be a non-empty safe string', 'INVALID_REQUEST', 400);
				}
				const trimmedCursor = query.cursor.trim();
				if (!trimmedCursor || trimmedCursor.includes('..') || !/^[A-Za-z0-9._:-]{1,128}$/.test(trimmedCursor)) {
					throw new BinanceOrderRequestError('cursor must be a non-empty safe string', 'INVALID_REQUEST', 400);
				}
				const envPrefixMatch = /^(testnet|demo|live)_/i.exec(trimmedCursor);
				if (envPrefixMatch && envPrefixMatch[1].toLowerCase() !== targetEnvironment) {
					throw new BinanceOrderRequestError(
						'cursor does not belong to the requested environment',
						'INVALID_REQUEST',
						400,
					);
				}
				cursor = trimmedCursor;
			}

			if (!bracketOrderStorageService || typeof bracketOrderStorageService.listNonTerminalOrderLists !== 'function') {
				throw new BinanceOrderServiceError('Bracket order storage is unavailable', 'STORAGE_UNAVAILABLE', 503);
			}

			try {
				if (!targetSymbol) {
					const page = await bracketOrderStorageService.listNonTerminalOrderLists({
						environment: targetEnvironment,
						limit,
						afterId: cursor,
					});
					const rawOrders = Array.isArray(page?.orders) ? page.orders.slice(0, limit) : [];
					const brackets = rawOrders.map((item) => sanitizeBracketRecord(item, targetEnvironment));
					const nextCursor = page?.nextCursorId || null;
					return {
						success: true,
						environment: targetEnvironment,
						brackets,
						count: brackets.length,
						pagination: {
							limit,
							nextCursor,
							hasMore: Boolean(nextCursor),
							scanTruncated: false,
						},
					};
				}

				const matched = [];
				let nextAfterDoc = null;
				let nextAfterId = cursor;
				let lastPageNextCursorId = null;
				let scanTruncated = false;
				const seenCursors = new Set();
				const seenCursorDocs = new Set();
				if (cursor) seenCursors.add(cursor);

				for (let pageIndex = 0; pageIndex < BRACKET_LIST_MAX_SCAN_PAGES; pageIndex += 1) {
					const page = await bracketOrderStorageService.listNonTerminalOrderLists({
						environment: targetEnvironment,
						limit: 50,
						afterDoc: nextAfterDoc,
						afterId: nextAfterId,
					});
					const pageOrders = Array.isArray(page?.orders) ? page.orders : [];
					for (const item of pageOrders) {
						const itemSymbol = String(item?.symbol || item?.orderList?.symbol || item?.request?.symbol || '').trim().toUpperCase();
						if (itemSymbol === targetSymbol) {
							matched.push(item);
						}
					}
					const pageCursorDoc = page?.nextCursor || null;
					const pageCursorId = page?.nextCursorId || pageCursorDoc?.id || null;
					lastPageNextCursorId = pageCursorId;
					if (matched.length >= limit) break;
					if (!pageCursorDoc && !pageCursorId) break;
					const repeatedId = Boolean(pageCursorId && seenCursors.has(pageCursorId));
					const repeatedDoc = Boolean(pageCursorDoc && (pageCursorDoc === nextAfterDoc || seenCursorDocs.has(pageCursorDoc)));
					if (repeatedId || repeatedDoc) {
						lastPageNextCursorId = null;
						break;
					}
					if (pageIndex === BRACKET_LIST_MAX_SCAN_PAGES - 1) {
						scanTruncated = true;
						break;
					}
					if (pageCursorId) seenCursors.add(pageCursorId);
					if (pageCursorDoc) seenCursorDocs.add(pageCursorDoc);
					nextAfterDoc = pageCursorDoc;
					nextAfterId = pageCursorId;
				}

				const hasOverflow = matched.length > limit;
				const pageItems = matched.slice(0, limit);
				const brackets = pageItems.map((item) => sanitizeBracketRecord(item, targetEnvironment));
				const nextCursor = hasOverflow
					? (pageItems[pageItems.length - 1]?.id || lastPageNextCursorId || null)
					: ((matched.length === limit || scanTruncated) ? lastPageNextCursorId : null);

				return {
					success: true,
					environment: targetEnvironment,
					brackets,
					count: brackets.length,
					pagination: {
						limit,
						nextCursor,
						hasMore: Boolean(nextCursor),
						scanTruncated,
					},
				};
			} catch (error) {
				if (error instanceof BinanceOrderRequestError || error instanceof BinanceOrderServiceError) throw error;
				if (error instanceof BinanceBracketStorageError) {
					if (error.statusCode === 400 || error.code === 'INVALID_REQUEST') {
						throw new BinanceOrderRequestError(
							error.message || 'Invalid bracket query request',
							error.code || 'INVALID_REQUEST',
							400,
						);
					}
					throw new BinanceOrderServiceError(
						error.message || 'Bracket order storage is unavailable',
						'STORAGE_UNAVAILABLE',
						503,
					);
				}
				if (error?.code === 'STORAGE_UNAVAILABLE') {
					throw new BinanceOrderServiceError(
						'Bracket order storage is unavailable',
						'STORAGE_UNAVAILABLE',
						503,
					);
				}
				throw error;
			}
		},

		async cancelOrder(body = {}) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const { symbol, orderId, origClientOrderId } = normalizeCancelRequest(body);

			if (!config.allowedSymbols.includes(symbol)) {
				throw new BinanceOrderRequestError('symbol is not allowed for Binance trading');
			}

			let client;
			try {
				client = createClient(config);
			} catch (error) {
				throw new BinanceOrderServiceError(
					'Binance client could not be initialized',
					'BINANCE_CLIENT_UNAVAILABLE',
					503,
				);
			}

			const params = {
				symbol,
				...(orderId !== undefined ? { orderId } : {}),
				...(origClientOrderId !== undefined ? { origClientOrderId } : {}),
			};

			try {
				const response = await client.cancelOrder(params);
				return {
					success: true,
					environment: config.environment,
					cancelled: true,
					order: sanitizeOrderResponse(response || {}),
				};
			} catch (error) {
				if (isOrderNotFoundError(error) || isAlreadyTerminalOrderError(error)) {
					const reqError = new BinanceOrderRequestError('Binance order not found', 'ORDER_NOT_FOUND', 404);
					reqError.clientOrderId = origClientOrderId || null;
					throw reqError;
				}
				if (isDefinitiveBinanceRejection(error)) {
					const reqError = new BinanceOrderRequestError(
						'Binance rejected the cancel request',
						'BINANCE_REQUEST_REJECTED',
						400,
					);
					reqError.clientOrderId = origClientOrderId || null;
					throw reqError;
				}
				const svcError = new BinanceOrderServiceError(
					'Binance cancel request failed; the order may still be open, retry the status check before resubmitting',
					'BINANCE_QUERY_FAILED',
					502,
				);
				svcError.clientOrderId = origClientOrderId || null;
				throw svcError;
			}
		},

		async cancelOrderIfNew(body = {}) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const { symbol, orderId, origClientOrderId } = normalizeCancelRequest(body);

			if (!config.allowedSymbols.includes(symbol)) {
				throw new BinanceOrderRequestError('symbol is not allowed for Binance trading');
			}

			let client;
			try {
				client = createClient(config);
			} catch (error) {
				throw new BinanceOrderServiceError(
					'Binance client could not be initialized',
					'BINANCE_CLIENT_UNAVAILABLE',
					503,
				);
			}
			if (typeof client.cancelOrder !== 'function') {
				throw new BinanceOrderServiceError(
					'Binance client does not support order cancellation',
					'BINANCE_CLIENT_UNAVAILABLE',
					503,
				);
			}

			const params = {
				symbol,
				...(orderId !== undefined ? { orderId } : {}),
				...(origClientOrderId !== undefined ? { origClientOrderId } : {}),
				cancelRestrictions: 'ONLY_NEW',
			};

			try {
				const response = await withTimeout(client.cancelOrder(params), config.timeoutMs);
				return {
					success: true,
					environment: config.environment,
					cancelled: true,
					order: sanitizeOrderResponse(response || {}),
				};
			} catch (error) {
				const rawCode = Number(error?.code ?? error?.body?.code);
				const rawMessage = String(error?.message || error?.body?.msg || '');
				const isCancelRestrictionViolation = (
					rawCode === -2011
					&& /cancel\s*restrictions?|only_new|not\s+in\s+new\s+status/i.test(rawMessage)
				) || /cancel\s*restrictions?|only_new/i.test(rawMessage);
				if (isCancelRestrictionViolation) {
					const reqError = new BinanceOrderRequestError(
						'Binance order is no longer NEW and was not cancelled',
						'CANCEL_RESTRICTIONS_NOT_MET',
						409,
					);
					reqError.clientOrderId = origClientOrderId || null;
					throw reqError;
				}
				if (isOrderNotFoundError(error) || isAlreadyTerminalOrderError(error)) {
					const reqError = new BinanceOrderRequestError('Binance order not found', 'ORDER_NOT_FOUND', 404);
					reqError.clientOrderId = origClientOrderId || null;
					throw reqError;
				}
				if (isDefinitiveBinanceRejection(error)) {
					const reqError = new BinanceOrderRequestError(
						'Binance rejected the conditional cancel request',
						'BINANCE_REQUEST_REJECTED',
						400,
					);
					reqError.clientOrderId = origClientOrderId || null;
					throw reqError;
				}
				const svcError = new BinanceOrderServiceError(
					'Binance conditional cancel request failed; the order may still be open, retry the status check before resubmitting',
					'BINANCE_QUERY_FAILED',
					502,
				);
				svcError.clientOrderId = origClientOrderId || null;
				throw svcError;
			}
		},

		async placeOrder(body, { idempotencyKey } = {}) {
			const config = getConfig();
			if (!config.enabled) throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const order = normalizeRequest(body);
			if (order.alertId) {
				if (!AlertStorageService.isEnabled()) {
					throw new BinanceOrderRequestError('Alert storage is disabled', 'ALERT_LINK_UNAVAILABLE', 409);
				}
				const firestore = AlertStorageService.getFirestore();
				if (!firestore) {
					throw new BinanceOrderRequestError('Alert storage is unavailable', 'ALERT_LINK_UNAVAILABLE', 409);
				}
				let alertDoc;
				try {
					alertDoc = await AlertStorageService.getAlertById(order.alertId);
				} catch {
					throw new BinanceOrderRequestError('Alert storage is unavailable', 'ALERT_LINK_UNAVAILABLE', 409);
				}
				if (!alertDoc) {
					throw new BinanceOrderRequestError('Alert not found', 'ALERT_NOT_FOUND', 404);
				}
				if (!order.setupType && alertDoc.setupType) {
					order.setupType = String(alertDoc.setupType).trim().toLowerCase();
				}
			}

			const ensureTradingControlOpen = async () => {
				if (typeof controlService.getPauseState !== 'function') return;
				const pauseState = await controlService.getPauseState();
				if (pauseState && typeof pauseState.isBlocked === 'function' && pauseState.isBlocked()) {
					throw getTradingPausedError(pauseState);
				}
			};
			await ensureTradingControlOpen();
			const requestIdempotencyKey = hasValue(idempotencyKey)
				? idempotencyKey
				: [body.idempotencyKey, body.idempotency_key].find(hasValue);
			if (!order.dryRun && !order.clientOrderId && !requestIdempotencyKey) {
				throw new BinanceOrderRequestError(
					'Live orders require idempotencyKey or clientOrderId',
					'LIVE_ORDER_ID_REQUIRED',
				);
			}
			let client;
			const getClient = () => {
				if (!client) {
					try {
						client = createClient(config);
					} catch (error) {
						throw new BinanceOrderServiceError('Binance client could not be initialized', 'BINANCE_CLIENT_UNAVAILABLE', 503);
					}
				}
				return client;
			};
			if (order.type === 'BRACKET_LIMIT') {
				return placeBracketOrder({
					config,
					order,
					requestIdempotencyKey,
					client: getClient,
					storage: bracketOrderStorageService,
					ensureTradingControlOpen,
				});
			}

			client = getClient();

			const clientOrderId = order.clientOrderId
				|| (!order.dryRun ? deriveClientOrderId(requestIdempotencyKey, order) : undefined);
			if (!order.dryRun) {
				const existingOrder = await reconcileOrder(client, order.symbol, clientOrderId);
				if (existingOrder) {
					if (!reconciledOrderMatchesRequest(order, existingOrder, clientOrderId, requestIdempotencyKey)) {
						throw new BinanceOrderRequestError(
							'Reconciled Binance order does not match the request',
							'BINANCE_ORDER_CONFLICT',
							409,
						);
					}
					const provenance = await resolveOrderProvenance({
						environment: config.environment,
						symbol: order.symbol,
						clientOrderId,
						binanceOrderId: existingOrder.orderId,
						origin: order.origin,
						alertId: order.alertId,
						setupType: order.setupType,
						ErrorClass: BinanceOrderRequestError,
					});
					return {
						success: true,
						dryRun: false,
						environment: config.environment,
						order: sanitizeOrderResponse(existingOrder),
						origin: provenance.origin,
						alertId: provenance.alertId,
						setupType: provenance.setupType,
					};
				}
			}

			if (!config.allowedSymbols.includes(order.symbol)) {
				throw new BinanceOrderRequestError('symbol is not allowed for Binance trading');
			}

			let symbolInfo;
			let exchangeInfo;
			try {
				exchangeInfo = await client.getExchangeInfo({ symbol: order.symbol });
				symbolInfo = getSymbolInfo(exchangeInfo, order.symbol);
			} catch (error) {
				throw new BinanceOrderServiceError('Binance symbol validation failed', 'BINANCE_VALIDATION_FAILED');
			}

			if (!symbolInfo || symbolInfo.status !== 'TRADING' || symbolInfo.isSpotTradingAllowed === false) {
				throw new BinanceOrderRequestError('symbol is not available for Spot trading');
			}
			if (!Array.isArray(symbolInfo.orderTypes) || !symbolInfo.orderTypes.includes(order.type)) {
				throw new BinanceOrderRequestError('order type is not supported for this symbol');
			}
			if (order.quoteOrderQty !== undefined && symbolInfo.quoteOrderQtyMarketAllowed === false) {
				throw new BinanceOrderRequestError('quoteOrderQty is not supported for this symbol');
			}

			const filters = getFilters(symbolInfo, exchangeInfo);
			const quantityFilter = filters.get(MARKET_EXECUTION_ORDER_TYPES.has(order.type) ? 'MARKET_LOT_SIZE' : 'LOT_SIZE') || filters.get('LOT_SIZE');
			const priceFilter = filters.get('PRICE_FILTER');
			const notionalFilter = filters.get('NOTIONAL') || filters.get('MIN_NOTIONAL');
			if (order.quantity !== undefined && !quantityFilter) {
				throw new BinanceOrderRequestError('Binance quantity filters are unavailable for this symbol');
			}
			if ((order.price !== undefined || order.stopPrice !== undefined) && !priceFilter) {
				throw new BinanceOrderRequestError('Binance price filters are unavailable for this symbol');
			}
			if (!notionalFilter) {
				throw new BinanceOrderRequestError('Binance notional filters are unavailable for this symbol');
			}
			validateTrailingDelta(order, filters);
			if (order.quantity !== undefined) validateFilterRange(order.quantity, quantityFilter, 'quantity', 'lot-size');
			if (order.price !== undefined) validatePriceRange(order.price, priceFilter);
			if (order.stopPrice !== undefined) validatePriceRange(order.stopPrice, priceFilter);

			let notional;
			let boundedOrder = order;
			if (order.quoteOrderQty !== undefined) {
				notional = decimalParts(order.quoteOrderQty);
			} else if (LIMIT_ORDER_TYPES.has(order.type)) {
				notional = multiplyDecimals(order.quantity, order.price);
			} else {
				try {
					const averagePrice = await client.getAvgPrice({ symbol: order.symbol });
					const price = averagePrice && averagePrice.price;
					if (!price || !decimalParts(price)) throw new Error('invalid average price');
					let exposurePrice = price;
					if (order.side === 'BUY' && CONTINGENT_ORDER_TYPES.has(order.type)) {
						if (order.stopPrice === undefined) {
							throw new BinanceOrderRequestError('contingent market BUY orders require stopPrice to enforce the configured notional maximum');
						}
						if (compareDecimals(order.stopPrice, exposurePrice) > 0) exposurePrice = order.stopPrice;
					}
					notional = multiplyDecimals(order.quantity, exposurePrice);

					boundedOrder = deriveBoundedMarketBuy(order, config.maxNotional, price, symbolInfo, filters);
					if (boundedOrder.quoteOrderQty !== undefined) {
						// The converted order must respect the symbol's quote-order support.
						if (symbolInfo.quoteOrderQtyMarketAllowed === false) {
							throw new BinanceOrderRequestError('quoteOrderQty is not supported for this symbol');
						}
						notional = decimalParts(boundedOrder.quoteOrderQty);
					}
				} catch (error) {
					if (error instanceof BinanceOrderRequestError) throw error;
					throw new BinanceOrderServiceError('Binance market price validation failed', 'BINANCE_VALIDATION_FAILED');
				}
			}
			validateNotional(notional, filters, config.maxNotional, MARKET_EXECUTION_ORDER_TYPES.has(order.type));

			const orderParams = buildOrderParams({ ...boundedOrder, clientOrderId });
			if (order.dryRun) {
				await validateOrderTestFilters(client, boundedOrder, orderParams, filters, ensureTradingControlOpen);
				const result = {
					success: true,
					dryRun: true,
					environment: config.environment,
					order: orderParams,
				};
				if (order.origin !== undefined) result.origin = order.origin;
				if (order.alertId !== undefined) result.alertId = order.alertId;
				if (order.setupType !== undefined) result.setupType = order.setupType;
				return result;
			}

			await validateOrderTestFilters(client, boundedOrder, orderParams, filters, ensureTradingControlOpen);
			await ensureTradingControlOpen();
			await bindOrderProvenance({
				environment: config.environment,
				symbol: order.symbol,
				clientOrderId,
				origin: order.origin,
				alertId: order.alertId,
				setupType: order.setupType,
			});
			try {
				const response = await client.submitNewOrder(orderParams);
				if (response?.orderId) {
					bindOrderProvenance({
						environment: config.environment,
						symbol: order.symbol,
						clientOrderId,
						binanceOrderId: response.orderId,
						origin: order.origin,
						alertId: order.alertId,
						setupType: order.setupType,
					}).catch(() => {});
				}
				const result = {
					success: true,
					dryRun: false,
					environment: config.environment,
					order: sanitizeOrderResponse(response || {}),
				};
				if (order.origin !== undefined) result.origin = order.origin;
				if (order.alertId !== undefined) result.alertId = order.alertId;
				if (order.setupType !== undefined) result.setupType = order.setupType;
				return result;
			} catch (error) {
				if (isDefinitiveBinanceRejection(error)) {
					const reqError = new BinanceOrderRequestError('Binance rejected the order', 'BINANCE_ORDER_REJECTED');
					if (clientOrderId) reqError.clientOrderId = clientOrderId;
					attachBinanceRejectionDetails(reqError, error);
					throw reqError;
				}
				const svcError = new BinanceOrderServiceError(
					'Binance accepted or may have accepted the order, but its final status is unknown; do not resubmit with a new idempotency key',
					'BINANCE_ORDER_STATUS_UNKNOWN',
					503,
				);
				if (clientOrderId) svcError.clientOrderId = clientOrderId;
				throw svcError;
			}
		},

		async previewOrder(body) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const order = normalizePreviewRequest(body);

			if (!config.allowedSymbols.includes(order.symbol)) {
				throw new BinanceOrderRequestError('symbol is not allowed for Binance trading');
			}

			let client;
			try {
				client = createClient(config);
			} catch (error) {
				throw new BinanceOrderServiceError('Binance client could not be initialized', 'BINANCE_CLIENT_UNAVAILABLE', 503);
			}

			let exchangeInfo;
			let symbolInfo;
			try {
				exchangeInfo = await client.getExchangeInfo({ symbol: order.symbol });
				symbolInfo = getSymbolInfo(exchangeInfo, order.symbol);
			} catch (error) {
				throw new BinanceOrderServiceError('Binance symbol validation failed', 'BINANCE_VALIDATION_FAILED');
			}

			if (!symbolInfo || symbolInfo.status !== 'TRADING' || symbolInfo.isSpotTradingAllowed === false) {
				throw new BinanceOrderRequestError('symbol is not available for Spot trading');
			}
			if (!Array.isArray(symbolInfo.orderTypes) || !symbolInfo.orderTypes.includes(order.type)) {
				throw new BinanceOrderRequestError('order type is not supported for this symbol');
			}

			const filters = getFilters(symbolInfo, exchangeInfo);
			const quantityFilter = filters.get(order.type === 'MARKET' ? 'MARKET_LOT_SIZE' : 'LOT_SIZE') || filters.get('LOT_SIZE');
			const priceFilter = filters.get('PRICE_FILTER');
			const notionalFilter = filters.get('NOTIONAL') || filters.get('MIN_NOTIONAL');

			const lotSizeOk = !order.quantity || !quantityFilter
				|| (compareDecimals(order.quantity, quantityFilter.minQty || '0') >= 0
					&& (!quantityFilter.maxQty || Number(quantityFilter.maxQty) <= 0 || compareDecimals(order.quantity, quantityFilter.maxQty) <= 0)
					&& (!quantityFilter.stepSize || Number(quantityFilter.stepSize) <= 0 || isDecimalMultiple(order.quantity, quantityFilter.stepSize)));
			const priceFilterOk = !order.price || !priceFilter
				|| ((!priceFilter.minPrice || Number(priceFilter.minPrice) <= 0 || compareDecimals(order.price, priceFilter.minPrice) >= 0)
					&& (!priceFilter.maxPrice || Number(priceFilter.maxPrice) <= 0 || compareDecimals(order.price, priceFilter.maxPrice) <= 0)
					&& (!priceFilter.tickSize || Number(priceFilter.tickSize) <= 0 || isDecimalMultiple(order.price, priceFilter.tickSize)));

			const adjustedQuantity = order.quantity && quantityFilter?.stepSize && Number(quantityFilter.stepSize) > 0
				? roundDownToStep(order.quantity, quantityFilter.stepSize)
				: order.quantity;

			if (lotSizeOk === false && order.quantity !== undefined) {
				throw new BinanceOrderRequestError(
					`quantity does not match Binance lot-size step; suggested adjustedQuantity: ${adjustedQuantity}`,
					'INVALID_ORDER_REQUEST',
					400,
				);
			}

			const baseConstraints = {
				lotSize: quantityFilter ? {
					minQty: quantityFilter.minQty,
					maxQty: quantityFilter.maxQty,
					stepSize: quantityFilter.stepSize,
				} : null,
				priceFilter: priceFilter ? {
					minPrice: priceFilter.minPrice,
					maxPrice: priceFilter.maxPrice,
					tickSize: priceFilter.tickSize,
				} : null,
				notional: notionalFilter ? {
					minNotional: notionalFilter.minNotional,
					maxNotional: notionalFilter.maxNotional,
					applyMinToMarket: notionalFilter.applyMinToMarket,
					applyMaxToMarket: notionalFilter.applyMaxToMarket,
				} : null,
			};

			let effectivePrice = null;
			let priceSource = 'none';
			let marketPriceError = null;
			if (order.type === 'LIMIT') {
				effectivePrice = order.price;
				priceSource = 'limitPrice';
			} else if (order.quoteOrderQty !== undefined) {
				effectivePrice = null;
				priceSource = 'quoteOrderQty';
			} else {
				try {
					const averagePrice = await client.getAvgPrice({ symbol: order.symbol });
					const price = averagePrice && averagePrice.price;
					if (price && decimalParts(price)) {
						effectivePrice = String(price);
						priceSource = 'avgPrice';
					} else {
						marketPriceError = 'Binance average price response was empty';
					}
				} catch (error) {
					marketPriceError = error instanceof Error ? error.message : 'avg price unavailable';
				}
			}

			let notionalParts = null;
			let adjustedNotional = null;
			if (order.quoteOrderQty !== undefined) {
				notionalParts = decimalParts(order.quoteOrderQty);
			} else if (effectivePrice && adjustedQuantity) {
				notionalParts = multiplyDecimals(adjustedQuantity, effectivePrice);
			} else if (effectivePrice && order.quantity) {
				notionalParts = multiplyDecimals(order.quantity, effectivePrice);
			}
			if (notionalParts) adjustedNotional = formatDecimalParts(notionalParts);

			let minNotionalOk = true;
			let minNotionalExceededReason = null;
			if (notionalParts && notionalFilter?.minNotional) {
				const minAppliesToMarket = order.type !== 'MARKET' || (notionalFilter.applyMinToMarket !== false);
				if (minAppliesToMarket) {
					minNotionalOk = compareDecimalParts(notionalParts, decimalParts(notionalFilter.minNotional)) >= 0;
					if (!minNotionalOk) minNotionalExceededReason = 'below Binance minimum';
				}
			}

			let maxNotionalOk = true;
			let maxNotionalExceededReason = null;
			if (notionalParts) {
				if (notionalFilter?.maxNotional
					&& Number(notionalFilter.maxNotional) > 0
					&& (order.type !== 'MARKET' || notionalFilter.applyMaxToMarket !== false)) {
					const exceedsBinanceMax = compareDecimalParts(notionalParts, decimalParts(notionalFilter.maxNotional)) > 0;
					if (exceedsBinanceMax) {
						maxNotionalOk = false;
						maxNotionalExceededReason = 'above Binance maximum';
					}
				}
				if (maxNotionalOk && Number.isFinite(config.maxNotional) && config.maxNotional > 0) {
					const exceedsConfigured = compareDecimalParts(notionalParts, decimalParts(config.maxNotional)) > 0;
					if (exceedsConfigured) {
						maxNotionalOk = false;
						maxNotionalExceededReason = 'above configured maximum';
					}
				}
			}

			if (notionalParts && Number.isFinite(config.maxNotional) && config.maxNotional > 0
				&& compareDecimalParts(notionalParts, decimalParts(config.maxNotional)) > 0) {
				throw new BinanceOrderRequestError(
					'order notional exceeds configured maximum',
					'MAX_NOTIONAL_EXCEEDED',
					403,
				);
			}

			const feeBps = readBps(symbolInfo, 'takerCommission', 'commissionTakerBps');
			const makerBps = readBps(symbolInfo, 'makerCommission', 'commissionMakerBps');
			const takerFeeBps = typeof feeBps === 'number' ? feeBps : PREVIEW_DEFAULT_TAKER_BPS;
			const makerFeeBps = typeof makerBps === 'number' ? makerBps : PREVIEW_DEFAULT_MAKER_BPS;
			const feeSide = order.type === 'LIMIT' ? makerFeeBps : takerFeeBps;
			const estimatedFeeQuote = notionalParts
				? formatDecimalParts(multiplyDecimals(formatDecimalParts(notionalParts), String(feeSide / 10000)))
				: null;

			let depthSnapshot = null;
			let depthError = null;
			if (order.type === 'MARKET' && order.side === 'BUY' && order.quantity && typeof client.depth === 'function') {
				try {
					const depthLimit = Math.max(5, Math.min(100, Math.ceil(Number(order.quantity) * 100) || 20));
					const depthResult = await withTimeout(
						client.depth({ symbol: order.symbol, limit: depthLimit }),
						PREVIEW_DEPTH_TIMEOUT_MS,
					);
					if (depthResult && Array.isArray(depthResult.asks)) {
						depthSnapshot = {
							asks: depthResult.asks,
							limit: depthResult.limit || depthLimit,
							fetchedAt: new Date().toISOString(),
						};
					}
				} catch (error) {
					depthError = error instanceof Error ? error.message : 'depth unavailable';
				}
			}

			let slippageEstimate = null;
			if (depthSnapshot) {
				const fill = calculateDepthFill(depthSnapshot.asks, order.quantity);
				if (fill) {
					const mid = effectivePrice || null;
					if (mid && fill.averagePrice) {
						const bps = computeSlippageBps(mid, fill.averagePrice, order.side);
						slippageEstimate = {
							worstPrice: fill.worstPrice,
							averagePrice: fill.averagePrice,
							filledBase: fill.filledBase,
							filledQuote: fill.filledQuote,
							fullyFilled: fill.fullyFilled,
							slippageBps: bps,
						};
					}
				}
			}

			let wouldExceedBudget = null;
			if (order.maxSlippageBps !== undefined) {
				if (!slippageEstimate || slippageEstimate.slippageBps === null) {
					wouldExceedBudget = null;
				} else {
					wouldExceedBudget = slippageEstimate.slippageBps > order.maxSlippageBps;
				}
			}

			const previewExpiresAt = new Date(Date.now() + PREVIEW_TTL_MS).toISOString();
			const previewFingerprint = crypto.createHash('sha256')
				.update(`cabros-binance-preview:${order.symbol}:${order.side}:${order.type}:${adjustedQuantity || ''}:${order.quoteOrderQty || ''}:${order.price || ''}:${order.timeInForce || ''}:${previewExpiresAt}`)
				.digest('hex')
				.slice(0, 24);

			const result = {
				success: true,
				preview: true,
				environment: config.environment,
				order: {
					symbol: order.symbol,
					side: order.side,
					type: order.type,
					quantity: adjustedQuantity,
					quoteOrderQty: order.quoteOrderQty,
					price: order.price,
					timeInForce: order.timeInForce,
					clientOrderId: order.clientOrderId,
				},
				adjustedQuantity,
				adjustedNotional,
				constraints: baseConstraints,
				flags: {
					lotSizeOk,
					priceFilterOk,
					minNotionalOk,
					maxNotionalOk,
					minNotionalExceededReason,
					maxNotionalExceededReason,
				},
				effectivePriceEstimate: effectivePrice,
				priceSource,
				marketPriceError,
				feeEstimate: {
					takerFeeBps,
					makerFeeBps,
					appliedFeeBps: feeSide,
					estimatedFeeQuote,
					label: 'estimate — not a Binance fill guarantee',
				},
				slippage: slippageEstimate ? {
					slippageBudgetBps: order.maxSlippageBps ?? null,
					wouldExceedBudget,
				} : null,
				depthSnapshot: depthSnapshot ? {
					limit: depthSnapshot.limit,
					fetchedAt: depthSnapshot.fetchedAt,
					available: true,
				} : (depthError ? { available: false, error: depthError } : { available: false }),
				expiresAt: previewExpiresAt,
				previewFingerprint,
			};

			return result;
		},

		async getBalances(query = {}) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const allowedAssetsList = deriveAllowedAssets(config.allowedSymbols);
			const allowedAssetsSet = new Set(allowedAssetsList);

			const targetAsset = query.asset && typeof query.asset === 'string' && query.asset.trim()
				? query.asset.trim().toUpperCase()
				: null;
			const targetSymbol = query.symbol && typeof query.symbol === 'string' && query.symbol.trim()
				? query.symbol.trim().toUpperCase()
				: null;

			if (targetAsset && !allowedAssetsSet.has(targetAsset)) {
				throw new BinanceOrderRequestError('asset is not allowed for Binance trading', 'INVALID_ORDER_REQUEST', 400);
			}

			if (targetSymbol && !config.allowedSymbols.includes(targetSymbol)) {
				throw new BinanceOrderRequestError('symbol is not allowed for Binance trading', 'INVALID_ORDER_REQUEST', 400);
			}

			const now = Date.now();
			const cacheTtlMs = parseBalanceCacheTtl(getRuntimeConfig().BINANCE_BALANCE_CACHE_MS);
			const forceRefresh = query.refresh === true || query.refresh === 'true';

			let rawBalances;
			let fromCache = false;

			if (!forceRefresh
				&& balancesCache.rawBalances
				&& balancesCache.environment === config.environment
				&& (now - balancesCache.timestamp) < cacheTtlMs) {
				rawBalances = balancesCache.rawBalances;
				fromCache = true;
			} else {
				let client;
				try {
					client = createClient(config);
				} catch (error) {
					throw new BinanceOrderServiceError('Binance client could not be initialized', 'BINANCE_CLIENT_UNAVAILABLE', 503);
				}

				if (typeof client.getAccountInformation !== 'function') {
					throw new BinanceOrderServiceError('Binance account information method unavailable', 'BINANCE_CLIENT_UNAVAILABLE', 503);
				}

				let accountInfo;
				try {
					accountInfo = await withTimeout(client.getAccountInformation(), config.timeoutMs);
				} catch (error) {
					if (isDefinitiveBinanceRejection(error)) {
						throw new BinanceOrderRequestError('Binance rejected the request', 'BINANCE_REQUEST_REJECTED', 400);
					}
					throw new BinanceOrderServiceError('Binance balance query failed', 'BINANCE_BALANCE_QUERY_FAILED', 502);
				}

				rawBalances = Array.isArray(accountInfo?.balances) ? accountInfo.balances : [];
				balancesCache = {
					timestamp: now,
					environment: config.environment,
					rawBalances,
				};
			}

			let filtered = rawBalances
				.filter((b) => b && typeof b.asset === 'string' && allowedAssetsSet.has(b.asset.toUpperCase()))
				.map((b) => ({
					asset: String(b.asset).toUpperCase(),
					free: String(b.free ?? '0'),
					locked: String(b.locked ?? '0'),
				}));

			const presentAssets = new Set(filtered.map((b) => b.asset));
			for (const asset of allowedAssetsList) {
				if (!presentAssets.has(asset)) {
					filtered.push({
						asset,
						free: '0.00000000',
						locked: '0.00000000',
					});
				}
			}

			filtered.sort((a, b) => a.asset.localeCompare(b.asset));

			if (targetAsset) {
				filtered = filtered.filter((b) => b.asset === targetAsset);
			} else if (targetSymbol) {
				const { baseAsset, quoteAsset } = deriveSymbolAssets(targetSymbol);
				filtered = filtered.filter((b) => b.asset === baseAsset || b.asset === quoteAsset);
			}

			return {
				success: true,
				environment: config.environment,
				balances: filtered,
				cached: fromCache,
			};
		},

		async getSellableQuantity(symbol, requestedQuantity, options = {}) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const normalizedSymbol = String(symbol || '').trim().toUpperCase();
			if (!config.allowedSymbols.includes(normalizedSymbol)) {
				throw new BinanceOrderRequestError(
					`symbol ${normalizedSymbol} is not allowed for Binance trading`,
					'INVALID_ORDER_REQUEST',
					400,
				);
			}

			const ensureTradingControlOpen = async () => {
				if (typeof controlService.getPauseState !== 'function') return;
				const pauseState = await controlService.getPauseState();
				if (pauseState && typeof pauseState.isBlocked === 'function' && pauseState.isBlocked()) {
					throw getTradingPausedError(pauseState);
				}
			};
			await ensureTradingControlOpen();

			let balances = options.balances;
			if (!balances) {
				const balanceRes = await this.getBalances({
					symbol: normalizedSymbol,
					...(options.refresh ? { refresh: true } : {}),
				});
				balances = balanceRes.balances;
			}

			let symbolInfo = options.symbolInfo;
			let filters = options.filters;
			if (!symbolInfo && !filters) {
				try {
					const client = createClient(config);
					const exchangeInfo = await client.getExchangeInfo({ symbol: normalizedSymbol });
					symbolInfo = getSymbolInfo(exchangeInfo, normalizedSymbol);
					if (symbolInfo) {
						filters = getFilters(symbolInfo, exchangeInfo);
					}
				} catch {
					// Fallback to suffix matching / basic lot size if exchangeInfo call fails
				}
			}

			let price = options.price;
			if (!price) {
				try {
					const client = createClient(config);
					const avg = await client.getAvgPrice({ symbol: normalizedSymbol });
					if (avg?.price) price = String(avg.price);
				} catch {
					// Ignore price fetch error if not available
				}
			}

			return sellableQuantity({
				...options,
				symbol: normalizedSymbol,
				requestedQuantity,
				balances,
				symbolInfo,
				filters,
				price,
			});
		},

		async cancelOpenProtectiveOrders(symbol) {
			const config = getConfig();
			if (!config.enabled) {
				throw new BinanceOrderRequestError('Binance trading is disabled', 'FEATURE_DISABLED', 403);
			}
			if (!config.configured) {
				throw new BinanceOrderRequestError(
					'Binance trading is enabled but not configured',
					'BINANCE_TRADING_UNAVAILABLE',
					503,
				);
			}

			const normalizedSymbol = String(symbol || '').trim().toUpperCase();
			if (!config.allowedSymbols.includes(normalizedSymbol)) {
				throw new BinanceOrderRequestError(
					`symbol ${normalizedSymbol} is not allowed for Binance trading`,
					'INVALID_ORDER_REQUEST',
					400,
				);
			}

			const ensureTradingControlOpen = async () => {
				if (typeof controlService.getPauseState !== 'function') return;
				const pauseState = await controlService.getPauseState();
				if (pauseState && typeof pauseState.isBlocked === 'function' && pauseState.isBlocked()) {
					throw getTradingPausedError(pauseState);
				}
			};
			await ensureTradingControlOpen();

			let client;
			try {
				client = createClient(config);
			} catch {
				throw new BinanceOrderServiceError('Binance client could not be initialized', 'BINANCE_CLIENT_UNAVAILABLE', 503);
			}

			if (typeof client.getOpenOrders !== 'function' || typeof client.cancelOrder !== 'function') {
				return { cancelled: 0, orders: [] };
			}

			let openOrders;
			try {
				openOrders = await withTimeout(client.getOpenOrders({ symbol: normalizedSymbol }), config.timeoutMs);
			} catch (error) {
				if (isDefinitiveBinanceRejection(error)) {
					throw new BinanceOrderRequestError('Binance rejected open orders query', 'BINANCE_REQUEST_REJECTED', 400);
				}
				throw new BinanceOrderServiceError('Binance open orders query failed', 'BINANCE_QUERY_FAILED', 502);
			}

			const PROTECTIVE_TYPES = new Set([
				'STOP_LOSS',
				'STOP_LOSS_LIMIT',
				'TAKE_PROFIT',
				'TAKE_PROFIT_LIMIT',
				'LIMIT_MAKER',
			]);
			const candidates = (Array.isArray(openOrders) ? openOrders : []).filter((order) => {
				if (!order || String(order.side || '').toUpperCase() !== 'SELL') return false;
				const type = String(order.type || '').toUpperCase();
				const listId = Number(order.orderListId);
				return PROTECTIVE_TYPES.has(type) || (Number.isFinite(listId) && listId > 0);
			});

			const cancelledOrders = [];
			for (const candidate of candidates) {
				await ensureTradingControlOpen();
				try {
					const response = await withTimeout(
						client.cancelOrder({ symbol: normalizedSymbol, orderId: candidate.orderId }),
						config.timeoutMs,
					);
					cancelledOrders.push(sanitizeOrderResponse(response || candidate));
				} catch (error) {
					if (isOrderNotFoundError(error) || isAlreadyTerminalOrderError(error)) {
						// OCO/OTOCO sibling legs are auto-cancelled by Binance when the first leg cancels.
						continue;
					}
					if (isDefinitiveBinanceRejection(error)) {
						throw new BinanceOrderRequestError('Binance rejected protective order cancel', 'BINANCE_REQUEST_REJECTED', 400);
					}
					throw new BinanceOrderServiceError('Binance protective order cancel failed', 'BINANCE_QUERY_FAILED', 502);
				}
			}

			if (cancelledOrders.length > 0) {
				balancesCache = { timestamp: 0, environment: null, rawBalances: null };
			}

			return {
				cancelled: cancelledOrders.length,
				orders: cancelledOrders,
			};
		},

		async getAveragePrice(symbol) {
			const config = getConfig();
			if (!config.enabled || !config.configured || !symbol) return null;
			const normalizedSymbol = String(symbol).trim().toUpperCase();
			if (!config.allowedSymbols.includes(normalizedSymbol)) return null;
			const client = createClient(config);
			const avg = await withTimeout(client.getAvgPrice({ symbol: normalizedSymbol }), config.timeoutMs);
			const price = avg && avg.price !== undefined && avg.price !== null ? String(avg.price).trim() : '';
			return price ? { symbol: normalizedSymbol, price } : null;
		},

		async getSymbolFilters(symbol) {
			const config = getConfig();
			if (!config.enabled || !config.configured || !symbol) return null;
			const normalizedSymbol = String(symbol).trim().toUpperCase();
			const client = createClient(config);
			const exchangeInfo = await withTimeout(client.getExchangeInfo({ symbol: normalizedSymbol }), config.timeoutMs);
			const symbolInfo = getSymbolInfo(exchangeInfo, normalizedSymbol);
			if (!symbolInfo) return null;
			const filters = getFilters(symbolInfo, exchangeInfo);
			const priceFilter = filters.get('PRICE_FILTER');
			const lotFilter = filters.get('LOT_SIZE');
			const marketLotFilter = filters.get('MARKET_LOT_SIZE');
			const notionalFilter = filters.get('NOTIONAL') || filters.get('MIN_NOTIONAL');
			return {
				tickSize: priceFilter?.tickSize || null,
				stepSize: lotFilter?.stepSize || marketLotFilter?.stepSize || null,
				minQty: lotFilter?.minQty || marketLotFilter?.minQty || null,
				maxQty: lotFilter?.maxQty || marketLotFilter?.maxQty || null,
				minNotional: notionalFilter?.minNotional || null,
			};
		},
	};

	service.sellableQuantity = service.getSellableQuantity.bind(service);
	return service;
}

const binanceOrderService = createBinanceOrderService();

module.exports = {
	BinanceOrderRequestError,
	BinanceOrderServiceError,
	TESTNET_BASE_URL,
	LIVE_BASE_URL,
	createBinanceOrderService,
	binanceOrderService,
	getConfig,
	deriveClientOrderId,
	hydrateOrderListReports,
	// Reused by the isolated sandbox futures adapter so decimal arithmetic has a
	// single implementation. Exporting these is additive and does not change any
	// Spot route or order behavior.
	decimalParts,
	compareDecimals,
	multiplyDecimals,
	formatDecimalParts,
	isDecimalMultiple,
	SUPPORTED_SPOT_ORDER_TYPES,
	sellableQuantity,
	roundDownToStep,
	deriveAllowedAssets,
	deriveSymbolAssets,
	classifyBinanceRejection,
	BINANCE_REJECTION_REASON_CATEGORIES,
	bracketOrderStorageService: defaultBracketOrderStorageService,
};
