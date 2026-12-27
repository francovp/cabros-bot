'use strict';

const EquityMarketDataService = require('../../src/services/storage/EquityMarketDataService');

describe('EquityMarketDataService', () => {
	const originalFetch = global.fetch;

	beforeEach(() => {
		jest.clearAllMocks();
		EquityMarketDataService._resetPacerForTesting();
		EquityMarketDataService._resetReadinessForTesting();
		EquityMarketDataService._resetCircuitBreakerForTesting();
		delete process.env.ENABLE_EQUITY_MARKET_DATA;
		delete process.env.EQUITY_MARKET_DATA_PROVIDER;
		delete process.env.TWELVE_DATA_API_KEY;
		delete process.env.TWELVE_DATA_BASE_URL;
		delete process.env.EQUITY_MARKET_DATA_TIMEOUT_MS;
		process.env.EQUITY_MARKET_DATA_RPM = '0';
		delete process.env.TWELVE_DATA_RPM;
		delete process.env.CIRCUIT_BREAKER_THRESHOLD;
		delete process.env.CIRCUIT_BREAKER_COOLDOWN_MS;
		delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
	});

	afterEach(() => {
		global.fetch = originalFetch;
		EquityMarketDataService._resetPacerForTesting();
		EquityMarketDataService._resetReadinessForTesting();
		EquityMarketDataService._resetCircuitBreakerForTesting();
		process.env.EQUITY_MARKET_DATA_RPM = '0';
		delete process.env.TWELVE_DATA_RPM;
		delete process.env.CIRCUIT_BREAKER_THRESHOLD;
		delete process.env.CIRCUIT_BREAKER_COOLDOWN_MS;
		delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
	});

	function configure() {
		process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
		process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
		process.env.TWELVE_DATA_API_KEY = 'test-key';
	}

	it('fails closed and reports disabled when the provider is not configured', async () => {
		global.fetch = jest.fn();

		expect(EquityMarketDataService.getStatus()).toMatchObject({
			enabled: false,
			configured: false,
			ready: false,
			status: 'disabled',
		});
		await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
			.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.NOT_CONFIGURED });
		expect(global.fetch).not.toHaveBeenCalled();
	});

	it('requests a quote with exchange-qualified parameters and header authentication', async () => {
		configure();
		global.fetch = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ status: 'ok', close: '150.25' }),
		});

		await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
			.resolves.toBe(150.25);

		const [requestUrl, requestOptions] = global.fetch.mock.calls[0];
		const parsedUrl = new URL(requestUrl);
		expect(parsedUrl.pathname).toBe('/quote');
		expect(parsedUrl.searchParams.get('symbol')).toBe('AAPL');
		expect(parsedUrl.searchParams.get('exchange')).toBe('NASDAQ');
		expect(parsedUrl.search).not.toContain('test-key');
		expect(requestOptions.headers.Authorization).toBe('apikey test-key');
	});

	it('returns structured quote with price, change, percentChange and currency via getQuote', async () => {
		configure();
		global.fetch = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({
				status: 'ok',
				symbol: 'NVDA',
				name: 'NVIDIA Corp',
				exchange: 'NASDAQ',
				currency: 'USD',
				close: '125.50',
				change: '2.85',
				percent_change: '2.32',
				is_market_open: true,
				datetime: '2026-08-24 16:00:00',
			}),
		});

		const quote = await EquityMarketDataService.getQuote({ symbol: 'NVDA', exchange: 'NASDAQ' });
		expect(quote).toEqual({
			symbol: 'NVDA',
			name: 'NVIDIA Corp',
			exchange: 'NASDAQ',
			currency: 'USD',
			price: 125.5,
			change: 2.85,
			percentChange: 2.32,
			isMarketOpen: true,
			datetime: '2026-08-24 16:00:00',
		});
	});

	it('maps and orders historical bars for the outcome evaluator', async () => {
		configure();
		global.fetch = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({
				status: 'ok',
				values: [
					{ datetime: '2026-08-02 15:00:00', open: '102', high: '104', low: '101', close: '103' },
					{ datetime: '2026-08-02 14:00:00', open: '100', high: '103', low: '99', close: '102' },
				],
			}),
		});

		const startTime = Date.parse('2026-08-02T14:00:00Z');
		const bars = await EquityMarketDataService.getHistoricalBars({
			symbol: 'TSM',
			exchange: 'BATS',
			interval: '1h',
			startTime,
			endTime: Date.parse('2026-08-02T15:00:00Z'),
		});

		expect(bars).toEqual([
			[startTime, '100', '103', '99', '102'],
			[startTime + 60 * 60 * 1000, '102', '104', '101', '103'],
		]);
		const [requestUrl] = global.fetch.mock.calls[0];
		const parsedUrl = new URL(requestUrl);
		expect(parsedUrl.pathname).toBe('/time_series');
		expect(parsedUrl.searchParams.get('interval')).toBe('1h');
		expect(parsedUrl.searchParams.get('exchange')).toBe('BATS');
		expect(parsedUrl.searchParams.get('adjust')).toBe('none');
	});

	it('forwards explicit adjust=splits and rejects unsupported adjust values', async () => {
		configure();
		global.fetch = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({
				status: 'ok',
				values: [
					{ datetime: '2026-08-02 14:00:00', open: '50', high: '51', low: '49', close: '50.5' },
				],
			}),
		});

		const startTime = Date.parse('2026-08-02T14:00:00Z');
		await EquityMarketDataService.getHistoricalBars({
			symbol: 'NVDA',
			exchange: 'NASDAQ',
			interval: '1h',
			adjust: 'splits',
			startTime,
			endTime: Date.parse('2026-08-02T15:00:00Z'),
		});

		const parsedUrl = new URL(global.fetch.mock.calls[0][0]);
		expect(parsedUrl.searchParams.get('adjust')).toBe('splits');

		await expect(EquityMarketDataService.getHistoricalBars({
			symbol: 'NVDA',
			exchange: 'NASDAQ',
			interval: '1h',
			adjust: 'magic',
			startTime,
			endTime: Date.parse('2026-08-02T15:00:00Z'),
		})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.INVALID_RESPONSE });
	});

	it('classifies provider rate limits without leaking the response', async () => {
		configure();
		global.fetch = jest.fn().mockResolvedValue({
			ok: false,
			status: 429,
			json: async () => ({ status: 'error', code: 429, message: 'quota exceeded' }),
		});

		await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
			.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.RATE_LIMITED });
	});

	it('aborts slow provider requests within the caller timeout budget', async () => {
		configure();
		global.fetch = jest.fn((requestUrl, requestOptions) => new Promise((resolve, reject) => {
			requestOptions.signal.addEventListener('abort', () => {
				const error = new Error('aborted');
				error.name = 'AbortError';
				reject(error);
			});
		}));

		await expect(EquityMarketDataService.getEntryPrice({
			symbol: 'AAPL',
			exchange: 'NASDAQ',
			timeoutMs: 5,
		})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.TIMEOUT });
	});

	describe('Exchange support for NYSE, AMEX, NYSE ARCA, FX_IDC, and SPCFD', () => {
		it('includes BATS, NASDAQ, NYSE, AMEX, NYSE ARCA, FX_IDC, and SPCFD in SUPPORTED_EXCHANGES', () => {
			expect(EquityMarketDataService.SUPPORTED_EXCHANGES).toEqual(['BATS', 'NASDAQ', 'NYSE', 'AMEX', 'NYSE ARCA', 'FX_IDC', 'SPCFD']);
		});

		it('identifies NYSE, AMEX, NYSE ARCA, FX_IDC, and SPCFD as supported exchanges', () => {
			expect(EquityMarketDataService.isSupportedExchange('NYSE')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('AMEX')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('NYSE ARCA')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('NYSE_ARCA')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('ARCA')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('BATS')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('NASDAQ')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('NASDAQ_DLY')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('FX_IDC')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('FX')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('FOREX')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('SPCFD')).toBe(true);
			expect(EquityMarketDataService.isSupportedExchange('UNKNOWN')).toBe(false);
			expect(EquityMarketDataService.isSupportedExchange('BINANCE')).toBe(false);
			expect(EquityMarketDataService.isSupportedExchange('')).toBe(false);
			expect(EquityMarketDataService.isSupportedExchange(null)).toBe(false);
		});

		it('normalizes symbols correctly for forex and parenthetical timeframe suffixes', () => {
			expect(EquityMarketDataService.normalizeSymbol('USDCLP')).toBe('USD/CLP');
			expect(EquityMarketDataService.normalizeSymbol('USDCLP(D)')).toBe('USD/CLP');
			expect(EquityMarketDataService.normalizeSymbol('EURUSD')).toBe('EUR/USD');
			expect(EquityMarketDataService.normalizeSymbol('SPX(D)')).toBe('SPX');
			expect(EquityMarketDataService.normalizeSymbol('NDX(1h)')).toBe('NDX');
			expect(EquityMarketDataService.normalizeSymbol('AAPL')).toBe('AAPL');
		});

		it('resolves query exchange correctly', () => {
			expect(EquityMarketDataService.resolveQueryExchange('NASDAQ_DLY')).toBe('NASDAQ');
			expect(EquityMarketDataService.resolveQueryExchange('NYSE_ARCA')).toBe('NYSE ARCA');
			expect(EquityMarketDataService.resolveQueryExchange('FX_IDC')).toBeUndefined();
			expect(EquityMarketDataService.resolveQueryExchange('FX')).toBeUndefined();
			expect(EquityMarketDataService.resolveQueryExchange('SPCFD')).toBeUndefined();
			expect(EquityMarketDataService.resolveQueryExchange('UNKNOWN')).toBeUndefined();
			expect(EquityMarketDataService.resolveQueryExchange('NYSE')).toBe('NYSE');
		});

		it('fetches quotes for FX_IDC, SPCFD, and NASDAQ_DLY symbols with proper symbol normalization and no exchange parameter for FX/CFD', async () => {
			configure();
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '950.50' }),
			});

			const fxPrice = await EquityMarketDataService.getEntryPrice({ symbol: 'USDCLP(D)', exchange: 'FX_IDC' });
			expect(fxPrice).toBe(950.50);
			const fxUrl = new URL(global.fetch.mock.calls[0][0]);
			expect(fxUrl.searchParams.get('symbol')).toBe('USD/CLP');
			expect(fxUrl.searchParams.get('exchange')).toBeNull();

			const spcfdPrice = await EquityMarketDataService.getEntryPrice({ symbol: 'SPX(D)', exchange: 'SPCFD' });
			expect(spcfdPrice).toBe(950.50);
			const spcfdUrl = new URL(global.fetch.mock.calls[1][0]);
			expect(spcfdUrl.searchParams.get('symbol')).toBe('SPX');
			expect(spcfdUrl.searchParams.get('exchange')).toBeNull();

			const nasdaqDlyPrice = await EquityMarketDataService.getEntryPrice({ symbol: 'NDX(D)', exchange: 'NASDAQ_DLY' });
			expect(nasdaqDlyPrice).toBe(950.50);
			const nasdaqDlyUrl = new URL(global.fetch.mock.calls[2][0]);
			expect(nasdaqDlyUrl.searchParams.get('symbol')).toBe('NDX');
			expect(nasdaqDlyUrl.searchParams.get('exchange')).toBe('NASDAQ');
		});

		it('fetches quotes for NYSE and AMEX symbols with normalized exchange parameters', async () => {
			configure();
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '175.50' }),
			});

			const nysePrice = await EquityMarketDataService.getEntryPrice({ symbol: 'TSM', exchange: 'NYSE' });
			expect(nysePrice).toBe(175.50);
			expect(new URL(global.fetch.mock.calls[0][0]).searchParams.get('exchange')).toBe('NYSE');

			const amexPrice = await EquityMarketDataService.getEntryPrice({ symbol: 'SPY', exchange: 'AMEX' });
			expect(amexPrice).toBe(175.50);
			expect(new URL(global.fetch.mock.calls[1][0]).searchParams.get('exchange')).toBe('AMEX');

			const arcaPrice = await EquityMarketDataService.getEntryPrice({ symbol: 'SPY', exchange: 'NYSE_ARCA' });
			expect(arcaPrice).toBe(175.50);
			expect(new URL(global.fetch.mock.calls[2][0]).searchParams.get('exchange')).toBe('NYSE ARCA');

			const arcaAliasPrice = await EquityMarketDataService.getEntryPrice({ symbol: 'SPY', exchange: 'ARCA' });
			expect(arcaAliasPrice).toBe(175.50);
			expect(new URL(global.fetch.mock.calls[3][0]).searchParams.get('exchange')).toBe('NYSE ARCA');
		});

		it('fetches historical bars for NYSE and AMEX symbols', async () => {
			configure();
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({
					status: 'ok',
					values: [
						{ datetime: '2026-08-02 15:00:00', open: '170', high: '176', low: '169', close: '175.5' },
					],
				}),
			});

			const startTime = Date.parse('2026-08-02T14:00:00Z');
			const bars = await EquityMarketDataService.getHistoricalBars({
				symbol: 'TSM',
				exchange: 'NYSE',
				interval: '1h',
				startTime,
				endTime: Date.parse('2026-08-02T16:00:00Z'),
			});

			expect(bars).toEqual([
				[Date.parse('2026-08-02T15:00:00Z'), '170', '176', '169', '175.5'],
			]);
			expect(new URL(global.fetch.mock.calls[0][0]).searchParams.get('exchange')).toBe('NYSE');
		});

		it('correctly classifies transient and structural reasons', () => {
			expect(EquityMarketDataService.isTransientReason(EquityMarketDataService.REASONS.RATE_LIMITED)).toBe(true);
			expect(EquityMarketDataService.isTransientReason(EquityMarketDataService.REASONS.TIMEOUT)).toBe(true);
			expect(EquityMarketDataService.isTransientReason(EquityMarketDataService.REASONS.UNAVAILABLE)).toBe(true);
			expect(EquityMarketDataService.isTransientReason(EquityMarketDataService.REASONS.NO_DATA)).toBe(false);

			expect(EquityMarketDataService.isStructuralReason(EquityMarketDataService.REASONS.NOT_CONFIGURED)).toBe(true);
			expect(EquityMarketDataService.isStructuralReason(EquityMarketDataService.REASONS.MISCONFIGURED)).toBe(true);
			expect(EquityMarketDataService.isStructuralReason(EquityMarketDataService.REASONS.INVALID_RESPONSE)).toBe(true);
			expect(EquityMarketDataService.isStructuralReason(EquityMarketDataService.REASONS.NO_DATA)).toBe(true);
			expect(EquityMarketDataService.isStructuralReason('unparseable_symbol')).toBe(true);
			expect(EquityMarketDataService.isStructuralReason('unsupported_exchange')).toBe(true);
		});

		it('extracts Retry-After header on 429 responses into EquityMarketDataError', async () => {
			configure();
			EquityMarketDataService._resetPacerForTesting();

			const mockHeaders = new Map();
			mockHeaders.set('retry-after', '15');

			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 429,
				statusText: 'Too Many Requests',
				headers: {
					get: (name) => mockHeaders.get(name.toLowerCase()) || null,
				},
				json: async () => ({ code: 429, message: 'You have reached your API call rate limit' }),
			});

			try {
				await EquityMarketDataService.getQuote({ symbol: 'AAPL', exchange: 'NASDAQ' });
				throw new Error('Expected getQuote to throw');
			} catch (err) {
				expect(err).toBeInstanceOf(EquityMarketDataService.EquityMarketDataError);
				expect(err.reason).toBe(EquityMarketDataService.REASONS.RATE_LIMITED);
				expect(err.retryAfterSeconds).toBe(15);
				expect(err.status).toBe(429);
			}
		});

		it('paces outbound requests when RPM is configured', async () => {
			configure();
			process.env.EQUITY_MARKET_DATA_RPM = '60'; // 1 request per second
			EquityMarketDataService._resetPacerForTesting();

			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '150.00' }),
			});

			const startTime = Date.now();
			await EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' });
			await EquityMarketDataService.getEntryPrice({ symbol: 'MSFT', exchange: 'NASDAQ' });
			const elapsed = Date.now() - startTime;

			// Second request should have waited for at least ~900ms due to pacing
			expect(elapsed).toBeGreaterThanOrEqual(850);
			expect(global.fetch).toHaveBeenCalledTimes(2);

			EquityMarketDataService._resetPacerForTesting();
		});

		it('consumes Remote Config RPM override', () => {
			configure();
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			const RemoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');
			RemoteConfigService._setRemoteOverridesForTesting({
				EQUITY_MARKET_DATA_RPM: 30,
			});

			expect(EquityMarketDataService.getStatus().rpm).toBe(30);
			RemoteConfigService._resetForTesting();
			delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
		});

		it('serializes concurrent pacing reservations across simultaneous requests', async () => {
			configure();
			process.env.EQUITY_MARKET_DATA_RPM = '120'; // 500ms interval
			EquityMarketDataService._resetPacerForTesting();

			global.fetch = jest.fn().mockImplementation(async () => ({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '100.00' }),
			}));

			const start = Date.now();
			const results = await Promise.all([
				EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }),
				EquityMarketDataService.getEntryPrice({ symbol: 'MSFT', exchange: 'NASDAQ' }),
			]);
			const duration = Date.now() - start;

			expect(results).toEqual([100, 100]);
			expect(duration).toBeGreaterThanOrEqual(400);
			expect(global.fetch).toHaveBeenCalledTimes(2);

			EquityMarketDataService._resetPacerForTesting();
		});

		it('fails fast when pacing wait exceeds caller timeout budget', async () => {
			configure();
			process.env.EQUITY_MARKET_DATA_RPM = '6'; // 10,000ms interval
			EquityMarketDataService._resetPacerForTesting();

			global.fetch = jest.fn().mockImplementation(async () => ({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '100.00' }),
			}));

			// First request occupies slot
			await EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' });

			// Second request with a tight timeout budget (e.g. 500ms) should fail with TIMEOUT
			await expect(
				EquityMarketDataService.getEntryPrice({ symbol: 'MSFT', exchange: 'NASDAQ', timeoutMs: 500 }),
			).rejects.toMatchObject({
				reason: EquityMarketDataService.REASONS.TIMEOUT,
			});

			EquityMarketDataService._resetPacerForTesting();
		});
	});

	/**
	 * Issue #1116 — truthful equity market data readiness.
	 *
	 * `configured` is derived only from credential *shape*
	 * (`enabled && provider === 'twelve-data' && apiKey.length > 0`). Reading that
	 * as "the feature works" is the lying-flag failure this repo has already had to
	 * fix twice: `firebaseRemoteConfig.ready` (#598) is true only after a proven,
	 * still-fresh load, and Firestore `readHealth` (#1285) drives
	 * `dependencies.firestore.ready` to false because shape validation reported
	 * `ready: true` while 100% of reads were rejected.
	 *
	 * A Twelve Data key that is present but typo'd, revoked, quota-exhausted, on a
	 * plan that does not cover the venue, or simply unreachable from the Render
	 * region all read as `ready: true` today. Readiness must therefore mean
	 * "proven by an observed provider call", with `unverified` as a distinct,
	 * explicitly non-healthy state for the window before any call is made.
	 */
	describe('proven provider readiness (issue #1116)', () => {
		function mockQuoteOk(close = '150.25') {
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close }),
			});
		}

		function mockAuthFailure() {
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 401,
				headers: new Map(),
				json: async () => ({ code: 401, message: 'Invalid API key' }),
			});
		}

		it('reports unverified, not ready, when credentials are shaped correctly but no call has succeeded', () => {
			configure();

			// The key has the right shape, so `configured` is true — that is a fact about
			// configuration, and it stays true. But nothing has proven the key works.
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				enabled: true,
				configured: true,
				readiness: EquityMarketDataService.READINESS.UNVERIFIED,
				ready: false,
				status: 'unverified',
				requestsAttempted: 0,
				requestsSucceeded: 0,
				requestsFailed: 0,
				lastSuccessAt: null,
				lastFailureAt: null,
				lastErrorReason: null,
			});
		});

		it('reports ready only after a provider call has actually succeeded', async () => {
			configure();
			mockQuoteOk();

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.resolves.toBe(150.25);

			expect(EquityMarketDataService.getStatus()).toMatchObject({
				configured: true,
				readiness: EquityMarketDataService.READINESS.VERIFIED,
				ready: true,
				status: 'ready',
				requestsAttempted: 1,
				requestsSucceeded: 1,
				requestsFailed: 0,
				consecutiveFailures: 0,
			});
			expect(typeof EquityMarketDataService.getStatus().lastSuccessAt).toBe('string');
		});

		it('reports degraded, not ready, when a provider call fails for a credential reason', async () => {
			configure();
			mockAuthFailure();

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.MISCONFIGURED });

			expect(EquityMarketDataService.getStatus()).toMatchObject({
				configured: true,
				readiness: EquityMarketDataService.READINESS.DEGRADED,
				ready: false,
				status: 'degraded',
				requestsAttempted: 1,
				requestsSucceeded: 0,
				requestsFailed: 1,
				consecutiveFailures: 1,
				lastErrorReason: EquityMarketDataService.REASONS.MISCONFIGURED,
			});
		});

		it('recovers to ready on a later success instead of latching degraded forever', async () => {
			configure();
			mockAuthFailure();
			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toBeDefined();

			mockQuoteOk('151.00');
			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.resolves.toBe(151.00);

			expect(EquityMarketDataService.getStatus()).toMatchObject({
				readiness: EquityMarketDataService.READINESS.VERIFIED,
				ready: true,
				status: 'ready',
				requestsAttempted: 2,
				requestsSucceeded: 1,
				requestsFailed: 1,
				consecutiveFailures: 0,
			});
		});

		it('treats the most recent failure as authoritative even after an earlier success', async () => {
			configure();
			mockQuoteOk();
			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.resolves.toBe(150.25);

			mockAuthFailure();
			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toBeDefined();

			// A key that worked once and then started failing is exactly the credential
			// rotation / quota-expiry case this status must not report as ready.
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				readiness: EquityMarketDataService.READINESS.DEGRADED,
				ready: false,
				status: 'degraded',
				consecutiveFailures: 1,
			});
		});

		it('counts every provider request across the quote and time_series paths', async () => {
			configure();
			global.fetch = jest.fn()
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					json: async () => ({ status: 'ok', close: '150.25' }),
				})
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					json: async () => ({
						status: 'ok',
						values: [{ datetime: '2026-01-02 00:00:00', open: '1', high: '2', low: '0.5', close: '1.5' }],
					}),
				});

			await EquityMarketDataService.getQuote({ symbol: 'AAPL', exchange: 'NASDAQ' });
			await EquityMarketDataService.getHistoricalBars({
				symbol: 'AAPL',
				exchange: 'NASDAQ',
				interval: '1D',
				startTime: Date.parse('2026-01-01T00:00:00Z'),
				endTime: Date.parse('2026-01-03T00:00:00Z'),
			});

			expect(EquityMarketDataService.getStatus()).toMatchObject({
				requestsAttempted: 2,
				requestsSucceeded: 2,
				requestsFailed: 0,
			});
		});

		it('keeps disabled and misconfigured distinct from provider health', async () => {
			// Disabled wins over any readiness state.
			EquityMarketDataService._recordProviderSuccess();
			process.env.ENABLE_EQUITY_MARKET_DATA = 'false';
			process.env.EQUITY_MARKET_DATA_PROVIDER = 'twelve-data';
			process.env.TWELVE_DATA_API_KEY = 'test-key';
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				enabled: false,
				configured: false,
				ready: false,
				status: 'disabled',
			});

			// Enabled but no key: misconfigured, never "degraded" and never ready, even
			// though a previous successful call is still in the window.
			process.env.ENABLE_EQUITY_MARKET_DATA = 'true';
			delete process.env.TWELVE_DATA_API_KEY;
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				enabled: true,
				configured: false,
				ready: false,
				status: 'misconfigured',
			});
		});

		it('never exposes the provider API key in the readiness snapshot', async () => {
			configure();
			process.env.TWELVE_DATA_API_KEY = 'super-secret-equity-key';
			mockQuoteOk();
			await EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' });

			expect(JSON.stringify(EquityMarketDataService.getStatus())).not.toContain('super-secret-equity-key');
		});

		it('never leaks the provider response body through the sanitized error reason', async () => {
			configure();
			global.fetch = jest.fn().mockResolvedValue({
				ok: false,
				status: 401,
				headers: new Map(),
				json: async () => ({ code: 401, message: 'Invalid API key: sk-live-DO-NOT-LEAK' }),
			});

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toBeDefined();

			const status = EquityMarketDataService.getStatus();
			expect(status.lastErrorReason).toBe(EquityMarketDataService.REASONS.MISCONFIGURED);
			expect(JSON.stringify(status)).not.toContain('DO-NOT-LEAK');
		});
	});

	describe('Circuit Breaker', () => {
		it('initializes circuit breaker in closed state with 0 failures', () => {
			configure();
			const status = EquityMarketDataService.getStatus();
			expect(status.status).toBe('unverified');
			expect(status.ready).toBe(false);
			expect(status.circuitBreaker).toEqual(expect.objectContaining({
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
			}));
		});

		it('trips circuit breaker after reaching failure threshold and fast-fails without fetch', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '3';
			global.fetch = jest.fn().mockRejectedValue(new Error('Network offline'));

			// 3 consecutive failures
			for (let i = 0; i < 3; i++) {
				await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
					.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.UNAVAILABLE });
			}
			expect(global.fetch).toHaveBeenCalledTimes(3);

			// Status should now be degraded and ready: false
			const status = EquityMarketDataService.getStatus();
			expect(status.status).toBe('degraded');
			expect(status.ready).toBe(false);
			expect(status.circuitBreaker.state).toBe('open');
			expect(status.circuitBreaker.consecutiveFailures).toBe(3);

			// 4th request must fast-fail with CIRCUIT_BREAKER_OPEN without invoking fetch
			global.fetch.mockClear();
			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({
					reason: EquityMarketDataService.REASONS.CIRCUIT_BREAKER_OPEN,
					status: 503,
				});
			expect(global.fetch).not.toHaveBeenCalled();
		});

		it('does not count NO_DATA (e.g. unknown symbol) as a circuit breaker failure', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '2';
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', values: [] }),
			});

			await expect(EquityMarketDataService.getHistoricalBars({
				symbol: 'NONEXISTENT',
				exchange: 'NASDAQ',
				interval: '1h',
				startTime: 1000,
				endTime: 2000,
			})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.NO_DATA });

			const breakerStatus = EquityMarketDataService.getCircuitBreakerStatus();
			expect(breakerStatus.state).toBe('closed');
			expect(breakerStatus.consecutiveFailures).toBe(0);
		});

		it.each([400, 404])('does not open the provider breaker after a request-specific %i response', async (status) => {
			configure();
			global.fetch = jest.fn().mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '155.00' }),
			}).mockImplementation(async () => ({
				ok: false,
				status,
				headers: new Map(),
				json: async () => ({ status: 'error', code: status, message: 'Symbol not found' }),
			}));
			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.resolves.toBe(155);

			for (let index = 0; index < 5; index += 1) {
				await expect(EquityMarketDataService.getEntryPrice({ symbol: 'BADSYMBOL', exchange: 'NASDAQ' }))
					.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.INVALID_RESPONSE });
			}

			expect(EquityMarketDataService.getCircuitBreakerStatus()).toMatchObject({
				state: 'closed',
				consecutiveFailures: 0,
			});
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'ready',
				consecutiveFailures: 0,
				requestsFailed: 5,
			});
		});

		it('releases a half-open probe when local pacing times out', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';
			global.fetch = jest.fn().mockResolvedValueOnce({
				ok: false,
				status: 429,
				headers: { get: () => '60' },
				json: async () => ({ status: 'error', code: 429, message: 'quota exceeded' }),
			});

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.RATE_LIMITED });

			const breaker = EquityMarketDataService._getCircuitBreakerForTesting();
			breaker.openedAt = new Date(Date.now() - 1500).toISOString();
			await expect(EquityMarketDataService.getEntryPrice({
				symbol: 'AAPL', exchange: 'NASDAQ', timeoutMs: 100,
			})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.TIMEOUT });

			EquityMarketDataService._resetPacerForTesting();
			global.fetch.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '155.00' }),
			});

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.resolves.toBe(155.00);
		});

		it('does not release a half-open probe lock when a stale request admitted while closed completes with 400', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';

			let resolveRequest1;
			const request1Promise = new Promise((resolve) => {
				resolveRequest1 = resolve;
			});

			global.fetch = jest.fn()
				.mockImplementationOnce(() => request1Promise)
				.mockImplementationOnce(async () => ({
					ok: false,
					status: 500,
					json: async () => ({ status: 'error', code: 500, message: 'outage' }),
				}))
				.mockImplementationOnce(() => new Promise(() => {}));

			const pendingRequest1 = EquityMarketDataService.getEntryPrice({ symbol: 'SLOW', exchange: 'NASDAQ' });

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'FAIL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.UNAVAILABLE });

			const breaker = EquityMarketDataService._getCircuitBreakerForTesting();
			breaker.openedAt = new Date(Date.now() - 1500).toISOString();
			expect(breaker.getState()).toBe('half-open');

			EquityMarketDataService.getEntryPrice({ symbol: 'PROBE', exchange: 'NASDAQ' });
			expect(breaker.isProbeInFlight).toBe(true);

			resolveRequest1({
				ok: false,
				status: 400,
				json: async () => ({ status: 'error', code: 400, message: 'Bad symbol' }),
			});
			await expect(pendingRequest1).rejects.toMatchObject({
				reason: EquityMarketDataService.REASONS.INVALID_RESPONSE,
			});

			expect(breaker.isProbeInFlight).toBe(true);

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'CONCURRENT', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.CIRCUIT_BREAKER_OPEN });
		});

		it('transitions from open to half-open after cooldown and recovers to closed on successful probe', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';

			global.fetch = jest.fn().mockRejectedValue(new Error('Provider outage'));
			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.UNAVAILABLE });

			expect(EquityMarketDataService.getStatus().circuitBreaker.state).toBe('open');

			// Fast-forward cooldown
			const pastTime = Date.now() - 1500;
			EquityMarketDataService._getCircuitBreakerForTesting().openedAt = new Date(pastTime).toISOString();

			// Mock success for probe
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '155.00' }),
			});

			const price = await EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' });
			expect(price).toBe(155.00);

			const recoveredStatus = EquityMarketDataService.getStatus();
			expect(recoveredStatus.status).toBe('ready');
			expect(recoveredStatus.circuitBreaker.state).toBe('closed');
			expect(recoveredStatus.circuitBreaker.consecutiveFailures).toBe(0);
		});

		it('does not mark a fresh instance ready on malformed HTTP 200 quotes and opens the breaker', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '2';
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok' }),
			});

			await expect(EquityMarketDataService.getQuote({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.INVALID_RESPONSE });
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'degraded',
				readiness: EquityMarketDataService.READINESS.DEGRADED,
				ready: false,
				requestsAttempted: 1,
				requestsSucceeded: 0,
				requestsFailed: 1,
				consecutiveFailures: 1,
				lastErrorReason: EquityMarketDataService.REASONS.INVALID_RESPONSE,
			});

			await expect(EquityMarketDataService.getQuote({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.INVALID_RESPONSE });
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'degraded',
				readiness: EquityMarketDataService.READINESS.DEGRADED,
				ready: false,
				requestsAttempted: 2,
				requestsSucceeded: 0,
				requestsFailed: 2,
				consecutiveFailures: 2,
				lastErrorReason: EquityMarketDataService.REASONS.INVALID_RESPONSE,
				circuitBreaker: expect.objectContaining({
					state: 'open',
					consecutiveFailures: 2,
				}),
			});

			global.fetch.mockClear();
			await expect(EquityMarketDataService.getQuote({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({
					reason: EquityMarketDataService.REASONS.CIRCUIT_BREAKER_OPEN,
					status: 503,
				});
			expect(global.fetch).not.toHaveBeenCalled();
		});

		it.each([
			{ label: 'missing values', payload: { status: 'ok' } },
			{ label: 'non-array values', payload: { status: 'ok', values: 'bad' } },
			{ label: 'all malformed bars', payload: { status: 'ok', values: [{ datetime: 'not-a-date', open: 'nan' }] } },
		])('counts structurally invalid HTTP 200 historical payload ($label) as a failure', async ({ payload }) => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '2';
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => payload,
			});

			await expect(EquityMarketDataService.getHistoricalBars({
				symbol: 'AAPL',
				exchange: 'NASDAQ',
				interval: '1h',
				startTime: Date.parse('2026-08-02T14:00:00Z'),
				endTime: Date.parse('2026-08-02T15:00:00Z'),
			})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.INVALID_RESPONSE });

			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'degraded',
				readiness: EquityMarketDataService.READINESS.DEGRADED,
				ready: false,
				requestsAttempted: 1,
				requestsSucceeded: 0,
				requestsFailed: 1,
				consecutiveFailures: 1,
				lastErrorReason: EquityMarketDataService.REASONS.INVALID_RESPONSE,
				circuitBreaker: expect.objectContaining({
					state: 'closed',
					consecutiveFailures: 1,
				}),
			});
		});

		it('re-opens the breaker on a malformed HTTP 200 half-open probe and recovers on a valid quote', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';

			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok' }),
			});

			await expect(EquityMarketDataService.getQuote({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.INVALID_RESPONSE });
			expect(EquityMarketDataService.getCircuitBreakerStatus().state).toBe('open');

			const breaker = EquityMarketDataService._getCircuitBreakerForTesting();
			breaker.openedAt = new Date(Date.now() - 1500).toISOString();
			expect(breaker.getState()).toBe('half-open');

			await expect(EquityMarketDataService.getQuote({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.INVALID_RESPONSE });
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'degraded',
				ready: false,
				requestsSucceeded: 0,
				requestsFailed: 2,
				circuitBreaker: expect.objectContaining({
					state: 'open',
				}),
			});

			breaker.openedAt = new Date(Date.now() - 1500).toISOString();
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '155.25' }),
			});

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.resolves.toBe(155.25);
			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'ready',
				readiness: EquityMarketDataService.READINESS.VERIFIED,
				ready: true,
				requestsSucceeded: 1,
				requestsFailed: 2,
				consecutiveFailures: 0,
				circuitBreaker: expect.objectContaining({
					state: 'closed',
					consecutiveFailures: 0,
				}),
			});
		});

		it('keeps valid empty historical payloads from marking ready or degrading the provider', async () => {
			configure();
			process.env.CIRCUIT_BREAKER_THRESHOLD = '2';
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', values: [] }),
			});

			await expect(EquityMarketDataService.getHistoricalBars({
				symbol: 'NONEXISTENT',
				exchange: 'NASDAQ',
				interval: '1h',
				startTime: Date.parse('2026-08-02T14:00:00Z'),
				endTime: Date.parse('2026-08-02T15:00:00Z'),
			})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.NO_DATA });

			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'unverified',
				readiness: EquityMarketDataService.READINESS.UNVERIFIED,
				ready: false,
				requestsAttempted: 1,
				requestsSucceeded: 0,
				requestsFailed: 1,
				consecutiveFailures: 0,
				lastErrorReason: EquityMarketDataService.REASONS.NO_DATA,
				circuitBreaker: expect.objectContaining({
					state: 'closed',
					consecutiveFailures: 0,
				}),
			});

			// A valid quote proves readiness; a subsequent empty history result must not degrade it.
			global.fetch = jest.fn()
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					json: async () => ({ status: 'ok', close: '150.00' }),
				})
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					json: async () => ({
						status: 'ok',
						values: [{ datetime: '2026-08-01 12:00:00', open: '100', high: '101', low: '99', close: '100.5' }],
					}),
				});

			await expect(EquityMarketDataService.getEntryPrice({ symbol: 'AAPL', exchange: 'NASDAQ' }))
				.resolves.toBe(150);
			await expect(EquityMarketDataService.getHistoricalBars({
				symbol: 'AAPL',
				exchange: 'NASDAQ',
				interval: '1h',
				startTime: Date.parse('2026-08-02T14:00:00Z'),
				endTime: Date.parse('2026-08-02T15:00:00Z'),
			})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.NO_DATA });

			expect(EquityMarketDataService.getStatus()).toMatchObject({
				status: 'ready',
				readiness: EquityMarketDataService.READINESS.VERIFIED,
				ready: true,
				requestsSucceeded: 1,
				requestsFailed: 2,
				consecutiveFailures: 0,
				circuitBreaker: expect.objectContaining({
					state: 'closed',
					consecutiveFailures: 0,
				}),
			});
		});
	});

	describe('AbortSignal cancellation', () => {
		it('rejects pre-aborted getQuote calls without calling fetch or touching readiness', async () => {
			configure();
			global.fetch = jest.fn();
			const controller = new AbortController();
			controller.abort();

			await expect(EquityMarketDataService.getQuote({
				symbol: 'NVDA',
				exchange: 'NASDAQ',
				signal: controller.signal,
			})).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.TIMEOUT });

			expect(global.fetch).not.toHaveBeenCalled();
			expect(EquityMarketDataService.getStatus().requestsAttempted).toBe(0);
			expect(EquityMarketDataService.getStatus().requestsFailed).toBe(0);
		});

		it('cancels queued pacing sleep on abort and rolls back unused pacing slot', async () => {
			configure();
			process.env.EQUITY_MARKET_DATA_RPM = '300'; // 200ms spacing
			process.env.EQUITY_MARKET_DATA_TIMEOUT_MS = '500';
			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '100.00' }),
			});

			await EquityMarketDataService.getQuote({ symbol: 'NVDA', exchange: 'NASDAQ' });

			const controller = new AbortController();
			const abortedCall = EquityMarketDataService.getQuote({
				symbol: 'AAPL',
				exchange: 'NASDAQ',
				signal: controller.signal,
			});
			setTimeout(() => controller.abort(), 20);

			await expect(abortedCall).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.TIMEOUT });
			expect(global.fetch).toHaveBeenCalledTimes(1);

			// Wait until original 200ms slot expires and verify cancelled call never hit fetch or poisoned readiness
			await new Promise((resolve) => setTimeout(resolve, 220));
			expect(global.fetch).toHaveBeenCalledTimes(1);
			expect(EquityMarketDataService.getStatus().requestsFailed).toBe(0);

			// Follow-up request executes immediately using the rolled-back pacing slot
			const followupStart = Date.now();
			await EquityMarketDataService.getQuote({ symbol: 'MSFT', exchange: 'NASDAQ' });
			expect(Date.now() - followupStart).toBeLessThan(100);
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});

		it('aborts while queued behind an active pacing sleep and releases half-open probe', async () => {
			configure();
			process.env.EQUITY_MARKET_DATA_RPM = '300'; // 200ms spacing
			process.env.EQUITY_MARKET_DATA_TIMEOUT_MS = '500';
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';

			global.fetch = jest.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ status: 'ok', close: '100.00' }),
			});

			// Seed initial timestamp, then wait for first sleep to occupy pacingQueue
			await EquityMarketDataService.getQuote({ symbol: 'FIRST', exchange: 'NASDAQ' });
			const queuedHolder = EquityMarketDataService.getQuote({ symbol: 'SECOND', exchange: 'NASDAQ' });

			// Force breaker to half-open to ensure queued abort releases probeToken immediately
			const breaker = EquityMarketDataService._getCircuitBreakerForTesting();
			breaker.recordFailure(new Error('trip'));
			breaker.openedAt = new Date(Date.now() - 1500).toISOString();
			expect(breaker.getState()).toBe('half-open');

			const controller = new AbortController();
			const probePromise = EquityMarketDataService.getQuote({
				symbol: 'PROBE',
				exchange: 'NASDAQ',
				signal: controller.signal,
			});
			expect(breaker.isProbeInFlight).toBe(true);

			controller.abort();
			await expect(probePromise).rejects.toMatchObject({ reason: EquityMarketDataService.REASONS.TIMEOUT });
			expect(breaker.isProbeInFlight).toBe(false);

			await queuedHolder;
			expect(global.fetch).toHaveBeenCalledTimes(2);
		});
	});
});
