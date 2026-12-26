'use strict';

/* global window */
// Isolated measured-ledger presentation. Host integration awaits the modular shell.
(function expose(root, factory) {
	const api = factory();
	if (typeof module === 'object' && module.exports) module.exports = api;
	else root.CabrosPnlView = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const labels = {
		en: { title: 'Measured trading P&L', loading: 'Loading measured trading data…', error: 'Trading data could not be loaded.',
			empty: 'No data for', all: 'all dates', incomplete: 'Fees incomplete', truncated: 'Data truncated',
			net: 'Net P&L', realized: 'Realized P&L', unrealized: 'Unrealized P&L', roi: 'ROI %', win: 'Win rate',
			profit: 'Profit factor', drawdown: 'Max drawdown', fees: 'Total fees', hold: 'Average hold (ms)',
			equity: 'Cumulative realized equity', daily: 'Daily realized P&L', underwater: 'Drawdown',
			approx: 'Chart geometry is approximate; the table shows exact API values.', date: 'Date', value: 'Value',
			positions: 'Open positions', trades: 'Closed trades', attribution: 'Attribution', noRows: 'No records',
			symbol: 'Symbol', cost: 'Cost basis', mark: 'Mark price', exit: 'Exit time', origin: 'Origin', setup: 'Setup type',
			qty: 'Quantity', entry: 'Entry price', exitPrice: 'Exit price', pnl: 'Realized P&L', r: 'R-multiple', duration: 'Hold (ms)', alerts: 'Alerts' },
		es: { title: 'P&L medido de operaciones', loading: 'Cargando datos de operaciones…', error: 'No se pudieron cargar los datos.',
			empty: 'Sin datos para', all: 'todas las fechas', incomplete: 'Comisiones incompletas', truncated: 'Datos truncados',
			net: 'P&L neto', realized: 'P&L realizado', unrealized: 'P&L no realizado', roi: 'ROI %', win: 'Tasa de aciertos',
			profit: 'Factor de beneficio', drawdown: 'Caída máxima', fees: 'Comisiones totales', hold: 'Duración media (ms)',
			equity: 'P&L realizado acumulado', daily: 'P&L realizado diario', underwater: 'Caída',
			approx: 'El gráfico es aproximado; la tabla muestra los valores exactos de la API.', date: 'Fecha', value: 'Valor',
			positions: 'Posiciones abiertas', trades: 'Operaciones cerradas', attribution: 'Atribución', noRows: 'Sin registros',
			symbol: 'Símbolo', cost: 'Costo base', mark: 'Precio de mercado', exit: 'Fecha de salida', origin: 'Origen', setup: 'Tipo de configuración',
			qty: 'Cantidad', entry: 'Precio de entrada', exitPrice: 'Precio de salida', pnl: 'P&L realizado', r: 'Múltiplo R', duration: 'Duración (ms)', alerts: 'Alertas' },
	};
	const display = (value) => value === null || value === undefined || value === '' ? '—' : String(value);
	function renderMeasured({ document, charts, locale = 'en', state }) {
		const t = labels[locale] || labels.en;
		const node = (tag, text) => {
			const el = document.createElement(tag);
			if (text !== undefined) el.textContent = display(text);
			return el;
		};
		const wrap = node('section');
		wrap.append(node('h2', t.title));
		const scope = `${state.environment} · ${state.from || t.all} – ${state.to || t.all}`;
		wrap.append(node('p', scope));
		if (state.status === 'loading' || state.status === 'idle') {
			wrap.append(node('p', t.loading));
			return wrap;
		}
		if (state.status === 'error') {
			wrap.append(node('p', t.error));
			return wrap;
		}
		const summary = state.summary;
		if (!summary) {
			wrap.append(node('p', `${t.empty} ${scope}`));
			return wrap;
		}
		if (!summary.feesComplete || (state.trades?.trades || []).some((trade) => trade.feesComplete === false)
			|| (state.positions?.positions || []).some((position) => position.feesComplete === false)) wrap.append(node('p', t.incomplete));
		if (summary.scanTruncated || state.positions?.scanTruncated || state.trades?.pagination?.scanTruncated) wrap.append(node('p', t.truncated));
		const metrics = [['net', 'netPnl'], ['realized', 'realizedPnl'], ['unrealized', 'unrealizedPnl'], ['roi', 'roiPct'],
			['win', 'winRate'], ['profit', 'profitFactor'], ['drawdown', 'maxDrawdown'], ['fees', 'totalFees'], ['hold', 'avgHoldMs']];
		const dl = node('dl');
		metrics.forEach(([label, key]) => dl.append(node('dt', t[label]), node('dd', summary[key])));
		wrap.append(dl);
		const table = (title, rows, columns) => {
			const section = node('section'); section.append(node('h3', title));
			if (!rows.length) {
				section.append(node('p', `${t.noRows} · ${scope}`));
				return section;
			}
			const grid = node('table'); const head = node('tr');
			columns.forEach(([label]) => head.append(node('th', label)));
			grid.append(head);
			rows.forEach((row) => {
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
			section.append(grid); return section;
		};
		const series = summary.equity || [];
		[['equity', 'equityChart', 'equity'], ['daily', 'columnChart', 'daily'], ['underwater', 'drawdownChart', 'drawdown']].forEach(([title, method, key]) => {
			const section = table(t[title], series, [[t.date, 'date'], [t.value, key]]);
			if (series.length && typeof charts?.[method] === 'function') {
				section.append(node('p', t.approx), charts[method](series, { xKey: 'date', yKey: key, precomputed: key === 'drawdown', label: t[title] }));
			}
			wrap.append(section);
		});
		const groups = state.attribution?.groups || [];
		const attribution = table(t.attribution, groups, [[t.symbol, 'key'], [t.pnl, 'realizedPnl'], [t.roi, 'roiPct'], [t.win, 'winRate'], [t.fees, 'totalFees']]);
		if (groups.length && typeof charts?.barChart === 'function') {
			attribution.append(node('p', t.approx), charts.barChart(groups.map((group) => ({ label: group.key, value: group.realizedPnl })), { label: t.attribution }));
		}
		wrap.append(attribution);
		const positions = state.positions?.positions || [];
		const exposure = table(t.positions, positions, [[t.symbol, 'symbol'], [t.qty, 'qty'], [t.cost, 'costBasis'], [t.mark, 'markPrice'], [t.unrealized, 'unrealizedPnl']]);
		if (positions.length && typeof charts?.donutChart === 'function') {
			exposure.append(node('p', t.approx), charts.donutChart(positions.map((position) => ({ label: position.symbol, value: position.costBasis })), { label: t.positions }));
		}
		wrap.append(exposure);
		wrap.append(table(t.trades, state.trades?.trades || [], [[t.exit, 'exitAt'], [t.symbol, 'symbol'], [t.origin, 'origin'], [t.setup, 'setupType'],
			[t.qty, 'qty'], [t.entry, 'entryPrice'], [t.exitPrice, 'exitPrice'], [t.pnl, 'realizedPnl'], [t.roi, 'roiPct'], [t.r, 'rMultiple'], [t.fees, 'fees'], [t.duration, 'holdMs'], [t.alerts, 'alertIds']]));
		return wrap;
	}
	function createMeasuredDashboard({ document, charts, createData, get, subscribe, onDetach, locale = 'en', download, csv }) {
		const es = locale === 'es';
		const text = (en, spanish) => es ? spanish : en;
		const root = document.createElement('section');
		const toolbar = document.createElement('form');
		const output = document.createElement('div');
		const status = document.createElement('p');
		let latest = null;
		const select = (label, values) => {
			const field = document.createElement('select');
			field.setAttribute('aria-label', label);
			values.forEach(([value, name]) => {
				const option = document.createElement('option');
				option.value = value;
				option.textContent = name;
				field.append(option);
			});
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
		button(text('Refresh', 'Actualizar'), null, 'submit');
		const previous = button(text('Previous', 'Anterior'), () => data.previous());
		const next = button(text('Next', 'Siguiente'), () => data.next());
		button('JSON', () => { if (latest && download) download('trades.json', JSON.stringify(latest.trades?.trades || [], null, 2), 'application/json'); });
		button('CSV', () => {
			if (!latest || !download || !csv) return;
			const columns = ['exitAt', 'symbol', 'origin', 'setupType', 'qty', 'entryPrice', 'exitPrice', 'realizedPnl', 'roiPct', 'rMultiple', 'fees', 'feesComplete', 'holdMs', 'alertIds']
				.map((key) => ({ key, label: key }));
			download('trades.csv', csv(latest.trades?.trades || [], columns), 'text/csv');
		});
		root.append(toolbar, status, output);
		const data = createData({ get, subscribe, onChange: (state) => {
			latest = state;
			status.textContent = state.updatedAt ? `${text('Last updated', 'Última actualización')}: ${state.updatedAt}` : '';
			previous.disabled = !state.previous?.length;
			next.disabled = !state.trades?.pagination?.nextCursor;
			output.replaceChildren(renderMeasured({ document, charts, locale, state }));
		} });
		polling.addEventListener('change', () => data.setPolling(Number(polling.value)));
		toolbar.addEventListener('submit', (event) => {
			event.preventDefault();
			if (from.value && to.value && from.value > to.value) {
				status.textContent = text('From must not be later than To.', 'Desde no puede ser posterior a Hasta.');
				return;
			}
			data.configure({ environment: environment.value, from: from.value, to: to.value, symbol: symbol.value.trim().toUpperCase(), groupBy: group.value });
		});
		if (typeof onDetach === 'function') onDetach(() => data.dispose());
		data.refresh();
		return root;
	}
	return { labels, renderMeasured, createMeasuredDashboard };
}));
