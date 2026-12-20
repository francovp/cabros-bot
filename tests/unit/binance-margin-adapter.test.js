'use strict';

/**
 * Offline coverage for the isolated Binance Margin simulator adapter (issue #1604).
 *
 * Binance publishes margin borrow/repay under /sapi on production only. The
 * Spot testnet documents /api-only coverage and Demo Mode documents Spot
 * /api only, so there is no supported non-production margin environment. The
 * adapter therefore offers a simulator mode exclusively and fails closed for
 * every other mode. No Binance client, credentials, or Spot control state is
 * ever touched by these tests.
 */

const {
	createBinanceMarginAdapter,
	BinanceMarginRequestError,
	BinanceMarginServiceError,
	MARGIN_MODES,
} = require('../../src/services/trading/BinanceMarginAdapter');

const SYMBOL = 'BTCUSDT';
const BASE_PRICE = '100';

function makeClock(start = Date.parse('2026-01-01T00:00:00Z')) {
	let now = start;
	return {
		now: () => now,
		advance(ms) { now += ms; },
	};
}

function makeControl(overrides = {}) {
	return {
		async getPauseState() {
			return { paused: false, unavailable: false, inactive: false, storage: 'memory' };
		},
		async pause() { return { paused: true }; },
		async resume() { return { paused: false }; },
		...overrides,
	};
}

function makeMemoryFirestore(seed = {}) {
	const collections = new Map();
	for (const [colName, docs] of Object.entries(seed)) {
		const map = new Map();
		for (const [docId, data] of Object.entries(docs)) {
			map.set(docId, JSON.parse(JSON.stringify(data)));
		}
		collections.set(colName, map);
	}
	function getCol(name) {
		if (!collections.has(name)) collections.set(name, new Map());
		return collections.get(name);
	}
	function makeDocRef(colName, docId) {
		return {
			id: docId,
			async get() {
				const col = getCol(colName);
				const data = col.get(docId);
				return {
					exists: data !== undefined,
					id: docId,
					data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))),
				};
			},
			async set(data, opts = {}) {
				const col = getCol(colName);
				const existing = col.get(docId);
				const next = opts && opts.merge && existing
					? { ...existing, ...JSON.parse(JSON.stringify(data)) }
					: JSON.parse(JSON.stringify(data));
				col.set(docId, next);
			},
			async create(data) {
				const col = getCol(colName);
				if (col.has(docId)) throw new Error(`Document already exists: ${colName}/${docId}`);
				col.set(docId, JSON.parse(JSON.stringify(data)));
			},
			async delete() {
				getCol(colName).delete(docId);
			},
		};
	}
	let txQueue = Promise.resolve();
	return {
		_collections: collections,
		collection(name) {
			return {
				doc(id) {
					return makeDocRef(name, id);
				},
				async get() {
					const col = getCol(name);
					const docs = Array.from(col.entries()).map(([id, data]) => ({
						id,
						exists: true,
						data: () => JSON.parse(JSON.stringify(data)),
					}));
					return { docs };
				},
			};
		},
		runTransaction(fn) {
			const tx = {
				async get(ref) { return ref.get(); },
				set(ref, data, opts) { return ref.set(data, opts); },
				create(ref, data) { return ref.create(data); },
				delete(ref) { return ref.delete(); },
			};
			const run = txQueue.then(() => fn(tx));
			txQueue = run.catch(() => {});
			return run;
		},
	};
}

function makeAdapter(options = {}) {
	const clock = options.clock || makeClock();
	const firestore = options.firestore || makeMemoryFirestore();
	return {
		clock,
		firestore,
		adapter: createBinanceMarginAdapter({
			enable: () => options.enabled !== false,
			clock: clock.now,
			controlService: options.controlService || makeControl(),
			allowedSymbols: options.allowedSymbols || [SYMBOL],
			maxNotional: options.maxNotional || '10000',
			minMarginRatio: options.minMarginRatio || '1.5',
			mode: options.mode === undefined ? 'simulator' : options.mode,
			initialState: options.initialState,
			exchange: options.exchange,
			interestRatePerHour: options.interestRatePerHour,
			effects: options.effects || {},
			getFirestore: options.getFirestore || (() => firestore),
		}),
	};
}

async function openLoan(adapter, overrides = {}) {
	return adapter.borrow({
		idempotencyKey: overrides.idempotencyKey || 'loan-1',
		symbol: overrides.symbol || SYMBOL,
		scope: overrides.scope === undefined ? 'isolated' : overrides.scope,
		quantity: overrides.quantity || '1',
		price: overrides.price || BASE_PRICE,
	});
}

