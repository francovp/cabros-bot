'use strict';

/* global window */

// Data and lifecycle helpers for the measured trading dashboard. This module deliberately
// does not read paper outcomes or submit orders. The host supplies its authenticated GET.
(function exposePnlAdapter(root, factory) {
	const api = factory();
	if (typeof module === 'object' && module.exports) module.exports = api;
	else root.CabrosPnlAdapter = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const ENVIRONMENTS = new Set(['testnet', 'demo', 'live']);
	const GROUPS = new Set(['symbol', 'setupType', 'origin', 'day']);
	const DECIMAL = /^-?\d+(?:\.\d+)?$/;

	function decimalParts(value) {
		if (typeof value !== 'string' || !DECIMAL.test(value)) return null;
		const negative = value.startsWith('-');
		const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
		return { negative, whole, fraction };
	}

	function addDecimal(a, b, subtract = false) {
		const x = decimalParts(a);
		const y = decimalParts(b);
		if (!x || !y) return null;
		const places = Math.max(x.fraction.length, y.fraction.length);
		const units = (part) => {
			const amount = BigInt(part.whole + part.fraction.padEnd(places, '0'));
			return part.negative ? -amount : amount;
		};
		const sum = units(x) + (subtract ? -units(y) : units(y));
		const negative = sum < 0n;
		const digits = (negative ? -sum : sum).toString().padStart(places + 1, '0');
		const whole = places ? digits.slice(0, -places) : digits;
		const fraction = places ? digits.slice(-places).replace(/0+$/, '') : '';
		return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
	}

	function compareDecimal(a, b) {
		const difference = addDecimal(a, b, true);
		if (difference === null) return null;
		return difference === '0' ? 0 : difference.startsWith('-') ? -1 : 1;
	}

	function mapEquitySeries(series = []) {
		let peak = '0';
		return (series || []).map((point) => {
			const value = point.cumulativePnl;
			if (compareDecimal(value, peak) > 0) peak = value;
			return { date: point.date, equity: value, daily: point.realizedPnl, drawdown: addDecimal(value, peak, true) };
		});
	}

	function mapSummary(response) {
		const summary = response.summary || response;
		const mixedQuoteAssets = summary.mixedQuoteAssets === true;
		const quoteAssetComplete = summary.quoteAssetComplete !== false;
		const suppressCombined = mixedQuoteAssets || !quoteAssetComplete;
		const equity = suppressCombined ? [] : mapEquitySeries(summary.equitySeries);
		const totalsByQuote = {};
		if (summary.totalsByQuote && typeof summary.totalsByQuote === 'object') {
			Object.entries(summary.totalsByQuote).forEach(([key, bucket]) => {
				if (!bucket || typeof bucket !== 'object') return;
				const bucketComplete = bucket.quoteAssetComplete !== false;
				totalsByQuote[key] = {
					...bucket,
					netPnl: bucketComplete ? addDecimal(bucket.realizedPnl, bucket.unrealizedPnl) : null,
					equity: bucketComplete ? mapEquitySeries(bucket.equitySeries) : [],
					feesComplete: bucket.feesComplete !== false,
				};
			});
		}
		return {
			...summary,
			netPnl: suppressCombined ? null : addDecimal(summary.realizedPnl, summary.unrealizedPnl),
			equity,
			mixedQuoteAssets,
			quoteAssetComplete,
			totalsByQuote,
			scanTruncated: response.scanTruncated === true,
			feesComplete: summary.feesComplete !== false,
		};
	}

	// CSV cells are quoted, and spreadsheet formula prefixes are neutralised. JSON retains
	// the original exact values; CSV is explicitly a presentation/export format.
	function tradesCsv(rows, columns) {
		const cell = (value) => {
			let text = value == null ? '' : Array.isArray(value) ? value.join('; ') : String(value);
			if (/^[\t\r\n ]*[=+\-@]/.test(text)) text = `'${text}`;
			return `"${text.replace(/"/g, '""')}"`;
		};
		return [columns.map((column) => cell(column.label)).join(','),
			...rows.map((row) => columns.map((column) => cell(row[column.key])).join(','))].join('\r\n');
	}

	function createDashboardData({ get, subscribe, onChange, timers = globalThis }) {
		let state = { environment: 'testnet', from: '', to: '', groupBy: 'symbol', symbol: '', cursor: null,
			previous: [], summary: null, positions: null, trades: null, status: 'idle', error: null, updatedAt: null };
		let generation = 0;
		let stopped = false;
		let interval = null;
		let throttle = null;
		let unsubscribe = null;
		const emit = () => { if (!stopped) onChange({ ...state }); };
		const query = (extra = {}, dates = true) => {
			const params = new URLSearchParams({ environment: state.environment });
			if (dates && state.from) params.set('from', state.from);
			if (dates && state.to) params.set('to', state.to);
			Object.entries(extra).forEach(([key, value]) => { if (value) params.set(key, value); });
			return params.toString();
		};
		async function refresh() {
			if (stopped) return;
			const request = ++generation;
			const environment = state.environment;
			state = { ...state, status: 'loading', error: null };
			emit();
			try {
				const [summary, attribution, positions, trades] = await Promise.all([
					get(`/api/trading/pnl/summary?${query()}`),
					get(`/api/trading/pnl/summary?${query({ groupBy: state.groupBy })}`),
					get(`/api/trading/positions?${query({}, false)}`),
					get(`/api/trading/trades?${query({ symbol: state.symbol, cursor: state.cursor }, false)}`),
				]);
				if (stopped || request !== generation) return;
				if ([summary, attribution, positions, trades].some((result) => !result || result.success === false || result.environment !== environment)) {
					throw new Error('Invalid or mismatched trading environment response');
				}
				state = { ...state, summary: mapSummary(summary), attribution: mapSummary(attribution), positions,
					trades, status: 'ready', updatedAt: new Date().toISOString() };
			} catch (error) {
				if (stopped || request !== generation) return;
				state = { ...state, status: 'error', error };
			}
			emit();
		}
		function configure(changes) {
			if (changes.environment && !ENVIRONMENTS.has(changes.environment)) throw new Error('Invalid environment');
			if (changes.groupBy && !GROUPS.has(changes.groupBy)) throw new Error('Invalid group');
			const reset = ['environment', 'symbol', 'from', 'to'].some((key) => key in changes && changes[key] !== state[key]);
			state = { ...state, ...changes, ...(reset ? { cursor: null, previous: [], summary: null, attribution: null, positions: null, trades: null } : {}) };
			return refresh();
		}
		function next() {
			const cursor = state.trades?.pagination?.nextCursor;
			if (!cursor) return;
			state = { ...state, previous: [...state.previous, state.cursor], cursor };
			return refresh();
		}
		function previous() {
			if (!state.previous.length) return;
			state = { ...state, cursor: state.previous[state.previous.length - 1], previous: state.previous.slice(0, -1) };
			return refresh();
		}
		function setPolling(seconds) {
			if (![0, 15, 30, 60].includes(seconds)) throw new Error('Invalid polling interval');
			if (interval !== null) timers.clearInterval(interval);
			interval = seconds ? timers.setInterval(refresh, seconds * 1000) : null;
		}
		function onEvent(event) {
			if (stopped) return;
			if (event?.environment && event.environment !== state.environment) return;
			if (throttle !== null) return;
			throttle = timers.setTimeout(() => {
				throttle = null;
				refresh();
			}, 1000);
		}
		if (subscribe) unsubscribe = subscribe(['trading-fill-recorded', 'auto-trade-outcome'], onEvent);
		return { refresh, configure, next, previous, setPolling, dispose() {
			stopped = true;
			generation += 1;
			if (interval !== null) timers.clearInterval(interval);
			if (throttle !== null) timers.clearTimeout(throttle);
			if (typeof unsubscribe === 'function') unsubscribe();
		} };
	}
	return { addDecimal, compareDecimal, mapSummary, tradesCsv, createDashboardData };
}));
