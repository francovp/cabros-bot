const Telegram = require('../../src/services/notification/formatters/markdownV2Formatter');
const WhatsApp = require('../../src/services/notification/formatters/whatsappMarkdownFormatter');

const channels = [
	['Telegram', data => new Telegram().formatWebhookAlert(data).replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1')],
	['WhatsApp', data => new WhatsApp().formatWebhookAlert(data)],
];

describe.each(channels)('%s trade plan presentation', (_channel, render) => {
	it('reconciles fallback levels with unavailable prose and labels the quote', async () => {
		const message = await render({
			original_text: 'BINANCE:BTCUSDT (1h) SELL', sentiment_score: 0,
			insights: ['Invalidation and target are unavailable.', 'Momentum is weak.'],
			current_price: 100, invalidation_level: 102.5, target_level: 95,
			risk_reward_ratio: 7, levelsSource: 'derived-quote', priceSource: 'tradingview-mcp',
		});
		expect(message).not.toContain('unavailable.');
		expect(message).toContain('Momentum is weak.');
		expect(message).toContain('Reference quote: 100');
		expect(message).not.toContain('Entry:');
		expect(message).toContain('provisional percentage');
		expect(message).toMatch(/Risk\/Reward: 2(?:\n|$)/g);
	});

	it.each([
		['BUY', 95, 110], ['SELL', 105, 90],
	])('computes %s risk from displayed prices', async (side, stop, target) => {
		const message = await render({ original_text: `BINANCE:BTCUSDT (1h) ${side}`, sentiment_score: 0,
			current_price: 100, invalidation_level: stop, target_level: target, levelsSource: 'tradingview-mcp' });
		expect(message).toMatch(/Risk\/Reward: 2(?:\n|$)/g);
		expect(message).toContain('technical');
	});

	it('does not present invalid or partial legacy levels as a complete plan', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100, invalidation_level: 105, risk_reward_ratio: 2 });
		expect(message).toContain('unavailable');
		expect(message).not.toContain('Risk/Reward:');
	});
	it.each(['derived-quote', 'fallback-trade-plan'])('identifies %s as provisional', async source => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: source });
		expect(message).toContain('provisional percentage');
	});

	it('shows an explicit trigger and matching provider quote time', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 101', sentiment_score: 0,
			current_price: 100, price_data: { current_price: 100, timestamp: '2026-11-29T12:00:00Z' },
			priceSource: 'feed_name', invalidation_level: 96, target_level: 111,
			levelsSource: 'tradingview-mcp' });
		expect(message).toContain('Quote source: feed_name');
		expect(message).toContain('Plan source: tradingview-mcp');
		expect(message).toContain('Quote time: 2026-11-29T12:00:00.000Z');
		expect(message).toContain('Entry trigger: 101');
		expect(message).toMatch(/Risk\/Reward: 2(?:\n|$)/g);
	});

	it('does not treat an untrusted enrichment entry price as an explicit trigger', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100, entry_price: 101, invalidation_level: 95, target_level: 110,
			levelsSource: 'tradingview-mcp' });
		expect(message).not.toContain('Entry trigger:');
		expect(message).toMatch(/Risk\/Reward: 2(?:\n|$)/g);
	});

	it.each(['Entry trigger: 101 USD', 'Entry trigger: 101\nEntry trigger: 102', 'Entry trigger: 101\nEntry trigger: invalid'])('does not infer an ambiguous trigger: %s', async line => {
		const message = await render({ original_text: `BINANCE:BTCUSDT (1h) BUY\n${line}`, sentiment_score: 0,
			current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: 'tradingview-mcp' });
		const riskSection = message.slice(message.indexOf('*Risk Parameters*'));
		expect(riskSection).not.toContain('Entry trigger:');
		expect(riskSection).toMatch(/Risk\/Reward: 2(?:\n|$)/);
	});

	it('does not attribute a different quote timestamp or fabricate a source', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100, price_data: { current_price: 99, timestamp: '2026-11-29T12:00:00Z' } });
		expect(message).not.toContain('Quote time:');
		expect(message).not.toContain('Quote source:');
		expect(message).not.toContain('Entry trigger:');
	});

	it('reconciles Spanish missing-data claims while retaining unrelated facts', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) SELL', sentiment_score: 0,
			insights: ['La invalidación y el objetivo no están disponibles. El volumen es débil.', 'Precio sube y el volumen no está disponible.'],
			current_price: 100, invalidation_level: 105, target_level: 90, levelsSource: 'derived-quote' });
		expect(message).not.toContain('invalidación y el objetivo no están disponibles');
		expect(message).toContain('El volumen es débil');
		expect(message).toContain('Precio sube y el volumen no está disponible');
	});

	it('shows a partial level as unverified without calculating a ratio', async () => {
		const message = await render({ original_text: 'Legacy alert', sentiment_score: 0, invalidation_level: 95 });
		expect(message).toContain('Invalidation: 95');
		expect(message).toContain('unverified');
		expect(message).not.toContain('Risk/Reward:');
	});

	it.each([
		'The target could not be determined.',
		'No hay datos para determinar el objetivo.',
		'No invalidation or target was provided.',
		'Target: N/A.',
		'No se conocen los niveles de invalidación y objetivo.',
		'Unable to determine a target.',
	])('omits contradictory insight: %s', async insight => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) SELL', sentiment_score: 0,
			insights: [insight], current_price: 100, invalidation_level: 105, target_level: 90, levelsSource: 'derived-quote' });
		expect(message).not.toContain(insight);
	});

	it('omits indirect unavailable-level claims when structured levels exist', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) SELL', sentiment_score: 0,
			insights: ['The stop loss cannot be established from available data.', 'Momentum is weak.'],
			current_price: 100, invalidation_level: 105, target_level: 90, levelsSource: 'derived-quote' });
		expect(message).not.toContain('stop loss cannot be established');
		expect(message).toContain('Momentum is weak.');
	});

	it('reconciles take-profit prose without removing unrelated words', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			insights: ['The take-profit cannot be determined.', 'Momentum is unstoppable.'],
			current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: 'derived-quote' });
		expect(message).not.toContain('take-profit cannot be determined');
		expect(message).toContain('Momentum is unstoppable.');
	});

	it('retains market commentary that uses stop as an ordinary verb', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			insights: ['Momentum could stop rising as RSI falls.'], current_price: 100,
			invalidation_level: 95, target_level: 110, levelsSource: 'derived-quote' });
		expect(message).toContain('Momentum could stop rising as RSI falls.');
	});

	it('preserves commentary about unrelated policy targets', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			insights: ['The Fed\'s inflation target is 2%.'], current_price: 100,
			invalidation_level: 95, target_level: 110, levelsSource: 'derived-quote' });
		expect(message).toContain('The Fed\'s inflation target is 2%.');
	});

	it('preserves Spanish inflation target commentary', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			insights: ['El banco central mantiene su objetivo de inflación del 2%.'], current_price: 100,
			invalidation_level: 95, target_level: 110, levelsSource: 'tradingview-mcp' });
		expect(message).toContain('El banco central mantiene su objetivo de inflación del 2%.');
	});

	it('preserves unrelated unemployment and emissions targets', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			insights: ['El objetivo de desempleo es 4%.', 'The government emissions target is 30%.', 'The company profit target is $2 billion.', 'The Fed price target is 2%.', 'The setup improved 5% while the Fed target stayed at 2%.', 'The Fed trade target is 2%.', 'The target is above the 50-day moving average.', 'The target is 2% inflation.', 'The target is 4% unemployment.', 'The target is 3% GDP growth.'], current_price: 100,
			invalidation_level: 95, target_level: 110, levelsSource: 'tradingview-mcp' });
		expect(message).toContain('El objetivo de desempleo es 4%.');
		expect(message).toContain('The government emissions target is 30%.');
		expect(message).toContain('The company profit target is $2 billion.');
		expect(message).toContain('The Fed price target is 2%.');
		expect(message).toContain('The setup improved 5% while the Fed target stayed at 2%.');
		expect(message).toContain('The Fed trade target is 2%.');
		expect(message).toContain('The target is above the 50-day moving average.');
		expect(message).toContain('The target is 2% inflation.');
		expect(message).toContain('The target is 4% unemployment.');
		expect(message).toContain('The target is 3% GDP growth.');
	});

	it('omits provider risk reward claims when displaying a recalculated ratio', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 105', sentiment_score: 0,
			insights: ['Risk/reward is 2:1.', 'Momentum is weak.'], current_price: 100,
			invalidation_level: 95, target_level: 110, levelsSource: 'tradingview-mcp' });
		expect(message).toContain('Risk/Reward: 0.5');
		expect(message).not.toContain('Risk/reward is 2:1.');
		expect(message).toContain('Momentum is weak.');
	});

	it.each(['The recommended target is 200.', 'BTC target is 200.', 'Target of $200.', 'The target price is 200.',
		'The setup has a target of 200.', 'El objetivo recomendado es 200.', 'The risk to reward ratio is 2:1.',
		'The R/R is 2:1.', 'The R:R is 2:1.', 'La relación riesgo beneficio es 2:1.', 'The risk reward ratio is 2:1.',
		'BTCUSDT’s target is $200.', 'Expected target: $200.', 'Our BTC target is 200.', 'The trade has a target at 200.',
		'Risk-to-reward ratio: 2:1.', 'For this trade, the target is $200.', 'The target is .75.',
		'The target is $200 amid 2% inflation.', 'The target is $200 and the target is 2% inflation.',
		'The target should be 200.', 'The target lies at 200.', 'The target is around $200.',
		'The trade can reach 200 as its target.', 'Target is approximately $200.', 'The target is set at $200.',
		'BTC has a target of $200.', 'El objetivo se ubica en $200.'])('omits conflicting trade claim: %s', async insight => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 105', sentiment_score: 0,
			insights: [insight], current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: 'tradingview-mcp' });
		expect(message).not.toContain(insight);
	});

	it('does not round a positive reward to zero', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100, invalidation_level: 1, target_level: 100.1, levelsSource: 'tradingview-mcp' });
		expect(message).toContain('Risk/Reward: 0.00101');
	});

	it('omits provider claims with different structured trade levels', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			insights: ['The target is 200.', 'The target is at 200.', 'Stop loss is 90.', 'The Fed\'s inflation target is 2%.'],
			current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: 'tradingview-mcp' });
		expect(message).not.toContain('The target is 200.');
		expect(message).not.toContain('The target is at 200.');
		expect(message).not.toContain('Stop loss is 90.');
		expect(message).toContain('The Fed\'s inflation target is 2%.');
	});

	it('omits claims for rejected or conflicting trade levels', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			insights: ['Stop loss is 105.', 'The recommended stop loss is 90.', 'Target can be set at 120.', '$90 is the recommended stop loss.', '$120 is the target.'],
			current_price: 100, invalidation_level: 105, target_level: 110, levelsSource: 'tradingview-mcp' });
		expect(message).not.toContain('Stop loss is 105.');
		expect(message).not.toContain('recommended stop loss is 90.');
		expect(message).not.toContain('Target can be set at 120.');
		expect(message).not.toContain('$90 is the recommended stop loss.');
		expect(message).not.toContain('$120 is the target.');
		expect(message).toContain('Plan: unavailable or unverified');
	});

	it('does not imply volume corroborates a percentage-based plan', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: 'fallback-trade-plan',
			insights: ['Volume confirms: YES (1.3x avg)'] });
		expect(message).not.toContain('Volume confirms:');
		expect(message).toContain('Volume ratio: 1.3x avg');
	});

	it('does not assert Gemini levels are technically derived without evidence', async () => {
		const message = await render({ original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: 'gemini-grounding' });
		expect(message).toContain('unverified');
		expect(message).not.toContain('technical levels');
		expect(message).toContain('Plan source: gemini-grounding');
	});

	it('preserves macro prepositional Spanish targets, word boundaries, and missing-field unavailability', async () => {
		const message = await render({
			original_text: 'BINANCE:BTCUSDT (1h) BUY', sentiment_score: 0,
			current_price: 100,
			insights: [
				'El objetivo es 2% de inflación.',
				'El objetivo es 4% de desempleo.',
				'Liquidity backstop cannot be determined.',
				'Price and target are unavailable.',
			],
		});
		expect(message).toContain('El objetivo es 2% de inflación.');
		expect(message).toContain('El objetivo es 4% de desempleo.');
		expect(message).toContain('Liquidity backstop cannot be determined.');
		expect(message).toContain('Price and target are unavailable.');
	});

	it('strips conflicting risk/reward prose when ratio is null and catches multi-target/adjective phrasings', async () => {
		const message = await render({
			original_text: 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 115', sentiment_score: 0,
			current_price: 100, invalidation_level: 95, target_level: 110, levelsSource: 'tradingview-mcp',
			insights: [
				'Risk/reward is 2:1.',
				'$120 is the recommended target.',
				'200 is the target.',
				'Target level is 200.',
				'Beyond the inflation target, BTC target is 200.',
				'Trade can reach 200 as its target.',
				'Momentum remains steady.',
			],
		});
		expect(message).toContain('Plan: unavailable or unverified');
		expect(message).not.toContain('Risk/reward is 2:1.');
		expect(message).not.toContain('$120 is the recommended target.');
		expect(message).not.toContain('200 is the target.');
		expect(message).not.toContain('Target level is 200.');
		expect(message).not.toContain('BTC target is 200.');
		expect(message).not.toContain('Trade can reach 200 as its target.');
		expect(message).toContain('Momentum remains steady.');
	});

});

describe('Telegram raw MarkdownV2 escaping and null-safe presentation', () => {
	it('produces valid MarkdownV2 output for new trade-plan fields', () => {
		const raw = new Telegram().formatWebhookAlert({
			original_text: 'BINANCE:BTCUSDT (1h) BUY\nEntry trigger: 101.5',
			sentiment: 'BULLISH',
			sentiment_score: 0.8,
			current_price: 100.25,
			priceSource: 'tradingview-mcp',
			price_data: { current_price: 100.25, timestamp: '2026-11-30T12:00:00Z' },
			invalidation_level: 95.5,
			target_level: 110.5,
			levelsSource: 'derived-quote',
		});
		expect(Telegram.findPotentialInvalidLines(raw.slice(raw.indexOf('*Risk Parameters*')))).toEqual([]);
	});

	it('handles null/undefined enriched payload safely without throwing', () => {
		const { tradePlanPresentation } = require('../../src/services/notification/formatters/tradePlanPresentation');
		expect(tradePlanPresentation(null)).toEqual({ fields: [['Plan', 'unavailable or unverified']], insights: [] });
		expect(tradePlanPresentation(undefined)).toEqual({ fields: [['Plan', 'unavailable or unverified']], insights: [] });
	});
});
