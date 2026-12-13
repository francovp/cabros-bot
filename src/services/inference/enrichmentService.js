/**
 * LLM Alert Enrichment Service
 * Optional secondary enrichment using Azure AI Inference
 * 003-news-monitor: User Story 6 (optional enrichment)
 * Conservative confidence selection: min(Gemini, LLM)
 */

const { getAzureAIClient } = require('./azureAiClient');
const { sendWithRetry } = require('../../lib/retryHelper');
const { getPromptService, PromptKeys } = require('../prompts');
const sentryService = require('../monitoring/SentryService');
const { normalizeUsageMetadata } = require('../../lib/tokenUsage');
const { resolveRemoteOverride } = require('../remoteConfig/resolveRemoteOverride');

function isEnrichmentEnabled() {
	const remoteOverride = resolveRemoteOverride('ENABLE_LLM_ALERT_ENRICHMENT');
	if (typeof remoteOverride === 'boolean') {
		return remoteOverride;
	}
	return process.env.ENABLE_LLM_ALERT_ENRICHMENT === 'true';
}

const promptService = getPromptService();

function formatSourcesForPrompt(sources = []) {
	if (!Array.isArray(sources) || sources.length === 0) {
		return 'none';
	}

	return sources
		.map(source => {
			if (typeof source === 'string') {
				return source;
			}

			if (source && typeof source === 'object') {
				return source.title || source.url || source.sourceDomain || 'source';
			}

			return 'source';
		})
		.join(', ');
}

class EnrichmentService {
	constructor() {
		this.azureClient = getAzureAIClient();
		// 10s timeout
		this.timeout = 10000;
	}

	/**
   * Check if enrichment is enabled and configured
   * @returns {boolean} True if enrichment can be used
   */
	isEnabled() {
		if (!isEnrichmentEnabled()) {
			return false;
		}
		return this.azureClient.validate();
	}

	/**
   * Build enrichment prompt from analysis result
   * @param {Object} analysisData - Gemini analysis with confidence
   * @returns {Promise<{systemPrompt: string, userPrompt: string}>} Prompt pair for LLM
   */
	async buildEnrichmentPrompt(analysisData) {
		const {
			headline,
			sentiment_score,
			event_significance,
			sources = [],
			gemini_confidence,
			confidence,
		} = analysisData;

		return promptService.getChatPrompt(PromptKeys.CONFIDENCE_ENRICHMENT, {
			headline,
			sentimentScore: sentiment_score,
			eventSignificance: event_significance,
			sourcesCount: sources.length,
			sourcesText: formatSourcesForPrompt(sources),
			geminiConfidence: gemini_confidence ?? confidence ?? 0,
		});
	}

