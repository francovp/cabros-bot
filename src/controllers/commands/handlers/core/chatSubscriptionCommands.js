'use strict';

const {
	chatSubscriptionService,
	ChatSubscriptionValidationError,
	MAX_LIST_ENTRIES,
} = require('../../../../services/chatSubscriptions/ChatSubscriptionService');
const { isMaintenanceModeEnabled } = require('../../../../lib/maintenanceMode');
const { splitMessageIntoChunks } = require('../../../../lib/messageHelper');
const sentryService = require('../../../../services/monitoring/SentryService');

const TELEGRAM_SAFE_ESCAPED_LIMIT = 3800;

function getChatId(context) {
	if (!context || !context.chat) return null;
	return context.chat.id;
}

/**
 * Escapes all Telegram MarkdownV2 reserved characters including `_` and `*` so
 * scan identifiers like `top_gainers` and error messages render reliably.
 */
function escapeMarkdownV2Text(text) {
	return String(text || '').replace(/([\\_*[\]()~`>#+\-=|{}.!])/g, '\\$1');
}

function splitForMarkdownV2(rawText, maxEscapedLength = TELEGRAM_SAFE_ESCAPED_LIMIT) {
	const text = String(rawText || '');
	if (!text || escapeMarkdownV2Text(text).length <= maxEscapedLength) {
		return [text];
	}
	const blocks = text.split('\n\n');
	const chunks = [];
	let current = '';
	const flush = () => {
		if (current) {
			chunks.push(current);
			current = '';
		}
	};
	for (const block of blocks) {
		if (escapeMarkdownV2Text(block).length > maxEscapedLength) {
			flush();
			// Halving raw budget guarantees escaped output stays below 4096 even if every char is escaped.
			const subChunks = splitMessageIntoChunks(block, Math.floor(maxEscapedLength / 2));
			for (const sub of subChunks) {
				chunks.push(sub);
			}
			continue;
		}
		const candidate = current ? `${current}\n\n${block}` : block;
		if (escapeMarkdownV2Text(candidate).length <= maxEscapedLength) {
			current = candidate;
		} else {
			flush();
			current = block;
		}
	}
	flush();
	return chunks.length > 0 ? chunks : [text];
}

async function replyMarkdownV2(context, rawText) {
	const chunks = splitForMarkdownV2(rawText);
	for (const chunk of chunks) {
		const escaped = escapeMarkdownV2Text(chunk);
		try {
			await context.reply(escaped, { parse_mode: 'MarkdownV2' });
		} catch (_) {
			await context.reply(chunk);
		}
	}
}

function formatListEntry(entry) {
	const intervalHours = (entry.intervalMs / 3600000).toFixed(2);
	const typeLabel = entry.type === 'scanner' ? 'scanner' : 'analysis';
	const paramsSummary = entry.type === 'scanner'
		? `${entry.params.scans ? entry.params.scans.join(',') : ''} ${entry.params.exchange || ''} ${entry.params.timeframe || ''}`.trim()
		: `${(entry.params.symbols || []).join(',')} ${entry.params.exchange || ''} ${entry.params.timeframe || ''}`.trim();
	const next = entry.nextRunAt ? new Date(entry.nextRunAt).toLocaleString('es-CL') : 'pendiente';
	const shortId = entry.subscriptionId.split('-')[0];
	return [
		`#${shortId} ${typeLabel} cada ${intervalHours}h`,
		`  params: ${paramsSummary || '(default)'}`,
		`  próximo: ${next}`,
		entry.lastResultSummary ? `  último: ${entry.lastResultSummary}` : null,
	].filter(Boolean).join('\n');
}

async function handleSubscribeCommand(context) {
	if (isMaintenanceModeEnabled()) {
		await replyMarkdownV2(context, 'Bot en modo mantenimiento. Intenta nuevamente más tarde.');
		return;
	}
	const chatId = getChatId(context);
	if (!chatId) {
		await replyMarkdownV2(context, 'No pude identificar el chat para esta suscripción.');
		return;
	}
	const text = (context.message && context.message.text) || '';
	const args = text.replace(/^\/subscribe(?:@[A-Za-z0-9_]+)?(?:\s+|$)/i, '').trim();
	if (!args) {
		await replyMarkdownV2(
			context,
			'Uso: /subscribe <scanner|analysis> key=value ...\n' +
			'Ejemplos:\n' +
			'  /subscribe scanner scans=top_gainers,top_losers exchange=BINANCE timeframe=4h interval=4h\n' +
			'  /subscribe analysis symbols=BTCUSDT,ETHUSDT exchange=BINANCE timeframe=1D interval=24h',
		);
		return;
	}
	const tokens = args.split(/\s+/);
	const type = tokens.shift();
	if (!type || !['scanner', 'analysis'].includes(type.toLowerCase())) {
		await replyMarkdownV2(context, 'Tipo inválido. Usa scanner o analysis.');
		return;
	}
	const params = {};
	let interval;
	for (const tok of tokens) {
		const eq = tok.indexOf('=');
		if (eq === -1) continue;
		const key = tok.slice(0, eq).trim().toLowerCase();
		const value = tok.slice(eq + 1).trim();
		if (key === 'interval') {
			interval = value;
		} else if (key === 'scans' || key === 'symbols') {
			params[key] = value.split(',').map((s) => s.trim()).filter(Boolean);
		} else {
			params[key] = value;
		}
	}
	const span = sentryService.startInactiveSpan({
		name: 'telegram.command.subscribe',
		op: 'bot.command',
		forceTransaction: true,
		attributes: {
			'telegram.command': '/subscribe',
			'telegram.chat_id': String(chatId),
			'chat_subscription.type': type.toLowerCase(),
		},
	});
	try {
		const result = await chatSubscriptionService.createSubscription({
			chatId: String(chatId),
			type: type.toLowerCase(),
			params,
			intervalMs: interval,
		});
		const message = result.created
			? `Suscripción creada: ${result.subscription.subscriptionId.split('-')[0]} (${result.subscription.type} cada ${(result.subscription.intervalMs / 3600000).toFixed(2)}h).${result.clamped ? ' Intervalo elevado al mínimo permitido.' : ''}`
			: `Ya tenías esa suscripción activa: ${result.subscription.subscriptionId.split('-')[0]}.`;
		await replyMarkdownV2(context, message);
	} catch (error) {
		if (error instanceof ChatSubscriptionValidationError) {
			await replyMarkdownV2(context, `Error: ${error.message}`).catch(() => {});
		} else {
			sentryService.captureRuntimeError({
				channel: 'telegram',
				error,
				extra: { command: '/subscribe', chatId, type },
			});
			await replyMarkdownV2(context, 'No pude crear la suscripción. Intenta nuevamente.').catch(() => {});
		}
	} finally {
		sentryService.endSpan(span);
	}
}

async function handleListSubscriptionsCommand(context) {
	if (isMaintenanceModeEnabled()) {
		await replyMarkdownV2(context, 'Bot en modo mantenimiento. Intenta nuevamente más tarde.');
		return;
	}
	const chatId = getChatId(context);
	if (!chatId) {
		await replyMarkdownV2(context, 'No pude identificar el chat.');
		return;
	}
	try {
		const list = await chatSubscriptionService.listSubscriptions({ chatId: String(chatId), limit: MAX_LIST_ENTRIES });
		if (!list || list.length === 0) {
			await replyMarkdownV2(context, 'No tienes suscripciones activas. Usa /subscribe scanner ... o /subscribe analysis ... para empezar.');
			return;
		}
		const header = `Tienes ${list.length} suscripción(es) activa(s):`;
		const body = list.map(formatListEntry).join('\n\n');
		await replyMarkdownV2(context, `${header}\n\n${body}`);
	} catch (error) {
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: { command: '/subscriptions', chatId },
		});
		await replyMarkdownV2(context, 'No pude listar las suscripciones. Intenta nuevamente.').catch(() => {});
	}
}

