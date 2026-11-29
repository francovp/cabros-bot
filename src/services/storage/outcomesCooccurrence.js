'use strict';

/**
 * Source-pair co-occurrence analytics over `tradingSignalOutcomes` (#829).
 *
 * Aggregates evaluated and pending signals in bounded `(symbol, exchange, windowBucket)`
 * buckets over the existing `tradingSignalOutcomes` scan (max 31 days, max 1000 documents)
 * without creating a new Firestore collection or background worker.
 */

const {
	DAY_MS,
	DEFAULT_LOOKBACK_DAYS: DEFAULT_COOCCURRENCE_LOOKBACK_DAYS,
	MAX_LOOKBACK_DAYS: MAX_COOCCURRENCE_LOOKBACK_DAYS,
	ANALYTICS_WINDOWS: COOCCURRENCE_WINDOWS,
	DEFAULT_ANALYTICS_WINDOW: DEFAULT_COOCCURRENCE_WINDOW,
	WINDOW_NORMALIZATION_MAP,
	DEFAULT_CACHE_TTL_MS: COOCCURRENCE_CACHE_TTL_MS,
	DEFAULT_MAX_CACHE_ENTRIES: MAX_COOCCURRENCE_CACHE_ENTRIES,
	createInvalidRequestError,
	roundTo,
	normalizeBoundedInt,
	normalizeHorizonWindow,
	resolveBoundedDateRange,
	getOutcomeTimestampMillis,
	createTtlQueryCache,
} = require('./outcomesQueryShared');
const {
	classifyFirstHit,
	classifyOutcomeResult,
} = require('./outcomesLeaderboard');

const MINUTE_MS = 60 * 1000;
const MIN_BUCKET_MINUTES = 1;
const MAX_BUCKET_MINUTES = 60;
const DEFAULT_BUCKET_MINUTES = 5;
const MIN_MIN_SAMPLES = 1;
const MAX_MIN_SAMPLES = 1000;
const DEFAULT_MIN_SAMPLES = 20;
const MIN_COOCCURRENCE_LIMIT = 1;
const MAX_COOCCURRENCE_LIMIT = 50;
const DEFAULT_COOCCURRENCE_LIMIT = 10;
const SUMMARY_COOCCURRENCE_LIMIT = 5;
const MAX_OFFSET = 1000;
const MAX_COOCCURRENCE_SCAN_DOCS = 1000;

const cooccurrenceCache = createTtlQueryCache({
	defaultTtlMs: COOCCURRENCE_CACHE_TTL_MS,
	maxEntries: MAX_COOCCURRENCE_CACHE_ENTRIES,
});

function normalizeOptionalBoolean(rawValue, fieldName) {
	if (rawValue === undefined) {
		return undefined;
	}
	if (typeof rawValue === 'boolean') {
		return rawValue;
	}
	if (typeof rawValue === 'string') {
		const trimmed = rawValue.trim().toLowerCase();
		if (trimmed === 'true') return true;
		if (trimmed === 'false') return false;
	}
	throw createInvalidRequestError(`Invalid ${fieldName} filter. Use true or false.`);
}

function normalizeOptionalString(rawValue, fieldName) {
	if (rawValue === undefined) {
		return undefined;
	}
	if (typeof rawValue !== 'string' || !rawValue.trim()) {
		throw createInvalidRequestError(`Invalid ${fieldName} filter. Use a single non-empty string.`);
	}
	return rawValue.trim();
}

/**
 * Parse and validate all co-occurrence query options.
 * @param {Object} [options]
 * @param {number} [nowMs]
 * @returns {Object}
 */
