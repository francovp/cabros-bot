'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const POLLER_URL = pathToFileURL(
	path.resolve(__dirname, '../../docs/examples/watchlist-feed-poller.mjs'),
).href;

/**
 * Execute a scenario directly against the published ESM poller with mocked
 * fs/fetch/notifyChange — zero network calls, zero disk writes, zero notifications.
 */
function runPollerScenario(scriptBody) {
	const harness = `
import assert from 'node:assert/strict';
import {
	CHECKPOINT_VERSION,
	canonicalizeBaseUrl,
	canonicalizeSymbols,
	loadState,
	saveState,
	pollOnce,
} from ${JSON.stringify(POLLER_URL)};

function createMockFs(initial = null) {
	const files = new Map();
	if (initial !== null) files.set('/mock/state.json', typeof initial === 'string' ? initial : JSON.stringify(initial));
	return {
		files,
		async readFile(file) {
			if (!files.has(file)) {
				const err = new Error('ENOENT');
				err.code = 'ENOENT';
				throw err;
			}
			return files.get(file);
		},
		async writeFile(file, content) {
			files.set(file, content);
		},
		getJson(file = '/mock/state.json') {
			return files.has(file) ? JSON.parse(files.get(file)) : null;
		},
	};
}

function makeResponse(status, body) {
	return {
		status,
		ok: status >= 200 && status < 300,
		async json() {
			return body;
		},
	};
}

function makeEvent(id, symbol, kind = 'new') {
	return {
		eventId: id,
		signalId: 'sig:' + id,
		kind,
		venue: 'binance-spot',
		symbol,
		timeframe: '4h',
		direction: 'long',
		expiresAt: '2026-12-30T00:00:00.000Z',
	};
}

${scriptBody}
`;
	const output = execFileSync(process.execPath, ['--input-type=module', '-e', harness], {
		encoding: 'utf8',
	});
	return output.trim() ? JSON.parse(output) : null;
}

