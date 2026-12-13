function isRailwayPreviewEnvironment(env) {
	return Boolean(env.RAILWAY_GIT_PULL_REQUEST_NUMBER)
		|| /(?:^|[-_ ])pr(?:[-_ ]|$)/i.test(env.RAILWAY_ENVIRONMENT_NAME || '');
}

// OpenClaw PR previews (host openclaw.tail5e4271.ts.net) are not Render PR
// previews: they carry their own preview markers and IS_PULL_REQUEST without
// RENDER. They previously classified as production-like, so previews started
// Telegram polling and shared the production WEBHOOK_API_KEY (#1296/#1286).
function isOpenClawPreviewEnvironment(env) {
	const explicitName = env.OPENCLAW_PREVIEW_NAME || env.OPENCLAW_BRANCH_NAME || '';
	if (typeof explicitName === 'string' && /(?:^|[-_ ])pr[-_ ]?\d+/i.test(explicitName)) {
		return true;
	}
	if (env.OPENCLAW_PREVIEW === 'true' || env.OPENCLAW_IS_PREVIEW === 'true') {
		return true;
	}
	// OpenClaw's deploy-watchdog launches PR previews under PM2 with
	// IS_PULL_REQUEST=true, --name="cabros-bot-pr-<N>", and cwd .../pr-<N>.
	// Require PR-specific identity alongside PM2/pull-request markers so a
	// misconfigured production PM2 process (where pm_id is also set) is never
	// reclassified as preview.
	if (env.RENDER !== 'true' && env.IS_PULL_REQUEST !== 'false') {
		const hasPm2Marker = typeof env.pm_id === 'string' && env.pm_id.length > 0;
		const isPm2PrName = (hasPm2Marker || env.IS_PULL_REQUEST === 'true')
			&& typeof env.name === 'string'
			&& /(?:^|[-_ ])pr[-_ ]?\d+(?:$|[-_ ])/i.test(env.name);
		const isPm2PrCwd = hasPm2Marker
			&& typeof env.pm_cwd === 'string'
			&& /(?:^|[-_/])pr[-_ ]?\d+(?:$|[-_/])/i.test(env.pm_cwd);
		if (isPm2PrName || isPm2PrCwd) {
			return true;
		}
	}
	// OpenClaw deployments set a service/host marker alongside the generic
	// pull-request flag. A bare IS_PULL_REQUEST without any platform marker
	// is deliberately not treated as OpenClaw evidence (avoid classifying a
	// misconfigured production host as preview).
	const hasOpenClawMarker = typeof env.OPENCLAW_HOST === 'string' && env.OPENCLAW_HOST.length > 0;
	if (env.IS_PULL_REQUEST === 'true' && env.RENDER !== 'true' && hasOpenClawMarker) {
		return true;
	}
	return false;
}

function isPreviewEnvironment(env = process.env) {
	return env.VERCEL_ENV === 'preview'
		|| (env.RENDER === 'true' && env.IS_PULL_REQUEST === 'true')
		|| isRailwayPreviewEnvironment(env)
		|| isOpenClawPreviewEnvironment(env);
}

function isProductionLikeEnvironment(env = process.env) {
	return env.NODE_ENV === 'production'
		|| env.RENDER === 'true'
		|| env.VERCEL_ENV === 'production'
		|| Boolean(env.RAILWAY_ENVIRONMENT_NAME)
		// A deployed Worker is a public production-like surface: without
		// this, an omitted WEBHOOK_API_KEY secret binding would leave
		// webhook auth fail-open instead of the fail-closed 503 (issue
		// #1449 review). The variable is set only by the Workers entry
		// point, so Node/Render behavior is unchanged.
		|| env.CABROS_DEPLOYMENT_TARGET === 'cloudflare-workers';
}

function resolveDeploymentEnvironment(env = process.env) {
	if (env.SENTRY_ENVIRONMENT) return env.SENTRY_ENVIRONMENT;
	if (isPreviewEnvironment(env)) return 'preview';
	if (isProductionLikeEnvironment(env)) return 'production';
	return env.NODE_ENV || 'development';
}

