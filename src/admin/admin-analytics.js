'use strict';

/* global window */
(function exposeAnalytics(root) {
	const createView = ({ element, addField, sendRequest, toIsoTimestamp, toDateTimeLocal, registerFilterScope, syncConsoleUrlFromFilters, createLoadingState, showError,
		createMetricCard, createResultTable, formatJobValue, displayLabel, parseAlertExportResponse, charts }) => {
		const view = element('div', { className: 'dashboard' });
		const form = element('form', { className: 'operation-card' });
		const from = addField(form, 'From', 'from', { type: 'datetime-local', required: true });
		const to = addField(form, 'To', 'to', { type: 'datetime-local', required: true });
		const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 1000, value: 500 });
		const source = addField(form, 'Source', 'source');
		const enriched = addField(form, 'Enriched', 'enriched', { tag: 'select' });
		registerFilterScope('analytics.filters', { from, to, limit, source, enriched });
		[['', 'All alerts'], ['true', 'Enriched only'], ['false', 'Not enriched']].forEach(([value, text]) => {
			const option = element('option', { text });
			option.value = value;
			enriched.append(option);
		});
		const button = element('button', { text: 'Load analytics' });
		button.type = 'submit';
		const output = element('div', { className: 'response-block', text: 'No analytics requested yet.' });
		output.setAttribute('aria-live', 'polite');
		const panels = element('div', { className: 'analytics-panels' });
		let generation = 0;
		let inFlight = false;
		let pending = false;
		const invalidate = () => {
			generation += 1;
			pending = false;
			button.disabled = false;
			panels.replaceChildren();
			output.className = 'response-block';
			output.textContent = 'Filters changed — load analytics to refresh.';
		};
		[from, to, limit, source, enriched].forEach((field) => {
			field.addEventListener('input', invalidate);
			field.addEventListener('change', () => {
				invalidate();
				load();
			});
		});
		const setWindow = (hours) => {
			const now = new Date();
			from.value = toDateTimeLocal(new Date(now.getTime() - hours * 3600000));
			to.value = toDateTimeLocal(now);
			invalidate();
		};
		[['Last 24h', 24], ['Last 7d', 168], ['Last 30d', 720]].forEach(([label, hours]) => {
			const preset = element('button', { text: label });
			preset.type = 'button';
			preset.addEventListener('click', () => {
				setWindow(hours);
				syncConsoleUrlFromFilters();
				load();
			});
			form.append(preset);
		});
		const format = addField(form, 'Export format', 'format', { tag: 'select' });
		[['jsonl', 'JSONL'], ['csv', 'CSV']].forEach(([value, text]) => {
			const option = element('option', { text });
			option.value = value;
			format.append(option);
		});
		const includeText = addField(form, 'Include raw alert text (explicit opt-in)', 'includeText', { type: 'checkbox', checked: false });
		const exportButton = element('button', { text: 'Export alerts' });
		exportButton.type = 'button';
		const exportOutput = element('div', { className: 'response-block', text: 'No export requested yet.' });
		exportOutput.setAttribute('aria-live', 'polite');
		form.append(button, exportButton, output, exportOutput, panels);
		setWindow(24);
		const getQuery = () => {
			const start = toIsoTimestamp(from.value, 'From');
			const end = toIsoTimestamp(to.value, 'To');
			if (!start || !end || start >= end) throw new Error('From must be before To.');
			if (Date.parse(end) - Date.parse(start) > 31 * 86400000) throw new Error('The shared window cannot exceed 31 days.');
			return Object.fromEntries(Object.entries({ from: start, to: end, limit: limit.value, source: source.value, enriched: enriched.value }).filter(([, value]) => value !== ''));
		};
		exportButton.addEventListener('click', async () => {
			try {
				await sendRequest({
					definition: { method: 'GET', path: '/api/alerts/export', label: 'Export alerts' },
					path: '/api/alerts/export', query: { ...getQuery(), format: format.value, includeText: includeText.checked },
					button: exportButton, output: exportOutput, parseSuccessResponse: parseAlertExportResponse(format.value),
				});
			} catch (error) { showError(exportOutput, error.message); }
		});
		const performLoad = async () => {
			const current = ++generation;
			let query;
			try {
				query = getQuery();
				query.interval = Date.parse(query.to) - Date.parse(query.from) <= 2 * 86400000 ? 'hour' : 'day';
			} catch (error) {
				panels.replaceChildren();
				showError(output, error.message);
				return;
			}
			panels.replaceChildren(createLoadingState('Loading analytics…'));
			const data = await sendRequest({
				definition: { method: 'GET', path: '/api/alerts/summary', label: 'Load alert analytics' },
				path: '/api/alerts/summary', query, button, output,
				isCurrent: () => current === generation,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (current !== generation) return;
			if (!data || !data.summary) {
				panels.replaceChildren();
				if (data) showError(output, `${output.textContent}\nThe response did not contain an analytics summary.`);
				return;
			}
			const summary = data.summary;
			if (summary.totalAlerts === 0) {
				const windowInfo = summary.window || query;
				panels.replaceChildren(element('p', { text: `No alerts in this window: ${windowInfo.from} → ${windowInfo.to}` }));
				return;
			}
			const delivery = summary.delivery || {};
			const enrichment = summary.enrichment || {};
			const usage = enrichment.tokenUsage || {};
			const coverage = enrichment.riskMetadataCoverage || {};
			const enrichedCount = enrichment.enrichedAlerts == null ? NaN : Number(enrichment.enrichedAlerts);
			const total = Number(summary.totalAlerts);
			const scanLimit = Number(summary.window?.limit);
			const share = Number.isFinite(enrichedCount) && total > 0 ? `${(enrichedCount / total * 100).toFixed(1)}%` : '—';
			const grid = element('div', { className: 'metric-grid' });
			grid.append(
				createMetricCard('Total alerts', formatJobValue(summary.totalAlerts), 'In monitored window'),
				createMetricCard('Delivery', `${formatJobValue(delivery.totalSuccess)} ok`, `${formatJobValue(delivery.totalFailure)} failed`),
				createMetricCard('Tokens', formatJobValue(usage.totalTokens), `Estimated cost ${formatJobValue(usage.totalCost)}${usage.pricing?.unknownModelPricing ? ' (partial: unknown model pricing)' : ''}`),
				createMetricCard('Enriched alerts', share, `${formatJobValue(enrichment.enrichedAlerts)} enriched`),
			);
			const section = (title, content) => {
				const node = element('section', { className: 'dashboard-section' });
				node.append(element('h3', { text: title }), content);
				return node;
			};
			const buckets = Array.isArray(summary.buckets) ? summary.buckets : [];
			const points = buckets.map((bucket) => ({ time: bucket.bucketStart, total: bucket.total }));
			const grouped = buckets.map((bucket) => ({ label: bucket.bucketStart, success: bucket.success, failure: bucket.failure }));
			const channels = Object.entries(delivery.byChannel || {});
			const coverageRows = Object.entries(coverage.fields || {}).map(([name, info]) => [name, info, coverage.denominator]);
			if (coverage.directionEchoRate) coverageRows.push(['directionEchoRate', { populated: coverage.directionEchoRate.echoed, percentage: coverage.directionEchoRate.percentage }, coverage.directionEchoRate.total]);
			panels.replaceChildren(
				...(scanLimit > 0 && total >= scanLimit ? [element('p', { className: 'request-state', text: `Scan limit of ${scanLimit} reached; results may be incomplete.` })] : []),
				grid,
				section('Alert volume over time', charts.lineChart([{ label: 'Alerts', points }], { xKey: 'time', yKey: 'total', label: 'Alert volume over time' })),
				section('Delivery by time', charts.groupedBarChart(grouped, { label: 'Delivery success and failure by time', keys: ['success', 'failure'] })),
				section('Delivery by channel', charts.barChart(channels.map(([name, stats]) => ({ label: displayLabel(name), value: stats.total })), {
					label: 'Delivery by channel', tableHeaders: ['Channel', 'Total', 'Success', 'Failure'],
					tableRows: channels.map(([name, stats]) => [displayLabel(name), formatJobValue(stats.total), formatJobValue(stats.success), formatJobValue(stats.failure)]),
				})),
				section('Risk metadata coverage', createResultTable('Risk metadata coverage', [
					['Field', ([name]) => displayLabel(name)],
					['Populated', ([, info, denominator]) => `${formatJobValue(info.populated)} / ${formatJobValue(denominator)}`],
					['Coverage', ([, info]) => `${formatJobValue(info.percentage)}%`],
				], coverageRows).scroll),
			);
		};
		const load = async () => {
			try {
				getQuery();
			} catch (error) {
				generation += 1;
				pending = false;
				panels.replaceChildren();
				showError(output, error.message);
				return;
			}
			if (inFlight) {
				pending = true;
				return;
			}
			inFlight = true;
			try {
				await performLoad();
			} finally {
				inFlight = false;
				if (pending) {
					pending = false;
					load();
				}
			}
		};
		form.addEventListener('submit', (event) => {
			event.preventDefault();
			return load();
		});
		view.append(form);
		return view;
	};
	root.CabrosAdminAnalytics = { createView };
}(window));
