# Cloudflare Workers Deployment Target

[← Back to deployment](deployment.md)

Cabros Bot's HTTP API can be deployed to Cloudflare Workers as an **opt-in,
HTTP-only** target (`workers/api/`). The Node/Render deployment
(`index.js`, `worker.js`, `src/workers/signalOutcomeWorker.js`, `render.yaml`)
remains the production owner of everything that needs a long-running process.
The Workers entry point mounts the same Express app (`app.js`) and the same
`/api` router behind Cloudflare's `httpServerHandler` adapter — it does **not**
wrap `index.js`, so no polling loop, scheduler, or shutdown handler is ever
started inside a Worker isolate.

> A healthy Workers response proves only that the HTTP surface answered.
> It never proves Telegram polling, schedulers, or async jobs are running —
> those keep their Render owners below.

## Feature matrix

### Supported on Workers (request-scoped, verified under `wrangler dev`)

| Surface | Behaviour on Workers |
|---|---|
| `GET /healthcheck`, `GET /ready` | Same handlers as Node. `/ready` reports the isolate-local bootstrap state. |
| `GET /api/public/status`, `GET /openapi.json`, `GET /admin/auth-config` | JSON endpoints; the OpenAPI contract is bundled. |
| `GET /docs`, `/admin` static assets, Swagger UI assets | **Gated** `503 WORKERS_TARGET_UNAVAILABLE` (filesystem-backed `sendFile`/`express.static` is not part of the Worker bundle; use `/openapi.json` or the Render service). |
| `GET /api/status`, `GET /api/capabilities` | Supported; counters are per-isolate and reset on isolate recycle — they are not process-lifetime totals. Responses carry `x-cabros-deployment-target: cloudflare-workers`. |
| `POST /api/webhook/alert`, `POST /api/webhook/message` | API-key checks unchanged; delivery is fail-open over `fetch` (Telegram Bot API client, GreenAPI WhatsApp, Discord webhook). Gemini/TradingView enrichment is request-scoped and fail-open. Alert persistence is off (see below), so alerts are delivered but not stored from this target. |
| `POST /api/webhook/expanded-analysis-alert`, `POST /api/webhook/market-scanner-alert`, `POST /api/webhook/volume-confirmation`, `POST /api/webhook/symbol-analysis` | TradingView MCP over HTTPS `fetch`. Endpoint deadlines still apply; note Workers request/CPU limits can abort long analyses earlier than on Render — treat `timeout` results as target limits, not provider outages. |
| `POST/GET /api/news-monitor` | Request-scoped analysis and fail-open delivery. Deduplication is the in-memory cache only (per isolate); persistent Firestore dedup is not available on Workers, so duplicate suppression can differ between isolates. |
| `POST /api/admin/test-alert`, `GET /api/selftest`, `POST /api/selftest/run`, `POST /api/symbols/resolve`, `GET /api/symbols/aliases` | Operator/diagnostic endpoints with unchanged auth; symbol resolution is a static in-memory table. |
| `GET /api/banner`, `GET /api/metrics`, `POST /api/operations/estimate` | Pure request-scoped computations (environment banner, in-memory metrics with the per-isolate caveat, cost estimates). |
| `GET /api/demo/*`, `POST /api/webhook/canary-alert`, `POST /api/premarket` | Synthetic/demo probes and the on-demand premarket brief are request-scoped (MCP/price fetch fail-open); demo/canary never persist real alerts by design. |

### Gated on Workers — `503 WORKERS_TARGET_UNAVAILABLE`, `retryable: false`

These routes are mounted but explicitly rejected on the Workers target
(`src/lib/workersTarget.js`). The envelope is deliberate: it distinguishes
"not available on this target" from a provider outage, and `retryable: false`
stops clients from retrying against the wrong deployment.

