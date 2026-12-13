const {
	isPreviewEnvironment,
	isProductionLikeEnvironment,
	getDeploymentCommit,
	getDeploymentRepoSlug,
} = require('../../src/lib/deploymentEnvironment');

describe('deployment environment helpers', () => {
	it('recognizes Vercel preview deployments', () => {
		expect(isPreviewEnvironment({ VERCEL_ENV: 'preview' })).toBe(true);
	});

	it('does not classify Vercel production as preview', () => {
		expect(isPreviewEnvironment({ VERCEL_ENV: 'production' })).toBe(false);
		expect(isProductionLikeEnvironment({ VERCEL_ENV: 'production' })).toBe(true);
	});

	it('retains Render pull-request preview detection', () => {
		expect(isPreviewEnvironment({ RENDER: 'true', IS_PULL_REQUEST: 'true' })).toBe(true);
	});

	it('recognizes OpenClaw preview deployments via bare IS_PULL_REQUEST (no RENDER)', () => {
		// OpenClaw PR previews set IS_PULL_REQUEST without RENDER.
		expect(isPreviewEnvironment({ IS_PULL_REQUEST: 'true' })).toBe(false);
		expect(isPreviewEnvironment({ IS_PULL_REQUEST: 'true', OPENCLAW_PREVIEW: 'true' })).toBe(true);
		expect(isPreviewEnvironment({ IS_PULL_REQUEST: 'true', OPENCLAW_HOST: 'openclaw.tail5e4271.ts.net' })).toBe(true);
		expect(isPreviewEnvironment({ OPENCLAW_PREVIEW_NAME: 'cabros-bot-pr-1296' })).toBe(true);
		expect(isPreviewEnvironment({ name: 'cabros-bot-pr-1556', IS_PULL_REQUEST: 'true' })).toBe(true);
		expect(isPreviewEnvironment({ pm_id: '12', pm_cwd: '/home/ubuntu/cabros-bot-prs/pr-1556' })).toBe(true);
		expect(isPreviewEnvironment({ name: 'cabros-bot-pr-1556', pm_id: '12', IS_PULL_REQUEST: 'false' })).toBe(false);
		expect(isPreviewEnvironment({ name: 'cabros-bot-pr-1556' })).toBe(false);
		expect(isPreviewEnvironment({ IS_PULL_REQUEST: 'true', pm_id: '0', name: 'cabros-bot', pm_cwd: '/home/ubuntu/cabros-bot' })).toBe(false);
		expect(isPreviewEnvironment({ name: 'cabros-bot', pm_cwd: '/home/ubuntu/cabros-bot', pm_id: '0' })).toBe(false);
		expect(isPreviewEnvironment({ IS_PULL_REQUEST: 'false' })).toBe(false);
		expect(isPreviewEnvironment({})).toBe(false);
	});

	it('recognizes Railway pull-request environments by their generated name', () => {
		expect(isPreviewEnvironment({ RAILWAY_ENVIRONMENT_NAME: 'pr-123' })).toBe(true);
		expect(isPreviewEnvironment({ RAILWAY_ENVIRONMENT_NAME: 'cabros-bot-pr-359' })).toBe(true);
		expect(isPreviewEnvironment({ RAILWAY_ENVIRONMENT_NAME: 'staging' })).toBe(false);
	});

	it('recognizes Railway pull-request metadata when provided', () => {
		expect(isPreviewEnvironment({
			RAILWAY_ENVIRONMENT_NAME: 'staging',
			RAILWAY_GIT_PULL_REQUEST_NUMBER: '359',
		})).toBe(true);
	});

	it('recognizes Railway deployments as production-like', () => {
		expect(isProductionLikeEnvironment({ RAILWAY_ENVIRONMENT_NAME: 'production' })).toBe(true);
	});

	it('reads Vercel deployment metadata', () => {
		const env = {
			VERCEL_GIT_COMMIT_SHA: 'abcdef1234567890',
			VERCEL_GIT_REPO_OWNER: 'francovp',
			VERCEL_GIT_REPO_SLUG: 'cabros-bot',
		};

		expect(getDeploymentCommit(env)).toBe('abcdef1234567890');
		expect(getDeploymentRepoSlug(env)).toBe('francovp/cabros-bot');
	});

	it('supports the legacy Vercel repository owner variable', () => {
		expect(getDeploymentRepoSlug({
			VERCEL_GIT_REPO_OWNER_NAME: 'francovp',
			VERCEL_GIT_REPO_SLUG: 'cabros-bot',
		})).toBe('francovp/cabros-bot');
	});

	it('reads Railway deployment metadata', () => {
		const env = {
			RAILWAY_GIT_COMMIT_SHA: 'fedcba9876543210',
			RAILWAY_GIT_REPO_OWNER: 'francovp',
			RAILWAY_GIT_REPO_NAME: 'cabros-bot',
		};

		expect(getDeploymentCommit(env)).toBe('fedcba9876543210');
		expect(getDeploymentRepoSlug(env)).toBe('francovp/cabros-bot');
	});
});
