'use strict';

/**
 * Offline, read-only UT Bot evaluation coverage vs Spot Demo fill report (#1626).
 *
 * Joins operator-supplied normalized Demo observation events keyed by
 * (symbol, interval, exact UTC candle close) while keeping underlying
 * observations separate:
 *   - comparator (shadow evaluator: missing_data, no_cross, cross, unknown)
 *   - executor   (execution attempt: skipped, blocked, submitted, unknown)
 *   - order      (order/fill truth: submitted_unfilled, partial_fill, filled, unknown)
 *   - simulated_outcome (optional simulated next-open +4h/+24h net outcomes)
 *
 * Safety invariants:
 *   - Pure & read-only: never mutates caller inputs, never reads env/secrets,
 *     never imports Firestore, Binance, TradingView, or network modules.
 *   - Never infers no-cross, no-fill, or retry eligibility from missing logs.
 *   - Never fabricates fills or reports simulated outcomes as real P&L.
 *   - Never optimizes thresholds from the sample.
 */

const REPORT_SCHEMA_VERSION = '1.0.0';
const SUPPORTED_INTERVALS = Object.freeze(['1h', '4h']);
const SIMULATED_HORIZONS = Object.freeze(['4h', '24h']);
const DEFAULT_MAX_EVENTS = 10000;
const HARD_MAX_EVENTS = 100000;
const DEFAULT_MAX_KEYS = 50000;
const SYMBOL_PATTERN = /^[A-Z0-9]{5,20}$/;

const EVENT_LAYERS = Object.freeze([
	'comparator',
	'executor',
	'order',
	'simulated_outcome',
]);

const COMPARATOR_STATES = new Set(['missing_data', 'no_cross', 'cross', 'unknown']);
const EXECUTOR_STATES = new Set(['skipped', 'blocked', 'submitted', 'unknown']);
const ORDER_STATES = new Set(['submitted_unfilled', 'partial_fill', 'filled', 'unknown']);
const DIRECTIONS = new Set(['long', 'short']);

const SIMULATION_DISCLAIMER = 'Simulated next-open outcomes are strictly separate from actual Spot Demo fills and are NOT real P&L. No thresholds are optimized from this sample.';

class CoverageReportError extends Error {
	constructor(message, code, details = null) {
		super(message);
		this.name = 'CoverageReportError';
		this.code = code;
		this.details = details;
	}
}

function normalizeUtcCloseTime(raw) {
	if (typeof raw === 'number') {
		if (!Number.isSafeInteger(raw) || raw < 0) return null;
		const date = new Date(raw);
		if (!Number.isFinite(date.getTime())) return null;
		return date.toISOString();
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		// Require explicit UTC designator (Z) or numeric timezone offset so local time cannot drift.
		if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) return null;
		const ms = Date.parse(trimmed);
		if (!Number.isFinite(ms) || ms < 0) return null;
		return new Date(ms).toISOString();
	}
	return null;
}

function normalizeString(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function normalizeFiniteNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	return null;
}

function normalizePositiveDecimalString(value) {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
			const num = Number(trimmed);
			return Number.isFinite(num) && num > 0 ? trimmed : null;
		}
		return null;
	}
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		return String(value);
	}
	return null;
}

function hasConfirmedFillEvidence(raw) {
	const filledQty = normalizePositiveDecimalString(raw.filledQty);
	if (filledQty) return true;
	if (Array.isArray(raw.tradeIds) && raw.tradeIds.length > 0) return true;
	if (raw.tradeId !== undefined && raw.tradeId !== null && String(raw.tradeId).trim() !== '') return true;
	return false;
}

function normalizeLayerValue(raw) {
	const layer = normalizeString(raw.layer || raw.source || raw.kind)?.toLowerCase();
	if (!layer) return null;
	if (layer === 'comparator' || layer === 'shadow' || layer === 'ut_bot') return 'comparator';
	if (layer === 'executor' || layer === 'execution') return 'executor';
	if (layer === 'order' || layer === 'fill' || layer === 'ledger') return 'order';
	if (layer === 'simulated_outcome' || layer === 'simulation') return 'simulated_outcome';
	return null;
}

function normalizeCostAssumptions(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const feeBps = normalizeFiniteNumber(raw.feeBps);
	const slippageBps = normalizeFiniteNumber(raw.slippageBps);
	const note = normalizeString(raw.note);
	if (feeBps === null && slippageBps === null && !note) return null;
	return {
		feeBps,
		slippageBps,
		note,
	};
}

