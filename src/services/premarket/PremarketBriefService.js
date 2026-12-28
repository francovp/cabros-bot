'use strict';

const crypto = require('node:crypto');
const admin = require('firebase-admin');
const { resolveSymbolQuery } = require('../symbols/aliasResolver');
const {
	classifyPriceQuery,
	fetchCryptoPrice,
	fetchEquityPrice,
} = require('../../controllers/commands/handlers/core/fetchPriceCryptoSymbol');
const { tradingViewMcpService } = require('../tradingview/TradingViewMcpService');
const { nativeMarketAnalysisService } = require('../marketData/NativeMarketAnalysisService');
const { resolveProviderMode } = require('../marketData/capabilityMatrix');
const newsAnalysisStorageService = require('../storage/NewsAnalysisStorageService');
const { isFirestoreConfigured } = require('../storage/firestoreConfig');
const { initializeFirebaseAdminApp } = require('../storage/firebaseAdminCredentials');
const { fireAndForget } = require('../../lib/fireAndForget');
const { stripUndefinedFieldsDeep } = require('../storage/NewsAnalysisStorageService');

const COLLECTION_NAME = 'premarketBrief';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAILY_LIMIT = 3;
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_SYMBOLS_PER_REQUEST = 50;
const MAX_SYMBOLS_PER_MESSAGE = 20;
const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
const MAX_CACHE_ENTRIES = 500;
const MAX_QUOTA_BUCKETS = 10_000;

