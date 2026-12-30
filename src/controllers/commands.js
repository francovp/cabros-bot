const {
	fetchSymbolPrice,
	fetchSymbolsPrices,
	parseSymbolList,
	MAX_BATCH_SYMBOLS,
} = require('./commands/handlers/core/fetchPriceCryptoSymbol');
const { watchlistCommand } = require('./commands/handlers/watchlist');
const { createStartCommand } = require('./commands/handlers/start/startCommand');
const { userPriceAlertCmd } = require('./commands/handlers/core/userPriceAlertHandler');
const { reactionsSymbol } = require('./commands/handlers/reactionsSymbol');
const { jobService } = require('../services/jobs/JobService');
const { getNewsMonitor } = require('./webhooks/handlers/newsMonitor/newsMonitor');
const { tradingViewMcpService } = require('../services/tradingview/TradingViewMcpService');
const signalOutcomeService = require('../services/storage/SignalOutcomeService');
const alertStorageService = require('../services/storage/AlertStorageService');
const alertAcknowledgementService = require('../services/storage/AlertAcknowledgementService');
const sentryService = require('../services/monitoring/SentryService');
const { getTelegramCommandMenu } = require('../lib/telegramCommandMenu');
const pretradeCheck = require('./pretradeCheck/pretradeCheck');
const {
	premarketBriefService,
	parseSymbolsInput: parsePremarketSymbolsInput,
	formatPremarketMessages,
} = require('../services/premarket/PremarketBriefService');
const {
	normalizeLeaderboardOptions,
	DEFAULT_LEADERBOARD_WINDOW,
} = require('../services/storage/outcomesLeaderboard');
const { resolveSymbolQuery } = require('../services/symbols/aliasResolver');
const { isChatAuthorized } = require('../lib/telegramCommandAuth');
const { chatPreferenceService } = require('../services/preferences/ChatPreferenceService');
const {
	normalizeBackslashes,
	smartEscapeMarkdownV2,
	escapeRiskFieldValue,
} = require('../services/notification/formatters/markdownV2Formatter');
const { getBuildInfo, formatVersionMessage } = require('../lib/deploymentEnvironment');
const {
	isMaintenanceModeEnabled,
	telegramMaintenanceMode,
	sendMaintenanceReply,
	TELEGRAM_MAINTENANCE_NOTICE,
} = require('../lib/maintenanceMode');

const READINESS_ERROR_LABELS = {
	http_5xx: 'error HTTP 5xx del servidor TradingView',
	http_4xx: 'error HTTP 4xx del servidor TradingView',
	timeout: 'timeout de TradingView',
	invalid_response: 'respuesta inválida de TradingView',
	request_failed: 'fallo de petición a TradingView',
	circuit_breaker_open: 'circuit breaker abierto por fallos consecutivos',
};

function formatReadinessErrorLabel(category) {
	if (typeof category !== 'string' || !category) return null;
	return READINESS_ERROR_LABELS[category] || null;
}

async function getTradingViewReadinessWarning() {
	if (!tradingViewMcpService || typeof tradingViewMcpService.getStatus !== 'function') {
		return null;
	}
	try {
		if (typeof tradingViewMcpService.syncDurableStatus === 'function') {
			await tradingViewMcpService.syncDurableStatus();
		}
	} catch {
		// Fail open: remote sync failure must never block readiness checks
	}
	let status;
	try {
		status = tradingViewMcpService.getStatus({ enabled: true });
	} catch (error) {
		// Fail open: a broken readiness probe must never block job creation.
		return null;
	}
	if (!status || status.status !== 'degraded') {
		return null;
	}
	const categoryLabel = formatReadinessErrorLabel(status.lastErrorCategory);
	const detail = categoryLabel ? ` (último error: ${categoryLabel})` : '';
	return `⚠️ TradingView MCP está degradado${detail}. El job se creará pero puede fallar.`;
}

const DEFAULT_TELEGRAM_COMMAND_RATE_LIMITS = Object.freeze({
	start: { max: 5, windowMs: 60_000 },
	precio: { max: 10, windowMs: 60_000 },
	analisis: { max: 3, windowMs: 3_600_000 },
	scanner: { max: 3, windowMs: 3_600_000 },
	noticias: { max: 3, windowMs: 3_600_000 },
	preferencias: { max: 20, windowMs: 60_000 },
	watchlist: { max: 20, windowMs: 60_000 },
	filtro: { max: 20, windowMs: 60_000 },
	silencio: { max: 20, windowMs: 60_000 },
	umbral: { max: 20, windowMs: 60_000 },
	categorias: { max: 20, windowMs: 60_000 },
	alerta: { max: 10, windowMs: 60_000 },
	history: { max: 10, windowMs: 60_000 },
	reactions: { max: 10, windowMs: 60_000 },
	top: { max: 10, windowMs: 60_000 },
	version: { max: 10, windowMs: 60_000 },
	subscribe: { max: 10, windowMs: 60_000 },
	subscriptions: { max: 20, windowMs: 60_000 },
	unsubscribe: { max: 20, windowMs: 60_000 },
});
const TELEGRAM_COMMAND_ALIASES = Object.freeze({
	analysis: 'analisis',
	news: 'noticias',
	preferences: 'preferencias',
	filter: 'filtro',
	quiet: 'silencio',
	threshold: 'umbral',
	categories: 'categorias',
	alert: 'alerta',
	alertas: 'history',
	reacciones: 'reactions',
	suscripciones: 'subscriptions',
});
const MAX_TELEGRAM_COMMAND_RATE_LIMIT = 1_000;
const MAX_TELEGRAM_COMMAND_WINDOW_MS = 86_400_000;
const telegramCommandRateLimitBuckets = new Map();

function getTelegramCommandRateLimits() {
	const raw = process.env.TELEGRAM_COMMAND_RATE_LIMITS_JSON;
	if (!raw) return DEFAULT_TELEGRAM_COMMAND_RATE_LIMITS;
	try {
		const configured = JSON.parse(raw);
		return Object.fromEntries(Object.entries(DEFAULT_TELEGRAM_COMMAND_RATE_LIMITS).map(([command, fallback]) => {
			const candidate = configured && configured[command];
			const max = candidate && typeof candidate.max === 'number' ? candidate.max : NaN;
			const windowMs = candidate && typeof candidate.windowMs === 'number' ? candidate.windowMs : NaN;
			return [command, Number.isSafeInteger(max) && max > 0 && max <= MAX_TELEGRAM_COMMAND_RATE_LIMIT
				&& Number.isSafeInteger(windowMs) && windowMs > 0 && windowMs <= MAX_TELEGRAM_COMMAND_WINDOW_MS
				? { max, windowMs }
				: fallback];
		}));
	} catch {
		return DEFAULT_TELEGRAM_COMMAND_RATE_LIMITS;
	}
}

async function telegramCommandRateLimiter(context, next) {
	if (process.env.ENABLE_TELEGRAM_COMMAND_RATE_LIMITING === 'false') return next();
	const message = context.message || {};
	const text = String(message.text || '');
	const commandEntity = Array.isArray(message.entities)
		&& message.entities.find((entity) => entity.type === 'bot_command'
			&& entity.offset === 0);
	if (!commandEntity) return next();
	const commandToken = text.slice(commandEntity.offset, commandEntity.offset + commandEntity.length);
	if (!commandToken.startsWith('/')) return next();
	const [rawCommand, recipient] = commandToken.slice(1).split('@', 2);
	if (recipient !== undefined
		&& (!context.me || recipient.toLowerCase() !== String(context.me).replace(/^@/, '').toLowerCase())) return next();
	const command = TELEGRAM_COMMAND_ALIASES[rawCommand] || rawCommand;
	const rule = getTelegramCommandRateLimits()[command];
	const chatId = getChatId(context);
	if (!rule || chatId === undefined || chatId === null) return next();

	const now = Date.now();
	const key = `${chatId}:${command}`;
	const timestamps = (telegramCommandRateLimitBuckets.get(key) || []).filter((timestamp) => now - timestamp < rule.windowMs);
	if (timestamps.length >= rule.max) {
		const retryAfterSeconds = Math.max(1, Math.ceil((timestamps[0] + rule.windowMs - now) / 1000));
		try {
			await context.reply(`demasiadas solicitudes para /${command}. Intenta nuevamente en ${retryAfterSeconds} s.`);
		} catch (error) {
			console.error('[commands] Failed to send Telegram rate-limit reply:', error.message);
		}
		return;
	}

	if (telegramCommandRateLimitBuckets.size >= 10_000 && !telegramCommandRateLimitBuckets.has(key)) {
		const configuredLimits = getTelegramCommandRateLimits();
		for (const [bucketKey, bucket] of telegramCommandRateLimitBuckets) {
			const bucketCommand = bucketKey.slice(bucketKey.lastIndexOf(':') + 1);
			const bucketRule = configuredLimits[bucketCommand];
			if (!bucketRule || bucket.every((timestamp) => now - timestamp >= bucketRule.windowMs)) {
				telegramCommandRateLimitBuckets.delete(bucketKey);
			}
		}
		// ponytail: reject new buckets at the cap; use an overflow/LRU bucket if this ceiling matters.
		if (telegramCommandRateLimitBuckets.size >= 10_000) {
			try {
				await context.reply(`demasiadas solicitudes para /${command}. Intenta nuevamente más tarde.`);
			} catch (error) {
				console.error('[commands] Failed to send Telegram rate-limit reply:', error.message);
			}
			return;
		}
	}
	timestamps.push(now);
	telegramCommandRateLimitBuckets.set(key, timestamps);
	return next();
}

telegramCommandRateLimiter.reset = () => telegramCommandRateLimitBuckets.clear();
const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
const BATCH_PRICE_TRUNCATION_NOTICE = '\n\n_\\(Respuesta truncada por límite de Telegram\\)_';

function escapeBatchPriceText(value) {
	return escapeRiskFieldValue(normalizeBackslashes(String(value || '')));
}

