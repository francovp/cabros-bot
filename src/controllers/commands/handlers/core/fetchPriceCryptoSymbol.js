'use strict';

const { round10 } = require('../../../helpers');
const { MainClient } = require('binance');
const sentryService = require('../../../../services/monitoring/SentryService');
const equityMarketDataService = require('../../../../services/storage/EquityMarketDataService');
const priceQuoteCache = require('../../../../services/cache/PriceQuoteCache');
const { getRuntimeConfig } = require('../../../../services/remoteConfig/RemoteConfigService');

function resolveBinanceBaseUrl() {
	const configured = process.env.BINANCE_DATA_BASE_URL;
	if (typeof configured === 'string' && configured.trim() !== '') {
		const trimmed = configured.trim();
		if (/^https?:\/\//i.test(trimmed)) {
			return trimmed;
		}
		console.warn(
			`[fetchPriceCryptoSymbol] Ignoring BINANCE_DATA_BASE_URL="${configured}" — must be an http(s) URL. Falling back to https://api.binance.com.`,
		);
	}
	return 'https://api.binance.com';
}

function buildPriceClientOptions() {
	const clientOptions = {
		// Optional (default: false) - when true, response strings are parsed to floats (only for known keys).
		beautifyResponses: true,
	};
	const baseUrl = resolveBinanceBaseUrl();
	if (baseUrl) {
		clientOptions.baseUrl = baseUrl;
	}
	return clientOptions;
}

let priceClient;
const timedPriceClients = new Map();
function getPriceClient(timeoutMs) {
	if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
		const options = buildPriceClientOptions();
		const key = `${options.baseUrl || ''}|${timeoutMs}`;
		let client = timedPriceClients.get(key);
		if (!client) {
			if (timedPriceClients.size >= 16) {
				timedPriceClients.clear();
			}
			client = new MainClient(options, { timeout: timeoutMs });
			timedPriceClients.set(key, client);
		}
		return client;
	}
	if (!priceClient) {
		priceClient = new MainClient(buildPriceClientOptions());
	}
	return priceClient;
}

const CRYPTO_QUOTE_SUFFIXES = ['USDT', 'USDC', 'BUSD', 'FDUSD', 'TUSD', 'BTC', 'ETH', 'BNB'];
const FOREX_PAIRS = new Set(['USDCLP', 'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD']);
const MAX_BATCH_SYMBOLS = 10;
const DEFAULT_LOOKUP_TIMEOUT_MS = 5000;
const MAX_EQUITY_LOOKUP_TIMEOUT_MS = 30000;
// Stay below Telegraf's default 90s handlerTimeout so serialized equity batches return partial results cleanly.
const MAX_BATCH_DEADLINE_MS = 75000;

function createTimeoutError(symbol) {
	const error = new Error(`No se pudo obtener el precio de ${symbol} (tiempo de espera agotado).`);
	error.userMessage = error.message;
	error.isUserFriendly = false;
	error.code = 'ETIMEDOUT';
	return error;
}

function stripTrailingTimeframeSuffixes(value) {
	let cleaned = String(value || '').trim();
	while (cleaned.endsWith(')')) {
		const openIdx = cleaned.lastIndexOf('(');
		if (openIdx === -1) break;
		const inner = cleaned.slice(openIdx + 1, -1);
		if (!/^[A-Za-z0-9]+$/.test(inner)) break;
		cleaned = cleaned.slice(0, openIdx).trimEnd();
	}
	return cleaned;
}

/**
 * Parse a free-form input string into a deduplicated, order-preserving list
 * of trimmed symbol tokens. Supports comma- and whitespace-separated input,
 * stripping trailing parenthesized timeframe suffixes (e.g. `TSLA (1D)` -> `TSLA`)
 * instead of splitting them into separate symbols.
 *
 * @param {string|null|undefined} rawInput
 * @returns {string[]}
 */
