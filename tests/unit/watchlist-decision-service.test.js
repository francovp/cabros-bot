'use strict';

const {
	createWatchlistDecisionService,
	createDefaultProviders,
	validateWatchlistDecisionRequest,
	MAX_SIGNALS,
	MIN_SUPPORTED_HISTORY_SAMPLE,
} = require('../../src/services/watchlist/WatchlistDecisionService');

const NOW_MS = Date.parse('2026-09-01T12:00:00.000Z');
const NOW_ISO = new Date(NOW_MS).toISOString();

function buySignal(overrides = {}) {
	return {
		signalId: 'sig-buy-1',
		source: 'webhook-alert',
		exchange: 'BINANCE',
		symbol: 'BTCUSDT',
		timeframe: '4h',
		side: 'BUY',
		setupType: 'breakout',
		detectedAt: '2026-09-01T11:00:00.000Z',
		expiresAt: '2026-09-01T18:00:00.000Z',
		referencePrice: 100,
		referencePriceSource: 'binance',
		triggerPrice: 100,
		invalidationLevel: 95,
		targetLevel: 110,
		levelsSource: 'tradingview-mcp',
		...overrides,
	};
}

function sellSignal(overrides = {}) {
	return buySignal({
		signalId: 'sig-sell-1',
		side: 'SELL',
		invalidationLevel: 105,
		targetLevel: 90,
		...overrides,
	});
}

function okProviders(overrides = {}) {
	return {
		quoteProvider: jest.fn(async () => ({ price: 102, observedAt: NOW_ISO, source: 'binance' })),
		historyProvider: jest.fn(async () => ({ sampleSize: 40, expectancyR: 0.35, horizon: '1D' })),
		accountProvider: jest.fn(async () => ({
			BTC: { available: '0.5', locked: '0', ledgerQuantity: '0.5', discrepancy: false },
		})),
		...overrides,
	};
}

function codes(item) {
	return item.reasons.map((r) => r.code);
}

function blockingCodes(item) {
	return item.reasons.filter((r) => r.blocking).map((r) => r.code);
}

