'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { redactString } = require('../../lib/logging');

const VALID_TYPES = new Set([
	'feat',
	'fix',
	'perf',
	'chore',
	'docs',
	'refactor',
	'test',
	'build',
	'style',
	'ci',
	'revert',
	'other',
]);

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function sanitizeReleaseNoteText(text) {
	if (typeof text !== 'string') return text;
	const redacted = redactString(text, { preserveConfigurationVariableLabels: true });
	return redacted
		.replace(/https?:\/\/[^\s)]+/gi, '[REDACTED_URL]')
		.replace(/\b(?:redis|rediss|postgres|postgresql|mongodb|amqp|mysql):\/\/[^\s/?#@]+(?::[^\s/?#@]*)?@[^\s)]+/gi, '[REDACTED_URL]')
		.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
		.replace(/\b([A-Za-z0-9_]*(?:x-api-key|api[_-]?key|token|secret|password))\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
		.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]+)\b/g, '[REDACTED]');
}

function sanitizeEntry(entry) {
	if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
	return {
		...entry,
		type: typeof entry.type === 'string' && VALID_TYPES.has(entry.type) ? entry.type : 'other',
		scope: typeof entry.scope === 'string' ? sanitizeReleaseNoteText(entry.scope) : null,
		summary: typeof entry.summary === 'string' ? sanitizeReleaseNoteText(entry.summary) : '',
		author: typeof entry.author === 'string' ? sanitizeReleaseNoteText(entry.author) : null,
		mergedAt: typeof entry.mergedAt === 'string' ? entry.mergedAt : null,
	};
}

function cloneEntry(entry) {
	return {
		...entry,
		issues: Array.isArray(entry.issues) ? [...entry.issues] : [],
	};
}

function parseStrictIsoDate(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;

	if (ISO_DATE_ONLY_RE.test(trimmed)) {
		const [y, m, d] = trimmed.split('-').map((n) => Number.parseInt(n, 10));
		const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
		if (
			Number.isNaN(dt.getTime()) ||
			dt.getUTCFullYear() !== y ||
			dt.getUTCMonth() !== m - 1 ||
			dt.getUTCDate() !== d
		) {
			return null;
		}
		return dt.toISOString();
	}

	if (ISO_DATE_TIME_RE.test(trimmed)) {
		const datePart = trimmed.slice(0, 10);
		const [y, m, d] = datePart.split('-').map((n) => Number.parseInt(n, 10));
		const ts = Date.parse(trimmed);
		if (Number.isNaN(ts)) return null;
		const checkDate = new Date(Date.UTC(y, m - 1, d));
		if (
			checkDate.getUTCFullYear() !== y ||
			checkDate.getUTCMonth() !== m - 1 ||
			checkDate.getUTCDate() !== d
		) {
			return null;
		}
		return new Date(ts).toISOString();
	}

	return null;
}

function safeTimestampMs(value) {
	if (typeof value !== 'string' || !value) return 0;
	const ts = Date.parse(value);
	return Number.isNaN(ts) ? 0 : ts;
}

class ReleaseNotesService {
	constructor({ changelogPath, logger } = {}) {
		const filename =
			changelogPath || path.resolve(process.cwd(), 'changelog.json');
		this.changelogPath = filename;
		this.logger = logger || console;
		this._cached = null;
		this._cachedAt = 0;
		this._cachedMtimeMs = null;
		this._cachedSize = null;
		this._cacheTtlMs = 60 * 1000;
	}

	getChangelogPath() {
		return this.changelogPath;
	}

	clearCache() {
		this._cached = null;
		this._cachedAt = 0;
		this._cachedMtimeMs = null;
		this._cachedSize = null;
	}