function sliceSafeEscapedMarkdownV2(escapedText, maxLength) {
	if (maxLength <= 0) return '';
	if (escapedText.length <= maxLength) return escapedText;
	let end = maxLength;
	let trailingBackslashes = 0;
	for (let i = end - 1; i >= 0 && escapedText[i] === '\\'; i--) {
		trailingBackslashes += 1;
	}
	if (trailingBackslashes % 2 === 1) {
		end -= 1;
	}
	return escapedText.slice(0, end);
}

function formatBatchEntryLines(rawText) {
	return String(rawText || '')
		.split('\n')
		.map((line, index) => (index === 0 ? `• ${escapeBatchPriceText(line)}` : `  ${escapeBatchPriceText(line)}`))
		.join('\n');
}

function formatBatchPriceReply(results, maxLength = TELEGRAM_MAX_MESSAGE_LENGTH) {
	const header = '*📊 Precios*';
	if (maxLength < header.length) {
		return '';
	}
	const entries = results.map((r) => {
		if (r.success && r.message) {
			return formatBatchEntryLines(r.message);
		}
		return formatBatchEntryLines(`${r.symbol}: ${r.error || 'no disponible'}`);
	});

	const fullText = [header, ...entries].join('\n');
	if (fullText.length <= maxLength) {
		return fullText;
	}

	if (header.length + BATCH_PRICE_TRUNCATION_NOTICE.length > maxLength) {
		return header;
	}

	const budget = maxLength - BATCH_PRICE_TRUNCATION_NOTICE.length;
	let current = header;
	let includedCount = 0;
	for (const entry of entries) {
		const candidate = `${current}\n${entry}`;
		if (candidate.length <= budget) {
			current = candidate;
			includedCount += 1;
			continue;
		}
		if (includedCount === 0 && current.length + 3 < budget) {
			const availableForFirst = budget - current.length - 3; // "\n• " = 3 chars
			const rawFirst = results[0]?.success && results[0]?.message
				? String(results[0].message)
				: `${results[0]?.symbol || ''}: ${results[0]?.error || 'no disponible'}`;
			const escapedFirst = escapeBatchPriceText(rawFirst.replace(/\n+/g, ' '));
			const sliced = sliceSafeEscapedMarkdownV2(escapedFirst, availableForFirst);
			if (sliced.length > 0) {
				current = `${current}\n• ${sliced}`;
			}
		}
		break;
	}
	return `${current}${BATCH_PRICE_TRUNCATION_NOTICE}`;
}

