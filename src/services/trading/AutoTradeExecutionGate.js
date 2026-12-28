'use strict';

/**
 * Issue #1601 — automated Spot execution gate.
 *
 * A fail-closed, side-effect-free policy gate that decides whether a *verified
 * signal occurrence* may authorize an automated Binance Spot submission. It is
 * deliberately separate from the order router: this module performs no I/O,
 * places no orders, writes no reservations, mutates no cooldowns / pause state,
 * and never redelivers an alert.
 *
 * Design invariants:
 *  - Default OFF (`ENABLE_AUTO_TRADE_POLICY_GATE`). When off, the existing
 *    auto-trade path is byte-for-byte unchanged.
 *  - Simulation never authorizes and records no status; it returns
 *    would-submit / blocked / unknown with sanitized evidence only.
 *  - Execution authority comes only from a verified occurrence (trusted
 *    original provenance + explicit ingest opt-in), never from text, assistant
 *    output, ranking, replay, test or shadow data.
 *  - Missing required evidence yields `unknown` (never `would-submit`).
 *  - Every emitted value is from a closed enum or an allow-listed scalar, so
 *    provider text, chat ids, symbols from free text and credentials cannot
 *    leak into `/api/status` or webhook responses.
 */

const VERDICTS = ['would-submit', 'blocked', 'unknown'];
const REASONS = [
	'ELIGIBLE',
	'MISSING_SIGNAL_ID',
	'INVALID_SIGNAL_ID',
	'SIGNAL_ID_MISMATCH',
	'SIGNAL_NOT_VERIFIED',
	'UNTRUSTED_PROVENANCE',
	'REPLAY_NOT_ALLOWED',
	'TEST_NOT_ALLOWED',
	'SHADOW_NOT_ALLOWED',
	'NO_EXECUTION_OPT_IN',
	'INPUTS_CHANGED',
	'POLICY_NOT_CONFIGURED',
	'POLICY_VERSION_UNSUPPORTED',
	'SOURCE_NOT_ALLOWED',
	'STRATEGY_NOT_ALLOWED',
	'SYMBOL_NOT_ALLOWED',
	'SIDE_NOT_ALLOWED',
	'NOTIONAL_EXCEEDS_CAP',
	'STALE_EVIDENCE',
	'QUOTE_DRIFT_EXCEEDED',
	'SELL_INVENTORY_REQUIRED',
	'SELL_EXCEEDS_INVENTORY',
	'SHORTS_NOT_ALLOWED',
	'SENTIMENT_REJECTED',
	'PAUSED',
	'SUPERSEDED',
	'OUTCOME_SUPPRESSED',
	'ENVIRONMENT_MISMATCH',
	'PORTFOLIO_LIMIT_EXCEEDED',
	'PROTECTION_REQUIRED',
	'FILTER_REJECTED',
	'MISSING_REQUIRED_EVIDENCE',
	'INTERNAL_ERROR',
];
const LIFECYCLE_STATES = [
	'blocked', 'reserved', 'submitted', 'partially_filled', 'filled', 'rejected', 'indeterminate',
];
const STATUS_LIMIT = 500;
const TRUSTED_PROVENANCE = new Set(['original-webhook']);
const SIGNAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_EXPECTED_ENVIRONMENT = 'testnet';
const DEFAULT_POLICY_VERSION = 'v1';

// Checks that cannot be proven inside this pure gate and must be re-validated
// immediately before submission by the order router / execution layer.
const DEFERRED_CHECKS = Object.freeze([
	'pause',
	'environment',
	'quote-drift',
	'outcome-suppression',
	'exchange-filters',
	'portfolio-limits',
	'protection-requirements',
	'reconciliation',
]);

const decisions = new Map();
const statuses = new Map();
// Server-side verified-occurrence registry, keyed by signal ID. Entries are
// written only by trusted server code (router ingest/dispatch) via
// recordVerifiedOccurrence(); HTTP caller payloads are never copied here.
const verifiedOccurrences = new Map();