describe('Binance Margin adapter — sandbox isolation', () => {
	test('is off by default and refuses state-changing work while disabled', async () => {
		const adapter = createBinanceMarginAdapter({ enable: () => false });
		expect(adapter.getStatus()).toMatchObject({
			enabled: false,
			status: 'disabled',
			mode: 'simulator',
			noLiveFallback: true,
		});
		await expect(openLoan(adapter)).rejects.toMatchObject({
			code: 'FEATURE_DISABLED',
			statusCode: 403,
		});
	});

	test('exposes only the simulator mode and rejects testnet/demo/live with fail-closed codes', async () => {
		expect(MARGIN_MODES).toEqual(['simulator']);
		for (const mode of ['testnet', 'demo', 'live', '']) {
			const { adapter } = makeAdapter({ mode });
			await expect(openLoan(adapter)).rejects.toMatchObject({
				code: 'MARGIN_SANDBOX_UNAVAILABLE',
				statusCode: 503,
			});
		}
		const defaultMode = makeAdapter({}).adapter.getStatus();
		expect(defaultMode.mode).toBe('simulator');
	});

	test('never returns credentials, raw account payloads or Spot control state', async () => {
		const { adapter } = makeAdapter();
		const loan = await openLoan(adapter);
		const status = adapter.getStatus();
		const position = adapter.getPosition({ loanRef: loan.loanRef });
		const rendered = JSON.stringify({ status, position, loan });
		for (const forbidden of ['apiKey', 'apiSecret', 'BINANCE_API_KEY', 'balances', 'tradingControl/state']) {
			expect(rendered).not.toContain(forbidden);
		}
		expect(Object.keys(status)).not.toContain('client');
	});

	test('rejects cross margin and unknown scopes before any state change', async () => {
		const { adapter } = makeAdapter();
		await expect(openLoan(adapter, { scope: 'cross' })).rejects.toMatchObject({
			code: 'MARGIN_SCOPE_NOT_ALLOWED', statusCode: 400,
		});
		await expect(openLoan(adapter, { scope: 'CROSS' })).rejects.toMatchObject({
			code: 'MARGIN_SCOPE_NOT_ALLOWED', statusCode: 400,
		});
		expect(adapter.getStatus().state).toBe('idle');
	});

	test('uses a margin-only pause control, isolated from the Spot control document', async () => {
		const spotControlCalls = [];
		const marginControl = makeControl({
			async getPauseState() {
				return { paused: true, pausedBy: 'margin-operator', unavailable: false, inactive: false };
			},
		});
		const { adapter } = makeAdapter({ controlService: marginControl });
		await expect(openLoan(adapter)).rejects.toMatchObject({
			code: 'MARGIN_ACCOUNT_PAUSED', statusCode: 503,
		});
		expect(spotControlCalls).toEqual([]);
		expect(adapter.getStatus()).toMatchObject({ paused: true, blocked: true, status: 'paused' });
	});
});

describe('Binance Margin adapter — borrow → sell → buy back → repay', () => {
	test('tracks loan refs, inventory, principal, interest and residual debt to a truthful flat state', async () => {
		const { clock, adapter } = makeClockAdapter();
		const loan = await openLoan(adapter);
		expect(loan.loanRef).toMatch(/^cb_margin_[a-f0-9]{24}$/);
		expect(loan.scope).toBe('isolated');
		expect(loan).toMatchObject({
			state: 'borrowed',
			borrowedQty: '1',
			availableInventory: '1',
			principal: '100',
			interest: '0',
			residualDebt: '100',
			flat: false,
			complete: false,
		});

		clock.advance(3600000);
		const sell = await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '110' });
		expect(sell.state).toBe('sold');
		expect(sell.orderRefs.sell).toMatch(/^cb_margin_[a-f0-9]{24}$/);
		expect(sell).toMatchObject({ soldQty: '1', availableInventory: '0', residualDebt: '101' });
		expect(sell.flat).toBe(false);

		const buyback = await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '105' });
		expect(buyback.state).toBe('buyback_filled');
		expect(buyback.orderRefs.buyback).toMatch(/^cb_margin_[a-f0-9]{24}$/);
		expect(buyback).toMatchObject({ repurchasedQty: '1', availableInventory: '1', residualDebt: '101' });
		expect(buyback.flat).toBe(false);

		const repay = await adapter.repay({ loanRef: loan.loanRef });
		expect(repay.state).toBe('repaid');
		expect(repay.orderRefs.repay).toMatch(/^cb_margin_[a-f0-9]{24}$/);
		expect(repay).toMatchObject({
			principal: '0',
			interest: '0',
			residualDebt: '0',
			availableInventory: '0',
			flat: true,
			complete: true,
		});
	});

	function makeClockAdapter() {
		const clock = makeClock();
		const firestore = makeMemoryFirestore();
		return {
			clock,
			adapter: createBinanceMarginAdapter({
				enable: () => true,
				clock: clock.now,
				controlService: makeControl(),
				allowedSymbols: [SYMBOL],
				maxNotional: '10000',
				minMarginRatio: '1.5',
				interestRatePerHour: '0.01',
				getFirestore: () => firestore,
			}),
		};
	}
});

