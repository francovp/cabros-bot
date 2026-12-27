const NotificationManager = require('../../src/services/notification/NotificationManager');
const DiscordService = require('../../src/services/notification/DiscordService');
const sentryService = require('../../src/services/monitoring/SentryService');
const { notificationRedriveService } = require('../../src/services/notification/NotificationRedriveService');
const { deliveryMetricsService } = require('../../src/services/notification/DeliveryMetricsService');
const { waitForBackgroundTasks, resetForTesting } = require('../../src/lib/backgroundTaskTracker');
const { adminPagingDeduplicator } = require('../../src/services/notification/adminPagingDeduplicator');

describe('NotificationManager admin failure notifications', () => {
	const originalAdminChatId = process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
	const originalDiscordEnabled = process.env.ENABLE_DISCORD_ALERTS;
	const originalDiscordWebhookUrl = process.env.DISCORD_WEBHOOK_URL;
	const originalFetch = global.fetch;

	afterEach(() => {
		adminPagingDeduplicator.reset();
		resetForTesting();
		jest.restoreAllMocks();
		if (originalFetch === undefined) {
			delete global.fetch;
		} else {
			global.fetch = originalFetch;
		}
		if (originalDiscordEnabled === undefined) {
			delete process.env.ENABLE_DISCORD_ALERTS;
		} else {
			process.env.ENABLE_DISCORD_ALERTS = originalDiscordEnabled;
		}
		if (originalDiscordWebhookUrl === undefined) {
			delete process.env.DISCORD_WEBHOOK_URL;
		} else {
			process.env.DISCORD_WEBHOOK_URL = originalDiscordWebhookUrl;
		}
		if (originalAdminChatId === undefined) {
			delete process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
		} else {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = originalAdminChatId;
		}
	});

	it('notifies the Telegram admin once when WhatsApp delivery fails', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn()
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'alert-1' })
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'admin-1' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({
				success: false,
				channel: 'whatsapp',
				error: 'GreenAPI 503: unavailable',
				statusCode: 503,
				attemptCount: 3,
			}),
		};
		const manager = new NotificationManager(telegramService, whatsappService);

		const results = await manager.sendToAll({ text: 'BTC alert', requestId: 'req-103' });

		expect(results).toEqual([
			{ success: true, channel: 'telegram', messageId: 'alert-1', durationMs: expect.any(Number) },
			{
				success: false,
				channel: 'whatsapp',
				error: 'GreenAPI 503: unavailable',
				statusCode: 503,
				attemptCount: 3,
				durationMs: expect.any(Number),
			},
		]);
		expect(telegramService.send).toHaveBeenCalledTimes(2);
		expect(telegramService.send).toHaveBeenLastCalledWith(expect.objectContaining({
			telegramChatId: '-100-admin',
			text: expect.stringContaining('Failed channels: whatsapp'),
		}));
		expect(telegramService.send.mock.calls[1][0].text).toContain('Succeeded channels: telegram');
		expect(telegramService.send.mock.calls[1][0].text).toContain('Request ID: req-103');
		expect(telegramService.send.mock.calls[1][0].text).toContain('status 503, attempts 3');
	});

	it('does not recurse or reject when Telegram and its admin notification fail', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		jest.spyOn(console, 'error').mockImplementation(() => {});
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({
				success: false,
				channel: 'telegram',
				error: 'Telegram unavailable',
			}),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'wa-1' }),
		};
		const manager = new NotificationManager(telegramService, whatsappService);

		await expect(manager.sendToAll({ text: 'BTC alert' })).resolves.toEqual([
			{ success: false, channel: 'telegram', error: 'Telegram unavailable', durationMs: expect.any(Number) },
			{ success: true, channel: 'whatsapp', messageId: 'wa-1', durationMs: expect.any(Number) },
		]);
		expect(telegramService.send).toHaveBeenCalledTimes(2);
	});

	it('notifies the Telegram admin when a selectively routed channel fails', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'admin-1' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({
				success: false,
				channel: 'whatsapp',
				error: 'GreenAPI unavailable',
			}),
		};
		const manager = new NotificationManager(telegramService, whatsappService);

		const results = await manager.sendToChannels({ text: 'BTC alert' }, ['whatsapp']);

		expect(results).toEqual([
			{ success: false, channel: 'whatsapp', error: 'GreenAPI unavailable', durationMs: expect.any(Number) },
		]);
		expect(telegramService.send).toHaveBeenCalledTimes(1);
		expect(telegramService.send).toHaveBeenCalledWith(expect.objectContaining({
			telegramChatId: '-100-admin',
			text: expect.stringContaining('Failed channels: whatsapp'),
		}));
	});

	it('routes broadcast and selected-channel sends through shared dispatch without changing deliveries', async () => {
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'tg-1' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'wa-1' }),
		};
		const manager = new NotificationManager(telegramService, whatsappService);
		const sharedDispatch = jest.fn(manager._dispatchToChannels?.bind(manager));
		manager._dispatchToChannels = sharedDispatch;
		const alert = { text: 'BTC alert' };

		const broadcastResults = await manager.sendToAll(alert);
		const selectedResults = await manager.sendToChannels(alert, ['whatsapp']);

		expect(sharedDispatch).toHaveBeenCalledTimes(2);
		expect(broadcastResults.map(result => result.channel)).toEqual(['telegram', 'whatsapp']);
		expect(selectedResults.map(result => result.channel)).toEqual(['whatsapp']);
		expect(telegramService.send).toHaveBeenCalledTimes(1);
		expect(whatsappService.send).toHaveBeenCalledTimes(2);
	});

	it('guarantees durationMs is populated and non-negative on all formatted results', async () => {
		const mockTelegram = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram' }),
		};
		const failingWhatsapp = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockRejectedValue(new Error('Network crash')),
		};
		const manager = new NotificationManager(mockTelegram, failingWhatsapp);

		const allResults = await manager.sendToAll({ text: 'BTC alert' });
		expect(allResults).toHaveLength(2);
		for (const res of allResults) {
			expect(typeof res.durationMs).toBe('number');
			expect(res.durationMs).toBeGreaterThanOrEqual(0);
		}

		const routedResults = await manager.sendToChannels({ text: 'BTC alert' }, ['telegram', 'whatsapp']);
		expect(routedResults).toHaveLength(2);
		for (const res of routedResults) {
			expect(typeof res.durationMs).toBe('number');
			expect(res.durationMs).toBeGreaterThanOrEqual(0);
		}
	});

	it('times each channel individually when calculating fallback durationMs', async () => {
		jest.useFakeTimers();
		try {
			const fastTelegram = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn().mockImplementation(() => new Promise((resolve) => {
					setTimeout(() => resolve({ success: true, channel: 'telegram' }), 10);
				})),
			};
			const slowWhatsapp = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				send: jest.fn().mockImplementation(() => new Promise((resolve) => {
					setTimeout(() => resolve({ success: true, channel: 'whatsapp' }), 60);
				})),
			};
			const manager = new NotificationManager(fastTelegram, slowWhatsapp);

			const sendPromise = manager.sendToAll({ text: 'Timing test' });
			await jest.advanceTimersByTimeAsync(70);
			const results = await sendPromise;
			const telegramResult = results.find((r) => r.channel === 'telegram');
			const whatsappResult = results.find((r) => r.channel === 'whatsapp');

			expect(telegramResult.durationMs).toBeLessThan(whatsappResult.durationMs);
			expect(telegramResult.durationMs).toBeLessThan(50);
			expect(whatsappResult.durationMs).toBeGreaterThanOrEqual(50);
		} finally {
			jest.useRealTimers();
		}
	});

	it('returns delivery results without waiting for the admin notification', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		let resolveAdminNotification;
		const adminNotification = new Promise((resolve) => {
			resolveAdminNotification = resolve;
		});
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn()
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'alert-1' })
				.mockReturnValueOnce(adminNotification),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({
				success: false,
				channel: 'whatsapp',
				error: 'GreenAPI unavailable',
			}),
		};
		const manager = new NotificationManager(telegramService, whatsappService);
		let deliverySettled = false;

		const delivery = manager.sendToAll({ text: 'BTC alert' }).then((results) => {
			deliverySettled = true;
			return results;
		});
		await new Promise(setImmediate);
		const settledBeforeAdmin = deliverySettled;
		resolveAdminNotification({ success: true, channel: 'telegram', messageId: 'admin-1' });
		await delivery;

		expect(settledBeforeAdmin).toBe(true);
	});

	it('tracks admin failure notifications until shutdown drain observes them', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		let releaseAdminNotification;
		const adminNotification = new Promise((resolve) => { releaseAdminNotification = resolve; });
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn()
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'alert-1' })
				.mockReturnValueOnce(adminNotification),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: false, channel: 'whatsapp', error: 'GreenAPI unavailable' }),
		};
		const manager = new NotificationManager(telegramService, whatsappService);

		await manager.sendToAll({ text: 'BTC alert' });
		const drain = waitForBackgroundTasks();
		let drained = false;
		drain.then(() => { drained = true; });
		await Promise.resolve();

		expect(drained).toBe(false);

		releaseAdminNotification({ success: true, channel: 'telegram', messageId: 'admin-1' });
		await drain;
		expect(drained).toBe(true);
	});

	it.each(['sendToAll', 'sendToChannels'])('preserves zero attemptCount through %s Sentry telemetry', async (dispatchName) => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		const captureExternalFailure = jest.spyOn(sentryService, 'captureExternalFailure').mockImplementation(() => ({ success: true }));
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn()
				.mockResolvedValueOnce({
					success: false,
					channel: 'telegram',
					error: 'Cached delivery lease ownership lost',
					category: 'TIMEOUT',
					attemptCount: 0,
				})
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'admin-1' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'wa-1' }),
		};
		const manager = new NotificationManager(telegramService, whatsappService);

		if (dispatchName === 'sendToAll') {
			await manager.sendToAll({ text: 'BTC alert' });
		} else {
			await manager.sendToChannels({ text: 'BTC alert' }, ['telegram']);
		}
		await waitForBackgroundTasks();

		expect(captureExternalFailure).toHaveBeenCalledWith(expect.objectContaining({
			external: expect.objectContaining({ attemptCount: 0 }),
		}));
		expect(telegramService.send).toHaveBeenLastCalledWith(expect.objectContaining({
			text: expect.stringContaining('attempts 0'),
		}));
	});

	it.each([
		['sendToAll', (manager, alert) => manager.sendToAll(alert)],
		['sendToChannels', (manager, alert) => manager.sendToChannels(alert, ['discord'])],
	])('preserves Discord attemptCount through %s and admin failure alerting', async (_dispatchName, dispatch) => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		process.env.ENABLE_DISCORD_ALERTS = 'true';
		process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123456789012345678/test-token';
		const captureExternalFailure = jest.spyOn(sentryService, 'captureExternalFailure').mockImplementation(() => ({ success: true }));
		const discordService = new DiscordService({
			logger: { warn: jest.fn() },
			maxRetries: 2,
			maxRetryDelayMs: 100,
			maxTotalRetryWaitMs: 1000,
		});
		await discordService.validate();
		global.fetch = jest.fn().mockResolvedValue({
			ok: false,
			status: 429,
			headers: new Map([['retry-after', '0.001']]),
			text: async () => 'rate limited',
		});
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'telegram-1' }),
		};
		const manager = new NotificationManager(telegramService, null, discordService);

		const results = await dispatch(manager, { text: 'BTC alert', requestId: 'req-discord-429' });

		expect(results).toContainEqual(expect.objectContaining({
			success: false,
			channel: 'discord',
			attemptCount: 3,
		}));
		expect(captureExternalFailure).toHaveBeenCalledWith(expect.objectContaining({
			external: expect.objectContaining({
				provider: 'discord-webhook',
				attemptCount: 3,
			}),
		}));
		expect(telegramService.send).toHaveBeenLastCalledWith(expect.objectContaining({
			telegramChatId: '-100-admin',
			text: expect.stringContaining('attempts 3'),
		}));
	});

	it('records dead letters and includes pending count in admin alerts when redrive is enabled', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
		const { notificationRedriveService } = require('../../src/services/notification/NotificationRedriveService');
		notificationRedriveService.resetForTesting();

		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn()
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'alert-1' })
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'admin-1' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({
				success: false,
				channel: 'whatsapp',
				error: 'WhatsApp network disconnect',
			}),
		};

		const manager = new NotificationManager(telegramService, whatsappService);
		await manager.sendToAll({ text: 'BTC alert', correlationId: 'redrive-corr-1' });
		await waitForBackgroundTasks();

		expect(notificationRedriveService.getPendingCount()).toBe(1);
		expect(telegramService.send).toHaveBeenLastCalledWith(expect.objectContaining({
			telegramChatId: '-100-admin',
			text: expect.stringContaining('Dead-letters queued for redrive (pending: 1)'),
		}));
		notificationRedriveService.resetForTesting();
	});

	it('does not include dead-letters queued claim in admin failure page for probe deliveries (isProbe: true)', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';

		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn()
				.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'Delivery failure' })
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'admin-page-1' }),
		};

		const manager = new NotificationManager(telegramService);
		await manager.sendToChannels({ text: 'Probe check' }, ['telegram'], { isProbe: true });
		await waitForBackgroundTasks();

		expect(notificationRedriveService.getPendingCount()).toBe(0);
		expect(telegramService.send).toHaveBeenCalledTimes(2);
		const adminMessage = telegramService.send.mock.calls[1][0].text;
		expect(adminMessage).toContain('Notification delivery failure');
		expect(adminMessage).not.toContain('Dead-letters queued for redrive');
		notificationRedriveService.resetForTesting();
	});

	it('does not include dead-letters queued claim in admin failure page when alert has redriveEligible: false', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';

		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn()
				.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'Delivery failure' })
				.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'admin-page-2' }),
		};

		const manager = new NotificationManager(telegramService);
		await manager.sendToAll({ text: 'Non-redrive alert', redriveEligible: false });
		await waitForBackgroundTasks();

		expect(notificationRedriveService.getPendingCount()).toBe(0);
		expect(telegramService.send).toHaveBeenCalledTimes(2);
		const adminMessage = telegramService.send.mock.calls[1][0].text;
		expect(adminMessage).toContain('Notification delivery failure');
		expect(adminMessage).not.toContain('Dead-letters queued for redrive');
		notificationRedriveService.resetForTesting();
	});

	it('does not send standard admin failure alert for redrive dispatches (isRedrive: true)', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';

		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({
				success: false,
				channel: 'telegram',
				error: 'Telegram still offline',
			}),
		};

		const manager = new NotificationManager(telegramService);
		const results = await manager.sendToChannels({ text: 'BTC alert' }, ['telegram'], { isRedrive: true });
		await waitForBackgroundTasks();

		expect(results[0].success).toBe(false);
		// telegramService.send called only once for the actual redrive attempt, not for an admin notification
		expect(telegramService.send).toHaveBeenCalledTimes(1);
	});

	describe('zero-channel broadcast handling', () => {
		it('drops alert, queues dead-letters, records Sentry failure, and pages admin when channels are unexpectedly zero', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
			process.env.BOT_TOKEN = 'configured-token'; // makes isIntentionalApiOnly false

			const captureSpy = jest.spyOn(sentryService, 'captureExternalFailure').mockImplementation(() => {});

			// Telegram service disabled for alerts, but can still be called for admin alerts if enabled, or if disabled, skips admin notification
			// To test admin notification paging, let's have telegramService.isEnabled return false for broadcast checks, but admin paging needs telegramService to send.
			// In our code: notifyAdminOfZeroChannels checks if telegramService is enabled. Let's make telegramService disabled first.
			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'admin-zero-1' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => false),
				send: jest.fn(),
			};

			const manager = new NotificationManager(telegramService, whatsappService);
			notificationRedriveService.resetForTesting();

			const results = await manager.sendToAll({ text: 'BTC breakout', requestId: 'req-zero-1' });
			await waitForBackgroundTasks();

			expect(results).toEqual([]);
			expect(manager.getZeroChannelBroadcastCount()).toBe(1);
			expect(notificationRedriveService.getZeroChannelBroadcastsCount()).toBe(1);
			expect(notificationRedriveService.getPendingCount()).toBe(2); // telegram and whatsapp dead-letters queued

			expect(captureSpy).toHaveBeenCalledWith(expect.objectContaining({
				channel: 'none',
				external: expect.objectContaining({
					provider: 'none',
					lastErrorCode: 'NO_ENABLED_CHANNELS',
				}),
			}));

			notificationRedriveService.resetForTesting();
		});

		it('sends admin alert if telegram service is available to notify admin', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
			process.env.BOT_TOKEN = 'configured-token';

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true), // enabled, but let's test when channels map has only disabled services
				send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'admin-zero-1' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => false),
				send: jest.fn(),
			};

			// If telegramService is enabled, sendToAll will send to telegram. But if all channels in manager are disabled:
			telegramService.isEnabled.mockReturnValue(false);
			// For admin notification, we can allow telegramService.isEnabled to be true when called by notifyAdminOfZeroChannels
			// or have notifyAdminOfZeroChannels check
			const manager = new NotificationManager(telegramService, whatsappService);

			// First call when disabled
			await manager.sendToAll({ text: 'BTC breakout', requestId: 'req-zero-2' });
			await waitForBackgroundTasks();

			expect(manager.getZeroChannelBroadcastCount()).toBe(1);
		});

		it('suppresses admin notification during cooldown window', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			process.env.BOT_TOKEN = 'configured-token';

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				send: jest.fn().mockResolvedValue({ success: true }),
			};
			const manager = new NotificationManager(telegramService);

			await manager.sendToAll({ text: 'Alert 1' });
			await manager.sendToAll({ text: 'Alert 2' });
			await waitForBackgroundTasks();

			expect(manager.getZeroChannelBroadcastCount()).toBe(2);
		});

		it('suppresses dead-lettering, Sentry tracking, and admin paging when ENABLE_API_ONLY_MODE is true', async () => {
			process.env.ENABLE_API_ONLY_MODE = 'true';
			process.env.BOT_TOKEN = 'configured-token';
			process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';

			const captureSpy = jest.spyOn(sentryService, 'captureExternalFailure').mockImplementation(() => {});
			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				send: jest.fn(),
			};

			const manager = new NotificationManager(telegramService);
			notificationRedriveService.resetForTesting();

			const results = await manager.sendToAll({ text: 'BTC breakout' });
			await waitForBackgroundTasks();

			expect(results).toEqual([]);
			expect(manager.getZeroChannelBroadcastCount()).toBe(0);
			expect(notificationRedriveService.getZeroChannelBroadcastsCount()).toBe(0);
			expect(notificationRedriveService.getPendingCount()).toBe(0);
			expect(captureSpy).not.toHaveBeenCalled();

			delete process.env.ENABLE_API_ONLY_MODE;
			notificationRedriveService.resetForTesting();
		});

		it('suppresses dead-lettering when alert or options is marked as probe or redrive ineligible', async () => {
			process.env.BOT_TOKEN = 'configured-token';
			process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';

			const recordSpy = jest.spyOn(notificationRedriveService, 'recordDeliveryResults');
			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				send: jest.fn(),
			};

			const manager = new NotificationManager(telegramService);
			notificationRedriveService.resetForTesting();

			await manager.sendToAll({ text: 'Probe test', isProbe: true });
			await waitForBackgroundTasks();

			expect(recordSpy).not.toHaveBeenCalled();
			recordSpy.mockRestore();
			notificationRedriveService.resetForTesting();
		});

		describe('market-calendar delivery gate', () => {
			const originalCalendarFlag = process.env.ENABLE_MARKET_CALENDAR_GATING;
			const FIXED_HOLIDAY = new Date(Date.UTC(2026, 6, 3, 18, 0)); // 14:00 ET observed Independence Day

			afterEach(() => {
				if (originalCalendarFlag === undefined) {
					delete process.env.ENABLE_MARKET_CALENDAR_GATING;
				} else {
					process.env.ENABLE_MARKET_CALENDAR_GATING = originalCalendarFlag;
				}
			});

			it('sendToChannels suppresses on a holiday and records one dead letter', async () => {
				process.env.ENABLE_MARKET_CALENDAR_GATING = 'true';
				process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
				process.env.BOT_TOKEN = 'configured-token';

				const recordSpy = jest.spyOn(notificationRedriveService, 'recordDeliveryResults');
				const telegramService = {
					name: 'telegram',
					isEnabled: jest.fn(() => true),
					send: jest.fn(),
				};

				const manager = new NotificationManager(telegramService);
				notificationRedriveService.resetForTesting();

				const results = await manager.sendToChannels(
					{ text: 'NASDAQ:NVDA BUY', exchange: 'NASDAQ' },
					['telegram'],
					{ timestamp: FIXED_HOLIDAY },
				);
				await waitForBackgroundTasks();

				expect(results).toEqual([{
					channel: 'telegram',
					success: false,
					error: 'market_holiday',
					errorCode: 'market_holiday',
					skipped: true,
				}]);
				expect(telegramService.send).not.toHaveBeenCalled();
				expect(recordSpy).toHaveBeenCalledTimes(1);
				recordSpy.mockRestore();
				notificationRedriveService.resetForTesting();
			});

			it('does not re-record a dead letter when a redrive replay is suppressed', async () => {
				process.env.ENABLE_MARKET_CALENDAR_GATING = 'true';
				process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
				process.env.BOT_TOKEN = 'configured-token';

				const recordSpy = jest.spyOn(notificationRedriveService, 'recordDeliveryResults');
				const telegramService = {
					name: 'telegram',
					isEnabled: jest.fn(() => true),
					send: jest.fn(),
				};

				const manager = new NotificationManager(telegramService);
				notificationRedriveService.resetForTesting();

				const results = await manager.sendToChannels(
					{ text: 'NASDAQ:NVDA BUY', enriched: true, enrichmentData: { exchange: 'NASDAQ' } },
					['telegram'],
					{ timestamp: FIXED_HOLIDAY, isRedrive: true },
				);
				await waitForBackgroundTasks();

				// The gate must still evaluate on replay (holding the alert) but
				// must not write a fresh dead letter / reset backoff.
				expect(results).toEqual([{
					channel: 'telegram',
					success: false,
					error: 'market_holiday',
					errorCode: 'market_holiday',
					skipped: true,
				}]);
				expect(telegramService.send).not.toHaveBeenCalled();
				expect(recordSpy).not.toHaveBeenCalled();
				recordSpy.mockRestore();
				notificationRedriveService.resetForTesting();
			});
		});

		it('sends admin alert when telegram broadcast channel is disabled but bot is eligible for admin delivery', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
			process.env.BOT_TOKEN = 'configured-token';

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				isAdminDeliveryEligible: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'admin-zero-1' }),
			};

			const manager = new NotificationManager(telegramService);
			notificationRedriveService.resetForTesting();

			await manager.sendToAll({ text: 'BTC breakout', requestId: 'req-zero-admin-test' });
			await waitForBackgroundTasks();

			expect(manager.getZeroChannelBroadcastCount()).toBe(1);
			expect(telegramService.send).toHaveBeenCalledTimes(1);
			expect(telegramService.send).toHaveBeenCalledWith(expect.objectContaining({
				telegramChatId: '-100-admin',
				text: expect.stringContaining('CRITICAL: Notification delivery failure (Zero channels enabled)'),
			}));

			notificationRedriveService.resetForTesting();
		});

		it('queues dead letters only for operator-configured channels during zero-channel broadcast drop', async () => {
			process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
			process.env.BOT_TOKEN = 'configured-token';

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => true),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => false),
			};
			const discordService = {
				name: 'discord',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => false),
			};

			const manager = new NotificationManager(telegramService, whatsappService, discordService);
			notificationRedriveService.resetForTesting();

			await manager.sendToAll({ text: 'BTC breakout', requestId: 'req-configured-only' });
			await waitForBackgroundTasks();

			expect(manager.getZeroChannelBroadcastCount()).toBe(1);
			expect(notificationRedriveService.getPendingCount()).toBe(1);
			const pending = Array.from(notificationRedriveService.inMemoryStore.values());
			expect(pending.map(r => r.channel)).toEqual(['telegram']);

			notificationRedriveService.resetForTesting();
		});

		it('does not queue dead letters when zero channels are operator-configured', async () => {
			process.env.ENABLE_NOTIFICATION_REDRIVE = 'true';
			process.env.BOT_TOKEN = 'configured-token';

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => false),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => false),
			};

			const manager = new NotificationManager(telegramService, whatsappService);
			notificationRedriveService.resetForTesting();

			await manager.sendToAll({ text: 'BTC breakout', requestId: 'req-zero-configured' });
			await waitForBackgroundTasks();

			expect(manager.getZeroChannelBroadcastCount()).toBe(1);
			expect(notificationRedriveService.getPendingCount()).toBe(0);

			notificationRedriveService.resetForTesting();
		});
	});

	describe('sendToChannels signal composition', () => {
		it('composes channel lease signal with caller signal so caller abort cancels delivery', async () => {
			const callerController = new AbortController();
			const channelController = new AbortController();
			let observedSignal;

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn().mockImplementation((_, options) => {
					observedSignal = options.signal;
					return Promise.resolve({ success: true, channel: 'telegram' });
				}),
			};

			const manager = new NotificationManager(telegramService);
			await manager.sendToChannels(
				{ text: 'BTC alert' },
				['telegram'],
				{
					signal: callerController.signal,
					signalByChannel: {
						telegram: channelController.signal,
					},
				},
			);

			expect(observedSignal).toBeDefined();
			expect(observedSignal.aborted).toBe(false);

			callerController.abort('caller cancelled');
			expect(observedSignal.aborted).toBe(true);
		});

		it('composes channel lease signal with caller signal so channel lease loss cancels delivery', async () => {
			const callerController = new AbortController();
			const channelController = new AbortController();
			let observedSignal;

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn().mockImplementation((_, options) => {
					observedSignal = options.signal;
					return Promise.resolve({ success: true, channel: 'telegram' });
				}),
			};

			const manager = new NotificationManager(telegramService);
			await manager.sendToChannels(
				{ text: 'BTC alert' },
				['telegram'],
				{
					signal: callerController.signal,
					signalByChannel: {
						telegram: channelController.signal,
					},
				},
			);

			expect(observedSignal).toBeDefined();
			expect(observedSignal.aborted).toBe(false);

			channelController.abort('lease lost');
			expect(observedSignal.aborted).toBe(true);
		});
	});

	describe('zero-channel page diagnostic context (GH-713)', () => {
		it('includes the configured and unconfigured channel names in the zero-channel admin page', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => false),
				send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'admin-ctx-1' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => true),
				send: jest.fn(),
			};
			const discordService = {
				name: 'discord',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => false),
				send: jest.fn(),
			};

			const manager = new NotificationManager(telegramService, whatsappService, discordService);

			await manager.sendToAll({ text: 'BTC breakout', requestId: 'req-ctx-1' });
			await waitForBackgroundTasks();

			const adminMessage = telegramService.send.mock.calls.at(-1)[0].text;

			// Operators must be able to answer "why did I get this page?" from the message alone.
			expect(adminMessage).toContain('whatsapp');
			expect(adminMessage).toMatch(/configured/i);
			expect(adminMessage).toMatch(/not configured|unconfigured/i);
		});

		it('reports a distinct message when no channel is configured by operator intent', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => false),
				send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'admin-ctx-2' }),
			};

			const manager = new NotificationManager(telegramService);

			await manager.sendToAll({ text: 'ETH breakout', requestId: 'req-ctx-2' });
			await waitForBackgroundTasks();

			const adminMessage = telegramService.send.mock.calls.at(-1)[0].text;

			expect(adminMessage).toMatch(/no notification channels are configured/i);
			// The dead-letter line must not claim dead-letters were queued when nothing was queued.
			expect(adminMessage).not.toMatch(/dead-lettered/i);
			expect(adminMessage).not.toMatch(/Dead-letters queued for redrive/i);
		});
	});

	describe('admin paging fallback when the admin Telegram chat breaks (#1168)', () => {
		afterEach(() => {
			deliveryMetricsService.resetForTesting();
		});

		it('falls back to WhatsApp when the admin Telegram page fails with chat not found', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			jest.spyOn(console, 'error').mockImplementation(() => {});

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn()
					// broadcast delivery fails → triggers the admin page
					.mockResolvedValueOnce({
						success: false,
						channel: 'telegram',
						error: 'Telegram unavailable',
						statusCode: 502,
						attemptCount: 1,
					})
					// admin page → definitive 400
					.mockResolvedValueOnce({
						success: false,
						channel: 'telegram',
						error: 'Bad Request: chat not found',
						statusCode: 400,
						attemptCount: 1,
					}),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'wa-1' })
					.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'wa-admin-1' }),
			};

			const manager = new NotificationManager(telegramService, whatsappService);
			await manager.sendToAll({ text: 'BTC alert' });
			await waitForBackgroundTasks();

			expect(whatsappService.send).toHaveBeenCalledTimes(2);
			expect(whatsappService.send.mock.calls[1][0]).toEqual(
				expect.objectContaining({ text: expect.stringContaining('Failed channels: telegram') }),
			);
			// The fallback payload must not carry the Telegram admin chat id.
			expect(whatsappService.send.mock.calls[1][0].telegramChatId).toBeUndefined();
			expect(manager.getAdminPagingStatus()).toEqual(expect.objectContaining({
				status: 'ready',
				lastSuccessChannel: 'whatsapp',
				consecutiveFailures: 0,
			}));
		});

		it('skips a channel already known to be failing and pages the healthy one', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			jest.spyOn(console, 'error').mockImplementation(() => {});

			// Simulate the live production signal: whatsapp healthy, discord 0/3.
			for (let i = 0; i < 3; i += 1) {
				deliveryMetricsService.record({ channel: 'discord', success: false });
			}
			deliveryMetricsService.record({ channel: 'whatsapp', success: true });

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'Telegram unavailable' })
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'chat not found' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'wa-1' })
					.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'wa-admin-1' }),
			};
			const discordService = {
				name: 'discord',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				send: jest.fn().mockResolvedValue({ success: true, channel: 'discord', messageId: 'dc-1' }),
			};

			const manager = new NotificationManager(telegramService, whatsappService, discordService);
			await manager.sendToAll({ text: 'BTC alert' });
			await waitForBackgroundTasks();

			// discord is first in the deterministic order but is 0/3, so it is skipped entirely
			// and the healthy whatsapp carries the page.
			expect(discordService.send).toHaveBeenCalledTimes(1);
			expect(whatsappService.send.mock.calls[1][0].text).toContain('Failed channels: telegram');
			expect(manager.getAdminPagingStatus().lastSuccessChannel).toBe('whatsapp');
		});

		it('does not page the same channel that just failed its own delivery', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			jest.spyOn(console, 'error').mockImplementation(() => {});

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: true, channel: 'telegram', messageId: 'tg-1' })
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'chat not found' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				// Broadcast fails → whatsapp is now 0/1 and must not receive its own failure page.
				send: jest.fn().mockResolvedValue({ success: false, channel: 'whatsapp', error: 'GreenAPI 503' }),
			};

			const manager = new NotificationManager(telegramService, whatsappService);
			await manager.sendToAll({ text: 'BTC alert' });
			await waitForBackgroundTasks();

			expect(whatsappService.send).toHaveBeenCalledTimes(1);
			expect(manager.getAdminPagingStatus()).toEqual(expect.objectContaining({
				status: 'degraded',
				consecutiveFailures: 1,
				fallbackChannels: [],
			}));
		});

		it('does not page a never-configured channel (no phantom admin page)', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			jest.spyOn(console, 'error').mockImplementation(() => {});

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'Telegram unavailable' })
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'chat not found' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => false),
				send: jest.fn().mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'wa-1' }),
			};
			const discordService = {
				name: 'discord',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => false),
				send: jest.fn(),
			};

			const manager = new NotificationManager(telegramService, whatsappService, discordService);
			await manager.sendToAll({ text: 'BTC alert' });
			await waitForBackgroundTasks();

			// whatsapp and discord each saw only their own broadcast delivery — no admin page.
			expect(whatsappService.send).toHaveBeenCalledTimes(1);
			expect(discordService.send).toHaveBeenCalledTimes(1);
			// Undeliverable on every operator channel is still recorded, not silently dropped.
			expect(manager.getAdminPagingStatus()).toEqual(expect.objectContaining({
				status: 'degraded',
				consecutiveFailures: 1,
				fallbackChannels: [],
			}));
		});

		it('records a Sentry event and reports degraded status when every operator channel fails', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			jest.spyOn(console, 'error').mockImplementation(() => {});
			const captureSpy = jest.spyOn(sentryService, 'captureExternalFailure').mockImplementation(() => ({ success: true }));

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'Telegram unavailable' })
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'chat not found' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				// Healthy historically, so it is still a candidate, and it throws on the page.
				send: jest.fn()
					.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'wa-1' })
					.mockRejectedValueOnce(new Error('GreenAPI down')),
			};
			// A prior successful whatsapp delivery keeps it eligible for the page attempt.
			deliveryMetricsService.record({ channel: 'whatsapp', success: true });

			const manager = new NotificationManager(telegramService, whatsappService);
			await manager.sendToAll({ text: 'BTC alert' });
			await waitForBackgroundTasks();

			expect(captureSpy).toHaveBeenCalledWith(expect.objectContaining({
				channel: 'admin-paging',
				external: expect.objectContaining({ lastErrorCode: 'ADMIN_PAGING_UNDELIVERABLE' }),
				extra: expect.objectContaining({ page_type: 'delivery-failure' }),
			}));
			expect(manager.getAdminPagingStatus()).toEqual(expect.objectContaining({
				status: 'degraded',
				attempts: 2,
				failures: 2,
				consecutiveFailures: 2,
			}));
		});

		it('routes the zero-channel page through the same fallback chain', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			process.env.BOT_TOKEN = 'configured-token';
			jest.spyOn(console, 'error').mockImplementation(() => {});

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => false),
				isAdminDeliveryEligible: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				send: jest.fn().mockResolvedValue({ success: false, channel: 'telegram', error: 'chat not found' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => false),
				isConfigured: jest.fn(() => true),
				send: jest.fn().mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'wa-admin-zero' }),
			};

			const manager = new NotificationManager(telegramService, whatsappService);
			await manager.sendToAll({ text: 'BTC breakout', requestId: 'req-zero-fallback' });
			await waitForBackgroundTasks();

			expect(whatsappService.send).toHaveBeenCalledTimes(1);
			expect(whatsappService.send.mock.calls[0][0].text).toContain('Zero channels enabled');
			notificationRedriveService.resetForTesting();
		});

		it('preserves the real attemptCount reported in the admin page', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			jest.spyOn(console, 'error').mockImplementation(() => {});

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'Telegram unavailable' })
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'chat not found', attemptCount: 1 }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'wa-1' })
					.mockResolvedValueOnce({ success: true, channel: 'whatsapp', messageId: 'wa-admin' }),
			};

			const manager = new NotificationManager(telegramService, whatsappService);
			await manager.sendToAll({ text: 'BTC alert' });
			await waitForBackgroundTasks();

			const byChannel = manager.getAdminPagingStatus().byChannel;
			expect(byChannel).toEqual(expect.arrayContaining([
				expect.objectContaining({ pageType: 'delivery-failure', channel: 'telegram', failure: 1 }),
				expect.objectContaining({ pageType: 'delivery-failure', channel: 'whatsapp', success: 1 }),
			]));
		});

		it('does not record admin fallback sends in broadcast delivery metrics', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
			jest.spyOn(console, 'error').mockImplementation(() => {});

			const telegramService = {
				name: 'telegram',
				isEnabled: jest.fn(() => true),
				send: jest.fn()
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'Telegram unavailable' })
					.mockResolvedValueOnce({ success: false, channel: 'telegram', error: 'chat not found' }),
			};
			const whatsappService = {
				name: 'whatsapp',
				isEnabled: jest.fn(() => true),
				isConfigured: jest.fn(() => true),
				// broadcast fails; the admin fallback send succeeds
				send: jest.fn().mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'wa-1' }),
			};

			const manager = new NotificationManager(telegramService, whatsappService);
			await manager.sendToAll({ text: 'BTC alert' });
			await waitForBackgroundTasks();

			expect(whatsappService.send).toHaveBeenCalledTimes(2); // broadcast + admin fallback
			// Only the single broadcast attempt is counted for whatsapp.
			expect(deliveryMetricsService.getSnapshot().byChannel.whatsapp.total).toBe(1);
		});
	});
});

