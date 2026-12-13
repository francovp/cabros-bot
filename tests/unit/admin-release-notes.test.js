'use strict';

const fs = require('node:fs');
const path = require('node:path');

class FakeTextNode {
	constructor(text) {
		this.nodeType = 3;
		this.textContent = String(text);
	}
}

class FakeElement {
	constructor(tagName) {
		this.tagName = String(tagName).toUpperCase();
		this.children = [];
		this.attributes = {};
		this.className = '';
		this._text = '';
	}

	get textContent() {
		return this._text + this.children.map((c) => c.textContent).join('');
	}

	set textContent(value) {
		this._text = String(value == null ? '' : value);
		this.children = [];
	}

	setAttribute(name, value) {
		this.attributes[name] = String(value);
	}

	getAttribute(name) {
		return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
	}

	append(...nodes) {
		nodes.forEach((node) => {
			if (!node) return;
			if (node.isFragment) {
				this.append(...node.children);
				return;
			}
			this.children.push(typeof node === 'string' ? new FakeTextNode(node) : node);
		});
	}
}

class FakeFragment {
	constructor() {
		this.isFragment = true;
		this.children = [];
	}

	append(...nodes) {
		nodes.forEach((node) => {
			if (!node) return;
			if (node.isFragment) {
				this.append(...node.children);
				return;
			}
			this.children.push(typeof node === 'string' ? new FakeTextNode(node) : node);
		});
	}
}

function findAll(root, predicate, results = []) {
	if (!root) return results;
	if (predicate(root)) results.push(root);
	(root.children || []).forEach((child) => findAll(child, predicate, results));
	return results;
}

describe('CabrosAdminReleaseNotes (admin-release-notes.js)', () => {
	let api;
	let innerHtmlSetterCalled;

	beforeEach(() => {
		innerHtmlSetterCalled = false;
		global.document = {
			createElement: (tag) => {
				const el = new FakeElement(tag);
				Object.defineProperty(el, 'innerHTML', {
					set() {
						innerHtmlSetterCalled = true;
						throw new Error('innerHTML is forbidden');
					},
					get() {
						return '';
					},
				});
				return el;
			},
			createDocumentFragment: () => new FakeFragment(),
			createTextNode: (text) => new FakeTextNode(text),
		};
		jest.resetModules();
		api = require('../../src/admin/admin-release-notes');
	});

	afterEach(() => {
		delete global.document;
	});

	it('does not contain innerHTML, outerHTML, or insertAdjacentHTML anywhere in source', () => {
		const source = fs.readFileSync(
			path.join(__dirname, '../../src/admin/admin-release-notes.js'),
			'utf8',
		);
		expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
	});

	it('renders explicit empty state when changelog is missing or empty', () => {
		const missingNode = api.renderReleaseNotes({
			summary: {
				version: '0.0.0',
				entries: [],
				reason: 'changelog_not_generated',
			},
		});
		expect(missingNode.textContent).toContain('changelog');
		expect(missingNode.textContent).toContain('build:changelog');

		const emptyNode = api.renderReleaseNotes({
			summary: {
				version: '0.1.0',
				entries: [],
				reason: null,
			},
		});
		expect(emptyNode.textContent).toContain('No release-note entries');
		expect(innerHtmlSetterCalled).toBe(false);
	});

	it('groups entries by UTC day newest-first and renders safe DOM text nodes for XSS payloads', () => {
		const xssSummary = '<img src=x onerror=alert(1)> <script>evil()</script>';
		const entries = [
			{
				type: 'feat',
				scope: 'admin',
				summary: xssSummary,
				breaking: true,
				pr: 1082,
				author: 'alice',
				mergedAt: '2026-11-29T10:00:00Z',
				shortSha: 'd148806',
				issues: [846],
			},
			{
				type: 'fix',
				scope: 'webhook',
				summary: 'handle 429 retry',
				breaking: false,
				pr: 1081,
				author: 'bob',
				mergedAt: '2026-11-28T18:00:00Z',
				shortSha: 'abc1234',
				issues: [700],
			},
			{
				type: 'perf',
				scope: null,
				summary: 'speed up outcome rollup',
				breaking: false,
				pr: 1080,
				author: 'carol',
				mergedAt: '2026-11-29T08:00:00Z',
				shortSha: 'def5678',
				issues: [],
			},
		];

		const root = api.renderReleaseNotes({
			summary: {
				version: '1.2.0',
				entries,
			},
		});

		expect(innerHtmlSetterCalled).toBe(false);
		const dayHeadings = findAll(root, (node) => node.className === 'release-day-title')
			.map((node) => node.textContent);
		expect(dayHeadings).toEqual(['2026-11-29', '2026-11-28']);
		expect(root.textContent).toContain(xssSummary);
		expect(root.textContent).toContain('BREAKING');
		expect(root.textContent).toContain('#1082');
		expect(root.textContent).toContain('d148806');
		expect(root.textContent).toContain('#846');
	});

	it('filters entries by feat/fix/perf/breaking chips and since date', () => {
		const entries = [
			{ type: 'feat', summary: 'new feature', breaking: false, mergedAt: '2026-11-29T01:00:00Z', shortSha: '111' },
			{ type: 'fix', summary: 'bug fix', breaking: true, mergedAt: '2026-11-28T01:00:00Z', shortSha: '222' },
			{ type: 'perf', summary: 'faster cache', breaking: false, mergedAt: '2026-11-27T01:00:00Z', shortSha: '333' },
			{ type: 'chore', summary: 'update readme', breaking: false, mergedAt: '2026-11-29T02:00:00Z', shortSha: '444' },
		];

		expect(api.filterEntries(entries, { chips: ['feat', 'perf'] }).map((e) => e.shortSha)).toEqual(['111', '333']);
		expect(api.filterEntries(entries, { chips: ['breaking'] }).map((e) => e.shortSha)).toEqual(['222']);
		expect(api.filterEntries(entries, { chips: ['feat', 'breaking'] }).map((e) => e.shortSha)).toEqual(['111', '222']);
		expect(api.filterEntries(entries, { since: '2026-11-28' }).map((e) => e.shortSha)).toEqual(['444', '111', '222']);
	});

	it('renders a 100-entry window well within the 2 second performance budget', () => {
		const entries = Array.from({ length: 100 }, (_, index) => ({
			type: ['feat', 'fix', 'perf', 'chore'][index % 4],
			scope: 'core',
			summary: `Change entry #${index + 1}`,
			breaking: index % 20 === 0,
			pr: 1000 + index,
			author: 'bot',
			mergedAt: `2026-11-${String(29 - (index % 10)).padStart(2, '0')}T12:00:00Z`,
			shortSha: `sha${String(index).padStart(4, '0')}`,
			issues: [846],
		}));

		const started = Date.now();
		const root = api.renderReleaseNotes({ summary: { version: '1.0.0', entries } });
		const elapsedMs = Date.now() - started;

		expect(elapsedMs).toBeLessThan(2000);
		const cards = findAll(root, (node) => typeof node.className === 'string' && node.className.includes('release-note-card'));
		expect(cards).toHaveLength(100);
	});
});
