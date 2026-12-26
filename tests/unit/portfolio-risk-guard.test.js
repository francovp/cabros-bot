'use strict';

const {
	createPortfolioRiskGuardService,
	computePortfolioRiskMetrics,
	getRiskGuardLimits,
} = require('../../src/services/trading/PortfolioRiskGuardService');

const GUARD_ENV_KEYS = [
	'AUTO_TRADE_MAX_OPEN_POSITIONS',
	'AUTO_TRADE_MAX_TOTAL_EXPOSURE',
	'AUTO_TRADE_MAX_DAILY_LOSS',
	'AUTO_TRADE_MAX_CONSECUTIVE_LOSSES',
	'ENABLE_TRADE_LEDGER',
];

function makeFill({
	symbol = 'BTCUSDT',
	side = 'BUY',
	qty = '0.001',
	price = '50000',
	quoteQty = '50',
	origin = 'auto_trade',
	filledAt = '2026-12-09T01:00:00.000Z',
	tradeId = '1',
	binanceOrderId = '100',
	environment = 'testnet',
} = {}) {
	return {
		environment,
		symbol,
		baseAsset: symbol.replace('USDT', ''),
		quoteAsset: 'USDT',
		side,
		price,
		qty,
		quoteQty,
		commission: '0',
		commissionAsset: 'USDT',
		commissionQuote: '0',
		binanceOrderId,
		origin,
		tradeId,
		filledAt,
	};
}