function normalizeEvent(raw, index, allowedIntervals) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, error: 'event_must_be_object', index };
	}

	const symbol = normalizeString(raw.symbol)?.toUpperCase() || null;
	if (!symbol || !SYMBOL_PATTERN.test(symbol)) {
		return { ok: false, error: 'invalid_symbol', index };
	}

	const interval = normalizeString(raw.interval || raw.timeframe)?.toLowerCase() || null;
	if (!interval || !allowedIntervals.has(interval)) {
		return { ok: false, error: 'unsupported_interval', index, interval };
	}

	const closeTime = normalizeUtcCloseTime(raw.closeTime ?? raw.candleCloseTime);
	if (!closeTime) {
		return { ok: false, error: 'invalid_close_time', index };
	}

	const layer = normalizeLayerValue(raw);
	if (!layer) {
		return { ok: false, error: 'invalid_layer', index };
	}

	const rawState = normalizeString(raw.state || raw.status)?.toLowerCase() || null;
	const reason = normalizeString(raw.reason)?.toLowerCase() || null;
	const observedAt = raw.observedAt !== undefined ? normalizeUtcCloseTime(raw.observedAt) : null;
	const eventId = normalizeString(raw.eventId || raw.id) || null;
	const key = `${symbol}|${interval}|${closeTime}`;

	if (layer === 'comparator') {
		let state = rawState || 'unknown';
		if (!COMPARATOR_STATES.has(state)) state = 'unknown';
		const direction = normalizeString(raw.direction)?.toLowerCase() || null;
		const normalizedDirection = direction && DIRECTIONS.has(direction) ? direction : null;
		const payload = {
			state,
			direction: state === 'cross' ? normalizedDirection : null,
			reason: reason || null,
			signalId: normalizeString(raw.signalId) || null,
			indicatorSource: normalizeString(raw.indicatorSource) || null,
		};
		return {
			ok: true,
			event: { index, key, symbol, interval, closeTime, layer, observedAt, eventId, payload },
		};
	}

	if (layer === 'executor') {
		let state = rawState || 'unknown';
		if (!EXECUTOR_STATES.has(state)) state = 'unknown';
		const payload = {
			state,
			reason: reason || null,
			clientOrderId: normalizeString(raw.clientOrderId) || null,
			orderId: raw.orderId !== undefined && raw.orderId !== null ? String(raw.orderId) : null,
			signalId: normalizeString(raw.signalId) || null,
		};
		return {
			ok: true,
			event: { index, key, symbol, interval, closeTime, layer, observedAt, eventId, payload },
		};
	}

	if (layer === 'order') {
		let state = rawState || 'unknown';
		if (!ORDER_STATES.has(state)) {
			// Accept common explicit broker statuses without fabricating fills.
			if (rawState === 'new' || rawState === 'open' || rawState === 'accepted' || rawState === 'submitted' || rawState === 'canceled' || rawState === 'cancelled' || rawState === 'expired') {
				state = hasConfirmedFillEvidence(raw) ? 'partial_fill' : 'submitted_unfilled';
			} else {
				state = 'unknown';
			}
		}

		const hasFillEvidence = hasConfirmedFillEvidence(raw);
		// Guard against fabricated fills: a fill claim without fill evidence degrades to unknown.
		let fabricatedClaimFlagged = false;
		if ((state === 'filled' || state === 'partial_fill') && !hasFillEvidence) {
			state = 'unknown';
			fabricatedClaimFlagged = true;
		}

		const payload = {
			state,
			orderStatus: normalizeString(raw.orderStatus)?.toUpperCase() || null,
			clientOrderId: normalizeString(raw.clientOrderId) || null,
			orderId: raw.orderId !== undefined && raw.orderId !== null ? String(raw.orderId) : null,
			filledQty: normalizePositiveDecimalString(raw.filledQty) || null,
			avgPrice: normalizePositiveDecimalString(raw.avgPrice ?? raw.fillPrice) || null,
			commissionQuote: normalizeFiniteNumber(raw.commissionQuote),
			tradeIds: Array.isArray(raw.tradeIds)
				? [...new Set(raw.tradeIds.map((t) => String(t).trim()).filter(Boolean))].sort()
				: (raw.tradeId !== undefined && raw.tradeId !== null && String(raw.tradeId).trim() !== ''
					? [String(raw.tradeId).trim()]
					: []),
			reason: fabricatedClaimFlagged ? 'missing_fill_evidence' : (reason || null),
		};
		return {
			ok: true,
			event: { index, key, symbol, interval, closeTime, layer, observedAt, eventId, payload },
		};
	}

	// simulated_outcome
	const horizon = normalizeString(raw.horizon)?.toLowerCase() || null;
	if (!horizon || !SIMULATED_HORIZONS.includes(horizon)) {
		return { ok: false, error: 'invalid_simulated_horizon', index, horizon };
	}
	const netReturnPct = normalizeFiniteNumber(raw.netReturnPct);
	const available = raw.available === false ? false : netReturnPct !== null;
	const costAssumptions = normalizeCostAssumptions(raw.costAssumptions);
	const payload = {
		horizon,
		available,
		netReturnPct: available ? netReturnPct : null,
		entryPrice: normalizePositiveDecimalString(raw.entryPrice) || null,
		exitPrice: normalizePositiveDecimalString(raw.exitPrice) || null,
		costAssumptions,
		reason: available ? (reason || null) : (reason || 'horizon_unavailable'),
	};
	return {
		ok: true,
		event: { index, key, symbol, interval, closeTime, layer, horizon, observedAt, eventId, payload },
	};
}

