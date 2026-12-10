'use strict';

const CURSOR_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeIsoTimestamp(value) {
	if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
		return null;
	}
	return new Date(value).toISOString();
}

function isValidFirestoreDocumentId(id) {
	if (typeof id !== 'string' || !id) {
		return false;
	}
	if (id === '.' || id === '..') {
		return false;
	}
	if (id.includes('/')) {
		return false;
	}
	if (/^__.*__$/.test(id)) {
		return false;
	}
	if (Buffer.byteLength(id, 'utf8') > 1500) {
		return false;
	}
	return true;
}

function hasValidSubsecondParts(seconds, nanoseconds) {
	return (
		Number.isInteger(seconds)
		&& seconds >= 0
		&& Number.isInteger(nanoseconds)
		&& nanoseconds >= 0
		&& nanoseconds < 1000000000
	);
}

function encodeOutcomeChangeCursor({
	recordedAt,
	recordedAtSeconds,
	recordedAtNanoseconds,
	id,
} = {}) {
	const normalizedRecordedAt = normalizeIsoTimestamp(recordedAt);
	const trimmedId = typeof id === 'string' ? id.trim() : '';
	if (!normalizedRecordedAt || !isValidFirestoreDocumentId(trimmedId)) {
		return null;
	}
	const payload = {
		v: CURSOR_VERSION,
		recordedAt: normalizedRecordedAt,
		id: trimmedId,
	};
	if (hasValidSubsecondParts(recordedAtSeconds, recordedAtNanoseconds)) {
		payload.s = recordedAtSeconds;
		payload.ns = recordedAtNanoseconds;
	}
	return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function parseOutcomeChangeCursor(rawCursor) {
	if (typeof rawCursor !== 'string' || !rawCursor.trim()) {
		return null;
	}
	try {
		const payload = JSON.parse(Buffer.from(rawCursor.trim(), 'base64url').toString('utf8'));
		const recordedAt = normalizeIsoTimestamp(payload && payload.recordedAt);
		const trimmedId = payload && typeof payload.id === 'string' ? payload.id.trim() : '';
		if (
			payload
			&& payload.v === CURSOR_VERSION
			&& recordedAt
			&& isValidFirestoreDocumentId(trimmedId)
		) {
			const hasS = payload.s !== undefined || payload.ns !== undefined;
			if (hasS && !hasValidSubsecondParts(payload.s, payload.ns)) {
				return null;
			}
			const parsed = {
				v: CURSOR_VERSION,
				recordedAt,
				id: trimmedId,
			};
			if (hasS) {
				parsed.recordedAtSeconds = payload.s;
				parsed.recordedAtNanoseconds = payload.ns;
			}
			return parsed;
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