describe('docs/examples/watchlist-feed-poller.mjs (#1731)', () => {
	it('resumes and preserves dedupe when canonical scope is unchanged despite order/case differences', () => {
		const result = runPollerScenario(`
const fs = createMockFs({
	version: CHECKPOINT_VERSION,
	baseUrl: 'https://bot.example.com',
	requestedSymbols: ['BTCUSDT', 'ETHUSDT'],
	effectiveSymbols: ['BTCUSDT', 'ETHUSDT'],
	cursor: 'cursor-1',
	seenEventIds: ['evt-already-seen'],
});
const calls = [];
const notified = [];
await pollOnce({
	baseUrl: 'HTTPS://BOT.EXAMPLE.COM///',
	apiKey: 'secret-do-not-store',
	symbols: ' ethusdt, btcusdt , ETHUSDT ',
	stateFile: '/mock/state.json',
	fsImpl: fs,
	fetchImpl: async (url) => {
		calls.push(url);
		return makeResponse(200, {
			events: [makeEvent('evt-already-seen', 'BTCUSDT'), makeEvent('evt-new', 'ETHUSDT')],
			count: 2,
			hasMore: false,
			nextCursor: 'cursor-2',
			mode: 'resume',
			retentionDays: 30,
			symbols: ['ETHUSDT', 'BTCUSDT'],
		});
	},
	notifyChange: async (evt) => notified.push(evt.eventId),
});
console.log(JSON.stringify({ calls, notified, saved: fs.getJson(), raw: fs.files.get('/mock/state.json') }));
`);
		expect(result.calls).toHaveLength(1);
		const url = new URL(result.calls[0]);
		expect(url.searchParams.get('cursor')).toBe('cursor-1');
		expect(url.searchParams.get('reset')).toBeNull();
		expect(url.searchParams.get('symbols')).toBe('BTCUSDT,ETHUSDT');
		expect(result.notified).toEqual(['evt-new']);
		expect(result.saved).toEqual({
			version: 2,
			baseUrl: 'https://bot.example.com',
			requestedSymbols: ['BTCUSDT', 'ETHUSDT'],
			effectiveSymbols: ['BTCUSDT', 'ETHUSDT'],
			cursor: 'cursor-2',
			seenEventIds: ['evt-already-seen', 'evt-new'],
		});
		expect(result.raw).not.toContain('secret-do-not-store');
	});

	it('resets to a fresh active-only snapshot when the configured symbol set changes', () => {
		const result = runPollerScenario(`
const fs = createMockFs({
	version: CHECKPOINT_VERSION,
	baseUrl: 'https://bot.example.com',
	requestedSymbols: ['AAA'],
	effectiveSymbols: ['AAA'],
	cursor: 'fixture-from-A',
	seenEventIds: ['evt-old-a'],
});
const calls = [];
const notified = [];
await pollOnce({
	baseUrl: 'https://bot.example.com',
	apiKey: 'secret-key',
	symbols: 'BBB',
	stateFile: '/mock/state.json',
	fsImpl: fs,
	fetchImpl: async (url) => {
		calls.push(url);
		const parsed = new URL(url);
		const isSnapshot = parsed.searchParams.get('reset') === 'true' && !parsed.searchParams.has('cursor');
		return makeResponse(200, {
			events: isSnapshot ? [makeEvent('evt-active-b', 'BBB')] : [],
			count: isSnapshot ? 1 : 0,
			hasMore: false,
			nextCursor: isSnapshot ? 'cursor-b-snapshot' : 'cursor-later',
			mode: isSnapshot ? 'snapshot' : 'resume',
			retentionDays: 30,
			symbols: ['BBB'],
		});
	},
	notifyChange: async (evt) => notified.push(evt.eventId),
});
console.log(JSON.stringify({ calls, notified, saved: fs.getJson() }));
`);
		expect(result.calls).toHaveLength(1);
		const url = new URL(result.calls[0]);
		expect(url.searchParams.get('reset')).toBe('true');
		expect(url.searchParams.get('cursor')).toBeNull();
		expect(url.searchParams.get('symbols')).toBe('BBB');
		expect(result.notified).toEqual(['evt-active-b']);
		expect(result.saved.cursor).toBe('cursor-b-snapshot');
		expect(result.saved.requestedSymbols).toEqual(['BBB']);
		expect(result.saved.seenEventIds).toEqual(['evt-active-b']);
	});

	it('resets to a fresh snapshot when the backend URL changes', () => {
		const result = runPollerScenario(`
const fs = createMockFs({
	version: CHECKPOINT_VERSION,
	baseUrl: 'https://old.example.com',
	requestedSymbols: ['BTCUSDT'],
	effectiveSymbols: ['BTCUSDT'],
	cursor: 'old-cursor',
	seenEventIds: ['evt-same-id'],
});
const calls = [];
const notified = [];
await pollOnce({
	baseUrl: 'https://new.example.com',
	apiKey: 'secret-key',
	symbols: 'BTCUSDT',
	stateFile: '/mock/state.json',
	fsImpl: fs,
	fetchImpl: async (url) => {
		calls.push(url);
		return makeResponse(200, {
			events: [makeEvent('evt-same-id', 'BTCUSDT')],
			count: 1,
			hasMore: false,
			nextCursor: 'new-cursor',
			mode: 'snapshot',
			retentionDays: 30,
			symbols: ['BTCUSDT'],
		});
	},
	notifyChange: async (evt) => notified.push(evt.eventId),
});
console.log(JSON.stringify({ calls, notified, saved: fs.getJson() }));
`);
		const url = new URL(result.calls[0]);
		expect(url.origin).toBe('https://new.example.com');
		expect(url.searchParams.get('reset')).toBe('true');
		expect(url.searchParams.get('cursor')).toBeNull();
		expect(result.notified).toEqual(['evt-same-id']);
		expect(result.saved.baseUrl).toBe('https://new.example.com');
	});

	it('detects server-enforced scoped symbol change when request omits symbols and resets once', () => {
		const result = runPollerScenario(`
const fs = createMockFs({
	version: CHECKPOINT_VERSION,
	baseUrl: 'https://bot.example.com',
	requestedSymbols: null,
	effectiveSymbols: ['BTCUSDT'],
	cursor: 'cursor-btc-only',
	seenEventIds: ['evt-old-btc'],
});
const calls = [];
const notified = [];
await pollOnce({
	baseUrl: 'https://bot.example.com',
	apiKey: 'scoped-key',
	symbols: '',
	stateFile: '/mock/state.json',
	fsImpl: fs,
	fetchImpl: async (url) => {
		calls.push(url);
		const parsed = new URL(url);
		if (parsed.searchParams.get('cursor') === 'cursor-btc-only') {
			return makeResponse(200, {
				events: [makeEvent('evt-stale-resume', 'BTCUSDT')],
				count: 1,
				hasMore: false,
				nextCursor: 'cursor-after-btc',
				mode: 'resume',
				retentionDays: 30,
				symbols: ['BTCUSDT', 'ETHUSDT'],
			});
		}
		assert.equal(parsed.searchParams.get('reset'), 'true');
		assert.equal(parsed.searchParams.get('cursor'), null);
		return makeResponse(200, {
			events: [makeEvent('evt-active-eth', 'ETHUSDT')],
			count: 1,
			hasMore: false,
			nextCursor: 'cursor-fresh-scope',
			mode: 'snapshot',
			retentionDays: 30,
			symbols: ['ETHUSDT', 'BTCUSDT'],
		});
	},
	notifyChange: async (evt) => notified.push(evt.eventId),
});
console.log(JSON.stringify({ calls, notified, saved: fs.getJson() }));
`);
		expect(result.calls).toHaveLength(2);
		expect(new URL(result.calls[0]).searchParams.get('symbols')).toBeNull();
		expect(new URL(result.calls[0]).searchParams.get('cursor')).toBe('cursor-btc-only');
		expect(new URL(result.calls[1]).searchParams.get('reset')).toBe('true');
		expect(new URL(result.calls[1]).searchParams.get('cursor')).toBeNull();
		expect(result.notified).toEqual(['evt-active-eth']);
		expect(result.saved).toEqual({
			version: 2,
			baseUrl: 'https://bot.example.com',
			requestedSymbols: null,
			effectiveSymbols: ['BTCUSDT', 'ETHUSDT'],
			cursor: 'cursor-fresh-scope',
			seenEventIds: ['evt-active-eth'],
		});
	});

	it('deterministically resets legacy v1 checkpoints and writes v2 without secrets', () => {
		const result = runPollerScenario(`
const fs = createMockFs({
	cursor: 'legacy-cursor',
	seenEventIds: ['evt-legacy'],
});
const calls = [];
const notified = [];
await pollOnce({
	baseUrl: 'https://bot.example.com',
	apiKey: 'super-secret-token',
	symbols: 'BTCUSDT',
	stateFile: '/mock/state.json',
	fsImpl: fs,
	fetchImpl: async (url) => {
		calls.push(url);
		return makeResponse(200, {
			events: [makeEvent('evt-fresh', 'BTCUSDT')],
			count: 1,
			hasMore: false,
			nextCursor: 'cursor-v2',
			mode: 'snapshot',
			retentionDays: 30,
			symbols: ['BTCUSDT'],
		});
	},
	notifyChange: async (evt) => notified.push(evt.eventId),
});
console.log(JSON.stringify({ calls, notified, saved: fs.getJson(), raw: fs.files.get('/mock/state.json') }));
`);
		const url = new URL(result.calls[0]);
		expect(url.searchParams.get('reset')).toBe('true');
		expect(url.searchParams.get('cursor')).toBeNull();
		expect(result.notified).toEqual(['evt-fresh']);
		expect(result.saved.version).toBe(2);
		expect(result.saved.cursor).toBe('cursor-v2');
		expect(result.raw).not.toContain('super-secret-token');
	});

	it('supports explicit reset and preserves 410 CURSOR_EXPIRED recovery', () => {
		const result = runPollerScenario(`
const fsExplicit = createMockFs({
	version: CHECKPOINT_VERSION,
	baseUrl: 'https://bot.example.com',
	requestedSymbols: ['BTCUSDT'],
	effectiveSymbols: ['BTCUSDT'],
	cursor: 'saved-cursor',
	seenEventIds: ['evt-old'],
});
const explicitCalls = [];
await pollOnce({
	baseUrl: 'https://bot.example.com',
	apiKey: 'secret-key',
	symbols: 'BTCUSDT',
	stateFile: '/mock/state.json',
	reset: true,
	fsImpl: fsExplicit,
	fetchImpl: async (url) => {
		explicitCalls.push(url);
		return makeResponse(200, {
			events: [],
			count: 0,
			hasMore: false,
			nextCursor: 'after-explicit-reset',
			mode: 'snapshot',
			retentionDays: 30,
			symbols: ['BTCUSDT'],
		});
	},
	notifyChange: async () => {},
});

const fsExpired = createMockFs({
	version: CHECKPOINT_VERSION,
	baseUrl: 'https://bot.example.com',
	requestedSymbols: ['BTCUSDT'],
	effectiveSymbols: ['BTCUSDT'],
	cursor: 'expired-cursor',
	seenEventIds: ['evt-keep'],
});
const expiredCalls = [];
await pollOnce({
	baseUrl: 'https://bot.example.com',
	apiKey: 'secret-key',
	symbols: 'BTCUSDT',
	stateFile: '/mock/state.json',
	fsImpl: fsExpired,
	fetchImpl: async (url) => {
		expiredCalls.push(url);
		if (expiredCalls.length === 1) {
			return makeResponse(410, { code: 'CURSOR_EXPIRED', error: 'expired' });
		}
		return makeResponse(200, {
			events: [],
			count: 0,
			hasMore: false,
			nextCursor: 'after-410',
			mode: 'snapshot',
			retentionDays: 30,
			symbols: ['BTCUSDT'],
		});
	},
	notifyChange: async () => {},
});
console.log(JSON.stringify({
	explicitCalls,
	explicitSaved: fsExplicit.getJson(),
	expiredCalls,
	expiredSaved: fsExpired.getJson(),
}));
`);
		expect(new URL(result.explicitCalls[0]).searchParams.get('reset')).toBe('true');
		expect(new URL(result.explicitCalls[0]).searchParams.get('cursor')).toBeNull();
		expect(result.explicitSaved.cursor).toBe('after-explicit-reset');

		expect(result.expiredCalls).toHaveLength(2);
		expect(new URL(result.expiredCalls[0]).searchParams.get('cursor')).toBe('expired-cursor');
		expect(new URL(result.expiredCalls[1]).searchParams.get('reset')).toBe('true');
		expect(new URL(result.expiredCalls[1]).searchParams.get('cursor')).toBeNull();
		expect(result.expiredSaved.cursor).toBe('after-410');
		expect(result.expiredSaved.seenEventIds).toEqual(['evt-keep']);
	});
});
