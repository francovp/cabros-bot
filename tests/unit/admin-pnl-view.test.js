'use strict';

const view = require('../../src/admin/admin-pnl-view');

class Node {
	constructor(tag) {
		this.tag = tag;
		this.children = [];
		this.textContent = '';
		this.listeners = {};
	}
	append(...nodes) { this.children.push(...nodes); }
	replaceChildren(...nodes) { this.children = nodes; }
	addEventListener(type, fn) { this.listeners[type] = fn; }
	setAttribute(key, value) { this[key] = value; }
}
const contents = (node) => [node.textContent, ...node.children.map(contents)].join(' ');

test('renders exact measured values, fee and truncation warnings, and chart input', () => {
	const charts = { equityChart: jest.fn(() => new Node('figure')), columnChart: jest.fn(() => new Node('figure')),
		drawdownChart: jest.fn(() => new Node('figure')) };
	const document = { createElement: (tag) => new Node(tag) };
	const panel = view.renderMeasured({ document, charts, locale: 'es', state: {
		environment: 'demo', from: '', to: '', status: 'ready',
		summary: { realizedPnl: '9007199254740993.000000000000000001', unrealizedPnl: null, netPnl: null,
			feesComplete: false, scanTruncated: true, equity: [{ date: '2026-01-01', equity: '0.1', daily: '0.1', drawdown: '0' }] },
		positions: { positions: [] }, trades: { trades: [], pagination: {} }, attribution: { groups: [] },
	} });
	expect(contents(panel)).toContain('9007199254740993.000000000000000001');
	expect(contents(panel)).toContain('Comisiones incompletas');
	expect(contents(panel)).toContain('Datos truncados');
	expect(charts.drawdownChart).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ precomputed: true, yKey: 'drawdown' }));
});

test('renders alert links and exposes incomplete trade fees', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const panel = view.renderMeasured({ document, charts: {}, state: { environment: 'testnet', status: 'ready',
		summary: { feesComplete: true, equity: [] }, positions: { positions: [] }, attribution: { groups: [] },
		trades: { trades: [{ alertIds: ['alert 1'], fees: '0.1', feesComplete: false }], pagination: {} },
	} });
	function find(node, tag) { return [node, ...node.children.flatMap((child) => find(child, tag))].filter((child) => child.tag === tag); }
	expect(find(panel, 'a').map((link) => link.href)).toContain('#/alerts/alert%201/trade');
	expect(contents(panel)).toContain('Fees incomplete');
});

test('maps attribution and cost basis to the chart kit without mixing paper values', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const charts = { barChart: jest.fn(() => new Node('figure')), donutChart: jest.fn(() => new Node('figure')) };
	view.renderMeasured({ document, charts, state: { environment: 'demo', status: 'ready',
		summary: { feesComplete: true, equity: [] }, attribution: { groups: [{ key: 'BTC', realizedPnl: '0.123456789012345678', tradeCount: 2 }] },
		positions: { positions: [{ symbol: 'BTC', costBasis: '10.000000000000000001' }] }, trades: { trades: [], pagination: {} },
	} });
	expect(charts.barChart).toHaveBeenCalledWith([{ label: 'BTC', value: '0.123456789012345678' }], expect.any(Object));
	expect(charts.donutChart).toHaveBeenCalledWith([{ label: 'BTC', value: '10.000000000000000001' }], expect.any(Object));
});

test('dashboard mounts with bounded refresh controls and disposes through shell lifecycle', () => {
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
	detach();
	expect(data.dispose).toHaveBeenCalledTimes(1);
});

test('exports loaded rows through the CSV encoder without fetching new trades', () => {
	const document = { createElement: (tag) => new Node(tag) };
	const download = jest.fn();
	const csv = jest.fn(() => 'safe csv');
	let publish;
	const data = { refresh: jest.fn(), configure: jest.fn(), setPolling: jest.fn(), next: jest.fn(), previous: jest.fn(), dispose: jest.fn() };
	const root = view.createMeasuredDashboard({ document, charts: {}, get: jest.fn(), download, csv,
		createData: ({ onChange }) => { publish = onChange; return data; } });
	const trades = [{ symbol: 'BTCUSDT', qty: '0.000000000000000001' }];
	publish({ environment: 'demo', status: 'ready', summary: { feesComplete: true, equity: [] }, trades: { trades, pagination: {} } });
	root.children[0].children.find((child) => child.textContent === 'CSV').listeners.click();
	expect(csv).toHaveBeenCalledWith(trades, expect.any(Array));
	expect(download).toHaveBeenCalledWith('trades.csv', 'safe csv', 'text/csv');
});
