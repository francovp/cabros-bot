'use strict';

jest.mock('../../src/services/remoteConfig/RemoteConfigService', () => ({
	getRuntimeConfig: jest.fn(() => ({})),
}));

const { UtBotAlertService, FOUR_HOURS_MS } = require('../../src/services/utBot/UtBotAlertService');

const ENV_KEYS = [
	'ENABLE_UT_BOT_ALERTS', 'UT_BOT_SYMBOLS', 'UT_BOT_MODE', 'UT_BOT_TELEGRAM_CHAT_IDS',
	'UT_BOT_WHATSAPP_CHAT_IDS', 'UT_BOT_WORKER_ROLE', 'UT_BOT_POLL_INTERVAL_MS', 'UT_BOT_WARMUP_CANDLES',
	'ENABLE_AUTO_TRADE',
];

// Closes that end with a UT Short on the final bar (index 11).
const SHORT_CLOSES = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90];
const QUIET_CLOSES = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 101];

// Binance raw kline rows: [openTime, open, high, low, close, volume, closeTime, ...]
function klines(closes, lastCloseTime) {
	const firstOpen = lastCloseTime + 1 - closes.length * FOUR_HOURS_MS;
	return closes.map((c, i) => {
		const openTime = firstOpen + i * FOUR_HOURS_MS;
		return [openTime, String(c), String(c + 1), String(c - 1), String(c), '10', openTime + FOUR_HOURS_MS - 1];
	});
}

function makeService(overrides = {}) {
	const now = overrides.now || (FOUR_HOURS_MS * 1000 + 60000);
	const lastClose = FOUR_HOURS_MS * 1000 - 1;
	const reserved = new Set();
	const deps = {
		now: () => now,
		fetchKlines: jest.fn(async () => klines(SHORT_CLOSES, lastClose)),
		reserve: jest.fn(async (id) => {
			if (reserved.has(id)) return false;
			reserved.add(id);
			return true;
		}),
		getNotificationManager: jest.fn(() => ({ sendToChannels: jest.fn(async () => [{ success: true }]) })),
		sendWithNotificationRouting: jest.fn(async () => [{ success: true, channel: 'telegram' }]),
		sleep: jest.fn(async () => undefined),
		...overrides.deps,
	};
	return { service: new UtBotAlertService(deps), deps, reserved, lastClose };
}

