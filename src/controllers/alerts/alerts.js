'use strict';

const crypto = require('crypto');
const { sendErrorFrom } = require('../../lib/errorEnvelope');
const alertStorageService = require('../../services/storage/AlertStorageService');
const alertAcknowledgementService = require('../../services/storage/AlertAcknowledgementService');
const alertFeedbackStorageService = require('../../services/storage/AlertFeedbackStorageService');
const sentryService = require('../../services/monitoring/SentryService');
const signalOutcomeService = require('../../services/storage/SignalOutcomeService');
const { parseTelegramTopicRoutes, resolveTelegramThreadId } = require('../../services/notification/telegramTopicRouting');
const { VALID_SIGNAL_CLASSES } = require('../../lib/validation');
const { sendError } = require('../../lib/errorEnvelope');
const { isFirestoreErrorCategory } = require('../../services/storage/firestoreErrorCategories');
const { isRecognisedDryRunValue, resolveDryRun } = require('../../lib/dryRunRequest');
const { auditLog, AUDIT_CATEGORIES } = require('../../lib/auditLogger');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const VALID_CHANNELS = ['telegram', 'whatsapp', 'discord'];
const DEFAULT_SUMMARY_LIMIT = 500;
const MAX_SUMMARY_LIMIT = 1000;
const DEFAULT_EXPORT_LIMIT = 500;
const MAX_EXPORT_LIMIT = 1000;
const MAX_BATCH_REPLAY_LIMIT = 50;
const MAX_BATCH_DELETE_LIMIT = 500;
const EXPORT_FIELDS = [
	'id',
	'requestId',
	'receivedAt',
	'source',
	'signalClass',
	'enriched',
	'useTradingViewData',
	'tradingViewEnrichmentApplied',
	'tradingViewEnrichmentStatus',
	'eventCategory',
	'confidence',
	'sentimentScore',
	'dedupStatus',
	'feature',
	'channels',
	'deliveryResults',
	'suppressedRepeat',
	'flipContext',
	'suppressionReason',
	'tokenUsage',
	'decision',
	'enrichmentData',
	'text',
	'currentPrice',
	'priceCurrency',
	'session',
	'traderIntent.side',
	'traderIntent.entry',
	'traderIntent.invalidation',
	'traderIntent.target',
	'traderIntent.horizon',
	'traderIntent.notes',
	'suppressedOutcome',
];

function parseLimit(rawLimit) {
	if (rawLimit === undefined) {
		return DEFAULT_LIMIT;
	}

	const limit = Number.parseInt(rawLimit, 10);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		return null;
	}

	return limit;
}

function parseEnriched(rawEnriched) {
	if (rawEnriched === undefined) {
		return undefined;
	}

	if (rawEnriched === 'true' || rawEnriched === true) {
		return true;
	}

	if (rawEnriched === 'false' || rawEnriched === false) {
		return false;
	}

	return null;
}

const ALLOWED_INCLUDE_VALUES = new Set(['enrichment_summary']);

function parseInclude(rawInclude) {
	if (rawInclude === undefined || rawInclude === null || rawInclude === '') {
		return { success: true, values: [] };
	}

	let items = [];
	if (Array.isArray(rawInclude)) {
		items = rawInclude.flatMap((item) => (typeof item === 'string' ? item.split(',') : []));
	} else if (typeof rawInclude === 'string') {
		items = rawInclude.split(',');
	} else {
		return {
			success: false,
			error: 'Invalid include parameter. Allowed values: enrichment_summary.',
		};
	}

	const normalized = [];
	for (const item of items) {
		const trimmed = item.trim();
		if (!trimmed) {
			continue;
		}
		if (!ALLOWED_INCLUDE_VALUES.has(trimmed)) {
			return {
				success: false,
				error: `Invalid include parameter '${trimmed}'. Allowed values: enrichment_summary.`,
			};
		}
		normalized.push(trimmed);
	}

	return { success: true, values: Array.from(new Set(normalized)) };
}

function parseSummaryLimit(rawLimit) {
	if (rawLimit === undefined) {
		return DEFAULT_SUMMARY_LIMIT;
	}

	const limit = Number.parseInt(rawLimit, 10);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SUMMARY_LIMIT) {
		return null;
	}

	return limit;
}

function parseOutcomeBreakdown(rawBreakdown) {
	if (rawBreakdown === undefined) {
		return undefined;
	}
	const items = typeof rawBreakdown === 'string' ? rawBreakdown.split(',') : null;
	if (!items || items.length === 0) {
		return null;
	}
	const values = items.map((item) => item.trim().toLowerCase());
	if (values.some((value) => value !== 'symbol' && value !== 'setup')) {
		return null;
	}
	return [...new Set(values)];
}

function parseExportLimit(rawLimit) {
	if (rawLimit === undefined) {
		return DEFAULT_EXPORT_LIMIT;
	}

	const limit = Number.parseInt(rawLimit, 10);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXPORT_LIMIT) {
		return null;
	}

	return limit;
}

function parseBooleanFlag(rawValue, defaultValue = false) {
	if (rawValue === undefined) {
		return defaultValue;
	}

	if (rawValue === 'true' || rawValue === true) {
		return true;
	}

	if (rawValue === 'false' || rawValue === false) {
		return false;
	}

	return null;
}

function parseExportFormat(rawFormat) {
	const format = rawFormat === undefined ? 'jsonl' : String(rawFormat).trim().toLowerCase();
	return ['jsonl', 'csv'].includes(format) ? format : null;
}

function parseOptionalTimestamp(rawValue, name) {
	if (rawValue === undefined) {
		return { value: undefined };
	}

	if (typeof rawValue !== 'string' || !rawValue.trim() || Number.isNaN(Date.parse(rawValue))) {
		return {
			error: {
				error: `Invalid ${name} timestamp. Use an ISO-8601 timestamp.`,
				code: 'INVALID_REQUEST',
			},
		};
	}

	return { value: new Date(rawValue).toISOString() };
}

function parseStringFilter(rawValue, filterName, maxLength = 64) {
	if (rawValue === undefined) {
		return { value: undefined };
	}

	if (typeof rawValue !== 'string' || !rawValue.trim() || rawValue.trim().length > maxLength) {
		return {
			error: {
				error: `Invalid ${filterName} filter. Use a non-empty string up to ${maxLength} characters.`,
				code: 'INVALID_REQUEST',
			},
		};
	}

	return { value: rawValue.trim() };
}

