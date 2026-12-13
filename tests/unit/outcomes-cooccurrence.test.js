'use strict';

const {
	DEFAULT_COOCCURRENCE_WINDOW,
	DEFAULT_BUCKET_MINUTES,
	MAX_BUCKET_MINUTES,
	DEFAULT_MIN_SAMPLES,
	MAX_MIN_SAMPLES,
	DEFAULT_COOCCURRENCE_LIMIT,
	MAX_COOCCURRENCE_LIMIT,
	MAX_COOCCURRENCE_SCAN_DOCS,
	normalizeCooccurrenceOptions,
	buildOutcomesCooccurrenceFromDocs,
	queryOutcomesCooccurrence,
	buildSummaryCooccurrenceSection,
	clearCooccurrenceCache,
	getCooccurrenceCacheSize,
} = require('../../src/services/storage/outcomesCooccurrence');

function makeDoc({
	id,
	receivedAt,
	source,
	symbol = 'BTCUSDT',
	exchange = 'BINANCE',
	side = 'BUY',
	window = '1D',
	ret = 2.0,
	targetHit,
	stopHit,
	firstHit,
	status = 'evaluated',
	enriched,
	tokenUsage,
	sources,
} = {}) {
	const doc = {
		id,
		receivedAt,
		source,
		symbol,
		exchange,
		side,
		outcomes: status === null
			? {}
			: {
				[window]: {
					status,
					return: ret,
					...(targetHit !== undefined ? { targetHit } : {}),
					...(stopHit !== undefined ? { stopHit } : {}),
					...(firstHit !== undefined ? { firstHit } : {}),
				},
			},
	};
	if (enriched !== undefined) doc.enriched = enriched;
	if (tokenUsage !== undefined) doc.tokenUsage = tokenUsage;
	if (sources !== undefined) doc.sources = sources;
	return doc;
}

