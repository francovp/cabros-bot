/**
 * MarkdownV2Formatter - Escapes and formats text for Telegram MarkdownV2
 * Handles special character escaping according to Telegram MarkdownV2 spec
 * Key: Only escape characters that are true markdown syntax elements
 *
 * Reference: https://core.telegram.org/bots/api#markdownv2-style
 */

const SPECIAL_CHARS = [
	'\\',
	// '_',
	// '*',
	'[',
	']',
	'(',
	')',
	'~',
	'`',
	'>',
	'<',
	'&',
	'#',
	'+',
	'-',
	'=',
	'|',
	'{',
	'}',
	'.',
	'!',
];

const { formatHtfAlignment } = require('./htfAlignmentFormatter');
const { formatSignalClassMarker } = require('./signalClassMarker');
const { tradePlanPresentation, buildCompactTradePlanAlert } = require('./tradePlanPresentation');

/**
 * Normalize backslashes to avoid double-escaping
 * Collapses sequences like "\\\\" -> "\\"
 * @param {string} text - Text with potential backslash sequences
 * @returns {string} Normalized text
 */
function normalizeBackslashes(text = '') {
	return text.replace(/\\\\+/g, '\\');
}

/**
 * Smart escape for MarkdownV2 content
 * Escapes characters that could break MarkdownV2 parsing
 *
 * This approach keeps output readable while preventing markdown injection
 *
 * @param {string} text - Text to escape selectively
 * @returns {string} Escaped text safe for MarkdownV2 parse_mode
 */
function smartEscapeMarkdownV2(text) {
	if (!text || typeof text !== 'string') {
		return '';
	}

	// Escape only characters that are true markdown syntax elements
	SPECIAL_CHARS.forEach(char => (text = text.replaceAll(char, `\\${char}`)));
	return text;
}

function findPotentialInvalidLines(text = '') {
	const reserved = new Set(SPECIAL_CHARS.filter((char) => char !== '\\'));
	return String(text).split('\n').flatMap((line, index) => {
		let escaped = false;
		let punctuation = false;
		let underscores = 0;
		let asterisks = 0;
		for (const char of line) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === '\\') {
				escaped = true;
				continue;
			}
			if (reserved.has(char)) punctuation = true;
			if (char === '_') underscores += 1;
			if (char === '*') asterisks += 1;
		}
		return punctuation || underscores % 2 || asterisks % 2 ? [index + 1] : [];
	});
}

function formatTokenUsageMarkdown(tokenUsage) {
	if (!tokenUsage) return '';
	const input = Number(tokenUsage.inputTokens) || 0;
	const output = Number(tokenUsage.outputTokens) || 0;
	const total = Number(tokenUsage.totalTokens || (input + output));
	const inputCost = Number(tokenUsage.inputCost || 0);
	const outputCost = Number(tokenUsage.outputCost || 0);
	const totalCost = Number(tokenUsage.totalCost || (Number(inputCost) + Number(outputCost))).toFixed(4);
	const line = `Tokens usage: ${total} ($${totalCost})`;
	return smartEscapeMarkdownV2(normalizeBackslashes(line));
}

/**
 * Escape a raw data value (e.g. setup_type from the LLM) for Telegram MarkdownV2.
 * Unlike smartEscapeMarkdownV2, this also escapes underscores because raw values
 * like `mean_reversion` or `trend_continuation` must not trigger Telegram italic
 * parsing when used in plain text contexts.
 * @param {string} value - Raw string from LLM output
 * @returns {string} Fully escaped value safe for MarkdownV2 delivery
 */
function escapeRiskFieldValue(value) {
	// Apply standard MarkdownV2 escaping first (smartEscapeMarkdownV2 intentionally omits `_`
	// to preserve italic formatting in regular text). Then escape underscores explicitly, since
	// raw data values like `mean_reversion` or `trend_continuation` must not trigger Telegram
	// italic parsing when used in plain-text label contexts.
	return smartEscapeMarkdownV2(value)
		.replace(/_/g, '\\_')
		.replace(/\*/g, '\\*');
}

/**
 * MarkdownV2Formatter - Formats text for Telegram MarkdownV2 parse mode
 */
