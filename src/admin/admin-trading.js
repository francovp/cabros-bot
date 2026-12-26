'use strict';

/* global module, window, globalThis */

(function exposeTrading(root, factory) {
	const api = factory();

	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	}

	root.CabrosAdminTrading = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	// Realized P&L, ROI, fees, and open position metrics are served by the durable
	// trade ledger endpoints (/api/trading/pnl/summary and /api/trading/positions).
	const TRADING_LEDGER_PATH = '/api/trading/pnl/summary';

	const TRADING_REAL_METRICS = [
		['Realized P&L', 'realizedPnl'],
		['Unrealized P&L', 'unrealizedPnl'],
		['ROI', 'roiPct'],
		['Win rate', 'winRate'],
		['Profit factor', 'profitFactor'],
		['Fees', 'totalFees'],
		['Avg hold', 'avgHoldMs'],
		['Max drawdown', 'maxDrawdown'],
		['Open positions', 'openPositionCount'],
		['Closed trades', 'tradeCount'],
		['Closed cost basis', 'costBasisClosed'],
	];

	const TRADING_REAL_METRIC_HINTS = {
		realizedPnl: 'Closed round-trips only (quote)',
		unrealizedPnl: 'Open positions at mark price (quote)',
		roiPct: 'Realized P&L on closed cost basis',
		winRate: 'Round-trips with positive P&L',
		profitFactor: 'Gross win over gross loss',
		totalFees: 'Exchange commission (quote)',
		avgHoldMs: 'Per closed trade',
		maxDrawdown: 'Peak-to-trough closed equity drop (quote)',
		openPositionCount: 'Open FIFO symbols',
		tradeCount: 'Closed FIFO round-trips',
		costBasisClosed: 'Total quote cost of closed trades',
	};

	const TRADING_WINDOWS = ['1h', '4h', '1D', '1W'];
	const DECIMAL_STRING_PATTERN = /^[+-]?\d+(?:\.\d+)?$/;
	const WINDOW_POOLED_METRICS = ['hitRatePercent', 'averageReturnPercent', 'averageMfePercent', 'averageMaePercent'];

	const defaultAsObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
	const defaultAsFiniteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
	const defaultFormatOrderValue = (value) => (value === undefined || value === null || value === '' ? '—' : String(value));
	const trimFormValue = (value) => (value === undefined || value === null ? '' : String(value).trim());

	const formatTradingPercent = (value, digits = 2, asFiniteNumber = defaultAsFiniteNumber) => {
		const numeric = asFiniteNumber(value);
		if (numeric === null) return '—';
		return `${numeric > 0 ? '+' : ''}${numeric.toFixed(digits)}%`;
	};

	const formatTradingR = (value, asFiniteNumber = defaultAsFiniteNumber) => {
		const numeric = asFiniteNumber(value);
		if (numeric === null) return '—';
		return `${numeric > 0 ? '+' : ''}${numeric.toFixed(2)}R`;
	};

	// The service reports every percentage at two decimals (parseFloat(toFixed(2))), so
	// a bare interpolation would print "59%" for a pooled average and "59.00%" for a
	// per-window one purely because the pooled value happened to be whole.
	const formatTradingHitRate = (value, asFiniteNumber = defaultAsFiniteNumber) => {
		const numeric = asFiniteNumber(value);
		return numeric === null ? '—' : `${numeric.toFixed(2)}%`;
	};

	const parseTradingDecimalNumber = (value) => {
		if (typeof value === 'number') return Number.isFinite(value) ? value : null;
		if (typeof value === 'string') {
			const trimmed = value.trim();
			if (!trimmed || !DECIMAL_STRING_PATTERN.test(trimmed)) return null;
			const parsed = Number(trimmed);
			return Number.isFinite(parsed) ? parsed : null;
		}
		return null;
	};

	// Preserve exact decimal strings for quote-currency fields and ratios to avoid float drift.
	const formatTradingDecimal = (value) => {
		if (value === null || value === undefined || value === '') return '—';
		if (typeof value === 'string') {
			const trimmed = value.trim();
			return DECIMAL_STRING_PATTERN.test(trimmed) ? trimmed : '—';
		}
		if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
		return '—';
	};

	const formatTradingSignedPercent = (value, digits = 2) => {
		const numeric = parseTradingDecimalNumber(value);
		if (numeric === null) return '—';
		const formatted = numeric.toFixed(digits);
		if (Number(formatted) === 0) return `${(0).toFixed(digits)}%`;
		return `${numeric > 0 ? '+' : ''}${formatted}%`;
	};

	const formatTradingRatioPercent = (value, digits = 2) => {
		const numeric = parseTradingDecimalNumber(value);
		if (numeric === null) return '—';
		return `${(numeric * 100).toFixed(digits)}%`;
	};

	const formatTradingDurationMs = (value) => {
		const ms = parseTradingDecimalNumber(value);
		if (ms === null || ms < 0) return '—';
		const totalSeconds = Math.round(ms / 1000);
		if (totalSeconds < 60) return `${totalSeconds}s`;
		const totalMinutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
		const totalHours = Math.floor(totalMinutes / 60);
		const minutes = totalMinutes % 60;
		if (totalHours < 24) return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
		const days = Math.floor(totalHours / 24);
		const hours = totalHours % 24;
		return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	};

	const formatTradingInteger = (value) => {
		const numeric = parseTradingDecimalNumber(value);
		if (numeric === null) return '—';
		return String(Math.trunc(numeric));
	};

	const formatRealTradingMetric = (key, value, formatOrderValue = defaultFormatOrderValue) => {
		switch (key) {
		case 'realizedPnl':
		case 'unrealizedPnl':
		case 'totalFees':
		case 'maxDrawdown':
		case 'costBasisClosed':
		case 'profitFactor':
			return formatTradingDecimal(value);
		case 'roiPct':
			return formatTradingSignedPercent(value, 2);
		case 'winRate':
			return formatTradingRatioPercent(value, 2);
		case 'avgHoldMs':
			return formatTradingDurationMs(value);
		case 'openPositionCount':
		case 'tradeCount':
			return formatTradingInteger(value);
		default:
			return formatOrderValue(value);
		}
	};

	const formatPositionUnrealizedRoi = (position) => {
		const pnl = parseTradingDecimalNumber(position && position.unrealizedPnl);
		const costBasis = parseTradingDecimalNumber(position && position.costBasis);
		if (pnl === null || costBasis === null || costBasis <= 0) return '—';
		return formatTradingSignedPercent((pnl / costBasis) * 100, 2);
	};

	const tradingUtcDay = (value) => {
		if (typeof value !== 'string' || value.trim() === '') return null;
		const parsed = Date.parse(value);
		if (!Number.isFinite(parsed)) return null;
		return new Date(parsed).toISOString().slice(0, 10);
	};

	const collectEvaluatedSignals = (records, windowKey, { asObject = defaultAsObject, asFiniteNumber = defaultAsFiniteNumber } = {}) => {
		const list = Array.isArray(records) ? records : [];
		return list.reduce((acc, record) => {
			const win = asObject(asObject(record && record.outcomes)[windowKey]);
			const value = asFiniteNumber(win.return);
			if (win.status !== 'evaluated' || value === null) return acc;
			const day = tradingUtcDay(record && record.receivedAt);
			acc.push({
				day,
				symbol: record && record.symbol ? String(record.symbol) : 'unknown',
				setupType: record && record.setupType ? String(record.setupType) : 'unlabelled',
				side: record && record.side ? String(record.side) : 'unknown',
				value,
			});
			return acc;
		}, []);
	};

	const summariseSignalsBy = (signals, key) => {
		const buckets = new Map();
		signals.forEach((signal) => {
			const name = signal[key];
			const bucket = buckets.get(name) || { name, count: 0, wins: 0, sum: 0 };
			bucket.count += 1;
			bucket.sum += signal.value;
			if (signal.value > 0) bucket.wins += 1;
			buckets.set(name, bucket);
		});
		return [...buckets.values()]
			.map((bucket) => ({
				...bucket,
				meanReturn: bucket.sum / bucket.count,
				hitRate: bucket.count ? (bucket.wins / bucket.count) * 100 : null,
			}))
			.sort((a, b) => a.meanReturn - b.meanReturn);
	};

	const buildDailyBuckets = (signals) => {
		const byDay = new Map();
		signals.forEach((signal) => {
			const day = signal.day || 'undated';
			const bucket = byDay.get(day) || { day, count: 0, sum: 0 };
			bucket.count += 1;
			bucket.sum += signal.value;
			byDay.set(day, bucket);
		});
		return [...byDay.values()]
			.map((bucket) => ({
				day: bucket.day,
				count: bucket.count,
				sum: bucket.sum,
				meanReturn: bucket.sum / bucket.count,
			}))
			.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
	};

	const firstEvaluatedWindowKey = (records, { asObject = defaultAsObject } = {}) => {
		const list = Array.isArray(records) ? records : [];
		for (const key of TRADING_WINDOWS) {
			if (list.some((record) => asObject(asObject(record && record.outcomes)[key]).status === 'evaluated')) return key;
		}
		return TRADING_WINDOWS[0];
	};

	const poolWindowStats = (blocks, { asFiniteNumber = defaultAsFiniteNumber } = {}) => {
		const pooled = { totalSignals: 0 };
		const sums = {};
		WINDOW_POOLED_METRICS.forEach((metric) => { sums[metric] = 0; });
		blocks.forEach((block) => {
			const total = asFiniteNumber(block.totalSignals);
			if (total === null || total <= 0) return;
			pooled.totalSignals += total;
			WINDOW_POOLED_METRICS.forEach((metric) => {
				const value = asFiniteNumber(block[metric]);
				if (value === null) return;
				sums[metric] += value * total;
			});
		});
		WINDOW_POOLED_METRICS.forEach((metric) => {
			pooled[metric] = pooled.totalSignals > 0 ? sums[metric] / pooled.totalSignals : null;
		});
		return pooled;
	};

	const resolveTradingWindowStats = (summary, windowKey, { asObject = defaultAsObject, asFiniteNumber = defaultAsFiniteNumber } = {}) => {
		const windows = asObject(summary && summary.windows);
		const requested = typeof windowKey === 'string' ? windowKey.trim() : '';
		if (requested) {
			const stats = asObject(windows[requested]);
			return { stats, scope: requested, pooled: false, available: Object.keys(stats).length > 0 };
		}
		const blocks = TRADING_WINDOWS
			.map((key) => asObject(windows[key]))
			.filter((block) => Object.keys(block).length > 0);
		if (!blocks.length) return { stats: {}, scope: '', pooled: false, available: false };
		return { stats: poolWindowStats(blocks, { asFiniteNumber }), scope: 'all windows', pooled: true, available: true };
	};

	const describeTradingWindowScope = (resolved) => {
		if (!resolved || !resolved.available) return '';
		return resolved.pooled ? 'pooled across all windows' : `${resolved.scope} window`;
	};

	const createTradingKpiCard = (label, value, meta, badgeText, tone, deps = {}) => {
		const { element, createMetricCard } = deps;
		const card = createMetricCard(label, value, meta);
		card.className = `${card.className} trading-kpi`;
		card.append(element('span', {
			className: `trading-kpi-badge status-badge ${tone || 'status-disabled'}`,
			text: badgeText,
		}));
		return card;
	};

	const renderPaperKpiStrip = (summary, badgeText, resolved, deps = {}) => {
		const { element, formatOrderValue = defaultFormatOrderValue, asObject = defaultAsObject, asFiniteNumber = defaultAsFiniteNumber } = deps;
		const grid = element('div', { className: 'metric-grid kpi-strip' });
		const received = asFiniteNumber(summary.totalSignalsReceived);
		const evaluated = asFiniteNumber(summary.totalSignalsEvaluated);
		const coverage = received && received > 0 && evaluated !== null
			? Math.round((evaluated / received) * 100)
			: null;
		const stats = asObject(resolved && resolved.stats);
		const scope = describeTradingWindowScope(resolved);
		const hitRate = asFiniteNumber(stats.hitRatePercent);
		const mfe = asFiniteNumber(stats.averageMfePercent);
		const mae = asFiniteNumber(stats.averageMaePercent);

		grid.append(
			createTradingKpiCard('Signals recorded', formatOrderValue(summary.totalSignalsReceived),
				`${formatOrderValue(summary.totalSignalsEligible)} eligible · ${formatOrderValue(summary.totalSignalsPending)} pending`,
				badgeText, 'status-disabled', deps),
			createTradingKpiCard('Coverage', coverage === null ? '—' : `${coverage}%`,
				`${formatOrderValue(summary.totalSignalsEvaluated)} evaluated of ${formatOrderValue(summary.totalSignalsReceived)}`,
				badgeText, 'status-disabled', deps),
			createTradingKpiCard('Hit rate', formatTradingHitRate(hitRate, asFiniteNumber),
				`Evaluated signals closing above entry${scope ? ` · ${scope}` : ''}`,
				badgeText, 'status-disabled', deps),
			createTradingKpiCard('Expectancy', formatTradingR(summary.expectancyR, asFiniteNumber),
				'Average R-multiple per evaluated window',
				badgeText, 'status-disabled', deps),
			createTradingKpiCard('Average return', formatTradingPercent(stats.averageReturnPercent, 2, asFiniteNumber),
				`Paper, per evaluated window${scope ? ` · ${scope}` : ''}`,
				badgeText, 'status-disabled', deps),
			createTradingKpiCard('MFE / MAE',
				mfe === null && mae === null ? '—' : `${mfe === null ? '—' : `${mfe.toFixed(2)}%`} / ${mae === null ? '—' : `${mae.toFixed(2)}%`}`,
				`Excursion reached vs tolerated${scope ? ` · ${scope}` : ''}`,
				badgeText, 'status-disabled', deps),
		);
		return grid;
	};

	const classifyTradingFailure = (status, data) => {
		if (status === 403 || (data && data.code === 'FEATURE_DISABLED')) {
			return {
				tone: 'status-misconfigured',
				heading: 'Not available — trade ledger is disabled',
				body: 'Realized P&L, ROI, fees and open positions require the durable trade ledger. Set ENABLE_TRADE_LEDGER=true and redeploy; this panel fills in automatically.',
			};
		}
		if (status === 503) {
			return {
				tone: 'status-unknown',
				heading: 'Trade ledger temporarily unavailable',
				body: 'The backend answered but could not produce ledger data right now. This is a transient dependency state, not a disabled feature — retry from the refresh button.',
			};
		}
		return { tone: 'status-danger', heading: 'Trade ledger request failed', body: '' };
	};

	const classifyPaperFailure = (status, data) => {
		if (status === 403 || (data && data.code === 'FEATURE_DISABLED')) {
			return { tone: 'status-misconfigured', heading: 'Signal outcome tracking is disabled', body: 'Set ENABLE_SIGNAL_OUTCOME_TRACKING=true and redeploy to record paper outcomes.' };
		}
		if (status === 503) {
			return { tone: 'status-unknown', heading: 'Outcome storage temporarily unavailable', body: 'Signal outcome tracking is enabled but its storage could not be read. This is a dependency state, not a disabled feature — retry from the refresh button.' };
		}
		if (status === 400) {
			return { tone: 'status-danger', heading: 'Console sent an invalid filter', body: 'The backend rejected the window filter this console sent. No environment change is needed — the request itself was malformed.' };
		}
		return { tone: 'status-danger', heading: 'Outcome summary request failed', body: '' };
	};

	const createTradingPanelShell = (className, title, note, deps = {}) => {
		const { element } = deps;
		const panel = element('section', { className: `dashboard-section ${className}` });
		panel.append(element('h3', { text: title }));
		if (note) panel.append(element('p', { className: 'trading-panel-note', text: note }));
		return panel;
	};

	const createUnmatchedSellNotice = (unmatchedSellQty, deps = {}) => {
		const { element, asObject = defaultAsObject } = deps;
		const unmatchedEntries = Object.entries(asObject(unmatchedSellQty))
			.filter(([, qty]) => qty !== null && qty !== undefined && String(qty) !== '' && String(qty) !== '0');
		if (!unmatchedEntries.length) return null;
		const unmatchedSummary = unmatchedEntries.map(([sym, qty]) => `${sym}: ${qty}`).join(', ');
		return element('p', {
			className: 'selftest-notice',
			text: `Unmatched sell quantity detected (${unmatchedSummary}). Some sell fills had no prior buy lots in the scanned history.`,
		});
	};

	const renderRealPnlPanel = (contract, definition, query, button, options = {}, deps = {}) => {
		const { isCurrent, onLoaded } = options;
		const { element, sendRequest, formatOrderValue = defaultFormatOrderValue, formatOrderEnvironment } = deps;
		const panel = createTradingPanelShell('real-pnl-panel', 'Real trading P&L', undefined, deps);
		const metaRow = element('div', { className: 'badge-row' });
		const warningNotice = element('div', { className: 'trading-pending-notice' });
		const host = element('div', { className: 'trading-metric-list' });
		const pendingNotice = element('div', { className: 'trading-pending-notice' });
		const pending = element('div', { className: 'trading-metric-list' });
		const localOutput = element('div', { className: 'response-block', text: '' });
		panel.append(metaRow, warningNotice, host, pendingNotice, pending, localOutput);

		const showPending = (classification) => {
			metaRow.replaceChildren();
			warningNotice.replaceChildren();
			host.replaceChildren();
			const notice = element('p', { className: 'empty-state' });
			notice.append(
				element('span', { className: `status-badge ${classification.tone}`, text: classification.heading }),
				element('span', { text: ` ${classification.body}` }),
			);
			pendingNotice.replaceChildren(
				notice,
				element('p', { className: 'trading-panel-note', text: 'Metrics that will appear here once a ledger exists:' }),
			);
			pending.replaceChildren(...TRADING_REAL_METRICS.map(([label, key]) => {
				const box = element('div', { className: 'trading-metric-pending' });
				box.append(
					element('p', { className: 'metric-label', text: label }),
					element('strong', { className: 'metric-value', text: '—' }),
					element('p', { className: 'metric-meta', text: TRADING_REAL_METRIC_HINTS[key] }),
				);
				return box;
			}));
			localOutput.textContent = '';
		};

		if (!contract || !contract.paths || !contract.paths[TRADING_LEDGER_PATH]) {
			const missingContract = {
				tone: 'status-disabled',
				heading: 'Not available — trade ledger API not deployed',
				body: `The API contract has no ${TRADING_LEDGER_PATH} operation, so there is no measured P&L to show. Nothing is fabricated here: these metrics appear automatically once the ledger ships.`,
			};
			showPending(missingContract);
			if (typeof onLoaded === 'function') onLoaded({ ledger: null, failure: missingContract });
			return Promise.resolve(panel);
		}

		let capturedStatus = 0;
		const checkCurrent = typeof isCurrent === 'function' ? isCurrent : () => true;
		return sendRequest({
			definition,
			path: TRADING_LEDGER_PATH,
			query,
			button,
			output: localOutput,
			isCurrent: checkCurrent,
			captureResponseStatus: (status) => { capturedStatus = status; },
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		}).then((data) => {
			if (!checkCurrent()) return panel;
			const payload = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
			if (payload && capturedStatus < 400) {
				const summaryData = payload.summary && typeof payload.summary === 'object' && !Array.isArray(payload.summary)
					? payload.summary
					: payload;
				const environment = payload.environment || summaryData.environment || '';
				const scanTruncated = payload.scanTruncated === true;
				const feesComplete = !(payload.feesComplete === false || summaryData.feesComplete === false);
				const unmatchedNotice = createUnmatchedSellNotice(payload.unmatchedSellQty || summaryData.unmatchedSellQty, deps);

				metaRow.replaceChildren();
				if (environment && typeof formatOrderEnvironment === 'function') metaRow.append(formatOrderEnvironment(String(environment)));
				if (scanTruncated) {
					metaRow.append(element('span', { className: 'status-badge status-misconfigured', text: 'Partial scan' }));
				}
				if (!feesComplete) {
					metaRow.append(element('span', { className: 'status-badge status-misconfigured', text: 'Incomplete fees' }));
				}
				if (unmatchedNotice) {
					metaRow.append(element('span', { className: 'status-badge status-misconfigured', text: 'Unmatched sells' }));
				}

				warningNotice.replaceChildren();
				if (scanTruncated) {
					warningNotice.append(element('p', {
						className: 'selftest-notice',
						text: 'Partial scan: fill history exceeded the scan limit, so P&L metrics may be incomplete.',
					}));
				}
				if (!feesComplete) {
					warningNotice.append(element('p', {
						className: 'selftest-notice',
						text: 'Incomplete fee data: one or more fills are missing quote-currency fees, so net P&L and total fees are approximate.',
					}));
				}
				if (unmatchedNotice) {
					warningNotice.append(unmatchedNotice);
				}

				host.replaceChildren(...TRADING_REAL_METRICS.map(([label, key]) => createTradingKpiCard(
					label,
					formatRealTradingMetric(key, summaryData[key], formatOrderValue),
					TRADING_REAL_METRIC_HINTS[key],
					'Measured',
					'status-ready',
					deps,
				)));
				pendingNotice.replaceChildren();
				pending.replaceChildren();
				if (typeof onLoaded === 'function') onLoaded({ ledger: summaryData, failure: null });
				return panel;
			}
			const classification = classifyTradingFailure(capturedStatus, payload);
			showPending(classification);
			if (typeof onLoaded === 'function') onLoaded({ ledger: null, failure: classification });
			return panel;
		});
	};

	const renderChartPanel = (className, title, note, chartNode, emptyText, deps = {}) => {
		const { createEmptyState } = deps;
		const panel = createTradingPanelShell(className, title, note, deps);
		if (chartNode) panel.append(chartNode);
		else panel.append(createEmptyState(emptyText));
		return panel;
	};

	const renderAttributionPanel = (className, title, note, rows, dimensionLabel, deps = {}) => {
		const { createEmptyState, createResultTable, asFiniteNumber = defaultAsFiniteNumber } = deps;
		const panel = createTradingPanelShell(className, title, note, deps);
		if (!rows.length) {
			panel.append(createEmptyState('No evaluated signals to attribute yet.'));
			return panel;
		}
		panel.append(createResultTable(title, [
			[dimensionLabel, (row) => row.name],
			['Signals', (row) => String(row.count)],
			['Wins', (row) => String(row.wins)],
			['Hit rate', (row) => (row.hitRate === null ? '—' : `${row.hitRate.toFixed(1)}%`)],
			['Avg return', (row) => formatTradingPercent(row.meanReturn, 2, asFiniteNumber)],
			['Total return', (row) => formatTradingPercent(row.sum, 2, asFiniteNumber)],
		], rows).scroll);
		return panel;
	};

	const describeSignalShape = (signals) => {
		if (!signals.length) return 'No evaluated signals in the selected window.';
		const wins = signals.filter((signal) => signal.value > 0).length;
		const sum = signals.reduce((total, signal) => total + signal.value, 0);
		return `${signals.length} evaluated signals, ${wins} closed above entry, total return ${formatTradingPercent(sum)}.`;
	};

	const createLiveFeed = (deps = {}) => {
		const { element, createEmptyState, createTimestamp, onSseEvent } = deps;
		const panel = createTradingPanelShell('live-feed-panel', 'Live event feed', undefined, deps);
		const feed = element('div', { className: 'live-feed' });
		feed.append(createEmptyState('No events yet — connect a key or sign in to stream.'));
		panel.append(feed);
		const MAX_ROWS = 40;
		const unsubscribe = onSseEvent((type, data) => {
			if (type === 'connected') return;
			if (feed.firstChild && feed.firstChild.className === 'empty-state') feed.replaceChildren();
			const row = element('div', { className: 'live-feed-row' });
			row.append(
				element('span', { className: 'live-feed-type', text: type }),
				element('span', { text: data && data.symbol ? String(data.symbol) : '—' }),
			);
			['status', 'channel', 'name', 'error'].forEach((key) => {
				if (!data || data[key] === undefined || data[key] === null || data[key] === '') return;
				row.append(element('span', { className: 'status-badge status-disabled', text: `${key}: ${String(data[key])}` }));
			});
			row.append(createTimestamp(Date.now()));
			feed.prepend(row);
			while (feed.children.length > MAX_ROWS && feed.lastElementChild) feed.lastElementChild.remove();
		});
		return { panel, unsubscribe };
	};

	const createOrderAuditPanel = (button, deps = {}) => {
		const { element } = deps;
		const panel = createTradingPanelShell('order-audit-panel', 'Recent order audit', undefined, deps);
		const list = element('div', { className: 'table-wrap' });
		const output = element('div', { className: 'response-block', text: 'No request sent.' });
		panel.append(button, list, output);
		return { panel, list, output };
	};

	const renderOrderAudit = (list, data, deps = {}) => {
		const { createEmptyState, createTimestamp, createResultTable, formatOrderValue = defaultFormatOrderValue } = deps;
		const records = Array.isArray(data && data.records) && data.records.length
			? data.records
			: (Array.isArray(data && data.audit) ? data.audit : []);
		list.replaceChildren();
		if (!records.length) {
			list.append(createEmptyState('No order mutations recorded yet.'));
			return;
		}
		const whenCell = (record) => (record && record.timestamp ? createTimestamp(record.timestamp) : '—');
		list.replaceChildren(createResultTable('Recent order audit', [
			['When', whenCell],
			['Symbol', (record) => formatOrderValue(record && record.symbol)],
			['Action', (record) => formatOrderValue(record && record.action)],
			['Status', (record) => formatOrderValue(record && record.status)],
			['Env', (record) => formatOrderValue(record && record.environment)],
		], records.slice(0, 20), 'data-table data-table-scroll').scroll);
	};

	const createQuickControl = (label, definition, body, deps = {}) => {
		const { element, sendRequest } = deps;
		const button = element('button', { className: 'quick-control', text: label });
		button.type = 'button';
		const output = element('p', { className: 'quick-control-output request-state' });
		button.addEventListener('click', () => {
			sendRequest({
				definition,
				path: definition.path,
				body,
				button,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
		});
		return { button, output };
	};

	const createTradingView = (contract, deps = {}) => {
		const {
			element,
			addField,
			sendRequest,
			showError,
			asObject = defaultAsObject,
			asFiniteNumber = defaultAsFiniteNumber,
			createEmptyState,
			createResultTable,
			createTradeTicket,
			formatOrderValue = defaultFormatOrderValue,
			formatOrderEnvironment,
			canPerformMutation,
			registerFilterScope,
			applyFilterParams,
			readConsoleParams,
			toIsoTimestamp,
			onDetach,
			onStatusUpdate,
			getTelemetryRevision,
			charts,
		} = deps;

		const summaryDefinition = { method: 'GET', path: '/api/outcomes/summary', label: 'Load signal performance' };
		const outcomesDefinition = { method: 'GET', path: '/api/outcomes', label: 'Load signal records' };
		const auditDefinition = { method: 'GET', path: '/api/trading/binance/orders/audit', label: 'Load order audit' };
		const ledgerDefinition = { method: 'GET', path: TRADING_LEDGER_PATH, label: 'Load trade ledger' };
		const positionsDefinition = { method: 'GET', path: '/api/trading/positions', label: 'Load open positions' };
		const statusDefinition = { method: 'GET', path: '/api/status', label: 'Load trading environment' };

		const wrap = element('section', { className: 'dashboard trading-view' });
		const hero = element('div', { className: 'dashboard-hero' });
		const heroCopy = element('div');
		heroCopy.append(
			element('p', { className: 'eyebrow', text: 'Trading' }),
			element('h2', { text: 'Are the alerts making money?' }),
			element('p', { text: 'Paper signal performance from recorded outcomes, beside the real order audit. The curve plots cumulative signal return, which is not account equity.' }),
		);
		const heroActions = element('div', { className: 'quick-controls' });
		const environmentBadge = element('p', { className: 'order-environment', text: 'Environment: —' });
		heroActions.append(environmentBadge);
		hero.append(heroCopy, heroActions);
		const environmentOutput = element('div', { className: 'response-block', text: '' });
		wrap.append(hero, environmentOutput);

		const filters = element('form', { className: 'operation-card' });
		filters.append(element('h3', { text: 'Filters' }));
		const windowField = addField(filters, 'Evaluation window', 'window', { tag: 'select' });
		[['', 'All windows'], ...TRADING_WINDOWS.map((key) => [key, key])].forEach(([value, text]) => {
			const option = element('option', { text });
			option.value = value;
			windowField.append(option);
		});
		const limit = addField(filters, 'Record limit', 'limit', { type: 'number', min: 1, max: 100, value: 100 });
		const environmentField = addField(filters, 'Environment', 'environment', { tag: 'select' });
		[
			['', 'Active (default)'],
			['testnet', 'testnet'],
			['demo', 'demo'],
			['live', 'live'],
		].forEach(([value, text]) => {
			const option = element('option', { text });
			option.value = value;
			environmentField.append(option);
		});
		const fromField = addField(filters, 'From', 'from', { type: 'datetime-local' });
		const toField = addField(filters, 'To', 'to', { type: 'datetime-local' });
		let environmentUserSelected = false;
		const markEnvironmentSelected = () => { environmentUserSelected = true; };
		environmentField.addEventListener('change', markEnvironmentSelected);
		environmentField.addEventListener('input', markEnvironmentSelected);
		registerFilterScope('trading', {
			window: windowField,
			limit,
			environment: environmentField,
			from: fromField,
			to: toField,
		}, () => {
			if (environmentField.value) environmentUserSelected = true;
		});
		const refresh = element('button', { text: 'Refresh trading data' });
		refresh.type = 'submit';
		const filterNote = element('p', { className: 'trading-panel-note', text: '' });
		filters.append(refresh, filterNote);

		const layout = element('div', { className: 'trading-layout' });
		const main = element('div', { className: 'trading-main' });
		const rail = element('aside', {
			className: 'ops-rail',
			attributes: { 'aria-label': 'Operations rail' },
		});
		layout.append(main, rail);
		wrap.append(filters, layout);

		const paperPanel = createTradingPanelShell('paper-panel', 'Paper signal performance',
			'Server-computed aggregates from recorded outcomes. These are paper results on evaluated signals, not realised account profit.', deps);
		const paperHost = element('div');
		const paperOutput = element('div', { className: 'response-block', text: '' });
		paperPanel.append(paperHost, paperOutput);

		const realPanelHost = element('div');
		const realOutput = element('div', { className: 'response-block', text: '' });
		const measuredDashboardHost = element('div', { className: 'measured-pnl-host' });
		const positionsPanel = createTradingPanelShell('positions-panel', 'Open positions',
			'Durable positions from recorded fills.', deps);
		const positionsHost = element('div', { className: 'positions-host' });
		const positionsTicketHost = element('div', { className: 'positions-ticket-host' });
		const positionsOutput = element('div', { className: 'response-block', text: '' });
		positionsPanel.append(positionsHost, positionsTicketHost, positionsOutput);
		const analyticsOutput = element('div', { className: 'response-block', text: '' });
		main.append(paperPanel, realPanelHost, measuredDashboardHost, positionsPanel, realOutput);

		const curveHost = element('div');
		const barsHost = element('div');
		const symbolHost = element('div');
		const setupHost = element('div');
		const compareHost = element('div');
		main.append(curveHost, barsHost, symbolHost, setupHost, compareHost, analyticsOutput);

		const { panel: feedPanel, unsubscribe: unsubscribeFeed } = createLiveFeed(deps);
		const auditButton = element('button', { className: 'quick-control', text: auditDefinition.label });
		auditButton.type = 'submit';
		const audit = createOrderAuditPanel(auditButton, deps);
		const quickPanel = createTradingPanelShell('quick-controls-panel', 'Quick controls', undefined, deps);
		const quickControls = element('div', { className: 'quick-controls' });
		const quickOutput = element('p', { className: 'quick-control-output request-state' });
		quickPanel.append(quickControls, quickOutput);
		rail.append(feedPanel, audit.panel, quickPanel);

		const mutationControls = [
			createQuickControl('Pause news monitor', { method: 'POST', path: '/api/news-monitor/pause', label: 'Pause news monitor', confirm: 'Pause the news monitor? Scheduled sweeps stop until you resume them.' }, {}, deps),
			createQuickControl('Resume news monitor', { method: 'POST', path: '/api/news-monitor/resume', label: 'Resume news monitor', confirm: 'Resume the news monitor?' }, {}, deps),
			createQuickControl('Run self-test', { method: 'POST', path: '/api/selftest/run', label: 'Run self-test' }, {}, deps),
			createQuickControl('Send test alert', { method: 'POST', path: '/api/admin/test-alert', label: 'Send test alert', confirm: 'Send a test alert to every enabled channel?' }, {}, deps),
		];
		if (canPerformMutation()) {
			mutationControls.forEach((control) => quickControls.append(control.button));
			mutationControls.forEach((control) => quickPanel.append(control.output));
		} else {
			quickPanel.append(createEmptyState('Mutation controls are hidden for the admin.viewer role.'));
		}

		let generation = 0;
		let activeEnvironment = '';
		let latestPositionsData = null;
		let latestPaperState = { summary: null, failure: null, resolved: null };
		let latestLedgerState = { ledger: null, failure: null };

		const renderCompare = (summary, ledger, failure, resolved, ledgerFailure) => {
			compareHost.replaceChildren();
			const panel = createTradingPanelShell('paper-vs-real-panel', 'Paper vs real win rate',
				'Paper results come from evaluated signals; real results require a measured ledger. They are not interchangeable.', deps);
			const grid = element('div', { className: 'paper-vs-real' });

			const paperColumn = element('div', { className: 'paper-vs-real-column' });
			paperColumn.append(element('h4', { text: 'Paper (evaluated signals)' }));
			const paperStats = asObject(resolved && resolved.stats);
			const paperHitRate = summary ? asFiniteNumber(paperStats.hitRatePercent) : null;
			const paperScope = describeTradingWindowScope(resolved);
			paperColumn.append(
				createTradingKpiCard('Hit rate', formatTradingHitRate(paperHitRate, asFiniteNumber),
					summary
						? `From GET /api/outcomes/summary${paperScope ? ` · ${paperScope}` : ''}`
						: (failure ? failure.heading : 'No paper summary available'),
					'Paper · signals', 'status-disabled', deps),
			);

			const realColumn = element('div', { className: 'paper-vs-real-column' });
			realColumn.append(element('h4', { text: 'Real (trade ledger)' }));
			const realWinRate = ledger ? parseTradingDecimalNumber(ledger.winRate) : null;
			if (ledger && realWinRate !== null) {
				const closedTrades = parseTradingDecimalNumber(ledger.tradeCount);
				const meta = closedTrades !== null
					? `From GET /api/trading/pnl/summary · ${Math.trunc(closedTrades)} closed trades`
					: 'From GET /api/trading/pnl/summary';
				realColumn.append(createTradingKpiCard('Hit rate', formatTradingRatioPercent(realWinRate), meta, 'Measured', 'status-ready', deps));
			} else if (ledger) {
				realColumn.append(createTradingKpiCard('Hit rate', '—', 'From GET /api/trading/pnl/summary · no closed trades yet', 'Not measured', 'status-disabled', deps));
			} else {
				const reason = ledgerFailure ? ledgerFailure.heading : 'No trade ledger measurement available';
				realColumn.append(createTradingKpiCard('Hit rate', '—', reason, 'Not measured', 'status-disabled', deps));
			}

			grid.append(paperColumn, realColumn);
			panel.append(grid);
			compareHost.append(panel);
		};

		const renderPositions = (data) => {
			const payload = Array.isArray(data) ? { positions: data } : asObject(data);
			const positions = Array.isArray(payload.positions) ? payload.positions : [];
			const payloadEnv = payload.environment ? String(payload.environment) : '';
			const canClosePosition = Boolean(activeEnvironment && payloadEnv && payloadEnv === activeEnvironment);
			positionsHost.replaceChildren();
			positionsTicketHost.replaceChildren();

			const metaRow = element('div', { className: 'badge-row' });
			if (payloadEnv && typeof formatOrderEnvironment === 'function') metaRow.append(formatOrderEnvironment(payloadEnv));
			if (payload.scanTruncated === true) {
				metaRow.append(element('span', { className: 'status-badge status-misconfigured', text: 'Partial scan' }));
			}
			if (metaRow.children.length) positionsHost.append(metaRow);

			if (payload.scanTruncated === true) {
				positionsHost.append(element('p', {
					className: 'selftest-notice',
					text: 'Partial scan: fill scan limit reached, so open positions may be incomplete.',
				}));
			}

			const unmatchedNotice = createUnmatchedSellNotice(payload.unmatchedSellQty, deps);
			if (unmatchedNotice) positionsHost.append(unmatchedNotice);

			const openList = positions.filter((p) => p && Number(p.qty ?? p.quantity) > 0);
			if (!openList.length) {
				positionsHost.append(createEmptyState('No open positions recorded.'));
				return;
			}
			const table = createResultTable('Open positions', [
				['Symbol', (p) => formatOrderValue(p && p.symbol)],
				['Qty', (p) => formatOrderValue(p && (p.qty ?? p.quantity))],
				['Lots', (p) => formatTradingInteger(p && p.lotCount)],
				['Avg entry', (p) => formatTradingDecimal(p && (p.avgEntryPrice ?? p.entryPrice))],
				['Cost basis', (p) => formatTradingDecimal(p && p.costBasis)],
				['Mark price', (p) => formatTradingDecimal(p && (p.markPrice ?? p.currentPrice))],
				['Unrealized P&L', (p) => formatTradingDecimal(p && p.unrealizedPnl)],
				['ROI', (p) => formatPositionUnrealizedRoi(p)],
				['Fees', (p) => (p && p.feesComplete === false
					? element('span', { className: 'status-badge status-misconfigured', text: 'Incomplete fees' })
					: 'Complete')],
				['Action', (p) => {
					const closeBtn = element('button', { text: 'Close', className: 'position-close-btn' });
					closeBtn.type = 'button';
					if (!canClosePosition) {
						closeBtn.disabled = true;
						closeBtn.title = activeEnvironment
							? `Close orders only execute on the active environment (${activeEnvironment}).`
							: 'Close orders require the active trading environment from /api/status.';
					}
					closeBtn.addEventListener('click', async () => {
						if (!canClosePosition) return;
						const clickGeneration = generation;
						closeBtn.disabled = true;
						const resolvedQty = p.qty ?? p.quantity;
						let sellQty = String(resolvedQty);
						try {
							const balanceData = await sendRequest({
								definition: { method: 'GET', path: '/api/trading/binance/account/balances', label: 'Query balance' },
								path: '/api/trading/binance/account/balances',
								query: { symbol: p.symbol, refresh: 'true' },
								button: closeBtn,
								output: positionsOutput,
								isCurrent: () => clickGeneration === generation,
								formatResponse: () => '',
							});
							if (clickGeneration !== generation) return;
							if (balanceData && Array.isArray(balanceData.balances)) {
								const baseAsset = p.symbol.replace(/USDT$|BUSD$|USDC$/, '');
								const match = balanceData.balances.find((b) => b.asset === baseAsset);
								if (match && match.free && Number(match.free) < Number(sellQty)) {
									sellQty = String(match.free);
								}
							}
						} catch (err) {
							if (clickGeneration !== generation) return;
							console.warn('Could not query balance for position close:', err);
						}
						if (clickGeneration !== generation) return;
						closeBtn.disabled = false;
						const ticket = createTradeTicket({
							position: { ...p, quantity: sellQty },
							environment: activeEnvironment || payloadEnv || 'testnet',
							defaultOrigin: 'manual',
							onOrderSubmitted: () => loadAll(),
						});
						positionsTicketHost.replaceChildren(ticket);
					});
					return closeBtn;
				}],
			], openList, 'data-table data-table-scroll');
			positionsHost.append(table.scroll);
		};

		const applyEnvironment = (status) => {
			const binance = asObject(asObject(asObject(status && status.dependencies).binanceTrading));
			const environment = binance.environment ? String(binance.environment) : '';
			activeEnvironment = environment;
			environmentBadge.replaceChildren(environment
				? formatOrderEnvironment(environment)
				: element('span', { className: 'status-badge status-disabled', text: 'Environment: unknown' }));
			if (!environmentUserSelected && !environmentField.value && ['testnet', 'demo', 'live'].includes(environment)) {
				environmentField.value = environment;
			}
			if (!binance.maxNotionalConfigured) {
				filterNote.textContent = 'BINANCE_TRADING_MAX_NOTIONAL is not configured; the console never receives its numeric value.';
			}
			if (latestPositionsData) {
				renderPositions(latestPositionsData);
			}
		};

		const loadEnvironment = (current) => {
			const statusRevision = typeof getTelemetryRevision === 'function' ? getTelemetryRevision() : undefined;
			return sendRequest({
				definition: statusDefinition,
				path: statusDefinition.path,
				button: refresh,
				output: environmentOutput,
				isCurrent: () => current === generation,
				formatResponse: () => '',
			}).then((status) => {
				if (current === generation) {
					applyEnvironment(status);
					if (typeof onStatusUpdate === 'function' && status) {
						if (typeof statusRevision === 'number') {
							onStatusUpdate(status, { expectedRevision: statusRevision });
						} else {
							onStatusUpdate(status);
						}
					}
				}
			});
		};

		const renderPaper = (data, response, current) => {
			if (current !== generation) return;
			if (response && response.ok === false) {
				const classification = classifyPaperFailure(response.status, data);
				const notice = element('p', { className: 'empty-state' });
				notice.append(
					element('span', { className: `status-badge ${classification.tone}`, text: classification.heading }),
					element('span', { text: ` ${classification.body}` }),
				);
				paperHost.replaceChildren(notice);
				latestPaperState = { summary: null, failure: classification, resolved: null };
				renderCompare(latestPaperState.summary, latestLedgerState.ledger, latestPaperState.failure, latestPaperState.resolved, latestLedgerState.failure);
				return;
			}
			const summary = asObject(data && data.summary);
			if (!data || !data.summary) {
				paperHost.replaceChildren(createEmptyState('No outcome summary block in the response.'));
				latestPaperState = { summary: null, failure: null, resolved: null };
				renderCompare(latestPaperState.summary, latestLedgerState.ledger, latestPaperState.failure, latestPaperState.resolved, latestLedgerState.failure);
				return;
			}
			const resolved = resolveTradingWindowStats(summary, windowField.value, { asObject, asFiniteNumber });
			paperHost.replaceChildren(renderPaperKpiStrip(summary, 'Paper · signals', resolved, deps));
			latestPaperState = { summary, failure: null, resolved };
			renderCompare(latestPaperState.summary, latestLedgerState.ledger, latestPaperState.failure, latestPaperState.resolved, latestLedgerState.failure);
		};

		const loadPaper = (current) => sendRequest({
			definition: summaryDefinition,
			path: summaryDefinition.path,
			query: Object.fromEntries(Object.entries({ window: windowField.value }).filter(([, value]) => value !== '')),
			button: refresh,
			output: paperOutput,
			isCurrent: () => current === generation,
			captureResponseData: (data, response) => renderPaper(data, response, current),
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		});

		const renderSignalAnalytics = (records, windowKey) => {
			const signals = collectEvaluatedSignals(records, windowKey, { asObject, asFiniteNumber });
			const emptyText = 'No evaluated signals for this window yet, so the curve and breakdown are empty.';
			const scope = windowKey ? `${windowKey} window` : 'first available window per signal';
			const chartKit = charts || (typeof window !== 'undefined' && window.CabrosAdminCharts);

			if (!signals.length) {
				curveHost.replaceChildren(renderChartPanel('equity-panel', 'Cumulative signal return', 'Not account equity.', null, emptyText, deps));
				barsHost.replaceChildren(renderChartPanel('daily-panel', 'Average daily signal return', 'Mean return per signal day.', null, emptyText, deps));
				symbolHost.replaceChildren(renderAttributionPanel('attribution-symbols', 'P&L by symbol', 'Ranked worst to best.', [], 'Symbol', deps));
				setupHost.replaceChildren(renderAttributionPanel('attribution-setups', 'P&L by setup type', 'Ranked worst to best.', [], 'Setup type', deps));
				return;
			}

			const daily = buildDailyBuckets(signals);
			let running = 0;
			let runningCount = 0;
			const cumulative = daily.map((bucket) => {
				runningCount += bucket.count;
				running += bucket.sum;
				return { label: bucket.day, value: running / runningCount };
			});

			curveHost.replaceChildren(renderChartPanel(
				'equity-panel',
				'Cumulative signal return',
				`Cumulative average return per signal across ${scope}. This is paper signal return, not account equity. ${describeSignalShape(signals)}`,
				chartKit.lineChart(
					[{ label: 'Cumulative average signal return (%)', points: cumulative }],
					{ label: 'Cumulative average signal return', xKey: 'label', yKey: 'value', formatY: (value) => `${Number(value).toFixed(2)}%` },
				),
				emptyText,
				deps,
			));

			barsHost.replaceChildren(renderChartPanel(
				'daily-panel',
				'Average daily signal return',
				`Mean return per signal day across ${scope}. ${describeSignalShape(signals)}`,
				chartKit.barChart(
					daily.map((bucket) => ({ label: bucket.day, value: bucket.meanReturn })),
					{ label: 'Average daily signal return', valueKey: 'value', formatValue: (value) => `${Number(value).toFixed(2)}%` },
				),
				emptyText,
				deps,
			));

			symbolHost.replaceChildren(renderAttributionPanel(
				'attribution-symbols', 'P&L by symbol',
				`Derived from ${signals.length} evaluated signals in the ${scope}.`, summariseSignalsBy(signals, 'symbol'), 'Symbol', deps,
			));
			setupHost.replaceChildren(renderAttributionPanel(
				'attribution-setups', 'P&L by setup type',
				`Derived from ${signals.length} evaluated signals in the ${scope}.`, summariseSignalsBy(signals, 'setupType'), 'Setup type', deps,
			));
		};

		const loadSignals = (current) => sendRequest({
			definition: outcomesDefinition,
			path: outcomesDefinition.path,
			query: { limit: String(Number(trimFormValue(limit.value)) || 100) },
			button: refresh,
			output: analyticsOutput,
			isCurrent: () => current === generation,
			captureResponseData: (data) => {
				const records = Array.isArray(data && data.outcomes) ? data.outcomes : [];
				const windowKey = windowField.value || firstEvaluatedWindowKey(records, { asObject });
				renderSignalAnalytics(records, windowKey);
			},
			formatResponse: ({ summary, status, elapsed, data }) => `${summary}\nHTTP ${status} · ${elapsed} ms · `
				+ `${data && Array.isArray(data.outcomes) ? `${data.outcomes.length} signal records` : 'no records returned'}`,
		});

		const loadAudit = (current) => sendRequest({
			definition: auditDefinition,
			path: auditDefinition.path,
			query: { limit: '20' },
			button: auditButton,
			output: audit.output,
			isCurrent: () => current === generation,
			captureResponseData: (data) => {
				audit.list.replaceChildren();
				renderOrderAudit(audit.list, data, deps);
			},
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		});

		const loadPositions = (current, query = {}) => {
			if (!contract || !contract.paths || !contract.paths['/api/trading/positions']) {
				positionsHost.replaceChildren(createEmptyState('Positions API not available in contract.'));
				return Promise.resolve();
			}
			return sendRequest({
				definition: positionsDefinition,
				path: positionsDefinition.path,
				query,
				button: refresh,
				output: positionsOutput,
				isCurrent: () => current === generation,
				captureResponseData: (data, response) => {
					if (current !== generation) return;
					if (response && response.ok === false) {
						latestPositionsData = null;
						const classification = classifyTradingFailure(response.status, data);
						const notice = element('p', { className: 'empty-state' });
						notice.append(
							element('span', { className: `status-badge ${classification.tone}`, text: classification.heading }),
							element('span', { text: ` ${classification.body}` }),
						);
						positionsHost.replaceChildren(notice);
						positionsTicketHost.replaceChildren();
						return;
					}
					latestPositionsData = data;
					renderPositions(data);
				},
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
		};

		const loadAll = () => {
			let fromIso;
			let toIso;
			try {
				fromIso = toIsoTimestamp(trimFormValue(fromField.value), 'From');
				toIso = toIsoTimestamp(trimFormValue(toField.value), 'To');
				if (fromIso && toIso && Date.parse(fromIso) > Date.parse(toIso)) {
					throw new Error('From date must be earlier than or equal to To date.');
				}
			} catch (error) {
				showError(realOutput, error.message);
				filterNote.textContent = error.message;
				return Promise.resolve();
			}
			realOutput.className = 'response-block';
			realOutput.textContent = '';
			filterNote.textContent = '';
			const selectedEnv = trimFormValue(environmentField.value);
			const positionsQuery = selectedEnv ? { environment: selectedEnv } : {};
			const ledgerQuery = Object.fromEntries(
				Object.entries({ environment: selectedEnv, from: fromIso, to: toIso })
					.filter(([, value]) => value !== undefined && value !== ''),
			);

			const current = ++generation;
			latestPositionsData = null;
			latestPaperState = { summary: null, failure: null, resolved: null };
			latestLedgerState = { ledger: null, failure: null };
			refresh.disabled = true;
			return Promise.all([
				loadEnvironment(current),
				loadPaper(current),
				loadSignals(current),
				loadAudit(current),
				loadPositions(current, positionsQuery),
				renderRealPnlPanel(contract, ledgerDefinition, ledgerQuery, refresh, {
					isCurrent: () => current === generation,
					onLoaded: ({ ledger, failure }) => {
						if (current !== generation) return;
						latestLedgerState = { ledger, failure };
						renderCompare(
							latestPaperState.summary,
							latestLedgerState.ledger,
							latestPaperState.failure,
							latestPaperState.resolved,
							latestLedgerState.failure,
						);
					},
				}, deps).then((panel) => {
					if (current === generation) realPanelHost.replaceChildren(panel);
				}),
			]).then(() => {
				if (current === generation) refresh.disabled = false;
			}).catch((error) => {
				if (current === generation) {
					refresh.disabled = false;
					showError(environmentOutput, `Trading dashboard could not refresh: ${error.message}`);
				}
			});
		};

		filters.addEventListener('submit', (event) => {
			event.preventDefault();
			loadAll();
		});
		[windowField, limit, environmentField, fromField, toField].forEach((field) => {
			const markChanged = () => { filterNote.textContent = 'Filters changed — refresh trading data to apply.'; };
			field.addEventListener('input', markChanged);
			field.addEventListener('change', markChanged);
		});

		auditButton.addEventListener('click', () => loadAudit(generation));

		const detachCallbacks = [];
		const pnlAdapter = deps.pnlAdapter || (typeof window !== 'undefined' ? window.CabrosPnlAdapter : null);
		const pnlView = deps.pnlView || (typeof window !== 'undefined' ? window.CabrosPnlView : null);
		const doc = deps.document || (typeof window !== 'undefined' && window.document ? window.document : null);
		const hasLedgerContract = Boolean(contract && contract.paths && contract.paths[TRADING_LEDGER_PATH]);
		if (hasLedgerContract && pnlAdapter && pnlView && doc
			&& typeof pnlAdapter.createDashboardData === 'function'
			&& typeof pnlView.createMeasuredDashboard === 'function') {
			const chartKit = charts || (typeof window !== 'undefined' ? window.CabrosAdminCharts : undefined);
			const locale = deps.locale
				|| (typeof window !== 'undefined' && window.i18n && typeof window.i18n.getLocale === 'function' ? window.i18n.getLocale() : 'en');
			const measuredOutput = element('div', { className: 'response-block', text: '' });
			let measuredActive = true;
			detachCallbacks.push(() => { measuredActive = false; });
			const getJson = (url) => {
				const parsed = new URL(url, 'http://localhost');
				const query = Object.fromEntries(parsed.searchParams.entries());
				return sendRequest({
					definition: { method: 'GET', path: parsed.pathname, label: 'Load measured trading data' },
					path: parsed.pathname,
					query,
					output: measuredOutput,
					isCurrent: () => measuredActive,
					formatResponse: () => '',
				});
			};
			const subscribeEvents = typeof deps.onSseEvent === 'function'
				? (events, callback) => deps.onSseEvent((type, data) => {
					if (Array.isArray(events) && events.includes(type)) callback(data);
				})
				: undefined;
			const dashboard = pnlView.createMeasuredDashboard({
				document: doc,
				charts: chartKit,
				createData: pnlAdapter.createDashboardData,
				get: getJson,
				subscribe: subscribeEvents,
				onDetach: (fn) => { if (typeof fn === 'function') detachCallbacks.push(fn); },
				locale,
				csv: pnlAdapter.tradesCsv,
				compareDecimal: pnlAdapter.compareDecimal,
			});
			measuredDashboardHost.append(dashboard);
		}

		if (typeof onDetach === 'function') {
			onDetach(() => {
				generation += 1;
				unsubscribeFeed();
				detachCallbacks.forEach((fn) => fn());
			});
		}

		applyFilterParams(readConsoleParams());
		loadAll();
		return wrap;
	};

	return {
		TRADING_LEDGER_PATH,
		TRADING_REAL_METRICS,
		TRADING_REAL_METRIC_HINTS,
		TRADING_WINDOWS,
		WINDOW_POOLED_METRICS,
		formatTradingPercent,
		formatTradingR,
		formatTradingHitRate,
		parseTradingDecimalNumber,
		formatTradingDecimal,
		formatTradingSignedPercent,
		formatTradingRatioPercent,
		formatTradingDurationMs,
		formatTradingInteger,
		formatRealTradingMetric,
		formatPositionUnrealizedRoi,
		tradingUtcDay,
		collectEvaluatedSignals,
		summariseSignalsBy,
		buildDailyBuckets,
		firstEvaluatedWindowKey,
		poolWindowStats,
		resolveTradingWindowStats,
		describeTradingWindowScope,
		createTradingKpiCard,
		renderPaperKpiStrip,
		classifyTradingFailure,
		classifyPaperFailure,
		createTradingPanelShell,
		createUnmatchedSellNotice,
		renderRealPnlPanel,
		renderChartPanel,
		renderAttributionPanel,
		describeSignalShape,
		createLiveFeed,
		createOrderAuditPanel,
		renderOrderAudit,
		createQuickControl,
		createTradingView,
		createView: (deps) => createTradingView(deps && deps.contract, deps),
	};
}));
