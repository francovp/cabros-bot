'use strict';

const { getRuntimeConfig } = require('../../remoteConfig/RemoteConfigService');
const { parseTradingViewSignal } = require('../../tradingview/parseTradingViewSignal');
const {
	normalizeTrendDirection,
	normalizeConfluenceStatus,
} = require('../../tradingview/marketScannerScoring');

function numberOrNull(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

/**
 * Resolves the side (BUY / SELL) of an enriched alert object using explicit fields,
 * parsed signal patterns, setup type, or sentiment fallbacks.
 * @param {Object} enriched
 * @returns {'BUY'|'SELL'|null}
 */
function resolveSide(enriched = {}) {
	if (typeof enriched.side === 'string') {
		const s = enriched.side.trim().toUpperCase();
		if (s === 'BUY' || s === 'SELL') {
			return s;
		}
	}

	if (typeof enriched.original_text === 'string' && enriched.original_text) {
		const parsed = parseTradingViewSignal(enriched.original_text);
		if (parsed && (parsed.side === 'BUY' || parsed.side === 'SELL')) {
			return parsed.side;
		}
	}

	if (typeof enriched.setup_type === 'string') {
		const norm = normalizeTrendDirection(enriched.setup_type);
		if (norm === 'bullish') return 'BUY';
		if (norm === 'bearish') return 'SELL';
	}

	if (typeof enriched.sentiment === 'string') {
		const norm = normalizeTrendDirection(enriched.sentiment);
		if (norm === 'bullish') return 'BUY';
		if (norm === 'bearish') return 'SELL';
	}

	return null;
}

/**
 * Resolves every directional token from a value that may be a plain string or an
 * object exposing `direction`, `trend`, or `action`.
 *
 * TradingView MCP payloads arrive in both shapes: `{ recommendation: "BUY" }`
 * and `{ recommendation: { action: "BUY" } }`. Both must normalize identically,
 * otherwise a valid object payload silently drops the whole HTF line.
 *
 * Object keys are ordered `direction` → `trend` → `action` → `status` so a neutral
 * `action` (e.g. `HOLD`) never shadows an explicit directional field — matching the
 * `recommendation.direction` before `recommendation.action` order used by
 * `resolveDirectionFromRaw()` in marketScannerScoring.js.
 *
 * Every token is returned in precedence order, not just the first, so callers can
 * skip non-directional values (`HOLD`, `mixed`) and keep looking.
 *
 * @param {*} value
 * @returns {string[]}
 */
function resolveDirectionalTokens(value) {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed ? [trimmed] : [];
	}
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		const tokens = [];
		for (const key of ['direction', 'trend', 'action', 'status', 'recommendation']) {
			const candidate = value[key];
			if (typeof candidate === 'string' && candidate.trim()) {
				tokens.push(candidate.trim());
			}
		}
		return tokens;
	}
	return [];
}

/**
 * Applies one precedence rule for contradictory confluence fields (GH-717).
 *
 * `net_score` is the strongest signal and always wins when present. Otherwise an
 * explicit HTF direction is authoritative: a `status` that contradicts it is a
 * provider serialization artifact, so side-aware classification is driven by the
 * direction. When no explicit direction exists, the normalized `status` verdict
 * stands, and finally the direction alone is classified against the alert side.
 *
 * @param {'bullish'|'bearish'|null} direction Normalized higher-timeframe direction.
 * @param {'BUY'|'SELL'|null} side Resolved alert side.
 * @returns {'aligned'|'counter-trend'|'mixed'}
 */
function classifyByDirection(direction, side) {
	if (side === 'BUY') {
		if (direction === 'bullish') return 'aligned';
		if (direction === 'bearish') return 'counter-trend';
	} else if (side === 'SELL') {
		if (direction === 'bearish') return 'aligned';
		if (direction === 'bullish') return 'counter-trend';
	}
	return 'mixed';
}

/**
 * Resolves higher-timeframe alignment metadata and generates a formatted status string.
 * @param {Object} enriched
 * @returns {{ classification: 'aligned'|'counter-trend'|'mixed', label: string, netScore: number|null, divergentTimeframes: string[], text: string }|null}
 */