function stableSignature(payload) {
	return JSON.stringify(payload, Object.keys(payload).sort());
}

function computeMedian(values) {
	if (!Array.isArray(values) || values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[mid];
	return (sorted[mid - 1] + sorted[mid]) / 2;
}

function ratio(numerator, denominator) {
	if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
		return null;
	}
	return numerator / denominator;
}

function roundNumber(value, decimals = 6) {
	if (value === null || !Number.isFinite(value)) return null;
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
}

function createEmptyIntervalSummary(interval, expectedCandles) {
	return {
		interval,
		denominators: {
			totalCandles: 0,
			expectedCandles: Number.isInteger(expectedCandles) && expectedCandles >= 0 ? expectedCandles : null,
			comparatorEvaluated: 0,
			comparatorCrosses: 0,
			executorSubmitted: 0,
			ordersWithSubmitOrFillState: 0,
		},
		comparator: {
			missingData: 0,
			noCross: 0,
			cross: 0,
			crossLong: 0,
			crossShort: 0,
			unknown: 0,
			unobserved: 0,
			conflict: 0,
			missingDataReasons: {},
		},
		executor: {
			skipped: 0,
			blocked: 0,
			submitted: 0,
			unknown: 0,
			unobserved: 0,
			conflict: 0,
			skipOrBlockReasons: {},
		},
		order: {
			submittedUnfilled: 0,
			partialFill: 0,
			filled: 0,
			unknown: 0,
			unobserved: 0,
			conflict: 0,
		},
		confirmedTrades: 0,
		conflicts: 0,
		coverageRates: {
			comparatorEvaluationRate: null,
			comparatorVsExpectedRate: null,
			executorCoverageOfCrosses: null,
			fillConfirmationRateOfOrders: null,
		},
	};
}

function incrementReasonCounter(target, reason) {
	const key = reason || 'unspecified';
	target[key] = (target[key] || 0) + 1;
}

function createEmptySimulatedHorizonSummary(horizon) {
	return {
		horizon,
		availableCount: 0,
		unavailableCount: 0,
		unobservedCount: 0,
		conflictCount: 0,
		costAssumptionsMissingCount: 0,
		meanNetReturnPct: null,
		medianNetReturnPct: null,
		_returns: [],
	};
}

function finalizeSimulatedHorizonSummary(bucket) {
	const returns = bucket._returns;
	const mean = returns.length > 0
		? roundNumber(returns.reduce((acc, v) => acc + v, 0) / returns.length, 6)
		: null;
	const median = returns.length > 0 ? roundNumber(computeMedian(returns), 6) : null;
	return {
		horizon: bucket.horizon,
		availableCount: bucket.availableCount,
		unavailableCount: bucket.unavailableCount,
		unobservedCount: bucket.unobservedCount,
		conflictCount: bucket.conflictCount,
		costAssumptionsMissingCount: bucket.costAssumptionsMissingCount,
		meanNetReturnPct: mean,
		medianNetReturnPct: median,
	};
}

function createRowEntry(event) {
	return {
		key: event.key,
		symbol: event.symbol,
		interval: event.interval,
		closeTime: event.closeTime,
		observations: {
			comparator: null,
			executor: null,
			order: null,
			simulatedOutcomes: {
				'4h': null,
				'24h': null,
			},
		},
		_slots: {},
		_conflicts: [],
	};
}

