'use strict';

/**
 * Issue #1601 — gate automated Spot execution by a verified signal ID and policy.
 *
 * The gate is fail-closed and side-effect free in simulation. These tests pin
 * the three required verdicts (allowed / missing-or-unverified signal ID /
 * policy rejection), the honesty of the returned evidence, and the bounded
 * status surface keyed by signal ID.
 */

const GATE = require('../../src/services/trading/AutoTradeExecutionGate');

const ENV_KEYS = ['ENABLE_AUTO_TRADE_POLICY_GATE', 'AUTO_TRADE_POLICY_JSON'];

let savedEnv;

beforeEach(() => {
	savedEnv = { ...process.env };
	for (const key of ENV_KEYS) delete process.env[key];
	GATE.resetExecutionGateForTesting();
});

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in savedEnv)) delete process.env[key];
	}
	Object.assign(process.env, savedEnv);
});

const NOW = Date.parse('2026-12-12T12:00:00.000Z');

function occurrence(overrides = {}) {
	return {
		signalId: 'sig-btc-001',
		verified: true,
		provenance: 'original-webhook',
		executionOptIn: true,
		source: 'webhook',
		strategy: 'breakout',
		symbol: 'BTCUSDT',
		side: 'BUY',
		fingerprint: 'fingerprint-1',
		observedAt: new Date(NOW - 1000).toISOString(),
		evidencePrice: 50000,
		quoteNotional: 50,
		...overrides,
	};
}

function policy(overrides = {}) {
	return {
		version: 'policy-v1',
		sources: ['webhook'],
		strategies: ['breakout', 'mean_reversion'],
		symbols: ['BTCUSDT', 'ETHUSDT'],
		sides: ['BUY'],
		maxNotional: 100,
		maxAgeMs: 60000,
		maxPriceDriftPct: 2,
		...overrides,
	};
}

function context(overrides = {}) {
	return {
		expectedFingerprint: 'fingerprint-1',
		currentPrice: 50100,
		paused: false,
		environment: 'testnet',
		allowedSymbols: ['BTCUSDT', 'ETHUSDT'],
		outcomeSuppressed: false,
		superseded: false,
		sentiment: 0.8,
		portfolioWithinLimit: true,
		protectionSatisfied: true,
		filtersPass: true,
		...overrides,
	};
}

function evaluate(overrides = {}) {
	return GATE.evaluateExecutionGate({
		occurrence: overrides.occurrence === undefined ? occurrence() : overrides.occurrence,
		policy: overrides.policy === undefined ? policy() : overrides.policy,
		context: overrides.context === undefined ? context() : overrides.context,
		nowMs: overrides.nowMs === undefined ? NOW : overrides.nowMs,
	});
}

describe('AutoTradeExecutionGate — enablement and defaults', () => {
	it('is disabled by default and enabled only by explicit opt-in', () => {
		expect(GATE.isGateEnabled()).toBe(false);
		process.env.ENABLE_AUTO_TRADE_POLICY_GATE = 'true';
		expect(GATE.isGateEnabled()).toBe(true);
		process.env.ENABLE_AUTO_TRADE_POLICY_GATE = 'yes';
		expect(GATE.isGateEnabled()).toBe(false);
	});

	it('defaults to a deny-all policy when no operator preauthorization is configured', () => {
		const configured = GATE.getConfiguredPolicy();
		expect(configured.version).toBe('v1');
		expect(configured.sources).toEqual([]);
		expect(configured.symbols).toEqual([]);
		expect(configured.sides).toEqual([]);
	});

	it('reads an operator policy but fails closed on malformed JSON', () => {
		process.env.AUTO_TRADE_POLICY_JSON = JSON.stringify({
			version: 'operator-v2',
			sources: ['webhook'],
			symbols: ['BTCUSDT'],
			sides: ['BUY'],
			maxNotional: 25,
		});
		expect(GATE.getConfiguredPolicy().version).toBe('operator-v2');
		process.env.AUTO_TRADE_POLICY_JSON = '{not json';
		expect(GATE.getConfiguredPolicy().version).toBe('v1');
	});
});

