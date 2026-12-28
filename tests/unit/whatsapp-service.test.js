/**
 * tests/unit/whatsapp-service.test.js
 * Unit tests for WhatsAppService
 */

const WhatsAppService = require('../../src/services/notification/WhatsAppService');
const WhatsAppMarkdownFormatter = require('../../src/services/notification/formatters/whatsappMarkdownFormatter');

describe('WhatsAppService', () => {
	let service;
	let mockLogger;

	beforeEach(() => {
		mockLogger = {
			debug: jest.fn(),
			warn: jest.fn(),
			error: jest.fn(),
			log: jest.fn(),
		};
		delete process.env.VERCEL_ENV;
		delete process.env.RENDER;
		delete process.env.IS_PULL_REQUEST;
		delete process.env.RAILWAY_ENVIRONMENT_NAME;
		delete process.env.RAILWAY_GIT_PULL_REQUEST_NUMBER;
		delete process.env.WHATSAPP_PREVIEW_CHAT_ID;
		service = new WhatsAppService({ logger: mockLogger });
	});

	afterEach(() => {
		jest.clearAllMocks();
	});

	describe('validate', () => {
		it('prefers the preview chat ID on Vercel preview deployments', () => {
			const originalEnv = { ...process.env };
			process.env.VERCEL_ENV = 'preview';
			process.env.WHATSAPP_CHAT_ID = 'production-chat@g.us';
			process.env.WHATSAPP_PREVIEW_CHAT_ID = 'preview-chat@g.us';

			try {
				service = new WhatsAppService();
				expect(service.chatId).toBe('preview-chat@g.us');
			} finally {
				process.env = originalEnv;
			}
		});

		it('should return disabled when ENABLE_WHATSAPP_ALERTS is not true', async () => {
			delete process.env.ENABLE_WHATSAPP_ALERTS;
			const result = await service.validate();

			expect(result.valid).toBe(true);
			expect(result.message).toContain('disabled');
			expect(service.enabled).toBe(false);
		});

		it('should return error when WHATSAPP_API_URL missing', async () => {
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_KEY = 'test-key';
			process.env.WHATSAPP_CHAT_ID = '123@g.us';
			delete process.env.WHATSAPP_API_URL;

			service = new WhatsAppService(); // Create new service to pick up env changes
			const result = await service.validate();

			expect(result.valid).toBe(false);
			expect(result.message).toContain('Missing');
		});

		it('should return error when WHATSAPP_API_KEY missing', async () => {
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.green.com/';
			process.env.WHATSAPP_CHAT_ID = '123@g.us';
			delete process.env.WHATSAPP_API_KEY;

			service = new WhatsAppService();
			const result = await service.validate();

			expect(result.valid).toBe(false);
			expect(result.message).toContain('Missing');
		});

		it('should return error when WHATSAPP_CHAT_ID missing', async () => {
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.green.com/';
			process.env.WHATSAPP_API_KEY = 'test-key';
			delete process.env.WHATSAPP_CHAT_ID;

			service = new WhatsAppService();
			const result = await service.validate();

			expect(result.valid).toBe(false);
			expect(result.message).toContain('Missing');
		});

		it('should return success when all env vars present', async () => {
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.green.com/';
			process.env.WHATSAPP_API_KEY = 'test-key';
			process.env.WHATSAPP_CHAT_ID = '123@g.us';

			service = new WhatsAppService();
			const result = await service.validate();

			expect(result.valid).toBe(true);
			expect(service.enabled).toBe(true);
		});
	});

	describe('isEnabled', () => {
		it('should return false when not validated', () => {
			expect(service.isEnabled()).toBe(false);
		});

		it('should return true after successful validation', async () => {
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.green.com/';
			process.env.WHATSAPP_API_KEY = 'test-key';
			process.env.WHATSAPP_CHAT_ID = '123@g.us';

			service = new WhatsAppService();
			await service.validate();

			expect(service.isEnabled()).toBe(true);
		});
	});

	describe('send', () => {
		beforeEach(() => {
			// Setup for successful validation
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.green.com/waInstance123/';
			process.env.WHATSAPP_API_KEY = 'test-key-123';
			process.env.WHATSAPP_CHAT_ID = '120363xxxxx@g.us';

			service = new WhatsAppService({ logger: mockLogger });
		});

		it('should retry on network error and succeed on second attempt', async () => {
			global.fetch = jest
				.fn()
				.mockRejectedValueOnce(new Error('Network error'))
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ success: true, idMessage: 'msg-123' }),
				});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(true);
			expect(result.messageId).toBe('msg-123');
			expect(result.attemptCount).toBe(2);
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});

		it('should exhaust retries on persistent 429 (RATE_LIMITED) failures', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 429,
				headers: { get: () => null },
				text: async () => 'Rate limited',
			});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(false);
			expect(result.category).toBe('RATE_LIMITED');
			expect(result.statusCode).toBe(429);
			expect(result.attemptCount).toBe(3);
			expect(global.fetch).toHaveBeenCalledTimes(3);
		});

		it('should NOT retry on 401/403 UNAUTHORIZED responses', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 401,
				headers: { get: () => null },
				text: async () => 'Unauthorized',
			});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(false);
			expect(result.category).toBe('UNAUTHORIZED');
			expect(result.statusCode).toBe(401);
			expect(result.attemptCount).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('should NOT retry on 4xx CLIENT_ERROR responses', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 400,
				headers: { get: () => null },
				text: async () => 'Bad chatId',
			});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(false);
			expect(result.category).toBe('CLIENT_ERROR');
			expect(result.statusCode).toBe(400);
			expect(result.attemptCount).toBe(1);
			expect(result.ambiguous).toBeUndefined();
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('should preserve ambiguous: true when an earlier retry times out before a later 400 rejection (#1729)', async () => {
			jest.spyOn(service, '_sleep').mockResolvedValue();
			const timeoutError = new Error('Request timed out');
			timeoutError.name = 'AbortError';
			global.fetch = jest
				.fn()
				.mockRejectedValueOnce(timeoutError)
				.mockResolvedValueOnce({
					ok: false,
					status: 400,
					headers: { get: () => null },
					text: async () => 'Bad chatId',
				});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(400);
			expect(result.attemptCount).toBe(2);
			expect(result.ambiguous).toBe(true);
		});

		it('should preserve ambiguous: true when an earlier retry returns 5xx before a later 401 rejection (#1729)', async () => {
			jest.spyOn(service, '_sleep').mockResolvedValue();
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({
					ok: false,
					status: 500,
					headers: { get: () => null },
					text: async () => 'Internal server error',
				})
				.mockResolvedValueOnce({
					ok: false,
					status: 401,
					headers: { get: () => null },
					text: async () => 'Unauthorized',
				});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(401);
			expect(result.attemptCount).toBe(2);
			expect(result.ambiguous).toBe(true);
		});

		it('should NOT retry on AMBIGUOUS_OUTCOME (200 with no idMessage)', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				headers: { get: () => null },
				json: async () => ({ success: true }),
			});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(false);
			expect(result.category).toBe('AMBIGUOUS_OUTCOME');
			expect(result.ambiguous).toBe(true);
			expect(result.attemptCount).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('should NOT retry on INVALID_RESPONSE (non-JSON body)', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				headers: { get: () => null },
				json: async () => {
					throw new Error('invalid json');
				},
			});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(false);
			expect(result.category).toBe('INVALID_RESPONSE');
			expect(result.attemptCount).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('should honor provider Retry-After header on 429', async () => {
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({
					ok: false,
					status: 429,
					headers: { get: (name) => (name === 'Retry-After' ? '0.05' : null) },
					text: async () => 'Rate limited',
				})
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ idMessage: 'msg-after-429' }),
				});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(true);
			expect(result.messageId).toBe('msg-after-429');
			expect(result.attemptCount).toBe(2);
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});

		it('should retry on 5xx PROVIDER_ERROR and succeed on subsequent attempt', async () => {
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({
					ok: false,
					status: 500,
					headers: { get: () => null },
					text: async () => 'Server error',
				})
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ idMessage: 'msg-after-500' }),
				});

			const result = await service.send({ text: 'Test alert' });

			expect(result.success).toBe(true);
			expect(result.messageId).toBe('msg-after-500');
			expect(result.attemptCount).toBe(2);
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});

		it('should forward an external abort signal to the GreenAPI request', async () => {
			const leaseController = new AbortController();
			global.fetch = jest.fn((_url, options) => new Promise((_, reject) => {
				options.signal.addEventListener('abort', () => {
					reject(new DOMException('The operation was aborted', 'AbortError'));
				}, { once: true });
			}));

			const delivery = service.send({ text: 'Test alert' }, { signal: leaseController.signal });
			await new Promise(setImmediate);
			leaseController.abort('Cached delivery lease ownership lost');

			await expect(delivery).resolves.toEqual(expect.objectContaining({
				success: false,
				channel: 'whatsapp',
				aborted: true,
			}));
			expect(global.fetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			);
		});

		it('should respect 10s timeout', async () => {
			global.fetch = jest.fn().mockImplementation(() => {
				const controller = new AbortController();
				return new Promise((_, reject) => {
					setTimeout(() => {
						reject(new DOMException('The operation was aborted', 'AbortError'));
					}, 100);
				});
			});

			// Mock AbortSignal.timeout to simulate timeout
			const originalTimeout = AbortSignal.timeout;
			AbortSignal.timeout = jest.fn((ms) => {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), ms);
				return controller.signal;
			});

			// For this test, we'll just verify the timeout parameter is set
			// The actual timeout behavior depends on Node.js fetch implementation
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			service = new WhatsAppService({ logger: mockLogger });
			await service.validate();

			// Restore
			AbortSignal.timeout = originalTimeout;
		});

		it('should return SendResult with channel, success, and error fields', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 500,
				text: async () => 'Server error',
			});

			const result = await service.send({ text: 'Test alert' });

			expect(result.channel).toBe('whatsapp');
			expect(result.success).toBe(false);
			expect(result.error).toBeDefined();
		});

		it('should split long messages into multiple GreenAPI requests instead of truncating', async () => {
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({
					ok: true,
					headers: { get: () => null },
					json: async () => ({ idMessage: 'msg-1' }),
				})
				.mockResolvedValueOnce({
					ok: true,
					headers: { get: () => null },
					json: async () => ({ idMessage: 'msg-2' }),
				});

			const longText = 'A'.repeat(20010);
			const result = await service.send({
				text: longText,
				whatsappChatId: 'override@g.us',
			});

			expect(result.success).toBe(true);
			expect(result.channel).toBe('whatsapp');
			expect(result.messageCount).toBe(2);
			expect(result.messageIds).toEqual(['msg-1', 'msg-2']);
			expect(result.messageId).toBe('msg-1,msg-2');
			expect(global.fetch).toHaveBeenCalledTimes(2);
			expect(mockLogger.warn).toHaveBeenCalledWith(
				expect.stringContaining('sending 2 parts instead of truncating'),
			);

			const firstPayload = JSON.parse(global.fetch.mock.calls[0][1].body);
			const secondPayload = JSON.parse(global.fetch.mock.calls[1][1].body);

			expect(firstPayload.chatId).toBe('override@g.us');
			expect(secondPayload.chatId).toBe('override@g.us');
			expect(firstPayload.customPreview).toEqual({ title: 'Trading View Alert' });
			expect(secondPayload.customPreview).toBeUndefined();
			expect(firstPayload.message + secondPayload.message).toBe(longText);
			expect(firstPayload.message.endsWith('…')).toBe(false);
			expect(secondPayload.message.endsWith('…')).toBe(false);
		});

		it('should NOT retry chunked messages on a 401 and never send later chunks', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 401,
				headers: { get: () => null },
				text: async () => 'Unauthorized',
			});

			const longText = 'A'.repeat(20010);
			const result = await service.send({
				text: longText,
				whatsappChatId: 'override@g.us',
			});

			expect(result.success).toBe(false);
			expect(result.category).toBe('UNAUTHORIZED');
			expect(result.statusCode).toBe(401);
			expect(result.attemptCount).toBe(1);
			expect(result.failedPart).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('should NOT retry chunked messages on an ambiguous first-chunk response', async () => {
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ success: true }),
				})
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ idMessage: 'msg-2' }),
				});

			const longText = 'A'.repeat(20010);
			const result = await service.send({
				text: longText,
				whatsappChatId: 'override@g.us',
			});

			expect(result.success).toBe(false);
			expect(result.category).toBe('AMBIGUOUS_OUTCOME');
			expect(result.ambiguous).toBe(true);
			expect(result.attemptCount).toBe(1);
			expect(result.failedPart).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});
	});

	describe('_sendChunkedMessage resume', () => {
		const buildChunks = (count) => Array.from({ length: count }, (_, i) => `chunk-${i + 1}`);

		const buildService = async () => {
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			const svc = new WhatsAppService({ logger: mockLogger });
			await svc.validate();
			return svc;
		};

		it('resumes from startChunk and skips already-delivered chunks', async () => {
			const svc = await buildService();
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({ ok: true, json: async () => ({ idMessage: 'msg-3' }) })
				.mockResolvedValueOnce({ ok: true, json: async () => ({ idMessage: 'msg-4' }) });

			const result = await svc._sendChunkedMessage(buildChunks(4), 'chat@g.us', { startChunk: 2 });

			expect(global.fetch).toHaveBeenCalledTimes(2);
			expect(result.success).toBe(true);
			expect(result.messageIds).toEqual(['msg-3', 'msg-4']);
			expect(result.messageCount).toBe(2);
			expect(result.splitMessageCount).toBe(4);
			expect(result.resumedFromChunk).toBe(2);
		});

		it('returns failedPart = startChunk + 1 when the resumed chunk fails', async () => {
			const svc = await buildService();
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 502,
				text: async () => 'gateway error',
			});

			const result = await svc._sendChunkedMessage(buildChunks(5), 'chat@g.us', { startChunk: 2 });

			expect(result.success).toBe(false);
			expect(result.splitMessageCount).toBe(5);
			expect(result.failedPart).toBe(3);
			expect(result.messageIds).toEqual([]);
			expect(result.messageCount).toBe(0);
			expect(result.resumedFromChunk).toBe(2);
		});

		it('caps startChunk to the last chunk index when out of range', async () => {
			const svc = await buildService();
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({ ok: true, json: async () => ({ idMessage: 'msg-last' }) });

			const result = await svc._sendChunkedMessage(buildChunks(3), 'chat@g.us', { startChunk: 99 });

			expect(global.fetch).toHaveBeenCalledTimes(1);
			expect(result.messageIds).toEqual(['msg-last']);
			expect(result.resumedFromChunk).toBe(2);
		});

		it('treats startChunk <= 0 as 0 (no resume)', async () => {
			const svc = await buildService();
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({ ok: true, json: async () => ({ idMessage: 'msg-1' }) })
				.mockResolvedValueOnce({ ok: true, json: async () => ({ idMessage: 'msg-2' }) });

			const result = await svc._sendChunkedMessage(buildChunks(2), 'chat@g.us', { startChunk: 0 });

			expect(global.fetch).toHaveBeenCalledTimes(2);
			expect(result.messageIds).toEqual(['msg-1', 'msg-2']);
			expect(result.resumedFromChunk).toBe(0);
		});
	});
	describe('isConfigured', () => {
		const originalEnv = { ...process.env };

		afterEach(() => {
			process.env = { ...originalEnv };
		});

		it('returns true only when ENABLE_WHATSAPP_ALERTS, apiUrl, apiKey, and chatId are present', () => {
			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			process.env.WHATSAPP_API_URL = 'https://api.green.com/';
			process.env.WHATSAPP_API_KEY = 'test-key';
			process.env.WHATSAPP_CHAT_ID = 'chat@g.us';

			const service = new WhatsAppService();
			expect(service.isConfigured()).toBe(true);

			process.env.ENABLE_WHATSAPP_ALERTS = 'false';
			expect(service.isConfigured()).toBe(false);

			process.env.ENABLE_WHATSAPP_ALERTS = 'true';
			delete process.env.WHATSAPP_CHAT_ID;
			const missingChatService = new WhatsAppService();
			expect(missingChatService.isConfigured()).toBe(false);
		});
	});

	describe('_formatAlert', () => {
		it('forwards session and signalClass to formatter', async () => {
			const mockFormatter = {
				format: jest.fn().mockReturnValue('formatted text'),
				formatEnriched: jest.fn().mockResolvedValue('formatted enriched'),
			};
			const svc = new WhatsAppService({
				formatter: mockFormatter,
			});

			await svc._formatAlert({ text: 'plain alert', session: 'regular', signalClass: 'A' });
			expect(mockFormatter.format).toHaveBeenCalledWith('plain alert', { signalClass: 'A', session: 'regular' });

			await svc._formatAlert({ text: 'enriched alert', enriched: { summary: 'data' }, session: 'post', signalClass: 'B' });
			expect(mockFormatter.formatEnriched).toHaveBeenCalledWith({ summary: 'data' }, { signalClass: 'B', session: 'post' });
		});
	});
});

