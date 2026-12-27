/* global jest, describe, it, beforeEach, afterEach, expect */

jest.mock('../../src/services/trading/BinanceOrderService', () => ({
	binanceOrderService: { placeOrder: (...args) => mockPlaceOrder(...args),
		getAveragePrice: (...args) => mockGetAveragePrice(...args) },
	getConfig: () => mockBinanceConfig,
}));

const mockPlaceOrder = jest.fn();
const mockGetAveragePrice = jest.fn();
const mockReserveAutoTrade = jest.fn();
const mockFinishAutoTrade = jest.fn();
jest.mock('../../src/services/trading/AutoTradeReservationService', () => ({
	reserveAutoTrade: (...args) => mockReserveAutoTrade(...args),
	finishAutoTrade: (...args) => mockFinishAutoTrade(...args),
}));
const mockBinanceConfig = {
	enabled: true,
	configured: true,
	environment: 'testnet',
	allowedSymbols: ['BTCUSDT'],
	maxNotional: 1000,
};

// The alert handler imports './grounding' from inside its own directory, so the
// mock must be registered under that exact specifier for the handler's local
// binding to be replaced.
jest.mock('../../src/controllers/webhooks/handlers/alert/grounding', () => ({
	enrichAlert: jest.fn(),
}));

const request = require('supertest');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const { initializeNotificationServices, resetNotificationManagerForTesting } = require('../../src/controllers/webhooks/handlers/alert/alert');
const { enrichAlert } = require('../../src/controllers/webhooks/handlers/alert/grounding');
const { waitForBackgroundTasks } = require('../../src/lib/backgroundTaskTracker');

function saveEnv() {
	return { ...process.env };
}

function restoreEnv(saved) {
	for (const key of Object.keys(process.env)) {
		if (!(key in saved)) delete process.env[key];
	}
	Object.assign(process.env, saved);
}

const BULLISH_ENRICHMENT = {
	original_text: 'BINANCE:BTCUSDT(1h) COMPRA',
	sentiment: 'BULLISH',
	sentiment_score: 0.8,
	current_price: 50000,
	sources: [],
	truncated: false,
};