class MarkdownV2Formatter {
	/**
   * Format text for Telegram MarkdownV2
   * @param {string} text - Raw or enriched alert text
   * @param {Object} [options] - Additional formatting options
   * @param {string} [options.signalClass] - Signal classification enum value
   * @returns {string} Formatted text with MarkdownV2 escaping
   */
	format(text, options = {}) {
		if (!text || typeof text !== 'string') {
			return '';
		}

		// Normalize backslashes first to avoid double-escaping
		const normalized = normalizeBackslashes(text);

		// Escape MarkdownV2 special characters
		const formatted = smartEscapeMarkdownV2(normalized);
		const signalClass = options.signalClass;
		const marker = formatSignalClassMarker(signalClass, { markdownV2: true });
		let result = marker ? `${marker}\n\n${formatted}` : formatted;

		const sessionVal = options.session;
		if (sessionVal) {
			const { formatSessionLine } = require('../../storage/EquitySessionService');
			const sessionLine = formatSessionLine(sessionVal, { markdownV2: true });
			if (sessionLine) {
				result += `\n${sessionLine}`;
			}
		}

		return result;
	}

	/**
   * Format an enriched alert with sentiment, insights, technical levels, and sources
   * Dispatches to specific formatter based on enriched data structure
   * @param {Object} enriched - Enriched alert object
   * @param {Object} [options] - Additional formatting options
   * @param {string} [options.signalClass] - Signal classification enum value
   * @returns {string} Formatted message with MarkdownV2 escaping
   */
	formatEnriched(enriched = {}, options = {}) {
		// Check for Feature 004 EnrichedAlert structure (has original_text or insights array)
		if (enriched.original_text || (enriched.insights && Array.isArray(enriched.insights))) {
			return this.formatWebhookAlert(enriched, options);
		}
		// Fallback to Feature 003 NewsAlert structure
		return this.formatNewsAlert(enriched, options);
	}

