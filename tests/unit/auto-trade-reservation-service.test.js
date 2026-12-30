'use strict';

const mockRecords = new Map();
let mockUnavailable = false;
let transactionQueue = Promise.resolve();

const mockFirestore = {
	collection: (name) => ({
		doc: (id) => ({
			id: `${name}/${id}`,
			get: async () => ({
				exists: mockRecords.has(`${name}/${id}`),
				id,
				data: () => mockRecords.get(`${name}/${id}`),
			}),
			update: async (data) => mockRecords.set(`${name}/${id}`, { ...mockRecords.get(`${name}/${id}`), ...data }),
			delete: async () => mockRecords.delete(`${name}/${id}`),
		}),
		where: (field, op, value) => {
			const filters = [{ field, op, value }];
			const createQuery = () => ({
				where: (nextField, nextOp, nextValue) => {
					filters.push({ field: nextField, op: nextOp, value: nextValue });
					return createQuery();
				},
				limit: (lim) => ({
					get: async () => {
						const docs = [];
						for (const [key, data] of mockRecords.entries()) {
							if (!key.startsWith(`${name}/`)) continue;
							const match = filters.every((f) => {
								if (f.field.includes('.')) {
									const parts = f.field.split('.');
									let val = data;
									for (const part of parts) {
										val = val?.[part];
									}
									return f.op === '==' ? val === f.value : false;
								}
								return f.op === '==' ? data[f.field] === f.value : false;
							});
							if (match) {
								docs.push({ id: key.replace(`${name}/`, ''), data: () => data });
							}
							if (docs.length >= lim) break;
						}
						return { docs };
					},
				}),
				get: async () => {
					const docs = [];
					for (const [key, data] of mockRecords.entries()) {
						if (!key.startsWith(`${name}/`)) continue;
						const match = filters.every((f) => {
							if (f.field.includes('.')) {
								const parts = f.field.split('.');
								let val = data;
								for (const part of parts) {
									val = val?.[part];
								}
								return f.op === '==' ? val === f.value : false;
							}
							return f.op === '==' ? data[f.field] === f.value : false;
						});
						if (match) {
							docs.push({ id: key.replace(`${name}/`, ''), data: () => data });
						}
					}
					return { docs };
				},
			});
			return createQuery();
		},
		limit: (lim) => ({
			get: async () => {
				const docs = [];
				for (const [key, data] of mockRecords.entries()) {
					if (!key.startsWith(`${name}/`)) continue;
					docs.push({ id: key.replace(`${name}/`, ''), data: () => data });
					if (docs.length >= lim) break;
				}
				return { docs };
			},
		}),
	}),
	runTransaction: (callback) => {
		const run = transactionQueue.then(() => callback({
			get: async (ref) => ({
				exists: mockRecords.has(ref.id),
				id: ref.id.includes('/') ? ref.id.split('/')[1] : ref.id,
				data: () => mockRecords.get(ref.id),
			}),
			set: (ref, data) => mockRecords.set(ref.id, data),
			update: (ref, data) => mockRecords.set(ref.id, { ...mockRecords.get(ref.id), ...data }),
			delete: (ref) => mockRecords.delete(ref.id),
		}));
		transactionQueue = run.catch(() => {});
		return run;
	},
};

jest.mock('../../src/services/storage/AlertStorageService', () => ({
	getFirestore: () => mockUnavailable ? null : mockFirestore,
}));

const {
	reserveAutoTrade,
	finishAutoTrade,
	listAmbiguousReservations,
	getAmbiguousReservation,
	resolveAmbiguousReservation,
	refreshAmbiguousCount,
	getAmbiguousCount,
	notifyAdminOfAmbiguousReservation,
	getDurableHtfState,
	digest,
	__resetForTesting,
} = require('../../src/services/trading/AutoTradeReservationService');

beforeEach(() => {
	mockRecords.clear();
	mockUnavailable = false;
	transactionQueue = Promise.resolve();
	if (typeof __resetForTesting === 'function') __resetForTesting();
});

const windowOptions = { cooldownKey: 'BINANCE|BTCUSDT|1h|BUY', cooldownMs: 3600000 };

