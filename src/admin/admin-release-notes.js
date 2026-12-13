'use strict';

/* global document, window */

// Release Notes renderer for the /admin "What changed" tab.
// Renders strictly via DOM element creation and textContent (no HTML string sinks)
// so commit messages, scopes, or author names can never inject markup.
(function exposeReleaseNotes(root, factory) {
	const api = factory();

	if (typeof module === 'object' && module.exports) {
		module.exports = api;
		return;
	}

	root.CabrosAdminReleaseNotes = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const FILTER_CHIPS = Object.freeze(['feat', 'fix', 'perf', 'breaking']);
	const DEFAULT_WINDOW_LIMIT = 100;
	const UNKNOWN_DAY = 'Unknown date';

	const TYPE_TONES = Object.freeze({
		feat: 'ready',
		fix: 'active',
		perf: 'ready',
		revert: 'danger',
		chore: 'disabled',
		docs: 'disabled',
		refactor: 'unknown',
		test: 'unknown',
		build: 'disabled',
		ci: 'disabled',
		style: 'disabled',
		other: 'unknown',
	});

	const element = (tag, options = {}) => {
		const node = document.createElement(tag);
		if (options.className) node.className = options.className;
		if (options.text !== undefined) node.textContent = String(options.text);
		if (options.attributes) {
			Object.entries(options.attributes).forEach(([name, value]) => {
				if (value !== undefined && value !== null) {
					node.setAttribute(name, String(value));
				}
			});
		}
		return node;
	};

	const normalizePayload = (payload) => {
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
			return { version: '0.0.0', generatedAt: null, reason: null, entries: [] };
		}
		const source = (payload.summary && typeof payload.summary === 'object')
			? payload.summary
			: ((payload.snapshot && typeof payload.snapshot === 'object') ? payload.snapshot : payload);
		return {
			version: typeof source.version === 'string' && source.version ? source.version : '0.0.0',
			generatedAt: typeof source.generatedAt === 'string' ? source.generatedAt : null,
			reason: typeof source.reason === 'string' && source.reason ? source.reason : null,
			entries: Array.isArray(source.entries) ? source.entries.filter((e) => e && typeof e === 'object') : [],
		};
	};

	const parseSinceTimestamp = (since) => {
		if (typeof since !== 'string') return null;
		const trimmed = since.trim();
		if (!trimmed) return null;
		const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00.000Z` : trimmed;
		const ts = Date.parse(normalized);
		return Number.isNaN(ts) ? null : ts;
	};

	const safeTimestampMs = (value) => {
		if (typeof value !== 'string' || !value) return 0;
		const ts = Date.parse(value);
		return Number.isNaN(ts) ? 0 : ts;
	};

	const dayKeyForEntry = (entry) => {
		if (!entry || typeof entry.mergedAt !== 'string' || !entry.mergedAt) return UNKNOWN_DAY;
		const ts = Date.parse(entry.mergedAt);
		if (Number.isNaN(ts)) return UNKNOWN_DAY;
		return new Date(ts).toISOString().slice(0, 10);
	};

	const filterEntries = (entries, { chips = [], since = '', limit = DEFAULT_WINDOW_LIMIT } = {}) => {
		const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object') : [];
		const activeChips = Array.isArray(chips)
			? chips.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
			: [];
		const breakingSelected = activeChips.includes('breaking');
		const typeChips = activeChips.filter((c) => c !== 'breaking');
		const sinceTs = parseSinceTimestamp(since);

		let filtered = list;
		if (activeChips.length > 0) {
			filtered = filtered.filter((entry) => {
				const typeMatch = typeChips.length > 0 && typeChips.includes(String(entry.type || '').toLowerCase());
				const breakingMatch = breakingSelected && entry.breaking === true;
				return typeMatch || breakingMatch;
			});
		}

		if (sinceTs !== null) {
			filtered = filtered.filter((entry) => {
				if (typeof entry.mergedAt !== 'string' || !entry.mergedAt) return false;
				const ts = Date.parse(entry.mergedAt);
				return !Number.isNaN(ts) && ts >= sinceTs;
			});
		}

		const sorted = filtered
			.slice()
			.sort((left, right) => safeTimestampMs(right.mergedAt) - safeTimestampMs(left.mergedAt));

		const maxEntries = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_WINDOW_LIMIT;
		return sorted.slice(0, maxEntries);
	};

	const groupEntriesByDay = (entries) => {
		const list = Array.isArray(entries) ? entries : [];
		const byDay = new Map();
		list.forEach((entry) => {
			if (!entry || typeof entry !== 'object') return;
			const day = dayKeyForEntry(entry);
			if (!byDay.has(day)) byDay.set(day, []);
			byDay.get(day).push(entry);
		});

		const days = Array.from(byDay.keys()).sort((a, b) => {
			if (a === UNKNOWN_DAY && b === UNKNOWN_DAY) return 0;
			if (a === UNKNOWN_DAY) return 1;
			if (b === UNKNOWN_DAY) return -1;
			return b.localeCompare(a);
		});

		return days.map((day) => ({
			day,
			entries: byDay.get(day)
				.slice()
				.sort((left, right) => safeTimestampMs(right.mergedAt) - safeTimestampMs(left.mergedAt)),
		}));
	};

	const metricCard = (label, value, meta) => {
		const card = element('article', { className: 'metric-card' });
		card.append(
			element('p', { className: 'metric-label', text: label }),
			element('strong', { className: 'metric-value', text: String(value) }),
			element('p', { className: 'metric-meta', text: meta || '' }),
		);
		return card;
	};

	const formatReasonBanner = (reason, t) => {
		if (!reason) return null;
		let text;
		if (reason === 'changelog_not_generated') {
			text = t
				? t('releaseNotes.notGenerated', { default: 'No changelog.json generated yet. Run pnpm run build:changelog to populate release notes.' })
				: 'No changelog.json generated yet. Run pnpm run build:changelog to populate release notes.';
		} else {
			text = t
				? t('releaseNotes.unavailableReason', { reason, default: `Changelog unavailable (${reason}). Run pnpm run build:changelog to regenerate.` })
				: `Changelog unavailable (${reason}). Run pnpm run build:changelog to regenerate.`;
		}
		return element('p', { className: 'empty-state', text });
	};

	const createEntryCard = (entry) => {
		const type = typeof entry.type === 'string' && entry.type ? entry.type.toLowerCase() : 'other';
		const tone = Object.prototype.hasOwnProperty.call(TYPE_TONES, type) ? TYPE_TONES[type] : 'unknown';
		const card = element('article', { className: 'status-card release-note-card' });

		const header = element('div', { className: 'release-note-head' });
		const badges = element('div', { className: 'release-note-badges' });
		badges.append(element('span', { className: `status-badge status-${tone}`, text: type }));
		if (entry.breaking === true) {
			badges.append(element('span', { className: 'status-badge status-danger', text: 'BREAKING' }));
		}
		if (typeof entry.scope === 'string' && entry.scope) {
			badges.append(element('span', { className: 'release-note-scope', text: entry.scope }));
		}

		const metaParts = [];
		if (entry.pr !== null && entry.pr !== undefined && entry.pr !== '') {
			metaParts.push(`#${entry.pr}`);
		}
		if (typeof entry.shortSha === 'string' && entry.shortSha) {
			metaParts.push(entry.shortSha);
		}
		if (typeof entry.author === 'string' && entry.author) {
			metaParts.push(entry.author);
		}
		if (Array.isArray(entry.issues) && entry.issues.length > 0) {
			const issueText = entry.issues
				.filter((id) => id !== null && id !== undefined && id !== entry.pr)
				.map((id) => `#${id}`)
				.join(', ');
			if (issueText) metaParts.push(issueText);
		}

		header.append(badges);
		if (metaParts.length > 0) {
			header.append(element('span', { className: 'mono-line release-note-meta', text: metaParts.join(' · ') }));
		}

		const summary = element('p', {
			className: 'release-note-summary',
			text: typeof entry.summary === 'string' && entry.summary ? entry.summary : '—',
		});

		card.append(header, summary);
		return card;
	};

	const renderReleaseNotes = (payload, options = {}) => {
		const t = typeof options.t === 'function' ? options.t : null;
		const normalized = normalizePayload(payload);
		const filtered = filterEntries(normalized.entries, {
			chips: options.chips,
			since: options.since,
			limit: options.limit,
		});
		const groups = groupEntriesByDay(filtered);
		const breakingCount = filtered.filter((entry) => entry.breaking === true).length;

		const container = element('div', { className: 'release-notes-report' });

		const metrics = element('section', { className: 'metric-grid' });
		metrics.append(
			metricCard(
				t ? t('releaseNotes.versionLabel', { default: 'Version' }) : 'Version',
				normalized.version,
				normalized.generatedAt ? `Generated ${normalized.generatedAt.slice(0, 10)}` : 'Local snapshot',
			),
			metricCard(
				t ? t('releaseNotes.entriesLabel', { default: 'Entries shown' }) : 'Entries shown',
				filtered.length,
				`${normalized.entries.length} loaded`,
			),
			metricCard(
				t ? t('releaseNotes.breakingLabel', { default: 'Breaking' }) : 'Breaking',
				breakingCount,
				breakingCount === 1 ? '1 breaking change' : `${breakingCount} breaking changes`,
			),
			metricCard(
				t ? t('releaseNotes.daysLabel', { default: 'Days' }) : 'Days',
				groups.length,
				'Grouped by UTC merge date',
			),
		);
		container.append(metrics);

		const reasonBanner = formatReasonBanner(normalized.reason, t);
		if (reasonBanner) {
			container.append(reasonBanner);
		}

		if (groups.length === 0) {
			if (!reasonBanner) {
				const emptyText = t
					? t('releaseNotes.empty', { default: 'No release-note entries match the current filters.' })
					: 'No release-note entries match the current filters.';
				container.append(element('p', { className: 'empty-state', text: emptyText }));
			}
			return container;
		}

		const daySections = groups.map((group) => {
			const daySection = element('section', { className: 'release-day-group' });
			const dayHeader = element('div', { className: 'release-day-header' });
			dayHeader.append(
				element('h3', { className: 'release-day-title', text: group.day }),
				element('span', { className: 'status-badge status-unknown', text: String(group.entries.length) }),
			);
			const list = element('div', { className: 'release-entry-list' });
			group.entries.forEach((entry) => {
				list.append(createEntryCard(entry));
			});
			daySection.append(dayHeader, list);
			return daySection;
		});

		container.append(...daySections);
		return container;
	};

	const renderUnavailable = (message) => element('p', {
		className: 'empty-state',
		text: message || 'Release notes are unavailable.',
	});

	return {
		FILTER_CHIPS,
		DEFAULT_WINDOW_LIMIT,
		filterEntries,
		groupEntriesByDay,
		renderReleaseNotes,
		renderUnavailable,
	};
}));