describe('watchlist decision service', () => {
	it.each([undefined, 'invalid', '2026-09-01T13:00:00.000Z'])('waits for a quote with unsafe observation time %s', async (observedAt) => {
		const service = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({ price: 102, source: 'test', observedAt }),
		}));
		const { decisions: [item] } = await service.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(item.decision).toBe('wait');
		expect(blockingCodes(item)).toContain('QUOTE_TIME_UNTRUSTED');
		if (observedAt !== '2026-09-01T13:00:00.000Z') expect(item.quote.observedAt).toBeNull();
	});
	it('explains an entry review for a supported BUY with observed levels', async () => {
		const providers = okProviders();
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [buySignal()], accountMode: false },
			{ nowMs: NOW_MS },
		);

		expect(result.summary).toEqual({ total: 1, entryReview: 1, exitReview: 0, wait: 0 });
		expect(result.partial).toBe(false);
		const [item] = result.decisions;
		expect(item.signalId).toBe('sig-buy-1');
		expect(item.decision).toBe('entry-review');
		expect(item.decisionRevision).toMatch(/^rev_[0-9a-f]{20}$/);
		expect(item.levels.levelsProvenance).toBe('observed');
		expect(item.levels.levelsSource).toBe('tradingview-mcp');
		expect(item.levels.trigger).toEqual({ price: 100, source: 'binance' });
		expect(item.levels.invalidation).toEqual({ price: 95, source: 'tradingview-mcp' });
		expect(item.levels.target).toEqual({ price: 110, source: 'tradingview-mcp' });
		expect(item.priceMovement).toEqual({
			referencePrice: 100,
			currentPrice: 102,
			absoluteChange: 2,
			percentChange: 2,
			direction: 'up',
		});
		expect(item.history).toEqual({
			horizon: '1D',
			sampleSize: 40,
			expectancyR: 0.35,
			supported: true,
			status: 'supported',
		});
		expect(item.evidence.detectedAt).toBe('2026-09-01T11:00:00.000Z');
		expect(item.evidence.quoteObservedAt).toBe(NOW_ISO);
		// Market-only mode must never consult account state.
		expect(providers.accountProvider).not.toHaveBeenCalled();
		expect(item.account.mode).toBe('market-only');
		expect(item.account.status).toBe('unknown');
		expect(item.account.available).toBeNull();
	});

	it('explains an exit review for a SELL reversal when Spot holdings are available', async () => {
		const providers = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [sellSignal()], accountMode: true },
			{ nowMs: NOW_MS },
		);

		const [item] = result.decisions;
		expect(item.decision).toBe('exit-review');
		expect(item.account.mode).toBe('account');
		expect(item.account.status).toBe('available');
		expect(item.account.asset).toBe('BTC');
		expect(item.account.available).toBe('0.5');
		expect(item.account.locked).toBe('0');
		expect(item.account.ledgerDiscrepancy).toBe(false);
		expect(providers.accountProvider).toHaveBeenCalledTimes(1);
	});

	it('waits instead of exiting when a bearish signal has no Spot holdings', async () => {
		const providers = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
			accountProvider: jest.fn(async () => ({
				BTC: { available: '0', locked: '0', ledgerQuantity: '0', discrepancy: false },
			})),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [sellSignal()], accountMode: true },
			{ nowMs: NOW_MS },
		);

		const [item] = result.decisions;
		expect(item.decision).toBe('wait');
		expect(blockingCodes(item)).toContain('NO_HOLDINGS');
	});

	it('waits for a SELL in market-only mode because account state stays unknown', async () => {
		const providers = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [sellSignal()], accountMode: false },
			{ nowMs: NOW_MS },
		);

		const [item] = result.decisions;
		expect(item.decision).toBe('wait');
		expect(blockingCodes(item)).toContain('ACCOUNT_STATE_UNKNOWN');
		expect(providers.accountProvider).not.toHaveBeenCalled();
	});

	it('uses Binance quote-asset resolution for pairs like ETHBTC (Codex P2)', async () => {
		const providers = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
			accountProvider: jest.fn(async () => ({
				ETH: { available: '2', locked: '0', ledgerQuantity: '2', discrepancy: false },
			})),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [sellSignal({ symbol: 'ETHBTC' })], accountMode: true },
			{ nowMs: NOW_MS },
		);
		const [item] = result.decisions;
		expect(item.account.asset).toBe('ETH');
		expect(item.decision).toBe('exit-review');
	});

	it('scopes Binance account evidence to Binance instruments only (Codex P2)', async () => {
		const providers = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
			accountProvider: jest.fn(async () => ({
				BTC: { available: '5', locked: '0', ledgerQuantity: '5', discrepancy: false },
			})),
		});
		const service = createWatchlistDecisionService(providers);
		// The equity instrument BTC on NYSE ARCA is not the Binance BTC Spot
		// balance, even though the derived asset name collides.
		const result = await service.explainDecisions(
			{ signals: [sellSignal({ exchange: 'NYSE ARCA', symbol: 'BTC' })], accountMode: true },
			{ nowMs: NOW_MS },
		);
		const [item] = result.decisions;
		expect(item.decision).toBe('wait');
		expect(item.account.status).toBe('unknown');
		expect(item.account.available).toBeNull();
		expect(blockingCodes(item)).toContain('ACCOUNT_STATE_UNKNOWN');
	});

	it('waits when only locked inventory exists and when the ledger disagrees', async () => {
		const lockedProviders = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
			accountProvider: jest.fn(async () => ({
				BTC: { available: '0', locked: '0.25', ledgerQuantity: '0.25', discrepancy: false },
			})),
		});
		let service = createWatchlistDecisionService(lockedProviders);
		let result = await service.explainDecisions(
			{ signals: [sellSignal()], accountMode: true },
			{ nowMs: NOW_MS },
		);
		expect(result.decisions[0].decision).toBe('wait');
		expect(blockingCodes(result.decisions[0])).toContain('INSUFFICIENT_AVAILABLE_INVENTORY');

		const discrepancyProviders = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
			accountProvider: jest.fn(async () => ({
				BTC: { available: '0.5', locked: '0', ledgerQuantity: '0.1', discrepancy: true },
			})),
		});
		service = createWatchlistDecisionService(discrepancyProviders);
		result = await service.explainDecisions(
			{ signals: [sellSignal()], accountMode: true },
			{ nowMs: NOW_MS },
		);
		expect(result.decisions[0].decision).toBe('wait');
		expect(blockingCodes(result.decisions[0])).toContain('LEDGER_DISCREPANCY');
		expect(result.decisions[0].account.ledgerDiscrepancy).toBe(true);
	});

	it('returns a partial wait when the quote is unavailable', async () => {
		const providers = okProviders({
			quoteProvider: jest.fn(async () => null),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);

		const [item] = result.decisions;
		expect(result.partial).toBe(true);
		expect(item.decision).toBe('wait');
		expect(blockingCodes(item)).toContain('QUOTE_UNAVAILABLE');
		expect(item.quote.price).toBeNull();
		expect(item.priceMovement.currentPrice).toBeNull();
		expect(item.priceMovement.percentChange).toBeNull();
		expect(item.priceMovement.direction).toBe('unknown');
	});

	it('keeps sparse history explicit without inventing expectancy', async () => {
		const providers = okProviders({
			historyProvider: jest.fn(async () => ({ sampleSize: 3, expectancyR: 0.9, horizon: '1D' })),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);

		const [item] = result.decisions;
		expect(item.decision).toBe('entry-review');
		expect(item.history.sampleSize).toBe(3);
		expect(item.history.expectancyR).toBeNull();
		expect(item.history.supported).toBe(false);
		expect(item.history.status).toBe('sparse');
		expect(codes(item)).toContain('SPARSE_HISTORY');
		expect(item.reasons.find((r) => r.code === 'SPARSE_HISTORY').blocking).toBe(false);
	});

	it('waits on supported negative expectancy and rejects incompatible horizons', async () => {
		const negative = createWatchlistDecisionService(okProviders({
			historyProvider: jest.fn(async () => ({ sampleSize: 40, expectancyR: -0.2, horizon: '1D' })),
		}));
		let result = await negative.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(result.decisions[0].decision).toBe('wait');
		expect(blockingCodes(result.decisions[0])).toContain('NEGATIVE_EXPECTANCY');

		const mismatched = createWatchlistDecisionService(okProviders({
			historyProvider: jest.fn(async () => ({ sampleSize: 40, expectancyR: 0.5, horizon: '1h' })),
		}));
		result = await mismatched.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(result.decisions[0].history.status).toBe('incompatible_horizon');
		expect(result.decisions[0].history.expectancyR).toBeNull();
		expect(codes(result.decisions[0])).toContain('INCOMPATIBLE_HORIZON');
	});

	it('preserves null expectancy as unavailable instead of fabricating zero (Codex P2)', async () => {
		for (const historyResult of [
			{ sampleSize: 40, expectancyR: null, horizon: '1D' },
			{ sampleSize: 40, horizon: '1D' },
		]) {
			const service = createWatchlistDecisionService(okProviders({
				historyProvider: jest.fn(async () => historyResult),
			}));
			const result = await service.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
			const [item] = result.decisions;
			expect(item.history.status).toBe('unavailable');
			expect(item.history.expectancyR).toBeNull();
			expect(item.history.supported).toBe(false);
			expect(codes(item)).toContain('HISTORY_UNAVAILABLE');
			expect(item.decision).toBe('entry-review');
		}
	});

	it('bases support on R-bearing observations, not total evaluated outcomes (Codex P2)', async () => {
		// 40 evaluated outcomes but only 1 R-bearing observation: the single
		// negative R value must stay sparse evidence, never supported wait.
		const service = createWatchlistDecisionService(okProviders({
			historyProvider: jest.fn(async () => ({ sampleSize: 1, expectancyR: -0.5, horizon: '1D' })),
		}));
		const result = await service.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		const [item] = result.decisions;
		expect(item.history.sampleSize).toBe(1);
		expect(item.history.status).toBe('sparse');
		expect(item.history.expectancyR).toBeNull();
		expect(item.decision).toBe('entry-review');
		expect(blockingCodes(item)).not.toContain('NEGATIVE_EXPECTANCY');
	});

	it('flags expired, stale, invalidated and target-reached setups as wait', async () => {
		const cases = [
			[buySignal({ expiresAt: '2026-09-01T11:30:00.000Z' }), 'EXPIRED'],
			[buySignal({ detectedAt: '2026-08-30T11:00:00.000Z', expiresAt: null }), 'STALE_SIGNAL'],
			[buySignal({ invalidationLevel: 103 }), 'INVALIDATED'],
		];
		for (const [signal, code] of cases) {
			const service = createWatchlistDecisionService(okProviders());
			// quote is 102 in okProviders
			const result = await service.explainDecisions({ signals: [signal] }, { nowMs: NOW_MS });
			expect(result.decisions[0].decision).toBe('wait');
			expect(blockingCodes(result.decisions[0])).toContain(code);
		}

		const targetService = createWatchlistDecisionService(okProviders({
			quoteProvider: jest.fn(async () => ({ price: 111, observedAt: NOW_ISO, source: 'binance' })),
		}));
		const targetResult = await targetService.explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);
		expect(targetResult.decisions[0].decision).toBe('wait');
		expect(blockingCodes(targetResult.decisions[0])).toContain('TARGET_ALREADY_REACHED');

		const staleQuoteService = createWatchlistDecisionService(okProviders({
			quoteProvider: jest.fn(async () => ({
				price: 102,
				observedAt: new Date(NOW_MS - 30 * 60 * 1000).toISOString(),
				source: 'binance',
			})),
		}));
		const staleResult = await staleQuoteService.explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);
		expect(staleResult.decisions[0].decision).toBe('wait');
		expect(blockingCodes(staleResult.decisions[0])).toContain('STALE_QUOTE');
	});

	it('flags conflicting opposite signals on the same key as wait', async () => {
		const providers = okProviders({
			quoteProvider: jest.fn(async () => ({ price: 98, observedAt: NOW_ISO, source: 'binance' })),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{
				signals: [
					buySignal({ signalId: 'sig-a', invalidationLevel: 95, targetLevel: 110 }),
					sellSignal({ signalId: 'sig-b' }),
				],
				accountMode: true,
			},
			{ nowMs: NOW_MS },
		);

		expect(result.summary.wait).toBe(2);
		for (const item of result.decisions) {
			expect(item.decision).toBe('wait');
			expect(blockingCodes(item)).toContain('CONFLICTING_SIGNAL');
		}
	});

	it('distinguishes provisional levels and missing levels', async () => {
		const provisional = createWatchlistDecisionService(okProviders());
		let result = await provisional.explainDecisions(
			{ signals: [buySignal({ levelsSource: 'derived-quote' })] },
			{ nowMs: NOW_MS },
		);
		expect(result.decisions[0].levels.levelsProvenance).toBe('provisional');
		expect(codes(result.decisions[0])).toContain('PROVISIONAL_LEVELS');
		expect(result.decisions[0].decision).toBe('entry-review');

		const missing = createWatchlistDecisionService(okProviders());
		result = await missing.explainDecisions(
			{ signals: [buySignal({ invalidationLevel: null, targetLevel: null, levelsSource: null })] },
			{ nowMs: NOW_MS },
		);
		expect(result.decisions[0].decision).toBe('wait');
		expect(blockingCodes(result.decisions[0])).toContain('MISSING_LEVELS');
		expect(result.decisions[0].levels.levelsProvenance).toBe('unknown');
		expect(result.decisions[0].levels.invalidation.price).toBeNull();
	});

	it('produces a stable decision revision that ignores insignificant quote noise', async () => {
		const build = (price) => createWatchlistDecisionService(okProviders({
			quoteProvider: jest.fn(async () => ({ price, observedAt: NOW_ISO, source: 'binance' })),
		}));
		const first = await build(100.1).explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);
		const repeated = await build(100.15).explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS + 60000 },
		);
		expect(repeated.decisions[0].decisionRevision).toBe(first.decisions[0].decisionRevision);

		const moved = await build(103).explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);
		expect(moved.decisions[0].decisionRevision).not.toBe(first.decisions[0].decisionRevision);
	});

	it('quantizes movement direction in the revision across the reference price (Codex P2)', async () => {
		const build = (price) => createWatchlistDecisionService(okProviders({
			quoteProvider: jest.fn(async () => ({ price, observedAt: NOW_ISO, source: 'binance' })),
		}));
		const below = await build(99.99).explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);
		const above = await build(100.01).explainDecisions(
			{ signals: [buySignal()] },
			{ nowMs: NOW_MS },
		);
		expect(below.decisions[0].priceMovement.direction).toBe('down');
		expect(above.decisions[0].priceMovement.direction).toBe('up');
		expect(below.decisions[0].decision).toBe(above.decisions[0].decision);
		expect(above.decisions[0].decisionRevision).toBe(below.decisions[0].decisionRevision);
	});

	it('orders exit-review before entry-review before wait, then expectancy', async () => {
		const providers = {
			quoteProvider: jest.fn(async ({ symbol }) => ({
				price: symbol === 'ETHUSDT' ? 98 : 102,
				observedAt: NOW_ISO,
				source: 'binance',
			})),
			historyProvider: jest.fn(async ({ symbol }) => (symbol === 'ETHUSDT'
				? { sampleSize: 30, expectancyR: 0.8, horizon: '1D' }
				: { sampleSize: 40, expectancyR: 0.2, horizon: '1D' })),
			accountProvider: jest.fn(async () => ({
				BTC: { available: '0.5', locked: '0', ledgerQuantity: '0.5', discrepancy: false },
				ETH: { available: '1', locked: '0', ledgerQuantity: '1', discrepancy: false },
			})),
		};
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{
				accountMode: true,
				signals: [
					buySignal({ signalId: 'entry' }),
					sellSignal({ signalId: 'exit', symbol: 'ETHUSDT', invalidationLevel: 105, targetLevel: 90 }),
					buySignal({ signalId: 'waited', symbol: 'SOLUSDT', invalidationLevel: null, targetLevel: null }),
				],
			},
			{ nowMs: NOW_MS },
		);

		expect(result.decisions.map((d) => d.signalId)).toEqual(['exit', 'entry', 'waited']);
		expect(result.decisions.map((d) => d.rank)).toEqual([1, 2, 3]);
		expect(typeof result.orderingExplanation).toBe('string');
		expect(result.orderingExplanation.length).toBeGreaterThan(0);
	});

	it('bounds and dedupes provider calls per distinct key', async () => {
		const providers = okProviders();
		const service = createWatchlistDecisionService(providers);
		await service.explainDecisions(
			{
				accountMode: true,
				signals: [
					buySignal({ signalId: 'one' }),
					buySignal({ signalId: 'two', detectedAt: '2026-09-01T11:30:00.000Z' }),
				],
			},
			{ nowMs: NOW_MS },
		);

		expect(providers.quoteProvider).toHaveBeenCalledTimes(1);
		expect(providers.historyProvider).toHaveBeenCalledTimes(1);
		expect(providers.accountProvider).toHaveBeenCalledTimes(1);
	});

	it('does not launch provider work when the request deadline is already aborted (Codex P2)', async () => {
		const providers = okProviders();
		const service = createWatchlistDecisionService(providers);
		const controller = new AbortController();
		controller.abort();
		const result = await service.explainDecisions(
			{ signals: [buySignal()], accountMode: true },
			{ nowMs: NOW_MS, signal: controller.signal },
		);

		expect(providers.quoteProvider).not.toHaveBeenCalled();
		expect(providers.historyProvider).not.toHaveBeenCalled();
		expect(providers.accountProvider).not.toHaveBeenCalled();
		expect(result.partial).toBe(true);
		const [item] = result.decisions;
		expect(item.decision).toBe('wait');
		expect(blockingCodes(item)).toContain('QUOTE_UNAVAILABLE');
		expect(codes(item)).toContain('HISTORY_UNAVAILABLE');
		// BUY does not need holdings, so unavailable account access is advisory.
		expect(codes(item)).toContain('ACCOUNT_ACCESS_UNAVAILABLE');
		expect(item.reasons.find((r) => r.code === 'ACCOUNT_ACCESS_UNAVAILABLE').blocking).toBe(false);
	});

	it('stops subsequent phases when the deadline aborts during history scans (Codex P2)', async () => {
		const controller = new AbortController();
		const providers = okProviders({
			historyProvider: jest.fn(async ({ signal }) => {
				// The signal must be threaded into the provider itself.
				expect(signal).toBe(controller.signal);
				controller.abort();
				const abortError = new Error('aborted');
				abortError.name = 'AbortError';
				throw abortError;
			}),
		});
		const service = createWatchlistDecisionService(providers);
		const result = await service.explainDecisions(
			{ signals: [sellSignal()], accountMode: true },
			{ nowMs: NOW_MS, signal: controller.signal },
		);

		expect(providers.quoteProvider).toHaveBeenCalledTimes(1);
		expect(providers.accountProvider).not.toHaveBeenCalled();
		const [item] = result.decisions;
		expect(item.history.status).toBe('unavailable');
		// A SELL whose account phase never ran because the deadline fired
		// mid-history must block as unavailable account access.
		expect(blockingCodes(item)).toContain('ACCOUNT_ACCESS_UNAVAILABLE');
	});

	it('forwards the deadline signal to the outcomes summarizer (Codex P2)', async () => {
		const controller = new AbortController();
		const summarizeOutcomes = jest.fn(async () => ({
			windows: { '1D': { bySide: { BUY: { totalSignals: 40, expectancySampleCount: 40, expectancyR: 0.35 } } } },
		}));
		const providers = createDefaultProviders({ summarizeOutcomes, outcomesEnabled: () => true });
		await providers.historyProvider({
			symbol: 'BTCUSDT', exchange: 'BINANCE', setupType: 'breakout', side: 'BUY', horizon: '1D', signal: controller.signal,
		});
		expect(summarizeOutcomes).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }));
	});

	it('validates request shape strictly', async () => {
		const service = createWatchlistDecisionService(okProviders());
		expect(MIN_SUPPORTED_HISTORY_SAMPLE).toBeGreaterThan(1);

		expect(() => validateWatchlistDecisionRequest({})).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
		expect(() => validateWatchlistDecisionRequest({ signals: [] })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
		expect(() => validateWatchlistDecisionRequest({ signals: [buySignal({ side: 'HOLD' })] })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
		expect(() => validateWatchlistDecisionRequest({ signals: [buySignal({ signalId: 'x' }), buySignal({ signalId: 'x' })] })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
		expect(() => validateWatchlistDecisionRequest({ signals: [buySignal()], accountMode: 'yes' })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
		expect(() => validateWatchlistDecisionRequest({ signals: [buySignal()], horizon: '2h' })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));

		const tooMany = Array.from({ length: MAX_SIGNALS + 1 }, (_, i) => buySignal({ signalId: `s${i}` }));
		expect(() => validateWatchlistDecisionRequest({ signals: tooMany })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));

		await expect(service.explainDecisions({ signals: [] }, { nowMs: NOW_MS }))
			.rejects.toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
	});
});