function parseSignalClassFilter(rawValue) {
	if (rawValue === undefined) {
		return { value: undefined };
	}

	const tokens = Array.isArray(rawValue)
		? rawValue
		: typeof rawValue === 'string'
			? rawValue.split(',')
			: null;

	if (!tokens || tokens.length === 0) {
		return {
			error: {
				error: 'Invalid signalClass filter. Use a non-empty string.',
				code: 'INVALID_REQUEST',
			},
		};
	}

	const parts = [];
	for (const token of tokens) {
		if (typeof token !== 'string') {
			return {
				error: {
					error: 'Invalid signalClass filter. Must be a string.',
					code: 'INVALID_REQUEST',
				},
			};
		}
		const subParts = token.split(',').map((p) => p.trim().toLowerCase());
		for (const subPart of subParts) {
			if (!subPart) {
				return {
					error: {
						error: 'Invalid signalClass filter. Contains empty value.',
						code: 'INVALID_REQUEST',
					},
				};
			}
			if (!VALID_SIGNAL_CLASSES.has(subPart)) {
				return {
					error: {
						error: `Invalid signalClass filter: "${subPart}". Allowed values: ${Array.from(VALID_SIGNAL_CLASSES).join(', ')}.`,
						code: 'INVALID_REQUEST',
					},
				};
			}
			parts.push(subPart);
		}
	}

	return { value: parts.join(',') };
}