function normalizeCooccurrenceOptions(options = {}, nowMs = Date.now()) {
	const window = normalizeHorizonWindow(options.window, {
		defaultValue: DEFAULT_COOCCURRENCE_WINDOW,
		allowEmpty: false,
	});
	const bucketMinutes = normalizeBoundedInt(options.bucketMinutes, {
		name: 'bucketMinutes',
		defaultValue: DEFAULT_BUCKET_MINUTES,
		min: MIN_BUCKET_MINUTES,
		max: MAX_BUCKET_MINUTES,
		allowEmpty: false,
	});
	const minSamples = normalizeBoundedInt(options.minSamples, {
		name: 'minSamples',
		defaultValue: DEFAULT_MIN_SAMPLES,
		min: MIN_MIN_SAMPLES,
		max: MAX_MIN_SAMPLES,
		allowEmpty: false,
	});
	const limit = normalizeBoundedInt(options.limit, {
		name: 'limit',
		defaultValue: DEFAULT_COOCCURRENCE_LIMIT,
		min: MIN_COOCCURRENCE_LIMIT,
		max: MAX_COOCCURRENCE_LIMIT,
		allowEmpty: false,
	});
	const offset = normalizeBoundedInt(options.offset, {
		name: 'offset',
		defaultValue: 0,
		min: 0,
		max: MAX_OFFSET,
		allowEmpty: false,
	});

	const rawSource = normalizeOptionalString(options.source, 'source');
	const source = rawSource ? rawSource.toLowerCase() : undefined;
	const enriched = normalizeOptionalBoolean(options.enriched, 'enriched');

	const rawSymbol = normalizeOptionalString(options.symbol, 'symbol');
	const rawExchange = normalizeOptionalString(options.exchange, 'exchange');
	let symbol;
	let exchange = rawExchange ? rawExchange.toUpperCase() : undefined;
	if (rawSymbol) {
		if (rawSymbol.includes(':')) {
			const parts = rawSymbol.split(':');
			const inferredExchange = parts[0].trim().toUpperCase();
			const strippedSymbol = parts.slice(1).join(':').trim().toUpperCase();
			if (!strippedSymbol) {
				throw createInvalidRequestError('Invalid symbol filter. Use a single non-empty string.');
			}
			symbol = strippedSymbol;
			if (!exchange && inferredExchange) {
				exchange = inferredExchange;
			}
		} else {
			symbol = rawSymbol.toUpperCase();
		}
	}

	const range = resolveBoundedDateRange(options.from, options.to, nowMs, {
		allowEmpty: false,
		invalidOrderMessage: 'Invalid time window. from must be before or equal to to.',
	});

	return {
		window,
		bucketMinutes,
		minSamples,
		limit,
		offset,
		source,
		enriched,
		symbol,
		exchange,
		...range,
	};
}

function isOutcomeEnriched(doc) {
	if (!doc || typeof doc !== 'object') {
		return false;
	}
	if (typeof doc.enriched === 'boolean') {
		return doc.enriched;
	}
	return Boolean(
		doc.tokenUsage
		|| (Array.isArray(doc.sources) && doc.sources.length > 0)
		|| doc.promptProvenance
		|| doc.prompt_provenance,
	);
}

function normalizeDocSide(rawSide) {
	if (typeof rawSide !== 'string') return null;
	const upper = rawSide.trim().toUpperCase();
	if (upper === 'BUY' || upper === 'SELL') return upper;
	return null;
}

function isEvaluatedWin(doc, windowKey) {
	const outcome = doc && doc.outcomes ? doc.outcomes[windowKey] : null;
	if (!outcome || outcome.status !== 'evaluated') {
		return null;
	}
	const firstHit = classifyFirstHit(outcome);
	const result = classifyOutcomeResult(outcome, firstHit);
	return result === 'win';
}

function matchesCooccurrenceDocFilters(doc, normalized) {
	if (!doc || typeof doc !== 'object') return false;
	if (typeof normalized.enriched === 'boolean' && isOutcomeEnriched(doc) !== normalized.enriched) {
		return false;
	}
	if (normalized.symbol && String(doc.symbol || '').trim().toUpperCase() !== normalized.symbol) {
		return false;
	}
	if (normalized.exchange && String(doc.exchange || '').trim().toUpperCase() !== normalized.exchange) {
		return false;
	}
	return true;
}

function averagePairWinWeight(scoreA, scoreB) {
	if (scoreA !== null && scoreB !== null) return (scoreA + scoreB) / 2;
	return scoreA !== null ? scoreA : scoreB;
}

function comparePairs(a, b) {
	const aHasLift = typeof a.lift === 'number' && Number.isFinite(a.lift);
	const bHasLift = typeof b.lift === 'number' && Number.isFinite(b.lift);
	if (aHasLift !== bHasLift) {
		return aHasLift ? -1 : 1;
	}
	if (aHasLift && bHasLift && a.lift !== b.lift) {
		return b.lift - a.lift;
	}
	if (a.agreementRate !== b.agreementRate) {
		return b.agreementRate - a.agreementRate;
	}
	if (a.sampleCount !== b.sampleCount) {
		return b.sampleCount - a.sampleCount;
	}
	return a.pair.localeCompare(b.pair);
}

/**
 * Compute source-pair co-occurrence metrics from bounded in-memory outcome documents.
 * @param {Object[]} docs
 * @param {Object} normalized
 * @param {string|null} [requestId]
 * @returns {Object}
 */