describe('default watchlist providers', () => {
	it('fetches Binance quotes through the mark-price provider and misses cleanly', async () => {
		const providers = createDefaultProviders({
			fetchMarkPrices: jest.fn(async () => ({ BTCUSDT: '102.5' })),
		});
		await expect(providers.quoteProvider({ symbol: 'BTCUSDT', exchange: 'BINANCE' }))
			.resolves.toEqual(expect.objectContaining({ price: 102.5, source: 'binance' }));
		await expect(providers.quoteProvider({ symbol: 'ETHUSDT', exchange: 'BINANCE' }))
			.resolves.toBeNull();
	});

	it('uses the equity quote provider only for supported venues', async () => {
		const getEquityQuote = jest.fn(async () => ({ price: 10, datetime: '2026-09-01 12:00:00' }));
		const providers = createDefaultProviders({
			getEquityQuote,
			isSupportedEquityExchange: (exchange) => exchange === 'NASDAQ',
		});
		await expect(providers.quoteProvider({ symbol: 'AAPL', exchange: 'NASDAQ' }))
			.resolves.toEqual(expect.objectContaining({ price: 10, source: 'twelve-data' }));
		await expect(providers.quoteProvider({ symbol: 'USDCLP', exchange: 'FX_IDC' }))
			.resolves.toBeNull();
		expect(getEquityQuote).toHaveBeenCalledTimes(1);
	});

	it('maps history to the matching side bucket at the requested horizon', async () => {
		const summarizeOutcomes = jest.fn(async () => ({
			windows: {
				'1D': {
					bySide: {
						BUY: { totalSignals: 40, expectancySampleCount: 9, expectancyR: 0.35 },
						SELL: { totalSignals: 12, expectancySampleCount: 12, expectancyR: -0.1 },
					},
				},
			},
		}));
		const providers = createDefaultProviders({ summarizeOutcomes, outcomesEnabled: () => true });
		await expect(providers.historyProvider({
			symbol: 'BTCUSDT', exchange: 'BINANCE', setupType: 'breakout', side: 'SELL', horizon: '1D',
		})).resolves.toEqual({ sampleSize: 12, expectancyR: -0.1, horizon: '1D' });
		// Support counts R-bearing observations only: 40 evaluated outcomes
		// with 9 expectancy samples must report 9, not 40 (Codex P2).
		await expect(providers.historyProvider({
			symbol: 'BTCUSDT', exchange: 'BINANCE', setupType: 'breakout', side: 'BUY', horizon: '1D',
		})).resolves.toEqual({ sampleSize: 9, expectancyR: 0.35, horizon: '1D' });
		expect(summarizeOutcomes).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT', exchange: 'BINANCE', setupType: 'breakout', window: '1D',
		}));

		const disabled = createDefaultProviders({ outcomesEnabled: () => false });
		await expect(disabled.historyProvider({ symbol: 'BTCUSDT', side: 'BUY', horizon: '1D' }))
			.resolves.toBeNull();
	});

	it('distinguishes Spot inventory from ledger-implied quantity', async () => {
		const fill = {
			environment: 'testnet', symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT',
			side: 'BUY', price: '100', qty: '0.5', quoteQty: '50', commission: '0',
			commissionAsset: 'USDT', commissionQuote: '0', binanceOrderId: '1', clientOrderId: 'c1',
			alertId: null, origin: 'manual', filledAt: '2026-09-01T10:00:00.000Z', tradeId: 1,
		};
		const providers = createDefaultProviders({
			getBalances: jest.fn(async () => ({ balances: [{ asset: 'BTC', free: '1', locked: '0' }] })),
			listFills: jest.fn(async () => ({ fills: [fill] })),
		});
		await expect(providers.accountProvider()).resolves.toEqual({
			BTC: { available: '1', locked: '0', ledgerQuantity: '0.5', discrepancy: true },
			USDT: { available: null, locked: null, ledgerQuantity: '0', discrepancy: null },
		});

		const bothDown = createDefaultProviders({
			getBalances: jest.fn(async () => { throw new Error('down'); }),
			listFills: jest.fn(async () => { throw new Error('down'); }),
		});
		await expect(bothDown.accountProvider()).resolves.toBeNull();
	});

	it('groups ledger positions by resolved base asset for ETHBTC pairs (Codex P2)', async () => {
		const fill = {
			environment: 'testnet', symbol: 'ETHBTC', baseAsset: 'ETH', quoteAsset: 'BTC',
			side: 'BUY', price: '0.05', qty: '2', quoteQty: '0.1', commission: '0',
			commissionAsset: 'BTC', commissionQuote: '0', binanceOrderId: '1', clientOrderId: 'c1',
			alertId: null, origin: 'manual', filledAt: '2026-09-01T10:00:00.000Z', tradeId: 9,
		};
		const providers = createDefaultProviders({
			getBalances: jest.fn(async () => ({ balances: [{ asset: 'ETH', free: '2', locked: '0' }] })),
			listFills: jest.fn(async () => ({ fills: [fill] })),
		});
		await expect(providers.accountProvider()).resolves.toEqual({
			BTC: { available: null, locked: null, ledgerQuantity: '0', discrepancy: null },
			ETH: { available: '2', locked: '0', ledgerQuantity: '2', discrepancy: false },
		});
	});

	it('reconciles ledger inventory per base asset across pairs (Codex P2)', async () => {
		const baseFill = {
			environment: 'testnet', baseAsset: 'ETH', side: 'BUY', price: '100', commission: '0',
			commissionAsset: 'USDT', commissionQuote: '0', binanceOrderId: '1', clientOrderId: 'c1',
			alertId: null, origin: 'manual', filledAt: '2026-09-01T10:00:00.000Z',
		};
		const providers = createDefaultProviders({
			getBalances: jest.fn(async () => ({ balances: [{ asset: 'ETH', free: '1', locked: '0' }] })),
			listFills: jest.fn(async () => ({
				fills: [
					{ ...baseFill, symbol: 'ETHUSDT', quoteAsset: 'USDT', qty: '2', quoteQty: '200', tradeId: 1 },
					{ ...baseFill, symbol: 'ETHBTC', quoteAsset: 'BTC', side: 'SELL', price: '0.05', qty: '1', quoteQty: '0.05', tradeId: 2, filledAt: '2026-09-01T11:00:00.000Z' },
				],
			})),
		});
		// Per-symbol FIFO would keep the 2 ETHUSDT lot open and falsely
		// report a discrepancy against the correct 1 ETH Spot balance.
		await expect(providers.accountProvider()).resolves.toEqual({
			BTC: { available: null, locked: null, ledgerQuantity: '0.05', discrepancy: null },
			ETH: { available: '1', locked: '0', ledgerQuantity: '1', discrepancy: false },
			USDT: { available: null, locked: null, ledgerQuantity: '0', discrepancy: null },
		});
	});

	it('nets commissions and quote-currency spends per asset (Codex P2)', async () => {
		const commissionFill = {
			environment: 'testnet', symbol: 'ETHUSDT', baseAsset: 'ETH', quoteAsset: 'USDT',
			side: 'BUY', price: '100', qty: '1', quoteQty: '100', commission: '0.001',
			commissionAsset: 'ETH', commissionQuote: '0.1', binanceOrderId: '1', clientOrderId: 'c1',
			alertId: null, origin: 'manual', filledAt: '2026-09-01T10:00:00.000Z', tradeId: 1,
		};
		const commissionProviders = createDefaultProviders({
			getBalances: jest.fn(async () => ({ balances: [{ asset: 'ETH', free: '0.999', locked: '0' }] })),
			listFills: jest.fn(async () => ({ fills: [commissionFill] })),
		});
		// Gross qty 1 minus the 0.001 ETH commission charged in ETH.
		await expect(commissionProviders.accountProvider()).resolves.toEqual(expect.objectContaining({
			ETH: { available: '0.999', locked: '0', ledgerQuantity: '0.999', discrepancy: false },
		}));

		const quoteSpendFill = (overrides) => ({
			environment: 'testnet', commission: '0', commissionQuote: '0',
			binanceOrderId: '1', clientOrderId: 'c1', alertId: null, origin: 'manual',
			filledAt: '2026-09-01T10:00:00.000Z', ...overrides,
		});
		const quoteProviders = createDefaultProviders({
			getBalances: jest.fn(async () => ({
				balances: [
					{ asset: 'BTC', free: '0', locked: '0' },
					{ asset: 'ETH', free: '1', locked: '0' },
				],
			})),
			listFills: jest.fn(async () => ({
				fills: [
					quoteSpendFill({ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', side: 'BUY', price: '100', qty: '0.05', quoteQty: '5', commissionAsset: 'USDT', tradeId: 1 }),
					quoteSpendFill({ symbol: 'ETHBTC', baseAsset: 'ETH', quoteAsset: 'BTC', side: 'BUY', price: '0.05', qty: '1', quoteQty: '0.05', commissionAsset: 'BTC', tradeId: 2, filledAt: '2026-09-01T11:00:00.000Z' }),
				],
			})),
		});
		// Spending the 0.05 BTC on ETHBTC must bring BTC ledger quantity to 0.
		await expect(quoteProviders.accountProvider()).resolves.toEqual(expect.objectContaining({
			BTC: { available: '0', locked: '0', ledgerQuantity: '0', discrepancy: false },
			ETH: { available: '1', locked: '0', ledgerQuantity: '1', discrepancy: false },
		}));
	});

	it('treats a truncated ledger scan as unavailable evidence, not a discrepancy (Codex P2)', async () => {
		const fill = {
			environment: 'testnet', symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT',
			side: 'BUY', price: '100', qty: '1', quoteQty: '100', commission: '0',
			commissionAsset: 'USDT', commissionQuote: '0', binanceOrderId: '1', clientOrderId: 'c1',
			alertId: null, origin: 'manual', filledAt: '2026-09-01T10:00:00.000Z', tradeId: 1,
		};
		const providers = createDefaultProviders({
			getBalances: jest.fn(async () => ({ balances: [{ asset: 'BTC', free: '0.5', locked: '0' }] })),
			// Scan cap hit: only the oldest prefix is returned, so FIFO
			// quantities from it must not be asserted against Spot balances.
			listFills: jest.fn(async () => ({ fills: [fill], scanTruncated: true, maxScan: 5000 })),
		});
		await expect(providers.accountProvider()).resolves.toEqual({
			BTC: { available: '0.5', locked: '0', ledgerQuantity: null, discrepancy: null },
		});
	});
});

