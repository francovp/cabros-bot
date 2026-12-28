const {
	DeliveryHealthIncidentService,
	classifyDeliveryHealthState,
	sanitizeReasonCategory,
	resolveRunbookRef,
} = require('../../src/services/storage/DeliveryHealthIncidentService');
const AlertStorageService = require('../../src/services/storage/AlertStorageService');
const { adminSseService } = require('../../src/services/sse/AdminSseService');

function createInMemoryFirestore() {
	const collections = new Map();

	function ensureCollection(name) {
		if (!collections.has(name)) {
			collections.set(name, new Map());
		}
		return collections.get(name);
	}

	function makeDocRef(colName, id) {
		return {
			id,
			_colName: colName,
			async get() {
				const col = ensureCollection(colName);
				const data = col.get(id);
				return {
					id,
					exists: Boolean(data),
					data: () => (data ? { ...data } : undefined),
				};
			},
			async set(data, options = {}) {
				const col = ensureCollection(colName);
				const existing = col.get(id) || {};
				col.set(id, options.merge ? { ...existing, ...data } : { ...data });
			},
		};
	}

	function makeQuery(colName, filters = [], orders = [], startAfterVals = null, limitVal = null) {
		return {
			where(field, op, value) {
				return makeQuery(colName, [...filters, { field, op, value }], orders, startAfterVals, limitVal);
			},
			orderBy(field, dir = 'asc') {
				return makeQuery(colName, filters, [...orders, { field, dir }], startAfterVals, limitVal);
			},
			startAfter(...vals) {
				return makeQuery(colName, filters, orders, vals, limitVal);
			},
			limit(n) {
				return makeQuery(colName, filters, orders, startAfterVals, n);
			},
			async get() {
				const col = ensureCollection(colName);
				let entries = Array.from(col.entries()).map(([id, data]) => ({ id, data: { ...data } }));

				const toMs = (v) => {
					if (v && typeof v.toMillis === 'function') return v.toMillis();
					if (v && typeof v.toDate === 'function') return v.toDate().getTime();
					if (v && typeof v.seconds === 'number') return (v.seconds * 1000) + Math.floor((v.nanoseconds || 0) / 1e6);
					return v;
				};

				for (const f of filters) {
					entries = entries.filter((entry) => {
						const val = entry.data[f.field];
						const normVal = toMs(val);
						const normTarget = toMs(f.value);
						if (f.op === '>') return normVal > normTarget;
						if (f.op === '==') return normVal === normTarget;
						if (f.op === '!=') return normVal !== normTarget && normVal !== undefined;
						return true;
					});
				}

				if (orders.length > 0) {
					entries.sort((a, b) => {
						for (const o of orders) {
							const isDocId = typeof o.field !== 'string' || o.field === '__name__';
							const av = isDocId ? a.id : a.data[o.field];
							const bv = isDocId ? b.id : b.data[o.field];
							const na = toMs(av);
							const nb = toMs(bv);
							if (na < nb) return o.dir === 'desc' ? 1 : -1;
							if (na > nb) return o.dir === 'desc' ? -1 : 1;
						}
						return 0;
					});
				}

				if (startAfterVals && startAfterVals.length > 0) {
					const [cursorTs, cursorId] = startAfterVals;
					const cursorMs = toMs(cursorTs);
					entries = entries.filter((entry) => {
						const recMs = toMs(entry.data.recordedAt);
						if (recMs > cursorMs) return true;
						if (recMs === cursorMs && entry.id > cursorId) return true;
						return false;
					});
				}

				if (typeof limitVal === 'number') {
					entries = entries.slice(0, limitVal);
				}

				return {
					empty: entries.length === 0,
					size: entries.length,
					docs: entries.map((entry) => ({
						id: entry.id,
						exists: true,
						data: () => ({ ...entry.data }),
					})),
				};
			},
		};
	}

	return {
		_collections: collections,
		collection(name) {
			return {
				doc(id) {
					const docId = id || `auto_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
					return makeDocRef(name, docId);
				},
				where(field, op, value) {
					return makeQuery(name, [{ field, op, value }]);
				},
				orderBy(field, dir = 'asc') {
					return makeQuery(name, [], [{ field, dir }]);
				},
				async get() {
					return makeQuery(name).get();
				},
			};
		},
		async runTransaction(fn) {
			const staged = [];
			const tx = {
				async get(docRef) {
					return docRef.get();
				},
				set(docRef, data, options) {
					staged.push(() => docRef.set(data, options));
				},
			};
			const result = await fn(tx);
			for (const apply of staged) {
				await apply();
			}
			return result;
		},
	};
}

describe('DeliveryHealthIncidentService', () => {
	let firestore;
	let getFirestoreSpy;

	beforeEach(() => {
		firestore = createInMemoryFirestore();
		getFirestoreSpy = jest.spyOn(AlertStorageService, 'getFirestore').mockReturnValue(firestore);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	test('links degradation and recovery between polls to one incident across restarts/replicas', async () => {
		const replicaA = new DeliveryHealthIncidentService();
		const replicaB = new DeliveryHealthIncidentService();

		const onsetAt = '2026-12-10T10:00:00.000Z';
		const recoveredAt = '2026-12-10T10:02:00.000Z';

		await replicaA.recordObservation({
			component: 'delivery:telegram',
			state: 'failing',
			reasonCategory: 'RATE_LIMITED',
			observedAt: onsetAt,
		});

		// Simulated restart / different replica observes recovery
		await replicaB.recordObservation({
			component: 'delivery:telegram',
			state: 'healthy',
			reasonCategory: 'RECOVERED',
			observedAt: recoveredAt,
		});

		const timeline = await replicaB.listIncidents({
			nowMs: Date.parse('2026-12-10T10:03:00.000Z'),
		});

		expect(timeline.historyAvailable).toBe(true);
		expect(timeline.transitions).toHaveLength(2);
		expect(timeline.transitions[0].incidentId).toBe(timeline.transitions[1].incidentId);
		expect(timeline.transitions[0]).toMatchObject({
			component: 'delivery:telegram',
			transition: 'opened',
			observedState: 'failing',
			incidentOnsetAt: onsetAt,
			observedAt: onsetAt,
			reasonCategory: 'RATE_LIMITED',
			runbookRef: 'RUNBOOK.md#2-telegram-429-exhaustion',
		});
		expect(timeline.transitions[1]).toMatchObject({
			component: 'delivery:telegram',
			transition: 'recovered',
			observedState: 'healthy',
			incidentOnsetAt: onsetAt,
			observedAt: recoveredAt,
			reasonCategory: 'RECOVERED',
		});
		expect(timeline.activeIncidents).toHaveLength(0);
	});

	test('concurrent observations and repeated same-state samples do not create duplicate incidents', async () => {
		const service = new DeliveryHealthIncidentService();
		const t1 = '2026-12-10T10:00:00.000Z';
		const t2 = '2026-12-10T10:00:05.000Z';
		const t3 = '2026-12-10T10:00:10.000Z';

		await Promise.all([
			service.recordObservation({
				component: 'admin-paging',
				state: 'degraded',
				reasonCategory: 'PROVIDER_ERROR',
				observedAt: t1,
			}),
			service.recordObservation({
				component: 'admin-paging',
				state: 'degraded',
				reasonCategory: 'PROVIDER_ERROR',
				observedAt: t2,
			}),
		]);

		await service.recordObservation({
			component: 'admin-paging',
			state: 'degraded',
			reasonCategory: 'PROVIDER_ERROR',
			observedAt: t3,
		});

		const timeline = await service.listIncidents({
			nowMs: Date.parse('2026-12-10T10:01:00.000Z'),
		});

		expect(timeline.transitions).toHaveLength(1);
		expect(timeline.activeIncidents).toHaveLength(1);
		expect(timeline.activeIncidents[0].incidentId).toBe(timeline.transitions[0].incidentId);
	});

	test('distinguishes unknown and stale evidence from recovery and reports sampling gaps', async () => {
		const service = new DeliveryHealthIncidentService({
			staleAfterMs: 60_000,
			samplingGapThresholdMs: 60_000,
		});

		await service.recordObservation({
			component: 'delivery:whatsapp',
			state: 'degraded',
			reasonCategory: 'PROVIDER_ERROR',
			observedAt: '2026-12-10T10:00:00.000Z',
		});

		// Unknown sample must NOT close the incident as recovered
		await service.recordObservation({
			component: 'delivery:whatsapp',
			state: 'unknown',
			reasonCategory: 'UNKNOWN',
			observedAt: '2026-12-10T10:00:30.000Z',
		});

		const timeline = await service.listIncidents({
			nowMs: Date.parse('2026-12-10T10:05:00.000Z'),
		});

		expect(timeline.transitions).toHaveLength(1);
		expect(timeline.activeIncidents).toHaveLength(1);
		expect(timeline.activeIncidents[0]).toMatchObject({
			component: 'delivery:whatsapp',
			stale: true,
			evidenceStatus: 'stale',
		});
		expect(timeline.samplingGaps.detected).toBe(true);
		expect(timeline.samplingGaps.count).toBeGreaterThanOrEqual(1);
	});

	test('supports forward opaque cursor pagination and omits sensitive fields', async () => {
		const service = new DeliveryHealthIncidentService();

		await service.recordObservation({
			component: 'delivery:telegram',
			state: 'failing',
			reasonCategory: 'RATE_LIMITED',
			observedAt: '2026-12-10T10:00:00.000Z',
			error: 'Bearer secret-token chatId=120363423602228635@g.us',
		});
		await service.recordObservation({
			component: 'delivery:telegram',
			state: 'healthy',
			reasonCategory: 'RECOVERED',
			observedAt: '2026-12-10T10:01:00.000Z',
		});
		await service.recordObservation({
			component: 'delivery:discord',
			state: 'degraded',
			reasonCategory: 'RATE_LIMITED',
			observedAt: '2026-12-10T10:02:00.000Z',
		});

		const page1 = await service.listIncidents({ limit: 2, nowMs: Date.parse('2026-12-10T10:02:30.000Z') });
		expect(page1.transitions).toHaveLength(2);
		expect(page1.hasMore).toBe(true);
		expect(typeof page1.nextCursor).toBe('string');

		const serialized = JSON.stringify(page1);
		expect(serialized).not.toContain('secret-token');
		expect(serialized).not.toContain('120363423602228635');

		const page2 = await service.listIncidents({
			limit: 2,
			cursor: page1.nextCursor,
			nowMs: Date.parse('2026-12-10T10:02:30.000Z'),
		});
		expect(page2.transitions).toHaveLength(1);
		expect(page2.hasMore).toBe(false);
		expect(page2.nextCursor).toBeNull();
	});

	test('throws PERSISTENCE_UNAVAILABLE when Firestore is not initialized', async () => {
		getFirestoreSpy.mockReturnValue(null);
		const service = new DeliveryHealthIncidentService();

		await expect(service.listIncidents()).rejects.toMatchObject({
			code: 'PERSISTENCE_UNAVAILABLE',
		});
	});

	test('helper classifiers match existing delivery health thresholds and sanitize categories', () => {
		expect(classifyDeliveryHealthState({ success: 0, failure: 0 })).toBe('unknown');
		expect(classifyDeliveryHealthState({ success: 0, failure: 2 })).toBe('failing');
		expect(classifyDeliveryHealthState({ success: 1, failure: 2 })).toBe('degraded');
		expect(classifyDeliveryHealthState({ success: 2, failure: 1 })).toBe('healthy');
		expect(sanitizeReasonCategory('rate limited: 429 from https://api.telegram.org/bot123:abc')).toBe('PROVIDER_ERROR');
		expect(sanitizeReasonCategory('RATE_LIMITED')).toBe('RATE_LIMITED');
		expect(resolveRunbookRef('delivery:discord', 'RATE_LIMITED')).toBe('RUNBOOK.md#4-discord-429-exhausted');
	});

	test('classifyDeliveryHealthState prefers recentObservations over cumulative counters (#1710)', () => {
		const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
		const recentObservations = Array.from({ length: 20 }, (_, i) => ({
			success: false,
			at: baseMs + i * 1000,
		}));
		expect(classifyDeliveryHealthState(
			{ success: 100, failure: 20, recentObservations },
			{ nowMs: baseMs + 25_000 },
		)).toBe('failing');
		expect(classifyDeliveryHealthState(
			{ success: 100, failure: 20, recentObservations },
			{ nowMs: baseMs + 20 * 60 * 1000 },
		)).toBe('unknown');
	});

	function trackTxSetCount(store) {
		const origRunTx = store.runTransaction.bind(store);
		const counter = { count: 0 };
		jest.spyOn(store, 'runTransaction').mockImplementation(async (fn) => {
			return origRunTx(async (tx) => {
				const origSet = tx.set.bind(tx);
				tx.set = (...args) => {
					counter.count += 1;
					return origSet(...args);
				};
				return fn(tx);
			});
		});
		return counter;
	}

	test('ignores delayed older healthy observation after newer failure across replicas without writes or recovery broadcast', async () => {
		const broadcastSpy = jest.spyOn(adminSseService, 'broadcast').mockImplementation(() => {});
		const replicaA = new DeliveryHealthIncidentService();
		const replicaB = new DeliveryHealthIncidentService();
		const stateDoc = firestore.collection('deliveryHealthComponentStates').doc('delivery_telegram');
		const txWrites = trackTxSetCount(firestore);

		const newerFailureAt = '2026-12-28T10:05:00.000Z';
		const olderHealthyAt = '2026-12-28T10:00:00.000Z';
		const newerHealthyAt = '2026-12-28T10:06:00.000Z';

		const opened = await replicaA.recordObservation({
			component: 'delivery:telegram',
			state: 'failing',
			reasonCategory: 'RATE_LIMITED',
			observedAt: newerFailureAt,
		});
		expect(opened.recorded).toBe(true);
		expect(opened.transition.transition).toBe('opened');
		const incidentId = opened.transition.incidentId;
		const writesAfterOpen = txWrites.count;

		const lateHealthy = await replicaB.recordObservation({
			component: 'delivery:telegram',
			state: 'healthy',
			reasonCategory: 'RECOVERED',
			observedAt: olderHealthyAt,
		});
		expect(lateHealthy).toEqual({
			recorded: false,
			incidentId,
			ignored: 'stale',
		});
		expect(txWrites.count).toBe(writesAfterOpen);
		expect(broadcastSpy).toHaveBeenCalledTimes(1);
		expect(broadcastSpy).toHaveBeenCalledWith(
			'delivery_health_incident',
			expect.objectContaining({ transition: 'opened', incidentId }),
		);

		const stateAfterLate = (await stateDoc.get()).data();
		expect(stateAfterLate).toMatchObject({
			state: 'failing',
			activeIncidentId: incidentId,
			lastObservedAt: newerFailureAt,
		});

		const timelineMid = await replicaB.listIncidents({
			nowMs: Date.parse('2026-12-28T10:05:30.000Z'),
		});
		expect(timelineMid.transitions).toHaveLength(1);
		expect(timelineMid.activeIncidents).toHaveLength(1);
		expect(timelineMid.activeIncidents[0]).toMatchObject({
			incidentId,
			state: 'failing',
			lastObservedAt: newerFailureAt,
		});

		const recovered = await replicaB.recordObservation({
			component: 'delivery:telegram',
			state: 'healthy',
			reasonCategory: 'RECOVERED',
			observedAt: newerHealthyAt,
		});
		expect(recovered.recorded).toBe(true);
		expect(recovered.transition).toMatchObject({
			incidentId,
			transition: 'recovered',
			observedState: 'healthy',
			observedAt: newerHealthyAt,
		});
		expect(broadcastSpy).toHaveBeenCalledTimes(2);
		expect(broadcastSpy).toHaveBeenLastCalledWith(
			'delivery_health_incident',
			expect.objectContaining({ transition: 'recovered', incidentId }),
		);
	});

	test('ignores delayed older failure after newer healthy without opening a spurious incident', async () => {
		const broadcastSpy = jest.spyOn(adminSseService, 'broadcast').mockImplementation(() => {});
		const replicaA = new DeliveryHealthIncidentService();
		const replicaB = new DeliveryHealthIncidentService();
		const txWrites = trackTxSetCount(firestore);

		const newerHealthyAt = '2026-12-28T10:05:00.000Z';
		const olderFailureAt = '2026-12-28T10:00:00.000Z';

		await replicaA.recordObservation({
			component: 'delivery:discord',
			state: 'healthy',
			reasonCategory: 'RECOVERED',
			observedAt: newerHealthyAt,
		});
		const writesAfterHealthy = txWrites.count;

		const lateFailure = await replicaB.recordObservation({
			component: 'delivery:discord',
			state: 'failing',
			reasonCategory: 'PROVIDER_ERROR',
			observedAt: olderFailureAt,
		});
		expect(lateFailure).toEqual({
			recorded: false,
			incidentId: null,
			ignored: 'stale',
		});
		expect(txWrites.count).toBe(writesAfterHealthy);
		expect(broadcastSpy).not.toHaveBeenCalled();

		const timeline = await replicaB.listIncidents({
			nowMs: Date.parse('2026-12-28T10:06:00.000Z'),
		});
		expect(timeline.transitions).toHaveLength(0);
		expect(timeline.activeIncidents).toHaveLength(0);

		const stateDoc = firestore.collection('deliveryHealthComponentStates').doc('delivery_discord');
		expect((await stateDoc.get()).data()).toMatchObject({
			state: 'healthy',
			activeIncidentId: null,
			lastObservedAt: newerHealthyAt,
		});
	});

	test('ignores stale unknown evidence with no writes while newer unknown remains non-recovering', async () => {
		const service = new DeliveryHealthIncidentService();
		const stateDoc = firestore.collection('deliveryHealthComponentStates').doc('delivery_whatsapp');
		const txWrites = trackTxSetCount(firestore);

		const opened = await service.recordObservation({
			component: 'delivery:whatsapp',
			state: 'failing',
			reasonCategory: 'PROVIDER_ERROR',
			observedAt: '2026-12-28T10:05:00.000Z',
		});
		const incidentId = opened.transition.incidentId;
		const writesAfterOpen = txWrites.count;

		const staleUnknown = await service.recordObservation({
			component: 'delivery:whatsapp',
			state: 'unknown',
			reasonCategory: 'UNKNOWN',
			observedAt: '2026-12-28T10:00:00.000Z',
		});
		expect(staleUnknown).toEqual({
			recorded: false,
			incidentId,
			ignored: 'stale',
		});
		expect(txWrites.count).toBe(writesAfterOpen);
		expect((await stateDoc.get()).data()).toMatchObject({
			state: 'failing',
			activeIncidentId: incidentId,
			lastObservedAt: '2026-12-28T10:05:00.000Z',
			lastEvidenceState: 'fresh',
		});

		const newerUnknown = await service.recordObservation({
			component: 'delivery:whatsapp',
			state: 'unknown',
			reasonCategory: 'UNKNOWN',
			observedAt: '2026-12-28T10:06:00.000Z',
		});
		expect(newerUnknown).toEqual({
			recorded: false,
			incidentId,
		});
		expect(txWrites.count).toBe(writesAfterOpen + 1);
		expect((await stateDoc.get()).data()).toMatchObject({
			state: 'failing',
			activeIncidentId: incidentId,
			lastObservedAt: '2026-12-28T10:06:00.000Z',
			lastEvidenceState: 'unknown',
		});
	});

	test('deduplicates equal-timestamp identical observations while allowing same-millisecond state transitions', async () => {
		const broadcastSpy = jest.spyOn(adminSseService, 'broadcast').mockImplementation(() => {});
		const service = new DeliveryHealthIncidentService();
		const txWrites = trackTxSetCount(firestore);

		const ts = '2026-12-28T10:05:00.000Z';
		const opened = await service.recordObservation({
			component: 'delivery:telegram',
			state: 'failing',
			reasonCategory: 'RATE_LIMITED',
			observedAt: ts,
		});
		const incidentId = opened.transition.incidentId;
		const writesAfterOpen = txWrites.count;

		const dupSameState = await service.recordObservation({
			component: 'delivery:telegram',
			state: 'failing',
			reasonCategory: 'RATE_LIMITED',
			observedAt: ts,
		});
		expect(dupSameState).toEqual({
			recorded: false,
			incidentId,
			ignored: 'duplicate',
		});
		expect(txWrites.count).toBe(writesAfterOpen);
		expect(broadcastSpy).toHaveBeenCalledTimes(1);

		// A legitimate distinct state change within the same millisecond (e.g., fast fallback recovery) still applies.
		const sameTsHealthy = await service.recordObservation({
			component: 'delivery:telegram',
			state: 'healthy',
			reasonCategory: 'RECOVERED',
			observedAt: ts,
		});
		expect(sameTsHealthy.recorded).toBe(true);
		expect(sameTsHealthy.transition).toMatchObject({
			incidentId,
			transition: 'recovered',
			observedState: 'healthy',
			observedAt: ts,
		});
		expect(broadcastSpy).toHaveBeenCalledTimes(2);
	});
});
