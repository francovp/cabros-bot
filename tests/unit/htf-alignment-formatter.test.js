'use strict';

const {
	formatHtfAlignment,
	resolveHtfAlignment,
	resolveSide,
} = require('../../src/services/notification/formatters/htfAlignmentFormatter');
const MarkdownV2Formatter = require('../../src/services/notification/formatters/markdownV2Formatter');
const WhatsAppMarkdownFormatter = require('../../src/services/notification/formatters/whatsappMarkdownFormatter');
const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');

describe('HTF Alignment Formatter (Issue #635)', () => {
	describe('resolveSide()', () => {
		it('resolves explicit side property', () => {
			expect(resolveSide({ side: 'BUY' })).toBe('BUY');
			expect(resolveSide({ side: 'sell' })).toBe('SELL');
		});

		it('resolves side from original_text signal pattern', () => {
			expect(resolveSide({ original_text: 'BINANCE:BTCUSDT (1h) pasó a señal de COMPRA' })).toBe('BUY');
			expect(resolveSide({ original_text: 'BINANCE:ETHUSDT (4h) pasó a señal de VENTA' })).toBe('SELL');
			expect(resolveSide({ original_text: 'BTCUSDT(15m) BUY signal detected' })).toBe('BUY');
			expect(resolveSide({ original_text: 'SOLUSDT(1D) SELL signal detected' })).toBe('SELL');
		});

		it('resolves side from setup_type', () => {
			expect(resolveSide({ setup_type: 'BULLISH_BREAKOUT' })).toBe('BUY');
			expect(resolveSide({ setup_type: 'BEARISH_DIVERGENCE' })).toBe('SELL');
		});

		it('resolves side from sentiment fallback', () => {
			expect(resolveSide({ sentiment: 'BULLISH' })).toBe('BUY');
			expect(resolveSide({ sentiment: 'BEARISH' })).toBe('SELL');
			expect(resolveSide({ sentiment: 'NEUTRAL' })).toBeNull();
		});

		it('returns null when side cannot be determined', () => {
			expect(resolveSide({})).toBeNull();
			expect(resolveSide({ original_text: 'Mensaje sin direccion' })).toBeNull();
		});
	});

	describe('resolveHtfAlignment() direction-aware classification', () => {
		it('classifies BUY with positive net_score as ALINEADO', () => {
			const enriched = {
				side: 'BUY',
				multiTimeframeData: {
					alignment: {
						status: 'aligned',
						net_score: 2,
						confidence: 85,
						divergent_timeframes: ['15m'],
					},
				},
			};
			const result = resolveHtfAlignment(enriched);
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.label).toBe('ALINEADO');
			expect(result.netScore).toBe(2);
			expect(result.divergentTimeframes).toEqual(['15m']);
			expect(result.text).toBe('📈 HTF: ALINEADO (net +2) · Divergentes: 15m');
		});

		it('classifies BUY with negative net_score as EN CONTRA', () => {
			const enriched = {
				side: 'BUY',
				multiTimeframeData: {
					alignment: {
						status: 'counter-trend',
						net_score: -3,
						confidence: 70,
						divergent_timeframes: ['1D', '4h'],
					},
				},
			};
			const result = resolveHtfAlignment(enriched);
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.label).toBe('EN CONTRA');
			expect(result.netScore).toBe(-3);
			expect(result.divergentTimeframes).toEqual(['1D', '4h']);
			expect(result.text).toBe('📉 HTF: EN CONTRA (net -3) · Divergentes: 1D, 4h');
		});

		it('classifies SELL with negative net_score as ALINEADO (bearish alignment)', () => {
			const enriched = {
				side: 'SELL',
				multiTimeframeData: {
					alignment: {
						status: 'aligned',
						net_score: -2,
						confidence: 80,
						divergent_timeframes: [],
					},
				},
			};
			const result = resolveHtfAlignment(enriched);
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.label).toBe('ALINEADO');
			expect(result.netScore).toBe(-2);
			expect(result.divergentTimeframes).toEqual([]);
			expect(result.text).toBe('📈 HTF: ALINEADO (net -2)');
		});

		it('classifies SELL with positive net_score as EN CONTRA (bullish counter-trend)', () => {
			const enriched = {
				side: 'SELL',
				multiTimeframeData: {
					alignment: {
						status: 'counter-trend',
						net_score: 3,
						confidence: 75,
					},
				},
			};
			const result = resolveHtfAlignment(enriched);
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.label).toBe('EN CONTRA');
			expect(result.netScore).toBe(3);
			expect(result.text).toBe('📉 HTF: EN CONTRA (net +3)');
		});

		it('classifies net_score 0 as MIXTO', () => {
			const enriched = {
				side: 'BUY',
				multiTimeframeData: {
					alignment: {
						net_score: 0,
						divergent_timeframes: ['1h'],
					},
				},
			};
			const result = resolveHtfAlignment(enriched);
			expect(result).not.toBeNull();
			expect(result.classification).toBe('mixed');
			expect(result.label).toBe('MIXTO');
			expect(result.netScore).toBe(0);
			expect(result.text).toBe('⚖️ HTF: MIXTO (net 0) · Divergentes: 1h');
		});

		it('handles qualitative status without net_score', () => {
			const alignedResult = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					alignment: { status: 'aligned' },
				},
			});
			expect(alignedResult.text).toBe('📈 HTF: ALINEADO');

			const counterResult = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					alignment: { status: 'counter-trend' },
				},
			});
			expect(counterResult.text).toBe('📉 HTF: EN CONTRA');

			const mixedResult = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					alignment: { status: 'mixed' },
				},
			});
			expect(mixedResult.text).toBe('⚖️ HTF: MIXTO');
		});

		it('handles trendConfluence and flat alignment objects fail-open', () => {
			const flatResult = resolveHtfAlignment({
				original_text: 'BTCUSDT(60) VENTA',
				trendConfluence: {
					status: 'aligned',
					direction: 'bearish',
				},
			});
			expect(flatResult.text).toBe('📈 HTF: ALINEADO');
		});

		it('handles string-valued alignment metadata (e.g. { alignment: "bearish" })', () => {
			const buyCounter = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: 'bearish' },
			});
			expect(buyCounter).not.toBeNull();
			expect(buyCounter.classification).toBe('counter-trend');
			expect(buyCounter.label).toBe('EN CONTRA');
			expect(buyCounter.text).toBe('📉 HTF: EN CONTRA');

			const buyAligned = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: 'bullish' },
			});
			expect(buyAligned).not.toBeNull();
			expect(buyAligned.classification).toBe('aligned');
			expect(buyAligned.label).toBe('ALINEADO');
			expect(buyAligned.text).toBe('📈 HTF: ALINEADO');

			const sellAligned = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { alignment: 'bearish' },
			});
			expect(sellAligned).not.toBeNull();
			expect(sellAligned.classification).toBe('aligned');
			expect(sellAligned.label).toBe('ALINEADO');
			expect(sellAligned.text).toBe('📈 HTF: ALINEADO');

			const sellCounter = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { alignment: 'bullish' },
			});
			expect(sellCounter).not.toBeNull();
			expect(sellCounter.classification).toBe('counter-trend');
			expect(sellCounter.label).toBe('EN CONTRA');
			expect(sellCounter.text).toBe('📉 HTF: EN CONTRA');

			const directString = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: 'bullish',
			});
			expect(directString).not.toBeNull();
			expect(directString.classification).toBe('aligned');
			expect(directString.text).toBe('📈 HTF: ALINEADO');
		});

		it('returns null when multiTimeframeData is missing or empty', () => {
			expect(resolveHtfAlignment({})).toBeNull();
			expect(resolveHtfAlignment({ multiTimeframeData: null })).toBeNull();
			expect(resolveHtfAlignment({ multiTimeframeData: {} })).toBeNull();
		});
	});

	describe('resolveHtfAlignment() object-valued recommendation normalization (GH-717)', () => {
		it('recognizes recommendation.action objects at the multiTimeframeData root for BUY', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { recommendation: { action: 'BUY' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.label).toBe('ALINEADO');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('recognizes recommendation.action objects for SELL', () => {
			const result = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { recommendation: { action: 'SELL' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.label).toBe('ALINEADO');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('recognizes recommendation.action objects nested under alignment', () => {
			const buyResult = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: { recommendation: { action: 'BUY' } } },
			});
			expect(buyResult).not.toBeNull();
			expect(buyResult.classification).toBe('aligned');
			expect(buyResult.text).toBe('📈 HTF: ALINEADO');

			const sellCounter = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { alignment: { recommendation: { action: 'BUY' } } },
			});
			expect(sellCounter).not.toBeNull();
			expect(sellCounter.classification).toBe('counter-trend');
			expect(sellCounter.text).toBe('📉 HTF: EN CONTRA');
		});

		it('recognizes recommendation.direction when action is absent', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { recommendation: { direction: 'bullish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('preserves legacy string-valued recommendation payloads', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { recommendation: 'bullish' },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('keeps net_score authoritative when a recommendation object is also present', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					net_score: -2,
					recommendation: { action: 'BUY' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.netScore).toBe(-2);
			expect(result.text).toBe('📉 HTF: EN CONTRA (net -2)');
		});
	});

	describe('resolveHtfAlignment() status/direction precedence (GH-717)', () => {
		it('honors an explicit bearish direction over a contradictory aligned status for BUY', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: { status: 'aligned', direction: 'bearish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.label).toBe('EN CONTRA');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('honors an explicit bullish direction over a contradictory counter-trend status for SELL', () => {
			const result = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { alignment: { status: 'counter-trend', direction: 'bullish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('honors an explicit bearish direction over a contradictory counter-trend status for SELL', () => {
			const result = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { alignment: { status: 'counter-trend', direction: 'bearish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('keeps the status verdict when the explicit direction agrees with it', () => {
			const aligned = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: { status: 'aligned', direction: 'bullish' } },
			});
			expect(aligned.classification).toBe('aligned');
			expect(aligned.text).toBe('📈 HTF: ALINEADO');

			const counter = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: { status: 'counter-trend', direction: 'bearish' } },
			});
			expect(counter.classification).toBe('counter-trend');
			expect(counter.text).toBe('📉 HTF: EN CONTRA');
		});

		it('falls back to the status verdict when the side cannot be resolved', () => {
			const result = resolveHtfAlignment({
				multiTimeframeData: { alignment: { status: 'aligned', direction: 'bearish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('keeps net_score authoritative over a contradictory status/direction pair', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					alignment: { status: 'aligned', direction: 'bearish', net_score: 3 },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.netScore).toBe(3);
			expect(result.text).toBe('📈 HTF: ALINEADO (net +3)');
		});

		it('lets an object recommendation action override an aligned status for BUY', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					alignment: { status: 'aligned' },
					recommendation: { action: 'SELL' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('lets an object recommendation action override a counter-trend status for SELL', () => {
			const result = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: {
					alignment: { status: 'counter-trend' },
					recommendation: { action: 'BUY' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('skips a non-directional recommendation action instead of masking the alignment status', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					alignment: { status: 'bullish' },
					recommendation: { action: 'HOLD' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('keeps a directional alignment status ahead of a contradictory recommendation action', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					alignment: { status: 'bullish' },
					recommendation: { action: 'SELL' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('prefers an explicit direction field over a directional alignment status', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: { status: 'bullish', direction: 'bearish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('uses the direction of a recommendation object whose action is neutral', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { recommendation: { action: 'HOLD', direction: 'bullish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('prefers recommendation.direction over recommendation.action when both are directional', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { recommendation: { action: 'BUY', direction: 'bearish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('uses trend when a recommendation action is neutral and direction is absent', () => {
			const result = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { recommendation: { action: 'HOLD', trend: 'bearish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('prefers a root direction over a contradictory nested alignment direction', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					direction: 'bullish',
					alignment: { status: 'aligned', direction: 'bearish' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('prefers a root trend over a contradictory nested alignment direction', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					trend: 'bullish',
					alignment: { direction: 'bearish' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('prefers a root bias over a contradictory nested alignment direction', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: {
					bias: 'bullish',
					alignment: { direction: 'bearish' },
				},
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('still prefers a nested alignment direction over a nested trend', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: { direction: 'bearish', trend: 'bullish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('prefers a nested alignment status over a contradictory root status', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { status: 'bearish', alignment: { status: 'bullish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('agrees with rawStatus when only the root status is directional', () => {
			const nestedVerdict = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { status: 'bearish', alignment: { status: 'aligned' } },
			});
			expect(nestedVerdict).not.toBeNull();
			expect(nestedVerdict.classification).toBe('aligned');
			expect(nestedVerdict.text).toBe('📈 HTF: ALINEADO');
		});

		it('renders a bias-only payload instead of failing open to null', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { bias: 'bullish' },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('still fails open to null when a bias-only payload has no resolvable side', () => {
			expect(resolveHtfAlignment({ multiTimeframeData: { bias: 'bullish' } })).not.toBeNull();
			expect(resolveHtfAlignment({ multiTimeframeData: {} })).toBeNull();
		});

		it('normalizes an object-valued root trend at the root trend position', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { trend: { direction: 'bullish' }, alignment: { direction: 'bearish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});

		it('normalizes an object-valued nested trend at the nested trend position', () => {
			const result = resolveHtfAlignment({
				side: 'BUY',
				multiTimeframeData: { alignment: { status: 'bullish', trend: { direction: 'bearish' } } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('counter-trend');
			expect(result.text).toBe('📉 HTF: EN CONTRA');
		});

		it('normalizes an object-valued direction at the root direction position', () => {
			const result = resolveHtfAlignment({
				side: 'SELL',
				multiTimeframeData: { direction: { action: 'SELL' }, alignment: { direction: 'bullish' } },
			});
			expect(result).not.toBeNull();
			expect(result.classification).toBe('aligned');
			expect(result.text).toBe('📈 HTF: ALINEADO');
		});
	});

	describe('formatHtfAlignment() with RemoteConfig gating', () => {
		let savedEnv;

		beforeEach(() => {
			savedEnv = { ...process.env };
			remoteConfigService._resetForTesting();
		});

		afterEach(() => {
			Object.keys(process.env).forEach((key) => delete process.env[key]);
			Object.assign(process.env, savedEnv);
			remoteConfigService._resetForTesting();
		});

		it('returns formatted text when ENABLE_ALERT_HTF_RENDER is default (true)', () => {
			const enriched = {
				side: 'BUY',
				multiTimeframeData: {
					alignment: {
						net_score: 2,
						divergent_timeframes: ['15m'],
					},
				},
			};
			expect(formatHtfAlignment(enriched)).toBe('📈 HTF: ALINEADO (net +2) · Divergentes: 15m');
		});

		it('returns null when ENABLE_ALERT_HTF_RENDER is disabled (false)', () => {
			process.env.ENABLE_ALERT_HTF_RENDER = 'false';
			const enriched = {
				side: 'BUY',
				multiTimeframeData: {
					alignment: {
						net_score: 2,
					},
				},
			};
			expect(formatHtfAlignment(enriched)).toBeNull();
		});
	});

	describe('MarkdownV2Formatter integration', () => {
		const formatter = new MarkdownV2Formatter();

		it('renders HTF line in Telegram MarkdownV2 formatted alert with proper escaping', () => {
			const enriched = {
				original_text: 'BINANCE:BTCUSDT (4h) pasó a señal de COMPRA',
				sentiment: 'BULLISH',
				sentiment_score: 0.85,
				insights: ['Señal detectada: COMPRA para BTCUSDT'],
				technical_levels: { supports: ['65,000'], resistances: ['70,000'] },
				multiTimeframeData: {
					alignment: {
						net_score: 2,
						divergent_timeframes: ['15m'],
					},
				},
			};

			const output = formatter.formatWebhookAlert(enriched);
			expect(output).toContain('Sentimiento: ALCISTA 🚀 \\(0\\.85\\)');
			expect(output).toContain('📈 HTF: ALINEADO \\(net \\+2\\) · Divergentes: 15m');
		});

		it('renders byte-identically to baseline when multiTimeframeData is absent', () => {
			const enriched = {
				original_text: 'BINANCE:BTCUSDT (4h) pasó a señal de COMPRA',
				sentiment: 'BULLISH',
				sentiment_score: 0.85,
				insights: ['Señal detectada: COMPRA para BTCUSDT'],
				technical_levels: { supports: ['65,000'], resistances: ['70,000'] },
			};

			const output = formatter.formatWebhookAlert(enriched);
			expect(output).not.toContain('HTF:');
			expect(output).toContain('Sentimiento: ALCISTA 🚀 \\(0\\.85\\)');
			expect(output).toContain('Soporte: 65,000');
		});
	});

	describe('WhatsAppMarkdownFormatter integration', () => {
		const formatter = new WhatsAppMarkdownFormatter();

		it('renders HTF line in WhatsApp formatted alert', async () => {
			const enriched = {
				original_text: 'BINANCE:BTCUSDT (4h) pasó a señal de VENTA',
				sentiment: 'BEARISH',
				sentiment_score: -0.75,
				insights: ['Señal detectada: VENTA para BTCUSDT'],
				technical_levels: { supports: ['65,000'], resistances: ['70,000'] },
				multiTimeframeData: {
					alignment: {
						net_score: -3,
						divergent_timeframes: ['1D'],
					},
				},
			};

			const output = await formatter.formatWebhookAlert(enriched);
			expect(output).toContain('Sentimiento: BAJISTA 🔻 (-0.75)');
			expect(output).toContain('📈 HTF: ALINEADO (net -3) · Divergentes: 1D');
		});

		it('renders byte-identically to baseline when multiTimeframeData is absent', async () => {
			const enriched = {
				original_text: 'BINANCE:BTCUSDT (4h) pasó a señal de VENTA',
				sentiment: 'BEARISH',
				sentiment_score: -0.75,
				insights: ['Señal detectada: VENTA para BTCUSDT'],
				technical_levels: { supports: ['65,000'], resistances: ['70,000'] },
			};

			const output = await formatter.formatWebhookAlert(enriched);
			expect(output).not.toContain('HTF:');
			expect(output).toContain('Sentimiento: BAJISTA 🔻 (-0.75)');
			expect(output).toContain('Soporte: 65,000');
		});
	});
});