async function handleUnsubscribeCommand(context) {
	if (isMaintenanceModeEnabled()) {
		await replyMarkdownV2(context, 'Bot en modo mantenimiento. Intenta nuevamente más tarde.');
		return;
	}
	const chatId = getChatId(context);
	if (!chatId) {
		await replyMarkdownV2(context, 'No pude identificar el chat.');
		return;
	}
	const text = (context.message && context.message.text) || '';
	const args = text.replace(/^\/unsubscribe(?:@[A-Za-z0-9_]+)?(?:\s+|$)/i, '').trim();
	if (!args) {
		await replyMarkdownV2(context, 'Uso: /unsubscribe <id> o /unsubscribe --all');
		return;
	}
	const all = args === '--all' || args === 'all';
	let subscriptionId = null;
	if (!all) {
		subscriptionId = args.split(/\s+/)[0];
	}
	try {
		const result = await chatSubscriptionService.deleteSubscription({
			chatId: String(chatId),
			subscriptionId,
			all,
		});
		if (result.deleted === 0) {
			await replyMarkdownV2(context, 'No se encontró ninguna suscripción para cancelar.');
		} else {
			await replyMarkdownV2(context, `Canceladas ${result.deleted} suscripción(es).`);
		}
	} catch (error) {
		sentryService.captureRuntimeError({
			channel: 'telegram',
			error,
			extra: { command: '/unsubscribe', chatId, subscriptionId, all },
		});
		await replyMarkdownV2(context, 'No pude cancelar la suscripción.').catch(() => {});
	}
}

module.exports = {
	handleSubscribeCommand,
	handleListSubscriptionsCommand,
	handleUnsubscribeCommand,
	formatListEntry,
	escapeMarkdownV2Text,
};
