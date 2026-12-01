const { isPreviewEnvironment, getDeploymentCommit, getDeploymentRepoSlug } = require('./deploymentEnvironment');
const defaultSentryService = require('../services/monitoring/SentryService');
const { releaseNotesService: defaultReleaseNotesService, sanitizeReleaseNoteText } = require('../services/releaseNotes/ReleaseNotesService');

const DEFAULT_DEPLOYMENT_NOTIFICATION_TIMEOUT_MS = 10000;
const FIRESTORE_DEDUP_TIMEOUT_MS = 2000;
const MAX_RELEASE_NOTE_ENTRIES_PER_TYPE = 5;
const MAX_TELEGRAM_RELEASE_MESSAGE_LENGTH = 3800;
const BLOCKING_CLAIM_STATUSES = new Set(['pending', 'attempted', 'ambiguous', 'sent']);
const RELEASE_NOTE_TYPES_ORDER = ['feat', 'fix', 'perf'];
const MARKDOWN_V2_SPECIAL_CHARS_RE = /([_*[\]()~`>#+\-=|{}.!\\])/g;
const notifiedReleaseCommits = new Set();

function escapeMarkdownV2(value) {
	return String(value == null ? '' : value).replace(MARKDOWN_V2_SPECIAL_CHARS_RE, '\\$1');
}

function escapeMarkdownV2LinkUrl(url) {
	return String(url == null ? '' : url).replace(/([)\\])/g, '\\$1');
}

function _resetNotifiedReleaseCommitsForTesting() {
	notifiedReleaseCommits.clear();
}

function runWithBoundedTimeout(promise, timeoutMs, timeoutMessage) {
	let timerId;
	const timeoutPromise = new Promise((_, reject) => {
		timerId = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
		if (typeof timerId.unref === 'function') timerId.unref();
	});
	return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
		if (timerId) clearTimeout(timerId);
	});
}

function resolveDefaultFirestore(isFirestoreConfiguredFn) {
	try {
		const configuredFn = isFirestoreConfiguredFn
			|| require('../services/storage/firestoreConfig').isFirestoreConfigured;
		if (!configuredFn()) return null;
		const admin = require('firebase-admin');
		const { initializeFirebaseAdminApp } = require('../services/storage/firebaseAdminCredentials');
		const initialization = initializeFirebaseAdminApp({ admin });
		if (!initialization.ok) return null;
		return typeof admin.firestore === 'function' ? admin.firestore() : null;
	} catch (_) {
		return null;
	}
}

function isBlockingClaimRecord(existing) {
	if (!existing || typeof existing !== 'object') return false;
	return BLOCKING_CLAIM_STATUSES.has(existing.status);
}

async function claimReleaseNotification({
	commit,
	commitHash,
	firestore,
	isFirestoreConfiguredFn,
	logger = console,
}) {
	const db = firestore !== undefined
		? firestore
		: resolveDefaultFirestore(isFirestoreConfiguredFn);
	if (!db || typeof db.collection !== 'function') {
		return { claimed: true, docRef: null };
	}

	const docId = String(commit || commitHash).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || commitHash;
	const docRef = db.collection('releaseNoteNotifications').doc(docId);

	try {
		const payload = {
			commitSha: String(commit),
			commitHash: String(commitHash),
			status: 'pending',
			createdAt: new Date().toISOString(),
		};

		if (typeof db.runTransaction === 'function') {
			const txResult = await runWithBoundedTimeout(
				db.runTransaction(async (tx) => {
					const snap = await tx.get(docRef);
					if (snap && snap.exists) {
						const existing = typeof snap.data === 'function' ? snap.data() : {};
						if (isBlockingClaimRecord(existing)) {
							return { claimed: false, reason: 'already_notified', docRef: null };
						}
					}
					tx.set(docRef, payload);
					return { claimed: true, docRef };
				}),
				FIRESTORE_DEDUP_TIMEOUT_MS,
				'Release-note dedup claim transaction timed out',
			);
			return txResult;
		}

		const snap = await runWithBoundedTimeout(
			docRef.get(),
			FIRESTORE_DEDUP_TIMEOUT_MS,
			'Release-note dedup read timed out',
		);
		const docExists = Boolean(snap && snap.exists);
		if (docExists) {
			const existing = typeof snap.data === 'function' ? snap.data() : {};
			if (isBlockingClaimRecord(existing)) {
				return { claimed: false, reason: 'already_notified', docRef: null };
			}
		}

		if (!docExists && typeof docRef.create === 'function') {
			try {
				await runWithBoundedTimeout(
					docRef.create(payload),
					FIRESTORE_DEDUP_TIMEOUT_MS,
					'Release-note dedup claim timed out',
				);
				return { claimed: true, docRef };
			} catch (createErr) {
				if (createErr && (createErr.code === 6 || /ALREADY_EXISTS/i.test(String(createErr.message)))) {
					return { claimed: false, reason: 'already_notified', docRef: null };
				}
				throw createErr;
			}
		}

		await runWithBoundedTimeout(
			docRef.set(payload, { merge: true }),
			FIRESTORE_DEDUP_TIMEOUT_MS,
			'Release-note dedup claim timed out',
		);
		return { claimed: true, docRef };
	} catch (error) {
		logger.warn?.('[index] Release-note Firestore deduplication failed open:', error.message);
		return { claimed: true, docRef: null };
	}
}

function buildReleaseNoteTelegramMessage({
	commitHash,
	gitCommitUrl,
	entries = [],
} = {}) {
	const safeCommitHash = sanitizeReleaseNoteText(String(commitHash || 'unknown'));
	const escapedUrl = escapeMarkdownV2LinkUrl(gitCommitUrl);
	const header = `*Release [${escapeMarkdownV2(safeCommitHash)}](${escapedUrl}) shipped:*`;
	const footer = 'More: /api/release\\-notes';

	const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object') : [];
	const byType = new Map();
	list.forEach((entry) => {
		const rawType = typeof entry.type === 'string' && entry.type ? entry.type.toLowerCase() : 'other';
		if (!byType.has(rawType)) byType.set(rawType, []);
		byType.get(rawType).push(entry);
	});

	let sectionsOrder = RELEASE_NOTE_TYPES_ORDER.filter((type) => byType.has(type));
	if (sectionsOrder.length === 0 && byType.size > 0) {
		sectionsOrder = Array.from(byType.keys()).slice(0, 3);
	}

	const lines = [header];
	if (sectionsOrder.length === 0) {
		lines.push(escapeMarkdownV2('No changelog entries recorded for this release.'));
	} else {
		for (const type of sectionsOrder) {
			const group = byType.get(type) || [];
			const sectionHeader = `*${escapeMarkdownV2(`${type}:`)}*`;
			const bulletLines = [];
			const visible = group.slice(0, MAX_RELEASE_NOTE_ENTRIES_PER_TYPE);
			visible.forEach((entry) => {
				const rawSummary = sanitizeReleaseNoteText(typeof entry.summary === 'string' ? entry.summary : '');
				const rawScope = typeof entry.scope === 'string' && entry.scope
					? sanitizeReleaseNoteText(entry.scope)
					: '';
				const scopePrefix = rawScope ? `*${escapeMarkdownV2(rawScope)}:* ` : '';
				const breakingPrefix = entry.breaking === true ? '\\[BREAKING\\] ' : '';
				const prSuffix = entry.pr !== null && entry.pr !== undefined && entry.pr !== ''
					? ` \\(\\#${escapeMarkdownV2(String(entry.pr))}\\)`
					: '';
				const bullet = `${escapeMarkdownV2('•')} ${scopePrefix}${breakingPrefix}${escapeMarkdownV2(rawSummary || 'update')}${prSuffix}`;
				bulletLines.push(bullet);
			});
			const sectionLines = [sectionHeader, ...bulletLines];
			if (group.length > MAX_RELEASE_NOTE_ENTRIES_PER_TYPE) {
				const remaining = group.length - MAX_RELEASE_NOTE_ENTRIES_PER_TYPE;
				sectionLines.push(`_${escapeMarkdownV2(`... and ${remaining} more`)}_`);
			}
			const candidate = [...lines, ...sectionLines, footer].join('\n');
			if (candidate.length <= MAX_TELEGRAM_RELEASE_MESSAGE_LENGTH) {
				lines.push(...sectionLines);
			} else {
				const fittedBullets = [];
				for (const bullet of bulletLines) {
					const partial = [...lines, sectionHeader, ...fittedBullets, bullet, footer].join('\n');
					if (partial.length > MAX_TELEGRAM_RELEASE_MESSAGE_LENGTH) {
						break;
					}
					fittedBullets.push(bullet);
				}
				if (fittedBullets.length > 0) {
					lines.push(sectionHeader, ...fittedBullets);
					const remaining = group.length - fittedBullets.length;
					if (remaining > 0) {
						const moreLine = `_${escapeMarkdownV2(`... and ${remaining} more`)}_`;
						if ([...lines, moreLine, footer].join('\n').length <= MAX_TELEGRAM_RELEASE_MESSAGE_LENGTH) {
							lines.push(moreLine);
						}
					}
				}
				break;
			}
		}
	}

	lines.push(footer);
	return lines.join('\n');
}