it('atomically reserves one occurrence across concurrent callers', async () => {
	const [first, second] = await Promise.all([
		reserveAutoTrade('bar-123', 'intent-a', windowOptions),
		reserveAutoTrade('bar-123', 'intent-a', windowOptions),
	]);
	expect([first.state, second.state].sort()).toEqual(['duplicate', 'reserved']);
	expect(mockRecords.size).toBe(2);
});

it('atomically suppresses a distinct occurrence in the same shared cooldown', async () => {
	const [first, second] = await Promise.all([
		reserveAutoTrade('bar-123', 'intent-a', windowOptions),
		reserveAutoTrade('bar-124', 'intent-a', windowOptions),
	]);
	expect([first.state, second.state].sort()).toEqual(['cooldown', 'reserved']);
	expect(mockRecords.size).toBe(2);
});

it('allows a later occurrence after the shared cooldown expires', async () => {
	const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(3601001);
	try {
		expect((await reserveAutoTrade('bar-123', 'intent-a', windowOptions)).state).toBe('reserved');
		expect((await reserveAutoTrade('bar-124', 'intent-a', windowOptions)).state).toBe('reserved');
	} finally { clock.mockRestore(); }
});

it('rejects reuse of an occurrence ID for a different intent', async () => {
	await reserveAutoTrade('bar-123', 'intent-a', windowOptions);
	expect(await reserveAutoTrade('bar-123', 'intent-b', windowOptions)).toMatchObject({ state: 'conflict' });
});

it('keeps a completed reservation so the same occurrence cannot submit again', async () => {
	const first = await reserveAutoTrade('bar-123', 'intent-a', windowOptions);
	await finishAutoTrade(first, 'submitted', { orderId: 42 });
	expect(await reserveAutoTrade('bar-123', 'intent-a', windowOptions)).toMatchObject({ state: 'duplicate', status: 'submitted' });
});

it('fails closed when durable storage is unavailable', async () => {
	mockUnavailable = true;
	expect(await reserveAutoTrade('bar-123', 'intent-a', windowOptions)).toMatchObject({ state: 'unavailable' });
});

