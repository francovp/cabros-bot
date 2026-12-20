'use strict';

/**
 * Native UT Bot Alerts worker (issue #1567).
 *
 * Polls Binance Spot 4h klines for a bounded symbol allowlist, evaluates only
 * completed, contiguous candles with the pure UT Bot evaluator, and emits a
 * UT Long / UT Short notification only for the newest qualifying close.
 *
 * Safety properties:
 *   - Disabled by default (`ENABLE_UT_BOT_ALERTS`), shadow mode by default.
 *   - Never imports or calls the trading/order pipeline, regardless of
 *     `ENABLE_AUTO_TRADE`. Signals are informational labels only.
 *   - Each (signal, destination) pair is atomically reserved in Firestore
 *     before sending, so retries, restarts and concurrent replicas do not
 *     duplicate notifications. Reservation errors fail safe (no send).
 *   - History is fetched for initialization only; only the last closed bar can
 *     emit, so a restart never replays a backlog.
 */

const crypto = require('crypto');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const { evaluateUtBot, DEFAULT_ATR_PERIOD, DEFAULT_KEY_VALUE } = require('./utBotEvaluator');

const VENUE = 'binance-spot';
const VENUE_LABEL = 'Binance Spot';
const TIMEFRAME = '4h';
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
const INDICATOR_SOURCE = `UT Bot Alerts (native, Key ${DEFAULT_KEY_VALUE}, ATR ${DEFAULT_ATR_PERIOD} Wilder)`;
const RESERVATION_COLLECTION = 'utBotSignalReservations';
const RESERVATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_SYMBOLS = 20;
const DEFAULT_POLL_INTERVAL_MS = 60000;
const MIN_POLL_INTERVAL_MS = 15000;
const MAX_POLL_INTERVAL_MS = 3600000;
const DEFAULT_WARMUP_CANDLES = 200;
const MIN_WARMUP_CANDLES = DEFAULT_ATR_PERIOD + 2;
const MAX_WARMUP_CANDLES = 1000;
const FETCH_ATTEMPTS = 2;
const FETCH_RETRY_DELAY_MS = 1000;
const FETCH_TIMEOUT_MS = 10000;
// A closed candle older than two intervals means the feed is behind.
const STALE_AFTER_MS = 2 * FOUR_HOURS_MS;
const SYMBOL_PATTERN = /^[A-Z0-9]{5,20}$/;

function parseIntBounded(raw, fallback, min, max) {
	if (raw === undefined || raw === null || raw === '') return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n)) return fallback;
	return Math.max(min, Math.min(n, max));
}

function readSetting(key) {
	let runtime = {};
	try {
		runtime = getRuntimeConfig() || {};
	} catch {
		runtime = {};
	}
	return runtime[key] !== undefined ? runtime[key] : process.env[key];
}

function parseCsv(raw) {
	return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function emptyCounters() {
	return {
		ticks: 0,
		evaluations: 0,
		alreadyEvaluated: 0,
		signals: 0,
		shadowSignals: 0,
		delivered: 0,
		deliveryFailures: 0,
		duplicates: 0,
		reservationErrors: 0,
		noDestinations: 0,
		notificationUnavailable: 0,
		skipped: {
			providerError: 0,
			malformed: 0,
			outOfOrder: 0,
			gap: 0,
			insufficientHistory: 0,
			stale: 0,
		},
	};
}

const DEFAULT_BINANCE_DATA_BASE_URL = 'https://api.binance.com';

function resolveBinanceDataBaseUrl() {
	const configured = process.env.BINANCE_DATA_BASE_URL;
	if (!configured || !String(configured).trim()) return DEFAULT_BINANCE_DATA_BASE_URL;
	try {
		const parsed = new URL(String(configured).trim());
		if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
			return parsed.origin + parsed.pathname.replace(/\/+$/, '');
		}
	} catch (_) {
		// Fall back to default host on invalid URL
	}
	console.warn(`[UtBotAlertService] Ignoring invalid BINANCE_DATA_BASE_URL="${configured}". Falling back to ${DEFAULT_BINANCE_DATA_BASE_URL}.`);
	return DEFAULT_BINANCE_DATA_BASE_URL;
}

