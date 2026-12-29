'use strict';

const adapter = require('../../src/admin/admin-pnl-adapter');
const view = require('../../src/admin/admin-pnl-view');
const trading = require('../../src/admin/admin-trading');

class Node {
	constructor(tag) {
		this.tag = tag;
		this.children = [];
		this.textContent = '';
		this.listeners = {};
		this.attributes = {};
		this.className = '';
		this.type = '';
		this.value = '';
	}
	append(...nodes) { this.children.push(...nodes); }
	replaceChildren(...nodes) { this.children = nodes; }
	addEventListener(type, fn) { this.listeners[type] = fn; }
	setAttribute(key, value) { this[key] = value; this.attributes[key] = value; }
	getAttribute(key) { return this.attributes[key]; }
}
const contents = (node) => [node.textContent, ...node.children.map(contents)].join(' ');
const findAll = (node, tag) => [node, ...node.children.flatMap((child) => findAll(child, tag))].filter((child) => child.tag === tag);

test('renders exact measured values, fee and truncation warnings, sparkline, and chart input', () => {
	const charts = {
		equityChart: jest.fn(() => new Node('figure')),
		columnChart: jest.fn(() => new Node('figure')),
		drawdownChart: jest.fn(() => new Node('figure')),
		sparkline: jest.fn(() => new Node('svg')),
	};
	const document = { createElement: (tag) => new Node(tag) };
	const panel = view.renderMeasured({
		document,
		charts,
		locale: 'es',
		state: {
			environment: 'demo',
			from: '',
			to: '',
			status: 'ready',
			summary: {
				realizedPnl: '9007199254740993.000000000000000001',
				unrealizedPnl: null,
				netPnl: null,
				feesComplete: false,
				scanTruncated: true,
				equity: [
					{ date: '2026-01-01', equity: '0.1', daily: '0.1', drawdown: '0' },
					{ date: '2026-01-02', equity: '0.3', daily: '0.2', drawdown: '0' },
				],
			},
			positions: { positions: [] },
			trades: { trades: [], pagination: {} },
			attribution: { groups: [] },
		},
	});
	expect(contents(panel)).toContain('9007199254740993.000000000000000001');
	expect(contents(panel)).toContain('Comisiones incompletas');
	expect(contents(panel)).toContain('Datos truncados');
	expect(charts.sparkline).toHaveBeenCalled();
	expect(charts.drawdownChart).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ precomputed: true, yKey: 'drawdown' }));
});

test('renders alert links and exposes incomplete trade fees', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const panel = view.renderMeasured({
		document,
		charts: {},
		state: {
			environment: 'testnet',
			status: 'ready',
			summary: { feesComplete: true, equity: [] },
			positions: { positions: [] },
			attribution: { groups: [] },
			trades: { trades: [{ alertIds: ['alert 1'], fees: '0.1', feesComplete: false }], pagination: {} },
		},
	});
	expect(findAll(panel, 'a').map((link) => link.href)).toContain('#/alerts/alert%201/trade');
	expect(contents(panel)).toContain('Fees incomplete');
});

test('maps attribution and cost basis to the chart kit without mixing paper values', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const charts = { barChart: jest.fn(() => new Node('figure')), donutChart: jest.fn(() => new Node('figure')) };
	const onGroupChange = jest.fn();
	const panel = view.renderMeasured({
		document,
		charts,
		onGroupChange,
		state: {
			environment: 'demo',
			groupBy: 'symbol',
			status: 'ready',
			summary: { feesComplete: true, equity: [] },
			attribution: { groups: [{ key: 'BTC', realizedPnl: '0.123456789012345678', tradeCount: 2 }] },
			positions: { positions: [{ symbol: 'BTC', costBasis: '10.000000000000000001' }] },
			trades: { trades: [], pagination: {} },
		},
	});
	expect(charts.barChart).toHaveBeenCalledWith([{ label: 'BTC', value: '0.123456789012345678' }], expect.any(Object));
	expect(charts.donutChart).toHaveBeenCalledWith([{ label: 'BTC', value: '10.000000000000000001' }], expect.any(Object));
	expect(contents(panel)).toContain('Trades');
	const tabs = findAll(panel, 'button').filter((btn) => btn.getAttribute('role') === 'tab');
	expect(tabs.map((btn) => btn.textContent)).toEqual(['By Symbol', 'By Setup Type', 'By Origin', 'By Day']);
	tabs[2].listeners.click();
	expect(onGroupChange).toHaveBeenCalledWith('origin');
});