const getPrice = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const text = (context.message && context.message.text) || '';
	const messageSplited = text.trim().split(/\s+/);
	const rawArg = messageSplited.slice(1).join(' ');
	const symbols = parseSymbolList(rawArg);
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.precio',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/precio',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'query.symbol': rawArg || 'missing',
			'query.batch_size': symbols.length,
		},
	});

	try {
		if (symbols.length === 0) {
			const error = new Error('Por favor indica un símbolo. Ejemplo: /precio BTCUSDT o /precio NVDA');
			error.userMessage = 'Por favor indica un símbolo. Ejemplo: /precio BTCUSDT o /precio NVDA';
			error.isUserFriendly = true;
			throw error;
		}

		if (symbols.length === 1) {
			const result = await fetchSymbolPrice(context, {
				parentSpan: commandSpan,
				rawSymbol: symbols[0],
			});
			if (result && result.message) {
				await context.reply(result.message);
			} else if (result && result.symbol && result.price !== undefined) {
				await context.reply(`Precio de ${result.symbol} es ${result.price}`);
			}
			return;
		}

		const results = await fetchSymbolsPrices(symbols, { parentSpan: commandSpan });
		await context.reply(formatBatchPriceReply(results), { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error(error);
		if (!error.isUserFriendly) {
			sentryService.captureRuntimeError({
				channel: 'telegram',
				error,
				extra: {
					command: 'getPrice',
					chatId,
					symbol: rawArg,
					batchSize: symbols.length,
				},
			});
		}
		try {
			const replyText = error.userMessage || (rawArg
				? `No pude obtener el precio de ${rawArg}. Verifica el símbolo e intenta de nuevo.`
				: 'Por favor indica un símbolo. Ejemplo: /precio BTCUSDT o /precio NVDA');
			await context.reply(replyText);
		} catch (replyError) {
			console.error('Failed to send error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const DEFAULT_WARNING_REPLY_TIMEOUT_MS = 3000;
let warningReplyTimeoutMs = DEFAULT_WARNING_REPLY_TIMEOUT_MS;

function getWarningReplyTimeoutMs() {
	return warningReplyTimeoutMs;
}

function setWarningReplyTimeoutMsForTest(timeoutMs) {
	warningReplyTimeoutMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : DEFAULT_WARNING_REPLY_TIMEOUT_MS;
}

function sendReadinessWarning(context, warningText, signal) {
	const chatId = getChatId(context);
	if (context?.telegram && typeof context.telegram.callApi === 'function' && chatId !== undefined && chatId !== null) {
		return context.telegram.callApi('sendMessage', {
			chat_id: chatId,
			text: warningText,
		}, { signal });
	}
	if (typeof context?.reply === 'function') {
		return context.reply(warningText, { signal });
	}
	return Promise.resolve();
}

/**
 * Routing merged into a created job's payload.
 *
 * Telegram contexts carry no `notificationRouting` and keep `{ telegramChatId }`
 * unchanged. Issue #886's WhatsApp bridge sets it so a job is delivered to the chat
 * the command arrived in rather than to a GreenAPI chat id shaped like a Telegram
 * one. A malformed override is ignored: dropping routing would turn the job into an
 * unintended broadcast.
 */
function resolveJobRouting(context, chatId) {
	const override = context && context.notificationRouting;
	if (override && typeof override === 'object' && !Array.isArray(override)) {
		return { ...override };
	}
	return chatId !== undefined && chatId !== null ? { telegramChatId: String(chatId) } : {};
}

const createTradingViewJobCommand = (type, command, buildPayload) => async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const args = parseCommandArgs(context);
	const commandSpan = sentryService.startInactiveSpan({
		name: `telegram.command.${command}`,
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': `/${command}`,
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'tradingview.job_type': type,
		},
	});

	try {
		const payload = {
			...buildPayload(args),
			...resolveJobRouting(context, chatId),
		};
		if (typeof jobService.validateJobRequest === 'function') {
			jobService.validateJobRequest(type, payload);
		}
		const readinessWarning = await getTradingViewReadinessWarning();
		if (readinessWarning) {
			try {
				await withTimeout(
					(signal) => sendReadinessWarning(context, readinessWarning, signal),
					getWarningReplyTimeoutMs(),
					'Timeout sending MCP readiness warning',
				);
			} catch (replyError) {
				// A failed or timed-out warning reply must never block job creation.
				console.error('Failed to send MCP readiness warning:', replyError.message);
			}
		}
		const result = await jobService.createJob(type, payload, buildBotFromContext(context));
		await context.reply(`Job ${result.jobId} creado para ${type}. Estado: ${result.status}.`);
	} catch (error) {
		await replyValidationError(context, error);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: {
				command,
				chatId,
			},
		});
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const JOBS_COMMAND_LIMIT = 5;
const JOBS_COMMAND_TIMEOUT_MS = 8000;
const JOB_STATUS_LABELS = {
	pending: 'pendiente',
	processing: 'procesando',
	completed: 'completado',
	failed: 'fallido',
	cancelled: 'cancelado',
	timed_out: 'expirado',
};

function formatJobStatus(job) {
	const status = JOB_STATUS_LABELS[job.status] || job.status || 'desconocido';
	const progress = job.progress && Number.isFinite(job.progress.current) && Number.isFinite(job.progress.total)
		? ` (${job.progress.current}/${job.progress.total})`
		: '';
	return `${status}${progress}`;
}

function formatJobResult(job) {
	const summary = job.summary || {};
	if (job.type === 'market-scanner') {
		return `${summary.success || 0}/${summary.totalScans || 0} escaneos OK, ${summary.totalItems || 0} items, ${summary.delivered || 0} entregas`;
	}
	return `${summary.analyzed || 0}/${summary.total || 0} símbolos analizados, ${summary.error || 0} errores, ${summary.delivered || 0} entregas`;
}

function formatJobDelivery(job) {
	if (!Array.isArray(job.deliveryResults) || job.deliveryResults.length === 0) return ' Entrega: no registrada.';
	const delivered = job.deliveryResults.filter((result) => result.success).length;
	if (delivered === job.deliveryResults.length) return ' Entrega: OK.';
	if (delivered > 0) return ' Entrega: parcial.';
	return ' Entrega: fallida.';
}

function formatJobList(jobs) {
	return [
		'Jobs recientes:',
		...jobs.slice(0, JOBS_COMMAND_LIMIT).map((job) => `• ${job.jobId} — ${formatJobStatus(job)}`),
	].join('\n');
}

function formatJobDetail(job) {
	const lines = [
		`Job ${job.jobId}`,
		`Tipo: ${job.type}`,
		`Estado: ${formatJobStatus(job)}`,
	];
	if (job.status === 'completed') {
		lines.push(`Resultado: ${formatJobResult(job)}.${formatJobDelivery(job)}`);
	} else if (job.status === 'failed' || job.status === 'timed_out') {
		lines.push(`Error: ${job.error || 'el procesamiento no terminó correctamente'}.`);
	}
	return lines.join('\n');
}

const jobsCommand = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const args = parseCommandArgs(context);
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.jobs',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/jobs',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
		},
	});

	try {
		if (chatId === undefined || chatId === null) {
			await context.reply('No pude identificar el chat para consultar sus jobs.');
			return;
		}

		const jobId = args.positionals[0];
		if (jobId) {
			const job = await withTimeout(
				(signal) => jobService.getJob(jobId, { telegramChatId: String(chatId), signal }),
				JOBS_COMMAND_TIMEOUT_MS,
				'job store read timed out',
			);
			await context.reply(job ? formatJobDetail(job) : `No encontré el job ${jobId}. Puede haber expirado.`);
		} else {
			const jobs = await withTimeout(
				(signal) => jobService.listJobs({
					limit: JOBS_COMMAND_LIMIT,
					telegramChatId: String(chatId),
					signal,
				}),
				JOBS_COMMAND_TIMEOUT_MS,
				'job store read timed out',
			);
			await context.reply(jobs.length ? formatJobList(jobs) : 'No hay jobs recientes.');
		}
	} catch (error) {
		console.error('[commands] /jobs failed:', error.message);
		if (error.name !== 'AbortError' && error.name !== 'TimeoutError' && error.code !== 'TIMEOUT') {
			sentryService.captureRuntimeError({
				channel: 'telegram',
				error,
				extra: { command: 'jobs', chatId },
			});
		}
		try {
			await context.reply('No pude consultar los jobs ahora mismo. Intenta nuevamente más tarde.');
		} catch (replyError) {
			console.error('Failed to send error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const HISTORY_DEFAULT_LIMIT = 5;
const HISTORY_MAX_LIMIT = 20;
const HISTORY_FETCH_LIMIT = 100;
const HISTORY_COMMAND_TIMEOUT_MS = 8000;
const HISTORY_STATUS_VALUES = new Set(['delivered', 'failed', 'partial', 'skipped']);

function parseHistoryFilters(args) {
	const first = String(args.positionals[0] || '').trim();
	const second = String(args.positionals[1] || '').trim();
	const isStatusCommand = ['status', 'estado'].includes(first.toLowerCase());
	const rawStatus = isStatusCommand ? (second || args.options.status) : args.options.status;

	let positionalLimit;
	let symbol;

	if (isStatusCommand) {
		const third = String(args.positionals[2] || '').trim();
		if (/^\d+$/.test(third)) {
			positionalLimit = Number(third);
		}
	} else if (/^\d+$/.test(first)) {
		positionalLimit = Number(first);
	} else if (first) {
		symbol = first.toUpperCase();
		if (/^\d+$/.test(second)) {
			positionalLimit = Number(second);
		}
	}

	const rawLimit = args.options.limit !== undefined ? Number(args.options.limit) : positionalLimit;
	const parsedLimit = Number(rawLimit);

	return {
		symbol,
		status: HISTORY_STATUS_VALUES.has(String(rawStatus || '').toLowerCase())
			? String(rawStatus).toLowerCase()
			: undefined,
		limit: Number.isInteger(parsedLimit) && parsedLimit > 0
			? Math.min(parsedLimit, HISTORY_MAX_LIMIT)
			: HISTORY_DEFAULT_LIMIT,
	};
}

function getAlertDeliveryStatus(alert) {
	const results = Array.isArray(alert.deliveryResults) ? alert.deliveryResults : [];
	if (results.length === 0) return 'unknown';
	const nonSkipped = results.filter((result) => result && !result.skipped);
	if (nonSkipped.length === 0) return 'skipped';
	const delivered = nonSkipped.filter((result) => result.success).length;
	if (delivered === nonSkipped.length) return 'delivered';
	if (delivered === 0) return 'failed';
	return 'partial';
}

function matchesHistoryFilters(alert, filters) {
	if (filters.symbol) {
		const symbol = String(alert.symbol || '').toUpperCase();
		const exchange = alert.exchange ? `${String(alert.exchange).toUpperCase()}:${symbol}` : symbol;
		if (filters.symbol !== symbol && filters.symbol !== exchange) return false;
	}
	return !filters.status || getAlertDeliveryStatus(alert) === filters.status;
}

function escapeTelegramText(value) {
	return String(value ?? '').replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

function formatHistoryTime(receivedAt) {
	const date = new Date(receivedAt);
	return Number.isNaN(date.getTime()) ? 'fecha desconocida' : `${date.toISOString().slice(11, 16)} UTC`;
}

function formatHistoryDelivery(results) {
	if (!Array.isArray(results) || results.length === 0) return 'no registrada';
	return results
		.filter((result) => result && result.channel)
		.map((result) => {
			const channel = escapeTelegramText(result.channel);
			if (result.skipped) {
				return `${channel} OMITIDO`;
			}
			return `${channel} ${result.success ? 'OK' : 'FALLÓ'}`;
		})
		.join(', ') || 'no registrada';
}

function formatAlertHistory(alerts, limit) {
	const lines = [`*Historial de alertas* \\(últimas ${limit}\\)`, ''];
	alerts.forEach((alert, index) => {
		const symbol = escapeTelegramText(alert.symbol || 'desconocido');
		const sentiment = escapeTelegramText(alert.enrichmentData?.sentiment || 'N/D');
		lines.push(`${index + 1}\\. *${symbol}* \\- ${escapeTelegramText(formatHistoryTime(alert.receivedAt))}`);
		lines.push(`   Sentimiento: ${sentiment} \\| Enriquecida: ${alert.enriched ? 'sí' : 'no'}`);
		lines.push(`   Entrega: ${formatHistoryDelivery(alert.deliveryResults)}`);
		lines.push('');
	});
	return lines.join('\n').trim();
}

const alertHistoryCommand = async (context) => {
	const chatId = getChatId(context);
	if (!isChatAuthorized(chatId)) {
		console.warn('[commands] /history requested from unauthorized chat:', chatId);
		await context.reply('No tienes autorización para consultar el historial de alertas.');
		return;
	}
	const args = parseCommandArgs(context);
	const filters = parseHistoryFilters(args);
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.history',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/history',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'query.symbol': filters.symbol || 'all',
		},
	});

	try {
		if (!alertStorageService.isEnabled()) {
			await context.reply('El historial de alertas está desactivado — pide a un operador que active ENABLE_FIRESTORE_ALERT_STORAGE');
			return;
		}

		const result = await withTimeout(
			() => alertStorageService.listAlerts({ limit: HISTORY_FETCH_LIMIT }),
			HISTORY_COMMAND_TIMEOUT_MS,
			'alert history read timed out',
		);
		const alerts = (Array.isArray(result?.alerts) ? result.alerts : [])
			.filter((alert) => matchesHistoryFilters(alert, filters))
			.slice(0, filters.limit);
		if (alerts.length === 0) {
			const suffix = filters.symbol ? ` para ${escapeTelegramText(filters.symbol)}` : '';
			await context.reply(`No hay alertas recientes${suffix}\\.`, { parse_mode: 'MarkdownV2' });
			return;
		}
		await context.reply(formatAlertHistory(alerts, filters.limit), { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error('[commands] /history failed:', error.message);
		const expected = error.name === 'AbortError'
			|| error.name === 'TimeoutError'
			|| error.code === 'TIMEOUT'
			|| error.code === alertStorageService.STORAGE_UNAVAILABLE_CODE;
		if (!expected) {
			sentryService.captureRuntimeError({ channel: 'telegram', error, extra: { command: 'history', chatId } });
		}
		try {
			await context.reply('No pude consultar el historial ahora mismo. Intenta nuevamente más tarde.');
		} catch (replyError) {
			console.error('Failed to send error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const expandedAnalysisCmd = createTradingViewJobCommand(
	'expanded-analysis',
	'analisis',
	(args) => ({
		type: 'expanded-analysis',
		symbols: parseCsvOption(args, 'symbols', args.positionals),
		timeframe: args.options.timeframe,
		includeMultiTimeframe: parseBooleanOption(args.options.mtf ?? args.options.includeMultiTimeframe),
		timeoutMs: parseIntegerOption(args.options.timeoutMs, 'timeoutMs'),
	}),
);

const marketScannerCmd = createTradingViewJobCommand(
	'market-scanner',
	'scanner',
	(args) => ({
		type: 'market-scanner',
		scans: parseCsvOption(args, 'scans'),
		exchange: args.options.exchange,
		timeframe: args.options.timeframe,
		limit: parseIntegerOption(args.options.limit, 'limit'),
		bbw_threshold: parseNumberOption(args.options.bbw_threshold ?? args.options.bbwThreshold, 'bbw_threshold'),
		timeoutMs: parseIntegerOption(args.options.timeoutMs, 'timeoutMs'),
	}),
);

const newsMonitorCmd = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const args = parseCommandArgs(context);
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.noticias',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/noticias',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
		},
	});

	try {
		const req = {
			method: 'POST',
			body: {
				crypto: parseCsvOption(args, 'crypto', args.positionals),
				stocks: parseCsvOption(args, 'stocks'),
			},
		};
		const response = await invokeNewsMonitor(req);

		if (response.statusCode >= 400) {
			await context.reply(`No pude ejecutar noticias: ${response.body.error}`);
			return;
		}

		const summary = response.body.summary || {};
		await context.reply(
			`Noticias listas. Analizados: ${summary.analyzed || 0}, cache: ${summary.cached || 0}, alertas: ${summary.alerts_sent || 0}.`,
		);
	} catch (error) {
		await replyValidationError(context, error);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: {
				command: 'noticias',
				chatId,
			},
		});
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const cryptoBotCmd = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.cryptobot',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/cryptobot',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
		},
	});

	try {
		const messageText = (context.message && context.message.text) || '';
		const messageSplited = messageText.trim().split(/\s+/);
		const cmd = messageSplited[1];
		switch (cmd) {
		case 'id':
			await context.reply(`Chat Id: ${chatId}`);
			break;
		default:
			await context.reply('Subcomando no reconocido. Uso: /cryptobot id');
			break;
		}
	} catch (error) {
		console.error(error);
		// Capture Telegram command errors to Sentry (T015)
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: {
				command: 'cryptoBotCmd',
				chatId,
			},
		});
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const OUTCOMES_COMMAND_LIMIT = 5;
const OUTCOMES_COMMAND_MAX_SCAN_DOCS = 300;
const OUTCOME_EXCHANGE_PATTERN = /^[A-Z0-9_]{1,30}$/;
const OUTCOME_SYMBOL_PATTERN = /^[A-Z0-9._-]{1,30}$/;
// Bounded deadline for the outcome store read so a chat command can never hold
// the handler open indefinitely behind a large Firestore scan.
const OUTCOMES_COMMAND_TIMEOUT_MS = 8000;

