'use strict';

/* global document, window, globalThis */

const i18n = (typeof window !== 'undefined' && (window.CabrosAdminI18n || window.i18n))
	|| (typeof globalThis !== 'undefined' && (globalThis.CabrosAdminI18n || globalThis.i18n))
	|| { t: (k, opts) => (opts && opts.default !== undefined ? opts.default : k), resolveLocale: () => 'en', getLocale: () => 'en', setLocale: () => 'en' };

const VIEWS = {
	status: [{ method: 'GET', path: '/api/status', label: 'Refresh status' }],
	presets: [
		{ method: 'GET', path: '/api/scanner-presets', label: 'Load presets' },
		{ method: 'POST', path: '/api/scanner-presets', label: 'Create preset' },
	],
	subscribers: [
		{ method: 'GET', path: '/api/alert-subscribers', label: 'Load subscribers' },
		{ method: 'POST', path: '/api/alert-subscribers', label: 'Create subscriber' },
	],
	jobs: [{ method: 'POST', path: '/api/jobs/tradingview-analysis', label: 'Create job' }],
	analysis: [
		{
			method: 'POST', path: '/api/webhook/symbol-analysis', label: 'Symbol analysis',
			renderSuccess: (data) => symbolAnalysisResult(data),
		},
		{
			method: 'POST', path: '/api/webhook/expanded-analysis-alert', label: 'Expanded analysis',
			renderSuccess: (data) => analysisReportResult(data),
		},
		{
			method: 'POST', path: '/api/webhook/market-scanner-alert', label: 'Market scanner',
			renderSuccess: (data) => analysisReportResult(data),
		},
		{
			method: 'POST', path: '/api/webhook/volume-confirmation', label: 'Volume confirmation',
			renderSuccess: (data) => volumeConfirmationResult(data),
		},
		{
			method: 'POST', path: '/api/news-monitor', label: 'News monitor',
			renderSuccess: (data) => newsMonitorResults(data),
		},
		{
			method: 'POST', path: '/api/operations/estimate', label: 'Cost estimate (dryRun=cost)',
			renderSuccess: (data) => costEstimateResult(data),
		},
	],
};

const VIEW_ACTIONS = {
	alerts: [
		{
			method: 'GET', path: '/api/alerts/{alertId}', label: 'Get alert by ID',
			renderSuccess: (data) => (data && data.alert ? createAlertDetailPanel(data.alert) : null),
		},
		{
			method: 'POST', path: '/api/alerts/{alertId}/replay', label: 'Replay alert',
			confirm: 'Replay this alert?',
			renderSuccess: (data) => {
				const chips = deliveryChips(data && data.results);
				return chips.children.length ? chips : null;
			},
		},
		{
			method: 'POST', path: '/api/alerts/batch/replay', label: 'Batch replay alerts',
			confirm: 'Replay selected alerts?',
		},
		{
			method: 'POST', path: '/api/alerts/batch/export', label: 'Batch export alerts',
		},
		{
			method: 'POST', path: '/api/alerts/batch/delete', label: 'Batch delete alerts',
			confirm: 'Delete selected alerts? This action cannot be undone.',
		},
	],
	presets: [
		{ method: 'PUT', path: '/api/scanner-presets/{id}', label: 'Update preset' },
		{
			method: 'POST', path: '/api/scanner-presets/{id}/run', label: 'Run preset',
			confirm: 'Run this scanner preset?',
			renderSuccess: (data) => analysisReportResult(data),
		},
		{
			method: 'DELETE', path: '/api/scanner-presets/{id}', label: 'Delete preset',
			confirm: 'Delete this scanner preset?',
		},
	],
	subscribers: [
		{ method: 'PATCH', path: '/api/alert-subscribers/{id}', label: 'Update subscriber' },
		{
			method: 'POST', path: '/api/alert-subscribers/{id}/test', label: 'Test subscriber ping',
			confirm: 'Send test webhook ping to this subscriber?',
		},
		{
			method: 'DELETE', path: '/api/alert-subscribers/{id}', label: 'Delete subscriber',
			confirm: 'Delete this alert subscriber webhook?',
		},
	],
};

const STATUS_DEFINITION = { method: 'GET', path: '/api/status', label: 'Refresh status' };
// GET is a viewer-level read, POST is an operator-level mutation that spends real
// outbound provider quota, so the two carry different roles and the run confirms first.
const SELFTEST_DEFINITION = {
	method: 'GET', path: '/api/selftest', label: 'Load self-test', requiredRole: 'admin.viewer',
};
const SELFTEST_RUN_DEFINITION = {
	method: 'POST',
	path: '/api/selftest/run',
	label: 'Run self-test',
	requiredRole: 'admin.operator',
	confirm: 'Run the self-test now? It makes real outbound checks against external providers.',
};
const RELEASE_NOTES_DEFINITION = {
	method: 'GET', path: '/api/release-notes', label: 'Load release notes', requiredRole: 'admin.viewer',
};
const RELEASE_NOTES_VERSION_DEFINITION = {
	method: 'GET', path: '/api/release-notes/{version}', label: 'Load release notes snapshot', requiredRole: 'admin.viewer',
};
const STATUS_LABELS = {
	ready: 'Ready',
	disabled: 'Disabled',
	misconfigured: 'Needs attention',
};
const DISPLAY_LABELS = {
	telegram: 'Telegram',
	whatsapp: 'WhatsApp',
	discord: 'Discord',
	tradingViewMcp: 'TradingView MCP',
	tradingViewMcpEnrichment: 'TradingView MCP enrichment',
	tradingViewVolumeConfirmation: 'TradingView volume confirmation',
	tradingViewConfluenceEnrichment: 'TradingView confluence enrichment',
	tradingViewConfluenceMultiTimeframe: 'TradingView multi-timeframe confluence',
	newsMonitorLlm: 'News monitor LLM',
	llmAlertEnrichment: 'LLM alert enrichment',
	newsMonitorDedup: 'News monitor deduplication',
	signalOutcomeWorker: 'Signal outcome worker',
	idempotencyStorage: 'Idempotency storage',
	scannerPresetStorage: 'Scanner preset storage',
	symbolAnalysisStorage: 'Symbol analysis storage',
	alertSubscribers: 'Alert subscribers',
	alertSubscriberStorage: 'Alert subscriber storage',
	cloudflareAig: 'Cloudflare AI Gateway',
};

const VIEW_TITLES = {
	overview: 'Overview',
	status: 'Status',
	diagnostics: 'Diagnostics',
	trading: 'Trading',
	alerts: 'Alerts',
	analytics: 'Analytics',
	feedback: 'Feedback',
	outcomes: 'Outcomes',
	presets: 'Presets',
	subscribers: 'Subscribers',
	jobs: 'Jobs',
	orders: 'Orders',
	analysis: 'Analysis',
	symbolAnalysis: 'Symbol analysis',
	newsMonitor: 'News monitor',
	whatChanged: 'What changed',
	playground: 'Playground',
};
const CONSOLE_TITLE_BASE = 'Cabros Bot Console';

// Closed set: a `view` value outside it must fall back, never render a blank workspace.
const DEFAULT_CONSOLE_VIEW = 'overview';
const FIREBASE_SIGN_IN_LANDING_VIEW = 'status';
const CONSOLE_VIEW_NAMES = Object.freeze(Object.keys(VIEW_TITLES));

// Scope prefixes keep the alerts summary and export filter sets independent, because
// they are two separate forms with separate defaults.
const FILTER_SCOPE_VIEWS = Object.freeze({
	trading: 'trading',
	'alerts.list': 'alerts',
	'alerts.summary': 'alerts',
	'alerts.export': 'alerts',
	'analytics.filters': 'analytics',
	'feedback.filters': 'feedback',
	'outcomes.list': 'outcomes',
	'outcomes.summary': 'outcomes',
	'outcomes.calibration': 'outcomes',
	'newsMonitor.summary': 'newsMonitor',
	'newsMonitor.analyses': 'newsMonitor',
	'symbolAnalysis.summary': 'symbolAnalysis',
	'symbolAnalysis.list': 'symbolAnalysis',
});

const DEFAULT_BACKEND_ORIGIN = 'https://openclaw.tail5e4271.ts.net';
const ALLOWED_BACKEND_ORIGINS = new Set([
	DEFAULT_BACKEND_ORIGIN,
	'https://cabros-bot-production.up.railway.app',
]);

const getAllowedBackendOrigin = (value) => {
	try {
		const origin = new URL(value).origin;
		return ALLOWED_BACKEND_ORIGINS.has(origin) ? origin : '';
	} catch (_) {
		return '';
	}
};

const getApiBaseUrl = () => {
	try {
		const stored = typeof window !== 'undefined' && window.localStorage && window.localStorage.getItem('cabros_backend_origin');
		const storedOrigin = getAllowedBackendOrigin(stored);
		if (storedOrigin) return storedOrigin;
		const urlParams = typeof window !== 'undefined' && window.location ? new URLSearchParams(window.location.search) : null;
		const param = urlParams && urlParams.get('backend');
		const paramOrigin = getAllowedBackendOrigin(param);
		if (paramOrigin) return paramOrigin;
		if (typeof window !== 'undefined' && window.location && (window.location.hostname.endsWith('web.app') || window.location.hostname.endsWith('firebaseapp.com'))) {
			return DEFAULT_BACKEND_ORIGIN;
		}
		const pathname = typeof window !== 'undefined' && window.location && window.location.pathname;
		const mount = typeof pathname === 'string' && pathname.match(/^(.*)\/admin(?:\/|$)/);
		if (mount && mount[1] && !mount[1].startsWith('//')) return mount[1];
	} catch (_) {
		// Fallback safely
	}
	return '';
};

const getWindowLocation = () => (typeof window !== 'undefined' && window.location ? window.location : null);

const readConsoleSearch = () => {
	try {
		const location = getWindowLocation();
		return location && typeof location.search === 'string' ? location.search : '';
	} catch (_) {
		return '';
	}
};

const readConsoleParams = () => {
	try {
		return new URLSearchParams(readConsoleSearch());
	} catch (_) {
		return new URLSearchParams();
	}
};

const safeDecodeURIComponent = (value) => {
	if (typeof value !== 'string') return '';
	try {
		return decodeURIComponent(value);
	} catch (_) {
		return value;
	}
};

const readConsoleHash = () => {
	try {
		const location = getWindowLocation();
		return location && typeof location.hash === 'string' ? location.hash : '';
	} catch (_) {
		return '';
	}
};

const parseConsoleHash = (rawHash) => {
	if (!rawHash || typeof rawHash !== 'string') return null;
	const trimmed = rawHash.replace(/^#\/?/, '').replace(/\/+$/, '').trim();
	if (!trimmed) return null;

	const alertTradeMatch = trimmed.match(/^alerts\/([^/]+)(?:\/trade)?$/i);
	if (alertTradeMatch) {
		return {
			view: 'alerts',
			alertId: safeDecodeURIComponent(alertTradeMatch[1]),
			raw: rawHash,
		};
	}

	const tradeMatch = trimmed.match(/^trade(?:\/([^/]+))?$/i);
	if (tradeMatch) {
		if (tradeMatch[1]) {
			return {
				view: 'alerts',
				alertId: safeDecodeURIComponent(tradeMatch[1]),
				raw: rawHash,
			};
		}
		return {
			view: 'trading',
			raw: rawHash,
		};
	}

	if (/^release[-_]?notes$/i.test(trimmed)) {
		return {
			view: 'whatChanged',
			raw: rawHash,
		};
	}

	const normalizedView = CONSOLE_VIEW_NAMES.find(
		(v) => v.toLowerCase() === trimmed.toLowerCase().replace(/[-_]/g, ''),
	);
	if (normalizedView) {
		return {
			view: normalizedView,
			raw: rawHash,
		};
	}

	return {
		view: trimmed,
		unrecognised: true,
		raw: rawHash,
	};
};

const resolveConsoleView = (value) => {
	const name = typeof value === 'string' ? value.trim() : '';
	return CONSOLE_VIEW_NAMES.includes(name) ? name : DEFAULT_CONSOLE_VIEW;
};

const readConsoleUrlState = () => {
	const params = readConsoleParams();
	const hashState = parseConsoleHash(readConsoleHash());

	if (hashState) {
		const view = resolveConsoleView(hashState.view);
		return {
			view,
			viewRequested: true,
			viewRecognised: !hashState.unrecognised && CONSOLE_VIEW_NAMES.includes(view),
			alertId: hashState.alertId || null,
			params,
			hash: hashState.raw,
		};
	}

	const requested = params.get('view');
	const view = resolveConsoleView(requested);
	return {
		view,
		viewRequested: requested !== null,
		viewRecognised: view === requested,
		alertId: null,
		params,
		hash: '',
	};
};

const filterParamsForView = (view, params) => {
	const source = params || readConsoleParams();
	const carried = {};
	Object.keys(FILTER_SCOPE_VIEWS).forEach((scope) => {
		if (FILTER_SCOPE_VIEWS[scope] !== view) return;
		const prefix = `${scope}.`;
		source.forEach((value, key) => {
			if (key.startsWith(prefix)) carried[key] = value;
		});
	});
	return carried;
};

const buildConsoleUrl = (view, filterParams = {}, explicitHash = null) => {
	const location = getWindowLocation();
	let pathname = '';
	try {
		pathname = (location && location.pathname) || '';
	} catch (_) {
		pathname = '';
	}
	const params = new URLSearchParams();
	readConsoleParams().forEach((value, key) => {
		const ownsFilterScope = Object.keys(FILTER_SCOPE_VIEWS).some((scope) => key.startsWith(`${scope}.`));
		if (key !== 'view' && !ownsFilterScope) params.set(key, value);
	});
	if (typeof i18n !== 'undefined') {
		const currentLang = i18n.getLocale();
		if (params.has('lang') || currentLang !== 'en') {
			if (currentLang === 'en') {
				params.delete('lang');
			} else {
				params.set('lang', currentLang);
			}
		}
	}
	params.set('view', view);
	Object.entries(filterParams).forEach(([key, value]) => {
		if (value !== undefined && value !== null && value !== '') params.set(key, value);
	});
	const search = params.toString();
	const base = `${pathname}${search ? `?${search}` : ''}`;
	if (explicitHash) {
		const formattedHash = explicitHash.startsWith('#') ? explicitHash : `#${explicitHash}`;
		return `${base}${formattedHash}`;
	}
	return base;
};

const writeConsoleUrl = (url, { replace = false } = {}) => {
	const history = typeof window !== 'undefined' ? window.history : null;
	if (!history) return false;
	try {
		if (replace && typeof history.replaceState === 'function') history.replaceState({}, '', url);
		else if (!replace && typeof history.pushState === 'function') history.pushState({}, '', url);
		else return false;
		return true;
	} catch (_) {
		return false;
	}
};

let contractPromise;
let authConfigPromise;
let firebaseSdkPromise;
let detachActiveViewPoll = null;
let currentConsoleView = DEFAULT_CONSOLE_VIEW;
let authState = { enabled: false, auth: null, user: null, role: null };

const CONTRACT_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.CONTRACT_TIMEOUT_MS
	? window.CabrosAdminRequest.CONTRACT_TIMEOUT_MS : 8000;
const API_REQUEST_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.API_REQUEST_TIMEOUT_MS
	? window.CabrosAdminRequest.API_REQUEST_TIMEOUT_MS : 30000;

// Volume confirmation budget breakdown:
// - 3 sequential TradingView MCP JSON-RPC requests (initialize, notifications/initialized, tools/call)
// - Max TRADINGVIEW_MCP_TIMEOUT_MS: 120,000 ms per RPC
// - Ingress, route handling, Firestore claim, and network transport overhead: 30,000 ms
const VOLUME_CONFIRMATION_MCP_CALLS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.VOLUME_CONFIRMATION_MCP_CALLS
	? window.CabrosAdminRequest.VOLUME_CONFIRMATION_MCP_CALLS : 3;
const TRADINGVIEW_MCP_MAX_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.TRADINGVIEW_MCP_MAX_TIMEOUT_MS
	? window.CabrosAdminRequest.TRADINGVIEW_MCP_MAX_TIMEOUT_MS : 120000;
const VOLUME_CONFIRMATION_OVERHEAD_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.VOLUME_CONFIRMATION_OVERHEAD_MS
	? window.CabrosAdminRequest.VOLUME_CONFIRMATION_OVERHEAD_MS : 30000;
const VOLUME_CONFIRMATION_API_REQUEST_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.VOLUME_CONFIRMATION_API_REQUEST_TIMEOUT_MS
	? window.CabrosAdminRequest.VOLUME_CONFIRMATION_API_REQUEST_TIMEOUT_MS
	: (VOLUME_CONFIRMATION_MCP_CALLS * TRADINGVIEW_MCP_MAX_TIMEOUT_MS) + VOLUME_CONFIRMATION_OVERHEAD_MS; // 390000 ms

// Symbol analysis budget breakdown:
// - ONE createDeadline() signal spans the base analyzeSymbolIdentifier call and the optional
//   multi_timeframe_analysis / multi_agent_debate calls, so this budget is never multiplied per
//   MCP call the way volume confirmation is. Worst case is a single min(EXPANDED_ANALYSIS_ALERT_TIMEOUT_MS, 120,000 ms).
// - Ingress, route handling, symbol validation, and network transport overhead: 30,000 ms
const SYMBOL_ANALYSIS_BACKEND_BUDGET_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.SYMBOL_ANALYSIS_BACKEND_BUDGET_MS
	? window.CabrosAdminRequest.SYMBOL_ANALYSIS_BACKEND_BUDGET_MS : 120000;
const SYMBOL_ANALYSIS_OVERHEAD_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.SYMBOL_ANALYSIS_OVERHEAD_MS
	? window.CabrosAdminRequest.SYMBOL_ANALYSIS_OVERHEAD_MS : 30000;
const SYMBOL_ANALYSIS_API_REQUEST_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.SYMBOL_ANALYSIS_API_REQUEST_TIMEOUT_MS
	? window.CabrosAdminRequest.SYMBOL_ANALYSIS_API_REQUEST_TIMEOUT_MS
	: SYMBOL_ANALYSIS_BACKEND_BUDGET_MS + SYMBOL_ANALYSIS_OVERHEAD_MS; // 150000 ms

// Long-running alert and analysis pipeline budget breakdown:
// - TradingView MCP enrichment maximum budget: 120,000 ms (TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS max)
// - Gemini Grounding analysis maximum timeout: 120,000 ms (GROUNDING_TIMEOUT_MS max)
// - Total enrichment stage: 240,000 ms
// - Notification delivery (Discord multi-chunk delivery with retries):
//   - Max 3 message chunks (2,000 chars per chunk)
//   - Per chunk: initial attempt (10,000 ms) + up to 10 retries (10 * 10,000 ms = 100,000 ms) + max retry backoff wait (120,000 ms) = 230,000 ms
//   - 3 chunks * 230,000 ms = 690,000 ms
// - Combined backend worst-case budget: 240,000 ms + 690,000 ms = 930,000 ms
// - Network transport, parsing, and execution overhead: 60,000 ms
const TRADINGVIEW_MCP_MAX_ENRICHMENT_BUDGET_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.TRADINGVIEW_MCP_MAX_ENRICHMENT_BUDGET_MS
	? window.CabrosAdminRequest.TRADINGVIEW_MCP_MAX_ENRICHMENT_BUDGET_MS : 120000;
const GROUNDING_MAX_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.GROUNDING_MAX_TIMEOUT_MS
	? window.CabrosAdminRequest.GROUNDING_MAX_TIMEOUT_MS : 120000;
const DISCORD_MAX_CHUNKS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.DISCORD_MAX_CHUNKS
	? window.CabrosAdminRequest.DISCORD_MAX_CHUNKS : 3;
const DISCORD_REQUEST_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.DISCORD_REQUEST_TIMEOUT_MS
	? window.CabrosAdminRequest.DISCORD_REQUEST_TIMEOUT_MS : 10000;
const DISCORD_MAX_RETRIES = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.DISCORD_MAX_RETRIES
	? window.CabrosAdminRequest.DISCORD_MAX_RETRIES : 10;
const DISCORD_MAX_TOTAL_RETRY_WAIT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.DISCORD_MAX_TOTAL_RETRY_WAIT_MS
	? window.CabrosAdminRequest.DISCORD_MAX_TOTAL_RETRY_WAIT_MS : 120000;
const DISCORD_MAX_CHUNK_BUDGET_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.DISCORD_MAX_CHUNK_BUDGET_MS
	? window.CabrosAdminRequest.DISCORD_MAX_CHUNK_BUDGET_MS
	: DISCORD_REQUEST_TIMEOUT_MS + (DISCORD_MAX_RETRIES * DISCORD_REQUEST_TIMEOUT_MS) + DISCORD_MAX_TOTAL_RETRY_WAIT_MS; // 230000 ms
const DISCORD_MAX_TOTAL_DELIVERY_BUDGET_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.DISCORD_MAX_TOTAL_DELIVERY_BUDGET_MS
	? window.CabrosAdminRequest.DISCORD_MAX_TOTAL_DELIVERY_BUDGET_MS
	: DISCORD_MAX_CHUNKS * DISCORD_MAX_CHUNK_BUDGET_MS; // 690000 ms
const LONG_RUNNING_BACKEND_BUDGET_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.LONG_RUNNING_BACKEND_BUDGET_MS
	? window.CabrosAdminRequest.LONG_RUNNING_BACKEND_BUDGET_MS
	: TRADINGVIEW_MCP_MAX_ENRICHMENT_BUDGET_MS + GROUNDING_MAX_TIMEOUT_MS + DISCORD_MAX_TOTAL_DELIVERY_BUDGET_MS; // 930000 ms
const LONG_RUNNING_OVERHEAD_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.LONG_RUNNING_OVERHEAD_MS
	? window.CabrosAdminRequest.LONG_RUNNING_OVERHEAD_MS : 60000;
const LONG_RUNNING_API_REQUEST_TIMEOUT_MS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.LONG_RUNNING_API_REQUEST_TIMEOUT_MS
	? window.CabrosAdminRequest.LONG_RUNNING_API_REQUEST_TIMEOUT_MS
	: LONG_RUNNING_BACKEND_BUDGET_MS + LONG_RUNNING_OVERHEAD_MS; // 990000 ms

const LONG_RUNNING_REQUEST_PATHS = typeof window !== 'undefined' && window.CabrosAdminRequest && window.CabrosAdminRequest.LONG_RUNNING_REQUEST_PATHS
	? window.CabrosAdminRequest.LONG_RUNNING_REQUEST_PATHS
	: new Set([
		'/api/webhook/expanded-analysis-alert',
		'/api/webhook/market-scanner-alert',
		'/api/news-monitor',
		'/api/scanner-presets/{id}/run',
		'/api/webhook/alert',
		'/api/webhook/message',
		'/api/alerts/{alertId}/replay',
		'/api/alerts/batch/replay',
	]);

const getApiRequestTimeout = (definition, options) => {
	if (typeof window !== 'undefined' && window.CabrosAdminRequest && typeof window.CabrosAdminRequest.getApiRequestTimeout === 'function') {
		return window.CabrosAdminRequest.getApiRequestTimeout(definition, options);
	}
	if (!definition || !definition.path) return API_REQUEST_TIMEOUT_MS;
	if (definition.path === '/api/webhook/volume-confirmation') {
		return VOLUME_CONFIRMATION_API_REQUEST_TIMEOUT_MS;
	}
	if (definition.path === '/api/webhook/symbol-analysis') {
		return SYMBOL_ANALYSIS_API_REQUEST_TIMEOUT_MS;
	}
	if (definition.path === '/api/alerts/batch/replay') {
		let count = 1;
		if (options && typeof options === 'object') {
			if (typeof options.batchSize === 'number' && options.batchSize > 0) {
				count = Math.min(options.batchSize, 50);
			} else if (options.body) {
				try {
					const parsed = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
					if (Array.isArray(parsed && parsed.alertIds) && parsed.alertIds.length > 0) {
						count = Math.min(parsed.alertIds.length, 50);
					}
				} catch (_) { /* Fall back to the bounded default budget. */ }
			}
		}
		return count > 1 ? count * LONG_RUNNING_API_REQUEST_TIMEOUT_MS : LONG_RUNNING_API_REQUEST_TIMEOUT_MS;
	}
	return LONG_RUNNING_REQUEST_PATHS.has(definition.path)
		? LONG_RUNNING_API_REQUEST_TIMEOUT_MS : API_REQUEST_TIMEOUT_MS;
};

const fetchWithTimeout = (input, options, timeoutMs, consume) => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return fetch(input, { ...(options || {}), signal: controller.signal })
			.then((response) => typeof consume === 'function' ? consume(response) : response)
			.finally(() => clearTimeout(timer));
	} catch (error) {
		clearTimeout(timer);
		throw error;
	}
};

const loadContract = () => {
	if (!contractPromise) {
		const prefix = getApiBaseUrl();
		contractPromise = fetchWithTimeout(`${prefix}/openapi.json`, undefined, CONTRACT_TIMEOUT_MS, (response) => {
			if (!response.ok) throw new Error(`OpenAPI contract returned HTTP ${response.status}`);
			return response.json();
		})
			.catch((error) => {
				contractPromise = undefined;
				throw error;
			});
	}
	return contractPromise;
};

const element = (tag, options = {}) => {
	const node = document.createElement(tag);
	if (options.className) node.className = options.className;
	if (options.text !== undefined) node.textContent = options.text;
	if (options.attributes) {
		Object.entries(options.attributes).forEach(([name, value]) => node.setAttribute(name, value));
	}
	return node;
};

const getElement = (id) => document.getElementById(id);

const setHidden = (id, hidden) => {
	const node = getElement(id);
	if (node) node.hidden = hidden;
};

const createLoadingState = (label) => {
	const wrap = element('span', {
		className: 'loading-state',
		attributes: { role: 'status' },
	});
	const translated = (typeof i18n !== 'undefined' && i18n.t(label)) || label;
	wrap.append(
		element('span', { className: 'spinner', attributes: { 'aria-hidden': 'true' } }),
		element('span', { text: translated }),
	);
	return wrap;
};

const createEmptyState = (text) => element('p', {
	className: 'empty-state',
	text: (typeof i18n !== 'undefined' && i18n.t(text)) || text,
});

const formatRelativeTime = (value, now = Date.now()) => {
	const date = new Date(value);
	if (!value || Number.isNaN(date.getTime())) return null;
	const diffMinutes = Math.round((now - date.getTime()) / 60000);
	if (diffMinutes < 1) return 'just now';
	if (diffMinutes < 60) return `${diffMinutes} min ago`;
	const diffHours = Math.round(diffMinutes / 60);
	if (diffHours < 24) return `${diffHours} h ago`;
	const diffDays = Math.round(diffHours / 24);
	return `${diffDays} d ago`;
};

const createTimestamp = (value) => {
	const date = new Date(value);
	const readable = !value || Number.isNaN(date.getTime()) ? String(value || '—') : date.toLocaleString();
	return element('span', {
		className: 'timestamp',
		text: formatRelativeTime(value) || readable,
		attributes: { title: readable },
	});
};

const copyToClipboard = async (text, button) => {
	const original = button.textContent;
	let copied = false;
	try {
		if (typeof navigator !== 'undefined' && navigator.clipboard
			&& typeof navigator.clipboard.writeText === 'function') {
			await navigator.clipboard.writeText(text);
			copied = true;
		} else if (typeof document.execCommand === 'function') {
			const area = document.createElement('textarea');
			area.value = text;
			area.setAttribute('readonly', 'readonly');
			document.body.append(area);
			try {
				area.select();
				copied = document.execCommand('copy');
			} finally {
				if (typeof area.remove === 'function') area.remove();
			}
		}
	} catch (_) {
		copied = false;
	}
	button.textContent = copied
		? (typeof i18n !== 'undefined' ? i18n.t('actions.copied', { default: 'Copied!' }) : 'Copied!')
		: (typeof i18n !== 'undefined' ? i18n.t('actions.copyUnavailable', { default: 'Copy unavailable' }) : 'Copy unavailable');
	setTimeout(() => {
		button.textContent = original;
	}, 2000);
};

const createCopyButton = (getText, label = 'Copy') => {
	const isDetails = label === 'Copy details' || label === 'actions.copyDetails';
	const displayLabel = typeof i18n !== 'undefined'
		? (label === 'Copy details' ? i18n.t('actions.copyDetails') : i18n.t(label, { default: label }))
		: label;
	const button = element('button', { text: displayLabel });
	button.type = 'button';
	button.className = 'copy-button';
	button.addEventListener('click', () => copyToClipboard(
		isDetails
			? window.CabrosAdminComponents.plainText(window.CabrosAdminComponents.present(JSON.parse((typeof getText === 'function' ? getText() : getText) || 'null'), false, getElement('api-key')?.value || ''))
			: typeof getText === 'function' ? String(getText() ?? '') : String(getText ?? ''),
		button,
	));
	return button;
};

const AUTH_CONFIG_TIMEOUT_MS = 8000;
const JOB_POLL_INTERVAL_MS = 5000;

const loadAuthConfig = () => {
	if (!authConfigPromise) {
		const prefix = getApiBaseUrl();
		authConfigPromise = fetchWithTimeout(`${prefix}/admin/auth-config`, undefined, AUTH_CONFIG_TIMEOUT_MS, (response) => {
			if (!response.ok) throw new Error('Authentication configuration unavailable');
			return response.json();
		})
			.catch(() => ({ enabled: true, configured: false }));
	}
	return authConfigPromise;
};

const loadFirebaseSdk = () => {
	if (window.firebase && typeof window.firebase.initializeApp === 'function'
		&& typeof window.firebase.auth === 'function') return Promise.resolve();
	if (!firebaseSdkPromise) {
		firebaseSdkPromise = [
			'https://www.gstatic.com/firebasejs/10.13.2/firebase-app-compat.js',
			'https://www.gstatic.com/firebasejs/10.13.2/firebase-auth-compat.js',
		].reduce((chain, src) => chain.then(() => new Promise((resolve, reject) => {
			const script = document.createElement('script');
			script.src = src;
			script.onload = resolve;
			script.onerror = () => reject(new Error('Firebase SDK failed to load'));
			document.head.append(script);
		})), Promise.resolve());
	}
	return firebaseSdkPromise;
};

const showAuthState = (message, isError = false, options = {}) => {
	const state = getElement('auth-state');
	if (state) {
		state.className = isError ? 'response-error' : 'request-state';
		state.textContent = (typeof i18n !== 'undefined' && i18n.t(message, options)) || message;
	}
};

// Native constraint validation is what keeps blank/malformed credential input away
// from the Firebase SDK, so the guard reads the control's own validity rather than
// re-implementing the rules. The shape fallback only exists for hosts without the
// constraint-validation API; a real browser always takes the first branch.
const isFieldValid = (field) => {
	if (!field) return false;
	if (typeof field.checkValidity === 'function') return field.checkValidity();
	const value = String(field.value == null ? '' : field.value).trim();
	return field.required !== true || value.length > 0;
};

const CREDENTIAL_FIELD_IDS = ['auth-email', 'auth-password'];

// True only once initializeApp and setPersistence have resolved. The submit handler
// is attached before the form is ever revealed, so this flag gates the Firebase call
// rather than the listener — an unattached listener means a native GET that writes
// the password into the URL.
let firebaseAuthReady = false;

// Both credential controls form one pair, so a rejected sign-in is described once
// and associated with both of them. The message never carries the submitted values.
const showCredentialError = (message) => {
	const error = getElement('auth-credentials-error');
	if (error) {
		error.textContent = message;
		error.hidden = false;
	}
	CREDENTIAL_FIELD_IDS.forEach((id) => getElement(id)?.setAttribute('aria-invalid', 'true'));
};

const clearCredentialError = () => {
	const error = getElement('auth-credentials-error');
	if (error) {
		error.textContent = '';
		error.hidden = true;
	}
	CREDENTIAL_FIELD_IDS.forEach((id) => getElement(id)?.removeAttribute('aria-invalid'));
};

const handleFirebaseCredentialSubmit = async (event) => {
	event.preventDefault();
	const emailField = getElement('auth-email');
	const passwordField = getElement('auth-password');
	if (!firebaseAuthReady || !authState.auth) {
		showCredentialError('Sign-in is not available yet. Try again in a moment.');
		return;
	}
	if (!isFieldValid(emailField) || !isFieldValid(passwordField)) {
		showCredentialError('Enter an email address and password to sign in.');
		return;
	}
	clearCredentialError();
	try {
		await authState.auth.signInWithEmailAndPassword(emailField.value, passwordField.value);
	} catch (error) {
		showCredentialError('Sign-in failed. Check the account and try again.');
	}
};

const showSignedOutState = () => {
	if (typeof detachActiveViewPoll === 'function') detachActiveViewPoll();
	detachActiveViewPoll = null;
	setHidden('auth-form', false);
	setHidden('sign-out', true);
	clearCredentialError();
	showAuthState('Sign in to continue.');
	const view = getElement('view');
	if (view) view.replaceChildren(element('p', { className: 'request-state', text: typeof i18n !== 'undefined' ? i18n.t('Sign in required.') : 'Sign in required.' }));
};

const showSignedInState = () => {
	setHidden('auth-form', true);
	setHidden('sign-out', false);
	const user = authState.user.email || 'admin';
	showAuthState('auth.signedInAs', false, { user, default: `Signed in as ${user}.` });
};

const setupFirebaseAuth = async (config) => {
	firebaseAuthReady = false;
	setHidden('legacy-connection', true);
	setHidden('firebase-auth', false);
	if (!config.configured) {
		showAuthState('Firebase sign-in is unavailable. Ask an administrator to configure it.', true);
		setHidden('auth-form', true);
		return;
	}

	try {
		await loadFirebaseSdk();
		if (!window.firebase || typeof window.firebase.initializeApp !== 'function'
			|| typeof window.firebase.auth !== 'function') throw new Error('Firebase SDK unavailable');
		window.firebase.initializeApp(config.config);
		const auth = window.firebase.auth();
		authState = { enabled: true, auth, user: null, role: null };
		setHidden('legacy-connection', false);
		setupLegacyConsole({ persist: false });
		const persistence = window.firebase.auth.Auth
			&& window.firebase.auth.Auth.Persistence
			&& window.firebase.auth.Auth.Persistence.NONE;
		if (persistence && typeof auth.setPersistence === 'function') await auth.setPersistence(persistence);
		firebaseAuthReady = true;

		getElement('sign-out')?.addEventListener('click', () => {
			if (getElement('api-key')) getElement('api-key').value = '';
			return auth.signOut();
		});
		auth.onAuthStateChanged(async (user) => {
			authState.user = user;
			if (!user) {
				authState.role = null;
				disconnectSse();
				showSignedOutState();
				return;
			}
			try {
				const tokenResult = await user.getIdTokenResult();
				authState.role = window.CabrosAdminRequest.getAdminRole(tokenResult.claims);
				if (!authState.role) {
					disconnectSse();
					showAuthState('This account is not authorized for the admin console.', true);
					return;
				}
				showSignedInState();
				setupSseStream();
				const requested = readConsoleUrlState();
				navigateToView(
					requested.viewRequested ? requested.view : FIREBASE_SIGN_IN_LANDING_VIEW,
					{ history: 'replace', alertId: requested.alertId, hash: requested.hash },
				);
			} catch (error) {
				disconnectSse();
				showAuthState('Unable to verify the signed-in account.', true);
			}
		});
	} catch (error) {
		firebaseAuthReady = false;
		showAuthState('Firebase sign-in is unavailable. Ask an administrator to configure it.', true);
		setHidden('auth-form', true);
	}
};

let sseAbortController = null;
let sseReconnectTimer = null;
let sseReconnectAttempts = 0;
const sseListeners = new Set();
const MAX_SSE_RECONNECT_DELAY_MS = 30000;
// Bounds the SSE handshake only, not the stream body. An event stream is
// legitimately idle between events, so this must not become a read deadline.
const SSE_HANDSHAKE_TIMEOUT_MS = 15000;

const getRetryAfterMs = (response) => {
	const rawValue = response?.headers?.get?.('retry-after');
	if (!rawValue) return null;

	const seconds = Number(String(rawValue).trim());
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(MAX_SSE_RECONNECT_DELAY_MS, Math.ceil(seconds * 1000));
	}

	const retryAt = Date.parse(rawValue);
	return Number.isFinite(retryAt)
		? Math.min(MAX_SSE_RECONNECT_DELAY_MS, Math.max(0, retryAt - Date.now()))
		: null;
};

const scheduleSseReconnect = (retryAfterMs = null) => {
	if (sseReconnectTimer) clearTimeout(sseReconnectTimer);
	updateSseIndicator('connecting', 'Reconnecting…');
	const exponentialDelay = Math.min(MAX_SSE_RECONNECT_DELAY_MS, 2000 * Math.pow(1.5, sseReconnectAttempts));
	const delay = Number.isFinite(retryAfterMs)
		? Math.min(MAX_SSE_RECONNECT_DELAY_MS, Math.max(0, retryAfterMs))
		: exponentialDelay + Math.random() * 1000;
	sseReconnectAttempts++;
	sseReconnectTimer = setTimeout(() => {
		sseReconnectTimer = null;
		setupSseStream();
	}, delay);
};

const onSseEvent = (handler) => {
	sseListeners.add(handler);
	return () => sseListeners.delete(handler);
};

const dispatchSseEvent = (type, data) => {
	sseListeners.forEach((listener) => {
		try {
			listener(type, data);
		} catch (error) {
			console.error('SSE listener error:', error);
		}
	});
};

const updateSseIndicator = (state, label) => {
	const indicator = getElement('sse-status');
	const labelEl = getElement('sse-label');
	if (!indicator) return;
	indicator.className = `sse-indicator ${state}`;
	indicator.title = `Real-time stream: ${label}`;
	if (labelEl) labelEl.textContent = label;
};

const showToast = (message, type = 'info', durationMs = 4000) => {
	let container = getElement('toast-container');
	if (!container) {
		container = element('div', { id: 'toast-container', className: 'toast-container' });
		document.body?.append(container);
	}
	const toast = element('div', { className: `toast toast-${type}`, text: message });
	container?.append(toast);
	setTimeout(() => {
		if (toast.style) toast.style.opacity = '0';
		setTimeout(() => {
			if (typeof toast.remove === 'function') toast.remove();
		}, 250);
	}, durationMs);
};

const disconnectSse = () => {
	if (sseReconnectTimer) {
		clearTimeout(sseReconnectTimer);
		sseReconnectTimer = null;
	}
	if (sseAbortController) {
		try {
			sseAbortController.abort();
		} catch (_) {
			// Fail-safe
		}
		sseAbortController = null;
	}
	sseReconnectAttempts = 0;
	updateSseIndicator('disconnected', 'Offline');
};

const setupSseStream = async () => {
	if (typeof window === 'undefined' || typeof window.fetch === 'undefined') {
		return;
	}
	if (sseReconnectTimer) {
		clearTimeout(sseReconnectTimer);
		sseReconnectTimer = null;
	}
	if (sseAbortController) {
		try {
			sseAbortController.abort();
		} catch (_) {
			// Fail-safe
		}
		sseAbortController = null;
	}

	const headers = {
		Accept: 'text/event-stream',
	};

	if (authState.enabled && authState.user) {
		try {
			const token = await authState.user.getIdToken();
			headers.Authorization = `Bearer ${token}`;
		} catch (_) {
			updateSseIndicator('disconnected', 'Auth error');
			return;
		}
	} else {
		const apiKey = getElement('api-key')?.value || '';
		if (apiKey) {
			headers['x-api-key'] = apiKey;
		}
	}

	if (!headers.Authorization && !headers['x-api-key']) {
		updateSseIndicator('disconnected', 'Offline');
		return;
	}

	updateSseIndicator('connecting', 'Connecting…');

	const baseUrl = getApiBaseUrl();
	const streamUrl = `${baseUrl}/api/admin/events`;
	const controller = new AbortController();
	sseAbortController = controller;

	let handshakeTimer = setTimeout(() => controller.abort(), SSE_HANDSHAKE_TIMEOUT_MS);
	const clearHandshakeTimer = () => {
		if (handshakeTimer === null) return;
		clearTimeout(handshakeTimer);
		handshakeTimer = null;
	};

	try {
		const response = await fetch(streamUrl, {
			method: 'GET',
			headers,
			signal: controller.signal,
		});
		clearHandshakeTimer();

		if (!response.ok) {
			const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
			if (!retryable) {
				updateSseIndicator('disconnected', 'Unavailable');
				return;
			}
			const error = new Error(`SSE stream HTTP ${response.status}`);
			error.retryAfterMs = getRetryAfterMs(response);
			throw error;
		}

		updateSseIndicator('connected', 'Live');
		sseReconnectAttempts = 0;

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';

		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				if (sseAbortController === controller) scheduleSseReconnect();
				return;
			}
			buffer += decoder.decode(value, { stream: true });
			const blocks = buffer.split('\n\n');
			buffer = blocks.pop() || '';

			for (const block of blocks) {
				const trimmed = block.trim();
				if (!trimmed || trimmed.startsWith(':')) continue;

				let eventType = 'message';
				const dataLines = [];
				for (const line of trimmed.split('\n')) {
					if (line.startsWith('event:')) {
						eventType = line.slice(6).trim();
					} else if (line.startsWith('data:')) {
						dataLines.push(line.slice(5).trim());
					}
				}

				if (eventType === 'connected') {
					updateSseIndicator('connected', 'Live');
					continue;
				}

				if (dataLines.length > 0) {
					try {
						const data = JSON.parse(dataLines.join('\n'));
						dispatchSseEvent(eventType, data);
						if (eventType === 'job-progress') {
							if (data.status === 'completed') {
								showToast(`Job ${String(data.jobId).slice(0, 8)}… completed`, 'success');
							} else if (data.status === 'failed' || data.status === 'timed_out') {
								showToast(`Job ${String(data.jobId).slice(0, 8)}… ${data.status}: ${data.error || 'Failed'}`, 'error');
							}
						} else if (eventType === 'scanner-result') {
							showToast(`Scanner preset completed${data.name ? `: ${data.name}` : ''}`, 'info');
						} else if (eventType === 'alert-delivered') {
							const channels = Array.isArray(data.channels) ? data.channels.join(', ') : 'channels';
							showToast(`Alert delivered: ${data.symbol || 'symbol'} (${channels})`, 'success');
						} else if (eventType === 'delivery-failure') {
							showToast(`Delivery failure: ${data.symbol || 'symbol'} (${data.channel || 'channel'}): ${data.error || 'error'}`, 'error');
						}
					} catch (err) {
						console.error('Failed to parse SSE event payload:', err);
					}
				}
			}
		}
	} catch (error) {
		clearHandshakeTimer();
		// `aborted` alone cannot separate an intentional teardown from our own
		// handshake deadline. disconnectSse() and a newer setupSseStream() both
		// clear sseAbortController, so ownership is the discriminator: while we
		// still own it, our own abort is a stall that must reconnect. Collapsing
		// this to `if (aborted) return` turns the handshake deadline above into a
		// permanently dead stream.
		if (controller.signal.aborted && sseAbortController !== controller) {
			return;
		}
		console.error('SSE stream error:', error);
		scheduleSseReconnect(error.retryAfterMs);
	}
};


const parseJson = (value, label) => {
	if (!value.trim()) return undefined;
	try {
		return JSON.parse(value);
	} catch (error) {
		throw new Error(`${label} must be valid JSON: ${error.message}`);
	}
};

const resolveRef = (contract, value) => {
	if (!value || !value.$ref) return value;
	return value.$ref.slice(2).split('/').reduce((current, key) => current && current[key], contract);
};

const getOperation = (contract, definition) => contract.paths[definition.path]
	&& contract.paths[definition.path][definition.method.toLowerCase()];

const getParameters = (contract, operation) => (operation && operation.parameters || [])
	.map((parameter) => resolveRef(contract, parameter));

const getBodyExample = (contract, operation) => {
	const requestBody = resolveRef(contract, operation && operation.requestBody);
	const json = requestBody && requestBody.content && requestBody.content['application/json'];
	if (!json) return {};
	if (json.example !== undefined) return json.example;
	const firstExample = json.examples && Object.values(json.examples)[0];
	return firstExample && firstExample.value || {};
};

const getQueryExample = (contract, operation) => Object.fromEntries(getParameters(contract, operation)
	.filter((parameter) => parameter.in === 'query' && (parameter.example !== undefined
		|| parameter.schema && (parameter.schema.example !== undefined || parameter.schema.default !== undefined)))
	.map((parameter) => [parameter.name, parameter.example !== undefined
		? parameter.example
		: parameter.schema.example !== undefined ? parameter.schema.example : parameter.schema.default]));

const createIdempotencyKey = () => (window.crypto && typeof window.crypto.randomUUID === 'function'
	? window.crypto.randomUUID()
	: `admin-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const SYMBOL_PATTERN = /^[A-Za-z0-9_]+:[A-Za-z0-9._-]+$/;

// Mirrors the retryable set of the server error envelope (src/lib/errorEnvelope.js).
const RETRYABLE_SUBMISSION_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Whether an idempotent submission can still succeed if it is sent again with the
 * exact same key.
 *
 * The server caches every idempotent response below 500, so replaying a key after a
 * definitive rejection only returns the cached rejection, and correcting the payload
 * first turns the retry into a 409 IDEMPOTENCY_CONFLICT. Only transport failures and
 * retryable or indeterminate statuses keep the same key alive. No observed status means
 * the request never reached the server (network error, deadline, blocked pre-flight), so
 * the key was never spent.
 */
const canRetryWithSameIdempotencyKey = (responseStatus) => {
	if (!Number.isFinite(responseStatus)) return true;
	if (responseStatus < 400) return true;
	return RETRYABLE_SUBMISSION_STATUSES.has(responseStatus);
};

const withReplayIdempotencyKey = (definition, body) => {
	if (definition.method !== 'POST' || (definition.path !== '/api/alerts/{alertId}/replay' && definition.path !== '/api/alerts/batch/replay')) return body;
	if (body && ['idempotencyKey', 'idempotency_key'].some((key) => typeof body[key] === 'string' && body[key].trim())) return body;
	return { ...(body || {}), idempotencyKey: createIdempotencyKey() };
};

const getRequestBody = (definition, form) => {
	const input = form.elements.body;
	const body = input ? parseJson(input.value, 'Request body') : undefined;
	const requestBody = withReplayIdempotencyKey(definition, body);
	if (input && requestBody !== body) input.value = JSON.stringify(requestBody, null, 2);
	return requestBody;
};

// The hidden transport value preserves existing request/idempotency builders;
// operators edit typed Vue controls, never serialized payloads.
const addObjectField = (form, labelText, name, value, contract, schema = {}) => {
	const input = element('input');
	input.name = name;
	input.type = 'hidden';
	const editor = element('cabros-fields');
	editor.heading = labelText;
	editor.schema = window.CabrosAdminComponents.schemaFor(contract, schema);
	let serialized = '';
	Object.defineProperty(input, 'value', {
		get: () => serialized,
		set: (next) => {
			serialized = String(next);
			try { editor.value = JSON.parse(serialized); } catch (_) { /* Request validation reports invalid restored data. */ }
		},
	});
	input.value = JSON.stringify(value || {}, null, 2);
	editor.addEventListener('update', (event) => {
		input.value = JSON.stringify(event.detail[0]);
		input.dispatchEvent(new Event('input', { bubbles: true }));
	});
	form.append(input, editor);
};

const getQuerySchema = (contract, operation) => ({
	type: 'object', additionalProperties: false,
	properties: Object.fromEntries(getParameters(contract, operation).filter((p) => p.in === 'query').map((p) => [p.name, { ...resolveRef(contract, p.schema), description: p.description }])),
	required: getParameters(contract, operation).filter((p) => p.in === 'query' && p.required).map((p) => p.name),
});

const createResult = (data) => {
	const value = window.CabrosAdminComponents.present(data, false, getElement('api-key')?.value || '');
	const result = element('cabros-result');
	result.value = value;
	return result;
};

const showResult = (output, serialized) => {
	output.replaceChildren(...(serialized ? [createResult(JSON.parse(serialized))] : []));
};

const addField = (form, labelText, name, options = {}) => {
	const currentLang = typeof i18n !== 'undefined' ? i18n.getLocale() : 'en';
	const dict = typeof i18n !== 'undefined' && i18n.locales ? i18n.locales[currentLang] : null;
	const key = `filters.${name}`;
	const translatedText = typeof i18n !== 'undefined'
		? (dict && dict[key] ? i18n.t(key) : i18n.t(labelText, { default: labelText }))
		: labelText;
	const label = element('label', { text: translatedText });
	const input = element(options.tag || 'input');
	input.name = name;
	Object.entries(options).forEach(([option, value]) => {
		if (option !== 'tag') input[option] = value;
	});
	label.append(input);
	form.append(label);
	return input;
};

const addPathFields = (form, path) => {
	const names = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
	names.forEach((name) => {
		const label = element('label', { text: name });
		const input = element('input');
		input.name = `path-${name}`;
		input.required = true;
		input.placeholder = name;
		label.append(input);
		form.append(label);
	});
	return names;
};

const fillPath = (path, names, form) => names.reduce((resolved, name) => resolved.replace(
	`{${name}}`,
	encodeURIComponent(form.elements[`path-${name}`].value),
), path);

const showError = (output, message) => {
	output.className = 'response-block response-error';
	output.textContent = message;
};

const asObject = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

const displayLabel = (value) => DISPLAY_LABELS[value] || String(value)
	.replace(/([a-z])([A-Z])/g, '$1 $2')
	.replace(/[-_]/g, ' ')
	.replace(/\b\w/g, (letter) => letter.toUpperCase());

const displayStatus = (value) => {
	const key = String(value || 'unknown').toLowerCase();
	const translated = typeof i18n !== 'undefined' ? i18n.t(`status.${key}`) : null;
	if (translated && translated !== `status.${key}`) return translated;
	return STATUS_LABELS[value] || displayLabel(value || 'unknown');
};

const statusTone = (value) => ['ready', 'disabled', 'misconfigured'].includes(value) ? value : 'unknown';

const statusEntries = (value) => Object.entries(asObject(value))
	.filter(([, detail]) => detail && typeof detail === 'object');

const hasStatus = (detail) => detail.status !== undefined && detail.status !== null && detail.status !== '';
const nestedStatusEntries = (detail) => Object.entries(asObject(detail))
	.filter(([name, nested]) => name === 'profiling' && hasStatus(nested));
const statusDetails = (detail) => [detail, ...nestedStatusEntries(detail).map(([, nested]) => nested)];
const effectiveStatus = (detail) => statusDetails(detail).find((statusDetail) => hasStatus(statusDetail)
	&& !['ready', 'disabled'].includes(statusDetail.status))?.status || detail.status;

const statusCounts = (entries) => entries.reduce((counts, [, detail]) => {
	const status = effectiveStatus(detail);
	if (status) counts[status] = (counts[status] || 0) + 1;
	return counts;
}, {});

const statusNeedsAttention = (detail) => hasStatus({ status: effectiveStatus(detail) })
	&& !['ready', 'disabled'].includes(effectiveStatus(detail));

const statusDetailFields = [
	['configured', 'Configured'],
	['enabled', 'Enabled'],
	['routed', 'Routed'],
	['environment', 'Environment'],
	['allowedSymbols', 'Allowed symbols'],
	['maxNotionalConfigured', 'Max notional configured'],
	['lastSuccessfulLoad', 'Last successful load', true],
	['cooldownActive', 'Cooldown active'],
	['remainingCooldownMs', 'Remaining cooldown (ms)'],
	['lastTriggeredAt', 'Last triggered', true],
	['triggersTotal', 'Triggers total'],
	['braveFallbacksDuringCooldown', 'Brave fallbacks during cooldown'],
	['lastBraveFallbackAt', 'Last Brave fallback', true],
	['lastCheckedAt', 'Last checked', true],
	['lastSuccessAt', 'Last success', true],
	['lastFailureAt', 'Last failure', true],
	['lastErrorCategory', 'Last error'],
	['successCount', 'Successes'],
	['failureCount', 'Failures'],
	['windowMs', 'Window (ms)'],
	['activeEntries', 'Active entries'],
	['hits', 'Hits'],
	['misses', 'Misses'],
	['failures', 'Coalescing failures'],
	['suppressedCount', 'Suppressed'],
	['lastSuppressedAt', 'Last suppressed', true],
	['activeTrackedSignals', 'Active tracked signals'],
	['intervalMs', 'Interval (ms)'],
	['batchLimit', 'Batch limit'],
	['maxAttempts', 'Max attempts'],
	['maxAgeMs', 'Max age (ms)'],
	['enqueued', 'Enqueued'],
	['claimed', 'Claimed'],
	['completed', 'Completed'],
	['failed', 'Failed'],
	['lastErrorCode', 'Last error code'],
	['brokerReachable', 'Broker reachable'],
	['lastBrokerProbeAt', 'Last broker probe', true],
	['lastBrokerProbeErrorCode', 'Last broker probe error'],
	['lastEnqueuedAt', 'Last enqueued', true],
	['mode', 'Mode'],
	['backend', 'Backend'],
	['collection', 'Collection'],
	['retentionDays', 'Retention (days)'],
	['readiness', 'Readiness'],
	['failOpen', 'Fail open'],
	['writesAttempted', 'Writes attempted'],
	['writesSucceeded', 'Writes succeeded'],
	['writesFailed', 'Writes failed'],
	['lastWriteAt', 'Last write', true],
	['readsAttempted', 'Reads attempted'],
	['readsSucceeded', 'Reads succeeded'],
	['readsFailed', 'Reads failed'],
	['lastErrorReason', 'Last error reason'],
	['role', 'Worker role'],
	['running', 'Running'],
	['shutdownRequested', 'Shutdown requested'],
	['isEvaluating', 'Evaluating'],
	['source', 'Source'],
	['templateVersion', 'Template version'],
	['consecutiveFailures', 'Consecutive failures'],
	['lastRunAt', 'Last run', true],
	['lastRunDurationMs', 'Last run duration (ms)'],
	['lastRunSymbolCount', 'Last run symbols'],
	['lastRunExecutedCount', 'Last run executed'],
	['lastRunRedrivenCount', 'Last run redriven'],
	['lastRunScannedCount', 'Last run scanned'],
	['lastRunEvaluatedCount', 'Last run evaluated'],
	['lastRunPendingCount', 'Last run pending'],
	['lastRunErrorCount', 'Last run errors'],
	['pendingCount', 'Pending'],
	['deliveredCount', 'Delivered'],
	['exhaustedCount', 'Exhausted'],
	['zeroChannelBroadcasts', 'Zero-channel broadcasts'],
	['lastPollAt', 'Last poll', true],
	['lastError', 'Last error detail'],
	['lastErrorAt', 'Last error at', true],
	['metrics.totalRequests', 'Total requests'],
	['metrics.successRequests', 'Success requests'],
	['metrics.failureRequests', 'Failure requests'],
	['metrics.timeoutRequests', 'Timeout requests'],
	['circuitBreaker.state', 'Circuit breaker state'],
	['circuitBreaker.openedAt', 'Circuit breaker opened', true],
	['circuitBreaker.cooldownMs', 'Circuit breaker cooldown (ms)'],
	['circuitBreaker.consecutiveFailures', 'Circuit breaker consecutive failures'],
	['enrichment.alertPath.windowMs', 'Alert path window (ms)'],
	['enrichment.alertPath.totalCount', 'Alert path total'],
	['enrichment.alertPath.appliedCount', 'Alert path applied'],
	['enrichment.alertPath.failedCount', 'Alert path failed'],
	['enrichment.alertPath.appliedRate24h', 'Alert path applied rate (%)'],
	['enrichment.alertPath.failureRate24h', 'Alert path failure rate (%)'],
	['enrichment.confluence.enabled', 'Confluence enabled'],
	['enrichment.confluence.attemptedCount', 'Confluence attempted'],
	['enrichment.confluence.appliedCount', 'Confluence applied'],
	['enrichment.confluence.failedCount', 'Confluence failed'],
	['enrichment.confluence.budgetExhaustedCount', 'Confluence budget exhausted'],
	['enrichment.confluence.lastAppliedAt', 'Confluence last applied', true],
	['enrichment.confluence.lastFailureCategory', 'Confluence last failure category'],
	['leaseMs', 'Lease (ms)'],
	['lastRunLeaseHeld', 'Last run lease held'],
	['leaseHeldSkipCount', 'Lease-held skips'],
];

const statusFieldValue = (detail, key) => key.split('.').reduce((value, part) => asObject(value)[part], detail);

const SENTIMENT_TONES = {
	bullish: 'status-ready',
	bearish: 'status-danger',
	neutral: 'status-disabled',
};

const DECISION_ACTION_TONES = {
	buy: 'status-ready',
	sell: 'status-danger',
	no_trade: 'status-disabled',
	hold: 'status-disabled',
	neutral: 'status-disabled',
};

const CONFIDENCE_TONES = {
	high: 'status-ready',
	medium: 'status-active',
	moderate: 'status-active',
	low: 'status-danger',
};

const MTF_ENVELOPE_KEYS = ['timeframes', 'alignment', 'recommendation'];

const JOB_ACTIVE_STATUSES = ['pending', 'processing'];
const JOB_STATUS_TONES = {
	completed: 'status-ready',
	failed: 'status-danger',
	cancelled: 'status-danger',
	timed_out: 'status-danger',
	processing: 'status-active',
	pending: 'status-active',
};
const RESULT_STATUS_TONES = {
	analyzed: 'status-ready',
	success: 'status-ready',
	cached: 'status-disabled',
	error: 'status-danger',
	timeout: 'status-danger',
	failed: 'status-danger',
};

const createStatusBadge = (status, tones) => element('span', {
	className: `status-badge ${(tones && tones[status]) || `status-${statusTone(status)}`}`,
	text: tones ? displayLabel(status) : displayStatus(status),
});

const createMeter = (fraction, labelText) => {
	const wrap = element('div', { className: 'meter' });
	const track = element('div', { className: 'progress-track' });
	const fill = element('div', { className: 'progress-fill' });
	const bounded = Math.max(0, Math.min(1, Number(fraction) || 0));
	fill.style = `width: ${Math.round(bounded * 100)}%;`;
	track.append(fill);
	wrap.append(track);
	if (labelText) wrap.append(element('span', { className: 'meter-label', text: labelText }));
	return wrap;
};

// Issue #952. One renderer for every operational result table, so each one carries its own
// accessible name, real header sections and a scroll region that can contain an unbreakable
// header row instead of widening the page. `headers` is [label, read] pairs; `read(record)`
// returns a string, a DOM node, or null/undefined (rendered as an em dash).
//
// The caption is visually hidden because every table built here already sits under a visible
// heading (an `h3`, an `h4`, or a panel title) — repeating that text on screen would be noise,
// while the caption still names the table for a screen reader and satisfies axe's table-name
// rule. `role="region"` plus `tabindex="0"` is what lets a keyboard user pan the box at all.
const isMissingSortValue = (value) => value === null || value === undefined || value === '' || value === '—' || (typeof value === 'number' && !Number.isFinite(value));

const compareSortValues = (left, right, direction) => {
	const leftMissing = isMissingSortValue(left);
	const rightMissing = isMissingSortValue(right);
	if (leftMissing && rightMissing) return 0;
	if (leftMissing) return 1;
	if (rightMissing) return -1;
	let result;
	if (typeof left === 'number' && typeof right === 'number') {
		result = left - right;
	} else {
		result = String(left).localeCompare(String(right), undefined, { sensitivity: 'base' });
	}
	return direction === 'descending' ? -result : result;
};

const createResultTable = (caption, headers, records, className = 'data-table', { sortable = false } = {}) => {
	const table = element('table', { className });
	table.append(element('caption', { className: 'visually-hidden', text: caption }));

	const tbody = element('tbody');
	const renderRows = (rowsToRender) => {
		const built = rowsToRender.map((record) => {
			const row = element('tr');
			headers.forEach(([, read]) => {
				const value = read(record);
				const cell = element('td');
				if (value !== null && value !== undefined && typeof value === 'object') cell.append(value);
				else cell.textContent = value === null || value === undefined ? '—' : String(value);
				row.append(cell);
			});
			return row;
		});
		tbody.replaceChildren(...built);
	};

	const head = element('tr');
	const headerCells = [];
	const sortState = { index: -1, direction: 'none' };
	const sourceRecords = Array.from(records);

	headers.forEach(([label, read, sortValue], colIndex) => {
		const th = element('th', { attributes: { scope: 'col' } });
		if (sortable) {
			th.setAttribute('aria-sort', 'none');
			const button = element('button', { className: 'table-sort-button', text: label });
			button.type = 'button';
			button.addEventListener('click', () => {
				const nextDirection = sortState.index === colIndex && sortState.direction === 'ascending'
					? 'descending'
					: 'ascending';
				sortState.index = colIndex;
				sortState.direction = nextDirection;
				headerCells.forEach((cell, idx) => {
					cell.setAttribute('aria-sort', idx === colIndex ? nextDirection : 'none');
				});
				const indexed = sourceRecords.map((record, originalIndex) => {
					let key;
					if (typeof sortValue === 'function') {
						key = sortValue(record);
					} else {
						const raw = read(record);
						key = raw && typeof raw === 'object' ? raw.textContent : raw;
					}
					return { record, originalIndex, key };
				});
				indexed.sort((a, b) => compareSortValues(a.key, b.key, nextDirection) || (a.originalIndex - b.originalIndex));
				renderRows(indexed.map((entry) => entry.record));
			});
			th.append(button);
		} else {
			th.textContent = label;
		}
		headerCells.push(th);
		head.append(th);
	});
	const thead = element('thead');
	thead.append(head);
	table.append(thead);

	renderRows(sourceRecords);
	table.append(tbody);

	const scroll = element('div', {
		className: 'table-scroll',
		attributes: { tabindex: '0', role: 'region', 'aria-label': caption },
	});
	scroll.append(table);
	return { scroll, table, rows: tbody.children.length };
};

const symbolResultsTable = (results) => {
	if (!Array.isArray(results) || !results.length) return null;
	const { scroll, rows } = createResultTable('Symbol results', [
		['Symbol', (result) => formatJobValue(asObject(result).symbol)],
		['Status', (result) => formatJobValue(asObject(result).status)],
		['Price', (result) => formatJobValue(asObject(result).price)],
		['RSI', (result) => formatJobValue(asObject(result).rsi)],
	], results.filter((result) => {
		const detail = asObject(result);
		return !!(detail.symbol || detail.status);
	}));
	return rows ? scroll : null;
};

const trendCell = (confluence) => {
	const detail = asObject(confluence);
	if (!detail.status) return formatJobValue(undefined);
	const direction = detail.direction ? ` ${detail.direction}` : '';
	const confidence = asFiniteNumber(detail.confidence);
	return `${displayLabel(detail.status)}${direction}`
		+ `${confidence !== null ? ` (${confidence}%)` : ''}`;
};

const scanResultSections = (scanResults) => {
	const wrap = element('div');
	(Array.isArray(scanResults) ? scanResults : []).forEach((scan) => {
		const detail = asObject(scan);
		const section = element('section', { className: 'dashboard-section scan-section' });
		section.append(element('h3', {
			text: `${detail.scan || 'scan'} · ${displayStatus(detail.status || 'unknown')}`,
		}));
		const scores = Array.isArray(detail.scores) ? detail.scores : [];
		if (scores.length) {
			section.append(createResultTable(`${detail.scan || 'scan'} scores`, [
				['Symbol', (entry) => formatJobValue(asObject(entry).symbol)],
				['Score', (entry) => formatJobValue(asObject(entry).score)],
				['Reason', (entry) => formatJobValue(asObject(entry).reason)],
				['Trend', (entry) => trendCell(asObject(entry).trendConfluence)],
			], scores).scroll);
		} else if (detail.itemCount !== undefined) {
			section.append(element('p', {
				className: 'request-state',
				text: `${formatJobValue(detail.itemCount)} items`,
			}));
		} else if (['error', 'timeout'].includes(detail.status)) {
			section.append(createEmptyState(`This scan did not complete (${displayStatus(detail.status)}).`));
		}
		wrap.append(section);
	});
	return wrap.children.length ? wrap : null;
};

const summaryCounterChips = (summary, keys) => {
	const wrap = element('div', { className: 'chip-grid' });
	keys.forEach(([key, label]) => {
		const value = asObject(summary)[key];
		if (value === undefined || value === null) return;
		wrap.append(element('span', { className: 'capability-chip', text: `${label}: ${value}` }));
	});
	return wrap;
};

const createJobPanel = (data) => {
	const panel = element('article', { className: 'operation-card job-panel' });
	const headCopy = element('div');
	headCopy.append(
		element('p', { className: 'eyebrow', text: 'Job status' }),
		element('p', { className: 'mono-line', text: formatJobValue(data.jobId) }),
	);
	const badges = element('div', { className: 'badge-row' });
	if (data.type) badges.append(element('span', { className: 'capability-chip', text: displayLabel(data.type) }));
	badges.append(createStatusBadge(data.status, JOB_STATUS_TONES));
	const head = element('div', { className: 'section-heading' });
	head.append(headCopy, badges);
	panel.append(head);

	const meta = element('div', { className: 'badge-row job-meta' });
	if (data.createdAt) meta.append(createTimestamp(data.createdAt));
	if (data.updatedAt) meta.append(createTimestamp(data.updatedAt));
	if (data.totalDurationMs !== undefined && data.totalDurationMs !== null) {
		meta.append(element('span', { className: 'timestamp', text: `${data.totalDurationMs} ms` }));
	}
	if (meta.children.length) panel.append(meta);

	const progress = asObject(data.progress);
	const total = asFiniteNumber(progress.total);
	const current = asFiniteNumber(progress.current);
	if (total !== null && total > 0) {
		panel.append(createMeter(
			(current ?? 0) / total,
			`${formatJobValue(current)} / ${formatJobValue(total)}`
				+ (progress.status ? ` · ${progress.status}` : ''),
		));
	}

	if (typeof data.alertText === 'string' && data.alertText.trim()) {
		panel.append(element('h4', { text: 'Generated report' }));
		panel.append(element('pre', { className: 'report-text', text: data.alertText }));
	}

	const symbolTable = symbolResultsTable(data.results);
	if (symbolTable) {
		panel.append(element('h4', { text: 'Symbol results' }));
		panel.append(symbolTable);
	}

	const scans = scanResultSections(data.scanResults);
	if (scans) panel.append(scans);

	const chips = deliveryChips(data.deliveryResults);
	if (chips.children.length) {
		panel.append(element('h4', { text: 'Delivery' }));
		panel.append(chips);
	}
	return panel;
};

const symbolAnalysisResult = (data) => {
	const panel = element('article', { className: 'operation-card verdict-panel symbol-analysis-result' });
	panel.append(element('p', { className: 'eyebrow', text: 'Symbol analysis' }));

	const analysis = asObject(data.analysis);
	const decision = asObject(analysis.decision);
	const actionStr = String(decision.action || '').trim();
	const badges = element('div', { className: 'badge-row' });

	if (actionStr) {
		const actionKey = actionStr.toLowerCase();
		const tone = DECISION_ACTION_TONES[actionKey] || 'status-unknown';
		badges.append(element('span', { className: `status-badge ${tone}`, text: actionStr.toUpperCase() }));
	}

	if (decision.dataSufficient === false) {
		badges.append(element('span', { className: 'status-badge status-misconfigured', text: 'Insufficient data' }));
	}

	if (data.analysisStatus) {
		badges.append(element('span', {
			className: `capability-chip ${data.analysisStatus === 'complete' ? 'delivery-ok' : 'status-unknown'}`,
			text: `Status: ${displayLabel(data.analysisStatus)}`,
		}));
	}

	// The endpoint returns categorical confidence labels, so the numeric-only
	// meter path must not be the only consumer or confidence disappears entirely.
	const confidence = asFiniteNumber(decision.confidence);
	const confidenceLabel = confidence === null ? asLabelValue(decision.confidence) : '';
	if (confidenceLabel) {
		const tone = CONFIDENCE_TONES[confidenceLabel.toLowerCase()] || 'status-unknown';
		badges.append(element('span', {
			className: `status-badge ${tone}`,
			text: `Confidence: ${displayLabel(confidenceLabel)}`,
		}));
	}
	if (badges.children.length) panel.append(badges);

	const identity = [data.symbol || analysis.symbol, data.timeframe || analysis.timeframe].filter(Boolean).join(' · ');
	if (identity) panel.append(element('p', { className: 'request-state', text: identity }));

	if (confidence !== null) {
		const normConfidence = confidence > 1 ? confidence / 100 : confidence;
		panel.append(createMeter(normConfidence, `${Math.round(normConfidence * 100)}% confidence`));
	}

	const reasons = Array.isArray(decision.reasons) ? decision.reasons.filter(Boolean) : [];
	const warnings = Array.isArray(decision.warnings) ? decision.warnings.filter(Boolean) : [];
	if (reasons.length || warnings.length) {
		const block = element('div', { className: 'detail-block' });
		if (reasons.length) {
			block.append(element('h4', { text: 'Decision reasons' }));
			const ul = element('ul', { className: 'detail-list' });
			reasons.forEach((reason) => ul.append(element('li', { text: String(reason) })));
			block.append(ul);
		}
		if (warnings.length) {
			block.append(element('h4', { text: 'Warnings' }));
			const ul = element('ul', { className: 'detail-list' });
			warnings.forEach((warning) => ul.append(element('li', { text: String(warning) })));
			block.append(ul);
		}
		panel.append(block);
	}

	const risk = asObject(analysis.risk);
	const priceData = asObject(analysis.price_data);
	const entryPrice = risk.entry_price ?? priceData.current_price ?? priceData.close;
	if (entryPrice !== undefined && entryPrice !== null) {
		const riskBlock = element('div', { className: 'detail-block' });
		riskBlock.append(element('h4', { text: 'Price & Risk Levels' }));
		const grid = element('div', { className: 'levels-grid' });

		const entryCard = element('div', { className: 'metric-card' });
		entryCard.append(
			element('p', { className: 'metric-label', text: 'Entry Price' }),
			element('p', { className: 'levels-value', text: formatJobValue(entryPrice) }),
		);

		const slCard = element('div', { className: 'metric-card' });
		slCard.append(
			element('p', { className: 'metric-label', text: 'Stop Loss' }),
			element('p', { className: 'levels-value', text: formatJobValue(risk.stop_loss ?? risk.invalidation_level) }),
		);

		const targetCard = element('div', { className: 'metric-card' });
		targetCard.append(
			element('p', { className: 'metric-label', text: 'Target' }),
			element('p', { className: 'levels-value', text: formatJobValue(risk.target) }),
		);

		const rrCard = element('div', { className: 'metric-card' });
		rrCard.append(
			element('p', { className: 'metric-label', text: 'Risk / Reward' }),
			element('p', { className: 'levels-value', text: risk.risk_reward_ratio !== null && risk.risk_reward_ratio !== undefined ? `${risk.risk_reward_ratio}:1` : '—' }),
		);

		grid.append(entryCard, slCard, targetCard, rrCard);
		riskBlock.append(grid);
		panel.append(riskBlock);
	}

	const indicators = asObject(analysis.technical_indicators);
	const volume = asObject(analysis.volume_analysis);
	const indicatorEntries = [
		['RSI', indicators.RSI],
		['MACD', indicators.MACD],
		['BB Position', indicators.BB_position],
		['ATR', indicators.ATR],
		['ADX', indicators.ADX],
		['SMA20', indicators.SMA20],
		['Volume Ratio', volume.volume_ratio !== null && volume.volume_ratio !== undefined ? `${volume.volume_ratio}x` : null],
		['Volume Strength', volume.volume_strength],
	].filter(([, val]) => val !== null && val !== undefined);

	if (indicatorEntries.length) {
		const indBlock = element('div', { className: 'detail-block' });
		indBlock.append(element('h4', { text: 'Technical Indicators' }));
		const indChips = element('div', { className: 'chip-grid' });
		indicatorEntries.forEach(([label, val]) => {
			indChips.append(element('span', { className: 'capability-chip', text: `${label}: ${val}` }));
		});
		indBlock.append(indChips);
		panel.append(indBlock);
	}

	const mtf = asObject(analysis.multi_timeframe);
	if (Object.keys(mtf).length) {
		const mtfBlock = element('div', { className: 'detail-block' });
		mtfBlock.append(element('h4', { text: 'Multi-timeframe Analysis' }));
		const mtfChips = element('div', { className: 'chip-grid' });
		const alignment = asObject(mtf.alignment);
		const recommendation = asObject(mtf.recommendation);
		const timeframes = asObject(mtf.timeframes);
		// The endpoint nests the breakdown under `timeframes` beside sibling
		// `alignment` and `recommendation` keys. Reading those siblings as
		// timeframes renders the envelope and hides every real trend.
		const timeframeEntries = Object.entries(Object.keys(timeframes).length ? timeframes : mtf)
			.filter(([key]) => !MTF_ENVELOPE_KEYS.includes(key));
		timeframeEntries.forEach(([tf, tfData]) => {
			const tfObj = asObject(tfData);
			const tfTrend = tfObj.bias || tfObj.trend || tfObj.direction || tfObj.status || asLabelValue(tfData);
			if (tfTrend) {
				mtfChips.append(element('span', { className: 'capability-chip', text: `${tf}: ${displayLabel(tfTrend)}` }));
			}
		});

		const alignmentStatus = asLabelValue(alignment.status);
		if (alignmentStatus) {
			mtfChips.append(element('span', { className: 'capability-chip', text: `Alignment: ${displayLabel(alignmentStatus)}` }));
		}
		const alignmentConfidence = asLabelValue(alignment.confidence);
		if (alignmentConfidence) {
			mtfChips.append(element('span', { className: 'capability-chip', text: `Alignment confidence: ${displayLabel(alignmentConfidence)}` }));
		}
		const recommendedAction = asLabelValue(recommendation.action) || asLabelValue(mtf.recommendation);
		if (recommendedAction) {
			const tone = DECISION_ACTION_TONES[recommendedAction.toLowerCase()] || 'status-unknown';
			mtfChips.append(element('span', { className: `status-badge ${tone}`, text: `Recommendation: ${displayLabel(recommendedAction)}` }));
		}

		if (mtfChips.children.length) {
			mtfBlock.append(mtfChips);
			panel.append(mtfBlock);
		}
	}

	const reportText = typeof data.alertText === 'string' && data.alertText.trim()
		? data.alertText
		: asObject(data.payload).alertText;
	if (typeof reportText === 'string' && reportText.trim()) {
		panel.append(element('h4', { text: 'Report preview' }));
		panel.append(element('pre', { className: 'report-text', text: reportText }));
	}

	return panel;
};

const volumeConfirmationResult = (data) => {
	const panel = element('article', { className: 'operation-card verdict-panel' });
	panel.append(element('p', { className: 'eyebrow', text: 'Volume confirmation' }));
	const badges = element('div', { className: 'badge-row' });
	badges.append(data.confirmed === true
		? element('span', { className: 'status-badge status-ready', text: 'Confirmed' })
		: data.confirmed === false
			? element('span', { className: 'status-badge status-danger', text: 'Not confirmed' })
			: element('span', { className: 'status-badge status-active', text: 'Unknown' }));
	if (data.decision) badges.append(element('span', { className: 'capability-chip', text: displayLabel(data.decision) }));
	panel.append(badges);

	const identity = [data.symbol, data.timeframe].filter(Boolean).join(' · ');
	if (identity) panel.append(element('p', { className: 'request-state', text: identity }));

	const ratio = asFiniteNumber(data.volumeRatio);
	if (ratio !== null) {
		panel.append(createMeter(ratio / 2, `${ratio}x average volume · confirm threshold 1.2x`));
	}
	const strength = asObject(asObject(data.analysis).volume_analysis).volume_strength;
	if (strength) {
		panel.append(element('p', { className: 'capability-chip', text: `Strength: ${displayLabel(strength)}` }));
	}
	return panel;
};

const newsMonitorResults = (data) => {
	const wrap = element('div', { className: 'dashboard news-results' });
	if (data.dryRun === true) {
		wrap.append(element('p', { className: 'empty-state', text: 'Dry run: no notifications were sent and nothing was cached.' }));
	}
	const counterChips = summaryCounterChips(data.summary, [
		['analyzed', 'Analyzed'], ['cached', 'Cached'],
		['alerts_sent', data.dryRun === true ? 'Alerts generated' : 'Alerts sent'],
		['timeout', 'Timeout'], ['error', 'Error'], ['quota_exhausted', 'Quota exhausted'],
	]);
	if (counterChips.children.length) wrap.append(counterChips);

	(Array.isArray(data.results) ? data.results : []).forEach((item) => {
		const detail = asObject(item);
		const card = element('article', { className: 'operation-card news-result' });
		const badges = element('div', { className: 'badge-row' });
		badges.append(element('strong', { text: formatJobValue(detail.symbol) }));
		if (detail.status) badges.append(createStatusBadge(detail.status, RESULT_STATUS_TONES));
		if (detail.cached === true) badges.append(element('span', { className: 'capability-chip', text: 'from cache' }));
		card.append(badges);

		const alert = asObject(detail.alert);
		if (alert.headline) card.append(element('p', { className: 'alert-preview', text: String(alert.headline) }));
		if (alert.eventCategory) {
			card.append(element('span', { className: 'capability-chip', text: displayLabel(alert.eventCategory) }));
		}
		const confidence = asFiniteNumber(alert.confidence);
		if (confidence !== null) {
			card.append(createMeter(confidence, `${Math.round(confidence * 100)}% confidence`));
		}
		if (Array.isArray(alert.sources) && alert.sources.length) {
			const block = element('div', { className: 'detail-block' });
			block.append(element('h4', { text: 'Sources' }));
			const ul = element('ul', { className: 'detail-list' });
			alert.sources.slice(0, 8).forEach((source) => ul.append(sourceLink(source)));
			block.append(ul);
			card.append(block);
		}
		wrap.append(card);
	});
	return wrap.children.length ? wrap : null;
};

const analysisReportResult = (data) => {
	const wrap = element('div', { className: 'dashboard analysis-report' });
	const reportText = typeof data.alertText === 'string' && data.alertText.trim()
		? data.alertText
		: asObject(data.payload).alertText;
	if (typeof reportText === 'string' && reportText.trim()) {
		wrap.append(element('h4', { text: 'Report preview' }));
		wrap.append(element('pre', { className: 'report-text', text: reportText }));
	}
	const symbolTable = symbolResultsTable(data.results);
	if (symbolTable) {
		const section = element('section', { className: 'dashboard-section' });
		section.append(element('h3', { text: 'Symbol results' }), symbolTable);
		wrap.append(section);
	}
	const scans = scanResultSections(data.scanResults);
	if (scans) wrap.append(scans);
	const counterChips = summaryCounterChips(data.summary, [
		['analyzed', 'Analyzed'], ['delivered', 'Delivered'], ['success', 'Successful scans'],
		['error', 'Failed scans'], ['timeout', 'Timed out scans'], ['totalItems', 'Items'],
	]);
	if (counterChips.children.length) wrap.append(counterChips);
	const chips = deliveryChips(data.deliveryResults);
	if (chips.children.length) wrap.append(chips);
	return wrap.children.length ? wrap : null;
};

const costEstimateResult = (data) => {
	const estimate = (data && data.costEstimate) || null;
	if (!estimate) return null;
	const wrap = element('div', { className: 'dashboard analysis-report' });
	wrap.append(element('h4', { text: 'Cost estimate (preview)' }));
	wrap.append(element('p', { className: 'job-meta', text: 'Pre-flight estimate with zero billable calls. Input tokens use a rough upper bound (chars / 4); MCP/search costs are unknown, not $0. Actual rate may differ.' }));
	const chips = element('div', { className: 'chip-grid' });
	const items = [
		[`Tokens: ${estimate.tokensIn || 0} in / ${estimate.tokensOut || 0} out`, ''],
		[`Estimated cost: $${estimate.estimatedCostUsd || 0}`, 'status-ready'],
		[`Quota: ${estimate.quotaImpact && estimate.quotaImpact.summary ? estimate.quotaImpact.summary : 'n/a'}`, ''],
		[`Model: ${estimate.model || 'unknown'}`, ''],
	];
	items.forEach(([text, tone]) => chips.append(element('span', { className: `capability-chip ${tone}`, text })));
	wrap.append(chips);
	if (Array.isArray(estimate.warnings) && estimate.warnings.length) {
		estimate.warnings.forEach((warning) => wrap.append(element('p', { text: String(warning) })));
	}
	return wrap;
};

const asFiniteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const LABEL_VALUE_MAX_LENGTH = 40;

const asLabelValue = (value) => {
	if (typeof value !== 'string') return '';
	return value.trim().slice(0, LABEL_VALUE_MAX_LENGTH);
};

const sentimentBadge = (enrichment) => {
	const sentiment = enrichment && typeof enrichment === 'object' ? String(enrichment.sentiment || '') : '';
	if (!sentiment) return null;
	const score = asFiniteNumber(enrichment && enrichment.sentiment_score);
	return element('span', {
		className: `status-badge ${SENTIMENT_TONES[sentiment.toLowerCase()] || 'status-unknown'}`,
		text: `${displayLabel(sentiment)}${score !== null ? ` (${score})` : ''}`,
	});
};

const sessionBadge = (session) => {
	if (!session || typeof session !== 'string') return null;
	const norm = session.trim().toLowerCase();
	if (norm === 'unknown' || norm === '24/7') return null;
	const tones = {
		regular: 'status-ready',
		pre: 'status-active',
		post: 'status-disabled',
		closed: 'status-danger',
	};
	return element('span', {
		className: `status-badge ${tones[norm] || 'status-unknown'}`,
		text: `Sesión: ${norm}`,
	});
};

const deliveryChips = (results) => {
	const wrap = element('div', { className: 'chip-grid delivery-chips' });
	(Array.isArray(results) ? results : []).forEach((result) => {
		const ok = !!(result && result.success);
		wrap.append(element('span', {
			className: `capability-chip ${ok ? 'delivery-ok' : 'delivery-fail'}`,
			text: `${ok ? '✓' : '✗'} ${result && result.channel ? displayLabel(result.channel) : 'Unknown channel'}`,
		}));
	});
	return wrap;
};

const sourceLink = (source) => {
	const url = typeof source === 'string' ? source : source && typeof source === 'object' && source.url;
	const title = typeof source === 'string'
		? url
		: (source && typeof source === 'object' && (source.title || source.url)) || null;
	if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
		return element('li', { text: title || url || 'Unknown source' });
	}
	const li = element('li');
	const anchor = element('a', { text: title || url });
	anchor.href = url;
	anchor.setAttribute('target', '_blank');
	anchor.setAttribute('rel', 'noopener noreferrer');
	li.append(anchor);
	return li;
};

const detailListBlock = (labelText, values) => {
	if (!Array.isArray(values) || !values.length) return null;
	const block = element('div', { className: 'detail-block' });
	block.append(element('h4', { text: labelText }));
	const ul = element('ul', { className: 'detail-list' });
	values.slice(0, 12).forEach((value) => {
		ul.append(typeof value === 'object' && value !== null ? sourceLink(value) : element('li', { text: String(value) }));
	});
	block.append(ul);
	return block;
};

const appendRiskRows = (dl, data) => [
	['Invalidation level', data.invalidation_level],
	['Target level', data.target_level],
	['Setup type', data.setup_type],
	['Risk / reward', data.risk_reward_ratio],
].forEach(([label, value]) => {
	if (value === undefined || value === null || value === '') return;
	dl.append(element('dt', { text: label }), element('dd', { text: String(value) }));
});

const buildTradeUrl = (alertId) => {
	const tradeHash = `#/alerts/${encodeURIComponent(String(alertId))}/trade`;
	const loc = getWindowLocation();
	const origin = (loc && loc.origin) ? loc.origin : '';
	const pathname = (loc && loc.pathname) ? loc.pathname : '/admin';
	const search = (loc && loc.search) ? loc.search : '';
	return `${origin}${pathname}${search}${tradeHash}`;
};

const appendTradeLinkCopyButton = (container, alertId) => {
	if (!container || !alertId) return;
	const tradeUrl = buildTradeUrl(alertId);
	container.append(createCopyButton(tradeUrl, 'Copy trade link'));
};

const createAlertDetailPanel = (alert) => {
	const panel = element('article', { className: 'operation-card alert-detail' });
	const headCopy = element('div');
	headCopy.append(element('p', { className: 'eyebrow', text: 'Alert detail' }));
	if (alert && alert.id) {
		const idLine = element('p', { className: 'mono-line', text: String(alert.id) });
		idLine.append(createCopyButton(String(alert.id), 'Copy ID'));
		appendTradeLinkCopyButton(idLine, alert.id);
		headCopy.append(idLine);
	}
	const badges = element('div', { className: 'badge-row' });
	badges.append(alert && alert.enriched
		? element('span', { className: 'status-badge status-ready', text: 'Enriched' })
		: element('span', { className: 'status-badge status-disabled', text: 'Plain' }));
	const data = asObject(alert && alert.enrichmentData);
	const sentimentNode = sentimentBadge(data);
	if (sentimentNode) badges.append(sentimentNode);
	const sessionNode = sessionBadge(alert && alert.session);
	if (sessionNode) badges.append(sessionNode);
	const head = element('div', { className: 'section-heading' });
	head.append(headCopy, badges);
	panel.append(head);

	if (alert && alert.receivedAt) {
		panel.append(createTimestamp(alert.receivedAt));
	}
	if (alert && typeof alert.text === 'string') {
		panel.append(element('h4', { text: 'Alert text' }));
		panel.append(element('pre', { className: 'report-text', text: alert.text }));
	}

	const levelsBlock = (() => {
		const levels = asObject(data.technical_levels);
		const supports = Array.isArray(levels.supports) ? levels.supports : [];
		const resistances = Array.isArray(levels.resistances) ? levels.resistances : [];
		if (!supports.length && !resistances.length) return null;
		const block = element('div', { className: 'detail-block' });
		block.append(element('h4', { text: 'Technical levels' }));
		const grid = element('div', { className: 'levels-grid' });
		[['Supports', supports], ['Resistances', resistances]].forEach(([label, values]) => {
			const column = element('div');
			column.append(element('p', { className: 'metric-label', text: label }));
			column.append(element('p', {
				className: 'levels-value',
				text: values.slice(0, 8).map((value) => String(value)).join(' · ') || '—',
			}));
			grid.append(column);
		});
		block.append(grid);
		return block;
	})();
	if (levelsBlock) panel.append(levelsBlock);

	const insightsBlock = detailListBlock('Key insights', Array.isArray(data.insights) ? data.insights : []);
	if (insightsBlock) panel.append(insightsBlock);

	const sources = Array.isArray(data.sources) ? data.sources : [];
	if (sources.length) {
		const block = element('div', { className: 'detail-block' });
		block.append(element('h4', { text: 'Sources' }));
		const ul = element('ul', { className: 'detail-list' });
		sources.slice(0, 10).forEach((source) => ul.append(sourceLink(source)));
		block.append(ul);
		panel.append(block);
	}

	const hasRisk = ['invalidation_level', 'target_level', 'setup_type', 'risk_reward_ratio']
		.some((key) => data[key] !== undefined && data[key] !== null && data[key] !== '');
	if (hasRisk) {
		const block = element('div', { className: 'detail-block' });
		block.append(element('h4', { text: 'Risk parameters' }));
		const dl = element('dl', { className: 'risk-list' });
		appendRiskRows(dl, data);
		block.append(dl);
		panel.append(block);
	}

	const provenance = asObject(data.promptProvenance || data.prompt_provenance);
	if (provenance.name) {
		panel.append(element('p', {
			className: 'request-state',
			text: `Prompt: ${provenance.name} (${provenance.source || 'unknown source'}`
				+ `${provenance.version != null ? ` v${provenance.version}` : ''})`,
		}));
	}
	const tokens = asObject(alert && alert.tokenUsage);
	if (tokens.totalTokens !== undefined) {
		panel.append(element('p', {
			className: 'request-state',
			text: `Token usage: ${tokens.inputTokens ?? '?'} in · ${tokens.outputTokens ?? '?'} out · ${tokens.totalTokens} total`,
		}));
	}
	if (data.truncated === true) {
		panel.append(element('p', { className: 'request-state', text: 'Enrichment content was truncated.' }));
	}
	panel.append(createTradeTicket({ alert, defaultOrigin: 'admin_alert' }));
	return panel;
};

let nextAlertDetailId = 0;

const createAlertCard = (alert, { onSelect, isSelected = false, registerCheckbox } = {}) => {
	const card = element('article', { className: 'operation-card alert-card' });
	card.tabIndex = 0;
	const headCopy = element('div');
	if (alert && alert.id && typeof onSelect === 'function') {
		const selectLabel = element('label', { className: 'alert-select-label' });
		const checkbox = element('input', { className: 'alert-select-checkbox' });
		checkbox.type = 'checkbox';
		checkbox.checked = Boolean(isSelected);
		checkbox.setAttribute('aria-label', `Select alert ${alert.id}`);
		checkbox.addEventListener('change', () => onSelect(alert.id, checkbox.checked));
		if (typeof registerCheckbox === 'function') registerCheckbox(checkbox);
		selectLabel.append(checkbox);
		headCopy.append(selectLabel);
	}
	headCopy.append(element('p', {
		className: 'eyebrow',
		text: alert && alert.source ? `Source: ${alert.source}` : 'Stored alert',
	}));
	if (alert && alert.id) {
		const idLine = element('p', { className: 'mono-line', text: String(alert.id) });
		idLine.append(createCopyButton(String(alert.id), 'Copy ID'));
		appendTradeLinkCopyButton(idLine, alert.id);
		headCopy.append(idLine);
	}
	const badges = element('div', { className: 'badge-row' });
	if (alert && alert.receivedAt) badges.append(createTimestamp(alert.receivedAt));
	badges.append(alert && alert.enriched
		? element('span', { className: 'status-badge status-ready', text: 'Enriched' })
		: element('span', { className: 'status-badge status-disabled', text: 'Plain' }));
	const sentimentNode = sentimentBadge(asObject(alert && alert.enrichmentData));
	if (sentimentNode) badges.append(sentimentNode);
	const sessionNode = sessionBadge(alert && alert.session);
	if (sessionNode) badges.append(sessionNode);
	const head = element('div', { className: 'section-heading' });
	head.append(headCopy, badges);
	card.append(head);

	const text = alert && typeof alert.text === 'string' ? alert.text : '';
	card.append(element('p', {
		className: 'alert-preview',
		text: text.length > 200 ? `${text.slice(0, 200)}…` : text,
	}));

	const chips = deliveryChips(alert && alert.deliveryResults);
	if (chips.children.length) card.append(chips);

	nextAlertDetailId += 1;
	const detailId = `alert-detail-${nextAlertDetailId}`;
	const detailsToggle = element('button', {
		text: 'Show detail',
		attributes: { 'aria-expanded': 'false', 'aria-controls': detailId },
	});
	detailsToggle.type = 'button';
	const detailHost = element('div', {
		attributes: {
			id: detailId,
			role: 'region',
			'aria-label': alert && alert.id ? `Alert ${alert.id} details` : 'Alert details',
		},
	});
	detailHost.id = detailId;
	let builtDetail = false;
	const toggleDetail = () => {
		const expanded = detailHost.hidden;
		if (expanded && !builtDetail) {
			detailHost.replaceChildren(createAlertDetailPanel(alert));
			builtDetail = true;
		}
		detailHost.hidden = !expanded;
		detailsToggle.textContent = expanded ? 'Hide detail' : 'Show detail';
		detailsToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
	};
	detailsToggle.addEventListener('click', toggleDetail);
	card.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' && event.target === card) {
			event.preventDefault();
			toggleDetail();
		}
	});
	detailHost.hidden = true;
	card.append(detailsToggle, detailHost);
	return card;
};

const createMetricCard = (label, value, meta) => {
	const card = element('article', { className: 'metric-card' });
	card.append(
		element('p', { className: 'metric-label', text: label }),
		element('strong', { className: 'metric-value', text: String(value) }),
		element('p', { className: 'metric-meta', text: meta || '' }),
	);
	return card;
};

const renderStatusCards = (container, entries, emptyText, { detailed = false } = {}) => {
	container.replaceChildren();
	if (!entries.length) {
		container.append(createEmptyState(emptyText));
		return;
	}
	entries.forEach(([name, detail]) => {
		if (detailed) {
			const status = effectiveStatus(detail);
			const card = element('details', { className: 'status-card status-detail-card' });
			const summary = element('summary', { className: 'status-detail-summary' });
			const copy = element('div');
			copy.append(
				element('strong', { text: displayLabel(name) }),
				element('small', { text: detail.provider ? `Provider: ${detail.provider}` : displayStatus(status) }),
			);
			summary.append(copy, createStatusBadge(status));
			const list = element('dl', { className: 'status-detail-list' });
			statusDetailFields.forEach(([key, label, timestamp]) => {
				const fieldValue = statusFieldValue(detail, key);
				if (fieldValue === undefined || fieldValue === null || fieldValue === '') return;
				const value = element('dd');
				value.append(timestamp ? createTimestamp(fieldValue) : element('span', { text: Array.isArray(fieldValue) ? fieldValue.join(', ') : String(fieldValue) }));
				list.append(element('dt', { text: label }), value);
			});
			nestedStatusEntries(detail).forEach(([nestedName, nested]) => {
				const value = element('dd');
				value.append(createStatusBadge(nested.status));
				list.append(
					element('dt', { text: displayLabel(nestedName) }),
					value,
				);
			});
			card.append(summary, list);
			container.append(card);
			return;
		}
		const card = element('article', { className: 'status-card' });
		const status = effectiveStatus(detail);
		const copy = element('div');
		copy.append(
			element('strong', { text: displayLabel(name) }),
			element('small', { text: detail.provider ? `Provider: ${detail.provider}` : displayStatus(status) }),
		);
		const badge = element('span', {
			className: `status-badge status-${statusTone(status)}`,
			text: displayStatus(status),
		});
		card.append(copy, badge);
		container.append(card);
	});
};

const renderSystemIssuesWarning = (container, { dependencies, deliverySummary, jobsData, outcomesData, status }) => {
	container.replaceChildren();
	const issues = [];

	(dependencies || []).forEach(([name, detail]) => {
		if (statusNeedsAttention(detail)) {
			const dependencyStatus = effectiveStatus(detail);
			issues.push({
				label: `${displayLabel(name)}: ${displayStatus(dependencyStatus)}`,
				detail: detail.provider ? `Provider: ${detail.provider}` : (detail.error || 'Check configuration and service credentials.'),
				tone: statusTone(dependencyStatus),
			});
		}
	});
	if (!deliverySummary?.summary?.delivery) {
		issues.push({
			label: 'Delivery metrics unavailable',
			detail: 'Alert storage may be disabled or the summary request failed.',
			tone: 'unknown',
		});
	}
	if (!Array.isArray(jobsData?.jobs)) {
		issues.push({
			label: 'Job metrics unavailable',
			detail: 'The jobs request did not return a list.',
			tone: 'unknown',
		});
	}
	if (status?.featureFlags?.signalOutcomeTracking && !Array.isArray(outcomesData?.outcomes)) {
		issues.push({
			label: 'Outcome metrics unavailable',
			detail: 'The outcome request did not return a list.',
			tone: 'unknown',
		});
	}
	const newsMonitorEnabled = status?.dependencies?.newsMonitor?.enabled ?? status?.featureFlags?.newsMonitor ?? true;
	if (newsMonitorEnabled && (status?.dependencies?.newsMonitor?.paused || status?.featureFlags?.newsMonitorPaused)) {
		issues.push({
			label: 'News monitor paused',
			detail: 'News ingestion and analysis are paused.',
			tone: 'unknown',
		});
	}

	if (deliverySummary && deliverySummary.summary && deliverySummary.summary.delivery) {
		const { totalFailure, byChannel } = deliverySummary.summary.delivery;
		if (Number(totalFailure) > 0) {
			const channelFailures = Object.entries(asObject(byChannel))
				.filter(([, stats]) => Number(stats.failure) > 0)
				.map(([ch, stats]) => `${displayLabel(ch)} (${stats.failure} failed)`)
				.join(', ');
			issues.push({
				label: `Delivery alerts had ${totalFailure} failure${totalFailure === 1 ? '' : 's'}`,
				detail: channelFailures || 'Check webhook destinations and channel settings.',
				tone: 'danger',
			});
		}
	}

	const jobs = Array.isArray(jobsData?.jobs) ? jobsData.jobs : [];
	const failedJobs = jobs.filter((j) => j.status === 'failed');
	if (failedJobs.length > 0) {
		issues.push({
			label: `${failedJobs.length} background job${failedJobs.length === 1 ? '' : 's'} failed`,
			detail: 'Inspect the Jobs view for error details and retry options.',
			tone: 'misconfigured',
		});
	}

	if (!issues.length) {
		const healthyCard = element('div', { className: 'dashboard-healthy-card' });
		healthyCard.append(
			element('span', { className: 'status-badge status-ready', text: 'Healthy' }),
			element('span', { text: 'All configured services and delivery channels operating normally.' }),
		);
		container.append(healthyCard);
		return;
	}

	const grid = element('div', { className: 'status-grid' });
	issues.forEach((issue) => {
		const card = element('article', { className: 'status-card' });
		const copy = element('div');
		copy.append(
			element('strong', { text: issue.label }),
			element('small', { text: issue.detail }),
		);
		const badge = element('span', {
			className: `status-badge status-${issue.tone}`,
			text: issue.tone === 'danger' ? 'Error' : 'Warning',
		});
		card.append(copy, badge);
		grid.append(card);
	});
	container.append(grid);
};

const renderDeliveryHealthDashboard = (container, deliverySummary) => {
	container.replaceChildren();
	if (!deliverySummary || !deliverySummary.summary || !deliverySummary.summary.delivery) {
		container.append(createEmptyState('No recent delivery metrics reported or alert storage disabled.'));
		return;
	}
	const summary = deliverySummary.summary;
	const delivery = summary.delivery || {};
	const totalSuccess = Number(delivery.totalSuccess) || 0;
	const totalFailure = Number(delivery.totalFailure) || 0;
	const totalDeliveries = totalSuccess + totalFailure;
	const successRate = totalDeliveries > 0 ? Math.round((totalSuccess / totalDeliveries) * 100) : 100;

	const metricsGrid = element('div', { className: 'metric-grid' });
	metricsGrid.append(
		createMetricCard('Total alerts', summary.totalAlerts ?? 0, 'In monitored window'),
		createMetricCard('Successful deliveries', totalSuccess, `${successRate}% success rate`),
		createMetricCard('Failed deliveries', totalFailure, totalFailure > 0 ? 'Requires attention' : '0 failures'),
		createMetricCard('Overall delivery rate', `${successRate}%`, `${totalSuccess}/${totalDeliveries} delivered`),
	);

	const channels = Object.entries(asObject(delivery.byChannel));
	const channelGrid = element('div', { className: 'status-grid' });
	if (!channels.length) {
		channelGrid.append(createEmptyState('No channel delivery stats reported.'));
	} else {
		channels.forEach(([channelName, stats]) => {
			const card = element('article', { className: 'status-card' });
			const copy = element('div');
			const chTotal = Number(stats.total) || (Number(stats.success) || 0) + (Number(stats.failure) || 0);
			const chSuccess = Number(stats.success) || 0;
			const chFailure = Number(stats.failure) || 0;
			const chRate = chTotal > 0 ? Math.round((chSuccess / chTotal) * 100) : 100;
			copy.append(
				element('strong', { text: displayLabel(channelName) }),
				element('small', { text: `${chSuccess} success · ${chFailure} failed (${chRate}%)` }),
			);
			const badge = element('span', {
				className: `status-badge ${chFailure > 0 ? 'status-misconfigured' : 'status-ready'}`,
				text: `${chRate}%`,
			});
			card.append(copy, badge);
			channelGrid.append(card);
		});
	}

	container.append(metricsGrid, channelGrid);
};

const renderActiveWorkDashboard = (container, { jobsData, outcomesData, status }) => {
	container.replaceChildren();
	const trackingEnabled = Boolean(status?.featureFlags?.signalOutcomeTracking);
	const jobsAvailable = Array.isArray(jobsData?.jobs);
	const outcomesAvailable = Array.isArray(outcomesData?.outcomes);
	const jobs = jobsAvailable ? jobsData.jobs : [];
	const inFlightJobs = jobs.filter((j) => ['pending', 'processing'].includes(j.status));
	const completedJobs = jobs.filter((j) => j.status === 'completed');
	const failedJobs = jobs.filter((j) => j.status === 'failed');

	const outcomes = outcomesAvailable ? outcomesData.outcomes : [];
	const pendingOutcomes = outcomes.filter((o) => o.outcomeEvaluated === false
		&& Object.values(asObject(o.outcomes)).some((window) => window?.status === 'pending'));
	const evaluatedOutcomes = outcomes.filter((o) => Object.values(asObject(o.outcomes))
		.some((window) => window?.status === 'evaluated'));

	const pendingCountLabel = trackingEnabled
		? (outcomesAvailable ? pendingOutcomes.length : '—')
		: '—';
	const pendingDetailLabel = trackingEnabled
		? (outcomesAvailable ? `${evaluatedOutcomes.length} evaluated signals` : 'Outcome metrics unavailable')
		: 'Outcome tracking disabled';

	const metricsGrid = element('div', { className: 'metric-grid' });
	metricsGrid.append(
		createMetricCard('In-flight jobs', inFlightJobs.length, `${completedJobs.length} completed · ${failedJobs.length} failed`),
		createMetricCard('Pending outcomes', pendingCountLabel, pendingDetailLabel),
		createMetricCard('Outcome tracking', trackingEnabled ? 'Active' : 'Disabled', 'Signal evaluation'),
		createMetricCard('Worker health', displayStatus(status?.dependencies?.signalOutcomeWorker?.status || 'disabled'), 'Background worker'),
	);

	const workList = element('div', { className: 'form-fields' });
	if (inFlightJobs.length > 0) {
		const jobGroup = element('div');
		jobGroup.append(element('strong', { text: `Active background jobs (${inFlightJobs.length}):` }));
		inFlightJobs.slice(0, 5).forEach((job) => {
			const item = element('div', { className: 'mono-line' });
			item.append(
				element('span', { className: 'status-badge status-active', text: job.status }),
				element('span', { text: `${job.jobId} · ${job.type || 'analysis'}` }),
			);
			jobGroup.append(item);
		});
		workList.append(jobGroup);
	}
	if (pendingOutcomes.length > 0) {
		const outcomeGroup = element('div');
		outcomeGroup.append(element('strong', { text: `Pending signal evaluations (${pendingOutcomes.length}):` }));
		pendingOutcomes.slice(0, 5).forEach((outcome) => {
			const item = element('div', { className: 'mono-line' });
			item.append(
				element('span', { className: 'status-badge status-active', text: 'pending' }),
				element('span', { text: `${outcome.symbol || outcome.id} · waiting evaluation` }),
			);
			outcomeGroup.append(item);
		});
		workList.append(outcomeGroup);
	}

	if (!jobsAvailable) {
		workList.append(createEmptyState('Job metrics unavailable; retry after dependencies recover.'));
	}
	if (trackingEnabled && !outcomesAvailable) {
		workList.append(createEmptyState('Outcome metrics unavailable; retry after dependencies recover.'));
	}

	if (!inFlightJobs.length && !pendingOutcomes.length && jobsAvailable && (!trackingEnabled || outcomesAvailable)) {
		workList.append(createEmptyState(trackingEnabled
			? 'No in-flight background jobs or pending outcome evaluations.'
			: 'No in-flight background jobs.'));
	}

	container.append(metricsGrid, element('p', { className: 'request-state', text: 'Counts reflect the latest 20 jobs and outcomes.' }), workList);
};

const renderRecentAlertsDashboard = (container, alertsData) => {
	container.replaceChildren();
	const alerts = Array.isArray(alertsData?.alerts) ? alertsData.alerts : [];
	if (!alerts.length) {
		container.append(createEmptyState('No recent alerts stored or alert storage disabled.'));
		return;
	}
	const alertsList = element('div', { className: 'form-fields' });
	alerts.slice(0, 10).forEach((alert) => {
		const card = element('article', { className: 'alert-card status-card' });
		const header = element('div');
		const symbolOrSource = alert.symbol || alert.source || alert.id || 'Alert';
		const chips = deliveryChips(alert.deliveryResults);
		header.append(
			element('strong', { text: symbolOrSource }),
			element('small', { text: `${alert.enriched ? 'Enriched' : 'Plain'} · ${alert.receivedAt ? new Date(alert.receivedAt).toLocaleString() : 'Recent'}` }),
		);
		const badge = element('span', {
			className: `status-badge ${alert.enriched ? 'status-ready' : 'status-disabled'}`,
			text: alert.enriched ? 'Enriched' : 'Plain',
		});
		card.append(header, badge);
		if (chips.children.length > 0) {
			card.append(chips);
		}
		alertsList.append(card);
	});
	container.append(alertsList);
};

const renderStatusDependencies = (container, entries, filter = 'all', search = '') => {
	const query = String(search).trim().toLowerCase();
	const filtered = entries
		.filter(([name, detail]) => {
			const toneMatches = filter === 'all'
				|| (filter === 'attention' && statusNeedsAttention(detail))
				|| (filter === 'ready' && effectiveStatus(detail) === 'ready')
				|| (filter === 'disabled' && detail.status === 'disabled')
				|| (filter === 'unknown' && statusDetails(detail).some((statusDetail) => statusDetail.status === 'unknown'));
			const searchableStatuses = statusDetails(detail)
				.flatMap((statusDetail) => [statusDetail.status, displayStatus(statusDetail.status)])
				.join(' ');
			const searchable = `${displayLabel(name)} ${detail.provider || ''} ${searchableStatuses}`.toLowerCase();
			return toneMatches && (!query || searchable.includes(query));
		})
		.sort(([leftName, left], [rightName, right]) => {
			const priority = (detail) => statusNeedsAttention(detail) ? 0 : !hasStatus(detail) ? 1 : detail.status === 'ready' ? 2 : 1;
			return priority(left) - priority(right) || displayLabel(leftName).localeCompare(displayLabel(rightName));
		});
	renderStatusCards(container, filtered, 'No dependencies match these filters.', { detailed: true });
};

const renderStatusDashboard = ({ metrics, channelGrid, dependencyGrid, featureGrid, lastChecked }, status, { renderDependencies } = {}) => {
	const service = asObject(status.service);
	const features = Object.entries(asObject(status.featureFlags)).filter(([, enabled]) => enabled === true);
	const channels = statusEntries(status.deliveryChannels);
	const dependencies = statusEntries(status.dependencies);
	const dependencyCounts = statusCounts(dependencies);
	const attentionCount = dependencies.filter(([, detail]) => statusNeedsAttention(detail)).length;

	metrics.replaceChildren(
		createMetricCard('Service', service.name || 'Unknown service', service.version ? `Version ${service.version}` : 'Version unavailable'),
		createMetricCard('Environment', service.environment || 'Unknown', service.commit ? `Commit ${String(service.commit).slice(0, 8)}` : 'Commit unavailable'),
		createMetricCard('Features', `${features.length} enabled`, `${Object.keys(asObject(status.featureFlags)).length} configured flags`),
		createMetricCard('Dependencies', `${dependencyCounts.ready || 0} ready`, `${attentionCount} need attention · ${dependencyCounts.disabled || 0} disabled`),
	);
	lastChecked.textContent = `Last checked ${new Date().toLocaleTimeString()}`;

	renderStatusCards(channelGrid, channels, 'No delivery channels reported.');
	if (typeof renderDependencies === 'function') renderDependencies(dependencies);
	else renderStatusCards(dependencyGrid, dependencies, 'No dependencies reported.');
	featureGrid.replaceChildren();
	if (!features.length) {
		featureGrid.append(element('p', { className: 'request-state', text: 'No feature flags are enabled.' }));
		return;
	}
	features.forEach(([name]) => featureGrid.append(element('span', {
		className: 'capability-chip',
		text: displayLabel(name),
	})));
};

const renderStatusUnavailable = ({ metrics, channelGrid, dependencyGrid, featureGrid, lastChecked }) => {
	metrics.replaceChildren(element('p', { className: 'request-state', text: 'Status unavailable. Check the API key and service logs.' }));
	lastChecked.textContent = 'Status unavailable.';
	renderStatusCards(channelGrid, [], 'Status unavailable.');
	renderStatusCards(dependencyGrid, [], 'Status unavailable.');
	featureGrid.replaceChildren(createEmptyState('Status unavailable.'));
};

const createStatusExplorer = () => {
	const dashboard = element('div', { className: 'dashboard' });
	const hero = element('section', { className: 'dashboard-hero' });
	const heroCopy = element('div');
	const lastChecked = element('p', { className: 'request-state', text: i18n.t('Waiting for live status…') });
	heroCopy.append(
		element('p', { className: 'eyebrow', text: i18n.t('status.eyebrow', { default: 'Runtime status' }) }),
		element('h2', { text: i18n.t('views.status') }),
		element('p', { text: i18n.t('status.description', { default: 'Inspect dependency readiness, delivery channels and worker health.' }) }),
		lastChecked,
	);
	const refreshButton = element('button', { className: 'button-primary', text: i18n.t('actions.refreshStatus') });
	refreshButton.type = 'button';
	hero.append(heroCopy, refreshButton);

	const metrics = element('div', { className: 'metric-grid' });
	metrics.append(element('p', { className: 'request-state', text: i18n.t('Loading live status…') }));
	const channelGrid = element('div', { className: 'status-grid' });
	const dependencyGrid = element('div', { className: 'status-grid' });
	const featureGrid = element('div', { className: 'chip-grid' });
	const searchLabel = element('label', { text: i18n.t('filters.searchDependencies') });
	const search = element('input');
	search.name = 'dependency-search';
	search.type = 'search';
	search.placeholder = i18n.t('status.searchPlaceholder', { default: 'Name, provider or status' });
	searchLabel.append(search);
	const toneLabel = element('label', { text: i18n.t('filters.filterByStatus') });
	const tone = element('select');
	tone.name = 'dependency-tone';
	[
		['all', i18n.t('status.all')],
		['attention', i18n.t('status.attention')],
		['ready', i18n.t('status.ready')],
		['disabled', i18n.t('status.disabled')],
		['unknown', i18n.t('status.unknown')],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		tone.append(option);
	});
	toneLabel.append(tone);
	const filters = element('div', { className: 'status-filter-bar' });
	filters.append(searchLabel, toneLabel);

	const statusOutput = element('div', { className: 'response-block', text: i18n.t('No status response yet.') });
	let lastRawStatus = '';
	const rawCopyButton = createCopyButton(() => lastRawStatus, i18n.t('actions.copyDetails'));
	rawCopyButton.hidden = true;
	const rawStatus = element('details', { className: 'raw-status' });
	rawStatus.append(
		element('summary', { text: i18n.t('Response details') }),
		rawCopyButton,
		statusOutput,
	);

	const section = (title, content) => {
		const node = element('section', { className: 'dashboard-section' });
		node.append(element('h3', { text: title }), content);
		return node;
	};
	dashboard.append(
		hero,
		metrics,
		section(i18n.t('status.deliveryChannels', { default: 'Delivery channels' }), channelGrid),
		section(i18n.t('status.dependencyFilters', { default: 'Dependency filters' }), filters),
		section(i18n.t('status.dependencyHealth', { default: 'Dependency health' }), dependencyGrid),
		section(i18n.t('status.enabledCapabilities', { default: 'Enabled capabilities' }), featureGrid),
		rawStatus,
	);

	let dependencies = [];
	const renderDependencies = () => renderStatusDependencies(dependencyGrid, dependencies, tone.value, search.value);
	search.addEventListener('input', renderDependencies);
	tone.addEventListener('change', renderDependencies);
	const loadStatus = async () => {
		lastRawStatus = '';
		rawCopyButton.hidden = true;
		const status = await sendRequest({
			definition: STATUS_DEFINITION,
			path: STATUS_DEFINITION.path,
			button: refreshButton,
			output: statusOutput,
		});
		if (status && typeof status === 'object') {
			lastRawStatus = JSON.stringify(status);
			rawCopyButton.hidden = false;
			dependencies = statusEntries(status.dependencies);
			renderStatusDashboard({ metrics, channelGrid, dependencyGrid, featureGrid, lastChecked }, status, { renderDependencies });
		} else {
			dependencies = [];
			renderStatusUnavailable({ metrics, channelGrid, dependencyGrid, featureGrid, lastChecked });
		}
	};
	refreshButton.addEventListener('click', () => { loadStatus(); });
	if (getElement('api-key')?.value || (authState.enabled && authState.user)) loadStatus();
	else metrics.replaceChildren(element('p', { className: 'request-state', text: 'Enter an API key to load live status.' }));
	return dashboard;
};

const SELFTEST_UNAVAILABLE_TEXT = 'The self-test report is unavailable. GET /api/selftest did not return a result, so no check evidence exists to show.';
const SELFTEST_MODULE_MISSING_TEXT = 'Diagnostics module unavailable. src/admin/admin-diagnostics.js did not load, so the self-test report cannot be rendered.';

const getDiagnosticsApi = () => window.CabrosAdminDiagnostics || null;

const createDiagnosticsView = () => {
	const diagnostics = getDiagnosticsApi();
	const dashboard = element('div', { className: 'dashboard' });
	const hero = element('section', { className: 'dashboard-hero' });
	const heroCopy = element('div');
	const lastChecked = element('p', { className: 'request-state', text: 'Waiting for the self-test result…' });
	heroCopy.append(
		element('p', { className: 'eyebrow', text: 'Outbound diagnostics' }),
		element('h2', { text: 'Self-test' }),
		element('p', { text: 'Per-check evidence for Telegram, Gemini, TradingView MCP, Firestore and Binance. Run it when something looks quiet.' }),
		lastChecked,
	);
	const heroActions = element('div', { className: 'selftest-actions' });
	const refreshButton = element('button', { className: 'button-ghost', text: typeof i18n !== 'undefined' ? i18n.t('actions.refreshReport', { default: 'Refresh report' }) : 'Refresh report' });
	refreshButton.type = 'button';
	const runButton = element('button', { className: 'button-primary', text: typeof i18n !== 'undefined' ? i18n.t('actions.runSelfTest', { default: 'Run self-test' }) : 'Run self-test' });
	runButton.type = 'button';
	heroActions.append(refreshButton, runButton);
	hero.append(heroCopy, heroActions);

	const reportHost = element('div', { className: 'selftest-host' });
	const runOutput = element('div', { className: 'response-block', text: 'No self-test run from this console yet.' });
	dashboard.append(hero, reportHost, runOutput);
	if (!diagnostics) {
		lastChecked.textContent = 'Diagnostics module unavailable.';
		reportHost.append(createEmptyState(SELFTEST_MODULE_MISSING_TEXT));
		return dashboard;
	}
	reportHost.append(element('p', { className: 'request-state', text: 'Loading the last self-test result…' }));

	const renderReport = (data) => {
		lastChecked.textContent = `Last checked ${new Date().toLocaleTimeString()}`;
		reportHost.replaceChildren(diagnostics.renderSelfTest(data));
	};

	const renderUnavailable = (failure) => {
		lastChecked.textContent = 'Self-test report unavailable.';
		const serverMessage = failure && typeof failure.error === 'string' ? failure.error.trim() : '';
		reportHost.replaceChildren(diagnostics.renderUnavailable(serverMessage || SELFTEST_UNAVAILABLE_TEXT));
	};

	// sendRequest resolves with undefined for two different situations: the response was an
	// HTTP failure, or the request never reached the network at all. The pre-flight returns
	// (declined confirm, denied role, expired sign-in, unbuildable request, superseded view)
	// taught this console nothing new, so overwriting the loaded report with "unavailable"
	// would destroy evidence that is still the best answer available. An attempted request
	// that failed is the opposite case and does repaint.
	const NO_NEW_EVIDENCE_OUTCOMES = new Set([
		REQUEST_OUTCOMES.AUTHORIZATION_DENIED,
		REQUEST_OUTCOMES.SIGN_IN_EXPIRED,
		REQUEST_OUTCOMES.INVALID_REQUEST,
		REQUEST_OUTCOMES.CANCELLED,
		REQUEST_OUTCOMES.SUPERSEDED,
	]);

	const requestSelfTest = async (definition, button) => {
		let failure = null;
		let outcome = null;
		const data = await sendRequest({
			definition,
			path: definition.path,
			button,
			output: runOutput,
			captureResponseData: (parsed) => {
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) failure = parsed;
			},
			captureOutcome: (recorded) => { outcome = recorded; },
		});
		if (data && typeof data === 'object') {
			renderReport(data);
			return;
		}
		if (outcome && NO_NEW_EVIDENCE_OUTCOMES.has(outcome)) return;
		renderUnavailable(failure);
	};

	refreshButton.addEventListener('click', () => { requestSelfTest(SELFTEST_DEFINITION, refreshButton); });
	runButton.addEventListener('click', () => {
		requestSelfTest(SELFTEST_RUN_DEFINITION, runButton).catch(() => {});
	});

	if (getElement('api-key')?.value || (authState.enabled && authState.user)) requestSelfTest(SELFTEST_DEFINITION, refreshButton).catch(() => {});
	else reportHost.replaceChildren(createEmptyState('Enter an API key or sign in to load the self-test report.'));
	return dashboard;
};

const getReleaseNotesApi = () => window.CabrosAdminReleaseNotes || null;

const createWhatChangedView = () => {
	const releaseNotesApi = getReleaseNotesApi();
	const tr = (key, fallback, params) => (typeof i18n !== 'undefined'
		? i18n.t(key, { ...(params || {}), default: fallback })
		: fallback);
	const dashboard = element('div', { className: 'dashboard' });
	const hero = element('section', { className: 'dashboard-hero' });
	const heroCopy = element('div');
	const lastChecked = element('p', { className: 'request-state', text: 'Waiting for release notes…' });
	heroCopy.append(
		element('p', { className: 'eyebrow', text: tr('releaseNotes.eyebrow', 'Release notes') }),
		element('h2', { text: tr('views.whatChanged', 'What changed') }),
		element('p', { text: tr('releaseNotes.subtitle', 'Recent merged changes grouped by UTC day, with type and breaking-change filters.') }),
		lastChecked,
	);
	const refreshButton = element('button', {
		className: 'button-primary',
		text: tr('actions.refresh', 'Refresh'),
	});
	refreshButton.type = 'button';
	hero.append(heroCopy, refreshButton);

	const controlsForm = element('form', { className: 'operation-card release-controls' });
	const chipGroup = element('div', { className: 'release-chips', attributes: { role: 'group', 'aria-label': 'Release note filters' } });
	const activeChips = new Set();
	const chipNames = releaseNotesApi?.FILTER_CHIPS || ['feat', 'fix', 'perf', 'breaking'];
	const chipButtons = chipNames.map((chip) => {
		const btn = element('button', { className: 'filter-chip', text: chip });
		btn.type = 'button';
		btn.dataset.releaseChip = chip;
		btn.setAttribute('aria-pressed', 'false');
		chipGroup.append(btn);
		return btn;
	});

	const sinceLabel = element('label', { text: tr('releaseNotes.sinceLabel', 'Since'), attributes: { for: 'release-notes-since' } });
	const sinceInput = element('input', {
		attributes: {
			id: 'release-notes-since',
			name: 'since',
			type: 'text',
			placeholder: 'YYYY-MM-DD',
		},
	});
	const sinceField = element('div', { className: 'field' });
	sinceField.append(sinceLabel, sinceInput);

	const windowLabel = element('label', { text: tr('releaseNotes.windowLabel', 'Window'), attributes: { for: 'release-notes-window' } });
	const windowSelect = element('select', { attributes: { id: 'release-notes-window', name: 'window' } });
	[
		['100', tr('releaseNotes.window100', '100 entries')],
		['50', tr('releaseNotes.window50', '50 entries')],
	].forEach(([value, label]) => {
		const opt = element('option', { text: label, attributes: { value } });
		opt.value = value;
		windowSelect.append(opt);
	});
	windowSelect.value = '100';
	const windowField = element('div', { className: 'field' });
	windowField.append(windowLabel, windowSelect);

	const applyButton = element('button', { className: 'button-ghost', text: tr('releaseNotes.apply', 'Apply') });
	applyButton.type = 'submit';
	const clearButton = element('button', {
		className: 'button-ghost',
		text: tr('actions.clearFilters', 'Clear filters'),
	});
	clearButton.type = 'button';

	controlsForm.append(chipGroup, sinceField, windowField, applyButton, clearButton);

	const reportHost = element('div', { className: 'release-notes-host' });
	const requestOutput = element('div', { className: 'response-block', text: 'No release notes loaded yet.' });
	dashboard.append(hero, controlsForm, reportHost, requestOutput);

	if (!releaseNotesApi) {
		lastChecked.textContent = 'Release notes module unavailable.';
		reportHost.append(createEmptyState('Release notes renderer unavailable.'));
		return dashboard;
	}

	let lastPayload = null;
	let requestToken = 0;

	const renderCurrent = (payload) => {
		const windowLimit = Number.parseInt(windowSelect.value, 10) === 50 ? 50 : 100;
		const chips = Array.from(activeChips);
		const since = String(sinceInput.value || '').trim();
		reportHost.replaceChildren(releaseNotesApi.renderReleaseNotes(payload, {
			chips,
			since,
			limit: windowLimit,
			t: typeof i18n !== 'undefined' ? (key, opts) => i18n.t(key, opts) : null,
		}));
	};

	const loadReleaseNotes = async () => {
		const token = ++requestToken;
		const windowLimit = Number.parseInt(windowSelect.value, 10) === 50 ? 50 : 100;
		const chips = Array.from(activeChips);
		const typeChips = chips.filter((c) => c !== 'breaking');
		const breakingSelected = chips.includes('breaking');
		const since = String(sinceInput.value || '').trim();

		const query = { limit: '50' };
		if (since) query.since = since;
		if (typeChips.length > 0 && !breakingSelected) {
			query.type = typeChips.join(',');
		}

		let failure = null;
		const summaryPayload = await sendRequest({
			definition: RELEASE_NOTES_DEFINITION,
			path: RELEASE_NOTES_DEFINITION.path,
			query,
			button: refreshButton,
			output: requestOutput,
			isCurrent: () => token === requestToken,
			captureResponseData: (parsed) => {
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) failure = parsed;
			},
		});

		if (token !== requestToken) return;
		if (!summaryPayload || typeof summaryPayload !== 'object') {
			lastChecked.textContent = 'Release notes unavailable.';
			const msg = failure && typeof failure.error === 'string' && failure.error.trim()
				? failure.error.trim()
				: 'Unable to load release notes.';
			reportHost.replaceChildren(releaseNotesApi.renderUnavailable(msg));
			return;
		}

		let effectivePayload = summaryPayload;
		const summary = summaryPayload.summary;
		// GET /api/release-notes is capped at 50 entries; expand via the version
		// snapshot when a 100-entry window or breaking-change filter needs older entries.
		if (
			(windowLimit > 50 || breakingSelected)
			&& summary
			&& typeof summary.version === 'string'
			&& summary.version
			&& !summary.reason
			&& Array.isArray(summary.entries)
			&& summary.entries.length >= 50
		) {
			const snapshotPayload = await sendRequest({
				definition: RELEASE_NOTES_VERSION_DEFINITION,
				path: `/api/release-notes/${encodeURIComponent(summary.version)}`,
				button: refreshButton,
				output: requestOutput,
				isCurrent: () => token === requestToken,
			});
			if (token !== requestToken) return;
			if (snapshotPayload && typeof snapshotPayload === 'object' && snapshotPayload.snapshot) {
				effectivePayload = snapshotPayload;
			}
		}

		lastPayload = effectivePayload;
		lastChecked.textContent = `Last checked ${new Date().toLocaleTimeString()}`;
		renderCurrent(effectivePayload);
	};

	chipButtons.forEach((btn) => {
		btn.addEventListener('click', () => {
			const chip = btn.dataset.releaseChip;
			if (activeChips.has(chip)) {
				activeChips.delete(chip);
				btn.setAttribute('aria-pressed', 'false');
			} else {
				activeChips.add(chip);
				btn.setAttribute('aria-pressed', 'true');
			}
			if (lastPayload) renderCurrent(lastPayload);
			loadReleaseNotes().catch(() => {});
		});
	});

	controlsForm.addEventListener('submit', (event) => {
		event.preventDefault();
		loadReleaseNotes().catch(() => {});
	});

	windowSelect.addEventListener('change', () => {
		if (lastPayload) renderCurrent(lastPayload);
		loadReleaseNotes().catch(() => {});
	});

	clearButton.addEventListener('click', () => {
		activeChips.clear();
		chipButtons.forEach((btn) => btn.setAttribute('aria-pressed', 'false'));
		sinceInput.value = '';
		windowSelect.value = '100';
		loadReleaseNotes().catch(() => {});
	});

	refreshButton.addEventListener('click', () => { loadReleaseNotes().catch(() => {}); });

	if (getElement('api-key')?.value || (authState.enabled && authState.user)) {
		reportHost.replaceChildren(element('p', { className: 'request-state', text: 'Loading release notes…' }));
		loadReleaseNotes().catch(() => {});
	} else {
		reportHost.replaceChildren(createEmptyState('Enter an API key or sign in to load release notes.'));
	}

	detachActiveViewPoll = () => {
		requestToken += 1;
	};

	return dashboard;
};

const createOverviewDashboard = () => {
	const dashboard = element('div', { className: 'dashboard' });
	const hero = element('section', { className: 'dashboard-hero' });
	const heroCopy = element('div');
	const lastChecked = element('p', { className: 'request-state', text: typeof i18n !== 'undefined' ? i18n.t('Waiting for live status…') : 'Waiting for live status…' });
	heroCopy.append(
		element('p', { className: 'eyebrow', text: 'Live control plane' }),
		element('h2', { text: typeof i18n !== 'undefined' ? i18n.t('views.operationalOverview', { default: 'Operational overview' }) : 'Operational overview' }),
		element('p', { text: 'A quick read on service readiness, enabled capabilities and delivery health.' }),
		element('p', {
			className: 'dashboard-subtitle',
			text: 'New here? See docs/PRODUCT.md for the human-readable capability map and first-24-hours operator journey.',
		}),
		lastChecked,
	);
	const controls = element('div', { className: 'dashboard-controls' });
	const intervalLabel = element('label', { className: 'interval-select-label', text: 'Auto-refresh ' });
	const intervalSelect = element('select');
	[
		{ label: '30s (default)', value: 30000 },
		{ label: '10s', value: 10000 },
		{ label: '60s', value: 60000 },
		{ label: 'Off', value: 0 },
	].forEach(({ label, value }) => {
		const opt = element('option', { text: label });
		opt.value = String(value);
		if (value === 30000) opt.selected = true;
		intervalSelect.append(opt);
	});
	intervalLabel.append(intervalSelect);

	const refreshButton = element('button', { className: 'button-primary', text: typeof i18n !== 'undefined' ? i18n.t('actions.refreshDashboard', { default: 'Refresh dashboard' }) : 'Refresh dashboard' });
	refreshButton.type = 'button';
	controls.append(intervalLabel, refreshButton);
	hero.append(heroCopy, controls);

	const issuesContainer = element('div', { className: 'dashboard-section' });
	const metrics = element('div', { className: 'metric-grid' });
	metrics.append(element('p', { className: 'request-state', text: typeof i18n !== 'undefined' ? i18n.t('Loading live status…') : 'Loading live status…' }));
	const channelGrid = element('div', { className: 'status-grid' });
	const dependencyGrid = element('div', { className: 'status-grid' });
	const featureGrid = element('div', { className: 'chip-grid' });
	const deliveryHealthContainer = element('div');
	const activeWorkContainer = element('div');
	const recentAlertsContainer = element('div');

	const statusOutput = element('div', { className: 'response-block', text: typeof i18n !== 'undefined' ? i18n.t('No status response yet.') : 'No status response yet.' });
	let lastRawStatus = '';
	const rawCopyButton = createCopyButton(() => lastRawStatus, 'Copy details');
	rawCopyButton.hidden = true;
	const rawStatus = element('details', { className: 'raw-status' });
	rawStatus.append(
		element('summary', { text: typeof i18n !== 'undefined' ? i18n.t('Response details') : 'Response details' }),
		rawCopyButton,
		statusOutput,
	);

	const section = (title, content) => {
		const node = element('section', { className: 'dashboard-section' });
		node.append(element('h3', { text: title }), content);
		return node;
	};
	dashboard.append(
		hero,
		section('System issues & warnings', issuesContainer),
		metrics,
		section('Delivery health', deliveryHealthContainer),
		section('Active work', activeWorkContainer),
		section('Recent alerts', recentAlertsContainer),
		section('Delivery channels', channelGrid),
		section('Dependency health', dependencyGrid),
		section('Enabled capabilities', featureGrid),
		rawStatus,
	);

	let pollTimer = null;
	let pollIntervalMs = 30000;
	let dashboardVersion = 0;
	let inFlight = false;
	let lastSupplementaryAt = -Infinity;
	let supplementaryBackoffUntil = 0;
	let supplementaryData = [undefined, undefined, undefined, undefined];

	const stopPoll = () => {
		if (pollTimer) {
			clearTimeout(pollTimer);
			pollTimer = null;
		}
	};

	const schedulePoll = () => {
		stopPoll();
		if (pollIntervalMs > 0) {
			pollTimer = setTimeout(() => {
				if (!inFlight) {
					loadDashboard();
				}
			}, pollIntervalMs);
		}
	};

	intervalSelect.addEventListener('change', () => {
		pollIntervalMs = Number(intervalSelect.value) || 0;
		schedulePoll();
	});

	detachActiveViewPoll = () => {
		dashboardVersion += 1;
		stopPoll();
	};

	const fetchSilent = (definition, query) => {
		const dummyButton = element('button');
		const dummyOutput = element('pre');
		return sendRequest({
			definition,
			path: definition.path,
			query,
			button: dummyButton,
			output: dummyOutput,
			isCurrent: () => dashboardEpoch === dashboardVersion,
			captureResponseData: (_data, response) => {
				if (response.status !== 429) return;
				const retryAfterSeconds = Number(response.headers?.get('retry-after'));
				const delayMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
					? Math.ceil(retryAfterSeconds * 1000) : 15 * 60 * 1000;
				supplementaryBackoffUntil = Math.max(supplementaryBackoffUntil, Date.now() + delayMs);
			},
		}).catch(() => null);
	};

	let dashboardEpoch = 0;
	const loadDashboard = async ({ forceSupplementary = false } = {}) => {
		dashboardEpoch = ++dashboardVersion;
		stopPoll();
		inFlight = true;
		lastRawStatus = '';
		rawCopyButton.hidden = true;

		const currentEpoch = dashboardEpoch;
		const isCurrentEpoch = () => currentEpoch === dashboardVersion;
		let statusCode;
		let statusOutcome;

		const statusPromise = sendRequest({
			definition: STATUS_DEFINITION,
			path: STATUS_DEFINITION.path,
			button: refreshButton,
			output: statusOutput,
			isCurrent: isCurrentEpoch,
			captureResponseStatus: (code) => { statusCode = code; },
			captureOutcome: (outcome) => { statusOutcome = outcome; },
		});

		// These four routes share the default 100 requests per 15 minutes bucket.
		// Poll them at most once a minute, leaving headroom for other admin actions.
		const now = Date.now();
		const supplementaryDue = now >= supplementaryBackoffUntil
			&& (forceSupplementary || now - lastSupplementaryAt >= 60000);
		if (supplementaryDue) lastSupplementaryAt = now;
		const supplementaryPromise = supplementaryDue
			? Promise.all([
				fetchSilent({ method: 'GET', path: '/api/alerts/summary' }),
				fetchSilent({ method: 'GET', path: '/api/jobs' }, { limit: '20' }),
				fetchSilent({ method: 'GET', path: '/api/outcomes' }, { limit: '20' }),
				fetchSilent({ method: 'GET', path: '/api/alerts' }, { limit: '10' }),
			])
			: Promise.resolve(supplementaryData);

		const [status, latestSupplementary] = await Promise.all([
			statusPromise,
			supplementaryPromise,
		]);

		inFlight = false;
		if (!isCurrentEpoch()) return;
		if (supplementaryDue) supplementaryData = latestSupplementary;
		const [deliverySummary, jobsData, outcomesData, alertsData] = supplementaryData;

		if (status && typeof status === 'object' && status.service) {
			lastRawStatus = JSON.stringify(status);
			rawCopyButton.hidden = false;
			const dependencies = statusEntries(status.dependencies);
			const channels = statusEntries(status.deliveryChannels);

			renderStatusDashboard({ metrics, channelGrid, dependencyGrid, featureGrid, lastChecked }, status);
			renderSystemIssuesWarning(issuesContainer, { dependencies, deliverySummary, jobsData, outcomesData, status });
			renderDeliveryHealthDashboard(deliveryHealthContainer, deliverySummary);
			renderActiveWorkDashboard(activeWorkContainer, { jobsData, outcomesData, status });
			renderRecentAlertsDashboard(recentAlertsContainer, alertsData);

		} else {
			renderStatusUnavailable({ metrics, channelGrid, dependencyGrid, featureGrid, lastChecked });
			issuesContainer.replaceChildren(createEmptyState('Dashboard data unavailable while status is unavailable.'));
			deliveryHealthContainer.replaceChildren();
			activeWorkContainer.replaceChildren();
			recentAlertsContainer.replaceChildren();
		}
		if ((status && typeof status === 'object' && status.service)
			|| statusCode >= 500
			|| [REQUEST_OUTCOMES.TIMED_OUT, REQUEST_OUTCOMES.NETWORK_ERROR].includes(statusOutcome)) {
			schedulePoll();
		}
	};
	refreshButton.addEventListener('click', () => { loadDashboard({ forceSupplementary: true }); });
	if (getElement('api-key')?.value || (authState.enabled && authState.user)) {
		loadDashboard();
	} else {
		metrics.replaceChildren(element('p', { className: 'request-state', text: 'Enter an API key to load live status.' }));
	}
	return dashboard;
};

// A request can end without an HTTP response at all. Each such end is a distinct
// operator-facing result, so it is labelled explicitly; an HTTP status is only ever
// assigned after captureResponseStatus receives a real response.
const REQUEST_OUTCOMES = {
	AUTHORIZATION_DENIED: 'authorization_denied',
	SIGN_IN_EXPIRED: 'sign_in_expired',
	INVALID_REQUEST: 'invalid_request',
	CANCELLED: 'cancelled',
	SUPERSEDED: 'superseded',
	TIMED_OUT: 'timed_out',
	NETWORK_ERROR: 'network_error',
};

const REQUEST_OUTCOME_LABELS = {
	[REQUEST_OUTCOMES.AUTHORIZATION_DENIED]: 'Not authorized',
	[REQUEST_OUTCOMES.SIGN_IN_EXPIRED]: 'Sign-in expired',
	[REQUEST_OUTCOMES.INVALID_REQUEST]: 'Invalid request',
	[REQUEST_OUTCOMES.CANCELLED]: 'Cancelled',
	[REQUEST_OUTCOMES.SUPERSEDED]: 'Superseded',
	[REQUEST_OUTCOMES.TIMED_OUT]: 'Timed out',
	[REQUEST_OUTCOMES.NETWORK_ERROR]: 'Network error',
};

const DEFAULT_NO_RESPONSE_LABEL = 'No response';

const describeRequestOutcome = (outcome) => REQUEST_OUTCOME_LABELS[outcome] || DEFAULT_NO_RESPONSE_LABEL;

// fetchWithTimeout aborts via AbortController, so an exceeded client budget rejects with
// an AbortError — the request may or may not have reached the server, unlike a transport failure.
const classifyRequestFailure = (error) => (error && error.name === 'AbortError'
	? REQUEST_OUTCOMES.TIMED_OUT
	: REQUEST_OUTCOMES.NETWORK_ERROR);

const sendRequest = async ({
	definition, path, query, body, headers, button, output, formatResponse, parseSuccessResponse, isCurrent, captureResponseStatus, captureResponseData, captureOutcome,
}) => {
	const requestIsCurrent = typeof isCurrent === 'function' ? isCurrent : () => true;
	const recordOutcome = (outcome) => {
		if (typeof captureOutcome === 'function') captureOutcome(outcome);
	};
	const apiKey = getElement('api-key')?.value || '';
	const requiredRole = definition.requiredRole || (definition.method === 'GET' ? 'admin.viewer' : 'admin.operator');
	if (authState.enabled && (!authState.user || !window.CabrosAdminRequest.canAccess({ requiredRole }, authState.role))) {
		recordOutcome(REQUEST_OUTCOMES.AUTHORIZATION_DENIED);
		showError(output, authState.user ? 'Your admin role cannot perform this operation.' : 'Sign in is required.');
		return;
	}
	let authToken;
	if (authState.enabled) {
		try {
			authToken = await authState.user.getIdToken();
		} catch (error) {
			recordOutcome(REQUEST_OUTCOMES.SIGN_IN_EXPIRED);
			showError(output, 'Unable to refresh the admin sign-in. Please sign in again.');
			return;
		}
	}
	const baseSummary = window.CabrosAdminRequest.redactSecret(`${definition.method} ${path}`, apiKey);
	const idempotencyKey = headers && (headers['idempotency-key'] || headers['x-idempotency-key']);
	const summary = idempotencyKey ? `${baseSummary} · Idempotency: ${idempotencyKey}` : baseSummary;
	let request;
	try {
		request = window.CabrosAdminRequest.createRequest({
			path,
			method: definition.method,
			query,
			body,
			headers,
			apiKey,
			authToken,
			baseUrl: getApiBaseUrl(),
		});
	} catch (error) {
		recordOutcome(REQUEST_OUTCOMES.INVALID_REQUEST);
		showError(output, error.message);
		return;
	}

	if (!window.CabrosAdminRequest.confirmRequest(definition, (message) => window.confirm(message))) {
		recordOutcome(REQUEST_OUTCOMES.CANCELLED);
		return;
	}

	if (!requestIsCurrent()) {
		recordOutcome(REQUEST_OUTCOMES.SUPERSEDED);
		return;
	}
	button.disabled = true;
	output.className = 'response-block';
	output.replaceChildren(
		element('span', { className: 'response-summary', text: summary }),
		createLoadingState('Request in progress…'),
	);
	const started = performance.now();
	try {
		const result = await fetchWithTimeout(request.url, request.options, getApiRequestTimeout(definition, request.options), async (response) => {
			if (typeof captureResponseStatus === 'function') captureResponseStatus(response.status);
			const elapsed = Math.round(performance.now() - started);
			let data;
			let formatted;
			if (response.ok && typeof parseSuccessResponse === 'function') {
				({ data, formatted } = await parseSuccessResponse(response));
			} else {
				const text = await response.text();
				formatted = text || '(empty response)';
				try {
					data = JSON.parse(text);
					formatted = JSON.stringify(data, null, 2);
				} catch (_) {
					// Non-JSON responses stay readable as text.
				}
			}
			if (typeof captureResponseData === 'function') captureResponseData(data, response);
			return { response, data, formatted, elapsed };
		});
		const { response, data, formatted, elapsed } = result;
		if (!requestIsCurrent()) return response.ok ? data : undefined;
		output.className = `response-block${response.ok ? '' : ' response-error'}`;
		const responseText = response.ok && formatResponse
			? formatResponse({ summary, status: response.status, elapsed, data })
			: `${summary}\nHTTP ${response.status} · ${elapsed} ms`;
		output.textContent = window.CabrosAdminRequest.redactSecret(responseText, apiKey);
		if (!(response.ok && formatResponse)) {
			if (data !== undefined) output.append(createResult(data));
			else output.append(element('p', { text: window.CabrosAdminRequest.redactSecret(formatted, apiKey) }));
		}
		return response.ok ? data : undefined;
	} catch (error) {
		const elapsed = Math.round(performance.now() - started);
		recordOutcome(classifyRequestFailure(error));
		if (!requestIsCurrent()) return;
		showError(output, `${summary}\nNetwork error · ${elapsed} ms\n\n${window.CabrosAdminRequest.redactSecret(error.message, apiKey)}`);
	} finally {
		if (requestIsCurrent()) button.disabled = false;
	}
};

const createAlertPreviewForm = () => {
	const definition = { method: 'POST', path: '/api/admin/test-alert', requiredRole: 'admin.operator' };
	const form = element('form', { className: 'operation-card alert-preview-form' });
	form.append(element('h3', { text: 'Alert preview' }));
	const message = addField(form, 'Message text', 'text', { tag: 'textarea', required: true, maxLength: 20000 });
	const channels = element('fieldset');
	channels.append(element('legend', { text: 'Channels' }));
	const checks = ['telegram', 'whatsapp', 'discord'].map((channel) => {
		const label = element('label', { text: channel });
		const input = element('input');
		input.type = 'checkbox';
		input.name = channel;
		input.checked = channel === 'telegram';
		label.prepend(input);
		channels.append(label);
		return input;
	});
	form.append(channels);
	const telegramChatId = addField(form, 'Telegram test chat ID', 'telegramChatId', { type: 'text' });
	const whatsappChatId = addField(form, 'WhatsApp test chat ID', 'whatsappChatId', { type: 'text' });
	const discordWebhookUrl = addField(form, 'Discord test webhook URL', 'discordWebhookUrl', { type: 'password', autocomplete: 'off' });
	const previewButton = element('button', { text: 'Render preview' });
	previewButton.type = 'submit';
	const sendButton = element('button', { text: 'Send test' });
	sendButton.type = 'button';
	const output = element('p', { className: 'response-block', text: 'Compose a message to preview it.' });
	output.setAttribute('aria-live', 'polite');
	const panels = element('div', { className: 'alert-preview-panels' });
	const panelText = new Map();
	['telegram', 'whatsapp', 'discord'].forEach((channel) => {
		const panel = element('section', { className: 'alert-preview-panel' });
		panel.append(element('h4', { text: channel }));
		const body = element('pre', { text: 'No preview yet.' });
		panel.append(body);
		panels.append(panel);
		panelText.set(channel, body);
	});
	const warnings = element('p', { className: 'request-state' });
	form.append(previewButton, sendButton, output, warnings, panels);

	const historyKey = authState.enabled && authState.user?.uid
		? `cabros-alert-previews:${authState.user.uid}` : null;
	const history = element('div', { className: 'alert-preview-history' });
	form.append(history);
	const readHistory = () => {
		try {
			if (!historyKey || !window.localStorage) return [];
			const saved = JSON.parse(window.localStorage.getItem(historyKey) || '[]');
			return Array.isArray(saved) ? saved.filter((entry) => typeof entry === 'string').slice(0, 5) : [];
		} catch { return []; }
	};
	const renderHistory = () => {
		history.replaceChildren(element('h4', { text: 'Recent previews' }));
		readHistory().forEach((entry) => {
			const button = element('button', { text: entry.slice(0, 80) });
			button.type = 'button';
			button.addEventListener('click', () => { message.value = entry; });
			history.append(button);
		});
	};
	const saveHistory = () => {
		try {
			if (!historyKey || !window.localStorage) return;
			window.localStorage.setItem(historyKey, JSON.stringify([message.value, ...readHistory().filter((entry) => entry !== message.value)].slice(0, 5)));
			renderHistory();
		} catch { /* Browser storage may be disabled. */ }
	};
	renderHistory();

	const buildBody = (dryRun) => {
		const selected = checks.filter((input) => input.checked).map((input) => input.name);
		if (!selected.length) throw new Error('Select at least one channel.');
		if (!dryRun) {
			if (selected.includes('telegram') && !telegramChatId.value.trim()) throw new Error('Telegram test chat ID is required.');
			if (selected.includes('whatsapp') && !whatsappChatId.value.trim()) throw new Error('WhatsApp test chat ID is required.');
			if (selected.includes('discord') && !discordWebhookUrl.value.trim()) throw new Error('Discord test webhook URL is required.');
		}
		const body = { text: message.value.trim(), channels: selected, dryRun, testMode: true };
		if (telegramChatId.value.trim()) body.telegramChatId = telegramChatId.value.trim();
		if (whatsappChatId.value.trim()) body.whatsappChatId = whatsappChatId.value.trim();
		if (!dryRun && discordWebhookUrl.value.trim()) body.discordWebhookUrl = discordWebhookUrl.value.trim();
		return body;
	};
	const submit = async (dryRun) => {
		if (!message.value.trim()) {
			showError(output, 'Enter message text.');
			return;
		}
		let body;
		try {
			body = buildBody(dryRun);
		} catch (error) {
			showError(output, error.message);
			return;
		}
		if (!dryRun && !window.confirm('Send this [TEST] alert to the specified test destinations?')) return;
		const data = await sendRequest({
			definition, path: definition.path, body,
			button: dryRun ? previewButton : sendButton, output,
			formatResponse: ({ data: result }) => dryRun
				? 'Preview rendered; no alert sent.'
				: (result?.ok
					? 'Test alert dispatched.'
					: `Test alert delivery failed.\n${JSON.stringify(result?.results || [], null, 2)}`),
			captureResponseData: (result) => {
				if (!result?.ok || !dryRun) return;
				panelText.forEach((node, channel) => {
					node.textContent = channel === 'discord' && result.formatted?.discord?.payloads
						? JSON.stringify(result.formatted.discord.payloads, null, 2)
						: (result.formatted?.[channel]?.text || 'Not selected.');
				});
				warnings.textContent = (result.markdownWarnings || []).map((line) => `Telegram line ${line}: check MarkdownV2 markup`).join(' · ');
			},
		});
		if (data?.ok && dryRun) saveHistory();
	};
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		return submit(true);
	});
	sendButton.addEventListener('click', () => submit(false));
	return form;
};

const createAlertListForm = () => {
	const definition = { method: 'GET', path: '/api/alerts', label: 'Load alerts' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 100, value: 50 });
	const before = addField(form, 'Before cursor', 'before', { placeholder: 'nextBefore from the previous page' });
	const source = addField(form, 'Source', 'source', { placeholder: 'Any source, including custom values' });
	source.setAttribute('list', 'alert-source-options');
	const sourceOptions = element('datalist', { attributes: { id: 'alert-source-options' } });
	[
		['', typeof i18n !== 'undefined' ? i18n.t('filters.allSources', { default: 'All sources' }) : 'All sources'],
		['webhook-alert', 'Webhook alert'],
		['webhook-message', 'Webhook message'],
		['webhook', 'Webhook (legacy)'],
		['news-monitor', 'News monitor'],
		['market-scanner', 'Market scanner'],
		['expanded-analysis', 'Expanded analysis'],
		['test-alert', 'Test alert'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		sourceOptions.append(option);
	});
	form.append(sourceOptions);
	const enriched = addField(form, 'Enriched', 'enriched', { tag: 'select' });
	[
		['', typeof i18n !== 'undefined' ? i18n.t('filters.allAlerts', { default: 'All alerts' }) : 'All alerts'],
		['true', typeof i18n !== 'undefined' ? i18n.t('filters.enrichedOnly', { default: 'Enriched only' }) : 'Enriched only'],
		['false', typeof i18n !== 'undefined' ? i18n.t('filters.notEnriched', { default: 'Not enriched' }) : 'Not enriched'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		enriched.append(option);
	});
	const activeFilters = element('p', { className: 'active-filters', text: typeof i18n !== 'undefined' ? i18n.t('filters.activeFiltersNone', { default: 'Active filters: none' }) : 'Active filters: none' });
	const clearFilters = element('button', { text: typeof i18n !== 'undefined' ? i18n.t('actions.clearFilters', { default: 'Clear filters' }) : 'Clear filters' });
	clearFilters.type = 'button';
	clearFilters.disabled = true;
	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const prev = element('button', { text: typeof i18n !== 'undefined' ? i18n.t('actions.prevPage', { default: 'Previous page' }) : 'Previous page' });
	prev.type = 'button';
	prev.disabled = true;
	const next = element('button', { text: typeof i18n !== 'undefined' ? i18n.t('actions.nextPage', { default: 'Next page' }) : 'Next page' });
	next.type = 'button';
	next.disabled = true;
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const alertList = element('div', { className: 'form-fields alert-list' });
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Response details' }),
		rawCopyButton,
		rawOutput,
	);

	const batchToolbar = element('div', { className: 'batch-toolbar' });
	const selectAllLabel = element('label', { className: 'alert-select-all-label' });
	const selectAllCheckbox = element('input', { className: 'alert-select-all' });
	selectAllCheckbox.type = 'checkbox';
	selectAllCheckbox.checked = false;
	selectAllCheckbox.setAttribute('aria-label', 'Select all alerts on page');
	selectAllLabel.append(selectAllCheckbox, element('span', { text: 'Select all' }));

	const selectionCount = element('span', { className: 'batch-selection-count', text: '0 selected' });

	const batchReplayButton = element('button', { className: 'button-secondary batch-replay-btn', text: 'Replay selected' });
	batchReplayButton.type = 'button';
	batchReplayButton.disabled = true;

	const batchExportButton = element('button', { className: 'button-secondary batch-export-btn', text: 'Export selected' });
	batchExportButton.type = 'button';
	batchExportButton.disabled = true;

	const batchDeleteButton = element('button', { className: 'button-secondary destructive-action batch-delete-btn', text: 'Delete selected' });
	batchDeleteButton.type = 'button';
	batchDeleteButton.disabled = true;

	const batchOutput = element('div', { className: 'response-block batch-output' });
	batchOutput.hidden = true;

	batchToolbar.append(selectAllLabel, selectionCount, batchReplayButton, batchExportButton, batchDeleteButton, batchOutput);

	form.append(activeFilters, button, clearFilters, prev, next, output, batchToolbar, alertList, rawToggle);

	let currentAlerts = [];
	const selectedAlertIds = new Set();
	const cardCheckboxes = [];

	const updateBatchToolbar = () => {
		const count = selectedAlertIds.size;
		selectionCount.textContent = `${count} selected`;
		const hasSelection = count > 0;
		const isOperator = canPerformMutation();
		const exceedsReplayLimit = count > 50;

		batchReplayButton.disabled = !hasSelection || !isOperator || exceedsReplayLimit;
		if (!isOperator) {
			batchReplayButton.title = 'Requires admin.operator role';
		} else if (exceedsReplayLimit) {
			batchReplayButton.title = `Batch replay is limited to 50 alerts at a time (${count} selected)`;
		} else {
			batchReplayButton.removeAttribute('title');
		}

		batchExportButton.disabled = !hasSelection;

		batchDeleteButton.disabled = !hasSelection || !isOperator;
		if (!isOperator) batchDeleteButton.title = 'Requires admin.operator role';
		else batchDeleteButton.removeAttribute('title');

		const selectable = currentAlerts.filter((a) => a && a.id);
		selectAllCheckbox.checked = selectable.length > 0 && selectedAlertIds.size === selectable.length;
	};

	const onAlertSelect = (alertId, isChecked) => {
		if (isChecked) {
			selectedAlertIds.add(alertId);
		} else {
			selectedAlertIds.delete(alertId);
		}
		updateBatchToolbar();
	};

	selectAllCheckbox.addEventListener('change', () => {
		const shouldSelect = selectAllCheckbox.checked;
		currentAlerts.forEach((alert) => {
			if (alert && alert.id) {
				if (shouldSelect) {
					selectedAlertIds.add(alert.id);
				} else {
					selectedAlertIds.delete(alert.id);
				}
			}
		});
		cardCheckboxes.forEach((cb) => {
			cb.checked = shouldSelect;
		});
		updateBatchToolbar();
	});

	batchReplayButton.addEventListener('click', async () => {
		const ids = Array.from(selectedAlertIds);
		if (!ids.length) return;
		if (!canPerformMutation()) return;
		if (ids.length > 50) {
			batchOutput.hidden = false;
			batchOutput.textContent = `Batch replay limit exceeded: up to 50 alerts can be replayed at once (${ids.length} selected). Please narrow your selection.`;
			return;
		}

		batchOutput.hidden = false;
		await sendRequest({
			definition: {
				method: 'POST',
				path: '/api/alerts/batch/replay',
				label: 'Batch replay alerts',
				confirm: 'Replay selected alerts?',
			},
			path: '/api/alerts/batch/replay',
			button: batchReplayButton,
			output: batchOutput,
			options: { batchSize: ids.length },
			body: withReplayIdempotencyKey({ method: 'POST', path: '/api/alerts/batch/replay' }, { alertIds: ids }),
			formatResponse: ({ summary, status, elapsed, data }) => {
				const count = data && Array.isArray(data.results) ? data.results.length : 0;
				const successful = data && Array.isArray(data.results) ? data.results.filter((r) => r.success).length : 0;
				return `${summary}\nHTTP ${status} · ${elapsed} ms\n\nBatch replay complete: ${successful}/${count} succeeded.`;
			},
		});
		updateBatchToolbar();
	});

	batchExportButton.addEventListener('click', async () => {
		const ids = Array.from(selectedAlertIds);
		if (!ids.length) return;

		batchOutput.hidden = false;
		await sendRequest({
			definition: {
				method: 'POST',
				path: '/api/alerts/batch/export',
				label: 'Batch export alerts',
				requiredRole: 'admin.viewer',
			},
			path: '/api/alerts/batch/export',
			button: batchExportButton,
			output: batchOutput,
			body: { alertIds: ids, format: 'jsonl' },
			parseSuccessResponse: parseAlertExportResponse('jsonl'),
			formatResponse: ({ summary, status, elapsed, data }) => (
				`${summary}\nHTTP ${status} · ${elapsed} ms\n\nDownloaded ${data.filename} (${data.contentType || 'unknown content type'}).`
			),
		});
		updateBatchToolbar();
	});

	batchDeleteButton.addEventListener('click', async () => {
		const ids = Array.from(selectedAlertIds);
		if (!ids.length) return;
		if (!canPerformMutation()) return;

		batchOutput.hidden = false;
		const res = await sendRequest({
			definition: {
				method: 'POST',
				path: '/api/alerts/batch/delete',
				label: 'Batch delete alerts',
				confirm: 'Delete selected alerts? This action cannot be undone.',
			},
			path: '/api/alerts/batch/delete',
			button: batchDeleteButton,
			output: batchOutput,
			body: { alertIds: ids },
			formatResponse: ({ summary, status, elapsed, data }) => (
				`${summary}\nHTTP ${status} · ${elapsed} ms\n\nBatch delete complete: ${data && data.deleted ? data.deleted : 0} alerts deleted.`
			),
		});
		if (res && res.success) {
			selectedAlertIds.clear();
			updateBatchToolbar();
			requestPage(before.value);
		} else {
			updateBatchToolbar();
		}
	});

	let nextBefore;
	let backCursors = [];
	let pageGeneration = 0;
	const requestPage = async (cursor) => {
		const generation = ++pageGeneration;
		prev.disabled = true;
		next.disabled = true;
		before.value = cursor || '';
		const query = Object.fromEntries(Object.entries({
			limit: limit.value,
			before: before.value,
			source: source.value,
			enriched: enriched.value,
		}).filter(([, value]) => value !== ''));
		const data = await sendRequest({
			definition,
			path: definition.path,
			query,
			button,
			output,
			isCurrent: () => generation === pageGeneration,
			formatResponse: ({ summary, status, elapsed, data: payload }) => `${summary}\nHTTP ${status} · ${elapsed} ms · `
				+ `${payload && Array.isArray(payload.alerts) ? `${payload.alerts.length} alerts on this page` : 'no alert list returned'}`,
		});
		if (generation !== pageGeneration) return false;
		if (data && Array.isArray(data.alerts)) {
			currentAlerts = data.alerts;
			selectedAlertIds.clear();
			cardCheckboxes.length = 0;
			selectAllCheckbox.checked = false;
			updateBatchToolbar();
			lastRawJson = JSON.stringify(data, null, 2);
			showResult(rawOutput, lastRawJson);
			rawCopyButton.hidden = false;
			alertList.replaceChildren();
			if (!data.alerts.length) {
				alertList.append(createEmptyState('No stored alerts match these filters.'));
			} else {
				data.alerts.forEach((alert) => alertList.append(createAlertCard(alert, {
					onSelect: onAlertSelect,
					isSelected: selectedAlertIds.has(alert.id),
					registerCheckbox: (cb) => cardCheckboxes.push(cb),
				})));
			}
		} else {
			currentAlerts = [];
			selectedAlertIds.clear();
			cardCheckboxes.length = 0;
			selectAllCheckbox.checked = false;
			updateBatchToolbar();
			lastRawJson = '';
			showResult(rawOutput, '');
			rawCopyButton.hidden = true;
			alertList.replaceChildren();
		}
		const pagination = (data && data.pagination) || {};
		nextBefore = pagination.hasMore === true && pagination.nextBefore
			? pagination.nextBefore
			: undefined;
		next.disabled = !nextBefore;
		prev.disabled = !backCursors.length;
		return Boolean(data && Array.isArray(data.alerts));
	};
	const syncPagingButtons = () => {
		next.disabled = !nextBefore;
		prev.disabled = !backCursors.length;
	};
	const resetPagination = ({ clearCursor }) => {
		pageGeneration += 1;
		nextBefore = undefined;
		backCursors = [];
		currentAlerts = [];
		selectedAlertIds.clear();
		cardCheckboxes.length = 0;
		selectAllCheckbox.checked = false;
		updateBatchToolbar();
		next.disabled = true;
		prev.disabled = true;
		button.disabled = false;
		alertList.replaceChildren();
		lastRawJson = '';
		showResult(rawOutput, '');
		rawCopyButton.hidden = true;
		output.textContent = 'Filters changed — load alerts to refresh.';
		if (clearCursor) before.value = '';
		updateActiveFilters();
	};
	const updateActiveFilters = () => {
		const active = [];
		if (source.value) active.push(`source=${source.value}`);
		if (enriched.value) active.push(`enriched=${enriched.value}`);
		if (active.length === 0) {
			activeFilters.textContent = typeof i18n !== 'undefined'
				? i18n.t('filters.activeFiltersNone', { default: 'Active filters: none' })
				: 'Active filters: none';
			clearFilters.disabled = true;
		} else {
			const label = typeof i18n !== 'undefined'
				? i18n.t('filters.activeFilters', { filters: active.join(', '), default: `Active filters: ${active.join(', ')}` })
				: `Active filters: ${active.join(', ')}`;
			activeFilters.textContent = label;
			clearFilters.disabled = false;
		}
	};
	registerFilterScope('alerts.list', { limit, before, source, enriched }, updateActiveFilters);
	clearFilters.addEventListener('click', () => {
		source.value = '';
		enriched.value = '';
		resetPagination({ clearCursor: true });
		syncConsoleUrlFromFilters();
	});
	[limit, source, enriched].forEach((field) => {
		field.addEventListener('input', () => resetPagination({ clearCursor: true }));
		field.addEventListener('change', () => resetPagination({ clearCursor: true }));
	});
	before.addEventListener('input', () => resetPagination({ clearCursor: false }));
	before.addEventListener('change', () => resetPagination({ clearCursor: false }));
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		backCursors = [];
		return requestPage(before.value);
	});
	next.addEventListener('click', () => {
		if (!nextBefore) return;
		const entry = before.value || '';
		Promise.resolve(requestPage(nextBefore)).then((succeeded) => {
			if (!succeeded) return;
			backCursors.push(entry);
			syncPagingButtons();
		});
	});
	prev.addEventListener('click', () => {
		if (!backCursors.length) return;
		const target = backCursors[backCursors.length - 1];
		Promise.resolve(requestPage(target)).then((succeeded) => {
			if (!succeeded) return;
			backCursors.pop();
			syncPagingButtons();
		});
	});
	return form;
};

const toDateTimeLocal = (date) => {
	const offset = date.getTimezoneOffset();
	return new Date(date.getTime() - offset * 60 * 1000).toISOString().slice(0, 16);
};

const reportWindowDefaults = () => {
	const to = new Date();
	return {
		from: toDateTimeLocal(new Date(to.getTime() - 24 * 60 * 60 * 1000)),
		to: toDateTimeLocal(to),
	};
};

let activeFilterScopes = [];

const resetFilterScopes = () => {
	activeFilterScopes = [];
};

const registerFilterScope = (scope, fields, onRestore) => {
	if (FILTER_SCOPE_VIEWS[scope]) {
		activeFilterScopes.push({ scope, fields: { ...fields }, onRestore });
	}
	return fields;
};

const readFilterValue = (input) => {
	if (!input) return '';
	if (input.type === 'checkbox') return input.checked ? 'true' : '';
	return typeof input.value === 'string' ? input.value : '';
};

const collectFilterParams = (view) => {
	const collected = {};
	activeFilterScopes.forEach(({ scope, fields }) => {
		if (view && FILTER_SCOPE_VIEWS[scope] !== view) return;
		Object.entries(fields).forEach(([name, input]) => {
			const value = readFilterValue(input);
			if (value !== '') collected[`${scope}.${name}`] = value;
		});
	});
	return collected;
};

const applyFilterParams = (params) => {
	if (!params) return;
	activeFilterScopes.forEach(({ scope, fields, onRestore }) => {
		Object.entries(fields).forEach(([name, input]) => {
			let key = `${scope}.${name}`;
			if (scope === 'alerts.summary' && params.has(`alerts.export.${name}`)) {
				key = `alerts.export.${name}`;
			}
			if (!input || !params.has(key)) return;
			const value = params.get(key);
			if (input.type === 'checkbox') input.checked = value === 'true';
			else input.value = value;
		});
		if (typeof onRestore === 'function') onRestore();
	});
};

const syncConsoleUrlFromFilters = () => {
	writeConsoleUrl(buildConsoleUrl(currentConsoleView, collectFilterParams(currentConsoleView)), { replace: true });
};

const bindFilterScopeListeners = () => {
	activeFilterScopes.forEach(({ fields }) => {
		Object.values(fields).forEach((input) => {
			if (!input || typeof input.addEventListener !== 'function' || input.consoleFilterBound) return;
			input.consoleFilterBound = true;
			input.addEventListener('input', syncConsoleUrlFromFilters);
			input.addEventListener('change', syncConsoleUrlFromFilters);
		});
	});
};

const addAlertReportFilters = (form, { requiredWindow = false, scope } = {}) => {
	const defaults = reportWindowDefaults();
	const from = addField(form, 'From', 'from', {
		type: 'datetime-local', value: defaults.from, required: requiredWindow,
	});
	const to = addField(form, 'To', 'to', {
		type: 'datetime-local', value: defaults.to, required: requiredWindow,
	});
	const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 1000, value: 500 });
	const source = addField(form, 'Source', 'source', { placeholder: 'webhook' });
	const enriched = addField(form, 'Enriched', 'enriched', { tag: 'select' });
	[
		['', typeof i18n !== 'undefined' ? i18n.t('filters.allAlerts', { default: 'All alerts' }) : 'All alerts'],
		['true', typeof i18n !== 'undefined' ? i18n.t('filters.enrichedOnly', { default: 'Enriched only' }) : 'Enriched only'],
		['false', typeof i18n !== 'undefined' ? i18n.t('filters.notEnriched', { default: 'Not enriched' }) : 'Not enriched'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		enriched.append(option);
	});
	return registerFilterScope(scope, { from, to, limit, source, enriched });
};

const toIsoTimestamp = (value, label) => {
	if (!value) return undefined;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) throw new Error(`${label} must be a valid date and time.`);
	return date.toISOString();
};

const getAlertReportQuery = (fields, { format, includeText } = {}) => Object.fromEntries(
	Object.entries({
		from: toIsoTimestamp(fields.from.value, 'From'),
		to: toIsoTimestamp(fields.to.value, 'To'),
		limit: fields.limit.value,
		source: fields.source.value,
		enriched: fields.enriched.value,
		format,
		includeText,
	}).filter(([, value]) => value !== undefined && value !== ''),
);

// Verdict tones for the sentiment calibration panel. A window too small to
// judge is deliberately NOT green: `insufficient_sample` is the absence of
// evidence, and rendering it as a pass would read as reassurance.
const SENTIMENT_CALIBRATION_TONES = {
	spread_collapse: 'status-danger',
	top_band_concentration: 'status-danger',
	insufficient_sample: 'status-disabled',
	no_samples: 'status-disabled',
};

const SENTIMENT_CALIBRATION_LABELS = {
	spread_collapse: 'Spread collapsed',
	top_band_concentration: 'Top-band concentration',
	insufficient_sample: 'Not enough samples',
	no_samples: 'No samples',
};

const formatScore = (value) => {
	const numeric = asFiniteNumber(value);
	return numeric === null ? '—' : numeric.toFixed(2);
};

const renderSentimentCalibration = (enrichment) => {
	const calibration = asObject(enrichment && enrichment.sentimentCalibration);
	if (!calibration || !('sampleCount' in calibration)) return null;

	const reason = typeof calibration.reason === 'string' && calibration.reason ? calibration.reason : null;
	const saturated = calibration.saturated === true;
	const evaluated = calibration.evaluated === true;
	const verdict = saturated ? 'Saturated' : (evaluated ? 'Healthy' : 'Not evaluated');
	const tone = saturated
		? 'status-danger'
		: (reason ? (SENTIMENT_CALIBRATION_TONES[reason] || 'status-disabled') : 'status-ready');

	const spread = asFiniteNumber(calibration.spread);
	const topBandShare = asFiniteNumber(calibration.topBandShare);
	const section = element('section', { className: 'dashboard-section sentiment-calibration' });

	const header = element('div', { className: 'section-header' });
	header.append(
		element('h3', { text: 'Sentiment calibration' }),
		element('span', {
			className: `status-badge ${tone}`,
			text: verdict,
			attributes: { role: 'status' },
		}),
	);
	section.append(header);

	const grid = element('div', { className: 'metric-grid' });
	const topBandPct = topBandShare === null ? '—' : `${Math.round(topBandShare * 100)}%`;
	grid.append(
		createMetricCard(
			'Scores in window',
			formatJobValue(calibration.sampleCount),
			`${formatJobValue(calibration.distinctValueCount)} distinct · ${formatJobValue(calibration.bucketCount)} buckets`,
		),
		createMetricCard(
			'Spread (p90 − p10)',
			spread === null ? '—' : spread.toFixed(2),
			`p10 ${formatScore(calibration.p10)} · p90 ${formatScore(calibration.p90)}`,
		),
		createMetricCard('Range', `${formatScore(calibration.min)} → ${formatScore(calibration.max)}`, `p50 ${formatScore(calibration.p50)}`),
		createMetricCard('At or above 0.75', topBandPct, `${formatJobValue(calibration.topBandCount)} of ${formatJobValue(calibration.sampleCount)} scores`),
		createMetricCard(
			'Zero-source capped',
			formatJobValue(calibration.rawScoreCapCount),
			calibration.rawScoreCapCount
				? 'Cap is live in this deployment'
				: 'No capped alerts in this window',
		),
	);
	section.append(grid);

	const details = element('p', { className: 'metric-meta' });
	details.append(element('span', { text: reason ? `Rule: ${reason}` : 'Rule: none (healthy)' }));
	section.append(details);

	const buckets = Array.isArray(calibration.buckets) ? calibration.buckets : [];
	if (buckets.length) {
		section.append(createResultTable('Sentiment score buckets', [
			['Band', (bucket) => {
				const lower = asFiniteNumber(asObject(bucket).lowerBound);
				const upper = asFiniteNumber(asObject(bucket).upperBound);
				return lower === null || upper === null ? '—' : `${lower.toFixed(1)} – ${upper.toFixed(1)}`;
			}, (bucket) => asFiniteNumber(asObject(bucket).lowerBound)],
			['Count', (bucket) => formatJobValue(asObject(bucket).count), (bucket) => asFiniteNumber(asObject(bucket).count)],
		], buckets, 'data-table', { sortable: true }).scroll);
	}

	return section;
};

const renderAlertSummaryBlocks = (data) => {
	const wrap = element('div', { className: 'dashboard summary-blocks' });
	const summary = asObject(data && data.summary);
	const windowInfo = asObject(summary.window);
	const delivery = asObject(summary.delivery);
	const enrichment = asObject(summary.enrichment);
	const tokenTotals = asObject(enrichment.tokenUsage);
	const coverage = asObject(enrichment.riskMetadataCoverage);

	wrap.replaceChildren(element('div', { className: 'metric-grid' }));
	wrap.children[0].append(
		createMetricCard(
			'Total alerts',
			formatJobValue(summary.totalAlerts),
			windowInfo.from ? `${String(windowInfo.from).slice(0, 10)} → ${String(windowInfo.to).slice(0, 10)}` : 'Window unavailable',
		),
		createMetricCard(
			'Delivery',
			`${formatJobValue(delivery.totalSuccess)} ok`,
			`${formatJobValue(delivery.totalFailure)} failed`,
		),
		createMetricCard(
			'Tokens',
			formatJobValue(tokenTotals.totalTokens),
			tokenTotals.totalCost !== undefined ? `Estimated cost ${tokenTotals.totalCost}` : 'LLM usage in window',
		),
		createMetricCard(
			'Enriched alerts',
			formatJobValue(enrichment.enrichedAlerts),
			`${formatJobValue(enrichment.plainAlerts)} plain · denominator ${formatJobValue(coverage.denominator)}`,
		),
	);

	// Appended before the coverage sections so a saturated score is the first
	// thing an operator reads: it invalidates every per-alert score above it.
	const calibrationPanel = renderSentimentCalibration(enrichment);
	if (calibrationPanel) {
		wrap.append(calibrationPanel);
	}

	const channels = Object.entries(asObject(delivery.byChannel));
	if (channels.length) {
		const section = element('section', { className: 'dashboard-section' });
		section.append(element('h3', { text: 'Delivery by channel' }));
		section.append(createResultTable('Delivery by channel', [
			['Channel', ([channel]) => displayLabel(channel), ([channel]) => displayLabel(channel)],
			['Total', ([, stats]) => formatJobValue(asObject(stats).total), ([, stats]) => asFiniteNumber(asObject(stats).total)],
			['Success', ([, stats]) => formatJobValue(asObject(stats).success), ([, stats]) => asFiniteNumber(asObject(stats).success)],
			['Failure', ([, stats]) => formatJobValue(asObject(stats).failure), ([, stats]) => asFiniteNumber(asObject(stats).failure)],
		], channels, 'data-table', { sortable: true }).scroll);
		wrap.append(section);
	}

	const fields = Object.entries(asObject(coverage.fields));
	if (fields.length) {
		const section = element('section', { className: 'dashboard-section' });
		section.append(element('h3', { text: 'Risk metadata coverage' }));
		const coverageRows = fields.map(([field, info]) => [field, info, coverage.denominator]);
		if (coverage.directionEchoRate && typeof coverage.directionEchoRate === 'object') {
			const echo = asObject(coverage.directionEchoRate);
			coverageRows.push(['directionEchoRate', { populated: echo.echoed, percentage: echo.percentage }, echo.total]);
		}
		section.append(createResultTable('Risk metadata coverage', [
			['Field', ([field]) => displayLabel(field), ([field]) => displayLabel(field)],
			['Populated', ([, info, denominator]) => `${formatJobValue(asObject(info).populated)} / ${formatJobValue(denominator)}`, ([, info]) => asFiniteNumber(asObject(info).populated)],
			['Coverage', ([, info]) => `${formatJobValue(asObject(info).percentage)}%`, ([, info]) => asFiniteNumber(asObject(info).percentage)],
		], coverageRows, 'data-table', { sortable: true }).scroll);
		wrap.append(section);
	}
	return wrap;
};

const parseAlertExportResponse = (format) => async (response) => {
	const blob = await response.blob();
	const contentType = response.headers && typeof response.headers.get === 'function'
		? response.headers.get('content-type') || blob.type
		: blob.type;
	const filename = `alerts-export.${format}`;
	const url = window.URL.createObjectURL(blob);
	const link = element('a');
	link.href = url;
	link.download = filename;
	if (typeof link.click === 'function') link.click();
	window.URL.revokeObjectURL(url);
	return {
		data: { contentType, filename },
		formatted: `Downloaded ${filename} (${contentType || 'unknown content type'}).`,
	};
};

const createAlertSummaryForm = () => {
	const definition = { method: 'GET', path: '/api/alerts/summary', label: 'Load alert analytics' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const fields = addAlertReportFilters(form, { requiredWindow: true, scope: 'alerts.summary' });
	form.reportFields = fields;
	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const blocks = element('div', { className: 'summary-host' });
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Analytics details' }),
		rawCopyButton,
		rawOutput,
	);
	form.append(button, output, blocks, rawToggle);
	let summaryGeneration = 0;
	const invalidateSummary = () => {
		summaryGeneration += 1;
		button.disabled = false;
		blocks.replaceChildren();
		lastRawJson = '';
		showResult(rawOutput, '');
		rawCopyButton.hidden = true;
		output.textContent = 'Filters changed — load alert analytics to refresh.';
	};
	Object.values(fields).forEach((field) => {
		if (!field) return;
		field.addEventListener('input', invalidateSummary);
		field.addEventListener('change', invalidateSummary);
	});
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		const generation = ++summaryGeneration;
		try {
			sendRequest({
				definition,
				path: definition.path,
				query: getAlertReportQuery(fields),
				button,
				output,
				isCurrent: () => generation === summaryGeneration,
				formatResponse: ({ summary, status, elapsed, data }) => {
					if (!data || !data.summary) return `${summary}\nHTTP ${status} · ${elapsed} ms\n\nNo summary data returned.`;
					lastRawJson = JSON.stringify(data, null, 2);
					return `${summary}\nHTTP ${status} · ${elapsed} ms`;
				},
			}).then((data) => {
				if (generation !== summaryGeneration) return;
				if (!data || !data.summary) {
					blocks.replaceChildren();
					lastRawJson = '';
					showResult(rawOutput, '');
					rawCopyButton.hidden = true;
					return;
				}
				blocks.replaceChildren(renderAlertSummaryBlocks(data));
				showResult(rawOutput, lastRawJson);
				rawCopyButton.hidden = false;
			});
		} catch (error) {
			showError(output, error.message);
		}
	});
	return form;
};

const createAlertExportForm = (fields) => {
	const definition = { method: 'GET', path: '/api/alerts/export', label: 'Export alerts' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	form.append(element('p', { text: 'Export uses the shared filters above.' }));
	const format = addField(form, 'Format', 'format', { tag: 'select' });
	[['jsonl', 'JSONL'], ['csv', 'CSV']].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		format.append(option);
	});
	const includeText = addField(form, 'Include raw alert text (explicit opt-in)', 'includeText', {
		type: 'checkbox', checked: false,
	});
	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	form.append(button, output);
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		if (!fields.from.value || !fields.to.value) {
			showError(output, 'From and To are required for a bounded export.');
			return;
		}
		try {
			sendRequest({
				definition,
				path: definition.path,
				query: getAlertReportQuery(fields, { format: format.value, includeText: includeText.checked }),
				button,
				output,
				parseSuccessResponse: parseAlertExportResponse(format.value),
				formatResponse: ({ summary, status, elapsed, data }) => (
					`${summary}\nHTTP ${status} · ${elapsed} ms\n\nDownloaded ${data.filename} (${data.contentType || 'unknown content type'}).`
				),
			});
		} catch (error) {
			showError(output, error.message);
		}
	});
	return form;
};

const createOutcomeDetailPanel = (outcome) => {
	const panel = element('article', { className: 'operation-card outcome-detail' });
	const headCopy = element('div');
	headCopy.append(element('p', { className: 'eyebrow', text: 'Outcome detail' }));
	if (outcome && outcome.id) {
		const idLine = element('p', { className: 'mono-line', text: String(outcome.id) });
		idLine.append(createCopyButton(String(outcome.id), 'Copy ID'));
		headCopy.append(idLine);
	}
	const badges = element('div', { className: 'badge-row' });
	badges.append(outcome && outcome.outcomeEvaluated
		? element('span', { className: 'status-badge status-ready', text: 'Evaluated' })
		: element('span', { className: 'status-badge status-disabled', text: 'Pending' }));
	if (outcome && outcome.side) {
		badges.append(element('span', {
			className: `status-badge ${outcome.side === 'SELL' ? 'status-disabled' : 'status-ready'}`,
			text: outcome.side,
		}));
	}
	const head = element('div', { className: 'section-heading' });
	head.append(headCopy, badges);
	panel.append(head);

	if (outcome && outcome.receivedAt) {
		panel.append(createTimestamp(outcome.receivedAt));
	}

	const dl = element('dl', { className: 'risk-list' });
	const detailFields = [
		['Request ID', outcome && outcome.requestId],
		['Source', outcome && outcome.source],
		['Symbol', outcome && outcome.symbol],
		['Exchange', outcome && outcome.exchange],
		['Asset class', outcome && outcome.assetClass],
		['Timeframe', outcome && outcome.timeframe],
		['Setup type', outcome && outcome.setupType],
		['Score', outcome && typeof outcome.score === 'number' ? outcome.score : null],
		['Entry price', outcome && typeof outcome.price === 'number' ? outcome.price : null],
		['Stop loss', outcome && typeof outcome.stop === 'number' ? outcome.stop : null],
		['Target price', outcome && typeof outcome.target === 'number' ? outcome.target : null],
		['Market data provider', outcome && outcome.marketDataProvider],
		['Entry price source', outcome && outcome.entryPriceSource],
		['Eligibility state', outcome && outcome.eligibilityState],
		['Eligibility reason', outcome && outcome.eligibilityReason],
		['Processing time', outcome && typeof outcome.processingTimeMs === 'number' ? `${outcome.processingTimeMs} ms` : null],
	];
	detailFields.forEach(([label, val]) => {
		if (val !== undefined && val !== null && val !== '') {
			const dt = element('dt', { text: label });
			const dd = element('dd', { text: String(val) });
			dl.append(dt, dd);
		}
	});
	panel.append(dl);

	const sources = Array.isArray(outcome && outcome.sources) ? outcome.sources : [];
	if (sources.length) {
		const block = element('div', { className: 'detail-block' });
		block.append(element('h4', { text: 'Sources' }));
		const ul = element('ul', { className: 'detail-list' });
		sources.slice(0, 10).forEach((source) => ul.append(sourceLink(source)));
		block.append(ul);
		panel.append(block);
	}

	const tokens = asObject(outcome && outcome.tokenUsage);
	if (tokens.totalTokens !== undefined || tokens.totalCost !== undefined) {
		panel.append(element('p', {
			className: 'request-state',
			text: `Token usage: ${tokens.inputTokens ?? '?'} in · ${tokens.outputTokens ?? '?'} out · ${tokens.totalTokens ?? '?'} total`
				+ (tokens.totalCost !== undefined ? ` · Cost: $${tokens.totalCost}` : ''),
		}));
	}

	return panel;
};

const createOutcomeCard = (outcome) => {
	const card = element('article', { className: 'operation-card outcome-card' });
	const headCopy = element('div');
	const symbolExchange = `${outcome && outcome.symbol ? outcome.symbol : 'UNKNOWN'}${outcome && outcome.exchange ? ` · ${outcome.exchange}` : ''}`;
	headCopy.append(element('p', {
		className: 'eyebrow',
		text: outcome && outcome.source ? `Source: ${outcome.source}` : 'Signal outcome',
	}));
	headCopy.append(element('h4', {
		className: 'outcome-title',
		text: symbolExchange,
	}));
	if (outcome && outcome.id) {
		const idLine = element('p', { className: 'mono-line', text: String(outcome.id) });
		idLine.append(createCopyButton(String(outcome.id), 'Copy ID'));
		headCopy.append(idLine);
	}
	const badges = element('div', { className: 'badge-row' });
	if (outcome && outcome.receivedAt) badges.append(createTimestamp(outcome.receivedAt));
	if (outcome && outcome.side) {
		badges.append(element('span', {
			className: `status-badge ${outcome.side === 'SELL' ? 'status-disabled' : 'status-ready'}`,
			text: outcome.side,
		}));
	}
	badges.append(outcome && outcome.outcomeEvaluated
		? element('span', { className: 'status-badge status-ready', text: 'Evaluated' })
		: element('span', { className: 'status-badge status-disabled', text: 'Pending' }));
	if (outcome && outcome.setupType) {
		badges.append(element('span', { className: 'status-badge', text: outcome.setupType }));
	}
	if (outcome && outcome.timeframe) {
		badges.append(element('span', { className: 'status-badge', text: outcome.timeframe }));
	}
	if (outcome && typeof outcome.score === 'number') {
		badges.append(element('span', { className: 'status-badge', text: `Score: ${outcome.score}` }));
	}

	const head = element('div', { className: 'section-heading' });
	head.append(headCopy, badges);
	card.append(head);

	const levels = element('div', { className: 'levels-grid' });
	const levelItems = [
		['Entry Price', outcome && typeof outcome.price === 'number' ? outcome.price : '—'],
		['Stop Loss', outcome && typeof outcome.stop === 'number' ? outcome.stop : '—'],
		['Target Price', outcome && typeof outcome.target === 'number' ? outcome.target : '—'],
		['Price Source', outcome && outcome.entryPriceSource ? outcome.entryPriceSource : '—'],
	];
	levelItems.forEach(([label, val]) => {
		const col = element('div');
		col.append(element('p', { className: 'metric-label', text: label }));
		col.append(element('p', { className: 'levels-value', text: String(val) }));
		levels.append(col);
	});
	card.append(levels);

	if (outcome && outcome.eligibilityReason) {
		card.append(element('p', {
			className: 'request-state',
			text: `Eligibility: ${outcome.eligibilityReason}`,
		}));
	}

	const outcomesMap = asObject(outcome && outcome.outcomes);
	const windowKeys = Object.keys(outcomesMap);
	const windowsGrid = element('div', { className: 'outcome-windows-grid' });
	windowKeys.forEach((winKey) => {
		const win = outcomesMap[winKey] || outcomesMap[winKey.toLowerCase()] || null;
		const winCard = element('div', { className: 'outcome-window-card' });
		const winHead = element('div', { className: 'outcome-window-header' });
		winHead.append(element('strong', { text: winKey }));
		if (!win) {
			winHead.append(element('span', { className: 'status-badge status-disabled', text: 'No data' }));
			winCard.append(winHead);
		} else if (win.status === 'pending') {
			winHead.append(element('span', { className: 'status-badge status-disabled', text: 'Pending' }));
			winCard.append(winHead);
		} else if (win.status === 'unavailable') {
			winHead.append(element('span', { className: 'status-badge status-misconfigured', text: 'Unavailable' }));
			winCard.append(winHead);
			if (win.reason) {
				winCard.append(element('span', { className: 'timestamp', text: String(win.reason) }));
			}
		} else if (win.status === 'evaluated') {
			winHead.append(element('span', { className: 'status-badge status-ready', text: 'Evaluated' }));
			winCard.append(winHead);

			if (typeof win.return === 'number') {
				const retClass = win.return >= 0 ? 'outcome-return-pos' : 'outcome-return-neg';
				const retText = `${win.return > 0 ? '+' : ''}${win.return.toFixed(2)}%`;
				const retRow = element('div', { className: 'outcome-stat-row' });
				retRow.append(element('span', { text: 'Return' }), element('span', { className: retClass, text: retText }));
				winCard.append(retRow);
			}

			if (typeof win.rMultiple === 'number') {
				const rClass = win.rMultiple >= 0 ? 'outcome-return-pos' : 'outcome-return-neg';
				const rText = `${win.rMultiple > 0 ? '+' : ''}${win.rMultiple.toFixed(2)}R`;
				const rRow = element('div', { className: 'outcome-stat-row' });
				rRow.append(element('span', { text: 'R-Multiple' }), element('span', { className: rClass, text: rText }));
				winCard.append(rRow);
			}

			if (typeof win.maxFavorableExcursion === 'number' || typeof win.maxAdverseExcursion === 'number') {
				const mfeMaeRow = element('div', { className: 'outcome-stat-row' });
				mfeMaeRow.append(
					element('span', { text: 'MFE / MAE' }),
					element('span', { text: `+${(win.maxFavorableExcursion ?? 0).toFixed(2)}% / ${(win.maxAdverseExcursion ?? 0).toFixed(2)}%` }),
				);
				winCard.append(mfeMaeRow);
			}

			if (win.firstHit || win.targetHit || win.stopHit) {
				const hitRow = element('div', { className: 'outcome-stat-row' });
				const hitSummary = win.firstHit ? `First: ${win.firstHit}` : (win.targetHit ? 'Target hit' : (win.stopHit ? 'Stop hit' : 'None'));
				hitRow.append(element('span', { text: 'Barriers' }), element('span', { text: hitSummary }));
				winCard.append(hitRow);
			}

			if (typeof win.price === 'number') {
				const exitRow = element('div', { className: 'outcome-stat-row' });
				exitRow.append(element('span', { text: 'Exit price' }), element('span', { text: String(win.price) }));
				winCard.append(exitRow);
			}
		}
		windowsGrid.append(winCard);
	});
	card.append(windowsGrid);

	const detailsToggle = element('button', { text: 'Show detail' });
	detailsToggle.type = 'button';
	const detailHost = element('div');
	let builtDetail = false;
	detailsToggle.addEventListener('click', () => {
		const expanded = detailHost.hidden;
		if (expanded && !builtDetail) {
			detailHost.replaceChildren(createOutcomeDetailPanel(outcome));
			builtDetail = true;
		}
		detailHost.hidden = !expanded;
		detailsToggle.textContent = expanded ? 'Hide detail' : 'Show detail';
	});
	detailHost.hidden = true;
	card.append(detailsToggle, detailHost);

	return card;
};

const createOutcomesListForm = () => {
	const definition = { method: 'GET', path: '/api/outcomes', label: 'Load outcomes' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const symbol = addField(form, 'Symbol', 'symbol', { placeholder: 'BTCUSDT or BINANCE:BTCUSDT' });
	const exchange = addField(form, 'Exchange', 'exchange', { placeholder: 'BINANCE' });
	const status = addField(form, 'Status', 'status', { tag: 'select' });
	[
		['', typeof i18n !== 'undefined' ? i18n.t('filters.allStatuses', { default: 'All statuses' }) : 'All statuses'],
		['pending', typeof i18n !== 'undefined' ? i18n.t('filters.pending', { default: 'Pending' }) : 'Pending'],
		['evaluated', typeof i18n !== 'undefined' ? i18n.t('filters.evaluated', { default: 'Evaluated' }) : 'Evaluated'],
		['unavailable', typeof i18n !== 'undefined' ? i18n.t('filters.unavailable', { default: 'Unavailable' }) : 'Unavailable'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		status.append(option);
	});
	const windowField = addField(form, 'Window', 'window', { tag: 'select' });
	[
		['', typeof i18n !== 'undefined' ? i18n.t('filters.allWindows', { default: 'All windows' }) : 'All windows'],
		['1h', '1h'],
		['4h', '4h'],
		['1D', '1D'],
		['1W', '1W'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		windowField.append(option);
	});
	const from = addField(form, 'From', 'from', { placeholder: 'ISO-8601 timestamp' });
	const to = addField(form, 'To', 'to', { placeholder: 'ISO-8601 timestamp' });
	const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 100, value: 50 });
	const before = addField(form, 'Before cursor', 'before', { placeholder: 'nextBefore from the previous page' });
	registerFilterScope('outcomes.list', { symbol, exchange, status, window: windowField, from, to, limit, before });

	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const prev = element('button', { text: typeof i18n !== 'undefined' ? i18n.t('actions.prevPage', { default: 'Previous page' }) : 'Previous page' });
	prev.type = 'button';
	prev.disabled = true;
	const next = element('button', { text: typeof i18n !== 'undefined' ? i18n.t('actions.nextPage', { default: 'Next page' }) : 'Next page' });
	next.type = 'button';
	next.disabled = true;
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const outcomeList = element('div', { className: 'form-fields outcome-list' });
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Response details' }),
		rawCopyButton,
		rawOutput,
	);
	form.append(button, prev, next, output, outcomeList, rawToggle);

	let nextBefore;
	let backCursors = [];
	let pageGeneration = 0;
	const requestPage = async (cursor) => {
		const generation = ++pageGeneration;
		prev.disabled = true;
		next.disabled = true;
		before.value = cursor || '';
		const query = Object.fromEntries(Object.entries({
			limit: limit.value,
			before: before.value,
			symbol: symbol.value,
			exchange: exchange.value,
			status: status.value,
			window: windowField.value,
			from: from.value,
			to: to.value,
		}).filter(([, value]) => value !== ''));
		const data = await sendRequest({
			definition,
			path: definition.path,
			query,
			button,
			output,
			isCurrent: () => generation === pageGeneration,
			formatResponse: ({ summary, status: respStatus, elapsed, data: payload }) => `${summary}\nHTTP ${respStatus} · ${elapsed} ms · `
				+ `${payload && Array.isArray(payload.outcomes) ? `${payload.outcomes.length} outcomes on this page` : 'no outcome list returned'}`,
		});
		if (generation !== pageGeneration) return false;
		if (data && Array.isArray(data.outcomes)) {
			lastRawJson = JSON.stringify(data, null, 2);
			showResult(rawOutput, lastRawJson);
			rawCopyButton.hidden = false;
			outcomeList.replaceChildren();
			if (!data.outcomes.length) {
				outcomeList.append(createEmptyState('No recorded outcomes match these filters.'));
			} else {
				data.outcomes.forEach((outcome) => outcomeList.append(createOutcomeCard(outcome)));
			}
		} else {
			lastRawJson = '';
			showResult(rawOutput, '');
			rawCopyButton.hidden = true;
			outcomeList.replaceChildren();
		}
		const pagination = (data && data.pagination) || {};
		nextBefore = pagination.hasMore === true && pagination.nextBefore
			? pagination.nextBefore
			: undefined;
		next.disabled = !nextBefore;
		prev.disabled = !backCursors.length;
		return Boolean(data && Array.isArray(data.outcomes));
	};
	const syncPagingButtons = () => {
		next.disabled = !nextBefore;
		prev.disabled = !backCursors.length;
	};
	const resetPagination = ({ clearCursor }) => {
		pageGeneration += 1;
		nextBefore = undefined;
		backCursors = [];
		next.disabled = true;
		prev.disabled = true;
		button.disabled = false;
		outcomeList.replaceChildren();
		lastRawJson = '';
		showResult(rawOutput, '');
		rawCopyButton.hidden = true;
		output.textContent = 'Filters changed — load outcomes to refresh.';
		if (clearCursor) before.value = '';
	};
	[limit, symbol, exchange, status, windowField, from, to].forEach((field) => {
		field.addEventListener('input', () => resetPagination({ clearCursor: true }));
		field.addEventListener('change', () => resetPagination({ clearCursor: true }));
	});
	before.addEventListener('input', () => resetPagination({ clearCursor: false }));
	before.addEventListener('change', () => resetPagination({ clearCursor: false }));
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		backCursors = [];
		return requestPage(before.value);
	});
	next.addEventListener('click', () => {
		if (!nextBefore) return;
		const entry = before.value || '';
		Promise.resolve(requestPage(nextBefore)).then((succeeded) => {
			if (!succeeded) return;
			backCursors.push(entry);
			syncPagingButtons();
		});
	});
	prev.addEventListener('click', () => {
		if (!backCursors.length) return;
		const target = backCursors[backCursors.length - 1];
		Promise.resolve(requestPage(target)).then((succeeded) => {
			if (!succeeded) return;
			backCursors.pop();
			syncPagingButtons();
		});
	});
	return form;
};

const renderOutcomesSummaryBlocks = (data) => {
	const summary = asObject(data && data.summary);
	const wrap = element('div', { className: 'dashboard' });
	const metrics = element('div', { className: 'metric-grid' });
	wrap.append(metrics);

	const totalSignals = summary.totalSignalsReceived ?? summary.totalSignals ?? 0;
	const totalEligible = summary.totalSignalsEligible ?? 0;
	const totalEvaluated = summary.totalSignalsEvaluated ?? 0;
	const totalPending = summary.totalSignalsPending ?? 0;
	const winRate = summary.winRatePercent ?? summary.overallHitRatePercent;
	const expR = summary.expectancyR;
	const avgReturn = summary.averageReturnPercent;

	metrics.append(
		createMetricCard(
			'Signals',
			formatJobValue(totalSignals),
			`${formatJobValue(totalEligible)} eligible · ${formatJobValue(totalEvaluated)} evaluated · ${formatJobValue(totalPending)} pending`,
		),
		createMetricCard(
			'Hit rate',
			winRate !== undefined && winRate !== null ? `${winRate}%` : '—',
			'Evaluated signals meeting targets',
		),
		createMetricCard(
			'Average return',
			avgReturn !== undefined && avgReturn !== null ? `${avgReturn > 0 ? '+' : ''}${avgReturn}%` : '—',
			expR !== undefined && expR !== null ? `Expectancy ${expR > 0 ? '+' : ''}${expR}R` : 'Average per evaluated window',
		),
		createMetricCard(
			'MFE / MAE',
			summary.averageMfePercent !== undefined ? `+${summary.averageMfePercent}%` : '—',
			summary.averageMaePercent !== undefined ? `Avg MAE: ${summary.averageMaePercent}%` : 'Excursion metrics',
		),
	);

	const windows = asObject(summary.windows || summary.byWindow);
	const windowEntries = Object.entries(windows);
	if (windowEntries.length) {
		const section = element('section', { className: 'dashboard-section' });
		section.append(element('h3', { text: 'Performance by window' }));
		const percentOrDash = (value) => (value === undefined ? '—' : `${value}%`);
		const signedPercentOrDash = (value) => (value === undefined ? '—' : `${value > 0 ? '+' : ''}${value}%`);
		section.append(createResultTable('Performance by window', [
			['Window', (row) => row.windowKey, (row) => row.windowKey],
			['Evaluated', (row) => formatJobValue(row.stats.totalSignals ?? row.stats.evaluatedCount), (row) => asFiniteNumber(row.stats.totalSignals ?? row.stats.evaluatedCount)],
			['Hit rate', (row) => percentOrDash(row.stats.hitRatePercent), (row) => asFiniteNumber(row.stats.hitRatePercent)],
			['Target hit', (row) => percentOrDash(row.stats.targetHitRatePercent), (row) => asFiniteNumber(row.stats.targetHitRatePercent)],
			['Stop hit', (row) => percentOrDash(row.stats.stopHitRatePercent), (row) => asFiniteNumber(row.stats.stopHitRatePercent)],
			['Exp (R)', (row) => (row.stats.expectancyR === undefined || row.stats.expectancyR === null
				? '—'
				: `${row.stats.expectancyR > 0 ? '+' : ''}${row.stats.expectancyR}R`), (row) => asFiniteNumber(row.stats.expectancyR)],
			['Avg return', (row) => signedPercentOrDash(row.stats.averageReturnPercent), (row) => asFiniteNumber(row.stats.averageReturnPercent)],
			['Avg MFE', (row) => (row.stats.averageMfePercent === undefined ? '—' : `+${row.stats.averageMfePercent}%`), (row) => asFiniteNumber(row.stats.averageMfePercent)],
			['Avg MAE', (row) => percentOrDash(row.stats.averageMaePercent), (row) => asFiniteNumber(row.stats.averageMaePercent)],
		], windowEntries.map(([windowKey, stats]) => ({ windowKey, stats: asObject(stats) })), 'data-table', { sortable: true }).scroll);
		wrap.append(section);
	}

	return wrap;
};

const createOutcomesSummaryForm = () => {
	const definition = { method: 'GET', path: '/api/outcomes/summary', label: 'Load outcomes summary' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const symbol = addField(form, 'Symbol', 'symbol', { placeholder: 'BTCUSDT or BINANCE:BTCUSDT' });
	const exchange = addField(form, 'Exchange', 'exchange', { placeholder: 'BINANCE' });
	const status = addField(form, 'Status', 'status', { tag: 'select' });
	[
		['', 'All statuses'],
		['pending', 'Pending'],
		['evaluated', 'Evaluated'],
		['unavailable', 'Unavailable'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		status.append(option);
	});
	const windowField = addField(form, 'Window', 'window', { tag: 'select' });
	[
		['', 'All windows'],
		['1h', '1h'],
		['4h', '4h'],
		['1D', '1D'],
		['1W', '1W'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		windowField.append(option);
	});
	const from = addField(form, 'From', 'from', { placeholder: 'ISO-8601 timestamp' });
	const to = addField(form, 'To', 'to', { placeholder: 'ISO-8601 timestamp' });
	const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 100, value: 50 });
	registerFilterScope('outcomes.summary', { symbol, exchange, status, window: windowField, from, to, limit });

	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const blocks = element('div', { className: 'summary-host' });
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Summary details' }),
		rawCopyButton,
		rawOutput,
	);
	form.append(button, output, blocks, rawToggle);

	let summaryGeneration = 0;
	const invalidateSummary = () => {
		summaryGeneration += 1;
		button.disabled = false;
		blocks.replaceChildren();
		lastRawJson = '';
		showResult(rawOutput, '');
		rawCopyButton.hidden = true;
		output.textContent = 'Filters changed — load outcomes summary to refresh.';
	};
	[symbol, exchange, status, windowField, from, to, limit].forEach((field) => {
		field.addEventListener('input', invalidateSummary);
		field.addEventListener('change', invalidateSummary);
	});
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		const generation = ++summaryGeneration;
		const query = Object.fromEntries(Object.entries({
			limit: limit.value,
			symbol: symbol.value,
			exchange: exchange.value,
			status: status.value,
			window: windowField.value,
			from: from.value,
			to: to.value,
		}).filter(([, value]) => value !== ''));
		sendRequest({
			definition,
			path: definition.path,
			query,
			button,
			output,
			isCurrent: () => generation === summaryGeneration,
			formatResponse: ({ summary: sumText, status: respStatus, elapsed, data }) => {
				if (!data || !data.summary) return `${sumText}\nHTTP ${respStatus} · ${elapsed} ms\n\nNo summary data returned.`;
				lastRawJson = JSON.stringify(data, null, 2);
				return `${sumText}\nHTTP ${respStatus} · ${elapsed} ms`;
			},
		}).then((data) => {
			if (generation !== summaryGeneration) return;
			if (!data || !data.summary) {
				blocks.replaceChildren();
				lastRawJson = '';
				showResult(rawOutput, '');
				rawCopyButton.hidden = true;
				return;
			}
			blocks.replaceChildren(renderOutcomesSummaryBlocks(data));
			showResult(rawOutput, lastRawJson);
			rawCopyButton.hidden = false;
		});
	});
	return form;
};

const renderOutcomesCalibrationBlocks = (data) => {
	const calibration = asObject(data && data.calibration);
	const wrap = element('div', { className: 'dashboard' });
	const metrics = element('div', { className: 'metric-grid' });
	wrap.append(metrics);

	const available = calibration.available === true;
	const totalScored = calibration.totalScoredAlerts ?? 0;
	const suggestedThreshold = calibration.suggestedThreshold;
	const rationale = calibration.suggestedThresholdRationale || '—';

	metrics.append(
		createMetricCard(
			'Scored alerts',
			formatJobValue(totalScored),
			available ? 'Sufficient sample size' : 'Minimum 20 scored alerts required',
		),
		createMetricCard(
			'Suggested threshold',
			suggestedThreshold !== null && suggestedThreshold !== undefined ? `${suggestedThreshold}` : '—',
			rationale,
		),
	);

	const buckets = Array.isArray(calibration.buckets) ? calibration.buckets : [];
	if (buckets.length) {
		const section = element('section', { className: 'dashboard-section' });
		section.append(element('h3', { text: 'Calibration buckets' }));
		const signedPercentOrDash = (value) => (value === undefined || value === null ? '—' : `${value > 0 ? '+' : ''}${value}%`);
		section.append(createResultTable('Calibration buckets', [
			['Confidence Range', (bucket) => asObject(bucket).range || '—'],
			['Alerts', (bucket) => formatJobValue(asObject(bucket).count ?? 0)],
			['Avg Return (1h)', (bucket) => signedPercentOrDash(asObject(bucket).avgReturn1h)],
			['Avg Return (4h)', (bucket) => signedPercentOrDash(asObject(bucket).avgReturn4h)],
			['Target Hit Rate', (bucket) => (asObject(bucket).targetHitRate === undefined || asObject(bucket).targetHitRate === null
				? '—'
				: `${Math.round(asObject(bucket).targetHitRate * 100)}%`)],
		], buckets).scroll);
		wrap.append(section);
	}

	return wrap;
};

const createOutcomesCalibrationForm = () => {
	const definition = { method: 'GET', path: '/api/outcomes/calibration', label: 'Load outcomes calibration' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const symbol = addField(form, 'Symbol', 'symbol', { placeholder: 'BTCUSDT or BINANCE:BTCUSDT' });
	const exchange = addField(form, 'Exchange', 'exchange', { placeholder: 'BINANCE' });
	const windowField = addField(form, 'Window', 'window', { tag: 'select' });
	[
		['4h', '4h (Default)'],
		['1h', '1h'],
		['1D', '1D'],
		['1W', '1W'],
	].forEach(([value, text]) => {
		const option = element('option', { text });
		option.value = value;
		windowField.append(option);
	});
	const from = addField(form, 'From', 'from', { placeholder: 'ISO-8601 timestamp' });
	const to = addField(form, 'To', 'to', { placeholder: 'ISO-8601 timestamp' });
	const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 1000, value: 1000 });
	registerFilterScope('outcomes.calibration', { symbol, exchange, window: windowField, from, to, limit });

	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const output = element('pre', { className: 'response-block', text: 'No request sent.' });
	const blocks = element('div', { className: 'summary-host' });
	let lastRawJson = '';
	const rawOutput = element('pre', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy JSON');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Show raw calibration response' }),
		rawCopyButton,
		rawOutput,
	);
	form.append(button, output, blocks, rawToggle);

	let calibrationGeneration = 0;
	const invalidateCalibration = () => {
		calibrationGeneration += 1;
		button.disabled = false;
		blocks.replaceChildren();
		lastRawJson = '';
		rawOutput.textContent = '';
		rawCopyButton.hidden = true;
		output.textContent = 'Filters changed — load outcomes calibration to refresh.';
	};
	[symbol, exchange, windowField, from, to, limit].forEach((field) => {
		field.addEventListener('input', invalidateCalibration);
		field.addEventListener('change', invalidateCalibration);
	});
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		const generation = ++calibrationGeneration;
		const query = Object.fromEntries(Object.entries({
			limit: limit.value,
			symbol: symbol.value,
			exchange: exchange.value,
			window: windowField.value,
			from: from.value,
			to: to.value,
		}).filter(([, value]) => value !== ''));
		sendRequest({
			definition,
			path: definition.path,
			query,
			button,
			output,
			isCurrent: () => generation === calibrationGeneration,
			formatResponse: ({ summary: sumText, status: respStatus, elapsed, data }) => {
				if (!data || !data.calibration) return `${sumText}\nHTTP ${respStatus} · ${elapsed} ms\n\nNo calibration data returned.`;
				lastRawJson = JSON.stringify(data, null, 2);
				return `${sumText}\nHTTP ${respStatus} · ${elapsed} ms`;
			},
		}).then((data) => {
			if (generation !== calibrationGeneration) return;
			if (!data || !data.calibration) {
				blocks.replaceChildren();
				lastRawJson = '';
				rawOutput.textContent = '';
				rawCopyButton.hidden = true;
				return;
			}
			blocks.replaceChildren(renderOutcomesCalibrationBlocks(data));
			rawOutput.textContent = lastRawJson;
			rawCopyButton.hidden = false;
		});
	});
	return form;
};

const getQueryEnum = (contract, definition, name) => {
	const operation = getOperation(contract, definition);
	const parameter = getParameters(contract, operation).find((item) => item.name === name);
	return parameter && parameter.schema && parameter.schema.enum || [];
};

const formatOrderValue = (value) => value === undefined || value === null || value === '' ? '—' : String(value);

const formatOrderEnvironment = (environment) => {
	if (environment === 'live') {
		return element('span', {
			className: 'status-badge status-danger',
			text: 'Environment: live',
		});
	}
	if (environment === 'testnet') {
		return element('span', {
			className: 'status-badge status-ready',
			text: 'Environment: testnet',
		});
	}
	if (environment === 'demo') {
		return element('span', {
			className: 'status-badge status-ready',
			text: 'Environment: demo',
		});
	}
	return element('span', {
		className: 'status-badge status-disabled',
		text: `Environment: ${formatOrderValue(environment)}`,
	});
};

const ORDER_SUMMARY_FIELDS = [
	['Symbol', 'symbol'],
	['Side', 'side'],
	['Type', 'type'],
	['Status', 'status'],
	['Price', 'price'],
	['Orig qty', 'origQty'],
	['Executed qty', 'executedQty'],
	['Cumulative quote', 'cummulativeQuoteQty'],
	['Time in force', 'timeInForce'],
	['Stop price', 'stopPrice'],
];

const ORDER_IDENTIFIER_FIELDS = [
	['Order ID', 'orderId'],
	['Client order ID', 'clientOrderId'],
];

const createOrderCard = (order) => {
	const card = element('article', { className: 'operation-card order-card' });
	const symbol = formatOrderValue(order && order.symbol);
	const heading = element('h3');
	heading.append(
		element('span', { text: symbol }),
		createCopyButton(() => `${formatOrderValue(order && order.symbol)} · ${formatOrderValue(order && order.orderId)}`, 'Copy summary'),
	);
	card.append(heading);

	const identifiers = element('dl');
	ORDER_IDENTIFIER_FIELDS.forEach(([label, key]) => {
		if (!order || order[key] === undefined || order[key] === null) return;
		const dd = element('dd');
		dd.append(element('span', { text: formatOrderValue(order[key]) }));
		dd.append(createCopyButton(() => formatOrderValue(order[key]), 'Copy'));
		identifiers.append(element('dt', { text: label }), dd);
	});
	if (identifiers.children.length) card.append(identifiers);

	const details = element('dl');
	ORDER_SUMMARY_FIELDS.forEach(([label, key]) => {
		details.append(
			element('dt', { text: label }),
			element('dd', { text: formatOrderValue(order && order[key]) }),
		);
	});
	card.append(details);

	const timestamps = element('dl');
	const stampFields = [
		['Created', order && order.time],
		['Transact', order && order.transactTime],
		['Working', order && order.workingTime],
		['Updated', order && order.updateTime],
	];
	stampFields.forEach(([label, value]) => {
		const dd = element('dd');
		if (value !== undefined && value !== null && value !== '') dd.append(createTimestamp(value));
		else dd.textContent = '—';
		timestamps.append(element('dt', { text: label }), dd);
	});
	card.append(timestamps);

	const fills = Array.isArray(order && order.fills) ? order.fills : [];
	if (fills.length) {
		const fillsBlock = element('div', { className: 'order-fills' });
		fillsBlock.append(element('h4', { text: `Fills (${fills.length})` }));
		const list = element('dl');
		fills.forEach((fill) => {
			['price', 'qty', 'commission', 'commissionAsset', 'tradeId'].forEach((key) => {
				if (fill[key] === undefined || fill[key] === null) return;
				list.append(element('dt', { text: key }), element('dd', { text: formatOrderValue(fill[key]) }));
			});
		});
		fillsBlock.append(list);
		card.append(fillsBlock);
	}

	return card;
};

const ORDER_LIST_QUERY_VALIDATION = {
	symbol: (value) => typeof value === 'string' && /^[A-Z0-9]{5,20}$/.test(String(value).trim().toUpperCase()),
	limit: (value) => {
		const normalized = String(value).trim();
		const parsed = Number(normalized);
		return /^\d+$/.test(normalized) && Number.isFinite(parsed) && parsed >= 1 && parsed <= 100;
	},
	orderId: (value) => {
		const normalized = String(value).trim();
		const parsed = Number(normalized);
		return /^\d+$/.test(normalized) && Number.isFinite(parsed) && parsed > 0;
	},
	origClientOrderId: (value) => {
		const normalized = String(value).trim();
		return /^[A-Za-z0-9._:-]{1,36}$/.test(normalized);
	},
};

const trimFormValue = (value) => (value === undefined || value === null ? '' : String(value).trim());

function parseAlertTradeCandidate(alert) {
	if (!alert || typeof alert !== 'object') {
		return { symbol: '', side: 'BUY', price: '', setupType: null };
	}

	const enrichment = asObject(alert.enrichmentData);
	let rawSymbol = alert.symbol || enrichment.symbol || enrichment.asset || enrichment.ticker || '';
	const text = typeof alert.text === 'string' ? alert.text : '';

	if (!rawSymbol && text) {
		const symbolMatch = text.match(/(?:^|\s)(?:([A-Z_]+):)?([A-Z0-9._-]{3,20})(?:\s*\(|\s+)/i);
		if (symbolMatch) {
			rawSymbol = symbolMatch[2];
		}
	}

	let symbol = String(rawSymbol).trim().toUpperCase();
	if (symbol.includes(':')) {
		symbol = symbol.split(':').pop().trim().toUpperCase();
	}

	let side = 'BUY';
	const candidateText = `${alert.signal || ''} ${enrichment.signal || ''} ${text}`;
	const buyMatch = candidateText.match(/\b(COMPRA|BUY)\b/i);
	const sellMatch = candidateText.match(/\b(VENTA|SELL)\b/i);
	if (buyMatch && !sellMatch) {
		side = 'BUY';
	} else if (sellMatch && !buyMatch) {
		side = 'SELL';
	} else if (buyMatch && sellMatch) {
		side = buyMatch.index < sellMatch.index ? 'BUY' : 'SELL';
	}

	let price = '';
	if (alert.price != null && Number.isFinite(Number(alert.price)) && Number(alert.price) > 0) {
		price = String(alert.price);
	} else if (enrichment.price != null && Number.isFinite(Number(enrichment.price)) && Number(enrichment.price) > 0) {
		price = String(enrichment.price);
	} else if (enrichment.current_price != null && Number.isFinite(Number(enrichment.current_price)) && Number(enrichment.current_price) > 0) {
		price = String(enrichment.current_price);
	} else if (text) {
		const priceMatch = text.match(/(?:precio|price|entry|at)\s*[:=]?\s*\$?([0-9]+(?:\.[0-9]+)?)/i);
		if (priceMatch) {
			price = priceMatch[1];
		}
	}

	const setupType = enrichment.setup_type || enrichment.setupType || alert.setupType || null;

	return {
		symbol,
		side,
		price,
		setupType: setupType ? String(setupType).trim().toLowerCase() : null,
	};
}

function createTradeTicket({ alert, position, environment, defaultOrigin = 'manual', onOrderSubmitted } = {}) {
	const panel = element('article', { className: 'operation-card trade-ticket' });
	const candidate = alert ? parseAlertTradeCandidate(alert) : {
		symbol: position && position.symbol ? String(position.symbol).trim().toUpperCase() : '',
		side: position ? 'SELL' : 'BUY',
		price: position && (position.markPrice || position.currentPrice) ? String(position.markPrice || position.currentPrice) : '',
		setupType: null,
	};

	let initialQuantity = '';
	let initialQuoteOrderQty = '50';
	const resolvedPositionQty = position && (position.quantity ?? position.qty);
	if (resolvedPositionQty) {
		initialQuantity = String(resolvedPositionQty);
		initialQuoteOrderQty = '';
	}

	const initialEnv = environment ? String(environment).trim().toLowerCase() : 'testnet';
	const heading = element('h4', { text: alert ? 'Trade this alert' : (position ? `Close position (${position.symbol})` : 'Trade ticket') });
	const environmentBadge = element('p', { className: 'order-environment' });
	environmentBadge.append(formatOrderEnvironment(initialEnv));
	panel.append(heading, environmentBadge);

	if (alert && alert.id) {
		const alertMeta = element('p', { className: 'mono-line', text: `Linked alert: ${alert.id}` });
		panel.append(alertMeta);
	}

	const form = element('form', { className: 'ticket-form' });
	const symbolField = addField(form, 'Symbol', 'ticket-symbol', {
		placeholder: 'e.g. BTCUSDT',
		value: candidate.symbol,
		required: true,
	});
	const sideField = addField(form, 'Side', 'ticket-side', { tag: 'select' });
	['BUY', 'SELL'].forEach((s) => {
		const opt = element('option', { text: s });
		opt.value = s;
		sideField.append(opt);
	});
	sideField.value = candidate.side;

	const typeField = addField(form, 'Type', 'ticket-type', { tag: 'select' });
	['LIMIT', 'MARKET'].forEach((t) => {
		const opt = element('option', { text: t });
		opt.value = t;
		typeField.append(opt);
	});
	typeField.value = candidate.price ? 'LIMIT' : 'MARKET';

	const priceField = addField(form, 'Price', 'ticket-price', {
		placeholder: 'e.g. 50000.00',
		value: candidate.price,
	});

	const quantityField = addField(form, 'Quantity', 'ticket-quantity', {
		placeholder: 'e.g. 0.001',
		value: initialQuantity,
	});

	const quoteQtyField = addField(form, 'Quote Order Qty (USDT)', 'ticket-quote-qty', {
		placeholder: 'e.g. 50',
		value: initialQuoteOrderQty,
	});

	const syncTypeFields = () => {
		const isLimit = typeField.value === 'LIMIT';
		priceField.disabled = !isLimit;
		if (isLimit) {
			quoteQtyField.disabled = true;
			quoteQtyField.value = '';
			quantityField.disabled = false;
		} else {
			priceField.disabled = true;
			priceField.value = '';
			quoteQtyField.disabled = false;
			quantityField.disabled = false;
		}
	};
	typeField.addEventListener('change', syncTypeFields);
	syncTypeFields();

	const actions = element('div', { className: 'ticket-actions' });
	const dryRunBtn = element('button', { text: 'Validate (Dry Run)', className: 'trade-dry-run-btn' });
	dryRunBtn.type = 'button';

	const confirmInput = element('input', {
		className: 'ticket-confirm-input',
		placeholder: 'Type "CONFIRM" to enable live order',
	});
	confirmInput.type = 'text';
	confirmInput.disabled = true;

	const submitBtn = element('button', {
		text: 'Submit Live Order',
		className: 'trade-submit-btn',
	});
	submitBtn.type = 'button';
	submitBtn.disabled = true;

	const output = element('div', { className: 'response-block ticket-output', text: 'No validation run yet.' });
	const validationNotice = element('div', { className: 'ticket-validation-notice' });

	actions.append(dryRunBtn, confirmInput, submitBtn);
	form.append(actions, validationNotice, output);
	panel.append(form);

	let currentEnv = initialEnv;
	let dryRunSuccessful = false;

	const updateEnvironmentBadge = (env) => {
		currentEnv = env || currentEnv;
		environmentBadge.replaceChildren(formatOrderEnvironment(currentEnv));
		checkSubmitReadiness();
	};

	const checkSubmitReadiness = () => {
		const isOperator = typeof canPerformMutation === 'function' ? canPerformMutation() : true;
		const isConfirmed = confirmInput.value.trim() === 'CONFIRM';
		const isLiveBlocked = currentEnv === 'live';

		if (!isOperator) {
			submitBtn.disabled = true;
			submitBtn.title = 'Requires admin.operator role';
			return;
		}
		if (isLiveBlocked) {
			submitBtn.disabled = true;
			submitBtn.title = 'Live trading is disabled on tickets (testnet/demo only until #769)';
			return;
		}
		if (!dryRunSuccessful) {
			submitBtn.disabled = true;
			submitBtn.title = 'Run Dry Run validation first';
			return;
		}
		if (!isConfirmed) {
			submitBtn.disabled = true;
			submitBtn.title = 'Type "CONFIRM" to enable submission';
			return;
		}

		submitBtn.disabled = false;
		submitBtn.title = 'Submit order to Binance';
	};

	checkSubmitReadiness();
	confirmInput.addEventListener('input', checkSubmitReadiness);

	const buildOrderPayload = (dryRun) => {
		const sym = trimFormValue(symbolField.value).toUpperCase();
		const side = sideField.value;
		const type = typeField.value;
		const payload = {
			symbol: sym,
			side,
			type,
			dryRun,
		};
		if (alert && alert.id) {
			payload.alertId = String(alert.id).trim();
			payload.origin = 'admin_alert';
		} else if (defaultOrigin) {
			payload.origin = defaultOrigin;
		}
		if (candidate.setupType) {
			payload.setupType = candidate.setupType;
		}
		if (type === 'LIMIT') {
			const pr = trimFormValue(priceField.value);
			if (pr) payload.price = pr;
			const qty = trimFormValue(quantityField.value);
			if (qty) payload.quantity = qty;
		} else {
			const quote = trimFormValue(quoteQtyField.value);
			const qty = trimFormValue(quantityField.value);
			if (quote) payload.quoteOrderQty = quote;
			else if (qty) payload.quantity = qty;
		}
		return payload;
	};

	dryRunBtn.addEventListener('click', async () => {
		dryRunSuccessful = false;
		confirmInput.disabled = true;
		confirmInput.value = '';
		submitBtn.disabled = true;
		validationNotice.replaceChildren();

		const payload = buildOrderPayload(true);
		if (!ORDER_LIST_QUERY_VALIDATION.symbol(payload.symbol)) {
			showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
			return;
		}

		const definition = {
			method: 'POST',
			path: '/api/trading/binance/orders',
			label: 'Dry Run Order',
			requiredRole: 'admin.operator',
		};

		const data = await sendRequest({
			definition,
			path: definition.path,
			body: payload,
			button: dryRunBtn,
			output,
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		});

		if (data && data.success) {
			dryRunSuccessful = true;
			if (data.environment) updateEnvironmentBadge(data.environment);
			validationNotice.replaceChildren(
				element('p', { className: 'status-badge status-ready', text: `Dry run passed (${data.environment || currentEnv})` }),
			);
			confirmInput.disabled = false;
			checkSubmitReadiness();
		} else {
			dryRunSuccessful = false;
			validationNotice.replaceChildren(
				element('p', { className: 'status-badge status-danger', text: 'Dry run failed' }),
			);
		}
	});

	submitBtn.addEventListener('click', async () => {
		if (submitBtn.disabled) return;
		const payload = buildOrderPayload(false);
		const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const basePrefix = alert && alert.id ? String(alert.id).trim() : 'manual';
		const idempotencyKey = `${basePrefix}-${payload.side.toLowerCase()}-${nonce}`;

		payload.idempotencyKey = idempotencyKey;

		const definition = {
			method: 'POST',
			path: '/api/trading/binance/orders',
			label: 'Submit Live Order',
			requiredRole: 'admin.operator',
		};

		submitBtn.disabled = true;
		dryRunBtn.disabled = true;

		const data = await sendRequest({
			definition,
			path: definition.path,
			body: payload,
			headers: { 'idempotency-key': idempotencyKey },
			button: submitBtn,
			output,
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		});

		dryRunBtn.disabled = false;
		if (data && data.success) {
			validationNotice.replaceChildren(
				element('p', { className: 'status-badge status-ready', text: `Order placed: #${data.order?.orderId || 'submitted'}` }),
			);
			if (typeof onOrderSubmitted === 'function') onOrderSubmitted(data);
		}
	});

	return panel;
}

const createSpotBracketForm = () => {
	const form = element('form', { className: 'operation-card trade-ticket' });
	form.append(
		element('h3', { text: 'Place Spot bracket' }),
		element('code', { text: 'POST /api/trading/binance/orders · BRACKET_LIMIT' }),
		element('p', {
			className: 'hint',
			text: 'A LIMIT entry arms a Spot OTOCO take-profit and stop-limit pair after it fills. Review every level before submitting.',
		}),
	);
	const symbol = addField(form, 'Symbol', 'bracket-symbol', { placeholder: 'BTCUSDT', required: true });
	const side = addField(form, 'Entry side', 'bracket-side', { tag: 'select' });
	['BUY', 'SELL'].forEach((value) => {
		const option = element('option', { text: value });
		option.value = value;
		side.append(option);
	});
	const quantity = addField(form, 'Quantity', 'bracket-quantity', { placeholder: 'e.g. 0.001', required: true });
	const entryPrice = addField(form, 'Entry limit price', 'bracket-entry-price', { placeholder: 'e.g. 60000.00', required: true });
	const stopPrice = addField(form, 'Stop trigger price', 'bracket-stop-price', { placeholder: 'From alert invalidation level', required: true });
	const stopLimitPrice = addField(form, 'Stop limit price', 'bracket-stop-limit-price', { placeholder: 'Set the limit price for the stop exit', required: true });
	const takeProfitPrice = addField(form, 'Take-profit price', 'bracket-take-profit-price', { placeholder: 'From alert target level', required: true });
	const timeInForce = addField(form, 'Time in force', 'bracket-time-in-force', { tag: 'select' });
	['GTC', 'IOC', 'FOK'].forEach((value) => {
		const option = element('option', { text: value });
		option.value = value;
		timeInForce.append(option);
	});
	timeInForce.value = 'GTC';

	const loadLatestButton = element('button', { text: 'Load latest alert levels' });
	loadLatestButton.type = 'button';
	const latestAlertStatus = element('p', { className: 'request-state', text: 'No alert levels loaded.' });
	form.append(loadLatestButton, latestAlertStatus);
	const environmentBadge = element('p', { className: 'order-environment', text: 'Environment: testnet' });
	const dryRunButton = element('button', { text: 'Validate bracket (Dry Run)' });
	dryRunButton.type = 'button';
	const confirmInput = addField(form, 'Type CONFIRM to enable live submission', 'bracket-confirm', {
		placeholder: 'CONFIRM',
	});
	confirmInput.disabled = true;
	const submitButton = element('button', { text: 'Submit live bracket' });
	submitButton.type = 'button';
	submitButton.disabled = true;
	const validationNotice = element('div', { className: 'ticket-validation-notice' });
	const output = element('div', { className: 'response-block ticket-output', text: 'No validation run yet.' });
	form.append(environmentBadge, dryRunButton, submitButton, validationNotice, output);

	let currentEnvironment = 'testnet';
	let formVersion = 0;
	let dryRunSuccessful = false;
	let liveIdempotencyKey = null;
	let latestAlert = null;
	let latestCandidate = null;
	const updateEnvironment = (value) => {
		currentEnvironment = value || currentEnvironment;
		environmentBadge.replaceChildren(formatOrderEnvironment(currentEnvironment));
		checkSubmitReadiness();
	};
	const checkSubmitReadiness = () => {
		const isOperator = typeof canPerformMutation === 'function' ? canPerformMutation() : true;
		if (!isOperator || currentEnvironment === 'live' || !dryRunSuccessful || confirmInput.value.trim() !== 'CONFIRM') {
			submitButton.disabled = true;
			submitButton.title = currentEnvironment === 'live'
				? 'Live submissions are disabled in the admin ticket'
				: 'Validate the bracket, then type CONFIRM to enable submission';
			return;
		}
		submitButton.disabled = false;
		submitButton.title = 'Submit the validated Spot bracket';
	};
	const invalidateValidation = () => {
		formVersion += 1;
		dryRunSuccessful = false;
		liveIdempotencyKey = null;
		confirmInput.value = '';
		confirmInput.disabled = true;
		submitButton.disabled = true;
		validationNotice.replaceChildren();
		output.className = 'response-block request-state';
		output.textContent = 'Inputs changed. Validate the bracket again before submitting.';
	};
	[symbol, side, quantity, entryPrice, stopPrice, stopLimitPrice, takeProfitPrice, timeInForce].forEach((field) => {
		field.addEventListener(field === side || field === timeInForce ? 'change' : 'input', invalidateValidation);
	});
	confirmInput.addEventListener('input', checkSubmitReadiness);
	symbol.addEventListener('input', () => {
		latestAlert = null;
		latestCandidate = null;
		entryPrice.value = '';
		stopPrice.value = '';
		stopLimitPrice.value = '';
		takeProfitPrice.value = '';
		latestAlertStatus.textContent = 'Symbol changed. Load alert levels again if needed.';
	});
	form.addEventListener('submit', (event) => event.preventDefault());

	const buildPayload = (dryRun) => {
		const payload = {
			symbol: trimFormValue(symbol.value).toUpperCase(),
			side: side.value,
			type: 'BRACKET_LIMIT',
			quantity: trimFormValue(quantity.value),
			price: trimFormValue(entryPrice.value),
			stopPrice: trimFormValue(stopPrice.value),
			stopLimitPrice: trimFormValue(stopLimitPrice.value),
			takeProfitPrice: trimFormValue(takeProfitPrice.value),
			timeInForce: timeInForce.value,
			dryRun,
		};
		const alertSymbol = latestAlert && (
			(latestCandidate && latestCandidate.symbol)
			|| trimFormValue(latestAlert.symbol || (latestAlert.enrichmentData && latestAlert.enrichmentData.symbol)).toUpperCase()
		);
		if (latestAlert && latestAlert.id && alertSymbol === payload.symbol) {
			payload.alertId = String(latestAlert.id).trim();
			payload.origin = 'admin_alert';
			if (latestCandidate && latestCandidate.setupType) payload.setupType = latestCandidate.setupType;
		}
		return payload;
	};

	loadLatestButton.addEventListener('click', async () => {
		const requestedVersion = formVersion;
		const symbolValue = trimFormValue(symbol.value).toUpperCase();
		if (!ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) {
			showError(latestAlertStatus, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
			return;
		}
		const data = await sendRequest({
			definition: { method: 'GET', path: '/api/alerts', label: 'Load latest alert levels', requiredRole: 'admin.viewer' },
			path: '/api/alerts',
			query: { symbol: symbolValue, limit: '1' },
			button: loadLatestButton,
			output: latestAlertStatus,
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		});
		if (requestedVersion !== formVersion || trimFormValue(symbol.value).toUpperCase() !== symbolValue) {
			return;
		}
		const alert = data && Array.isArray(data.alerts) ? data.alerts[0] : null;
		if (!alert) {
			latestAlert = null;
			latestCandidate = null;
			latestAlertStatus.textContent = `No stored alert found for ${symbolValue}.`;
			return;
		}
		const candidate = parseAlertTradeCandidate(alert);
		if (candidate.symbol && candidate.symbol !== symbolValue) {
			latestAlertStatus.textContent = 'The latest alert did not match the requested symbol.';
			return;
		}
		const enrichment = asObject(alert.enrichmentData);
		const traderIntent = asObject(alert.traderIntent);
		const validPrice = (...values) => values.map(trimFormValue).find((value) => (
			/^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) && Number(value) > 0
		)) || '';
		const invalidation = validPrice(traderIntent.invalidation, enrichment.invalidation_level, enrichment.invalidationLevel);
		const target = validPrice(traderIntent.target, enrichment.target_level, enrichment.targetLevel);
		latestAlert = alert;
		latestCandidate = candidate;
		if (candidate.side) side.value = candidate.side;
		if (candidate.price) entryPrice.value = candidate.price;
		if (invalidation) stopPrice.value = invalidation;
		if (target) takeProfitPrice.value = target;
		invalidateValidation();
		latestAlertStatus.textContent = invalidation && target
			? `Loaded ${alert.id || 'latest alert'}; set the stop-limit price and review all levels.`
			: `Loaded ${alert.id || 'latest alert'}, but it has no complete invalidation/target pair.`;
	});

	dryRunButton.addEventListener('click', async () => {
		invalidateValidation();
		const currentVersion = formVersion;
		const payload = buildPayload(true);
		if (!ORDER_LIST_QUERY_VALIDATION.symbol(payload.symbol)) {
			showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
			return;
		}
		const data = await sendRequest({
			definition: { method: 'POST', path: '/api/trading/binance/orders', label: 'Validate Spot bracket', requiredRole: 'admin.operator' },
			path: '/api/trading/binance/orders',
			body: payload,
			button: dryRunButton,
			output,
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		});
		if (data && data.success && currentVersion === formVersion) {
			dryRunSuccessful = true;
			updateEnvironment(data.environment);
			validationNotice.replaceChildren(element('p', {
				className: 'status-badge status-ready',
				text: `Bracket validated (${data.environment || currentEnvironment}); the pending OCO exits arm after the LIMIT entry fills.`,
			}));
			confirmInput.disabled = false;
			checkSubmitReadiness();
		}
	});

	submitButton.addEventListener('click', async () => {
		if (submitButton.disabled) return;
		const payload = buildPayload(false);
		if (!liveIdempotencyKey) {
			liveIdempotencyKey = `bracket-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
		}
		payload.idempotencyKey = liveIdempotencyKey;
		const data = await sendRequest({
			definition: { method: 'POST', path: '/api/trading/binance/orders', label: 'Submit live bracket', requiredRole: 'admin.operator' },
			path: '/api/trading/binance/orders',
			body: payload,
			headers: { 'idempotency-key': liveIdempotencyKey },
			button: submitButton,
			output,
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
		});
		if (data && data.success) {
			submitButton.disabled = true;
			validationNotice.replaceChildren(element('p', {
				className: 'status-badge status-ready',
				text: `Bracket submitted: #${data.orderList?.orderListId || 'submitted'}`,
			}));
		}
	});

	return form;
};

const createOrderListForm = () => {
	const definition = { method: 'GET', path: '/api/trading/binance/orders', label: 'Load recent orders' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const symbol = addField(form, 'Symbol', 'symbol', { placeholder: 'BTCUSDT', required: true });
	const limit = addField(form, 'Limit', 'limit', { type: 'number', min: 1, max: 100, value: 50 });
	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const environmentBadge = element('p', { className: 'order-environment', text: 'Environment: —' });
	const list = element('div', { className: 'form-fields' });
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	form.append(button, environmentBadge, list, output);

	let listRequestVersion = 0;
	const invalidateListRequest = () => {
		listRequestVersion += 1;
		list.replaceChildren();
		environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
		button.disabled = false;
		output.className = 'response-block request-state';
		output.textContent = 'Filters changed. Submit to load recent orders.';
	};
	symbol.addEventListener('input', invalidateListRequest);
	limit.addEventListener('input', invalidateListRequest);

	const renderOrders = (orders, environment) => {
		list.replaceChildren();
		environmentBadge.replaceChildren(formatOrderEnvironment(environment));
		if (!orders.length) {
			list.append(createEmptyState('No recent orders found.'));
			return;
		}
		orders.forEach((order) => list.append(createOrderCard(order)));
	};

	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		list.replaceChildren();
		environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
		const requestVersion = ++listRequestVersion;
		const query = {};
		const symbolValue = trimFormValue(symbol.value).toUpperCase();
		if (ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) query.symbol = symbolValue;
		const limitValue = trimFormValue(limit.value);
		if (limitValue && ORDER_LIST_QUERY_VALIDATION.limit(limitValue)) query.limit = String(Number(limitValue));
		if (!query.symbol) {
			showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
			return;
		}
		const data = await sendRequest({
			definition,
			path: definition.path,
			query,
			button,
			output,
			isCurrent: () => requestVersion === listRequestVersion,
			formatResponse: ({ summary, status: responseStatus, elapsed }) => (
				`${summary}\nHTTP ${responseStatus} · ${elapsed} ms`
			),
		});
		if (requestVersion === listRequestVersion && data && Array.isArray(data.orders)) {
			renderOrders(data.orders, data.environment);
		}
	});

	return form;
};

const createOrderLookupForm = () => {
	const definition = { method: 'GET', path: '/api/trading/binance/orders', label: 'Get single order' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const symbol = addField(form, 'Symbol', 'symbol', { placeholder: 'BTCUSDT', required: true });
	const orderId = addField(form, 'Order ID', 'path-orderId', { type: 'number', min: 1, placeholder: 'Binance numeric order ID' });
	const origClientOrderId = addField(form, 'origClientOrderId', 'path-origClientOrderId', {
		placeholder: '1-36 safe characters (A-Z a-z 0-9 . _ : -)',
		pattern: '^[A-Za-z0-9._:-]{1,36}$',
		maxLength: 36,
	});
	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const environmentBadge = element('p', { className: 'order-environment', text: 'Environment: —' });
	const result = element('div');
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const hint = element('p', { className: 'hint', text: 'Provide either orderId or origClientOrderId to query a single order.' });
	form.append(button, environmentBadge, hint, result, output);

	let lookupRequestVersion = 0;
	const invalidateLookup = () => {
		lookupRequestVersion += 1;
		result.replaceChildren();
		environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
		button.disabled = false;
		output.className = 'response-block request-state';
		output.textContent = 'Filters changed. Submit to load order.';
	};
	symbol.addEventListener('input', invalidateLookup);
	orderId.addEventListener('input', invalidateLookup);
	origClientOrderId.addEventListener('input', invalidateLookup);

	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		result.replaceChildren();
		environmentBadge.replaceChildren(element('span', { text: 'Environment: —' }));
		const requestVersion = ++lookupRequestVersion;
		const symbolValue = trimFormValue(symbol.value).toUpperCase();
		const orderIdValue = trimFormValue(orderId.value);
		const origClientOrderIdValue = trimFormValue(origClientOrderId.value);
		if (!ORDER_LIST_QUERY_VALIDATION.symbol(symbolValue)) {
			showError(output, 'Symbol must be a Binance Spot symbol such as BTCUSDT.');
			return;
		}
		if (!orderIdValue && !origClientOrderIdValue) {
			showError(output, 'orderId or origClientOrderId is required for single-order lookup.');
			return;
		}
		if (orderIdValue && origClientOrderIdValue) {
			showError(output, 'Provide exactly one order identifier.');
			return;
		}
		if (orderIdValue && !ORDER_LIST_QUERY_VALIDATION.orderId(orderIdValue)) {
			showError(output, 'orderId must be a positive integer.');
			return;
		}
		if (origClientOrderIdValue && !ORDER_LIST_QUERY_VALIDATION.origClientOrderId(origClientOrderIdValue)) {
			showError(output, 'origClientOrderId must contain 1-36 safe characters (letters, numbers, ., _, :, -).');
			return;
		}
		const query = { symbol: symbolValue };
		if (orderIdValue) query.orderId = orderIdValue.replace(/^0+(?=\d)/, '');
		else if (origClientOrderIdValue) query.origClientOrderId = origClientOrderIdValue;
		const data = await sendRequest({
			definition,
			path: definition.path,
			query,
			button,
			output,
			isCurrent: () => requestVersion === lookupRequestVersion,
			formatResponse: ({ summary, status: responseStatus, elapsed }) => (
				`${summary}\nHTTP ${responseStatus} · ${elapsed} ms`
			),
		});
		if (requestVersion === lookupRequestVersion && data && data.order) {
			environmentBadge.replaceChildren(formatOrderEnvironment(data.environment));
			result.replaceChildren(createOrderCard(data.order));
		}
	});

	return form;
};

const formatJobValue = (value) => value === undefined || value === null || value === '' ? '—' : String(value);

const formatJobProgress = (progress) => {
	if (!progress || typeof progress !== 'object') return '—';
	return `${formatJobValue(progress.current)} / ${formatJobValue(progress.total)}`;
};

const createJobSummary = (job, onSelect) => {
	const card = element('article', { className: 'operation-card' });
	const jobId = formatJobValue(job && job.jobId);
	if (job && job.jobId) card.dataset.jobId = job.jobId;
	const jobHeading = element('h3');
	jobHeading.append(
		element('span', { text: jobId }),
		createCopyButton(jobId, 'Copy ID'),
	);
	card.append(jobHeading);

	const details = element('dl');
	[
		['Type', job && job.type],
		['Status', job && job.status],
		['Progress', formatJobProgress(job && job.progress)],
	].forEach(([label, value]) => {
		details.append(element('dt', { text: label }), element('dd', { text: formatJobValue(value) }));
	});
	[
		['Created', job && job.createdAt],
		['Updated', job && job.updatedAt],
	].forEach(([label, value]) => {
		const dd = element('dd');
		if (value) dd.append(createTimestamp(value));
		else dd.textContent = '—';
		details.append(element('dt', { text: label }), dd);
	});
	const duration = job && job.totalDurationMs !== undefined && job.totalDurationMs !== null
		? `${job.totalDurationMs} ms` : undefined;
	details.append(element('dt', { text: 'Duration' }), element('dd', { text: formatJobValue(duration) }));
	card.append(details);

	const select = element('button', { text: 'Open status' });
	select.type = 'button';
	select.disabled = jobId === '—';
	select.addEventListener('click', () => onSelect(jobId));
	card.append(select);
	return card;
};

const createJobListForm = (contract, onSelect) => {
	const definition = { method: 'GET', path: '/api/jobs', label: 'Load recent jobs' };
	const operation = getOperation(contract, definition);
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const queryExample = getQueryExample(contract, operation);
	const limit = addField(form, 'Limit', 'limit', {
		type: 'number', min: 1, max: 100, value: queryExample.limit || 50,
	});
	const status = addField(form, 'Status', 'status', { tag: 'select' });
	const type = addField(form, 'Type', 'type', { tag: 'select' });
	[
		[status, 'All statuses', getQueryEnum(contract, definition, 'status')],
		[type, 'All types', getQueryEnum(contract, definition, 'type')],
	].forEach(([select, allLabel, values]) => {
		const all = element('option', { text: allLabel });
		all.value = '';
		select.append(all);
		values.forEach((value) => {
			const option = element('option', { text: value });
			option.value = value;
			select.append(option);
		});
	});

	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const list = element('div', { className: 'form-fields' });
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	form.append(button, list, output);
	let listRequestVersion = 0;
	const invalidateListRequest = () => {
		listRequestVersion += 1;
		list.replaceChildren();
		button.disabled = false;
		output.className = 'response-block request-state';
		output.textContent = 'Filters changed. Submit to load recent jobs.';
	};
	limit.addEventListener('input', invalidateListRequest);
	[status, type].forEach((filter) => filter.addEventListener('change', invalidateListRequest));

	const renderJobs = (jobs) => {
		list.replaceChildren();
		if (!jobs.length) {
			list.append(createEmptyState('No recent jobs found.'));
			return;
		}
		jobs.forEach((job) => list.append(createJobSummary(job, onSelect)));
	};

	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		list.replaceChildren();
		const requestVersion = ++listRequestVersion;
		const query = Object.fromEntries(Object.entries({
			limit: limit.value,
			status: status.value,
			type: type.value,
		}).filter(([, value]) => value !== ''));
		const data = await sendRequest({
			definition,
			path: definition.path,
			query,
			button,
			output,
			isCurrent: () => requestVersion === listRequestVersion,
			formatResponse: ({ summary, status: responseStatus, elapsed }) => (
				`${summary}\nHTTP ${responseStatus} · ${elapsed} ms`
			),
		});
		if (requestVersion === listRequestVersion && data && Array.isArray(data.jobs)) renderJobs(data.jobs);
	});
	return form;
};

const createJobStatusForm = () => {
	const definition = { method: 'GET', path: '/api/jobs/{jobId}', label: 'Get job status' };
	const form = element('form', { className: 'operation-card' });
	form.append(
		element('h3', { text: definition.label }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);
	const pathNames = addPathFields(form, definition.path);
	const jobIdInput = form.elements['path-jobId'];
	const button = element('button', { text: definition.label });
	button.type = 'submit';
	const actions = element('div', { className: 'form-actions' });
	const pollButton = element('button', { className: 'button-ghost', text: 'Pause auto-refresh' });
	pollButton.type = 'button';
	pollButton.hidden = true;
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const statusPanel = element('div');
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Job details' }),
		rawCopyButton,
		rawOutput,
	);
	form.append(button, actions, pollButton, statusPanel, output, rawToggle);

	let statusRequestVersion = 0;
	let actionsEpoch = 0;
	let pollTimer;
	let pollPaused = false;
	let lastFetchedActive = false;

	function schedulePoll() {
		if (!lastFetchedActive || pollPaused) return;
		const version = statusRequestVersion;
		pollTimer = setTimeout(() => {
			pollTimer = undefined;
			if (pollPaused || version !== statusRequestVersion) return;
			Promise.resolve(requestStatus(true)).catch(() => {});
		}, JOB_POLL_INTERVAL_MS);
	}

	const stopPollTimer = () => {
		if (pollTimer !== undefined) {
			clearTimeout(pollTimer);
			pollTimer = undefined;
		}
	};

	const updatePollButton = () => {
		pollButton.hidden = !lastFetchedActive && !pollPaused;
		pollButton.textContent = pollPaused ? 'Resume auto-refresh' : 'Pause auto-refresh';
	};

	const clearStructuredState = () => {
		statusPanel.replaceChildren();
		actions.replaceChildren();
		showResult(rawOutput, '');
		rawCopyButton.hidden = true;
		lastFetchedActive = false;
		stopPollTimer();
		updatePollButton();
	};

	const applyStatus = (data, jobId) => {
		statusPanel.replaceChildren(createJobPanel(data));
		lastRawJson = JSON.stringify(data, null, 2);
		showResult(rawOutput, lastRawJson);
		rawCopyButton.hidden = false;
		renderActions(data, jobId);
		lastFetchedActive = JOB_ACTIVE_STATUSES.includes(data.status);
		stopPollTimer();
		if (lastFetchedActive && !pollPaused) schedulePoll();
		updatePollButton();
	};

	const requestStatus = async (isAutoRefresh) => {
		const jobId = jobIdInput.value.trim();
		if (jobIdInput.value !== jobId) jobIdInput.value = jobId;
		if (!jobId) return undefined;
		const requestVersion = ++statusRequestVersion;
		let pollFailureStatus;
		const data = await sendRequest({
			definition,
			path: fillPath(definition.path, pathNames, form),
			button,
			output,
			isCurrent: () => requestVersion === statusRequestVersion
				&& form.elements['path-jobId'].value.trim() === jobId,
			formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`
				+ (isAutoRefresh ? ' · auto-refresh' : ''),
			captureResponseStatus: (responseStatus) => { pollFailureStatus = responseStatus; },
		});
		if (requestVersion !== statusRequestVersion || form.elements['path-jobId'].value.trim() !== jobId) return data;
		if (data && data.status) {
			applyStatus(data, jobId);
		} else if (!isAutoRefresh) {
			clearStructuredState();
		} else {
			statusRequestVersion += 1;
			stopPollTimer();
			const recoverable = typeof pollFailureStatus !== 'number'
				|| pollFailureStatus >= 500 || pollFailureStatus === 429;
			if (recoverable && lastFetchedActive && !pollPaused) {schedulePoll();} else {
				lastFetchedActive = false;
				updatePollButton();
			}
		}
		return data;
	};

	pollButton.addEventListener('click', () => {
		pollPaused = !pollPaused;
		if (pollPaused) stopPollTimer();
		else schedulePoll();
		updatePollButton();
	});

	jobIdInput.addEventListener('input', () => {
		actionsEpoch += 1;
		jobIdInput.value = jobIdInput.value.trim();
		statusRequestVersion += 1;
		button.disabled = false;
		clearStructuredState();
	});

	const renderActions = (job, jobId) => {
		actions.replaceChildren();
		const failedItems = [...(job.results || []), ...(job.scanResults || [])]
			.some((result) => ['error', 'timeout'].includes(result.status));
		const definitions = [];
		if (['pending', 'processing'].includes(job.status)) {
			definitions.push({
				method: 'POST', path: '/api/jobs/{jobId}/cancel', label: 'Cancel job', confirm: 'Cancel this job?',
			});
		}
		if (['failed', 'timed_out', 'cancelled'].includes(job.status)) {
			definitions.push({
				method: 'POST', path: '/api/jobs/{jobId}/retry', label: 'Retry job', confirm: 'Retry this job?',
			});
		}
		if (job.status !== 'processing' && failedItems) {
			definitions.push({
				method: 'POST', path: '/api/jobs/{jobId}/retry-failed', label: 'Retry failed items',
				confirm: 'Retry failed items for this job?',
			});
		}
		const actionVersion = actionsEpoch;
		definitions.forEach((action) => {
			const actionButton = element('button', { text: action.label });
			actionButton.type = 'button';
			actionButton.className = 'destructive-action';
			actionButton.addEventListener('click', () => sendRequest({
				definition: action,
				path: action.path.replace('{jobId}', encodeURIComponent(jobId)),
				button: actionButton,
				output,
				isCurrent: () => actionVersion === actionsEpoch
					&& form.elements['path-jobId'].value.trim() === jobId,
			}));
			actions.append(actionButton);
		});
	};

	form.addEventListener('submit', (event) => {
		event.preventDefault();
		Promise.resolve(requestStatus(false)).catch(() => {});
	});

	const unsubscribeSse = onSseEvent((type, data) => {
		if (type === 'job-progress' && data && data.jobId) {
			if (jobIdInput && jobIdInput.value.trim() === data.jobId) {
				Promise.resolve(requestStatus(true)).catch(() => {});
			}
		}
	});

	detachActiveViewPoll = () => {
		statusRequestVersion += 1;
		stopPollTimer();
		unsubscribeSse();
	};

	return {
		form,
		stopPollTimer,
		destroy: () => {
			statusRequestVersion += 1;
			stopPollTimer();
			unsubscribeSse();
		},
		selectJob: async (selectedJobId, options = {}) => {
			statusRequestVersion += 1;
			jobIdInput.value = selectedJobId;
			button.disabled = false;
			clearStructuredState();
			if (options && options.autoLoad) {
				if (typeof form.scrollIntoView === 'function') {
					form.scrollIntoView({ behavior: 'smooth' });
				}
				return requestStatus(false);
			}
			output.textContent = 'Job selected. Submit to load its status.';
			if (typeof jobIdInput.focus === 'function') jobIdInput.focus();
			return undefined;
		},
	};
};

const PRESET_SCAN_TYPES = [
	{ id: 'top_gainers', label: 'Top gainers' },
	{ id: 'top_losers', label: 'Top losers' },
	{ id: 'bollinger_scan', label: 'Bollinger bands' },
	{ id: 'volume_breakout_scanner', label: 'Volume breakout' },
	{ id: 'smart_volume_scanner', label: 'Smart volume' },
];

const PRESET_TIMEFRAMES = ['5m', '15m', '1h', '4h', '1D', '1W', '1M'];

const createJobCreateForm = (contract, definition, onJobCreated) => {
	const operation = getOperation(contract, definition);
	const form = element('form', { className: 'operation-card structured-form' });
	form.append(
		element('h3', { text: definition.label || 'Create job' }),
		element('code', { text: `${definition.method} ${definition.path}` }),
	);

	const eaTimeframes = (() => {
		const schema = contract?.components?.schemas?.ExpandedAnalysisRequest?.properties?.timeframe;
		if (schema && Array.isArray(schema.enum) && schema.enum.length) return schema.enum;
		return PRESET_TIMEFRAMES;
	})();

	const msTimeframes = (() => {
		const schema = contract?.components?.schemas?.MarketScannerRequest?.properties?.timeframe;
		if (schema && Array.isArray(schema.enum) && schema.enum.length) return schema.enum;
		return ['15m', '1h', '4h', '1D'];
	})();

	const msScans = (() => {
		const schema = contract?.components?.schemas?.MarketScannerRequest?.properties?.scans;
		if (schema?.items && Array.isArray(schema.items.enum) && schema.items.enum.length) return schema.items.enum;
		return ['top_gainers', 'top_losers', 'volume_breakout_scanner', 'smart_volume_scanner', 'bollinger_scan'];
	})();

	const cbEventsEnum = (() => {
		const schema = contract?.components?.schemas?.CallbackFields?.properties?.callbackEvents;
		if (schema?.items && Array.isArray(schema.items.enum) && schema.items.enum.length) return schema.items.enum;
		return ['completed', 'failed', 'cancelled', 'timed_out', 'processing'];
	})();

	// Job type selector
	const typeSelect = addField(form, 'Job type', 'type', { tag: 'select' });
	[
		{ value: 'expanded-analysis', label: 'Expanded analysis' },
		{ value: 'market-scanner', label: 'Market scanner' },
	].forEach(({ value, label }) => {
		const opt = element('option', { text: label });
		opt.value = value;
		typeSelect.append(opt);
	});
	typeSelect.value = 'expanded-analysis';

	// Shared Timeframe Selector
	const timeframeSelect = addField(form, 'Timeframe', 'timeframe', { tag: 'select' });
	const updateTimeframeOptions = (timeframes, defaultValue) => {
		timeframeSelect.replaceChildren();
		timeframes.forEach((tf) => {
			const opt = element('option', { text: tf });
			opt.value = tf;
			timeframeSelect.append(opt);
		});
		timeframeSelect.value = defaultValue;
	};

	// Type containers
	const eaContainer = element('div', { className: 'job-type-container' });
	const msContainer = element('div', { className: 'job-type-container' });
	msContainer.hidden = true;

	// --- Expanded Analysis fields ---
	const symbolsInput = addField(eaContainer, 'Symbols (EXCHANGE:SYMBOL, one per line)', 'symbols', {
		tag: 'textarea',
		rows: 3,
		placeholder: 'BINANCE:BTCUSDT\nNASDAQ:NVDA',
		value: 'BINANCE:BTCUSDT',
	});
	const symbolsFeedback = element('div', { className: 'field-feedback' });
	eaContainer.append(symbolsFeedback);

	// Shared MTF checkbox element
	const mtfLabel = element('label', { className: 'checkbox-label' });
	const mtfCheckbox = element('input', { type: 'checkbox' });
	mtfCheckbox.name = 'includeMultiTimeframe';
	const mtfSpan = element('span', { text: 'Include multi-timeframe analysis' });
	mtfLabel.append(mtfCheckbox, mtfSpan);
	eaContainer.append(mtfLabel);

	// --- Market Scanner fields ---
	const msExchangeInput = addField(msContainer, 'Exchange', 'exchange', {
		placeholder: 'BINANCE',
		value: 'BINANCE',
	});

	const scansFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	scansFieldset.append(element('legend', { text: 'Scans' }));
	const scanInputs = [];
	const initialCheckedScans = ['top_gainers', 'top_losers', 'volume_breakout_scanner'];
	msScans.forEach((scan) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `scan_${scan}`;
		cb.value = scan;
		cb.checked = initialCheckedScans.includes(scan);
		const def = PRESET_SCAN_TYPES.find((s) => s.id === scan);
		label.append(cb, element('span', { text: def ? def.label : scan.replace(/_/g, ' ') }));
		scansFieldset.append(label);
		scanInputs.push(cb);
	});
	msContainer.append(scansFieldset);

	const msLimitInput = addField(msContainer, 'Scan limit (1-20)', 'limit', {
		type: 'number',
		min: 1,
		max: 20,
		value: 5,
	});
	const clampLimit = () => {
		const val = parseInt(msLimitInput.value, 10);
		if (Number.isFinite(val)) {
			msLimitInput.value = Math.max(1, Math.min(20, val));
		}
	};
	msLimitInput.addEventListener('input', clampLimit);
	msLimitInput.addEventListener('change', clampLimit);

	const msBbwInput = addField(msContainer, 'BBW threshold', 'bbw_threshold', {
		type: 'number',
		step: '0.01',
		min: 0,
		value: 0.05,
	});

	const msFlags = element('div', { className: 'badge-row' });
	const msRankedCheckbox = addField(msFlags, 'Ranked results', 'ranked', {
		type: 'checkbox',
		checked: true,
	});
	msContainer.append(msFlags);

	form.append(eaContainer, msContainer);

	// --- Advanced Section ---
	const advancedDetails = element('details', { className: 'raw-status' });
	advancedDetails.append(element('summary', { text: 'Advanced options' }));

	const channelsFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	channelsFieldset.append(element('legend', { text: 'Notification channels (optional)' }));
	const channelInputs = [];
	['telegram', 'whatsapp', 'discord'].forEach((ch) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `channel_${ch}`;
		cb.value = ch;
		label.append(cb, element('span', { text: ch.charAt(0).toUpperCase() + ch.slice(1) }));
		channelsFieldset.append(label);
		channelInputs.push(cb);
	});
	advancedDetails.append(channelsFieldset);

	const tgChatInput = addField(advancedDetails, 'Telegram Chat ID (optional)', 'telegramChatId', {
		placeholder: 'e.g. -1001234567890',
	});
	const waChatInput = addField(advancedDetails, 'WhatsApp Chat ID (optional)', 'whatsappChatId', {
		placeholder: 'e.g. 1234567890@c.us',
	});

	const cbUrlInput = addField(advancedDetails, 'Callback URL (optional)', 'callbackUrl', {
		placeholder: 'https://myapp.example.com/job-done',
	});
	const cbSecretInput = addField(advancedDetails, 'Callback secret (optional)', 'callbackSecret', {
		placeholder: 'shared-secret',
	});
	const cbEventsFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	cbEventsFieldset.append(element('legend', { text: 'Callback events' }));
	const cbEventInputs = [];
	const defaultCbEvents = ['completed', 'failed', 'cancelled', 'timed_out'];
	cbEventsEnum.forEach((evt) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `callback_event_${evt}`;
		cb.value = evt;
		cb.checked = defaultCbEvents.includes(evt);
		label.append(cb, element('span', { text: evt }));
		cbEventsFieldset.append(label);
		cbEventInputs.push(cb);
	});
	advancedDetails.append(cbEventsFieldset);

	const timeoutMsInput = addField(advancedDetails, 'Timeout ms (optional)', 'timeoutMs', {
		type: 'number',
		min: 1000,
		max: 600000,
		step: 1000,
		placeholder: '300000',
	});

	addObjectField(advancedDetails, 'Request options', 'body', {}, contract, getBodySchema(contract, operation));
	form.append(advancedDetails);

	// Actions, output, and raw response
	const button = element('button', { text: definition.label || 'Create job' });
	button.type = 'submit';
	const retryButton = element('button', { className: 'button-ghost', text: 'Retry submission' });
	retryButton.type = 'button';
	retryButton.hidden = true;
	const formActions = element('div', { className: 'form-actions' });
	formActions.append(button, retryButton);

	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Response details' }),
		rawCopyButton,
		rawOutput,
	);
	form.append(formActions, output, rawToggle);

	// Validation
	const validateSymbols = () => {
		const text = (symbolsInput.value || '').trim();
		if (!text) {
			const msg = 'At least one symbol is required.';
			symbolsFeedback.textContent = msg;
			symbolsFeedback.className = 'field-feedback error';
			return msg;
		}
		const symbols = text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
		if (!symbols.length) {
			const msg = 'At least one symbol is required.';
			symbolsFeedback.textContent = msg;
			symbolsFeedback.className = 'field-feedback error';
			return msg;
		}
		const invalid = symbols.filter((s) => !SYMBOL_PATTERN.test(s));
		if (invalid.length > 0) {
			const msg = `Malformed symbol(s): ${invalid.join(', ')}. Expected EXCHANGE:SYMBOL format (e.g. BINANCE:BTCUSDT).`;
			symbolsFeedback.textContent = msg;
			symbolsFeedback.className = 'field-feedback error';
			return msg;
		}
		symbolsFeedback.textContent = '';
		symbolsFeedback.className = 'field-feedback';
		return null;
	};

	symbolsInput.addEventListener('input', validateSymbols);

	// Type switching
	const updateTypeView = () => {
		const isEA = typeSelect.value === 'expanded-analysis';
		eaContainer.hidden = !isEA;
		msContainer.hidden = isEA;
		if (isEA) {
			updateTimeframeOptions(eaTimeframes, '1D');
			eaContainer.append(mtfLabel);
			mtfSpan.textContent = 'Include multi-timeframe analysis';
			mtfCheckbox.checked = false;
			validateSymbols();
		} else {
			updateTimeframeOptions(msTimeframes, '4h');
			msFlags.append(mtfLabel);
			mtfSpan.textContent = 'Include multi-timeframe';
			mtfCheckbox.checked = true;
			symbolsFeedback.textContent = '';
			symbolsFeedback.className = 'field-feedback';
		}
	};

	// Payload builder & sync
	const buildPayload = () => {
		const selectedType = typeSelect.value;
		const payload = { type: selectedType };

		if (selectedType === 'expanded-analysis') {
			const text = (symbolsInput.value || '').trim();
			const symbols = text ? text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) : [];
			payload.symbols = symbols;
			payload.timeframe = timeframeSelect.value || '1D';
			if (mtfCheckbox.checked) payload.includeMultiTimeframe = true;
		} else if (selectedType === 'market-scanner') {
			payload.exchange = (msExchangeInput.value || '').trim() || 'BINANCE';
			payload.timeframe = timeframeSelect.value || '4h';
			const selectedScans = scanInputs.filter((cb) => cb.checked).map((cb) => cb.value);
			payload.scans = selectedScans.length ? selectedScans : ['top_gainers', 'top_losers', 'volume_breakout_scanner'];
			clampLimit();
			const rawLimit = parseInt(msLimitInput.value, 10);
			payload.limit = Number.isFinite(rawLimit) ? rawLimit : 5;
			const bbw = parseFloat(msBbwInput.value);
			if (Number.isFinite(bbw)) payload.bbw_threshold = bbw;
			if (msRankedCheckbox.checked) payload.ranked = true;
			if (mtfCheckbox.checked) payload.includeMultiTimeframe = true;
		}

		const selectedChannels = channelInputs.filter((cb) => cb.checked).map((cb) => cb.value);
		if (selectedChannels.length > 0) payload.channels = selectedChannels;
		const tgChat = (tgChatInput.value || '').trim();
		if (tgChat) payload.telegramChatId = tgChat;
		const waChat = (waChatInput.value || '').trim();
		if (waChat) payload.whatsappChatId = waChat;

		const cbUrl = (cbUrlInput.value || '').trim();
		if (cbUrl) {
			payload.callbackUrl = cbUrl;
			const cbSecret = (cbSecretInput.value || '').trim();
			if (cbSecret) payload.callbackSecret = cbSecret;
			const selectedEvents = cbEventInputs.filter((cb) => cb.checked).map((cb) => cb.value);
			if (selectedEvents.length > 0) payload.callbackEvents = selectedEvents;
		}
		const timeoutVal = parseInt(timeoutMsInput.value, 10);
		if (Number.isFinite(timeoutVal) && timeoutVal > 0) payload.timeoutMs = timeoutVal;

		return payload;
	};

	let isAdvancedDirty = false;
	const syncBody = () => {
		if (isAdvancedDirty || !form.elements.body) return undefined;
		const payload = buildPayload();
		form.elements.body.value = JSON.stringify(payload, null, 2);
		return payload;
	};

	typeSelect.addEventListener('change', () => {
		updateTypeView();
		isAdvancedDirty = false;
		syncBody();
	});

	const structuredInputs = [
		symbolsInput, mtfCheckbox, timeframeSelect,
		msExchangeInput, msLimitInput, msBbwInput, msRankedCheckbox,
		...scanInputs, ...channelInputs, tgChatInput, waChatInput,
		cbUrlInput, cbSecretInput, ...cbEventInputs, timeoutMsInput,
	];
	structuredInputs.forEach((input) => {
		input.addEventListener('input', () => {
			isAdvancedDirty = false;
			syncBody();
		});
		input.addEventListener('change', () => {
			isAdvancedDirty = false;
			syncBody();
		});
	});
	if (form.elements.body) {
		form.elements.body.addEventListener('input', () => {
			isAdvancedDirty = true;
		});
	}

	updateTypeView();
	syncBody();

	// Submission & retry
	let lastIdempotencyKey = null;
	let sameKeyRetryAllowed = false;
	let submitInProgress = false;

	const doSubmit = async (idempotencyKey) => {
		if (submitInProgress) return;
		if (!isAdvancedDirty && typeSelect.value === 'expanded-analysis') {
			const err = validateSymbols();
			if (err) {
				showError(output, err);
				return;
			}
		}

		let body;
		try {
			const bodyInput = form.elements.body;
			body = isAdvancedDirty && bodyInput ? parseJson(bodyInput.value, 'Request body') : buildPayload();
		} catch (error) {
			showError(output, error.message);
			return;
		}

		lastIdempotencyKey = idempotencyKey;
		sameKeyRetryAllowed = false;
		retryButton.hidden = true;
		lastRawJson = '';
		showResult(rawOutput, '');
		rawCopyButton.hidden = true;
		submitInProgress = true;

		let pollFailureStatus;
		let responseData;
		const headers = { 'idempotency-key': idempotencyKey };
		try {
			const data = await sendRequest({
				definition,
				path: definition.path,
				headers,
				body,
				button,
				output,
				captureResponseStatus: (responseStatus) => { pollFailureStatus = responseStatus; },
				captureResponseData: (parsedData) => { responseData = parsedData; },
				formatResponse: ({ summary, status: responseStatus, elapsed }) => (
					`${summary}\nHTTP ${responseStatus} · ${elapsed} ms`
				),
			});

			const effectiveData = data || responseData;
			if (effectiveData) {
				lastRawJson = JSON.stringify(effectiveData, null, 2);
				showResult(rawOutput, lastRawJson);
				rawCopyButton.hidden = false;
			}

			const isAcceptanceUnknown = pollFailureStatus === 503
				&& responseData
				&& responseData.code === 'JOB_QUEUE_ACCEPTANCE_UNKNOWN'
				&& responseData.jobId;

			if (effectiveData && effectiveData.jobId && ((!pollFailureStatus || pollFailureStatus < 400) || isAcceptanceUnknown)) {
				if (typeof onJobCreated === 'function') {
					await onJobCreated(effectiveData.jobId);
				}
			}

			if (!data || (pollFailureStatus && pollFailureStatus >= 400)) {
				sameKeyRetryAllowed = canRetryWithSameIdempotencyKey(pollFailureStatus);
				retryButton.hidden = !sameKeyRetryAllowed;
			}
		} catch (error) {
			showError(output, error.message);
			sameKeyRetryAllowed = true;
			retryButton.hidden = false;
		} finally {
			submitInProgress = false;
		}
	};

	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		const freshKey = createIdempotencyKey();
		await doSubmit(freshKey);
	});

	retryButton.addEventListener('click', async () => {
		if (lastIdempotencyKey && sameKeyRetryAllowed) {
			await doSubmit(lastIdempotencyKey);
		}
	});

	return form;
};

const canPerformMutation = () => !authState.enabled
	|| (Boolean(authState.user) && window.CabrosAdminRequest.canAccess({ requiredRole: 'admin.operator' }, authState.role));

const createPresetSummary = (preset, { onEdit, onRun, onDelete }) => {
	const card = element('article', { className: 'operation-card preset-card' });
	const id = String(preset && preset.id || '—');
	const name = String(preset && preset.name || 'Unnamed preset');

	const header = element('div', { className: 'preset-card-header' });
	const titleHeading = element('h3');
	titleHeading.append(element('span', { text: name }));
	const monoId = element('span', { className: 'mono-line' });
	monoId.append(
		element('code', { text: id }),
		createCopyButton(id, 'Copy ID'),
	);
	header.append(titleHeading, monoId);
	card.append(header);

	const summaryLine = element('p', {
		className: 'job-meta',
		text: `${preset.exchange || 'BINANCE'} · ${preset.timeframe || '4h'} · Limit ${preset.limit || 5}`,
	});
	card.append(summaryLine);

	const chips = element('div', { className: 'chip-grid' });
	(Array.isArray(preset.scans) ? preset.scans : []).forEach((scan) => {
		chips.append(element('span', { className: 'capability-chip', text: scan }));
	});

	if (preset.schedule && preset.schedule.enabled !== false && (preset.schedule.cadence || preset.schedule.cadenceMs)) {
		const cadence = preset.schedule.cadence || `${Math.round(preset.schedule.cadenceMs / 60000)}m`;
		chips.append(element('span', { className: 'status-badge status-active', text: `Schedule: ${cadence}` }));
	}

	if (preset.ranked) {
		chips.append(element('span', { className: 'status-badge status-ready', text: 'Ranked' }));
	}
	if (preset.includeMultiTimeframe) {
		chips.append(element('span', { className: 'status-badge status-ready', text: 'MTF' }));
	}
	if (preset.bbwThreshold !== undefined && preset.bbwThreshold !== null) {
		chips.append(element('span', { className: 'capability-chip', text: `BBW: ${preset.bbwThreshold}` }));
	}
	if (chips.children.length) card.append(chips);

	if (preset.lastRunAt || preset.lastStatus) {
		const dl = element('dl', { className: 'status-detail-list' });
		if (preset.lastStatus) {
			dl.append(element('dt', { text: 'Last status' }), element('dd', { text: preset.lastStatus }));
		}
		if (preset.lastRunAt) {
			const dd = element('dd');
			dd.append(createTimestamp(preset.lastRunAt));
			dl.append(element('dt', { text: 'Last run' }), dd);
		}
		card.append(dl);
	}

	const actions = element('div', { className: 'preset-actions' });
	const runBtn = element('button', { text: 'Run', className: 'button-primary' });
	runBtn.type = 'button';
	runBtn.setAttribute('aria-label', `Run preset ${name}`);
	const editBtn = element('button', { text: 'Edit' });
	editBtn.type = 'button';
	editBtn.setAttribute('aria-label', `Edit preset ${name}`);
	const deleteBtn = element('button', { text: 'Delete', className: 'destructive-action' });
	deleteBtn.type = 'button';
	deleteBtn.setAttribute('aria-label', `Delete preset ${name}`);

	const isOperator = canPerformMutation();
	if (!isOperator) {
		runBtn.disabled = true;
		runBtn.title = 'Requires admin.operator role';
		editBtn.disabled = true;
		editBtn.title = 'Requires admin.operator role';
		deleteBtn.disabled = true;
		deleteBtn.title = 'Requires admin.operator role';
	}

	const resultHost = element('div');
	const output = element('div', { className: 'response-block', text: '' });
	output.hidden = true;
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.hidden = true;
	rawToggle.append(element('summary', { text: 'Run details' }), rawCopyButton, rawOutput);

	runBtn.addEventListener('click', () => {
		onRun(preset, runBtn, card, output, resultHost, rawToggle, rawOutput, rawCopyButton, (rawJson) => {
			lastRawJson = rawJson;
		});
	});
	editBtn.addEventListener('click', () => {
		onEdit(preset);
	});
	deleteBtn.addEventListener('click', () => {
		onDelete(preset, deleteBtn, card);
	});

	actions.append(runBtn, editBtn, deleteBtn);
	card.append(actions, resultHost, output, rawToggle);

	return card;
};

const createPresetListForm = (contract, { onEdit, onStorageUpdate }) => {
	const definition = { method: 'GET', path: '/api/scanner-presets', label: 'Load presets' };
	const form = element('form', { className: 'operation-card preset-list-panel' });

	const titleRow = element('div', { className: 'section-heading' });
	const title = element('h3', { text: 'Scanner presets' });
	const storageBadge = element('span', { className: 'status-badge status-unknown', text: 'Storage: checking…' });
	titleRow.append(title, storageBadge);
	const route = element('code', { text: `${definition.method} ${definition.path}` });
	form.append(titleRow, route);

	const updateStorageBadge = (storage) => {
		if (!storage || typeof storage !== 'object') return;
		const mode = String(storage.mode || 'unknown');
		const backend = String(storage.backend || 'unknown');
		const isDurable = mode.toLowerCase() === 'durable';
		storageBadge.className = `status-badge ${isDurable ? 'status-ready' : 'status-disabled'}`;
		storageBadge.textContent = `${displayLabel(mode)} · ${displayLabel(backend)}`;
	};

	const button = element('button', { text: definition.label });
	button.type = 'submit';

	const listContainer = element('div', { className: 'form-fields preset-list' });
	const output = element('div', { className: 'response-block', text: 'No request sent.' });

	let lastListRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastListRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.hidden = true;
	rawToggle.append(element('summary', { text: 'Presets details' }), rawCopyButton, rawOutput);

	form.append(button, listContainer, output, rawToggle);

	const onRunPreset = async (preset, runBtn, card, cardOutput, cardResultHost, cardRawToggle, cardRawOutput, cardRawCopy, setRawJson) => {
		const runDef = {
			method: 'POST',
			path: '/api/scanner-presets/{id}/run',
			label: 'Run preset',
			confirm: 'Run this scanner preset?',
			requiredRole: 'admin.operator',
		};
		cardResultHost.replaceChildren();
		setRawJson('');
		cardRawToggle.hidden = true;
		cardOutput.hidden = false;
		cardOutput.className = 'response-block request-state';
		cardOutput.textContent = 'Running scanner preset…';
		try {
			const data = await sendRequest({
				definition: runDef,
				path: `/api/scanner-presets/${encodeURIComponent(preset.id)}/run`,
				query: { dryRun: false },
				button: runBtn,
				output: cardOutput,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (!data) {
				cardOutput.hidden = true;
				return;
			}
			if (data.storage) {
				updateStorageBadge(data.storage);
				if (typeof onStorageUpdate === 'function') onStorageUpdate(data.storage);
			}
			const rawJson = JSON.stringify(data, null, 2);
			setRawJson(rawJson);
			showResult(cardRawOutput, rawJson);
			cardRawCopy.hidden = false;
			cardRawToggle.hidden = false;
			const rendered = analysisReportResult(data);
			cardResultHost.replaceChildren(...(rendered ? [rendered] : []));
		} catch (error) {
			showError(cardOutput, error.message);
		}
	};

	const onDeletePreset = async (preset, deleteBtn, card) => {
		const deleteDef = {
			method: 'DELETE',
			path: '/api/scanner-presets/{id}',
			label: 'Delete preset',
			confirm: 'Delete this scanner preset?',
			requiredRole: 'admin.operator',
		};
		try {
			const data = await sendRequest({
				definition: deleteDef,
				path: `/api/scanner-presets/${encodeURIComponent(preset.id)}`,
				button: deleteBtn,
				output,
			});
			if (data && data.success) {
				card.remove();
				if (data.storage) {
					updateStorageBadge(data.storage);
					if (typeof onStorageUpdate === 'function') onStorageUpdate(data.storage);
				}
				await loadPresets();
			}
		} catch (error) {
			showError(output, error.message);
		}
	};

	const loadPresets = async () => {
		listContainer.replaceChildren(element('div', { className: 'loading-state', text: 'Loading presets…' }));
		rawToggle.hidden = true;
		try {
			const data = await sendRequest({
				definition,
				path: definition.path,
				button,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (!data) {
				listContainer.replaceChildren();
				return;
			}
			if (data.storage) {
				updateStorageBadge(data.storage);
				if (typeof onStorageUpdate === 'function') onStorageUpdate(data.storage);
			}
			lastListRawJson = JSON.stringify(data, null, 2);
			showResult(rawOutput, lastListRawJson);
			rawCopyButton.hidden = false;
			rawToggle.hidden = false;

			const presets = Array.isArray(data.presets) ? data.presets : [];
			listContainer.replaceChildren();
			if (!presets.length) {
				listContainer.append(createEmptyState('No scanner presets found.'));
				return;
			}
			presets.forEach((preset) => {
				const card = createPresetSummary(preset, {
					onEdit,
					onRun: onRunPreset,
					onDelete: onDeletePreset,
				});
				listContainer.append(card);
			});
		} catch (error) {
			showError(output, error.message);
		}
	};

	form.refresh = () => loadPresets();
	form.updateStorage = (storage) => updateStorageBadge(storage);

	form.addEventListener('submit', (event) => {
		event.preventDefault();
		Promise.resolve(loadPresets()).catch(() => {});
	});

	return form;
};

const addPresetStructuredFields = (form, contract, operation) => {
	const bodyExample = getBodyExample(contract, operation) || {};
	let isAdvancedDirty = false;

	const nameInput = addField(form, 'Preset name', 'name', {
		required: true,
		placeholder: 'e.g. Daily Momentum',
		value: bodyExample.name || '',
	});

	const exchangeInput = addField(form, 'Exchange', 'exchange', {
		placeholder: 'BINANCE',
		value: bodyExample.exchange || 'BINANCE',
	});

	const timeframeSelect = addField(form, 'Timeframe', 'timeframe', { tag: 'select' });
	PRESET_TIMEFRAMES.forEach((tf) => {
		const option = element('option', { text: tf });
		option.value = tf;
		if (tf === (bodyExample.timeframe || '4h')) option.selected = true;
		timeframeSelect.append(option);
	});
	timeframeSelect.value = bodyExample.timeframe || '4h';

	const scansFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	scansFieldset.append(element('legend', { text: 'Scan types' }));
	const initialScans = Array.isArray(bodyExample.scans) && bodyExample.scans.length
		? bodyExample.scans
		: ['top_gainers', 'top_losers', 'volume_breakout_scanner'];
	const scanInputs = [];
	PRESET_SCAN_TYPES.forEach((scan) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `scan_${scan.id}`;
		cb.value = scan.id;
		cb.checked = initialScans.includes(scan.id);
		label.append(cb, element('span', { text: scan.label }));
		scansFieldset.append(label);
		scanInputs.push(cb);
	});
	form.presetScanInputs = scanInputs;
	form.append(scansFieldset);

	const limitInput = addField(form, 'Scan limit', 'limit', {
		type: 'number',
		min: 1,
		max: 20,
		value: bodyExample.limit || 5,
	});
	limitInput.addEventListener('change', () => {
		const val = parseInt(limitInput.value, 10);
		if (Number.isFinite(val)) {
			limitInput.value = Math.max(1, Math.min(20, val));
		}
	});

	const bbwInput = addField(form, 'BBW threshold', 'bbwThreshold', {
		type: 'number',
		step: '0.01',
		min: 0,
		placeholder: '0.05',
		value: bodyExample.bbwThreshold !== undefined && bodyExample.bbwThreshold !== null ? bodyExample.bbwThreshold : '',
	});

	const flagsRow = element('div', { className: 'badge-row' });
	const rankedLabel = element('label', { className: 'checkbox-label' });
	const rankedCb = element('input', { type: 'checkbox' });
	rankedCb.name = 'ranked';
	rankedCb.checked = Boolean(bodyExample.ranked);
	rankedLabel.append(rankedCb, element('span', { text: 'Ranked results' }));

	const mtfLabel = element('label', { className: 'checkbox-label' });
	const mtfCb = element('input', { type: 'checkbox' });
	mtfCb.name = 'includeMultiTimeframe';
	mtfCb.checked = Boolean(bodyExample.includeMultiTimeframe);
	mtfLabel.append(mtfCb, element('span', { text: 'Include multi-timeframe' }));
	flagsRow.append(rankedLabel, mtfLabel);
	form.append(flagsRow);

	const scheduleInput = addField(form, 'Schedule cadence (optional)', 'schedule', {
		placeholder: 'e.g. 1h, 4h, 1d',
		value: (bodyExample.schedule && (bodyExample.schedule.cadence || (bodyExample.schedule.cadenceMs && `${Math.round(bodyExample.schedule.cadenceMs / 60000)}m`))) || '',
	});

	const advancedDetails = element('details', { className: 'raw-status' });
	advancedDetails.append(element('summary', { text: 'All request options' }));
	addObjectField(advancedDetails, 'Request options', 'body', bodyExample, contract, getBodySchema(contract, operation));
	form.append(advancedDetails);

	const syncBody = () => {
		if (isAdvancedDirty) return undefined;
		const name = (nameInput.value || '').trim();
		const exchange = (exchangeInput.value || '').trim() || 'BINANCE';
		const timeframe = timeframeSelect.value || '4h';
		const rawLimit = parseInt(limitInput.value, 10);
		const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(20, rawLimit)) : 5;
		const selectedScans = scanInputs.filter((cb) => cb.checked).map((cb) => cb.value);
		const bbw = parseFloat(bbwInput.value);
		const ranked = Boolean(rankedCb.checked);
		const includeMultiTimeframe = Boolean(mtfCb.checked);
		const schedule = (scheduleInput.value || '').trim();

		const payload = {
			name,
			exchange,
			timeframe,
			scans: selectedScans.length ? selectedScans : ['top_gainers', 'top_losers', 'volume_breakout_scanner'],
			limit,
		};
		if (Number.isFinite(bbw)) payload.bbwThreshold = bbw;
		if (ranked) payload.ranked = true;
		if (includeMultiTimeframe) payload.includeMultiTimeframe = true;
		if (schedule) payload.schedule = { enabled: true, cadence: schedule };

		if (form.elements.body) {
			form.elements.body.value = JSON.stringify(payload, null, 2);
		}
		return payload;
	};

	[nameInput, exchangeInput, limitInput, bbwInput, scheduleInput].forEach((input) => {
		input.addEventListener('input', () => {
			isAdvancedDirty = false;
			syncBody();
		});
	});
	[timeframeSelect, rankedCb, mtfCb, ...scanInputs].forEach((input) => {
		input.addEventListener('change', () => {
			isAdvancedDirty = false;
			syncBody();
		});
	});

	if (form.elements.body) {
		form.elements.body.addEventListener('input', () => {
			isAdvancedDirty = true;
		});
	}

	form.populatePreset = (preset) => {
		isAdvancedDirty = false;
		if (form.elements['path-id'] && preset.id) {
			form.elements['path-id'].value = preset.id;
		}
		nameInput.value = preset.name || '';
		exchangeInput.value = preset.exchange || 'BINANCE';
		timeframeSelect.value = preset.timeframe || '4h';
		limitInput.value = preset.limit || 5;
		bbwInput.value = preset.bbwThreshold !== undefined && preset.bbwThreshold !== null ? preset.bbwThreshold : '';
		rankedCb.checked = Boolean(preset.ranked);
		mtfCb.checked = Boolean(preset.includeMultiTimeframe);
		scheduleInput.value = (preset.schedule && (preset.schedule.cadence || (preset.schedule.cadenceMs && `${Math.round(preset.schedule.cadenceMs / 60000)}m`))) || '';
		const targetScans = Array.isArray(preset.scans) ? preset.scans : [];
		scanInputs.forEach((cb) => {
			cb.checked = targetScans.includes(cb.value);
		});
		syncBody();
	};

	syncBody();
};

const createSubscriberSummary = (subscriber, { onEdit, onTest, onDelete }) => {
	const card = element('div', { className: 'operation-card subscriber-card' });
	const header = element('div', { className: 'preset-card-header' });
	const title = element('h4', { text: subscriber.url || 'Unnamed subscriber' });
	const isEnabled = subscriber.enabled !== false;
	const statusBadge = element('span', {
		className: `status-badge ${isEnabled ? 'status-ready' : 'status-disabled'}`,
		text: isEnabled ? 'Active' : 'Disabled',
	});
	header.append(title, statusBadge);
	card.append(header);

	if (subscriber.description) {
		card.append(element('p', { className: 'job-meta', text: subscriber.description }));
	}

	const chips = element('div', { className: 'chip-grid' });
	if (subscriber.hasSecret) {
		chips.append(element('span', { className: 'status-badge status-ready', text: 'HMAC Signed' }));
	}
	if (subscriber.filter && typeof subscriber.filter === 'object') {
		if (Array.isArray(subscriber.filter.symbols) && subscriber.filter.symbols.length) {
			chips.append(element('span', {
				className: 'capability-chip',
				text: `Symbols: ${subscriber.filter.symbols.join(', ')}`,
			}));
		}
		if (Array.isArray(subscriber.filter.sources) && subscriber.filter.sources.length) {
			chips.append(element('span', {
				className: 'capability-chip',
				text: `Sources: ${subscriber.filter.sources.join(', ')}`,
			}));
		}
	}
	if (chips.children.length) card.append(chips);

	if (subscriber.lastDeliveryAt || subscriber.lastDeliveryStatus) {
		const dl = element('dl', { className: 'status-detail-list' });
		if (subscriber.lastDeliveryStatus) {
			dl.append(element('dt', { text: 'Last delivery status' }), element('dd', { text: subscriber.lastDeliveryStatus }));
		}
		if (subscriber.lastDeliveryAt) {
			const dd = element('dd');
			dd.append(createTimestamp(subscriber.lastDeliveryAt));
			dl.append(element('dt', { text: 'Last delivery' }), dd);
		}
		card.append(dl);
	}

	const actions = element('div', { className: 'preset-actions' });
	const testBtn = element('button', { text: 'Test Ping', className: 'button-primary' });
	testBtn.type = 'button';
	testBtn.setAttribute('aria-label', `Test subscriber ping ${subscriber.id}`);
	const editBtn = element('button', { text: 'Edit' });
	editBtn.type = 'button';
	editBtn.setAttribute('aria-label', `Edit subscriber ${subscriber.id}`);
	const deleteBtn = element('button', { text: 'Delete', className: 'destructive-action' });
	deleteBtn.type = 'button';
	deleteBtn.setAttribute('aria-label', `Delete subscriber ${subscriber.id}`);

	const isOperator = canPerformMutation();
	if (!isOperator) {
		testBtn.disabled = true;
		testBtn.title = 'Requires admin.operator role';
		editBtn.disabled = true;
		editBtn.title = 'Requires admin.operator role';
		deleteBtn.disabled = true;
		deleteBtn.title = 'Requires admin.operator role';
	}

	const output = element('div', { className: 'response-block', text: '' });
	output.hidden = true;
	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.hidden = true;
	rawToggle.append(element('summary', { text: 'Test details' }), rawCopyButton, rawOutput);

	testBtn.addEventListener('click', () => {
		onTest(subscriber, testBtn, card, output, rawToggle, rawOutput, rawCopyButton, (rawJson) => {
			lastRawJson = rawJson;
		});
	});
	editBtn.addEventListener('click', () => {
		onEdit(subscriber);
	});
	deleteBtn.addEventListener('click', () => {
		onDelete(subscriber, deleteBtn, card);
	});

	actions.append(testBtn, editBtn, deleteBtn);
	card.append(actions, output, rawToggle);

	return card;
};

const createSubscriberListForm = (contract, { onEdit, onStorageUpdate }) => {
	const definition = { method: 'GET', path: '/api/alert-subscribers', label: 'Load subscribers' };
	const form = element('form', { className: 'operation-card subscriber-list-panel' });

	const titleRow = element('div', { className: 'section-heading' });
	const title = element('h3', { text: 'Alert subscribers' });
	const storageBadge = element('span', { className: 'status-badge status-unknown', text: 'Storage: checking…' });
	titleRow.append(title, storageBadge);
	const route = element('code', { text: `${definition.method} ${definition.path}` });
	form.append(titleRow, route);

	const updateStorageBadge = (storage) => {
		if (!storage || typeof storage !== 'object') return;
		const mode = String(storage.mode || 'unknown');
		const backend = String(storage.backend || 'unknown');
		const isDurable = mode.toLowerCase() === 'durable';
		storageBadge.className = `status-badge ${isDurable ? 'status-ready' : 'status-disabled'}`;
		storageBadge.textContent = `${displayLabel(mode)} · ${displayLabel(backend)}`;
	};

	const button = element('button', { text: definition.label });
	button.type = 'submit';

	const listContainer = element('div', { className: 'form-fields subscriber-list' });
	const output = element('div', { className: 'response-block', text: 'No request sent.' });

	let lastListRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastListRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.hidden = true;
	rawToggle.append(element('summary', { text: 'Subscribers details' }), rawCopyButton, rawOutput);

	form.append(button, listContainer, output, rawToggle);

	const onTestSubscriber = async (subscriber, testBtn, card, cardOutput, cardRawToggle, cardRawOutput, cardRawCopy, setRawJson) => {
		const testDef = {
			method: 'POST',
			path: '/api/alert-subscribers/{id}/test',
			label: 'Test subscriber ping',
			confirm: 'Send test webhook ping to this subscriber?',
			requiredRole: 'admin.operator',
		};
		setRawJson('');
		cardRawToggle.hidden = true;
		cardOutput.hidden = false;
		cardOutput.className = 'response-block request-state';
		cardOutput.textContent = 'Sending test ping…';
		try {
			const data = await sendRequest({
				definition: testDef,
				path: `/api/alert-subscribers/${encodeURIComponent(subscriber.id)}/test`,
				button: testBtn,
				output: cardOutput,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (!data) {
				cardOutput.hidden = true;
				return;
			}
			const rawJson = JSON.stringify(data, null, 2);
			setRawJson(rawJson);
			showResult(cardRawOutput, rawJson);
			cardRawCopy.hidden = false;
			cardRawToggle.hidden = false;
		} catch (error) {
			showError(cardOutput, error.message);
		}
	};

	const onDeleteSubscriber = async (subscriber, deleteBtn, card) => {
		const deleteDef = {
			method: 'DELETE',
			path: '/api/alert-subscribers/{id}',
			label: 'Delete subscriber',
			confirm: 'Delete this alert subscriber webhook?',
			requiredRole: 'admin.operator',
		};
		try {
			const data = await sendRequest({
				definition: deleteDef,
				path: `/api/alert-subscribers/${encodeURIComponent(subscriber.id)}`,
				button: deleteBtn,
				output,
			});
			if (data && data.success) {
				card.remove();
				if (data.storage) {
					updateStorageBadge(data.storage);
					if (typeof onStorageUpdate === 'function') onStorageUpdate(data.storage);
				}
				await loadSubscribers();
			}
		} catch (error) {
			showError(output, error.message);
		}
	};

	const loadSubscribers = async () => {
		listContainer.replaceChildren(element('div', { className: 'loading-state', text: 'Loading subscribers…' }));
		rawToggle.hidden = true;
		try {
			const data = await sendRequest({
				definition,
				path: definition.path,
				button,
				output,
				formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
			});
			if (!data) {
				listContainer.replaceChildren();
				return;
			}
			if (data.storage) {
				updateStorageBadge(data.storage);
				if (typeof onStorageUpdate === 'function') onStorageUpdate(data.storage);
			}
			lastListRawJson = JSON.stringify(data, null, 2);
			showResult(rawOutput, lastListRawJson);
			rawCopyButton.hidden = false;
			rawToggle.hidden = false;

			const subscribers = Array.isArray(data.subscribers) ? data.subscribers : [];
			listContainer.replaceChildren();
			if (!subscribers.length) {
				listContainer.append(createEmptyState('No alert subscribers found.'));
				return;
			}
			subscribers.forEach((subscriber) => {
				const card = createSubscriberSummary(subscriber, {
					onEdit,
					onTest: onTestSubscriber,
					onDelete: onDeleteSubscriber,
				});
				listContainer.append(card);
			});
		} catch (error) {
			showError(output, error.message);
		}
	};

	form.refresh = () => loadSubscribers();
	form.updateStorage = (storage) => updateStorageBadge(storage);

	form.addEventListener('submit', (event) => {
		event.preventDefault();
		Promise.resolve(loadSubscribers()).catch(() => {});
	});

	return form;
};

const addSubscriberStructuredFields = (form, contract, operation) => {
	const bodyExample = getBodyExample(contract, operation) || {};
	let isAdvancedDirty = false;

	const urlInput = addField(form, 'Target URL', 'url', {
		required: true,
		placeholder: 'https://example.com/alerts/webhook',
		value: bodyExample.url || '',
	});

	const secretInput = addField(form, 'Signing Secret (HMAC-SHA256)', 'secret', {
		type: 'password',
		placeholder: 'Optional signing secret',
		value: bodyExample.secret || '',
	});

	const descInput = addField(form, 'Description', 'description', {
		placeholder: 'e.g. My trading webhook bridge',
		value: bodyExample.description || '',
	});

	const symbolsInput = addField(form, 'Filter symbols (comma-separated)', 'filterSymbols', {
		placeholder: 'e.g. BTCUSDT, ETHUSDT',
		value: (bodyExample.filter && Array.isArray(bodyExample.filter.symbols)) ? bodyExample.filter.symbols.join(', ') : '',
	});

	const sourcesInput = addField(form, 'Filter sources (comma-separated)', 'filterSources', {
		placeholder: 'e.g. webhook-alert',
		value: (bodyExample.filter && Array.isArray(bodyExample.filter.sources)) ? bodyExample.filter.sources.join(', ') : '',
	});

	const enabledLabel = element('label', { className: 'checkbox-label' });
	const enabledCb = element('input', { type: 'checkbox' });
	enabledCb.name = 'enabled';
	enabledCb.checked = bodyExample.enabled !== false;
	enabledLabel.append(enabledCb, element('span', { text: 'Subscriber enabled' }));
	form.append(enabledLabel);

	const syncBody = () => {
		if (isAdvancedDirty) return;
		const symbols = symbolsInput.value.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
		const sources = sourcesInput.value.split(',').map((s) => s.trim()).filter(Boolean);
		const filter = {};
		if (symbols.length) filter.symbols = symbols;
		if (sources.length) filter.sources = sources;

		const body = {
			url: urlInput.value.trim(),
			enabled: enabledCb.checked,
		};
		if (secretInput.value) body.secret = secretInput.value;
		if (descInput.value.trim()) body.description = descInput.value.trim();
		if (Object.keys(filter).length) body.filter = filter;

		if (form.elements.body) {
			form.elements.body.value = JSON.stringify(body, null, 2);
		}
	};

	[urlInput, secretInput, descInput, symbolsInput, sourcesInput].forEach((input) => {
		input.addEventListener('input', () => {
			isAdvancedDirty = false;
			syncBody();
		});
	});
	enabledCb.addEventListener('change', () => {
		isAdvancedDirty = false;
		syncBody();
	});

	if (form.elements.body) {
		form.elements.body.addEventListener('input', () => {
			isAdvancedDirty = true;
		});
	}

	form.populateSubscriber = (subscriber) => {
		isAdvancedDirty = false;
		if (form.elements['path-id'] && subscriber.id) {
			form.elements['path-id'].value = subscriber.id;
		}
		urlInput.value = subscriber.url || '';
		secretInput.value = '';
		descInput.value = subscriber.description || '';
		enabledCb.checked = subscriber.enabled !== false;
		if (subscriber.filter && typeof subscriber.filter === 'object') {
			symbolsInput.value = Array.isArray(subscriber.filter.symbols) ? subscriber.filter.symbols.join(', ') : '';
			sourcesInput.value = Array.isArray(subscriber.filter.sources) ? subscriber.filter.sources.join(', ') : '';
		} else {
			symbolsInput.value = '';
			sourcesInput.value = '';
		}
		syncBody();
	};

	syncBody();
};

const createOperationForm = (contract, definition, options = {}) => {
	const operation = getOperation(contract, definition);
	const form = element('form', { className: 'operation-card' });
	const title = element('h3', { text: definition.label });
	const route = element('code', { text: `${definition.method} ${definition.path}` });
	form.append(title, route);
	const pathNames = addPathFields(form, definition.path);

	const isPresetUpsert = (definition.path === '/api/scanner-presets' && definition.method === 'POST') ||
		(definition.path === '/api/scanner-presets/{id}' && definition.method === 'PUT');
	const isSubscriberUpsert = (definition.path === '/api/alert-subscribers' && definition.method === 'POST') ||
		(definition.path === '/api/alert-subscribers/{id}' && (definition.method === 'PUT' || definition.method === 'PATCH'));

	if (definition.method === 'GET' || getParameters(contract, operation).some((parameter) => parameter.in === 'query')) {
		addObjectField(form, 'Filters', 'query', getQueryExample(contract, operation), contract, getQuerySchema(contract, operation));
	}
	if (isPresetUpsert) {
		addPresetStructuredFields(form, contract, operation);
	} else if (isSubscriberUpsert) {
		addSubscriberStructuredFields(form, contract, operation);
	} else if (definition.method !== 'GET' && operation && operation.requestBody) {
		addObjectField(form, 'Request options', 'body', getBodyExample(contract, operation), contract, getBodySchema(contract, operation));
	}

	const button = element('button', { text: definition.label });
	button.type = 'submit';
	if (definition.confirm) button.className = 'destructive-action';
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const hasStructuredResult = typeof definition.renderSuccess === 'function';
	const resultHost = hasStructuredResult ? element('div') : null;
	let lastRawJson = '';
	let rawOutputEl = null;
	let rawCopyButton = null;
	if (hasStructuredResult) {
		rawOutputEl = element('div', { className: 'response-block' });
		rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
		rawCopyButton.hidden = true;
		const rawToggle = element('details', { className: 'raw-status' });
		rawToggle.append(
			element('summary', { text: 'Response details' }),
			rawCopyButton,
			rawOutputEl,
		);
		form.append(button, resultHost, output, rawToggle);
	} else {
		form.append(button, output);
	}
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		if (resultHost) resultHost.replaceChildren();
		if (rawCopyButton) {
			lastRawJson = '';
			showResult(rawOutputEl, '');
			rawCopyButton.hidden = true;
		}
		try {
			const query = form.elements.query
				? window.CabrosAdminRequest.validateQuery(parseJson(form.elements.query.value, 'Query'))
				: undefined;
			const body = getRequestBody(definition, form);
			Promise.resolve(sendRequest({
				definition,
				path: fillPath(definition.path, pathNames, form),
				query,
				body,
				button,
				output,
				formatResponse: hasStructuredResult
					? ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`
					: undefined,
			})).then((data) => {
				if (options && typeof options.onStorageUpdate === 'function' && data && data.storage) {
					options.onStorageUpdate(data.storage);
				}
				if (options && typeof options.onSuccess === 'function' && data) {
					options.onSuccess(data);
				}
				if (!resultHost) return;
				if (!data) {
					resultHost.replaceChildren();
					showResult(rawOutputEl, '');
					rawCopyButton.hidden = true;
					return;
				}
				lastRawJson = JSON.stringify(data, null, 2);
				showResult(rawOutputEl, lastRawJson);
				rawCopyButton.hidden = false;
				const rendered = definition.renderSuccess(data);
				resultHost.replaceChildren(...(rendered ? [rendered] : []));
			}).catch(() => {});
		} catch (error) {
			showError(output, error.message);
		}
	});
	return form;
};

const PLAYGROUND_STRUCTURED_RENDERERS = {
	'POST /api/webhook/symbol-analysis': (data) => symbolAnalysisResult(data),
	'POST /api/webhook/expanded-analysis-alert': (data) => analysisReportResult(data),
	'POST /api/webhook/market-scanner-alert': (data) => analysisReportResult(data),
	'POST /api/webhook/volume-confirmation': (data) => volumeConfirmationResult(data),
	'POST /api/news-monitor': (data) => newsMonitorResults(data),
	'POST /api/operations/estimate': (data) => costEstimateResult(data),
	'GET /api/alerts/{alertId}': (data) => (data && data.alert ? createAlertDetailPanel(data.alert) : null),
	'GET /api/alerts': (data) => {
		if (!data || !Array.isArray(data.alerts) || !data.alerts.length) return null;
		const container = element('div', { className: 'alert-feed' });
		data.alerts.forEach((alert) => container.append(createAlertCard(alert)));
		return container;
	},
	'GET /api/alerts/summary': (data) => (data && data.summary ? renderAlertSummaryBlocks(data) : null),
	'POST /api/alerts/{alertId}/replay': (data) => {
		const chips = deliveryChips(data && data.results);
		return chips && chips.children && chips.children.length ? chips : null;
	},
	'POST /api/scanner-presets/{id}/run': (data) => analysisReportResult(data),
	'GET /api/jobs/{jobId}': (data) => (data && (data.jobId || data.status) ? createJobPanel(data) : null),
	'POST /api/jobs/tradingview-analysis': (data) => (data && (data.jobId || data.status) ? createJobPanel(data) : null),
	'GET /api/outcomes/{id}': (data) => (data && data.id ? createOutcomeDetailPanel(data) : null),
	'GET /api/outcomes/summary': (data) => (data && data.summary ? renderOutcomesSummaryBlocks(data) : null),
	'GET /api/outcomes/calibration': (data) => (data && data.calibration ? renderOutcomesCalibrationBlocks(data) : null),
};

const getPlaygroundRenderer = (definition) => {
	if (!definition) return null;
	if (typeof definition.renderSuccess === 'function') return definition.renderSuccess;
	return PLAYGROUND_STRUCTURED_RENDERERS[`${definition.method} ${definition.path}`] || null;
};

const PLAYGROUND_GROUP_ORDER = [
	'Webhooks',
	'Jobs',
	'Alerts',
	'Presets',
	'Trading',
	'Analysis',
	'News Monitor',
	'Outcomes',
	'Status & Docs',
	'Other',
];

const getPlaygroundOperationGroup = (path) => {
	if (path.startsWith('/api/webhook/')) return 'Webhooks';
	if (path.startsWith('/api/jobs')) return 'Jobs';
	if (path.startsWith('/api/alerts')) return 'Alerts';
	if (path.startsWith('/api/scanner-presets')) return 'Presets';
	if (path.startsWith('/api/trading')) return 'Trading';
	if (path.startsWith('/api/news-monitor')) return 'News Monitor';
	if (path.startsWith('/api/symbol-analyses')) return 'Analysis';
	if (path.startsWith('/api/outcomes')) return 'Outcomes';
	if (path.startsWith('/api/status') || path.startsWith('/api/capabilities') || path.includes('docs') || path.includes('openapi')) return 'Status & Docs';
	return 'Other';
};

const playgroundInputCache = new Map();
const playgroundHistory = [];
const sanitizeForHistory = (text) => {
	if (!text || typeof text !== 'string') return text;
	if (typeof window !== 'undefined' && window.CabrosAdminRequest && typeof window.CabrosAdminRequest.sanitizeForHistory === 'function') {
		return window.CabrosAdminRequest.sanitizeForHistory(text);
	}
	return text
		.replace(/(['"]?(?:api[_-]?key|secret|token|password|authorization|discordWebhookUrl|webhookUrl)['"]?\s*[:=]\s*)(['"])(?:(?!\2).)*\2/gi, '$1$2[REDACTED]$2')
		.replace(/(['"]?(?:api[_-]?key|secret|token|password|authorization|discordWebhookUrl|webhookUrl)['"]?\s*[:=]\s*)(?!['"])[^'"\s,}\]&]+/gi, '$1[REDACTED]')
		.replace(/(https?:\/\/(?:[a-zA-Z0-9-]+\.)?discord(?:app)?\.com\/api\/webhooks\/)\d+(?:\/(?!\[REDACTED\])[^'"?\s/]*)?/gi, '$1[REDACTED]/[REDACTED]');
};

const renderPlayground = (contract, view) => {
	const form = element('form', { className: 'operation-card playground' });
	form.append(element('h2', { text: 'Operations' }));

	const filterLabel = element('label', { text: 'Filter operations' });
	const filterInput = element('input', { type: 'search', placeholder: 'Filter by method, path, or label...' });
	filterInput.name = 'filterOperations';
	filterLabel.append(filterInput);

	const selectLabel = element('label', { text: 'Operation' });
	const select = element('select');
	select.name = 'operation';
	selectLabel.append(select);

	const definitions = window.CabrosAdminRequest.operationDefinitions(contract);

	// `Number('') === 0`, so a direct `definitions[Number(select.value)]` lookup resolves a
	// blank selection to the FIRST definition instead of to nothing. Every lookup goes through
	// this resolver so "no operation matches" is a real no-selection state. Do not inline it.
	const selectedDefinition = () => {
		const raw = select.value;
		if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
		const index = Number(raw);
		if (!Number.isInteger(index) || index < 0) return undefined;
		return definitions[index];
	};

	const fields = element('div', { className: 'form-fields' });

	const buttonRow = element('div', { className: 'badge-row playground-actions' });
	const button = element('button', { text: 'Send request' });
	button.type = 'submit';

	const buildCurlCommand = () => {
		const definition = selectedDefinition();
		if (!definition) return '';
		const pathNames = [...definition.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
		const resolvedPath = pathNames.reduce((acc, name) => {
			const val = form.elements[`path-${name}`]?.value;
			return acc.replace(`{${name}}`, val ? encodeURIComponent(val) : `{${name}}`);
		}, definition.path);

		let queryString = '';
		if (form.elements.query && form.elements.query.value.trim()) {
			try {
				const parsed = parseJson(form.elements.query.value, 'Query');
				if (parsed && typeof parsed === 'object') {
					const sp = new URLSearchParams();
					Object.entries(parsed).forEach(([k, v]) => {
						if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
					});
					const qs = sp.toString();
					if (qs) queryString = `?${qs}`;
				}
			} catch (_) {
				// Query invalid JSON; omit params from cURL
			}
		}

		const baseUrl = getApiBaseUrl();
		const origin = (typeof window !== 'undefined' && window.location && window.location.origin) || '';
		const fullUrl = `${baseUrl || origin}${resolvedPath}${queryString}`;

		const lines = [`curl -X ${definition.method} "${fullUrl}"`];
		lines.push('  -H "x-api-key: $WEBHOOK_API_KEY"');
		if (form.elements.body && definition.method !== 'GET') {
			const bodyVal = form.elements.body.value.trim();
			if (bodyVal) {
				lines.push('  -H "Content-Type: application/json"');
				lines.push(`  -d '${bodyVal.replace(/'/g, '\'\\\'\'')}'`);
			}
		}
		return lines.join(' \\\n');
	};

	const curlButton = createCopyButton(() => buildCurlCommand(), 'Copy as cURL');
	buttonRow.append(button, curlButton);

	const resultHost = element('div', { className: 'playground-structured-result' });
	const output = element('div', { className: 'response-block', text: 'No request sent.' });

	let lastRawJson = '';
	const rawOutput = element('div', { className: 'response-block' });
	const rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
	rawCopyButton.hidden = true;
	const rawToggle = element('details', { className: 'raw-status' });
	rawToggle.append(
		element('summary', { text: 'Response details' }),
		rawCopyButton,
		rawOutput,
	);
	rawToggle.hidden = true;

	const historySection = element('div', { className: 'playground-history' });
	historySection.append(element('h3', { text: 'Request history' }));
	const historyEmpty = element('p', { className: 'empty-state', text: 'No requests sent this session.' });
	const historyList = element('div', { className: 'history-list' });
	historySection.append(historyEmpty, historyList);

	form.append(filterLabel, selectLabel, fields, buttonRow, resultHost, output, rawToggle, historySection);
	view.append(form);

	let pendingRequestCount = 0;
	const isSubmitLocked = () => pendingRequestCount > 0;
	const syncSubmitLockedState = () => {
		button.disabled = isSubmitLocked() || !selectedDefinition();
	};

	const saveCurrentInputs = (def) => {
		if (!def) return;
		const key = `${def.method} ${def.path}`;
		const pathNames = [...def.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
		const pathValues = {};
		pathNames.forEach((name) => {
			const el = form.elements[`path-${name}`];
			if (el) pathValues[name] = el.value;
		});
		playgroundInputCache.set(key, {
			pathValues,
			query: form.elements.query ? form.elements.query.value : undefined,
			body: form.elements.body ? form.elements.body.value : undefined,
		});
	};

	const renderFields = () => {
		fields.replaceChildren();
		const definition = selectedDefinition();
		if (!definition) {
			button.disabled = true;
			curlButton.disabled = true;
			return;
		}
		// Every re-render path (operation switch, filter auto-select, history restore)
		// lands here, so this is the single place that decides whether a dispatch is
		// allowed. `pendingRequestCount` is the source of truth: a request that outlives
		// this re-render must keep the shared submit button locked so a second alert,
		// replay, or order mutation cannot be dispatched behind it.
		button.disabled = isSubmitLocked();
		curlButton.disabled = false;
		button.className = definition.confirm ? 'destructive-action' : '';

		const pathNames = addPathFields(fields, definition.path);
		const operation = getOperation(contract, definition);
		const queryParameters = getParameters(contract, operation).filter((p) => p && p.in === 'query');
		const hasQueryParams = queryParameters.length > 0;
		if (hasQueryParams) {
			addObjectField(fields, 'Filters', 'query', getQueryExample(contract, operation), contract, getQuerySchema(contract, operation));
		}

		const requestBody = resolveRef(contract, operation && operation.requestBody);
		const hasRequestBody = Boolean(requestBody && requestBody.content && requestBody.content['application/json']);
		if (hasRequestBody && definition.method !== 'GET') {
			addObjectField(fields, 'Request options', 'body', getBodyExample(contract, operation), contract, getBodySchema(contract, operation));
		}

		const key = `${definition.method} ${definition.path}`;
		const cached = playgroundInputCache.get(key);
		if (cached) {
			if (cached.pathValues) {
				pathNames.forEach((name) => {
					const input = form.elements[`path-${name}`];
					if (input && cached.pathValues[name] !== undefined) {
						input.value = cached.pathValues[name];
					}
				});
			}
			if (hasQueryParams && form.elements.query && cached.query !== undefined) {
				form.elements.query.value = cached.query;
			}
			if (hasRequestBody && form.elements.body && cached.body !== undefined) {
				form.elements.body.value = cached.body;
			}
		}
	};

	const populateOptions = (filterText = '') => {
		const currentVal = select.value;
		select.replaceChildren();
		const query = filterText.trim().toLowerCase();
		let firstAvailableValue = null;
		let currentValStillAvailable = false;

		const grouped = new Map();
		PLAYGROUND_GROUP_ORDER.forEach((group) => grouped.set(group, []));

		definitions.forEach((definition, index) => {
			const text = `${definition.method} ${definition.path} — ${definition.label}`;
			if (query && !text.toLowerCase().includes(query)) return;
			const group = getPlaygroundOperationGroup(definition.path);
			if (!grouped.has(group)) grouped.set(group, []);
			grouped.get(group).push({ definition, index, text });
		});

		PLAYGROUND_GROUP_ORDER.forEach((group) => {
			const items = grouped.get(group) || [];
			if (!items.length) return;
			const optgroup = element('optgroup', { label: group });
			optgroup.label = group;
			optgroup.setAttribute('label', group);
			items.forEach(({ index, text }) => {
				const option = element('option', { text });
				option.value = String(index);
				if (firstAvailableValue === null) firstAvailableValue = String(index);
				if (String(index) === String(currentVal)) currentValStillAvailable = true;
				optgroup.append(option);
			});
			select.append(optgroup);
		});

		if (currentValStillAvailable) {
			select.value = currentVal;
		} else if (firstAvailableValue !== null) {
			// Filter-driven selection: save current inputs under the old definition
			// and update previousDefinition to the newly selected one so subsequent
			// explicit changes save under the correct operation. `previousDefinition`
			// is null when this filter followed an empty result, which makes this save a
			// no-op instead of writing the empty form over the last active operation.
			saveCurrentInputs(previousDefinition);
			previousDefinition = definitions[Number(firstAvailableValue)];
			select.value = firstAvailableValue;
			renderFields();
		} else {
			// Nothing matches. Persist the in-flight draft before the fields are torn
			// down, then clear previousDefinition: leaving it pointing at the operation
			// that is no longer rendered is what let the next auto-select save the blank
			// form into that operation's cache.
			saveCurrentInputs(previousDefinition);
			previousDefinition = null;
			select.value = '';
			renderFields();
		}
	};

	const renderHistoryList = () => {
		if (playgroundHistory.length === 0) {
			historyEmpty.hidden = false;
			historyList.replaceChildren();
			return;
		}
		historyEmpty.hidden = true;
		historyList.replaceChildren();
		playgroundHistory.forEach((entry) => {
			const row = element('div', { className: 'history-item' });
			const badge = element('span', {
				className: `status-badge ${entry.ok ? 'status-ready' : 'status-danger'}`,
				text: String(entry.status),
			});
			const methodEl = element('code', { text: entry.method });
			const pathEl = element('span', { className: 'history-path', text: entry.resolvedPath });
			const timeStr = entry.timestamp ? new Date(entry.timestamp).toLocaleTimeString() : '';
			const timeEl = element('span', { className: 'timestamp', text: timeStr });
			const restoreBtn = element('button', { text: 'Restore' });
			restoreBtn.type = 'button';
			restoreBtn.className = 'history-restore-btn';
			restoreBtn.addEventListener('click', () => {
				restoreHistoryEntry(entry);
			});
			row.append(badge, methodEl, pathEl, timeEl, restoreBtn);
			historyList.append(row);
		});
	};

	const addHistoryEntry = (entry) => {
		playgroundHistory.unshift({
			...entry,
			query: sanitizeForHistory(entry.query),
			body: sanitizeForHistory(entry.body),
			timestamp: Date.now(),
		});
		if (playgroundHistory.length > 10) playgroundHistory.pop();
		renderHistoryList();
	};

	const restoreHistoryEntry = (entry) => {
		const targetIndex = definitions.findIndex((d) => d.method === entry.method && d.path === entry.path);
		if (targetIndex === -1) return;
		saveCurrentInputs(selectedDefinition());
		if (filterInput.value) {
			filterInput.value = '';
			populateOptions('');
		}
		select.value = String(targetIndex);
		previousDefinition = definitions[targetIndex];
		renderFields();
		if (entry.pathValues) {
			Object.entries(entry.pathValues).forEach(([name, val]) => {
				const el = form.elements[`path-${name}`];
				if (el && val !== undefined) el.value = val;
			});
		}
		if (form.elements.query && entry.query !== undefined) {
			form.elements.query.value = entry.query;
		}
		if (form.elements.body && entry.body !== undefined) {
			form.elements.body.value = entry.body;
		}
		saveCurrentInputs(definitions[targetIndex]);
	};

	let previousDefinition = definitions[0];
	select.addEventListener('change', () => {
		saveCurrentInputs(previousDefinition);
		previousDefinition = selectedDefinition();
		renderFields();
	});

	fields.addEventListener('input', () => {
		saveCurrentInputs(selectedDefinition());
	});

	filterInput.addEventListener('input', () => {
		populateOptions(filterInput.value);
	});

	form.addEventListener('submit', (event) => {
		event.preventDefault();
		// A disabled submit button does not stop implicit submission (Enter in a text
		// input) or a programmatic submit, so the lock is also enforced here.
		if (isSubmitLocked()) return;
		resultHost.replaceChildren();
		lastRawJson = '';
		showResult(rawOutput, '');
		rawCopyButton.hidden = true;
		rawToggle.hidden = true;

		const definition = selectedDefinition();
		if (!definition) return;

		const pathNames = [...definition.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
		const resolvedPath = fillPath(definition.path, pathNames, form);
		const pathValues = {};
		pathNames.forEach((name) => {
			const el = form.elements[`path-${name}`];
			if (el) pathValues[name] = el.value;
		});

		let submittedBody = form.elements.body ? form.elements.body.value : undefined;
		const submittedQuery = form.elements.query ? form.elements.query.value : undefined;

		let query;
		let body;
		try {
			if (form.elements.query) {
				query = window.CabrosAdminRequest.validateQuery(parseJson(submittedQuery, 'Query'));
			}
			if (form.elements.body) {
				body = getRequestBody(definition, form);
				submittedBody = form.elements.body.value;
			}
		} catch (error) {
			showError(output, error.message);
			addHistoryEntry({
				method: definition.method,
				path: definition.path,
				resolvedPath,
				pathValues,
				query: submittedQuery,
				body: submittedBody,
				status: 'Validation error',
				ok: false,
			});
			return;
		}

		saveCurrentInputs(definition);
		const renderer = getPlaygroundRenderer(definition);
		const hasStructured = typeof renderer === 'function';

		let responseStatus = null;
		let responseOk = false;
		let responseData = null;
		let requestOutcome = null;

		pendingRequestCount += 1;
		syncSubmitLockedState();
		sendRequest({
			definition,
			path: resolvedPath,
			query,
			body,
			button,
			output,
			captureResponseStatus: (status) => {
				responseStatus = status;
				responseOk = status >= 200 && status < 300;
			},
			captureResponseData: (capturedData, response) => {
				responseData = capturedData;
				if (response) {
					responseStatus = response.status;
					responseOk = response.ok;
				}
			},
			captureOutcome: (outcome) => { requestOutcome = outcome; },
			formatResponse: hasStructured
				? ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`
				: undefined,
		}).then((data) => {
			addHistoryEntry({
				method: definition.method,
				path: definition.path,
				resolvedPath,
				pathValues,
				query: submittedQuery,
				body: submittedBody,
				status: responseStatus ? `HTTP ${responseStatus}` : describeRequestOutcome(requestOutcome),
				ok: responseOk,
			});

			const payloadToRender = data || responseData;
			let rendered = null;
			if (hasStructured && payloadToRender && responseOk !== false) {
				try {
					rendered = renderer(payloadToRender);
				} catch (_) {
					rendered = null;
				}
			}
			if (rendered) {
				resultHost.replaceChildren(rendered);
				lastRawJson = JSON.stringify(payloadToRender, null, 2);
				showResult(rawOutput, lastRawJson);
				rawCopyButton.hidden = false;
				rawToggle.hidden = false;
			} else if (payloadToRender && hasStructured) {
				output.append(createResult(payloadToRender));
			}
		}).catch(() => {
			addHistoryEntry({
				method: definition.method,
				path: definition.path,
				resolvedPath,
				pathValues,
				query: submittedQuery,
				body: submittedBody,
				status: responseStatus ? `HTTP ${responseStatus}` : describeRequestOutcome(requestOutcome),
				ok: responseOk,
			});
		}).finally(() => {
			// Runs after sendRequest's own finally, so this is the authoritative write.
			pendingRequestCount = Math.max(0, pendingRequestCount - 1);
			syncSubmitLockedState();
		});
	});

	populateOptions();
	renderFields();
	renderHistoryList();
};


const getBodySchema = (contract, operation) => {
	const requestBody = resolveRef(contract, operation && operation.requestBody);
	const json = requestBody && requestBody.content && requestBody.content['application/json'];
	if (!json || !json.schema) return null;
	return resolveRef(contract, json.schema);
};

const getQueryEnumValues = (contract, definition, paramName) => {
	const operation = getOperation(contract, definition);
	const parameter = getParameters(contract, operation).find((p) => p.name === paramName);
	if (!parameter || !parameter.schema) return [];
	if (Array.isArray(parameter.schema.enum)) return parameter.schema.enum;
	if (parameter.schema.items && Array.isArray(parameter.schema.items.enum)) {
		return parameter.schema.items.enum;
	}
	return [];
};

const getBodySchemaEnum = (contract, operation, propertyName) => {
	const schema = getBodySchema(contract, operation);
	if (!schema || !schema.properties || !schema.properties[propertyName]) return [];
	const prop = resolveRef(contract, schema.properties[propertyName]);
	if (Array.isArray(prop.enum)) return prop.enum;
	if (prop.items) {
		const items = resolveRef(contract, prop.items);
		if (items && Array.isArray(items.enum)) return items.enum;
	}
	return [];
};

const createStructuredAnalysisForm = (contract, definition, builder) => {
	const operation = getOperation(contract, definition);
	const form = element('form', { className: 'operation-card structured-form' });
	const title = element('h3', { text: definition.label });
	const route = element('code', { text: `${definition.method} ${definition.path}` });
	form.append(title, route);
	const pathNames = addPathFields(form, definition.path);

	const isGet = definition.method === 'GET';
	const fields = element('div', { className: 'form-fields' });
	const builderResult = (builder && builder(contract, operation, fields, definition)) || {};

	let isAdvancedDirty = false;
	const bodyExample = getBodyExample(contract, operation) || {};

	if (!isGet) {
		const advancedDetails = element('details', { className: 'raw-status' });
		advancedDetails.append(element('summary', { text: 'All request options' }));
		addObjectField(advancedDetails, 'Request options', 'body', bodyExample, contract, getBodySchema(contract, operation));
		form.append(fields, advancedDetails);
	} else {
		form.append(fields);
	}

	const syncBody = () => {
		if (isGet || isAdvancedDirty || !form.elements.body) return undefined;
		let payload = {};
		if (typeof builderResult.getBody === 'function') {
			try {
				payload = builderResult.getBody();
			} catch (_) {
				return undefined;
			}
		}
		form.elements.body.value = JSON.stringify(payload, null, 2);
		return payload;
	};

	if (!isGet && form.elements.body) {
		form.elements.body.addEventListener('input', () => {
			isAdvancedDirty = true;
		});

		fields.addEventListener('input', () => {
			isAdvancedDirty = false;
			syncBody();
		});
		fields.addEventListener('change', () => {
			isAdvancedDirty = false;
			syncBody();
		});

		if (Array.isArray(builderResult.inputs)) {
			builderResult.inputs.forEach((input) => {
				if (input && typeof input.addEventListener === 'function') {
					input.addEventListener('input', () => {
						isAdvancedDirty = false;
						syncBody();
					});
					input.addEventListener('change', () => {
						isAdvancedDirty = false;
						syncBody();
					});
				}
			});
		}

		syncBody();
	}

	const button = element('button', { text: definition.label });
	button.type = 'submit';
	if (definition.confirm) button.className = 'destructive-action';
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	const hasStructuredResult = typeof definition.renderSuccess === 'function';
	const resultHost = hasStructuredResult ? element('div') : null;
	let lastRawJson = '';
	let rawOutputEl = null;
	let rawCopyButton = null;

	if (hasStructuredResult) {
		rawOutputEl = element('div', { className: 'response-block' });
		rawCopyButton = createCopyButton(() => lastRawJson, 'Copy details');
		rawCopyButton.hidden = true;
		const rawToggle = element('details', { className: 'raw-status' });
		rawToggle.append(
			element('summary', { text: 'Response details' }),
			rawCopyButton,
			rawOutputEl,
		);
		form.append(button, resultHost, output, rawToggle);
	} else {
		form.append(button, output);
	}

	form.addEventListener('submit', (event) => {
		event.preventDefault();
		if (resultHost) resultHost.replaceChildren();
		if (rawCopyButton) {
			lastRawJson = '';
			showResult(rawOutputEl, '');
			rawCopyButton.hidden = true;
		}

		try {
			let query;
			let body;

			if (isGet) {
				if (typeof builderResult.getQuery === 'function') {
					query = builderResult.getQuery();
				} else if (form.elements.query) {
					query = window.CabrosAdminRequest.validateQuery(parseJson(form.elements.query.value, 'Query'));
				}
			} else {
				if (!isAdvancedDirty && typeof builderResult.validate === 'function') {
					const validationError = builderResult.validate();
					if (validationError) {
						showError(output, validationError);
						return;
					}
				}
				const input = form.elements.body;
				body = input ? parseJson(input.value, 'Request body') : undefined;
				body = withReplayIdempotencyKey(definition, body);
				if (input && body && body.replayIdempotencyKey) {
					input.value = JSON.stringify(body, null, 2);
				}
			}

			Promise.resolve(sendRequest({
				definition,
				path: fillPath(definition.path, pathNames, form),
				query,
				body,
				button,
				output,
				formatResponse: hasStructuredResult
					? ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`
					: undefined,
			})).then((data) => {
				if (!resultHost) return;
				if (!data) {
					resultHost.replaceChildren();
					showResult(rawOutputEl, '');
					rawCopyButton.hidden = true;
					return;
				}
				lastRawJson = JSON.stringify(data, null, 2);
				showResult(rawOutputEl, lastRawJson);
				rawCopyButton.hidden = false;
				const rendered = definition.renderSuccess(data);
				resultHost.replaceChildren(...(rendered ? [rendered] : []));
			}).catch(() => {});
		} catch (error) {
			showError(output, error.message);
		}
	});

	return form;
};

const buildExpandedAnalysisForm = (contract, operation, fields) => {
	const bodyExample = getBodyExample(contract, operation) || {};
	const timeframeEnum = getBodySchemaEnum(contract, operation, 'timeframe');
	const analysisModeEnum = getBodySchemaEnum(contract, operation, 'analysisMode');
	const channelsEnum = getBodySchemaEnum(contract, operation, 'channels');

	const initialSymbols = Array.isArray(bodyExample.symbols) && bodyExample.symbols.length
		? bodyExample.symbols.join('\n')
		: (bodyExample.symbol || 'BINANCE:BTCUSDT');

	const symbolsInput = addField(fields, 'Symbols (EXCHANGE:SYMBOL, one per line)', 'symbols', {
		tag: 'textarea',
		rows: 4,
		placeholder: 'BINANCE:BTCUSDT\nNASDAQ:NVDA',
		value: initialSymbols,
	});

	const feedback = element('div', { className: 'field-feedback' });
	fields.append(feedback);

	const timeframeSelect = addField(fields, 'Timeframe', 'timeframe', { tag: 'select' });
	const availableTimeframes = timeframeEnum.length ? timeframeEnum : ['5m', '15m', '1h', '4h', '1D', '1W', '1M'];
	availableTimeframes.forEach((tf) => {
		const opt = element('option', { text: tf });
		opt.value = tf;
		timeframeSelect.append(opt);
	});
	timeframeSelect.value = bodyExample.timeframe || (availableTimeframes.includes('1D') ? '1D' : availableTimeframes[0]);

	const analysisModeSelect = addField(fields, 'Analysis mode', 'analysisMode', { tag: 'select' });
	const availableModes = analysisModeEnum.length ? analysisModeEnum : ['standard', 'combined'];
	availableModes.forEach((mode) => {
		const opt = element('option', { text: mode });
		opt.value = mode;
		analysisModeSelect.append(opt);
	});
	analysisModeSelect.value = bodyExample.analysisMode || 'standard';

	const includeMTF = addField(fields, 'Include multi-timeframe analysis', 'includeMultiTimeframe', {
		type: 'checkbox',
	});
	includeMTF.checked = Boolean(bodyExample.includeMultiTimeframe);

	const dryRun = addField(fields, 'Dry run (simulate without sending alerts)', 'dryRun', {
		type: 'checkbox',
	});
	dryRun.checked = Boolean(bodyExample.dryRun);

	const channelsFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	channelsFieldset.append(element('legend', { text: 'Notification channels' }));
	const availableChannels = channelsEnum.length ? channelsEnum : ['telegram', 'whatsapp', 'discord'];
	const channelInputs = [];
	const initialChannels = Array.isArray(bodyExample.channels) ? bodyExample.channels : [];
	availableChannels.forEach((ch) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `channel_${ch}`;
		cb.value = ch;
		cb.checked = initialChannels.includes(ch);
		label.append(cb, element('span', { text: ch.charAt(0).toUpperCase() + ch.slice(1) }));
		channelsFieldset.append(label);
		channelInputs.push(cb);
	});
	fields.append(channelsFieldset);

	const tgChatInput = addField(fields, 'Telegram Chat ID (optional)', 'telegramChatId', {
		value: bodyExample.telegramChatId || '',
	});
	const tgThreadInput = addField(fields, 'Telegram Thread ID (optional, 0 for general)', 'telegramThreadId', {
		type: 'number',
		min: 0,
		value: bodyExample.telegramThreadId !== undefined ? bodyExample.telegramThreadId : '',
	});
	const waChatInput = addField(fields, 'WhatsApp Chat ID (optional)', 'whatsappChatId', {
		value: bodyExample.whatsappChatId || '',
	});

	const validate = () => {
		const text = (symbolsInput.value || '').trim();
		if (!text) {
			feedback.textContent = 'At least one symbol is required.';
			feedback.className = 'field-feedback error';
			return 'At least one symbol is required.';
		}
		const symbols = text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
		const invalid = symbols.filter((s) => !SYMBOL_PATTERN.test(s));
		if (invalid.length > 0) {
			const msg = `Malformed symbol(s): ${invalid.join(', ')}. Expected EXCHANGE:SYMBOL format (e.g. BINANCE:BTCUSDT).`;
			feedback.textContent = msg;
			feedback.className = 'field-feedback error';
			return msg;
		}
		feedback.textContent = '';
		feedback.className = 'field-feedback';
		return null;
	};

	symbolsInput.addEventListener('input', validate);

	const getBody = () => {
		const text = (symbolsInput.value || '').trim();
		const symbols = text ? text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) : [];
		const selectedChannels = channelInputs.filter((cb) => cb.checked).map((cb) => cb.value);
		const payload = {
			symbols,
			timeframe: timeframeSelect.value,
			analysisMode: analysisModeSelect.value,
		};
		if (includeMTF.checked) payload.includeMultiTimeframe = true;
		if (dryRun.checked) payload.dryRun = true;
		if (selectedChannels.length > 0) payload.channels = selectedChannels;
		const tgChat = (tgChatInput.value || '').trim();
		if (tgChat) payload.telegramChatId = tgChat;
		const tgThread = (tgThreadInput.value || '').trim();
		if (tgThread !== '') payload.telegramThreadId = parseInt(tgThread, 10);
		const waChat = (waChatInput.value || '').trim();
		if (waChat) payload.whatsappChatId = waChat;
		return payload;
	};

	return {
		getBody,
		validate,
		inputs: [symbolsInput, timeframeSelect, analysisModeSelect, includeMTF, dryRun, ...channelInputs, tgChatInput, tgThreadInput, waChatInput],
	};
};

const buildMarketScannerForm = (contract, operation, fields) => {
	const bodyExample = getBodyExample(contract, operation) || {};
	const timeframeEnum = getBodySchemaEnum(contract, operation, 'timeframe');
	const scansEnum = getBodySchemaEnum(contract, operation, 'scans');
	const channelsEnum = getBodySchemaEnum(contract, operation, 'channels');

	const exchangeInput = addField(fields, 'Exchange', 'exchange', {
		placeholder: 'BINANCE',
		value: bodyExample.exchange || 'BINANCE',
	});

	const timeframeSelect = addField(fields, 'Timeframe', 'timeframe', { tag: 'select' });
	const availableTimeframes = timeframeEnum.length ? timeframeEnum : ['15m', '1h', '4h', '1D'];
	availableTimeframes.forEach((tf) => {
		const opt = element('option', { text: tf });
		opt.value = tf;
		timeframeSelect.append(opt);
	});
	timeframeSelect.value = bodyExample.timeframe || (availableTimeframes.includes('4h') ? '4h' : availableTimeframes[0]);

	const scansFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	scansFieldset.append(element('legend', { text: 'Scans' }));
	const availableScans = scansEnum.length ? scansEnum : ['top_gainers', 'top_losers', 'volume_breakout_scanner', 'smart_volume_scanner', 'bollinger_scan'];
	const scanInputs = [];
	const initialScans = Array.isArray(bodyExample.scans) && bodyExample.scans.length
		? bodyExample.scans
		: ['top_gainers', 'top_losers', 'volume_breakout_scanner'];
	availableScans.forEach((scan) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `scan_${scan}`;
		cb.value = scan;
		cb.checked = initialScans.includes(scan);
		label.append(cb, element('span', { text: scan.replace(/_/g, ' ') }));
		scansFieldset.append(label);
		scanInputs.push(cb);
	});
	fields.append(scansFieldset);

	const limitInput = addField(fields, 'Scan limit (1-20)', 'limit', {
		type: 'number',
		min: 1,
		max: 20,
		value: bodyExample.limit || 5,
	});

	const bbwInput = addField(fields, 'BBW threshold', 'bbw_threshold', {
		type: 'number',
		step: '0.01',
		value: bodyExample.bbw_threshold !== undefined ? bodyExample.bbw_threshold : 0.05,
	});

	const ratingInput = addField(fields, 'Rating (-3 to 3)', 'rating', {
		type: 'number',
		min: -3,
		max: 3,
		value: bodyExample.rating !== undefined ? bodyExample.rating : 3,
	});

	const patternSelect = addField(fields, 'Pattern type', 'pattern_type', { tag: 'select' });
	['bullish', 'bearish'].forEach((pt) => {
		const opt = element('option', { text: pt });
		opt.value = pt;
		patternSelect.append(opt);
	});
	patternSelect.value = bodyExample.pattern_type || 'bullish';

	const candleInput = addField(fields, 'Candle count (2-5)', 'candle_count', {
		type: 'number',
		min: 2,
		max: 5,
		value: bodyExample.candle_count || 3,
	});

	const minGrowthInput = addField(fields, 'Min growth (optional)', 'min_growth', {
		type: 'number',
		step: '0.01',
		value: bodyExample.min_growth !== undefined ? bodyExample.min_growth : '',
	});

	const maxDeclineInput = addField(fields, 'Max decline (optional)', 'max_decline', {
		type: 'number',
		step: '0.01',
		value: bodyExample.max_decline !== undefined ? bodyExample.max_decline : '',
	});

	const rankedCb = addField(fields, 'Ranked results', 'ranked', { type: 'checkbox' });
	rankedCb.checked = Boolean(bodyExample.ranked);

	const mtfCb = addField(fields, 'Include multi-timeframe', 'includeMultiTimeframe', { type: 'checkbox' });
	mtfCb.checked = Boolean(bodyExample.includeMultiTimeframe);

	const dryRunCb = addField(fields, 'Dry run (simulate without sending alerts)', 'dryRun', { type: 'checkbox' });
	dryRunCb.checked = Boolean(bodyExample.dryRun);

	const channelsFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	channelsFieldset.append(element('legend', { text: 'Notification channels' }));
	const availableChannels = channelsEnum.length ? channelsEnum : ['telegram', 'whatsapp', 'discord'];
	const channelInputs = [];
	const initialChannels = Array.isArray(bodyExample.channels) ? bodyExample.channels : [];
	availableChannels.forEach((ch) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `channel_${ch}`;
		cb.value = ch;
		cb.checked = initialChannels.includes(ch);
		label.append(cb, element('span', { text: ch.charAt(0).toUpperCase() + ch.slice(1) }));
		channelsFieldset.append(label);
		channelInputs.push(cb);
	});
	fields.append(channelsFieldset);

	const tgChatInput = addField(fields, 'Telegram Chat ID (optional)', 'telegramChatId', {
		value: bodyExample.telegramChatId || '',
	});
	const tgThreadInput = addField(fields, 'Telegram Thread ID (optional, 0 for general)', 'telegramThreadId', {
		type: 'number',
		min: 0,
		value: bodyExample.telegramThreadId !== undefined ? bodyExample.telegramThreadId : '',
	});
	const waChatInput = addField(fields, 'WhatsApp Chat ID (optional)', 'whatsappChatId', {
		value: bodyExample.whatsappChatId || '',
	});

	const getBody = () => {
		const exchange = (exchangeInput.value || '').trim() || 'BINANCE';
		const timeframe = timeframeSelect.value || '4h';
		const selectedScans = scanInputs.filter((cb) => cb.checked).map((cb) => cb.value);
		const rawLimit = parseInt(limitInput.value, 10);
		const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(20, rawLimit)) : 5;
		const bbw = parseFloat(bbwInput.value);
		const rating = parseInt(ratingInput.value, 10);
		const candleCount = parseInt(candleInput.value, 10);
		const minGrowth = parseFloat(minGrowthInput.value);
		const maxDecline = parseFloat(maxDeclineInput.value);
		const selectedChannels = channelInputs.filter((cb) => cb.checked).map((cb) => cb.value);

		const payload = {
			exchange,
			timeframe,
			scans: selectedScans.length ? selectedScans : ['top_gainers', 'top_losers', 'volume_breakout_scanner'],
			limit,
			pattern_type: patternSelect.value || 'bullish',
		};
		if (Number.isFinite(bbw)) payload.bbw_threshold = bbw;
		if (Number.isFinite(rating)) payload.rating = rating;
		if (Number.isFinite(candleCount)) payload.candle_count = candleCount;
		if (Number.isFinite(minGrowth)) payload.min_growth = minGrowth;
		if (Number.isFinite(maxDecline)) payload.max_decline = maxDecline;
		if (rankedCb.checked) payload.ranked = true;
		if (mtfCb.checked) payload.includeMultiTimeframe = true;
		if (dryRunCb.checked) payload.dryRun = true;
		if (selectedChannels.length > 0) payload.channels = selectedChannels;
		const tgChat = (tgChatInput.value || '').trim();
		if (tgChat) payload.telegramChatId = tgChat;
		const tgThread = (tgThreadInput.value || '').trim();
		if (tgThread !== '') payload.telegramThreadId = parseInt(tgThread, 10);
		const waChat = (waChatInput.value || '').trim();
		if (waChat) payload.whatsappChatId = waChat;
		return payload;
	};

	return {
		getBody,
		inputs: [
			exchangeInput, timeframeSelect, ...scanInputs, limitInput, bbwInput,
			ratingInput, patternSelect, candleInput, minGrowthInput, maxDeclineInput,
			rankedCb, mtfCb, dryRunCb, ...channelInputs, tgChatInput, tgThreadInput, waChatInput,
		],
	};
};

const buildVolumeConfirmationForm = (contract, operation, fields) => {
	const bodyExample = getBodyExample(contract, operation) || {};
	const timeframeEnum = getBodySchemaEnum(contract, operation, 'timeframe');

	const symbolInput = addField(fields, 'Symbol (EXCHANGE:SYMBOL)', 'symbol', {
		placeholder: 'BINANCE:BTCUSDT',
		value: bodyExample.symbol || 'BINANCE:BTCUSDT',
	});

	const feedback = element('div', { className: 'field-feedback' });
	fields.append(feedback);

	let timeframeControl;
	if (timeframeEnum.length > 0) {
		timeframeControl = addField(fields, 'Timeframe', 'timeframe', { tag: 'select' });
		timeframeEnum.forEach((tf) => {
			const opt = element('option', { text: tf });
			opt.value = tf;
			timeframeControl.append(opt);
		});
		timeframeControl.value = bodyExample.timeframe || timeframeEnum[0];
	} else {
		timeframeControl = addField(fields, 'Timeframe', 'timeframe', {
			placeholder: '1h',
			value: bodyExample.timeframe || '1h',
		});
	}

	const validate = () => {
		const sym = (symbolInput.value || '').trim();
		if (!sym) {
			feedback.textContent = 'Symbol is required.';
			feedback.className = 'field-feedback error';
			return 'Symbol is required.';
		}
		if (!SYMBOL_PATTERN.test(sym)) {
			const msg = `Malformed symbol: "${sym}". Expected EXCHANGE:SYMBOL format (e.g. BINANCE:BTCUSDT).`;
			feedback.textContent = msg;
			feedback.className = 'field-feedback error';
			return msg;
		}
		feedback.textContent = '';
		feedback.className = 'field-feedback';
		return null;
	};

	symbolInput.addEventListener('input', validate);

	const getBody = () => ({
		symbol: (symbolInput.value || '').trim(),
		timeframe: (timeframeControl.value || '').trim() || '1h',
	});

	return {
		getBody,
		validate,
		inputs: [symbolInput, timeframeControl],
	};
};

const buildSymbolAnalysisForm = (contract, operation, fields) => {
	const bodyExample = getBodyExample(contract, operation) || {};
	const timeframeEnum = getBodySchemaEnum(contract, operation, 'timeframe');
	const analysisModeEnum = getBodySchemaEnum(contract, operation, 'analysisMode');

	const symbolInput = addField(fields, 'Symbol (EXCHANGE:SYMBOL)', 'symbol', {
		placeholder: 'BINANCE:BTCUSDT',
		value: bodyExample.symbol || 'BINANCE:BTCUSDT',
	});

	const feedback = element('div', { className: 'field-feedback' });
	fields.append(feedback);

	let timeframeControl;
	if (timeframeEnum.length > 0) {
		timeframeControl = addField(fields, 'Timeframe', 'timeframe', { tag: 'select' });
		timeframeEnum.forEach((tf) => {
			const opt = element('option', { text: tf });
			opt.value = tf;
			timeframeControl.append(opt);
		});
		timeframeControl.value = bodyExample.timeframe || (timeframeEnum.includes('1D') ? '1D' : timeframeEnum[0]);
	} else {
		timeframeControl = addField(fields, 'Timeframe', 'timeframe', {
			placeholder: '1D',
			value: bodyExample.timeframe || '1D',
		});
	}

	const analysisModeSelect = addField(fields, 'Analysis mode', 'analysisMode', { tag: 'select' });
	const availableModes = analysisModeEnum.length ? analysisModeEnum : ['standard', 'combined'];
	availableModes.forEach((mode) => {
		const opt = element('option', { text: mode });
		opt.value = mode;
		analysisModeSelect.append(opt);
	});
	analysisModeSelect.value = bodyExample.analysisMode || 'standard';

	const validate = () => {
		const sym = (symbolInput.value || '').trim();
		if (!sym) {
			feedback.textContent = 'Symbol is required.';
			feedback.className = 'field-feedback error';
			return 'Symbol is required.';
		}
		if (!SYMBOL_PATTERN.test(sym)) {
			const msg = `Malformed symbol: "${sym}". Expected EXCHANGE:SYMBOL format (e.g. BINANCE:BTCUSDT).`;
			feedback.textContent = msg;
			feedback.className = 'field-feedback error';
			return msg;
		}
		feedback.textContent = '';
		feedback.className = 'field-feedback';
		return null;
	};

	symbolInput.addEventListener('input', validate);

	const getBody = () => ({
		symbol: (symbolInput.value || '').trim(),
		timeframe: (timeframeControl.value || '').trim() || '1D',
		analysisMode: analysisModeSelect.value || 'standard',
	});

	return {
		getBody,
		validate,
		inputs: [symbolInput, timeframeControl, analysisModeSelect],
	};
};

const buildNewsMonitorForm = (contract, operation, fields, definition) => {
	const isGet = definition.method === 'GET';

	if (isGet) {
		const queryExample = getQueryExample(contract, operation) || {};
		const cryptoInput = addField(fields, 'Crypto symbols (comma-separated)', 'crypto', {
			placeholder: 'BTCUSDT,ETHUSDT',
			value: queryExample.crypto || 'BTCUSDT',
		});
		const stocksInput = addField(fields, 'Stock symbols (comma-separated)', 'stocks', {
			placeholder: 'NVDA,MSFT',
			value: queryExample.stocks || 'NVDA',
		});
		const dryRunCb = addField(fields, 'Dry run (analyze only, no delivery)', 'dryRun', { type: 'checkbox' });
		dryRunCb.checked = Boolean(queryExample.dryRun);

		return {
			getQuery: () => {
				const query = {};
				const crypto = (cryptoInput.value || '').trim();
				const stocks = (stocksInput.value || '').trim();
				if (crypto) query.crypto = crypto;
				if (stocks) query.stocks = stocks;
				if (dryRunCb.checked) query.dryRun = true;
				return query;
			},
			inputs: [cryptoInput, stocksInput, dryRunCb],
		};
	}

	const bodyExample = getBodyExample(contract, operation) || {};
	const channelsEnum = getBodySchemaEnum(contract, operation, 'channels');

	const initialCrypto = Array.isArray(bodyExample.crypto)
		? bodyExample.crypto.join(',')
		: (bodyExample.crypto || 'BTCUSDT');
	const initialStocks = Array.isArray(bodyExample.stocks)
		? bodyExample.stocks.join(',')
		: (bodyExample.stocks || 'NVDA');

	const cryptoInput = addField(fields, 'Crypto symbols (comma-separated)', 'crypto', {
		placeholder: 'BTCUSDT,ETHUSDT',
		value: initialCrypto,
	});
	const stocksInput = addField(fields, 'Stock symbols (comma-separated)', 'stocks', {
		placeholder: 'NVDA,MSFT',
		value: initialStocks,
	});
	const dryRunCb = addField(fields, 'Dry run (analyze only, no delivery)', 'dryRun', { type: 'checkbox' });
	dryRunCb.checked = Boolean(bodyExample.dryRun);

	const channelsFieldset = element('fieldset', { className: 'preset-scans-fieldset' });
	channelsFieldset.append(element('legend', { text: 'Notification channels' }));
	const availableChannels = channelsEnum.length ? channelsEnum : ['telegram', 'whatsapp', 'discord'];
	const channelInputs = [];
	const initialChannels = Array.isArray(bodyExample.channels) ? bodyExample.channels : [];
	availableChannels.forEach((ch) => {
		const label = element('label', { className: 'checkbox-label' });
		const cb = element('input', { type: 'checkbox' });
		cb.name = `channel_${ch}`;
		cb.value = ch;
		cb.checked = initialChannels.includes(ch);
		label.append(cb, element('span', { text: ch.charAt(0).toUpperCase() + ch.slice(1) }));
		channelsFieldset.append(label);
		channelInputs.push(cb);
	});
	fields.append(channelsFieldset);

	const tgChatInput = addField(fields, 'Telegram Chat ID (optional)', 'telegramChatId', {
		value: bodyExample.telegramChatId || '',
	});
	const tgThreadInput = addField(fields, 'Telegram Thread ID (optional, 0 for general)', 'telegramThreadId', {
		type: 'number',
		min: 0,
		value: bodyExample.telegramThreadId !== undefined ? bodyExample.telegramThreadId : '',
	});
	const waChatInput = addField(fields, 'WhatsApp Chat ID (optional)', 'whatsappChatId', {
		value: bodyExample.whatsappChatId || '',
	});

	const getBody = () => {
		const crypto = (cryptoInput.value || '').trim();
		const stocks = (stocksInput.value || '').trim();
		const selectedChannels = channelInputs.filter((cb) => cb.checked).map((cb) => cb.value);
		const payload = {};
		if (crypto) payload.crypto = crypto.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
		if (stocks) payload.stocks = stocks.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
		if (dryRunCb.checked) payload.dryRun = true;
		if (selectedChannels.length > 0) payload.channels = selectedChannels;
		const tgChat = (tgChatInput.value || '').trim();
		if (tgChat) payload.telegramChatId = tgChat;
		const tgThread = (tgThreadInput.value || '').trim();
		if (tgThread !== '') payload.telegramThreadId = parseInt(tgThread, 10);
		const waChat = (waChatInput.value || '').trim();
		if (waChat) payload.whatsappChatId = waChat;
		return payload;
	};

	return {
		getBody,
		inputs: [cryptoInput, stocksInput, dryRunCb, ...channelInputs, tgChatInput, tgThreadInput, waChatInput],
	};
};

// The news monitor view (#1290) lives in admin-newsmonitor.js and receives its helpers
// instead of importing them: sendRequest must stay the only owner of the operator-role
// gate and the confirm-before-mutation contract, or this view grows a private auth path.
const createNewsMonitorView = () => {
	const factory = window.CabrosAdminNewsMonitor && window.CabrosAdminNewsMonitor.createNewsMonitorView;
	if (typeof factory !== 'function') {
		return showError(element('div'), 'The news monitor console module failed to load. Reload the console.');
	}
	return factory({
		sendRequest,
		element,
		getElement,
		createMetricCard,
		createEmptyState,
		createResultTable,
		createTimestamp,
		showError,
		addField,
		registerFilterScope,
		reportWindowDefaults,
		toIsoTimestamp,
		canPerformMutation,
		charts: window.CabrosAdminCharts,
		authState,
	});
};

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

const formatTradingPercent = (value, digits = 2) => {
	const numeric = asFiniteNumber(value);
	if (numeric === null) return '—';
	return `${numeric > 0 ? '+' : ''}${numeric.toFixed(digits)}%`;
};

const formatTradingR = (value) => {
	const numeric = asFiniteNumber(value);
	if (numeric === null) return '—';
	return `${numeric > 0 ? '+' : ''}${numeric.toFixed(2)}R`;
};

// The service reports every percentage at two decimals (parseFloat(toFixed(2))), so
// a bare interpolation would print "59%" for a pooled average and "59.00%" for a
// per-window one purely because the pooled value happened to be whole.
const formatTradingHitRate = (value) => {
	const numeric = asFiniteNumber(value);
	return numeric === null ? '—' : `${numeric.toFixed(2)}%`;
};

const DECIMAL_STRING_PATTERN = /^[+-]?\d+(?:\.\d+)?$/;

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

const formatRealTradingMetric = (key, value) => {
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

const collectEvaluatedSignals = (records, windowKey) => {
	const list = Array.isArray(records) ? records : [];
	return list.reduce((acc, record) => {
		const window = asObject(asObject(record && record.outcomes)[windowKey]);
		const value = asFiniteNumber(window.return);
		if (window.status !== 'evaluated' || value === null) return acc;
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

const firstEvaluatedWindowKey = (records) => {
	const list = Array.isArray(records) ? records : [];
	for (const key of TRADING_WINDOWS) {
		if (list.some((record) => asObject(asObject(record && record.outcomes)[key]).status === 'evaluated')) return key;
	}
	return TRADING_WINDOWS[0];
};

// SignalOutcomeService.summarizeOutcomes() has no top-level winRatePercent,
// averageReturnPercent, averageMfePercent or averageMaePercent. Those four live one
// level down at summary.windows[<window>] (schema WindowStats), alongside
// totalSignals. Reading the top-level names renders a permanent em dash even when
// the backend computed the value, so the window block is always resolved first.
const WINDOW_POOLED_METRICS = ['hitRatePercent', 'averageReturnPercent', 'averageMfePercent', 'averageMaePercent'];

// Each WindowStats percentage is a mean over that window's evaluated
// (signal, window) observations, and `totalSignals` is exactly that denominator.
// Weighting by it therefore reproduces the pooled mean across windows rather than
// an unweighted average of per-window percentages, which would let a window with
// two observations count as much as one with two hundred.
const poolWindowStats = (blocks) => {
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

// `windowKey` is the raw select value, so '' means "All windows" — and there is no
// single window block to read then. Pooling keeps the strip informative instead of
// blank, and `pooled` lets the copy say so rather than implying a one-window number.
const resolveTradingWindowStats = (summary, windowKey) => {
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
	return { stats: poolWindowStats(blocks), scope: 'all windows', pooled: true, available: true };
};

const describeTradingWindowScope = (resolved) => {
	if (!resolved || !resolved.available) return '';
	return resolved.pooled ? 'pooled across all windows' : `${resolved.scope} window`;
};

const createTradingKpiCard = (label, value, meta, badgeText, tone) => {
	const card = createMetricCard(label, value, meta);
	card.className = `${card.className} trading-kpi`;
	card.append(element('span', {
		className: `trading-kpi-badge status-badge ${tone || 'status-disabled'}`,
		text: badgeText,
	}));
	return card;
};

const renderPaperKpiStrip = (summary, badgeText, resolved) => {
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
			badgeText, 'status-disabled'),
		createTradingKpiCard('Coverage', coverage === null ? '—' : `${coverage}%`,
			`${formatOrderValue(summary.totalSignalsEvaluated)} evaluated of ${formatOrderValue(summary.totalSignalsReceived)}`,
			badgeText, 'status-disabled'),
		createTradingKpiCard('Hit rate', formatTradingHitRate(hitRate),
			`Evaluated signals closing above entry${scope ? ` · ${scope}` : ''}`,
			badgeText, 'status-disabled'),
		createTradingKpiCard('Expectancy', formatTradingR(summary.expectancyR),
			'Average R-multiple per evaluated window',
			badgeText, 'status-disabled'),
		createTradingKpiCard('Average return', formatTradingPercent(stats.averageReturnPercent),
			`Paper, per evaluated window${scope ? ` · ${scope}` : ''}`,
			badgeText, 'status-disabled'),
		createTradingKpiCard('MFE / MAE',
			mfe === null && mae === null ? '—' : `${mfe === null ? '—' : `${mfe.toFixed(2)}%`} / ${mae === null ? '—' : `${mae.toFixed(2)}%`}`,
			`Excursion reached vs tolerated${scope ? ` · ${scope}` : ''}`,
			badgeText, 'status-disabled'),
	);
	return grid;
};

// A disabled feature and an unavailable dependency get different copy: telling an
// operator to go enable a feature that is already deployed sends them the wrong way.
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

// Same reasoning as classifyTradingFailure, applied to the paper summary. A 400 is
// this console's own malformed request, so telling the operator to enable a flag
// that is already correct sends them the wrong way; only FEATURE_DISABLED earns
// that advice.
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

const createTradingPanelShell = (className, title, note) => {
	const panel = element('section', { className: `dashboard-section ${className}` });
	panel.append(element('h3', { text: title }));
	if (note) panel.append(element('p', { className: 'trading-panel-note', text: note }));
	return panel;
};

const createUnmatchedSellNotice = (unmatchedSellQty) => {
	const unmatchedEntries = Object.entries(asObject(unmatchedSellQty))
		.filter(([, qty]) => qty !== null && qty !== undefined && String(qty) !== '' && String(qty) !== '0');
	if (!unmatchedEntries.length) return null;
	const unmatchedSummary = unmatchedEntries.map(([sym, qty]) => `${sym}: ${qty}`).join(', ');
	return element('p', {
		className: 'selftest-notice',
		text: `Unmatched sell quantity detected (${unmatchedSummary}). Some sell fills had no prior buy lots in the scanned history.`,
	});
};

const renderRealPnlPanel = (contract, definition, query, button, { isCurrent, onLoaded } = {}) => {
	const panel = createTradingPanelShell('real-pnl-panel', 'Real trading P&L');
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
			const feesComplete = payload.feesComplete === false || summaryData.feesComplete === false ? false : true;
			const unmatchedNotice = createUnmatchedSellNotice(payload.unmatchedSellQty || summaryData.unmatchedSellQty);

			metaRow.replaceChildren();
			if (environment) metaRow.append(formatOrderEnvironment(String(environment)));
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
				formatRealTradingMetric(key, summaryData[key]),
				TRADING_REAL_METRIC_HINTS[key],
				'Measured',
				'status-ready',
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

const renderChartPanel = (className, title, note, chartNode, emptyText) => {
	const panel = createTradingPanelShell(className, title, note);
	if (chartNode) panel.append(chartNode);
	else panel.append(createEmptyState(emptyText));
	return panel;
};

const renderAttributionPanel = (className, title, note, rows, dimensionLabel) => {
	const panel = createTradingPanelShell(className, title, note);
	if (!rows.length) {
		panel.append(createEmptyState('No evaluated signals to attribute yet.'));
		return panel;
	}
	panel.append(createResultTable(title, [
		[dimensionLabel, (row) => row.name],
		['Signals', (row) => String(row.count)],
		['Wins', (row) => String(row.wins)],
		['Hit rate', (row) => (row.hitRate === null ? '—' : `${row.hitRate.toFixed(1)}%`)],
		['Avg return', (row) => formatTradingPercent(row.meanReturn)],
		['Total return', (row) => formatTradingPercent(row.sum)],
	], rows).scroll);
	return panel;
};

const describeSignalShape = (signals) => {
	if (!signals.length) return 'No evaluated signals in the selected window.';
	const wins = signals.filter((signal) => signal.value > 0).length;
	const sum = signals.reduce((total, signal) => total + signal.value, 0);
	return `${signals.length} evaluated signals, ${wins} closed above entry, total return ${formatTradingPercent(sum)}.`;
};

const createLiveFeed = () => {
	const panel = createTradingPanelShell('live-feed-panel', 'Live event feed');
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

const createOrderAuditPanel = (button) => {
	const panel = createTradingPanelShell('order-audit-panel', 'Recent order audit');
	const list = element('div', { className: 'table-wrap' });
	const output = element('div', { className: 'response-block', text: 'No request sent.' });
	panel.append(button, list, output);
	return { panel, list, output };
};

const renderOrderAudit = (list, data) => {
	const records = Array.isArray(data && data.records) && data.records.length
		? data.records
		: (Array.isArray(data && data.audit) ? data.audit : []);
	list.replaceChildren();
	if (!records.length) {
		list.append(createEmptyState('No order mutations recorded yet.'));
		return;
	}
	// The rail column is narrow, so the table keeps a floor width and the wrapper scrolls
	// instead of `width: 100%` wrapping headers into unreadable fragments.
	const whenCell = (record) => (record && record.timestamp ? createTimestamp(record.timestamp) : '—');
	list.replaceChildren(createResultTable('Recent order audit', [
		['When', whenCell],
		['Symbol', (record) => formatOrderValue(record && record.symbol)],
		['Action', (record) => formatOrderValue(record && record.action)],
		['Status', (record) => formatOrderValue(record && record.status)],
		['Env', (record) => formatOrderValue(record && record.environment)],
	], records.slice(0, 20), 'data-table data-table-scroll').scroll);
};

const createQuickControl = (label, definition, body) => {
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

const createTradingView = (contract) => {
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
		'Server-computed aggregates from recorded outcomes. These are paper results on evaluated signals, not realised account profit.');
	const paperHost = element('div');
	const paperOutput = element('div', { className: 'response-block', text: '' });
	paperPanel.append(paperHost, paperOutput);

	const realPanelHost = element('div');
	const realOutput = element('div', { className: 'response-block', text: '' });
	const positionsPanel = createTradingPanelShell('positions-panel', 'Open positions',
		'Durable positions from recorded fills.');
	const positionsHost = element('div', { className: 'positions-host' });
	const positionsTicketHost = element('div', { className: 'positions-ticket-host' });
	const positionsOutput = element('div', { className: 'response-block', text: '' });
	positionsPanel.append(positionsHost, positionsTicketHost, positionsOutput);
	const analyticsOutput = element('div', { className: 'response-block', text: '' });
	main.append(paperPanel, realPanelHost, positionsPanel, realOutput);

	const curveHost = element('div');
	const barsHost = element('div');
	const symbolHost = element('div');
	const setupHost = element('div');
	const compareHost = element('div');
	main.append(curveHost, barsHost, symbolHost, setupHost, compareHost, analyticsOutput);

	const { panel: feedPanel, unsubscribe: unsubscribeFeed } = createLiveFeed();
	const auditButton = element('button', { className: 'quick-control', text: auditDefinition.label });
	auditButton.type = 'submit';
	const audit = createOrderAuditPanel(auditButton);
	const quickPanel = createTradingPanelShell('quick-controls-panel', 'Quick controls');
	const quickControls = element('div', { className: 'quick-controls' });
	const quickOutput = element('p', { className: 'quick-control-output request-state' });
	quickPanel.append(quickControls, quickOutput);
	rail.append(feedPanel, audit.panel, quickPanel);

	const mutationControls = [
		createQuickControl('Pause news monitor', { method: 'POST', path: '/api/news-monitor/pause', label: 'Pause news monitor', confirm: 'Pause the news monitor? Scheduled sweeps stop until you resume them.' }, {}),
		createQuickControl('Resume news monitor', { method: 'POST', path: '/api/news-monitor/resume', label: 'Resume news monitor', confirm: 'Resume the news monitor?' }, {}),
		createQuickControl('Run self-test', { method: 'POST', path: '/api/selftest/run', label: 'Run self-test' }, {}),
		createQuickControl('Send test alert', { method: 'POST', path: '/api/admin/test-alert', label: 'Send test alert', confirm: 'Send a test alert to every enabled channel?' }, {}),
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

	const loadEnvironment = (current) => sendRequest({
		definition: statusDefinition,
		path: statusDefinition.path,
		button: refresh,
		output: environmentOutput,
		isCurrent: () => current === generation,
		formatResponse: () => '',
	}).then((status) => {
		if (current === generation) applyEnvironment(status);
	});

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
		const resolved = resolveTradingWindowStats(summary, windowField.value);
		paperHost.replaceChildren(renderPaperKpiStrip(summary, 'Paper · signals', resolved));
		latestPaperState = { summary, failure: null, resolved };
		renderCompare(latestPaperState.summary, latestLedgerState.ledger, latestPaperState.failure, latestPaperState.resolved, latestLedgerState.failure);
	};

	const renderCompare = (summary, ledger, failure, resolved, ledgerFailure) => {
		compareHost.replaceChildren();
		const panel = createTradingPanelShell('paper-vs-real-panel', 'Paper vs real win rate',
			'Paper results come from evaluated signals; real results require a measured ledger. They are not interchangeable.');
		const grid = element('div', { className: 'paper-vs-real' });

		const paperColumn = element('div', { className: 'paper-vs-real-column' });
		paperColumn.append(element('h4', { text: 'Paper (evaluated signals)' }));
		const paperStats = asObject(resolved && resolved.stats);
		const paperHitRate = summary ? asFiniteNumber(paperStats.hitRatePercent) : null;
		const paperScope = describeTradingWindowScope(resolved);
		paperColumn.append(
			createTradingKpiCard('Hit rate', formatTradingHitRate(paperHitRate),
				summary
					? `From GET /api/outcomes/summary${paperScope ? ` · ${paperScope}` : ''}`
					: (failure ? failure.heading : 'No paper summary available'),
				'Paper · signals', 'status-disabled'),
		);

		const realColumn = element('div', { className: 'paper-vs-real-column' });
		realColumn.append(element('h4', { text: 'Real (trade ledger)' }));
		const realWinRate = ledger ? parseTradingDecimalNumber(ledger.winRate) : null;
		if (ledger && realWinRate !== null) {
			const closedTrades = parseTradingDecimalNumber(ledger.tradeCount);
			const meta = closedTrades !== null
				? `From GET /api/trading/pnl/summary · ${Math.trunc(closedTrades)} closed trades`
				: 'From GET /api/trading/pnl/summary';
			realColumn.append(createTradingKpiCard('Hit rate', formatTradingRatioPercent(realWinRate), meta, 'Measured', 'status-ready'));
		} else if (ledger) {
			realColumn.append(createTradingKpiCard('Hit rate', '—', 'From GET /api/trading/pnl/summary · no closed trades yet', 'Not measured', 'status-disabled'));
		} else {
			const reason = ledgerFailure ? ledgerFailure.heading : 'No trade ledger measurement available';
			realColumn.append(createTradingKpiCard('Hit rate', '—', reason, 'Not measured', 'status-disabled'));
		}

		grid.append(paperColumn, realColumn);
		panel.append(grid);
		compareHost.append(panel);
	};

	const renderSignalAnalytics = (records, windowKey) => {
		const signals = collectEvaluatedSignals(records, windowKey);
		const emptyText = 'No evaluated signals for this window yet, so the curve and breakdown are empty.';
		const scope = windowKey ? `${windowKey} window` : 'first available window per signal';

		if (!signals.length) {
			curveHost.replaceChildren(renderChartPanel('equity-panel', 'Cumulative signal return', 'Not account equity.', null, emptyText));
			barsHost.replaceChildren(renderChartPanel('daily-panel', 'Average daily signal return', 'Mean return per signal day.', null, emptyText));
			symbolHost.replaceChildren(renderAttributionPanel('attribution-symbols', 'P&L by symbol', 'Ranked worst to best.', [], 'Symbol'));
			setupHost.replaceChildren(renderAttributionPanel('attribution-setups', 'P&L by setup type', 'Ranked worst to best.', [], 'Setup type'));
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
			window.CabrosAdminCharts.lineChart(
				[{ label: 'Cumulative average signal return (%)', points: cumulative }],
				{ label: 'Cumulative average signal return', xKey: 'label', yKey: 'value', formatY: (value) => `${Number(value).toFixed(2)}%` },
			),
		));

		barsHost.replaceChildren(renderChartPanel(
			'daily-panel',
			'Average daily signal return',
			`Mean return per signal day across ${scope}. ${describeSignalShape(signals)}`,
			window.CabrosAdminCharts.barChart(
				daily.map((bucket) => ({ label: bucket.day, value: bucket.meanReturn })),
				{ label: 'Average daily signal return', valueKey: 'value', formatValue: (value) => `${Number(value).toFixed(2)}%` },
			),
		));

		symbolHost.replaceChildren(renderAttributionPanel(
			'attribution-symbols', 'P&L by symbol',
			`Derived from ${signals.length} evaluated signals in the ${scope}.`, summariseSignalsBy(signals, 'symbol'), 'Symbol',
		));
		setupHost.replaceChildren(renderAttributionPanel(
			'attribution-setups', 'P&L by setup type',
			`Derived from ${signals.length} evaluated signals in the ${scope}.`, summariseSignalsBy(signals, 'setupType'), 'Setup type',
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
			const windowKey = windowField.value || firstEvaluatedWindowKey(records);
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
			renderOrderAudit(audit.list, data);
		},
		formatResponse: ({ summary, status, elapsed }) => `${summary}\nHTTP ${status} · ${elapsed} ms`,
	});

	const renderPositions = (data) => {
		const payload = Array.isArray(data) ? { positions: data } : asObject(data);
		const positions = Array.isArray(payload.positions) ? payload.positions : [];
		const payloadEnv = payload.environment ? String(payload.environment) : '';
		const canClosePosition = Boolean(activeEnvironment && payloadEnv && payloadEnv === activeEnvironment);
		positionsHost.replaceChildren();
		positionsTicketHost.replaceChildren();

		const metaRow = element('div', { className: 'badge-row' });
		if (payloadEnv) metaRow.append(formatOrderEnvironment(payloadEnv));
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

		const unmatchedNotice = createUnmatchedSellNotice(payload.unmatchedSellQty);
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
			}).then((panel) => {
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

	detachActiveViewPoll = () => {
		generation += 1;
		unsubscribeFeed();
	};

	applyFilterParams(readConsoleParams());
	loadAll();
	return wrap;
};

const renderView = async (name) => {
	const view = document.getElementById('view');
	if (typeof detachActiveViewPoll === 'function') detachActiveViewPoll();
	detachActiveViewPoll = null;
	resetFilterScopes();
	view.replaceChildren(createLoadingState('Loading API contract…'));
	try {
		const contract = await loadContract();
		view.replaceChildren();
		if (name === 'playground') {
			renderPlayground(contract, view);
			return;
		}
		if (name === 'overview') {
			view.append(createOverviewDashboard());
			return;
		}
		if (name === 'status') {
			view.append(createStatusExplorer());
			return;
		}
		if (name === 'diagnostics') {
			view.append(createDiagnosticsView());
			return;
		}
		if (name === 'newsMonitor') {
			view.append(createNewsMonitorView());
			return;
		}
		if (name === 'whatChanged') {
			view.append(createWhatChangedView());
			return;
		}
		const headingKey = `views.${name}`;
		const headingText = typeof i18n !== 'undefined' ? i18n.t(headingKey) : null;
		view.append(element('h2', { text: (headingText && headingText !== headingKey) ? headingText : (name[0].toUpperCase() + name.slice(1)) }));
		if (name === 'trading') {
			view.append(createTradingView(contract));
			return;
		}
		if (name === 'alerts') {
			view.append(createAlertPreviewForm());
			view.append(createAlertListForm());
			const summaryForm = createAlertSummaryForm();
			view.append(summaryForm, createAlertExportForm(summaryForm.reportFields));
			VIEW_ACTIONS.alerts.forEach((definition) => view.append(createOperationForm(contract, definition)));
			return;
		}
		if (name === 'analytics') {
			view.append(window.CabrosAdminAnalytics.createView({
				element, addField, sendRequest, toIsoTimestamp, toDateTimeLocal, registerFilterScope, syncConsoleUrlFromFilters,
				createLoadingState, showError, createMetricCard, createResultTable,
				formatJobValue, displayLabel, parseAlertExportResponse, charts: window.CabrosAdminCharts,
			}));
			return;
		}
		if (name === 'feedback') {
			view.append(window.CabrosAdminFeedback.createView({
				element, addField, sendRequest, toIsoTimestamp, toDateTimeLocal, reportWindowDefaults,
				registerFilterScope, syncConsoleUrlFromFilters, createLoadingState, createEmptyState,
				showError, createMetricCard, createResultTable, formatJobValue, displayLabel,
				getElement, charts: window.CabrosAdminCharts,
			}));
			return;
		}
		if (name === 'symbolAnalysis') {
			view.append(window.CabrosAdminSymbolAnalysis.createView({
				element, addField, sendRequest, toIsoTimestamp, toDateTimeLocal,
				registerFilterScope, syncConsoleUrlFromFilters, createLoadingState, createEmptyState,
				showError, createMetricCard, createResultTable, createTimestamp, statusTone, formatJobValue, getElement,
			}));
			return;
		}
		if (name === 'outcomes') {
			view.append(createOutcomesListForm());
			view.append(createOutcomesSummaryForm());
			view.append(createOutcomesCalibrationForm());
			return;
		}
		if (name === 'jobs') {
			const status = createJobStatusForm();
			view.append(createJobListForm(contract, status.selectJob));
			VIEWS.jobs.forEach((definition) => view.append(createJobCreateForm(contract, definition, (jobId) => {
				status.selectJob(jobId, { autoLoad: true });
			})));
			view.append(status.form);
			return;
		}
		if (name === 'orders') {
			view.append(createSpotBracketForm());
			view.append(createOrderListForm());
			view.append(createOrderLookupForm());
			return;
		}
		if (name === 'presets') {
			let updateForm = null;
			let listForm = null;
			const onEdit = (preset) => {
				if (updateForm && typeof updateForm.populatePreset === 'function') {
					updateForm.populatePreset(preset);
					if (typeof updateForm.scrollIntoView === 'function') {
						updateForm.scrollIntoView({ behavior: 'smooth' });
					}
					if (updateForm.elements?.name && typeof updateForm.elements.name.focus === 'function') {
						updateForm.elements.name.focus();
					}
				}
			};
			const onStorageUpdate = (storage) => {
				if (listForm && typeof listForm.updateStorage === 'function') {
					listForm.updateStorage(storage);
				}
			};
			const onPresetMutated = async (storage) => {
				if (storage) onStorageUpdate(storage);
				if (listForm && typeof listForm.refresh === 'function') {
					await listForm.refresh();
				}
			};
			listForm = createPresetListForm(contract, { onEdit, onStorageUpdate });
			view.append(listForm);

			VIEWS.presets.forEach((definition) => {
				if (definition.method === 'GET') return;
				const form = createOperationForm(contract, definition, {
					onStorageUpdate: onPresetMutated,
					onSuccess: () => {
						if (listForm && typeof listForm.refresh === 'function') listForm.refresh();
					},
				});
				view.append(form);
			});

			VIEW_ACTIONS.presets.forEach((definition) => {
				const form = createOperationForm(contract, definition, {
					onStorageUpdate: onPresetMutated,
					onSuccess: () => {
						if (listForm && typeof listForm.refresh === 'function') listForm.refresh();
					},
				});
				if (definition.method === 'PUT') {
					updateForm = form;
				}
				view.append(form);
			});
			return;
		}
		if (name === 'subscribers') {
			let updateForm = null;
			let listForm = null;
			const onEdit = (subscriber) => {
				if (updateForm && typeof updateForm.populateSubscriber === 'function') {
					updateForm.populateSubscriber(subscriber);
					if (typeof updateForm.scrollIntoView === 'function') {
						updateForm.scrollIntoView({ behavior: 'smooth' });
					}
					if (updateForm.elements?.url && typeof updateForm.elements.url.focus === 'function') {
						updateForm.elements.url.focus();
					}
				}
			};
			const onStorageUpdate = (storage) => {
				if (listForm && typeof listForm.updateStorage === 'function') {
					listForm.updateStorage(storage);
				}
			};
			const onSubscriberMutated = async (storage) => {
				if (storage) onStorageUpdate(storage);
				if (listForm && typeof listForm.refresh === 'function') {
					await listForm.refresh();
				}
			};
			listForm = createSubscriberListForm(contract, { onEdit, onStorageUpdate });
			view.append(listForm);

			VIEWS.subscribers.forEach((definition) => {
				if (definition.method === 'GET') return;
				const form = createOperationForm(contract, definition, {
					onStorageUpdate: onSubscriberMutated,
					onSuccess: () => {
						if (listForm && typeof listForm.refresh === 'function') listForm.refresh();
					},
				});
				view.append(form);
			});

			VIEW_ACTIONS.subscribers.forEach((definition) => {
				const form = createOperationForm(contract, definition, {
					onStorageUpdate: onSubscriberMutated,
					onSuccess: () => {
						if (listForm && typeof listForm.refresh === 'function') listForm.refresh();
					},
				});
				if (definition.method === 'PATCH' || definition.method === 'PUT') {
					updateForm = form;
				}
				view.append(form);
			});
			return;
		}
		if (name === 'analysis') {
			const definitions = [...(VIEWS[name] || []), ...(VIEW_ACTIONS[name] || [])];
			definitions.forEach((definition) => {
				const path = definition.path;
				if (path === '/api/webhook/expanded-analysis-alert') {
					view.append(createStructuredAnalysisForm(contract, definition, buildExpandedAnalysisForm));
				} else if (path === '/api/webhook/market-scanner-alert') {
					view.append(createStructuredAnalysisForm(contract, definition, buildMarketScannerForm));
				} else if (path === '/api/webhook/volume-confirmation') {
					view.append(createStructuredAnalysisForm(contract, definition, buildVolumeConfirmationForm));
				} else if (path === '/api/webhook/symbol-analysis') {
					view.append(createStructuredAnalysisForm(contract, definition, buildSymbolAnalysisForm));
				} else if (path === '/api/news-monitor') {
					view.append(createStructuredAnalysisForm(contract, definition, buildNewsMonitorForm));
				} else {
					view.append(createOperationForm(contract, definition));
				}
			});
			return;
		}
		[...(VIEWS[name] || []), ...(VIEW_ACTIONS[name] || [])]
			.forEach((definition) => view.append(createOperationForm(contract, definition)));
	} catch (error) {
		showError(view, `Unable to load the API contract: ${error.message}`);
	}
};

const handleAlertDeepLink = (alertId) => {
	if (!alertId || typeof document === 'undefined' || !document) return;
	const viewNode = document.getElementById('view');
	if (!viewNode) return;
	const alertInput = (typeof viewNode.querySelector === 'function')
		? (viewNode.querySelector('input[name="path-alertId"]') || viewNode.querySelector('input[name=path-alertId]'))
		: null;
	if (alertInput) {
		alertInput.value = alertId;
		let form = alertInput.parentNode;
		while (form && form.tagName !== 'FORM') {
			form = form.parentNode;
		}
		if (form) {
			if (typeof form.dispatch === 'function') {
				form.dispatch('submit');
			} else if (typeof form.requestSubmit === 'function') {
				form.requestSubmit();
			} else if (typeof form.dispatchEvent === 'function') {
				const event = (typeof Event === 'function')
					? new Event('submit', { cancelable: true, bubbles: true })
					: { type: 'submit' };
				form.dispatchEvent(event);
			}
		}
	}
};

const navigateToView = (name, { history: historyMode = 'push', alertId = null, hash = null } = {}) => {
	if (authState.enabled && !authState.user) return showSignedOutState();
	const target = resolveConsoleView(name);
	currentConsoleView = target;
	markActiveView(target);
	setViewTitle(target);
	if (historyMode !== 'none') {
		const carried = historyMode === 'push' ? {} : filterParamsForView(target, readConsoleParams());
		let targetHash = hash;
		if (!targetHash) {
			if (target === 'alerts' && alertId) {
				targetHash = `#/alerts/${encodeURIComponent(String(alertId))}/trade`;
			} else if (historyMode === 'replace') {
				const currentHashState = parseConsoleHash(readConsoleHash());
				if (currentHashState && !currentHashState.unrecognised && currentHashState.view === target) {
					targetHash = currentHashState.raw;
				}
			}
		}
		writeConsoleUrl(buildConsoleUrl(target, carried, targetHash), { replace: historyMode === 'replace' });
	}
	return renderView(target).then(() => {
		applyFilterParams(readConsoleParams());
		bindFilterScopeListeners();
		moveFocusToView(target);
		const activeUrlState = readConsoleUrlState();
		const targetAlertId = alertId || (activeUrlState.view === 'alerts' ? activeUrlState.alertId : null);
		if (target === 'alerts' && targetAlertId) {
			handleAlertDeepLink(targetAlertId);
		}
	});
};

const handleConsolePopState = () => {
	const state = readConsoleUrlState();
	navigateToView(state.view, { history: 'none', alertId: state.alertId });
};

const canonicaliseConsoleUrl = () => {
	const state = readConsoleUrlState();
	if (!state.viewRequested || state.viewRecognised) return;
	writeConsoleUrl(buildConsoleUrl(state.view, filterParamsForView(state.view, state.params)), { replace: true });
};

const markActiveView = (name) => {
	if (typeof document === 'undefined' || !document) return;
	const buttons = document.querySelectorAll('[data-view]');
	buttons.forEach((button) => button.removeAttribute('aria-current'));
	[...buttons].find((button) => button.dataset.view === name)?.setAttribute('aria-current', 'page');
};

const setViewTitle = (name) => {
	if (typeof document === 'undefined' || !document) return;
	const viewKey = `views.${name}`;
	const translated = typeof i18n !== 'undefined' ? i18n.t(viewKey) : null;
	const label = (translated && translated !== viewKey) ? translated : (VIEW_TITLES[name] || (name ? name[0].toUpperCase() + name.slice(1) : ''));
	document.title = label ? `${label} · ${CONSOLE_TITLE_BASE}` : CONSOLE_TITLE_BASE;
	const status = getElement('view-status');
	if (status) {
		const suffix = (typeof i18n !== 'undefined' && i18n.t('shell.viewSuffix')) || 'view';
		status.textContent = label ? `${label} ${suffix}` : '';
	}
};

const moveFocusToView = (name) => {
	if (typeof document === 'undefined' || !document) return;
	const view = document.getElementById('view');
	if (!view) return;
	if (view.tabIndex === undefined || view.tabIndex === null) {
		try { view.tabIndex = -1; } catch (_) { /* readonly in some test envs */ }
	}
	if (typeof view.focus === 'function') {
		try { view.focus(); } catch (_) { /* focus is best-effort */ }
	}
};

const setKeyFieldError = (message) => {
	const apiKey = getElement('api-key');
	const keyState = getElement('key-state');
	if (!apiKey || !keyState) return;
	keyState.className = 'response-error';
	keyState.textContent = message;
	apiKey.setAttribute('aria-invalid', 'true');
};

const clearKeyFieldError = () => {
	const apiKey = getElement('api-key');
	const keyState = getElement('key-state');
	if (!apiKey || !keyState) return;
	keyState.className = 'request-state';
	apiKey.removeAttribute('aria-invalid');
};

// Session-only by contract: with Firebase admin auth on, the key stays in this tab's
// memory for API-key-only webhook operations; otherwise it lives in sessionStorage.
// Either way it is only ever sent as the x-api-key header, never in a URL.
const saveLegacyApiKey = () => {
	const apiKey = getElement('api-key');
	const keyState = getElement('key-state');
	if (!apiKey || !keyState) return false;
	// The trim is an explicit precondition, not part of the fallback: native `required`
	// accepts an all-whitespace value, and such a key is useless.
	if (!isFieldValid(apiKey) || !String(apiKey.value == null ? '' : apiKey.value).trim()) {
		setKeyFieldError('Enter an API key to use it for this session.');
		return false;
	}
	clearKeyFieldError();
	if (authState.enabled) {
		keyState.textContent = 'API key kept only in memory for webhook operations.';
		return true;
	}
	try {
		sessionStorage.setItem('cabros-admin-api-key', apiKey.value);
		keyState.textContent = 'API key saved for this browser session.';
	} catch (error) {
		keyState.textContent = `Could not save the API key: ${error.message}`;
	}
	return true;
};

const handleLegacyKeySubmit = (event) => {
	event.preventDefault();
	if (saveLegacyApiKey()) setupSseStream();
};

const setupLegacyConsole = ({ persist = true } = {}) => {
	const apiKey = getElement('api-key');
	const keyState = getElement('key-state');
	if (!apiKey || !keyState) return;
	if (persist) {
		try {
			apiKey.value = sessionStorage.getItem('cabros-admin-api-key') || '';
		} catch (_) {
			keyState.textContent = 'Session storage is unavailable; the key will remain in this tab only.';
		}
	} else {
		keyState.textContent = 'API key is used only for webhook operations and is not stored.';
	}

	apiKey.addEventListener('input', clearKeyFieldError);

	getElement('clear-key')?.addEventListener('click', () => {
		apiKey.value = '';
		if (!persist) {
			keyState.textContent = 'API key cleared from the form.';
			return;
		}
		try {
			sessionStorage.removeItem('cabros-admin-api-key');
			keyState.textContent = 'API key cleared.';
		} catch (error) {
			keyState.textContent = `API key cleared from the form; session storage failed: ${error.message}`;
		}
	});
};

const BANNER_FETCH_TIMEOUT_MS = 4000;

const fetchEnvironmentBanner = async () => {
	if (!window.fetch || typeof AbortController === 'undefined') return null;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), BANNER_FETCH_TIMEOUT_MS);
	try {
		const base = getApiBaseUrl();
		const url = `${base || ''}/api/banner`;
		const response = await fetch(url, {
			method: 'GET',
			signal: controller.signal,
			headers: { Accept: 'application/json' },
		});
		if (!response.ok) return null;
		return await response.json();
	} catch (_) {
		return null;
	} finally {
		clearTimeout(timer);
	}
};

const renderEnvironmentBanner = (banner) => {
	const host = getElement('environment-banner');
	if (!host) return;
	if (!banner || !banner.environment) {
		host.hidden = true;
		host.replaceChildren();
		return;
	}
	const isPreviewLike = String(banner.environment).toLowerCase() !== 'production';
	if (!isPreviewLike) {
		host.hidden = true;
		host.replaceChildren();
		return;
	}
	const tone = String(banner.environment).toLowerCase() === 'development' ? 'danger' : 'warning';
	host.dataset.tone = tone;
	const label = element('div');
	label.append(element('strong', { text: `${banner.environment} deployment` }));
	if (banner.commit) label.append(element('span', { text: ' · commit ' }), element('code', { text: String(banner.commit).slice(0, 8) }));
	if (banner.name) label.append(element('span', { text: ` · ${banner.name}` }));
	const actions = element('div', { className: 'banner-actions' });
	const copyButton = element('button', { type: 'button', className: 'banner-copy', text: 'Copy preview URL' });
	copyButton.addEventListener('click', () => copyToClipboard(getApiBaseUrl() || window.location.origin, copyButton));
	actions.append(copyButton);
	host.replaceChildren(label, actions);
	host.hidden = false;
};

const initializeEnvironmentBanner = async () => {
	const banner = await fetchEnvironmentBanner();
	if (banner) renderEnvironmentBanner(banner);
};

const setupSidebarToggle = () => {
	const toggle = getElement('toggle-sidebar');
	const shell = getElement('console-shell');
	if (!toggle || !shell) return;
	const LABELS = { expanded: 'Collapse sidebar', collapsed: 'Expand sidebar' };
	const apply = (collapsed) => {
		if (collapsed) shell.setAttribute('data-sidebar', 'collapsed');
		else shell.removeAttribute('data-sidebar');
		toggle.textContent = collapsed
			? (typeof i18n !== 'undefined' ? i18n.t('shell.expandSidebar') : LABELS.collapsed)
			: (typeof i18n !== 'undefined' ? i18n.t('shell.collapseSidebar') : LABELS.expanded);
		toggle.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
	};
	let initialCollapsed = false;
	try {
		initialCollapsed = sessionStorage.getItem('cabros-admin-sidebar-collapsed') === 'true';
	} catch (_) {
		initialCollapsed = false;
	}
	apply(initialCollapsed);
	toggle.addEventListener('click', () => {
		const collapsed = shell.getAttribute('data-sidebar') === 'collapsed';
		apply(!collapsed);
		try {
			sessionStorage.setItem('cabros-admin-sidebar-collapsed', String(!collapsed));
		} catch (_) {
			// A collapsed sidebar is cosmetic, so a storage failure must not block the toggle.
		}
	});
};

const updateShellTranslations = () => {
	if (typeof document === 'undefined' || !document) return;
	const query = (sel) => (typeof document.querySelector === 'function'
		? document.querySelector(sel)
		: (document.querySelectorAll ? document.querySelectorAll(sel)[0] : null));

	const eyebrow = query('.brand-lockup .eyebrow');
	if (eyebrow) eyebrow.textContent = i18n.t('shell.operations');

	const navButtons = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('[data-view]') : [];
	navButtons.forEach((btn) => {
		const view = btn.dataset?.view;
		const navText = typeof btn.querySelector === 'function'
			? btn.querySelector('.nav-text')
			: (btn.querySelectorAll ? btn.querySelectorAll('.nav-text')[0] : null);
		if (navText && view) {
			const key = `nav.${view}`;
			const text = i18n.t(key);
			if (text && text !== key) navText.textContent = text;
		}
	});

	const navLabel = query('.console-nav .nav-label');
	if (navLabel) navLabel.textContent = i18n.t('shell.workspace');
	const sidebarNote = query('.sidebar-note');
	if (sidebarNote) sidebarNote.textContent = i18n.t('shell.sidebarNote');

	const topbarEyebrow = query('.topbar .eyebrow');
	if (topbarEyebrow) topbarEyebrow.textContent = i18n.t('shell.operatorWorkspace');
	const topbarTitle = query('.topbar .topbar-title');
	if (topbarTitle) topbarTitle.textContent = i18n.t('shell.topbarTitle');

	const clearKey = getElement('clear-key');
	if (clearKey) clearKey.textContent = i18n.t('shell.clearKey');

	const toggle = getElement('toggle-sidebar');
	const shell = getElement('console-shell');
	if (toggle && shell) {
		const collapsed = typeof shell.getAttribute === 'function'
			? shell.getAttribute('data-sidebar') === 'collapsed'
			: shell.attributes?.['data-sidebar'] === 'collapsed';
		toggle.textContent = collapsed ? i18n.t('shell.expandSidebar') : i18n.t('shell.collapseSidebar');
	}

	const authTitle = getElement('firebase-auth-title');
	if (authTitle) authTitle.textContent = i18n.t('auth.adminSignIn');
	const emailLabel = query('label[for="auth-email"]');
	if (emailLabel) emailLabel.textContent = i18n.t('auth.email');
	const passLabel = query('label[for="auth-password"]');
	if (passLabel) passLabel.textContent = i18n.t('auth.password');
	const signInBtn = getElement('sign-in');
	if (signInBtn) signInBtn.textContent = i18n.t('auth.signIn');
	const signOutBtn = getElement('sign-out');
	if (signOutBtn) signOutBtn.textContent = i18n.t('auth.signOut');

	const connTitle = getElement('connection-title');
	if (connTitle) connTitle.textContent = i18n.t('auth.sessionAccess');
	const connChip = query('#legacy-connection .security-chip');
	if (connChip) connChip.textContent = i18n.t('auth.sessionOnly');
	const apiKeyLabel = query('label[for="api-key"]');
	if (apiKeyLabel) apiKeyLabel.textContent = i18n.t('auth.apiKey');
	const saveKeyBtn = getElement('save-key');
	if (saveKeyBtn) saveKeyBtn.textContent = i18n.t('auth.useKeyForSession');

	const langSelect = getElement('admin-lang');
	if (langSelect) langSelect.value = i18n.getLocale();

	if (typeof currentConsoleView === 'string') {
		setViewTitle(currentConsoleView);
	}
};

document.addEventListener('DOMContentLoaded', async () => {
	const initialLocale = i18n.resolveLocale();
	i18n.setLocale(initialLocale, { persist: false });
	if (typeof document !== 'undefined' && document && document.documentElement) {
		document.documentElement.lang = initialLocale;
		document.documentElement.setAttribute('lang', initialLocale);
	}

	const langSelect = getElement('admin-lang');
	if (langSelect) {
		langSelect.value = initialLocale;
		langSelect.addEventListener('change', (event) => {
			const newLocale = i18n.setLocale(event.target.value);
			if (typeof document !== 'undefined' && document && document.documentElement) {
				document.documentElement.lang = newLocale;
				document.documentElement.setAttribute('lang', newLocale);
			}
			updateShellTranslations();
			if (typeof currentConsoleView === 'string') {
				const state = readConsoleUrlState();
				navigateToView(currentConsoleView, { history: 'replace', alertId: state.alertId });
			}
		});
	}
	updateShellTranslations();

	const view = getElement('view');
	if (view) view.replaceChildren(createLoadingState('Checking authentication…'));
	document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => navigateToView(button.dataset.view)));
	setupSidebarToggle();
	if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		window.addEventListener('popstate', handleConsolePopState);
		window.addEventListener('hashchange', handleConsolePopState);
	}
	canonicaliseConsoleUrl();

	// Both credential forms are real <form> elements with no action, so this listener
	// is what stops Enter from performing a native GET that would put the password or
	// the API key in the URL. It must therefore exist before either card is revealed
	// and before the first await below.
	getElement('auth-form')?.addEventListener('submit', handleFirebaseCredentialSubmit);
	CREDENTIAL_FIELD_IDS.forEach((id) => getElement(id)?.addEventListener('input', clearCredentialError));
	getElement('connection-form')?.addEventListener('submit', handleLegacyKeySubmit);
	getElement('clear-key')?.addEventListener('click', () => {
		disconnectSse();
	});

	initializeEnvironmentBanner();
	const config = await loadAuthConfig();
	if (config.enabled) {
		await setupFirebaseAuth(config);
		return;
	}

	authState = { enabled: false, auth: null, user: null, role: 'admin.operator' };
	setHidden('firebase-auth', true);
	setHidden('legacy-connection', false);
	setupLegacyConsole();
	if (getElement('api-key')?.value) setupSseStream();
	const initialRequested = readConsoleUrlState();
	navigateToView(initialRequested.view, { history: 'none', alertId: initialRequested.alertId });

});
