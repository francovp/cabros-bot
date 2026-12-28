'use strict';

/* global document, module, window, globalThis */

(function exposeOrders(root, factory) {
	const api = factory();

	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	}

	root.CabrosAdminOrders = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const defaultAsObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
	const trimFormValue = (value) => (value === undefined || value === null ? '' : String(value).trim());
	const formatOrderValue = (value) => (value === undefined || value === null || value === '' ? '—' : String(value));
	const createFallbackT = (key, options = {}) => {
		const template = options && options.default !== undefined ? String(options.default) : String(key);
		if (!options || typeof options !== 'object') return template;
		return template.replace(/\{(\w+)\}/g, (match, name) => (
			Object.prototype.hasOwnProperty.call(options, name) ? String(options[name]) : match
		));
	};
	const resolveT = (deps = {}) => {
		if (typeof deps.t === 'function') return deps.t;
		if (typeof window !== 'undefined' && window.CabrosAdminI18n && typeof window.CabrosAdminI18n.t === 'function') {
			return window.CabrosAdminI18n.t;
		}
		return createFallbackT;
	};
	const isOperatorRole = (deps = {}) => (
		typeof deps.canPerformMutation === 'function' ? Boolean(deps.canPerformMutation()) : false
	);

	const DESK_TABS = ['open', 'brackets', 'history', 'reconciliation', 'ticket'];
	const ORDER_SSE_EVENTS = ['auto-trade-outcome', 'trading-order-updated', 'trading-reconciliation-updated'];
	const SENSITIVE_KEY_PATTERN = /(api[-_]?key|secret|token|password|authorization|signature|cookie|credential)/i;

	const ORDER_SUMMARY_FIELDS = [
		['Symbol', 'symbol'],
		['Side', 'side'],
		['Type', 'type'],
		['Status', 'status'],
		['Price', 'price'],
		['Orig qty', 'origQty'],
		['Executed qty', 'executedQty'],
		['Cumulative quote', 'cummulativeQuoteQty'],
		['Time in force', 'timeInForce'],
		['Stop price', 'stopPrice'],
	];

	const ORDER_IDENTIFIER_FIELDS = [
		['Order ID', 'orderId'],
		['Client order ID', 'clientOrderId'],
	];

	const ORDER_LIST_QUERY_VALIDATION = {
		symbol: (value) => typeof value === 'string' && /^[A-Z0-9]{5,20}$/.test(String(value).trim().toUpperCase()),
		limit: (value) => {
			const normalized = String(value).trim();
			const parsed = Number(normalized);
			return /^\d+$/.test(normalized) && Number.isFinite(parsed) && parsed >= 1 && parsed <= 100;
		},
		orderId: (value) => {
			const normalized = String(value).trim();
			const parsed = Number(normalized);
			return /^\d+$/.test(normalized) && Number.isFinite(parsed) && parsed > 0;
		},
		origClientOrderId: (value) => {
			const normalized = String(value).trim();
			return /^[A-Za-z0-9._:-]{1,36}$/.test(normalized);
		},
	};

	const sanitizePayload = (value, depth = 0) => {
		if (depth > 5) return '[truncated]';
		if (value === null || value === undefined) return value;
		if (Array.isArray(value)) return value.slice(0, 25).map((item) => sanitizePayload(item, depth + 1));
		if (typeof value === 'object') {
			const out = {};
			Object.keys(value).slice(0, 40).forEach((key) => {
				out[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : sanitizePayload(value[key], depth + 1);
			});
			return out;
		}
		return value;
	};

	const toPositiveNumber = (value) => {
		if (value === undefined || value === null || value === '') return null;
		const parsed = Number(value);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
	};

	const computeFillProgress = (order) => {
		const orig = Number(order && order.origQty);
		const executed = Number(order && order.executedQty);
		if (!Number.isFinite(orig) || orig <= 0 || !Number.isFinite(executed) || executed < 0) {
			return { executed: formatOrderValue(order && order.executedQty), orig: formatOrderValue(order && order.origQty), pct: 0 };
		}
		const pct = Math.max(0, Math.min(100, Math.round((executed / orig) * 100)));
		return {
			executed: formatOrderValue(order.executedQty),
			orig: formatOrderValue(order.origQty),
			pct,
		};
	};

	const computeImpliedRiskReward = (request) => {
		const req = defaultAsObject(request);
		const entry = toPositiveNumber(req.price);
		const stop = toPositiveNumber(req.stopPrice);
		const tp = toPositiveNumber(req.takeProfitPrice);
		if (entry === null || stop === null || tp === null) return null;
		const side = String(req.side || 'BUY').toUpperCase();
		const risk = side === 'SELL' ? stop - entry : entry - stop;
		const reward = side === 'SELL' ? entry - tp : tp - entry;
		if (!Number.isFinite(risk) || risk <= 0 || !Number.isFinite(reward) || reward <= 0) return null;
		return (reward / risk).toFixed(2);
	};

	const formatEntryTtl = (entryExpiresAt, nowMs = Date.now()) => {
		if (!entryExpiresAt) return '—';
		const expiresMs = Date.parse(entryExpiresAt);
		if (!Number.isFinite(expiresMs)) return formatOrderValue(entryExpiresAt);
		const diffMs = expiresMs - nowMs;
		if (diffMs <= 0) return 'EXPIRED';
		const totalSeconds = Math.floor(diffMs / 1000);
		if (totalSeconds < 60) return `${totalSeconds}s`;
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		if (minutes < 60) return `${minutes}m ${seconds}s`;
		const hours = Math.floor(minutes / 60);
		const remMinutes = minutes % 60;
		return `${hours}h ${remMinutes}m`;
	};

	const buildCancelPayload = ({ symbol, orderId, origClientOrderId } = {}) => {
		const normalizedSymbol = trimFormValue(symbol).toUpperCase();
		if (!ORDER_LIST_QUERY_VALIDATION.symbol(normalizedSymbol)) {
			return { ok: false, error: 'Symbol must be a Binance Spot symbol such as BTCUSDT.' };
		}
		const rawOrderId = trimFormValue(orderId);
		const rawClientId = trimFormValue(origClientOrderId);
		if (!rawOrderId && !rawClientId) {
			return { ok: false, error: 'orderId or origClientOrderId is required to cancel an order.' };
		}
		if (rawOrderId && rawClientId) {
			return { ok: false, error: 'Provide exactly one of orderId or origClientOrderId.' };
		}
		if (rawOrderId) {
			if (!ORDER_LIST_QUERY_VALIDATION.orderId(rawOrderId)) {
				return { ok: false, error: 'orderId must be a positive integer.' };
			}
			return {
				ok: true,
				payload: { symbol: normalizedSymbol, orderId: Number(rawOrderId) },
			};
		}
		if (!ORDER_LIST_QUERY_VALIDATION.origClientOrderId(rawClientId)) {
			return { ok: false, error: 'origClientOrderId must contain 1-36 safe characters.' };
		}
		return {
			ok: true,
			payload: { symbol: normalizedSymbol, origClientOrderId: rawClientId },
		};
	};

	const buildResolvePayload = ({ resolvedAs, orderId, notes } = {}) => {
		const outcome = trimFormValue(resolvedAs);
		if (outcome !== 'placed' && outcome !== 'not_placed') {
			return { ok: false, error: 'resolvedAs must be placed or not_placed.' };
		}
		const payload = { resolvedAs: outcome };
		const rawOrderId = trimFormValue(orderId);
		if (rawOrderId) {
			if (!ORDER_LIST_QUERY_VALIDATION.orderId(rawOrderId)) {
				return { ok: false, error: 'orderId must be a positive integer.' };
			}
			payload.orderId = Number(rawOrderId);
		}
		const trimmedNotes = trimFormValue(notes);
		if (trimmedNotes) {
			payload.notes = trimmedNotes;
		}
		return { ok: true, payload };
	};

	const extractCancelTargetFromBracket = (bracket) => {
		const symbol = trimFormValue(bracket && bracket.symbol).toUpperCase();
		const req = defaultAsObject(bracket && bracket.request);
		const entrySide = trimFormValue(req.side).toUpperCase();
		if (entrySide !== 'BUY' && entrySide !== 'SELL') return null;
		const orderList = defaultAsObject(bracket && bracket.orderList);
		const reports = Array.isArray(orderList.orderReports) ? orderList.orderReports : [];
		if (!reports.length) return null;
		const workingEntry = reports.find((item) => {
			if (!item || typeof item !== 'object') return false;
			const status = trimFormValue(item.status).toUpperCase();
			const side = trimFormValue(item.side).toUpperCase();
			const type = trimFormValue(item.type).toUpperCase();
			return side === entrySide
				&& type === 'LIMIT'
				&& (status === 'NEW' || status === 'PARTIALLY_FILLED');
		});
		if (!workingEntry) return null;
		const orderId = workingEntry.orderId;
		const origClientOrderId = workingEntry.origClientOrderId || workingEntry.clientOrderId;
		if (orderId !== undefined && orderId !== null && ORDER_LIST_QUERY_VALIDATION.orderId(String(orderId))) {
			return { symbol, orderId: Number(orderId), label: `orderId #${orderId}` };
		}
		if (origClientOrderId && ORDER_LIST_QUERY_VALIDATION.origClientOrderId(String(origClientOrderId))) {
			return { symbol, origClientOrderId: String(origClientOrderId), label: `clientOrderId ${origClientOrderId}` };
		}
		return null;
	};

	const buildObservationQuery = ({ symbol, orderId, origClientOrderId, orderListId } = {}) => {
		const normalizedSymbol = trimFormValue(symbol).toUpperCase();
		if (!ORDER_LIST_QUERY_VALIDATION.symbol(normalizedSymbol)) {
			return { ok: false, error: 'Symbol must be a Binance Spot symbol such as BTCUSDT.' };
		}
		const query = {
			symbol: normalizedSymbol,
			mode: 'observation',
		};
		if (orderListId !== undefined && orderListId !== null && String(orderListId).trim() !== '') {
			if (!ORDER_LIST_QUERY_VALIDATION.orderId(String(orderListId))) {
				return { ok: false, error: 'orderListId must be a positive integer.' };
			}
			query.orderListId = String(Number(orderListId));
			return { ok: true, query };
		}
		if (orderId !== undefined && orderId !== null && String(orderId).trim() !== '') {
			if (!ORDER_LIST_QUERY_VALIDATION.orderId(String(orderId))) {
				return { ok: false, error: 'orderId must be a positive integer.' };
			}
			query.orderId = String(Number(orderId));
			return { ok: true, query };
		}
		if (origClientOrderId !== undefined && origClientOrderId !== null && String(origClientOrderId).trim() !== '') {
			if (!ORDER_LIST_QUERY_VALIDATION.origClientOrderId(String(origClientOrderId))) {
				return { ok: false, error: 'origClientOrderId must contain 1-36 safe characters.' };
			}
			query.origClientOrderId = String(origClientOrderId).trim();
			return { ok: true, query };
		}
		return { ok: false, error: 'Observation lookup requires orderListId, orderId, or origClientOrderId.' };
	};

	const renderObservationResult = (container, data, deps = {}) => {
		const { element } = deps;
		const t = resolveT(deps);
		container.replaceChildren();
		const panel = element('div', { className: 'orders-observation-panel' });
		panel.append(element('p', {
			className: 'status-badge status-disabled',
			text: t('orders.observation.banner', { default: 'Read-only observation: reconciled: false · persisted: false' }),
		}));
		const isNotFound = data && (
			data.code === 'ORDER_LIST_NOT_FOUND'
			|| data.errorCode === 'ORDER_LIST_NOT_FOUND'
			|| data.status === 404
			|| (typeof data.error === 'string' && data.error.includes('ORDER_LIST_NOT_FOUND'))
		);
		if (isNotFound) {
			panel.append(element('p', {
				className: 'status-badge status-danger',
				text: t('orders.observation.notFound', { default: '404 ORDER_LIST_NOT_FOUND — non-authoritative evidence only. Never release or replay automatically.' }),
			}));
		} else if (!data || data.success === false) {
			panel.append(element('p', {
				className: 'status-badge status-danger',
				text: (data && data.error) || t('orders.observation.unavailable', { default: 'Observation query unavailable or timed out (retryable).' }),
			}));
		} else {
			const meta = element('p', {
				className: 'mono-line',
				text: `mode: ${formatOrderValue(data.mode || 'observation')} · reconciled: ${String(Boolean(data.reconciled))} · persisted: ${String(Boolean(data.persisted))}`,
			});
			panel.append(meta);
			const pre = element('pre', {
				className: 'orders-payload-pre',
				text: JSON.stringify(sanitizePayload(data.orderList || data.order || data), null, 2),
			});
			panel.append(pre);
		}
		container.append(panel);
	};

	const renderPreviewResult = (container, data, deps = {}) => {
		const { element } = deps;
		const t = resolveT(deps);
		container.replaceChildren();
		if (!data || data.success === false) {
			container.append(element('p', {
				className: 'status-badge status-danger',
				text: (data && data.error) || 'Preview unavailable.',
			}));
			return;
		}
		const panel = element('div', { className: 'orders-preview-panel' });
		panel.append(element('h5', { text: t('orders.preview.title', { default: 'Pre-trade slippage & cost preview' }) }));
		const dl = element('dl');
		dl.append(
			element('dt', { text: t('orders.preview.effectivePrice', { default: 'Effective price' }) }),
			element('dd', { text: `${formatOrderValue(data.effectivePriceEstimate)} (${formatOrderValue(data.priceSource)})` }),
			element('dt', { text: 'Adjusted quantity' }),
			element('dd', { text: formatOrderValue(data.adjustedQuantity) }),
		);
		if (data.adjustedNotional !== undefined) {
			dl.append(
				element('dt', { text: 'Adjusted notional' }),
				element('dd', { text: formatOrderValue(data.adjustedNotional) }),
			);
		}
		const fee = defaultAsObject(data.feeEstimate);
		dl.append(
			element('dt', { text: t('orders.preview.feeEstimate', { default: 'Estimated fee' }) }),
			element('dd', { text: `${formatOrderValue(fee.estimatedFeeQuote)} (${formatOrderValue(fee.appliedFeeBps)} bps · ${formatOrderValue(fee.label)})` }),
		);
		if (data.slippage) {
			const exceedsText = typeof data.slippage.wouldExceedBudget === 'boolean'
				? String(data.slippage.wouldExceedBudget)
				: 'not evaluated';
			dl.append(
				element('dt', { text: t('orders.preview.slippage', { default: 'Slippage' }) }),
				element('dd', {
					text: `budget ${formatOrderValue(data.slippage.slippageBudgetBps)} bps · exceeds: ${exceedsText}`,
				}),
			);
		}
		const flags = defaultAsObject(data.flags);
		const flagText = ['lotSizeOk', 'priceFilterOk', 'minNotionalOk', 'maxNotionalOk']
			.map((key) => `${key}: ${flags[key] === undefined ? '—' : String(Boolean(flags[key]))}`)
			.join(' · ');
		dl.append(
			element('dt', { text: t('orders.preview.constraints', { default: 'Exchange filter flags' }) }),
			element('dd', { text: flagText }),
			element('dt', { text: t('orders.preview.expiresAt', { default: 'Expires at' }) }),
			element('dd', { text: formatOrderValue(data.expiresAt) }),
			element('dt', { text: t('orders.preview.fingerprint', { default: 'Fingerprint' }) }),
			element('dd', { text: formatOrderValue(data.previewFingerprint) }),
		);
		panel.append(dl);
		container.append(panel);
	};

	function formatOrderEnvironment(environment, deps = {}) {
		const { element } = deps;
		if (environment === 'live') {
			return element('span', {
				className: 'status-badge status-danger',
				text: 'Environment: live',
			});
		}
		if (environment === 'testnet') {
			return element('span', {
				className: 'status-badge status-ready',
				text: 'Environment: testnet',
			});
		}
		if (environment === 'demo') {
			return element('span', {
				className: 'status-badge status-ready',
				text: 'Environment: demo',
			});
		}
		return element('span', {
			className: 'status-badge status-disabled',
			text: `Environment: ${formatOrderValue(environment)}`,
		});
	}

	function parseAlertTradeCandidate(alert, deps = {}) {
		const asObject = deps.asObject || defaultAsObject;
		if (!alert || typeof alert !== 'object') {
			return { symbol: '', side: 'BUY', price: '', setupType: null };
		}

		const enrichment = asObject(alert.enrichmentData);
		let rawSymbol = alert.symbol || enrichment.symbol || enrichment.asset || enrichment.ticker || '';
		const text = typeof alert.text === 'string' ? alert.text : '';

		if (!rawSymbol && text) {
			const symbolMatch = text.match(/(?:^|\s)(?:([A-Z_]+):)?([A-Z0-9._-]{3,20})(?:\s*\(|\s+)/i);
			if (symbolMatch) {
				rawSymbol = symbolMatch[2];
			}
		}

		let symbol = String(rawSymbol).trim().toUpperCase();
		if (symbol.includes(':')) {
			symbol = symbol.split(':').pop().trim().toUpperCase();
		}

		let side = 'BUY';
		const candidateText = `${alert.signal || ''} ${enrichment.signal || ''} ${text}`;
		const buyMatch = candidateText.match(/\b(COMPRA|BUY)\b/i);
		const sellMatch = candidateText.match(/\b(VENTA|SELL)\b/i);
		if (buyMatch && !sellMatch) {
			side = 'BUY';
		} else if (sellMatch && !buyMatch) {
			side = 'SELL';
		} else if (buyMatch && sellMatch) {
			side = buyMatch.index < sellMatch.index ? 'BUY' : 'SELL';
		}

		let price = '';
		if (alert.price != null && Number.isFinite(Number(alert.price)) && Number(alert.price) > 0) {
			price = String(alert.price);
		} else if (enrichment.price != null && Number.isFinite(Number(enrichment.price)) && Number(enrichment.price) > 0) {
			price = String(enrichment.price);
		} else if (enrichment.current_price != null && Number.isFinite(Number(enrichment.current_price)) && Number(enrichment.current_price) > 0) {
			price = String(enrichment.current_price);
		} else if (text) {
			const priceMatch = text.match(/(?:precio|price|entry|at)\s*[:=]?\s*\$?([0-9]+(?:\.[0-9]+)?)/i);
			if (priceMatch) {
				price = priceMatch[1];
			}
		}

		const setupType = enrichment.setup_type || enrichment.setupType || alert.setupType || null;

		return {
			symbol,
			side,
			price,
			setupType: setupType ? String(setupType).trim().toLowerCase() : null,
		};
	}

	function createOrderCard(order, deps = {}) {
		const { element, createCopyButton, createTimestamp } = deps;
		const card = element('article', { className: 'operation-card order-card' });
		const symbol = formatOrderValue(order && order.symbol);
		const heading = element('h3');
		heading.append(
			element('span', { text: symbol }),
			createCopyButton(() => `${formatOrderValue(order && order.symbol)} · ${formatOrderValue(order && order.orderId)}`, 'Copy summary'),
		);
		card.append(heading);

		const identifiers = element('dl');
		ORDER_IDENTIFIER_FIELDS.forEach(([label, key]) => {
			if (!order || order[key] === undefined || order[key] === null) return;
			const dd = element('dd');
			dd.append(element('span', { text: formatOrderValue(order[key]) }));
			dd.append(createCopyButton(() => formatOrderValue(order[key]), 'Copy'));
			identifiers.append(element('dt', { text: label }), dd);
		});
		if (identifiers.children.length) card.append(identifiers);

		const details = element('dl');
		ORDER_SUMMARY_FIELDS.forEach(([label, key]) => {
			details.append(
				element('dt', { text: label }),
				element('dd', { text: formatOrderValue(order && order[key]) }),
			);
		});
		card.append(details);

		const timestamps = element('dl');
		const stampFields = [
			['Created', order && order.time],
			['Transact', order && order.transactTime],
			['Working', order && order.workingTime],
			['Updated', order && order.updateTime],
		];
		stampFields.forEach(([label, value]) => {
			const dd = element('dd');
			if (value !== undefined && value !== null && value !== '') dd.append(createTimestamp(value));
			else dd.textContent = '—';
			timestamps.append(element('dt', { text: label }), dd);
		});
		card.append(timestamps);

		const fills = Array.isArray(order && order.fills) ? order.fills : [];
		if (fills.length) {
			const fillsBlock = element('div', { className: 'order-fills' });
			fillsBlock.append(element('h4', { text: `Fills (${fills.length})` }));
			const list = element('dl');
			fills.forEach((fill) => {
				['price', 'qty', 'commission', 'commissionAsset', 'tradeId'].forEach((key) => {
					if (fill[key] === undefined || fill[key] === null) return;
					list.append(element('dt', { text: key }), element('dd', { text: formatOrderValue(fill[key]) }));
				});
			});
			fillsBlock.append(list);
			card.append(fillsBlock);
		}

		return card;
	}

	function createTradeTicket(options = {}, deps = {}) {
		const { alert, position, environment, defaultOrigin = 'manual', onOrderSubmitted } = options;
		const resolvedDeps = options.deps || deps;
		const { element, addField, sendRequest, showError, canPerformMutation, asObject } = resolvedDeps;
		const t = resolveT(resolvedDeps);

		const panel = element('article', { className: 'operation-card trade-ticket' });
		const candidate = alert ? parseAlertTradeCandidate(alert, { asObject }) : {
			symbol: position && position.symbol ? String(position.symbol).trim().toUpperCase() : '',
			side: position ? 'SELL' : 'BUY',
			price: position && (position.markPrice || position.currentPrice) ? String(position.markPrice || position.currentPrice) : '',
			setupType: null,
		};

		let initialQuantity = '';
		let initialQuoteOrderQty = '50';
		const resolvedPositionQty = position && (position.quantity ?? position.qty);
		if (resolvedPositionQty) {
			initialQuantity = String(resolvedPositionQty);
			initialQuoteOrderQty = '';
		}

		const initialEnv = environment ? String(environment).trim().toLowerCase() : 'testnet';
		const heading = element('h4', { text: alert ? 'Trade this alert' : (position ? `Close position (${position.symbol})` : 'Trade ticket') });
		const environmentBadge = element('p', { className: 'order-environment' });
		environmentBadge.append(formatOrderEnvironment(initialEnv, { element }));
		panel.append(heading, environmentBadge);

		if (alert && alert.id) {
			const alertMeta = element('p', { className: 'mono-line', text: `Linked alert: ${alert.id}` });
			panel.append(alertMeta);
		}

		const form = element('form', { className: 'ticket-form' });
		const symbolField = addField(form, 'Symbol', 'ticket-symbol', {
			placeholder: 'e.g. BTCUSDT',
			value: candidate.symbol,
			required: true,
		});
		const sideField = addField(form, 'Side', 'ticket-side', { tag: 'select' });
		['BUY', 'SELL'].forEach((s) => {
			const opt = element('option', { text: s });
			opt.value = s;
			sideField.append(opt);
		});
		sideField.value = candidate.side;

		const typeField = addField(form, 'Type', 'ticket-type', { tag: 'select' });
		['LIMIT', 'MARKET'].forEach((tVal) => {
			const opt = element('option', { text: tVal });
			opt.value = tVal;
			typeField.append(opt);
		});
		typeField.value = candidate.price ? 'LIMIT' : 'MARKET';

		const priceField = addField(form, 'Price', 'ticket-price', {
			placeholder: 'e.g. 50000.00',
			value: candidate.price,
		});

		const quantityField = addField(form, 'Quantity', 'ticket-quantity', {
			placeholder: 'e.g. 0.001',
			value: initialQuantity,
		});

		const quoteQtyField = addField(form, 'Quote Order Qty (USDT)', 'ticket-quote-qty', {
			placeholder: 'e.g. 50',
			value: initialQuoteOrderQty,
		});

		const syncTypeFields = () => {
			const isLimit = typeField.value === 'LIMIT';
			priceField.disabled = !isLimit;
			if (isLimit) {
				quoteQtyField.disabled = true;
				quoteQtyField.value = '';
				quantityField.disabled = false;
			} else {
				priceField.disabled = true;
				priceField.value = '';
				quoteQtyField.disabled = false;
				quantityField.disabled = false;
			}
		};
		typeField.addEventListener('change', syncTypeFields);
		syncTypeFields();

		const actions = element('div', { className: 'ticket-actions' });
		const previewBtn = element('button', {
			text: t('orders.action.preview', { default: 'Preview Slippage & Cost' }),
			className: 'trade-preview-btn',
		});
		previewBtn.type = 'button';

		const dryRunBtn = element('button', { text: 'Validate (Dry Run)', className: 'trade-dry-run-btn' });
		dryRunBtn.type = 'button';

		const confirmInput = element('input', {
			className: 'ticket-confirm-input',
			placeholder: 'Type "CONFIRM" to enable live order',
		});
		confirmInput.type = 'text';
		confirmInput.disabled = true;

		const submitBtn = element('button', {
			text: 'Submit Live Order',
			className: 'trade-submit-btn',
		});
		submitBtn.type = 'button';
		submitBtn.disabled = true;

		const previewHost = element('div', { className: 'ticket-preview-host' });
		const output = element('div', { className: 'response-block ticket-output', text: 'No validation run yet.' });
		const validationNotice = element('div', { className: 'ticket-validation-notice' });

		actions.append(previewBtn, dryRunBtn, confirmInput, submitBtn);
		form.append(actions, previewHost, validationNotice, output);
		panel.append(form);

		let currentEnv = initialEnv;
		let dryRunSuccessful = false;

		const checkSubmitReadiness = () => {
			const isOperator = typeof canPerformMutation === 'function' ? canPerformMutation() : true;
			const isConfirmed = confirmInput.value.trim() === 'CONFIRM';
			const isLiveBlocked = currentEnv === 'live';

			if (!isOperator) {
				submitBtn.disabled = true;
				submitBtn.title = t('orders.rbac.operatorRequired', { default: 'Requires admin.operator role' });
				return;
			}
			if (isLiveBlocked) {
				submitBtn.disabled = true;
				submitBtn.title = 'Live trading is disabled on tickets (testnet/demo only until #769)';
				return;
			}
			if (!dryRunSuccessful) {
				submitBtn.disabled = true;
				submitBtn.title = 'Run Dry Run validation first';
				return;
			}
			if (!isConfirmed) {
				submitBtn.disabled = true;
				submitBtn.title = 'Type "CONFIRM" to enable submission';
				return;
			}

			submitBtn.disabled = false;
			submitBtn.title = 'Submit order to Binance';
		};

		const updateEnvironmentBadge = (env) => {
			currentEnv = env || currentEnv;
			environmentBadge.replaceChildren(formatOrderEnvironment(currentEnv, { element }));
			checkSubmitReadiness();
		};

		checkSubmitReadiness();
		confirmInput.addEventListener('input', checkSubmitReadiness);

		const buildOrderPayload = (dryRun) => {
			const sym = trimFormValue(symbolField.value).toUpperCase();
			const side = sideField.value;
			const type = typeField.value;
			const payload = {
				symbol: sym,
				side,
				type,
				dryRun,
			};
			if (alert && alert.id) {
				payload.alertId = String(alert.id).trim();
				payload.origin = 'admin_alert';
			} else if (defaultOrigin) {
				payload.origin = defaultOrigin;
			}
			if (candidate.setupType) {
				payload.setupType = candidate.setupType;
			}
			if (type === 'LIMIT') {
				const pr = trimFormValue(priceField.value);
				if (pr) payload.price = pr;
				const qty = trimFormValue(quantityField.value);
				if (qty) payload.quantity = qty;
			} else {
				const quote = trimFormValue(quoteQtyField.value);
				const qty = trimFormValue(quantityField.value);
				if (quote) payload.quoteOrderQty = quote;
				else if (qty) payload.quantity = qty;
			}
			return payload;
		};

		let ticketVersion = 0;
		const invalidatePreview = () => {
			ticketVersion += 1;
			previewHost.replaceChildren();
			previewBtn.disabled = false;
		};
		[symbolField, sideField, typeField, priceField, quantityField, quoteQtyField].forEach((field) => {
			field.addEventListener(field === sideField || field === typeField ? 'change' : 'input', invalidatePreview);
		});

		previewBtn.addEventListener('click', async () => {
			const requestedVersion = ticketVersion;
			const payload = buildOrderPayload(true);
			delete payload.dryRun;
			delete payload.origin;
			delete payload.alertId;
			delete payload.setupType;
			if (!ORDER_LIST_QUERY_VALIDATION.symbol(payload.symbol)) {
				showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
				return;
			}
			if (payload.type === 'LIMIT') {
				payload.timeInForce = 'GTC';
			}
			const definition = {
				method: 'POST',
				path: '/api/trading/binance/orders/preview',
				label: 'Preview Order',
				requiredRole: 'admin.viewer',
			};
			const data = await sendRequest({
				definition,
				path: definition.path,
				body: payload,
				button: previewBtn,
				output,
				isCurrent: () => requestedVersion === ticketVersion,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (requestedVersion !== ticketVersion) return;
			if (data && data.environment) updateEnvironmentBadge(data.environment);
			renderPreviewResult(previewHost, data, resolvedDeps);
		});

		dryRunBtn.addEventListener('click', async () => {
			dryRunSuccessful = false;
			confirmInput.disabled = true;
			confirmInput.value = '';
			submitBtn.disabled = true;
			validationNotice.replaceChildren();

			const payload = buildOrderPayload(true);
			if (!ORDER_LIST_QUERY_VALIDATION.symbol(payload.symbol)) {
				showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
				return;
			}

			const definition = {
				method: 'POST',
				path: '/api/trading/binance/orders',
				label: 'Dry Run Order',
				requiredRole: 'admin.operator',
			};

			const data = await sendRequest({
				definition,
				path: definition.path,
				body: payload,
				button: dryRunBtn,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});

			if (data && data.success) {
				dryRunSuccessful = true;
				if (data.environment) updateEnvironmentBadge(data.environment);
				validationNotice.replaceChildren(
					element('p', { className: 'status-badge status-ready', text: `Dry run passed (${data.environment || currentEnv})` }),
				);
				confirmInput.disabled = false;
				checkSubmitReadiness();
			} else {
				dryRunSuccessful = false;
				validationNotice.replaceChildren(
					element('p', { className: 'status-badge status-danger', text: 'Dry run failed' }),
				);
			}
		});

		submitBtn.addEventListener('click', async () => {
			if (submitBtn.disabled) return;
			const payload = buildOrderPayload(false);
			const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			const basePrefix = alert && alert.id ? String(alert.id).trim() : 'manual';
			const idempotencyKey = `${basePrefix}-${payload.side.toLowerCase()}-${nonce}`;

			payload.idempotencyKey = idempotencyKey;

			const definition = {
				method: 'POST',
				path: '/api/trading/binance/orders',
				label: 'Submit Live Order',
				requiredRole: 'admin.operator',
			};

			submitBtn.disabled = true;
			dryRunBtn.disabled = true;

			const data = await sendRequest({
				definition,
				path: definition.path,
				body: payload,
				headers: { 'idempotency-key': idempotencyKey },
				button: submitBtn,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});

			dryRunBtn.disabled = false;
			if (data && data.success) {
				validationNotice.replaceChildren(
					element('p', { className: 'status-badge status-ready', text: `Order placed: #${data.order?.orderId || 'submitted'}` }),
				);
				if (typeof onOrderSubmitted === 'function') onOrderSubmitted(data);
			}
		});

		return panel;
	}

	function createSpotBracketForm(deps = {}) {
		const { element, addField, sendRequest, showError, canPerformMutation } = deps;
		const asObject = deps.asObject || defaultAsObject;
		const t = resolveT(deps);

		const form = element('form', { className: 'operation-card trade-ticket' });
		form.append(
			element('h3', { text: 'Place Spot bracket' }),
			element('code', { text: 'POST /api/trading/binance/orders · BRACKET_LIMIT' }),
			element('p', {
				className: 'hint',
				text: 'A LIMIT entry arms a Spot OTOCO take-profit and stop-limit pair after it fills. Review every level before submitting.',
			}),
		);
		const symbol = addField(form, 'Symbol', 'bracket-symbol', { placeholder: 'BTCUSDT', required: true });
		const side = addField(form, 'Entry side', 'bracket-side', { tag: 'select' });
		['BUY', 'SELL'].forEach((value) => {
			const option = element('option', { text: value });
			option.value = value;
			side.append(option);
		});
		const quantity = addField(form, 'Quantity', 'bracket-quantity', { placeholder: 'e.g. 0.001', required: true });
		const entryPrice = addField(form, 'Entry limit price', 'bracket-entry-price', { placeholder: 'e.g. 60000.00', required: true });
		const stopPrice = addField(form, 'Stop trigger price', 'bracket-stop-price', { placeholder: 'From alert invalidation level', required: true });
		const stopLimitPrice = addField(form, 'Stop limit price', 'bracket-stop-limit-price', { placeholder: 'Set the limit price for the stop exit', required: true });
		const takeProfitPrice = addField(form, 'Take-profit price', 'bracket-take-profit-price', { placeholder: 'From alert target level', required: true });
		const timeInForce = addField(form, 'Time in force', 'bracket-time-in-force', { tag: 'select' });
		['GTC', 'IOC', 'FOK'].forEach((value) => {
			const option = element('option', { text: value });
			option.value = value;
			timeInForce.append(option);
		});
		timeInForce.value = 'GTC';

		const loadLatestButton = element('button', { text: 'Load latest alert levels' });
		loadLatestButton.type = 'button';
		const latestAlertStatus = element('p', { className: 'request-state', text: 'No alert levels loaded.' });
		form.append(loadLatestButton, latestAlertStatus);
		const environmentBadge = element('p', { className: 'order-environment', text: 'Environment: testnet' });
		const previewNote = element('p', {
			className: 'hint',
			text: t('orders.preview.entryLegNote', { default: 'Preview estimates the LIMIT entry leg only (never submits an order).' }),
		});
		const previewButton = element('button', {
			text: t('orders.action.preview', { default: 'Preview Slippage & Cost' }),
			className: 'trade-preview-btn',
		});
		previewButton.type = 'button';
		const previewHost = element('div', { className: 'ticket-preview-host' });
		const dryRunButton = element('button', { text: 'Validate bracket (Dry Run)' });
		dryRunButton.type = 'button';
		const confirmInput = addField(form, 'Type CONFIRM to enable live submission', 'bracket-confirm', {
			placeholder: 'CONFIRM',
		});
		confirmInput.disabled = true;
		const submitButton = element('button', { text: 'Submit live bracket' });
		submitButton.type = 'button';
		submitButton.disabled = true;
		const validationNotice = element('div', { className: 'ticket-validation-notice' });
		const output = element('div', { className: 'response-block ticket-output', text: 'No validation run yet.' });
		form.append(environmentBadge, previewNote, previewButton, previewHost, dryRunButton, submitButton, validationNotice, output);

		let currentEnvironment = 'testnet';
		let formVersion = 0;
		let dryRunSuccessful = false;
		let liveIdempotencyKey = null;
		let latestAlert = null;
		let latestCandidate = null;
		const checkSubmitReadiness = () => {
			const isOperator = typeof canPerformMutation === 'function' ? canPerformMutation() : true;
			if (!isOperator || currentEnvironment === 'live' || !dryRunSuccessful || confirmInput.value.trim() !== 'CONFIRM') {
				submitButton.disabled = true;
				submitButton.title = currentEnvironment === 'live'
					? 'Live submissions are disabled in the admin ticket'
					: 'Validate the bracket, then type CONFIRM to enable submission';
				return;
			}
			submitButton.disabled = false;
			submitButton.title = 'Submit the validated Spot bracket';
		};
		const updateEnvironment = (value) => {
			currentEnvironment = value || currentEnvironment;
			environmentBadge.replaceChildren(formatOrderEnvironment(currentEnvironment, { element }));
			checkSubmitReadiness();
		};
		const invalidateValidation = () => {
			formVersion += 1;
			dryRunSuccessful = false;
			liveIdempotencyKey = null;
			confirmInput.value = '';
			confirmInput.disabled = true;
			submitButton.disabled = true;
			previewButton.disabled = false;
			validationNotice.replaceChildren();
			previewHost.replaceChildren();
			output.className = 'response-block request-state';
			output.textContent = 'Inputs changed. Validate the bracket again before submitting.';
		};
		[symbol, side, quantity, entryPrice, stopPrice, stopLimitPrice, takeProfitPrice, timeInForce].forEach((field) => {
			field.addEventListener(field === side || field === timeInForce ? 'change' : 'input', invalidateValidation);
		});
		confirmInput.addEventListener('input', checkSubmitReadiness);
		symbol.addEventListener('input', () => {
			latestAlert = null;
			latestCandidate = null;
			entryPrice.value = '';
			stopPrice.value = '';
			stopLimitPrice.value = '';
			takeProfitPrice.value = '';
			latestAlertStatus.textContent = 'Symbol changed. Load alert levels again if needed.';
		});
		form.addEventListener('submit', (event) => event.preventDefault());

		const buildPayload = (dryRun) => {
			const payload = {
				symbol: trimFormValue(symbol.value).toUpperCase(),
				side: side.value,
				type: 'BRACKET_LIMIT',
				quantity: trimFormValue(quantity.value),
				price: trimFormValue(entryPrice.value),
				stopPrice: trimFormValue(stopPrice.value),
				stopLimitPrice: trimFormValue(stopLimitPrice.value),
				takeProfitPrice: trimFormValue(takeProfitPrice.value),
				timeInForce: timeInForce.value,
				dryRun,
			};
			const alertSymbol = latestAlert && (
				(latestCandidate && latestCandidate.symbol)
				|| trimFormValue(latestAlert.symbol || (latestAlert.enrichmentData && latestAlert.enrichmentData.symbol)).toUpperCase()
			);
			if (latestAlert && latestAlert.id && alertSymbol === payload.symbol) {
				payload.alertId = String(latestAlert.id).trim();
				payload.origin = 'admin_alert';
				if (latestCandidate && latestCandidate.setupType) payload.setupType = latestCandidate.setupType;
			}
			return payload;
		};

		previewButton.addEventListener('click', async () => {
			const requestedVersion = formVersion;
			const sym = trimFormValue(symbol.value).toUpperCase();
			if (!ORDER_LIST_QUERY_VALIDATION.symbol(sym)) {
				showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
				return;
			}
			const previewBody = {
				symbol: sym,
				side: side.value,
				type: 'LIMIT',
				quantity: trimFormValue(quantity.value),
				price: trimFormValue(entryPrice.value),
				timeInForce: timeInForce.value || 'GTC',
			};
			const data = await sendRequest({
				definition: { method: 'POST', path: '/api/trading/binance/orders/preview', label: 'Preview bracket entry', requiredRole: 'admin.viewer' },
				path: '/api/trading/binance/orders/preview',
				body: previewBody,
				button: previewButton,
				output,
				isCurrent: () => requestedVersion === formVersion,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (requestedVersion !== formVersion) return;
			if (data && data.environment) updateEnvironment(data.environment);
			renderPreviewResult(previewHost, data, deps);
		});

		loadLatestButton.addEventListener('click', async () => {
			const requestedVersion = formVersion;
			const symbolValue = trimFormValue(symbol.value).toUpperCase();
			if (!ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) {
				showError(latestAlertStatus, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
				return;
			}
			const data = await sendRequest({
				definition: { method: 'GET', path: '/api/alerts', label: 'Load latest alert levels', requiredRole: 'admin.viewer' },
				path: '/api/alerts',
				query: { symbol: symbolValue, limit: '1' },
				button: loadLatestButton,
				output: latestAlertStatus,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (requestedVersion !== formVersion || trimFormValue(symbol.value).toUpperCase() !== symbolValue) {
				return;
			}
			const alert = data && Array.isArray(data.alerts) ? data.alerts[0] : null;
			if (!alert) {
				latestAlert = null;
				latestCandidate = null;
				latestAlertStatus.textContent = `No stored alert found for ${symbolValue}.`;
				return;
			}
			const candidate = parseAlertTradeCandidate(alert, { asObject });
			if (candidate.symbol && candidate.symbol !== symbolValue) {
				latestAlertStatus.textContent = 'The latest alert did not match the requested symbol.';
				return;
			}
			const enrichment = asObject(alert.enrichmentData);
			const traderIntent = asObject(alert.traderIntent);
			const validPrice = (...values) => values.map(trimFormValue).find((value) => (
				/^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) && Number(value) > 0
			)) || '';
			const invalidation = validPrice(traderIntent.invalidation, enrichment.invalidation_level, enrichment.invalidationLevel);
			const target = validPrice(traderIntent.target, enrichment.target_level, enrichment.targetLevel);
			latestAlert = alert;
			latestCandidate = candidate;
			if (candidate.side) side.value = candidate.side;
			if (candidate.price) entryPrice.value = candidate.price;
			if (invalidation) stopPrice.value = invalidation;
			if (target) takeProfitPrice.value = target;
			invalidateValidation();
			latestAlertStatus.textContent = invalidation && target
				? `Loaded ${alert.id || 'latest alert'}; set the stop-limit price and review all levels.`
				: `Loaded ${alert.id || 'latest alert'}, but it has no complete invalidation/target pair.`;
		});

		dryRunButton.addEventListener('click', async () => {
			invalidateValidation();
			const currentVersion = formVersion;
			const payload = buildPayload(true);
			if (!ORDER_LIST_QUERY_VALIDATION.symbol(payload.symbol)) {
				showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
				return;
			}
			const data = await sendRequest({
				definition: { method: 'POST', path: '/api/trading/binance/orders', label: 'Validate Spot bracket', requiredRole: 'admin.operator' },
				path: '/api/trading/binance/orders',
				body: payload,
				button: dryRunButton,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (data && data.success && currentVersion === formVersion) {
				dryRunSuccessful = true;
				updateEnvironment(data.environment);
				validationNotice.replaceChildren(element('p', {
					className: 'status-badge status-ready',
					text: `Bracket validated (${data.environment || currentEnvironment}); the pending OCO exits arm after the LIMIT entry fills.`,
				}));
				confirmInput.disabled = false;
				checkSubmitReadiness();
			}
		});

		submitButton.addEventListener('click', async () => {
			if (submitButton.disabled) return;
			const payload = buildPayload(false);
			if (!liveIdempotencyKey) {
				liveIdempotencyKey = `bracket-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
			}
			payload.idempotencyKey = liveIdempotencyKey;
			const data = await sendRequest({
				definition: { method: 'POST', path: '/api/trading/binance/orders', label: 'Submit live bracket', requiredRole: 'admin.operator' },
				path: '/api/trading/binance/orders',
				body: payload,
				headers: { 'idempotency-key': liveIdempotencyKey },
				button: submitButton,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (data && data.success) {
				submitButton.disabled = true;
				validationNotice.replaceChildren(element('p', {
					className: 'status-badge status-ready',
					text: `Bracket submitted: #${data.orderList?.orderListId || 'submitted'}`,
				}));
			}
		});

		return form;
	}

	function createOrderListForm(deps = {}) {
		const { element, addField, sendRequest, showError, createEmptyState, createCopyButton, createTimestamp } = deps;
		const definition = { method: 'GET', path: '/api/trading/binance/orders', label: 'Load recent orders' };
		const form = element('form', { className: 'operation-card' });
		form.append(
			element('h3', { text: definition.label }),
			element('code', { text: `${definition.method} ${definition.path}` }),
		);
		const symbol = addField(form, 'Symbol', 'symbol', { placeholder: 'BTCUSDT', required: true });
		const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 100, value: 50 });
		const button = element('button', { text: definition.label });
		button.type = 'submit';
		const environmentBadge = element('p', { className: 'order-environment', text: 'Environment: —' });
		const list = element('div', { className: 'form-fields' });
		const output = element('div', { className: 'response-block', text: 'No request sent.' });
		form.append(button, environmentBadge, list, output);

		let listRequestVersion = 0;
		const invalidateListRequest = () => {
			listRequestVersion += 1;
			list.replaceChildren();
			environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
			button.disabled = false;
			output.className = 'response-block request-state';
			output.textContent = 'Filters changed. Submit to load recent orders.';
		};
		symbol.addEventListener('input', invalidateListRequest);
		limit.addEventListener('input', invalidateListRequest);

		const renderOrders = (orders, environment) => {
			list.replaceChildren();
			environmentBadge.replaceChildren(formatOrderEnvironment(environment, { element }));
			if (!orders.length) {
				list.append(createEmptyState('No recent orders found.'));
				return;
			}
			orders.forEach((order) => list.append(createOrderCard(order, { element, createCopyButton, createTimestamp })));
		};

		form.addEventListener('submit', async (event) => {
			event.preventDefault();
			list.replaceChildren();
			environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
			const requestVersion = ++listRequestVersion;
			const query = {};
			const symbolValue = trimFormValue(symbol.value).toUpperCase();
			if (ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) query.symbol = symbolValue;
			const limitValue = trimFormValue(limit.value);
			if (limitValue && ORDER_LIST_QUERY_VALIDATION.limit(limitValue)) query.limit = String(Number(limitValue));
			if (!query.symbol) {
				showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
				return;
			}
			const data = await sendRequest({
				definition,
				path: definition.path,
				query,
				button,
				output,
				isCurrent: () => requestVersion === listRequestVersion,
				formatResponse: ({ summary, status: responseStatus, elapsed }) => (
					`${summary}\nHTTP ${responseStatus} · ${elapsed} ms`
				),
			});
			if (requestVersion === listRequestVersion && data && Array.isArray(data.orders)) {
				renderOrders(data.orders, data.environment);
			}
		});

		form.setSymbol = (nextSymbol) => {
			symbol.value = trimFormValue(nextSymbol).toUpperCase();
		};

		return form;
	}

	function createOrderLookupForm(deps = {}) {
		const { element, addField, sendRequest, showError, createCopyButton, createTimestamp } = deps;
		const definition = { method: 'GET', path: '/api/trading/binance/orders', label: 'Get single order' };
		const form = element('form', { className: 'operation-card' });
		form.append(
			element('h3', { text: definition.label }),
			element('code', { text: `${definition.method} ${definition.path}` }),
		);
		const symbol = addField(form, 'Symbol', 'symbol', { placeholder: 'BTCUSDT', required: true });
		const orderId = addField(form, 'Order ID', 'path-orderId', { type: 'number', min: 1, placeholder: 'Binance numeric order ID' });
		const origClientOrderId = addField(form, 'origClientOrderId', 'path-origClientOrderId', {
			placeholder: '1-36 safe characters (A-Z a-z 0-9 . _ : -)',
			pattern: '^[A-Za-z0-9._:-]{1,36}$',
			maxLength: 36,
		});
		const button = element('button', { text: definition.label });
		button.type = 'submit';
		const environmentBadge = element('p', { className: 'order-environment', text: 'Environment: —' });
		const result = element('div');
		const output = element('div', { className: 'response-block', text: 'No request sent.' });
		const hint = element('p', { className: 'hint', text: 'Provide either orderId or origClientOrderId to query a single order.' });
		form.append(button, environmentBadge, hint, result, output);

		let lookupRequestVersion = 0;
		const invalidateLookup = () => {
			lookupRequestVersion += 1;
			result.replaceChildren();
			environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
			button.disabled = false;
			output.className = 'response-block request-state';
			output.textContent = 'Filters changed. Submit to load order.';
		};
		symbol.addEventListener('input', invalidateLookup);
		orderId.addEventListener('input', invalidateLookup);
		origClientOrderId.addEventListener('input', invalidateLookup);

		form.addEventListener('submit', async (event) => {
			event.preventDefault();
			result.replaceChildren();
			environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
			const requestVersion = ++lookupRequestVersion;
			const symbolValue = trimFormValue(symbol.value).toUpperCase();
			const orderIdValue = trimFormValue(orderId.value);
			const origClientOrderIdValue = trimFormValue(origClientOrderId.value);
			if (!ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) {
				showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
				return;
			}
			if (!orderIdValue && !origClientOrderIdValue) {
				showError(output, 'orderId or origClientOrderId is required for single-order lookup.');
				return;
			}
			if (orderIdValue && origClientOrderIdValue) {
				showError(output, 'Provide exactly one order identifier.');
				return;
			}
			if (orderIdValue && !ORDER_LIST_QUERY_VALIDATION.orderId(orderIdValue)) {
				showError(output, 'orderId must be a positive integer.');
				return;
			}
			if (origClientOrderIdValue && !ORDER_LIST_QUERY_VALIDATION.origClientOrderId(origClientOrderIdValue)) {
				showError(output, 'origClientOrderId must contain 1-36 safe characters (letters, numbers, ., _, :, -).');
				return;
			}
			const query = { symbol: symbolValue };
			if (orderIdValue) query.orderId = orderIdValue.replace(/^0+(?=\d)/, '');
			else if (origClientOrderIdValue) query.origClientOrderId = origClientOrderIdValue;
			const data = await sendRequest({
				definition,
				path: definition.path,
				query,
				button,
				output,
				isCurrent: () => requestVersion === lookupRequestVersion,
				formatResponse: ({ summary, status: responseStatus, elapsed }) => (
					`${summary}\nHTTP ${responseStatus} · ${elapsed} ms`
				),
			});
			if (requestVersion === lookupRequestVersion && data && data.order) {
				environmentBadge.replaceChildren(formatOrderEnvironment(data.environment, { element }));
				result.replaceChildren(createOrderCard(data.order, { element, createCopyButton, createTimestamp }));
			}
		});

		return form;
	}

	let confirmPanelSeq = 0;

	const safeFocus = (target) => {
		if (target && typeof target.focus === 'function' && !target.disabled) {
			target.focus();
			return true;
		}
		return false;
	};

	const getActiveDomElement = () => (
		typeof document !== 'undefined' && document && document.activeElement ? document.activeElement : null
	);

	const isNodeInside = (container, target) => {
		let node = target;
		while (node) {
			if (node === container) return true;
			node = node.parentNode || null;
		}
		return false;
	};

	const shouldRestoreInvalidationFocus = (focusedBefore, confirmObj, listEl) => {
		if (!focusedBefore) return true;
		if (typeof document !== 'undefined' && focusedBefore === document.body) return true;
		if (confirmObj && confirmObj.host && isNodeInside(confirmObj.host, focusedBefore)) return true;
		if (confirmObj && confirmObj.panel && confirmObj.panel.element && isNodeInside(confirmObj.panel.element, focusedBefore)) return true;
		if (listEl && isNodeInside(listEl, focusedBefore)) return true;
		return false;
	};

	const getConfirmInvalidationMessage = (t, reasonKey) => {
		const defaults = {
			order_changed: 'Confirmation canceled because the order state changed. Review the updated order and confirm again.',
			order_removed: 'Confirmation canceled because the order is no longer in the open orders snapshot.',
			bracket_changed: 'Confirmation canceled because the bracket state changed. Review the updated bracket and confirm again.',
			bracket_removed: 'Confirmation canceled because the bracket is no longer in the active brackets snapshot.',
			reservation_changed: 'Confirmation canceled because the reservation state changed. Review the updated reservation and confirm again.',
			reservation_removed: 'Confirmation canceled because the reservation is no longer awaiting reconciliation.',
			environment_changed: 'Confirmation canceled because the active execution environment changed.',
			role_changed: 'Confirmation canceled because your operator permissions changed.',
			refresh_failed: 'Confirmation canceled because the latest snapshot refresh failed.',
			snapshot_stale: 'Confirmation canceled because the snapshot became stale. Refresh before confirming.',
			auth_changed: 'Confirmation canceled because authentication state changed.',
			inputs_changed: 'Confirmation canceled because the form inputs changed. Review and confirm again.',
		};
		const fallback = defaults[reasonKey] || defaults.snapshot_stale;
		return t(`orders.confirm.invalidated.${reasonKey}`, { default: fallback });
	};

	const createConfirmStatusRegion = (deps = {}) => {
		const { element } = deps;
		const t = resolveT(deps);
		const region = element('p', {
			className: 'orders-confirm-status',
			attributes: {
				role: 'status',
				'aria-live': 'polite',
				tabindex: '-1',
			},
		});
		region.hidden = true;
		return {
			element: region,
			announce(reasonKey) {
				region.textContent = getConfirmInvalidationMessage(t, reasonKey);
				region.hidden = false;
			},
			clear() {
				region.textContent = '';
				region.hidden = true;
			},
		};
	};

	const buildOrderConfirmIdentity = (order, environment, cancelPayload, isOperator) => {
		const env = trimFormValue(environment).toLowerCase();
		const symbol = trimFormValue(order && order.symbol).toUpperCase();
		const orderId = order && order.orderId !== undefined && order.orderId !== null ? String(order.orderId) : '';
		const clientOrderId = trimFormValue(order && (order.origClientOrderId || order.clientOrderId));
		const idPart = orderId ? `order:${orderId}` : `client:${clientOrderId}`;
		const key = `${env}|${symbol}|${idPart}`;
		const fingerprint = JSON.stringify({
			environment: env,
			symbol,
			orderId,
			clientOrderId,
			side: trimFormValue(order && order.side).toUpperCase(),
			type: trimFormValue(order && order.type).toUpperCase(),
			status: trimFormValue(order && order.status).toUpperCase(),
			price: order && order.price !== undefined ? String(order.price) : '',
			stopPrice: order && order.stopPrice !== undefined ? String(order.stopPrice) : '',
			origQty: order && order.origQty !== undefined ? String(order.origQty) : '',
			executedQty: order && order.executedQty !== undefined ? String(order.executedQty) : '',
			cummulativeQuoteQty: order && order.cummulativeQuoteQty !== undefined ? String(order.cummulativeQuoteQty) : '',
			timeInForce: trimFormValue(order && order.timeInForce).toUpperCase(),
			isOperator: Boolean(isOperator),
			cancelPayload: cancelPayload || null,
		});
		return { key, fingerprint, environment: env };
	};

	const buildBracketConfirmIdentity = (bracket, activeEnvironment, cancelTarget, isOperator) => {
		const activeEnv = trimFormValue(activeEnvironment).toLowerCase();
		const bracketEnv = trimFormValue(bracket && bracket.environment).toLowerCase();
		const symbol = trimFormValue(bracket && bracket.symbol).toUpperCase();
		const orderListId = bracket && bracket.orderListId !== undefined && bracket.orderListId !== null
			? String(bracket.orderListId)
			: '';
		const listClientOrderId = trimFormValue(bracket && bracket.listClientOrderId);
		const req = defaultAsObject(bracket && bracket.request);
		const orderList = defaultAsObject(bracket && bracket.orderList);
		const orderReports = Array.isArray(orderList.orderReports)
			? orderList.orderReports.map((rep) => {
				const r = defaultAsObject(rep);
				return {
					orderId: r.orderId !== undefined && r.orderId !== null ? String(r.orderId) : '',
					clientOrderId: trimFormValue(r.clientOrderId || r.origClientOrderId),
					status: trimFormValue(r.status).toUpperCase(),
					side: trimFormValue(r.side).toUpperCase(),
					type: trimFormValue(r.type).toUpperCase(),
					origQty: r.origQty !== undefined ? String(r.origQty) : '',
					executedQty: r.executedQty !== undefined ? String(r.executedQty) : '',
					cummulativeQuoteQty: r.cummulativeQuoteQty !== undefined ? String(r.cummulativeQuoteQty) : '',
					price: r.price !== undefined ? String(r.price) : '',
					stopPrice: r.stopPrice !== undefined ? String(r.stopPrice) : '',
				};
			})
			: [];
		const key = `${bracketEnv}|${symbol}|bracket:${orderListId || listClientOrderId}`;
		const fingerprint = JSON.stringify({
			activeEnvironment: activeEnv,
			bracketEnvironment: bracketEnv,
			symbol,
			orderListId,
			listClientOrderId,
			status: trimFormValue(bracket && bracket.status).toUpperCase(),
			pendingFillReconcile: Boolean(bracket && bracket.pendingFillReconcile),
			request: {
				side: trimFormValue(req.side).toUpperCase(),
				quantity: req.quantity !== undefined ? String(req.quantity) : '',
				price: req.price !== undefined ? String(req.price) : '',
				takeProfitPrice: req.takeProfitPrice !== undefined ? String(req.takeProfitPrice) : '',
				stopPrice: req.stopPrice !== undefined ? String(req.stopPrice) : '',
				stopLimitPrice: req.stopLimitPrice !== undefined ? String(req.stopLimitPrice) : '',
				entryExpiresAt: req.entryExpiresAt !== undefined ? String(req.entryExpiresAt) : '',
			},
			orderReports,
			cancelTarget: cancelTarget || null,
			isOperator: Boolean(isOperator),
		});
		return { key, fingerprint, environment: activeEnv };
	};

	const buildReservationSnapshotFingerprint = (reservation) => JSON.stringify({
		id: trimFormValue(reservation && reservation.id),
		status: trimFormValue(reservation && reservation.status).toLowerCase(),
		ambiguousReason: trimFormValue(reservation && reservation.ambiguousReason),
		updatedAt: trimFormValue(reservation && reservation.updatedAt),
		symbol: trimFormValue(defaultAsObject(reservation && reservation.signalContext).symbol).toUpperCase(),
	});

	function createConfirmationPanel({
		promptText,
		confirmLabel,
		cancelLabel,
		ariaLabel,
		onConfirm,
		onCancel,
		isActive,
	}, deps = {}) {
		const { element } = deps;
		const promptId = `orders-confirm-prompt-${++confirmPanelSeq}`;
		const panel = element('div', {
			className: 'orders-confirm-panel',
			attributes: {
				role: 'region',
				'aria-label': ariaLabel || promptText,
				'aria-describedby': promptId,
			},
		});
		const promptEl = element('p', {
			text: promptText,
			attributes: { id: promptId },
		});
		panel.append(promptEl);
		const actions = element('div', { className: 'orders-confirm-actions' });
		const confirmBtn = element('button', { text: confirmLabel, className: 'status-danger' });
		confirmBtn.type = 'button';
		const dismissBtn = element('button', { text: cancelLabel });
		dismissBtn.type = 'button';

		let deactivated = false;
		const canAct = () => !deactivated && (typeof isActive !== 'function' || isActive());

		const deactivate = () => {
			deactivated = true;
			confirmBtn.disabled = true;
			dismissBtn.disabled = true;
		};

		confirmBtn.addEventListener('click', () => {
			if (!canAct()) return;
			if (typeof onConfirm === 'function') onConfirm();
		});
		dismissBtn.addEventListener('click', () => {
			if (deactivated) return;
			if (typeof onCancel === 'function') onCancel();
		});
		panel.addEventListener('keydown', (event) => {
			if (deactivated) return;
			if (event && event.key === 'Escape') {
				if (typeof event.preventDefault === 'function') event.preventDefault();
				if (typeof event.stopPropagation === 'function') event.stopPropagation();
				if (typeof onCancel === 'function') onCancel();
			}
		});

		actions.append(confirmBtn, dismissBtn);
		panel.append(actions);
		panel.confirmBtn = confirmBtn;
		panel.dismissBtn = dismissBtn;
		panel.deactivate = deactivate;
		return panel;
	}

	function createOpenOrdersTab(deps = {}, state = {}) {
		const { element, addField, sendRequest, showError, createEmptyState, createCopyButton, createTimestamp } = deps;
		const t = resolveT(deps);
		const panel = element('section', { className: 'orders-panel', attributes: { 'data-tab-panel': 'open' } });

		const toolbar = element('form', { className: 'orders-toolbar' });
		const symbolField = addField(toolbar, t('orders.filter.symbol', { default: 'Symbol' }), 'open-symbol', {
			placeholder: t('orders.filter.symbolPlaceholder', { default: 'All symbols (e.g. BTCUSDT)' }),
		});
		const sideField = addField(toolbar, t('orders.filter.side', { default: 'Side' }), 'open-side', { tag: 'select' });
		[
			['', t('orders.filter.sideAll', { default: 'All sides' })],
			['BUY', 'BUY'],
			['SELL', 'SELL'],
		].forEach(([val, label]) => {
			const opt = element('option', { text: label });
			opt.value = val;
			sideField.append(opt);
		});
		const refreshBtn = element('button', { text: t('orders.action.refresh', { default: 'Refresh' }) });
		refreshBtn.type = 'submit';
		toolbar.append(refreshBtn);

		const envBadge = element('p', { className: 'order-environment', text: 'Environment: —' });
		const confirmStatus = createConfirmStatusRegion(deps);
		const errorBanner = element('div', { className: 'orders-partial-errors-host' });
		const list = element('div', { className: 'form-fields' });
		const output = element('div', { className: 'response-block', text: 'No request sent.' });
		panel.append(toolbar, envBadge, confirmStatus.element, errorBanner, list, output);

		let lastOrders = [];
		let lastEnvironment = null;
		let requestVersion = 0;
		let activeConfirm = null;

		const clearActiveConfirm = ({ deactivate = true } = {}) => {
			if (activeConfirm && deactivate && activeConfirm.panel && typeof activeConfirm.panel.deactivate === 'function') {
				activeConfirm.panel.deactivate();
			}
			activeConfirm = null;
		};

		const invalidateConfirmation = (reasonKey, { focusFallback = true, restoreBtn = null } = {}) => {
			if (!activeConfirm) return false;
			const focusedBefore = getActiveDomElement();
			const restoreFocusOnInvalidate = focusFallback && shouldRestoreInvalidationFocus(focusedBefore, activeConfirm, list);
			clearActiveConfirm({ deactivate: true });
			confirmStatus.announce(reasonKey);
			renderOrders({ preserveConfirm: false });
			if (restoreFocusOnInvalidate) {
				if (!safeFocus(restoreBtn)) {
					safeFocus(confirmStatus.element);
				}
			}
			return true;
		};

		const renderOrders = ({ preserveConfirm = true } = {}) => {
			const focusedBefore = getActiveDomElement();
			const restoreFocusOnInvalidate = shouldRestoreInvalidationFocus(focusedBefore, activeConfirm, list);
			let prevFocusRole = null;
			if (activeConfirm && activeConfirm.panel && focusedBefore) {
				if (focusedBefore === activeConfirm.panel.confirmBtn) prevFocusRole = 'confirm';
				else if (focusedBefore === activeConfirm.panel.dismissBtn) prevFocusRole = 'dismiss';
			}

			const priorConfirm = preserveConfirm ? activeConfirm : null;
			let matchedExistingConfirm = false;
			let invalidatedReason = null;
			let restoreCancelBtn = null;
			let restoredFocusEl = null;

			list.replaceChildren();
			const sideFilter = trimFormValue(sideField.value).toUpperCase();
			const filtered = sideFilter
				? lastOrders.filter((order) => String((order && order.side) || '').toUpperCase() === sideFilter)
				: lastOrders;

			const isOperator = isOperatorRole(deps);

			if (!filtered.length) {
				if (priorConfirm) {
					invalidatedReason = !isOperator ? 'role_changed' : (
						priorConfirm.environment && lastEnvironment && priorConfirm.environment !== trimFormValue(lastEnvironment).toLowerCase()
							? 'environment_changed'
							: 'order_removed'
					);
				}
				list.append(createEmptyState(t('orders.open.empty', { default: 'No open orders found.' })));
				if (invalidatedReason) {
					clearActiveConfirm({ deactivate: true });
					confirmStatus.announce(invalidatedReason);
					if (restoreFocusOnInvalidate) {
						safeFocus(confirmStatus.element);
					}
				}
				return;
			}

			filtered.forEach((order) => {
				const card = createOrderCard(order, { element, createCopyButton, createTimestamp });
				const progress = computeFillProgress(order);
				const progressWrap = element('div', { className: 'orders-fill-progress' });
				progressWrap.append(element('p', {
					className: 'hint',
					text: t('orders.open.filledProgress', {
						default: 'Filled {executed} / {orig} ({pct}%)',
						executed: progress.executed,
						orig: progress.orig,
						pct: progress.pct,
					}),
				}));
				const bar = element('div', { className: 'orders-fill-bar' });
				const inner = element('div', { className: 'orders-fill-bar-inner', style: `width:${progress.pct}%` });
				bar.append(inner);
				progressWrap.append(bar);
				card.append(progressWrap);

				const rowActions = element('div', { className: 'orders-row-actions' });
				const observeHost = element('div');
				const observeBtn = element('button', { text: t('orders.action.observe', { default: 'Inspect (observation)' }) });
				observeBtn.type = 'button';
				observeBtn.addEventListener('click', async () => {
					const built = buildObservationQuery({
						symbol: order && order.symbol,
						orderId: order && order.orderId,
						origClientOrderId: order && order.orderId ? undefined : (order && (order.origClientOrderId || order.clientOrderId)),
					});
					if (!built.ok) {
						showError(output, built.error);
						return;
					}
					const data = await sendRequest({
						definition: { method: 'GET', path: '/api/trading/binance/orders', label: 'Observe open order', requiredRole: 'admin.viewer' },
						path: '/api/trading/binance/orders',
						query: built.query,
						button: observeBtn,
						output,
						formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
					});
					renderObservationResult(observeHost, data, deps);
				});
				rowActions.append(observeBtn);

				const confirmHost = element('div');
				const cancelCheck = buildCancelPayload({
					symbol: order && order.symbol,
					orderId: order && order.orderId,
					origClientOrderId: order && order.orderId ? undefined : (order && (order.origClientOrderId || order.clientOrderId)),
				});
				const identity = buildOrderConfirmIdentity(order, lastEnvironment, cancelCheck.ok ? cancelCheck.payload : null, isOperator);

				if (isOperator) {
					const cancelBtn = element('button', { text: t('orders.action.cancel', { default: 'Cancel Order' }) });
					cancelBtn.type = 'button';
					if (!cancelCheck.ok) {
						cancelBtn.disabled = true;
						cancelBtn.title = t('orders.open.noIdentifier', { default: 'Cannot cancel: missing orderId and clientOrderId.' });
					}

					const openConfirmForOrder = () => {
						if (!cancelCheck.ok || !isOperatorRole(deps)) return;
						confirmStatus.clear();
						if (activeConfirm) {
							if (activeConfirm.panel && typeof activeConfirm.panel.deactivate === 'function') {
								activeConfirm.panel.deactivate();
							}
							if (activeConfirm.host && typeof activeConfirm.host.replaceChildren === 'function') {
								activeConfirm.host.replaceChildren();
							}
						}
						const refLabel = cancelCheck.payload.orderId
							? `orderId #${cancelCheck.payload.orderId}`
							: `clientOrderId ${cancelCheck.payload.origClientOrderId}`;
						const currentIdentity = buildOrderConfirmIdentity(order, lastEnvironment, cancelCheck.payload, isOperatorRole(deps));
						let token = null;
						const confirmPanel = createConfirmationPanel({
							ariaLabel: t('orders.confirm.regionLabel', {
								default: 'Confirm action for {target}',
								target: `${cancelCheck.payload.symbol} (${refLabel})`,
							}),
							promptText: t('orders.cancel.confirmPrompt', {
								default: 'Cancel {symbol} ({ref})? This sends DELETE /api/trading/binance/orders.',
								symbol: cancelCheck.payload.symbol,
								ref: refLabel,
							}),
							confirmLabel: t('orders.action.confirmCancel', { default: 'Confirm Cancel' }),
							cancelLabel: t('orders.action.dismiss', { default: 'Dismiss' }),
							isActive: () => activeConfirm === token && isOperatorRole(deps),
							onCancel: () => {
								if (activeConfirm !== token) return;
								const currentHost = token.host || confirmHost;
								const currentTrigger = token.triggerBtn || cancelBtn;
								clearActiveConfirm({ deactivate: true });
								currentHost.replaceChildren();
								safeFocus(currentTrigger);
							},
							onConfirm: async () => {
								if (activeConfirm !== token || !isOperatorRole(deps)) return;
								const currentHost = token.host || confirmHost;
								const currentTrigger = token.triggerBtn || cancelBtn;
								clearActiveConfirm({ deactivate: true });
								const data = await sendRequest({
									definition: { method: 'DELETE', path: '/api/trading/binance/orders', label: 'Cancel order', requiredRole: 'admin.operator' },
									path: '/api/trading/binance/orders',
									body: cancelCheck.payload,
									button: currentTrigger,
									output,
									formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
								});
								currentHost.replaceChildren();
								if (data && data.success) {
									load();
								}
							},
						}, deps);
						token = {
							key: currentIdentity.key,
							fingerprint: currentIdentity.fingerprint,
							environment: currentIdentity.environment,
							panel: confirmPanel,
							host: confirmHost,
							triggerBtn: cancelBtn,
						};
						activeConfirm = token;
						confirmHost.replaceChildren(confirmPanel);
						safeFocus(confirmPanel.dismissBtn);
					};

					cancelBtn.addEventListener('click', openConfirmForOrder);
					rowActions.append(cancelBtn);

					if (priorConfirm && priorConfirm.key === identity.key) {
						if (priorConfirm.fingerprint === identity.fingerprint && cancelCheck.ok) {
							matchedExistingConfirm = true;
							priorConfirm.host = confirmHost;
							priorConfirm.triggerBtn = cancelBtn;
							confirmHost.replaceChildren(priorConfirm.panel);
							if (prevFocusRole === 'confirm') restoredFocusEl = priorConfirm.panel.confirmBtn;
							else if (prevFocusRole === 'dismiss') restoredFocusEl = priorConfirm.panel.dismissBtn;
						} else {
							invalidatedReason = 'order_changed';
							restoreCancelBtn = cancelBtn;
						}
					} else if (priorConfirm) {
						const priorParts = priorConfirm.key.split('|');
						const nextParts = identity.key.split('|');
						if (priorParts.slice(1).join('|') === nextParts.slice(1).join('|') && priorParts[0] !== nextParts[0]) {
							invalidatedReason = 'environment_changed';
							restoreCancelBtn = cancelBtn;
						}
					}
				} else if (priorConfirm && priorConfirm.key === identity.key) {
					invalidatedReason = 'role_changed';
				}

				card.append(rowActions, confirmHost, observeHost);
				list.append(card);
			});

			if (restoredFocusEl) {
				safeFocus(restoredFocusEl);
			}

			if (priorConfirm && !matchedExistingConfirm) {
				const reason = invalidatedReason || (!isOperator ? 'role_changed' : (
					priorConfirm.environment && lastEnvironment && priorConfirm.environment !== trimFormValue(lastEnvironment).toLowerCase()
						? 'environment_changed'
						: 'order_removed'
				));
				clearActiveConfirm({ deactivate: true });
				confirmStatus.announce(reason);
				if (restoreFocusOnInvalidate) {
					if (!safeFocus(restoreCancelBtn)) {
						safeFocus(confirmStatus.element);
					}
				}
			}
		};

		const load = async () => {
			const current = ++requestVersion;
			const query = {};
			const symbolValue = trimFormValue(symbolField.value).toUpperCase();
			if (symbolValue) {
				if (!ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) {
					showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
					return { ok: false, skipped: true };
				}
				query.symbol = symbolValue;
			}
			let data;
			try {
				data = await sendRequest({
					definition: { method: 'GET', path: '/api/trading/binance/orders/open', label: 'Load open orders', requiredRole: 'admin.viewer' },
					path: '/api/trading/binance/orders/open',
					query,
					button: refreshBtn,
					output,
					isCurrent: () => current === requestVersion,
					formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
				});
			} catch (err) {
				if (current !== requestVersion) return { ok: false, skipped: true };
				const message = (err && err.message) ? err.message : 'Failed to load open orders.';
				showError(output, message);
				return { ok: false, stale: true, error: message };
			}
			if (current !== requestVersion) return { ok: false, skipped: true };
			if (!data) return { ok: false, stale: true };
			lastEnvironment = data.environment || lastEnvironment;
			envBadge.replaceChildren(formatOrderEnvironment(lastEnvironment, { element }));
			lastOrders = Array.isArray(data.orders) ? data.orders : [];
			if (typeof state.onCountUpdate === 'function') {
				state.onCountUpdate('open', typeof data.count === 'number' ? data.count : lastOrders.length);
			}

			errorBanner.replaceChildren();
			const errors = Array.isArray(data.errors) ? data.errors : [];
			if (errors.length) {
				const box = element('div', { className: 'orders-partial-errors' });
				box.append(element('strong', {
					text: t('orders.open.partialErrors', { default: 'Partial query errors ({count} symbol(s))', count: errors.length }),
				}));
				const ul = element('ul');
				errors.forEach((err) => {
					ul.append(element('li', {
						text: `${formatOrderValue(err && err.symbol)} [${formatOrderValue(err && err.code)}]: ${formatOrderValue(err && err.error)}`,
					}));
				});
				box.append(ul);
				errorBanner.append(box);
			}

			renderOrders();
			return { ok: true, environment: lastEnvironment };
		};

		const cancelInFlight = () => {
			requestVersion += 1;
			refreshBtn.disabled = false;
		};

		toolbar.addEventListener('submit', (event) => {
			event.preventDefault();
			if (typeof state.onRequestRefresh === 'function') {
				state.onRequestRefresh('open', 'manual');
			} else {
				load();
			}
		});
		sideField.addEventListener('change', renderOrders);

		return { element: panel, load, cancelInFlight, invalidateConfirmation };
	}

	function createBracketsTab(deps = {}, state = {}) {
		const { element, addField, sendRequest, showError, createEmptyState, createTimestamp } = deps;
		const t = resolveT(deps);
		const panel = element('section', { className: 'orders-panel', attributes: { 'data-tab-panel': 'brackets' } });

		const toolbar = element('form', { className: 'orders-toolbar' });
		const symbolField = addField(toolbar, t('orders.filter.symbol', { default: 'Symbol' }), 'bracket-filter-symbol', {
			placeholder: t('orders.filter.symbolPlaceholder', { default: 'All symbols (e.g. BTCUSDT)' }),
		});
		const envField = addField(toolbar, t('orders.filter.environment', { default: 'Environment' }), 'bracket-filter-env', { tag: 'select' });
		[['', 'All'], ['testnet', 'testnet'], ['demo', 'demo'], ['live', 'live']].forEach(([val, label]) => {
			const opt = element('option', { text: label });
			opt.value = val;
			envField.append(opt);
		});
		const refreshBtn = element('button', { text: t('orders.action.refresh', { default: 'Refresh' }) });
		refreshBtn.type = 'submit';
		toolbar.append(refreshBtn);

		const envBadge = element('p', { className: 'order-environment', text: 'Environment: —' });
		const confirmStatus = createConfirmStatusRegion(deps);
		const list = element('div', { className: 'form-fields' });
		const loadMoreBtn = element('button', { text: t('orders.action.loadMore', { default: 'Load older entries' }) });
		loadMoreBtn.type = 'button';
		loadMoreBtn.disabled = true;
		const output = element('div', { className: 'response-block', text: 'No request sent.' });
		panel.append(toolbar, envBadge, confirmStatus.element, list, loadMoreBtn, output);

		let requestVersion = 0;
		let loadedBrackets = [];
		let nextCursor = null;
		let hasMore = false;
		let activeEnvironment = null;
		let activeConfirm = null;

		const isEnvironmentMatched = (bracket) => {
			const bracketEnv = trimFormValue(bracket && bracket.environment).toLowerCase();
			if (!activeEnvironment || !bracketEnv) return false;
			return bracketEnv === activeEnvironment;
		};

		const clearActiveConfirm = ({ deactivate = true } = {}) => {
			if (activeConfirm && deactivate && activeConfirm.panel && typeof activeConfirm.panel.deactivate === 'function') {
				activeConfirm.panel.deactivate();
			}
			activeConfirm = null;
		};

		const invalidateConfirmation = (reasonKey, { focusFallback = true } = {}) => {
			if (!activeConfirm) return false;
			const focusedBefore = getActiveDomElement();
			const restoreFocusOnInvalidate = focusFallback && shouldRestoreInvalidationFocus(focusedBefore, activeConfirm, list);
			clearActiveConfirm({ deactivate: true });
			confirmStatus.announce(reasonKey);
			renderBrackets(loadedBrackets, { preserveConfirm: false });
			if (restoreFocusOnInvalidate) {
				safeFocus(confirmStatus.element);
			}
			return true;
		};

		const renderBrackets = (brackets, { preserveConfirm = true } = {}) => {
			const focusedBefore = getActiveDomElement();
			const restoreFocusOnInvalidate = shouldRestoreInvalidationFocus(focusedBefore, activeConfirm, list);
			let prevFocusRole = null;
			if (activeConfirm && activeConfirm.panel && focusedBefore) {
				if (focusedBefore === activeConfirm.panel.confirmBtn) prevFocusRole = 'confirm';
				else if (focusedBefore === activeConfirm.panel.dismissBtn) prevFocusRole = 'dismiss';
			}

			const priorConfirm = preserveConfirm ? activeConfirm : null;
			let matchedExistingConfirm = false;
			let invalidatedReason = null;
			let restoreCancelBtn = null;
			let restoredFocusEl = null;

			list.replaceChildren();
			const isOperator = isOperatorRole(deps);
			if (!brackets.length) {
				if (priorConfirm) {
					invalidatedReason = !isOperator ? 'role_changed' : 'bracket_removed';
				}
				list.append(createEmptyState(t('orders.brackets.empty', { default: 'No active OTOCO brackets found.' })));
				if (invalidatedReason) {
					clearActiveConfirm({ deactivate: true });
					confirmStatus.announce(invalidatedReason);
					if (restoreFocusOnInvalidate) {
						safeFocus(confirmStatus.element);
					}
				}
				return;
			}
			brackets.forEach((bracket) => {
				const req = defaultAsObject(bracket && bracket.request);
				const envMatches = isEnvironmentMatched(bracket);
				const envMismatchTitle = `Disabled: bracket environment (${formatOrderValue(bracket && bracket.environment)}) does not match active execution environment (${formatOrderValue(activeEnvironment)}).`;
				const card = element('article', { className: 'operation-card order-card' });
				const heading = element('h3', {
					text: `${formatOrderValue(bracket && bracket.symbol)} · OTOCO #${formatOrderValue(bracket && bracket.orderListId)}`,
				});
				card.append(heading);

				const badges = element('div', { className: 'orders-row-actions' });
				badges.append(
					element('span', { className: 'status-badge status-ready', text: formatOrderValue(bracket && bracket.status) }),
					formatOrderEnvironment(bracket && bracket.environment, { element }),
				);
				if (bracket && bracket.pendingFillReconcile) {
					badges.append(element('span', {
						className: 'status-badge status-danger',
						text: t('orders.brackets.pendingFillReconcile', { default: 'Pending fill reconcile' }),
					}));
				}
				const rr = computeImpliedRiskReward(req);
				if (rr !== null) {
					badges.append(element('span', {
						className: 'status-badge status-disabled',
						text: `${t('orders.brackets.rr', { default: 'Implied R:R' })}: ${rr}R`,
					}));
				}
				card.append(badges);

				const levels = element('div', { className: 'orders-bracket-levels' });
				[
					['Entry', req.price],
					['Take-Profit', req.takeProfitPrice],
					['Stop Trigger', req.stopPrice],
					['Stop Limit', req.stopLimitPrice],
					['Qty', req.quantity],
					[t('orders.brackets.ttl', { default: 'Entry TTL' }), formatEntryTtl(req.entryExpiresAt)],
				].forEach(([label, value]) => {
					const item = element('div', { className: 'orders-level-item' });
					item.append(
						element('span', { className: 'orders-level-label', text: label }),
						element('span', { className: 'orders-level-value', text: formatOrderValue(value) }),
					);
					levels.append(item);
				});
				card.append(levels);

				const meta = element('dl');
				if (bracket && bracket.listClientOrderId) {
					meta.append(element('dt', { text: 'listClientOrderId' }), element('dd', { text: bracket.listClientOrderId }));
				}
				if (bracket && bracket.updatedAt && typeof createTimestamp === 'function') {
					const dd = element('dd');
					dd.append(createTimestamp(bracket.updatedAt));
					meta.append(element('dt', { text: 'Updated' }), dd);
				}
				if (meta.children.length) card.append(meta);

				const rowActions = element('div', { className: 'orders-row-actions' });
				const observeHost = element('div');
				const observeBtn = element('button', { text: t('orders.action.observe', { default: 'Inspect (observation)' }) });
				observeBtn.type = 'button';
				if (!envMatches) {
					observeBtn.disabled = true;
					observeBtn.title = envMismatchTitle;
				}
				observeBtn.addEventListener('click', async () => {
					if (!envMatches) return;
					const built = buildObservationQuery({
						symbol: bracket && bracket.symbol,
						orderListId: bracket && bracket.orderListId,
					});
					if (!built.ok) {
						showError(output, built.error);
						return;
					}
					const data = await sendRequest({
						definition: { method: 'GET', path: '/api/trading/binance/orders', label: 'Observe bracket', requiredRole: 'admin.viewer' },
						path: '/api/trading/binance/orders',
						query: built.query,
						button: observeBtn,
						output,
						formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
					});
					renderObservationResult(observeHost, data, deps);
				});
				rowActions.append(observeBtn);

				const confirmHost = element('div');
				const cancelTarget = extractCancelTargetFromBracket(bracket);
				const identity = buildBracketConfirmIdentity(bracket, activeEnvironment, cancelTarget, isOperator);
				if (isOperator) {
					const cancelBtn = element('button', { text: t('orders.action.cancelBracket', { default: 'Cancel Bracket Entry' }) });
					cancelBtn.type = 'button';
					if (!envMatches) {
						cancelBtn.disabled = true;
						cancelBtn.title = envMismatchTitle;
					} else if (!cancelTarget) {
						cancelBtn.disabled = true;
						cancelBtn.title = t('orders.brackets.noCancelId', { default: 'No resting entry orderId/clientOrderId available to cancel via DELETE /api/trading/binance/orders.' });
					}
					cancelBtn.addEventListener('click', () => {
						if (!envMatches || !cancelTarget || !isOperatorRole(deps)) return;
						const built = buildCancelPayload(cancelTarget);
						if (!built.ok) {
							showError(output, built.error);
							return;
						}
						confirmStatus.clear();
						if (activeConfirm) {
							if (activeConfirm.panel && typeof activeConfirm.panel.deactivate === 'function') {
								activeConfirm.panel.deactivate();
							}
							if (activeConfirm.host && typeof activeConfirm.host.replaceChildren === 'function') {
								activeConfirm.host.replaceChildren();
							}
						}
						const currentIdentity = buildBracketConfirmIdentity(bracket, activeEnvironment, cancelTarget, isOperatorRole(deps));
						let token = null;
						const confirmPanel = createConfirmationPanel({
							ariaLabel: t('orders.confirm.regionLabel', {
								default: 'Confirm action for {target}',
								target: `${cancelTarget.symbol} (${cancelTarget.label})`,
							}),
							promptText: t('orders.cancel.confirmPrompt', {
								default: 'Cancel {symbol} ({ref})? This sends DELETE /api/trading/binance/orders.',
								symbol: cancelTarget.symbol,
								ref: cancelTarget.label,
							}),
							confirmLabel: t('orders.action.confirmCancel', { default: 'Confirm Cancel' }),
							cancelLabel: t('orders.action.dismiss', { default: 'Dismiss' }),
							isActive: () => activeConfirm === token && isOperatorRole(deps) && isEnvironmentMatched(bracket),
							onCancel: () => {
								if (activeConfirm !== token) return;
								const currentHost = token.host || confirmHost;
								const currentTrigger = token.triggerBtn || cancelBtn;
								clearActiveConfirm({ deactivate: true });
								currentHost.replaceChildren();
								safeFocus(currentTrigger);
							},
							onConfirm: async () => {
								if (activeConfirm !== token || !isOperatorRole(deps) || !isEnvironmentMatched(bracket)) return;
								const currentHost = token.host || confirmHost;
								const currentTrigger = token.triggerBtn || cancelBtn;
								clearActiveConfirm({ deactivate: true });
								const data = await sendRequest({
									definition: { method: 'DELETE', path: '/api/trading/binance/orders', label: 'Cancel bracket entry', requiredRole: 'admin.operator' },
									path: '/api/trading/binance/orders',
									body: built.payload,
									button: currentTrigger,
									output,
									formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
								});
								currentHost.replaceChildren();
								if (data && data.success) load({ append: false });
							},
						}, deps);
						token = {
							key: currentIdentity.key,
							fingerprint: currentIdentity.fingerprint,
							environment: currentIdentity.environment,
							panel: confirmPanel,
							host: confirmHost,
							triggerBtn: cancelBtn,
						};
						activeConfirm = token;
						confirmHost.replaceChildren(confirmPanel);
						safeFocus(confirmPanel.dismissBtn);
					});
					rowActions.append(cancelBtn);

					if (priorConfirm && priorConfirm.key === identity.key) {
						if (priorConfirm.fingerprint === identity.fingerprint && envMatches && cancelTarget) {
							matchedExistingConfirm = true;
							priorConfirm.host = confirmHost;
							priorConfirm.triggerBtn = cancelBtn;
							confirmHost.replaceChildren(priorConfirm.panel);
							if (prevFocusRole === 'confirm') restoredFocusEl = priorConfirm.panel.confirmBtn;
							else if (prevFocusRole === 'dismiss') restoredFocusEl = priorConfirm.panel.dismissBtn;
						} else {
							invalidatedReason = priorConfirm.environment !== identity.environment
								? 'environment_changed'
								: 'bracket_changed';
							restoreCancelBtn = cancelBtn;
						}
					}
				} else if (priorConfirm && priorConfirm.key === identity.key) {
					invalidatedReason = 'role_changed';
				}

				card.append(rowActions, confirmHost, observeHost);
				list.append(card);
			});

			if (restoredFocusEl) {
				safeFocus(restoredFocusEl);
			}

			if (priorConfirm && !matchedExistingConfirm) {
				const reason = invalidatedReason || (!isOperator ? 'role_changed' : (
					priorConfirm.environment && activeEnvironment && priorConfirm.environment !== activeEnvironment
						? 'environment_changed'
						: 'bracket_removed'
				));
				clearActiveConfirm({ deactivate: true });
				confirmStatus.announce(reason);
				if (restoreFocusOnInvalidate) {
					if (!safeFocus(restoreCancelBtn)) {
						safeFocus(confirmStatus.element);
					}
				}
			}
		};

		const load = async ({ append = false } = {}) => {
			const current = ++requestVersion;
			const query = {};
			const symbolValue = trimFormValue(symbolField.value).toUpperCase();
			if (symbolValue) {
				if (!ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) {
					showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
					return { ok: false, skipped: true };
				}
				query.symbol = symbolValue;
			}
			const envValue = trimFormValue(envField.value);
			if (envValue) query.environment = envValue;
			if (append && nextCursor) query.cursor = nextCursor;
			let data;
			try {
				data = await sendRequest({
					definition: { method: 'GET', path: '/api/trading/binance/brackets', label: 'Load active brackets', requiredRole: 'admin.viewer' },
					path: '/api/trading/binance/brackets',
					query,
					button: append ? loadMoreBtn : refreshBtn,
					output,
					isCurrent: () => current === requestVersion,
					formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
				});
			} catch (err) {
				if (current !== requestVersion) return { ok: false, skipped: true };
				const message = (err && err.message) ? err.message : 'Failed to load active brackets.';
				showError(output, message);
				return { ok: false, stale: true, error: message };
			}
			if (current !== requestVersion) return { ok: false, skipped: true };
			if (!data) return { ok: false, stale: true };
			if (!envValue && data.environment) {
				activeEnvironment = trimFormValue(data.environment).toLowerCase();
			}
			envBadge.replaceChildren(formatOrderEnvironment(activeEnvironment || data.environment, { element }));
			const page = Array.isArray(data.brackets) ? data.brackets : [];
			loadedBrackets = append ? loadedBrackets.concat(page) : page;
			const pagination = defaultAsObject(data.pagination);
			nextCursor = pagination.nextCursor || null;
			hasMore = Boolean(pagination.hasMore && nextCursor);
			loadMoreBtn.disabled = !hasMore;
			if (typeof state.onCountUpdate === 'function') {
				const countLabel = hasMore ? `${loadedBrackets.length}+` : loadedBrackets.length;
				state.onCountUpdate('brackets', countLabel);
			}
			renderBrackets(loadedBrackets);
			return { ok: true, environment: activeEnvironment || data.environment || null };
		};

		const cancelInFlight = () => {
			requestVersion += 1;
			refreshBtn.disabled = false;
			loadMoreBtn.disabled = false;
		};

		toolbar.addEventListener('submit', (event) => {
			event.preventDefault();
			nextCursor = null;
			hasMore = false;
			if (typeof state.onRequestRefresh === 'function') {
				state.onRequestRefresh('brackets', 'manual');
			} else {
				load({ append: false });
			}
		});
		loadMoreBtn.addEventListener('click', () => load({ append: true }));

		return { element: panel, load, cancelInFlight, invalidateConfirmation };
	}

	function createHistoryTab(deps = {}) {
		const { element, addField, sendRequest, showError, createEmptyState, createTimestamp } = deps;
		const t = resolveT(deps);
		const panel = element('section', { className: 'orders-panel', attributes: { 'data-tab-panel': 'history' } });

		const ordersSection = element('div', { className: 'orders-panel' });
		ordersSection.append(element('h3', { text: t('orders.history.sectionOrders', { default: 'Binance order history & single-order lookup' }) }));

		const symbolPresetRow = element('div', { className: 'orders-toolbar' });
		const allowedSymbolSelect = addField(symbolPresetRow, 'Allowed symbols (from /api/status)', 'history-allowed-symbol', { tag: 'select' });
		const placeholderOpt = element('option', { text: '— Select allowed symbol —' });
		placeholderOpt.value = '';
		allowedSymbolSelect.append(placeholderOpt);

		const listForm = createOrderListForm(deps);
		const lookupForm = createOrderLookupForm(deps);
		allowedSymbolSelect.addEventListener('change', () => {
			if (allowedSymbolSelect.value && typeof listForm.setSymbol === 'function') {
				listForm.setSymbol(allowedSymbolSelect.value);
			}
		});
		ordersSection.append(symbolPresetRow, listForm, lookupForm);

		const auditSection = element('div', { className: 'orders-panel' });
		auditSection.append(element('h3', { text: t('orders.history.sectionAudit', { default: 'Durable order audit trail' }) }));
		const auditToolbar = element('form', { className: 'orders-toolbar' });
		const auditSymbol = addField(auditToolbar, t('orders.filter.symbol', { default: 'Symbol' }), 'audit-symbol', { placeholder: 'BTCUSDT' });
		const auditStatus = addField(auditToolbar, t('orders.filter.status', { default: 'Status' }), 'audit-status', { placeholder: 'e.g. FILLED' });
		const auditEnv = addField(auditToolbar, t('orders.filter.environment', { default: 'Environment' }), 'audit-env', { tag: 'select' });
		[['', 'All'], ['testnet', 'testnet'], ['demo', 'demo'], ['live', 'live']].forEach(([val, label]) => {
			const opt = element('option', { text: label });
			opt.value = val;
			auditEnv.append(opt);
		});
		const auditFrom = addField(auditToolbar, t('orders.filter.from', { default: 'From (ISO)' }), 'audit-from', { placeholder: '2026-01-01T00:00:00Z' });
		const auditTo = addField(auditToolbar, t('orders.filter.to', { default: 'To (ISO)' }), 'audit-to', { placeholder: '2026-12-31T23:59:59Z' });
		const auditApplyBtn = element('button', { text: t('orders.action.applyFilters', { default: 'Apply filters' }) });
		auditApplyBtn.type = 'submit';
		auditToolbar.append(auditApplyBtn);

		const auditList = element('div', { className: 'form-fields' });
		const loadMoreBtn = element('button', { text: t('orders.action.loadMore', { default: 'Load older entries' }) });
		loadMoreBtn.type = 'button';
		loadMoreBtn.disabled = true;
		const auditOutput = element('div', { className: 'response-block', text: 'No request sent.' });
		auditSection.append(auditToolbar, auditList, loadMoreBtn, auditOutput);

		panel.append(ordersSection, auditSection);

		let nextCursor = null;
		let loadedEntries = [];
		let statusLoaded = false;

		const renderAuditEntries = () => {
			auditList.replaceChildren();
			if (!loadedEntries.length) {
				auditList.append(createEmptyState(t('orders.history.auditEmpty', { default: 'No audit trail entries found.' })));
				return;
			}
			loadedEntries.forEach((entry) => {
				const item = element('article', { className: 'orders-audit-item' });
				const header = element('div', { className: 'orders-row-actions' });
				header.append(
					element('strong', { text: formatOrderValue(entry && entry.symbol) }),
					element('span', { className: 'status-badge status-disabled', text: formatOrderValue(entry && entry.status) }),
					formatOrderEnvironment(entry && entry.environment, { element }),
				);
				if (entry && entry.createdAt && typeof createTimestamp === 'function') {
					header.append(createTimestamp(entry.createdAt));
				}
				item.append(header);

				const details = element('details', { className: 'orders-payload-details' });
				details.append(
					element('summary', { text: t('orders.history.payloadToggle', { default: 'Sanitized payload' }) }),
					element('pre', { className: 'orders-payload-pre', text: JSON.stringify(sanitizePayload(entry), null, 2) }),
				);
				item.append(details);
				auditList.append(item);
			});
		};

		const loadAllowedSymbols = async () => {
			if (statusLoaded) return;
			statusLoaded = true;
			const statusButton = element('button', { type: 'button', text: 'Load allowed symbols', hidden: true });
			const statusOutput = element('div', { className: 'response-block', hidden: true });
			try {
				const statusData = await sendRequest({
					definition: { method: 'GET', path: '/api/status', label: 'Load allowed symbols', requiredRole: 'admin.viewer' },
					path: '/api/status',
					button: statusButton,
					output: statusOutput,
					silent: true,
				});
				const symbols = statusData
					&& statusData.dependencies
					&& statusData.dependencies.binanceTrading
					&& Array.isArray(statusData.dependencies.binanceTrading.allowedSymbols)
					? statusData.dependencies.binanceTrading.allowedSymbols
					: [];
				symbols.forEach((sym) => {
					const opt = element('option', { text: sym });
					opt.value = sym;
					allowedSymbolSelect.append(opt);
				});
			} catch (_) {
				// Fail-open: manual symbol entry still works.
			}
		};

		const loadAudit = async ({ append = false } = {}) => {
			const query = {};
			const sym = trimFormValue(auditSymbol.value).toUpperCase();
			if (sym) {
				if (!ORDER_LIST_QUERY_VALIDATION.symbol(sym)) {
					showError(auditOutput, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
					return;
				}
				query.symbol = sym;
			}
			const st = trimFormValue(auditStatus.value);
			if (st) query.status = st;
			const env = trimFormValue(auditEnv.value);
			if (env) query.environment = env;
			const from = trimFormValue(auditFrom.value);
			if (from) query.from = from;
			const to = trimFormValue(auditTo.value);
			if (to) query.to = to;
			if (append && nextCursor) query.before = nextCursor;

			const data = await sendRequest({
				definition: { method: 'GET', path: '/api/trading/binance/orders/audit', label: 'Load order audit trail', requiredRole: 'admin.viewer' },
				path: '/api/trading/binance/orders/audit',
				query,
				button: append ? loadMoreBtn : auditApplyBtn,
				output: auditOutput,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (!data) return;
			const rows = Array.isArray(data.records)
				? data.records
				: (Array.isArray(data.audit)
					? data.audit
					: (Array.isArray(data.entries)
						? data.entries
						: (Array.isArray(data.audits) ? data.audits : (Array.isArray(data.items) ? data.items : []))));
			loadedEntries = append ? loadedEntries.concat(rows) : rows;
			nextCursor = (data.pagination && (data.pagination.nextBefore || data.pagination.nextCursor))
				|| data.nextBefore
				|| data.nextCursor
				|| null;
			loadMoreBtn.disabled = !nextCursor;
			renderAuditEntries();
		};

		auditToolbar.addEventListener('submit', (event) => {
			event.preventDefault();
			nextCursor = null;
			loadAudit({ append: false });
		});
		loadMoreBtn.addEventListener('click', () => loadAudit({ append: true }));

		const load = async () => {
			await loadAllowedSymbols();
			await loadAudit({ append: false });
		};

		return { element: panel, load };
	}

	function createReconciliationTab(deps = {}, state = {}) {
		const { element, addField, sendRequest, showError, createEmptyState, createTimestamp } = deps;
		const t = resolveT(deps);
		const panel = element('section', { className: 'orders-panel', attributes: { 'data-tab-panel': 'reconciliation' } });

		const toolbar = element('form', { className: 'orders-toolbar' });
		const symbolField = addField(toolbar, t('orders.filter.symbol', { default: 'Symbol' }), 'reconcile-symbol', {
			placeholder: t('orders.filter.symbolPlaceholder', { default: 'All symbols (e.g. BTCUSDT)' }),
		});
		const refreshBtn = element('button', { text: t('orders.action.refresh', { default: 'Refresh' }) });
		refreshBtn.type = 'submit';
		toolbar.append(refreshBtn);

		const grid = element('div', { className: 'orders-reconcile-grid' });
		const listHost = element('div', { className: 'form-fields' });
		const detailHost = element('div', { className: 'operation-card' });
		detailHost.append(element('h4', { text: t('orders.reconciliation.detailTitle', { default: 'Reservation detail' }) }));
		const params = typeof deps.readConsoleParams === 'function' ? deps.readConsoleParams() : null;
		const rawReservationId = params && typeof params.get === 'function' ? params.get('reservationId') : null;
		const safeReservationId = typeof rawReservationId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rawReservationId)
			&& rawReservationId !== '.' && rawReservationId !== '..' ? rawReservationId : '';
		const reservationField = addField(detailHost, t('orders.reconciliation.reservationId', { default: 'Reservation ID' }), 'reconcile-reservation-id', {
			value: safeReservationId, maxLength: 128,
		});
		const inspectById = element('button', { text: t('orders.reconciliation.inspectReservation', { default: 'Inspect reservation' }) });
		inspectById.type = 'button';
		const detailBody = element('div');
		detailHost.append(inspectById, detailBody);
		grid.append(listHost, detailHost);

		const confirmStatus = createConfirmStatusRegion(deps);
		const output = element('div', { className: 'response-block', text: 'No request sent.' });
		panel.append(toolbar, confirmStatus.element, grid, output);

		let requestVersion = 0;
		let activeConfirm = null;

		const clearActiveConfirm = ({ deactivate = true } = {}) => {
			if (activeConfirm) {
				if (deactivate && activeConfirm.panel && typeof activeConfirm.panel.deactivate === 'function') {
					activeConfirm.panel.deactivate();
				}
				if (activeConfirm.host && typeof activeConfirm.host.replaceChildren === 'function') {
					activeConfirm.host.replaceChildren();
				}
			}
			activeConfirm = null;
		};

		const invalidateConfirmation = (reasonKey, { focusFallback = true, restoreBtn = null } = {}) => {
			if (!activeConfirm) return false;
			const focusedBefore = getActiveDomElement();
			const restoreFocusOnInvalidate = focusFallback && shouldRestoreInvalidationFocus(focusedBefore, activeConfirm, listHost);
			const targetBtn = restoreBtn || activeConfirm.triggerBtn || null;
			clearActiveConfirm({ deactivate: true });
			confirmStatus.announce(reasonKey);
			if (restoreFocusOnInvalidate) {
				if (reasonKey === 'role_changed' || reasonKey === 'reservation_removed' || reasonKey === 'auth_changed') {
					safeFocus(confirmStatus.element);
				} else if (!safeFocus(targetBtn)) {
					safeFocus(confirmStatus.element);
				}
			}
			return true;
		};

		const inspectReservation = async (reservationId, triggerButton) => {
			const encoded = encodeURIComponent(String(reservationId));
			const button = triggerButton || element('button', { type: 'button', text: 'Inspect', hidden: true });
			const data = await sendRequest({
				definition: { method: 'GET', path: '/api/trading/binance/reconciliation/{reservationId}', label: 'Inspect reservation', requiredRole: 'admin.viewer' },
				path: `/api/trading/binance/reconciliation/${encoded}`,
				button,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			const reservation = data && data.reservation ? data.reservation : null;
			clearActiveConfirm({ deactivate: true });
			detailBody.replaceChildren();
			if (!reservation) {
				detailBody.append(createEmptyState('Reservation detail unavailable.'));
				return;
			}
			const pre = element('pre', {
				className: 'orders-payload-pre',
				text: JSON.stringify(sanitizePayload(reservation), null, 2),
			});
			detailBody.append(pre);

			const obsHost = element('div');
			const obsControls = element('div', { className: 'orders-toolbar' });
			const ctx = defaultAsObject(reservation.signalContext);
			const lastAttempt = defaultAsObject(reservation.lastAttempt);
			const obsSymbol = ctx.symbol || lastAttempt.symbol;
			const defaultObsOrderId = reservation.orderId || lastAttempt.orderId || '';
			const defaultObsClientOrderId = lastAttempt.clientOrderId || lastAttempt.origClientOrderId || '';
			const obsOrderIdField = addField(obsControls, 'Order ID (optional)', 'obs-order-id', {
				placeholder: 'e.g. 123456',
				value: defaultObsOrderId ? String(defaultObsOrderId) : '',
			});
			const obsClientIdField = addField(obsControls, 'origClientOrderId (optional)', 'obs-client-order-id', {
				placeholder: 'Client order ID if not persisted',
				value: defaultObsOrderId ? '' : String(defaultObsClientOrderId),
			});
			const obsBtn = element('button', { text: t('orders.action.observe', { default: 'Inspect (observation)' }) });
			obsBtn.type = 'button';
			obsBtn.addEventListener('click', async () => {
				const enteredOrderId = trimFormValue(obsOrderIdField.value);
				const enteredClientId = trimFormValue(obsClientIdField.value);
				const built = buildObservationQuery({
					symbol: obsSymbol,
					orderId: enteredOrderId || undefined,
					origClientOrderId: enteredOrderId ? undefined : (enteredClientId || undefined),
				});
				if (!built.ok) {
					showError(output, built.error);
					return;
				}
				const obsData = await sendRequest({
					definition: { method: 'GET', path: '/api/trading/binance/orders', label: 'Observe reservation order', requiredRole: 'admin.viewer' },
					path: '/api/trading/binance/orders',
					query: built.query,
					button: obsBtn,
					output,
					formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
				});
				renderObservationResult(obsHost, obsData, deps);
			});
			obsControls.append(obsBtn);
			detailBody.append(obsControls, obsHost);

			if (isOperatorRole(deps)) {
				const resolveForm = element('form', { className: 'ticket-form' });
				resolveForm.append(element('h5', { text: t('orders.reconciliation.resolveTitle', { default: 'Resolve ambiguous reservation' }) }));
				const resolvedAsField = addField(resolveForm, t('orders.reconciliation.resolvedAs', { default: 'Outcome' }), 'resolve-as', { tag: 'select' });
				[['placed', 'placed'], ['not_placed', 'not_placed']].forEach(([val, label]) => {
					const opt = element('option', { text: label });
					opt.value = val;
					resolvedAsField.append(opt);
				});
				resolvedAsField.value = 'placed';
				const orderIdField = addField(resolveForm, t('orders.reconciliation.orderId', { default: 'Order ID (optional positive integer)' }), 'resolve-order-id', {
					placeholder: 'e.g. 123456',
				});
				const notesField = addField(resolveForm, t('orders.reconciliation.notes', { default: 'Operator notes' }), 'resolve-notes', {
					placeholder: 'Verified via observation / exchange logs',
				});
				const resolveBtn = element('button', { text: t('orders.action.resolve', { default: 'Resolve Reservation' }) });
				resolveBtn.type = 'submit';
				const confirmHost = element('div');
				resolveForm.append(resolveBtn, confirmHost);

				const onInputChange = () => {
					if (activeConfirm && activeConfirm.reservationId === String(reservation.id || reservationId)) {
						invalidateConfirmation('inputs_changed', { focusFallback: false });
					}
				};
				resolvedAsField.addEventListener('change', onInputChange);
				orderIdField.addEventListener('input', onInputChange);
				notesField.addEventListener('input', onInputChange);

				resolveForm.addEventListener('submit', (event) => {
					event.preventDefault();
					if (!isOperatorRole(deps)) return;
					const built = buildResolvePayload({
						resolvedAs: resolvedAsField.value,
						orderId: orderIdField.value,
						notes: notesField.value,
					});
					if (!built.ok) {
						showError(output, built.error);
						return;
					}
					confirmStatus.clear();
					clearActiveConfirm({ deactivate: true });
					const targetId = reservation.id || reservationId;
					const snapshotFingerprint = buildReservationSnapshotFingerprint(reservation);
					let token = null;
					const confirmPanel = createConfirmationPanel({
						ariaLabel: t('orders.confirm.regionLabel', {
							default: 'Confirm action for {target}',
							target: `reservation ${targetId}`,
						}),
						promptText: t('orders.reconciliation.confirmPrompt', {
							default: 'Confirm resolution as "{outcome}" for reservation {id}?',
							outcome: built.payload.resolvedAs,
							id: targetId,
						}),
						confirmLabel: t('orders.action.confirmResolve', { default: 'Confirm Resolution' }),
						cancelLabel: t('orders.action.dismiss', { default: 'Dismiss' }),
						isActive: () => activeConfirm === token && isOperatorRole(deps),
						onCancel: () => {
							if (activeConfirm !== token) return;
							clearActiveConfirm({ deactivate: true });
							safeFocus(resolveBtn);
						},
						onConfirm: async () => {
							if (activeConfirm !== token || !isOperatorRole(deps)) return;
							clearActiveConfirm({ deactivate: true });
							const dataResolve = await sendRequest({
								definition: { method: 'POST', path: '/api/trading/binance/reconciliation/{reservationId}', label: 'Resolve reservation', requiredRole: 'admin.operator' },
								path: `/api/trading/binance/reconciliation/${encoded}`,
								body: built.payload,
								button: resolveBtn,
								output,
								formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
							});
							confirmHost.replaceChildren();
							if (dataResolve && dataResolve.success) {
								load();
							}
						},
					}, deps);
					token = {
						reservationId: String(targetId),
						snapshotFingerprint,
						panel: confirmPanel,
						host: confirmHost,
						triggerBtn: resolveBtn,
					};
					activeConfirm = token;
					confirmHost.replaceChildren(confirmPanel);
					safeFocus(confirmPanel.dismissBtn);
				});

				detailBody.append(resolveForm);
			}
		};

		inspectById.addEventListener('click', () => {
			const id = trimFormValue(reservationField.value);
			if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id) || id === '.' || id === '..') {
				showError(output, t('orders.reconciliation.invalidReservationId', { default: 'Invalid reservation ID.' }));
				return;
			}
			inspectReservation(id, inspectById);
		});

		const load = async () => {
			const current = ++requestVersion;
			const query = {};
			const symbolValue = trimFormValue(symbolField.value).toUpperCase();
			if (symbolValue) {
				if (!ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) {
					showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
					return { ok: false, skipped: true };
				}
				query.symbol = symbolValue;
			}
			let data;
			try {
				data = await sendRequest({
					definition: { method: 'GET', path: '/api/trading/binance/reconciliation', label: 'Load reconciliation queue', requiredRole: 'admin.viewer' },
					path: '/api/trading/binance/reconciliation',
					query,
					button: refreshBtn,
					output,
					isCurrent: () => current === requestVersion,
					formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
				});
			} catch (err) {
				if (current !== requestVersion) return { ok: false, skipped: true };
				const message = (err && err.message) ? err.message : 'Failed to load reconciliation queue.';
				showError(output, message);
				return { ok: false, stale: true, error: message };
			}
			if (current !== requestVersion) return { ok: false, skipped: true };
			if (!data) return { ok: false, stale: true };
			const reservations = Array.isArray(data.reservations) ? data.reservations : [];
			const ambiguousCount = typeof data.ambiguousCount === 'number' ? data.ambiguousCount : reservations.length;
			if (typeof state.onCountUpdate === 'function') {
				state.onCountUpdate('reconciliation', ambiguousCount);
			}
			if (activeConfirm) {
				if (!isOperatorRole(deps)) {
					invalidateConfirmation('role_changed');
				} else {
					const confirmId = activeConfirm.reservationId;
					const confirmFingerprint = activeConfirm.snapshotFingerprint;
					const matching = reservations.find((item) => trimFormValue(item && item.id) === confirmId);
					if (!matching) {
						let detailData = null;
						let detailFailed = false;
						let detailStatus = null;
						try {
							detailData = await sendRequest({
								definition: { method: 'GET', path: '/api/trading/binance/reconciliation/{reservationId}', label: 'Revalidate reservation', requiredRole: 'admin.viewer' },
								path: `/api/trading/binance/reconciliation/${encodeURIComponent(String(confirmId))}`,
								button: element('button', { type: 'button', text: 'Revalidate', hidden: true }),
								output,
								isCurrent: () => current === requestVersion,
								captureResponseStatus: (status) => { detailStatus = status; },
								formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
							});
						} catch (_err) {
							detailFailed = true;
						}
						if (current !== requestVersion) return { ok: false, skipped: true };
						if (activeConfirm && activeConfirm.reservationId === confirmId) {
							const detailReservation = detailData && detailData.reservation ? detailData.reservation : null;
							const isConfirmedNotFound = detailStatus === 404;
							const isRevalidationError = detailFailed || (!isConfirmedNotFound && !detailData);
							if (!isOperatorRole(deps)) {
								invalidateConfirmation('role_changed');
							} else if (isRevalidationError) {
								invalidateConfirmation('refresh_failed');
								return { ok: false, stale: true, error: 'Failed to revalidate reservation.' };
							} else if (isConfirmedNotFound || !detailReservation) {
								invalidateConfirmation('reservation_removed');
							} else if (buildReservationSnapshotFingerprint(detailReservation) !== confirmFingerprint) {
								invalidateConfirmation('reservation_changed');
							}
						}
					} else if (buildReservationSnapshotFingerprint(matching) !== confirmFingerprint) {
						invalidateConfirmation('reservation_changed');
					}
				}
			}
			listHost.replaceChildren();
			if (!reservations.length) {
				listHost.append(createEmptyState(t('orders.reconciliation.empty', { default: 'No indeterminate reservations awaiting reconciliation.' })));
				return { ok: true };
			}
			reservations.forEach((res) => {
				const card = element('article', { className: 'operation-card order-card' });
				const ctx = defaultAsObject(res && res.signalContext);
				card.append(
					element('h4', { text: `${formatOrderValue(ctx.symbol)} · ${formatOrderValue(res && res.id)}` }),
					element('p', {
						className: 'hint',
						text: `${formatOrderValue(res && res.status)} · ${formatOrderValue(res && res.ambiguousReason)}`,
					}),
				);
				if (res && res.createdAt && typeof createTimestamp === 'function') {
					card.append(createTimestamp(res.createdAt));
				}
				const inspectBtn = element('button', { text: t('orders.action.inspect', { default: 'Inspect' }) });
				inspectBtn.type = 'button';
				inspectBtn.addEventListener('click', () => inspectReservation(res && res.id, inspectBtn));
				card.append(inspectBtn);
				listHost.append(card);
			});
			return { ok: true };
		};

		const cancelInFlight = () => {
			requestVersion += 1;
			refreshBtn.disabled = false;
		};

		toolbar.addEventListener('submit', (event) => {
			event.preventDefault();
			if (typeof state.onRequestRefresh === 'function') {
				state.onRequestRefresh('reconciliation', 'manual');
			} else {
				load();
			}
		});

		return { element: panel, load, cancelInFlight, invalidateConfirmation };
	}

	function createTicketTab(deps = {}) {
		const { element } = deps;
		const panel = element('section', { className: 'orders-panel', attributes: { 'data-tab-panel': 'ticket' } });
		const grid = element('div', { className: 'orders-ticket-grid' });
		grid.append(
			createTradeTicket({}, deps),
			createSpotBracketForm(deps),
		);
		panel.append(grid);
		return { element: panel, load: async () => {} };
	}

	function resolveInitialTab(deps = {}) {
		if (deps.initialTab && DESK_TABS.includes(deps.initialTab)) return deps.initialTab;
		if (typeof deps.readConsoleParams === 'function') {
			const params = deps.readConsoleParams();
			const rawTab = params && typeof params.get === 'function'
				? params.get('tab')
				: defaultAsObject(params).tab;
			const tab = trimFormValue(rawTab).toLowerCase();
			if (DESK_TABS.includes(tab)) return tab;
		}
		return 'open';
	}

	function createOrdersView(deps = {}) {
		const { element, onSseEvent, onSseState, getSseState, onDetach } = deps;
		const t = resolveT(deps);
		const wrap = element('div', { className: 'dashboard orders-view orders-desk' });

		const LIVE_SYNC_TABS = new Set(['open', 'brackets', 'reconciliation']);
		const normalizeTransportState = (raw) => {
			const val = trimFormValue(raw).toLowerCase();
			if (val === 'connected') return 'connected';
			if (val === 'connecting') return 'connecting';
			return 'disconnected';
		};
		const hasTransportApi = typeof onSseState === 'function' || typeof getSseState === 'function';
		const initialSnapshot = typeof getSseState === 'function' ? defaultAsObject(getSseState()) : {};
		let transportState = hasTransportApi
			? normalizeTransportState(initialSnapshot.state)
			: 'disconnected';
		let everConnected = transportState === 'connected';
		let sawDisconnectOrGap = transportState !== 'connected';
		let lastSnapshotAt = null;
		let lastSseEvent = null;
		let lastEnvironment = null;
		let isStale = true;
		let staleReason = transportState === 'connecting' ? 'sse-connecting' : 'sse-disconnected';
		let lastRefreshError = null;
		let isDestroyed = false;
		let viewEpoch = 0;
		let inFlightRefresh = false;
		let inFlightTab = null;
		let pendingResync = false;

		const header = element('header', { className: 'orders-desk-header' });
		const titleBlock = element('div');
		titleBlock.append(
			element('h2', { text: t('orders.title', { default: 'Orders & Execution Desk' }) }),
			element('p', {
				className: 'orders-desk-subtitle',
				text: t('orders.subtitle', { default: 'Inspect open orders, active OTOCO brackets, execution history, reconciliation queue, and pre-trade previews.' }),
			}),
		);
		const statusStrip = element('div', { className: 'orders-desk-status' });
		const sseBadge = element('span', {
			className: 'status-badge status-disabled',
			text: t('orders.sse.disconnected', { default: 'SSE unavailable' }),
		});
		const freshnessBadge = element('span', {
			className: 'status-badge status-disabled',
			text: t('orders.sse.snapshotPending', { default: 'Snapshot loading…' }),
		});
		const syncMeta = element('span', {
			className: 'hint orders-sync-meta',
			text: t('orders.sse.lastGet', { default: 'Last GET: {time}', time: '—' }),
		});
		statusStrip.append(sseBadge, freshnessBadge, syncMeta);
		if (!isOperatorRole(deps)) {
			statusStrip.append(element('span', {
				className: 'status-badge status-disabled',
				text: t('orders.rbac.viewerReadOnly', { default: 'Read-only view (admin.viewer). Mutations require admin.operator.' }),
			}));
		}
		header.append(titleBlock, statusStrip);

		const formatStaleReason = (reason) => {
			if (reason === 'refresh-failed') {
				return t('orders.sse.reasonRefreshFailed', { default: 'refresh failed' });
			}
			if (reason === 'awaiting-resync') {
				return t('orders.sse.reasonAwaitingResync', { default: 'resync pending' });
			}
			if (reason === 'sse-connecting') {
				return t('orders.sse.reasonConnecting', { default: 'SSE reconnecting' });
			}
			return t('orders.sse.reasonDisconnected', { default: 'SSE disconnected' });
		};

		const renderSyncStatus = () => {
			// Transport badge reflects connection health only — never snapshot freshness.
			if (!hasTransportApi && typeof onSseEvent !== 'function') {
				sseBadge.className = 'status-badge status-disabled';
				sseBadge.textContent = t('orders.sse.disconnected', { default: 'SSE unavailable' });
			} else if (transportState === 'connected') {
				sseBadge.className = 'status-badge status-ready';
				sseBadge.textContent = t('orders.sse.connected', { default: 'SSE connected' });
			} else if (transportState === 'connecting') {
				sseBadge.className = 'status-badge status-warn';
				sseBadge.textContent = everConnected
					? t('orders.sse.reconnecting', { default: 'SSE reconnecting…' })
					: t('orders.sse.connecting', { default: 'SSE connecting…' });
			} else {
				sseBadge.className = 'status-badge status-disabled';
				sseBadge.textContent = t('orders.sse.disconnected', { default: 'SSE unavailable' });
			}

			const snapshotFresh = transportState === 'connected' && !isStale && Boolean(lastSnapshotAt);
			if (!lastSnapshotAt && !lastRefreshError) {
				freshnessBadge.className = 'status-badge status-disabled';
				freshnessBadge.textContent = t('orders.sse.snapshotPending', { default: 'Snapshot loading…' });
			} else if (snapshotFresh) {
				freshnessBadge.className = 'status-badge status-ready';
				freshnessBadge.textContent = t('orders.sse.snapshotCurrent', { default: 'Snapshot current' });
			} else {
				const reasonKey = staleReason || (transportState !== 'connected'
					? (transportState === 'connecting' ? 'sse-connecting' : 'sse-disconnected')
					: 'awaiting-resync');
				freshnessBadge.className = reasonKey === 'refresh-failed'
					? 'status-badge status-danger'
					: 'status-badge status-warn';
				freshnessBadge.textContent = t('orders.sse.snapshotStale', {
					default: 'Snapshot stale ({reason})',
					reason: formatStaleReason(reasonKey),
				});
			}
			const isLiveTab = LIVE_SYNC_TABS.has(activeTab);
			freshnessBadge.hidden = !isLiveTab;
			syncMeta.hidden = !isLiveTab;
			freshnessBadge.title = lastRefreshError ? String(lastRefreshError) : '';

			const getPart = t('orders.sse.lastGet', {
				default: 'Last GET: {time}',
				time: lastSnapshotAt || '—',
			});
			const ssePart = lastSseEvent
				? t('orders.sse.lastSse', {
					default: 'Last SSE: {event} ({time})',
					event: lastSseEvent.type,
					time: lastSseEvent.at,
				})
				: '';
			syncMeta.textContent = ssePart ? `${getPart} · ${ssePart}` : getPart;
		};

		const tabBar = element('div', { className: 'orders-tabs', attributes: { role: 'tablist' } });
		const tabButtons = {};
		const tabBadges = {};
		const tabDefs = [
			['open', 'orders.tab.open', 'Pending / Open Orders'],
			['brackets', 'orders.tab.brackets', 'Active OTOCO Brackets'],
			['history', 'orders.tab.history', 'Executed & Audit Trail'],
			['reconciliation', 'orders.tab.reconciliation', 'Reconciliation Queue'],
			['ticket', 'orders.tab.ticket', 'Order & Bracket Ticket'],
		];

		const updateBadge = (tabKey, count) => {
			const badge = tabBadges[tabKey];
			if (!badge) return;
			const numeric = Number(count);
			if (!Number.isFinite(numeric) || numeric < 0) return;
			badge.textContent = String(Math.trunc(numeric));
			if (tabKey === 'reconciliation') {
				badge.className = numeric > 0 ? 'orders-tab-badge orders-tab-badge-warn' : 'orders-tab-badge';
			}
		};

		const state = {
			onCountUpdate: updateBadge,
			onRequestRefresh: (tabKey, reason) => {
				if (activeTab === tabKey) {
					return requestActiveRefresh(reason);
				}
				return undefined;
			},
		};
		const panels = {
			open: createOpenOrdersTab(deps, state),
			brackets: createBracketsTab(deps, state),
			history: createHistoryTab(deps),
			reconciliation: createReconciliationTab(deps, state),
			ticket: createTicketTab(deps),
		};

		const panelHost = element('div', { className: 'orders-panel-host' });
		let activeTab = resolveInitialTab(deps);

		tabDefs.forEach(([key]) => {
			const panelEl = panels[key].element;
			panelEl.setAttribute('role', 'tabpanel');
			const isActive = key === activeTab;
			panelEl.hidden = !isActive;
			panelEl.setAttribute('aria-hidden', isActive ? 'false' : 'true');
			panelHost.append(panelEl);
		});

		const cancelAllInFlight = () => {
			viewEpoch += 1;
			inFlightRefresh = false;
			inFlightTab = null;
			pendingResync = false;
			Object.values(panels).forEach((panel) => {
				if (panel && typeof panel.cancelInFlight === 'function') {
					panel.cancelInFlight();
				}
			});
		};

		const requestActiveRefresh = async (reason = 'manual') => {
			if (isDestroyed) return;
			const target = activeTab;
			const panel = panels[target];
			if (!panel || typeof panel.load !== 'function') return;

			if (LIVE_SYNC_TABS.has(target)) {
				isStale = true;
				if (transportState !== 'connected') {
					staleReason = transportState === 'connecting' ? 'sse-connecting' : 'sse-disconnected';
				} else if (reason === 'reconnect' || reason !== 'manual') {
					staleReason = 'awaiting-resync';
				}
				renderSyncStatus();
			}

			if (inFlightRefresh && inFlightTab === target) {
				pendingResync = true;
				return;
			}

			const myEpoch = viewEpoch;
			inFlightRefresh = true;
			inFlightTab = target;

			try {
				const result = await Promise.resolve(panel.load());
				if (isDestroyed || myEpoch !== viewEpoch || activeTab !== target) return;
				if (LIVE_SYNC_TABS.has(target)) {
					if (result && result.ok) {
						if (result.environment) {
							if (lastEnvironment && result.environment !== lastEnvironment) {
								// Environment changed: clear stale error/event hints from prior environment.
								lastSseEvent = null;
							}
							lastEnvironment = result.environment;
						}
						lastSnapshotAt = new Date().toISOString();
						lastRefreshError = null;
						isStale = transportState !== 'connected';
						staleReason = isStale
							? (transportState === 'connecting' ? 'sse-connecting' : 'sse-disconnected')
							: null;
					} else if (!result || !result.skipped) {
						isStale = true;
						staleReason = 'refresh-failed';
						lastRefreshError = (result && result.error) || 'Failed to refresh authoritative snapshot.';
						if (panel && typeof panel.invalidateConfirmation === 'function') {
							panel.invalidateConfirmation('refresh_failed');
						}
					}
					renderSyncStatus();
				}
			} catch (err) {
				if (isDestroyed || myEpoch !== viewEpoch || activeTab !== target) return;
				if (LIVE_SYNC_TABS.has(target)) {
					isStale = true;
					staleReason = 'refresh-failed';
					lastRefreshError = (err && err.message) ? err.message : 'Failed to refresh authoritative snapshot.';
					if (panel && typeof panel.invalidateConfirmation === 'function') {
						panel.invalidateConfirmation('refresh_failed');
					}
					renderSyncStatus();
				}
			} finally {
				if (myEpoch === viewEpoch) {
					inFlightRefresh = false;
					inFlightTab = null;
					if (pendingResync && !isDestroyed && LIVE_SYNC_TABS.has(activeTab)) {
						pendingResync = false;
						// Coalesce burst into a single trailing refresh.
						requestActiveRefresh('coalesced-resync');
					}
				}
			}
		};

		const activateTab = (tabKey, { autoLoad = true } = {}) => {
			const target = DESK_TABS.includes(tabKey) ? tabKey : 'open';
			const changed = target !== activeTab;
			activeTab = target;
			if (changed) {
				cancelAllInFlight();
				if (LIVE_SYNC_TABS.has(target)) {
					lastSnapshotAt = null;
					lastRefreshError = null;
					isStale = true;
					staleReason = transportState === 'connected'
						? 'awaiting-resync'
						: (transportState === 'connecting' ? 'sse-connecting' : 'sse-disconnected');
				} else {
					lastSnapshotAt = null;
					lastRefreshError = null;
					isStale = true;
					staleReason = 'awaiting-resync';
				}
			}
			tabDefs.forEach(([key]) => {
				const btn = tabButtons[key];
				const isActive = key === target;
				if (btn && typeof btn.setAttribute === 'function') {
					btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
				}
				const panelEl = panels[key].element;
				panelEl.hidden = !isActive;
				panelEl.setAttribute('aria-hidden', isActive ? 'false' : 'true');
			});
			renderSyncStatus();
			if (autoLoad && typeof panels[target].load === 'function') {
				if (LIVE_SYNC_TABS.has(target)) {
					requestActiveRefresh('tab-activate');
				} else {
					Promise.resolve(panels[target].load()).catch(() => {});
				}
			}
		};

		tabDefs.forEach(([key, i18nKey, fallback]) => {
			const btn = element('button', {
				className: 'orders-tab',
				attributes: {
					role: 'tab',
					'data-tab': key,
					'aria-selected': key === activeTab ? 'true' : 'false',
				},
			});
			btn.type = 'button';
			btn.append(element('span', { text: t(i18nKey, { default: fallback }) }));
			if (key === 'open' || key === 'brackets' || key === 'reconciliation') {
				const badge = element('span', { className: 'orders-tab-badge', text: '—' });
				tabBadges[key] = badge;
				btn.append(badge);
			}
			btn.addEventListener('click', () => activateTab(key));
			tabButtons[key] = btn;
			tabBar.append(btn);
		});

		wrap.append(header, tabBar, panelHost);
		renderSyncStatus();
		activateTab(activeTab, { autoLoad: true });

		let unsubscribeSseState = null;
		if (typeof onSseState === 'function') {
			unsubscribeSseState = onSseState((next = {}) => {
				if (isDestroyed) return;
				const nextState = normalizeTransportState(next.state);
				const prevState = transportState;
				transportState = nextState;

				if (nextState === 'connected') {
					const isReconnect = (prevState !== 'connected')
						&& (Boolean(next.reconnected) || everConnected || sawDisconnectOrGap);
					everConnected = true;
					sawDisconnectOrGap = false;
					renderSyncStatus();
					if (isReconnect && LIVE_SYNC_TABS.has(activeTab)) {
						// Authoritative resync after reconnect without waiting for another event.
						requestActiveRefresh('reconnect');
					}
					return;
				}

				sawDisconnectOrGap = true;
				isStale = true;
				staleReason = nextState === 'connecting' ? 'sse-connecting' : 'sse-disconnected';
				renderSyncStatus();
			});
		}

		let unsubscribeSse = null;
		if (typeof onSseEvent === 'function') {
			unsubscribeSse = onSseEvent((eventType, payload) => {
				if (isDestroyed) return;
				if (!ORDER_SSE_EVENTS.includes(eventType)) return;
				lastSseEvent = { type: eventType, at: new Date().toISOString() };
				if (eventType === 'trading-reconciliation-updated') {
					const data = defaultAsObject(payload);
					const rawCount = data.ambiguousReservationsCount !== undefined
						? data.ambiguousReservationsCount
						: data.ambiguousCount;
					if (rawCount !== undefined && rawCount !== null && rawCount !== '') {
						updateBadge('reconciliation', rawCount);
					}
					if (activeTab === 'reconciliation') {
						requestActiveRefresh(eventType);
					} else {
						renderSyncStatus();
					}
				} else if (eventType === 'trading-order-updated') {
					if (activeTab === 'open' || activeTab === 'brackets') {
						requestActiveRefresh(eventType);
					} else {
						renderSyncStatus();
					}
				} else if (eventType === 'auto-trade-outcome') {
					if (activeTab === 'open' || activeTab === 'brackets' || activeTab === 'reconciliation') {
						requestActiveRefresh(eventType);
					} else {
						renderSyncStatus();
					}
				}
			});
		}

		const resetForAuthChange = () => {
			cancelAllInFlight();
			Object.values(panels).forEach((panel) => {
				if (panel && typeof panel.invalidateConfirmation === 'function') {
					panel.invalidateConfirmation('auth_changed');
				}
			});
			lastSnapshotAt = null;
			lastSseEvent = null;
			lastEnvironment = null;
			lastRefreshError = null;
			isStale = true;
			staleReason = 'sse-disconnected';
			transportState = 'disconnected';
			everConnected = false;
			sawDisconnectOrGap = true;
			renderSyncStatus();
		};

		const destroy = () => {
			isDestroyed = true;
			cancelAllInFlight();
			if (typeof unsubscribeSse === 'function') {
				unsubscribeSse();
				unsubscribeSse = null;
			}
			if (typeof unsubscribeSseState === 'function') {
				unsubscribeSseState();
				unsubscribeSseState = null;
			}
		};
		if (typeof onDetach === 'function') {
			onDetach(destroy);
		}
		wrap.destroy = destroy;
		wrap.cancelInFlight = cancelAllInFlight;
		wrap.resetForAuthChange = resetForAuthChange;
		wrap.activateTab = activateTab;
		wrap.getActiveTab = () => activeTab;
		wrap.getSyncState = () => ({
			transportState,
			stale: isStale,
			staleReason,
			lastSnapshotAt,
			lastSseEvent: lastSseEvent ? { ...lastSseEvent } : null,
			lastRefreshError,
			environment: lastEnvironment,
		});

		return wrap;
	}

	return {
		DESK_TABS,
		ORDER_SSE_EVENTS,
		ORDER_SUMMARY_FIELDS,
		ORDER_IDENTIFIER_FIELDS,
		ORDER_LIST_QUERY_VALIDATION,
		formatOrderValue,
		formatOrderEnvironment,
		parseAlertTradeCandidate,
		sanitizePayload,
		computeFillProgress,
		computeImpliedRiskReward,
		formatEntryTtl,
		buildCancelPayload,
		buildResolvePayload,
		buildObservationQuery,
		extractCancelTargetFromBracket,
		createOrderCard,
		createTradeTicket,
		createSpotBracketForm,
		createOrderListForm,
		createOrderLookupForm,
		createOrdersView,
		createView: createOrdersView,
	};
}));