| Route group | Why gated | Owner |
|---|---|---|
| `/api/jobs/**` | Async execution needs a consumer that outlives the request; BullMQ needs Redis TCP. | Render web + jobs worker (`src/services/jobs/`) |
| `/api/trading/**` | Binance order placement, reservations, audit, ledger, and the trading kill-switch are Firestore-transactional and must never run per-isolate. | Render Node services |
| `/api/alerts/**`, `/api/outcomes/**`, `/api/symbol-analyses/**` | Firestore-backed reads/replays/feedback/summaries. | Render Node service + Firestore |
| `/api/scanner-presets/**`, `/api/alert-subscribers/**`, `/api/preferences/**` | Firestore-backed configuration state. | Render Node service + Firestore |
| `/api/admin/events` | Server-Sent Events is a long-lived stream. | Render Node service |
| `/api/news-monitor/analyses`, `/api/news-monitor/summary`, `/api/news-monitor/pause`, `/api/news-monitor/resume`, `/api/news-monitor/status` | Firestore-backed analysis storage and pause state. | Render Node service + Firestore |
| `/api/chat-subscriptions/**` | Subscriptions are executed by `ChatSubscriptionSchedulerService`; accepting one in an isolate would store it only in isolate memory where the scheduler can never see it. | Render Node web service (scheduler) |
| `/api/delivery-incidents`, `/api/enrollments`, `/api/portfolio/snapshot`, `/api/pretrade-check` | Firestore-backed operator reads (incident timeline, chat enrollments, portfolio/outcome history); per-isolate memory would answer misleading empty results. | Render Node service + Firestore |
| `/api/research/**` | Long-running multi-call MCP backtests/walk-forwards with Firestore result storage; exceeds reliable Workers request budgets. | Render Node service |
| `/api/release-notes/**` | Reads the changelog from the local filesystem, which is not part of the Worker bundle. | Render Node service |
| `/api/ops/snooze` | Mutates delivery-suppression state whose source of truth is the owning replica/process; an isolate-local snooze would not reliably suppress delivery. | Render Node service |

### Process-owned work — never started by the Worker

Each capability has exactly one documented owner on Render; none of them run
per Worker isolate:

| Capability | Owner |
|---|---|
| Telegram long polling (`bot.launch`) | Render Node web service (`index.js`) |
| WhatsApp inbound command bridge polling | Render Node web service (`index.js`) |
| News-monitor scheduler | Render web/worker via `NEWS_MONITOR_SCHEDULER_WORKER_ROLE` |
| Scanner-preset scheduler | Render web/worker via `SCANNER_PRESET_SCHEDULER_WORKER_ROLE` |
| Alert scheduler | Render web/worker via `ALERT_SCHEDULER_WORKER_ROLE` |
| Notification redrive worker | Render web/worker (`notificationRedriveService.startWorker`) |
| BullMQ job consumers | Render jobs worker (`worker.js`) |
| Signal-outcome evaluator | Render web or signal-outcome worker (`SignalOutcomeService.startWorker`, Firestore lease) |
| TradingView MCP warmup | Render Node web service (`startWarmupScheduler`) |
| User price alert worker | Render web/worker (`UserPriceAlertService.startWorker`) |
| Job backlog monitor | Render Node web service (`jobBacklogService.startMonitor`) |
| Chat subscription scheduler | Render Node web service (`ChatSubscriptionSchedulerService.startWorker`) |

The canonical in-code list is `PROCESS_OWNED_WORK` in
`src/lib/workersTarget.js`, covered by `tests/unit/cloudflare-workers.test.js`.

### Runtime compatibility notes

- `firebase-admin`/Firestore (gRPC transport), BullMQ/ioredis (raw Redis
  TCP), and Telegraf **polling** are not available in the Workers runtime.
  Firestore-backed storage therefore stays off on Workers, and the routes
  above are gated rather than silently falling back to empty memory state.
- A Telegraf instance is constructed only as a Bot API client when
  `ENABLE_TELEGRAM_BOT=true` and `BOT_TOKEN` is present; it is never
  launched. Incoming Telegram updates are never received on Workers.
- Sentry native profiling (`@sentry/profiling-node`) cannot load in
  Workers; `SentryService` treats it as optional and skips only the
  profiling integration. Error capture is unaffected.
- Local prompt defaults are bundled at build time
  (`workers/api/build.mjs` injects `src/services/prompts/defaults/*.txt`
  into the bundle and the Workers build of the prompt loader reads from
  that map instead of the filesystem), so prompt resolution matches Node.
- The Workers bundle stubs `@sentry/node` with a no-op surface (the real
  SDK's OpenTelemetry/http instrumentation chain needs builtins that the
  Workers runtime cannot load dynamically). Sentry error capture is
  therefore **disabled on the Workers target**; use Workers Logs /
  observability there. The wrapper's fail-open guards keep every call
  site safe with the stub.
- In-memory state (rate limits, idempotency cache, news dedup, metrics
  counters) is per-isolate. Do not rely on Workers-target memory for
  correctness across isolates.
- The bundled Worker is ~4.2 MiB gzip (measured with
  `wrangler deploy --dry-run`), which exceeds the Workers Free plan size
  limit; use the Workers Paid plan for deployment, or trim the bundle
  (e.g. lazy-loading rarely used route groups) before considering Free.
