'use strict';

/* global window */

// Independent projections for the control center. The shell owns mounting and
// transport; this module never makes requests or changes trading state.
(function exposeControlCenter(root, factory) {
	const api = factory();
	if (typeof module === 'object' && module.exports) module.exports = api;
	else root.CabrosAdminControlCenter = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const pauseState = (value) => {
		const snapshot = value && typeof value === 'object' ? value : {};
		const reason = typeof snapshot.unavailableReason === 'string' ? snapshot.unavailableReason : null;
		if (snapshot.unavailable === true || snapshot.effectiveState === 'unavailable'
			|| (snapshot.blocked === true && snapshot.effectiveState !== 'paused')) return { state: 'unavailable', reason };
		if (snapshot.effectiveState === 'paused') return { state: 'paused', reason: null };
		if ((snapshot.effectiveState === 'open' || snapshot.effectiveState === 'inactive') && snapshot.blocked === false) {
			return { state: snapshot.effectiveState, reason: null };
		}
		return { state: 'unavailable', reason };
	};

	const riskMeter = (used, limit) => {
		if (typeof used !== 'number' || typeof limit !== 'number' || !Number.isFinite(used)
			|| !Number.isFinite(limit) || used < 0 || limit <= 0) return { percent: null, tone: 'unknown' };
		const ratio = used / limit;
		return { percent: Math.min(100, ratio * 100), tone: ratio >= 1 ? 'tripped' : ratio >= 0.8 ? 'warning' : 'normal' };
	};

	const balances = (payload) => (Array.isArray(payload?.balances) ? payload.balances : [])
		.filter((row) => row && typeof row.asset === 'string' && /^[A-Z0-9]+$/.test(row.asset)
			&& typeof row.free === 'string' && /^\d+(?:\.\d+)?$/.test(row.free)
			&& typeof row.locked === 'string' && /^\d+(?:\.\d+)?$/.test(row.locked))
		.map(({ asset, free, locked }) => ({ asset, free, locked }));

	const reasons = new Set(('ELIGIBLE MISSING_SIGNAL_ID INVALID_SIGNAL_ID SIGNAL_ID_MISMATCH SIGNAL_NOT_VERIFIED UNTRUSTED_PROVENANCE REPLAY_NOT_ALLOWED TEST_NOT_ALLOWED SHADOW_NOT_ALLOWED NO_EXECUTION_OPT_IN INPUTS_CHANGED POLICY_NOT_CONFIGURED POLICY_VERSION_UNSUPPORTED SOURCE_NOT_ALLOWED STRATEGY_NOT_ALLOWED SYMBOL_NOT_ALLOWED SIDE_NOT_ALLOWED NOTIONAL_EXCEEDS_CAP STALE_EVIDENCE QUOTE_DRIFT_EXCEEDED SELL_INVENTORY_REQUIRED SELL_EXCEEDS_INVENTORY SHORTS_NOT_ALLOWED SENTIMENT_REJECTED PAUSED SUPERSEDED OUTCOME_SUPPRESSED ENVIRONMENT_MISMATCH PORTFOLIO_LIMIT_EXCEEDED PROTECTION_REQUIRED FILTER_REJECTED MISSING_REQUIRED_EVIDENCE INTERNAL_ERROR').split(' '));
	const gateDecision = (payload) => {
		const status = payload?.status || {};
		const decision = status.decision || {};
		const verdict = status.verdict || decision.verdict;
		const reason = status.reason || decision.reason;
		return {
			verdict: ['would-submit', 'blocked', 'unknown'].includes(verdict) ? verdict : 'unknown',
			reason: reasons.has(reason) ? reason : 'UNKNOWN',
			policyVersion: typeof status.policyVersion === 'string' ? status.policyVersion : null,
			sizingBasis: decision.sizingBasis || null,
			deferredChecks: Array.isArray(decision.deferredChecks) ? decision.deferredChecks.filter((item) => typeof item === 'string') : [],
		};
	};

	const mutatePause = async ({ role, action, reason, confirm, request }) => {
		if (role !== 'admin.operator' || !['pause', 'resume'].includes(action)
			|| typeof confirm !== 'function' || typeof request !== 'function') return false;
		if (await confirm(action, reason) !== true) return false;
		await request(`/api/trading/binance/${action}`, { reason: typeof reason === 'string' ? reason : '' });
		return true;
	};

	const subscribeEvents = (subscribe, refresh, outcome) => {
		let active = true;
		const onRefresh = () => { if (active) refresh(); };
		const onOutcome = (event) => { if (active) outcome(event); };
		const removers = [subscribe('trading-control-changed', onRefresh),
			subscribe('trading-auto-paused', onRefresh), subscribe('auto-trade-outcome', onOutcome)];
		return () => {
			active = false;
			removers.forEach((remove) => { if (typeof remove === 'function') remove(); });
		};
	};

	return { pauseState, riskMeter, balances, gateDecision, mutatePause, subscribeEvents };
}));
