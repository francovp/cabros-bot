'use strict';

/* global module, window, globalThis */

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
		['LIMIT', 'MARKET'].forEach((t) => {
			const opt = element('option', { text: t });
			opt.value = t;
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

		const output = element('div', { className: 'response-block ticket-output', text: 'No validation run yet.' });
		const validationNotice = element('div', { className: 'ticket-validation-notice' });

		actions.append(dryRunBtn, confirmInput, submitBtn);
		form.append(actions, validationNotice, output);
		panel.append(form);

		let currentEnv = initialEnv;
		let dryRunSuccessful = false;

		const checkSubmitReadiness = () => {
			const isOperator = typeof canPerformMutation === 'function' ? canPerformMutation() : true;
			const isConfirmed = confirmInput.value.trim() === 'CONFIRM';
			const isLiveBlocked = currentEnv === 'live';

			if (!isOperator) {
				submitBtn.disabled = true;
				submitBtn.title = 'Requires admin.operator role';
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
		form.append(environmentBadge, dryRunButton, submitButton, validationNotice, output);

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
			validationNotice.replaceChildren();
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

	function createOrdersView(deps = {}) {
		const { element } = deps;
		const wrap = element('div', { className: 'dashboard orders-view' });
		wrap.append(
			createSpotBracketForm(deps),
			createOrderListForm(deps),
			createOrderLookupForm(deps),
		);
		return wrap;
	}

	return {
		ORDER_SUMMARY_FIELDS,
		ORDER_IDENTIFIER_FIELDS,
		ORDER_LIST_QUERY_VALIDATION,
		formatOrderValue,
		formatOrderEnvironment,
		parseAlertTradeCandidate,
		createOrderCard,
		createTradeTicket,
		createSpotBracketForm,
		createOrderListForm,
		createOrderLookupForm,
		createOrdersView,
		createView: createOrdersView,
	};
}));
