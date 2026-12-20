'use strict';

/**
 * Pure, deterministic offline comparator for two operator-supplied series of
 * already-normalized closed OHLCV candles (issue #1625).
 *
 * Scope guardrails:
 *   - No network, no provider client, no auth, no scraping, no persistence,
 *     no background job, and no HTTP endpoint.
 *   - Equal close prices are never treated as OHLCV parity: open, high, low,
 *     close, bar range (high - low), and volume are compared separately.
 *   - Open/incomplete candles, duplicate keys, invalid rows, missing bars, and
 *     unlike volume units are reported distinctly and never silently folded
 *     into parity.
 *
 * Tolerance semantics (`mode: 'tolerance'`):
 *   A numeric pair (left, right) is within tolerance when:
 *     absDiff <= tolAbs  OR  (tolRel > 0 AND relDiff <= tolRel)
 *   where:
 *     absDiff = Math.abs(right - left)
 *     relDiff = denom === 0 ? 0 : absDiff / denom
 *     denom   = Math.max(Math.abs(left), Math.abs(right))
 *
 * In `mode: 'exact'` (the default), all tolerances are forced to 0 so only
 * exact numeric equality passes.
 */

const DEFAULT_MAX_BARS = 10000;
const HARD_MAX_BARS = 100000;

const DEFAULT_TOLERANCES = Object.freeze({
	priceAbs: 0,
	priceRel: 0,
	volumeAbs: 0,
	volumeRel: 0,
});

const ISO_WITH_TZ_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const PROVENANCE_FIELDS = Object.freeze(['source', 'venue', 'feed', 'retrievedAt', 'note']);

function normalizeNonEmptyString(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function normalizeSymbol(value) {
	const str = normalizeNonEmptyString(value);
	return str ? str.toUpperCase() : null;
}

function normalizeInterval(value) {
	return normalizeNonEmptyString(value);
}

function normalizeVolumeUnit(value) {
	const str = normalizeNonEmptyString(value);
	return str ? str.toLowerCase() : null;
}

function parseUtcTimestampMs(value) {
	if (typeof value === 'number') {
		if (!Number.isSafeInteger(value) || value < 0) return null;
		const d = new Date(value);
		return Number.isNaN(d.getTime()) ? null : value;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (!ISO_WITH_TZ_REGEX.test(trimmed)) return null;
		const ms = Date.parse(trimmed);
		return Number.isFinite(ms) && ms >= 0 ? ms : null;
	}
	return null;
}

function toIsoUtc(ms) {
	return new Date(ms).toISOString();
}

function normalizePositiveInt(value, fallback, name, maxAllowed) {
	if (value === undefined || value === null) return fallback;
	if (!Number.isInteger(value) || value <= 0) {
		throw new TypeError(`${name} must be a positive integer`);
	}
	if (maxAllowed !== undefined && value > maxAllowed) {
		throw new RangeError(`${name} must be <= ${maxAllowed}`);
	}
	return value;
}

function normalizeNonNegativeFinite(value, fallback, name) {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new TypeError(`${name} must be a non-negative finite number`);
	}
	return value;
}

function unwrapSeries(input, sideName) {
	if (Array.isArray(input)) {
		return { meta: {}, candles: input };
	}
	if (input && typeof input === 'object' && Array.isArray(input.candles)) {
		const meta = input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta)
			? input.meta
			: {};
		return { meta, candles: input.candles };
	}
	throw new TypeError(`${sideName} input must be an array of candles or an object with a candles array`);
}

function extractProvenance(meta, candle, fallbackLabel) {
	const out = {
		label: fallbackLabel,
	};
	for (const field of PROVENANCE_FIELDS) {
		const fromCandle = candle ? normalizeNonEmptyString(candle[field]) : null;
		const fromMeta = meta ? normalizeNonEmptyString(meta[field]) : null;
		out[field] = fromCandle || fromMeta || null;
	}
	if (!out.label) {
		out.label = out.source || out.venue || 'unnamed';
	}
	return out;
}