	_statChangelog() {
		try {
			const stat = fs.statSync(this.changelogPath);
			return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size };
		} catch (error) {
			if (error && error.code === 'ENOENT') {
				return { exists: false, mtimeMs: null, size: null };
			}
			return { exists: true, mtimeMs: null, size: null };
		}
	}

	loadChangelog() {
		if (!fs.existsSync(this.changelogPath)) {
			return {
				version: '0.0.0',
				generatedAt: null,
				branch: 'master',
				sinceTag: null,
				sinceDate: null,
				entries: [],
				reason: 'changelog_not_generated',
			};
		}

		let raw;
		try {
			raw = fs.readFileSync(this.changelogPath, 'utf8');
		} catch (error) {
			this.logger.warn(
				`[release-notes] Failed to read changelog at ${this.changelogPath}: ${error.message}`,
			);
			return {
				version: '0.0.0',
				generatedAt: null,
				branch: 'master',
				sinceTag: null,
				sinceDate: null,
				entries: [],
				reason: 'changelog_read_failed',
				error: sanitizeReleaseNoteText(error.message),
			};
		}

		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
				return {
					version: parsed && typeof parsed.version === 'string' ? parsed.version : '0.0.0',
					generatedAt: null,
					branch: 'master',
					sinceTag: null,
					sinceDate: null,
					entries: [],
					reason: 'changelog_malformed',
				};
			}
			return {
				version: typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.0.0',
				generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : null,
				branch: typeof parsed.branch === 'string' && parsed.branch ? parsed.branch : 'master',
				sinceTag: typeof parsed.sinceTag === 'string' ? parsed.sinceTag : null,
				sinceDate: typeof parsed.sinceDate === 'string' ? parsed.sinceDate : null,
				entries: parsed.entries.map(sanitizeEntry).filter(Boolean),
				reason: typeof parsed.reason === 'string' ? parsed.reason : null,
				error: typeof parsed.error === 'string' ? sanitizeReleaseNoteText(parsed.error) : null,
			};
		} catch (error) {
			this.logger.warn(
				`[release-notes] Failed to parse changelog JSON at ${this.changelogPath}: ${error.message}`,
			);
			return {
				version: '0.0.0',
				generatedAt: null,
				branch: 'master',
				sinceTag: null,
				sinceDate: null,
				entries: [],
				reason: 'changelog_parse_failed',
				error: sanitizeReleaseNoteText(error.message),
			};
		}
	}

	loadChangelogCached({ forceReload = false } = {}) {
		const now = Date.now();
		const stat = this._statChangelog();
		const mtimeMatches =
			this._cachedMtimeMs === stat.mtimeMs && this._cachedSize === stat.size;
		if (
			!forceReload &&
			this._cached &&
			mtimeMatches &&
			now - this._cachedAt < this._cacheTtlMs
		) {
			return this._cached;
		}
		this._cached = this.loadChangelog();
		this._cachedAt = now;
		this._cachedMtimeMs = stat.mtimeMs;
		this._cachedSize = stat.size;
		return this._cached;
	}

	parseLimit(rawLimit) {
		if (rawLimit === undefined) return DEFAULT_LIMIT;
		let parsed;
		if (typeof rawLimit === 'number') {
			parsed = rawLimit;
		} else if (typeof rawLimit === 'string') {
			const trimmed = rawLimit.trim();
			if (!/^\d+$/.test(trimmed)) return null;
			parsed = Number.parseInt(trimmed, 10);
		} else {
			return null;
		}
		return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_LIMIT ? parsed : null;
	}

	parseTypes(rawTypes) {
		if (rawTypes === undefined) return undefined;
		if (typeof rawTypes !== 'string') {
			return { error: 'Invalid changelog type(s). Provide a comma-separated string.' };
		}
		const items = rawTypes
			.split(',')
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean);
		if (items.length === 0) return undefined;
		const invalid = items.filter((t) => !VALID_TYPES.has(t));
		if (invalid.length > 0) {
			return { error: `Invalid changelog type(s): ${invalid.join(', ')}` };
		}
		return Array.from(new Set(items));
	}

	parseSince(rawSince) {
		if (rawSince === undefined) return undefined;
		const iso = parseStrictIsoDate(rawSince);
		if (!iso) {
			return { error: 'Invalid since date. Use an ISO-8601 timestamp or YYYY-MM-DD.' };
		}
		return iso;
	}

	_filterAndSortEntries(sourceEntries, { limit, types, since } = {}) {
		let entries = Array.isArray(sourceEntries) ? sourceEntries : [];

		if (Array.isArray(types) && types.length > 0) {
			const set = new Set(types);
			entries = entries.filter((entry) => entry && set.has(entry.type));
		}

		if (since) {
			const sinceTs = Date.parse(since);
			if (!Number.isNaN(sinceTs)) {
				entries = entries.filter((entry) => {
					if (!entry || typeof entry.mergedAt !== 'string') return false;
					const ts = Date.parse(entry.mergedAt);
					return !Number.isNaN(ts) && ts >= sinceTs;
				});
			}
		}

		const sorted = entries
			.slice()
			.sort((a, b) => safeTimestampMs(b && b.mergedAt) - safeTimestampMs(a && a.mergedAt));

		const bounded = Number.isInteger(limit) && limit > 0 ? sorted.slice(0, limit) : sorted;
		return bounded.map(cloneEntry);
	}

	listEntries({ limit, types, since } = {}) {
		const changelog = this.loadChangelogCached();
		return this._filterAndSortEntries(changelog.entries, { limit, types, since });
	}

	getVersion(version) {
		if (!version || typeof version !== 'string') return null;
		const changelog = this.loadChangelogCached();
		const entries = changelog.entries || [];
		if (changelog.version === version && !changelog.reason) {
			return {
				version: changelog.version,
				generatedAt: changelog.generatedAt,
				branch: changelog.branch,
				sinceTag: changelog.sinceTag,
				sinceDate: changelog.sinceDate,
				entries: this._filterAndSortEntries(entries),
			};
		}

		const parsedIso = parseStrictIsoDate(version);
		if (!parsedIso) {
			return null;
		}
		return {
			version,
			generatedAt: parsedIso,
			branch: changelog.branch,
			sinceTag: changelog.sinceTag,
			sinceDate: changelog.sinceDate,
			entries: this._filterAndSortEntries(entries, { since: parsedIso }),
		};
	}

	getSummary({ limit, types, since } = {}) {
		const changelog = this.loadChangelogCached();
		const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
		const entries = this._filterAndSortEntries(changelog.entries, {
			limit: safeLimit,
			types,
			since,
		});
		const counts = entries.reduce((acc, entry) => {
			const typeKey = entry && typeof entry.type === 'string' ? entry.type : 'other';
			acc[typeKey] = (acc[typeKey] || 0) + 1;
			return acc;
		}, {});
		const days = entries.reduce((acc, entry) => {
			if (!entry || typeof entry.mergedAt !== 'string') return acc;
			const ts = Date.parse(entry.mergedAt);
			if (Number.isNaN(ts)) return acc;
			const day = new Date(ts).toISOString().slice(0, 10);
			acc[day] = (acc[day] || 0) + 1;
			return acc;
		}, {});
		return {
			version: changelog.version,
			generatedAt: changelog.generatedAt,
			branch: changelog.branch,
			sinceTag: changelog.sinceTag,
			sinceDate: changelog.sinceDate,
			reason: changelog.reason || null,
			total: entries.length,
			counts,
			days,
			entries,
		};
	}
}

module.exports = {
	ReleaseNotesService,
	DEFAULT_LIMIT,
	MAX_LIMIT,
	VALID_TYPES,
	sanitizeReleaseNoteText,
};

const defaultService = new ReleaseNotesService();
module.exports.releaseNotesService = defaultService;
