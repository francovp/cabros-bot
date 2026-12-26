const { validateAlert } = require('../../../../lib/validation');
const { groundAlert } = require('../../../../services/grounding/grounding');
const { getGroundingModelName } = require('../../../../services/grounding/runtimeModels');
const { getRuntimeConfig } = require('../../../../services/remoteConfig/RemoteConfigService');
const { tradingViewMcpService } = require('../../../../services/tradingview/TradingViewMcpService');
const { resolveProviderMode } = require('../../../../services/marketData/capabilityMatrix');
const { parseTradingViewSignal } = require('../../../../services/tradingview/parseTradingViewSignal');
const { isEnrichmentRenderable } = require('../../../../services/grounding/renderableEnrichment');
const {
	hasConfluenceEvidence,
	normalizeConfidenceUnit,
	resolveEnrichmentConfidence,
} = require('../../../../services/tradingview/confluenceEvidence');
const {
	deriveFallbackTradePlan,
	calculateFallbackRiskLevels,
} = require('../../../../services/tradingview/fallbackTradePlan');
const { appendEnvironmentFooter } = require('../../../../lib/environmentBanner');

const {
	toPositiveFiniteNumber,
	computeDeterministicRiskReward,
} = require('../../../../services/tradingview/riskRewardMath');
const { TokenUsageTracker, tokenCostBudgetService } = require('../../../../lib/tokenUsage');

const ENRICHMENT_PROVIDER_OUTCOMES = Symbol.for('cabros-bot.alert.enrichment-provider-outcomes');
const ENRICHMENT_FAILURE_REASON = Symbol.for('cabros-bot.alert.enrichment-failure-reason');

function resolveMcpFailureReason(error) {
	if (!error || typeof error !== 'object') return null;
	if (typeof tradingViewMcpService._formatFailureReason === 'function') {
		const formatted = tradingViewMcpService._formatFailureReason(error);
		if (typeof formatted === 'string' && formatted.trim()) {
			return formatted.trim().slice(0, 64);
		}
	}
	if (typeof error.category === 'string' && error.category.trim()) {
		if ((error.category === 'http_4xx' || error.category === 'http_5xx') && Number.isInteger(error.httpStatusCode)) {
			return `http_${error.httpStatusCode}`;
		}
		return error.category.trim().slice(0, 64);
	}
	if (Number.isInteger(error.httpStatusCode)) {
		return `http_${error.httpStatusCode}`;
	}
	if (error.mcpBudgetExhausted === true) {
		return 'timeout';
	}
	const message = typeof error.message === 'string' ? error.message : '';
	const name = typeof error.name === 'string' ? error.name : '';
	if (/circuit breaker/i.test(message)) return 'circuit_breaker_open';
	const httpMatch = message.match(/\bHTTP\s+([45]\d\d)\b/i);
	if (httpMatch) return `http_${httpMatch[1]}`;
	if (/timeout|timed[ -]?out|aborted|ETIMEDOUT/i.test(message) || /AbortError|TimeoutError/i.test(name)) return 'timeout';
	if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up/i.test(message)) return 'network_error';
	return message ? 'request_failed' : null;
}

function attachFailureReason(result, reason) {
	if (!result || typeof result !== 'object' || typeof reason !== 'string' || !reason.trim()) return result;
	Object.defineProperty(result, ENRICHMENT_FAILURE_REASON, {
		configurable: false,
		enumerable: false,
		value: reason.trim().slice(0, 64),
		writable: false,
	});
	return result;
}

function getTradingViewProviderStatus(enrichedAlert, failed) {
	if (failed) return 'failed';
	const status = enrichedAlert && enrichedAlert.tradingViewEnrichmentStatus;
	if (['full', 'partial', 'failed'].includes(status)) return status;
	if (enrichedAlert && enrichedAlert.tradingViewEnrichmentApplied === true) return 'full';
	return enrichedAlert ? 'partial' : 'failed';
}

function attachProviderOutcomes(result, outcomes) {
	if (!result || typeof result !== 'object' || !Object.keys(outcomes).length) return result;
	Object.defineProperty(result, ENRICHMENT_PROVIDER_OUTCOMES, {
		configurable: false,
		enumerable: false,
		value: outcomes,
		writable: false,
	});
	return result;
}

// CB-583 / Issue #583: when the post-call renderable-gate discards the
// enrichment result we want to drop its accumulated token spend so the
// `/api/alerts/summary` aggregates do not charge operators for
// invisible work. The shared tracker exposes a `reset()` method that
// zeroes every counter; we fall back to direct assignment when a
// non-standard tracker (e.g. test double) is provided.
function resetTokenUsage(tokenUsage) {
	if (!tokenUsage || typeof tokenUsage !== 'object') {
		return;
	}
	if (typeof tokenUsage.reset === 'function') {
		tokenUsage.reset();
		return;
	}
	tokenUsage.inputTokens = 0;
	tokenUsage.outputTokens = 0;
	tokenUsage.inputCost = 0;
	tokenUsage.outputCost = 0;
}

function mergeUnique(first = [], second = [], maxItems = 6) {
	const result = [];
	const seen = new Set();

	[first, second].forEach(group => {
		(group || []).forEach(item => {
			if (!item || typeof item !== 'string') {
				return;
			}

			if (!seen.has(item)) {
				seen.add(item);
				result.push(item);
			}
		});
	});

	return result.slice(0, maxItems);
}

