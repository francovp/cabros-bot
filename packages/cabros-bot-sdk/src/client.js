'use strict';

const { CabrosBotError, CabrosBotTimeoutError, CabrosBotNetworkError } = require('./errors');

const DEFAULT_TIMEOUT_MS = 30000;
const EMPTY_BODY = Symbol('empty response body');

/**
 * @template T
 * @typedef {Object} SdkResponse
 * @property {T} data Parsed response body (or null for empty/304 responses).
 * @property {number} status HTTP status code.
 * @property {boolean} idempotencyReplay True only when the server returns `Idempotency-Replay: true`.
 * @property {string|null} etag Server response ETag, or null when absent.
 */

/**
 * @typedef {Object} RequestOptions
 * @property {string} [idempotencyKey] Idempotency key sent in the `Idempotency-Key` header.
 * @property {string} [requestId] Correlation ID sent in the `X-Request-Id` header.
 * @property {string} [ifNoneMatch] ETag sent in the `If-None-Match` header for conditional GETs.
 * @property {number} [timeoutMs] Per-request timeout override in milliseconds.
 */

/**
 * @typedef {Object} CabrosBotClientConfig
 * @property {string} baseUrl Base URL of the Cabros Bot server (e.g. `https://bot.example.com`).
 * @property {string} apiKey API key sent exclusively in the `x-api-key` header.
 * @property {typeof fetch} [fetchImpl] Optional custom fetch implementation (defaults to `globalThis.fetch`).
 * @property {number} [timeoutMs] Default request timeout in milliseconds (defaults to 30000).
 */

function buildQueryString(params) {
	if (!params || typeof params !== 'object') return '';
	const searchParams = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null) continue;
		searchParams.set(key, String(value));
	}
	const qs = searchParams.toString();
	return qs ? `?${qs}` : '';
}

function normalizePathParam(name, value) {
	if (typeof value !== 'string' || !value.trim()) {
		throw new CabrosBotError(`${name} must be a non-empty string`, {
			code: 'INVALID_ARGUMENT',
			retryable: false,
		});
	}
	return encodeURIComponent(value.trim());
}

function readHeader(headers, name) {
	if (!headers) return null;
	if (typeof headers.get === 'function') {
		return headers.get(name);
	}
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) {
			return typeof value === 'string' ? value : String(value);
		}
	}
	return null;
}

async function parseResponseBody(response) {
	if (response.status === 204 || response.status === 304) {
		return null;
	}
	const contentType = (readHeader(response.headers, 'content-type') || '').toLowerCase();
	const text = typeof response.text === 'function' ? await response.text() : '';
	if (!text) return EMPTY_BODY;
	const trimmed = text.trimStart();
	if (
		contentType.includes('application/json') ||
		contentType.includes('+json') ||
		trimmed.startsWith('{') ||
		trimmed.startsWith('[')
	) {
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}
	return text;
}

/**
 * Official thin Node.js client for the Cabros Bot HTTP API.
 * Uses native `fetch` with `AbortController` timeouts and `x-api-key` header auth.
 */
class CabrosBotClient {
	/** @type {string} */
	#apiKey;

	/**
	 * @param {CabrosBotClientConfig} config
	 */
	constructor(config) {
		if (!config || typeof config !== 'object') {
			throw new TypeError('CabrosBotClient requires a configuration object');
		}
		if (typeof config.baseUrl !== 'string' || !config.baseUrl.trim()) {
			throw new TypeError('CabrosBotClient requires a non-empty baseUrl');
		}
		if (typeof config.apiKey !== 'string' || !config.apiKey.trim()) {
			throw new TypeError('CabrosBotClient requires a non-empty apiKey');
		}

		const fetchImpl = config.fetchImpl || globalThis.fetch;
		if (typeof fetchImpl !== 'function') {
			throw new TypeError('CabrosBotClient requires a fetch implementation');
		}

		const timeoutMs = config.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : config.timeoutMs;
		if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw new TypeError('CabrosBotClient timeoutMs must be a positive finite number');
		}