const SPECIAL_CHARS_PATTERN = /([_*[\]()~`>#+\-=|{}.!\\])/g;

function escapeMarkdownV2(value) {
	return String(value == null ? '' : value).replace(SPECIAL_CHARS_PATTERN, '\\$1');
}

function getDailyLimit() {
	const envRaw = process.env.PREMARKET_DAILY_LIMIT;
	if (envRaw !== undefined && envRaw !== '') {
		const parsed = Number.parseInt(envRaw, 10);
		if (Number.isInteger(parsed) && parsed > 0 && parsed <= 100) {
			return parsed;
		}
	}
	return DEFAULT_DAILY_LIMIT;
}

function parseSymbolsInput(input) {
	let rawTokens = [];
	if (Array.isArray(input)) {
		rawTokens = input.flatMap((item) => String(item || '').split(/[\s,]+/));
	} else if (typeof input === 'string') {
		rawTokens = input.split(/[\s,]+/);
	} else {
		return [];
	}

	const seen = new Set();
	const results = [];
	for (const token of rawTokens) {
		const trimmed = token.trim();
		if (!trimmed) continue;
		const resolved = resolveSingleSymbol(trimmed);
		const dedupKey = (resolved.canonical || resolved.requested).toUpperCase();
		if (seen.has(dedupKey)) continue;
		seen.add(dedupKey);
		results.push(resolved);
		if (results.length >= MAX_SYMBOLS_PER_REQUEST) break;
	}
	return results;
}

function resolveSingleSymbol(raw) {
	const trimmed = String(raw || '').trim();
	const aliasResult = resolveSymbolQuery(trimmed);
	const topMatch = aliasResult && Array.isArray(aliasResult.matches) && aliasResult.matches.length > 0
		? aliasResult.matches[0]
		: null;
	const aliasMatch = topMatch && topMatch.matchType === 'exact' ? topMatch : null;
	const canonicalInput = aliasMatch
		? `${aliasMatch.exchange}:${aliasMatch.symbol}`
		: trimmed;

	const classification = classifyPriceQuery(canonicalInput);
	const colonIdx = canonicalInput.indexOf(':');
	const explicitExchange = colonIdx > 0 ? canonicalInput.slice(0, colonIdx).trim().toUpperCase() : null;
	const explicitSymbol = colonIdx > 0 ? canonicalInput.slice(colonIdx + 1).trim().toUpperCase() : null;

	let exchange = explicitExchange || (classification && classification.exchange ? classification.exchange : null);
	const symbol = explicitSymbol || (classification && classification.symbol ? classification.symbol : trimmed.toUpperCase());
	const assetClass = (aliasMatch && aliasMatch.assetClass)
		|| (classification && classification.assetClass)
		|| 'unknown';

	if (!exchange) {
		if (assetClass === 'crypto') {
			exchange = 'BINANCE';
		} else if (assetClass === 'equity') {
			exchange = 'NASDAQ';
		}
	}

	const canonical = exchange ? `${exchange}:${symbol}` : symbol;
	return {
		requested: trimmed,
		canonical,
		symbol,
		exchange,
		assetClass,
		priceAssetClass: (classification && classification.assetClass) || assetClass,
		aliasMatched: Boolean(aliasMatch),
		valid: Boolean(classification && classification.valid),
		reason: classification && classification.reason ? classification.reason : null,
	};
}

function buildCacheKey(resolvedSymbols, provider) {
	const normalized = resolvedSymbols
		.map((s) => s.canonical.toUpperCase())
		.sort()
		.join(',');
	return crypto.createHash('sha256').update(JSON.stringify(['v2', provider, normalized])).digest('hex');
}

function withSignalTimeout(promiseFn, timeoutMs, parentSignal) {
	const controller = new AbortController();
	const createAbortError = (msg) => {
		const err = new Error(msg);
		err.name = 'AbortError';
		err.code = 'TIMEOUT';
		return err;
	};

	if (parentSignal && parentSignal.aborted) {
		controller.abort();
		return Promise.reject(createAbortError('Premarket brief deadline exceeded'));
	}

	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (fn, val) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
			fn(val);
		};
		const onParentAbort = () => {
			controller.abort();
			finish(reject, createAbortError('Premarket brief deadline exceeded'));
		};
		const timer = setTimeout(() => {
			controller.abort();
			finish(reject, createAbortError('Premarket operation timed out'));
		}, timeoutMs);
		if (typeof timer.unref === 'function') timer.unref();
		if (parentSignal) {
			parentSignal.addEventListener('abort', onParentAbort, { once: true });
		}

		Promise.resolve()
			.then(() => promiseFn(controller.signal))
			.then((val) => finish(resolve, val), (err) => finish(reject, err));
	});
}

async function fetchSymbolPrice(resolved, signal) {
	const priceClass = resolved.priceAssetClass || resolved.assetClass;
	if (!resolved.valid || priceClass === 'unsupported') {
		return { available: false, reason: resolved.reason || 'Unsupported symbol' };
	}
	try {
		if (priceClass === 'equity') {
			const res = await withSignalTimeout(
				(sig) => fetchEquityPrice(resolved.symbol, resolved.exchange || undefined, { timeoutMs: 10_000, signal: sig }),
				10_000,
				signal,
			);
			return {
				available: true,
				price: res.price,
				change: res.change,
				percentChange: res.percentChange,
				currency: res.currency || 'USD',
				symbol: res.symbol,
				exchange: res.exchange,
			};
		}
		if (priceClass === 'crypto') {
			const res = await withSignalTimeout(
				() => fetchCryptoPrice(resolved.symbol, { timeoutMs: 10_000 }),
				10_000,
				signal,
			);
			return {
				available: true,
				price: res.price,
				percentChange: Number.isFinite(res.changePercent24h) ? res.changePercent24h : undefined,
				symbol: res.symbol,
			};
		}
		return { available: false, reason: `Live price unsupported for assetClass: ${resolved.assetClass}` };
	} catch (error) {
		return {
			available: false,
			reason: (error && (error.userMessage || error.message)) || 'Price unavailable',
		};
	}
}

function extractKeyLevels(analysis1D, analysis4h) {
	const support = [];
	const resistance = [];
	const pushFinite = (arr, val) => {
		const num = typeof val === 'string' && val.trim() ? Number(val) : val;
		if (Number.isFinite(num)) arr.push(num);
	};
	for (const payload of [analysis1D, analysis4h]) {
		if (!payload || typeof payload !== 'object') continue;
		const sr = payload.support_resistance || {};
		if (Array.isArray(sr.supports)) sr.supports.forEach((v) => pushFinite(support, v));
		if (Array.isArray(sr.resistances)) sr.resistances.forEach((v) => pushFinite(resistance, v));
		pushFinite(support, sr.nearest_support);
		pushFinite(support, sr.support_1);
		pushFinite(support, sr.support_2);
		pushFinite(support, sr.support);
		pushFinite(resistance, sr.nearest_resistance);
		pushFinite(resistance, sr.resistance_1);
		pushFinite(resistance, sr.resistance_2);
		pushFinite(resistance, sr.resistance);

		const levels = payload.key_levels || payload.keyLevels || payload.levels || {};
		if (Array.isArray(levels.support)) levels.support.forEach((v) => pushFinite(support, v));
		if (Array.isArray(levels.resistance)) levels.resistance.forEach((v) => pushFinite(resistance, v));
		pushFinite(support, payload.support);
		pushFinite(resistance, payload.resistance);
		const indicators = payload.indicators || {};
		pushFinite(support, indicators.S1);
		pushFinite(resistance, indicators.R1);
	}
	const uniqueSupport = [...new Set(support)].slice(0, 3);
	const uniqueResistance = [...new Set(resistance)].slice(0, 3);
	if (uniqueSupport.length === 0 && uniqueResistance.length === 0) {
		return { status: 'unavailable', support: [], resistance: [] };
	}
	return { status: 'available', support: uniqueSupport, resistance: uniqueResistance };
}

function normalizeBias(raw) {
	if (!raw || typeof raw !== 'string') return null;
	const lower = raw.toLowerCase();
	if (lower.includes('bull') || lower.includes('buy') || lower.includes('long') || lower.includes('alcista')) {
		return 'bullish';
	}
	if (lower.includes('bear') || lower.includes('sell') || lower.includes('short') || lower.includes('bajista')) {
		return 'bearish';
	}
	if (lower.includes('mixed')) {
		return 'mixed';
	}
	if (lower.includes('neutral') || lower.includes('sideways') || lower.includes('hold')) {
		return 'neutral';
	}
	return null;
}

function unavailableHtfDetails(reason = 'no_available_timeframes') {
	return {
		status: 'unavailable',
		source: 'unavailable',
		confidence: 'unknown',
		reason,
		partial: null,
		coverage: null,
		evaluated: null,
		total: null,
		missing: null,
		confirmedMultiTimeframe: false,
	};
}

function normalizeConfidence(raw) {
	if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 100) {
		return raw;
	}
	if (typeof raw !== 'string') return 'unknown';
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (lower === 'high' || lower === 'medium' || lower === 'low') return lower;
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const num = Number(trimmed);
		if (Number.isFinite(num) && num >= 0 && num <= 100) return num;
	}
	return 'unknown';
}

function toNonNegativeInt(raw) {
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
	return Number.isInteger(raw) ? raw : null;
}

function toUnitRatio(raw) {
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) return null;
	return raw;
}

function extractHtfAlignmentDetails(mtfPayload, analysis1D, analysis4h) {
	if (mtfPayload && typeof mtfPayload === 'object') {
		const alignObj = mtfPayload.alignment && typeof mtfPayload.alignment === 'object'
			? mtfPayload.alignment
			: null;
		const summaryObj = mtfPayload.summary && typeof mtfPayload.summary === 'object'
			? mtfPayload.summary
			: null;
		const candidates = [
			alignObj ? alignObj.status : mtfPayload.alignment,
			mtfPayload.overall_trend && typeof mtfPayload.overall_trend === 'object' ? mtfPayload.overall_trend.status : mtfPayload.overall_trend,
			mtfPayload.trend,
			mtfPayload.bias,
			mtfPayload.recommendation && typeof mtfPayload.recommendation === 'object' ? mtfPayload.recommendation.action : mtfPayload.recommendation,
			mtfPayload.summary,
		];
		let status = null;
		for (const candidate of candidates) {
			const normalized = normalizeBias(candidate);
			if (normalized) {
				status = normalized;
				break;
			}
		}
		if (status) {
			const evaluated = summaryObj ? toNonNegativeInt(summaryObj.evaluated) : null;
			const total = summaryObj ? toNonNegativeInt(summaryObj.total) : null;
			const missing = summaryObj ? toNonNegativeInt(summaryObj.missing) : null;
			const coverage = toUnitRatio(alignObj?.coverage ?? summaryObj?.coverage);
			const partial = typeof alignObj?.partial === 'boolean'
				? alignObj.partial
				: (evaluated !== null && total !== null && total > 0 ? evaluated > 0 && evaluated < total : null);
			const confidence = normalizeConfidence(alignObj?.confidence ?? mtfPayload.confidence);
			const reason = typeof alignObj?.reason === 'string' && alignObj.reason.trim()
				? alignObj.reason.trim()
				: null;

			let confirmedMultiTimeframe = typeof alignObj?.confirmedMultiTimeframe === 'boolean'
				? alignObj.confirmedMultiTimeframe
				: (typeof mtfPayload.confirmedMultiTimeframe === 'boolean' ? mtfPayload.confirmedMultiTimeframe : null);
			if (confirmedMultiTimeframe === true) {
				const hasEnoughEvaluated = evaluated === null || evaluated >= 2;
				const hasEnoughTotal = total === null || total >= 2;
				const isDirectional = status === 'bullish' || status === 'bearish';
				if (!hasEnoughEvaluated || !hasEnoughTotal || !isDirectional) {
					confirmedMultiTimeframe = false;
				}
			}

			return {
				status,
				source: 'multi_timeframe',
				confidence,
				reason,
				partial,
				coverage,
				evaluated,
				total,
				missing,
				confirmedMultiTimeframe,
			};
		}
	}

	const extractAnalysisBias = (payload) => {
		if (!payload || typeof payload !== 'object') return null;
		const rec = payload.recommendation && typeof payload.recommendation === 'object'
			? payload.recommendation.action
			: payload.recommendation;
		return normalizeBias(rec)
			|| normalizeBias(payload.market_structure && payload.market_structure.trend)
			|| normalizeBias(payload.trend)
			|| normalizeBias(payload.bias);
	};
	const bias1D = extractAnalysisBias(analysis1D);
	const bias4h = extractAnalysisBias(analysis4h);
	if (bias1D && bias4h) {
		const agreed = bias1D === bias4h;
		return {
			status: agreed ? bias1D : 'neutral',
			source: 'dual_timeframe_fallback',
			confidence: 'unknown',
			reason: agreed ? 'dual_timeframe_fallback' : 'conflicting_timeframe_signals',
			partial: false,
			coverage: 1,
			evaluated: 2,
			total: 2,
			missing: 0,
			confirmedMultiTimeframe: null,
		};
	}
	if (bias1D || bias4h) {
		return {
			status: bias1D || bias4h,
			source: 'single_timeframe_fallback',
			confidence: 'low',
			reason: 'single_timeframe_fallback',
			partial: true,
			coverage: 0.5,
			evaluated: 1,
			total: 2,
			missing: 1,
			confirmedMultiTimeframe: false,
		};
	}
	return unavailableHtfDetails();
}

function extractHtfAlignment(mtfPayload, analysis1D, analysis4h) {
	return extractHtfAlignmentDetails(mtfPayload, analysis1D, analysis4h).status;
}

function extractExpectedOpeningRange(analysis1D, analysis4h) {
	for (const payload of [analysis1D, analysis4h]) {
		if (!payload || typeof payload !== 'object') continue;
		if (payload.expected_opening_range && typeof payload.expected_opening_range === 'object') {
			return { status: 'available', ...payload.expected_opening_range };
		}
		const atrRaw = payload.indicators?.atr
			?? payload.indicators?.ATR
			?? (payload.atr && typeof payload.atr === 'object' ? payload.atr.value : payload.atr)
			?? payload.volatility?.atr;
		const atr = typeof atrRaw === 'string' && atrRaw.trim() ? Number(atrRaw) : atrRaw;
		if (Number.isFinite(atr) && atr > 0) {
			return { status: 'available', atr };
		}
	}
	return {
		status: 'unavailable',
		reason: 'No validated opening range calculation available.',
	};
}

function resolveAnalysisProvider() {
	const mode = resolveProviderMode();
	return mode === 'native'
		|| (mode === 'auto' && (!tradingViewMcpService.isEnabled() || tradingViewMcpService.isBreakerOpen()))
		? 'native' : 'tradingview';
}

async function fetchSymbolTradingView(resolved, signal, provider) {
	if (!resolved.exchange) {
		return { available: false };
	}

	const useNative = provider === 'native';

	const baseParams = { symbol: resolved.symbol, exchange: resolved.exchange, signal };
	const [res1D, res4h, resMtf] = useNative
		? await Promise.allSettled([
			nativeMarketAnalysisService.analyzeSymbol({ ...baseParams, timeframe: '1D' }),
			nativeMarketAnalysisService.analyzeSymbol({ ...baseParams, timeframe: '4h' }),
			nativeMarketAnalysisService.analyzeMultiTimeframe(baseParams),
		])
		: await Promise.allSettled([
			tradingViewMcpService.callCoinAnalysis({ ...baseParams, timeframe: '1D', providerMode: 'mcp' }),
			tradingViewMcpService.callCoinAnalysis({ ...baseParams, timeframe: '4h', providerMode: 'mcp' }),
			tradingViewMcpService.callMultiTimeframeAnalysis({ ...baseParams, providerMode: 'mcp' }),
		]);

	const analysis1D = res1D.status === 'fulfilled' && res1D.value?.supported !== false ? res1D.value : null;
	const analysis4h = res4h.status === 'fulfilled' && res4h.value?.supported !== false ? res4h.value : null;
	const mtf = resMtf.status === 'fulfilled' && resMtf.value?.supported !== false ? resMtf.value : null;

	if (!analysis1D && !analysis4h && !mtf) {
		return { available: false };
	}

	const htfDetails = extractHtfAlignmentDetails(mtf, analysis1D, analysis4h);
	return {
		available: true,
		provider: useNative ? 'native-market-analysis' : 'tradingview-mcp',
		keyLevels: extractKeyLevels(analysis1D, analysis4h),
		HTFAlignment: htfDetails.status,
		HTFAlignmentDetails: htfDetails,
		expectedOpeningRange: extractExpectedOpeningRange(analysis1D, analysis4h),
	};
}

async function fetchSymbolOvernightNews(resolved, signal) {
	if (!newsAnalysisStorageService.isEnabled()) {
		return [];
	}
	if (signal && signal.aborted) return [];
	const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
	try {
		const res = await withSignalTimeout(
			() => newsAnalysisStorageService.listAnalyses({
				symbol: resolved.symbol,
				from: cutoffIso,
				limit: 3,
			}),
			5_000,
			signal,
		);
		const items = Array.isArray(res && res.analyses) ? res.analyses : [];
		return items.slice(0, 3).map((item) => ({
			title: item.title || item.headline || item.summary || item.eventCategory || 'News update',
			eventCategory: item.eventCategory || null,
			sentiment: item.sentiment || null,
			createdAt: item.createdAt || null,
		}));
	} catch {
		return [];
	}
}

async function buildSymbolBrief(resolved, signal, provider) {
	const [price, tv, overnightNews] = await Promise.all([
		fetchSymbolPrice(resolved, signal),
		fetchSymbolTradingView(resolved, signal, provider),
		fetchSymbolOvernightNews(resolved, signal),
	]);

	const hasTv = Boolean(tv && tv.available);
	return {
		requested: resolved.requested,
		canonical: resolved.canonical,
		symbol: resolved.symbol,
		exchange: resolved.exchange,
		assetClass: resolved.assetClass,
		aliasMatched: resolved.aliasMatched,
		data: hasTv ? 'available' : 'unavailable',
		analysisProvider: hasTv ? tv.provider : null,
		lastPrice: price.available ? price.price : null,
		price,
		expectedOpeningRange: hasTv
			? tv.expectedOpeningRange
			: { status: 'unavailable', reason: 'TradingView data unavailable.' },
		keyLevels: hasTv
			? tv.keyLevels
			: { status: 'unavailable', support: [], resistance: [] },
		overnightNews,
		macroEvents: {
			status: 'unavailable',
			events: [],
			reason: 'No validated economic calendar provider configured.',
		},
		HTFAlignment: hasTv ? tv.HTFAlignment : 'unavailable',
		HTFAlignmentDetails: hasTv ? (tv.HTFAlignmentDetails || unavailableHtfDetails()) : unavailableHtfDetails(),
	};
}

class PremarketBriefService {
	constructor() {
		this._memoryCache = new Map();
		this._quotaBuckets = new Map();
	}

	resetForTesting() {
		this._memoryCache.clear();
		this._quotaBuckets.clear();
	}

	checkAndConsumeQuota(chatId, { now = Date.now() } = {}) {
		if (chatId === undefined || chatId === null || chatId === '') {
			return { allowed: true, used: 0, limit: getDailyLimit(), remaining: getDailyLimit() };
		}
		const key = String(chatId);
		const limit = getDailyLimit();
		const timestamps = (this._quotaBuckets.get(key) || [])
			.filter((ts) => now - ts < QUOTA_WINDOW_MS);

		if (timestamps.length >= limit) {
			const retryAfterSeconds = Math.max(1, Math.ceil((timestamps[0] + QUOTA_WINDOW_MS - now) / 1000));
			this._quotaBuckets.set(key, timestamps);
			return {
				allowed: false,
				used: timestamps.length,
				limit,
				remaining: 0,
				retryAfterSeconds,
			};
		}

		if (this._quotaBuckets.size >= MAX_QUOTA_BUCKETS && !this._quotaBuckets.has(key)) {
			for (const [bucketKey, bucket] of this._quotaBuckets) {
				if (bucket.every((ts) => now - ts >= QUOTA_WINDOW_MS)) {
					this._quotaBuckets.delete(bucketKey);
				}
			}
			if (this._quotaBuckets.size >= MAX_QUOTA_BUCKETS) {
				const oldestKey = this._quotaBuckets.keys().next().value;
				if (oldestKey !== undefined) this._quotaBuckets.delete(oldestKey);
			}
		}

		timestamps.push(now);
		this._quotaBuckets.set(key, timestamps);
		return {
			allowed: true,
			used: timestamps.length,
			limit,
			remaining: Math.max(0, limit - timestamps.length),
		};
	}

	async _readCache(cacheKey, now = Date.now(), signal = null) {
		const memEntry = this._memoryCache.get(cacheKey);
		if (memEntry) {
			if (new Date(memEntry.expiresAt).getTime() > now) {
				return memEntry;
			}
			this._memoryCache.delete(cacheKey);
		}

		if (!isFirestoreConfigured()) return null;
		try {
			const doc = await withSignalTimeout(
				async () => {
					initializeFirebaseAdminApp({ admin });
					const db = admin.firestore();
					return db.collection(COLLECTION_NAME).doc(cacheKey).get();
				},
				3_000,
				signal,
			);
			if (!doc || !doc.exists) return null;
			const data = doc.data();
			if (!data || !data.expiresAt) return null;
			if (new Date(data.expiresAt).getTime() <= now) return null;
			this._writeMemoryCache(cacheKey, data);
			return data;
		} catch {
			return null;
		}
	}

	_writeMemoryCache(cacheKey, brief) {
		if (this._memoryCache.size >= MAX_CACHE_ENTRIES && !this._memoryCache.has(cacheKey)) {
			const firstKey = this._memoryCache.keys().next().value;
			if (firstKey !== undefined) this._memoryCache.delete(firstKey);
		}
		this._memoryCache.set(cacheKey, brief);
	}

	_persistCache(cacheKey, brief) {
		this._writeMemoryCache(cacheKey, brief);
		if (!isFirestoreConfigured()) return;
		fireAndForget(
			'premarketBrief',
			async () => {
				initializeFirebaseAdminApp({ admin });
				const db = admin.firestore();
				const sanitized = stripUndefinedFieldsDeep(brief);
				await db.collection(COLLECTION_NAME).doc(cacheKey).set(sanitized);
			},
		);
	}

	async generateBrief({ symbols: rawSymbols, fresh = false, timeoutMs = DEFAULT_TIMEOUT_MS, signal: parentSignal } = {}) {
		const resolvedSymbols = parseSymbolsInput(rawSymbols);
		if (resolvedSymbols.length === 0) {
			const err = new Error('At least one valid symbol is required.');
			err.code = 'INVALID_SYMBOLS';
			err.statusCode = 400;
			throw err;
		}

		const provider = resolveAnalysisProvider();
		const cacheKey = buildCacheKey(resolvedSymbols, provider);
		const now = Date.now();
		const startedAt = Date.now();
		const controller = new AbortController();
		const onParentAbort = () => controller.abort();
		if (parentSignal) {
			if (parentSignal.aborted) controller.abort();
			else parentSignal.addEventListener('abort', onParentAbort, { once: true });
		}
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		if (typeof timer.unref === 'function') timer.unref();

		const unavailableFor = (resolved, reason) => ({
			requested: resolved.requested,
			canonical: resolved.canonical,
			symbol: resolved.symbol,
			exchange: resolved.exchange,
			assetClass: resolved.assetClass,
			aliasMatched: resolved.aliasMatched,
			data: 'unavailable',
			analysisProvider: null,
			lastPrice: null,
			price: { available: false, reason },
			expectedOpeningRange: { status: 'unavailable', reason },
			keyLevels: { status: 'unavailable', support: [], resistance: [] },
			overnightNews: [],
			macroEvents: { status: 'unavailable', events: [], reason: 'No validated economic calendar provider configured.' },
			HTFAlignment: 'unavailable',
			HTFAlignmentDetails: unavailableHtfDetails(),
		});

		const results = resolvedSymbols.map((r) => unavailableFor(r, 'Deadline exceeded'));
		let aborted = false;
		try {
			if (!fresh) {
				const cached = await this._readCache(cacheKey, now, controller.signal);
				if (cached) {
					return {
						...cached,
						cached: true,
					};
				}
			}

			const tasks = resolvedSymbols.map((resolved, idx) =>
				buildSymbolBrief(resolved, controller.signal, provider)
					.then((val) => { results[idx] = val; })
					.catch(() => { /* keep unavailable fallback */ }),
			);
			const deadlinePromise = new Promise((resolve) => {
				if (controller.signal.aborted) return resolve();
				controller.signal.addEventListener('abort', resolve, { once: true });
			});
			await Promise.race([Promise.allSettled(tasks), deadlinePromise]);
			aborted = controller.signal.aborted;
		} finally {
			clearTimeout(timer);
			if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
		}
		const symbolResults = results;

		const generatedAt = new Date().toISOString();
		const expiresAt = new Date(Date.now() + DEFAULT_CACHE_TTL_MS).toISOString();
		const brief = {
			ok: true,
			cached: false,
			generatedAt,
			asOf: generatedAt,
			expiresAt,
			durationMs: Date.now() - startedAt,
			symbols: symbolResults,
		};

		if (!aborted) {
			this._persistCache(cacheKey, brief);
		}
		return brief;
	}
}

function formatHtfLineMarkdownV2(item) {
	const rawStatus = item && item.HTFAlignment ? String(item.HTFAlignment) : 'unavailable';
	const details = item && item.HTFAlignmentDetails && typeof item.HTFAlignmentDetails === 'object'
		? item.HTFAlignmentDetails
		: null;
	const status = (details && details.status) ? String(details.status) : rawStatus;
	if (status === 'unavailable') {
		return '• HTF: `unavailable`';
	}
	if (!details) {
		return `• HTF: \`${escapeMarkdownV2(status)}\` \\(metadata: unknown\\)`;
	}
	const parts = [];
	if (Number.isInteger(details.evaluated) && Number.isInteger(details.total)) {
		parts.push(`${details.evaluated}/${details.total}`);
	}
	if (Number.isFinite(details.coverage)) {
		parts.push(`${Math.round(details.coverage * 100)}%`);
	}
	parts.push(`confidence: ${normalizeConfidence(details.confidence)}`);
	if (details.partial === true) {
		parts.push('partial');
	}
	if (details.confirmedMultiTimeframe === true) {
		parts.push('confirmed');
	} else if (details.confirmedMultiTimeframe === false) {
		parts.push('unconfirmed');
	} else {
		parts.push('confirmation: unknown');
	}
	return `• HTF: \`${escapeMarkdownV2(status)}\` \\(${escapeMarkdownV2(parts.join(', '))}\\)`;
}

