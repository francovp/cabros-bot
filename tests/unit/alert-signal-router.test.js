'use strict';

jest.mock('binance', () => ({ MainClient: jest.fn() }));

const mockPlaceOrder = jest.fn();
const mockGetSellableQuantity = jest.fn();
const mockGetAveragePrice = jest.fn();
const mockCancelOpenProtectiveOrders = jest.fn();
const mockReserveAutoTrade = jest.fn();
const mockFinishAutoTrade = jest.fn();
const mockGetDurableHtfState = jest.fn();
const mockAnalyzeSymbol = jest.fn();
const mockGetPauseState = jest.fn();

jest.mock('../../src/services/trading/TradingControlService', () => ({
	tradingControlService: { getPauseState: (...args) => mockGetPauseState(...args) },
}));

jest.mock('../../src/services/trading/AutoTradeReservationService', () => ({
	reserveAutoTrade: (...args) => mockReserveAutoTrade(...args),
	finishAutoTrade: (...args) => mockFinishAutoTrade(...args),
	getDurableHtfState: (...args) => mockGetDurableHtfState(...args),
}));

jest.mock('../../src/services/marketData/NativeMarketAnalysisService', () => ({
	nativeMarketAnalysisService: {
		analyzeSymbol: (...args) => mockAnalyzeSymbol(...args),
	},
}));

jest.mock('../../src/services/trading/BinanceOrderService', () => {
	const actual = jest.requireActual('../../src/services/trading/BinanceOrderService');
	return {
		binanceOrderService: {
			placeOrder: (...args) => mockPlaceOrder(...args),
			getSellableQuantity: (...args) => mockGetSellableQuantity(...args),
			getAveragePrice: (...args) => mockGetAveragePrice(...args),
			cancelOpenProtectiveOrders: (...args) => mockCancelOpenProtectiveOrders(...args),
		},
		getConfig: () => mockConfig,
		sellableQuantity: actual.sellableQuantity,
		multiplyDecimals: actual.multiplyDecimals,
		formatDecimalParts: actual.formatDecimalParts,
	};
});

const mockRecordOutcome = jest.fn();
jest.mock('../../src/services/trading/autoTradeOutcomeRecorder', () => ({
	recordAutoTradeOutcome: (...args) => mockRecordOutcome(...args),
}));

jest.mock('../../src/services/monitoring/SentryService', () => ({
	captureRuntimeError: jest.fn(),
	captureExternalFailure: jest.fn(),
	captureRuntimeMessage: jest.fn(),
}));

const {
	routeAlertToOrder,
	deriveOrderIntent,
	buildAutoTradeKey,
	buildExecutionFingerprint,
	getAutoTradeConfig,
	__resetForTesting,
} = require('../../src/services/trading/AlertSignalRouter');
const realRouteAlertToOrder = routeAlertToOrder;
const gate = require('../../src/services/trading/AutoTradeExecutionGate');
const { waitForBackgroundTasks } = require('../../src/lib/backgroundTaskTracker');

const TRADING_ENV_KEYS = [
	'ENABLE_AUTO_TRADE',
	'AUTO_TRADE_DRY_RUN',
	'AUTO_TRADE_MAX_NOTIONAL',
	'AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL',
	'AUTO_TRADE_SELL_REQUIRE_SENTIMENT',
	'AUTO_TRADE_MIN_ABS_SENTIMENT',
	'AUTO_TRADE_MIN_CONFIDENCE',
	'AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE',
	'AUTO_TRADE_COOLDOWN_BARS',
	'AUTO_TRADE_FLIP_COOLDOWN_BARS',
	'AUTO_TRADE_REQUIRE_HTF_ALIGNMENT',
	'AUTO_TRADE_HTF_NATIVE_FALLBACK',
	'AUTO_TRADE_RISK_PER_TRADE_QUOTE',
	'AUTO_TRADE_MIN_RISK_REWARD',
	'AUTO_TRADE_FEE_BPS_PER_LEG',
	'AUTO_TRADE_STOP_SLIPPAGE_BPS',
	'AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT',
	'AUTO_TRADE_STOP_LIMIT_OFFSET_BPS',
	'AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS',
	'ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION',
	'ENABLE_AUTO_TRADE_POLICY_GATE',
	'AUTO_TRADE_POLICY_JSON',
	'ENABLE_BINANCE_TRADING',
	'BINANCE_API_KEY',
	'BINANCE_API_SECRET',
	'BINANCE_TRADING_ALLOWED_SYMBOLS',
	'BINANCE_TRADING_MAX_NOTIONAL',
	'BINANCE_TRADING_ENV',
];

let originalEnv;
let mockConfig;

beforeEach(() => {
	originalEnv = {};
	for (const key of TRADING_ENV_KEYS) originalEnv[key] = process.env[key];
	for (const key of TRADING_ENV_KEYS) delete process.env[key];

	mockConfig = {
		enabled: true,
		configured: true,
		environment: 'testnet',
		allowedSymbols: ['BTCUSDT', 'ETHUSDT'],
		maxNotional: 1000,
	};
	process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'false';

	mockPlaceOrder.mockReset();
	mockGetSellableQuantity.mockReset();
	mockCancelOpenProtectiveOrders.mockReset();
	mockReserveAutoTrade.mockReset();
	mockFinishAutoTrade.mockReset();
	mockGetDurableHtfState.mockReset();
	mockGetDurableHtfState.mockResolvedValue({ found: false, unavailable: false });
	mockAnalyzeSymbol.mockReset();
	mockAnalyzeSymbol.mockResolvedValue({ supported: true, status: 'ok', recommendation: 'NEUTRAL' });
	mockGetPauseState.mockReset();
	mockGetPauseState.mockResolvedValue({ paused: false, unavailable: false });
	mockRecordOutcome.mockReset();
	mockRecordOutcome.mockResolvedValue(undefined);
	mockReserveAutoTrade.mockResolvedValue({ state: 'reserved' });
	mockFinishAutoTrade.mockResolvedValue(true);
	mockCancelOpenProtectiveOrders.mockResolvedValue({ cancelled: 0, orders: [] });
	mockGetSellableQuantity.mockResolvedValue({
		symbol: 'BTCUSDT',
		sellable: true,
		quantity: '0.015',
		freeBalance: '0.0154',
		lockedBalance: '0',
		stepSize: '0.001',
		reason: null,
	});
	mockGetAveragePrice.mockReset();
	mockGetAveragePrice.mockResolvedValue({ symbol: 'BTCUSDT', price: '50000' });
	mockPlaceOrder.mockResolvedValue({
		success: true,
		dryRun: true,
		environment: 'testnet',
		order: { orderId: 111, symbol: 'BTCUSDT', side: 'BUY', status: 'FILLED' },
	});
	__resetForTesting();
	gate.resetExecutionGateForTesting();
});

afterEach(() => {
	for (const key of TRADING_ENV_KEYS) {
		if (originalEnv[key] === undefined) delete process.env[key];
		else process.env[key] = originalEnv[key];
	}
});

function enableLiveAutoTrade() {
	process.env.ENABLE_AUTO_TRADE = 'true';
	process.env.AUTO_TRADE_DRY_RUN = 'false';
	process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'true';
}

function buyAlert(overrides = {}) {
	return {
		text: 'BINANCE:BTCUSDT 1h COMPRA',
		enriched: {
			sentiment: 'BULLISH',
			sentiment_score: 0.8,
			current_price: 50000,
			...(overrides.enriched || {}),
		},
	};
}

function buyParsed(overrides = {}) {
	return {
		exchange: 'BINANCE',
		symbol: 'BTCUSDT',
		rawTimeframe: '1H',
		timeframe: '1h',
		side: 'BUY',
		...(overrides || {}),
	};
}

describe('getAutoTradeConfig', () => {
	it('is disabled with dry-run safe defaults when nothing is configured', () => {
		const config = getAutoTradeConfig();
		expect(config.enabled).toBe(false);
		expect(config.dryRun).toBe(true);
		expect(config.maxNotional).toBe(100);
		expect(config.minAbsSentiment).toBe(0.3);
		expect(config.cooldownBars).toBe(1);
	});

	it('falls back to defaults for malformed numeric values', () => {
		process.env.AUTO_TRADE_MAX_NOTIONAL = 'not-a-number';
		process.env.AUTO_TRADE_COOLDOWN_BARS = '-3';
		process.env.AUTO_TRADE_MIN_ABS_SENTIMENT = '5';
		const config = getAutoTradeConfig();
		expect(config.maxNotional).toBe(100);
		expect(config.cooldownBars).toBe(1);
		expect(config.minAbsSentiment).toBe(0.3);
	});

	it('clamps cooldown bars to the documented 1-10 range', () => {
		process.env.AUTO_TRADE_COOLDOWN_BARS = '99';
		expect(getAutoTradeConfig().cooldownBars).toBe(10);
	});
});

describe('buildAutoTradeKey', () => {
	it('namespaces the key and preserves side so opposite flips are independent', () => {
		const buy = buildAutoTradeKey({ exchange: 'binance', symbol: 'btcusdt', timeframe: '1H', side: 'buy' });
		const sell = buildAutoTradeKey({ exchange: 'binance', symbol: 'btcusdt', timeframe: '1H', side: 'SELL' });
		expect(buy).toBe('autotrade|BINANCE|BTCUSDT|1h|BUY');
		expect(sell).toBe('autotrade|BINANCE|BTCUSDT|1h|SELL');
		expect(buy).not.toBe(sell);
	});

	it('returns null without a symbol or side', () => {
		expect(buildAutoTradeKey({ symbol: null, side: 'BUY' })).toBeNull();
		expect(buildAutoTradeKey({ symbol: 'BTCUSDT', side: null })).toBeNull();
	});
});

describe('deriveOrderIntent', () => {
	const config = { dryRun: true, maxNotional: 100, minAbsSentiment: 0.3, cooldownBars: 1, requireRepeatSuppression: false, requireProtectiveExit: false };

	it('derives a bounded MARKET BUY from an enriched bullish alert', () => {
		const intent = deriveOrderIntent({ alert: buyAlert(), parsed: buyParsed(), config });
		expect(intent.skip).toBeUndefined();
		expect(intent.side).toBe('BUY');
		expect(intent.order).toMatchObject({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: 100, dryRun: true, origin: 'auto_trade' });
	});

	it('never exceeds the Binance trading notional cap', () => {
		mockConfig.maxNotional = 25;
		const intent = deriveOrderIntent({ alert: buyAlert(), parsed: buyParsed(), config: { ...config, maxNotional: 5000 } });
		expect(intent.order.quoteOrderQty).toBe(25);
	});

	it('skips alerts below the sentiment threshold', () => {
		const intent = deriveOrderIntent({
			alert: buyAlert({ enriched: { sentiment_score: 0.1 } }),
			parsed: buyParsed(),
			config,
		});
		expect(intent.skip).toBe('SENTIMENT_BELOW_THRESHOLD');
	});

	it('rejects a bearish score for a BUY signal', () => {
		const intent = deriveOrderIntent({
			alert: buyAlert({ enriched: { sentiment_score: -0.9 } }),
			parsed: buyParsed(),
			config,
		});
		expect(intent.skip).toBe('SENTIMENT_DIRECTION_MISMATCH');
	});

	it('rejects a missing score even when the configured threshold is zero', () => {
		const alert = buyAlert();
		delete alert.enriched.sentiment_score;
		const intent = deriveOrderIntent({ alert, parsed: buyParsed(), config: { ...config, minAbsSentiment: 0 } });
		expect(intent.skip).toBe('SENTIMENT_SCORE_REQUIRED');
	});

	it('refuses to guess a side when the signal was not parsed', () => {
		const intent = deriveOrderIntent({ alert: buyAlert(), parsed: { symbol: 'BTCUSDT' }, config });
		expect(intent.skip).toBe('NO_PARSED_SIDE');
	});

	it('derives a balance-lookup MARKET SELL intent for bearish SELL signals', () => {
		const intent = deriveOrderIntent({
			alert: buyAlert({ enriched: { sentiment_score: -0.9 } }),
			parsed: buyParsed({ side: 'SELL' }),
			config,
		});
		expect(intent).toMatchObject({
			symbol: 'BTCUSDT',
			side: 'SELL',
			needsBalanceLookup: true,
			currentPrice: 50000,
			maxNotional: null,
			order: {
				symbol: 'BTCUSDT',
				side: 'SELL',
				type: 'MARKET',
				origin: 'auto_trade',
				dryRun: true,
			},
		});
	});

	it('requires an observed price', () => {
		const intent = deriveOrderIntent({
			alert: { text: 'x', enriched: { sentiment_score: 0.8 } },
			parsed: buyParsed(),
			config,
		});
		expect(intent.skip).toBe('NO_CURRENT_PRICE');
	});

	it('skips un-enriched alerts', () => {
		expect(deriveOrderIntent({ alert: { text: 'x' }, parsed: buyParsed(), config }).skip)
			.toBe('NO_ENRICHED_ALERT');
	});
});

