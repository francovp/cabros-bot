'use strict';

const {
	TokenUsageTracker,
	GlobalTokenCostBudgetTracker,
	globalTokenTracker,
	tokenCostBudgetService,
	registerGlobalUsage,
	MODEL_PRICING,
} = require('../../src/lib/tokenUsage');

describe('Token Cost Budget Tracking', () => {
	const originalEnv = process.env;

	beforeEach(() => {
		process.env = { ...originalEnv };
		delete process.env.ENABLE_TOKEN_COST_BUDGET;
		delete process.env.TOKEN_COST_DAILY_BUDGET_USD;
		delete process.env.TOKEN_COST_WARN_THRESHOLD_PCT;
		delete process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
		delete process.env.BOT_TOKEN;
		globalTokenTracker.reset();
	});

	afterEach(() => {
		process.env = originalEnv;
		globalTokenTracker.reset();
		jest.restoreAllMocks();
	});

	describe('TokenUsageTracker & Spend Calculation', () => {
		it('calculates estimated spend for known models accurately', () => {
			const tracker = new TokenUsageTracker();
			// gemini-2.0-flash: $0.10/1M input, $0.40/1M output
			tracker.addUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');

			const total = tracker.getTotalUsage();
			expect(total.inputTokens).toBe(1_000_000);
			expect(total.outputTokens).toBe(1_000_000);
			expect(total.totalTokens).toBe(2_000_000);
			expect(total.estimatedSpendUsd).toBeCloseTo(0.50, 4);
		});

		it('calculates spend for gemini-2.5-flash correctly', () => {
			const tracker = new TokenUsageTracker();
			// gemini-2.5-flash: $0.30/1M input, $2.50/1M output
			tracker.addUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.5-flash');

			const total = tracker.getTotalUsage();
			expect(total.estimatedSpendUsd).toBeCloseTo(2.80, 4);
		});

		it('calculates spend for fallback/unknown models using default pricing', () => {
			const tracker = new TokenUsageTracker();
			tracker.addUsage({ inputTokens: 100_000, outputTokens: 50_000 }, 'custom-model-xyz');

			const total = tracker.getTotalUsage();
			expect(total.inputTokens).toBe(100_000);
			expect(total.outputTokens).toBe(50_000);
			// Default pricing: $0.15/$0.60 per 1M -> 100k*0.15 + 50k*0.60 = $0.045
			expect(total.estimatedSpendUsd).toBe(0.045);
		});

		it('handles undefined or null usage objects gracefully', () => {
			const tracker = new TokenUsageTracker();
			tracker.addUsage(null, 'gemini-2.0-flash');
			tracker.addUsage(undefined, 'gemini-2.0-flash');
			tracker.addUsage({}, 'gemini-2.0-flash');

			expect(tracker.getTotalUsage().totalTokens).toBe(0);
			expect(tracker.getTotalUsage().estimatedSpendUsd).toBe(0);
		});
	});

	describe('GlobalTokenCostBudgetTracker', () => {
		it('defaults to disabled when ENABLE_TOKEN_COST_BUDGET is not set', () => {
			const tracker = new GlobalTokenCostBudgetTracker();
			expect(tracker.isEnabled()).toBe(false);
			expect(tracker.isBudgetExceeded()).toBe(false);
			expect(tracker.isWarningThresholdReached()).toBe(false);

			const status = tracker.getBudgetStatus();
			expect(status.enabled).toBe(false);
			expect(status.status).toBe('disabled');
			expect(status.dailySpendUsd).toBe(0);
		});

		it('parses budget configuration correctly when enabled', () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '10.50';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '75';

			const tracker = new GlobalTokenCostBudgetTracker();
			expect(tracker.isEnabled()).toBe(true);

			const config = tracker.getBudgetConfig();
			expect(config.enabled).toBe(true);
			expect(config.dailyBudgetUsd).toBe(10.50);
			expect(config.budgetUsd).toBe(10.50);
			expect(config.warnThresholdPct).toBe(75);

			const status = tracker.getBudgetStatus();
			expect(status.enabled).toBe(true);
			expect(status.status).toBe('ready');
			expect(status.budgetUsd).toBe(10.50);
		});

		it('falls back to safe defaults on invalid budget environment values', () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '-5';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '150';

			const tracker = new GlobalTokenCostBudgetTracker();
			const config = tracker.getBudgetConfig();
			expect(config.dailyBudgetUsd).toBe(5.0); // default fallback
			expect(config.warnThresholdPct).toBe(80); // default fallback
		});

		it('tracks spend accumulation and updates utilizationPct', () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '1.00';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '80';

			const tracker = new GlobalTokenCostBudgetTracker();
			// 1M input ($0.10) + 1M output ($0.40) for gemini-2.0-flash = $0.50 (50% of $1.00)
			tracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');

			const status = tracker.getBudgetStatus();
			expect(status.dailySpendUsd).toBeCloseTo(0.50, 4);
			expect(status.utilizationPct).toBe(50);
			expect(tracker.isBudgetExceeded()).toBe(false);
			expect(tracker.isWarningThresholdReached()).toBe(false);
		});

		it('triggers warning threshold notification and flag when threshold is crossed', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '1.00';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '80';

			const tracker = new GlobalTokenCostBudgetTracker();
			const notifySpy = jest.spyOn(tracker, '_sendAdminNotification').mockResolvedValue();

			// For gemini-2.0-flash: 1.7M output tokens ($0.68) + 1.7M input tokens ($0.17) = $0.85
			// $0.85 / $1.00 = 85% >= 80% warning threshold
			tracker.recordUsage({ inputTokens: 1_700_000, outputTokens: 1_700_000 }, 'gemini-2.0-flash');

			expect(tracker.isWarningThresholdReached()).toBe(true);
			expect(tracker.isBudgetExceeded()).toBe(false);
			expect(notifySpy).toHaveBeenCalledTimes(1);
			expect(notifySpy).toHaveBeenCalledWith(
				'warning',
				expect.objectContaining({ utilizationPct: 85, warnThresholdPct: 80 }),
			);

			// Subsequent usage below 100% does not re-trigger warning notification
			tracker.recordUsage({ inputTokens: 10_000, outputTokens: 10_000 }, 'gemini-2.0-flash');
			expect(notifySpy).toHaveBeenCalledTimes(1);
		});

		it('triggers budget ceiling notification and marks budget exceeded when 100% reached', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '1.00';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '80';

			const tracker = new GlobalTokenCostBudgetTracker();
			const notifySpy = jest.spyOn(tracker, '_sendAdminNotification').mockResolvedValue();

			// Add $1.00 spend (2M in = $0.20 + 2M out = $0.80 -> $1.00)
			tracker.recordUsage({ inputTokens: 2_000_000, outputTokens: 2_000_000 }, 'gemini-2.0-flash');

			expect(tracker.isBudgetExceeded()).toBe(true);
			// Both warning and ceiling triggered
			expect(notifySpy).toHaveBeenCalledTimes(2);
			expect(notifySpy).toHaveBeenLastCalledWith(
				'limit',
				expect.objectContaining({ utilizationPct: 100 }),
			);

			// Additional usage does not spam notifications
			tracker.recordUsage({ inputTokens: 100_000, outputTokens: 100_000 }, 'gemini-2.0-flash');
			expect(notifySpy).toHaveBeenCalledTimes(2);
		});

		it('resets spend and notification flags on UTC day rollover', () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '1.00';

			// Day 1
			const day1 = new Date('2026-03-29T12:00:00.000Z').getTime();
			jest.spyOn(Date, 'now').mockReturnValue(day1);

			const tracker = new GlobalTokenCostBudgetTracker();
			const notifySpy = jest.spyOn(tracker, '_sendAdminNotification').mockResolvedValue();

			tracker.recordUsage({ inputTokens: 2_000_000, outputTokens: 2_000_000 }, 'gemini-2.0-flash');
			expect(tracker.isBudgetExceeded()).toBe(true);
			expect(tracker.getBudgetStatus().alertsSent).toBe(2);

			// Day 2 (rollover)
			const day2 = new Date('2026-03-30T01:00:00.000Z').getTime();
			jest.spyOn(Date, 'now').mockReturnValue(day2);

			expect(tracker.isBudgetExceeded()).toBe(false);
			expect(tracker.isWarningThresholdReached()).toBe(false);
			const status = tracker.getBudgetStatus();
			expect(status.dailySpendUsd).toBe(0);
			expect(status.alertsSent).toBe(0);
		});

		it('keeps getBudgetStatus aligned with isBudgetExceeded and utilizationPct when fractional ceiling rounds up', () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.016';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '80';

			const tracker = new GlobalTokenCostBudgetTracker();
			const notifySpy = jest.spyOn(tracker, '_sendAdminNotification').mockResolvedValue();

			// 36k in ($0.0036) + 36k out ($0.0144) for gemini-2.0-flash = $0.0180 spend (> 0.016, < rounded 0.02)
			tracker.recordUsage({ inputTokens: 36_000, outputTokens: 36_000 }, 'gemini-2.0-flash');

			const status = tracker.getBudgetStatus();
			expect(tracker.isBudgetExceeded()).toBe(true);
			expect(status.status).toBe('exceeded');
			expect(status.ready).toBe(false);
			expect(status.dailySpendUsd).toBe(0.018);
			expect(status.budgetUsd).toBe(0.02);
			expect(status.utilizationPct).toBe(112.5);
		});

		it('keeps getBudgetStatus aligned with isBudgetExceeded and isWarningThresholdReached when fractional ceiling rounds down or hits warning rounding boundary', () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.014';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '80';

			const tracker = new GlobalTokenCostBudgetTracker();
			const notifySpy = jest.spyOn(tracker, '_sendAdminNotification').mockResolvedValue();

			// 24k in ($0.0024) + 24k out ($0.0096) for gemini-2.0-flash = $0.0120 spend (< 0.014, > rounded 0.01)
			tracker.recordUsage({ inputTokens: 24_000, outputTokens: 24_000 }, 'gemini-2.0-flash');

			expect(tracker.isBudgetExceeded()).toBe(false);
			expect(tracker.isWarningThresholdReached()).toBe(true);
			let status = tracker.getBudgetStatus();
			expect(status.status).toBe('warning');
			expect(status.ready).toBe(true);
			expect(status.budgetUsd).toBe(0.01);
			expect(status.utilizationPct).toBe(85.7);

			// Warning boundary: 79.96% utilization rounds to 80.0% display but has not crossed 80%
			tracker.reset();
			notifySpy.mockClear();
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '10.00';
			tracker.recordUsage({ inputTokens: 15_992_000, outputTokens: 15_992_000 }, 'gemini-2.0-flash'); // $7.9960 / $10 = 79.96%
			expect(tracker.isWarningThresholdReached()).toBe(false);
			expect(notifySpy).not.toHaveBeenCalled();
			status = tracker.getBudgetStatus();
			expect(status.utilizationPct).toBe(80);
			expect(status.status).toBe('ready');
			expect(status.alertsSent).toBe(0);
		});

		it('fails open if admin notification throws', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '1.00';
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '12345';
			process.env.BOT_TOKEN = 'test-token';

			const tracker = new GlobalTokenCostBudgetTracker();
			jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Telegram API connection timeout'));
			const consoleErrorSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

			// Should not throw even if notification delivery fails
			expect(() => {
				tracker.recordUsage({ inputTokens: 2_000_000, outputTokens: 2_000_000 }, 'gemini-2.0-flash');
			}).not.toThrow();

			// Wait a tick for async dispatch to resolve
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(consoleErrorSpy).toHaveBeenCalled();
		});

		it('does not double count when request-scoped addUsage is called without recordGlobal', () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '5.00';

			const requestTracker = new TokenUsageTracker();
			const usage = { inputTokens: 500, outputTokens: 500 };

			// Request-scoped adds to request tracker only
			requestTracker.addUsage(usage, 'gemini-2.0-flash');
			expect(requestTracker.getTotalUsage().totalTokens).toBe(1000);
			expect(globalTokenTracker.getTotalUsage().totalTokens).toBe(0);

			// Calling registerGlobalUsage records into global tracker
			registerGlobalUsage(usage, 'gemini-2.0-flash');
			expect(globalTokenTracker.getTotalUsage().totalTokens).toBe(1000);
		});
	});

	describe('Call-Site Fail-Open Budget Guard Behavior', () => {
		it('gemini.generateGroundedSummary falls back to raw text slice when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			// Exceed budget
			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const gemini = require('../../src/services/grounding/gemini');
			const result = await gemini.generateGroundedSummary({
				text: 'BTC is breaking resistance at $90k with huge volume',
				searchResults: [],
			});
			expect(result).toBeDefined();
			expect(result.summary).toContain('BTC is breaking resistance');
			expect(result.budgetExceeded).toBe(true);
		});

		it('gemini.analyzeNewsForSymbol returns fallback event when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const gemini = require('../../src/services/grounding/gemini');
			const result = await gemini.analyzeNewsForSymbol('BTC', 'Breaking market headlines');
			expect(result).toBeDefined();
			expect(result.event_category).toBe('none');
			expect(result.budgetExceeded).toBe(true);
		});

		it('gemini.generateEnrichedAlert returns neutral fallback when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const gemini = require('../../src/services/grounding/gemini');
			const result = await gemini.generateEnrichedAlert({
				text: 'BINANCE:BTCUSDT long signal triggered at key support',
			});
			expect(result).toBeDefined();
			expect(result.sentiment).toBe('NEUTRAL');
			expect(result.budgetExceeded).toBe(true);
		});

		it('grounding.deriveSearchQuery returns alertText directly when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const { deriveSearchQuery } = require('../../src/services/grounding/grounding');
			const query = await deriveSearchQuery('ETHUSDT breakout trade');
			expect(query).toBe('ETHUSDT breakout trade');
		});

		it('grounding.groundAlert returns ungrounded alert fallback when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const { groundAlert } = require('../../src/services/grounding/grounding');
			const result = await groundAlert({ text: 'SOLUSDT massive momentum' });
			expect(result.sentiment).toBe('NEUTRAL');
			expect(result.budgetExceeded).toBe(true);
			expect(result.sources).toEqual([]);
		});

		it('geminiPriceService.fetchGeminiPrice returns null when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const geminiPriceService = require('../../src/services/grounding/geminiPriceService');
			const result = await geminiPriceService.fetchGeminiPrice('BTC');
			expect(result).toBeNull();
		});

		it('genaiClient.llmCallv2 throws TOKEN_BUDGET_EXCEEDED when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const genaiClient = require('../../src/services/grounding/genaiClient');
			await expect(genaiClient.llmCallv2({ systemPrompt: 'test', userPrompt: 'test' }))
				.rejects
				.toThrow('Daily token cost budget exceeded');
		});

		it('resolves model pricing across provider prefixes, suffixes, and fallback', () => {
			const tracker = new GlobalTokenCostBudgetTracker();

			// Strip google/ and -001
			const geminiFlash = tracker.calculateCost(1_000_000, 1_000_000, 'google/gemini-2.0-flash-001');
			expect(geminiFlash.inputCost).toBeCloseTo(0.10, 4);
			expect(geminiFlash.outputCost).toBeCloseTo(0.40, 4);

			// Strip google-ai-studio/
			const gemini25 = tracker.calculateCost(1_000_000, 1_000_000, 'google-ai-studio/gemini-2.5-flash');
			expect(gemini25.inputCost).toBeCloseTo(0.30, 4);
			expect(gemini25.outputCost).toBeCloseTo(2.50, 4);

			// Strip azure/
			const gpt4oMini = tracker.calculateCost(1_000_000, 1_000_000, 'azure/gpt-4o-mini');
			expect(gpt4oMini.inputCost).toBeCloseTo(0.15, 4);
			expect(gpt4oMini.outputCost).toBeCloseTo(0.60, 4);

			// Unrecognized model falls back to default nonzero price to preserve budget limits
			const unknownModel = tracker.calculateCost(1_000_000, 1_000_000, 'custom-vendor/new-llm');
			expect(unknownModel.inputCost).toBeGreaterThan(0);
			expect(unknownModel.outputCost).toBeGreaterThan(0);

			// Hosted Gemma is charged nonzero rate
			const gemma = tracker.calculateCost(1_000_000, 1_000_000, 'google/gemma-2-9b-it');
			expect(gemma.inputCost).toBe(0.07);
			expect(gemma.outputCost).toBe(0.07);

			// Explicit free variants are zero cost
			const freeModel = tracker.calculateCost(1_000_000, 1_000_000, 'meta-llama/llama-3.1-8b-instruct:free');
			expect(freeModel.inputCost).toBe(0);
			expect(freeModel.outputCost).toBe(0);
		});

		it('does not increment alertsSent or latch flags if admin notification delivery fails', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '1.00';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '80';

			const tracker = new GlobalTokenCostBudgetTracker();
			// Simulate delivery failure (e.g. no admin chat or network error)
			const notifySpy = jest.spyOn(tracker, '_sendAdminNotification').mockResolvedValue(false);

			// 85% spend crossed
			tracker.recordUsage({ inputTokens: 1_700_000, outputTokens: 1_700_000 }, 'gemini-2.0-flash');
			await Promise.resolve();

			expect(notifySpy).toHaveBeenCalledTimes(1);
			expect(tracker.warningAlertSent).toBe(false);
			expect(tracker.alertsSent).toBe(0);

			// Now simulate successful delivery when retried
			notifySpy.mockResolvedValue(true);
			tracker.recordUsage({ inputTokens: 10_000, outputTokens: 10_000 }, 'gemini-2.0-flash');
			await Promise.resolve();

			expect(tracker.warningAlertSent).toBe(true);
			expect(tracker.alertsSent).toBe(1);
		});

		it('persists spend increments and synchronizes shared spend with Firestore', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '5.00';

			const mockDocRef = {
				set: jest.fn().mockResolvedValue({}),
				get: jest.fn().mockResolvedValue({
					exists: true,
					data: () => ({
						dailySpendUsd: 3.50,
						dailyInputTokens: 2_000_000,
						dailyOutputTokens: 2_000_000,
					}),
				}),
			};
			const mockFirestore = {
				collection: jest.fn().mockReturnValue({
					doc: jest.fn().mockReturnValue(mockDocRef),
				}),
			};

			const tracker = new GlobalTokenCostBudgetTracker();
			tracker.firestore = mockFirestore;

			// Record spend locally
			tracker.recordUsage({ inputTokens: 100_000, outputTokens: 100_000 }, 'gemini-2.0-flash');
			expect(mockFirestore.collection).toHaveBeenCalledWith('tokenBudgets');
			expect(mockDocRef.set).toHaveBeenCalled();

			// Sync spend from shared Firestore replica
			await tracker.syncSharedSpend();
			expect(tracker.dailySpendUsd).toBe(3.50);
		});

		it('enrichmentService guards against exceeded budget and registers global usage', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const { getEnrichmentService } = require('../../src/services/inference/enrichmentService');
			const service = getEnrichmentService();
			jest.spyOn(service, 'isEnabled').mockReturnValue(true);

			const result = await service.enrichAlert({ confidence: 0.8 });
			expect(result).toBeNull();
		});

		it('azureAiClient throws 429 when budget is exceeded', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '0.01';

			globalTokenTracker.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'gemini-2.0-flash');
			expect(tokenCostBudgetService.isBudgetExceeded()).toBe(true);

			const { AzureAIClient } = require('../../src/services/inference/azureAiClient');
			const client = new AzureAIClient();
			jest.spyOn(client, 'validate').mockReturnValue(true);

			await expect(client.chatCompletion('system', 'user'))
				.rejects
				.toThrow('Daily LLM token cost budget exceeded');
		});

		it('_executeGoogleSearch returns usageMetadata and modelUsed to enable budget accounting on grounded search', async () => {
			const genaiClient = require('../../src/services/grounding/genaiClient');
			genaiClient.genAI = {
				models: {
					generateContent: jest.fn().mockResolvedValue({
						response: {
							text: 'Search answer',
							candidates: [{
								groundingMetadata: {
									groundingChunks: [{ web: { title: 'T1', uri: 'https://example.com' } }],
								},
							}],
							usageMetadata: {
								promptTokenCount: 150,
								candidatesTokenCount: 50,
								totalTokenCount: 200,
							},
						},
					}),
				},
			};

			const result = await genaiClient._executeGoogleSearch('crypto news', 'gemini-2.0-flash', 3, false);
			expect(result.usage).toEqual({
				promptTokenCount: 150,
				candidatesTokenCount: 50,
				totalTokenCount: 200,
			});
			expect(result.modelUsed).toBe('gemini-2.0-flash');
		});

		it('preserves response.modelUsed when accounting tokens across providers in deriveSearchQuery', async () => {
			const recordSpy = jest.spyOn(globalTokenTracker, 'recordUsage');
			const genaiClient = require('../../src/services/grounding/genaiClient');
			jest.spyOn(genaiClient, 'llmCallv2').mockResolvedValue({
				text: 'Derived Query',
				usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
				modelUsed: 'deepseek-chat',
			});

			const { deriveSearchQuery } = require('../../src/services/grounding/grounding');
			await deriveSearchQuery('Alert raw text');

			expect(recordSpy).toHaveBeenCalledWith(
				expect.objectContaining({ inputTokens: 100, outputTokens: 25 }),
				'deepseek-chat',
			);
		});

		it('groundAlert registers search usage under actual modelUsed', async () => {
			const recordSpy = jest.spyOn(globalTokenTracker, 'recordUsage');
			const genaiClient = require('../../src/services/grounding/genaiClient');
			jest.spyOn(genaiClient, 'search').mockResolvedValue({
				results: [{ title: 'Doc', snippet: 'Text', url: 'https://doc.com', sourceDomain: 'doc.com' }],
				totalResults: 1,
				searchResultText: 'Doc text',
				usage: { promptTokenCount: 200, candidatesTokenCount: 80, totalTokenCount: 280 },
				modelUsed: 'gemini-2.5-flash',
			});
			const gemini = require('../../src/services/grounding/gemini');
			jest.spyOn(gemini, 'generateEnrichedAlert').mockResolvedValue({
				summary: 'summary',
				indicators: {},
				confidence: 0.8,
			});

			const { groundAlert } = require('../../src/services/grounding/grounding');
			await groundAlert({ text: 'BTC pumping', options: { timeoutMs: 2000 } });

			expect(recordSpy).toHaveBeenCalledWith(
				expect.objectContaining({ promptTokenCount: 200, candidatesTokenCount: 80 }),
				'gemini-2.5-flash',
			);
		});

		it('isBudgetExceededAsync synchronizes remote spend and blocks execution when limit is reached on replica', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '5.00';

			const tracker = new GlobalTokenCostBudgetTracker();
			const mockDocRef = {
				get: jest.fn().mockResolvedValue({
					exists: true,
					data: () => ({
						dailySpendUsd: 5.50,
						dailyInputTokens: 200_000,
						dailyOutputTokens: 200_000,
					}),
				}),
				set: jest.fn().mockResolvedValue(true),
			};
			tracker.firestore = {
				collection: jest.fn().mockReturnValue({
					doc: jest.fn().mockReturnValue(mockDocRef),
				}),
			};

			expect(tracker.isBudgetExceeded()).toBe(false);
			const exceeded = await tracker.isBudgetExceededAsync();
			expect(exceeded).toBe(true);
			expect(tracker.dailySpendUsd).toBe(5.50);
			expect(mockDocRef.get).toHaveBeenCalled();
		});

		it('syncSharedSpendThrottled throttles subsequent reads within interval unless forced', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '10.00';

			const tracker = new GlobalTokenCostBudgetTracker();
			const mockDocRef = {
				get: jest.fn().mockResolvedValue({
					exists: true,
					data: () => ({
						dailySpendUsd: 1.00,
						dailyInputTokens: 10_000,
						dailyOutputTokens: 10_000,
					}),
				}),
				set: jest.fn().mockResolvedValue(true),
			};
			tracker.firestore = {
				collection: jest.fn().mockReturnValue({
					doc: jest.fn().mockReturnValue(mockDocRef),
				}),
			};

			await tracker.syncSharedSpendThrottled();
			expect(mockDocRef.get).toHaveBeenCalledTimes(1);

			// Calling again immediately without force should throttle and not call doc.get
			await tracker.syncSharedSpendThrottled();
			expect(mockDocRef.get).toHaveBeenCalledTimes(1);

			// Calling with force: true should bypass throttle
			await tracker.syncSharedSpendThrottled({ force: true });
			expect(mockDocRef.get).toHaveBeenCalledTimes(2);
		});

		it('tracks spend increment write in backgroundTaskTracker for shutdown protection', async () => {
			const { waitForBackgroundTasks, resetForTesting } = require('../../src/lib/backgroundTaskTracker');
			resetForTesting();

			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '10.00';

			let resolveWrite;
			const writePromise = new Promise((res) => { resolveWrite = res; });
			const mockDocRef = {
				set: jest.fn().mockReturnValue(writePromise),
			};

			const tracker = new GlobalTokenCostBudgetTracker();
			tracker.firestore = {
				collection: jest.fn().mockReturnValue({
					doc: jest.fn().mockReturnValue(mockDocRef),
				}),
			};

			tracker._persistSpendIncrement(0.05, 100, 100);

			let drained = false;
			const waitPromise = waitForBackgroundTasks().then(() => { drained = true; });
			expect(drained).toBe(false);

			resolveWrite({});
			await waitPromise;
			expect(drained).toBe(true);
		});

		it('claims alert threshold atomically via Firestore transaction preventing cross-replica duplicate alerts', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '1.00';
			process.env.TOKEN_COST_WARN_THRESHOLD_PCT = '80';

			const sharedDocData = {
				dailySpendUsd: 0.85,
				alertsSent: 0,
			};

			const mockDocRef = {};
			const runTransactionMock = jest.fn(async (callback) => {
				const tx = {
					get: jest.fn().mockResolvedValue({
						exists: true,
						data: () => ({ ...sharedDocData }),
					}),
					set: jest.fn((ref, updates) => {
						Object.assign(sharedDocData, updates);
					}),
				};
				return callback(tx);
			});

			const tracker1 = new GlobalTokenCostBudgetTracker();
			const tracker2 = new GlobalTokenCostBudgetTracker();

			tracker1.firestore = {
				collection: jest.fn().mockReturnValue({ doc: jest.fn().mockReturnValue(mockDocRef) }),
				runTransaction: runTransactionMock,
			};
			tracker2.firestore = {
				collection: jest.fn().mockReturnValue({ doc: jest.fn().mockReturnValue(mockDocRef) }),
				runTransaction: runTransactionMock,
			};

			const notifySpy1 = jest.spyOn(tracker1, '_sendAdminNotification').mockResolvedValue(true);
			const notifySpy2 = jest.spyOn(tracker2, '_sendAdminNotification').mockResolvedValue(true);

			const config = tracker1.getBudgetConfig();
			// Both replicas attempt to trigger warning alert concurrently
			tracker1._triggerThresholdAlert('warning', config, 85);
			tracker2._triggerThresholdAlert('warning', config, 85);

			const { waitForBackgroundTasks } = require('../../src/lib/backgroundTaskTracker');
			await waitForBackgroundTasks();

			// Only one replica should have successfully claimed and dispatched the notification
			expect(notifySpy1).toHaveBeenCalledTimes(1);
			expect(notifySpy2).toHaveBeenCalledTimes(0);
			expect(sharedDocData.warningAlertSent).toBe(true);
			expect(sharedDocData.alertsSent).toBe(1);
		});

		it('returns a Promise from _triggerThresholdAlert when Firestore is active to allow .catch() chaining and avoid TypeError', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '10.00';

			const mockDocRef = {
				get: jest.fn().mockResolvedValue({ exists: false }),
				set: jest.fn().mockResolvedValue({}),
			};
			const runTransactionMock = jest.fn(async (callback) => {
				const tx = {
					get: jest.fn().mockResolvedValue({ exists: false, data: () => ({}) }),
					set: jest.fn(),
				};
				return callback(tx);
			});

			const tracker = new GlobalTokenCostBudgetTracker();
			tracker.firestore = {
				collection: jest.fn().mockReturnValue({ doc: jest.fn().mockReturnValue(mockDocRef) }),
				runTransaction: runTransactionMock,
			};

			jest.spyOn(tracker, '_sendAdminNotification').mockResolvedValue(true);
			const config = tracker.getBudgetConfig();

			// Calling _triggerThresholdAlert must return a Promise that supports .catch() chaining
			const alertPromise = tracker._triggerThresholdAlert('warning', config, 85);
			expect(alertPromise).toBeDefined();
			expect(typeof alertPromise?.then).toBe('function');
			expect(typeof alertPromise?.catch).toBe('function');

			// Chaining .catch() should not throw TypeError
			let catchError = null;
			try {
				alertPromise.catch(() => {});
			} catch (err) {
				catchError = err;
			}
			expect(catchError).toBeNull();

			await alertPromise;

			// Also verify that recordUsage triggering budget alerts with Firestore does not throw TypeError: Cannot read properties of undefined (reading 'catch')
			const tracker2 = new GlobalTokenCostBudgetTracker();
			tracker2.firestore = {
				collection: jest.fn().mockReturnValue({ doc: jest.fn().mockReturnValue(mockDocRef) }),
				runTransaction: runTransactionMock,
			};
			jest.spyOn(tracker2, '_sendAdminNotification').mockResolvedValue(true);

			// Adding usage that triggers 100% budget limit
			expect(() => {
				tracker2.recordUsage({ inputCost: 6.00, outputCost: 5.00 }, 'gemini-2.0-flash');
			}).not.toThrow();

			// Unrecognized type returns resolved promise cleanly
			const unknownPromise = tracker2._triggerThresholdAlert('unknown_type', config, 50);
			expect(unknownPromise).toBeInstanceOf(Promise);
			await expect(unknownPromise).resolves.toBeUndefined();

			// Transaction error fallback invokes notification without cascading into unhandled rejection
			const tracker3 = new GlobalTokenCostBudgetTracker();
			tracker3.firestore = {
				collection: jest.fn().mockReturnValue({ doc: jest.fn().mockReturnValue(mockDocRef) }),
				runTransaction: jest.fn().mockRejectedValue(new Error('Firestore transaction aborted')),
			};
			const fallbackNotifySpy = jest.spyOn(tracker3, '_sendAdminNotification').mockResolvedValue(true);
			const fallbackPromise = tracker3._triggerThresholdAlert('warning', config, 85);
			await expect(fallbackPromise).resolves.toBeUndefined();
			expect(fallbackNotifySpy).toHaveBeenCalledWith('warning', expect.any(Object));
		});

		it('discards stale Firestore spend sync results if day rolled over during read', async () => {
			process.env.ENABLE_TOKEN_COST_BUDGET = 'true';
			process.env.TOKEN_COST_DAILY_BUDGET_USD = '10.00';

			let resolveGet;
			const getPromise = new Promise((res) => { resolveGet = res; });
			const mockDocRef = {
				get: jest.fn().mockReturnValue(getPromise),
			};

			const tracker = new GlobalTokenCostBudgetTracker({
				currentDay: '2026-09-19',
				skipInitialSync: true,
				firestore: {
					collection: jest.fn().mockReturnValue({
						doc: jest.fn().mockReturnValue(mockDocRef),
					}),
				},
			});

			const syncPromise = tracker._syncSharedSpend();

			// Simulate day rollover to 2026-09-20 while Firestore read was in-flight
			tracker.checkDayRollover = () => {
				tracker.currentDay = '2026-09-20';
			};

			// Resolve the get with previous day's ceiling spend ($15.00)
			resolveGet({
				exists: true,
				data: () => ({ dailySpendUsd: 15.00, warningAlertSent: true, limitAlertSent: true }),
			});

			await syncPromise;

			// Stale previous-day spend should have been discarded and not applied to new day
			expect(tracker.dailySpendUsd).toBe(0);
			expect(tracker.limitAlertSent).toBe(false);
			expect(tracker.warningAlertSent).toBe(false);
		});
	});
});
