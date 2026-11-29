'use strict';

const {
	handleSubscribeCommand,
	handleListSubscriptionsCommand,
	handleUnsubscribeCommand,
} = require('../../src/controllers/commands/handlers/core/chatSubscriptionCommands');
const {
	chatSubscriptionService,
} = require('../../src/services/chatSubscriptions/ChatSubscriptionService');

function makeCtx(text, chatId = 123456789) {
	return {
		chat: { id: chatId },
		message: { text },
		reply: jest.fn(async () => ({})),
	};
}

describe('chatSubscriptionCommands (Telegram MarkdownV2)', () => {
	let savedEnv;

	beforeEach(() => {
		savedEnv = { ...process.env };
		process.env.CHAT_SUBSCRIPTION_MIN_INTERVAL_MS = '3600000';
		chatSubscriptionService.resetForTests();
	});

	afterEach(() => {
		process.env = savedEnv;
		chatSubscriptionService.resetForTests();
	});

	it('creates, lists, and unsubscribes by short prefix with MarkdownV2', async () => {
		const subCtx = makeCtx('/subscribe scanner scans=top_gainers exchange=BINANCE timeframe=4h interval=4h');
		await handleSubscribeCommand(subCtx);
		expect(subCtx.reply).toHaveBeenCalledTimes(1);
		expect(subCtx.reply.mock.calls[0][1]).toEqual({ parse_mode: 'MarkdownV2' });
		expect(subCtx.reply.mock.calls[0][0]).toContain('Suscripción creada');

		const listCtx = makeCtx('/subscriptions');
		await handleListSubscriptionsCommand(listCtx);
		expect(listCtx.reply).toHaveBeenCalledTimes(1);
		expect(listCtx.reply.mock.calls[0][1]).toEqual({ parse_mode: 'MarkdownV2' });
		expect(listCtx.reply.mock.calls[0][0]).toContain('Tienes 1 suscripción');
		expect(listCtx.reply.mock.calls[0][0]).toContain('top\\_gainers');
		expect(listCtx.reply.mock.calls[0][0]).toContain('#');

		const subs = await chatSubscriptionService.listSubscriptions({ chatId: '123456789' });
		const shortId = subs[0].subscriptionId.split('-')[0];

		const emptyUnsub = makeCtx('/unsubscribe');
		await handleUnsubscribeCommand(emptyUnsub);
		expect(emptyUnsub.reply.mock.calls[0][0]).toContain('Uso:');
		expect(await chatSubscriptionService.listSubscriptions({ chatId: '123456789' })).toHaveLength(1);

		const unsubCtx = makeCtx(`/unsubscribe ${shortId}`);
		await handleUnsubscribeCommand(unsubCtx);
		expect(unsubCtx.reply.mock.calls[0][1]).toEqual({ parse_mode: 'MarkdownV2' });
		expect(unsubCtx.reply.mock.calls[0][0]).toContain('Canceladas 1');
		expect(await chatSubscriptionService.listSubscriptions({ chatId: '123456789' })).toHaveLength(0);
	});

	it('strips @botusername from addressed /subscribe@Bot and /unsubscribe@Bot commands', async () => {
		const subCtx = makeCtx('/subscribe@CabrosBot scanner scans=top_gainers exchange=BINANCE timeframe=4h interval=4h');
		await handleSubscribeCommand(subCtx);
		expect(subCtx.reply.mock.calls[0][0]).toContain('Suscripción creada');

		const subs = await chatSubscriptionService.listSubscriptions({ chatId: '123456789' });
		expect(subs).toHaveLength(1);
		const shortId = subs[0].subscriptionId.split('-')[0];

		const unsubCtx = makeCtx(`/unsubscribe@CabrosBot ${shortId}`);
		await handleUnsubscribeCommand(unsubCtx);
		expect(unsubCtx.reply.mock.calls[0][0]).toContain('Canceladas 1');
		expect(await chatSubscriptionService.listSubscriptions({ chatId: '123456789' })).toHaveLength(0);
	});

	it('splits long /subscriptions listings into bounded MarkdownV2 Telegram chunks <= 4096 chars', async () => {
		const manySymbols = Array.from({ length: 50 }, (_, idx) => `BINANCE:SYMBOL${idx}USDT`);
		for (let i = 0; i < 10; i += 1) {
			await chatSubscriptionService.createSubscription({
				chatId: '987654321',
				type: 'analysis',
				params: { symbols: manySymbols },
				intervalMs: `${i + 1}h`,
			});
		}

		const ctx = makeCtx('/subscriptions', '987654321');
		await handleListSubscriptionsCommand(ctx);

		expect(ctx.reply.mock.calls.length).toBeGreaterThan(1);
		for (const [text, options] of ctx.reply.mock.calls) {
			expect(options).toEqual({ parse_mode: 'MarkdownV2' });
			expect(text.length).toBeLessThanOrEqual(4096);
		}
	});
});