function parseSymbolList(rawInput) {
	if (typeof rawInput !== 'string' || rawInput.trim() === '') {
		return [];
	}
	const seen = new Set();
	const out = [];
	for (const segment of rawInput.split(',')) {
		const trimmedSegment = segment.trim();
		if (trimmedSegment === '') continue;
		let hasSymbolInSegment = false;
		for (const token of trimmedSegment.split(/\s+/)) {
			const stripped = stripTrailingTimeframeSuffixes(token);
			if (hasSymbolInSegment && stripped === '') {
				continue;
			}
			const canonical = stripped !== '' ? stripped : token;
			const upper = canonical.toUpperCase();
			hasSymbolInSegment = true;
			if (seen.has(upper)) continue;
			seen.add(upper);
			out.push(upper);
		}
	}
	return out;
}

function runWithDeadline(promiseOrFactory, timeoutMs, symbol) {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return typeof promiseOrFactory === 'function' ? promiseOrFactory(undefined) : promiseOrFactory;
	}
	const controller = typeof promiseOrFactory === 'function' ? new AbortController() : null;
	const targetPromise = typeof promiseOrFactory === 'function'
		? promiseOrFactory(controller.signal)
		: promiseOrFactory;
	Promise.resolve(targetPromise).catch(() => {});
	let timerId;
	const timeoutPromise = new Promise((_, reject) => {
		timerId = setTimeout(() => {
			if (controller) {
				controller.abort();
			}
			reject(createTimeoutError(symbol));
		}, timeoutMs);
		if (typeof timerId.unref === 'function') {
			timerId.unref();
		}
	});
	return Promise.race([targetPromise, timeoutPromise]).finally(() => {
		if (timerId !== undefined) {
			clearTimeout(timerId);
		}
	});
}

function formatTickerPrice(value) {
	const price = Number(value);
	if (!Number.isFinite(price) || price <= 0) throw new Error('Invalid 24h ticker payload');
	return price >= 1 ? round10(price, -2) : price;
}

function formatCryptoTicker(ticker, symbol) {
	const hasValue = (value) => value !== null && value !== undefined
		&& (typeof value !== 'string' || value.trim() !== '');
	if (!hasValue(ticker?.priceChangePercent) || !hasValue(ticker?.quoteVolume)) {
		throw new Error('Invalid 24h ticker payload');
	}

	const changePercent = Number(ticker?.priceChangePercent);
	const highPrice = formatTickerPrice(ticker?.highPrice);
	const lowPrice = formatTickerPrice(ticker?.lowPrice);
	const quoteVolume = Number(ticker?.quoteVolume);
	if (
		!Number.isFinite(changePercent)
		|| !Number.isFinite(quoteVolume)
		|| quoteVolume < 0
		|| lowPrice > highPrice
	) {
		throw new Error('Invalid 24h ticker payload');
	}

	const direction = changePercent > 0 ? '▲ ' : changePercent < 0 ? '▼ ' : '';
	const sign = changePercent > 0 ? '+' : '';
	const quoteAsset = CRYPTO_QUOTE_SUFFIXES.find((quote) => symbol?.endsWith(quote)) || '';
	return {
		changePercent,
		highPrice,
		lowPrice,
		quoteVolume,
		message: `24h: ${direction}${sign}${changePercent.toFixed(2)}% | Rango: ${lowPrice} – ${highPrice}\nVol: ${new Intl.NumberFormat('en-US', {
			notation: 'compact',
			maximumFractionDigits: 1,
		}).format(quoteVolume)}${quoteAsset ? ` ${quoteAsset}` : ''}`,
	};
}

