'use strict';

/**
 * Notification delivery channels supported by Cabros Bot.
 * Matches OpenAPI enum values for alert/message/replay channels.
 * @readonly
 */
const CHANNELS = Object.freeze(['telegram', 'whatsapp', 'discord']);

/**
 * Signal classifications supported by webhook alert and alert query endpoints.
 * @readonly
 */
const SIGNAL_CLASSES = Object.freeze([
	'breakout',
	'mean_reversion',
	'trend_continuation',
	'reversal',
	'volume_spike',
	'news_event',
	'manual',
	'unknown',
]);

/**
 * Asynchronous TradingView job types.
 * @readonly
 */
const JOB_TYPES = Object.freeze(['expanded-analysis', 'market-scanner']);

/**
 * Asynchronous job lifecycle statuses.
 * @readonly
 */
const JOB_STATUSES = Object.freeze([
	'pending',
	'processing',
	'completed',
	'failed',
	'cancelled',
	'timed_out',
]);

/**
 * Time-bucket intervals for alert summary analytics.
 * @readonly
 */
const SUMMARY_INTERVALS = Object.freeze(['hour', 'day']);

/**
 * Dry-run modes accepted by webhook endpoints.
 * @readonly
 */
const DRY_RUN_MODES = Object.freeze([true, false, 'true', 'false', 'cost', 'estimate']);

/**
 * Canonical mapping between SDK client methods and OpenAPI 3.1 operations.
 * Verified in CI by tests/unit/sdk-openapi-parity.test.js.
 * @readonly
 */
const SDK_OPERATION_MAP = Object.freeze({
	sendAlert: Object.freeze({
		method: 'POST',
		path: '/api/webhook/alert',
		operationId: 'postAlert',
	}),
	sendMessage: Object.freeze({
		method: 'POST',
		path: '/api/webhook/message',
		operationId: 'postMessage',
	}),
	replayAlert: Object.freeze({
		method: 'POST',
		path: '/api/alerts/{alertId}/replay',
		operationId: 'replayAlert',
	}),
	createJob: Object.freeze({
		method: 'POST',
		path: '/api/jobs/tradingview-analysis',
		operationId: 'createTradingViewJob',
	}),
	getJob: Object.freeze({
		method: 'GET',
		path: '/api/jobs/{jobId}',
		operationId: 'getJobStatus',
	}),
	listAlerts: Object.freeze({
		method: 'GET',
		path: '/api/alerts',
		operationId: 'listAlerts',
	}),
	summarizeAlerts: Object.freeze({
		method: 'GET',
		path: '/api/alerts/summary',
		operationId: 'summarizeAlerts',
	}),
	getStatus: Object.freeze({
		method: 'GET',
		path: '/api/status',
		operationId: 'getStatus',
	}),
});

module.exports = {
	CHANNELS,
	SIGNAL_CLASSES,
	JOB_TYPES,
	JOB_STATUSES,
	SUMMARY_INTERVALS,
	DRY_RUN_MODES,
	SDK_OPERATION_MAP,
};