function formatSymbolSectionMarkdownV2(item) {
	const title = escapeMarkdownV2(item.canonical || item.requested);
	const lines = [`*${title}*`];

	if (item.data === 'unavailable') {
		lines.push('• Datos TV: `unavailable`');
	}

	if (item.price && item.price.available) {
		const priceStr = escapeMarkdownV2(String(item.price.price));
		const change = Number.isFinite(item.price.percentChange)
			? ` \\(${item.price.percentChange >= 0 ? '\\+' : ''}${escapeMarkdownV2(item.price.percentChange.toFixed(2))}%\\)`
			: '';
		lines.push(`• Precio: $${priceStr}${change}`);
	} else {
		lines.push('• Precio: `unavailable`');
	}

	if (item.keyLevels && item.keyLevels.status === 'available') {
		const sup = item.keyLevels.support.length ? item.keyLevels.support.map((v) => escapeMarkdownV2(String(v))).join(', ') : 'n/d';
		const res = item.keyLevels.resistance.length ? item.keyLevels.resistance.map((v) => escapeMarkdownV2(String(v))).join(', ') : 'n/d';
		lines.push(`• Niveles: S \\[${sup}\\] \\| R \\[${res}\\]`);
	} else {
		lines.push('• Niveles: `unavailable`');
	}

	lines.push(formatHtfLineMarkdownV2(item));

	if (item.expectedOpeningRange && item.expectedOpeningRange.status === 'available' && item.expectedOpeningRange.atr !== undefined) {
		lines.push(`• Rango esperado \\(ATR\\): ${escapeMarkdownV2(String(item.expectedOpeningRange.atr))}`);
	} else {
		lines.push('• Rango esperado: `unavailable`');
	}

	if (Array.isArray(item.overnightNews) && item.overnightNews.length > 0) {
		const rawHeadline = String(item.overnightNews[0].title || '');
		const clipped = rawHeadline.length > 240 ? `${rawHeadline.slice(0, 237)}...` : rawHeadline;
		const topHeadline = escapeMarkdownV2(clipped);
		lines.push(`• Noticia: ${topHeadline}`);
	} else {
		lines.push('• Noticia: sin novedades 24h');
	}

	lines.push('• Macro: `unavailable`');
	return lines.join('\n');
}

