'use strict';

const request = require('supertest');
const express = require('express');

jest.mock('../../src/services/monitoring/SentryService', () => ({
	captureException: jest.fn(),
	captureMessage: jest.fn(),
	captureRuntimeError: jest.fn(),
	addBreadcrumb: jest.fn(),
	recordMetric: jest.fn(),
}));

const AlertStorageService = require('../../src/services/storage/AlertStorageService');
const getFirestore = jest.spyOn(AlertStorageService, 'getFirestore');
const { getRoutes } = require('../../src/routes/index');
const {
	encodeOutcomeChangeCursor,
	parseOutcomeChangeCursor,
} = require('../../src/services/storage/outcomeChangeCursor');
const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');

function buildApp() {
	const app = express();
	app.use(express.json());
	app.use('/api', getRoutes(() => null));
	return app;
}

function createTimestamp(isoString) {
	const ms = Date.parse(isoString);
	return {
		toDate: () => new Date(ms),
		toMillis: () => ms,
		seconds: Math.floor(ms / 1000),
		nanoseconds: (ms % 1000) * 1000000,
	};
}

function createInMemoryChangesFirestore(initialDocs = []) {
	const collections = new Map([
		['signalOutcomeChanges', new Map()],
		['tradingSignalOutcomes', new Map()],
	]);
	const queryJournal = [];
	const store = collections.get('signalOutcomeChanges');
	for (const item of initialDocs) {
		store.set(item.id, { ...item.data });
	}

	function makeDocSnapshot(colStore, id, data) {
		return {
			id,
			exists: true,
			data: () => ({ ...data }),
			ref: {
				id,
				update: async (fields) => {
					const current = colStore.get(id) || {};
					colStore.set(id, { ...current, ...fields });
				},
			},
		};
	}

	const db = {
		collection: (name) => {
			if (!collections.has(name)) {
				return {
					doc: (id) => ({
						id,
						set: async () => {},
						get: async () => ({ exists: false }),
					}),
					where: () => ({
						limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
					}),
				};
			}

			const colStore = collections.get(name);
			const buildQuery = (state = { whereClauses: [], after: null, limitVal: null }) => ({
				where: (field, op, val) => buildQuery({
					...state,
					whereClauses: [...state.whereClauses, { field, op, val }],
				}),
				orderBy: () => buildQuery(state),
				startAfter: (ts, docId) => {
					const tsMs = typeof ts?.toMillis === 'function'
						? ts.toMillis()
						: (typeof ts?.toDate === 'function' ? ts.toDate().getTime() : Date.parse(ts));
					return buildQuery({ ...state, after: { ms: tsMs, docId } });
				},
				limit: (n) => buildQuery({ ...state, limitVal: n }),
				get: async () => {
					let entries = Array.from(colStore.entries()).map(([id, data]) => {
						const rawTs = data.recordedAt || data.receivedAt;
						const ms = typeof rawTs?.toMillis === 'function'
							? rawTs.toMillis()
							: (typeof rawTs?.toDate === 'function' ? rawTs.toDate().getTime() : Date.parse(rawTs));
						return { id, data, ms };
					});
					for (const clause of state.whereClauses) {
						if (clause.op === '==') {
							entries = entries.filter((e) => e.data[clause.field] === clause.val);
						} else if (clause.op === '>' || clause.op === '>=' || clause.op === '<' || clause.op === '<=') {
							const toComparable = (v) => {
								if (typeof v?.toMillis === 'function') return v.toMillis();
								if (typeof v?.toDate === 'function') return v.toDate().getTime();
								if (v instanceof Date) return v.getTime();
								if (typeof v === 'string') return Date.parse(v);
								return v;
							};
							const target = toComparable(clause.val);
							entries = entries.filter((e) => {
								const actual = toComparable(e.data[clause.field]);
								if (clause.op === '>') return actual > target;
								if (clause.op === '>=') return actual >= target;
								if (clause.op === '<') return actual < target;
								return actual <= target;
							});
						}
					}
					entries.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.id.localeCompare(b.id)));
					if (state.after) {
						entries = entries.filter((entry) => (
							entry.ms > state.after.ms
							|| (entry.ms === state.after.ms && entry.id > state.after.docId)
						));
					}
					if (state.limitVal !== null) {
						entries = entries.slice(0, state.limitVal);
					}
					const docs = entries.map((e) => makeDocSnapshot(colStore, e.id, e.data));
					if (name === 'signalOutcomeChanges') {
						queryJournal.push({
							after: state.after ? { ...state.after } : null,
							docIds: docs.map((d) => d.id),
						});
					}
					return { empty: docs.length === 0, docs };
				},
			});

			return {
				doc: (id) => ({
					id,
					set: async (data) => {
						const normalized = { ...data };
						if (normalized.recordedAt && typeof normalized.recordedAt.toMillis !== 'function' && !(normalized.recordedAt instanceof Date)) {
							normalized.recordedAt = createTimestamp(new Date().toISOString());
						}
						colStore.set(id, normalized);
					},
					get: async () => {
						const d = colStore.get(id);
						return d ? makeDocSnapshot(colStore, id, d) : { id, exists: false };
					},
				}),
				...buildQuery(),
			};
		},
		batch: () => {
			const ops = [];
			return {
				update: (ref, fields) => ops.push(() => ref.update(fields)),
				set: (ref, data) => ops.push(() => ref.set(data)),
				commit: async () => {
					for (const op of ops) {
						await op();
					}
				},
			};
		},
	};
	return { db, store, outcomesStore: collections.get('tradingSignalOutcomes'), queryJournal };
}

