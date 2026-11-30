/* global jest, describe, it, beforeEach, afterEach, expect */

const request = require('supertest');
const express = require('express');
const { getRoutes } = require('../../src/routes');
const genaiClient = require('../../src/services/grounding/genaiClient');
const gemini = require('../../src/services/grounding/gemini');
const { GEMINI_MODEL_NAME_FALLBACK } = require('../../src/services/grounding/config');
const { initializeNotificationServices, resetNotificationManagerForTesting } = require('../../src/controllers/webhooks/handlers/alert/alert');

// Define mock search results
const mockSearchResults = [
	{
		title: 'Test Result 1',
		snippet: 'Bitcoin breakout above key resistance level with strong volume momentum',
		url: 'https://test1.com',
		sourceDomain: 'test1.com',
	},
	{
		title: 'Test Result 2',
		snippet: 'Support and resistance trend analysis for BTC',
		url: 'https://test2.com',
		sourceDomain: 'test2.com',
	},
];

// Mock the Gemini API client
jest.mock('../../src/services/grounding/genaiClient');

describe('Alert Grounding Integration', () => {
	let app;
	let bot;
	let mockTelegramSendMessage;
	let mockFetch;
	let savedEnv;

	beforeEach(async () => {
		savedEnv = saveEnv();
		// Mock environment variables
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-key',
			ENABLE_GEMINI_GROUNDING: 'true',
			GEMINI_API_KEY: 'test-gemini-key',
			TELEGRAM_CHAT_ID: '123456789',
			TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID: '987654321',
			BOT_TOKEN: 'test-bot-token',
			ENABLE_TELEGRAM_BOT: 'true',
			ENABLE_WHATSAPP_ALERTS: 'false',
			WHATSAPP_API_URL: 'https://api.greenapi.com/waInstance123/',
			WHATSAPP_API_KEY: 'test-whatsapp-key',
			WHATSAPP_CHAT_ID: '120363000000000000@g.us',
		});

		// Reset all mocks
		jest.clearAllMocks();
		resetNotificationManagerForTesting();

		// Default mock implementations for genaiClient
		genaiClient.search = jest.fn().mockResolvedValue({
			results: mockSearchResults,
		});

		genaiClient.llmCallv2 = jest.fn().mockResolvedValue({
			text: JSON.stringify({
				sentiment: 'BULLISH',
				sentiment_score: 0.9,
				insights: ['Insight 1', 'Insight 2'],
				invalidation_level: '$48000',
				target_level: '$55000',
				setup_type: 'breakout',
				setup_evidence: 'Volume confirms resistance breakout',
				risk_reward_ratio: '2:1',
			}),
			citations: mockSearchResults,
		});

		// Mock Telegram bot
		mockTelegramSendMessage = jest.fn().mockResolvedValue({ message_id: 'test-message-id' });
		bot = {
			telegram: {
				sendMessage: mockTelegramSendMessage,
				getMe: jest.fn().mockResolvedValue({ id: 123456789, username: 'TestBot' }),
			},
		};

		// Mock fetch for WhatsApp (will be disabled anyway in baseline)
		mockFetch = jest.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ success: true, idMessage: 'test-wa-message-id' }),
		});
		global.fetch = mockFetch;

		// Initialize notification services
		await initializeNotificationServices(bot);

		// Mount routes on fresh isolated express app
		app = express();
		app.use(express.json());
		app.use('/api', getRoutes(bot));
	});

	afterEach(() => {
		restoreEnv(savedEnv);
		delete global.fetch;
	});

	describe('POST /api/webhook/alert', () => {
		it('reports when the shared validator truncates alert text', async () => {
			const response = await request(app)
				.post('/api/webhook/alert?dryRun=true').set('x-api-key', 'test-key')
				.send({ text: 'A'.repeat(4001) })
				.expect(200);

			expect(response.body).toEqual(expect.objectContaining({
				truncated: true,
				originalLength: 4001,
				deliveredLength: 4003,
			}));
		});

		it('should enrich alert with grounded context', async () => {
			const alertText = 'Bitcoin breaks $50,000 mark';

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: alertText })
				.expect(200);

			console.log('Response body:', JSON.stringify(response.body, null, 2));
			console.log('Mock Telegram calls:', mockTelegramSendMessage.mock.calls.length);

			expect(response.body.success).toBe(true);
			expect(response.body.enriched).toBe(true);
			expect(Array.isArray(response.body.results)).toBe(true);

			// Verify at least telegram is in results
			const telegramResult = response.body.results.find(r => r.channel === 'telegram');
			expect(telegramResult).toBeDefined();
			expect(telegramResult.success).toBe(true);

			// Verify Telegram message content
			if (mockTelegramSendMessage.mock.calls.length > 0) {
				const telegramCall = mockTelegramSendMessage.mock.calls[0];
				const messageText = telegramCall[1];
				// Assertions for new enriched format
				expect(messageText).toContain('Sentiment: BULLISH');
				expect(messageText).toContain('*Key Insights*');
				expect(messageText).toContain('Insight 1');
				expect(messageText).toContain('Risk Parameters');
				expect(messageText).toContain('Setup: breakout');
				expect(messageText).toContain('Invalidation: $48000');
				expect(messageText).toContain('Target: $55000');
				expect(messageText).toContain('Plan: unavailable or unverified');
				expect(messageText).not.toContain('Risk/Reward:');
				expect(messageText).not.toContain('*Technical Levels*');
				expect(messageText).toContain('*Sources*');
				expect(messageText).toContain('[Test Result 1](https://test1.com)');
			}
		}, 10000);

		it('should retry webhook enrichment with the fallback Gemini model on transient 500 INTERNAL errors', async () => {
			genaiClient.llmCallv2
				.mockRejectedValueOnce(Object.assign(
					new Error('LLM call failed: ApiError: {"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}'),
					{ status: 500 },
				))
				.mockResolvedValueOnce({
					text: JSON.stringify({
						sentiment: 'BULLISH',
						sentiment_score: 0.9,
						insights: ['Fallback Insight'],
					}),
					citations: mockSearchResults,
					modelUsed: 'gemini-2.5-flash-lite',
				});

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: 'Bitcoin breaks $50,000 mark after volatile trading' })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.enriched).toBe(true);
			expect(genaiClient.llmCallv2).toHaveBeenCalledTimes(2);
			expect(genaiClient.llmCallv2).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({
					opts: expect.objectContaining({
						model: GEMINI_MODEL_NAME_FALLBACK,
					}),
				}),
			);

			const telegramResult = response.body.results.find(r => r.channel === 'telegram');
			expect(telegramResult).toBeDefined();
			expect(telegramResult.success).toBe(true);
		});

		it('should handle invalid Gemini JSON by degrading to safe alert', async () => {
			// Mock invalid JSON response
			genaiClient.llmCallv2.mockResolvedValue({
				text: 'Invalid JSON',
				citations: mockSearchResults,
			});

			const alertText = 'Test alert';

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: alertText })
				.expect(200);

			expect(response.body.success).toBe(true);
			// Should be true because we degrade to a safe enriched alert
			expect(response.body.enriched).toBe(true);
			expect(Array.isArray(response.body.results)).toBe(true);

			// Verify telegram result
			const telegramResult = response.body.results.find(r => r.channel === 'telegram');
			expect(telegramResult).toBeDefined();
			expect(telegramResult.success).toBe(true);

			// Verify message content indicates degradation
			if (mockTelegramSendMessage.mock.calls.length > 0) {
				const telegramCall = mockTelegramSendMessage.mock.calls[0];
				const messageText = telegramCall[1];
				expect(messageText).toContain('NEUTRAL');
				// The degraded alert might have specific insights or empty ones
				// Depending on implementation of _createDegradedAlert
			}
		});

		it('should handle grounding failure gracefully', async () => {
			// Mock search failure
			genaiClient.search.mockRejectedValueOnce(new Error('Search API error'));

			const alertText = 'Test alert';

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: alertText })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.enriched).toBe(false);
			expect(Array.isArray(response.body.results)).toBe(true);

			// Verify telegram result in results array
			const telegramResult = response.body.results.find(r => r.channel === 'telegram');
			expect(telegramResult).toBeDefined();
			expect(telegramResult.success).toBe(true);
		});

		it('should respect grounding timeout', async () => {
			// Simulate grounded summary taking too long by never resolving the
			// generateEnrichedAlert function (groundAlert times out around it)
			jest.spyOn(gemini, 'generateEnrichedAlert').mockImplementationOnce(() => new Promise(() => {
				// never resolve to trigger grounding timeout
			}));

			const alertText = 'Test alert';

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: alertText })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.enriched).toBe(false);
			expect(Array.isArray(response.body.results)).toBe(true);

			// Verify telegram result
			const telegramResult = response.body.results.find(r => r.channel === 'telegram');
			expect(telegramResult).toBeDefined();
			expect(telegramResult.success).toBe(true);
		}, 15000);

		it('should handle disabled grounding gracefully', async () => {
			process.env.ENABLE_GEMINI_GROUNDING = 'false';

			const alertText = 'Test alert';

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: alertText })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.enriched).toBe(false);
			expect(Array.isArray(response.body.results)).toBe(true);

			// Verify no API calls were made
			expect(genaiClient.search).not.toHaveBeenCalled();
			expect(genaiClient.llmCallv2).not.toHaveBeenCalled();

			// Verify telegram result
			const telegramResult = response.body.results.find(r => r.channel === 'telegram');
			expect(telegramResult).toBeDefined();
			expect(telegramResult.success).toBe(true);
		});

		it('routes alert delivery to requested channels only and reports requested channels', async () => {
			process.env.ENABLE_GEMINI_GROUNDING = 'false';
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.greenapi.com/waInstance123/';
			process.env.WHATSAPP_API_KEY = 'test-whatsapp-key';
			process.env.WHATSAPP_CHAT_ID = '120363000000000000@g.us';
			resetNotificationManagerForTesting();
			await initializeNotificationServices(bot);

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({
					text: 'Route this only to telegram',
					channels: ['telegram'],
					telegramChatId: '-100999888777',
				})
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.requestedChannels).toEqual(['telegram']);
			expect(response.body.deliveredChannels).toEqual(['telegram']);
			expect(response.body.results).toHaveLength(1);
			expect(response.body.results[0]).toEqual(expect.objectContaining({
				channel: 'telegram',
				success: true,
			}));
			expect(mockTelegramSendMessage).toHaveBeenCalledWith(
				'-100999888777',
				expect.any(String),
				expect.any(Object),
			);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('routes alert delivery to whatsapp when requested and handles successful idMessage response', async () => {
			process.env.ENABLE_GEMINI_GROUNDING = 'false';
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.greenapi.com/waInstance123/';
			process.env.WHATSAPP_API_KEY = 'test-whatsapp-key';
			process.env.WHATSAPP_CHAT_ID = '120363000000000000@g.us';
			resetNotificationManagerForTesting();
			await initializeNotificationServices(bot);

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({
					text: 'Route this to whatsapp',
					channels: ['whatsapp'],
					whatsappChatId: '120363999999999999@g.us',
				})
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.requestedChannels).toEqual(['whatsapp']);
			expect(response.body.deliveredChannels).toEqual(['whatsapp']);
			expect(response.body.results).toHaveLength(1);
			expect(response.body.results[0]).toEqual(expect.objectContaining({
				channel: 'whatsapp',
				success: true,
				messageId: 'test-wa-message-id',
			}));
			expect(mockTelegramSendMessage).not.toHaveBeenCalled();
			expect(mockFetch).toHaveBeenCalled();
		});

		it('returns 400 when alert webhook receives an unsupported channel name', async () => {
			process.env.ENABLE_GEMINI_GROUNDING = 'false';

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({
					text: 'Bad channel request',
					channels: ['telegram', 'slack'],
				})
				.expect(400);

			expect(response.body.error).toContain('Unknown channel');
			expect(response.body.error).toContain('slack');
			expect(mockTelegramSendMessage).not.toHaveBeenCalled();
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('routes multiple symbols to their configured channels', async () => {
			process.env.ENABLE_GEMINI_GROUNDING = 'false';
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/token';
			mockFetch.mockResolvedValue({ ok: true, json: async () => ({ id: 'discord-message-id' }) });
			resetNotificationManagerForTesting();
			await initializeNotificationServices(bot);

			const response = await request(app)
				.post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({
					text: 'BTCUSDT and NVDA momentum update',
					symbolRoutes: {
						BTCUSDT: { channels: ['telegram'] },
						NVDA: { channels: ['discord'] },
					},
				})
				.expect(200);

			expect(response.body.requestedChannels).toEqual(['telegram', 'discord']);
			expect(response.body.deliveredChannels).toEqual(['telegram', 'discord']);
			expect(response.body.results).toEqual(expect.arrayContaining([
				expect.objectContaining({ channel: 'telegram', symbol: 'BTCUSDT', success: true }),
				expect.objectContaining({ channel: 'discord', symbol: 'NVDA', success: true }),
			]));
			expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
			expect(mockFetch).toHaveBeenCalledWith(
				'https://discord.com/api/webhooks/123/token?wait=true',
				expect.objectContaining({ method: 'POST' }),
			);
		});

		it('should pass sanitized search query and asset context for BATS exchange alerts', async () => {
			const alertText = 'BATS:TSM(D) cambió a señal de VENTA';

			const response = await request(app)
				.post('/api/webhook/alert')
				.set('x-api-key', 'test-key')
				.send({ text: alertText })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.enriched).toBe(true);
			expect(genaiClient.search).toHaveBeenCalledWith(expect.objectContaining({
				query: expect.stringContaining('TSM stock'),
			}));
			const searchQuery = genaiClient.search.mock.calls[0][0].query;
			expect(searchQuery).not.toContain('BATS:');
		});

		it('should enforce GROUNDING_MAX_LENGTH on the enrichment prompt while delivering full untruncated alert text', async () => {
			process.env.GROUNDING_MAX_LENGTH = '60';

			const fullText = 'Bitcoin surges past all-time highs as institutional demand accelerates across global crypto spot and futures markets with record trading volumes.';
			expect(fullText.length).toBeGreaterThan(100);

			const response = await request(app)
				.post('/api/webhook/alert')
				.set('x-api-key', 'test-key')
				.send({ text: fullText })
				.expect(200);

			expect(response.body.success).toBe(true);
			expect(response.body.enriched).toBe(true);

			// Verify genaiClient.llmCallv2 received prompt containing only bounded alert text (60 chars)
			expect(genaiClient.llmCallv2).toHaveBeenCalled();
			const llmCallArgs = genaiClient.llmCallv2.mock.calls[0][0];
			expect(llmCallArgs.userPrompt).toBeDefined();
			expect(llmCallArgs.userPrompt).toContain(fullText.slice(0, 60));
			expect(llmCallArgs.userPrompt).not.toContain(fullText);

			// Verify Telegram received the FULL untruncated text in message header
			expect(mockTelegramSendMessage).toHaveBeenCalled();
			const sentMessage = mockTelegramSendMessage.mock.calls[0][1];
			expect(sentMessage).toContain('Bitcoin surges past all\\-time highs as institutional demand accelerates across global crypto spot and futures markets with record trading volumes');
		});
	});
});
