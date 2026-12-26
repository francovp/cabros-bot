'use strict';

const control = require('../../src/admin/admin-control-center');

describe('control center safety projections', () => {
	test('never describes a blocked or unavailable snapshot as open', () => {
		expect(control.pauseState({ effectiveState: 'open', blocked: true, unavailableReason: 'read_timeout' })).toEqual({ state: 'unavailable', reason: 'read_timeout' });
		expect(control.pauseState({ effectiveState: 'open', unavailable: true })).toEqual({ state: 'unavailable', reason: null });
		expect(control.pauseState({ effectiveState: 'open', blocked: false })).toEqual({ state: 'open', reason: null });
		expect(control.pauseState({})).toEqual({ state: 'unavailable', reason: null });
	});

	test('risk meters handle missing limits and threshold boundaries', () => {
		expect(control.riskMeter(8, 10)).toEqual({ percent: 80, tone: 'warning' });
		expect(control.riskMeter(11, 10)).toEqual({ percent: 100, tone: 'tripped' });
		expect(control.riskMeter(null, 10)).toEqual({ percent: null, tone: 'unknown' });
		expect(control.riskMeter(0, 0)).toEqual({ percent: null, tone: 'unknown' });
	});

	test('preserves exact balance strings and rejects malformed fields', () => {
		expect(control.balances({ balances: [{ asset: 'BTC', free: '12345678901234567890.00000001', locked: '0.00000000' }, { asset: 'ETH', free: 0.1, locked: '0' }] })).toEqual([{ asset: 'BTC', free: '12345678901234567890.00000001', locked: '0.00000000' }]);
	});
});

describe('control center interactions', () => {
	test('requires operator role and explicit confirmation before mutation', async () => {
		const request = jest.fn().mockResolvedValue({ success: true });
		const confirm = jest.fn().mockReturnValue(false);
		expect(await control.mutatePause({ role: 'admin.viewer', action: 'pause', reason: 'incident', confirm, request })).toBe(false);
		expect(confirm).not.toHaveBeenCalled();
		expect(await control.mutatePause({ role: 'admin.operator', action: 'pause', reason: 'incident', confirm, request })).toBe(false);
		expect(request).not.toHaveBeenCalled();
		confirm.mockReturnValue(true);
		expect(await control.mutatePause({ role: 'admin.operator', action: 'pause', reason: 'incident', confirm, request })).toBe(true);
		expect(request).toHaveBeenCalledWith('/api/trading/binance/pause', { reason: 'incident' });
	});

	test('event subscriptions refresh control state and detach cleanly', () => {
		const listeners = new Map();
		const subscribe = jest.fn((type, callback) => {
			listeners.set(type, callback);
			return () => listeners.delete(type);
		});
		const refresh = jest.fn();
		const outcome = jest.fn();
		const detach = control.subscribeEvents(subscribe, refresh, outcome);
		listeners.get('trading-control-changed')({});
		listeners.get('trading-auto-paused')({});
		listeners.get('auto-trade-outcome')({ status: 'unknown' });
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(outcome).toHaveBeenCalledWith({ status: 'unknown' });
		detach();
		expect(listeners.size).toBe(0);
	});
});

test('classifies submitted outcomes only with known exchange evidence', () => {
	expect(control.outcomeStatus({ status: 'submitted', orderStatus: 'FILLED' })).toBe('filled');
	expect(control.outcomeStatus({ status: 'submitted', orderStatus: 'NEW' })).toBe('resting');
	expect(control.outcomeStatus({ status: 'submitted', orderStatus: 'PARTIALLY_FILLED' })).toBe('resting');
	expect(control.outcomeStatus({ status: 'submitted' })).toBe('unknown');
	expect(control.outcomeStatus({ status: 'failed' })).toBe('failed');
});

test('gate inspector keeps only known verdicts and reasons', () => {
	expect(control.gateDecision({ status: { verdict: 'would-submit', reason: 'ELIGIBLE', policyVersion: 'v1', decision: { sizingBasis: { symbol: 'BTCUSDT', side: 'BUY', notional: '12.00' }, deferredChecks: ['filters'] } } })).toMatchObject({ verdict: 'would-submit', reason: 'ELIGIBLE', policyVersion: 'v1', deferredChecks: ['filters'] });
	expect(control.gateDecision({ status: { verdict: 'approved', reason: 'unexpected' } })).toMatchObject({ verdict: 'unknown', reason: 'UNKNOWN' });
});