describe('GET /api/outcomes/changes & incremental outcome change persistence', () => {
	const savedEnv = { ...process.env };

	beforeEach(() => {
		jest.clearAllMocks();
		process.env = { ...savedEnv };
		process.env.WEBHOOK_API_KEY = 'webhook-secret-key';
		process.env.ADMIN_API_KEY = 'admin-secret-key';
		process.env.BINANCE_TRADING_API_KEY = 'trading-secret-key';
		process.env.OUTCOME_CHANGES_API_KEY = 'outcome-changes-readonly-key';
		process.env.ENABLE_BINANCE_TRADING = 'true';
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
	});

	afterAll(() => {
		process.env = savedEnv;
	});

	describe('cursor encoding/decoding', () => {
		test('round-trips composite cursor with recordedAt and eventId', () => {
			const ts = '2026-12-10T10:00:00.000Z';
			const encoded = encodeOutcomeChangeCursor({ recordedAt: ts, id: 'sig1:1h' });
			expect(typeof encoded).toBe('string');
			const decoded = parseOutcomeChangeCursor(encoded);
			expect(decoded).toEqual({
				v: 1,
				recordedAt: ts,
				id: 'sig1:1h',
			});
		});

		test('returns null for malformed cursors', () => {
			expect(parseOutcomeChangeCursor('')).toBeNull();
			expect(parseOutcomeChangeCursor('not-valid-base64-json!')).toBeNull();
		});

		test('rejects cursor IDs that are invalid Firestore document IDs', () => {
			for (const badId of ['a/b', '.', '..', '__reserved__']) {
				const token = Buffer.from(JSON.stringify({
					v: 1,
					recordedAt: '2026-12-10T10:00:00.000Z',
					id: badId,
				}), 'utf8').toString('base64url');
				expect(parseOutcomeChangeCursor(token)).toBeNull();
				expect(encodeOutcomeChangeCursor({ recordedAt: '2026-12-10T10:00:00.000Z', id: badId })).toBeNull();
			}
		});

		test('preserves sub-millisecond timestamp precision in cursor round-trip', () => {
			const encoded = encodeOutcomeChangeCursor({
				recordedAt: '2026-12-10T10:00:00.123Z',
				recordedAtSeconds: 1796896800,
				recordedAtNanoseconds: 123456789,
				id: 'sig1:1h',
			});
			expect(parseOutcomeChangeCursor(encoded)).toEqual({
				v: 1,
				recordedAt: '2026-12-10T10:00:00.123Z',
				recordedAtSeconds: 1796896800,
				recordedAtNanoseconds: 123456789,
				id: 'sig1:1h',
			});
		});
	});

	describe('scoped authorization', () => {
		test('allows OUTCOME_CHANGES_API_KEY on GET /api/outcomes/changes', async () => {
			const { db } = createInMemoryChangesFirestore([]);
			getFirestore.mockReturnValue(db);
			const app = buildApp();

			const res = await request(app)
				.get('/api/outcomes/changes')
				.set('x-api-key', 'outcome-changes-readonly-key');

			expect(res.status).toBe(200);
			expect(res.body.changes).toEqual([]);
			expect(res.body.count).toBe(0);
			expect(res.body.hasMore).toBe(false);
		});

		test('rejects OUTCOME_CHANGES_API_KEY on trading, replay, webhook, and general outcome routes', async () => {
			const { db } = createInMemoryChangesFirestore([]);
			getFirestore.mockReturnValue(db);
			const app = buildApp();

			const tradingRes = await request(app)
				.get('/api/trading/binance/orders')
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(tradingRes.status).toBe(403);

			const replayRes = await request(app)
				.post('/api/alerts/alert-123/replay')
				.set('x-api-key', 'outcome-changes-readonly-key')
				.send({});
			expect(replayRes.status).toBe(403);

			const webhookRes = await request(app)
				.post('/api/webhook/alert')
				.set('x-api-key', 'outcome-changes-readonly-key')
				.send({ text: 'test' });
			expect(webhookRes.status).toBe(403);

			const outcomesRes = await request(app)
				.get('/api/outcomes')
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(outcomesRes.status).toBe(403);
		});

		test('returns 401 when credentials are missing and 403 when invalid', async () => {
			const { db } = createInMemoryChangesFirestore([]);
			getFirestore.mockReturnValue(db);
			const app = buildApp();

			const missingRes = await request(app).get('/api/outcomes/changes');
			expect(missingRes.status).toBe(401);

			const invalidRes = await request(app)
				.get('/api/outcomes/changes')
				.set('x-api-key', 'wrong-key');
			expect(invalidRes.status).toBe(403);
		});
	});

	describe('pagination, equal timestamps, filters, expiration, and persistence errors', () => {
		test('pages through equal-timestamp events without gaps and filters by exchange/symbol', async () => {
			const now = new Date();
			const t1 = new Date(now.getTime() - 60_000).toISOString();
			const t2 = new Date(now.getTime() - 30_000).toISOString();
			const { db } = createInMemoryChangesFirestore([
				{
					id: 'sigA:1h',
					data: {
						eventId: 'sigA:1h',
						outcomeId: 'sigA',
						exchange: 'BINANCE',
						symbol: 'BTCUSDT',
						horizon: '1h',
						state: 'evaluated',
						recordedAt: createTimestamp(t1),
						receivedAt: new Date(now.getTime() - 3600_000).toISOString(),
					},
				},
				{
					id: 'sigA:4h',
					data: {
						eventId: 'sigA:4h',
						outcomeId: 'sigA',
						exchange: 'BINANCE',
						symbol: 'BTCUSDT',
						horizon: '4h',
						state: 'unavailable',
						reason: 'market_data_unavailable',
						recordedAt: createTimestamp(t1),
						receivedAt: new Date(now.getTime() - 3600_000).toISOString(),
					},
				},
				{
					id: 'sigB:1D',
					data: {
						eventId: 'sigB:1D',
						outcomeId: 'sigB',
						exchange: 'NASDAQ',
						symbol: 'AAPL',
						horizon: '1D',
						state: 'evaluated',
						recordedAt: createTimestamp(t2),
						receivedAt: new Date(now.getTime() - 86400_000).toISOString(),
					},
				},
			]);
			getFirestore.mockReturnValue(db);
			const app = buildApp();

			// Page 1 (limit=1) -> sigA:1h
			const page1 = await request(app)
				.get('/api/outcomes/changes?limit=1')
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(page1.status).toBe(200);
			expect(page1.body.changes).toHaveLength(1);
			expect(page1.body.changes[0].eventId).toBe('sigA:1h');
			expect(page1.body.hasMore).toBe(true);
			expect(typeof page1.body.nextCursor).toBe('string');

			// Retry Page 1 -> identical eventId
			const retry1 = await request(app)
				.get('/api/outcomes/changes?limit=1')
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(retry1.body.changes[0].eventId).toBe('sigA:1h');

			// Page 2 using nextCursor -> sigA:4h (same timestamp t1!)
			const page2 = await request(app)
				.get(`/api/outcomes/changes?limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`)
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(page2.status).toBe(200);
			expect(page2.body.changes).toHaveLength(1);
			expect(page2.body.changes[0].eventId).toBe('sigA:4h');
			expect(page2.body.changes[0].state).toBe('unavailable');
			expect(page2.body.hasMore).toBe(true);

			// Page 3 -> sigB:1D
			const page3 = await request(app)
				.get(`/api/outcomes/changes?limit=1&cursor=${encodeURIComponent(page2.body.nextCursor)}`)
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(page3.status).toBe(200);
			expect(page3.body.changes).toHaveLength(1);
			expect(page3.body.changes[0].eventId).toBe('sigB:1D');
			expect(page3.body.hasMore).toBe(false);

			// Page 4 -> empty page preserves cursor
			const page4 = await request(app)
				.get(`/api/outcomes/changes?limit=1&cursor=${encodeURIComponent(page3.body.nextCursor)}`)
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(page4.status).toBe(200);
			expect(page4.body.changes).toEqual([]);
			expect(page4.body.hasMore).toBe(false);
			expect(page4.body.nextCursor).toBe(page3.body.nextCursor);

			// Filter by exchange & symbol
			const filtered = await request(app)
				.get('/api/outcomes/changes?exchange=binance&symbol=btcusdt')
				.set('x-api-key', 'outcome-changes-readonly-key');
			expect(filtered.status).toBe(200);
			expect(filtered.body.changes.map((c) => c.eventId)).toEqual(['sigA:1h', 'sigA:4h']);
		});

		test('returns 410 CURSOR_EXPIRED for cursors older than retention', async () => {
			process.env.SIGNAL_OUTCOME_RETENTION_DAYS = '30';
			const { db } = createInMemoryChangesFirestore([]);
			getFirestore.mockReturnValue(db);
			const app = buildApp();

			const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
			const expiredCursor = encodeOutcomeChangeCursor({ recordedAt: oldDate, id: 'old:1h' });

			const res = await request(app)
				.get(`/api/outcomes/changes?cursor=${encodeURIComponent(expiredCursor)}`)
				.set('x-api-key', 'outcome-changes-readonly-key');

			expect(res.status).toBe(410);
			expect(res.body.code).toBe('CURSOR_EXPIRED');
		});

		test('returns 503 when Firestore persistence is unavailable', async () => {
			getFirestore.mockReturnValue(null);
			const app = buildApp();

			const res = await request(app)
				.get('/api/outcomes/changes')
				.set('x-api-key', 'outcome-changes-readonly-key');

			expect(res.status).toBe(503);
			expect(res.body.code).toBe('PERSISTENCE_UNAVAILABLE');
		});
	});

	describe('filtered empty tails and lookahead at the page boundary', () => {
		function makeEvent(id, symbol, recordedMs) {
			return {
				id,
				data: {
					eventId: id,
					outcomeId: id.split(':')[0],
					exchange: 'BINANCE',
					symbol,
					horizon: '1h',
					state: 'evaluated',
					recordedAt: createTimestamp(new Date(recordedMs).toISOString()),
					expiresAt: createTimestamp(new Date(recordedMs + (40 * 24 * 60 * 60 * 1000)).toISOString()),
					price: 100,
					return: 1,
				},
			};
		}

		test('repeat polls do not reread a traversed non-matching tail, and a new matching event still arrives', async () => {
			const baseMs = Date.now() - 5000;
			const docs = [makeEvent('btc-1:1h', 'BTCUSDT', baseMs)];
			for (let i = 0; i < 98; i++) {
				docs.push(makeEvent(`eth-${String(i).padStart(3, '0')}:1h`, 'ETHUSDT', baseMs + ((i + 1) * 1000)));
			}
			const { db, store, queryJournal } = createInMemoryChangesFirestore(docs);
			getFirestore.mockReturnValue(db);

			const first = await signalOutcomeService.listOutcomeChanges({ limit: 50, symbol: 'BTCUSDT' });
			expect(first.changes.map((c) => c.eventId)).toEqual(['btc-1:1h']);
			expect(first.hasMore).toBe(false);
			// The opaque cursor must advance past all 98 scanned ETH non-matches,
			// not stop at the last returned BTC event.
			const firstCursor = parseOutcomeChangeCursor(first.nextCursor);
			expect(firstCursor).toMatchObject({ id: 'eth-097:1h' });
			expect(queryJournal[0].docIds).toHaveLength(99);

			// Two repeat polls with the saved cursor must not reread the traversed tail.
			const beforeRepeat = queryJournal.length;
			const repeat1 = await signalOutcomeService.listOutcomeChanges({
				limit: 50, symbol: 'BTCUSDT', cursor: first.nextCursor,
			});
			expect(repeat1.changes).toEqual([]);
			expect(repeat1.hasMore).toBe(false);
			expect(repeat1.nextCursor).toBe(first.nextCursor);
			expect(queryJournal.slice(beforeRepeat)).toHaveLength(1);
			expect(queryJournal[beforeRepeat].docIds).toEqual([]);

			const repeat2 = await signalOutcomeService.listOutcomeChanges({
				limit: 50, symbol: 'BTCUSDT', cursor: repeat1.nextCursor,
			});
			expect(repeat2.changes).toEqual([]);
			expect(repeat2.nextCursor).toBe(first.nextCursor);
			expect(queryJournal[queryJournal.length - 1].docIds).toEqual([]);

			// A newly appended matching event is still delivered on the next poll.
			const newMatch = makeEvent('btc-2:1h', 'BTCUSDT', baseMs + (200 * 1000));
			store.set(newMatch.id, { ...newMatch.data });
			const afterAppend = await signalOutcomeService.listOutcomeChanges({
				limit: 50, symbol: 'BTCUSDT', cursor: repeat2.nextCursor,
			});
			expect(afterAppend.changes.map((c) => c.eventId)).toEqual(['btc-2:1h']);
			expect(queryJournal[queryJournal.length - 1].docIds).toEqual(['btc-2:1h']);
		});

		test('lookahead match at a page boundary is not passed by the cursor and still arrives on the next poll', async () => {
			const baseMs = Date.now() - 5000;
			// A full 100-document page: one BTC match followed by 99 ETH non-matches.
			const docs = [makeEvent('btc-1:1h', 'BTCUSDT', baseMs)];
			for (let i = 0; i < 99; i++) {
				docs.push(makeEvent(`eth-${String(i).padStart(3, '0')}:1h`, 'ETHUSDT', baseMs + ((i + 1) * 1000)));
			}
			// The (limit+1)th match — the lookahead — lives on the next page.
			const lookahead = makeEvent('btc-2:1h', 'BTCUSDT', baseMs + (100 * 1000));
			const { db, queryJournal } = createInMemoryChangesFirestore([...docs, lookahead]);
			getFirestore.mockReturnValue(db);

			const first = await signalOutcomeService.listOutcomeChanges({ limit: 1, symbol: 'BTCUSDT' });
			expect(first.changes.map((c) => c.eventId)).toEqual(['btc-1:1h']);
			expect(first.hasMore).toBe(true);
			// The cursor must stop at the last safely inspected non-match of page 1,
			// before the unreturned BTC lookahead match on page 2.
			const firstCursor = parseOutcomeChangeCursor(first.nextCursor);
			expect(firstCursor).toMatchObject({ id: 'eth-098:1h' });
			expect(queryJournal).toHaveLength(2);

			const beforeSecond = queryJournal.length;
			const second = await signalOutcomeService.listOutcomeChanges({
				limit: 1, symbol: 'BTCUSDT', cursor: first.nextCursor,
			});
			expect(second.changes.map((c) => c.eventId)).toEqual(['btc-2:1h']);
			expect(queryJournal.slice(beforeSecond)).toHaveLength(1);
			// Only the lookahead is reread — not the 99 traversed non-matches.
			expect(queryJournal[beforeSecond].docIds).toEqual(['btc-2:1h']);
		});
	});

	describe('atomic change recording helper', () => {
		test('buildOutcomeChangeRecord produces deterministic eventId and sanitized fields', () => {
			expect(typeof signalOutcomeService.buildOutcomeChangeRecord).toBe('function');
			const record = signalOutcomeService.buildOutcomeChangeRecord({
				outcomeId: 'out-42',
				exchange: 'binance',
				symbol: 'ethusdt',
				horizon: '1D',
				outcome: { status: 'evaluated', price: 3200.5, return: 4.25 },
				receivedAt: '2026-12-08T10:00:00.000Z',
				recordedAt: new Date('2026-12-10T10:00:00.000Z'),
			});

			expect(record.eventId).toBe('out-42:1D');
			expect(record.outcomeId).toBe('out-42');
			expect(record.exchange).toBe('BINANCE');
			expect(record.symbol).toBe('ETHUSDT');
			expect(record.horizon).toBe('1D');
			expect(record.state).toBe('evaluated');
			expect(record.price).toBe(3200.5);
			expect(record.return).toBe(4.25);
			expect(record.reason).toBeUndefined();
		});

		test('evaluatePendingOutcomes atomically persists change records for late/unavailable transitions and surfaces via API', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			const { db, outcomesStore } = createInMemoryChangesFirestore([]);
			getFirestore.mockReturnValue(db);

			const twoDaysAgoMs = Date.now() - (2 * 24 * 60 * 60 * 1000);
			const receivedAtIso = new Date(twoDaysAgoMs).toISOString();
			const target1dIso = new Date(twoDaysAgoMs + (24 * 60 * 60 * 1000)).toISOString();

			// Signal received 2 days ago on an unsupported exchange: 1h was already evaluated,
			// 1D is still pending and transitions to terminal 'unavailable' during evaluatePendingOutcomes().
			outcomesStore.set('late-sig-1', {
				symbol: 'FOOBAR',
				exchange: 'UNSUPPORTED_EX',
				side: 'BUY',
				price: null,
				receivedAt: createTimestamp(receivedAtIso),
				outcomeEvaluated: false,
				outcomes: {
					'1h': { status: 'evaluated', price: 101, return: 1.0 },
					'1D': { status: 'pending', targetTime: target1dIso },
					'1W': { status: 'pending', targetTime: new Date(twoDaysAgoMs + (7 * 24 * 60 * 60 * 1000)).toISOString() },
				},
			});

			const sweepRes = await signalOutcomeService.evaluatePendingOutcomes({ ignoreLease: true });
			expect(sweepRes.evaluatedCount).toBe(1);

			// Re-running evaluatePendingOutcomes is a no-op and does not duplicate change records
			const sweepRetry = await signalOutcomeService.evaluatePendingOutcomes({ ignoreLease: true });
			expect(sweepRetry.evaluatedCount).toBe(0);

			const app = buildApp();
			const res = await request(app)
				.get('/api/outcomes/changes?exchange=UNSUPPORTED_EX&symbol=FOOBAR')
				.set('x-api-key', 'outcome-changes-readonly-key');

			expect(res.status).toBe(200);
			expect(res.body.changes.map((c) => c.eventId)).toEqual(['late-sig-1:1D', 'late-sig-1:1W']);
			expect(res.body.changes[0]).toMatchObject({
				eventId: 'late-sig-1:1D',
				outcomeId: 'late-sig-1',
				exchange: 'UNSUPPORTED_EX',
				symbol: 'FOOBAR',
				horizon: '1D',
				state: 'unavailable',
			});
		});

		test('excludes expired records before applying scan budget when >1000 expired records precede retained events', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_RETENTION_DAYS = '30';
			const nowMs = Date.now();
			const expiredMs = nowMs - (35 * 24 * 60 * 60 * 1000);
			const retainedIso = new Date(nowMs - (60 * 1000)).toISOString();

			const docs = [];
			for (let i = 0; i < 1001; i++) {
				const tsIso = new Date(expiredMs + i).toISOString();
				docs.push({
					id: `expired-${String(i).padStart(4, '0')}:1h`,
					data: {
						eventId: `expired-${String(i).padStart(4, '0')}:1h`,
						outcomeId: `expired-${i}`,
						exchange: 'BINANCE',
						symbol: 'BTCUSDT',
						horizon: '1h',
						state: 'evaluated',
						recordedAt: createTimestamp(tsIso),
						expiresAt: createTimestamp(new Date(nowMs - 1000).toISOString()),
					},
				});
			}
			docs.push({
				id: 'retained-1:1h',
				data: {
					eventId: 'retained-1:1h',
					outcomeId: 'retained-1',
					exchange: 'BINANCE',
					symbol: 'BTCUSDT',
					horizon: '1h',
					state: 'evaluated',
					recordedAt: createTimestamp(retainedIso),
					expiresAt: createTimestamp(new Date(nowMs + 86400000).toISOString()),
					price: 99000,
					return: 1.5,
				},
			});

			const { db } = createInMemoryChangesFirestore(docs);
			getFirestore.mockReturnValue(db);

			const res = await signalOutcomeService.listOutcomeChanges({ limit: 50 });
			expect(res.changes.map((c) => c.eventId)).toEqual(['retained-1:1h']);
			expect(res.hasMore).toBe(false);
		});

		test('returns 403 FEATURE_DISABLED without querying Firestore when ENABLE_SIGNAL_OUTCOME_TRACKING=false', async () => {
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'false';
			const app = buildApp();
			const res = await request(app)
				.get('/api/outcomes/changes')
				.set('x-api-key', 'outcome-changes-readonly-key');

			expect(res.status).toBe(403);
			expect(res.body.code).toBe('FEATURE_DISABLED');
			expect(getFirestore).not.toHaveBeenCalled();
		});

		test('records Firestore read success and failure metrics for change-feed queries', async () => {
			const { firestoreWriteMetricsService } = require('../../src/services/storage/FirestoreWriteMetricsService');
			const successSpy = jest.spyOn(firestoreWriteMetricsService, 'recordReadSuccess');
			const failureSpy = jest.spyOn(firestoreWriteMetricsService, 'recordReadFailure');

			const { db } = createInMemoryChangesFirestore([]);
			getFirestore.mockReturnValueOnce(db);
			await signalOutcomeService.listOutcomeChanges({ limit: 10 });
			expect(successSpy).toHaveBeenCalledWith('signalOutcomes');

			getFirestore.mockReturnValueOnce(null);
			await expect(signalOutcomeService.listOutcomeChanges({ limit: 10 })).rejects.toMatchObject({
				code: 'PERSISTENCE_UNAVAILABLE',
			});
			expect(failureSpy).toHaveBeenCalledWith('signalOutcomes', 'uninitialized');

			successSpy.mockRestore();
			failureSpy.mockRestore();
		});
	});
});
