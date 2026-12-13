const request = require('supertest');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const { initializeNotificationServices, resetNotificationManagerForTesting } = require('../../src/controllers/webhooks/handlers/alert/alert');
const { getCacheInstance } = require('../../src/controllers/webhooks/handlers/newsMonitor/cache');
const narrativeClustering = require('../../src/services/newsMonitor/narrativeClustering');
const alertStorageService = require('../../src/services/storage/AlertStorageService');

jest.mock('../../src/services/grounding/gemini');
jest.mock('../../src/services/grounding/genaiClient');

describe('News Monitor - Pre-Dispatch Narrative Clustering Integration', () => {
	let savedEnv;
	let originalFetch;
	let mockTelegramSendMessage;
	let mockBot;

	beforeEach(async () => {
		savedEnv = saveEnv();
		originalFetch = global.fetch;
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-key',
			ENABLE_NEWS_MONITOR: 'true',
			NODE_ENV: 'test',
			ENABLE_TELEGRAM_BOT: 'true',
			ENABLE_WHATSAPP_ALERTS: 'true',
			BOT_TOKEN: 'test-token',
			TELEGRAM_CHAT_ID: '123456789',
			WHATSAPP_API_URL: 'https://api.greenapi.com/waInstance123/',
			WHATSAPP_API_KEY: 'test-whatsapp-key',
			WHATSAPP_CHAT_ID: '120363000000000000@g.us',
			RENDER: '',
			IS_PULL_REQUEST: '',
			GEMINI_API_KEY: 'test-key',
			ENABLE_BINANCE_PRICE_CHECK: 'false',
			ENABLE_LLM_ALERT_ENRICHMENT: 'false',
			ENABLE_NEWS_NARRATIVE_CLUSTERING: 'true',
			NEWS_NARRATIVE_CLUSTER_WINDOW_MS: '600000',
		});

		jest.clearAllMocks();
		resetNotificationManagerForTesting();
		getCacheInstance().clear();

		const gemini = require('../../src/services/grounding/gemini');
		gemini.analyzeNewsForSymbol.mockImplementation(async (symbol) => {
			if (symbol === 'BNBUSDT') {
				return {
					event_category: 'regulatory',
					event_significance: 0.9,
					sentiment_score: -0.45,
					headline: 'SEC sues BNB exchange for fraud',
					description: 'SEC enforcement action filed.',
					confidence: 0.9,
					sources: ['https://example.com/sec-bnb'],
				};
			}
			if (symbol === 'BUSDUSDT') {
				return {
					event_category: 'regulatory',
					event_significance: 0.85,
					sentiment_score: -0.35,
					headline: 'SEC sues BNB exchange for fraud today',
					description: 'SEC enforcement action impacts stablecoin.',
					confidence: 0.84,
					sources: ['https://example.com/sec-busd'],
				};
			}
			return {
				event_category: 'price_surge',
				event_significance: 0.8,
				sentiment_score: 0.7,
				headline: `${symbol} breaks resistance`,
				confidence: 0.82,
				sources: ['https://example.com/other'],
			};
		});

		global.fetch = jest.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ success: true, idMessage: 'mock-wa-msg' }),
		});

		mockTelegramSendMessage = jest.fn().mockResolvedValue({ message_id: 'test-message-id' });
		mockBot = {
			telegram: {
				sendMessage: mockTelegramSendMessage,
				getMe: jest.fn().mockResolvedValue({ id: 123456789, username: 'TestBot' }),
			},
		};

		await initializeNotificationServices(mockBot);
		global.fetch.mockClear();
		app.use('/api', getRoutes(mockBot));
	});

	afterEach(() => {
		global.fetch = originalFetch;
		restoreEnv(savedEnv);
		if (app._router.stack.length > 0) {
			app._router.stack.pop();
		}
	});

	it('consolidates multi-symbol same-story alerts into a single dispatch before sending and caches all members', async () => {
		const res = await request(app)
			.post('/api/news-monitor')
			.set('x-api-key', 'test-key')
			.send({ crypto: ['BNBUSDT', 'BUSDUSDT'], channels: ['telegram', 'whatsapp'] })
			.expect(200);

		// Only 1 consolidated story message per channel (not 2 separate dispatches).
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		const whatsappSendCalls = global.fetch.mock.calls.filter(
			([url, opts]) => String(url).includes('waInstance123') && opts?.method === 'POST',
		);
		expect(whatsappSendCalls).toHaveLength(1);

		const sentTelegramText = mockTelegramSendMessage.mock.calls[0][1];
		expect(sentTelegramText).toContain('Story:');
		expect(sentTelegramText).toContain('BNBUSDT');
		expect(sentTelegramText).toContain('BUSDUSDT');
		expect(sentTelegramText).not.toContain('View individual alerts');

		expect(res.body.summary).toEqual(expect.objectContaining({
			total: 2,
			analyzed: 2,
			alerts_sent: 1,
			narrativeClustered: 1,
		}));
		expect(res.body.deliveredChannels).toEqual(['telegram', 'whatsapp']);

		const bnbResult = res.body.results.find((r) => r.symbol === 'BNBUSDT');
		const busdResult = res.body.results.find((r) => r.symbol === 'BUSDUSDT');
		expect(bnbResult.alert.enriched.narrativeCluster).toEqual(expect.objectContaining({
			headline: 'SEC sues BNB exchange for fraud',
			articleCount: 2,
			primarySymbols: ['BNBUSDT', 'BUSDUSDT'],
		}));
		expect(busdResult.alert.enriched.narrativeCluster.id).toBe(bnbResult.alert.enriched.narrativeCluster.id);
		expect(bnbResult._collapsedIntoCluster).toBeUndefined();
		expect(busdResult._collapsedIntoCluster).toBeUndefined();

		// Follow-up request for collapsed symbol hits per-symbol cache without re-notifying.
		const cachedRes = await request(app)
			.post('/api/news-monitor')
			.set('x-api-key', 'test-key')
			.send({ crypto: ['BUSDUSDT'], channels: ['telegram', 'whatsapp'] })
			.expect(200);

		expect(cachedRes.body.results[0].status).toBe('cached');
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
	});

	it('passes singletons through normal delivery with narrativeCluster.articleCount = 1', async () => {
		const res = await request(app)
			.post('/api/news-monitor')
			.set('x-api-key', 'test-key')
			.send({ crypto: ['BNBUSDT'], channels: ['telegram'] })
			.expect(200);

		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(mockTelegramSendMessage.mock.calls[0][1]).not.toContain('Story:');
		expect(res.body.summary.alerts_sent).toBe(1);
		expect(res.body.summary.narrativeClustered).toBe(0);
		expect(res.body.results[0].alert.enriched.narrativeCluster).toEqual(expect.objectContaining({
			articleCount: 1,
			primarySymbols: ['BNBUSDT'],
		}));
	});

	it('preserves per-symbol delivery and omits narrativeCluster when disabled', async () => {
		process.env.ENABLE_NEWS_NARRATIVE_CLUSTERING = 'false';

		const res = await request(app)
			.post('/api/news-monitor')
			.set('x-api-key', 'test-key')
			.send({ crypto: ['BNBUSDT', 'BUSDUSDT'], channels: ['telegram'] })
			.expect(200);

		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(2);
		expect(res.body.summary.alerts_sent).toBe(2);
		expect(res.body.summary.narrativeClustered).toBe(0);
		expect(res.body.results[0].alert.enriched.narrativeCluster).toBeUndefined();
		expect(res.body.results[1].alert.enriched.narrativeCluster).toBeUndefined();
	});

	it('fails open to per-symbol delivery when clustering throws', async () => {
		const original = narrativeClustering.__setExtractEntitiesForTest(() => {
			throw new Error('clustering failure');
		});
		try {
			const res = await request(app)
				.post('/api/news-monitor')
				.set('x-api-key', 'test-key')
				.send({ crypto: ['BNBUSDT', 'BUSDUSDT'], channels: ['telegram'] })
				.expect(200);

			expect(mockTelegramSendMessage).toHaveBeenCalledTimes(2);
			expect(res.body.summary.alerts_sent).toBe(2);
			expect(res.body.summary.narrativeClustered).toBe(0);
		} finally {
			narrativeClustering.__setExtractEntitiesForTest(original);
		}
	});

	it('consolidates dryRun batches without sending notifications and collapses duplicate symbols', async () => {
		const res = await request(app)
			.post('/api/news-monitor?dryRun=true')
			.set('x-api-key', 'test-key')
			.send({ crypto: ['BNBUSDT', 'BNBUSDT'], channels: ['telegram'] })
			.expect(200);

		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
		expect(res.body.dryRun).toBe(true);
		expect(res.body.summary).toEqual(expect.objectContaining({
			total: 2,
			analyzed: 2,
			alerts_sent: 1,
			narrativeClustered: 1,
		}));
	});

	it('counts a consolidated cluster as 1 delivery unit against NEWS_MAX_ALERTS_PER_BATCH', async () => {
		process.env.NEWS_MAX_ALERTS_PER_BATCH = '1';

		const res = await request(app)
			.post('/api/news-monitor')
			.set('x-api-key', 'test-key')
			.send({ crypto: ['BNBUSDT', 'BUSDUSDT', 'ETHUSDT'], channels: ['telegram'] })
			.expect(200);

		// BNBUSDT + BUSDUSDT cluster (confidence 0.90) consumes the 1-alert cap; ETHUSDT (0.82) is throttled.
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(res.body.summary).toEqual(expect.objectContaining({
			total: 3,
			analyzed: 2,
			throttled: 1,
			alerts_sent: 1,
			narrativeClustered: 1,
		}));
		const ethResult = res.body.results.find((r) => r.symbol === 'ETHUSDT');
		expect(ethResult.status).toBe('throttled');
	});

	it('falls back to singleton delivery when only one cluster member wins cache claim', async () => {
		// Pre-populate cache for BUSDUSDT so only BNBUSDT wins claim.
		await getCacheInstance().set('BUSDUSDT', 'regulatory', {
			alert: { symbol: 'BUSDUSDT', eventCategory: 'regulatory', headline: 'SEC sues BNB exchange for fraud today', confidence: 0.84 },
			analysisResult: { symbol: 'BUSDUSDT', status: 'analyzed', cached: false },
			deliveryResults: [{ channel: 'telegram', success: true }],
		});

		const res = await request(app)
			.post('/api/news-monitor')
			.set('x-api-key', 'test-key')
			.send({ crypto: ['BNBUSDT', 'BUSDUSDT'], channels: ['telegram'] })
			.expect(200);

		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(mockTelegramSendMessage.mock.calls[0][1]).not.toContain('Story:');
		const bnbResult = res.body.results.find((r) => r.symbol === 'BNBUSDT');
		expect(bnbResult.alert.enriched.narrativeCluster.articleCount).toBe(1);
	});

	it('persists token usage for collapsed cluster members while still sending only one notification', async () => {
		const gemini = require('../../src/services/grounding/gemini');
		const baseImpl = gemini.analyzeNewsForSymbol.getMockImplementation();
		gemini.analyzeNewsForSymbol.mockImplementation(async (symbol, _context, opts = {}) => {
			if (opts && opts.tokenUsage && typeof opts.tokenUsage.addUsage === 'function') {
				opts.tokenUsage.addUsage({ inputTokens: 60, outputTokens: 40 });
			}
			return baseImpl(symbol, _context, opts);
		});

		const isEnabledSpy = jest.spyOn(alertStorageService, 'isEnabled').mockReturnValue(true);
		const saveAlertSpy = jest.spyOn(alertStorageService, 'saveAlert').mockResolvedValue('saved-doc-id');
		try {
			const res = await request(app)
				.post('/api/news-monitor')
				.set('x-api-key', 'test-key')
				.send({ crypto: ['BNBUSDT', 'BUSDUSDT'], channels: ['telegram'] })
				.expect(200);

			expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
			expect(res.body.summary.alerts_sent).toBe(1);
			expect(res.body.summary.narrativeClustered).toBe(1);
			expect(res.body.results.every((r) => r._clusterDeliveryResults === undefined)).toBe(true);

			// Allow post-response fire-and-forget persistence loop to flush.
			await new Promise((resolve) => setTimeout(resolve, 25));

			expect(saveAlertSpy).toHaveBeenCalledTimes(2);
			const savedSymbols = saveAlertSpy.mock.calls.map(([payload]) => payload.symbol).sort();
			expect(savedSymbols).toEqual(['BNBUSDT', 'BUSDUSDT']);
			const totalPersistedTokens = saveAlertSpy.mock.calls.reduce(
				(sum, [payload]) => sum + (payload.tokenUsage?.totalTokens || 0),
				0,
			);
			expect(totalPersistedTokens).toBe(200);
		} finally {
			isEnabledSpy.mockRestore();
			saveAlertSpy.mockRestore();
		}
	});

	it('bypasses narrative clustering when per-symbol symbolRoutes is provided and honors volume cap', async () => {
		process.env.NEWS_MAX_ALERTS_PER_BATCH = '1';

		const res = await request(app)
			.post('/api/news-monitor')
			.set('x-api-key', 'test-key')
			.send({
				crypto: ['BNBUSDT', 'BUSDUSDT'],
				symbolRoutes: {
					BNBUSDT: { channels: ['telegram'] },
					BUSDUSDT: { channels: ['telegram'] },
				},
			})
			.expect(200);

		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(mockTelegramSendMessage.mock.calls[0][1]).not.toContain('Story:');
		expect(res.body.summary).toEqual(expect.objectContaining({
			total: 2,
			analyzed: 1,
			throttled: 1,
			alerts_sent: 1,
			narrativeClustered: 0,
		}));
		const analyzedResult = res.body.results.find((r) => r.status === 'analyzed');
		expect(analyzedResult.alert.enriched.narrativeCluster).toBeUndefined();
	});
});
