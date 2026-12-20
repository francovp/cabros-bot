const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
	resolveBackupDestination,
	runFirestoreBackup,
	findEncryptedArtifact,
	encryptFallbackArchive,
} = require('../../ops/run-firestore-backup');

const repoRoot = path.join(__dirname, '../..');

function makeLogger() {
	const lines = [];
	return {
		lines,
		log: (msg) => lines.push(String(msg)),
		error: (msg) => lines.push(String(msg)),
		warn: (msg) => lines.push(String(msg)),
	};
}

function managedEnv(overrides = {}) {
	return {
		FIREBASE_PROJECT_ID: 'cabros-bot',
		GCS_BACKUP_BUCKET: 'gs://cabros-bot-backups',
		GOOGLE_APPLICATION_CREDENTIALS: '/tmp/firebase-service-account.json',
		...overrides,
	};
}

function fallbackEnv(overrides = {}) {
	return {
		FIREBASE_PROJECT_ID: 'cabros-bot',
		GCS_BACKUP_BUCKET: '',
		GOOGLE_APPLICATION_CREDENTIALS: '/tmp/firebase-service-account.json',
		BACKUP_PASSPHRASE: 'test-passphrase',
		...overrides,
	};
}

describe('ops/run-firestore-backup destination resolution', () => {
	it('selects the managed destination when a bucket is configured and prerequisites are present', () => {
		const result = resolveBackupDestination(managedEnv(), { hasGcloud: true });

		expect(result.mode).toBe('managed');
		expect(result.valid).toBe(true);
		expect(result.missing).toEqual([]);
	});

	it('selects the encrypted fallback destination when no bucket is configured but a passphrase is present', () => {
		const result = resolveBackupDestination(fallbackEnv(), { hasGcloud: true });

		expect(result.mode).toBe('fallback');
		expect(result.valid).toBe(true);
		expect(result.missing).toEqual([]);
	});

	it('accepts FIRESTORE_BACKUP_PASSPHRASE as the fallback secret', () => {
		const result = resolveBackupDestination(fallbackEnv({
			BACKUP_PASSPHRASE: '',
			FIRESTORE_BACKUP_PASSPHRASE: 'test-passphrase',
		}), { hasGcloud: true });

		expect(result.mode).toBe('fallback');
		expect(result.valid).toBe(true);
	});

	it('reports the missing fallback secret without exposing any secret value', () => {
		const result = resolveBackupDestination(fallbackEnv({ BACKUP_PASSPHRASE: '' }), { hasGcloud: true });

		expect(result.mode).toBe('fallback');
		expect(result.valid).toBe(false);
		expect(result.missing).toEqual(['FIRESTORE_BACKUP_PASSPHRASE']);
		expect(result.reason).toContain('GCS_BACKUP_BUCKET is unset and FIRESTORE_BACKUP_PASSPHRASE secret is missing');
		expect(JSON.stringify(result)).not.toContain('test-passphrase');
	});

	it('treats a configured bucket with no gcloud as unusable managed export, not as fallback', () => {
		// Even with a usable fallback passphrase, an explicitly configured
		// managed export must fail closed instead of silently switching.
		const result = resolveBackupDestination(managedEnv({ BACKUP_PASSPHRASE: 'test-passphrase' }), { hasGcloud: false });

		expect(result.mode).toBe('managed');
		expect(result.valid).toBe(false);
		expect(result.missing.join(' ')).toContain('gcloud');
		expect(result.reason).toContain('Refusing to silently fall back to local JSONL');
	});

	it('treats a configured bucket without credentials as unusable managed export', () => {
		const result = resolveBackupDestination(
			managedEnv({ GOOGLE_APPLICATION_CREDENTIALS: '', FIREBASE_SERVICE_ACCOUNT_JSON: '' }),
			{ hasGcloud: true },
		);

		expect(result.mode).toBe('managed');
		expect(result.valid).toBe(false);
		expect(result.missing).toContain('GOOGLE_APPLICATION_CREDENTIALS');
	});
});

