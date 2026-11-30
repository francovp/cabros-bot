'use strict';

const { parseTradingViewSignal } = require('../../tradingview/parseTradingViewSignal');
const { toPositiveFiniteNumber, computeDeterministicRiskReward } = require('../../tradingview/riskRewardMath');

function tradePlanPresentation(enriched) {
	const quote = toPositiveFiniteNumber(enriched.current_price ?? enriched.price_data?.current_price);
	// A provider-generated entry price is not proof of a caller-supplied trigger.
	// Accept only one explicit, unambiguous trigger line from the original alert.
	const triggerLines = typeof enriched.original_text === 'string'
		? enriched.original_text.split(/\r?\n/).filter(line => /^[ \t]*entry trigger[ \t]*:/i.test(line)) : [];
	const triggerMatch = triggerLines.length === 1
		? triggerLines[0].match(/^[ \t]*entry trigger[ \t]*:[ \t]*(\d+(?:\.\d+)?)[ \t]*$/i) : null;
	const trigger = triggerMatch ? toPositiveFiniteNumber(triggerMatch[1]) : null;
	const entry = trigger ?? quote;
	const side = parseTradingViewSignal(enriched.original_text)?.side;
	const stop = toPositiveFiniteNumber(enriched.invalidation_level);
	const target = toPositiveFiniteNumber(enriched.target_level);
	const validStop = stop !== null && entry !== null && side && (side === 'BUY' ? stop < entry : stop > entry);
	const validTarget = target !== null && entry !== null && side && (side === 'BUY' ? target > entry : target < entry);
	const ratio = computeDeterministicRiskReward({ entry, invalidation: stop, target, side });
	const source = enriched.levelsSource;
	const provenance = source === 'derived-quote' || source === 'fallback-trade-plan'
		? 'provisional percentage-based fallback (at least one level)'
		: source === 'tradingview-mcp'
			? 'technical levels'
			: 'unavailable or unverified';
	const fields = [];
	if (enriched.setup_type) fields.push(['Setup', enriched.setup_type]);
	if (quote !== null) fields.push(['Reference quote', quote]);
	if (quote !== null && enriched.priceSource) fields.push(['Quote source', enriched.priceSource]);
	const priceDataMatches = quote !== null && toPositiveFiniteNumber(enriched.price_data?.current_price) === quote
		&& enriched.priceSource !== 'gemini-grounding';
	const rawTime = priceDataMatches ? enriched.price_data?.timestamp : null;
	if (typeof rawTime === 'string' && !Number.isNaN(Date.parse(rawTime))) fields.push(['Quote time', new Date(rawTime).toISOString()]);
	if (trigger !== null) fields.push(['Entry trigger', trigger]);
	fields.push(['Plan', ratio === null ? 'unavailable or unverified' : provenance]);
	if (ratio !== null && source) fields.push(['Plan source', source]);
	if (stop !== null && (validStop || !entry || !side)) fields.push(['Invalidation', enriched.invalidation_level]);
	if (target !== null && (validTarget || !entry || !side)) fields.push(['Target', enriched.target_level]);
	if (ratio !== null) fields.push(['Risk/Reward', ratio < 0.01 ? Number(ratio.toPrecision(3)) : Number(ratio.toFixed(2))]);
	const terms = [
		quote !== null && 'price|quote|precio|cotización',
		stop !== null && (validStop || !entry || !side) && 'invalidation|stop[ -]loss|stop|invalidación',
		target !== null && (validTarget || !entry || !side) && 'target|take[- ]profit|objetivo',
	].filter(Boolean).join('|');
	const missingClaim = terms && new RegExp(
		`(?:\\b(?:${terms})\\b(?:\\s+(?:and|y|the|el|la|los|las|un|an|a|or|o|target|objetivo|invalidation|invalidación))*(?:\\s+(?:are|is|está|están|son))?\\s+(?:unavailable|missing|not available|not provided|no disponible|no disponibles|no está disponible|no están disponibles)|(?:no se dispone de|no hay|sin datos de|no se cuenta con)\\s+(?:(?:información sobre |niveles? de |el |la |los |las ))*(?:${terms}))`, 'i',
	);
	const alternateMissingClaim = terms && new RegExp(
		`(?:\\b(?:${terms})\\b\\s+(?:could not be determined|was not provided)|no hay datos para determinar (?:el |la )?(?:${terms})|no (?:${terms})(?:\\s+(?:or|and|target|invalidation))*(?:\\s+was)?\\s+provided)`, 'i',
	);
	const moreMissingClaims = terms && new RegExp(`(?:\\b(?:${terms})\\s*:\\s*(?:n/a|unknown)|no se conocen (?:los |las )?(?:niveles de )?(?:${terms})|unable to determine (?:a |an |the )?(?:${terms}))`, 'i');
	const indirectMissingClaim = terms && new RegExp(`(?:${terms})\\s+cannot be (?:established|determined)`, 'i');
	// Do not publish a second numeric version of a structured trade level.
	const contradictsLevel = (part) => {
		const stopClaim = stop !== null && /\d/.test(part) && /(?:stop[ -]loss|invalidation|invalidación)/i.test(part);
		const targetClaim = target !== null && !/(?:inflation|inflación)[ \t]+target/i.test(part)
			&& /\d/.test(part) && /(?:target|objetivo|take[- ]profit)/i.test(part);
		return Boolean(stopClaim || targetClaim);
	};
	const insights = (Array.isArray(enriched.insights) ? enriched.insights : [])
		.filter(insight => typeof insight === 'string')
		.map(insight => source === 'derived-quote' || source === 'fallback-trade-plan'
			? insight.replace(/^Volume confirms: (?:YES|NO) \(([^)]+)\)$/, 'Volume ratio: $1') : insight)
		.map(insight => insight.split(/(?<=[.!?;])\s+/).filter(part => !contradictsLevel(part) && (!indirectMissingClaim || !indirectMissingClaim.test(part)) && (!missingClaim || !missingClaim.test(part)) && (!alternateMissingClaim || !alternateMissingClaim.test(part)) && (!moreMissingClaims || !moreMissingClaims.test(part))).join(' ').trim())
		.filter(Boolean);
	return { fields, insights };
}

module.exports = { tradePlanPresentation };
