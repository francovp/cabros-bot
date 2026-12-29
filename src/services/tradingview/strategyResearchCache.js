'use strict';

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

class StrategyResearchCache {
	constructor({ maxEntries = 256 } = {}) {
		if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError('maxEntries must be a positive integer');
		this.maxEntries = maxEntries;
		this.cache = new Map();
		this.expired = 0;
		this.evicted = 0;
	}

	buildKey(toolName, params = {}) {
		const sortedEntries = Object.entries(params)
			.filter(([, v]) => v !== undefined && v !== null)
			.sort(([k1], [k2]) => k1.localeCompare(k2));

		const paramString = sortedEntries
			.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
			.join('&');

		return `${toolName}:${paramString}`;
	}

	get(key) {
		if (!this.cache.has(key)) {
			return null;
		}

		const entry = this.cache.get(key);
		if (Date.now() > entry.expiresAt) {
			this.cache.delete(key);
			this.expired = Math.min(Number.MAX_SAFE_INTEGER, this.expired + 1);
			return null;
		}

		return entry.data;
	}

	set(key, data, ttlMs = DEFAULT_CACHE_TTL_MS) {
		const now = Date.now();
		for (const [cachedKey, entry] of this.cache) {
			if (now > entry.expiresAt) {
				this.cache.delete(cachedKey);
				this.expired = Math.min(Number.MAX_SAFE_INTEGER, this.expired + 1);
			}
		}
		this.cache.delete(key);
		if (this.cache.size >= this.maxEntries) {
			this.cache.delete(this.cache.keys().next().value);
			this.evicted = Math.min(Number.MAX_SAFE_INTEGER, this.evicted + 1);
		}
		this.cache.set(key, { data, expiresAt: now + ttlMs });
	}

	metrics() {
		return { retained: this.cache.size, expired: this.expired, evicted: this.evicted };
	}

	delete(key) {
		this.cache.delete(key);
	}

	clear() {
		this.cache.clear();
	}

	size() {
		const now = Date.now();
		let count = 0;
		for (const [key, entry] of this.cache.entries()) {
			if (now > entry.expiresAt) {
				this.cache.delete(key);
				this.expired = Math.min(Number.MAX_SAFE_INTEGER, this.expired + 1);
			} else {
				count += 1;
			}
		}
		return count;
	}
}

const strategyResearchCache = new StrategyResearchCache();

module.exports = {
	StrategyResearchCache,
	strategyResearchCache,
	DEFAULT_CACHE_TTL_MS,
};
