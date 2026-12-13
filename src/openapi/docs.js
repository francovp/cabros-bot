'use strict';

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
// evaluated per request so the Node target is unchanged.
function rejectWorkersFileAsset(req, res, next) {
	if (!isWorkersDeploymentTarget()) {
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

function getOpenApiDocsRouter() {
	const router = express.Router();

	router.get('/openapi.json', (req, res) => {
		res.set('Cache-Control', 'no-cache');
		return res.json(contract);
	});

	// This router is mounted before the rate limiter in app.js by design:
	// public docs/admin assets must not consume the protected /api budget.
	/* codeql[js/missing-rate-limiting] */
	router.get('/docs', rejectWorkersFileAsset, (req, res) => {
		res.set('Cache-Control', 'no-cache');
		return res.sendFile(docsHtmlPath);
	});

	/* codeql[js/missing-rate-limiting] */
	router.get('/docs/swagger-initializer.js', rejectWorkersFileAsset, (req, res) => res.sendFile(initializerPath));
	router.use('/docs', rejectWorkersFileAsset, express.static(swaggerUiDist.getAbsoluteFSPath(), {
		index: false,
		immutable: true,
		maxAge: '1d',
	}));

	/* codeql[js/missing-rate-limiting] */
	router.get('/admin', rejectWorkersFileAsset, (req, res) => {
		res.set('Cache-Control', 'no-cache');
		return res.sendFile(path.join(adminDir, 'index.html'));
	});

	router.get('/admin/auth-config', (req, res) => res.json(getAdminAuthConfig()));

	router.use('/admin', rejectWorkersFileAsset, express.static(adminDir, {
		index: false,
		setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
	}));

	return router;
}

module.exports = { getOpenApiDocsRouter };
