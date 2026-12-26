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
	await expect(capturedGet('/api/trading/pnl/summary?environment=testnet')).resolves.toEqual({
		success: true,
		environment: 'testnet',
	});
	const capturedArgs = sendRequest.mock.calls[0][0];
	expect(capturedArgs.isCurrent()).toBe(true);
	detach();
	expect(capturedArgs.isCurrent()).toBe(false);
	expect(dispose).toHaveBeenCalledTimes(1);
});
