'use strict';

const { ScannerPresetSchedulerService, scannerPresetSchedulerService } = require('../../src/services/scannerPresets/ScannerPresetSchedulerService');
const { scannerPresetService } = require('../../src/services/scannerPresets/ScannerPresetService');
const alertStorageService = require('../../src/services/storage/AlertStorageService');
const marketScannerController = require('../../src/controllers/webhooks/handlers/marketScanner/marketScanner');
const notificationAlertModule = require('../../src/controllers/webhooks/handlers/alert/alert');
const requestRouting = require('../../src/services/notification/requestRouting');
const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');

describe('ScannerPresetSchedulerService', () => {
	let savedEnv;
	let scheduler;
	let mockFirestore;
	let mockDocs;

	beforeEach(() => {
		savedEnv = { ...process.env };
		process.env.ENABLE_SCANNER_PRESET_SCHEDULER = 'true';
		process.env.SCANNER_PRESET_SCHEDULER_WORKER_ROLE = 'web';
		process.env.SCANNER_PRESET_SCHEDULER_INTERVAL_MS = '60000';
		process.env.WORKER_STARTUP_JITTER_MS = '0';
		process.env.SCANNER_PRESET_SCHEDULER_BATCH_LIMIT = '50';
		process.env.ENABLE_FIRESTORE_SCANNER_PRESETS = 'false';

		mockDocs = new Map();
		mockFirestore = {
			collection: jest.fn(() => ({
				doc: jest.fn((id) => ({
					id,
					set: jest.fn(async (data, options) => {
						const existing = mockDocs.get(id) || {};
						mockDocs.set(id, options?.merge ? { ...existing, ...data } : { ...data });
					}),
					get: jest.fn(async () => {
						const data = mockDocs.get(id);
						return {
							exists: Boolean(data),
							id,
							data: () => data,
						};
					}),
					update: jest.fn(async (data) => {
						const existing = mockDocs.get(id) || {};
						mockDocs.set(id, { ...existing, ...data });
					}),
				})),
				where: jest.fn().mockReturnThis(),
				get: jest.fn(async () => {
					const docs = Array.from(mockDocs.entries()).map(([id, data]) => ({
						id,
						exists: true,
						data: () => data,
					}));
					return {
						empty: docs.length === 0,
						docs,
					};
				}),
			})),
			runTransaction: jest.fn(async (callback) => {
				const transaction = {
					get: jest.fn(async (docRef) => {
						const data = mockDocs.get(docRef.id);
						return {
							exists: Boolean(data),
							id: docRef.id,
							data: () => data,
						};
					}),
					set: jest.fn((docRef, data, options) => {
						const existing = mockDocs.get(docRef.id) || {};
						mockDocs.set(docRef.id, options?.merge ? { ...existing, ...data } : { ...data });
					}),
					update: jest.fn((docRef, data) => {
						const existing = mockDocs.get(docRef.id) || {};
						mockDocs.set(docRef.id, { ...existing, ...data });
					}),
				};
				return callback(transaction);
			}),
		};

		jest.spyOn(alertStorageService, 'getFirestore').mockReturnValue(null);
		scannerPresetService._resetForTesting();
		scheduler = new ScannerPresetSchedulerService();
	});

	afterEach(async () => {
		if (scheduler) {
			await scheduler.stopWorker({ drain: false });
		}
		process.env = savedEnv;
		jest.restoreAllMocks();
	});

	it('skips the sweep on Firestore quota exhaustion without listing every preset, then recovers', async () => {
		const quotaError = Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded'), { code: 8 });
		const doc = {
			id: 'due-preset',
			data: () => ({
				schedule: { enabled: true },
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			}),
		};
		const collectionRef = {
			where: jest.fn().mockReturnThis(),
			orderBy: jest.fn().mockReturnThis(),
			get: jest.fn().mockRejectedValueOnce(quotaError).mockResolvedValue({ docs: [doc] }),
		};
		jest.spyOn(scannerPresetService, '_getFirestore').mockReturnValue({
			collection: () => collectionRef,
		});
		const claim = jest.spyOn(scheduler, '_claimPreset').mockResolvedValue(true);
		const execute = jest.spyOn(scheduler, '_executePreset').mockResolvedValue({ status: 'success' });

		const failed = await scheduler.sweep();

		expect(collectionRef.where).toHaveBeenCalledWith('schedule.enabled', '==', true);
		expect(collectionRef.orderBy).not.toHaveBeenCalled();
		expect(collectionRef.get).toHaveBeenCalledTimes(1);
		expect(failed).toMatchObject({ executedCount: 0, errorCount: 1 });
		expect(scheduler.getStatus().lastRunErrorCount).toBe(1);
		expect(claim).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();

		const recovered = await scheduler.sweep();

		expect(recovered).toMatchObject({ executedCount: 1, errorCount: 0 });
		expect(collectionRef.get).toHaveBeenCalledTimes(2);
		expect(collectionRef.orderBy).not.toHaveBeenCalled();
		expect(execute).toHaveBeenCalledWith(expect.objectContaining({ id: doc.id }), expect.any(Object));
	});

	describe('configuration and gating', () => {
		it.each([
			{ OPENCLAW_PREVIEW: 'true' },
			{ pm_id: '12', pm_cwd: '/home/ubuntu/cabros-bot-prs/pr-1556' },
		])('suppresses scheduler in shared-storage previews: %j', (preview) => {
			Object.assign(process.env, preview);
			delete process.env.FIRESTORE_EMULATOR_HOST;
			const schedule = jest.spyOn(scheduler, '_scheduleNextSweep');
			const fetchDue = jest.spyOn(scheduler, '_fetchDuePresets');
			scheduler.startWorker();
			expect(scheduler.getStatus()).toMatchObject({ enabled: false, ready: false, status: 'disabled', running: false });
			expect(schedule).not.toHaveBeenCalled();
			expect(fetchDue).not.toHaveBeenCalled();
		});

		it('permits preview scheduling with an isolated Firestore emulator', () => {
			process.env.OPENCLAW_PREVIEW = 'true';
			process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
			jest.spyOn(scheduler, '_scheduleNextSweep').mockImplementation(() => {});
			scheduler.startWorker();
			expect(scheduler.getStatus()).toMatchObject({ enabled: true, ready: true, running: true });
		});

		it('is disabled when ENABLE_SCANNER_PRESET_SCHEDULER is false or unset', () => {
			process.env.ENABLE_SCANNER_PRESET_SCHEDULER = 'false';
			expect(scheduler.isEnabled()).toBe(false);

			delete process.env.ENABLE_SCANNER_PRESET_SCHEDULER;
			expect(scheduler.isEnabled()).toBe(false);
		});

		it('reports correct status payload without leaking secrets', () => {
			const status = scheduler.getStatus();
			expect(status).toEqual({
				enabled: true,
				configured: true,
				ready: true,
				status: 'ready',
				role: 'web',
				running: false,
				intervalMs: 60000,
				batchLimit: 50,
				lastRunAt: null,
				lastRunDurationMs: null,
				lastRunScannedCount: 0,
				lastRunExecutedCount: 0,
				lastRunErrorCount: 0,
				lastRunDeferredByFloorCount: 0,
			});
		});

		it('normalizes worker role to web, worker, or disabled', () => {
			process.env.SCANNER_PRESET_SCHEDULER_WORKER_ROLE = 'WORKER';
			expect(scheduler.getWorkerRole()).toBe('worker');

			process.env.SCANNER_PRESET_SCHEDULER_WORKER_ROLE = 'disabled';
			expect(scheduler.getWorkerRole()).toBe('disabled');

			process.env.SCANNER_PRESET_SCHEDULER_WORKER_ROLE = 'invalid_role';
			expect(scheduler.getWorkerRole()).toBe('web');
		});

		it('reports disabled status when worker role is disabled', () => {
			process.env.SCANNER_PRESET_SCHEDULER_WORKER_ROLE = 'disabled';
			const status = scheduler.getStatus();
			expect(status.ready).toBe(false);
			expect(status.status).toBe('disabled');
		});
	});

	describe('sweep and execution in memory mode', () => {
		it('stores one outcome per symbol and scheduled occurrence after a failed finalization', async () => {
			const { waitForBackgroundTasks } = require('../../src/lib/backgroundTaskTracker');
			process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';
			process.env.SIGNAL_OUTCOME_ENTRY_PRICE_SOURCES = 'mcp';
			const outcomes = new Map();
			alertStorageService.getFirestore.mockReturnValue({ collection: () => ({
				add: async (document) => {
					const id = String(outcomes.size);
					outcomes.set(id, document);
					return { id };
				},
				doc: (id) => ({ id, create: async (document) => {
					if (outcomes.has(id)) throw Object.assign(new Error('Already exists'), { code: 6 });
					outcomes.set(id, document);
				} }),
			}) });
			const preset = await scannerPresetService.createPreset({
				name: 'Replay preset', exchange: 'BINANCE', scans: ['top_gainers'],
				schedule: { enabled: true, cadence: '5m' },
				nextRunAt: '2026-10-02T12:00:00.000Z',
			});
			const items = [
				{ symbol: 'BTCUSDT', changePercent: 5, indicators: { close: 50000 } },
				{ symbol: 'ETHUSDT', changePercent: 4, indicators: { close: 3000 } },
			];
			const scan = jest.spyOn(marketScannerController, 'runScans').mockResolvedValue([
				{ scan: 'top_gainers', status: 'success', items },
			]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([{ channel: 'telegram', success: true }]);
			jest.spyOn(scheduler, '_finalizePresetRun').mockRejectedValue(new Error('process lost before finalization'));
			await expect(scheduler._executePreset(preset)).rejects.toThrow('process lost');
			await waitForBackgroundTasks();
			expect(outcomes.size).toBe(2);
			const originalIds = [...outcomes.keys()];
			outcomes.get(originalIds[0]).evaluationMarker = 'preserve me';
			// A new attempt may return the same symbols in a different order.
			scan.mockResolvedValue([{ scan: 'top_gainers', status: 'success', items: [...items].reverse() }]);
			await expect(scheduler._executePreset({ ...preset })).rejects.toThrow('process lost');
			await waitForBackgroundTasks();
			expect(outcomes.size).toBe(2);
			expect(outcomes.get(originalIds[0]).evaluationMarker).toBe('preserve me');
			await expect(scheduler._executePreset({ ...preset, nextRunAt: '2026-10-02T12:05:00.000Z' })).rejects.toThrow('process lost');
			await waitForBackgroundTasks();
			expect(outcomes.size).toBe(4);
		});

		it('finds and executes due preset, then advances nextRunAt', async () => {
			const preset = await scannerPresetService.createPreset({
				name: 'Due preset',
				schedule: { enabled: true, cadence: '5m' },
			});
			// Force nextRunAt to past so it is due
			await scannerPresetService.updatePreset(preset.id, {
				nextRunAt: new Date(Date.now() - 60000).toISOString(),
			});

			const mockScanResults = [
				{
					scan: 'top_gainers',
					status: 'success',
					items: [{ symbol: 'BTCUSDT', change: 5.2 }],
				},
			];
			jest.spyOn(marketScannerController, 'runScans').mockResolvedValue(mockScanResults);
			const sendSpy = jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([
				{ channel: 'telegram', success: true },
			]);
			const mockNotificationManager = {};
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue(mockNotificationManager);

			const sweepResult = await scheduler.sweep();
			expect(sweepResult.scannedCount).toBe(1);
			expect(sweepResult.executedCount).toBe(1);
			expect(sweepResult.errorCount).toBe(0);

			expect(marketScannerController.runScans).toHaveBeenCalledTimes(1);
			expect(sendSpy).toHaveBeenCalledTimes(1);

			const updated = await scannerPresetService.getPreset(preset.id);
			expect(updated.lastStatus).toBe('success');
			expect(updated.lastRunAt).toBeDefined();
			expect(new Date(updated.nextRunAt).getTime()).toBeGreaterThan(Date.now());
			expect(updated.lockedUntil).toBeNull();
		});

		it('routes scheduled preset runs only to bound destinations', async () => {
			const preset = await scannerPresetService.createPreset({
				name: 'Bound scheduled preset',
				mode: 'preset',
				destinations: { telegramChatIds: ['-1001234567890'] },
				schedule: { enabled: true, cadence: '5m' },
				nextRunAt: new Date(Date.now() - 60000).toISOString(),
			});
			jest.spyOn(marketScannerController, 'runScans').mockResolvedValue([
				{ scan: 'top_gainers', status: 'success', items: [{ symbol: 'BTCUSDT', change: 5.2 }] },
			]);
			const sendSpy = jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([
				{ channel: 'telegram', success: true },
			]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			await scheduler._executePreset(preset);

			expect(sendSpy.mock.calls[0][2]).toEqual({
				channels: ['telegram'],
				destinations: { telegramChatIds: ['-1001234567890'] },
			});
		});

		it('records signal outcomes for executed presets when enabled', async () => {
			jest.spyOn(signalOutcomeService, 'isEnabled').mockReturnValue(true);
			const recordSpy = jest.spyOn(signalOutcomeService, 'recordSignal').mockResolvedValue({});

			const preset = await scannerPresetService.createPreset({
				name: 'Outcome Preset',
				exchange: 'BINANCE',
				timeframe: '4h',
				scans: ['bollinger_scan'],
				ranked: true,
				schedule: { enabled: true, cadence: '1h' },
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			});

			const mockScanResults = [
				{
					scan: 'bollinger_scan',
					status: 'success',
					items: [{ symbol: 'ADAUSDT', changePercent: 7.2, trendConfluence: { direction: 'Bearish' }, indicators: { close: 0.5, atr: 0.02, bb_lower: 0.45, bb_upper: 0.55 } }],
				},
			];

			jest.spyOn(marketScannerController, 'runScans').mockResolvedValue(mockScanResults);
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([{ channel: 'telegram', success: true }]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			await scheduler.sweep();

			expect(recordSpy).toHaveBeenCalledTimes(1);
			const recorded = recordSpy.mock.calls[0][0];
			expect(recorded.source).toBe('scanner-preset');
			expect(recorded.symbol).toBe('ADAUSDT');
			expect(recorded.exchange).toBe('BINANCE');
			expect(recorded.timeframe).toBe('4h');
			expect(recorded.setupType).toBe('bollinger_scan');
			expect(recorded.side).toBe('BUY');
			expect(recorded.price).toBe(0.5);
			expect(recorded.stop).toBe(0.47);
			expect(recorded.score).toBe(7.2);

			recordSpy.mockRestore();
			signalOutcomeService.isEnabled.mockRestore();
		});

		it('skips presets that are not due or disabled', async () => {
			await scannerPresetService.createPreset({
				name: 'Disabled preset',
				schedule: { enabled: false, cadence: '5m' },
			});
			await scannerPresetService.createPreset({
				name: 'Future preset',
				schedule: { enabled: true, cadence: '1h' },
				nextRunAt: new Date(Date.now() + 3600000).toISOString(),
			});

			const runSpy = jest.spyOn(marketScannerController, 'runScans');
			const sweepResult = await scheduler.sweep();
			expect(sweepResult.scannedCount).toBe(0);
			expect(sweepResult.executedCount).toBe(0);
			expect(runSpy).not.toHaveBeenCalled();
		});

		it('fails open when preset scan throws and records lastStatus=error without blocking others', async () => {
			const failingPreset = await scannerPresetService.createPreset({
				name: 'Failing preset',
				schedule: { enabled: true, cadence: '5m' },
				nextRunAt: new Date(Date.now() - 10000).toISOString(),
			});
			const succeedingPreset = await scannerPresetService.createPreset({
				name: 'Succeeding preset',
				schedule: { enabled: true, cadence: '10m' },
				nextRunAt: new Date(Date.now() - 5000).toISOString(),
			});

			jest.spyOn(marketScannerController, 'runScans').mockImplementation(async (preset) => {
				if (preset.name === 'Failing preset') {
					throw new Error('TradingView MCP connection reset');
				}
				return [{ scan: 'top_gainers', status: 'success', items: [] }];
			});
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			const sweepResult = await scheduler.sweep();
			expect(sweepResult.scannedCount).toBe(2);
			expect(sweepResult.executedCount).toBe(2);
			expect(sweepResult.errorCount).toBe(1);

			const failing = await scannerPresetService.getPreset(failingPreset.id);
			expect(failing.lastStatus).toBe('error');
			expect(failing.lastError).toBe('TradingView MCP connection reset');
			expect(new Date(failing.nextRunAt).getTime()).toBeGreaterThan(Date.now());

			const succeeding = await scannerPresetService.getPreset(succeedingPreset.id);
			expect(succeeding.lastStatus).toBe('success');
		});

		it('advances the preset version on every scheduler mutation', async () => {
			const created = await scannerPresetService.createPreset({
				name: 'Version-bumping scheduler preset',
				schedule: { enabled: true, cadence: '5m' },
			});
			const initialVersion = created.version;

			// Force the preset to be due now so _claimPreset accepts the lease.
			await scannerPresetService.updatePreset(created.id, {
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			});
			const fresh = await scannerPresetService.getPreset(created.id);
			const claimed = await scheduler._claimPreset(fresh, 60000);
			expect(claimed).toBe(true);

			const afterClaim = await scannerPresetService.getPreset(created.id);
			expect(afterClaim.version).toBe(initialVersion + 2);
			expect(afterClaim.lockedUntil).toBeTruthy();

			await scheduler._finalizePresetRun(fresh, {
				lastRunAt: new Date().toISOString(),
				nextRunAt: new Date(Date.now() + 300000).toISOString(),
				lastStatus: 'success',
				lastError: null,
				lastDurationMs: 12,
			});
			const afterFinalize = await scannerPresetService.getPreset(created.id);
			expect(afterFinalize.version).toBe(initialVersion + 3);
			expect(afterFinalize.lockedUntil).toBeNull();
			expect(afterFinalize.lockedBy).toBeNull();
		});
	});

	describe('claim exclusivity and concurrency', () => {
		it.each([true, false])('captures the occurrence read at claim time (transaction=%s)', async (transactional) => {
			const preset = { id: 'claimed-occurrence', nextRunAt: '2026-10-02T12:00:00.000Z' };
			mockDocs.set(preset.id, { schedule: { enabled: true }, nextRunAt: '2026-10-02T12:05:00.000Z' });
			if (!transactional) delete mockFirestore.runTransaction;
			jest.spyOn(scannerPresetService, '_getFirestore').mockReturnValue(mockFirestore);
			expect(await scheduler._claimPreset(preset, Date.parse('2026-10-02T12:10:00.000Z'), 120000)).toBe(true);
			expect(preset.nextRunAt).toBe('2026-10-02T12:05:00.000Z');
		});

		it('prevents concurrent schedulers from double-running the same preset', async () => {
			const preset = await scannerPresetService.createPreset({
				name: 'Contended preset',
				schedule: { enabled: true, cadence: '5m' },
				nextRunAt: new Date(Date.now() - 10000).toISOString(),
			});

			let resolveFirstScan;
			const firstScanPromise = new Promise((resolve) => {
				resolveFirstScan = resolve;
			});

			jest.spyOn(marketScannerController, 'runScans').mockImplementation(async () => {
				await firstScanPromise;
				return [{ scan: 'top_gainers', status: 'success', items: [] }];
			});
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			const scheduler1 = new ScannerPresetSchedulerService();
			const scheduler2 = new ScannerPresetSchedulerService();

			// Start sweep 1 (which claims preset and waits in runScans)
			const sweep1Promise = scheduler1.sweep();

			// Give tick for scheduler1 to claim
			await new Promise((resolve) => setTimeout(resolve, 10));

			// Sweep 2 should see preset is already claimed and skip it
			const sweep2Result = await scheduler2.sweep();
			expect(sweep2Result.executedCount).toBe(0);

			// Unblock scheduler 1
			resolveFirstScan();
			const sweep1Result = await sweep1Promise;
			expect(sweep1Result.executedCount).toBe(1);
		});
	});

	describe('per-preset floor enforcement (GH-786)', () => {
		const MIN_PRESET_FLOOR_MS = 60000;

		async function expectReadyPresetBatchesToRotate(presetService) {
			const dueAt = new Date(Date.now() - 1000).toISOString();
			const presets = Array.from({ length: 5 }, (_, index) => ({
				id: `ready-${index}`,
				schedule: { enabled: true },
				nextRunAt: dueAt,
				lastRunAt: null,
			}));
			presetService.listPresets = jest.fn().mockResolvedValue(presets);
			const rotatingScheduler = new ScannerPresetSchedulerService({ presetService });
			// Keep the due set stable while claims fail, modeling transient claim
			// contention; a successful execution would advance nextRunAt.
			const claimSpy = jest.spyOn(rotatingScheduler, '_claimPreset').mockResolvedValue(false);
			const executeSpy = jest.spyOn(rotatingScheduler, '_executePreset');

			const firstSweep = await rotatingScheduler.sweep({ batchLimit: 2 });
			const secondSweep = await rotatingScheduler.sweep({ batchLimit: 2 });

			expect(firstSweep.executedCount).toBe(0);
			expect(secondSweep.executedCount).toBe(0);
			expect(executeSpy).not.toHaveBeenCalled();
			expect(claimSpy.mock.calls.map(([preset]) => preset.id)).toEqual([
				'ready-0', 'ready-1', 'ready-2', 'ready-3',
			]);
		}

		it('rotates ready batches in memory mode so later due presets do not starve', async () => {
			await expectReadyPresetBatchesToRotate({
				_getFirestore: () => null,
			});
		});

		it('rotates ready batches in Firestore mode so later due presets do not starve', async () => {
			const collectionRef = {
				where: jest.fn().mockReturnThis(),
				get: jest.fn(async () => ({
					docs: Array.from({ length: 5 }, (_, index) => ({
						id: `ready-${index}`,
						data: () => ({
							schedule: { enabled: true },
							nextRunAt: new Date(Date.now() - 1000).toISOString(),
							lastRunAt: null,
						}),
					})),
				})),
			};
			await expectReadyPresetBatchesToRotate({
				_getFirestore: () => ({ collection: () => collectionRef }),
				_formatFirestoreDoc: (doc) => ({ ...doc.data(), id: doc.id }),
			});
		});

		async function createPresetWithLastRunAt(name, lastRunAtOffsetMs) {
			const preset = await scannerPresetService.createPreset({
				name,
				schedule: { enabled: true, cadence: '5m' },
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			});
			if (lastRunAtOffsetMs !== null) {
				await scannerPresetService.updatePreset(preset.id, {
					lastRunAt: new Date(Date.now() - lastRunAtOffsetMs).toISOString(),
				});
			} else {
				await scannerPresetService.updatePreset(preset.id, {
					lastRunAt: null,
				});
			}
			return preset.id;
		}

		it('defers preset whose lastRunAt is younger than the 60s floor even when nextRunAt is past', async () => {
			const presetId = await createPresetWithLastRunAt('Young preset', 30000);

			const runSpy = jest.spyOn(marketScannerController, 'runScans').mockResolvedValue([
				{ scan: 'top_gainers', status: 'success', items: [] },
			]);

			const result = await scheduler.sweep();
			expect(result.scannedCount).toBe(1);
			expect(result.executedCount).toBe(0);
			expect(result.deferredByFloorCount).toBe(1);
			expect(runSpy).not.toHaveBeenCalled();

			const updated = await scannerPresetService.getPreset(presetId);
			expect(updated.lastRunAt).not.toBeNull();
		});

		it('fires preset whose lastRunAt is older than the 60s floor', async () => {
			const presetId = await createPresetWithLastRunAt('Ready preset', 90000);

			jest.spyOn(marketScannerController, 'runScans').mockResolvedValue([
				{ scan: 'top_gainers', status: 'success', items: [] },
			]);
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			const result = await scheduler.sweep();
			expect(result.scannedCount).toBe(1);
			expect(result.executedCount).toBe(1);
			expect(result.deferredByFloorCount).toBe(0);

			const updated = await scannerPresetService.getPreset(presetId);
			expect(updated.lastStatus).toBe('success');
		});

		it('does not defer preset without lastRunAt (first run after creation)', async () => {
			const presetId = await createPresetWithLastRunAt('Brand-new preset', null);

			jest.spyOn(marketScannerController, 'runScans').mockResolvedValue([
				{ scan: 'top_gainers', status: 'success', items: [] },
			]);
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			const result = await scheduler.sweep();
			expect(result.scannedCount).toBe(1);
			expect(result.executedCount).toBe(1);
			expect(result.deferredByFloorCount).toBe(0);

			const updated = await scannerPresetService.getPreset(presetId);
			expect(updated.lastStatus).toBe('success');
		});

		it('two consecutive sweeps 1s apart cannot fire the same preset twice', async () => {
			const presetId = await createPresetWithLastRunAt('Rapid preset', 1000);

			const runSpy = jest.spyOn(marketScannerController, 'runScans').mockResolvedValue([
				{ scan: 'top_gainers', status: 'success', items: [] },
			]);

			const first = await scheduler.sweep();
			expect(first.executedCount).toBe(0);
			expect(first.deferredByFloorCount).toBe(1);
			expect(runSpy).not.toHaveBeenCalled();

			await new Promise((resolve) => setTimeout(resolve, 50));

			const second = await scheduler.sweep();
			expect(second.executedCount).toBe(0);
			expect(second.deferredByFloorCount).toBe(1);
			expect(runSpy).not.toHaveBeenCalled();

			const updated = await scannerPresetService.getPreset(presetId);
			expect(updated.lastRunAt).not.toBeNull();
		});

		it('multi-replica concurrent sweep cannot fire a young preset twice', async () => {
			// Preset has not run yet — its previous lastRunAt is older than the
			// floor, so the first sweep is allowed to fire. After the first sweep
			// finishes, the preset's lastRunAt is within the floor window and a
			// concurrent replica sweeping at the same time must defer instead of
			// re-running.
			const presetId = await createPresetWithLastRunAt('Multi-replica preset', 90000);

			let resolveScan;
			const scanGate = new Promise((resolve) => {
				resolveScan = resolve;
			});

			jest.spyOn(marketScannerController, 'runScans').mockImplementation(async () => {
				await scanGate;
				return [{ scan: 'top_gainers', status: 'success', items: [] }];
			});
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			const scheduler1 = new ScannerPresetSchedulerService();
			const scheduler2 = new ScannerPresetSchedulerService();

			const sweep1Promise = scheduler1.sweep();
			await new Promise((resolve) => setTimeout(resolve, 10));

			resolveScan();
			await sweep1Promise;

			// Re-mark the preset as due again so a fresh sweep would otherwise
			// try to fire it; the floor must defer it because scheduler1 just ran
			// the preset moments ago.
			await scannerPresetService.updatePreset(presetId, {
				nextRunAt: new Date(Date.now() - 1000).toISOString(),
			});

			const sweep2Result = await scheduler2.sweep();
			expect(sweep2Result.executedCount).toBe(0);
			expect(sweep2Result.deferredByFloorCount).toBe(1);
		});

		it('does not starve ready presets when earlier due presets are floor deferred', async () => {
			// Preset 1 is young (deferred)
			const youngId = await createPresetWithLastRunAt('Young preset at front', 30000);
			// Preset 2 is ready (old lastRunAt)
			const readyId = await createPresetWithLastRunAt('Ready preset behind', 90000);
			const presetsById = new Map((await scannerPresetService.listPresets()).map((preset) => [preset.id, preset]));
			jest.spyOn(scannerPresetService, 'listPresets').mockResolvedValue([
				presetsById.get(youngId),
				presetsById.get(readyId),
			]);

			jest.spyOn(marketScannerController, 'runScans').mockResolvedValue([
				{ scan: 'top_gainers', status: 'success', items: [] },
			]);
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			// batchLimit of 1: without the fix, the young preset would fill the batch
			// and be deferred, leaving 0 executed. With the fix, the ready preset is
			// included and executed.
			const result = await scheduler.sweep({ batchLimit: 1 });
			expect(result.deferredByFloorCount).toBe(1);
			expect(result.executedCount).toBe(1);

			const updated = await scannerPresetService.getPreset(readyId);
			expect(updated.lastStatus).toBe('success');
		});

		it('scans past a 50-preset deferred prefix to execute the first ready preset', async () => {
			const nowMs = Date.now();
			const dueAt = new Date(nowMs - 1000).toISOString();
			const deferredPresets = Array.from({ length: 50 }, (_, index) => ({
				id: `deferred-${index}`,
				schedule: { enabled: true },
				nextRunAt: dueAt,
				lastRunAt: new Date(nowMs - 30000).toISOString(),
			}));
			const readyPreset = {
				id: 'ready-after-deferred-prefix',
				schedule: { enabled: true },
				nextRunAt: dueAt,
				lastRunAt: new Date(nowMs - 90000).toISOString(),
			};
			const orderedPresetService = {
				_getFirestore: () => null,
				listPresets: jest.fn().mockResolvedValue([...deferredPresets, readyPreset]),
			};
			const orderedScheduler = new ScannerPresetSchedulerService({ presetService: orderedPresetService });
			const claimSpy = jest.spyOn(orderedScheduler, '_claimPreset').mockResolvedValue(true);
			const executeSpy = jest.spyOn(orderedScheduler, '_executePreset').mockResolvedValue({ status: 'success' });

			const result = await orderedScheduler.sweep({ batchLimit: 1 });

			expect(result.scannedCount).toBe(51);
			expect(result.deferredByFloorCount).toBe(50);
			expect(result.executedCount).toBe(1);
			expect(claimSpy).toHaveBeenCalledTimes(1);
			expect(claimSpy.mock.calls[0][0].id).toBe(readyPreset.id);
			expect(executeSpy.mock.calls[0][0].id).toBe(readyPreset.id);
		});

		it('scans past a 50-preset deferred prefix in Firestore to execute the first ready preset', async () => {
			const nowMs = Date.now();
			const dueAt = new Date(nowMs - 1000).toISOString();
			const deferredPresets = Array.from({ length: 50 }, (_, index) => ({
				id: `firestore-deferred-${index}`,
				schedule: { enabled: true },
				nextRunAt: dueAt,
				lastRunAt: new Date(nowMs - 30000).toISOString(),
			}));
			const readyPreset = {
				id: 'firestore-ready-after-deferred-prefix',
				schedule: { enabled: true },
				nextRunAt: dueAt,
				lastRunAt: new Date(nowMs - 90000).toISOString(),
			};
			const docs = [...deferredPresets, readyPreset].map((preset) => ({
				id: preset.id,
				data: () => preset,
			}));
			const collectionRef = {
				where: jest.fn().mockReturnThis(),
				get: jest.fn().mockResolvedValue({ docs }),
			};
			const firestore = { collection: jest.fn(() => collectionRef) };
			const orderedPresetService = {
				_getFirestore: () => firestore,
				_formatFirestoreDoc: (doc) => ({ ...doc.data(), id: doc.id }),
			};
			const orderedScheduler = new ScannerPresetSchedulerService({ presetService: orderedPresetService });
			const claimSpy = jest.spyOn(orderedScheduler, '_claimPreset').mockResolvedValue(true);
			const executeSpy = jest.spyOn(orderedScheduler, '_executePreset').mockResolvedValue({ status: 'success' });

			const result = await orderedScheduler.sweep({ batchLimit: 1 });

			expect(result.scannedCount).toBe(51);
			expect(result.deferredByFloorCount).toBe(50);
			expect(result.executedCount).toBe(1);
			expect(claimSpy).toHaveBeenCalledTimes(1);
			expect(claimSpy.mock.calls[0][0].id).toBe(readyPreset.id);
			expect(executeSpy.mock.calls[0][0].id).toBe(readyPreset.id);
		});

		it('treats a future lastRunAt as still inside the 60s floor', () => {
			const nowMs = Date.now();
			const preset = { lastRunAt: new Date(nowMs + 30000).toISOString() };

			expect(scheduler._isFloorDeferred(preset, nowMs)).toBe(true);
		});

		it('sweep claim rechecks the floor after another replica runs while the sweep is waiting', async () => {
			const sweepNowMs = Date.now();
			const liveNowMs = sweepNowMs + 20000;
			const docRef = { id: 'raced-preset' };
			const updateSpy = jest.fn();
			const snapshotPreset = {
				id: docRef.id,
				schedule: { enabled: true },
				nextRunAt: new Date(sweepNowMs - 1000).toISOString(),
				lastRunAt: new Date(sweepNowMs - 90000).toISOString(),
			};
			const liveData = {
				schedule: { enabled: true },
				nextRunAt: new Date(sweepNowMs - 1000).toISOString(),
				lastRunAt: new Date(liveNowMs - 5000).toISOString(),
				version: 1,
			};
			const collectionRef = {
				where: jest.fn().mockReturnThis(),
				get: jest.fn().mockResolvedValue({
					docs: [{ id: docRef.id, data: () => snapshotPreset }],
				}),
				doc: jest.fn(() => docRef),
			};
			const firestore = {
				collection: () => collectionRef,
				runTransaction: async (callback) => callback({
					get: async () => ({ exists: true, data: () => liveData }),
					update: updateSpy,
				}),
			};
			const transactionScheduler = new ScannerPresetSchedulerService({
				presetService: {
					_getFirestore: () => firestore,
					_formatFirestoreDoc: (doc) => ({ ...doc.data(), id: doc.id }),
				},
			});
			const executeSpy = jest.spyOn(transactionScheduler, '_executePreset').mockResolvedValue({ status: 'success' });
			let nowCalls = 0;
			const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
				nowCalls += 1;
				return nowCalls <= 2 ? sweepNowMs : liveNowMs;
			});

			let result;
			try {
				result = await transactionScheduler.sweep({ batchLimit: 1, leaseMs: 60000 });
			} finally {
				nowSpy.mockRestore();
			}

			expect(result.scannedCount).toBe(1);
			expect(result.executedCount).toBe(0);
			expect(updateSpy).not.toHaveBeenCalled();
			expect(executeSpy).not.toHaveBeenCalled();
		});

		it('uses current time when creating non-transaction Firestore claims', async () => {
			const nowMs = Date.now();
			const updateSpy = jest.fn();
			const docRef = {
				get: async () => ({
					exists: true,
					data: () => ({
						schedule: { enabled: true },
						nextRunAt: new Date(nowMs - 1000).toISOString(),
						lastRunAt: new Date(nowMs - 90000).toISOString(),
						version: 1,
					}),
				}),
				update: updateSpy,
			};
			const firestore = { collection: () => ({ doc: () => docRef }) };
			const fallbackScheduler = new ScannerPresetSchedulerService({
				presetService: { _getFirestore: () => firestore },
			});

			const claimed = await fallbackScheduler._claimPreset({ id: 'due-preset' }, 60000);

			expect(claimed).toBe(true);
			expect(new Date(updateSpy.mock.calls[0][0].lockedUntil).getTime()).toBeGreaterThan(nowMs);
		});

		it('uses current time when creating in-memory claims', async () => {
			const presetId = await createPresetWithLastRunAt('Delayed memory claim', 90000);
			const preset = await scannerPresetService.getPreset(presetId);
			const nowMs = Date.now();

			const claimed = await scheduler._claimPreset(preset, 60000);

			expect(claimed).toBe(true);
			const updated = await scannerPresetService.getPreset(presetId);
			expect(new Date(updated.lockedUntil).getTime()).toBeGreaterThan(nowMs);
		});

		it('atomic claim recheck rejects claim if lastRunAt was updated inside floor window', async () => {
			const presetId = await createPresetWithLastRunAt('Race preset', 90000);
			const preset = await scannerPresetService.getPreset(presetId);

			// Simulate another replica completing the preset before _claimPreset executes
			await scannerPresetService.updatePreset(presetId, {
				lastRunAt: new Date(Date.now() - 5000).toISOString(),
			});

			const claimed = await scheduler._claimPreset(preset, 60000);
			expect(claimed).toBe(false);
		});

		it('exposes deferredByFloor counter under dependencies.scannerPresetScheduler in /api/status', () => {
			const status = scheduler.getStatus();
			expect(status).toHaveProperty('lastRunDeferredByFloorCount');
			expect(status.lastRunDeferredByFloorCount).toBe(0);
			expect(status.lastRunDeferredByFloorCount).toBeDefined();
			expect(MIN_PRESET_FLOOR_MS).toBe(60000);
		});
	});

	describe('worker lifecycle and shutdown drain', () => {
		it('waits for startup jitter before scheduling the first scanner-preset sweep', async () => {
			process.env.WORKER_STARTUP_JITTER_MS = '1000';
			process.env.SCANNER_PRESET_SCHEDULER_STARTUP_JITTER_MS = '50';
			const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(50);
			jest.useFakeTimers();
			try {
				scheduler.startWorker();
				expect(scheduler.timer).toBeNull();
				await jest.advanceTimersByTimeAsync(49);
				expect(scheduler.timer).toBeNull();
				await jest.advanceTimersByTimeAsync(1);
				expect(scheduler.timer).not.toBeNull();
			} finally {
				await scheduler.stopWorker({ drain: false });
				randomIntSpy.mockRestore();
				jest.useRealTimers();
			}
		});

		it('does not schedule a scanner-preset sweep when stopped during startup jitter', async () => {
			process.env.WORKER_STARTUP_JITTER_MS = '1000';
			process.env.SCANNER_PRESET_SCHEDULER_STARTUP_JITTER_MS = '50';
			const randomIntSpy = jest.spyOn(require('crypto'), 'randomInt').mockReturnValue(50);
			jest.useFakeTimers();
			try {
				scheduler.startWorker();
				await scheduler.stopWorker({ drain: false });
				await jest.advanceTimersByTimeAsync(50);
				expect(scheduler.timer).toBeNull();
			} finally {
				randomIntSpy.mockRestore();
				jest.useRealTimers();
			}
		});

		it('drains in-flight sweep on stopWorker', async () => {
			let resolveScan;
			const scanPromise = new Promise((resolve) => {
				resolveScan = resolve;
			});

			await scannerPresetService.createPreset({
				name: 'Drain preset',
				schedule: { enabled: true, cadence: '5m' },
				nextRunAt: new Date(Date.now() - 10000).toISOString(),
			});

			jest.spyOn(marketScannerController, 'runScans').mockImplementation(async () => {
				await scanPromise;
				return [{ scan: 'top_gainers', status: 'success', items: [] }];
			});
			jest.spyOn(requestRouting, 'sendWithNotificationRouting').mockResolvedValue([]);
			jest.spyOn(notificationAlertModule, 'getNotificationManager').mockReturnValue({});

			scheduler.startWorker();
			expect(scheduler.running).toBe(true);

			// Trigger sweep
			const sweepPromise = scheduler.sweep();
			await new Promise((resolve) => setTimeout(resolve, 10));

			let drained = false;
			const stopPromise = scheduler.stopWorker({ drain: true }).then(() => {
				drained = true;
			});

			expect(drained).toBe(false);
			resolveScan();
			await sweepPromise;
			await stopPromise;
			expect(drained).toBe(true);
			expect(scheduler.running).toBe(false);
		});

		it('honors SCANNER_PRESET_SCHEDULER_LEASE_MS from environment and Remote Config', () => {
			expect(scheduler.getLeaseMs()).toBe(120000);

			process.env.SCANNER_PRESET_SCHEDULER_LEASE_MS = '180000';
			expect(scheduler.getLeaseMs()).toBe(180000);

			process.env.SCANNER_PRESET_SCHEDULER_LEASE_MS = 'invalid';
			expect(scheduler.getLeaseMs()).toBe(120000);
		});
	});
});