test('sorts decimal strings exactly without float drift', () => {
	const rows = [
		{ symbol: 'A', realizedPnl: '9007199254740993.000000000000000001' },
		{ symbol: 'B', realizedPnl: '9007199254740993.000000000000000002' },
		{ symbol: 'C', realizedPnl: '9007199254740993.000000000000000000' },
	];
	const sorted = view.sortRows(rows, { key: 'realizedPnl', dir: 'desc' }, adapter.compareDecimal);
	expect(sorted.map((r) => r.symbol)).toEqual(['B', 'A', 'C']);
});

test('computes date presets cleanly with full rolling timestamps', () => {
	const now = new Date('2026-12-26T12:00:00.000Z');
	expect(view.computeDatePreset(1, now)).toEqual({ from: '2026-12-25T12:00:00.000Z', to: '2026-12-26T12:00:00.000Z' });
	expect(view.computeDatePreset(7, now)).toEqual({ from: '2026-12-19T12:00:00.000Z', to: '2026-12-26T12:00:00.000Z' });
	expect(view.computeDatePreset(30, now)).toEqual({ from: '2026-11-26T12:00:00.000Z', to: '2026-12-26T12:00:00.000Z' });
	expect(view.computeDatePreset(90, now)).toEqual({ from: '2026-09-27T12:00:00.000Z', to: '2026-12-26T12:00:00.000Z' });
	expect(view.computeDatePreset(0, now)).toEqual({ from: '', to: '' });
});

test('rolling preset button keeps date-only values in inputs while sending full ISO timestamps to configure', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const data = { refresh: jest.fn(), configure: jest.fn(), setPolling: jest.fn(), next: jest.fn(), previous: jest.fn(), dispose: jest.fn() };
	const mounted = view.createMeasuredDashboard({ document, charts: {}, createData: () => data, get: jest.fn() });
	const dateInputs = mounted.children[0].children.filter((child) => child.tag === 'input' && child.type === 'date');
	expect(dateInputs).toHaveLength(2);
	const preset24h = mounted.children[0].children.find((child) => child.textContent === '24h');
	preset24h.listeners.click();
	expect(dateInputs[0].value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	expect(dateInputs[1].value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	const configured = data.configure.mock.calls[0][0];
	expect(configured.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
	expect(configured.to).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
	expect(Date.parse(configured.to) - Date.parse(configured.from)).toBe(86400000);
});

test('manual form submit expands date-only to boundary to end-of-day UTC so today is included', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const data = { refresh: jest.fn(), configure: jest.fn(), setPolling: jest.fn(), next: jest.fn(), previous: jest.fn(), dispose: jest.fn() };
	const mounted = view.createMeasuredDashboard({ document, charts: {}, createData: () => data, get: jest.fn() });
	const toolbar = mounted.children[0];
	const dateInputs = toolbar.children.filter((child) => child.tag === 'input' && child.type === 'date');
	dateInputs[0].value = '2026-12-19';
	dateInputs[1].value = '2026-12-26';
	toolbar.listeners.submit({ preventDefault: jest.fn() });
	expect(data.configure).toHaveBeenCalledWith(expect.objectContaining({
		from: '2026-12-19',
		to: '2026-12-26T23:59:59.999Z',
	}));
});

test('dashboard mounts with bounded refresh controls, date presets, and disposes through shell lifecycle', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const data = { refresh: jest.fn(), configure: jest.fn(), setPolling: jest.fn(), next: jest.fn(), previous: jest.fn(), dispose: jest.fn() };
	const createData = jest.fn(() => data);
	let detach;
	const mounted = view.createMeasuredDashboard({ document, charts: {}, createData, get: jest.fn(), onDetach: (fn) => { detach = fn; } });
	expect(mounted.tag).toBe('section');
	expect(data.refresh).toHaveBeenCalledTimes(1);
	const selects = mounted.children[0].children.filter((child) => child.tag === 'select');
	expect(selects).toHaveLength(3);
	selects[1].value = '30';
	selects[1].listeners.change();
	expect(data.setPolling).toHaveBeenCalledWith(30);
	const preset7d = mounted.children[0].children.find((child) => child.textContent === '7D');
	expect(preset7d).toBeDefined();
	preset7d.listeners.click();
	expect(data.configure).toHaveBeenCalledWith(expect.objectContaining({ environment: 'testnet' }));
	detach();
	expect(data.dispose).toHaveBeenCalledTimes(1);
});

