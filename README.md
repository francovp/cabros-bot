# Cabros Bot

[![Node.js CI](https://github.com/francovp/cabros-bot/actions/workflows/node.js.yml/badge.svg)](https://github.com/francovp/cabros-bot/actions/workflows/node.js.yml)
[![Coverage](https://img.shields.io/badge/coverage-100%25-brightgreen.svg)](https://github.com/francovp/cabros-bot)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](https://opensource.org/licenses/ISC)
[![Node Version](https://img.shields.io/badge/node-%3E%3D24.18.0%20%3C27-brightgreen.svg)](https://nodejs.org/)

A high-performance crypto, equity, and market intelligence bot service built with Node.js and Express. It connects incoming TradingView alerts and scheduled event monitors with Gemini Grounding, TradingView MCP analysis, and Binance Spot execution, dispatching formatted alerts concurrently across Telegram, WhatsApp, and Discord.

> **New here?** Start with [`docs/PRODUCT.md`](docs/PRODUCT.md) for a human-readable capability map, status legend, and the first-24-hours operator journey. This README is the detailed operator reference.

---

## Core Capabilities

- **Multi-Channel Alert Dispatch**: Broadcast alerts concurrently across Telegram, WhatsApp (GreenAPI), and Discord Webhooks with channel-specific Markdown escaping, URL shortening, independent retries, and dead-letter queue redrive. Operator admin pages fail over to the other configured channels — preferring whichever is actually healthy — when the primary Telegram admin destination cannot be delivered, and `GET /api/status` reports `adminPaging` health so a silent operator path is never mistaken for a working one.
- **TradingView MCP Integration**: Connects to the remote TradingView MCP Streamable HTTP service to fetch multi-timeframe oscillators, moving averages, pivot points, and technical summaries (`coin_analysis`), with optional process-local TTL caching for successful identical tool calls.
- **AI Grounding & Prompt Management**: Enriches raw signals with Google Gemini Grounding (sentiment, key insights, technical levels, news sources) backed by Langfuse prompt management and token cost budgets.
- **News Monitoring & Event Detection**: Scans crypto and equity symbols on a schedule, scores news confidence, applies persistent deduplication, and falls back to Binance/Twelve Data real-time prices.
- **Binance Spot Trading**: Validates, tests, and places spot orders with strict exchange filters, balance verification, and idempotent client order tracking.
- **Signal Outcomes & Excursion Tracking**: Persists trading signals to Firestore, automatically tracking multi-window price excursion metrics (1h, 4h, 1D, 1W), MFE/MAE, win rates, and calibration.
- **Asynchronous Jobs & Background Workers**: Offloads heavy multi-symbol analyses and market scanner sweeps to Redis/BullMQ background workers with live status polling.
- **Operator Console & Admin API**: Web-based operator UI (served via Firebase Hosting) and REST API secured with Firebase Admin ID tokens and API keys.

---

## Documentation Index

Comprehensive guides and technical documentation are maintained inside the [`docs/`](docs/) directory:

| Guide | Description |
| :--- | :--- |
| **[Environment Configuration](docs/environment-configuration.md)** | Complete dictionary of required and optional environment variables, Remote Config parity, and recipe configurations. |
| **[API Reference](docs/api-reference.md)** | Core system endpoints (`/healthcheck`, `/ready`, `/api/status`, `/api/public/status`), browser admin auth, and Firebase Hosting. |
| **[Webhook Alerts API](docs/webhooks.md)** | TradingView webhook endpoints (`/api/webhook/alert`, `/expanded-analysis-alert`, `/volume-confirmation`, `/symbol-analysis`, `/market-scanner-alert`). |
| **[Asynchronous Jobs API](docs/jobs.md)** | Background TradingView analysis jobs (`/api/jobs/tradingview-analysis`, retry, status polling, BullMQ worker). |
| **[Stored Alerts API](docs/alerts.md)** | Stored alert query, cursor pagination, JSON/CSV export, analytics summary, sentiment score calibration, user feedback, and safe replay mechanics. |
| **[Signal Outcomes Tracking](docs/signal-outcomes.md)** | Signal outcome lifecycle (CB-199), evaluation windows (1h, 4h, 1D, 1W), MFE/MAE excursions, and calibration API. |
| **[TradingView MCP Integration](docs/tradingview-mcp.md)** | Streamable HTTP endpoint setup, symbol resolution, timeframe mapping, and multi-timeframe technical confluence. |
| **[AI Grounding & Prompts](docs/ai-grounding.md)** | Gemini Grounding (001), enrichment flow, reference-calibrated sentiment anchors, the zero-source score cap, token spend tracking, and Langfuse prompt management. |
| **[Multi-Channel Alerts](docs/notifications.md)** | Multi-channel delivery rules (Telegram, WhatsApp, Discord), MarkdownV2 escaping, URL shortening, and dead-letter redrive. |
| **[Telegram Commands](docs/commands.md)** | Interactive bot commands (`/help`, `/precio`, `/cryptobot`, `/analisis`, `/scanner`, `/jobs`, `/noticias`), throttling, and forum topic routing. |
| **[News Monitoring](docs/news-monitor.md)** | Event detection engine, confidence scoring, persistent deduplication, secondary LLM refinement, and volume throttling. |
| **[Observability & Monitoring](docs/monitoring.md)** | Sentry runtime error monitoring (005), health probes, external uptime monitoring, production smoke probes, structured JSON logging, structured per-request HTTP access logs, and Firestore write/read metrics. |
| **[Operator Runbook](RUNBOOK.md)** | Incident checklists and mitigation runbooks for 12 paging surfaces (Gemini 429 burst, Telegram/Discord/WhatsApp exhaustion, TradingView MCP black-hole, Binance order rejection, Firestore credential rotation, dead background workers, and rate-limit storms). |
| **[Deployment & Operations](docs/deployment.md)** | Render.com web services and BullMQ workers, preview PR environments, ngrok local tunneling, and Docker/Devcontainer. |
| **[Troubleshooting Guide](docs/troubleshooting.md)** | Diagnostic checklists and recovery runbooks for news monitoring, messaging channels, URL shortening, and retries. |
| **[Firestore Backup & Restore](docs/firestore-backup-and-restore.md)** | Procedures and scripts for backing up and restoring Firestore operational collections. |
| **[SDK Major Drift Audit](docs/runtime-sdk-major-drift-audit.md)** | Dependency audit and version compatibility policy across Node.js runtime and SDKs. |

- `WEBHOOK_API_KEY` - API key used to secure `/api/*` webhook endpoints. Required in production-like environments (`NODE_ENV=production`, Render, Vercel, Railway), where endpoints fail-closed with HTTP 503 if unset. When configured, clients must provide the key via the `x-api-key` header (or the `api-key` query parameter)
- `ENABLE_API_KEY_ROTATION` - Opt-in (`true` to enable, `false` by default) to accept `WEBHOOK_API_KEY_PREVIOUS` and `WEBHOOK_API_KEY_NEXT` alongside `WEBHOOK_API_KEY` during zero-downtime key rotation, tagging `req.apiKeySlot`, emitting `X-Cabros-Key-Slot`, and exposing slot status/metrics on `/api/status`. Environment-only (security credential control; excluded from Firebase Remote Config)
- `WEBHOOK_API_KEY_PREVIOUS` - Retiring webhook key accepted during the overlap window when `ENABLE_API_KEY_ROTATION=true` and `WEBHOOK_API_KEY` is configured. Environment-only (excluded from Firebase Remote Config)
- `WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT` - Optional ISO-8601 timestamp after which `WEBHOOK_API_KEY_PREVIOUS` is automatically revoked (malformed values warn once and fail open to keep `previous` active). Environment-only (excluded from Firebase Remote Config)
- `WEBHOOK_API_KEY_NEXT` - Optional pre-staged next webhook key accepted when `ENABLE_API_KEY_ROTATION=true` and `WEBHOOK_API_KEY` is configured. Environment-only (excluded from Firebase Remote Config)
- `WEBHOOK_SIGNING_SECRET` - Optional shared secret for HMAC-SHA256 verification on inbound `POST /api/webhook/alert` requests. Environment-only because it is a credential; it is excluded from Firebase Remote Config
- `WEBHOOK_SIGNING_TOLERANCE_MS` - Maximum request timestamp age in milliseconds for HMAC verification (default: `300000`). Environment-only because it controls authentication/replay protection; it is excluded from Firebase Remote Config
- When signing is enabled, send `x-webhook-timestamp` as Unix milliseconds and `x-webhook-signature: sha256=<hex digest>`. Sign the exact string `timestamp + "\\n" + method + "\\n" + path/query + "\\n" + raw request body`; missing headers return `401 WEBHOOK_SIGNATURE_MISSING`, and invalid/expired signatures return `403 WEBHOOK_SIGNATURE_INVALID`. API-key-only behavior is unchanged when `WEBHOOK_SIGNING_SECRET` is unset
- Signed requests must not use `Content-Encoding: gzip`/`deflate`: the signature covers the post-inflation body bytes captured by the server, so compressed bodies are explicitly rejected with `400 WEBHOOK_SIGNATURE_COMPRESSED_BODY`.
- Enabling `WEBHOOK_SIGNING_SECRET` breaks browser-console calls until console signing exists: the admin console does not sign requests, so console webhook calls will fail with `401 WEBHOOK_SIGNATURE_MISSING` while signing is enabled.
- `ENABLE_FIREBASE_ADMIN_AUTH` - Enable opt-in Firebase email/password authentication for the browser admin console (`false` by default)
- `FIREBASE_WEB_API_KEY` - Public Firebase Web API key used by the browser sign-in flow; not a service-account credential
- `FIREBASE_AUTH_DOMAIN` - Public Firebase Auth domain used by the browser sign-in flow
- `FIREBASE_DATABASE_URL` - Public Firebase Realtime Database URL used by the browser configuration
- `FIREBASE_APP_ID` - Public Firebase Web app ID (optional for Auth, recommended)
- `FIREBASE_WEB_CONFIG_JSON` - Optional JSON alternative containing the public Firebase Web config (`apiKey`, `authDomain`, `projectId`, and optional `appId`)

## Quick Start

### 1. Prerequisites

- **Node.js**: `>=24.18.0 <27` (enforced via `.node-version` and `package.json` engines)
- **Package Manager**: `pnpm` (`pnpm@10.34.1` recommended)
- **Telegram Bot Token**: Created via [@BotFather](https://t.me/botfather)

### 2. Installation

```bash
# Clone the repository
git clone https://github.com/francovp/cabros-bot.git
cd cabros-bot

# Install dependencies using frozen lockfile
pnpm install --frozen-lockfile
```

### 3. Environment Configuration & Setup Wizard

The fastest path to a working deployment is the first-run wizard. It walks you through Telegram essentials, mints a `WEBHOOK_API_KEY`, and writes a working `.env` with strict `0o600` file permissions — no manual copy-paste from `.env.example`:

```bash
# Interactive (recommended for first-time setup)
pnpm run wizard

# Non-interactive / minimal (CI, codegen, fresh container)
pnpm run wizard -- --non-interactive --minimal

# In another terminal, smoke-test /healthcheck and /api/status against your running server
pnpm run wizard:test
```

The interactive wizard steps through each configuration section:
- **Telegram Bot (`BOT_TOKEN`)**: Token from [@BotFather](https://t.me/BotFather). When provided, `ENABLE_TELEGRAM_BOT` is automatically set to `true`. Press Enter to skip if running webhook-only.
- **Telegram Chat (`TELEGRAM_CHAT_ID`)**: Channel or personal chat ID for alerts (use `/start` in your bot chat to discover it).
- **Webhook API Key (`WEBHOOK_API_KEY`)**: Auto-generates a secure 32-byte base64url credential for incoming webhooks. Printed once for your records.
- **Job Callback Secret (`JOB_CALLBACK_SIGNING_SECRET`)**: Auto-generates a secret used to sign asynchronous background task callbacks.
- **WhatsApp Alerts (optional)**: Opt-in setup for GreenAPI notifications (`WHATSAPP_API_URL`, `WHATSAPP_API_KEY`, `WHATSAPP_CHAT_ID`).

The wizard is **idempotent** — re-running it preserves existing `.env` values and only prompts for missing ones. Before overwriting, it automatically backs up existing `.env` files to `.env.wizard.bak`. Generated keys are created client-side and never sent across the network.

Alternatively, create a local `.env` file manually based on `.env.example`:

```bash
cp .env.example .env
```

Minimal `.env` setup:

```ini
# Required core credentials
BOT_TOKEN=123456789:ABCdefGHIjklMNOpqrsTUVwxyz
TELEGRAM_CHAT_ID=-1001234567890
WEBHOOK_API_KEY=your_secret_api_key

# Web server port
PORT=3000
```

`WEBHOOK_API_KEY` authenticates webhook ingest. Set `ADMIN_API_KEY` to scope admin/operator API-key access to a separate header-only credential, and `BINANCE_TRADING_API_KEY` to give Binance trading routes their own header-only credential. For backward compatibility, each surface falls back to the existing credential only while its dedicated key is unset.

To rotate `WEBHOOK_API_KEY` without downtime, set `ENABLE_API_KEY_ROTATION=true`:
1. Set `WEBHOOK_API_KEY_PREVIOUS` to the current key (or pre-stage `WEBHOOK_API_KEY_NEXT`), optionally set `WEBHOOK_API_KEY_PREVIOUS_EXPIRES_AT`, and deploy.
2. Swap `WEBHOOK_API_KEY` to the new key; both keys authenticate and responses emit `X-Cabros-Key-Slot` (`current|previous|next`).
3. Monitor `dependencies.webhookAuth.metrics.requestsBySlot` on `GET /api/status` until `previous` traffic drains, then unset `WEBHOOK_API_KEY_PREVIOUS` (and `WEBHOOK_API_KEY_NEXT` if pre-staged).

Validate your configuration with the built-in diagnostic doctor:

```bash
pnpm run doctor
```

See the [Environment Configuration Guide](docs/environment-configuration.md) for full variable reference and recipe configurations.

### 4. Running the Application

```bash
# Start development server with auto-reload (nodemon)
pnpm run start-dev

# Start production server
pnpm start

# Start standalone BullMQ analysis worker (optional Render background worker)
pnpm run start-worker

# Start standalone signal outcome evaluation worker (optional Render background worker)
pnpm run start:signal-outcome-worker
```

Verify service readiness:

```bash
curl http://localhost:3000/healthcheck
curl http://localhost:3000/ready
curl "http://localhost:3000/healthcheck?depth=readiness"
curl "http://localhost:3000/ready?depth=dependencies"
```

---

## API Endpoints Summary

Webhook ingest uses `WEBHOOK_API_KEY`. Admin/operator routes accept Firebase ID tokens (`Authorization: Bearer <token>`) or `ADMIN_API_KEY` when configured, with legacy `WEBHOOK_API_KEY` fallback. Binance trading routes accept `BINANCE_TRADING_API_KEY` when configured, otherwise they use admin authentication. Dedicated keys are header-only.

| Method | Path | Description | Documentation |
| :--- | :--- | :--- | :--- |
| `GET` | `/healthcheck` | Process liveness probe; `?deep=true` = channel readiness, `?depth=readiness` = dependency report (advisory, always 200) | [API Reference](docs/api-reference.md#get-healthcheck) |
| `GET` | `/ready` | Bootstrap gate; `?depth=dependencies` adds a fail-closed dependency probe | [API Reference](docs/api-reference.md#get-ready) |
| `GET` | `/livez` | Public web process liveness, no dependency I/O | [API Reference](docs/api-reference.md#get-livez-and-get-readyz) |
| `GET` | `/readyz` | Public web bootstrap + drain + cached dependency readiness (200/503) | [API Reference](docs/api-reference.md#get-livez-and-get-readyz) |
| `GET` | `/api/status` | System capabilities, deployment build metadata (`commit`, `full`, `repo`, `environment`, `uptimeSeconds`), and dependency matrix, including Sentry runtime diagnostics and news-monitor cache metrics when enabled | [API Reference](docs/api-reference.md#get-apistatus) |
| `GET` | `/api/public/status` | Safe public subset of capabilities & channel statuses | [API Reference](docs/api-reference.md#get-apipublicstatus) |
| `POST` | `/api/webhook/alert` | Ingest and dispatch alert to configured channels | [Webhook Alerts](docs/webhooks.md#post-apiwebhookalert) |
| `POST` | `/api/webhook/expanded-analysis-alert` | TradingView MCP technical analysis report | [Webhook Alerts](docs/webhooks.md#post-apiwebhookexpanded-analysis-alert) |
| `POST` | `/api/webhook/volume-confirmation` | TradingView volume and momentum confirmation | [Webhook Alerts](docs/webhooks.md#post-apiwebhookvolume-confirmation) |
| `POST` | `/api/webhook/symbol-analysis` | Immediate multi-timeframe symbol analysis | [Webhook Alerts](docs/webhooks.md#post-apiwebhooksymbol-analysis) |
| `POST` | `/api/webhook/market-scanner-alert` | Multi-asset market scanner report (gainers/losers) | [Webhook Alerts](docs/webhooks.md#post-apiwebhookmarket-scanner-alert) |
| `POST` | `/api/webhook/message` | Generic non-alert message to enabled channels; reports inbound truncation metadata, and supports `dryRun` routing preview | [Webhook Alerts](docs/webhooks.md#post-apiwebhookmessage) |
| `POST` | `/api/jobs/tradingview-analysis` | Queue long-running analysis or scanner job | [Jobs API](docs/jobs.md#post-apijobstradingview-analysis) |
| `GET` | `/api/jobs` | List recent background jobs with status & progress | [Jobs API](docs/jobs.md#get-apijobs) |
| `GET` | `/api/jobs/:jobId` | Poll background job progress and retrieve result | [Jobs API](docs/jobs.md#get-apijobsjobid) |
| `POST` | `/api/news-monitor` | Trigger symbol news scanning & event detection | [News Monitoring](docs/news-monitor.md) |
| `POST` | `/api/operations/estimate` | Pre-flight cost estimate with zero billable calls (Issue #745) | [OpenAPI Spec](/openapi.json) |
| `POST` | `/api/trading/binance/orders/preview` | Pre-trade Binance Spot cost & slippage preview | [API Reference](docs/api-reference.md#post-apitradingbinanceorderspreview) |
| `POST` | `/api/trading/binance/orders` | Operator-gated Binance Spot market, limit, contingent, and native `BRACKET_LIMIT` OTOCO orders | [API Reference](docs/api-reference.md#post-apitradingbinanceorders) |
| `GET`/`DELETE` | `/api/trading/binance/orders` | Read recent orders or reconcile order lists (or observe them no-write with `?mode=observation`); cancel a single order | [API Reference](docs/api-reference.md#post-apitradingbinanceorders) |
| `GET` | `/api/trading/binance/orders/open` | Read open Spot orders; requires `admin.viewer` or API key and enabled Binance trading | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/binance/brackets` | Read active bracket orders with pagination; requires `admin.viewer` or API key and enabled Binance trading | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/auto-trade/decisions` | Read sanitized gate decisions; requires `admin.viewer` or API key | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/binance/account/balances` | Read-only Binance Spot balances for allowed assets | [API Reference](docs/api-reference.md#get-apitradingbinanceaccountbalances) |
| `GET`/`POST` | `/api/trading/binance/pause` | Read or activate the operator runtime kill-switch for Binance Spot orders | [API Reference](docs/api-reference.md) |
| `POST` | `/api/trading/binance/resume` | Clear the operator runtime kill-switch and resume Binance Spot order flow | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/binance/reconciliation` | List ambiguous auto-trade reservations requiring reconciliation | [API Reference](docs/api-reference.md#get-apitradingbinancereconciliation) |
| `GET`/`POST` | `/api/trading/binance/reconciliation/:reservationId` | Read or resolve an ambiguous auto-trade reservation as placed or not_placed | [API Reference](docs/api-reference.md#post-apitradingbinancereconciliationreservationid) |
| `GET` | `/api/trading/auto-trade/status/:signalId` | Read the scoped execution-policy status for a verified signal ID | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/positions` | Query open Binance trading positions with mark prices and unrealized P&L | [API Reference](docs/api-reference.md#get-apitradingpositions) |
| `GET` | `/api/trading/futures-sandbox/status` | Sandbox-only USDⓈ-M adapter status (fixed testnet host, one-way/isolated/1×, no automation) | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/futures-sandbox/position` | Sandbox short position, protection state, and realized vs mark-to-market P&L with fees/funding | [API Reference](docs/api-reference.md) |
| `POST` | `/api/trading/futures-sandbox/shorts` | Open a protected sandbox short from flat (reduce-only protection; dry-run default) | [API Reference](docs/api-reference.md) |
| `DELETE` | `/api/trading/futures-sandbox/shorts` | Close the owned sandbox short with a reduce-only order scoped to the position | [API Reference](docs/api-reference.md) |
| `POST` | `/api/trading/futures-sandbox/protection` | Place a reduce-only protective stop for an owned sandbox short | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/futures-sandbox/reconciliation` | List ambiguous sandbox futures reservations requiring reconciliation | [API Reference](docs/api-reference.md) |
| `POST` | `/api/trading/futures-sandbox/reconciliation/:reservationId` | Resolve an ambiguous sandbox reservation as placed or not_placed | [API Reference](docs/api-reference.md) |
| `GET` | `/api/trading/pnl/summary` | Realized & unrealized P&L, ROI %, win rate, drawdown, and equity series | [API Reference](docs/api-reference.md#get-apitradingpnlsummary) |
| `GET` | `/api/trading/trades` | Historical trade fills and closed round trips with pagination | [API Reference](docs/api-reference.md#get-apitradingtrades) |
| `GET` | `/api/alerts` | Query stored alerts with pagination & filtering | [Stored Alerts](docs/alerts.md#get-apialerts) |
| `GET` | `/api/alerts/summary` | Analytics & delivery success rate metrics | [Stored Alerts](docs/alerts.md#get-apialertssummary) |
| `POST` | `/api/alerts/:alertId/acknowledge` | Record a trader acknowledgement (took/skipped/no-trade/snoozed) for a stored alert | [Stored Alerts](docs/alerts.md#post-apialertsalertidacknowledge) |
| `GET` | `/api/alerts/:alertId/acknowledgements/breakdown` | Zero-safe per-action acknowledgement counts for a stored alert | [Stored Alerts](docs/alerts.md#get-apialertsalertidacknowledgementsbreakdown) |
| `POST` | `/api/alerts/:alertId/replay` | Dry-run or live replay of stored alert | [Stored Alerts](docs/alerts.md#post-apialertsalertidreplay) |
| `GET` | `/api/outcomes` | Query signal outcomes with multi-window returns | [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomes) |
| `GET` | `/api/outcomes/changes` | Bounded incremental feed of terminal signal outcome transitions (`1h`, `4h`, `1D`, `1W`) | [OpenAPI Spec](/openapi.json) |
| `GET` | `/api/watchlist/feed` | Resumable watchlist feed of new, superseded, and expired signal occurrences (UT closes + accepted webhook signals) | [OpenAPI Spec](/openapi.json) |
| `GET` | `/api/outcomes/summary` | Expectancy, win rate, filters, and optional bounded symbol/setup breakdowns | [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomessummary) |
| `GET` | `/api/outcomes/leaderboard` | Ranked, statistically-guarded cohort leaderboard (Wilson 95% hit-rate CI & normal R CI) | [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomesleaderboard) |
| `GET` | `/api/outcomes/cooccurrence` | Source-pair co-occurrence, agreement rate, and outcome lift analytics | [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomescooccurrence) |
| `GET` | `/api/outcomes/trend` | Query daily outcome snapshot metrics (hit rate, wins, losses, MFE, MAE) over time | [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomestrend) |
| `GET` | `/api/outcomes/{outcomeId}` | Retrieve one sanitized signal outcome | [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomesoutcomeid) |
| `GET` | `/api/outcomes/export` | Export bounded signal outcomes as JSONL or CSV | [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomesexport) |
| `POST` | `/api/watchlist/decisions` | Read-only entry-review / exit-review / wait explanations for a bounded watchlist signal list | [OpenAPI Spec](/openapi.json) |
| `GET` | `/api/pretrade-check` | Pre-trade decision-support snapshot (price + outcome hit-rate) for one symbol | [OpenAPI Spec](/openapi.json) |
| `POST` | `/api/premarket` | Combined pre-market brief (price, levels, HTF alignment, 24h news, 24h cache) for one or more symbols | [OpenAPI Spec](/openapi.json) |
| `GET` | `/api/portfolio/snapshot` | Implied-paper portfolio snapshot from recent alerts (`matchingModel: "fifo"` offsets opposing `BUY`/`SELL` signals chronologically; `notional` is residual open exposure with flat symbols at `0` and excluded from `concentrationIndex`, while `grossNotional` preserves historical signal activity; `averageEntry`/`unrealizedPnl` are `null` when flat or missing entry/market prices, reported via `unrealizedPnlUnavailableReason`; separate from the measured Binance trade ledger) | [OpenAPI Spec](/openapi.json) |
| `GET`/`POST` | `/api/alert-subscribers` | Manage outbound alert subscriber webhooks with HMAC and SSRF guards | [OpenAPI Spec](/openapi.json) |
| `GET` | `/api/research/strategies` | Compare 6 TradingView MCP strategies (RSI, Bollinger, MACD, EMA Cross, Supertrend, Donchian) for one symbol | [OpenAPI Spec](/openapi.json) |
| `POST` | `/api/research/walk-forward` | Run out-of-sample walk-forward validation for a strategy to detect overfitting | [OpenAPI Spec](/openapi.json) |
| `POST` | `/api/research/backtest` | Run historical backtest for a strategy with commission and slippage | [OpenAPI Spec](/openapi.json) |
| `GET` | `/api/release-notes` | Machine-readable changelog summary derived from `changelog.json` | [OpenAPI Spec](/openapi.json) |
| `GET` | `/api/release-notes/:version` | Release-notes snapshot for a specific version or ISO-8601 date | [OpenAPI Spec](/openapi.json) |

With `MARKET_ANALYSIS_PROVIDER=native`, the backtest and walk-forward endpoints accept `strategy: "ut_bot"` with `interval: "4h"` or `"240"` for Binance Spot and report the effective interval as `4h`. The simulator uses closed candles and applies commission and slippage to next-open fills. A missing next candle cancels that fill, and a short signal only exits an open long.

On `GET /api/research/strategies`, the optional `fill_model` query parameter (`same_close` or `next_open`) controls the comparison execution convention on the native provider and is echoed in `result.execution_assumptions` (`version: 1`, `fill_model`, `timeframe`, `data_cutoff`, `commission_pct`, `slippage_pct`). Omitting `fill_model` retains legacy `same_close` fills for backward compatibility, passing `fill_model=next_open` enforces completed candles at request start and contiguous next-open fills across every compared strategy (crypto only; equity symbols return `unsupported_equity_session_calendar`), and supplying any explicit `fill_model` while routed to the MCP provider returns HTTP `400` (`UNSUPPORTED_FILL_MODEL`, `retryable: false`).

Enriched webhook alerts can include one standalone `Entry trigger: 101.5` line in their text; reference quotes and the separate trader plan are not triggers. See [Webhook Alerts](docs/webhooks.md#post-apiwebhookalert).

`POST /api/webhook/alert` and `POST /api/webhook/symbol-analysis` accept an optional request-level `traderIntent` object. `entry` and `horizon` (`1h`, `4h`, `1D`, or `1W`) are required; `side` (`BUY`/`SELL`) is required when `target` or `invalidation` is present. Complete plans are persisted and evaluated independently from the bot setup, and `/api/outcomes/summary` reports the additive `byTraderPlan` block.

On `POST /api/webhook/alert`, explicit `autoTrade` boolean flags supplied in both the query string and JSON body must match (omitted values remain distinct from explicitly `false`). Contradictory combinations (`?autoTrade=true` with body `false`, or `?autoTrade=false` with body `true`) fail closed with HTTP `400` (`error: "CONFLICTING_AUTO_TRADE_FLAG"`, `code: "INVALID_REQUEST"`, `retryable: false`) before execution-evidence publication, alert delivery, or order placement — even when auto-trading is disabled. Malformed or repeated flags continue to return HTTP `400` (`INVALID_AUTO_TRADE_FLAG`). `CabrosBotClient.sendAlert` rejects conflicting boolean `input.autoTrade` and `options.autoTrade` locally with `CabrosBotError` (`code: "INVALID_ARGUMENT"`, `retryable: false`) before sending a request. To resolve the error, pass `autoTrade` in only one location or provide matching boolean values in both.

Pre-flight cost estimation (Issue #745): pass `dryRun=cost` (or `?estimate=true`) on `/api/news-monitor`, `/api/jobs/tradingview-analysis`, `/api/webhook/expanded-analysis-alert`, `/api/webhook/market-scanner-alert`, or call `POST /api/operations/estimate` with `{ operation, ...operationBody }`, to receive a `costEstimate` with `tokensIn`, `tokensOut`, `estimatedTotalTokens`, `estimatedCostUsd`, `providerBreakdown`, `externalCosts`, and `quotaImpact`. The estimator makes zero billable calls (no Gemini, TradingView MCP, Brave Search, Firestore, or remote Langfuse). Input tokens use a rough upper bound (`ceil(chars / 4)`); output tokens use configured budgets. TradingView MCP and Brave costs are reported as `unknown` (null), never $0. Gated by `ENABLE_DRY_RUN_COST` (default `true`). Rates come from Remote Config `LLM_COST_RATES_JSON` with env fallback and bundled `PRICING_PER_1M` defaults; `/api/status` exposes `dependencies.costEstimation`.

| Remote Config parameter | Environment/default fallback | Bounds | Purpose |
| --- | --- | --- | --- |
| `ENABLE_DRY_RUN_COST` | `true` | boolean | Opt-in gate for `dryRun=cost` and `POST /api/operations/estimate`. |
| `COST_ESTIMATION_OUTPUT_TOKENS_NEWS` | `400` | integer `10`-`8000` | Output-token budget per news symbol for cost estimation. |
| `COST_ESTIMATION_OUTPUT_TOKENS_ANALYSIS` | `800` | integer `10`-`8000` | Output-token budget per expanded-analysis symbol for cost estimation. |
| `COST_ESTIMATION_OUTPUT_TOKENS_SCANNER` | `600` | integer `10`-`8000` | Output-token budget per scanner candidate for cost estimation. |
| `COST_ESTIMATION_DAILY_QUOTA_TOKENS` | `1000000` | integer `1000`-`100000000` | Daily token quota denominator for `quotaImpact` percent. |
| `LLM_COST_RATES_JSON` | empty | JSON `{model:{input,output}}` per 1M tokens | Public per-model LLM rate overrides; empty preserves bundled `PRICING_PER_1M`. |

Interactive Swagger documentation is available at `/docs`, and OpenAPI 3.1 schema is published at `/openapi.json`. CI coverage guards (`tests/unit/postman-collection.test.js` and `tests/unit/openapi-contract.test.js`) enforce that every mounted `/api` route appears in both OpenAPI and `CabrosBot.postman_collection.json`, and that every unique endpoint path referenced in README API documentation exists in `src/openapi/openapi.json`.

Protected `/api/status` and `/api/capabilities` responses include `dependencies.sentry.runtime`: initialization state, effective environment and release, trace sample rate, tracing-enabled state, and DSN host/project routing. Credentials, path prefixes, and query parameters are omitted. `tracingEnabled` means Sentry is initialized with a positive configured trace sample rate; it does not prove that a transaction was sampled or received by Sentry. Compare route traces and latency percentiles separately.
`dependencies.persistentWriteHealth` is always present on `/api/status` and `/api/capabilities`. It reports process-local success/failure counts for alert storage, signal outcomes, notification redrive, and persistent news dedup. Each domain is `unconfigured` until a write is observed, `degraded` when the latest 100 attempts fail above 5% or a failure occurred in the last five minutes, and otherwise `ok`. Counters reset on process restart; only closed error categories are exposed, never provider messages.

`deliveryHealth` reports per-channel successful and failed alert deliveries observed by the web process's in-memory `NotificationManager`. Each channel includes `lastSuccessAt`, `lastFailureAt`, and `firstObservedAt` timestamps; unused channels are omitted and counters reset on process restart. Worker-process deliveries are not included in this process-local block. `/api/capabilities` returns the same field.

The scanner-preset scheduler enforces a 60-second minimum between runs of the same preset, even when `nextRunAt` is in the past. `/api/status` and `/api/capabilities` expose `dependencies.scannerPresetScheduler.lastRunDeferredByFloorCount` for due presets deferred by this floor.

`POST /api/webhook/message` truncates inbound text above `GENERIC_MESSAGE_MAX_LENGTH` (integer, default `4000`, range `1`-`20000`). A fresh valid Firebase Remote Config value takes precedence over the environment value; invalid environment values use the default, while invalid Remote Config values are ignored so the environment/default remains effective. Response truncation metadata remains conditional on clipping.

Telegram chats can use `/watchlist add BTCUSDT,ETHUSDT,NASDAQ:NVDA`, `/watchlist remove BTCUSDT`, `/watchlist` (or `/watchlist list`), and `/watchlist clear` to manage up to 50 symbols. `POST /api/webhook/alert` and `POST /api/webhook/message` accept `requireWatchlistMatch: true` to suppress delivery to a Telegram chat when a known alert symbol misses that chat's list. The response records `{ "channel": "telegram", "success": false, "skipped": "watchlist" }`. No list, an unknown symbol, or a storage read failure allows delivery; WhatsApp and Discord are unchanged. The list is process-local by default; `ENABLE_FIRESTORE_WATCHLIST=true` persists it in Firestore using existing credentials. During a Firestore write outage, changes fall back to process memory and may be lost on restart before recovery. This storage-mode gate is environment-only and excluded from Firebase Remote Config because live changes would split state across replicas.

`ENABLE_ALERT_DECISION_AUDIT` (default `false`) opts stored webhook alerts into a bounded audit of parsing, enrichment, gates, and channel dispatch. It is request-time tunable through Firebase Remote Config. `GET /api/alerts/summary?includeDecisionRollup=true` adds gate counts; `GET /api/alerts/export?includeDecision=true` includes per-alert audit fields, including the CSV column only when explicitly requested. See [Stored Alerts API](docs/alerts.md).

`ENABLE_REQUEST_VALIDATION` (default `true`; only the literal value `false` disables it) enables runtime OpenAPI 3.1 validation for webhook request bodies and query/path parameters. Malformed requests are rejected with a structured `400 VALIDATION_ERROR` carrying only the input location, sanitized JSON Pointer path, and schema keyword before reaching handler execution or claiming idempotency keys. Existing valid JSON and the alert endpoint's documented `text/plain` request remain supported. This request-security gate is environment-only and excluded from Firebase Remote Config.

`GET /api/admin/events` streams real-time operator updates (job progress, scanner results, alert delivery events, and delivery failures) over Server-Sent Events (SSE). The endpoint is enabled by default (`ENABLE_ADMIN_SSE=true`; process-startup gate, environment-only). SSE stream concurrency, total server capacity, keepalive cadence, and slow-client backpressure drain timeouts are runtime tunable through Firebase Remote Config. The `auto-trade-outcome` event carries `orderStatus` only for the closed set `FILLED`, `NEW`, or `PARTIALLY_FILLED`; an absent or null value does not prove an order was filled or remains open.

| Variable | Type | Default | Bounds | Description |
| :--- | :--- | :--- | :--- | :--- |
| `ADMIN_SSE_MAX_CLIENT_CONNECTIONS` | Integer | `5` | `1`-`20` | Maximum concurrent SSE event streams per client key (IP, API key, or Firebase UID) on `GET /api/admin/events`. Older streams from the same client are gracefully evicted when exceeded. Fresh valid Remote Config overrides the environment value; invalid Remote Config is ignored. |
| `ADMIN_SSE_MAX_TOTAL_CONNECTIONS` | Integer | `100` | `10`-`1000` | Maximum total active SSE event streams allowed across all clients on `GET /api/admin/events`. New connections are rejected with 503 Service Unavailable when exceeded. Fresh valid Remote Config overrides the environment value; invalid Remote Config is ignored. |
| `ADMIN_SSE_HEARTBEAT_MS` | Integer | `30000` | `5000`-`120000` | Heartbeat interval in milliseconds for SSE comment keepalive frames (`:keepalive`). Fresh valid Remote Config overrides the environment value; invalid Remote Config is ignored. |
| `ADMIN_SSE_DRAIN_TIMEOUT_MS` | Integer | `15000` | `1000`-`60000` | Maximum time in milliseconds to wait for a backpressured SSE client socket to drain before eviction. Fresh valid Remote Config overrides the environment value; invalid Remote Config is ignored. |
| `GENERIC_MESSAGE_MAX_LENGTH` | Integer | `4000` | `1`-`20000` | Maximum inbound characters before generic message webhook truncation. Fresh valid Remote Config overrides the environment value; invalid Remote Config is ignored, leaving the environment/default effective. |
| `TRADE_LEDGER_MAX_SCAN` | Integer | `5000` | `1`-`20000` | Maximum durable trade fills scanned per positions or P&L summary calculation. Fresh valid Remote Config overrides the environment value; invalid Remote Config is ignored, leaving the environment/default effective. |
| `ENABLE_HTTP_CONDITIONAL_GET` | Boolean | `true` | `true`/`false` | Enables SHA-1 weak `ETag`, `Cache-Control: private, max-age=0, must-revalidate`, and `304 Not Modified` short-circuiting on wrapped read endpoints (bandwidth optimization only; backend queries still execute). Fresh valid Firebase Remote Config overrides the environment value (`ENABLE_HTTP_CONDITIONAL_GET` env fallback, default `true`); invalid Remote Config is ignored. Set `false` to preserve native Express ETag semantics globally. |
| `ENABLE_NEWS_NARRATIVE_CLUSTERING` | Boolean | `false` | `true`/`false` | Opt-in intra-batch narrative clustering before dispatch on `/api/news-monitor`; consolidates same-story multi-symbol bursts into one notification and tags `alert.enriched.narrativeCluster` (cross-request clustering deferred to v2). |
| `NEWS_NARRATIVE_CLUSTER_WINDOW_MS` | Integer | `600000` | `60000`-`3600000` | Bounded narrative clustering window in milliseconds (default 10 minutes). |
| `ENABLE_OUTCOME_INFORMED_DELIVERY` | Boolean | `false` | `true`/`false` | Prerequisite opt-in gate for outcome-informed delivery: appends a bounded per-`(exchange, symbol, side, setupType)` historical outcome annotation to webhook alerts and enables Phase 2 suppression evaluation when `ENABLE_OUTCOME_SUPPRESSION=true`. |
| `OUTCOME_ANNOTATION_LOOKBACK_DAYS` | Integer | `30` | `1`-`365` | Lookback window in days used by outcome-informed delivery annotation and suppression queries. |
| `OUTCOME_ANNOTATION_MIN_SAMPLE` | Integer | `5` | `1`-`100` | Minimum evaluated outcomes required to attach an outcome annotation footer. |
| `OUTCOME_ANNOTATION_TIMEOUT_MS` | Integer | `2000` | `50`-`10000` | Bounded timeout in milliseconds for fail-open outcome-informed delivery lookups. |
| `ENABLE_OUTCOME_SUPPRESSION` | Boolean | `false` | `true`/`false` | Opt-in Phase 2 outcome-informed suppression (requires `ENABLE_OUTCOME_INFORMED_DELIVERY=true`): suppresses channel/subscriber delivery (`suppressedOutcome: true`, `suppressionReason: "negative_expectancy"`) and skips `autoTrade=true` with `NEGATIVE_EXPECTANCY_SUPPRESSED` when side-specific R-bearing history meets `OUTCOME_SUPPRESSION_MIN_SAMPLE` and `expectancyR < OUTCOME_SUPPRESSION_MAX_EXPECTANCY_R`. Missing side history, insufficient R-bearing samples, or lookup failures fail open. |
| `OUTCOME_SUPPRESSION_MIN_SAMPLE` | Integer | `10` | `1`-`100` | Minimum evaluated outcomes with finite `rMultiple` (`expectancySampleCount`) on the matching side required before outcome-informed suppression can trigger. |
| `OUTCOME_SUPPRESSION_MAX_EXPECTANCY_R` | Number | `-0.25` | `-10`-`0` | Strict R-multiple expectancy ceiling below which outcome-informed suppression triggers (`expectancyR < OUTCOME_SUPPRESSION_MAX_EXPECTANCY_R`). |
| `AUTO_TRADE_SELL_CAP_TO_MAX_NOTIONAL` | Boolean | `false` | `true`/`false` | Environment-only auto-trade sizing control (excluded from Remote Config). By default (`false`), `SELL` auto-trade exits close the full free base-asset balance (cancelling open protective `SELL` orders in live mode); set to `true` to cap `SELL` exits at `AUTO_TRADE_MAX_NOTIONAL` worth of base asset while preserving existing protective orders on the remaining position. |
| `AUTO_TRADE_MIN_CONFIDENCE` | Number | `0` | `0`-`1` | Opt-in minimum `enriched.confidence` required for `BUY` auto-trade entries (`CONFIDENCE_BELOW_THRESHOLD` when missing, invalid, out of `[0, 1]`, or below threshold; out-of-range clamps to `[0, 1]`, invalid falls back to `0`; protective `SELL` exits never blocked). Environment-only (excluded from Remote Config). |
| `AUTO_TRADE_RISK_SCALE_BY_CONFIDENCE` | Boolean | `false` | `true`/`false` | Opt-in `<= 1.0x` confidence-weighted risk scaling for `BRACKET_LIMIT` `BUY` sizing (`effectiveRiskPerTradeQuote = riskPerTradeQuote * clamp(confidence, 0.25, 1.0)`, using the conservative `0.25x` floor when `AUTO_TRADE_MIN_CONFIDENCE=0` and confidence is missing/invalid). Never exceeds `AUTO_TRADE_RISK_PER_TRADE_QUOTE` or `AUTO_TRADE_MAX_NOTIONAL`; protective `SELL` exits never blocked. Environment-only (excluded from Remote Config). |
| `AUTO_TRADE_FEE_BPS_PER_LEG` | Number | `0` | `0`-`100` | Estimated per-leg fee in basis points deducted from take-profit reward and added to entry/stop risk for net R:R gating and OTOCO bracket sizing (`10` = standard Spot ~20 bps round-trip); environment-only (excluded from Remote Config). |
| `AUTO_TRADE_STOP_SLIPPAGE_BPS` | Number | `0` | `0`-`100` | Estimated stop-leg slippage buffer in basis points added to net risk per unit for net R:R gating and OTOCO bracket sizing; environment-only (excluded from Remote Config). |
| `AUTO_TRADE_REQUIRE_HTF_ALIGNMENT` | Boolean | `false` | `true`/`false` | Opt-in Daily (`1D`) higher-timeframe alignment gate for non-Daily `BUY` entries (`HTF_TREND_MISALIGNED` when latest recorded `1D` signal is `SELL`; protective `SELL` exits never blocked). Live mode persists and checks durable Firestore `autoTradeHtfState` docs atomically using `observedAtMs` ordering; dry-run reads Firestore when local memory is empty. Both live and dry-run `getDurableHtfState` reads use a 2s fail-open timeout. Environment-only (excluded from Remote Config). |
| `AUTO_TRADE_HTF_NATIVE_FALLBACK` | Boolean | `false` | `true`/`false` | Opt-in native `1D` candle fallback (requires `AUTO_TRADE_REQUIRE_HTF_ALIGNMENT=true` and no explicit recorded `1D` signal). Queries `nativeMarketAnalysisService` (`Binance Spot` / `Twelve Data`, live auto-trade is Binance-only) with a 5s timeout and 15m bounded LRU cache; `SELL`/`STRONG_SELL` skips `BUY` with `HTF_TREND_MISALIGNED`, while `BUY`/`STRONG_BUY`/`NEUTRAL`, unsupported statuses, timeouts, and errors fail open without caching errors. Environment-only (excluded from Remote Config). |
| `AUTO_TRADE_MAX_OPEN_POSITIONS` | Integer | unset | `>= 1` | Optional max concurrent open auto-trade positions (`MAX_OPEN_POSITIONS_REACHED`); environment-only. |
| `AUTO_TRADE_MAX_TOTAL_EXPOSURE` | Number | unset | `> 0` | Optional max total open auto-trade exposure in quote currency (`MAX_EXPOSURE_REACHED`); environment-only. |
| `AUTO_TRADE_MAX_DAILY_LOSS` | Number | unset | `> 0` | Optional max realized loss per UTC day in quote currency (`DAILY_LOSS_LIMIT_REACHED`, auto-pauses trading); environment-only. |
| `AUTO_TRADE_MAX_CONSECUTIVE_LOSSES` | Integer | unset | `>= 1` | Optional max consecutive losing round-trip trades (`LOSS_STREAK_LIMIT_REACHED`, auto-pauses trading); environment-only. |

---

## Telegram Commands Summary

When the Telegram bot is enabled (`ENABLE_TELEGRAM_BOT=true`), the bot provides interactive commands:

| Command | Arguments | Description |
| :--- | :--- | :--- |
| `/help`, `/start` | None | Displays command list and argument help. |
| `/precio` | `<symbol...>` | Real-time crypto (Binance) or equity (Twelve Data) price quote; supports up to 10 comma- or space-separated symbols in one consolidated reply. |
| `/check`, `/pretrade`, `/setup` | `<symbol>` | Pre-trade snapshot: current price plus 7-day outcome hit-rate for one symbol. |
| `/premarket`, `/premercado` | `<symbols> [fresh=true]` | Combined pre-market brief (price, levels, HTF alignment, 24h news, 24h cache; daily limit `PREMARKET_DAILY_LIMIT`, default `3`). |
| `/alerta`, `/alert` | `<symbol> <op> <price>` | Creates a user-defined price-threshold alert. Also `/alerta list` and `/alerta cancel <id>`. |
| `/cryptobot` | `id` | Displays the current Telegram chat ID. |
| `/analisis` | `<symbols>` | Runs quick TradingView technical analysis for specified symbols. |
| `/scanner` | `[options]` | Executes market scanner sweep across preconfigured assets. |
| `/jobs` | `[jobId]` | Inspects status or lists active background analysis jobs. |
| `/noticias` | `[options]` | Trigger news monitoring analysis for specified crypto/equity tickers. |
| `/top` | `[groupBy] [window=1D] [minTrades=10] [limit=5]` | Ranked signal outcome cohorts with 95% confidence intervals (gated by `ENABLE_SIGNAL_OUTCOME_TRACKING`). |
| `/reactions`, `/reacciones` | `<symbol>` | Returns top 3 setups by trader reaction approval over the last 7 days. |
| `/version` | None | Confirms running build SHA, platform environment, and uptime. Sourced from the same `build` object as `GET /api/capabilities`. |
| `/digest` | `[--dry-run]` | Daily trader digest of the previous UTC day (alerts by source/channel, matured 1D outcome hit-rate, top scanner hits, top winners, LLM spend). `--dry-run` returns the formatted digest without sending or persisting. Rate-limited to once per 5 minutes per chat; sends require `ENABLE_DAILY_DIGEST=true` plus durable `ENABLE_FIRESTORE_DIGEST_RUNS=true` and `TELEGRAM_DIGEST_CHAT_ID`. |

See the [Telegram Commands Reference](docs/commands.md) for aliases, throttling rules, and examples.

### Daily digest sample

With `ENABLE_DAILY_DIGEST=true` and `DIGEST_DELIVERY_HOUR_UTC=13`, the digest is delivered once per UTC day to `TELEGRAM_DIGEST_CHAT_ID`. `/api/status` exposes `dependencies.dailyDigest`. A sample MarkdownV2 digest:

```
*📊 Daily Digest — 2026-11-07*

*Alertas:* 12
*Por fuente:* webhook 9 · market-scanner 3
*Por canal:* telegram 12/12
*Outcomes (maduros 1D):* hit-rate 55.0% | elegibles 10 / evaluados 8 / pendientes 2

*Top scanner hits:*
1. BINANCE:BTCUSDT

*Top outcome winners:*
1. NASDAQ:NVDA R=2.10

*Gasto LLM:* $0.0123
```

---

## WhatsApp Inbound Command Bridge

When `ENABLE_WHATSAPP_COMMANDS=true`, the bridge polls GreenAPI `receiveNotification` and executes commands from chats listed in `WHATSAPP_COMMAND_CHAT_IDS`. It reuses the Telegram handlers verbatim through a synthesized command context, so a WhatsApp reply is identical to its Telegram counterpart and cannot drift.

| Command | Arguments | Description |
| :--- | :--- | :--- |
| `!precio` | `<symbol>` | Real-time crypto (Binance) or equity (Twelve Data) price quote. |
| `!analisis` | `[<symbols>]` | Queues a background TradingView technical analysis; replies with the `jobId`. Falls back to `EXPANDED_ANALYSIS_ALERT_SYMBOLS`. |
| `!scanner` | `[options]` | Queues a market scanner sweep; replies with the `jobId`. |
| `!noticias` | `[<symbols>]` | Runs news monitoring analysis and replies with the analyzed/cached/alert counts. Alias: `!news`. |
| `!outcomes` | `<symbol>` | Recent evaluated-signal performance for one symbol. Alias: `!rendimiento`. |
| `!help`, `!start` | None | Lists the supported commands. |

A job created from WhatsApp is routed with `channels: ['whatsapp']` and the originating chat id, so the completion report comes back to the chat that asked — never to a Telegram chat id shaped like a GreenAPI one, and never broadcast to every enabled channel.

**Guardrails.** A chat must be allowlisted; each chat is capped at 10 commands per minute; unknown commands get a cooldown-gated hint; a non-`!` message is ignored without a reply. Each command runs under a bounded 120s deadline so one slow command cannot stall receipt draining for other chats. On timeout the chat is told the command is still processing, `dependencies.whatsappCommandBridge.commandTimeouts` increments, and a Sentry `command_timeout` event is emitted — the underlying work is not cancelled, so a late reply may still arrive.

**Receipt acknowledgement is a separate concern from the command deadline.** GreenAPI redelivers any `receiptId` whose `deleteNotification` never landed, and a redelivered receipt re-enters command handling — so a receipt is only safely forgotten once its acknowledgement succeeded. The `receiveNotification` and `deleteNotification` steps therefore each own an independent 10s deadline rather than sharing one budget, which is what lets a command run for the full 120s and still be acknowledged. The acknowledgement validates the response status and retries 429/5xx, and processed receipt ids are held in a bounded 120s/500-entry suppression window so a redelivery is absorbed instead of re-running the command. `duplicateSkippedCount` (redeliveries absorbed), `deleteFailureCount` / `deleteRetryCount` / `deleteAbortedCount` (acknowledgement failures, extra attempts, and deadline hits) and `trackedReceiptCount` make this visible on `/api/status`; a rising `deleteFailureCount` with flat `duplicateSkippedCount` means receipts are escaping the window and re-executing.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ENABLE_WHATSAPP_COMMANDS` | `false` | Master gate for the inbound command poller. Environment-only — a process-startup gate. |
| `WHATSAPP_COMMAND_CHAT_IDS` | — | Comma-separated allowlist of chat/group IDs permitted to run commands. Security control; environment-only. |
| `WHATSAPP_COMMAND_POLL_INTERVAL_MS` | `3000` | Idle poll interval for `receiveNotification`. |

---

## Key Runtime Notes

### Worker Startup Jitter

Background workers wait a random delay in `[0, configured maximum]` before their first sweep, refresh, or reconciliation after startup. Later intervals are unchanged, and webhook requests and alert delivery start without this delay. The default maximum is 5 seconds and every value is bounded to 30 seconds. `WORKER_STARTUP_JITTER_MS=0` disables jitter globally.

The published template uses `useInAppDefault` for all five settings when no remote value is configured. An explicit Remote Config value overrides its fallback even when it equals `5000`; precedence is per-worker environment, per-worker Remote Config, global Remote Config, then global environment and the schema default. `WORKER_STARTUP_JITTER_MS=0` remains the global kill switch.

| Variable | Default | Range | Purpose |
| :--- | :--- | :--- | :--- |
| `WORKER_STARTUP_JITTER_MS` | `5000` | `0`–`30000` | Global startup-jitter bound for background workers. |
| `SIGNAL_OUTCOME_WORKER_STARTUP_JITTER_MS` | `5000` | `0`–`30000` | Signal outcome worker override. |
| `NOTIFICATION_REDRIVE_WORKER_STARTUP_JITTER_MS` | `5000` | `0`–`30000` | Notification redrive worker override. |
| `SCANNER_PRESET_SCHEDULER_STARTUP_JITTER_MS` | `5000` | `0`–`30000` | Scanner preset scheduler override. |
| `REMOTE_CONFIG_REFRESH_JITTER_MS` | `5000` | `0`–`30000` | Firebase Remote Config refresh override. |

All five settings are non-secret and Firebase Remote Config eligible. `/api/status` and `/api/capabilities` report their effective bounds under `dependencies.startupJitter` (`global`, `signalOutcome`, `redrive`, `scannerPreset`, `remoteConfig`).

The Remote Config bootstrap fetch uses environment values because the published template must load before its values can be read. After bootstrap, the `REMOTE_CONFIG_REFRESH_JITTER_MS` override resolves through per-worker environment, per-worker Remote Config, global Remote Config, global environment, then its schema default; it offsets only the first scheduled refresh.

### Background BRACKET_LIMIT Order Reconciler (#1646, #1647)

An opt-in, default-off background worker (`BracketOrderReconciler`) periodically queries non-terminal `binanceBracketOrders` in Firestore, calls the Binance order-list lookup (`getOrders` / `getOCO` + `hydrateOrderListReports`), persists updated sanitized state, and idempotently records executed entry/exit fills in `tradeFills` so `PortfolioRiskGuardService` and P&L stay accurate. When both TTL settings remain at `0` (default), it never submits, cancels, or modifies orders.

When either `AUTO_TRADE_ENTRY_TTL_BARS` or `AUTO_TRADE_ENTRY_TTL_MS` is set above `0`, the reconciler additionally enforces opt-in stale-entry expiry (#1647) and may cancel an expired working `GTC` `BRACKET_LIMIT` entry using atomic `cancelRestrictions: 'ONLY_NEW'` (recording `cancelReason: 'STALE_ENTRY_TTL_EXPIRED'`). Cancellation is strictly fail-closed and requires **all** of the following:
- `ENABLE_BRACKET_AUTO_RECONCILE=true` and `ENABLE_BINANCE_TRADING=true` (reconciler enabled in production; stays off in PR previews).
- Explicit stored provenance `origin === 'auto_trade'` (omitted/unknown/manual origins are never cancelled).
- Non-terminal order list with fresh hydrated reports (`reportReadUnavailable !== true`) and strictly zero fills / zero `executedQty` across every report (`PARTIALLY_FILLED` and `FILLED` entries and their protective TP/SL legs are never cancelled).
- Exactly one matching working `LIMIT` entry order with status `NEW`.
- Expiry reached (`now >= expiresAtMs`) from stored `request.entryExpiresAt` or `createdAtMs + ttlMs`. `AUTO_TRADE_ENTRY_TTL_MS` takes precedence over `AUTO_TRADE_ENTRY_TTL_BARS` when `> 0`. On concurrent fill rejection (`CANCEL_RESTRICTIONS_NOT_MET` / `ORDER_NOT_FOUND`), the reconciler skips cancellation and re-fetches exchange state so fills are recorded while protective legs remain intact.

Prerequisites: `ENABLE_BRACKET_AUTO_RECONCILE=true` and `ENABLE_BINANCE_TRADING=true` (plus `ENABLE_TRADE_LEDGER=true` to persist fills into `tradeFills`). Enable this background worker in **production only**: PR preview environments (including OpenClaw, Render, Vercel, and Railway previews) automatically keep it disabled even when both flags are inherited as `true`, including when `FIRESTORE_EMULATOR_HOST` is set, so previews never spend Firestore quota, call Binance, or write reconciliation state/fills. Manual order lookups are unaffected. All seven settings are environment-only trading/exchange-weight/monetary-risk controls and are excluded from Firebase Remote Config:

| Variable | Default | Range | Purpose |
| :--- | :--- | :--- | :--- |
| `ENABLE_BRACKET_AUTO_RECONCILE` | `false` | `true` / `false` | Enables background reconciliation sweeps (requires `ENABLE_BINANCE_TRADING=true`). |
| `BRACKET_AUTO_RECONCILE_INTERVAL_MS` | `60000` | `10000`–`3600000` | Delay between reconciliation sweeps (ms). |
| `BRACKET_AUTO_RECONCILE_BATCH_SIZE` | `5` | `1`–`25` | Maximum non-terminal bracket order lists inspected per sweep. |
| `BRACKET_AUTO_RECONCILE_TIMEOUT_MS` | `15000` | `1000`–`60000` | Per-sweep `AbortController` timeout budget (ms). |
| `BRACKET_AUTO_RECONCILE_STARTUP_JITTER_MS` | `5000` | `0`–`30000` | Maximum startup delay before the first sweep (`0` disables jitter). |
| `AUTO_TRADE_ENTRY_TTL_BARS` | `0` | `0`–`100` | Opt-in TTL in signal timeframe bars for unfilled `GTC` `BRACKET_LIMIT` auto-trade entries (`0` disables; requires `ENABLE_BRACKET_AUTO_RECONCILE=true`). |
| `AUTO_TRADE_ENTRY_TTL_MS` | `0` | `0`–`2592000000` | Opt-in TTL in milliseconds for unfilled `GTC` `BRACKET_LIMIT` auto-trade entries (`0` disables; overrides `AUTO_TRADE_ENTRY_TTL_BARS` when `> 0`; requires `ENABLE_BRACKET_AUTO_RECONCILE=true`). |

### Multi-Channel Notification Dispatch
- **Preview Redrive Isolation**: PR preview environments (including OpenClaw PR previews) automatically resolve `ENABLE_NOTIFICATION_REDRIVE` to `false` when sharing production Firestore — even if the base environment sets `true` — unless isolated test storage is configured via `FIRESTORE_EMULATOR_HOST`. On disabled previews, `/api/status` and `/api/capabilities` report `featureFlags.notificationRedrive: false` and `dependencies.notificationRedrive.status: "disabled"`, and no redrive sweeps or telemetry-sync timers run. Production workers are unchanged.
- **Redrive Idempotency Contract**: Every redrive dispatch threads a deterministic `idempotencyKey` of the form `redrive:<deadLetterId>:<channel>:<attemptNumber>` through `NotificationManager.sendToChannels`. The key is preserved on the redrive Firestore document (`lastIdempotencyKey`) and exposed on every `SendResult.idempotencyKey` so downstream subscribers can dedupe accidental replays even though Telegram has no `sendMessage` idempotency (CB-178). Alert-producing webhooks may also forward an explicit `idempotencyKey` field, which `parseNotificationRouting` validates (≤256 chars) and preserves on the dispatched alert payload.

Notifications are dispatched concurrently across enabled channels. For Discord, transient rate limits and server errors are retried according to `DISCORD_MAX_RETRIES` and bounded by `DISCORD_MAX_TOTAL_RETRY_WAIT_MS`. Long messages exceeding platform limits are automatically split into sequential chunks with preserved markdown formatting. See [Multi-Channel Alerts Guide](docs/notifications.md).

### AI Provider Routing & Grounding
When configuring AI providers, `MODEL_PROVIDER` accepts `gemini`, `azure`, `openrouter`, or `cloudflare`; `MODEL_PROVIDER=cloudflare` selects Cloudflare runtime routing, whereas `ENABLE_CLOUDFLARE_AIG` only exposes Cloudflare readiness in status/capabilities. Because the flag alone does not route traffic, `dependencies.cloudflareAig` reports `provider` and `routed` alongside `ready`: credentials present while another provider is selected yield `ready: false` and `status: "inactive"`, so an operator can never read `ready` as proof that requests traverse the gateway. Gemini Grounding provides web search citations and confidence scores for market alerts. `GEMINI_MODEL_NAME`, `GEMINI_MODEL_NAME_FALLBACK`, and `GROUNDING_MODEL_NAME` are non-secret model selectors supported by Firebase Remote Config. A published value takes precedence; its environment value is the fallback before the schema default. Remote values must be strings of at most 128 characters matching `[A-Za-z0-9][A-Za-z0-9._/-]*`. `pnpm run doctor` defers the primary Gemini model check when Remote Config can supply it, validates the selected provider's required credentials and configured HTTP URLs, and requires the Brave key when forced search is enabled. Runtime readiness validates the loaded models required by active search and generation paths and fails when the selected provider or forced search is misconfigured. API keys, provider routing, Brave endpoints, and the `FORCE_BRAVE_SEARCH` control remain environment-only. See [AI Grounding & Prompts](docs/ai-grounding.md) and [Environment Configuration](docs/environment-configuration.md).

### Sentiment Score Calibration

Enriched `sentiment_score` is scored against five fixed reference anchors (`0.90` multi-source major catalyst, `0.75` corroborated, `0.60` partial, `0.45` routine, `0.30` negligible) and the model must justify its choice in `sentiment_score_evidence`. Without a reference point the score saturated — 87.6% of production scores sat at or above 0.75, which made the field useless for ranking alerts or tuning thresholds.

Two guards keep that from silently returning:

- **Prompt anchors** — a Langfuse `alert-enrichment` prompt that has not been republished reports `promptProvenance.schemaDriftDetected: true` with the missing markers listed in `missingCalibrationGuidance`. That flag is the rollout signal, not a failure.
- **Saturation telemetry** — `enrichment.sentimentCalibration` in `GET /api/alerts/summary` reports `saturated` plus the rule that fired (`spread_collapse` when `p90 - p10` collapses, `top_band_concentration` when ≥75% of scores pile into the top band). Both rules are needed: the reported production failure had a `p90 - p10` of `0.15`, so a spread-only guard would have stayed silent. `insufficient_sample` and `no_samples` mean no verdict was declared rather than that the window is healthy. `rawScoreCapCount` reports how many alerts the zero-source cap rewrote, which is how you confirm the cap is live in the deployment you are querying.

A process-local window in `src/services/grounding/gemini.js` emits one structured warning per hour when it saturates; it is a fast early warning only, and a restart clears it. See [Stored Alerts](docs/alerts.md#sentiment-score-calibration) and [AI Grounding & Prompts](docs/ai-grounding.md#sentiment-score-calibration).

### News Monitoring Volume Throttling
The news monitor endpoint reports volume throttling status in its response payload:
```json
{
  "analyzed": 5,
  "alertsSent": 2,
  "throttled": 0,
  "errors": 0
}
```
- `throttled` - The number of symbols skipped during the execution sweep because the rate limit window was reached. See [News Monitoring Guide](docs/news-monitor.md).

### Inline Chart Attachments (opt-in)
`ENABLE_CHART_ATTACHMENTS=true` attaches a rendered chart PNG next to alert notifications so traders can see the setup without leaving chat. **Disabled by default**; with the flag off, delivery is unchanged.

- **Requirements** — a chart renders only when the alert carries `chartBars` (finite, OHLC-consistent `{open,high,low,close,volume}` bars) plus a `symbol`. Anything else falls through to text-only delivery. ≤5 bars render a 220×60 sparkline; ≥6 render a 600×400 candlestick chart with a volume strip and dashed entry/target/stop overlays.
- **No native dependency** — charts are encoded with a PNG writer over Node's built-in `zlib` plus a small raster canvas, so **nothing is added to `package.json`**. Note that `chartjs-node-canvas`, suggested in the original proposal, is a *native* binding requiring cairo/pango and would add a build step to the production image.
- **Channel support** — Telegram uses `sendPhoto` (1024-char caption; overflow becomes follow-up messages). WhatsApp uses GreenAPI `sendFileByUpload` with a **single attempt only**, since uploads have no idempotency key and a retry could duplicate the attachment. Discord webhooks accept only remote image URLs, so Discord always falls back to text and logs `chart attachment skipped: discord`.
- **Fail-open** — every failure mode (feature off, unusable data, render error, budget exceeded, upload rejection) logs a `console.warn` and delivers the unchanged text. A chart can never block or fail an alert.
- **Render budget** — `CHART_RENDER_TIMEOUT_MS` (default `5000`) is enforced by a cooperative deadline polled between bars, not only a timer, because a `setTimeout` cannot preempt synchronous drawing.
- **Cache** — buffers are cached by `(symbol, timeframe, rangeKey)` for `CHART_CACHE_TTL_SECONDS` (default `300`, bounded to 200 entries; `0` disables).
- **Status** — `/api/status` and `/api/capabilities` expose `featureFlags.chartAttachments` and `dependencies.chartRenderer` (`ready`, `lastErrorCategory`, render/cache/failure counters, `channels` map). Counters reset on process restart.

All three variables (`ENABLE_CHART_ATTACHMENTS`, `CHART_RENDER_TIMEOUT_MS`, `CHART_CACHE_TTL_SECONDS`) are Firebase Remote Config eligible.

### User-Defined Price Threshold Alerts

Users can create their own threshold alerts from Telegram (opt-in via `ENABLE_USER_PRICE_ALERTS=true`, disabled by default):

```
/alerta BTCUSDT < 60000      # notify when BTC drops below 60000
/alerta NASDAQ:NVDA >= 140   # notify when NVDA reaches 140
/alerta ETHUSDT mayor 3500   # natural-language operator
/alerta list                 # list this chat's active alerts
/alerta cancel <id>          # cancel an alert
```

Alerts are stored in the server-side-only `userPriceAlerts` Firestore collection (client access is denied by `firestore.rules`) and evaluated by a bounded background sweep. Key behavior:

- **Durable with a fail-open in-memory fallback.** When Firestore is unavailable the service runs from an in-process map; a durable write failure is reported to the user instead of silently acknowledging a lost alert.
- **Durable reads never fall back to the ephemeral mirror.** If a durable `list`/`get`/sweep read fails, the service reports the storage error instead of answering from the process-local map, which would tell a user their armed alerts had vanished and make them impossible to cancel.
- **Fires at most once.** The `armed → triggered` transition is claimed inside a Firestore transaction before the notification is dispatched, and the sweep is guarded by a distributed lease (`userPriceAlertLocks`), so overlapping sweeps or multiple replicas cannot double-notify.
- **A trigger is only consumed when it is actually delivered.** If no Telegram bot is available, the claim is rolled back and the alert returns to `armed` so a replica that can send still notifies the user. Delivery records `deliveryAttemptedAt` *before* the send and `deliveredAt` after it, and the re-arm requires the absence of both — so a lost delivery-marker write can never resurrect a notification the user already received.
- **A replica that cannot deliver never sweeps.** If the process has no Telegram bot (Telegram disabled, or a preview deployment), the sweep is deferred instead of claiming and re-arming the same alert on every cycle.
- **No starvation.** The sweep orders by document id and resumes after the last scanned id, so alerts beyond `USER_PRICE_ALERT_EVALUATION_BATCH_LIMIT` are still evaluated on later sweeps.
- **Bounded cost.** Prices are deduplicated per symbol and fetched with at most `USER_PRICE_ALERT_PRICE_FETCH_CONCURRENCY` concurrent provider calls.
- **Bounded state.** Each chat may hold at most `USER_PRICE_ALERT_MAX_PER_CHAT` armed alerts, they expire after `USER_PRICE_ALERT_RETENTION_DAYS`, and `/alerta` is rate-limited like the other expensive commands.
- **Forum topics.** A Telegram forum topic id of `0` (the chat's General topic) is preserved as an explicit destination rather than treated as "no topic".
- **Notification-only.** No exchange-key custody and no order placement; trading stays behind the operator-only Binance endpoint.

`GET /api/status` and `GET /api/capabilities` expose `featureFlags.userPriceAlerts` and a non-sensitive `dependencies.userPriceAlertWorker` block (role, running state, sweep counters, `lastError`, and `storageMode`). `ready` is only true when storage is `durable`; without Firestore the service reports `configured: false` / `status: "degraded"` so process-local alerts are never mistaken for durable ones.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ENABLE_USER_PRICE_ALERTS` | `false` | Master feature gate. Remote Config eligible. |
| `USER_PRICE_ALERT_WORKER_ROLE` | `web` | `web`, `worker`, or `disabled`. Must match the process source. |
| `USER_PRICE_ALERT_EVALUATION_INTERVAL_MS` | `60000` | Sweep cadence. Remote Config eligible. |
| `USER_PRICE_ALERT_EVALUATION_BATCH_LIMIT` | `50` | Armed alerts scanned per sweep. Remote Config eligible. |
| `USER_PRICE_ALERT_MAX_PER_CHAT` | `20` | Per-chat armed-alert quota. |
| `USER_PRICE_ALERT_RETENTION_DAYS` | `30` | Days before an armed alert expires. |
| `USER_PRICE_ALERT_LEASE_MS` | `120000` | Distributed sweep lease duration. |
| `USER_PRICE_ALERT_PRICE_FETCH_CONCURRENCY` | `3` | Concurrent price lookups per sweep. |

### Native UT Bot Alerts (#1567)

A disabled-by-default worker evaluates the UT Bot Alerts indicator (Pine v4, Key 1, 10-period Wilder ATR, standard candles) on **closed Binance Spot 4h candles** for a bounded allowlist and emits informational `UT Long` / `UT Short` notifications. It is independent of `/alerta`, the inbound TradingView webhook and the radar, and never reaches the order pipeline. Shadow mode is the default. Status is exposed as `featureFlags.utBotAlerts` and `dependencies.utBotAlertWorker` on `GET /api/status` / `GET /api/capabilities`. See [docs/ut-bot-alerts.md](docs/ut-bot-alerts.md) for flags, warm-up, status fields and rollback.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ENABLE_UT_BOT_ALERTS` | `false` | Master feature gate. Remote Config eligible. |
| `UT_BOT_MODE` | `shadow` | `shadow` (log only) or `delivery` (send notifications). Remote Config eligible. |
| `UT_BOT_SYMBOLS` | `BTCUSDT,ETHUSDT` | Bounded comma-separated Binance Spot symbol allowlist (max 25). Remote Config eligible. |
| `UT_BOT_POLL_INTERVAL_MS` | `300000` | Sweep cadence in ms (min `10000`, max `86400000`). Remote Config eligible. |
| `UT_BOT_WARMUP_CANDLES` | `200` | Closed 4h candles evaluated per sweep (min `12`, max `1000`). |
| `UT_BOT_WORKER_ROLE` | `web` | `web`, `worker`, or `disabled`. Must match the process source. |

### Async Job Backlog Depth & Operator Paging

A background probe reports durable async-job backlog depth on `GET /api/status` and `GET /api/capabilities` under `dependencies.jobExecutionQueue`, and pages `TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID` when non-terminal queued jobs accumulate while workers are stalled or offline. Broker readiness alone cannot distinguish a *ready but undrained* queue from a healthy one, which is why queue "ready" is reported alongside depth rather than instead of it.

`durableQueuedCount` is a **lower bound**: the probe scans at most `5` pages of `100` documents and sets `truncated` when it stops early, so it never overstates what it observed. `oldestQueuedAgeMs` is `null` when the backlog is empty **or** when the durable probe failed — a failed probe never clears an active alert or emits a false all-clear, because an indeterminate result is not evidence of recovery. `backlogMonitorEnabled` is `false` when the monitor is switched off, so disabled monitoring is never read as a healthy empty queue.

Paging is coordinated across web replicas via a bounded Firestore lease and shared incident state (`jobBacklogMonitorLocks/singleton`), so only the active lease holder (`backlogAlert.isLeaseHolder`) sends alerts and recovery notifications while every replica continues probing depth and converging `/api/status` and `/api/capabilities` on the shared latch state. Lease expiry is bounded (30s–3m) so a holder crashing mid-incident fails over to a surviving replica; because Telegram delivery is an external side effect without receiver idempotency keys, ambiguous post-send failures preserve at-least-once retry semantics rather than risking a silently lost page. All probing and paging is fail-open — it never blocks job intake or alert delivery — and each external probe is individually bounded so a half-open broker connection cannot silently stop backlog reporting for the process lifetime.

| Variable | Default | Bounds | Purpose |
| :--- | :--- | :--- | :--- |
| `JOB_BACKLOG_ALERT_THRESHOLD_MS` | `900000` | `1000`–`86400000` | Oldest-queued age that triggers an operator page. Remote Config eligible. |
| `JOB_BACKLOG_PAGE_COOLDOWN_MS` | `900000` | `1000`–`86400000` | Minimum gap between repeat pages, so a sustained stall cannot storm the operator. Remote Config eligible. |
| `JOB_BACKLOG_PROBE_INTERVAL_MS` | `60000` | `1000`–`3600000` | Background probe cadence. Remote Config eligible. |
| `JOB_BACKLOG_PROBE_TIMEOUT_MS` | `10000` | `1000`–`300000` | Per-dependency probe deadline. Environment-only. |
| `ENABLE_JOB_BACKLOG_MONITOR` | `true` | — | Master monitor gate. **Environment-only** — a process-startup gate, deliberately excluded from Remote Config. PR preview environments (including OpenClaw PR previews) automatically resolve it to `false` when sharing production Firestore unless `FIRESTORE_EMULATOR_HOST` is set; status reports `backlogMonitorEnabled: false` and `backlogMonitorRunning: false`. (`ENABLE_NEWS_MONITOR_SCHEDULER` applies the same preview override, reporting `featureFlags.newsMonitorScheduler: false` and `dependencies.newsMonitorScheduler.status: "disabled"`.) |

### Job Queue Mode & Broker Readiness

`JOB_EXECUTION_MODE` selects where async TradingView jobs execute:

| Mode | Behaviour |
| :--- | :--- |
| `local` (default) | Jobs run in-process on the web service. No broker required. |
| `render-worker` | Jobs are enqueued to BullMQ and executed by `worker.js`. Requires `REDIS_URL` **and** durable Firestore job storage. |
| `firestore-poller` | Jobs are claimed directly from Firestore without Redis. Requires durable job storage. |

The Render blueprint declares `firestore-poller` on both the web service and `cabros-crypto-bot-telegram-worker` (issue #710; PR previews stay in `local` mode), so durable job execution needs no Key Value broker. `render-worker` remains available by setting `JOB_EXECUTION_MODE=render-worker` on **both** services once `REDIS_URL` is provisioned — never flip only one service, or queued jobs will have no consumer.

`GET /api/status` and `GET /api/capabilities` report the queue under `dependencies.jobExecutionQueue`. A bounded, fail-open **broker readiness probe** runs at web startup when `JOB_EXECUTION_MODE=render-worker`, so `brokerReachable` is *proven* connectivity rather than the mere presence of a `REDIS_URL` string:

| `status` | Meaning | Operator action |
| :--- | :--- | :--- |
| `disabled` | Queue mode is off (`local`). | Nothing. |
| `misconfigured` | `render-worker` without `REDIS_URL`. | Set `REDIS_URL`. Job creation returns `503 JOB_QUEUE_UNAVAILABLE`. |
| `not_started` | No probe has run yet. **Not evidence of health.** | Re-check; a fresh process reports this until its probe settles. |
| `unreachable` | The probe ran and the broker did not answer in time. | Broker is down, misconfigured, or still provisioning. |
| `ready` | A probe has proven connectivity. | Cutover is validated. |

`configured` only string-checks `REDIS_URL`; do not read it as health. Read `status` / `brokerReachable` instead.

**Cutover runbook** (the `render-worker` switch is deliberately an operator step, not an automatic one):

1. Provision the Key Value broker — `render.yaml` declares `cabros-crypto-bot-telegram-queue` on a **paid** `starter` plan, so this requires billing approval.
2. Confirm the jobs worker is deployed: `cabros-crypto-bot-telegram-worker` (`JOB_EXECUTION_MODE=render-worker`).
3. Set `JOB_EXECUTION_MODE=render-worker` on the **web** service and redeploy it.
4. Verify before sending any job traffic:

```bash
curl -s -H "x-api-key: $WEBHOOK_API_KEY" \
  "$BASE_URL/api/capabilities" \
  | jq '{flag: .featureFlags.jobExecutionWorker, dep: .dependencies.jobExecutionQueue | {mode, status, brokerReachable}}'
# Expected: flag true, mode "render-worker", status "ready", brokerReachable true
```

If `status` is `unreachable`, roll the web service back to `local` first — in `render-worker` mode job creation fails closed with `503 JOB_QUEUE_UNAVAILABLE` while the broker is down.

| Variable | Default | Bounds | Purpose |
| :--- | :--- | :--- | :--- |
| `JOB_QUEUE_ATTEMPTS` | `5` | `1`–`20` | BullMQ delivery attempts per job. |
| `JOB_QUEUE_BACKOFF_MS` | `30000` | positive | Exponential backoff base between attempts. |
| `JOB_QUEUE_CONCURRENCY` | `1` | `1`–`20` | Jobs the worker processes in parallel. |
| `JOB_QUEUE_CLAIM_LEASE_MS` | `60000` | positive | Durable claim lease held by an executing worker. |
| `JOB_QUEUE_CONNECT_TIMEOUT_MS` | `5000` | positive | Broker connect timeout for the queue connection. |
| `JOB_QUEUE_PROBE_TIMEOUT_MS` | `5000` | `1`–`120000` | Startup readiness-probe deadline. Environment-only — a safety deadline, excluded from Firebase Remote Config. |

### Scanner Preset Destinations

Scanner presets can save multiple Telegram, WhatsApp, and Discord destinations. A new preset defaults to `mode: "inherit"`, which keeps the existing broadcast behavior. Set `mode: "preset"` with at least one destination to restrict delivery to the saved recipients; each channel accepts up to 20 validated destination values. Older presets without a mode keep their existing legacy routing.

```json
{
  "name": "Private BTC Watchlist",
  "mode": "preset",
  "destinations": {
    "telegramChatIds": ["-1001234567890"],
    "whatsappChatIds": ["56912345678@c.us"],
    "discordWebhookUrls": ["https://discord.com/api/webhooks/123456789012345678/example-token"]
  }
}
```

Manual runs and scheduled runs share the same routing rules. A manual run can override the saved destination for a channel with the existing `telegramChatId`, `whatsappChatId`, or `discordWebhookUrl` request field; `channels` filters the preset's configured destinations. If the filter matches no configured destination, the route returns `400 INVALID_REQUEST` before scanning or job creation. Set `runAsyncJob: true` on `POST /api/scanner-presets/:id/run` to submit through the existing market-scanner job path and receive `202 Accepted`; runs stay synchronous by default. If `dryRun` is true, the request returns its preview without submitting a job.

Preset API responses include configured Telegram and WhatsApp chat IDs, but omit Discord webhook URLs and tokens. `destinations.discordWebhookCount` reports the number of saved Discord webhooks.

`GET /api/status` and `/api/capabilities` report `featureFlags.presetBoundDestinations` and the non-sensitive `dependencies.presetBoundDestinations` capability. Destination values are not included in those status responses or in the async job acceptance response. The direct `/api/webhook/market-scanner-alert` endpoint continues using its request routing and does not read preset destinations.

### Per-Chat Recurring Subscriptions (`/subscribe`, `/subscriptions`, `/unsubscribe`)

Traders can self-serve recurring TradingView scanner or expanded analysis reports scoped to their own Telegram chat when `ENABLE_CHAT_SUBSCRIPTION_SCHEDULER=true`:

- `/subscribe scanner scans=top_gainers,top_losers exchange=BINANCE timeframe=4h interval=4h` — creates (or idempotently replays) a recurring scanner subscription.
- `/subscribe analysis symbols=BTCUSDT,ETHUSDT exchange=BINANCE timeframe=1D interval=24h` — creates a recurring expanded-analysis subscription.
- `/subscriptions` (or `/suscripciones`) — lists up to 50 active subscriptions for the current chat sorted by `nextRunAt` ascending.
- `/unsubscribe <id>` or `/unsubscribe --all` — cancels one subscription (by UUID or unique short prefix) or all subscriptions for the chat.

`CHAT_SUBSCRIPTION_MIN_INTERVAL_MS` (integer, default `3600000` / 60 minutes, bounds `60000`-`86400000`; environment-only burst-abuse guardrail) clamps intervals below the floor and logs a warning. `ENABLE_CHAT_SUBSCRIPTION_SCHEDULER` (default `false`) and `CHAT_SUBSCRIPTION_SCHEDULER_ROLE` (`web`, `worker`, or `disabled`, default `web`) remain environment-only process-startup and role gates. Admin/webhook callers can manage subscriptions via `GET /api/chat-subscriptions`, `POST /api/chat-subscriptions`, `DELETE /api/chat-subscriptions`, `DELETE /api/chat-subscriptions/:subscriptionId`, and `GET /api/chat-subscriptions/status`. Scheduled runs delegate to `jobService.createJob()` with `channels: ['telegram']` and `telegramChatId` so reports go only to the subscribing chat.

| Remote Config parameter | Environment/default fallback | Bounds | Purpose |
| --- | --- | --- | --- |
| `CHAT_SUBSCRIPTION_SCHEDULER_INTERVAL_MS` | `60000` | integer `1000`-`3600000` | Background sweep cadence in milliseconds for due per-chat subscriptions. |
| `CHAT_SUBSCRIPTION_SCHEDULER_BATCH_LIMIT` | `25` | integer `1`-`100` | Maximum due chat subscriptions processed per scheduler sweep. |
| `CHAT_SUBSCRIPTION_SCHEDULER_LEASE_MS` | `120000` | integer `10000`-`600000` | Distributed Firestore lease duration in milliseconds across web/worker replicas. |

### Signal Outcome Single-Evaluator Guarantee

`ENABLE_SIGNAL_OUTCOME_TRACKING=true` is enabled in production. It gates three things at once — recording signals on the alert path, the evaluation sweep, and the whole `/api/outcomes` surface — so it is pinned in `render.yaml` rather than left to the Render dashboard, where an operator reading the repo could not tell which process was actually enabled.

The production topology names **two** candidate evaluators: the web service (`SIGNAL_OUTCOME_WORKER_ROLE=web`) and the paid dedicated worker `cabros-crypto-bot-signal-outcome-worker` (`SIGNAL_OUTCOME_WORKER_ROLE=worker`). `startWorker()` only compares a process's own role, so role gating alone does not stop both from sweeping. `SignalOutcomeService` therefore claims the sweep with a Firestore lease in `signalOutcomeLocks`:

- **One evaluator wins.** The replica that loses the claim skips with `reason: "lease-held"` and issues **no** market-data calls, so a pending signal is never priced and written twice — which would double Binance / Gemini / Twelve Data quota spend. Ownership is re-checked while the sweep runs, and a renewal that proves the lease was taken over mid-sweep **halts** the sweep before the next document. An expired lease is taken over rather than skipped forever.

#### Incremental Outcome Change Feed (`GET /api/outcomes/changes`)

- **Feature gate & auth**: Gated by `ENABLE_SIGNAL_OUTCOME_TRACKING=true` (`403 FEATURE_DISABLED` when disabled). Accepts either `admin.viewer` credentials or the optional dedicated read-only `OUTCOME_CHANGES_API_KEY` in `x-api-key` (strictly scoped to `GET /api/outcomes/changes` and rejected on trading, replay, webhook, and general admin routes).
- **Cursor resumption & retention**: Returns chronological terminal transitions (`evaluated` / `unavailable` for `1h`, `4h`, `1D`, `1W`) with an opaque `nextCursor` and `hasMore` flag. Cursors older than `SIGNAL_OUTCOME_RETENTION_DAYS` return `410 CURSOR_EXPIRED`, signaling callers to reset their cursor and resume from the current retention window.
- **Empty pages may advance the cursor**: A filtered scan that finds no matching event still advances `nextCursor` past the non-matching records it safely inspected, so repeat polls do no re-read the same tail. The cursor never moves past the first matching event that was not returned (the `hasMore` lookahead), which arrives on the next poll. Consumers should always save `nextCursor` after they have successfully processed a page — including an empty one — so a restart resumes from the last inspected record rather than replaying a traversed tail.
- **Polling example**: See [`docs/examples/outcome-changes-poller.mjs`](docs/examples/outcome-changes-poller.mjs) for a reference consumer loop using `OUTCOME_CHANGES_API_KEY` and `nextCursor`.

#### Resumable Watchlist Feed (`GET /api/watchlist/feed`, issue #1599)

- **Feature gate & auth**: Gated by `ENABLE_WATCHLIST_FEED=true` (Remote Config eligible; `403 FEATURE_DISABLED` when disabled). Accepts `admin.viewer` credentials or the dedicated read-only `WATCHLIST_FEED_API_KEY` in `x-api-key`, strictly scoped to this route and server-enforced to the `WATCHLIST_FEED_SYMBOLS` allowlist (environment-only scope; an out-of-scope `symbols` request returns `403 SYMBOL_SCOPE_VIOLATION`). The key stays isolated from `OUTCOME_CHANGES_API_KEY`. Chat ids, balances, and raw payloads are never returned.
- **Sources**: Confirmed native UT Bot closes (delivery mode only; shadow is excluded, UT Long/UT Short stay informational) and accepted, normalized directional webhook signals. Shadow, replay, test/canary, and dry-run traffic is excluded, and each occurrence is tracked once independent of notification fan-out, so two destinations never duplicate a feed event.
- **Cursor semantics & checkpoint scoping**: Without a cursor (or with `reset=true`) the response is a fresh snapshot of active signals only (`mode: "snapshot"`). With `nextCursor` it resumes in durable publication order (`mode: "resume"`), including late inserts, timestamp ties, and `superseded`/`expired` occurrences. Empty resume pages preserve the cursor, and filtered scans may advance `nextCursor` past inspected non-matching records — always save `nextCursor` after processing a page. Because cursors encode a publication position rather than a subscription or server identity, clients must scope persisted checkpoints to the canonical backend URL and canonical effective symbol set (`version: 2` checkpoint in the example poller) and never reuse a cursor across backends or symbol changes. When a scoped client omits `symbols`, compare the echoed `symbols` array in each `200` response against the previously persisted effective scope; if it differs, discard the stale resume page and re-request with `reset=true` (omitting `cursor`). Cursors older than `WATCHLIST_FEED_RETENTION_DAYS` (default 30) return `410 CURSOR_EXPIRED`; reset by omitting the cursor or passing `reset=true`. An opposite confirmed close supersedes only the same strategy + venue + symbol + timeframe.
- **Polling example**: See [`docs/examples/watchlist-feed-poller.mjs`](docs/examples/watchlist-feed-poller.mjs) for a Dot/Navi-style loop that checkpoints canonical backend URL, requested symbols, and echoed effective symbols without storing API secrets, resets deterministically on legacy/changed scopes or `WATCHLIST_FEED_RESET=true`, and stays silent on unchanged polls.
- **The lease fails open.** If Firestore is unavailable or the lease write cannot be attempted, the sweep proceeds exactly as before. A lock-service blip must never be able to silently stop outcome evaluation. Only *proven* ownership loss stops a sweep.
- **It is observable.** `dependencies.signalOutcomeWorker` reports `leaseMs`, `lastRunLeaseHeld` and `leaseHeldSkipCount`, so `leaseHeldSkipCount` climbing on one replica while the other reports `lastRunEvaluatedCount` growth identifies the active evaluator without guessing from the dashboard. Both counters are also rendered on the `/admin` Status explorer card.

Verify the rollout on the deployed service rather than trusting the flag:

```bash
curl -s -H "x-api-key: $WEBHOOK_API_KEY" \
  https://cabros-crypto-bot-telegram.onrender.com/api/capabilities \
  | jq '{flag: .featureFlags.signalOutcomeTracking,
         enabled: .dependencies.signalOutcomeWorker.enabled,
         role: .dependencies.signalOutcomeWorker.role,
         running: .dependencies.signalOutcomeWorker.running,
         lastRunAt: .dependencies.signalOutcomeWorker.lastRunAt,
         leaseHeldSkips: .dependencies.signalOutcomeWorker.leaseHeldSkipCount}'
```

`lastRunAt` advancing with a non-zero `lastRunEvaluatedCount` is the evidence that the sweep actually ran. The flag alone proves nothing: it reports what was configured, not what executed.

`GET /api/outcomes/calibration` also needs two `tradingSignalOutcomes` composite indexes when its capped recent sample needs source-specific recovery: `source ASC, receivedAt DESC` and `source ASC, confidenceScoreOrigin ASC, receivedAt DESC`. Deploy them with `firebase deploy --only firestore:indexes --project <project-id>` and wait for both to reach `READY` in Firebase Console before deploying the application change; recovery returns `503 STORAGE_UNAVAILABLE` while a required index is unavailable. See [Signal Outcomes](docs/signal-outcomes.md#get-apioutcomescalibration).

| Variable | Default | Bounds | Purpose |
| :--- | :--- | :--- | :--- |
| `ENABLE_SIGNAL_OUTCOME_TRACKING` | `false` | — | Master gate for recording, sweeping, `/api/outcomes*` (including `/leaderboard`), Telegram `/top`, and `featureFlags.outcomesLeaderboard`. Environment-only. |
| `ENABLE_TELEGRAM_REACTION_AGGREGATION` | `false` | — | Aggregate Telegram message reactions into signal quality scores. |
| `SIGNAL_OUTCOME_WORKER_ROLE` | `web` | `web`/`worker`/`disabled` | Which entrypoint may start the sweep. Environment-only. |
| `SIGNAL_OUTCOME_EVALUATION_LEASE_MS` | `120000` | `10000`–`600000` | Distributed sweep lease duration. Environment-only. |

### Watchlist Decision Explanations (#1600)

`POST /api/watchlist/decisions` explains, per supplied normalized signal (for example from the #1599 watchlist feed), whether the setup warrants **entry review**, **exit review**, or **waiting**. It is read-only and advisory: no order, reservation, cooldown, persistence, or message side effects, and the endpoint only ever explains signals the caller supplies — it never invents levels or holdings.

- **Evidence per signal.** Each decision carries the signal identity, evidence timestamps (`detectedAt`, `expiresAt`, `quoteObservedAt`, `evaluatedAt`), price movement since detection, trigger/invalidation/target with their sources, and matching historical sample size, horizon, and net expectancy when supported (at least 10 matching R-bearing samples — outcomes carrying an R multiple; sparse or missing history stays explicit with `expectancyR: null`). Quote metadata distinguishes verified provider observation time (`quote.observedAt`, ISO-8601 UTC; `null` when missing, invalid, timezone-naive, or when only receipt time is available such as successful Binance quotes) from the raw provider string (`quote.observedAtRaw`), service receipt time (`quote.fetchedAt`), timestamp provenance (`quote.timestampSource`: `provider`, `receipt`, or `unknown`), and optional provider market status (`quote.isMarketOpen`). `levelsProvenance` distinguishes `observed` levels (`tradingview-mcp`, `gemini-grounding`) from `provisional` ones (`derived-quote`, `fallback-trade-plan`); anything else is `unknown`. Historical expectancy is descriptive only and is not presented as a forecast.
- **Freshness and blocking reasons.** Expired signals, signals detected more than 24 hours ago, unavailable quotes (`QUOTE_UNAVAILABLE`), quotes older than 5 minutes (`STALE_QUOTE`), untrusted quote timestamps (`QUOTE_TIME_UNTRUSTED` — when `timestampSource` is `unknown` because the observation time is missing, invalid, or timezone-naive, or when the timestamp used for freshness validation is more than 60 seconds in the future), missing/invalid levels, opposite-side conflicts on the same exchange/symbol/timeframe, prices that already crossed invalidation or reached the target, and supported negative expectancy all force `wait` with machine-readable `reasons[].code` values. Freshness checks use `quote.observedAt` when `timestampSource` is `provider` and `quote.fetchedAt` when `timestampSource` is `receipt`. Provider failures degrade per symbol (`partial: true`) instead of failing the whole shortlist; provider calls are deduped and bounded to at most 20 signals with one quote per venue/symbol, one history lookup per matching key, and one account read per request.
- **Account scope.** Market-only mode (the default, admin-viewer scope) never consults or infers Spot holdings, so a bearish signal there is always `wait` (`ACCOUNT_STATE_UNKNOWN`). `accountMode: true` additionally requires Binance trading access — `BINANCE_TRADING_API_KEY` when configured, mirroring the balances endpoint — and distinguishes available (`free`) inventory from locked inventory and ledger discrepancies. A `SELL` only becomes `exit-review` when available base-asset inventory is proven with no ledger discrepancy; zero holdings wait as `NO_HOLDINGS`, locked-only as `INSUFFICIENT_AVAILABLE_INVENTORY`, and missing account access stays `unknown`. Paper holdings are never substituted and a short order is never inferred.
- **Ordering and stable revision.** The shortlist is ordered exit-review first, then entry-review, then wait; within a group by supported expectancy, sample size, recency, then `signalId`. Only evidence for the requested `horizon` (default `1D`) is compared. Each decision carries a `decisionRevision` hash over material facts with price movement quantized into 0.5% bands, so identical reads — and reads differing only by insignificant quote noise — produce the same revision for scheduled readers to suppress repeats.

```bash
curl -s -X POST -H "x-api-key: $WEBHOOK_API_KEY" -H 'Content-Type: application/json' \
  -d '{"signals":[{"signalId":"sig-1","exchange":"BINANCE","symbol":"BTCUSDT","timeframe":"4h","side":"BUY","detectedAt":"2026-09-01T11:00:00.000Z","referencePrice":100,"triggerPrice":100,"invalidationLevel":95,"targetLevel":110,"levelsSource":"tradingview-mcp"}]}' \
  https://cabros-crypto-bot-telegram.onrender.com/api/watchlist/decisions
```

No new environment variable was added: the freshness/sample thresholds are fixed safety constants in `src/services/watchlist/WatchlistDecisionService.js`, and account access reuses the existing Binance trading gate.
### Signal Outcome Daily Rollups and Trend (#749)

`GET /api/outcomes/trend` queries pre-aggregated daily outcome cohorts over a time range (default 30 days, max 180 days). Daily snapshots are computed and finalized by `SignalOutcomeDailyRollupService` following cohort maturity windows (`1h`, `4h`, `1D`, `1W`) and stored in the `tradingSignalOutcomesDaily` Firestore collection.

| Remote Config parameter | Environment/default fallback | Bounds | Purpose |
| --- | --- | --- | --- |
| `SIGNAL_OUTCOME_ROLLUP_ENABLED` | `true` | boolean | Opt-in runtime gate for computing daily signal outcome rollups during scheduled evaluation sweeps. |
| `ENABLE_OUTCOMES_LEADERBOARD` | `true` | boolean | Runtime kill-switch for `GET /api/outcomes/leaderboard`, Telegram `/top`, and `featureFlags.outcomesLeaderboard` (still requires `ENABLE_SIGNAL_OUTCOME_TRACKING=true`). |
| `SIGNAL_OUTCOME_ROLLUP_TTL_DAYS` | `180` | integer `30`–`365` | Retention policy in days for `tradingSignalOutcomesDaily` documents before Firestore native TTL deletion. |

Both settings are non-secret runtime tuning parameters supported by Firebase Remote Config. Fresh published values override environment/default values.

### Langfuse Dynamic Prompt Readiness

`ENABLE_LANGFUSE_PROMPTS=true` is enabled in production by `render.yaml` on the web service and on the jobs worker (which starts the news-monitor and alert schedulers and therefore resolves the same prompts). Previews keep it off, so a throwaway PR deploy cannot publish traces against the production Langfuse project or spend its quota. The credentials are `sync: false` and must be set in the Render dashboard for each service.

Setting the flag is **necessary but not sufficient**. `PromptService` **fails open to the local prompt file** on any remote failure, which is what keeps alert delivery alive — and it also means a deployment where every alert silently resolves locally looks exactly like a healthy one. `dependencies.langfuse.configured` reflects credential *shape* only; a typo'd, revoked, or wrong-project key passes it. So `ready` requires an observed successful prompt resolution instead:

| `status` | Meaning |
| :--- | :--- |
| `disabled` | `ENABLE_LANGFUSE_PROMPTS` is not `true`. Local prompts are the configured intent, not a fallback. |
| `misconfigured` | Enabled, but a Langfuse credential is missing or blank. |
| `unverified` | Configured, but no prompt has resolved yet. Not a failure — and not health. |
| `ready` | At least one managed prompt has actually resolved from Langfuse. |
| `degraded` | A resolution failed and the local file was used instead. `lastErrorReason` names the class. |

`lastErrorReason` is a **closed enum** (`langfuse_not_configured`, `langfuse_client_unavailable`, `langfuse_auth_failed`, `langfuse_prompt_not_found`, `langfuse_timeout`, `langfuse_invalid_response`, `langfuse_unavailable`) because a Langfuse error body can embed the project id, base URL, and API key; an unrecognized failure collapses to `langfuse_unavailable` and raw provider text never reaches the response. Only the `LANGFUSE_BASE_URL` **host** is reported, never the credentials.

Three counters answer the question the flag cannot:

- **`localFallbackCount`** — how many resolutions used the local file *while the gate was on*. It is always `0` while the gate is off. This is the number that proves the enablement is actually doing something; `localFallbackByPrompt` shows which prompts are behind.
- **`byPrompt[].langfuse` / `.local` / `.lastVersion`** — per-prompt provenance, so a *partial* rollout is visible and you can see which Langfuse prompt version an alert actually used.
- **`consecutiveFailures`** — cleared by the next success, so publishing the missing label mid-incident self-heals without a restart.

Unlike equity market data, this feature **does** have a bounded startup probe (5s, `unref`'d, fail-open, non-blocking) that resolves every registered prompt once. Without it an idle deployment would stay `unverified` indefinitely and could not distinguish working prompts from the dominant failure mode of this enablement: valid credentials paired with a `production` label that was never published, so every fetch 404s and every alert falls back to the local file forever.

Verify the rollout on the deployed service rather than trusting the flag:

```bash
curl -s -H "x-api-key: $WEBHOOK_API_KEY" \
  https://cabros-crypto-bot-telegram.onrender.com/api/capabilities \
  | jq '{flag: .featureFlags.langfusePrompts,
         dep: .dependencies.langfuse | {status, ready, label, promptsSucceeded,
                                         localFallbackCount, lastErrorReason,
                                         fallingBack: .localFallbackByPrompt}}'
```

`status: "ready"` with a non-zero `promptsSucceeded` and an empty `fallingBack` map is the evidence the managed prompts are live. `status: "unverified"` right after a deploy is expected until the probe settles.

**`schemaDrift` is a rollout signal, not a failure.** A Langfuse `alert-enrichment` prompt that has not been republished after a local-fallback contract change (for example the #1031 reference anchors or the #1254 setup evidence and omission rubric) is reported under `dependencies.langfuse.schemaDrift` with the missing markers listed. Use the [`langfuse-prompt-sync`](.agents/skills/langfuse-prompt-sync/SKILL.md) skill to publish. `promptProvenance` on each stored enriched alert carries the same signal per record.

Issue #750 adds `dependencies.promptLifecycle`: the last 24 hours of distinct drifted prompt-name/version transitions, loaded from Firestore across restarts. Drift emits a `prompt-drift` Sentry event and never supplies risk fields to signal-outcome analytics. `PROMPT_FALLBACK_ON_DRIFT=true` serves the local alert-enrichment prompt when drift is detected (default `false`; Firebase Remote Config eligible). The Firestore `promptDriftEvents.expiresAt` TTL is 30 days; deploy `firestore.indexes.json` to enable cleanup. Moving the Langfuse production label to a known-good version rolls back a remote prompt.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ENABLE_LANGFUSE_PROMPTS` | `false` (`render.yaml`: `true` on web + jobs worker) | Master gate for Langfuse prompt resolution. Environment-only — a process-startup gate. |
| `PROMPT_FALLBACK_ON_DRIFT` | `false` | Boolean. Serve the local alert-enrichment prompt when Langfuse schema drift is detected; an active Firebase Remote Config value overrides the environment value. |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | — | Project credentials. **Secrets**: Render dashboard only, never a checked-in file. |
| `LANGFUSE_BASE_URL` | `https://cloud.langfuse.com` | Region or self-hosted host. Environment-only — an external destination. |
| `LANGFUSE_PROMPT_LABEL` | `production` in prod-like envs, `latest` elsewhere | Which label to fetch. Environment-only. |
| `LANGFUSE_PROMPT_CACHE_TTL_SECONDS` | `0` for `latest`, `60` otherwise (`render.yaml` pins `300`) | Langfuse SDK prompt cache TTL. Environment-only. |

The five Langfuse connection settings are **environment-only** for Remote Config parity: credentials are secrets, `LANGFUSE_BASE_URL` is an external destination, and the gate and label are resolved once at startup. `PROMPT_FALLBACK_ON_DRIFT` is a separate, non-secret runtime setting eligible for Remote Config.

### External API Circuit Breakers (#610)

Gemini grounding, Twelve Data equity data, and TradingView MCP each expose their process-local breaker in `/api/status` and `/api/capabilities` under `dependencies.<provider>.circuitBreaker`. The snapshot includes state, consecutive failures, open/state-change timestamps, failure threshold, and cooldown. `closed` allows requests, `open` fails fast, and `half-open` admits one recovery probe; success closes the breaker and a failed probe reopens it. The state resets on process restart.

The breaker counts provider-wide timeouts, network errors, rate limits, and server failures. Twelve Data 400/404 symbol rejections and empty-data results do not count as provider outages. Gemini query derivation falls back to the raw alert while its breaker is unavailable; TradingView MCP retains its existing operator paging behavior.

| Setting | Type and bounds | Default | Description |
| --- | --- | ---: | --- |
| `CIRCUIT_BREAKER_THRESHOLD` | integer, 1–100 | `5` | Consecutive failures before Gemini and Twelve Data breakers open; explicit TradingView fallback when no provider-specific value is set. |
| `CIRCUIT_BREAKER_COOLDOWN_MS` | integer, 1,000–86,400,000 | `60000` | Open duration before the half-open probe for Gemini and Twelve Data; explicit TradingView fallback when no provider-specific value is set. |
| `TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD` | integer, 1–100 | `5` | TradingView-specific failure threshold; takes precedence over the generic threshold. |
| `TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS` | integer, 1,000–86,400,000 | `600000` | TradingView-specific cooldown; preserves the 10-minute default and takes precedence over the generic cooldown. |

TradingView resolves an explicit provider-specific Remote Config value first, then its provider-specific environment value, then an explicitly configured generic Remote Config value, then the generic environment value, and finally its provider-specific default. A Remote Config value takes precedence over the environment value for the same setting. The Firebase template uses the in-app defaults so an unconfigured provider-specific default does not mask an explicit generic setting.

### Equity Market Data Readiness

`ENABLE_EQUITY_MARKET_DATA=true` plus `EQUITY_MARKET_DATA_PROVIDER=twelve-data` and `TWELVE_DATA_API_KEY` enables equity outcome evaluation for `BATS`, `NASDAQ`, `NYSE`, `AMEX`, `NYSE ARCA`, `FX_IDC`, and `SPCFD` signals. Setting those variables is **necessary but not sufficient**, so `/api/status` will not report the feature as working on the strength of the key alone.

`dependencies.equityMarketData.configured` reflects credential *shape* — gate on, provider selected, key non-empty. A typo'd, revoked, quota-exhausted, or wrong-plan key passes that check, which is why `ready` requires an observed successful provider call instead:

| `status` | Meaning |
| :--- | :--- |
| `disabled` | `ENABLE_EQUITY_MARKET_DATA` is not `true`. |
| `misconfigured` | Enabled, but the provider or API key is missing. |
| `unverified` | Configured, but no provider call has succeeded yet. Not a failure — and not health. |
| `ready` | A provider call has actually succeeded. |
| `degraded` | The provider rejected a call; `lastErrorReason` names the class. |

`readiness`, the `requestsAttempted`/`requestsSucceeded`/`requestsFailed`/`consecutiveFailures` counters, and the `lastSuccessAt`/`lastFailureAt` timestamps expose the observed window, which is process-local and resets on restart — so `unverified` is the normal state right after every deploy. There is deliberately no startup probe: it would burn provider quota on every restart purely to manufacture a green checkmark. See [Environment Configuration](docs/environment-configuration.md#verifying-equity-market-data-is-actually-working).

### Durable Webhook Idempotency
`ENABLE_FIRESTORE_IDEMPOTENCY=true` is enabled in production, so TradingView replays are suppressed across process restarts and replicas instead of re-delivering alerts and re-paying MCP/Gemini budget. Reservations and cached responses live in the server-side-only `idempotency_keys` collection under a SHA-256 hash of the key — the raw caller key is never stored or logged — and each reservation carries a `claimToken` so a late completion cannot overwrite a newer owner's record.

Setting the variable is **necessary but not sufficient**, because this layer is fail-open: every Firestore error is swallowed and the request continues with in-memory idempotency. A deployment that cannot reach Firestore therefore behaves exactly as it did before the flag existed, so `dependencies.idempotencyStorage` reports observed work rather than credential shape:

| `status` | Meaning |
| :--- | :--- |
| `disabled` | `ENABLE_FIRESTORE_IDEMPOTENCY` is not `true`. |
| `misconfigured` | Enabled, but Firestore credentials are absent or unreadable. |
| `unverified` | Configured, but no durable operation has succeeded yet. Not a failure — and not health. It is the normal state right after every deploy. |
| `ready` | A durable reservation has actually been persisted. |
| `degraded` | Falling back to in-memory idempotency. `lastErrorReason` names the class. |

`mode`/`backend` keep reporting configured *intent* (`durable`/`firestore`) so the target stays visible while broken, and `failOpen` is always `true`: a degraded deployment still delivers alerts, it just cannot suppress a duplicate after a restart or across replicas. `consecutiveFailures` clears on the next success, so a transient outage self-heals without a restart. Counters are process-local and a status read never counts as a durable attempt.

`expiresAt` on each document is only honoured once Firestore's TTL policy exists, so run `bash ops/configure-operational-collection-retention.sh` once per Firebase project; until then the collection grows without bound. Rollback is `false` plus a redeploy — no code change. See [Environment Configuration](docs/environment-configuration.md#verifying-idempotency-storage-is-actually-durable).

### Firebase Admin Auth Readiness
`ENABLE_FIREBASE_ADMIN_AUTH=true` lets the `/admin` console authenticate with Firebase ID tokens instead of pasting `WEBHOOK_API_KEY` into the browser. `admin.viewer` authorizes reads, `admin.operator` authorizes mutations, and `verifyIdToken(token, true)` fails closed for expired, revoked, disabled, malformed, or wrong-project tokens. Webhook paths are unaffected and still require the API key.

`GET /api/status` and `GET /api/capabilities` expose `featureFlags.firebaseAdminAuth` (the gate) and a non-sensitive `dependencies.adminAuth` block built by `getAdminAuthStatus()`. `verifierConfigured` reports credential **shape** only — the server holds something it *could* verify with — so `ready` is deliberately **not** derived from it. `ready` requires an observed successful `verifyIdToken()`:

| `status` | Meaning |
| :--- | :--- |
| `disabled` | `ENABLE_FIREBASE_ADMIN_AUTH` is not `true`. |
| `misconfigured` | Enabled, but the server has no verifier credentials. |
| `unverified` | Configured, but no token has verified yet. Not a failure — and not health. It is the normal state right after every deploy. |
| `ready` | A Firebase ID token has actually verified. |
| `degraded` | Defensive, not routine: credential shape is complete but the Firebase Admin SDK could not produce an Auth instance (`ADMIN_AUTH_UNAVAILABLE`). An access decision still fails closed. |

`degraded` is ranked **below** `misconfigured`, so it can only surface while `verifierConfigured` is `true`. A deployment that simply has no verifier credentials reports `misconfigured`, never `degraded`, and never inflates `verifierUnavailableCount` in a state that hides it: the absent-credential case is a configuration verdict, not an outage.

**A rejected bearer token is never recorded.** Expired, revoked, wrong-project and random-garbage tokens are indistinguishable to `verifyIdToken()`, so counting them would let any unauthenticated caller flip the dependency to `degraded` with a single request — turning a monitoring surface into a one-request DoS. Only a verifier that cannot be *reached* degrades the block. A verified token **without** an admin role counts as a success, because the token verified and the role decision is an authorization outcome, not a dependency fault.

`getAdminAuthStatus()` is booleans and counters only — the Firebase Web config stays behind `/admin/auth-config` and is never echoed into a status payload, and `/api/public/status` uses an explicit three-dependency allow-list that does not include this block. Counters are process-local and reset on restart, so `unverified` after a deploy is expected. See [API Reference](docs/api-reference.md#get-apistatus).

### Admin Console Localization

The `/admin` console supports both English (`en`, default) and Spanish (`es`) to match the bot's primary user language. Operators can switch language via the `<select id="admin-lang">` control in the brand lockup, the `?lang=es` / `?lang=en` URL parameter, or `localStorage.admin_lang`. Spanish localization covers section titles, action controls, empty/error states, status row labels (`ready`, `degraded`, `unconfigured`, `disabled`, `misconfigured`), and query filter forms, while updating `<html lang>`. See [API Reference](docs/api-reference.md#firebase-hosting-for-admin-console).

The Alerts view includes an operator-only alert preview. `Render preview` calls `POST /api/admin/test-alert` with `dryRun: true` and `testMode: true` to show the marked Telegram MarkdownV2, WhatsApp text, and Discord content payloads without delivery or alert storage. Discord payloads reflect the 2,000-character delivery chunks. Potentially invalid Telegram markup lines are flagged. `Send test` requires an explicit test destination for every selected channel and confirmation, sends a `[TEST]` message through those channels, and skips alert storage; the existing live-send rate limits still apply. Firebase-signed-in operators can restore their last five message drafts from local browser storage, keyed by Firebase UID. Destination overrides and credentials are not stored there.

### Durable News-Monitor Analysis Records

News and scanner defaults can be tuned with a fresh published Firebase Remote Config value. Explicit request symbols/exchanges still win. The checked-in template uses `useInAppDefault: true` for these four keys, preserving deployment settings until an operator publishes an override.

| Parameter | Application fallback | Runtime behavior |
| --- | --- | --- |
| `NEWS_SYMBOLS_CRYPTO` | Environment value or empty list | Comma-separated crypto defaults for news webhook and scheduler; a published empty string clears them. |
| `NEWS_SYMBOLS_STOCKS` | Environment value or empty list | Comma-separated stock defaults for news webhook and scheduler; a published empty string clears them. |
| `MARKET_SCANNER_DEFAULT_EXCHANGE` | Environment value or `BINANCE` | Any non-empty TradingView exchange; applies to scanner requests and new presets, normalized to uppercase. Existing saved presets keep their exchange. |
| `MARKET_SCANNER_TIMEOUT_MS` | Environment value or `90000` | Published values must be integers `1000`–`120000` ms; invalid or stale overrides fall back to existing environment parsing. |

`ENABLE_NEWS_MONITOR`, `ENABLE_NEWS_MONITOR_TEST_MODE`, and `SCANNER_PRESET_SCHEDULER_WORKER_ROLE` remain environment-only startup/test/worker gates. Publishing this template does not enable news monitoring or start another worker.

`ENABLE_FIRESTORE_NEWS_ANALYSIS=true` is enabled in production by `render.yaml` on the **web service only** (previews off), so every analyzed symbol is recorded in the `news_analysis` collection and `GET /api/news-monitor/analyses` and `GET /api/news-monitor/summary` have an audit trail to read. Previews stay off because a PR preview shares the production Firestore project.

Setting the flag is **necessary but not sufficient**. Every Firestore error in this service is swallowed so news alert delivery is never blocked, which means a deployment that cannot reach Firestore behaves exactly as it did before the flag existed. `dependencies.newsAnalysisStorage` therefore reports observed work rather than credential shape:

| `status` | Meaning |
| :--- | :--- |
| `disabled` | `ENABLE_FIRESTORE_NEWS_ANALYSIS` is not `true`. |
| `misconfigured` | Enabled, but Firestore credentials are absent or refused (for example an inline `authorized_user` document, which #1128 refuses rather than silently authenticating as something else). |
| `unverified` | Configured, but no analysis has been recorded or read yet. Not a failure — and not health. It is the normal state right after every deploy. |
| `ready` | A durable write or read has actually succeeded. |
| `degraded` | A durable operation failed and nothing has answered since. `lastErrorReason` names the class and `lastMissingIndex` flags a rejected query. |

`mode`/`backend` keep reporting configured **intent** (`durable`/`firestore`) even after a failure, because `memory` would read as the flag being off. `failOpen` is always `true`: a `degraded` verdict still delivers news alerts, it just stops recording them. Counters are process-local and reset on restart.

Verify the rollout on the deployed service rather than trusting the flag:

```bash
curl -s -H "x-api-key: $WEBHOOK_API_KEY" https://<host>/api/capabilities \
  | jq '{flag: .featureFlags.firestoreNewsAnalysis,
         dep: .dependencies.newsAnalysisStorage | {status, ready, mode, backend,
                                                  operationsSucceeded, lastErrorReason,
                                                  lastMissingIndex}}'
```

`operationsSucceeded` climbing with a non-zero count is the evidence that analysis records are actually landing. The flag alone proves nothing: it reports what was configured.

**Two deployment prerequisites are not code steps.** A merged change is not a working feature until both are done:

1. **Deploy the composite indexes.** `firestore.indexes.json` declares three `news_analysis` composites (`{symbol, createdAt}`, `{eventCategory, createdAt}`, `{symbol, eventCategory, createdAt}`) because Firestore never merges single-field indexes, so an equality filter plus a sort on `createdAt` needs an explicit composite. Run `firebase deploy --only firestore:indexes`; indexes build asynchronously and the query is rejected until the build reaches `READY`. A rejection surfaces as `503 STORAGE_UNAVAILABLE` with `lastMissingIndex: true` — **neither the unit suite (the Firestore double makes `orderBy` a no-op) nor the emulator (which auto-creates indexes) can catch a missing declaration**, so it is asserted at the source level in `tests/unit/news-analysis-storage.test.js`.
2. **Enable TTL deletion.** `expiresAt` is only honoured once the policy exists, and TTL deletion is eventually consistent and only removes already-expired documents. Run `bash ops/configure-operational-collection-retention.sh` once per project, otherwise the collection grows without bound.

**The gate is environment-only, and that is deliberate.** It is deliberately absent from `firebase-remote-config-template.json`. A template parameter's `defaultValue` is reported by the Admin SDK with source `remote`, so a published `"false"` entry would override `render.yaml` and silently re-disable persistence the first time a Remote Config load succeeded — a fix that reads as applied and does nothing. `NEWS_ANALYSIS_RETENTION_DAYS` is the genuine runtime knob and stays remote-config eligible.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ENABLE_FIRESTORE_NEWS_ANALYSIS` | `false` (`render.yaml`: `true` on web, previews off) | Master gate for recording and for the two read endpoints. Environment-only. |
| `NEWS_ANALYSIS_RETENTION_DAYS` | `30` | Days before a record expires (`1`–`365`). Remote Config eligible. |

### Symbol Analysis Persistence
`ENABLE_SYMBOL_ANALYSIS_STORAGE=true` is enabled in production, so `/api/webhook/symbol-analysis` results are persisted to the `symbolAnalyses` collection and readable from `/api/symbol-analyses` for operator review and outcome correlation. The flag is declared on the **web service only**, with previews off: the single writer is the HTTP route layer in `src/controllers/webhooks/handlers/symbolAnalysis/symbolAnalysis.js`, `worker.js` never mounts routes, and previews share the production Firestore project — a preview would write throwaway rows into the collection operators read.

Setting the variable is **necessary but not sufficient**, because this layer is fail-open: every Firestore error is swallowed, the record is dropped, and the analysis still returns `200`. A deployment that cannot reach Firestore therefore behaves exactly as it did before the flag existed, so `dependencies.symbolAnalysisStorage` reports observed work rather than credential shape:

| `status` | Meaning | Operator action |
| :--- | :--- | :--- |
| `disabled` | `ENABLE_SYMBOL_ANALYSIS_STORAGE` is not `true`. | Nothing. |
| `misconfigured` | Enabled, but Firestore credentials are absent or unreadable. | Check `FIREBASE_SERVICE_ACCOUNT_JSON` / `GOOGLE_APPLICATION_CREDENTIALS`. |
| `unverified` | Configured, but no write has landed yet. Not a failure — and not health. It is the normal state right after every deploy. | Send one symbol analysis, then re-check. |
| `ready` | An analysis has actually been persisted (`writesSucceeded >= 1`). | Nothing. |
| `degraded` | A durable write failed while the analysis still returned. `lastErrorReason` names the class. | Investigate Firestore reachability. |

**A successful read is not evidence of persistence.** Read and write counters are reported separately (`writesAttempted`, `writesSucceeded`, `writesFailed`, `readsAttempted`, `readsSucceeded`, `readsFailed`); a non-zero `readsSucceeded` proves Firestore reachability only and never sets `ready`. Persistence is the feature, so only a write proves the enablement took effect. A rejected Firebase initialization is charged to the operation that triggered it, so browsing `/api/symbol-analyses` moves `readsAttempted`/`readsFailed` and leaves the write counters at zero — `writesFailed: 1` therefore always means a real write was attempted. `failOpen` is always `true`, and `consecutiveFailures` clears on the next successful Firestore operation, so a transient outage self-heals without a restart. Counters are process-local and a status read never counts as a durable attempt, so polling `/api/status` cannot manufacture a `ready` verdict.

Verify the rollout on the deployed service, then prove it by persisting one analysis:

```bash
BASE_URL=https://cabros-crypto-bot-telegram.onrender.com

# 1. The gate is on and Firestore credentials are shaped correctly.
curl -s -H "x-api-key: $WEBHOOK_API_KEY" "$BASE_URL/api/capabilities" \
  | jq '{flag: .featureFlags.symbolAnalysisStorage,
         status: .dependencies.symbolAnalysisStorage.status,
         writes: .dependencies.symbolAnalysisStorage.writesSucceeded,
         templatePublished: .dependencies.firebaseRemoteConfig.templatePublished,
         configSource: .dependencies.firebaseRemoteConfig.source}'
# Expected right after deploy: flag true, status "unverified", writes 0.
# If flag is false, check templatePublished first: a published template that
# disagrees with render.yaml is what silently overrides the blueprint.

# 2. Persist one analysis, then re-check.
curl -s -X POST -H "x-api-key: $WEBHOOK_API_KEY" -H 'Content-Type: application/json' \
  -d '{"symbol":"BINANCE:BTCUSDT"}' "$BASE_URL/api/webhook/symbol-analysis" >/dev/null

curl -s -H "x-api-key: $WEBHOOK_API_KEY" "$BASE_URL/api/capabilities" \
  | jq '{status: .dependencies.symbolAnalysisStorage.status,
         writes: .dependencies.symbolAnalysisStorage.writesSucceeded,
         lastWriteAt: .dependencies.symbolAnalysisStorage.lastWriteAt}'
# Expected: status "ready", writes >= 1, lastWriteAt set
```

`lastWriteAt` advancing with a non-zero `writesSucceeded` is the evidence that the enablement actually took effect. The flag alone proves nothing: it reports what was configured, not what executed.

**Prerequisite — TTL on `symbolAnalyses`.** Every document carries `expiresAt`, but Firestore only deletes on it once the TTL policy exists, and TTL deletion is eventually consistent (~24 h). Run `bash ops/configure-operational-collection-retention.sh` once per Firebase project — it already covers the `symbolAnalyses` collection group — or the collection grows without bound. This is a deployment step, not something the repository can apply for you. Rollback is `false` plus a redeploy; already-stored documents are left for TTL deletion. See [Environment Configuration](docs/environment-configuration.md#verifying-symbol-analysis-persistence-is-actually-working).

| Variable | Default | Bounds | Purpose |
| :--- | :--- | :--- | :--- |
| `ENABLE_SYMBOL_ANALYSIS_STORAGE` | `false` | — | Persist symbol analyses to Firestore. Environment-only. |
| `SYMBOL_ANALYSIS_RETENTION_DAYS` | `7` | `1`–`365` | TTL horizon for stored analyses. Environment-only. |

Both are classified **environment-only** for Firebase Remote Config parity: a process-startup gate that decides where a collection lives, and a retention horizon, are not runtime tuning knobs. Neither is in `RemoteConfigService.js` `PARAMETER_SCHEMA` nor in `firebase-remote-config-template.json`, so `render.yaml` is the only place either value comes from — matching `ENABLE_FIRESTORE_IDEMPOTENCY`, `ENABLE_FIRESTORE_SCANNER_PRESETS` and `ENABLE_SIGNAL_OUTCOME_TRACKING`.

**This matters because a published template outranks `render.yaml`.** Any allow-listed key present in `firebase-remote-config-template.json` beats `process.env` at runtime (`getRemoteValue()` accepts a plain `defaultValue` from the template, not just a targeted condition), so an allow-listed gate whose template value disagrees with the blueprint reports the blueprint's value in `/api/capabilities` while the template keeps the feature off. `tests/unit/remote-config-service.test.js` now fails if the two ever disagree for a shared key. When triaging a flag that is `true` in the blueprint but reports `false` in production, check `dependencies.firebaseRemoteConfig.templatePublished` first — a published template is the usual cause, and the `Deploy Firebase Remote Config Server Template` workflow is the only thing that changes it.

#### Remote Config Failure & Staleness Alerting

Because `RemoteConfigService` fails open to environment/default values, repeated refresh failures or an expired cache (`FIREBASE_REMOTE_CONFIG_MAX_AGE_MS`) can leave remote overrides inert without crashing requests. When consecutive failures reach `FIREBASE_REMOTE_CONFIG_ALERT_FAILURE_THRESHOLD` or an active cached template expires past `maxAgeMs`, the loader records a Sentry external failure (`channel: "remote-config"`) and sends a cooldown-bounded operator page via `NotificationManager.sendAdminPage(...)`, followed by a recovery notification once a subsequent load succeeds.

| Variable | Default | Bounds | Purpose |
| :--- | :--- | :--- | :--- |
| `FIREBASE_REMOTE_CONFIG_ALERT_FAILURE_THRESHOLD` | `3` | `1`–`100` | Consecutive template load failures before paging operators and reporting to Sentry. Environment-only. |
| `FIREBASE_REMOTE_CONFIG_PAGE_COOLDOWN_MS` | `3600000` | `1000`–`86400000` | Minimum cooldown in milliseconds between repeat Remote Config outage or staleness pages. Environment-only. |

Both variables are classified **environment-only** and excluded from `RemoteConfigService.js` `PARAMETER_SCHEMA` and `firebase-remote-config-template.json`, because loader-alerting thresholds must continue governing outage notifications while template loading itself is failing.

### External Uptime Monitoring

Production liveness is checked from **outside** the deployment. `.github/workflows/external-uptime-monitor.yml` probes the public `GET /healthcheck` every 5 minutes from GitHub Actions using `ops/external-uptime-monitor.js`; `.github/workflows/external-uptime-watchdog.yml` asserts the monitor itself is still being scheduled. `/healthcheck` is mounted before `validateApiKey`, so the monitor needs **no API key** — which is deliberate, since a monitor that silently no-ops because a secret was never provisioned is what hid the six-day platform-side outage in issue #1107.

Configure it with the repository variables `UPTIME_MONITOR_BASE_URL`, `UPTIME_MONITOR_CHECK_DOCS`, `UPTIME_MONITOR_TIMEOUT_MS`, and `UPTIME_WATCHDOG_MAX_AGE_MINUTES`; optionally add the `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID` secrets to page on a down/recovery transition. A non-zero probe exit fails the workflow, which is GitHub's own zero-configuration alert channel. Run `pnpm run uptime:monitor --no-page` to reproduce the verdict locally.

**Any platform or host change must update `UPTIME_MONITOR_BASE_URL` and re-register the third-party uptime monitor** — see the platform migration re-activation checklist in [Observability & Monitoring](docs/monitoring.md#external-uptime-monitoring).

### Production Enablement Verification

The secretless monitor above proves only that *something* answers `/healthcheck`. A build months behind `master` answers 200 perfectly, so liveness alone cannot tell you that production is actually running your latest code or that a feature you declared enabled is enabled.

The authenticated layer is `ops/production-smoke-probe.sh`, run every 15 minutes by `.github/workflows/production-smoke-probe.yml`, which checks the repository out first so the script is present on the runner. It asserts `service.commit` equals the latest `master` SHA (exit `5` on a stale deploy), that named dependencies are `ready` (exit `6`), and — with `PRODUCTION_REQUIRE_ENABLED_FLAGS` — that named `featureFlags` are `true` (exit `7`, `FLAG_DISABLED`). A `401`/`403` from `/api/status` is exit `8`, `AUTH_REJECTED`: production answered and rejected the credential, so rotate the secret rather than treating alerts as undelivered.

Every run resolves to exactly one named outcome (`ok`, `down`, `stale`, `degraded`, `flag_disabled`, `auth_rejected`, `unconfigured`, `script_missing`, `invalid_args`, `unknown`), so a broken CI setup is never reported as a production outage. **The workflow has no paging step** — a non-zero exit fails the scheduled job, and the [external uptime monitor](#external-uptime-monitoring) owns the Telegram page (once on a DOWN transition, once on recovery).

**A flag absent from the deployed build counts as disabled.** The comparison demands the literal string `true`, so an absent key cannot satisfy it and a stale build cannot look compliant — the same shape-is-not-readiness trap this repository has hit repeatedly. The jq default (`// false`) only labels the diagnostic `value=false`; it is not the enforcement point. That distinction matters because a `render.yaml` `value: true` is a *declaration of intent* and production reality is a separate fact — which is how `ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT` was declared `true` in the Blueprint while production reported `false` (issue #1109).

Set the `PRODUCTION_REQUIRE_ENABLED_FLAGS` repository variable to a comma-separated flag list; it defaults to empty, so it adds no failure mode until you enable it. Every failure message ends with `(probed <base_url>)`, so a misconfigured target is never mistaken for a real outage. See [Observability & Monitoring](docs/monitoring.md#production-smoke-probe).

### Backlog Hygiene Automation

The opt-in `.github/workflows/backlog-hygiene.yml` workflow periodically audits and normalizes GitHub issue metadata using `scripts/backlog-hygiene.js`:
- **Status label normalization**: Ensures exactly one status label (`status/needs-triage`, `status/ready`, `status/in-progress`, `status/blocked`) is present without demoting issues under review.
- **Duplicate detection**: Flags possible duplicate open/closed issues via lexical + label overlap similarity (>0.7 threshold).
- **Stale `agent-working` retirement**: Identifies issues carrying `agent-working` for >14 days without referencing PRs or active commits and applies `stale/agent-working`.
- **Scheduled execution toggle**: By default, the workflow is manual `workflow_dispatch` only. Scheduled runs (monthly) are gated by setting the repository variable `BACKLOG_HYGIENE_CRON` (e.g. `0 4 1 * *`).
- Run dry-run locally:
  ```bash
  pnpm run hygiene:backlog --dry-run
  ```

### Isolated Binance Margin Simulator (#1604)

Binance margin borrow/repay is production `/sapi` only: Spot Testnet documents `/api`-only coverage and Demo Mode documents Spot `/api` only, so there is no supported non-production margin environment. Cabros Bot therefore ships an **offline simulator only** (`src/services/trading/BinanceMarginAdapter.js`), gated by `ENABLE_BINANCE_MARGIN_SIMULATOR=true` (off by default, environment-only). There is no live fallback — `testnet`/`demo`/`live` modes fail closed with `503 MARGIN_SANDBOX_UNAVAILABLE` — no cross margin, no Binance client or Spot credentials are read, and the margin pause control is separate from the Spot `tradingControl/state` kill-switch. The simulator exercises borrow → sell → buy back → repay with BigInt decimal accounting for loan/order refs, available inventory, principal, interest, and residual debt; a loan is only `flat` with zero residual debt and zero inventory, and only `complete` once repaid, so a failed buyback or repay can never masquerade as closed. Indeterminate outcomes block every further step until `reconcile()` confirms state. `/api/status` exposes `featureFlags.binanceMarginSimulator` and `dependencies.binanceMargin` without credentials or raw account payloads. See [Isolated Binance Margin Simulator runbook](docs/binance-margin-simulator.md). UT Bot and Spot execution are untouched; automated signal initiation remains out of scope (#1601).

### TradingView Confluence Enrichment

`ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT=true` and `ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME=true` are declared `true` in `render.yaml` on the **web service only** (previews off). Treat the Blueprint entry as intent and `/api/status` as runtime state. The confluence flag enables an optional `combined_analysis` call; the independent multi-timeframe flag enables `multi_timeframe_analysis`, whether or not confluence is enabled. Both are fail-open: a failure or budget skip never blocks alert delivery and marks the enrichment as `partial`.

The two gates can be enabled independently. Both keys need a web-service declaration in `render.yaml` even though they are only read on the web service, because the worker block mirrors them with `fromService` and a mirror whose source is never declared resolves to nothing.

Signals without an exchange use `TRADINGVIEW_MCP_DEFAULT_EXCHANGE` (default `BINANCE`); a fresh Firebase Remote Config value overrides the environment fallback. `TRADINGVIEW_MCP_URL` remains environment-only because it selects the upstream endpoint.

Successful identical MCP calls can be cached per process by enabling `ENABLE_TRADINGVIEW_MCP_CACHE` (default `false`) and tuning `TRADINGVIEW_MCP_CACHE_TTL_MS` (default `90000`, valid range `10000`-`600000`). Both settings are non-secret runtime controls supported by Firebase Remote Config.

Market analysis provider selection is controlled by `MARKET_ANALYSIS_PROVIDER` (default `auto`, allowed values: `auto`, `native`, `mcp`; Remote Config eligible). In `auto` mode, workflows fall back to the native Binance Spot / Twelve Data provider (`NativeMarketAnalysisService`) when TradingView MCP is disabled or its circuit breaker is open; `native` forces zero outbound TradingView MCP calls and disables MCP warmup and readiness probes; `mcp` forces legacy TradingView MCP routing.

**The enrichment budget decides how much of this actually runs.** `TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS` (default `12000`) is the ceiling for the whole webhook enrichment path. Whenever volume confirmation, confluence, or multi-timeframe enrichment is enabled, the base `coin_analysis` call is reserved up to 75% of it and the optional calls share what remains — a single split, not a cumulative one. Unspent time from a fast base call rolls over into the remaining budget envelope (`budgetDeadlineAt`). `ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION` is **not** declared in `render.yaml`, so which slice production actually reserves is not verifiable from the repository.

**Optional calls use a decoupled per-call deadline model rather than sharing a single timer.** Optional calls run sequentially:
1. Volume confirmation (if enabled) calculates `remainingBudgetMs = budgetDeadlineAt - Date.now()` and bounds its attempt by `min(TRADINGVIEW_MCP_TIMEOUT_MS, remainingBudgetMs)`.
2. Confluence enrichment (`combined_analysis`, if enabled) derives a dedicated deadline: `min(8000, remaining budget)`. Its timer is promptly cleared in `finally` upon completion or failure.
3. Multi-timeframe analysis (`multi_timeframe_analysis`, if enabled) derives its own fresh per-call deadline from whatever budget remains at that moment: `min(8000, remaining budget)`. Its timer is also isolated and cleared in `finally`.

Both confluence calls combine their per-call timeout with the overall budget signal via `AbortSignal.any`, so an exhausted total budget aborts in-flight work immediately. If the remaining budget is already exhausted (`<= 0`) before a call starts, the call is skipped without issuing network requests, recording `{ budgetExhausted: true }` and storing the alert with `tradingViewEnrichmentStatus: "partial"`.

**Tuning guidance for operators:** With the default `TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS = 12000`, the base reservation leaves a minimum guaranteed optional envelope of 3,000ms (25%). If base analysis completes quickly (e.g. 2,000ms), up to 10,000ms rolls over to optional calls. However, if base analysis takes its full 9,000ms allocation, the remaining 3,000ms is shared across all enabled optional calls. Because both `combined_analysis` and `multi_timeframe_analysis` can each use up to 8,000ms, running both with a 3,000ms remaining envelope commonly starves or cuts short the second call. If you enable both confluence and multi-timeframe analysis, scale `TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS` toward `20000`-`24000ms` (Remote Config eligible, max `120000`) so both calls have sufficient budget even when base analysis is slow. Note that `REQUEST_TIMEOUT_MS` (default `30000`) bounds the entire webhook request, so the enrichment budget should remain comfortably below the request timeout.

**The primary base attempt gets the whole base sub-budget, and retries only run while the remainder can still fund one.** `callCoinAnalysis` is three sequential HTTP hops (`initialize`, `notifications/initialized`, `tools/call`), each bounded by `TRADINGVIEW_MCP_TIMEOUT_MS`, so attempt 1 is sized at `min(TRADINGVIEW_MCP_TIMEOUT_MS, remaining base budget)` rather than a slice of it. A retry is issued only while the residual can still afford a window that completes the tool call — `min(25% of TRADINGVIEW_MCP_TIMEOUT_MS, half the base sub-budget)`. When it cannot, the last real failure is returned immediately: no backoff is paid, and **the declined retry is never charged to the circuit breaker**. That last part matters more than the latency it saves — a client-side deadline is not provider evidence, and counting these as failures opened the breaker against a healthy host and suppressed enrichment for the full `TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS` (issue #948). A primary attempt that burns its whole viable window is still charged, so a genuinely slow or hung provider still trips the breaker and pages.

`dependencies.tradingViewMcp.enrichment.baseAttempts` makes that spend observable, and is the fastest way to tell a starved budget from a dead host:

```bash
curl -s -H "x-api-key: $WEBHOOK_API_KEY" https://<host>/api/capabilities \
  | jq '{breaker: .dependencies.tradingViewMcp.circuitBreaker,
         base: .dependencies.tradingViewMcp.enrichment.baseAttempts}'
```

- `p50Ms` / `p95Ms` near the whole envelope with `p50Ms` far above a warm call means the **budget** is too small; raise `TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS`.
- `skippedNonViableCount` climbing means attempts are consuming the budget without a second chance — the same signal, one stage later. Each one is also logged at info with its residual and floor.
- `p95Ms` far beyond any budget means the **provider** is slow or cold: that is breaker/paging territory, not an allocator problem. On the current free-tier MCP host a spun-down cold start exceeds 60s and cannot fit a ~12s envelope at all, so no budget setting fixes it.
- Counters (`attemptedCount`/`appliedCount`/`failedCount`/`skippedNonViableCount`) are **cumulative since process start**; only the percentile basis is bounded, and `sampledCount` reports how many durations back `p50Ms`/`p95Ms`/`maxMs`. So the applied-rate comparison stays valid on a long-lived process.
- All-zero with `enabled: true` is expected right after a deploy; counters are process-local.

Enabling either gate is **necessary but not sufficient**, because the layer is fail-open: an optional analysis call that fails looks identical in delivery terms to one that was never attempted. `dependencies.tradingViewMcp.enrichment.confluence` reports the observed window — `attemptedCount`, `appliedCount`, `failedCount`, `budgetExhaustedCount`, `lastAppliedAt` and a closed-enum `lastFailureCategory`. Its `enabled` field reports only the `combined_analysis` gate; independently enabled MTF calls can increment the counters while `enabled` is false.

**These counters are per *call*, not per alert.** One alert enrichment can issue `combined_analysis`, `multi_timeframe_analysis`, or both, because their gates are independent; a single alert can move `attemptedCount` by 2. Every issued call records exactly one outcome, which is what makes `appliedCount + failedCount <= attemptedCount` hold — including the budget-starved case, where `combined_analysis` applied, `multi_timeframe_analysis` failed, and the result is `appliedCount + failedCount == attemptedCount`. `budgetExhaustedCount` counts stages skipped because the budget was already spent, which is *not* a call and therefore not an attempt. Do not read these counters as alert counts or compare them 1:1 against `enrichment.alertPath.totalCount`.

Counters are process-local and reset on restart, so `enabled: true` with every counter at `0` is the expected state right after a deploy. `enrichment.alertPath` remains the aggregate over the whole webhook path and cannot attribute an outcome to optional analysis specifically.

Verify after the Blueprint is applied:

```bash
curl -s -H "x-api-key: $WEBHOOK_API_KEY" https://<host>/api/capabilities \
  | jq '{flag: .featureFlags.tradingViewConfluenceEnrichment,
         confluence: .dependencies.tradingViewMcp.enrichment.confluence}'
```

### Same-Direction Alert Burst Aggregation

`ENABLE_ALERT_SYNTH_BURST_AGGREGATION=true` buffers a parsed TradingView signal for `ALERT_BURST_WINDOW_MS` and collapses alerts sharing a direction **and** identical routing into one "⚡ Regime shift" message per channel, so a market-wide move reads as one event instead of N×channels messages. Grouping is by direction, not by exchange, because a risk-on or risk-off shift spans asset classes at the same instant; each symbol's exchange and timeframe are listed in the message.

Every constituent alert is still persisted with the shared `burstAggregateId`, so `/api/alerts` analytics and signal outcomes stay per-symbol, and each response reports `aggregated: true`, the shared `burstAggregateId`, `burstSignalCount`, and the aggregate `results`/`deliveredChannels`.

Aggregation is fail-open by design: a window that closes below `ALERT_BURST_MIN_SIGNALS`, a store error, a failed aggregate dispatch, and shutdown mid-window all deliver the held alerts individually, and a `symbolRoutes` request or unparsed text is never buffered at all. It can cost noise reduction, never an alert.

`dependencies.alertBurstAggregation` reports `windowMs`, `minSignals`, `openWindows`, `aggregatedBurstCount`, `aggregatedSignalCount`, `aggregatedFailoverCount`, `releasedSignalCount`, `lastAggregatedAt` and `lastWindowClosedAt`. Counters are process-local, so all zeros with `enabled: true` is expected right after a deploy.

| Variable | Default | Bounds | Purpose |
| :--- | :--- | :--- | :--- |
| `ENABLE_ALERT_SYNTH_BURST_AGGREGATION` | `false` | — | Master gate. Remote Config eligible. |
| `ALERT_BURST_WINDOW_MS` | `3000` | `1000`–`15000` | Buffered window; also the maximum latency added to a parsed alert. Remote Config eligible. |
| `ALERT_BURST_MIN_SIGNALS` | `3` | `2`–`20` | Minimum same-direction signals required to send one aggregate message. Remote Config eligible. |

The window is **leading-edge**, so the added latency is exactly `ALERT_BURST_WINDOW_MS` and can never grow under an alert storm. The trade-off is that a burst wider than the window splits: on the two production bursts behind this feature the 2.3s burst collapses at the default while the ~10s burst needs `ALERT_BURST_WINDOW_MS` raised toward its maximum to collapse as a single message. See [Webhook Alerts](docs/webhooks.md#same-direction-burst-aggregation).

### Market Scanner MCP Fast-Fail Gate
`POST /api/webhook/market-scanner-alert` checks the process-local TradingView MCP status before running its sequential scans. If the status is `degraded` with `http_5xx`, `request_failed`, or `circuit_breaker_open` **and** the circuit breaker still reports `state: "open"`, it skips every scan and returns `502 TRADINGVIEW_MCP_UNAVAILABLE` with each scan as `status: "skipped"`. The endpoint returns `502` in two shapes: `TRADINGVIEW_MCP_UNAVAILABLE` (skipped, nothing attempted) and `ALL_SCANS_FAILED` (attempted, all failed). The gate keys on the breaker's time-based state so that after `TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS` elapses the next request is allowed through as a recovery probe — a transient outage self-heals without a restart. See [Webhook Alerts](docs/webhooks.md#post-apiwebhookmarket-scanner-alert).

Ranked scanner output includes an optional ATR sizing hint when ATR and price are available and the model stop is below 100% of entry. `suggestedStopPct = (ATR / price) × 100 × SCANNER_ATR_MULTIPLIER` and `suggestedPositionPct = min(100, SCANNER_ACCOUNT_RISK_PCT / suggestedStopPct × 100)`. Both settings support Firebase Remote Config (`2` and `1` by default). For a 6% stop at 1% target account risk, the hint is 16.67% of capital; the 100% cap avoids suggesting leverage. The report labels its ATR stop as a separate scenario from the existing Stop Loss and marks it as an estimate to check against liquidity, fees, and risk. Completed async jobs retain the sizing settings used when their report was built.

### Symbol Alias Resolver (#845)

- The static alias table lives in `src/services/symbols/aliases.json` (one entry per symbol, multiple aliases per entry, canonical `EXCHANGE:SYMBOL` identifier). Operators can extend the table without touching code paths.
- `POST /api/symbols/resolve` (operator auth) — accepts `{ query, defaultExchange?, maxResults? }` and returns `{ matches, normalizedQuery, totalEntries, query }`. Empty matches are a successful 200 response, never a 5xx.
- `GET /api/symbols/aliases` (operator auth) — returns the full static alias table in deterministic order so admins can audit it.
- Telegram `/resolve <query>` command — replies with the top 1–3 candidates and a copyable canonical identifier. Hint to use `/analisis EXCHANGE:SYMBOL` after the match.
- `featureFlags.symbolAliasResolver` (default `true` when the static table loads) and `dependencies.symbolAliasResolver` (`enabled`, `totalEntries`) are surfaced in `/api/status` and `/api/capabilities` without secrets.
- `DISABLE_SYMBOL_ALIAS_RESOLVER=true` opt-out flag (escape hatch — keeps the route mounted but reports `enabled: false` so production can roll back without code changes). The flag is `environment-only` (operator opt-out toggle, not Remote-Config eligible).
- The existing `/api/webhook/expanded-analysis-alert`, `/api/webhook/market-scanner-alert`, `/api/webhook/volume-confirmation`, `/api/webhook/symbol-analysis`, and `/api/jobs/tradingview-analysis` endpoints keep their strict `EXCHANGE:SYMBOL` validation — the resolver is a new lookup surface, not a parser override. Un-mapped tickers still surface `INVALID_REQUEST` to preserve current behavior.

### Market-Calendar Holiday and Half-Day Delivery Gating

`ENABLE_MARKET_CALENDAR_GATING=true` gates alert delivery against the static U.S. equity market schedule (`src/services/marketCalendar/data/usMarketHolidays.json`). When enabled and the resolved exchange is closed (full-day holiday, half-day outside the early-close window, weekend, or weekday outside any session window), alert delivery is suppressed and routed to `NotificationRedriveService` with a structured dead-letter reason (`market_holiday`, `market_half_day_outside_window`, or `market_closed`). Crypto venues (Binance, Coinbase, Kraken, etc.) are 24/7 and never suppressed. The gate is fail-open: classifier errors or unknown venues permit delivery.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ENABLE_MARKET_CALENDAR_GATING` | `false` | Master gate for U.S. equity calendar suppression. Environment-only. |

`/api/status` and `/api/capabilities` report `featureFlags.marketCalendarGating` and `dependencies.marketCalendar` (`enabled`, `gatesDelivery`, `dataset`).

---

## Running Tests

The test suite includes comprehensive unit tests, integration tests, contract audits, and an optional Firestore emulator suite.

```bash
# Run full unit and integration test suite
pnpm test

# Run tests in watch mode
pnpm run test:watch

# Generate code coverage report
pnpm run test:coverage

# Run focused test file
pnpm test -- tests/unit/alert-handler.test.js

# Run opt-in Firestore emulator integration suite (requires local Firebase emulator)
pnpm run test:firebase

# Run the per-endpoint latency-budget guard (GH-795)
pnpm test -- tests/integration/perf-budget.test.js
# Set PERF_BUDGET_RELAXED=true to downgrade the 2x hard envelope to a warning
# on slow CI runners.
PERF_BUDGET_RELAXED=true pnpm test -- tests/integration/perf-budget.test.js

# Run the opt-in k6 load test and dependency-outage drill (requires k6)
pnpm test:perf

# Include the 30-minute soak profile and /diag memory/event-loop samples
pnpm test:perf -- --soak

# Run linter
pnpm run lint

# Set up a secondary git worktree with symlinked node_modules and shared caches
pnpm run setup:worktree
```

The per-endpoint latency budgets live in `tests/performance/budgets.json`
and are enforced by `tests/helpers/perfBudget.js`. The helper applies a
1.5x soft envelope (`console.warn` only) and a 2x hard envelope (test
failure unless `PERF_BUDGET_RELAXED=true`). New routes should add a
`p95Ms` + `rationale` entry to `budgets.json` so future regressions trip
the guard before reaching production. The dedicated
`.github/workflows/perf-budget.yml` workflow runs the integration suite
on every PR and is currently `continue-on-error: true` while the team
baselines the numbers; flip it to a hard failure once
`tests/performance/baselines/` stabilizes.

---

### Dependency advisory policy

`pnpm audit --audit-level=high` exits `0`:

```bash
pnpm run audit:gate   # or: pnpm audit --audit-level=high
```

`pnpm run audit:gate` is the enforced form: CI runs it as its own step, and it exits `1` on any high or critical advisory. It is a **separate command, not part of `pnpm test`**, because it queries the npm registry and `pnpm test` is documented to run without external network access. It also fails closed (exit `2`) when the registry is unreachable, so a registry outage can never be reported as a clean audit.

Transitive pins live in `pnpm-workspace.yaml` under `overrides`, **not** in a `pnpm` field in `package.json` — pnpm 10 ignores that field with a warning, so an override placed there is silently inert. `tests/unit/dependency-advisory-remediation.test.js` enforces the placement and the resolved versions offline, against the lockfile.

**A pin that fixes an advisory must not break a consumer.** That is why `firebase-admin` stays on 12.x and `express` on 4.x, and why `minimatch` is overridden *per consumer* rather than globally. A bare `minimatch:` override forces one major onto every consumer, and minimatch 10's CommonJS entry point is a namespace object rather than the directly-callable export the 3.x/6.x lines ship — so `nodemon`, `test-exclude@6` and `superstatic` throw `TypeError: minimatch is not a function`, which breaks `pnpm run start-dev`. Each consumer is instead pinned to its own major at that line's patched floor (`3.x→3.1.4`, `5.x→5.1.8`, `6.x→6.2.2`, `9.x→9.0.7`, `10.x→10.2.3`), which clears both ReDoS advisories without changing any caller's API contract. See [SDK Major Drift Audit](docs/runtime-sdk-major-drift-audit.md#41-advisory-remediation-without-a-major-migration-issue-872) for the escalation order and the reasoning behind the single documented `auditConfig` ignore.

---

### Updating SHA-pinned GitHub Actions

All `uses:` references in `.github/workflows/*.yml` are pinned to full 40-character commit SHAs (with an inline `# v<major>` comment) for supply-chain hardening — see [issue #803](https://github.com/francovp/cabros-bot/issues/803). Mutable major-version tags can be force-moved by the action owner, so a tag pin is not a reproducible CI reference.

To bump a pinned action to a newer release:

1. Visit `https://github.com/<owner>/<repo>/commits/<major-tag>` (for example, `https://github.com/actions/checkout/commits/v4`).
2. Copy the latest commit's 40-character SHA.
3. Update both the SHA and the trailing version comment in every workflow that references the action. The `grep -rEn 'uses:.*@v[0-9]+(\.|$| )' .github/workflows/` check must return zero matches after the change.

A future Dependabot `github-actions` ecosystem entry (proposed in #559) can automate the SHA rewrite on upstream release; until that lands, bump SHAs manually on the cadence above.

### Rate-limit response headers

Every protected `/api` response (success and throttled) carries the standard `X-RateLimit-*` headers so callers can implement adaptive backpressure:

| Header | Value |
|---|---|
| `X-RateLimit-Limit` | Max requests per window for the active bucket: heavy 5, trading 10, standard 30, light 100 per 60 seconds; otherwise `RATE_LIMIT_MAX` or the 1,000-request webhook-ingest bucket. |
| `X-RateLimit-Remaining` | Requests remaining in the current window. Zero on a throttled response. |
| `X-RateLimit-Reset` | Unix timestamp (seconds) when the current window resets. |

Dedicated limits use independent per-endpoint buckets keyed by the existing API-key hash and trusted client IP. Heavy routes are expanded analysis, market scanner, symbol analysis, and news monitor; trading covers Binance order reads, writes, and previews; standard covers volume-confirmation; light covers `/api/status` and `/api/capabilities`. All webhook and news-monitor ingest requests also share an aggregate 1,000-request bucket per `RATE_LIMIT_WINDOW_MS`; mapped webhook tiers enforce both limits. Alert and message ingest use the aggregate bucket without an additional tier. Other routes use `RATE_LIMIT_WINDOW_MS` and `RATE_LIMIT_MAX`. Throttled (`429`) responses include the `Retry-After` header and the positive `retryAfterSeconds` field in the standard retryable `RATE_LIMITED` error envelope. `/healthcheck`, `/ready`, `/livez`, `/readyz`, `/openapi.json`, `/docs`, and static assets are mounted before the rate limiter in `app.js` and are exempt.

### Structured audit logging (#740)

Structured audit logging emits compliance and operational audit records for security-sensitive operations (authentication failures, order placement/lifecycle mutations, operator config changes, and alert replays) through structured JSON logging with `stream: 'audit'`.

| Variable | Default | Accepted values | Classification | Purpose |
|---|---|---|---|---|
| `ENABLE_AUDIT_LOGGING` | `true` | `true`, `false` | Environment-only (security control) | Master switch for structured security audit events. Set strictly to `'false'` to disable. Excluded from Remote Config. |
| `AUDIT_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` | Environment-only | Console log level at which audit events are emitted (defaults to `info`). |

Audit records preserve sensitive data hygiene by masking client IPs (`a.b.c.x`, `loopback`, `ipv6-redacted`), redacting API keys and bearer tokens, stripping URL query strings containing credentials, and masking personal destination segments (`/api/preferences/:channel/:chatId`).

## Architecture Overview

```
                      ┌──────────────────────┐
                      │   TradingView Webhook│
                      │  / External Trigger  │
                      └──────────┬───────────┘
                                 │
                                 ▼
                    ┌─────────────────────────┐
                    │    Cabros Bot Service   │
                    │  (Express + Middlewares)│
                    └──────┬───────────┬──────┘
                           │           │
           ┌───────────────┘           └───────────────┐
           ▼                                           ▼
┌─────────────────────┐                     ┌─────────────────────┐
│TradingView MCP / AI │                     │ Firestore & BullMQ  │
│Grounding Enrichment │                     │Persistence & Jobs   │
└──────────┬──────────┘                     └──────────┬──────────┘
           │                                           │
           └───────────────────┬───────────────────────┘
                               ▼
                    ┌─────────────────────┐
                    │Notification Dispatch│
                    └────┬──────┬──────┬──┘
                         │      │      │
            ┌────────────┘      │      └────────────┐
            ▼                   ▼                   ▼
     ┌──────────────┐    ┌──────────────┐    ┌──────────────┐
     │ Telegram Bot │    │WhatsApp Green│    │Discord Webhk │
     │ (MarkdownV2) │    │  (Shortened) │    │   (Chunks)   │
     └──────────────┘    └──────────────┘    └──────────────┘
```

See [Architecture Guide](docs/deployment.md) and [Notifications Guide](docs/notifications.md) for in-depth pipeline specifications.

---

## Telegram deep-link enrollment

With `ENABLE_CHAT_ENROLLMENTS=true`, chats must still be authorized by `TELEGRAM_ALLOWED_CHAT_IDS` (or its existing `TELEGRAM_CHAT_ID` fallback). `/start` stores an opt-in chat enrollment in Firestore when configured and falls back to memory during storage outages. The enrollment record expires after `CHAT_ENROLLMENT_RETENTION_DAYS` (default 90). The `watch=` payload also adds symbols to the chat's `/watchlist`.

Telegram accepts only URL-safe start parameters. Use `encodeStartPayload` from `src/controllers/commands/handlers/start/startPayload.js` to encode `lang=es|en`, `watch=SYMBOL1,SYMBOL2`, `ref=SOURCE`, or combined tokens. Examples:

```text
https://t.me/<bot>?start=enroll
https://t.me/<bot>?start=v1_bGFuZz1lbg
https://t.me/<bot>?start=v1_d2F0Y2g9QlRDVVNEVCxFVEhVU0RU
https://t.me/<bot>?startgroup=enroll
```

`GET /api/enrollments` requires admin viewer access for bounded aggregate counts. Its optional `limit` accepts one positive decimal integer string (default 200, clamped to 1000); exponent, hex, fractional, empty, and repeated values return `400 INVALID_REQUEST`. Errors use the standard `success`, `error`, `code`, `requestId`, and `retryable` envelope. Re-enrollment preserves omitted language, watchlist, and referral preferences, including when a preliminary Firestore read fails. `partial=true` means more documents may exist beyond the scan limit, so `count` is not a total. An admin operator may add `includeChatIds=true` to view per-chat records. Deep-link enrollment does not grant command authorization. Deploy the `chatEnrollments.expiresAt` Firestore TTL policy from `firestore.indexes.json` before enabling durable storage.

`includeChatIds` accepts a single `true` or `false`; invalid or repeated values return `400 INVALID_REQUEST`. Enrollment reads feed the shared Firestore read-health metrics with sanitized failure categories and recovery. When a newer durable enrollment supersedes an update, the response and cache reflect that stored record.

### Operator Runbook

Production pages from `TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID`, Sentry, or the smoke probe all point at one document: [RUNBOOK.md](./RUNBOOK.md). It covers 12 incident classes (Gemini 429 burst, Telegram/Discord exhaustion, WhatsApp GreenAPI outage, TradingView MCP black-hole, Binance order rejection, Firestore credential rotation, dead signal-outcome/scanner/redrive workers, rate-limit storms, and Telegram deep-link onboarding) with a fixed `Symptoms → First check → Mitigation → Verification → Postmortem` template per section. Run `pnpm test -- tests/integration/runbook-links.test.js` to confirm the runbook still covers every `TelegramService` error category and Sentry tag.

## License

This project is licensed under the ISC License.

### /precio quote cache

Successful `/precio` quotes use a bounded process-local LRU cache. Repeated requests within the TTL skip provider calls and their Sentry spans; expired entries fetch again, and provider errors are never cached. Equity keys include the exchange. Crypto entries include the existing optional 24-hour ticker context and bare-price fallback. Each replica has its own cache, so replies may differ within the configured TTL; this cache is for chat quotes, not order execution or outcome pricing.

| Remote Config parameter | Environment/default fallback | Bounds | Purpose |
| --- | --- | --- | --- |
| `PRICE_CACHE_TTL_MS_CRYPTO` | `15000` | `1000`–`600000` | Crypto quote TTL in milliseconds. |
| `PRICE_CACHE_TTL_MS_EQUITY` | `60000` | `1000`–`600000` | Equity quote TTL in milliseconds. |
| `PRICE_CACHE_MAX_ENTRIES_PER_BUCKET` | `256` | `1`–`10000` | Maximum entries per crypto/equity bucket. |

All three are non-secret runtime tuning settings supported by Firebase Remote Config. Fresh published values override environment values; invalid values retain the environment/default fallback. `/api/status` and `/api/capabilities` expose `featureFlags.priceQuoteCache` and sanitized `dependencies.priceQuoteCache` counters and effective configuration. No credentials, destinations, startup gates, or authentication controls are added.

### GET /api/metrics

Protected Node.js process health endpoint. Requires admin API-key access or a Firebase ID token with the `admin.viewer` role. Reports memory bytes, cumulative CPU microseconds, event-loop lag in milliseconds, uptime in seconds, and Node.js/process metadata. Collection is lazy; no polling or sampling runs between requests.


### Exact webhook alert coalescing (#751)

| Remote Config parameter | Environment/default fallback | Bounds | Purpose |
| --- | --- | --- | --- |
| `ENABLE_ALERT_COALESCE` | `false` | boolean | Opt-in exact body/query coalescing on `POST /api/webhook/alert` |
| `ALERT_COALESCE_WINDOW_MS` | `5000` | integer `1`–`60000` | Duplicate window from the original reservation, milliseconds |

Fresh valid Remote Config values override environment/default values. Both settings are non-secret runtime tuning. No credentials, auth controls, destinations or startup gates are added; those remain environment-only.

Identical payloads with identical effective destinations wait for an in-flight original, then receive HTTP 200 `{ "success": true, "coalesced": true, "originalRequestId": "original-id", "requestId": "duplicate-id" }` only after every requested channel succeeds. Distinct routing, metadata or query options are distinct requests. Failed, partial, skipped or empty delivery releases the reservation so a retry can deliver; a partial retry may repeat an already successful channel. Duplicates skip enrichment, persistence and outcome recording. Dry-run, auto-trade, symbol/destination fanout, watchlist routing and asynchronous subscribers bypass coalescing. Expanded analysis and Telegram command limits retain their existing behavior.

The cache retains only SHA-256 fingerprints and request IDs, is bounded to 10000 entries per process and evicts least-recently-used entries. Replicas do not share it; restarts, capacity eviction and 180-second pending expiry can allow duplicate delivery. Waiting requests honor their HTTP deadline or disconnect signal; expired waiters do not resume enrichment or delivery. No cross-replica exactly-once guarantee is provided.

### Deployment environment banner

`GET /api/banner` is a public read-only snapshot of `environment`, full `commit`, `name`, and nullable ISO 8601 `deployedAt` (host-provided commit date, never a deployment ID). Its environment resolver is shared with `/api/status`; it does not load provider readiness or credentials. Non-production `/admin` consoles display a sticky warning and a copy button for the selected backend origin.

| Remote Config parameter | Environment/default fallback | Purpose |
| --- | --- | --- |
| `ENABLE_ENVIRONMENT_BANNER` | `true` | Emit optional `X-Cabros-Environment`, eight-character `X-Cabros-Commit` (when available), and `X-Cabros-Service` response headers. Rechecked on every request, including errors and healthchecks. |

The template uses `useInAppDefault: true` to preserve deployment fallbacks until an explicit remote value is published. This non-secret display setting controls response headers; the public snapshot and console remain available when headers are disabled. Existing `ENABLE_MESSAGE_FOOTER_METADATA` independently controls alert footer metadata, including `(env: preview @ abcdef12)` in non-production environments. Production messages keep their current footer. Credentials, authentication, security controls, destinations, and startup gates remain environment-only.

### Secondary LLM alert enrichment (#722)

| Remote Config parameter | Environment/default fallback | Type | Purpose |
| --- | --- | --- | --- |
| `ENABLE_LLM_ALERT_ENRICHMENT` | `false` | `boolean` | Enable optional secondary Azure LLM enrichment for news monitor alerts. A fresh published Remote Config value overrides the environment value (`remote ?? env`). |

The template uses `useInAppDefault: true` so deployment defaults remain authoritative until an explicit remote value is published. Sentry controls (`ENABLE_SENTRY`, `SENTRY_DSN`, `SENTRY_TRACES_SAMPLE_RATE`, `SENTRY_PROFILE_SESSION_SAMPLE_RATE`) and `ENABLE_CLOUDFLARE_AIG` remain environment-only and are excluded from Remote Config.

### Operator-Incident Snooze (#762)

`/api/ops/snooze` provides a small, in-process operator surface for temporarily suppressing all outgoing alerts on a chosen set of channels (use case: flash crash, exchange incident, FOMC window). The snooze is in-process per replica by default and fails open on read/write errors. Optional Firestore cross-replica persistence is not enabled here; the in-memory map is the source of truth for the delivery short-circuit.

- `GET /api/ops/snooze` returns the active snooze (with `activatedAt`, `expiresAt`, `durationMs`, `reason`, and `channels`) or `{ active: false }`.
- `POST /api/ops/snooze` activates a snooze. Body: `{ durationMs: number, reason?: string, channels?: string[], actorIp?: string }`. `durationMs` is clamped to `[60000, 21600000]` (1 minute to 6 hours). `channels` defaults to `["telegram", "whatsapp", "discord"]` when omitted.
- `DELETE /api/ops/snooze` cancels the active snooze early. Idempotent: returns `{ active: false }` whether or not a snooze was active.

`POST` and `DELETE` require the operator role (legacy `x-api-key` header, `ADMIN_API_KEY`, or a Firebase `admin.operator` bearer). `GET` requires the viewer role.

While a snooze is active, `NotificationManager.sendToAll` and `sendToChannels` short-circuit the named channels and return `SendResult` objects with `success: false`, `category: "SNOOZED"`, and `snoozedUntil`. The webhook response includes the same `SNOOZED` `deliveryResults` so the TradingView caller can see the alert was admitted but not delivered. Snoozed alerts are still persisted to Firestore (existing fire-and-forget path) and the existing dead-letter pipeline is unaffected; the `SNOOZED` category is a distinct `SendResult.category` so downstream admin paging does not treat it as a failure.

`/api/status` and `/api/capabilities` expose the current snooze under `dependencies.snooze` (`{ active, activatedAt, expiresAt, reason, channels }` or `{ active: false }`) so operators can correlate "alerts look quiet" reports with the active suppression window.

### Release Notes & Build-time Changelog (#846)

- `GET /api/release-notes` returns a bounded summary of structured release-note entries derived from `changelog.json` (`limit` 1-50 default 20, `type` comma-separated Conventional Commits types, `since` ISO-8601 or `YYYY-MM-DD`). Missing or malformed files return 200 with `entries: []` and a `reason` field (`changelog_not_generated`, `changelog_malformed`, etc.).
- `GET /api/release-notes/:version` returns the snapshot matching the configured `changelog.version` or entries merged on or after an ISO-8601 / `YYYY-MM-DD` date (`404 NOT_FOUND` otherwise).
- Both endpoints require `admin.viewer` authentication (`ADMIN_API_KEY`, legacy `WEBHOOK_API_KEY`, or Firebase bearer token) and support conditional GET (`If-None-Match` / `304 Not Modified`).
- Run `pnpm run build:changelog` (`scripts/generate-changelog.mjs`, supporting `--branch`, `--since`, `--limit`, `--tag`) before deploys to generate `changelog.json` from `git log`. Secrets, API keys, and webhook URLs in commit subjects are redacted before returning entries.
- The `/admin` console includes a **"What changed"** tab (`?view=whatChanged` / `#/what-changed`) that queries `GET /api/release-notes` (expanding up to a 100-entry window via `GET /api/release-notes/:version`), groups changes by UTC day, and provides `feat`, `fix`, `perf`, and `breaking` filter chips rendered with safe DOM text nodes.
- Set `RELEASE_NOTES_TELEGRAM_NOTIFY=true` (default `false`; environment-only process-startup gate) with `TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID` to send a one-message MarkdownV2 release summary (capped at 5 entries per type, redacted, and deduplicated across restarts via Firestore) on first deployment of a commit.

### Opposite-Signal Flip Guard (CB-268)

- `ENABLE_ALERT_FLIP_GUARD` - Annotate (fail-open) opposite-direction flips for the same `exchange|symbol|timeframe` within the cooldown window with a `⚠️ señal opuesta hace Xh` line; delivery is never blocked (`true` or `false`, default: `false`)
- `ALERT_FLIP_COOLDOWN_HOURS` - Cooldown length in hours for opposite-flip annotation (`1`-`168`, default: `24`)

When `ENABLE_ALERT_FLIP_GUARD=true`, `/api/webhook/alert` annotates opposite-direction flips for the same `(exchange, symbol, timeframe)` inside `ALERT_FLIP_COOLDOWN_HOURS` (default `24`) with a `⚠️ señal opuesta hace Xh` line and stores a `flipContext` (`previousDirection`, `previousAt`, `hoursDelta`) on the persisted alert. Delivery is never blocked (fail-open); cache errors degrade to a non-annotated delivery. `GET /api/alerts/summary` exposes `enrichment.flipRate` (`totalAlerts`, `flippedAlerts`, `flipRatePercent`, `byPreviousDirection`) so the rate can be observed end-to-end. `featureFlags.alertFlipGuard` reports the gate and `dependencies.alertFlipGuard` exposes non-sensitive counters (`annotatedCount`, `lastAnnotatedAt`, `activeTrackedKeys`, `cooldownHours`).