function getTelegramBootstrapConfig() {
	const telegramBotIsEnabled = process.env.ENABLE_TELEGRAM_BOT === 'true';
	const isPreviewEnv = isPreviewEnvironment();
	const shouldStartTelegramBot = telegramBotIsEnabled && !isPreviewEnv;
	const token = process.env.BOT_TOKEN;

	if (shouldStartTelegramBot && token === undefined) {
		throw new Error('BOT_TOKEN must be provided!');
	}

	return {
		isPreviewEnv,
		shouldStartTelegramBot,
		telegramBotIsEnabled,
		token,
	};
}

/**
 * Sends an optional startup deployment notification to the configured admin chat.
 * This operation is strictly fail-open: any error or timeout is logged as a warning
 * and captured in Sentry without ever rejecting or throwing.
 *
 * @param {Object} params
 * @param {Object} params.bot - Telegraf bot instance
 * @param {number} [params.timeoutMs=10000] - Request timeout in ms
 * @param {Object} [params.logger=console] - Logger instance
 * @param {Object} [params.sentry=sentryService] - Sentry monitoring service
 * @param {string} [params.chatId] - Override admin chat ID
 * @param {string} [params.deploymentCommit] - Override deployment commit hash
 * @param {string} [params.deploymentRepoSlug] - Override repository slug
 * @returns {Promise<{ sent: boolean, commitHash?: string, gitCommitUrl?: string, error?: string, reason?: string }>}
 */
