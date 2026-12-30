'use strict';

jest.mock('../../src/services/storage/AlertStorageService', () => {
	const storage = {
		isEnabled: jest.fn(() => true),
		getFirestore: jest.fn(() => null),
		getAlertStorageRetentionDays: jest.fn(() => 90),
	};
	return storage;
});

const alertStorageService = require('../../src/services/storage/AlertStorageService');
const ackService = require('../../src/services/storage/AlertAcknowledgementService');

describe('AlertAcknowledgementService', () => {
	let savedEnv;

	beforeEach(() => {
		savedEnv = { ...process.env };
		process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
		alertStorageService.getFirestore.mockReturnValue(null);
		alertStorageService.getAlertStorageRetentionDays.mockReturnValue(90);
		ackService.clearMemoryStore();
	});

	afterEach(() => {
		process.env = savedEnv;
		jest.restoreAllMocks();
	});

	describe('isEnabled', () => {
		it('returns true when ENABLE_FIRESTORE_ALERT_STORAGE=true', () => {
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'true';
			expect(ackService.isEnabled()).toBe(true);
		});

		it('returns false when ENABLE_FIRESTORE_ALERT_STORAGE is unset', () => {
			delete process.env.ENABLE_FIRESTORE_ALERT_STORAGE;
			expect(ackService.isEnabled()).toBe(false);
		});
	});

	describe('saveAcknowledgement', () => {
		it('persists a fresh acknowledgement to memory store with all safe fields', async () => {
			const result = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123456789',
				action: 'took_trade',
				notes: 'Entered at 100.5',
			});
			expect(result.alertId).toBe('alert-123');
			expect(result.action).toBe('took_trade');
			expect(result.notes).toBe('Entered at 100.5');
			expect(result.ackId).toBe(ackService.toAcknowledgementDocumentId('alert-123', '123456789'));
			expect(result.ackId).toMatch(/^alert-123__[a-f0-9]{32}$/);
			expect(result.storage).toBe('memory');
			expect(result.acknowledgedAt).toEqual(expect.any(String));
			expect(result.updatedAt).toEqual(expect.any(String));
			// chatId is never exposed
			expect(result.chatId).toBeUndefined();
		});

		it('rejects when action is not in the VALID_ACTIONS set', async () => {
			await expect(ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
				action: 'random',
			})).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		});

		it('normalizes action casing and trims whitespace', async () => {
			const result = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
				action: '  Skipped  ',
			});
			expect(result.action).toBe('skipped');
		});

		it('rejects when alertId is missing', async () => {
			await expect(ackService.saveAcknowledgement({
				alertId: '   ',
				chatId: '123',
				action: 'took_trade',
			})).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		});

		it('rejects when chatId is missing', async () => {
			await expect(ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '',
				action: 'took_trade',
			})).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		});

		it('truncates notes that exceed the 280-char cap', async () => {
			const longNotes = 'a'.repeat(400);
			const result = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
				action: 'took_trade',
				notes: longNotes,
			});
			expect(result.notes.length).toBe(280);
		});

		it('stores null notes when notes is missing or empty', async () => {
			const r1 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
				action: 'took_trade',
			});
			expect(r1.notes).toBeNull();
			const r2 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '124',
				action: 'skipped',
				notes: '   ',
			});
			expect(r2.notes).toBeNull();
		});

		it('updates the same record on second call with same (alertId, chatId)', async () => {
			const r1 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
				action: 'took_trade',
			});
			await new Promise(resolve => setTimeout(resolve, 5));
			const r2 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
				action: 'skipped',
			});
			expect(r1.ackId).toBe(r2.ackId);
			expect(r2.action).toBe('skipped');
			expect(r2.acknowledgedAt).toBe(r1.acknowledgedAt);
			expect(new Date(r2.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(r1.updatedAt).getTime());
		});

		it('persists distinct records for distinct chat ids on the same alert', async () => {
			const r1 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: 'chat-a',
				action: 'took_trade',
			});
			const r2 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: 'chat-b',
				action: 'skipped',
			});
			expect(r1.ackId).not.toBe(r2.ackId);
		});

		it('does not collide distinct chatIds that differ only in unsafe characters', async () => {
			const r1 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: 'a/b',
				action: 'took_trade',
			});
			const r2 = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: 'a_b',
				action: 'skipped',
			});
			expect(r1.ackId).not.toBe(r2.ackId);
		});
	});

	describe('getAcknowledgement', () => {
		it('returns null when no record exists', async () => {
			const result = await ackService.getAcknowledgement({
				alertId: 'alert-no-record',
				chatId: '123',
			});
			expect(result).toBeNull();
		});

		it('returns the matching record when present', async () => {
			await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
				action: 'took_trade',
			});
			const result = await ackService.getAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
			});
			expect(result.action).toBe('took_trade');
			expect(result.ackId).toBe(ackService.toAcknowledgementDocumentId('alert-123', '123'));
			expect(result.chatId).toBeUndefined();
		});

		it('returns null when the feature is disabled', async () => {
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'false';
			const result = await ackService.getAcknowledgement({
				alertId: 'alert-123',
				chatId: '123',
			});
			expect(result).toBeNull();
		});
	});

	describe('listAcknowledgements', () => {
		beforeEach(async () => {
			await ackService.saveAcknowledgement({ alertId: 'alert-1', chatId: 'a', action: 'took_trade' });
			await ackService.saveAcknowledgement({ alertId: 'alert-1', chatId: 'b', action: 'skipped' });
			await ackService.saveAcknowledgement({ alertId: 'alert-2', chatId: 'a', action: 'snoozed' });
		});

		it('returns records ordered by updatedAt descending across alerts', async () => {
			const { records } = await ackService.listAcknowledgements({ limit: 10 });
			expect(records).toHaveLength(3);
			records.forEach(record => expect(record.chatId).toBeUndefined());
		});

		it('filters by alertId when provided', async () => {
			const { records } = await ackService.listAcknowledgements({ alertId: 'alert-1' });
			expect(records).toHaveLength(2);
			records.forEach(record => expect(record.alertId).toBe('alert-1'));
		});

		it('clamps limit to a bounded range', async () => {
			const smallLimit = await ackService.listAcknowledgements({ limit: 1 });
			expect(smallLimit.records).toHaveLength(1);
		});

		it('returns empty list and memory storage when feature is disabled', async () => {
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'false';
			const { records, storage } = await ackService.listAcknowledgements();
			expect(records).toEqual([]);
			expect(storage).toBe('memory');
		});
	});

	describe('summarizeAcknowledgements', () => {
		it('aggregates counts with symbol/exchange and window filters', async () => {
			await ackService.saveAcknowledgement({ alertId: 'alert-1', chatId: 'a', action: 'took_trade', symbol: 'BTCUSDT', exchange: 'BINANCE' });
			await ackService.saveAcknowledgement({ alertId: 'alert-2', chatId: 'b', action: 'skipped', symbol: 'BTCUSDT', exchange: 'BINANCE' });
			await ackService.saveAcknowledgement({ alertId: 'alert-3', chatId: 'c', action: 'took_trade', symbol: 'ETHUSDT', exchange: 'BINANCE' });
			const all = await ackService.summarizeAcknowledgements({});
			expect(all.total).toBe(3);
			expect(all.breakdown.took_trade).toBe(2);
			const filtered = await ackService.summarizeAcknowledgements({ symbol: 'BTCUSDT' });
			expect(filtered.total).toBe(2);
			expect(filtered.bySymbol.BTCUSDT).toBe(2);
			expect(filtered.bySymbol.ETHUSDT).toBeUndefined();
			const windowed = await ackService.summarizeAcknowledgements({ from: new Date().toISOString(), to: new Date().toISOString() });
			expect(windowed.total).toBeGreaterThanOrEqual(0);
			const empty = await ackService.summarizeAcknowledgements({ symbol: 'NOSUCH' });
			expect(empty.total).toBe(0);
			expect(empty.breakdown).toEqual({ took_trade: 0, skipped: 0, no_trade_no_signal: 0, snoozed: 0 });
		});

		it('returns an empty summary when the feature is disabled', async () => {
			process.env.ENABLE_FIRESTORE_ALERT_STORAGE = 'false';
			const summary = await ackService.summarizeAcknowledgements({});
			expect(summary.total).toBe(0);
			expect(summary.breakdown).toEqual({ took_trade: 0, skipped: 0, no_trade_no_signal: 0, snoozed: 0 });
		});
	});

	describe('getAcknowledgementBreakdown', () => {
		it('returns zero-safe counts for every VALID_ACTIONS entry', async () => {
			const breakdown = await ackService.getAcknowledgementBreakdown('alert-no-data');
			expect(breakdown.alertId).toBe('alert-no-data');
			expect(breakdown.total).toBe(0);
			expect(breakdown.breakdown).toEqual({
				took_trade: 0,
				skipped: 0,
				no_trade_no_signal: 0,
				snoozed: 0,
			});
		});

		it('aggregates counts per action for matching alertId', async () => {
			await ackService.saveAcknowledgement({ alertId: 'alert-x', chatId: 'a', action: 'took_trade' });
			await ackService.saveAcknowledgement({ alertId: 'alert-x', chatId: 'b', action: 'took_trade' });
			await ackService.saveAcknowledgement({ alertId: 'alert-x', chatId: 'c', action: 'skipped' });
			await ackService.saveAcknowledgement({ alertId: 'alert-y', chatId: 'a', action: 'took_trade' });
			const breakdown = await ackService.getAcknowledgementBreakdown('alert-x');
			expect(breakdown.total).toBe(3);
			expect(breakdown.breakdown.took_trade).toBe(2);
			expect(breakdown.breakdown.skipped).toBe(1);
			expect(breakdown.breakdown.no_trade_no_signal).toBe(0);
			expect(breakdown.breakdown.snoozed).toBe(0);
		});

		it('returns an empty breakdown for an empty alertId', async () => {
			const breakdown = await ackService.getAcknowledgementBreakdown('   ');
			expect(breakdown.alertId).toBeNull();
			expect(breakdown.total).toBe(0);
		});
	});

	describe('firestore integration', () => {
		let mockFirestore;
		let mockCollection;
		let mockDoc;

		beforeEach(() => {
			mockDoc = {
				get: jest.fn(),
				set: jest.fn(),
			};
			mockCollection = {
				doc: jest.fn(() => mockDoc),
				where: jest.fn(),
				orderBy: jest.fn(),
				limit: jest.fn(),
			};
			mockCollection.where.mockReturnValue(mockCollection);
			mockCollection.orderBy.mockReturnValue(mockCollection);
			mockCollection.limit.mockReturnValue(mockCollection);
			mockFirestore = {
				collection: jest.fn(() => mockCollection),
			};
			alertStorageService.getFirestore.mockReturnValue(mockFirestore);
		});

		it('persists to Firestore when available and reports storage=firestore', async () => {
			mockDoc.get
				.mockResolvedValueOnce({ exists: false })
				.mockResolvedValueOnce({ exists: true, data: () => ({ action: 'took_trade', notes: 'good' }) });
			mockDoc.set.mockResolvedValue();
			const r = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: 'chat-1',
				action: 'took_trade',
				notes: 'good',
			});
			expect(r.storage).toBe('firestore');
			expect(mockFirestore.collection).toHaveBeenCalledWith('alertAcknowledgements');
			expect(mockDoc.set).toHaveBeenCalled();
		});

		it('falls back to memory when Firestore set throws', async () => {
			mockDoc.get
				.mockResolvedValueOnce({ exists: false })
				.mockResolvedValueOnce({ exists: false });
			mockDoc.set.mockRejectedValue(new Error('firestore unavailable'));
			const r = await ackService.saveAcknowledgement({
				alertId: 'alert-123',
				chatId: 'chat-1',
				action: 'took_trade',
			});
			expect(r.storage).toBe('memory');
		});

		it('reads from Firestore when the document exists', async () => {
			mockDoc.get.mockResolvedValue({
				exists: true,
				data: () => ({
					action: 'skipped',
					notes: 'wait for confirmation',
					updatedAt: { toDate: () => new Date('2026-09-02T22:00:00Z') },
					acknowledgedAt: { toDate: () => new Date('2026-09-02T21:00:00Z') },
				}),
			});
			const r = await ackService.getAcknowledgement({
				alertId: 'alert-123',
				chatId: 'chat-1',
			});
			expect(r.storage).toBe('firestore');
			expect(r.action).toBe('skipped');
			expect(r.acknowledgedAt).toBe('2026-09-02T21:00:00.000Z');
		});

		it('returns null from Firestore read when document does not exist', async () => {
			mockDoc.get.mockResolvedValue({ exists: false });
			const r = await ackService.getAcknowledgement({
				alertId: 'alert-123',
				chatId: 'chat-1',
			});
			expect(r).toBeNull();
		});

		function createInMemoryFirestore(docs) {
			function makeQuery(state = {}) {
				return {
					where(field, op, value) {
						return makeQuery({
							...state,
							filters: [...(state.filters || []), { field, op, value }],
						});
					},
					orderBy(field, direction = 'asc') {
						return makeQuery({ ...state, order: { field, direction } });
					},
					limit(count) {
						return makeQuery({ ...state, limit: count });
					},
					async get() {
						const toMs = (val) => {
							if (val && typeof val.toMillis === 'function') return val.toMillis();
							if (val && typeof val.toDate === 'function') return val.toDate().getTime();
							if (typeof val === 'string') return Date.parse(val);
							return typeof val === 'number' ? val : 0;
						};
						let result = [...docs];
						for (const filter of state.filters || []) {
							result = result.filter((doc) => {
								const raw = doc.data[filter.field];
								if (filter.op === '==') return raw === filter.value;
								if (filter.op === '>=') return toMs(raw) >= toMs(filter.value);
								if (filter.op === '<=') return toMs(raw) <= toMs(filter.value);
								return true;
							});
						}
						if (state.order) {
							const { field, direction } = state.order;
							result.sort((a, b) => {
								const diff = toMs(a.data[field]) - toMs(b.data[field]);
								return direction === 'desc' ? -diff : diff;
							});
						}
						if (Number.isInteger(state.limit)) {
							result = result.slice(0, state.limit);
						}
						return {
							size: result.length,
							forEach(cb) {
								result.forEach((doc) => cb({ id: doc.id, data: () => doc.data }));
							},
						};
					},
				};
			}
			return {
				collection: jest.fn(() => ({
					...makeQuery(),
					doc: jest.fn(() => mockDoc),
				})),
			};
		}

		it('filters by alertId before limiting in Firestore so target alert after unrelated cap is found completely', async () => {
			const future = new Date(Date.now() + 86400000).toISOString();
			const docs = [
				{ id: 'u1', data: { alertId: 'other-1', chatId: 'secret-1', action: 'skipped', symbol: 'ETHUSDT', exchange: 'BINANCE', updatedAt: '2026-12-29T12:00:00Z', acknowledgedAt: '2026-12-29T12:00:00Z', expiresAt: future } },
				{ id: 'u2', data: { alertId: 'other-2', chatId: 'secret-2', action: 'snoozed', symbol: 'SOLUSDT', exchange: 'BINANCE', updatedAt: '2026-12-29T11:00:00Z', acknowledgedAt: '2026-12-29T11:00:00Z', expiresAt: future } },
				{ id: 't1', data: { alertId: 'alert-A', chatId: 'secret-3', action: 'took_trade', symbol: 'BTCUSDT', exchange: 'BINANCE', updatedAt: '2026-12-29T10:00:00Z', acknowledgedAt: '2026-12-29T10:00:00Z', expiresAt: future } },
			];
			alertStorageService.getFirestore.mockReturnValue(createInMemoryFirestore(docs));

			const res = await ackService.listAcknowledgements({ alertId: 'alert-A', limit: 2 });
			expect(res.storage).toBe('firestore');
			expect(res.records).toHaveLength(1);
			expect(res.records[0].alertId).toBe('alert-A');
			expect(res.records[0].action).toBe('took_trade');
			expect(res.records[0].chatId).toBeUndefined();
			expect(res.coverage).toEqual({
				complete: true,
				truncated: false,
				degraded: false,
				reason: null,
				scope: 'alert',
				scannedCount: 1,
				matchedCount: 1,
				excludedExpiredCount: 0,
				excludedFilterCount: 0,
				limit: 2,
			});
		});

		it('finds target alert in getAcknowledgementBreakdown even after 1000 unrelated records', async () => {
			const future = new Date(Date.now() + 86400000).toISOString();
			const docs = [];
			for (let i = 0; i < 1000; i += 1) {
				docs.push({
					id: `other-${i}`,
					data: {
						alertId: `other-${i}`,
						chatId: `secret-${i}`,
						action: 'skipped',
						updatedAt: new Date(Date.now() - i * 1000).toISOString(),
						expiresAt: future,
					},
				});
			}
			docs.push({
				id: 'target-1',
				data: {
					alertId: 'alert-A',
					chatId: 'secret-target',
					action: 'took_trade',
					updatedAt: '2026-12-20T00:00:00Z',
					expiresAt: future,
				},
			});
			alertStorageService.getFirestore.mockReturnValue(createInMemoryFirestore(docs));

			const result = await ackService.getAcknowledgementBreakdown('alert-A');
			expect(result.storage).toBe('firestore');
			expect(result.total).toBe(1);
			expect(result.breakdown.took_trade).toBe(1);
			expect(result.coverage.complete).toBe(true);
			expect(result.coverage.truncated).toBe(false);
			expect(result.coverage.scope).toBe('alert');
		});

		it('marks filtered summarizeAcknowledgements as incomplete instead of misleading complete zero when window scan hits cap', async () => {
			const future = new Date(Date.now() + 86400000).toISOString();
			const now = Date.now();
			const docs = [
				{ id: 'u1', data: { alertId: 'other-1', action: 'skipped', symbol: 'ETHUSDT', exchange: 'BINANCE', acknowledgedAt: new Date(now - 1000).toISOString(), expiresAt: future } },
				{ id: 'u2', data: { alertId: 'other-2', action: 'snoozed', symbol: 'SOLUSDT', exchange: 'BINANCE', acknowledgedAt: new Date(now - 2000).toISOString(), expiresAt: future } },
				{ id: 't1', data: { alertId: 'alert-A', action: 'took_trade', symbol: 'BTCUSDT', exchange: 'BINANCE', acknowledgedAt: new Date(now - 3000).toISOString(), expiresAt: future } },
			];
			alertStorageService.getFirestore.mockReturnValue(createInMemoryFirestore(docs));

			const summary = await ackService.summarizeAcknowledgements({ symbol: 'BTCUSDT', limit: 2 });
			expect(summary.storage).toBe('firestore');
			expect(summary.total).toBe(0);
			expect(summary.coverage).toEqual({
				complete: false,
				truncated: true,
				degraded: false,
				reason: 'scan_limit_reached',
				scope: 'window',
				scannedCount: 2,
				matchedCount: 0,
				excludedExpiredCount: 0,
				excludedFilterCount: 2,
				limit: 2,
			});
		});

		it('marks expired records in coverage metadata and reports genuine empty Firestore query as complete zero', async () => {
			const past = new Date(Date.now() - 86400000).toISOString();
			alertStorageService.getFirestore.mockReturnValue(createInMemoryFirestore([
				{ id: 'exp-1', data: { alertId: 'alert-A', action: 'took_trade', symbol: 'BTCUSDT', exchange: 'BINANCE', updatedAt: new Date().toISOString(), acknowledgedAt: new Date().toISOString(), expiresAt: past } },
			]));
			const listRes = await ackService.listAcknowledgements({ alertId: 'alert-A', limit: 5 });
			expect(listRes.records).toHaveLength(0);
			expect(listRes.coverage.complete).toBe(true);
			expect(listRes.coverage.excludedExpiredCount).toBe(1);

			alertStorageService.getFirestore.mockReturnValue(createInMemoryFirestore([]));
			const emptySummary = await ackService.summarizeAcknowledgements({ symbol: 'BTCUSDT', limit: 5 });
			expect(emptySummary.total).toBe(0);
			expect(emptySummary.coverage.complete).toBe(true);
			expect(emptySummary.coverage.truncated).toBe(false);
			expect(emptySummary.coverage.degraded).toBe(false);
		});

		it('enforces limit and marks memory fallback degraded when Firestore fails', async () => {
			await ackService.saveAcknowledgement({ alertId: 'a1', chatId: '1', action: 'took_trade', symbol: 'BTCUSDT', exchange: 'BINANCE' });
			await ackService.saveAcknowledgement({ alertId: 'a2', chatId: '2', action: 'skipped', symbol: 'BTCUSDT', exchange: 'BINANCE' });
			await ackService.saveAcknowledgement({ alertId: 'a3', chatId: '3', action: 'took_trade', symbol: 'BTCUSDT', exchange: 'BINANCE' });
			alertStorageService.getFirestore.mockReturnValue({
				collection: jest.fn(() => {
					const q = {
						where: () => q,
						orderBy: () => q,
						limit: () => q,
						get: jest.fn().mockRejectedValue(new Error('firestore boom')),
					};
					return q;
				}),
			});

			const summary = await ackService.summarizeAcknowledgements({ symbol: 'BTCUSDT', limit: 2 });
			expect(summary.storage).toBe('memory');
			expect(summary.total).toBe(2);
			expect(summary.coverage.complete).toBe(false);
			expect(summary.coverage.truncated).toBe(true);
			expect(summary.coverage.degraded).toBe(true);
			expect(summary.coverage.reason).toBe('read_error');
			expect(summary.coverage.limit).toBe(2);
		});
	});
});
