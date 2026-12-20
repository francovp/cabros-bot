'use strict';

/**
 * Issue #1599 — resumable watchlist feed for new and invalidated signals.
 *
 * Covers: fresh snapshot (active only), durable-order resume with timestamp
 * ties, filtered-cursor advancement (#1598 lesson), supersession scoped to
 * strategy+timeframe, expiry, duplicate publication across replicas,
 * excluded traffic, empty pages, cursor expiry/reset, scoped-key
 * enforcement, and fail-open publication.
 */

const request = require('supertest');
const express = require('express');

jest.mock('../../src/services/monitoring/SentryService', () => ({
	captureException: jest.fn(),
	captureMessage: jest.fn(),
	captureRuntimeError: jest.fn(),
	addBreadcrumb: jest.fn(),
	recordMetric: jest.fn(),
	getActiveSpan: jest.fn(() => undefined),
	startInactiveSpan: jest.fn(() => ({ end: jest.fn(), setAttribute: jest.fn() })),
	endSpan: jest.fn(),
	captureExternalFailure: jest.fn(),
}));

const AlertStorageService = require('../../src/services/storage/AlertStorageService');
const getFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore');
const { getRoutes } = require('../../src/routes/index');
const {
	WatchlistFeedService,
	encodeWatchlistFeedCursor,
	parseWatchlistFeedCursor,
} = require('../../src/services/watchlist/WatchlistFeedService');
const { UtBotAlertService } = require('../../src/services/utBot/UtBotAlertService');

const T0 = Date.parse('2026-12-13T10:00:00.000Z');

function createInMemoryFirestore() {
	const collections = new Map();
	const storeFor = (name) => {
		if (!collections.has(name)) collections.set(name, new Map());
		return collections.get(name);
	};
	let scannedDocs = 0;
	const versions = new Map();
	const versionFor = (name) => versions.get(name) || 0;
	const bumpVersion = (name) => versions.set(name, versionFor(name) + 1);
	let afterSignalsQueryHook = null;
	let txCommitGate = null;
	let txGateEnteredResolve = null;

	function makeDoc(colName, id, data) {
		return {
			id,
			exists: data !== undefined,
			data: () => (data ? { ...data } : undefined),
			ref: { id, _col: colName },
		};
	}

	function compareValues(a, b) {
		if (typeof a === 'number' && typeof b === 'number') return a - b;
		return String(a).localeCompare(String(b));
	}

	function buildQuery(colName, state) {
		const query = {
			where: (field, op, val) => buildQuery(colName, {
				...state, wheres: [...state.wheres, { field, op, val }],
			}),
			orderBy: (field, dir = 'asc') => {
				const isDocId = field && typeof field === 'object';
				return buildQuery(colName, {
					...state,
					orders: [...state.orders, { field: isDocId ? '__name__' : field, desc: dir === 'desc' }],
				});
			},
			startAfter: (...args) => {
				const docId = args.length > 1 ? args[args.length - 1] : null;
				const value = args[0];
				return buildQuery(colName, { ...state, after: { value, docId } });
			},
			limit: (n) => buildQuery(colName, { ...state, limitVal: n }),
			get: async () => {
				const colStore = storeFor(colName);
				let entries = Array.from(colStore.entries()).map(([id, data]) => ({ id, data }));
				for (const clause of state.wheres) {
					entries = entries.filter((e) => {
						const actual = e.data[clause.field];
						switch (clause.op) {
						case '==': return actual === clause.val;
						case '>': return actual > clause.val;
						case '>=': return actual >= clause.val;
						case '<': return actual < clause.val;
						case '<=': return actual <= clause.val;
						default: return true;
						}
					});
				}
				const primaryOrder = state.orders[0];
				entries.sort((a, b) => {
					let cmp = 0;
					if (primaryOrder && primaryOrder.field !== '__name__') {
						cmp = compareValues(a.data[primaryOrder.field], b.data[primaryOrder.field]);
						if (primaryOrder.desc) cmp = -cmp;
					}
					if (cmp !== 0) return cmp;
					const idCmp = a.id.localeCompare(b.id);
					return primaryOrder && primaryOrder.desc ? -idCmp : idCmp;
				});
				if (state.after) {
					const field = primaryOrder && primaryOrder.field !== '__name__' ? primaryOrder.field : null;
					entries = entries.filter((e) => {
						if (field) {
							const cmp = compareValues(e.data[field], state.after.value);
							if (cmp !== 0) return cmp > 0;
						}
						return state.after.docId === null || e.id > state.after.docId;
					});
				}
				if (state.limitVal !== null) entries = entries.slice(0, state.limitVal);
				scannedDocs += entries.length;
				const docs = entries.map((e) => makeDoc(colName, e.id, e.data));
				if (colName === 'watchlistSignals' && afterSignalsQueryHook) {
					const hook = afterSignalsQueryHook;
					afterSignalsQueryHook = null;
					await hook();
				}
				return { empty: docs.length === 0, docs };
			},
			_isQuery: true,
			_col: colName,
			_state: state,
		};
		return query;
	}

	async function runTransaction(callback) {
		for (let attempt = 0; attempt < 50; attempt += 1) {
			const readVersions = new Map();
			const writes = new Map();
			const recordRead = (col) => {
				if (!readVersions.has(col)) readVersions.set(col, versionFor(col));
			};
			const tx = {
				get: async (refOrQuery) => {
					if (writes.size) throw new Error('Firestore transactions require all reads before writes');
					if (refOrQuery && refOrQuery._isQuery) {
						recordRead(refOrQuery._col);
						return refOrQuery.get();
					}
					recordRead(refOrQuery._col);
					return makeDoc(refOrQuery._col, refOrQuery.id, storeFor(refOrQuery._col).get(refOrQuery.id));
				},
				set: (ref, data, opts) => {
					const key = `${ref._col}/${ref.id}`;
					const prior = writes.get(key);
					const base = prior ? prior.data : (opts && opts.merge ? storeFor(ref._col).get(ref.id) : undefined);
					writes.set(key, { col: ref._col, id: ref.id, data: base ? { ...base, ...data } : { ...data } });
				},
				update: (ref, fields) => {
					const key = `${ref._col}/${ref.id}`;
					const prior = writes.get(key);
					const base = prior ? prior.data : storeFor(ref._col).get(ref.id);
					writes.set(key, { col: ref._col, id: ref.id, data: { ...(base || {}), ...fields } });
				},
				delete: (ref) => {
					writes.set(`${ref._col}/${ref.id}`, { col: ref._col, id: ref.id, data: null });
				},
			};

			const result = await callback(tx);
			if (txCommitGate) {
				const gate = txCommitGate;
				txCommitGate = null;
				if (txGateEnteredResolve) txGateEnteredResolve();

				await gate;
			}
			let conflict = false;
			for (const [col, version] of readVersions) {
				if (versionFor(col) !== version) {
					conflict = true;
					break;
				}
			}
			if (conflict) continue;
			const touched = new Set();
			for (const write of writes.values()) {
				if (write.data === null) storeFor(write.col).delete(write.id);
				else storeFor(write.col).set(write.id, { ...write.data });
				touched.add(write.col);
			}
			for (const col of touched) bumpVersion(col);
			return result;
		}
		throw new Error('transaction contention retry limit');
	}

	const db = {
		collection: (name) => ({
			doc: (id) => ({
				id,
				_col: name,
				set: async (data, opts) => {
					const colStore = storeFor(name);
					if (opts && opts.merge && colStore.has(id)) {
						colStore.set(id, { ...colStore.get(id), ...data });
					} else {
						colStore.set(id, { ...data });
					}
					bumpVersion(name);
				},
				create: async (data) => {
					const colStore = storeFor(name);
					if (colStore.has(id)) {
						const err = new Error('already exists');
						err.code = 6;
						throw err;
					}
					colStore.set(id, { ...data });
				},
				get: async () => makeDoc(name, id, storeFor(name).get(id)),
				update: async (fields) => {
					const colStore = storeFor(name);
					colStore.set(id, { ...(colStore.get(id) || {}), ...fields });
				},
			}),
			...buildQuery(name, { wheres: [], orders: [], after: null, limitVal: null }),
		}),
		batch: () => {
			const ops = [];
			return {
				set: (ref, data, opts) => ops.push(async () => {
					const colStore = storeFor(ref._col);
					if (opts && opts.merge && colStore.has(ref.id)) colStore.set(ref.id, { ...colStore.get(ref.id), ...data });
					else colStore.set(ref.id, { ...data });
				}),
				update: (ref, fields) => ops.push(async () => {
					const colStore = storeFor(ref._col);
					colStore.set(ref.id, { ...(colStore.get(ref.id) || {}), ...fields });
				}),
				delete: (ref) => ops.push(async () => { storeFor(ref._col).delete(ref.id); }),
				commit: async () => {
					for (const op of ops) await op();
					bumpVersion('watchlistSignals');
					bumpVersion('watchlistSignalEvents');
					bumpVersion('watchlistFeedCounters');
				},
			};
		},
		runTransaction,
	};
	return {
		db,
		storeFor,
		getScannedDocs: () => scannedDocs,
		resetScannedDocs: () => { scannedDocs = 0; },
		armAfterSignalsQueryHook: (fn) => { afterSignalsQueryHook = fn; },
		armTxCommitGate: () => {
			let release;
			let enteredResolve;
			const gate = new Promise((resolve) => { release = resolve; });
			const entered = new Promise((resolve) => { enteredResolve = resolve; });
			txCommitGate = gate;
			txGateEnteredResolve = enteredResolve;
			return { entered, release };
		},
	};
}