describe('ambiguous reservations and reconciliation (#1466)', () => {
	it('records an ambiguous reservation on indeterminate status with reason and lastAttempt', async () => {
		const reservation = await reserveAutoTrade('bar-amb-1', 'intent-a', {
			...windowOptions,
			context: { symbol: 'BTCUSDT', side: 'BUY', timeframe: '1h' },
		});
		expect(reservation.state).toBe('reserved');

		const finished = await finishAutoTrade(reservation, 'unknown', {
			errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
			errorMessage: 'Execution status unknown',
			clientOrderId: 'cl-123',
			lastAttempt: {
				errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
				errorMessage: 'Execution status unknown',
				clientOrderId: 'cl-123',
			},
		});
		expect(finished).toBe(true);

		const record = await getAmbiguousReservation('bar-amb-1');
		expect(record).toMatchObject({
			status: 'unknown',
			ambiguous: true,
			ambiguousReason: 'BINANCE_ORDER_STATUS_UNKNOWN',
			signalContext: { symbol: 'BTCUSDT', side: 'BUY' },
			lastAttempt: {
				errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
				clientOrderId: 'cl-123',
			},
		});
		expect(getAmbiguousCount()).toBeGreaterThanOrEqual(1);
	});

	it('lists ambiguous reservations with filtering', async () => {
		const res1 = await reserveAutoTrade('bar-amb-list-1', 'intent-1', {
			...windowOptions,
			context: { symbol: 'BTCUSDT', side: 'BUY' },
		});
		await finishAutoTrade(res1, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });

		const res2 = await reserveAutoTrade('bar-amb-list-2', 'intent-2', {
			...windowOptions,
			context: { symbol: 'ETHUSDT', side: 'BUY' },
		});
		await finishAutoTrade(res2, 'submitted', { orderId: 101 });

		const list = await listAmbiguousReservations();
		expect(list.success).toBe(true);
		expect(list.reservations.some((r) => r.signalId === 'bar-amb-list-1')).toBe(true);
		expect(list.reservations.some((r) => r.signalId === 'bar-amb-list-2')).toBe(false);
	});

	it('resolves an ambiguous reservation as placed, updating status and orderId', async () => {
		const reservation = await reserveAutoTrade('bar-amb-placed', 'intent-placed', windowOptions);
		await finishAutoTrade(reservation, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });

		const outcome = await resolveAmbiguousReservation('bar-amb-placed', {
			resolvedAs: 'placed',
			orderId: 998877,
			notes: 'Confirmed on Binance web terminal',
			actor: 'admin.operator',
		});

		expect(outcome.idempotent).toBe(false);
		expect(outcome.reservation).toMatchObject({
			status: 'submitted',
			ambiguous: false,
			resolvedAs: 'placed',
			resolvedBy: 'admin.operator',
			orderId: 998877,
			notes: 'Confirmed on Binance web terminal',
		});

		// Idempotent re-resolution with same outcome succeeds
		const reOutcome = await resolveAmbiguousReservation('bar-amb-placed', {
			resolvedAs: 'placed',
			orderId: 998877,
		});
		expect(reOutcome.idempotent).toBe(true);
		expect(reOutcome.reservation.resolvedAs).toBe('placed');
	});

	it('resolves an ambiguous reservation as not_placed, settling the cooldown slot', async () => {
		const reservation = await reserveAutoTrade('bar-amb-notplaced', 'intent-notplaced', windowOptions);
		await finishAutoTrade(reservation, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });

		const outcome = await resolveAmbiguousReservation('bar-amb-notplaced', {
			resolvedAs: 'not_placed',
			notes: 'No order reached Binance',
			actor: 'admin.operator',
		});

		expect(outcome.reservation).toMatchObject({
			status: 'failed',
			ambiguous: false,
			resolvedAs: 'not_placed',
		});

		// Now a new reservation for the same cooldown slot should succeed because cooldown was settled!
		const newRes = await reserveAutoTrade('bar-amb-next', 'intent-next', windowOptions);
		expect(newRes.state).toBe('reserved');
	});

	it('rejects conflict when attempting to change an already resolved reservation', async () => {
		const reservation = await reserveAutoTrade('bar-amb-conflict', 'intent-conflict', windowOptions);
		await finishAutoTrade(reservation, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });

		await resolveAmbiguousReservation('bar-amb-conflict', {
			resolvedAs: 'placed',
			orderId: 12345,
		});

		await expect(resolveAmbiguousReservation('bar-amb-conflict', {
			resolvedAs: 'not_placed',
		})).rejects.toMatchObject({
			code: 'RESERVATION_ALREADY_RESOLVED',
			statusCode: 409,
		});
	});

	it('rejects resolving a non-ambiguous reservation', async () => {
		const reservation = await reserveAutoTrade('bar-normal', 'intent-normal', windowOptions);
		await finishAutoTrade(reservation, 'submitted', { orderId: 777 });

		await expect(resolveAmbiguousReservation('bar-normal', {
			resolvedAs: 'not_placed',
		})).rejects.toMatchObject({
			code: 'NOT_AMBIGUOUS',
			statusCode: 400,
		});
	});

	it('deduplicates admin notification on repeated reports of an ambiguous row (#827 pattern)', async () => {
		const savedChat = process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
		process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '12345678';
		try {
			const res = await notifyAdminOfAmbiguousReservation({
				reservationId: 'res-dedup-test',
				signalId: 'sig-1',
				signalContext: { symbol: 'BTCUSDT', side: 'BUY' },
				reason: 'BINANCE_ORDER_STATUS_UNKNOWN',
			});
			// Second call with same reservationId is deduplicated (returns false)
			const res2 = await notifyAdminOfAmbiguousReservation({
				reservationId: 'res-dedup-test',
				signalId: 'sig-1',
				signalContext: { symbol: 'BTCUSDT', side: 'BUY' },
				reason: 'BINANCE_ORDER_STATUS_UNKNOWN',
			});
			expect(res2).toBe(false);
		} finally {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = savedChat;
		}
	});

	it('validates limit strictly and rejects non-integer or out-of-range limits', async () => {
		await expect(listAmbiguousReservations({ limit: 'abc' })).rejects.toMatchObject({
			code: 'INVALID_REQUEST',
			statusCode: 400,
		});
		await expect(listAmbiguousReservations({ limit: -5 })).rejects.toMatchObject({
			code: 'INVALID_REQUEST',
			statusCode: 400,
		});
		await expect(listAmbiguousReservations({ limit: '1.5' })).rejects.toMatchObject({
			code: 'INVALID_REQUEST',
			statusCode: 400,
		});
		await expect(listAmbiguousReservations({ limit: 101 })).rejects.toMatchObject({
			code: 'INVALID_REQUEST',
			statusCode: 400,
		});
	});

	it('includes legacy status: unknown reservations in ambiguous listing', async () => {
		const legacyDocId = digest('legacy-sig-1');
		mockRecords.set('autoTradeReservations/' + legacyDocId, {
			fingerprint: 'legacy-fp',
			signalId: 'legacy-sig-1',
			status: 'unknown',
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		const list = await listAmbiguousReservations({ limit: 50 });
		const found = list.reservations.find((r) => r.signalId === 'legacy-sig-1');
		expect(found).toBeDefined();
		expect(found.status).toBe('unknown');
	});

	it('verifies cooldown ownership before clearing shared cooldown slot', async () => {
		const resA = await reserveAutoTrade('bar-owner-A', 'intent-A', { cooldownKey: 'owner-cd-slot', cooldownMs: 60000 });
		await finishAutoTrade(resA, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });

		// Simulate another reservation B later claiming the same cooldown slot
		const cooldownDocId = digest('owner-cd-slot');
		mockRecords.set('autoTradeCooldowns/' + cooldownDocId, {
			firedAtMs: Date.now(),
			reservationId: 'different-reservation-B',
			signalId: 'signal-B',
		});

		// Now resolve A as not_placed
		await resolveAmbiguousReservation('bar-owner-A', {
			resolvedAs: 'not_placed',
		});

		// Cooldown slot should STILL exist and belong to B!
		const cdDoc = mockRecords.get('autoTradeCooldowns/' + cooldownDocId);
		expect(cdDoc).toBeDefined();
		expect(cdDoc.reservationId).toBe('different-reservation-B');
	});

	it('falls back to digest for 64-character raw signalId lookups and resolutions', async () => {
		const raw64CharSignalId = 'a'.repeat(64);
		const reservation = await reserveAutoTrade(raw64CharSignalId, 'intent-64', windowOptions);
		await finishAutoTrade(reservation, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });

		// Lookup by raw signalId
		const lookedUp = await getAmbiguousReservation(raw64CharSignalId);
		expect(lookedUp).toBeDefined();
		expect(lookedUp.signalId).toBe(raw64CharSignalId);

		// Resolve by raw signalId
		const outcome = await resolveAmbiguousReservation(raw64CharSignalId, {
			resolvedAs: 'placed',
			orderId: 98765,
		});
		expect(outcome.reservation.status).toBe('submitted');
		expect(outcome.reservation.orderId).toBe(98765);
	});

	it('does not update global cached ambiguous count from symbol-filtered listings', async () => {
		const res1 = await reserveAutoTrade('bar-sym-1', 'intent-sym-1', { ...windowOptions, cooldownKey: 'cd-sym-1', context: { symbol: 'BTCUSDT' } });
		await finishAutoTrade(res1, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });
		const res2 = await reserveAutoTrade('bar-sym-2', 'intent-sym-2', { ...windowOptions, cooldownKey: 'cd-sym-2', context: { symbol: 'ETHUSDT' } });
		await finishAutoTrade(res2, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });

		await listAmbiguousReservations({ limit: 50 });
		const globalCountBefore = getAmbiguousCount();
		expect(globalCountBefore).toBeGreaterThanOrEqual(2);

		const filtered = await listAmbiguousReservations({ limit: 50, symbol: 'NONEXISTENT' });
		expect(filtered.count).toBe(0);
		expect(getAmbiguousCount()).toBe(globalCountBefore);
	});

	it('retains last known ambiguous count when both Firestore queries fail (#1742)', async () => {
		const clock = jest.spyOn(Date, 'now').mockReturnValue(100_000);
		try {
			mockRecords.set('autoTradeReservations/fixture', {
				ambiguous: true,
				status: 'unknown',
			});
			expect(await refreshAmbiguousCount()).toBe(1);
			expect(getAmbiguousCount()).toBe(1);

			clock.mockReturnValue(140_000);
			const collectionSpy = jest.spyOn(mockFirestore, 'collection').mockImplementation(() => ({
				where: () => ({
					get: async () => {
						throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
					},
				}),
			}));
			try {
				expect(await refreshAmbiguousCount()).toBe(1);
				expect(getAmbiguousCount()).toBe(1);
			} finally {
				collectionSpy.mockRestore();
			}

			// A later complete empty refresh replaces the snapshot with 0.
			mockRecords.clear();
			expect(await refreshAmbiguousCount()).toBe(0);
			expect(getAmbiguousCount()).toBe(0);
		} finally {
			clock.mockRestore();
		}
	});

	it('retains last known ambiguous count when one query fails and avoids unhandled rejection (#1742)', async () => {
		const clock = jest.spyOn(Date, 'now').mockReturnValue(200_000);
		try {
			mockRecords.set('autoTradeReservations/fixture', {
				ambiguous: true,
				status: 'unknown',
			});
			expect(await refreshAmbiguousCount()).toBe(1);
			expect(getAmbiguousCount()).toBe(1);

			// Advance past 30s TTL so getAmbiguousCount triggers a refresh;
			// if lastCountRefreshedAt was wrongly advanced, a subsequent call within 30s wouldn't retry.
			clock.mockReturnValue(240_000);
			const collectionSpy = jest.spyOn(mockFirestore, 'collection').mockImplementation(() => ({
				where: (field) => ({
					get: async () => {
						if (field === 'ambiguous') {
							throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
						}
						return { docs: [] };
					},
				}),
			}));
			try {
				expect(await refreshAmbiguousCount()).toBe(1);
				expect(getAmbiguousCount()).toBe(1);
			} finally {
				collectionSpy.mockRestore();
			}

			// Because the incomplete refresh did NOT advance lastCountRefreshedAt,
			// calling getAmbiguousCount() at the same timestamp immediately retries refresh.
			const retrySpy = jest.spyOn(mockFirestore, 'collection');
			try {
				mockRecords.clear();
				getAmbiguousCount();
				expect(retrySpy).toHaveBeenCalled();
				await new Promise((resolve) => setImmediate(resolve));
				expect(getAmbiguousCount()).toBe(0);
			} finally {
				retrySpy.mockRestore();
			}
		} finally {
			clock.mockRestore();
		}
	});

	it('retains last known ambiguous count when a query snapshot is malformed or missing get (#1742)', async () => {
		mockRecords.set('autoTradeReservations/fixture', {
			ambiguous: true,
			status: 'unknown',
		});
		expect(await refreshAmbiguousCount()).toBe(1);

		const malformedSpy = jest.spyOn(mockFirestore, 'collection').mockImplementation(() => ({
			where: (field) => ({
				get: async () => (field === 'ambiguous' ? null : { docs: [] }),
			}),
		}));
		try {
			expect(await refreshAmbiguousCount()).toBe(1);
			expect(getAmbiguousCount()).toBe(1);
		} finally {
			malformedSpy.mockRestore();
		}

		const missingGetSpy = jest.spyOn(mockFirestore, 'collection').mockImplementation(() => ({
			where: () => ({}),
		}));
		try {
			expect(await refreshAmbiguousCount()).toBe(1);
			expect(getAmbiguousCount()).toBe(1);
		} finally {
			missingGetSpy.mockRestore();
		}
	});
});