		let baseUrl = config.baseUrl.trim();
		while (baseUrl.endsWith('/')) {
			baseUrl = baseUrl.slice(0, -1);
		}
		this._baseUrl = baseUrl;
		this.#apiKey = config.apiKey;
		this._fetch = fetchImpl;
		this._timeoutMs = timeoutMs;
	}

	/**
	 * Execute an authenticated HTTP request against the Cabros Bot API.
	 * @template T
	 * @param {{
	 *   method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE',
	 *   path: string,
	 *   query?: Record<string, unknown>,
	 *   body?: unknown,
	 *   contentType?: string,
	 *   options?: RequestOptions,
	 * }} params
	 * @returns {Promise<SdkResponse<T>>}
	 */
	async _request({ method, path, query, body, contentType, options = {} }) {
		const timeoutMs = options.timeoutMs === undefined ? this._timeoutMs : options.timeoutMs;
		if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw new TypeError('timeoutMs must be a positive finite number');
		}

		const url = `${this._baseUrl}${path}${buildQueryString(query)}`;
		/** @type {Record<string, string>} */
		const headers = {
			'x-api-key': this.#apiKey,
			Accept: 'application/json',
		};

		const idempotencyKey = options.idempotencyKey || options['idempotency-key'];
		if (typeof idempotencyKey === 'string' && idempotencyKey.trim()) {
			headers['Idempotency-Key'] = idempotencyKey.trim();
		}
		if (typeof options.requestId === 'string' && options.requestId.trim()) {
			headers['X-Request-Id'] = options.requestId.trim();
		}
		if (typeof options.ifNoneMatch === 'string' && options.ifNoneMatch.trim()) {
			headers['If-None-Match'] = options.ifNoneMatch.trim();
		}

		/** @type {RequestInit} */
		const init = {
			method,
			headers,
			redirect: 'manual',
		};

		if (body !== undefined) {
			if (contentType === 'text/plain' && typeof body === 'string') {
				headers['Content-Type'] = 'text/plain';
				init.body = body;
			} else {
				headers['Content-Type'] = 'application/json';
				init.body = JSON.stringify(body);
			}
		}

		const controller = new AbortController();
		init.signal = controller.signal;
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		let response;
		let parsedBody;
		try {
			response = await this._fetch(url, init);
			parsedBody = await parseResponseBody(response);
		} catch (error) {
			if (error && error.name === 'AbortError') {
				throw new CabrosBotTimeoutError(timeoutMs, {
					requestId: options.requestId || null,
					cause: error,
				});
			}
			throw new CabrosBotNetworkError(error && error.message ? error.message : 'Network request failed', {
				requestId: options.requestId || null,
				cause: error,
			});
		} finally {
			clearTimeout(timer);
		}
		const emptyBody = parsedBody === EMPTY_BODY;
		if (emptyBody) parsedBody = null;

		const mediaType = (readHeader(response.headers, 'content-type') || '').split(';')[0].trim().toLowerCase();
		const errorEnvelope =
			(mediaType === 'application/json' || mediaType.endsWith('+json')) &&
			parsedBody &&
			typeof parsedBody === 'object' &&
			!Array.isArray(parsedBody) &&
			(typeof parsedBody.error === 'string' ||
				typeof parsedBody.message === 'string' ||
				typeof parsedBody.code === 'string')
				? parsedBody
				: null;
		const responseRequestId =
			readHeader(response.headers, 'x-request-id') ||
			(errorEnvelope && typeof errorEnvelope.requestId === 'string' ? errorEnvelope.requestId : null);

		if (
			response.type === 'opaqueredirect' ||
			(response.status >= 300 && response.status < 400 && response.status !== 304)
		) {
			throw new CabrosBotError('HTTP redirects are blocked to protect API credentials', {
				status: response.status || null,
				code: 'REDIRECT_BLOCKED',
				requestId: responseRequestId,
				retryable: false,
			});
		}

		if (!response.ok && response.status !== 304) {
			const errorMessage =
				(errorEnvelope && (errorEnvelope.error || errorEnvelope.message)) ||
				`Cabros Bot API error (HTTP ${response.status})`;
			const errorCode = errorEnvelope && typeof errorEnvelope.code === 'string' ? errorEnvelope.code : null;
			const retryable =
				errorEnvelope && typeof errorEnvelope.retryable === 'boolean'
					? errorEnvelope.retryable
					: response.status >= 500 || response.status === 429;

			throw new CabrosBotError(String(errorMessage), {
				status: response.status,
				code: errorCode,
				requestId: responseRequestId,
				retryable,
				details:
					errorEnvelope &&
					Number.isFinite(errorEnvelope.retryAfterSeconds) &&
					errorEnvelope.retryAfterSeconds >= 0
						? { retryAfterSeconds: errorEnvelope.retryAfterSeconds }
						: undefined,
			});
		}

		if (response.status !== 204 && response.status !== 304 && !(response.status === 205 && emptyBody)) {
			if (
				!(mediaType === 'application/json' || mediaType.endsWith('+json')) ||
				!parsedBody ||
				typeof parsedBody !== 'object' ||
				Array.isArray(parsedBody)
			) {
				throw new CabrosBotError('Invalid JSON object response from Cabros Bot API', {
					status: response.status,
					code: 'INVALID_RESPONSE',
					retryable: false,
				});
			}
		}

		const replayHeader = readHeader(response.headers, 'idempotency-replay');
		const idempotencyReplay = typeof replayHeader === 'string' && replayHeader.toLowerCase() === 'true';

		return {
			data: /** @type {T} */ (parsedBody),
			status: response.status,
			idempotencyReplay,
			etag: readHeader(response.headers, 'etag') ?? null,
		};
	}

	/**
	 * Deliver an alert (`POST /api/webhook/alert`).
	 * @param {string|Record<string, unknown>} input Alert text or structured alert payload.
	 * @param {RequestOptions & {
	 *   dryRun?: boolean,
	 *   autoTrade?: boolean,
	 *   useTradingViewData?: boolean,
	 *   signalClass?: string,
	 * }} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	sendAlert(input, options = {}) {
		if (options.dryRun === 'cost' || options.dryRun === 'estimate') {
			throw new CabrosBotError(
				'sendAlert only supports boolean dryRun; cost estimation is not supported on /api/webhook/alert',
				{ code: 'INVALID_ARGUMENT', retryable: false },
			);
		}
		const hasBodyAutoTrade = Boolean(
			input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'autoTrade'),
		);
		const hasOptionAutoTrade = options.autoTrade !== undefined;
		if (
			hasBodyAutoTrade &&
			hasOptionAutoTrade &&
			typeof input.autoTrade === 'boolean' &&
			typeof options.autoTrade === 'boolean' &&
			input.autoTrade !== options.autoTrade
		) {
			throw new CabrosBotError('sendAlert received conflicting autoTrade values in input body and options', {
				code: 'INVALID_ARGUMENT',
				retryable: false,
			});
		}
		const isPlainText = typeof input === 'string';
		const query = {
			dryRun: options.dryRun,
			autoTrade: options.autoTrade,
			useTradingViewData: options.useTradingViewData,
			signalClass: options.signalClass,
		};
		return this._request({
			method: 'POST',
			path: '/api/webhook/alert',
			query,
			body: input,
			contentType: isPlainText ? 'text/plain' : 'application/json',
			options,
		});
	}

	/**
	 * Deliver a generic message (`POST /api/webhook/message`).
	 * @param {string|Record<string, unknown>} input Message string or structured message payload.
	 * @param {RequestOptions & { dryRun?: boolean }} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	sendMessage(input, options = {}) {
		const body = typeof input === 'string' ? { message: input } : input;
		return this._request({
			method: 'POST',
			path: '/api/webhook/message',
			query: { dryRun: options.dryRun },
			body,
			options,
		});
	}

	/**
	 * Replay a stored alert (`POST /api/alerts/:alertId/replay`).
	 * @param {string} alertId Stored alert identifier.
	 * @param {{ channels?: string[], dryRun?: boolean }} [input]
	 * @param {RequestOptions & { reEnrich?: boolean, dryRun?: boolean }} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	replayAlert(alertId, input = {}, options = {}) {
		const safeId = normalizePathParam('alertId', alertId);
		return this._request({
			method: 'POST',
			path: `/api/alerts/${safeId}/replay`,
			query: {
				reEnrich: options.reEnrich,
				dryRun: options.dryRun,
			},
			body: input,
			options,
		});
	}

	/**
	 * Create an asynchronous TradingView analysis or market-scanner job (`POST /api/jobs/tradingview-analysis`).
	 * @param {string|Record<string, unknown>} type Job type (`expanded-analysis` | `market-scanner`) or full payload object.
	 * @param {Record<string, unknown>|RequestOptions} [input] Job parameters when `type` is a string.
	 * @param {RequestOptions} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	createJob(type, input = {}, options = {}) {
		let body;
		let reqOptions = options;
		if (type && typeof type === 'object') {
			body = type;
			reqOptions = /** @type {RequestOptions} */ (input || {});
		} else {
			body = { ...(input || {}), type };
		}
		return this._request({
			method: 'POST',
			path: '/api/jobs/tradingview-analysis',
			body,
			options: reqOptions,
		});
	}

	/**
	 * Get asynchronous job status (`GET /api/jobs/:jobId`).
	 * @param {string} jobId
	 * @param {RequestOptions} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	getJob(jobId, options = {}) {
		const safeId = normalizePathParam('jobId', jobId);
		return this._request({
			method: 'GET',
			path: `/api/jobs/${safeId}`,
			options,
		});
	}

	/**
	 * List stored alerts (`GET /api/alerts`).
	 * @param {{
	 *   limit?: number,
	 *   before?: string,
	 *   cursor?: string,
	 *   source?: string,
	 *   enriched?: boolean,
	 *   symbol?: string,
	 *   eventCategory?: string,
	 *   exchange?: string,
	 *   signalClass?: string,
	 * }} [input]
	 * @param {RequestOptions} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	listAlerts(input = {}, options = {}) {
		const { cursor, before, ...rest } = input || {};
		const query = {
			...rest,
			before: before !== undefined ? before : cursor,
		};
		return this._request({
			method: 'GET',
			path: '/api/alerts',
			query,
			options,
		});
	}

	/**
	 * Summarize stored alert analytics (`GET /api/alerts/summary`).
	 * @param {{
	 *   from?: string,
	 *   to?: string,
	 *   limit?: number,
	 *   source?: string,
	 *   enriched?: boolean,
	 *   symbol?: string,
	 *   eventCategory?: string,
	 *   exchange?: string,
	 *   signalClass?: string,
	 *   breakdown?: string,
	 *   interval?: 'hour'|'day',
	 *   includeDecisionRollup?: boolean,
	 * }} [input]
	 * @param {RequestOptions} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	summarizeAlerts(input = {}, options = {}) {
		if (input && Object.prototype.hasOwnProperty.call(input, 'outcomeBreakdown')) {
			throw new CabrosBotError(
				'summarizeAlerts does not accept outcomeBreakdown; use breakdown ("symbol", "setup", or "symbol,setup")',
				{ code: 'INVALID_ARGUMENT', retryable: false },
			);
		}
		return this._request({
			method: 'GET',
			path: '/api/alerts/summary',
			query: input,
			options,
		});
	}

	/**
	 * Get runtime capabilities and dependency readiness (`GET /api/status`).
	 * @param {RequestOptions} [options]
	 * @returns {Promise<SdkResponse<Record<string, unknown>>>}
	 */
	getStatus(options = {}) {
		return this._request({
			method: 'GET',
			path: '/api/status',
			options,
		});
	}
}

module.exports = {
	CabrosBotClient,
	DEFAULT_TIMEOUT_MS,
};