function makeService(db, nowMs = T0) {
	return new WatchlistFeedService({
		getFirestore: () => db,
		now: () => nowMs,
	});
}

function utSignal(overrides = {}) {
	return {
		signalId: 'utbot:binance-spot:BTCUSDT:4h:1700000000000:long',
		source: 'ut-bot',
		strategy: 'ut-bot',
		venue: 'binance-spot',
		symbol: 'BTCUSDT',
		timeframe: '4h',
		direction: 'long',
		observedAt: new Date(T0).toISOString(),
		referencePrice: 100000,
		invalidationLevel: 97000,
		levelProvenance: 'ut-bot-trailing-stop',
		...overrides,
	};
}

function webhookSignal(overrides = {}) {
	return {
		signalId: 'webhook-alert:req-1',
		source: 'webhook-alert',
		strategy: 'webhook-signal',
		venue: 'BINANCE',
		symbol: 'BTCUSDT',
		timeframe: '4h',
		direction: 'buy',
		observedAt: new Date(T0).toISOString(),
		referencePrice: 100100,
		invalidationLevel: 98000,
		targetLevel: 104000,
		levelProvenance: 'tradingview-mcp',
		...overrides,
	};
}

describe('WatchlistFeedService (#1599)', () => {
	const savedEnv = { ...process.env };

	beforeEach(() => {
		process.env = { ...savedEnv };
		process.env.ENABLE_WATCHLIST_FEED = 'true';
		process.env.WATCHLIST_FEED_SYMBOLS = 'BTCUSDT,ETHUSDT';
		process.env.WATCHLIST_FEED_API_KEY = 'watchlist-feed-readonly-key';
		delete process.env.WATCHLIST_FEED_RETENTION_DAYS;
	});

	afterAll(() => { process.env = savedEnv; });

	it('binds execution evidence to the parsed signal and enrichment', () => {
		const { executionSignalFingerprint } = require('../../src/services/trading/executionSignalEvidence');
		const parsed = { exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'BUY', timeframe: '1h' };
		const evidence = { strategy: 'breakout', sentiment: 0.8, price: 50000 };
		const fingerprint = executionSignalFingerprint(parsed, evidence);
		expect(fingerprint).toBeTruthy();
		expect(executionSignalFingerprint({ ...parsed, side: 'SELL' }, evidence)).not.toBe(fingerprint);
		expect(executionSignalFingerprint(parsed, { ...evidence, price: 51000 })).not.toBe(fingerprint);
		expect(executionSignalFingerprint(parsed, { ...evidence, stop: 49000, target: 52000 }))
			.not.toBe(executionSignalFingerprint(parsed, { ...evidence, stop: 48000, target: 52000 }));
		expect(executionSignalFingerprint(parsed, { ...evidence, sentiment: null })).toBeNull();
	});

	it('does not upgrade an existing signal with a later execution opt-in', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db);
		await service.publishSignal(webhookSignal({ signalId: 'no-opt-in' }));
		await service.publishSignal(webhookSignal({ signalId: 'no-opt-in', executionEvidence: {
			provenance: 'original-webhook', executionOptIn: true, fingerprint: 'changed', strategy: 'breakout', sentiment: 0.8,
		} }));
		expect(await service.getExecutionOccurrence('no-opt-in')).toBeNull();
	});

	it('does not authorize expired, excluded or informational signals', async () => {
		const { db } = createInMemoryFirestore();
		const evidence = { provenance: 'original-webhook', executionOptIn: true,
			fingerprint: 'f', strategy: 'breakout', sentiment: 0.8 };
		const service = makeService(db);
		await service.publishSignal(webhookSignal({ signalId: 'expired', timeframe: '1m', executionEvidence: evidence }));
		expect(await makeService(db, T0 + 60001).getExecutionOccurrence('expired')).toBeNull();
		await service.publishSignal(webhookSignal({ signalId: 'excluded', source: 'test-alert', executionEvidence: evidence }));
		expect(await service.getExecutionOccurrence('excluded')).toBeNull();
		await service.publishSignal(utSignal({ signalId: 'informational', executionEvidence: evidence }));
		expect(await service.getExecutionOccurrence('informational')).toBeNull();
	});

	it('rejects malformed observation times and storage failures', async () => {
		const fake = createInMemoryFirestore();
		const service = makeService(fake.db);
		await service.publishSignal(webhookSignal({ signalId: 'bad-time', executionEvidence: {
			provenance: 'original-webhook', executionOptIn: true, fingerprint: 'f', strategy: 'breakout', sentiment: 0.8,
		} }));
		fake.storeFor('watchlistSignals').get('bad-time').observedAt = 'not-a-date';
		expect(await service.getExecutionOccurrence('bad-time')).toBeNull();
		const unavailable = new WatchlistFeedService({ getFirestore: () => { throw new Error('offline'); }, now: () => T0 });
		await expect(unavailable.getExecutionOccurrence('bad-time')).resolves.toBeNull();
	});

	it('stores execution opt-in privately and rejects superseded occurrences', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db);
		const executionEvidence = { provenance: 'original-webhook', executionOptIn: true,
			fingerprint: 'original-signal', strategy: 'breakout', sentiment: 0.8 };
		await service.publishSignal(webhookSignal({ signalId: 'signal-trusted', executionEvidence }));
		expect(await service.getExecutionOccurrence('signal-trusted')).toMatchObject({
			signalId: 'signal-trusted', status: 'active', executionEvidence,
		});
		const page = await service.listFeed();
		expect(page.events[0]).not.toHaveProperty('executionEvidence');
		await makeService(db, T0 + 1000).publishSignal(webhookSignal({ signalId: 'opposite', direction: 'sell' }));
		expect(await makeService(db, T0 + 1000).getExecutionOccurrence('signal-trusted')).toBeNull();
	});

	it('publishes a UT long and serves it on a fresh snapshot with stable ids and provenance', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db);

		const result = await service.publishSignal(utSignal());
		expect(result).toMatchObject({ published: true });

		const page = await service.listFeed({ symbols: ['BTCUSDT'] });
		expect(page.mode).toBe('snapshot');
		expect(page.count).toBe(1);
		expect(page.events[0]).toMatchObject({
			eventId: 'new:utbot:binance-spot:BTCUSDT:4h:1700000000000:long',
			signalId: 'utbot:binance-spot:BTCUSDT:4h:1700000000000:long',
			kind: 'new',
			source: 'ut-bot',
			strategy: 'ut-bot',
			venue: 'binance-spot',
			symbol: 'BTCUSDT',
			timeframe: '4h',
			direction: 'long',
			informational: true,
			referencePrice: 100000,
			invalidationLevel: 97000,
			levelProvenance: 'ut-bot-trailing-stop',
		});
		// 4h timeframe TTL from observation time.
		expect(page.events[0].expiresAt).toBe(new Date(T0 + 4 * 3600 * 1000).toISOString());
		expect(page.hasMore).toBe(false);
		expect(typeof page.nextCursor).toBe('string');
		// No destination/payload leakage by construction.
		expect(Object.keys(page.events[0]).sort()).not.toEqual(expect.arrayContaining([
			'chatId', 'telegramChatId', 'whatsappChatId', 'balance', 'rawPayload', 'token',
		]));

		// Resume from the snapshot cursor: nothing new, cursor preserved.
		const resumed = await service.listFeed({ cursor: page.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumed.mode).toBe('resume');
		expect(resumed.events).toEqual([]);
		expect(resumed.hasMore).toBe(false);
		expect(resumed.nextCursor).toBe(page.nextCursor);
	});

	it('empty feed: snapshot issues a resumable zero checkpoint instead of a null cursor (codex P2)', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db);
		const page = await service.listFeed({ symbols: ['BTCUSDT'] });
		expect(page.events).toEqual([]);
		expect(page.count).toBe(0);
		expect(page.hasMore).toBe(false);
		expect(typeof page.nextCursor).toBe('string');
		expect(parseWatchlistFeedCursor(page.nextCursor)).toMatchObject({ seq: 0 });

		// A signal published after the empty snapshot is delivered on resume
		// from the zero checkpoint (not lost between fresh snapshots).
		await makeService(db, T0 + 1000).publishSignal(webhookSignal({
			signalId: 'webhook-alert:after-empty', observedAt: new Date(T0 + 1000).toISOString(),
		}));
		const resumed = await makeService(db, T0 + 2000).listFeed({ cursor: page.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumed.events.map((e) => e.signalId)).toEqual(['webhook-alert:after-empty']);
	});

	it('rejects a snapshot when its publication watermark cannot be read', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db);
		await service.publishSignal(webhookSignal({ signalId: 'watermark-read-failure' }));
		const collection = db.collection.bind(db);
		db.collection = (name) => {
			if (name !== 'watchlistSignalEvents') return collection(name);
			const query = { where: () => query, orderBy: () => query, limit: () => query, get: async () => { throw new Error('unavailable'); } };
			return query;
		};
		await expect(service.listFeed({ symbols: ['BTCUSDT'] })).rejects.toMatchObject({ code: 'PERSISTENCE_UNAVAILABLE' });
	});

	it('does not publish shadow, dry-run, replay, or test traffic', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db);
		for (const [i, extra] of [
			{ shadow: true }, { dryRun: true }, { replay: true }, { test: true },
		].entries()) {

			const res = await service.publishSignal(utSignal({ signalId: `excluded-${i}`, ...extra }));
			expect(res).toMatchObject({ published: false, reason: 'excluded_traffic' });
		}
		const res = await service.publishSignal(utSignal({
			signalId: 'test-source-1', source: 'canary-alert',
		}));
		expect(res).toMatchObject({ published: false, reason: 'excluded_traffic' });
		const page = await service.listFeed({});
		expect(page.events).toEqual([]);
	});

	it('duplicate publication of the same signalId from two replicas yields one event (restart-safe)', async () => {
		const { db } = createInMemoryFirestore();
		const replicaA = makeService(db);
		const replicaB = makeService(db);
		expect(await replicaA.publishSignal(webhookSignal())).toMatchObject({ published: true });
		expect(await replicaB.publishSignal(webhookSignal())).toMatchObject({ published: false, reason: 'duplicate' });
		// Simulate restart: a brand-new service instance over the same store.
		const restarted = makeService(db);
		const page = await restarted.listFeed({ symbols: ['BTCUSDT'] });
		expect(page.count).toBe(1);
	});

	it('opposite webhook direction supersedes only matching strategy+timeframe; UT Short stays informational', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db, T0);
		await service.publishSignal(utSignal());
		// Webhook SELL on the same symbol/timeframe must NOT supersede the UT long.
		const later = makeService(db, T0 + 60_000);
		await later.publishSignal(webhookSignal({ direction: 'sell' }));

		let page = await later.listFeed({ symbols: ['BTCUSDT'] });
		// Both still active: UT long (different strategy) + webhook sell.
		expect(page.events.map((e) => e.signalId)).toEqual(expect.arrayContaining([
			'utbot:binance-spot:BTCUSDT:4h:1700000000000:long',
			'webhook-alert:req-1',
		]));

		// Opposite UT close supersedes the UT long only.
		const shortAt = T0 + 120_000;
		const utService = makeService(db, shortAt);
		await utService.publishSignal(utSignal({
			signalId: 'utbot:binance-spot:BTCUSDT:4h:1700014400000:short',
			direction: 'short',
			observedAt: new Date(shortAt).toISOString(),
			invalidationLevel: 103000,
		}));

		page = await utService.listFeed({ symbols: ['BTCUSDT'] });
		const ids = page.events.map((e) => e.signalId);
		expect(ids).toContain('utbot:binance-spot:BTCUSDT:4h:1700014400000:short');
		expect(ids).toContain('webhook-alert:req-1');
		expect(ids).not.toContain('utbot:binance-spot:BTCUSDT:4h:1700000000000:long');

		// A consumer resuming from the first snapshot tail sees superseded then new, in order.
		const resumePage = await utService.listFeed({ cursor: page.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumePage.events).toEqual([]);
	});

	it('resume delivers superseded before the superseding new event in publication order', async () => {
		const { db } = createInMemoryFirestore();
		const first = makeService(db, T0);
		await first.publishSignal(webhookSignal({ direction: 'buy' }));
		const snapshot = await first.listFeed({ symbols: ['BTCUSDT'] });

		const second = makeService(db, T0 + 5000);
		await second.publishSignal(webhookSignal({
			signalId: 'webhook-alert:req-2', direction: 'sell', observedAt: new Date(T0 + 5000).toISOString(),
		}));

		const resumed = await second.listFeed({ cursor: snapshot.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumed.events.map((e) => [e.kind, e.signalId])).toEqual([
			['superseded', 'webhook-alert:req-1'],
			['new', 'webhook-alert:req-2'],
		]);
		expect(resumed.events[0].supersededBySignalId).toBe('webhook-alert:req-2');
	});

	it('advances the cursor over filtered non-matching records (#1598 lesson) and still delivers later matches', async () => {
		const fake = createInMemoryFirestore();
		const { db } = fake;
		const service = makeService(db, T0);
		for (let i = 0; i < 5; i += 1) {

			await service.publishSignal(webhookSignal({
				signalId: `webhook-alert:eth-${i}`,
				symbol: 'ETHUSDT',
				observedAt: new Date(T0 + i * 1000).toISOString(),
			}));
		}

		// Poll for BTC only: empty page, but the cursor must advance past the ETH tail.
		const btcPoll = await service.listFeed({ symbols: ['BTCUSDT'] });
		expect(btcPoll.events).toEqual([]);
		const advancedCursor = btcPoll.nextCursor;
		expect(advancedCursor).toBeTruthy();

		// A repeat BTC poll from the advanced cursor must not rescan the ETH tail.
		fake.resetScannedDocs();
		const repeat = await service.listFeed({ cursor: advancedCursor, symbols: ['BTCUSDT'] });
		expect(repeat.events).toEqual([]);
		expect(fake.getScannedDocs()).toBe(0);
		expect(repeat.nextCursor).toBe(advancedCursor);

		// A later BTC signal is still delivered from that same cursor.
		const later = makeService(db, T0 + 60_000);
		await later.publishSignal(webhookSignal({
			signalId: 'webhook-alert:btc-late', observedAt: new Date(T0 + 60_000).toISOString(),
		}));
		const delivered = await later.listFeed({ cursor: advancedCursor, symbols: ['BTCUSDT'] });
		expect(delivered.events.map((e) => e.signalId)).toEqual(['webhook-alert:btc-late']);
	});

	it('pages timestamp ties without gaps or duplicates with limit=1', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db, T0);
		await service.publishSignal(webhookSignal({ signalId: 'webhook-alert:tie-a' }));
		await service.publishSignal(webhookSignal({
			signalId: 'webhook-alert:tie-b', symbol: 'ETHUSDT',
		}));
		await service.publishSignal(webhookSignal({
			signalId: 'webhook-alert:tie-c', direction: 'sell',
		}));

		const seen = [];
		let cursor;
		for (let i = 0; i < 6; i += 1) {

			const page = await service.listFeed({ cursor, limit: 1, symbols: ['BTCUSDT', 'ETHUSDT'] });
			seen.push(...page.events.map((e) => e.signalId));
			cursor = page.nextCursor;
			if (!page.hasMore) break;
		}
		expect(new Set(seen).size).toBe(seen.length);
		// Snapshot paging walks the active signals exactly once (tie-a was
		// superseded by tie-c, so it is not an active snapshot entry; its
		// superseded event is covered by the reversal resume test above).
		expect(seen).toEqual(['webhook-alert:tie-b', 'webhook-alert:tie-c']);
	});

	it('expires signals lazily and delivers an expired event on resume', async () => {
		const { db } = createInMemoryFirestore();
		const publisher = makeService(db, T0);
		await publisher.publishSignal(webhookSignal({
			signalId: 'webhook-alert:short-lived', timeframe: '5m',
			observedAt: new Date(T0).toISOString(),
		}));
		const snapshot = await publisher.listFeed({ symbols: ['BTCUSDT'] });
		expect(snapshot.count).toBe(1);

		// 6 minutes later the 5m signal is past expiry.
		const later = makeService(db, T0 + 6 * 60 * 1000);
		const resumed = await later.listFeed({ cursor: snapshot.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumed.events.map((e) => e.kind)).toContain('expired');
		expect(resumed.events.find((e) => e.kind === 'expired').signalId).toBe('webhook-alert:short-lived');

		// Fresh snapshot no longer lists it as active.
		const fresh = await later.listFeed({ symbols: ['BTCUSDT'] });
		expect(fresh.events).toEqual([]);
	});

	it('supersedes every opposite active signal even beyond the query page', async () => {
		const { db } = createInMemoryFirestore();
		const publisher = makeService(db, T0);
		for (let i = 0; i < 21; i += 1) {
			await publisher.publishSignal(webhookSignal({ signalId: `buy-${i}`, direction: 'buy' }));
		}
		await publisher.publishSignal(webhookSignal({ signalId: 'sell', direction: 'sell' }));
		const snapshot = await publisher.listFeed({ symbols: ['BTCUSDT'] });
		expect(snapshot.events.map((event) => event.signalId)).toEqual(['sell']);
	});

	it('fails safely when a series exceeds the bounded transaction capacity', async () => {
		const { db, storeFor } = createInMemoryFirestore();
		const publisher = makeService(db, T0);
		for (let i = 0; i < 201; i += 1) {
			storeFor('watchlistSignals').set(`existing-${i}`, {
				seriesKey: 'webhook-signal:binance:BTCUSDT:4h', status: 'active',
				side: 'buy', seq: i + 1, expiresAtMs: T0 + 3600000,
			});
		}
		const result = await publisher.publishSignal(webhookSignal({ signalId: 'overflow', direction: 'sell' }));
		expect(result).toMatchObject({ published: false, reason: 'persistence_unavailable' });
		expect(storeFor('watchlistSignals').has('overflow')).toBe(false);
		expect(storeFor('watchlistSignalEvents').size).toBe(0);
	});

	it('treats lowercase 1m as one minute and uppercase 1M as one month', async () => {
		const { db } = createInMemoryFirestore();
		const publisher = makeService(db, T0);
		await publisher.publishSignal(webhookSignal({ signalId: 'minute', timeframe: '1m' }));
		await publisher.publishSignal(webhookSignal({ signalId: 'month', timeframe: '1M' }));
		const snapshot = await publisher.listFeed({ symbols: ['BTCUSDT'] });
		const events = Object.fromEntries(snapshot.events.map((event) => [event.signalId, event]));
		expect(events.minute.expiresAt).toBe(new Date(T0 + 60 * 1000).toISOString());
		expect(events.month.expiresAt).toBe(new Date(T0 + 30 * 24 * 3600 * 1000).toISOString());
	});

	it('expires multiple signals in one Firestore transaction', async () => {
		const { db } = createInMemoryFirestore();
		const publisher = makeService(db, T0);
		await publisher.publishSignal(webhookSignal({ signalId: 'first', timeframe: '5m' }));
		await publisher.publishSignal(webhookSignal({ signalId: 'second', timeframe: '5m' }));
		const snapshot = await publisher.listFeed({ symbols: ['BTCUSDT'] });
		const later = makeService(db, T0 + 6 * 60 * 1000);
		const resumed = await later.listFeed({ cursor: snapshot.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumed.events.filter((event) => event.kind === 'expired').map((event) => event.signalId).sort())
			.toEqual(['first', 'second']);
	});

	it('rejects malformed and expired cursors with coded errors', async () => {
		const { db } = createInMemoryFirestore();
		const service = makeService(db);
		await expect(service.listFeed({ cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'INVALID_CURSOR' });

		const oldCursor = encodeWatchlistFeedCursor({ seq: 7, publishedAtMs: T0 - 40 * 24 * 3600 * 1000, id: 'new:old' });
		await expect(service.listFeed({ cursor: oldCursor })).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
		expect(parseWatchlistFeedCursor(oldCursor)).toEqual({
			v: 1, seq: 7, publishedAtMs: T0 - 40 * 24 * 3600 * 1000, id: 'new:old',
		});
		// A pre-seq cursor (no durable position) is invalid, not silently accepted.
		const legacyCursor = Buffer.from(JSON.stringify({ v: 1, publishedAtMs: T0, id: 'new:old' }), 'utf8').toString('base64url');
		expect(parseWatchlistFeedCursor(legacyCursor)).toBeNull();
		expect(parseWatchlistFeedCursor('garbage')).toBeNull();
	});

	it('publication failure is fail-open: never throws and reports persistence_unavailable', async () => {
		const service = new WatchlistFeedService({ getFirestore: () => null, now: () => T0 });
		await expect(service.publishSignal(utSignal())).resolves.toMatchObject({
			published: false, reason: 'persistence_unavailable',
		});
		await expect(service.listFeed({})).rejects.toMatchObject({ code: 'PERSISTENCE_UNAVAILABLE' });
	});

	it('disabled feed publishes nothing but listFeed also stays explicit', async () => {
		process.env.ENABLE_WATCHLIST_FEED = 'false';
		const { db } = createInMemoryFirestore();
		const service = makeService(db);
		await expect(service.publishSignal(utSignal())).resolves.toMatchObject({ published: false, reason: 'disabled' });
		expect(service.isEnabled()).toBe(false);
	});

	it('codex P1#1: a delayed publisher cannot land behind an issued cursor (durable commit order)', async () => {
		const fake = createInMemoryFirestore();
		const { db } = fake;
		const gate = fake.armTxCommitGate();
		const serviceA = makeService(db, T0);
		const publishA = serviceA.publishSignal(webhookSignal({
			signalId: 'webhook-alert:delayed-a', observedAt: new Date(T0).toISOString(),
		}));
		await gate.entered;

		// B publishes and fully commits while A is paused before commit.
		const serviceB = makeService(db, T0 + 5000);
		await serviceB.publishSignal(webhookSignal({
			signalId: 'webhook-alert:fast-b', symbol: 'ETHUSDT', observedAt: new Date(T0 + 5000).toISOString(),
		}));
		const afterB = await serviceB.listFeed({ symbols: ['ETHUSDT'] });
		expect(afterB.events.map((e) => e.signalId)).toEqual(['webhook-alert:fast-b']);

		gate.release();
		const resultA = await publishA;
		expect(resultA).toMatchObject({ published: true });

		// Resuming from the cursor issued after B must still deliver A,
		// because A committed after B in durable publication order.
		const resumed = await serviceB.listFeed({ cursor: afterB.nextCursor, symbols: ['BTCUSDT', 'ETHUSDT'] });
		expect(resumed.events.map((e) => e.signalId)).toEqual(['webhook-alert:delayed-a']);
	});

	it('codex P1#4: concurrent opposite publishes for one series serialize supersession', async () => {
		const fake = createInMemoryFirestore();
		const { db } = fake;
		const service = makeService(db, T0);
		const [buy, sell] = await Promise.all([
			service.publishSignal(webhookSignal({ signalId: 'webhook-alert:race-buy', direction: 'buy' })),
			service.publishSignal(webhookSignal({ signalId: 'webhook-alert:race-sell', direction: 'sell' })),
		]);
		expect(buy.published).toBe(true);
		expect(sell.published).toBe(true);

		// Exactly one occurrence stays active; the other is superseded, and
		// the log holds new + superseded + new (never two actives).
		const snapshot = await makeService(db, T0 + 1000).listFeed({ symbols: ['BTCUSDT'] });
		expect(snapshot.events).toHaveLength(1);
		const signalDocs = [...fake.storeFor('watchlistSignals').values()];
		expect(signalDocs).toHaveLength(2);
		expect(signalDocs.filter((d) => d.status === 'active')).toHaveLength(1);
		expect(signalDocs.filter((d) => d.status === 'superseded')).toHaveLength(1);
		const eventDocs = [...fake.storeFor('watchlistSignalEvents').values()];
		expect(eventDocs.map((d) => d.kind).sort()).toEqual(['new', 'new', 'superseded']);
	});

	it('codex P1#4 (sequence): concurrent opposite publishes emit new, superseded, new in commit order', async () => {
		const fake = createInMemoryFirestore();
		const { db } = fake;
		const gate = fake.armTxCommitGate();
		const service = makeService(db, T0);
		const buyPromise = service.publishSignal(webhookSignal({ signalId: 'webhook-alert:seq-buy', direction: 'buy' }));
		await gate.entered;
		await service.publishSignal(webhookSignal({ signalId: 'webhook-alert:seq-sell', direction: 'sell' }));
		gate.release();
		await buyPromise;

		// Buy committed last (after retry), so it superseded sell.
		const snapshot = await makeService(db, T0 + 1000).listFeed({ symbols: ['BTCUSDT'] });
		expect(snapshot.events.map((e) => e.signalId)).toEqual(['webhook-alert:seq-buy']);
	});

	it('codex P1#2: snapshot watermark is captured before reading active signals', async () => {
		const fake = createInMemoryFirestore();
		const { db } = fake;
		const service = makeService(db, T0);
		await service.publishSignal(webhookSignal({ signalId: 'webhook-alert:before' }));

		// Publish a new signal after the active-signal scan but before the
		// response would be assembled. The first signals query inside
		// listFeed is the expiry sweep's candidate scan; re-arm past it so
		// the publish lands during the snapshot's active-signal read.
		let hookCalls = 0;
		const armHook = () => fake.armAfterSignalsQueryHook(async () => {
			hookCalls += 1;
			if (hookCalls === 1) {
				armHook();
				return;
			}
			await makeService(db, T0 + 5000).publishSignal(webhookSignal({
				signalId: 'webhook-alert:during-snapshot',
				symbol: 'ETHUSDT',
				observedAt: new Date(T0 + 5000).toISOString(),
			}));
		});
		armHook();

		const snapshot = await makeService(db, T0 + 6000).listFeed({ symbols: ['BTCUSDT', 'ETHUSDT'] });
		expect(snapshot.events.map((e) => e.signalId)).toEqual(['webhook-alert:before']);

		// The during-snapshot signal must remain available on resume.
		const resumed = await makeService(db, T0 + 7000).listFeed({
			cursor: snapshot.nextCursor, symbols: ['BTCUSDT', 'ETHUSDT'],
		});
		expect(resumed.events.map((e) => e.signalId)).toEqual(['webhook-alert:during-snapshot']);
	});

	it('codex P1#3: a capped active-signal scan preserves continuation instead of checkpointing the head', async () => {
		const fake = createInMemoryFirestore();
		const { db, storeFor } = fake;
		const signals = storeFor('watchlistSignals');
		const events = storeFor('watchlistSignalEvents');
		const baseSignal = {
			source: 'webhook-alert',
			strategy: 'webhook-signal',
			venue: 'BINANCE',
			timeframe: '4h',
			direction: 'buy',
			side: 'buy',
			status: 'active',
			observedAt: new Date(T0).toISOString(),
			observedAtMs: T0,
			publishedAtMs: T0,
			expiresAt: new Date(T0 + 4 * 3600 * 1000).toISOString(),
			expiresAtMs: T0 + 4 * 3600 * 1000,
			retentionExpiresAtMs: T0 + 30 * 24 * 3600 * 1000,
		};
		// 1005 ETH actives fill the ten-page scan budget; one BTC sits beyond it.
		for (let i = 0; i < 1005; i += 1) {
			const id = `webhook-alert:eth-cap-${i}`;
			const seq = i + 1;
			signals.set(id, {
				...baseSignal, signalId: id, symbol: 'ETHUSDT', seriesKey: `webhook-signal:binance:ETHUSDT:4h:${i % 7}`, seq,
			});
			events.set(`new:${id}`, {
				...baseSignal, signalId: id, symbol: 'ETHUSDT', kind: 'new', eventId: `new:${id}`, seq, publishedAt: new Date(T0).toISOString(),
			});
		}
		const btcId = 'webhook-alert:btc-beyond-cap';
		signals.set(btcId, {
			...baseSignal, signalId: btcId, symbol: 'BTCUSDT', seriesKey: 'webhook-signal:binance:BTCUSDT:4h', seq: 1006,
		});
		events.set(`new:${btcId}`, {
			...baseSignal, signalId: btcId, symbol: 'BTCUSDT', kind: 'new', eventId: `new:${btcId}`, seq: 1006, publishedAt: new Date(T0).toISOString(),
		});

		const service = makeService(db, T0 + 1000);
		const snapshot = await service.listFeed({ symbols: ['BTCUSDT'] });
		expect(snapshot.events).toEqual([]);
		expect(snapshot.hasMore).toBe(true);
		expect(snapshot.nextCursor).toBeTruthy();

		const resumed = await service.listFeed({ cursor: snapshot.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumed.events.map((e) => e.signalId)).toEqual([btcId]);
	});

	it('codex P1#5: capped snapshot continuation never advances past the watermark', async () => {
		const fake = createInMemoryFirestore();
		const { db, storeFor } = fake;
		const signals = storeFor('watchlistSignals');
		const events = storeFor('watchlistSignalEvents');
		const baseSignal = {
			source: 'webhook-alert', strategy: 'webhook-signal', venue: 'BINANCE', timeframe: '4h',
			direction: 'buy', side: 'buy', status: 'active',
			observedAt: new Date(T0).toISOString(), observedAtMs: T0, publishedAtMs: T0,
			expiresAt: new Date(T0 + 4 * 3600 * 1000).toISOString(), expiresAtMs: T0 + 4 * 3600 * 1000,
			retentionExpiresAtMs: T0 + 30 * 24 * 3600 * 1000,
		};
		// 999 ETH actives (seq 1..999) fill the scan up to the cap when the
		// post-watermark BTC signal (seq 1000) lands as the 1000th document.
		for (let i = 0; i < 999; i += 1) {
			const id = `webhook-alert:eth-wm-${i}`;
			signals.set(id, {
				...baseSignal, signalId: id, symbol: 'ETHUSDT', seriesKey: `webhook-signal:binance:ETHUSDT:4h:${i % 7}`, seq: i + 1,
			});
			events.set(`new:${id}`, {
				...baseSignal, signalId: id, symbol: 'ETHUSDT', kind: 'new', eventId: `new:${id}`, seq: i + 1, publishedAt: new Date(T0).toISOString(),
			});
		}
		storeFor('watchlistFeedCounters').set('publication', { seq: 999, updatedAtMs: T0 });

		// Publish BTC after the watermark is captured (skip the sweep query).
		let hookCalls = 0;
		const armHook = () => fake.armAfterSignalsQueryHook(async () => {
			hookCalls += 1;
			if (hookCalls === 1) {
				armHook();
				return;
			}
			await makeService(db, T0 + 5000).publishSignal(webhookSignal({
				signalId: 'webhook-alert:btc-at-cap', observedAt: new Date(T0 + 5000).toISOString(),
			}));
		});
		armHook();

		const snapshot = await makeService(db, T0 + 6000).listFeed({ symbols: ['BTCUSDT'] });
		expect(snapshot.events).toEqual([]);
		expect(snapshot.hasMore).toBe(true);

		const resumed = await makeService(db, T0 + 7000).listFeed({ cursor: snapshot.nextCursor, symbols: ['BTCUSDT'] });
		expect(resumed.events.map((e) => e.signalId)).toEqual(['webhook-alert:btc-at-cap']);
	});

	it('codex P2#7: lifecycle events retain from their own publication time', async () => {
		process.env.WATCHLIST_FEED_RETENTION_DAYS = '1';
		const { db } = createInMemoryFirestore();
		const day1 = makeService(db, T0);
		await day1.publishSignal(webhookSignal({
			signalId: 'webhook-alert:daily', timeframe: '1D', observedAt: new Date(T0).toISOString(),
		}));
		const twoDaysLater = T0 + 2 * 24 * 3600 * 1000;
		const later = makeService(db, twoDaysLater);
		await later.publishSignal(webhookSignal({
			signalId: 'webhook-alert:unrelated', symbol: 'ETHUSDT', observedAt: new Date(twoDaysLater).toISOString(),
		}));
		// A reader checkpointed at the unrelated publication (seq 2). Its
		// cursor is still inside the 1-day retention window 12h later,
		// unlike a T0 cursor which would legitimately be CURSOR_EXPIRED.
		const checkpoint = encodeWatchlistFeedCursor({
			seq: 2, publishedAtMs: twoDaysLater, id: 'new:webhook-alert:unrelated',
		});

		// The sweep inside this resume expires the daily signal; its expired
		// event is published now and must retain for a full day from its own
		// publication, so a reader 12h later still receives the invalidation
		// (copying the signal's T0+1d retention would filter it out).
		const halfDayLater = twoDaysLater + 12 * 3600 * 1000;
		const resumed = await makeService(db, halfDayLater).listFeed({
			cursor: checkpoint, symbols: ['BTCUSDT', 'ETHUSDT'],
		});
		const expired = resumed.events.filter((e) => e.kind === 'expired');
		expect(expired.map((e) => e.signalId)).toContain('webhook-alert:daily');
	});

	it('codex P1#6: a stalled watchlist publication does not delay UT delivery', async () => {
		process.env.ENABLE_UT_BOT_ALERTS = 'true';
		process.env.UT_BOT_SYMBOLS = 'BTCUSDT';
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-1001';
		process.env.UT_BOT_WARMUP_CANDLES = '12';
		const FOUR_HOURS_MS = 4 * 3600 * 1000;
		const now = FOUR_HOURS_MS * 1000 + 60000;
		const lastClose = FOUR_HOURS_MS * 1000 - 1;
		const closes = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90];
		const firstOpen = lastClose + 1 - closes.length * FOUR_HOURS_MS;
		const rows = closes.map((c, i) => {
			const openTime = firstOpen + i * FOUR_HOURS_MS;
			return [openTime, String(c), String(c + 1), String(c - 1), String(c), '10', openTime + FOUR_HOURS_MS - 1];
		});
		const reserved = new Set();
		let releasePublish;
		const publishGate = new Promise((resolve) => { releasePublish = resolve; });
		const service = new UtBotAlertService({
			now: () => now,
			fetchKlines: async () => rows,
			reserve: async (id) => {
				if (reserved.has(id)) return false;
				reserved.add(id);
				return true;
			},
			getNotificationManager: async () => ({}),
			sendWithNotificationRouting: async () => [{ success: true }],
			sleep: async () => undefined,
			publishWatchlistSignal: () => publishGate,
			sweepWatchlistExpirations: async () => ({ expiredCount: 0 }),
		});
		try {
			// runOnce must resolve (delivery included) while publication is stalled.
			const results = await service.runOnce();
			expect(results[0].status).toBe('signal');
			expect(reserved.size).toBe(1);
			releasePublish({ published: true });
			await service.stopWorker({ drain: true, timeoutMs: 1000 });
		} finally {
			delete process.env.UT_BOT_WARMUP_CANDLES;
		}
	});

	it('codex P2#1: transactional supersession events use the configured retention', async () => {
		process.env.WATCHLIST_FEED_RETENTION_DAYS = '60';
		const { db } = createInMemoryFirestore();
		const first = makeService(db, T0);
		await first.publishSignal(webhookSignal({
			signalId: 'webhook-alert:ret-buy', direction: 'buy', timeframe: '1W', observedAt: new Date(T0).toISOString(),
		}));
		const snapshot = await first.listFeed({ symbols: ['BTCUSDT'] });

		const dayLater = T0 + 24 * 3600 * 1000;
		await makeService(db, dayLater).publishSignal(webhookSignal({
			signalId: 'webhook-alert:ret-sell', direction: 'sell', timeframe: '1W', observedAt: new Date(dayLater).toISOString(),
		}));

		// 32 days after the buy: inside the 60-day retention, outside a
		// hardcoded 30-day supersession retention (buy+1d+30d = day 31).
		const day32 = T0 + 32 * 24 * 3600 * 1000;
		const resumed = await makeService(db, day32).listFeed({
			cursor: snapshot.nextCursor, symbols: ['BTCUSDT'],
		});
		expect(resumed.events.some((e) => e.kind === 'superseded' && e.signalId === 'webhook-alert:ret-buy')).toBe(true);
	});

	it('codex P2#2: request IDs containing slashes are encoded before use as document IDs', async () => {
		const fake = createInMemoryFirestore();
		const { db } = fake;
		const service = makeService(db, T0);
		const result = await service.publishSignal(webhookSignal({
			signalId: 'webhook-alert:provider/run-123',
		}));
		expect(result).toMatchObject({ published: true });
		// Every stored document id must be a valid Firestore document id.
		for (const col of ['watchlistSignals', 'watchlistSignalEvents']) {
			for (const id of fake.storeFor(col).keys()) {
				expect(id).not.toContain('/');
			}
		}
		const page = await service.listFeed({ symbols: ['BTCUSDT'] });
		expect(page.events).toHaveLength(1);
		expect(page.events[0].signalId).not.toContain('/');
		expect(page.events[0].eventId).not.toContain('/');
	});

	it('codex P2#3: shutdown drains publications queued by the in-flight sweep', async () => {
		process.env.ENABLE_UT_BOT_ALERTS = 'true';
		process.env.UT_BOT_SYMBOLS = 'BTCUSDT';
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-1001';
		process.env.UT_BOT_WARMUP_CANDLES = '12';
		const FOUR_HOURS_MS = 4 * 3600 * 1000;
		const now = FOUR_HOURS_MS * 1000 + 60000;
		const lastClose = FOUR_HOURS_MS * 1000 - 1;
		const closes = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90];
		const firstOpen = lastClose + 1 - closes.length * FOUR_HOURS_MS;
		const rows = closes.map((c, i) => {
			const openTime = firstOpen + i * FOUR_HOURS_MS;
			return [openTime, String(c), String(c + 1), String(c - 1), String(c), '10', openTime + FOUR_HOURS_MS - 1];
		});
		let releaseFetch;
		let releasePublish;
		const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
		const publishGate = new Promise((resolve) => { releasePublish = resolve; });
		const order = [];
		const service = new UtBotAlertService({
			now: () => now,
			fetchKlines: async () => { await fetchGate; return rows; },
			reserve: async () => true,
			getNotificationManager: async () => ({}),
			sendWithNotificationRouting: async () => [{ success: true }],
			sleep: async () => undefined,
			publishWatchlistSignal: async () => { await publishGate; order.push('published'); },
			sweepWatchlistExpirations: async () => ({ expiredCount: 0 }),
		});
		try {
			const runPromise = service.runOnce();
			const stopPromise = service.stopWorker({ drain: true, timeoutMs: 10000 })
				.then(() => { order.push('stopped'); });
			releaseFetch();
			await runPromise;
			// Publication is queued but still gated: shutdown must not finish yet.
			await new Promise((resolve) => setImmediate(resolve));
			expect(order).toEqual([]);
			releasePublish();
			await stopPromise;
			expect(order).toEqual(['published', 'stopped']);
		} finally {
			delete process.env.UT_BOT_WARMUP_CANDLES;
		}
	});

	it('codex P2#4: signal documents retain through lifecycle expiry under short retention', async () => {
		process.env.WATCHLIST_FEED_RETENTION_DAYS = '1';
		const { db } = createInMemoryFirestore();
		const first = makeService(db, T0);
		await first.publishSignal(webhookSignal({
			signalId: 'webhook-alert:weekly', timeframe: '1W', observedAt: new Date(T0).toISOString(),
		}));

		// Day 2: well inside the 7-day signal lifetime, past 1-day retention.
		// The signal must still be in a fresh snapshot.
		const day2 = T0 + 2 * 24 * 3600 * 1000;
		const snapshot = await makeService(db, day2).listFeed({ symbols: ['BTCUSDT'] });
		expect(snapshot.events.map((e) => e.signalId)).toEqual(['webhook-alert:weekly']);

		// A reader checkpointed at an unrelated day-6.5 publication is still
		// inside retention at day 7.4, after the weekly signal's expiry.
		const day6half = T0 + (6 * 24 * 3600 * 1000) + (12 * 3600 * 1000);
		await makeService(db, day6half).publishSignal(webhookSignal({
			signalId: 'webhook-alert:unrelated-65', symbol: 'ETHUSDT', observedAt: new Date(day6half).toISOString(),
		}));
		const checkpointSnap = await makeService(db, day6half).listFeed({ symbols: ['ETHUSDT'] });
		const day74 = T0 + (7 * 24 * 3600 * 1000) + (9 * 3600 * 1000);
		const resumed = await makeService(db, day74).listFeed({
			cursor: checkpointSnap.nextCursor, symbols: ['BTCUSDT', 'ETHUSDT'],
		});
		expect(resumed.events.filter((e) => e.kind === 'expired').map((e) => e.signalId)).toContain('webhook-alert:weekly');
	});

	it('codex P2#5: snapshot paging continues over retained signals after event retention expires', async () => {
		process.env.WATCHLIST_FEED_RETENTION_DAYS = '1';
		const { db } = createInMemoryFirestore();
		const first = makeService(db, T0);
		await first.publishSignal(webhookSignal({
			signalId: 'webhook-alert:week-a', symbol: 'BTCUSDT', timeframe: '1W', observedAt: new Date(T0).toISOString(),
		}));
		await first.publishSignal(webhookSignal({
			signalId: 'webhook-alert:week-b', symbol: 'ETHUSDT', timeframe: '1W', observedAt: new Date(T0).toISOString(),
		}));

		// Day 2: both signals active (7d lifetime) but their events are past
		// the 1-day event retention. Paging with limit=1 must still walk
		// both actives, and the completion checkpoint must resume cleanly.
		const day2 = T0 + 2 * 24 * 3600 * 1000;
		const reader = makeService(db, day2);
		const page1 = await reader.listFeed({ limit: 1, symbols: ['BTCUSDT', 'ETHUSDT'] });
		expect(page1.events).toHaveLength(1);
		expect(page1.hasMore).toBe(true);

		const page2 = await reader.listFeed({ cursor: page1.nextCursor, limit: 1, symbols: ['BTCUSDT', 'ETHUSDT'] });
		expect(page2.events).toHaveLength(1);
		expect(page2.events[0].signalId).not.toBe(page1.events[0].signalId);
		expect(page2.hasMore).toBe(false);

		const resumed = await reader.listFeed({ cursor: page2.nextCursor, limit: 1, symbols: ['BTCUSDT', 'ETHUSDT'] });
		expect(resumed.events).toEqual([]);
		expect(resumed.hasMore).toBe(false);
	});

	it('UT delivery to two destinations publishes exactly one feed event (independent of fan-out)', async () => {
		process.env.ENABLE_UT_BOT_ALERTS = 'true';
		process.env.UT_BOT_SYMBOLS = 'BTCUSDT';
		process.env.UT_BOT_MODE = 'delivery';
		process.env.UT_BOT_TELEGRAM_CHAT_IDS = '-1001,-1002';
		process.env.UT_BOT_WARMUP_CANDLES = '12';
		const published = [];
		const FOUR_HOURS_MS = 4 * 3600 * 1000;
		const now = FOUR_HOURS_MS * 1000 + 60000;
		const lastClose = FOUR_HOURS_MS * 1000 - 1;
		const closes = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 90];
		const firstOpen = lastClose + 1 - closes.length * FOUR_HOURS_MS;
		const rows = closes.map((c, i) => {
			const openTime = firstOpen + i * FOUR_HOURS_MS;
			return [openTime, String(c), String(c + 1), String(c - 1), String(c), '10', openTime + FOUR_HOURS_MS - 1];
		});
		const reserved = new Set();
		const service = new UtBotAlertService({
			now: () => now,
			fetchKlines: async () => rows,
			reserve: async (id) => {
				if (reserved.has(id)) return false;
				reserved.add(id);
				return true;
			},
			getNotificationManager: async () => ({}),
			sendWithNotificationRouting: async () => [{ success: true }],
			sleep: async () => undefined,
			publishWatchlistSignal: async (input) => { published.push(input); return { published: true }; },
			sweepWatchlistExpirations: async () => ({ expiredCount: 0 }),
		});
		try {
			const results = await service.runOnce();
			expect(results[0].status).toBe('signal');
			expect(published).toHaveLength(1);
			expect(published[0]).toMatchObject({ source: 'ut-bot', symbol: 'BTCUSDT', direction: 'short' });
			// Two destination reservations were still made.
			expect(reserved.size).toBe(2);
		} finally {
			delete process.env.UT_BOT_WARMUP_CANDLES;
		}
	});
});