function classifyPriceQuery(rawInput) {
	if (!rawInput || typeof rawInput !== 'string' || rawInput.trim() === '') {
		return { valid: false, error: 'missing_symbol' };
	}

	const input = rawInput.trim();
	const colonIdx = input.indexOf(':');
	let exchange = null;
	let symbol = input;

	if (colonIdx !== -1) {
		exchange = input.slice(0, colonIdx).trim().toUpperCase();
		symbol = input.slice(colonIdx + 1).trim().toUpperCase();
	} else {
		symbol = input.toUpperCase();
	}

	// Remove trailing timeframe suffix like (D) or (1h) if present (linear scan, no ReDoS)
	symbol = stripTrailingTimeframeSuffixes(symbol);
	if (!symbol) {
		return { valid: false, error: 'missing_symbol' };
	}

	if (exchange) {
		if (exchange === 'BINANCE' || exchange === 'BYBIT' || exchange === 'COINBASE' || exchange === 'OKX' || exchange === 'KRAKEN') {
			return { valid: true, assetClass: 'crypto', exchange: 'BINANCE', symbol };
		}
		if (equityMarketDataService.isSupportedExchange(exchange)) {
			return {
				valid: true,
				assetClass: 'equity',
				exchange: equityMarketDataService.normalizeExchange(exchange),
				symbol,
			};
		}
		return {
			valid: true,
			assetClass: 'unsupported',
			exchange,
			symbol,
			reason: `Exchange ${exchange} no soportado para consulta de precios.`,
		};
	}

	// Bare symbols (no exchange prefix)
	const cleanSlashSymbol = symbol.replace('/', '');
	if (CRYPTO_QUOTE_SUFFIXES.some(suffix => symbol.endsWith(`/${suffix}`) || (symbol.length > 4 && symbol.endsWith(suffix)))) {
		return { valid: true, assetClass: 'crypto', exchange: 'BINANCE', symbol: cleanSlashSymbol };
	}

	if (FOREX_PAIRS.has(cleanSlashSymbol) || symbol.includes('/')) {
		return { valid: true, assetClass: 'equity', exchange: 'FX_IDC', symbol };
	}

	if (symbol === 'SPX' || symbol === 'NDX') {
		return { valid: true, assetClass: 'equity', exchange: 'SPCFD', symbol };
	}

	// Typical stock ticker (1-6 alphanumeric characters)
	if (/^[A-Z0-9._-]{1,6}$/.test(symbol)) {
		return { valid: true, assetClass: 'equity', exchange: null, symbol };
	}

	// Fallback to crypto
	return { valid: true, assetClass: 'crypto', exchange: 'BINANCE', symbol };
}

function parseVerifiedObservedAt(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		const ms = value < 1e12 ? value * 1000 : value;
		const date = new Date(ms);
		return Number.isFinite(date.getTime()) ? date.toISOString() : null;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed && /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
			const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
			const date = new Date(normalized);
			return Number.isFinite(date.getTime()) ? date.toISOString() : null;
		}
	}
	return null;
}

function normalizeObservedAtRaw(value) {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed || null;
	}
	if (typeof value === 'number' && Number.isFinite(value)) {
		return String(value);
	}
	return null;
}