function buildOutcomesCooccurrenceFromDocs(docs, normalized, requestId = null) {
	const safeDocs = Array.isArray(docs) ? docs : [];
	const filteredDocs = safeDocs.filter((doc) => matchesCooccurrenceDocFilters(doc, normalized));
	const bucketMs = normalized.bucketMinutes * MINUTE_MS;

	let overallEvaluated = 0;
	let overallWins = 0;
	let docsParticipatingInBuckets = 0;
	const buckets = new Map();

	for (const doc of filteredDocs) {
		const receivedAtMs = getOutcomeTimestampMillis(doc.receivedAt);
		const symbol = typeof doc.symbol === 'string' ? doc.symbol.trim().toUpperCase() : '';
		const exchange = typeof doc.exchange === 'string' && doc.exchange.trim()
			? doc.exchange.trim().toUpperCase()
			: 'UNKNOWN';
		const source = typeof doc.source === 'string' ? doc.source.trim().toLowerCase() : '';
		const side = normalizeDocSide(doc.side);

		if (receivedAtMs === null || !symbol || symbol === 'UNKNOWN' || !source || !side) {
			continue;
		}
		if (receivedAtMs < normalized.parsedFrom.getTime() || receivedAtMs > normalized.parsedTo.getTime()) {
			continue;
		}

		const winFlag = isEvaluatedWin(doc, normalized.window);
		if (winFlag !== null) {
			overallEvaluated += 1;
			if (winFlag) {
				overallWins += 1;
			}
		}

		docsParticipatingInBuckets += 1;
		const bucketIndex = Math.floor(receivedAtMs / bucketMs);
		const bucketKey = `${symbol}::${exchange}::${bucketIndex}`;
		let sourceMap = buckets.get(bucketKey);
		if (!sourceMap) {
			sourceMap = new Map();
			buckets.set(bucketKey, sourceMap);
		}
		let entry = sourceMap.get(source);
		if (!entry) {
			entry = { sides: new Set(), evalCount: 0, winCount: 0 };
			sourceMap.set(source, entry);
		}
		entry.sides.add(side);
		if (winFlag !== null) {
			entry.evalCount += 1;
			if (winFlag) {
				entry.winCount += 1;
			}
		}
	}

	const overallHitRateRaw = overallEvaluated > 0 ? overallWins / overallEvaluated : null;
	const overallHitRate = overallHitRateRaw !== null ? roundTo(overallHitRateRaw, 4) : null;

	const pairBuckets = new Map();
	let multiSourceBuckets = 0;

	for (const sourceMap of buckets.values()) {
		const eligibleSources = [];
		for (const [source, info] of sourceMap.entries()) {
			// Skip a source that emitted contradictory sides inside the same bucket.
			if (info.sides.size !== 1) continue;
			const [side] = info.sides;
			const winScore = info.evalCount > 0 ? info.winCount / info.evalCount : null;
			eligibleSources.push({ source, side, winScore });
		}
		if (eligibleSources.length < 2) continue;

		multiSourceBuckets += 1;
		eligibleSources.sort((a, b) => a.source.localeCompare(b.source));

		for (let i = 0; i < eligibleSources.length; i++) {
			for (let j = i + 1; j < eligibleSources.length; j++) {
				const first = eligibleSources[i];
				const second = eligibleSources[j];
				const pairKey = `${first.source}\0${second.source}`;
				let acc = pairBuckets.get(pairKey);
				if (!acc) {
					acc = {
						sourceA: first.source,
						sourceB: second.source,
						pair: `${first.source} + ${second.source}`,
						alignedCount: 0,
						contradictedCount: 0,
						alignedEvaluatedCount: 0,
						alignedWinWeight: 0,
						contradictedEvaluatedCount: 0,
						contradictedWinWeight: 0,
					};
					pairBuckets.set(pairKey, acc);
				}

				const bucketWinWeight = averagePairWinWeight(first.winScore, second.winScore);

				if (first.side === second.side) {
					acc.alignedCount += 1;
					if (bucketWinWeight !== null) {
						acc.alignedEvaluatedCount += 1;
						acc.alignedWinWeight += bucketWinWeight;
					}
				} else {
					acc.contradictedCount += 1;
					if (bucketWinWeight !== null) {
						acc.contradictedEvaluatedCount += 1;
						acc.contradictedWinWeight += bucketWinWeight;
					}
				}
			}
		}
	}

	const eligiblePairs = [];
	let excludedBelowThreshold = 0;

	for (const acc of pairBuckets.values()) {
		if (normalized.source && acc.sourceA !== normalized.source && acc.sourceB !== normalized.source) {
			continue;
		}
		const sampleCount = acc.alignedCount + acc.contradictedCount;
		if (sampleCount < normalized.minSamples) {
			excludedBelowThreshold += 1;
			continue;
		}

		const agreementRate = roundTo(acc.alignedCount / sampleCount, 4);
		const hitRateWhenAlignedRaw = acc.alignedEvaluatedCount > 0
			? acc.alignedWinWeight / acc.alignedEvaluatedCount
			: null;
		const hitRateWhenAligned = hitRateWhenAlignedRaw !== null ? roundTo(hitRateWhenAlignedRaw, 4) : null;
		const hitRateWhenContradicted = acc.contradictedEvaluatedCount > 0
			? roundTo(acc.contradictedWinWeight / acc.contradictedEvaluatedCount, 4)
			: null;
		const lift = (hitRateWhenAlignedRaw !== null && overallHitRateRaw !== null && overallHitRateRaw > 0)
			? roundTo(hitRateWhenAlignedRaw / overallHitRateRaw, 4)
			: null;

		eligiblePairs.push({
			sourceA: acc.sourceA,
			sourceB: acc.sourceB,
			pair: acc.pair,
			alignedCount: acc.alignedCount,
			contradictedCount: acc.contradictedCount,
			sampleCount,
			agreementRate,
			alignedEvaluatedCount: acc.alignedEvaluatedCount,
			contradictedEvaluatedCount: acc.contradictedEvaluatedCount,
			hitRateWhenAligned,
			hitRateWhenContradicted,
			overallHitRate,
			lift,
		});
	}

	eligiblePairs.sort(comparePairs);

	const totalPairs = eligiblePairs.length;
	const paged = eligiblePairs.slice(normalized.offset, normalized.offset + normalized.limit);
	const hasMore = normalized.offset + paged.length < totalPairs;
	const nextOffset = hasMore ? normalized.offset + paged.length : null;

	const scannedDocs = safeDocs.length;
	const truncatedByScanLimit = scannedDocs >= MAX_COOCCURRENCE_SCAN_DOCS;
	const warnings = [];
	if (truncatedByScanLimit) {
		warnings.push(
			`Scan reached ${MAX_COOCCURRENCE_SCAN_DOCS}-document cap; co-occurrence reflects a bounded sample of documents in range rather than the full date range.`,
		);
	}

	return {
		success: true,
		window: normalized.window,
		bucketMinutes: normalized.bucketMinutes,
		from: normalized.parsedFrom.toISOString(),
		to: normalized.parsedTo.toISOString(),
		minSamplesApplied: normalized.minSamples,
		overallHitRate,
		cooccurrence: paged,
		excludedBelowThreshold,
		pagination: {
			limit: normalized.limit,
			offset: normalized.offset,
			totalPairs,
			returnedPairs: paged.length,
			hasMore,
			nextOffset,
		},
		coverage: {
			scannedDocs,
			filteredDocs: filteredDocs.length,
			docsParticipatingInBuckets,
			bucketsEvaluated: buckets.size,
			multiSourceBuckets,
			overallEvaluated,
			maxScanDocs: MAX_COOCCURRENCE_SCAN_DOCS,
			truncatedByScanLimit,
		},
		warnings,
		requestId: requestId || null,
	};
}