describe('PortfolioRiskGuardService (#1497)', () => {
	const savedEnv = {};

	beforeEach(() => {
		for (const key of GUARD_ENV_KEYS) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const key of GUARD_ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	test('getRiskGuardLimits returns null for unset or invalid env vars', () => {
		process.env.AUTO_TRADE_MAX_OPEN_POSITIONS = '0';
		process.env.AUTO_TRADE_MAX_TOTAL_EXPOSURE = '-10';
		process.env.AUTO_TRADE_MAX_DAILY_LOSS = 'abc';
		process.env.AUTO_TRADE_MAX_CONSECUTIVE_LOSSES = '2.5';

		expect(getRiskGuardLimits()).toEqual({
			maxOpenPositions: null,
			maxTotalExposure: null,
			maxDailyLoss: null,
			maxConsecutiveLosses: null,
		});
	});

	test('computePortfolioRiskMetrics computes open auto-trade positions, exposure, UTC daily loss, and loss streak', () => {
		const fills = [
			// Closed winning trade yesterday (2026-12-08)
			makeFill({ symbol: 'ETHUSDT', side: 'BUY', qty: '1', price: '2000', quoteQty: '2000', filledAt: '2026-12-08T10:00:00.000Z', tradeId: '1', binanceOrderId: '1' }),
			makeFill({ symbol: 'ETHUSDT', side: 'SELL', qty: '1', price: '2100', quoteQty: '2100', filledAt: '2026-12-08T12:00:00.000Z', tradeId: '2', binanceOrderId: '2' }),
			// Closed losing trade 1 today (2026-12-09): -20
			makeFill({ symbol: 'SOLUSDT', side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-09T01:00:00.000Z', tradeId: '3', binanceOrderId: '3' }),
			makeFill({ symbol: 'SOLUSDT', side: 'SELL', qty: '1', price: '80', quoteQty: '80', filledAt: '2026-12-09T02:00:00.000Z', tradeId: '4', binanceOrderId: '4' }),
			// Closed losing trade 2 today (2026-12-09): -15
			makeFill({ symbol: 'ADAUSDT', side: 'BUY', qty: '100', price: '1', quoteQty: '100', filledAt: '2026-12-09T03:00:00.000Z', tradeId: '5', binanceOrderId: '5' }),
			makeFill({ symbol: 'ADAUSDT', side: 'SELL', qty: '100', price: '0.85', quoteQty: '85', filledAt: '2026-12-09T04:00:00.000Z', tradeId: '6', binanceOrderId: '6' }),
			// Open auto-trade position: BTCUSDT (75 USDT)
			makeFill({ symbol: 'BTCUSDT', side: 'BUY', qty: '0.0015', price: '50000', quoteQty: '75', filledAt: '2026-12-09T05:00:00.000Z', tradeId: '7', binanceOrderId: '7' }),
			// Open manual position: XRPUSDT (should NOT count toward open auto-trade positions)
			makeFill({ symbol: 'XRPUSDT', side: 'BUY', qty: '100', price: '1', quoteQty: '100', origin: 'manual', filledAt: '2026-12-09T05:30:00.000Z', tradeId: '8', binanceOrderId: '8' }),
		];

		const metrics = computePortfolioRiskMetrics({
			fills,
			now: '2026-12-09T06:00:00.000Z',
		});

		expect(metrics).toEqual({
			openPositions: 1,
			openSymbols: ['BTCUSDT'],
			totalExposureQuote: 75,
			dailyRealizedLossQuote: 35,
			consecutiveLosses: 2,
			utcDay: '2026-12-09',
		});
	});

	test('UTC day rollover resets daily realized loss while preserving open positions', () => {
		const fills = [
			makeFill({ symbol: 'SOLUSDT', side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-08T20:00:00.000Z', tradeId: '1', binanceOrderId: '1' }),
			makeFill({ symbol: 'SOLUSDT', side: 'SELL', qty: '1', price: '60', quoteQty: '60', filledAt: '2026-12-08T23:55:00.000Z', tradeId: '2', binanceOrderId: '2' }),
			makeFill({ symbol: 'BTCUSDT', side: 'BUY', qty: '0.001', price: '50000', quoteQty: '50', filledAt: '2026-12-08T23:58:00.000Z', tradeId: '3', binanceOrderId: '3' }),
		];

		const metrics = computePortfolioRiskMetrics({
			fills,
			now: '2026-12-09T00:05:00.000Z',
		});

		expect(metrics.utcDay).toBe('2026-12-09');
		expect(metrics.dailyRealizedLossQuote).toBe(0);
		expect(metrics.openPositions).toBe(1);
		expect(metrics.totalExposureQuote).toBe(50);
		expect(metrics.consecutiveLosses).toBe(1);
	});

	test('blocks BUY when MAX_OPEN_POSITIONS_REACHED', async () => {
		process.env.AUTO_TRADE_MAX_OPEN_POSITIONS = '2';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const service = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockResolvedValue({
					fills: [
						makeFill({ symbol: 'BTCUSDT', quoteQty: '50', tradeId: '1' }),
						makeFill({ symbol: 'ETHUSDT', quoteQty: '50', tradeId: '2' }),
					],
				}),
			},
			tradingControl: { getPauseState: jest.fn(), pause: jest.fn() },
			notifyOperator: jest.fn(),
		});

		const result = await service.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
		});

		expect(result.allowed).toBe(false);
		expect(result.reason).toBe('MAX_OPEN_POSITIONS_REACHED');
	});

	test('blocks BUY when MAX_EXPOSURE_REACHED', async () => {
		process.env.AUTO_TRADE_MAX_TOTAL_EXPOSURE = '100';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const service = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockResolvedValue({
					fills: [
						makeFill({ symbol: 'BTCUSDT', quoteQty: '70', tradeId: '1' }),
					],
				}),
			},
			tradingControl: { getPauseState: jest.fn(), pause: jest.fn() },
			notifyOperator: jest.fn(),
		});

		const result = await service.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
		});

		expect(result.allowed).toBe(false);
		expect(result.reason).toBe('MAX_EXPOSURE_REACHED');
	});

	test('blocks BUY, auto-pauses with auto_risk_limit, notifies once, and broadcasts trading-auto-paused on DAILY_LOSS_LIMIT_REACHED', async () => {
		process.env.AUTO_TRADE_MAX_DAILY_LOSS = '25';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const pause = jest.fn().mockResolvedValue({ paused: true, pausedReason: 'auto_risk_limit' });
		const getPauseState = jest.fn()
			.mockResolvedValueOnce({ paused: false })
			.mockResolvedValueOnce({ paused: true, pausedReason: 'auto_risk_limit' });
		const notifyOperator = jest.fn().mockResolvedValue(true);
		const broadcast = jest.fn();

		const service = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockResolvedValue({
					fills: [
						makeFill({ symbol: 'BTCUSDT', side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-09T01:00:00.000Z', tradeId: '1', binanceOrderId: '1' }),
						makeFill({ symbol: 'BTCUSDT', side: 'SELL', qty: '1', price: '70', quoteQty: '70', filledAt: '2026-12-09T02:00:00.000Z', tradeId: '2', binanceOrderId: '2' }),
					],
				}),
			},
			tradingControl: { getPauseState, pause },
			notifyOperator,
			sseService: { broadcast },
		});

		const first = await service.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
			now: '2026-12-09T03:00:00.000Z',
		});
		expect(first.allowed).toBe(false);
		expect(first.reason).toBe('DAILY_LOSS_LIMIT_REACHED');
		expect(pause).toHaveBeenCalledWith({
			actor: 'auto_risk_limit',
			reason: 'auto_risk_limit',
		});
		expect(notifyOperator).toHaveBeenCalledTimes(1);
		expect(broadcast).toHaveBeenCalledTimes(1);
		expect(broadcast).toHaveBeenCalledWith('trading-auto-paused', {
			reason: 'DAILY_LOSS_LIMIT_REACHED',
			pauseReason: 'auto_risk_limit',
			environment: 'testnet',
			metrics: {
				openPositions: 0,
				openSymbols: [],
				totalExposureQuote: 0,
				dailyRealizedLossQuote: 30,
				consecutiveLosses: 1,
				utcDay: '2026-12-09',
			},
			timestamp: expect.any(String),
		});
		const payload = broadcast.mock.calls[0][1];
		expect(Object.keys(payload).sort()).toEqual(['environment', 'metrics', 'pauseReason', 'reason', 'timestamp']);
		expect(Number.isNaN(Date.parse(payload.timestamp))).toBe(false);
		for (const forbidden of ['actor', 'email', 'pausedBy', 'apiKey', 'rawText', 'chatId']) {
			expect(payload).not.toHaveProperty(forbidden);
		}

		// Second call when already paused does not send a duplicate notification or SSE event
		const second = await service.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
			now: '2026-12-09T03:05:00.000Z',
		});
		expect(second.allowed).toBe(false);
		expect(second.reason).toBe('DAILY_LOSS_LIMIT_REACHED');
		expect(notifyOperator).toHaveBeenCalledTimes(1);
		expect(broadcast).toHaveBeenCalledTimes(1);
	});

	test('does not announce a successful pause when persistence rejects', async () => {
		process.env.AUTO_TRADE_MAX_DAILY_LOSS = '25';
		const broadcast = jest.fn();
		const notifyOperator = jest.fn();
		const service = createPortfolioRiskGuardService({
			tradeLedger: { isEnabled: () => true, isConfigured: () => true, listFills: async () => ({ fills: [
				makeFill({ side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-09T01:00:00Z' }),
				makeFill({ side: 'SELL', qty: '1', price: '70', quoteQty: '70', filledAt: '2026-12-09T02:00:00Z', tradeId: '2', binanceOrderId: '2' }),
			] }) },
			tradingControl: { getPauseState: async () => ({ paused: false }), pause: async () => { throw new Error('write denied'); } },
			notifyOperator, sseService: { broadcast }, log: { warn: () => {} },
		});
		const result = await service.evaluateBuyGuardrails({ environment: 'testnet', orderNotional: 50, dryRun: false, now: '2026-12-09T03:00:00Z' });
		expect(result.allowed).toBe(false);
		expect(broadcast).not.toHaveBeenCalled();
		expect(notifyOperator).not.toHaveBeenCalled();
	});

	test('fails open when sseService.broadcast throws synchronously during auto-pause', async () => {
		process.env.AUTO_TRADE_MAX_DAILY_LOSS = '25';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const pause = jest.fn().mockResolvedValue({ paused: true, pausedReason: 'auto_risk_limit' });
		const getPauseState = jest.fn().mockResolvedValue({ paused: false });
		const notifyOperator = jest.fn().mockResolvedValue(true);
		const broadcast = jest.fn(() => {
			throw new Error('sse down');
		});

		const service = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockResolvedValue({
					fills: [
						makeFill({ symbol: 'BTCUSDT', side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-09T01:00:00.000Z', tradeId: '1', binanceOrderId: '1' }),
						makeFill({ symbol: 'BTCUSDT', side: 'SELL', qty: '1', price: '70', quoteQty: '70', filledAt: '2026-12-09T02:00:00.000Z', tradeId: '2', binanceOrderId: '2' }),
					],
				}),
			},
			tradingControl: { getPauseState, pause },
			notifyOperator,
			sseService: { broadcast },
		});

		const result = await service.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
			now: '2026-12-09T03:00:00.000Z',
		});

		expect(result.allowed).toBe(false);
		expect(result.reason).toBe('DAILY_LOSS_LIMIT_REACHED');
		expect(broadcast).toHaveBeenCalledTimes(1);
	});

	test('blocks BUY, auto-pauses with auto_risk_limit, and notifies on LOSS_STREAK_LIMIT_REACHED', async () => {
		process.env.AUTO_TRADE_MAX_CONSECUTIVE_LOSSES = '2';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const pause = jest.fn().mockResolvedValue({ paused: true, pausedReason: 'auto_risk_limit' });
		const getPauseState = jest.fn().mockResolvedValue({ paused: false });
		const notifyOperator = jest.fn().mockResolvedValue(true);

		const service = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockResolvedValue({
					fills: [
						makeFill({ symbol: 'BTCUSDT', side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-09T01:00:00.000Z', tradeId: '1', binanceOrderId: '1' }),
						makeFill({ symbol: 'BTCUSDT', side: 'SELL', qty: '1', price: '95', quoteQty: '95', filledAt: '2026-12-09T02:00:00.000Z', tradeId: '2', binanceOrderId: '2' }),
						makeFill({ symbol: 'ETHUSDT', side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-09T03:00:00.000Z', tradeId: '3', binanceOrderId: '3' }),
						makeFill({ symbol: 'ETHUSDT', side: 'SELL', qty: '1', price: '90', quoteQty: '90', filledAt: '2026-12-09T04:00:00.000Z', tradeId: '4', binanceOrderId: '4' }),
					],
				}),
			},
			tradingControl: { getPauseState, pause },
			notifyOperator,
		});

		const result = await service.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
			now: '2026-12-09T05:00:00.000Z',
		});

		expect(result.allowed).toBe(false);
		expect(result.reason).toBe('LOSS_STREAK_LIMIT_REACHED');
		expect(pause).toHaveBeenCalledWith({
			actor: 'auto_risk_limit',
			reason: 'auto_risk_limit',
		});
		expect(notifyOperator).toHaveBeenCalledTimes(1);
	});

	test('fails closed with RISK_STATE_UNAVAILABLE when live auto-trade and ledger disabled or unreadable', async () => {
		process.env.AUTO_TRADE_MAX_OPEN_POSITIONS = '2';

		const disabledService = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => false,
				isConfigured: () => false,
				listFills: jest.fn(),
			},
		});
		const disabledResult = await disabledService.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
		});
		expect(disabledResult).toEqual({
			allowed: false,
			reason: 'RISK_STATE_UNAVAILABLE',
		});

		const failingService = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockRejectedValue(new Error('firestore down')),
			},
		});
		const failingResult = await failingService.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
		});
		expect(failingResult).toEqual({
			allowed: false,
			reason: 'RISK_STATE_UNAVAILABLE',
		});

		const truncatedService = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockResolvedValue({ fills: [], scanTruncated: true }),
			},
		});
		const truncatedResult = await truncatedService.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: false,
		});
		expect(truncatedResult).toEqual({
			allowed: false,
			reason: 'RISK_STATE_UNAVAILABLE',
		});
	});

	test('dryRun evaluation does not persist global pause or notify operator on loss limit breach', async () => {
		process.env.AUTO_TRADE_MAX_DAILY_LOSS = '25';
		process.env.ENABLE_TRADE_LEDGER = 'true';

		const pause = jest.fn();
		const notifyOperator = jest.fn();
		const service = createPortfolioRiskGuardService({
			tradeLedger: {
				isEnabled: () => true,
				isConfigured: () => true,
				listFills: jest.fn().mockResolvedValue({
					fills: [
						makeFill({ symbol: 'BTCUSDT', side: 'BUY', qty: '1', price: '100', quoteQty: '100', filledAt: '2026-12-09T01:00:00.000Z', tradeId: '1', binanceOrderId: '1' }),
						makeFill({ symbol: 'BTCUSDT', side: 'SELL', qty: '1', price: '70', quoteQty: '70', filledAt: '2026-12-09T02:00:00.000Z', tradeId: '2', binanceOrderId: '2' }),
					],
				}),
			},
			tradingControl: { getPauseState: jest.fn(), pause },
			notifyOperator,
		});

		const result = await service.evaluateBuyGuardrails({
			environment: 'testnet',
			orderNotional: 50,
			dryRun: true,
			now: '2026-12-09T03:00:00.000Z',
		});

		expect(result.allowed).toBe(false);
		expect(result.reason).toBe('DAILY_LOSS_LIMIT_REACHED');
		expect(pause).not.toHaveBeenCalled();
		expect(notifyOperator).not.toHaveBeenCalled();
	});

	test('AlertSignalRouter blocks BUY before durable reservation when guardrail trips and status exposes riskGuards', async () => {
		const { routeAlertToOrder } = require('../../src/services/trading/AlertSignalRouter');
		const { portfolioRiskGuardService } = require('../../src/services/trading/PortfolioRiskGuardService');
		const { getStatus } = require('../../src/controllers/status');

		const savedRouterEnv = {
			ENABLE_AUTO_TRADE: process.env.ENABLE_AUTO_TRADE,
			AUTO_TRADE_DRY_RUN: process.env.AUTO_TRADE_DRY_RUN,
			ENABLE_BINANCE_TRADING: process.env.ENABLE_BINANCE_TRADING,
			BINANCE_TRADING_ENVIRONMENT: process.env.BINANCE_TRADING_ENVIRONMENT,
			BINANCE_TRADING_ALLOWED_SYMBOLS: process.env.BINANCE_TRADING_ALLOWED_SYMBOLS,
			BINANCE_TRADING_MAX_NOTIONAL: process.env.BINANCE_TRADING_MAX_NOTIONAL,
			BINANCE_TRADING_ENV: process.env.BINANCE_TRADING_ENV,
			BINANCE_API_KEY: process.env.BINANCE_API_KEY,
			BINANCE_API_SECRET: process.env.BINANCE_API_SECRET,
			ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION: process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION,
			AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT: process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT,
		};

		try {
			process.env.ENABLE_AUTO_TRADE = 'true';
			process.env.AUTO_TRADE_DRY_RUN = 'false';
			process.env.ENABLE_BINANCE_TRADING = 'true';
			process.env.BINANCE_TRADING_ENV = 'testnet';
			process.env.BINANCE_TRADING_MAX_NOTIONAL = '500';
			process.env.BINANCE_TRADING_ALLOWED_SYMBOLS = 'BTCUSDT';
			process.env.BINANCE_API_KEY = 'test-key';
			process.env.BINANCE_API_SECRET = 'test-secret';
			process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'true';
			process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'false';
			process.env.AUTO_TRADE_MAX_OPEN_POSITIONS = '1';

			const spy = jest.spyOn(portfolioRiskGuardService, 'evaluateBuyGuardrails')
				.mockResolvedValueOnce({ allowed: false, reason: 'MAX_OPEN_POSITIONS_REACHED' });

			const outcome = await routeAlertToOrder({
				alert: { enriched: { sentiment_score: 0.8, current_price: 50000 } },
				parsed: { exchange: 'BINANCE', symbol: 'BTCUSDT', rawTimeframe: '60', timeframe: '1h', side: 'BUY' },
				signalId: 'sig-1497-1',
			});

			expect(outcome).toEqual({
				executed: false,
				reason: 'MAX_OPEN_POSITIONS_REACHED',
				symbol: 'BTCUSDT',
				side: 'BUY',
			});
			expect(spy).toHaveBeenCalledTimes(1);
			spy.mockRestore();

			const statusPayload = getStatus({ skipTelemetrySync: true });
			expect(statusPayload.trading).toBeDefined();
			expect(statusPayload.trading.autoTrade.riskGuards).toMatchObject({
				configured: true,
				limits: {
					maxOpenPositions: 1,
					maxTotalExposure: null,
					maxDailyLoss: null,
					maxConsecutiveLosses: null,
				},
			});
		} finally {
			for (const [k, v] of Object.entries(savedRouterEnv)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
});