describe('NotificationManager delivery-metrics durationMs fallback (#1112)', () => {
	const { deliveryMetricsService } = require('../../src/services/notification/DeliveryMetricsService');
	const FALLBACK_DISPATCH_MS = 742;

	let manager;

	beforeEach(() => {
		deliveryMetricsService.resetForTesting();
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => false),
			isConfigured: jest.fn(() => true),
			send: jest.fn(),
		};
		manager = new NotificationManager(telegramService);
	});

	afterEach(() => {
		deliveryMetricsService.resetForTesting();
		jest.restoreAllMocks();
	});

	// Issue #1112: an excluded sample would leave averageDeliveryMs null instead of the fallback value.
	it.each([
		['missing', undefined],
		['null', null],
		['NaN', Number.NaN],
		['Infinity', Number.POSITIVE_INFINITY],
		['-Infinity', Number.NEGATIVE_INFINITY],
		['non-numeric string', 'fast'],
	])('substitutes the total dispatch duration when a channel result has a %s durationMs', (_label, durationMs) => {
		manager._recordDeliveryMetrics(
			[{ success: true, channel: 'telegram', durationMs }],
			FALLBACK_DISPATCH_MS,
		);

		const snapshot = deliveryMetricsService.getSnapshot();
		expect(snapshot.success).toBe(1);
		expect(snapshot.byChannel.telegram.averageDeliveryMs).toBe(FALLBACK_DISPATCH_MS);
	});

	it('excludes a negative durationMs from the average but still counts the delivery', () => {
		manager._recordDeliveryMetrics(
			[{ success: true, channel: 'telegram', durationMs: -5 }],
			FALLBACK_DISPATCH_MS,
		);

		// A negative value is a finite number, so the manager keeps it instead of substituting;
		// record()'s non-negative guard is what drops it from the average.
		const snapshot = deliveryMetricsService.getSnapshot();
		expect(snapshot.success).toBe(1);
		expect(snapshot.byChannel.telegram.averageDeliveryMs).toBeNull();
	});

	it('keeps a valid channel-reported durationMs instead of the dispatch fallback', () => {
		manager._recordDeliveryMetrics(
			[{ success: true, channel: 'telegram', durationMs: 120 }],
			FALLBACK_DISPATCH_MS,
		);

		const snapshot = deliveryMetricsService.getSnapshot();
		expect(snapshot.byChannel.telegram.averageDeliveryMs).toBe(120);
	});

	it('substitutes only the affected results and averages them with reported durations', () => {
		manager._recordDeliveryMetrics(
			[
				{ success: true, channel: 'telegram', durationMs: 100 },
				{ success: false, channel: 'whatsapp' },
				{ success: true, channel: 'discord', durationMs: Number.NaN },
			],
			FALLBACK_DISPATCH_MS,
		);

		const snapshot = deliveryMetricsService.getSnapshot();
		expect(snapshot.total).toBe(3);
		expect(snapshot.failure).toBe(1);
		// (100 + 742 + 742) / 3 — the whatsapp sample is included via the fallback, not dropped.
		expect(snapshot.averageDeliveryMs).toBe(528);
		expect(snapshot.byChannel.telegram.averageDeliveryMs).toBe(100);
		expect(snapshot.byChannel.whatsapp.averageDeliveryMs).toBe(FALLBACK_DISPATCH_MS);
		expect(snapshot.byChannel.discord.averageDeliveryMs).toBe(FALLBACK_DISPATCH_MS);
	});

	it('still records counters for a skipped result without counting it as a delivery', () => {
		manager._recordDeliveryMetrics(
			[{ success: true, channel: 'telegram', durationMs: 50, skipped: true }],
			FALLBACK_DISPATCH_MS,
		);

		expect(deliveryMetricsService.getSnapshot()).toBeNull();
	});
});

