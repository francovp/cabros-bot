'use strict';

/**
 * Pure FIFO lot-matching and P&L engine for the durable trade ledger (#1275).
 *
 * All money/quantity math uses BigInt fixed-point (18 decimals) so ledger
 * summaries never accumulate float drift. Inputs and outputs are decimal
 * strings. The engine never mixes environments: callers must pass fills from a
 * single environment and `matchFifo` throws otherwise.
 */

const DECIMALS = 18;
const SCALE = 10n ** BigInt(DECIMALS);
const RATIO_DP = 8;
const PCT_DP = 4;
const DECIMAL_PATTERN = /^-?\d+(\.\d+)?$/;
const UNKNOWN_QUOTE_KEY = 'UNKNOWN';

function normalizeQuoteAsset(value) {
	if (typeof value !== 'string') return null;
	const normalized = value.trim().toUpperCase();
	if (!normalized || normalized === UNKNOWN_QUOTE_KEY) return null;
	return normalized;
}

function resolveQuoteContext(items = []) {
	const assets = new Set();
	let unresolvedCount = 0;
	for (const item of items) {
		const quoteAsset = normalizeQuoteAsset(item?.quoteAsset);
		if (quoteAsset) assets.add(quoteAsset);
		else unresolvedCount += 1;
	}
	const quoteAssets = [...assets].sort();
	const mixed = quoteAssets.length > 1;
	const incomplete = unresolvedCount > 0;
	const singleQuote = !mixed && !incomplete && quoteAssets.length === 1;
	return {
		quoteAsset: singleQuote ? quoteAssets[0] : null,
		quoteAssets,
		unresolvedCount,
		mixed,
		incomplete,
		singleQuote,
	};
}

function toUnits(value) {
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return null;
		value = String(value);
	}
	if (typeof value !== 'string') return null;
	const str = value.trim();
	if (!DECIMAL_PATTERN.test(str)) return null;
	const negative = str.startsWith('-');
	const [whole, frac = ''] = (negative ? str.slice(1) : str).split('.');
	const units = BigInt(whole) * SCALE + BigInt((frac + '0'.repeat(DECIMALS)).slice(0, DECIMALS));
	return negative ? -units : units;
}

function fromUnits(units, maxDp = DECIMALS) {
	if (units === null || units === undefined) return null;
	const negative = units < 0n;
	const abs = negative ? -units : units;
	const whole = abs / SCALE;
	const frac = (abs % SCALE).toString().padStart(DECIMALS, '0').slice(0, maxDp).replace(/0+$/, '');
	const body = frac ? `${whole}.${frac}` : `${whole}`;
	return negative && body !== '0' ? `-${body}` : body;
}

const mul = (a, b) => (a * b) / SCALE;
const div = (a, b) => (a * SCALE) / b;
const prorate = (amount, part, whole) => (whole === 0n ? 0n : (amount * part) / whole);
const units = (value) => toUnits(value) ?? 0n;

function toMs(value) {
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? 0 : ms;
}

function dayKey(ms) {
	return new Date(ms).toISOString().slice(0, 10);
}

function sortFills(fills) {
	return [...fills].sort((a, b) => (toMs(a.filledAt) - toMs(b.filledAt))
		|| (Number(a.tradeId) - Number(b.tradeId)));
}

/**
 * Match BUY lots against SELL fills (FIFO, per symbol). Fills from the same
 * SELL order are grouped into one closed round-trip.
 */