describe('outcomesCooccurrence (GH-829)', () => {
	const nowMs = Date.parse('2026-11-28T12:00:00.000Z');

	beforeEach(() => {
		clearCooccurrenceCache();
	});

	afterEach(() => {
		clearCooccurrenceCache();
	});

	describe('normalizeCooccurrenceOptions', () => {
		it('applies documented defaults when options are omitted', () => {
			const opts = normalizeCooccurrenceOptions({}, nowMs);
			expect(opts.window).toBe(DEFAULT_COOCCURRENCE_WINDOW);
			expect(opts.bucketMinutes).toBe(DEFAULT_BUCKET_MINUTES);
			expect(opts.minSamples).toBe(DEFAULT_MIN_SAMPLES);
			expect(opts.limit).toBe(DEFAULT_COOCCURRENCE_LIMIT);
			expect(opts.offset).toBe(0);
			expect(opts.source).toBeUndefined();
			expect(opts.enriched).toBeUndefined();
			expect(opts.parsedTo.toISOString()).toBe('2026-11-28T12:00:00.000Z');
			expect(opts.parsedFrom.toISOString()).toBe('2026-10-29T12:00:00.000Z');
		});

		it('rejects non-digit integers, explicit nulls, out-of-range values, and reversed/over-31d ranges', () => {
			expect(() => normalizeCooccurrenceOptions({ limit: '1e1' }, nowMs)).toThrow(/limit/);
			expect(() => normalizeCooccurrenceOptions({ limit: '0' }, nowMs)).toThrow(/limit/);
			expect(() => normalizeCooccurrenceOptions({ limit: '51' }, nowMs)).toThrow(/limit/);
			expect(() => normalizeCooccurrenceOptions({ limit: null }, nowMs)).toThrow(/limit/);
			expect(() => normalizeCooccurrenceOptions({ bucketMinutes: '0' }, nowMs)).toThrow(/bucketMinutes/);
			expect(() => normalizeCooccurrenceOptions({ bucketMinutes: '61' }, nowMs)).toThrow(/bucketMinutes/);
			expect(() => normalizeCooccurrenceOptions({ bucketMinutes: '5.5' }, nowMs)).toThrow(/bucketMinutes/);
			expect(() => normalizeCooccurrenceOptions({ bucketMinutes: null }, nowMs)).toThrow(/bucketMinutes/);
			expect(() => normalizeCooccurrenceOptions({ minSamples: '0' }, nowMs)).toThrow(/minSamples/);
			expect(() => normalizeCooccurrenceOptions({ minSamples: '1001' }, nowMs)).toThrow(/minSamples/);
			expect(() => normalizeCooccurrenceOptions({ minSamples: '1e2' }, nowMs)).toThrow(/minSamples/);
			expect(() => normalizeCooccurrenceOptions({ minSamples: null }, nowMs)).toThrow(/minSamples/);
			expect(() => normalizeCooccurrenceOptions({ offset: '-1' }, nowMs)).toThrow(/offset/);
			expect(() => normalizeCooccurrenceOptions({ offset: null }, nowMs)).toThrow(/offset/);
			expect(() => normalizeCooccurrenceOptions({ window: null }, nowMs)).toThrow(/window/);
			expect(() => normalizeCooccurrenceOptions({ window: '2D' }, nowMs)).toThrow(/window/);
			expect(() => normalizeCooccurrenceOptions({ enriched: 'maybe' }, nowMs)).toThrow(/enriched/);
			expect(() => normalizeCooccurrenceOptions({ enriched: null }, nowMs)).toThrow(/enriched/);
			expect(() => normalizeCooccurrenceOptions({ source: '' }, nowMs)).toThrow(/source/);
			expect(() => normalizeCooccurrenceOptions({ source: null }, nowMs)).toThrow(/source/);
			expect(() => normalizeCooccurrenceOptions({ from: null }, nowMs)).toThrow(/from/);
			expect(() => normalizeCooccurrenceOptions({ to: 'bad-date' }, nowMs)).toThrow(/to/);
			expect(() => normalizeCooccurrenceOptions({
				from: '2026-11-10T00:00:00.000Z',
				to: '2026-11-01T00:00:00.000Z',
			}, nowMs)).toThrow(/before or equal/);
			expect(() => normalizeCooccurrenceOptions({
				from: '2026-10-01T00:00:00.000Z',
				to: '2026-11-05T00:00:00.000Z',
			}, nowMs)).toThrow(/31 days/);
		});

		it('normalizes window case-insensitively and parses boolean enriched tokens', () => {
			const opts = normalizeCooccurrenceOptions({
				window: '1d',
				bucketMinutes: String(MAX_BUCKET_MINUTES),
				minSamples: String(MAX_MIN_SAMPLES),
				limit: String(MAX_COOCCURRENCE_LIMIT),
				offset: '5',
				source: ' Webhook-Alert ',
				enriched: 'TRUE',
				symbol: 'BINANCE:btcusdt',
			}, nowMs);
			expect(opts.window).toBe('1D');
			expect(opts.bucketMinutes).toBe(60);
			expect(opts.minSamples).toBe(1000);
			expect(opts.limit).toBe(50);
			expect(opts.offset).toBe(5);
			expect(opts.source).toBe('webhook-alert');
			expect(opts.enriched).toBe(true);
			expect(opts.symbol).toBe('BTCUSDT');
			expect(opts.exchange).toBe('BINANCE');
		});
	});

	describe('buildOutcomesCooccurrenceFromDocs', () => {
		it('returns cooccurrence: [] for empty window without throwing', () => {
			const opts = normalizeCooccurrenceOptions({}, nowMs);
			const result = buildOutcomesCooccurrenceFromDocs([], opts, 'req-empty');
			expect(result).toEqual(expect.objectContaining({
				success: true,
				window: '1D',
				bucketMinutes: 5,
				minSamplesApplied: 20,
				overallHitRate: null,
				cooccurrence: [],
				excludedBelowThreshold: 0,
				pagination: {
					limit: 10,
					offset: 0,
					totalPairs: 0,
					returnedPairs: 0,
					hasMore: false,
					nextOffset: null,
				},
				coverage: expect.objectContaining({
					scannedDocs: 0,
					maxScanDocs: MAX_COOCCURRENCE_SCAN_DOCS,
					truncatedByScanLimit: false,
				}),
				requestId: 'req-empty',
			}));
		});

		it('computes alignedCount, contradictedCount, agreementRate, hitRates, and lift accurately', () => {
			// Build 6 evaluated docs:
			// Bucket 1 (10:00-10:05): webhook BUY (win), scanner BUY (win) => aligned win
			// Bucket 2 (10:05-10:10): webhook BUY (win), scanner BUY (win) => aligned win
			// Bucket 3 (10:10-10:15): webhook BUY (loss), scanner SELL (loss) => contradicted loss
			// Plus 2 standalone news-monitor losses so overallHitRate = 4 / 8 = 0.5
			// hitRateWhenAligned = 1.0, overallHitRate = 0.5 => lift = 2.0
			const docs = [
				makeDoc({ id: '1', receivedAt: '2026-11-28T10:01:00.000Z', source: 'webhook-alert', side: 'BUY', ret: 3 }),
				makeDoc({ id: '2', receivedAt: '2026-11-28T10:04:00.000Z', source: 'market-scanner', side: 'BUY', ret: 2 }),
				makeDoc({ id: '3', receivedAt: '2026-11-28T10:06:00.000Z', source: 'webhook-alert', side: 'BUY', ret: 1.5 }),
				makeDoc({ id: '4', receivedAt: '2026-11-28T10:09:00.000Z', source: 'market-scanner', side: 'BUY', ret: 1.2 }),
				makeDoc({ id: '5', receivedAt: '2026-11-28T10:11:00.000Z', source: 'webhook-alert', side: 'BUY', ret: -1.5 }),
				makeDoc({ id: '6', receivedAt: '2026-11-28T10:12:00.000Z', source: 'market-scanner', side: 'SELL', ret: -2.0 }),
				makeDoc({ id: '7', receivedAt: '2026-11-28T11:01:00.000Z', source: 'news-monitor', side: 'SELL', ret: -1.0 }),
				makeDoc({ id: '8', receivedAt: '2026-11-28T11:11:00.000Z', source: 'news-monitor', side: 'BUY', ret: -1.0 }),
			];

			const opts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				bucketMinutes: '5',
				minSamples: '2',
			}, nowMs);

			const res = buildOutcomesCooccurrenceFromDocs(docs, opts, 'req-math');
			expect(res.overallHitRate).toBe(0.5);
			expect(res.cooccurrence).toHaveLength(1);
			expect(res.cooccurrence[0]).toEqual({
				sourceA: 'market-scanner',
				sourceB: 'webhook-alert',
				pair: 'market-scanner + webhook-alert',
				alignedCount: 2,
				contradictedCount: 1,
				sampleCount: 3,
				agreementRate: 0.6667,
				alignedEvaluatedCount: 2,
				contradictedEvaluatedCount: 1,
				hitRateWhenAligned: 1,
				hitRateWhenContradicted: 0,
				overallHitRate: 0.5,
				lift: 2,
			});
		});

		it('suppresses single-sample pairs under default minSamples=20', () => {
			const docs = [
				makeDoc({ id: '1', receivedAt: '2026-11-28T10:01:00.000Z', source: 'webhook-alert', side: 'BUY', ret: 5 }),
				makeDoc({ id: '2', receivedAt: '2026-11-28T10:02:00.000Z', source: 'market-scanner', side: 'BUY', ret: 5 }),
			];
			const opts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
			}, nowMs);

			const res = buildOutcomesCooccurrenceFromDocs(docs, opts);
			expect(res.minSamplesApplied).toBe(20);
			expect(res.cooccurrence).toEqual([]);
			expect(res.excludedBelowThreshold).toBe(1);
		});

		it('respects bucket boundaries, separate symbols/exchanges, and deduplicates same-source bursts per bucket', () => {
			const docs = [
				// 10:04:59.999 vs 10:05:00.000 cross the 5m boundary -> NO co-occurrence
				makeDoc({ id: 'b1', receivedAt: '2026-11-28T10:04:59.999Z', source: 'webhook-alert', symbol: 'BTCUSDT', side: 'BUY', ret: 2 }),
				makeDoc({ id: 'b2', receivedAt: '2026-11-28T10:05:00.000Z', source: 'market-scanner', symbol: 'BTCUSDT', side: 'BUY', ret: 2 }),
				// Same timestamp, different symbols -> NO co-occurrence
				makeDoc({ id: 's1', receivedAt: '2026-11-28T10:21:00.000Z', source: 'webhook-alert', symbol: 'ETHUSDT', side: 'BUY', ret: 2 }),
				makeDoc({ id: 's2', receivedAt: '2026-11-28T10:22:00.000Z', source: 'market-scanner', symbol: 'SOLUSDT', side: 'BUY', ret: 2 }),
				// Same bucket, same symbol, burst of 3 scanner alerts + 1 webhook alert => counts as 1 sample, not 3
				makeDoc({ id: 'm1', receivedAt: '2026-11-28T10:31:00.000Z', source: 'market-scanner', symbol: 'AVAXUSDT', side: 'BUY', ret: 1 }),
				makeDoc({ id: 'm2', receivedAt: '2026-11-28T10:32:00.000Z', source: 'market-scanner', symbol: 'AVAXUSDT', side: 'BUY', ret: 1 }),
				makeDoc({ id: 'm3', receivedAt: '2026-11-28T10:33:00.000Z', source: 'market-scanner', symbol: 'AVAXUSDT', side: 'BUY', ret: 1 }),
				makeDoc({ id: 'w1', receivedAt: '2026-11-28T10:34:00.000Z', source: 'webhook-alert', symbol: 'AVAXUSDT', side: 'BUY', ret: 1 }),
			];

			const opts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				bucketMinutes: '5',
				minSamples: '1',
			}, nowMs);

			const res = buildOutcomesCooccurrenceFromDocs(docs, opts);
			expect(res.cooccurrence).toHaveLength(1);
			expect(res.cooccurrence[0].sampleCount).toBe(1);
			expect(res.cooccurrence[0].alignedCount).toBe(1);

			// Expanding bucketMinutes to 15 merges 10:04:59 and 10:05:00 into 10:00..10:15!
			const opts15 = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				bucketMinutes: '15',
				minSamples: '1',
			}, nowMs);
			const res15 = buildOutcomesCooccurrenceFromDocs(docs, opts15);
			expect(res15.cooccurrence[0].sampleCount).toBe(2);
		});

		it('orders pairs by lift descending and applies source, enriched, and pagination filters', () => {
			// Pair 1: news-monitor + webhook-alert -> 2 aligned wins (hitRate 1.0)
			// Pair 2: expanded-analysis + market-scanner -> 2 aligned losses (hitRate 0.0)
			// Overall hitRate = 0.5 -> Pair 1 lift = 2.0, Pair 2 lift = 0.0
			const docs = [
				makeDoc({ id: 'p1a', receivedAt: '2026-11-28T10:01:00.000Z', source: 'news-monitor', side: 'BUY', ret: 2, enriched: true }),
				makeDoc({ id: 'p1b', receivedAt: '2026-11-28T10:02:00.000Z', source: 'webhook-alert', side: 'BUY', ret: 2, tokenUsage: { totalTokens: 10 } }),
				makeDoc({ id: 'p1c', receivedAt: '2026-11-28T10:11:00.000Z', source: 'news-monitor', side: 'BUY', ret: 2, enriched: true }),
				makeDoc({ id: 'p1d', receivedAt: '2026-11-28T10:12:00.000Z', source: 'webhook-alert', side: 'BUY', ret: 2, enriched: true }),

				makeDoc({ id: 'p2a', receivedAt: '2026-11-28T10:21:00.000Z', source: 'expanded-analysis', side: 'SELL', ret: -2, enriched: false }),
				makeDoc({ id: 'p2b', receivedAt: '2026-11-28T10:22:00.000Z', source: 'market-scanner', side: 'SELL', ret: -2, enriched: false }),
				makeDoc({ id: 'p2c', receivedAt: '2026-11-28T10:31:00.000Z', source: 'expanded-analysis', side: 'SELL', ret: -2, enriched: false }),
				makeDoc({ id: 'p2d', receivedAt: '2026-11-28T10:32:00.000Z', source: 'market-scanner', side: 'SELL', ret: -2, enriched: false }),
			];

			const baseOpts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				minSamples: '2',
			}, nowMs);
			const all = buildOutcomesCooccurrenceFromDocs(docs, baseOpts);
			expect(all.cooccurrence.map((p) => p.pair)).toEqual([
				'news-monitor + webhook-alert',
				'expanded-analysis + market-scanner',
			]);
			expect(all.cooccurrence[0].lift).toBe(2);
			expect(all.cooccurrence[1].lift).toBe(0);

			// Source filter retains pairs involving webhook-alert and does not count unrelated below-threshold pairs
			const docsWithUnrelatedSingle = [
				...docs,
				makeDoc({ id: 'u1', receivedAt: '2026-11-28T11:41:00.000Z', source: 'alpha-src', side: 'BUY', ret: 2 }),
				makeDoc({ id: 'u2', receivedAt: '2026-11-28T11:42:00.000Z', source: 'beta-src', side: 'BUY', ret: 2 }),
				// Out-of-range losing doc must not skew overallHitRate
				makeDoc({ id: 'old1', receivedAt: '2026-11-27T10:00:00.000Z', source: 'alpha-src', side: 'BUY', ret: -5 }),
			];
			const sourceOpts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				minSamples: '2',
				source: 'webhook-alert',
			}, nowMs);
			const bySource = buildOutcomesCooccurrenceFromDocs(docsWithUnrelatedSingle, sourceOpts);
			expect(bySource.cooccurrence.map((p) => p.pair)).toEqual(['news-monitor + webhook-alert']);
			expect(bySource.excludedBelowThreshold).toBe(0);
			expect(bySource.overallHitRate).toBe(0.6);

			// Enriched filter
			const enrichedOpts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				minSamples: '2',
				enriched: 'false',
			}, nowMs);
			const nonEnriched = buildOutcomesCooccurrenceFromDocs(docs, enrichedOpts);
			expect(nonEnriched.cooccurrence.map((p) => p.pair)).toEqual(['expanded-analysis + market-scanner']);

			// Pagination limit + offset
			const pagedOpts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				minSamples: '2',
				limit: '1',
				offset: '1',
			}, nowMs);
			const paged = buildOutcomesCooccurrenceFromDocs(docs, pagedOpts);
			expect(paged.cooccurrence).toHaveLength(1);
			expect(paged.cooccurrence[0].pair).toBe('expanded-analysis + market-scanner');
			expect(paged.pagination).toEqual({
				limit: 1,
				offset: 1,
				totalPairs: 2,
				returnedPairs: 1,
				hasMore: false,
				nextOffset: null,
			});
		});
	});

	describe('queryOutcomesCooccurrence memoization', () => {
		it('memoizes responses for 60s keyed by normalized options and resets requestId cleanly', async () => {
			const fetchDocs = jest.fn(async () => [
				makeDoc({ id: '1', receivedAt: '2026-11-28T10:01:00.000Z', source: 'webhook-alert', side: 'BUY', ret: 2 }),
				makeDoc({ id: '2', receivedAt: '2026-11-28T10:02:00.000Z', source: 'market-scanner', side: 'BUY', ret: 2 }),
			]);

			const res1 = await queryOutcomesCooccurrence(
				{ minSamples: 1, requestId: 'req-1' },
				{ fetchDocs, nowMs },
			);
			const res2 = await queryOutcomesCooccurrence(
				{ minSamples: 1, requestId: 'req-2' },
				{ fetchDocs, nowMs: nowMs + 10000 },
			);

			expect(fetchDocs).toHaveBeenCalledTimes(1);
			expect(getCooccurrenceCacheSize()).toBe(1);
			expect(res1.requestId).toBe('req-1');
			expect(res2.requestId).toBe('req-2');

			// Cache expires after 60s
			await queryOutcomesCooccurrence(
				{ minSamples: 1, requestId: 'req-3' },
				{ fetchDocs, nowMs: nowMs + 61000 },
			);
			expect(fetchDocs).toHaveBeenCalledTimes(2);
		});

		it('evicts oldest entry when cache reaches 128-entry cap', async () => {
			const fetchDocs = jest.fn(async () => []);
			for (let i = 1; i <= 129; i += 1) {
				await queryOutcomesCooccurrence({ minSamples: i }, { fetchDocs, nowMs });
			}
			expect(getCooccurrenceCacheSize()).toBe(128);
			// First entry (minSamples: 1) was evicted; minSamples: 2 remains cached
			await queryOutcomesCooccurrence({ minSamples: 2 }, { fetchDocs, nowMs: nowMs + 1000 });
			expect(fetchDocs).toHaveBeenCalledTimes(129);
			await queryOutcomesCooccurrence({ minSamples: 1 }, { fetchDocs, nowMs: nowMs + 1000 });
			expect(fetchDocs).toHaveBeenCalledTimes(130);
		});
	});

	describe('edge cases and summary clamping', () => {
		it('skips same-source self-contradictory signals inside a single bucket and warns on 1000-doc scan cap', () => {
			const docs = [
				makeDoc({ id: 'mix1', receivedAt: '2026-11-28T10:01:00.000Z', source: 'webhook-alert', side: 'BUY', ret: 1 }),
				makeDoc({ id: 'mix2', receivedAt: '2026-11-28T10:02:00.000Z', source: 'webhook-alert', side: 'SELL', ret: -1 }),
				makeDoc({ id: 'other', receivedAt: '2026-11-28T10:03:00.000Z', source: 'market-scanner', side: 'BUY', ret: 1 }),
			];
			const opts = normalizeCooccurrenceOptions({
				from: '2026-11-28T09:00:00.000Z',
				to: '2026-11-28T12:00:00.000Z',
				minSamples: 1,
			}, nowMs);
			const res = buildOutcomesCooccurrenceFromDocs(docs, opts);
			expect(res.cooccurrence).toEqual([]);

			const thousandDocs = Array.from({ length: MAX_COOCCURRENCE_SCAN_DOCS }, (_, idx) => makeDoc({
				id: `cap-${idx}`,
				receivedAt: '2026-11-28T10:01:00.000Z',
				source: 'solo',
				symbol: `SYM${idx}USDT`,
				side: 'BUY',
				ret: 1,
			}));
			const capped = buildOutcomesCooccurrenceFromDocs(thousandDocs, opts);
			expect(capped.coverage.truncatedByScanLimit).toBe(true);
			expect(capped.warnings[0]).toContain('1000-document cap');
		});

		it('clamps buildSummaryCooccurrenceSection ranges wider than 31 days and excludes older docs', () => {
			const docs = [];
			for (let i = 0; i < 20; i += 1) {
				const ts = new Date(nowMs - (i + 1) * 60 * 60 * 1000).toISOString();
				docs.push(makeDoc({ id: `in-a-${i}`, receivedAt: ts, source: 'webhook-alert', side: 'BUY', window: '1h', ret: 2 }));
				docs.push(makeDoc({ id: `in-b-${i}`, receivedAt: ts, source: 'market-scanner', side: 'BUY', window: '1h', ret: 2 }));
			}
			// 45 days old -> outside trailing 31-day summary slice
			docs.push(makeDoc({
				id: 'old-out',
				receivedAt: new Date(nowMs - 45 * 24 * 60 * 60 * 1000).toISOString(),
				source: 'solo-old',
				symbol: 'OLDUSDT',
				side: 'BUY',
				window: '1h',
				ret: -5,
			}));

			const summaryCooc = buildSummaryCooccurrenceSection(docs, {
				window: '1h',
				parsedFrom: new Date(nowMs - 60 * 24 * 60 * 60 * 1000),
				parsedTo: new Date(nowMs),
			});
			expect(summaryCooc.window).toBe('1h');
			expect(summaryCooc.overallHitRate).toBe(1);
			expect(summaryCooc.topPairs).toHaveLength(1);
			expect(summaryCooc.topPairs[0].lift).toBe(1);
		});
	});
});