function buildCooccurrenceCacheKey(normalized) {
	return JSON.stringify({
		window: normalized.window,
		bucketMinutes: normalized.bucketMinutes,
		from: normalized.fromCacheKey,
		to: normalized.toCacheKey,
		minSamples: normalized.minSamples,
		limit: normalized.limit,
		offset: normalized.offset,
		source: normalized.source || null,
		enriched: normalized.enriched === undefined ? null : normalized.enriched,
		symbol: normalized.symbol || null,
		exchange: normalized.exchange || null,
	});
}

function clearCooccurrenceCache() {
	cooccurrenceCache.clear();
}

function getCooccurrenceCacheSize() {
	return cooccurrenceCache.size();
}

/**
 * Execute normalized co-occurrence query with 60-second filter-keyed memoization.
 * @param {Object} [options]
 * @param {Object} deps
 * @param {Function} deps.fetchDocs
 * @param {number} [deps.nowMs]
 * @param {number} [deps.cacheTtlMs]
 * @returns {Promise<Object>}
 */
async function queryOutcomesCooccurrence(
	options = {},
	{ fetchDocs, nowMs = Date.now(), cacheTtlMs = COOCCURRENCE_CACHE_TTL_MS } = {},
) {
	if (typeof fetchDocs !== 'function') {
		throw new Error('fetchDocs function is required');
	}

	const effectiveNowMs = Number.isFinite(options.nowMs) ? options.nowMs : nowMs;
	const normalized = options._normalized || normalizeCooccurrenceOptions(options, effectiveNowMs);
	const cacheKey = buildCooccurrenceCacheKey(normalized);
	const cached = cacheTtlMs > 0 ? cooccurrenceCache.get(cacheKey, effectiveNowMs, options.requestId) : null;
	if (cached) {
		return cached;
	}

	const docs = await fetchDocs(normalized.parsedFrom, normalized.parsedTo, options.signal || null);
	const payload = buildOutcomesCooccurrenceFromDocs(
		Array.isArray(docs) ? docs : [],
		normalized,
		options.requestId || null,
	);

	cooccurrenceCache.set(cacheKey, payload, effectiveNowMs, cacheTtlMs);

	return payload;
}

