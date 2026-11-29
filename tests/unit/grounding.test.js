/* global describe, it, expect, jest */

const {
	groundAlert,
	deriveSearchQuery,
	getCircuitBreakerStatus,
	_getCircuitBreakerForTesting,
	_resetForTesting,
} = require('../../src/services/grounding/grounding');
const { generateEnrichedAlert } = require('../../src/services/grounding/gemini');
const genaiClient = require('../../src/services/grounding/genaiClient');
const sentryService = require('../../src/services/monitoring/SentryService');
const metrics = require('../../src/services/grounding/metrics');

jest.mock('../../src/services/grounding/metrics');
jest.mock('../../src/services/grounding/gemini');
jest.mock('../../src/services/grounding/genaiClient');
jest.mock('../../src/services/monitoring/SentryService');

describe('Grounding Service', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		_resetForTesting();
		delete process.env.CIRCUIT_BREAKER_THRESHOLD;
		delete process.env.CIRCUIT_BREAKER_COOLDOWN_MS;
	});
	describe('groundAlert', () => {
		it('should enrich alert with search results and summary', async () => {
			// Mock search results
			const searchResults = [
				{
					title: 'Test Article',
					snippet: 'Sample snippet',
					url: 'https://test.com',
					sourceDomain: 'test.com',
				},
			];

			// Mock search response
			genaiClient.search.mockResolvedValueOnce({
				results: searchResults,
				totalResults: 1,
			});

			// Mock summary generation
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'BULLISH',
				sentiment_score: 0.85,
				insights: ['Test summary'],
				sources: searchResults,
			});

			const result = await groundAlert({
				text: 'Test alert',
			});

			expect(result.insights[0]).toBe('Test summary');
			expect(result.sources).toHaveLength(1);
			expect(result.sentiment_score).toBe(0.85);
			expect(result.truncated).toBe(false);

			// Verify search and LLM were called
			expect(genaiClient.search).toHaveBeenCalled();
			expect(generateEnrichedAlert).toHaveBeenCalled();
		});

		it('should coalesce concurrent equity alert searches for the same symbol while generating each alert separately', async () => {
			process.env.ALERT_GROUNDING_COALESCE_MS = '1000';
			genaiClient.search.mockClear();
			generateEnrichedAlert.mockClear();
			const firstUsage = { addUsage: jest.fn() };
			const secondUsage = { addUsage: jest.fn() };
			let resolveSearch;
			genaiClient.search.mockImplementation(() => new Promise((resolve) => {
				resolveSearch = resolve;
			}));
			generateEnrichedAlert.mockImplementation(({ text }) => Promise.resolve({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: [text],
				sources: [],
			}));

			const first = groundAlert({
				text: 'NASDAQ:NVDA(D) cambió a señal de COMPRA',
				options: { tokenUsage: firstUsage },
			});
			const second = groundAlert({
				text: 'NASDAQ:NVDA(60) cambió a señal de COMPRA',
				options: { tokenUsage: secondUsage },
			});
			await Promise.resolve();

			expect(genaiClient.search).toHaveBeenCalledTimes(1);
			resolveSearch({
				results: [],
				totalResults: 0,
				searchResultText: '',
				usage: { inputTokens: 10, outputTokens: 0 },
			});
			await Promise.all([first, second]);
			delete process.env.ALERT_GROUNDING_COALESCE_MS;
			_resetForTesting();

			expect(generateEnrichedAlert).toHaveBeenCalledTimes(2);
			expect(firstUsage.addUsage).toHaveBeenCalledTimes(1);
			expect(secondUsage.addUsage).not.toHaveBeenCalled();
		});

		it('does not coalesce equity alerts for different symbols', async () => {
			process.env.ALERT_GROUNDING_COALESCE_MS = '1000';
			genaiClient.search.mockClear();
			generateEnrichedAlert.mockClear();
			genaiClient.search.mockResolvedValue({
				results: [],
				totalResults: 0,
				searchResultText: '',
				usage: { inputTokens: 10, outputTokens: 0 },
			});
			generateEnrichedAlert.mockImplementation(({ text }) => Promise.resolve({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: [text],
				sources: [],
			}));

			const first = groundAlert({
				text: 'NASDAQ:NVDA(D) cambió a señal de COMPRA',
			});
			const second = groundAlert({
				text: 'NYSE:AMD(D) cambió a señal de COMPRA',
			});
			await Promise.all([first, second]);
			delete process.env.ALERT_GROUNDING_COALESCE_MS;
			_resetForTesting();

			expect(genaiClient.search).toHaveBeenCalledTimes(2);
		});

		it('falls back to an independent search when shared equity search fails', async () => {
			process.env.ALERT_GROUNDING_COALESCE_MS = '1000';
			genaiClient.search.mockClear();
			generateEnrichedAlert.mockResolvedValue({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: [],
				sources: [],
			});
			genaiClient.search
				.mockRejectedValueOnce(new Error('shared search failed'))
				.mockResolvedValueOnce({ results: [], totalResults: 0, searchResultText: '' });

			const first = groundAlert({ text: 'NASDAQ:NVDA(D) cambió a señal de COMPRA' });
			const second = groundAlert({ text: 'NASDAQ:NVDA(60) cambió a señal de COMPRA' });

			await expect(first).rejects.toThrow('Grounding failed: shared search failed');
			await expect(second).resolves.toEqual(expect.objectContaining({
				assetClass: 'stock',
			}));
			expect(genaiClient.search).toHaveBeenCalledTimes(2);
			delete process.env.ALERT_GROUNDING_COALESCE_MS;
			_resetForTesting();
		});

		it('should handle long text by truncating', async () => {
			const longText = 'x'.repeat(5000);

			// Mock successful grounding
			genaiClient.search.mockResolvedValueOnce({
				results: [],
				totalResults: 0,
			});

			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: ['Summary of truncated text'],
				sources: [],
			});

			const result = await groundAlert({
				text: longText,
			});

			expect(result.truncated).toBe(true);
		});

		it('should handle search phase timeout and record search phase error context', async () => {
			genaiClient.search.mockImplementationOnce(() => new Promise(() => {}));

			await expect(groundAlert({
				text: 'Test',
				options: { timeoutMs: 50 },
			})).rejects.toThrow('Grounding timeout');

			expect(metrics.recordFailure).toHaveBeenCalledWith(
				'timeout',
				expect.objectContaining({ message: expect.stringContaining('search') }),
				'ALERT_ENRICHMENT',
			);
			expect(sentryService.captureRuntimeError).toHaveBeenCalledWith(expect.objectContaining({
				channel: 'grounding',
				extra: expect.objectContaining({ phase: 'search' }),
			}));
		});

		it('should handle generation phase timeout and record generation phase error context', async () => {
			genaiClient.search.mockResolvedValueOnce({
				results: [],
				totalResults: 0,
				searchResultText: '',
			});
			generateEnrichedAlert.mockImplementationOnce(() => new Promise(() => {}));

			await expect(groundAlert({
				text: 'Test',
				options: { timeoutMs: 50 },
			})).rejects.toThrow('Grounding timeout');

			expect(metrics.recordFailure).toHaveBeenCalledWith(
				'timeout',
				expect.objectContaining({ message: expect.stringContaining('generation') }),
				'ALERT_ENRICHMENT',
			);
			expect(sentryService.captureRuntimeError).toHaveBeenCalledWith(expect.objectContaining({
				channel: 'grounding',
				extra: expect.objectContaining({ phase: 'generation' }),
			}));
		});

		it('should handle API errors gracefully', async () => {
			genaiClient.search.mockRejectedValueOnce(new Error('API error'));

			await expect(groundAlert({
				text: 'Test',
			})).rejects.toThrow('Grounding failed: API error');
		});

		it('should use centralized alert prompt defaults by default', async () => {
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: [],
				sources: [],
			});

			await groundAlert({ text: 'Test alert text' });

			const call = generateEnrichedAlert.mock.calls[0][0];
			expect(call.options.systemPrompt).toBeUndefined();
		});

		it('should use NEWS_ANALYSIS prompt when requested', async () => {
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: [],
				sources: [],
			});

			await groundAlert({
				text: 'Test alert text',
				options: { promptType: 'NEWS_ANALYSIS' },
			});

			expect(generateEnrichedAlert).toHaveBeenCalledWith(expect.objectContaining({
				options: expect.objectContaining({
					systemPrompt: expect.stringContaining('sentiment analyst specializing in crypto and stock news'),
				}),
			}));
		});

		it('should pass configured maxLength to generateEnrichedAlert', async () => {
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: [],
				sources: [],
			});

			await groundAlert({
				text: 'Test alert text',
				options: { maxLength: 500 },
			});

			expect(generateEnrichedAlert).toHaveBeenCalledWith(expect.objectContaining({
				options: expect.objectContaining({
					maxLength: 500,
				}),
			}));
		});

		it('should default maxLength to GROUNDING_MAX_LENGTH (2000) when not provided', async () => {
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'NEUTRAL',
				sentiment_score: 0.5,
				insights: [],
				sources: [],
			});

			await groundAlert({
				text: 'Test alert text',
			});

			expect(generateEnrichedAlert).toHaveBeenCalledWith(expect.objectContaining({
				options: expect.objectContaining({
					maxLength: 2000,
				}),
			}));
		});

		it('should normalize BATS: exchange prefix in search queries to prevent BAT crypto and British American Tobacco hallucinations', async () => {
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'BEARISH',
				sentiment_score: 0.8,
				insights: ['TSM stock signal'],
				sources: [],
			});

			const result = await groundAlert({
				text: 'BATS:TSM(D) cambió a señal de VENTA',
			});

			expect(genaiClient.search).toHaveBeenCalledWith(expect.objectContaining({
				query: expect.stringContaining('TSM stock'),
			}));
			const searchQuery = genaiClient.search.mock.calls[0][0].query;
			expect(searchQuery).not.toContain('BATS:');
			expect(result.symbol).toBe('TSM');
			expect(result.exchange).toBe('BATS');
			expect(result.assetClass).toBe('stock');
		});

		it('should normalize BINANCE: exchange prefix in search queries', async () => {
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'BULLISH',
				sentiment_score: 0.85,
				insights: ['BTCUSDT crypto signal'],
				sources: [],
			});

			const result = await groundAlert({
				text: 'BINANCE:BTCUSDT(1H) cambió a señal de COMPRA',
			});

			expect(genaiClient.search).toHaveBeenCalledWith(expect.objectContaining({
				query: expect.stringContaining('BTCUSDT crypto'),
			}));
			const searchQuery = genaiClient.search.mock.calls[0][0].query;
			expect(searchQuery).not.toContain('BINANCE:');
			expect(result.symbol).toBe('BTCUSDT');
			expect(result.exchange).toBe('BINANCE');
			expect(result.assetClass).toBe('crypto');
		});
	});

	describe('Circuit Breaker', () => {
		it('initializes circuit breaker in closed state', () => {
			const status = getCircuitBreakerStatus();
			expect(status).toEqual(expect.objectContaining({
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
			}));
		});

		it('trips circuit breaker after consecutive failures and fast-fails groundAlert without calling search', async () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = '2';
			genaiClient.search.mockRejectedValue(new Error('Gemini quota exceeded'));

			// 2 failures to trip the breaker
			await expect(groundAlert({ text: 'alert 1' })).rejects.toThrow('Grounding failed: Gemini quota exceeded');
			await expect(groundAlert({ text: 'alert 2' })).rejects.toThrow('Grounding failed: Gemini quota exceeded');

			const status = getCircuitBreakerStatus();
			expect(status.state).toBe('open');
			expect(status.consecutiveFailures).toBe(2);

			// 3rd call should fast-fail with circuit_breaker_open
			genaiClient.search.mockClear();
			generateEnrichedAlert.mockClear();

			await expect(groundAlert({ text: 'alert 3' })).rejects.toMatchObject({
				message: expect.stringContaining('Gemini circuit breaker is OPEN'),
				category: 'circuit_breaker_open',
			});

			expect(genaiClient.search).not.toHaveBeenCalled();
			expect(generateEnrichedAlert).not.toHaveBeenCalled();
		});

		it('falls back to raw alert text immediately in deriveSearchQuery when breaker is open', async () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			genaiClient.search.mockRejectedValue(new Error('Service Unavailable'));

			await expect(groundAlert({ text: 'trip breaker' })).rejects.toThrow();
			expect(getCircuitBreakerStatus().state).toBe('open');

			genaiClient.llmCallv2.mockClear();
			const derived = await deriveSearchQuery('Raw alert text without LLM');
			expect(derived).toBe('Raw alert text without LLM');
			expect(genaiClient.llmCallv2).not.toHaveBeenCalled();
		});

		it('allows only one deriveSearchQuery call as the Gemini half-open probe', async () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';
			const breaker = _getCircuitBreakerForTesting();
			breaker.recordFailure(new Error('provider outage'));
			breaker.openedAt = new Date(Date.now() - 1500).toISOString();

			let finishFirstCall;
			let markFirstCallStarted;
			const firstCallStarted = new Promise((resolve) => { markFirstCallStarted = resolve; });
			genaiClient.llmCallv2
				.mockImplementationOnce(() => new Promise((resolve) => {
					finishFirstCall = resolve;
					markFirstCallStarted();
				}))
				.mockResolvedValue({ text: 'second provider call should be blocked' });

			const first = deriveSearchQuery('first alert');
			const second = await deriveSearchQuery('second alert');
			await firstCallStarted;

			expect(second).toBe('second alert');
			expect(genaiClient.llmCallv2).toHaveBeenCalledTimes(1);

			finishFirstCall({ text: 'optimized first alert' });
			await expect(first).resolves.toBe('optimized first alert');
			expect(getCircuitBreakerStatus().state).toBe('closed');
		});

		it('transitions to half-open after cooldown and recovers to closed on successful probe', async () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';

			genaiClient.search.mockRejectedValue(new Error('Network error'));
			await expect(groundAlert({ text: 'test' })).rejects.toThrow();
			expect(getCircuitBreakerStatus().state).toBe('open');

			// Fast-forward openedAt
			const pastTime = Date.now() - 1500;
			_getCircuitBreakerForTesting().openedAt = new Date(pastTime).toISOString();

			expect(getCircuitBreakerStatus().state).toBe('half-open');

			// Successful probe
			genaiClient.search.mockResolvedValueOnce({
				results: [{ title: 'OK', snippet: 'snippet', url: 'https://test.com', sourceDomain: 'test.com' }],
				totalResults: 1,
			});
			generateEnrichedAlert.mockResolvedValueOnce({
				sentiment: 'BULLISH',
				sentiment_score: 0.9,
				insights: ['Recovered'],
				sources: [],
			});

			const result = await groundAlert({ text: 'probe' });
			expect(result.insights[0]).toBe('Recovered');

			const recovered = getCircuitBreakerStatus();
			expect(recovered.state).toBe('closed');
			expect(recovered.consecutiveFailures).toBe(0);
		});

		it('does not trip geminiCircuitBreaker on local LLM_GATE_SHED or LLM_GATE_TIMEOUT', async () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';

			const shedError = Object.assign(new Error('shed'), { code: 'LLM_GATE_SHED', status: 503, shed: true });
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockRejectedValueOnce(shedError);

			await expect(groundAlert({ text: 'test shed' })).rejects.toMatchObject({ code: 'LLM_GATE_SHED' });
			expect(getCircuitBreakerStatus().state).toBe('closed');
			expect(getCircuitBreakerStatus().consecutiveFailures).toBe(0);

			const timeoutError = Object.assign(new Error('LLM concurrency gate queue timeout after 50ms'), {
				code: 'LLM_GATE_TIMEOUT',
				status: 503,
				timedOut: true,
			});
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockRejectedValueOnce(timeoutError);

			await expect(groundAlert({ text: 'test timeout' })).rejects.toMatchObject({ code: 'LLM_GATE_TIMEOUT' });
			expect(getCircuitBreakerStatus().state).toBe('closed');
			expect(getCircuitBreakerStatus().consecutiveFailures).toBe(0);
		});

		it('releases half-open probe when groundAlert hits LLM_GATE_SHED and keeps deriveSearchQuery closed on gate errors', async () => {
			process.env.CIRCUIT_BREAKER_THRESHOLD = '1';
			process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';

			// Trip breaker open, then advance past cooldown to half-open
			genaiClient.search.mockRejectedValueOnce(new Error('Upstream down'));
			await expect(groundAlert({ text: 'trip' })).rejects.toThrow();
			expect(getCircuitBreakerStatus().state).toBe('open');
			_getCircuitBreakerForTesting().openedAt = new Date(Date.now() - 1500).toISOString();
			expect(getCircuitBreakerStatus().state).toBe('half-open');

			// Half-open probe hits LLM_GATE_SHED: probe must be released (not wedged!)
			const shedError = Object.assign(new Error('shed'), { code: 'LLM_GATE_SHED', status: 503, shed: true });
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockRejectedValueOnce(shedError);

			await expect(groundAlert({ text: 'probe shed' })).rejects.toMatchObject({ code: 'LLM_GATE_SHED' });
			expect(_getCircuitBreakerForTesting().isProbeInFlight).toBe(false);

			// Subsequent probe can still execute and recover to closed
			genaiClient.search.mockResolvedValueOnce({ results: [], totalResults: 0 });
			generateEnrichedAlert.mockResolvedValueOnce({ sentiment: 'NEUTRAL', sentiment_score: 0.5, insights: [], sources: [] });
			await expect(groundAlert({ text: 'probe recover' })).resolves.toMatchObject({ sentiment: 'NEUTRAL' });
			expect(getCircuitBreakerStatus().state).toBe('closed');

			// deriveSearchQuery also does not trip breaker on LLM_GATE_SHED
			genaiClient.llmCallv2.mockRejectedValueOnce(shedError);
			const fallbackText = await deriveSearchQuery('raw alert text');
			expect(fallbackText).toBe('raw alert text');
			expect(getCircuitBreakerStatus().state).toBe('closed');
			expect(getCircuitBreakerStatus().consecutiveFailures).toBe(0);
		});
	});
});
