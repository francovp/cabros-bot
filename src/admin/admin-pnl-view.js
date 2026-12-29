'use strict';

/* global window, document, Blob, URL */
// Measured-ledger dashboard view for the Trading console.
(function expose(root, factory) {
	const api = factory();
	if (typeof module === 'object' && module.exports) module.exports = api;
	else root.CabrosPnlView = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const labels = {
		en: {
			title: 'Measured trading P&L',
			subtitle: 'Measured ledger data only — separate from paper signal outcomes.',
			loading: 'Loading measured trading data…',
			error: 'Trading data could not be loaded.',
			empty: 'No data for',
			all: 'all dates',
			incomplete: 'Fees incomplete',
			truncated: 'Data truncated',
			mixedQuote: 'Mixed quote currencies — combined totals suppressed; see per-currency breakdown below.',
			unresolvedQuote: 'Some fills lack a resolved quote currency — combined totals suppressed.',
			quote: 'Quote',
			byQuote: 'Totals by quote currency',
			net: 'Net P&L',
			realized: 'Realized P&L',
			unrealized: 'Unrealized P&L',
			roi: 'ROI %',
			win: 'Win rate',
			profit: 'Profit factor',
			drawdown: 'Max drawdown',
			fees: 'Total fees',
			hold: 'Average hold (ms)',
			equity: 'Cumulative realized equity',
			daily: 'Daily realized P&L',
			underwater: 'Drawdown',
			approx: 'Chart geometry is approximate; the table shows exact API values.',
			date: 'Date',
			value: 'Value',
			positions: 'Open positions',
			trades: 'Closed trades',
			tradeCount: 'Trades',
			attribution: 'Attribution',
			noRows: 'No records',
			symbol: 'Symbol',
			cost: 'Cost basis',
			mark: 'Mark price',
			exit: 'Exit time',
			origin: 'Origin',
			setup: 'Setup type',
			qty: 'Quantity',
			entry: 'Entry price',
			exitPrice: 'Exit price',
			pnl: 'Realized P&L',
			r: 'R-multiple',
			duration: 'Hold (ms)',
			alerts: 'Alerts',
			bySymbol: 'By Symbol',
			bySetupType: 'By Setup Type',
			byOrigin: 'By Origin',
			byDay: 'By Day',
			preset24h: '24h',
			preset7d: '7D',
			preset30d: '30D',
			preset90d: '90D',
			presetAll: 'All',
		},
		es: {
			title: 'P&L medido de operaciones',
			subtitle: 'Solo datos medidos del libro de operaciones — separado de resultados en papel.',
			loading: 'Cargando datos de operaciones…',
			error: 'No se pudieron cargar los datos.',
			empty: 'Sin datos para',
			all: 'todas las fechas',
			incomplete: 'Comisiones incompletas',
			truncated: 'Datos truncados',
			mixedQuote: 'Monedas de cotización mixtas — totales combinados omitidos; revise el desglose por moneda.',
			unresolvedQuote: 'Algunos fills no tienen moneda de cotización resuelta — totales combinados omitidos.',
			quote: 'Moneda',
			byQuote: 'Totales por moneda de cotización',
			net: 'P&L neto',
			realized: 'P&L realizado',
			unrealized: 'P&L no realizado',
			roi: 'ROI %',
			win: 'Tasa de aciertos',
			profit: 'Factor de beneficio',
			drawdown: 'Caída máxima',
			fees: 'Comisiones totales',
			hold: 'Duración media (ms)',
			equity: 'P&L realizado acumulado',
			daily: 'P&L realizado diario',
			underwater: 'Caída',
			approx: 'El gráfico es aproximado; la tabla muestra los valores exactos de la API.',
			date: 'Fecha',
			value: 'Valor',
			positions: 'Posiciones abiertas',
			trades: 'Operaciones cerradas',
			tradeCount: 'Operaciones',
			attribution: 'Atribución',
			noRows: 'Sin registros',
			symbol: 'Símbolo',
			cost: 'Costo base',
			mark: 'Precio de mercado',
			exit: 'Fecha de salida',
			origin: 'Origen',
			setup: 'Tipo de configuración',
			qty: 'Cantidad',
			entry: 'Precio de entrada',
			exitPrice: 'Precio de salida',
			pnl: 'P&L realizado',
			r: 'Múltiplo R',
			duration: 'Duración (ms)',
			alerts: 'Alertas',
			bySymbol: 'Por Símbolo',
			bySetupType: 'Por Configuración',
			byOrigin: 'Por Origen',
			byDay: 'Por Día',
			preset24h: '24h',
			preset7d: '7D',
			preset30d: '30D',
			preset90d: '90D',
			presetAll: 'Todo',
		},
	};

	const ATTRIBUTION_TABS = [
		['symbol', 'bySymbol'],
		['setupType', 'bySetupType'],
		['origin', 'byOrigin'],
		['day', 'byDay'],
	];

	const DATE_PRESETS = [
		['24h', 'preset24h', 1],
		['7d', 'preset7d', 7],
		['30d', 'preset30d', 30],
		['90d', 'preset90d', 90],
		['all', 'presetAll', 0],
	];

	const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
	const display = (value) => value === null || value === undefined || value === '' ? '—' : String(value);

	function compareValues(a, b, compareDecimal) {
		const missingA = a === null || a === undefined || a === '';
		const missingB = b === null || b === undefined || b === '';
		if (missingA && missingB) return 0;
		if (missingA) return 1;
		if (missingB) return -1;
		if (typeof compareDecimal === 'function' && typeof a === 'string' && typeof b === 'string'
			&& DECIMAL_RE.test(a) && DECIMAL_RE.test(b)) {
			return compareDecimal(a, b) ?? 0;
		}
		if (typeof a === 'number' && typeof b === 'number') return a - b;
		return String(a).localeCompare(String(b));
	}

	function sortRows(rows, sort, compareDecimal) {
		if (!sort || !sort.key) return rows;
		const direction = sort.dir === 'asc' ? 1 : -1;
		return [...rows].sort((a, b) => compareValues(a && a[sort.key], b && b[sort.key], compareDecimal) * direction);
	}

	const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
	const toDateInputValue = (value) => (value ? String(value).slice(0, 10) : '');
	const normalizeToBoundary = (value) => (DATE_ONLY_RE.test(value) ? `${value}T23:59:59.999Z` : value);

	function computeDatePreset(days, now = new Date()) {
		if (!days) return { from: '', to: '' };
		const to = now.toISOString();
		const from = new Date(now.getTime() - days * 86400000).toISOString();
		return { from, to };
	}

	function defaultDownload(filename, content, mimeType) {
		if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return;
		const blob = new Blob([content], { type: mimeType });
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = filename;
		if (typeof link.click === 'function') link.click();
		if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
	}

	function renderMeasured({
		document,
		charts,
		locale = 'en',
		state,
		onGroupChange,
		compareDecimal,
		attributionSort,
		onAttributionSort,
		tradesSort,
		onTradesSort,
	}) {
		const t = labels[locale] || labels.en;
		const node = (tag, text, className) => {
			const el = document.createElement(tag);
			if (className) el.className = className;
			if (text !== undefined) el.textContent = display(text);
			return el;
		};
		const wrap = node('section', undefined, 'measured-pnl-panel');
		wrap.append(node('h2', t.title), node('p', t.subtitle, 'trading-panel-note'));
		const scope = `${state.environment} · ${state.from || t.all} – ${state.to || t.all}`;
		wrap.append(node('p', scope, 'measured-pnl-scope'));
		if (state.status === 'loading' || state.status === 'idle') {
			wrap.append(node('p', t.loading, 'empty-state'));
			return wrap;
		}
		if (state.status === 'error') {
			wrap.append(node('p', `${t.error} (${scope})`, 'empty-state'));
			return wrap;
		}
		const summary = state.summary;
		if (!summary) {
			wrap.append(node('p', `${t.empty} ${scope}`, 'empty-state'));
			return wrap;
		}
		if (summary.quoteAsset) {
			wrap.children[wrap.children.length - 1].textContent = `${state.environment} · ${summary.quoteAsset} · ${state.from || t.all} – ${state.to || t.all}`;
		}
		if (summary.mixedQuoteAssets) {
			wrap.append(node('p', t.mixedQuote, 'selftest-notice'));
		}
		if (summary.quoteAssetComplete === false) {
			wrap.append(node('p', t.unresolvedQuote, 'selftest-notice'));
		}
		if (!summary.feesComplete || (state.trades?.trades || []).some((trade) => trade.feesComplete === false)
			|| (state.positions?.positions || []).some((position) => position.feesComplete === false)) {
			wrap.append(node('p', t.incomplete, 'selftest-notice'));
		}
		if (summary.scanTruncated || state.positions?.scanTruncated || state.trades?.pagination?.scanTruncated) {
			wrap.append(node('p', t.truncated, 'selftest-notice'));
		}
		const series = summary.equity || [];
		const metrics = [
			['net', 'netPnl'],
			['realized', 'realizedPnl'],
			['unrealized', 'unrealizedPnl'],
			['roi', 'roiPct'],
			['win', 'winRate'],
			['profit', 'profitFactor'],
			['drawdown', 'maxDrawdown'],
			['fees', 'totalFees'],
			['hold', 'avgHoldMs'],
		];
		const dl = node('dl', undefined, 'metric-grid kpi-strip measured-kpi-strip');
		metrics.forEach(([label, key]) => {
			const dt = node('dt', t[label], 'metric-label');
			const dd = node('dd', summary[key], 'metric-value tabular-nums');
			if ((key === 'netPnl' || key === 'realizedPnl') && series.length >= 2 && typeof charts?.sparkline === 'function') {
				const spark = charts.sparkline(series.map((point) => Number(point.equity)).filter(Number.isFinite), { label: t[label] });
				if (spark) dd.append(spark);
			}
			dl.append(dt, dd);
		});
		wrap.append(dl);

		const quoteBuckets = summary.totalsByQuote && typeof summary.totalsByQuote === 'object'
			? Object.entries(summary.totalsByQuote).map(([key, bucket]) => ({
				key,
				...bucket,
				quoteLabel: bucket.quoteAsset || key,
			}))
			: [];
		const showQuoteBreakdown = quoteBuckets.length > 0 && (summary.mixedQuoteAssets || summary.quoteAssetComplete === false || quoteBuckets.length > 1);

		const table = (title, rows, columns, sort, onSort) => {
			const section = node('section', undefined, 'measured-table-section');
			section.append(node('h3', title));
			if (!rows.length) {
				section.append(node('p', `${t.noRows} · ${scope}`, 'empty-state'));
				return section;
			}
			const ordered = sortRows(rows, sort, compareDecimal);
			const grid = node('table', undefined, 'data-table data-table-scroll');
			const head = node('tr');
			columns.forEach(([label, key]) => {
				const th = node('th', label);
				if (typeof onSort === 'function' && key !== 'alertIds') {
					th.setAttribute('data-sort-key', key);
					th.setAttribute('aria-sort', sort && sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
					th.addEventListener('click', () => onSort(key));
				}
				head.append(th);
			});
			grid.append(head);
			ordered.forEach((row) => {
				const tr = node('tr');
				columns.forEach(([, key]) => {
					const cell = node('td');
					if (key === 'alertIds' && Array.isArray(row[key]) && row[key].length) {
						row[key].forEach((id) => {
							const link = node('a', id);
							link.href = `#/alerts/${encodeURIComponent(id)}/trade`;
							cell.append(link);
						});
					} else {
						cell.textContent = display(row[key]);
					}
					tr.append(cell);
				});
				grid.append(tr);
			});
			section.append(grid);
			return section;
		};

		if (showQuoteBreakdown) {
			wrap.append(table(
				t.byQuote,
				quoteBuckets,
				[
					[t.quote, 'quoteLabel'],
					[t.tradeCount, 'tradeCount'],
					[t.realized, 'realizedPnl'],
					[t.unrealized, 'unrealizedPnl'],
					[t.net, 'netPnl'],
					[t.roi, 'roiPct'],
					[t.win, 'winRate'],
					[t.fees, 'totalFees'],
				],
			));
		}

		[['equity', 'equityChart', 'equity'], ['daily', 'columnChart', 'daily'], ['underwater', 'drawdownChart', 'drawdown']].forEach(([title, method, key]) => {
			const section = table(t[title], series, [[t.date, 'date'], [t.value, key]]);
			if (series.length && typeof charts?.[method] === 'function') {
				section.append(node('p', t.approx, 'trading-panel-note'), charts[method](series, { xKey: 'date', yKey: key, precomputed: key === 'drawdown', label: t[title] }));
			}
			wrap.append(section);
		});

		const groups = state.attribution?.groups || [];
		const attribution = table(
			t.attribution,
			groups,
			[[t.symbol, 'key'], [t.quote, 'quoteAsset'], [t.tradeCount, 'tradeCount'], [t.pnl, 'realizedPnl'], [t.roi, 'roiPct'], [t.win, 'winRate'], [t.fees, 'totalFees']],
			attributionSort,
			onAttributionSort,
		);
		if (typeof onGroupChange === 'function') {
			const tabs = node('div', undefined, 'attribution-tabs');
			tabs.setAttribute('role', 'tablist');
			ATTRIBUTION_TABS.forEach(([dim, labelKey]) => {
				const tab = node('button', t[labelKey], 'button-ghost');
				tab.type = 'button';
				tab.setAttribute('role', 'tab');
				tab.setAttribute('aria-pressed', state.groupBy === dim ? 'true' : 'false');
				tab.addEventListener('click', () => onGroupChange(dim));
				tabs.append(tab);
			});
			attribution.append(tabs);
		}
		if (groups.length && !summary.mixedQuoteAssets && summary.quoteAssetComplete !== false && typeof charts?.barChart === 'function') {
			attribution.append(node('p', t.approx, 'trading-panel-note'), charts.barChart(groups.map((group) => ({ label: group.key, value: group.realizedPnl })), { label: t.attribution }));
		}
		wrap.append(attribution);

		const positions = state.positions?.positions || [];
		const exposure = table(t.positions, positions, [[t.symbol, 'symbol'], [t.quote, 'quoteAsset'], [t.qty, 'qty'], [t.cost, 'costBasis'], [t.mark, 'markPrice'], [t.unrealized, 'unrealizedPnl']]);
		if (positions.length && !summary.mixedQuoteAssets && summary.quoteAssetComplete !== false && typeof charts?.donutChart === 'function') {
			exposure.append(node('p', t.approx, 'trading-panel-note'), charts.donutChart(positions.map((position) => ({ label: position.symbol, value: position.costBasis })), { label: t.positions }));
		}
		wrap.append(exposure);

		wrap.append(table(
			t.trades,
			state.trades?.trades || [],
			[
				[t.exit, 'exitAt'],
				[t.symbol, 'symbol'],
				[t.quote, 'quoteAsset'],
				[t.origin, 'origin'],
				[t.setup, 'setupType'],
				[t.qty, 'qty'],
				[t.entry, 'entryPrice'],
				[t.exitPrice, 'exitPrice'],
				[t.pnl, 'realizedPnl'],
				[t.roi, 'roiPct'],
				[t.r, 'rMultiple'],
				[t.fees, 'fees'],
				[t.duration, 'holdMs'],
				[t.alerts, 'alertIds'],
			],
			tradesSort,
			onTradesSort,
		));
		return wrap;
	}

	function createMeasuredDashboard({
		document,
		charts,
		createData,
		get,
		subscribe,
		onDetach,
		locale = 'en',
		download = defaultDownload,
		csv,
		compareDecimal,
	}) {
		const t = labels[locale] || labels.en;
		const es = locale === 'es';
		const text = (en, spanish) => es ? spanish : en;
		const root = document.createElement('section');
		root.className = 'measured-pnl-dashboard dashboard-section';
		const toolbar = document.createElement('form');
		toolbar.className = 'operation-card measured-pnl-toolbar';
		const output = document.createElement('div');
		const status = document.createElement('p');
		status.className = 'trading-panel-note';
		let latest = null;
		let attributionSort = null;
		let tradesSort = null;

		const select = (label, values) => {
			const field = document.createElement('select');
			field.setAttribute('aria-label', label);
			values.forEach(([value, name]) => {
				const option = document.createElement('option');
				option.value = value;
				option.textContent = name;
				field.append(option);
			});
			if (values.length) field.value = values[0][0];
			toolbar.append(field);
			return field;
		};
		const environment = select(text('Environment', 'Entorno'), [['testnet', 'testnet'], ['demo', 'demo'], ['live', 'live']]);
		const polling = select(text('Auto-refresh', 'Actualización automática'), [['0', text('Off', 'Desactivado')], ['15', '15s'], ['30', '30s'], ['60', '60s']]);
		const group = select(text('Attribution', 'Atribución'), [['symbol', text('Symbol', 'Símbolo')], ['setupType', text('Setup type', 'Tipo de configuración')], ['origin', text('Origin', 'Origen')], ['day', text('Day', 'Día')]]);
		const input = (label, type) => {
			const field = document.createElement('input');
			field.type = type;
			field.setAttribute('aria-label', label);
			toolbar.append(field);
			return field;
		};
		const from = input(text('From', 'Desde'), 'date');
		const to = input(text('To', 'Hasta'), 'date');
		const symbol = input(text('Symbol filter', 'Filtrar símbolo'), 'text');
		const button = (label, action, type = 'button') => {
			const control = document.createElement('button');
			control.type = type;
			control.textContent = label;
			if (action) control.addEventListener('click', action);
			toolbar.append(control);
			return control;
		};
		DATE_PRESETS.forEach(([, labelKey, days]) => {
			button(t[labelKey], () => {
				const range = computeDatePreset(days);
				from.value = toDateInputValue(range.from);
				to.value = toDateInputValue(range.to);
				data.configure({ environment: environment.value, from: range.from, to: range.to, symbol: symbol.value.trim().toUpperCase(), groupBy: group.value });
			});
		});
		button(text('Refresh', 'Actualizar'), null, 'submit');
		const previous = button(text('Previous', 'Anterior'), () => data.previous());
		const next = button(text('Next', 'Siguiente'), () => data.next());
		button('JSON', () => {
			if (latest && download) download('trades.json', JSON.stringify(latest.trades?.trades || [], null, 2), 'application/json');
		});
		button('CSV', () => {
			if (!latest || !download || !csv) return;
			const columns = ['exitAt', 'symbol', 'quoteAsset', 'origin', 'setupType', 'qty', 'entryPrice', 'exitPrice', 'realizedPnl', 'roiPct', 'rMultiple', 'fees', 'feesComplete', 'holdMs', 'alertIds']
				.map((key) => ({ key, label: key }));
			download('trades.csv', csv(latest.trades?.trades || [], columns), 'text/csv');
		});
		root.append(toolbar, status, output);

		const toggleSort = (current, key) => (current && current.key === key
			? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
			: { key, dir: 'desc' });

		const renderCurrent = (state) => {
			latest = state;
			status.textContent = state.updatedAt ? `${text('Last updated', 'Última actualización')}: ${state.updatedAt}` : '';
			previous.disabled = !state.previous?.length;
			next.disabled = !state.trades?.pagination?.nextCursor;
			output.replaceChildren(renderMeasured({
				document,
				charts,
				locale,
				state,
				compareDecimal,
				attributionSort,
				tradesSort,
				onGroupChange: (dim) => {
					group.value = dim;
					data.configure({ groupBy: dim });
				},
				onAttributionSort: (key) => {
					attributionSort = toggleSort(attributionSort, key);
					if (latest) renderCurrent(latest);
				},
				onTradesSort: (key) => {
					tradesSort = toggleSort(tradesSort, key);
					if (latest) renderCurrent(latest);
				},
			}));
		};

		const data = createData({ get, subscribe, onChange: renderCurrent });
		polling.addEventListener('change', () => data.setPolling(Number(polling.value)));
		toolbar.addEventListener('submit', (event) => {
			event.preventDefault();
			if (from.value && to.value && from.value > to.value) {
				status.textContent = text('From must not be later than To.', 'Desde no puede ser posterior a Hasta.');
				return;
			}
			data.configure({
				environment: environment.value,
				from: from.value,
				to: normalizeToBoundary(to.value),
				symbol: symbol.value.trim().toUpperCase(),
				groupBy: group.value,
			});
		});
		if (typeof onDetach === 'function') onDetach(() => data.dispose());
		data.refresh();
		return root;
	}

	return { labels, computeDatePreset, sortRows, renderMeasured, createMeasuredDashboard };
}));
