/* global jest, describe, it, beforeEach, afterEach, expect, saveEnv, restoreEnv */

jest.mock('../../src/services/trading/BinanceOrderService', () => ({
	binanceOrderService: {
		placeOrder: (...args) => mockPlaceOrder(...args),
		getStatus: () => ({
			enabled: true,
			configured: true,
			ready: true,
			status: 'ready',
			environment: 'testnet',
			allowedSymbols: ['BTCUSDT'],
			maxNotional: 1000,
		}),
	},
	getConfig: () => ({
		enabled: true,
		configured: true,
		environment: 'testnet',
		allowedSymbols: ['BTCUSDT'],
		maxNotional: 1000,
	}),
}));

jest.mock('../../src/controllers/webhooks/handlers/alert/grounding', () => ({
	enrichAlert: jest.fn(),
}));

const mockPlaceOrder = jest.fn();

const request = require('supertest');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const { initializeNotificationServices, resetNotificationManagerForTesting } = require('../../src/controllers/webhooks/handlers/alert/alert');
const { enrichAlert } = require('../../src/controllers/webhooks/handlers/alert/grounding');
const { outcomeAnnotationService } = require('../../src/services/alerts/outcomeAnnotationService');
const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');
const alertStorageService = require('../../src/services/storage/AlertStorageService');
const AlertSignalRouter = require('../../src/services/trading/AlertSignalRouter');
const { waitForBackgroundTasks } = require('../../src/lib/backgroundTaskTracker');

const BUY_ALERT = 'BINANCE:BTCUSDT(1h) pasó a señal de COMPRA';