const PRETRADE_COMMAND_TIMEOUT_MS = 6000;
const PRETRADE_COMMAND_HIT_RATE_LIMIT = 100;

function escapeOutcomeText(value) {
	return String(value).replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

const outcomesCommand = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const args = parseCommandArgs(context);
	const rawSymbol = (args.positionals[0] || '').trim();
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.outcomes',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/outcomes',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'query.symbol': rawSymbol || 'missing',
		},
	});

	try {
		if (!signalOutcomeService.isEnabled()) {
			await context.reply(
				'El seguimiento de resultados de señales está desactivado — pide a un operador que active ENABLE_SIGNAL_OUTCOME_TRACKING',
			);
			return;
		}

		if (rawSymbol.toLowerCase() === 'trend' || rawSymbol.toLowerCase() === 'tendencia') {
			let days = 7;
			const requestedDays = parseInt(args.positionals[1] || args.options.days, 10);
			if (!isNaN(requestedDays) && requestedDays > 0) {
				days = Math.min(Math.max(requestedDays, 1), 180);
			}
			const toDate = new Date().toISOString().slice(0, 10);
			const fromDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
			const trendResult = await withTimeout(
				(signal) => signalOutcomeService.getOutcomesTrend({
					window: '1D',
					bucket: 'all',
					from: fromDate,
					to: toDate,
					signal,
				}),
				OUTCOMES_COMMAND_TIMEOUT_MS,
				'outcome trend read timed out',
			);
			const trend = Array.isArray(trendResult && trendResult.trend) ? trendResult.trend : [];
			if (trend.length === 0) {
				await context.reply(
					'Sin snapshots diarios de resultados todavía \\(los snapshots se generan para cohortes maduras\\)',
					{ parse_mode: 'MarkdownV2' },
				);
				return;
			}
			const header = `*📈 Tendencia de resultados \\(últimos ${days} días, ventana 1D\\)*\n\n`;
			const chunks = [];
			let currentChunk = header;

			for (const point of trend) {
				const rate = point.hitRatePercent !== null ? `${escapeOutcomeText(point.hitRatePercent.toFixed(1))}%` : 'n/d';
				const mfe = point.avgMfe !== null ? `${escapeOutcomeText(`${point.avgMfe >= 0 ? '+' : ''}${point.avgMfe.toFixed(1)}%`)}` : 'n/d';
				const mae = point.avgMae !== null ? `${escapeOutcomeText(`${point.avgMae.toFixed(1)}%`)}` : 'n/d';
				const line = `• *${escapeOutcomeText(point.date)}*: ${rate} acierto \\(${point.wins}/${point.sampleSize}\\) \\| MFE: ${mfe} \\| MAE: ${mae}\n`;

				if (currentChunk.length + line.length > 4000) {
					chunks.push(currentChunk.trimEnd());
					currentChunk = line;
				} else {
					currentChunk += line;
				}
			}
			if (currentChunk.trim()) {
				chunks.push(currentChunk.trimEnd());
			}

			for (const chunk of chunks) {
				await context.reply(chunk, { parse_mode: 'MarkdownV2' });
			}
			return;
		}

		const parsed = parseOutcomeSymbol(rawSymbol);
		if (!parsed) {
			await context.reply(
				'Uso: `/outcomes simbolo` — por ejemplo `/outcomes BTCUSDT` o `/outcomes BINANCE:BTCUSDT`',
				{ parse_mode: 'MarkdownV2' },
			);
			return;
		}

		const result = await withTimeout(
			(signal) => signalOutcomeService.listOutcomes({
				symbol: parsed.symbol,
				exchange: parsed.exchange,
				limit: OUTCOMES_COMMAND_LIMIT,
				maxScanDocs: OUTCOMES_COMMAND_MAX_SCAN_DOCS,
				status: 'evaluated',
				signal,
			}),
			OUTCOMES_COMMAND_TIMEOUT_MS,
			'outcome store read timed out',
		);

		const outcomes = Array.isArray(result && result.outcomes) ? result.outcomes : [];
		if (outcomes.length === 0) {
			await context.reply(
				`Sin resultados evaluados para ${escapeOutcomeText(parsed.symbol)} todavía — vuelve a intentarlo cuando se evalúen más señales`,
				{ parse_mode: 'MarkdownV2' },
			);
			return;
		}
		let ackFooter = null;
		try {
			if (alertAcknowledgementService.isEnabled()) {
				const ackSummary = await withTimeout(
					() => alertAcknowledgementService.summarizeAcknowledgements({
						symbol: parsed.symbol,
						exchange: parsed.exchange,
					}),
					OUTCOMES_COMMAND_TIMEOUT_MS,
					'acknowledgement summary timed out',
				);
				if (ackSummary && ackSummary.total > 0) {
					ackFooter = {
						took: ackSummary.breakdown ? (ackSummary.breakdown.took_trade || 0) : 0,
						total: ackSummary.total,
						incomplete: Boolean(ackSummary.coverage && ackSummary.coverage.complete === false),
					};
				}
			}
		} catch (_) {
			ackFooter = null;
		}
		await context.reply(formatOutcomesMessage(parsed.symbol, outcomes, ackFooter), { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error('[commands] /outcomes failed:', error.message);
		const isExpectedError = Boolean(
			error.isUserFriendly ||
			error.name === 'AbortError' ||
			error.name === 'TimeoutError' ||
			error.code === 'TIMEOUT' ||
			(error.code && error.code === signalOutcomeService.STORAGE_UNAVAILABLE_CODE),
		);
		if (!isExpectedError) {
			sentryService.captureRuntimeError({
				channel: 'telegram',
				error,
				extra: {
					command: 'outcomes',
					chatId,
					symbol: rawSymbol,
				},
			});
		}
		try {
			await context.reply('No pude consultar los resultados ahora mismo. Intenta nuevamente más tarde.');
		} catch (replyError) {
			console.error('Failed to send error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

function parseOutcomeSymbol(rawSymbol) {
	const value = String(rawSymbol || '').trim().toUpperCase();
	if (!value) return null;
	let symbolPart = value;
	let exchange;
	if (value.includes(':')) {
		const parts = value.split(':');
		if (parts.length !== 2) {
			return null;
		}
		exchange = parts[0];
		symbolPart = parts[1];
		if (!OUTCOME_EXCHANGE_PATTERN.test(exchange) || !OUTCOME_SYMBOL_PATTERN.test(symbolPart)) {
			return null;
		}
		return { symbol: symbolPart, exchange };
	}
	if (!OUTCOME_SYMBOL_PATTERN.test(symbolPart)) {
		return null;
	}
	return { symbol: symbolPart, exchange: undefined };
}

const TOP_COMMAND_DEFAULT_LIMIT = 5;
const TOP_COMMAND_MAX_LIMIT = 10;

/**
 * Parse positional and `key=value` options for `/top` reusing `parseCommandArgs`.
 * @param {Object|string} contextOrText
 * @returns {Object}
 */
function parseTopCommandArgs(contextOrText) {
	const context = typeof contextOrText === 'string'
		? { message: { text: contextOrText } }
		: (contextOrText || {});
	const { positionals, options } = parseCommandArgs(context);

	const rawOptions = {
		groupBy: undefined,
		window: DEFAULT_LEADERBOARD_WINDOW,
		minTrades: 10,
		sort: 'expectancy',
		order: 'desc',
		limit: TOP_COMMAND_DEFAULT_LIMIT,
	};

	const optionAliases = {
		groupby: 'groupBy',
		group: 'groupBy',
		by: 'groupBy',
		window: 'window',
		w: 'window',
		mintrades: 'minTrades',
		min: 'minTrades',
		limit: 'limit',
		n: 'limit',
		sort: 'sort',
		order: 'order',
	};

	for (const [rawKey, val] of Object.entries(options)) {
		const mapped = optionAliases[rawKey.trim().toLowerCase()];
		if (!mapped) {
			throw new Error(`Opción no reconocida: ${rawKey}`);
		}
		rawOptions[mapped] = val;
	}

	for (const token of positionals) {
		if (/^(1h|4h|1d|1w)$/i.test(token)) {
			rawOptions.window = token;
		} else if (!rawOptions.groupBy) {
			rawOptions.groupBy = token;
		} else {
			throw new Error(`Argumento inesperado: ${token}`);
		}
	}

	const normalized = normalizeLeaderboardOptions(rawOptions);
	if (normalized.limit > TOP_COMMAND_MAX_LIMIT) {
		throw new Error(`limit máximo para /top es ${TOP_COMMAND_MAX_LIMIT}`);
	}
	return normalized;
}

/**
 * Format leaderboard API payload as MarkdownV2 for Telegram `/top`.
 * @param {Object} payload
 * @returns {string}
 */
function formatTopLeaderboardMessage(payload) {
	const groupLabel = Array.isArray(payload?.groupBy) && payload.groupBy.length > 0
		? payload.groupBy.join(' + ')
		: 'setupType';
	const windowLabel = payload?.window || DEFAULT_LEADERBOARD_WINDOW;
	const minTradesLabel = payload?.minTradesApplied ?? 10;
	const entries = Array.isArray(payload?.ranked) ? payload.ranked : [];

	const lines = [
		`*🏆 Top Outcomes \\(${escapeOutcomeText(windowLabel)}\\)*`,
		`_Grupo: ${escapeOutcomeText(groupLabel)} · minTrades\\=${escapeOutcomeText(minTradesLabel)} · sort\\=${escapeOutcomeText(payload?.sort || 'expectancy')}_`,
	];

	if (entries.length === 0) {
		const excluded = Number(payload?.excludedBelowThreshold) || 0;
		lines.push(
			`Sin cohortes con al menos ${escapeOutcomeText(minTradesLabel)} trades evaluados en ${escapeOutcomeText(windowLabel)}\\.`,
		);
		if (excluded > 0) {
			lines.push(`⚠️ ${escapeOutcomeText(excluded)} cohortes bajo el mínimo fueron excluidas del ranking\\.`);
		}
		if (payload?.coverage?.truncatedByScanLimit) {
			lines.push('ℹ️ Muestra acotada al límite de 1000 señales del rango\\.');
		}
		return lines.join('\n');
	}

	lines.push('');
	for (const entry of entries) {
		const badge = entry.isStatisticallyReliable ? '✅' : '⚠️';
		const hitText = `${(Number(entry.hitRate || 0) * 100).toFixed(1)}%`;
		const rText = typeof entry.expectancyR === 'number' && Number.isFinite(entry.expectancyR)
			? `${entry.expectancyR >= 0 ? '+' : ''}${entry.expectancyR.toFixed(2)}R`
			: 'n/d';
		let ciText;
		if (entry.expectancyRCI95 && typeof entry.expectancyRCI95.lower === 'number' && typeof entry.expectancyRCI95.upper === 'number') {
			ciText = `[${entry.expectancyRCI95.lower.toFixed(2)}, ${entry.expectancyRCI95.upper.toFixed(2)}]R`;
		} else if (entry.hitRateCI95) {
			ciText = `Wilson [${(entry.hitRateCI95.lower * 100).toFixed(0)}%, ${(entry.hitRateCI95.upper * 100).toFixed(0)}%]`;
		} else {
			ciText = 'n/d';
		}

		lines.push(
			`\`#${entry.rank}\` ${badge} *${escapeOutcomeText(entry.key)}* · \`n=${entry.trades}\` · hit ${escapeOutcomeText(hitText)} · ${escapeOutcomeText(rText)} · CI ${escapeOutcomeText(ciText)}`,
		);
	}

	const excludedCount = Number(payload?.excludedBelowThreshold) || 0;
	if (excludedCount > 0) {
		lines.push('');
		lines.push(`⚠️ ${escapeOutcomeText(excludedCount)} cohortes bajo \`minTrades=${escapeOutcomeText(minTradesLabel)}\` excluidas`);
	}
	if (payload?.coverage?.truncatedByScanLimit) {
		lines.push('ℹ️ Muestra acotada al límite de 1000 señales del rango\\.');
	}

	return lines.join('\n');
}

/**
 * Telegram `/top` handler returning ranked setup performance with statistical guards.
 * @param {Object} context
 * @returns {Promise<void>}
 */
const topCommand = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}

	const span = sentryService.startInactiveSpan({
		name: 'telegram.command.top',
		op: 'telegram.command',
	});

	try {
		const isEnabled = signalOutcomeService.isEnabled()
			&& (typeof signalOutcomeService.isLeaderboardEnabled !== 'function' || signalOutcomeService.isLeaderboardEnabled());
		if (!isEnabled) {
			await context.reply(
				'El seguimiento de resultados de señales está desactivado — pide a un operador que active ENABLE_SIGNAL_OUTCOME_TRACKING',
			);
			return;
		}

		let parsed;
		try {
			parsed = parseTopCommandArgs(context);
		} catch (validationError) {
			await context.reply(
				'Uso: `/top [setupType|symbol|exchange|side|promptSource] [window=1D] [minTrades=10] [limit=5]` \\(máx `limit=10`\\)',
				{ parse_mode: 'MarkdownV2' },
			);
			return;
		}

		const payload = await withTimeout(
			(signal) => signalOutcomeService.getOutcomesLeaderboard({
				groupBy: parsed.groupBy,
				window: parsed.window,
				minTrades: parsed.minTrades,
				sort: parsed.sort,
				order: parsed.order,
				limit: parsed.limit,
				signal,
			}),
			OUTCOMES_COMMAND_TIMEOUT_MS,
			'Top leaderboard query timed out',
		);

		await context.reply(formatTopLeaderboardMessage(payload), { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error('Error executing /top command:', error);
		const isStorageUnavailable = Boolean(error && error.code === signalOutcomeService.STORAGE_UNAVAILABLE_CODE);
		const isTimeoutOrAbort = Boolean(error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error.code === 'TIMEOUT'));
		if (!isStorageUnavailable && !isTimeoutOrAbort) {
			sentryService.captureRuntimeError({
				channel: 'telegram',
				error,
				feature: 'telegram-commands',
				extra: {
					command: 'topCommand',
					chatId: context?.chat?.id,
				},
			});
		}
		try {
			if (isStorageUnavailable) {
				await context.reply('El almacenamiento de resultados no está disponible en este momento. Intenta nuevamente más tarde.');
			} else {
				await context.reply('No pude consultar el leaderboard de resultados ahora mismo. Intenta nuevamente más tarde.');
			}
		} catch {
			// Best effort notification on failure
		}
	} finally {
		sentryService.endSpan(span);
	}
};

const pretradeCheckCommand = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const args = parseCommandArgs(context);
	const rawSymbol = (args.positionals[0] || '').trim();
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.check',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/check',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'query.symbol': rawSymbol || 'missing',
		},
	});

	try {
		const parsed = pretradeCheck.parseSymbol(rawSymbol);
		if (!parsed) {
			await context.reply(
				'Uso: `/check <simbolo>` — por ejemplo `/check BTCUSDT` o `/check BINANCE:BTCUSDT`',
				{ parse_mode: 'MarkdownV2' },
			);
			return;
		}

		const payload = await withTimeout(
			(signal) => pretradeCheck.composePretradeCheck({
				parsedSymbol: parsed,
				limit: PRETRADE_COMMAND_HIT_RATE_LIMIT,
				requestId: 'tg-check',
				signal,
			}),
			PRETRADE_COMMAND_TIMEOUT_MS,
			'pre-trade check timed out',
		);
		await context.reply(pretradeCheck.formatPretradeCheckMessage(payload), { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error('[commands] /check failed:', error.message);
		const isExpectedError = Boolean(
			error.isUserFriendly
			|| error.name === 'AbortError'
			|| error.name === 'TimeoutError'
			|| error.code === 'TIMEOUT',
		);
		if (!isExpectedError) {
			sentryService.captureRuntimeError({
				channel: 'telegram',
				error,
				extra: {
					command: 'check',
					chatId,
					symbol: rawSymbol,
				},
			});
		}
		try {
			await context.reply('No pude generar el pre-trade check ahora mismo. Intenta nuevamente más tarde.');
		} catch (replyError) {
			console.error('Failed to send /check error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const premarketCommand = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const args = parseCommandArgs(context);
	const fresh = args.options.fresh === 'true' || args.options.fresh === true;
	const rawSymbols = args.positionals.length > 0 ? args.positionals : (args.options.symbols || '');
	const parsedSymbols = parsePremarketSymbolsInput(rawSymbols);

	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.premarket',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/premarket',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'query.symbol_count': parsedSymbols.length,
		},
	});

	try {
		if (parsedSymbols.length === 0) {
			await context.reply(
				'Uso: `/premarket <simbolos>` — por ejemplo `/premarket NVDA,BINANCE:BTCUSDT,XAUUSD` \\(alias: `/premercado`\\)',
				{ parse_mode: 'MarkdownV2' },
			);
			return;
		}

		const quota = premarketBriefService.checkAndConsumeQuota(chatId);
		if (!quota.allowed) {
			const retryMinutes = Math.max(1, Math.ceil((quota.retryAfterSeconds || 60) / 60));
			await context.reply(
				`⚠️ *Daily limit reached* \\(${quota.used}/${quota.limit} briefs en 24h\\)\\. Intenta nuevamente en \\~${retryMinutes} min\\.`,
				{ parse_mode: 'MarkdownV2' },
			);
			return;
		}

		const brief = await premarketBriefService.generateBrief({
			symbols: parsedSymbols.map((s) => s.requested),
			fresh,
		});
		const messages = formatPremarketMessages(brief);
		for (const msg of messages) {
			await context.reply(msg, { parse_mode: 'MarkdownV2' });
		}
	} catch (error) {
		console.error('[commands] /premarket failed:', error.message);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: {
				command: 'premarket',
				chatId,
			},
		});
		try {
			await context.reply('No pude generar el brief pre-market ahora mismo. Intenta nuevamente más tarde.');
		} catch (replyError) {
			console.error('Failed to send /premarket error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

async function withTimeout(asyncFn, timeoutMs, message) {
	const ac = new AbortController();
	let timer;
	const timeoutPromise = new Promise((_, reject) => {
		timer = setTimeout(() => {
			ac.abort();
			const error = new Error(message);
			error.name = 'TimeoutError';
			error.code = 'TIMEOUT';
			error.isUserFriendly = true;
			reject(error);
		}, timeoutMs);
	});
	try {
		const promise = typeof asyncFn === 'function' ? asyncFn(ac.signal) : asyncFn;
		return await Promise.race([promise, timeoutPromise]);
	} finally {
		clearTimeout(timer);
	}
}

function formatOutcomesMessage(symbol, outcomes, ackFooter = null) {
	const lines = [
		`*📊 Rendimiento reciente — ${escapeOutcomeText(symbol)}*`,
		'',
	];
	if (ackFooter && typeof ackFooter.took === 'number' && typeof ackFooter.total === 'number' && ackFooter.total > 0) {
		const partialSuffix = ackFooter.incomplete ? ' \\(conteo parcial\\)' : '';
		lines.push(`✅ Tú tomaste ${ackFooter.took} de ${ackFooter.total} señales con acknowledgment para ${escapeOutcomeText(symbol)}${partialSuffix}`);
		lines.push('');
	}
	const configuredLabels = typeof signalOutcomeService.getOutcomeWindowLabels === 'function'
		? signalOutcomeService.getOutcomeWindowLabels()
		: {};
	outcomes.slice(0, OUTCOMES_COMMAND_LIMIT).forEach((outcome) => {
		const sideLabel = outcome.side === 'SELL' ? 'Venta' : 'Compra';
		const entry = Number.isFinite(outcome.price) ? escapeOutcomeText(outcome.price) : null;
		const receivedAt = outcome.receivedAt ? String(outcome.receivedAt).slice(0, 10) : '';
		lines.push(`• ${sideLabel}${entry !== null ? ` @ ${entry}` : ''}${receivedAt ? ` \\(${escapeOutcomeText(receivedAt)}\\)` : ''}`);

		const windowKeys = Object.keys(outcome.outcomes || {});
		windowKeys.forEach((winKey) => {
			const win = outcome.outcomes && outcome.outcomes[winKey];
			if (!win || win.status !== 'evaluated') return;
			const label = configuredLabels[winKey] || winKey;
			const returnPct = Number.isFinite(win.return)
				? `${escapeOutcomeText(`${win.return >= 0 ? '+' : ''}${win.return.toFixed(2)}%`)}`
				: 'n/d';
			let detail = returnPct;
			if (win.targetHit) detail += ' ✅ TP';
			else if (win.stopHit) detail += ' 🛑 SL';
			else if (win.firstHit === 'target') detail += ' ✅ TP';
			else if (win.firstHit === 'stop') detail += ' 🛑 SL';
			lines.push(`  ${label}: ${detail}`);
		});
	});
	lines.push('');
	lines.push(`_Últimas ${Math.min(outcomes.length, OUTCOMES_COMMAND_LIMIT)} señales evaluadas_`);
	return lines.join('\n');
}

function formatPreferencesMessage(prefs) {
	const symFilter = prefs.symbolFilter && prefs.symbolFilter.length > 0
		? prefs.symbolFilter.map((s) => `\`${smartEscapeMarkdownV2(s)}\``).join(', ')
		: '_Todos los símbolos_';
	const symExclude = prefs.symbolExclude && prefs.symbolExclude.length > 0
		? prefs.symbolExclude.map((s) => `\`${smartEscapeMarkdownV2(s)}\``).join(', ')
		: '_Ninguno_';
	const cats = prefs.categories && prefs.categories.length > 0
		? prefs.categories.map((c) => `\`${smartEscapeMarkdownV2(c)}\``).join(', ')
		: '_Todas_ \\(scanner, news, expanded, core, volume\\)';
	const conf = typeof prefs.minConfidence === 'number' && prefs.minConfidence > 0
		? `${Math.round(prefs.minConfidence * 100)}\\%`
		: '_Sin filtro_';
	const quiet = prefs.quietHoursStart !== null && prefs.quietHoursEnd !== null
		? `${String(prefs.quietHoursStart).padStart(2, '0')}:00 \\- ${String(prefs.quietHoursEnd).padStart(2, '0')}:00 \\(${smartEscapeMarkdownV2(prefs.timezone || 'America/Santiago')}\\)`
		: '_Desactivado_';

	return [
		'*⚙️ Preferencias para este chat*',
		'',
		`• *Símbolos permitidos*: ${symFilter}`,
		`• *Símbolos excluidos*: ${symExclude}`,
		`• *Categorías activas*: ${cats}`,
		`• *Confianza mínima*: ${conf}`,
		`• *Horas de silencio*: ${quiet}`,
		'',
		'*Comandos de configuración:*',
		'• `/filtro <simbolos>` \\(ej: `/filtro BTC,ETH` o `/filtro clear`\\)',
		'• `/filtro excluir <simbolos>` \\(ej: `/filtro excluir DOGEUSDT`\\)',
		'• `/silencio <inicio>,<fin>` \\(ej: `/silencio 23,7` o `/silencio off`\\)',
		'• `/umbral <min>` \\(ej: `/umbral 0.8` o `/umbral 80` o `/umbral off`\\)',
		'• `/categorias <lista>` \\(ej: `/categorias scanner,news` o `/categorias all`\\)',
	].join('\n');
}

const preferenciasCmd = async (context) => {
	const chatId = getChatId(context);
	if (!chatId) return;
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.preferencias',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/preferencias',
			'telegram.chat_id': String(chatId),
		},
	});

	try {
		const prefs = await chatPreferenceService.getPreferences(chatId, 'telegram');
		const message = formatPreferencesMessage(prefs);
		await context.reply(message, { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error(error);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: { command: 'preferenciasCmd', chatId },
		});
		await context.reply('Error al obtener preferencias.');
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const filtroCmd = async (context) => {
	const chatId = getChatId(context);
	if (!chatId) return;
	const { positionals } = parseCommandArgs(context);

	try {
		if (positionals.length === 0) {
			const prefs = await chatPreferenceService.getPreferences(chatId, 'telegram');
			const symList = prefs.symbolFilter.length > 0 ? prefs.symbolFilter.join(', ') : 'Todos';
			const excList = prefs.symbolExclude.length > 0 ? prefs.symbolExclude.join(', ') : 'Ninguno';
			return await context.reply(
				`*Filtro actual:*\n• Permitidos: \`${smartEscapeMarkdownV2(symList)}\`\n• Excluidos: \`${smartEscapeMarkdownV2(excList)}\`\n\nUso: \`/filtro BTC,ETH\` o \`/filtro clear\` o \`/filtro excluir DOGE\``,
				{ parse_mode: 'MarkdownV2' },
			);
		}

		const firstArg = positionals[0].toLowerCase();
		if (firstArg === 'excluir' || firstArg === 'exclude') {
			if (positionals.length === 1 || ['clear', 'off', 'none', 'ninguno'].includes(positionals[1]?.toLowerCase())) {
				await chatPreferenceService.setPreferences(chatId, 'telegram', { symbolExclude: [] });
				return await context.reply('*Filtro de exclusión desactivado*', { parse_mode: 'MarkdownV2' });
			}
			const rawSymbols = positionals.slice(1).join(' ').replace(/,/g, ' ');
			const symbols = rawSymbols.split(/\s+/).map((s) => s.trim()).filter(Boolean);
			const updated = await chatPreferenceService.setPreferences(chatId, 'telegram', { symbolExclude: symbols });
			const list = updated.symbolExclude.join(', ');
			return await context.reply(
				`*Símbolos excluidos actualizados:*\n\`${smartEscapeMarkdownV2(list)}\``,
				{ parse_mode: 'MarkdownV2' },
			);
		}

		if (['clear', 'off', 'none', 'todos', 'all'].includes(firstArg)) {
			await chatPreferenceService.setPreferences(chatId, 'telegram', { symbolFilter: [] });
			return await context.reply('*Filtro de símbolos desactivado*: recibirás todos los símbolos', { parse_mode: 'MarkdownV2' });
		}

		const rawSymbols = positionals.join(' ').replace(/,/g, ' ');
		const symbols = rawSymbols.split(/\s+/).map((s) => s.trim()).filter(Boolean);
		const updated = await chatPreferenceService.setPreferences(chatId, 'telegram', { symbolFilter: symbols });
		const list = updated.symbolFilter.join(', ');
		return await context.reply(
			`*Filtro de símbolos actualizado:*\n\`${smartEscapeMarkdownV2(list)}\``,
			{ parse_mode: 'MarkdownV2' },
		);
	} catch (error) {
		console.error(error);
		await context.reply(`Error en filtro: ${error.message}`);
	}
};

const silencioCmd = async (context) => {
	const chatId = getChatId(context);
	if (!chatId) return;
	const { positionals, options } = parseCommandArgs(context);

	try {
		if (positionals.length === 0) {
			const prefs = await chatPreferenceService.getPreferences(chatId, 'telegram');
			const current = prefs.quietHoursStart !== null && prefs.quietHoursEnd !== null
				? `${prefs.quietHoursStart}:00 - ${prefs.quietHoursEnd}:00 (${prefs.timezone})`
				: 'Desactivado';
			return await context.reply(
				`*Horas de silencio actuales:* ${smartEscapeMarkdownV2(current)}\n\nUso: \`/silencio 23,7\` o \`/silencio off\``,
				{ parse_mode: 'MarkdownV2' },
			);
		}

		const firstArg = positionals[0].toLowerCase();
		if (['off', 'clear', 'disable', 'ninguno'].includes(firstArg)) {
			await chatPreferenceService.setPreferences(chatId, 'telegram', {
				quietHoursStart: null,
				quietHoursEnd: null,
			});
			return await context.reply('*Horas de silencio desactivadas*', { parse_mode: 'MarkdownV2' });
		}

		// Support '23,7', '23-7', '23 7', '23:00,7:00'
		const rawTime = positionals.join(' ').replace(/[:]/g, '');
		const parts = rawTime.split(/[,-/\s]+/).filter(Boolean).map((p) => {
			const num = parseInt(p, 10);
			return num > 24 ? Math.floor(num / 100) : num;
		});

		if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1]) || parts[0] < 0 || parts[0] > 23 || parts[1] < 0 || parts[1] > 23) {
			return await context.reply('Formato inválido. Usa: `/silencio <inicio>,<fin>` (ej: `/silencio 23,7` o `/silencio off`)');
		}

		const tz = options.tz || options.timezone;
		const update = {
			quietHoursStart: parts[0],
			quietHoursEnd: parts[1],
			...(tz ? { timezone: tz } : {}),
		};
		const updated = await chatPreferenceService.setPreferences(chatId, 'telegram', update);
		return await context.reply(
			`*Horas de silencio configuradas:* ${updated.quietHoursStart}:00 \\- ${updated.quietHoursEnd}:00 \\(${smartEscapeMarkdownV2(updated.timezone)}\\)`,
			{ parse_mode: 'MarkdownV2' },
		);
	} catch (error) {
		console.error(error);
		await context.reply(`Error en silencio: ${error.message}`);
	}
};

