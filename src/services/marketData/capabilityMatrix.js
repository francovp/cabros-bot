'use strict';

/**
 * Capability & Migration Matrix for removing TradingView / TradingView MCP
 * runtime dependencies (issue #1590).
 *
 * Maps every current signal source and MCP tool to its native replacement,
 * supported exchanges, timeframes, data sources, rate limits, known gaps, and
 * cutover readiness.
 */

const VALID_PROVIDER_MODES = Object.freeze(['auto', 'native', 'mcp']);

const SUPPORTED_CRYPTO_EXCHANGES = Object.freeze(['BINANCE']);
const SUPPORTED_EQUITY_EXCHANGES = Object.freeze([
	'BATS',
	'NASDAQ',
	'NYSE',
	'AMEX',
	'NYSE ARCA',
	'FX_IDC',
	'SPCFD',
]);
const SUPPORTED_TIMEFRAMES = Object.freeze(['1m', '5m', '15m', '30m', '1h', '4h', '1D', '1W', '1M']);
const SUPPORTED_NATIVE_STRATEGIES = Object.freeze([
	'ut_bot',
	'ema_cross',
	'rsi_reversion',
	'bollinger_breakout',
]);

const CAPABILITY_MATRIX = Object.freeze({
	version: '1.0.0',
	signalSources: Object.freeze([
		Object.freeze({
			id: 'tradingview-webhook',
			label: 'Inbound TradingView Webhook',
			status: 'compatible_retained',
			provider: 'external-webhook',
			autoTradeEligible: true,
			notes: 'Existing inbound webhook contracts remain supported with sourceProvenance.',
		}),
		Object.freeze({
			id: 'native-ut-bot',
			label: 'Native UT Bot Alerts',
			status: 'native_active',
			provider: 'binance-spot',
			supportedExchanges: SUPPORTED_CRYPTO_EXCHANGES,
			supportedTimeframes: Object.freeze(['4h']),
			autoTradeEligible: false,
			notes: 'Shadow by default; informational labels only unless explicitly authorized.',
		}),
	]),
	capabilities: Object.freeze([
		Object.freeze({
			mcpTool: 'coin_analysis',
			callers: Object.freeze([
				'expandedAnalysisAlert',
				'symbolAnalysis',
				'JobService',
				'PremarketBriefService',
				'SignalOutcomeService',
				'alert/grounding',
			]),
			nativeReplacement: 'NativeMarketAnalysisService.analyzeSymbol',
			dataSources: Object.freeze(['binance-spot', 'twelve-data']),
			supportedExchanges: Object.freeze([...SUPPORTED_CRYPTO_EXCHANGES, ...SUPPORTED_EQUITY_EXCHANGES]),
			supportedTimeframes: SUPPORTED_TIMEFRAMES,
			rateLimits: 'Binance Spot 1200 weight/min (free); Twelve Data 8 RPM free tier (configurable)',
			operationalCost: '$0 (public Binance Spot + configured Twelve Data tier)',
			knownGaps: 'Exchanges outside BINANCE and Twelve Data allowlist return explicit unsupported status.',
			requiredForCutover: true,
			cutoverStatus: 'ready',
		}),
		Object.freeze({
			mcpTool: 'multi_timeframe_analysis',
			callers: Object.freeze([
				'expandedAnalysisAlert',
				'symbolAnalysis',
				'JobService',
				'PremarketBriefService',
				'volumeConfirmation',
				'marketScannerConfluence',
				'alert/grounding',
			]),
			nativeReplacement: 'NativeMarketAnalysisService.analyzeMultiTimeframe',
			dataSources: Object.freeze(['binance-spot', 'twelve-data']),
			supportedExchanges: Object.freeze([...SUPPORTED_CRYPTO_EXCHANGES, ...SUPPORTED_EQUITY_EXCHANGES]),
			supportedTimeframes: SUPPORTED_TIMEFRAMES,
			rateLimits: 'Shares per-timeframe OHLCV budget (default 15m/1h/4h/1D)',
			operationalCost: '$0 (public Binance Spot + configured Twelve Data tier)',
			knownGaps: 'Unsupported exchanges return explicit unsupported status.',
			requiredForCutover: true,
			cutoverStatus: 'ready',
		}),
		Object.freeze({
			mcpTool: 'volume_confirmation_analysis',
			callers: Object.freeze(['volumeConfirmation', 'alert/grounding']),
			nativeReplacement: 'NativeMarketAnalysisService.analyzeVolumeConfirmation',
			dataSources: Object.freeze(['binance-spot', 'twelve-data']),
			supportedExchanges: Object.freeze([...SUPPORTED_CRYPTO_EXCHANGES, ...SUPPORTED_EQUITY_EXCHANGES]),
			supportedTimeframes: SUPPORTED_TIMEFRAMES,
			rateLimits: '1 OHLCV request per symbol/timeframe',
			operationalCost: '$0 (public Binance Spot + configured Twelve Data tier)',
			knownGaps: 'Requires volume-bearing candles; returns unavailable if volume is absent.',
			requiredForCutover: true,
			cutoverStatus: 'ready',
		}),
		Object.freeze({
			mcpTool: 'combined_analysis',
			callers: Object.freeze(['TradingViewMcpService.enrichFromSignal']),
			nativeReplacement: 'NativeMarketAnalysisService.analyzeCombined',
			dataSources: Object.freeze(['binance-spot', 'twelve-data']),
			supportedExchanges: Object.freeze([...SUPPORTED_CRYPTO_EXCHANGES, ...SUPPORTED_EQUITY_EXCHANGES]),
			supportedTimeframes: SUPPORTED_TIMEFRAMES,
			rateLimits: 'Combines coin_analysis + volume_confirmation + optional MTF',
			operationalCost: '$0 (public Binance Spot + configured Twelve Data tier)',
			knownGaps: 'Same venue scope as coin_analysis.',
			requiredForCutover: true,
			cutoverStatus: 'ready',
		}),
		Object.freeze({
			mcpTool: 'top_gainers / top_losers / volume_breakout_scanner / smart_volume_scanner / bollinger_scan',
			callers: Object.freeze(['marketScanner', 'JobService', 'scannerPresets']),
			nativeReplacement: 'NativeMarketAnalysisService.runScanner',
			dataSources: Object.freeze(['binance-spot']),
			supportedExchanges: SUPPORTED_CRYPTO_EXCHANGES,
			supportedTimeframes: Object.freeze(['15m', '1h', '4h', '1D']),
			rateLimits: '1 Binance 24h ticker call (40 weight) + bounded kline fetches for technical scans',
			operationalCost: '$0 (public Binance Spot)',
			knownGaps: 'Non-Binance equity scanners (NASDAQ/NYSE full-market screener) are unsupported natively.',
			requiredForCutover: true,
			cutoverStatus: 'ready_for_binance_spot',
		}),
		Object.freeze({
			mcpTool: 'backtest_strategy / compare_strategies / walk_forward_backtest_strategy',
			callers: Object.freeze(['strategyResearch']),
			nativeReplacement: 'NativeMarketAnalysisService.runStrategyResearch',
			dataSources: Object.freeze(['binance-spot', 'twelve-data']),
			supportedExchanges: Object.freeze([...SUPPORTED_CRYPTO_EXCHANGES, ...SUPPORTED_EQUITY_EXCHANGES]),
			supportedTimeframes: SUPPORTED_TIMEFRAMES,
			supportedStrategies: SUPPORTED_NATIVE_STRATEGIES,
			rateLimits: '1 historical OHLCV fetch (up to 500 bars)',
			operationalCost: '$0',
			knownGaps: 'Only deterministic native strategies (ut_bot, ema_cross, rsi_reversion, bollinger_breakout) are supported; arbitrary Pine scripts return explicit unsupported status.',
			requiredForCutover: false,
			cutoverStatus: 'partial_native_supported',
		}),
		Object.freeze({
			mcpTool: 'multi_agent_analysis',
			callers: Object.freeze(['symbolAnalysis']),
			nativeReplacement: null,
			dataSources: Object.freeze([]),
			supportedExchanges: Object.freeze([]),
			supportedTimeframes: Object.freeze([]),
			rateLimits: 'N/A',
			operationalCost: 'N/A',
			knownGaps: 'No native multi-agent persona equivalent; returns explicit unsupported status when MCP is disabled/blocked.',
			requiredForCutover: false,
			cutoverStatus: 'explicit_unsupported',
		}),
	]),
});