async function fetchCryptoPrice(symbol, options = {}) {
	const { parentSpan } = options;

	const cached = options.useCache === true && priceQuoteCache.get(priceQuoteCache.PROVIDERS.CRYPTO, symbol);
	if (cached) {
		return cached;
	}

	const priceFetchSpan = sentryService.startInactiveSpan({
		name: 'binance.get_avg_price',
		op: 'http.client',
		onlyIfParent: true,
		parentSpan,
		attributes: {
			'provider.name': 'binance',
			'provider.operation': 'getAvgPrice',
			'crypto.symbol': symbol || 'missing',
			'cache.hit': false,
		},
	});

	const startMs = Date.now();
	try {
		const avgPriceClient = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? getPriceClient(options.timeoutMs)
			: getPriceClient();
		const data = await avgPriceClient.getAvgPrice({ symbol });
		const fetchedAt = new Date().toISOString();
		const intervalMinutes = Number.isInteger(data.mins) && data.mins > 0 ? data.mins : null;
		const observedAt = parseVerifiedObservedAt(data.closeTime);
		const observedAtRaw = normalizeObservedAtRaw(data.closeTime);
		const price = data.price >= 1 ? round10(data.price, -2) : data.price;
		let ticker;
		const configuredTickerTimeoutMs = getRuntimeConfig().BINANCE_FETCH_TIMEOUT_MS;
		const hasCallerTimeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0;
		const remainingBudgetMs = hasCallerTimeout
			? options.timeoutMs - (Date.now() - startMs) - 25
			: configuredTickerTimeoutMs;
		if (remainingBudgetMs > 0) {
			const tickerTimeoutMs = hasCallerTimeout && Number.isFinite(configuredTickerTimeoutMs) && configuredTickerTimeoutMs > 0
				? Math.min(configuredTickerTimeoutMs, remainingBudgetMs)
				: remainingBudgetMs;
			const tickerSpan = sentryService.startInactiveSpan({
				name: 'binance.get_24hr_change_statistics',
				op: 'http.client',
				onlyIfParent: true,
				parentSpan,
				attributes: {
					'provider.name': 'binance',
					'provider.operation': 'get24hrChangeStatistics',
					'crypto.symbol': symbol || 'missing',
				},
			});
			try {
				const tickerClient = new MainClient(buildPriceClientOptions(), {
					timeout: tickerTimeoutMs,
				});
				const tickerPromise = tickerClient.get24hrChangeStatistics({ symbol });
				const rawTicker = hasCallerTimeout
					? await runWithDeadline(tickerPromise, tickerTimeoutMs, symbol)
					: await tickerPromise;
				ticker = formatCryptoTicker(rawTicker, symbol);
			} catch (error) {
				console.warn('Unable to enrich Binance price with 24h ticker:', error.message);
			} finally {
				sentryService.endSpan(tickerSpan);
			}
		}

		const baseMessage = `Precio de ${symbol} es ${price}`;
		const quote = {
			symbol,
			price,
			assetClass: 'crypto',
			source: 'binance',
			measurementType: 'average_price',
			observedAt,
			observedAtRaw,
			fetchedAt,
			...(intervalMinutes !== null ? { intervalMinutes } : {}),
			...(ticker ? {
				changePeriod: '24h',
				changePercent24h: ticker.changePercent,
				highPrice24h: ticker.highPrice,
				lowPrice24h: ticker.lowPrice,
				quoteVolume24h: ticker.quoteVolume,
			} : {
				changePeriod: null,
			}),
			message: ticker ? `${baseMessage}\n${ticker.message}` : baseMessage,
		};
		if (options.useCache === true) priceQuoteCache.set(priceQuoteCache.PROVIDERS.CRYPTO, symbol, quote);
		return quote;
	} catch (e) {
		console.error('Error fetching symbol price from Binance:', e);
		const isInvalidSymbol = (e && e.code === -1121) || (e && e.message && /invalid symbol/i.test(e.message));
		const errorMessage = isInvalidSymbol
			? `No se encontró el símbolo ${symbol} en Binance.`
			: `No se pudo obtener el precio de ${symbol} en Binance.`;
		const error = new Error(errorMessage);
		error.userMessage = errorMessage;
		error.originalError = e;
		error.isUserFriendly = isInvalidSymbol;
		throw error;
	} finally {
		sentryService.endSpan(priceFetchSpan);
	}
}