describe('Alert outcome-informed suppression and auto-trade gating (#587)', () => {
	let savedEnv;
	let mockTelegramSendMessage;
	let mockBot;
	let summarizeSpy;
	let saveAlertSpy;

	beforeEach(async () => {
		savedEnv = saveEnv();
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-key',
			ENABLE_TELEGRAM_BOT: 'true',
			ENABLE_WHATSAPP_ALERTS: 'false',
			ENABLE_DISCORD_ALERTS: 'false',
			BOT_TOKEN: 'test-bot-token',
			TELEGRAM_CHAT_ID: '123456789',
			ENABLE_GEMINI_GROUNDING: 'true',
			ENABLE_SIGNAL_OUTCOME_TRACKING: 'false',
			ENABLE_FIRESTORE_ALERT_STORAGE: 'false',
			ENABLE_ALERT_MODERATION: 'false',
			ENABLE_OUTCOME_INFORMED_DELIVERY: 'true',
			ENABLE_OUTCOME_SUPPRESSION: 'true',
			OUTCOME_SUPPRESSION_MIN_SAMPLE: '10',
			OUTCOME_SUPPRESSION_MAX_EXPECTANCY_R: '-0.25',
			ENABLE_AUTO_TRADE: 'false',
			AUTO_TRADE_DRY_RUN: 'true',
			AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT: 'false',
		});

		jest.clearAllMocks();
		resetNotificationManagerForTesting();
		AlertSignalRouter.__resetForTesting();
		outcomeAnnotationService.resetCounters();
		mockPlaceOrder.mockResolvedValue({
			success: true,
			dryRun: true,
			environment: 'testnet',
			order: { orderId: 777, symbol: 'BTCUSDT', side: 'BUY', status: 'FILLED' },
		});
		enrichAlert.mockResolvedValue({
			original_text: BUY_ALERT,
			sentiment: 'BULLISH',
			sentiment_score: 0.8,
			current_price: 50000,
			setup_type: 'breakout',
			sources: [],
			truncated: false,
		});

		summarizeSpy = jest.spyOn(signalOutcomeService, 'summarizeOutcomes');
		saveAlertSpy = jest.spyOn(alertStorageService, 'saveAlert').mockResolvedValue('stored-alert-1');

		mockTelegramSendMessage = jest.fn().mockResolvedValue({ message_id: 'test-msg-id' });
		mockBot = {
			telegram: {
				sendMessage: mockTelegramSendMessage,
				getMe: jest.fn().mockResolvedValue({ id: 123456789, username: 'TestBot' }),
			},
		};

		await initializeNotificationServices(mockBot);
		app.use('/api', getRoutes(mockBot));
	});

	afterEach(() => {
		if (summarizeSpy) summarizeSpy.mockRestore();
		if (saveAlertSpy) saveAlertSpy.mockRestore();
		restoreEnv(savedEnv);
		outcomeAnnotationService.resetCounters();
		if (app._router && app._router.stack && app._router.stack.length > 0) {
			app._router.stack.pop();
		}
	});

	function postAlert(body = {}) {
		return request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_ALERT, ...body });
	}

	it('suppresses delivery, persists alert, logs, increments /api/status, and skips auto-trade on sustained negative expectancy', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		summarizeSpy.mockResolvedValueOnce({
			available: true,
			windows: {
				'30d': {
					bySide: {
						BUY: { totalSignals: 14, hitRatePercent: 21, expectancyR: -0.42, totalWins: 3, totalLosses: 11 },
					},
				},
			},
		});

		const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
		let res;
		try {
			res = await postAlert({ autoTrade: true }).expect(200);
		} finally {
			const logCalls = logSpy.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
			logSpy.mockRestore();
			expect(logCalls.some((line) => line.includes('negative_expectancy'))).toBe(true);
		}

		await waitForBackgroundTasks();

		expect(res.body.success).toBe(true);
		expect(res.body.suppressedOutcome).toBe(true);
		expect(res.body.suppressedRepeat).toBeUndefined();
		expect(res.body.suppressionReason).toBe('negative_expectancy');
		expect(res.body.results).toEqual([]);
		expect(res.body.deliveredChannels).toEqual([]);
		expect(res.body.autoTrade).toMatchObject({
			requested: true,
			executed: false,
			reason: 'NEGATIVE_EXPECTANCY_SUPPRESSED',
		});

		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
		expect(saveAlertSpy).toHaveBeenCalledWith(expect.objectContaining({
			suppressedOutcome: true,
			suppressionReason: 'negative_expectancy',
			outcomeAnnotation: expect.objectContaining({
				suppressed: true,
				suppressionReason: 'negative_expectancy',
				expectancyR: -0.42,
				sampleSize: 14,
			}),
		}));

		const statusRes = await request(app)
			.get('/api/status')
			.set('x-api-key', 'test-key')
			.expect(200);
		expect(statusRes.body.featureFlags.outcomeInformedSuppression).toBe(true);
		expect(statusRes.body.dependencies.outcomeInformedDelivery).toMatchObject({
			enabled: true,
			suppressionEnabled: true,
			suppressed: 1,
		});
		expect(typeof statusRes.body.dependencies.outcomeInformedDelivery.lastSuppressedAt).toBe('string');
	});

	it('never suppresses when sample size is below OUTCOME_SUPPRESSION_MIN_SAMPLE', async () => {
		summarizeSpy.mockResolvedValueOnce({
			available: true,
			windows: {
				'30d': {
					bySide: {
						BUY: { totalSignals: 7, hitRatePercent: 14, expectancyR: -0.6, totalWins: 1, totalLosses: 6 },
					},
				},
			},
		});

		const res = await postAlert().expect(200);
		expect(res.body.suppressedOutcome).toBeUndefined();
		expect(res.body.suppressionReason).toBeUndefined();
		expect(res.body.deliveredChannels).toEqual(['telegram']);
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(outcomeAnnotationService.getStats().suppressed).toBe(0);
	});

	it('delivers and executes dry-run auto-trade with expectancySnapshot in annotate mode', async () => {
		process.env.ENABLE_OUTCOME_SUPPRESSION = 'false';
		process.env.ENABLE_AUTO_TRADE = 'true';
		summarizeSpy.mockResolvedValueOnce({
			available: true,
			windows: {
				'30d': {
					bySide: {
						BUY: { totalSignals: 14, hitRatePercent: 21, expectancyR: -0.42, totalWins: 3, totalLosses: 11 },
					},
				},
			},
		});

		const res = await postAlert({ autoTrade: true }).expect(200);
		expect(res.body.suppressedOutcome).toBeUndefined();
		expect(res.body.deliveredChannels).toEqual(['telegram']);
		expect(res.body.autoTrade).toMatchObject({
			requested: true,
			executed: true,
			dryRun: true,
			expectancySnapshot: expect.objectContaining({
				expectancyR: -0.42,
				sampleSize: 14,
				suppressed: false,
			}),
		});
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
	});

	it('fails open and delivers when outcome lookup throws', async () => {
		summarizeSpy.mockRejectedValueOnce(new Error('firestore unavailable'));

		const res = await postAlert().expect(200);
		expect(res.body.suppressedOutcome).toBeUndefined();
		expect(res.body.deliveredChannels).toEqual(['telegram']);
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
	});

	it('does not increment /api/status suppressed counter on dryRun=true', async () => {
		summarizeSpy.mockResolvedValueOnce({
			available: true,
			windows: {
				'30d': {
					bySide: {
						BUY: { totalSignals: 14, hitRatePercent: 21, expectancyR: -0.42, totalWins: 3, totalLosses: 11 },
					},
				},
			},
		});

		const res = await postAlert({ dryRun: true }).expect(200);
		expect(res.body.dryRun).toBe(true);
		expect(res.body.outcomeAnnotation).toMatchObject({
			suppressed: true,
			suppressionReason: 'negative_expectancy',
		});
		expect(outcomeAnnotationService.getStats().suppressed).toBe(0);
	});

	it('does not suppress delivery or auto-trade when only ALL fallback or low expectancySampleCount is negative', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		enrichAlert.mockResolvedValue({
			original_text: BUY_ALERT,
			sentiment: 'BULLISH',
			sentiment_score: 0.8,
			current_price: 50000,
			sources: [],
			truncated: false,
		});

		// Missing bySide.BUY, falling back to negative ALL (SELL history)
		summarizeSpy.mockResolvedValueOnce({
			available: true,
			windows: {
				'30d': {
					ALL: { totalSignals: 12, expectancySampleCount: 12, hitRatePercent: 20, expectancyR: -0.6 },
					bySide: {
						SELL: { totalSignals: 12, expectancySampleCount: 12, hitRatePercent: 20, expectancyR: -0.6 },
					},
				},
			},
		});

		const fallbackRes = await postAlert({ autoTrade: true }).expect(200);
		await waitForBackgroundTasks();
		expect(fallbackRes.body.suppressedOutcome).toBeUndefined();
		expect(fallbackRes.body.deliveredChannels).toEqual(['telegram']);
		expect(fallbackRes.body.autoTrade.executed).toBe(true);

		AlertSignalRouter.__resetForTesting();

		// Side-specific BUY with 10 signals but only 1 R-bearing observation
		summarizeSpy.mockResolvedValueOnce({
			available: true,
			windows: {
				'30d': {
					bySide: {
						BUY: { totalSignals: 10, expectancySampleCount: 1, hitRatePercent: 40, expectancyR: -1.0 },
					},
				},
			},
		});

		const lowRRes = await postAlert({ autoTrade: true }).expect(200);
		await waitForBackgroundTasks();
		expect(lowRRes.body.suppressedOutcome).toBeUndefined();
		expect(lowRRes.body.deliveredChannels).toEqual(['telegram']);
		expect(lowRRes.body.autoTrade.executed).toBe(true);
		expect(outcomeAnnotationService.getStats().suppressed).toBe(0);
	});
});