const umbralCmd = async (context) => {
	const chatId = getChatId(context);
	if (!chatId) return;
	const { positionals } = parseCommandArgs(context);

	try {
		if (positionals.length === 0) {
			const prefs = await chatPreferenceService.getPreferences(chatId, 'telegram');
			const current = prefs.minConfidence > 0 ? `${Math.round(prefs.minConfidence * 100)}%` : 'Sin umbral';
			return await context.reply(
				`*Umbral de confianza actual:* ${smartEscapeMarkdownV2(current)}\n\nUso: \`/umbral 0.8\` o \`/umbral 80\` o \`/umbral off\``,
				{ parse_mode: 'MarkdownV2' },
			);
		}

		const firstArg = positionals[0].toLowerCase();
		if (['off', 'clear', '0', 'none'].includes(firstArg)) {
			await chatPreferenceService.setPreferences(chatId, 'telegram', { minConfidence: 0 });
			return await context.reply('*Umbral de confianza desactivado*: recibirás todas las señales', { parse_mode: 'MarkdownV2' });
		}

		const rawVal = parseFloat(firstArg.replace('%', ''));
		if (isNaN(rawVal) || rawVal < 0) {
			return await context.reply('Valor inválido. Usa: `/umbral 0.8` o `/umbral 80` o `/umbral off`');
		}

		const updated = await chatPreferenceService.setPreferences(chatId, 'telegram', { minConfidence: rawVal });
		return await context.reply(
			`*Umbral de confianza actualizado:* ${Math.round(updated.minConfidence * 100)}\\%`,
			{ parse_mode: 'MarkdownV2' },
		);
	} catch (error) {
		console.error(error);
		await context.reply(`Error en umbral: ${error.message}`);
	}
};

