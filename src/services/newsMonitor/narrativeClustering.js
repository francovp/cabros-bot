'use strict';

/**
 * Narrative clustering for news-monitor alerts.
 *
 * Collapses multi-article, multi-symbol bursts about the same underlying
 * story into a single "story" alert. The clustering pass is opt-in
 * (`ENABLE_NEWS_NARRATIVE_CLUSTERING=true`) and always fails open: any
 * internal error returns the original alerts as one cluster per article
 * so the existing per-symbol dedup flow is unchanged.
 *
 * The clustering key is a deterministic hash of the normalized headline
 * (so the same story across two requests receives the same cluster id)
 * and the cluster window is bounded by `DEFAULT_CLUSTER_WINDOW_MS` (10
 * minutes) so out-of-window stories split into independent clusters.
 */

const { createHash } = require('node:crypto');
const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
const { smartEscapeMarkdownV2 } = require('../notification/formatters/markdownV2Formatter');

const DEFAULT_CLUSTER_WINDOW_MS = 10 * 60 * 1000;
const MIN_CLUSTER_WINDOW_MS = 60 * 1000;
const MAX_CLUSTER_WINDOW_MS = 60 * 60 * 1000;
const SHINGLE_SIZE = 2;
const MIN_SHINGLE_OVERLAP = 0.6;
const MIN_TICKER_OVERLAP = 1;

// Static regulator/authority entity set used as a fall-back when Gemini
// does not return structured entities. Keep the list short and
// US-centric; non-US regulators surface as organizations instead.
const REGULATOR_TOKENS = Object.freeze([
	'SEC', 'CFTC', 'FCA', 'FINRA', 'ESMA', 'MAS', 'FSA', 'BaFin', 'SFC', 'ASIC',
]);

// Cached / replaceable `extractEntities` so tests can inject failures.
let _extractEntitiesImpl = defaultExtractEntities;

function defaultExtractEntities(text) {
	if (typeof text !== 'string' || text.trim() === '') {
		return { tickers: [], organizations: [], regulators: [] };
	}

	const cleaned = text.replace(/\s+/g, ' ').trim();
	const tickers = new Set();
	const organizations = new Set();
	const regulators = new Set();

	// Explicit crypto-style tickers: AAAA, AAAAUSDT, AAAA.USDT, AAAA/BUSD, AAAA-BUSD.
	const tickerRe = /\b[A-Z]{2,10}(?:\.USDT|\.BUSD|\.USDC|\.BTC|\/USDT|\/BUSD|\/USDC|-USDT|-BUSD|-USDC|USDT|BUSD|USDC|BTC)\b/gi;
	let match;
	while ((match = tickerRe.exec(cleaned)) !== null) {
		tickers.add(match[0].toUpperCase());
	}

	// Uppercase bare tickers (e.g. AAPL, NVDA, TSLA) of length 2-5 in ALL-CAPS form.
	const bareTickerRe = /\b[A-Z]{2,5}\b/g;
	while ((match = bareTickerRe.exec(cleaned)) !== null) {
		const word = match[0];
		if (word === word.toUpperCase() && !REGULATOR_TOKENS.includes(word)) {
			tickers.add(word);
		}
	}

	// Regulator matchers (case-insensitive).
	const upper = cleaned.toUpperCase();
	for (const token of REGULATOR_TOKENS) {
		const tokenRe = new RegExp(`\\b${token}\\b`, 'i');
		if (tokenRe.test(upper)) {
			regulators.add(token);
		}
	}

	// Capitalized multi-case words: capture named organizations and projects like
	// Binance, Coinbase, Tether, BlackRock (require at least one lowercase letter so
	// ALL-CAPS tickers/acronyms like BTC, ETH, ETF are never double-counted as orgs).
	const stopWords = new Set([
		'The', 'And', 'For', 'With', 'From', 'This', 'That', 'After', 'Before',
		'Today', 'Yesterday', 'New', 'Old', 'First', 'Last', 'Over', 'Under',
		'Says', 'Told', 'Has', 'Have', 'Had', 'Will', 'Would',
		'Could', 'Should', 'Into', 'Out', 'Via', 'Per', 'Why', 'How', 'What',
		'When', 'Where', 'Which', 'Who', 'Whose',
		'Market', 'Update', 'News', 'Alert', 'Report',
	]);
	const orgRe = /\b[A-Z][a-z][a-zA-Z]+\b/g;
	while ((match = orgRe.exec(cleaned)) !== null) {
		const word = match[0];
		if (stopWords.has(word)) continue;
		if (REGULATOR_TOKENS.includes(word.toUpperCase())) continue;
		if (tickers.has(word.toUpperCase())) continue;
		organizations.add(word);
	}

	return {
		tickers: Array.from(tickers),
		organizations: Array.from(organizations),
		regulators: Array.from(regulators),
	};
}

