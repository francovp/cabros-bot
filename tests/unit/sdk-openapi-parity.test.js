'use strict';

const openapi = require('../../src/openapi/openapi.json');
const sdk = require('../../packages/cabros-bot-sdk/src');

describe('cabros-bot-sdk OpenAPI parity guard', () => {
	test('SDK_OPERATION_MAP matches OpenAPI paths, methods, and operationIds', () => {
		const entries = Object.entries(sdk.SDK_OPERATION_MAP);
		expect(entries.length).toBeGreaterThanOrEqual(8);

		for (const [sdkMethod, target] of entries) {
			expect(typeof sdk.CabrosBotClient.prototype[sdkMethod]).toBe('function');
			const pathItem = openapi.paths[target.path];
			expect(pathItem).toBeDefined();
			const op = pathItem[target.method.toLowerCase()];
			expect(op).toBeDefined();
			expect(op.operationId).toBe(target.operationId);
		}
	});

	test('SDK enums match OpenAPI schema/parameter enums without drift', () => {
		expect(sdk.CHANNELS).toEqual(openapi.components.parameters.PreferenceChannel.schema.enum);
		expect(sdk.SIGNAL_CLASSES).toEqual(openapi.components.parameters.WebhookSignalClass.schema.enum);
		expect(sdk.JOB_TYPES).toEqual(openapi.components.parameters.JobTypeFilter.schema.enum);
		expect(sdk.JOB_STATUSES).toEqual(openapi.components.parameters.JobStatusFilter.schema.enum);
		expect(sdk.SUMMARY_INTERVALS).toEqual(openapi.components.parameters.SummaryInterval.schema.enum);
		expect(sdk.DRY_RUN_MODES).toEqual(openapi.components.parameters.DryRun.schema.enum);
	});
});
