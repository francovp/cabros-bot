'use strict';

jest.mock('binance', () => ({ MainClient: jest.fn() }));

const mockPlaceOrder = jest.fn();
const mockReserveAutoTrade = jest.fn();
const mockFinishAutoTrade = jest.fn();
const mockGetPauseState = jest.fn();

jest.mock('../../src/services/trading/TradingControlService', () => ({
	getPauseState: (...args) => mockGetPauseState(...args),
}));

jest.mock('../../src/services/trading/AutoTradeReservationService', () => ({
	reserveAutoTrade: (...args) => mockReserveAutoTrade(...args),
	finishAutoTrade: (...args) => mockFinishAutoTrade(...args),
}));

jest.mock('../../src/services/trading/BinanceOrderService', () => ({
	binanceOrderService: { placeOrder: (...args) => mockPlaceOrder(...args) },
	getConfig: () => mockConfig,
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
const gate = require('../../src/services/trading/AutoTradeExecutionGate');
const { waitForBackgroundTasks } = require('../../src/lib/backgroundTaskTracker');

const TRADING_ENV_KEYS = [
	'ENABLE_AUTO_TRADE',
	'AUTO_TRADE_DRY_RUN',
	'AUTO_TRADE_MAX_NOTIONAL',
	'AUTO_TRADE_MIN_ABS_SENTIMENT',
	'AUTO_TRADE_COOLDOWN_BARS',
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

	mockPlaceOrder.mockReset();
	mockReserveAutoTrade.mockReset();
	mockFinishAutoTrade.mockReset();
	mockGetPauseState.mockReset();
	mockGetPauseState.mockResolvedValue({ paused: false, unavailable: false });
	mockReserveAutoTrade.mockResolvedValue({ state: 'reserved', id: 'res-1' });
	mockFinishAutoTrade.mockResolvedValue(true);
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
	const config = { dryRun: true, maxNotional: 100, minAbsSentiment: 0.3, cooldownBars: 1, requireRepeatSuppression: false };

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
});

describe('AlertSignalRouter — execution policy gate (issue #1601)', () => {
	function verifiedOccurrence(overrides = {}) {
		const alert = buyAlert();
		const parsed = buyParsed();
		const intent = deriveOrderIntent({ alert, parsed, config: getAutoTradeConfig() });
		return {
			signalId: 'gate-signal-1',
			verified: true,
			provenance: 'original-webhook',
			executionOptIn: true,
			source: 'webhook',
			strategy: 'breakout',
			symbol: 'BTCUSDT',
			side: 'BUY',
			fingerprint: buildExecutionFingerprint({ parsed, order: intent.order, binanceConfig: mockConfig }),
			observedAt: new Date(Date.now() - 1000).toISOString(),
			evidencePrice: 50000,
			quoteNotional: 25,
			superseded: false,
			outcomeSuppressed: false,
			portfolioWithinLimit: true,
			protectionSatisfied: true,
			filtersPass: true,
			...overrides,
		};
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
			alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123', requestId: 'r1',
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
			alert: buyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			signalOccurrence: verifiedOccurrence(),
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

	it('blocks live execution for a missing or unverified signal occurrence', async () => {
		enableGate();
		enableLiveAutoTrade();
		const missing = await routeAlertToOrder({
			alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-123', requestId: 'r1',
		});
		expect(missing).toMatchObject({ executed: false, reason: 'MISSING_SIGNAL_ID' });
		expect(missing.policyGate).toMatchObject({ verdict: 'blocked', approved: false });
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();

		const unverified = await routeAlertToOrder({
			alert: buyAlert(), parsed: buyParsed(), signalId: 'bar-124', requestId: 'r2',
			signalOccurrence: verifiedOccurrence({ verified: false }),
		});
		expect(unverified.reason).toBe('SIGNAL_NOT_VERIFIED');
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(gate.getStatus('bar-123')).toMatchObject({ verdict: 'blocked', state: 'blocked' });
	});

	it('blocks live execution when the operator policy rejects the occurrence', async () => {
		enableGate();
		enableLiveAutoTrade();
		const result = await routeAlertToOrder({
			alert: buyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			signalOccurrence: verifiedOccurrence({ symbol: 'DOGEUSDT' }),
		});
		expect(result.reason).toBe('SYMBOL_NOT_ALLOWED');
		expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('blocks live execution when the kill-switch is engaged between evaluation and dispatch', async () => {
		enableGate();
		enableLiveAutoTrade();
		mockGetPauseState.mockResolvedValue({ paused: true, unavailable: false });
		const result = await routeAlertToOrder({
			alert: buyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			signalOccurrence: verifiedOccurrence(),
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
			alert: buyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
			signalOccurrence: verifiedOccurrence(),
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
		const occurrence = verifiedOccurrence();
		const [first, second] = await Promise.all([
			routeAlertToOrder({
				alert: buyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r1',
				signalOccurrence: occurrence,
			}),
			routeAlertToOrder({
				alert: buyAlert(), parsed: buyParsed(), signalId: 'gate-signal-1', requestId: 'r2',
				signalOccurrence: occurrence,
			}),
		]);
		const reasons = [first.reason, second.reason].sort();
		expect(reasons).toEqual(['ORDER_PENDING', 'SIGNAL_ALREADY_RESERVED']);
		await waitForBackgroundTasks();
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		expect(gate.getStatus('gate-signal-1')).toMatchObject({ state: 'submitted' });
	});
});