	/**
   * Enrich alert with secondary LLM analysis
   * Applies conservative confidence selection
   * @param {Object} geminiAnalysis - Gemini analysis result
   * @param {Object} [options] - Additional options (e.g. signal, timeout)
   * @returns {Promise<Object|null>} Enrichment metadata or null on failure
   */
	async enrichAlert(geminiAnalysis, options = {}) {
		if (!this.isEnabled()) {
			console.debug('[EnrichmentService] Enrichment disabled');
			return null;
		}

		const { tokenCostBudgetService, registerGlobalUsage, normalizeUsageMetadata: normalizeUsage } = require('../../lib/tokenUsage');
		const isExceeded = tokenCostBudgetService?.isBudgetExceededAsync
			? await tokenCostBudgetService.isBudgetExceededAsync()
			: tokenCostBudgetService?.isBudgetExceeded();
		if (isExceeded) {
			console.warn('[EnrichmentService] Daily token cost budget exceeded, skipping secondary LLM enrichment');
			return null;
		}

		const { confidence: geminiConfidence } = geminiAnalysis;
		const timeoutBudgetMs = (typeof options?.timeout === 'number' && options.timeout > 0)
			? options.timeout
			: this.timeout;

		const timeoutController = new AbortController();
		let timeoutId = null;
		if (timeoutBudgetMs > 0) {
			timeoutId = setTimeout(() => {
				timeoutController.abort(new Error(`Enrichment budget exceeded (${timeoutBudgetMs}ms)`));
			}, timeoutBudgetMs);
		}

		const combinedSignal = options?.signal
			? AbortSignal.any([options.signal, timeoutController.signal])
			: timeoutController.signal;

		try {
			// Call LLM enrichment with retry logic
			const enrichmentResponse = await sendWithRetry(
				async ({ signal: retrySignal } = {}) => {
					const startTime = Date.now();
					const { systemPrompt, userPrompt } = await this.buildEnrichmentPrompt(geminiAnalysis);
					const activeSignal = retrySignal || combinedSignal;
					const result = await this.azureClient.chatCompletion(systemPrompt, userPrompt, { signal: activeSignal });
					const durationMs = Date.now() - startTime;
					const usage = (typeof normalizeUsage === 'function' ? normalizeUsage(result?.usage) : normalizeUsageMetadata(result?.usage)) || { inputTokens: 0, outputTokens: 0 };
					const modelName = process.env.AZURE_LLM_MODEL || 'gpt-4o-mini';
					// Attribute this call to the `enrichment` feature so paid secondary-model
					// spend is separated from grounding spend in persisted token usage.
					if (options?.tokenUsage && result?.usage) {
						options.tokenUsage.addUsage(result.usage, modelName, 'enrichment');
					}

					if (typeof registerGlobalUsage === 'function') {
						registerGlobalUsage(usage, modelName);
					}

					sentryService.captureLlmMetric({ model: modelName, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, durationMs });
					const rawText = typeof result === 'string' ? result : result?.text;
					return {
						success: true,
						text: rawText,
						raw: result,
					};
				},
				3,
				console,
				{ signal: combinedSignal },
			);

			const isSuccess = enrichmentResponse && (
				enrichmentResponse.success === true ||
				typeof enrichmentResponse === 'string' ||
				typeof enrichmentResponse.text === 'string'
			);

			if (!isSuccess) {
				console.warn('[EnrichmentService] Enrichment failed, using Gemini confidence:', enrichmentResponse?.error || 'Unknown error');
				return null;
			}

			// Parse LLM response
			const responseText = enrichmentResponse.text || (typeof enrichmentResponse === 'string' ? enrichmentResponse : enrichmentResponse.raw?.text || enrichmentResponse.raw);
			const llmResult = this.azureClient.parseJsonResponse(responseText);

			// Apply conservative confidence selection
			const finalConfidence = Math.min(geminiConfidence, llmResult.confidence);

			const enrichmentMetadata = {
				original_confidence: geminiConfidence,
				enriched_confidence: finalConfidence,
				enrichment_applied: true,
				reasoning_excerpt: llmResult.reasoning ? llmResult.reasoning.substring(0, 500) : '',
				model_name: process.env.AZURE_LLM_MODEL || 'unknown',
				processing_time_ms: 0,
			};

			console.debug('[EnrichmentService] Enrichment successful', {
				original: geminiConfidence,
				enriched: finalConfidence,
				selected: 'min',
			});

			return enrichmentMetadata;
		} catch (error) {
			console.warn('[EnrichmentService] Enrichment failed, using Gemini confidence:', error.message);
			return null;
		} finally {
			if (timeoutId) {
				clearTimeout(timeoutId);
			}
		}
	}

	/**
   * Get enrichment metadata indicating service is disabled
   * @returns {Object} Metadata with enrichment_applied=false
   */
	getDisabledMetadata(geminiConfidence) {
		return {
			original_confidence: geminiConfidence,
			enriched_confidence: geminiConfidence,
			enrichment_applied: false,
			reasoning_excerpt: 'Enrichment service is disabled',
			model_name: process.env.AZURE_LLM_MODEL || 'none',
			processing_time_ms: 0,
		};
	}

	/**
	 * Validate enrichment configuration
	 * @returns {boolean} True if all required env vars are set
	 */
	validate() {
		if (!isEnrichmentEnabled()) {
			console.debug('[EnrichmentService] Enrichment disabled');
			return true;
		}
		return this.azureClient.validate();
	}
}

// Singleton instance
let instance = null;

function getEnrichmentService() {
	if (!instance) {
		instance = new EnrichmentService();
	}
	return instance;
}

module.exports = {
	getEnrichmentService,
	EnrichmentService,
};
