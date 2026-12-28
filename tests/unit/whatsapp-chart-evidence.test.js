jest.mock('../../src/services/notification/charts/chartAttachment', () => ({
	renderAlertChart: jest.fn().mockResolvedValue({ buffer: Buffer.from('chart') }),
}));

const WhatsAppService = require('../../src/services/notification/WhatsAppService');
const NotificationManager = require('../../src/services/notification/NotificationManager');
const { globalAlertBudget } = require('../../src/services/notifications/globalAlertBudget');
const { renderAlertChart } = require('../../src/services/notification/charts/chartAttachment');

describe('WhatsApp chart overflow delivery', () => {
	it('retains the chart evidence when overflow is rejected', async () => {
		const service = new WhatsAppService();
		jest.spyOn(service, '_formatAlert').mockResolvedValue('x'.repeat(1500));
		jest.spyOn(service, '_sendChartFile').mockResolvedValue({ success: true, channel: 'whatsapp', messageId: 'chart-id' });
		jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: false, error: 'rejected', category: 'CLIENT_ERROR', statusCode: 400 });

		const result = await service.send({});
		expect(result).toMatchObject({ success: false, redriveEligible: false, messageIds: ['chart-id'], messageCount: 1, category: 'CLIENT_ERROR', statusCode: 400 });
	});

	it('keeps the budget exhausted after partial delivery', async () => {
		const previous = process.env.GLOBAL_ALERT_BUDGET_PER_24H;
		process.env.GLOBAL_ALERT_BUDGET_PER_24H = '1';
		globalAlertBudget.resetForTesting();
		try {
			const service = new WhatsAppService();
			jest.spyOn(service, '_formatAlert').mockResolvedValue('x'.repeat(1500));
			jest.spyOn(service, '_sendChartFile').mockResolvedValue({ success: true, messageId: 'chart-id' });
			jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: false, category: 'CLIENT_ERROR', statusCode: 400 });
			const manager = new NotificationManager(null, service);
			await manager._dispatchToChannels({}, [service], { bypassPreferences: true });
			expect(globalAlertBudget.reserve().allowed).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.GLOBAL_ALERT_BUDGET_PER_24H;
			else process.env.GLOBAL_ALERT_BUDGET_PER_24H = previous;
			globalAlertBudget.resetForTesting();
		}
	});

	it('combines chart and successful overflow evidence', async () => {
		const service = new WhatsAppService();
		jest.spyOn(service, '_formatAlert').mockResolvedValue('x'.repeat(1500));
		jest.spyOn(service, '_sendChartFile').mockResolvedValue({ success: true, messageId: 'chart-id' });
		jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: true, messageId: 'text-id' });
		expect(await service.send({})).toMatchObject({ success: true, messageIds: ['chart-id', 'text-id'], messageCount: 2 });
	});

	it('does not upload a chart during redrive', async () => {
		const service = new WhatsAppService();
		jest.spyOn(service, '_formatAlert').mockResolvedValue('text');
		const upload = jest.spyOn(service, '_sendChartFile').mockResolvedValue({ success: true, messageId: 'chart-id' });
		jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: true, messageId: 'text-id' });
		expect(await service.send({}, { isRedrive: true })).toMatchObject({ success: true, messageId: 'text-id' });
		expect(upload).not.toHaveBeenCalled();
	});

	it('replays text from the start when a legacy redrive cursor has unknown chart provenance', async () => {
		const service = new WhatsAppService();
		jest.spyOn(service, '_formatAlert').mockResolvedValue('begin '.repeat(5000));
		const sendChunk = jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: true, messageId: 'text-id' });
		await service.send({}, { isRedrive: true, startChunk: 1 });
		expect(sendChunk.mock.calls[0][0]).toMatch(/^begin /);
		expect(sendChunk).toHaveBeenCalledTimes(2);
	});

	it('resumes a verified text-only cursor without resending earlier chunks', async () => {
		const service = new WhatsAppService();
		const text = 'begin '.repeat(5000);
		jest.spyOn(service, '_formatAlert').mockResolvedValue(text);
		const sendChunk = jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: true, messageId: 'text-id' });
		const chunkTextHash = require('crypto').createHash('sha256').update(text).digest('hex');
		await service.send({}, { isRedrive: true, startChunk: 1, chunkProvenance: 'text-only-v1', chunkTextHash });
		expect(sendChunk).toHaveBeenCalledTimes(1);
	});

	it('restarts when formatted text differs from the cursor', async () => {
		const service = new WhatsAppService();
		jest.spyOn(service, '_formatAlert').mockResolvedValue('changed '.repeat(5000));
		const sendChunk = jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: true, messageId: 'text-id' });
		await service.send({}, { isRedrive: true, startChunk: 1, chunkProvenance: 'text-only-v1', chunkTextHash: '0'.repeat(64) });
		expect(sendChunk).toHaveBeenCalledTimes(2);
	});

	it('preserves an abort after the chart was sent', async () => {
		const service = new WhatsAppService();
		jest.spyOn(service, '_formatAlert').mockResolvedValue('x'.repeat(1500));
		jest.spyOn(service, '_sendChartFile').mockResolvedValue({ success: true, messageId: 'chart-id' });
		jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: false, aborted: true, error: 'aborted', category: 'TIMEOUT' });
		expect(await service.send({})).toMatchObject({ success: false, aborted: true, ambiguous: true, messageIds: ['chart-id'], messageCount: 1 });
	});

	it('releases the budget for a definitive text-only rejection', async () => {
		const previous = process.env.GLOBAL_ALERT_BUDGET_PER_24H;
		process.env.GLOBAL_ALERT_BUDGET_PER_24H = '1';
		globalAlertBudget.resetForTesting();
		renderAlertChart.mockResolvedValueOnce(null);
		try {
			const service = new WhatsAppService();
			jest.spyOn(service, '_formatAlert').mockResolvedValue('text');
			jest.spyOn(service, '_sendChunkWithRetry').mockResolvedValue({ success: false, category: 'CLIENT_ERROR', statusCode: 400 });
			const manager = new NotificationManager(null, service);
			await manager._dispatchToChannels({}, [service], { bypassPreferences: true });
			expect(globalAlertBudget.reserve().allowed).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.GLOBAL_ALERT_BUDGET_PER_24H;
			else process.env.GLOBAL_ALERT_BUDGET_PER_24H = previous;
			globalAlertBudget.resetForTesting();
		}
	});
});