async function sendStartupDeploymentNotification({
	bot,
	timeoutMs = DEFAULT_DEPLOYMENT_NOTIFICATION_TIMEOUT_MS,
	logger = console,
	sentry = defaultSentryService,
	chatId,
	deploymentCommit,
	deploymentRepoSlug,
	releaseNotesNotify,
	releaseNotesService = defaultReleaseNotesService,
	firestore,
	isFirestoreConfiguredFn,
} = {}) {
	const rawAdminChatId = chatId !== undefined ? chatId : process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
	const adminChatId = String(rawAdminChatId || '').trim();

	if (!adminChatId) {
		return { sent: false, reason: 'no_admin_chat_configured' };
	}

	logger.log?.('Telegram admin notifications destination is configured');

	const isDeploymentEnv = Boolean(
		process.env.RENDER
		|| process.env.VERCEL
		|| process.env.RAILWAY_ENVIRONMENT_NAME,
	);
	const commit = deploymentCommit || getDeploymentCommit();

	if (!isDeploymentEnv || !commit) {
		return { sent: false, reason: 'not_a_deployment_environment' };
	}

	if (!bot || !bot.telegram || typeof bot.telegram.sendMessage !== 'function') {
		return { sent: false, reason: 'bot_not_available' };
	}

	const startedAt = Date.now();
	const commitHash = commit.substring(0, 6);
	const repoSlug = deploymentRepoSlug || getDeploymentRepoSlug();
	const gitCommitUrl = `https://github.com/${repoSlug}/commit/${commitHash}`;

	const shouldSendReleaseNotes = releaseNotesNotify !== undefined
		? Boolean(releaseNotesNotify)
		: process.env.RELEASE_NOTES_TELEGRAM_NOTIFY === 'true';

	let releaseClaim = { claimed: true, docRef: null };
	let text;
	if (shouldSendReleaseNotes) {
		if (notifiedReleaseCommits.has(commit)) {
			return { sent: false, reason: 'already_notified', commitHash, gitCommitUrl };
		}
		releaseClaim = await claimReleaseNotification({
			commit,
			commitHash,
			firestore,
			isFirestoreConfiguredFn,
			logger,
		});
		if (!releaseClaim.claimed) {
			notifiedReleaseCommits.add(commit);
			return { sent: false, reason: 'already_notified', commitHash, gitCommitUrl };
		}

		let entries = [];
		try {
			entries = releaseNotesService.listEntries({ limit: 50 });
		} catch (error) {
			logger.warn?.('[index] Failed to load release notes for startup notification:', error.message);
		}
		text = buildReleaseNoteTelegramMessage({ commitHash, gitCommitUrl, entries });
	} else {
		logger.log?.(`Telegram bot deployed from commit ${gitCommitUrl} is running`);
		text = `*Telegram bot deployed from commit [${commitHash}](${gitCommitUrl}) is running*`;
	}

	const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
		? timeoutMs
		: DEFAULT_DEPLOYMENT_NOTIFICATION_TIMEOUT_MS;

	const controller = new AbortController();
	let timeoutId;
	const timeoutPromise = new Promise((_, reject) => {
		timeoutId = setTimeout(() => {
			controller.abort(new Error(`Startup deployment notification timed out after ${effectiveTimeout}ms`));
			reject(new Error(`Startup deployment notification timed out after ${effectiveTimeout}ms`));
		}, effectiveTimeout);
	});

	try {
		const sendPromise = typeof bot.telegram.callApi === 'function'
			? bot.telegram.callApi('sendMessage', {
				chat_id: adminChatId,
				text,
				parse_mode: 'MarkdownV2',
			}, { signal: controller.signal })
			: bot.telegram.sendMessage(adminChatId, text, { parse_mode: 'MarkdownV2' });

		await Promise.race([sendPromise, timeoutPromise]);
		if (shouldSendReleaseNotes) {
			if (notifiedReleaseCommits.size >= 100) {
				const oldest = notifiedReleaseCommits.values().next().value;
				notifiedReleaseCommits.delete(oldest);
			}
			notifiedReleaseCommits.add(commit);
			if (releaseClaim.docRef && typeof releaseClaim.docRef.set === 'function') {
				try {
					await runWithBoundedTimeout(
						releaseClaim.docRef.set({
							status: 'sent',
							sentAt: new Date().toISOString(),
						}, { merge: true }),
						FIRESTORE_DEDUP_TIMEOUT_MS,
						'Release-note dedup finalize timed out',
					);
				} catch (finalizeErr) {
					logger.warn?.('[index] Failed to finalize release-note dedup record:', finalizeErr.message);
				}
			}
			return { sent: true, releaseNotesSent: true, commitHash, gitCommitUrl };
		}
		return { sent: true, commitHash, gitCommitUrl };
	} catch (error) {
		const telegramErrorCode = error?.response?.error_code;
		const definitivelyRejected = Number.isInteger(telegramErrorCode) && telegramErrorCode >= 400 && telegramErrorCode < 500;
		if (shouldSendReleaseNotes && releaseClaim.docRef) {
			if (!controller.signal.aborted && definitivelyRejected && typeof releaseClaim.docRef.delete === 'function') {
				try {
					await runWithBoundedTimeout(
						releaseClaim.docRef.delete(),
						FIRESTORE_DEDUP_TIMEOUT_MS,
						'Release-note dedup cleanup timed out',
					);
				} catch (_) {
					// Best-effort cleanup so a retry on next restart can succeed.
				}
			} else if (typeof releaseClaim.docRef.set === 'function') {
				try {
					await runWithBoundedTimeout(
						releaseClaim.docRef.set({
							status: 'ambiguous',
							updatedAt: new Date().toISOString(),
						}, { merge: true }),
						FIRESTORE_DEDUP_TIMEOUT_MS,
						'Release-note dedup ambiguous update timed out',
					);
				} catch (_) {
					// Pending claim remains blocking even if ambiguous update fails.
				}
			}
		}
		const durationMs = Date.now() - startedAt;
		logger.warn?.('[index] Failed to send startup deployment notification:', error.message);

		if (sentry && typeof sentry.captureExternalFailure === 'function') {
			try {
				sentry.captureExternalFailure({
					channel: 'telegram',
					external: {
						provider: 'telegram-api',
						attemptCount: 1,
						durationMs,
						lastErrorMessage: error.message,
						lastErrorCode: error?.response?.error_code || error?.code || (controller.signal.aborted ? 'TIMEOUT' : 'STARTUP_NOTIFICATION_FAILED'),
					},
				});
			} catch (sentryError) {
				logger.warn?.('[index] Failed to record deployment notification failure in Sentry:', sentryError.message);
			}
		}

		return { sent: false, error: error.message };
	} finally {
		if (timeoutId) {
			clearTimeout(timeoutId);
		}
	}
}

module.exports = {
	getTelegramBootstrapConfig,
	sendStartupDeploymentNotification,
	buildReleaseNoteTelegramMessage,
	escapeMarkdownV2,
	MAX_RELEASE_NOTE_ENTRIES_PER_TYPE,
	_resetNotifiedReleaseCommitsForTesting,
};