describe('ops/run-firestore-backup execution with stub exporters', () => {
	let tempDir;
	let outputDir;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firestore-backup-run-'));
		outputDir = path.join(tempDir, 'firestore-backup');
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	function stubFallbackExport() {
		return jest.fn(async ({ outputDir: dir }) => {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, 'alerts.jsonl'), '{"__id":"1","data":{}}\n');
			fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
		});
	}

	function stubEncrypt() {
		return jest.fn(async ({ outputDir: dir, runId }) => {
			const encPath = path.join(dir, `firestore-backup-${runId}.tar.gz.enc`);
			fs.writeFileSync(encPath, 'encrypted-bytes');
			return encPath;
		});
	}

	it('invokes zero exporters when no destination is usable (missing configuration)', async () => {
		const runManagedExport = jest.fn(async () => {});
		const runFallbackExport = stubFallbackExport();
		const encrypt = stubEncrypt();
		const logger = makeLogger();

		const result = await runFirestoreBackup({
			env: fallbackEnv({ BACKUP_PASSPHRASE: '' }),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger,
			runManagedExport,
			runFallbackExport,
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('misconfigured');
		expect(runManagedExport).not.toHaveBeenCalled();
		expect(runFallbackExport).not.toHaveBeenCalled();
		expect(encrypt).not.toHaveBeenCalled();
		expect(logger.lines.join('\n')).toContain('FIRESTORE_BACKUP_PASSPHRASE secret is missing');
	});

	it('does not silently switch to JSONL when managed export is configured but gcloud is unavailable', async () => {
		const runManagedExport = jest.fn(async () => {});
		const runFallbackExport = stubFallbackExport();
		const encrypt = stubEncrypt();

		const result = await runFirestoreBackup({
			env: managedEnv({ BACKUP_PASSPHRASE: 'test-passphrase' }),
			hasGcloud: false,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport,
			runFallbackExport,
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(1);
		expect(result.mode).toBe('managed');
		expect(result.status).toBe('misconfigured');
		expect(runManagedExport).not.toHaveBeenCalled();
		expect(runFallbackExport).not.toHaveBeenCalled();
		expect(encrypt).not.toHaveBeenCalled();
	});

	it('runs only the managed exporter for a valid managed selection and never requires an artifact', async () => {
		const runManagedExport = jest.fn(async () => {});
		const runFallbackExport = stubFallbackExport();
		const encrypt = stubEncrypt();

		const result = await runFirestoreBackup({
			env: managedEnv(),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			collections: 'alerts',
			logger: makeLogger(),
			runManagedExport,
			runFallbackExport,
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(0);
		expect(result.status).toBe('succeeded');
		expect(result.mode).toBe('managed');
		expect(runManagedExport).toHaveBeenCalledTimes(1);
		expect(runManagedExport.mock.calls[0][0]).toMatchObject({ collections: 'alerts' });
		expect(runFallbackExport).not.toHaveBeenCalled();
		expect(encrypt).not.toHaveBeenCalled();
	});

	it('runs the fallback exporter and encryption for a valid fallback selection', async () => {
		const runManagedExport = jest.fn(async () => {});
		const runFallbackExport = stubFallbackExport();
		const encrypt = stubEncrypt();
		const logger = makeLogger();

		const result = await runFirestoreBackup({
			env: fallbackEnv(),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger,
			runManagedExport,
			runFallbackExport,
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(0);
		expect(result.status).toBe('succeeded');
		expect(result.mode).toBe('fallback');
		expect(result.encryptedArtifact).toBe(path.join(outputDir, 'firestore-backup-4242.tar.gz.enc'));
		expect(runManagedExport).not.toHaveBeenCalled();
		expect(runFallbackExport).toHaveBeenCalledTimes(1);
		expect(encrypt).toHaveBeenCalledTimes(1);
		expect(logger.lines.join('\n')).not.toContain('test-passphrase');
	});

	it('accepts the FIRESTORE_BACKUP_PASSPHRASE alias for a valid fallback selection', async () => {
		const result = await runFirestoreBackup({
			env: fallbackEnv({ BACKUP_PASSPHRASE: '', FIRESTORE_BACKUP_PASSPHRASE: 'test-passphrase' }),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport: jest.fn(async () => {}),
			runFallbackExport: stubFallbackExport(),
			encryptFallback: stubEncrypt(),
		});

		expect(result.exitCode).toBe(0);
		expect(result.mode).toBe('fallback');
	});

	it('fails instead of reporting success when encryption produces no encrypted artifact', async () => {
		const encrypt = jest.fn(async () => undefined);

		const result = await runFirestoreBackup({
			env: fallbackEnv(),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport: jest.fn(async () => {}),
			runFallbackExport: stubFallbackExport(),
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('missing_encrypted_output');
		expect(result.mode).toBe('fallback');
		expect(result.encryptedArtifact).toBeNull();
	});

	it('fails when encryption throws after a successful fallback export, without reporting success', async () => {
		const githubOutput = path.join(tempDir, 'github-output-enc-fail.txt');
		const encrypt = jest.fn(async () => { throw new Error('openssl exploded'); });

		const result = await runFirestoreBackup({
			env: { ...fallbackEnv(), GITHUB_OUTPUT: githubOutput },
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport: jest.fn(async () => {}),
			runFallbackExport: stubFallbackExport(),
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('encryption_failed');
		expect(result.encryptedArtifact).toBeNull();
		const outputs = fs.readFileSync(githubOutput, 'utf8');
		expect(outputs).toContain('mode=fallback');
		expect(outputs).toContain('status=encryption_failed');
	});

	it('fails when the fallback exporter produces no files, before encryption', async () => {
		const encrypt = stubEncrypt();
		const runFallbackExport = jest.fn(async () => {});

		const result = await runFirestoreBackup({
			env: fallbackEnv(),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport: jest.fn(async () => {}),
			runFallbackExport,
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('missing_export_output');
		expect(encrypt).not.toHaveBeenCalled();
	});

	it('fails closed when the selected managed exporter throws, without trying the fallback', async () => {
		const runManagedExport = jest.fn(async () => { throw new Error('managed export exploded'); });
		const runFallbackExport = stubFallbackExport();

		const result = await runFirestoreBackup({
			env: managedEnv(),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport,
			runFallbackExport,
			encryptFallback: stubEncrypt(),
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('export_failed');
		expect(runFallbackExport).not.toHaveBeenCalled();
	});

	it('fails closed when the fallback exporter throws, without encrypting', async () => {
		const runFallbackExport = jest.fn(async () => { throw new Error('firestore read exploded'); });
		const encrypt = stubEncrypt();

		const result = await runFirestoreBackup({
			env: fallbackEnv(),
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport: jest.fn(async () => {}),
			runFallbackExport,
			encryptFallback: encrypt,
		});

		expect(result.exitCode).toBe(1);
		expect(result.status).toBe('export_failed');
		expect(encrypt).not.toHaveBeenCalled();
	});

	it('writes the selected mode to GITHUB_OUTPUT so the workflow can gate artifact upload', async () => {
		const githubOutput = path.join(tempDir, 'github-output.txt');

		const result = await runFirestoreBackup({
			env: { ...fallbackEnv(), GITHUB_OUTPUT: githubOutput },
			hasGcloud: true,
			outputDir,
			runId: '4242',
			logger: makeLogger(),
			runManagedExport: jest.fn(async () => {}),
			runFallbackExport: stubFallbackExport(),
			encryptFallback: stubEncrypt(),
		});

		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(githubOutput, 'utf8')).toContain('mode=fallback');
	});

	it('CLI fails closed with exit 1 and a clear reason when no destination is configured', () => {
		const env = {
			...process.env,
			FIREBASE_PROJECT_ID: 'cabros-bot',
			GCS_BACKUP_BUCKET: '',
			BACKUP_PASSPHRASE: '',
			FIRESTORE_BACKUP_PASSPHRASE: '',
			BACKUP_ENCRYPTION_KEY: '',
			RUNNER_TEMP: tempDir,
			GOOGLE_APPLICATION_CREDENTIALS: '/tmp/firebase-service-account.json',
		};
		delete env.GITHUB_OUTPUT;

		let stdout = '';
		let stderr = '';
		let status = 0;
		try {
			stdout = execFileSync(
				process.execPath,
				[path.join(repoRoot, 'ops/run-firestore-backup.js')],
				{ encoding: 'utf8', env, timeout: 15000 },
			);
		} catch (error) {
			status = error.status;
			stdout = error.stdout ? error.stdout.toString() : '';
			stderr = error.stderr ? error.stderr.toString() : '';
		}

		expect(status).toBe(1);
		expect(`${stdout}\n${stderr}`).toContain('FIRESTORE_BACKUP_PASSPHRASE secret is missing');
	});
});

describe('findEncryptedArtifact', () => {
	it('returns null for a missing or empty directory', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firestore-backup-enc-'));
		try {
			expect(findEncryptedArtifact(path.join(dir, 'does-not-exist'))).toBeNull();
			expect(findEncryptedArtifact(dir)).toBeNull();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('returns a non-empty encrypted artifact and ignores zero-byte files', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firestore-backup-enc-'));
		try {
			fs.writeFileSync(path.join(dir, 'empty.tar.gz.enc'), '');
			expect(findEncryptedArtifact(dir)).toBeNull();

			const encPath = path.join(dir, 'firestore-backup-1.tar.gz.enc');
			fs.writeFileSync(encPath, 'encrypted-bytes');
			expect(findEncryptedArtifact(dir)).toBe(encPath);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('encryptFallbackArchive (real tar/openssl)', () => {
	it('encrypts plaintext files, removes them, and leaves a decryptable artifact', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firestore-backup-encrypt-'));
		const outputDir = path.join(dir, 'firestore-backup');
		fs.mkdirSync(outputDir, { recursive: true });
		fs.writeFileSync(path.join(outputDir, 'alerts.jsonl'), '{"secret":"plaintext"}\n');

		try {
			const encPath = encryptFallbackArchive({
				outputDir,
				passphrase: 'test-passphrase',
				runId: '99',
				env: process.env,
			});

			expect(fs.existsSync(encPath)).toBe(true);
			expect(fs.statSync(encPath).size).toBeGreaterThan(0);
			expect(fs.existsSync(path.join(outputDir, 'alerts.jsonl'))).toBe(false);
			expect(fs.readFileSync(encPath, 'utf8')).not.toContain('plaintext');

			const decryptedTar = path.join(dir, 'decrypted.tar.gz');
			execFileSync('openssl', [
				'enc', '-d', '-aes-256-cbc', '-pbkdf2',
				'-in', encPath,
				'-out', decryptedTar,
				'-pass', 'env:BACKUP_TEST_PASSPHRASE',
			], { env: { ...process.env, BACKUP_TEST_PASSPHRASE: 'test-passphrase' } });
			expect(fs.statSync(decryptedTar).size).toBeGreaterThan(0);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('firestore-backup workflow wiring', () => {
	const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/firestore-backup.yml'), 'utf8');
	const runner = fs.readFileSync(path.join(repoRoot, 'ops/run-firestore-backup.js'), 'utf8');

	it('delegates destination validation and export to the testable runner script', () => {
		expect(workflow).toContain('node ops/run-firestore-backup.js');
		expect(workflow).not.toContain('command -v gcloud');
		expect(workflow).not.toContain('ops/export-firestore-collections.js');
		expect(runner).toContain('resolveBackupDestination');
	});

	it('gates artifact upload on fallback mode and fails when no artifact was produced', () => {
		expect(workflow).toContain('steps.backup.outputs.mode == \'fallback\'');
		expect(workflow).toContain('if-no-files-found: error');
		expect(workflow).not.toContain('if-no-files-found: ignore');
	});

	it('keeps the passphrase out of the workflow shell and passes it only as a step env secret', () => {
		expect(workflow).toContain('BACKUP_PASSPHRASE:');
		expect(workflow).not.toContain('-pass env:BACKUP_PASSPHRASE');
		expect(runner).toContain('set -euo pipefail;');
		expect(runner).toContain('openssl enc -aes-256-cbc -pbkdf2 -salt');
	});
});
