'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SVG_NS = 'http://www.w3.org/2000/svg';
const SOURCE_PATH = path.join(__dirname, '../../src/admin/admin-charts.js');
const SOURCE = fs.readFileSync(SOURCE_PATH, 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '../../src/admin/admin.css'), 'utf8');
const SHELL = fs.readFileSync(path.join(__dirname, '../../src/admin/index.html'), 'utf8');
const FORBIDDEN_SINKS = ['innerHTML', 'outerHTML', 'insertAdjacentHTML'];

const ADMIN_DIR = path.join(__dirname, '../../src/admin');
const CONSOL_SOURCES = fs.readdirSync(ADMIN_DIR)
	.filter((file) => file.endsWith('.js') && file !== 'vue.runtime.global.prod.js')
	.map((file) => ({ file, source: fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8') }));
const CONSOLE_SOURCE = CONSOL_SOURCES.find(({ file }) => file === 'admin.js').source;

class FakeNode {
	constructor(tagName, namespaceURI = null, ownerDocument = null) {
		this.tagName = String(tagName).toUpperCase();
		this.namespaceURI = namespaceURI;
		this._ownerDocument = ownerDocument;
		this.children = [];
		this.attributes = {};
		this.listeners = {};
		this.scrollLeft = 0;
		this._text = '';
		const node = this;
		if (namespaceURI === SVG_NS) {
			// Real browsers expose SVGElement.className as a read-only SVGAnimatedString.
			Object.defineProperty(this, 'className', {
				configurable: true,
				get() {
					const val = Object.hasOwn(node.attributes, 'class') ? node.attributes.class : '';
					return { baseVal: val, animVal: val };
				},
			});
		} else {
			Object.defineProperty(this, 'className', {
				configurable: true,
				get() {
					return Object.hasOwn(this.attributes, 'class') ? this.attributes.class : '';
				},
				set(value) {
					this.attributes.class = String(value);
				},
			});
		}
		this.classList = {
			contains(name) {
				const raw = Object.hasOwn(node.attributes, 'class') ? node.attributes.class : '';
				return String(raw).split(/\s+/).filter(Boolean).includes(name);
			},
			add(...names) {
				const raw = Object.hasOwn(node.attributes, 'class') ? node.attributes.class : '';
				const list = String(raw).split(/\s+/).filter(Boolean);
				names.forEach((name) => {
					if (name && !list.includes(name)) list.push(name);
				});
				node.attributes.class = list.join(' ');
			},
			remove(...names) {
				const raw = Object.hasOwn(node.attributes, 'class') ? node.attributes.class : '';
				const list = String(raw).split(/\s+/).filter((item) => item && !names.includes(item));
				node.attributes.class = list.join(' ');
			},
		};
		FORBIDDEN_SINKS.forEach((name) => {
			Object.defineProperty(this, name, {
				configurable: true,
				get() {
					throw new Error(`${this.tagName}.${name} was read; chart primitives must build DOM nodes only.`);
				},
				set() {
					throw new Error(`${this.tagName}.${name} was assigned; chart primitives must build DOM nodes only.`);
				},
			});
		});
	}

	get textContent() {
		return this._text + this.children.map((child) => child.textContent).join('');
	}

	set textContent(value) {
		this._text = String(value);
		this.children = [];
	}

	append(...nodes) {
		nodes.forEach((node) => {
			node.parentNode = this;
			this.children.push(node);
		});
	}

	replaceChildren(...nodes) {
		this.children = [];
		this._text = '';
		this.append(...nodes);
	}

	setAttribute(name, value) {
		this.attributes[name] = String(value);
	}

	getAttribute(name) {
		return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
	}

	hasAttribute(name) {
		return Object.hasOwn(this.attributes, name);
	}

	removeAttribute(name) {
		delete this.attributes[name];
	}

	focus() {
		if (this._ownerDocument) {
			this._ownerDocument.activeElement = this;
		}
	}

	addEventListener(type, listener) {
		(this.listeners[type] ||= []).push(listener);
	}

	removeEventListener(type, listener) {
		if (!this.listeners[type]) return;
		this.listeners[type] = this.listeners[type].filter((fn) => fn !== listener);
	}

	dispatchEvent(eventOrType) {
		const event = typeof eventOrType === 'string' ? { type: eventOrType } : { ...eventOrType };
		if (!event.target) event.target = this;
		if (!event.currentTarget) event.currentTarget = this;
		if (typeof event.preventDefault !== 'function') {
			event.defaultPrevented = false;
			event.preventDefault = function preventDefault() { this.defaultPrevented = true; };
		}
		(this.listeners[event.type] || []).slice().forEach((listener) => listener(event));
		return event;
	}
}

const createDocument = () => {
	const document = {
		activeElement: null,
		createElement: (tag) => new FakeNode(tag, null, document),
		createElementNS: (namespaceURI, tag) => {
			if (namespaceURI !== SVG_NS) throw new Error(`Unexpected SVG namespace: ${namespaceURI}`);
			return new FakeNode(tag, namespaceURI, document);
		},
	};
	Object.defineProperty(document, 'write', {
		configurable: true,
		get() {
			throw new Error('document.write was read; the chart kit must never inject markup.');
		},
	});
	return document;
};

const loadCharts = () => {
	const document = createDocument();
	const context = { document, window: {} };
	vm.runInNewContext(SOURCE, context, { filename: 'admin-charts.js' });
	return { document, charts: context.window.CabrosAdminCharts };
};

const walk = (node, visit) => {
	visit(node);
	Array.from(node.children || []).forEach((child) => walk(child, visit));
};

const byTag = (root, tagName) => {
	const matches = [];
	walk(root, (node) => {
		if (node.tagName === tagName.toUpperCase()) matches.push(node);
	});
	return matches;
};

const svgOf = (root) => {
	const found = [];
	walk(root, (node) => {
		if (node.namespaceURI === SVG_NS && node.tagName === 'SVG') found.push(node);
	});
	return found[0];
};

const classesOf = (node) => {
	const raw = typeof node.getAttribute === 'function'
		? node.getAttribute('class')
		: (typeof node.className === 'string' ? node.className : '');
	return String(raw || '').split(/\s+/).filter(Boolean);
};

const viewBoxOf = (root) => {
	const box = String(svgOf(root).getAttribute('viewBox') || '').split(/\s+/).map(Number);
	return { width: box[2], height: box[3] };
};

// A `display: table` box resolves its used width to max(specified, min-content), so the class
// must never land on one: an absolutely positioned table sized by its content widens the page.
const tablesWithVisuallyHidden = (root) => byTag(root, 'table')
	.filter((table) => classesOf(table).includes('visually-hidden'));

const textBoxes = (root) => byTag(root, 'text').map((text) => ({
	text: text.textContent,
	x: Number(text.getAttribute('x')),
	anchor: text.getAttribute('text-anchor'),
	fontSize: classesOf(text).includes('chart-category-text') ? 12 : 11,
}));

// Every emitted attribute must be a real coordinate, never NaN/Infinity/undefined.
const expectNoBrokenNumbers = (root) => {
	walk(root, (node) => {
		Object.entries(node.attributes).forEach(([name, value]) => {
			expect(value).not.toMatch(/NaN|Infinity|undefined|null/);
			expect(name).not.toBe('undefined');
		});
	});
};

const tableRows = (root) => byTag(root, 'tr').slice(1).map((row) => byTag(row, 'td').map((cell) => cell.textContent));

describe('admin chart primitives', () => {
	let charts;
	let doc;

	beforeEach(() => {
		({ charts, document: doc } = loadCharts());
	});

	describe('module surface', () => {
		const documentedExports = [
			'sparkline',
			'lineChart',
			'barChart',
			'groupedBarChart',
			'donutChart',
			'equityChart',
			'drawdownChart',
			'columnChart',
			'createLiveChart',
		];

		it('exposes all documented render functions on the browser global', () => {
			documentedExports.forEach((name) => {
				expect(typeof charts[name]).toBe('function');
			});
			expect(charts.SERIES_SLOTS).toBe(6);
			expect(charts.DEFAULT_EMPTY_TEXT).toBeTruthy();
		});

		it('is also requireable as a CommonJS module for node-side assertions', () => {
			const required = require('../../src/admin/admin-charts');
			documentedExports.forEach((name) => {
				expect(typeof required[name]).toBe('function');
			});
		});
	});

	describe('sparkline', () => {
		it('renders an inline SVG whose aria-label states the finding in words', () => {
			const node = charts.sparkline([10, 31, 12], { label: 'Alerts per hour' });
			const svg = svgOf(node);

			expect(svg.getAttribute('role')).toBe('img');
			expect(svg.getAttribute('aria-label')).toBe('Alerts per hour. 3 points, high 31, low 10, latest 12.');
			expect(byTag(node, 'polyline')).toHaveLength(1);
			expect(byTag(node, 'circle')).toHaveLength(3);
			expectNoBrokenNumbers(node);
		});

		it('ships an equivalent visually hidden data table with the same numbers', () => {
			const node = charts.sparkline([10, 31, 12], { label: 'Alerts per hour' });
			const table = byTag(node, 'table')[0];
			const holder = table.parentNode;

			expect(classesOf(table)).toEqual(expect.arrayContaining(['chart-data-table']));
			expect(classesOf(holder)).toEqual(expect.arrayContaining(['visually-hidden']));
			expect(holder.tagName).not.toBe('TABLE');
			expect(byTag(table, 'caption')[0].textContent).toBe('Alerts per hour values');
			expect(tableRows(table)).toEqual([['1', '10'], ['2', '31'], ['3', '12']]);
		});

		it('keeps the hidden table inside the holder so it is still exposed to assistive tech', () => {
			const node = charts.sparkline([10, 31, 12], { label: 'Alerts per hour' });
			const holder = node.children[1];
			const table = byTag(holder, 'table');

			expect(classesOf(holder)).toEqual(expect.arrayContaining(['visually-hidden']));
			expect(table).toHaveLength(1);
			expect(byTag(table[0], 'tr')).toHaveLength(4);
			expect(byTag(table[0], 'caption')).toHaveLength(1);
		});

		it('honours a custom value formatter in both the label and the table', () => {
			const node = charts.sparkline([0.5, 0.75], { label: 'Win rate', formatValue: (value) => `${Math.round(value * 100)}%` });

			expect(svgOf(node).getAttribute('aria-label')).toContain('high 75%, low 50%');
			expect(tableRows(node)[0]).toEqual(['1', '50%']);
		});

		it('renders a single point as one dot instead of an invisible polyline', () => {
			const node = charts.sparkline([42], { label: 'Only sample' });
			const svg = svgOf(node);

			expect(byTag(node, 'polyline')).toHaveLength(0);
			expect(byTag(node, 'circle')).toHaveLength(1);
			expect(svg.getAttribute('aria-label')).toBe('Only sample. 1 point, high 42, low 42, latest 42.');
			expectNoBrokenNumbers(node);
		});

		it('centres a flat series instead of dividing by a zero range', () => {
			const node = charts.sparkline([7, 7, 7], { label: 'Flat' });
			const circles = byTag(node, 'circle');
			const yPositions = circles.map((circle) => circle.getAttribute('cy'));

			expect(new Set(yPositions).size).toBe(1);
			expectNoBrokenNumbers(node);
		});

		it('breaks the line into separate runs around non-finite samples', () => {
			const node = charts.sparkline([1, Number.NaN, 3, 4], { label: 'Gappy' });

			expect(byTag(node, 'polyline')).toHaveLength(1);
			expect(byTag(node, 'circle')).toHaveLength(3);
			expect(svgOf(node).getAttribute('aria-label')).toContain('high 4');
			expect(tableRows(node)).toEqual([['1', '1'], ['2', '—'], ['3', '3'], ['4', '4']]);
			expectNoBrokenNumbers(node);
		});

		it('handles a series long enough to overflow a spread call stack', () => {
			const long = Array.from({ length: 200000 }, (unused, index) => index % 977);
			const node = charts.sparkline(long, { label: 'Long' });

			expect(byTag(node, 'circle')).toHaveLength(long.length);
			expectNoBrokenNumbers(node);
		});

		it('accepts negative values', () => {
			const node = charts.sparkline([-5, 5], { label: 'PnL' });

			expect(svgOf(node).getAttribute('aria-label')).toContain('high 5, low -5');
			expectNoBrokenNumbers(node);
		});
	});

	describe('lineChart', () => {
		const series = [
			{ label: 'Alerts', points: [{ hour: '13:00', count: 12 }, { hour: '14:00', count: 31 }, { hour: '15:00', count: 9 }] },
			{ label: 'Rejects', points: [{ hour: '13:00', count: 4 }, { hour: '14:00', count: 2 }, { hour: '15:00', count: 6 }] },
		];

		it('renders one polyline per series with adjacent-distinct series classes', () => {
			const node = charts.lineChart(series, { label: 'Alerts per hour', xKey: 'hour', yKey: 'count' });
			const lines = byTag(node, 'polyline');

			expect(lines).toHaveLength(2);
			expect(classesOf(lines[0])).toEqual(expect.arrayContaining(['chart-series-1']));
			expect(classesOf(lines[1])).toEqual(expect.arrayContaining(['chart-series-2']));
			expect(classesOf(lines[0])).not.toEqual(classesOf(lines[1]));
			expectNoBrokenNumbers(node);
		});

		it('states the time range and the peak hour in the aria-label', () => {
			const node = charts.lineChart(series, { label: 'Alerts per hour', xKey: 'hour', yKey: 'count' });
			const ariaLabel = svgOf(node).getAttribute('aria-label');

			expect(ariaLabel).toContain('Alerts per hour, from 13:00 to 15:00, 3 points.');
			expect(ariaLabel).toContain('Alerts: high 31 at 14:00, low 9 at 15:00.');
			expect(ariaLabel).toContain('Rejects: high 6 at 15:00, low 2 at 14:00.');
		});

		it('labels the x axis from xKey and keeps grid lines separate from data ink', () => {
			const node = charts.lineChart(series, { label: 'Alerts per hour', xKey: 'hour', yKey: 'count' });
			const axisLabels = byTag(node, 'text').map((text) => text.textContent);

			expect(axisLabels).toEqual(expect.arrayContaining(['13:00', '15:00']));
			expect(byTag(node, 'line').filter((line) => classesOf(line).includes('chart-grid-line')).length).toBeGreaterThan(0);
		});

		it('ships a data disclosure carrying the same numbers for every series point', () => {
			const node = charts.lineChart(series, { label: 'Alerts per hour', xKey: 'hour', yKey: 'count' });
			const details = byTag(node, 'details')[0];

			expect(byTag(details, 'summary')[0].textContent).toBe('Show data');
			expect(byTag(details, 'th').map((cell) => cell.textContent)).toEqual(['Series', 'hour', 'count']);
			expect(tableRows(details)).toEqual([
				['Alerts', '13:00', '12'],
				['Alerts', '14:00', '31'],
				['Alerts', '15:00', '9'],
				['Rejects', '13:00', '4'],
				['Rejects', '14:00', '2'],
				['Rejects', '15:00', '6'],
			]);
		});

		it('accepts a bare array of numbers per series without an xKey', () => {
			const node = charts.lineChart([{ label: 'Equity', values: [100, 140, 120] }], { label: 'Equity curve' });
			const headers = byTag(byTag(node, 'details')[0], 'th').map((cell) => cell.textContent);

			expect(headers).toEqual(['Series', 'Point', 'Value']);
			expect(byTag(node, 'polyline')).toHaveLength(1);
			expectNoBrokenNumbers(node);
		});

		it('handles a single point and a flat series without NaN geometry', () => {
			expect(() => charts.lineChart([{ label: 'One', points: [{ x: 1, y: 5 }] }], { xKey: 'x', yKey: 'y' })).not.toThrow();
			const flat = charts.lineChart([{ label: 'Flat', points: [{ x: 1, y: 4 }, { x: 2, y: 4 }] }], { xKey: 'x', yKey: 'y' });

			const circles = byTag(flat, 'circle');
			expect(new Set(circles.map((circle) => circle.getAttribute('cy'))).size).toBe(1);
			expectNoBrokenNumbers(flat);
		});

		it('plots negative values against a zero-anchored domain', () => {
			const node = charts.lineChart([{ label: 'PnL', points: [{ x: 1, y: -10 }, { x: 2, y: 20 }] }], { xKey: 'x', yKey: 'y' });

			expect(svgOf(node).getAttribute('aria-label')).toContain('high 20 at 2, low -10 at 1');
			expectNoBrokenNumbers(node);
		});

		it('skips non-finite samples instead of emitting a NaN coordinate', () => {
			const node = charts.lineChart([{ label: 'Gap', points: [{ x: 1, y: 3 }, { x: 2, y: undefined }, { x: 3, y: 5 }] }], { xKey: 'x', yKey: 'y' });

			expect(byTag(node, 'polyline')).toHaveLength(0);
			expect(byTag(node, 'circle')).toHaveLength(2);
			expect(tableRows(byTag(node, 'details')[0])).toEqual([
				['Gap', '1', '3'],
				['Gap', '2', '—'],
				['Gap', '3', '5'],
			]);
			expectNoBrokenNumbers(node);
		});

		it('widens the left gutter for a verbose y formatter so the tick text still fits inside it', () => {
			const gutterFor = (points, formatY) => {
				const node = charts.lineChart([{ label: 'Alerts', points }], { xKey: 'hour', yKey: 'count', formatY });
				const ticks = textBoxes(node).filter((item) => item.anchor === 'end');
				const gridStart = Number(byTag(node, 'line').find((line) => classesOf(line).includes('chart-grid-line')).getAttribute('x1'));
				const widest = Math.max(...ticks.map((item) => item.text.length * item.fontSize * 0.6));

				expect(widest).toBeLessThanOrEqual(gridStart - 8);
				return gridStart;
			};
			const small = [{ hour: '13:00', count: 3 }, { hour: '14:00', count: 42 }];
			const large = [{ hour: '13:00', count: 1234567 }, { hour: '14:00', count: 42 }];

			expect(gutterFor(small, (value) => String(value))).toBe(56);
			expect(gutterFor(large, (value) => `${value.toLocaleString('en-US')} alerts`)).toBeGreaterThan(56);
		});

		it('keeps every painted label inside the viewBox for a verbose y formatter', () => {
			const node = charts.lineChart([{ label: 'Alerts', points: [{ hour: '13:00', count: 1234567 }] }], {
				xKey: 'hour',
				yKey: 'count',
				formatY: (value) => `${value.toLocaleString('en-US')} alerts`,
			});
			const { width } = viewBoxOf(node);

			textBoxes(node).forEach((item) => {
				const estimatedWidth = item.text.length * item.fontSize * 0.6;
				const from = item.anchor === 'end' ? item.x - estimatedWidth : item.x - estimatedWidth / 2;

				expect(from).toBeGreaterThanOrEqual(0);
			});
			expect(viewBoxOf(node).width).toBe(width);
			expectNoBrokenNumbers(node);
		});
	});

	describe('barChart', () => {
		it('groups success and failure bars per bucket and exposes both in the data table', () => {
			const node = charts.groupedBarChart([{ label: '2026-11-01', success: 2, failure: 1 }], {
				label: 'Deliveries by time', keys: ['success', 'failure'],
			});
			const bars = byTag(node, 'rect');
			expect(bars).toHaveLength(2);
			expect(classesOf(bars[0])).toContain('chart-series-1');
			expect(classesOf(bars[1])).toContain('chart-series-2');
			expect(Number(bars[0].getAttribute('width'))).toBeGreaterThan(Number(bars[1].getAttribute('width')));
			expect(byTag(node, 'table')[0].textContent).toContain('2026-11-01');
			expect(byTag(node, 'table')[0].textContent).toContain('successfailure');
			expect(svgOf(node).getAttribute('aria-label')).toContain('success');
			expectNoBrokenNumbers(node);
		});

		it('keeps a real ISO bucket label inside the grouped chart viewport', () => {
			const node = charts.groupedBarChart([{ label: '2026-11-01T00:00:00.000Z', success: 2, failure: 1 }], { keys: ['success', 'failure'] });
			const label = textBoxes(node).find((box) => box.text === '2026-11-01T00:00:00.000Z');
			expect(label.x - label.text.length * label.fontSize * 0.6).toBeGreaterThanOrEqual(0);
		});
		const categories = [
			{ label: 'BTCUSDT', alerts: 42 },
			{ label: 'ETHUSDT', alerts: 17 },
			{ label: 'SOLUSDT', alerts: 8 },
		];

		it('renders horizontal bars, category labels and value labels', () => {
			const node = charts.barChart(categories, { label: 'Alerts by symbol', valueKey: 'alerts' });
			const bars = byTag(node, 'rect');
			const labels = byTag(node, 'text').map((text) => text.textContent);

			expect(bars).toHaveLength(3);
			expect(classesOf(bars[0])).toEqual(expect.arrayContaining(['chart-bar-positive']));
			expect(labels).toEqual(expect.arrayContaining(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', '42', '17', '8']));
			expect(svgOf(node).getAttribute('role')).toBe('img');
			expect(svgOf(node).getAttribute('aria-label')).toContain('Alerts by symbol. 3 categories, high 42 at BTCUSDT, low 8 at SOLUSDT.');
		});

		it('falls back to a positional label when a category carries no name field', () => {
			const node = charts.barChart([{ alerts: 4 }, { alerts: 9 }], { valueKey: 'alerts' });
			const categoryLabels = byTag(node, 'text')
				.filter((text) => classesOf(text).includes('chart-category-text'))
				.map((text) => text.textContent);

			expect(categoryLabels).toEqual(['Category 1', 'Category 2']);
		});

		it('grows each bar from a shared zero baseline so widths are comparable', () => {
			const node = charts.barChart(categories, { valueKey: 'alerts' });
			const bars = byTag(node, 'rect');
			const widths = bars.map((bar) => Number(bar.getAttribute('width')));

			expect(widths[0]).toBeGreaterThan(widths[1]);
			expect(widths[1]).toBeGreaterThan(widths[2]);
			expect(new Set(bars.map((bar) => bar.getAttribute('x'))).size).toBe(1);
		});

		it('draws negative categories left of the zero line', () => {
			const node = charts.barChart([{ label: 'Loss', value: -30 }, { label: 'Win', value: 60 }], { valueKey: 'value' });
			const bars = byTag(node, 'rect');
			const zero = Number(bars[0].getAttribute('x')) + Number(bars[0].getAttribute('width'));

			expect(classesOf(bars[0])).toEqual(expect.arrayContaining(['chart-bar-negative']));
			expect(classesOf(bars[1])).toEqual(expect.arrayContaining(['chart-bar-positive']));
			expect(Number(bars[0].getAttribute('x'))).toBeLessThan(zero);
			expect(Number(bars[1].getAttribute('x'))).toBe(zero);
			expect(Number(bars[1].getAttribute('width'))).toBeGreaterThan(Number(bars[0].getAttribute('width')));
			expectNoBrokenNumbers(node);
		});

		it('renders a zero-length bar for an all-zero breakdown', () => {
			const node = charts.barChart([{ label: 'A', value: 0 }, { label: 'B', value: 0 }], { valueKey: 'value' });

			expect(byTag(node, 'rect').map((bar) => bar.getAttribute('width'))).toEqual(['0', '0']);
			expect(tableRows(byTag(node, 'details')[0])).toEqual([['A', '0'], ['B', '0']]);
			expectNoBrokenNumbers(node);
		});

		it('marks a non-finite category as missing instead of dropping it', () => {
			const node = charts.barChart([{ label: 'Known', value: 5 }, { label: 'Unknown', value: 'nope' }], { valueKey: 'value' });

			expect(byTag(node, 'rect')).toHaveLength(1);
			expect(byTag(node, 'text').map((text) => text.textContent)).toEqual(expect.arrayContaining(['—']));
			expect(tableRows(byTag(node, 'details')[0])).toEqual([['Known', '5'], ['Unknown', '—']]);
			expectNoBrokenNumbers(node);
		});

		it('treats a bare number array as values under positional labels', () => {
			const node = charts.barChart([5, 12, 3], { formatValue: (value) => `${value} alerts` });
			const categoryLabels = byTag(node, 'text')
				.filter((text) => classesOf(text).includes('chart-category-text'))
				.map((text) => text.textContent);

			expect(categoryLabels).toEqual(['Category 1', 'Category 2', 'Category 3']);
			expect(byTag(node, 'text').map((text) => text.textContent)).toEqual(expect.arrayContaining(['5 alerts', '12 alerts', '3 alerts']));
			expect(tableRows(byTag(node, 'details')[0])).toEqual([
				['Category 1', '5 alerts'],
				['Category 2', '12 alerts'],
				['Category 3', '3 alerts'],
			]);
			expectNoBrokenNumbers(node);
		});

		it('treats bare strings as unvalued labels so no bar invents a magnitude', () => {
			const node = charts.barChart(['BTCUSDT', 'ETHUSDT'], { valueKey: 'value' });
			const labels = byTag(node, 'text').map((text) => text.textContent);

			expect(labels).toEqual(expect.arrayContaining(['BTCUSDT', 'ETHUSDT', '—']));
			expect(byTag(node, 'rect')).toHaveLength(0);
			expect(tableRows(byTag(node, 'details')[0])).toEqual([['BTCUSDT', '—'], ['ETHUSDT', '—']]);
		});

		it('widens the left gutter for a long category label instead of painting it outside the figure', () => {
			const long = 'BINANCE:BTCUSDT-PERP-ALPHA-EXTREME';
			const node = charts.barChart([{ label: long, value: 5 }], { valueKey: 'value' });
			const { width } = viewBoxOf(node);
			const painted = textBoxes(node).find((item) => item.text.startsWith('BINANCE'));
			const estimatedWidth = painted.text.length * painted.fontSize * 0.6;

			expect(painted.anchor).toBe('end');
			expect(painted.x - estimatedWidth).toBeGreaterThan(0);
			expect(painted.x).toBeLessThan(width);
		});

		it('truncates an over-long category label on the graphic but keeps the full name in the table and aria-label', () => {
			const long = 'BINANCE:BTCUSDT-PERP-ALPHA-EXTREME';
			const node = charts.barChart([{ label: long, value: 5 }], { valueKey: 'value' });
			const painted = textBoxes(node).find((item) => item.anchor === 'end');

			expect(painted.text.length).toBeLessThan(long.length);
			expect(painted.text.endsWith('…')).toBe(true);
			expect(tableRows(byTag(node, 'details')[0])).toEqual([[long, '5']]);
			expect(svgOf(node).getAttribute('aria-label')).toContain(long);
		});

		it('grows the left gutter with the longest label and leaves short-label charts untouched', () => {
			const gutterFor = (label) => textBoxes(charts.barChart([{ label, value: 5 }], { valueKey: 'value' }))
				.find((item) => item.anchor === 'end').x;

			expect(gutterFor('BTCUSDT')).toBe(140);
			expect(gutterFor('BINANCE:BTCUSDT-PERP-ALPHA-EXTREME')).toBeGreaterThan(140);
		});

		it('widens the right gutter for a verbose value formatter so value labels stay inside', () => {
			const node = charts.barChart(
				[{ label: 'A', value: 1234567 }],
				{ valueKey: 'value', formatValue: (value) => `${value.toLocaleString('en-US')} alerts` },
			);
			const { width } = viewBoxOf(node);
			const painted = textBoxes(node).find((item) => item.text === '1,234,567 alerts' && item.anchor === 'start');

			expect(painted.x + painted.text.length * painted.fontSize * 0.6).toBeLessThan(width);
		});

		it('keeps a negative bar value label clear of its category name on the shared baseline', () => {
			const node = charts.barChart([
				{ label: 'FX_IDC:USDCLP(D)', value: -42 },
				{ label: 'BINANCE:BTCUSDT', value: 9 },
			], { valueKey: 'value', formatValue: (value) => `${value} alerts` });
			const boxes = textBoxes(node);
			const extent = (item) => {
				const w = item.text.length * item.fontSize * 0.6;

				return item.anchor === 'end' ? [item.x - w, item.x] : [item.x, item.x + w];
			};
			const names = boxes.filter((item) => item.text.endsWith('D)') || item.text === 'BINANCE:BTCUSDT');
			const negativeValue = boxes.find((item) => item.text === '-42 alerts');

			expect(negativeValue.anchor).toBe('end');
			const [nameLeft, nameRight] = extent(names[0]);
			const [valueLeft] = extent(negativeValue);
			expect(valueLeft).toBeGreaterThan(nameRight);
			expect(nameLeft).toBeGreaterThan(0);
		});

		it('keeps every painted label inside the viewBox for negatives, missing values and long names', () => {
			const node = charts.barChart([
				{ label: 'BINANCE:BTCUSDT-PERP-ALPHA-EXTREME', value: -1234567 },
				{ label: 'Missing', value: 'nope' },
				{ label: 'Zero', value: 0 },
			], { valueKey: 'value', formatValue: (value) => String(value) });
			const { width } = viewBoxOf(node);

			textBoxes(node).forEach((item) => {
				const estimatedWidth = item.text.length * item.fontSize * 0.6;
				const [from, to] = item.anchor === 'end'
					? [item.x - estimatedWidth, item.x]
					: item.anchor === 'middle'
						? [item.x - estimatedWidth / 2, item.x + estimatedWidth / 2]
						: [item.x, item.x + estimatedWidth];
				expect(from).toBeGreaterThanOrEqual(0);
				expect(to).toBeLessThanOrEqual(width);
			});
			expectNoBrokenNumbers(node);
		});
	});

	describe('donutChart', () => {
		it('renders arc slices, a total and a legend with matching shares', () => {
			const node = charts.donutChart([
				{ label: 'Delivered', value: 78 },
				{ label: 'Failed', value: 22 },
			], { label: 'Delivery outcome' });
			const slices = byTag(node, 'circle').filter((circle) => classesOf(circle).includes('chart-donut-slice'));

			expect(slices.map((slice) => slice.getAttribute('stroke-dasharray'))).toEqual(['78 22', '22 78']);
			expect(classesOf(slices[0])).toEqual(expect.arrayContaining(['chart-series-1']));
			expect(classesOf(slices[1])).toEqual(expect.arrayContaining(['chart-series-2']));
			expect(byTag(node, 'text').map((text) => text.textContent)).toEqual(expect.arrayContaining(['100', 'Delivery outcome']));
			expect(svgOf(node).getAttribute('aria-label')).toBe(
				'Delivery outcome. 2 slices, total 100. Delivered 78 (78.0%), Failed 22 (22.0%).',
			);
		});

		it('ships a legend and a data table with the same shares', () => {
			const node = charts.donutChart([
				{ label: 'Up', value: 3 },
				{ label: 'Down', value: 1 },
			], { label: 'Direction' });
			const legend = byTag(node, 'li').map((item) => item.textContent);

			expect(legend).toEqual(['Up3 · 75.0%', 'Down1 · 25.0%']);
			expect(tableRows(byTag(node, 'details')[0])).toEqual([['Up', '3', '75.0%'], ['Down', '1', '25.0%']]);
		});

		it('renders no arc and 0% shares for a zero total instead of dividing by zero', () => {
			const node = charts.donutChart([
				{ label: 'Queued', value: 0 },
				{ label: 'Failed', value: 0 },
			], { label: 'Queue' });

			expect(byTag(node, 'circle').filter((circle) => classesOf(circle).includes('chart-donut-slice'))).toHaveLength(0);
			expect(svgOf(node).getAttribute('aria-label')).toContain('total 0');
			expect(tableRows(byTag(node, 'details')[0])).toEqual([['Queued', '0', '0.0%'], ['Failed', '0', '0.0%']]);
			expectNoBrokenNumbers(node);
		});

		it('excludes negative shares from the arc but keeps them visible and labelled', () => {
			const node = charts.donutChart([
				{ label: 'Up', value: 10 },
				{ label: 'Reversal', value: -4 },
			], { label: 'Direction' });
			const slices = byTag(node, 'circle').filter((circle) => classesOf(circle).includes('chart-donut-slice'));

			expect(slices).toHaveLength(1);
			expect(slices[0].getAttribute('stroke-dasharray')).toBe('100 0');
			expect(svgOf(node).getAttribute('aria-label')).toContain('Reversal -4 (0.0%)');
			expect(tableRows(byTag(node, 'details')[0])).toEqual([['Up', '10', '100.0%'], ['Reversal', '-4', '0.0%']]);
			expectNoBrokenNumbers(node);
		});

		it('wraps series colours after six slices so adjacent slices differ', () => {
			const node = charts.donutChart(
				Array.from({ length: 8 }, (unused, index) => ({ label: `S${index + 1}`, value: index + 1 })),
				{ label: 'Many' },
			);
			const swatches = byTag(node, 'span').filter((span) => classesOf(span).includes('chart-legend-swatch'));

			expect(swatches.map((swatch) => classesOf(swatch).filter((name) => name.startsWith('chart-series-'))[0])).toEqual([
				'chart-series-1', 'chart-series-2', 'chart-series-3', 'chart-series-4',
				'chart-series-5', 'chart-series-6', 'chart-series-1', 'chart-series-2',
			]);
			expectNoBrokenNumbers(node);
		});
	});

	describe('equityChart', () => {
		it('bounds long equity and drawdown labels without losing table values', () => {
			const label = 'very-long-bucket-'.repeat(20);
			for (const render of [charts.equityChart, charts.drawdownChart]) {
				const chart = render([{ date: label, value: 10 }]);
				const { width } = viewBoxOf(chart);
				for (const item of textBoxes(chart)) {
					const size = item.text.length * item.fontSize * 0.6;
					const left = item.anchor === 'end' ? item.x - size : item.anchor === 'middle' ? item.x - size / 2 : item.x;
					const right = item.anchor === 'end' ? item.x : item.anchor === 'middle' ? item.x + size / 2 : item.x + size;
					expect(left).toBeGreaterThanOrEqual(0);
					expect(right).toBeLessThanOrEqual(width);
				}
				expect(tableRows(chart)[0][0]).toBe(label);
			}
		});

		it('reserves enough space for wide glyphs in axis labels', () => {
			const chart = charts.equityChart([{ date: 'W'.repeat(400), value: 10 }]);
			const label = textBoxes(chart).find((item) => item.text.startsWith('WWW'));
			const estimatedWidth = label.text.length * label.fontSize * 1.2;
			expect(label.x - estimatedWidth / 2).toBeGreaterThanOrEqual(0);
			expect(label.x + estimatedWidth / 2).toBeLessThanOrEqual(viewBoxOf(chart).width);
		});
		const byClass = (root, cls) => {
			const matches = [];
			walk(root, (node) => {
				if (classesOf(node).includes(cls)) matches.push(node);
			});
			return matches;
		};

		it('splits area fills at zero with linear interpolation for mixed positive/negative curves', () => {
			const node = charts.equityChart([
				{ date: '2026-01-01', cumulativePnl: -10 },
				{ date: '2026-01-02', cumulativePnl: 10 },
				{ date: '2026-01-03', cumulativePnl: -10 },
			], { label: 'Cumulative P&L' });

			const posAreas = byClass(node, 'chart-area-positive');
			const negAreas = byClass(node, 'chart-area-negative');
			const lines = byClass(node, 'chart-equity-line');
			const zeroLine = byClass(node, 'chart-zero-line');

			expect(zeroLine).toHaveLength(1);
			expect(lines).toHaveLength(1);
			expect(posAreas).toHaveLength(1);
			expect(negAreas).toHaveLength(2);
			// Crossings occur halfway between point 0->1 and 1->2; verify y0 matches zeroLine y1.
			const y0 = zeroLine[0].getAttribute('y1');
			expect(posAreas[0].getAttribute('d')).toContain(`,${y0}`);
			expect(negAreas[0].getAttribute('d')).toContain(`,${y0}`);
			expect(svgOf(node).getAttribute('aria-label')).toContain('Cumulative P&L');
			expect(tableRows(byTag(node, 'details')[0])).toEqual([
				['2026-01-01', '-10'],
				['2026-01-02', '10'],
				['2026-01-03', '-10'],
			]);
			expectNoBrokenNumbers(node);
		});

		it('renders only positive area for all-positive series and only negative area for all-negative series', () => {
			const pos = charts.equityChart([{ x: 'D1', y: 10 }, { x: 'D2', y: 25 }], { xKey: 'x', yKey: 'y' });
			expect(byClass(pos, 'chart-area-positive')).toHaveLength(1);
			expect(byClass(pos, 'chart-area-negative')).toHaveLength(0);
			expectNoBrokenNumbers(pos);

			const neg = charts.equityChart([{ x: 'D1', y: -15 }, { x: 'D2', y: -5 }], { xKey: 'x', yKey: 'y' });
			expect(byClass(neg, 'chart-area-positive')).toHaveLength(0);
			expect(byClass(neg, 'chart-area-negative')).toHaveLength(1);
			expectNoBrokenNumbers(neg);
		});

		it('handles flat zero, single point, numeric array, and non-finite gaps without NaN geometry', () => {
			const flatZero = charts.equityChart([0, 0, 0], { label: 'Flat Zero' });
			expect(byClass(flatZero, 'chart-zero-line')).toHaveLength(1);
			expect(byClass(flatZero, 'chart-area-positive')).toHaveLength(0);
			expect(byClass(flatZero, 'chart-area-negative')).toHaveLength(0);
			expectNoBrokenNumbers(flatZero);

			const single = charts.equityChart([{ label: 'Only', value: 42 }]);
			expect(byClass(single, 'chart-zero-line')).toHaveLength(1);
			expect(byClass(single, 'chart-equity-point')).toHaveLength(1);
			expect(byTag(single, 'circle').filter((c) => classesOf(c).includes('chart-equity-point'))).toHaveLength(1);
			expectNoBrokenNumbers(single);

			const gappy = charts.equityChart([
				{ date: 'D1', cumulativePnl: 10 },
				{ date: 'D2', cumulativePnl: Number.NaN },
				{ date: 'D3', cumulativePnl: 20 },
				{ date: 'D4', cumulativePnl: 30 },
			]);
			expect(byClass(gappy, 'chart-equity-line')).toHaveLength(1);
			expect(byClass(gappy, 'chart-equity-point')).toHaveLength(1);
			expect(tableRows(byTag(gappy, 'details')[0])).toEqual([
				['D1', '10'],
				['D2', '—'],
				['D3', '20'],
				['D4', '30'],
			]);
			expectNoBrokenNumbers(gappy);
		});
	});

	describe('drawdownChart', () => {
		const byClass = (root, cls) => {
			const matches = [];
			walk(root, (node) => {
				if (classesOf(node).includes(cls)) matches.push(node);
			});
			return matches;
		};

		it('computes peak-to-trough drawdown from cumulative equity starting with peak 0', () => {
			const node = charts.drawdownChart([
				{ date: 'D1', cumulativePnl: 100 },
				{ date: 'D2', cumulativePnl: 120 },
				{ date: 'D3', cumulativePnl: 90 },
				{ date: 'D4', cumulativePnl: 110 },
				{ date: 'D5', cumulativePnl: 130 },
			], { label: 'Account drawdown' });

			const zeroLine = byClass(node, 'chart-zero-line')[0];
			expect(Number(zeroLine.getAttribute('y1'))).toBe(16);
			expect(byClass(node, 'chart-drawdown-area')).toHaveLength(1);
			expect(byClass(node, 'chart-drawdown-line')).toHaveLength(1);
			expect(svgOf(node).getAttribute('aria-label')).toContain('-30');
			expect(tableRows(byTag(node, 'details')[0])).toEqual([
				['D1', '0', '100', '100'],
				['D2', '0', '120', '120'],
				['D3', '-30', '120', '90'],
				['D4', '-10', '120', '110'],
				['D5', '0', '130', '130'],
			]);
			expectNoBrokenNumbers(node);
		});

		it('handles negative start, rising-only equity, precomputed mode, and non-finite gaps', () => {
			const negStart = charts.drawdownChart([-25, -10, 15]);
			expect(tableRows(byTag(negStart, 'details')[0])).toEqual([
				['1', '-25', '0', '-25'],
				['2', '-10', '0', '-10'],
				['3', '0', '15', '15'],
			]);
			expectNoBrokenNumbers(negStart);

			const rising = charts.drawdownChart([10, 20, 30]);
			expect(Number(byClass(rising, 'chart-zero-line')[0].getAttribute('y1'))).toBe(16);
			expectNoBrokenNumbers(rising);

			const precomputed = charts.drawdownChart([
				{ date: 'D1', drawdown: -5 },
				{ date: 'D2', drawdown: -20 },
				{ date: 'D3', drawdown: 0 },
			], { yKey: 'drawdown', precomputed: true });
			expect(tableRows(byTag(precomputed, 'details')[0])).toEqual([
				['D1', '-5'],
				['D2', '-20'],
				['D3', '0'],
			]);
			expectNoBrokenNumbers(precomputed);

			const singleDd = charts.drawdownChart([{ date: 'D1', cumulativePnl: 10 }]);
			expect(byClass(singleDd, 'chart-drawdown-point')).toHaveLength(1);
			expectNoBrokenNumbers(singleDd);

			const precomputedPos = charts.drawdownChart([
				{ date: 'D1', drawdown: 5 },
				{ date: 'D2', drawdown: -10 },
			], { yKey: 'drawdown', precomputed: true });
			const ddCircles = byClass(precomputedPos, 'chart-drawdown-point');
			expect(ddCircles).toHaveLength(0);
			expect(byClass(precomputedPos, 'chart-drawdown-line')).toHaveLength(1);
			expectNoBrokenNumbers(precomputedPos);

			const gappy = charts.drawdownChart([
				{ date: 'D1', value: 10 },
				{ date: 'D2', value: null },
				{ date: 'D3', value: 5 },
				{ date: 'D4', value: 2 },
			]);
			expect(byClass(gappy, 'chart-drawdown-line')).toHaveLength(1);
			expect(byClass(gappy, 'chart-drawdown-point')).toHaveLength(1);
			expectNoBrokenNumbers(gappy);
		});
	});

	describe('columnChart', () => {
		it('keeps long bucket labels inside the viewBox while preserving table values', () => {
			const label = 'very-long-bucket-'.repeat(20);
			for (const rows of [[{ date: label, realizedPnl: 1 }], [{ date: label, realizedPnl: 1 }, { date: label, realizedPnl: 2 }]]) {
				const chart = charts.columnChart(rows);
				const { width } = viewBoxOf(chart);
				for (const item of textBoxes(chart)) {
					const size = item.text.length * item.fontSize * 0.6;
					const left = item.anchor === 'end' ? item.x - size : item.anchor === 'middle' ? item.x - size / 2 : item.x;
					const right = item.anchor === 'end' ? item.x : item.anchor === 'middle' ? item.x + size / 2 : item.x + size;
					expect(left).toBeGreaterThanOrEqual(0);
					expect(right).toBeLessThanOrEqual(width);
				}
				expect(tableRows(chart)[0][0]).toBe(label);
			}
		});
		const byClass = (root, cls) => {
			const matches = [];
			walk(root, (node) => {
				if (classesOf(node).includes(cls)) matches.push(node);
			});
			return matches;
		};

		it('anchors positive and negative columns at zero with start/mid/end x labels', () => {
			const node = charts.columnChart([
				{ date: 'D1', realizedPnl: 40 },
				{ date: 'D2', realizedPnl: -20 },
				{ date: 'D3', realizedPnl: 15 },
			], { label: 'Daily Realized P&L' });

			const svg = svgOf(node);
			expect(classesOf(svg)).toContain('chart-column-svg');
			const zeroLine = byClass(node, 'chart-zero-line')[0];
			const yZero = Number(zeroLine.getAttribute('y1'));
			const posCols = byClass(node, 'chart-column-positive');
			const negCols = byClass(node, 'chart-column-negative');

			expect(posCols).toHaveLength(2);
			expect(negCols).toHaveLength(1);
			expect(Number(posCols[0].getAttribute('y')) + Number(posCols[0].getAttribute('height'))).toBeCloseTo(yZero, 1);
			expect(Number(negCols[0].getAttribute('y'))).toBeCloseTo(yZero, 1);
			expect(byTag(node, 'text').map((t) => t.textContent)).toEqual(expect.arrayContaining(['D1', 'D2', 'D3']));
			expectNoBrokenNumbers(node);
		});

		it('handles single bucket, all-zero, and non-finite buckets without broken numbers', () => {
			const single = charts.columnChart([{ label: 'Only', value: -12 }]);
			expect(byClass(single, 'chart-column-negative')).toHaveLength(1);
			expectNoBrokenNumbers(single);

			const gappy = charts.columnChart([
				{ label: 'B1', value: 10 },
				{ label: 'B2', value: 'bad' },
				{ label: 'B3', value: -5 },
			]);
			expect(byClass(gappy, 'chart-column-positive')).toHaveLength(1);
			expect(byClass(gappy, 'chart-column-negative')).toHaveLength(1);
			expect(tableRows(byTag(gappy, 'details')[0])).toEqual([
				['B1', '10'],
				['B2', '—'],
				['B3', '-5'],
			]);
			expectNoBrokenNumbers(gappy);
		});
	});

	describe('interactive crosshair and accessible tooltip', () => {
		const byClass = (root, cls) => {
			const matches = [];
			walk(root, (node) => {
				if (classesOf(node).includes(cls)) matches.push(node);
			});
			return matches;
		};

		it('navigates points via keyboard on .chart-scroll and resets on Escape across interactive charts', () => {
			const line = charts.lineChart([
				{ label: 'P&L', points: [{ t: 'T1', v: 10 }, { t: 'T2', v: 25 }, { t: 'T3', v: 15 }] },
			], { xKey: 't', yKey: 'v', label: 'Line' });
			const equity = charts.equityChart([
				{ date: '2026-01-01', cumulativePnl: 100 },
				{ date: '2026-01-02', cumulativePnl: 150 },
				{ date: '2026-01-03', cumulativePnl: 120 },
			], { label: 'Equity' });
			const drawdown = charts.drawdownChart([
				{ date: '2026-01-01', cumulativePnl: 100 },
				{ date: '2026-01-02', cumulativePnl: 120 },
				{ date: '2026-01-03', cumulativePnl: 90 },
			], { label: 'Drawdown' });
			const column = charts.columnChart([
				{ date: '2026-01-01', realizedPnl: 10 },
				{ date: '2026-01-02', realizedPnl: -5 },
			], { label: 'Daily P&L' });

			[line, equity, drawdown, column].forEach((chart) => {
				const scroller = byClass(chart, 'chart-scroll')[0];
				const crosshair = byClass(chart, 'chart-crosshair')[0];
				const tooltip = byClass(chart, 'chart-tooltip')[0];
				const initialHint = tooltip.textContent;

				expect(tooltip.getAttribute('role')).toBe('status');
				expect(tooltip.getAttribute('aria-live')).toBe('polite');
				expect(crosshair.getAttribute('hidden')).not.toBeNull();

				const rightEv = scroller.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
				expect(rightEv.defaultPrevented).toBe(true);
				expect(crosshair.getAttribute('hidden')).toBeNull();
				expect(tooltip.textContent).not.toBe(initialHint);

				scroller.dispatchEvent({ type: 'keydown', key: 'End' });
				const xAtEnd = crosshair.getAttribute('x1');
				scroller.dispatchEvent({ type: 'keydown', key: 'Home' });
				const xAtHome = crosshair.getAttribute('x1');
				expect(Number(xAtEnd)).toBeGreaterThan(Number(xAtHome));

				scroller.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
				expect(Number(crosshair.getAttribute('x1'))).toBeGreaterThan(Number(xAtHome));
				scroller.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
				expect(crosshair.getAttribute('x1')).toBe(xAtHome);

				scroller.dispatchEvent({ type: 'keydown', key: 'Escape' });
				expect(crosshair.getAttribute('hidden')).not.toBeNull();
				expect(tooltip.textContent).toBe(initialHint);
			});

			// Verify drawdown tooltip includes peak & drawdown and column toggles active class
			const ddScroller = byClass(drawdown, 'chart-scroll')[0];
			const ddTooltip = byClass(drawdown, 'chart-tooltip')[0];
			ddScroller.dispatchEvent({ type: 'keydown', key: 'End' });
			expect(ddTooltip.textContent).toContain('-30');
			expect(ddTooltip.textContent).toContain('120');

			const eqScroller = byClass(equity, 'chart-scroll')[0];
			const eqMarker = byClass(equity, 'chart-point-active')[0];
			expect(eqMarker.getAttribute('hidden')).not.toBeNull();
			eqScroller.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
			expect(eqMarker.getAttribute('hidden')).toBeNull();
			eqScroller.dispatchEvent({ type: 'keydown', key: 'Escape' });
			expect(eqMarker.getAttribute('hidden')).not.toBeNull();

			const colScroller = byClass(column, 'chart-scroll')[0];
			colScroller.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
			expect(byClass(column, 'chart-column-active')).toHaveLength(1);
			colScroller.dispatchEvent({ type: 'keydown', key: 'Escape' });
			expect(byClass(column, 'chart-column-active')).toHaveLength(0);
		});

		it('keeps keyboard selection visible and column endpoint labels inside the viewBox', () => {
			const rows = Array.from({ length: 30 }, (_, i) => ({ date: `2026-01-${String(i + 1).padStart(2, '0')}T12:00:00.000Z`, realizedPnl: i }));
			const chart = charts.columnChart(rows);
			const scroller = byClass(chart, 'chart-scroll')[0];
			const svg = scroller.children[0];
			scroller.clientWidth = 320;
			svg.getBoundingClientRect = () => ({ left: -scroller.scrollLeft, width: 720 });
			scroller.getBoundingClientRect = () => ({ left: 0, right: 320, width: 320 });
			scroller.dispatchEvent({ type: 'keydown', key: 'End' });
			expect(scroller.scrollLeft).toBeGreaterThan(0);
			const labels = svg.children.filter((node) => node.tagName === 'TEXT' && node.textContent.includes('T12:00'));
			expect(labels[0].getAttribute('text-anchor')).toBe('start');
			expect(labels[labels.length - 1].getAttribute('text-anchor')).toBe('end');
		});

		it('updates on pointerenter over .chart-hit-target and resets on mouseleave', () => {
			const equity = charts.equityChart([
				{ date: 'D1', value: 10 },
				{ date: 'D2', value: 35 },
			], { label: 'Equity' });
			const targets = byClass(equity, 'chart-hit-target');
			const crosshair = byClass(equity, 'chart-crosshair')[0];
			const tooltip = byClass(equity, 'chart-tooltip')[0];
			const marker = byClass(equity, 'chart-point-active')[0];
			const svg = svgOf(equity);
			const hint = tooltip.textContent;

			expect(targets).toHaveLength(2);
			targets[1].dispatchEvent('pointerenter');
			expect(crosshair.getAttribute('hidden')).toBeNull();
			expect(marker.getAttribute('hidden')).toBeNull();
			expect(tooltip.textContent).toContain('D2');
			expect(tooltip.textContent).toContain('35');
			expect(tooltip.textContent).toContain('+25');

			svg.dispatchEvent('mouseleave');
			expect(crosshair.getAttribute('hidden')).not.toBeNull();
			expect(marker.getAttribute('hidden')).not.toBeNull();
			expect(tooltip.textContent).toBe(hint);
		});

		it('keeps keyboard selection when scrolling triggers pointer boundary events', () => {
			const chart = charts.columnChart([{ date: 'D1', realizedPnl: 1 }, { date: 'D2', realizedPnl: 2 }]);
			const scroller = byClass(chart, 'chart-scroll')[0];
			const targets = byClass(chart, 'chart-hit-target');
			const tooltip = byClass(chart, 'chart-tooltip')[0];
			scroller.dispatchEvent({ type: 'keydown', key: 'End' });
			targets[0].dispatchEvent('pointerenter');
			targets[0].dispatchEvent('mouseenter');
			expect(tooltip.textContent).toContain('D2');
			targets[0].dispatchEvent('pointermove');
			expect(tooltip.textContent).toContain('D1');
			scroller.dispatchEvent({ type: 'keydown', key: 'End' });
			targets[0].dispatchEvent('pointerdown');
			expect(tooltip.textContent).toContain('D1');
		});

		it('handles pointer hover on lineChart and columnChart with read-only SVG className and attribute fallback, deduplicates repeat hits, and avoids (+0)', () => {
			const line = charts.lineChart([
				{ label: 'P&L', points: [{ t: 'T1', v: 10 }, { t: 'T2', v: 25 }] },
			], { xKey: 't', yKey: 'v', label: 'Line' });
			const column = charts.columnChart([
				{ date: 'D1', realizedPnl: 10 },
				{ date: 'D2', realizedPnl: -5 },
			], { label: 'Daily P&L' });

			const lineTargets = byClass(line, 'chart-hit-target');
			const lineTooltip = byClass(line, 'chart-tooltip')[0];
			lineTargets[0].dispatchEvent('pointerenter');
			expect(lineTooltip.textContent).toContain('T1');
			expect(byClass(line, 'chart-point-active')).toHaveLength(1);
			// Same-index mouseenter short-circuits without resetting or duplicating work
			let textSetCount = 0;
			const origDesc = Object.getOwnPropertyDescriptor(FakeNode.prototype, 'textContent');
			Object.defineProperty(lineTooltip, 'textContent', {
				configurable: true,
				get() { return origDesc.get.call(this); },
				set(v) { textSetCount += 1; origDesc.set.call(this, v); },
			});
			lineTargets[0].dispatchEvent('mouseenter');
			expect(textSetCount).toBe(0);
			svgOf(line).dispatchEvent('mouseleave');
			expect(byClass(line, 'chart-point-active')).toHaveLength(0);

			// Strip classList from column rects to exercise getAttribute/setAttribute fallback on SVG nodes
			byClass(column, 'chart-column').forEach((rect) => { delete rect.classList; });
			const colTargets = byClass(column, 'chart-hit-target');
			colTargets[1].dispatchEvent('pointerenter');
			expect(byClass(column, 'chart-column-active')).toHaveLength(1);
			expect(byClass(column, 'chart-tooltip')[0].textContent).toContain('D2');
			svgOf(column).dispatchEvent('mouseleave');
			expect(byClass(column, 'chart-column-active')).toHaveLength(0);

			// Flat equity series should never emit (+0)
			const flatEq = charts.equityChart([
				{ date: 'D1', value: 10 },
				{ date: 'D2', value: 10 },
			]);
			byClass(flatEq, 'chart-hit-target')[1].dispatchEvent('pointerenter');
			expect(byClass(flatEq, 'chart-tooltip')[0].textContent).not.toContain('(+0)');
			expect(byClass(flatEq, 'chart-tooltip')[0].textContent).toContain('(0)');
		});
	});

	describe('createLiveChart', () => {
		const byClass = (root, cls) => {
			const matches = [];
			walk(root, (node) => {
				if (classesOf(node).includes(cls)) matches.push(node);
			});
			return matches;
		};

		it('renders inside .chart-live-host, preserves scrollLeft and active index across updates, and handles empty transitions', () => {
			const live = charts.createLiveChart(
				(data, opts) => charts.equityChart(data, opts),
				[{ date: 'D1', value: 10 }, { date: 'D2', value: 25 }, { date: 'D3', value: 40 }],
				{ label: 'Live Equity', emptyText: 'Nothing yet' },
			);

			expect(live.element.tagName).toBe('DIV');
			expect(classesOf(live.element)).toContain('chart-live-host');
			const initialScroller = byClass(live.element, 'chart-scroll')[0];
			initialScroller.scrollLeft = 140;
			initialScroller.dispatchEvent({ type: 'keydown', key: 'End' });
			expect(byClass(live.element, 'chart-tooltip')[0].textContent).toContain('D3');

			live.update([
				{ date: 'D1', value: 10 },
				{ date: 'D2', value: 30 },
			]);
			const nextScroller = byClass(live.element, 'chart-scroll')[0];
			expect(nextScroller.scrollLeft).toBe(140);
			// Previous active index 2 clamps to last index 1 (D2)
			expect(byClass(live.element, 'chart-tooltip')[0].textContent).toContain('D2');
			byClass(live.element, 'chart-hit-target')[0].dispatchEvent('pointerenter');
			expect(byClass(live.element, 'chart-tooltip')[0].textContent).toContain('D2');
			byClass(live.element, 'chart-hit-target')[0].dispatchEvent('pointermove');
			expect(byClass(live.element, 'chart-tooltip')[0].textContent).toContain('D1');
			expect(byClass(live.element, 'chart-crosshair')[0].getAttribute('hidden')).toBeNull();

			live.update([]);
			expect(live.element.children[0].className).toBe('empty-state');
			expect(live.element.children[0].textContent).toBe('Nothing yet');

			live.update([{ date: 'D4', value: 55 }]);
			expect(byClass(live.element, 'chart-equity-line')).toHaveLength(0);
			expect(byClass(live.element, 'chart-equity-point')).toHaveLength(1);
			expect(byClass(live.element, 'chart-zero-line')).toHaveLength(1);

			live.destroy();
			live.update([{ date: 'D5', value: 99 }]);
			expect(live.element.children).toHaveLength(0);
		});

		it('works with non-Array HTMLCollection children and preserves focus and open details across updates', () => {
			const toHtmlCollection = (arr) => {
				const col = { length: arr.length, item: (i) => arr[i] || null };
				arr.forEach((item, idx) => { col[idx] = item; });
				return col;
			};
			const wrapChildrenAsHtmlCollection = (root) => {
				walk(root, (node) => {
					if (!node.children || !node.children.length) return;
					const items = node.children.slice();
					Object.defineProperty(node, 'firstElementChild', {
						configurable: true,
						get() { return items[0] || null; },
					});
					Object.defineProperty(node, 'children', {
						configurable: true,
						get() { return toHtmlCollection(items); },
					});
				});
			};

			const live = charts.createLiveChart(
				(data, opts) => {
					const fig = charts.equityChart(data, opts);
					wrapChildrenAsHtmlCollection(fig);
					return fig;
				},
				[{ date: 'D1', value: 10 }, { date: 'D2', value: 25 }],
				{ label: 'HTMLCollection Equity' },
			);

			const hostItems = () => live.element.children;
			const origReplace = live.element.replaceChildren.bind(live.element);
			let backed = hostItems().slice();
			Object.defineProperty(live.element, 'children', {
				configurable: true,
				get() { return toHtmlCollection(backed); },
			});
			live.element.replaceChildren = (...nodes) => {
				backed = nodes.slice();
				nodes.forEach((n) => { n.parentNode = live.element; });
			};

			const prevFig = backed[0];
			const scroller = byClass(prevFig, 'chart-scroll')[0];
			const details = byClass(prevFig, 'chart-data')[0];
			expect(scroller.listeners.keydown).toHaveLength(1);
			scroller.scrollLeft = 88;
			scroller.focus();
			scroller.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
			details.open = true;
			details.setAttribute('open', '');
			expect(doc.activeElement).toBe(scroller);

			live.update([{ date: 'D1', value: 10 }, { date: 'D2', value: 50 }]);
			expect(scroller.listeners.keydown).toHaveLength(0);

			const nextFig = backed[0];
			const nextScroller = byClass(nextFig, 'chart-scroll')[0];
			const nextDetails = byClass(nextFig, 'chart-data')[0];
			expect(nextScroller.scrollLeft).toBe(88);
			expect(doc.activeElement).toBe(nextScroller);
			expect(nextDetails.open).toBe(true);
			expect(nextDetails.hasAttribute('open')).toBe(true);
			expect(byClass(nextFig, 'chart-tooltip')[0].textContent).toContain('D1');
			expect(nextScroller.listeners.keydown).toHaveLength(1);

			live.destroy();
			expect(nextScroller.listeners.keydown).toHaveLength(0);
			expect(backed).toHaveLength(0);
			// Restore replaceChildren cleanly
			live.element.replaceChildren = origReplace;
		});
	});

	describe('empty input', () => {
		it('renders the existing .empty-state element with the caller message, never an empty svg', () => {
			const message = 'No alerts in the selected window.';
			const renderers = [
				() => charts.sparkline([], { emptyText: message }),
				() => charts.lineChart([], { emptyText: message }),
				() => charts.barChart([], { emptyText: message }),
				() => charts.donutChart([], { emptyText: message }),
				() => charts.equityChart([], { emptyText: message }),
				() => charts.drawdownChart([], { emptyText: message }),
				() => charts.columnChart([], { emptyText: message }),
			];

			renderers.forEach((render) => {
				const node = render();
				expect(node.tagName).toBe('P');
				expect(node.className).toBe('empty-state');
				expect(node.textContent).toBe(message);
				expect(byTag(node, 'svg')).toHaveLength(0);
			});
		});

		it('also treats non-array and series-without-points input as empty', () => {
			const renderers = [
				() => charts.sparkline(undefined, { emptyText: 'none' }),
				() => charts.sparkline('nope', { emptyText: 'none' }),
				() => charts.lineChart([{ label: 'Empty' }], { emptyText: 'none' }),
				() => charts.lineChart(null, { emptyText: 'none' }),
				() => charts.barChart({}, { emptyText: 'none' }),
				() => charts.donutChart(7, { emptyText: 'none' }),
				() => charts.equityChart(null, { emptyText: 'none' }),
				() => charts.drawdownChart('nope', { emptyText: 'none' }),
				() => charts.columnChart({}, { emptyText: 'none' }),
			];

			renderers.forEach((render) => {
				expect(render().className).toBe('empty-state');
			});
		});

		it('falls back to a documented default message when the caller supplies none', () => {
			expect(charts.sparkline([]).textContent).toBe(charts.DEFAULT_EMPTY_TEXT);
			expect(charts.lineChart([]).textContent).toBe(charts.DEFAULT_EMPTY_TEXT);
			expect(charts.barChart([]).textContent).toBe(charts.DEFAULT_EMPTY_TEXT);
			expect(charts.donutChart([]).textContent).toBe(charts.DEFAULT_EMPTY_TEXT);
			expect(charts.equityChart([]).textContent).toBe(charts.DEFAULT_EMPTY_TEXT);
			expect(charts.drawdownChart([]).textContent).toBe(charts.DEFAULT_EMPTY_TEXT);
			expect(charts.columnChart([]).textContent).toBe(charts.DEFAULT_EMPTY_TEXT);
		});
	});

	describe('layout invariants', () => {
		const renderAll = (fresh) => [
			fresh.sparkline([1, 5, 3], { label: 'Spark' }),
			fresh.lineChart([{ label: 'Alerts', points: [{ x: 1, y: 3 }, { x: 2, y: 9 }] }], { xKey: 'x', yKey: 'y' }),
			fresh.barChart([{ label: 'BTCUSDT', value: 9 }, { label: 'ETHUSDT', value: 4 }], { valueKey: 'value' }),
			fresh.donutChart([{ label: 'Up', value: 9 }, { label: 'Down', value: 4 }]),
		];

		it('never applies .visually-hidden directly to a table in any chart', () => {
			const { charts: fresh } = loadCharts();

			renderAll(fresh).forEach((node) => {
				expect(tablesWithVisuallyHidden(node)).toEqual([]);
			});
		});

		it('parks .visually-hidden off the left edge so its own width can never widen the page', () => {
			// `width: 1px` is only a minimum for some display types, and leftward overflow does
			// not grow scrollWidth, so the offset is what makes the helper safe on any element.
			const rule = CSS.match(/^\.visually-hidden \{([^}]*)\}/m)[1];

			expect(rule).toMatch(/(?:^|;)\s*left:\s*-\d/);
			expect(rule).not.toMatch(/(?:^|;)\s*left:\s*auto/);
			expect(rule).toMatch(/(?:^|;)\s*top:\s*auto/);
		});

		it('puts line and bar graphics in a contained scroller with min-width:0 so overflow stays inside the card', () => {
			const { charts: fresh } = loadCharts();
			const [spark, line, bars, donut] = renderAll(fresh);
			const scrollerOf = (node) => node.children.find((child) => classesOf(child).includes('chart-scroll'));

			[line, bars].forEach((node) => {
				const scroller = scrollerOf(node);

				expect(scroller).toBeDefined();
				expect(svgOf(scroller)).toBeDefined();
				expect(svgOf(scroller).getAttribute('preserveAspectRatio')).toBe('xMinYMin meet');
			});
			expect(scrollerOf(spark)).toBeUndefined();
			expect(scrollerOf(donut)).toBeUndefined();
			expect(CSS).toMatch(/\.chart-scroll \{[^}]*min-width: 0/);
			expect(CSS).toMatch(/\.chart-scroll \{[^}]*overflow-x: auto/);
		});

		it('declares a minimum graphic width so axis text cannot scale below a readable size', () => {
			const rule = CSS.match(/\.chart-line-svg,\s*\.chart-bar-svg \{([^}]*)\}/)[1];
			const floor = Number(rule.match(/min-width:\s*([\d.]+)rem/)[1]);
			const viewBoxWidth = Number(SOURCE.match(/LINE_VIEWBOX = \{ width: (\d+)/)[1]);

			expect(floor * 16 / viewBoxWidth * 11).toBeGreaterThanOrEqual(8);
			expect(rule).toMatch(/max-width: none/);
		});

		// #952 turned the ten hand-rolled `.data-table` builders into one shared renderer,
		// because the gap was structural rather than per-view: every one of them appended a
		// bare header <tr> to a <table>, with no caption, no thead/tbody, no `scope`, and no
		// scroll container to contain the header's min-content width. Keeping this count at
		// one is what makes "every table is accessible" a property of the console instead of
		// a promise repeated at each call site — a new bespoke table fails here.
		it('builds data tables in exactly one shared renderer', () => {
			const builders = CONSOL_SOURCES.flatMap(({ file, source }) => (source
				.match(/element\('table', \{ className(?:: 'data-table[^']*')? \}\)/g) || [])
				.map((line) => `${file}: ${line}`));

			expect(builders).toHaveLength(1);
			expect(builders[0]).toContain('admin.js');

			// The renderer is only as good as its caption and header scope, so both are
			// asserted here rather than trusted to a behavioural test on one fixture.
			expect(CONSOLE_SOURCE).toMatch(/element\('caption', \{[^}]*text: caption/);
			expect(CONSOLE_SOURCE).toMatch(/element\('th', \{[^}]*attributes: \{ scope: 'col' \} \}\)/);
			expect(CONSOLE_SOURCE).toMatch(/element\('thead'/);
			expect(CONSOLE_SOURCE).toMatch(/element\('tbody'/);
		});

		it('styles the shared table caption without making it visible twice', () => {
			// Every table the renderer produces already sits under a visible heading, so the
			// caption carries the accessible name without repeating that text on screen.
			const caption = CSS.match(/^\.data-table caption \{([^}]*)\}/m);

			expect(caption).not.toBeNull();
			expect(CONSOLE_SOURCE).toMatch(/element\('caption', \{ className: 'visually-hidden'/);
		});

		it('makes every scrollable chart region keyboard reachable', () => {
			const { charts } = loadCharts();
			const chart = charts.lineChart([{ label: 'P&L', points: [{ x: 1, y: 2 }, { x: 2, y: 3 }] }], { xKey: 'x', yKey: 'y' });
			const scroller = chart.children.find((child) => classesOf(child).includes('chart-scroll'));

			// axe reports `scrollable-region-focusable` for a scrollable box whose content
			// cannot be reached with the keyboard, and a 36rem chart at a 320px viewport is
			// exactly that. The region also has to be named, which is why the label is carried
			// over from the graphic's own label instead of being left empty.
			expect(scroller.getAttribute('tabindex')).toBe('0');
			expect(scroller.getAttribute('role')).toBe('region');
			expect(scroller.getAttribute('aria-label')).toBe('Series over time');
		});

		// A grid item defaults to `min-width: auto`, so an unbreakable header on a table that is
		// not inside a `.table-scroll` sets the page's min-content width instead of panning in
		// a box: on the Outcomes "Performance by window" table, a global nowrap took
		// page-level horizontal overflow from 0px to 468px at 375px. The harness has no layout
		// engine, so this pins the structural contract that keeps it unreachable instead of
		// the rendered width.
		it('never puts an unbreakable header on a table that may render without a scroller', () => {
			const globalHeaderRule = CSS.match(/^\.data-table th \{([^}]*)\}/m)[1];

			expect(globalHeaderRule).not.toMatch(/white-space:\s*nowrap/);
		});

		it('scopes any nowrap data-table header to the scroller that can contain it', () => {
			const scoped = CSS.match(/^\.table-scroll \.data-table th \{([^}]*)\}/m);

			expect(scoped).not.toBeNull();
			expect(scoped[1]).toMatch(/white-space:\s*nowrap/);
			// The scroller is what makes the nowrap safe, so its own containment contract is
			// part of the same guarantee rather than a separate nicety.
			expect(CSS).toMatch(/\.table-scroll \{[^}]*min-width: 0/);
			expect(CSS).toMatch(/\.table-scroll \{[^}]*overflow(?:-x)?:\s*auto/);
		});
	});

	describe('CSP and asset constraints', () => {
		it('never touches innerHTML, outerHTML or insertAdjacentHTML while rendering', () => {
			const { charts: fresh } = loadCharts();
			const renderAll = () => {
				fresh.sparkline([1, 2, 3], { label: 'Spark' });
				fresh.lineChart([{ label: 'S', points: [{ x: 1, y: 1 }] }], { xKey: 'x', yKey: 'y' });
				fresh.barChart([{ label: 'C', value: 1 }], { valueKey: 'value' });
				fresh.donutChart([{ label: 'D', value: 1 }]);
				fresh.equityChart([{ date: 'D1', cumulativePnl: -5 }, { date: 'D2', cumulativePnl: 15 }]);
				fresh.drawdownChart([{ date: 'D1', cumulativePnl: 10 }, { date: 'D2', cumulativePnl: 4 }]);
				fresh.columnChart([{ date: 'D1', realizedPnl: 12 }, { date: 'D2', realizedPnl: -3 }]);
				const live = fresh.createLiveChart((d) => fresh.equityChart(d), [{ date: 'D1', value: 1 }]);
				live.update([{ date: 'D1', value: 2 }]);
				live.destroy();
			};

			expect(renderAll).not.toThrow();
			const probe = new FakeNode('div');
			FORBIDDEN_SINKS.forEach((sink) => {
				expect(() => {
					probe[sink] = '<svg onload="alert(1)"></svg>';
				}).toThrow(/must build DOM nodes only/);
				expect(() => probe[sink]).toThrow(/must build DOM nodes only/);
			});
			expect(() => createDocument().write).toThrow(/never inject markup/);
		});

		it('declares no inline markup sinks, remote URLs or external asset loads', () => {
			expect(SOURCE).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
			expect(SOURCE).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
			expect(SOURCE).not.toMatch(/\b(?:fetch|import|importScripts|WebSocket|EventSource)\s*\(/);
		});

		it('emits no colour literals, leaving every colour to the CSS custom properties', () => {
			expect(SOURCE).not.toMatch(/#[0-9a-f]{3,8}\b/i);
			expect(SOURCE).not.toMatch(/\b(?:rgb|rgba|hsl|hsla|oklch|color-mix)\s*\(/);
		});

		it('routes every series through a chart-series-N class rather than inline paint across all chart primitives', () => {
			const nodes = [
				charts.lineChart(
					Array.from({ length: 3 }, (unused, index) => ({ label: `S${index + 1}`, points: [{ x: 1, y: index + 1 }, { x: 2, y: index + 2 }] })),
					{ xKey: 'x', yKey: 'y' },
				),
				charts.equityChart([{ date: 'D1', cumulativePnl: -5 }, { date: 'D2', cumulativePnl: 15 }]),
				charts.drawdownChart([{ date: 'D1', cumulativePnl: 15 }, { date: 'D2', cumulativePnl: 5 }]),
				charts.columnChart([{ date: 'D1', realizedPnl: 10 }, { date: 'D2', realizedPnl: -5 }]),
				charts.createLiveChart((d) => charts.equityChart(d), [{ date: 'D1', value: 1 }, { date: 'D2', value: -2 }]).element,
			];

			nodes.forEach((node) => {
				walk(node, (current) => {
					const style = current.getAttribute && current.getAttribute('style');
					if (style !== null && style !== undefined) throw new Error(`Inline style found on ${current.tagName}: ${style}`);
					['fill', 'stroke', 'color', 'stop-color'].forEach((paint) => {
						expect(current.getAttribute(paint)).toBeNull();
					});
				});
			});
		});

		it('loads as a plain defer script in the console shell before admin.js', () => {
			expect(SHELL).toMatch(/<script src="\.\/admin-charts\.js" defer><\/script>/);
			expect(SHELL.indexOf('./admin-charts.js')).toBeGreaterThanOrEqual(0);
			expect(SHELL.indexOf('./admin-charts.js')).toBeLessThan(SHELL.indexOf('./admin.js'));
		});
	});

	describe('design tokens', () => {
		it('defines every documented chart custom property in the existing :root block', () => {
			const root = CSS.slice(0, CSS.indexOf('\n}'));
			[
				'--chart-surface',
				'--chart-grid',
				'--chart-axis',
				'--chart-positive',
				'--chart-negative',
				'--chart-tooltip-bg',
				'--chart-tooltip-border',
				'--chart-tooltip-text',
			].forEach((token) => {
				expect(root).toContain(token);
			});
			for (let slot = 1; slot <= charts.SERIES_SLOTS; slot += 1) {
				expect(root).toMatch(new RegExp(`--chart-series-${slot}:\\s*#[0-9a-f]{6};`, 'i'));
			}
		});

		it('maps each series class to its token and defines upgraded chart classes in CSS', () => {
			for (let slot = 1; slot <= charts.SERIES_SLOTS; slot += 1) {
				expect(CSS).toContain(`.chart-series-${slot} { --chart-series-color: var(--chart-series-${slot}); }`);
			}
			expect(CSS).toMatch(/\.chart-axis-text[^{]*\{\s*fill:\s*var\(--chart-axis\)/);
			expect(CSS).toMatch(/\.chart-grid-line \{\s*stroke:\s*var\(--chart-grid\)/);
			[
				'.chart-column-svg',
				'.chart-zero-line',
				'.chart-crosshair',
				'.chart-point-active',
				'.chart-hit-target',
				'.chart-tooltip',
				'.chart-area-positive',
				'.chart-area-negative',
				'.chart-equity-line',
				'.chart-drawdown-area',
				'.chart-drawdown-line',
				'.chart-column-positive',
				'.chart-column-negative',
				'.chart-live-host',
			].forEach((selector) => {
				expect(CSS).toContain(selector);
			});
		});

		it('provides the accessibility helper class the hidden sparkline table relies on', () => {
			expect(CSS).toMatch(/^\.visually-hidden \{[^}]*clip-path: inset\(50%\)/m);
		});
	});

	describe('build output parity', () => {
		it('keeps public/admin/admin-charts.js byte-identical to the source file', () => {
			const built = path.join(__dirname, '../../public/admin/admin-charts.js');
			expect(fs.existsSync(built)).toBe(true);
			expect(fs.readFileSync(built, 'utf8')).toBe(SOURCE);
		});

		it('keeps public/admin/admin.css byte-identical to the source stylesheet', () => {
			const built = path.join(__dirname, '../../public/admin/admin.css');
			expect(fs.existsSync(built)).toBe(true);
			expect(fs.readFileSync(built, 'utf8')).toBe(CSS);
		});
	});
});
