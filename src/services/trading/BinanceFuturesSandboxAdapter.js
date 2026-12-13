'use strict';

// Isolated, sandbox-only Binance USDⓈ-M (USDT-M) futures adapter for protected
// shorts. It deliberately shares NOTHING with the Spot router: a separate
// credential, a fixed approved testnet host, a separate API namespace, a
// separate Firestore reservation collection and a separate status surface.
//
// Invariants (issue #1605):
//   * off by default; every signed action validates product, environment,
//     account/position mode, symbol, exposure and limits first;
//   * production endpoints, credential crossover and unknown exchange state
//     fail closed before any signed request;
//   * entries open a short from flat only, closes and protective stops are
//     ALWAYS reduce-only and scoped to the owned position (never reverse/grow);
//   * durable hash-only idempotency, reconciliation before retry, explicit
//     blocked/unprotected states after partial fills;
//   * no automation, no leverage > 1x, no hedge mode, no COIN-M.
//
// Alert delivery never imports this module, so an adapter failure is fail-open
// for notifications by construction.

const crypto = require('crypto');
const {
	decimalParts,
	compareDecimals,
	multiplyDecimals,
	formatDecimalParts,
} = require('./BinanceOrderService');
const AlertStorageService = require('../storage/AlertStorageService');
const {
	FuturesSandboxStorageError,
	createFuturesSandboxReservationService,
} = require('./FuturesSandboxReservationService');

const SANDBOX_BASE_URL = 'https://testnet.binancefuture.com';
const SANDBOX_HOST = 'testnet.binancefuture.com';
const PRODUCT = 'USDS_M_PERPETUAL';
const POSITION_MODE = 'one-way';
const MARGIN_TYPE = 'ISOLATED';
const MAX_LEVERAGE = 1;
const POSITION_SIDE = 'BOTH';
const DEFAULT_SYMBOL = 'BTCUSDT';
const ALLOWED_SYMBOLS = new Set(['BTCUSDT']);
const DEFAULT_MAX_NOTIONAL = 100;
const MAX_MAX_NOTIONAL = 100000;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 30000;
const DEFINITIVE_REJECTION_CODES = new Set([-1003, -1015, -1021, -1034, -1109, -1111, -1121, -2010, -2011, -2019]);
const ACTIONS = new Set(['open_short', 'close_short', 'protect']);
const TERMINAL_ORDER_STATUSES = new Set(['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED']);