function readBool(name) {
	const raw = process.env[name];
	if (typeof raw !== 'string') return false;
	return raw.trim().toLowerCase() === 'true';
}

function isGateEnabled() {
	return readBool('ENABLE_AUTO_TRADE_POLICY_GATE');
}

function defaultPolicy() {
	return {
		version: DEFAULT_POLICY_VERSION,
		sources: [],
		strategies: [],
		symbols: [],
		sides: [],
		maxNotional: 0,
		maxAgeMs: 0,
		maxPriceDriftPct: 0,
		environment: DEFAULT_EXPECTED_ENVIRONMENT,
	};
}

function boundedString(value, max = 128) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	return trimmed.slice(0, max);
}

const SAFE_SYMBOL_PATTERN = /^[A-Z0-9._:-]{1,32}$/;

function sanitizeSymbol(value) {
	const raw = boundedString(value, 32);
	if (!raw) return null;
	const upper = raw.toUpperCase();
	return SAFE_SYMBOL_PATTERN.test(upper) ? upper : null;
}

function sanitizeSide(value) {
	const raw = boundedString(value, 8);
	if (!raw) return null;
	const upper = raw.toUpperCase();
	return upper === 'BUY' || upper === 'SELL' ? upper : null;
}

function positiveNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
	if (typeof value === 'string' && value.trim() !== '') {
		const parsed = Number(value.trim());
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return null;
}

function stringList(value) {
	if (!Array.isArray(value)) return [];
	return value.filter((item) => typeof item === 'string' && item.trim())
		.map((item) => item.trim().slice(0, 64));
}

/**
 * Operator preauthorization. Execution controls are environment-only and never
 * published through Remote Config. Malformed or unparsable config fails closed
 * to a deny-all policy instead of silently widening authority.
 */
