'use strict';

/**
 * Typed HTTP/API error thrown when Cabros Bot returns a non-2xx response.
 * Never retains request credentials or secret headers.
 */
class CabrosBotError extends Error {
	/**
	 * @param {string} message
	 * @param {{
	 *   status?: number|null,
	 *   code?: string|null,
	 *   requestId?: string|null,
	 *   retryable?: boolean,
	 *   details?: unknown,
	 *   cause?: unknown,
	 * }} [options]
	 */
	constructor(message, options = {}) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = 'CabrosBotError';
		/** @type {number|null} */
		this.status = typeof options.status === 'number' ? options.status : null;
		/** @type {string|null} */
		this.code = typeof options.code === 'string' && options.code ? options.code : null;
		/** @type {string|null} */
		this.requestId = typeof options.requestId === 'string' && options.requestId ? options.requestId : null;
		/** @type {boolean} */
		this.retryable = Boolean(options.retryable);
		/** @type {unknown} */
		this.details = options.details;
	}
}

/**
 * Error thrown when an SDK request exceeds its AbortController timeout budget.
 */
class CabrosBotTimeoutError extends CabrosBotError {
	/**
	 * @param {number} timeoutMs
	 * @param {{ requestId?: string|null, cause?: unknown }} [options]
	 */
	constructor(timeoutMs, options = {}) {
		super(`Cabros Bot request timed out after ${timeoutMs}ms`, {
			status: null,
			code: 'REQUEST_TIMEOUT',
			requestId: options.requestId || null,
			retryable: true,
			cause: options.cause,
		});
		this.name = 'CabrosBotTimeoutError';
		/** @type {number} */
		this.timeoutMs = timeoutMs;
	}
}

/**
 * Error thrown when the underlying fetch transport fails before receiving an HTTP response.
 */
class CabrosBotNetworkError extends CabrosBotError {
	/**
	 * @param {string} message
	 * @param {{ requestId?: string|null, cause?: unknown }} [options]
	 */
	constructor(message, options = {}) {
		super(message, {
			status: null,
			code: 'NETWORK_ERROR',
			requestId: options.requestId || null,
			retryable: true,
			cause: options.cause,
		});
		this.name = 'CabrosBotNetworkError';
	}
}

module.exports = {
	CabrosBotError,
	CabrosBotTimeoutError,
	CabrosBotNetworkError,
};
