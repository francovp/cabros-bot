'use strict';

const fs = require('fs');

const DEFAULT_TIMEOUT_MS = 30000;

function parseTimeoutMs(raw) {
	const parsed = Number.parseInt(String(raw ?? '').trim(), 10);
	if (Number.isFinite(parsed) && parsed > 0) {
		return parsed;
	}
	return DEFAULT_TIMEOUT_MS;
}

function appendStepSummary(summaryPath, lines) {
	if (!summaryPath) return;
	fs.appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

function buildRunUrl(env) {
	const serverUrl = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
	const repo = (env.GITHUB_REPOSITORY || '').trim();
	const runId = (env.GITHUB_RUN_ID || '').trim();
	if (!repo || !runId) {
		return '';
	}
	return `${serverUrl}/${repo}/actions/runs/${runId}`;
}

function validateConfig(env) {
	const missing = [];
	const webhookUrl = String(env.NOTIFY_WEBHOOK_URL || '').trim();
	const apiKey = String(env.NOTIFY_API_KEY || '').trim();
	const chatId = String(env.NOTIFY_WHATSAPP_CHAT_ID || '').trim();

	if (!webhookUrl) missing.push('NOTIFY_WEBHOOK_URL');
	if (!apiKey) missing.push('NOTIFY_API_KEY');
	if (!chatId) missing.push('NOTIFY_WHATSAPP_CHAT_ID');

	return { missing, webhookUrl, apiKey, chatId };
}

function sanitizeUrlHost(rawUrl) {
	try {
		const parsed = new URL(rawUrl);
		return `${parsed.protocol}//${parsed.host}`;
	} catch {
		return '<invalid-url>';
	}
}

async function notifyBackupFailure({ env = process.env, fetchImpl = fetch, logger = console } = {}) {
	const runUrl = buildRunUrl(env);
	const summaryPath = env.GITHUB_STEP_SUMMARY || '';
	const { missing, webhookUrl, apiKey, chatId } = validateConfig(env);

	if (missing.length > 0) {
		const msg = `Backup failure notification not sent: missing required configuration (${missing.join(', ')}).${runUrl ? ` Workflow run: ${runUrl}` : ''}`;
		logger.error(`::error::${msg}`);
		appendStepSummary(summaryPath, [
			'### Backup Failure Notification',
			'- **Status**: unconfigured (not sent)',
			`- **Missing configuration**: ${missing.map((k) => `\`${k}\``).join(', ')}`,
			...(runUrl ? [`- **Failed workflow run**: ${runUrl}`] : []),
		]);
		return { exitCode: 1, status: 'unconfigured', missing };
	}

	const host = sanitizeUrlHost(webhookUrl);
	const timeoutMs = parseTimeoutMs(env.NOTIFY_TIMEOUT_MS);
	const message = runUrl
		? `[ALERT] Firestore scheduled backup failed on GitHub Actions! Check workflow run: ${runUrl}`
		: '[ALERT] Firestore scheduled backup failed on GitHub Actions!';

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	async function cancelResponseBody(response) {
		if (!response || !response.body || typeof response.body.cancel !== 'function') {
			return;
		}
		try {
			await Promise.race([
				response.body.cancel(),
				new Promise((resolve) => {
					if (controller.signal.aborted) {
						resolve();
						return;
					}
					controller.signal.addEventListener('abort', resolve, { once: true });
				}),
			]);
		} catch {
			// Ignore cancellation errors so the original notification outcome is preserved.
		}
	}

	try {
		const response = await fetchImpl(webhookUrl, {
			method: 'POST',
			redirect: 'manual',
			headers: {
				'Content-Type': 'application/json',
				'x-api-key': apiKey,
			},
			body: JSON.stringify({
				message,
				channels: ['whatsapp'],
				whatsappChatId: chatId,
			}),
			signal: controller.signal,
		});

		const statusCode = response.status;
		await cancelResponseBody(response);

		if (statusCode >= 200 && statusCode < 300) {
			const okMsg = `Backup failure notification webhook accepted (HTTP ${statusCode}) by ${host}. Note: HTTP 2xx confirms webhook acceptance only and does not confirm end-recipient delivery.`;
			logger.log(okMsg);
			appendStepSummary(summaryPath, [
				'### Backup Failure Notification',
				`- **Status**: accepted (HTTP ${statusCode})`,
				`- **Endpoint**: \`${host}\``,
				'- **Note**: HTTP 2xx confirms webhook acceptance only and does not confirm end-recipient delivery.',
				...(runUrl ? [`- **Failed workflow run**: ${runUrl}`] : []),
			]);
			return { exitCode: 0, status: 'accepted', httpStatus: statusCode };
		}

		const failMsg = `Backup failure notification rejected by ${host} (HTTP ${statusCode}). Check webhook availability and configuration.${runUrl ? ` Workflow run: ${runUrl}` : ''}`;
		logger.error(`::error::${failMsg}`);
		appendStepSummary(summaryPath, [
			'### Backup Failure Notification',
			`- **Status**: failed (HTTP ${statusCode})`,
			`- **Endpoint**: \`${host}\``,
			'- **Action**: Inspect webhook availability and secrets without relying on this notification alone.',
			...(runUrl ? [`- **Failed workflow run**: ${runUrl}`] : []),
		]);
		return { exitCode: 1, status: 'failed', reason: 'http_error', httpStatus: statusCode };
	} catch (error) {
		const isTimeout = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
		const reason = isTimeout ? 'timeout' : 'network_error';
		const detail = isTimeout ? `timed out after ${timeoutMs}ms` : 'connection/transport error';
		const failMsg = `Backup failure notification failed (${detail}) calling ${host}.${runUrl ? ` Workflow run: ${runUrl}` : ''}`;
		logger.error(`::error::${failMsg}`);
		appendStepSummary(summaryPath, [
			'### Backup Failure Notification',
			`- **Status**: failed (${detail})`,
			`- **Endpoint**: \`${host}\``,
			'- **Action**: Inspect webhook availability and network reachability.',
			...(runUrl ? [`- **Failed workflow run**: ${runUrl}`] : []),
		]);
		return { exitCode: 1, status: 'failed', reason };
	} finally {
		clearTimeout(timer);
	}
}

if (require.main === module) {
	notifyBackupFailure()
		.then((result) => {
			process.exitCode = result.exitCode;
		})
		.catch(() => {
			console.error('::error::Backup failure notification encountered an unexpected error.');
			process.exitCode = 1;
		});
}

module.exports = {
	notifyBackupFailure,
};
