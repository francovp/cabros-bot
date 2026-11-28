// Mock config before requiring genaiClient
jest.mock('../../src/services/grounding/config', () => ({
	GEMINI_API_KEY: 'test-key',
	GROUNDING_MODEL_NAME: 'test-model',
	ENABLE_NEWS_MONITOR_TEST_MODE: false,
	GEMINI_MODEL_NAME: 'test-gemini-model',
	MODEL_PROVIDER: 'gemini',
	BRAVE_SEARCH_API_KEY: 'test-brave-key',
	BRAVE_SEARCH_ENDPOINT: 'https://api.search.brave.com/res/v1/web/search',
	FORCE_BRAVE_SEARCH: false,
	AZURE_LLM_MODEL: null,
	OPENROUTER_MODEL: null,
	GEMINI_MODEL_NAME_FALLBACK: 'gemini-2.5-flash-lite',
}));

const genaiClient = require('../../src/services/grounding/genaiClient');
const sentryService = require('../../src/services/monitoring/SentryService');
const geminiQuotaManager = require('../../src/services/grounding/geminiQuotaManager');
const llmConcurrencyGate = require('../../src/services/llm/LlmConcurrencyGate');
const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');

// Mock fetch globally
global.fetch = jest.fn();

describe('GenaiClient robustness', () => {
	beforeEach(() => {
		geminiQuotaManager.resetForTesting();
		llmConcurrencyGate.resetForTesting();
		// Reset genAI to avoid using the real SDK in tests
		genaiClient.genAI = { models: { generateContent: jest.fn().mockResolvedValue({}) } };
		jest.resetAllMocks();
		remoteConfigService._resetForTesting();
	});

	describe('Google Search (Default)', () => {
		it('uses Remote Config model selectors for search and alert enrichment', async () => {
			const previousRemoteConfigGate = process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
			process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
			remoteConfigService._setRemoteOverridesForTesting({
				GROUNDING_MODEL_NAME: 'remote-grounding-model',
				GEMINI_MODEL_NAME: 'remote-gemini-model',
			});
			genaiClient.genAI.models.generateContent
				.mockResolvedValueOnce({
					response: {
						text: 'Google Answer',
						candidates: [{ groundingMetadata: { groundingChunks: [{ web: { title: 'Source', uri: 'https://example.com' } }] } }],
					},
				})
				.mockResolvedValueOnce({ response: { text: 'Enriched answer' } });

			try {
				await genaiClient.search({ query: 'test' });
				await genaiClient.llmCallv2({ systemPrompt: 'system', userPrompt: 'user' });

				expect(genaiClient.genAI.models.generateContent).toHaveBeenNthCalledWith(
					1,
					expect.objectContaining({ model: 'remote-grounding-model' }),
				);
				expect(genaiClient.genAI.models.generateContent).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({ model: 'remote-gemini-model' }),
				);
			} finally {
				if (previousRemoteConfigGate === undefined) {
					delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
				} else {
					process.env.ENABLE_FIREBASE_REMOTE_CONFIG = previousRemoteConfigGate;
				}
				remoteConfigService._resetForTesting();
			}
		});

		it('uses Google Search when FORCE_BRAVE_SEARCH is false', async () => {
			// Mock successful Google Search response
			genaiClient.genAI.models.generateContent.mockResolvedValueOnce({
				response: {
					text: 'Google Answer',
					candidates: [{
						groundingMetadata: {
							groundingChunks: [{ web: { title: 'G1', uri: 'http://g1.com', domain: 'g1.com' } }],
						},
					}],
				},
			});

			const res = await genaiClient.search({ query: 'test' });

			expect(res.results).toHaveLength(1);
			expect(res.results[0].title).toBe('G1');
			expect(res.searchResultText).toBe('Google Answer');
			expect(geminiQuotaManager.getSnapshot().requestsInWindow).toBe(1);

			// Should not call Brave (fetch)
			expect(global.fetch).not.toHaveBeenCalled();
		});
	});

	describe('Fallback to Brave', () => {
		it('falls back to Brave when Google Search fails', async () => {
			// Mock Google Search failure
			genaiClient.genAI.models.generateContent.mockRejectedValueOnce(new Error('Google API Error'));

			// Mock Brave Search success (fetch)
			global.fetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					web: { results: [{ title: 'Brave1', url: 'http://b1.com' }] },
				}),
			});

			const res = await genaiClient.search({ query: 'test' });

			expect(res.results).toHaveLength(1);
			expect(res.results[0].title).toBe('Brave1');
			expect(res.searchResultText).toContain('[1] Title: Brave1');
			expect(res.searchResultText).toContain('URL: http://b1.com');
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('falls back to Brave for Gemini quota exhaustion by default', async () => {
			const quotaError = Object.assign(
				new Error('429 RESOURCE_EXHAUSTED: {"error":{"details":[{"retryDelay":"30s"}]}}'),
				{ status: 429 },
			);
			genaiClient.genAI.models.generateContent.mockRejectedValueOnce(quotaError);
			global.fetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					web: { results: [{ title: 'BraveQuotaFallback', url: 'http://quota-fallback.com' }] },
				}),
			});

			const res = await genaiClient.search({ query: 'test' });

			expect(res.results).toHaveLength(1);
			expect(res.results[0].title).toBe('BraveQuotaFallback');
			expect(global.fetch).toHaveBeenCalledTimes(1);
			expect(geminiQuotaManager.getSnapshot()).toEqual(expect.objectContaining({
				requestsInWindow: 1,
				exhaustedEventsInWindow: 1,
				quotaStatus: 'exhausted',
			}));
		});

		it('rethrows Gemini quota exhaustion when requested by caller', async () => {
			const quotaError = Object.assign(
				new Error('429 RESOURCE_EXHAUSTED: {"error":{"details":[{"retryDelay":"30s"}]}}'),
				{ status: 429 },
			);
			genaiClient.genAI.models.generateContent.mockRejectedValueOnce(quotaError);

			await expect(genaiClient.search({ query: 'test', rethrowQuotaErrors: true }))
				.rejects
				.toThrow('RESOURCE_EXHAUSTED');
			expect(global.fetch).not.toHaveBeenCalled();
		});

		it('does not invoke Google Search and rethrows quota error when cooldown is already active and rethrowQuotaErrors=true', async () => {
			geminiQuotaManager.triggerQuotaCooldown({ status: 429, retryDelay: 10000 });

			await expect(genaiClient.search({ query: 'test', rethrowQuotaErrors: true }))
				.rejects
				.toThrow('Gemini quota cooldown active');

			expect(genaiClient.genAI.models.generateContent).not.toHaveBeenCalled();
			expect(global.fetch).not.toHaveBeenCalled();
		});

		it('does not invoke Google Search and falls back to Brave when cooldown is already active and rethrowQuotaErrors=false', async () => {
			geminiQuotaManager.triggerQuotaCooldown({ status: 429, retryDelay: 10000 });
			const controller = new AbortController();

			global.fetch.mockImplementationOnce((url, opts) => {
				expect(opts.signal).toBe(controller.signal);
				return Promise.resolve({
					ok: true,
					json: async () => ({
						web: { results: [{ title: 'BraveCooldownFallback', url: 'http://cooldown-fallback.com' }] },
					}),
				});
			});

			const res = await genaiClient.search({ query: 'test', rethrowQuotaErrors: false, signal: controller.signal });

			expect(res.results[0].title).toBe('BraveCooldownFallback');
			expect(genaiClient.genAI.models.generateContent).not.toHaveBeenCalled();
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('falls back to Brave when Google Search returns no results', async () => {
			// Mock empty Google Search response
			genaiClient.genAI.models.generateContent.mockResolvedValueOnce({
				response: {
					candidates: [{
						groundingMetadata: { groundingChunks: [] },
					}],
				},
			});

			// Mock Brave Search success
			global.fetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					web: { results: [{ title: 'Brave1', url: 'http://b1.com' }] },
				}),
			});

			const res = await genaiClient.search({ query: 'test' });

			expect(res.results).toHaveLength(1);
			expect(res.results[0].title).toBe('Brave1');
			expect(res.searchResultText).toContain('[1] Title: Brave1');
		});
	});

	describe('AbortSignal & Timeout handling', () => {
		it('rethrows abort error when search receives an aborted signal', async () => {
			const controller = new AbortController();
			controller.abort(new Error('Grounding timeout'));

			await expect(genaiClient.search({ query: 'test', signal: controller.signal }))
				.rejects
				.toThrow('Grounding timeout');
		});

		it('aborts hanging Google Search SDK call when signal aborts', async () => {
			const controller = new AbortController();
			genaiClient.genAI.models.generateContent.mockImplementationOnce(() => new Promise(() => {}));

			const searchPromise = genaiClient.search({ query: 'test', signal: controller.signal });
			setTimeout(() => controller.abort(new Error('Grounding timeout')), 20);

			await expect(searchPromise).rejects.toThrow('Grounding timeout');
		});

		it('passes signal to Brave fetch call', async () => {
			const controller = new AbortController();
			genaiClient.genAI.models.generateContent.mockRejectedValueOnce(new Error('Google API Error'));
			global.fetch.mockImplementationOnce((url, opts) => {
				expect(opts.signal).toBe(controller.signal);
				return Promise.resolve({
					ok: true,
					json: async () => ({ web: { results: [] } }),
				});
			});

			await genaiClient.search({ query: 'test', signal: controller.signal });
			expect(global.fetch).toHaveBeenCalledTimes(1);
		});

		it('aborts hanging llmCall when signal aborts', async () => {
			const controller = new AbortController();
			genaiClient.genAI.models.generateContent.mockImplementationOnce(() => new Promise(() => {}));

			const llmPromise = genaiClient.llmCall({ prompt: 'test', opts: { signal: controller.signal } });
			setTimeout(() => controller.abort(new Error('Grounding timeout')), 20);

			await expect(llmPromise).rejects.toThrow('Grounding timeout');
		});
	});

	describe('Forced Brave Search', () => {
		it('uses Brave Search directly when FORCE_BRAVE_SEARCH is true', async () => {
			jest.resetModules();
			jest.doMock('../../src/services/grounding/config', () => ({
				GEMINI_API_KEY: 'test-key',
				GROUNDING_MODEL_NAME: 'test-model',
				ENABLE_NEWS_MONITOR_TEST_MODE: false,
				GEMINI_MODEL_NAME: 'test-gemini-model',
				MODEL_PROVIDER: 'gemini',
				BRAVE_SEARCH_API_KEY: 'test-brave-key',
				BRAVE_SEARCH_ENDPOINT: 'https://api.search.brave.com/res/v1/web/search',
				FORCE_BRAVE_SEARCH: true,
				AZURE_LLM_MODEL: null,
				OPENROUTER_MODEL: null,
				GEMINI_MODEL_NAME_FALLBACK: 'gemini-2.5-flash-lite',
			}));

			const forcedGenaiClient = require('../../src/services/grounding/genaiClient');
			forcedGenaiClient.genAI = { models: { generateContent: jest.fn() } };

			const googleSpy = jest.spyOn(forcedGenaiClient, '_executeGoogleSearch');
			const braveSpy = jest.spyOn(forcedGenaiClient, '_executeBraveSearch');

			// Mock Brave Search success
			global.fetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					web: { results: [{ title: 'BraveForce', url: 'http://bf.com' }] },
				}),
			});

			const res = await forcedGenaiClient.search({ query: 'test' });

			expect(res.results[0].title).toBe('BraveForce');
			expect(res.searchResultText).toContain('[1] Title: BraveForce');
			expect(global.fetch).toHaveBeenCalledTimes(1);
			expect(braveSpy).toHaveBeenCalledTimes(1);
			expect(googleSpy).not.toHaveBeenCalled();
			expect(forcedGenaiClient.genAI.models.generateContent).not.toHaveBeenCalled();
		});
	});

	describe('llmCall parsing', () => {
		it('parses text() response when available', async () => {
			genaiClient.genAI.models.generateContent.mockResolvedValue({
				response: { text: () => 'hello from text()' },
			});

			const out = await genaiClient.llmCall({ prompt: 'p', context: { citations: ['a'] } });
			expect(out.text).toBe('hello from text()');
			expect(out.citations).toEqual(['a']);
		});

		it('parses from candidate content structure', async () => {
			genaiClient.genAI.models.generateContent.mockResolvedValue({
				response: {
					candidates: [
						{ content: { parts: [{ text: 'candidate text' }] } },
					],
				},
			});

			const out = await genaiClient.llmCall({ prompt: 'p' });
			expect(out.text).toBe('candidate text');
		});

		it('parses from candidate.output when available', async () => {
			genaiClient.genAI.models.generateContent.mockResolvedValue({
				response: {
					candidates: [
						{ output: [{ text: 'from output' }] },
					],
				},
			});

			const out = await genaiClient.llmCall({ prompt: 'p' });
			expect(out.text).toBe('from output');
		});

		it('returns empty string for unexpected response shape', async () => {
			genaiClient.genAI.models.generateContent.mockResolvedValue({});

			const out = await genaiClient.llmCall({ prompt: 'p' });
			expect(out.text).toBe('');
			expect(out.citations).toEqual([]);
		});
	});

	describe('_isNonRetryableGeminiError', () => {
		it('returns true for 400 FAILED_PRECONDITION errors from Gemini SDK', () => {
			const error = Object.assign(
				new Error('User location is not supported for the API use.'),
				{ status: 400, code: 'FAILED_PRECONDITION' },
			);
			expect(genaiClient._isNonRetryableGeminiError(error)).toBe(true);
		});

		it('returns true for 403 PERMISSION_DENIED errors', () => {
			const error = Object.assign(
				new Error('Permission denied.'),
				{ status: 403, code: 'PERMISSION_DENIED' },
			);
			expect(genaiClient._isNonRetryableGeminiError(error)).toBe(true);
		});

		it('returns false for 500 INTERNAL errors (retryable)', () => {
			const error = Object.assign(
				new Error('Internal error encountered.'),
				{ status: 500, code: 'INTERNAL' },
			);
			expect(genaiClient._isNonRetryableGeminiError(error)).toBe(false);
		});

		it('returns false for 503 UNAVAILABLE errors (retryable)', () => {
			const error = Object.assign(
				new Error('Service unavailable.'),
				{ status: 503, code: 'UNAVAILABLE' },
			);
			expect(genaiClient._isNonRetryableGeminiError(error)).toBe(false);
		});

		it('returns false for 429 RATE_LIMITED errors (retryable)', () => {
			const error = Object.assign(
				new Error('Rate limited.'),
				{ status: 429, code: 'RATE_LIMITED' },
			);
			expect(genaiClient._isNonRetryableGeminiError(error)).toBe(false);
		});

		it('returns false for null/undefined errors', () => {
			expect(genaiClient._isNonRetryableGeminiError(null)).toBe(false);
			expect(genaiClient._isNonRetryableGeminiError(undefined)).toBe(false);
		});
	});

	describe('llmCall non-retryable error classification', () => {
		it('throws NonRetryableProviderError when Gemini returns 400 FAILED_PRECONDITION', async () => {
			const apiError = Object.assign(
				new Error('User location is not supported for the API use.'),
				{ status: 400, code: 'FAILED_PRECONDITION' },
			);
			genaiClient.genAI.models.generateContent.mockRejectedValueOnce(apiError);

			await expect(genaiClient.llmCall({ prompt: 'test' }))
				.rejects
				.toThrow('LLM provider configuration error');
		});

		it('throws regular Error for 500 INTERNAL errors (retryable)', async () => {
			const apiError = Object.assign(
				new Error('Internal server error'),
				{ status: 500 },
			);
			genaiClient.genAI.models.generateContent.mockRejectedValueOnce(apiError);

			await expect(genaiClient.llmCall({ prompt: 'test' }))
				.rejects
				.toThrow('LLM call failed');
		});
	});

	describe('llmCallv2 skips failover for NonRetryableProviderError', () => {
		it('throws NonRetryableProviderError directly without attempting failover', async () => {
			const apiError = Object.assign(
				new Error('User location is not supported for the API use.'),
				{ status: 400, code: 'FAILED_PRECONDITION' },
			);
			genaiClient.genAI.models.generateContent.mockRejectedValue(apiError);

			const azureClient = require('../../src/services/inference/azureAiClient');
			const openRouterClient = require('../../src/services/inference/openRouterClient');
			const azureSpy = jest.spyOn(azureClient, 'getAzureAIClient');
			const openRouterSpy = jest.spyOn(openRouterClient, 'getOpenRouterClient');

			await expect(genaiClient.llmCallv2({
				systemPrompt: 'system',
				userPrompt: 'user',
			})).rejects.toThrow('LLM provider configuration error');

			// Azure and OpenRouter should NOT be called
			expect(azureSpy).not.toHaveBeenCalled();
			expect(openRouterSpy).not.toHaveBeenCalled();
		});
	});

	describe('llmCall quota cooldown handling', () => {
		it('marks wrapped quota errors as already recorded by the provider boundary', async () => {
			const providerError = Object.assign(new Error('RESOURCE_EXHAUSTED: quota exceeded'), {
				status: 429,
				retryDelay: 1000,
			});
			genaiClient.genAI.models.generateContent.mockRejectedValueOnce(providerError);

			let wrappedError;
			try {
				await genaiClient.llmCall({ prompt: 'test prompt' });
			} catch (error) {
				wrappedError = error;
			}

			expect(wrappedError).toMatchObject({
				message: expect.stringContaining('RESOURCE_EXHAUSTED'),
			});
			geminiQuotaManager.triggerQuotaCooldown(wrappedError);
			expect(geminiQuotaManager.getSnapshot().exhaustedEventsInWindow).toBe(1);
		});

		it('throws quota error and does not invoke generateContent when cooldown is active', async () => {
			geminiQuotaManager.triggerQuotaCooldown({ status: 429, retryDelay: 10000 });

			await expect(genaiClient.llmCall({ prompt: 'test prompt' }))
				.rejects
				.toThrow('Gemini quota cooldown active');

			expect(genaiClient.genAI.models.generateContent).not.toHaveBeenCalled();
		});

		it('skips Gemini generateContent and throws quota cooldown error in llmCallv2 when Gemini cooldown is active', async () => {
			geminiQuotaManager.triggerQuotaCooldown({ status: 429, retryDelay: 10000 });

			await expect(genaiClient.llmCallv2({
				systemPrompt: 'system',
				userPrompt: 'user',
			})).rejects.toThrow('Gemini quota cooldown active');

			expect(genaiClient.genAI.models.generateContent).not.toHaveBeenCalled();
		});
	});

	describe('llmCallv2 metrics', () => {
		it('captures Gemini metrics with the resolved model name', async () => {
			const captureSpy = jest.spyOn(sentryService, 'captureLlmMetric').mockImplementation(() => {});
			const llmSpy = jest.spyOn(genaiClient, 'llmCall').mockResolvedValue({
				text: 'llm response',
				citations: [],
				usage: {
					inputTokens: 12,
					outputTokens: 34,
				},
			});

			const out = await genaiClient.llmCallv2({
				systemPrompt: 'system',
				userPrompt: 'user',
			});

			expect(out.modelUsed).toBe('test-gemini-model');
			expect(captureSpy).toHaveBeenCalledWith(expect.objectContaining({
				model: 'test-gemini-model',
				inputTokens: 12,
				outputTokens: 34,
				durationMs: expect.any(Number),
			}));
			captureSpy.mockRestore();
			llmSpy.mockRestore();
		});
	});

	describe('search quota cooldown and concurrency gate ordering', () => {
		it('triggers quota cooldown before releasing gate so queued LLM waiters observe the active cooldown', async () => {
			genaiClient.llmConcurrencyGate.configure({ maxConcurrent: 1, queueTimeoutMs: 5000 });

			let rejectFirstCall;
			const firstCallPromise = new Promise((_, reject) => {
				rejectFirstCall = reject;
			});

			genaiClient.genAI.models.generateContent = jest.fn()
				.mockImplementationOnce(() => firstCallPromise)
				.mockImplementation(() => Promise.resolve({ response: { candidates: [] } }));

			const call1 = genaiClient.llmCall({ prompt: 'prompt1' });
			const call2 = genaiClient.llmCall({ prompt: 'prompt2' });

			// Let call1 acquire gate slot and call2 queue up in the gate
			await new Promise(resolve => setImmediate(resolve));

			const quotaError = new Error('RESOURCE_EXHAUSTED');
			quotaError.status = 429;

			// Reject call1 with quota error
			rejectFirstCall(quotaError);

			let call1Err = null;
			let call2Err = null;
			try {
				await call1;
			} catch (err) {
				call1Err = err;
			}
			try {
				await call2;
			} catch (err) {
				call2Err = err;
			}

			expect(call1Err).toBeDefined();
			expect(call1Err.message).toContain('RESOURCE_EXHAUSTED');
			expect(call2Err).toMatchObject({
				code: 'GEMINI_QUOTA_EXHAUSTED',
				status: 429,
			});
			expect(call2Err.message).toContain('Gemini quota cooldown active');
			expect(geminiQuotaManager.isCooldownActive()).toBe(true);

			genaiClient.llmConcurrencyGate.resetForTesting();
		});

		it('triggers quota cooldown before releasing gate so queued search waiters observe the active cooldown in _executeGoogleSearch', async () => {
			genaiClient.llmConcurrencyGate.configure({ maxConcurrent: 1, queueTimeoutMs: 5000 });

			let rejectFirstCall;
			const firstCallPromise = new Promise((_, reject) => {
				rejectFirstCall = reject;
			});

			genaiClient.genAI.models.generateContent = jest.fn()
				.mockImplementationOnce(() => firstCallPromise)
				.mockImplementation(() => Promise.resolve({ response: { candidates: [] } }));

			const call1 = genaiClient._executeGoogleSearch('query1', 'model', 3, false);
			const call2 = genaiClient._executeGoogleSearch('query2', 'model', 3, false);

			// Let call1 acquire gate slot and call2 queue up in the gate
			await new Promise(resolve => setImmediate(resolve));

			const quotaError = new Error('RESOURCE_EXHAUSTED');
			quotaError.status = 429;
			rejectFirstCall(quotaError);

			let call1Err = null;
			let call2Err = null;
			try {
				await call1;
			} catch (err) {
				call1Err = err;
			}
			try {
				await call2;
			} catch (err) {
				call2Err = err;
			}

			expect(call1Err).toBeDefined();
			expect(call2Err).toMatchObject({
				code: 'GEMINI_QUOTA_EXHAUSTED',
				status: 429,
			});
			expect(call2Err.message).toContain('Gemini quota cooldown active');
			expect(geminiQuotaManager.isCooldownActive()).toBe(true);

			genaiClient.llmConcurrencyGate.resetForTesting();
		});

		it('releases gate slot and rejects without calling provider when queued llmCall is aborted on the same turn as slot release', async () => {
			genaiClient.llmConcurrencyGate.configure({ maxConcurrent: 1, queueTimeoutMs: 5000 });

			let resolveFirstCall;
			const firstCallPromise = new Promise((resolve) => {
				resolveFirstCall = resolve;
			});

			genaiClient.genAI.models.generateContent = jest.fn()
				.mockImplementationOnce(() => firstCallPromise)
				.mockImplementation(() => Promise.resolve({ response: { text: () => 'should not run' } }));

			const controller = new AbortController();
			const call1 = genaiClient.llmCall({ prompt: 'prompt1' });
			const call2 = genaiClient.llmCall({ prompt: 'prompt2', opts: { signal: controller.signal } });

			await new Promise(resolve => setImmediate(resolve));

			// Resolve call1 and abort call2 in the same synchronous turn after _drainOne()
			// removes call2's abort listener.
			resolveFirstCall({ response: { text: () => 'ok' } });
			await call1;
			controller.abort(new Error('Aborted in drain turn'));

			await expect(call2).rejects.toThrow('Aborted in drain turn');
			expect(genaiClient.genAI.models.generateContent).toHaveBeenCalledTimes(1);
			expect(genaiClient.llmConcurrencyGate.getSnapshot().inFlight).toBe(0);

			genaiClient.llmConcurrencyGate.resetForTesting();
		});

		it('releases gate slot and rejects without calling provider when queued _executeGoogleSearch is aborted on the same turn as slot release', async () => {
			genaiClient.llmConcurrencyGate.configure({ maxConcurrent: 1, queueTimeoutMs: 5000 });

			let resolveFirstCall;
			const firstCallPromise = new Promise((resolve) => {
				resolveFirstCall = resolve;
			});

			genaiClient.genAI.models.generateContent = jest.fn()
				.mockImplementationOnce(() => firstCallPromise)
				.mockImplementation(() => Promise.resolve({ response: { candidates: [] } }));

			const controller = new AbortController();
			const call1 = genaiClient._executeGoogleSearch('query1', 'model', 3, false);
			const call2 = genaiClient._executeGoogleSearch('query2', 'model', 3, false, controller.signal);

			await new Promise(resolve => setImmediate(resolve));

			// Wait for call1's releaseGate() to drain call2, then abort before call2 resumes.
			resolveFirstCall({ response: { candidates: [] } });
			await call1;
			controller.abort(new Error('Aborted search in drain turn'));

			await expect(call2).rejects.toThrow('Aborted search in drain turn');
			expect(genaiClient.genAI.models.generateContent).toHaveBeenCalledTimes(1);
			expect(genaiClient.llmConcurrencyGate.getSnapshot().inFlight).toBe(0);

			genaiClient.llmConcurrencyGate.resetForTesting();
		});

		it('releases gate slot when generateContent throws synchronously in llmCall or _executeGoogleSearch', async () => {
			genaiClient.llmConcurrencyGate.configure({ maxConcurrent: 1, queueTimeoutMs: 0 });
			genaiClient.genAI.models.generateContent = jest.fn(() => {
				throw new TypeError('Invalid SDK arguments');
			});

			await expect(genaiClient.llmCall({ prompt: 'sync boom' })).rejects.toThrow('Invalid SDK arguments');
			expect(genaiClient.llmConcurrencyGate.getSnapshot().inFlight).toBe(0);

			await expect(genaiClient._executeGoogleSearch('sync boom', 'model', 3, false)).rejects.toThrow('Invalid SDK arguments');
			expect(genaiClient.llmConcurrencyGate.getSnapshot().inFlight).toBe(0);

			genaiClient.llmConcurrencyGate.resetForTesting();
		});

		it('falls back to Brave Search on LLM_GATE_TIMEOUT just like LLM_GATE_SHED', async () => {
			genaiClient.llmConcurrencyGate.configure({ maxConcurrent: 1, queueTimeoutMs: 5 });

			let resolveFirstCall;
			const firstCallPromise = new Promise((resolve) => {
				resolveFirstCall = resolve;
			});

			genaiClient.genAI.models.generateContent = jest.fn(() => firstCallPromise);
			global.fetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					web: {
						results: [{ title: 'Brave Fallback', url: 'https://example.com', description: 'ok' }],
					},
				}),
			});

			const call1 = genaiClient._executeGoogleSearch('occupy', 'model', 3, false);
			await new Promise(resolve => setImmediate(resolve));

			const result = await genaiClient.search({ query: 'fallback test' });
			expect(result.results).toHaveLength(1);
			expect(result.results[0].title).toBe('Brave Fallback');

			resolveFirstCall({ response: { candidates: [] } });
			await call1;
			genaiClient.llmConcurrencyGate.resetForTesting();
		});

		it('preserves LLM_GATE_SHED and LLM_GATE_TIMEOUT metadata through llmCallv2', async () => {
			genaiClient.llmConcurrencyGate.configure({ maxConcurrent: 1, queueTimeoutMs: 0 });

			let resolveFirstCall;
			const firstCallPromise = new Promise((resolve) => {
				resolveFirstCall = resolve;
			});
			genaiClient.genAI.models.generateContent = jest.fn(() => firstCallPromise);

			const occupied = genaiClient.llmCall({ prompt: 'occupy' });
			await new Promise(resolve => setImmediate(resolve));

			await expect(
				genaiClient.llmCallv2({ systemPrompt: 's', userPrompt: 'u' }),
			).rejects.toMatchObject({
				code: 'LLM_GATE_SHED',
				status: 503,
				shed: true,
			});

			resolveFirstCall({ response: { text: () => 'done' } });
			await occupied;
			genaiClient.llmConcurrencyGate.resetForTesting();
		});
	});
});
