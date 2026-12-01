'use strict';

const { parseTradingViewSignal } = require('../../tradingview/parseTradingViewSignal');
const { toPositiveFiniteNumber, computeDeterministicRiskReward } = require('../../tradingview/riskRewardMath');

function extractEntryTrigger(originalText) {
	if (typeof originalText !== 'string') return null;
	// A provider-generated entry price is not proof of a caller-supplied trigger.
	// Accept only one explicit, unambiguous trigger line from the original alert.
	const triggerLines = originalText
		.split(/\r?\n/)
		.filter(line => /^[ \t]*entry trigger[ \t]*:/i.test(line));
	if (triggerLines.length !== 1) return null;
	const triggerMatch = triggerLines[0].match(/^[ \t]*entry trigger[ \t]*:[ \t]*(\d+(?:\.\d+)?)[ \t]*$/i);
	return triggerMatch ? toPositiveFiniteNumber(triggerMatch[1]) : null;
}

function buildTradePlanFields(enriched, { quote, trigger, entry, side, stop, target, validStop, validTarget, ratio }) {
	const source = enriched.levelsSource;
	const provenance = source === 'derived-quote' || source === 'fallback-trade-plan'
		? 'provisional percentage-based fallback (at least one level)'
		: source === 'tradingview-mcp'
			? 'technical levels'
			: 'unavailable or unverified';
	const fields = [];
	if (enriched.setup_type) fields.push(['Setup', String(enriched.setup_type)]);
	if (quote !== null) fields.push(['Reference quote', String(quote)]);
	if (quote !== null && enriched.priceSource) fields.push(['Quote source', String(enriched.priceSource)]);
	const priceDataMatches = quote !== null && toPositiveFiniteNumber(enriched.price_data?.current_price) === quote
		&& enriched.priceSource !== 'gemini-grounding';
	const rawTime = priceDataMatches ? enriched.price_data?.timestamp : null;
	if (typeof rawTime === 'string' && !Number.isNaN(Date.parse(rawTime))) {
		fields.push(['Quote time', new Date(rawTime).toISOString()]);
	}
	if (trigger !== null) fields.push(['Entry trigger', String(trigger)]);
	fields.push(['Plan', ratio === null ? 'unavailable or unverified' : provenance]);
	if (ratio !== null && source) fields.push(['Plan source', String(source)]);
	if (stop !== null && (validStop || !entry || !side)) {
		fields.push(['Invalidation', String(enriched.invalidation_level).trim()]);
	}
	if (target !== null && (validTarget || !entry || !side)) {
		fields.push(['Target', String(enriched.target_level).trim()]);
	}
	if (ratio !== null) {
		fields.push(['Risk/Reward', String(ratio < 0.01 ? Number(ratio.toPrecision(3)) : Number(ratio.toFixed(2)))]);
	}
	return fields;
}

function buildMissingClaimPatterns({ quote, stop, target, validStop, validTarget, entry, side }) {
	const terms = [
		quote !== null && 'price|quote|precio|cotización',
		stop !== null && (validStop || !entry || !side) && 'invalidation|stop[ -]loss|stop|invalidación',
		target !== null && (validTarget || !entry || !side) && 'target|take[- ]profit|objetivo',
	].filter(Boolean).join('|');
	if (!terms) return [];
	return [
		new RegExp(
			`(?:\\b(?:${terms})\\b(?:\\s+(?:and|y|the|el|la|los|las|un|an|a|or|o))*(?:\\s+(?:are|is|está|están|son))?\\s+(?:unavailable|missing|not available|not provided|no disponible|no disponibles|no está disponible|no están disponibles)|(?:no se dispone de|no hay|sin datos de|no se cuenta con)\\s+(?:(?:información sobre |niveles? de |el |la |los |las ))*\\b(?:${terms})\\b)`,
			'i',
		),
		new RegExp(
			`(?:\\b(?:${terms})\\b\\s+(?:could not be determined|was not provided)|no hay datos para determinar (?:el |la )?\\b(?:${terms})\\b|\\bno\\s+(?:${terms})\\b(?:\\s+(?:or|and)\\s+\\b(?:${terms})\\b)*(?:\\s+was)?\\s+provided)`,
			'i',
		),
		new RegExp(
			`(?:\\b(?:${terms})\\s*:\\s*(?:n/a|unknown)|no se conocen (?:los |las )?(?:niveles de )?\\b(?:${terms})\\b|unable to determine (?:a |an |the )?\\b(?:${terms})\\b)`,
			'i',
		),
		new RegExp(`\\b(?:${terms})\\b\\s+cannot be (?:established|determined)`, 'i'),
	];
}

