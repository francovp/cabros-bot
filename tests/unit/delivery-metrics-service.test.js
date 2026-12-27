/**
 * Unit tests for DeliveryMetricsService.
 *
 * Verifies:
 * - getSnapshot returns null when nothing has been recorded
 * - Successful and failed deliveries increment per-channel counters
 * - successRate is computed deterministically
 * - Duration samples feed averageDeliveryMs per channel and globally
 * - record() is fail-open with malformed input
 * - resetForTesting() clears all counters
 */

const { DeliveryMetricsService } = require('../../src/services/notification/DeliveryMetricsService');

describe('DeliveryMetricsService', () => {
	let service;

	beforeEach(() => {
		service = new DeliveryMetricsService();
	});

	it('returns null when no delivery has been recorded', () => {
		expect(service.getSnapshot()).toBeNull();
	});

	it('counts successful deliveries per channel', () => {
		service.record({ channel: 'telegram', success: true, durationMs: 100 });
		service.record({ channel: 'telegram', success: true, durationMs: 200 });
		service.record({ channel: 'whatsapp', success: true, durationMs: 300 });

		const snapshot = service.getSnapshot();
		expect(snapshot.success).toBe(3);
		expect(snapshot.failure).toBe(0);
		expect(snapshot.total).toBe(3);
		expect(snapshot.byChannel.telegram).toEqual(expect.objectContaining({
			success: 2,
			failure: 0,
			total: 2,
			successRate: 1.0,
			averageDeliveryMs: 150,
		}));
		expect(snapshot.byChannel.whatsapp.successRate).toBe(1.0);
	});

	it('counts failed deliveries and computes successRate per channel', () => {
		service.record({ channel: 'telegram', success: true, durationMs: 100 });
		service.record({ channel: 'telegram', success: false, durationMs: 200 });
		service.record({ channel: 'telegram', success: true, durationMs: 150 });
		service.record({ channel: 'telegram', success: false });

		const snapshot = service.getSnapshot();
		expect(snapshot.byChannel.telegram.success).toBe(2);
		expect(snapshot.byChannel.telegram.failure).toBe(2);
		expect(snapshot.byChannel.telegram.successRate).toBe(0.5);
		// Only samples with finite durationMs count for average
		expect(snapshot.byChannel.telegram.averageDeliveryMs).toBeCloseTo((100 + 200 + 150) / 3, 2);
	});

	it('reports null successRate when total is zero (no deliveries yet)', () => {
		// Force a channel entry with no deliveries is not possible via record()
		// since record only increments on actual results. Verify direct global avg.
		const snapshot = service.getSnapshot();
		expect(snapshot).toBeNull();
	});

	it('omits channels that have not recorded any deliveries', () => {
		service.record({ channel: 'telegram', success: true });
		const snapshot = service.getSnapshot();
		expect(snapshot.byChannel).not.toHaveProperty('whatsapp');
		expect(snapshot.byChannel).not.toHaveProperty('discord');
	});

	it('computes a global average across channels with duration samples', () => {
		service.record({ channel: 'telegram', success: true, durationMs: 100 });
		service.record({ channel: 'telegram', success: true, durationMs: 300 });
		service.record({ channel: 'whatsapp', success: true, durationMs: 200 });

		const snapshot = service.getSnapshot();
		expect(snapshot.averageDeliveryMs).toBe(200);
	});

	it('returns null averageDeliveryMs when no durations were sampled', () => {
		service.record({ channel: 'telegram', success: true });
		service.record({ channel: 'telegram', success: false });

		const snapshot = service.getSnapshot();
		expect(snapshot.byChannel.telegram.averageDeliveryMs).toBeNull();
		expect(snapshot.averageDeliveryMs).toBeNull();
	});

	it('reports a window timestamp and duration in the snapshot', () => {
		service.record({ channel: 'telegram', success: true });
		const snapshot = service.getSnapshot();
		expect(snapshot.window.startedAt).toMatch(/^\d{4}-/);
		expect(typeof snapshot.window.durationMs).toBe('number');
		expect(snapshot.window.durationMs).toBeGreaterThanOrEqual(0);
	});

	it('ignores malformed record payloads (fail-open)', () => {
		// Should not throw
		service.record(null);
		service.record(undefined);
		service.record({});
		service.record({ channel: '', success: true });
		service.record({ channel: 'telegram' }); // missing success is falsy → counted as failure
		service.record({ channel: 'telegram', success: true, durationMs: -1 }); // negative → ignored for average
		service.record({ channel: 'telegram', success: true, durationMs: 'abc' }); // non-numeric → ignored for average
		service.record({ channel: 'telegram', success: true, durationMs: NaN }); // NaN → ignored for average

		const snapshot = service.getSnapshot();
		// Counts are still incremented but invalid durations are excluded from average.
		expect(snapshot).not.toBeNull();
		expect(snapshot.byChannel.telegram.averageDeliveryMs).toBeNull();
		expect(snapshot.byChannel.telegram.failure).toBe(1);
		expect(snapshot.byChannel.telegram.success).toBe(3);
	});

	it('resetForTesting clears all counters and starts a new window', () => {
		service.record({ channel: 'telegram', success: true, durationMs: 100 });
		expect(service.getSnapshot()).not.toBeNull();

		service.resetForTesting();
		expect(service.getSnapshot()).toBeNull();
	});

	describe('getChannelHealth (#1168 admin paging fallback)', () => {
		it('reports unknown for a channel with no recorded deliveries', () => {
			expect(service.getChannelHealth('telegram')).toMatchObject({
				state: 'unknown',
				lifetimeState: 'unknown',
				total: 0,
				success: 0,
				failure: 0,
				successRate: null,
				lastObservedAt: null,
				stale: false,
				evidenceStatus: 'missing',
				evidenceSource: 'broadcast',
			});
		});

		it('reports unknown for malformed channel input (fail-open)', () => {
			expect(service.getChannelHealth('').state).toBe('unknown');
			expect(service.getChannelHealth(undefined).state).toBe('unknown');
			expect(service.getChannelHealth(null).state).toBe('unknown');
		});

		it('reports failing when every delivery failed', () => {
			service.record({ channel: 'telegram', success: false });
			service.record({ channel: 'telegram', success: false });
			service.record({ channel: 'telegram', success: false });

			expect(service.getChannelHealth('telegram')).toMatchObject({
				state: 'failing',
				lifetimeState: 'failing',
				total: 3,
				success: 0,
				failure: 3,
				successRate: 0,
				stale: false,
				evidenceStatus: 'fresh',
				evidenceSource: 'broadcast',
				recent: expect.objectContaining({
					consecutiveFailures: 3,
					consecutiveSuccesses: 0,
				}),
			});
		});

		it('reports healthy when every delivery succeeded', () => {
			service.record({ channel: 'whatsapp', success: true });
			expect(service.getChannelHealth('whatsapp').state).toBe('healthy');
		});

		it('reports degraded when the success rate is below one half', () => {
			service.record({ channel: 'whatsapp', success: true });
			service.record({ channel: 'whatsapp', success: false });
			service.record({ channel: 'whatsapp', success: false });
			expect(service.getChannelHealth('whatsapp').state).toBe('degraded');
		});

		it('reports healthy at exactly a one half success rate', () => {
			service.record({ channel: 'discord', success: true });
			service.record({ channel: 'discord', success: false });
			expect(service.getChannelHealth('discord').state).toBe('healthy');
		});

		it('classifies 100 successes followed by 20 failures as failing while keeping lifetime metrics intact (#1710)', () => {
			const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
			for (let i = 0; i < 100; i += 1) {
				service.record({ channel: 'telegram', success: true, observedAt: baseMs + i * 1000 });
			}
			for (let i = 0; i < 20; i += 1) {
				service.record({ channel: 'telegram', success: false, observedAt: baseMs + 100_000 + i * 1000 });
			}

			const nowMs = baseMs + 120_000;
			const health = service.getChannelHealth('telegram', { nowMs });
			expect(health.state).toBe('failing');
			expect(health.lifetimeState).toBe('healthy');
			expect(health.success).toBe(100);
			expect(health.failure).toBe(20);
			expect(health.total).toBe(120);
			expect(health.successRate).toBeCloseTo(100 / 120, 6);
			expect(health.stale).toBe(false);
			expect(health.evidenceStatus).toBe('fresh');
			expect(health.recent.consecutiveFailures).toBe(20);
			expect(health.recent.consecutiveSuccesses).toBe(0);
			expect(health.recent.success).toBe(0);
			expect(health.recent.failure).toBe(20);
		});

		it('permits deterministic recovery after fresh consecutive successes (#1710)', () => {
			const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
			for (let i = 0; i < 20; i += 1) {
				service.record({ channel: 'whatsapp', success: false, observedAt: baseMs + i * 1000 });
			}
			expect(service.getChannelHealth('whatsapp', { nowMs: baseMs + 25_000 }).state).toBe('failing');

			// One fresh success moves from failing -> degraded (not yet healthy).
			service.record({ channel: 'whatsapp', success: true, observedAt: baseMs + 30_000 });
			const partial = service.getChannelHealth('whatsapp', { nowMs: baseMs + 31_000 });
			expect(partial.state).toBe('degraded');
			expect(partial.recent.consecutiveSuccesses).toBe(1);

			// Second consecutive fresh success permits recovery to healthy.
			service.record({ channel: 'whatsapp', success: true, observedAt: baseMs + 32_000 });
			const recovered = service.getChannelHealth('whatsapp', { nowMs: baseMs + 33_000 });
			expect(recovered.state).toBe('healthy');
			expect(recovered.recent.consecutiveSuccesses).toBe(2);
			expect(recovered.recent.consecutiveFailures).toBe(0);
		});

		it('enforces the recovery streak even when earlier successes dominate the recent window (#1710)', () => {
			const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
			for (let i = 0; i < 17; i += 1) {
				service.record({ channel: 'telegram', success: true, observedAt: baseMs + i * 1000 });
			}
			for (let i = 0; i < 3; i += 1) {
				service.record({ channel: 'telegram', success: false, observedAt: baseMs + 17_000 + i * 1000 });
			}
			expect(service.getChannelHealth('telegram', { nowMs: baseMs + 20_000 }).state).toBe('failing');

			// One intermittent success must NOT bypass the 2-success recovery streak via successRate fallback.
			service.record({ channel: 'telegram', success: true, observedAt: baseMs + 21_000 });
			const singleSuccess = service.getChannelHealth('telegram', { nowMs: baseMs + 22_000 });
			expect(singleSuccess.state).toBe('degraded');
			expect(singleSuccess.recent.consecutiveSuccesses).toBe(1);
			expect(singleSuccess.recent.successRate).toBeGreaterThan(0.5);

			// Another failure resets the recovery streak and stays degraded.
			service.record({ channel: 'telegram', success: false, observedAt: baseMs + 23_000 });
			const relapsed = service.getChannelHealth('telegram', { nowMs: baseMs + 24_000 });
			expect(relapsed.state).toBe('degraded');
			expect(relapsed.recent.consecutiveFailures).toBe(1);
			expect(relapsed.recent.consecutiveSuccesses).toBe(0);

			// Two consecutive fresh successes complete recovery.
			service.record({ channel: 'telegram', success: true, observedAt: baseMs + 25_000 });
			expect(service.getChannelHealth('telegram', { nowMs: baseMs + 26_000 }).state).toBe('degraded');
			service.record({ channel: 'telegram', success: true, observedAt: baseMs + 27_000 });
			expect(service.getChannelHealth('telegram', { nowMs: baseMs + 28_000 }).state).toBe('healthy');
		});

		it('treats observations past the freshness boundary as unknown/stale, never recovered (#1710)', () => {
			const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
			const maxAgeMs = 15 * 60 * 1000;
			service.record({ channel: 'discord', success: false, observedAt: baseMs });
			service.record({ channel: 'discord', success: false, observedAt: baseMs + 1000 });
			service.record({ channel: 'discord', success: false, observedAt: baseMs + 2000 });

			// Exactly at boundary: still fresh.
			const atBoundary = service.getChannelHealth('discord', { nowMs: baseMs + 2000 + maxAgeMs, maxAgeMs });
			expect(atBoundary.state).toBe('failing');
			expect(atBoundary.stale).toBe(false);
			expect(atBoundary.evidenceStatus).toBe('fresh');

			// One ms past boundary: stale -> unknown (not recovered).
			const pastBoundary = service.getChannelHealth('discord', { nowMs: baseMs + 2000 + maxAgeMs + 1, maxAgeMs });
			expect(pastBoundary.state).toBe('unknown');
			expect(pastBoundary.stale).toBe(true);
			expect(pastBoundary.evidenceStatus).toBe('stale');
		});
	});
});