function defaultFetchKlines() {
	let client = null;
	let clientBaseUrl = null;
	return async ({ symbol, interval, limit }) => {
		const baseUrl = resolveBinanceDataBaseUrl();
		if (!client || clientBaseUrl !== baseUrl) {
			const { MainClient } = require('binance');
			client = new MainClient({ beautifyResponses: false, baseUrl }, { timeout: FETCH_TIMEOUT_MS });
			clientBaseUrl = baseUrl;
		}
		return client.getKlines({ symbol, interval, limit });
	};
}

function defaultReserve() {
	return async (reservationId, data) => {
		const admin = require('firebase-admin');
		const { initializeFirebaseAdminApp } = require('../storage/firebaseAdminCredentials');
		const initialization = initializeFirebaseAdminApp({ admin });
		if (!initialization.ok) {
			throw new Error('Firestore unavailable');
		}
		try {
			await admin.firestore().collection(RESERVATION_COLLECTION).doc(reservationId).create({
				...data,
				createdAt: admin.firestore.FieldValue.serverTimestamp(),
				expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + RESERVATION_TTL_MS),
			});
			return true;
		} catch (error) {
			// gRPC ALREADY_EXISTS
			if (error && (error.code === 6 || error.code === 'already-exists')) return false;
			throw error;
		}
	};
}

async function defaultGetNotificationManager(bot) {
	try {
		const alertModule = require('../../controllers/webhooks/handlers/alert/alert');
		const existing = alertModule.getNotificationManager();
		if (existing || !bot) return existing || null;
		return await alertModule.initializeNotificationServices(bot);
	} catch {
		return null;
	}
}

function defaultSendWithNotificationRouting(...args) {
	return require('../notification/requestRouting').sendWithNotificationRouting(...args);
}

function defaultPublishWatchlistSignal(input) {
	// Lazy require: publication is an independent side effect of a confirmed
	// close (issue #1599) and must never break UT delivery when it fails.
	return require('../watchlist/WatchlistFeedService').watchlistFeedService.publishSignal(input);
}

function defaultSweepWatchlistExpirations() {
	return require('../watchlist/WatchlistFeedService').watchlistFeedService.sweepExpirations();
}

function normalizeKlines(rows) {
	if (!Array.isArray(rows)) return { error: 'malformed' };
	const candles = [];
	for (const row of rows) {
		if (!Array.isArray(row) || row.length < 7) return { error: 'malformed' };
		const candle = {
			openTime: Number(row[0]),
			open: Number(row[1]),
			high: Number(row[2]),
			low: Number(row[3]),
			close: Number(row[4]),
			closeTime: Number(row[6]),
		};
		if (!Object.values(candle).every(Number.isFinite)) return { error: 'malformed' };
		candles.push(candle);
	}
	return { candles };
}

class UtBotAlertService {
	constructor(deps = {}) {
		this.deps = {
			now: deps.now || (() => Date.now()),
			fetchKlines: deps.fetchKlines || defaultFetchKlines(),
			reserve: deps.reserve || defaultReserve(),
			getNotificationManager: deps.getNotificationManager || defaultGetNotificationManager,
			sendWithNotificationRouting: deps.sendWithNotificationRouting || defaultSendWithNotificationRouting,
			publishWatchlistSignal: deps.publishWatchlistSignal || defaultPublishWatchlistSignal,
			sweepWatchlistExpirations: deps.sweepWatchlistExpirations || defaultSweepWatchlistExpirations,
			sleep: deps.sleep || ((ms) => new Promise((resolve) => {
				const t = setTimeout(resolve, ms);
				if (typeof t.unref === 'function') t.unref();
			})),
		};
		this.counters = emptyCounters();
		this.symbolState = {};
		this.running = false;
		this.timer = null;
		this.activeRun = null;
		this.lastRunAt = null;
		this.lastRunCompletedAt = null;
		this.botGetter = null;
		this.backgroundPublishes = new Set();
	}