function listAlerts(req, res) {
	return handleAsync(req, res, '/api/alerts', async () => {
		if (!alertStorageService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const limit = parseLimit(req.query.limit);
		if (limit === null) {
			return sendErrorFrom(res, 400, {
				error: `Invalid limit. Use an integer between 1 and ${MAX_LIMIT}.`,
				code: 'INVALID_REQUEST',
			});
		}

		const before = typeof req.query.before === 'string' && req.query.before.trim()
			? req.query.before.trim()
			: undefined;
		if (before && !alertStorageService.parseAlertPaginationCursor(before)) {
			return sendErrorFrom(res, 400, {
				error: alertStorageService.INVALID_CURSOR_MESSAGE,
				code: 'INVALID_REQUEST',
			});
		}

		const enriched = parseEnriched(req.query.enriched);
		if (enriched === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid enriched filter. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}

		const source = typeof req.query.source === 'string' && req.query.source.trim()
			? req.query.source.trim()
			: undefined;

		const symbol = parseStringFilter(req.query.symbol, 'symbol');
		if (symbol.error) {
			return sendErrorFrom(res, 400, symbol.error);
		}

		const eventCategory = parseStringFilter(req.query.eventCategory, 'eventCategory');
		if (eventCategory.error) {
			return sendErrorFrom(res, 400, eventCategory.error);
		}

		const exchange = parseStringFilter(req.query.exchange, 'exchange');
		if (exchange.error) {
			return sendErrorFrom(res, 400, exchange.error);
		}

		const signalClass = parseSignalClassFilter(req.query.signalClass);
		if (signalClass.error) {
			return sendErrorFrom(res, 400, signalClass.error);
		}

		const parsedInclude = parseInclude(req.query.include);
		if (!parsedInclude.success) {
			return sendErrorFrom(res, 400, {
				error: parsedInclude.error,
				code: 'INVALID_REQUEST',
			});
		}

		const listParams = {
			before,
			enriched,
			limit,
			source,
		};
		if (symbol.value !== undefined) {
			listParams.symbol = symbol.value;
		}
		if (eventCategory.value !== undefined) {
			listParams.eventCategory = eventCategory.value;
		}
		if (exchange.value !== undefined) {
			listParams.exchange = exchange.value;
		}
		if (signalClass.value !== undefined) {
			listParams.signalClass = signalClass.value;
		}
		if (parsedInclude.values.length > 0) {
			listParams.include = parsedInclude.values;
			listParams.includeEnrichmentSummary = parsedInclude.values.includes('enrichment_summary');
		}

		const result = await alertStorageService.listAlerts(listParams);

		return res.status(200).json({
			success: true,
			alerts: result.alerts,
			pagination: {
				hasMore: result.hasMore,
				limit,
				nextBefore: result.nextBefore,
			},
		});
	});
}

const VALID_SUMMARY_INTERVALS = ['hour', 'day'];

function parseSummaryInterval(rawInterval) {
	if (rawInterval === undefined) {
		return { value: undefined };
	}

	// An empty value is a client that meant to send one, not a request for the
	// aggregate-only response, so it is rejected rather than read as omitted.
	const normalized = typeof rawInterval === 'string' ? rawInterval.trim().toLowerCase() : null;
	if (!normalized || !VALID_SUMMARY_INTERVALS.includes(normalized)) {
		return {
			error: {
				error: `Invalid interval parameter. Allowed values: ${VALID_SUMMARY_INTERVALS.join(', ')}.`,
				code: 'INVALID_REQUEST',
			},
		};
	}

	return { value: normalized };
}

function summarizeAlerts(req, res) {
	return handleAsync(req, res, '/api/alerts/summary', async () => {
		if (!alertStorageService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const limit = parseSummaryLimit(req.query.limit);
		if (limit === null) {
			return sendErrorFrom(res, 400, {
				error: `Invalid limit. Use an integer between 1 and ${MAX_SUMMARY_LIMIT}.`,
				code: 'INVALID_REQUEST',
			});
		}

		const outcomeBreakdown = parseOutcomeBreakdown(req.query.breakdown);
		if (outcomeBreakdown === null) {
			return res.status(400).json({
				error: 'Invalid breakdown parameter. Allowed values: symbol, setup.',
				code: 'INVALID_REQUEST',
			});
		}

		const from = parseOptionalTimestamp(req.query.from, 'from');
		if (from.error) {
			return sendErrorFrom(res, 400, from.error);
		}

		const to = parseOptionalTimestamp(req.query.to, 'to');
		if (to.error) {
			return sendErrorFrom(res, 400, to.error);
		}

		const enriched = parseEnriched(req.query.enriched);
		if (enriched === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid enriched filter. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}

		const source = typeof req.query.source === 'string' && req.query.source.trim()
			? req.query.source.trim()
			: undefined;

		const symbol = parseStringFilter(req.query.symbol, 'symbol');
		if (symbol.error) {
			return sendErrorFrom(res, 400, symbol.error);
		}

		const eventCategory = parseStringFilter(req.query.eventCategory, 'eventCategory');
		if (eventCategory.error) {
			return sendErrorFrom(res, 400, eventCategory.error);
		}

		const exchange = parseStringFilter(req.query.exchange, 'exchange');
		if (exchange.error) {
			return sendErrorFrom(res, 400, exchange.error);
		}

		const signalClass = parseSignalClassFilter(req.query.signalClass);
		if (signalClass.error) {
			return sendErrorFrom(res, 400, signalClass.error);
		}

		const interval = parseSummaryInterval(req.query.interval);
		if (interval.error) {
			return sendError(res, 400, interval.error);
		}

		const includeDecisionRollup = parseBooleanFlag(req.query.includeDecisionRollup, false);
		if (includeDecisionRollup === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid includeDecisionRollup flag. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}

		if (interval.value !== undefined) {
			const maxDays = alertStorageService.getSummaryIntervalMaxWindowDays(interval.value);
			const bounds = alertStorageService.resolveSummaryWindowBounds({ from: from.value, to: to.value });
			if (bounds.to.getTime() - bounds.from.getTime() > maxDays * 24 * 60 * 60 * 1000) {
				return sendError(res, 400, {
					error: `Invalid summary window for interval "${interval.value}". Maximum window is ${maxDays} days.`,
					code: 'INVALID_REQUEST',
				});
			}
		}

		const summaryParams = {
			from: from.value,
			limit,
			to: to.value,
			source,
			enriched,
		};
		if (includeDecisionRollup) summaryParams.includeDecisionRollup = true;
		if (symbol.value !== undefined) {
			summaryParams.symbol = symbol.value;
		}
		if (eventCategory.value !== undefined) {
			summaryParams.eventCategory = eventCategory.value;
		}
		if (exchange.value !== undefined) {
			summaryParams.exchange = exchange.value;
		}
		if (signalClass.value !== undefined) {
			summaryParams.signalClass = signalClass.value;
		}
		if (interval.value !== undefined) {
			summaryParams.interval = interval.value;
		}

		const summary = await alertStorageService.summarizeAlerts(summaryParams);

		const hasReportFilters = Boolean(source)
			|| typeof enriched === 'boolean'
			|| symbol.value !== undefined
			|| eventCategory.value !== undefined
			|| exchange.value !== undefined
			|| signalClass.value !== undefined;
		if (!hasReportFilters) {
			let shadowModeMetrics = 'No measurements found';
			if (signalOutcomeService.isEnabled()) {
				shadowModeMetrics = await signalOutcomeService.getMetricsSummary({
					from: from.value,
					to: to.value,
					limit,
					...(outcomeBreakdown !== undefined ? { breakdown: outcomeBreakdown } : {}),
				});
			}
			summary.shadowModeMetrics = shadowModeMetrics;
		}

		// Feedback aggregation always reflects the same window — it does not
		// depend on alert storage and is intentionally included regardless of
		// the report filters so traders can correlate prompt calibration with
		// raw outcomes. Disabled feedback storage falls back to an in-memory
		// surface that returns zeroed counts.
		const feedbackBlock = await alertFeedbackStorageService.getSummaryBlock({
			from: from.value,
			to: to.value,
		});
		summary.feedback = feedbackBlock;

		return res.status(200).json({
			success: true,
			summary,
		});
	});
}

function escapeCsvValue(value) {
	if (value === null || value === undefined) {
		return '';
	}

	const serialized = typeof value === 'object'
		? JSON.stringify(value)
		: String(value);
	const safeSerialized = typeof value === 'string'
		&& /^[\t\r\n]*[=+\-@]/.test(value)
		&& !Number.isFinite(Number(value))
		? `'${serialized}`
		: serialized;

	if (/[",\n\r]/.test(safeSerialized)) {
		return `"${safeSerialized.replace(/"/g, '""')}"`;
	}

	return safeSerialized;
}

function buildCsv(alerts, optionsOrIncludeText, maybeIncludeEnrichment) {
	const options = typeof optionsOrIncludeText === 'object' && optionsOrIncludeText !== null
		? optionsOrIncludeText
		: {
			includeText: Boolean(optionsOrIncludeText),
			includeEnrichment: Boolean(maybeIncludeEnrichment),
		};
	const includeText = Boolean(options.includeText);
	const includeEnrichment = Boolean(options.includeEnrichment);
	const includeDecision = Boolean(options.includeDecision);

	const fields = EXPORT_FIELDS.filter((field) => {
		if (field === 'text' && !includeText) {
			return false;
		}
		if (field === 'enrichmentData' && !includeEnrichment) {
			return false;
		}
		if (field === 'decision' && !includeDecision) {
			return false;
		}
		return true;
	});
	const rows = alerts.map(alert => fields.map((field) => {
		const value = field.startsWith('traderIntent.') ? alert.traderIntent?.[field.slice('traderIntent.'.length)] : alert[field];
		return escapeCsvValue(value);
	}).join(','));
	return [fields.join(','), ...rows].join('\n');
}

function exportAlerts(req, res) {
	return handleAsync(req, res, '/api/alerts/export', async () => {
		if (!alertStorageService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const format = parseExportFormat(req.query.format);
		if (!format) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid export format. Use jsonl or csv.',
				code: 'INVALID_REQUEST',
			});
		}

		const limit = parseExportLimit(req.query.limit);
		if (limit === null) {
			return sendErrorFrom(res, 400, {
				error: `Invalid limit. Use an integer between 1 and ${MAX_EXPORT_LIMIT}.`,
				code: 'INVALID_REQUEST',
			});
		}

		const from = parseOptionalTimestamp(req.query.from, 'from');
		if (from.error) {
			return sendErrorFrom(res, 400, from.error);
		}

		const to = parseOptionalTimestamp(req.query.to, 'to');
		if (to.error) {
			return sendErrorFrom(res, 400, to.error);
		}

		if (!from.value || !to.value) {
			return sendErrorFrom(res, 400, {
				error: 'Export requests require bounded from and to ISO-8601 timestamps.',
				code: 'INVALID_REQUEST',
			});
		}

		const enriched = parseEnriched(req.query.enriched);
		if (enriched === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid enriched filter. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}

		const includeText = parseBooleanFlag(req.query.includeText, false);
		if (includeText === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid includeText flag. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}

		const includeEnrichment = parseBooleanFlag(req.query.includeEnrichment, false);
		if (includeEnrichment === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid includeEnrichment flag. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}
		const includeDecision = parseBooleanFlag(req.query.includeDecision, false);
		if (includeDecision === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid includeDecision flag. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}

		const source = typeof req.query.source === 'string' && req.query.source.trim()
			? req.query.source.trim()
			: undefined;

		const signalClass = parseSignalClassFilter(req.query.signalClass);
		if (signalClass.error) {
			return sendErrorFrom(res, 400, signalClass.error);
		}

		const result = await alertStorageService.exportAlerts({
			from: from.value,
			to: to.value,
			limit,
			source,
			enriched,
			signalClass: signalClass.value,
			includeText,
			includeEnrichment,
			...(includeDecision ? { includeDecision: true } : {}),
		});

		const hasReportFilters = Boolean(source) || typeof enriched === 'boolean' || signalClass.value !== undefined;
		if (!hasReportFilters) {
			let shadowModeMetrics = 'No measurements found';
			if (signalOutcomeService.isEnabled()) {
				shadowModeMetrics = await signalOutcomeService.getMetricsSummary({
					from: from.value,
					to: to.value,
					limit,
				});
			}
			res.set('X-Shadow-Mode-Metrics', JSON.stringify(shadowModeMetrics));
		}

		const filename = `alerts-${from.value.substring(0, 10)}-${to.value.substring(0, 10)}.${format === 'csv' ? 'csv' : 'jsonl'}`;
		res.set('Content-Disposition', `attachment; filename="${filename}"`);

		if (format === 'csv') {
			res.type('text/csv; charset=utf-8');
			return res.status(200).send(`${buildCsv(result.alerts, { includeText, includeEnrichment, includeDecision })}\n`);
		}

		res.type('application/x-ndjson; charset=utf-8');
		const body = result.alerts.map(alert => JSON.stringify(alert)).join('\n');
		return res.status(200).send(body ? `${body}\n` : '');
	});
}

function getAlertById(req, res) {
	return handleAsync(req, res, `/api/alerts/${req.params.alertId}`, async () => {
		if (!alertStorageService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const { alertId } = req.params;
		if (!alertId) {
			return sendErrorFrom(res, 400, {
				error: 'Missing alertId parameter',
				code: 'INVALID_REQUEST',
			});
		}

		const alert = await alertStorageService.getAlertById(alertId);
		if (!alert) {
			return sendErrorFrom(res, 404, {
				error: 'Alert not found',
				code: 'NOT_FOUND',
			});
		}

		let lastReplay = null;
		try {
			lastReplay = await alertStorageService.getLatestReplayForAlert(alertId);
		} catch (error) {
			// Storage errors are surfaced by the outer handleAsync — never block alert reads.
			if (error && error.code === alertStorageService.STORAGE_UNAVAILABLE_CODE) {
				throw error;
			}
			console.warn('[AlertsController] Failed to read last replay metadata:', error && error.message);
		}

		return res.status(200).json({
			success: true,
			alert,
			lastReplay,
		});
	});
}

function listReplays(req, res) {
	return handleAsync(req, res, '/api/alerts/replays', async () => {
		if (!alertStorageService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const limit = parseLimit(req.query.limit);
		if (limit === null) {
			return sendErrorFrom(res, 400, {
				error: `Invalid limit. Use an integer between 1 and ${MAX_LIMIT}.`,
				code: 'INVALID_REQUEST',
			});
		}

		const before = typeof req.query.before === 'string' && req.query.before.trim()
			? req.query.before.trim()
			: undefined;
		if (before && !alertStorageService.parseAlertPaginationCursor(before)) {
			return sendErrorFrom(res, 400, {
				error: alertStorageService.INVALID_CURSOR_MESSAGE,
				code: 'INVALID_REQUEST',
			});
		}

		const alertId = typeof req.query.alertId === 'string' && req.query.alertId.trim()
			? req.query.alertId.trim()
			: undefined;

		const result = await alertStorageService.listReplayAttempts({
			limit,
			alertId,
			before,
		});

		return res.status(200).json({
			success: true,
			replays: result.replays,
			pagination: {
				hasMore: result.hasMore,
				limit,
				nextBefore: result.nextBefore,
			},
		});
	});
}

function parseReplayChannels(rawChannels) {
	if (rawChannels === undefined) {
		return VALID_CHANNELS;
	}

	if (!Array.isArray(rawChannels) || rawChannels.length === 0) {
		return null;
	}

	const channels = rawChannels
		.filter(channel => typeof channel === 'string')
		.map(channel => channel.trim().toLowerCase())
		.filter(Boolean);
	const uniqueChannels = Array.from(new Set(channels));
	if (uniqueChannels.length !== rawChannels.length) {
		return null;
	}

	return uniqueChannels;
}

function getIdempotencyKey(req) {
	return req.headers['idempotency-key']
		|| req.headers['x-idempotency-key']
		|| (req.body && (req.body.idempotencyKey || req.body.idempotency_key))
		|| (req.query && (req.query.idempotencyKey || req.query.idempotency_key));
}

function validateDryRun(req) {
	if (req.body && typeof req.body === 'object' && req.body.dryRun !== undefined && !isRecognisedDryRunValue(req.body.dryRun)) {
		return {
			error: '"dryRun" body must be a boolean if provided',
			code: 'INVALID_REQUEST',
		};
	}
	if (req.query && req.query.dryRun !== undefined && !isRecognisedDryRunValue(req.query.dryRun)) {
		return {
			error: '"dryRun" query must be a boolean if provided',
			code: 'INVALID_REQUEST',
		};
	}
	return null;
}

function buildStoredChannelRouting(storedAlert, storedTelegramThreadId) {
	return {
		...(storedAlert.telegramChatId ? { telegramChatId: storedAlert.telegramChatId } : {}),
		...(storedTelegramThreadId !== undefined && storedTelegramThreadId !== null
			? { telegramThreadId: storedTelegramThreadId }
			: {}),
		...(storedAlert.whatsappChatId ? { whatsappChatId: storedAlert.whatsappChatId } : {}),
		...(storedAlert.discordWebhookUrl ? { discordWebhookUrl: storedAlert.discordWebhookUrl } : {}),
	};
}

function buildDryRunChannelRouting(storedAlert, storedTelegramThreadId, channels) {
	const routing = buildStoredChannelRouting(storedAlert, storedTelegramThreadId);

	if (Array.isArray(channels)) {
		if (channels.includes('telegram')) {
			if (!routing.telegramChatId && process.env.TELEGRAM_CHAT_ID) {
				routing.telegramChatId = process.env.TELEGRAM_CHAT_ID;
			}
			if (routing.telegramThreadId === undefined) {
				const isCustomChat = Boolean(
					routing.telegramChatId
					&& process.env.TELEGRAM_CHAT_ID
					&& String(routing.telegramChatId) !== String(process.env.TELEGRAM_CHAT_ID),
				);
				const topicRoutes = isCustomChat ? {} : parseTelegramTopicRoutes(process.env.TELEGRAM_TOPIC_ROUTES);
				const resolvedThread = resolveTelegramThreadId(
					{ ...storedAlert, source: storedAlert.source || 'alert-replay' },
					topicRoutes,
				);
				if (resolvedThread !== null && resolvedThread !== undefined) {
					routing.telegramThreadId = resolvedThread;
				}
			}
		}

		if (channels.includes('whatsapp')) {
			if (!routing.whatsappChatId && process.env.WHATSAPP_CHAT_ID) {
				routing.whatsappChatId = process.env.WHATSAPP_CHAT_ID;
			}
		}

		if (channels.includes('discord')) {
			if (!routing.discordWebhookUrl && process.env.DISCORD_WEBHOOK_URL) {
				routing.discordWebhookUrl = process.env.DISCORD_WEBHOOK_URL;
			}
		}
	}

	return routing;
}

function replayAlert(botOrGetter) {
	return function handleReplayAlert(req, res) {
		return handleAsync(req, res, `/api/alerts/${req.params.alertId}/replay`, async () => {
			if (!alertStorageService.isEnabled()) {
				return sendErrorFrom(res, 403, {
					error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
					code: 'FEATURE_DISABLED',
				});
			}

			const { alertId } = req.params;
			if (!alertId) {
				return sendErrorFrom(res, 400, {
					error: 'Missing alertId parameter',
					code: 'INVALID_REQUEST',
				});
			}

			const idempotencyKey = getIdempotencyKey(req);
			if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
				return sendErrorFrom(res, 400, {
					error: 'Replay requests require an idempotency-key or x-idempotency-key header or idempotencyKey body field.',
					code: 'INVALID_REQUEST',
				});
			}

			const channels = parseReplayChannels(req.body && req.body.channels);
			if (!channels) {
				return sendErrorFrom(res, 400, {
					error: 'channels must be a non-empty array of channel names.',
					code: 'INVALID_REQUEST',
				});
			}

			const unknownChannels = channels.filter(channel => !VALID_CHANNELS.includes(channel));
			if (unknownChannels.length > 0) {
				return sendErrorFrom(res, 400, {
					error: `Unknown channel(s): ${unknownChannels.join(', ')}. Valid channels: ${VALID_CHANNELS.join(', ')}.`,
					code: 'INVALID_REQUEST',
				});
			}

			const dryRunError = validateDryRun(req);
			if (dryRunError) {
				return sendError(res, 400, dryRunError);
			}

			const dryRun = resolveDryRun(req);

			const storedAlert = await alertStorageService.getAlertById(alertId);
			if (!storedAlert) {
				auditLog(
					AUDIT_CATEGORIES.ADMIN_ACTION,
					null,
					'alert_replay',
					{ alertId, reason: 'alert_not_found' },
					'failure',
					req,
				);
				return sendErrorFrom(res, 404, {
					error: 'Alert not found',
					code: 'NOT_FOUND',
				});
			}
			let storedTelegramThreadId = storedAlert.telegramThreadId;
			if (storedTelegramThreadId === undefined && Array.isArray(storedAlert.deliveryResults)) {
				const telegramResult = storedAlert.deliveryResults.find((r) => r && r.channel === 'telegram');
				if (telegramResult) {
					if (typeof telegramResult.threadId === 'number' && Number.isSafeInteger(telegramResult.threadId) && telegramResult.threadId >= 0) {
						storedTelegramThreadId = telegramResult.threadId;
					} else if (typeof telegramResult.message_thread_id === 'number' && Number.isSafeInteger(telegramResult.message_thread_id) && telegramResult.message_thread_id >= 0) {
						storedTelegramThreadId = telegramResult.message_thread_id;
					}
				}
			}

			const storedChannelRouting = buildStoredChannelRouting(storedAlert, storedTelegramThreadId);

			const reEnrichRequested = (req.query && (req.query.reEnrich === 'true' || req.query.reEnrich === true))
				|| (req.body && typeof req.body === 'object' && (req.body.reEnrich === 'true' || req.body.reEnrich === true));

			if (dryRun) {
				console.debug('[AlertsController] Replay dry-run: skipping delivery and persistence for alert', alertId);
				const channelRouting = buildDryRunChannelRouting(storedAlert, storedTelegramThreadId, channels);
				const idempotencyKeyHashPrefix = crypto
					.createHash('sha256')
					.update(idempotencyKey.trim())
					.digest('hex')
					.slice(0, 12);
				auditLog(
					AUDIT_CATEGORIES.ADMIN_ACTION,
					null,
					'alert_replay',
					{
						alertId,
						channels,
						dryRun: true,
						reEnrich: Boolean(reEnrichRequested),
					},
					'success',
					req,
				);
				return res.status(200).json({
					success: true,
					dryRun: true,
					alertId,
					channels,
					idempotencyKeyHashPrefix,
					payloadPreview: {
						text: storedAlert.text,
						enriched: storedAlert.enrichmentData || null,
						channelRouting,
					},
				});
			}

			const alertHandler = require('../webhooks/handlers/alert/alert');
			let notificationManager = alertHandler.getNotificationManager();
			if (!notificationManager) {
				const bot = typeof botOrGetter === 'function' ? botOrGetter() : botOrGetter || null;
				notificationManager = await alertHandler.getOrInitializeNotificationManager(bot);
			}

			let reEnriched = false;
			let newEnrichmentData = null;

			if (reEnrichRequested) {
				const isGeminiEnabled = process.env.ENABLE_GEMINI_GROUNDING === 'true';
				const isTradingViewMcpEnabled = process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT === 'true';

				if (!isGeminiEnabled && !isTradingViewMcpEnabled) {
					console.warn('[AlertReplay] reEnrich requested but enrichment is disabled');
				} else {
					let useTradingViewData = Boolean(storedAlert.useTradingViewData);
					if (req.query && req.query.useTradingViewData !== undefined) {
						useTradingViewData = req.query.useTradingViewData === 'true' || req.query.useTradingViewData === true;
					} else if (req.body && typeof req.body === 'object' && req.body.useTradingViewData !== undefined) {
						useTradingViewData = req.body.useTradingViewData === 'true' || req.body.useTradingViewData === true;
					}

					try {
						const candidateAlert = {
							text: storedAlert.text,
							source: storedAlert.source || 'webhook',
							...(storedAlert.signalClass ? { signalClass: storedAlert.signalClass } : {}),
							...(storedAlert.session ? { session: storedAlert.session } : {}),
						};

						const { TokenUsageTracker } = require('../../lib/tokenUsage');
						const tokenUsage = new TokenUsageTracker('grounding');

						await alertHandler.processEnrichment(candidateAlert, {
							tokenUsage,
							useTradingViewData,
						});

						if (candidateAlert.enriched && typeof candidateAlert.enriched === 'object') {
							newEnrichmentData = candidateAlert.enriched;
							reEnriched = true;
						}
					} catch (enrichmentErr) {
						console.warn('[AlertReplay] Enrichment failed:', enrichmentErr.message);
					}
				}
			}

			const replayPayload = {
				text: storedAlert.text,
				enriched: (reEnriched ? newEnrichmentData : storedAlert.enrichmentData) || undefined,
				source: storedAlert.source || 'alert-replay',
				signalClass: storedAlert.signalClass || undefined,
				session: storedAlert.session || undefined,
				traderIntent: storedAlert.traderIntent || undefined,
				chartBars: storedAlert.chartBars || undefined,
				chartSymbol: storedAlert.chartSymbol || undefined,
				timeframe: storedAlert.timeframe || undefined,
				replay: {
					originalAlertId: alertId,
					idempotencyKey: idempotencyKey.trim(),
				},
				...storedChannelRouting,
			};
			const results = await notificationManager.sendToChannels(replayPayload, channels);
			let replayId = null;
			try {
				replayId = await alertStorageService.saveReplayAttempt({
					alertId,
					idempotencyKey: idempotencyKey.trim(),
					channels,
					deliveryResults: results,
					...(reEnrichRequested ? {
						reEnriched: Boolean(reEnriched),
						...(reEnriched && newEnrichmentData ? { enrichmentData: newEnrichmentData } : {}),
					} : {}),
				});
			} catch (storageErr) {
				console.warn('[AlertsController] Failed to record replay attempt in Firestore for alert:', alertId, storageErr.message);
			}

			const responseBody = {
				success: true,
				alertId,
				replayId,
				results,
				...(reEnriched ? { reEnriched: true } : {}),
			};
			if (reEnrichRequested) {
				responseBody.originalEnrichment = storedAlert.enrichmentData || null;
				responseBody.reEnrichedData = reEnriched ? newEnrichmentData : null;
			}

			const successCount = Array.isArray(results) ? results.filter((r) => r && r.success === true).length : 0;
			const totalChannels = Array.isArray(results) ? results.length : channels.length;
			const failureCount = totalChannels - successCount;
			const auditResult = successCount === totalChannels && totalChannels > 0
				? 'success'
				: (successCount > 0 ? 'partial_success' : 'failure');

			auditLog(
				AUDIT_CATEGORIES.ADMIN_ACTION,
				null,
				'alert_replay',
				{
					alertId,
					channels,
					dryRun: false,
					reEnrich: Boolean(reEnrichRequested),
					replayId,
					successCount,
					failureCount,
				},
				auditResult,
				req,
			);

			return res.status(200).json(responseBody);
		});
	};
}

function batchReplayAlerts(botOrGetter) {
	return function handleBatchReplay(req, res) {
		return handleAsync(req, res, '/api/alerts/batch/replay', async () => {
			if (!alertStorageService.isEnabled()) {
				return sendErrorFrom(res, 403, {
					error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
					code: 'FEATURE_DISABLED',
				});
			}

			const alertIds = req.body && req.body.alertIds;
			if (!Array.isArray(alertIds) || alertIds.length === 0 || alertIds.length > MAX_BATCH_REPLAY_LIMIT || alertIds.some(id => typeof id !== 'string' || !id.trim())) {
				return sendErrorFrom(res, 400, {
					error: `alertIds must be a non-empty array of up to ${MAX_BATCH_REPLAY_LIMIT} alert IDs.`,
					code: 'INVALID_REQUEST',
				});
			}

			const channels = parseReplayChannels(req.body && req.body.channels);
			if (channels === null) {
				return sendErrorFrom(res, 400, {
					error: 'channels must be a non-empty array of channel names.',
					code: 'INVALID_REQUEST',
				});
			}
			const unknownChannels = channels.filter(channel => !VALID_CHANNELS.includes(channel));
			if (unknownChannels.length > 0) {
				return sendErrorFrom(res, 400, {
					error: `Unknown channel(s): ${unknownChannels.join(', ')}. Supported: ${VALID_CHANNELS.join(', ')}.`,
					code: 'INVALID_REQUEST',
				});
			}

			const idempotencyKey = getIdempotencyKey(req);
			if (!idempotencyKey) {
				return sendErrorFrom(res, 400, {
					error: 'Replay requests require an idempotency-key or x-idempotency-key header or idempotencyKey body field.',
					code: 'INVALID_REQUEST',
				});
			}

			const dryRunError = validateDryRun(req);
			if (dryRunError) {
				return sendError(res, 400, dryRunError);
			}

			const dryRun = resolveDryRun(req);
			let notificationManager = null;
			if (!dryRun) {
				const { getNotificationManager, initializeNotificationServices } = require('../webhooks/handlers/alert/alert');
				notificationManager = getNotificationManager();
				if (!notificationManager) {
					const bot = typeof botOrGetter === 'function' ? botOrGetter() : botOrGetter || null;
					notificationManager = await initializeNotificationServices(bot);
				}
			}

			const uniqueAlertIds = Array.from(new Set(alertIds.map(id => id.trim())));
			const alertResults = [];

			for (const alertId of uniqueAlertIds) {
				const storedAlert = await alertStorageService.getAlertById(alertId);
				if (!storedAlert) {
					alertResults.push({
						alertId,
						success: false,
						error: 'Alert not found',
						code: 'NOT_FOUND',
					});
					continue;
				}

				let storedTelegramThreadId = storedAlert.telegramThreadId;
				if (storedTelegramThreadId === undefined && Array.isArray(storedAlert.deliveryResults)) {
					const telegramResult = storedAlert.deliveryResults.find((r) => r && r.channel === 'telegram');
					if (telegramResult) {
						if (typeof telegramResult.threadId === 'number' && Number.isSafeInteger(telegramResult.threadId) && telegramResult.threadId >= 0) {
							storedTelegramThreadId = telegramResult.threadId;
						} else if (typeof telegramResult.message_thread_id === 'number' && Number.isSafeInteger(telegramResult.message_thread_id) && telegramResult.message_thread_id >= 0) {
							storedTelegramThreadId = telegramResult.message_thread_id;
						}
					}
				}
				const storedChannelRouting = buildStoredChannelRouting(storedAlert, storedTelegramThreadId);

				if (dryRun) {
					const channelRouting = buildDryRunChannelRouting(storedAlert, storedTelegramThreadId, channels);
					alertResults.push({
						alertId,
						success: true,
						dryRun: true,
						channels,
						payloadPreview: {
							text: storedAlert.text,
							enriched: storedAlert.enrichmentData || null,
							channelRouting,
						},
					});
				} else {
					const alertIdempotencyKey = `${idempotencyKey.trim()}:${alertId}`;

					let existingReplay = null;
					let reconciliationError = null;
					try {
						if (typeof alertStorageService.getReplayAttemptByIdempotencyKey === 'function') {
							existingReplay = await alertStorageService.getReplayAttemptByIdempotencyKey(alertId, alertIdempotencyKey);
						}
					} catch (checkErr) {
						console.warn('[AlertsController] Failed checking existing replay for alert:', alertId, checkErr.message);
						reconciliationError = checkErr;
					}

					if (reconciliationError) {
						alertResults.push({
							alertId,
							success: false,
							error: `Failed to reconcile existing replay attempt: ${reconciliationError.message || 'Storage unavailable'}`,
							code: 'RECONCILIATION_FAILED',
						});
						continue;
					}

					if (existingReplay) {
						const hasPastSuccess = Array.isArray(existingReplay.deliveryResults)
							&& existingReplay.deliveryResults.length > 0
							&& existingReplay.deliveryResults.some((r) => r && r.success === true);
						if (hasPastSuccess) {
							alertResults.push({
								alertId,
								success: true,
								replayId: existingReplay.id,
								results: existingReplay.deliveryResults || [],
							});
							continue;
						}
					}

					const replayPayload = {
						text: storedAlert.text,
						enriched: storedAlert.enrichmentData || undefined,
						source: storedAlert.source || 'alert-replay',
						signalClass: storedAlert.signalClass || undefined,
						session: storedAlert.session || undefined,
						chartBars: storedAlert.chartBars || undefined,
						chartSymbol: storedAlert.chartSymbol || undefined,
						timeframe: storedAlert.timeframe || undefined,
						replay: {
							originalAlertId: alertId,
							idempotencyKey: alertIdempotencyKey,
						},
						...storedChannelRouting,
					};

					try {
						const results = await notificationManager.sendToChannels(replayPayload, channels);
						const hasSuccessfulDelivery = Array.isArray(results)
							&& results.length > 0
							&& results.some((r) => r && r.success === true);

						if (hasSuccessfulDelivery) {
							let replayId = null;
							try {
								replayId = await alertStorageService.saveReplayAttempt({
									alertId,
									idempotencyKey: alertIdempotencyKey,
									channels,
									deliveryResults: results,
								});
							} catch (storageErr) {
								console.warn('[AlertsController] Failed to record replay attempt in Firestore for alert:', alertId, storageErr.message);
							}

							alertResults.push({
								alertId,
								success: true,
								replayId,
								results,
							});
						} else {
							alertResults.push({
								alertId,
								success: false,
								error: results && results.length > 0 ? 'Channel delivery failed' : 'No notification channels delivered',
								code: 'DELIVERY_FAILED',
								results: results || [],
							});
						}
					} catch (sendErr) {
						console.warn('[AlertsController] Failed to send replay to channels for alert:', alertId, sendErr.message);
						alertResults.push({
							alertId,
							success: false,
							error: sendErr.message || 'Failed to send replay',
							code: 'DELIVERY_FAILED',
						});
					}
				}
			}

			const successCount = alertResults.filter((r) => r.success).length;
			const failureCount = alertResults.length - successCount;
			const auditResult = successCount === alertResults.length
				? 'success'
				: (successCount > 0 ? 'partial_success' : 'failure');

			auditLog(
				AUDIT_CATEGORIES.ADMIN_ACTION,
				null,
				'batch_alert_replay',
				{
					count: uniqueAlertIds.length,
					successCount,
					failureCount,
					channels,
					dryRun: Boolean(dryRun),
				},
				auditResult,
				req,
			);

			if (dryRun) {
				return res.status(200).json({
					success: true,
					dryRun: true,
					results: alertResults,
				});
			}

			return res.status(200).json({
				success: true,
				results: alertResults,
			});
		});
	};
}

function batchExportAlerts(req, res) {
	return handleAsync(req, res, '/api/alerts/batch/export', async () => {
		if (!alertStorageService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const alertIds = req.body && req.body.alertIds;
		if (!Array.isArray(alertIds) || alertIds.length === 0 || alertIds.length > MAX_EXPORT_LIMIT || alertIds.some(id => typeof id !== 'string' || !id.trim())) {
			return sendErrorFrom(res, 400, {
				error: `alertIds must be a non-empty array of up to ${MAX_EXPORT_LIMIT} alert IDs.`,
				code: 'INVALID_REQUEST',
			});
		}

		const format = parseExportFormat(req.body?.format ?? req.query?.format);
		if (!format) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid export format. Use jsonl or csv.',
				code: 'INVALID_REQUEST',
			});
		}

		const includeText = parseBooleanFlag(req.body?.includeText ?? req.query?.includeText, false);
		if (includeText === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid includeText flag. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}

		const includeEnrichment = parseBooleanFlag(req.body?.includeEnrichment ?? req.query?.includeEnrichment, false);
		if (includeEnrichment === null) {
			return sendErrorFrom(res, 400, {
				error: 'Invalid includeEnrichment flag. Use true or false.',
				code: 'INVALID_REQUEST',
			});
		}
		const result = await alertStorageService.exportAlertsByIds({
			alertIds,
			includeText,
			includeEnrichment,
		});

		const fileDate = new Date().toISOString().substring(0, 10);
		const filename = `alerts-batch-export-${fileDate}.${format === 'csv' ? 'csv' : 'jsonl'}`;
		res.set('Content-Disposition', `attachment; filename="${filename}"`);

		if (format === 'csv') {
			res.type('text/csv; charset=utf-8');
			return res.status(200).send(`${buildCsv(result.alerts, { includeText, includeEnrichment })}\n`);
		}

		res.type('application/x-ndjson; charset=utf-8');
		const body = result.alerts.map(alert => JSON.stringify(alert)).join('\n');
		return res.status(200).send(body ? `${body}\n` : '');
	});
}

