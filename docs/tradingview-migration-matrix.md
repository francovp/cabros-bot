# TradingView & TradingView MCP Migration Matrix (#1590)

This document maps every TradingView signal source and TradingView MCP tool used in Cabros Bot to its native replacement, supported markets, known gaps, rate limits, operational cost, and cutover/rollback procedure.

## Provider Selection & Rollback

| Variable | Values | Default | Remote Config | Purpose |
|---|---|---|---|---|
| `MARKET_ANALYSIS_PROVIDER` | `auto`, `native`, `mcp` | `auto` | Yes | `native` forces zero outbound TradingView MCP calls and disables MCP warmup/probes; `auto` uses native when MCP is disabled or circuit-breaker open; `mcp` forces legacy MCP. |

**Rollback:** Set `MARKET_ANALYSIS_PROVIDER=auto` (or `mcp`) and `ENABLE_TRADINGVIEW_MCP_ENRICHMENT=true` via environment variables or Firebase Remote Config.

## Signal Sources

| Signal Source | Status | Provider | Supported Scope | Auto-Trade Eligible | Notes |
|---|---|---|---|---|---|
| Inbound TradingView Webhook (`/api/webhook/alert`, `/api/webhook/expanded-analysis-alert`) | Compatible (retained) | External webhook | Any | Yes (existing safety gates) | Preserves `sourceProvenance` and idempotency. |
| Native UT Bot Alerts (`UtBotAlertService`) | Active (shadow by default) | Binance Spot | `BINANCE` / `4h` | No (informational only) | Never routed to live orders unless explicitly authorized. |

## MCP Tools -> Native Replacements

| MCP Tool | Callers | Native Replacement | Data Sources | Supported Exchanges | Supported Timeframes | Known Gaps | Rate Limits & Cost | Cutover Required |
|---|---|---|---|---|---|---|---|---|
| `coin_analysis` | `expandedAnalysisAlert`, `symbolAnalysis`, `JobService`, `PremarketBriefService`, `SignalOutcomeService`, `alert/grounding` | `NativeMarketAnalysisService.analyzeSymbol` | Binance Spot (`/api/v3/klines`), Twelve Data | `BINANCE`, `BATS`, `NASDAQ`, `NYSE`, `AMEX`, `NYSE ARCA`, `FX_IDC`, `SPCFD` | `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `1D`, `1W`, `1M` | Unsupported exchanges return explicit `status: 'unsupported'` with no fabricated prices. | Binance 1200 weight/min ($0); Twelve Data 8 RPM ($0 free tier) | Yes |
| `multi_timeframe_analysis` | `expandedAnalysisAlert`, `symbolAnalysis`, `JobService`, `PremarketBriefService`, `volumeConfirmation`, `marketScannerConfluence`, `alert/grounding` | `NativeMarketAnalysisService.analyzeMultiTimeframe` | Binance Spot, Twelve Data | Same as `coin_analysis` | `15m`, `1h`, `4h`, `1D` (default) | Unsupported exchanges return explicit `status: 'unsupported'`. | Shares per-timeframe OHLCV budget ($0) | Yes |
| `volume_confirmation_analysis` | `volumeConfirmation`, `alert/grounding` | `NativeMarketAnalysisService.analyzeVolumeConfirmation` | Binance Spot, Twelve Data | Same as `coin_analysis` | `1m`–`1M` | Requires volume-bearing candles. | 1 OHLCV call per request ($0) | Yes |
| `combined_analysis` | `TradingViewMcpService.enrichFromSignal` | `NativeMarketAnalysisService.analyzeCombined` | Binance Spot, Twelve Data | Same as `coin_analysis` | `1m`–`1M` | Same venue scope as `coin_analysis`. | Combines `analyzeSymbol` + optional MTF ($0) | Yes |
| `top_gainers`, `top_losers`, `volume_breakout_scanner`, `smart_volume_scanner`, `bollinger_scan` | `marketScanner`, `JobService`, `scannerPresets` | `NativeMarketAnalysisService.runScanner` | Binance Spot (`/api/v3/ticker/24hr` + bounded klines) | `BINANCE` | `15m`, `1h`, `4h`, `1D` | Non-Binance equity scanners return explicit `status: 'unsupported'`. | 1 ticker call (40 weight) + <=15 kline calls ($0) | Yes (`BINANCE`) |
| `backtest_strategy`, `compare_strategies`, `walk_forward_backtest_strategy` | `strategyResearch` | `NativeMarketAnalysisService.runStrategyResearch` | Binance Spot, Twelve Data | Same as `coin_analysis` | `1m`–`1M` | Supports `ut_bot`, `ema_cross`, `rsi_reversion`, `bollinger_breakout`; arbitrary Pine scripts return `status: 'unsupported'`. | 1 historical OHLCV fetch ($0) | No |
| `multi_agent_analysis` | `symbolAnalysis` | None | N/A | None | N/A | Returns explicit `status: 'unsupported'` when MCP is disabled or `MARKET_ANALYSIS_PROVIDER=native`. | N/A | No |

Strategy research results use a process-local cache with a maximum of 256 entries. Writes remove expired entries and evict the oldest inserted live entry when full. `metrics()` returns aggregate retained, expired and evicted counts without keys or payloads; counters reset on process restart. The entry limit does not bound the size of an individual result.