describe('routeAlertToOrder', () => {
	it('is a no-op when auto-trade is disabled', async () => {
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		expect(result).toEqual({ executed: false, reason: 'AUTO_TRADE_DISABLED' });
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('is a no-op when Binance trading is enabled but unconfigured', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		mockConfig.configured = false;
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		expect(result.reason).toBe('BINANCE_TRADING_NOT_CONFIGURED');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('submits a dry-run order and reports the outcome', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		expect(result.executed).toBe(true);
		expect(result.dryRun).toBe(true);
		expect(result.orderId).toBe(111);
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		const [body, options] = mockPlaceOrder.mock.calls[0];
		expect(body.dryRun).toBe(true);
		// Signal-derived, NOT request-derived: see the regression test below.
		expect(options.idempotencyKey).toBe('auto-trade:autotrade|BINANCE|BTCUSDT|1h|BUY');
	});

	it('refuses a live order on an unresolvable timeframe', async () => {
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: buyParsed({ timeframe: '3m' }),
			requestId: 'r1',
		});
		expect(result.reason).toBe('UNKNOWN_TIMEFRAME_CANNOT_DEDUPLICATE');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('refuses a live order when the raw timeframe normalizes to a supported fallback', async () => {
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: buyParsed({ rawTimeframe: '3M', timeframe: '1h' }),
			requestId: 'r1',
		});
		expect(result.reason).toBe('UNKNOWN_TIMEFRAME_CANNOT_DEDUPLICATE');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('refuses a live order when process-wide repeat suppression is off', async () => {
		enableLiveAutoTrade();
		process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'false';
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		expect(result.reason).toBe('LIVE_ORDER_REQUIRES_REPEAT_SUPPRESSION');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('submits a live order when repeat suppression is on and timeframe resolves', async () => {
		enableLiveAutoTrade();
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 222 },
		});
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123', requestId: 'r1' });
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder.mock.calls[0][0].dryRun).toBe(false);
		expect(mockReserveAutoTrade).toHaveBeenCalledTimes(1);
		expect(mockFinishAutoTrade).toHaveBeenCalledWith(expect.any(Object), 'submitted', { orderId: 222 });
	});

	it.each([['D', '1D'], ['W', '1W'], ['M', '1M']])('accepts a canonical %s live timeframe', async (rawTimeframe, timeframe) => {
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: buyAlert(), parsed: buyParsed({ rawTimeframe, timeframe }), signalId: `bar-${rawTimeframe}`,
		});
		expect(result.reason).toBe('ORDER_PENDING');
		expect(mockReserveAutoTrade).toHaveBeenCalledWith(`bar-${rawTimeframe}`, expect.any(String), {
			cooldownKey: `autotrade|BINANCE|BTCUSDT|${timeframe.toLowerCase()}|BUY`,
			cooldownMs: expect.any(Number),
		});
		await waitForBackgroundTasks();
	});

	it('honors a shared cooldown reservation from another replica', async () => {
		enableLiveAutoTrade();
		mockReserveAutoTrade.mockResolvedValue({ state: 'cooldown' });
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-124' });
		expect(result.reason).toBe('COOLDOWN_ACTIVE');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('requires a stable occurrence ID for live execution', async () => {
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		expect(result.reason).toBe('SIGNAL_ID_REQUIRED');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('refuses live Binance execution for a signal from another exchange', async () => {
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: buyAlert(), parsed: buyParsed({ exchange: 'COINBASE' }), signalId: 'bar-123',
		});
		expect(result.reason).toBe('EXCHANGE_NOT_SUPPORTED');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('does not resubmit an occurrence reserved by another replica', async () => {
		enableLiveAutoTrade();
		mockReserveAutoTrade.mockResolvedValue({ state: 'duplicate', status: 'pending' });
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123' });
		expect(result.reason).toBe('SIGNAL_ALREADY_RESERVED');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('uses distinct Binance client-order keys for later occurrences', async () => {
		enableLiveAutoTrade();
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123' });
		await waitForBackgroundTasks();
		__resetForTesting();
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-124' });
		await waitForBackgroundTasks();
		const keys = mockPlaceOrder.mock.calls.map((call) => call[1].idempotencyKey);
		expect(new Set(keys).size).toBe(2);
	});

	it('responds while Binance submission is still pending', async () => {
		enableLiveAutoTrade();
		let finish;
		mockPlaceOrder.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123' });
		expect(result.reason).toBe('ORDER_PENDING');
		finish({ success: true, dryRun: false, order: { orderId: 222 } });
		await waitForBackgroundTasks();
	});

	it('retains an ambiguous live reservation for reconciliation', async () => {
		enableLiveAutoTrade();
		mockPlaceOrder.mockRejectedValue(Object.assign(new Error('execution unknown'), { code: 'BINANCE_ORDER_STATUS_UNKNOWN' }));
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123' });
		expect(result.reason).toBe('ORDER_PENDING');
		await waitForBackgroundTasks();
		expect(mockFinishAutoTrade).toHaveBeenCalledWith(expect.any(Object), 'unknown', {
			errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
		});
	});

	it('fails closed when Firestore cannot reserve the occurrence', async () => {
		enableLiveAutoTrade();
		mockReserveAutoTrade.mockResolvedValue({ state: 'unavailable' });
		const result = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123' });
		expect(result.reason).toBe('DURABLE_RESERVATION_UNAVAILABLE');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('suppresses a duplicate signal within the cooldown window', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		const second = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r2' });
		expect(second.reason).toBe('COOLDOWN_ACTIVE');
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
	});

	// Regression: TradingView does not send x-request-id, so resolveRequestId()
	// mints a fresh UUID per delivery. A key built from requestId therefore
	// differed on every webhook retry, defeating placeOrder()'s
	// reconcile-before-submit and allowing a duplicate live order.
	it('derives the idempotency key from the signal, not the per-request id', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'req-A' });
		__resetForTesting(); // simulate a process restart, losing the cooldown
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'req-B' });

		const keys = mockPlaceOrder.mock.calls.map((call) => call[1].idempotencyKey);
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(1);
		expect(keys[0]).toBe('auto-trade:autotrade|BINANCE|BTCUSDT|1h|BUY');
	});

	it('issues a distinct idempotency key for a different signal', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		__resetForTesting();
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed({ timeframe: '4h' }), requestId: 'r1' });

		const keys = mockPlaceOrder.mock.calls.map((call) => call[1].idempotencyKey);
		expect(new Set(keys).size).toBe(2);
	});

	it('does not suppress an opposite-side flip', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		const flip = await routeAlertToOrder({
			alert: buyAlert({ enriched: { sentiment_score: -0.9 } }),
			parsed: buyParsed({ side: 'SELL' }),
			requestId: 'r2',
		});
		// SELL executes independently, proving the BUY cooldown did not match.
		expect(flip.executed).toBe(true);
		expect(flip.side).toBe('SELL');
		expect(mockPlaceOrder).toHaveBeenCalledTimes(2);
	});

	it('rejects symbols outside the operator allow-list', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const result = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: buyParsed({ symbol: 'SOLUSDT' }),
			requestId: 'r1',
		});
		expect(result.reason).toBe('SYMBOL_NOT_ALLOWED');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('fails open when the order service throws', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const error = Object.assign(new Error('Binance unavailable'), { code: 'BINANCE_ORDER_FAILED', statusCode: 502 });
		mockPlaceOrder.mockRejectedValue(error);
		await expect(routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' }))
			.resolves.toEqual({ executed: false, reason: 'ORDER_FAILED', code: 'BINANCE_ORDER_FAILED' });
	});

	it('does not record a cooldown when the order fails', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		mockPlaceOrder.mockRejectedValueOnce(new Error('boom'));
		await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r1' });
		const retry = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r2' });
		expect(retry.executed).toBe(true);
	});

	it('finishes reservation as ambiguous when live order status is unknown (#1466)', async () => {
		enableLiveAutoTrade();

		const mockReservation = { state: 'reserved', docRef: { update: jest.fn() }, signalId: 'sig-test-123' };
		mockReserveAutoTrade.mockResolvedValueOnce(mockReservation);

		const unknownError = Object.assign(new Error('Execution status unknown'), {
			code: 'BINANCE_ORDER_STATUS_UNKNOWN',
			statusCode: 503,
		});
		mockPlaceOrder.mockRejectedValueOnce(unknownError);

		const result = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: buyParsed(),
			requestId: 'r-live-unknown',
			signalId: 'sig-test-123',
		});

		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING', dryRun: false });
		await waitForBackgroundTasks();

		expect(mockFinishAutoTrade).toHaveBeenCalledWith(
			mockReservation,
			'unknown',
			expect.objectContaining({
				errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
			}),
		);
	});
	describe('post-submit outcome recording (#1494)', () => {
		it('records a submitted outcome after the reservation is finished', async () => {
			enableLiveAutoTrade();
			const reservation = { state: 'reserved', id: 'res-1' };
			mockReserveAutoTrade.mockResolvedValueOnce(reservation);
			mockPlaceOrder.mockResolvedValue({ success: true, dryRun: false, environment: 'live', order: { orderId: 9 } });
			await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'sig-1', requestId: 'r' });
			await waitForBackgroundTasks();
			expect(mockRecordOutcome).toHaveBeenCalledTimes(1);
			expect(mockRecordOutcome).toHaveBeenCalledWith(expect.objectContaining({
				status: 'submitted', reservation, signalId: 'sig-1',
			}));
		});

		it.each([
			['BINANCE_ORDER_STATUS_UNKNOWN', 'unknown'],
			['BINANCE_ORDER_REJECTED', 'failed'],
		])('records %s as %s', async (code, status) => {
			enableLiveAutoTrade();
			mockPlaceOrder.mockRejectedValueOnce(Object.assign(new Error('e'), { code }));
			await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), signalId: 'sig-2', requestId: 'r' });
			await waitForBackgroundTasks();
			expect(mockRecordOutcome).toHaveBeenCalledTimes(1);
			expect(mockRecordOutcome).toHaveBeenCalledWith(expect.objectContaining({ status }));
		});

		it('does not record anything for dry-run orders', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed(), requestId: 'r' });
			await waitForBackgroundTasks();
			expect(mockRecordOutcome).not.toHaveBeenCalled();
		});
	});

	describe('outcome-informed gating (#587)', () => {
		it('skips with NEGATIVE_EXPECTANCY_SUPPRESSED when annotation is suppressed (dry-run and live)', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			const suppressedAlert = {
				...buyAlert(),
				outcomeAnnotation: {
					exchange: 'BINANCE',
					symbol: 'BTCUSDT',
					side: 'BUY',
					setupType: 'breakout',
					windowLabel: '30d',
					sampleSize: 14,
					hitRatePercent: 21,
					expectancyR: -0.42,
					suppressed: true,
					suppressionReason: 'negative_expectancy',
				},
			};

			const dryRes = await routeAlertToOrder({ alert: suppressedAlert, parsed: buyParsed(), requestId: 'r-sup-dry' });
			expect(dryRes).toMatchObject({
				executed: false,
				reason: 'NEGATIVE_EXPECTANCY_SUPPRESSED',
				symbol: 'BTCUSDT',
				side: 'BUY',
				expectancySnapshot: expect.objectContaining({
					expectancyR: -0.42,
					sampleSize: 14,
					suppressed: true,
				}),
			});
			expect(mockPlaceOrder).not.toHaveBeenCalled();

			enableLiveAutoTrade();
			const liveRes = await routeAlertToOrder({
				alert: suppressedAlert,
				parsed: buyParsed(),
				requestId: 'r-sup-live',
				signalId: 'sig-sup-1',
			});
			expect(liveRes).toMatchObject({
				executed: false,
				reason: 'NEGATIVE_EXPECTANCY_SUPPRESSED',
			});
			expect(mockReserveAutoTrade).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
		});

		it('still trades in annotate mode and records expectancySnapshot in order provenance', async () => {
			enableLiveAutoTrade();
			const reservation = { state: 'reserved', id: 'res-ann-1' };
			mockReserveAutoTrade.mockResolvedValueOnce(reservation);
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'testnet',
				order: { orderId: 222, symbol: 'BTCUSDT', side: 'BUY', status: 'FILLED' },
			});
			const annotatedAlert = {
				...buyAlert({ enriched: { setup_type: 'breakout' } }),
				outcomeAnnotation: {
					exchange: 'BINANCE',
					symbol: 'BTCUSDT',
					side: 'BUY',
					setupType: 'breakout',
					windowLabel: '30d',
					sampleSize: 8,
					hitRatePercent: 50,
					expectancyR: 0.35,
					suppressed: false,
					suppressionReason: null,
				},
			};

			const res = await routeAlertToOrder({
				alert: annotatedAlert,
				parsed: buyParsed(),
				requestId: 'r-ann-live',
				signalId: 'sig-ann-1',
			});
			expect(res).toMatchObject({
				executed: false,
				reason: 'ORDER_PENDING',
				dryRun: false,
				expectancySnapshot: {
					exchange: 'BINANCE',
					symbol: 'BTCUSDT',
					side: 'BUY',
					setupType: 'breakout',
					windowLabel: '30d',
					sampleSize: 8,
					hitRatePercent: 50,
					expectancyR: 0.35,
					suppressed: false,
				},
			});
			await waitForBackgroundTasks();
			expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
			expect(mockRecordOutcome).toHaveBeenCalledWith(expect.objectContaining({
				status: 'submitted',
				expectancySnapshot: expect.objectContaining({
					expectancyR: 0.35,
					sampleSize: 8,
					setupType: 'breakout',
					suppressed: false,
				}),
			}));
		});

		it('includes expectancySnapshot in dry-run annotate mode result', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			const annotatedAlert = {
				...buyAlert(),
				outcomeAnnotation: {
					exchange: 'BINANCE',
					symbol: 'BTCUSDT',
					side: 'BUY',
					setupType: null,
					windowLabel: '30d',
					sampleSize: 6,
					hitRatePercent: 66,
					expectancyR: 0.5,
					suppressed: false,
					suppressionReason: null,
				},
			};
			const res = await routeAlertToOrder({ alert: annotatedAlert, parsed: buyParsed(), requestId: 'r-ann-dry' });
			expect(res).toMatchObject({
				executed: true,
				dryRun: true,
				expectancySnapshot: expect.objectContaining({
					expectancyR: 0.5,
					sampleSize: 6,
					suppressed: false,
				}),
			});
		});

		it('does not repeat outcome lookup when alert.outcomeAnnotationEvaluated is already true', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			const { outcomeAnnotationService } = require('../../src/services/alerts/outcomeAnnotationService');
			const enabledSpy = jest.spyOn(outcomeAnnotationService, 'isEnabled').mockReturnValue(true);
			const annotateSpy = jest.spyOn(outcomeAnnotationService, 'annotate');
			try {
				const evaluatedAlert = {
					...buyAlert(),
					outcomeAnnotationEvaluated: true,
				};
				const res = await routeAlertToOrder({ alert: evaluatedAlert, parsed: buyParsed(), requestId: 'r-eval-once' });
				expect(res.executed).toBe(true);
				expect(annotateSpy).not.toHaveBeenCalled();
			} finally {
				enabledSpy.mockRestore();
				annotateSpy.mockRestore();
			}
		});
	});

	describe('SELL balance-sized exits (#1495)', () => {
		function sellAlert(overrides = {}) {
			return buyAlert({
				enriched: {
					sentiment: 'BEARISH',
					sentiment_score: -0.85,
					current_price: 50000,
					...(overrides.enriched || {}),
				},
			});
		}

		function sellParsed(overrides = {}) {
			return buyParsed({ side: 'SELL', ...overrides });
		}

		it('executes a dry-run MARKET SELL sized to full free balance without cancelling live orders', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: true,
				environment: 'testnet',
				order: { orderId: 222, symbol: 'BTCUSDT', side: 'SELL', status: 'FILLED' },
			});

			const result = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-dry' });

			expect(result).toMatchObject({
				executed: true,
				symbol: 'BTCUSDT',
				side: 'SELL',
				dryRun: true,
				orderId: 222,
			});
			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockGetSellableQuantity).toHaveBeenCalledWith('BTCUSDT', undefined, {
				price: 50000,
				orderType: 'MARKET',
			});
			expect(mockPlaceOrder).toHaveBeenCalledWith(
				expect.objectContaining({
					symbol: 'BTCUSDT',
					side: 'SELL',
					type: 'MARKET',
					quantity: '0.015',
					dryRun: true,
					origin: 'auto_trade',
				}),
				{ idempotencyKey: 'auto-trade:autotrade|BINANCE|BTCUSDT|1h|SELL' },
			);
			expect(mockPlaceOrder.mock.calls[0][0].quoteOrderQty).toBeUndefined();
		});

		it('caps SELL requested quantity to AUTO_TRADE_MAX_NOTIONAL using provider price when AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL=true', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			process.env.AUTO_TRADE_MAX_NOTIONAL = '250';
			process.env.AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL = 'true';
			mockGetSellableQuantity
				.mockResolvedValueOnce({
					symbol: 'BTCUSDT',
					sellable: true,
					quantity: '0.015',
					freeBalance: '0.015',
					effectivePrice: '50000',
					reason: null,
				})
				.mockResolvedValueOnce({
					symbol: 'BTCUSDT',
					sellable: true,
					quantity: '0.005',
					freeBalance: '0.015',
					effectivePrice: '50000',
					reason: null,
				});

			await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-cap' });

			expect(mockGetSellableQuantity).toHaveBeenNthCalledWith(1, 'BTCUSDT', undefined, {
				orderType: 'MARKET',
			});
			expect(mockGetSellableQuantity).toHaveBeenNthCalledWith(2, 'BTCUSDT', '0.005', {
				price: 50000,
				orderType: 'MARKET',
			});
		});

		it('skips with NO_POSITION_TO_SELL when balance is zero or below step size', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0',
				freeBalance: '0',
				reason: 'ZERO_BALANCE',
			});

			const zeroRes = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-zero' });
			expect(zeroRes).toEqual({ executed: false, reason: 'NO_POSITION_TO_SELL' });
			expect(mockPlaceOrder).not.toHaveBeenCalled();

			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0',
				freeBalance: '0.0004',
				reason: 'BELOW_STEP_SIZE',
			});
			const dustRes = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-dust' });
			expect(dustRes).toEqual({ executed: false, reason: 'NO_POSITION_TO_SELL' });
			expect(mockPlaceOrder).not.toHaveBeenCalled();
		});

		it('skips with SELL_BELOW_MIN_NOTIONAL when position notional is below exchange minimum', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0.0001',
				freeBalance: '0.0001',
				reason: 'BELOW_MIN_NOTIONAL',
			});

			const res = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-min-notional' });
			expect(res).toEqual({ executed: false, reason: 'SELL_BELOW_MIN_NOTIONAL' });
			expect(mockPlaceOrder).not.toHaveBeenCalled();
		});

		it('fails closed for trading and open for alert delivery when balance lookup fails', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			const err = Object.assign(new Error('Binance balance query failed'), {
				code: 'BINANCE_BALANCE_QUERY_FAILED',
				statusCode: 502,
			});
			mockGetSellableQuantity.mockRejectedValueOnce(err);

			const res = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-bal-err' });
			expect(res).toEqual({
				executed: false,
				reason: 'BALANCE_UNAVAILABLE',
				code: 'BINANCE_BALANCE_QUERY_FAILED',
			});
			expect(mockPlaceOrder).not.toHaveBeenCalled();

			// Cooldown was not recorded, so a subsequent retry can succeed.
			const retry = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-bal-retry' });
			expect(retry.executed).toBe(true);
		});

		it('enforces SELL cooldown after a successful dry-run SELL', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			const first = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-1' });
			expect(first.executed).toBe(true);

			const second = await routeAlertToOrder({ alert: sellAlert(), parsed: sellParsed(), requestId: 'r-sell-2' });
			expect(second).toEqual({ executed: false, reason: 'COOLDOWN_ACTIVE' });
			expect(mockGetSellableQuantity).toHaveBeenCalledTimes(1);
		});

		it('cancels open protective orders, refreshes balance, and submits live MARKET SELL with reservation', async () => {
			enableLiveAutoTrade();
			mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 2, orders: [{ orderId: 901 }, { orderId: 902 }] });
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'testnet',
				order: { orderId: 333, symbol: 'BTCUSDT', side: 'SELL', status: 'FILLED', executedQty: '0.015', cummulativeQuoteQty: '750' },
			});

			const result = await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-live',
				signalId: 'sig-sell-live-1',
			});
			expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING', symbol: 'BTCUSDT', side: 'SELL', dryRun: false });

			await waitForBackgroundTasks();

			expect(mockReserveAutoTrade).toHaveBeenCalledWith(
				'sig-sell-live-1',
				expect.any(String),
				expect.objectContaining({ cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|SELL' }),
			);
			expect(mockCancelOpenProtectiveOrders).toHaveBeenCalledWith('BTCUSDT');
			expect(mockGetSellableQuantity).toHaveBeenNthCalledWith(1, 'BTCUSDT', undefined, {
				orderType: 'MARKET',
				refresh: true,
			});
			expect(mockGetSellableQuantity).toHaveBeenNthCalledWith(2, 'BTCUSDT', undefined, {
				orderType: 'MARKET',
				refresh: true,
			});
			expect(mockPlaceOrder).toHaveBeenCalledWith(
				expect.objectContaining({
					symbol: 'BTCUSDT',
					side: 'SELL',
					type: 'MARKET',
					quantity: '0.015',
					dryRun: false,
				}),
				{ idempotencyKey: 'auto-trade:sig-sell-live-1:autotrade|BINANCE|BTCUSDT|1h|SELL' },
			);
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'submitted',
				{ orderId: 333 },
			);
			expect(mockRecordOutcome).toHaveBeenCalledWith(expect.objectContaining({ status: 'submitted' }));
		});

		it('finishes live SELL reservation as failed when balance is zero after protective order check', async () => {
			enableLiveAutoTrade();
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0',
				freeBalance: '0',
				reason: 'ZERO_BALANCE',
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-live-empty',
				signalId: 'sig-sell-live-empty',
			});
			await waitForBackgroundTasks();

			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'failed',
				{ errorCode: 'NO_POSITION_TO_SELL' },
			);
			expect(mockRecordOutcome).toHaveBeenCalledWith(expect.objectContaining({
				status: 'failed',
				error: expect.objectContaining({ code: 'NO_POSITION_TO_SELL' }),
			}));
		});

		it('fails early with SELL_EXCEEDS_MAX_NOTIONAL without cancelling protective orders', async () => {
			enableLiveAutoTrade();
			mockConfig.maxNotional = 500;
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: true,
				quantity: '0.02',
				freeBalance: '0.02',
				estimatedNotional: '1000',
				reason: null,
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-live-max',
				signalId: 'sig-sell-live-max',
			});
			await waitForBackgroundTasks();

			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'failed',
				{ errorCode: 'SELL_EXCEEDS_MAX_NOTIONAL' },
			);
		});

		it('includes locked holdings in pre-cancellation maxNotional check', async () => {
			enableLiveAutoTrade();
			mockConfig.maxNotional = 500;
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0',
				freeBalance: '0',
				lockedBalance: '0.02',
				stepSize: '0.0001',
				minNotional: '5',
				effectivePrice: '50000',
				reason: 'ZERO_BALANCE',
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-locked-max',
				signalId: 'sig-sell-locked-max',
			});
			await waitForBackgroundTasks();

			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'failed',
				{ errorCode: 'SELL_EXCEEDS_MAX_NOTIONAL' },
			);
		});

		it('preserves open protective orders when AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL=true in live mode', async () => {
			enableLiveAutoTrade();
			process.env.AUTO_TRADE_MAX_NOTIONAL = '250';
			process.env.AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL = 'true';
			mockGetSellableQuantity
				.mockResolvedValueOnce({
					symbol: 'BTCUSDT',
					sellable: true,
					quantity: '0.015',
					freeBalance: '0.015',
					effectivePrice: '50000',
					reason: null,
				})
				.mockResolvedValueOnce({
					symbol: 'BTCUSDT',
					sellable: true,
					quantity: '0.005',
					freeBalance: '0.015',
					effectivePrice: '50000',
					reason: null,
				});
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'testnet',
				order: { orderId: 444, symbol: 'BTCUSDT', side: 'SELL', status: 'FILLED', executedQty: '0.005', cummulativeQuoteQty: '250' },
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-live-capped',
				signalId: 'sig-sell-live-capped',
			});
			await waitForBackgroundTasks();

			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockPlaceOrder).toHaveBeenCalledWith(
				expect.objectContaining({ symbol: 'BTCUSDT', side: 'SELL', quantity: '0.005' }),
				expect.any(Object),
			);
		});

		it('fails early with SELL_EXCEEDS_MAX_QTY without cancelling protective orders when holdings exceed exchange maxQty', async () => {
			enableLiveAutoTrade();
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: true,
				quantity: '0.01',
				freeBalance: '0.02',
				lockedBalance: '0',
				maxQty: '0.01',
				exceedsMaxQty: true,
				effectivePrice: '50000',
				reason: null,
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-max-qty',
				signalId: 'sig-sell-max-qty',
			});
			await waitForBackgroundTasks();

			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'failed',
				{ errorCode: 'SELL_EXCEEDS_MAX_QTY' },
			);
		});

		it('validates post-unlock minimums before cancelling protective orders when balance is locked', async () => {
			enableLiveAutoTrade();
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0',
				freeBalance: '0',
				lockedBalance: '0.0001',
				stepSize: '0.0001',
				minQty: '0.0001',
				maxQty: '10',
				minNotional: '5',
				effectivePrice: '40000',
				reason: 'ZERO_BALANCE',
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-locked-min-notional',
				signalId: 'sig-sell-locked-min-notional',
			});
			await waitForBackgroundTasks();

			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'failed',
				{ errorCode: 'SELL_BELOW_MIN_NOTIONAL' },
			);
		});

		it('refuses to cancel locked protective orders when exchange filters are unavailable', async () => {
			enableLiveAutoTrade();
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0',
				freeBalance: '0',
				lockedBalance: '0.0001',
				stepSize: null,
				minNotional: null,
				effectivePrice: '40000',
				reason: 'ZERO_BALANCE',
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-no-filters',
				signalId: 'sig-sell-no-filters',
			});
			await waitForBackgroundTasks();

			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'failed',
				{ errorCode: 'BALANCE_UNAVAILABLE' },
			);
		});

		it('checks exchangeMaxNotional before cancelling protective orders', async () => {
			enableLiveAutoTrade();
			mockConfig.maxNotional = 2000;
			mockGetSellableQuantity.mockResolvedValueOnce({
				symbol: 'BTCUSDT',
				sellable: false,
				quantity: '0',
				freeBalance: '0',
				lockedBalance: '0.03',
				stepSize: '0.0001',
				minQty: '0.0001',
				maxQty: '10',
				minNotional: '5',
				exchangeMaxNotional: '1000',
				effectivePrice: '50000',
				reason: 'ZERO_BALANCE',
			});

			await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-exch-max-notional',
				signalId: 'sig-sell-exch-max-notional',
			});
			await waitForBackgroundTasks();

			expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				expect.objectContaining({ state: 'reserved' }),
				'failed',
				{ errorCode: 'SELL_EXCEEDS_MAX_NOTIONAL' },
			);
		});

		it('allows live post-unlock SELL preflight when minNotionalApplies is false', async () => {
			enableLiveAutoTrade();
			mockGetSellableQuantity
				.mockResolvedValueOnce({
					symbol: 'BTCUSDT',
					sellable: true,
					quantity: '0.001',
					freeBalance: '0.001',
					lockedBalance: '0.001',
					stepSize: '0.0001',
					minQty: '0.0001',
					maxQty: '100',
					minNotional: null,
					minNotionalApplies: false,
					effectivePrice: '50000',
					estimatedNotional: '50',
					reason: null,
				})
				.mockResolvedValueOnce({
					symbol: 'BTCUSDT',
					sellable: true,
					quantity: '0.002',
					freeBalance: '0.002',
					lockedBalance: '0',
					stepSize: '0.0001',
					minQty: '0.0001',
					maxQty: '100',
					minNotional: null,
					minNotionalApplies: false,
					effectivePrice: '50000',
					estimatedNotional: '100',
					reason: null,
				});
			mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 1, orders: [{ orderId: 999 }] });
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'testnet',
				order: { orderId: 444, symbol: 'BTCUSDT', side: 'SELL', status: 'FILLED', executedQty: '0.002', cummulativeQuoteQty: '100' },
			});

			const res = await routeAlertToOrder({
				alert: sellAlert(),
				parsed: sellParsed(),
				requestId: 'r-sell-no-min-market',
				signalId: 'sig-sell-no-min-market-1',
			});
			expect(res).toMatchObject({ executed: false, reason: 'ORDER_PENDING', symbol: 'BTCUSDT', side: 'SELL' });
			await waitForBackgroundTasks();
			expect(mockCancelOpenProtectiveOrders).toHaveBeenCalledWith('BTCUSDT');
			expect(mockPlaceOrder).toHaveBeenCalledWith(
				expect.objectContaining({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: '0.002' }),
				expect.any(Object),
			);
		});
	});

	describe('BRACKET_LIMIT OTOCO & risk sizing (#1496)', () => {
		const bracketAlert = (overrides = {}) => ({
			text: 'BINANCE:BTCUSDT(1h) COMPRA',
			enriched: {
				sentiment_score: 0.8,
				current_price: 100,
				invalidation_level: 95,
				target_level: 115,
				risk_reward_ratio: 3,
				...overrides,
			},
		});

		const bracketConfig = {
			dryRun: true,
			maxNotional: 500,
			minAbsSentiment: 0.3,
			cooldownBars: 1,
			requireRepeatSuppression: false,
			riskPerTradeQuote: 10,
			minRiskReward: 1.5,
			requireProtectiveExit: true,
		};

		it('defaults requireProtectiveExit to true and skips with PROTECTIVE_EXIT_UNAVAILABLE when levels are missing', () => {
			delete process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT;
			const cfg = getAutoTradeConfig();
			expect(cfg.requireProtectiveExit).toBe(true);
			expect(cfg.riskPerTradeQuote).toBe(10);
			expect(cfg.minRiskReward).toBe(1.5);

			const intent = deriveOrderIntent({
				alert: { text: 'x', enriched: { sentiment_score: 0.8, current_price: 100 } },
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: cfg,
			});
			expect(intent.skip).toBe('PROTECTIVE_EXIT_UNAVAILABLE');
		});

		it('sizes position by risk, caps by maxNotional, and rounds to PRICE_FILTER/LOT_SIZE', () => {
			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100.129, invalidation_level: 95.129, target_level: 115.129 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: bracketConfig,
				symbolFilters: { tickSize: '0.01', stepSize: '0.1', minQty: '0.1', minNotional: '10' },
			});

			expect(intent.skip).toBeUndefined();
			expect(intent.order).toEqual({
				symbol: 'BTCUSDT',
				side: 'BUY',
				type: 'BRACKET_LIMIT',
				timeInForce: 'GTC',
				origin: 'auto_trade',
				quantity: '2',
				price: '100.12',
				stopPrice: '95.12',
				stopLimitPrice: '95.12',
				takeProfitPrice: '115.12',
				dryRun: true,
			});
			expect(intent.plan).toMatchObject({
				entryPrice: '100.12',
				stopPrice: '95.12',
				takeProfitPrice: '115.12',
				quantity: '2',
				riskQuote: 10,
				notionalQuote: 200.24,
				riskRewardRatio: 3,
			});
		});

		it('caps risk-sized quantity by maxNotional across every leg including take-profit', () => {
			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 99.9, target_level: 150, risk_reward_ratio: 500 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...bracketConfig, maxNotional: 150, riskPerTradeQuote: 50 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			expect(intent.skip).toBeUndefined();
			// rawQty = 50 / 0.1 = 500; capped by 150 / max(100, 150) = 1
			expect(intent.order.quantity).toBe('1');
		});

		it('computes and gates risk-reward ratio from tick-rounded prices', () => {
			const roundedLowRR = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100.01, invalidation_level: 99.91, target_level: 100.16, risk_reward_ratio: 1.5 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: bracketConfig,
				symbolFilters: { tickSize: '0.1', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			// Rounded: entry=100, stop=99.9, target=100.1 -> RR = 1.0 < 1.5
			expect(roundedLowRR.skip).toBe('RISK_REWARD_BELOW_THRESHOLD');

			const exactBoundary = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 99.8, target_level: 100.3 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '60', side: 'BUY' },
				config: bracketConfig,
				symbolFilters: { tickSize: '0.1', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			expect(exactBoundary.skip).toBeUndefined();
			expect(exactBoundary.plan.riskRewardRatio).toBe(1.5);
		});

		it('rejects stale/inverted risk levels where current_price <= invalidation_level or >= target_level', () => {
			const gappedDown = deriveOrderIntent({
				alert: bracketAlert({ current_price: 94, invalidation_level: 95, target_level: 115 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: bracketConfig,
			});
			expect(gappedDown.skip).toBe('PROTECTIVE_EXIT_UNAVAILABLE');
		});

		it('rejects low risk_reward_ratio by default and falls back to MARKET when requireProtectiveExit=false', () => {
			const lowRR = deriveOrderIntent({
				alert: bracketAlert({ target_level: 105 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '60', side: 'BUY' },
				config: bracketConfig,
			});
			expect(lowRR.skip).toBe('RISK_REWARD_BELOW_THRESHOLD');

			const fallback = deriveOrderIntent({
				alert: bracketAlert({ target_level: 105 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '60', side: 'BUY' },
				config: { ...bracketConfig, requireProtectiveExit: false },
			});
			expect(fallback.skip).toBeUndefined();
			expect(fallback.order.type).toBe('MARKET');
			expect(fallback.order.quoteOrderQty).toBe(500);
		});

		it('rejects when step-rounded quantity falls below minQty or minNotional (including stop leg)', () => {
			const belowMin = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 50, target_level: 200, risk_reward_ratio: 2 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '60', side: 'BUY' },
				config: { ...bracketConfig, riskPerTradeQuote: 5 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.5', minQty: '0.5', minNotional: '10' },
			});
			expect(belowMin.skip).toBe('RISK_QUANTITY_BELOW_MINIMUM');

			const stopBelowMinNotional = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 95, target_level: 115 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '60', side: 'BUY' },
				config: { ...bracketConfig, riskPerTradeQuote: 0.5 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			// qty = 0.1 -> entry notional = 10, stop notional = 9.5 < 10
			expect(stopBelowMinNotional.skip).toBe('RISK_QUANTITY_BELOW_MINIMUM');
		});

		it('submits BRACKET_LIMIT in routeAlertToOrder and includes plan in dry-run response', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'true';
			process.env.AUTO_TRADE_RISK_PER_TRADE_QUOTE = '10';
			process.env.AUTO_TRADE_MAX_NOTIONAL = '500';
			const res = await routeAlertToOrder({
				alert: bracketAlert(),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				requestId: 'r-bracket-dry',
			});
			expect(res).toMatchObject({
				executed: true,
				symbol: 'BTCUSDT',
				side: 'BUY',
				orderType: 'BRACKET_LIMIT',
				dryRun: true,
				plan: {
					entryPrice: '100',
					stopPrice: '95',
					takeProfitPrice: '115',
					quantity: '2',
					riskQuote: 10,
					notionalQuote: 200,
					riskRewardRatio: 3,
				},
			});
		});

		it('handles live BRACKET_LIMIT orderList results in finishAutoTrade and outcome recorder', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			process.env.AUTO_TRADE_DRY_RUN = 'false';
			process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'true';
			process.env.AUTO_TRADE_RISK_PER_TRADE_QUOTE = '10';
			process.env.AUTO_TRADE_MAX_NOTIONAL = '500';
			process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'true';
			mockPlaceOrder.mockResolvedValueOnce({
				success: true,
				dryRun: false,
				environment: 'testnet',
				orderList: {
					orderListId: 9001,
					symbol: 'BTCUSDT',
					listStatusType: 'EXEC_STARTED',
					orderReports: [{ orderId: 9002, symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT_MAKER', origQty: '2', executedQty: '2', cummulativeQuoteQty: '200' }],
				},
			});

			const res = await routeAlertToOrder({
				alert: bracketAlert(),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '60', side: 'BUY' },
				signalId: 'sig-bracket-live-1',
				requestId: 'r-bracket-live',
			});
			expect(res).toMatchObject({ executed: false, reason: 'ORDER_PENDING', orderType: 'BRACKET_LIMIT' });
			await waitForBackgroundTasks();
			expect(mockFinishAutoTrade).toHaveBeenCalledWith(
				{ state: 'reserved' },
				'submitted',
				{ orderId: 9001, orderListId: 9001 },
			);
			expect(mockRecordOutcome).toHaveBeenCalledWith(expect.objectContaining({
				status: 'submitted',
				result: expect.objectContaining({ orderList: expect.objectContaining({ orderListId: 9001 }) }),
			}));
		});

		it('defaults AUTO_TRADE_STOP_LIMIT_OFFSET_BPS to 0 and preserves stopLimitPrice === stopPrice (#1639)', () => {
			delete process.env.AUTO_TRADE_STOP_LIMIT_OFFSET_BPS;
			const cfg = getAutoTradeConfig();
			expect(cfg.stopLimitOffsetBps).toBe(0);

			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 95, target_level: 115 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...bracketConfig, stopLimitOffsetBps: cfg.stopLimitOffsetBps },
				symbolFilters: { tickSize: '0.01', stepSize: '0.1', minQty: '0.1', minNotional: '10' },
			});
			expect(intent.skip).toBeUndefined();
			expect(intent.order.stopPrice).toBe('95');
			expect(intent.order.stopLimitPrice).toBe('95');
			expect(intent.plan.stopLimitPrice).toBe('95');
			expect(intent.plan.stopLimitOffsetBps).toBe(0);
		});

		it('applies positive stop-limit offset in bps, rounded down to tickSize (#1639)', () => {
			process.env.AUTO_TRADE_STOP_LIMIT_OFFSET_BPS = '25';
			const cfg = getAutoTradeConfig();
			expect(cfg.stopLimitOffsetBps).toBe(25);

			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 95, target_level: 115 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...bracketConfig, stopLimitOffsetBps: cfg.stopLimitOffsetBps },
				symbolFilters: { tickSize: '0.01', stepSize: '0.1', minQty: '0.1', minNotional: '10' },
			});
			// 95 * (1 - 25 / 10000) = 94.7625 -> floored to tickSize 0.01 => 94.76
			expect(intent.skip).toBeUndefined();
			expect(intent.order.stopPrice).toBe('95');
			expect(intent.order.stopLimitPrice).toBe('94.76');
			expect(intent.plan).toMatchObject({
				stopPrice: '95',
				stopLimitPrice: '94.76',
				stopLimitOffsetBps: 25,
			});
		});

		it('checks minNotional against the lower buffered stopLimitPrice (#1639)', () => {
			// qty = 1, stopPrice = 10.05 (10.05 >= 10), stopLimitPrice at 100 bps = 9.94 (< 10)
			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 11, invalidation_level: 10.05, target_level: 13 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...bracketConfig, maxNotional: 13, riskPerTradeQuote: 0.95, stopLimitOffsetBps: 100 },
				symbolFilters: { tickSize: '0.01', stepSize: '1', minQty: '1', minNotional: '10' },
			});
			expect(intent.skip).toBe('RISK_QUANTITY_BELOW_MINIMUM');
		});

		it('clamps out-of-range AUTO_TRADE_STOP_LIMIT_OFFSET_BPS and falls back to 0 on invalid input (#1639)', () => {
			process.env.AUTO_TRADE_STOP_LIMIT_OFFSET_BPS = '-15';
			expect(getAutoTradeConfig().stopLimitOffsetBps).toBe(0);

			process.env.AUTO_TRADE_STOP_LIMIT_OFFSET_BPS = '999';
			expect(getAutoTradeConfig().stopLimitOffsetBps).toBe(500);

			process.env.AUTO_TRADE_STOP_LIMIT_OFFSET_BPS = 'not-a-number';
			expect(getAutoTradeConfig().stopLimitOffsetBps).toBe(0);
		});

		it('steps down one tick when a tiny positive offset would round equal to stopPrice (#1639)', () => {
			// 10 * (1 - 1 / 10000) = 9.999 -> with tickSize 0.01, step down to 9.99
			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 12, invalidation_level: 10, target_level: 16 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...bracketConfig, stopLimitOffsetBps: 1 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.1', minQty: '0.1', minNotional: '10' },
			});
			expect(intent.skip).toBeUndefined();
			expect(intent.order.stopPrice).toBe('10');
			expect(intent.order.stopLimitPrice).toBe('9.99');
			expect(Number(intent.order.stopLimitPrice)).toBeLessThan(Number(intent.order.stopPrice));
		});

		it('avoids float-subtraction drift during coarse tickSize step-down (#1639)', () => {
			// In JS float math: 0.3 - 0.1 === 0.19999999999999998; must step down to 0.2, not 0.1
			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 0.5, invalidation_level: 0.3, target_level: 0.9 }),
				parsed: { exchange: 'BINANCE', symbol: 'ADAUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...bracketConfig, stopLimitOffsetBps: 1 },
				symbolFilters: { tickSize: '0.1', stepSize: '1', minQty: '1', minNotional: '5' },
			});
			expect(intent.skip).toBeUndefined();
			expect(intent.order.stopPrice).toBe('0.3');
			expect(intent.order.stopLimitPrice).toBe('0.2');
		});
	});

	describe('AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS (#1678)', () => {
		const bracketConfig = {
			dryRun: true,
			maxNotional: 1000,
			minAbsSentiment: 0.3,
			riskPerTradeQuote: 10,
			minRiskReward: 1.5,
			requireProtectiveExit: true,
			feeBpsPerLeg: 0,
			stopSlippageBps: 0,
			stopLimitOffsetBps: 0,
		};

		const bracketAlert = (overrides = {}) => ({
			enriched: {
				sentiment_score: 0.8,
				current_price: 100,
				invalidation_level: 95,
				target_level: 115,
				...overrides,
			},
		});

		const buyParsed = { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' };
		const filters = { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' };

		it('defaults AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS to 0 and omits referenceEntryPrice', () => {
			delete process.env.AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS;
			const cfg = getAutoTradeConfig();
			expect(cfg.entryLimitOffsetBps).toBe(0);

			const intent = deriveOrderIntent({
				alert: bracketAlert(),
				parsed: buyParsed,
				config: { ...bracketConfig, entryLimitOffsetBps: cfg.entryLimitOffsetBps },
				symbolFilters: filters,
			});
			expect(intent.skip).toBeUndefined();
			expect(intent.order.price).toBe('100');
			expect(intent.order.quantity).toBe('2');
			expect(intent.plan.entryPrice).toBe('100');
			expect(intent.plan.entryLimitOffsetBps).toBe(0);
			expect(intent.plan.referenceEntryPrice).toBeUndefined();
			expect(intent.plan.riskRewardRatio).toBe(3);
			expect(intent.plan.netRiskRewardRatio).toBe(3);
		});

		it('applies positive bps offset tick-rounded down and recomputes net R:R and quantity', () => {
			process.env.AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS = '15';
			const cfg = getAutoTradeConfig();
			expect(cfg.entryLimitOffsetBps).toBe(15);

			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100.01 }),
				parsed: buyParsed,
				config: { ...bracketConfig, feeBpsPerLeg: 10, stopSlippageBps: 5, entryLimitOffsetBps: cfg.entryLimitOffsetBps },
				symbolFilters: filters,
			});
			// 100.01 * 1.0015 = 100.160015 -> rounded down to tickSize 0.01 => 100.16
			expect(intent.skip).toBeUndefined();
			expect(intent.order.price).toBe('100.16');
			expect(intent.plan.entryPrice).toBe('100.16');
			expect(intent.plan.referenceEntryPrice).toBe('100.01');
			expect(intent.plan.entryLimitOffsetBps).toBe(15);

			const expectedNetReward = (115 - 100.16) - (100.16 * 0.001 + 115 * 0.001);
			const expectedNetRisk = (100.16 - 95) + (100.16 * 0.001 + 95 * 0.001 + 95 * 0.0005);
			const expectedRr = Number((expectedNetReward / expectedNetRisk).toFixed(4));
			const expectedQty = (Math.floor((10 / expectedNetRisk) * 100) / 100).toString();
			expect(intent.plan.netRiskRewardRatio).toBe(expectedRr);
			expect(intent.plan.grossRiskRewardRatio).toBe(Number(((115 - 100.16) / (100.16 - 95)).toFixed(4)));
			expect(intent.order.quantity).toBe(expectedQty);
		});

		it('applies negative bps offset tick-rounded down for pullback entry', () => {
			process.env.AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS = '-25';
			const cfg = getAutoTradeConfig();
			expect(cfg.entryLimitOffsetBps).toBe(-25);

			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100 }),
				parsed: buyParsed,
				config: { ...bracketConfig, entryLimitOffsetBps: cfg.entryLimitOffsetBps },
				symbolFilters: filters,
			});
			// 100 * (1 - 25 / 10000) = 99.75
			expect(intent.skip).toBeUndefined();
			expect(intent.order.price).toBe('99.75');
			expect(intent.plan.entryPrice).toBe('99.75');
			expect(intent.plan.referenceEntryPrice).toBe('100');
			expect(intent.plan.entryLimitOffsetBps).toBe(-25);
			// reward = 15.25, risk = 4.75 -> R:R = 3.2105, rawQty = 10 / 4.75 = 2.1052 -> 2.1
			expect(intent.plan.netRiskRewardRatio).toBe(Number((15.25 / 4.75).toFixed(4)));
			expect(intent.order.quantity).toBe('2.1');
		});

		it('rejects order when offset pushes entryPrice below or equal to stopPrice', () => {
			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 99.6, target_level: 110 }),
				parsed: buyParsed,
				config: { ...bracketConfig, entryLimitOffsetBps: -50 },
				symbolFilters: filters,
			});
			// 100 * 0.995 = 99.5 <= 99.6 stopPrice
			expect(intent.skip).toBe('PROTECTIVE_EXIT_UNAVAILABLE');
		});

		it('rejects order when offset pushes entryPrice above or equal to takeProfitPrice', () => {
			const intent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 90, target_level: 100.4 }),
				parsed: buyParsed,
				config: { ...bracketConfig, entryLimitOffsetBps: 50 },
				symbolFilters: filters,
			});
			// 100 * 1.005 = 100.5 >= 100.4 takeProfitPrice
			expect(intent.skip).toBe('PROTECTIVE_EXIT_UNAVAILABLE');
		});

		it('rejects order when positive offset drops net R:R below AUTO_TRADE_MIN_RISK_REWARD', () => {
			const baseIntent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 98, target_level: 103.1 }),
				parsed: buyParsed,
				config: { ...bracketConfig, entryLimitOffsetBps: 0 },
				symbolFilters: filters,
			});
			// At 100: reward 3.1 / risk 2.0 = 1.55 >= 1.5
			expect(baseIntent.skip).toBeUndefined();

			const offsetIntent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 98, target_level: 103.1 }),
				parsed: buyParsed,
				config: { ...bracketConfig, entryLimitOffsetBps: 25 },
				symbolFilters: filters,
			});
			// At 100.25: reward 2.85 / risk 2.25 = 1.2667 < 1.5
			expect(offsetIntent.skip).toBe('RISK_REWARD_BELOW_THRESHOLD');
		});

		it('clamps out-of-range values to [-50, 50] and falls back to 0 on invalid input', () => {
			process.env.AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS = '-120';
			expect(getAutoTradeConfig().entryLimitOffsetBps).toBe(-50);

			process.env.AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS = '120';
			expect(getAutoTradeConfig().entryLimitOffsetBps).toBe(50);

			process.env.AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS = 'not-a-number';
			expect(getAutoTradeConfig().entryLimitOffsetBps).toBe(0);

			process.env.AUTO_TRADE_ENTRY_LIMIT_OFFSET_BPS = '-0';
			expect(Object.is(getAutoTradeConfig().entryLimitOffsetBps, 0)).toBe(true);
		});

		it('keeps AUTO_TRADE_MAX_NOTIONAL enforced and leaves SELL and MARKET paths unchanged', () => {
			const buyIntent = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 95, target_level: 115 }),
				parsed: buyParsed,
				config: { ...bracketConfig, maxNotional: 115, entryLimitOffsetBps: 50 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			expect(buyIntent.skip).toBeUndefined();
			// maxQtyByNotional = 115 / max(100.5, 115) = 1
			expect(buyIntent.order.quantity).toBe('1');
			expect(buyIntent.plan.notionalQuote).toBe(100.5);

			const marketIntent = deriveOrderIntent({
				alert: { enriched: { sentiment_score: 0.8, current_price: 100 } },
				parsed: buyParsed,
				config: { ...bracketConfig, requireProtectiveExit: false, entryLimitOffsetBps: 50 },
				symbolFilters: filters,
			});
			expect(marketIntent.order).toMatchObject({ type: 'MARKET', quoteOrderQty: 1000 });
			expect(marketIntent.order.price).toBeUndefined();

			const sellIntent = deriveOrderIntent({
				alert: { enriched: { sentiment_score: -0.8, current_price: 100 } },
				parsed: { ...buyParsed, side: 'SELL' },
				config: { ...bracketConfig, entryLimitOffsetBps: 50 },
				symbolFilters: filters,
			});
			expect(sellIntent.order).toMatchObject({ side: 'SELL', type: 'MARKET' });
			expect(sellIntent.order.price).toBeUndefined();
		});

		it('models BTCUSDT breakout replay eligibility with/without offset while preserving maxPriceDriftPct check', () => {
			const breakoutAlert = bracketAlert({
				current_price: 90000,
				invalidation_level: 88500,
				target_level: 94500,
			});
			const btcFilters = { tickSize: '0.01', stepSize: '0.00001', minQty: '0.00001', minNotional: '10' };

			const baseline = deriveOrderIntent({
				alert: breakoutAlert,
				parsed: buyParsed,
				config: { ...bracketConfig, maxNotional: 1000, entryLimitOffsetBps: 0 },
				symbolFilters: btcFilters,
			});
			const offset = deriveOrderIntent({
				alert: breakoutAlert,
				parsed: buyParsed,
				config: { ...bracketConfig, maxNotional: 1000, entryLimitOffsetBps: 10 },
				symbolFilters: btcFilters,
			});

			// Simulated live ask moved +0.08% above enrichment price (90072 vs 90000)
			const simulatedLiveAsk = 90072;
			expect(Number(baseline.order.price)).toBe(90000);
			expect(simulatedLiveAsk <= Number(baseline.order.price)).toBe(false);
			expect(Number(offset.order.price)).toBe(90090);
			expect(simulatedLiveAsk <= Number(offset.order.price)).toBe(true);
			expect(offset.plan.referenceEntryPrice).toBe('90000');
			expect(offset.plan.entryLimitOffsetBps).toBe(10);
			expect(offset.plan.notionalQuote).toBeLessThanOrEqual(1000);
		});
	});

	describe('AUTO_TRADE_SELL_REQUIRE_SENTIMENT (#1648)', () => {
		const sellParsed = { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'SELL' };
		const buyParsed = { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' };

		it('defaults to true and preserves existing SELL sentiment gating', () => {
			delete process.env.AUTO_TRADE_SELL_REQUIRE_SENTIMENT;
			const cfg = getAutoTradeConfig();
			expect(cfg.sellRequireSentiment).toBe(true);

			expect(deriveOrderIntent({
				alert: { text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: null },
				parsed: sellParsed,
				config: cfg,
			}).skip).toBe('NO_ENRICHED_ALERT');
			expect(deriveOrderIntent({
				alert: { text: 'x', enriched: { sentiment_score: 0.5 } },
				parsed: sellParsed,
				config: cfg,
			}).skip).toBe('SENTIMENT_DIRECTION_MISMATCH');
		});

		it('allows SELL exits without enrichment or matching bearish sentiment when false', () => {
			process.env.AUTO_TRADE_SELL_REQUIRE_SENTIMENT = 'false';
			const cfg = getAutoTradeConfig();
			expect(cfg.sellRequireSentiment).toBe(false);

			for (const alert of [
				{ text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: null },
				{ text: 'x', enriched: {} },
				{ text: 'x', enriched: { sentiment_score: 0 } },
				{ text: 'x', enriched: { sentiment_score: 0.8 } },
			]) {
				const intent = deriveOrderIntent({ alert, parsed: sellParsed, config: cfg });
				expect(intent.skip).toBeUndefined();
				expect(intent.side).toBe('SELL');
				expect(intent.needsBalanceLookup).toBe(true);
				expect(intent.sentimentGateBypassed).toBe(true);
			}
		});

		it('still strictly gates BUY entries on enrichment and bullish sentiment when false', () => {
			process.env.AUTO_TRADE_SELL_REQUIRE_SENTIMENT = 'false';
			const cfg = getAutoTradeConfig();

			expect(deriveOrderIntent({
				alert: { text: 'x', enriched: null },
				parsed: buyParsed,
				config: cfg,
			}).skip).toBe('NO_ENRICHED_ALERT');
			expect(deriveOrderIntent({
				alert: { text: 'x', enriched: { current_price: 100, sentiment_score: 0.1 } },
				parsed: buyParsed,
				config: cfg,
			}).skip).toBe('SENTIMENT_BELOW_THRESHOLD');
			expect(deriveOrderIntent({
				alert: { text: 'x', enriched: { current_price: 100, sentiment_score: -0.8 } },
				parsed: buyParsed,
				config: cfg,
			}).skip).toBe('SENTIMENT_DIRECTION_MISMATCH');
		});

		it('surfaces sentimentGateBypassed in routeAlertToOrder result and logs when false', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			process.env.AUTO_TRADE_DRY_RUN = 'true';
			process.env.AUTO_TRADE_SELL_REQUIRE_SENTIMENT = 'false';
			const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
			mockGetSellableQuantity.mockResolvedValueOnce({
				sellable: true,
				quantity: '0.5',
			});

			try {
				const res = await routeAlertToOrder({
					alert: { text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: null },
					parsed: sellParsed,
					requestId: 'r-sell-no-sentiment',
				});
				expect(res.executed).toBe(true);
				expect(res.side).toBe('SELL');
				expect(res.sentimentGateBypassed).toBe(true);
				expect(infoSpy).toHaveBeenCalledWith(
					'[AlertSignalRouter] auto-trade order submitted',
					expect.objectContaining({
						symbol: 'BTCUSDT',
						side: 'SELL',
						sentimentGateBypassed: true,
					}),
				);
			} finally {
				infoSpy.mockRestore();
			}
		});
	});

	describe('net fee- and slippage-adjusted R:R sizing (#1640)', () => {
		const bracketAlert = (overrides = {}) => ({
			text: 'BINANCE:BTCUSDT(1h) COMPRA',
			enriched: {
				sentiment_score: 0.8,
				current_price: 100,
				invalidation_level: 95,
				target_level: 115,
				risk_reward_ratio: 3,
				...overrides,
			},
		});

		const baseConfig = {
			dryRun: true,
			maxNotional: 2000,
			minAbsSentiment: 0.3,
			cooldownBars: 1,
			requireRepeatSuppression: false,
			riskPerTradeQuote: 10,
			minRiskReward: 1.5,
			requireProtectiveExit: true,
		};

		it('defaults feeBpsPerLeg and stopSlippageBps to 0 and keeps plan sizing identical', () => {
			const cfg = getAutoTradeConfig();
			expect(cfg.feeBpsPerLeg).toBe(0);
			expect(cfg.stopSlippageBps).toBe(0);

			const intent = deriveOrderIntent({
				alert: bracketAlert(),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: 0, stopSlippageBps: 0 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			expect(intent.skip).toBeUndefined();
			expect(intent.plan).toEqual({
				entryPrice: '100',
				stopPrice: '95',
				stopLimitPrice: '95',
				stopLimitOffsetBps: 0,
				entryLimitOffsetBps: 0,
				takeProfitPrice: '115',
				quantity: '2',
				riskQuote: 10,
				notionalQuote: 200,
				riskRewardRatio: 3,
				grossRiskRewardRatio: 3,
				netRiskRewardRatio: 3,
				feeBpsPerLeg: 0,
				stopSlippageBps: 0,
				estimatedRoundTripCostAtStopQuote: 0,
				estimatedRoundTripCostAtTargetQuote: 0,
			});
		});

		it('reduces netRiskRewardRatio and quantity with standard 10 bps/leg Spot fees', () => {
			const intent = deriveOrderIntent({
				alert: bracketAlert(),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: 10, stopSlippageBps: 0 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			// netReward = (115-100) - 0.1 - 0.115 = 14.785
			// netRisk = (100-95) + 0.1 + 0.095 = 5.195
			// rawQty = 10 / 5.195 = 1.9249... -> stepped down to 1.92
			expect(intent.skip).toBeUndefined();
			expect(intent.order.quantity).toBe('1.92');
			expect(intent.plan).toEqual({
				entryPrice: '100',
				stopPrice: '95',
				stopLimitPrice: '95',
				stopLimitOffsetBps: 0,
				entryLimitOffsetBps: 0,
				takeProfitPrice: '115',
				quantity: '1.92',
				riskQuote: 9.9744,
				notionalQuote: 192,
				riskRewardRatio: 2.846,
				grossRiskRewardRatio: 3,
				netRiskRewardRatio: 2.846,
				feeBpsPerLeg: 10,
				stopSlippageBps: 0,
				estimatedRoundTripCostAtStopQuote: 0.3744,
				estimatedRoundTripCostAtTargetQuote: 0.4128,
			});
		});

		it('rejects a tight-stop setup that passes gross minRiskReward but fails net minRiskReward', () => {
			const alert = bracketAlert({ current_price: 100, invalidation_level: 99, target_level: 101.6 });
			const grossOnly = deriveOrderIntent({
				alert,
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: 0, stopSlippageBps: 0 },
			});
			expect(grossOnly.skip).toBeUndefined();
			expect(grossOnly.plan.grossRiskRewardRatio).toBe(1.6);

			const netGated = deriveOrderIntent({
				alert,
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: 10, stopSlippageBps: 0 },
			});
			// netReward = 1.6 - 0.1 - 0.1016 = 1.3984; netRisk = 1 + 0.1 + 0.099 = 1.199; netRR = 1.1663 < 1.5
			expect(netGated.skip).toBe('RISK_REWARD_BELOW_THRESHOLD');
		});

		it('accounts for stop slippage in both net R:R gating and position sizing', () => {
			const alert = bracketAlert({ current_price: 100, invalidation_level: 99, target_level: 102 });
			const rejected = deriveOrderIntent({
				alert,
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: 0, stopSlippageBps: 50 },
			});
			// stopSlippage = 99 * 0.005 = 0.495; netRisk = 1.495; netRR = 2 / 1.495 = 1.3378 < 1.5
			expect(rejected.skip).toBe('RISK_REWARD_BELOW_THRESHOLD');

			const sized = deriveOrderIntent({
				alert,
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: 0, stopSlippageBps: 20 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			// stopSlippage = 99 * 0.002 = 0.198; netRisk = 1.198; netRR = 2 / 1.198 = 1.6694
			// rawQty = 10 / 1.198 = 8.3472... -> stepped down to 8.34
			expect(sized.skip).toBeUndefined();
			expect(sized.order.quantity).toBe('8.34');
			expect(sized.plan.grossRiskRewardRatio).toBe(2);
			expect(sized.plan.netRiskRewardRatio).toBe(1.6694);
			expect(sized.plan.riskRewardRatio).toBe(1.6694);
			expect(sized.plan.estimatedRoundTripCostAtStopQuote).toBe(Number((8.34 * 0.198).toFixed(8)));
			expect(sized.plan.estimatedRoundTripCostAtTargetQuote).toBe(0);
		});

		it('rejects setups whose fees push net reward negative even when minRiskReward is 0', () => {
			const negativeNet = deriveOrderIntent({
				alert: bracketAlert({ current_price: 100, invalidation_level: 99, target_level: 100.1 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, minRiskReward: 0, feeBpsPerLeg: 10, stopSlippageBps: 0 },
			});
			// netReward = 0.1 - 0.1 - 0.1001 = -0.1001 < 0
			expect(negativeNet.skip).toBe('RISK_REWARD_BELOW_THRESHOLD');

			// Tiny negative net reward that rounds to -0 after .toFixed(9) must still reject.
			const nearZeroRounded = deriveOrderIntent({
				alert: bracketAlert({ current_price: 10000000, invalidation_level: 1, target_level: 10020020.019 }),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, minRiskReward: 0, feeBpsPerLeg: 10, stopSlippageBps: 0 },
			});
			// entryFee = 10000, tpFee = 10020.020019 -> netReward = -0.001019; ratio ≈ -1.02e-10 -> -0 with toFixed(9)
			expect(nearZeroRounded.skip).toBe('RISK_REWARD_BELOW_THRESHOLD');
		});

		it('clamps out-of-range fee/slippage values to [0, 100] bps and falls back to 0 on invalid values', () => {
			process.env.AUTO_TRADE_FEE_BPS_PER_LEG = '10';
			process.env.AUTO_TRADE_STOP_SLIPPAGE_BPS = '5.5';
			expect(getAutoTradeConfig()).toMatchObject({ feeBpsPerLeg: 10, stopSlippageBps: 5.5 });

			process.env.AUTO_TRADE_FEE_BPS_PER_LEG = '100';
			process.env.AUTO_TRADE_STOP_SLIPPAGE_BPS = '0';
			expect(getAutoTradeConfig()).toMatchObject({ feeBpsPerLeg: 100, stopSlippageBps: 0 });

			process.env.AUTO_TRADE_FEE_BPS_PER_LEG = '-1';
			process.env.AUTO_TRADE_STOP_SLIPPAGE_BPS = '150';
			expect(getAutoTradeConfig()).toMatchObject({ feeBpsPerLeg: 0, stopSlippageBps: 100 });

			process.env.AUTO_TRADE_FEE_BPS_PER_LEG = '100.01';
			process.env.AUTO_TRADE_STOP_SLIPPAGE_BPS = '-0';
			const clamped = getAutoTradeConfig();
			expect(clamped.feeBpsPerLeg).toBe(100);
			expect(Object.is(clamped.stopSlippageBps, 0)).toBe(true);

			for (const bad of ['abc', 'Infinity', 'NaN', '']) {
				process.env.AUTO_TRADE_FEE_BPS_PER_LEG = bad;
				process.env.AUTO_TRADE_STOP_SLIPPAGE_BPS = bad;
				expect(getAutoTradeConfig()).toMatchObject({ feeBpsPerLeg: 0, stopSlippageBps: 0 });
			}

			// Direct deriveOrderIntent config clamps out-of-range values fail-safely to [0, 100].
			const clampedIntent = deriveOrderIntent({
				alert: bracketAlert(),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: -5, stopSlippageBps: 250 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			expect(clampedIntent.skip).toBeUndefined();
			expect(clampedIntent.plan.feeBpsPerLeg).toBe(0);
			expect(clampedIntent.plan.stopSlippageBps).toBe(100);
			expect(clampedIntent.plan.grossRiskRewardRatio).toBe(3);
			expect(clampedIntent.plan.netRiskRewardRatio).toBeLessThan(3);

			// Non-finite direct values fall back to 0.
			const fallbackIntent = deriveOrderIntent({
				alert: bracketAlert(),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				config: { ...baseConfig, feeBpsPerLeg: NaN, stopSlippageBps: -0 },
				symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' },
			});
			expect(fallbackIntent.skip).toBeUndefined();
			expect(Object.is(fallbackIntent.plan.feeBpsPerLeg, 0)).toBe(true);
			expect(Object.is(fallbackIntent.plan.stopSlippageBps, 0)).toBe(true);
			expect(fallbackIntent.plan.quantity).toBe('2');
		});

		it('reads AUTO_TRADE_FEE_BPS_PER_LEG and AUTO_TRADE_STOP_SLIPPAGE_BPS during routeAlertToOrder dry-run', async () => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'true';
			process.env.AUTO_TRADE_RISK_PER_TRADE_QUOTE = '10';
			process.env.AUTO_TRADE_MAX_NOTIONAL = '500';
			process.env.AUTO_TRADE_FEE_BPS_PER_LEG = '10';
			process.env.AUTO_TRADE_STOP_SLIPPAGE_BPS = '5';
			const res = await routeAlertToOrder({
				alert: bracketAlert(),
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h', rawTimeframe: '1h', side: 'BUY' },
				requestId: 'r-net-rr-dry',
			});
			// netReward = 15 - 0.1 - 0.115 = 14.785
			// netRisk = 5 + 0.1 + 0.095 + 0.0475 = 5.2425
			// netRR = 14.785 / 5.2425 = 2.820219... -> 2.8202
			expect(res.executed).toBe(true);
			expect(res.plan.grossRiskRewardRatio).toBe(3);
			expect(res.plan.netRiskRewardRatio).toBe(2.8202);
			expect(res.plan.riskRewardRatio).toBe(2.8202);
			expect(res.plan.feeBpsPerLeg).toBe(10);
			expect(res.plan.stopSlippageBps).toBe(5);
			expect(Number(res.plan.quantity)).toBeLessThan(2);
		});
	});
});

describe('AlertSignalRouter — execution policy gate (issue #1601)', () => {
	// Existing gate tests exercise policy/routing with a pre-existing trusted
	// record. Dedicated cases below use the real loader or explicit records.
	const routeWithStoredFixture = realRouteAlertToOrder;
	const feed = require('../../src/services/watchlist/WatchlistFeedService').watchlistFeedService;
	const { executionSignalFingerprint } = require('../../src/services/trading/executionSignalEvidence');
	const { classifySignal } = require('../../src/services/alerts/signalClassifier');
	const fixtureRecords = new Map();
	let fixtureRead;
	beforeEach(() => {
		fixtureRecords.clear();
		fixtureRead = jest.spyOn(feed, 'getExecutionOccurrence').mockImplementation(async (id) => fixtureRecords.get(id) || null);
	});
	afterEach(() => { fixtureRead.mockRestore(); });
	async function routeAlertToOrder(params) {
		const enriched = params.alert?.enriched || {};
		const strategy = typeof enriched.setup_type === 'string' && enriched.setup_type.trim()
			? enriched.setup_type.trim() : classifySignal(params.alert?.text);
		const price = enriched.current_price || enriched.price_data?.current_price;
		const fingerprint = executionSignalFingerprint(params.parsed, { strategy, sentiment: enriched.sentiment_score, price,
			stop: enriched.invalidation_level, target: enriched.target_level });
		fixtureRecords.set(params.signalId, {
			signalId: params.signalId, symbol: params.parsed?.symbol, side: params.parsed?.side?.toLowerCase(),
			venue: params.parsed?.exchange, timeframe: params.parsed?.timeframe,
			observedAt: params.observedAt || new Date().toISOString(), referencePrice: price,
			executionEvidence: { provenance: 'original-webhook', executionOptIn: true,
				fingerprint, strategy, sentiment: enriched.sentiment_score },
		});
		return routeWithStoredFixture(params);
	}

	// The occurrence is built server-side by the router from the parsed,
	// enriched intent; tests only forward the server-observed opt-in/strategy
	// signals, mirroring the alert handler. Caller-supplied occurrence
	// assertions are ignored by design (see reviewer finding on PR #1609).
	const GATE_PARAMS = { executionOptIn: true, strategy: 'breakout' };

	// Server-derived strategy evidence: routing no longer trusts the
	// forwarded notification classification, so authorized-path tests carry
	// the strategy in server-generated enrichment setup_type instead.
	function gateBuyAlert(overrides = {}) {
		return buyAlert({
			...overrides,
			enriched: {
				setup_type: 'breakout',
				setup_evidence: 'server-side setup evidence',
				...((overrides && overrides.enriched) || {}),
			},
		});
	}

	function enableGate() {
		process.env.ENABLE_AUTO_TRADE_POLICY_GATE = 'true';
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			version: 'operator-v2',
			sources: ['webhook'],
			strategies: ['breakout'],
			symbols: ['BTCUSDT'],
			sides: ['BUY'],
			maxNotional: 100,
			maxAgeMs: 60000,
			maxPriceDriftPct: 2,
		});
	}

	it('leaves the existing path byte-for-byte unchanged while the gate is off', async () => {
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'bar-123', requestId: 'r1',
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		expect(result).not.toHaveProperty('policyGate');
		expect(result).not.toHaveProperty('simulated');
		expect(mockReserveAutoTrade).toHaveBeenCalledTimes(1);
	});

	it('simulates without any order, reservation, cooldown or pause mutation', async () => {
		enableGate();
		process.env.ENABLE_AUTO_TRADE = 'true';
		// dry-run is the default — the gate must short-circuit before placeOrder.
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result.executed).toBe(false);
		expect(result.reason).toBe('SIMULATION_ONLY');
		expect(result.simulated).toMatchObject({ verdict: 'would-submit', approved: false });
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockFinishAutoTrade).not.toHaveBeenCalled();
		expect(mockGetPauseState).not.toHaveBeenCalled();
		expect(gate.getStatus('gate-signal-1')).toBeNull();
	});

	it('blocks live execution without a server-observed execution opt-in', async () => {
		enableGate();
		enableLiveAutoTrade();
		// No executionOptIn forwarded by the handler: the server-built
		// occurrence carries executionOptIn=false regardless of any
		// caller-supplied assertions (which are never read).
		const missing = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'bar-123', requestId: 'r1',
		});
		expect(missing).toMatchObject({ executed: false, reason: 'NO_EXECUTION_OPT_IN' });
		expect(missing.policyGate).toMatchObject({ verdict: 'blocked', approved: false });
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(gate.getStatus('bar-123')).toMatchObject({ verdict: 'blocked', state: 'blocked' });
	});

	it('blocks live execution when the operator policy rejects the occurrence', async () => {
		enableGate();
		// Policy allows only ETHUSDT; the server-built occurrence is BTCUSDT.
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			symbols: ['ETHUSDT'],
		});
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result.reason).toBe('SYMBOL_NOT_ALLOWED');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('binds the policy cap to the actual submitted notional, not a declared amount', async () => {
		enableGate();
		// Router derives a 100 quote notional; policy caps at 50.
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			maxNotional: 50,
		});
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result.reason).toBe('NOTIONAL_EXCEEDS_CAP');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('submits only for a matching durable occurrence and rechecks it before order submission', async () => {
		enableGate();
		enableLiveAutoTrade();
		const feed = require('../../src/services/watchlist/WatchlistFeedService').watchlistFeedService;
		const { executionSignalFingerprint } = require('../../src/services/trading/executionSignalEvidence');
		const parsed = buyParsed();
		const record = { signalId: 'gate-stored', status: 'active', symbol: 'BTCUSDT', venue: 'BINANCE', side: 'buy', timeframe: parsed.timeframe, observedAt: new Date().toISOString(),
			referencePrice: 50000, executionEvidence: { provenance: 'original-webhook', executionOptIn: true,
				strategy: 'breakout', sentiment: 0.8,
				fingerprint: executionSignalFingerprint(parsed, { strategy: 'breakout', sentiment: 0.8, price: 50000 }) } };
		const read = jest.spyOn(feed, 'getExecutionOccurrence').mockResolvedValue(record);
		try {
			const result = await routeWithStoredFixture({ alert: gateBuyAlert(), parsed, signalId: 'gate-stored',
				requestId: 'r1', ...GATE_PARAMS });
			expect(result.reason).toBe('ORDER_PENDING');
			await waitForBackgroundTasks();
			expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
			expect(read).toHaveBeenCalledTimes(3);
		} finally { read.mockRestore(); }
	});

	it('does not place an order when the stored occurrence is superseded after reservation', async () => {
		enableGate();
		enableLiveAutoTrade();
		const feed = require('../../src/services/watchlist/WatchlistFeedService').watchlistFeedService;
		const { executionSignalFingerprint } = require('../../src/services/trading/executionSignalEvidence');
		const parsed = buyParsed();
		const record = { signalId: 'gate-superseded', status: 'active', symbol: 'BTCUSDT', venue: 'BINANCE', side: 'buy', timeframe: parsed.timeframe, observedAt: new Date().toISOString(),
			referencePrice: 50000, executionEvidence: { provenance: 'original-webhook', executionOptIn: true,
				strategy: 'breakout', sentiment: 0.8,
				fingerprint: executionSignalFingerprint(parsed, { strategy: 'breakout', sentiment: 0.8, price: 50000 }) } };
		const read = jest.spyOn(feed, 'getExecutionOccurrence').mockResolvedValueOnce(record).mockResolvedValue(null);
		try {
			const result = await routeWithStoredFixture({ alert: gateBuyAlert(), parsed, signalId: 'gate-superseded',
				requestId: 'r1', ...GATE_PARAMS });
			expect(result.reason).toBe('ORDER_PENDING');
			await waitForBackgroundTasks();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(gate.getStatus('gate-superseded')).toMatchObject({ state: 'rejected' });
		} finally { read.mockRestore(); }
	});

	it('rejects changed signal evidence even when the stored occurrence is active', async () => {
		enableGate();
		enableLiveAutoTrade();
		const { executionSignalFingerprint: makeFingerprint } = require('../../src/services/trading/executionSignalEvidence');
		const parsed = buyParsed();
		const record = { signalId: 'gate-changed', status: 'active', symbol: 'BTCUSDT', venue: 'BINANCE', side: 'buy', timeframe: parsed.timeframe, observedAt: new Date().toISOString(),
			referencePrice: 50000, executionEvidence: { provenance: 'original-webhook', executionOptIn: true,
				strategy: 'breakout', sentiment: 0.8,
				fingerprint: makeFingerprint(parsed, { strategy: 'breakout', sentiment: 0.8, price: 51000 }) } };
		const read = jest.spyOn(feed, 'getExecutionOccurrence').mockResolvedValue(record);
		try {
			const result = await routeWithStoredFixture({ alert: gateBuyAlert(), parsed, signalId: 'gate-changed',
				requestId: 'r1', ...GATE_PARAMS });
			expect(result.reason).toBe('INPUTS_CHANGED');
			expect(mockReserveAutoTrade).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
		} finally { read.mockRestore(); }
	});

	it('rejects an occurrence whose persisted symbol differs from the signal', async () => {
		enableGate();
		enableLiveAutoTrade();
		const parsed = buyParsed();
		const record = { signalId: 'wrong-symbol', status: 'active', symbol: 'ETHUSDT', venue: 'BINANCE',
			side: 'buy', timeframe: parsed.timeframe, observedAt: new Date().toISOString(), referencePrice: 50000,
			executionEvidence: { provenance: 'original-webhook', executionOptIn: true, strategy: 'breakout', sentiment: 0.8,
				fingerprint: executionSignalFingerprint(parsed, { strategy: 'breakout', sentiment: 0.8, price: 50000 }) } };
		const read = jest.spyOn(feed, 'getExecutionOccurrence').mockResolvedValue(record);
		try {
			const result = await routeWithStoredFixture({ alert: gateBuyAlert(), parsed, signalId: 'wrong-symbol',
				requestId: 'r1', ...GATE_PARAMS });
			expect(result.reason).toBe('INPUTS_CHANGED');
			expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		} finally { read.mockRestore(); }
	});

	it('blocks live policy execution when no trusted stored occurrence is available', async () => {
		enableGate();
		enableLiveAutoTrade();
		fixtureRead.mockRestore();
		const storage = require('../../src/services/storage/AlertStorageService');
		const firestore = jest.spyOn(storage, 'getFirestore').mockReturnValue(null);
		try {
			const result = await routeWithStoredFixture({
				alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-no-stored-occurrence',
				requestId: 'r1', ...GATE_PARAMS,
			});
			expect(result.reason).toBe('SIGNAL_NOT_VERIFIED');
			expect(mockReserveAutoTrade).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
		} finally {
			firestore.mockRestore();
		}
	});

	it('ignores caller-supplied occurrence assertions entirely', async () => {
		enableGate();
		enableLiveAutoTrade();
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 779 },
		});
		// A fabricated body occurrence claiming verified=false / replay must
		// have no effect: authority comes from the server-built occurrence.
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
			signalOccurrence: { verified: false, provenance: 'replay', executionOptIn: false },
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
	});

	it('blocks live execution when the fresh dispatch quote drifted from the evidence price', async () => {
		enableGate();
		enableLiveAutoTrade();
		// Evidence price is 50000 (buyAlert enrichment); fresh quote +4% exceeds
		// the policy's 2% max drift even though enrichment is unchanged.
		mockGetAveragePrice.mockResolvedValue({ symbol: 'BTCUSDT', price: '52000' });
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result.reason).toBe('QUOTE_DRIFT_EXCEEDED');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('fails closed when the fresh dispatch quote is unavailable', async () => {
		enableGate();
		enableLiveAutoTrade();
		mockGetAveragePrice.mockRejectedValue(new Error('quote unavailable'));
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-no-quote', requestId: 'r1', ...GATE_PARAMS,
		});
		expect(result.reason).toBe('MISSING_REQUIRED_EVIDENCE');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('measures freshness from the original observation time, not dispatch time', async () => {
		enableGate();
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
			observedAt: new Date(Date.now() - 120000).toISOString(),
		});
		expect(result.reason).toBe('STALE_EVIDENCE');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('authorizes a SELL when sizing and inventory are resolved before evaluation', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['BUY', 'SELL'],
			maxNotional: 1000,
		});
		enableLiveAutoTrade();
		mockGetSellableQuantity.mockResolvedValueOnce({
			symbol: 'BTCUSDT',
			sellable: true,
			quantity: '0.015',
			freeBalance: '0.02',
			effectivePrice: '50000',
			estimatedNotional: '750',
			reason: null,
		});
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 901 },
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(gate.getStatus('gate-sell-1')).toMatchObject({ verdict: 'would-submit', state: 'submitted' });
	});

	it('authorizes the projected post-unlock quantity for a full-position SELL', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 150,
		});
		enableLiveAutoTrade();
		const lockedShape = {
			symbol: 'BTCUSDT', sellable: true, quantity: '0.001',
			freeBalance: '0.001', lockedBalance: '0.001',
			stepSize: '0.001', minQty: '0.001', minNotional: '5',
			effectivePrice: '50000', estimatedNotional: '50', reason: null,
		};
		mockGetSellableQuantity
			.mockResolvedValueOnce(lockedShape) // gate pre-resolution
			.mockResolvedValueOnce(lockedShape) // submission pre-check
			.mockResolvedValueOnce({ // post-cancel refresh: unlocked
				...lockedShape, quantity: '0.002', freeBalance: '0.002', lockedBalance: '0', estimatedNotional: '100',
			});
		mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 1, orders: [] });
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 902 },
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-unlock', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockCancelOpenProtectiveOrders).toHaveBeenCalledTimes(1);
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(gate.getStatus('gate-sell-unlock')).toMatchObject({ state: 'submitted' });
	});

	it('blocks before cancelling protection when projected post-unlock notional exceeds the policy cap', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 50,
		});
		enableLiveAutoTrade();
		mockGetSellableQuantity.mockResolvedValue({
			symbol: 'BTCUSDT', sellable: true, quantity: '0.001',
			freeBalance: '0.001', lockedBalance: '0.001',
			stepSize: '0.001', minQty: '0.001', minNotional: '5',
			effectivePrice: '50000', estimatedNotional: '50', reason: null,
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-unlock-cap', requestId: 'r1',
			...GATE_PARAMS,
		});
		// Projected post-unlock notional is 100 > cap 50, even though the
		// initial free-only notional (50) would fit.
		expect(result.reason).toBe('NOTIONAL_EXCEEDS_CAP');
		expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('rechecks the policy cap when refreshed SELL notional grows at unchanged quantity', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 50,
		});
		enableLiveAutoTrade();
		const base = {
			symbol: 'BTCUSDT', sellable: true, quantity: '0.001',
			freeBalance: '0.01', lockedBalance: '0',
			stepSize: '0.001', minQty: '0.001', minNotional: '5',
		};
		mockGetSellableQuantity
			.mockResolvedValueOnce({ ...base, effectivePrice: '50000', estimatedNotional: '50' }) // gate
			.mockResolvedValueOnce({ ...base, effectivePrice: '60000', estimatedNotional: '60' }); // pre-cancel refresh
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-notional-drift', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(mockFinishAutoTrade).toHaveBeenCalledWith(
			expect.any(Object), 'failed', expect.objectContaining({ errorCode: 'NOTIONAL_EXCEEDS_CAP' }),
		);
		expect(gate.getStatus('gate-sell-notional-drift')).toMatchObject({ state: 'rejected' });
	});

	it('rechecks the policy cap on the post-cancel refreshed SELL notional', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 50,
		});
		enableLiveAutoTrade();
		const base = {
			symbol: 'BTCUSDT', sellable: true, quantity: '0.001',
			freeBalance: '0.01', lockedBalance: '0',
			stepSize: '0.001', minQty: '0.001', minNotional: '5',
			effectivePrice: '50000', estimatedNotional: '50', reason: null,
		};
		mockGetSellableQuantity
			.mockResolvedValueOnce(base) // gate
			.mockResolvedValueOnce(base) // pre-cancel refresh
			.mockResolvedValueOnce({ ...base, effectivePrice: '60000', estimatedNotional: '60' }); // post-cancel
		mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 1, orders: [] });
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-notional-postcancel', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(gate.getStatus('gate-sell-notional-postcancel')).toMatchObject({ state: 'rejected' });
	});

	it('ignores caller-overridable signalClass when resolving execution strategy', async () => {
		enableGate();
		enableLiveAutoTrade();
		// Plain buyAlert carries no server setup_type and its text derives
		// 'unknown'; forwarding strategy:'breakout' (the caller-overridable
		// notification classification) must not satisfy the policy.
		const result = await routeAlertToOrder({
			alert: buyAlert(), parsed: buyParsed(), signalId: 'gate-strategy-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result.reason).toBe('STRATEGY_NOT_ALLOWED');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('authorizes an exactly covered SELL when decimal inventory value rounds down in binary', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON), sides: ['SELL'], maxNotional: 1000,
		});
		enableLiveAutoTrade();
		const balance = {
			symbol: 'BTCUSDT', sellable: true, quantity: '0.0003', freeBalance: '0.0003',
			lockedBalance: '0', stepSize: '0.0001', minQty: '0.0001', minNotional: '5',
			effectivePrice: '50000', estimatedNotional: '15', reason: null,
		};
		mockGetSellableQuantity.mockResolvedValue(balance);
		mockPlaceOrder.mockResolvedValue({ success: true, dryRun: false, environment: 'testnet', order: { orderId: 903 } });
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({ enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 } }),
			parsed: buyParsed({ side: 'SELL' }), signalId: 'gate-sell-decimal-value', requestId: 'r1', ...GATE_PARAMS,
		});
		expect(result.reason).toBe('ORDER_PENDING');
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(gate.getStatus('gate-sell-decimal-value')).toMatchObject({ state: 'submitted' });
	});

	it('sums projected free and locked balances with exact decimal arithmetic', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 1000,
		});
		enableLiveAutoTrade();
		const lockedShape = {
			symbol: 'BTCUSDT', sellable: true, quantity: '0.0001',
			freeBalance: '0.0001', lockedBalance: '0.0003',
			stepSize: '0.0001', minQty: '0.0001', minNotional: '5',
			effectivePrice: '50000', estimatedNotional: '5', reason: null,
		};
		mockGetSellableQuantity
			.mockResolvedValueOnce(lockedShape) // gate pre-resolution
			.mockResolvedValueOnce(lockedShape) // submission pre-check
			.mockResolvedValueOnce({ // post-cancel refresh: exact unlocked balance
				...lockedShape, quantity: '0.0004', freeBalance: '0.0004', lockedBalance: '0', estimatedNotional: '20',
			});
		mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 1, orders: [] });
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 904 },
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-decimal', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(gate.getStatus('gate-sell-decimal')).toMatchObject({ state: 'submitted' });
	});

	it('rechecks price drift against the refreshed SELL price before cancelling protection', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 1000,
			maxPriceDriftPct: 2,
		});
		enableLiveAutoTrade();
		const base = {
			symbol: 'BTCUSDT', sellable: true, quantity: '0.001',
			freeBalance: '0.01', lockedBalance: '0',
			stepSize: '0.001', minQty: '0.001', minNotional: '5',
		};
		mockGetSellableQuantity
			.mockResolvedValueOnce({ ...base, effectivePrice: '50000', estimatedNotional: '50' }) // gate
			.mockResolvedValueOnce({ ...base, effectivePrice: '40000', estimatedNotional: '40' }); // pre-cancel refresh
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-price-drift', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(mockFinishAutoTrade).toHaveBeenCalledWith(
			expect.any(Object), 'failed', expect.objectContaining({ errorCode: 'QUOTE_DRIFT_EXCEEDED' }),
		);
		expect(gate.getStatus('gate-sell-price-drift')).toMatchObject({ state: 'rejected' });
	});

	it('rechecks price drift against the post-cancel refreshed SELL price', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 1000,
			maxPriceDriftPct: 2,
		});
		enableLiveAutoTrade();
		const base = {
			symbol: 'BTCUSDT', sellable: true, quantity: '0.001',
			freeBalance: '0.01', lockedBalance: '0.001',
			stepSize: '0.001', minQty: '0.001', minNotional: '5',
			effectivePrice: '50000', estimatedNotional: '50', reason: null,
		};
		mockGetSellableQuantity
			.mockResolvedValueOnce(base) // gate
			.mockResolvedValueOnce(base) // pre-cancel refresh
			// Post-cancel refresh: same authorized projected quantity (0.011),
			// but provider price fell 20% — only the drift recheck can catch it.
			.mockResolvedValueOnce({
				...base, quantity: '0.011', effectivePrice: '40000', estimatedNotional: '440',
			});
		mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 1, orders: [] });
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-price-drift-postcancel', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(gate.getStatus('gate-sell-price-drift-postcancel')).toMatchObject({ state: 'rejected' });
	});

	it('revalidates evidence freshness after the durable reservation wait', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			maxAgeMs: 1000,
		});
		enableLiveAutoTrade();
		mockReserveAutoTrade.mockImplementation(async () => {
			await new Promise((resolve) => { setTimeout(resolve, 1200); });
			return { state: 'reserved', id: 'res-slow' };
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
			observedAt: new Date(Date.now() - 500).toISOString(),
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(mockFinishAutoTrade).toHaveBeenCalledWith(
			expect.any(Object), 'failed', expect.objectContaining({ errorCode: 'STALE_EVIDENCE' }),
		);
		expect(gate.getStatus('gate-signal-1')).toMatchObject({ state: 'rejected' });
	});

	it('preserves a full-position exit when all inventory is protectively locked', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['SELL'],
			maxNotional: 150,
		});
		enableLiveAutoTrade();
		const allLocked = {
			symbol: 'BTCUSDT', sellable: false, quantity: '0',
			freeBalance: '0', lockedBalance: '0.002',
			stepSize: '0.001', minQty: '0.001', minNotional: '5',
			effectivePrice: '50000', estimatedNotional: '0', reason: 'ZERO_BALANCE',
		};
		mockGetSellableQuantity
			.mockResolvedValueOnce(allLocked) // gate pre-resolution
			.mockResolvedValueOnce(allLocked) // submission pre-check
			.mockResolvedValueOnce({
				...allLocked, sellable: true, quantity: '0.002',
				freeBalance: '0.002', lockedBalance: '0', estimatedNotional: '100', reason: null,
			});
		mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 1, orders: [] });
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 903 },
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-all-locked', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(gate.getStatus('gate-sell-all-locked')).toMatchObject({ state: 'submitted' });
	});

	it('records a terminal rejected lifecycle when a gate-authorized SELL fails pre-submit', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON),
			sides: ['BUY', 'SELL'],
			maxNotional: 1000,
		});
		enableLiveAutoTrade();
		// Gate pre-resolution succeeds...
		mockGetSellableQuantity.mockResolvedValueOnce({
			symbol: 'BTCUSDT',
			sellable: true,
			quantity: '0.015',
			freeBalance: '0.02',
			effectivePrice: '50000',
			estimatedNotional: '750',
			reason: null,
		});
		// ...but the submission-time balance lookup finds nothing sellable.
		mockGetSellableQuantity.mockResolvedValueOnce({
			symbol: 'BTCUSDT',
			sellable: false,
			quantity: '0',
			freeBalance: '0',
			reason: 'ZERO_BALANCE',
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({
				enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 },
			}),
			parsed: buyParsed({ side: 'SELL' }),
			signalId: 'gate-sell-fail', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(mockFinishAutoTrade).toHaveBeenCalledWith(
			expect.any(Object), 'failed', expect.objectContaining({ errorCode: expect.any(String) }),
		);
		expect(gate.getStatus('gate-sell-fail')).toMatchObject({ state: 'rejected' });
	});

	it('rejects a SELL if refreshed sizing exceeds the quantity authorized by policy', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON), sides: ['SELL'], maxNotional: 800,
		});
		enableLiveAutoTrade();
		mockGetSellableQuantity.mockResolvedValueOnce({
			symbol: 'BTCUSDT', sellable: true, quantity: '0.015', freeBalance: '0.02',
			effectivePrice: '50000', estimatedNotional: '750', reason: null,
		}).mockResolvedValueOnce({
			symbol: 'BTCUSDT', sellable: true, quantity: '0.018', freeBalance: '0.018',
			effectivePrice: '50000', estimatedNotional: '900', reason: null,
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({ enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 } }),
			parsed: buyParsed({ side: 'SELL' }), signalId: 'gate-sell-resized', requestId: 'r1', ...GATE_PARAMS,
		});
		expect(result.reason).toBe('ORDER_PENDING');
		await waitForBackgroundTasks();
		expect(mockCancelOpenProtectiveOrders).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(gate.getStatus('gate-sell-resized')).toMatchObject({ state: 'rejected' });
	});

	it('rejects a SELL if sizing changes after protective order cancellation', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON), sides: ['SELL'], maxNotional: 800,
		});
		enableLiveAutoTrade();
		const authorized = { symbol: 'BTCUSDT', sellable: true, quantity: '0.015', freeBalance: '0.015',
			effectivePrice: '50000', estimatedNotional: '750', reason: null };
		mockGetSellableQuantity.mockResolvedValueOnce(authorized).mockResolvedValueOnce(authorized)
			.mockResolvedValueOnce({ ...authorized, quantity: '0.018', freeBalance: '0.018', estimatedNotional: '900' });
		mockCancelOpenProtectiveOrders.mockResolvedValueOnce({ cancelled: 1, orders: [] });
		await routeAlertToOrder({
			alert: gateBuyAlert({ enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 } }),
			parsed: buyParsed({ side: 'SELL' }), signalId: 'gate-sell-after-cancel', requestId: 'r1', ...GATE_PARAMS,
		});
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(gate.getStatus('gate-sell-after-cancel')).toMatchObject({ state: 'rejected' });
	});

	it('records a rejected lifecycle when SELL pre-submit balance refresh fails', async () => {
		enableGate();
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			...JSON.parse(process.env.AUTO_TRADE_POLICY_JSON), sides: ['SELL'], maxNotional: 1000,
		});
		enableLiveAutoTrade();
		mockGetSellableQuantity.mockResolvedValueOnce({
			symbol: 'BTCUSDT', sellable: true, quantity: '0.015', freeBalance: '0.02',
			effectivePrice: '50000', estimatedNotional: '750', reason: null,
		}).mockRejectedValueOnce(new Error('balance unavailable'));
		const result = await routeAlertToOrder({
			alert: gateBuyAlert({ enriched: { sentiment: 'BEARISH', sentiment_score: -0.85, current_price: 50000 } }),
			parsed: buyParsed({ side: 'SELL' }), signalId: 'gate-sell-failure', requestId: 'r1', ...GATE_PARAMS,
		});
		expect(result.reason).toBe('ORDER_PENDING');
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(gate.getStatus('gate-sell-failure')).toMatchObject({ state: 'rejected' });
	});

	it('blocks execution when the pause service returns no state', async () => {
		enableGate();
		enableLiveAutoTrade();
		mockGetPauseState.mockResolvedValue(null);
		const result = await routeAlertToOrder({ alert: gateBuyAlert(), parsed: buyParsed(),
			signalId: 'gate-pause-missing', requestId: 'r1', ...GATE_PARAMS });
		expect(result.reason).toBe('PAUSED');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('blocks live execution when the kill-switch is engaged between evaluation and dispatch', async () => {
		enableGate();
		enableLiveAutoTrade();
		mockGetPauseState.mockResolvedValue({ paused: true, unavailable: false });
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result.reason).toBe('PAUSED');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('authorizes an eligible occurrence and records the submitted lifecycle', async () => {
		enableGate();
		enableLiveAutoTrade();
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 777 },
		});
		const result = await routeAlertToOrder({
			alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			...GATE_PARAMS,
		});
		expect(result).toMatchObject({ executed: false, reason: 'ORDER_PENDING' });
		await waitForBackgroundTasks();
		expect(mockReserveAutoTrade).toHaveBeenCalledTimes(1);
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(mockFinishAutoTrade).toHaveBeenCalledWith(expect.any(Object), 'submitted', { orderId: 777 });
		expect(gate.getStatus('gate-signal-1')).toMatchObject({
			verdict: 'would-submit',
			state: 'submitted',
			policyVersion: 'operator-v2',
		});
	});

	it('submits at most once when immediate and deferred paths race for one occurrence', async () => {
		enableGate();
		enableLiveAutoTrade();
		mockPlaceOrder.mockResolvedValue({
			success: true, dryRun: false, environment: 'testnet', order: { orderId: 888 },
		});
		let reservations = 0;
		mockReserveAutoTrade.mockImplementation(async () => {
			reservations += 1;
			return reservations === 1
				? { state: 'reserved', id: 'res-race' }
				: { state: 'duplicate', status: 'pending' };
		});
		const [first, second] = await Promise.all([
			routeAlertToOrder({
				alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
				...GATE_PARAMS,
			}),
			routeAlertToOrder({
				alert: gateBuyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r2',
				...GATE_PARAMS,
			}),
		]);
		const reasons = [first.reason, second.reason].sort();
		expect(reasons).toEqual(['ORDER_PENDING', 'SIGNAL_ALREADY_RESERVED']);
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(gate.getStatus('gate-signal-1')).toMatchObject({ state: 'submitted' });
	});
});