describe('Alert auto-trade endpoint wiring', () => {
	let savedEnv;
	let mockTelegramSendMessage;
	let mockBot;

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
			// Auto-trade stays opt-in and dry-run by default in these tests.
			ENABLE_AUTO_TRADE: 'false',
			AUTO_TRADE_DRY_RUN: 'true',
			AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT: 'false',
		});

		// resetAllMocks would also drop the Binance client mock; clear the
		// enrichment mock's recorded *and* resolved values so a prior test's
		// override cannot leak into the next one.
		jest.clearAllMocks();
		enrichAlert.mockReset();
		mockPlaceOrder.mockReset();
		mockGetAveragePrice.mockReset().mockResolvedValue({ price: '50000' });
		mockReserveAutoTrade.mockReset();
		mockFinishAutoTrade.mockReset();
		mockReserveAutoTrade.mockResolvedValue({ state: 'reserved' });
		mockFinishAutoTrade.mockResolvedValue(true);
		mockBinanceConfig.enabled = true;
		mockBinanceConfig.configured = true;
		mockBinanceConfig.allowedSymbols = ['BTCUSDT'];
		mockBinanceConfig.maxNotional = 1000;
		mockPlaceOrder.mockResolvedValue({
			success: true,
			dryRun: true,
			environment: 'testnet',
			order: { orderId: 4242, symbol: 'BTCUSDT', side: 'BUY' },
		});

		enrichAlert.mockResolvedValue({ ...BULLISH_ENRICHMENT });
		require('../../src/services/trading/AlertSignalRouter').__resetForTesting();

		mockTelegramSendMessage = jest.fn().mockResolvedValue({ message_id: 'test-msg-id' });
		mockBot = {
			telegram: {
				sendMessage: mockTelegramSendMessage,
				getMe: jest.fn().mockResolvedValue({ id: 123456789, username: 'TestBot' }),
			},
		};

		resetNotificationManagerForTesting();
		await initializeNotificationServices(mockBot);
		app.use('/api', getRoutes(mockBot));
	});

	afterEach(() => {
		restoreEnv(savedEnv);
		if (app._router && app._router.stack && app._router.stack.length > 0) {
			app._router.stack.pop();
		}
	});

	it('does not execute an order when ENABLE_AUTO_TRADE is false', async () => {
		const response = await request(app)
			.post('/api/webhook/alert?autoTrade=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.autoTrade).toBeUndefined();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('does not execute an order when the request does not opt in', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';

		const response = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.autoTrade).toBeUndefined();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('executes a dry-run order when the request opts in and the flag is enabled', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';

		const response = await request(app)
			.post('/api/webhook/alert?autoTrade=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.autoTrade).toMatchObject({
			requested: true,
			executed: true,
			symbol: 'BTCUSDT',
			dryRun: true,
			orderId: 4242,
		});
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
		const [orderBody] = mockPlaceOrder.mock.calls[0];
		expect(orderBody).toMatchObject({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', dryRun: true });
	});

	it.each([{ dryRun: false, timeframe: '1D' }, { dryRun: true, timeframe: '1W' }])
	('uses a persisted opted-in occurrence for dryRun=$dryRun', async ({ dryRun, timeframe }) => {
		Object.assign(process.env, {
			ENABLE_AUTO_TRADE: 'true', ENABLE_AUTO_TRADE_POLICY_GATE: 'true', AUTO_TRADE_DRY_RUN: String(dryRun),
			ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION: 'true', ENABLE_WATCHLIST_FEED: 'true',
			AUTO_TRADE_POLICY_JSON: JSON.stringify({ version: 'v1', sources: ['webhook'], strategies: ['breakout'],
				symbols: ['BTCUSDT'], sides: ['BUY'], maxNotional: 100, maxAgeMs: 60000, maxPriceDriftPct: 2 }),
		});
		enrichAlert.mockResolvedValue({ ...BULLISH_ENRICHMENT, setup_type: 'breakout' });
		mockPlaceOrder.mockResolvedValue({ success: true, dryRun: false, order: { orderId: 777 } });
		const collections = new Map();
		const mapFor = (name) => {
			if (!collections.has(name)) collections.set(name, new Map());
			return collections.get(name);
		};
		const doc = (name, id) => ({ name, id, get: async () => ({
			exists: mapFor(name).has(id), data: () => mapFor(name).get(id),
		}) });
		const emptyQuery = { where: () => emptyQuery, orderBy: () => emptyQuery,
			limit: () => emptyQuery, get: async () => ({ docs: [] }), query: true };
		const db = {
			collection: (name) => ({ doc: (id) => doc(name, id), where: () => emptyQuery }),
			runTransaction: async (callback) => callback({
				get: async (ref) => (ref.query ? ref.get() : ref.get()),
				set: (ref, data) => mapFor(ref.name).set(ref.id, data),
			}),
		};
		const storage = require('../../src/services/storage/AlertStorageService');
		const { tradingControlService: control } = require('../../src/services/trading/TradingControlService');
		const firestore = jest.spyOn(storage, 'getFirestore').mockReturnValue(db);
		const pause = jest.spyOn(control, 'getPauseState').mockResolvedValue({ paused: false, unavailable: false });
		try {
			const response = await request(app).post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: `BINANCE:BTCUSDT(${timeframe}) COMPRA`, autoTrade: true, signalId: 'persisted-e2e' }).expect(200);
			expect(response.body.autoTrade).toMatchObject({ reason: dryRun ? 'SIMULATION_ONLY' : 'ORDER_PENDING' });
			if (dryRun) expect(response.body.autoTrade.simulated).toMatchObject({ verdict: 'would-submit', approved: false });
			await waitForBackgroundTasks();
			expect(mapFor('watchlistSignals').get('persisted-e2e')).toMatchObject({
				status: 'active', executionEvidence: { executionOptIn: true, provenance: 'original-webhook' },
			});
			expect(mockReserveAutoTrade).toHaveBeenCalledTimes(dryRun ? 0 : 1);
			expect(mockPlaceOrder).toHaveBeenCalledTimes(dryRun ? 0 : 1);
		} finally { firestore.mockRestore(); pause.mockRestore(); }
	});

	it('delivers the alert and blocks trading if durable evidence cannot be written', async () => {
		Object.assign(process.env, { ENABLE_AUTO_TRADE: 'true', ENABLE_AUTO_TRADE_POLICY_GATE: 'true',
			AUTO_TRADE_DRY_RUN: 'false', ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION: 'true' });
		enrichAlert.mockResolvedValue({ ...BULLISH_ENRICHMENT, setup_type: 'breakout' });
		mockBinanceConfig.allowedSymbols.push('ETHUSDT');
		const feed = require('../../src/services/watchlist/WatchlistFeedService').watchlistFeedService;
		const publish = jest.spyOn(feed, 'publishSignal').mockRejectedValue(new Error('storage down'));
		const read = jest.spyOn(feed, 'getExecutionOccurrence').mockResolvedValue(null);
		try {
			const response = await request(app).post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: 'BINANCE:ETHUSDT(5m) COMPRA', autoTrade: true, signalId: 'offline-e2e' }).expect(200);
			expect(response.body.success).toBe(true);
			expect(response.body.autoTrade).toMatchObject({ reason: 'SIGNAL_NOT_VERIFIED' });
			expect(mockTelegramSendMessage).toHaveBeenCalled();
			expect(mockReserveAutoTrade).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
		} finally { publish.mockRestore(); read.mockRestore(); }
	});

	it('persists trusted ingest evidence before dispatching a gated auto-trade', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.ENABLE_AUTO_TRADE_POLICY_GATE = 'true';
		process.env.AUTO_TRADE_DRY_RUN = 'false';
		process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'true';
		enrichAlert.mockResolvedValue({ ...BULLISH_ENRICHMENT, setup_type: 'breakout' });
		const feed = require('../../src/services/watchlist/WatchlistFeedService').watchlistFeedService;
		const publish = jest.spyOn(feed, 'publishSignal').mockResolvedValue({ published: true });
		try {
			await request(app).post('/api/webhook/alert').set('x-api-key', 'test-key')
				.send({ text: 'BINANCE:BTCUSDT(4h) COMPRA', autoTrade: true, signalId: 'trusted-bar-1' }).expect(200);
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({
				signalId: 'trusted-bar-1', executionEvidence: expect.objectContaining({
					provenance: 'original-webhook', executionOptIn: true, strategy: 'breakout',
				}),
			}));
			expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		} finally {
			publish.mockRestore();
		}
	});

	it('accepts the body-only autoTrade flag', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const response = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA', autoTrade: true })
			.expect(200);
		expect(response.body.autoTrade).toMatchObject({ requested: true, executed: true, dryRun: true });
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
	});

	it('rejects a malformed body autoTrade flag before delivery or trading', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const response = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA', autoTrade: 'yes' })
			.expect(400);
		expect(response.body.error).toBe('INVALID_AUTO_TRADE_FLAG');
		expect(response.body).toMatchObject({ code: 'INVALID_REQUEST', requestId: expect.any(String), retryable: false });
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it.each(['?autoTrade=tru', '?autoTrade', '?autoTrade=true&autoTrade=false'])(
		'rejects malformed query flag %s before delivery or trading', async (query) => {
			process.env.ENABLE_AUTO_TRADE = 'true';
			const response = await request(app)
				.post(`/api/webhook/alert${query}`)
				.set('x-api-key', 'test-key')
				.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
				.expect(400);
			expect(response.body).toMatchObject({
				error: 'INVALID_AUTO_TRADE_FLAG', code: 'INVALID_REQUEST', requestId: expect.any(String), retryable: false,
			});
			expect(mockTelegramSendMessage).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
		},
	);

	it.each([
		['?autoTrade=true', false],
		['?autoTrade=false', true],
	])('rejects conflicting autoTrade flags (%s vs body %s) before evidence, delivery, or trading', async (query, bodyAutoTrade) => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.ENABLE_AUTO_TRADE_POLICY_GATE = 'true';
		process.env.AUTO_TRADE_DRY_RUN = 'false';
		process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'true';
		const feed = require('../../src/services/watchlist/WatchlistFeedService').watchlistFeedService;
		const publish = jest.spyOn(feed, 'publishSignal').mockResolvedValue({ published: true });
		try {
			const response = await request(app)
				.post(`/api/webhook/alert${query}`)
				.set('x-api-key', 'test-key')
				.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA', autoTrade: bodyAutoTrade, signalId: 'conflict-bar-1' })
				.expect(400);
			expect(response.body).toMatchObject({
				error: 'CONFLICTING_AUTO_TRADE_FLAG',
				code: 'INVALID_REQUEST',
				requestId: expect.any(String),
				retryable: false,
			});
			expect(publish).not.toHaveBeenCalled();
			expect(mockTelegramSendMessage).not.toHaveBeenCalled();
			expect(mockPlaceOrder).not.toHaveBeenCalled();
			expect(mockReserveAutoTrade).not.toHaveBeenCalled();
		} finally {
			publish.mockRestore();
		}
	});

	it('accepts identical query and body autoTrade flags (true/true and false/false)', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		const enabled = await request(app)
			.post('/api/webhook/alert?autoTrade=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA', autoTrade: true })
			.expect(200);
		expect(enabled.body.autoTrade).toMatchObject({ requested: true, executed: true, dryRun: true });
		expect(mockPlaceOrder).toHaveBeenCalledTimes(1);

		mockPlaceOrder.mockClear();
		const disabled = await request(app)
			.post('/api/webhook/alert?autoTrade=false')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA', autoTrade: false })
			.expect(200);
		expect(disabled.body.autoTrade).toBeUndefined();
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('passes the body signalId to the durable live reservation', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_DRY_RUN = 'false';
		process.env.ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION = 'true';
		mockPlaceOrder.mockResolvedValue({ success: true, dryRun: false, order: { orderId: 4242 } });
		const response = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA', autoTrade: true, signalId: 'bar-123' })
			.expect(200);
		expect(response.body.autoTrade).toMatchObject({ reason: 'ORDER_PENDING', executed: false });
		expect(mockReserveAutoTrade).toHaveBeenCalledWith('bar-123', expect.any(String), {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1h|BUY', cooldownMs: 3600000,
		});
		await waitForBackgroundTasks();
	});

	it('still delivers the alert when the order bridge rejects the signal', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		enrichAlert.mockResolvedValue({ ...BULLISH_ENRICHMENT, sentiment_score: 0.05 });

		const response = await request(app)
			.post('/api/webhook/alert?autoTrade=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.autoTrade).toMatchObject({
			executed: false,
			reason: 'SENTIMENT_BELOW_THRESHOLD',
		});
		expect(response.body.results).toEqual(expect.arrayContaining([
			expect.objectContaining({ channel: 'telegram', success: true }),
		]));
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('still returns 200 when the Binance order call throws', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		mockPlaceOrder.mockRejectedValue(Object.assign(new Error('binance down'), { code: 'BINANCE_ORDER_FAILED' }));

		const response = await request(app)
			.post('/api/webhook/alert?autoTrade=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.autoTrade).toMatchObject({ executed: false, reason: 'ORDER_FAILED' });
		expect(response.body.results).toEqual(expect.arrayContaining([
			expect.objectContaining({ channel: 'telegram', success: true }),
		]));
	});

	it('delivers the alert when AUTO_TRADE_MIN_CONFIDENCE rejects a low-confidence BUY via real adapters (#1679)', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_MIN_CONFIDENCE = '0.7';
		const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
		const { _mergeEnrichmentDataForTesting: mergeEnrichmentData } = jest.requireActual('../../src/controllers/webhooks/handlers/alert/grounding');
		const parsed = { symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h', side: 'BUY' };
		const mcpEnriched = tradingViewMcpService._toEnrichedAlert(
			'BINANCE:BTCUSDT(1h) COMPRA',
			parsed,
			{ price_data: { current_price: 50000 }, market_sentiment: { overall_rating: 3 } },
			null,
			{ news: { count: 2 }, confluence: { recommendation: 'BUY', confidence: 'low', signals_agree: true } },
			null,
		);
		const merged = mergeEnrichmentData('BINANCE:BTCUSDT(1h) COMPRA', {}, mcpEnriched, parsed);
		expect(merged.confidence).toBe(0.35);
		enrichAlert.mockResolvedValue(merged);

		const response = await request(app)
			.post('/api/webhook/alert?autoTrade=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.autoTrade).toEqual({
			requested: true,
			executed: false,
			reason: 'CONFIDENCE_BELOW_THRESHOLD',
		});
		expect(response.body.results).toEqual(expect.arrayContaining([
			expect.objectContaining({ channel: 'telegram', success: true }),
		]));
		expect(mockPlaceOrder).not.toHaveBeenCalled();
	});

	it('exposes confidence and scaled effectiveRiskPerTradeQuote on BRACKET_LIMIT plan via real adapters (#1679)', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.AUTO_TRADE_REQUIRE_PROTECTIVE_EXIT = 'true';
		process.env.AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE = 'true';
		process.env.AUTO_TRADE_RISK_PER_TRADE_QUOTE = '10';
		process.env.AUTO_TRADE_MAX_NOTIONAL = '500';
		const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
		const { _mergeEnrichmentDataForTesting: mergeEnrichmentData } = jest.requireActual('../../src/controllers/webhooks/handlers/alert/grounding');
		const parsed = { symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h', side: 'BUY' };
		const mcpEnriched = tradingViewMcpService._toEnrichedAlert(
			'BINANCE:BTCUSDT(1h) COMPRA',
			parsed,
			{ price_data: { current_price: 100 }, market_sentiment: { overall_rating: 3 }, atr: { value: 2 } },
			null,
			{ news: { count: 2 }, confluence: { recommendation: 'BUY', confidence: 60, signals_agree: true } },
			null,
		);
		const merged = {
			...mergeEnrichmentData('BINANCE:BTCUSDT(1h) COMPRA', {}, mcpEnriched, parsed),
			invalidation_level: 95,
			target_level: 115,
			risk_reward_ratio: 3,
		};
		expect(merged.confidence).toBe(0.6);
		enrichAlert.mockResolvedValue(merged);

		const response = await request(app)
			.post('/api/webhook/alert?autoTrade=true')
			.set('x-api-key', 'test-key')
			.send({ text: 'BINANCE:BTCUSDT(1h) COMPRA' })
			.expect(200);

		expect(response.body.success).toBe(true);
		expect(response.body.autoTrade).toMatchObject({
			requested: true,
			executed: true,
			orderType: 'BRACKET_LIMIT',
			plan: {
				confidence: 0.6,
				effectiveRiskPerTradeQuote: 6,
				quantity: '1.2',
				riskQuote: 6,
				notionalQuote: 120,
			},
		});
	});
});