test('exports loaded rows through the CSV encoder without fetching new trades', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const download = jest.fn();
	const csv = jest.fn(() => 'safe csv');
	let publish;
	const data = { refresh: jest.fn(), configure: jest.fn(), setPolling: jest.fn(), next: jest.fn(), previous: jest.fn(), dispose: jest.fn() };
	const root = view.createMeasuredDashboard({
		document,
		charts: {},
		get: jest.fn(),
		download,
		csv,
		createData: ({ onChange }) => { publish = onChange; return data; },
	});
	const trades = [{ symbol: 'BTCUSDT', qty: '0.000000000000000001' }];
	publish({ environment: 'demo', status: 'ready', summary: { feesComplete: true, equity: [] }, trades: { trades, pagination: {} } });
	root.children[0].children.find((child) => child.textContent === 'CSV').listeners.click();
	expect(csv).toHaveBeenCalledWith(trades, expect.any(Array));
	expect(download).toHaveBeenCalledWith('trades.csv', 'safe csv', 'text/csv');
});

test('admin-trading mounts measured dashboard when ledger contract is present, supports strict sendRequest, and invalidates in-flight requests on detach', async () => {
	const fs = require('fs');
	const path = require('path');
	const adminSource = fs.readFileSync(path.join(__dirname, '../../src/admin/admin.js'), 'utf8');
	const sendRequestStart = adminSource.indexOf('const sendRequest = async');
	const sendRequestEnd = adminSource.indexOf('const createAlertPreviewForm', sendRequestStart);
	const sendRequestSource = adminSource.slice(sendRequestStart, sendRequestEnd);
	const requiresUncheckedButtonDisable = /^\s*button\.disabled\s*=/m.test(sendRequestSource);

	const document = { createElement: (tag) => new Node(tag) };
	const element = (tag, opts = {}) => {
		const el = new Node(tag);
		if (opts.className) el.className = opts.className;
		if (opts.text !== undefined) el.textContent = opts.text;
		return el;
	};
	const addField = (parent) => {
		const field = new Node('input');
		parent.append(field);
		return field;
	};
	const dispose = jest.fn();
	let capturedGet;
	const pnlView = {
		createMeasuredDashboard: jest.fn(({ get, onDetach }) => {
			capturedGet = get;
			onDetach(dispose);
			return new Node('section');
		}),
	};
	const pnlAdapter = {
		createDashboardData: jest.fn(),
		tradesCsv: jest.fn(),
		compareDecimal: jest.fn(),
	};
	const sendRequest = jest.fn(async (args) => {
		if (requiresUncheckedButtonDisable) {
			args.button.disabled = true;
		} else if (args.button) {
			args.button.disabled = true;
		}
		if (requiresUncheckedButtonDisable) {
			if (args.isCurrent()) args.button.disabled = false;
		} else if (args.button && args.isCurrent()) {
			args.button.disabled = false;
		}
		return { success: true, environment: args.query.environment };
	});
	let detach;
	trading.createTradingView(
		{ paths: { '/api/trading/pnl/summary': {}, '/api/trading/positions': {} } },
		{
			document,
			element,
			addField,
			sendRequest,
			showError: jest.fn(),
			createEmptyState: () => new Node('p'),
			createMetricCard: () => new Node('div'),
			createResultTable: () => ({ scroll: new Node('div') }),
			createTimestamp: () => new Node('span'),
			createTradeTicket: () => new Node('div'),
			formatOrderEnvironment: () => new Node('span'),
			canPerformMutation: () => false,
			onSseEvent: () => jest.fn(),
			registerFilterScope: jest.fn(),
			applyFilterParams: jest.fn(),
			readConsoleParams: () => ({}),
			toIsoTimestamp: (v) => v,
			onDetach: (fn) => { detach = fn; },
			pnlAdapter,
			pnlView,
		},
	);
	expect(pnlView.createMeasuredDashboard).toHaveBeenCalledTimes(1);
	sendRequest.mockClear();
	await expect(capturedGet('/api/trading/pnl/summary?environment=testnet')).resolves.toEqual({
		success: true,
		environment: 'testnet',
	});
	const capturedArgs = sendRequest.mock.calls.find(([args]) => args.path === '/api/trading/pnl/summary')[0];
	expect(capturedArgs.isCurrent()).toBe(true);
	detach();
	expect(capturedArgs.isCurrent()).toBe(false);
	expect(dispose).toHaveBeenCalledTimes(1);
});

