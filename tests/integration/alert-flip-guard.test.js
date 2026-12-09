/* global jest, describe, it, beforeEach, afterEach, expect */

const request = require('supertest');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const {
	initializeNotificationServices,
	resetNotificationManagerForTesting,
} = require('../../src/controllers/webhooks/handlers/alert/alert');
const { signalFlipGuard } = require('../../src/services/alerts/signalFlipGuard');
const { signalRepeatCooldown } = require('../../src/services/alerts/signalRepeatCooldown');
const { notificationRedriveService } = require('../../src/services/notification/NotificationRedriveService');

const SELL_TEXT = 'BINANCE:ETHUSDT (4h) VENTA — initial alert';
const BUY_TEXT = 'BINANCE:ETHUSDT (4h) COMPRA — flip alert';

function saveEnv() {
	return Object.fromEntries(
		Object.entries(process.env).filter(([key]) => (
			key === 'WEBHOOK_API_KEY'
			|| key === 'ENABLE_TELEGRAM_BOT'
			|| key === 'ENABLE_WHATSAPP_ALERTS'
			|| key === 'BOT_TOKEN'
			|| key === 'TELEGRAM_CHAT_ID'
			|| key === 'ENABLE_GEMINI_GROUNDING'
			|| key === 'ENABLE_ALERT_FLIP_GUARD'
			|| key === 'ALERT_FLIP_COOLDOWN_HOURS'
			|| key === 'ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION'
			|| key === 'NOTIFICATION_REDRIVE_WORKER_ROLE'
			|| key === 'ENABLE_NOTIFICATION_REDRIVE'
		)),
	);
}

function restoreEnv(saved) {
	for (const key of Object.keys(saved)) {
		process.env[key] = saved[key];
	}
	for (const key of [
		'ENABLE_ALERT_FLIP_GUARD',
		'ALERT_FLIP_COOLDOWN_HOURS',
		'ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION',
	]) {
		if (!(key in saved)) delete process.env[key];
	}
}

