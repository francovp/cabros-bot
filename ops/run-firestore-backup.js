'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const DEFAULT_COLLECTIONS = 'alerts,alertReplays,tradingSignalOutcomes,scannerPresets';

function trimmed(value) {
	return String(value ?? '').trim();
}

function fallbackPassphrase(env) {
	return env.BACKUP_PASSPHRASE || env.FIRESTORE_BACKUP_PASSPHRASE || env.BACKUP_ENCRYPTION_KEY || '';
}

function isGcloudAvailable() {
	try {
		const result = spawnSync('gcloud', ['--version'], { stdio: 'ignore' });
		return result.status === 0;
	} catch {
		return false;
	}
}

/**
 * Resolve and validate the backup destination before any exporter runs.
 *
 * A non-empty GCS_BACKUP_BUCKET is an explicit managed-export configuration:
 * if its prerequisites are missing the run fails closed and must never
 * silently switch to the local JSONL fallback. With no bucket configured the
 * encrypted JSONL fallback is selected, which requires an encryption secret
 * before any Firestore documents are read.
 *
 * The returned object never carries the passphrase value, only whether one
 * is present, so callers can safely log the resolution result.
 */
function resolveBackupDestination(env = process.env, { hasGcloud } = {}) {
	const bucket = trimmed(env.GCS_BACKUP_BUCKET);
	const projectId = trimmed(env.FIREBASE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT);

	if (bucket) {
		const missing = [];
		if (hasGcloud === undefined ? !isGcloudAvailable() : !hasGcloud) {
			missing.push('gcloud CLI (not found on PATH)');
		}
		if (!trimmed(env.GOOGLE_APPLICATION_CREDENTIALS) && !trimmed(env.FIREBASE_SERVICE_ACCOUNT_JSON)) {
			missing.push('GOOGLE_APPLICATION_CREDENTIALS');
		}
		if (!projectId) {
			missing.push('FIREBASE_PROJECT_ID');
		}

		const valid = missing.length === 0;
		return {
			mode: 'managed',
			managedExplicit: true,
			valid,
			missing,
			bucket,
			projectId,
			hasPassphrase: Boolean(trimmed(fallbackPassphrase(env))),
			reason: valid
				? ''
				: `Managed GCS export is explicitly configured (GCS_BACKUP_BUCKET is set) but unusable: missing ${missing.join(', ')}. Refusing to silently fall back to local JSONL export.`,
		};
	}

	const hasPassphrase = Boolean(trimmed(fallbackPassphrase(env)));
	const missing = hasPassphrase ? [] : ['FIRESTORE_BACKUP_PASSPHRASE'];
	const valid = missing.length === 0;
	return {
		mode: 'fallback',
		managedExplicit: false,
		valid,
		missing,
		bucket: '',
		projectId,
		hasPassphrase,
		reason: valid
			? ''
			: 'GCS_BACKUP_BUCKET is unset and FIRESTORE_BACKUP_PASSPHRASE secret is missing. '
				+ 'Fallback backups must be encrypted before artifact upload to prevent exposing sensitive alert data and credentials. '
				+ 'Configure GCS_BACKUP_BUCKET for a managed export or set the FIRESTORE_BACKUP_PASSPHRASE (or BACKUP_ENCRYPTION_KEY) secret for the encrypted JSONL fallback. '
				+ 'No Firestore documents were read.',
	};
}

function findEncryptedArtifact(outputDir) {
	if (!outputDir || !fs.existsSync(outputDir)) {
		return null;
	}
	let entries;
	try {
		entries = fs.readdirSync(outputDir);
	} catch {
		return null;
	}
	for (const entry of entries.sort()) {
		if (!entry.endsWith('.enc')) {
			continue;
		}
		const candidate = path.join(outputDir, entry);
		try {
			if (fs.statSync(candidate).isFile() && fs.statSync(candidate).size > 0) {
				return candidate;
			}
		} catch {
			// A vanished candidate is not a usable artifact; keep scanning.
		}
	}
	return null;
}

function hasExportFiles(outputDir) {
	if (!outputDir || !fs.existsSync(outputDir)) {
		return false;
	}
	try {
		return fs.readdirSync(outputDir).length > 0;
	} catch {
		return false;
	}
}

function appendStepSummary(env, lines) {
	if (!env.GITHUB_STEP_SUMMARY) return;
	try {
		fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, 'utf8');
	} catch {
		// Step summary is operator decoration only; never fail a backup for it.
	}
}