describe('control center view', () => {
	class Node {
		constructor(tag) {
			this.tagName = tag;
			this.children = [];
			this.listeners = {};
			this.textContent = '';
			this.value = '';
		}
		append(...nodes) { this.children.push(...nodes); }
		replaceChildren(...nodes) { this.children = nodes; }
		addEventListener(type, callback) { this.listeners[type] = callback; }
		setAttribute(name, value) { this[name] = value; }
	}
	const flatten = (node) => [node, ...node.children.flatMap(flatten)];
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const setup = (role = 'admin.viewer', options = {}) => {
		const listeners = new Set();
		const payloads = {
			'/api/trading/binance/pause': { state: { effectiveState: 'unavailable', blocked: true, unavailableReason: 'read_timeout' } },
			'/api/status': { trading: { autoTrade: { enabled: true, dryRun: true, riskGuards: { limits: { maxOpenPositions: 10 }, utilization: { openPositions: 8 } } } } },
			'/api/trading/binance/account/balances': { balances: [{ asset: 'BTC', free: '12345678901234567890.00000001', locked: '0.00000000' }] },
			'/api/trading/auto-trade/decisions': { decisions: [{ signalId: 'sig-1', verdict: 'blocked', reason: 'PAUSED', state: 'blocked', symbol: 'BTCUSDT', side: 'BUY' }] },
			'/api/trading/futures-sandbox/status': { enabled: true, ready: false, status: 'blocked' },
		};
		const request = jest.fn(async ({ path }) => payloads[path]);
		const deps = { document: { createElement: (tag) => new Node(tag) }, role, request, confirm: jest.fn(() => true),
			onSseEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }, onDetach: jest.fn(), locale: options.locale || 'en', getBackendParam: () => options.backend || '',
			contract: { paths: Object.fromEntries(Object.keys(payloads).filter((key) => !options.withoutOptional || !key.includes('decisions') && !key.includes('futures-sandbox')).map((key) => [key, { get: {} }])) } };
		const view = control.createView(deps);
		return { view, deps, listeners, request };
	};
	test('renders fail-closed status and exact balances without viewer mutation controls', async () => {
		const { view } = setup();
		await settle();
		const nodes = flatten(view);
		const content = nodes.map((node) => node.textContent).join(' ');
		expect(content).toContain('read_timeout');
		expect(content).toContain('12345678901234567890.00000001');
		expect(content).toContain('80%');
		expect(content).toContain('Auto-trade enabled (ENABLE_AUTO_TRADE): Yes');
		expect(content).toContain('Policy gate configuration: Unknown');
		expect(nodes.some((node) => node.role === 'status' && node['aria-live'] === 'polite')).toBe(true);
		expect(nodes.filter((node) => node.tagName === 'button').map((node) => node.textContent)).not.toContain('Resume');
	});
	test('operator mutation requires confirmation and uses the mocked transport only', async () => {
		const { view, deps, request } = setup('admin.operator');
		await settle();
		let nodes = flatten(view);
		const button = nodes.find((node) => node.tagName === 'button' && node.textContent === 'Pause');
		deps.confirm.mockReturnValue(false);
		await button.listeners.click();
		expect(request.mock.calls.some(([args]) => args.definition.method === 'POST')).toBe(false);
		deps.confirm.mockReturnValue(true);
		nodes = flatten(view);
		nodes.find((node) => node.placeholder === 'Reason').value = 'incident';
		await button.listeners.click();
		expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/api/trading/binance/pause', body: { reason: 'incident' }, definition: expect.objectContaining({ requiredRole: 'admin.operator' }) }));
	});
	test('shows Spanish labels and skips optional paths missing from the contract', async () => {
		const { view, request } = setup('admin.viewer', { locale: 'es', withoutOptional: true });
		await settle();
		expect(flatten(view).map((node) => node.textContent).join(' ')).toContain('Sandbox de futuros (solo lectura)');
		expect(request.mock.calls.some(([args]) => args.path === '/api/trading/futures-sandbox/status')).toBe(false);
		expect(request.mock.calls.some(([args]) => args.path === '/api/trading/auto-trade/decisions')).toBe(false);
	});
	test('inspector rejects invalid IDs and renders the sanitized gate decision', async () => {
		const { view, request } = setup();
		await settle();
		request.mockImplementation(async ({ path }) => path.includes('/status/') ? { status: { verdict: 'blocked', reason: 'PAUSED', policyVersion: 'v1', decision: { deferredChecks: ['pause'], sizingBasis: { symbol: 'BTCUSDT' } } } } : undefined);
		const nodes = flatten(view);
		const signal = nodes.find((node) => node['aria-label'] === 'Signal ID inspector');
		const button = nodes.find((node) => node.textContent === 'Inspect');
		signal.value = '../unsafe';
		await button.listeners.click();
		expect(request.mock.calls.some(([args]) => args.path.includes('/status/'))).toBe(false);
		signal.value = 'signal-1';
		await button.listeners.click();
		expect(flatten(view).map((node) => node.textContent).join(' ')).toContain('PAUSED');
	});
	test('ignores an older response after a newer inspection or invalid input', async () => {
		const { view, request } = setup();
		await settle();
		const pending = {};
		request.mockImplementation(({ path }) => new Promise((resolve) => { pending[path] = resolve; }));
		const nodes = flatten(view);
		const signal = nodes.find((node) => node['aria-label'] === 'Signal ID inspector');
		const button = nodes.find((node) => node.textContent === 'Inspect');
		signal.value = 'first';
		const first = button.listeners.click();
		signal.value = 'second';
		const second = button.listeners.click();
		pending['/api/trading/auto-trade/status/second']({ status: { verdict: 'blocked', reason: 'PAUSED' } });
		await second;
		pending['/api/trading/auto-trade/status/first']({ status: { verdict: 'would-submit', reason: 'ELIGIBLE' } });
		await first;
		let content = flatten(view).map((node) => node.textContent).join(' ');
		expect(content).toContain('PAUSED');
		expect(content).not.toContain('ELIGIBLE');
		signal.value = 'third';
		const third = button.listeners.click();
		signal.value = '../invalid';
		await button.listeners.click();
		pending['/api/trading/auto-trade/status/third']({ status: { verdict: 'would-submit', reason: 'ELIGIBLE' } });
		await third;
		content = flatten(view).map((node) => node.textContent).join(' ');
		expect(content).toContain('Invalid signal ID');
		expect(content).not.toContain('ELIGIBLE');
	});
	test('preserves the selected backend in reconciliation links', async () => {
		const { view, listeners } = setup('admin.viewer', { backend: 'https://cabros-bot-production.up.railway.app' });
		await settle();
		[...listeners][0]('auto-trade-outcome', { status: 'unknown', reservationId: 'res-1' });
		const link = flatten(view).find((node) => node.tagName === 'a' && node.textContent === 'Open reconciliation queue');
		const params = new URLSearchParams(link.href.split('?')[1]);
		expect(params.get('backend')).toBe('https://cabros-bot-production.up.railway.app');
		expect(params.get('reservationId')).toBe('res-1');
	});
	test('renders access denial on balance refresh', async () => {
		const { view, request } = setup();
		await settle();
		request.mockImplementation(async ({ captureResponseStatus }) => {
			captureResponseStatus(403);
			return undefined;
		});
		const button = flatten(view).filter((node) => node.textContent === 'Refresh')[1];
		await button.listeners.click();
		expect(flatten(view).map((node) => node.textContent).join(' ')).toContain('Access denied (403)');
	});
	test('renders a decision table and links unknown events to read-only reconciliation', async () => {
		const { view, listeners, request } = setup();
		await settle();
		expect(flatten(view).some((node) => node.tagName === 'table')).toBe(true);
		const initialStatusCalls = request.mock.calls.filter(([args]) => args.path === '/api/status').length;
		[...listeners][0]('auto-trade-outcome', { status: 'unknown', reservationId: 'res-1', symbol: 'BTCUSDT' });
		await settle();
		expect(request.mock.calls.filter(([args]) => args.path === '/api/status')).toHaveLength(initialStatusCalls + 1);
		const link = flatten(view).find((node) => node.tagName === 'a' && node.href === '#control-reconciliation');
		expect(link).toBeDefined();
		expect(flatten(view).some((node) => node.tagName === 'a' && node.href === '?view=orders&tab=reconciliation&reservationId=res-1')).toBe(true);
		link.listeners.click({ preventDefault: jest.fn() });
		expect(request.mock.calls.some(([args]) => args.path.includes('/reconciliation/'))).toBe(false);
		request.mockImplementation(async ({ path }) => path.endsWith('/res-1') ? { reservation: { status: 'ambiguous', signalContext: { symbol: 'BTCUSDT', side: 'BUY' } } } : undefined);
		const button = flatten(view).find((node) => node.textContent === 'Load reconciliation');
		await button.listeners.click();
		expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/api/trading/binance/reconciliation/res-1', definition: expect.objectContaining({ method: 'GET' }) }));
		expect(flatten(view).map((node) => node.textContent).join(' ')).toContain('Symbol: BTCUSDT');
	});
	test('refreshes on control events and detaches the listener', async () => {
		const { deps, listeners, request } = setup();
		await settle();
		const before = request.mock.calls.length;
		const beforeDecisions = request.mock.calls.filter(([args]) => args.path === '/api/trading/auto-trade/decisions').length;
		[...listeners][0]('trading-control-changed', {});
		await settle();
		expect(request.mock.calls.length).toBeGreaterThan(before);
		expect(request.mock.calls.filter(([args]) => args.path === '/api/trading/auto-trade/decisions')).toHaveLength(beforeDecisions + 1);
		deps.onDetach.mock.calls[0][0]();
		expect(listeners.size).toBe(0);
	});
	test('refreshes recent decisions explicitly without an auto-trade outcome event', async () => {
		const { view, request } = setup();
		await settle();
		request.mockImplementation(async ({ path }) => path === '/api/trading/auto-trade/decisions'
			? { decisions: [{ signalId: 'sig-2', verdict: 'blocked', reason: 'SYMBOL_NOT_ALLOWED', state: 'blocked', symbol: 'ETHUSDT', side: 'BUY' }] }
			: undefined);
		const button = flatten(view).find((node) => node.tagName === 'button' && node.textContent === 'Refresh decisions');
		expect(button).toBeDefined();
		await button.listeners.click();
		const content = flatten(view).map((node) => node.textContent).join(' ');
		expect(content).toContain('sig-2');
		expect(content).toContain('SYMBOL_NOT_ALLOWED');
	});
});
