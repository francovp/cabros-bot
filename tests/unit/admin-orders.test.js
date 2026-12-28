'use strict';

const adminOrders = require('../../src/admin/admin-orders');
const i18n = require('../../src/admin/i18n');

class FakeElement {
	constructor(tag, attrs = {}) {
		this.tagName = String(tag).toUpperCase();
		this.attributes = {};
		this.children = [];
		this.listeners = {};
		this.className = '';
		this.textContent = '';
		this.value = '';
		this.disabled = false;
		this.title = '';
		this.type = '';
		this.id = '';
		this.focusCount = 0;
		this.parentNode = null;
		Object.entries(attrs || {}).forEach(([key, value]) => {
			if (key === 'text') {
				this.textContent = String(value);
			} else if (key === 'className') {
				this.className = String(value);
			} else if (key === 'value') {
				this.value = String(value);
			} else if (key === 'disabled') {
				this.disabled = Boolean(value);
			} else if (key === 'title') {
				this.title = String(value);
			} else if (key === 'type') {
				this.type = String(value);
			} else if (key === 'id') {
				this.id = String(value);
			} else {
				this.attributes[key] = String(value);
			}
		});
	}

	focus() {
		this.focusCount += 1;
		if (FakeElement.activeFocusSink) {
			FakeElement.activeFocusSink(this);
		}
	}

	contains(target) {
		if (!target) return false;
		if (this === target) return true;
		return this.children.some((child) => (
			child && typeof child.contains === 'function' ? child.contains(target) : false
		));
	}

	append(...nodes) {
		nodes.forEach((node) => {
			if (node !== null && node !== undefined) {
				if (node && typeof node === 'object') node.parentNode = this;
				this.children.push(node);
			}
		});
	}

	replaceChildren(...nodes) {
		this.children.forEach((child) => {
			if (child && typeof child === 'object') child.parentNode = null;
		});
		this.children = [];
		if (nodes.length === 0) this.textContent = '';
		this.append(...nodes);
	}

	setAttribute(name, value) {
		const str = String(value);
		this.attributes[name] = str;
		if (name === 'id') {
			this.id = str;
		}
	}

	getAttribute(name) {
		return this.attributes[name];
	}

	addEventListener(type, handler) {
		if (!this.listeners[type]) this.listeners[type] = [];
		this.listeners[type].push(handler);
	}

	async emit(type, event = {}) {
		const handlers = this.listeners[type] || [];
		const evt = { preventDefault: () => {}, ...event };
		for (const handler of handlers) {
			await handler(evt);
		}
	}
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const findAll = (node, predicate, out = []) => {
	if (!node || typeof node !== 'object') return out;
	if (predicate(node)) out.push(node);
	if (Array.isArray(node.children)) {
		node.children.forEach((child) => findAll(child, predicate, out));
	}
	return out;
};

const findOne = (node, predicate) => findAll(node, predicate)[0] || null;

const getAllText = (node) => {
	if (!node) return '';
	if (typeof node === 'string') return node;
	const parts = [];
	if (node.textContent) parts.push(node.textContent);
	if (Array.isArray(node.children)) {
		node.children.forEach((child) => {
			const txt = getAllText(child);
			if (txt) parts.push(txt);
		});
	}
	return parts.join(' ');
};

const createMockDeps = ({
	isOperator = false,
	responses = {},
	initialTab,
	readConsoleParams,
	onDetach,
	initialSseState,
	includeTransportApi = false,
} = {}) => {
	const requests = [];
	const sseHandlers = new Set();
	const sseStateHandlers = new Set();
	let unsubscribeCalls = 0;
	let unsubscribeStateCalls = 0;
	let currentSseState = initialSseState
		? { ...initialSseState }
		: { state: 'disconnected', label: 'Offline', reconnected: false, connectionSeq: 0 };

	// Mirror src/admin/admin.js element(): only className, text, and nested attributes are applied.
	const element = (tag, options = {}) => {
		const node = new FakeElement(tag);
		if (options.className) node.className = String(options.className);
		if (options.text !== undefined) node.textContent = String(options.text);
		if (options.attributes) {
			Object.entries(options.attributes).forEach(([name, value]) => node.setAttribute(name, value));
		}
		return node;
	};
	const addField = (parent, label, name, attrs = {}) => {
		const wrapper = element('label', { className: 'field' });
		wrapper.append(element('span', { text: label }));
		const input = new FakeElement(attrs.tag || 'input', { ...attrs, name });
		wrapper.append(input);
		parent.append(wrapper);
		return input;
	};
	const showError = (target, msg) => {
		if (target) {
			target.className = 'response-block status-danger';
			target.textContent = String(msg);
		}
	};
	const sendRequest = async (req) => {
		requests.push(req);
		if (!req.button) throw new TypeError('sendRequest requires button');
		if (!req.output) throw new TypeError('sendRequest requires output');
		const method = (req.definition && req.definition.method) || 'GET';
		const key = `${method} ${req.path}`;
		const handler = responses[key] || responses[req.path];
		if (typeof handler === 'function') return handler(req);
		if (handler !== undefined) return handler;
		return { success: true };
	};
	const onSseEvent = (handler) => {
		sseHandlers.add(handler);
		return () => {
			unsubscribeCalls += 1;
			sseHandlers.delete(handler);
		};
	};
	const emitSse = (type, payload) => {
		sseHandlers.forEach((fn) => fn(type, payload));
	};
	const onSseState = (handler) => {
		sseStateHandlers.add(handler);
		return () => {
			unsubscribeStateCalls += 1;
			sseStateHandlers.delete(handler);
		};
	};
	const getSseState = () => ({ ...currentSseState });
	const emitSseState = (next) => {
		const prev = currentSseState.state;
		const nextState = {
			...currentSseState,
			...next,
		};
		if (nextState.state === 'connected' && prev !== 'connected' && next.reconnected === undefined) {
			nextState.connectionSeq = (currentSseState.connectionSeq || 0) + 1;
		}
		currentSseState = nextState;
		sseStateHandlers.forEach((fn) => fn({ ...currentSseState }));
	};

	const deps = {
		element,
		addField,
		sendRequest,
		showError,
		asObject: (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}),
		createCopyButton: () => element('button', { text: 'Copy' }),
		createTimestamp: (val) => element('time', { text: String(val) }),
		createEmptyState: (text) => element('p', { className: 'empty-state', text }),
		canPerformMutation: () => isOperator,
		onSseEvent,
		initialTab,
		readConsoleParams,
		onDetach,
		t: (key, opts) => i18n.t(key, { ...opts, lang: 'en' }),
	};

	if (includeTransportApi || initialSseState) {
		deps.onSseState = onSseState;
		deps.getSseState = getSseState;
	}

	return {
		deps,
		requests,
		emitSse,
		emitSseState,
		getUnsubscribeCount: () => unsubscribeCalls,
		getUnsubscribeStateCount: () => unsubscribeStateCalls,
		getActiveSseCount: () => sseHandlers.size,
		getActiveSseStateCount: () => sseStateHandlers.size,
	};
};