function attachSlotObservation(entry, slotKey, event, conflictMode, allConflicts) {
	const sig = stableSignature(event.payload);
	const existing = entry._slots[slotKey];

	if (!existing) {
		entry._slots[slotKey] = {
			signature: sig,
			events: [event],
			conflicting: false,
		};
		return { deduplicated: false, conflicted: false };
	}

	if (!existing.conflicting && existing.signature === sig) {
		return { deduplicated: true, conflicted: false };
	}

	// Avoid duplicating an identical event payload already recorded in a conflicting slot.
	const alreadyPresent = existing.events.some((ev) => stableSignature(ev.payload) === sig);
	if (!alreadyPresent) {
		existing.events.push(event);
	}
	existing.conflicting = true;

	const conflictRecord = {
		key: entry.key,
		symbol: entry.symbol,
		interval: entry.interval,
		closeTime: entry.closeTime,
		slot: slotKey,
		layer: event.layer,
		horizon: event.horizon || null,
		eventCount: existing.events.length,
		observations: existing.events.map((ev) => ({
			eventId: ev.eventId,
			observedAt: ev.observedAt,
			index: ev.index,
			...ev.payload,
		})),
	};

	if (conflictMode === 'reject') {
		throw new CoverageReportError(
			`Conflicting duplicate observation for ${entry.key} (${slotKey})`,
			'CONFLICTING_DUPLICATE',
			conflictRecord,
		);
	}

	// Replace existing conflict entry for the same slot so each slot appears once in conflicts.
	const existingIdx = entry._conflicts.findIndex((c) => c.slot === slotKey);
	if (existingIdx >= 0) entry._conflicts[existingIdx] = conflictRecord;
	else entry._conflicts.push(conflictRecord);

	const globalIdx = allConflicts.findIndex((c) => c.key === entry.key && c.slot === slotKey);
	if (globalIdx >= 0) allConflicts[globalIdx] = conflictRecord;
	else allConflicts.push(conflictRecord);

	return { deduplicated: false, conflicted: true };
}

function resolveSlotState(slot, fallback) {
	if (!slot) return fallback;
	if (slot.conflicting) return 'conflict';
	return slot.events[0].payload.state;
}

function buildRowOutput(entry) {
	const compSlot = entry._slots.comparator;
	const execSlot = entry._slots.executor;
	const orderSlot = entry._slots.order;

	const comparatorState = resolveSlotState(compSlot, 'unobserved');
	const executorState = resolveSlotState(execSlot, 'unobserved');
	const orderState = resolveSlotState(orderSlot, 'unobserved');

	const comparatorObs = compSlot
		? (compSlot.conflicting
			? { status: 'conflict', observations: compSlot.events.map((e) => ({ ...e.payload })) }
			: { ...compSlot.events[0].payload })
		: null;
	const executorObs = execSlot
		? (execSlot.conflicting
			? { status: 'conflict', observations: execSlot.events.map((e) => ({ ...e.payload })) }
			: { ...execSlot.events[0].payload })
		: null;
	const orderObs = orderSlot
		? (orderSlot.conflicting
			? { status: 'conflict', observations: orderSlot.events.map((e) => ({ ...e.payload })) }
			: { ...orderSlot.events[0].payload })
		: null;

	const simulatedOutcomes = {};
	for (const horizon of SIMULATED_HORIZONS) {
		const simSlot = entry._slots[`simulated_outcome:${horizon}`];
		if (!simSlot) {
			simulatedOutcomes[horizon] = {
				horizon,
				status: 'unavailable',
				available: false,
				netReturnPct: null,
				costAssumptions: null,
				reason: 'not_supplied',
			};
		} else if (simSlot.conflicting) {
			simulatedOutcomes[horizon] = {
				horizon,
				status: 'conflict',
				available: false,
				netReturnPct: null,
				observations: simSlot.events.map((e) => ({ ...e.payload })),
			};
		} else {
			const p = simSlot.events[0].payload;
			simulatedOutcomes[horizon] = {
				horizon,
				status: p.available ? 'available' : 'unavailable',
				available: p.available,
				netReturnPct: p.netReturnPct,
				entryPrice: p.entryPrice,
				exitPrice: p.exitPrice,
				costAssumptions: p.costAssumptions,
				reason: p.reason,
			};
		}
	}

	const tags = [];
	if (comparatorState === 'missing_data') tags.push('missing_data');
	else if (comparatorState === 'no_cross') tags.push('comparator:no_cross');
	else if (comparatorState === 'cross') tags.push('comparator:cross');
	else if (comparatorState === 'unknown') tags.push('comparator:unknown');
	else if (comparatorState === 'conflict') tags.push('comparator:conflict');
	else tags.push('comparator:unobserved');

	if (executorState === 'skipped') tags.push('executor:skipped');
	else if (executorState === 'blocked') tags.push('executor:blocked');
	else if (executorState === 'submitted') tags.push('executor:submitted');
	else if (executorState === 'unknown') tags.push('executor:unknown');
	else if (executorState === 'conflict') tags.push('executor:conflict');
	else tags.push('executor:unobserved');

	if (orderState === 'submitted_unfilled') tags.push('order:submitted_unfilled');
	else if (orderState === 'partial_fill') tags.push('order:partial_fill');
	else if (orderState === 'filled') tags.push('order:filled');
	else if (orderState === 'unknown') tags.push('order:unknown');
	else if (orderState === 'conflict') tags.push('order:conflict');
	else tags.push('order:unobserved');

	if (entry._conflicts.length > 0) tags.push('has_conflict');

	const confirmedTrade = orderState === 'filled' || orderState === 'partial_fill';

	return {
		key: entry.key,
		symbol: entry.symbol,
		interval: entry.interval,
		closeTime: entry.closeTime,
		observations: {
			comparator: comparatorObs,
			executor: executorObs,
			order: orderObs,
			simulatedOutcomes,
		},
		coverage: {
			comparatorState,
			executorState,
			orderState,
			confirmedTrade,
			retryEligibility: 'unknown',
			hasConflict: entry._conflicts.length > 0,
			tags,
		},
		conflicts: entry._conflicts,
	};
}

