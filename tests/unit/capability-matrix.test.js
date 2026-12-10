'use strict';

const { getCapabilityMatrix, resolveProviderMode } = require('../../src/services/marketData/capabilityMatrix');
const { compareAnalysisProviders } = require('../../src/services/marketData/shadowComparison');

describe('capabilityMatrix & shadowComparison', () => {
	const originalEnv = process.env.MARKET_ANALYSIS_PROVIDER;

	afterEach(() => {
		if (originalEnv === undefined) delete process.env.MARKET_ANALYSIS_PROVIDER;
		else process.env.MARKET_ANALYSIS_PROVIDER = originalEnv;
	});

	test('getCapabilityMatrix maps signal sources and MCP tools to native replacements', () => {
		const matrix = getCapabilityMatrix();
		expect(matrix.signalSources.length).toBeGreaterThanOrEqual(2);
		const toolNames = matrix.capabilities.map((c) => c.mcpTool);
		expect(toolNames).toContain('coin_analysis');
		expect(toolNames).toContain('multi_timeframe_analysis');
		expect(toolNames).toContain('volume_confirmation_analysis');
		expect(toolNames).toContain('multi_agent_analysis');
	});

	test('resolveProviderMode respects explicit override and env fallback', () => {
		expect(resolveProviderMode('native')).toBe('native');
		expect(resolveProviderMode('invalid-mode')).toBe('auto');
		process.env.MARKET_ANALYSIS_PROVIDER = 'native';
		expect(resolveProviderMode()).toBe('native');
	});

	test('compareAnalysisProviders reports price delta and recommendation differences', () => {
		const cmp = compareAnalysisProviders(
			{ price_data: { current_price: 100 }, recommendation: 'BUY' },
			{ price_data: { current_price: 102 }, recommendation: 'SELL' },
		);
		expect(cmp.priceDeltaPct).toBe(2);
		expect(cmp.recommendationMatch).toBe(false);
		expect(cmp.differences).toEqual(['price_delta_pct:2', 'recommendation:BUY->SELL']);
	});
});
