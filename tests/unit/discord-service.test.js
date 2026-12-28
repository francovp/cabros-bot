const DiscordService = require('../../src/services/notification/DiscordService');
const WhatsAppMarkdownFormatter = require('../../src/services/notification/formatters/whatsappMarkdownFormatter');

describe('DiscordService', () => {
	let service;
	let mockLogger;

	beforeEach(() => {
		mockLogger = {
			debug: jest.fn(),
			info: jest.fn(),
			warn: jest.fn(),
			error: jest.fn(),
		};
		delete process.env.ENABLE_DISCORD_ALERTS;
		delete process.env.DISCORD_WEBHOOK_URL;
		delete process.env.DISCORD_WEBHOOK_URLS;
		global.fetch = jest.fn();
		service = new DiscordService({ logger: mockLogger });
	});

	afterEach(() => {
		delete process.env.DISCORD_WEBHOOK_URLS;
		jest.clearAllMocks();
	});

	describe('validate', () => {
		it('returns disabled when ENABLE_DISCORD_ALERTS is not true', async () => {
			const result = await service.validate();

			expect(result).toEqual({ valid: true, message: 'Discord disabled via env' });
			expect(service.isEnabled()).toBe(false);
		});

		it('returns invalid when DISCORD_WEBHOOK_URL is missing', async () => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			service = new DiscordService({ logger: mockLogger });

			const result = await service.validate();

			expect(result.valid).toBe(false);
			expect(result.message).toContain('Missing DISCORD_WEBHOOK_URL');
			expect(service.isEnabled()).toBe(false);
		});

		it('returns valid when all required env vars are present', async () => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/token';
			service = new DiscordService({ logger: mockLogger });

			const result = await service.validate();

			expect(result.valid).toBe(true);
			expect(result.message).toBe('Discord configured');
			expect(service.isEnabled()).toBe(true);
		});
	});

	describe('send', () => {
		beforeEach(async () => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/token';
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ id: 'discord-probe' }),
			});
			service = new DiscordService({ logger: mockLogger });
			await service.validate();
		});

		it('posts message content to the configured webhook', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg-123' }),
			});

			const result = await service.send({ text: 'Discord alert' });

			expect(result).toMatchObject({
				success: true,
				channel: 'discord',
				messageId: 'discord-msg-123',
				messageIds: ['discord-msg-123'],
				messageCount: 1,
				routeKey: null,
				attemptCount: 1,
				durationMs: expect.any(Number),
			});
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
			expect(global.fetch).toHaveBeenCalledWith(
				'https://discord.com/api/webhooks/123/token?wait=true',
				expect.objectContaining({
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ content: 'Discord alert' }),
					signal: expect.any(AbortSignal),
				}),
			);
		});

		it('posts message content to per-request webhook override when discordWebhookUrl is provided in alert', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg-override' }),
			});

			const customWebhook = 'https://discord.com/api/webhooks/999/override-token';
			const result = await service.send({ text: 'Custom Discord alert', discordWebhookUrl: customWebhook });

			expect(result).toMatchObject({
				success: true,
				channel: 'discord',
				messageId: 'discord-msg-override',
				messageIds: ['discord-msg-override'],
				messageCount: 1,
				routeKey: 'per-request',
				attemptCount: 1,
				durationMs: expect.any(Number),
			});
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
			expect(global.fetch).toHaveBeenCalledWith(
				'https://discord.com/api/webhooks/999/override-token?wait=true',
				expect.objectContaining({
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ content: 'Custom Discord alert' }),
					signal: expect.any(AbortSignal),
				}),
			);
		});

		it('includes attemptCount on successful notification delivery results (GH-1246)', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg-gh-1246' }),
			});

			const result = await service.send({ text: 'Discord alert GH-1246' });
			expect(result.success).toBe(true);
			expect(result.attemptCount).toBe(1);
		});

		it('returns a failed result when the webhook responds with a non-429 error', async () => {
			global.fetch.mockReset();
			global.fetch.mockResolvedValue({
				ok: false,
				status: 400,
				text: async () => 'bad request',
			});

			const result = await service.send({ text: 'Discord alert' });

			expect(result.success).toBe(false);
			expect(result.channel).toBe('discord');
			expect(result.error).toContain('Discord webhook 400');
			expect(typeof result.durationMs).toBe('number');
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('retries on HTTP 429 when Retry-After header is provided and succeeds on subsequent attempt', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 2,
				maxRetryDelayMs: 1000,
				maxTotalRetryWaitMs: 2000,
			});
			await service.validate();

			const headers = new Map([['retry-after', '0.01']]);
			global.fetch = jest.fn()
				.mockResolvedValueOnce({
					ok: false,
					status: 429,
					headers,
					text: async () => 'rate limited header',
				})
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ id: 'discord-msg-retried' }),
				});

			const result = await service.send({ text: 'Discord alert' });

			expect(result).toMatchObject({
				success: true,
				channel: 'discord',
				messageId: 'discord-msg-retried',
				messageIds: ['discord-msg-retried'],
				messageCount: 1,
				attemptCount: 2,
				durationMs: expect.any(Number),
			});
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
			expect(global.fetch).toHaveBeenCalledTimes(2);
			expect(mockLogger.warn).toHaveBeenCalledWith(
				expect.stringContaining('429'),
			);
		});

		it('retries on HTTP 429 when retry_after JSON body is provided', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 2,
				maxRetryDelayMs: 1000,
				maxTotalRetryWaitMs: 2000,
			});
			await service.validate();

			global.fetch = jest.fn()
				.mockResolvedValueOnce({
					ok: false,
					status: 429,
					headers: new Map(),
					text: async () => JSON.stringify({ retry_after: 0.01 }),
				})
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ id: 'discord-msg-body-retried' }),
				});

			const result = await service.send({ text: 'Discord alert' });

			expect(result).toMatchObject({
				success: true,
				channel: 'discord',
				messageId: 'discord-msg-body-retried',
				messageIds: ['discord-msg-body-retried'],
				messageCount: 1,
				attemptCount: 2,
				durationMs: expect.any(Number),
			});
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});

		it('fails gracefully when HTTP 429 retries are exhausted', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 2,
				maxRetryDelayMs: 1000,
				maxTotalRetryWaitMs: 2000,
			});
			await service.validate();

			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 429,
				headers: new Map([['retry-after', '0.01']]),
				text: async () => 'rate limited repeatedly',
			});

			const result = await service.send({ text: 'Discord alert' });

			expect(result.success).toBe(false);
			expect(result.channel).toBe('discord');
			expect(result.statusCode).toBe(429);
			expect(result.error).toContain('Discord webhook 429');
			expect(result.attemptCount).toBe(3);
			// Initial attempt + 2 retries = 3 total fetch calls
			expect(global.fetch).toHaveBeenCalledTimes(3);
		});

		it('uses fallback delay when 429 retry hints are missing or malformed', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 1,
				fallbackRetryDelayMs: 10,
				maxRetryDelayMs: 1000,
				maxTotalRetryWaitMs: 2000,
			});
			await service.validate();

			global.fetch = jest.fn()
				.mockResolvedValueOnce({
					ok: false,
					status: 429,
					headers: new Map(),
					text: async () => 'not json',
				})
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ id: 'discord-msg-fallback-ok' }),
				});

			const result = await service.send({ text: 'Discord alert' });

			expect(result.success).toBe(true);
			expect(result.messageId).toBe('discord-msg-fallback-ok');
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});

		it('aborts retry loop if retry delay exceeds max total wait budget', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 3,
				maxRetryDelayMs: 10000,
				maxTotalRetryWaitMs: 50,
			});
			await service.validate();

			const headers = new Map([['retry-after', '5']]); // 5 seconds = 5000ms > maxTotalRetryWaitMs (50ms)
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 429,
				headers,
				text: async () => 'huge delay rate limit',
			});

			const result = await service.send({ text: 'Discord alert' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(429);
			expect(result.attemptCount).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('returns cumulative attempts when a later message chunk exhausts 429 retries', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 2,
				maxRetryDelayMs: 1000,
				maxTotalRetryWaitMs: 2000,
			});
			await service.validate();

			global.fetch = jest.fn()
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ id: 'discord-first-chunk' }),
				})
				.mockResolvedValue({
					ok: false,
					status: 429,
					headers: new Map([['retry-after', '0.01']]),
					text: async () => 'rate limited later chunk',
				});

			const result = await service.send({ text: `${'A'.repeat(1995)} ${'B'.repeat(1995)}` });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(429);
			expect(result.attemptCount).toBe(4);
			expect(global.fetch).toHaveBeenCalledTimes(4);
		});

		it('aborts retry loop without retrying early if retry delay exceeds maxRetryDelayMs budget', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 3,
				maxRetryDelayMs: 5000,
				maxTotalRetryWaitMs: 60000,
			});
			await service.validate();

			const headers = new Map([['retry-after', '30']]); // 30 seconds = 30000ms > maxRetryDelayMs (5000ms)
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 429,
				headers,
				text: async () => JSON.stringify({ message: 'You are being rate limited.', retry_after: 30 }),
			});

			const result = await service.send({ text: 'Discord alert' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(429);
			expect(result.error).toContain('Discord webhook 429');
			expect(result.attemptCount).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
			expect(mockLogger.warn).toHaveBeenCalledWith(
				expect.stringContaining('exceeds max retry delay limit'),
			);
		});

		it('aborts retry loop without retrying early if retry_after in JSON body exceeds maxRetryDelayMs budget', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 3,
				maxRetryDelayMs: 2000,
				maxTotalRetryWaitMs: 60000,
			});
			await service.validate();

			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 429,
				headers: new Map(),
				text: async () => JSON.stringify({ message: 'Rate limited', retry_after: 10 }),
			});

			const result = await service.send({ text: 'Discord alert' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(429);
			expect(result.attemptCount).toBe(1);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('returns a failed result when the webhook request times out', async () => {
			global.fetch.mockImplementation(async (_url, options) => {
				options.signal.dispatchEvent(new Event('abort'));
				const error = new Error('The operation was aborted');
				error.name = 'AbortError';
				throw error;
			});

			const result = await service.send({ text: 'Discord alert' });

			expect(result.success).toBe(false);
			expect(result.channel).toBe('discord');
			expect(result.error).toContain('Discord webhook request timeout');
			expect(typeof result.durationMs).toBe('number');
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
		});

		it('splits long messages into multiple Discord webhook deliveries', async () => {
			service = new DiscordService({
				logger: mockLogger,
				timeoutMs: 1000,
			});
			await service.validate();
			global.fetch = jest.fn()
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ id: 'discord-msg-1' }),
				})
				.mockResolvedValueOnce({
					ok: true,
					json: async () => ({ id: 'discord-msg-2' }),
				});

			const longMessage = `${'A'.repeat(1995)} ${'B'.repeat(1995)}`;
			const result = await service.send({ text: longMessage });

			expect(result).toMatchObject({
				success: true,
				channel: 'discord',
				messageId: 'discord-msg-1,discord-msg-2',
				messageIds: ['discord-msg-1', 'discord-msg-2'],
				messageCount: 2,
				attemptCount: 2,
				durationMs: expect.any(Number),
			});
			expect(result.splitMessageCount).toBeGreaterThanOrEqual(2);
			expect(result.resumedFromChunk).toBe(0);
			expect(result.durationMs).toBeGreaterThanOrEqual(0);
			expect(global.fetch).toHaveBeenCalledTimes(2);
			global.fetch.mock.calls.forEach((call) => {
				const payload = JSON.parse(call[1].body);
				expect(payload.content.length).toBeLessThanOrEqual(2000);
			});
		});
	});

	describe('source routing', () => {
		const defaultWebhook = 'https://discord.com/api/webhooks/000/default';
		const scannerWebhook = 'https://discord.com/api/webhooks/111/scanner';
		const newsWebhook = 'https://discord.com/api/webhooks/222/news';

		beforeEach(() => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = defaultWebhook;
			process.env.ENABLE_DISCORD_SOURCE_ROUTING = 'true';
			process.env.DISCORD_SOURCE_ROUTING_JSON = JSON.stringify({
				scanner: scannerWebhook,
				'news-monitor': newsWebhook,
			});
		});

		afterEach(() => {
			delete process.env.ENABLE_DISCORD_SOURCE_ROUTING;
			delete process.env.DISCORD_SOURCE_ROUTING_JSON;
		});

		it('routes scanner alerts to the scanner webhook', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg-scanner' }),
			});
			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			const result = await service.send({ text: 'Alert', source: 'scanner' });

			expect(result.success).toBe(true);
			expect(result.routeKey).toBe('scanner');
			expect(global.fetch).toHaveBeenCalledWith(
				`${scannerWebhook}?wait=true`,
				expect.objectContaining({
					method: 'POST',
					body: JSON.stringify({ content: 'Alert' }),
				}),
			);
		});

		it('routes news-monitor alerts to the news webhook', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg-news' }),
			});
			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			await service.send({ text: 'News', source: 'news-monitor' });

			expect(global.fetch).toHaveBeenCalledWith(
				`${newsWebhook}?wait=true`,
				expect.anything(),
			);
		});

		it('falls back to default webhook when source is unknown', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg-default' }),
			});
			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			const result = await service.send({ text: 'Alert', source: 'unknown-source' });

			expect(result.success).toBe(true);
			expect(result.routeKey).toBeNull();
			expect(global.fetch).toHaveBeenCalledWith(
				`${defaultWebhook}?wait=true`,
				expect.anything(),
			);
		});

		it('per-request discordWebhookUrl override always wins over source routing', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg-override' }),
			});
			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			const customWebhook = 'https://discord.com/api/webhooks/999/override-token';
			await service.send({
				text: 'Override',
				source: 'scanner',
				discordWebhookUrl: customWebhook,
			});

			expect(global.fetch).toHaveBeenCalledWith(
				`${customWebhook}?wait=true`,
				expect.anything(),
			);
		});

		it('skips source routing when sourceRoutingEnabled is false', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg' }),
			});
			service = new DiscordService({
				logger: mockLogger,
				sourceRoutingEnabled: false,
				sourceRoutes: { scanner: scannerWebhook },
			});
			await service.validate();

			await service.send({ text: 'Alert', source: 'scanner' });

			expect(global.fetch).toHaveBeenCalledWith(
				`${defaultWebhook}?wait=true`,
				expect.anything(),
			);
		});

		it('exposes source routing status with aggregate counters', async () => {
			global.fetch.mockResolvedValue({
				ok: true,
				json: async () => ({ id: 'discord-msg' }),
			});
			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			await service.send({ text: 'scanner alert', source: 'scanner' });
			await service.send({ text: 'unknown alert', source: 'unknown' });

			const status = service.getSourceRoutingStatus();
			expect(status.enabled).toBe(true);
			expect(status.routesConfigured).toBe(2);
			expect(status.decisions).toBeGreaterThanOrEqual(2);
			expect(status.fallbacks).toBeGreaterThanOrEqual(1);
		});
	});

	describe('multi-webhook failover', () => {
		const PRIMARY = 'https://discord.com/api/webhooks/111/primary';
		const SECONDARY = 'https://discord.com/api/webhooks/222/secondary';
		const TERTIARY = 'https://discord.com/api/webhooks/333/tertiary';

		beforeEach(() => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			delete process.env.DISCORD_WEBHOOK_URL;
			process.env.DISCORD_WEBHOOK_URLS = `${PRIMARY},${SECONDARY},${TERTIARY}`;
		});

		afterEach(() => {
			delete process.env.DISCORD_WEBHOOK_URLS;
		});

		it('parses DISCORD_WEBHOOK_URLS into webhookUrls and rotates round-robin across calls', async () => {
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ id: 'msg' }),
			});

			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			expect(service.webhookUrls).toEqual([PRIMARY, SECONDARY, TERTIARY]);

			global.fetch.mockClear();
			await service.send({ text: 'first' });
			await service.send({ text: 'second' });
			await service.send({ text: 'third' });

			const sendUrls = global.fetch.mock.calls
				.filter((call) => call[1] && call[1].method === 'POST')
				.map((call) => call[0].split('?')[0]);
			expect(sendUrls).toEqual([PRIMARY, SECONDARY, TERTIARY]);
		});

		it('skips a failing URL and succeeds on the next healthy one', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxUnhealthyDurationMs: 60000,
			});
			await service.validate();
			global.fetch.mockReset();
			global.fetch = jest.fn().mockImplementation(async (url) => {
				if (url.startsWith(PRIMARY)) {
					return {
						ok: false,
						status: 503,
						text: async () => 'service unavailable',
					};
				}
				return {
					ok: true,
					status: 200,
					json: async () => ({ id: 'msg-secondary' }),
				};
			});

			const result = await service.send({ text: 'failover me' });

			expect(result.success).toBe(true);
			expect(result.messageId).toBe('msg-secondary');
			expect(result.attemptCount).toBe(2);
			const calledUrls = global.fetch.mock.calls.map((call) => call[0].split('?')[0]);
			expect(calledUrls).toContain(PRIMARY);
			expect(calledUrls).toContain(SECONDARY);
		});

		it('formats the alert once while failing over across webhooks', async () => {
			const formatter = {
				formatEnriched: jest.fn().mockResolvedValue('formatted alert'),
			};
			service = new DiscordService({ logger: mockLogger, formatter });
			await service.validate();
			global.fetch.mockReset();
			global.fetch = jest.fn().mockImplementation(async (url) => {
				if (url.startsWith(PRIMARY)) {
					return { ok: false, status: 503, text: async () => 'service unavailable' };
				}
				return { ok: true, status: 200, json: async () => ({ id: 'msg-secondary' }) };
			});

			const result = await service.send({ enriched: { original_text: 'alert' } });

			expect(result.success).toBe(true);
			expect(formatter.formatEnriched).toHaveBeenCalledTimes(1);
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});

		it('passes the cancellation signal into formatting and stops before webhook delivery', async () => {
			const controller = new AbortController();
			const urlShortener = {
				shortenUrlsParallel: jest.fn(async () => {
					controller.abort(new Error('caller cancelled'));
					return {};
				}),
			};
			service = new DiscordService({ logger: mockLogger, urlShortener });
			await service.validate();
			global.fetch.mockReset();

			const result = await service.send({
				enriched: {
					original_text: 'alert',
					sources: [{ title: 'source', url: 'https://example.com/source' }],
				},
			}, { signal: controller.signal });

			expect(urlShortener.shortenUrlsParallel).toHaveBeenCalledWith(
				['https://example.com/source'],
				{ signal: controller.signal },
			);
			expect(result).toMatchObject({ success: false, aborted: true });
			expect(global.fetch).not.toHaveBeenCalled();
		});

		it('stops webhook failover when a candidate aborts', async () => {
			service = new DiscordService({ logger: mockLogger, maxUnhealthyDurationMs: 60000 });
			await service.validate();
			global.fetch.mockReset();
			const controller = new AbortController();
			global.fetch = jest.fn().mockImplementation(async (url) => {
				if (url.startsWith(PRIMARY)) {
					controller.abort(new Error('caller cancelled'));
					return { ok: false, status: 503, text: async () => 'service unavailable' };
				}
				return { ok: true, status: 200, json: async () => ({ id: 'unexpected-fallback' }) };
			});

			const result = await service.send({ text: 'alert' }, { signal: controller.signal });

			expect(result).toMatchObject({ success: false, aborted: true });
			expect(global.fetch).toHaveBeenCalledTimes(1);
			expect(global.fetch.mock.calls[0][0]).toContain('/111/primary');
		});

		it('keeps a confirmed webhook delivery successful if cancellation arrives afterward', async () => {
			service = new DiscordService({ logger: mockLogger, maxUnhealthyDurationMs: 60000 });
			await service.validate();
			global.fetch.mockReset();
			const controller = new AbortController();
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => {
					controller.abort(new Error('late cancellation'));
					return { id: 'confirmed-delivery' };
				},
			});

			const result = await service.send({ text: 'alert' }, { signal: controller.signal });

			expect(result).toMatchObject({ success: true, messageId: 'confirmed-delivery' });
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('marks a failing webhook unhealthy and avoids it on the next attempt', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxUnhealthyDurationMs: 60000,
			});
			await service.validate();
			global.fetch.mockReset();
			let primaryCalls = 0;
			global.fetch = jest.fn().mockImplementation(async (url) => {
				if (url.startsWith(PRIMARY)) {
					primaryCalls += 1;
					return {
						ok: false,
						status: 503,
						text: async () => 'service unavailable',
					};
				}
				return {
					ok: true,
					status: 200,
					json: async () => ({ id: 'msg-secondary' }),
				};
			});

			await service.send({ text: 'failover me once' });
			const firstAttemptCount = primaryCalls;
			expect(firstAttemptCount).toBeGreaterThanOrEqual(1);

			await service.send({ text: 'failover me twice' });

			expect(primaryCalls).toBe(firstAttemptCount);

			const status = service.getStatus();
			const primaryEntry = status.webhooks.find((entry) => entry.url === PRIMARY);
			expect(primaryEntry.healthy).toBe(false);
			expect(primaryEntry.lastError).toContain('503');
		});

		it('returns the last failure when every webhook fails', async () => {
			service = new DiscordService({ logger: mockLogger });
			await service.validate();
			global.fetch.mockReset();
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 500,
				text: async () => 'broken',
			});

			const result = await service.send({ text: 'all broken' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(500);
			expect(global.fetch).toHaveBeenCalled();
		});

		it('preserves ambiguous: true across failover when an earlier candidate times out before a later 400 rejection (#1729)', async () => {
			service = new DiscordService({ logger: mockLogger });
			await service.validate();
			global.fetch.mockReset();
			global.fetch = jest.fn().mockImplementation(async (url) => {
				if (url.startsWith(PRIMARY)) {
					const timeoutError = new Error('The operation was aborted');
					timeoutError.name = 'AbortError';
					throw timeoutError;
				}
				return {
					ok: false,
					status: 400,
					text: async () => 'bad request',
				};
			});

			const result = await service.send({ text: 'timeout then 400' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(400);
			expect(result.ambiguous).toBe(true);
		});

		it('does not mark failover failure ambiguous when every candidate returns a confirmed 4xx rejection (#1729)', async () => {
			service = new DiscordService({ logger: mockLogger });
			await service.validate();
			global.fetch.mockReset();
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 400,
				text: async () => 'bad request',
			});

			const result = await service.send({ text: 'all 400' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(400);
			expect(result.ambiguous).toBeUndefined();
		});

		it('does not try a second webhook on HTTP 429 (definitive rate-limit response)', async () => {
			service = new DiscordService({
				logger: mockLogger,
				maxRetries: 0,
				maxRetryDelayMs: 1000,
				maxTotalRetryWaitMs: 2000,
			});
			await service.validate();
			global.fetch.mockReset();
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 429,
				headers: new Map([['retry-after', '0.001']]),
				text: async () => 'rate limited',
			});

			const result = await service.send({ text: 'rate limited' });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(429);
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('rejects invalid alert override URLs', async () => {
			service = new DiscordService({ logger: mockLogger });
			await service.validate();
			global.fetch.mockReset();

			const result = await service.send({ text: 'test', discordWebhookUrl: 'http://example.com/webhook' });

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid');
			expect(global.fetch).not.toHaveBeenCalled();
		});

		it('treats invalid DISCORD_WEBHOOK_URLS entries as disabled without breaking the service', async () => {
			process.env.DISCORD_WEBHOOK_URLS = 'not-a-url, https://discord.com/api/webhooks/444/legit';
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ id: 'legit-msg' }),
			});

			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			expect(service.webhookUrls).toEqual(['https://discord.com/api/webhooks/444/legit']);

			const result = await service.send({ text: 'test' });
			expect(result.success).toBe(true);
		});
	});

	describe('validate health probe', () => {
		beforeEach(() => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/token';
		});

		afterEach(() => {
			delete process.env.DISCORD_WEBHOOK_URLS;
		});

		it('keeps the service enabled when only some webhooks respond to the probe', async () => {
			global.fetch = jest.fn().mockResolvedValueOnce({
				ok: false,
				status: 404,
				text: async () => 'not found',
			});
			service = new DiscordService({ logger: mockLogger });

			const result = await service.validate();

			expect(result.valid).toBe(true);
			expect(result.message).toBe('Discord configured');
			expect(result.webhooks).toBeDefined();
			expect(result.webhooks[0].healthy).toBe(false);
			expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('health probe'));
		});

		it('exposes per-webhook health via getStatus()', async () => {
			process.env.DISCORD_WEBHOOK_URLS = 'https://discord.com/api/webhooks/1/a, https://discord.com/api/webhooks/2/b';
			delete process.env.DISCORD_WEBHOOK_URL;
			global.fetch = jest.fn().mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({}),
			}).mockResolvedValueOnce({
				ok: false,
				status: 401,
				text: async () => 'unauthorized',
			});

			service = new DiscordService({ logger: mockLogger });
			await service.validate();

			const status = service.getStatus();
			expect(status.enabled).toBe(true);
			expect(status.rotationStrategy).toBe('round-robin');
			expect(status.webhookCount).toBe(2);
			expect(status.webhooks[0].healthy).toBe(true);
			expect(status.webhooks[1].healthy).toBe(false);
			expect(status.webhooks[1].lastError).toContain('401');
		});
	});

	describe('chunk resume and parity', () => {
		const buildService = async () => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/token';
			const svc = new DiscordService({ logger: mockLogger });
			await svc.validate();
			return svc;
		};

		it('returns failedPart + splitMessageCount when a non-429 chunk fails', async () => {
			const svc = await buildService();
			// Three Discord chunks (each ~1995 chars over the 2000-char limit)
			const longMessage = `${'A'.repeat(1995)} ${'B'.repeat(1995)} ${'C'.repeat(1995)}`;
			global.fetch = jest.fn()
				.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'discord-msg-1' }) })
				.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'discord-msg-2' }) })
				.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'boom' });

			const result = await svc.send({ text: longMessage });

			expect(result.success).toBe(false);
			expect(result.messageIds).toEqual(['discord-msg-1', 'discord-msg-2']);
			expect(result.messageCount).toBe(2);
			expect(result.splitMessageCount).toBeGreaterThanOrEqual(2);
			expect(result.failedPart).toBe(3);
		});

		it('returns failedPart on a 429 mid-sequence failure so dead-letter metadata is complete', async () => {
			const svc = await buildService();
			global.fetch = jest.fn()
				.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'discord-first' }) })
				.mockResolvedValue({
					ok: false,
					status: 429,
					headers: new Map([['retry-after', '0.01']]),
					text: async () => 'rate limited',
				});

			const result = await svc.send({ text: `${'A'.repeat(1995)} ${'B'.repeat(1995)} ${'C'.repeat(1995)}` });

			expect(result.success).toBe(false);
			expect(result.statusCode).toBe(429);
			expect(result.failedPart).toBe(2);
			expect(result.messageIds).toEqual(['discord-first']);
			expect(result.splitMessageCount).toBeGreaterThanOrEqual(2);
		});

		it('resumes from startChunk and skips already-delivered chunks', async () => {
			const svc = await buildService();
			// Three chunks: chunks 1 and 2 already delivered, start at chunk 3 (index 2)
			const longMessage = `${'A'.repeat(1995)} ${'B'.repeat(1995)} ${'C'.repeat(1995)}`;
			global.fetch = jest
				.fn()
				.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'discord-msg-3' }) });

			const result = await svc.send({ text: longMessage }, { startChunk: 2 });

			expect(global.fetch).toHaveBeenCalledTimes(1);
			expect(result.messageIds).toEqual(['discord-msg-3']);
			expect(result.messageCount).toBe(1);
			expect(result.splitMessageCount).toBeGreaterThanOrEqual(2);
			expect(result.resumedFromChunk).toBe(2);
			expect(result.success).toBe(true);
		});
	});

	describe('isConfigured', () => {
		const originalEnv = { ...process.env };

		afterEach(() => {
			process.env = { ...originalEnv };
		});

		it('returns true only when ENABLE_DISCORD_ALERTS and webhookUrl are present', () => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/abc';

			const service = new DiscordService();
			expect(service.isConfigured()).toBe(true);

			process.env.ENABLE_DISCORD_ALERTS = 'false';
			expect(service.isConfigured()).toBe(false);

			process.env.ENABLE_DISCORD_ALERTS = 'true';
			delete process.env.DISCORD_WEBHOOK_URL;
			const missingUrlService = new DiscordService();
			expect(missingUrlService.isConfigured()).toBe(false);
		});
	});

	describe('formatAlert', () => {
		it('forwards session and signalClass to formatter', async () => {
			const mockFormatter = {
				format: jest.fn().mockReturnValue('formatted text'),
				formatEnriched: jest.fn().mockReturnValue('formatted enriched'),
			};
			const svc = new DiscordService({
				formatter: mockFormatter,
			});

			await svc.formatAlert({ text: 'plain alert', session: 'regular', signalClass: 'A' });
			expect(mockFormatter.format).toHaveBeenCalledWith('plain alert', { signalClass: 'A', session: 'regular' });

			await svc.formatAlert({ text: 'enriched alert', enriched: { summary: 'data' }, session: 'post', signalClass: 'B' });
			expect(mockFormatter.formatEnriched).toHaveBeenCalledWith({ summary: 'data' }, { signalClass: 'B', session: 'post' });
		});
	});

	describe('urlShortener integration', () => {
		let mockUrlShortener;

		beforeEach(() => {
			mockUrlShortener = {
				shortenUrlsParallel: jest.fn(),
			};
		});

		it('accepts urlShortener in constructor config and wires it to default formatter', () => {
			const svc = new DiscordService({
				logger: mockLogger,
				urlShortener: mockUrlShortener,
			});

			expect(svc.urlShortener).toBe(mockUrlShortener);
			expect(svc.formatter.urlShortener).toBe(mockUrlShortener);
		});

		it('handles missing or null urlShortener gracefully', () => {
			const svc = new DiscordService({ logger: mockLogger });
			expect(svc.urlShortener).toBeNull();
			expect(svc.formatter.urlShortener).toBeNull();

			const svcNull = new DiscordService({ logger: mockLogger, urlShortener: null });
			expect(svcNull.urlShortener).toBeNull();
			expect(svcNull.formatter.urlShortener).toBeNull();
		});

		it('passes urlShortener to custom formatter if not already set', () => {
			const customFormatter = new WhatsAppMarkdownFormatter();
			expect(customFormatter.urlShortener).toBeNull();

			const svc = new DiscordService({
				logger: mockLogger,
				urlShortener: mockUrlShortener,
				formatter: customFormatter,
			});

			expect(svc.formatter).toBe(customFormatter);
			expect(svc.formatter.urlShortener).toBe(mockUrlShortener);
		});

		it('preserves urlShortener on custom formatter if already set', () => {
			const existingShortener = { shortenUrlsParallel: jest.fn() };
			const customFormatter = new WhatsAppMarkdownFormatter({ urlShortener: existingShortener });

			const svc = new DiscordService({
				logger: mockLogger,
				urlShortener: mockUrlShortener,
				formatter: customFormatter,
			});

			expect(svc.formatter.urlShortener).toBe(existingShortener);
		});

		it('shortens URLs in enriched alert sources during send', async () => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/token';

			mockUrlShortener.shortenUrlsParallel.mockResolvedValue({
				'https://tradingview.com/chart/abc': 'https://picsee.io/short1',
			});

			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ id: 'msg-short-1' }),
				text: async () => JSON.stringify({ id: 'msg-short-1' }),
			});

			const svc = new DiscordService({
				logger: mockLogger,
				urlShortener: mockUrlShortener,
			});
			await svc.validate();

			const alert = {
				text: 'Alert text',
				enriched: {
					original_text: 'BTC Breakout',
					sources: [
						{ title: 'TradingView Chart', url: 'https://tradingview.com/chart/abc' },
					],
				},
			};

			const result = await svc.send(alert);

			expect(result.success).toBe(true);
			expect(mockUrlShortener.shortenUrlsParallel).toHaveBeenCalledWith(['https://tradingview.com/chart/abc']);

			expect(global.fetch).toHaveBeenCalledTimes(2); // 1 probe + 1 send
			const sendCall = global.fetch.mock.calls.find((call) => call[1]?.method === 'POST');
			expect(sendCall).toBeDefined();
			const requestBody = JSON.parse(sendCall[1].body);
			expect(requestBody.content).toContain('https://picsee.io/short1');
			expect(requestBody.content).not.toContain('https://tradingview.com/chart/abc');
		});

		it('degrades gracefully and preserves original URL when urlShortener rejects', async () => {
			process.env.ENABLE_DISCORD_ALERTS = 'true';
			process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/token';

			mockUrlShortener.shortenUrlsParallel.mockRejectedValue(new Error('Shortening service rate limited'));

			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ id: 'msg-short-2' }),
				text: async () => JSON.stringify({ id: 'msg-short-2' }),
			});

			const svc = new DiscordService({
				logger: mockLogger,
				urlShortener: mockUrlShortener,
			});
			await svc.validate();

			const alert = {
				text: 'Alert text',
				enriched: {
					original_text: 'BTC Breakout',
					sources: [
						{ title: 'TradingView Chart', url: 'https://tradingview.com/chart/abc' },
					],
				},
			};

			const result = await svc.send(alert);

			expect(result.success).toBe(true);
			const sendCall = global.fetch.mock.calls.find((call) => call[1]?.method === 'POST');
			expect(sendCall).toBeDefined();
			const requestBody = JSON.parse(sendCall[1].body);
			expect(requestBody.content).toContain('https://tradingview.com/chart/abc');
		});
	});
});

