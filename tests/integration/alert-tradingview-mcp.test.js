/* global saveEnv, restoreEnv */

const request = require('supertest');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const { initializeNotificationServices, resetNotificationManagerForTesting } = require('../../src/controllers/webhooks/handlers/alert/alert');
const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');

jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({
	tradingViewMcpService: {
		isEnabled: jest.fn(() => true),
		enrichFromAlertText: jest.fn(),
	},
}));

describe('Alert TradingView MCP Integration', () => {
	let mockTelegramSendMessage;
	let savedEnv;

	beforeEach(async () => {
		savedEnv = saveEnv();
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-key',
			ENABLE_TRADINGVIEW_MCP_ENRICHMENT: 'true',
			ENABLE_GEMINI_GROUNDING: 'false',
			TELEGRAM_CHAT_ID: '123456789',
			BOT_TOKEN: 'test-bot-token',
			ENABLE_TELEGRAM_BOT: 'true',
		});

		jest.clearAllMocks();
		resetNotificationManagerForTesting();

		mockTelegramSendMessage = jest.fn().mockResolvedValue({ message_id: 'test-message-id' });
		const bot = {
			telegram: {
				sendMessage: mockTelegramSendMessage,
				getMe: jest.fn().mockResolvedValue({ id: 123456789, username: 'TestBot' }),
			},
		};

		global.fetch = jest.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ success: true }),
		});

		await initializeNotificationServices(bot);
		app.use('/api', getRoutes());
	});

	afterEach(() => {
		restoreEnv(savedEnv);
		if (app._router && app._router.stack && app._router.stack.length > 0) {
			app._router.stack.pop();
		}
	});

	it('enriches TradingView signal alerts using MCP output', async () => {
		tradingViewMcpService.enrichFromAlertText.mockResolvedValue({
			original_text: 'BTCUSDT(240) pasó a señal de VENTA',
			sentiment: 'BEARISH',
			sentiment_score: -0.7,
			insights: ['Señal detectada: VENTA para BTCUSDT en 4h (BINANCE)'],
			technical_levels: { supports: ['65,664.12'], resistances: ['69,468.88'] },
			sources: [],
			truncated: false,
			tradingViewEnrichmentApplied: true,
			extraText: '*Model used*: `tradingview-mcp`',
		});

		const response = await request(app)
			.post('/api/webhook/alert?useTradingViewData=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BTCUSDT(240) pasó a señal de VENTA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.enriched).toBe(true);
		expect(tradingViewMcpService.enrichFromAlertText).toHaveBeenCalledWith(
			'BTCUSDT(240) pasó a señal de VENTA',
			expect.objectContaining({
				tokenUsage: expect.objectContaining({ bySource: expect.any(Object) }),
			}),
		);
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);

		const telegramPayload = mockTelegramSendMessage.mock.calls[0][1];
		expect(telegramPayload).toContain('*Key Insights*');
		expect(telegramPayload).toContain('Sentiment: BEARISH');
	});

	it('uses an explicit alert trigger in the delivered trade plan', async () => {
		const text = 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 101';
		tradingViewMcpService.enrichFromAlertText.mockImplementation(async original_text => ({
			original_text, sentiment: 'BULLISH', sentiment_score: 0.7, insights: [],
			current_price: 100, invalidation_level: 96, target_level: 111,
			levelsSource: 'tradingview-mcp', tradingViewEnrichmentApplied: true,
		}));
		await request(app).post('/api/webhook/alert?useTradingViewData=true')
			.set('x-api-key', 'test-key').send({ text }).expect(200);
		const message = mockTelegramSendMessage.mock.calls[0][1];
		expect(message).toContain('Reference quote: 100');
		expect(message.match(/Entry trigger: 101/g)).toHaveLength(2);
		expect(message).toMatch(/Risk\/Reward: 2(?:\n|$)/);
	});

	it('does not treat an enrichment-supplied original text as a caller trigger', async () => {
		tradingViewMcpService.enrichFromAlertText.mockResolvedValue({
			original_text: 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 101',
			sentiment: 'BULLISH', sentiment_score: 0.7, insights: [],
			current_price: 100, invalidation_level: 95, target_level: 110,
			levelsSource: 'tradingview-mcp', tradingViewEnrichmentApplied: true,
		});
		await request(app).post('/api/webhook/alert?useTradingViewData=true')
			.set('x-api-key', 'test-key').send({ text: 'BINANCE:BTCUSDT (1h) BUY' }).expect(200);
		const message = mockTelegramSendMessage.mock.calls[0][1];
		expect(message).not.toContain('Entry trigger:');
		expect(message).toMatch(/Risk\/Reward: 2(?:\n|$)/);
	});

	it('keeps webhook fail-open when MCP does not match signal pattern', async () => {
		tradingViewMcpService.enrichFromAlertText.mockResolvedValue(null);

		const response = await request(app)
			.post('/api/webhook/alert?useTradingViewData=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'Mensaje genérico sin patrón' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.enriched).toBe(false);
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
	});

	it('returns confluence metadata in TradingView dry-run responses without delivery', async () => {
		tradingViewMcpService.enrichFromAlertText.mockResolvedValue({
			original_text: 'BTCUSDT(240) pasó a señal de COMPRA',
			sentiment: 'NEUTRAL',
			sentiment_score: 0.1,
			insights: ['Confluencia contradictoria: SELL - Senales Mixtas - Confianza: 81'],
			confluenceData: {
				confluence: {
					recommendation: 'SELL',
					confidence: 81,
					signals_agree: false,
				},
			},
			multiTimeframeData: {
				alignment: 'bearish',
			},
			sources: [],
			truncated: false,
			tradingViewEnrichmentApplied: true,
			extraText: '*Model used*: `tradingview-mcp`',
		});

		const response = await request(app)
			.post('/api/webhook/alert?useTradingViewData=true&dryRun=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BTCUSDT(240) pasó a señal de COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.dryRun).toBe(true);
		expect(response.body.enriched).toBe(true);
		expect(response.body.payload.enrichedData.tradingViewEnrichmentApplied).toBe(true);
		expect(response.body.payload.enrichedData.confluenceData.confluence.recommendation).toBe('SELL');
		expect(response.body.payload.enrichedData.multiTimeframeData.alignment).toBe('bearish');
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('returns current_price and price_data in TradingView dry-run responses without delivery', async () => {
		tradingViewMcpService.enrichFromAlertText.mockResolvedValue({
			original_text: 'BTCUSDT(240) pasó a señal de COMPRA',
			sentiment: 'BULLISH',
			sentiment_score: 0.8,
			current_price: 64863.03,
			price_data: { current_price: 64863.03, high: 65000, low: 64000 },
			insights: ['Señal detectada'],
			sources: [],
			truncated: false,
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'full',
			extraText: '*Model used*: `tradingview-mcp`',
		});

		const response = await request(app)
			.post('/api/webhook/alert?useTradingViewData=true&dryRun=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BTCUSDT(240) pasó a señal de COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.dryRun).toBe(true);
		expect(response.body.enriched).toBe(true);
		expect(response.body.payload.enrichedData.tradingViewEnrichmentApplied).toBe(true);
		expect(response.body.payload.enrichedData.current_price).toBe(64863.03);
		expect(response.body.payload.enrichedData.price_data).toEqual({ current_price: 64863.03, high: 65000, low: 64000 });
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('does not use TradingView MCP when query param is missing', async () => {
		tradingViewMcpService.enrichFromAlertText.mockResolvedValue({
			original_text: 'BTCUSDT(240) pasó a señal de VENTA',
			sentiment: 'BEARISH',
			sentiment_score: -0.7,
			insights: ['Señal detectada'],
			technical_levels: { supports: ['65,664.12'], resistances: ['69,468.88'] },
			sources: [],
			truncated: false,
			extraText: '*Model used*: `tradingview-mcp`',
		});

		const response = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: 'BTCUSDT(240) pasó a señal de VENTA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.enriched).toBe(false);
		expect(tradingViewMcpService.enrichFromAlertText).not.toHaveBeenCalled();
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
	});
});
