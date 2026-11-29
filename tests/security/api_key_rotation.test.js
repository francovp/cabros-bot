/* global saveEnv, restoreEnv */
const request = require('supertest');
const express = require('express');
const crypto = require('crypto');
const { validateApiKey, isValidApiKey, getAuthKeyStatus, _resetSlotUsageForTests } = require('../../src/lib/auth');
const { validateAdminAccess } = require('../../src/lib/adminAuth');

function buildApp() {
	const app = express();
	app.use(express.json());
	app.post('/protected', validateApiKey, (req, res) => {
		res.status(200).json({
			success: true,
			slot: req.apiKeySlot,
		});
	});
	return app;
}

describe('Security: API Key Rotation (GH-857)', () => {
	let savedEnv;

	beforeEach(() => {
		savedEnv = saveEnv();
		_resetSlotUsageForTests();
		delete process.env.ENABLE_API_KEY_ROTATION;
		delete process.env.WEBHOOK_API_KEY_PREVIOUS;
		delete process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT;
		delete process.env.WEBHOOK_API_KEY_NEXT;
	});

	afterEach(() => {
		restoreEnv(savedEnv);
	});

	describe('isValidApiKey with rotation disabled (default)', () => {
		beforeEach(() => {
			process.env.WEBHOOK_API_KEY = 'current-key';
		});

		it('accepts the active key only', async () => {
			const req = { headers: { 'x-api-key': 'current-key' } };
			expect(isValidApiKey(req)).toBe(true);
		});

		it('rejects other values when no rotation env is set', async () => {
			const req = { headers: { 'x-api-key': 'some-other-key' } };
			expect(isValidApiKey(req)).toBe(false);
		});
	});

	describe('isValidApiKey with rotation enabled', () => {
		beforeEach(() => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
		});

		it('accepts the active slot key', async () => {
			const req = { headers: { 'x-api-key': 'new-key' } };
			expect(isValidApiKey(req)).toBe(true);
		});

		it('accepts the previous slot key during overlap', async () => {
			const req = { headers: { 'x-api-key': 'old-key' } };
			expect(isValidApiKey(req)).toBe(true);
		});

		it('rejects unknown keys', async () => {
			const req = { headers: { 'x-api-key': 'attacker-key' } };
			expect(isValidApiKey(req)).toBe(false);
		});

		it('accepts the next slot key when configured', async () => {
			process.env.WEBHOOK_API_KEY_NEXT = 'next-key';
			const req = { headers: { 'x-api-key': 'next-key' } };
			expect(isValidApiKey(req)).toBe(true);
		});

		it('still rejects an attacker key with a NEXT slot configured', async () => {
			process.env.WEBHOOK_API_KEY_NEXT = 'next-key';
			const req = { headers: { 'x-api-key': 'attacker-key' } };
			expect(isValidApiKey(req)).toBe(false);
		});

		it('treats empty WEBHOOK_API_KEY_PREVIOUS as a no-op', async () => {
			process.env.WEBHOOK_API_KEY_PREVIOUS = '';
			const req = { headers: { 'x-api-key': 'old-key' } };
			expect(isValidApiKey(req)).toBe(false);
		});

		it('uses timingSafeEqual for every active slot check without short-circuiting', async () => {
			process.env.WEBHOOK_API_KEY_NEXT = 'next-key';
			const spy = jest.spyOn(crypto, 'timingSafeEqual');
			try {
				expect(isValidApiKey({ headers: { 'x-api-key': 'short' } })).toBe(false);
				expect(spy).toHaveBeenCalledTimes(3);
				spy.mockClear();
				expect(isValidApiKey({ headers: { 'x-api-key': 'new-key' } })).toBe(true);
				expect(spy).toHaveBeenCalledTimes(3);
			} finally {
				spy.mockRestore();
			}
		});
	});

	describe('isValidApiKey with expired previous slot', () => {
		beforeEach(() => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
		});

		it('rejects the previous key once the expiry timestamp is in the past', async () => {
			const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
			try {
				process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT = '2000-01-01T00:00:00.000Z';
				const req = { headers: { 'x-api-key': 'old-key' } };
				expect(isValidApiKey(req)).toBe(false);
				expect(isValidApiKey(req)).toBe(false);
				expect(infoSpy).toHaveBeenCalledTimes(1);
				expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('WEBHOOK_API_KEY_PREVIOUS has expired'));
			} finally {
				infoSpy.mockRestore();
			}
		});

		it('still accepts the previous key before its expiry timestamp', async () => {
			process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT = '2999-12-31T23:59:59.000Z';
			const req = { headers: { 'x-api-key': 'old-key' } };
			expect(isValidApiKey(req)).toBe(true);
		});

		it('warns once on malformed expiry timestamp and still accepts the previous key', async () => {
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT = 'not-a-date';
				const req = { headers: { 'x-api-key': 'old-key' } };
				expect(isValidApiKey(req)).toBe(true);
				expect(isValidApiKey(req)).toBe(true);
				expect(warnSpy).toHaveBeenCalledTimes(1);
				expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT'));
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

	describe('validateApiKey slot tagging', () => {
		beforeEach(() => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
		});

		it('tags the current slot and sets X-Cabros-Key-Slot header', async () => {
			const res = await request(buildApp())
				.post('/protected')
				.set('x-api-key', 'new-key')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body.slot).toBe('current');
			expect(res.headers['x-cabros-key-slot']).toBe('current');
		});

		it('tags the previous slot during rotation overlap', async () => {
			const res = await request(buildApp())
				.post('/protected')
				.set('x-api-key', 'old-key')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body.slot).toBe('previous');
			expect(res.headers['x-cabros-key-slot']).toBe('previous');
		});

		it('tags the next slot when configured', async () => {
			process.env.WEBHOOK_API_KEY_NEXT = 'next-key';
			const res = await request(buildApp())
				.post('/protected')
				.set('x-api-key', 'next-key')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body.slot).toBe('next');
			expect(res.headers['x-cabros-key-slot']).toBe('next');
		});

		it('does not set X-Cabros-Key-Slot when rotation is disabled', async () => {
			delete process.env.ENABLE_API_KEY_ROTATION;
			const res = await request(buildApp())
				.post('/protected')
				.set('x-api-key', 'new-key')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body.slot).toBe('current');
			expect(res.headers['x-cabros-key-slot']).toBeUndefined();
		});

		it('rejects expired previous slot with 403 even when the key string is correct', async () => {
			process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT = '2000-01-01T00:00:00.000Z';
			const res = await request(buildApp())
				.post('/protected')
				.set('x-api-key', 'old-key')
				.send({});

			expect(res.status).toBe(403);
		});

		it('prefers current slot when WEBHOOK_API_KEY and WEBHOOK_API_KEY_PREVIOUS match', async () => {
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'new-key';
			const res = await request(buildApp())
				.post('/protected')
				.set('x-api-key', 'new-key')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body.slot).toBe('current');
			expect(res.headers['x-cabros-key-slot']).toBe('current');
		});

		it('accepts pre-sunset query-param auth with rotation enabled and emits slot header', async () => {
			process.env.API_KEY_QUERY_SUNSET = '2099-12-31';
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const res = await request(buildApp())
					.post('/protected?api-key=old-key')
					.send({});

				expect(res.status).toBe(200);
				expect(res.body.slot).toBe('previous');
				expect(res.headers['x-cabros-key-slot']).toBe('previous');
				expect(getAuthKeyStatus().metrics.requestsBySlot.previous).toBe(1);
			} finally {
				warnSpy.mockRestore();
			}
		});

		it('does not increment requestsBySlot while rotation is disabled', async () => {
			delete process.env.ENABLE_API_KEY_ROTATION;
			await request(buildApp()).post('/protected').set('x-api-key', 'new-key').send({}).expect(200);
			expect(getAuthKeyStatus().metrics.requestsBySlot).toEqual({
				current: 0,
				previous: 0,
				next: 0,
			});
		});

		it('still rejects query-param auth after API_KEY_QUERY_SUNSET even with rotation enabled', async () => {
			process.env.API_KEY_QUERY_SUNSET = '2000-01-01';

			const res = await request(buildApp())
				.post('/protected?api-key=old-key')
				.send({});

			expect(res.status).toBe(401);
			expect(res.body.code).toBe('API_KEY_QUERY_REMOVED');
		});

		it('handles mixed-case X-API-Key header and omitted req.query in direct middleware calls', () => {
			const headers = {};
			const res = {
				statusCode: 200,
				setHeader(name, value) { headers[String(name).toLowerCase()] = value; },
				status(code) { this.statusCode = code; return this; },
				json(payload) { this.body = payload; return this; },
			};
			const next = jest.fn();
			const req = { headers: { 'X-API-Key': 'old-key' }, url: '/api/webhook/alert' };

			validateApiKey(req, res, next);

			expect(next).toHaveBeenCalledTimes(1);
			expect(req.apiKeySlot).toBe('previous');
			expect(headers['x-cabros-key-slot']).toBe('previous');
		});
	});

	describe('validateAdminAccess rotation interaction', () => {
		function createMockRes() {
			const headers = {};
			return {
				headers,
				statusCode: 200,
				body: null,
				setHeader(name, value) {
					headers[String(name).toLowerCase()] = value;
				},
				status(code) {
					this.statusCode = code;
					return this;
				},
				json(payload) {
					this.body = payload;
					return this;
				},
			};
		}

		it('applies slot tagging and metrics on Firebase-enabled admin fallback when ADMIN_API_KEY is unset', async () => {
			process.env.ENABLE_FIREBASE_ADMIN_AUTH = 'true';
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
			delete process.env.ADMIN_API_KEY;

			const req = { headers: { 'x-api-key': 'old-key' }, query: {}, url: '/api/status' };
			const res = createMockRes();
			const next = jest.fn();

			await validateAdminAccess(req, res, next);

			expect(next).toHaveBeenCalledTimes(1);
			expect(req.apiKeySlot).toBe('previous');
			expect(res.headers['x-cabros-key-slot']).toBe('previous');
			expect(getAuthKeyStatus().metrics.requestsBySlot.previous).toBe(1);
		});

		it('rejects rotated webhook slots on admin routes when dedicated ADMIN_API_KEY is configured', async () => {
			process.env.ENABLE_FIREBASE_ADMIN_AUTH = 'true';
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
			process.env.ADMIN_API_KEY = 'dedicated-admin-key';

			const rejectedReq = { headers: { 'x-api-key': 'old-key' }, query: {}, url: '/api/status' };
			const rejectedRes = createMockRes();
			const rejectedNext = jest.fn();
			await validateAdminAccess(rejectedReq, rejectedRes, rejectedNext);
			expect(rejectedNext).not.toHaveBeenCalled();
			expect(rejectedRes.statusCode).toBe(403);

			const adminReq = { headers: { 'x-api-key': 'dedicated-admin-key' }, query: {}, url: '/api/status' };
			const adminRes = createMockRes();
			const adminNext = jest.fn();
			await validateAdminAccess(adminReq, adminRes, adminNext);
			expect(adminNext).toHaveBeenCalledTimes(1);
			expect(adminRes.headers['x-cabros-key-slot']).toBeUndefined();
		});
	});

	describe('getAuthKeyStatus', () => {
		it('returns disabled state when ENABLE_API_KEY_ROTATION is unset', () => {
			process.env.WEBHOOK_API_KEY = 'current-key';
			const status = getAuthKeyStatus();
			expect(status.enabled).toBe(false);
			expect(status.configured).toBe(true);
			expect(status.slots).toEqual(['current']);
			expect(status.previousExpiresAt).toBeNull();
		});

		it('returns configured slots when rotation is enabled', () => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT = '2999-12-31T23:59:59.000Z';
			const status = getAuthKeyStatus();
			expect(status.enabled).toBe(true);
			expect(status.slots).toEqual(['current', 'previous']);
			expect(status.previousExpiresAt).toBe('2999-12-31T23:59:59.000Z');
		});

		it('includes next slot when configured', () => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_NEXT = 'next-key';
			const status = getAuthKeyStatus();
			expect(status.slots).toEqual(['current', 'next']);
		});

		it('omits previous slot when the previous value is empty', () => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = '   ';
			const status = getAuthKeyStatus();
			expect(status.slots).toEqual(['current']);
		});

		it('reports configured=false and empty slots when current key is unset or whitespace-only', () => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
			delete process.env.WEBHOOK_API_KEY;
			expect(getAuthKeyStatus()).toEqual(expect.objectContaining({
				enabled: true,
				configured: false,
				slots: [],
			}));
			expect(isValidApiKey({ headers: { 'x-api-key': 'old-key' } })).toBe(false);

			process.env.WEBHOOK_API_KEY = '   ';
			expect(getAuthKeyStatus().configured).toBe(false);
			expect(getAuthKeyStatus().slots).toEqual([]);
			expect(isValidApiKey({ headers: { 'x-api-key': 'old-key' } })).toBe(false);
		});

		it('tracks accepted request counts per slot in metrics.requestsBySlot', async () => {
			process.env.ENABLE_API_KEY_ROTATION = 'true';
			process.env.WEBHOOK_API_KEY = 'new-key';
			process.env.WEBHOOK_API_KEY_PREVIOUS = 'old-key';
			process.env.WEBHOOK_API_KEY_NEXT = 'next-key';

			const app = buildApp();
			await request(app).post('/protected').set('x-api-key', 'new-key').send({}).expect(200);
			await request(app).post('/protected').set('x-api-key', 'old-key').send({}).expect(200);
			await request(app).post('/protected').set('x-api-key', 'old-key').send({}).expect(200);
			await request(app).post('/protected').set('x-api-key', 'next-key').send({}).expect(200);
			await request(app).post('/protected').set('x-api-key', 'bad-key').send({}).expect(403);

			const status = getAuthKeyStatus();
			expect(status.metrics.requestsBySlot).toEqual({
				current: 1,
				previous: 2,
				next: 1,
			});
		});
	});
});