describe('AutoTradeExecutionGate — allowed', () => {
	it('returns would-submit with evidence, policy version, sizing basis and deferred checks', () => {
		const decision = evaluate();
		expect(decision.verdict).toBe('would-submit');
		expect(decision.reason).toBe('ELIGIBLE');
		expect(decision.signalId).toBe('sig-btc-001');
		expect(decision.policyVersion).toBe('policy-v1');
		expect(decision.evidenceTime).toBe(new Date(NOW - 1000).toISOString());
		expect(decision.sizingBasis).toEqual(expect.objectContaining({
			symbol: 'BTCUSDT',
			side: 'BUY',
			maxNotional: 100,
		}));
		expect(decision.deferredChecks).toEqual(expect.arrayContaining(['pause', 'exchange-filters', 'reconciliation']));
		expect(Object.values(decision.checks)).not.toContain('fail');
	});

	it('does not echo raw alert text, chat ids or credentials', () => {
		const decision = evaluate({
			occurrence: occurrence({ alertText: 'SECRET SIGNAL TEXT', chatId: '12345@g.us' }),
		});
		const serialized = JSON.stringify(decision);
		expect(serialized).not.toContain('SECRET SIGNAL TEXT');
		expect(serialized).not.toContain('12345@g.us');
	});
});

describe('AutoTradeExecutionGate — missing or unverified signal ID', () => {
	it('blocks a missing signal ID', () => {
		const decision = evaluate({ occurrence: occurrence({ signalId: undefined }) });
		expect(decision.verdict).toBe('blocked');
		expect(decision.reason).toBe('MISSING_SIGNAL_ID');
	});

	it('blocks a malformed signal ID', () => {
		const decision = evaluate({ occurrence: occurrence({ signalId: 'bad id with spaces!' }) });
		expect(decision.verdict).toBe('blocked');
		expect(decision.reason).toBe('INVALID_SIGNAL_ID');
	});

	it('blocks an unverified or absent verification flag', () => {
		expect(evaluate({ occurrence: occurrence({ verified: false }) }).reason).toBe('SIGNAL_NOT_VERIFIED');
		expect(evaluate({ occurrence: occurrence({ verified: undefined }) }).reason).toBe('SIGNAL_NOT_VERIFIED');
	});

	it('blocks replay, test, shadow and non-original provenance', () => {
		expect(evaluate({ occurrence: occurrence({ provenance: 'replay' }) }).reason).toBe('REPLAY_NOT_ALLOWED');
		expect(evaluate({ occurrence: occurrence({ provenance: 'test' }) }).reason).toBe('TEST_NOT_ALLOWED');
		expect(evaluate({ occurrence: occurrence({ provenance: 'shadow' }) }).reason).toBe('SHADOW_NOT_ALLOWED');
		expect(evaluate({ occurrence: occurrence({ provenance: 'assistant' }) }).reason).toBe('UNTRUSTED_PROVENANCE');
		expect(evaluate({ occurrence: occurrence({ provenance: undefined }) }).reason).toBe('UNTRUSTED_PROVENANCE');
	});

	it('blocks when the occurrence ID differs from the reservation-bound ID', () => {
		const decision = evaluate({
			occurrence: occurrence({ signalId: 'sig-other' }),
			context: context({ expectedSignalId: 'sig-btc-001' }),
		});
		expect(decision.verdict).toBe('blocked');
		expect(decision.reason).toBe('SIGNAL_ID_MISMATCH');
	});

	it('blocks an occurrence without explicit execution opt-in', () => {
		expect(evaluate({ occurrence: occurrence({ executionOptIn: false }) }).reason).toBe('NO_EXECUTION_OPT_IN');
	});

	it('blocks changed inputs (fingerprint mismatch)', () => {
		expect(evaluate({ occurrence: occurrence({ fingerprint: 'different' }) }).reason).toBe('INPUTS_CHANGED');
	});
});