function getDeploymentCommit(env = process.env) {
	return env.RENDER_GIT_COMMIT
		|| env.VERCEL_GIT_COMMIT_SHA
		|| env.RAILWAY_GIT_COMMIT_SHA
		|| env.GIT_COMMIT
		|| env.COMMIT_SHA
		|| env.GITHUB_SHA
		|| env.SOURCE_VERSION
		|| null;
}

function getDeploymentRepoSlug(env = process.env) {
	if (env.RENDER_GIT_REPO_SLUG) return env.RENDER_GIT_REPO_SLUG;

	const vercelRepoSlug = env.VERCEL_GIT_REPO_SLUG;
	const vercelRepoOwner = env.VERCEL_GIT_REPO_OWNER || env.VERCEL_GIT_REPO_OWNER_NAME;
	if (vercelRepoSlug && vercelRepoOwner) return `${vercelRepoOwner}/${vercelRepoSlug}`;

	const railwayRepoName = env.RAILWAY_GIT_REPO_NAME;
	const railwayRepoOwner = env.RAILWAY_GIT_REPO_OWNER;
	if (railwayRepoName && railwayRepoOwner) return `${railwayRepoOwner}/${railwayRepoName}`;

	return vercelRepoSlug || railwayRepoName || 'cabros-bot';
}

let packageJsonMetadata = null;
try {
	packageJsonMetadata = require('../../package.json');
} catch {
	packageJsonMetadata = null;
}

let cachedLocalGitSha = undefined;

function _resetLocalGitShaCache() {
	cachedLocalGitSha = undefined;
}

function getLocalGitSha() {
	if (cachedLocalGitSha !== undefined) {
		return cachedLocalGitSha;
	}
	try {
		const { execSync } = require('child_process');
		const sha = execSync('git rev-parse HEAD', {
			timeout: 1000,
			stdio: ['ignore', 'pipe', 'ignore'],
			encoding: 'utf8',
		}).trim();
		cachedLocalGitSha = sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
	} catch {
		cachedLocalGitSha = null;
	}
	return cachedLocalGitSha;
}

function getDeploymentPlatform(env = process.env) {
	if (!env || typeof env !== 'object') {
		return null;
	}
	if (env.RENDER === 'true' || env.RENDER_SERVICE_ID || env.RENDER_SERVICE_NAME) {
		return 'render';
	}
	if (env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_SERVICE_ID || env.RAILWAY_GIT_COMMIT_SHA) {
		return 'railway';
	}
	if (env.VERCEL === '1' || env.VERCEL_ENV) {
		return 'vercel';
	}
	if (env.NODE_ENV === 'test') {
		return 'test';
	}
	if (env === process.env || env.NODE_ENV || env.PORT) {
		return 'local';
	}
	return null;
}

function getDeploymentService(env = process.env) {
	if (!env || typeof env !== 'object') {
		return (packageJsonMetadata && packageJsonMetadata.name) || 'cabros-bot';
	}
	const service = env.SERVICE_NAME
		|| env.RENDER_SERVICE_NAME
		|| env.RAILWAY_SERVICE_NAME
		|| (packageJsonMetadata && packageJsonMetadata.name)
		|| 'cabros-bot';
	return typeof service === 'string' && service.trim() ? service.trim() : 'cabros-bot';
}

function getRuntimeVersion() {
	return (packageJsonMetadata && typeof packageJsonMetadata.version === 'string')
		? packageJsonMetadata.version
		: null;
}

function getDeploymentIdentity(env = process.env) {
	try {
		const targetEnv = (env && typeof env === 'object') ? env : process.env;
		const platform = getDeploymentPlatform(targetEnv);
		let gitSha = getDeploymentCommit(targetEnv);
		if (!gitSha && (targetEnv === process.env || targetEnv.RESOLVE_LOCAL_GIT_SHA === 'true')) {
			gitSha = getLocalGitSha();
		}
		const service = getDeploymentService(targetEnv);
		const runtimeVersion = getRuntimeVersion(targetEnv);

		return {
			platform: platform || null,
			gitSha: gitSha || null,
			service: service || null,
			runtimeVersion: runtimeVersion || null,
		};
	} catch {
		return {
			platform: null,
			gitSha: null,
			service: 'cabros-bot',
			runtimeVersion: null,
		};
	}
}

