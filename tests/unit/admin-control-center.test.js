'use strict';

const control = require('../../src/admin/admin-control-center');

describe('control center safety projections', () => {
	test('never describes a blocked or unavailable snapshot as open', () => {
		expect(control.pauseState({ effectiveState: 'open', blocked: true, unavailableReason: 'read_timeout' })).toEqual({ state: 'unavailable', reason: 'read_timeout' });
		expect(control.pauseState({ effectiveState: 'open', unavailable: true })).toEqual({ state: 'unavailable', reason: null });
		expect(control.pauseState({ effectiveState: 'open', blocked: false })).toEqual({ state: 'open', reason: null });
		expect(control.pauseState({})).toEqual({ state: 'unavailable', reason: null });
	});

	test('risk meters handle missing limits and threshold boundaries', () => {
		expect(control.riskMeter(8, 10)).toEqual({ percent: 80, tone: 'warning' });
		expect(control.riskMeter(11, 10)).toEqual({ percent: 100, tone: 'tripped' });
		expect(control.riskMeter(null, 10)).toEqual({ percent: null, tone: 'unknown' });
		expect(control.riskMeter(0, 0)).toEqual({ percent: null, tone: 'unknown' });
	});

	test('preserves exact balance strings and rejects malformed fields', () => {
		expect(control.balances({ balances: [{ asset: 'BTC', free: '12345678901234567890.00000001', locked: '0.00000000' }, { asset: 'ETH', free: 0.1, locked: '0' }] })).toEqual([{ asset: 'BTC', free: '12345678901234567890.00000001', locked: '0.00000000' }]);
	});
});

describe('control center interactions', () => {
	test('requires operator role and explicit confirmation before mutation', async () => {
		const request = jest.fn().mockResolvedValue({ success: true });
		const confirm = jest.fn().mockReturnValue(false);
		expect(await control.mutatePause({ role: 'admin.viewer', action: 'pause', reason: 'incident', confirm, request })).toBe(false);
		expect(confirm).not.toHaveBeenCalled();
		expect(await control.mutatePause({ role: 'admin.operator', action: 'pause', reason: 'incident', confirm, request })).toBe(false);
		expect(request).not.toHaveBeenCalled();
		confirm.mockReturnValue(true);
		expect(await control.mutatePause({ role: 'admin.operator', action: 'pause', reason: 'incident', confirm, request })).toBe(true);
		expect(request).toHaveBeenCalledWith('/api/trading/binance/pause', { reason: 'incident' });
	});

	test('event subscriptions refresh control state and detach cleanly', () => {
		const listeners = new Map();
		const subscribe = jest.fn((type, callback) => {
			listeners.set(type, callback);
			return () => listeners.delete(type);
		});
		const refresh = jest.fn();
		const outcome = jest.fn();
		const detach = control.subscribeEvents(subscribe, refresh, outcome);
		listeners.get('trading-control-changed')({});
		listeners.get('trading-auto-paused')({});
		listeners.get('auto-trade-outcome')({ status: 'unknown' });
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(outcome).toHaveBeenCalledWith({ status: 'unknown' });
		detach();
		expect(listeners.size).toBe(0);
	});
});

test('gate inspector keeps only known verdicts and reasons', () => {
	expect(control.gateDecision({ status: { verdict: 'would-submit', reason: 'ELIGIBLE', policyVersion: 'v1', decision: { sizingBasis: { symbol: 'BTCUSDT', side: 'BUY', notional: '12.00' }, deferredChecks: ['filters'] } } })).toMatchObject({ verdict: 'would-submit', reason: 'ELIGIBLE', policyVersion: 'v1', deferredChecks: ['filters'] });
	expect(control.gateDecision({ status: { verdict: 'approved', reason: 'unexpected' } })).toMatchObject({ verdict: 'unknown', reason: 'UNKNOWN' });
});