describe('AutoTradeExecutionGate — policy rejection', () => {
	it('blocks a symbol, side or source outside the policy', () => {
		expect(evaluate({ occurrence: occurrence({ symbol: 'DOGEUSDT' }) }).reason).toBe('SYMBOL_NOT_ALLOWED');
		expect(evaluate({ occurrence: occurrence({ side: 'SELL' }) }).reason).toBe('SIDE_NOT_ALLOWED');
		expect(evaluate({ occurrence: occurrence({ source: 'email' }) }).reason).toBe('SOURCE_NOT_ALLOWED');
		expect(evaluate({ occurrence: occurrence({ strategy: 'unknown' }) }).reason).toBe('STRATEGY_NOT_ALLOWED');
	});

	it('blocks notional above the policy cap and negative sized inputs', () => {
		expect(evaluate({ occurrence: occurrence({ quoteNotional: 500 }) }).reason).toBe('NOTIONAL_EXCEEDS_CAP');
		expect(evaluate({ occurrence: occurrence({ quoteNotional: -1 }) }).reason).toBe('NOTIONAL_EXCEEDS_CAP');
	});

	it('blocks stale evidence', () => {
		const decision = evaluate({ occurrence: occurrence({ observedAt: new Date(NOW - 120000).toISOString() }) });
		expect(decision.verdict).toBe('blocked');
		expect(decision.reason).toBe('STALE_EVIDENCE');
	});

	it('requires inventory for SELL and refuses shorts', () => {
		const sellPolicy = policy({ sides: ['BUY', 'SELL'] });
		expect(evaluate({
			occurrence: occurrence({ side: 'SELL' }),
			policy: sellPolicy,
		}).reason).toBe('SELL_INVENTORY_REQUIRED');
		expect(evaluate({
			occurrence: occurrence({ side: 'SELL', authorizedFreeInventory: 10, quoteNotional: 20 }),
			policy: sellPolicy,
		}).reason).toBe('SELL_EXCEEDS_INVENTORY');
		expect(evaluate({
			occurrence: occurrence({ side: 'SELL', authorizedFreeInventory: 100, quoteNotional: 20, short: true }),
			policy: sellPolicy,
		}).reason).toBe('SHORTS_NOT_ALLOWED');
		const okSell = evaluate({
			occurrence: occurrence({ side: 'SELL', authorizedFreeInventory: 100, quoteNotional: 20 }),
			policy: sellPolicy,
			context: context({ sentiment: -0.8 }),
		});
		expect(okSell.verdict).toBe('would-submit');
	});

	it('blocks a paused environment, superseded signal or suppressed outcome', () => {
		expect(evaluate({ context: context({ paused: true }) }).reason).toBe('PAUSED');
		expect(evaluate({ context: context({ superseded: true }) }).reason).toBe('SUPERSEDED');
		expect(evaluate({ context: context({ outcomeSuppressed: true }) }).reason).toBe('OUTCOME_SUPPRESSED');
	});

	it('blocks excessive quote drift', () => {
		expect(evaluate({ context: context({ currentPrice: 60000 }) }).reason).toBe('QUOTE_DRIFT_EXCEEDED');
	});

	it('never lets the actual environment redefine the policy environment', () => {
		// Policy is testnet-scoped; a context claiming the expected environment
		// is also live must not authorize a live submission.
		const decision = evaluate({
			policy: policy({ environment: 'testnet' }),
			context: context({ environment: 'live', expectedEnvironment: 'live' }),
		});
		expect(decision.verdict).toBe('blocked');
		expect(decision.reason).toBe('ENVIRONMENT_MISMATCH');
	});

	it('blocks an environment mismatch, portfolio limit, missing protection and failed filters', () => {
		expect(evaluate({ context: context({ environment: 'live' }) }).reason).toBe('ENVIRONMENT_MISMATCH');
		expect(evaluate({ context: context({ portfolioWithinLimit: false }) }).reason).toBe('PORTFOLIO_LIMIT_EXCEEDED');
		expect(evaluate({ context: context({ protectionSatisfied: false }) }).reason).toBe('PROTECTION_REQUIRED');
		expect(evaluate({ context: context({ filtersPass: false }) }).reason).toBe('FILTER_REJECTED');
		expect(evaluate({ context: context({ sentiment: 0.1 }) }).reason).toBe('SENTIMENT_REJECTED');
	});
});