function matchFifo(fills = []) {
	const environments = new Set(fills.map((f) => f.environment));
	if (environments.size > 1) {
		throw new Error('matchFifo received fills from more than one environment');
	}

	const seen = new Set();
	const lotsBySymbol = new Map();
	const tripsByKey = new Map();
	const unmatched = new Map();

	for (const f of sortFills(fills)) {
		const dedupeKey = `${f.symbol}:${f.tradeId}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);

		const qty = units(f.qty);
		const gross = units(f.quoteQty);
		const feeKnown = f.commissionQuote !== null && f.commissionQuote !== undefined
			&& toUnits(f.commissionQuote) !== null;
		const feeQuote = feeKnown ? toUnits(f.commissionQuote) : 0n;
		const feeInBase = Boolean(f.baseAsset) && f.commissionAsset === f.baseAsset;
		const filledMs = toMs(f.filledAt);
		const quoteAsset = normalizeQuoteAsset(f.quoteAsset);
		if (qty <= 0n) continue;

		if (!lotsBySymbol.has(f.symbol)) lotsBySymbol.set(f.symbol, []);
		const lots = lotsBySymbol.get(f.symbol);

		if (f.side === 'BUY') {
			const lotQty = feeInBase ? qty - units(f.commission) : qty;
			if (lotQty <= 0n) continue;
			lots.push({
				symbol: f.symbol,
				quoteAsset,
				qty: lotQty,
				cost: feeInBase ? gross : gross + feeQuote,
				gross,
				feeQuote,
				feesComplete: feeKnown,
				filledMs,
				alertId: f.alertId || null,
				origin: f.origin || 'manual',
				setupType: f.setupType || null,
				invalidationLevel: f.invalidationLevel ?? null,
				tradeId: f.tradeId,
				binanceOrderId: f.binanceOrderId ?? null,
			});
			continue;
		}

		if (f.side !== 'SELL') continue;
		let remaining = qty;
		let matched = 0n;
		const pieces = [];
		while (remaining > 0n && lots.length > 0) {
			const lot = lots[0];
			const take = remaining < lot.qty ? remaining : lot.qty;
			const piece = {
				qty: take,
				cost: prorate(lot.cost, take, lot.qty),
				gross: prorate(lot.gross, take, lot.qty),
				fee: prorate(lot.feeQuote, take, lot.qty),
				lot,
			};
			lot.cost -= piece.cost;
			lot.gross -= piece.gross;
			lot.feeQuote -= piece.fee;
			lot.qty -= take;
			remaining -= take;
			matched += take;
			pieces.push(piece);
			if (lot.qty === 0n) lots.shift();
		}
		if (remaining > 0n) {
			unmatched.set(f.symbol, (unmatched.get(f.symbol) || 0n) + remaining);
		}
		if (matched === 0n) continue;

		const tripKey = `${f.symbol}:${f.binanceOrderId ?? f.tradeId}`;
		let trip = tripsByKey.get(tripKey);
		if (!trip) {
			trip = {
				id: tripKey,
				symbol: f.symbol,
				environment: f.environment,
				quoteAssets: new Set(),
				hasUnknownQuoteAsset: false,
				exitOrderId: f.binanceOrderId ?? null,
				exitOrigin: f.origin || 'manual',
				qty: 0n,
				costBasis: 0n,
				entryGross: 0n,
				exitGross: 0n,
				proceeds: 0n,
				fees: 0n,
				feesComplete: true,
				entryMs: Infinity,
				exitMs: 0,
				alertIds: new Set(),
				origins: new Set(),
				setupTypes: new Set(),
				setupType: null,
				initialRisk: 0n,
				riskComplete: true,
			};
			tripsByKey.set(tripKey, trip);
		}
		const exitGross = prorate(gross, matched, qty);
		const exitFee = prorate(feeQuote, matched, qty);
		trip.qty += matched;
		trip.exitGross += exitGross;
		trip.proceeds += exitGross - exitFee;
		trip.fees += exitFee;
		trip.feesComplete = trip.feesComplete && feeKnown;
		trip.exitMs = Math.max(trip.exitMs, filledMs);
		if (quoteAsset) trip.quoteAssets.add(quoteAsset);
		else trip.hasUnknownQuoteAsset = true;
		if (f.alertId) trip.alertIds.add(f.alertId);
		for (const piece of pieces) {
			trip.costBasis += piece.cost;
			trip.entryGross += piece.gross;
			trip.fees += piece.fee;
			trip.feesComplete = trip.feesComplete && piece.lot.feesComplete;
			trip.entryMs = Math.min(trip.entryMs, piece.lot.filledMs);
			if (piece.lot.quoteAsset) trip.quoteAssets.add(piece.lot.quoteAsset);
			else trip.hasUnknownQuoteAsset = true;
			if (piece.lot.alertId) trip.alertIds.add(piece.lot.alertId);
			if (piece.lot.origin) trip.origins.add(piece.lot.origin);
			if (piece.lot.setupType) trip.setupTypes.add(piece.lot.setupType);
			// R uses gross prices, excluding fees, consistent with single-lot history.
			const stop = toUnits(piece.lot.invalidationLevel);
			const stopValue = stop === null ? null : mul(stop, piece.qty);
			if (stop === null || stop <= 0n || stopValue >= piece.gross) trip.riskComplete = false;
			else trip.initialRisk += piece.gross - stopValue;
		}
	}

	const roundTrips = [...tripsByKey.values()].map(formatTrip);
	const openLots = [];
	for (const lots of lotsBySymbol.values()) {
		for (const lot of lots) {
			openLots.push({
				symbol: lot.symbol,
				quoteAsset: lot.quoteAsset ?? null,
				qty: fromUnits(lot.qty),
				cost: fromUnits(lot.cost),
				entryGross: fromUnits(lot.gross),
				feesComplete: lot.feesComplete,
				filledAt: new Date(lot.filledMs).toISOString(),
				alertId: lot.alertId,
				origin: lot.origin,
				tradeId: lot.tradeId,
				binanceOrderId: lot.binanceOrderId,
			});
		}
	}
	const unmatchedSellQty = Object.fromEntries([...unmatched].map(([s, q]) => [s, fromUnits(q)]));
	return { roundTrips, openLots, unmatchedSellQty };
}

function formatTrip(trip) {
	let origin;
	if (trip.origins && trip.origins.size === 1) {
		origin = [...trip.origins][0];
	} else if (trip.origins && trip.origins.size > 1) {
		origin = 'mixed';
	} else {
		origin = trip.origin || trip.exitOrigin || 'manual';
	}
	let setupType;
	if (trip.setupTypes && trip.setupTypes.size === 1) {
		setupType = [...trip.setupTypes][0];
	} else if (trip.setupTypes && trip.setupTypes.size > 1) {
		setupType = 'mixed';
	} else {
		setupType = trip.setupType || 'unknown';
	}
	const realized = trip.proceeds - trip.costBasis;
	const entryPrice = div(trip.entryGross, trip.qty);
	const exitPrice = div(trip.exitGross, trip.qty);
	let rMultiple = null;
	if (trip.riskComplete && trip.initialRisk > 0n) {
		rMultiple = fromUnits(div(trip.exitGross - trip.entryGross, trip.initialRisk), PCT_DP);
	}
	const quoteAssets = trip.quoteAssets ? [...trip.quoteAssets].sort() : [];
	const quoteAsset = !trip.hasUnknownQuoteAsset && quoteAssets.length === 1 ? quoteAssets[0] : null;
	return {
		id: trip.id,
		environment: trip.environment,
		symbol: trip.symbol,
		quoteAsset,
		origin,
		setupType,
		exitOrderId: trip.exitOrderId,
		qty: fromUnits(trip.qty),
		entryPrice: fromUnits(entryPrice, RATIO_DP),
		exitPrice: fromUnits(exitPrice, RATIO_DP),
		costBasis: fromUnits(trip.costBasis),
		proceeds: fromUnits(trip.proceeds),
		fees: fromUnits(trip.fees),
		feesComplete: trip.feesComplete,
		realizedPnl: fromUnits(realized),
		roiPct: trip.costBasis > 0n ? fromUnits(div(realized * 100n, trip.costBasis), PCT_DP) : null,
		rMultiple,
		entryAt: new Date(trip.entryMs).toISOString(),
		exitAt: new Date(trip.exitMs).toISOString(),
		holdMs: trip.exitMs - trip.entryMs,
		alertIds: [...trip.alertIds],
	};
}

function buildPositions(openLots = [], markPrices = {}) {
	const bySymbol = new Map();
	for (const lot of openLots) {
		let pos = bySymbol.get(lot.symbol);
		if (!pos) {
			pos = {
				symbol: lot.symbol,
				quoteAssets: new Set(),
				hasUnknownQuoteAsset: false,
				qty: 0n,
				cost: 0n,
				gross: 0n,
				lots: 0,
				alertIds: new Set(),
				feesComplete: true,
			};
			bySymbol.set(lot.symbol, pos);
		}
		const quoteAsset = normalizeQuoteAsset(lot.quoteAsset);
		if (quoteAsset) pos.quoteAssets.add(quoteAsset);
		else pos.hasUnknownQuoteAsset = true;
		pos.qty += units(lot.qty);
		pos.cost += units(lot.cost);
		pos.gross += units(lot.entryGross);
		pos.lots += 1;
		pos.feesComplete = pos.feesComplete && lot.feesComplete !== false;
		if (lot.alertId) pos.alertIds.add(lot.alertId);
	}
	return [...bySymbol.values()]
		.filter((pos) => pos.qty > 0n)
		.sort((a, b) => a.symbol.localeCompare(b.symbol))
		.map((pos) => {
			const mark = toUnits(markPrices[pos.symbol]);
			const quoteAssets = [...pos.quoteAssets].sort();
			const quoteAsset = !pos.hasUnknownQuoteAsset && quoteAssets.length === 1 ? quoteAssets[0] : null;
			return {
				symbol: pos.symbol,
				quoteAsset,
				qty: fromUnits(pos.qty),
				lotCount: pos.lots,
				costBasis: fromUnits(pos.cost),
				avgEntryPrice: fromUnits(div(pos.cost, pos.qty), RATIO_DP),
				markPrice: mark === null ? null : fromUnits(mark),
				unrealizedPnl: mark === null ? null : fromUnits(mul(mark, pos.qty) - pos.cost),
				feesComplete: pos.feesComplete,
				alertIds: [...pos.alertIds],
			};
		});
}

const GROUP_KEYS = {
	symbol: (t) => t.symbol,
	origin: (t) => t.origin,
	setupType: (t) => t.setupType || 'unknown',
	day: (t) => t.exitAt.slice(0, 10),
};

function aggregate(trips) {
	let realized = 0n;
	let cost = 0n;
	let fees = 0n;
	let wins = 0;
	for (const t of trips) {
		realized += units(t.realizedPnl);
		cost += units(t.costBasis);
		fees += units(t.fees);
		if (units(t.realizedPnl) > 0n) wins += 1;
	}
	return {
		tradeCount: trips.length,
		realizedPnl: fromUnits(realized),
		costBasisClosed: fromUnits(cost),
		roiPct: cost > 0n ? fromUnits(div(realized * 100n, cost), PCT_DP) : null,
		winRate: trips.length ? wins / trips.length : null,
		totalFees: fromUnits(fees),
	};
}

function summarizeSingleQuote(trips, positions, quoteAsset, quoteAssetComplete = true) {
	const base = aggregate(trips);
	let grossProfit = 0n;
	let grossLoss = 0n;
	let cumulative = 0n;
	let peak = 0n;
	let maxDrawdown = 0n;
	const daily = new Map();
	for (const t of trips) {
		const pnl = units(t.realizedPnl);
		if (pnl > 0n) grossProfit += pnl; else grossLoss -= pnl;
		cumulative += pnl;
		if (cumulative > peak) peak = cumulative;
		if (peak - cumulative > maxDrawdown) maxDrawdown = peak - cumulative;
		const day = dayKey(toMs(t.exitAt));
		daily.set(day, (daily.get(day) || 0n) + pnl);
	}

	let running = 0n;
	const equitySeries = [...daily.entries()].map(([date, pnl]) => {
		running += pnl;
		return { date, realizedPnl: fromUnits(pnl), cumulativePnl: fromUnits(running) };
	});

	const unrealizedKnown = positions.every((p) => p.unrealizedPnl !== null);
	const unrealizedPnl = unrealizedKnown
		? fromUnits(positions.reduce((sum, p) => sum + units(p.unrealizedPnl), 0n))
		: null;

	return {
		quoteAsset,
		quoteAssetComplete,
		...(quoteAssetComplete ? base : {
			tradeCount: trips.length,
			realizedPnl: null,
			costBasisClosed: null,
			roiPct: null,
			winRate: base.winRate,
			totalFees: null,
		}),
		unrealizedPnl: quoteAssetComplete ? unrealizedPnl : null,
		profitFactor: quoteAssetComplete && grossLoss > 0n ? fromUnits(div(grossProfit, grossLoss), PCT_DP) : null,
		avgHoldMs: trips.length ? Math.round(trips.reduce((s, t) => s + t.holdMs, 0) / trips.length) : null,
		maxDrawdown: quoteAssetComplete ? fromUnits(maxDrawdown) : null,
		feesComplete: trips.every((t) => t.feesComplete !== false),
		openPositionCount: positions.length,
		equitySeries: quoteAssetComplete ? equitySeries : [],
	};
}

function summarizeGroup(groupTrips) {
	const quoteCtx = resolveQuoteContext(groupTrips);
	const base = aggregate(groupTrips);
	if (quoteCtx.singleQuote || groupTrips.length === 0) {
		return {
			...base,
			quoteAsset: quoteCtx.quoteAsset,
			quoteAssets: quoteCtx.quoteAssets,
			mixedQuoteAssets: false,
			quoteAssetComplete: true,
			unresolvedQuoteTradeCount: 0,
		};
	}

	const byQuote = {};
	const buckets = new Map();
	for (const t of groupTrips) {
		const asset = normalizeQuoteAsset(t.quoteAsset) || UNKNOWN_QUOTE_KEY;
		if (!buckets.has(asset)) buckets.set(asset, []);
		buckets.get(asset).push(t);
	}
	for (const asset of [...buckets.keys()].sort()) {
		const bucketTrips = buckets.get(asset);
		const isResolved = asset !== UNKNOWN_QUOTE_KEY;
		const agg = aggregate(bucketTrips);
		byQuote[asset] = {
			quoteAsset: isResolved ? asset : null,
			quoteAssetComplete: isResolved,
			...(isResolved ? agg : {
				tradeCount: bucketTrips.length,
				realizedPnl: null,
				costBasisClosed: null,
				roiPct: null,
				winRate: agg.winRate,
				totalFees: null,
			}),
		};
	}

	return {
		tradeCount: groupTrips.length,
		realizedPnl: null,
		costBasisClosed: null,
		roiPct: null,
		winRate: base.winRate,
		totalFees: null,
		quoteAsset: null,
		quoteAssets: quoteCtx.quoteAssets,
		mixedQuoteAssets: quoteCtx.mixed,
		quoteAssetComplete: !quoteCtx.incomplete,
		unresolvedQuoteTradeCount: quoteCtx.unresolvedCount,
		byQuote,
	};
}

function summarize({ roundTrips = [], positions = [], groupBy = null } = {}) {
	const trips = [...roundTrips].sort((a, b) => toMs(a.exitAt) - toMs(b.exitAt));
	const tripQuoteCtx = resolveQuoteContext(trips);
	const posQuoteCtx = resolveQuoteContext(positions);
	const overallAssets = [...new Set([...tripQuoteCtx.quoteAssets, ...posQuoteCtx.quoteAssets])].sort();
	const mixedQuoteAssets = overallAssets.length > 1;
	const quoteAssetComplete = !tripQuoteCtx.incomplete && !posQuoteCtx.incomplete;
	const singleQuote = !mixedQuoteAssets && quoteAssetComplete && overallAssets.length === 1;
	const resolvedQuoteAsset = singleQuote ? overallAssets[0] : null;
	const canAggregateTopLevel = singleQuote || (trips.length === 0 && positions.length === 0);

	const tripsByQuote = new Map();
	for (const t of trips) {
		const asset = normalizeQuoteAsset(t.quoteAsset) || UNKNOWN_QUOTE_KEY;
		if (!tripsByQuote.has(asset)) tripsByQuote.set(asset, []);
		tripsByQuote.get(asset).push(t);
	}
	const positionsByQuote = new Map();
	for (const p of positions) {
		const asset = normalizeQuoteAsset(p.quoteAsset) || UNKNOWN_QUOTE_KEY;
		if (!positionsByQuote.has(asset)) positionsByQuote.set(asset, []);
		positionsByQuote.get(asset).push(p);
	}

	const totalsByQuote = {};
	const allBucketKeys = [...new Set([...tripsByQuote.keys(), ...positionsByQuote.keys()])].sort();
	for (const key of allBucketKeys) {
		const isResolved = key !== UNKNOWN_QUOTE_KEY;
		totalsByQuote[key] = summarizeSingleQuote(
			tripsByQuote.get(key) || [],
			positionsByQuote.get(key) || [],
			isResolved ? key : null,
			isResolved,
		);
	}

	const base = canAggregateTopLevel
		? summarizeSingleQuote(trips, positions, resolvedQuoteAsset, true)
		: {
			quoteAsset: null,
			quoteAssetComplete,
			tradeCount: trips.length,
			realizedPnl: null,
			costBasisClosed: null,
			roiPct: null,
			winRate: aggregate(trips).winRate,
			totalFees: null,
			unrealizedPnl: null,
			profitFactor: null,
			avgHoldMs: trips.length ? Math.round(trips.reduce((s, t) => s + t.holdMs, 0) / trips.length) : null,
			maxDrawdown: null,
			feesComplete: trips.every((t) => t.feesComplete !== false),
			openPositionCount: positions.length,
			equitySeries: [],
		};

	const summary = {
		...base,
		quoteAsset: resolvedQuoteAsset,
		quoteAssets: overallAssets,
		mixedQuoteAssets,
		quoteAssetComplete,
		unresolvedQuoteTradeCount: tripQuoteCtx.unresolvedCount,
		unresolvedQuotePositionCount: posQuoteCtx.unresolvedCount,
		totalsByQuote,
	};

	if (groupBy && GROUP_KEYS[groupBy]) {
		const buckets = new Map();
		for (const t of trips) {
			const key = GROUP_KEYS[groupBy](t);
			if (!buckets.has(key)) buckets.set(key, []);
			buckets.get(key).push(t);
		}
		summary.groupBy = groupBy;
		summary.groups = [...buckets.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, group]) => ({ key, ...summarizeGroup(group) }));
	}
	return summary;
}

module.exports = {
	GROUP_BY_VALUES: Object.keys(GROUP_KEYS),
	toUnits,
	fromUnits,
	matchFifo,
	buildPositions,
	summarize,
};