/**
 * Build a bounded, read-only UT Bot coverage vs Spot Demo fills report.
 *
 * @param {object} input
 * @param {Array<object>} input.events - Normalized Demo observation events.
 * @param {object} [input.expectedCandlesByInterval] - Optional expected denominators per interval.
 * @param {object} [input.costAssumptions] - Optional default simulation cost assumptions metadata.
 * @param {object} [options]
 * @param {'report'|'reject'} [options.conflictMode='report']
 * @param {number} [options.maxEvents=10000]
 * @param {number} [options.maxKeys=50000]
 * @param {Array<string>} [options.intervals=['1h','4h']]
 * @returns {object}
 */
function buildUtBotCoverageReport(input = {}, options = {}) {
	const events = Array.isArray(input) ? input : input.events;
	if (!Array.isArray(events)) {
		throw new CoverageReportError('Input events must be an array', 'INVALID_INPUT');
	}

	const maxEvents = Number.isInteger(options.maxEvents) && options.maxEvents > 0
		? Math.min(options.maxEvents, HARD_MAX_EVENTS)
		: DEFAULT_MAX_EVENTS;
	if (events.length > maxEvents) {
		throw new CoverageReportError(
			`Event count ${events.length} exceeds maxEvents limit (${maxEvents})`,
			'INPUT_LIMIT_EXCEEDED',
			{ eventCount: events.length, maxEvents },
		);
	}

	const maxKeys = Number.isInteger(options.maxKeys) && options.maxKeys > 0
		? options.maxKeys
		: DEFAULT_MAX_KEYS;

	const conflictMode = options.conflictMode === 'reject' ? 'reject' : 'report';
	const intervals = Array.isArray(options.intervals) && options.intervals.length > 0
		? options.intervals.map((i) => String(i).toLowerCase()).filter((i) => SUPPORTED_INTERVALS.includes(i))
		: [...SUPPORTED_INTERVALS];
	if (intervals.length === 0) {
		throw new CoverageReportError('No supported intervals configured (expected 1h and/or 4h)', 'INVALID_OPTIONS');
	}
	const allowedIntervals = new Set(intervals);

	const expectedCandlesByInterval = (!Array.isArray(input) && input.expectedCandlesByInterval && typeof input.expectedCandlesByInterval === 'object')
		? input.expectedCandlesByInterval
		: {};
	const reportCostAssumptions = (!Array.isArray(input) && input.costAssumptions)
		? normalizeCostAssumptions(input.costAssumptions)
		: null;

	const invalidEvents = [];
	const allConflicts = [];
	const rowsMap = new Map();
	let deduplicatedExactCount = 0;
	let validEventCount = 0;

	for (let i = 0; i < events.length; i += 1) {
		const normalized = normalizeEvent(events[i], i, allowedIntervals);
		if (!normalized.ok) {
			invalidEvents.push(normalized);
			continue;
		}
		validEventCount += 1;
		const ev = normalized.event;
		let entry = rowsMap.get(ev.key);
		if (!entry) {
			if (rowsMap.size >= maxKeys) {
				throw new CoverageReportError(
					`Unique candle key count exceeds maxKeys limit (${maxKeys})`,
					'KEY_LIMIT_EXCEEDED',
					{ maxKeys },
				);
			}
			entry = createRowEntry(ev);
			rowsMap.set(ev.key, entry);
		}
		const slotKey = ev.layer === 'simulated_outcome' ? `simulated_outcome:${ev.horizon}` : ev.layer;
		const result = attachSlotObservation(entry, slotKey, ev, conflictMode, allConflicts);
		if (result.deduplicated) deduplicatedExactCount += 1;
	}

	const rows = [...rowsMap.values()]
		.sort((a, b) => a.key.localeCompare(b.key))
		.map(buildRowOutput);

	const byInterval = {};
	const simByInterval = {};
	for (const interval of intervals) {
		byInterval[interval] = createEmptyIntervalSummary(interval, expectedCandlesByInterval[interval]);
		simByInterval[interval] = {
			'4h': createEmptySimulatedHorizonSummary('4h'),
			'24h': createEmptySimulatedHorizonSummary('24h'),
		};
	}

	const actualFillDetails = [];
	let totalConfirmedFills = 0;
	let totalPartialFills = 0;
	let totalSubmittedUnfilled = 0;

	for (const row of rows) {
		const intervalBucket = byInterval[row.interval];
		intervalBucket.denominators.totalCandles += 1;

		const { comparatorState, executorState, orderState, hasConflict } = row.coverage;
		if (hasConflict) intervalBucket.conflicts += 1;

		// Comparator tallies
		if (comparatorState === 'missing_data') {
			intervalBucket.comparator.missingData += 1;
			incrementReasonCounter(intervalBucket.comparator.missingDataReasons, row.observations.comparator?.reason);
		} else if (comparatorState === 'no_cross') {
			intervalBucket.comparator.noCross += 1;
			intervalBucket.denominators.comparatorEvaluated += 1;
		} else if (comparatorState === 'cross') {
			intervalBucket.comparator.cross += 1;
			intervalBucket.denominators.comparatorEvaluated += 1;
			intervalBucket.denominators.comparatorCrosses += 1;
			if (row.observations.comparator?.direction === 'long') intervalBucket.comparator.crossLong += 1;
			else if (row.observations.comparator?.direction === 'short') intervalBucket.comparator.crossShort += 1;
		} else if (comparatorState === 'unknown') {
			intervalBucket.comparator.unknown += 1;
		} else if (comparatorState === 'conflict') {
			intervalBucket.comparator.conflict += 1;
		} else {
			intervalBucket.comparator.unobserved += 1;
		}

		// Executor tallies
		if (executorState === 'skipped') {
			intervalBucket.executor.skipped += 1;
			incrementReasonCounter(intervalBucket.executor.skipOrBlockReasons, row.observations.executor?.reason);
		} else if (executorState === 'blocked') {
			intervalBucket.executor.blocked += 1;
			incrementReasonCounter(intervalBucket.executor.skipOrBlockReasons, row.observations.executor?.reason);
		} else if (executorState === 'submitted') {
			intervalBucket.executor.submitted += 1;
			intervalBucket.denominators.executorSubmitted += 1;
		} else if (executorState === 'unknown') {
			intervalBucket.executor.unknown += 1;
		} else if (executorState === 'conflict') {
			intervalBucket.executor.conflict += 1;
		} else {
			intervalBucket.executor.unobserved += 1;
		}

		// Order / actual fill tallies
		if (orderState === 'submitted_unfilled') {
			intervalBucket.order.submittedUnfilled += 1;
			intervalBucket.denominators.ordersWithSubmitOrFillState += 1;
			totalSubmittedUnfilled += 1;
		} else if (orderState === 'partial_fill') {
			intervalBucket.order.partialFill += 1;
			intervalBucket.denominators.ordersWithSubmitOrFillState += 1;
			intervalBucket.confirmedTrades += 1;
			totalPartialFills += 1;
			actualFillDetails.push({
				key: row.key,
				symbol: row.symbol,
				interval: row.interval,
				closeTime: row.closeTime,
				state: 'partial_fill',
				filledQty: row.observations.order?.filledQty || null,
				avgPrice: row.observations.order?.avgPrice || null,
				commissionQuote: row.observations.order?.commissionQuote ?? null,
				tradeIds: row.observations.order?.tradeIds || [],
			});
		} else if (orderState === 'filled') {
			intervalBucket.order.filled += 1;
			intervalBucket.denominators.ordersWithSubmitOrFillState += 1;
			intervalBucket.confirmedTrades += 1;
			totalConfirmedFills += 1;
			actualFillDetails.push({
				key: row.key,
				symbol: row.symbol,
				interval: row.interval,
				closeTime: row.closeTime,
				state: 'filled',
				filledQty: row.observations.order?.filledQty || null,
				avgPrice: row.observations.order?.avgPrice || null,
				commissionQuote: row.observations.order?.commissionQuote ?? null,
				tradeIds: row.observations.order?.tradeIds || [],
			});
		} else if (orderState === 'unknown') {
			intervalBucket.order.unknown += 1;
		} else if (orderState === 'conflict') {
			intervalBucket.order.conflict += 1;
		} else {
			intervalBucket.order.unobserved += 1;
		}

		// Simulated outcomes (kept strictly separate from actual fills)
		for (const horizon of SIMULATED_HORIZONS) {
			const sim = row.observations.simulatedOutcomes[horizon];
			const simBucket = simByInterval[row.interval][horizon];
			if (sim.status === 'conflict') {
				simBucket.conflictCount += 1;
			} else if (sim.status === 'available') {
				simBucket.availableCount += 1;
				simBucket._returns.push(sim.netReturnPct);
				if (!sim.costAssumptions && !reportCostAssumptions) {
					simBucket.costAssumptionsMissingCount += 1;
				}
			} else if (sim.reason === 'not_supplied') {
				simBucket.unobservedCount += 1;
			} else {
				simBucket.unavailableCount += 1;
			}
		}
	}

	// Finalize per-interval rates
	for (const interval of intervals) {
		const bucket = byInterval[interval];
		const crossRowsWithKnownExecutor = rows.filter(
			(r) => r.interval === interval
				&& r.coverage.comparatorState === 'cross'
				&& (r.coverage.executorState === 'skipped' || r.coverage.executorState === 'blocked' || r.coverage.executorState === 'submitted'),
		).length;

		bucket.coverageRates = {
			comparatorEvaluationRate: roundNumber(ratio(bucket.denominators.comparatorEvaluated, bucket.denominators.totalCandles), 6),
			comparatorVsExpectedRate: bucket.denominators.expectedCandles !== null
				? roundNumber(ratio(bucket.denominators.comparatorEvaluated, bucket.denominators.expectedCandles), 6)
				: null,
			executorCoverageOfCrosses: roundNumber(ratio(crossRowsWithKnownExecutor, bucket.denominators.comparatorCrosses), 6),
			fillConfirmationRateOfOrders: roundNumber(ratio(bucket.confirmedTrades, bucket.denominators.ordersWithSubmitOrFillState), 6),
		};
	}

	const finalizedSimByInterval = {};
	for (const interval of intervals) {
		finalizedSimByInterval[interval] = {};
		for (const horizon of SIMULATED_HORIZONS) {
			finalizedSimByInterval[interval][horizon] = finalizeSimulatedHorizonSummary(simByInterval[interval][horizon]);
		}
	}

	return {
		schemaVersion: REPORT_SCHEMA_VERSION,
		mode: 'offline_read_only',
		conflictMode,
		inputStats: {
			receivedEvents: events.length,
			validEvents: validEventCount,
			invalidEvents: invalidEvents.length,
			deduplicatedExactEvents: deduplicatedExactCount,
			uniqueCandles: rows.length,
			conflictCount: allConflicts.length,
		},
		byInterval,
		actualFills: {
			kind: 'actual_spot_demo_fills',
			isSimulated: false,
			submittedUnfilledCount: totalSubmittedUnfilled,
			partialFillCount: totalPartialFills,
			filledCount: totalConfirmedFills,
			confirmedTradeCount: totalConfirmedFills + totalPartialFills,
			fills: actualFillDetails,
		},
		simulatedOutcomes: {
			kind: 'simulated_next_open_outcomes',
			isRealPnL: false,
			optimizationPerformed: false,
			disclaimer: SIMULATION_DISCLAIMER,
			defaultCostAssumptions: reportCostAssumptions,
			horizons: [...SIMULATED_HORIZONS],
			byInterval: finalizedSimByInterval,
		},
		conflicts: allConflicts,
		invalidEvents,
		rows,
	};
}