describe('cross-side flip cooldown persistence (#1642)', () => {
	const sellKey = 'autotrade|BINANCE|BTCUSDT|4h|SELL';
	const buyKey = 'autotrade|BINANCE|BTCUSDT|4h|BUY';
	const fourHoursMs = 4 * 60 * 60 * 1000;

	it('blocks a BUY reservation across restart while the opposite-side SELL cooldown doc is within flipCooldownMs', async () => {
		const clock = jest.spyOn(Date, 'now').mockReturnValue(10_000);
		try {
			const sellRes = await reserveAutoTrade('sell-1', 'intent-sell', {
				cooldownKey: sellKey,
				cooldownMs: fourHoursMs,
			});
			expect(sellRes.state).toBe('reserved');

			// Simulate process restart by resetting in-memory caches.
			__resetForTesting();

			clock.mockReturnValue(10_000 + fourHoursMs); // 1 bar elapsed (< 2 bars flip cooldown)
			const blocked = await reserveAutoTrade('buy-1', 'intent-buy', {
				cooldownKey: buyKey,
				cooldownMs: fourHoursMs,
				flipCooldownKey: sellKey,
				flipCooldownMs: 2 * fourHoursMs,
			});
			expect(blocked).toEqual({ state: 'flip_cooldown' });
			// Must not persist a reservation or consume the BUY cooldown slot.
			expect(mockRecords.has(`autoTradeReservations/${digest('buy-1')}`)).toBe(false);
			expect(mockRecords.has(`autoTradeCooldowns/${digest(buyKey)}`)).toBe(false);

			clock.mockReturnValue(10_000 + 2 * fourHoursMs); // 2 bars elapsed
			const allowed = await reserveAutoTrade('buy-2', 'intent-buy', {
				cooldownKey: buyKey,
				cooldownMs: fourHoursMs,
				flipCooldownKey: sellKey,
				flipCooldownMs: 2 * fourHoursMs,
			});
			expect(allowed.state).toBe('reserved');
		} finally {
			clock.mockRestore();
		}
	});

	it('allows BUY immediately when the ambiguous SELL that wrote the cooldown doc is resolved as not_placed', async () => {
		const clock = jest.spyOn(Date, 'now').mockReturnValue(10_000);
		try {
			const sellRes = await reserveAutoTrade('sell-amb', 'intent-sell', {
				cooldownKey: sellKey,
				cooldownMs: fourHoursMs,
			});
			await finishAutoTrade(sellRes, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' });
			await resolveAmbiguousReservation('sell-amb', { resolvedAs: 'not_placed' });

			const buyRes = await reserveAutoTrade('buy-after-np', 'intent-buy', {
				cooldownKey: buyKey,
				cooldownMs: fourHoursMs,
				flipCooldownKey: sellKey,
				flipCooldownMs: 2 * fourHoursMs,
			});
			expect(buyRes.state).toBe('reserved');
		} finally {
			clock.mockRestore();
		}
	});

	it('ignores malformed opposite-side cooldown docs without firedAtMs and missing flipCooldownMs', async () => {
		mockRecords.set(`autoTradeCooldowns/${digest(sellKey)}`, { updatedAt: new Date() });
		const res1 = await reserveAutoTrade('buy-malformed', 'intent-buy', {
			cooldownKey: buyKey,
			cooldownMs: fourHoursMs,
			flipCooldownKey: sellKey,
			flipCooldownMs: 2 * fourHoursMs,
		});
		expect(res1.state).toBe('reserved');

		mockRecords.set(`autoTradeCooldowns/${digest(sellKey)}`, { firedAtMs: Date.now() });
		const res2 = await reserveAutoTrade('buy-disabled', 'intent-buy-2', {
			cooldownKey: `${buyKey}-disabled`,
			cooldownMs: fourHoursMs,
			flipCooldownKey: sellKey,
			flipCooldownMs: 0,
		});
		expect(res2.state).toBe('reserved');
	});
});

describe('trading-reconciliation-updated SSE events (#1683)', () => {
	it('emits trading-reconciliation-updated when finishAutoTrade marks a reservation ambiguous and fails open on SSE error', async () => {
		const { adminSseService } = require('../../src/services/sse/AdminSseService');
		const broadcastSpy = jest.spyOn(adminSseService, 'broadcast').mockImplementation(() => {});
		try {
			const reservation = await reserveAutoTrade('bar-sse-amb-1', 'intent-sse-1', {
				...windowOptions,
				cooldownKey: 'cd-sse-1',
				context: { symbol: 'ETHUSDT', side: 'BUY', timeframe: '1h' },
			});
			expect(reservation.state).toBe('reserved');

			const finished = await finishAutoTrade(reservation, 'unknown', {
				errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN',
			});
			expect(finished).toBe(true);
			expect(broadcastSpy).toHaveBeenCalledTimes(1);
			expect(broadcastSpy).toHaveBeenCalledWith('trading-reconciliation-updated', {
				action: 'created',
				reservationId: reservation.id,
				symbol: 'ETHUSDT',
				resolvedAs: null,
				ambiguousCount: 1,
				timestamp: expect.any(String),
			});
			const payload = broadcastSpy.mock.calls[0][1];
			expect(Object.keys(payload).sort()).toEqual([
				'action', 'ambiguousCount', 'reservationId', 'resolvedAs', 'symbol', 'timestamp',
			]);
			for (const forbidden of ['actor', 'email', 'pausedBy', 'apiKey', 'rawText', 'chatId']) {
				expect(payload).not.toHaveProperty(forbidden);
			}

			// Fail-open when broadcast throws synchronously
			broadcastSpy.mockImplementation(() => {
				throw new Error('SSE unavailable');
			});
			const res2 = await reserveAutoTrade('bar-sse-amb-2', 'intent-sse-2', {
				...windowOptions,
				cooldownKey: 'cd-sse-2',
				context: { symbol: 'BTCUSDT', side: 'BUY' },
			});
			await expect(finishAutoTrade(res2, 'unknown', { errorCode: 'BINANCE_ORDER_STATUS_UNKNOWN' })).resolves.toBe(true);
		} finally {
			broadcastSpy.mockRestore();
		}
	});
});

describe('durable autoTradeHtfState persistence and atomic check', () => {
	const htfKey = 'BINANCE|BTCUSDT';
	const fourHoursMs = 4 * 60 * 60 * 1000;
	const dayMs = 24 * 60 * 60 * 1000;

	it('atomically persists autoTradeHtfState with sanitized fields on 1D reservation', async () => {
		const clock = jest.spyOn(Date, 'now').mockReturnValue(50_000);
		try {
			const res = await reserveAutoTrade('d-sell-1', 'intent-d-sell', {
				cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|SELL',
				cooldownMs: dayMs,
				htfRecord: {
					htfKey: 'binance|btcusdt',
					exchange: '   ',
					symbol: 'btcusdt',
					side: 'SELL',
					observedAtMs: 49_000,
				},
			});
			expect(res.state).toBe('reserved');

			const htfDoc = mockRecords.get(`autoTradeHtfState/${digest(htfKey)}`);
			expect(htfDoc).toEqual({
				htfKey,
				exchange: 'BINANCE',
				symbol: 'BTCUSDT',
				side: 'SELL',
				signalId: 'd-sell-1',
				reservationId: digest('d-sell-1'),
				observedAtMs: 49_000,
				updatedAtMs: 50_000,
				updatedAt: expect.any(Date),
			});
		} finally {
			clock.mockRestore();
		}
	});

	it('ignores stale out-of-order 1D reservations older than existing observedAtMs', async () => {
		const newer = await reserveAutoTrade('d-buy-new', 'intent-d-buy-new', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|BUY',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'BUY', observedAtMs: 200_000 },
		});
		expect(newer.state).toBe('reserved');

		const stale = await reserveAutoTrade('d-sell-stale', 'intent-d-sell-stale', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|SELL',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'SELL', observedAtMs: 100_000 },
		});
		expect(stale.state).toBe('reserved');

		const htfDoc = mockRecords.get(`autoTradeHtfState/${digest(htfKey)}`);
		expect(htfDoc.side).toBe('BUY');
		expect(htfDoc.signalId).toBe('d-buy-new');
		expect(htfDoc.observedAtMs).toBe(200_000);
	});

	it('does not write autoTradeHtfState when reservation is duplicate, conflict, cooldown, or risk_limit', async () => {
		const dBuyRes = await reserveAutoTrade('d-buy-1', 'intent-d-buy', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|BUY',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'BUY' },
		});
		expect(dBuyRes.state).toBe('reserved');

		const dup = await reserveAutoTrade('d-buy-1', 'intent-d-buy', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|BUY',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'SELL' },
		});
		expect(dup.state).toBe('duplicate');

		const conflict = await reserveAutoTrade('d-buy-1', 'intent-d-sell-conflict', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|SELL',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'SELL' },
		});
		expect(conflict.state).toBe('conflict');

		const cooldown = await reserveAutoTrade('d-buy-2', 'intent-d-buy-2', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|BUY',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'SELL' },
		});
		expect(cooldown.state).toBe('cooldown');

		const riskLimit = await reserveAutoTrade('d-buy-risk', 'intent-d-buy-risk', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|SELL',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'SELL' },
			portfolioCapacity: {
				environment: 'testnet',
				symbol: 'BTCUSDT',
				orderNotional: 100,
				baseOpenSymbols: ['ETHUSDT'],
				baseExposureQuote: 100,
				maxOpenPositions: 1,
				maxTotalExposure: null,
			},
		});
		expect(riskLimit.state).toBe('risk_limit');

		const htfDoc = mockRecords.get(`autoTradeHtfState/${digest(htfKey)}`);
		expect(htfDoc.side).toBe('BUY');
		expect(htfDoc.signalId).toBe('d-buy-1');
	});

	it('atomically blocks non-Daily BUY with htf_misaligned without mutating reservation, cooldown, or capacity', async () => {
		const sellRes = await reserveAutoTrade('d-sell-htf', 'intent-d-sell', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|SELL',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'SELL' },
		});
		expect(sellRes.state).toBe('reserved');

		const blocked = await reserveAutoTrade('h4-buy-blocked', 'intent-h4-buy', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|4h|BUY',
			cooldownMs: fourHoursMs,
			htfCheckKey: htfKey,
			portfolioCapacity: {
				environment: 'testnet',
				symbol: 'BTCUSDT',
				orderNotional: 50,
				baseOpenSymbols: [],
				baseExposureQuote: 0,
				maxOpenPositions: 5,
				maxTotalExposure: 500,
			},
		});
		expect(blocked).toEqual({ state: 'htf_misaligned', htfSide: 'SELL' });
		expect(mockRecords.has(`autoTradeReservations/${digest('h4-buy-blocked')}`)).toBe(false);
		expect(mockRecords.has(`autoTradeCooldowns/${digest('autotrade|BINANCE|BTCUSDT|4h|BUY')}`)).toBe(false);
		expect(mockRecords.has('autoTradePortfolioCapacity/testnet')).toBe(false);

		// Flipping durable HTF state to BUY allows the 4h BUY reservation.
		const dBuy = await reserveAutoTrade('d-buy-flip', 'intent-d-buy', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|1d|BUY',
			cooldownMs: dayMs,
			htfRecord: { htfKey, exchange: 'BINANCE', symbol: 'BTCUSDT', side: 'BUY' },
		});
		expect(dBuy.state).toBe('reserved');

		const allowed = await reserveAutoTrade('h4-buy-allowed', 'intent-h4-buy-2', {
			cooldownKey: 'autotrade|BINANCE|BTCUSDT|4h|BUY',
			cooldownMs: fourHoursMs,
			htfCheckKey: htfKey,
		});
		expect(allowed.state).toBe('reserved');
	});

	it('getDurableHtfState returns found/missing/unavailable states fail-open', async () => {
		expect(await getDurableHtfState(htfKey)).toEqual({ found: false, unavailable: false });

		mockRecords.set(`autoTradeHtfState/${digest(htfKey)}`, { side: 'INVALID' });
		expect(await getDurableHtfState(htfKey)).toEqual({ found: false, unavailable: false });

		mockRecords.set(`autoTradeHtfState/${digest(htfKey)}`, {
			side: 'sell',
			observedAtMs: 123456,
		});
		expect(await getDurableHtfState('binance|btcusdt')).toEqual({
			found: true,
			unavailable: false,
			side: 'SELL',
			observedAtMs: 123456,
		});

		mockUnavailable = true;
		expect(await getDurableHtfState(htfKey)).toEqual({ found: false, unavailable: true });

		mockUnavailable = false;
		const collectionSpy = jest.spyOn(mockFirestore, 'collection').mockImplementationOnce(() => ({
			doc: () => ({
				get: async () => {
					throw Object.assign(new Error('boom'), { code: 'UNAVAILABLE' });
				},
			}),
		}));
		try {
			expect(await getDurableHtfState(htfKey)).toEqual({ found: false, unavailable: true });
		} finally {
			collectionSpy.mockRestore();
		}
	});

	it('getDurableHtfState returns unavailable: true when Firestore read exceeds the 2s timeout budget', async () => {
		jest.useFakeTimers();
		let rejectPendingRead;
		const collectionSpy = jest.spyOn(mockFirestore, 'collection').mockImplementationOnce(() => ({
			doc: () => ({
				get: () => new Promise((_, reject) => {
					rejectPendingRead = reject;
				}),
			}),
		}));
		try {
			const pending = getDurableHtfState(htfKey);
			await jest.advanceTimersByTimeAsync(2000);
			await expect(pending).resolves.toEqual({ found: false, unavailable: true });
			// Late rejection after timeout must not cause unhandledRejection.
			rejectPendingRead(new Error('late failure'));
			await Promise.resolve();
		} finally {
			collectionSpy.mockRestore();
			jest.useRealTimers();
		}
	});
});