describe('UtBotAlertService', () => {
	beforeEach(() => {
		for (const k of ENV_KEYS) delete process.env[k];
		process.env.ENABLE_UT_BOT_ALERTS = 'true';
		process.env.UT_BOT_SYMBOLS = 'BTCUSDT';
		process.env.UT_BOT_WARMUP_CANDLES = '12';
	});

	afterAll(() => {
		for (const k of ENV_KEYS) delete process.env[k];
	});

	it('is disabled by default and skips sweeps until enabled', async () => {
		delete process.env.ENABLE_UT_BOT_ALERTS;
		const { service, deps } = makeService();
		expect(service.isEnabled()).toBe(false);
		expect(await service.runOnce()).toEqual([]);
		expect(deps.fetchKlines).not.toHaveBeenCalled();
		expect(service.getStatus().enabled).toBe(false);
		expect(service.startWorker({ source: 'web' })).toBe(true);
		await service.stopWorker({ drain: true, timeoutMs: 10 });
	});

	it('bounds and normalizes the allowlist', () => {
		process.env.UT_BOT_SYMBOLS = 'btcusdt, ETHUSDT,bad-symbol,BTCUSDT,' + Array.from({ length: 40 }, (_, i) => `X${i}USDT`).join(',');
		const { service } = makeService();
		const symbols = service.getSymbols();
		expect(symbols.slice(0, 2)).toEqual(['BTCUSDT', 'ETHUSDT']);
		expect(symbols).not.toContain('BAD-SYMBOL');
		expect(symbols.length).toBe(20);
	});

	it('shadow mode (default) records the signal but sends no notifications', async () => {
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123';
		const { service, deps, lastClose } = makeService();
		await service.runOnce();
		expect(deps.sendWithNotificationRouting).not.toHaveBeenCalled();
		expect(deps.reserve).not.toHaveBeenCalled();
		const status = service.getStatus();
		expect(status.mode).toBe('shadow');
		expect(status.counters.signals).toBe(1);
		expect(status.counters.shadowSignals).toBe(1);
		expect(status.symbols.BTCUSDT.lastEvaluatedCloseTime).toBe(new Date(lastClose).toISOString());
		expect(status.symbols.BTCUSDT.lastSignal.direction).toBe('short');
	});

	it('delivery mode sends a labeled UT Short to configured destinations only', async () => {
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123';
		const { service, deps } = makeService();
		await service.runOnce();
		expect(deps.sendWithNotificationRouting).toHaveBeenCalledTimes(1);
		const [, alert, routing] = deps.sendWithNotificationRouting.mock.calls[0];
		expect(alert.text).toMatch(/UT Short/);
		expect(alert.text).toMatch(/Binance Spot/);
		expect(alert.text).toMatch(/BTCUSDT/);
		expect(alert.text).toMatch(/4h/);
		expect(alert.text).toMatch(/UT Bot Alerts/);
		expect(alert.text).toMatch(/1970-/);
		expect(routing).toEqual({ channels: ['telegram'], destinations: { telegramChatIds: ['-100123'] } });
		expect(service.getStatus().counters.delivered).toBe(1);
	});

	it('delivery mode without configured destinations sends nothing', async () => {
		process.env.UT_BOT_MODE = 'delivery';
		const { service, deps } = makeService();
		await service.runOnce();
		expect(deps.sendWithNotificationRouting).not.toHaveBeenCalled();
		expect(service.getStatus().counters.noDestinations).toBe(1);
	});

	it('does not re-evaluate the same closed candle on repeated ticks', async () => {
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123';
		const { service, deps } = makeService();
		await service.runOnce();
		await service.runOnce();
		expect(deps.sendWithNotificationRouting).toHaveBeenCalledTimes(1);
		expect(service.getStatus().counters.alreadyEvaluated).toBe(1);
	});

	it('dedupes across restarts / instances via the stable reservation identity', async () => {
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123,-100456';
		const first = makeService();
		await first.service.runOnce();
		expect(first.deps.sendWithNotificationRouting).toHaveBeenCalledTimes(2);
		// Fresh instance shares the reservation store.
		const second = new UtBotAlertService({ ...first.deps, sendWithNotificationRouting: jest.fn(async () => []) });
		await second.runOnce();
		expect(second.deps.sendWithNotificationRouting).not.toHaveBeenCalled();
		expect(second.getStatus().counters.duplicates).toBe(2);
		const ids = first.deps.reserve.mock.calls.map(([id]) => id);
		expect(new Set(ids).size).toBe(2);
		ids.forEach((id) => expect(id).toMatch(/^[a-f0-9]{64}$/));
	});

	it('fails safe (no send) when the reservation store errors', async () => {
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123';
		const { service, deps } = makeService({ deps: { reserve: jest.fn(async () => { throw new Error('firestore down'); }) } });
		await service.runOnce();
		expect(deps.sendWithNotificationRouting).not.toHaveBeenCalled();
		expect(service.getStatus().counters.reservationErrors).toBe(1);
	});

	it('never reaches the order pipeline even with ENABLE_AUTO_TRADE=true', async () => {
		process.env.ENABLE_AUTO_TRADE = 'true';
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123';
		jest.isolateModules(() => {
			const routerPath = require.resolve('../../src/services/trading/AlertSignalRouter');
			const orderPath = require.resolve('../../src/services/trading/BinanceOrderService');
			const { UtBotAlertService: Fresh } = require('../../src/services/utBot/UtBotAlertService');
			expect(Fresh).toBeDefined();
			expect(require.cache[routerPath]).toBeUndefined();
			expect(require.cache[orderPath]).toBeUndefined();
		});
		const { service, deps } = makeService();
		await service.runOnce();
		const [, alert] = deps.sendWithNotificationRouting.mock.calls[0];
		expect(alert.autoTrade).toBeUndefined();
		expect(alert.text).toMatch(/not a trade instruction/i);
	});

	it('ignores the in-progress candle and evaluates only closed candles', async () => {
		const { service, deps, lastClose } = makeService();
		const rows = klines([...SHORT_CLOSES, 50], lastClose + FOUR_HOURS_MS); // last row still open
		deps.fetchKlines.mockResolvedValueOnce(rows);
		await service.runOnce();
		const status = service.getStatus();
		expect(status.symbols.BTCUSDT.lastEvaluatedCloseTime).toBe(new Date(lastClose).toISOString());
		expect(status.symbols.BTCUSDT.lastSignal.direction).toBe('short');
	});

	it('skips stale data without emitting', async () => {
		const { service, deps, lastClose } = makeService();
		deps.fetchKlines.mockResolvedValueOnce(klines(SHORT_CLOSES, lastClose - 3 * FOUR_HOURS_MS));
		await service.runOnce();
		const status = service.getStatus();
		expect(status.counters.signals).toBe(0);
		expect(status.counters.skipped.stale).toBe(1);
	});

	it('skips gapped (missing) and out-of-order data', async () => {
		const { service, deps, lastClose } = makeService();
		const gapped = klines(SHORT_CLOSES, lastClose);
		gapped.splice(4, 1);
		deps.fetchKlines.mockResolvedValueOnce(gapped);
		await service.runOnce();
		const disordered = klines(SHORT_CLOSES, lastClose);
		[disordered[2], disordered[3]] = [disordered[3], disordered[2]];
		deps.fetchKlines.mockResolvedValueOnce(disordered);
		await service.runOnce();
		const status = service.getStatus();
		expect(status.counters.signals).toBe(0);
		expect(status.counters.skipped.gap).toBe(1);
		expect(status.counters.skipped.outOfOrder).toBe(1);
	});

	it('skips insufficient history', async () => {
		const { service, deps, lastClose } = makeService();
		deps.fetchKlines.mockResolvedValueOnce(klines(SHORT_CLOSES.slice(0, 8), lastClose));
		const [result] = await service.runOnce();
		expect(result).toEqual({
			symbol: 'BTCUSDT',
			status: 'skipped',
			reason: 'insufficient_history',
			requiredCandles: 12,
			receivedCandles: 8,
		});
		expect(service.getStatus().counters.skipped.insufficientHistory).toBe(1);
		expect(service.getStatus().symbols.BTCUSDT.lastEvaluatedCloseTime).toBeNull();
	});

	it('skips truncated 12-bar response when default 200 warm-up candles are required and evaluates once full history arrives (#1620)', async () => {
		delete process.env.UT_BOT_WARMUP_CANDLES;
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123';
		const { service, deps, lastClose } = makeService();

		// Exact offline reproduction fixture from #1620:
		// 188 bars closing at 100 (high 110, low 90), 11 bars closing at 100 (high 101, low 99), final bar closing at 97 (high 98, low 96).
		const fullBars = [
			...Array.from({ length: 188 }, () => ({ close: 100, high: 110, low: 90 })),
			...Array.from({ length: 11 }, () => ({ close: 100, high: 101, low: 99 })),
			{ close: 97, high: 98, low: 96 },
		];
		const toRows = (bars) => {
			const firstOpen = lastClose + 1 - bars.length * FOUR_HOURS_MS;
			return bars.map((bar, i) => {
				const openTime = firstOpen + i * FOUR_HOURS_MS;
				return [openTime, '100', String(bar.high), String(bar.low), String(bar.close), '10', openTime + FOUR_HOURS_MS - 1];
			});
		};

		// Truncated 12-bar response skips without emitting, reserving, or advancing watermark.
		deps.fetchKlines.mockResolvedValueOnce(toRows(fullBars.slice(-12)));
		const [skipped] = await service.runOnce();
		expect(skipped).toEqual({
			symbol: 'BTCUSDT',
			status: 'skipped',
			reason: 'insufficient_history',
			requiredCandles: 200,
			receivedCandles: 12,
		});
		expect(deps.reserve).not.toHaveBeenCalled();
		expect(deps.sendWithNotificationRouting).not.toHaveBeenCalled();
		expect(service.getStatus().symbols.BTCUSDT.lastEvaluatedCloseTime).toBeNull();

		// Later complete 200-bar response evaluates the exact same close once with no UT Short cross.
		deps.fetchKlines.mockResolvedValueOnce(toRows(fullBars));
		const [evaluated] = await service.runOnce();
		expect(evaluated).toEqual({ symbol: 'BTCUSDT', status: 'evaluated', signal: null });
		expect(deps.reserve).not.toHaveBeenCalled();
		expect(deps.sendWithNotificationRouting).not.toHaveBeenCalled();
		expect(service.getStatus().counters.signals).toBe(0);
		expect(service.getStatus().counters.evaluations).toBe(1);
		expect(service.getStatus().symbols.BTCUSDT.lastEvaluatedCloseTime).toBe(new Date(lastClose).toISOString());

		// Repeated poll at the same close is deduplicated via the watermark.
		deps.fetchKlines.mockResolvedValueOnce(toRows(fullBars));
		const [repeat] = await service.runOnce();
		expect(repeat).toEqual({ symbol: 'BTCUSDT', status: 'already_evaluated' });
		expect(service.getStatus().counters.evaluations).toBe(1);
	});

	it('does not count an open bar toward the required warm-up count (#1620)', async () => {
		delete process.env.UT_BOT_WARMUP_CANDLES;
		const { service, deps, lastClose } = makeService();
		const closes = Array.from({ length: 200 }, () => 100);
		// 199 closed bars + 1 in-progress bar = 200 total rows.
		deps.fetchKlines.mockResolvedValueOnce(klines(closes, lastClose + FOUR_HOURS_MS));
		const [result] = await service.runOnce();
		expect(result).toEqual({
			symbol: 'BTCUSDT',
			status: 'skipped',
			reason: 'insufficient_history',
			requiredCandles: 200,
			receivedCandles: 199,
		});
		expect(service.getStatus().symbols.BTCUSDT.lastEvaluatedCloseTime).toBeNull();
	});

	it('enforces the MAX_WARMUP_CANDLES=1000 cap boundary (#1620)', async () => {
		process.env.UT_BOT_WARMUP_CANDLES = '1000';
		const { service, deps, lastClose } = makeService();
		const closes = Array.from({ length: 1000 }, () => 100);

		// 999 closed + 1 open skips when capped at 1000.
		deps.fetchKlines.mockResolvedValueOnce(klines(closes, lastClose + FOUR_HOURS_MS));
		const [skipped] = await service.runOnce();
		expect(deps.fetchKlines).toHaveBeenCalledWith({ symbol: 'BTCUSDT', interval: '4h', limit: 1000 });
		expect(skipped).toEqual({
			symbol: 'BTCUSDT',
			status: 'skipped',
			reason: 'insufficient_history',
			requiredCandles: 1000,
			receivedCandles: 999,
		});

		// 1000 closed bars evaluates cleanly.
		deps.fetchKlines.mockResolvedValueOnce(klines(closes, lastClose));
		const [evaluated] = await service.runOnce();
		expect(evaluated).toEqual({ symbol: 'BTCUSDT', status: 'evaluated', signal: null });
	});

	it('skips malformed rows', async () => {
		const { service, deps, lastClose } = makeService();
		const rows = klines(SHORT_CLOSES, lastClose);
		rows[3][4] = 'not-a-number';
		deps.fetchKlines.mockResolvedValueOnce(rows);
		await service.runOnce();
		expect(service.getStatus().counters.skipped.malformed).toBe(1);
	});

	it('retries provider failures a bounded number of times then skips', async () => {
		const { service, deps } = makeService({ deps: { fetchKlines: jest.fn(async () => { throw new Error('503'); }) } });
		await expect(service.runOnce()).resolves.toBeDefined();
		expect(deps.fetchKlines).toHaveBeenCalledTimes(2);
		expect(service.getStatus().counters.skipped.providerError).toBe(1);
		expect(service.getStatus().symbols.BTCUSDT.lastError).toBe('provider_error');
	});

	it('quiet market evaluates without signal and advances latest close', async () => {
		const { service, deps, lastClose } = makeService();
		deps.fetchKlines.mockResolvedValueOnce(klines(QUIET_CLOSES, lastClose));
		await service.runOnce();
		const status = service.getStatus();
		expect(status.counters.signals).toBe(0);
		expect(status.counters.evaluations).toBe(1);
		expect(status.symbols.BTCUSDT.lastEvaluatedCloseTime).toBe(new Date(lastClose).toISOString());
		expect(status.lastRunAt).toBeTruthy();
	});

	it('requests a bounded kline window for 4h candles', async () => {
		process.env.UT_BOT_WARMUP_CANDLES = '5000';
		const { service, deps } = makeService();
		await service.runOnce();
		expect(deps.fetchKlines).toHaveBeenCalledWith({ symbol: 'BTCUSDT', interval: '4h', limit: 1000 });
	});

	it('only starts when the worker role matches the process source', async () => {
		const { service } = makeService();
		process.env.UT_BOT_WORKER_ROLE = 'worker';
		expect(service.startWorker({ source: 'web' })).toBe(false);
		process.env.UT_BOT_WORKER_ROLE = 'web';
		expect(service.startWorker({ source: 'web' })).toBe(true);
		await service.stopWorker({ drain: true, timeoutMs: 10 });
		expect(service.getStatus().running).toBe(false);
	});

	it('requests warmupCandles + 1 so dropping an open candle still retains 12 closed bars', async () => {
		process.env.UT_BOT_WARMUP_CANDLES = '12';
		const { service, deps } = makeService();
		await service.runOnce();
		expect(deps.fetchKlines).toHaveBeenCalledWith({ symbol: 'BTCUSDT', interval: '4h', limit: 13 });
	});

	it('rechecks isEnabled() before runOnce sweeps and before _deliver', async () => {
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-100123';
		const { service, deps } = makeService();
		process.env.ENABLE_UT_BOT_ALERTS = 'false';
		expect(await service.runOnce()).toEqual([]);
		expect(deps.fetchKlines).not.toHaveBeenCalled();

		process.env.ENABLE_UT_BOT_ALERTS = 'true';
		await service._deliver({ signalId: 's1', symbol: 'BTCUSDT', direction: 'long', timeframe: '4h', candleCloseTime: '2026-01-01T00:00:00.000Z', close: 100, stop: 99, indicatorSource: 'native' });
		expect(deps.reserve).toHaveBeenCalledTimes(1);

		process.env.ENABLE_UT_BOT_ALERTS = 'false';
		await service._deliver({ signalId: 's2', symbol: 'BTCUSDT', direction: 'long', timeframe: '4h', candleCloseTime: '2026-01-01T00:00:00.000Z', close: 100, stop: 99, indicatorSource: 'native' });
		expect(deps.reserve).toHaveBeenCalledTimes(1);
	});

	it('passes BINANCE_DATA_BASE_URL to MainClient in defaultFetchKlines', async () => {
		const originalEnv = process.env.BINANCE_DATA_BASE_URL;
		process.env.BINANCE_DATA_BASE_URL = 'https://data-api.binance.vision';
		jest.resetModules();
		const mockGetKlines = jest.fn().mockResolvedValue([]);
		const MockMainClient = jest.fn().mockImplementation(() => ({ getKlines: mockGetKlines }));
		jest.doMock('binance', () => ({ MainClient: MockMainClient }));
		try {
			const { UtBotAlertService } = require('../../src/services/utBot/UtBotAlertService');
			const svc = new UtBotAlertService({ now: () => 1700000000000 });
			await svc.runOnce();
			expect(MockMainClient).toHaveBeenCalledWith(
				{ beautifyResponses: false, baseUrl: 'https://data-api.binance.vision' },
				expect.any(Object),
			);
		} finally {
			jest.dontMock('binance');
			if (originalEnv === undefined) delete process.env.BINANCE_DATA_BASE_URL;
			else process.env.BINANCE_DATA_BASE_URL = originalEnv;
		}
	});

	it('initializes Firebase via initializeFirebaseAdminApp before reserving a notification', async () => {
		jest.resetModules();
		const mockCreate = jest.fn().mockResolvedValue(undefined);
		const mockAdmin = {
			apps: [],
			firestore: Object.assign(jest.fn(() => ({
				collection: jest.fn(() => ({ doc: jest.fn(() => ({ create: mockCreate })) })),
			})), {
				FieldValue: { serverTimestamp: jest.fn(() => 'SERVER_TS') },
				Timestamp: { fromMillis: jest.fn((ms) => ms) },
			}),
		};
		const mockInit = jest.fn(() => ({ ok: true }));
		jest.doMock('firebase-admin', () => mockAdmin);
		jest.doMock('../../src/services/storage/firebaseAdminCredentials', () => ({
			initializeFirebaseAdminApp: mockInit,
		}));
		try {
			const { UtBotAlertService } = require('../../src/services/utBot/UtBotAlertService');
			const svc = new UtBotAlertService();
			const ok = await svc.deps.reserve('res-1', { signalId: 's1' });
			expect(ok).toBe(true);
			expect(mockInit).toHaveBeenCalledWith({ admin: mockAdmin });
			expect(mockCreate).toHaveBeenCalled();
		} finally {
			jest.dontMock('firebase-admin');
			jest.dontMock('../../src/services/storage/firebaseAdminCredentials');
		}
	});
});
