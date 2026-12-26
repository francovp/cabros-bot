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
			} else {
				this.attributes[key] = String(value);
			}
		});
	}

	append(...nodes) {
		nodes.forEach((node) => {
			if (node !== null && node !== undefined) this.children.push(node);
		});
	}

	replaceChildren(...nodes) {
		this.children = [];
		if (nodes.length === 0) this.textContent = '';
		this.append(...nodes);
	}

	setAttribute(name, value) {
		this.attributes[name] = String(value);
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

const createMockDeps = ({ isOperator = false, responses = {}, initialTab, readConsoleParams, onDetach } = {}) => {
	const requests = [];
	const sseHandlers = new Set();
	let unsubscribeCalls = 0;

	const element = (tag, attrs = {}) => new FakeElement(tag, attrs);
	const addField = (parent, label, name, attrs = {}) => {
		const wrapper = element('label', { className: 'field' });
		wrapper.append(element('span', { text: label }));
		const input = element(attrs.tag || 'input', { ...attrs, name });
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

	return {
		deps,
		requests,
		emitSse,
		getUnsubscribeCount: () => unsubscribeCalls,
		getActiveSseCount: () => sseHandlers.size,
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
