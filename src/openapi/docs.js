'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const swaggerUiDist = require('swagger-ui-dist');
const contract = require('./openapi.json');
const { getAdminAuthConfig } = require('../lib/adminAuth');
const {
	isWorkersDeploymentTarget,
	WORKERS_TARGET_UNAVAILABLE_CODE,
} = require('../lib/workersTarget');
const { sendError } = require('../lib/errorEnvelope');

// Filesystem-backed assets (Swagger UI bundle, admin console) cannot be
// served via sendFile/express.static from the Workers runtime: the files
// are not part of the Worker bundle. On that target they are explicitly
// gated instead of failing with a low-level ENOENT; the JSON contract
// (/openapi.json, /admin/auth-config) stays available. The check is
// evaluated per request so the Node target is unchanged. Implemented as
// one router-level middleware (registered first in getOpenApiDocsRouter)
// rather than per-route arguments, so the existing route registrations —
// and their long-standing CodeQL rate-limiting attribution — are not
// churned by the Workers gate.
const WORKERS_JSON_DOCS_PATHS = new Set(['/openapi.json', '/admin/auth-config']);

function rejectWorkersFileAsset(req, res, next) {
	if (!isWorkersDeploymentTarget()) {
		return next();
	}
	const pathname = String((req && (req.path || req.url)) || '').split('?')[0].toLowerCase();
	// Only this router's file-backed surfaces are gated. The router is
	// mounted at the app root before the /api routes, so paths outside
	// /docs and /admin must fall through untouched.
	const isFileAssetPath = pathname === '/docs' || pathname.startsWith('/docs/')
		|| pathname === '/admin' || pathname.startsWith('/admin/');
	if (!isFileAssetPath || WORKERS_JSON_DOCS_PATHS.has(pathname)) {
		return next();
	}
	return sendError(res, 503, {
		code: WORKERS_TARGET_UNAVAILABLE_CODE,
		error: 'Static docs/admin assets are not available on the Cloudflare Workers deployment target; use /openapi.json or the Render Node service (see docs/cloudflare-workers.md).',
		retryable: false,
		requestId: req.requestId,
	});
}

const docsHtmlPath = path.join(__dirname, 'index.html');
const initializerPath = path.join(__dirname, 'swagger-initializer.js');
const adminDir = path.join(__dirname, '../admin');
const repoRoot = path.join(__dirname, '..', '..');

let runbookContent = '';
try {
	runbookContent = fs.readFileSync(path.join(repoRoot, 'RUNBOOK.md'), 'utf8');
} catch {
	runbookContent = '# Cabros Bot Operator Runbook\n\nRunbook unavailable.\n';
}

function getOpenApiDocsRouter() {
	const router = express.Router();

	router.use(rejectWorkersFileAsset);

	router.get('/openapi.json', (req, res) => {
		res.set('Cache-Control', 'no-cache');
		return res.json(contract);
	});

	router.get('/docs', (req, res) => {
		res.set('Cache-Control', 'no-cache');
		return res.sendFile(docsHtmlPath);
	});

	router.get('/docs/swagger-initializer.js', (req, res) => res.sendFile(initializerPath));
	router.use('/docs', express.static(swaggerUiDist.getAbsoluteFSPath(), {
		index: false,
		immutable: true,
		maxAge: '1d',
	}));

	router.get('/admin', (req, res) => {
		res.set('Cache-Control', 'no-cache');
		if (!req.path.endsWith('/')) {
			const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
			return res.redirect(308, `admin/${query}`);
		}
		return res.sendFile(path.join(adminDir, 'index.html'));
	});

	router.get('/admin/auth-config', (req, res) => res.json(getAdminAuthConfig()));

	router.use('/admin', express.static(adminDir, {
		index: false,
		setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
	}));

	// Public, unauthenticated operator runbook so the admin console sidebar
	// link (`/RUNBOOK.md`) resolves without API-key auth. The runbook is
	// loaded into memory at startup to serve without per-request disk I/O.
	router.get('/RUNBOOK.md', (req, res) => {
		res.set('Cache-Control', 'no-cache');
		res.type('text/markdown');
		return res.send(runbookContent);
	});

	return router;
}

module.exports = { getOpenApiDocsRouter };
