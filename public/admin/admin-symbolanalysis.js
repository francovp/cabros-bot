'use strict';

/* global window */
(function exposeSymbolAnalysis(root) {
	const normalizeSymbolQuery = (rawSymbol, rawExchange) => {
		const sym = String(rawSymbol || '').trim().toUpperCase();
		if (!sym) return '';
		if (sym.includes(':')) return sym;
		const ex = String(rawExchange || '').trim().toUpperCase();
		return ex ? `${ex}:${sym}` : sym;
	};

	const formatJsonBlock = (value) => {
		if (value === null || value === undefined || value === '') return '—';
		if (typeof value === 'string') return value;
		try {
			return JSON.stringify(value, null, 2);
		} catch (_) {
			return String(value);
		}
	};

	const isExpiredRecord = (expiresAt) => {
		if (!expiresAt) return false;
		const parsed = Date.parse(expiresAt);
		return Number.isFinite(parsed) && parsed <= Date.now();
	};

	const mapAnalysisStatusTone = (statusTone, value) => {
		const normalized = String(value || '').trim().toLowerCase();
		if (normalized === 'complete' || normalized === 'ready') return statusTone('ready');
		if (normalized === 'failed' || normalized === 'error' || normalized === 'misconfigured') return statusTone('misconfigured');
		if (normalized === 'disabled' || normalized === 'skipped') return statusTone('disabled');
		return statusTone(normalized);
	};

	const createView = ({
		element,
		addField,
		sendRequest,
		toIsoTimestamp,
		toDateTimeLocal,
		registerFilterScope,
		syncConsoleUrlFromFilters,
		createLoadingState,
		createEmptyState,
		showError,
		createMetricCard,
		createResultTable,
		createTimestamp,
		statusTone,
		formatJobValue,
		getElement,
	}) => {
		const container = element('div', { className: 'dashboard' });

		const redact = (text) => {
			const fn = root.CabrosAdminRequest && typeof root.CabrosAdminRequest.redactSecret === 'function'
				? root.CabrosAdminRequest.redactSecret
				: null;
			const secret = typeof getElement === 'function' ? (getElement('api-key')?.value || '') : '';
			return fn ? fn(String(text || ''), secret) : String(text || '');
		};

		// --- Summary Panel ---
		const summaryForm = element('form', { className: 'operation-card' });
		const sumHeader = element('div', { className: 'section-heading' });
		const sumTitleWrap = element('div');
		sumTitleWrap.append(
			element('p', { className: 'eyebrow', text: 'Overview' }),
			element('h3', { text: 'Symbol analysis summary' }),
		);
		sumHeader.append(sumTitleWrap);
		summaryForm.append(sumHeader);

		const sumFrom = addField(summaryForm, 'From', 'from', { type: 'datetime-local' });
		const sumTo = addField(summaryForm, 'To', 'to', { type: 'datetime-local' });
		const sumSymbol = addField(summaryForm, 'Symbol', 'symbol', { placeholder: 'e.g. BINANCE:BTCUSDT' });
		const sumExchange = addField(summaryForm, 'Exchange', 'exchange', { placeholder: 'e.g. BINANCE' });
		const sumTimeframe = addField(summaryForm, 'Timeframe', 'timeframe', { placeholder: 'e.g. 4h' });
		const sumLimit = addField(summaryForm, 'Limit', 'limit', { type: 'number', min: 1, max: 1000, value: 500 });
		registerFilterScope('symbolAnalysis.summary', {
			from: sumFrom,
			to: sumTo,
			symbol: sumSymbol,
			exchange: sumExchange,
			timeframe: sumTimeframe,
			limit: sumLimit,
		});

		const sumButton = element('button', { text: 'Load summary' });
		sumButton.type = 'submit';
		const sumOutput = element('div', { className: 'response-block', text: 'No summary requested yet.' });
		sumOutput.setAttribute('aria-live', 'polite');
		const sumPanels = element('div', { className: 'analytics-panels' });

		const applySummaryDefaults = () => {
			const now = new Date();
			sumFrom.value = toDateTimeLocal(new Date(now.getTime() - 24 * 3600000));
			sumTo.value = toDateTimeLocal(now);
		};
		applySummaryDefaults();

		let sumGeneration = 0;
		const loadSummary = async () => {
			const current = ++sumGeneration;
			let query;
			try {
				const start = sumFrom.value ? toIsoTimestamp(sumFrom.value, 'From') : '';
				const end = sumTo.value ? toIsoTimestamp(sumTo.value, 'To') : '';
				if (start && end && start >= end) throw new Error('From must be before To.');
				query = Object.fromEntries(
					Object.entries({
						from: start,
						to: end,
						symbol: normalizeSymbolQuery(sumSymbol.value, sumExchange.value),
						exchange: sumExchange.value.trim().toUpperCase(),
						timeframe: sumTimeframe.value.trim(),
						limit: sumLimit.value,
					}).filter(([, value]) => value !== ''),
				);
			} catch (error) {
				sumPanels.replaceChildren();
				showError(sumOutput, redact(error.message));
				return;
			}

			sumPanels.replaceChildren(createLoadingState('Loading symbol analysis summary…'));
			const data = await sendRequest({
				definition: { method: 'GET', path: '/api/symbol-analyses/summary', label: 'Load summary' },
				path: '/api/symbol-analyses/summary',
				query,
				button: sumButton,
				output: sumOutput,
				isCurrent: () => current === sumGeneration,
				formatResponse: ({ summary: respSummary, status, elapsed }) => `${respSummary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (current !== sumGeneration) return;

			if (!data || !data.summary) {
				sumPanels.replaceChildren();
				if (data) showError(sumOutput, redact(`${sumOutput.textContent}\nThe response did not contain a summary.`));
				return;
			}

			const summary = data.summary;
			const total = Number(summary.totalAnalyses) || 0;
			const byAction = summary.byAction && typeof summary.byAction === 'object' ? summary.byAction : {};
			const grid = element('div', { className: 'metric-grid' });
			grid.append(
				createMetricCard('Total analyses', formatJobValue(total), 'In selected window'),
				createMetricCard('BUY', formatJobValue(Number(byAction.BUY) || 0), 'Bullish decisions'),
				createMetricCard('SELL', formatJobValue(Number(byAction.SELL) || 0), 'Bearish decisions'),
				createMetricCard('NO_TRADE', formatJobValue(Number(byAction.NO_TRADE) || 0), 'Neutral / skipped'),
			);

			if (total === 0) {
				sumPanels.replaceChildren(grid, createEmptyState('No analyses were recorded in this window.'));
				return;
			}

			sumPanels.replaceChildren(grid);
		};

		summaryForm.append(sumButton, sumOutput, sumPanels);
		[sumFrom, sumTo, sumSymbol, sumExchange, sumTimeframe, sumLimit].forEach((field) => {
			field.addEventListener('input', () => {
				sumGeneration += 1;
				sumButton.disabled = false;
				sumPanels.replaceChildren();
				sumOutput.className = 'response-block';
				sumOutput.textContent = 'Filters changed — load summary to refresh.';
			});
		});
		summaryForm.addEventListener('submit', (event) => {
			event.preventDefault();
			syncConsoleUrlFromFilters();
			loadSummary();
		});

		// --- History List Panel ---
		const listForm = element('form', { className: 'operation-card' });
		const listHeader = element('div', { className: 'section-heading' });
		const listTitleWrap = element('div');
		listTitleWrap.append(
			element('p', { className: 'eyebrow', text: 'History' }),
			element('h3', { text: 'Symbol analysis history' }),
		);
		listHeader.append(listTitleWrap);
		listForm.append(listHeader);

		const symbol = addField(listForm, 'Symbol', 'symbol', { placeholder: 'e.g. BINANCE:BTCUSDT' });
		const exchange = addField(listForm, 'Exchange', 'exchange', { placeholder: 'e.g. BINANCE' });
		const timeframe = addField(listForm, 'Timeframe', 'timeframe', { placeholder: 'e.g. 4h' });
		const action = addField(listForm, 'Action', 'action', { tag: 'select' });
		[
			['', 'All actions'],
			['BUY', 'BUY'],
			['SELL', 'SELL'],
			['NO_TRADE', 'NO_TRADE'],
		].forEach(([value, text]) => {
			const option = element('option', { text });
			option.value = value;
			action.append(option);
		});
		const analysisStatus = addField(listForm, 'Analysis status', 'analysisStatus', { tag: 'select' });
		[
			['', 'All statuses'],
			['complete', 'complete'],
			['ready', 'ready'],
			['partial', 'partial'],
			['degraded', 'degraded'],
			['failed', 'failed'],
			['disabled', 'disabled'],
		].forEach(([value, text]) => {
			const option = element('option', { text });
			option.value = value;
			analysisStatus.append(option);
		});
		const windowSelect = addField(listForm, 'Window', 'window', { tag: 'select' });
		[
			['', 'Custom / All'],
			['24', 'Last 24h'],
			['168', 'Last 7d'],
			['720', 'Last 30d'],
		].forEach(([value, text]) => {
			const option = element('option', { text });
			option.value = value;
			windowSelect.append(option);
		});
		const from = addField(listForm, 'From', 'from', { placeholder: 'ISO-8601 timestamp' });
		const to = addField(listForm, 'To', 'to', { placeholder: 'ISO-8601 timestamp' });
		const limit = addField(listForm, 'Limit', 'limit', { type: 'number', min: 1, max: 100, value: 50 });
		const before = addField(listForm, 'Before cursor', 'before', { placeholder: 'nextCursor from previous page' });
		registerFilterScope('symbolAnalysis.list', {
			symbol,
			exchange,
			timeframe,
			action,
			analysisStatus,
			window: windowSelect,
			from,
			to,
			limit,
			before,
		});

		const loadButton = element('button', { text: 'Load analyses' });
		loadButton.type = 'submit';
		const prevButton = element('button', { text: 'Previous page' });
		prevButton.type = 'button';
		prevButton.disabled = true;
		const nextButton = element('button', { text: 'Next page' });
		nextButton.type = 'button';
		nextButton.disabled = true;
		const actionsRow = element('div', { className: 'form-actions' });
		actionsRow.append(loadButton, prevButton, nextButton);

		const listOutput = element('div', { className: 'response-block', text: 'No request sent.' });
		listOutput.setAttribute('aria-live', 'polite');
		const listContainer = element('div', { className: 'analytics-panels' });
		listForm.append(actionsRow, listOutput, listContainer);

		let nextCursor;
		let backCursors = [];
		let listGeneration = 0;

		const buildDetailPanel = (record) => {
			const panel = element('div', { className: 'detail-block' });

			const decisionBlock = element('div', { className: 'detail-block' });
			decisionBlock.append(element('h4', { text: 'Decision' }));
			decisionBlock.append(element('pre', { className: 'result-value', text: formatJsonBlock(record.decision) }));

			const indicatorsBlock = element('div', { className: 'detail-block' });
			indicatorsBlock.append(element('h4', { text: 'Indicators' }));
			indicatorsBlock.append(element('pre', { className: 'result-value', text: formatJsonBlock(record.indicators) }));

			const riskBlock = element('div', { className: 'detail-block' });
			riskBlock.append(element('h4', { text: 'Risk' }));
			riskBlock.append(element('pre', { className: 'result-value', text: formatJsonBlock(record.risk) }));

			const analysisBlock = element('div', { className: 'detail-block' });
			analysisBlock.append(element('h4', { text: 'Analysis' }));
			analysisBlock.append(element('pre', { className: 'result-value', text: formatJsonBlock(record.analysis) }));

			panel.append(decisionBlock, indicatorsBlock, riskBlock, analysisBlock);
			return panel;
		};

		const renderHistoryTable = (analyses) => {
			const detailRows = [];
			const buildRowDetail = (record, idx) => {
				const detailId = `symbol-analysis-detail-${idx}`;
				const detailRow = element('tr', { className: 'symbol-analysis-detail-row' });
				detailRow.id = detailId;
				detailRow.hidden = true;
				const detailCell = element('td', { attributes: { colspan: '12' } });
				let builtDetail = false;

				const toggleBtn = element('button', {
					text: 'Show detail',
					attributes: {
						'aria-expanded': 'false',
						'aria-controls': detailId,
					},
				});
				toggleBtn.type = 'button';
				toggleBtn.addEventListener('click', () => {
					const expanding = detailRow.hidden;
					if (expanding && !builtDetail) {
						detailCell.append(buildDetailPanel(record));
						builtDetail = true;
					}
					detailRow.hidden = !expanding;
					toggleBtn.textContent = expanding ? 'Hide detail' : 'Show detail';
					toggleBtn.setAttribute('aria-expanded', expanding ? 'true' : 'false');
				});
				detailRow.append(detailCell);
				detailRows.push(detailRow);
				return toggleBtn;
			};

			const headers = [
				['Symbol', (r) => r.symbol || '—'],
				['Exchange', (r) => r.exchange || '—'],
				['Asset', (r) => r.asset || '—'],
				['Timeframe', (r) => r.timeframe || '—'],
				['Action', (r) => r.action || '—'],
				['Price', (r) => (r.price !== null && r.price !== undefined ? String(r.price) : '—')],
				['RSI', (r) => (r.rsi !== null && r.rsi !== undefined ? String(r.rsi) : '—')],
				['Status', (r) => {
					const statusVal = r.analysisStatus || 'unknown';
					const tone = mapAnalysisStatusTone(statusTone, statusVal);
					return element('span', {
						className: `status-badge status-${tone}`,
						text: statusVal,
					});
				}],
				['Recorded', (r) => (r.recordedAt ? createTimestamp(r.recordedAt) : '—')],
				['Expires', (r) => {
					if (!r.expiresAt) return '—';
					const wrap = element('span', { className: 'badge-row' });
					wrap.append(createTimestamp(r.expiresAt));
					if (isExpiredRecord(r.expiresAt)) {
						wrap.append(element('span', {
							className: 'status-badge status-disabled',
							text: 'Expired',
						}));
					}
					return wrap;
				}],
				['Duration', (r) => (r.processingTimeMs !== null && r.processingTimeMs !== undefined ? `${r.processingTimeMs} ms` : '—')],
				['Details', (r, idx) => buildRowDetail(r, idx)],
			];

			const indexedRecords = analyses.map((record, idx) => ({ ...record, __rowIdx: idx }));
			headers[11][1] = (r) => buildRowDetail(r, r.__rowIdx);

			const { scroll, table } = createResultTable(
				'Symbol analysis history',
				headers,
				indexedRecords,
				'data-table data-table-scroll',
			);

			const tbody = Array.from(table.children).find((c) => String(c.tagName || '').toUpperCase() === 'TBODY');
			if (tbody && detailRows.length) {
				const interleaved = [];
				Array.from(tbody.children).forEach((row, idx) => {
					interleaved.push(row);
					if (detailRows[idx]) interleaved.push(detailRows[idx]);
				});
				tbody.replaceChildren(...interleaved);
			}
			return scroll;
		};

		const requestPage = async (cursor) => {
			const generation = ++listGeneration;
			const previousBefore = before.value;
			prevButton.disabled = true;
			nextButton.disabled = true;
			before.value = cursor || '';

			const query = Object.fromEntries(
				Object.entries({
					limit: limit.value,
					before: before.value,
					symbol: normalizeSymbolQuery(symbol.value, exchange.value),
					exchange: exchange.value.trim().toUpperCase(),
					timeframe: timeframe.value.trim(),
					action: action.value,
					analysisStatus: analysisStatus.value,
					from: from.value.trim(),
					to: to.value.trim(),
				}).filter(([, value]) => value !== ''),
			);

			listContainer.replaceChildren(createLoadingState('Loading symbol analyses…'));
			const data = await sendRequest({
				definition: { method: 'GET', path: '/api/symbol-analyses', label: 'Load analyses' },
				path: '/api/symbol-analyses',
				query,
				button: loadButton,
				output: listOutput,
				isCurrent: () => generation === listGeneration,
				formatResponse: ({ summary, status, elapsed, data: payload }) => `${summary}\nHTTP ${status} · ${elapsed} ms · `
					+ `${payload && Array.isArray(payload.analyses) ? `${payload.analyses.length} analyses on this page` : 'no analyses returned'}`,
			});
			if (generation !== listGeneration) return false;

			if (!data || !Array.isArray(data.analyses)) {
				before.value = previousBefore;
				listContainer.replaceChildren();
				nextCursor = undefined;
				nextButton.disabled = true;
				prevButton.disabled = !backCursors.length;
				return false;
			}

			let analyses = data.analyses;
			if (analysisStatus.value) {
				const targetStatus = analysisStatus.value.trim().toLowerCase();
				analyses = analyses.filter((item) => String(item.analysisStatus || '').trim().toLowerCase() === targetStatus);
			}

			if (!data.analyses.length) {
				listContainer.replaceChildren(createEmptyState('No analyses were recorded in this window.'));
			} else if (!analyses.length) {
				listContainer.replaceChildren(createEmptyState('No analyses on this page match the selected status.'));
			} else {
				listContainer.replaceChildren(renderHistoryTable(analyses));
			}

			nextCursor = data.nextCursor || undefined;
			nextButton.disabled = !nextCursor;
			prevButton.disabled = !backCursors.length;
			return true;
		};

		const resetPagination = ({ clearCursor }) => {
			listGeneration += 1;
			nextCursor = undefined;
			backCursors = [];
			nextButton.disabled = true;
			prevButton.disabled = true;
			loadButton.disabled = false;
			listContainer.replaceChildren();
			listOutput.className = 'response-block';
			listOutput.textContent = 'Filters changed — load analyses to refresh.';
			if (clearCursor) before.value = '';
		};

		windowSelect.addEventListener('change', () => {
			const hours = Number(windowSelect.value);
			if (Number.isFinite(hours) && hours > 0) {
				const now = new Date();
				from.value = new Date(now.getTime() - hours * 3600000).toISOString();
				to.value = now.toISOString();
			} else {
				from.value = '';
				to.value = '';
			}
			resetPagination({ clearCursor: true });
		});

		[symbol, exchange, timeframe, action, analysisStatus, from, to, limit].forEach((field) => {
			field.addEventListener('input', () => resetPagination({ clearCursor: true }));
			field.addEventListener('change', () => resetPagination({ clearCursor: true }));
		});

		before.addEventListener('input', () => resetPagination({ clearCursor: false }));
		before.addEventListener('change', () => resetPagination({ clearCursor: false }));

		listForm.addEventListener('submit', (event) => {
			event.preventDefault();
			syncConsoleUrlFromFilters();
			backCursors = [];
			return requestPage(before.value);
		});

		nextButton.addEventListener('click', () => {
			if (!nextCursor) return;
			const entry = before.value || '';
			Promise.resolve(requestPage(nextCursor)).then((succeeded) => {
				if (!succeeded) return;
				backCursors.push(entry);
				prevButton.disabled = !backCursors.length;
				syncConsoleUrlFromFilters();
			});
		});

		prevButton.addEventListener('click', () => {
			if (!backCursors.length) return;
			const target = backCursors[backCursors.length - 1];
			Promise.resolve(requestPage(target)).then((succeeded) => {
				if (!succeeded) return;
				backCursors.pop();
				prevButton.disabled = !backCursors.length;
				syncConsoleUrlFromFilters();
			});
		});

		container.append(summaryForm, listForm);
		return container;
	};

	root.CabrosAdminSymbolAnalysis = {
		createView,
		mapAnalysisStatusTone,
		isExpiredRecord,
	};
})(window);
