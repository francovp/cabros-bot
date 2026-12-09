'use strict';

const Telegram = require('../../src/services/notification/formatters/markdownV2Formatter');
const WhatsApp = require('../../src/services/notification/formatters/whatsappMarkdownFormatter');

const buyComplete = require('../fixtures/notification/buy-complete.json');
const sellComplete = require('../fixtures/notification/sell-complete.json');
const partialEnrichment = require('../fixtures/notification/partial-enrichment.json');

const unescapeMarkdownV2 = text => text.replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1');

const nonEmptyLines = text => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

const channels = [
	['Telegram', async (data, opts) => unescapeMarkdownV2(new Telegram().formatWebhookAlert(data, opts))],
	['WhatsApp', async (data, opts) => new WhatsApp().formatWebhookAlert(data, opts)],
];

describe.each(channels)('%s compact trade-plan layout (GH-1542)', (_channel, render) => {
	it('places direction, symbol, timeframe and all trade-plan values in the first 4 non-empty lines for BUY', async () => {
		const message = await render(buyComplete);
		const lines = nonEmptyLines(message);
		const firstFour = lines.slice(0, 4).join('\n');

		expect(lines[0]).toContain('COMPRA');
		expect(lines[0]).toContain('BTCUSDT');
		expect(lines[0]).toContain('1h');
		expect(firstFour).toContain('Referencia: 85200.5');
		expect(firstFour).toContain('Invalidez: 83070.49');
		expect(firstFour).toContain('Objetivo: 89460.52');
		expect(firstFour).toContain('R/R: 2');
		expect(lines.length).toBeLessThanOrEqual(8);
	});

	it('places direction, symbol, timeframe and all trade-plan values in the first 4 non-empty lines for SELL', async () => {
		const message = await render(sellComplete);
		const lines = nonEmptyLines(message);
		const firstFour = lines.slice(0, 4).join('\n');

		expect(lines[0]).toContain('VENTA');
		expect(lines[0]).toContain('ETHUSDT');
		expect(lines[0]).toContain('4h');
		expect(firstFour).toContain('Referencia: 3100');
		expect(firstFour).toContain('Invalidez: 3220');
		expect(firstFour).toContain('Objetivo: 2860');
		expect(firstFour).toContain('R/R: 2');
		expect(lines.length).toBeLessThanOrEqual(8);
	});

	it('keeps core message <= 8 lines and omits repeated signal descriptions and diagnostics by default', async () => {
		const message = await render(buyComplete);
		const lines = nonEmptyLines(message);

		expect(lines.length).toBeLessThanOrEqual(8);
		expect(message).not.toContain('Señal detectada:');
		expect(message).not.toContain('Precio actual:');
		expect(message).not.toContain('Grounding');
		expect(message).not.toContain('tradingview-mcp');
		expect(message).not.toContain('Tokens');
		expect(message).not.toContain('Sentimiento: NEUTRO');
		expect(message).toContain('Sentimiento: ALCISTA');
	});

	it('includes numeric technical evidence with timeframe and conflicting HTF alignment in partial enrichment', async () => {
		const message = await render(partialEnrichment);
		const lines = nonEmptyLines(message);

		expect(lines.length).toBeLessThanOrEqual(8);
		expect(lines[0]).toContain('COMPRA');
		expect(lines[0]).toContain('SOLUSDT');
		expect(lines[0]).toContain('15m');
		expect(message).toContain('Plan: provisional');
		expect(message).toContain('EN CONTRA');
		expect(message).toContain('Sentimiento: NEUTRO');
		expect(message).not.toContain('Invalidation and target are unavailable.');
	});

	it('includes nearest S/R distance %, relative volume with timeframe, and material RSI/ADX within <= 2 evidence lines', async () => {
		const message = await render(sellComplete);

		expect(message).toMatch(/Soporte: 2,?920/);
		expect(message).toMatch(/Resistencia: 3,?180/);
		expect(message).toContain('Volumen (4h): 1.60x');
		expect(message).toContain('RSI (4h): 74.5');
		expect(message).toContain('ADX (4h): 28.4');
	});

	it('keeps sparse alerts compact without unavailable placeholders', async () => {
		const message = await render({
			original_text: 'BINANCE:XRPUSDT (1h) BUY',
			sentiment: 'NEUTRAL',
			sentiment_score: 0,
			insights: ['Señal detectada: COMPRA para XRPUSDT en 1h (BINANCE)'],
		});
		const lines = nonEmptyLines(message);

		expect(lines.length).toBeLessThanOrEqual(3);
		expect(message).not.toContain('Referencia:');
		expect(message).not.toContain('Invalidez:');
		expect(message).not.toContain('Objetivo:');
		expect(message).not.toContain('R/R:');
		expect(message).not.toContain('Soporte:');
	});

	it('only includes model and token diagnostics when includeDiagnostics is explicitly true', async () => {
		const withoutDiag = await render(buyComplete);
		expect(withoutDiag).not.toContain('Grounding');
		expect(withoutDiag).not.toContain('Tokens');

		const withDiag = await render(buyComplete, { includeDiagnostics: true });
		expect(withDiag).toContain('Grounding');
		expect(withDiag).toContain('Tokens');
	});

	it('preserves original-text delivery for unstructured alerts', async () => {
		const message = await render({
			original_text: 'Macro Fed rate decision surprise',
			sentiment: 'BULLISH',
			sentiment_score: 0.7,
			insights: ['Yields dropped sharply.'],
		});

		expect(message).toContain('Macro Fed rate decision surprise');
		expect(message).toContain('Yields dropped sharply.');
	});
});