describe('AutoTradeExecutionGate — unknown verdict and fail-open safety', () => {
	it('returns unknown when required revalidation evidence is missing', () => {
		const decision = evaluate({ context: { expectedFingerprint: 'fingerprint-1' } });
		expect(decision.verdict).toBe('unknown');
		expect(decision.reason).toBe('MISSING_REQUIRED_EVIDENCE');
	});

	it('never throws on malformed inputs', () => {
		expect(() => evaluate({ occurrence: null, policy: null, context: null })).not.toThrow();
		expect(() => evaluate({ occurrence: 'string', policy: 42, context: [] })).not.toThrow();
		const decision = evaluate({ occurrence: null, policy: null, context: null });
		expect(['blocked', 'unknown']).toContain(decision.verdict);
		expect(GATE.REASONS).toContain(decision.reason);
	});

	it('uses only closed verdict, reason and lifecycle values', () => {
		const decision = evaluate();
		expect(GATE.VERDICTS).toContain(decision.verdict);
		expect(GATE.REASONS).toContain(decision.reason);
	});
});

describe('AutoTradeExecutionGate — simulation has no side effects', () => {
	it('returns a decision but records nothing and never authorizes', () => {
		const decision = GATE.simulateExecution({
			occurrence: occurrence(),
			policy: policy(),
			context: context(),
			nowMs: NOW,
		});
		expect(decision.verdict).toBe('would-submit');
		expect(decision.approved).toBe(false);
		expect(GATE.getDecisionBySignalId('sig-btc-001')).toBeNull();
		expect(GATE.getStatusSnapshot()).toEqual([]);
	});

	it('returns blocked simulation for an unverified signal without recording state', () => {
		const decision = GATE.simulateExecution({
			occurrence: occurrence({ verified: false }),
			policy: policy(),
			context: context(),
			nowMs: NOW,
		});
		expect(decision.verdict).toBe('blocked');
		expect(decision.reason).toBe('SIGNAL_NOT_VERIFIED');
		expect(GATE.getStatusSnapshot()).toEqual([]);
	});
});