function getConfiguredPolicy() {
	const base = defaultPolicy();
	const raw = process.env.AUTO_TRADE_POLICY_JSON;
	if (typeof raw !== 'string' || raw.trim() === '') return base;
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		console.warn('[AutoTradeExecutionGate] invalid policy JSON; failing closed to deny-all');
		return base;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
	const version = boundedString(parsed.version, 64);
	const maxNotional = positiveNumber(parsed.maxNotional);
	const maxAgeMs = positiveNumber(parsed.maxAgeMs);
	const maxPriceDriftPct = positiveNumber(parsed.maxPriceDriftPct);
	return {
		version: version || base.version,
		sources: stringList(parsed.sources),
		strategies: stringList(parsed.strategies),
		symbols: stringList(parsed.symbols).map((s) => s.toUpperCase()),
		sides: stringList(parsed.sides).map((s) => s.toUpperCase()),
		maxNotional: maxNotional === null ? base.maxNotional : maxNotional,
		maxAgeMs: maxAgeMs === null ? base.maxAgeMs : maxAgeMs,
		maxPriceDriftPct: maxPriceDriftPct === null ? base.maxPriceDriftPct : maxPriceDriftPct,
		environment: boundedString(parsed.environment, 32) || base.environment,
	};
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function blocked(reason, checks, signalId, extra = {}) {
	return {
		verdict: 'blocked',
		reason,
		signalId,
		policyVersion: extra.policyVersion || null,
		evidenceTime: extra.evidenceTime || null,
		sizingBasis: extra.sizingBasis || null,
		deferredChecks: [...DEFERRED_CHECKS],
		checks,
	};
}

function unknown(reason, checks, signalId, extra = {}) {
	return {
		verdict: 'unknown',
		reason,
		signalId,
		policyVersion: extra.policyVersion || null,
		evidenceTime: extra.evidenceTime || null,
		sizingBasis: extra.sizingBasis || null,
		deferredChecks: [...DEFERRED_CHECKS],
		checks,
	};
}

function intersect(list, candidate) {
	if (!Array.isArray(list) || typeof candidate !== 'string') return false;
	return list.some((entry) => typeof entry === 'string' && entry.toLowerCase() === candidate.toLowerCase());
}

/**
 * Pure evaluator. Never throws. Returns a sanitized decision object whose
 * values are drawn only from closed enums and allow-listed scalars.
 */
function evaluateExecutionGate({ occurrence, policy, context, nowMs } = {}) {
	try {
		const checks = {};
		if (!isPlainObject(occurrence)) return blocked('MISSING_SIGNAL_ID', checks, null);

		const signalId = boundedString(occurrence.signalId, 128);
		if (!signalId) return blocked('MISSING_SIGNAL_ID', checks, null);
		checks.signalId = 'pass';
		if (!SIGNAL_ID_PATTERN.test(signalId)) return blocked('INVALID_SIGNAL_ID', checks, signalId);

		// The authorized occurrence must be the same identity the durable
		// reservation and Binance idempotency key are bound to. A mismatch
		// would split one authorization across two per-occurrence claims.
		const expectedSignalId = isPlainObject(context) ? boundedString(context.expectedSignalId, 128) : null;
		if (expectedSignalId && expectedSignalId !== signalId) {
			return blocked('SIGNAL_ID_MISMATCH', checks, signalId);
		}
		if (expectedSignalId) checks.signalIdBinding = 'pass';

		if (occurrence.verified !== true) return blocked('SIGNAL_NOT_VERIFIED', checks, signalId);
		checks.verified = 'pass';

		const provenance = boundedString(occurrence.provenance, 32);
		const provenanceLower = provenance ? provenance.toLowerCase() : '';
		if (provenanceLower === 'replay' || occurrence.replay === true) {
			return blocked('REPLAY_NOT_ALLOWED', checks, signalId);
		}
		if (provenanceLower === 'test' || occurrence.test === true) {
			return blocked('TEST_NOT_ALLOWED', checks, signalId);
		}
		if (provenanceLower === 'shadow' || occurrence.shadow === true) {
			return blocked('SHADOW_NOT_ALLOWED', checks, signalId);
		}
		if (!provenance || !TRUSTED_PROVENANCE.has(provenanceLower)) {
			return blocked('UNTRUSTED_PROVENANCE', checks, signalId);
		}
		if (occurrence.assistantDerived === true || provenanceLower === 'assistant') {
			return blocked('UNTRUSTED_PROVENANCE', checks, signalId);
		}
		checks.provenance = 'pass';

		if (occurrence.executionOptIn !== true) {
			return blocked('NO_EXECUTION_OPT_IN', checks, signalId);
		}
		checks.executionOptIn = 'pass';

		if (!isPlainObject(policy)) return blocked('POLICY_NOT_CONFIGURED', checks, signalId);
		const policyVersion = boundedString(policy.version, 64) || DEFAULT_POLICY_VERSION;
		const evidenceTimeMs = Date.parse(occurrence.observedAt);
		const evidenceTime = Number.isFinite(evidenceTimeMs)
			? new Date(evidenceTimeMs).toISOString()
			: null;

		const expectedFingerprint = isPlainObject(context) ? boundedString(context.expectedFingerprint, 256) : null;
		const occurrenceFingerprint = boundedString(occurrence.fingerprint, 256);
		if (!expectedFingerprint || !occurrenceFingerprint) {
			return unknown('MISSING_REQUIRED_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		if (expectedFingerprint !== occurrenceFingerprint) {
			return blocked('INPUTS_CHANGED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.fingerprint = 'pass';

		const source = boundedString(occurrence.source, 64);
		if (!source || !intersect(policy.sources, source)) {
			return blocked('SOURCE_NOT_ALLOWED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.source = 'pass';

		const strategy = boundedString(occurrence.strategy, 64);
		if (!strategy || !intersect(policy.strategies, strategy)) {
			return blocked('STRATEGY_NOT_ALLOWED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.strategy = 'pass';

		const symbol = boundedString(occurrence.symbol, 32);
		if (!symbol || !intersect(policy.symbols, symbol)) {
			return blocked('SYMBOL_NOT_ALLOWED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.policySymbol = 'pass';

		const side = boundedString(occurrence.side, 8);
		if (!side || !intersect(policy.sides, side)) {
			return blocked('SIDE_NOT_ALLOWED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.policySide = 'pass';

		const notional = positiveNumber(occurrence.quoteNotional);
		const policyCap = positiveNumber(policy.maxNotional);
		if (notional === null || policyCap === null || notional > policyCap) {
			return blocked('NOTIONAL_EXCEEDS_CAP', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.notional = 'pass';

		const maxAgeMs = positiveNumber(policy.maxAgeMs);
		if (!Number.isFinite(evidenceTimeMs) || maxAgeMs === null) {
			return unknown('MISSING_REQUIRED_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		const evaluationTime = Number.isFinite(nowMs) ? nowMs : Date.now();
		const ageMs = evaluationTime - evidenceTimeMs;
		if (ageMs < 0 || ageMs > maxAgeMs) {
			return blocked('STALE_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.freshness = 'pass';

		const maxDriftPct = positiveNumber(policy.maxPriceDriftPct);
		const ctx = isPlainObject(context) ? context : {};
		const currentPrice = positiveNumber(ctx.currentPrice);
		const evidencePrice = positiveNumber(occurrence.evidencePrice);
		if (maxDriftPct === null || currentPrice === null || evidencePrice === null) {
			return unknown('MISSING_REQUIRED_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		const driftPct = (Math.abs(currentPrice - evidencePrice) / evidencePrice) * 100;
		if (driftPct > maxDriftPct) {
			return blocked('QUOTE_DRIFT_EXCEEDED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.quoteDrift = 'pass';

		// SELL is bounded by proven free inventory and never opens a short.
		if (side.toUpperCase() === 'SELL') {
			if (occurrence.short === true) {
				return blocked('SHORTS_NOT_ALLOWED', checks, signalId, { policyVersion, evidenceTime });
			}
			const inventory = positiveNumber(occurrence.authorizedFreeInventory);
			if (inventory === null) {
				return blocked('SELL_INVENTORY_REQUIRED', checks, signalId, { policyVersion, evidenceTime });
			}
			if (notional > inventory) {
				return blocked('SELL_EXCEEDS_INVENTORY', checks, signalId, { policyVersion, evidenceTime });
			}
			checks.inventory = 'pass';
		}

		const sentiment = typeof ctx.sentiment === 'number' && Number.isFinite(ctx.sentiment)
			? ctx.sentiment
			: null;
		if (sentiment === null) {
			return unknown('MISSING_REQUIRED_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		if (Math.abs(sentiment) < 0.3
			|| (side.toUpperCase() === 'BUY' && sentiment <= 0)
			|| (side.toUpperCase() === 'SELL' && sentiment >= 0)) {
			return blocked('SENTIMENT_REJECTED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.sentiment = 'pass';

		// Revalidation immediately before submission. The kill-switch is read
		// by the router at dispatch time and is required evidence: missing or
		// unreadable fails closed to unknown. Supersession, outcome suppression,
		// portfolio limits, protection and exchange filters are enforced by the
		// execution layer immediately before submission (repeat-suppression
		// reservation, portfolio guard, protective-exit derivation, and the
		// order service's own filter validation); when a caller supplies a
		// boolean verdict for any of them it is enforced here, and when absent
		// the check is honestly reported as deferred rather than passed.
		if (typeof ctx.paused !== 'boolean') {
			return unknown('MISSING_REQUIRED_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		if (ctx.paused !== false) {
			return blocked('PAUSED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.paused = 'pass';
		const deferredBooleanGates = [
			['superseded', false, 'SUPERSEDED'],
			['outcomeSuppressed', false, 'OUTCOME_SUPPRESSED'],
			['portfolioWithinLimit', true, 'PORTFOLIO_LIMIT_EXCEEDED'],
			['protectionSatisfied', true, 'PROTECTION_REQUIRED'],
			['filtersPass', true, 'FILTER_REJECTED'],
		];
		for (const [field, required, reason] of deferredBooleanGates) {
			if (typeof ctx[field] !== 'boolean') {
				checks[field] = 'deferred';
				continue;
			}
			if (ctx[field] !== required) {
				return blocked(reason, checks, signalId, { policyVersion, evidenceTime });
			}
			checks[field] = 'pass';
		}

		// The operator policy environment is an independent constraint. The
		// actual environment is never allowed to redefine it: a testnet-scoped
		// policy must reject a live submission, not compare live with itself.
		const expectedEnvironment = boundedString(policy.environment, 32)
			|| boundedString(ctx.expectedEnvironment, 32)
			|| DEFAULT_EXPECTED_ENVIRONMENT;
		const actualEnvironment = boundedString(ctx.environment, 32);
		if (!actualEnvironment) {
			return unknown('MISSING_REQUIRED_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		if (actualEnvironment.toLowerCase() !== expectedEnvironment.toLowerCase()) {
			return blocked('ENVIRONMENT_MISMATCH', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.environment = 'pass';

		const allowedSymbols = Array.isArray(ctx.allowedSymbols) ? ctx.allowedSymbols : null;
		if (!allowedSymbols) {
			return unknown('MISSING_REQUIRED_EVIDENCE', checks, signalId, { policyVersion, evidenceTime });
		}
		if (!intersect(allowedSymbols, symbol)) {
			return blocked('SYMBOL_NOT_ALLOWED', checks, signalId, { policyVersion, evidenceTime });
		}
		checks.exchangeAllowlist = 'pass';

		const sizingBasis = {
			symbol,
			side,
			maxNotional: policyCap,
			plannedNotional: Math.min(notional, policyCap),
			basis: 'authorized-quote-notional',
			...(side.toUpperCase() === 'SELL' ? { authorizedFreeInventory: positiveNumber(occurrence.authorizedFreeInventory) } : {}),
		};
		checks.pause = 'deferred';
		checks['exchange-filters'] = 'deferred';
		checks.reconciliation = 'deferred';

		return {
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			signalId,
			policyVersion,
			evidenceTime,
			sizingBasis,
			deferredChecks: [...DEFERRED_CHECKS],
			checks,
		};
	} catch (error) {
		console.warn('[AutoTradeExecutionGate] evaluation failed (fail closed)', { message: error && error.message });
		return unknown('INTERNAL_ERROR', {}, null);
	}
}

function toPublicDecision(decision) {
	if (!isPlainObject(decision)) return null;
	return {
		verdict: VERDICTS.includes(decision.verdict) ? decision.verdict : 'unknown',
		reason: REASONS.includes(decision.reason) ? decision.reason : 'INTERNAL_ERROR',
		signalId: boundedString(decision.signalId, 128) || null,
		policyVersion: boundedString(decision.policyVersion, 64) || null,
		evidenceTime: boundedString(decision.evidenceTime, 40) || null,
		sizingBasis: decision.sizingBasis && isPlainObject(decision.sizingBasis) ? { ...decision.sizingBasis } : null,
		deferredChecks: Array.isArray(decision.deferredChecks) ? [...decision.deferredChecks] : [...DEFERRED_CHECKS],
	};
}

function toEvidenceSnapshot(decision, recordedAt) {
	if (!isPlainObject(decision)) return null;
	return {
		verdict: VERDICTS.includes(decision.verdict) ? decision.verdict : 'unknown',
		reason: REASONS.includes(decision.reason) ? decision.reason : 'INTERNAL_ERROR',
		policyVersion: boundedString(decision.policyVersion, 64) || null,
		evidenceTime: boundedString(decision.evidenceTime, 40) || null,
		recordedAt: boundedString(recordedAt, 40) || null,
	};
}

function recordDecision(signalId, decision, meta = {}) {
	const id = boundedString(signalId, 128);
	if (!id || !isPlainObject(decision)) return;
	const nowIso = new Date().toISOString();
	decisions.set(id, toPublicDecision(decision));
	prune(decisions);
	const state = decision.verdict === 'blocked'
		? 'blocked'
		: 'indeterminate';
	const statusEntry = buildStatus(id, decision, state, meta, {
		hasRecordedDecision: true,
		nowIso,
	});
	statuses.delete(id);
	statuses.set(id, statusEntry);
	prune(statuses);
}

// Lifecycle states backed by submission evidence. A later re-evaluation (for
// example an ordinary webhook retry that finds the existing reservation)
// must not downgrade these to indeterminate.
const PRESERVED_LIFECYCLE_STATES = new Set(['reserved', 'submitted', 'partially_filled', 'filled']);

function buildStatus(signalId, decision, state, meta = {}, { hasRecordedDecision = true, nowIso = new Date().toISOString() } = {}) {
	const safe = toPublicDecision(decision) || {};
	const previous = statuses.get(signalId);
	const preservedState = previous && PRESERVED_LIFECYCLE_STATES.has(previous.state)
		? previous.state
		: null;
	const authorization = previous && isPlainObject(previous.authorization)
		? toEvidenceSnapshot(previous.authorization, previous.authorization.recordedAt)
		: null;
	const latestEvaluation = hasRecordedDecision
		? toEvidenceSnapshot(safe, nowIso)
		: (previous && isPlainObject(previous.latestEvaluation)
			? toEvidenceSnapshot(previous.latestEvaluation, previous.latestEvaluation.recordedAt)
			: null);
	const symbol = sanitizeSymbol(meta?.symbol ?? decision?.symbol ?? safe.sizingBasis?.symbol ?? previous?.symbol);
	const side = sanitizeSide(meta?.side ?? decision?.side ?? safe.sizingBasis?.side ?? previous?.side);
	return {
		signalId,
		verdict: safe.verdict,
		reason: safe.reason,
		policyVersion: safe.policyVersion,
		evidenceTime: safe.evidenceTime,
		state: preservedState || (LIFECYCLE_STATES.includes(state) ? state : 'indeterminate'),
		symbol,
		side,
		recordedAt: previous && previous.recordedAt ? previous.recordedAt : nowIso,
		updatedAt: nowIso,
		authorization,
		latestEvaluation,
		...(previous && previous.details ? { details: { ...previous.details } } : {}),
	};
}

function recordLifecycle(signalId, state, details = {}) {
	const id = boundedString(signalId, 128);
	if (!id) return;
	const nowIso = new Date().toISOString();
	const safeState = LIFECYCLE_STATES.includes(state) ? state : 'indeterminate';
	const hasRecordedDecision = decisions.has(id);
	const decision = hasRecordedDecision
		? decisions.get(id)
		: { verdict: 'unknown', reason: 'MISSING_REQUIRED_EVIDENCE' };
	const current = statuses.get(id) || buildStatus(id, decision, safeState, {}, {
		hasRecordedDecision: false,
		nowIso,
	});
	const safeDetails = {};
	if (isPlainObject(details)) {
		for (const key of ['reservationId', 'orderId', 'reason', 'errorCategory']) {
			const value = boundedString(details[key], 128);
			if (value) safeDetails[key] = value;
		}
	}
	const existingAuthorization = isPlainObject(current.authorization)
		? toEvidenceSnapshot(current.authorization, current.authorization.recordedAt)
		: null;
	const explicitAuthDecision = isPlainObject(details) && isPlainObject(details.authorizationDecision)
		? details.authorizationDecision
		: null;
	const authorization = existingAuthorization || (
		PRESERVED_LIFECYCLE_STATES.has(safeState)
			? (explicitAuthDecision
				? toEvidenceSnapshot(explicitAuthDecision, nowIso)
				: (hasRecordedDecision ? toEvidenceSnapshot(decision, nowIso) : null))
			: null
	);
	const latestEvaluation = isPlainObject(current.latestEvaluation)
		? toEvidenceSnapshot(current.latestEvaluation, current.latestEvaluation.recordedAt)
		: null;
	statuses.delete(id);
	statuses.set(id, {
		...current,
		state: safeState,
		updatedAt: nowIso,
		authorization,
		latestEvaluation,
		...(Object.keys(safeDetails).length ? { details: safeDetails } : {}),
	});
	prune(statuses);
}

function prune(map) {
	while (map.size > STATUS_LIMIT) {
		const oldest = map.keys().next();
		if (oldest.done) break;
		map.delete(oldest.value);
	}
}

function cloneStatus(status) {
	if (!status) return null;
	return {
		...status,
		authorization: isPlainObject(status.authorization) ? { ...status.authorization } : null,
		latestEvaluation: isPlainObject(status.latestEvaluation) ? { ...status.latestEvaluation } : null,
		...(status.details ? { details: { ...status.details } } : {}),
	};
}

function getDecisionBySignalId(signalId) {
	const id = boundedString(signalId, 128);
	if (!id) return null;
	const decision = decisions.get(id);
	if (!decision) return null;
	const status = statuses.get(id);
	return {
		...decision,
		authorization: isPlainObject(status?.authorization) ? { ...status.authorization } : null,
		latestEvaluation: isPlainObject(status?.latestEvaluation) ? { ...status.latestEvaluation } : null,
	};
}

function getStatus(signalId) {
	const id = boundedString(signalId, 128);
	return id ? cloneStatus(statuses.get(id) || null) : null;
}

function getStatusSnapshot() {
	return [...statuses.values()].map((status) => cloneStatus(status));
}

function toSanitizedDecisionListItem(entry) {
	const safeDetails = {};
	if (isPlainObject(entry?.details)) {
		for (const key of ['reservationId', 'orderId', 'reason', 'errorCategory']) {
			const value = boundedString(entry.details[key], 128);
			if (value) safeDetails[key] = value;
		}
	}
	return {
		signalId: boundedString(entry?.signalId, 128) || null,
		verdict: VERDICTS.includes(entry?.verdict) ? entry.verdict : 'unknown',
		reason: REASONS.includes(entry?.reason) ? entry.reason : 'INTERNAL_ERROR',
		policyVersion: boundedString(entry?.policyVersion, 64) || null,
		evidenceTime: boundedString(entry?.evidenceTime, 40) || null,
		state: LIFECYCLE_STATES.includes(entry?.state) ? entry.state : 'indeterminate',
		symbol: sanitizeSymbol(entry?.symbol),
		side: sanitizeSide(entry?.side),
		recordedAt: boundedString(entry?.recordedAt, 40) || null,
		updatedAt: boundedString(entry?.updatedAt, 40) || null,
		authorization: toEvidenceSnapshot(entry?.authorization, entry?.authorization?.recordedAt),
		latestEvaluation: toEvidenceSnapshot(entry?.latestEvaluation, entry?.latestEvaluation?.recordedAt),
		...(Object.keys(safeDetails).length ? { details: safeDetails } : {}),
	};
}

function listDecisions({ symbol, decision, verdict, state, limit = 50 } = {}) {
	const snapshot = getStatusSnapshot();
	const totalTracked = snapshot.length;
	const hasSymbolFilter = symbol !== undefined && symbol !== null && String(symbol).trim() !== '';
	const targetSymbol = hasSymbolFilter ? sanitizeSymbol(symbol) : null;
	if (hasSymbolFilter && !targetSymbol) {
		return {
			decisions: [],
			totalTracked,
		};
	}
	const rawVerdict = decision !== undefined && decision !== null ? decision : verdict;
	const targetVerdict = typeof rawVerdict === 'string' && rawVerdict.trim()
		? rawVerdict.trim().toLowerCase()
		: null;
	const targetState = typeof state === 'string' && state.trim()
		? state.trim().toLowerCase()
		: null;
	const safeLimit = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 50));

	const filtered = snapshot
		.map((entry, idx) => ({ entry: toSanitizedDecisionListItem(entry), idx }))
		.filter(({ entry }) => {
			if (targetSymbol && entry.symbol !== targetSymbol) return false;
			if (targetVerdict && entry.verdict !== targetVerdict) return false;
			if (targetState && entry.state !== targetState) return false;
			return true;
		})
		.sort((a, b) => {
			const aTime = Date.parse(a.entry.updatedAt || a.entry.recordedAt || '') || 0;
			const bTime = Date.parse(b.entry.updatedAt || b.entry.recordedAt || '') || 0;
			if (bTime !== aTime) return bTime - aTime;
			return b.idx - a.idx;
		})
		.slice(0, safeLimit)
		.map(({ entry }) => entry);

	return {
		decisions: filtered,
		totalTracked,
	};
}

/** Simulation: side-effect free and never an approval. */
function simulateExecution(args = {}) {
	const decision = evaluateExecutionGate(args);
	return { ...decision, simulation: true, approved: false };
}

/** Authorization: evaluates and records scoped status. Still places no order. */
function authorizeExecution(args = {}) {
	const decision = evaluateExecutionGate(args);
	const occurrence = isPlainObject(args?.occurrence) ? args.occurrence : {};
	recordDecision(decision.signalId, decision, {
		symbol: occurrence.symbol,
		side: occurrence.side,
	});
	return { ...decision, simulation: false, approved: decision.verdict === 'would-submit' };
}

/**
 * Record a server-built verified occurrence. Trusted server code only: the
 * router builds occurrences from its own parsed/enriched intent, never from
 * caller assertions. Stored copies are sanitized to the known fields so a
 * stray caller-shaped object cannot smuggle extra authority in.
 */
function recordVerifiedOccurrence(occurrence) {
	if (!isPlainObject(occurrence)) return null;
	const signalId = boundedString(occurrence.signalId, 128);
	if (!signalId || !SIGNAL_ID_PATTERN.test(signalId)) return null;
	const sanitized = {
		signalId,
		verified: occurrence.verified === true,
		provenance: boundedString(occurrence.provenance, 32),
		executionOptIn: occurrence.executionOptIn === true,
		source: boundedString(occurrence.source, 64),
		strategy: boundedString(occurrence.strategy, 64),
		symbol: boundedString(occurrence.symbol, 32),
		side: boundedString(occurrence.side, 8),
		fingerprint: boundedString(occurrence.fingerprint, 512),
		observedAt: boundedString(occurrence.observedAt, 40),
		evidencePrice: positiveNumber(occurrence.evidencePrice),
		quoteNotional: positiveNumber(occurrence.quoteNotional),
	};
	if (typeof occurrence.short === 'boolean') sanitized.short = occurrence.short;
	const inventory = positiveNumber(occurrence.authorizedFreeInventory);
	if (inventory !== null) sanitized.authorizedFreeInventory = inventory;
	verifiedOccurrences.set(signalId, sanitized);
	prune(verifiedOccurrences);
	return sanitized;
}

function getVerifiedOccurrence(signalId) {
	const id = boundedString(signalId, 128);
	return id ? (verifiedOccurrences.get(id) || null) : null;
}

function resetExecutionGateForTesting() {
	decisions.clear();
	statuses.clear();
	verifiedOccurrences.clear();
}

module.exports = {
	VERDICTS,
	REASONS,
	LIFECYCLE_STATES,
	STATUS_LIMIT,
	DEFERRED_CHECKS,
	isGateEnabled,
	getConfiguredPolicy,
	evaluateExecutionGate,
	simulateExecution,
	authorizeExecution,
	toPublicDecision,
	recordDecision,
	recordLifecycle,
	recordVerifiedOccurrence,
	getVerifiedOccurrence,
	getDecisionBySignalId,
	getStatus,
	getStatusSnapshot,
	listDecisions,
	resetExecutionGateForTesting,
};
