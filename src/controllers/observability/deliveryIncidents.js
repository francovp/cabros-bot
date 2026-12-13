'use strict';

const { deliveryHealthIncidentService } = require('../../services/storage/DeliveryHealthIncidentService');
const { sendErrorFrom } = require('../../lib/errorEnvelope');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function parseLimit(raw) {
	if (raw === undefined || raw === null || raw === '') {
		return DEFAULT_LIMIT;
	}
	if (!/^\d+$/.test(String(raw).trim())) {
		return null;
	}
	const parsed = Number.parseInt(String(raw).trim(), 10);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
		return null;
	}
	return parsed;
}

/**
 * List persisted delivery health and admin-paging incident transitions.
 * Read-only operator endpoint gated by admin.viewer / API key.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function listDeliveryIncidents(req, res) {
	try {
		const limit = parseLimit(req.query.limit);
		if (limit === null) {
			return sendErrorFrom(res, 400, {
				error: `Invalid limit parameter. Must be an integer between 1 and ${MAX_LIMIT}.`,
				code: 'INVALID_REQUEST',
			});
		}

		const cursor = typeof req.query.cursor === 'string' && req.query.cursor.trim()
			? req.query.cursor.trim()
			: undefined;
		const component = typeof req.query.component === 'string' && req.query.component.trim()
			? req.query.component.trim()
			: undefined;
		const incidentId = typeof req.query.incidentId === 'string' && req.query.incidentId.trim()
			? req.query.incidentId.trim()
			: undefined;
		const state = typeof req.query.state === 'string' && req.query.state.trim()
			? req.query.state.trim()
			: undefined;

		const result = await deliveryHealthIncidentService.listIncidents({
			cursor,
			limit,
			component,
			incidentId,
			state,
			signal: req.requestDeadlineSignal,
		});

		return res.status(200).json(result);
	} catch (error) {
		if (error && (error.code === 'INVALID_REQUEST' || error.code === 'INVALID_CURSOR')) {
			return sendErrorFrom(res, 400, {
				error: error.message,
				code: error.code,
			});
		}
		if (error && error.code === 'CURSOR_EXPIRED') {
			return sendErrorFrom(res, 410, {
				error: error.message,
				code: error.code,
			});
		}
		if (error && error.code === 'PERSISTENCE_UNAVAILABLE') {
			return sendErrorFrom(res, 503, {
				error: error.message,
				code: 'PERSISTENCE_UNAVAILABLE',
				historyAvailable: false,
			});
		}
		if (error && error.code === 'ABORTED') {
			return sendErrorFrom(res, 408, {
				error: error.message,
				code: 'REQUEST_TIMEOUT',
			});
		}
		return sendErrorFrom(res, 500, {
			error: 'Failed to retrieve delivery health incidents.',
			code: 'INTERNAL_ERROR',
		});
	}
}

module.exports = {
	listDeliveryIncidents,
};
