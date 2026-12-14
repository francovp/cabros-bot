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
//   * protective stops are submitted through the USD-M Algo Order API
//     (`/fapi/v1/algoOrder`), where Binance migrated conditional orders;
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
	isDecimalMultiple,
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
const DEFINITIVE_REJECTION_CODES = new Set([-1003, -1015, -1021, -1034, -1109, -1111, -1120, -1121, -2010, -2011, -2019, -4120]);
const ACTIONS = new Set(['open_short', 'close_short', 'protect']);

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

// The fingerprint is computed from the normalized request alone (never from
// live position state) so a retry can be reconciled before position
// preconditions are imposed, and so a changed execution policy such as
// timeInForce is detected as a conflict.
function requestFingerprint(request) {
	return canonicalFingerprint({
		action: request.action,
		symbol: request.symbol,
		quantity: request.quantity || '',
		price: request.price || '',
		stopPrice: request.stopPrice || '',
		timeInForce: request.timeInForce || '',
		origin: request.origin,
	});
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

function sumIncome(entries, incomeTypes) {
	const types = new Set(incomeTypes);
	let total = 0;
	let found = false;
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (!entry || !types.has(String(entry.incomeType || '').toUpperCase())) continue;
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
	// In-process serialization for entries (in addition to the durable entry
	// claim): two live opens in this process can never race past the flat and
	// exposure checks together.
	let entryChain = Promise.resolve();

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
		// A missing/null positionAmt is unknown state, never a verified flat
		// position: substituting '0' would let an entry check pass on an
		// exchange response that never actually reported the amount.
		const signedAmount = parseSignedDecimalString(position.positionAmt);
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
				realized: sumIncome(entries, ['REALIZED_PNL']),
				// USD-M trading fees report as COMMISSION income records.
				fees: sumIncome(entries, ['COMMISSION', 'FEE']),
				funding: sumIncome(entries, ['FUNDING_FEE']),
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

	// --- Algo-order protective stops -------------------------------------------
	// Binance migrated USD-M conditional orders (including STOP_MARKET) to the
	// Algo Order API (`/fapi/v1/algoOrder`); the legacy `/fapi/v1/order`
	// endpoint rejects them. Prefer a client-native algo method, then the
	// SDK's signed postPrivate, and only then the legacy order endpoint (older
	// testnet shapes / test doubles).

	function algoStopParams({ config, quantity, stopPrice, clientAlgoId }) {
		return {
			algoType: 'CONDITIONAL',
			symbol: config.symbol,
			side: 'BUY',
			type: 'STOP_MARKET',
			quantity,
			triggerPrice: stopPrice,
			workingType: 'MARK_PRICE',
			reduceOnly: true,
			positionSide: POSITION_SIDE,
			clientAlgoId,
		};
	}

	async function submitProtectiveStop(client, config, params) {
		const algoParams = algoStopParams({ config, ...params });
		if (typeof client.submitAlgoOrder === 'function') {
			return withTimeout(client.submitAlgoOrder(algoParams), config.timeoutMs);
		}
		if (typeof client.postPrivate === 'function') {
			return withTimeout(client.postPrivate('fapi/v1/algoOrder', algoParams), config.timeoutMs);
		}
		return withTimeout(client.submitNewOrder(normalizeOrderParams({
			symbol: config.symbol,
			side: 'BUY',
			type: 'STOP_MARKET',
			quantity: params.quantity,
			stopPrice: params.stopPrice,
			workingType: 'MARK_PRICE',
			reduceOnly: true,
			positionSide: POSITION_SIDE,
			newClientOrderId: params.clientAlgoId,
			newOrderRespType: 'RESULT',
		})), config.timeoutMs);
	}

	async function listAlgoOpenOrders(client, config) {
		try {
			if (typeof client.getAlgoOpenOrders === 'function') {
				return await withTimeout(client.getAlgoOpenOrders({ symbol: config.symbol }), config.timeoutMs);
			}
			if (typeof client.getPrivate === 'function') {
				return await withTimeout(client.getPrivate('fapi/v1/openAlgoOrders', { symbol: config.symbol }), config.timeoutMs);
			}
		} catch {
			return null;
		}
		return [];
	}

	async function cancelAlgoOrder(client, config, order) {
		try {
			if (typeof client.cancelAlgoOrder === 'function') {
				await withTimeout(client.cancelAlgoOrder({
					...(order.algoId !== undefined ? { algoId: order.algoId } : {}),
					...(order.clientAlgoId ? { clientAlgoId: order.clientAlgoId } : {}),
				}), config.timeoutMs);
				return true;
			}
			if (typeof client.deletePrivate === 'function') {
				await withTimeout(client.deletePrivate('fapi/v1/algoOrder', {
					...(order.algoId !== undefined ? { algoId: order.algoId } : {}),
					...(order.clientAlgoId ? { clientAlgoId: order.clientAlgoId } : {}),
				}), config.timeoutMs);
				return true;
			}
		} catch {
			return false;
		}
		return false;
	}

	function isProtectiveOrder(order, config, { algo = false } = {}) {
		if (!order || String(order.symbol || config.symbol).toUpperCase() !== config.symbol) return false;
		if (String(order.side || '').toUpperCase() !== 'BUY') return false;
		if (String((algo ? order.orderType ?? order.type : order.type) || '').toUpperCase() !== 'STOP_MARKET') return false;
		// Never infer reduce-only from an order being returned by the Algo API:
		// an explicit reduceOnly=false (or a missing flag) is not protective
		// coverage and must never be cancelled as a sibling exit either.
		return order.reduceOnly === true || order.reduceOnly === 'true';
	}

	async function collectProtectiveStops(client, config) {
		const stops = [];
		let legacyAvailable = typeof client.getAllOpenOrders === 'function';
		let algoAvailable = typeof client.getAlgoOpenOrders === 'function' || typeof client.getPrivate === 'function';
		if (legacyAvailable) {
			try {
				const orders = await withTimeout(client.getAllOpenOrders({ symbol: config.symbol }), config.timeoutMs);
				for (const order of Array.isArray(orders) ? orders : []) {
					if (isProtectiveOrder(order, config)) {
						stops.push({
							source: 'order',
							orderId: order.orderId ?? null,
							clientOrderId: order.clientOrderId ?? null,
							stopPrice: parseDecimalString(order.stopPrice),
							quantity: parseDecimalString(order.origQty ?? order.quantity),
						});
					}
				}
			} catch {
				legacyAvailable = false;
			}
		}
		const algoOrders = await listAlgoOpenOrders(client, config);
		if (algoOrders === null) {
			algoAvailable = false;
		} else {
			for (const order of Array.isArray(algoOrders) ? algoOrders : []) {
				if (isProtectiveOrder(order, config, { algo: true })) {
					stops.push({
						source: 'algo',
						algoId: order.algoId ?? null,
						clientAlgoId: order.clientAlgoId ?? null,
						stopPrice: parseDecimalString(order.triggerPrice ?? order.stopPrice),
						quantity: parseDecimalString(order.origQty ?? order.quantity),
					});
				}
			}
		}
		return { stops, queryAvailable: legacyAvailable || algoAvailable };
	}

	async function verifyProtection(client, config, { expectedQuantity } = {}) {
		const { stops, queryAvailable } = await collectProtectiveStops(client, config);
		if (!queryAvailable) {
			return { status: 'blocked', reason: 'open-order query unavailable', orders: [] };
		}
		if (stops.length === 0) {
			return { status: 'unprotected', reason: expectedQuantity ? 'no reduce-only protective stop found' : 'no owned short position', coverage: '0', orders: [] };
		}
		let coverage = '0';
		for (const stop of stops) {
			if (!stop.quantity) continue;
			const sum = addDecimalStrings(coverage, stop.quantity);
			if (sum !== null) coverage = sum;
		}
		const expected = expectedQuantity ? parseDecimalString(expectedQuantity) : null;
		if (expected && compareDecimals(coverage, expected) < 0) {
			return {
				status: 'unprotected',
				reason: `protective stop coverage ${coverage} is below the owned short quantity ${expected}`,
				coverage,
				expectedQuantity: expected,
				orders: stops,
			};
		}
		return { status: 'protected', coverage, expectedQuantity: expected, orders: stops };
	}

	function addDecimalStrings(left, right) {
		const a = decimalParts(left);
		const b = decimalParts(right);
		if (!a || !b) return null;
		const scale = Math.max(a.scale, b.scale);
		const sum = a.integer * (10n ** BigInt(scale - a.scale)) + b.integer * (10n ** BigInt(scale - b.scale));
		return formatDecimalParts({ integer: sum, scale });
	}

	async function cancelSiblingExits(client, config, keepClientOrderId) {
		const cancelled = [];
		const { stops } = await collectProtectiveStops(client, config).catch(() => ({ stops: [] }));
		for (const stop of stops) {
			const keepId = stop.clientAlgoId || stop.clientOrderId;
			if (keepId && keepId === keepClientOrderId) continue;
			let ok = false;
			if (stop.source === 'algo') {
				ok = await cancelAlgoOrder(client, config, stop);
			}
			if (!ok && stop.orderId && typeof client.cancelOrder === 'function') {
				try {
					await withTimeout(client.cancelOrder({ symbol: config.symbol, orderId: stop.orderId }), config.timeoutMs);
					ok = true;
				} catch {
					ok = false;
				}
			}
			if (ok) cancelled.push(stop);
		}
		// Also cancel non-stop reduce-only exits (e.g. a resting reduce-only
		// LIMIT close) so competing exits cannot race the replacement action.
		if (typeof client.getAllOpenOrders === 'function' && typeof client.cancelOrder === 'function') {
			try {
				const orders = await withTimeout(client.getAllOpenOrders({ symbol: config.symbol }), config.timeoutMs);
				for (const order of Array.isArray(orders) ? orders : []) {
					if (!order || String(order.side || '').toUpperCase() !== 'BUY' || order.reduceOnly !== true) continue;
					if (String(order.type || '').toUpperCase() === 'STOP_MARKET') continue; // handled above
					if (order.clientOrderId && order.clientOrderId === keepClientOrderId) continue;
					try {
						await withTimeout(client.cancelOrder({ symbol: config.symbol, orderId: order.orderId }), config.timeoutMs);
						cancelled.push({
							source: 'order',
							orderId: order.orderId ?? null,
							clientOrderId: order.clientOrderId ?? null,
							stopPrice: parseDecimalString(order.stopPrice),
							quantity: parseDecimalString(order.origQty ?? order.quantity),
						});
					} catch {
						// Best effort: reduce-only already prevents growth.
					}
				}
			} catch {
				// Best effort.
			}
		}
		return cancelled;
	}

	async function restoreProtection(client, config, cancelledStops) {
		let restored = 0;
		for (const stop of Array.isArray(cancelledStops) ? cancelledStops : []) {
			if (!stop.stopPrice || !stop.quantity) continue;
			try {
				await submitProtectiveStop(client, config, {
					quantity: stop.quantity,
					stopPrice: stop.stopPrice,
					clientAlgoId: deriveFuturesClientOrderId(`restore-${stop.clientAlgoId || stop.clientOrderId || Date.now()}`, 'protect'),
				});
				restored += 1;
			} catch {
				// Best effort restoration; caller reports the resulting state.
			}
		}
		return restored;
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
		const protection = await verifyProtection(client, config, {
			expectedQuantity: state.amount < 0 ? String(Math.abs(state.amount)) : undefined,
		});
		// USD-M positionRisk reports unrealized PnL as `unRealizedProfit`.
		const unrealized = finiteOrNull(position.unRealizedProfit ?? position.unrealizedProfit ?? position.unrealizedPnl);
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
				unrealizedPnl: unrealized,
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
				unrealized,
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
		const marketPrice = isEntry ? state.markPrice : (state.markPrice ?? finiteOrNull(state.position.entryPrice));
		if (isEntry && (marketPrice === null || marketPrice <= 0)) {
			throw serviceError('Futures mark price is unavailable; cannot validate exposure', 'FUTURES_EXPOSURE_UNKNOWN');
		}
		const priceForNotional = isEntry && request.price && marketPrice !== null
			? (compareDecimals(request.price, String(marketPrice)) > 0 ? request.price : marketPrice)
			: marketPrice;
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
				...(request.price && !isProtect ? { timeInForce: request.timeInForce } : {}),
				reduceOnly: !isEntry,
				positionSide: POSITION_SIDE,
				newClientOrderId: clientOrderId,
				// USD-M accepts only ACK/RESULT (FULL is a Spot response type).
				newOrderRespType: 'RESULT',
			}),
			notional: notional ? formatDecimalParts(notional) : null,
			size,
		};
	}

	function isDecimalMultipleOf(value, step) {
		const valueParts = decimalParts(value);
		const stepParts = decimalParts(step);
		if (!valueParts || !stepParts || stepParts.integer === 0n) return true;
		const scale = Math.max(valueParts.scale, stepParts.scale);
		const valueInteger = valueParts.integer * (10n ** BigInt(scale - valueParts.scale));
		const stepInteger = stepParts.integer * (10n ** BigInt(scale - stepParts.scale));
		return valueInteger % stepInteger === 0n;
	}

	// Validate user-supplied prices against the symbol PRICE_FILTER before any
	// reservation or submission, so an entry can never fill and then discover
	// its protective stop is unplaceable (e.g. off-tick stopPrice). A missing
	// filter is not evidence either way and is skipped, matching the Spot
	// service's fail-open metadata handling.
	function validatePriceAgainstFilter(value, info, field) {
		if (value === undefined || value === null) return;
		const filters = Array.isArray(info?.filters) ? info.filters : [];
		const filter = filters.find((f) => f && f.filterType === 'PRICE_FILTER');
		if (!filter) return;
		if (filter.minPrice && Number(filter.minPrice) > 0 && compareDecimals(value, filter.minPrice) < 0) {
			throw requestError(`${field} is below the Binance minimum price`, 'FUTURES_FILTER_INVALID');
		}
		if (filter.maxPrice && Number(filter.maxPrice) > 0 && compareDecimals(value, filter.maxPrice) > 0) {
			throw requestError(`${field} exceeds the Binance maximum price`, 'FUTURES_FILTER_INVALID');
		}
		if (filter.tickSize && Number(filter.tickSize) > 0 && !isDecimalMultipleOf(value, filter.tickSize)) {
			throw requestError(`${field} does not match the Binance tick size`, 'FUTURES_FILTER_INVALID');
		}
	}

	function assertExposure(config, notional) {
		if (notional === null) {
			throw serviceError('Futures mark price is unavailable; cannot validate exposure', 'FUTURES_EXPOSURE_UNKNOWN');
		}
		if (compareDecimals(notional, String(config.maxNotional)) > 0) {
			throw requestError('Sandbox futures notional exceeds the configured maximum', 'FUTURES_EXPOSURE_EXCEEDED', 403);
		}
	}

	function assertProtectiveFilters(info, quantity, stopPrice) {
		const filters = new Map((Array.isArray(info.filters) ? info.filters : []).map((filter) => [filter.filterType, filter]));
		const price = filters.get('PRICE_FILTER');
		const lot = filters.get('LOT_SIZE');
		if (!price || !lot || !decimalParts(price.tickSize) || !decimalParts(lot.stepSize)
			|| compareDecimals(price.tickSize, '0') <= 0 || compareDecimals(lot.stepSize, '0') <= 0) {
			throw serviceError('Sandbox futures protection filters are unavailable', 'FUTURES_EXCHANGE_STATE_UNKNOWN');
		}
		const validRange = (value, min, max, step) => (
			(!min || compareDecimals(min, '0') <= 0 || compareDecimals(value, min) >= 0)
			&& (!max || compareDecimals(max, '0') <= 0 || compareDecimals(value, max) <= 0)
			&& (!step || compareDecimals(step, '0') <= 0 || isDecimalMultiple(value, step))
		);
		const marketLot = filters.get('MARKET_LOT_SIZE');
		if (!validRange(stopPrice, price.minPrice, price.maxPrice, price.tickSize)
			|| !validRange(quantity, lot.minQty, lot.maxQty, lot.stepSize)
			|| (marketLot && !validRange(quantity, marketLot.minQty, marketLot.maxQty, marketLot.stepSize))) {
			throw requestError('Protective order violates sandbox futures price or quantity filters', 'FUTURES_FILTER_INVALID');
		}
	}

	function sanitizeOrderResponse(response) {
		if (!response || typeof response !== 'object') return null;
		return Object.fromEntries(Object.entries({
			symbol: response.symbol,
			orderId: response.orderId,
			algoId: response.algoId,
			clientOrderId: response.clientOrderId,
			clientAlgoId: response.clientAlgoId,
			side: response.side,
			type: response.type,
			status: response.status,
			origQty: response.origQty,
			executedQty: response.executedQty,
			quantity: response.quantity,
			price: response.price,
			stopPrice: response.stopPrice,
			triggerPrice: response.triggerPrice,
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
			if (reservation.action === 'protect' && typeof client.postPrivate === 'function') {
				// Algo orders are reconciled through the algo query surface when
				// the ordinary order query cannot see them; fall through to the
				// coverage verification below either way.
				order = await withTimeout(client.getOrder({
					symbol: config.symbol,
					origClientOrderId: reservation.clientOrderId,
				}), config.timeoutMs).catch(() => null);
			} else {
				order = await withTimeout(client.getOrder({
					symbol: config.symbol,
					origClientOrderId: reservation.clientOrderId,
				}), config.timeoutMs);
			}
		} catch (error) {
			if (isUnknownOrderError(error)) {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
				throw serviceError('Sandbox futures order could not be reconciled; do not retry with a new idempotency key', 'FUTURES_ORDER_UNCONFIRMED');
			}
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
			throw serviceError('Sandbox futures order status is unknown; reconcile before retrying', 'FUTURES_ORDER_UNCONFIRMED');
		}
		const current = await assertExchangeState(client, config).catch(() => null);
		if (reservation.action === 'open_short' && entryCanRelease(order, current)) {
			await storage.endEntry({ symbol: reservation.symbol, clientOrderId: reservation.clientOrderId });
		}
		const expectedQuantity = current && current.amount < 0 ? String(Math.abs(current.amount)) : undefined;
		return {
			success: true,
			sandbox: true,
			environment: 'sandbox',
			replayed: true,
			action: reservation.action,
			order: sanitizeOrderResponse(order),
			protection: await verifyProtection(client, config, { expectedQuantity }),
		};
	}

	function entryCanRelease(order, state) {
		if (!['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED'].includes(String(order?.status || '').toUpperCase())) return false;
		const executed = parseDecimalString(order.executedQty);
		if (executed === null) return false;
		return compareDecimals(executed, '0') === 0 || Boolean(state && state.amount < 0);
	}

	// Operator-confirmed recovery for a terminal entry whose claim automatic
	// release deliberately retained (a filled order reading flat is
	// indistinguishable from delayed position visibility). Unlike the
	// automatic paths, this verifies the exchange facts first — terminal
	// entry order with a known executed quantity and a currently flat
	// position — and only then releases the durable claim. AMBIGUOUS
	// reservations stay on the reconciliation path.
	async function releaseTerminalEntryClaim(reservationId, { notes } = {}) {
		const config = getConfig();
		assertExecutionAllowed(config);
		if (!/^[a-f0-9]{64}$/i.test(String(reservationId || ''))) {
			throw requestError('reservationId must be a SHA-256 hash', 'INVALID_REQUEST', 400);
		}
		if (typeof storage.getReservationByHash !== 'function' || typeof storage.releaseTerminalEntryClaim !== 'function') {
			throw serviceError('Sandbox futures durable reservation is unavailable; refusing release', 'FUTURES_RESERVATION_UNAVAILABLE');
		}
		const mapStorageError = (error) => {
			if (error instanceof FuturesSandboxStorageError && error.code === 'FUTURES_RELEASE_NOT_ELIGIBLE') {
				return requestError(error.message, error.code, 409);
			}
			return serviceError('Sandbox futures durable reservation is unavailable; refusing release', 'FUTURES_RESERVATION_UNAVAILABLE');
		};
		let reservation;
		try {
			reservation = await storage.getReservationByHash(reservationId);
		} catch (error) {
			throw mapStorageError(error);
		}
		if (!reservation) return { outcome: 'not_found', reservationId };
		if (reservation.action !== 'open_short') {
			throw requestError('Only an open_short entry reservation can release an entry claim', 'FUTURES_RELEASE_NOT_ELIGIBLE', 409);
		}
		const reservationState = reservation.existingState || reservation.state;
		if (reservationState === 'AMBIGUOUS') {
			throw requestError('Ambiguous reservations must be resolved through reconciliation before any entry claim release', 'FUTURES_RELEASE_NOT_ELIGIBLE', 409);
		}
		if (!['SUBMITTED', 'COMPLETED'].includes(reservationState)) {
			throw requestError('Only a submitted or completed entry reservation can release its entry claim', 'FUTURES_RELEASE_NOT_ELIGIBLE', 409);
		}
		const client = resolveClient(config);
		let order;
		try {
			order = await withTimeout(client.getOrder({
				symbol: config.symbol,
				origClientOrderId: reservation.clientOrderId,
			}), config.timeoutMs);
		} catch {
			throw serviceError('Sandbox futures entry order status is unknown; reconcile before releasing', 'FUTURES_ORDER_UNCONFIRMED');
		}
		if (!['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED'].includes(String(order?.status || '').toUpperCase())) {
			throw requestError('The entry order is not terminal; its entry claim is retained', 'FUTURES_RELEASE_NOT_ELIGIBLE', 409);
		}
		if (parseDecimalString(order.executedQty) === null) {
			throw serviceError('Sandbox futures entry executed quantity is unknown; reconcile before releasing', 'FUTURES_ORDER_UNCONFIRMED');
		}
		const exchangeState = await assertExchangeState(client, config);
		if (exchangeState.amount !== 0) {
			throw requestError('The sandbox position is not flat; its entry claim is retained', 'FUTURES_RELEASE_NOT_ELIGIBLE', 409);
		}
		try {
			const outcome = await storage.releaseTerminalEntryClaim(reservationId, { notes });
			return {
				success: true,
				sandbox: true,
				environment: 'sandbox',
				action: 'release_entry_claim',
				...outcome,
			};
		} catch (error) {
			throw mapStorageError(error);
		}
	}

	async function executeOrderInner(action, body, suppliedKey) {
		const config = getConfig();
		assertExecutionAllowed(config);
		const request = normalizeRequest(body, action);
		const fingerprint = requestFingerprint(request);
		const client = resolveClient(config);

		// Durable retries reconcile BEFORE position preconditions: after a
		// successful entry the account is no longer flat, and after a close it
		// is no longer short — neither may mask the existing reservation.
		let key;
		let clientOrderId;
		if (!request.dryRun) {
			key = hasValue(suppliedKey) ? String(suppliedKey).trim() : undefined;
			if (!key && !hasValue(request.clientOrderId)) {
				throw requestError('Live sandbox futures orders require an idempotency key', 'FUTURES_IDEMPOTENCY_REQUIRED');
			}
			clientOrderId = request.clientOrderId || deriveFuturesClientOrderId(key, 'entry');
			if (typeof storage.getReservation === 'function') {
				let existing = null;
				try {
					existing = await storage.getReservation(key || clientOrderId);
				} catch (error) {
					if (error instanceof FuturesSandboxStorageError) {
						throw serviceError('Sandbox futures durable reservation is unavailable; refusing to submit', 'FUTURES_RESERVATION_UNAVAILABLE');
					}
					throw error;
				}
				if (existing) {
					return reconcileExisting(client, config, existing, fingerprint);
				}
			}
		}

		const state = await assertExchangeState(client, config, {
			requireFlat: action === 'open_short',
			requireShort: action === 'close_short' || action === 'protect',
		});
		const { params, notional, size } = buildOrderParams(request, undefined, state);
		// Exposure cap applies only to exposure-increasing entries. A short
		// that grew beyond the cap through price movement must still be
		// closable and protectable (reduce-only, owned-quantity bounded).
		if (action === 'open_short') assertExposure(config, notional);
		if (action === 'open_short' || action === 'protect') assertProtectiveFilters(state.info, size, request.stopPrice);
		if ((action === 'open_short' || action === 'protect') && request.stopPrice) {
			const reference = state.markPrice ?? finiteOrNull(state.position.entryPrice);
			if ((reference !== null && compareDecimals(request.stopPrice, String(reference)) <= 0)
				|| (action === 'open_short' && request.price && compareDecimals(request.stopPrice, request.price) <= 0)) {
				throw requestError('A short protective stop must sit above the entry/mark price', 'FUTURES_STOP_SIDE_INVALID');
			}
		}
		// Exchange-filter validation runs before dry-run return, reservation and
		// submission alike, so neither a live nor a previewed entry can pair a
		// fillable order with an unplaceable protective stop.
		if (request.stopPrice) validatePriceAgainstFilter(request.stopPrice, state.info, 'stopPrice');
		if (request.price) validatePriceAgainstFilter(request.price, state.info, 'price');

		if (request.dryRun) {
			const protectionPlan = action === 'open_short' ? {
				type: 'STOP_MARKET',
				algoType: 'CONDITIONAL',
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

		// Serialize entries across requests and replicas: a durable claim plus
		// a pre-submit flat revalidation. A second entry (any key) while one is
		// in flight fails closed instead of doubling exposure.
		let entryClaimed = false;
		if (action === 'open_short') {
			try {
				if (typeof storage.beginEntry !== 'function' || typeof storage.endEntry !== 'function') throw new Error('entry claims unavailable');
				await storage.beginEntry({ symbol: request.symbol, clientOrderId });
				entryClaimed = true;
			} catch (error) {
				if (error && (error.code === 'FUTURES_ENTRY_IN_PROGRESS' || error.statusCode === 409)) {
					await storage.updateReservation({ keyHash: reservation.keyHash, state: 'REJECTED', errorCode: 'FUTURES_ENTRY_IN_PROGRESS' }).catch(() => {});
					throw requestError('Another sandbox futures entry is already in progress for this symbol', 'FUTURES_ENTRY_IN_PROGRESS', 409);
				}
				throw serviceError('Sandbox futures entry claim is unavailable; refusing to submit', 'FUTURES_RESERVATION_UNAVAILABLE');
			}
			try {
				await assertExchangeState(client, config, { requireFlat: true });
			} catch (error) {
				if (entryClaimed) await releaseEntryClaim(request.symbol, clientOrderId);
				throw error;
			}
		}

		async function releaseEntryClaim(symbol, id) {
			if (typeof storage.endEntry === 'function') {
				await storage.endEntry({ symbol, clientOrderId: id }).catch(() => {});
			}
		}

		// Re-check the gate immediately before the signed request: pause or a
		// credential rotation discovered during validation must fail closed.
		assertExecutionAllowed(getConfig());
		// Competing reduce-only exits are reconciled BEFORE submission so two
		// closes can never race on the same owned short. The reduce-only flag is
		// the second, exchange-enforced boundary. Cancelled stops are retained
		// so protection can be restored if the replacement action fails or
		// leaves a remainder position open.
		const cancelledStops = (action === 'close_short' || action === 'protect')
			? await cancelSiblingExits(client, config, clientOrderId)
			: [];
		const submitParams = { ...params, newClientOrderId: clientOrderId };
		let response;
		try {
			if (action === 'protect') {
				response = await submitProtectiveStop(client, config, {
					quantity: size,
					stopPrice: request.stopPrice,
					clientAlgoId: clientOrderId,
				});
			} else {
				response = await withTimeout(client.submitNewOrder(submitParams), config.timeoutMs);
			}
		} catch (error) {
			if (isDefinitiveRejection(error)) {
				if (entryClaimed) await releaseEntryClaim(request.symbol, clientOrderId);
				if (cancelledStops.length > 0) {
					await restoreProtection(client, config, cancelledStops);
				}
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'REJECTED', errorCode: 'FUTURES_ORDER_REJECTED' }).catch(() => {});
				throw requestError('Binance rejected the sandbox futures order', 'FUTURES_ORDER_REJECTED');
			}
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
			throw serviceError('Sandbox futures order was accepted or may have been accepted; reconcile before retrying', 'FUTURES_ORDER_UNCONFIRMED');
		}
		const acknowledged = response && (response.orderId !== undefined || response.algoId !== undefined || response.clientAlgoId !== undefined);
		if (!acknowledged) {
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
			throw serviceError('Sandbox futures returned an incomplete order response; reconcile before retrying', 'FUTURES_ORDER_UNCONFIRMED');
		}
		const responseOrderId = response.orderId ?? response.algoId;
		await storage.updateReservation({ keyHash: reservation.keyHash, state: 'SUBMITTED', orderId: responseOrderId }).catch(() => {});

		const executedQty = action === 'protect'
			? size
			: (parseDecimalString(response.executedQty ?? '0') || '0');
		const fullyFilled = action === 'protect' || response.status === 'FILLED' || compareDecimals(executedQty, size) >= 0;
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

		if (entryClaimed) {
			const afterEntry = await assertExchangeState(client, config).catch(() => null);
			if (entryCanRelease(response, afterEntry)) await releaseEntryClaim(request.symbol, clientOrderId);
		}

		if (action === 'close_short') {
			result.siblingExitsCancelled = cancelledStops.length;
			const after = await assertExchangeState(client, config).catch(() => null);
			result.positionAfter = after ? { side: after.amount < 0 ? 'SHORT' : 'FLAT', quantity: parseDecimalString(after.position.positionAmt) } : { side: 'unknown', quantity: null };
			if (after && after.amount < 0) {
				// Remainder still open (partial close): re-establish a stop sized
				// to the remaining quantity at the largest cancelled stop price.
				const remaining = String(Math.abs(after.amount));
				const stopPrices = cancelledStops.map((s) => s.stopPrice).filter(Boolean);
				const restorePrice = request.stopPrice || stopPrices.sort((a, b) => (compareDecimals(a, b) || 0))[stopPrices.length - 1];
				if (restorePrice) {
					try {
						await submitProtectiveStop(client, config, {
							quantity: remaining,
							stopPrice: restorePrice,
							clientAlgoId: deriveFuturesClientOrderId(`${key || clientOrderId}-restore`, 'protect'),
						});
						result.protectionRestored = true;
					} catch {
						result.protectionRestored = false;
					}
				}
				result.protection = await verifyProtection(client, config, { expectedQuantity: remaining });
			} else {
				result.protection = { status: 'not_applicable', orders: [] };
			}
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'COMPLETED' }).catch(() => {});
			return result;
		}

		if (action === 'open_short' && fullyFilled) {
			const protectionClientAlgoId = deriveFuturesClientOrderId(key, 'protect');
			try {
				const protectionOrder = await submitProtectiveStop(client, config, {
					quantity: executedQty,
					stopPrice: request.stopPrice,
					clientAlgoId: protectionClientAlgoId,
				});
				const protectionAck = protectionOrder && (protectionOrder.orderId !== undefined || protectionOrder.algoId !== undefined || protectionOrder.clientAlgoId !== undefined);
				result.protection = {
					status: protectionAck ? 'protected' : 'unprotected',
					order: sanitizeOrderResponse(protectionOrder),
					reason: protectionAck ? undefined : 'protective stop was not acknowledged',
				};
				if (!protectionAck) result.requiresAttention = true;
			} catch (error) {
				await storage.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' }).catch(() => {});
				result.protection = {
					status: 'unprotected',
					reason: isDefinitiveRejection(error) ? 'protective stop was rejected' : 'protective stop status is unknown; reconcile before retrying',
				};
				result.requiresAttention = true;
			}
			if (result.protection.status === 'protected') {
				// Verify coverage against the actual filled quantity rather than
				// trusting the submission acknowledgement alone.
				const verified = await verifyProtection(client, config, { expectedQuantity: executedQty });
				if (verified.status !== 'protected') {
					result.protection = verified;
					result.requiresAttention = true;
				} else {
					result.protection = verified;
				}
			}
		} else if (action === 'open_short') {
			result.protection = {
				status: 'unprotected',
				reason: 'short entry is not fully filled; no protective stop placed for the partial quantity',
			};
			result.requiresAttention = true;
		} else if (action === 'protect') {
			// Coverage is judged against the whole owned short, not the size of
			// the stop just placed: a smaller replacement stop must not read as
			// full protection.
			result.protection = await verifyProtection(client, config, {
				expectedQuantity: String(Math.abs(state.amount)),
			});
			if (result.protection.status !== 'protected') result.requiresAttention = true;
		}

		if (!result.requiresAttention) {
			await storage.updateReservation({ keyHash: reservation.keyHash, state: 'COMPLETED' }).catch(() => {});
		}
		return result;
	}

	async function executeOrder(action, body, suppliedKey) {
		if (action === 'open_short') {
			const run = entryChain.then(() => executeOrderInner(action, body, suppliedKey));
			// Keep the chain alive without masking the caller's outcome.
			entryChain = run.then(() => undefined, () => undefined);
			return run;
		}
		return executeOrderInner(action, body, suppliedKey);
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
		releaseTerminalEntryClaim(reservationId, options) {
			return releaseTerminalEntryClaim(reservationId, options);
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