describe('cross-side flip cooldown and HTF trend alignment (#1642)', () => {
	function fourHourParsed(overrides = {}) {
		return buyParsed({ rawTimeframe: '240', timeframe: '4h', ...overrides });
	}

	function dailyParsed(overrides = {}) {
		return buyParsed({ rawTimeframe: 'D', timeframe: '1D', ...overrides });
	}

	function sellAlertFor(overrides = {}) {
		return buyAlert({ enriched: { sentiment: 'BEARISH', sentiment_score: -0.8, ...(overrides.enriched || {}) } });
	}

	it('defaults flipCooldownBars to 0 and requireHtfAlignment to false', () => {
		const config = getAutoTradeConfig();
		expect(config.flipCooldownBars).toBe(0);
		expect(config.requireHtfAlignment).toBe(false);
	});

	it('clamps AUTO_TRADE_FLIP_COOLDOWN_BARS to 0-10 and rejects non-integers', () => {
		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = '-3';
		expect(getAutoTradeConfig().flipCooldownBars).toBe(0);

		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = '99';
		expect(getAutoTradeConfig().flipCooldownBars).toBe(10);

		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = '1.5';
		expect(getAutoTradeConfig().flipCooldownBars).toBe(0);

		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = 'abc';
		expect(getAutoTradeConfig().flipCooldownBars).toBe(0);

		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		expect(getAutoTradeConfig().requireHtfAlignment).toBe(true);

		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'yes';
		expect(getAutoTradeConfig().requireHtfAlignment).toBe(false);
	});

	it('preserves immediate SELL->BUY flips when flipCooldownBars is 0 (default)', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const sell = await routeAlertToOrder({ alert: sellAlertFor(), parsed: fourHourParsed({ side: 'SELL' }), requestId: 's1' });
		const buy = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b1' });
		expect(sell.executed).toBe(true);
		expect(buy.executed).toBe(true);
		expect(mockPlaceOrder).toHaveBeenCalledTimes(2);
	});

	it('blocks BUY within N bars after opposite-side SELL in dry-run and allows after expiry', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = '2';
		const fourHoursMs = 4 * 60 * 60 * 1000;
		let now = 1_700_000_000_000;
		const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
		try {
			const sell = await routeAlertToOrder({ alert: sellAlertFor(), parsed: fourHourParsed({ side: 'SELL' }), requestId: 's1' });
			expect(sell.executed).toBe(true);

			now += fourHoursMs; // 1 bar elapsed (< 2 bars)
			const blocked = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b1' });
			expect(blocked).toMatchObject({ executed: false, reason: 'FLIP_COOLDOWN_ACTIVE', symbol: 'BTCUSDT', side: 'BUY' });
			expect(mockPlaceOrder).toHaveBeenCalledTimes(1);

			// Other symbol or timeframe is unaffected.
			const otherSym = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ symbol: 'ETHUSDT', side: 'BUY' }), requestId: 'b-eth' });
			const otherTf = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed({ side: 'BUY' }), requestId: 'b-1h' });
			expect(otherSym.executed).toBe(true);
			expect(otherTf.executed).toBe(true);

			now += fourHoursMs; // 2 bars elapsed (>= 2 bars)
			const allowed = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b2' });
			expect(allowed.executed).toBe(true);
			expect(mockPlaceOrder).toHaveBeenCalledTimes(4);
		} finally {
			clock.mockRestore();
		}
	});

	it('never blocks protective SELL exits even immediately after a BUY when flip cooldown is maxed', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = '10';
		const buy = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b1' });
		const sell = await routeAlertToOrder({ alert: sellAlertFor(), parsed: fourHourParsed({ side: 'SELL' }), requestId: 's1' });
		expect(buy.executed).toBe(true);
		expect(sell.executed).toBe(true);
		expect(mockPlaceOrder).toHaveBeenCalledTimes(2);
	});

	it('passes opposite-side flip cooldown options to reserveAutoTrade in live mode and maps flip_cooldown', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = '3';
		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'flip_cooldown' });

		const blocked = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: fourHourParsed({ side: 'BUY' }),
			signalId: 'sig-flip-1',
			requestId: 'r-flip-1',
		});

		expect(mockReserveAutoTrade).toHaveBeenCalledWith('sig-flip-1', expect.any(String), {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|4h|BUY',
			cooldownMs: 4 * 60 * 60 * 1000,
			flipCooldownKey: 'autotrade|BINANCE|BTCUSDT|4h|SELL',
			flipCooldownMs: 3 * 4 * 60 * 60 * 1000,
		});
		expect(blocked).toMatchObject({ executed: false, reason: 'FLIP_COOLDOWN_ACTIVE', symbol: 'BTCUSDT', side: 'BUY' });
		expect(mockPlaceOrder).not.toHaveBeenCalled();

		// Protective SELL never passes flipCooldownKey/flipCooldownMs.
		mockReserveAutoTrade.mockClear();
		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'reserved' });
		const sellRes = await routeAlertToOrder({
			alert: sellAlertFor(),
			parsed: fourHourParsed({ side: 'SELL' }),
			signalId: 'sig-sell-1',
			requestId: 'r-sell-1',
		});
		expect(sellRes.reason).toBe('ORDER_PENDING');
		expect(mockReserveAutoTrade).toHaveBeenCalledWith('sig-sell-1', expect.any(String), {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|4h|SELL',
			cooldownMs: 4 * 60 * 60 * 1000,
		});
		await waitForBackgroundTasks();
	});

	it('allows BUY when HTF alignment is enabled and no daily signal has been recorded yet', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		const res = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b1' });
		expect(res.executed).toBe(true);
	});

	it('preserves 4h BUY after daily SELL when AUTO_TRADE_REQUIRE_HTF_ALIGNMENT is false (default)', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		await routeAlertToOrder({ alert: sellAlertFor(), parsed: dailyParsed({ side: 'SELL' }), requestId: 'd1' });
		const res = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b1' });
		expect(res.executed).toBe(true);
	});

	it('blocks 4h BUY when latest daily signal is SELL (even if flat), allows SELL exits, other symbols, and daily BUY reversal', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';

		// Simulate flat balance so the daily SELL returns NO_POSITION_TO_SELL, yet still records HTF trend.
		mockGetSellableQuantity.mockResolvedValueOnce({ symbol: 'BTCUSDT', sellable: false, reason: 'ZERO_BALANCE' });
		const dailySell = await routeAlertToOrder({ alert: sellAlertFor(), parsed: dailyParsed({ side: 'SELL' }), requestId: 'd-sell' });
		expect(dailySell.reason).toBe('NO_POSITION_TO_SELL');

		const blockedBuy = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b-4h' });
		expect(blockedBuy).toMatchObject({ executed: false, reason: 'HTF_TREND_MISALIGNED', symbol: 'BTCUSDT', side: 'BUY' });
		expect(mockPlaceOrder).not.toHaveBeenCalled();

		// Protective SELL on the same symbol is never blocked.
		const sell4h = await routeAlertToOrder({ alert: sellAlertFor(), parsed: fourHourParsed({ side: 'SELL' }), requestId: 's-4h' });
		expect(sell4h.executed).toBe(true);

		// Different symbol without a daily SELL is unaffected.
		const ethBuy = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ symbol: 'ETHUSDT', side: 'BUY' }), requestId: 'b-eth' });
		expect(ethBuy.executed).toBe(true);

		// New daily BUY updates HTF state and is not blocked by the prior daily SELL.
		const dailyBuy = await routeAlertToOrder({ alert: buyAlert(), parsed: dailyParsed({ side: 'BUY' }), requestId: 'd-buy' });
		expect(dailyBuy.executed).toBe(true);

		const alignedBuy = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'b-4h-2' });
		expect(alignedBuy.executed).toBe(true);
	});

	it('does not overwrite live HTF state when a conflicting daily signalId is rejected', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';

		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'reserved' });
		const dBuy = await routeAlertToOrder({ alert: buyAlert(), parsed: dailyParsed({ side: 'BUY' }), signalId: 'd-buy-1', requestId: 'r1' });
		expect(dBuy.reason).toBe('ORDER_PENDING');
		await waitForBackgroundTasks();

		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'conflict' });
		const conflictSell = await routeAlertToOrder({ alert: sellAlertFor(), parsed: dailyParsed({ side: 'SELL' }), signalId: 'd-buy-1', requestId: 'r2' });
		expect(conflictSell.reason).toBe('SIGNAL_ID_CONFLICT');

		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'reserved' });
		const h4Buy = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), signalId: 'h4-buy-1', requestId: 'r3' });
		expect(h4Buy.reason).toBe('ORDER_PENDING');
		await waitForBackgroundTasks();
	});

	it('reduces 4h whipsaw BUYs across a representative BTCUSDT(D)/(240) replay sequence', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const hourMs = 60 * 60 * 1000;
		const sequence = [
			{ t: 0, tf: '1D', rawTf: 'D', side: 'SELL' },
			{ t: 12, tf: '4h', rawTf: '240', side: 'BUY' },
			{ t: 24, tf: '4h', rawTf: '240', side: 'SELL' },
			{ t: 48, tf: '4h', rawTf: '240', side: 'BUY' },
			{ t: 76, tf: '4h', rawTf: '240', side: 'SELL' },
			{ t: 92, tf: '4h', rawTf: '240', side: 'BUY' },
		];

		async function replay() {
			let executedBuys = 0;
			let now = 1_700_000_000_000;
			const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
			try {
				for (let i = 0; i < sequence.length; i += 1) {
					const step = sequence[i];
					now = 1_700_000_000_000 + step.t * hourMs;
					const res = await routeAlertToOrder({
						alert: step.side === 'BUY' ? buyAlert() : sellAlertFor(),
						parsed: buyParsed({ rawTimeframe: step.rawTf, timeframe: step.tf, side: step.side }),
						requestId: `replay-${i}`,
					});
					if (step.side === 'BUY' && res.executed) executedBuys += 1;
				}
			} finally {
				clock.mockRestore();
			}
			return executedBuys;
		}

		const baselineBuys = await replay();
		__resetForTesting();
		process.env.AUTO_TRADE_FLIP_COOLDOWN_BARS = '5';
		const cooldownBuys = await replay();
		__resetForTesting();
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		const htfBuys = await replay();

		expect(baselineBuys).toBe(3);
		expect(cooldownBuys).toBeLessThan(baselineBuys);
		expect(htfBuys).toBe(0);
	});
});

