'use strict';

const { createFuturesSandboxReservationService } = require('../../src/services/trading/FuturesSandboxReservationService');

function createStore() {
	const docs = new Map();
	const db = {
		collection: (name) => ({ doc: (id) => {
			const path = `${name}/${id}`;
			return { path, set: async (data) => docs.set(path, { ...docs.get(path), ...data }) };
		} }),
		runTransaction: async (fn) => fn({
			get: async (ref) => ({ exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
			create: (ref, data) => docs.set(ref.path, data),
			set: (ref, data) => docs.set(ref.path, { ...docs.get(ref.path), ...data }),
			delete: (ref) => docs.delete(ref.path),
		}),
	};
	return db;
}

test('an entry claim cannot expire after a crash or be released by another order', async () => {
	let time = 0;
	const db = createStore();
	const first = createFuturesSandboxReservationService({ getFirestore: () => db, now: () => time });
	const restarted = createFuturesSandboxReservationService({ getFirestore: () => db, now: () => time });
	await first.beginEntry({ symbol: 'BTCUSDT', clientOrderId: 'first', ttlMs: 1 });
	time = 1000000;
	await expect(restarted.beginEntry({ symbol: 'BTCUSDT', clientOrderId: 'second' })).rejects.toMatchObject({ code: 'FUTURES_ENTRY_IN_PROGRESS' });
	await expect(restarted.endEntry({ symbol: 'BTCUSDT', clientOrderId: 'second' })).resolves.toBe(false);
	await expect(first.endEntry({ symbol: 'BTCUSDT', clientOrderId: 'first' })).resolves.toBe(true);
	await expect(restarted.beginEntry({ symbol: 'BTCUSDT', clientOrderId: 'second' })).resolves.toMatchObject({ claimed: true });
});

test('operator resolution releases only a matching entry confirmed not placed', async () => {
	const db = createStore();
	const service = createFuturesSandboxReservationService({ getFirestore: () => db });
	const input = { idempotencyKey: 'request', fingerprint: 'a'.repeat(64), clientOrderId: 'first', symbol: 'BTCUSDT', action: 'open_short' };
	const reservation = await service.reserve(input);
	await service.beginEntry(input);
	await service.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' });
	await service.resolveAmbiguous(reservation.keyHash, { resolvedAs: 'not_placed' });
	await expect(service.beginEntry({ symbol: 'BTCUSDT', clientOrderId: 'second' })).resolves.toMatchObject({ claimed: true });
});

test('a placed resolution retains the claim until the order is known terminal', async () => {
	const db = createStore();
	const service = createFuturesSandboxReservationService({ getFirestore: () => db });
	const input = { idempotencyKey: 'request', fingerprint: 'a'.repeat(64), clientOrderId: 'first', symbol: 'BTCUSDT', action: 'open_short' };
	const reservation = await service.reserve(input);
	await service.beginEntry(input);
	await service.updateReservation({ keyHash: reservation.keyHash, state: 'AMBIGUOUS' });
	await service.resolveAmbiguous(reservation.keyHash, { resolvedAs: 'placed' });
	await expect(service.beginEntry({ symbol: 'BTCUSDT', clientOrderId: 'second' })).rejects.toMatchObject({ code: 'FUTURES_ENTRY_IN_PROGRESS' });
});
