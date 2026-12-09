'use strict';

const { parseTradingViewSignal, normalizeTradingViewTimeframe } = require('../../tradingview/parseTradingViewSignal');
const { toPositiveFiniteNumber, computeDeterministicRiskReward } = require('../../tradingview/riskRewardMath');
const { formatHtfAlignment } = require('./htfAlignmentFormatter');
const { formatSignalClassMarker } = require('./signalClassMarker');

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

function formatRatioValue(ratio) {
	return String(ratio < 0.01 ? Number(ratio.toPrecision(3)) : Number(ratio.toFixed(2)));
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
		fields.push(['Risk/Reward', formatRatioValue(ratio)]);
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

function getRejectedEntryTriggerLines(originalText) {
	if (typeof originalText !== 'string') return [];
	const triggerLines = originalText
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => /^entry trigger[ \t]*:/i.test(line));
	if (triggerLines.length === 0) return [];
	if (extractEntryTrigger(originalText) !== null) return [];
	return triggerLines;
}

function resolveDisplayTimeframe(signal) {
	if (!signal) return '';
	if (signal.rawTimeframe
		&& normalizeTradingViewTimeframe(signal.rawTimeframe, '1h') !== normalizeTradingViewTimeframe(signal.rawTimeframe, '1D')) {
		return signal.rawTimeframe;
	}
	return signal.timeframe || signal.rawTimeframe || '';
}

function parseNumericLevel(raw) {
	if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
	if (typeof raw !== 'string') return null;
	const cleaned = raw.replace(/[$,\s]/g, '');
	const num = Number(cleaned);
	return Number.isFinite(num) && num > 0 ? num : null;
}

function formatDistancePercent(level, refPrice) {
	if (!Number.isFinite(level) || !Number.isFinite(refPrice) || refPrice <= 0) return '';
	const pct = ((level - refPrice) / refPrice) * 100;
	const sign = pct >= 0 ? '+' : '';
	return ` (${sign}${pct.toFixed(1)}%)`;
}

function selectNearestLevel(levels, refPrice, direction) {
	if (!Array.isArray(levels) || levels.length === 0) return null;
	const parsed = levels
		.map(raw => ({ raw: String(raw).trim(), value: parseNumericLevel(raw) }))
		.filter(item => item.raw && item.value !== null);
	if (parsed.length === 0) return null;
	if (!Number.isFinite(refPrice) || refPrice <= 0) return parsed[0];

	const sideFiltered = direction === 'support'
		? parsed.filter(item => item.value <= refPrice)
		: parsed.filter(item => item.value >= refPrice);
	const pool = sideFiltered.length > 0 ? sideFiltered : parsed;
	pool.sort((a, b) => Math.abs(a.value - refPrice) - Math.abs(b.value - refPrice));
	return pool[0];
}

function extractRelativeVolume(enriched, insights) {
	const direct = enriched.volume_analysis?.volume_ratio
		?? enriched.volumeAnalysis?.volume_analysis?.volume_ratio
		?? enriched.volumeRatio;
	if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
		return `${direct.toFixed(2)}x`;
	}
	for (const line of insights) {
		const match = line.match(/Volume (?:confirms:\s*(?:YES|NO)|ratio:)\s*\(?([\d.]+x)/i);
		if (match) return match[1];
	}
	return null;
}