test('measured P&L dashboard continues refreshing after legacy Trading loadAll and filter submits, and stops on detach', async () => {
	const document = { createElement: (tag) => new Node(tag) };
	const element = (tag, opts = {}) => {
		const el = new Node(tag);
		if (opts.className) el.className = opts.className;
		if (opts.text !== undefined) el.textContent = opts.text;
		return el;
	};
	const addField = (parent) => {
		const field = new Node('input');
		parent.append(field);
		return field;
	};
	const measuredGets = [];
	const deferred = [];
	const unsubscribeSse = jest.fn();
	let sseHandler;
	const sendRequest = jest.fn((args) => {
		if (typeof args.isCurrent === 'function' && !args.isCurrent()) {
			return Promise.resolve(undefined);
		}
		if (args.path.startsWith('/api/trading/pnl/')
			|| args.path === '/api/trading/positions'
			|| args.path === '/api/trading/trades') {
			return new Promise((resolve) => {
				measuredGets.push(args);
				deferred.push({ args, resolve });
			});
		}
		return Promise.resolve({ success: true });
	});
	const flushAll = async () => {
		for (let i = 0; i < 6; i += 1) await Promise.resolve();
	};
	const makePayload = (args, pnlValue, nextCursor = null) => {
		const env = (args.query && args.query.environment) || 'testnet';
		if (args.path === '/api/trading/trades') {
			return { success: true, environment: env, trades: [], pagination: { nextCursor } };
		}
		if (args.path === '/api/trading/positions') {
			return { success: true, environment: env, positions: [] };
		}
		return {
			success: true,
			environment: env,
			summary: {
				realizedPnl: pnlValue,
				unrealizedPnl: '0',
				feesComplete: true,
				equitySeries: [],
			},
			groups: [],
		};
	};
	let detach;
	const mounted = trading.createTradingView(
		{ paths: { '/api/trading/pnl/summary': {}, '/api/trading/positions': {} } },
		{
			document,
			element,
			addField,
			sendRequest,
			showError: jest.fn(),
			createEmptyState: () => new Node('p'),
			createMetricCard: () => new Node('div'),
			createResultTable: () => ({ scroll: new Node('div') }),
			createTimestamp: () => new Node('span'),
			createTradeTicket: () => new Node('div'),
			formatOrderEnvironment: () => new Node('span'),
			canPerformMutation: () => false,
			onSseEvent: (cb) => { sseHandler = cb; return unsubscribeSse; },
			registerFilterScope: jest.fn(),
			applyFilterParams: jest.fn(),
			readConsoleParams: () => ({}),
			toIsoTimestamp: (v) => v,
			onDetach: (fn) => { detach = fn; },
			pnlAdapter: adapter,
			pnlView: view,
		},
	);

	// Wait for initial microtasks; legacy loadAll already incremented generation.
	await flushAll();
	// Only check measured dashboard calls (skip legacy panel's /api/trading/pnl/summary call).
	const findMeasuredRoot = (node) => (node.className && node.className.includes('measured-pnl-dashboard')
		? node
		: node.children.map(findMeasuredRoot).find(Boolean));
	const dashboardRoot = findMeasuredRoot(mounted);
	expect(dashboardRoot).toBeDefined();
	const measuredToolbar = dashboardRoot.children[0];
	const initialMeasured = deferred.filter((item) => item.args.isCurrent());
	expect(initialMeasured.length).toBeGreaterThanOrEqual(4);
	// Resolve initial measured batch
	while (deferred.length) {
		const item = deferred.shift();
		item.resolve(makePayload(item.args, '10.00', 'cursor-2'));
	}
	await flushAll();
	expect(contents(dashboardRoot)).toContain('10.00');

	// Trigger legacy filter submit (increments outer generation again)
	const legacyFilters = findAll(mounted, 'form').find((f) => f !== measuredToolbar);
	legacyFilters.listeners.submit({ preventDefault: jest.fn() });
	await flushAll();
	while (deferred.length) {
		const item = deferred.shift();
		item.resolve(makePayload(item.args, '10.00', 'cursor-2'));
	}
	await flushAll();

	// Measured Refresh must still reach sendRequest and update the rendered value
	const countBeforeRefresh = measuredGets.length;
	measuredToolbar.listeners.submit({ preventDefault: jest.fn() });
	await flushAll();
	expect(measuredGets.length).toBeGreaterThan(countBeforeRefresh);
	const refreshBatch = deferred.splice(0);
	refreshBatch.forEach((item) => item.resolve(makePayload(item.args, '25.50', 'cursor-2')));
	await flushAll();
	expect(contents(dashboardRoot)).toContain('25.50');

	// Out-of-order responses: start request A, then request B; resolve B first, then A
	const envSelect = measuredToolbar.children.find((child) => child.tag === 'select');
	envSelect.value = 'demo';
	measuredToolbar.listeners.submit({ preventDefault: jest.fn() });
	await flushAll();
	const batchA = deferred.splice(0);
	measuredToolbar.listeners.submit({ preventDefault: jest.fn() });
	await flushAll();
	const batchB = deferred.splice(0);
	batchB.forEach((item) => item.resolve(makePayload(item.args, '99.99')));
	await flushAll();
	expect(contents(dashboardRoot)).toContain('99.99');
	batchA.forEach((item) => item.resolve(makePayload(item.args, '1.11')));
	await flushAll();
	expect(contents(dashboardRoot)).toContain('99.99');
	expect(contents(dashboardRoot)).not.toContain('1.11');

	// Trigger matching SSE invalidation and verify it refreshes
	jest.useFakeTimers();
	const countBeforeSse = measuredGets.length;
	if (sseHandler) sseHandler('trading-fill-recorded', { environment: 'demo' });
	jest.advanceTimersByTime(1000);
	await flushAll();
	expect(measuredGets.length).toBeGreaterThan(countBeforeSse);
	const sseBatch = deferred.splice(0);
	expect(sseBatch.length).toBeGreaterThanOrEqual(4);

	// Detach while SSE batch is still pending: pending results must not repaint, and guards turn false
	const snapshotBeforeDetach = contents(dashboardRoot);
	detach();
	expect(sseBatch.every((item) => item.args.isCurrent() === false)).toBe(true);
	sseBatch.forEach((item) => item.resolve(makePayload(item.args, '777.77')));
	await flushAll();
	expect(contents(dashboardRoot)).toBe(snapshotBeforeDetach);
	expect(contents(dashboardRoot)).not.toContain('777.77');

	const countAfterDetach = measuredGets.length;
	measuredToolbar.listeners.submit({ preventDefault: jest.fn() });
	if (sseHandler) sseHandler('trading-fill-recorded', { environment: 'demo' });
	jest.advanceTimersByTime(30000);
	await flushAll();
	expect(measuredGets.length).toBe(countAfterDetach);
	jest.useRealTimers();
});