	// Watchlist publication is optional side work (issue #1599): it runs as
	// tracked background work so a slow/stalled Firestore transaction can
	// never delay notification delivery or later symbols in the sweep
	// (Codex P1 on PR #1610). Shutdown drains the set when asked.
	_trackBackgroundPublish(promise) {
		const tracked = Promise.resolve(promise).catch(() => {});
		this.backgroundPublishes.add(tracked);
		tracked.finally(() => this.backgroundPublishes.delete(tracked));
		return tracked;
	}

	setBotGetter(getter) {
		this.botGetter = getter;
	}

	isEnabled() {
		const raw = readSetting('ENABLE_UT_BOT_ALERTS');
		return raw === true || raw === 'true';
	}

	getMode() {
		return String(process.env.UT_BOT_MODE || 'shadow').trim().toLowerCase() === 'delivery' ? 'delivery' : 'shadow';
	}

	getWorkerRole() {
		const role = String(process.env.UT_BOT_WORKER_ROLE || 'web').trim().toLowerCase();
		return role === 'worker' || role === 'disabled' ? role : 'web';
	}

	getSymbols() {
		const seen = new Set();
		for (const raw of parseCsv(readSetting('UT_BOT_SYMBOLS'))) {
			const symbol = raw.toUpperCase();
			if (SYMBOL_PATTERN.test(symbol)) seen.add(symbol);
			if (seen.size >= MAX_SYMBOLS) break;
		}
		return [...seen];
	}

	getPollIntervalMs() {
		return parseIntBounded(readSetting('UT_BOT_POLL_INTERVAL_MS'), DEFAULT_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS);
	}

	getWarmupCandles() {
		return parseIntBounded(readSetting('UT_BOT_WARMUP_CANDLES'), DEFAULT_WARMUP_CANDLES, MIN_WARMUP_CANDLES, MAX_WARMUP_CANDLES);
	}

	// Destinations are env-only: chat IDs are routing targets, never Remote Config.
	getDestinations() {
		const destinations = {};
		const telegram = parseCsv(process.env.UT_BOT_TELEGRAM_CHAT_IDS);
		const whatsapp = parseCsv(process.env.UT_BOT_WHATSAPP_CHAT_IDS);
		if (telegram.length) destinations.telegramChatIds = telegram;
		if (whatsapp.length) destinations.whatsappChatIds = whatsapp;
		return destinations;
	}

	_state(symbol) {
		if (!this.symbolState[symbol]) {
			this.symbolState[symbol] = {
				lastEvaluatedCloseTime: null,
				lastCheckedAt: null,
				lastSignal: null,
				lastError: null,
			};
		}
		return this.symbolState[symbol];
	}

	_skip(symbol, reason, meta = {}) {
		const key = {
			provider_error: 'providerError',
			malformed: 'malformed',
			out_of_order: 'outOfOrder',
			gap: 'gap',
			insufficient_history: 'insufficientHistory',
			stale: 'stale',
		}[reason];
		this.counters.skipped[key] += 1;
		this._state(symbol).lastError = reason;
		return { symbol, status: 'skipped', reason, ...meta };
	}

