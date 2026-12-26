/* global describe, it, expect */

const {
	normalizeConfidenceUnit,
	resolveEnrichmentConfidence,
} = require('../../src/services/tradingview/confluenceEvidence');
const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');
const { _mergeEnrichmentDataForTesting: mergeEnrichmentData } = require('../../src/controllers/webhooks/handlers/alert/grounding');
const { deriveOrderIntent } = require('../../src/services/trading/AlertSignalRouter');

const BASE_ANALYSIS = {
	price_data: { current_price: 100, change_percent: 1.5 },
	market_sentiment: { overall_rating: 3 },
	atr: { value: 2 },
	support_resistance: { nearest_support: 95, nearest_resistance: 110 },
};

const BASE_SIGNAL = {
	symbol: 'BTCUSDT',
	exchange: 'BINANCE',
	timeframe: '1h',
	side: 'BUY',
};

describe('enrichment confidence normalization and propagation (#1679)', () => {
	describe('normalizeConfidenceUnit', () => {
		it('normalizes valid unit and percentage numbers', () => {
			expect(normalizeConfidenceUnit(0)).toBe(0);
			expect(normalizeConfidenceUnit(-0)).toBe(0);
			expect(normalizeConfidenceUnit(0.72)).toBe(0.72);
			expect(normalizeConfidenceUnit(1)).toBe(1);
			expect(normalizeConfidenceUnit(75)).toBe(0.75);
			expect(normalizeConfidenceUnit(100)).toBe(1);
		});

		it('normalizes known textual labels and numeric strings', () => {
			expect(normalizeConfidenceUnit('very_high')).toBe(0.85);
			expect(normalizeConfidenceUnit('HIGH')).toBe(0.85);
			expect(normalizeConfidenceUnit('medium')).toBe(0.6);
			expect(normalizeConfidenceUnit('moderate')).toBe(0.6);
			expect(normalizeConfidenceUnit('neutral')).toBe(0.6);
			expect(normalizeConfidenceUnit('low')).toBe(0.35);
			expect(normalizeConfidenceUnit('very-low')).toBe(0.35);
			expect(normalizeConfidenceUnit('0.64')).toBe(0.64);
			expect(normalizeConfidenceUnit('80%')).toBe(0.8);
		});

		it('rejects out-of-range, non-finite, empty, and ambiguous values', () => {
			expect(normalizeConfidenceUnit(-0.1)).toBeNull();
			expect(normalizeConfidenceUnit(101)).toBeNull();
			expect(normalizeConfidenceUnit(NaN)).toBeNull();
			expect(normalizeConfidenceUnit(Infinity)).toBeNull();
			expect(normalizeConfidenceUnit('N/A')).toBeNull();
			expect(normalizeConfidenceUnit('')).toBeNull();
			expect(normalizeConfidenceUnit('below')).toBeNull();
			expect(normalizeConfidenceUnit('105%')).toBeNull();
			expect(normalizeConfidenceUnit(null)).toBeNull();
			expect(normalizeConfidenceUnit(undefined)).toBeNull();
		});
	});

	describe('resolveEnrichmentConfidence', () => {
		it('does not fall through to synthetic confluence confidence when MTF alignment is N/A', () => {
			expect(resolveEnrichmentConfidence({
				confluenceData: { confidence: 'medium' },
				multiTimeframeData: { alignment: { confidence: 'N/A' } },
			})).toBeNull();
		});

		it('ignores nested confluence confidence when confluence evidence is absent', () => {
			expect(resolveEnrichmentConfidence({
				confluenceData: {
					news: { count: 0 },
					confluence: { recommendation: 'BUY', confidence: 'high', signals_agree: true },
				},
			})).toBeNull();
		});

		it('prefers explicit MCP confidence over nested sources', () => {
			expect(resolveEnrichmentConfidence({
				explicitConfidence: 0.91,
				confluenceData: { confluence: { confidence: 'low' } },
				multiTimeframeData: { alignment: { confidence: 'medium' } },
			})).toBe(0.91);
		});
	});

	describe('real adapter pipeline -> AlertSignalRouter.deriveOrderIntent', () => {
		const baseConfig = {
			dryRun: true,
			minAbsSentiment: 0.3,
			requireProtectiveExit: true,
			minRiskReward: 1.5,
			riskPerTradeQuote: 10,
			maxNotional: 500,
			minConfidence: 0,
			riskScaleByConfidence: false,
			allowedSymbols: ['BTCUSDT'],
		};

		it('emits normalized confidence from TradingView MCP combined_analysis and preserves it in mergeEnrichmentData', () => {
			const mcpEnriched = tradingViewMcpService._toEnrichedAlert(
				'BINANCE:BTCUSDT(1h) COMPRA',
				BASE_SIGNAL,
				BASE_ANALYSIS,
				null,
				{
					news: { count: 2 },
					confluence: { recommendation: 'BUY', confidence: 'high', signals_agree: true },
				},
				null,
			);
			expect(mcpEnriched.confidence).toBe(0.85);

			const merged = mergeEnrichmentData(
				'BINANCE:BTCUSDT(1h) COMPRA',
				{ sentiment: 'BULLISH', sentiment_score: 0.7, insights: [] },
				mcpEnriched,
				BASE_SIGNAL,
			);
			expect(merged.confidence).toBe(0.85);

			const intent = deriveOrderIntent({
				alert: { text: 'BINANCE:BTCUSDT(1h) COMPRA', enriched: merged },
				parsed: BASE_SIGNAL,
				config: { ...baseConfig, minConfidence: 0.7, riskScaleByConfidence: true },
			});
			expect(intent.skip).toBeUndefined();
			expect(intent.plan.confidence).toBe(0.85);
			expect(intent.plan.effectiveRiskPerTradeQuote).toBe(8.5);
		});

		it('rejects low-confidence BUY from real MCP confluence output when AUTO_TRADE_MIN_CONFIDENCE is set', () => {
			const mcpEnriched = tradingViewMcpService._toEnrichedAlert(
				'BINANCE:BTCUSDT(1h) COMPRA',
				BASE_SIGNAL,
				BASE_ANALYSIS,
				null,
				{
					news: { count: 2 },
					confluence: { recommendation: 'BUY', confidence: 'low', signals_agree: true },
				},
				null,
			);
			expect(mcpEnriched.confidence).toBe(0.35);

			const merged = mergeEnrichmentData('BINANCE:BTCUSDT(1h) COMPRA', {}, mcpEnriched, BASE_SIGNAL);
			const intent = deriveOrderIntent({
				alert: { text: 'BINANCE:BTCUSDT(1h) COMPRA', enriched: merged },
				parsed: BASE_SIGNAL,
				config: { ...baseConfig, minConfidence: 0.7 },
			});
			expect(intent).toEqual({ skip: 'CONFIDENCE_BELOW_THRESHOLD' });
		});

		it('propagates native MTF alignment confidence and refuses N/A fallback to medium', () => {
			const highMtf = tradingViewMcpService._toEnrichedAlert(
				'BINANCE:BTCUSDT(1h) COMPRA',
				BASE_SIGNAL,
				BASE_ANALYSIS,
				null,
				{ recommendation: 'BUY', confidence: 'medium' },
				{ alignment: { status: 'bullish', confidence: 'high' } },
			);
			expect(highMtf.confidence).toBe(0.85);

			const naMtf = tradingViewMcpService._toEnrichedAlert(
				'BINANCE:BTCUSDT(1h) COMPRA',
				BASE_SIGNAL,
				BASE_ANALYSIS,
				null,
				{ recommendation: 'HOLD', confidence: 'medium' },
				{ alignment: { status: 'unavailable', confidence: 'N/A' } },
			);
			expect(naMtf.confidence).toBeUndefined();

			const mergedNa = mergeEnrichmentData('BINANCE:BTCUSDT(1h) COMPRA', {}, naMtf, BASE_SIGNAL);
			expect(mergedNa.confidence).toBeUndefined();
			expect(deriveOrderIntent({
				alert: { text: 'BINANCE:BTCUSDT(1h) COMPRA', enriched: mergedNa },
				parsed: BASE_SIGNAL,
				config: { ...baseConfig, minConfidence: 0.5 },
			})).toEqual({ skip: 'CONFIDENCE_BELOW_THRESHOLD' });
		});

		it('ignores budgetExceeded synthetic gemini confidence in mergeEnrichmentData', () => {
			const merged = mergeEnrichmentData(
				'BINANCE:BTCUSDT(1h) COMPRA',
				{ sentiment: 'BULLISH', sentiment_score: 0.7, confidence: 0.5, budgetExceeded: true },
				{},
				BASE_SIGNAL,
			);
			expect(merged.confidence).toBeUndefined();
		});
	});
});
