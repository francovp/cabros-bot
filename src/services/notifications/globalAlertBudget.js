'use strict';

/**
 * GlobalAlertBudget - in-process rolling 24h alert-delivery budget.
 *
 * Caps the total number of *successful* (plus in-flight reserved and
 * conservatively held ambiguous) per-channel deliveries that the
 * NotificationManager can dispatch within a rolling 24-hour window, so a
 * runaway signal source, misconfigured scanner preset, or redrive loop
 * cannot drain Gemini/MCP quota or trigger Telegram/Discord rate-limit
 * bans.
 *
 * Accounting states within the rolling 24h window:
 * - reserved: in-flight admissions held atomically before dispatch so
 *   concurrent sends cannot oversubscribe capacity.
 * - succeeded: confirmed successful channel deliveries (consumes budget).
 * - failed: confirmed failed attempts (released from budget so healthy
 *   recovery is not blocked after a provider outage; still tracked under
 *   attempted and failed).
 * - ambiguous: timeout/unknown delivery outcomes (conservatively retained
 *   in used until the 24h window expires to avoid oversubscription).
 * - attempted: succeeded + failed + ambiguous settled attempts.
 * - used: succeeded + ambiguous + reserved (admission units consuming cap).
 *
 * Counters are per-process and reset on process restart (acceptable for
 * operational capping - the cap is intended as an emergency valve, not as
 * a precise daily counter). All methods are fail-open: errors are logged
 * and never block delivery.
 */

const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');

const DEFAULT_CAPACITY = 500;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_CAPACITY = 1000000;
const ADMIN_PAGE_COOLDOWN_MS = 5 * 60 * 1000;

function getCapacity() {
	const config = getRuntimeConfig();
	const value = Number(config.GLOBAL_ALERT_BUDGET_PER_24H);
	if (!Number.isFinite(value) || value < 0) {
		return DEFAULT_CAPACITY;
	}
	return Math.floor(value);
}

function isEnabled() {
	return getCapacity() > 0;
}

function sumEntries(entries) {
	let total = 0;
	for (let i = 0; i < entries.length; i += 1) {
		total += entries[i].count;
	}
	return total;
}

function pruneEntries(entries, cutoff) {
	let writeIdx = 0;
	for (let readIdx = 0; readIdx < entries.length; readIdx += 1) {
		if (entries[readIdx].timestamp >= cutoff) {
			entries[writeIdx] = entries[readIdx];
			writeIdx += 1;
		}
	}
	entries.length = writeIdx;
}

const VALID_OUTCOMES = new Set(['succeeded', 'failed', 'ambiguous', 'skipped', 'released']);

class GlobalAlertBudget {
	constructor() {
		this.entries = [];
		this.failedEntries = [];
		this.ambiguousEntries = [];
		this.pending = new Map();
		this._nextReservationId = 1;
	}

	prune(nowMs) {
		const cutoff = nowMs - WINDOW_MS;
		pruneEntries(this.entries, cutoff);
		pruneEntries(this.failedEntries, cutoff);
		pruneEntries(this.ambiguousEntries, cutoff);
		for (const [id, entry] of this.pending.entries()) {
			if (entry.timestamp < cutoff) {
				this.pending.delete(id);
			}
		}
	}

	_counts(nowMs) {
		this.prune(nowMs);
		const succeeded = sumEntries(this.entries);
		const failed = sumEntries(this.failedEntries);
		const ambiguous = sumEntries(this.ambiguousEntries);
		let reserved = 0;
		for (const entry of this.pending.values()) {
			reserved += entry.count;
		}
		const used = succeeded + ambiguous + reserved;
		const attempted = succeeded + failed + ambiguous;
		return {
			used,
			reserved,
			attempted,
			succeeded,
			failed,
			ambiguous,
		};
	}

	count(nowMs) {
		return this._counts(nowMs).used;
	}

	reserve(nowMs = Date.now()) {
		try {
			const cap = getCapacity();
			if (!isEnabled()) {
				return {
					allowed: true,
					enabled: false,
					reservationId: null,
					used: 0,
					reserved: 0,
					attempted: 0,
					succeeded: 0,
					failed: 0,
					ambiguous: 0,
					capacity: cap,
					remaining: cap,
					resetAt: this._resetAt(nowMs),
				};
			}
			const before = this._counts(nowMs);
			if (before.used >= cap) {
				return {
					allowed: false,
					enabled: true,
					reservationId: null,
					...before,
					capacity: cap,
					remaining: 0,
					resetAt: this._resetAt(nowMs),
				};
			}
			const reservationId = this._nextReservationId;
			this._nextReservationId += 1;
			this.pending.set(reservationId, { id: reservationId, timestamp: nowMs, count: 1 });
			const usedAfter = before.used + 1;
			const reservedAfter = before.reserved + 1;
			return {
				allowed: true,
				enabled: true,
				reservationId,
				used: usedAfter,
				reserved: reservedAfter,
				attempted: before.attempted,
				succeeded: before.succeeded,
				failed: before.failed,
				ambiguous: before.ambiguous,
				capacity: cap,
				remaining: Math.max(0, cap - usedAfter),
				resetAt: this._resetAt(nowMs),
			};
		} catch (error) {
			console.warn('[GlobalAlertBudget] reserve failed (fail-open):', error.message);
			const cap = getCapacity();
			return {
				allowed: true,
				enabled: cap > 0,
				reservationId: null,
				used: 0,
				reserved: 0,
				attempted: 0,
				succeeded: 0,
				failed: 0,
				ambiguous: 0,
				capacity: cap,
				remaining: cap,
				resetAt: this._resetAt(nowMs),
			};
		}
	}