function resolveSummaryCooccurrenceWindow(window) {
	const mapped = window ? WINDOW_NORMALIZATION_MAP[String(window).trim().toLowerCase()] : null;
	return mapped || DEFAULT_COOCCURRENCE_WINDOW;
}

/**
 * Build compact summary cooccurrence block (`cooccurrence.topPairs`, capped at 5 pairs).
 * Clamps any wider summary range to the trailing 31 days ending at `parsedTo`.
 * @param {Object[]} docs
 * @param {Object} [options]
 * @returns {Object}
 */
function buildSummaryCooccurrenceSection(docs, { window, parsedFrom, parsedTo } = {}) {
	const safeTo = parsedTo instanceof Date && !Number.isNaN(parsedTo.getTime()) ? parsedTo : new Date();
	const maxSpanMs = MAX_COOCCURRENCE_LOOKBACK_DAYS * DAY_MS;
	const rawFromMs = parsedFrom instanceof Date && !Number.isNaN(parsedFrom.getTime())
		? parsedFrom.getTime()
		: safeTo.getTime() - (DEFAULT_COOCCURRENCE_LOOKBACK_DAYS * DAY_MS);
	const boundedFrom = new Date(Math.max(rawFromMs, safeTo.getTime() - maxSpanMs));

	const normalized = {
		window: resolveSummaryCooccurrenceWindow(window),
		bucketMinutes: DEFAULT_BUCKET_MINUTES,
		minSamples: DEFAULT_MIN_SAMPLES,
		limit: SUMMARY_COOCCURRENCE_LIMIT,
		offset: 0,
		source: undefined,
		enriched: undefined,
		symbol: undefined,
		exchange: undefined,
		parsedFrom: boundedFrom,
		parsedTo: safeTo,
	};

	const result = buildOutcomesCooccurrenceFromDocs(docs, normalized, null);
	return {
		window: result.window,
		bucketMinutes: result.bucketMinutes,
		minSamplesApplied: result.minSamplesApplied,
		overallHitRate: result.overallHitRate,
		topPairs: result.cooccurrence,
	};
}

module.exports = {
	COOCCURRENCE_WINDOWS,
	DEFAULT_COOCCURRENCE_WINDOW,
	MIN_BUCKET_MINUTES,
	MAX_BUCKET_MINUTES,
	DEFAULT_BUCKET_MINUTES,
	MIN_MIN_SAMPLES,
	MAX_MIN_SAMPLES,
	DEFAULT_MIN_SAMPLES,
	MIN_COOCCURRENCE_LIMIT,
	MAX_COOCCURRENCE_LIMIT,
	DEFAULT_COOCCURRENCE_LIMIT,
	SUMMARY_COOCCURRENCE_LIMIT,
	MAX_COOCCURRENCE_LOOKBACK_DAYS,
	MAX_COOCCURRENCE_SCAN_DOCS,
	COOCCURRENCE_CACHE_TTL_MS,
	normalizeCooccurrenceOptions,
	buildOutcomesCooccurrenceFromDocs,
	queryOutcomesCooccurrence,
	buildSummaryCooccurrenceSection,
	resolveSummaryCooccurrenceWindow,
	clearCooccurrenceCache,
	getCooccurrenceCacheSize,
	isOutcomeEnriched,
};