class FuturesSandboxRequestError extends Error {
	constructor(message, code = 'INVALID_REQUEST', statusCode = 400) {
		super(message);
		this.name = 'FuturesSandboxRequestError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

class FuturesSandboxServiceError extends Error {
	constructor(message, code = 'FUTURES_SANDBOX_FAILED', statusCode = 503) {
		super(message);
		this.name = 'FuturesSandboxServiceError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

function requestError(message, code, statusCode) {
	return new FuturesSandboxRequestError(message, code, statusCode);
}

function serviceError(message, code, statusCode = 503) {
	return new FuturesSandboxServiceError(message, code, statusCode);
}

function hasValue(value) {
	return typeof value === 'string' && value.trim().length > 0;
}

function parsePositiveNumber(value, field, fallback) {
	if (value === undefined || value === null || String(value).trim() === '') {
		return fallback === undefined ? null : fallback;
	}
	const source = String(value).trim();
	if (!decimalParts(source)) return null;
	const parsed = Number(source);
	if (!Number.isFinite(parsed) || parsed <= 0) return null;
	return parsed;
}

function parseTimeout(value) {
	const parsed = Number.parseInt(value || `${DEFAULT_TIMEOUT_MS}`, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
	return Math.min(parsed, MAX_TIMEOUT_MS);
}

function normalizeHost(value) {
	try {
		return new URL(String(value).trim()).hostname.toLowerCase();
	} catch {
		return '';
	}
}

function getConfig() {
	const enabled = process.env.ENABLE_BINANCE_FUTURES_SANDBOX === 'true';
	const apiKey = hasValue(process.env.BINANCE_FUTURES_SANDBOX_API_KEY)
		? process.env.BINANCE_FUTURES_SANDBOX_API_KEY.trim() : '';
	const apiSecret = hasValue(process.env.BINANCE_FUTURES_SANDBOX_API_SECRET)
		? process.env.BINANCE_FUTURES_SANDBOX_API_SECRET.trim() : '';
	const spotKey = hasValue(process.env.BINANCE_API_KEY) ? process.env.BINANCE_API_KEY.trim() : '';
	const spotSecret = hasValue(process.env.BINANCE_API_SECRET) ? process.env.BINANCE_API_SECRET.trim() : '';
	const symbol = (process.env.BINANCE_FUTURES_SANDBOX_SYMBOL || DEFAULT_SYMBOL).trim().toUpperCase();
	const maxNotional = parsePositiveNumber(
		process.env.BINANCE_FUTURES_SANDBOX_MAX_NOTIONAL,
		'BINANCE_FUTURES_SANDBOX_MAX_NOTIONAL',
		DEFAULT_MAX_NOTIONAL,
	);
	const endpointOverride = hasValue(process.env.BINANCE_FUTURES_SANDBOX_BASE_URL)
		? process.env.BINANCE_FUTURES_SANDBOX_BASE_URL.trim() : '';

	const blockers = [];
	if (!apiKey || !apiSecret) blockers.push('FUTURES_SANDBOX_CREDENTIALS_MISSING');
	if ((spotKey && apiKey === spotKey) || (spotSecret && apiSecret === spotSecret)) {
		blockers.push('FUTURES_CREDENTIAL_CROSSOVER');
	}
	if (!ALLOWED_SYMBOLS.has(symbol)) blockers.push('FUTURES_SYMBOL_NOT_ALLOWED');
	if (!Number.isFinite(maxNotional) || maxNotional <= 0 || maxNotional > MAX_MAX_NOTIONAL) {
		blockers.push('FUTURES_LIMIT_INVALID');
	}
	if (endpointOverride && normalizeHost(endpointOverride) !== SANDBOX_HOST) {
		blockers.push('FUTURES_PRODUCTION_ENDPOINT_REJECTED');
	}

	return {
		enabled,
		configured: blockers.length === 0,
		blockers,
		apiKey,
		apiSecret,
		symbol,
		maxNotional,
		timeoutMs: parseTimeout(process.env.BINANCE_FUTURES_SANDBOX_TIMEOUT_MS),
		baseUrl: SANDBOX_BASE_URL,
		host: SANDBOX_HOST,
		product: PRODUCT,
		positionMode: POSITION_MODE,
		marginType: MARGIN_TYPE,
		leverage: MAX_LEVERAGE,
	};
}

function assertExecutionAllowed(config) {
	if (!config.enabled) {
		throw requestError('Sandbox futures adapter is disabled', 'FUTURES_SANDBOX_DISABLED', 403);
	}
	if (config.blockers.includes('FUTURES_PRODUCTION_ENDPOINT_REJECTED')) {
		throw serviceError('A non-sandbox futures endpoint was configured; refusing to submit', 'FUTURES_PRODUCTION_ENDPOINT_REJECTED');
	}
	if (config.blockers.includes('FUTURES_CREDENTIAL_CROSSOVER')) {
		throw serviceError('Sandbox futures credentials overlap the Spot pilot credentials', 'FUTURES_CREDENTIAL_CROSSOVER');
	}
	if (!config.configured) {
		throw serviceError('Sandbox futures adapter is enabled but not configured', 'FUTURES_SANDBOX_MISCONFIGURED');
	}
}

function deriveFuturesClientOrderId(idempotencyKey, role = 'entry') {
	if (!hasValue(idempotencyKey)) return undefined;
	const digest = crypto.createHash('sha256')
		.update(`cabros-futures-sandbox:${role}:${idempotencyKey.trim()}`)
		.digest('hex')
		.slice(0, 30);
	return `cf_${role === 'entry' ? 'e' : 'p'}_${digest}`;
}

function canonicalFingerprint(payload) {
	const ordered = Object.keys(payload).sort().map((key) => `${key}=${payload[key]}`).join('|');
	return crypto.createHash('sha256').update(`cabros-futures-sandbox:${ordered}`).digest('hex');
}

// The shared decimal helper intentionally accepts only unsigned literals, but
// futures position amounts are signed (a short is negative). Strip the sign,
// reuse the same BigInt arithmetic, then restore it.
function parseSignedDecimalString(value) {
	if (value === undefined || value === null) return null;
	const raw = String(value).trim();
	const negative = raw.startsWith('-');
	const parts = decimalParts(raw.replace(/^[+-]/, ''));
	if (!parts) return null;
	const formatted = formatDecimalParts(parts);
	return negative && compareDecimals(formatted, '0') !== 0 ? `-${formatted}` : formatted;
}

function parseDecimalString(value) {
	return parseSignedDecimalString(value);
}

function finiteOrNull(value) {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function getErrorCode(error) {
	const code = error?.code ?? error?.body?.code ?? error?.data?.code;
	return typeof code === 'number' && Number.isFinite(code) ? code : null;
}

function isDefinitiveRejection(error) {
	const code = getErrorCode(error);
	if (DEFINITIVE_REJECTION_CODES.has(code)) return true;
	if (code !== null) return false;
	const status = Number(error?.statusCode ?? error?.status ?? error?.response?.status);
	return Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429;
}

function isUnknownOrderError(error) {
	return getErrorCode(error) === -2013 || /unknown order|order does not exist/i.test(error?.message || '');
}

function sumIncome(entries, incomeType) {
	let total = 0;
	let found = false;
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (!entry || String(entry.incomeType || '').toUpperCase() !== incomeType) continue;
		const amount = finiteOrNull(entry.income);
		if (amount === null) continue;
		total += amount;
		found = true;
	}
	return found && Number.isFinite(total) ? Number(total.toFixed(8)) : null;
}

function normalizeOrderParams(input) {
	const allowed = new Set([
		'symbol', 'side', 'type', 'quantity', 'price', 'stopPrice',
		'reduceOnly', 'closePosition', 'positionSide', 'timeInForce',
		'newClientOrderId', 'newOrderRespType', 'workingType',
	]);
	return Object.fromEntries(Object.entries(input).filter(([key, value]) => allowed.has(key) && value !== undefined));
}

function withTimeout(promise, timeoutMs) {
	let timer;
	const timeoutPromise = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`sandbox futures request timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	return Promise.race([promise, timeoutPromise]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

function createBinanceFuturesSandboxAdapter({
	createClient,
	storageService,
	now = Date.now,
} = {}) {
	const storage = storageService || createFuturesSandboxReservationService({
		getFirestore: () => AlertStorageService.isEnabled() ? AlertStorageService.getFirestore() : null,
		now,
	});

	function resolveClient(config) {
		if (typeof createClient === 'function') return createClient(config);
		try {
			const { USDMClient } = require('binance');
			// Third argument pins the SDK to the approved USDⓈ-M testnet host.
			return new USDMClient({
				api_key: config.apiKey,
				api_secret: config.apiSecret,
				baseUrl: config.baseUrl,
				beautifyResponses: false,
			}, { timeout: config.timeoutMs }, true);
		} catch {
			throw serviceError('Sandbox futures client could not be initialized', 'FUTURES_CLIENT_UNAVAILABLE');
		}
	}

	function getStatus() {
		const config = getConfig();
		return {
			enabled: config.enabled,
			configured: config.configured,
			ready: Boolean(config.enabled && config.configured),
			status: !config.enabled ? 'disabled' : config.configured ? 'ready' : 'misconfigured',
			blockers: [...config.blockers],
			sandbox: true,
			environment: 'sandbox',
			host: config.host,
			baseUrl: config.baseUrl,
			product: config.product,
			contractType: 'PERPETUAL',
			positionMode: config.positionMode,
			marginType: config.marginType.toLowerCase(),
			leverage: config.leverage,
			symbol: config.symbol,
			maxNotional: config.maxNotional,
			timeoutMs: config.timeoutMs,
			automationEnabled: false,
			spotRouterTouched: false,
		};
	}

	async function assertExchangeState(client, config, { requireFlat = false, requireShort = false } = {}) {
		let exchangeInfo;
		try {
			exchangeInfo = await withTimeout(client.getExchangeInfo({ symbol: config.symbol }), config.timeoutMs);
		} catch {
			throw serviceError('Sandbox futures exchange metadata is unavailable', 'FUTURES_EXCHANGE_STATE_UNKNOWN');
		}
		const symbols = Array.isArray(exchangeInfo?.symbols) ? exchangeInfo.symbols : [];
		const info = symbols.find((item) => item && String(item.symbol).toUpperCase() === config.symbol);
		if (!info || String(info.status || '').toUpperCase() !== 'TRADING') {
			throw requestError('Sandbox futures symbol is not available for trading', 'FUTURES_SYMBOL_UNAVAILABLE');
		}
		if (String(info.contractType || '').toUpperCase() !== 'PERPETUAL' || String(info.quoteAsset || '').toUpperCase() !== 'USDT') {
			throw requestError('Only USDⓈ-M USDT perpetuals are supported in the sandbox', 'FUTURES_PRODUCT_UNSUPPORTED');
		}

		let mode;
		try {
			mode = await withTimeout(client.getCurrentPositionMode(), config.timeoutMs);
		} catch {
			throw serviceError('Sandbox futures position mode is unavailable', 'FUTURES_POSITION_MODE_UNKNOWN');
		}
		if (mode?.dualSidePosition !== false) {
			throw requestError(
				mode?.dualSidePosition === true
					? 'Hedge/one-way conflict: dual-side position mode must be disabled'
					: 'Sandbox futures position mode is unknown',
				mode?.dualSidePosition === true ? 'FUTURES_HEDGE_MODE_REJECTED' : 'FUTURES_POSITION_MODE_UNKNOWN',
			);
		}

		let positions;
		try {
			positions = await withTimeout(client.getPositions({ symbol: config.symbol }), config.timeoutMs);
		} catch {
			throw serviceError('Sandbox futures position state is unavailable', 'FUTURES_POSITION_STATE_UNKNOWN');
		}
		const position = (Array.isArray(positions) ? positions : []).find((item) => (
			item && String(item.symbol).toUpperCase() === config.symbol
			&& (item.positionSide === undefined || String(item.positionSide).toUpperCase() === POSITION_SIDE)
		));
		if (!position) {
			throw serviceError('Sandbox futures position state is unknown', 'FUTURES_POSITION_STATE_UNKNOWN');
		}
		const marginType = String(position.marginType || '').toUpperCase();
		if (marginType !== MARGIN_TYPE) {
			throw requestError(
				marginType ? `Cross margin is not allowed in the sandbox (found ${marginType})` : 'Sandbox futures margin mode is unknown',
				marginType ? 'FUTURES_MARGIN_MODE_REJECTED' : 'FUTURES_MARGIN_MODE_UNKNOWN',
			);
		}
		const leverage = finiteOrNull(position.leverage);
		if (leverage === null || leverage !== MAX_LEVERAGE) {
			throw requestError('Only 1x leverage is allowed in the sandbox', 'FUTURES_LEVERAGE_REJECTED');
		}
		const signedAmount = parseSignedDecimalString(position.positionAmt ?? '0');
		if (signedAmount === null) {
			throw serviceError('Sandbox futures position quantity is unknown', 'FUTURES_POSITION_STATE_UNKNOWN');
		}
		const amount = Number(signedAmount);
		if (!Number.isFinite(amount)) {
			throw serviceError('Sandbox futures position quantity is unknown', 'FUTURES_POSITION_STATE_UNKNOWN');
		}
		if (requireFlat && amount !== 0) {
			throw requestError('A short may only be opened while flat; reduce the existing position first', 'FUTURES_POSITION_NOT_FLAT', 409);
		}
		if (requireShort && !(amount < 0)) {
			throw requestError('No owned short position is available to close or protect', 'FUTURES_NO_SHORT_POSITION', 409);
		}

		return { info, position, amount, markPrice: finiteOrNull(position.markPrice) };
	}

	async function readIncome(client, config) {
		if (typeof client.getIncomeHistory !== 'function') return null;
		try {
			const entries = await withTimeout(client.getIncomeHistory({
				symbol: config.symbol,
				limit: 100,
			}), config.timeoutMs);
			return {
				realized: sumIncome(entries, 'REALIZED_PNL'),
				fees: sumIncome(entries, 'FEE'),
				funding: sumIncome(entries, 'FUNDING_FEE'),
			};
		} catch {
			return null;
		}
	}

	async function readFundingRate(client, config) {
		if (typeof client.getFundingRates !== 'function') return null;
		try {
			const rates = await withTimeout(client.getFundingRates({ symbol: config.symbol }), config.timeoutMs);
			const last = Array.isArray(rates) && rates.length > 0 ? rates[rates.length - 1] : null;
			return last ? finiteOrNull(last.fundingRate) : null;
		} catch {
			return null;
		}
	}

	async function verifyProtection(client, config, { expectedQuantity } = {}) {
		if (typeof client.getAllOpenOrders !== 'function') {
			return { status: 'blocked', reason: 'open-order query unavailable', orders: [] };
		}
		let orders;
		try {
			orders = await withTimeout(client.getAllOpenOrders({ symbol: config.symbol }), config.timeoutMs);
		} catch {
			return { status: 'blocked', reason: 'open-order query unavailable', orders: [] };
		}
		const protective = (Array.isArray(orders) ? orders : []).filter((order) => (
			order
			&& String(order.side || '').toUpperCase() === 'BUY'
			&& order.reduceOnly === true
			&& String(order.type || '').toUpperCase() === 'STOP_MARKET'
			&& String(order.symbol).toUpperCase() === config.symbol
		));
		if (protective.length === 0) {
			return { status: 'unprotected', reason: expectedQuantity ? 'no reduce-only protective stop found' : 'no owned short position', orders: [] };
		}
		return {
			status: 'protected',
			orders: protective.map((order) => ({
				orderId: order.orderId ?? null,
				clientOrderId: order.clientOrderId ?? null,
				stopPrice: parseDecimalString(order.stopPrice),
				quantity: parseDecimalString(order.origQty ?? order.quantity),
				reduceOnly: true,
			})),
		};
	}

	async function buildPositionReport(client, config) {
		const state = await assertExchangeState(client, config);
		const { position } = state;
		const quantity = parseDecimalString(position.positionAmt);
		const side = state.amount < 0 ? 'SHORT' : state.amount > 0 ? 'LONG' : 'FLAT';
		const rawLiquidation = finiteOrNull(position.liquidationPrice);
		const liquidationPrice = rawLiquidation !== null && rawLiquidation > 0 ? rawLiquidation : null;
		const price = state.markPrice ?? finiteOrNull(position.entryPrice);
		const notionalParts = price !== null && quantity ? multiplyDecimals(String(Math.abs(state.amount)), String(price)) : null;
		const income = await readIncome(client, config);
		const fundingRate = await readFundingRate(client, config);
		const protection = await verifyProtection(client, config, { expectedQuantity: state.amount < 0 });
		return {
			success: true,
			sandbox: true,
			environment: 'sandbox',
			host: config.host,
			product: config.product,
			positionMode: POSITION_MODE,
			symbol: config.symbol,
			position: {
				side,
				quantity: quantity ?? '0',
				entryPrice: finiteOrNull(position.entryPrice),
				markPrice: finiteOrNull(position.markPrice),
				unrealizedPnl: finiteOrNull(position.unrealizedProfit ?? position.unrealizedPnl),
				notional: notionalParts ? formatDecimalParts(notionalParts) : null,
				marginType: config.marginType.toLowerCase(),
				leverage: config.leverage,
				liquidationPrice,
				liquidationRisk: liquidationPrice !== null ? 'available' : 'unavailable',
			},
			protection,
			pnl: {
				currency: 'USDT',
				realized: income?.realized ?? null,
				unrealized: finiteOrNull(position.unrealizedProfit ?? position.unrealizedPnl),
				fees: income?.fees ?? null,
				funding: income?.funding ?? null,
				fundingRate,
				basis: 'realized = closed trades; unrealized = mark-to-market',
				incomeAvailable: Boolean(income),
			},
		};
	}

	function normalizeRequest(body, action) {
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw requestError('Request body must be an object');
		}
		if (!ACTIONS.has(action)) throw requestError('Unsupported sandbox futures action');
		const allowed = new Set([
			'action', 'symbol', 'quantity', 'price', 'stopPrice', 'timeInForce',
			'clientOrderId', 'dryRun', 'idempotencyKey', 'idempotency_key', 'origin', 'note',
		]);
		const unknown = Object.keys(body).find((key) => !allowed.has(key));
		if (unknown) throw requestError(`Unsupported sandbox futures field: ${unknown}`);
		if (body.symbol !== undefined && String(body.symbol).trim().toUpperCase() !== getConfig().symbol) {
			throw requestError('symbol must match the configured sandbox symbol');
		}

		const quantity = parseDecimalString(body.quantity);
		if (action === 'open_short' && (!quantity || compareDecimals(quantity, '0') <= 0)) {
			throw requestError('quantity must be a positive decimal for a short entry');
		}
		if (action !== 'open_short' && body.quantity !== undefined && (!quantity || compareDecimals(quantity, '0') <= 0)) {
			throw requestError('quantity must be a positive decimal when supplied');
		}
		const price = body.price === undefined ? undefined : parseDecimalString(body.price);
		if (body.price !== undefined && (!price || compareDecimals(price, '0') <= 0)) {
			throw requestError('price must be a positive decimal when supplied');
		}
		const stopPrice = body.stopPrice === undefined ? undefined : parseDecimalString(body.stopPrice);
		if (body.stopPrice !== undefined && (!stopPrice || compareDecimals(stopPrice, '0') <= 0)) {
			throw requestError('stopPrice must be a positive decimal when supplied');
		}
		if (action === 'open_short' && !stopPrice) {
			throw requestError('open_short requires a protective stopPrice above the entry');
		}
		if (action === 'protect' && !stopPrice) {
			throw requestError('protect requires a protective stopPrice above the short entry');
		}
		const timeInForce = body.timeInForce === undefined ? 'GTC' : String(body.timeInForce).trim().toUpperCase();
		if (!['GTC', 'IOC', 'FOK'].includes(timeInForce)) throw requestError('timeInForce must be GTC, IOC, or FOK');
		const clientOrderId = body.clientOrderId === undefined ? undefined : String(body.clientOrderId).trim();
		if (clientOrderId !== undefined && !/^[A-Za-z0-9._:-]{1,36}$/.test(clientOrderId)) {
			throw requestError('clientOrderId must contain 1-36 safe characters');
		}
		let dryRun = true;
		if (body.dryRun !== undefined) {
			if (body.dryRun === true || body.dryRun === 'true') dryRun = true;
			else if (body.dryRun === false || body.dryRun === 'false') dryRun = false;
			else throw requestError('dryRun must be boolean');
		}

		return {
			action,
			symbol: getConfig().symbol,
			quantity,
			price,
			stopPrice,
			timeInForce,
			clientOrderId,
			dryRun,
			origin: typeof body.origin === 'string' && body.origin.trim() ? body.origin.trim().toLowerCase().slice(0, 40) : 'manual',
			note: typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 280) : null,
		};
	}

	function buildOrderParams(request, clientOrderId, state) {
		const { action } = request;
		const isEntry = action === 'open_short';
		const isClose = action === 'close_short';
		const isProtect = action === 'protect';
		let size = isEntry
			? request.quantity
			: parseDecimalString(Math.abs(state.amount));
		if (!size || compareDecimals(size, '0') <= 0) {
			throw requestError('No owned short quantity is available for a reduce-only order', 'FUTURES_NO_SHORT_POSITION', 409);
		}
		if (!isEntry && request.quantity) {
			if (compareDecimals(request.quantity, size) > 0) {
				throw requestError('A close may never exceed the owned short quantity', 'FUTURES_EXPOSURE_EXCEEDED', 409);
			}
			// A partial close is allowed, but never larger than the owned short.
			size = request.quantity;
		}
		const priceForNotional = request.price ?? state.markPrice ?? finiteOrNull(state.position.entryPrice);
		const notional = priceForNotional !== null
			? multiplyDecimals(size, String(priceForNotional))
			: null;
		return {
			params: normalizeOrderParams({
				symbol: request.symbol,
				side: isEntry ? 'SELL' : 'BUY',
				type: isProtect ? 'STOP_MARKET' : (request.price ? 'LIMIT' : 'MARKET'),
				quantity: size,
				...(request.price && !isProtect ? { price: request.price } : {}),
				...(isProtect ? { stopPrice: request.stopPrice, workingType: 'MARK_PRICE' } : {}),
				...(request.price && !isProtect ? { timeInForce: request.timeInForce } : {}),
				reduceOnly: !isEntry,
				positionSide: POSITION_SIDE,
				newClientOrderId: clientOrderId,
				newOrderRespType: 'FULL',
			}),
			notional: notional ? formatDecimalParts(notional) : null,
			size,
		};
	}

	function assertExposure(config, notional) {
		if (notional === null) {
			throw serviceError('Futures mark price is unavailable; cannot validate exposure', 'FUTURES_EXPOSURE_UNKNOWN');
		}
		if (compareDecimals(notional, String(config.maxNotional)) > 0) {
			throw requestError('Sandbox futures notional exceeds the configured maximum', 'FUTURES_EXPOSURE_EXCEEDED', 403);
		}
	}

	async function cancelSiblingExits(client, config, keepClientOrderId) {
		if (typeof client.getAllOpenOrders !== 'function' || typeof client.cancelOrder !== 'function') return 0;
		let orders;
		try {
			orders = await withTimeout(client.getAllOpenOrders({ symbol: config.symbol }), config.timeoutMs);
		} catch {
			return 0;
		}
		let cancelled = 0;
		for (const order of Array.isArray(orders) ? orders : []) {
			if (!order || String(order.side || '').toUpperCase() !== 'BUY' || order.reduceOnly !== true) continue;
			if (order.clientOrderId && order.clientOrderId === keepClientOrderId) continue;
			try {
				await withTimeout(client.cancelOrder({ symbol: config.symbol, orderId: order.orderId }), config.timeoutMs);
				cancelled += 1;
			} catch {
				// Best effort: the reduce-only property already prevents growth.
			}
		}
		return cancelled;
	}

	function sanitizeOrderResponse(response) {
		if (!response || typeof response !== 'object') return null;
		return Object.fromEntries(Object.entries({
			symbol: response.symbol,
			orderId: response.orderId,
			clientOrderId: response.clientOrderId,
			side: response.side,
			type: response.type,
			status: response.status,
			origQty: response.origQty,
			executedQty: response.executedQty,
			price: response.price,
			stopPrice: response.stopPrice,
			reduceOnly: response.reduceOnly,
			positionSide: response.positionSide,
			updateTime: response.updateTime,
		}).filter(([, value]) => value !== undefined));
	}

	async function reconcileExisting(client, config, reservation, fingerprint) {
		const state = reservation.existingState || reservation.state;
		if (state === 'AMBIGUOUS') {
			throw serviceError('A previous sandbox futures submission is unconfirmed; reconcile it before retrying', 'FUTURES_ORDER_UNCONFIRMED');
		}
		if (state === 'REJECTED') {
			throw requestError('Binance previously rejected this sandbox futures request', 'FUTURES_ORDER_REJECTED');
		}
		if (reservation.fingerprint && reservation.fingerprint !== fingerprint) {
			throw requestError('Sandbox futures idempotency key was reused with a different request', 'FUTURES_IDEMPOTENCY_CONFLICT', 409);
		}
		let order = null;
		try {
			order = await withTimeout(client.getOrder({
				symbol: config.symbol,
				origClientOrderId: reservation.clientOrderId,
			}), config.timeoutMs);
		} catch (error) {
			if (isUnknownOrderError(error)) {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
				throw serviceError('Sandbox futures order could not be reconciled; do not retry with a new idempotency key', 'FUTURES_ORDER_UNCONFIRMED');
			}
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
			throw serviceError('Sandbox futures order status is unknown; reconcile before retrying', 'FUTURES_ORDER_UNCONFIRMED');
		}
		return {
			success: true,
			sandbox: true,
			environment: 'sandbox',
			replayed: true,
			action: reservation.action,
			order: sanitizeOrderResponse(order),
			protection: await verifyProtection(client, config, {}),
		};
	}

	async function executeOrder(action, body, suppliedKey) {
		const config = getConfig();
		assertExecutionAllowed(config);
		const request = normalizeRequest(body, action);
		const client = resolveClient(config);
		const state = await assertExchangeState(client, config, {
			requireFlat: action === 'open_short',
			requireShort: action === 'close_short' || action === 'protect',
		});
		const { params, notional, size } = buildOrderParams(request, undefined, state);
		assertExposure(config, notional);
		if ((action === 'open_short' || action === 'protect') && request.stopPrice) {
			const reference = state.markPrice ?? finiteOrNull(state.position.entryPrice);
			if (reference !== null && compareDecimals(request.stopPrice, String(reference)) <= 0) {
				throw requestError('A short protective stop must sit above the entry/mark price', 'FUTURES_STOP_SIDE_INVALID');
			}
		}

		if (request.dryRun) {
			const protectionPlan = action === 'open_short' ? {
				type: 'STOP_MARKET',
				side: 'BUY',
				reduceOnly: true,
				stopPrice: request.stopPrice,
				quantity: size,
				positionSide: POSITION_SIDE,
			} : undefined;
			return {
				success: true,
				dryRun: true,
				sandbox: true,
				environment: 'sandbox',
				host: config.host,
				action,
				order: params,
				...(protectionPlan ? { protectionPlan } : {}),
				exposure: { notional, maxNotional: config.maxNotional, marginType: config.marginType.toLowerCase(), leverage: config.leverage },
				positionState: { side: state.amount < 0 ? 'SHORT' : 'FLAT', quantity: parseDecimalString(state.position.positionAmt) },
				protection: { status: 'not_applicable_dry_run', orders: [] },
			};
		}

		const key = hasValue(suppliedKey) ? String(suppliedKey).trim() : undefined;
		if (!key && !hasValue(request.clientOrderId)) {
			throw requestError('Live sandbox futures orders require an idempotency key', 'FUTURES_IDEMPOTENCY_REQUIRED');
		}
		const clientOrderId = request.clientOrderId || deriveFuturesClientOrderId(key, 'entry');
		const fingerprint = canonicalFingerprint({
			action,
			symbol: request.symbol,
			quantity: size,
			price: request.price || '',
			stopPrice: request.stopPrice || '',
			origin: request.origin,
		});

		let reservation;
		try {
			reservation = await storage.reserve({
				idempotencyKey: key || clientOrderId,
				fingerprint,
				clientOrderId,
				symbol: request.symbol,
				action,
				environment: 'sandbox',
			});
		} catch (error) {
			if (error instanceof FuturesSandboxStorageError && error.code === 'FUTURES_IDEMPOTENCY_CONFLICT') {
				throw requestError(error.message, error.code, 409);
			}
			throw serviceError('Sandbox futures durable reservation is unavailable; refusing to submit', 'FUTURES_RESERVATION_UNAVAILABLE');
		}
		if (reservation.outcome === 'existing') {
			return reconcileExisting(client, config, reservation, fingerprint);
		}

		// Re-check the gate immediately before the signed request: pause or a
		// credential rotation discovered during validation must fail closed.
		assertExecutionAllowed(getConfig());
		// Competing reduce-only exits are reconciled BEFORE submission so two
		// closes can never race on the same owned short. The reduce-only flag is
		// the second, exchange-enforced boundary.
		const siblingExitsCancelled = (action === 'close_short' || action === 'protect')
			? await cancelSiblingExits(client, config, clientOrderId)
			: 0;
		const submitParams = { ...params, newClientOrderId: clientOrderId };
		let response;
		try {
			response = await withTimeout(client.submitNewOrder(submitParams), config.timeoutMs);
		} catch (error) {
			if (isDefinitiveRejection(error)) {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'REJECTED', errorCode: 'FUTURES_ORDER_REJECTED' }).catch(() => {});
				throw requestError('Binance rejected the sandbox futures order', 'FUTURES_ORDER_REJECTED');
			}
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
			throw serviceError('Sandbox futures order was accepted or may have been accepted; reconcile before retrying', 'FUTURES_ORDER_UNCONFIRMED');
		}
		if (!response?.orderId) {
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
			throw serviceError('Sandbox futures returned an incomplete order response; reconcile before retrying', 'FUTURES_ORDER_UNCONFIRMED');
		}
		await storage.updateReservation({ keyHash: reservation.keyHash, state: 'SUBMITTED', orderId: response.orderId }).catch(() => {});

		const executedQty = parseDecimalString(response.executedQty ?? '0') || '0';
		const fullyFilled = response.status === 'FILLED' || compareDecimals(executedQty, size) >= 0;
		const result = {
			success: true,
			sandbox: true,
			environment: 'sandbox',
			host: config.host,
			action,
			order: sanitizeOrderResponse(response),
			fill: fullyFilled ? 'FULL' : (compareDecimals(executedQty, '0') > 0 ? 'PARTIAL' : 'NONE'),
			exposure: { notional, maxNotional: config.maxNotional, marginType: config.marginType.toLowerCase(), leverage: config.leverage },
			reservationId: reservation.keyHash,
		};

		if (action === 'close_short') {
			result.siblingExitsCancelled = siblingExitsCancelled;
			const after = await assertExchangeState(client, config).catch(() => null);
			result.positionAfter = after ? { side: after.amount < 0 ? 'SHORT' : 'FLAT', quantity: parseDecimalString(after.position.positionAmt) } : { side: 'unknown', quantity: null };
			result.protection = after && after.amount < 0
				? await verifyProtection(client, config, { expectedQuantity: true })
				: { status: 'not_applicable', orders: [] };
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'COMPLETED' }).catch(() => {});
			return result;
		}

		if (fullyFilled && action === 'open_short') {
			const protectionClientOrderId = deriveFuturesClientOrderId(key, 'protect');
			const protectionParams = normalizeOrderParams({
				symbol: config.symbol,
				side: 'BUY',
				type: 'STOP_MARKET',
				quantity: executedQty,
				stopPrice: request.stopPrice,
				workingType: 'MARK_PRICE',
				reduceOnly: true,
				positionSide: POSITION_SIDE,
				newClientOrderId: protectionClientOrderId,
				newOrderRespType: 'FULL',
			});
			try {
				const protectionOrder = await withTimeout(client.submitNewOrder(protectionParams), config.timeoutMs);
				result.protection = {
					status: protectionOrder?.orderId ? 'protected' : 'unprotected',
					order: sanitizeOrderResponse(protectionOrder),
					reason: protectionOrder?.orderId ? undefined : 'protective stop was not acknowledged',
				};
			} catch (error) {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
				result.protection = {
					status: 'unprotected',
					reason: isDefinitiveRejection(error) ? 'protective stop was rejected' : 'protective stop status is unknown; reconcile before retrying',
				};
				result.requiresAttention = true;
			}
		} else if (action === 'open_short') {
			result.protection = {
				status: 'unprotected',
				reason: 'short entry is not fully filled; no protective stop placed for the partial quantity',
			};
			result.requiresAttention = true;
		} else {
			result.protection = await verifyProtection(client, config, { expectedQuantity: state.amount < 0 });
		}

		if (!result.requiresAttention) {
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'COMPLETED' }).catch(() => {});
		}
		return result;
	}

	return {
		getStatus,
		getConfig,
		async getPosition(symbol) {
			const config = getConfig();
			assertExecutionAllowed(config);
			if (symbol !== undefined && String(symbol).trim().toUpperCase() !== config.symbol) {
				throw requestError('symbol must match the configured sandbox symbol');
			}
			const client = resolveClient(config);
			return buildPositionReport(client, config);
		},
		openShort(body, { idempotencyKey } = {}) {
			return executeOrder('open_short', body, idempotencyKey);
		},
		closeShort(body, { idempotencyKey } = {}) {
			return executeOrder('close_short', body, idempotencyKey);
		},
		placeProtection(body, { idempotencyKey } = {}) {
			return executeOrder('protect', body, idempotencyKey);
		},
		listAmbiguous(limit) {
			const config = getConfig();
			assertExecutionAllowed(config);
			return storage.listAmbiguous(limit);
		},
		resolveAmbiguous(reservationId, options) {
			const config = getConfig();
			assertExecutionAllowed(config);
			return storage.resolveAmbiguous(reservationId, options);
		},
	};
}

const binanceFuturesSandboxAdapter = createBinanceFuturesSandboxAdapter();

module.exports = {
	FuturesSandboxRequestError,
	FuturesSandboxServiceError,
	SANDBOX_BASE_URL,
	SANDBOX_HOST,
	PRODUCT,
	ACTIONS,
	createBinanceFuturesSandboxAdapter,
	binanceFuturesSandboxAdapter,
	getConfig,
	deriveFuturesClientOrderId,
};
