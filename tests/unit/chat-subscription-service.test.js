'use strict';

const {
	ChatSubscriptionService,
	ChatSubscriptionValidationError,
	MAX_SUBSCRIPTIONS_PER_CHAT,
} = require('../../src/services/chatSubscriptions/ChatSubscriptionService');
const { firestoreWriteMetricsService } = require('../../src/services/storage/FirestoreWriteMetricsService');

describe('ChatSubscriptionService', () => {
	let service;
	let savedEnv;

	beforeEach(() => {
		savedEnv = { ...process.env };
		delete process.env.CHAT_SUBSCRIPTION_MIN_INTERVAL_MS;
		firestoreWriteMetricsService.resetForTesting();
		service = new ChatSubscriptionService({ minIntervalMs: 60 * 60 * 1000 });
	});

	afterEach(() => {
		process.env = savedEnv;
		service.resetForTests();
		firestoreWriteMetricsService.resetForTesting();
	});

	describe('validateParams', () => {
		it('accepts a scanner subscription with default scans', () => {
			const out = service.validateParams('scanner', { exchange: 'BINANCE', timeframe: '4h' });
			expect(out.exchange).toBe('BINANCE');
			expect(out.timeframe).toBe('4h');
			expect(Array.isArray(out.scans)).toBe(true);
		});

		it('rejects unknown type', () => {
			expect(() => service.validateParams('foo', {})).toThrow(ChatSubscriptionValidationError);
		});

		it('rejects unknown timeframe', () => {
			expect(() => service.validateParams('scanner', { timeframe: '7y' })).toThrow(/Unsupported timeframe/);
		});

		it('rejects empty scans list', () => {
			expect(() => service.validateParams('scanner', { scans: [] })).toThrow(/scans must contain/);
		});

		it('normalizes analysis symbols to upper case, qualifies bare tickers, and dedupes', () => {
			const out = service.validateParams('analysis', { exchange: 'BINANCE', symbols: ['btcusdt', 'BINANCE:BTCUSDT', 'ethusdt'] });
			expect(out.symbols).toEqual(['BINANCE:BTCUSDT', 'BINANCE:ETHUSDT']);
		});

		it('rejects malformed symbols', () => {
			expect(() => service.validateParams('analysis', { symbols: ['!!!'] })).toThrow(/Invalid symbol/);
		});
	});

	describe('validateInterval', () => {
		it('parses 4h to 4 hours', () => {
			const r = service.validateInterval('4h');
			expect(r.intervalMs).toBe(4 * 3600 * 1000);
			expect(r.clamped).toBe(false);
		});

		it('clamps below the minimum', () => {
			const r = service.validateInterval('5m');
			expect(r.intervalMs).toBe(60 * 60 * 1000);
			expect(r.clamped).toBe(true);
		});

		it('rejects missing interval', () => {
			expect(() => service.validateInterval(undefined)).toThrow(/interval is required/);
		});

		it('rejects malformed interval', () => {
			expect(() => service.validateInterval('four hours')).toThrow(/interval must match/);
		});
	});

	describe('createSubscription', () => {
		it('creates a new subscription and persists in memory', async () => {
			const { subscription, created, clamped } = await service.createSubscription({
				chatId: 'chat-1',
				type: 'scanner',
				params: { scans: 'top_gainers,top_losers' },
				intervalMs: '4h',
			});
			expect(created).toBe(true);
			expect(clamped).toBe(false);
			expect(subscription.chatId).toBe('chat-1');
			expect(subscription.type).toBe('scanner');
			expect(subscription.intervalMs).toBe(4 * 3600 * 1000);
			expect(subscription.subscriptionId).toMatch(/^[0-9a-f-]{36}$/);
		});

		it('returns the existing subscription when the same request is replayed', async () => {
			const first = await service.createSubscription({
				chatId: 'chat-1',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			const second = await service.createSubscription({
				chatId: 'chat-1',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(second.created).toBe(false);
			expect(second.subscription.subscriptionId).toBe(first.subscription.subscriptionId);
		});

		it('rejects when the chat has too many subscriptions', async () => {
			for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CHAT; i += 1) {
				await service.createSubscription({
					chatId: 'chat-busy',
					type: 'analysis',
					params: { symbols: `BINANCE:SYM${i}` },
					intervalMs: '4h',
				});
			}
			await expect(
				service.createSubscription({
					chatId: 'chat-busy',
					type: 'analysis',
					params: { symbols: 'BINANCE:NEW' },
					intervalMs: '4h',
				}),
			).rejects.toThrow(/already has/);
		});
	});

	describe('listSubscriptions', () => {
		it('orders subscriptions by nextRunAt ascending', async () => {
			await service.createSubscription({
				chatId: 'chat-1',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '6h',
			});
			await service.createSubscription({
				chatId: 'chat-1',
				type: 'analysis',
				params: { symbols: 'BINANCE:BTCUSDT' },
				intervalMs: '12h',
			});
			const list = await service.listSubscriptions({ chatId: 'chat-1' });
			expect(list).toHaveLength(2);
			expect(new Date(list[0].nextRunAt).getTime()).toBeLessThanOrEqual(new Date(list[1].nextRunAt).getTime());
		});

		it('honors the limit argument', async () => {
			for (let i = 0; i < 3; i += 1) {
				await service.createSubscription({
					chatId: 'chat-1',
					type: 'analysis',
					params: { symbols: `BINANCE:SYM${i}` },
					intervalMs: '4h',
				});
			}
			const list = await service.listSubscriptions({ chatId: 'chat-1', limit: 2 });
			expect(list).toHaveLength(2);
		});
	});

	describe('deleteSubscription', () => {
		it('removes a single subscription by id', async () => {
			const { subscription } = await service.createSubscription({
				chatId: 'chat-1',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			const result = await service.deleteSubscription({ chatId: 'chat-1', subscriptionId: subscription.subscriptionId });
			expect(result.deleted).toBe(1);
			const list = await service.listSubscriptions({ chatId: 'chat-1' });
			expect(list).toHaveLength(0);
		});

		it('removes all subscriptions when all=true', async () => {
			for (let i = 0; i < 3; i += 1) {
				await service.createSubscription({
					chatId: 'chat-2',
					type: 'analysis',
					params: { symbols: `BINANCE:SYM${i}` },
					intervalMs: '4h',
				});
			}
			const result = await service.deleteSubscription({ chatId: 'chat-2', all: true });
			expect(result.deleted).toBe(3);
			expect(await service.listSubscriptions({ chatId: 'chat-2' })).toHaveLength(0);
		});

		it('supports deleting by unique short prefix and clears dedupe key', async () => {
			const { subscription } = await service.createSubscription({
				chatId: 'chat-prefix',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			const shortId = subscription.subscriptionId.split('-')[0];
			const result = await service.deleteSubscription({ chatId: 'chat-prefix', subscriptionId: shortId });
			expect(result.deleted).toBe(1);
			const recreated = await service.createSubscription({
				chatId: 'chat-prefix',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(recreated.created).toBe(true);
		});
	});

	describe('markRunResult', () => {
		it('updates lastJobId, summary (truncated), and nextRunAt', async () => {
			const { subscription } = await service.createSubscription({
				chatId: 'chat-1',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			await service.markRunResult({
				chatId: 'chat-1',
				subscriptionId: subscription.subscriptionId,
				jobId: 'job-42',
				summary: 'x'.repeat(500),
			});
			const list = await service.listSubscriptions({ chatId: 'chat-1' });
			expect(list[0].lastJobId).toBe('job-42');
			expect(list[0].lastResultSummary).toHaveLength(100);
		});
	});

	describe('Firestore Date preservation and Timestamp rehydration', () => {
		it('preserves Date objects and rehydrates Firestore Timestamps without crashing', async () => {
			const storedDocs = new Map();
			const fakeTimestamp = (date) => ({ toDate: () => date });
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({
							get: async () => ({
								forEach: (cb) => {
									for (const [id, data] of storedDocs.entries()) {
										cb({ id, data: () => data, ref: { delete: async () => storedDocs.delete(id) } });
									}
								},
							}),
						}),
						doc: (id) => ({
							set: async (data) => {
								expect(data.createdAt).toBeInstanceOf(Date);
								expect(data.nextRunAt).toBeInstanceOf(Date);
								expect(data.expiresAt).toBeInstanceOf(Date);
								storedDocs.set(id, {
									...data,
									createdAt: fakeTimestamp(data.createdAt),
									nextRunAt: fakeTimestamp(data.nextRunAt),
									updatedAt: fakeTimestamp(data.updatedAt),
									expiresAt: fakeTimestamp(data.expiresAt),
								});
							},
							update: async (data) => {
								const existing = storedDocs.get(id) || {};
								storedDocs.set(id, { ...existing, ...data });
							},
							get: async () => ({ exists: storedDocs.has(id), data: () => storedDocs.get(id) }),
						}),
					}),
				}),
			});

			const created = await fsService.createSubscription({
				chatId: 'chat-fs',
				type: 'analysis',
				params: { symbols: 'BTCUSDT', exchange: 'BINANCE' },
				intervalMs: '4h',
			});
			expect(created.created).toBe(true);
			expect(created.subscription.params.symbols).toEqual(['BINANCE:BTCUSDT']);

			fsService.resetForTests();
			const listed = await fsService.listSubscriptions({ chatId: 'chat-fs' });
			expect(listed).toHaveLength(1);
			expect(listed[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

			// Simulate deletion on another replica: Firestore returns 0 docs and must not
			// resurrect stale in-memory cache entries.
			storedDocs.clear();
			const afterRemoteDelete = await fsService.listSubscriptions({ chatId: 'chat-fs' });
			expect(afterRemoteDelete).toHaveLength(0);
		});

		it('preserves pending schedule updates across listSubscriptions when durable update fails', async () => {
			const storedDocs = new Map();
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({
							get: async () => ({
								forEach: (cb) => {
									for (const [id, data] of storedDocs.entries()) {
										cb({ id, data: () => data, ref: { delete: async () => storedDocs.delete(id) } });
									}
								},
							}),
						}),
						doc: (id) => ({
							set: async (data) => { storedDocs.set(id, data); },
							update: async () => { throw new Error('Firestore transient write error'); },
							get: async () => ({ exists: storedDocs.has(id), data: () => storedDocs.get(id) }),
						}),
					}),
				}),
			});

			const { subscription } = await fsService.createSubscription({
				chatId: 'chat-upd',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			const oldNext = new Date(Date.now() - 60000);
			storedDocs.get(subscription.subscriptionId).nextRunAt = oldNext;

			await fsService.markRunResult({
				chatId: 'chat-upd',
				subscriptionId: subscription.subscriptionId,
				jobId: 'job-99',
				summary: 'dispatched',
			});

			const listed = await fsService.listSubscriptions({ chatId: 'chat-upd' });
			expect(listed).toHaveLength(1);
			expect(new Date(listed[0].nextRunAt).getTime()).toBeGreaterThan(Date.now());
			expect(listed[0].lastJobId).toBe('job-99');
		});

		it('throws 503 with a sanitized error category when durable Firestore cancellation fails', async () => {
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({
							get: async () => {
								throw Object.assign(new Error('projects/secret-proj/databases/(default) PERMISSION_DENIED'), { code: 7 });
							},
						}),
					}),
				}),
			});
			await expect(
				fsService.deleteSubscription({ chatId: 'chat-err', all: true }),
			).rejects.toMatchObject({
				statusCode: 503,
				code: 'CHAT_SUBSCRIPTION_STORAGE_UNAVAILABLE',
				message: expect.stringContaining('(permission_denied)'),
			});
			await expect(
				fsService.deleteSubscription({ chatId: 'chat-err', all: true }),
			).rejects.toMatchObject({
				message: expect.not.stringContaining('secret-proj'),
			});
		});

		it('enforces per-chat subscription cap under concurrent distinct creates', async () => {
			const results = await Promise.allSettled(
				Array.from({ length: MAX_SUBSCRIPTIONS_PER_CHAT + 3 }, (_, idx) => service.createSubscription({
					chatId: 'chat-race',
					type: 'analysis',
					params: { symbols: `BINANCE:RACE${idx}` },
					intervalMs: '4h',
				})),
			);
			const fulfilled = results.filter((r) => r.status === 'fulfilled');
			const rejected = results.filter((r) => r.status === 'rejected');
			expect(fulfilled).toHaveLength(MAX_SUBSCRIPTIONS_PER_CHAT);
			expect(rejected).toHaveLength(3);
		});

		it('rejects explicit null for timeframe, scans, and exchange instead of coercing', async () => {
			await expect(
				service.createSubscription({
					chatId: 'chat-null',
					type: 'scanner',
					params: { scans: ['top_gainers'], timeframe: null },
					intervalMs: '4h',
				}),
			).rejects.toThrow(/timeframe must be a non-empty string/i);

			await expect(
				service.createSubscription({
					chatId: 'chat-null',
					type: 'scanner',
					params: { scans: null, timeframe: '4h' },
					intervalMs: '4h',
				}),
			).rejects.toThrow(/scans must be an array or comma-separated string/i);

			await expect(
				service.createSubscription({
					chatId: 'chat-null',
					type: 'scanner',
					params: { scans: ['top_gainers'], exchange: null },
					intervalMs: '4h',
				}),
			).rejects.toThrow(/exchange must be a non-empty string/i);
		});

		it('rejects analysis subscriptions exceeding 50 distinct symbols', async () => {
			const symbols = Array.from({ length: 51 }, (_, idx) => `BINANCE:COIN${idx}USDT`);
			await expect(
				service.createSubscription({
					chatId: 'chat-sym-cap',
					type: 'analysis',
					params: { symbols },
					intervalMs: '4h',
				}),
			).rejects.toThrow(/Too many symbols \(51\)/i);
		});

		it('rejects malformed qualified symbols using parseSymbolIdentifier parity', async () => {
			for (const badSymbol of ['BINANCE:', 'BINANCE:BTC:USDT', `BINANCE:${'A'.repeat(31)}`]) {
				await expect(
					service.createSubscription({
						chatId: 'chat-bad-sym',
						type: 'analysis',
						params: { symbols: [badSymbol] },
						intervalMs: '4h',
					}),
				).rejects.toThrow(/EXCHANGE:SYMBOL/i);
			}
		});

		it('preserves memory-fallback creates across subsequent empty Firestore reads and supports deletion', async () => {
			let failWrite = true;
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({
							get: async () => {
								if (failWrite) {
									throw new Error('transient Firestore outage');
								}
								return { forEach: () => {} };
							},
						}),
					}),
				}),
			});

			const { subscription, created } = await fsService.createSubscription({
				chatId: 'chat-fallback',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(created).toBe(true);

			// Subsequent healthy Firestore read returns no docs; pending create must survive.
			failWrite = false;
			const listed = await fsService.listSubscriptions({ chatId: 'chat-fallback' });
			expect(listed).toHaveLength(1);
			expect(listed[0].subscriptionId).toBe(subscription.subscriptionId);

			// Pending memory create can still be deleted cleanly.
			const del = await fsService.deleteSubscription({
				chatId: 'chat-fallback',
				subscriptionId: subscription.subscriptionId,
			});
			expect(del.deleted).toBe(1);
			await expect(fsService.listSubscriptions({ chatId: 'chat-fallback' })).resolves.toHaveLength(0);
		});

		it('does not serve stale memory cache hits when Firestore subscription was deleted by another replica', async () => {
			const storedDocs = new Map();
			const makeDocSnapshot = (id, data) => ({ id, data: () => ({ ...data }) });
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: (_f, _op, val) => ({
							get: async () => ({
								forEach: (cb) => {
									for (const [id, data] of storedDocs.entries()) {
										if (data.chatId === val) cb(makeDocSnapshot(id, data));
									}
								},
							}),
						}),
						doc: (id) => ({
							set: async (data) => {
								storedDocs.set(id, { ...data });
							},
						}),
					}),
				}),
			});

			const first = await fsService.createSubscription({
				chatId: 'chat-replica',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(first.created).toBe(true);

			// Simulate cancellation on another replica directly in Firestore.
			storedDocs.clear();

			const second = await fsService.createSubscription({
				chatId: 'chat-replica',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(second.created).toBe(true);
			expect(second.subscription.subscriptionId).not.toBe(first.subscription.subscriptionId);
		});

		it('keeps expiresAt beyond nextRunAt when interval exceeds ALERT_STORAGE_RETENTION_DAYS', async () => {
			process.env.ALERT_STORAGE_RETENTION_DAYS = '90';
			const res = await service.createSubscription({
				chatId: 'chat-long-ttl',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '100d',
			});
			expect(res.created).toBe(true);
			expect(new Date(res.subscription.expiresAt).getTime()).toBeGreaterThan(
				new Date(res.subscription.nextRunAt).getTime(),
			);
			const listed = await service.listSubscriptions({ chatId: 'chat-long-ttl' });
			expect(listed).toHaveLength(1);
		});

		it('counts pending memory-fallback creates against MAX_SUBSCRIPTIONS_PER_CHAT after Firestore recovers', async () => {
			let failWrite = true;
			const storedDocs = new Map();
			const makeDocSnapshot = (id, data) => ({ id, data: () => ({ ...data }) });
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: (_f, _op, val) => ({
							get: async () => {
								if (failWrite) throw new Error('transient outage');
								return {
									forEach: (cb) => {
										for (const [id, data] of storedDocs.entries()) {
											if (data.chatId === val) cb(makeDocSnapshot(id, data));
										}
									},
								};
							},
						}),
						doc: (id) => ({
							set: async (data) => {
								if (failWrite) throw new Error('transient outage');
								storedDocs.set(id, { ...data });
							},
						}),
					}),
				}),
			});

			// Create 1 fallback subscription while Firestore write fails.
			const fallbackRes = await fsService.createSubscription({
				chatId: 'chat-cap-recover',
				type: 'analysis',
				params: { symbols: ['BINANCE:COIN0USDT'] },
				intervalMs: '4h',
			});
			expect(fallbackRes.created).toBe(true);

			// Recover Firestore: remaining 9 slots succeed, 10th durable (11th total) must reject.
			failWrite = false;
			for (let idx = 1; idx < MAX_SUBSCRIPTIONS_PER_CHAT; idx += 1) {
				await fsService.createSubscription({
					chatId: 'chat-cap-recover',
					type: 'analysis',
					params: { symbols: [`BINANCE:COIN${idx}USDT`] },
					intervalMs: '4h',
				});
			}

			await expect(
				fsService.createSubscription({
					chatId: 'chat-cap-recover',
					type: 'analysis',
					params: { symbols: ['BINANCE:OVERCAPUSDT'] },
					intervalMs: '4h',
				}),
			).rejects.toThrow(/already has 10 subscriptions/i);

			const listed = await fsService.listSubscriptions({ chatId: 'chat-cap-recover', limit: 20 });
			expect(listed).toHaveLength(MAX_SUBSCRIPTIONS_PER_CHAT);
		});

		it('returns empty list for blank chatId without leaking other chats', async () => {
			await service.createSubscription({
				chatId: 'chat-secret',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			await expect(service.listSubscriptions({ chatId: '' })).resolves.toEqual([]);
			await expect(service.listSubscriptions({ chatId: '   ' })).resolves.toEqual([]);
		});

		it('prunes deleted subscription on Firestore NOT_FOUND in markRunResult instead of retaining pending updates', async () => {
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({ get: async () => ({ forEach: () => {} }) }),
						doc: () => ({
							set: async () => {},
							update: async () => {
								const err = new Error('5 NOT_FOUND: no entity to update');
								err.code = 5;
								throw err;
							},
						}),
					}),
				}),
			});
			const { subscription } = await fsService.createSubscription({
				chatId: 'chat-nf',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			const updated = await fsService.markRunResult({
				chatId: 'chat-nf',
				subscriptionId: subscription.subscriptionId,
				jobId: 'job-nf',
				summary: 'done',
			});
			expect(updated).toBe(false);
			expect(fsService._pendingScheduleUpdates.has(subscription.subscriptionId)).toBe(false);
			expect(fsService._byId.has(subscription.subscriptionId)).toBe(false);
		});

		it('reconciles a never-persisted pending create when markRunResult hits Firestore NOT_FOUND and storage has recovered', async () => {
			let setAttempts = 0;
			const persistedDocs = new Map();
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({
							get: async () => ({
								forEach: (cb) => {
									for (const [id, data] of persistedDocs.entries()) {
										cb({ id, data: () => data });
									}
								},
							}),
						}),
						doc: (id) => ({
							get: async () => ({ exists: persistedDocs.has(id), data: () => persistedDocs.get(id) }),
							set: async (data) => {
								setAttempts += 1;
								if (setAttempts === 1) {
									throw new Error('transient write outage');
								}
								persistedDocs.set(id, data);
							},
							update: async () => {
								if (!persistedDocs.has(id)) {
									const err = new Error('5 NOT_FOUND: no entity to update');
									err.code = 5;
									throw err;
								}
							},
						}),
					}),
				}),
			});

			const { subscription, created } = await fsService.createSubscription({
				chatId: 'chat-pending-reconcile',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(created).toBe(true);
			expect(fsService._pendingCreates.has(subscription.subscriptionId)).toBe(true);

			const beforeRunMs = Date.now();
			const updated = await fsService.markRunResult({
				chatId: 'chat-pending-reconcile',
				subscriptionId: subscription.subscriptionId,
				jobId: 'job-reconciled',
				summary: 'ok',
			});
			expect(updated).toBe(true);
			expect(setAttempts).toBe(2);
			expect(fsService._pendingCreates.has(subscription.subscriptionId)).toBe(false);
			expect(fsService._pendingScheduleUpdates.has(subscription.subscriptionId)).toBe(false);
			expect(persistedDocs.has(subscription.subscriptionId)).toBe(true);
			const saved = persistedDocs.get(subscription.subscriptionId);
			expect(saved.subscriptionId).toBeUndefined();
			expect(saved.lastJobId).toBe('job-reconciled');
			expect(saved.lastResultSummary).toBe('ok');
			expect(saved.nextRunAt.getTime()).toBeGreaterThan(beforeRunMs + (3 * 60 * 60 * 1000));
			const listed = await fsService.listSubscriptions({ chatId: 'chat-pending-reconcile' });
			expect(listed).toHaveLength(1);
			expect(listed[0].subscriptionId).toBe(subscription.subscriptionId);
			expect(listed[0].lastJobId).toBe('job-reconciled');
		});

		it('retains a pending create in memory when markRunResult hits NOT_FOUND and reconciliation write fails', async () => {
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({ get: async () => ({ forEach: () => {} }) }),
						doc: () => ({
							set: async () => {
								throw new Error('still unavailable');
							},
							update: async () => {
								const err = new Error('5 NOT_FOUND: no entity to update');
								err.code = 5;
								throw err;
							},
						}),
					}),
				}),
			});

			const { subscription } = await fsService.createSubscription({
				chatId: 'chat-pending-retain',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(fsService._pendingCreates.has(subscription.subscriptionId)).toBe(true);

			const beforeRunMs = Date.now();
			const updated = await fsService.markRunResult({
				chatId: 'chat-pending-retain',
				subscriptionId: subscription.subscriptionId,
				jobId: 'job-retained',
				summary: 'ok',
			});
			expect(updated).toBe(true);
			expect(fsService._pendingCreates.has(subscription.subscriptionId)).toBe(true);
			expect(fsService._pendingScheduleUpdates.has(subscription.subscriptionId)).toBe(false);
			const listed = await fsService.listSubscriptions({ chatId: 'chat-pending-retain' });
			expect(listed).toHaveLength(1);
			expect(listed[0].subscriptionId).toBe(subscription.subscriptionId);
			expect(listed[0].lastJobId).toBe('job-retained');
			expect(listed[0].lastResultSummary).toBe('ok');
			expect(new Date(listed[0].nextRunAt).getTime()).toBeGreaterThan(beforeRunMs + (3 * 60 * 60 * 1000));
		});

		it('does not mutate or evict another chat pending create when markRunResult receives a mismatched chatId', async () => {
			let updateCalled = false;
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({ get: async () => ({ forEach: () => {} }) }),
						doc: () => ({
							set: async () => {
								throw new Error('transient outage');
							},
							update: async () => {
								updateCalled = true;
							},
						}),
					}),
				}),
			});

			const { subscription } = await fsService.createSubscription({
				chatId: 'chat-owner',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			const updated = await fsService.markRunResult({
				chatId: 'chat-other',
				subscriptionId: subscription.subscriptionId,
				jobId: 'job-wrong-chat',
				summary: 'nope',
			});
			expect(updated).toBe(false);
			expect(updateCalled).toBe(false);
			expect(fsService._pendingCreates.has(subscription.subscriptionId)).toBe(true);
			const ownerList = await fsService.listSubscriptions({ chatId: 'chat-owner' });
			expect(ownerList).toHaveLength(1);
			expect(ownerList[0].lastJobId).toBeNull();
		});

		it('serializes concurrent deleteSubscription and markRunResult so reconciliation never resurrects a cancelled subscription', async () => {
			let setAttempts = 0;
			const persistedDocs = new Map();
			let releaseReconcileSet;
			const reconcileStarted = new Promise((resolve) => {
				releaseReconcileSet = resolve;
			});
			let resolveWriteGate;
			const writeGate = new Promise((resolve) => {
				resolveWriteGate = resolve;
			});

			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({
							get: async () => ({
								forEach: (cb) => {
									for (const [id, data] of persistedDocs.entries()) {
										cb({
											id,
											data: () => data,
											ref: { delete: async () => persistedDocs.delete(id) },
										});
									}
								},
							}),
						}),
						doc: (id) => ({
							set: async (data) => {
								setAttempts += 1;
								if (setAttempts === 1) {
									throw new Error('initial create failed');
								}
								releaseReconcileSet();
								await writeGate;
								persistedDocs.set(id, data);
							},
							update: async () => {
								const err = new Error('5 NOT_FOUND: no entity to update');
								err.code = 5;
								throw err;
							},
						}),
					}),
				}),
			});

			const { subscription } = await fsService.createSubscription({
				chatId: 'chat-concurrent-del',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});

			const markPromise = fsService.markRunResult({
				chatId: 'chat-concurrent-del',
				subscriptionId: subscription.subscriptionId,
				jobId: 'job-race',
				summary: 'done',
			});
			await reconcileStarted;
			const deletePromise = fsService.deleteSubscription({
				chatId: 'chat-concurrent-del',
				subscriptionId: subscription.subscriptionId,
			});
			resolveWriteGate();

			const [markRes, deleteRes] = await Promise.all([markPromise, deletePromise]);
			expect(markRes).toBe(true);
			expect(deleteRes.deleted).toBe(1);
			expect(persistedDocs.size).toBe(0);
			const finalList = await fsService.listSubscriptions({ chatId: 'chat-concurrent-del' });
			expect(finalList).toHaveLength(0);
		});

		it('returns false from markRunResult in memory-only mode when subscription does not exist', async () => {
			await expect(service.markRunResult({
				chatId: 'chat-1',
				subscriptionId: 'nonexistent-sub-id',
				jobId: 'job-1',
				summary: 'done',
			})).resolves.toBe(false);
		});

		it('deduplicates refreshed durable subscription instead of creating a duplicate when transaction fails before list succeeds', async () => {
			const persistedDocs = new Map();
			let failTx = false;
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					runTransaction: async (fn) => {
						if (failTx) {
							throw new Error('transient transaction failure');
						}
						const tx = {
							get: async () => ({
								forEach: (cb) => {
									for (const [id, data] of persistedDocs.entries()) {
										cb({ id, data: () => data });
									}
								},
							}),
							set: (ref, data) => {
								persistedDocs.set(ref.id, data);
							},
						};
						return fn(tx);
					},
					collection: () => ({
						where: () => ({
							get: async () => ({
								forEach: (cb) => {
									for (const [id, data] of persistedDocs.entries()) {
										cb({ id, data: () => data });
									}
								},
							}),
						}),
						doc: (id) => ({ id }),
					}),
				}),
			});

			const initial = await fsService.createSubscription({
				chatId: 'chat-tx-fallback',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(initial.created).toBe(true);

			// Simulate cold replica or stale cache while transaction fails transiently
			// and subsequent listSubscriptions() read succeeds.
			fsService.resetForTests();
			failTx = true;

			const repeated = await fsService.createSubscription({
				chatId: 'chat-tx-fallback',
				type: 'scanner',
				params: { scans: 'top_gainers' },
				intervalMs: '4h',
			});
			expect(repeated.created).toBe(false);
			expect(repeated.subscription.subscriptionId).toBe(initial.subscription.subscriptionId);
			expect(fsService._pendingCreates.size).toBe(0);
			const listed = await fsService.listSubscriptions({ chatId: 'chat-tx-fallback' });
			expect(listed).toHaveLength(1);
			expect(listed[0].subscriptionId).toBe(initial.subscription.subscriptionId);
		});

		it('accepts single-character bare analysis tickers such as F, T, and C while rejecting malformed tokens', () => {
			const out = service.validateParams('analysis', { symbols: 'f, T, C', exchange: 'nyse' });
			expect(out.symbols).toEqual(['NYSE:F', 'NYSE:T', 'NYSE:C']);
			expect(() => service.validateParams('analysis', { symbols: ':' })).toThrow(ChatSubscriptionValidationError);
			expect(() => service.validateParams('analysis', { symbols: 'NYSE:' })).toThrow(ChatSubscriptionValidationError);
		});

		it('records sanitized read failures and recovery via FirestoreWriteMetricsService', async () => {
			const permError = Object.assign(new Error('sensitive-project-detail'), { code: 7 });
			let failList = true;
			const fsService = new ChatSubscriptionService({
				minIntervalMs: 60 * 60 * 1000,
				isFirestoreConfigured: () => true,
				getFirestore: () => ({
					collection: () => ({
						where: () => ({
							get: async () => {
								if (failList) {
									throw permError;
								}
								return { forEach: () => {} };
							},
						}),
					}),
				}),
			});

			await fsService.listSubscriptions({ chatId: 'chat-metrics' });
			const degraded = firestoreWriteMetricsService.getReadSnapshot();
			expect(degraded).toMatchObject({
				readHealth: 'degraded',
				readsFailed: 1,
				lastErrorCategory: 'permission_denied',
				byDomain: { chatSubscriptions: { failure: 1, success: 0 } },
			});
			expect(JSON.stringify(degraded)).not.toContain('sensitive-project-detail');

			failList = false;
			await fsService.listSubscriptions({ chatId: 'chat-metrics' });
			const recovered = firestoreWriteMetricsService.getReadSnapshot();
			expect(recovered).toMatchObject({
				readHealth: 'healthy',
				readsFailed: 1,
				readsSucceeded: 1,
				consecutiveReadFailures: 0,
				byDomain: { chatSubscriptions: { failure: 1, success: 1 } },
			});
		});
	});
});