describe('admin-orders Orders & Execution Desk (#1688)', () => {
	describe('pure helpers & payload validation', () => {
		it('computes fill progress safely', () => {
			expect(adminOrders.computeFillProgress({ origQty: '2.0', executedQty: '0.5' })).toEqual({
				executed: '0.5',
				orig: '2.0',
				pct: 25,
			});
			expect(adminOrders.computeFillProgress({ origQty: '0', executedQty: '0' }).pct).toBe(0);
		});

		it('computes implied R:R for BUY and SELL brackets', () => {
			expect(adminOrders.computeImpliedRiskReward({
				side: 'BUY',
				price: '100',
				stopPrice: '95',
				takeProfitPrice: '115',
			})).toBe('3.00');
			expect(adminOrders.computeImpliedRiskReward({
				side: 'SELL',
				price: '100',
				stopPrice: '105',
				takeProfitPrice: '90',
			})).toBe('2.00');
			expect(adminOrders.computeImpliedRiskReward({ side: 'BUY', price: '100', stopPrice: '100', takeProfitPrice: '110' })).toBeNull();
		});

		it('formats entry TTL countdown and expired state', () => {
			const now = Date.parse('2026-12-26T12:00:00Z');
			expect(adminOrders.formatEntryTtl('2026-12-26T11:59:00Z', now)).toBe('EXPIRED');
			expect(adminOrders.formatEntryTtl('2026-12-26T12:00:45Z', now)).toBe('45s');
			expect(adminOrders.formatEntryTtl('2026-12-26T12:05:30Z', now)).toBe('5m 30s');
			expect(adminOrders.formatEntryTtl('2026-12-26T14:10:00Z', now)).toBe('2h 10m');
		});

		it('validates cancel payload strictly per OpenAPI oneOf', () => {
			expect(adminOrders.buildCancelPayload({ symbol: 'btcusdt', orderId: '42' })).toEqual({
				ok: true,
				payload: { symbol: 'BTCUSDT', orderId: 42 },
			});
			expect(adminOrders.buildCancelPayload({ symbol: 'BTCUSDT', origClientOrderId: 'cid-1' })).toEqual({
				ok: true,
				payload: { symbol: 'BTCUSDT', origClientOrderId: 'cid-1' },
			});
			expect(adminOrders.buildCancelPayload({ symbol: 'BTCUSDT' }).ok).toBe(false);
			expect(adminOrders.buildCancelPayload({ symbol: 'BTCUSDT', orderId: '1', origClientOrderId: 'cid-1' }).ok).toBe(false);
			expect(adminOrders.buildCancelPayload({ symbol: 'BTCUSDT', orderId: '-5' }).ok).toBe(false);
		});

		it('validates reconciliation resolve payload strictly', () => {
			expect(adminOrders.buildResolvePayload({ resolvedAs: 'placed', orderId: '777', notes: 'ok' })).toEqual({
				ok: true,
				payload: { resolvedAs: 'placed', orderId: 777, notes: 'ok' },
			});
			expect(adminOrders.buildResolvePayload({ resolvedAs: 'not_placed', notes: 'absent' })).toEqual({
				ok: true,
				payload: { resolvedAs: 'not_placed', notes: 'absent' },
			});
			expect(adminOrders.buildResolvePayload({ resolvedAs: 'invalid' }).ok).toBe(false);
			expect(adminOrders.buildResolvePayload({ resolvedAs: 'placed', orderId: 'abc' }).ok).toBe(false);
		});

		it('extracts only the working entry LIMIT leg from bracket orderReports', () => {
			expect(adminOrders.extractCancelTargetFromBracket({
				symbol: 'BTCUSDT',
				request: { side: 'BUY' },
				orderList: {
					orderReports: [
						{ orderId: 101, side: 'BUY', type: 'LIMIT', status: 'NEW' },
						{ orderId: 102, side: 'SELL', type: 'LIMIT_MAKER', status: 'NEW' },
					],
				},
			})).toEqual({ symbol: 'BTCUSDT', orderId: 101, label: 'orderId #101' });

			// Entry filled, protective SELL exit working -> MUST NOT cancel exit leg!
			expect(adminOrders.extractCancelTargetFromBracket({
				symbol: 'BTCUSDT',
				request: { side: 'BUY' },
				orderList: {
					orderReports: [
						{ orderId: 101, side: 'BUY', type: 'LIMIT', status: 'FILLED' },
						{ orderId: 102, side: 'SELL', type: 'LIMIT_MAKER', status: 'NEW' },
					],
				},
			})).toBeNull();
		});

		it('redacts sensitive fields in sanitized payloads', () => {
			const clean = adminOrders.sanitizePayload({
				symbol: 'BTCUSDT',
				apiKey: 'secret-value',
				nested: { signature: 'sig-123', ok: true },
			});
			expect(clean.symbol).toBe('BTCUSDT');
			expect(clean.apiKey).toBe('[REDACTED]');
			expect(clean.nested.signature).toBe('[REDACTED]');
			expect(clean.nested.ok).toBe(true);
		});
	});

	describe('tabs, RBAC, observation, cancellation, reconciliation, preview, and SSE', () => {
		it('renders all 5 tabs and respects readConsoleParams initial tab', async () => {
			const { deps, requests } = createMockDeps({
				isOperator: false,
				readConsoleParams: () => new URLSearchParams('?view=orders&tab=brackets'),
				responses: {
					'GET /api/trading/binance/brackets': {
						success: true,
						environment: 'testnet',
						brackets: [],
						count: 0,
						pagination: { nextCursor: null },
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const tabs = findAll(view, (n) => n.attributes.role === 'tab');
			expect(tabs.map((t) => t.attributes['data-tab'])).toEqual(['open', 'brackets', 'history', 'reconciliation', 'ticket']);
			expect(view.getActiveTab()).toBe('brackets');
			expect(requests[0].path).toBe('/api/trading/binance/brackets');
		});

		it('hides Cancel Order for admin.viewer and executes confirmed DELETE for admin.operator', async () => {
			const openOrder = {
				symbol: 'BTCUSDT',
				orderId: 555,
				side: 'BUY',
				type: 'LIMIT',
				status: 'PARTIALLY_FILLED',
				origQty: '1.0',
				executedQty: '0.25',
				price: '60000',
			};
			const viewerEnv = createMockDeps({
				isOperator: false,
				responses: {
					'GET /api/trading/binance/orders/open': {
						success: true,
						environment: 'testnet',
						orders: [openOrder],
						count: 1,
						symbolsQueried: ['BTCUSDT'],
						errors: [{ symbol: 'ETHUSDT', code: 'BINANCE_QUERY_FAILED', error: 'timeout' }],
					},
				},
			});
			const viewerView = adminOrders.createOrdersView(viewerEnv.deps);
			await flush();
			expect(getAllText(viewerView)).toContain('Partial query errors (1 symbol(s))');
			expect(getAllText(viewerView)).toContain('Filled 0.25 / 1.0 (25%)');
			expect(findOne(viewerView, (n) => n.tagName === 'BUTTON' && n.textContent === 'Cancel Order')).toBeNull();

			const opEnv = createMockDeps({
				isOperator: true,
				responses: {
					'GET /api/trading/binance/orders/open': {
						success: true,
						environment: 'testnet',
						orders: [openOrder],
						count: 1,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					},
					'DELETE /api/trading/binance/orders': { success: true, cancelled: true },
				},
			});
			const opView = adminOrders.createOrdersView(opEnv.deps);
			await flush();

			const cancelBtn = findOne(opView, (n) => n.tagName === 'BUTTON' && n.textContent === 'Cancel Order');
			expect(cancelBtn).not.toBeNull();
			await cancelBtn.emit('click');
			const confirmBtn = findOne(opView, (n) => n.tagName === 'BUTTON' && n.textContent === 'Confirm Cancel');
			expect(confirmBtn).not.toBeNull();
			await confirmBtn.emit('click');
			await flush();

			const deleteReq = opEnv.requests.find((r) => r.definition && r.definition.method === 'DELETE');
			expect(deleteReq).toBeDefined();
			expect(deleteReq.body).toEqual({ symbol: 'BTCUSDT', orderId: 555 });
		});

		it('passes mode=observation on brackets and labels 404 ORDER_LIST_NOT_FOUND as non-authoritative', async () => {
			const { deps, requests } = createMockDeps({
				isOperator: false,
				initialTab: 'brackets',
				responses: {
					'GET /api/trading/binance/brackets': {
						success: true,
						environment: 'demo',
						count: 1,
						brackets: [{
							id: 'b-1',
							environment: 'demo',
							symbol: 'BTCUSDT',
							orderListId: 9001,
							status: 'EXECUTING',
							pendingFillReconcile: true,
							request: {
								side: 'BUY',
								price: '60000',
								stopPrice: '58000',
								stopLimitPrice: '57900',
								takeProfitPrice: '66000',
								quantity: '0.01',
								entryExpiresAt: '2099-01-01T00:00:00Z',
							},
							orderList: { orderReports: [] },
						}],
						pagination: {},
					},
					'GET /api/trading/binance/orders': {
						success: false,
						status: 404,
						code: 'ORDER_LIST_NOT_FOUND',
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();
			const text = getAllText(view);
			expect(text).toContain('Pending fill reconcile');
			expect(text).toContain('3.00R');

			const obsBtn = findOne(view, (n) => n.tagName === 'BUTTON' && n.textContent === 'Inspect (observation)');
			await obsBtn.emit('click');
			await flush();

			const obsReq = requests.find((r) => r.path === '/api/trading/binance/orders');
			expect(obsReq.query).toEqual({ symbol: 'BTCUSDT', mode: 'observation', orderListId: '9001' });
			expect(getAllText(view)).toContain('reconciled: false · persisted: false');
			expect(getAllText(view)).toContain('404 ORDER_LIST_NOT_FOUND');
		});

		it('paginates active brackets and disables actions on environment mismatch', async () => {
			const { deps, requests } = createMockDeps({
				isOperator: true,
				initialTab: 'brackets',
				responses: {
					'GET /api/trading/binance/brackets': (req) => ({
						success: true,
						environment: 'live',
						count: 1,
						brackets: [{
							id: req.query.cursor ? 'b-2' : 'b-1',
							environment: req.query.cursor ? 'live' : 'testnet',
							symbol: 'BTCUSDT',
							orderListId: req.query.cursor ? 9002 : 9001,
							status: 'EXECUTING',
							pendingFillReconcile: false,
							request: { side: 'BUY', price: '60000', stopPrice: '58000', takeProfitPrice: '66000', quantity: '0.01' },
							orderList: { orderReports: [{ orderId: 501, side: 'BUY', type: 'LIMIT', status: 'NEW' }] },
						}],
						pagination: req.query.cursor ? { nextCursor: null, hasMore: false } : { nextCursor: 'cur-b2', hasMore: true },
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const observeBtns = findAll(view, (n) => n.tagName === 'BUTTON' && n.textContent === 'Inspect (observation)');
			const cancelBtns = findAll(view, (n) => n.tagName === 'BUTTON' && n.textContent === 'Cancel Bracket Entry');
			expect(observeBtns[0].disabled).toBe(true);
			expect(cancelBtns[0].disabled).toBe(true);

			const bracketsPanel = findOne(view, (n) => n.attributes['data-tab-panel'] === 'brackets');
			const loadMore = findOne(bracketsPanel, (n) => n.tagName === 'BUTTON' && n.textContent === 'Load older entries');
			expect(loadMore.disabled).toBe(false);
			await loadMore.emit('click');
			await flush();

			const secondReq = requests.filter((r) => r.path === '/api/trading/binance/brackets')[1];
			expect(secondReq.query.cursor).toBe('cur-b2');
			expect(loadMore.disabled).toBe(true);
		});

		it('loads allowedSymbols from /api/status and paginates audit trail with sanitized payloads', async () => {
			const { deps, requests } = createMockDeps({
				isOperator: false,
				initialTab: 'history',
				responses: {
					'GET /api/status': {
						dependencies: { binanceTrading: { allowedSymbols: ['BTCUSDT', 'ETHUSDT'] } },
					},
					'GET /api/trading/binance/orders/audit': (req) => ({
						success: true,
						records: [{
							symbol: 'BTCUSDT',
							status: 'FILLED',
							environment: 'testnet',
							apiSecret: 'should-redact',
							cursor: req.query.before ? 'page2' : 'page1',
						}],
						audit: [{
							symbol: 'BTCUSDT',
							status: 'FILLED',
							environment: 'testnet',
							apiSecret: 'should-redact',
							cursor: req.query.before ? 'page2' : 'page1',
						}],
						pagination: { nextBefore: req.query.before ? null : 'cur-2' },
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();
			await flush();

			const options = findAll(view, (n) => n.tagName === 'OPTION').map((o) => o.value);
			expect(options).toContain('BTCUSDT');
			expect(options).toContain('ETHUSDT');
			expect(getAllText(view)).not.toContain('should-redact');
			expect(getAllText(view)).toContain('[REDACTED]');

			const historyPanel = findOne(view, (n) => n.attributes['data-tab-panel'] === 'history');
			const loadMore = findOne(historyPanel, (n) => n.tagName === 'BUTTON' && n.textContent === 'Load older entries');
			expect(loadMore.disabled).toBe(false);
			await loadMore.emit('click');
			await flush();
			const secondAuditReq = requests.filter((r) => r.path === '/api/trading/binance/orders/audit')[1];
			expect(secondAuditReq.query.before).toBe('cur-2');
		});

		it('prefills an outcome reservation and inspects it only after a user action', async () => {
			const { deps, requests } = createMockDeps({ readConsoleParams: () => new URLSearchParams('?view=orders&tab=reconciliation&reservationId=res-abc'), responses: {
				'GET /api/trading/binance/reconciliation': { success: true, reservations: [] },
				'GET /api/trading/binance/reconciliation/res-abc': { success: true, reservation: { id: 'res-abc' } },
			} });
			const view = adminOrders.createOrdersView(deps);
			await flush();
			const input = findOne(view, (node) => node.attributes.name === 'reconcile-reservation-id');
			expect(input.value).toBe('res-abc');
			expect(requests.some((req) => req.path === '/api/trading/binance/reconciliation/res-abc')).toBe(false);
			const inspect = findOne(view, (node) => node.tagName === 'BUTTON' && node.textContent === 'Inspect reservation');
			await inspect.emit('click');
			expect(requests.some((req) => req.path === '/api/trading/binance/reconciliation/res-abc' && req.definition.method === 'GET')).toBe(true);
			expect(requests.some((req) => req.definition.method !== 'GET')).toBe(false);
			input.value = '..';
			await inspect.emit('click');
			expect(requests.some((req) => req.path.endsWith('/..'))).toBe(false);
		});

		it('enforces RBAC and confirmation on Reconciliation Queue resolution', async () => {
			const reservation = {
				id: 'res-abc',
				status: 'unknown',
				ambiguous: true,
				ambiguousReason: 'TIMEOUT',
				signalContext: { symbol: 'BTCUSDT' },
				lastAttempt: { symbol: 'BTCUSDT', clientOrderId: 'cid-99' },
			};
			const { deps, requests } = createMockDeps({
				isOperator: true,
				initialTab: 'reconciliation',
				responses: {
					'GET /api/trading/binance/reconciliation': {
						success: true,
						reservations: [reservation],
						count: 1,
						ambiguousCount: 1,
					},
					'GET /api/trading/binance/reconciliation/res-abc': {
						success: true,
						reservation,
					},
					'POST /api/trading/binance/reconciliation/res-abc': {
						success: true,
						action: 'resolved',
						resolvedAs: 'placed',
						reservation,
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const inspectBtn = findOne(view, (n) => n.tagName === 'BUTTON' && n.textContent === 'Inspect');
			await inspectBtn.emit('click');
			await flush();

			const resolveForm = findOne(view, (n) => n.tagName === 'FORM' && n.className === 'ticket-form');
			const orderIdInput = findOne(resolveForm, (n) => n.attributes.name === 'resolve-order-id');
			orderIdInput.value = '888';
			await resolveForm.emit('submit');

			const confirmBtn = findOne(view, (n) => n.tagName === 'BUTTON' && n.textContent === 'Confirm Resolution');
			expect(confirmBtn).not.toBeNull();
			await confirmBtn.emit('click');
			await flush();

			const resolveReq = requests.find((r) => r.definition && r.definition.method === 'POST');
			expect(resolveReq.path).toBe('/api/trading/binance/reconciliation/res-abc');
			expect(resolveReq.body).toEqual({ resolvedAs: 'placed', orderId: 888 });
		});

		it('supports operator-entered observation identifier when reservation lacks clientOrderId', async () => {
			const reservation = {
				id: 'res-no-cid',
				status: 'unknown',
				ambiguous: true,
				ambiguousReason: 'TIMEOUT',
				signalContext: { symbol: 'BTCUSDT' },
				lastAttempt: { symbol: 'BTCUSDT', clientOrderId: null },
			};
			const { deps, requests } = createMockDeps({
				isOperator: false,
				initialTab: 'reconciliation',
				responses: {
					'GET /api/trading/binance/reconciliation': { success: true, reservations: [reservation], count: 1, ambiguousCount: 1 },
					'GET /api/trading/binance/reconciliation/res-no-cid': { success: true, reservation },
					'GET /api/trading/binance/orders': { success: true, mode: 'observation', reconciled: false, persisted: false, order: { orderId: 77 } },
				},
			});
			const view = adminOrders.createOrdersView(deps);
			await flush();
			await findOne(view, (n) => n.tagName === 'BUTTON' && n.textContent === 'Inspect').emit('click');
			await flush();

			const obsOrderIdInput = findOne(view, (n) => n.attributes.name === 'obs-order-id');
			obsOrderIdInput.value = '77';
			const obsBtn = findOne(view, (n) => n.tagName === 'BUTTON' && n.textContent === 'Inspect (observation)');
			await obsBtn.emit('click');
			await flush();

			const obsReq = requests.find((r) => r.path === '/api/trading/binance/orders');
			expect(obsReq.query).toEqual({ symbol: 'BTCUSDT', mode: 'observation', orderId: '77' });
			expect(getAllText(view)).toContain('reconciled: false · persisted: false');
		});

		it('previews slippage & cost in Order and Bracket Ticket without submitting an order', async () => {
			const { deps, requests } = createMockDeps({
				isOperator: false,
				initialTab: 'ticket',
				responses: {
					'POST /api/trading/binance/orders/preview': {
						success: true,
						preview: true,
						environment: 'testnet',
						adjustedQuantity: '0.01',
						effectivePriceEstimate: '60000.00',
						priceSource: 'limitPrice',
						feeEstimate: { takerFeeBps: 10, makerFeeBps: 10, appliedFeeBps: 10, estimatedFeeQuote: '0.60', label: 'taker' },
						slippage: { slippageBudgetBps: 25, wouldExceedBudget: null },
						flags: { lotSizeOk: true, priceFilterOk: true, minNotionalOk: true, maxNotionalOk: true },
						expiresAt: '2026-12-26T12:00:05Z',
						previewFingerprint: 'fp-1234',
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			const bracketForm = findAll(view, (n) => n.tagName === 'FORM' && n.className.includes('trade-ticket'))[0];
			const symInput = findOne(bracketForm, (n) => n.attributes.name === 'bracket-symbol');
			const qtyInput = findOne(bracketForm, (n) => n.attributes.name === 'bracket-quantity');
			const priceInput = findOne(bracketForm, (n) => n.attributes.name === 'bracket-entry-price');
			symInput.value = 'BTCUSDT';
			qtyInput.value = '0.01';
			priceInput.value = '60000';

			const previewBtn = findOne(bracketForm, (n) => n.className === 'trade-preview-btn');
			await previewBtn.emit('click');
			await flush();

			const previewReq = requests.find((r) => r.path === '/api/trading/binance/orders/preview');
			expect(previewReq).toBeDefined();
			expect(previewReq.body.type).toBe('LIMIT');
			expect(getAllText(bracketForm)).toContain('fp-1234');
			expect(getAllText(bracketForm)).toContain('0.60');
			expect(getAllText(bracketForm)).toContain('exceeds: not evaluated');
		});

		it('refreshes on SSE events and unsubscribes on detach/destroy', async () => {
			let detachedFn = null;
			const { deps, requests, emitSse, getUnsubscribeCount, getActiveSseCount } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				onDetach: (fn) => { detachedFn = fn; },
				responses: {
					'GET /api/trading/binance/orders/open': {
						success: true,
						environment: 'testnet',
						orders: [],
						count: 0,
						symbolsQueried: [],
						errors: [],
					},
				},
			});

			adminOrders.createOrdersView(deps);
			await flush();
			expect(getActiveSseCount()).toBe(1);
			expect(requests.length).toBe(1);

			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(requests.length).toBe(2);

			expect(typeof detachedFn).toBe('function');
			detachedFn();
			expect(getUnsubscribeCount()).toBe(1);
			expect(getActiveSseCount()).toBe(0);
		});

		it('does not show live or current status solely from onSseEvent availability (#1707)', async () => {
			const { deps } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				responses: {
					'GET /api/trading/binance/orders/open': {
						success: true,
						environment: 'testnet',
						orders: [{ orderId: 1, symbol: 'BTCUSDT', side: 'BUY', status: 'NEW', origQty: '0.1', executedQty: '0' }],
						count: 1,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const syncState = view.getSyncState();
			expect(syncState.transportState).toBe('disconnected');
			expect(syncState.stale).toBe(true);
			expect(syncState.lastSnapshotAt).not.toBeNull();
			expect(syncState.lastSseEvent).toBeNull();
			const text = getAllText(view);
			expect(text).not.toContain('Live SSE sync active');
			expect(text).toContain('Snapshot stale');
			expect(text).toContain('Last GET:');
		});

		it('marks stale on disconnect and resynchronizes active view once on reconnect without an order event (#1707)', async () => {
			let currentOrders = [{ orderId: 101, symbol: 'BTCUSDT', side: 'BUY', status: 'NEW', origQty: '0.1', executedQty: '0' }];
			let detachedFn = null;
			const { deps, requests, emitSseState, getUnsubscribeStateCount, getActiveSseStateCount } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				onDetach: (fn) => { detachedFn = fn; },
				responses: {
					'GET /api/trading/binance/orders/open': () => ({
						success: true,
						environment: 'testnet',
						orders: currentOrders,
						count: currentOrders.length,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();
			expect(requests.length).toBe(1);
			expect(getAllText(view)).toContain('101');
			expect(getAllText(view)).toContain('Snapshot current');
			expect(view.getSyncState().stale).toBe(false);

			// Disconnect and update authoritative fixture during outage without emitting an order event.
			emitSseState({ state: 'connecting', label: 'Reconnecting…' });
			currentOrders = [{ orderId: 202, symbol: 'ETHUSDT', side: 'SELL', status: 'NEW', origQty: '1', executedQty: '0' }];
			expect(view.getSyncState().stale).toBe(true);
			expect(getAllText(view)).toContain('Snapshot stale');
			expect(getAllText(view)).toContain('101');

			// Reconnect: triggers one authoritative GET and updates display to 202.
			emitSseState({ state: 'connected', label: 'Live', reconnected: true });
			await flush();
			expect(requests.length).toBe(2);
			expect(getAllText(view)).toContain('202');
			expect(getAllText(view)).toContain('Snapshot current');
			expect(view.getSyncState().stale).toBe(false);
			expect(view.getSyncState().lastSseEvent).toBeNull();

			// Duplicate connected event does not trigger an extra GET.
			emitSseState({ state: 'connected', label: 'Live', reconnected: false });
			await flush();
			expect(requests.length).toBe(2);

			// Detach cleans up state subscription too.
			detachedFn();
			expect(getUnsubscribeStateCount()).toBe(1);
			expect(getActiveSseStateCount()).toBe(0);
		});

		it('retains stale data and reports error when reconnect refresh fails (#1707)', async () => {
			let shouldFail = false;
			const { deps, requests, emitSseState } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => {
						if (shouldFail) throw new Error('Exchange gateway timeout');
						return {
							success: true,
							environment: 'testnet',
							orders: [{ orderId: 303, symbol: 'SOLUSDT', side: 'BUY', status: 'NEW', origQty: '2', executedQty: '0' }],
							count: 1,
							symbolsQueried: ['SOLUSDT'],
							errors: [],
						};
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();
			expect(getAllText(view)).toContain('303');
			expect(view.getSyncState().stale).toBe(false);

			shouldFail = true;
			emitSseState({ state: 'disconnected', label: 'Offline' });
			emitSseState({ state: 'connected', label: 'Live', reconnected: true });
			await flush();

			expect(requests.length).toBe(2);
			expect(getAllText(view)).toContain('303');
			expect(getAllText(view)).toContain('refresh failed');
			expect(getAllText(view)).toContain('Exchange gateway timeout');
			expect(view.getSyncState().stale).toBe(true);
			expect(view.getSyncState().staleReason).toBe('refresh-failed');
			expect(view.getSyncState().lastRefreshError).toBe('Exchange gateway timeout');
		});

		it('coalesces reconnect and SSE event bursts into bounded reads (#1707)', async () => {
			let resolvePending = null;
			let callCount = 0;
			const { deps, requests, emitSse, emitSseState } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => {
						callCount += 1;
						if (callCount === 1) {
							return {
								success: true,
								environment: 'testnet',
								orders: [],
								count: 0,
								symbolsQueried: [],
								errors: [],
							};
						}
						return new Promise((resolve) => {
							resolvePending = () => resolve({
								success: true,
								environment: 'testnet',
								orders: [{ orderId: callCount, symbol: 'BTCUSDT', side: 'BUY', status: 'NEW', origQty: '1', executedQty: '0' }],
								count: 1,
								symbolsQueried: ['BTCUSDT'],
								errors: [],
							});
						});
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();
			expect(requests.length).toBe(1);

			// Fire reconnect + burst of events while the refresh is still in flight.
			emitSseState({ state: 'connecting', label: 'Reconnecting…' });
			emitSseState({ state: 'connected', label: 'Live', reconnected: true });
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			emitSse('trading-order-updated', { symbol: 'ETHUSDT' });
			emitSse('auto-trade-outcome', { status: 'submitted' });

			// Only 1 in-flight request should exist for the entire burst.
			expect(requests.length).toBe(2);
			expect(view.getSyncState().lastSseEvent.type).toBe('auto-trade-outcome');

			// Complete the in-flight request: triggers at most 1 trailing coalesced read.
			resolvePending();
			await flush();
			expect(requests.length).toBe(3);

			// Complete trailing read: settles cleanly with no extra reads.
			resolvePending();
			await flush();
			expect(requests.length).toBe(3);
			expect(view.getSyncState().stale).toBe(false);
		});

		it('cancels stale in-flight refresh on auth reset or detach (#1707)', async () => {
			let resolveFirst = null;
			let callCount = 0;
			const { deps, emitSseState } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => {
						callCount += 1;
						if (callCount === 1) {
							return {
								success: true,
								environment: 'testnet',
								orders: [{ orderId: 11, symbol: 'BTCUSDT', side: 'BUY', status: 'NEW', origQty: '1', executedQty: '0' }],
								count: 1,
								symbolsQueried: ['BTCUSDT'],
								errors: [],
							};
						}
						return new Promise((resolve) => {
							resolveFirst = resolve;
						});
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();
			expect(getAllText(view)).toContain('11');

			emitSseState({ state: 'disconnected', label: 'Offline' });
			emitSseState({ state: 'connected', label: 'Live', reconnected: true });

			// Auth change occurs while reconnect GET is in flight.
			view.resetForAuthChange();
			resolveFirst({
				success: true,
				environment: 'live',
				orders: [{ orderId: 999, symbol: 'BTCUSDT', side: 'BUY', status: 'NEW', origQty: '5', executedQty: '0' }],
				count: 1,
				symbolsQueried: ['BTCUSDT'],
				errors: [],
			});
			await flush();

			expect(getAllText(view)).not.toContain('999');
			expect(view.getSyncState().stale).toBe(true);
			expect(view.getSyncState().lastSnapshotAt).toBeNull();
			expect(view.getSyncState().environment).toBeNull();

			// everConnected was cleared so subsequent connecting shows "SSE connecting…".
			emitSseState({ state: 'connecting', label: 'Connecting…' });
			expect(getAllText(view)).toContain('SSE connecting…');
		});

		it('cancels in-flight requests on tab switch and hides freshness meta on non-live tabs (#1707)', async () => {
			const collectAll = (node, predicate, out = []) => {
				if (!node || typeof node !== 'object') return out;
				if (predicate(node)) out.push(node);
				if (Array.isArray(node.children)) node.children.forEach((child) => collectAll(child, predicate, out));
				return out;
			};
			let resolveFirstOpen = null;
			let openCalls = 0;
			const { deps } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => {
						openCalls += 1;
						if (openCalls === 1) {
							return new Promise((resolve) => { resolveFirstOpen = resolve; });
						}
						return {
							success: true,
							environment: 'testnet',
							orders: [{ orderId: 222, symbol: 'ETHUSDT', side: 'BUY', status: 'NEW', origQty: '1', executedQty: '0' }],
							count: 1,
							symbolsQueried: ['ETHUSDT'],
							errors: [],
						};
					},
					'GET /api/trading/positions': () => ({ success: true, positions: [] }),
					'GET /api/trading/trades': () => ({ success: true, trades: [] }),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			const badges = collectAll(view, (n) => String(n.className || '').includes('status-badge'));
			expect(badges.some((b) => String(b.textContent || '').includes('Snapshot'))).toBe(true);

			// Switch to non-live history tab while initial open request is in flight.
			view.activateTab('history');
			await flush();
			const freshnessBadge = collectAll(view, (n) => String(n.className || '').includes('status-badge'))
				.find((b) => String(b.textContent || '').includes('Snapshot'));
			expect(freshnessBadge && freshnessBadge.hidden).toBe(true);

			// Switch back to open; resolve the stale first request AFTER switching back.
			view.activateTab('open');
			resolveFirstOpen({
				success: true,
				environment: 'testnet',
				orders: [{ orderId: 111, symbol: 'BTCUSDT', side: 'BUY', status: 'NEW', origQty: '1', executedQty: '0' }],
				count: 1,
				symbolsQueried: ['BTCUSDT'],
				errors: [],
			});
			await flush();

			expect(getAllText(view)).toContain('222');
			expect(getAllText(view)).not.toContain('111');
		});

		it('treats undefined sendRequest response as stale failure and clears stale on manual toolbar refresh (#1707)', async () => {
			const collectAll = (node, predicate, out = []) => {
				if (!node || typeof node !== 'object') return out;
				if (predicate(node)) out.push(node);
				if (Array.isArray(node.children)) node.children.forEach((child) => collectAll(child, predicate, out));
				return out;
			};
			let shouldFail = true;
			const { deps } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => (shouldFail ? undefined : {
						success: true,
						environment: 'testnet',
						orders: [{ orderId: 333, symbol: 'SOLUSDT', side: 'BUY', status: 'NEW', origQty: '2', executedQty: '0' }],
						count: 1,
						symbolsQueried: ['SOLUSDT'],
						errors: [],
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();
			expect(view.getSyncState().stale).toBe(true);
			expect(view.getSyncState().staleReason).toBe('refresh-failed');

			shouldFail = false;
			const form = collectAll(view, (n) => n.tagName === 'FORM')[0];
			expect(form).toBeDefined();
			await form.emit('submit');
			await flush();

			expect(view.getSyncState().stale).toBe(false);
			expect(view.getSyncState().lastSnapshotAt).not.toBeNull();
			expect(getAllText(view)).toContain('333');
		});

		it('cancels in-flight refresh and re-enables refresh button on destroy (#1707)', async () => {
			const collectAll = (node, predicate, out = []) => {
				if (!node || typeof node !== 'object') return out;
				if (predicate(node)) out.push(node);
				if (Array.isArray(node.children)) node.children.forEach((child) => collectAll(child, predicate, out));
				return out;
			};
			let resolvePending = null;
			const { deps } = createMockDeps({
				isOperator: false,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => new Promise((resolve) => {
						resolvePending = resolve;
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			view.destroy();
			const refreshBtn = collectAll(view, (n) => n.tagName === 'BUTTON' && n.type === 'submit')[0];
			expect(refreshBtn && refreshBtn.disabled).toBe(false);

			resolvePending({
				success: true,
				environment: 'testnet',
				orders: [{ orderId: 444, symbol: 'BTCUSDT', side: 'BUY', status: 'NEW', origQty: '1', executedQty: '0' }],
				count: 1,
				symbolsQueried: ['BTCUSDT'],
				errors: [],
			});
			await flush();
			expect(getAllText(view)).not.toContain('444');
		});
	});

	describe('accessible confirmation lifecycle (#1717)', () => {
		let origDocument;
		let activeElement;

		beforeEach(() => {
			origDocument = global.document;
			activeElement = null;
			FakeElement.activeFocusSink = (el) => {
				activeElement = el;
			};
			global.document = {
				get activeElement() {
					return activeElement;
				},
			};
		});

		afterEach(() => {
			FakeElement.activeFocusSink = null;
			if (origDocument === undefined) {
				delete global.document;
			} else {
				global.document = origDocument;
			}
		});

		const baseOrder = (overrides = {}) => ({
			orderId: 555,
			clientOrderId: 'cid-555',
			symbol: 'BTCUSDT',
			side: 'BUY',
			type: 'LIMIT',
			status: 'NEW',
			price: '60000.00',
			origQty: '0.01',
			executedQty: '0',
			cummulativeQuoteQty: '0',
			timeInForce: 'GTC',
			...overrides,
		});

		const baseBracket = (overrides = {}) => ({
			orderListId: 901,
			listClientOrderId: 'list-901',
			symbol: 'BTCUSDT',
			environment: 'testnet',
			status: 'EXECUTING',
			pendingFillReconcile: false,
			request: {
				side: 'BUY',
				quantity: '0.01',
				price: '60000.00',
				takeProfitPrice: '63000.00',
				stopPrice: '58500.00',
				stopLimitPrice: '58400.00',
			},
			orderList: {
				orderReports: [
					{ orderId: 777, clientOrderId: 'entry-777', type: 'LIMIT', status: 'NEW', side: 'BUY' },
				],
			},
			...overrides,
		});

		const baseReservation = (overrides = {}) => ({
			id: 'res-101',
			status: 'ambiguous',
			ambiguousReason: 'timeout_after_submit',
			updatedAt: '2026-12-27T04:00:00Z',
			signalContext: { symbol: 'BTCUSDT', side: 'BUY' },
			...overrides,
		});

		it('retains open-order confirmation and focus on identical SSE refresh without sending DELETE', async () => {
			const order = baseOrder();
			const { deps, requests, emitSse } = createMockDeps({
				isOperator: true,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => ({
						success: true,
						environment: 'testnet',
						orders: [{ ...order }],
						count: 1,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const cancelBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			expect(cancelBtn).not.toBeNull();
			await cancelBtn.emit('click');

			const confirmBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel');
			const dismissBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss');
			expect(confirmBtn).not.toBeNull();
			expect(dismissBtn).not.toBeNull();
			// Opening confirmation focuses the safe non-destructive control, never Confirm Cancel.
			expect(activeElement).toBe(dismissBtn);

			// User navigates focus to Confirm Cancel before identical SSE refresh arrives.
			confirmBtn.focus();
			expect(activeElement).toBe(confirmBtn);

			// Enforce browser connected-focus semantics after initial render.
			const focusRoot = view;
			const origSink = FakeElement.activeFocusSink;
			FakeElement.activeFocusSink = (el) => {
				if (!focusRoot.contains(el)) return;
				activeElement = el;
			};
			activeElement = null;
			confirmBtn.focus();
			expect(activeElement).toBe(confirmBtn);

			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();

			const confirmAfter = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel');
			const cancelAfter = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			expect(confirmAfter).not.toBeNull();
			expect(activeElement).toBe(confirmAfter);
			expect(view.contains(confirmAfter)).toBe(true);
			expect(requests.map((r) => r.definition.method)).toEqual(['GET', 'GET']);

			// Dismissing after an identical refresh must clear the current host and focus the current Cancel button.
			const dismissAfter = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss');
			await dismissAfter.emit('click');
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(activeElement).toBe(cancelAfter);
			expect(view.contains(activeElement)).toBe(true);
			FakeElement.activeFocusSink = origSink;
		});

		it('sets accessible attributes and supports Escape/Dismiss focus restoration', async () => {
			const { deps } = createMockDeps({
				isOperator: true,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': {
						success: true,
						environment: 'testnet',
						orders: [baseOrder()],
						count: 1,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const cancelBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			await cancelBtn.emit('click');

			const panel = findOne(view, (el) => String(el.className || '').includes('orders-confirm-panel'));
			expect(panel).not.toBeNull();
			expect(panel.getAttribute('role')).toBe('region');
			expect(panel.getAttribute('aria-label')).toBeTruthy();
			const promptId = panel.getAttribute('aria-describedby');
			expect(promptId).toBeTruthy();
			const promptEl = findOne(panel, (el) => el.getAttribute('id') === promptId);
			expect(promptEl).not.toBeNull();
			expect(promptEl.id).toBe(promptId);

			await panel.emit('keydown', { key: 'Escape' });
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(activeElement).toBe(cancelBtn);
		});

		it('invalidates confirmation when order state changes, blocks old handler, announces reason, and focuses safe control', async () => {
			let currentOrder = baseOrder();
			const { deps, requests, emitSse } = createMockDeps({
				isOperator: true,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => ({
						success: true,
						environment: 'testnet',
						orders: [{ ...currentOrder }],
						count: 1,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const cancelBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			await cancelBtn.emit('click');
			const staleConfirmBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel');
			expect(staleConfirmBtn).not.toBeNull();

			currentOrder = baseOrder({ status: 'PARTIALLY_FILLED', executedQty: '0.005' });
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();

			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			const statusRegion = findOne(view, (el) => el.getAttribute('role') === 'status' && el.getAttribute('aria-live') === 'polite');
			expect(statusRegion).not.toBeNull();
			expect(statusRegion.getAttribute('tabindex')).toBe('-1');
			expect(statusRegion.textContent.toLowerCase()).toContain('changed');

			const newCancelBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			expect(activeElement).toBe(newCancelBtn);

			// Invoking the stale button handler must NOT send DELETE.
			await staleConfirmBtn.emit('click');
			await flush();
			expect(requests.filter((r) => r.definition.method === 'DELETE')).toHaveLength(0);
		});

		it('preserves unrelated symbol filter focus when background SSE invalidates Open Orders or Brackets confirmation', async () => {
			let currentOrder = baseOrder();
			let currentBracket = baseBracket();
			const { deps, emitSse } = createMockDeps({
				isOperator: true,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => ({
						success: true,
						environment: 'testnet',
						orders: [{ ...currentOrder }],
						count: 1,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					}),
					'GET /api/trading/binance/brackets': () => ({
						success: true,
						environment: 'testnet',
						brackets: [{ ...currentBracket }],
						pagination: { hasMore: false, nextCursor: null },
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const openPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'open');
			const openCancelBtn = findOne(openPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			await openCancelBtn.emit('click');
			const openSymbolInput = findOne(openPanel, (el) => el.tagName === 'INPUT' && el.getAttribute('name') === 'open-symbol');
			expect(openSymbolInput).not.toBeNull();
			openSymbolInput.focus();
			expect(activeElement).toBe(openSymbolInput);

			currentOrder = baseOrder({ status: 'PARTIALLY_FILLED', executedQty: '0.005' });
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();

			expect(findOne(openPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(activeElement).toBe(openSymbolInput);

			const bracketsTabBtn = findOne(view, (el) => el.getAttribute('role') === 'tab' && el.getAttribute('data-tab') === 'brackets');
			await bracketsTabBtn.emit('click');
			await flush();

			const bracketsPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'brackets');
			const bracketCancelBtn = findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Bracket Entry');
			await bracketCancelBtn.emit('click');
			const bracketSymbolInput = findOne(bracketsPanel, (el) => el.tagName === 'INPUT' && el.getAttribute('name') === 'bracket-filter-symbol');
			expect(bracketSymbolInput).not.toBeNull();
			bracketSymbolInput.focus();
			expect(activeElement).toBe(bracketSymbolInput);

			currentBracket = baseBracket({
				status: 'PARTIALLY_FILLED',
				orderList: { orderReports: [{ orderId: 777, clientOrderId: 'entry-777', type: 'LIMIT', status: 'PARTIALLY_FILLED', side: 'BUY' }] },
			});
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();

			expect(findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(activeElement).toBe(bracketSymbolInput);
		});

		it('preserves unrelated symbol filter focus when background SSE refresh fails on Open Orders or Brackets', async () => {
			let shouldFailOpen = false;
			let shouldFailBrackets = false;
			const { deps, emitSse } = createMockDeps({
				isOperator: true,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => {
						if (shouldFailOpen) throw new Error('network down');
						return {
							success: true,
							environment: 'testnet',
							orders: [baseOrder()],
							count: 1,
							symbolsQueried: ['BTCUSDT'],
							errors: [],
						};
					},
					'GET /api/trading/binance/brackets': () => {
						if (shouldFailBrackets) throw new Error('network down');
						return {
							success: true,
							environment: 'testnet',
							brackets: [baseBracket()],
							pagination: { hasMore: false, nextCursor: null },
						};
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const openPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'open');
			const openCancelBtn = findOne(openPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			await openCancelBtn.emit('click');
			const openSymbolInput = findOne(openPanel, (el) => el.tagName === 'INPUT' && el.getAttribute('name') === 'open-symbol');
			openSymbolInput.focus();
			expect(activeElement).toBe(openSymbolInput);

			shouldFailOpen = true;
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(openPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(activeElement).toBe(openSymbolInput);

			const bracketsTabBtn = findOne(view, (el) => el.getAttribute('role') === 'tab' && el.getAttribute('data-tab') === 'brackets');
			await bracketsTabBtn.emit('click');
			await flush();

			const bracketsPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'brackets');
			const bracketCancelBtn = findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Bracket Entry');
			await bracketCancelBtn.emit('click');
			const bracketSymbolInput = findOne(bracketsPanel, (el) => el.tagName === 'INPUT' && el.getAttribute('name') === 'bracket-filter-symbol');
			bracketSymbolInput.focus();
			expect(activeElement).toBe(bracketSymbolInput);

			shouldFailBrackets = true;
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(activeElement).toBe(bracketSymbolInput);
		});

		it('removes the previous confirmation panel when switching targets on Open Orders and Brackets', async () => {
			const orderA = baseOrder({ orderId: 101, clientOrderId: 'cid-101' });
			const orderB = baseOrder({ orderId: 102, clientOrderId: 'cid-102' });
			const bracketA = baseBracket({ orderListId: 901, listClientOrderId: 'list-901' });
			const bracketB = baseBracket({
				orderListId: 902,
				listClientOrderId: 'list-902',
				orderList: { orderReports: [{ orderId: 778, clientOrderId: 'entry-778', type: 'LIMIT', status: 'NEW', side: 'BUY' }] },
			});
			const { deps } = createMockDeps({
				isOperator: true,
				initialTab: 'open',
				responses: {
					'GET /api/trading/binance/orders/open': {
						success: true,
						environment: 'testnet',
						orders: [orderA, orderB],
						count: 2,
						symbolsQueried: ['BTCUSDT'],
						errors: [],
					},
					'GET /api/trading/binance/brackets': {
						success: true,
						environment: 'testnet',
						brackets: [bracketA, bracketB],
						pagination: { hasMore: false, nextCursor: null },
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const openPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'open');
			const cancelButtons = findAll(openPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order');
			expect(cancelButtons).toHaveLength(2);

			await cancelButtons[0].emit('click');
			expect(findAll(openPanel, (el) => String(el.className || '').includes('orders-confirm-panel'))).toHaveLength(1);

			await cancelButtons[1].emit('click');
			expect(findAll(openPanel, (el) => String(el.className || '').includes('orders-confirm-panel'))).toHaveLength(1);

			const bracketsTabBtn = findOne(view, (el) => el.tagName === 'BUTTON' && el.getAttribute('data-tab') === 'brackets');
			if (bracketsTabBtn) await bracketsTabBtn.emit('click');
			await flush();
			const bracketsPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'brackets');
			const bracketCancelButtons = findAll(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Bracket Entry');
			expect(bracketCancelButtons).toHaveLength(2);

			await bracketCancelButtons[0].emit('click');
			expect(findAll(bracketsPanel, (el) => String(el.className || '').includes('orders-confirm-panel'))).toHaveLength(1);

			await bracketCancelButtons[1].emit('click');
			expect(findAll(bracketsPanel, (el) => String(el.className || '').includes('orders-confirm-panel'))).toHaveLength(1);
		});

		it('invalidates confirmation when order disappears, environment changes, role downgrades, refresh fails, or auth resets', async () => {
			let mode = 'normal';
			let isOperator = true;
			const { deps, requests, emitSse } = createMockDeps({
				isOperator: true,
				initialTab: 'open',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/orders/open': () => {
						if (mode === 'empty') {
							return { success: true, environment: 'testnet', orders: [], count: 0, symbolsQueried: ['BTCUSDT'], errors: [] };
						}
						if (mode === 'env-live') {
							return { success: true, environment: 'live', orders: [baseOrder()], count: 1, symbolsQueried: ['BTCUSDT'], errors: [] };
						}
						if (mode === 'fail') {
							throw new Error('upstream timeout');
						}
						return { success: true, environment: 'testnet', orders: [baseOrder()], count: 1, symbolsQueried: ['BTCUSDT'], errors: [] };
					},
				},
			});
			deps.canPerformMutation = () => isOperator;

			const view = adminOrders.createOrdersView(deps);
			await flush();

			// 1. Disappeared order
			await findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order').emit('click');
			mode = 'empty';
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			const statusRegion = findOne(view, (el) => el.getAttribute('role') === 'status');
			expect(statusRegion.textContent.toLowerCase()).toContain('no longer');
			expect(activeElement).toBe(statusRegion);

			// 2. Environment change
			mode = 'normal';
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			await findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order').emit('click');
			mode = 'env-live';
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(statusRegion.textContent.toLowerCase()).toContain('environment');

			// 3. Role downgrade
			mode = 'normal';
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			await findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order').emit('click');
			isOperator = false;
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order')).toBeNull();
			expect(statusRegion.textContent.toLowerCase()).toContain('permission');

			// 4. Refresh failure
			isOperator = true;
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			await findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order').emit('click');
			mode = 'fail';
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(statusRegion.textContent.toLowerCase()).toContain('failed');

			// 5. Auth change reset
			mode = 'normal';
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			await findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Order').emit('click');
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).not.toBeNull();
			view.resetForAuthChange();
			expect(findOne(view, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(statusRegion.textContent.toLowerCase()).toContain('authentication');

			expect(requests.filter((r) => r.definition.method === 'DELETE')).toHaveLength(0);
		});

		it('applies identical retention and change/removal invalidation to Brackets tab', async () => {
			let bracket = baseBracket();
			let returnEmpty = false;
			const { deps, requests, emitSse } = createMockDeps({
				isOperator: true,
				initialTab: 'brackets',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/brackets': () => ({
						success: true,
						environment: 'testnet',
						brackets: returnEmpty ? [] : [{
							...bracket,
							request: { ...bracket.request },
							orderList: { orderReports: [...bracket.orderList.orderReports] },
						}],
						pagination: { hasMore: false, nextCursor: null },
					}),
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const bracketsPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'brackets');
			const cancelBtn = findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Bracket Entry');
			expect(cancelBtn.disabled).toBe(false);
			await cancelBtn.emit('click');
			const dismissBtn = findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss');
			expect(activeElement).toBe(dismissBtn);

			// Identical refresh retains confirmation and restores focus only after reattaching the card
			const origSink = FakeElement.activeFocusSink;
			FakeElement.activeFocusSink = (el) => {
				if (!view.contains(el)) return;
				activeElement = el;
			};
			activeElement = null;
			dismissBtn.focus();
			expect(activeElement).toBe(dismissBtn);

			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			const confirmAfterRefresh = findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel');
			const dismissAfterRefresh = findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss');
			const cancelAfterRefresh = findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Bracket Entry');
			expect(confirmAfterRefresh).not.toBeNull();
			expect(activeElement).toBe(dismissAfterRefresh);
			expect(view.contains(dismissAfterRefresh)).toBe(true);

			// Dismissing after identical refresh clears current host and focuses current Cancel Bracket Entry button
			await dismissAfterRefresh.emit('click');
			expect(findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(activeElement).toBe(cancelAfterRefresh);
			FakeElement.activeFocusSink = origSink;

			// Re-open, then entry orderReports fill-state change (while list status stays EXECUTING) invalidates confirmation
			await cancelAfterRefresh.emit('click');
			expect(findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).not.toBeNull();
			bracket = baseBracket({
				orderList: {
					orderReports: [
						{ orderId: 777, clientOrderId: 'entry-777', type: 'LIMIT', status: 'PARTIALLY_FILLED', side: 'BUY', executedQty: '0.004' },
					],
				},
			});
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			const statusRegion = findOne(bracketsPanel, (el) => el.getAttribute('role') === 'status');
			expect(statusRegion.textContent.toLowerCase()).toContain('changed');

			// Re-open, then changed bracket status invalidates confirmation
			await findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Bracket Entry').emit('click');
			bracket = baseBracket({ status: 'PARTIALLY_FILLED' });
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(statusRegion.textContent.toLowerCase()).toContain('changed');

			// Re-open and remove bracket
			await findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel Bracket Entry').emit('click');
			returnEmpty = true;
			emitSse('trading-order-updated', { symbol: 'BTCUSDT' });
			await flush();
			expect(findOne(bracketsPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Cancel')).toBeNull();
			expect(statusRegion.textContent.toLowerCase()).toContain('no longer');

			expect(requests.filter((r) => r.definition.method === 'DELETE')).toHaveLength(0);
		});

		it('invalidates Reconciliation confirmation when reservation changes or disappears or inputs change', async () => {
			let res = baseReservation();
			let returnEmpty = false;
			let returnDetailMissing = false;
			let returnDetailUndefined = false;
			const { deps, requests, emitSse } = createMockDeps({
				isOperator: true,
				initialTab: 'reconciliation',
				initialSseState: { state: 'connected', label: 'Live', reconnected: false, connectionSeq: 1 },
				responses: {
					'GET /api/trading/binance/reconciliation': () => ({
						success: true,
						ambiguousCount: returnEmpty ? 0 : 1,
						reservations: returnEmpty ? [] : [{ ...res }],
					}),
					'GET /api/trading/binance/reconciliation/res-101': (req) => {
						if (returnDetailUndefined) return undefined;
						if (returnDetailMissing) {
							if (typeof req.captureResponseStatus === 'function') req.captureResponseStatus(404);
							return undefined;
						}
						if (typeof req.captureResponseStatus === 'function') req.captureResponseStatus(200);
						return { success: true, reservation: { ...res } };
					},
				},
			});

			const view = adminOrders.createOrdersView(deps);
			await flush();

			const reconPanel = findOne(view, (el) => el.getAttribute('data-tab-panel') === 'reconciliation');
			await findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Inspect').emit('click');
			await flush();

			const resolveForm = findOne(reconPanel, (el) => el.tagName === 'FORM' && String(el.className || '').includes('ticket-form'));
			await resolveForm.emit('submit');
			const confirmBtn = findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Resolution');
			const dismissBtn = findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss');
			expect(confirmBtn).not.toBeNull();
			expect(activeElement).toBe(dismissBtn);

			// Identical queue refresh retains confirmation
			emitSse('trading-reconciliation-updated', { ambiguousCount: 1 });
			await flush();
			expect(findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Resolution')).not.toBeNull();

			// Input change invalidates confirmation without stealing focus from the field being edited
			const notesInput = findOne(resolveForm, (el) => el.attributes.name === 'resolve-notes');
			notesInput.focus();
			expect(activeElement).toBe(notesInput);
			notesInput.value = 'changed note';
			await notesInput.emit('input');
			expect(findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Resolution')).toBeNull();
			expect(activeElement).toBe(notesInput);

			// Re-open and change reservation in queue while operator focuses unrelated symbol filter
			await resolveForm.emit('submit');
			const reconSymbolInput = findOne(reconPanel, (el) => el.attributes.name === 'reconcile-symbol');
			expect(reconSymbolInput).not.toBeNull();
			reconSymbolInput.focus();
			expect(activeElement).toBe(reconSymbolInput);
			res = baseReservation({ ambiguousReason: 'exchange_5xx' });
			emitSse('trading-reconciliation-updated', { ambiguousCount: 1 });
			await flush();
			expect(findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Resolution')).toBeNull();
			expect(activeElement).toBe(reconSymbolInput);
			const statusRegion = findOne(reconPanel, (el) => el.getAttribute('role') === 'status');
			expect(statusRegion.textContent.toLowerCase()).toContain('changed');

			// Inspect updated, re-open, then omit from bounded/filtered queue while detail remains unchanged
			await findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Inspect').emit('click');
			await flush();
			const resolveForm2 = findOne(reconPanel, (el) => el.tagName === 'FORM' && String(el.className || '').includes('ticket-form'));
			await resolveForm2.emit('submit');
			returnEmpty = true;
			emitSse('trading-reconciliation-updated', { ambiguousCount: 0 });
			await flush();
			expect(findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Resolution')).not.toBeNull();

			// Failed/timeout detail revalidation (undefined response) invalidates as refresh_failed, not removed
			returnDetailUndefined = true;
			emitSse('trading-reconciliation-updated', { ambiguousCount: 0 });
			await flush();
			expect(findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Resolution')).toBeNull();
			expect(statusRegion.textContent.toLowerCase()).not.toContain('no longer');
			expect(statusRegion.textContent.toLowerCase()).toMatch(/refresh|stale|failed|confirm/);

			// Re-inspect and re-open, then remove reservation from detail endpoint while symbol filter stays focused
			returnDetailUndefined = false;
			await findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Inspect reservation').emit('click');
			await flush();
			const resolveForm3 = findOne(reconPanel, (el) => el.tagName === 'FORM' && String(el.className || '').includes('ticket-form'));
			await resolveForm3.emit('submit');
			reconSymbolInput.focus();
			expect(activeElement).toBe(reconSymbolInput);
			returnDetailMissing = true;
			emitSse('trading-reconciliation-updated', { ambiguousCount: 0 });
			await flush();
			expect(findOne(reconPanel, (el) => el.tagName === 'BUTTON' && el.textContent === 'Confirm Resolution')).toBeNull();
			expect(activeElement).toBe(reconSymbolInput);
			expect(statusRegion.textContent.toLowerCase()).toContain('no longer');

			expect(requests.filter((r) => r.definition.method === 'POST')).toHaveLength(0);
		});
	});

	describe('EN/ES i18n completeness for orders.*', () => {
		it('defines matching EN and ES keys for every orders.* string', () => {
			const enKeys = Object.keys(i18n.locales.en).filter((k) => k.startsWith('orders.')).sort();
			const esKeys = Object.keys(i18n.locales.es).filter((k) => k.startsWith('orders.')).sort();
			expect(enKeys.length).toBeGreaterThan(20);
			expect(esKeys).toEqual(enKeys);
		});
	});
});
