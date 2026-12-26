function hasPositiveEvidence(value) {
	if (Array.isArray(value)) return value.length > 0;

	const count = typeof value === 'number'
		? value
		: typeof value === 'string' && value.trim() ? Number(value) : 0;
	return Number.isFinite(count) && count > 0;
}

function hasConfluenceEvidence(analysis = {}) {
	const news = analysis.news || {};
	const sentiment = analysis.sentiment || analysis.market_sentiment || {};
	const reddit = analysis.reddit || {};

	return [
		news.count,
		news.latest,
		analysis.posts_analyzed,
		sentiment.posts_analyzed,
		sentiment.posts,
		reddit.posts_analyzed,
		reddit.posts,
	].some(hasPositiveEvidence);
}

const TEXTUAL_CONFIDENCE_MAP = Object.freeze({
	'very high': 0.85,
	high: 0.85,
	medium: 0.6,
	moderate: 0.6,
	neutral: 0.6,
	low: 0.35,
	'very low': 0.35,
});

function normalizeConfidenceUnit(value) {
	if (typeof value === 'number') {
		if (!Number.isFinite(value) || value < 0 || value > 100) return null;
		if (value <= 1) return value || 0;
		return Number((value / 100).toFixed(4));
	}
	if (typeof value === 'string') {
		const normalized = value.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
		if (!normalized) return null;
		if (Object.prototype.hasOwnProperty.call(TEXTUAL_CONFIDENCE_MAP, normalized)) {
			return TEXTUAL_CONFIDENCE_MAP[normalized];
		}
		const numericMatch = normalized.match(/^(\d+(?:\.\d+)?|\.\d+)(%)?$/);
		if (!numericMatch) return null;
		const parsed = Number(numericMatch[1]);
		if (!Number.isFinite(parsed) || parsed < 0) return null;
		if (numericMatch[2] === '%') {
			return parsed <= 100 ? Number((parsed / 100).toFixed(4)) : null;
		}
		if (parsed <= 1) return parsed || 0;
		if (parsed <= 100) return Number((parsed / 100).toFixed(4));
		return null;
	}
	return null;
}

function resolveEnrichmentConfidence({
	explicitConfidence,
	confluenceData = null,
	multiTimeframeData = null,
	geminiConfidence,
} = {}) {
	const direct = normalizeConfidenceUnit(explicitConfidence);
	if (direct !== null) return direct;

	const nestedConfluence = confluenceData
		&& typeof confluenceData === 'object'
		&& hasConfluenceEvidence(confluenceData)
		? normalizeConfidenceUnit(confluenceData.confluence?.confidence)
		: null;
	if (nestedConfluence !== null) return nestedConfluence;

	const hasMtfAlignment = Boolean(
		multiTimeframeData
		&& typeof multiTimeframeData === 'object'
		&& multiTimeframeData.alignment
		&& typeof multiTimeframeData.alignment === 'object'
		&& multiTimeframeData.alignment.confidence !== undefined,
	);
	if (hasMtfAlignment) {
		const mtfConfidence = normalizeConfidenceUnit(multiTimeframeData.alignment.confidence);
		if (mtfConfidence !== null) return mtfConfidence;
		// When alignment explicitly reported an unusable level (e.g. 'N/A'), do not
		// fall through to a synthetic fallback stored on confluenceData.confidence.
		return normalizeConfidenceUnit(geminiConfidence);
	}

	const flatConfluence = confluenceData && typeof confluenceData === 'object'
		? normalizeConfidenceUnit(confluenceData.confidence)
		: null;
	if (flatConfluence !== null) return flatConfluence;

	return normalizeConfidenceUnit(geminiConfidence);
}

module.exports = {
	hasConfluenceEvidence,
	normalizeConfidenceUnit,
	resolveEnrichmentConfidence,
};