	async _fetchWithRetry(symbol, warmupCandles = this.getWarmupCandles()) {
		// Request one extra bar so dropping the in-progress candle preserves warmupCandles closed bars.
		const limit = Math.min(MAX_WARMUP_CANDLES, warmupCandles + 1);
		let lastError;
		for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
			try {
				return await this.deps.fetchKlines({ symbol, interval: TIMEFRAME, limit });
			} catch (error) {
				lastError = error;
				if (attempt < FETCH_ATTEMPTS) await this.deps.sleep(FETCH_RETRY_DELAY_MS);
			}
		}
		throw lastError;
	}

	async evaluateSymbol(symbol) {
		const state = this._state(symbol);
		const now = this.deps.now();
		const requiredCandles = this.getWarmupCandles();
		state.lastCheckedAt = new Date(now).toISOString();

		let rows;
		try {
			rows = await this._fetchWithRetry(symbol, requiredCandles);
		} catch (error) {
			console.warn(`[UtBotAlertService] Kline fetch failed for ${symbol}: ${error && error.message}`);
			return this._skip(symbol, 'provider_error');
		}

		const { candles: all, error } = normalizeKlines(rows);
		if (error) return this._skip(symbol, error);

		// Drop the in-progress candle(s): only fully closed bars may be evaluated.
		const closed = all.filter((c) => c.closeTime < now);
		for (let i = 1; i < closed.length; i += 1) {
			if (closed[i].openTime <= closed[i - 1].openTime) return this._skip(symbol, 'out_of_order');
		}
		for (let i = 0; i < closed.length; i += 1) {
			if (closed[i].closeTime !== closed[i].openTime + FOUR_HOURS_MS - 1) return this._skip(symbol, 'malformed');
			if (i > 0 && closed[i].openTime !== closed[i - 1].openTime + FOUR_HOURS_MS) return this._skip(symbol, 'gap');
		}
		if (closed.length < requiredCandles) {
			return this._skip(symbol, 'insufficient_history', {
				requiredCandles,
				receivedCandles: closed.length,
			});
		}

		const latest = closed[closed.length - 1];
		if (now - latest.closeTime > STALE_AFTER_MS) return this._skip(symbol, 'stale');

		if (state.lastEvaluatedCloseTime !== null && latest.closeTime <= state.lastEvaluatedCloseTimeMs) {
			this.counters.alreadyEvaluated += 1;
			state.lastError = null;
			return { symbol, status: 'already_evaluated' };
		}

		const result = evaluateUtBot(closed);
		this.counters.evaluations += 1;
		state.lastEvaluatedCloseTimeMs = latest.closeTime;
		state.lastEvaluatedCloseTime = new Date(latest.closeTime).toISOString();
		state.lastError = null;

		const direction = result.latest && result.latest.signal;
		if (!direction) return { symbol, status: 'evaluated', signal: null };

		const signal = {
			signalId: `utbot:${VENUE}:${symbol}:${TIMEFRAME}:${latest.closeTime}:${direction}`,
			venue: VENUE,
			symbol,
			timeframe: TIMEFRAME,
			direction,
			candleCloseTime: state.lastEvaluatedCloseTime,
			close: latest.close,
			stop: result.latest.stop,
			indicatorSource: INDICATOR_SOURCE,
		};
		this.counters.signals += 1;
		state.lastSignal = { ...signal, detectedAt: new Date(now).toISOString() };

		if (this.getMode() === 'delivery') {
			// Publish the confirmed close to the watchlist feed exactly once
			// per signal, independent of how many destinations fan out below
			// (issue #1599). Shadow signals are excluded by construction.
			// Publication is tracked background work, never awaited here:
			// catching a rejection would not protect delivery while the
			// Firestore transaction is still pending (Codex P1 on PR #1610).
			this._trackBackgroundPublish((async () => {
				try {
					await this.deps.publishWatchlistSignal({
						signalId: signal.signalId,
						source: 'ut-bot',
						strategy: 'ut-bot',
						venue: signal.venue,
						symbol: signal.symbol,
						timeframe: signal.timeframe,
						direction: signal.direction,
						observedAt: signal.candleCloseTime,
						referencePrice: signal.close,
						invalidationLevel: signal.stop,
						levelProvenance: 'ut-bot-trailing-stop',
					});
				} catch (publishError) {
					console.warn(`[UtBotAlertService] Watchlist feed publication failed for ${signal.signalId} (fail-open): ${publishError && publishError.message}`);
				}
			})());
		}

		if (this.getMode() !== 'delivery') {
			this.counters.shadowSignals += 1;
			console.log(`[UtBotAlertService] Shadow signal ${signal.signalId}`);
			return { symbol, status: 'shadow_signal', signal };
		}
		await this._deliver(signal);
		return { symbol, status: 'signal', signal };
	}

	formatMessage(signal) {
		const label = signal.direction === 'long' ? 'UT Long' : 'UT Short';
		const icon = signal.direction === 'long' ? '🟢' : '🔴';
		return [
			`${icon} ${label} — ${signal.symbol}`,
			`Venue: ${VENUE_LABEL}`,
			`Timeframe: ${signal.timeframe}`,
			`Candle close: ${signal.candleCloseTime}`,
			`Close: ${signal.close}`,
			`Trailing stop: ${Number(signal.stop.toFixed(8))}`,
			`Source: ${signal.indicatorSource}`,
			'Informational label only; not a trade instruction.',
		].join('\n');
	}

	async _deliver(signal) {
		if (!this.isEnabled()) return;
		const destinations = this.getDestinations();
		const targets = [];
		for (const id of destinations.telegramChatIds || []) targets.push({ channel: 'telegram', field: 'telegramChatIds', id });
		for (const id of destinations.whatsappChatIds || []) targets.push({ channel: 'whatsapp', field: 'whatsappChatIds', id });
		if (targets.length === 0) {
			this.counters.noDestinations += 1;
			return;
		}
		const bot = typeof this.botGetter === 'function' ? this.botGetter() : null;
		const notificationManager = await this.deps.getNotificationManager(bot);
		if (!notificationManager) {
			this.counters.notificationUnavailable += 1;
			return;
		}
		const text = this.formatMessage(signal);
		for (const target of targets) {
			const reservationId = crypto.createHash('sha256')
				.update(`${signal.signalId}|${target.channel}|${target.id}`)
				.digest('hex');
			let reserved;
			try {
				reserved = await this.deps.reserve(reservationId, {
					signalId: signal.signalId,
					channel: target.channel,
					recipientHash: crypto.createHash('sha256').update(String(target.id)).digest('hex'),
				});
			} catch (error) {
				this.counters.reservationErrors += 1;
				console.warn(`[UtBotAlertService] Reservation failed for ${signal.signalId}; skipping send: ${error && error.message}`);
				continue;
			}
			if (!reserved) {
				this.counters.duplicates += 1;
				continue;
			}
			try {
				const results = await this.deps.sendWithNotificationRouting(
					notificationManager,
					{ text, source: 'ut-bot', category: 'ut-bot', symbol: signal.symbol, idempotencyKey: reservationId },
					{ channels: [target.channel], destinations: { [target.field]: [target.id] } },
				);
				const ok = Array.isArray(results) && results.some((r) => r && r.success);
				if (ok) this.counters.delivered += 1;
				else this.counters.deliveryFailures += 1;
			} catch (error) {
				this.counters.deliveryFailures += 1;
				console.warn(`[UtBotAlertService] Delivery failed for ${signal.signalId}: ${error && error.message}`);
			}
		}
	}

	async runOnce() {
		// Track every sweep as the active run (also when invoked directly,
		// not via _schedule) so shutdown drain waits for publications it
		// queues (Codex P2 on PR #1610).
		const runPromise = this._runOnceImpl();
		this.activeRun = runPromise;
		runPromise.finally(() => {
			if (this.activeRun === runPromise) this.activeRun = null;
		});
		return runPromise;
	}

	async _runOnceImpl() {
		if (!this.isEnabled()) return [];
		this.counters.ticks += 1;
		this.lastRunAt = new Date(this.deps.now()).toISOString();
		const results = [];
		// Sequential: bounded allowlist keeps provider fan-out to one call at a time.
		for (const symbol of this.getSymbols()) {
			try {
				results.push(await this.evaluateSymbol(symbol));
			} catch (error) {
				console.error(`[UtBotAlertService] Unexpected error for ${symbol}: ${error && error.message}`);
				results.push({ symbol, status: 'error' });
			}
		}
		// Expiry materialization is optional side work too: tracked in the
		// background so a stalled sweep cannot hold up the poll cadence.
		this._trackBackgroundPublish((async () => {
			try {
				await this.deps.sweepWatchlistExpirations();
			} catch {
				// Fail-open: never blocks the sweep.
			}
		})());
		this.lastRunCompletedAt = new Date(this.deps.now()).toISOString();
		return results;
	}

	startWorker(options = {}) {
		const source = options.source === 'worker' ? 'worker' : 'web';
		if (this.getWorkerRole() !== source) return false;
		if (this.running) return true;
		this.running = true;
		this._schedule(0);
		console.log(`[UtBotAlertService] Worker started (enabled=${this.isEnabled()}, mode=${this.getMode()})`);
		return true;
	}

	_schedule(delayMs) {
		if (!this.running) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(async () => {
			if (!this.running) return;
			try {
				this.activeRun = this.runOnce();
				await this.activeRun;
			} catch (error) {
				console.error('[UtBotAlertService] Run failed:', error && error.message);
			} finally {
				this.activeRun = null;
				this._schedule(this.getPollIntervalMs());
			}
		}, delayMs);
		if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
	}

	async stopWorker(options = {}) {
		this.running = false;
		clearTimeout(this.timer);
		this.timer = null;
		if (!options.drain) return;
		const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30000;
		const deadline = Date.now() + timeoutMs;
		const raceWithRemainingBudget = async (promise) => {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return;
			let t;
			try {
				await Promise.race([
					promise,
					new Promise((resolve) => {
						t = setTimeout(resolve, remaining);
						if (typeof t.unref === 'function') t.unref();
					}),
				]);
			} finally {
				clearTimeout(t);
			}
		};
		// Phase 1: let the in-flight sweep finish queueing its publications
		// (Codex P2 on PR #1610: capturing the background set before the
		// active run settles misses tasks it adds afterwards).
		if (this.activeRun) {
			await raceWithRemainingBudget(this.activeRun.catch(() => undefined));
		}
		// Phase 2: drain whatever the finished sweep queued, within the
		// remaining shutdown budget.
		while (this.backgroundPublishes.size > 0 && Date.now() < deadline) {
			const pending = [...this.backgroundPublishes];

			await raceWithRemainingBudget(Promise.allSettled(pending));
		}
	}

	getStatus() {
		const symbols = {};
		for (const symbol of this.getSymbols()) {
			const { lastEvaluatedCloseTimeMs, ...rest } = this._state(symbol);
			symbols[symbol] = rest;
		}
		const destinations = this.getDestinations();
		return {
			enabled: this.isEnabled(),
			running: this.running,
			mode: this.getMode(),
			workerRole: this.getWorkerRole(),
			venue: VENUE,
			timeframe: TIMEFRAME,
			indicatorSource: INDICATOR_SOURCE,
			pollIntervalMs: this.getPollIntervalMs(),
			warmupCandles: this.getWarmupCandles(),
			destinationCounts: {
				telegram: (destinations.telegramChatIds || []).length,
				whatsapp: (destinations.whatsappChatIds || []).length,
			},
			lastRunAt: this.lastRunAt,
			lastRunCompletedAt: this.lastRunCompletedAt,
			counters: JSON.parse(JSON.stringify(this.counters)),
			symbols,
		};
	}
}

const utBotAlertService = new UtBotAlertService();

module.exports = {
	UtBotAlertService,
	utBotAlertService,
	FOUR_HOURS_MS,
	RESERVATION_COLLECTION,
	normalizeKlines,
};