function computeMetadataDifferences(leftProv, rightProv) {
	const diffs = [];
	for (const field of PROVENANCE_FIELDS) {
		if (leftProv[field] !== rightProv[field]) {
			diffs.push({
				field,
				left: leftProv[field],
				right: rightProv[field],
			});
		}
	}
	return diffs;
}

function roundRatio(num, den) {
	if (den <= 0) return 0;
	return Number((num / den).toFixed(6));
}

function compareNumericField(leftVal, rightVal, tolAbs, tolRel) {
	const signedDiff = rightVal - leftVal;
	const absDiff = Math.abs(signedDiff);
	const denom = Math.max(Math.abs(leftVal), Math.abs(rightVal));
	const relDiff = denom === 0 ? 0 : absDiff / denom;
	const withinTolerance = absDiff <= tolAbs || (tolRel > 0 && relDiff <= tolRel);
	return {
		left: leftVal,
		right: rightVal,
		signedDiff,
		absDiff,
		relDiff,
		withinTolerance,
	};
}

function buildBarKey(symbol, interval, openTimeMs, closeTimeMs) {
	return `${symbol}|${interval}|${openTimeMs}|${closeTimeMs}`;
}

function validateAndBucketSide({
	candles,
	meta,
	sideLabel,
	asOfMs,
	expectedSymbol,
	expectedInterval,
}) {
	const rejected = [];
	const incomplete = [];
	const duplicates = [];
	const firstByKey = new Map();
	const duplicateKeys = new Set();

	for (let index = 0; index < candles.length; index += 1) {
		const row = candles[index];
		if (!row || typeof row !== 'object' || Array.isArray(row)) {
			rejected.push({ index, reason: 'invalid_row_type' });
			continue;
		}

		const symbol = normalizeSymbol(row.symbol !== undefined ? row.symbol : meta.symbol);
		if (!symbol) {
			rejected.push({ index, reason: 'missing_or_invalid_symbol' });
			continue;
		}
		if (expectedSymbol && symbol !== expectedSymbol) {
			rejected.push({ index, reason: 'symbol_mismatch', symbol, expected: expectedSymbol });
			continue;
		}

		const interval = normalizeInterval(row.interval !== undefined ? row.interval : meta.interval);
		if (!interval) {
			rejected.push({ index, reason: 'missing_or_invalid_interval' });
			continue;
		}
		if (expectedInterval && interval !== expectedInterval) {
			rejected.push({ index, reason: 'interval_mismatch', interval, expected: expectedInterval });
			continue;
		}

		const openTimeMs = parseUtcTimestampMs(row.openTime);
		const closeTimeMs = parseUtcTimestampMs(row.closeTime);
		if (openTimeMs === null || closeTimeMs === null) {
			rejected.push({ index, reason: 'invalid_utc_timestamp', symbol, interval });
			continue;
		}
		if (closeTimeMs <= openTimeMs) {
			rejected.push({
				index,
				reason: 'invalid_time_range',
				symbol,
				interval,
				openTime: toIsoUtc(openTimeMs),
				closeTime: toIsoUtc(closeTimeMs),
			});
			continue;
		}

		const { open, high, low, close, volume } = row;
		const ohlcValues = [open, high, low, close];
		if (!ohlcValues.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
			rejected.push({ index, reason: 'invalid_ohlc_value', symbol, interval, openTime: toIsoUtc(openTimeMs) });
			continue;
		}
		if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0) {
			rejected.push({ index, reason: 'invalid_volume_value', symbol, interval, openTime: toIsoUtc(openTimeMs) });
			continue;
		}
		if (high < low || high < Math.max(open, close) || low > Math.min(open, close)) {
			rejected.push({
				index,
				reason: 'ohlc_invariant_violation',
				symbol,
				interval,
				openTime: toIsoUtc(openTimeMs),
				open,
				high,
				low,
				close,
			});
			continue;
		}

		const volumeUnit = normalizeVolumeUnit(
			row.volumeUnit !== undefined ? row.volumeUnit : meta.volumeUnit,
		);
		const normalized = {
			index,
			symbol,
			interval,
			openTimeMs,
			closeTimeMs,
			openTime: toIsoUtc(openTimeMs),
			closeTime: toIsoUtc(closeTimeMs),
			open,
			high,
			low,
			close,
			volume,
			volumeUnit,
			isClosed: row.isClosed,
			provenance: extractProvenance(meta, row, sideLabel),
		};

		if (row.isClosed === false) {
			incomplete.push({
				index,
				key: buildBarKey(symbol, interval, openTimeMs, closeTimeMs),
				symbol,
				interval,
				openTime: normalized.openTime,
				closeTime: normalized.closeTime,
				reason: 'explicitly_open',
			});
			continue;
		}
		if (closeTimeMs > asOfMs) {
			incomplete.push({
				index,
				key: buildBarKey(symbol, interval, openTimeMs, closeTimeMs),
				symbol,
				interval,
				openTime: normalized.openTime,
				closeTime: normalized.closeTime,
				reason: 'after_as_of_cutoff',
			});
			continue;
		}

		const key = buildBarKey(symbol, interval, openTimeMs, closeTimeMs);
		if (duplicateKeys.has(key)) {
			duplicates.push({
				index,
				key,
				symbol,
				interval,
				openTime: normalized.openTime,
				closeTime: normalized.closeTime,
				reason: 'duplicate_bar_key',
			});
			continue;
		}
		if (firstByKey.has(key)) {
			const prior = firstByKey.get(key);
			firstByKey.delete(key);
			duplicateKeys.add(key);
			duplicates.push({
				index: prior.index,
				key,
				symbol,
				interval,
				openTime: prior.openTime,
				closeTime: prior.closeTime,
				reason: 'duplicate_bar_key',
			});
			duplicates.push({
				index,
				key,
				symbol,
				interval,
				openTime: normalized.openTime,
				closeTime: normalized.closeTime,
				reason: 'duplicate_bar_key',
			});
			continue;
		}

		firstByKey.set(key, normalized);
	}

	return {
		validUnique: firstByKey,
		rejected,
		incomplete,
		duplicates,
	};
}

