'use strict';

const CURSOR_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeIsoTimestamp(value) {
	if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
		return null;
	}
	return new Date(value).toISOString();
}

function encodeOutcomeChangeCursor({ recordedAt, id } = {}) {
	const normalizedRecordedAt = normalizeIsoTimestamp(recordedAt);
	if (!normalizedRecordedAt || typeof id !== 'string' || !id.trim()) {
		return null;
	}
	const payload = {
		v: CURSOR_VERSION,
		recordedAt: normalizedRecordedAt,
		id: id.trim(),
	};
	return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function parseOutcomeChangeCursor(rawCursor) {
	if (typeof rawCursor !== 'string' || !rawCursor.trim()) {
		return null;
	}
	try {
		const payload = JSON.parse(Buffer.from(rawCursor.trim(), 'base64url').toString('utf8'));
		const recordedAt = normalizeIsoTimestamp(payload && payload.recordedAt);
		if (
			payload
			&& payload.v === CURSOR_VERSION
			&& recordedAt
			&& typeof payload.id === 'string'
			&& payload.id.trim()
		) {
			return {
				v: CURSOR_VERSION,
				recordedAt,
				id: payload.id.trim(),
			};
		}
	} catch {
		return null;
	}
	return null;
}

function isOutcomeChangeCursorExpired(parsedCursor, retentionDays, nowMs = Date.now()) {
	if (!parsedCursor || !parsedCursor.recordedAt) {
		return false;
	}
	const recordedMs = Date.parse(parsedCursor.recordedAt);
	if (!Number.isFinite(recordedMs)) {
		return false;
	}
	const days = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 30;
	return recordedMs <= (nowMs - (days * DAY_MS));
}

module.exports = {
	encodeOutcomeChangeCursor,
	isOutcomeChangeCursorExpired,
	parseOutcomeChangeCursor,
};