describe('durable HTF alignment and opt-in native 1D fallback', () => {
	function fourHourParsed(overrides = {}) {
		return buyParsed({ rawTimeframe: '240', timeframe: '4h', ...overrides });
	}

	function dailyParsed(overrides = {}) {
		return buyParsed({ rawTimeframe: 'D', timeframe: '1D', ...overrides });
	}

	function sellAlertFor(overrides = {}) {
		return buyAlert({ enriched: { sentiment: 'BEARISH', sentiment_score: -0.8, ...(overrides.enriched || {}) } });
	}

	it('defaults htfNativeFallback to false, parses true case-insensitively, and rejects non-boolean values', () => {
		expect(getAutoTradeConfig().htfNativeFallback).toBe(false);

		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';
		expect(getAutoTradeConfig().htfNativeFallback).toBe(true);

		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'TRUE';
		expect(getAutoTradeConfig().htfNativeFallback).toBe(true);

		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'yes';
		expect(getAutoTradeConfig().htfNativeFallback).toBe(false);
	});

	it('does not read durable HTF or call native analysis when AUTO_TRADE_REQUIRE_HTF_ALIGNMENT is false', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';

		await routeAlertToOrder({ alert: sellAlertFor(), parsed: dailyParsed({ side: 'SELL' }), signalId: 'd-off-1', requestId: 'r1' });
		expect(mockReserveAutoTrade).toHaveBeenCalledWith('d-off-1', expect.any(String), {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|SELL',
			cooldownMs: expect.any(Number),
		});

		await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), signalId: 'h4-off-1', requestId: 'r2' });
		expect(mockGetDurableHtfState).not.toHaveBeenCalled();
		expect(mockAnalyzeSymbol).not.toHaveBeenCalled();
		await waitForBackgroundTasks();
	});

	it('persists live 1D signal via htfRecord (with observedAtMs) and blocks 4h BUY after simulated restart', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';

		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'reserved' });
		const observedAt = '2026-12-25T12:00:00.000Z';
		const dSell = await routeAlertToOrder({
			alert: sellAlertFor(),
			parsed: dailyParsed({ side: 'SELL' }),
			signalId: 'd-sell-live-1',
			observedAt,
			requestId: 'r-d1',
		});
		expect(dSell.reason).toBe('ORDER_PENDING');
		expect(mockReserveAutoTrade).toHaveBeenCalledWith('d-sell-live-1', expect.any(String), {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|SELL',
			cooldownMs: 24 * 60 * 60 * 1000,
			htfRecord: {
				htfKey: 'BINANCE|BTCUSDT',
				exchange: 'BINANCE',
				symbol: 'BTCUSDT',
				side: 'SELL',
				observedAtMs: Date.parse(observedAt),
			},
		});
		await waitForBackgroundTasks();

		// Simulate process restart clearing process-local map.
		__resetForTesting();
		mockReserveAutoTrade.mockClear();
		mockPlaceOrder.mockClear();
		mockGetDurableHtfState.mockResolvedValueOnce({ found: true, unavailable: false, side: 'SELL' });

		const blocked = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: fourHourParsed({ side: 'BUY' }),
			signalId: 'h4-buy-after-restart',
			requestId: 'r-h4-1',
		});
		expect(blocked).toMatchObject({ executed: false, reason: 'HTF_TREND_MISALIGNED', symbol: 'BTCUSDT', side: 'BUY' });
		expect(mockGetDurableHtfState).toHaveBeenCalledWith('BINANCE|BTCUSDT');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('passes htfCheckKey on live non-Daily BUY and maps concurrent htf_misaligned reservation rejection', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';

		mockGetDurableHtfState.mockResolvedValueOnce({ found: false, unavailable: false });
		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'htf_misaligned', htfSide: 'SELL' });

		const blocked = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: fourHourParsed({ side: 'BUY' }),
			signalId: 'h4-buy-race',
			requestId: 'r-race',
		});
		expect(mockReserveAutoTrade).toHaveBeenCalledWith('h4-buy-race', expect.any(String), {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|4h|BUY',
			cooldownMs: 4 * 60 * 60 * 1000,
			htfCheckKey: 'BINANCE|BTCUSDT',
		});
		expect(blocked).toMatchObject({ executed: false, reason: 'HTF_TREND_MISALIGNED', symbol: 'BTCUSDT', side: 'BUY' });
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('prefers durable BUY state over stale local SELL and native SELL across replicas', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';

		// Seed stale local SELL in this replica.
		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'reserved' });
		await routeAlertToOrder({
			alert: sellAlertFor(),
			parsed: dailyParsed({ side: 'SELL' }),
			signalId: 'd-sell-stale',
			requestId: 'r-stale',
		});
		await waitForBackgroundTasks();

		// Another replica flipped durable state to BUY.
		mockGetDurableHtfState.mockResolvedValueOnce({ found: true, unavailable: false, side: 'BUY' });
		mockAnalyzeSymbol.mockResolvedValue({ supported: true, status: 'ok', recommendation: 'SELL' });
		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'reserved' });
		const allowed = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: fourHourParsed({ side: 'BUY' }),
			signalId: 'h4-buy-fresh',
			requestId: 'r-fresh',
		});
		expect(allowed.reason).toBe('ORDER_PENDING');
		expect(mockAnalyzeSymbol).not.toHaveBeenCalled();
		await waitForBackgroundTasks();
	});

	it('skips native 1D HTTP fallback during live Firestore read outage when local state is empty', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';

		mockGetDurableHtfState.mockResolvedValueOnce({ found: false, unavailable: true });
		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'unavailable' });

		const res = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: fourHourParsed({ side: 'BUY' }),
			signalId: 'h4-fs-down',
			requestId: 'r-fs-down',
		});
		expect(res.reason).toBe('DURABLE_RESERVATION_UNAVAILABLE');
		expect(mockAnalyzeSymbol).not.toHaveBeenCalled();
	});

	it('never reads durable HTF or passes htfCheckKey for live protective SELL exits', async () => {
		enableLiveAutoTrade();
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';

		mockGetDurableHtfState.mockResolvedValue({ found: true, unavailable: false, side: 'SELL' });
		mockReserveAutoTrade.mockResolvedValueOnce({ state: 'reserved' });
		const sellRes = await routeAlertToOrder({
			alert: sellAlertFor(),
			parsed: fourHourParsed({ side: 'SELL' }),
			signalId: 'h4-sell-exit',
			requestId: 'r-sell',
		});
		expect(sellRes.reason).toBe('ORDER_PENDING');
		expect(mockGetDurableHtfState).not.toHaveBeenCalled();
		expect(mockAnalyzeSymbol).not.toHaveBeenCalled();
		expect(mockReserveAutoTrade).toHaveBeenCalledWith('h4-sell-exit', expect.any(String), {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|4h|SELL',
			cooldownMs: 4 * 60 * 60 * 1000,
		});
		await waitForBackgroundTasks();
	});

	it('uses opt-in native 1D fallback when no 1D signal is recorded and blocks SELL/STRONG_SELL', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';

		mockAnalyzeSymbol.mockResolvedValueOnce({ supported: true, status: 'ok', recommendation: 'STRONG_SELL' });
		const blocked = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: fourHourParsed({ side: 'BUY' }),
			requestId: 'r-nat-1',
		});
		expect(blocked).toMatchObject({ executed: false, reason: 'HTF_TREND_MISALIGNED', symbol: 'BTCUSDT', side: 'BUY' });
		expect(mockAnalyzeSymbol).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '1D',
			signal: expect.any(AbortSignal),
		}));
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it.each(['BUY', 'STRONG_BUY', 'NEUTRAL'])('allows 4h BUY when native 1D fallback recommends %s', async (recommendation) => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';
		mockAnalyzeSymbol.mockResolvedValueOnce({ supported: true, status: 'ok', recommendation });

		const res = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: `r-nat-${recommendation}` });
		expect(res.executed).toBe(true);
	});

	it('fails open without caching when native 1D fallback rejects, returns non-ok status, or unknown recommendation', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';

		mockAnalyzeSymbol.mockRejectedValueOnce(new Error('timeout'));
		const first = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'r-err-1' });
		expect(first.executed).toBe(true);

		mockAnalyzeSymbol.mockResolvedValueOnce({ supported: false, status: 'unsupported' });
		const second = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ symbol: 'ETHUSDT', side: 'BUY' }), requestId: 'r-err-2' });
		expect(second.executed).toBe(true);

		mockAnalyzeSymbol.mockResolvedValueOnce({ supported: true, status: 'ok', recommendation: 'UNKNOWN' });
		const third = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed({ rawTimeframe: '60', timeframe: '1h', side: 'BUY' }), requestId: 'r-err-3' });
		expect(third.executed).toBe(true);

		// Retry for BTCUSDT must invoke analyzeSymbol again because errors/unknown recs are not cached.
		mockAnalyzeSymbol.mockResolvedValueOnce({ supported: true, status: 'ok', recommendation: 'SELL' });
		const fourth = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed({ rawTimeframe: '15', timeframe: '15m', side: 'BUY' }), requestId: 'r-err-4' });
		expect(fourth).toMatchObject({ executed: false, reason: 'HTF_TREND_MISALIGNED' });
		expect(mockAnalyzeSymbol).toHaveBeenCalledTimes(4);
	});

	it('caches successful native 1D fallback (including NEUTRAL) for 15 minutes', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';
		let now = 1_700_000_000_000;
		const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
		try {
			mockAnalyzeSymbol.mockResolvedValueOnce({ supported: true, status: 'ok', recommendation: 'SELL' });
			const first = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'r-cache-1' });
			expect(first.reason).toBe('HTF_TREND_MISALIGNED');

			now += 10 * 60 * 1000; // 10m < 15m TTL
			const second = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'r-cache-2' });
			expect(second.reason).toBe('HTF_TREND_MISALIGNED');
			expect(mockAnalyzeSymbol).toHaveBeenCalledTimes(1);

			now += 6 * 60 * 1000; // 16m > 15m TTL
			mockAnalyzeSymbol.mockResolvedValueOnce({ supported: true, status: 'ok', recommendation: 'NEUTRAL' });
			const third = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'r-cache-3' });
			expect(third.executed).toBe(true);

			// Subsequent check within TTL reuses cached NEUTRAL.
			now += 5 * 60 * 1000;
			const fourth = await routeAlertToOrder({ alert: buyAlert(), parsed: buyParsed({ rawTimeframe: '60', timeframe: '1h', side: 'BUY' }), requestId: 'r-cache-4' });
			expect(fourth.executed).toBe(true);
			expect(mockAnalyzeSymbol).toHaveBeenCalledTimes(2);
		} finally {
			clock.mockRestore();
		}
	});

	it('gives explicit 1D signal precedence over native 1D fallback and skips native when flag is false', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		// Native fallback flag is false by default.
		await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'r-no-nat' });
		expect(mockAnalyzeSymbol).not.toHaveBeenCalled();

		__resetForTesting();
		process.env.AUTO_TRADE_HTF_NATIVE_FALLBACK = 'true';
		await routeAlertToOrder({ alert: buyAlert(), parsed: dailyParsed({ side: 'BUY' }), requestId: 'r-d-buy' });
		mockAnalyzeSymbol.mockResolvedValue({ supported: true, status: 'ok', recommendation: 'SELL' });
		const res = await routeAlertToOrder({ alert: buyAlert(), parsed: fourHourParsed({ side: 'BUY' }), requestId: 'r-prec' });
		expect(res.executed).toBe(true);
		expect(mockAnalyzeSymbol).not.toHaveBeenCalled();
	});

	it('hydrates dry-run HTF state read-only from Firestore when local memory is empty', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_HTF_ALIGNMENT = 'true';
		mockGetDurableHtfState.mockResolvedValueOnce({ found: true, unavailable: false, side: 'SELL' });

		const blocked = await routeAlertToOrder({
			alert: buyAlert(),
			parsed: fourHourParsed({ side: 'BUY' }),
			requestId: 'r-dry-hydrate',
		});
		expect(blocked).toMatchObject({ executed: false, reason: 'HTF_TREND_MISALIGNED', symbol: 'BTCUSDT', side: 'BUY' });
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});
});

