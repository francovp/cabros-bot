'use strict';

jest.mock('binance', () => ({ MainClient: jest.fn() }));

const mockPlaceOrder = jest.fn();
const mockReserveAutoTrade = jest.fn();
const mockFinishAutoTrade = jest.fn();

jest.mock('../../src/services/trading/AutoTradeReservationService', () => ({
	reserveAutoTrade: (...args) => mockReserveAutoTrade(...args),
	finishAutoTrade: (...args) => mockFinishAutoTrade(...args),
}));

jest.mock('../../src/services/trading/BinanceOrderService', () => ({
	binanceOrderService: { placeOrder: (...args) => mockPlaceOrder(...args) },
	getConfig: () => mockConfig,
}));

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
	getAutoTradeConfig,
	__resetForTesting,
} = require('../../src/services/trading/AlertSignalRouter');
const { waitForBackgroundTasks } = require('../../src/lib/backgroundTaskTracker');

const TRADING_ENV_KEYS = [
	'ENABLE_AUTO_TRADE',
	'AUTO_TRADE_DRY_RUN',
	'AUTO_TRADE_MAX_NOTIONAL',
	'AUTO_TRADE_MIN_ABS_SENTIMENT',
	'AUTO_TRADE_COOLDOWN_BARS',
	'AUTO_TRADE_RISK_PER_TRADE_QUOTE',
	'AUTO_TRADE_MIN_RISK_REWARD',
	'AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT',
	'ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION',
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
	mockReserveAutoTrade.mockReset();
	mockFinishAutoTrade.mockReset();
	mockRecordOutcome.mockReset();
	mockRecordOutcome.mockResolvedValue(undefined);
	mockReserveAutoTrade.mockResolvedValue({ state: 'reserved' });
	mockFinishAutoTrade.mockResolvedValue(true);
	mockPlaceOrder.mockResolvedValue({
		success: true,
		dryRun: true,
		environment: 'testnet',
		order: { orderId: 111, symbol: 'BTCUSDT', side: 'BUY', status: 'FILLED' },
	});
	__resetForTesting();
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

	it('does not auto-sell without a balance lookup', () => {
		const intent = deriveOrderIntent({
			alert: buyAlert({ enriched: { sentiment_score: -0.9 } }),
			parsed: buyParsed({ side: 'SELL' }),
			config,
		});
		expect(intent.skip).toBe('SELL_NOT_SUPPORTED_PENDING_BALANCE_LOOKUP');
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
		// SELL is refused for its own reason, proving the BUY cooldown did not match.
		expect(flip.reason).toBe('SELL_NOT_SUPPORTED_PENDING_BALANCE_LOOKUP');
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
	});
});
