#!/usr/bin/env node
/**
 * Scheduled polling example for GET /api/outcomes/changes.
 *
 * - Reads OUTCOME_CHANGES_API_KEY from the environment (sent in x-api-key).
 * - Loads persisted { cursor, seenEventIds } from STATE_FILE.
 * - Pages forward through new terminal outcome changes.
 * - Deduplicates by eventId so retries/restarts never emit duplicate notifications.
 * - Persists the updated cursor ONLY after notification/processing succeeds.
 * - An empty page can still advance nextCursor past inspected non-matching
 *   records; save it after the page is processed so restarts do not reread that
 *   tail. The cursor never passes an unreturned match, which arrives next poll.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const BASE_URL = (process.env.CABROS_BOT_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const API_KEY = process.env.OUTCOME_CHANGES_API_KEY || '';
const EXCHANGE = process.env.OUTCOME_CHANGES_EXCHANGE || '';
const SYMBOL = process.env.OUTCOME_CHANGES_SYMBOL || '';
const STATE_FILE = process.env.OUTCOME_CHANGES_STATE_FILE || path.resolve('.outcome-changes-state.json');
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

async function notifyChange(change) {
	// Replace with your ChatGPT Dot, Slack, or alert dispatcher.
	console.log(
		`[OutcomeChange] ${change.exchange || 'N/A'}:${change.symbol || 'N/A'} `
		+ `horizon=${change.horizon} state=${change.state} `
		+ `outcomeId=${change.outcomeId} eventId=${change.eventId} recordedAt=${change.recordedAt}`,
	);
}

async function pollOnce() {
	if (!API_KEY) {
		throw new Error('OUTCOME_CHANGES_API_KEY is required');
	}

	const state = await loadState();
	const seen = new Set(state.seenEventIds);
	let cursor = state.cursor;
	let hasMore = true;

	while (hasMore) {
		const params = new URLSearchParams({ limit: '50' });
		if (cursor) params.set('cursor', cursor);
		if (EXCHANGE) params.set('exchange', EXCHANGE);
		if (SYMBOL) params.set('symbol', SYMBOL);

		const response = await fetch(`${BASE_URL}/api/outcomes/changes?${params.toString()}`, {
			headers: { 'x-api-key': API_KEY },
			signal: AbortSignal.timeout(15000),
		});

		if (response.status === 410) {
			// Cursor expired beyond retention window; reset cursor to resume from oldest retained change.
			cursor = null;
			await saveState({ cursor: null, seenEventIds: Array.from(seen) });
			continue;
		}

		if (!response.ok) {
			throw new Error(`Unexpected status ${response.status} from /api/outcomes/changes`);
		}

		const page = await response.json();
		for (const change of page.changes || []) {
			if (seen.has(change.eventId)) {
				continue;
			}
			await notifyChange(change);
			seen.add(change.eventId);
		}

		cursor = page.nextCursor || cursor;
		hasMore = Boolean(page.hasMore);

		// Persist cursor only after every change on this page was processed successfully.
		await saveState({ cursor, seenEventIds: Array.from(seen) });
	}
}

pollOnce().catch((err) => {
	console.error('[outcome-changes-poller] Poll failed:', err.message);
	process.exitCode = 1;
});
