'use strict';

/* global document, window */

// CSP-safe SVG chart primitives for the operator console.
// Every visual is built with createElementNS + setAttribute and DOM text nodes, so the
// console keeps working under the strict helmet CSP in app.js (no inline script, no eval,
// no external asset). Colours live in CSS custom properties only — this module never
// emits a hex literal.
(function exposeCharts(root, factory) {
	const api = factory();

	if (typeof module === 'object' && module.exports) {
		module.exports = api;
		return;
	}

	root.CabrosAdminCharts = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const SVG_NS = 'http://www.w3.org/2000/svg';
	// Series colours cycle through six slots so adjacent series never share a hue.
	const SERIES_SLOTS = 6;
	const SPARKLINE_VIEWBOX = { width: 120, height: 32 };
	const LINE_VIEWBOX = { width: 720, height: 280 };
	const BAR_VIEWBOX = { width: 720 };
	const BAR_ROW_HEIGHT = 34;
	const DONUT_VIEWBOX = { width: 320, height: 220 };
	const DEFAULT_EMPTY_TEXT = 'No data available to chart.';
	const DEFAULT_TOOLTIP_HINT = 'Hover or focus chart and use arrow keys to inspect.';
	const MISSING = '—';
	const AXIS_FONT_SIZE = 11;
	const CATEGORY_FONT_SIZE = 12;
	// Average sans-serif advance as a fraction of the font size. SVG text has no measurable
	// width before layout, so the gutters below are derived from this estimate: reserving too
	// much only narrows the plot, reserving too little paints a label outside the figure.
	const GLYPH_ADVANCE = 0.6;
	const MAX_CATEGORY_CHARS = 26;
	// The hand-tuned gutters, kept as floors so charts with short labels render exactly as
	// before; a long label or a verbose formatter only ever grows them.
	const LINE_PAD = { top: 16, right: 18, bottom: 34, left: 56 };
	const BAR_PAD = { top: 12, right: 72, bottom: 26, left: 150 };
	const INTERACTIVE_STATE = new WeakMap();

	const applyAttributes = (node, attributes = {}) => {
		Object.entries(attributes).forEach(([name, value]) => {
			if (value !== undefined && value !== null && value !== '') node.setAttribute(name, String(value));
		});
		return node;
	};

	const htmlElement = (tag, className, text) => {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined && text !== null) node.textContent = String(text);
		return node;
	};

	const svgElement = (tag, attributes = {}) => applyAttributes(
		document.createElementNS(SVG_NS, tag),
		attributes,
	);

	const svgText = (content, attributes = {}, className = 'chart-axis-text') => {
		const node = svgElement('text', { class: className, ...attributes });
		node.textContent = String(content);
		return node;
	};

	const hasClass = (node, className) => {
		if (!node || !className) return false;
		if (node.classList && typeof node.classList.contains === 'function') {
			return node.classList.contains(className);
		}
		const raw = typeof node.getAttribute === 'function' ? node.getAttribute('class') : '';
		return String(raw || '').split(/\s+/).filter(Boolean).includes(className);
	};

	const addClass = (node, className) => {
		if (!node || !className) return;
		if (node.classList && typeof node.classList.add === 'function') {
			node.classList.add(className);
			return;
		}
		const raw = typeof node.getAttribute === 'function' ? node.getAttribute('class') : '';
		const classes = String(raw || '').split(/\s+/).filter(Boolean);
		if (!classes.includes(className)) {
			classes.push(className);
			if (typeof node.setAttribute === 'function') node.setAttribute('class', classes.join(' '));
		}
	};

	const removeClass = (node, className) => {
		if (!node || !className) return;
		if (node.classList && typeof node.classList.remove === 'function') {
			node.classList.remove(className);
			return;
		}
		const raw = typeof node.getAttribute === 'function' ? node.getAttribute('class') : '';
		const classes = String(raw || '').split(/\s+/).filter((name) => name && name !== className);
		if (typeof node.setAttribute === 'function') {
			if (classes.length) node.setAttribute('class', classes.join(' '));
			else if (typeof node.removeAttribute === 'function') node.removeAttribute('class');
			else node.setAttribute('class', '');
		}
	};

	const firstChildElement = (node) => {
		if (!node) return null;
		if (node.firstElementChild) return node.firstElementChild;
		return node.children && node.children.length ? node.children[0] : null;
	};

	const findByClass = (root, className) => {
		if (!root) return null;
		const queue = [root];
		while (queue.length) {
			const node = queue.shift();
			if (hasClass(node, className)) return node;
			if (node.children && node.children.length) {
				for (let i = 0; i < node.children.length; i += 1) {
					queue.push(node.children[i]);
				}
			}
		}
		return null;
	};

	const hideElement = (node) => {
		if (node && typeof node.setAttribute === 'function') node.setAttribute('hidden', 'hidden');
	};

	const showElement = (node) => {
		if (node && typeof node.removeAttribute === 'function') node.removeAttribute('hidden');
	};

	const listen = (node, type, handler) => {
		if (!node || typeof node.addEventListener !== 'function') return () => {};
		node.addEventListener(type, handler);
		return () => {
			if (typeof node.removeEventListener === 'function') node.removeEventListener(type, handler);
		};
	};

	const clearChildren = (node) => {
		if (!node) return;
		if (typeof node.replaceChildren === 'function') {
			node.replaceChildren();
			return;
		}
		node.textContent = '';
	};

	const setChildren = (node, ...children) => {
		if (!node) return;
		if (typeof node.replaceChildren === 'function') {
			node.replaceChildren(...children);
			return;
		}
		node.textContent = '';
		node.append(...children);
	};

	// Non-numeric API values collapse to null so a gap is drawn instead of NaN geometry.
	const toFinite = (value) => {
		if (typeof value === 'number') return Number.isFinite(value) ? value : null;
		if (typeof value === 'string' && value.trim() !== '') {
			const parsed = Number(value);
			return Number.isFinite(parsed) ? parsed : null;
		}
		return null;
	};

	const formatNumber = (value) => {
		const numeric = toFinite(value);
		if (numeric === null) return MISSING;
		return Number.isInteger(numeric) ? String(numeric) : String(Number(numeric.toFixed(2)));
	};

	const formatter = (fn) => (typeof fn === 'function' ? fn : formatNumber);

	const displayText = (value) => {
		if (value === null || value === undefined || value === '') return MISSING;
		if (typeof value === 'object') return JSON.stringify(value);
		return String(value);
	};

	// "category" and "slice" do not pluralise by appending "s".
	const PLURALS = { category: 'categories', point: 'points', slice: 'slices', bucket: 'buckets' };

	const plural = (count, singular) => `${count} ${count === 1 ? singular : PLURALS[singular] || `${singular}s`}`;

	const seriesClass = (index) => `chart-series-${(Math.max(0, Math.trunc(index) || 0) % SERIES_SLOTS) + 1}`;

	const round = (value) => Math.round(value * 100) / 100;

	const emptyState = (message) => htmlElement('p', 'empty-state', message || DEFAULT_EMPTY_TEXT);

	// Midpoint fallback keeps a zero-range domain off the division path entirely.
	const scale = (value, min, max, rangeMin, rangeMax) => (max === min
		? (rangeMin + rangeMax) / 2
		: rangeMin + ((value - min) / (max - min)) * (rangeMax - rangeMin));

	// Single pass rather than Math.min(...values): spreading a long series into the call
	// stack overflows, and this runs on operator data of unbounded size.
	const extent = (values) => {
		let min = Number.POSITIVE_INFINITY;
		let max = Number.NEGATIVE_INFINITY;
		values.forEach((value) => {
			if (value === null || !Number.isFinite(value)) return;
			if (value < min) min = value;
			if (value > max) max = value;
		});
		return min > max ? { min: 0, max: 0 } : { min, max };
	};

	const niceTicks = (min, max, count = 4) => {
		if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) return [min];
		const step = Math.max((max - min) / Math.max(1, count), Number.EPSILON);
		const ticks = [];
		for (let tick = Math.ceil(min / step) * step; tick <= max + step / 2 && ticks.length < 12; tick += step) {
			ticks.push(Number(tick.toPrecision(12)));
		}
		return ticks.length ? ticks : [min, max];
	};

	const describeExtremes = (points, format) => {
		const present = points.filter((point) => point.value !== null);
		if (!present.length) return 'no plottable values';
		const high = present.reduce((best, point) => (point.value > best.value ? point : best));
		const low = present.reduce((best, point) => (point.value < best.value ? point : best));
		const highLabel = `${format(high.value)}${high.at === undefined || high.at === null ? '' : ` at ${displayText(high.at)}`}`;
		const lowLabel = `${format(low.value)}${low.at === undefined || low.at === null ? '' : ` at ${displayText(low.at)}`}`;
		return `high ${highLabel}, low ${lowLabel}`;
	};

	const dataTable = (caption, headers, rows, className = 'chart-data-table') => {
		const table = htmlElement('table', className);
		table.append(htmlElement('caption', null, caption));
		const head = htmlElement('thead');
		const headRow = htmlElement('tr');
		headers.forEach((header) => headRow.append(htmlElement('th', null, header)));
		head.append(headRow);
		const body = htmlElement('tbody');
		rows.forEach((cells) => {
			const row = htmlElement('tr');
			cells.forEach((cell) => row.append(htmlElement('td', null, cell)));
			body.append(row);
		});
		table.append(head, body);
		return table;
	};

	// Sparklines stay inline inside KPI cards, so their equivalent table is visually hidden
	// rather than adding a disclosure to every card. The other charts get a <details>.
	const disclosure = (caption, headers, rows) => {
		const details = htmlElement('details', 'chart-data');
		details.append(
			htmlElement('summary', null, 'Show data'),
			dataTable(caption, headers, rows),
		);
		return details;
	};

	// The hidden table gets a block holder rather than the class on the table itself. A
	// `display: table` box resolves its used width to max(specified, min-content), so an
	// absolutely positioned table sized by its own content widens the page it lives on.
	const hiddenTable = (caption, headers, rows) => {
		const holder = htmlElement('div', 'visually-hidden');
		holder.append(dataTable(caption, headers, rows));
		return holder;
	};

	const figure = (className, children) => {
		const node = htmlElement('figure', className);
		node.append(...children);
		return node;
	};

	// Graphics that carry text hold a minimum width in CSS, so this contained scroller is what
	// absorbs the extra width on a narrow viewport. `min-width: 0` on the holder in CSS is what
	// stops the graphic from widening the page instead of the card. `tabindex="0"` is what lets
	// a keyboard-only operator pan it: axe reports `scrollable-region-focusable` on a scrollable
	// box with no focusable content, and a 36rem chart at a 320px viewport is exactly that.
	const scrollable = (svg, label) => {
		const wrapper = htmlElement('div', 'chart-scroll');
		wrapper.setAttribute('tabindex', '0');
		wrapper.setAttribute('role', 'region');
		wrapper.setAttribute('aria-label', label || 'Scrollable chart');
		wrapper.append(svg);
		return wrapper;
	};

	const textWidth = (text, fontSize) => String(text).length * fontSize * GLYPH_ADVANCE;
	const widestText = (texts, fontSize) => texts.reduce((widest, text) => Math.max(widest, textWidth(text, fontSize)), 0);
	const boundedAxisLabel = (value, x, width, anchor) => {
		const available = anchor === 'start' ? width - x : anchor === 'end' ? x : 2 * Math.min(x, width - x);
		// Use a conservative glyph width here: axis text can contain wide letters such as W.
		const maxChars = Math.max(1, Math.floor(available / (AXIS_FONT_SIZE * 1.2)));
		const label = displayText(value);
		return label.length > maxChars ? `${label.slice(0, maxChars - 1)}…` : label;
	};
	const ellipsise = (text) => (text.length > MAX_CATEGORY_CHARS ? `${text.slice(0, MAX_CATEGORY_CHARS - 1)}…` : text);

	const sparkline = (values, options = {}) => {
		const list = Array.isArray(values) ? values : [];
		if (!list.length) return emptyState(options.emptyText);
		const points = list.map((value, index) => ({ index, value: toFinite(value) }));
		const { min, max } = extent(points.map((point) => point.value));
		const label = options.label || 'Series';
		const format = formatter(options.formatValue);
		const { width, height } = SPARKLINE_VIEWBOX;
		const x = (index) => (points.length === 1 ? width / 2 : scale(index, 0, points.length - 1, 1, width - 1));
		const y = (value) => scale(value, min, max, height - 2, 2);

		const svg = svgElement('svg', {
			class: 'chart-svg chart-sparkline-svg',
			viewBox: `0 0 ${width} ${height}`,
			width: '100%',
			height,
			preserveAspectRatio: 'none',
			role: 'img',
			'aria-label': `${label}. ${plural(points.length, 'point')}, ${describeExtremes(points, format)}, latest ${format(points[points.length - 1].value)}.`,
		});

		// Non-finite samples split the line into separate runs instead of a NaN coordinate.
		let run = [];
		const flushRun = () => {
			if (run.length >= 2) {
				svg.append(svgElement('polyline', {
					class: 'chart-sparkline-line',
					points: run.map((entry) => `${round(entry.x)},${round(entry.y)}`).join(' '),
				}));
			}
			run = [];
		};
		points.forEach((point, index) => {
			if (point.value === null) {
				flushRun();
				return;
			}
			run.push({ x: x(index), y: y(point.value) });
		});
		flushRun();

		points.forEach((point, index) => {
			if (point.value === null) return;
			svg.append(svgElement('circle', {
				class: 'chart-sparkline-point',
				cx: round(x(index)),
				cy: round(y(point.value)),
				r: points.length === 1 ? 2.4 : 1.6,
			}));
		});

		return figure('chart-figure chart-figure-inline', [
			svg,
			hiddenTable(`${label} values`, ['Point', 'Value'], points.map((point) => [
				String(point.index + 1),
				format(point.value),
			])),
		]);
	};

	const normalizeSeries = (input, xKey, yKey) => (Array.isArray(input) ? input : []).map((entry, index) => {
		const name = String(entry?.label ?? entry?.name ?? `Series ${index + 1}`);
		const points = Array.isArray(entry?.points) ? entry.points : Array.isArray(entry?.values) ? entry.values : [];
		return {
			label: name,
			points: points.map((item, position) => (item !== null && typeof item === 'object'
				? { x: xKey ? item[xKey] : position + 1, value: toFinite(item[yKey]) }
				: { x: position + 1, value: toFinite(item) })),
		};
	});

	const lineChart = (series, options = {}) => {
		const list = normalizeSeries(series, options.xKey, options.yKey);
		if (!list.length || !list.some((entry) => entry.points.length)) return emptyState(options.emptyText);
		const xKey = options.xKey;
		const yKey = options.yKey;
		const formatY = formatter(options.formatY);
		const label = options.label || 'Series over time';
		const { width, height } = LINE_VIEWBOX;
		const longest = list.reduce((widest, entry) => Math.max(widest, entry.points.length), 0);

		const { min: dataMin, max: dataMax } = extent(list.flatMap((entry) => entry.points.map((point) => point.value)));
		// A flat series gets a symmetric domain so the line sits centred instead of pinned
		// to an edge; otherwise the domain always reaches zero so magnitudes stay honest.
		const flat = dataMax === dataMin;
		const min = flat ? dataMin - 1 : Math.min(0, dataMin);
		const max = flat ? dataMax + 1 : dataMax;
		const ticks = niceTicks(min, max);
		// Tick labels are right-anchored just inside the gutter rather than at x=0, so every
		// painted label stays inside the viewBox and the card needs no overflow to show them.
		const pad = {
			...LINE_PAD,
			left: Math.max(LINE_PAD.left, Math.ceil(widestText(ticks.map((tick) => formatY(tick)), AXIS_FONT_SIZE) + 8)),
		};
		const plotWidth = width - pad.left - pad.right;
		const plotHeight = height - pad.top - pad.bottom;
		const y = (value) => scale(value, min, max, pad.top + plotHeight, pad.top);
		const x = (index) => scale(index, 0, Math.max(1, longest - 1), pad.left, pad.left + plotWidth);

		const axisSeries = list.reduce((widest, entry) => (entry.points.length > widest.points.length ? entry : widest), list[0]);
		const rangeText = xKey && axisSeries.points.length
			? `from ${displayText(axisSeries.points[0].x)} to ${displayText(axisSeries.points[axisSeries.points.length - 1].x)}, `
			: '';
		const summary = list.map((entry) => `${entry.label}: ${describeExtremes(
			entry.points.map((point) => (xKey ? { value: point.value, at: point.x } : point)),
			formatY,
		)}`).join('. ');

		const svg = svgElement('svg', {
			class: 'chart-svg chart-line-svg',
			viewBox: `0 0 ${width} ${height}`,
			width: '100%',
			height,
			preserveAspectRatio: 'xMinYMin meet',
			role: 'img',
			'aria-label': `${label}, ${rangeText}${plural(longest, 'point')}. ${summary}.`,
		});

		ticks.forEach((tick) => {
			svg.append(svgElement('line', {
				class: 'chart-grid-line',
				x1: pad.left,
				x2: pad.left + plotWidth,
				y1: round(y(tick)),
				y2: round(y(tick)),
			}));
			svg.append(svgText(formatY(tick), { x: pad.left - 8, y: round(y(tick)) + 4, 'text-anchor': 'end' }));
		});

		svg.append(svgElement('line', {
			class: 'chart-axis-line',
			x1: pad.left,
			x2: pad.left + plotWidth,
			y1: pad.top + plotHeight,
			y2: pad.top + plotHeight,
		}));

		[0, axisSeries.points.length - 1].forEach((position) => {
			const point = axisSeries.points[position];
			if (!point) return;
			svg.append(svgText(displayText(point.x), {
				x: round(x(position)),
				y: pad.top + plotHeight + 18,
				'text-anchor': position === 0 ? 'start' : 'end',
			}));
		});

		const circlesByPosition = Array.from({ length: longest }, () => []);
		list.forEach((entry, seriesIndex) => {
			const className = seriesClass(seriesIndex);
			let run = [];
			const flushRun = () => {
				if (run.length >= 2) {
					svg.append(svgElement('polyline', {
						class: `chart-line ${className}`,
						points: run.map((part) => `${round(part.x)},${round(part.y)}`).join(' '),
					}));
				}
				run = [];
			};
			entry.points.forEach((point, position) => {
				if (point.value === null) {
					flushRun();
					return;
				}
				run.push({ x: x(position), y: y(point.value) });
				const circle = svgElement('circle', {
					class: `chart-point ${className}`,
					cx: round(x(position)),
					cy: round(y(point.value)),
					r: 2.6,
				});
				circlesByPosition[position].push(circle);
				svg.append(circle);
			});
			flushRun();
		});

		const scroller = scrollable(svg, label);
		const items = Array.from({ length: longest }, (unused, position) => {
			const xLabel = displayText(axisSeries.points[position] ? axisSeries.points[position].x : position + 1);
			const valuesSummary = list.map((entry) => {
				const pt = entry.points[position];
				return `${entry.label}: ${formatY(pt ? pt.value : null)}`;
			}).join(', ');
			return {
				x: x(position),
				y: null,
				text: `${xLabel} · ${valuesSummary}`,
				onActivate: () => {
					circlesByPosition[position].forEach((circle) => addClass(circle, 'chart-point-active'));
				},
			};
		});
		const fig = figure('chart-figure', [scroller]);
		const tooltip = attachInteractive({
			fig,
			scroller,
			svg,
			pad,
			plotWidth,
			plotHeight,
			items,
			tooltipHint: options.tooltipHint || DEFAULT_TOOLTIP_HINT,
			createMarker: false,
			onReset: () => {
				circlesByPosition.forEach((group) => group.forEach((circle) => removeClass(circle, 'chart-point-active')));
			},
		});
		fig.append(
			tooltip,
			disclosure(label, ['Series', xKey || 'Point', yKey || 'Value'], list.flatMap((entry) => entry.points.map((point) => [
				entry.label,
				displayText(point.x),
				formatY(point.value),
			]))),
		);
		return fig;
	};

	const attachInteractive = ({
		fig,
		scroller,
		svg,
		pad,
		plotWidth,
		plotHeight,
		items,
		tooltipHint = DEFAULT_TOOLTIP_HINT,
		createMarker = false,
		onReset,
	}) => {
		const top = round(pad.top);
		const bottom = round(pad.top + plotHeight);
		const safeHeight = round(Math.max(1, plotHeight));
		const crosshair = svgElement('line', {
			class: 'chart-crosshair',
			x1: round(pad.left),
			x2: round(pad.left),
			y1: top,
			y2: bottom,
			hidden: 'hidden',
		});
		svg.append(crosshair);

		const marker = createMarker
			? svgElement('circle', {
				class: 'chart-point-active',
				cx: round(pad.left),
				cy: round(pad.top + plotHeight / 2),
				r: 4,
				hidden: 'hidden',
			})
			: null;
		if (marker) svg.append(marker);

		const tooltip = htmlElement('p', 'chart-tooltip', tooltipHint);
		tooltip.setAttribute('role', 'status');
		tooltip.setAttribute('aria-live', 'polite');

		let activeIndex = -1;
		let keyboardSelection = false;
		const unsubs = [];

		const resetActive = () => {
			if (typeof onReset === 'function') onReset();
		};

		const deactivate = () => {
			activeIndex = -1;
			hideElement(crosshair);
			if (marker) hideElement(marker);
			resetActive();
			tooltip.textContent = tooltipHint;
		};

		const activate = (index) => {
			if (!items.length) return;
			const clamped = Math.max(0, Math.min(items.length - 1, index));
			if (activeIndex === clamped) return;
			resetActive();
			activeIndex = clamped;
			const item = items[clamped];
			const cx = round(item.x);
			crosshair.setAttribute('x1', String(cx));
			crosshair.setAttribute('x2', String(cx));
			showElement(crosshair);
			if (marker) {
				if (item.y !== null && item.y !== undefined && Number.isFinite(item.y)) {
					marker.setAttribute('cx', String(cx));
					marker.setAttribute('cy', String(round(item.y)));
					showElement(marker);
				} else {
					hideElement(marker);
				}
			}
			if (typeof item.onActivate === 'function') item.onActivate(clamped);
			tooltip.textContent = item.text;
		};

		items.forEach((item, index) => {
			let hitX = item.hitX;
			let hitWidth = item.hitWidth;
			if (hitX === undefined || hitWidth === undefined) {
				if (items.length === 1) {
					hitX = pad.left;
					hitWidth = Math.max(1, plotWidth);
				} else {
					const leftEdge = index === 0 ? pad.left : (items[index - 1].x + item.x) / 2;
					const rightEdge = index === items.length - 1 ? pad.left + plotWidth : (item.x + items[index + 1].x) / 2;
					hitX = Math.max(0, leftEdge);
					hitWidth = Math.max(1, rightEdge - leftEdge);
				}
			}
			const hitTarget = svgElement('rect', {
				class: 'chart-hit-target',
				x: round(hitX),
				y: top,
				width: round(Math.max(1, hitWidth)),
				height: safeHeight,
			});
			unsubs.push(listen(hitTarget, 'pointerenter', () => { if (!keyboardSelection) activate(index); }));
			unsubs.push(listen(hitTarget, 'mouseenter', () => { if (!keyboardSelection) activate(index); }));
			const selectPointer = () => {
				keyboardSelection = false;
				activate(index);
			};
			unsubs.push(listen(hitTarget, 'pointermove', selectPointer));
			unsubs.push(listen(hitTarget, 'pointerdown', selectPointer));
			svg.append(hitTarget);
		});

		unsubs.push(listen(svg, 'mouseleave', () => { if (!keyboardSelection) deactivate(); }));
		unsubs.push(listen(scroller, 'keydown', (event) => {
			if (!event || !items.length) return;
			const key = event.key;
			if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End' && key !== 'Escape') return;
			if (typeof event.preventDefault === 'function') event.preventDefault();
			if (key === 'Escape') {
				keyboardSelection = false;
				deactivate();
				return;
			}
			keyboardSelection = true;
			const select = (index) => {
				activate(index);
				if (typeof svg.getBoundingClientRect !== 'function' || typeof scroller.getBoundingClientRect !== 'function') return;
				const bounds = svg.getBoundingClientRect();
				const viewport = scroller.getBoundingClientRect();
				const viewBox = (svg.getAttribute('viewBox') || '').split(/\s+/).map(Number);
				if (!viewBox[2] || !bounds.width) return;
				const x = bounds.left + ((items[activeIndex].x - viewBox[0]) / viewBox[2]) * bounds.width;
				if (x < viewport.left) scroller.scrollLeft -= viewport.left - x;
				else if (x > viewport.right) scroller.scrollLeft += x - viewport.right;
			};
			if (key === 'Home') {
				select(0);
				return;
			}
			if (key === 'End') {
				select(items.length - 1);
				return;
			}
			if (key === 'ArrowRight') {
				select(activeIndex < 0 ? 0 : activeIndex + 1);
				return;
			}
			if (key === 'ArrowLeft') {
				select(activeIndex < 0 ? items.length - 1 : activeIndex - 1);
			}
		}));

		INTERACTIVE_STATE.set(fig, {
			getActiveIndex: () => activeIndex,
			getKeyboardSelection: () => keyboardSelection,
			setActiveIndex: (index, fromKeyboard) => { keyboardSelection = fromKeyboard; activate(index); },
			reset: deactivate,
			getCount: () => items.length,
			destroy: () => unsubs.forEach((fn) => fn()),
		});

		return tooltip;
	};

	const categoryName = (entry, index) => {
		// A bare string is a label with no magnitude; a bare number is a magnitude with no
		// label, so it gets a positional name instead of being printed as its own heading.
		if (typeof entry === 'string') return entry;
		if (typeof entry !== 'object' || entry === null) return `Category ${index + 1}`;
		// Only explicit name fields count. Falling back to the value field here would print
		// the bar's own magnitude as its label, which reads as duplicated data.
		const name = entry.label ?? entry.name;
		return name === undefined || name === null || name === '' ? `Category ${index + 1}` : String(name);
	};

	const barChart = (categories, options = {}) => {
		const list = Array.isArray(categories) ? categories : [];
		if (!list.length) return emptyState(options.emptyText);
		const valueKey = options.valueKey || 'value';
		const formatValue = formatter(options.formatValue);
		const label = options.label || 'Breakdown by category';
		const rows = list.map((entry, index) => ({
			name: categoryName(entry, index),
			value: toFinite(typeof entry === 'object' && entry !== null ? entry[valueKey] : entry),
		}));
		const { min: dataMin, max: dataMax } = extent(rows.map((row) => row.value));
		// Anchoring the domain on zero lets negative categories grow leftwards instead of
		// inverting the scale, and keeps a zero category a truthful zero-length bar.
		const min = Math.min(0, dataMin);
		const max = Math.max(0, dataMax);
		const { width } = BAR_VIEWBOX;
		const ticks = niceTicks(min, max);
		const tickTexts = ticks.map((tick) => formatValue(tick));
		// A negative bar paints its value label to the left of the bar, so the category name has
		// to clear it. With only positive bars the label is on the right of the bar and 10 units
		// of gutter are enough.
		const negativeTexts = rows.filter((row) => row.value !== null && row.value < 0).map((row) => formatValue(row.value));
		const categoryGap = 10 + (negativeTexts.length ? Math.ceil(widestText(negativeTexts, AXIS_FONT_SIZE)) + 6 : 0);
		// The left gutter has to clear the right-anchored category name and half of the leftmost
		// gridline tick; the right gutter the value label that follows each bar.
		const pad = {
			...BAR_PAD,
			left: Math.max(BAR_PAD.left, Math.min(Math.ceil(Math.max(
				widestText(rows.map((row) => ellipsise(row.name)), CATEGORY_FONT_SIZE) + categoryGap,
				widestText(tickTexts, AXIS_FONT_SIZE) / 2,
			) + 6), Math.round(width * 0.45))),
			right: Math.max(BAR_PAD.right, Math.ceil(widestText(
				[...rows.map((row) => formatValue(row.value)), ...tickTexts],
				AXIS_FONT_SIZE,
			) + 12)),
		};
		// Height follows the row count so a three-category breakdown does not render inside
		// a mostly empty 280px box.
		const height = pad.top + rows.length * BAR_ROW_HEIGHT + pad.bottom;
		const plotWidth = width - pad.left - pad.right;
		const trackHeight = Math.max(6, BAR_ROW_HEIGHT - 16);
		const zero = scale(0, min, max, pad.left, pad.left + plotWidth);

		const svg = svgElement('svg', {
			class: 'chart-svg chart-bar-svg',
			viewBox: `0 0 ${width} ${height}`,
			width: '100%',
			height,
			preserveAspectRatio: 'xMinYMin meet',
			role: 'img',
			'aria-label': `${label}. ${plural(rows.length, 'category')}, ${describeExtremes(rows.map((row) => ({ value: row.value, at: row.name })), formatValue)}.`,
		});

		ticks.forEach((tick) => {
			const position = round(scale(tick, min, max, pad.left, pad.left + plotWidth));
			svg.append(svgElement('line', {
				class: 'chart-grid-line',
				x1: position,
				x2: position,
				y1: pad.top,
				y2: height - pad.bottom,
			}));
			svg.append(svgText(formatValue(tick), {
				x: position,
				y: height - pad.bottom + 15,
				'text-anchor': 'middle',
			}));
		});

		rows.forEach((row, index) => {
			const top = pad.top + index * BAR_ROW_HEIGHT;
			const baseline = top + trackHeight / 2 + 4;
			svg.append(svgText(ellipsise(row.name), { x: pad.left - categoryGap, y: baseline, 'text-anchor': 'end' }, 'chart-category-text'));
			if (row.value === null) {
				svg.append(svgText(MISSING, { x: zero + 8, y: baseline }));
				return;
			}
			const end = scale(row.value, min, max, pad.left, pad.left + plotWidth);
			const left = Math.min(zero, end);
			const barWidth = Math.abs(end - zero);
			svg.append(svgElement('rect', {
				class: `chart-bar chart-bar-${row.value < 0 ? 'negative' : 'positive'}`,
				x: round(left),
				y: top,
				width: round(barWidth),
				height: trackHeight,
				rx: 3,
			}));
			svg.append(svgText(formatValue(row.value), {
				x: row.value < 0 ? left - 6 : left + barWidth + 6,
				y: baseline,
				'text-anchor': row.value < 0 ? 'end' : 'start',
			}));
		});

		return figure('chart-figure', [
			scrollable(svg, label),
			disclosure(label, options.tableHeaders || ['Category', valueKey], options.tableRows || rows.map((row) => [row.name, formatValue(row.value)])),
		]);
	};

	const groupedBarChart = (categories, options = {}) => {
		const list = Array.isArray(categories) ? categories : [];
		const keys = Array.isArray(options.keys) ? options.keys : [];
		if (!list.length || !keys.length) return emptyState(options.emptyText);
		const label = options.label || 'Breakdown by category';
		const rows = list.map((entry, index) => ({
			name: categoryName(entry, index),
			values: keys.map((key) => toFinite(entry[key])),
		}));
		const max = Math.max(0, extent(rows.flatMap((row) => row.values)).max);
		const rowHeight = Math.max(34, keys.length * 16 + 8);
		const width = 720;
		const left = Math.max(160, Math.ceil(widestText(rows.map((row) => ellipsise(row.name)), CATEGORY_FONT_SIZE) + 14));
		const right = 72;
		const height = 20 + rows.length * rowHeight;
		const descriptions = keys.map((key, index) => `${key}: ${describeExtremes(rows.map((row) => ({ value: row.values[index], at: row.name })), formatNumber)}`);
		const svg = svgElement('svg', {
			class: 'chart-svg chart-bar-svg', viewBox: `0 0 ${width} ${height}`, width: '100%', height,
			role: 'img', 'aria-label': `${label}. ${descriptions.join('; ')}.`,
		});
		rows.forEach((row, rowIndex) => {
			const top = 10 + rowIndex * rowHeight;
			svg.append(svgText(ellipsise(row.name), { x: left - 8, y: top + rowHeight / 2, 'text-anchor': 'end' }, 'chart-category-text'));
			row.values.forEach((value, index) => {
				if (value === null) return;
				const barWidth = max > 0 ? Math.max(0, value) / max * (width - left - right) : 0;
				svg.append(svgElement('rect', {
					class: `chart-group-bar ${seriesClass(index)}`, x: left, y: top + index * 16,
					width: round(barWidth), height: 12, rx: 2,
				}));
				svg.append(svgText(formatNumber(value), { x: round(left + barWidth + 6), y: top + index * 16 + 10 }));
			});
		});
		const legend = htmlElement('p', 'chart-legend');
		keys.forEach((key, index) => {
			const item = htmlElement('span', 'chart-legend-item');
			item.append(htmlElement('span', `chart-legend-swatch ${seriesClass(index)}`), htmlElement('span', null, key));
			legend.append(item);
		});
		return figure('chart-figure', [scrollable(svg, label), legend,
			disclosure(label, ['Category', ...keys], rows.map((row) => [row.name, ...row.values.map(formatNumber)]))]);
	};

	const sliceName = (entry, index) => {
		if (typeof entry !== 'object' || entry === null) return String(entry);
		const name = entry.label ?? entry.name;
		return name === undefined || name === null || name === '' ? `Slice ${index + 1}` : String(name);
	};

	const sliceValue = (entry) => {
		if (typeof entry !== 'object' || entry === null) return toFinite(entry);
		return toFinite(entry.value ?? entry.count ?? entry.total);
	};

	const donutChart = (slices, options = {}) => {
		const list = Array.isArray(slices) ? slices : [];
		if (!list.length) return emptyState(options.emptyText);
		const label = options.label || 'Share by slice';
		const rows = list.map((entry, index) => ({ name: sliceName(entry, index), value: sliceValue(entry) }));
		// A negative share is meaningless as arc geometry, so only positives contribute to
		// the ring while every slice stays visible in the legend and the data table.
		const total = rows.reduce((sum, row) => sum + (row.value !== null && row.value > 0 ? row.value : 0), 0);
		const shares = rows.map((row) => ({
			...row,
			share: total > 0 && row.value !== null && row.value > 0 ? (row.value / total) * 100 : 0,
		}));
		const { width, height } = DONUT_VIEWBOX;
		const radius = 70;
		const centre = { x: 110, y: 110 };
		const totalText = formatNumber(total);

		const svg = svgElement('svg', {
			class: 'chart-svg chart-donut-svg',
			viewBox: `0 0 ${width} ${height}`,
			width: '100%',
			height,
			role: 'img',
			'aria-label': `${label}. ${plural(rows.length, 'slice')}, total ${totalText}. ${shares.map((slice) => `${slice.name} ${formatNumber(slice.value)} (${slice.share.toFixed(1)}%)`).join(', ')}.`,
		});

		svg.append(svgElement('circle', {
			class: 'chart-donut-track',
			cx: centre.x,
			cy: centre.y,
			r: radius,
			pathLength: '100',
		}));

		let offset = 0;
		shares.forEach((slice, index) => {
			if (slice.share <= 0) return;
			svg.append(svgElement('circle', {
				class: `chart-donut-slice ${seriesClass(index)}`,
				cx: centre.x,
				cy: centre.y,
				r: radius,
				pathLength: '100',
				'stroke-dasharray': `${round(slice.share)} ${round(100 - slice.share)}`,
				'stroke-dashoffset': String(round(-offset)),
			}));
			offset += slice.share;
		});

		svg.append(svgText(totalText, { x: centre.x, y: centre.y + 2, 'text-anchor': 'middle' }, 'chart-donut-total'));
		svg.append(svgText(label, { x: centre.x, y: centre.y + 20, 'text-anchor': 'middle' }, 'chart-donut-caption'));

		const legend = htmlElement('ul', 'chart-legend');
		shares.forEach((slice, index) => {
			const item = htmlElement('li', 'chart-legend-item');
			item.append(htmlElement('span', `chart-legend-swatch ${seriesClass(index)}`));
			item.append(htmlElement('span', 'chart-legend-label', slice.name));
			item.append(htmlElement('span', 'chart-legend-value', `${formatNumber(slice.value)} · ${slice.share.toFixed(1)}%`));
			legend.append(item);
		});

		return figure('chart-figure', [
			svg,
			legend,
			disclosure(label, ['Slice', 'Value', 'Share'], shares.map((slice) => [
				slice.name,
				formatNumber(slice.value),
				`${slice.share.toFixed(1)}%`,
			])),
		]);
	};

	const resolvePointX = (item, index, xKey) => {
		if (item !== null && typeof item === 'object') {
			if (xKey) return item[xKey];
			return item.date ?? item.time ?? item.x ?? item.label ?? item.name ?? (index + 1);
		}
		return index + 1;
	};

	const resolvePointY = (item, yKey, fallbackKeys) => {
		if (item === null || typeof item !== 'object') return toFinite(item);
		if (yKey) return toFinite(item[yKey]);
		for (let i = 0; i < fallbackKeys.length; i += 1) {
			if (Object.hasOwn(item, fallbackKeys[i])) return toFinite(item[fallbackKeys[i]]);
		}
		return null;
	};

	const splitZeroAreaRuns = (run, yZero) => {
		if (run.length < 2) return { positive: [], negative: [] };
		const expanded = [run[0]];
		for (let i = 1; i < run.length; i += 1) {
			const prev = run[i - 1];
			const curr = run[i];
			if ((prev.value > 0 && curr.value < 0) || (prev.value < 0 && curr.value > 0)) {
				const t = (0 - prev.value) / (curr.value - prev.value);
				expanded.push({
					x: prev.x + t * (curr.x - prev.x),
					y: yZero,
					value: 0,
				});
			}
			expanded.push(curr);
		}
		const positive = [];
		const negative = [];
		let posRun = [];
		let negRun = [];
		const flush = (bucket, target) => {
			if (bucket.length >= 2 && bucket.some((pt) => pt.value !== 0)) target.push(bucket);
		};
		for (let i = 1; i < expanded.length; i += 1) {
			const a = expanded[i - 1];
			const b = expanded[i];
			if (a.value >= 0 && b.value >= 0 && (a.value > 0 || b.value > 0)) {
				flush(negRun, negative);
				negRun = [];
				if (!posRun.length) posRun.push(a);
				posRun.push(b);
			} else if (a.value <= 0 && b.value <= 0 && (a.value < 0 || b.value < 0)) {
				flush(posRun, positive);
				posRun = [];
				if (!negRun.length) negRun.push(a);
				negRun.push(b);
			} else {
				flush(posRun, positive);
				flush(negRun, negative);
				posRun = [];
				negRun = [];
			}
		}
		flush(posRun, positive);
		flush(negRun, negative);
		return { positive, negative };
	};

	const areaPathD = (run, yZero) => {
		const y0 = round(yZero);
		const start = `M ${round(run[0].x)},${y0}`;
		const mid = run.map((pt) => `L ${round(pt.x)},${round(pt.y)}`).join(' ');
		return `${start} ${mid} L ${round(run[run.length - 1].x)},${y0} Z`;
	};

	const linePathD = (run) => run.map((pt, index) => `${index === 0 ? 'M' : 'L'} ${round(pt.x)},${round(pt.y)}`).join(' ');

	const xLabelPositions = (count) => {
		if (count <= 0) return [];
		if (count === 1) return [0];
		if (count === 2) return [0, 1];
		return [0, Math.floor((count - 1) / 2), count - 1];
	};

	const equityChart = (points, options = {}) => {
		const list = Array.isArray(points) ? points : [];
		if (!list.length) return emptyState(options.emptyText);
		const xKey = options.xKey;
		const yKey = options.yKey;
		const formatY = formatter(options.formatY || options.formatValue);
		const label = options.label || 'Equity curve';
		const normalized = list.map((item, index) => ({
			x: resolvePointX(item, index, xKey),
			value: resolvePointY(item, yKey, ['cumulativePnl', 'equity', 'value', 'y', 'pnl']),
		}));

		const { width, height } = LINE_VIEWBOX;
		const { min: dataMin, max: dataMax } = extent(normalized.map((point) => point.value));
		const allZero = dataMin === 0 && dataMax === 0;
		const min = allZero ? -1 : Math.min(0, dataMin);
		const max = allZero ? 1 : Math.max(0, dataMax);
		const ticks = niceTicks(min, max);
		const pad = {
			...LINE_PAD,
			left: Math.max(LINE_PAD.left, Math.ceil(widestText(ticks.map((tick) => formatY(tick)), AXIS_FONT_SIZE) + 8)),
		};
		const plotWidth = width - pad.left - pad.right;
		const plotHeight = height - pad.top - pad.bottom;
		const y = (value) => scale(value, min, max, pad.top + plotHeight, pad.top);
		const x = (index) => (normalized.length === 1
			? pad.left + plotWidth / 2
			: scale(index, 0, normalized.length - 1, pad.left, pad.left + plotWidth));
		const yZero = round(y(0));

		const rangeText = normalized.length
			? `from ${displayText(normalized[0].x)} to ${displayText(normalized[normalized.length - 1].x)}, `
			: '';
		const svg = svgElement('svg', {
			class: 'chart-svg chart-line-svg',
			viewBox: `0 0 ${width} ${height}`,
			width: '100%',
			height,
			preserveAspectRatio: 'xMinYMin meet',
			role: 'img',
			'aria-label': `${label}, ${rangeText}${plural(normalized.length, 'point')}. ${describeExtremes(normalized.map((pt) => ({ value: pt.value, at: pt.x })), formatY)}.`,
		});

		ticks.forEach((tick) => {
			const ty = round(y(tick));
			svg.append(svgElement('line', {
				class: 'chart-grid-line',
				x1: pad.left,
				x2: pad.left + plotWidth,
				y1: ty,
				y2: ty,
			}));
			svg.append(svgText(formatY(tick), { x: pad.left - 8, y: ty + 4, 'text-anchor': 'end' }));
		});

		svg.append(svgElement('line', {
			class: 'chart-zero-line',
			x1: pad.left,
			x2: pad.left + plotWidth,
			y1: yZero,
			y2: yZero,
		}));

		xLabelPositions(normalized.length).forEach((position, idx, all) => {
			const point = normalized[position];
			if (!point) return;
			let anchor = 'middle';
			if (all.length > 1 && idx === 0) anchor = 'start';
			if (all.length > 1 && idx === all.length - 1) anchor = 'end';
			svg.append(svgText(boundedAxisLabel(point.x, round(x(position)), width, anchor), {
				x: round(x(position)),
				y: pad.top + plotHeight + 18,
				'text-anchor': anchor,
			}));
		});

		const runs = [];
		let currentRun = [];
		normalized.forEach((point, position) => {
			if (point.value === null) {
				if (currentRun.length) runs.push(currentRun);
				currentRun = [];
				return;
			}
			currentRun.push({ x: x(position), y: y(point.value), value: point.value });
		});
		if (currentRun.length) runs.push(currentRun);

		runs.forEach((run) => {
			if (run.length < 2) return;
			const { positive, negative } = splitZeroAreaRuns(run, yZero);
			positive.forEach((subRun) => {
				svg.append(svgElement('path', { class: 'chart-area-positive', d: areaPathD(subRun, yZero) }));
			});
			negative.forEach((subRun) => {
				svg.append(svgElement('path', { class: 'chart-area-negative', d: areaPathD(subRun, yZero) }));
			});
		});

		runs.forEach((run) => {
			if (run.length === 1) {
				svg.append(svgElement('circle', {
					class: 'chart-point chart-equity-point',
					cx: round(run[0].x),
					cy: round(run[0].y),
					r: 3,
				}));
				return;
			}
			svg.append(svgElement('path', { class: 'chart-equity-line', d: linePathD(run) }));
		});

		let prevFinite = null;
		const items = normalized.map((point, position) => {
			const px = x(position);
			const py = point.value === null ? null : y(point.value);
			let deltaPart = '';
			if (point.value !== null && prevFinite !== null) {
				const delta = point.value - prevFinite;
				const formattedDelta = formatY(delta);
				const isZero = /^[-+]?0(?:\.0+)?%?$/.test(String(formattedDelta).trim());
				const needsPlus = delta > 0 && !isZero && !String(formattedDelta).startsWith('+');
				deltaPart = ` (${needsPlus ? `+${formattedDelta}` : formattedDelta})`;
			}
			if (point.value !== null) prevFinite = point.value;
			return {
				x: px,
				y: py,
				text: `${displayText(point.x)}: ${formatY(point.value)}${deltaPart}`,
			};
		});

		const scroller = scrollable(svg, label);
		const fig = figure('chart-figure', [scroller]);
		const tooltip = attachInteractive({
			fig,
			scroller,
			svg,
			pad,
			plotWidth,
			plotHeight,
			items,
			tooltipHint: options.tooltipHint || DEFAULT_TOOLTIP_HINT,
			createMarker: true,
		});
		fig.append(
			tooltip,
			disclosure(label, [xKey || 'Date', yKey || 'Equity'], normalized.map((point) => [
				displayText(point.x),
				formatY(point.value),
			])),
		);
		return fig;
	};

	const drawdownChart = (points, options = {}) => {
		const list = Array.isArray(points) ? points : [];
		if (!list.length) return emptyState(options.emptyText);
		const xKey = options.xKey;
		const yKey = options.yKey;
		const precomputed = options.precomputed === true;
		const formatY = formatter(options.formatY || options.formatValue);
		const label = options.label || 'Drawdown';

		let runningPeak = 0;
		const rows = list.map((item, index) => {
			const xVal = resolvePointX(item, index, xKey);
			if (precomputed) {
				const dd = resolvePointY(item, yKey, ['drawdown', 'value', 'y']);
				return { x: xVal, drawdown: dd, peak: null, equity: null };
			}
			const equity = resolvePointY(item, yKey, ['cumulativePnl', 'equity', 'value', 'y', 'pnl']);
			if (equity === null) return { x: xVal, drawdown: null, peak: null, equity: null };
			runningPeak = Math.max(runningPeak, equity);
			return { x: xVal, drawdown: equity - runningPeak, peak: runningPeak, equity };
		});

		const { width, height } = LINE_VIEWBOX;
		const { min: dataMin, max: dataMax } = extent(rows.map((row) => row.drawdown));
		const min = dataMin < 0 ? dataMin : -1;
		const max = Math.max(0, dataMax);
		const ticks = niceTicks(min, max);
		const pad = {
			...LINE_PAD,
			left: Math.max(LINE_PAD.left, Math.ceil(widestText(ticks.map((tick) => formatY(tick)), AXIS_FONT_SIZE) + 8)),
		};
		const plotWidth = width - pad.left - pad.right;
		const plotHeight = height - pad.top - pad.bottom;
		const y = (value) => scale(value, min, max, pad.top + plotHeight, pad.top);
		const x = (index) => (rows.length === 1
			? pad.left + plotWidth / 2
			: scale(index, 0, rows.length - 1, pad.left, pad.left + plotWidth));
		const yZero = round(y(0));
		const finiteDrawdowns = rows.filter((row) => row.drawdown !== null);
		const maxDdRow = finiteDrawdowns.length
			? finiteDrawdowns.reduce((worst, row) => (row.drawdown < worst.drawdown ? row : worst))
			: null;
		const maxDdText = maxDdRow ? `max drawdown ${formatY(maxDdRow.drawdown)} at ${displayText(maxDdRow.x)}` : 'no plottable values';

		const svg = svgElement('svg', {
			class: 'chart-svg chart-line-svg chart-drawdown-svg',
			viewBox: `0 0 ${width} ${height}`,
			width: '100%',
			height,
			preserveAspectRatio: 'xMinYMin meet',
			role: 'img',
			'aria-label': `${label}, ${plural(rows.length, 'point')}, ${maxDdText}.`,
		});

		ticks.forEach((tick) => {
			const ty = round(y(tick));
			svg.append(svgElement('line', {
				class: 'chart-grid-line',
				x1: pad.left,
				x2: pad.left + plotWidth,
				y1: ty,
				y2: ty,
			}));
			svg.append(svgText(formatY(tick), { x: pad.left - 8, y: ty + 4, 'text-anchor': 'end' }));
		});

		svg.append(svgElement('line', {
			class: 'chart-zero-line',
			x1: pad.left,
			x2: pad.left + plotWidth,
			y1: yZero,
			y2: yZero,
		}));

		xLabelPositions(rows.length).forEach((position, idx, all) => {
			const row = rows[position];
			if (!row) return;
			let anchor = 'middle';
			if (all.length > 1 && idx === 0) anchor = 'start';
			if (all.length > 1 && idx === all.length - 1) anchor = 'end';
			svg.append(svgText(boundedAxisLabel(row.x, round(x(position)), width, anchor), {
				x: round(x(position)),
				y: pad.top + plotHeight + 18,
				'text-anchor': anchor,
			}));
		});

		const runs = [];
		let currentRun = [];
		rows.forEach((row, position) => {
			if (row.drawdown === null) {
				if (currentRun.length) runs.push(currentRun);
				currentRun = [];
				return;
			}
			currentRun.push({ x: x(position), y: y(row.drawdown), value: row.drawdown });
		});
		if (currentRun.length) runs.push(currentRun);

		runs.forEach((run) => {
			if (run.length === 1) {
				svg.append(svgElement('circle', {
					class: 'chart-point chart-drawdown-point',
					cx: round(run[0].x),
					cy: round(run[0].y),
					r: 3,
				}));
				return;
			}
			if (run.some((pt) => pt.value < 0)) {
				svg.append(svgElement('path', { class: 'chart-drawdown-area', d: areaPathD(run, yZero) }));
			}
			svg.append(svgElement('path', { class: 'chart-drawdown-line', d: linePathD(run) }));
		});

		const items = rows.map((row, position) => ({
			x: x(position),
			y: row.drawdown === null ? null : y(row.drawdown),
			text: precomputed
				? `${displayText(row.x)}: drawdown ${formatY(row.drawdown)}`
				: `${displayText(row.x)}: drawdown ${formatY(row.drawdown)} (peak ${formatY(row.peak)}, value ${formatY(row.equity)})`,
		}));

		const scroller = scrollable(svg, label);
		const fig = figure('chart-figure', [scroller]);
		const tooltip = attachInteractive({
			fig,
			scroller,
			svg,
			pad,
			plotWidth,
			plotHeight,
			items,
			tooltipHint: options.tooltipHint || DEFAULT_TOOLTIP_HINT,
			createMarker: true,
		});
		const headers = precomputed ? [xKey || 'Date', yKey || 'Drawdown'] : [xKey || 'Date', 'Drawdown', 'Peak', 'Equity'];
		const tableData = precomputed
			? rows.map((row) => [displayText(row.x), formatY(row.drawdown)])
			: rows.map((row) => [displayText(row.x), formatY(row.drawdown), formatY(row.peak), formatY(row.equity)]);
		fig.append(tooltip, disclosure(label, headers, tableData));
		return fig;
	};

	const columnChart = (buckets, options = {}) => {
		const list = Array.isArray(buckets) ? buckets : [];
		if (!list.length) return emptyState(options.emptyText);
		const xKey = options.xKey;
		const yKey = options.yKey || options.valueKey;
		const formatValue = formatter(options.formatValue || options.formatY);
		const label = options.label || 'Time-series columns';
		const rows = list.map((item, index) => ({
			x: resolvePointX(item, index, xKey),
			value: resolvePointY(item, yKey, ['realizedPnl', 'pnl', 'value', 'y', 'count']),
		}));

		const { width, height } = LINE_VIEWBOX;
		const { min: dataMin, max: dataMax } = extent(rows.map((row) => row.value));
		const allZero = dataMin === 0 && dataMax === 0;
		const min = allZero ? -1 : Math.min(0, dataMin);
		const max = allZero ? 1 : Math.max(0, dataMax);
		const ticks = niceTicks(min, max);
		const pad = {
			...LINE_PAD,
			left: Math.max(LINE_PAD.left, Math.ceil(widestText(ticks.map((tick) => formatValue(tick)), AXIS_FONT_SIZE) + 8)),
		};
		const plotWidth = width - pad.left - pad.right;
		const plotHeight = height - pad.top - pad.bottom;
		const y = (value) => scale(value, min, max, pad.top + plotHeight, pad.top);
		const yZero = round(y(0));
		const slotWidth = plotWidth / rows.length;
		const barWidth = Math.max(2, Math.min(44, slotWidth * 0.68));

		const svg = svgElement('svg', {
			class: 'chart-svg chart-column-svg',
			viewBox: `0 0 ${width} ${height}`,
			width: '100%',
			height,
			preserveAspectRatio: 'xMinYMin meet',
			role: 'img',
			'aria-label': `${label}. ${plural(rows.length, 'bucket')}, ${describeExtremes(rows.map((row) => ({ value: row.value, at: row.x })), formatValue)}.`,
		});

		ticks.forEach((tick) => {
			const ty = round(y(tick));
			svg.append(svgElement('line', {
				class: 'chart-grid-line',
				x1: pad.left,
				x2: pad.left + plotWidth,
				y1: ty,
				y2: ty,
			}));
			svg.append(svgText(formatValue(tick), { x: pad.left - 8, y: ty + 4, 'text-anchor': 'end' }));
		});

		svg.append(svgElement('line', {
			class: 'chart-zero-line',
			x1: pad.left,
			x2: pad.left + plotWidth,
			y1: yZero,
			y2: yZero,
		}));

		const columnRects = [];
		rows.forEach((row, index) => {
			const centerX = pad.left + slotWidth * (index + 0.5);
			if (row.value === null) {
				columnRects.push(null);
				return;
			}
			const isNeg = row.value < 0;
			const valY = y(row.value);
			const topY = isNeg ? yZero : valY;
			const colHeight = Math.abs(valY - yZero);
			const rect = svgElement('rect', {
				class: `chart-column ${isNeg ? 'chart-column-negative' : 'chart-column-positive'}`,
				x: round(centerX - barWidth / 2),
				y: round(topY),
				width: round(barWidth),
				height: round(colHeight),
				rx: 2,
			});
			columnRects.push(rect);
			svg.append(rect);
		});

		xLabelPositions(rows.length).forEach((position) => {
			const row = rows[position];
			if (!row) return;
			const centerX = pad.left + slotWidth * (position + 0.5);
			const anchor = rows.length > 1 && position === 0 ? 'start' : (rows.length > 1 && position === rows.length - 1 ? 'end' : 'middle');
			svg.append(svgText(boundedAxisLabel(row.x, round(centerX), width, anchor), {
				x: round(centerX),
				y: pad.top + plotHeight + 18,
				'text-anchor': anchor,
			}));
		});

		const items = rows.map((row, index) => {
			const centerX = pad.left + slotWidth * (index + 0.5);
			return {
				x: centerX,
				y: null,
				hitX: pad.left + slotWidth * index,
				hitWidth: slotWidth,
				text: `${displayText(row.x)}: ${formatValue(row.value)}`,
				onActivate: () => {
					if (columnRects[index]) addClass(columnRects[index], 'chart-column-active');
				},
			};
		});

		const scroller = scrollable(svg, label);
		const fig = figure('chart-figure', [scroller]);
		const tooltip = attachInteractive({
			fig,
			scroller,
			svg,
			pad,
			plotWidth,
			plotHeight,
			items,
			tooltipHint: options.tooltipHint || DEFAULT_TOOLTIP_HINT,
			createMarker: false,
			onReset: () => {
				columnRects.forEach((rect) => {
					if (rect) removeClass(rect, 'chart-column-active');
				});
			},
		});
		fig.append(
			tooltip,
			disclosure(label, [xKey || 'Date', yKey || 'Value'], rows.map((row) => [
				displayText(row.x),
				formatValue(row.value),
			])),
		);
		return fig;
	};

	const createLiveChart = (renderFn, initialData, options = {}) => {
		const host = htmlElement('div', 'chart-live-host');
		let currentOptions = options || {};
		let destroyed = false;

		const render = (data, nextOptions) => {
			if (destroyed) return;
			if (nextOptions && typeof nextOptions === 'object') {
				currentOptions = { ...currentOptions, ...nextOptions };
			}
			const prevChild = firstChildElement(host);
			const prevScroller = findByClass(prevChild, 'chart-scroll');
			const prevDetails = findByClass(prevChild, 'chart-data');
			const savedScrollLeft = prevScroller && typeof prevScroller.scrollLeft === 'number' ? prevScroller.scrollLeft : 0;
			const hadFocus = Boolean(
				typeof document !== 'undefined' &&
				prevScroller &&
				document.activeElement === prevScroller,
			);
			const detailsWasOpen = Boolean(
				prevDetails &&
				(prevDetails.open === true ||
					(typeof prevDetails.hasAttribute === 'function' && prevDetails.hasAttribute('open')) ||
					(typeof prevDetails.getAttribute === 'function' && prevDetails.getAttribute('open') !== null)),
			);
			const prevState = prevChild ? INTERACTIVE_STATE.get(prevChild) : null;
			const savedActiveIndex = prevState ? prevState.getActiveIndex() : -1;
			const savedKeyboardSelection = prevState ? prevState.getKeyboardSelection() : false;

			if (prevState && typeof prevState.destroy === 'function') prevState.destroy();

			const rendered = typeof renderFn === 'function'
				? renderFn(data, currentOptions)
				: emptyState(currentOptions.emptyText);
			const nextNode = rendered || emptyState(currentOptions.emptyText);
			setChildren(host, nextNode);

			const nextScroller = findByClass(nextNode, 'chart-scroll');
			if (nextScroller) {
				nextScroller.scrollLeft = savedScrollLeft;
				if (hadFocus && typeof nextScroller.focus === 'function') {
					try {
						nextScroller.focus({ preventScroll: true });
					} catch (unused) {
						nextScroller.focus();
					}
				}
			}
			const nextDetails = findByClass(nextNode, 'chart-data');
			if (nextDetails && detailsWasOpen) {
				nextDetails.open = true;
				if (typeof nextDetails.setAttribute === 'function') {
					nextDetails.setAttribute('open', '');
				}
			}
			const nextState = INTERACTIVE_STATE.get(nextNode);
			if (nextState && savedActiveIndex >= 0 && nextState.getCount() > 0) {
				nextState.setActiveIndex(Math.min(savedActiveIndex, nextState.getCount() - 1), savedKeyboardSelection);
			}
		};

		render(initialData);

		return {
			element: host,
			update: (nextData, nextOptions) => render(nextData, nextOptions),
			destroy: () => {
				if (destroyed) return;
				destroyed = true;
				const prevChild = firstChildElement(host);
				const prevState = prevChild ? INTERACTIVE_STATE.get(prevChild) : null;
				if (prevState && typeof prevState.destroy === 'function') prevState.destroy();
				clearChildren(host);
			},
		};
	};

	return {
		DEFAULT_EMPTY_TEXT,
		SERIES_SLOTS,
		barChart,
		columnChart,
		createLiveChart,
		donutChart,
		drawdownChart,
		equityChart,
		groupedBarChart,
		lineChart,
		sparkline,
	};
}));