describe('confidence gate & <=1.0x confidence-weighted risk sizing (#1679)', () => {
	const buyOneHourParsed = (overrides = {}) => ({
		exchange: 'BINANCE',
		symbol: 'BTCUSDT',
		timeframe: '1h',
		rawTimeframe: '1h',
		side: 'BUY',
		...overrides,
	});
	const sellParsed = () => ({
		exchange: 'BINANCE',
		symbol: 'BTCUSDT',
		timeframe: '1h',
		rawTimeframe: '1h',
		side: 'SELL',
	});
	const bracketAlert = (overrides = {}) => ({
		text: 'BINANCE:BTCUSDT(1h) COMPRA',
		enriched: {
			sentiment_score: 0.8,
			current_price: 100,
			invalidation_level: 95,
			target_level: 115,
			risk_reward_ratio: 3,
			...overrides,
		},
	});
	const baseConfig = {
		dryRun: true,
		maxNotional: 2000,
		minAbsSentiment: 0.3,
		cooldownBars: 1,
		requireRepeatSuppression: false,
		riskPerTradeQuote: 10,
		minRiskReward: 1.5,
		requireProtectiveExit: true,
	};
	const filters = { tickSize: '0.01', stepSize: '0.01', minQty: '0.01', minNotional: '10' };

	it('defaults AUTO_TRADE_MIN_CONFIDENCE=0 and AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE=false and parses/clamps safely', () => {
		const defaults = getAutoTradeConfig();
		expect(Object.is(defaults.minConfidence, 0)).toBe(true);
		expect(defaults.riskScaleByConfidence).toBe(false);

		for (const [raw, expected] of [
			['0', 0],
			['-0', 0],
			['0.5', 0.5],
			['0.75', 0.75],
			['1', 1],
			['-0.2', 0],
			['1.5', 1],
			['abc', 0],
			['NaN', 0],
			['Infinity', 0],
			['', 0],
		]) {
			process.env.AUTO_TRADE_MIN_CONFIDENCE = raw;
			const cfg = getAutoTradeConfig();
			expect(Object.is(cfg.minConfidence, expected)).toBe(true);
		}

		for (const [raw, expected] of [
			['true', true],
			['TRUE', true],
			['false', false],
			['1', false],
			['invalid', false],
			['', false],
		]) {
			process.env.AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE = raw;
			expect(getAutoTradeConfig().riskScaleByConfidence).toBe(expected);
		}
	});

	it('preserves exact default sizing and omits effectiveRiskPerTradeQuote when flags are off', () => {
		const withoutConfidence = deriveOrderIntent({
			alert: bracketAlert(),
			parsed: buyOneHourParsed(),
			config: baseConfig,
			symbolFilters: filters,
		});
		expect(withoutConfidence.skip).toBeUndefined();
		expect(withoutConfidence.plan.quantity).toBe('2');
		expect(withoutConfidence.plan.riskQuote).toBe(10);
		expect(withoutConfidence.plan.notionalQuote).toBe(200);
		expect(withoutConfidence.plan).not.toHaveProperty('confidence');
		expect(withoutConfidence.plan).not.toHaveProperty('effectiveRiskPerTradeQuote');

		const withConfidence = deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.8 }),
			parsed: buyOneHourParsed(),
			config: baseConfig,
			symbolFilters: filters,
		});
		expect(withConfidence.skip).toBeUndefined();
		expect(withConfidence.plan.confidence).toBe(0.8);
		expect(withConfidence.plan).not.toHaveProperty('effectiveRiskPerTradeQuote');
		expect(withConfidence.plan.quantity).toBe('2');
		expect(withConfidence.plan.riskQuote).toBe(10);

		const negZero = deriveOrderIntent({
			alert: bracketAlert({ confidence: -0 }),
			parsed: buyOneHourParsed(),
			config: baseConfig,
			symbolFilters: filters,
		});
		expect(Object.is(negZero.plan.confidence, 0)).toBe(true);
	});

	it('gates BUY entries with CONFIDENCE_BELOW_THRESHOLD when minConfidence > 0 (including MARKET fallback)', () => {
		const cfg = { ...baseConfig, minConfidence: 0.6 };

		for (const bad of [undefined, null, '0.9', NaN, Infinity, -0.1, 1.5, 0.59]) {
			const alert = bracketAlert();
			if (bad === undefined) delete alert.enriched.confidence;
			else alert.enriched.confidence = bad;
			expect(deriveOrderIntent({ alert, parsed: buyOneHourParsed(), config: cfg, symbolFilters: filters })).toEqual({
				skip: 'CONFIDENCE_BELOW_THRESHOLD',
			});
		}

		// Exact threshold and above pass.
		expect(deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.6 }),
			parsed: buyOneHourParsed(),
			config: cfg,
			symbolFilters: filters,
		}).skip).toBeUndefined();
		expect(deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.85 }),
			parsed: buyOneHourParsed(),
			config: cfg,
			symbolFilters: filters,
		}).skip).toBeUndefined();

		// Also gates MARKET BUY when requireProtectiveExit is false.
		expect(deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.4 }),
			parsed: buyOneHourParsed(),
			config: { ...cfg, requireProtectiveExit: false },
			symbolFilters: filters,
		})).toEqual({ skip: 'CONFIDENCE_BELOW_THRESHOLD' });

		// Direct config clamping & non-finite fallback.
		expect(deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.99 }),
			parsed: buyOneHourParsed(),
			config: { ...baseConfig, minConfidence: 1.5 },
			symbolFilters: filters,
		})).toEqual({ skip: 'CONFIDENCE_BELOW_THRESHOLD' });
		expect(deriveOrderIntent({
			alert: bracketAlert(),
			parsed: buyOneHourParsed(),
			config: { ...baseConfig, minConfidence: -0.5 },
			symbolFilters: filters,
		}).skip).toBeUndefined();
		expect(deriveOrderIntent({
			alert: bracketAlert(),
			parsed: buyOneHourParsed(),
			config: { ...baseConfig, minConfidence: NaN },
			symbolFilters: filters,
		}).skip).toBeUndefined();
		expect(deriveOrderIntent({
			alert: bracketAlert(),
			parsed: buyOneHourParsed(),
			config: { ...baseConfig, minConfidence: -0 },
			symbolFilters: filters,
		}).skip).toBeUndefined();
	});

	it('scales risk strictly in (0, riskPerTradeQuote] with 0.25x floor and <=1.0x ceiling', () => {
		const cfg = { ...baseConfig, riskScaleByConfidence: true };

		const scaled = deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.6 }),
			parsed: buyOneHourParsed(),
			config: cfg,
			symbolFilters: filters,
		});
		expect(scaled.skip).toBeUndefined();
		expect(scaled.order.quantity).toBe('1.2');
		expect(scaled.plan).toMatchObject({
			confidence: 0.6,
			effectiveRiskPerTradeQuote: 6,
			quantity: '1.2',
			riskQuote: 6,
			notionalQuote: 120,
		});

		const full = deriveOrderIntent({
			alert: bracketAlert({ confidence: 1 }),
			parsed: buyOneHourParsed(),
			config: cfg,
			symbolFilters: filters,
		});
		expect(full.plan).toMatchObject({
			confidence: 1,
			effectiveRiskPerTradeQuote: 10,
			quantity: '2',
			riskQuote: 10,
		});

		// Low confidence clamps at conservative 0.25x floor (never <= 0).
		for (const low of [0, 0.1]) {
			const floored = deriveOrderIntent({
				alert: bracketAlert({ confidence: low }),
				parsed: buyOneHourParsed(),
				config: cfg,
				symbolFilters: filters,
			});
			expect(floored.plan).toMatchObject({
				confidence: low,
				effectiveRiskPerTradeQuote: 2.5,
				quantity: '0.5',
				riskQuote: 2.5,
			});
		}

		// Missing or out-of-range confidence uses conservative 0.25x floor when minConfidence=0.
		for (const invalid of [undefined, 1.5]) {
			const alert = bracketAlert();
			if (invalid !== undefined) alert.enriched.confidence = invalid;
			const floored = deriveOrderIntent({
				alert,
				parsed: buyOneHourParsed(),
				config: cfg,
				symbolFilters: filters,
			});
			expect(floored.plan.effectiveRiskPerTradeQuote).toBe(2.5);
			expect(floored.plan.quantity).toBe('0.5');
			expect(floored.plan).not.toHaveProperty('confidence');
		}

		// Gate runs before floor fallback when minConfidence > 0.
		expect(deriveOrderIntent({
			alert: bracketAlert(),
			parsed: buyOneHourParsed(),
			config: { ...cfg, minConfidence: 0.5 },
			symbolFilters: filters,
		})).toEqual({ skip: 'CONFIDENCE_BELOW_THRESHOLD' });

		// Still bounded by AUTO_TRADE_MAX_NOTIONAL.
		const capped = deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.8 }),
			parsed: buyOneHourParsed(),
			config: { ...cfg, maxNotional: 50 },
			symbolFilters: filters,
		});
		expect(capped.skip).toBeUndefined();
		expect(capped.plan.effectiveRiskPerTradeQuote).toBe(8);
		expect(capped.plan.notionalQuote).toBeLessThanOrEqual(50);

		// Sub-minimum quantity after scaling still skips with RISK_QUANTITY_BELOW_MINIMUM.
		const belowMin = deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.25 }),
			parsed: buyOneHourParsed(),
			config: { ...cfg, riskPerTradeQuote: 1 },
			symbolFilters: { tickSize: '0.01', stepSize: '0.01', minQty: '0.1', minNotional: '10' },
		});
		expect(belowMin).toEqual({ skip: 'RISK_QUANTITY_BELOW_MINIMUM' });

		// Interacts cleanly with net fee/slippage sizing.
		const netScaled = deriveOrderIntent({
			alert: bracketAlert({ confidence: 0.6 }),
			parsed: buyOneHourParsed(),
			config: { ...cfg, feeBpsPerLeg: 10, stopSlippageBps: 0 },
			symbolFilters: filters,
		});
		// effectiveRisk = 6, netRisk = 5.195 -> 6 / 5.195 = 1.1549... -> stepped down to 1.15
		expect(netScaled.skip).toBeUndefined();
		expect(netScaled.order.quantity).toBe('1.15');
		expect(netScaled.plan.effectiveRiskPerTradeQuote).toBe(6);

		// Tiny riskPerTradeQuote does not underflow to 0 or round up to 1e-8 in plan reporting.
		const tiny = deriveOrderIntent({
			alert: bracketAlert({ current_price: 1, invalidation_level: 0.99, target_level: 1.03, confidence: 0.5 }),
			parsed: buyOneHourParsed(),
			config: { ...cfg, riskPerTradeQuote: 1e-8 },
			symbolFilters: null,
		});
		expect(tiny.skip).toBeUndefined();
		expect(tiny.plan.effectiveRiskPerTradeQuote).toBeGreaterThan(0);
		expect(tiny.plan.effectiveRiskPerTradeQuote).toBe(5e-9);

		// MARKET fallback stays unscaled with no plan when risk levels are absent.
		const marketFallback = deriveOrderIntent({
			alert: { text: 'BINANCE:BTCUSDT(1h) COMPRA', enriched: { sentiment_score: 0.8, current_price: 100, confidence: 0.5 } },
			parsed: buyOneHourParsed(),
			config: { ...cfg, requireProtectiveExit: false, maxNotional: 100 },
		});
		expect(marketFallback.order.type).toBe('MARKET');
		expect(marketFallback.order.quoteOrderQty).toBe(100);
		expect(marketFallback.plan).toBeUndefined();
	});

	it('never gates or blocks protective SELL exits regardless of confidence', () => {
		const cfg = { ...baseConfig, minConfidence: 0.9, riskScaleByConfidence: true };

		for (const alert of [
			{ text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: { sentiment_score: -0.8 } },
			{ text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: { sentiment_score: -0.8, confidence: 0 } },
			{ text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: { sentiment_score: -0.8, confidence: 0.1 } },
		]) {
			const intent = deriveOrderIntent({ alert, parsed: sellParsed(), config: cfg });
			expect(intent.skip).toBeUndefined();
			expect(intent.side).toBe('SELL');
			expect(intent.order.type).toBe('MARKET');
		}

		const bypassed = deriveOrderIntent({
			alert: { text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: null },
			parsed: sellParsed(),
			config: { ...cfg, sellRequireSentiment: false },
		});
		expect(bypassed.skip).toBeUndefined();
		expect(bypassed.side).toBe('SELL');
	});

	it('applies env vars in routeAlertToOrder dry-run and passes SELL exits through', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'true';
		process.env.AUTO_TRADE_RISK_PER_TRADE_QUOTE = '10';
		process.env.AUTO_TRADE_MAX_NOTIONAL = '500';
		process.env.AUTO_TRADE_MIN_CONFIDENCE = '0.7';
		process.env.AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE = 'true';

		const skipped = await routeAlertToOrder({
			alert: bracketAlert({ confidence: 0.5 }),
			parsed: buyOneHourParsed(),
			requestId: 'r-conf-skip',
		});
		expect(skipped).toEqual({ executed: false, reason: 'CONFIDENCE_BELOW_THRESHOLD' });
		expect(mockPlaceOrder).not.toHaveBeenCalled();

		const accepted = await routeAlertToOrder({
			alert: bracketAlert({ confidence: 0.8 }),
			parsed: buyOneHourParsed(),
			requestId: 'r-conf-ok',
		});
		expect(accepted.executed).toBe(true);
		expect(accepted.plan).toMatchObject({
			confidence: 0.8,
			effectiveRiskPerTradeQuote: 8,
			quantity: '1.6',
			riskQuote: 8,
			notionalQuote: 160,
		});
		const [submittedOrder] = mockPlaceOrder.mock.calls[0];
		const fp = buildExecutionFingerprint({
			parsed: buyOneHourParsed(),
			order: submittedOrder,
			binanceConfig: { environment: 'testnet' },
			intent: { needsBalanceLookup: false },
		});
		expect(JSON.parse(fp).quantity).toBe('1.6');

		mockGetSellableQuantity.mockResolvedValueOnce({ sellable: true, quantity: '0.5' });
		const sellRes = await routeAlertToOrder({
			alert: { text: 'BINANCE:BTCUSDT(1h) VENTA', enriched: { sentiment_score: -0.8, confidence: 0.05 } },
			parsed: sellParsed(),
			requestId: 'r-conf-sell',
		});
		expect(sellRes.executed).toBe(true);
		expect(sellRes.side).toBe('SELL');
	});

	it('enforces policy gate maxNotional against confidence-scaled notional (#1679)', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'true';
		process.env.AUTO_TRADE_RISK_PER_TRADE_QUOTE = '10';
		process.env.AUTO_TRADE_MAX_NOTIONAL = '500';
		process.env.AUTO_TRADE_MIN_CONFIDENCE = '0.7';
		process.env.AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE = 'true';
		process.env.ENABLE_AUTO_TRADE_POLICY_GATE = 'true';

		const feed = require('../../src/services/watchlist/WatchlistFeedService').watchlistFeedService;
		const { executionSignalFingerprint } = require('../../src/services/trading/executionSignalEvidence');
		const parsed = buyOneHourParsed();
		const alert = bracketAlert({ setup_type: 'breakout', confidence: 0.8 });
		const sigFp = executionSignalFingerprint(parsed, {
			strategy: 'breakout',
			sentiment: 0.8,
			price: 100,
			stop: 95,
			target: 115,
		});
		const readSpy = jest.spyOn(feed, 'getExecutionOccurrence').mockResolvedValue({
			signalId: 'sig-conf-gate',
			symbol: 'BTCUSDT',
			side: 'buy',
			venue: 'BINANCE',
			timeframe: '1h',
			observedAt: new Date().toISOString(),
			referencePrice: 100,
			executionEvidence: {
				provenance: 'original-webhook',
				executionOptIn: true,
				fingerprint: sigFp,
				strategy: 'breakout',
				sentiment: 0.8,
			},
		});
		try {
			const basePolicy = {
				version: 'operator-v2',
				sources: ['webhook'],
				strategies: ['breakout'],
				symbols: ['BTCUSDT'],
				sides: ['BUY'],
				maxAgeMs: 60000,
				maxPriceDriftPct: 2,
			};
			process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({ ...basePolicy, maxNotional: 170 });
			mockGetAveragePrice.mockResolvedValue({ price: '100' });

			// Unscaled notional would be 200 (> 170), scaled notional is 160 (<= 170) -> would-submit.
			const simAllowed = await routeAlertToOrder({
				alert,
				parsed,
				signalId: 'sig-conf-gate',
				requestId: 'r-conf-gate-ok',
				executionOptIn: true,
			});
			expect(simAllowed.reason).toBe('SIMULATION_ONLY');
			expect(simAllowed.simulated).toMatchObject({
				verdict: 'would-submit',
				approved: false,
				sizingBasis: expect.objectContaining({ plannedNotional: 160, maxNotional: 170 }),
			});

			// Policy cap below scaled notional (150 < 160) -> blocked NOTIONAL_EXCEEDS_CAP.
			process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({ ...basePolicy, maxNotional: 150 });
			const simBlocked = await routeAlertToOrder({
				alert,
				parsed,
				signalId: 'sig-conf-gate',
				requestId: 'r-conf-gate-cap',
				executionOptIn: true,
			});
			expect(simBlocked.reason).toBe('SIMULATION_ONLY');
			expect(simBlocked.simulated).toMatchObject({
				verdict: 'blocked',
				reason: 'NOTIONAL_EXCEEDS_CAP',
				approved: false,
			});
		} finally {
			readSpy.mockRestore();
		}
	});
});