describe('Telegram and WhatsApp parity and MarkdownV2 escaping', () => {
	it('produces equivalent Spanish field order on Telegram and WhatsApp', async () => {
		const tg = unescapeMarkdownV2(new Telegram().formatWebhookAlert(buyComplete));
		const wa = await new WhatsApp().formatWebhookAlert(buyComplete);

		expect(nonEmptyLines(tg)).toEqual(nonEmptyLines(wa));
	});

	it('escapes MarkdownV2 special characters properly in Telegram output', () => {
		const raw = new Telegram().formatWebhookAlert(buyComplete);

		expect(raw).toContain('85200\\.5');
		expect(raw).toContain('83070\\.49');
		expect(raw).toContain('89460\\.52');
		expect(raw).toContain('\\(1h\\)');
		expect(Telegram.findPotentialInvalidLines(raw)).toEqual([]);
	});

	it('escapes underscores and asterisks in exchange/signalClass/rationale for Telegram MarkdownV2', () => {
		const raw = new Telegram().formatWebhookAlert({
			original_text: 'FX_IDC:EURUSD (1h) BUY',
			signalClass: 'trend_continuation',
			sentiment: 'BULLISH',
			sentiment_score: 0.6,
			insights: ['Note with _underscores_ and *asterisks*\nSecond line'],
			sources: null,
		});

		expect(Telegram.findPotentialInvalidLines(raw)).toEqual([]);
		expect(raw).toContain('FX\\_IDC:EURUSD');
		expect(raw).toContain('trend\\_continuation');
		expect(nonEmptyLines(unescapeMarkdownV2(raw)).length).toBeLessThanOrEqual(8);
	});

	it('does not coerce null/empty RSI or ADX to 0 and filters RSI N/A boilerplate', async () => {
		const wa = await new WhatsApp().formatWebhookAlert({
			original_text: 'BINANCE:BTCUSDT (1h) BUY',
			rsi: null,
			adx: '',
			insights: ['RSI N/A (N/A) · ADX N/A (N/A)', 'Levels provisional (derived-quote)'],
			levelsSource: 'derived-quote',
			current_price: 100,
			invalidation_level: 105,
		});

		expect(wa).not.toContain('RSI (1h): 0');
		expect(wa).not.toContain('RSI N/A');
		expect(wa).not.toContain('Levels provisional');
		expect(wa).toContain('Plan: no verificado');
	});

	it('preserves caller rawTimeframe in header while labeling evidence with normalized analysis timeframe', async () => {
		const wa = await new WhatsApp().formatWebhookAlert({
			original_text: 'BINANCE:BTCUSDT (30) BUY',
			current_price: 100,
			insights: ['Volume confirms: YES (1.50x avg)'],
		});

		expect(wa).toContain('BINANCE:BTCUSDT (30)');
		expect(wa).toContain('Volumen (1h): 1.50x');
	});

	it('preserves outcomeAnnotation summary outside the diagnostics gate', async () => {
		const enrichedWithOutcome = {
			original_text: 'BINANCE:BTCUSDT (1h) BUY',
			current_price: 100,
			outcomeAnnotation: { summary: 'Histórico BTCUSDT BUY: 65% acierto (20 señales)' },
			extraText: '*Grounding*: `tradingview-mcp`\nHistórico BTCUSDT BUY: 65% acierto (20 señales)',
		};

		const wa = await new WhatsApp().formatWebhookAlert(enrichedWithOutcome);
		const tg = unescapeMarkdownV2(new Telegram().formatWebhookAlert(enrichedWithOutcome));

		expect(wa).toContain('Histórico BTCUSDT BUY: 65% acierto (20 señales)');
		expect(wa).not.toContain('Grounding');
		expect(tg).toContain('Histórico BTCUSDT BUY: 65% acierto (20 señales)');
		expect(tg).not.toContain('Grounding');
	});

	it('prioritizes contradictory confluence warning even when S/R, volume, HTF and RSI/ADX are present', async () => {
		const wa = await new WhatsApp().formatWebhookAlert({
			original_text: 'BINANCE:BTCUSDT (1h) BUY',
			current_price: 100,
			technical_levels: { supports: ['98'], resistances: ['105'] },
			insights: [
				'Volume confirms: YES (1.50x avg)',
				'Confluencia contradictoria: SELL · Señales Mixtas ⚠️ · Confianza: high',
			],
			rsi: 75,
			adx: 30,
			multiTimeframeData: { alignment: { net_score: 2 } },
		});

		expect(wa).toContain('Confluencia contradictoria: SELL');
		expect(nonEmptyLines(wa).length).toBeLessThanOrEqual(8);
	});

	it('retains ambiguous or malformed Entry trigger lines in delivered alerts', async () => {
		const wa = await new WhatsApp().formatWebhookAlert({
			original_text: 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 101 USD',
			current_price: 100,
			invalidation_level: 95,
			target_level: 110,
			levelsSource: 'tradingview-mcp',
		});

		expect(wa).toContain('Entry trigger: 101 USD');
		expect(wa).not.toContain('Entrada:');
	});
});