function batchDeleteAlerts(req, res) {
	return handleAsync(req, res, '/api/alerts/batch/delete', async () => {
		if (!alertStorageService.isEnabled()) {
			auditLog(
				AUDIT_CATEGORIES.ADMIN_ACTION,
				null,
				'batch_alert_delete',
				{ reason: 'feature_disabled' },
				'failure',
				req,
			);
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const alertIds = req.body && req.body.alertIds;
		if (!Array.isArray(alertIds) || alertIds.length === 0 || alertIds.length > MAX_BATCH_DELETE_LIMIT || alertIds.some(id => typeof id !== 'string' || !id.trim())) {
			return sendErrorFrom(res, 400, {
				error: `alertIds must be a non-empty array of up to ${MAX_BATCH_DELETE_LIMIT} alert IDs.`,
				code: 'INVALID_REQUEST',
			});
		}

		let result;
		try {
			result = await alertStorageService.deleteAlerts(alertIds);
		} catch (error) {
			auditLog(
				AUDIT_CATEGORIES.ADMIN_ACTION,
				null,
				'batch_alert_delete',
				{
					requestedCount: alertIds.length,
					code: error.code || 'DELETE_FAILED',
				},
				'failure',
				req,
			);
			throw error;
		}
		auditLog(
			AUDIT_CATEGORIES.ADMIN_ACTION,
			null,
			'batch_alert_delete',
			{
				requestedCount: alertIds.length,
				deletedCount: result.deleted,
			},
			'success',
			req,
		);
		return res.status(200).json({
			success: true,
			deleted: result.deleted,
		});
	});
}

function handleAsync(req, res, endpoint, handler) {
	return Promise.resolve(handler()).catch((error) => {
		console.error('[AlertsController] Request failed:', error.message);
		const statusCode = error.code === alertStorageService.STORAGE_UNAVAILABLE_CODE
			|| error.code === alertFeedbackStorageService.STORAGE_UNAVAILABLE_CODE
			? 503
			: (error.code === 'INVALID_REQUEST' ? 400 : 500);
		sentryService.captureRuntimeError({
			channel: 'alerts-controller',
			error,
			http: {
				endpoint,
				method: req.method,
				statusCode,
			},
			// `extra.category` is what SentryService maps onto a Sentry tag, so this
			// is the supported way to make a read-path outage alertable by category
			// instead of by message text (#1285).
			...(isFirestoreErrorCategory(error.category)
				? { extra: { category: error.category, missingIndex: error.missingIndex === true } }
				: {}),
		});

		if (statusCode === 503) {
			// `category` is the sanitized Firestore enum from the storage layer, so
			// an operator can tell a rejected query from a credential/init failure
			// without a Cloud Logging session (#1285). It is never the provider
			// message, which embeds the project/database path and index definition.
			const body = {
				error: error.message,
				code: alertStorageService.STORAGE_UNAVAILABLE_CODE,
			};
			if (isFirestoreErrorCategory(error.category)) {
				body.category = error.category;
			}
			if (error.missingIndex === true) {
				body.missingIndex = true;
			}
			return sendErrorFrom(res, 503, body);
		}

		if (statusCode === 400) {
			return sendErrorFrom(res, 400, {
				error: error.message,
				code: 'INVALID_REQUEST',
			});
		}

		return sendErrorFrom(res, 500, {
			error: 'Internal server error',
			code: 'INTERNAL_ERROR',
		});
	});
}

function submitFeedback(req, res) {
	return handleAsync(req, res, '/api/alerts/feedback', async () => {
		const body = req.body || {};
		const alertId = typeof body.alertId === 'string' ? body.alertId.trim() : '';
		const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
		const verdictRaw = body.verdict;
		const source = body.source;

		if (!alertId) {
			return sendErrorFrom(res, 400, {
				error: 'alertId is required and must be a non-empty string.',
				code: 'INVALID_REQUEST',
			});
		}
		if (!chatId) {
			return sendErrorFrom(res, 400, {
				error: 'chatId is required and must be a non-empty string.',
				code: 'INVALID_REQUEST',
			});
		}
		if (typeof verdictRaw !== 'string'
			|| !alertFeedbackStorageService.VALID_VERDICTS.has(verdictRaw.trim().toLowerCase())) {
			return sendErrorFrom(res, 400, {
				error: 'verdict must be "up" or "down".',
				code: 'INVALID_REQUEST',
			});
		}

		const result = await alertFeedbackStorageService.saveFeedback({
			alertId,
			chatId,
			verdict: verdictRaw,
			source,
			symbol: body.symbol,
			exchange: body.exchange,
		});

		return res.status(200).json({
			success: true,
			persisted: result.persisted,
			source: result.source,
			alertId,
			verdict: result.persisted ? verdictRaw.trim().toLowerCase() : null,
		});
	});
}

function getFeedbackSummary(req, res) {
	return handleAsync(req, res, '/api/alerts/feedback/summary', async () => {
		const from = parseOptionalTimestamp(req.query.from, 'from');
		if (from.error) {
			return sendErrorFrom(res, 400, from.error);
		}
		const to = parseOptionalTimestamp(req.query.to, 'to');
		if (to.error) {
			return sendErrorFrom(res, 400, to.error);
		}
		const limit = parseSummaryLimit(req.query.limit);
		if (limit === null) {
			return sendErrorFrom(res, 400, {
				error: `Invalid limit. Use an integer between 1 and ${MAX_SUMMARY_LIMIT}.`,
				code: 'INVALID_REQUEST',
			});
		}

		const source = typeof req.query.source === 'string' && req.query.source.trim()
			? req.query.source.trim().toLowerCase()
			: undefined;

		const result = await alertFeedbackStorageService.listFeedbackEntries({
			from: from.value,
			to: to.value,
			limit,
			...(source ? { source } : {}),
		});

		return res.status(200).json({
			success: true,
			feedback: {
				total: result.aggregate.total,
				up: result.aggregate.up,
				down: result.aggregate.down,
				ratio: result.aggregate.ratio,
				bySource: result.aggregate.bySource,
				bySymbol: result.aggregate.bySymbol,
				byExchange: result.aggregate.byExchange,
				source: result.source,
				window: result.window,
			},
		});
	});
}

function acknowledgeAlert(req, res) {
	return handleAsync(req, res, `/api/alerts/${req.params.alertId}/acknowledge`, async () => {
		if (!alertStorageService.isEnabled() || !alertAcknowledgementService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const { alertId } = req.params;
		if (!alertId) {
			return sendErrorFrom(res, 400, {
				error: 'Missing alertId parameter',
				code: 'INVALID_REQUEST',
			});
		}

		const body = req.body || {};
		const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
		if (!chatId) {
			return sendErrorFrom(res, 400, {
				error: 'chatId is required in the request body.',
				code: 'INVALID_REQUEST',
			});
		}

		const storedAlert = await alertStorageService.getAlertById(alertId);
		if (!storedAlert) {
			return sendErrorFrom(res, 404, {
				error: 'Alert not found',
				code: 'NOT_FOUND',
			});
		}

		const record = await alertAcknowledgementService.saveAcknowledgement({
			alertId,
			chatId,
			action: body.action,
			notes: body.notes,
			symbol: storedAlert.symbol,
			exchange: storedAlert.exchange,
		});

		return res.status(201).json({
			success: true,
			ackId: record.ackId,
			alertId: record.alertId,
			action: record.action,
			notes: record.notes,
			acknowledgedAt: record.acknowledgedAt,
			updatedAt: record.updatedAt,
			storage: record.storage,
		});
	});
}

function getAcknowledgementBreakdown(req, res) {
	return handleAsync(req, res, `/api/alerts/${req.params.alertId}/acknowledgements/breakdown`, async () => {
		if (!alertStorageService.isEnabled() || !alertAcknowledgementService.isEnabled()) {
			return sendErrorFrom(res, 403, {
				error: 'Alert storage feature is disabled. Set ENABLE_FIRESTORE_ALERT_STORAGE=true to enable.',
				code: 'FEATURE_DISABLED',
			});
		}

		const { alertId } = req.params;
		if (!alertId) {
			return sendErrorFrom(res, 400, {
				error: 'Missing alertId parameter',
				code: 'INVALID_REQUEST',
			});
		}

		const breakdown = await alertAcknowledgementService.getAcknowledgementBreakdown(alertId);
		return res.status(200).json({
			success: true,
			alertId: breakdown.alertId,
			total: breakdown.total,
			breakdown: breakdown.breakdown,
			storage: breakdown.storage,
			...(breakdown.coverage ? { coverage: breakdown.coverage } : {}),
		});
	});
}

module.exports = {
	listAlerts,
	getAlertById,
	listReplays,
	replayAlert,
	batchReplayAlerts,
	batchExportAlerts,
	batchDeleteAlerts,
	summarizeAlerts,
	exportAlerts,
	submitFeedback,
	getFeedbackSummary,
	acknowledgeAlert,
	getAcknowledgementBreakdown,
	VALID_SUMMARY_INTERVALS,
	buildCsv,
};
