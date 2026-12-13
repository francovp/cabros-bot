const { getTelegramBootstrapConfig } = require('../../src/lib/telegramBootstrap');

describe('getTelegramBootstrapConfig', () => {
	const originalEnv = process.env;

	beforeEach(() => {
		process.env = { ...originalEnv };
		delete process.env.VERCEL_ENV;
		delete process.env.RAILWAY_ENVIRONMENT_NAME;
		delete process.env.RAILWAY_GIT_PULL_REQUEST_NUMBER;
		delete process.env.name;
		delete process.env.pm_cwd;
		delete process.env.pm_id;
	});

	afterEach(() => {
		process.env = originalEnv;
	});

	it('does not require BOT_TOKEN when Telegram is disabled', () => {
		process.env.ENABLE_TELEGRAM_BOT = 'false';
		delete process.env.BOT_TOKEN;
		delete process.env.RENDER;
		delete process.env.IS_PULL_REQUEST;

		expect(getTelegramBootstrapConfig()).toEqual({
			isPreviewEnv: false,
			shouldStartTelegramBot: false,
			telegramBotIsEnabled: false,
			token: undefined,
		});
	});

	it('does not require BOT_TOKEN in preview environments that do not launch Telegraf', () => {
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		process.env.RENDER = 'true';
		process.env.IS_PULL_REQUEST = 'true';
		delete process.env.BOT_TOKEN;

		expect(getTelegramBootstrapConfig()).toEqual({
			isPreviewEnv: true,
			shouldStartTelegramBot: false,
			telegramBotIsEnabled: true,
			token: undefined,
		});
	});

	it('does not require BOT_TOKEN in Vercel preview deployments', () => {
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		process.env.VERCEL_ENV = 'preview';
		delete process.env.BOT_TOKEN;

		expect(getTelegramBootstrapConfig()).toEqual({
			isPreviewEnv: true,
			shouldStartTelegramBot: false,
			telegramBotIsEnabled: true,
			token: undefined,
		});
	});

	it('does not require BOT_TOKEN in Railway PR environments', () => {
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		process.env.RAILWAY_ENVIRONMENT_NAME = 'cabros-bot-pr-359';
		delete process.env.BOT_TOKEN;

		expect(getTelegramBootstrapConfig()).toEqual({
			isPreviewEnv: true,
			shouldStartTelegramBot: false,
			telegramBotIsEnabled: true,
			token: undefined,
		});
	});

	it('does not start Telegram polling in OpenClaw PM2 PR preview deployments', () => {
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		process.env.IS_PULL_REQUEST = 'true';
		process.env.pm_id = '12';
		process.env.name = 'cabros-bot-pr-1556';
		process.env.pm_cwd = '/home/ubuntu/cabros-bot-prs/pr-1556';
		process.env.BOT_TOKEN = 'test-bot-token';

		expect(getTelegramBootstrapConfig()).toEqual({
			isPreviewEnv: true,
			shouldStartTelegramBot: false,
			telegramBotIsEnabled: true,
			token: 'test-bot-token',
		});
	});

	it('fails fast when Telegram is enabled for runtime use but BOT_TOKEN is missing', () => {
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		delete process.env.RENDER;
		delete process.env.IS_PULL_REQUEST;
		delete process.env.BOT_TOKEN;

		expect(() => getTelegramBootstrapConfig()).toThrow('BOT_TOKEN must be provided!');
	});

	it('returns the token when Telegram startup is enabled', () => {
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		process.env.BOT_TOKEN = 'test-bot-token';
		delete process.env.RENDER;
		delete process.env.IS_PULL_REQUEST;

		expect(getTelegramBootstrapConfig()).toEqual({
			isPreviewEnv: false,
			shouldStartTelegramBot: true,
			telegramBotIsEnabled: true,
			token: 'test-bot-token',
		});
	});
});