test('renders mixed-quote notice and per-currency breakdown while suppressing cross-currency charts', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const charts = { barChart: jest.fn(() => new Node('figure')), donutChart: jest.fn(() => new Node('figure')) };
	const panel = view.renderMeasured({
		document,
		charts,
		locale: 'en',
		state: {
			environment: 'demo',
			status: 'ready',
			summary: {
				quoteAsset: null,
				quoteAssets: ['BTC', 'USDT'],
				mixedQuoteAssets: true,
				quoteAssetComplete: true,
				feesComplete: true,
				equity: [],
				totalsByQuote: {
					BTC: { quoteAsset: 'BTC', tradeCount: 1, realizedPnl: '0.001', unrealizedPnl: '0', netPnl: '0.001', roiPct: '5', winRate: 1, totalFees: '0' },
					USDT: { quoteAsset: 'USDT', tradeCount: 1, realizedPnl: '10', unrealizedPnl: '0', netPnl: '10', roiPct: '10', winRate: 1, totalFees: '0' },
				},
			},
			attribution: { groups: [{ key: 'manual', quoteAsset: null, tradeCount: 2, realizedPnl: null }] },
			positions: { positions: [{ symbol: 'ETHBTC', quoteAsset: 'BTC', costBasis: '0.02' }, { symbol: 'ETHUSDT', quoteAsset: 'USDT', costBasis: '100' }] },
			trades: { trades: [], pagination: {} },
		},
	});
	const text = contents(panel);
	expect(text).toContain('Mixed quote currencies');
	expect(text).toContain('Totals by quote currency');
	expect(text).toContain('0.001');
	expect(text).toContain('10');
	expect(charts.barChart).not.toHaveBeenCalled();
	expect(charts.donutChart).not.toHaveBeenCalled();
});