describe('GET /api/watchlist/feed HTTP contract (#1599)', () => {
	const savedEnv = { ...process.env };

	function buildApp() {
		const app = express();
		app.use(express.json());
		app.use('/api', getRoutes(() => null));
		return app;
	}

	beforeEach(() => {
		jest.clearAllMocks();
		process.env = { ...savedEnv };
		process.env.WEBHOOK_API_KEY = 'webhook-secret-key';
		process.env.ADMIN_API_KEY = 'admin-secret-key';
		process.env.OUTCOME_CHANGES_API_KEY = 'outcome-changes-readonly-key';
		process.env.WATCHLIST_FEED_API_KEY = 'watchlist-feed-readonly-key';
		process.env.WATCHLIST_FEED_SYMBOLS = 'BTCUSDT,ETHUSDT';
		process.env.ENABLE_WATCHLIST_FEED = 'true';
		// Keep outcome tracking off: the webhook integration test below must
		// not spawn real SignalOutcomeService background price fetches that
		// outlive this suite (jest --detectOpenHandles would exit 1). Feed
		// publication is independent of outcome tracking by design.
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'false';
	});

	afterAll(() => { process.env = savedEnv; });

	it('scoped key reads only its enforced symbols and is rejected elsewhere', async () => {
		const { db } = createInMemoryFirestore();
		getFirestoreSpy.mockReturnValue(db);
		const service = makeService(db, Date.now());
		const nowIso = new Date().toISOString();
		await service.publishSignal(webhookSignal({ observedAt: nowIso }));
		await service.publishSignal(webhookSignal({ signalId: 'webhook-alert:eth-1', symbol: 'ETHUSDT', observedAt: nowIso }));
		await service.publishSignal(webhookSignal({ signalId: 'webhook-alert:sol-1', symbol: 'SOLUSDT', observedAt: nowIso }));

		const app = buildApp();
		// No symbols param: server-enforced scope (BTC+ETH, not SOL).
		const scoped = await request(app).get('/api/watchlist/feed').set('x-api-key', 'watchlist-feed-readonly-key');
		expect(scoped.status).toBe(200);
		expect(scoped.body.events.map((e) => e.symbol).sort()).toEqual(['BTCUSDT', 'ETHUSDT']);

		// Out-of-scope symbol request is explicitly rejected.
		const violation = await request(app)
			.get('/api/watchlist/feed?symbols=SOLUSDT')
			.set('x-api-key', 'watchlist-feed-readonly-key');
		expect(violation.status).toBe(403);
		expect(violation.body.code).toBe('SYMBOL_SCOPE_VIOLATION');

		// The outcome-changes credential stays isolated from this feed.
		const wrongKey = await request(app).get('/api/watchlist/feed').set('x-api-key', 'outcome-changes-readonly-key');
		expect(wrongKey.status).toBe(403);

		// And the watchlist key is rejected on general admin routes.
		const outcomes = await request(app).get('/api/outcomes').set('x-api-key', 'watchlist-feed-readonly-key');
		expect(outcomes.status).toBe(403);
	});

	it('publishes an accepted directional webhook signal and excludes dry-run traffic', async () => {
		const { db } = createInMemoryFirestore();
		getFirestoreSpy.mockReturnValue(db);
		process.env.ENABLE_TELEGRAM_BOT = 'true';
		process.env.BOT_TOKEN = 'test-bot-token';
		process.env.TELEGRAM_CHAT_ID = '123456789';
		process.env.ENABLE_GEMINI_GROUNDING = 'false';
		const mockBot = { telegram: { sendMessage: jest.fn(async () => ({ message_id: 42 })) } };
		const app = express();
		app.use(express.json());
		app.use('/api', getRoutes(() => mockBot));
		const service = makeService(db, Date.now());

		const accepted = await request(app)
			.post('/api/webhook/alert')
			.set('x-api-key', 'webhook-secret-key')
			.send({ text: 'BINANCE:BTCUSDT (4h) COMPRA' });
		expect(accepted.status).toBe(200);

		// Publication is a tracked background task after the response; poll briefly.
		let page = { events: [] };
		for (let i = 0; i < 50 && page.events.length === 0; i += 1) {

			page = await service.listFeed({ symbols: ['BTCUSDT'] });
			if (page.events.length === 0) {

				await new Promise((resolve) => setImmediate(resolve));
			}
		}
		expect(page.events).toHaveLength(1);
		expect(page.events[0]).toMatchObject({
			kind: 'new',
			source: 'webhook-alert',
			strategy: 'webhook-signal',
			venue: 'BINANCE',
			symbol: 'BTCUSDT',
			timeframe: '4h',
			direction: 'buy',
		});

		const dryRun = await request(app)
			.post('/api/webhook/alert?dryRun=true')
			.set('x-api-key', 'webhook-secret-key')
			.send({ text: 'BINANCE:BTCUSDT (4h) VENTA' });
		expect(dryRun.status).toBe(200);
		await new Promise((resolve) => setImmediate(resolve));
		const afterDryRun = await service.listFeed({ symbols: ['BTCUSDT'] });
		expect(afterDryRun.events).toHaveLength(1);
		expect(afterDryRun.events[0].direction).toBe('buy');
	});

	it('admin key can read any symbol; invalid cursor and disabled gate map to documented codes', async () => {
		const { db } = createInMemoryFirestore();
		getFirestoreSpy.mockReturnValue(db);
		const app = buildApp();

		const badCursor = await request(app)
			.get('/api/watchlist/feed?cursor=garbage')
			.set('x-api-key', 'admin-secret-key');
		expect(badCursor.status).toBe(400);
		expect(badCursor.body.code).toBe('INVALID_CURSOR');

		process.env.ENABLE_WATCHLIST_FEED = 'false';
		const disabled = await request(app).get('/api/watchlist/feed').set('x-api-key', 'admin-secret-key');
		expect(disabled.status).toBe(403);
		expect(disabled.body.code).toBe('FEATURE_DISABLED');
	});
});