const categoriasCmd = async (context) => {
	const chatId = getChatId(context);
	if (!chatId) return;
	const { positionals } = parseCommandArgs(context);

	try {
		if (positionals.length === 0) {
			const prefs = await chatPreferenceService.getPreferences(chatId, 'telegram');
			const current = prefs.categories.length > 0 ? prefs.categories.join(', ') : 'Todas';
			return await context.reply(
				`*Categorías actuales:* \`${smartEscapeMarkdownV2(current)}\`\n\nCategorías válidas: \`scanner\`, \`news\`, \`expanded\`, \`core\`, \`volume\`\nUso: \`/categorias scanner,news\` o \`/categorias all\``,
				{ parse_mode: 'MarkdownV2' },
			);
		}

		const firstArg = positionals[0].toLowerCase();
		if (['all', 'clear', 'todas', 'off'].includes(firstArg)) {
			await chatPreferenceService.setPreferences(chatId, 'telegram', { categories: [] });
			return await context.reply('*Categorías actualizadas*: recibirás todas las alertas', { parse_mode: 'MarkdownV2' });
		}

		const rawCats = positionals.join(' ').replace(/,/g, ' ');
		const cats = rawCats.split(/\s+/).map((c) => c.trim()).filter(Boolean);
		const updated = await chatPreferenceService.setPreferences(chatId, 'telegram', { categories: cats });
		const list = updated.categories.length > 0 ? updated.categories.join(', ') : 'Todas';
		return await context.reply(
			`*Categorías actualizadas:*\n\`${smartEscapeMarkdownV2(list)}\``,
			{ parse_mode: 'MarkdownV2' },
		);
	} catch (error) {
		console.error(error);
		await context.reply(`Error en categorías: ${error.message}`);
	}
};