function resolveProviderMode(overrideMode) {
	if (typeof overrideMode === 'string' && VALID_PROVIDER_MODES.includes(overrideMode.trim().toLowerCase())) {
		return overrideMode.trim().toLowerCase();
	}
	let configured = null;
	try {
		const { getRuntimeConfig } = require('../remoteConfig/RemoteConfigService');
		const cfg = getRuntimeConfig();
		if (cfg && typeof cfg.MARKET_ANALYSIS_PROVIDER === 'string') {
			configured = cfg.MARKET_ANALYSIS_PROVIDER;
		}
	} catch {
		// RemoteConfigService may not be initialized in unit tests
	}
	if (!configured && typeof process.env.MARKET_ANALYSIS_PROVIDER === 'string') {
		configured = process.env.MARKET_ANALYSIS_PROVIDER;
	}
	const normalized = typeof configured === 'string' ? configured.trim().toLowerCase() : 'auto';
	return VALID_PROVIDER_MODES.includes(normalized) ? normalized : 'auto';
}

function getCapabilityMatrix() {
	return CAPABILITY_MATRIX;
}

module.exports = {
	VALID_PROVIDER_MODES,
	SUPPORTED_CRYPTO_EXCHANGES,
	SUPPORTED_EQUITY_EXCHANGES,
	SUPPORTED_TIMEFRAMES,
	SUPPORTED_NATIVE_STRATEGIES,
	CAPABILITY_MATRIX,
	resolveProviderMode,
	getCapabilityMatrix,
};
