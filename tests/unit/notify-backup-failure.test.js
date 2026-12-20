const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { notifyBackupFailure } = require('../../ops/notify-backup-failure');

describe('ops/notify-backup-failure', () => {
	let summaryFile;
	let server;
	let serverUrl;

	beforeEach(() => {
		summaryFile = path.join(os.tmpdir(), `backup-notify-summary-${Date.now()}-${Math.random().toString(16).slice(2)}.md`);
	});

	afterEach(async () => {
		if (server) {
			await new Promise((resolve) => server.close(resolve));
			server = null;
			serverUrl = null;
		}
		if (fs.existsSync(summaryFile)) {
			fs.unlinkSync(summaryFile);
		}
	});

	function startStubServer(handler) {
		return new Promise((resolve) => {
			server = http.createServer(handler);
			server.listen(0, '127.0.0.1', () => {
				const { port } = server.address();
				serverUrl = `http://127.0.0.1:${port}/api/webhook/message`;
				resolve(serverUrl);
			});
		});
	}

	function baseEnv(overrides = {}) {
		return {
			NOTIFY_WEBHOOK_URL: serverUrl || '',
			NOTIFY_API_KEY: 'super-secret-api-key',
			NOTIFY_WHATSAPP_CHAT_ID: '120363499999999999@g.us',
			GITHUB_SERVER_URL: 'https://github.com',
			GITHUB_REPOSITORY: 'francovp/cabros-bot',
			GITHUB_RUN_ID: '123456789',
			GITHUB_STEP_SUMMARY: summaryFile,
			...overrides,
		};
	}

	it('returns exitCode 0 and reports webhook acceptance (not delivery) on HTTP 2xx', async () => {
		let receivedHeaders = null;
		let receivedBody = null;
		await startStubServer((req, res) => {
			receivedHeaders = req.headers;
			let body = '';
			req.on('data', (chunk) => { body += chunk; });
			req.on('end', () => {
				receivedBody = JSON.parse(body);
				res.writeHead(202, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ ok: true, secret: 'should-not-log' }));
			});
		});

		const logs = [];
		const result = await notifyBackupFailure({
			env: baseEnv(),
			logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
		});

		expect(result.exitCode).toBe(0);
		expect(result.status).toBe('accepted');
		expect(receivedHeaders['x-api-key']).toBe('super-secret-api-key');
		expect(receivedBody.channels).toEqual(['whatsapp']);
		expect(receivedBody.whatsappChatId).toBe('120363499999999999@g.us');
		expect(receivedBody.message).toContain('https://github.com/francovp/cabros-bot/actions/runs/123456789');

		const combinedOutput = logs.join('\n') + '\n' + fs.readFileSync(summaryFile, 'utf8');
		expect(combinedOutput).toMatch(/accepted/i);
		expect(combinedOutput).toMatch(/does not confirm end-recipient delivery/i);
		expect(combinedOutput).not.toContain('super-secret-api-key');
		expect(combinedOutput).not.toContain('120363499999999999@g.us');
		expect(combinedOutput).not.toContain('should-not-log');
	});

	it('fails with actionable error on HTTP 503 without leaking secrets, chat ID, or raw response body', async () => {
		await startStubServer((_req, res) => {
			res.writeHead(503, { 'Content-Type': 'text/plain' });
			res.end('SENSITIVE_UPSTREAM_BODY_TOKEN');
		});

		const logs = [];
		const result = await notifyBackupFailure({
			env: baseEnv(),
			logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('failed');
		expect(result.httpStatus).toBe(503);

		const combinedOutput = logs.join('\n') + '\n' + fs.readFileSync(summaryFile, 'utf8');
		expect(combinedOutput).toContain('503');
		expect(combinedOutput).toContain('https://github.com/francovp/cabros-bot/actions/runs/123456789');
		expect(combinedOutput).not.toContain('super-secret-api-key');
		expect(combinedOutput).not.toContain('120363499999999999@g.us');
		expect(combinedOutput).not.toContain('SENSITIVE_UPSTREAM_BODY_TOKEN');
	});

	it('fails cleanly when the webhook request times out', async () => {
		await startStubServer(() => {
			// Intentionally never respond to trigger AbortController timeout
		});

		const logs = [];
		const result = await notifyBackupFailure({
			env: baseEnv({ NOTIFY_TIMEOUT_MS: '80' }),
			logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('failed');
		expect(result.reason).toBe('timeout');

		const combinedOutput = logs.join('\n') + '\n' + fs.readFileSync(summaryFile, 'utf8');
		expect(combinedOutput).toMatch(/timed out/i);
		expect(combinedOutput).not.toContain('super-secret-api-key');
		expect(combinedOutput).not.toContain('120363499999999999@g.us');
	});

	it('fails with missing-config outcome when required env vars are absent', async () => {
		const logs = [];
		const result = await notifyBackupFailure({
			env: baseEnv({
				NOTIFY_WEBHOOK_URL: '',
				NOTIFY_API_KEY: '',
				NOTIFY_WHATSAPP_CHAT_ID: '',
			}),
			logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('unconfigured');

		const combinedOutput = logs.join('\n') + '\n' + fs.readFileSync(summaryFile, 'utf8');
		expect(combinedOutput).toContain('NOTIFY_WEBHOOK_URL');
		expect(combinedOutput).toContain('NOTIFY_API_KEY');
		expect(combinedOutput).toContain('NOTIFY_WHATSAPP_CHAT_ID');
		expect(combinedOutput).not.toContain('cabros-crypto-bot-telegram.onrender.com');
	});

	it('cancels an unfinished response body so the CLI cannot hang past the timeout', async () => {
		await startStubServer((_req, res) => {
			res.writeHead(200, { 'Content-Type': 'text/plain' });
			res.write('partial');
			// Intentionally do not call res.end()
		});

		const start = Date.now();
		const result = await notifyBackupFailure({
			env: baseEnv({ NOTIFY_TIMEOUT_MS: '150' }),
			logger: { log: () => {}, error: () => {} },
		});
		const elapsedMs = Date.now() - start;

		expect(result.exitCode).toBe(0);
		expect(result.status).toBe('accepted');
		expect(elapsedMs).toBeLessThan(1500);
	});

	it('does not follow HTTP redirects on the authenticated webhook request', async () => {
		let redirectTargetHit = false;
		const targetServer = http.createServer((_req, res) => {
			redirectTargetHit = true;
			res.writeHead(200);
			res.end('ok');
		});
		await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
		const targetUrl = `http://127.0.0.1:${targetServer.address().port}/redirected`;

		try {
			await startStubServer((_req, res) => {
				res.writeHead(302, { Location: targetUrl });
				res.end();
			});

			const result = await notifyBackupFailure({
				env: baseEnv(),
				logger: { log: () => {}, error: () => {} },
			});

			expect(result.exitCode).toBe(1);
			expect(result.status).toBe('failed');
			expect(result.httpStatus).toBe(302);
			expect(redirectTargetHit).toBe(false);
		} finally {
			await new Promise((resolve) => targetServer.close(resolve));
		}
	});

	it('workflow file removes implicit legacy-host fallback, hardcoded chat ID, and || true', () => {
		const workflowPath = path.join(__dirname, '../../.github/workflows/firestore-backup.yml');
		const content = fs.readFileSync(workflowPath, 'utf8');
		const notifySection = content.slice(content.indexOf('- name: Notify on failure'));

		expect(notifySection).toContain('ops/notify-backup-failure.js');
		expect(notifySection).not.toContain('cabros-crypto-bot-telegram.onrender.com');
		expect(notifySection).not.toContain('120363422033474991@g.us');
		expect(notifySection).not.toContain('|| true');
	});
});
