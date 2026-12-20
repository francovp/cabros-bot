'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
	buildUtBotCoverageReport,
	formatCoverageReportMarkdown,
	normalizeUtcCloseTime,
	CoverageReportError,
} = require('../../src/services/utBot/utBotCoverageReport');

const CLI_PATH = path.resolve(__dirname, '../../scripts/report-ut-bot-coverage.js');

describe('utBotCoverageReport (#1626)', () => {
	describe('normalizeUtcCloseTime', () => {
		test('normalizes UTC ISO strings and epoch ms integers', () => {
			expect(normalizeUtcCloseTime('2026-12-01T00:59:59.999Z')).toBe('2026-12-01T00:59:59.999Z');
			expect(normalizeUtcCloseTime('2026-12-01T03:59:59.999+03:00')).toBe('2026-12-01T00:59:59.999Z');
			expect(normalizeUtcCloseTime(Date.UTC(2026, 11, 1, 0, 59, 59, 999))).toBe('2026-12-01T00:59:59.999Z');
		});

		test('rejects ambiguous local timestamps and invalid values', () => {
			expect(normalizeUtcCloseTime('2026-12-01T00:59:59')).toBeNull();
			expect(normalizeUtcCloseTime('not-a-date')).toBeNull();
			expect(normalizeUtcCloseTime(123.45)).toBeNull();
			expect(normalizeUtcCloseTime(-100)).toBeNull();
		});
	});

	test('distinguishes no-cross with expired window, cross with accepted unfilled, actual fill, overlap block, and missing data', () => {
		const events = [
			// 1) 1h close: comparator no_cross + executor skipped/window_expired (issue reproduction)
			{
				layer: 'comparator',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T00:59:59.999Z',
				state: 'no_cross',
			},
			{
				layer: 'executor',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T00:59:59.999Z',
				state: 'skipped',
				reason: 'window_expired',
			},
			// 2) 1h close: comparator UT Long + executor submitted + order accepted but NOT filled
			{
				layer: 'comparator',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T01:59:59.999Z',
				state: 'cross',
				direction: 'long',
				signalId: 'utbot:binance-spot:BTCUSDT:1h:sig-2:long',
			},
			{
				layer: 'executor',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T01:59:59.999Z',
				state: 'submitted',
				clientOrderId: 'cli-unfilled-1',
			},
			{
				layer: 'order',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T01:59:59.999Z',
				state: 'NEW',
				orderStatus: 'NEW',
				clientOrderId: 'cli-unfilled-1',
			},
			// 3) 1h close: overlap — comparator cross + executor blocked by shared slot
			{
				layer: 'comparator',
				symbol: 'ETHUSDT',
				interval: '1h',
				closeTime: '2026-12-01T01:59:59.999Z',
				state: 'cross',
				direction: 'short',
			},
			{
				layer: 'executor',
				symbol: 'ETHUSDT',
				interval: '1h',
				closeTime: '2026-12-01T01:59:59.999Z',
				state: 'blocked',
				reason: 'shared_slot_blocked',
			},
			// 4) 4h close: missing candle data
			{
				layer: 'comparator',
				symbol: 'BTCUSDT',
				interval: '4h',
				closeTime: '2026-12-01T03:59:59.999Z',
				state: 'missing_data',
				reason: 'gap',
			},
			// 5) 4h close: comparator cross + executor submitted + confirmed actual fill
			{
				layer: 'comparator',
				symbol: 'SOLUSDT',
				interval: '4h',
				closeTime: '2026-12-01T07:59:59.999Z',
				state: 'cross',
				direction: 'long',
			},
			{
				layer: 'executor',
				symbol: 'SOLUSDT',
				interval: '4h',
				closeTime: '2026-12-01T07:59:59.999Z',
				state: 'submitted',
				clientOrderId: 'cli-fill-1',
			},
			{
				layer: 'order',
				symbol: 'SOLUSDT',
				interval: '4h',
				closeTime: '2026-12-01T07:59:59.999Z',
				state: 'filled',
				orderStatus: 'FILLED',
				clientOrderId: 'cli-fill-1',
				filledQty: '1.5',
				avgPrice: '150.25',
				commissionQuote: 0.225,
				tradeIds: ['t-1001'],
			},
		];

		const input = {
			events,
			expectedCandlesByInterval: { '1h': 4, '4h': 2 },
		};
		const snapshotBefore = JSON.stringify(input);
		const report = buildUtBotCoverageReport(input);

		// Read-only: input is never mutated
		expect(JSON.stringify(input)).toBe(snapshotBefore);

		expect(report.mode).toBe('offline_read_only');
		expect(report.inputStats).toEqual({
			receivedEvents: 11,
			validEvents: 11,
			invalidEvents: 0,
			deduplicatedExactEvents: 0,
			uniqueCandles: 5,
			conflictCount: 0,
		});

		const rowByKey = new Map(report.rows.map((r) => [r.key, r]));

		// Expired window + no_cross stays separated
		const expiredRow = rowByKey.get('BTCUSDT|1h|2026-12-01T00:59:59.999Z');
		expect(expiredRow.coverage.comparatorState).toBe('no_cross');
		expect(expiredRow.coverage.executorState).toBe('skipped');
		expect(expiredRow.observations.executor.reason).toBe('window_expired');
		expect(expiredRow.coverage.orderState).toBe('unobserved');
		expect(expiredRow.coverage.confirmedTrade).toBe(false);
		expect(expiredRow.coverage.retryEligibility).toBe('unknown');

		// Accepted / unfilled is NOT a confirmed fill
		const unfilledRow = rowByKey.get('BTCUSDT|1h|2026-12-01T01:59:59.999Z');
		expect(unfilledRow.coverage.comparatorState).toBe('cross');
		expect(unfilledRow.observations.comparator.direction).toBe('long');
		expect(unfilledRow.coverage.executorState).toBe('submitted');
		expect(unfilledRow.coverage.orderState).toBe('submitted_unfilled');
		expect(unfilledRow.coverage.confirmedTrade).toBe(false);

		// Overlap blocked row keeps cross separate from shared_slot_blocked
		const overlapRow = rowByKey.get('ETHUSDT|1h|2026-12-01T01:59:59.999Z');
		expect(overlapRow.coverage.comparatorState).toBe('cross');
		expect(overlapRow.coverage.executorState).toBe('blocked');
		expect(overlapRow.observations.executor.reason).toBe('shared_slot_blocked');
		expect(overlapRow.coverage.confirmedTrade).toBe(false);

		// Missing data row
		const missingRow = rowByKey.get('BTCUSDT|4h|2026-12-01T03:59:59.999Z');
		expect(missingRow.coverage.comparatorState).toBe('missing_data');
		expect(missingRow.observations.comparator.reason).toBe('gap');

		// Actual fill row
		const fillRow = rowByKey.get('SOLUSDT|4h|2026-12-01T07:59:59.999Z');
		expect(fillRow.coverage.orderState).toBe('filled');
		expect(fillRow.coverage.confirmedTrade).toBe(true);

		// 1h vs 4h denominators
		expect(report.byInterval['1h'].denominators).toEqual({
			totalCandles: 3,
			expectedCandles: 4,
			comparatorEvaluated: 3,
			comparatorCrosses: 2,
			executorSubmitted: 1,
			ordersWithSubmitOrFillState: 1,
		});
		expect(report.byInterval['1h'].coverageRates).toEqual({
			comparatorEvaluationRate: 1,
			comparatorVsExpectedRate: 0.75,
			executorCoverageOfCrosses: 1,
			fillConfirmationRateOfOrders: 0,
		});
		expect(report.byInterval['1h'].executor.skipOrBlockReasons).toEqual({
			window_expired: 1,
			shared_slot_blocked: 1,
		});

		expect(report.byInterval['4h'].denominators).toEqual({
			totalCandles: 2,
			expectedCandles: 2,
			comparatorEvaluated: 1,
			comparatorCrosses: 1,
			executorSubmitted: 1,
			ordersWithSubmitOrFillState: 1,
		});
		expect(report.byInterval['4h'].coverageRates).toEqual({
			comparatorEvaluationRate: 0.5,
			comparatorVsExpectedRate: 0.5,
			executorCoverageOfCrosses: 1,
			fillConfirmationRateOfOrders: 1,
		});

		// Actual fills summary
		expect(report.actualFills.kind).toBe('actual_spot_demo_fills');
		expect(report.actualFills.isSimulated).toBe(false);
		expect(report.actualFills.filledCount).toBe(1);
		expect(report.actualFills.submittedUnfilledCount).toBe(1);
		expect(report.actualFills.confirmedTradeCount).toBe(1);
		expect(report.actualFills.fills[0].tradeIds).toEqual(['t-1001']);
	});

	test('treats missing/unestablished states as unknown and refuses fabricated fills', () => {
		const report = buildUtBotCoverageReport({
			events: [
				// Executor submitted but no order status log -> orderState is unobserved, not no_fill
				{
					layer: 'executor',
					symbol: 'BTCUSDT',
					interval: '1h',
					closeTime: '2026-12-01T02:59:59.999Z',
					state: 'submitted',
				},
				// Order claims "filled" without any filledQty/tradeId evidence -> downgraded to unknown
				{
					layer: 'order',
					symbol: 'ETHUSDT',
					interval: '1h',
					closeTime: '2026-12-01T02:59:59.999Z',
					state: 'filled',
				},
			],
		});

		const btcRow = report.rows.find((r) => r.symbol === 'BTCUSDT');
		expect(btcRow.coverage.comparatorState).toBe('unobserved');
		expect(btcRow.coverage.orderState).toBe('unobserved');
		expect(btcRow.coverage.confirmedTrade).toBe(false);
		expect(btcRow.coverage.retryEligibility).toBe('unknown');

		const ethRow = report.rows.find((r) => r.symbol === 'ETHUSDT');
		expect(ethRow.coverage.orderState).toBe('unknown');
		expect(ethRow.observations.order.reason).toBe('missing_fill_evidence');
		expect(ethRow.coverage.confirmedTrade).toBe(false);
		expect(report.actualFills.confirmedTradeCount).toBe(0);
	});

	test('deduplicates exact duplicates and reports or rejects conflicting duplicates', () => {
		const exactDupEvents = [
			{
				layer: 'comparator',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T00:59:59.999Z',
				state: 'no_cross',
			},
			{
				layer: 'comparator',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T00:59:59.999Z',
				state: 'no_cross',
			},
		];
		const deduped = buildUtBotCoverageReport({ events: exactDupEvents });
		expect(deduped.inputStats.deduplicatedExactEvents).toBe(1);
		expect(deduped.inputStats.conflictCount).toBe(0);

		const conflictingEvents = [
			{
				layer: 'comparator',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T00:59:59.999Z',
				state: 'no_cross',
				eventId: 'ev-1',
			},
			{
				layer: 'comparator',
				symbol: 'BTCUSDT',
				interval: '1h',
				closeTime: '2026-12-01T00:59:59.999Z',
				state: 'cross',
				direction: 'long',
				eventId: 'ev-2',
			},
		];

		const reported = buildUtBotCoverageReport({ events: conflictingEvents }, { conflictMode: 'report' });
		expect(reported.inputStats.conflictCount).toBe(1);
		expect(reported.rows[0].coverage.comparatorState).toBe('conflict');
		expect(reported.rows[0].coverage.hasConflict).toBe(true);
		expect(reported.conflicts[0].observations).toHaveLength(2);
		expect(reported.byInterval['1h'].comparator.conflict).toBe(1);

		expect(() => buildUtBotCoverageReport({ events: conflictingEvents }, { conflictMode: 'reject' }))
			.toThrow(CoverageReportError);
	});

	test('separates simulated next-open +4h/+24h outcomes from actual fills with explicit cost assumptions and unavailable horizons', () => {
		const report = buildUtBotCoverageReport({
			costAssumptions: { feeBps: 10, slippageBps: 5, note: 'round-trip estimate' },
			events: [
				{
					layer: 'comparator',
					symbol: 'BTCUSDT',
					interval: '1h',
					closeTime: '2026-12-01T00:59:59.999Z',
					state: 'cross',
					direction: 'long',
				},
				{
					layer: 'simulated_outcome',
					symbol: 'BTCUSDT',
					interval: '1h',
					closeTime: '2026-12-01T00:59:59.999Z',
					horizon: '4h',
					netReturnPct: 1.25,
					costAssumptions: { feeBps: 10, slippageBps: 5 },
				},
				{
					layer: 'simulated_outcome',
					symbol: 'BTCUSDT',
					interval: '1h',
					closeTime: '2026-12-01T00:59:59.999Z',
					horizon: '24h',
					available: false,
					reason: 'insufficient_future_candles',
				},
			],
		});

		expect(report.actualFills.confirmedTradeCount).toBe(0);
		expect(report.simulatedOutcomes.isRealPnL).toBe(false);
		expect(report.simulatedOutcomes.optimizationPerformed).toBe(false);
		expect(report.simulatedOutcomes.defaultCostAssumptions).toEqual({
			feeBps: 10,
			slippageBps: 5,
			note: 'round-trip estimate',
		});

		const sim1h4h = report.simulatedOutcomes.byInterval['1h']['4h'];
		expect(sim1h4h.availableCount).toBe(1);
		expect(sim1h4h.meanNetReturnPct).toBe(1.25);
		expect(sim1h4h.medianNetReturnPct).toBe(1.25);
		expect(sim1h4h.costAssumptionsMissingCount).toBe(0);

		const sim1h24h = report.simulatedOutcomes.byInterval['1h']['24h'];
		expect(sim1h24h.availableCount).toBe(0);
		expect(sim1h24h.unavailableCount).toBe(1);
		expect(sim1h24h.meanNetReturnPct).toBeNull();
	});

	test('records invalid events and enforces maxEvents bound', () => {
		const report = buildUtBotCoverageReport({
			events: [
				{ layer: 'comparator', symbol: 'bad', interval: '1h', closeTime: '2026-12-01T00:59:59.999Z', state: 'no_cross' },
				{ layer: 'comparator', symbol: 'BTCUSDT', interval: '15m', closeTime: '2026-12-01T00:59:59.999Z', state: 'no_cross' },
				{ layer: 'comparator', symbol: 'BTCUSDT', interval: '1h', closeTime: '2026-12-01T00:59:59', state: 'no_cross' },
				{ layer: 'simulated_outcome', symbol: 'BTCUSDT', interval: '1h', closeTime: '2026-12-01T00:59:59.999Z', horizon: '12h', netReturnPct: 0.5 },
			],
		});
		expect(report.inputStats.validEvents).toBe(0);
		expect(report.inputStats.invalidEvents).toBe(4);
		expect(report.invalidEvents.map((e) => e.error)).toEqual([
			'invalid_symbol',
			'unsupported_interval',
			'invalid_close_time',
			'invalid_simulated_horizon',
		]);

		expect(() => buildUtBotCoverageReport({
			events: [
				{ layer: 'comparator', symbol: 'BTCUSDT', interval: '1h', closeTime: '2026-12-01T00:59:59.999Z', state: 'no_cross' },
				{ layer: 'comparator', symbol: 'BTCUSDT', interval: '1h', closeTime: '2026-12-01T01:59:59.999Z', state: 'no_cross' },
			],
		}, { maxEvents: 1 })).toThrow(CoverageReportError);
	});

	test('runs offline CLI entry point for JSON file, JSONL stdin, markdown, and reject mode', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ut-bot-coverage-'));
		const inputPath = path.join(tmpDir, 'events.json');
		try {
			const payload = {
				events: [
					{ layer: 'comparator', symbol: 'BTCUSDT', interval: '1h', closeTime: '2026-12-01T00:59:59.999Z', state: 'no_cross' },
					{ layer: 'executor', symbol: 'BTCUSDT', interval: '1h', closeTime: '2026-12-01T00:59:59.999Z', state: 'skipped', reason: 'window_expired' },
				],
			};
			fs.writeFileSync(inputPath, JSON.stringify(payload), 'utf8');

			const jsonStdout = execFileSync(process.execPath, [CLI_PATH, '--input', inputPath, '--format', 'json'], {
				encoding: 'utf8',
			});
			const parsed = JSON.parse(jsonStdout);
			expect(parsed.mode).toBe('offline_read_only');
			expect(parsed.inputStats.uniqueCandles).toBe(1);
			expect(parsed.byInterval['1h'].executor.skipOrBlockReasons.window_expired).toBe(1);

			const mdStdout = execFileSync(process.execPath, [CLI_PATH, '--input', inputPath, '--format', 'markdown'], {
				encoding: 'utf8',
			});
			expect(mdStdout).toContain('# UT Bot Coverage vs Spot Demo Fills Report (Offline, Read-Only)');
			expect(mdStdout).toContain('NOT Real P&L');

			// JSONL over stdin with conflicting duplicate rejected
			const jsonlConflict = [
				JSON.stringify({ layer: 'comparator', symbol: 'BTCUSDT', interval: '4h', closeTime: '2026-12-01T03:59:59.999Z', state: 'no_cross' }),
				JSON.stringify({ layer: 'comparator', symbol: 'BTCUSDT', interval: '4h', closeTime: '2026-12-01T03:59:59.999Z', state: 'cross', direction: 'long' }),
			].join('\n');
			const rejectResult = spawnSync(
				process.execPath,
				[CLI_PATH, '--input', '-', '--conflict-mode', 'reject'],
				{ input: jsonlConflict, encoding: 'utf8' },
			);
			expect(rejectResult.status).toBe(1);
			expect(rejectResult.stderr).toContain('Conflicting duplicate observation');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