function buildHelpMessage() {
	return [
		'*🤖 Comandos disponibles en Cabros Bot*',
		'',
		'• `/precio <simbolo>` — Consulta el precio en Binance o Twelve Data \\(ej: `/precio BTCUSDT`, `/precio NVDA`\\)',
		'  _Hasta 10 símbolos separados por coma o espacio: `/precio BTCUSDT,ETHUSDT,NVDA` o `/precio BTCUSDT ETHUSDT`_',
		'• `/alerta <simbolo> <operador> <precio>` — Configura o gestiona alertas de precio \\(alias: `/alert`\\)',
		'  _Opciones: `/alerta BTCUSDT < 60000`, `/alerta list`, `/alerta cancel <id>`_',
		'• `/cryptobot id` — Muestra el Chat ID actual de Telegram',
		'• `/resolve <simbolo>` — Resuelve un ticker amigable a EXCHANGE:SYMBOL \\(ej: `/resolve GOLD` → `TVC:GOLD`\\)',
		'• `/analisis <simbolos>` — Crea un análisis técnico en TradingView \\(alias: `/analysis`\\)',
		'  _Opciones: `timeframe=1D`, `mtf=true`, `timeoutMs=300000`_',
		'• `/scanner` — Escaneo de mercado en TradingView \\(top gainers, losers, breakouts\\)',
		'  _Opciones: `scans=top_gainers,top_losers`, `exchange=BINANCE`, `timeframe=4h`, `limit=10`_',
		'• `/subscribe <scanner|analysis> ...` — Programa reportes recurrentes para este chat',
		'  _Gestiona con `/subscriptions` \\(`/suscripciones`\\) y `/unsubscribe <id|--all>`_ ',
		'• `/noticias` — Monitor y análisis de noticias con IA \\(alias: `/news`\\)',
		'  _Opciones: `crypto=BTCUSDT,ETHUSDT`, `stocks=NVDA`_',
		'• `/outcomes <simbolo>` — Rendimiento reciente de señales evaluadas \\(alias: `/rendimiento`\\)',
		'  _Ej: `/outcomes BINANCE:BTCUSDT`_',
		'• `/top [eje] [window=1D]` — Ranking de setups por expectancy y hit rate',
		'  _Ej: `/top setupType window=1D minTrades=10 limit=5`_',
		'• `/check <simbolo>` — Pre\\-trade check \\(precio \\+ hit\\-rate\\) \\(alias: `/pretrade`, `/setup`\\)',
		'  _Ej: `/check BINANCE:BTCUSDT` o `/check NVDA`_',
		'• `/premarket <simbolos>` — Brief pre\\-market \\(precio, niveles, HTF, noticias\\) \\(alias: `/premercado`\\)',
		'  _Ej: `/premarket NVDA,BINANCE:BTCUSDT,XAUUSD`_',
		'• `/preferencias` — Preferencias de alertas para este chat \\(símbolos, silencio, umbral, categorías\\)',
		'• `/watchlist` — Gestiona símbolos de interés para este chat',
		'  _Comandos rápidos: `/filtro`, `/silencio`, `/umbral`, `/categorias`_',
		'• `/jobs [jobId]` — Lista jobs recientes o muestra su estado \\(alias: `/trabajos`\\)',
		'• `/demo <alert|outcomes|scanner>` — Vista previa sintética \\(requiere `ENABLE_DEMO_MODE=true`\\)',
		'• `/history [simbolo] [limit]` — Consulta alertas recientes \\(alias: `/alertas`; admite `status=failed|partial|delivered`\\)',
		'• `/version` — Confirma la versión, commit y uptime del bot',
		'• `/help` / `/start` — Muestra este mensaje de ayuda',
	].join('\n');
}

const DEMO_COMMAND_SUBCOMMANDS = new Set(['alert', 'outcomes', 'scanner']);

const demoCmd = async (context) => {
	const chatId = getChatId(context);
	const { positionals, options } = parseCommandArgs(context);
	const subcommand = (positionals[0] || 'alert').toLowerCase();
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.demo',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/demo',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'demo.subcommand': subcommand,
		},
	});

	try {
		const { isDemoEnabled } = require('./demo');
		if (!isDemoEnabled()) {
			await context.reply('Demo deshabilitado. Configura `ENABLE_DEMO_MODE=true` para habilitarlo.', { parse_mode: 'MarkdownV2' });
			return;
		}

		if (!DEMO_COMMAND_SUBCOMMANDS.has(subcommand)) {
			await context.reply('Subcomando inválido. Usa `/demo alert`, `/demo outcomes`, o `/demo scanner`.', { parse_mode: 'MarkdownV2' });
			return;
		}

		const symbolOption = typeof options.symbol === 'string' ? options.symbol : '';
		const exchangeOption = typeof options.exchange === 'string' ? options.exchange : '';
		const header = '🧪 *DEMO* · datos sintéticos, no operar';

		if (subcommand === 'alert') {
			const text = typeof options.text === 'string' && options.text.length > 0
				? options.text
				: 'Sample demo alert desde Cabros Bot.';
			const reply = [
				header,
				'',
				text,
				'',
				'_Origen_: `demo` · _canal_: `telegram`',
			].join('\n');
			await context.reply(reply, { parse_mode: 'MarkdownV2' });
			return;
		}

		if (subcommand === 'outcomes') {
			const symbol = symbolOption || 'BINANCE:BTCUSDT';
			const reply = [
				header,
				'',
				`Simbolo: \`${symbol}\``,
				'Hit rate (sintético): 50%',
				'MFE medio: +2.5% / MAE medio: -1.8%',
				'',
				'_Datos sintéticos_, no se derivan de ninguna consulta histórica._',
			].join('\n');
			await context.reply(reply, { parse_mode: 'MarkdownV2' });
			return;
		}

		// scanner
		const exchange = exchangeOption || 'BINANCE';
		const reply = [
			header,
			'',
			`Exchange: \`${exchange}\``,
			'• BINANCE:BTCUSDT · +1.42%',
			'• BINANCE:ETHUSDT · -0.83%',
			'• BINANCE:SOLUSDT · +3.21%',
			'',
			'_Lista sintética_, no consulta TradingView MCP._',
		].join('\n');
		await context.reply(reply, { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error('[Demo] command failed:', error.message);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			feature: 'demo',
			extra: { chatId, subcommand },
		});
		try {
			await context.reply('No pude generar la vista demo. Revisa los logs.', { parse_mode: 'MarkdownV2' });
		} catch (replyError) {
			console.error('[Demo] failed to send error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const RESOLVE_COMMAND_MAX_RESULTS = 3;

function escapeMdV2Inline(value) {
	// Minimal MarkdownV2 escape for inline code/text inside the /resolve reply.
	// We render the canonical identifier inside `…` (inline code) and free
	// text outside, so we only escape the small set that breaks inline text.
	return String(value).replace(/([_*`\[\]()~>#+\-=|{}.!\\])/g, '\\$1');
}

const resolveCmd = async (context) => {
	const chatId = getChatId(context);
	const args = parseCommandArgs(context);
	const query = (args.positionals[0] || '').trim();
	const defaultExchange = (args.options.exchange || args.options.exchange || '').trim();
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.resolve',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/resolve',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'query.symbol': query || 'missing',
		},
	});

	try {
		if (!query) {
			await context.reply(
				'Uso: `/resolve <simbolo>`. Ejemplos: `/resolve GOLD`, `/resolve BTC`, `/resolve ES`',
			);
			return;
		}

		const { matches, normalizedQuery } = resolveSymbolQuery(query, {
			defaultExchange: defaultExchange || undefined,
			maxResults: RESOLVE_COMMAND_MAX_RESULTS,
		});

		if (matches.length === 0) {
			const escapedQuery = escapeMdV2Inline(normalizedQuery || query);
			await context.reply(
				`Sin coincidencias para \`${escapedQuery}\`. Probá con el identificador canónico \`EXCHANGE:SYMBOL\`.`,
			);
			return;
		}

		const lines = matches.map((match, index) => {
			const canonical = `${match.exchange}:${match.symbol}`;
			const confidence = match.matchType === 'exact' ? 'exacto' : 'aproximado';
			const assetClass = match.assetClass
				? ` _\\(${escapeMdV2Inline(match.assetClass)}\\)_`
				: '';
			const aliases = match.aliases && match.aliases.length > 0
				? `\n    _aliases:_ ${match.aliases.slice(0, 4).map((a) => '`' + escapeMdV2Inline(a) + '`').join(', ')}${match.aliases.length > 4 ? ', …' : ''}`
				: '';
			return `${index + 1}\\. \`${escapeMdV2Inline(canonical)}\` — ${confidence}${assetClass}${aliases}`;
		});

		const header = matches.length === 1
			? '*Coincidencia para* \\`' + escapeMdV2Inline(query) + '\\`'
			: '*Top ' + matches.length + ' coincidencias para* \\`' + escapeMdV2Inline(query) + '\\`\nUsa \\`/analisis EXCHANGE:SYMBOL\\` para ejecutar\\.';
		const message = `${header}\n\n${lines.join('\n\n')}`;

		await context.reply(message);
	} catch (error) {
		console.error(error);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: {
				command: 'resolveCmd',
				chatId,
				query,
			},
		});
		try {
			await context.reply('No pude resolver el símbolo. Intenta de nuevo.');
		} catch (replyError) {
			console.error('Failed to send error reply:', replyError);
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const helpCmd = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.help',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/help',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
		},
	});

	try {
		const message = buildHelpMessage();
		await context.reply(message, { parse_mode: 'MarkdownV2' });
	} catch (error) {
		console.error(error);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: {
				command: 'helpCmd',
				chatId,
			},
		});
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const startCmd = createStartCommand({ captureRuntimeError: sentryService.captureRuntimeError.bind(sentryService) });