	settle(reservation, outcome, nowMs = Date.now()) {
		try {
			const reservationId = typeof reservation === 'object' && reservation !== null
				? reservation.reservationId
				: reservation;
			if (!reservationId || !this.pending.has(reservationId)) {
				return { settled: false, reason: 'NOT_FOUND_OR_ALREADY_SETTLED' };
			}
			const normalizedOutcome = VALID_OUTCOMES.has(outcome) ? outcome : 'ambiguous';
			const entry = this.pending.get(reservationId);
			this.pending.delete(reservationId);

			const settledAt = Number.isFinite(nowMs) ? nowMs : entry.timestamp;
			if (normalizedOutcome === 'succeeded') {
				this.entries.push({ timestamp: entry.timestamp, settledAt, count: entry.count });
			} else if (normalizedOutcome === 'failed') {
				this.failedEntries.push({ timestamp: entry.timestamp, settledAt, count: entry.count });
			} else if (normalizedOutcome === 'ambiguous') {
				this.ambiguousEntries.push({ timestamp: entry.timestamp, settledAt, count: entry.count });
			}
			// 'skipped' and 'released' drop the pending slot without recording an attempt.

			return {
				settled: true,
				outcome: normalizedOutcome,
				reservationId,
				...this.dryRun(settledAt),
			};
		} catch (error) {
			console.warn('[GlobalAlertBudget] settle failed (fail-open):', error.message);
			return { settled: false, reason: 'ERROR' };
		}
	}

	dryRun(nowMs = Date.now()) {
		try {
			const cap = getCapacity();
			const enabled = isEnabled();
			if (!enabled) {
				return {
					enabled: false,
					used: 0,
					reserved: 0,
					attempted: 0,
					succeeded: 0,
					failed: 0,
					ambiguous: 0,
					capacity: cap,
					remaining: cap,
					resetAt: this._resetAt(nowMs),
				};
			}
			const counts = this._counts(nowMs);
			return {
				enabled: true,
				...counts,
				capacity: cap,
				remaining: Math.max(0, cap - counts.used),
				resetAt: this._resetAt(nowMs),
			};
		} catch (error) {
			console.warn('[GlobalAlertBudget] dryRun failed (fail-open):', error.message);
			return {
				enabled: false,
				used: 0,
				reserved: 0,
				attempted: 0,
				succeeded: 0,
				failed: 0,
				ambiguous: 0,
				capacity: 0,
				remaining: 0,
				resetAt: this._resetAt(nowMs),
			};
		}
	}

	getStatus(nowMs = Date.now()) {
		return this.dryRun(nowMs);
	}

	_resetAt(nowMs) {
		let oldest = null;
		if (this.entries.length > 0) {
			oldest = oldest === null ? this.entries[0].timestamp : Math.min(oldest, this.entries[0].timestamp);
		}
		if (this.ambiguousEntries.length > 0) {
			oldest = oldest === null ? this.ambiguousEntries[0].timestamp : Math.min(oldest, this.ambiguousEntries[0].timestamp);
		}
		for (const entry of this.pending.values()) {
			oldest = oldest === null ? entry.timestamp : Math.min(oldest, entry.timestamp);
		}
		const base = oldest === null ? nowMs : oldest;
		return new Date(Math.max(base, nowMs - WINDOW_MS) + WINDOW_MS).toISOString();
	}

	resetForTesting() {
		this.entries = [];
		this.failedEntries = [];
		this.ambiguousEntries = [];
		this.pending.clear();
		this._nextReservationId = 1;
	}

	isEnabled() {
		return isEnabled();
	}
}

const globalAlertBudget = new GlobalAlertBudget();

let lastAdminPageAt = 0;

async function notifyAdminBudgetExceeded({ used, capacity, resetAt, telegramService }) {
	const now = Date.now();
	if (now - lastAdminPageAt < ADMIN_PAGE_COOLDOWN_MS) {
		return;
	}
	lastAdminPageAt = now;

	if (!telegramService || typeof telegramService.send !== 'function') {
		return;
	}
	if (!process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID) {
		return;
	}

	const text = [
		'\u26a0\ufe0f *Global alert budget exceeded*',
		`Used: ${used} / ${capacity} deliveries in the last 24h`,
		`Reset: ${resetAt}`,
		'Further alerts return 429 ALERT_BUDGET_EXCEEDED until capacity frees up.',
	].join('\n');

	try {
		await telegramService.send({
			text,
			telegramChatId: process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID,
			parseMode: 'MarkdownV2',
		});
	} catch (error) {
		console.warn('[GlobalAlertBudget] admin notify failed:', error.message);
	}
}

module.exports = {
	GlobalAlertBudget,
	globalAlertBudget,
	notifyAdminBudgetExceeded,
	isEnabled,
	getCapacity,
	resetAdminPageCooldownForTesting: () => {
		lastAdminPageAt = 0;
	},
};