function resolveHtfAlignment(enriched = {}) {
	const rawMt = enriched.multiTimeframeData || enriched.trendConfluence || null;
	if (!rawMt) {
		return null;
	}

	let multiTimeframe = rawMt;
	let stringFallback = null;

	if (typeof rawMt === 'string' && rawMt.trim()) {
		stringFallback = rawMt.trim();
		multiTimeframe = {};
	} else if (typeof rawMt !== 'object' || Array.isArray(rawMt)) {
		return null;
	}

	const alignment = (multiTimeframe.alignment && typeof multiTimeframe.alignment === 'object' && !Array.isArray(multiTimeframe.alignment))
		? multiTimeframe.alignment
		: multiTimeframe;

	const stringAlignment = typeof multiTimeframe.alignment === 'string' && multiTimeframe.alignment.trim()
		? multiTimeframe.alignment.trim()
		: null;
	const recommendationTokens = [
		...resolveDirectionalTokens(multiTimeframe.recommendation),
		...resolveDirectionalTokens(alignment.recommendation),
	];
	const trendTokens = [
		...resolveDirectionalTokens(multiTimeframe.trend),
		...resolveDirectionalTokens(alignment.trend),
	];
	const stringRecommendation = recommendationTokens[0] ?? null;
	const stringTrend = trendTokens[0] ?? null;
	// `bias` is a supported root direction field in resolveDirectionFromRaw() but is
	// not part of rawStatus/rawDirection, so it needs its own token for the
	// fail-open precondition below.
	const stringBias = resolveDirectionalTokens(multiTimeframe.bias)[0] ?? null;

	const netScore = numberOrNull(alignment.net_score ?? multiTimeframe.net_score);
	const rawStatus = typeof alignment.status === 'string' && alignment.status.trim()
		? alignment.status.trim()
		: (typeof multiTimeframe.status === 'string' && multiTimeframe.status.trim()
			? multiTimeframe.status.trim()
			: (stringAlignment || stringRecommendation || stringFallback));
	const rawDirection = typeof alignment.direction === 'string' && alignment.direction.trim()
		? alignment.direction.trim()
		: (typeof alignment.trend === 'string' && alignment.trend.trim()
			? alignment.trend.trim()
			: (typeof multiTimeframe.direction === 'string' && multiTimeframe.direction.trim()
				? multiTimeframe.direction.trim()
				: (stringTrend || stringAlignment || stringFallback)));

	let divergentTimeframes = [];
	const rawDivergent = alignment.divergent_timeframes ?? multiTimeframe.divergent_timeframes;
	if (Array.isArray(rawDivergent)) {
		divergentTimeframes = rawDivergent.map(tf => String(tf).trim()).filter(Boolean);
	} else if (typeof rawDivergent === 'string' && rawDivergent.trim()) {
		divergentTimeframes = rawDivergent.split(',').map(tf => tf.trim()).filter(Boolean);
	}

	// Fail open if no meaningful confluence fields are found. `bias` is included
	// because it is a supported root direction field that neither rawStatus nor
	// rawDirection reads, so a bias-only payload would otherwise be dropped even
	// though the directional candidate chain knows how to classify it.
	if (netScore === null && !rawStatus && !rawDirection && !stringBias) {
		return null;
	}

	const side = resolveSide(enriched);

	let classification = 'mixed';

	if (netScore !== null) {
		if (side === 'BUY') {
			if (netScore > 0) classification = 'aligned';
			else if (netScore < 0) classification = 'counter-trend';
			else classification = 'mixed';
		} else if (side === 'SELL') {
			if (netScore < 0) classification = 'aligned';
			else if (netScore > 0) classification = 'counter-trend';
			else classification = 'mixed';
		} else if (netScore > 0) {
			classification = 'aligned';
		} else if (netScore < 0) {
			classification = 'counter-trend';
		} else {
			classification = 'mixed';
		}
	} else {
		const normalizedStatus = normalizeConfluenceStatus(rawStatus);

		// Pick the first *directional* token from an ordered candidate chain, skipping
		// non-directional truthy values such as `recommendation.action: "HOLD"`, which
		// would otherwise mask a directional alignment status (GH-717).
		//
		// The chain is built from the original payload fields, not from the collapsed
		// `rawDirection`, and its order matches `resolveDirectionFromRaw()` in
		// marketScannerScoring.js term for term — root direction/trend/bias, then the
		// nested alignment direction and trend, then the nested status before the root
		// status, then the recommendation tokens — so HTF rendering and scanner ranking
		// agree on precedence rather than merely on vocabulary. (Rebuilding from
		// `rawDirection` would invert root/nested precedence, because `rawDirection`
		// reads `alignment.direction` before `multiTimeframe.direction`.)
		//
		// Every entry is expanded through resolveDirectionalTokens() *at its own field
		// position*, so an object-valued field such as `trend: { direction: 'bullish' }`
		// carries the same precedence as the string form. Appending the extracted trend
		// tokens at the end instead would silently demote them below lower-precedence
		// fields.
		//
		// Note the direction fields are root-first but the statuses are nested-first:
		// that asymmetry is what both `rawStatus` above and `resolveDirectionFromRaw()`
		// actually do, and keeping it means the chosen direction and the chosen status
		// verdict come from the same level of the payload.
		//
		// No rawStatus guard is needed: `normalizeTrendDirection` never matches a
		// confluence verdict ('aligned', 'counter-trend'), so a status can only enter
		// this chain when it is genuinely directional ('bullish' / 'bearish'), which is
		// exactly the case that should take precedence over a recommendation action.
		// The status entry is the single token `rawStatus` selected, so the chosen
		// direction and the chosen status verdict always come from the same level of
		// the payload. Consulting the other level's status here would let a
		// non-directional nested verdict (e.g. 'aligned') fall through to a
		// contradictory directional root verdict, contradicting `rawStatus`.
		const authoritativeStatus = (typeof alignment.status === 'string' && alignment.status.trim())
			? alignment.status
			: multiTimeframe.status;

		const directionalCandidates = [
			...resolveDirectionalTokens(multiTimeframe.direction),
			...resolveDirectionalTokens(multiTimeframe.trend),
			...resolveDirectionalTokens(multiTimeframe.bias),
			...resolveDirectionalTokens(alignment.direction),
			...resolveDirectionalTokens(alignment.trend),
			authoritativeStatus,
			...recommendationTokens,
		];
		let explicitDirection = null;
		for (const candidate of directionalCandidates) {
			const normalized = typeof candidate === 'string' && candidate.trim()
				? normalizeTrendDirection(candidate)
				: null;
			if (normalized) {
				explicitDirection = normalized;
				break;
			}
		}

		// An explicit directional field is authoritative only when the side is known,
		// so side-aware classification can actually be compared against it. With an
		// unknown side there is nothing to compare, so the status verdict stands.
		if (explicitDirection && side) {
			classification = classifyByDirection(explicitDirection, side);
		} else if (normalizedStatus === 'aligned') {
			classification = 'aligned';
		} else if (normalizedStatus === 'counter-trend') {
			classification = 'counter-trend';
		} else {
			// No usable status verdict: fall back to whichever directional token exists.
			classification = classifyByDirection(
				normalizeTrendDirection(rawDirection || rawStatus),
				side,
			);
		}
	}

	let emoji = '⚖️';
	let label = 'MIXTO';
	if (classification === 'aligned') {
		emoji = '📈';
		label = 'ALINEADO';
	} else if (classification === 'counter-trend') {
		emoji = '📉';
		label = 'EN CONTRA';
	}

	let text = `${emoji} HTF: ${label}`;
	if (netScore !== null) {
		const sign = netScore > 0 ? '+' : '';
		const formattedNet = Number.isInteger(netScore) ? String(netScore) : netScore.toFixed(1);
		text += ` (net ${sign}${formattedNet})`;
	}
	if (divergentTimeframes.length > 0) {
		text += ` · Divergentes: ${divergentTimeframes.join(', ')}`;
	}

	return {
		classification,
		label,
		netScore,
		divergentTimeframes,
		text,
	};
}

/**
 * Formats the higher-timeframe alignment line for alert notifications.
 * Respects the ENABLE_ALERT_HTF_RENDER runtime config and fails open to null if absent.
 * @param {Object} enriched
 * @param {Object} [options]
 * @returns {string|null}
 */
function formatHtfAlignment(enriched = {}, options = {}) {
	try {
		const config = getRuntimeConfig();
		if (config.ENABLE_ALERT_HTF_RENDER === false) {
			return null;
		}

		const resolved = resolveHtfAlignment(enriched);
		return resolved ? resolved.text : null;
	} catch (error) {
		console.warn('[HtfAlignmentFormatter] Failed to format HTF alignment:', error?.message || error);
		return null;
	}
}

module.exports = {
	formatHtfAlignment,
	resolveHtfAlignment,
	resolveSide,
	resolveDirectionalTokens,
	classifyByDirection,
};