describe('Alert flip guard endpoint behavior', () => {
	let savedEnv;
	let mockTelegramSendMessage;
	let mockBot;

	beforeEach(async () => {
		savedEnv = saveEnv();
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-key',
			ENABLE_TELEGRAM_BOT: 'true',
			ENABLE_WHATSAPP_ALERTS: 'false',
			BOT_TOKEN: 'test-bot-token',
			TELEGRAM_CHAT_ID: '123456789',
			ENABLE_GEMINI_GROUNDING: 'false',
			ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION: 'false',
			NOTIFICATION_REDRIVE_WORKER_ROLE: 'disabled',
			ENABLE_NOTIFICATION_REDRIVE: 'false',
		});

		jest.clearAllMocks();
		resetNotificationManagerForTesting();
		signalFlipGuard.reset();
		signalRepeatCooldown.reset();
		notificationRedriveService._resetForTesting();

		mockTelegramSendMessage = jest.fn().mockResolvedValue({ message_id: 'flip-msg-id' });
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
		restoreEnv(savedEnv);
		signalFlipGuard.reset();
		signalRepeatCooldown.reset();
		notificationRedriveService._resetForTesting();
		if (app._router && app._router.stack && app._router.stack.length > 0) {
			app._router.stack.pop();
		}
	});

	it('delivers both alerts unchanged when the flip guard is disabled', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'false';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: SELL_TEXT })
			.expect(200);
		const second = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);

		expect(second.body.flipContext).toBeUndefined();
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(2);
		const secondText = mockTelegramSendMessage.mock.calls[1][1];
		expect(secondText).not.toMatch(/señal opuesta/);
	});

	it('annotates the opposite-direction alert and reports flipContext', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';
		process.env.ALERT_FLIP_COOLDOWN_HOURS = '24';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: SELL_TEXT })
			.expect(200);
		const second = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);

		expect(second.body.flipContext).toBeDefined();
		expect(second.body.flipContext.previousDirection).toBe('SELL');
		expect(second.body.flipContext.symbol).toBe('ETHUSDT');
		expect(second.body.flipContext.hoursDelta).toBeGreaterThanOrEqual(0);
		expect(second.body.flipContext.previousAt).toMatch(/T.*Z$/);
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(2);

		const secondText = mockTelegramSendMessage.mock.calls[1][1];
		expect(secondText).toMatch(/⚠️/);
		expect(secondText).toMatch(/señal opuesta/);
		expect(secondText).toMatch(/VENTA/);
	});

	it('does not annotate when the cooldown window has elapsed', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';
		process.env.ALERT_FLIP_COOLDOWN_HOURS = '1';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: SELL_TEXT })
			.expect(200);

		// Force the recorded timestamp into the past by clearing the store and
		// recording an old fire directly so the second alert is outside the
		// cooldown window.
		signalFlipGuard.reset();
		const oldTime = Date.now() - 3 * 60 * 60 * 1000; // 3 hours ago
		signalFlipGuard.recordFire({ exchange: 'BINANCE', symbol: 'ETHUSDT', timeframe: '4h', side: 'SELL' }, oldTime);

		const second = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);

		expect(second.body.flipContext).toBeUndefined();
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(2);
		const secondText = mockTelegramSendMessage.mock.calls[1][1];
		expect(secondText).not.toMatch(/⚠️/);
	});

	it('treats same-side signals as not flipped', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);
		const second = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);

		expect(second.body.flipContext).toBeUndefined();
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(2);
		const secondText = mockTelegramSendMessage.mock.calls[1][1];
		expect(secondText).not.toMatch(/⚠️/);
	});

	it('exposes flip guard counters via signalFlipGuard.getStats', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: SELL_TEXT })
			.expect(200);
		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);

		const stats = signalFlipGuard.getStats();
		expect(stats.annotatedCount).toBe(1);
		expect(stats.cooldownHours).toBe(24);
		expect(stats.activeTrackedKeys).toBe(1);
		expect(stats.lastAnnotatedAt).toBeTruthy();
	});

	it('does not conflate unsupported timeframes with 1h signals', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:ETHUSDT (3M) VENTA — monthly alert' })
			.expect(200);
		const hourly = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:ETHUSDT (1H) COMPRA — hourly alert' })
			.expect(200);

		expect(hourly.body.flipContext).toBeUndefined();
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(2);
		expect(mockTelegramSendMessage.mock.calls[1][1]).not.toMatch(/señal opuesta/);
	});

	it('does not mutate live flip-guard state during dryRun requests', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: SELL_TEXT, dryRun: true })
			.expect(200);

		expect(signalFlipGuard.getStats().activeTrackedKeys).toBe(0);

		const live = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);

		expect(live.body.flipContext).toBeUndefined();
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(mockTelegramSendMessage.mock.calls[0][1]).not.toMatch(/señal opuesta/);
	});

	it('renders flip warning through the enriched notification formatter path', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';
		const MarkdownV2Formatter = require('../../src/services/notification/formatters/markdownV2Formatter');
		const formatter = new MarkdownV2Formatter();
		const rendered = formatter.formatEnriched({
			original_text: BUY_TEXT,
			sentiment: 'BULLISH',
			sentiment_score: 0.7,
			insights: ['ETH breakout above resistance'],
			technical_levels: { supports: [], resistances: [] },
			sources: [],
			flipWarning: '⚠️ señal opuesta hace 2h (VENTA)',
		});
		expect(rendered).toMatch(/⚠️/);
		expect(rendered).toMatch(/señal opuesta/);
	});

	it('preserves flip warnings when collapsing alerts into a burst', async () => {
		const { burstAggregator } = require('../../src/services/alerts/burstAggregator');
		const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';
		burstAggregator.reset();

		try {
			// Initial SELL delivered without burst aggregation
			await request(app)
				.post('/api/webhook/alert')
				.set('x-api-key', 'test-key')
				.send({ text: SELL_TEXT })
				.expect(200);

			// Enable burst aggregation with minSignals=2, windowMs=1000 so the next 2 BUY alerts collapse
			process.env.ENABLE_ALERT_SYNTH_BURST_AGGREGATION = 'true';
			process.env.ALERT_BURST_MIN_SIGNALS = '2';
			process.env.ALERT_BURST_WINDOW_MS = '1000';
			remoteConfigService.applyRuntimeConfig();

			const [b1, b2] = await Promise.all([
				request(app)
					.post('/api/webhook/alert')
					.set('x-api-key', 'test-key')
					.send({ text: BUY_TEXT })
					.expect(200),
				request(app)
					.post('/api/webhook/alert')
					.set('x-api-key', 'test-key')
					.send({ text: 'BINANCE:BTCUSDT (4h) COMPRA — burst member 2' })
					.expect(200),
			]);
			expect(b1.body.aggregated || b2.body.aggregated).toBe(true);
			const lastCall = mockTelegramSendMessage.mock.calls.at(-1)[1];
			expect(lastCall).toMatch(/ETHUSDT/);
			expect(lastCall).toMatch(/señal opuesta/);
		} finally {
			delete process.env.ENABLE_ALERT_SYNTH_BURST_AGGREGATION;
			delete process.env.ALERT_BURST_MIN_SIGNALS;
			delete process.env.ALERT_BURST_WINDOW_MS;
			remoteConfigService.applyRuntimeConfig();
			burstAggregator.reset();
		}
	});

	it('retains prior direction when an opposite-direction delivery fails', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';

		await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: SELL_TEXT })
			.expect(200);

		mockTelegramSendMessage.mockRejectedValueOnce(new Error('telegram down'));
		const failedAttempt = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);
		expect(failedAttempt.body.deliveredChannels).toEqual([]);

		mockTelegramSendMessage.mockResolvedValueOnce({ message_id: 'retry-ok' });
		const retry = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: BUY_TEXT })
			.expect(200);
		expect(retry.body.deliveredChannels).toEqual(['telegram']);
		expect(retry.body.flipContext).toBeDefined();
		expect(retry.body.flipContext.previousDirection).toBe('SELL');
		expect(mockTelegramSendMessage.mock.calls.at(-1)[1]).toMatch(/señal opuesta/);
	});

	it('updates flip history after successful automatic redelivery', async () => {
		process.env.ENABLE_ALERT_FLIP_GUARD = 'true';
		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
		process.env.NOTIFICATION_REDRIVE_WORKER_ROLE = 'web';

		try {
			await request(app)
				.post('/api/webhook/alert')
				.set('x-api-key', 'test-key')
				.send({ text: SELL_TEXT })
				.expect(200);

			mockTelegramSendMessage.mockRejectedValueOnce(new Error('telegram down'));
			const failedBuy = await request(app)
				.post('/api/webhook/alert')
				.set('x-api-key', 'test-key')
				.send({ text: BUY_TEXT })
				.expect(200);
			expect(failedBuy.body.deliveredChannels).toEqual([]);
			await new Promise((resolve) => setImmediate(resolve));

			for (const record of notificationRedriveService.inMemoryStore.values()) {
				record.nextAttemptAt = new Date(Date.now() - 1000);
			}
			mockTelegramSendMessage.mockResolvedValueOnce({ message_id: 'redrive-ok' });
			const sweepResult = await notificationRedriveService.sweep();
			expect(sweepResult.redriven).toBe(1);

			mockTelegramSendMessage.mockResolvedValueOnce({ message_id: 'sell-after-redrive' });
			const secondSell = await request(app)
				.post('/api/webhook/alert')
				.set('x-api-key', 'test-key')
				.send({ text: SELL_TEXT })
				.expect(200);
			expect(secondSell.body.deliveredChannels).toEqual(['telegram']);
			expect(secondSell.body.flipContext).toBeDefined();
			expect(secondSell.body.flipContext.previousDirection).toBe('BUY');
			expect(mockTelegramSendMessage.mock.calls.at(-1)[1]).toMatch(/señal opuesta/);
		} finally {
			notificationRedriveService.resetForTesting();
		}
	});
});