function extractEntities(text) {
	try {
		return _extractEntitiesImpl(text);
	} catch (_error) {
		return { tickers: [], organizations: [], regulators: [] };
	}
}

function __setExtractEntitiesForTest(impl) {
	const previous = _extractEntitiesImpl;
	_extractEntitiesImpl = typeof impl === 'function' ? impl : defaultExtractEntities;
	return previous;
}

function normalizeHeadline(headline) {
	if (typeof headline !== 'string') return '';
	return headline
		.replace(/[^\p{L}\p{N}\s]+/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
}

function tokenize(text) {
	const normalized = normalizeHeadline(text);
	return normalized ? normalized.split(' ') : [];
}

function buildShingles(tokens, size = SHINGLE_SIZE) {
	if (!Array.isArray(tokens) || tokens.length < size) {
		return [];
	}
	const shingles = new Set();
	for (let i = 0; i <= tokens.length - size; i += 1) {
		shingles.add(tokens.slice(i, i + size).join(' '));
	}
	return Array.from(shingles);
}

function jaccard(a, b) {
	if (!a || !b || a.length === 0 || b.length === 0) return 0;
	const setA = new Set(a);
	const setB = new Set(b);
	let intersection = 0;
	for (const item of setA) {
		if (setB.has(item)) intersection += 1;
	}
	const union = setA.size + setB.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

function computeShingleOverlap(a, b) {
	const tokensA = tokenize(a);
	const tokensB = tokenize(b);
	if (tokensA.length === 0 || tokensB.length === 0) return 0;
	const shinglesA = buildShingles(tokensA);
	const shinglesB = buildShingles(tokensB);
	if (shinglesA.length === 0 || shinglesB.length === 0) return 0;
	return jaccard(shinglesA, shinglesB);
}

function tickerOverlap(a, b) {
	if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) {
		return 0;
	}
	const setA = new Set(a.map((t) => String(t).toUpperCase()));
	let count = 0;
	for (const ticker of b) {
		if (setA.has(String(ticker).toUpperCase())) count += 1;
	}
	return count;
}

function buildClusterKey(alert = {}) {
	const headline = typeof alert.headline === 'string' ? alert.headline.trim() : '';
	if (!headline) return null;
	return createHash('sha256').update(normalizeHeadline(headline)).digest('hex');
}

function resolveClusterWindowMs() {
	const configured = getRuntimeConfig().NEWS_NARRATIVE_CLUSTER_WINDOW_MS;
	if (!Number.isFinite(configured)) return DEFAULT_CLUSTER_WINDOW_MS;
	return Math.min(Math.max(configured, MIN_CLUSTER_WINDOW_MS), MAX_CLUSTER_WINDOW_MS);
}

function pickPrimary(alerts) {
	return alerts.reduce((best, current) => {
		if (!best) return current;
		const bestScore = (Number(best.confidence) || 0) + Math.abs(Number(best.sentimentScore) || 0) * 0.1;
		const currentScore = (Number(current.confidence) || 0) + Math.abs(Number(current.sentimentScore) || 0) * 0.1;
		return currentScore > bestScore ? current : best;
	}, null);
}

function isAlertWithinWindow(anchor, candidate, now, windowMs) {
	const anchorTs = Number(anchor.timestamp);
	const candidateTs = Number(candidate.timestamp);
	if (!Number.isFinite(anchorTs) || !Number.isFinite(candidateTs)) {
		return false;
	}
	return (now - anchorTs) <= windowMs
		&& (now - candidateTs) <= windowMs
		&& Math.abs(candidateTs - anchorTs) <= windowMs;
}

function sameStory(a, b) {
	const entitiesA = a.__entities || extractEntities(a.headline);
	const entitiesB = b.__entities || extractEntities(b.headline);
	const tickersShared = tickerOverlap(entitiesA.tickers, entitiesB.tickers);
	const regulatorsShared = tickerOverlap(entitiesA.regulators, entitiesB.regulators);
	const organizationsShared = tickerOverlap(entitiesA.organizations, entitiesB.organizations);
	const overlap = (a.__shingles && b.__shingles)
		? jaccard(a.__shingles, b.__shingles)
		: computeShingleOverlap(a.headline, b.headline);
	const matches = [
		tickersShared >= MIN_TICKER_OVERLAP,
		regulatorsShared >= 1,
		organizationsShared >= 1,
		overlap >= MIN_SHINGLE_OVERLAP,
	];
	const matchCount = matches.filter(Boolean).length;
	if (matchCount >= 2) {
		return true;
	}
	const tokensA = a.__tokens || tokenize(a.headline);
	const keyA = a.__clusterKey || buildClusterKey(a);
	const keyB = b.__clusterKey || buildClusterKey(b);
	return Boolean(keyA && keyA === keyB && tokensA.length >= 3);
}

function stripInternalClusterFields(alert) {
	if (!alert || typeof alert !== 'object') return alert;
	const {
		__clusterKey,
		__entities,
		__shingles,
		__tokens,
		...cleanAlert
	} = alert;
	return cleanAlert;
}

function clusterAlerts(alerts, options = {}) {
	if (!Array.isArray(alerts) || alerts.length === 0) return [];
	const now = Number.isFinite(options.now) ? options.now : Date.now();
	const windowMs = resolveClusterWindowMs();

	try {
		// Filter alerts that are eligible for clustering (have a cluster key + timestamp)
		// and precompute entities/shingles once per alert. Call `_extractEntitiesImpl`
		// directly inside this try block so an unexpected extractor failure triggers fail-open.
		const eligible = alerts
			.filter((alert) => alert && typeof alert === 'object')
			.map((alert) => {
				const clusterKey = buildClusterKey(alert);
				if (!clusterKey || !Number.isFinite(Number(alert.timestamp))) {
					return null;
				}
				const tokens = tokenize(alert.headline);
				return {
					...alert,
					__clusterKey: clusterKey,
					__tokens: tokens,
					__shingles: buildShingles(tokens),
					__entities: _extractEntitiesImpl(alert.headline),
				};
			})
			.filter(Boolean);

		if (eligible.length === 0) return [];

		// Sort by timestamp so the window comparison is deterministic.
		eligible.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));

		// Group eligible alerts by story similarity inside the bounded cluster window.
		const stories = [];
		for (const alert of eligible) {
			let placed = false;
			for (const story of stories) {
				const anchor = story[0];
				if (!isAlertWithinWindow(anchor, alert, now, windowMs)) {
					continue;
				}
				if (sameStory(anchor, alert)) {
					story.push(alert);
					placed = true;
					break;
				}
			}
			if (!placed) {
				stories.push([alert]);
			}
		}

		return stories.map((story) => buildClusterFromAlerts(story));
	} catch (_error) {
		// Fail open: emit one cluster per alert so the existing flow is unchanged.
		return alerts
			.filter((alert) => alert && typeof alert === 'object')
			.map((alert) => buildClusterFromAlerts([alert]));
	}
}