describe('AutoTradeExecutionGate — scoped status by signal ID', () => {
	it('records an authorization decision and exposes a sanitized status', () => {
		const decision = GATE.authorizeExecution({
			occurrence: occurrence(),
			policy: policy(),
			context: context(),
			nowMs: NOW,
		});
		GATE.recordLifecycle('sig-btc-001', 'reserved', { reservationId: 'res-1' });
		const status = GATE.getStatus('sig-btc-001');
		expect(status).toEqual(expect.objectContaining({
			signalId: 'sig-btc-001',
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			policyVersion: 'policy-v1',
			state: 'reserved',
		}));
		expect(status).not.toHaveProperty('alertText');
		expect(GATE.getDecisionBySignalId('sig-btc-001').verdict).toBe('would-submit');
	});

	it('supports all documented lifecycle states and refuses unknown ones', () => {
		for (const state of ['blocked', 'reserved', 'submitted', 'partially_filled', 'filled', 'rejected', 'indeterminate']) {
			GATE.recordLifecycle('sig-life', state);
			expect(GATE.getStatus('sig-life').state).toBe(state);
		}
		expect(() => GATE.recordLifecycle('sig-life', 'bogus')).not.toThrow();
		expect(GATE.getStatus('sig-life').state).toBe('indeterminate');
	});

	it('preserves a submitted lifecycle when a retry re-evaluates', () => {
		GATE.recordDecision('sig-retry', { verdict: 'would-submit', reason: 'ELIGIBLE', signalId: 'sig-retry' });
		GATE.recordLifecycle('sig-retry', 'submitted', { orderId: '42' });
		// Ordinary webhook retry: router re-evaluates before discovering the
		// existing reservation. The confirmed submission must not downgrade
		// to indeterminate.
		GATE.recordDecision('sig-retry', { verdict: 'would-submit', reason: 'ELIGIBLE', signalId: 'sig-retry' });
		expect(GATE.getStatus('sig-retry')).toMatchObject({ state: 'submitted' });
	});

	it('keeps original authorization evidence distinct from a later blocked/stale retry with changed policy', () => {
		GATE.recordDecision('sig-auth-diff', {
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			signalId: 'sig-auth-diff',
			policyVersion: 'policy-a',
			evidenceTime: '2026-12-27T10:00:00.000Z',
			sizingBasis: { symbol: 'BTCUSDT', side: 'BUY', maxNotional: 100 },
		}, { symbol: 'BTCUSDT', side: 'BUY' });
		GATE.recordLifecycle('sig-auth-diff', 'filled', {
			reservationId: 'res-a',
			orderId: 'fixture-order',
		});
		// Later retry is blocked as stale under a newer policy.
		GATE.recordDecision('sig-auth-diff', {
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			signalId: 'sig-auth-diff',
			policyVersion: 'policy-b',
			evidenceTime: '2026-12-27T10:05:00.000Z',
			alertText: 'must not leak',
			chatId: 'secret@g.us',
		}, { symbol: 'BTCUSDT', side: 'BUY' });

		const status = GATE.getStatus('sig-auth-diff');
		expect(status).toMatchObject({
			signalId: 'sig-auth-diff',
			state: 'filled',
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			policyVersion: 'policy-b',
			evidenceTime: '2026-12-27T10:05:00.000Z',
			details: { reservationId: 'res-a', orderId: 'fixture-order' },
			authorization: {
				verdict: 'would-submit',
				reason: 'ELIGIBLE',
				policyVersion: 'policy-a',
				evidenceTime: '2026-12-27T10:00:00.000Z',
			},
			latestEvaluation: {
				verdict: 'blocked',
				reason: 'STALE_EVIDENCE',
				policyVersion: 'policy-b',
				evidenceTime: '2026-12-27T10:05:00.000Z',
			},
		});
		expect(status).not.toHaveProperty('alertText');
		expect(status).not.toHaveProperty('chatId');
		expect(status.authorization).not.toHaveProperty('alertText');
		expect(status.latestEvaluation).not.toHaveProperty('alertText');

		const list = GATE.listDecisions();
		expect(list.decisions).toHaveLength(1);
		expect(list.decisions[0]).toMatchObject({
			signalId: 'sig-auth-diff',
			state: 'filled',
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			policyVersion: 'policy-b',
			details: { reservationId: 'res-a', orderId: 'fixture-order' },
			authorization: {
				verdict: 'would-submit',
				reason: 'ELIGIBLE',
				policyVersion: 'policy-a',
				evidenceTime: '2026-12-27T10:00:00.000Z',
			},
			latestEvaluation: {
				verdict: 'blocked',
				reason: 'STALE_EVIDENCE',
				policyVersion: 'policy-b',
				evidenceTime: '2026-12-27T10:05:00.000Z',
			},
		});

		const decision = GATE.getDecisionBySignalId('sig-auth-diff');
		expect(decision).toMatchObject({
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			policyVersion: 'policy-b',
			authorization: {
				verdict: 'would-submit',
				reason: 'ELIGIBLE',
				policyVersion: 'policy-a',
				evidenceTime: '2026-12-27T10:00:00.000Z',
			},
			latestEvaluation: {
				verdict: 'blocked',
				reason: 'STALE_EVIDENCE',
				policyVersion: 'policy-b',
				evidenceTime: '2026-12-27T10:05:00.000Z',
			},
		});
	});

	it('never infers authorization evidence when only a lifecycle record exists', () => {
		GATE.recordLifecycle('sig-only-life', 'filled', { orderId: '999' });

		const status = GATE.getStatus('sig-only-life');
		expect(status).toMatchObject({
			signalId: 'sig-only-life',
			state: 'filled',
			verdict: 'unknown',
			reason: 'MISSING_REQUIRED_EVIDENCE',
			authorization: null,
			latestEvaluation: null,
			details: { orderId: '999' },
		});

		const list = GATE.listDecisions();
		expect(list.decisions[0]).toMatchObject({
			signalId: 'sig-only-life',
			state: 'filled',
			authorization: null,
			latestEvaluation: null,
		});
		expect(GATE.getDecisionBySignalId('sig-only-life')).toBeNull();
	});

	it('does not overwrite existing authorization evidence on a subsequent lifecycle transition', () => {
		GATE.recordDecision('sig-multi-life', {
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			signalId: 'sig-multi-life',
			policyVersion: 'policy-a',
			evidenceTime: '2026-12-27T10:00:00.000Z',
		});
		GATE.recordLifecycle('sig-multi-life', 'reserved', { reservationId: 'res-1' });
		GATE.recordDecision('sig-multi-life', {
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			signalId: 'sig-multi-life',
			policyVersion: 'policy-b',
			evidenceTime: '2026-12-27T10:02:00.000Z',
		});
		GATE.recordLifecycle('sig-multi-life', 'filled', { reservationId: 'res-1', orderId: '101' });

		const status = GATE.getStatus('sig-multi-life');
		expect(status.state).toBe('filled');
		expect(status.authorization).toMatchObject({
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			policyVersion: 'policy-a',
			evidenceTime: '2026-12-27T10:00:00.000Z',
		});
		expect(status.latestEvaluation).toMatchObject({
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			policyVersion: 'policy-b',
			evidenceTime: '2026-12-27T10:02:00.000Z',
		});
	});

	it('binds authorization evidence to the reserving attempt even if a concurrent blocked retry arrived before reserved', () => {
		const authorizingDecision = {
			verdict: 'would-submit',
			reason: 'ELIGIBLE',
			signalId: 'sig-concurrent',
			policyVersion: 'policy-a',
			evidenceTime: '2026-12-27T10:00:00.000Z',
			alertText: 'never persist',
		};
		GATE.recordDecision('sig-concurrent', authorizingDecision, { symbol: 'BTCUSDT', side: 'BUY' });
		// Concurrent retry overwrites shared latest decision before Firestore reservation finishes.
		GATE.recordDecision('sig-concurrent', {
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			signalId: 'sig-concurrent',
			policyVersion: 'policy-b',
			evidenceTime: '2026-12-27T10:01:00.000Z',
		}, { symbol: 'BTCUSDT', side: 'BUY' });
		// Original attempt's reservation succeeds and binds its own decision.
		GATE.recordLifecycle('sig-concurrent', 'reserved', {
			reservationId: 'res-concurrent',
			authorizationDecision: authorizingDecision,
		});

		const status = GATE.getStatus('sig-concurrent');
		expect(status).toMatchObject({
			state: 'reserved',
			verdict: 'blocked',
			reason: 'STALE_EVIDENCE',
			policyVersion: 'policy-b',
			details: { reservationId: 'res-concurrent' },
			authorization: {
				verdict: 'would-submit',
				reason: 'ELIGIBLE',
				policyVersion: 'policy-a',
				evidenceTime: '2026-12-27T10:00:00.000Z',
			},
			latestEvaluation: {
				verdict: 'blocked',
				reason: 'STALE_EVIDENCE',
				policyVersion: 'policy-b',
				evidenceTime: '2026-12-27T10:01:00.000Z',
			},
		});
		expect(status.details).not.toHaveProperty('authorizationDecision');
		expect(status.authorization).not.toHaveProperty('alertText');
	});

	it('resolves occurrences only from the server-side registry', () => {
		expect(GATE.getVerifiedOccurrence('sig-btc-001')).toBeNull();
		const stored = GATE.recordVerifiedOccurrence({
			...occurrence(),
			alertText: 'must not be stored',
			chatId: '12345@g.us',
		});
		expect(stored).toMatchObject({ signalId: 'sig-btc-001', verified: true });
		expect(stored).not.toHaveProperty('alertText');
		expect(stored).not.toHaveProperty('chatId');
		expect(GATE.getVerifiedOccurrence('sig-btc-001')).toEqual(stored);
		expect(GATE.recordVerifiedOccurrence({ signalId: 'bad id!' })).toBeNull();
		expect(GATE.recordVerifiedOccurrence(null)).toBeNull();
	});

	it('bounds the status store and returns null for unknown IDs', () => {
		for (let i = 0; i < GATE.STATUS_LIMIT + 5; i += 1) {
			GATE.recordDecision(`sig-${i}`, { verdict: 'blocked', reason: 'SYMBOL_NOT_ALLOWED' });
		}
		expect(GATE.getStatusSnapshot().length).toBeLessThanOrEqual(GATE.STATUS_LIMIT);
		expect(GATE.getStatus('sig-does-not-exist')).toBeNull();
	});

	it('stores sanitized symbol/side from occurrence and supports filtered newest-first listDecisions', () => {
		// Blocked decision via authorizeExecution still preserves sanitized symbol/side
		GATE.authorizeExecution({
			occurrence: occurrence({
				signalId: 'sig-old',
				symbol: 'ethusdt',
				side: 'sell',
				quoteNotional: 9999,
			}),
			policy: policy(),
			context: context(),
			nowMs: NOW,
		});
		// Raw alert text or unsafe symbols are never persisted as symbol
		GATE.recordDecision('sig-unsafe', {
			signalId: 'sig-unsafe',
			verdict: 'blocked',
			reason: 'SYMBOL_NOT_ALLOWED',
			symbol: 'BUY BTCUSDT NOW!! raw text',
			side: 'SHORT',
			alertText: 'secret alert body',
			chatId: '123456@g.us',
		});
		// Eligible decision with lifecycle update
		GATE.authorizeExecution({
			occurrence: occurrence({
				signalId: 'sig-new',
				symbol: 'BTCUSDT',
				side: 'BUY',
			}),
			policy: policy(),
			context: context(),
			nowMs: NOW,
		});
		GATE.recordLifecycle('sig-new', 'submitted', { orderId: '888' });

		const unsafeStatus = GATE.getStatus('sig-unsafe');
		expect(unsafeStatus.symbol).toBeNull();
		expect(unsafeStatus.side).toBeNull();
		expect(unsafeStatus).not.toHaveProperty('alertText');
		expect(unsafeStatus).not.toHaveProperty('chatId');

		const all = GATE.listDecisions();
		expect(all.totalTracked).toBe(3);
		expect(all.decisions.map((d) => d.signalId)).toEqual(['sig-new', 'sig-unsafe', 'sig-old']);
		expect(all.decisions[0]).toMatchObject({
			signalId: 'sig-new',
			symbol: 'BTCUSDT',
			side: 'BUY',
			verdict: 'would-submit',
			state: 'submitted',
		});
		expect(all.decisions[2]).toMatchObject({
			signalId: 'sig-old',
			symbol: 'ETHUSDT',
			side: 'SELL',
			verdict: 'blocked',
			state: 'blocked',
		});

		const bySymbol = GATE.listDecisions({ symbol: 'ethusdt' });
		expect(bySymbol.totalTracked).toBe(3);
		expect(bySymbol.decisions).toHaveLength(1);
		expect(bySymbol.decisions[0].signalId).toBe('sig-old');

		const byVerdict = GATE.listDecisions({ verdict: 'would-submit' });
		expect(byVerdict.decisions.map((d) => d.signalId)).toEqual(['sig-new']);

		const byState = GATE.listDecisions({ state: 'blocked', limit: 1 });
		expect(byState.decisions).toHaveLength(1);
		expect(byState.decisions[0].signalId).toBe('sig-unsafe');

		const invalidSymbol = GATE.listDecisions({ symbol: 'not a valid symbol!' });
		expect(invalidSymbol.totalTracked).toBe(3);
		expect(invalidSymbol.decisions).toEqual([]);
	});
});