function boundSectionToLength(section, maxLen) {
	if (section.length <= maxLen) return section;
	if (maxLen <= 16) return section.slice(0, Math.max(0, maxLen));
	let cut = section.slice(0, maxLen - 5);
	// Avoid leaving a dangling trailing backslash that would break MarkdownV2
	while (cut.endsWith('\\')) {
		cut = cut.slice(0, -1);
	}
	return `${cut}\\.\\.\\.`;
}

function formatPremarketMessages(brief, {
	maxSymbolsPerMessage = MAX_SYMBOLS_PER_MESSAGE,
	maxMessageLength = TELEGRAM_MAX_MESSAGE_LENGTH,
} = {}) {
	const asOfStr = escapeMarkdownV2(brief.asOf || brief.generatedAt || '');
	const cacheTag = brief.cached ? ' \\(cache\\)' : '';
	const header = `*Pre\\-market Brief*${cacheTag}\n_As of: ${asOfStr}_\n`;
	const contHeader = '*Pre\\-market Brief \\(cont\\.\\)*\n';

	const rawSections = (Array.isArray(brief.symbols) ? brief.symbols : []).map(formatSymbolSectionMarkdownV2);
	if (rawSections.length === 0) {
		return [`${header}\nSin símbolos disponibles\\.`];
	}

	const maxSectionLen = Math.max(64, maxMessageLength - Math.max(header.length, contHeader.length) - 4);
	const sections = rawSections.map((sec) => boundSectionToLength(sec, maxSectionLen));

	const chunks = [];
	let current = header;
	let countInChunk = 0;

	for (const section of sections) {
		const candidate = `${current}\n${section}\n`;
		const exceedsCount = countInChunk >= maxSymbolsPerMessage;
		const exceedsLen = candidate.length > maxMessageLength && countInChunk > 0;

		if (exceedsCount || exceedsLen) {
			chunks.push(current.trimEnd());
			current = `${contHeader}\n${section}\n`;
			countInChunk = 1;
		} else {
			current = candidate;
			countInChunk += 1;
		}
	}

	if (countInChunk > 0) {
		chunks.push(current.trimEnd());
	}
	return chunks;
}

const premarketBriefService = new PremarketBriefService();

module.exports = {
	PremarketBriefService,
	premarketBriefService,
	parseSymbolsInput,
	resolveSingleSymbol,
	buildCacheKey,
	formatPremarketMessages,
	formatSymbolSectionMarkdownV2,
	extractHtfAlignment,
	extractHtfAlignmentDetails,
	getDailyLimit,
	COLLECTION_NAME,
	DEFAULT_TIMEOUT_MS,
	DEFAULT_CACHE_TTL_MS,
	DEFAULT_DAILY_LIMIT,
	MAX_SYMBOLS_PER_MESSAGE,
};