function buildClusterFromAlerts(alerts) {
	const primaryWithMeta = pickPrimary(alerts) || alerts[0];
	const clusterId = (primaryWithMeta && primaryWithMeta.__clusterKey) || buildClusterKey(primaryWithMeta) || null;
	const cleanAlerts = alerts.map(stripInternalClusterFields);
	const primary = stripInternalClusterFields(primaryWithMeta);
	const symbols = Array.from(new Set(
		cleanAlerts
			.map((alert) => (typeof alert.symbol === 'string' ? alert.symbol : null))
			.filter(Boolean),
	));
	const firstSeenAt = cleanAlerts.reduce((min, alert) => {
		const ts = Number(alert.timestamp);
		if (!Number.isFinite(ts)) return min;
		return min === null || ts < min ? ts : min;
	}, null);
	return {
		id: clusterId,
		headline: primary && typeof primary.headline === 'string' ? primary.headline : null,
		articleCount: cleanAlerts.length,
		primarySymbols: symbols,
		symbols,
		firstSeenAt,
		alerts: cleanAlerts,
		primary,
	};
}

function summarizeClusters(clusters = []) {
	if (!Array.isArray(clusters) || clusters.length === 0) {
		return { clusterCount: 0, articleCount: 0, collapsedCount: 0 };
	}
	const articleCount = clusters.reduce((sum, cluster) => sum + (cluster.articleCount || 0), 0);
	return {
		clusterCount: clusters.length,
		articleCount,
		collapsedCount: Math.max(0, articleCount - clusters.length),
	};
}