function writeGithubOutputs(env, { mode, status }) {
	if (!env.GITHUB_OUTPUT) return;
	try {
		const lines = [];
		if (mode) lines.push(`mode=${mode}`);
		if (status) lines.push(`status=${status}`);
		if (lines.length > 0) {
			fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`, 'utf8');
		}
	} catch {
		// Outputs gate the workflow upload step; a write failure must not
		// turn an otherwise successful managed export into a failure.
	}
}

function runManagedExportCommand({ collections, projectId, credentialsPath, env }) {
	let keyFile = credentialsPath;
	let tempKeyFile = null;
	if (!keyFile && env.FIREBASE_SERVICE_ACCOUNT_JSON) {
		// gcloud authenticates from a key file, so materialize the inline
		// JSON credential into a private temp file for the auth step only.
		tempKeyFile = path.join(os.tmpdir(), `cabros-firestore-backup-${process.pid}.json`);
		fs.writeFileSync(tempKeyFile, env.FIREBASE_SERVICE_ACCOUNT_JSON, { mode: 0o600 });
		keyFile = tempKeyFile;
	}

	try {
		if (keyFile) {
			execFileSync('gcloud', [
				'auth',
				'activate-service-account',
				`--key-file=${keyFile}`,
				`--project=${projectId}`,
			], { stdio: 'inherit', env });
		}
		execFileSync('bash', [path.join(__dirname, 'export-firestore-managed.sh')], {
			stdio: 'inherit',
			env: { ...env, COLLECTION_IDS: collections },
		});
	} finally {
		if (tempKeyFile) {
			fs.rmSync(tempKeyFile, { force: true });
		}
	}
}

function runFallbackExportCommand({ collections, outputDir, env }) {
	const args = [path.join(__dirname, 'export-firestore-collections.js')];
	if (collections) {
		args.push(`--collections=${collections}`);
	}
	if (outputDir) {
		args.push(`--output-dir=${outputDir}`);
	}
	execFileSync(process.execPath, args, { stdio: 'inherit', env });
}

function encryptFallbackArchive({ outputDir, passphrase, runId, env = process.env }) {
	const encryptedName = `firestore-backup-${runId}.tar.gz.enc`;
	const stagingDir = path.join(
		path.dirname(outputDir),
		`firestore-backup-encrypted-${runId}`,
	);
	const stagedPath = path.join(stagingDir, encryptedName);
	const finalPath = path.join(outputDir, encryptedName);

	fs.mkdirSync(stagingDir, { recursive: true });
	try {
		execFileSync('bash', ['-c', [
			'set -euo pipefail;',
			'tar -czf - -C "$BACKUP_OUTPUT_DIR" .',
			'| openssl enc -aes-256-cbc -pbkdf2 -salt -out "$BACKUP_ENC_PATH" -pass env:BACKUP_PASSPHRASE',
		].join(' ')], {
			stdio: 'inherit',
			env: {
				...env,
				BACKUP_OUTPUT_DIR: outputDir,
				BACKUP_ENC_PATH: stagedPath,
				BACKUP_PASSPHRASE: passphrase,
			},
		});
	} catch (error) {
		fs.rmSync(stagingDir, { recursive: true, force: true });
		throw error;
	}

	if (!fs.existsSync(stagedPath) || fs.statSync(stagedPath).size === 0) {
		fs.rmSync(stagingDir, { recursive: true, force: true });
		throw new Error('Encryption produced no output artifact');
	}

	// Plaintext must never reach the artifact upload step.
	fs.rmSync(outputDir, { recursive: true, force: true });
	fs.mkdirSync(outputDir, { recursive: true });
	fs.renameSync(stagedPath, path.join(outputDir, encryptedName));
	fs.rmSync(stagingDir, { recursive: true, force: true });

	return finalPath;
}

function defaultOutputDir(env) {
	if (env.BACKUP_OUTPUT_DIR) return env.BACKUP_OUTPUT_DIR;
	if (env.RUNNER_TEMP) return path.join(env.RUNNER_TEMP, 'firestore-backup');
	return path.join(os.tmpdir(), 'firestore-backup');
}

async function runFirestoreBackup({
	env = process.env,
	logger = console,
	hasGcloud,
	collections,
	outputDir,
	runId,
	runManagedExport = runManagedExportCommand,
	runFallbackExport = runFallbackExportCommand,
	encryptFallback = encryptFallbackArchive,
} = {}) {
	const resolvedCollections = collections || env.COLLECTIONS_INPUT || DEFAULT_COLLECTIONS;
	const resolvedOutputDir = outputDir || defaultOutputDir(env);
	const resolvedRunId = runId || env.GITHUB_RUN_ID || 'local';

	const destination = resolveBackupDestination(env, { hasGcloud });

	if (!destination.valid) {
		logger.error(`::error::${destination.reason}`);
		appendStepSummary(env, [
			'### Firestore Backup',
			`- **Status**: misconfigured (${destination.mode})`,
			`- **Reason**: ${destination.reason}`,
			'- **Exporter invoked**: no (destination validated before any Firestore reads)',
		]);
		writeGithubOutputs(env, { mode: destination.mode, status: 'misconfigured' });
		return {
			exitCode: 1,
			status: 'misconfigured',
			mode: destination.mode,
			missing: destination.missing,
			reason: destination.reason,
			encryptedArtifact: null,
		};
	}

	let phase = 'export';
	try {
		if (destination.mode === 'managed') {
			logger.log(`Running managed GCS export to ${destination.bucket} ...`);
			await runManagedExport({
				collections: resolvedCollections,
				projectId: destination.projectId,
				bucket: destination.bucket,
				credentialsPath: trimmed(env.GOOGLE_APPLICATION_CREDENTIALS) || undefined,
				env,
			});
			appendStepSummary(env, [
				'### Firestore Backup',
				'- **Status**: succeeded (managed)',
				`- **Bucket**: \`${destination.bucket}\``,
			]);
			writeGithubOutputs(env, { mode: 'managed', status: 'succeeded' });
			return {
				exitCode: 0,
				status: 'succeeded',
				mode: 'managed',
				missing: [],
				reason: '',
				encryptedArtifact: null,
			};
		}

		logger.log('Running node JSONL backup (encrypted fallback) ...');
		await runFallbackExport({
			collections: resolvedCollections,
			outputDir: resolvedOutputDir,
			env,
		});

		if (!hasExportFiles(resolvedOutputDir)) {
			const reason = 'Fallback export produced no files; refusing to report success without an encrypted artifact.';
			logger.error(`::error::${reason}`);
			appendStepSummary(env, [
				'### Firestore Backup',
				'- **Status**: failed (no export output)',
				`- **Reason**: ${reason}`,
			]);
			writeGithubOutputs(env, { mode: 'fallback', status: 'missing_export_output' });
			return {
				exitCode: 1,
				status: 'missing_export_output',
				mode: 'fallback',
				missing: [],
				reason,
				encryptedArtifact: null,
			};
		}

		phase = 'encryption';
		await encryptFallback({
			outputDir: resolvedOutputDir,
			passphrase: fallbackPassphrase(env),
			runId: resolvedRunId,
			env,
		});

		const encryptedArtifact = findEncryptedArtifact(resolvedOutputDir);
		if (!encryptedArtifact) {
			const reason = 'Fallback encryption produced no encrypted artifact; refusing to report success.';
			logger.error(`::error::${reason}`);
			appendStepSummary(env, [
				'### Firestore Backup',
				'- **Status**: failed (missing encrypted artifact)',
				`- **Reason**: ${reason}`,
			]);
			writeGithubOutputs(env, { mode: 'fallback', status: 'missing_encrypted_output' });
			return {
				exitCode: 1,
				status: 'missing_encrypted_output',
				mode: 'fallback',
				missing: [],
				reason,
				encryptedArtifact: null,
			};
		}

		logger.log('Encrypted fallback backup artifact present.');
		appendStepSummary(env, [
			'### Firestore Backup',
			'- **Status**: succeeded (encrypted JSONL fallback)',
			`- **Encrypted artifact**: \`${path.basename(encryptedArtifact)}\``,
		]);
		writeGithubOutputs(env, { mode: 'fallback', status: 'succeeded' });
		return {
			exitCode: 0,
			status: 'succeeded',
			mode: 'fallback',
			missing: [],
			reason: '',
			encryptedArtifact,
		};
	} catch (error) {
		const failureStatus = phase === 'encryption' ? 'encryption_failed' : 'export_failed';
		const reason = `Firestore backup ${phase} failed (${destination.mode}): ${error && error.message ? error.message : 'unknown error'}`;
		logger.error(`::error::${reason}`);
		appendStepSummary(env, [
			'### Firestore Backup',
			`- **Status**: failed (${destination.mode})`,
			`- **Reason**: ${reason}`,
		]);
		writeGithubOutputs(env, { mode: destination.mode, status: failureStatus });
		return {
			exitCode: 1,
			status: failureStatus,
			mode: destination.mode,
			missing: [],
			reason,
			encryptedArtifact: null,
		};
	}
}

if (require.main === module) {
	runFirestoreBackup()
		.then((result) => {
			process.exitCode = result.exitCode;
		})
		.catch(() => {
			console.error('::error::Firestore backup encountered an unexpected error.');
			process.exitCode = 1;
		});
}

module.exports = {
	DEFAULT_COLLECTIONS,
	resolveBackupDestination,
	runFirestoreBackup,
	findEncryptedArtifact,
	encryptFallbackArchive,
	isGcloudAvailable,
};
