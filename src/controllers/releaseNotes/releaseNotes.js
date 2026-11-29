'use strict';

const sentryService = require('../../services/monitoring/SentryService');
const { sendError } = require('../../lib/errorEnvelope');
const {
	releaseNotesService,
	DEFAULT_LIMIT,
	MAX_LIMIT,
} = require('../../services/releaseNotes/ReleaseNotesService');

function handleAsync(req, res, endpoint, handler) {
	return Promise.resolve(handler()).catch((error) => {
		console.error('[ReleaseNotesController] Request failed:', error.message);
		sentryService.captureRuntimeError({
			channel: 'release-notes-controller',
			error,
			http: {
				endpoint,
				method: req.method,
				statusCode: 500,
			},
		});
		return sendError(res, 500, {
			error: 'Internal server error',
			code: 'INTERNAL_ERROR',
			requestId: req.requestId,
			retryable: true,
		});
	});
}

function getReleaseNotes(req, res) {
	return handleAsync(req, res, '/api/release-notes', async () => {
		const limit = releaseNotesService.parseLimit(req.query.limit);
		if (limit === null) {
			return sendError(res, 400, {
				error: `Invalid limit. Use an integer between 1 and ${MAX_LIMIT}.`,
				code: 'INVALID_REQUEST',
				requestId: req.requestId,
				retryable: false,
			});
		}

		const typesResult = releaseNotesService.parseTypes(req.query.type);
		if (typesResult && typesResult.error) {
			return sendError(res, 400, {
				error: typesResult.error,
				code: 'INVALID_REQUEST',
				requestId: req.requestId,
				retryable: false,
			});
		}

		const sinceResult = releaseNotesService.parseSince(req.query.since);
		if (sinceResult && sinceResult.error) {
			return sendError(res, 400, {
				error: sinceResult.error,
				code: 'INVALID_REQUEST',
				requestId: req.requestId,
				retryable: false,
			});
		}

		const summary = releaseNotesService.getSummary({
			limit,
			types: typesResult,
			since: sinceResult,
		});

		return res.status(200).json({
			success: true,
			summary,
		});
	});
}

function getReleaseNotesVersion(req, res) {
	return handleAsync(req, res, '/api/release-notes/:version', async () => {
		const version = req.params.version;
		if (!version) {
			return sendError(res, 400, {
				error: 'Missing version identifier',
				code: 'INVALID_REQUEST',
				requestId: req.requestId,
				retryable: false,
			});
		}
		const snapshot = releaseNotesService.getVersion(version);
		if (!snapshot) {
			return sendError(res, 404, {
				error: `No release-notes snapshot found for version "${version}".`,
				code: 'NOT_FOUND',
				requestId: req.requestId,
				retryable: false,
			});
		}
		return res.status(200).json({
			success: true,
			snapshot,
		});
	});
}

module.exports = {
	getReleaseNotes,
	getReleaseNotesVersion,
	DEFAULT_LIMIT,
	MAX_LIMIT,
};