describe('sendStartupDeploymentNotification', () => {
	const { sendStartupDeploymentNotification } = require('../../src/lib/telegramBootstrap');
	const originalEnv = process.env;

	beforeEach(() => {
		process.env = { ...originalEnv };
		delete process.env.RENDER;
		delete process.env.VERCEL;
		delete process.env.RAILWAY_ENVIRONMENT_NAME;
		delete process.env.RENDER_GIT_COMMIT;
		delete process.env.RENDER_GIT_REPO_SLUG;
		delete process.env.VERCEL_GIT_COMMIT_SHA;
		delete process.env.VERCEL_GIT_REPO_SLUG;
		delete process.env.VERCEL_GIT_REPO_OWNER;
		delete process.env.VERCEL_GIT_REPO_OWNER_NAME;
		delete process.env.RAILWAY_GIT_COMMIT_SHA;
		delete process.env.RAILWAY_GIT_REPO_NAME;
		delete process.env.RAILWAY_GIT_REPO_OWNER;
		delete process.env.GIT_COMMIT;
		delete process.env.COMMIT_SHA;
		delete process.env.GITHUB_SHA;
		delete process.env.SOURCE_VERSION;
		delete process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
		delete process.env.RELEASE_NOTES_TELEGRAM_NOTIFY;
		if (typeof require('../../src/lib/telegramBootstrap')._resetNotifiedReleaseCommitsForTesting === 'function') {
			require('../../src/lib/telegramBootstrap')._resetNotifiedReleaseCommitsForTesting();
		}
	});

	afterEach(() => {
		process.env = originalEnv;
	});

	it('returns sent: false when TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID is unset or empty', async () => {
		process.env.RENDER = 'true';
		process.env.RENDER_GIT_COMMIT = 'abcdef123456';
		delete process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;

		const mockBot = { telegram: { sendMessage: jest.fn() } };
		const result = await sendStartupDeploymentNotification({ bot: mockBot });

		expect(result).toEqual({ sent: false, reason: 'no_admin_chat_configured' });
		expect(mockBot.telegram.sendMessage).not.toHaveBeenCalled();

		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '   ';
		const resultEmpty = await sendStartupDeploymentNotification({ bot: mockBot });
		expect(resultEmpty).toEqual({ sent: false, reason: 'no_admin_chat_configured' });
		expect(mockBot.telegram.sendMessage).not.toHaveBeenCalled();
	});

	it('returns sent: false when not running in a recognized deployment environment', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '12345678';
		process.env.RENDER_GIT_COMMIT = 'abcdef123456';
		// No RENDER, VERCEL, or RAILWAY_ENVIRONMENT_NAME set

		const mockBot = { telegram: { sendMessage: jest.fn() } };
		const result = await sendStartupDeploymentNotification({ bot: mockBot });

		expect(result).toEqual({ sent: false, reason: 'not_a_deployment_environment' });
		expect(mockBot.telegram.sendMessage).not.toHaveBeenCalled();
	});

	it('returns sent: false when deployment commit is missing', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '12345678';
		process.env.RENDER = 'true';
		// No commit env var set

		const mockBot = { telegram: { sendMessage: jest.fn() } };
		const result = await sendStartupDeploymentNotification({ bot: mockBot });

		expect(result).toEqual({ sent: false, reason: 'not_a_deployment_environment' });
		expect(mockBot.telegram.sendMessage).not.toHaveBeenCalled();
	});

	it('returns sent: false when bot instance is invalid or lacks sendMessage', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '12345678';
		process.env.RENDER = 'true';
		process.env.RENDER_GIT_COMMIT = 'abcdef123456';

		const resultNull = await sendStartupDeploymentNotification({ bot: null });
		expect(resultNull).toEqual({ sent: false, reason: 'bot_not_available' });

		const resultNoSend = await sendStartupDeploymentNotification({ bot: { telegram: {} } });
		expect(resultNoSend).toEqual({ sent: false, reason: 'bot_not_available' });
	});

	it('successfully sends formatted startup deployment notification in Render environment', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
		process.env.RENDER = 'true';
		process.env.RENDER_GIT_COMMIT = 'abcdef1234567890';
		process.env.RENDER_GIT_REPO_SLUG = 'francovp/cabros-bot';

		const mockSendMessage = jest.fn().mockResolvedValue({ message_id: 42 });
		const mockBot = { telegram: { sendMessage: mockSendMessage } };
		const mockLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

		const result = await sendStartupDeploymentNotification({ bot: mockBot, logger: mockLogger });

		expect(result).toEqual({
			sent: true,
			commitHash: 'abcdef',
			gitCommitUrl: 'https://github.com/francovp/cabros-bot/commit/abcdef',
		});
		expect(mockSendMessage).toHaveBeenCalledWith(
			'987654321',
			'*Telegram bot deployed from commit [abcdef](https://github.com/francovp/cabros-bot/commit/abcdef) is running*',
			{ parse_mode: 'MarkdownV2' },
		);
		expect(mockLogger.log).toHaveBeenCalledWith('Telegram admin notifications destination is configured');
		expect(mockLogger.log.mock.calls.flat().join(' ')).not.toContain('987654321');
		expect(mockLogger.log).toHaveBeenCalledWith(
			'Telegram bot deployed from commit https://github.com/francovp/cabros-bot/commit/abcdef is running',
		);
	});

	it('uses callApi with abort signal when available on bot.telegram', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
		process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
		process.env.RAILWAY_GIT_COMMIT_SHA = '1234567890abcdef';
		process.env.RAILWAY_GIT_REPO_OWNER = 'francovp';
		process.env.RAILWAY_GIT_REPO_NAME = 'cabros-bot';

		const mockCallApi = jest.fn().mockResolvedValue({ message_id: 99 });
		const mockBot = { telegram: { sendMessage: jest.fn(), callApi: mockCallApi } };

		const result = await sendStartupDeploymentNotification({ bot: mockBot });

		expect(result.sent).toBe(true);
		expect(mockCallApi).toHaveBeenCalledWith(
			'sendMessage',
			{
				chat_id: '987654321',
				text: '*Telegram bot deployed from commit [123456](https://github.com/francovp/cabros-bot/commit/123456) is running*',
				parse_mode: 'MarkdownV2',
			},
			expect.objectContaining({ signal: expect.any(Object) }),
		);
	});

	it('fails open when Telegram sendMessage rejects with an error (e.g. 400 Bad Request)', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = 'invalid-chat-id';
		process.env.RENDER = 'true';
		process.env.RENDER_GIT_COMMIT = 'abcdef123456';

		const telegramError = new Error('400: Bad Request: chat not found');
		telegramError.response = { error_code: 400, description: 'Bad Request: chat not found' };

		const mockBot = { telegram: { sendMessage: jest.fn().mockRejectedValue(telegramError) } };
		const mockLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
		const mockSentry = { captureExternalFailure: jest.fn() };

		const result = await sendStartupDeploymentNotification({
			bot: mockBot,
			logger: mockLogger,
			sentry: mockSentry,
		});

		expect(result).toEqual({ sent: false, error: '400: Bad Request: chat not found' });
		expect(mockLogger.warn).toHaveBeenCalledWith(
			'[index] Failed to send startup deployment notification:',
			'400: Bad Request: chat not found',
		);
		expect(mockSentry.captureExternalFailure).toHaveBeenCalledWith(
			expect.objectContaining({
				channel: 'telegram',
				external: expect.objectContaining({
					provider: 'telegram-api',
					attemptCount: 1,
					lastErrorMessage: '400: Bad Request: chat not found',
					lastErrorCode: 400,
				}),
			}),
		);
	});

	it('fails open and does not hang when Telegram API times out', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
		process.env.RENDER = 'true';
		process.env.RENDER_GIT_COMMIT = 'abcdef123456';

		// Hangs indefinitely
		const mockBot = {
			telegram: {
				sendMessage: jest.fn().mockImplementation(() => new Promise(() => {})),
			},
		};
		const mockLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
		const mockSentry = { captureExternalFailure: jest.fn() };

		const result = await sendStartupDeploymentNotification({
			bot: mockBot,
			timeoutMs: 50,
			logger: mockLogger,
			sentry: mockSentry,
		});

		expect(result.sent).toBe(false);
		expect(result.error).toContain('timed out after 50ms');
		expect(mockLogger.warn).toHaveBeenCalledWith(
			'[index] Failed to send startup deployment notification:',
			expect.stringContaining('timed out'),
		);
		expect(mockSentry.captureExternalFailure).toHaveBeenCalledWith(
			expect.objectContaining({
				channel: 'telegram',
				external: expect.objectContaining({
					provider: 'telegram-api',
					lastErrorCode: 'TIMEOUT',
				}),
			}),
		);
	});

	it('safely interoperates with real SentryService.captureExternalFailure without throwing', async () => {
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
		process.env.RENDER = 'true';
		process.env.RENDER_GIT_COMMIT = 'abcdef123456';

		const { SentryService } = require('../../src/services/monitoring/SentryService');
		const sentry = new SentryService();
		const captureEventSpy = jest.spyOn(sentry, 'captureEvent').mockReturnValue({ success: true });

		const telegramError = new Error('401: Unauthorized: invalid bot token');
		telegramError.response = { error_code: 401 };

		const mockBot = { telegram: { sendMessage: jest.fn().mockRejectedValue(telegramError) } };
		const mockLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

		const result = await sendStartupDeploymentNotification({
			bot: mockBot,
			logger: mockLogger,
			sentry,
		});

		expect(result.sent).toBe(false);
		expect(captureEventSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				event: expect.objectContaining({
					type: 'external_failure',
					channel: 'telegram',
					external: expect.objectContaining({
						provider: 'telegram-api',
						attemptCount: 1,
						lastErrorMessage: '401: Unauthorized: invalid bot token',
						lastErrorCode: 401,
					}),
				}),
			}),
		);
		captureEventSpy.mockRestore();
	});

	describe('RELEASE_NOTES_TELEGRAM_NOTIFY', () => {
		const { findPotentialInvalidLines } = require('../../src/services/notification/formatters/markdownV2Formatter');

		it('formats one-message MarkdownV2 release notes capped at 5 entries per type and redacts secrets', async () => {
			const {
				sendStartupDeploymentNotification,
				MAX_RELEASE_NOTE_ENTRIES_PER_TYPE,
			} = require('../../src/lib/telegramBootstrap');

			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
			process.env.RENDER = 'true';
			process.env.RENDER_GIT_COMMIT = 'abcdef1234567890';
			process.env.RENDER_GIT_REPO_SLUG = 'francovp/cabros-bot';
			process.env.RELEASE_NOTES_TELEGRAM_NOTIFY = 'true';

			const featEntries = Array.from({ length: 7 }, (_, i) => ({
				type: 'feat',
				scope: 'api',
				summary: i === 0
					? 'add webhook https://hooks.slack.com/services/T00/B00/XXX x-api-key=supersecret123 sk-testsecretvalue1234'
					: `feature_${i + 1} with [brackets] and !`,
				breaking: i === 1,
				pr: 1500 + i,
			}));
			const fixEntries = [
				{ type: 'fix', scope: 'auth', summary: 'fix Bearer mysecrettoken123 leak', breaking: false, pr: 1490 },
			];
			const perfEntries = [
				{ type: 'perf', scope: null, summary: 'reduce latency by 25%', breaking: false, pr: 1489 },
			];

			const mockReleaseNotesService = {
				listEntries: jest.fn().mockReturnValue([...featEntries, ...fixEntries, ...perfEntries]),
			};
			const mockSendMessage = jest.fn().mockResolvedValue({ message_id: 77 });
			const mockBot = { telegram: { sendMessage: mockSendMessage } };

			const result = await sendStartupDeploymentNotification({
				bot: mockBot,
				releaseNotesService: mockReleaseNotesService,
				firestore: null,
			});

			expect(MAX_RELEASE_NOTE_ENTRIES_PER_TYPE).toBe(5);
			expect(result).toEqual({
				sent: true,
				releaseNotesSent: true,
				commitHash: 'abcdef',
				gitCommitUrl: 'https://github.com/francovp/cabros-bot/commit/abcdef',
			});
			expect(mockSendMessage).toHaveBeenCalledTimes(1);
			const [chatId, messageText, options] = mockSendMessage.mock.calls[0];
			expect(chatId).toBe('987654321');
			expect(options).toEqual({ parse_mode: 'MarkdownV2' });
			expect(messageText).toContain('Release');
			expect(messageText).toContain('abcdef');
			expect(messageText).toContain('shipped');
			expect(messageText).toContain('feat:');
			expect(messageText).toContain('fix:');
			expect(messageText).toContain('perf:');
			expect(messageText).toContain('/api/release\\-notes');
			expect(messageText).toContain('and 2 more');
			// Must never leak secrets or webhook URLs
			expect(messageText).not.toContain('hooks.slack.com');
			expect(messageText).not.toContain('supersecret123');
			expect(messageText).not.toContain('sk-testsecretvalue1234');
			expect(messageText).not.toContain('mysecrettoken123');
			// Must be valid MarkdownV2 (excluding the intentional markdown link in header)
			const bodyLines = messageText.split('\n').slice(1).join('\n');
			expect(findPotentialInvalidLines(bodyLines)).toEqual([]);
		});

		it('deduplicates release-note notifications across restarts via Firestore and fails open on errors', async () => {
			const {
				sendStartupDeploymentNotification,
				_resetNotifiedReleaseCommitsForTesting,
			} = require('../../src/lib/telegramBootstrap');

			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
			process.env.RENDER = 'true';
			process.env.RENDER_GIT_COMMIT = 'deadbeef123456';
			process.env.RELEASE_NOTES_TELEGRAM_NOTIFY = 'true';

			const store = new Map();
			const makeDb = () => ({
				collection: () => ({
					doc: (id) => ({
						get: jest.fn(async () => ({
							exists: store.has(id),
							data: () => store.get(id),
						})),
						create: jest.fn(async (data) => {
							if (store.has(id)) {
								const err = new Error('ALREADY_EXISTS');
								err.code = 6;
								throw err;
							}
							store.set(id, data);
						}),
						set: jest.fn(async (data, opts) => {
							const prev = opts && opts.merge ? (store.get(id) || {}) : {};
							store.set(id, { ...prev, ...data });
						}),
						delete: jest.fn(async () => {
							store.delete(id);
						}),
					}),
				}),
			});

			const mockReleaseNotesService = { listEntries: jest.fn().mockReturnValue([]) };
			const mockBot = { telegram: { sendMessage: jest.fn().mockResolvedValue({ message_id: 1 }) } };
			const db = makeDb();

			const first = await sendStartupDeploymentNotification({
				bot: mockBot,
				releaseNotesService: mockReleaseNotesService,
				firestore: db,
				isFirestoreConfiguredFn: () => true,
			});
			expect(first.sent).toBe(true);
			expect(mockBot.telegram.sendMessage).toHaveBeenCalledTimes(1);

			// Simulate process restart (clear in-memory cache) — Firestore doc prevents duplicate send
			_resetNotifiedReleaseCommitsForTesting();
			const second = await sendStartupDeploymentNotification({
				bot: mockBot,
				releaseNotesService: mockReleaseNotesService,
				firestore: db,
				isFirestoreConfiguredFn: () => true,
			});
			expect(second).toEqual(expect.objectContaining({
				sent: false,
				reason: 'already_notified',
			}));
			expect(mockBot.telegram.sendMessage).toHaveBeenCalledTimes(1);

			// Simulate Firestore outage on a fresh commit — fails open and still sends
			_resetNotifiedReleaseCommitsForTesting();
			process.env.RENDER_GIT_COMMIT = 'cafebabe999999';
			const failingDb = {
				collection: () => ({
					doc: () => ({
						get: jest.fn().mockRejectedValue(new Error('firestore unavailable')),
					}),
				}),
			};
			const mockLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
			const third = await sendStartupDeploymentNotification({
				bot: mockBot,
				logger: mockLogger,
				releaseNotesService: mockReleaseNotesService,
				firestore: failingDb,
				isFirestoreConfiguredFn: () => true,
			});
			expect(third.sent).toBe(true);
			expect(mockBot.telegram.sendMessage).toHaveBeenCalledTimes(2);
			expect(mockLogger.warn).toHaveBeenCalled();
		});

		it('retains the claim when Telegram delivery times out ambiguously', async () => {
			const { sendStartupDeploymentNotification } = require('../../src/lib/telegramBootstrap');
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
			process.env.RENDER = 'true';
			process.env.RENDER_GIT_COMMIT = 'abcdef123456';
			const deleteSpy = jest.fn().mockResolvedValue(undefined);
			const db = { collection: () => ({ doc: () => ({
				get: jest.fn().mockResolvedValue({ exists: false }),
				create: jest.fn().mockResolvedValue(undefined),
				delete: deleteSpy,
			}) }) };
			const bot = { telegram: { sendMessage: jest.fn(() => new Promise((resolve) => setTimeout(resolve, 40))) } };
			const result = await sendStartupDeploymentNotification({ bot, firestore: db, releaseNotesNotify: true,
				timeoutMs: 5, releaseNotesService: { listEntries: () => [] }, sentry: null,
				logger: { log: jest.fn(), warn: jest.fn() } });
			expect(result.sent).toBe(false);
			expect(deleteSpy).not.toHaveBeenCalled();
		});

		it('retains the claim after an ambiguous Telegram transport failure', async () => {
			const { sendStartupDeploymentNotification } = require('../../src/lib/telegramBootstrap');
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
			process.env.RENDER = 'true';
			process.env.RENDER_GIT_COMMIT = 'abcded123456';
			const deleteSpy = jest.fn().mockResolvedValue(undefined);
			const db = { collection: () => ({ doc: () => ({
				get: jest.fn().mockResolvedValue({ exists: false }),
				create: jest.fn().mockResolvedValue(undefined),
				delete: deleteSpy,
			}) }) };
			const bot = { telegram: { sendMessage: jest.fn().mockRejectedValue(new Error('connection reset')) } };
			const result = await sendStartupDeploymentNotification({ bot, firestore: db, releaseNotesNotify: true,
				releaseNotesService: { listEntries: () => [] }, sentry: null,
				logger: { log: jest.fn(), warn: jest.fn() } });
			expect(result.sent).toBe(false);
			expect(deleteSpy).not.toHaveBeenCalled();
		});

		it('releases pending Firestore claim after a definitive Telegram rejection', async () => {
			const { sendStartupDeploymentNotification } = require('../../src/lib/telegramBootstrap');

			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
			process.env.RENDER = 'true';
			process.env.RENDER_GIT_COMMIT = 'feedface123456';
			process.env.RELEASE_NOTES_TELEGRAM_NOTIFY = 'true';

			const deleteSpy = jest.fn().mockResolvedValue(undefined);
			const db = {
				collection: () => ({
					doc: () => ({
						get: jest.fn().mockResolvedValue({ exists: false }),
						create: jest.fn().mockResolvedValue(undefined),
						set: jest.fn().mockResolvedValue(undefined),
						delete: deleteSpy,
					}),
				}),
			};
			const rejection = Object.assign(new Error('bad request'), { response: { error_code: 400 } });
			const mockBot = { telegram: { sendMessage: jest.fn().mockRejectedValue(rejection) } };

			const res = await sendStartupDeploymentNotification({
				bot: mockBot,
				releaseNotesService: { listEntries: jest.fn().mockReturnValue([]) },
				firestore: db,
				isFirestoreConfiguredFn: () => true,
				sentry: null,
				logger: { log: jest.fn(), warn: jest.fn() },
			});
			expect(res.sent).toBe(false);
			expect(deleteSpy).toHaveBeenCalledTimes(1);
		});

		it('truncates long release notes without orphan section headers and keeps length bounded', () => {
			const { buildReleaseNoteTelegramMessage } = require('../../src/lib/telegramBootstrap');
			const longSummary = 'A'.repeat(700);
			const entries = [
				...Array.from({ length: 5 }, (_, idx) => ({ type: 'feat', scope: 'api', summary: `Feat ${idx} ${longSummary}`, pr: 100 + idx })),
				...Array.from({ length: 5 }, (_, idx) => ({ type: 'fix', scope: 'bot', summary: `Fix ${idx} ${longSummary}`, pr: 200 + idx })),
			];
			const msg = buildReleaseNoteTelegramMessage({
				commitHash: 'abc1234',
				gitCommitUrl: 'https://github.com/francovp/cabros-bot/commit/abc1234',
				entries,
			});
			expect(msg.length).toBeLessThanOrEqual(3800);
			expect(msg.endsWith('More: /api/release\\-notes')).toBe(true);
			expect(msg).not.toMatch(/\*fix:\*\nMore:/);
		});

		it('uses Firestore runTransaction for release-note deduplication when available', async () => {
			const { sendStartupDeploymentNotification } = require('../../src/lib/telegramBootstrap');
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
			process.env.RENDER = 'true';
			process.env.RENDER_GIT_COMMIT = 'tx1234567890';
			process.env.RELEASE_NOTES_TELEGRAM_NOTIFY = 'true';

			const stored = new Map();
			const db = {
				collection: () => ({
					doc: (id) => ({
						id,
						set: jest.fn(async (data) => {
							stored.set(id, { ...(stored.get(id) || {}), ...data });
						}),
					}),
				}),
				runTransaction: jest.fn(async (fn) => fn({
					get: async (ref) => ({
						exists: stored.has(ref.id),
						data: () => stored.get(ref.id),
					}),
					set: (ref, data) => {
						stored.set(ref.id, { ...(stored.get(ref.id) || {}), ...data });
					},
				})),
			};
			const bot = { telegram: { sendMessage: jest.fn().mockResolvedValue({}) } };
			const first = await sendStartupDeploymentNotification({
				bot,
				firestore: db,
				isFirestoreConfiguredFn: () => true,
				releaseNotesService: { listEntries: () => [] },
				sentry: null,
				logger: { log: jest.fn(), warn: jest.fn() },
			});
			expect(first.sent).toBe(true);
			expect(db.runTransaction).toHaveBeenCalledTimes(1);
			expect(stored.get('tx1234567890')?.status).toBe('sent');
		});

		it('keeps ambiguous or pending delivery claims blocking even after more than 5 minutes', async () => {
			const {
				sendStartupDeploymentNotification,
				_resetNotifiedReleaseCommitsForTesting,
			} = require('../../src/lib/telegramBootstrap');
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '987654321';
			process.env.RENDER = 'true';
			process.env.RENDER_GIT_COMMIT = 'ambiguous123456';
			process.env.RELEASE_NOTES_TELEGRAM_NOTIFY = 'true';

			const staleCreatedAt = new Date(Date.now() - (15 * 60 * 1000)).toISOString();
			const store = new Map([
				['ambiguous123456', { commitSha: 'ambiguous123456', commitHash: 'ambig12', status: 'pending', createdAt: staleCreatedAt }],
			]);
			const db = {
				collection: () => ({
					doc: (id) => ({
						id,
						get: jest.fn(async () => ({ exists: store.has(id), data: () => store.get(id) })),
						set: jest.fn(async (data) => { store.set(id, data); }),
					}),
				}),
			};
			const bot = { telegram: { sendMessage: jest.fn().mockResolvedValue({}) } };
			_resetNotifiedReleaseCommitsForTesting();
			const res = await sendStartupDeploymentNotification({
				bot,
				firestore: db,
				isFirestoreConfiguredFn: () => true,
				releaseNotesService: { listEntries: () => [] },
				sentry: null,
				logger: { log: jest.fn(), warn: jest.fn() },
			});
			expect(res).toEqual(expect.objectContaining({ sent: false, reason: 'already_notified' }));
			expect(bot.telegram.sendMessage).not.toHaveBeenCalled();
		});
	});
});
