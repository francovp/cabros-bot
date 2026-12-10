'use strict';

/**
 * Fail-open replay / shadow comparison between TradingView MCP and Native
 * Market Analysis outputs (issue #1590).
 */

function extractPrice(payload) {
	if (!payload || typeof payload !== 'object') return null;
	const candidates = [
		payload.price_data && payload.price_data.current_price,
		payload.price_data && payload.price_data.close,
		payload.current_price,
		payload.close,
		payload.price,
	];
	for (const candidate of candidates) {
		const num = typeof candidate === 'number' ? candidate : Number.parseFloat(candidate);
		if (Number.isFinite(num) && num > 0) {
			return num;
		}
	}
	return null;
}

function normalizeRecommendation(value) {
	if (typeof value !== 'string') return 'UNAVAILABLE';
	const upper = value.trim().toUpperCase();
	return upper || 'UNAVAILABLE';
}

function compareAnalysisProviders(mcpPayload, nativePayload) {
	const mcpPrice = extractPrice(mcpPayload);
	const nativePrice = extractPrice(nativePayload);
	const mcpRec = normalizeRecommendation(mcpPayload && mcpPayload.recommendation);
	const nativeRec = normalizeRecommendation(nativePayload && nativePayload.recommendation);

	let priceDeltaPct = null;
	if (Number.isFinite(mcpPrice) && Number.isFinite(nativePrice) && mcpPrice > 0) {
		priceDeltaPct = Number((((nativePrice - mcpPrice) / mcpPrice) * 100).toFixed(4));
	}

	const differences = [];
	if (mcpPrice !== null && nativePrice !== null && Math.abs(priceDeltaPct) > 0.5) {
		differences.push(`price_delta_pct:${priceDeltaPct}`);
	}
	if (mcpRec !== 'UNAVAILABLE' && nativeRec !== 'UNAVAILABLE' && mcpRec !== nativeRec) {
		differences.push(`recommendation:${mcpRec}->${nativeRec}`);
	}
	if (nativePayload && nativePayload.supported === false) {
		differences.push(`native_unsupported:${nativePayload.reason || 'unknown'}`);
	}

	return {
		comparedAt: new Date().toISOString(),
		mcpAvailable: Boolean(mcpPayload && typeof mcpPayload === 'object'),
		nativeAvailable: Boolean(nativePayload && typeof nativePayload === 'object' && nativePayload.supported !== false),
		mcpPrice,
		nativePrice,
		priceDeltaPct,
		mcpRecommendation: mcpRec,
		nativeRecommendation: nativeRec,
		recommendationMatch: mcpRec === nativeRec,
		differences,
	};
}

module.exports = {
	compareAnalysisProviders,
};
