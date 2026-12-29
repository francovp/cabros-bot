'use strict';

const {
	StrategyResearchCache,
	strategyResearchCache,
} = require('../../src/services/tradingview/strategyResearchCache');

describe('StrategyResearchCache', () => {
	let cache;

	beforeEach(() => {
		cache = new StrategyResearchCache();
	});

	it('returns null on cache miss', () => {
		expect(cache.get('non_existent_key')).toBeNull();
	});

	it('stores and retrieves cached data before expiration', () => {
		const key = cache.buildKey('compare_strategies', { symbol: 'BTCUSDT', exchange: 'BINANCE' });
		const payload = { best_strategy: 'rsi', win_rate: 0.65 };

		cache.set(key, payload, 10000);

		const retrieved = cache.get(key);
		expect(retrieved).toEqual(payload);
	});

	it('returns null when cached data expires', () => {
		const key = 'test_expired_key';
		cache.set(key, { foo: 'bar' }, -10); // Expired immediately

		expect(cache.get(key)).toBeNull();
	});

	it('generates consistent deterministic keys regardless of object key order', () => {
		const key1 = cache.buildKey('compare_strategies', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			interval: '1h',
			period: '1y',
		});

		const key2 = cache.buildKey('compare_strategies', {
			period: '1y',
			interval: '1h',
			exchange: 'BINANCE',
			symbol: 'BTCUSDT',
		});

		expect(key1).toBe(key2);
	});

	it('clears all cached entries', () => {
		cache.set('key1', { a: 1 }, 10000);
		cache.set('key2', { b: 2 }, 10000);
		expect(cache.size()).toBe(2);

		cache.clear();
		expect(cache.size()).toBe(0);
		expect(cache.get('key1')).toBeNull();
	});

	it('reclaims expired entries on writes and bounds live entries in insertion order', () => {
		jest.useFakeTimers();
		try {
			const bounded = new StrategyResearchCache({ maxEntries: 2 });
			bounded.set('expired', 1, 10);
			jest.advanceTimersByTime(11);
			bounded.set('a', 2);
			expect(bounded.cache.has('expired')).toBe(false);
			bounded.set('b', 3);
			bounded.set('c', 4);
			expect(bounded.get('a')).toBeNull();
			expect(bounded.get('b')).toBe(3);
			expect(bounded.get('c')).toBe(4);
			expect(bounded.metrics()).toEqual({ retained: 2, expired: 1, evicted: 1 });
		} finally {
			jest.useRealTimers();
		}
	});

	it('reclaims expired entries on writes without get or size sweeps across 1000 distinct keys', () => {
		jest.useFakeTimers();
		try {
			const bounded = new StrategyResearchCache();
			for (let i = 0; i < 1000; i += 1) {
				const key = bounded.buildKey('compare_strategies', {
					provider: 'native',
					symbol: 'BTCUSDT',
					initial_capital: 1000 + i,
				});
				bounded.set(key, { index: i }, 300000);
				expect(bounded.cache.size).toBeLessThanOrEqual(bounded.maxEntries);
				jest.advanceTimersByTime(301000);
			}
			expect(bounded.cache.size).toBe(1);
			expect(bounded.metrics()).toEqual({ retained: 1, expired: 999, evicted: 0 });
			expect(Object.keys(bounded.metrics()).sort()).toEqual(['evicted', 'expired', 'retained']);
		} finally {
			jest.useRealTimers();
		}
	});

	it('bounds a burst of distinct nonexpired keys and refreshes overwrites without evicting others', () => {
		jest.useFakeTimers();
		try {
			const bounded = new StrategyResearchCache({ maxEntries: 2 });
			bounded.set('k1', 1, 60000);
			bounded.set('k2', 2, 60000);
			bounded.set('k1', 10, 60000);
			expect(bounded.metrics()).toEqual({ retained: 2, expired: 0, evicted: 0 });
			bounded.set('k3', 3, 60000);
			expect(bounded.get('k2')).toBeNull();
			expect(bounded.get('k1')).toBe(10);
			expect(bounded.get('k3')).toBe(3);
			expect(bounded.metrics()).toEqual({ retained: 2, expired: 0, evicted: 1 });
		} finally {
			jest.useRealTimers();
		}
	});

	it('keeps keys isolated and rejects invalid capacity', () => {
		expect(() => new StrategyResearchCache({ maxEntries: 0 })).toThrow(RangeError);
		const native = cache.buildKey('compare', { provider: 'native', period: 10 });
		const mcp = cache.buildKey('compare', { provider: 'mcp', period: 10 });
		const other = cache.buildKey('compare', { provider: 'native', period: 20 });
		cache.set(native, 'native');
		cache.set(mcp, 'mcp');
		expect(cache.get(native)).toBe('native');
		expect(cache.get(mcp)).toBe('mcp');
		expect(cache.get(other)).toBeNull();
	});

	it('exports a default singleton instance', () => {
		expect(strategyResearchCache).toBeInstanceOf(StrategyResearchCache);
	});
});