	/**
   * Format Feature 004 EnrichedAlert (Webhook)
   * @param {Object} enriched - EnrichedAlert object
   * @param {Object} [options] - Additional formatting options
   * @param {string} [options.signalClass] - Signal classification enum value
   * @returns {string} Formatted message
   */
	formatWebhookAlert(enriched = {}, options = {}) {
		const {
			original_text = '',
			sentiment = 'NEUTRAL',
			sentiment_score = 0,
			technical_levels = { supports: [], resistances: [] },
			sources = [],
			truncated = false,
			extraText = '',
			tokenUsage,
		} = enriched;

		const compact = buildCompactTradePlanAlert(enriched, options);
		if (compact.isStructured) {
			const escapeCompactLine = line => escapeRiskFieldValue(String(line));
			const coreLines = [
				`*${escapeCompactLine(compact.header)}*`,
				...compact.planLines.map(escapeCompactLine),
			];
			const sessionVal = options.session || enriched.session;
			if (sessionVal) {
				const { formatSessionLine } = require('../../storage/EquitySessionService');
				const sessionLine = formatSessionLine(sessionVal, { markdownV2: true });
				if (sessionLine) coreLines.push(sessionLine);
			}
			coreLines.push(...compact.evidenceLines.map(escapeCompactLine));
			coreLines.push(escapeCompactLine(compact.sentimentLine));

			let message = coreLines.join('\n');
			if (compact.outcomeLine) {
				message += `\n${escapeCompactLine(compact.outcomeLine)}`;
			}
			if (compact.flipLine) {
				message += `\n${escapeCompactLine(compact.flipLine)}`;
			}
			if (truncated) {
				message += '\n_\\(Mensaje truncado por longitud\\)_';
			}

			if (Array.isArray(sources) && sources.length > 0) {
				const formattedSources = sources
					.map(({ title = '', url = '' }) => {
						const unescapedTitle = title.replace(/\\([_*[\]~`>#{=|\.}])/g, '$1');
						const escapedTitleForLink = smartEscapeMarkdownV2(normalizeBackslashes(unescapedTitle));
						return `[${escapedTitleForLink}](${url})`;
					})
					.join(' / ');
				message += `\n\n*Sources*\n${formattedSources}`;
			}

			if (options.includeDiagnostics === true) {
				if (extraText) {
					message += `\n\n${extraText}`;
				}
				const tokenLine = formatTokenUsageMarkdown(tokenUsage);
				if (tokenLine) {
					message += `\n\n_${tokenLine}_`;
				}
			}

			return message;
		}

		// Use smart escape for content
		const escapedText = smartEscapeMarkdownV2(normalizeBackslashes(original_text));

		// Build the message
		let message = `*${escapedText}*`;

		const signalClass = options.signalClass || enriched.signalClass;
		const marker = formatSignalClassMarker(signalClass, { markdownV2: true });
		if (marker) {
			message = `${marker}\n\n${message}`;
		}

		if (truncated) {
			message += '\n\n_\\(Message was truncated due to length\\)_';
		}


		const plan = tradePlanPresentation(enriched);

		// Insights
		if (plan.insights.length > 0) {
			message += '\n\n*Key Insights*';
			plan.insights.forEach(insight => {
				message += `\n• ${smartEscapeMarkdownV2(normalizeBackslashes(insight))}`;
			});
		}

		// Sentiment
		const sentimentEmoji = sentiment === 'BULLISH' ? '🚀' : sentiment === 'BEARISH' ? '🔻' : '😐';
		const score = sentiment_score.toFixed(2).replace('.', '\\.');
		message += `\n\nSentiment: ${sentiment} ${sentimentEmoji} \\(${score}\\)`;

		const htfLine = formatHtfAlignment(enriched);
		if (htfLine) {
			message += `\n${smartEscapeMarkdownV2(htfLine)}`;
		}
		if (typeof enriched.flipWarning === 'string' && enriched.flipWarning.trim()) {
			message += `\n${smartEscapeMarkdownV2(enriched.flipWarning.trim())}`;
		}

		const sessionVal = options.session || enriched.session;
		if (sessionVal) {
			const { formatSessionLine } = require('../../storage/EquitySessionService');
			const sessionLine = formatSessionLine(sessionVal, { markdownV2: true });
			if (sessionLine) {
				message += `\n${sessionLine}`;
			}
		}

		// Technical Levels
		const hasSupports = technical_levels.supports && technical_levels.supports.length > 0;
		const hasResistances = technical_levels.resistances && technical_levels.resistances.length > 0;

		if (hasSupports || hasResistances) {
			message += '\n\n*Technical Levels*';
			if (hasSupports) {
				const supports = technical_levels.supports.map(s => escapeRiskFieldValue(String(s))).join(', ');
				message += `\nSupports: ${supports}`;
			}
			if (hasResistances) {
				const resistances = technical_levels.resistances.map(r => escapeRiskFieldValue(String(r))).join(', ');
				message += `\nResistances: ${resistances}`;
			}
		}

		if (plan.fields.length > 0) {
			message += '\n\n*Risk Parameters*';
			plan.fields.forEach(([label, value]) => {
				message += `\n${escapeRiskFieldValue(label)}: ${escapeRiskFieldValue(value)}`;
			});
		}

		// Sources
		if (sources.length > 0) {
			const formattedSources = sources
				.map(({ title = '', url = '' }) => {
					const unescapedTitle = title.replace(/\\([_*[\]~`>#{=|\.}])/g, '$1');
					const escapedTitleForLink = smartEscapeMarkdownV2(normalizeBackslashes(unescapedTitle));
					return `[${escapedTitleForLink}](${url})`;
				})
				.join(' / ');
			message += `\n\n*Sources*\n${formattedSources}`;
		}

		// Model metadata footer (opt-in diagnostics only)
		if (options.includeDiagnostics === true) {
			if (extraText) {
				message += `\n\n${extraText}`;
			}

			const tokenLine = formatTokenUsageMarkdown(tokenUsage);
			if (tokenLine) {
				message += `\n\n_${tokenLine}_`;
			}
		}

		return message;
	}

	/**
   * Format Feature 003 NewsAlert (News Monitor)
   * @param {Object} enriched - NewsAlert enriched object
   * @param {Object} [options] - Additional formatting options
   * @param {string} [options.signalClass] - Signal classification enum value
   * @returns {string} Formatted message
   */
	formatNewsAlert(enriched = {}, options = {}) {
		const {
			originalText = '',
			summary = '',
			citations = [],
			extraText = '',
			tokenUsage,
			time_horizon,
			timeHorizon,
			invalidation_hint,
			invalidationHint,
			barriers,
		} = enriched;

		// Escape title
		const escapedTitle = smartEscapeMarkdownV2(normalizeBackslashes(originalText));
		let message = `*${escapedTitle}*`;

		const signalClass = options.signalClass || enriched.signalClass;
		const marker = formatSignalClassMarker(signalClass, { markdownV2: true });
		if (marker) {
			message = `${marker}\n\n${message}`;
		}

		// Summary - assume it contains some markdown (*Sentiment:*) but also dynamic text.
		// We append it as is to preserve NewsAnalyzer formatting.
		if (summary) {
			message += `\n\n${summary}`;
		}

		const horizonVal = time_horizon || timeHorizon;
		const horizonLabels = {
			very_short_term: 'Muy corto plazo',
			short_term: 'Corto plazo',
			medium_term: 'Medio plazo',
			long_term: 'Largo plazo',
		};
		if (horizonVal && typeof horizonVal === 'string' && horizonVal.trim() && (!summary || !summary.includes('Horizonte:'))) {
			const horizonLabel = horizonLabels[horizonVal.toLowerCase()] || horizonVal;
			message += `\n\n*Horizonte:* ${smartEscapeMarkdownV2(normalizeBackslashes(horizonLabel))}`;
		}

		const invalidationVal = invalidation_hint || invalidationHint;
		if (invalidationVal && typeof invalidationVal === 'string' && invalidationVal.trim() && (!summary || !summary.includes('Invalidación:'))) {
			message += `\n\n*Invalidación:* ${smartEscapeMarkdownV2(normalizeBackslashes(invalidationVal.trim()))}`;
		}

		// Surface derived-barrier provenance so traders know they are acting
		// on a heuristic stop/target rather than provider-supplied levels.
		// See issue #809 / CB-???.
		if (barriers && barriers.source === 'derived') {
			const horizonLabelForBarrier = horizonLabels[(barriers.timeHorizon || '').toLowerCase()]
				|| barriers.timeHorizon
				|| 'Corto plazo';
			// Format the stop percentage without trailing decimals when the
			// value is an integer (e.g. "2%" rather than "2.0%" so MarkdownV2
			// escape does not produce "2\.0%"). Use one decimal otherwise.
			let stopPctPercent = '?';
			if (typeof barriers.stopPct === 'number') {
				const pctValue = barriers.stopPct * 100;
				if (Number.isInteger(pctValue)) {
					stopPctPercent = String(pctValue);
				} else {
					stopPctPercent = pctValue.toFixed(1);
				}
			}
			const rr = typeof barriers.rewardMultiplier === 'number'
				? barriers.rewardMultiplier.toFixed(1)
				: '?';
			const escapedHorizon = smartEscapeMarkdownV2(normalizeBackslashes(String(horizonLabelForBarrier))).replaceAll('_', '\\_');
			message += `\n\n_Niveles derivados \\(${escapedHorizon}, ${smartEscapeMarkdownV2(stopPctPercent)}% stop, R\\:R ${smartEscapeMarkdownV2(rr)}\\)_`;
		}

		// Citations
		if (citations && citations.length > 0) {
			const formattedCitations = citations
				.map(c => {
					const escapedCitationTitle = smartEscapeMarkdownV2(normalizeBackslashes(c.title || 'Source'));
					return `[${escapedCitationTitle}](${c.url})`;
				})
				.join(' \\| ');
			message += `\n\nSources: ${formattedCitations}`;
		}

		// Extra text (Model confidence etc) - contains markdown (_)
		if (extraText) {
			message += `\n\n${extraText}`;
		}

		const tokenLine = formatTokenUsageMarkdown(tokenUsage);
		if (tokenLine) {
			message += `\n\n_${tokenLine}_`;
		}

		return message;
	}
}

MarkdownV2Formatter.smartEscapeMarkdownV2 = smartEscapeMarkdownV2;
MarkdownV2Formatter.formatSignalClassMarker = (signalClass, options = {}) => formatSignalClassMarker(signalClass, { markdownV2: true, ...options });

module.exports = MarkdownV2Formatter;
module.exports.normalizeBackslashes = normalizeBackslashes;
module.exports.smartEscapeMarkdownV2 = smartEscapeMarkdownV2;
module.exports.findPotentialInvalidLines = findPotentialInvalidLines;
module.exports.escapeRiskFieldValue = escapeRiskFieldValue;
module.exports.formatSignalClassMarker = (signalClass, options = {}) => formatSignalClassMarker(signalClass, { markdownV2: true, ...options });