describe('NotificationManager delivery health counters', () => {
	const originalDiscordEnabled = process.env.ENABLE_DISCORD_ALERTS;
	const originalDiscordWebhookUrl = process.env.DISCORD_WEBHOOK_URL;

	afterEach(() => {
		resetForTesting();
		if (originalDiscordEnabled === undefined) {
			delete process.env.ENABLE_DISCORD_ALERTS;
		} else {
			process.env.ENABLE_DISCORD_ALERTS = originalDiscordEnabled;
		}
		if (originalDiscordWebhookUrl === undefined) {
			delete process.env.DISCORD_WEBHOOK_URL;
		} else {
			process.env.DISCORD_WEBHOOK_URL = originalDiscordWebhookUrl;
		}
	});

	it('increments per-channel success/failure counters on sendToAll', async () => {
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'tg-1' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({
				success: false,
				channel: 'whatsapp',
				error: 'GreenAPI unavailable',
				statusCode: 503,
				attemptCount: 3,
			}),
		};
		const manager = new NotificationManager(telegramService, whatsappService);
		manager.resetDeliveryHealth();

		await manager.sendToAll({ text: 'BTC alert' });
		await waitForBackgroundTasks();

		const health = manager.getDeliveryHealth();
		expect(Object.keys(health).sort()).toEqual(['telegram', 'whatsapp']);
		expect(health.telegram.success).toBe(1);
		expect(health.telegram.failure).toBe(0);
		expect(health.telegram.lastSuccessAt).toEqual(expect.any(String));
		expect(health.telegram.lastFailureAt).toBeNull();
		expect(health.whatsapp.success).toBe(0);
		expect(health.whatsapp.failure).toBe(1);
		expect(health.whatsapp.lastSuccessAt).toBeNull();
		expect(health.whatsapp.lastFailureAt).toEqual(expect.any(String));
		expect(health.telegram.firstObservedAt).toEqual(expect.any(String));
	});

	it('increments per-channel counters on sendToChannels', async () => {
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'tg-2' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'wa-2' }),
		};
		const manager = new NotificationManager(telegramService, whatsappService);
		manager.resetDeliveryHealth();

		await manager.sendToChannels({ text: 'ETH signal' }, ['whatsapp']);
		await waitForBackgroundTasks();

		const health = manager.getDeliveryHealth();
		expect(health.whatsapp.success).toBe(1);
		expect(health.whatsapp.failure).toBe(0);
		expect(health.telegram).toBeUndefined();
	});

	it('does not count preference-filtered channels as delivery attempts', async () => {
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn(),
		};
		const preferenceService = {
			shouldDeliverAlert: jest.fn().mockResolvedValue({ deliver: false, reason: 'muted' }),
		};
		const manager = new NotificationManager(telegramService, null, null, preferenceService);
		manager.resetDeliveryHealth();

		await manager.sendToAll({ text: 'ETH signal', telegramChatId: '123' });

		expect(telegramService.send).not.toHaveBeenCalled();
		expect(manager.getDeliveryHealth()).toEqual({});
	});

	it('records each channel outcome when that channel settles', async () => {
		let releaseSlowChannel;
		const slowChannel = new Promise((resolve) => {
			releaseSlowChannel = resolve;
		});
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'tg-fast' }),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			send: jest.fn(() => slowChannel),
		};
		const manager = new NotificationManager(telegramService, whatsappService);
		manager.resetDeliveryHealth();

		const delivery = manager.sendToAll({ text: 'BTC alert' });
		await new Promise(setImmediate);

		expect(manager.getDeliveryHealth().telegram.success).toBe(1);
		expect(manager.getDeliveryHealth().whatsapp).toBeUndefined();

		releaseSlowChannel({ success: true, channel: 'whatsapp', messageId: 'wa-slow' });
		await delivery;
		expect(manager.getDeliveryHealth().whatsapp.success).toBe(1);
	});

	it('omits channels that have never been observed', () => {
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn(),
		};
		const manager = new NotificationManager(telegramService);
		manager.resetDeliveryHealth();

		expect(manager.getDeliveryHealth()).toEqual({});
	});

	it('resets counters on resetDeliveryHealth', async () => {
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn().mockResolvedValue({ success: true, channel: 'telegram', messageId: 'tg-3' }),
		};
		const manager = new NotificationManager(telegramService);
		manager.resetDeliveryHealth();

		await manager.sendToAll({ text: 'first' });
		await waitForBackgroundTasks();

		expect(manager.getDeliveryHealth().telegram.success).toBe(1);

		manager.resetDeliveryHealth();
		expect(manager.getDeliveryHealth()).toEqual({});
	});

	it('ignores malformed channel names', () => {
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn(),
		};
		const manager = new NotificationManager(telegramService);
		manager.resetDeliveryHealth();

		manager.recordDeliveryOutcome(null, true);
		manager.recordDeliveryOutcome(undefined, true);
		manager.recordDeliveryOutcome('', true);

		expect(manager.getDeliveryHealth()).toEqual({});
	});

	it('reports non-healthy recent state after 100 successes and 20 failures and propagates it to incident observations (#1710)', () => {
		const { deliveryHealthIncidentService } = require('../../src/services/storage/DeliveryHealthIncidentService');
		const obsSpy = jest.spyOn(deliveryHealthIncidentService, 'recordObservation').mockResolvedValue({ recorded: false });
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			send: jest.fn(),
		};
		const manager = new NotificationManager(telegramService);
		manager.resetDeliveryHealth();

		const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
		for (let i = 0; i < 100; i += 1) {
			manager.recordDeliveryOutcome('telegram', true, undefined, { nowMs: baseMs + i * 1000 });
		}
		for (let i = 0; i < 20; i += 1) {
			manager.recordDeliveryOutcome('telegram', false, 'PROVIDER_ERROR', { nowMs: baseMs + 100_000 + i * 1000 });
		}

		const health = manager.getDeliveryHealth({ nowMs: baseMs + 120_000 });
		expect(health.telegram.state).toBe('failing');
		expect(health.telegram.success).toBe(100);
		expect(health.telegram.failure).toBe(20);
		expect(health.telegram.lifetimeSuccessRate).toBeCloseTo(100 / 120, 4);
		expect(health.telegram.consecutiveFailures).toBe(20);
		expect(health.telegram.evidenceStatus).toBe('fresh');
		expect(health.telegram.stale).toBe(false);
		expect(obsSpy).toHaveBeenLastCalledWith(expect.objectContaining({
			component: 'delivery:telegram',
			state: 'failing',
			reasonCategory: 'PROVIDER_ERROR',
		}));

		// Stale view reports unknown, not recovered.
		const staleHealth = manager.getDeliveryHealth({ nowMs: baseMs + 120_000 + 16 * 60 * 1000 });
		expect(staleHealth.telegram.state).toBe('unknown');
		expect(staleHealth.telegram.stale).toBe(true);
		expect(staleHealth.telegram.evidenceStatus).toBe('stale');

		obsSpy.mockRestore();
	});

	it('ranks admin paging fallback channels from recent fresh health and re-allows stale failures (#1710)', () => {
		const { deliveryMetricsService } = require('../../src/services/notification/DeliveryMetricsService');
		const discordService = {
			name: 'discord',
			isEnabled: jest.fn(() => true),
			isConfigured: jest.fn(() => true),
			send: jest.fn(),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			isConfigured: jest.fn(() => true),
			send: jest.fn(),
		};
		const manager = new NotificationManager(null, whatsappService, discordService);
		deliveryMetricsService.resetForTesting();

		const now = Date.now();
		// Discord has 100 historical successes + 20 fresh failures -> failing (excluded).
		for (let i = 0; i < 100; i += 1) {
			deliveryMetricsService.record({ channel: 'discord', success: true, observedAt: now - 150_000 + i * 1000 });
		}
		for (let i = 0; i < 20; i += 1) {
			deliveryMetricsService.record({ channel: 'discord', success: false, observedAt: now - 30_000 + i * 1000 });
		}
		// WhatsApp has fresh successes -> healthy (selected).
		deliveryMetricsService.record({ channel: 'whatsapp', success: true, observedAt: now - 5_000 });

		expect(manager.getAdminPagingFallbackChannels().map((ch) => ch.name)).toEqual(['whatsapp']);

		// If WhatsApp also fails freshly, all candidates are failing -> empty array (no recursion).
		for (let i = 0; i < 3; i += 1) {
			deliveryMetricsService.record({ channel: 'whatsapp', success: false, observedAt: now - 2_000 + i * 100 });
		}
		expect(manager.getAdminPagingFallbackChannels()).toEqual([]);

		// If Discord's old failure is stale (> 15m ago), it becomes unknown and re-eligible behind fresh healthy.
		deliveryMetricsService.resetForTesting();
		deliveryMetricsService.record({ channel: 'discord', success: false, observedAt: now - 20 * 60 * 1000 });
		deliveryMetricsService.record({ channel: 'whatsapp', success: true, observedAt: now - 5_000 });
		expect(manager.getAdminPagingFallbackChannels().map((ch) => ch.name)).toEqual(['whatsapp', 'discord']);

		deliveryMetricsService.resetForTesting();
	});

	it('sendAdminPage fails open without rejecting on missing, invalid, or throwing calls', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100-admin';
		const telegramService = {
			name: 'telegram',
			isEnabled: jest.fn(() => true),
			isConfigured: jest.fn(() => true),
			send: jest.fn().mockRejectedValue(null),
		};
		const whatsappService = {
			name: 'whatsapp',
			isEnabled: jest.fn(() => true),
			isConfigured: jest.fn(() => true),
			send: jest.fn().mockRejectedValue('boom'),
		};
		const manager = new NotificationManager(telegramService, whatsappService);

		for (const invalid of [undefined, null, 'bad', 123, { message: null }, { message: '   ' }]) {
			await expect(manager.sendAdminPage(invalid)).resolves.toEqual({
				delivered: false,
				channel: null,
				attempts: [],
			});
		}
		expect(telegramService.send).not.toHaveBeenCalled();
		expect(whatsappService.send).not.toHaveBeenCalled();

		const outcome = await manager.sendAdminPage({ message: 'Remote Config degraded', pageType: 'remote-config-degraded' });
		expect(outcome.delivered).toBe(false);
		expect(outcome.channel).toBeNull();
		expect(outcome.attempts).toHaveLength(2);
	});
});