async function fetchEquityPrice(symbol, exchange, options = {}) {
	const status = equityMarketDataService.getStatus();
	if (!status.enabled) {
		const error = new Error('El servicio de datos de acciones no está habilitado.');
		error.userMessage = 'El servicio de datos de acciones no está habilitado.';
		error.isUserFriendly = true;
		throw error;
	}

	if (!status.configured) {
		const error = new Error('El proveedor de datos de acciones no está configurado.');
		error.userMessage = 'El proveedor de datos de acciones no está configurado.';
		error.isUserFriendly = true;
		throw error;
	}

	const cacheKey = `${symbol}:${exchange || 'default'}`;
	const cached = options.useCache === true && priceQuoteCache.get(priceQuoteCache.PROVIDERS.EQUITY, cacheKey);
	if (cached) {
		return cached;
	}

	const { parentSpan, timeoutMs, signal } = options;
	const priceFetchSpan = sentryService.startInactiveSpan({
		name: 'twelve_data.get_quote',
		op: 'http.client',
		onlyIfParent: true,
		parentSpan,
		attributes: {
			'provider.name': 'twelve-data',
			'provider.operation': 'getQuote',
			'equity.symbol': symbol || 'missing',
			'equity.exchange': exchange || 'default',
			'cache.hit': false,
		},
	});

	const startTime = Date.now();
	try {
		const quote = await equityMarketDataService.getQuote({
			symbol,
			exchange,
			timeoutMs,
			...(signal ? { signal } : {}),
		});
		const fetchedAt = new Date().toISOString();
		const isMarketOpen = typeof quote.isMarketOpen === 'boolean' ? quote.isMarketOpen : null;
		const observedAtRaw = normalizeObservedAtRaw(quote.datetime);
		const observedAt = parseVerifiedObservedAt(quote.datetime);
		const price = quote.price >= 1 ? round10(quote.price, -2) : quote.price;
		let changeStr = '';
		if (quote.percentChange !== null && quote.percentChange !== undefined) {
			const sign = quote.percentChange > 0 ? '+' : '';
			changeStr = ` (${sign}${quote.percentChange.toFixed(2)}%)`;
		}
		const message = `Precio de ${quote.symbol} es ${price}${changeStr}`;
		const result = {
			symbol: quote.symbol,
			name: quote.name,
			exchange: quote.exchange,
			currency: quote.currency,
			price,
			change: quote.change,
			percentChange: quote.percentChange,
			assetClass: 'equity',
			source: 'twelve-data',
			measurementType: 'quote',
			observedAt,
			observedAtRaw,
			fetchedAt,
			isMarketOpen,
			changePeriod: null,
			message,
		};
		if (options.useCache === true) priceQuoteCache.set(priceQuoteCache.PROVIDERS.EQUITY, cacheKey, result);
		return result;
	} catch (e) {
		if (signal && signal.aborted) {
			const timeoutError = new Error(`No se pudo obtener el precio de ${symbol} (tiempo de espera agotado).`);
			timeoutError.userMessage = timeoutError.message;
			timeoutError.originalError = e;
			timeoutError.isUserFriendly = false;
			throw timeoutError;
		}
		const durationMs = Date.now() - startTime;
		console.error('Error fetching equity quote from Twelve Data:', e);
		sentryService.captureExternalFailure({
			channel: 'telegram',
			feature: 'price-command',
			external: {
				provider: 'twelve-data',
				attemptCount: 1,
				durationMs,
				lastErrorMessage: e.message,
				lastErrorCode: e.reason || e.code,
			},
			extra: {
				command: 'getPrice',
				symbol,
				exchange,
			},
		});

		let userMessage = `No se pudo obtener el precio de ${symbol} en Twelve Data.`;
		let isUserFriendly = false;
		if (e.reason === equityMarketDataService.REASONS.TIMEOUT) {
			userMessage = `No se pudo obtener el precio de ${symbol} (tiempo de espera agotado).`;
		} else if (e.reason === equityMarketDataService.REASONS.RATE_LIMITED) {
			userMessage = `No se pudo obtener el precio de ${symbol} (límite de peticiones alcanzado).`;
		} else if (e.reason === equityMarketDataService.REASONS.NO_DATA || e.reason === equityMarketDataService.REASONS.INVALID_RESPONSE) {
			userMessage = `No se encontró información de precio para el símbolo ${symbol}.`;
			isUserFriendly = true;
		}

		const error = new Error(userMessage);
		error.userMessage = userMessage;
		error.originalError = e;
		error.isUserFriendly = isUserFriendly;
		throw error;
	} finally {
		sentryService.endSpan(priceFetchSpan);
	}
}