function contradictsTradeLevel(part, { signal, entry, stop, target, ratio }) {
	const stopClaim = stop !== null && /\d/.test(part) && /(?:stop[ -]loss|invalidation|invalidación)/i.test(part);
	const symbolTargets = [...part.matchAll(/(?:^|\s)([a-z0-9._-]{3,20})(?:(?:['’]s)?\s+|\s+has\s+a\s+)target\b/gi)];
	const targetValues = [...part.matchAll(
		/\b(?:target|objetivo|take[- ]profit)(?:\s+(?:level|price|recomendado|de precio))?\s*(?:(?:should be|lies at|is around|is approximately|is set at|is at|is|es|at|of|can be set at|se sitúa en|se ubica en|está en)\s+|[:=]\s*)?\$?(?:\d+(?:\.\d+)?|\.\d+)(?![-\w])/gi,
	)];
	const targetValue = targetValues.some(
		match => !/^\s*%\s*(?:de\s+)?(?:inflation|inflación|unemployment|desempleo|GDP growth)\b/i.test(part.slice(match.index + match[0].length)),
	)
		|| /(?:\$?\s*(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s+(?:is|es)\s+(?:(?:the|el|la)\s+)?(?:(?:recommended|expected|recomendado)\s+)?|\btrade\s+can\s+reach\s+\$?[\d,.]+\s+as\s+its\s+)(?:target|objetivo)\b/i.test(part);
	const tradeTargetContext = /^\s*(?:(?:the|el|la|our|nuestro)\s+)?(?:(?:recommended|expected|recomendado|price|profit|trade|precio|ganancia|level)\s+)*(?:target|objetivo|take[- ]profit)\b/i.test(part)
		|| /\b(?:this trade|the trade|setup|esta operación)\b[^.!?]*\b(?:target|objetivo)\b/i.test(part)
		|| /\btrade\s+can\s+reach\b[^.!?]*\b(?:target|objetivo)\b/i.test(part)
		|| symbolTargets.some(match => Boolean(signal?.symbol && signal.symbol.startsWith(match[1].toUpperCase())))
		|| /^\s*\$?\s*(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s+(?:is|es)\s+(?:(?:the|el|la)\s+)?(?:(?:recommended|expected|recomendado)\s+)?(?:target|objetivo)\b/i.test(part);
	const targetClaim = target !== null && targetValue && tradeTargetContext;
	const hasStructuredPlanContext = ratio !== null || entry !== null || stop !== null || target !== null;
	const ratioClaim = hasStructuredPlanContext && /\d/.test(part)
		&& /(?:risk\s*(?:-?to-?|[/:-]|\s)\s*reward|reward\s*(?:-?to-?|[/:-]|\s)\s*risk|riesgo\s*(?:[/:-]|\s)\s*beneficio|beneficio\s*(?:[/:-]|\s)\s*riesgo|\br\s*[/:]\s*r\b)/i.test(part);
	return Boolean(stopClaim || targetClaim || ratioClaim);
}

/**
 * Builds deterministic risk-parameter rows and reconciles contradictory insights
 * from the final merged alert payload.
 */
function tradePlanPresentation(enriched = {}) {
	const safeEnriched = enriched && typeof enriched === 'object' ? enriched : {};
	const quote = toPositiveFiniteNumber(safeEnriched.current_price ?? safeEnriched.price_data?.current_price);
	const trigger = extractEntryTrigger(safeEnriched.original_text);
	const entry = trigger ?? quote;
	const signal = parseTradingViewSignal(safeEnriched.original_text);
	const side = signal?.side;
	const stop = toPositiveFiniteNumber(safeEnriched.invalidation_level);
	const target = toPositiveFiniteNumber(safeEnriched.target_level);
	const validStop = stop !== null && entry !== null && side && (side === 'BUY' ? stop < entry : stop > entry);
	const validTarget = target !== null && entry !== null && side && (side === 'BUY' ? target > entry : target < entry);
	const ratio = computeDeterministicRiskReward({ entry, invalidation: stop, target, side });
	const fields = buildTradePlanFields(safeEnriched, {
		quote, trigger, entry, side, stop, target, validStop, validTarget, ratio,
	});
	const missingClaimPatterns = buildMissingClaimPatterns({
		quote, stop, target, validStop, validTarget, entry, side,
	});
	const source = safeEnriched.levelsSource;
	const insights = (Array.isArray(safeEnriched.insights) ? safeEnriched.insights : [])
		.filter(insight => typeof insight === 'string')
		.map(insight => source === 'derived-quote' || source === 'fallback-trade-plan'
			? insight.replace(/^Volume confirms: (?:YES|NO) \(([^)]+)\)$/, 'Volume ratio: $1') : insight)
		.map(insight => insight
			.split(/(?<=[.!?;])\s+/)
			.filter(part => !contradictsTradeLevel(part, { signal, entry, stop, target, ratio })
				&& !missingClaimPatterns.some(re => re.test(part)))
			.join(' ')
			.trim())
		.filter(Boolean);
	return { fields, insights };
}

module.exports = { tradePlanPresentation };