function extractIndicatorValue(directValue, insights, pattern) {
	if (directValue !== null && directValue !== undefined && directValue !== '' && typeof directValue !== 'boolean') {
		const direct = Number(directValue);
		if (Number.isFinite(direct)) return direct;
	}
	for (const line of insights) {
		const match = line.match(pattern);
		if (match) {
			const parsed = Number(match[1]);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	return null;
}

const REDUNDANT_INSIGHT_PATTERNS = [
	/^Señal detectada:/i,
	/^Precio actual:/i,
	/^Volume (?:confirms|ratio):/i,
	/^Multi-timeframe:/i,
	/^RSI\b/i,
	/^Levels provisional\b/i,
	/^Tendencia\s+.*·\s*Bollinger\s+/i,
];

function buildTechnicalEvidenceLines(enriched, { timeframe, refPrice, insights }) {
	const tech = enriched.technical_levels || {};
	const srParts = [];
	const nearestSupport = selectNearestLevel(tech.supports, refPrice, 'support');
	if (nearestSupport) {
		srParts.push(`Soporte: ${nearestSupport.raw}${formatDistancePercent(nearestSupport.value, refPrice)}`);
	}
	const nearestResistance = selectNearestLevel(tech.resistances, refPrice, 'resistance');
	if (nearestResistance) {
		srParts.push(`Resistencia: ${nearestResistance.raw}${formatDistancePercent(nearestResistance.value, refPrice)}`);
	}

	const tfLabel = timeframe ? ` (${timeframe})` : '';
	const volRatio = extractRelativeVolume(enriched, insights);
	const volPart = volRatio ? `Volumen${tfLabel}: ${volRatio}` : null;

	const htfLine = formatHtfAlignment(enriched);

	const rsi = extractIndicatorValue(enriched.rsi ?? enriched.indicators?.rsi, insights, /\bRSI\s+([\d.]+)/i);
	const adx = extractIndicatorValue(enriched.adx ?? enriched.indicators?.adx, insights, /\bADX\s+([\d.]+)/i);
	const indicatorParts = [];
	if (rsi !== null && (rsi < 30 || rsi > 70)) {
		indicatorParts.push(`RSI${tfLabel}: ${Number(rsi.toFixed(1))}`);
	}
	if (adx !== null && adx > 25) {
		indicatorParts.push(`ADX${tfLabel}: ${Number(adx.toFixed(1))}`);
	}

	const collapseLine = text => String(text).replace(/\s*\r?\n+\s*/g, ' ').trim();
	const contradictoryConfluence = insights.find(line => /^Confluencia contradictoria:/i.test(line));

	const lines = [];
	const line1Parts = [...srParts];
	if (volPart) line1Parts.push(volPart);
	if (line1Parts.length > 0) {
		lines.push(line1Parts.join(' · '));
	}

	if (contradictoryConfluence) {
		lines.push(collapseLine(contradictoryConfluence));
	}

	const line2Parts = [];
	if (htfLine) line2Parts.push(htfLine);
	if (indicatorParts.length > 0) line2Parts.push(indicatorParts.join(' · '));
	if (line2Parts.length > 0 && lines.length < 2) {
		lines.push(line2Parts.join(' · '));
	}

	if (lines.length < 2) {
		const rationale = insights.find(
			line => line !== contradictoryConfluence
				&& !REDUNDANT_INSIGHT_PATTERNS.some(re => re.test(line)),
		);
		if (rationale) {
			const singleLine = collapseLine(rationale);
			if (singleLine) lines.push(singleLine);
		}
	}

	return lines.slice(0, 2);
}

function formatSpanishSentiment(sentiment, scoreValue) {
	const norm = String(sentiment || 'NEUTRAL').toUpperCase();
	const label = norm === 'BULLISH' ? 'ALCISTA 🚀' : norm === 'BEARISH' ? 'BAJISTA 🔻' : 'NEUTRO 😐';
	const score = Number.isFinite(Number(scoreValue)) ? Number(scoreValue).toFixed(2) : '0.00';
	return `Sentimiento: ${label} (${score})`;
}

/**
 * Builds a compact Spanish trade-plan layout for structured BUY/SELL alerts.
 * Returns `{ isStructured: false }` for unstructured alerts so callers preserve
 * original-text delivery.
 */
function buildCompactTradePlanAlert(enriched = {}, options = {}) {
	const safeEnriched = enriched && typeof enriched === 'object' ? enriched : {};
	const signal = parseTradingViewSignal(safeEnriched.original_text);
	if (!signal || (signal.side !== 'BUY' && signal.side !== 'SELL')) {
		return { isStructured: false };
	}

	const quote = toPositiveFiniteNumber(safeEnriched.current_price ?? safeEnriched.price_data?.current_price);
	const trigger = extractEntryTrigger(safeEnriched.original_text);
	const entry = trigger ?? quote;
	const side = signal.side;
	const stop = toPositiveFiniteNumber(safeEnriched.invalidation_level);
	const target = toPositiveFiniteNumber(safeEnriched.target_level);
	const validStop = stop !== null && entry !== null && (side === 'BUY' ? stop < entry : stop > entry);
	const validTarget = target !== null && entry !== null && (side === 'BUY' ? target > entry : target < entry);
	const ratio = computeDeterministicRiskReward({ entry, invalidation: stop, target, side });

	const sideEmoji = side === 'BUY' ? '🟢' : '🔴';
	const sideEs = side === 'BUY' ? 'COMPRA' : 'VENTA';
	const symbolLabel = signal.exchange ? `${signal.exchange}:${signal.symbol}` : signal.symbol;
	const timeframe = resolveDisplayTimeframe(signal);
	const analysisTimeframe = signal.timeframe || timeframe;
	const signalClass = options.signalClass || safeEnriched.signalClass;
	const marker = formatSignalClassMarker(signalClass, { markdownV2: false });
	const headerParts = [`${sideEmoji} ${sideEs}`, symbolLabel + (timeframe ? ` (${timeframe})` : '')];
	if (marker) headerParts.push(marker);
	const header = headerParts.join(' · ');

	const planLines = [];
	if (trigger !== null && quote !== null) {
		planLines.push(`Entrada: ${trigger} · Referencia: ${quote}`);
	} else if (trigger !== null) {
		planLines.push(`Entrada: ${trigger}`);
	} else if (quote !== null) {
		planLines.push(`Referencia: ${quote}`);
	}

	const levelParts = [];
	if (stop !== null && (validStop || !entry)) {
		levelParts.push(`Invalidez: ${String(safeEnriched.invalidation_level).trim()}`);
	}
	if (target !== null && (validTarget || !entry)) {
		levelParts.push(`Objetivo: ${String(safeEnriched.target_level).trim()}`);
	}
	if (levelParts.length > 0) {
		planLines.push(levelParts.join(' · '));
	}

	const source = safeEnriched.levelsSource;
	const provenance = (source === 'derived-quote' || source === 'fallback-trade-plan') && ratio !== null
		? 'provisional'
		: source === 'tradingview-mcp' && ratio !== null
			? 'técnico'
			: (stop !== null || target !== null)
				? 'no verificado'
				: null;
	const summaryParts = [];
	if (ratio !== null) summaryParts.push(`R/R: ${formatRatioValue(ratio)}`);
	if (provenance) summaryParts.push(`Plan: ${provenance}`);
	if (summaryParts.length > 0) {
		planLines.push(summaryParts.join(' · '));
	}

	const { insights } = tradePlanPresentation(safeEnriched);
	const rejectedTriggers = getRejectedEntryTriggerLines(safeEnriched.original_text);
	const baseEvidence = buildTechnicalEvidenceLines(safeEnriched, {
		timeframe: analysisTimeframe,
		refPrice: entry,
		insights,
	});
	const evidenceLines = rejectedTriggers.length > 0
		? [rejectedTriggers.join(' · '), ...baseEvidence].slice(0, 2)
		: baseEvidence;
	const sentimentLine = formatSpanishSentiment(safeEnriched.sentiment, safeEnriched.sentiment_score);
	const rawOutcome = safeEnriched.outcomeAnnotation?.summary;
	const outcomeLine = typeof rawOutcome === 'string' && rawOutcome.trim()
		? rawOutcome.replace(/\s*\r?\n+\s*/g, ' ').trim()
		: null;
	const rawFlip = safeEnriched.flipWarning;
	const flipLine = typeof rawFlip === 'string' && rawFlip.trim()
		? rawFlip.replace(/\s*\r?\n+\s*/g, ' ').trim()
		: null;

	return {
		isStructured: true,
		header,
		planLines,
		evidenceLines,
		sentimentLine,
		outcomeLine,
		flipLine,
	};
}

module.exports = { tradePlanPresentation, buildCompactTradePlanAlert };