function summarizeMissingBar(bar) {
	return {
		key: buildBarKey(bar.symbol, bar.interval, bar.openTimeMs, bar.closeTimeMs),
		symbol: bar.symbol,
		interval: bar.interval,
		openTime: bar.openTime,
		closeTime: bar.closeTime,
		volumeUnit: bar.volumeUnit,
		provenance: bar.provenance,
	};
}

/**
 * Compare two operator-supplied OHLCV candle series offline.
 */
function compareOhlcvSeries(leftInput, rightInput, options = {}) {
	if (!options || typeof options !== 'object') {
		throw new TypeError('options must be an object');
	}

	const asOfMs = parseUtcTimestampMs(options.asOf);
	if (asOfMs === null) {
		throw new TypeError('options.asOf must be an explicit UTC timestamp (ISO-8601 with timezone or epoch ms)');
	}

	const mode = options.mode === undefined ? 'exact' : options.mode;
	if (mode !== 'exact' && mode !== 'tolerance') {
		throw new TypeError('options.mode must be \'exact\' or \'tolerance\'');
	}

	const maxBars = normalizePositiveInt(options.maxBars, DEFAULT_MAX_BARS, 'options.maxBars', HARD_MAX_BARS);

	const rawTol = options.tolerances && typeof options.tolerances === 'object' ? options.tolerances : {};
	const tolerances = mode === 'exact'
		? { ...DEFAULT_TOLERANCES }
		: {
			priceAbs: normalizeNonNegativeFinite(rawTol.priceAbs, 0, 'options.tolerances.priceAbs'),
			priceRel: normalizeNonNegativeFinite(rawTol.priceRel, 0, 'options.tolerances.priceRel'),
			volumeAbs: normalizeNonNegativeFinite(rawTol.volumeAbs, 0, 'options.tolerances.volumeAbs'),
			volumeRel: normalizeNonNegativeFinite(rawTol.volumeRel, 0, 'options.tolerances.volumeRel'),
		};

	const expectedSymbol = options.symbol !== undefined ? normalizeSymbol(options.symbol) : null;
	if (options.symbol !== undefined && !expectedSymbol) {
		throw new TypeError('options.symbol must be a non-empty string');
	}
	const expectedInterval = options.interval !== undefined ? normalizeInterval(options.interval) : null;
	if (options.interval !== undefined && !expectedInterval) {
		throw new TypeError('options.interval must be a non-empty string');
	}

	const leftSeries = unwrapSeries(leftInput, 'left');
	const rightSeries = unwrapSeries(rightInput, 'right');

	if (leftSeries.candles.length > maxBars) {
		throw new RangeError(`left series exceeds maxBars (${leftSeries.candles.length} > ${maxBars})`);
	}
	if (rightSeries.candles.length > maxBars) {
		throw new RangeError(`right series exceeds maxBars (${rightSeries.candles.length} > ${maxBars})`);
	}

	const leftLabel = normalizeNonEmptyString(options.leftLabel)
		|| normalizeNonEmptyString(leftSeries.meta.source)
		|| normalizeNonEmptyString(leftSeries.meta.venue)
		|| 'left';
	const rightLabel = normalizeNonEmptyString(options.rightLabel)
		|| normalizeNonEmptyString(rightSeries.meta.source)
		|| normalizeNonEmptyString(rightSeries.meta.venue)
		|| 'right';

	const leftBucket = validateAndBucketSide({
		candles: leftSeries.candles,
		meta: leftSeries.meta,
		sideLabel: leftLabel,
		asOfMs,
		expectedSymbol,
		expectedInterval,
	});
	const rightBucket = validateAndBucketSide({
		candles: rightSeries.candles,
		meta: rightSeries.meta,
		sideLabel: rightLabel,
		asOfMs,
		expectedSymbol,
		expectedInterval,
	});

	const allKeys = Array.from(new Set([
		...leftBucket.validUnique.keys(),
		...rightBucket.validUnique.keys(),
	])).sort();

	const pairs = [];
	const onlyLeft = [];
	const onlyRight = [];

	let fullParityCount = 0;
	let ohlcParityCount = 0;
	let closeEqualCount = 0;
	let sameCloseDifferentOhlcvCount = 0;
	let ohlcMismatchCount = 0;
	let volumeComparedCount = 0;
	let volumeMismatchCount = 0;
	let volumeIncompatibleUnitsCount = 0;

	for (const key of allKeys) {
		const leftBar = leftBucket.validUnique.get(key);
		const rightBar = rightBucket.validUnique.get(key);
		if (leftBar && !rightBar) {
			onlyLeft.push(summarizeMissingBar(leftBar));
			continue;
		}
		if (!leftBar && rightBar) {
			onlyRight.push(summarizeMissingBar(rightBar));
			continue;
		}

		const ohlc = {
			open: compareNumericField(leftBar.open, rightBar.open, tolerances.priceAbs, tolerances.priceRel),
			high: compareNumericField(leftBar.high, rightBar.high, tolerances.priceAbs, tolerances.priceRel),
			low: compareNumericField(leftBar.low, rightBar.low, tolerances.priceAbs, tolerances.priceRel),
			close: compareNumericField(leftBar.close, rightBar.close, tolerances.priceAbs, tolerances.priceRel),
		};

		const barRange = compareNumericField(
			leftBar.high - leftBar.low,
			rightBar.high - rightBar.low,
			tolerances.priceAbs,
			tolerances.priceRel,
		);

		let volume;
		let volumeParity;
		if (leftBar.volumeUnit !== rightBar.volumeUnit) {
			volumeIncompatibleUnitsCount += 1;
			volumeParity = null;
			const reason = leftBar.volumeUnit === null || rightBar.volumeUnit === null
				? 'missing_volume_unit_on_one_side'
				: 'volume_unit_mismatch';
			volume = {
				status: 'incompatible_units',
				reason,
				leftUnit: leftBar.volumeUnit,
				rightUnit: rightBar.volumeUnit,
				left: leftBar.volume,
				right: rightBar.volume,
				signedDiff: null,
				absDiff: null,
				relDiff: null,
				withinTolerance: null,
			};
		} else {
			volumeComparedCount += 1;
			const cmp = compareNumericField(
				leftBar.volume,
				rightBar.volume,
				tolerances.volumeAbs,
				tolerances.volumeRel,
			);
			volumeParity = cmp.withinTolerance;
			if (!volumeParity) volumeMismatchCount += 1;
			volume = {
				status: 'compared',
				unitNote: leftBar.volumeUnit === null ? 'both_unspecified' : null,
				leftUnit: leftBar.volumeUnit,
				rightUnit: rightBar.volumeUnit,
				...cmp,
			};
		}

		const closeEqual = ohlc.close.withinTolerance;
		const ohlcParity = ohlc.open.withinTolerance
			&& ohlc.high.withinTolerance
			&& ohlc.low.withinTolerance
			&& ohlc.close.withinTolerance;
		const fullParity = ohlcParity && volumeParity === true;
		const sameCloseDifferentOhlcv = closeEqual && (!ohlcParity || volumeParity === false);

		if (closeEqual) closeEqualCount += 1;
		if (ohlcParity) ohlcParityCount += 1;
		else ohlcMismatchCount += 1;
		if (fullParity) fullParityCount += 1;
		if (sameCloseDifferentOhlcv) sameCloseDifferentOhlcvCount += 1;

		const metadataDifferences = computeMetadataDifferences(leftBar.provenance, rightBar.provenance);
		pairs.push({
			key,
			symbol: leftBar.symbol,
			interval: leftBar.interval,
			openTime: leftBar.openTime,
			closeTime: leftBar.closeTime,
			closeEqual,
			ohlcParity,
			volumeParity,
			fullParity,
			sameCloseDifferentOhlcv,
			ohlc,
			barRange,
			volume,
			provenance: {
				left: leftBar.provenance,
				right: rightBar.provenance,
				sourcesDiffer: leftBar.provenance.source !== rightBar.provenance.source,
				venuesDiffer: leftBar.provenance.venue !== rightBar.provenance.venue,
				metadataDifferences,
			},
		});
	}

	const unionKeysCount = pairs.length + onlyLeft.length + onlyRight.length;
	const hasAnyDiscrepancy = pairs.length > 0 && (
		fullParityCount !== pairs.length
		|| onlyLeft.length > 0
		|| onlyRight.length > 0
		|| volumeIncompatibleUnitsCount > 0
		|| leftBucket.duplicates.length > 0
		|| rightBucket.duplicates.length > 0
		|| leftBucket.rejected.length > 0
		|| rightBucket.rejected.length > 0
		|| leftBucket.incomplete.length > 0
		|| rightBucket.incomplete.length > 0
	);

	let parityStatus;
	if (pairs.length === 0) {
		parityStatus = 'no_comparable_bars';
	} else if (hasAnyDiscrepancy) {
		parityStatus = 'discrepancy';
	} else {
		parityStatus = 'full_parity';
	}

	const leftMetaProv = extractProvenance(leftSeries.meta, null, leftLabel);
	const rightMetaProv = extractProvenance(rightSeries.meta, null, rightLabel);

	return {
		comparisonConfig: {
			mode,
			tolerances,
			toleranceFormula: 'absDiff <= tolAbs || (tolRel > 0 && relDiff <= tolRel); relDiff = denom === 0 ? 0 : absDiff / max(|left|, |right|)',
			asOf: toIsoUtc(asOfMs),
			symbolFilter: expectedSymbol,
			intervalFilter: expectedInterval,
			maxBars,
		},
		provenance: {
			left: leftMetaProv,
			right: rightMetaProv,
			sourcesDiffer: leftMetaProv.source !== rightMetaProv.source,
			venuesDiffer: leftMetaProv.venue !== rightMetaProv.venue,
			metadataDifferences: computeMetadataDifferences(leftMetaProv, rightMetaProv),
		},
		parityStatus,
		summary: {
			leftTotalRows: leftSeries.candles.length,
			rightTotalRows: rightSeries.candles.length,
			leftClosedValidUnique: leftBucket.validUnique.size,
			rightClosedValidUnique: rightBucket.validUnique.size,
			pairedCount: pairs.length,
			unionKeysCount,
			coverageRatio: roundRatio(pairs.length, unionKeysCount),
			fullParityCount,
			ohlcParityCount,
			ohlcMismatchCount,
			closeEqualCount,
			sameCloseDifferentOhlcvCount,
			volumeComparedCount,
			volumeMismatchCount,
			volumeIncompatibleUnitsCount,
			onlyLeftCount: onlyLeft.length,
			onlyRightCount: onlyRight.length,
			incompleteLeftCount: leftBucket.incomplete.length,
			incompleteRightCount: rightBucket.incomplete.length,
			duplicateLeftCount: leftBucket.duplicates.length,
			duplicateRightCount: rightBucket.duplicates.length,
			rejectedLeftCount: leftBucket.rejected.length,
			rejectedRightCount: rightBucket.rejected.length,
		},
		pairs,
		missing: {
			onlyLeft,
			onlyRight,
		},
		incomplete: {
			left: leftBucket.incomplete,
			right: rightBucket.incomplete,
		},
		duplicates: {
			left: leftBucket.duplicates,
			right: rightBucket.duplicates,
		},
		rejected: {
			left: leftBucket.rejected,
			right: rightBucket.rejected,
		},
	};
}