describe('watchlist decision quote timestamp provenance (#1772)', () => {
	it.each([
		[undefined, null],
		[null, null],
		['', null],
		['invalid', 'invalid'],
		['2026-09-01 12:00:00', '2026-09-01 12:00:00'],
	])('blocks missing, invalid, or timezone-naive observedAt (%s) without fabricating observedAt', async (observedAt, expectedRaw) => {
		const service = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({ price: 102, source: 'twelve-data', observedAt }),
		}));
		const { decisions: [item] } = await service.explainDecisions({ signals: [buySignal({ exchange: 'NASDAQ', symbol: 'AAPL' })] }, { nowMs: NOW_MS });
		expect(item.decision).toBe('wait');
		expect(blockingCodes(item)).toContain('QUOTE_TIME_UNTRUSTED');
		expect(item.quote.observedAt).toBeNull();
		expect(item.evidence.quoteObservedAt).toBeNull();
		expect(item.quote.observedAtRaw).toBe(expectedRaw);
		expect(item.quote.timestampSource).toBe('unknown');
	});

	it('blocks quotes dated beyond acceptable future clock skew (> 60s)', async () => {
		const futureIso = new Date(NOW_MS + 61 * 1000).toISOString();
		const service = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({ price: 102, source: 'test', observedAt: futureIso }),
		}));
		const { decisions: [item] } = await service.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(item.decision).toBe('wait');
		expect(blockingCodes(item)).toContain('QUOTE_TIME_UNTRUSTED');
		expect(item.quote.observedAt).toBe(futureIso);
	});

	it('allows quotes within acceptable future clock skew (<= 60s)', async () => {
		const slightFutureIso = new Date(NOW_MS + 30 * 1000).toISOString();
		const service = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({ price: 102, source: 'test', observedAt: slightFutureIso }),
		}));
		const { decisions: [item] } = await service.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(item.decision).toBe('entry-review');
		expect(blockingCodes(item)).toEqual([]);
		expect(item.quote.observedAt).toBe(slightFutureIso);
	});

	it('labels default Binance mark-price receipt time without fabricating observedAt', async () => {
		const providers = createDefaultProviders({
			fetchMarkPrices: jest.fn(async () => ({ BTCUSDT: '102.50' })),
		});
		const quote = await providers.quoteProvider({ symbol: 'BTCUSDT', exchange: 'BINANCE' });
		expect(quote.price).toBe(102.5);
		expect(quote.observedAt).toBeNull();
		expect(quote.observedAtRaw).toBeNull();
		expect(quote.timestampSource).toBe('receipt');
		expect(quote.source).toBe('binance');
		expect(quote.isMarketOpen).toBeNull();
		expect(Number.isFinite(Date.parse(quote.fetchedAt))).toBe(true);

		const service = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({ ...quote, fetchedAt: NOW_ISO }),
		}));
		const { decisions: [item] } = await service.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(item.decision).toBe('entry-review');
		expect(item.quote.observedAt).toBeNull();
		expect(item.evidence.quoteObservedAt).toBeNull();
		expect(item.quote.fetchedAt).toBe(NOW_ISO);
		expect(item.quote.timestampSource).toBe('receipt');
	});

	it('blocks stale or future-dated receipt timestamps on receipt-sourced quotes', async () => {
		const staleReceipt = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({
				price: 102,
				source: 'binance',
				observedAt: null,
				fetchedAt: new Date(NOW_MS - 6 * 60 * 1000).toISOString(),
				timestampSource: 'receipt',
			}),
		}));
		const { decisions: [staleItem] } = await staleReceipt.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(staleItem.decision).toBe('wait');
		expect(blockingCodes(staleItem)).toContain('STALE_QUOTE');

		const futureReceipt = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({
				price: 102,
				source: 'binance',
				observedAt: null,
				fetchedAt: new Date(NOW_MS + 2 * 60 * 1000).toISOString(),
				timestampSource: 'receipt',
			}),
		}));
		const { decisions: [futureItem] } = await futureReceipt.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(futureItem.decision).toBe('wait');
		expect(blockingCodes(futureItem)).toContain('QUOTE_TIME_UNTRUSTED');
	});

	it('preserves equity provenance, market state, and unknown/naive datetime handling in default adapter', async () => {
		const getEquityQuote = jest.fn()
			.mockResolvedValueOnce({ price: 180.5, datetime: null, isMarketOpen: false })
			.mockResolvedValueOnce({ price: 181, datetime: '2026-09-01 11:59:00', isMarketOpen: true })
			.mockResolvedValueOnce({ price: 182, datetime: '2026-09-01T08:00:00-04:00', isMarketOpen: true });
		const providers = createDefaultProviders({
			isSupportedEquityExchange: () => true,
			getEquityQuote,
		});

		const undated = await providers.quoteProvider({ symbol: 'AAPL', exchange: 'NASDAQ' });
		expect(undated).toEqual(expect.objectContaining({
			price: 180.5,
			observedAt: null,
			observedAtRaw: null,
			timestampSource: 'unknown',
			source: 'twelve-data',
			isMarketOpen: false,
		}));

		const naive = await providers.quoteProvider({ symbol: 'AAPL', exchange: 'NASDAQ' });
		expect(naive).toEqual(expect.objectContaining({
			price: 181,
			observedAt: null,
			observedAtRaw: '2026-09-01 11:59:00',
			timestampSource: 'unknown',
			source: 'twelve-data',
			isMarketOpen: true,
		}));

		const explicit = await providers.quoteProvider({ symbol: 'AAPL', exchange: 'NASDAQ' });
		expect(explicit).toEqual(expect.objectContaining({
			price: 182,
			observedAt: '2026-09-01T12:00:00.000Z',
			observedAtRaw: '2026-09-01T08:00:00-04:00',
			timestampSource: 'provider',
			source: 'twelve-data',
			isMarketOpen: true,
		}));
	});

	it('respects explicit unknown/malformed receipt timestampSource and preserves observedAtRaw on invalid Date', async () => {
		const explicitUnknown = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({
				price: 102,
				source: 'test',
				observedAt: NOW_ISO,
				timestampSource: 'unknown',
			}),
		}));
		const { decisions: [unknownItem] } = await explicitUnknown.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(unknownItem.decision).toBe('wait');
		expect(unknownItem.quote.timestampSource).toBe('unknown');
		expect(blockingCodes(unknownItem)).toContain('QUOTE_TIME_UNTRUSTED');

		const malformedReceipt = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({
				price: 102,
				source: 'binance',
				observedAt: NOW_ISO,
				fetchedAt: null,
				timestampSource: 'receipt',
			}),
		}));
		const { decisions: [receiptItem] } = await malformedReceipt.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(receiptItem.decision).toBe('wait');
		expect(receiptItem.quote.timestampSource).toBe('unknown');
		expect(blockingCodes(receiptItem)).toContain('QUOTE_TIME_UNTRUSTED');

		const invalidDateWithRaw = createWatchlistDecisionService(okProviders({
			quoteProvider: async () => ({
				price: 102,
				source: 'test',
				observedAt: new Date('invalid'),
				observedAtRaw: '2026-09-01 12:00:00',
			}),
		}));
		const { decisions: [rawItem] } = await invalidDateWithRaw.explainDecisions({ signals: [buySignal()] }, { nowMs: NOW_MS });
		expect(rawItem.decision).toBe('wait');
		expect(rawItem.quote.observedAt).toBeNull();
		expect(rawItem.quote.observedAtRaw).toBe('2026-09-01 12:00:00');
		expect(blockingCodes(rawItem)).toContain('QUOTE_TIME_UNTRUSTED');
	});
});
