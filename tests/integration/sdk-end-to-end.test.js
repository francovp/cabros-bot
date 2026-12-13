'use strict';

const http = require('http');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const {
	initializeNotificationServices,
	resetNotificationManagerForTesting,
} = require('../../src/controllers/webhooks/handlers/alert/alert');
const { idempotencyService } = require('../../src/services/storage/IdempotencyService');
const alertStorageService = require('../../src/services/storage/AlertStorageService');
const { jobService } = require('../../src/services/jobs/JobService');
const { build: buildSdk } = require('../../packages/cabros-bot-sdk/scripts/build');

buildSdk();
const { CabrosBotClient, CabrosBotError } = require('../../packages/cabros-bot-sdk/dist');

jest.mock('../../src/services/storage/AlertStorageService', () => {
	const actual = jest.requireActual('../../src/services/storage/AlertStorageService');
	return {
		...actual,
		isEnabled: jest.fn(() => true),
		storeAlert: jest.fn().mockResolvedValue('alert-e2e-1'),
		listAlerts: jest.fn().mockResolvedValue({
			alerts: [
				{
					id: 'alert-e2e-1',
					text: 'BINANCE:BTCUSDT broke resistance',
					source: 'webhook',
					enriched: false,
				},
			],
			nextCursor: null,
			hasMore: false,
			count: 1,
		}),
		getAlertById: jest.fn().mockResolvedValue({
			id: 'alert-e2e-1',
			text: 'BINANCE:BTCUSDT broke resistance',
			source: 'webhook',
			enriched: false,
			channels: ['telegram'],
			createdAt: '2026-12-09T00:00:00.000Z',
		}),
		getReplayAttemptByIdempotencyKey: jest.fn().mockResolvedValue(null),
		saveReplayAttempt: jest.fn().mockResolvedValue('replay-1'),
		summarizeAlerts: jest.fn().mockResolvedValue({
			total: 1,
			byChannel: { telegram: 1 },
		}),
	};
});

