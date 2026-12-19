#!/usr/bin/env node
/**
 * Scheduled polling example for GET /api/watchlist/feed (issue #1599).
 *
 * - Reads WATCHLIST_FEED_API_KEY from the environment (sent in x-api-key).
 *   The key is symbol-scoped server-side via WATCHLIST_FEED_SYMBOLS.
 * - Loads the persisted { cursor, seenEventIds } checkpoint from STATE_FILE.
 * - First run (no cursor) returns a snapshot of active signals only;
 *   later runs resume in durable publication order, including superseded
 *   and expired occurrences.
 * - Deduplicates by eventId so retries/restarts never emit duplicates.
 * - Persists the updated cursor ONLY after processing succeeds.
 * - Stays silent on unchanged polls: an empty resume page logs nothing.
 * - On 410 CURSOR_EXPIRED the checkpoint is reset and the next poll is a
 *   fresh active-only snapshot.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const BASE_URL = (process.env.CABROS_BOT_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const API_KEY = process.env.WATCHLIST_FEED_API_KEY || '';
const SYMBOLS = process.env.WATCHLIST_FEED_SYMBOLS || '';
const STATE_FILE = process.env.WATCHLIST_FEED_STATE_FILE || path.resolve('.watchlist-feed-state.json');
const MAX_SEEN_IDS = 1000;

async function loadState() {
	try {
		const raw = await fs.readFile(STATE_FILE, 'utf8');
		const parsed = JSON.parse(raw);
		return {
			cursor: typeof parsed.cursor === 'string' ? parsed.cursor : null,
			seenEventIds: Array.isArray(parsed.seenEventIds) ? parsed.seenEventIds : [],
		};
	} catch {
		return { cursor: null, seenEventIds: [] };
	}
}

async function saveState(state) {
	const trimmedSeen = state.seenEventIds.slice(-MAX_SEEN_IDS);
	await fs.writeFile(
		STATE_FILE,
		JSON.stringify({ cursor: state.cursor, seenEventIds: trimmedSeen }, null, 2),
		'utf8',
	);
}

async function notifyChange(event) {
	// Replace with your Dot/Navi reader: act on `new`, drop `superseded` /
	// `expired` occurrences for the same signalId before the trade window.
	console.log(
		`[WatchlistFeed] ${event.kind} ${event.venue}:${event.symbol} `
		+ `${event.timeframe || ''} ${event.direction} signalId=${event.signalId} `
		+ `eventId=${event.eventId} expiresAt=${event.expiresAt}`,
	);
}

async function pollOnce() {
	if (!API_KEY) {
		throw new Error('WATCHLIST_FEED_API_KEY is required');
	}

	const state = await loadState();
	const seen = new Set(state.seenEventIds);
	let cursor = state.cursor;
	let hasMore = true;

	while (hasMore) {
		const params = new URLSearchParams({ limit: '50' });
		if (cursor) params.set('cursor', cursor);
		if (SYMBOLS) params.set('symbols', SYMBOLS);

		const response = await fetch(`${BASE_URL}/api/watchlist/feed?${params.toString()}`, {
			headers: { 'x-api-key': API_KEY },
			signal: AbortSignal.timeout(15000),
		});

		if (response.status === 410) {
			// Cursor expired beyond retention: reset to a fresh snapshot.
			cursor = null;
			await saveState({ cursor: null, seenEventIds: Array.from(seen) });
			continue;
		}

		if (!response.ok) {
			throw new Error(`Unexpected status ${response.status} from /api/watchlist/feed`);
		}

		const page = await response.json();
		for (const event of page.events || []) {
			if (seen.has(event.eventId)) {
				continue;
			}
			await notifyChange(event);
			seen.add(event.eventId);
		}

		cursor = page.nextCursor || cursor;
		hasMore = Boolean(page.hasMore);

		// Persist cursor only after every event on this page was processed.
		// Empty (unchanged) pages advance nothing and log nothing above.
		await saveState({ cursor, seenEventIds: Array.from(seen) });
	}
}

pollOnce().catch((err) => {
	console.error('[watchlist-feed-poller] Poll failed:', err.message);
	process.exitCode = 1;
});