function isEnabled() {
	return getRuntimeConfig().ENABLE_NEWS_NARRATIVE_CLUSTERING === true;
}

function buildNarrativeClusterMetadata(cluster) {
	if (!cluster || !cluster.id) {
		return null;
	}
	return {
		id: cluster.id,
		headline: cluster.headline,
		articleCount: cluster.articleCount,
		primarySymbols: cluster.primarySymbols,
		firstSeenAt: cluster.firstSeenAt,
	};
}

function attachNarrativeClusterToAlert(alert, cluster) {
	const metadata = buildNarrativeClusterMetadata(cluster);
	if (!alert || !metadata) {
		return alert;
	}
	alert.enriched = {
		...(alert.enriched || {}),
		narrativeCluster: metadata,
	};
	return alert;
}

/**
 * Build a single consolidated story alert for a multi-symbol narrative cluster.
 * Omits any alert-detail URL because no authorized alert-detail web link exists
 * for news-monitor batches.
 *
 * @param {Object} cluster - Cluster produced by clusterAlerts()
 * @returns {Object} Alert payload ready for sendWithNotificationRouting()
 */
function buildConsolidatedStoryAlert(cluster) {
	const primary = (cluster && cluster.primary) || (cluster && Array.isArray(cluster.alerts) && cluster.alerts[0]) || {};
	const symbols = Array.isArray(cluster && cluster.symbols) && cluster.symbols.length > 0
		? cluster.symbols
		: (primary.symbol ? [primary.symbol] : []);
	const headline = (cluster && cluster.headline) || primary.headline || 'Market story detected';
	const storyTitle = `🗞 Story: ${headline} — affects ${symbols.length} symbols (${symbols.join(', ')})`;

	const dedupedSources = [];
	const seenSourceKeys = new Set();
	const dedupedCitations = [];
	const seenCitationUrls = new Set();
	for (const alert of (cluster && cluster.alerts) || []) {
		if (Array.isArray(alert && alert.sources)) {
			for (const src of alert.sources) {
				const key = typeof src === 'string' ? src : (src && src.url) || JSON.stringify(src);
				if (key && !seenSourceKeys.has(key)) {
					seenSourceKeys.add(key);
					dedupedSources.push(src);
				}
			}
		}
		const citations = alert && alert.enriched && Array.isArray(alert.enriched.citations)
			? alert.enriched.citations
			: [];
		for (const citation of citations) {
			if (citation && citation.url && !seenCitationUrls.has(citation.url)) {
				seenCitationUrls.add(citation.url);
				dedupedCitations.push(citation);
			}
		}
	}

	const primaryExtraText = primary.enriched && typeof primary.enriched.extraText === 'string'
		? primary.enriched.extraText
		: '';
	const escapeExtraValue = (value) => smartEscapeMarkdownV2(String(value))
		.replaceAll('_', '\\_')
		.replaceAll('*', '\\*');
	const articleCount = cluster.articleCount || symbols.length;
	const clusterLine = `_Narrative Cluster: ${escapeExtraValue(articleCount)} alerts across ${escapeExtraValue(symbols.length)} symbols \\(${escapeExtraValue(symbols.join(', '))}\\)_`;
	const extraText = [primaryExtraText, clusterLine].filter(Boolean).join('\n');
	const metadata = buildNarrativeClusterMetadata(cluster);
	const cleanPrimary = stripInternalClusterFields(primary);

	return {
		...cleanPrimary,
		symbol: cleanPrimary.symbol || symbols[0],
		symbols,
		source: 'news-monitor',
		headline,
		sources: dedupedSources.slice(0, 3),
		text: storyTitle,
		enriched: {
			...(cleanPrimary.enriched || {}),
			originalText: storyTitle,
			citations: dedupedCitations.slice(0, 3),
			extraText,
			...(metadata ? { narrativeCluster: metadata } : {}),
		},
	};
}

module.exports = {
	DEFAULT_CLUSTER_WINDOW_MS,
	MIN_CLUSTER_WINDOW_MS,
	MAX_CLUSTER_WINDOW_MS,
	extractEntities,
	computeShingleOverlap,
	buildClusterKey,
	clusterAlerts,
	summarizeClusters,
	isEnabled,
	buildNarrativeClusterMetadata,
	attachNarrativeClusterToAlert,
	buildConsolidatedStoryAlert,
	__setExtractEntitiesForTest,
};