const fetchSymbolPrice = async (context, options = {}) => {
	const text = (context && context.message && context.message.text) || '';
	const messageSplited = text.trim().split(/\s+/);
	const fallbackArg = messageSplited.slice(1).join(' ');
	const parsedFallback = typeof options.rawSymbol === 'string' ? [] : parseSymbolList(fallbackArg);
	if (typeof options.rawSymbol !== 'string' && parsedFallback.length > 1) {
		const error = new Error('Por favor indica un solo símbolo. Ejemplo: /precio BTCUSDT o /precio NVDA');
		error.userMessage = error.message;
		error.isUserFriendly = true;
		throw error;
	}
	const rawSymbol = typeof options.rawSymbol === 'string'
		? options.rawSymbol
		: (parsedFallback[0] || messageSplited[1] || '');

	const classification = classifyPriceQuery(rawSymbol);
	if (!classification.valid) {
		const error = new Error('Por favor indica un símbolo. Ejemplo: /precio BTCUSDT o /precio NVDA');
		error.userMessage = 'Por favor indica un símbolo. Ejemplo: /precio BTCUSDT o /precio NVDA';
		error.isUserFriendly = true;
		throw error;
	}

	if (classification.assetClass === 'unsupported') {
		const error = new Error(classification.reason);
		error.userMessage = classification.reason;
		error.isUserFriendly = true;
		throw error;
	}

	if (classification.assetClass === 'equity') {
		return fetchEquityPrice(classification.symbol, classification.exchange, { ...options, useCache: true });
	}

	return fetchCryptoPrice(classification.symbol, { ...options, useCache: true });
};

/**
 * Fetch prices for a batch of symbols in parallel. Each entry resolves
 * independently — a failure in one entry does not reject the whole call.
 * Returns an array of result objects in the same order as `symbols`.
 *
 * @param {string[]} symbols - Pre-validated, deduplicated, uppercase symbols
 * @param {object} [options] - Forwarded to fetchCryptoPrice/fetchEquityPrice
 * @returns {Promise<Array<{symbol: string, success: boolean, ...}>>}
 */
