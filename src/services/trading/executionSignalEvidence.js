'use strict';

/** Canonical server-observed signal identity, independent of webhook assertions. */
function executionSignalFingerprint(parsed, evidence) {
	if (!parsed || !evidence) return null;
	const fields = [parsed.exchange, parsed.symbol, parsed.side, parsed.timeframe, evidence.strategy];
	if (fields.some((field) => typeof field !== 'string' || !field.trim() || field.length > 64)) return null;
	if (typeof evidence.sentiment !== 'number' || !Number.isFinite(evidence.sentiment)
		|| typeof evidence.price !== 'number' || !Number.isFinite(evidence.price) || evidence.price <= 0) return null;
	const riskLevel = (value) => {
		const number = Number(value);
		return value != null && Number.isFinite(number) && number > 0 ? number : null;
	};
	return JSON.stringify({
		exchange: parsed.exchange.trim().toUpperCase(), symbol: parsed.symbol.trim().toUpperCase(),
		side: parsed.side.trim().toUpperCase(), timeframe: parsed.timeframe.trim(),
		strategy: evidence.strategy.trim(), sentiment: evidence.sentiment, price: evidence.price,
		rawTimeframe: typeof parsed.rawTimeframe === 'string' ? parsed.rawTimeframe : null,
		stop: riskLevel(evidence.stop), target: riskLevel(evidence.target),
	});
}

module.exports = { executionSignalFingerprint };