function formatPct(value) {
	if (value === null || !Number.isFinite(value)) return 'n/a';
	return `${(value * 100).toFixed(2)}%`;
}

function formatCoverageReportMarkdown(report) {
	const lines = [
		'# UT Bot Coverage vs Spot Demo Fills Report (Offline, Read-Only)',
		'',
		`- Schema: ${report.schemaVersion}`,
		`- Mode: ${report.mode} (conflictMode=${report.conflictMode})`,
		`- Events: ${report.inputStats.validEvents} valid / ${report.inputStats.receivedEvents} received (${report.inputStats.invalidEvents} invalid, ${report.inputStats.deduplicatedExactEvents} exact dupes, ${report.inputStats.conflictCount} conflicts)`,
		`- Unique candle keys: ${report.inputStats.uniqueCandles}`,
		'',
		'## Coverage by Interval',
		'',
	];

	for (const interval of Object.keys(report.byInterval)) {
		const b = report.byInterval[interval];
		lines.push(`### ${interval}`);
		lines.push(`- Denominators: totalCandles=${b.denominators.totalCandles}, expectedCandles=${b.denominators.expectedCandles ?? 'n/a'}, comparatorEvaluated=${b.denominators.comparatorEvaluated}, comparatorCrosses=${b.denominators.comparatorCrosses}, orders=${b.denominators.ordersWithSubmitOrFillState}`);
		lines.push(`- Comparator: missing_data=${b.comparator.missingData}, no_cross=${b.comparator.noCross}, cross=${b.comparator.cross} (long=${b.comparator.crossLong}, short=${b.comparator.crossShort}), unknown=${b.comparator.unknown}, unobserved=${b.comparator.unobserved}, conflict=${b.comparator.conflict}`);
		lines.push(`- Executor: skipped=${b.executor.skipped}, blocked=${b.executor.blocked}, submitted=${b.executor.submitted}, unknown=${b.executor.unknown}, unobserved=${b.executor.unobserved}, conflict=${b.executor.conflict}`);
		lines.push(`- Order/Fill: submitted_unfilled=${b.order.submittedUnfilled}, partial_fill=${b.order.partialFill}, filled=${b.order.filled}, unknown=${b.order.unknown}, unobserved=${b.order.unobserved}, conflict=${b.order.conflict}`);
		lines.push(`- Rates: comparatorEval=${formatPct(b.coverageRates.comparatorEvaluationRate)}, vsExpected=${formatPct(b.coverageRates.comparatorVsExpectedRate)}, execOfCrosses=${formatPct(b.coverageRates.executorCoverageOfCrosses)}, fillOfOrders=${formatPct(b.coverageRates.fillConfirmationRateOfOrders)}`);
		lines.push('');
	}

	lines.push('## Actual Spot Demo Fills (NOT Simulated)');
	lines.push(`- Confirmed fills: ${report.actualFills.filledCount} full, ${report.actualFills.partialFillCount} partial (${report.actualFills.confirmedTradeCount} total)`);
	lines.push(`- Submitted / unfilled: ${report.actualFills.submittedUnfilledCount}`);
	lines.push('');

	lines.push('## Simulated Next-Open Outcomes (Separate — NOT Real P&L)');
	lines.push(`> ${report.simulatedOutcomes.disclaimer}`);
	lines.push('');
	for (const interval of Object.keys(report.simulatedOutcomes.byInterval)) {
		for (const horizon of report.simulatedOutcomes.horizons) {
			const h = report.simulatedOutcomes.byInterval[interval][horizon];
			lines.push(`- ${interval} +${horizon}: available=${h.availableCount}, unavailable=${h.unavailableCount}, unobserved=${h.unobservedCount}, conflict=${h.conflictCount}, costMissing=${h.costAssumptionsMissingCount}, meanNet=${h.meanNetReturnPct ?? 'n/a'}, medianNet=${h.medianNetReturnPct ?? 'n/a'}`);
		}
	}

	return lines.join('\n');
}

module.exports = {
	REPORT_SCHEMA_VERSION,
	SUPPORTED_INTERVALS,
	SIMULATED_HORIZONS,
	EVENT_LAYERS,
	DEFAULT_MAX_EVENTS,
	HARD_MAX_EVENTS,
	DEFAULT_MAX_KEYS,
	CoverageReportError,
	normalizeUtcCloseTime,
	buildUtBotCoverageReport,
	formatCoverageReportMarkdown,
};