function extractBacktickedValues(text = '') {
	if (!text || typeof text !== 'string') {
		return [];
	}

	const matches = [...text.matchAll(/`([^`]+)`/g)];
	return matches.map(match => match[1]).filter(Boolean);
}

function buildTechnicalLevels(levels = {}) {
	const supports = mergeUnique(levels.supports || [], [], 6);
	const resistances = mergeUnique(levels.resistances || [], [], 6);

	if (supports.length === 0 && resistances.length === 0) {
		return undefined;
	}

	return { supports, resistances };
}

function isOptionalRiskValue(value) {
	return (typeof value === 'number' && Number.isFinite(value))
		|| (typeof value === 'string' && value.trim().length > 0);
}

const ALLOWED_SETUP_TYPES = new Set(['breakout', 'mean_reversion', 'trend_continuation', 'reversal']);

function isValidSetupType(type) {
	return typeof type === 'string' && ALLOWED_SETUP_TYPES.has(type);
}

function isValidSetupEvidence(evidence) {
	return typeof evidence === 'string' && evidence.trim().length > 0;
}

function pickSetupType(...values) {
	return values.find(value => isValidSetupType(value));
}

function sanitizeSetupPairing(record) {
	if (!record || typeof record !== 'object' || record instanceof Error) return record;
	const hasType = isValidSetupType(record.setup_type);
	const hasEvidence = isValidSetupEvidence(record.setup_evidence);

	if (hasType && hasEvidence) {
		const trimmed = record.setup_evidence.trim();
		if (record.setup_evidence !== trimmed) {
			return { ...record, setup_evidence: trimmed };
		}
		return record;
	}

	if (record.setup_type === undefined && record.setup_evidence === undefined) {
		return record;
	}

	const sanitized = { ...record };
	delete sanitized.setup_type;
	delete sanitized.setup_evidence;
	return sanitized;
}

// GH-599: a provider block counts as complete when it carries both directional levels and
// a usable risk/reward ratio. The ratio requirement stays deliberately strict because an MCP
// ATR block legitimately omits `current_price` (its levels come from the analysis, not from a
// quoted entry), and relaxing it here would let a timeframe heuristic displace real ATR levels.
// Repairing a grounded block that is missing only the ratio is `completeGroundedRiskMetadata`'s job.
function hasCompleteRiskMetadata(value = {}) {
	return ['invalidation_level', 'target_level', 'risk_reward_ratio']
		.every(field => isOptionalRiskValue(value[field]));
}

// GH-599: complete a grounded block that has both levels and an entry price but is missing
// the optional ratio, so real provider levels are preserved instead of being overwritten by
// a derived-quote heuristic plan.
//
// A returned `side: null` means the block is NOT salvageable and the caller must fall back
// to a derived plan: the entry price is missing/non-positive, or the levels sit on the wrong
// side of entry (a BUY whose stop is above entry has no R:R to express).
// `computeDeterministicRiskReward` already encodes exactly those rejections.
//
// Accepts either a provider block (carrying `current_price`) or the internal selection
// record from `selectRiskMetadata()` (carrying `riskLevelsEntryPrice`). The caller's parse is
// reused so the adapter and `applyDeterministicRiskReward` cannot disagree on `side`: the
// adapter's ratio is trusted as already-valid at persist time and is never re-checked.
function completeGroundedRiskMetadata(value = {}, parsedSignal) {
	const side = parsedSignal && parsedSignal.side ? parsedSignal.side : null;
	if (!side) {
		return { side: null };
	}

	const riskRewardRatio = computeDeterministicRiskReward({
		entry: value.riskLevelsEntryPrice ?? value.current_price,
		invalidation: value.invalidation_level,
		target: value.target_level,
		side,
	});
	if (riskRewardRatio === null || !(riskRewardRatio > 0)) {
		return { side: null };
	}

	return {
		side,
		invalidation_level: value.invalidation_level,
		target_level: value.target_level,
		risk_reward_ratio: riskRewardRatio,
	};
}

// GH-1229: a heuristic per-timeframe percentage plan is NOT a provider-derived level.
// It is numerically complete, so it must not outrank a real support/resistance level
// just by virtue of filling all three fields. `levelsSource` is the provenance signal
// that lets the merge weigh it below a genuine provider block.
//
// Precedence, highest first:
//   1. ATR/MCP levels  - real provider data
//   2. Gemini levels   - real provider data (support/resistance parsed from grounding)
//   3. heuristic MCP   - per-timeframe percentage guess, used only as a last resort
function isHeuristicRiskBlock(value = {}) {
	return value.levelsSource === 'fallback-trade-plan';
}

// GH-599: a block that has both directional levels plus an entry price is a real provider
// block even when the optional ratio is absent. Selection must still consider it, otherwise
// the merge path finds no source at all and the grounded levels never reach the repair branch.
function isUsableRiskBlock(value = {}) {
	return hasCompleteRiskMetadata(value)
		|| (toPositiveFiniteNumber(value.current_price) !== null
			&& isOptionalRiskValue(value.invalidation_level)
			&& isOptionalRiskValue(value.target_level));
}

function selectRiskMetadata(gemini = {}, mcp = {}) {
	const gem = gemini || {};
	const m = mcp || {};
	const mcpApplied = hasAppliedMcpLevels(m);
	const mcpComplete = hasCompleteRiskMetadata(m);
	const heuristicMcp = mcpComplete && isHeuristicRiskBlock(m);
	const source = [
		!heuristicMcp && isUsableRiskBlock(m) ? m : null,
		isUsableRiskBlock(gem) ? gem : null,
		heuristicMcp ? m : null,
	].find(Boolean) || null;

	const mcpType = mcpApplied ? pickSetupType(m.setup_type) : undefined;
	const geminiType = pickSetupType(gem.setup_type);

	let setupType;
	let setupEvidence;

	if (mcpType && isValidSetupEvidence(m.setup_evidence)) {
		setupType = mcpType;
		setupEvidence = m.setup_evidence.trim();
	} else if (mcpType && mcpType === geminiType && isValidSetupEvidence(gem.setup_evidence)) {
		setupType = mcpType;
		setupEvidence = gem.setup_evidence.trim();
	} else if (geminiType && isValidSetupEvidence(gem.setup_evidence)) {
		setupType = geminiType;
		setupEvidence = gem.setup_evidence.trim();
	}

	const hasPair = Boolean(setupType && setupEvidence);

	if (!source) {
		return {
			...(hasPair ? { setup_type: setupType, setup_evidence: setupEvidence } : {}),
		};
	}

	const entryPrice = toPositiveFiniteNumber(source.current_price);
	return {
		invalidation_level: source.invalidation_level,
		target_level: source.target_level,
		risk_reward_ratio: source.risk_reward_ratio,
		// INTERNAL key, deliberately not named `current_price`: this record is spread into the
		// emitted payload after `current_price` has been resolved (MCP price wins over Gemini),
		// so the obvious name would silently overwrite the winning entry price with the losing
		// block's. It exists only so the caller can complete a missing ratio from the same
		// levels it selected (GH-599).
		...(entryPrice !== null ? { riskLevelsEntryPrice: entryPrice } : {}),
		// Reports WHICH block actually supplied the risk levels, so a caller cannot
		// describe a rejected heuristic block as the origin of the emitted levels.
		riskLevelsSource: source === m ? (m.levelsSource || 'tradingview-mcp') : 'gemini-grounding',
		...(hasPair ? { setup_type: setupType, setup_evidence: setupEvidence } : {}),
	};
}

// GH-509 / CB-226: MCP levels win whenever MCP enrichment produced data (full or
// partial). Gemini-parsed levels are a fail-open fallback for the common outage case
// (status failed/undefined or enrichment never ran), and are provenance-tagged so
// downstream consumers can distinguish provider quality.
function hasAppliedMcpLevels(mcp = {}) {
	if (!mcp) return false;
	const status = mcp.tradingViewEnrichmentStatus;
	if (status === 'full' || status === 'partial') {
		return true;
	}

	if (mcp.tradingViewEnrichmentApplied === true && status !== 'failed') {
		return true;
	}

	return hasCompleteRiskMetadata(mcp) && status !== 'failed';
}

function buildMergedTechnicalLevels(gemini = {}, mcp = {}) {
	const mcpLevels = mcp.technical_levels || { supports: [], resistances: [] };
	const merged = buildTechnicalLevels({
		supports: mergeUnique([], mcpLevels.supports || []),
		resistances: mergeUnique([], mcpLevels.resistances || []),
	});

	if (merged) {
		return { levels: merged, levelsSource: undefined };
	}

	if (!hasAppliedMcpLevels(mcp)) {
		const geminiOnly = buildTechnicalLevels({
			supports: mergeUnique((gemini.technical_levels || {}).supports || [], []),
			resistances: mergeUnique((gemini.technical_levels || {}).resistances || [], []),
		});

		if (geminiOnly) {
			return { levels: geminiOnly, levelsSource: 'gemini-grounding' };
		}
	}

	return { levels: undefined, levelsSource: undefined };
}

function extractPriorityMcpInsights(mcp = {}) {
	if (!mcp.confluenceData || !hasConfluenceEvidence(mcp.confluenceData) || !Array.isArray(mcp.insights)) {
		return [];
	}

	return mcp.insights.filter(isConfluenceInsight);
}

function isConfluenceInsight(insight) {
	return typeof insight === 'string'
		&& (insight.startsWith('Confluencia:') || insight.startsWith('Confluencia contradictoria:'));
}

function hasContradictoryConfluence(mcp = {}) {
	if (mcp && mcp.confluenceData) {
		if (!hasConfluenceEvidence(mcp.confluenceData)) return false;
		const conf = mcp.confluenceData.confluence || mcp.confluenceData;
		if (conf) {
			const signalsAgree = conf.signals_agree;
			if (signalsAgree === false || ['NO', 'FALSE', '0'].includes(String(signalsAgree).toUpperCase())) {
				return true;
			}
			const rec = String(conf.recommendation || conf.action || '').toUpperCase();
			const isSell = rec.includes('SELL') || rec.includes('VENTA') || rec.includes('SHORT');
			const isBuy = rec.includes('BUY') || rec.includes('COMPRA') || rec.includes('LONG');
			if (mcp.sentiment === 'BEARISH' && isBuy) {
				return true;
			}
			if (mcp.sentiment === 'BULLISH' && isSell) {
				return true;
			}
		}
	}

	return hasContradictoryConfluenceInsight(mcp);
}

function hasContradictoryConfluenceInsight(mcp = {}) {
	return Array.isArray(mcp && mcp.insights)
		&& mcp.insights.some(insight => typeof insight === 'string' && insight.startsWith('Confluencia contradictoria:'));
}

function applySignCoherenceGuard(sentiment, score) {
	const clampedScore = typeof score === 'number' && Number.isFinite(score)
		? Math.max(-1, Math.min(1, score))
		: 0;

	if (sentiment === 'BEARISH') {
		const finalScore = clampedScore > 0
			? -clampedScore
			: (clampedScore < 0 ? clampedScore : -0.5);
		return { sentiment: 'BEARISH', sentiment_score: finalScore };
	}

	if (sentiment === 'BULLISH') {
		const finalScore = clampedScore < 0
			? -clampedScore
			: (clampedScore > 0 ? clampedScore : 0.5);
		return { sentiment: 'BULLISH', sentiment_score: finalScore };
	}

	return { sentiment: 'NEUTRAL', sentiment_score: 0 };
}

function selectSentimentAndScore(gemini = {}, mcp = {}) {
	const isMcpApplied = mcp.tradingViewEnrichmentApplied === true
		|| (mcp.tradingViewEnrichmentApplied !== false && Boolean(mcp.sentiment || typeof mcp.sentiment_score === 'number' || mcp.confluenceData || (Array.isArray(mcp.insights) && mcp.insights.length > 0)));

	const geminiSentiment = (typeof gemini.sentiment === 'string' && ['BULLISH', 'BEARISH', 'NEUTRAL'].includes(gemini.sentiment))
		? gemini.sentiment
		: null;
	const geminiScore = (typeof gemini.sentiment_score === 'number' && Number.isFinite(gemini.sentiment_score))
		? gemini.sentiment_score
		: null;
	const mcpSentiment = (typeof mcp.sentiment === 'string' && ['BULLISH', 'BEARISH', 'NEUTRAL'].includes(mcp.sentiment))
		? mcp.sentiment
		: null;
	const mcpScore = (typeof mcp.sentiment_score === 'number' && Number.isFinite(mcp.sentiment_score))
		? mcp.sentiment_score
		: null;

	const contradictoryConfluence = isMcpApplied && hasContradictoryConfluence(mcp);

	// Detect conflict between providers
	const hasLabelConflict = isMcpApplied && geminiSentiment && mcpSentiment
		&& geminiSentiment !== 'NEUTRAL' && mcpSentiment !== 'NEUTRAL'
		&& geminiSentiment !== mcpSentiment;
	const hasScoreConflict = isMcpApplied && geminiScore !== null && mcpScore !== null
		&& ((geminiScore > 0 && mcpScore < 0) || (geminiScore < 0 && mcpScore > 0));
	const sentimentConflict = hasLabelConflict || hasScoreConflict;

	let chosenSentiment = 'NEUTRAL';
	let chosenScore = 0;

	if (contradictoryConfluence) {
		chosenSentiment = mcpSentiment || 'NEUTRAL';
		chosenScore = mcpScore !== null ? mcpScore : (chosenSentiment === 'BEARISH' ? -0.5 : chosenSentiment === 'BULLISH' ? 0.5 : 0);
	} else if (sentimentConflict) {
		console.warn('[Alert] Sentiment conflict between Gemini and TradingView MCP; selecting MCP indicators over LLM prose');
		chosenSentiment = mcpSentiment || 'NEUTRAL';
		chosenScore = mcpScore !== null ? mcpScore : (chosenSentiment === 'BEARISH' ? -0.5 : chosenSentiment === 'BULLISH' ? 0.5 : 0);
	} else if (geminiSentiment !== null || geminiScore !== null) {
		chosenSentiment = geminiSentiment || 'NEUTRAL';
		chosenScore = geminiScore !== null ? geminiScore : (chosenSentiment === 'BEARISH' ? -0.5 : chosenSentiment === 'BULLISH' ? 0.5 : 0);
	} else if (isMcpApplied && (mcpSentiment !== null || mcpScore !== null)) {
		chosenSentiment = mcpSentiment || 'NEUTRAL';
		chosenScore = mcpScore !== null ? mcpScore : (chosenSentiment === 'BEARISH' ? -0.5 : chosenSentiment === 'BULLISH' ? 0.5 : 0);
	} else {
		chosenSentiment = mcpSentiment || geminiSentiment || 'NEUTRAL';
		chosenScore = mcpScore ?? geminiScore ?? 0;
	}

	const guarded = applySignCoherenceGuard(chosenSentiment, chosenScore);

	return {
		sentiment: guarded.sentiment,
		sentiment_score: guarded.sentiment_score,
		sentimentConflict: sentimentConflict ? true : undefined,
	};
}

function isMessageFooterMetadataEnabled() {
	return getRuntimeConfig().ENABLE_MESSAGE_FOOTER_METADATA;
}

function mergeEnrichmentSources(mcpSources, geminiSources) {
	const merged = [];
	const seen = new Set();
	for (const list of [mcpSources, geminiSources]) {
		if (!Array.isArray(list)) continue;
		for (const source of list) {
			if (!source || typeof source !== 'object') continue;
			const url = typeof source.url === 'string' ? source.url.trim() : '';
			const title = typeof source.title === 'string' ? source.title.trim() : '';
			const key = url ? `url:${url.toLowerCase()}` : (title ? `title:${title.toLowerCase()}` : null);
			if (!key || seen.has(key)) continue;
			seen.add(key);
			merged.push(source);
		}
	}
	return merged;
}

function mergeEnrichmentData(text, geminiEnriched, mcpEnriched, parsedSignal = null) {
	try {
		const gemini = geminiEnriched || {};
		const mcp = mcpEnriched || {};
		// Provenance of the entry price actually emitted below. MCP wins by precedence, so
		// it is the default — but a repaired risk block must be described honestly (see
		// the GH-599 consistency guard below).
		let priceSource;

		const { levels: technicalLevels, levelsSource: technicalLevelsSource } = buildMergedTechnicalLevels(gemini, mcp);

		const { sentiment, sentiment_score, sentimentConflict } = selectSentimentAndScore(gemini, mcp);

		const geminiBackticked = extractBacktickedValues(gemini.extraText);
		const groundingModelName = getGroundingModelName();
		const modelName = geminiBackticked[0] || groundingModelName;
		const groundingFromGemini = geminiBackticked[1] || groundingModelName;
		const groundingProviders = mergeUnique([groundingFromGemini], ['tradingview-mcp'], 8);
		const extraText = appendEnvironmentFooter(
			isMessageFooterMetadataEnabled()
				? '*Model used*: ' + '`' + `${modelName}` + '`' + '\n*Grounding*: ' + '`' + `${groundingProviders.join('`, `')}` + '`'
				: '',
		);
		const priorityMcpInsights = extractPriorityMcpInsights(mcp);
		const emptyConfluence = mcp.confluenceData && !hasConfluenceEvidence(mcp.confluenceData);
		const remainingMcpInsights = Array.isArray(mcp.insights)
			? mcp.insights.filter(insight => !priorityMcpInsights.includes(insight)
				&& !(emptyConfluence && isConfluenceInsight(insight)))
			: [];
		const insights = mergeUnique(
			priorityMcpInsights,
			mergeUnique(gemini.insights || [], remainingMcpInsights),
		);
		let optionalRiskMetadata = selectRiskMetadata(gemini, mcp);

		const mcpCurrentPrice = typeof mcp.current_price === 'number' && Number.isFinite(mcp.current_price) && mcp.current_price > 0
			? mcp.current_price
			: (mcp.price_data && typeof mcp.price_data.current_price === 'number' && Number.isFinite(mcp.price_data.current_price) && mcp.price_data.current_price > 0
				? mcp.price_data.current_price
				: null);
		// The price actually emitted. Starts as the MCP-preferred price and may be replaced
		// by the entry a repaired risk block was derived from, so that the stored
		// (entry, stop, target, ratio) tuple stays internally consistent.
		let mcpCurrentPriceForOutput = mcpCurrentPrice;

		// GH-1229: `levelsSource` describes where the emitted risk levels actually came
		// from. When MCP supplied only a heuristic block and Gemini won the precedence
		// fight, tagging the result `fallback-trade-plan` would describe a block that was
		// rejected. Prefer the chosen risk block's own provenance, falling back to the
		// technical_levels tag only when no risk block was selected.
		let levelsSource = optionalRiskMetadata.riskLevelsSource
			|| technicalLevelsSource
			|| mcp.levelsSource
			|| undefined;

		// The ratio is the only optional-risk field a provider may omit, so it is the only
		// gap worth repairing here. Gate on the ratio itself rather than on overall
		// completeness: a block that already carries every field must not be disturbed, and
		// a block missing the ratio should first be *completed*, not replaced.
		if (!isOptionalRiskValue(optionalRiskMetadata.risk_reward_ratio)) {
			const parsed = parsedSignal || parseTradingViewSignal(text);
			const grounded = completeGroundedRiskMetadata(optionalRiskMetadata, parsed);
			if (grounded.side) {
				optionalRiskMetadata = {
					...optionalRiskMetadata,
					risk_reward_ratio: grounded.risk_reward_ratio,
				};
				// GH-599 consistency guard: the ratio above was derived from the entry that
				// supplied the LEVELS. Emitting the MCP price alongside it would store a
				// triple whose ratio is not the ratio of its own fields — e.g. levels from a
				// grounded 100 and an MCP 110 store ratio 2, while anyone recomputing from the
				// stored entry gets 0.5. `applyDeterministicRiskReward` short-circuits on an
				// already-valid ratio, so nothing downstream would catch it.
				//
				// The prompt reads `current_price` from grounding snippets, which can be
				// stale, so this is systematic rather than incidental: the ratio is
				// systematically computed against the older quote while the document records
				// the newer one. Prefer the entry the ratio actually used, so the stored
				// `(entry, stop, target, ratio)` tuple is self-consistent and recomputable.
				// The grounded levels are the thing this issue exists to preserve, and they
				// were derived from this same price.
				if (optionalRiskMetadata.riskLevelsEntryPrice !== null) {
					mcpCurrentPriceForOutput = optionalRiskMetadata.riskLevelsEntryPrice;
					priceSource = optionalRiskMetadata.riskLevelsSource === 'gemini-grounding'
						? 'gemini-grounding' : (mcp.priceSource || 'tradingview-mcp');
				}
			} else if (!hasCompleteRiskMetadata(optionalRiskMetadata) && mcpCurrentPrice && parsed && parsed.side) {
				const fallback = calculateFallbackRiskLevels(mcpCurrentPrice, parsed.timeframe, parsed.side);
				if (fallback) {
					const candidateSetupType = optionalRiskMetadata.setup_type;
					const candidateSetupEvidence = optionalRiskMetadata.setup_evidence;
					const isPaired = isValidSetupType(candidateSetupType) && isValidSetupEvidence(candidateSetupEvidence);
					optionalRiskMetadata = {
						invalidation_level: fallback.invalidation_level,
						target_level: fallback.target_level,
						risk_reward_ratio: fallback.risk_reward_ratio,
						...(isPaired ? { setup_type: candidateSetupType, setup_evidence: candidateSetupEvidence.trim() } : {}),
					};
					// Unconditional, not `if (!levelsSource)`. This branch REPLACED the
					// selected block's levels with levels derived from the MCP quote, so the
					// stamp must describe what was actually emitted. The guard could never be
					// true anyway: reaching here requires a selected block, and every selected
					// block sets `riskLevelsSource`. The result was that rejected wrong-side
					// grounded levels were replaced by heuristic levels still tagged
					// `gemini-grounding`, which `resolveSignalOutcomePriceSource` then reads as
					// provider-grounded rather than derived.
					levelsSource = 'derived-quote';
				}
			}
		}

		const resolvedConfidence = resolveEnrichmentConfidence({
			explicitConfidence: mcp.confidence,
			confluenceData: mcp.confluenceData,
			multiTimeframeData: mcp.multiTimeframeData,
			geminiConfidence: gemini.budgetExceeded === true ? null : gemini.confidence,
		});

		return sanitizeSetupPairing({
			original_text: text,
			tradingViewEnrichmentApplied: mcp.tradingViewEnrichmentApplied === true,
			...(mcp.tradingViewEnrichmentStatus ? { tradingViewEnrichmentStatus: mcp.tradingViewEnrichmentStatus } : {}),
			sentiment,
			sentiment_score,
			...(resolvedConfidence !== null ? { confidence: resolvedConfidence } : {}),
			...(typeof gemini.sentiment_score_raw === 'number' && Number.isFinite(gemini.sentiment_score_raw)
				? { sentiment_score_raw: gemini.sentiment_score_raw }
				: {}),
			...(sentimentConflict ? { sentimentConflict: true } : {}),
			current_price: mcpCurrentPriceForOutput ?? gemini.current_price ?? null,
			...(mcpCurrentPriceForOutput !== null
				? {
					priceSource: priceSource || mcp.priceSource || (mcp.levelsSource === 'derived-quote' ? 'derived-quote' : 'tradingview-mcp'),
					// A quote currency from MCP describes the MCP price, which is no longer the
					// emitted one once a repaired block took over the entry. Dropping it is
					// correct: labelling the grounded entry with the MCP quote asset would
					// misreport what was stored.
					...(mcp.price_currency && priceSource === undefined ? { price_currency: mcp.price_currency } : {}),
				}
				: (gemini.current_price ? { priceSource: 'gemini-grounding', ...(gemini.price_currency ? { price_currency: gemini.price_currency } : {}) } : {})),
			...(mcp.price_data ? { price_data: mcp.price_data } : {}),
			insights,
			...(technicalLevels ? { technical_levels: technicalLevels } : {}),
			...(levelsSource ? { levelsSource } : {}),
			sources: mergeEnrichmentSources(mcp.sources, gemini.sources),
			truncated: !!(gemini.truncated || mcp.truncated),
			extraText,
			confluenceData: mcp.confluenceData || null,
			multiTimeframeData: mcp.multiTimeframeData || null,
			...(gemini.promptProvenance ? { promptProvenance: gemini.promptProvenance } : {}),
			...Object.fromEntries(
				Object.entries(optionalRiskMetadata)
					// Both keys are internal bookkeeping for the ratio-repair branch and must
					// never reach the emitted payload: `current_price` is resolved separately
					// above and must stay MCP-preferred.
					.filter(([key, value]) => key !== 'riskLevelsSource'
						&& key !== 'riskLevelsEntryPrice'
						&& value !== undefined),
			),
		});
	} catch (error) {
		console.warn('[Alert] mergeEnrichmentData encountered error, falling back:', error.message);
		const fallback = geminiEnriched || mcpEnriched || {};
		const guarded = applySignCoherenceGuard(fallback.sentiment || 'NEUTRAL', fallback.sentiment_score || 0);
		return sanitizeSetupPairing({
			original_text: text,
			...fallback,
			sentiment: guarded.sentiment,
			sentiment_score: guarded.sentiment_score,
		});
	}
}

async function enrichWithGemini(text, tokenUsage) {
	const {
		sentiment,
		sentiment_score,
		sentiment_score_raw,
		insights,
		sources,
		truncated,
		modelUsed,
		promptProvenance,
		technical_levels,
		invalidation_level,
		target_level,
		setup_type,
		setup_evidence,
		risk_reward_ratio,
		current_price,
		price_currency,
		confidence,
		budgetExceeded,
	} = await groundAlert({
		text,
		options: {
			preserveLanguage: true,
			tokenUsage,
		},
	});

	// Build footer with model metadata (controlled by env var, default: true)
	const enableFooter = isMessageFooterMetadataEnabled();
	const groundingModelName = getGroundingModelName();
	const modelName = modelUsed || groundingModelName;
	const extraText = appendEnvironmentFooter(enableFooter
		? '*Model used*: ' + '`' + `${modelName}` + '`' + '\n*Grounding*: ' + '`' + `${groundingModelName}` + '`'
		: '');

	const hasSentiment = typeof sentiment === 'string' || typeof sentiment_score === 'number';
	const guarded = hasSentiment ? applySignCoherenceGuard(sentiment, sentiment_score) : null;
	const validatedConfidence = budgetExceeded === true ? null : normalizeConfidenceUnit(confidence);

	return {
		original_text: text,
		...(guarded ? { sentiment: guarded.sentiment, sentiment_score: guarded.sentiment_score } : {}),
		...(typeof sentiment_score_raw === 'number' && Number.isFinite(sentiment_score_raw)
			? { sentiment_score_raw }
			: {}),
		...(validatedConfidence !== null ? { confidence: validatedConfidence } : {}),
		insights,
		sources,
		truncated,
		extraText,
		...(promptProvenance ? { promptProvenance } : {}),
		...(technical_levels ? { technical_levels } : {}),
		...(current_price ? { priceSource: 'gemini-grounding' } : {}),
		...Object.fromEntries(
			Object.entries(sanitizeSetupPairing({ invalidation_level, target_level, setup_type, setup_evidence, risk_reward_ratio, current_price, price_currency }))
				.filter(([, value]) => value !== undefined),
		),
	};
}

/**
 * Derives a search query from alert text
 * @param {string} alertText Raw text to derive query from
 * @param {number} maxLength Maximum length for the generated query
 * @returns {Promise<{query: string, confidence: number}>}
 */
async function deriveSearchQuery(alertText, maxLength = 150) {
	const { text } = validateAlert(alertText);

	try {
		const { query, confidence } = await groundAlert.deriveSearchQuery(text, { maxLength });
		return { query, confidence };
	} catch (error) {
		// Fallback to simple approach if LLM fails
		const cleanText = text
			.replace(/[^\w\s]/g, ' ')
			.replace(/\s+/g, ' ')
			.trim();

		// Preserve whole words up to maxLength
		let query = cleanText;
		if (query.length > maxLength) {
			query = query.substring(0, maxLength);
			query = query.substring(0, query.lastIndexOf(' '));
		}

		// Add context keywords for financial/crypto alerts
		query += ' crypto cryptocurrency market news';

		return {
			query,
			// Lower confidence when using fallback
			confidence: 0.5,
		};
	}
}

/**
 * Enriches an alert with grounded context using Gemini
 *
 * Returns an EnrichedAlert object where:
 * - `original_text` comes from the webhook request body
 * - `sources` are derived from `genaiClient.search` `searchResults`
 *
 * @see specs/004-enrich-alert-output/contracts/api.md for the full data contract
 * @param {import('./types').Alert} alert
 * @returns {Promise<import('./types').EnrichedAlert>}
 */
async function enrichAlert(alert, options = {}) {
	// Support being called with either a plain text string or an object
	// { text, metadata }
	const inputText = (typeof alert === 'string') ? alert : (alert && typeof alert.text === 'string' ? alert.text : alert);
	const metadata = (alert && alert.metadata) ? alert.metadata : null;
	const tokenUsage = options.tokenUsage;
	// GH-599: the caller already parsed this exact text for persistence and outcome
	// eligibility. Accepting its parse keeps the side used for deterministic risk/reward
	// identical in the adapter and at persist time, instead of each re-deriving it and
	// risking a disagreement that persists an unchallenged wrong-direction ratio.
	const sharedParsedSignal = options.parsedSignal || null;

	const validated = validateAlert(inputText, metadata);
	// validateAlert may return either a string (when mocked in tests) or an object { text, metadata }
	const text = (typeof validated === 'string') ? validated : (validated && validated.text) ? validated.text : inputText;
	const isBudgetExceeded = tokenCostBudgetService.isBudgetExceeded();
	if (isBudgetExceeded) {
		console.warn('[Alert] Daily token cost budget exceeded, disabling Gemini grounding for alert');
	}
	const isGeminiEnabled = getRuntimeConfig().ENABLE_GEMINI_GROUNDING && !isBudgetExceeded;
	const shouldUseTradingViewData = options.useTradingViewData === true;
	const isMcpEnabled = shouldUseTradingViewData && tradingViewMcpService.isEnabled();
	let geminiStatus = isGeminiEnabled ? 'pending' : 'not_attempted';
	let tradingViewMcpStatus = isMcpEnabled ? 'pending' : 'not_attempted';
	let tradingViewMcpFailureReason = null;
	const withProviderOutcomes = (result) => {
		const withOutcomes = attachProviderOutcomes(sanitizeSetupPairing(result), {
			...(isGeminiEnabled ? { gemini: { status: geminiStatus } } : {}),
			...(isMcpEnabled ? { tradingViewMcp: { status: tradingViewMcpStatus } } : {}),
		});
		if (tradingViewMcpStatus === 'failed' && tradingViewMcpFailureReason) {
			return attachFailureReason(withOutcomes, tradingViewMcpFailureReason);
		}
		return withOutcomes;
	};

	if (!isGeminiEnabled && !isMcpEnabled) {
		return null;
	}

	const onTradingViewFailureReason = typeof options.onTradingViewFailureReason === 'function'
		? options.onTradingViewFailureReason
		: null;
	const notifyFailureReason = (reason) => {
		if (onTradingViewFailureReason && typeof reason === 'string' && reason.trim()) {
			onTradingViewFailureReason(reason.trim().slice(0, 64));
		}
	};

	let mcpEnrichedAlert = null;
	let mcpEnrichmentFailed = false;
	if (isMcpEnabled) {
		const providerMode = resolveProviderMode();
		const canFallbackToNative = providerMode === 'auto'
			&& typeof tradingViewMcpService.enrichFromAlertTextWithNative === 'function';
		const rawBudgetMs = Number(tradingViewMcpService.getConfig?.()?.enrichmentBudgetMs);
		const enrichmentBudgetMs = Number.isFinite(rawBudgetMs) && rawBudgetMs > 0 ? rawBudgetMs : 0;
		const enrichmentStartedAt = Date.now();
		const recordFinalEnrichmentOutcome = (status, failureReason = null, provider = 'mcp') => {
			if (typeof tradingViewMcpService._recordEnrichmentStatus === 'function' && (status === 'full' || status === 'partial' || status === 'failed')) {
				const reason = status === 'failed' ? failureReason : null;
				if (provider && provider !== 'mcp') {
					tradingViewMcpService._recordEnrichmentStatus(status, reason, { provider });
				} else {
					tradingViewMcpService._recordEnrichmentStatus(status, reason);
				}
			}
		};
		let nativeFallbackAttempted = false;
		const tryNativeFallback = async (reasonForLog) => {
			if (!canFallbackToNative) return null;
			const remainingBudgetMs = enrichmentBudgetMs > 0
				? enrichmentBudgetMs - (Date.now() - enrichmentStartedAt)
				: null;
			if (remainingBudgetMs !== null && remainingBudgetMs <= 0) {
				console.warn(`[Alert] TradingView MCP unavailable (${reasonForLog}); enrichment budget exhausted (${enrichmentBudgetMs}ms), skipping native fallback`);
				return null;
			}
			nativeFallbackAttempted = true;
			try {
				const nativeOptions = remainingBudgetMs !== null
					? { tokenUsage, budgetMs: remainingBudgetMs, recordStatus: false }
					: { tokenUsage, recordStatus: false };
				const nativeResult = await tradingViewMcpService.enrichFromAlertTextWithNative(text, nativeOptions);
				if (nativeResult) {
					console.warn(`[Alert] TradingView MCP unavailable (${reasonForLog}); applied native market analysis fallback`);
					return nativeResult;
				}
			} catch (nativeError) {
				console.warn(`[Alert] Native enrichment fallback failed after MCP failure (${reasonForLog}): ${nativeError.message}`);
			}
			return null;
		};

		if (providerMode === 'auto' && canFallbackToNative && typeof tradingViewMcpService.shouldFallbackToNative === 'function' && tradingViewMcpService.shouldFallbackToNative()) {
			tradingViewMcpFailureReason = 'circuit_breaker_open';
			mcpEnrichedAlert = await tryNativeFallback('circuit_breaker_open');
			if (mcpEnrichedAlert) {
				tradingViewMcpStatus = getTradingViewProviderStatus(mcpEnrichedAlert, false);
				tradingViewMcpFailureReason = null;
				recordFinalEnrichmentOutcome(tradingViewMcpStatus, null, 'native-fallback');
			} else {
				tradingViewMcpStatus = 'failed';
				recordFinalEnrichmentOutcome('failed', tradingViewMcpFailureReason, nativeFallbackAttempted ? 'native-fallback' : 'mcp');
				notifyFailureReason(tradingViewMcpFailureReason);
			}
		} else {
			try {
				const mcpCallOptions = canFallbackToNative ? { tokenUsage, recordStatus: false } : { tokenUsage };
				mcpEnrichedAlert = await tradingViewMcpService.enrichFromAlertText(text, mcpCallOptions);
				tradingViewMcpStatus = getTradingViewProviderStatus(mcpEnrichedAlert, false);
				if (!mcpEnrichedAlert) {
					if (typeof tradingViewMcpService.isBreakerOpen === 'function' && tradingViewMcpService.isBreakerOpen()) {
						tradingViewMcpFailureReason = 'circuit_breaker_open';
					} else if (typeof tradingViewMcpService.getLastEnrichmentFailureReason === 'function') {
						tradingViewMcpFailureReason = tradingViewMcpService.getLastEnrichmentFailureReason();
					}
					const nativeResult = canFallbackToNative && tradingViewMcpFailureReason
						? await tryNativeFallback(tradingViewMcpFailureReason)
						: null;
					if (nativeResult) {
						mcpEnrichedAlert = nativeResult;
						tradingViewMcpStatus = getTradingViewProviderStatus(mcpEnrichedAlert, false);
						tradingViewMcpFailureReason = null;
						if (canFallbackToNative) {
							recordFinalEnrichmentOutcome(tradingViewMcpStatus, null, 'native-fallback');
						}
					} else {
						if (canFallbackToNative && tradingViewMcpStatus === 'failed') {
							recordFinalEnrichmentOutcome('failed', tradingViewMcpFailureReason, nativeFallbackAttempted ? 'native-fallback' : 'mcp');
						}
						notifyFailureReason(tradingViewMcpFailureReason);
					}
				} else if (canFallbackToNative) {
					recordFinalEnrichmentOutcome(tradingViewMcpStatus);
				}
			} catch (error) {
				const reason = resolveMcpFailureReason(error);
				const nativeResult = await tryNativeFallback(reason || 'mcp_error');
				if (nativeResult) {
					mcpEnrichedAlert = nativeResult;
					mcpEnrichmentFailed = false;
					tradingViewMcpStatus = getTradingViewProviderStatus(mcpEnrichedAlert, false);
					tradingViewMcpFailureReason = null;
					if (canFallbackToNative) {
						recordFinalEnrichmentOutcome(tradingViewMcpStatus, null, 'native-fallback');
					}
				} else {
					mcpEnrichmentFailed = true;
					tradingViewMcpStatus = 'failed';
					tradingViewMcpFailureReason = reason;
					if (canFallbackToNative) {
						recordFinalEnrichmentOutcome('failed', tradingViewMcpFailureReason, nativeFallbackAttempted ? 'native-fallback' : 'mcp');
					}
					notifyFailureReason(tradingViewMcpFailureReason);
					console.warn('[Alert] TradingView MCP enrichment failed, continuing with grounding flow:', error.message);
				}
			}
		}
	}

	if (tokenUsage && typeof tokenUsage.addSource === 'function' && mcpEnrichedAlert) {
		const addMissingSource = (name, usage) => {
			if (usage && !tokenUsage.bySource?.[name]) {
				tokenUsage.addSource(name, usage);
			}
		};
		addMissingSource('tradingviewMcp', mcpEnrichedAlert.tokenUsage);
		addMissingSource('volumeConfirmation', mcpEnrichedAlert.volumeTokenUsage);
		addMissingSource('confluence', mcpEnrichedAlert.confluenceTokenUsage);
	}

	if (!isGeminiEnabled) {
		if (mcpEnrichmentFailed || !mcpEnrichedAlert) {
			const fallbackPlan = await deriveFallbackTradePlan(text).catch(() => null);
			if (fallbackPlan) {
				const sideSentiment = fallbackPlan.side === 'SELL' ? 'BEARISH' : 'BULLISH';
				const sideScore = fallbackPlan.side === 'SELL' ? -0.55 : 0.55;
				return withProviderOutcomes({
					original_text: text,
					sentiment: sideSentiment,
					sentiment_score: sideScore,
					insights: [`Señal de ${fallbackPlan.side === 'SELL' ? 'VENTA' : 'COMPRA'} detectada para ${fallbackPlan.symbol}`],
					technical_levels: { supports: [], resistances: [] },
					current_price: fallbackPlan.current_price,
					price_data: fallbackPlan.price_data,
					invalidation_level: fallbackPlan.invalidation_level,
					target_level: fallbackPlan.target_level,
					risk_reward_ratio: fallbackPlan.risk_reward_ratio,
					...(fallbackPlan.setup_type ? { setup_type: fallbackPlan.setup_type } : {}),
					levelsSource: 'derived-quote',
					sources: [],
					truncated: false,
					extraText: appendEnvironmentFooter('*Model used*: `derived-quote`'),
				});
			}
			throw withProviderOutcomes(new Error('TradingView MCP enrichment failed'));
		}
		if (mcpEnrichedAlert) {
			const guarded = applySignCoherenceGuard(mcpEnrichedAlert.sentiment, mcpEnrichedAlert.sentiment_score);
			return withProviderOutcomes({
				...mcpEnrichedAlert,
				sentiment: guarded.sentiment,
				sentiment_score: guarded.sentiment_score,
			});
		}
		return mcpEnrichedAlert;
	}

	const geminiTracker = tokenUsage && typeof tokenUsage.addSource === 'function'
		? new TokenUsageTracker(tokenUsage.defaultFeature)
		: null;
	const geminiUsageTarget = geminiTracker || tokenUsage;
	const addGeminiSource = () => {
		if (geminiTracker && (geminiTracker.inputTokens > 0 || geminiTracker.outputTokens > 0)) {
			tokenUsage.addSource('geminiGrounding', geminiTracker);
		}
	};

	try {
		const geminiEnrichedAlert = await enrichWithGemini(text, geminiUsageTarget);
		addGeminiSource();
		geminiStatus = geminiEnrichedAlert ? 'full' : 'failed';

		// CB-583 / Issue #583: when TradingView MCP is enabled and produced
		// renderable output, prefer that path. When MCP is absent or the
		// Gemini-only call produced unrenderable output (no insights, no
		// sources, no technical levels, no risk metadata), discard the call
		// entirely so callers see `enriched: false` instead of paying for
		// invisible output. Token usage is reset so the call doesn't show
		// up in cost aggregates.
		if (mcpEnrichedAlert) {
			const merged = mergeEnrichmentData(text, geminiEnrichedAlert, mcpEnrichedAlert, sharedParsedSignal);
			if (isMcpEnabled && !isEnrichmentRenderable(merged)) {
				console.debug('[Alert] Skipping merged enrichment: no renderable insights/sources/levels/risk');
				resetTokenUsage(tokenUsage);
				return null;
			}
			return withProviderOutcomes(merged);
		}

		if (geminiEnrichedAlert) {
			const guarded = applySignCoherenceGuard(geminiEnrichedAlert.sentiment, geminiEnrichedAlert.sentiment_score);
			let result = {
				...geminiEnrichedAlert,
				sentiment: guarded.sentiment,
				sentiment_score: guarded.sentiment_score,
				// GH-509 / CB-226: on the Gemini-only path (MCP absent or failed), any
				// Gemini-parsed levels are fallback data and carry provenance.
				...(geminiEnrichedAlert.technical_levels ? { levelsSource: 'gemini-grounding' } : {}),
			};

			// Only the missing ratio is worth repairing, so gate on that. A block that already
			// carries the ratio must not be disturbed, and a block missing it should first be
			// *completed* from its own levels rather than replaced.
			if (!isOptionalRiskValue(geminiEnrichedAlert.risk_reward_ratio)) {
				// A grounded block missing ONLY the optional ratio is completed arithmetically
				// so the grounded entry price and levels survive (GH-599). Only a block that
				// is genuinely unusable (no usable entry, or levels on the wrong side of it)
				// falls through to the derived-quote heuristic plan below.
				const grounded = completeGroundedRiskMetadata(geminiEnrichedAlert, sharedParsedSignal || parseTradingViewSignal(text));
				if (grounded.side) {
					// Only the ratio is new here: the levels came from the same object
					// `result` was spread from, so they are already in place.
					result = { ...result, risk_reward_ratio: grounded.risk_reward_ratio };
				} else {
					const fallbackPlan = await deriveFallbackTradePlan(text).catch(() => null);
					if (fallbackPlan) {
						result = {
							...result,
							current_price: fallbackPlan.current_price,
							priceSource: 'derived-quote',
							price_data: fallbackPlan.price_data,
							invalidation_level: fallbackPlan.invalidation_level,
							target_level: fallbackPlan.target_level,
							risk_reward_ratio: fallbackPlan.risk_reward_ratio,
							...(result.setup_type || fallbackPlan.setup_type ? { setup_type: result.setup_type || fallbackPlan.setup_type } : {}),
							levelsSource: 'derived-quote',
						};
						delete result.price_currency;
					}
				}
			}

			// CB-583 / Issue #583: Gemini-only path. After risk-metadata
			// fallback, if the result is still unrenderable, drop it and
			// reset token usage. This is the safety net for the pre-call
			// heuristic above: even when context looked renderable, an
			// empty/short Gemini response is discarded.
			if (!isEnrichmentRenderable(result)) {
				console.debug('[Alert] Skipping Gemini-only enrichment: no renderable insights/sources/levels/risk');
				resetTokenUsage(tokenUsage);
				return null;
			}

			return withProviderOutcomes(result);
		}

		return withProviderOutcomes(geminiEnrichedAlert);
	} catch (error) {
		addGeminiSource();
		geminiStatus = 'failed';
		if (mcpEnrichedAlert) {
			console.warn('[Alert] Gemini grounding failed, using TradingView MCP enrichment:', error.message);
			const guarded = applySignCoherenceGuard(mcpEnrichedAlert.sentiment, mcpEnrichedAlert.sentiment_score);
			return withProviderOutcomes({
				...mcpEnrichedAlert,
				sentiment: guarded.sentiment,
				sentiment_score: guarded.sentiment_score,
			});
		}

		const fallbackPlan = await deriveFallbackTradePlan(text).catch(() => null);
		if (fallbackPlan) {
			const sideSentiment = fallbackPlan.side === 'SELL' ? 'BEARISH' : 'BULLISH';
			const sideScore = fallbackPlan.side === 'SELL' ? -0.55 : 0.55;
			return withProviderOutcomes({
				original_text: text,
				sentiment: sideSentiment,
				sentiment_score: sideScore,
				insights: [`Señal de ${fallbackPlan.side === 'SELL' ? 'VENTA' : 'COMPRA'} detectada para ${fallbackPlan.symbol}`],
				technical_levels: { supports: [], resistances: [] },
				current_price: fallbackPlan.current_price,
				price_data: fallbackPlan.price_data,
				invalidation_level: fallbackPlan.invalidation_level,
				target_level: fallbackPlan.target_level,
				risk_reward_ratio: fallbackPlan.risk_reward_ratio,
				...(fallbackPlan.setup_type ? { setup_type: fallbackPlan.setup_type } : {}),
				levelsSource: 'derived-quote',
				sources: [],
				truncated: false,
				extraText: appendEnvironmentFooter('*Model used*: `derived-quote`'),
			});
		}

		throw withProviderOutcomes(new Error(`Alert enrichment failed: ${error.message}`));
	}
}

module.exports = {
	deriveSearchQuery,
	enrichAlert,
	ENRICHMENT_PROVIDER_OUTCOMES,
	ENRICHMENT_FAILURE_REASON,
	_selectRiskMetadataForTesting: selectRiskMetadata,
	_mergeEnrichmentDataForTesting: mergeEnrichmentData,
	_sanitizeSetupPairingForTesting: sanitizeSetupPairing,
};