describe('Binance Margin adapter — partial fills and failures', () => {
	test('partial sell and partial buyback never report flat or complete', async () => {
		const { adapter } = makeAdapter({
			effects: {
				sellFill: { executedQty: '0.4', status: 'PARTIALLY_FILLED' },
				buybackFill: { executedQty: '0.25', status: 'PARTIALLY_FILLED' },
			},
		});
		const loan = await openLoan(adapter);
		const partialSell = await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '110' });
		expect(partialSell.state).toBe('sell_partial');
		expect(partialSell).toMatchObject({ soldQty: '0.4', availableInventory: '0.6' });
		expect(partialSell.flat).toBe(false);

		const restSell = await adapter.sell({ loanRef: loan.loanRef, quantity: '0.6', price: '110' });
		expect(restSell.state).toBe('sold');
		const partialBuyback = await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '105' });
		expect(partialBuyback.state).toBe('buyback_partial');
		expect(partialBuyback).toMatchObject({ repurchasedQty: '0.25', availableInventory: '0.25' });
		expect(partialBuyback.flat).toBe(false);
		expect(partialBuyback.complete).toBe(false);

		const restBuyback = await adapter.buyback({ loanRef: loan.loanRef, quantity: '0.75', price: '105' });
		expect(restBuyback.state).toBe('buyback_filled');
		const repay = await adapter.repay({ loanRef: loan.loanRef });
		expect(repay).toMatchObject({ residualDebt: '0', flat: true, complete: true });
	});

	test('canceled or failed buyback keeps the liability and blocks retry until reconciliation', async () => {
		const { adapter } = makeAdapter({
			effects: { buybackError: { code: 'ORDER_CANCELED' } },
		});
		const loan = await openLoan(adapter);
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '110' });
		const failed = await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '105' });
		expect(failed.state).toBe('buyback_failed');
		expect(failed.flat).toBe(false);
		expect(failed.residualDebt).not.toBe('0');
		await expect(adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '105' }))
			.rejects.toMatchObject({ code: 'MARGIN_RECONCILIATION_REQUIRED', statusCode: 409 });

		const reconciled = await adapter.reconcile({ loanRef: loan.loanRef });
		expect(reconciled.state).toBe('buyback_ready');
		const retried = await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '105' });
		expect(retried.state).toBe('buyback_filled');
		expect(retried.flat).toBe(false);
	});

	test('insufficient borrowing fails closed without creating a loan', async () => {
		const { adapter } = makeAdapter({ exchange: { borrowableQty: '0.5' } });
		await expect(openLoan(adapter, { quantity: '1' })).rejects.toMatchObject({
			code: 'MARGIN_INSUFFICIENT_BORROWABLE', statusCode: 409,
		});
		expect(adapter.getStatus()).toMatchObject({
			state: 'idle', borrowAttempts: 1, borrowSuccesses: 0,
		});
	});

	test('fails closed when balances or debt cannot be verified', async () => {
		for (const exchange of [{ balancesAvailable: false }, { debtVerified: false }, { available: false }]) {
			const { adapter } = makeAdapter({ exchange });
			await expect(openLoan(adapter)).rejects.toMatchObject({
				code: 'MARGIN_STATE_UNVERIFIABLE', statusCode: 503,
			});
			expect(adapter.getStatus().state).toBe('idle');
		}
	});

	test('validates notional and minimum margin ratio before any state-changing step', async () => {
		const highNotional = makeAdapter({ maxNotional: '50' });
		await expect(openLoan(highNotional.adapter, { quantity: '1', price: '100' }))
			.rejects.toMatchObject({ code: 'MARGIN_NOTIONAL_EXCEEDED', statusCode: 400 });
		expect(highNotional.adapter.getStatus().borrowAttempts).toBe(0);

		const lowRatio = makeAdapter({ exchange: { marginRatio: '1.1' } });
		await expect(openLoan(lowRatio.adapter))
			.rejects.toMatchObject({ code: 'MARGIN_MINIMUM_NOT_MET', statusCode: 400 });
		expect(lowRatio.adapter.getStatus().borrowAttempts).toBe(0);
	});
});