describe('cabros-bot-sdk End-to-End Integration', () => {
	let savedEnv;
	let server;
	let baseUrl;
	let mockBot;

	beforeAll(async () => {
		savedEnv = global.saveEnv();
		Object.assign(process.env, {
			NODE_ENV: 'test',
			WEBHOOK_API_KEY: 'sdk-e2e-secret-key',
			ENABLE_TELEGRAM_BOT: 'true',
			ENABLE_WHATSAPP_ALERTS: 'false',
			ENABLE_GEMINI_GROUNDING: 'false',
			ENABLE_TRADINGVIEW_MCP: 'false',
			ENABLE_TRADINGVIEW_JOBS: 'true',
			ENABLE_ALERT_STORAGE: 'true',
			BOT_TOKEN: 'test-bot-token',
			TELEGRAM_CHAT_ID: '123456789',
			ENABLE_REQUEST_VALIDATION: 'false',
		});

		resetNotificationManagerForTesting();
		mockBot = {
			telegram: {
				sendMessage: jest.fn().mockResolvedValue({ message_id: 'e2e-msg-1' }),
				getMe: jest.fn().mockResolvedValue({ id: 123456789, username: 'TestBot' }),
			},
		};
		await initializeNotificationServices(mockBot);
		app.use('/api', getRoutes(mockBot));

		await new Promise((resolve) => {
			server = http.createServer(app);
			server.listen(0, '127.0.0.1', () => {
				const addr = server.address();
				baseUrl = `http://127.0.0.1:${addr.port}`;
				resolve();
			});
		});
	});

	afterAll(async () => {
		if (jobService && typeof jobService.stopCleanup === 'function') {
			jobService.stopCleanup();
		}
		if (server) {
			await new Promise((resolve) => server.close(resolve));
		}
		global.restoreEnv(savedEnv);
	});

	beforeEach(() => {
		jest.clearAllMocks();
		if (idempotencyService && typeof idempotencyService.clearMemoryCache === 'function') {
			idempotencyService.clearMemoryCache();
		}
	});

	test('drives getStatus, sendAlert (with idempotency replay), listAlerts, replayAlert, createJob, and getJob', async () => {
		const client = new CabrosBotClient({
			baseUrl,
			apiKey: 'sdk-e2e-secret-key',
			timeoutMs: 10000,
		});

		// 1. getStatus
		const statusRes = await client.getStatus();
		expect(statusRes.status).toBe(200);
		expect(statusRes.idempotencyReplay).toBe(false);
		expect(statusRes.data).toHaveProperty('service');

		// 2. sendAlert + idempotency replay
		const idemKey = `sdk-e2e-alert-${Date.now()}`;
		const firstAlert = await client.sendAlert(
			{ text: 'BINANCE:BTCUSDT breakout', channels: ['telegram'] },
			{ idempotencyKey: idemKey, dryRun: true },
		);
		expect(firstAlert.status).toBe(200);
		expect(firstAlert.idempotencyReplay).toBe(false);

		const replayedAlert = await client.sendAlert(
			{ text: 'BINANCE:BTCUSDT breakout', channels: ['telegram'] },
			{ idempotencyKey: idemKey, dryRun: true },
		);
		expect(replayedAlert.status).toBe(200);
		expect(replayedAlert.idempotencyReplay).toBe(true);

		// 3. listAlerts (with cursor -> before translation) and summarizeAlerts (with breakdown)
		const alertsRes = await client.listAlerts({ limit: 5, cursor: '2026-12-09T00:00:00.000Z' });
		expect(alertsRes.status).toBe(200);
		expect(alertStorageService.listAlerts).toHaveBeenCalledWith(
			expect.objectContaining({ limit: 5, before: '2026-12-09T00:00:00.000Z' }),
		);
		expect(Array.isArray(alertsRes.data.alerts)).toBe(true);
		expect(alertsRes.data.alerts[0].id).toBe('alert-e2e-1');

		const summaryRes = await client.summarizeAlerts({ breakdown: 'symbol' });
		expect(summaryRes.status).toBe(200);
		await expect(client.summarizeAlerts({ breakdown: 'invalid-breakdown' })).rejects.toMatchObject({
			name: 'CabrosBotError',
			status: 400,
			code: 'INVALID_REQUEST',
		});

		// 4. replayAlert (dryRun)
		const replayRes = await client.replayAlert(
			'alert-e2e-1',
			{ channels: ['telegram'], dryRun: true },
			{ idempotencyKey: `sdk-e2e-replay-${Date.now()}` },
		);
		expect(replayRes.status).toBe(200);
		expect(replayRes.idempotencyReplay).toBe(false);
		expect(replayRes.data).toHaveProperty('dryRun', true);

		// 5. createJob + getJob
		jest.spyOn(jobService, 'createJob').mockResolvedValue({
			id: 'job-e2e-1',
			type: 'expanded-analysis',
			status: 'pending',
		});
		jest.spyOn(jobService, 'getJob').mockResolvedValue({
			id: 'job-e2e-1',
			type: 'expanded-analysis',
			status: 'completed',
			result: { ok: true },
		});

		const createJobRes = await client.createJob('expanded-analysis', {
			symbols: ['BINANCE:BTCUSDT'],
			timeframe: '1D',
		});
		expect([200, 201, 202]).toContain(createJobRes.status);
		expect(createJobRes.data.jobId || createJobRes.data.id).toBe('job-e2e-1');

		const getJobRes = await client.getJob('job-e2e-1');
		expect(getJobRes.status).toBe(200);
		expect(getJobRes.data.status).toBe('completed');
	});

	test('rejects invalid API key with typed CabrosBotError (403)', async () => {
		const badClient = new CabrosBotClient({
			baseUrl,
			apiKey: 'wrong-api-key',
			timeoutMs: 5000,
		});

		let caught;
		try {
			await badClient.listAlerts();
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(CabrosBotError);
		expect(caught.status).toBe(403);
		expect(JSON.stringify(caught)).not.toContain('wrong-api-key');
	});
});