- Work scheduled after a response is not guaranteed to run. The public
  endpoints above complete their delivery inside the request; anything
  that must outlive a request belongs to a Render owner above.

## Configuration and secrets

Non-secret settings live in `workers/api/wrangler.toml` (`[vars]`). Secrets
are Cloudflare secret bindings — never put them in `wrangler.toml`, examples,
logs, or shell history:

```bash
cd workers/api
pnpm exec wrangler secret put WEBHOOK_API_KEY
pnpm exec wrangler secret put BOT_TOKEN
pnpm exec wrangler secret put TELEGRAM_CHAT_ID
# Preview worker secrets are separate bindings:
pnpm exec wrangler secret put WEBHOOK_API_KEY --env preview
```

`wrangler secret put` prompts on the terminal (or reads stdin when piped);
the value is not echoed into committed config. The Worker entry copies
string bindings onto `process.env` before loading the Express app, which is
the configuration surface the existing services already read.

Required bindings depend on the channels you enable: `WEBHOOK_API_KEY` for
protected routes (always set it — protected writes must reject missing or
invalid keys, and the Workers target counts as production-like, so an
omitted `WEBHOOK_API_KEY` binding fails closed with
`503 WEBHOOK_API_KEY_UNSET` rather than leaving webhooks open),
`BOT_TOKEN` + `TELEGRAM_CHAT_ID` for Telegram delivery,
`WHATSAPP_API_URL`/`WHATSAPP_API_KEY`/`WHATSAPP_CHAT_ID` for WhatsApp, and
`DISCORD_WEBHOOK_URL` for Discord. Keep `ENABLE_TELEGRAM_BOT`,
`ENABLE_WHATSAPP_ALERTS`, and `ENABLE_DISCORD_ALERTS` aligned with the
bindings you actually provisioned.

`CABROS_DEPLOYMENT_TARGET=cloudflare-workers` is set by the Worker entry
point itself. Never set it on Render/Node services: it activates the
Workers route gate.

## Local validation

```bash
pnpm install --frozen-lockfile
cd workers/api
pnpm exec wrangler dev            # local workerd on http://localhost:8787
```

Then exercise the smoke checks below against `http://localhost:8787`.
`wrangler deploy --dry-run` additionally proves the bundle builds under the
Workers constraints (size, native-module and filesystem failures surface
here, not in production).

## Staged rollout, smoke test, and rollback

1. **Local**: `wrangler dev` + smoke checks pass (below).
2. **Preview deploy**: deploy the isolated preview worker and record the
   exact deployed version ID printed by Wrangler:
   ```bash
   pnpm exec wrangler deploy --env preview
   ```
   Run `workers/api/smoke.sh` against the preview URL with
   `WEBHOOK_API_KEY` in the environment (the script sends it via stdin,
   never argv) and compare the reported version against the deploy output
   before trusting the result.
3. **Shadow**: point a synthetic/test webhook source at the preview worker.
   The Render service stays primary; the Worker receives no production
   traffic yet. Confirm delivery to a test chat and the
   `x-cabros-deployment-target` header on `/api/status`.
4. **Cutover**: only after preview smoke passes, route the chosen traffic
   (e.g. a webhook sender URL) to the production Worker
   (`wrangler deploy`). Keep Render serving polling/schedulers/jobs —
   cutover moves HTTP ingest only, never process-owned work.
5. **Rollback**: point senders back at the Render service URL and/or roll
   the Worker back to the previous version
   (`wrangler rollback` / dashboard versions). No data migration is needed:
   Workers-target alerts were never persisted to Firestore, and gated
   routes never executed there. Re-run the smoke checks against Render to
   confirm recovery.

### Smoke checks (`workers/api/smoke.sh`)

Against any base URL (local, preview, production):

- `GET /healthcheck` → 200
- `GET /ready` → 200 or 503 with a parseable bootstrap payload (report which)
- `GET /openapi.json` → 200
- `GET /api/status` with a valid `x-api-key` → 200 and
  `x-cabros-deployment-target: cloudflare-workers` header
- `POST /api/webhook/alert` without a key → 401/403; with an invalid key →
  401/403 (protected writes still reject bad credentials)
- `POST /api/webhook/alert` with a valid key and an unsupported `channels`
  value → 400 (validation runs; nothing is delivered)
- `GET /api/jobs` with a valid key → 503 `WORKERS_TARGET_UNAVAILABLE`
  (gated routes stay gated)

The script prints one line per check plus the probed base URL, exits
non-zero on the first failure class it finds, and never prints the API key.
Delivery to a real channel is verified separately with a synthetic alert to
a test chat — the smoke script deliberately delivers nothing.