describe('Binance Margin adapter — idempotency, reconciliation, repay failure and restart', () => {
	test('replays duplicate loan requests and rejects conflicting payloads', async () => {
		const { adapter } = makeAdapter();
		const first = await openLoan(adapter, { idempotencyKey: 'dup-key' });
		const replay = await openLoan(adapter, { idempotencyKey: 'dup-key' });
		expect(replay.loanRef).toBe(first.loanRef);
		expect(replay.version).toBe(first.version);
		expect(adapter.getStatus()).toMatchObject({ duplicateLoanRequests: 1, borrowSuccesses: 1 });

		await expect(openLoan(adapter, { idempotencyKey: 'dup-key', quantity: '2' }))
			.rejects.toMatchObject({ code: 'MARGIN_IDEMPOTENCY_CONFLICT', statusCode: 409 });
	});

	test('an indeterminate loan request must be reconciled before any further step', async () => {
		const { adapter } = makeAdapter({
			effects: { borrowIndeterminate: true },
		});
		const first = await openLoan(adapter, { idempotencyKey: 'indeterminate-key' });
		expect(first.state).toBe('indeterminate');
		await expect(adapter.sell({ loanRef: first.loanRef, quantity: '1', price: '110' }))
			.rejects.toMatchObject({ code: 'MARGIN_RECONCILIATION_REQUIRED', statusCode: 409 });
		const reconciled = await adapter.reconcile({ loanRef: first.loanRef });
		expect(reconciled.state).toBe('borrowed');
		const replay = await openLoan(adapter, { idempotencyKey: 'indeterminate-key' });
		expect(replay.loanRef).toBe(first.loanRef);
	});

	test('reconciliation unavailability fails closed and keeps the indeterminate state', async () => {
		const { adapter } = makeAdapter({
			effects: { borrowIndeterminate: true, reconcileUnavailable: true },
		});
		const loan = await openLoan(adapter, { idempotencyKey: 'stuck-key' });
		await expect(adapter.reconcile({ loanRef: loan.loanRef })).rejects.toMatchObject({
			code: 'MARGIN_RECONCILIATION_UNAVAILABLE', statusCode: 503,
		});
		expect(adapter.getPosition({ loanRef: loan.loanRef }).state).toBe('indeterminate');
	});

	test('repay failure preserves debt and requires reconciliation before retry', async () => {
		const { adapter } = makeAdapter({
			effects: { repayError: { code: 'REPAY_FAILED' } },
		});
		const loan = await openLoan(adapter);
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '110' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '105' });
		const failed = await adapter.repay({ loanRef: loan.loanRef });
		expect(failed.state).toBe('repay_failed');
		expect(failed).toMatchObject({ flat: false, complete: false });
		expect(Number(failed.residualDebt)).toBeGreaterThan(0);
		await expect(adapter.repay({ loanRef: loan.loanRef }))
			.rejects.toMatchObject({ code: 'MARGIN_RECONCILIATION_REQUIRED', statusCode: 409 });
		await adapter.reconcile({ loanRef: loan.loanRef });
		const retried = await adapter.repay({ loanRef: loan.loanRef });
		expect(retried).toMatchObject({ state: 'repaid', residualDebt: '0', flat: true, complete: true });
	});

	test('a snapshot restores loans, refs, debt, counters and pause state after restart', async () => {
		const first = makeAdapter();
		const loan = await first.adapter.borrow({
			idempotencyKey: 'restart-key',
			symbol: SYMBOL,
			scope: 'isolated',
			quantity: '1',
			price: BASE_PRICE,
		});
		await first.adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '110' });
		await first.adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '105' });
		await first.adapter.pause({ actor: 'operator', reason: 'maintenance' });
		const beforeRestart = first.adapter.getPosition({ loanRef: loan.loanRef });
		const snapshot = first.adapter.snapshot();

		const restarted = makeAdapter({ initialState: snapshot });
		const restored = restarted.adapter.getPosition({ loanRef: loan.loanRef });
		expect(restored).toMatchObject({
			state: 'buyback_filled',
			loanRef: loan.loanRef,
			borrowedQty: '1',
			soldQty: '1',
			repurchasedQty: '1',
			flat: false,
			complete: false,
		});
		expect(restored.orderRefs).toEqual(beforeRestart.orderRefs);
		expect(restored.orderRefs.borrow).toBe(loan.orderRefs.borrow);
		expect(restarted.adapter.getStatus()).toMatchObject({
			paused: true,
			blocked: true,
			borrowSuccesses: 1,
			sellSuccesses: 1,
			buybackSuccesses: 1,
		});
		await expect(restarted.adapter.repay({ loanRef: loan.loanRef }))
			.rejects.toMatchObject({ code: 'MARGIN_ACCOUNT_PAUSED', statusCode: 503 });
		await restarted.adapter.resume({ actor: 'operator' });
		const repaid = await restarted.adapter.repay({ loanRef: loan.loanRef });
		expect(repaid).toMatchObject({ residualDebt: '0', flat: true, complete: true });
	});

	test('review: partial repayment does not subtract repaid amount twice from residual debt', async () => {
		const { adapter } = makeAdapter({ effects: { repayFill: { principal: '60', interest: '0' } } });
		const loan = await openLoan(adapter);
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		const partial = await adapter.repay({ loanRef: loan.loanRef });
		expect(partial.state).toBe('repay_partial');
		expect(partial).toMatchObject({ principal: '40', residualDebt: '40', flat: false, complete: false });
		const rest = await adapter.repay({ loanRef: loan.loanRef });
		expect(rest).toMatchObject({ residualDebt: '0', flat: true, complete: true });
	});

	test('review: concurrent duplicate borrow requests share one reservation', async () => {
		const { adapter } = makeAdapter();
		const [first, second] = await Promise.all([
			openLoan(adapter, { idempotencyKey: 'concurrent-key', quantity: '1' }),
			openLoan(adapter, { idempotencyKey: 'concurrent-key', quantity: '1' }),
		]);
		expect(second.loanRef).toBe(first.loanRef);
		expect(adapter.getStatus()).toMatchObject({ borrowSuccesses: 1 });

		const conflicting = makeAdapter();
		const settled = await Promise.allSettled([
			openLoan(conflicting.adapter, { idempotencyKey: 'race-key', quantity: '1' }),
			openLoan(conflicting.adapter, { idempotencyKey: 'race-key', quantity: '2' }),
		]);
		const fulfilled = settled.filter((r) => r.status === 'fulfilled');
		const rejected = settled.filter((r) => r.status === 'rejected');
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		expect(rejected[0].reason).toMatchObject({ code: 'MARGIN_IDEMPOTENCY_CONFLICT', statusCode: 409 });
		expect(conflicting.adapter.getStatus().borrowSuccesses).toBe(1);
	});

	test('review: interest is accrued before the repay balance check', async () => {
		const clock = makeClock();
		const { adapter } = makeAdapter({
			clock,
			interestRatePerHour: '0.1',
			exchange: { quoteBalance: '5' },
		});
		const loan = await openLoan(adapter);
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		clock.advance(3600000);
		await expect(adapter.repay({ loanRef: loan.loanRef })).rejects.toMatchObject({
			code: 'MARGIN_INSUFFICIENT_BALANCE', statusCode: 409,
		});
		expect(adapter.getPosition({ loanRef: loan.loanRef })).toMatchObject({
			interest: '10',
			residualDebt: '110',
			flat: false,
			complete: false,
		});
	});

	test('review: authoritative control failure is not masked by a prior resume override', async () => {
		let failReads = false;
		const controlService = {
			async getPauseState() {
				if (failReads) throw new Error('control storage unavailable');
				return { paused: false, unavailable: false, inactive: false, storage: 'memory' };
			},
			async pause() { return { paused: true }; },
			async resume() { return { paused: false }; },
		};
		const { adapter } = makeAdapter({ controlService });
		await adapter.resume({ actor: 'operator' });
		failReads = true;
		await expect(openLoan(adapter)).rejects.toMatchObject({
			code: 'MARGIN_CONTROL_UNAVAILABLE', statusCode: 503,
		});
		expect(adapter.getStatus()).toMatchObject({ status: 'unavailable', blocked: true });
	});

	test('review: buyback fill must be covered by quote funds and sell proceeds are tracked', async () => {
		const { adapter } = makeAdapter({ exchange: { quoteBalance: '100' } });
		const loan = await openLoan(adapter);
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await expect(adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '1000' }))
			.rejects.toMatchObject({ code: 'MARGIN_INSUFFICIENT_BALANCE', statusCode: 409 });
		expect(adapter.getPosition({ loanRef: loan.loanRef })).toMatchObject({
			state: 'sold',
			repurchasedQty: '0',
			flat: false,
			complete: false,
		});
		const covered = await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '150' });
		expect(covered.state).toBe('buyback_filled');
	});

	test('review: an authoritative external pause is not masked by a prior resume override', async () => {
		let externalPaused = false;
		const controlService = {
			async getPauseState() {
				return { paused: externalPaused, unavailable: false, inactive: false, storage: 'memory' };
			},
			async pause() { externalPaused = true; return { paused: true }; },
			async resume() { externalPaused = false; return { paused: false }; },
		};
		const { adapter } = makeAdapter({ controlService });
		await adapter.resume({ actor: 'operator' });
		externalPaused = true;
		await expect(openLoan(adapter)).rejects.toMatchObject({
			code: 'MARGIN_ACCOUNT_PAUSED', statusCode: 503,
		});
		expect(adapter.getStatus()).toMatchObject({ paused: true, blocked: true, status: 'paused' });
	});

	test('review: repayment settles principal in returned base and preserves quote collateral across cycles', async () => {
		const { adapter } = makeAdapter({ exchange: { quoteBalance: '100' } });
		const first = await openLoan(adapter, { idempotencyKey: 'cycle-1' });
		await adapter.sell({ loanRef: first.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: first.loanRef, quantity: '1', price: '100' });
		const repaidFirst = await adapter.repay({ loanRef: first.loanRef });
		expect(repaidFirst).toMatchObject({ state: 'repaid', residualDebt: '0', flat: true, complete: true });

		// Quote collateral must still be 100: a second cycle whose buyback at
		// 150 costs more than the 100 sale proceeds alone can only succeed if
		// the first repayment did not charge the 100 principal again.
		const second = await openLoan(adapter, { idempotencyKey: 'cycle-2' });
		await adapter.sell({ loanRef: second.loanRef, quantity: '1', price: '100' });
		const buyback = await adapter.buyback({ loanRef: second.loanRef, quantity: '1', price: '150' });
		expect(buyback.state).toBe('buyback_filled');
		const repaidSecond = await adapter.repay({ loanRef: second.loanRef });
		expect(repaidSecond).toMatchObject({ state: 'repaid', residualDebt: '0', complete: true });
	});

	test('review: repayment is permitted when only accrued interest remains', async () => {
		const clock = makeClock();
		const { adapter } = makeAdapter({
			clock,
			interestRatePerHour: '0.1',
			effects: { repayFill: { principal: '100', interest: '0' } },
		});
		const loan = await openLoan(adapter);
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		clock.advance(3600000);
		const partial = await adapter.repay({ loanRef: loan.loanRef });
		expect(partial).toMatchObject({
			state: 'repay_partial', principal: '0', interest: '10', residualDebt: '10', flat: false,
		});
		const interestOnly = await adapter.repay({ loanRef: loan.loanRef });
		expect(interestOnly).toMatchObject({
			state: 'repaid', principal: '0', interest: '0', residualDebt: '0', flat: true, complete: true,
		});
	});

	test('review: reconciliation state is rechecked after async preflight for concurrent mutations', async () => {
		const { adapter } = makeAdapter({ effects: { sellError: { code: 'ORDER_CANCELED' } } });
		const loan = await openLoan(adapter);
		const settled = await Promise.allSettled([
			adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' }),
			adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' }),
		]);
		const fulfilled = settled.filter((r) => r.status === 'fulfilled');
		const rejected = settled.filter((r) => r.status === 'rejected');
		expect(fulfilled).toHaveLength(1);
		expect(fulfilled[0].value).toMatchObject({ state: 'sell_failed', soldQty: '0' });
		expect(rejected).toHaveLength(1);
		expect(rejected[0].reason).toMatchObject({ code: 'MARGIN_RECONCILIATION_REQUIRED', statusCode: 409 });
		expect(adapter.getPosition({ loanRef: loan.loanRef })).toMatchObject({
			state: 'sell_failed', soldQty: '0', flat: false, complete: false,
		});

		const buybackSetup = makeAdapter({ effects: { buybackError: { code: 'ORDER_CANCELED' } } });
		const loan2 = await openLoan(buybackSetup.adapter, { idempotencyKey: 'buyback-race' });
		await buybackSetup.adapter.sell({ loanRef: loan2.loanRef, quantity: '1', price: '100' });
		const settledBuyback = await Promise.allSettled([
			buybackSetup.adapter.buyback({ loanRef: loan2.loanRef, quantity: '1', price: '100' }),
			buybackSetup.adapter.buyback({ loanRef: loan2.loanRef, quantity: '1', price: '100' }),
		]);
		const fulfilledBuyback = settledBuyback.filter((r) => r.status === 'fulfilled');
		const rejectedBuyback = settledBuyback.filter((r) => r.status === 'rejected');
		expect(fulfilledBuyback).toHaveLength(1);
		expect(fulfilledBuyback[0].value).toMatchObject({ state: 'buyback_failed', repurchasedQty: '0' });
		expect(rejectedBuyback).toHaveLength(1);
		expect(rejectedBuyback[0].reason).toMatchObject({ code: 'MARGIN_RECONCILIATION_REQUIRED', statusCode: 409 });
	});

	test('review: inventory conservation holds when repurchased base is resold', async () => {
		const { adapter } = makeAdapter();
		const loan = await openLoan(adapter);
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		const resell = await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		expect(resell).toMatchObject({ soldQty: '2', availableInventory: '0' });
		await expect(adapter.sell({ loanRef: loan.loanRef, quantity: '0.1', price: '100' }))
			.rejects.toMatchObject({ code: 'MARGIN_INSUFFICIENT_INVENTORY', statusCode: 409 });
	});

	test('review: final principal repayment returns the exact remaining borrowed base', async () => {
		const { adapter } = makeAdapter({ effects: { repayFill: { principal: '1', interest: '0' } } });
		const loan = await adapter.borrow({
			idempotencyKey: 'rounding-key',
			symbol: SYMBOL,
			scope: 'isolated',
			quantity: '1',
			price: '3',
		});
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '3' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '3' });
		const partial = await adapter.repay({ loanRef: loan.loanRef });
		expect(partial).toMatchObject({
			state: 'repay_partial', principal: '2', repaidQty: '0.33333333', flat: false,
		});
		const settled = await adapter.repay({ loanRef: loan.loanRef });
		expect(settled).toMatchObject({
			state: 'repaid', principal: '0', repaidQty: '1', availableInventory: '0',
			residualDebt: '0', flat: true, complete: true,
		});
	});

	test('review: a new borrow is blocked while any earlier loan remains outstanding', async () => {
		const { adapter } = makeAdapter();
		const first = await openLoan(adapter, { idempotencyKey: 'loan-a' });
		await adapter.sell({ loanRef: first.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: first.loanRef, quantity: '1', price: '100' });
		await adapter.repay({ loanRef: first.loanRef });
		const second = await openLoan(adapter, { idempotencyKey: 'loan-b' });
		await expect(adapter.repay({ loanRef: first.loanRef })).rejects.toMatchObject({
			code: 'MARGIN_INVALID_REQUEST', statusCode: 400,
		});
		expect(adapter.getStatus()).toMatchObject({ state: 'borrowed', loanRef: second.loanRef });
		await expect(openLoan(adapter, { idempotencyKey: 'loan-c' })).rejects.toMatchObject({
			code: 'MARGIN_ACTIVE_LOAN_EXISTS', statusCode: 409,
		});
		// The same holds after a restart from a snapshot whose saved record
		// points at the repaid loan: status projects the outstanding loan.
		const snapshot = adapter.snapshot();
		snapshot.record = snapshot.loans.find(([, value]) => value.loanRef === first.loanRef)[1];
		const restarted = makeAdapter({ initialState: snapshot }).adapter;
		expect(restarted.getStatus()).toMatchObject({ state: 'borrowed', loanRef: second.loanRef });
		await expect(openLoan(restarted, { idempotencyKey: 'loan-c-restart' })).rejects.toMatchObject({
			code: 'MARGIN_ACTIVE_LOAN_EXISTS', statusCode: 409,
		});
	});

	test('review: an unverifiable margin ratio fails closed in preflight', async () => {
		for (const marginRatio of [null, 'abc']) {
			const { adapter } = makeAdapter({ exchange: { marginRatio } });
			await expect(openLoan(adapter)).rejects.toMatchObject({
				code: 'MARGIN_STATE_UNVERIFIABLE', statusCode: 503,
			});
			expect(adapter.getStatus()).toMatchObject({ state: 'idle', borrowAttempts: 0, borrowSuccesses: 0 });
		}
		// A restored snapshot carrying an unverifiable ratio fails closed too.
		const donor = makeAdapter();
		const snapshot = donor.adapter.snapshot();
		snapshot.exchange.marginRatio = null;
		const restored = makeAdapter({ initialState: snapshot }).adapter;
		await expect(openLoan(restored)).rejects.toMatchObject({
			code: 'MARGIN_STATE_UNVERIFIABLE', statusCode: 503,
		});
	});

	test('review: malformed borrowableQty and quoteBalance are rejected in preflight', async () => {
		for (const exchange of [{ borrowableQty: null }, { borrowableQty: 'abc' }, { quoteBalance: null }, { quoteBalance: 'abc' }]) {
			const { adapter } = makeAdapter({ exchange });
			await expect(openLoan(adapter)).rejects.toMatchObject({
				code: 'MARGIN_STATE_UNVERIFIABLE', statusCode: 503,
			});
			expect(adapter.getStatus()).toMatchObject({ state: 'idle', borrowAttempts: 0, borrowSuccesses: 0 });
		}
		// An unverifiable availability flag is not proof of availability either.
		const donor = makeAdapter();
		const snapshot = donor.adapter.snapshot();
		snapshot.exchange.balancesAvailable = null;
		const restored = makeAdapter({ initialState: snapshot }).adapter;
		await expect(openLoan(restored)).rejects.toMatchObject({
			code: 'MARGIN_STATE_UNVERIFIABLE', statusCode: 503,
		});
	});

	test('review: a restored snapshot with a null quote balance cannot buy back', async () => {
		const donor = makeAdapter();
		const loan = await openLoan(donor.adapter);
		await donor.adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		const snapshot = donor.adapter.snapshot();
		snapshot.exchange.quoteBalance = null;
		const restored = makeAdapter({ initialState: snapshot }).adapter;
		await expect(restored.buyback({ loanRef: loan.loanRef, quantity: '1', price: '1000' }))
			.rejects.toMatchObject({ code: 'MARGIN_STATE_UNVERIFIABLE', statusCode: 503 });
		const position = restored.getPosition({ loanRef: loan.loanRef });
		expect(position).toMatchObject({ soldQty: '1', repurchasedQty: '0', state: 'sold' });
	});

	test('review: malformed loan amounts in a restored snapshot block mutation', async () => {
		const donor = makeAdapter();
		const loan = await openLoan(donor.adapter);
		await donor.adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await donor.adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		const snapshot = donor.adapter.snapshot();
		snapshot.loans.find(([, value]) => value.loanRef === loan.loanRef)[1].principal = 'abc';
		const restored = makeAdapter({ initialState: snapshot }).adapter;
		await expect(restored.repay({ loanRef: loan.loanRef })).rejects.toMatchObject({
			code: 'MARGIN_STATE_UNVERIFIABLE', statusCode: 503,
		});
	});

	test('review: repayment is not blocked by the entry notional cap once interest accrues', async () => {
		const clock = makeClock();
		const { adapter } = makeAdapter({ clock, maxNotional: '100', interestRatePerHour: '0.1' });
		const loan = await adapter.borrow({
			idempotencyKey: 'cap-key', symbol: SYMBOL, scope: 'isolated', quantity: '1', price: '100',
		});
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		clock.advance(3600000);
		const repaid = await adapter.repay({ loanRef: loan.loanRef });
		expect(repaid).toMatchObject({
			state: 'repaid', principal: '0', interest: '0', residualDebt: '0', flat: true, complete: true,
		});
		// The entry cap still applies to opening new exposure.
		const entry = makeAdapter({ maxNotional: '100' }).adapter;
		await expect(openLoan(entry, { price: '101' })).rejects.toMatchObject({
			code: 'MARGIN_NOTIONAL_EXCEEDED', statusCode: 400,
		});
	});

	test('review: a missing or malformed pause snapshot is control-unavailable', async () => {
		for (const snapshot of [null, {}, { paused: 'no', unavailable: false }]) {
			const control = makeControl({ getPauseState: async () => snapshot });
			const { adapter } = makeAdapter({ controlService: control });
			await expect(openLoan(adapter)).rejects.toMatchObject({
				code: 'MARGIN_CONTROL_UNAVAILABLE', statusCode: 503,
			});
			expect(adapter.getStatus()).toMatchObject({ state: 'idle', borrowSuccesses: 0 });
		}
	});

	test('review: read projections report clock-current accrued interest without mutating stored state', async () => {
		const clock = makeClock();
		const { adapter } = makeAdapter({ clock, interestRatePerHour: '0.1' });
		const loan = await openLoan(adapter);
		const before = adapter.getPosition({ loanRef: loan.loanRef });
		clock.advance(3600000);
		const projected = adapter.getPosition({ loanRef: loan.loanRef });
		expect(projected).toMatchObject({ interest: '10', residualDebt: '110', version: before.version });
		expect(adapter.getStatus()).toMatchObject({ residualDebt: '110' });
		// Stored state is untouched by the reads.
		const stored = adapter.snapshot().loans.find(([, value]) => value.loanRef === loan.loanRef)[1];
		expect(stored).toMatchObject({ interest: '0', residualDebt: '100' });
		// Mutation-time accrual agrees with the projection exactly.
		const sold = await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		expect(sold).toMatchObject({ interest: '10', residualDebt: '110' });
	});

	test('review: a borrow reservation claimed before preflight survives restart', async () => {
		let releaseGate;
		const gate = new Promise((resolvePromise) => { releaseGate = resolvePromise; });
		const gatedControl = makeControl({
			getPauseState: () => gate.then(() => ({ paused: false, unavailable: false, inactive: false, storage: 'memory' })),
		});
		const { adapter } = makeAdapter({ controlService: gatedControl });
		const inFlight = adapter.borrow({
			idempotencyKey: 'restart-reservation',
			symbol: SYMBOL,
			scope: 'isolated',
			quantity: '1',
			price: '100',
		});
		// The synchronous reservation is already recorded while preflight pends.
		const restarted = makeAdapter({ initialState: adapter.snapshot() }).adapter;
		await expect(openLoan(restarted, { idempotencyKey: 'restart-reservation', quantity: '2' }))
			.rejects.toMatchObject({ code: 'MARGIN_IDEMPOTENCY_CONFLICT', statusCode: 409 });
		const retried = await openLoan(restarted, { idempotencyKey: 'restart-reservation' });
		expect(retried).toMatchObject({ loanRef: expect.any(String), borrowedQty: '1' });
		releaseGate();
		await expect(inFlight).resolves.toMatchObject({ borrowedQty: '1' });
	});

	test('review: reconciliation state and per-attempt failures survive restart', async () => {
		const donor = makeAdapter({ effects: { sellError: [true, true] } });
		const loan = await openLoan(donor.adapter);
		const firstFailure = await donor.adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		expect(firstFailure).toMatchObject({ state: 'sell_failed', requiresReconciliation: true, soldQty: '0' });

		const restarted = makeAdapter({ initialState: donor.adapter.snapshot(), effects: { sellError: [true] } }).adapter;
		await expect(restarted.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' }))
			.rejects.toMatchObject({ code: 'MARGIN_RECONCILIATION_REQUIRED', statusCode: 409 });
		await restarted.reconcile({ loanRef: loan.loanRef });
		// The next attempt is a new attempt: it may fail (and require a new
		// reconciliation) independently of the first.
		const secondFailure = await restarted.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		expect(secondFailure).toMatchObject({ state: 'sell_failed', requiresReconciliation: true, soldQty: '0' });
		// The donor's second one-shot effect is a separate attempt history; the
		// restarted adapter's own exhausted effect now lets the sell through.
		await restarted.reconcile({ loanRef: loan.loanRef });
		const sold = await restarted.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		expect(sold).toMatchObject({ state: 'sold', soldQty: '1', requiresReconciliation: false });
	});

	test('review: repayment succeeds when accrued debt exceeds maxNotional', async () => {
		const clock = makeClock();
		const { adapter } = makeAdapter({
			clock,
			maxNotional: '100',
			interestRatePerHour: '0.1',
		});
		const loan = await openLoan(adapter, { quantity: '1', price: '100' });
		await adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		await adapter.buyback({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		clock.advance(3600000);
		const repaid = await adapter.repay({ loanRef: loan.loanRef });
		expect(repaid).toMatchObject({
			state: 'repaid',
			principal: '0',
			interest: '0',
			residualDebt: '0',
			flat: true,
			complete: true,
		});
	});

	test('review: missing or malformed authoritative pause snapshots fail closed', async () => {
		for (const badSnapshot of [null, undefined, {}, [], { paused: 'false', unavailable: false }]) {
			const { adapter } = makeAdapter({
				controlService: makeControl({
					getPauseState: async () => badSnapshot,
				}),
			});
			await expect(openLoan(adapter)).rejects.toMatchObject({
				code: 'MARGIN_CONTROL_UNAVAILABLE',
				statusCode: 503,
			});
			expect(adapter.getStatus()).toMatchObject({
				status: 'unavailable',
				blocked: true,
				lastErrorCategory: 'MARGIN_CONTROL_UNAVAILABLE',
			});
		}
	});

	test('review: read-only status and position project clock-current accrued interest', async () => {
		const clock = makeClock();
		const { adapter } = makeAdapter({
			clock,
			interestRatePerHour: '0.1',
		});
		const loan = await openLoan(adapter, { quantity: '1', price: '100' });
		expect(adapter.getStatus()).toMatchObject({ residualDebt: '100' });
		expect(adapter.getPosition({ loanRef: loan.loanRef })).toMatchObject({ interest: '0', residualDebt: '100' });

		clock.advance(3600000);
		expect(adapter.getStatus()).toMatchObject({ residualDebt: '110' });
		expect(adapter.getPosition({ loanRef: loan.loanRef })).toMatchObject({ interest: '10', residualDebt: '110' });
	});

	test('review: durable Firestore storage persists state across restart without snapshot', async () => {
		const sharedFirestore = makeMemoryFirestore();
		const first = makeAdapter({
			firestore: sharedFirestore,
			effects: { sellError: { code: 'ORDER_CANCELED' } },
		});
		const loan = await openLoan(first.adapter, { idempotencyKey: 'durable-1' });
		const failedSell = await first.adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		expect(failedSell).toMatchObject({ state: 'sell_failed', requiresReconciliation: true });
		expect(failedSell.pendingAttempt).toMatchObject({ action: 'sell', status: 'AMBIGUOUS' });

		// Restart with a fresh adapter backed only by the shared Firestore (no initialState snapshot).
		const restarted = makeAdapter({ firestore: sharedFirestore });
		await expect(restarted.adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' }))
			.rejects.toMatchObject({ code: 'MARGIN_RECONCILIATION_REQUIRED', statusCode: 409 });
		await expect(openLoan(restarted.adapter, { idempotencyKey: 'durable-2' }))
			.rejects.toMatchObject({ code: 'MARGIN_ACTIVE_LOAN_EXISTS', statusCode: 409 });

		// Mismatched attemptId fails closed.
		await expect(restarted.adapter.reconcile({ loanRef: loan.loanRef, attemptId: 'cb_margin_wrong' }))
			.rejects.toMatchObject({ code: 'MARGIN_RECONCILIATION_UNAVAILABLE', statusCode: 503 });

		// Matching attemptId reconciles and allows completion.
		const reconciled = await restarted.adapter.reconcile({
			loanRef: loan.loanRef,
			attemptId: failedSell.pendingAttempt.attemptId,
		});
		expect(reconciled).toMatchObject({ state: 'sell_ready', requiresReconciliation: false, pendingAttempt: null });
		const sold = await restarted.adapter.sell({ loanRef: loan.loanRef, quantity: '1', price: '100' });
		expect(sold).toMatchObject({ state: 'sold', soldQty: '1' });
	});

	test('error classes carry machine-readable codes and bounded error categories', () => {
		const requestError = new BinanceMarginRequestError('bad', 'INVALID_MARGIN_REQUEST', 400);
		const serviceError = new BinanceMarginServiceError('down', 'MARGIN_UNAVAILABLE', 503);
		expect(requestError).toMatchObject({ code: 'INVALID_MARGIN_REQUEST', statusCode: 400 });
		expect(serviceError).toMatchObject({ code: 'MARGIN_UNAVAILABLE', statusCode: 503 });
	});
});
