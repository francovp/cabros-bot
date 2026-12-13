'use strict';

/* global window */
(function exposeFeedback(root) {
	const sortBreakdown = (map) => Object.entries(map && typeof map === 'object' ? map : {})
		.map(([key, value]) => [key, Number(value) || 0])
		.sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));

	const formatShare = (count, total) => {
		if (!total || total <= 0) return '0.0%';
		return `${((count / total) * 100).toFixed(1)}%`;
	};

	const formatRatioValue = (total, rawRatio) => {
		const numericTotal = Number(total) || 0;
		const numericRatio = Number(rawRatio);
		if (numericTotal <= 0 || !Number.isFinite(numericRatio)) return '0';
		return String(Number(numericRatio.toFixed(4)));
	};

	const createView = ({
		element,
		addField,
		sendRequest,
		toIsoTimestamp,
		toDateTimeLocal,
		reportWindowDefaults,
		registerFilterScope,
		syncConsoleUrlFromFilters,
		createLoadingState,
		createEmptyState,
		showError,
		createMetricCard,
		createResultTable,
		formatJobValue,
		displayLabel,
		getElement,
		charts,
	}) => {
		const view = element('div', { className: 'dashboard' });
		const form = element('form', { className: 'operation-card' });
		const from = addField(form, 'From', 'from', { type: 'datetime-local', required: true });
		const to = addField(form, 'To', 'to', { type: 'datetime-local', required: true });
		const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 1000, value: 500 });
		const source = addField(form, 'Source', 'source', { placeholder: 'All sources (e.g. webhook-alert, scanner, news)' });
		registerFilterScope('feedback.filters', { from, to, limit, source });

		const button = element('button', { text: 'Load feedback' });
		button.type = 'submit';
		const output = element('div', { className: 'response-block', text: 'No feedback summary requested yet.' });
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
			output.textContent = 'Filters changed — load feedback to refresh.';
		};

		const applyDefaults = () => {
			const defaults = typeof reportWindowDefaults === 'function' ? reportWindowDefaults() : null;
			if (defaults && defaults.from && defaults.to) {
				from.value = defaults.from;
				to.value = defaults.to;
				return;
			}
			const now = new Date();
			from.value = toDateTimeLocal(new Date(now.getTime() - 24 * 3600000));
			to.value = toDateTimeLocal(now);
		};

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

		form.append(button, output, panels);
		applyDefaults();

		[from, to, limit, source].forEach((field) => {
			field.addEventListener('input', invalidate);
			field.addEventListener('change', () => {
				invalidate();
				load();
			});
		});

		const getQuery = () => {
			const start = toIsoTimestamp(from.value, 'From');
			const end = toIsoTimestamp(to.value, 'To');
			if (!start || !end || start >= end) throw new Error('From must be before To.');
			const trimmedSource = typeof source.value === 'string' ? source.value.trim() : '';
			return Object.fromEntries(
				Object.entries({
					from: start,
					to: end,
					limit: limit.value,
					source: trimmedSource,
				}).filter(([, value]) => value !== ''),
			);
		};

		const redact = (text) => {
			const fn = root.CabrosAdminRequest && typeof root.CabrosAdminRequest.redactSecret === 'function'
				? root.CabrosAdminRequest.redactSecret
				: null;
			const secret = typeof getElement === 'function' ? (getElement('api-key')?.value || '') : '';
			return fn ? fn(String(text || ''), secret) : String(text || '');
		};

		const section = (title, content) => {
			const node = element('section', { className: 'dashboard-section' });
			node.append(element('h3', { text: title }), content);
			return node;
		};

		const buildBreakdownSection = (title, caption, keyHeader, entries, total, formatKey = (k) => k) => {
			if (!entries.length) {
				return section(title, createEmptyState(`No ${title.toLowerCase()} entries in this window.`));
			}
			const { scroll } = createResultTable(caption, [
				[keyHeader, ([name]) => formatKey(name), ([name]) => formatKey(name)],
				['Count', ([, count]) => formatJobValue(count), ([, count]) => (Number.isFinite(Number(count)) ? Number(count) : null)],
				['Share', ([, count]) => formatShare(count, total), ([, count]) => (Number.isFinite(Number(count)) ? Number(count) : null)],
			], entries, 'data-table', { sortable: true });
			return section(title, scroll);
		};

		const performLoad = async () => {
			const current = ++generation;
			let query;
			try {
				query = getQuery();
			} catch (error) {
				panels.replaceChildren();
				showError(output, redact(error.message));
				return;
			}

			panels.replaceChildren(createLoadingState('Loading trader feedback…'));
			const data = await sendRequest({
				definition: { method: 'GET', path: '/api/alerts/feedback/summary', label: 'Load trader feedback' },
				path: '/api/alerts/feedback/summary',
				query,
				button,
				output,
				isCurrent: () => current === generation,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (current !== generation) return;

			if (!data || !data.feedback) {
				panels.replaceChildren();
				if (data) showError(output, redact(`${output.textContent}\nThe response did not contain a feedback summary.`));
				return;
			}

			const feedback = data.feedback;
			const total = Number(feedback.total) || 0;
			const up = Number(feedback.up) || 0;
			const down = Number(feedback.down) || 0;
			const ratioText = formatRatioValue(total, feedback.ratio);
			const ratioMeta = total > 0 && Number.isFinite(Number(feedback.ratio))
				? `${(Number(feedback.ratio) * 100).toFixed(1)}% positive`
				: '0% positive';

			const grid = element('div', { className: 'metric-grid' });
			grid.append(
				createMetricCard('Total verdicts', formatJobValue(total), 'In selected window'),
				createMetricCard('Up', formatJobValue(up), 'Useful alerts'),
				createMetricCard('Down', formatJobValue(down), 'Unhelpful alerts'),
				createMetricCard('Ratio', ratioText, ratioMeta),
			);

			const notices = [];
			if (query.source) {
				notices.push(element('p', {
					className: 'request-state',
					text: `Filtered to source "${query.source}" — the Source breakdown reflects only this filter, not all available sources.`,
				}));
			}

			if (total === 0) {
				const windowInfo = feedback.window || query;
				panels.replaceChildren(
					...notices,
					grid,
					createEmptyState(`No trader feedback has been recorded in this window: ${windowInfo.from} → ${windowInfo.to}`),
				);
				return;
			}

			const splitContent = charts && typeof charts.donutChart === 'function'
				? charts.donutChart(
					[{ label: 'Up', value: up }, { label: 'Down', value: down }],
					{ label: 'Verdict split (up vs down)' },
				)
				: createResultTable('Verdict split', [
					['Verdict', ([name]) => name],
					['Count', ([, count]) => formatJobValue(count)],
					['Share', ([, count]) => formatShare(count, total)],
				], [['Up', up], ['Down', down]]).scroll;

			const bySource = sortBreakdown(feedback.bySource);
			const bySymbol = sortBreakdown(feedback.bySymbol);
			const byExchange = sortBreakdown(feedback.byExchange);

			panels.replaceChildren(
				...notices,
				grid,
				section('Verdict split', splitContent),
				buildBreakdownSection('By source', 'Feedback by source', 'Source', bySource, total, (key) => displayLabel(key)),
				buildBreakdownSection('By symbol', 'Feedback by symbol', 'Symbol', bySymbol, total),
				buildBreakdownSection('By exchange', 'Feedback by exchange', 'Exchange', byExchange, total),
			);
		};

		const load = async () => {
			try {
				getQuery();
			} catch (error) {
				generation += 1;
				pending = false;
				panels.replaceChildren();
				showError(output, redact(error.message));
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

	root.CabrosAdminFeedback = { createView };
}(window));