const processStartedAt = new Date().toISOString();

function getBuildInfo(env = process.env) {
	try {
		const targetEnv = (env && typeof env === 'object') ? env : process.env;
		const platform = getDeploymentPlatform(targetEnv);
		let fullCommit = getDeploymentCommit(targetEnv);
		if (!fullCommit && (targetEnv === process.env || targetEnv.RESOLVE_LOCAL_GIT_SHA === 'true')) {
			fullCommit = getLocalGitSha();
		}
		let shortCommit = null;
		if (fullCommit && typeof fullCommit === 'string' && fullCommit.trim().length > 0) {
			const trimmed = fullCommit.trim();
			shortCommit = trimmed.length > 7 ? trimmed.slice(0, 7) : trimmed;
		}
		const repo = getDeploymentRepoSlug(targetEnv);

		let environment = 'unknown';
		if (targetEnv.SENTRY_ENVIRONMENT) {
			environment = targetEnv.SENTRY_ENVIRONMENT;
		} else if (isPreviewEnvironment(targetEnv)) {
			environment = 'preview';
		} else if (platform === 'render') {
			environment = 'render';
		} else if (platform === 'vercel') {
			environment = 'vercel';
		} else if (platform === 'railway') {
			environment = 'railway';
		} else if (isProductionLikeEnvironment(targetEnv)) {
			environment = 'production';
		} else if (targetEnv.NODE_ENV) {
			environment = targetEnv.NODE_ENV;
		}

		return {
			name: getDeploymentService(targetEnv),
			version: getRuntimeVersion(targetEnv),
			commit: shortCommit || null,
			full: fullCommit || null,
			repo: repo || null,
			platform: platform || 'unknown',
			environment: environment || 'unknown',
			startedAt: processStartedAt,
			uptimeSeconds: Math.floor(process.uptime()),
		};
	} catch {
		return {
			name: 'cabros-bot',
			version: null,
			commit: null,
			full: null,
			repo: null,
			platform: 'unknown',
			environment: 'unknown',
			startedAt: processStartedAt,
			uptimeSeconds: Math.floor(process.uptime()),
		};
	}
}

function formatVersionMessage(build = {}) {
	const safeBuild = (build && typeof build === 'object') ? build : {};
	const shortSha = (safeBuild.commit && safeBuild.commit !== 'unknown')
		? safeBuild.commit
		: (safeBuild.full ? safeBuild.full.slice(0, 7) : 'unknown');
	const environment = (safeBuild.environment && safeBuild.environment !== 'unknown')
		? safeBuild.environment
		: (safeBuild.platform || 'unknown');
	const uptimeSeconds = Number.isFinite(safeBuild.uptimeSeconds)
		? Math.max(0, Math.floor(safeBuild.uptimeSeconds))
		: Math.max(0, Math.floor(process.uptime()));
	const hours = Math.floor(uptimeSeconds / 3600);
	const minutes = Math.floor((uptimeSeconds % 3600) / 60);

	const rawText = `cabros-bot ${shortSha} (${environment}, uptime ${hours}h ${minutes}m)\n\nBuild details: /api/capabilities`;
	const { smartEscapeMarkdownV2 } = require('../services/notification/formatters/markdownV2Formatter');
	return smartEscapeMarkdownV2(rawText)
		.replace(/(?<!\\)_/g, '\\_')
		.replace(/(?<!\\)\*/g, '\\*');
}

module.exports = {
	resolveDeploymentEnvironment,
	getDeploymentCommit,
	getDeploymentRepoSlug,
	getDeploymentPlatform,
	getDeploymentService,
	getRuntimeVersion,
	getDeploymentIdentity,
	deploymentIdentity: getDeploymentIdentity,
	getBuildInfo,
	formatVersionMessage,
	isPreviewEnvironment,
	isProductionLikeEnvironment,
	_resetLocalGitShaCache,
};