function getChatId(context) {
	return context.update && context.update.message && context.update.message.chat && context.update.message.chat.id;
}

function parseCommandArgs(context) {
	const text = context.message && context.message.text ? context.message.text : '';
	const [, ...tokens] = text.trim().split(/\s+/).filter(Boolean);
	const positionals = [];
	const options = {};

	tokens.forEach((token) => {
		const equalIndex = token.indexOf('=');
		if (equalIndex === -1) {
			positionals.push(token);
			return;
		}

		const key = token.slice(0, equalIndex).trim();
		const value = token.slice(equalIndex + 1).trim();
		if (key) {
			options[key] = value;
		}
	});

	return { positionals, options };
}

function parseCsvOption(args, optionName, fallback = []) {
	const rawValues = args.options[optionName] !== undefined ? [args.options[optionName]] : fallback;
	return rawValues
		.flatMap((value) => String(value).split(','))
		.map((value) => value.trim())
		.filter(Boolean);
}

function parseBooleanOption(value) {
	if (value === undefined) return undefined;
	if (value === 'true') return true;
	if (value === 'false') return false;
	return value;
}

function parseIntegerOption(value, optionName) {
	if (value === undefined) return undefined;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
		throw new Error(`${optionName} debe ser un número entero`);
	}
	return parsed;
}

function parseNumberOption(value, optionName) {
	if (value === undefined) return undefined;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) {
		throw new Error(`${optionName} debe ser un número`);
	}
	return parsed;
}

function buildBotFromContext(context) {
	return {
		telegram: context.telegram,
	};
}

async function invokeNewsMonitor(req) {
	const newsMonitor = getNewsMonitor();
	let statusCode = 200;
	let body;
	const res = {
		status(code) {
			statusCode = code;
			return this;
		},
		json(payload) {
			body = payload;
			return payload;
		},
	};

	await newsMonitor.handleRequest(req, res);
	return { statusCode, body };
}

async function replyValidationError(context, error) {
	const suffix = error && error.message ? error.message : 'Error desconocido';
	await context.reply(`Comando inválido: ${suffix}`);
}

const {
	handleSubscribeCommand,
	handleListSubscriptionsCommand,
	handleUnsubscribeCommand,
} = require('./commands/handlers/core/chatSubscriptionCommands');

const reactionsCommand = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	return reactionsSymbol(context);
};

const DIGEST_COMMAND_RATE_LIMIT_MS = 5 * 60 * 1000;
const digestCommandBuckets = new Map();

const digestCmd = async (context) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}
	const chatId = getChatId(context);
	const { dailyDigestService, previousUtcDay } = require('../services/digest');
	const args = parseCommandArgs(context);
	const dryRun = args.positionals.includes('--dry-run') || args.options.dryRun === 'true' || args.options.dryRun === true;
	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.digest',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/digest',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
			'telegram.dry_run': Boolean(dryRun),
		},
	});
	try {
		if (!dailyDigestService.isEnabled()) {
			await context.reply('El digest diario está desactivado — pide a un operador que active ENABLE_DAILY_DIGEST');
			return;
		}
		if (chatId === undefined || chatId === null) {
			await context.reply('No pude identificar el chat de origen.');
			return;
		}
		const now = Date.now();
		const key = String(chatId);
		const recent = (digestCommandBuckets.get(key) || []).filter((ts) => now - ts < DIGEST_COMMAND_RATE_LIMIT_MS);
		if (recent.length >= 1) {
			const retryAfterSec = Math.max(1, Math.ceil((recent[0] + DIGEST_COMMAND_RATE_LIMIT_MS - now) / 1000));
			await context.reply(`demasiadas solicitudes para /digest. Intenta nuevamente en ${retryAfterSec} s.`);
			return;
		}
		recent.push(now);
		digestCommandBuckets.set(key, recent);
		const day = previousUtcDay(new Date());
		const result = await dailyDigestService.runDigestForDay(day, { dryRun, chatId: String(chatId) });
		if (dryRun) {
			await context.reply(result.text, { parse_mode: 'MarkdownV2' });
			return { ...result, chatId: String(chatId) };
		}
		if (result.sent) {
			await context.reply(`Digest ${result.dateStr} enviado.`);
		} else {
			await context.reply(`Digest no enviado (${result.reason || 'sin resultado'}).`);
		}
		return { ...result, chatId: String(chatId) };
	} catch (error) {
		console.error('[commands] /digest failed:', error.message);
		sentryService.captureRuntimeError({ channel: 'telegram', error, extra: { command: 'digest', chatId } });
		try {
			await context.reply('No pude generar el digest ahora mismo. Intenta nuevamente más tarde.');
		} catch {
			// Reporting the original failure must remain fail-open.
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

const versionCmd = async (context, env = process.env) => {
	if (isMaintenanceModeEnabled()) {
		await sendMaintenanceReply(context);
		return;
	}

	const chatId = getChatId(context);
	console.info(`command=version chatId=${chatId !== undefined && chatId !== null ? chatId : 'unknown'}`);

	const commandSpan = sentryService.startInactiveSpan({
		name: 'telegram.command.version',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/version',
			'telegram.chat_id': chatId ? String(chatId) : 'unknown',
		},
	});

	try {
		const build = getBuildInfo(env);
		const message = formatVersionMessage(build);
		await context.reply(message, { parse_mode: 'MarkdownV2' });
		return { success: true, build, message };
	} catch (error) {
		console.error('[VersionCmd] Failed to send version reply:', error);
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: {
				command: 'versionCmd',
				chatId,
			},
		});
		try {
			await context.reply('cabros-bot (version unavailable)');
		} catch {
			// Fail-open: swallow secondary reply failure
		}
	} finally {
		sentryService.endSpan(commandSpan);
	}
};

module.exports = {
	watchlistCommand,
	getPrice,
	userPriceAlertCmd,
	cryptoBotCmd,
	expandedAnalysisCmd,
	marketScannerCmd,
	jobsCommand,
	alertHistoryCommand,
	newsMonitorCmd,
	helpCmd,
	demoCmd,
	startCmd,
	outcomesCommand,
	topCommand,
	parseTopCommandArgs,
	formatTopLeaderboardMessage,
	pretradeCheckCommand,
	premarketCommand,
	resolveCmd,
	reactionsCommand,
	reactionsSymbol,
	versionCmd,
	versionCommand: versionCmd,
	preferenciasCmd,
	filtroCmd,
	silencioCmd,
	umbralCmd,
	categoriasCmd,
	formatPreferencesMessage,
	buildHelpMessage,
	getTelegramCommandMenu,
	parseCommandArgs,
	handleSubscribeCommand,
	handleListSubscriptionsCommand,
	handleUnsubscribeCommand,
	getTradingViewReadinessWarning,
	formatReadinessErrorLabel,
	sendReadinessWarning,
	telegramCommandRateLimiter,
	telegramMaintenanceMode,
	setWarningReplyTimeoutMsForTest,
	resolveJobRouting,
	digestCmd,
	digestCommandBuckets,
};