async function fetchSymbolsPrices(symbols, options = {}) {
	if (!Array.isArray(symbols) || symbols.length === 0) {
		return [];
	}
	if (symbols.length > MAX_BATCH_SYMBOLS) {
		const error = new Error(
			`Máximo ${MAX_BATCH_SYMBOLS} símbolos por consulta. Recibidos: ${symbols.length}.`,
		);
		error.userMessage = `Máximo ${MAX_BATCH_SYMBOLS} símbolos por consulta. Recibidos: ${symbols.length}.`;
		error.isUserFriendly = true;
		throw error;
	}

	const configuredCryptoTimeout = Number(getRuntimeConfig?.()?.BINANCE_FETCH_TIMEOUT_MS);
	const defaultCryptoTimeoutMs = Number.isFinite(configuredCryptoTimeout) && configuredCryptoTimeout > 0
		? configuredCryptoTimeout
		: DEFAULT_LOOKUP_TIMEOUT_MS;
	const cryptoTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? options.timeoutMs
		: defaultCryptoTimeoutMs;

	const equityStatus = typeof equityMarketDataService.getStatus === 'function'
		? equityMarketDataService.getStatus()
		: {};
	const baseEquityTimeoutMs = Number.isFinite(equityStatus?.timeoutMs) && equityStatus.timeoutMs > 0
		? equityStatus.timeoutMs
		: DEFAULT_LOOKUP_TIMEOUT_MS;
	const equityRpm = Number.isFinite(equityStatus?.rpm) && equityStatus.rpm > 0
		? equityStatus.rpm
		: 0;
	const equitySpacingMs = equityRpm > 0 ? Math.ceil(60000 / equityRpm) : 0;
	const equityTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? options.timeoutMs
		: Math.min(MAX_EQUITY_LOOKUP_TIMEOUT_MS, baseEquityTimeoutMs + equitySpacingMs);

	const batchDeadlineMs = Number.isFinite(options.batchTimeoutMs) && options.batchTimeoutMs > 0
		? options.batchTimeoutMs
		: MAX_BATCH_DEADLINE_MS;
	const batchDeadlineAtMs = Date.now() + batchDeadlineMs;

	const useCache = options.useCache !== false;
	let equityQueue = Promise.resolve();
	const settled = await Promise.allSettled(
		symbols.map(async (raw) => {
			const classification = classifyPriceQuery(raw);
			if (!classification.valid) {
				const err = new Error('Símbolo inválido');
				err.userMessage = `Símbolo inválido: ${raw}`;
				err.isUserFriendly = true;
				throw err;
			}
			if (classification.assetClass === 'unsupported') {
				const err = new Error(classification.reason);
				err.userMessage = classification.reason;
				err.isUserFriendly = true;
				throw err;
			}
			if (classification.assetClass === 'equity') {
				if (useCache && equityStatus?.enabled && equityStatus?.configured) {
					const cacheKey = `${classification.symbol}:${classification.exchange || 'default'}`;
					const cachedEquity = priceQuoteCache.get(priceQuoteCache.PROVIDERS.EQUITY, cacheKey);
					if (cachedEquity) {
						return cachedEquity;
					}
				}
				// Serialize uncached equity entries locally under an overall batch deadline (< Telegraf's 90s handlerTimeout),
				// propagating AbortSignal so expired/queued entries cancel their pacing slot & HTTP request.
				const result = equityQueue.then(() => {
					const remainingBatchMs = batchDeadlineAtMs - Date.now();
					if (remainingBatchMs <= 0) {
						return Promise.reject(createTimeoutError(classification.symbol));
					}
					const entryTimeoutMs = Math.min(equityTimeoutMs, remainingBatchMs);
					return runWithDeadline(
						(signal) => fetchEquityPrice(classification.symbol, classification.exchange, {
							...options,
							useCache,
							timeoutMs: entryTimeoutMs,
							...(signal ? { signal } : {}),
						}),
						entryTimeoutMs,
						classification.symbol,
					);
				});
				equityQueue = result.catch(() => {});
				return result;
			}
			const remainingBatchMs = batchDeadlineAtMs - Date.now();
			if (remainingBatchMs <= 0) {
				return Promise.reject(createTimeoutError(classification.symbol));
			}
			const entryCryptoTimeoutMs = Math.min(cryptoTimeoutMs, remainingBatchMs);
			return runWithDeadline(
				fetchCryptoPrice(classification.symbol, {
					...options,
					useCache,
					timeoutMs: entryCryptoTimeoutMs,
				}),
				entryCryptoTimeoutMs,
				classification.symbol,
			);
		}),
	);

	return symbols.map((raw, idx) => {
		const outcome = settled[idx];
		if (outcome.status === 'fulfilled') {
			return { ...outcome.value, success: true };
		}
		const err = outcome.reason || new Error('Unknown error');
		if (!err.isUserFriendly) {
			sentryService.captureRuntimeError({
				channel: 'telegram',
				error: err,
				extra: {
					command: 'getPrice',
					symbol: raw,
					batchSize: symbols.length,
				},
			});
		}
		return {
			symbol: raw,
			assetClass: 'unknown',
			success: false,
			error: err.userMessage || err.message || String(err),
			isUserFriendly: err.isUserFriendly === true,
		};
	});
}

module.exports = {
	classifyPriceQuery,
	fetchCryptoPrice,
	fetchEquityPrice,
	fetchSymbolPrice,
	fetchSymbolsPrices,
	parseSymbolList,
	parseVerifiedObservedAt,
	normalizeObservedAtRaw,
	MAX_BATCH_SYMBOLS,
	MAX_BATCH_DEADLINE_MS,
};
