#!/usr/bin/env node
/**
 * Scheduled polling example for GET /api/watchlist/feed (issue #1599, #1731).
 *
 * - Reads WATCHLIST_FEED_API_KEY from the environment (sent in x-api-key).
 *   The key is symbol-scoped server-side via WATCHLIST_FEED_SYMBOLS.
 * - Persists a versioned checkpoint scoped to canonical backend URL,
 *   canonical requested symbols, and the server-echoed effective symbols:
 *     { version: 2, baseUrl, requestedSymbols, effectiveSymbols, cursor, seenEventIds }
 *   API keys and secrets are never written to STATE_FILE.
 * - Restarting with the same canonical scope (even with different symbol
 *   order/casing) resumes in durable publication order and preserves dedupe.
 * - Changing the backend URL or requested symbols, loading a legacy checkpoint,
 *   setting WATCHLIST_FEED_RESET=true, or detecting a changed server-echoed
 *   effective symbol scope triggers a fresh active-only snapshot (reset=true)
 *   instead of resuming behind filtered records from another subscription.
 * - Deduplicates by eventId so retries/restarts never emit duplicates.
 * - Persists the updated checkpoint ONLY after processing succeeds.
 * - Stays silent on unchanged polls: an empty resume page logs nothing.
 * - On 410 CURSOR_EXPIRED the checkpoint is reset and the next poll is a
 *   fresh active-only snapshot (bounded to one retry per poll run).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CHECKPOINT_VERSION = 2;
const MAX_SEEN_IDS = 1000;
const MAX_SCOPE_RESETS = 1;
const MAX_EXPIRED_CURSOR_RESETS = 1;

export function canonicalizeBaseUrl(rawUrl) {
	const fallback = String(rawUrl || 'http://localhost:3000').trim().replace(/\/+$/, '');
	try {
		const parsed = new URL(fallback);
		const pathname = parsed.pathname.replace(/\/+$/, '');
		return `${parsed.origin.toLowerCase()}${pathname}`;
	} catch {
		return fallback;
	}
}

export function canonicalizeSymbols(raw) {
	if (raw === undefined || raw === null) return null;
	const parts = Array.isArray(raw) ? raw : String(raw).split(',');
	const normalized = new Set();
	for (const part of parts) {
		const symbol = String(part || '').trim().toUpperCase();
		if (symbol) normalized.add(symbol);
	}
	if (normalized.size === 0) return null;
	return Array.from(normalized).sort();
}

export function arraysEqual(a, b) {
	if (a === b) return true;
	if (!Array.isArray(a) || !Array.isArray(b)) return false;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function createFreshState({ baseUrl, requestedSymbols, effectiveSymbols = null, resetReason = null } = {}) {
	return {
		version: CHECKPOINT_VERSION,
		baseUrl: canonicalizeBaseUrl(baseUrl),
		requestedSymbols: canonicalizeSymbols(requestedSymbols),
		effectiveSymbols: canonicalizeSymbols(effectiveSymbols),
		cursor: null,
		seenEventIds: [],
		resetReason,
	};
}

export async function loadState({
	stateFile,
	baseUrl,
	requestedSymbols,
	fsImpl = fs,
} = {}) {
	const canonicalUrl = canonicalizeBaseUrl(baseUrl);
	const canonicalRequested = canonicalizeSymbols(requestedSymbols);

	let raw;
	try {
		raw = await fsImpl.readFile(stateFile, 'utf8');
	} catch {
		return createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'missing',
		});
	}

	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'invalid',
		});
	}

	if (!parsed || typeof parsed !== 'object' || parsed.version !== CHECKPOINT_VERSION) {
		return createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'legacy',
		});
	}

	if (typeof parsed.baseUrl !== 'string' || !parsed.baseUrl.trim()) {
		return createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'legacy',
		});
	}

	const savedRequestedValid = parsed.requestedSymbols === null || Array.isArray(parsed.requestedSymbols);
	const savedEffectiveValid = parsed.effectiveSymbols === null || parsed.effectiveSymbols === undefined || Array.isArray(parsed.effectiveSymbols);
	if (!savedRequestedValid || !savedEffectiveValid) {
		return createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'legacy',
		});
	}

	const savedBaseUrl = canonicalizeBaseUrl(parsed.baseUrl);
	if (savedBaseUrl !== canonicalUrl) {
		return createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'backend-changed',
		});
	}

	const savedRequested = canonicalizeSymbols(parsed.requestedSymbols);
	if (!arraysEqual(savedRequested, canonicalRequested)) {
		return createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'symbols-changed',
		});
	}

	return {
		version: CHECKPOINT_VERSION,
		baseUrl: canonicalUrl,
		requestedSymbols: canonicalRequested,
		effectiveSymbols: canonicalizeSymbols(parsed.effectiveSymbols),
		cursor: typeof parsed.cursor === 'string' && parsed.cursor.trim() ? parsed.cursor.trim() : null,
		seenEventIds: Array.isArray(parsed.seenEventIds) ? parsed.seenEventIds.filter((id) => typeof id === 'string') : [],
		resetReason: null,
	};
}

export async function saveState(state, { stateFile, fsImpl = fs } = {}) {
	const trimmedSeen = (Array.isArray(state.seenEventIds) ? state.seenEventIds : []).slice(-MAX_SEEN_IDS);
	const payload = {
		version: CHECKPOINT_VERSION,
		baseUrl: canonicalizeBaseUrl(state.baseUrl),
		requestedSymbols: canonicalizeSymbols(state.requestedSymbols),
		effectiveSymbols: canonicalizeSymbols(state.effectiveSymbols),
		cursor: state.cursor || null,
		seenEventIds: trimmedSeen,
	};
	await fsImpl.writeFile(stateFile, JSON.stringify(payload, null, 2), 'utf8');
	return payload;
}

async function defaultNotifyChange(event) {
	// Replace with your Dot/Navi reader: act on `new`, drop `superseded` /
	// `expired` occurrences for the same signalId before the trade window.
	console.log(
		`[WatchlistFeed] ${event.kind} ${event.venue}:${event.symbol} `
		+ `${event.timeframe || ''} ${event.direction} signalId=${event.signalId} `
		+ `eventId=${event.eventId} expiresAt=${event.expiresAt}`,
	);
}

export async function pollOnce({
	baseUrl = process.env.CABROS_BOT_BASE_URL || 'http://localhost:3000',
	apiKey = process.env.WATCHLIST_FEED_API_KEY || '',
	symbols = process.env.WATCHLIST_FEED_SYMBOLS || '',
	stateFile = process.env.WATCHLIST_FEED_STATE_FILE || path.resolve('.watchlist-feed-state.json'),
	reset = String(process.env.WATCHLIST_FEED_RESET || '').toLowerCase() === 'true',
	fsImpl = fs,
	fetchImpl = fetch,
	notifyChange = defaultNotifyChange,
} = {}) {
	if (!apiKey) {
		throw new Error('WATCHLIST_FEED_API_KEY is required');
	}

	const canonicalUrl = canonicalizeBaseUrl(baseUrl);
	const canonicalRequested = canonicalizeSymbols(symbols);

	let state = reset
		? createFreshState({
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			resetReason: 'explicit-reset',
		})
		: await loadState({
			stateFile,
			baseUrl: canonicalUrl,
			requestedSymbols: canonicalRequested,
			fsImpl,
		});

	let seen = new Set(state.seenEventIds);
	let cursor = state.cursor;
	let effectiveSymbols = state.effectiveSymbols;
	let forceReset = Boolean(reset || (state.resetReason && state.resetReason !== 'missing'));
	let scopeResets = 0;
	let expiredResets = 0;
	let hasMore = true;

	while (hasMore) {
		const params = new URLSearchParams({ limit: '50' });
		const sentCursor = forceReset ? null : cursor;
		if (forceReset) {
			params.set('reset', 'true');
		} else if (sentCursor) {
			params.set('cursor', sentCursor);
		}
		if (canonicalRequested) {
			params.set('symbols', canonicalRequested.join(','));
		}

		const response = await fetchImpl(`${canonicalUrl}/api/watchlist/feed?${params.toString()}`, {
			headers: { 'x-api-key': apiKey },
			signal: AbortSignal.timeout(15000),
		});

		if (response.status === 410) {
			if (expiredResets >= MAX_EXPIRED_CURSOR_RESETS) {
				throw new Error('Received repeated 410 CURSOR_EXPIRED responses from /api/watchlist/feed');
			}
			expiredResets += 1;
			cursor = null;
			forceReset = true;
			await saveState(
				{
					baseUrl: canonicalUrl,
					requestedSymbols: canonicalRequested,
					effectiveSymbols,
					cursor: null,
					seenEventIds: Array.from(seen),
				},
				{ stateFile, fsImpl },
			);
			continue;
		}

		if (!response.ok) {
			throw new Error(`Unexpected status ${response.status} from /api/watchlist/feed`);
		}

		const page = await response.json();
		const hasResponseSymbols = Array.isArray(page.symbols);
		const responseEffectiveSymbols = hasResponseSymbols ? canonicalizeSymbols(page.symbols) : null;

		// If the server-enforced symbol scope changed while resuming with a cursor
		// (e.g., request omitted `symbols`), discard this resume page and take a
		// fresh active-only snapshot so active signals for newly added symbols are
		// not skipped behind the old cursor.
		if (
			sentCursor
			&& !arraysEqual(effectiveSymbols, responseEffectiveSymbols)
		) {
			if (scopeResets >= MAX_SCOPE_RESETS) {
				throw new Error('Server-enforced watchlist symbol scope changed repeatedly during poll');
			}
			scopeResets += 1;
			cursor = null;
			seen = new Set();
			effectiveSymbols = responseEffectiveSymbols;
			forceReset = true;
			await saveState(
				{
					baseUrl: canonicalUrl,
					requestedSymbols: canonicalRequested,
					effectiveSymbols,
					cursor: null,
					seenEventIds: [],
				},
				{ stateFile, fsImpl },
			);
			continue;
		}

		if (hasResponseSymbols) {
			effectiveSymbols = responseEffectiveSymbols;
		}

		for (const event of page.events || []) {
			if (seen.has(event.eventId)) {
				continue;
			}
			await notifyChange(event);
			seen.add(event.eventId);
		}

		cursor = page.nextCursor || cursor;
		forceReset = false;
		hasMore = Boolean(page.hasMore);

		// Persist checkpoint only after every event on this page was processed.
		// Empty (unchanged) pages advance nothing and log nothing above.
		state = await saveState(
			{
				baseUrl: canonicalUrl,
				requestedSymbols: canonicalRequested,
				effectiveSymbols,
				cursor,
				seenEventIds: Array.from(seen),
			},
			{ stateFile, fsImpl },
		);
	}

	return state;
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectExecution) {
	pollOnce().catch((err) => {
		console.error('[watchlist-feed-poller] Poll failed:', err.message);
		process.exitCode = 1;
	});
}