function formatComparisonText(report) {
	const { summary, comparisonConfig, provenance, parityStatus } = report;
	const lines = [
		`OHLCV Comparison Status: ${parityStatus}`,
		`Mode: ${comparisonConfig.mode} | As-of (UTC): ${comparisonConfig.asOf}`,
		`Left: ${provenance.left.label} (source=${provenance.left.source || 'n/a'}, venue=${provenance.left.venue || 'n/a'})`,
		`Right: ${provenance.right.label} (source=${provenance.right.source || 'n/a'}, venue=${provenance.right.venue || 'n/a'})`,
		`Coverage: ${summary.pairedCount}/${summary.unionKeysCount} (${summary.coverageRatio})`,
		`Parity: full=${summary.fullParityCount}, ohlc=${summary.ohlcParityCount}, closeEqual=${summary.closeEqualCount}, sameCloseDifferentOhlcv=${summary.sameCloseDifferentOhlcvCount}`,
		`Volume: compared=${summary.volumeComparedCount}, mismatch=${summary.volumeMismatchCount}, incompatibleUnits=${summary.volumeIncompatibleUnitsCount}`,
		`Unmatched: onlyLeft=${summary.onlyLeftCount}, onlyRight=${summary.onlyRightCount}`,
		`Excluded: incomplete=(L:${summary.incompleteLeftCount}, R:${summary.incompleteRightCount}), duplicates=(L:${summary.duplicateLeftCount}, R:${summary.duplicateRightCount}), rejected=(L:${summary.rejectedLeftCount}, R:${summary.rejectedRightCount})`,
	];
	return lines.join('\n');
}

module.exports = {
	DEFAULT_MAX_BARS,
	DEFAULT_TOLERANCES,
	compareOhlcvSeries,
	formatComparisonText,
};
