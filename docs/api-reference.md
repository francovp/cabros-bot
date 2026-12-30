# API Reference & System Endpoints

[← Back to README](../README.md)

This document details the core system status, health, and authentication endpoints.
For specific domain APIs, see:
- [Webhook Alerts API](webhooks.md)
- [Asynchronous Analysis Jobs API](jobs.md)
- [Stored Alerts API](alerts.md)
- [Signal Outcomes API](signal-outcomes.md)
- [News Monitoring API](news-monitor.md)

## API Endpoints

The canonical API contract is served publicly at [`/openapi.json`](http://localhost:80/openapi.json), with interactive Swagger UI at [`/docs`](http://localhost:80/docs), and the operator console at [`/admin`](http://localhost:80/admin). Use those endpoints for request schemas, response shapes, examples, and the current route inventory. Protected `/api` operations still require `x-api-key`; documentation and admin console assets are exempt from the global rate limit budget and never expose configured credentials.

### GET /livez and GET /readyz

`GET /livez` returns `200 {"status":"alive","uptimeMs":42500}` without dependency I/O, including during drain. `GET /readyz` returns `200` with `status: "ready"` or `503` with `status: "not_ready"` and a `checks` array of `{name, status}`. Both web probes are public and exempt from the API rate limiter. Query parameters are ignored and no request body is needed.

Readiness combines bootstrap completion, the current process drain flag, and the existing cached, bounded dependency probes for Firestore, Gemini, TradingView MCP, Binance and Telegram. Names match those probes; `bootstrap`, `processLifecycle` and `dependencies` expose aggregate gates. Each check is `ready`, `unconfigured` (dependency skipped), or `fail`. At least one considered dependency must be healthy and every considered dependency must be healthy; all dependencies disabled returns 503, preserving the existing dependency-readiness verdict. Dependency results share the existing five-second cache; bootstrap and drain are checked after collection on every request. Provider errors and configuration are never exposed.

Telegram being intentionally disabled in previews/API-only mode alone does not fail the web probe. Failed required Telegram startup still fails bootstrap. Worker health stays heartbeat-based; no worker HTTP listener is added. Existing `/healthcheck` and `/ready` response contracts and the production `healthCheckPath` remain unchanged. Operators can evaluate the new probes before changing platform routing; `/livez` is the dedicated liveness surface for new consumers.

Example degraded response:
```json
{"status":"not_ready","checks":[{"name":"bootstrap","status":"ready"},{"name":"processLifecycle","status":"fail"},{"name":"dependencies","status":"ready"},{"name":"firestore","status":"ready"}]}
```

### GET /healthcheck

Liveness health check endpoint. The default behavior returns 200 with `uptime` only.

When called with `?deep=true`, the endpoint reuses the existing channel readiness logic from `/api/status` dependencies and returns 200 when every enabled channel is ready, or 503 when any enabled channel is degraded. Disabled channels are treated as healthy (not required). The endpoint is never API-key protected.

**Default response (200):**
```json
{"uptime":"..."}
```

**Deep response (200 — all enabled channels ready):**
```json
{
  "status": "healthy",
  "uptime": 42.5,
  "channels": {
    "telegram": { "enabled": true, "ready": true, "status": "ready" },
    "whatsapp": { "enabled": false, "ready": false, "status": "disabled" },
    "discord": { "enabled": false, "ready": false, "status": "disabled" }
  }
}
```

**Deep response (503 — enabled channel degraded):**
```json
{
  "status": "degraded",
  "uptime": 42.5,
  "degradedChannels": ["whatsapp"],
  "channels": {
    "telegram": { "enabled": true, "ready": true, "status": "ready" },
    "whatsapp": { "enabled": true, "ready": false, "status": "error", "error": "Missing WHATSAPP_API_KEY" },
    "discord": { "enabled": false, "ready": false, "status": "disabled" }
  }
}
```

### GET /ready

Public bootstrap-readiness endpoint for deployment traffic cutover. It returns `503` while startup is pending or failed, and `200` only after the required bootstrap components are ready. Telegram is `disabled` when the bot is disabled or the environment is a preview; the news monitor is `disabled` when it is not enabled. Readiness checks bootstrap completion only and does not continuously ping external providers, avoiding restart loops caused by transient dependency outages.

Configure the deployment platform health check to use `/ready` (`healthCheckPath` in `render.yaml`; Railway's service healthcheck path should use the same value). Keep `/healthcheck` for process liveness.

The protected `/api/status` response includes the same non-sensitive state under `readiness`.

**Ready response:**
```json
{
  "status": "ready",
  "ready": true,
  "components": {
    "telegramBot": { "status": "disabled" },
    "notificationServices": { "status": "ready" },
    "newsMonitor": { "status": "disabled" }
  }
}
```

Pending and failed bootstrap states use the same body shape with HTTP `503`; failed responses include a sanitized `error` message.

### Dependency readiness probes (`?depth=readiness` / `?depth=dependencies`)

Bootstrap completion only proves the process started. It says nothing about whether Firestore, Gemini, TradingView MCP, Binance, and the Telegram bot are reachable right now — so a running process with a dead Firestore connection or an expired Gemini key still passes both `/healthcheck` and `/ready` and keeps receiving traffic it cannot serve.

Two opt-in `depth` values add bounded external dependency probes:

| Surface | Question | Degraded result |
| :--- | :--- | :--- |
| `GET /healthcheck` | Is the process alive? | never |
| `GET /healthcheck?deep=true` | Are the enabled **notification channels** ready? | `503` |
| `GET /ready` | Did **startup bootstrap** complete? | `503` |
| `GET /healthcheck?depth=readiness` | Are external **dependencies** healthy (advisory)? | `200` with `ready: false` |
| `GET /ready?depth=dependencies` | Bootstrap **and** dependencies, traffic-gating? | `503` |

Both probes run the same five checks **in parallel**, each with a bounded 1–5 second timeout (default 3s, clamped). Disabled features are reported as `skipped: true` and excluded from the verdict, so the payload works unchanged in preview, development, and production. No new environment variable is required. A probe is only scheduled when its feature flag is enabled, so a deployment that does not use Gemini never pays for a Gemini probe and never fails one.

`/ready?depth=dependencies` **layers** on the bootstrap gate rather than replacing it: the verdict is `bootstrap.ready AND dependencies.ready`, and the response echoes `status`, `components`, and `bootstrapReady`. A replica that has not finished bootstrapping therefore never reports 200 to a load balancer, no matter how healthy its providers are.

Results are memoized for 5 seconds and concurrent requests are single-flighted, so a load balancer polling every few seconds cannot fan out to Gemini, Binance, and TradingView on every hit from every replica. A degraded dependency that is switched on but not configured (`firestore_not_configured`, an expired service account) counts as a failure rather than a skip, because the feature is supposed to be working.

All surfaced `error` strings pass through the shared log redaction layer, and the Gemini key is sent in the `x-goog-api-key` header rather than the query string, so a provider error can never disclose a credential on this unauthenticated surface.

**Why the advisory surface never returns 503.** A readiness probe wired into a load balancer restarts or evicts replicas that fail it. If a transient Gemini timeout or a Binance `451` flipped the HTTP status, one flaky third party would pull every healthy replica out of rotation and turn a partial degradation into a full outage — precisely the failure mode the probe exists to detect. The default surface is therefore **observability only**: it always returns `200` and reports degradation in the body's `ready` field, for alerting and dashboards. Operators who *want* dependency health to gate traffic opt into `/ready?depth=dependencies`, which fails closed. Default to alerting on `ready: false`; reserve the 503 variant for deployments that can tolerate losing all capacity when a provider is down.

**Advisory response (`?depth=readiness`, always HTTP 200):**
```json
{
  "ready": true,
  "failClosed": false,
  "checkedAt": "2026-08-31T02:30:00.000Z",
  "latencyMs": 412,
  "dependencies": {
    "firestore": { "ready": true, "backend": "firestore", "latencyMs": 53 },
    "gemini": { "ready": true, "backend": "gemini", "latencyMs": 124 },
    "tradingViewMcp": { "ready": true, "backend": "tradingview_mcp", "latencyMs": 18 },
    "binance": { "ready": true, "backend": "binance", "latencyMs": 36 },
    "telegram": { "ready": true, "backend": "telegram", "latencyMs": 22 }
  }
}
```

A degraded dependency reported alongside a disabled feature — still HTTP `200`:
```json
{
  "ready": false,
  "failClosed": false,
  "latencyMs": 3011,
  "dependencies": {
    "gemini": { "ready": false, "latencyMs": 3001, "error": "timeout_after_3000ms" },
    "telegram": { "ready": false, "enabled": false, "skipped": true, "reason": "telegram_disabled" }
  }
}
```

The fail-closed variant (`/ready?depth=dependencies`) returns the same body with `failClosed: true` and HTTP `503` when any considered dependency is unhealthy.

Probes never throw and never block: a transient provider failure surfaces a per-dependency `error` string and a `ready: false` verdict without affecting webhook ingest, notification dispatch, or any other production path. Bare `/healthcheck` and bare `/ready` keep their existing contracts and never run provider probes.

### GET /api/status

Machine-readable runtime status for operational tooling. This endpoint uses the same `WEBHOOK_API_KEY` protection as other `/api` endpoints when that environment variable is configured. Send the key with the `x-api-key` header.

The response intentionally exposes only non-sensitive booleans and metadata: service identity, version, commit, environment, feature-flag state, delivery channel readiness, and dependency readiness/configuration status. Secret values such as bot tokens, API keys, DSNs, chat IDs, and provider URLs are not returned.

The response also exposes deployment build metadata under `build`:
- `commit`: Short 7-character commit SHA of the deployed revision, or `null` if unresolvable.
- `full`: Full commit SHA when provided by platform-injected variables, otherwise `null`.
- `repo`: Repository owner/slug (e.g. `francovp/cabros-bot`), or `null`.
- `platform`: Deployed platform identity (`render`, `vercel`, `railway`), or `'unknown'`.
- `environment`: Derived runtime environment (`production`, `preview`, `development`), or `'unknown'`.
- `startedAt`: ISO-8601 timestamp when the process started.
- `uptimeSeconds`: Integer seconds since process start (`process.uptime()`).

When `ENABLE_NEWS_MONITOR=true`, `dependencies.newsMonitorCache` reports cache readiness, deduplication mode and backend, plus hit/miss totals, hit rate, current non-expired entries, evictions, approximate memory usage, and the last hit/miss timestamps. The block is omitted when the news monitor is disabled. These counters are process-local and reset on restart; the memory figure estimates serialized payload size plus key and entry overhead for resident entries, including expired entries still held until retrieval or cleanup. Durable deduplication readiness remains available under `dependencies.newsMonitorDedup`.

For `ENABLE_NEWS_MONITOR=true`, the payload also reports the primary LLM dependency used by that flow as `dependencies.newsMonitorLlm`, including the resolved provider (`gemini`, `azure`, or `openrouter`) and whether that provider is actually configured for runtime use. When `FORCE_BRAVE_SEARCH=true`, the payload also exposes `dependencies.braveSearch` so the forced search path can be monitored independently of Gemini. When `ENABLE_GEMINI_GROUNDING=true` and `MODEL_PROVIDER=gemini`, `dependencies.gemini` requires both `GEMINI_API_KEY` and `GEMINI_MODEL_NAME`, matching the runtime path used for grounded alert generation. `dependencies.geminiQuota` reports whether a Gemini quota cooldown is active, bounded remaining cooldown duration, trigger counters, Brave search fallback events during cooldown, and grounding request telemetry counters (`totalRequests`, `successRequests`, `failureRequests`, `timeoutRequests`) without exposing prompts, error bodies, or provider credentials. `dependencies.groundingCoalescing` reports the bounded equity-alert search sharing window and hit/miss/failure counters. Firestore readiness treats `GOOGLE_APPLICATION_CREDENTIALS` as configured only when the referenced credential file exists and is readable.

When `ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION=true`, `featureFlags.tradingViewVolumeConfirmation` reports the gate value and `dependencies.tradingViewVolumeConfirmation` reports readiness only when the configured TradingView MCP endpoint and its parent MCP enrichment gate are active.

TradingView dependency readiness is runtime-derived and fail-open: `configured` reflects the effective endpoint, while `status` starts as `unknown` and changes to `ready` or `degraded` after an MCP operation. `lastErrorCategory` is sanitized to categories such as `timeout`, `http_5xx`, `http_4xx`, `invalid_response`, `provider_unavailable`, `upstream_tool_error`, `not_found`, or `request_failed`; terminal provider outages do not consume the retry chain, and `lastHttpStatusCode` exposes the last observed HTTP status without returning provider response bodies or URLs from `/api/status`.

When `ENABLE_FIRESTORE_JOB_STORAGE=true`, `featureFlags.firestoreJobStorage` reports the async-job persistence gate and `dependencies.firestoreJobStorage` reports readiness using the configured Firestore credentials. The legacy `ENABLE_FIRESTORE_ALERT_STORAGE=true` gate also reports job storage as enabled because it activates the same runtime persistence path.

`featureFlags.newsMonitorTestMode` reports `ENABLE_NEWS_MONITOR_TEST_MODE` without changing the news monitor's existing test-mode behavior.

`featureFlags.messageFooterMetadata` reports the `ENABLE_MESSAGE_FOOTER_METADATA` setting. It defaults to `true` and is disabled only when the environment variable is explicitly set to `false`.

When `ENABLE_ALERT_SIGNAL_REPEAT_SUPPRESSION=true`, `/api/webhook/alert` suppresses duplicate channel delivery for the same `(exchange, symbol, timeframe, side)` signal within a cooldown window of `ALERT_SIGNAL_COOLDOWN_BARS` bars (default `1`). Suppressed requests still return 200 with `suppressedRepeat: true`, empty `results`/`deliveredChannels`, and remain persisted with a suppression marker so replay and audit stay complete. Opposite-side flips always deliver; storage failures fail open to normal delivery. `featureFlags.alertSignalRepeatSuppression` reports the gate and `dependencies.alertSignalRepeatSuppression` exposes non-sensitive counters (`suppressedCount`, `lastSuppressedAt`, `activeTrackedSignals`).

When `ENABLE_ALERT_CROSS_TF_SUPPRESSION=true`, `/api/webhook/alert` additionally collapses cross-timeframe duplicates: a signal whose `(exchange, symbol, side)` already fired inside `ALERT_CROSS_TF_WINDOW_MS` (default `60000`, `0`-`600000`) on a **different** timeframe skips channel delivery. This covers the pattern CB-230 cannot see, where the same symbol fires the same direction on `D` and `240` seconds apart. The first signal to arrive is delivered and the later one is collapsed into it, so the response carries `suppressedRepeat: true` plus `suppressionReason: "cross_timeframe_duplicate"`, with empty `results`/`deliveredChannels`, and the alert is still persisted with the marker. Opposite-side flips are never collapsed, and a delivered flip clears the stale opposite-side entry. The store is keyed per `(channel, destination)` — the request's `telegramChatId`/`telegramThreadId`, `whatsappChatId` or `discordWebhookUrl` override, else the channel default — so a reservation for one chat never suppresses a signal routed to another, and a request is collapsed only when every requested destination is already held (otherwise it is delivered, narrowed to the still-available channels). Reservations are provisional: any destination whose delivery produced nothing (failed channel, thrown dispatch, or no enabled channel at all) is released again, so an undelivered leg cannot swallow the next signal on another timeframe; the reservation is kept only while the dead-letter redrive queue owns the retry. Signals whose raw timeframe token does not map exactly (for example `3M`) never enter the store. Store read/write failures fail open to normal delivery, and the in-process store is per replica. `featureFlags.alertCrossTimeframeSuppression` reports the gate; `dependencies.alertCrossTimeframeSuppression` exposes non-sensitive `windowMs`, `suppressedCount`, `lastSuppressedAt`, and `activeTrackedSignals`.
When `ENABLE_ALERT_SYNTH_BURST_AGGREGATION=true`, `/api/webhook/alert` buffers a parsed TradingView signal for `ALERT_BURST_WINDOW_MS` and collapses alerts that share the same direction **and** identical notification routing into a single "⚡ Regime shift" message per channel. Alerts are grouped by direction only — a market-wide burst spanning crypto and equities is one event, and each symbol's exchange and timeframe are listed in the message. Requests that reach `ALERT_BURST_MIN_SIGNALS` inside the window return `200` with `aggregated: true`, the shared `burstAggregateId`, `burstSignalCount`, and the single aggregate set of `results`/`deliveredChannels`; every constituent alert is still persisted individually with the same `burstAggregateId`, so outcome analytics keep per-symbol granularity. A window that closes below the minimum, a direction that never matches, a `symbolRoutes` request, and unparsed text all take the normal individual path (only the window latency is added). Any store, dispatch or shutdown failure releases held alerts to individual delivery — aggregation can lose noise reduction, never an alert. `featureFlags.alertBurstAggregation` reports the gate and `dependencies.alertBurstAggregation` exposes non-sensitive counters (`openWindows`, `windowMs`, `minSignals`, `aggregatedBurstCount`, `aggregatedSignalCount`, `aggregatedFailoverCount`, `releasedSignalCount`, `lastAggregatedAt`, `lastWindowClosedAt`), which are process-local and reset on restart.

`dependencies.signalClassClassification` exposes in-memory counters for signal classification on the `POST /api/webhook/alert` ingest path. `featureFlags.signalClassMarker` only states that the badge marker is *allowed* to render; this block states whether alerts are *actually* being classified, so a silent regression back to 100% `unknown` is detectable instead of looking healthy. The section is omitted entirely until at least one alert has been classified and resets on process restart, mirroring the `firestoreWriteMetrics` pattern. Counters report `totalAlerts`, `classifiedAlerts`, `unknownAlerts`, `populationRate` (`classifiedAlerts / totalAlerts`, so a sustained `0` means nothing is being classified), and a per-class `byClass` breakdown. Only enum class names and counts are exposed — never alert text, symbols, or chat IDs. Historical records are **not** backfilled; the counters describe the current process window only.

`dependencies.firestoreWriteMetrics` exposes in-memory per-domain Firestore write counters for `AlertStorageService.saveAlert`/`saveReplayAttempt` and `JobRepository.save`. The section is omitted entirely until at least one write has been recorded and resets on process restart, mirroring the existing `deliveryMetrics` pattern. Counters report `writesAttempted`, `writesSucceeded`, `writesFailed`, overall `successRate`, and a per-domain `byDomain` breakdown with sanitized counts so silent persistence failures can be detected without exposing provider responses or credentials.

`dependencies.persistentWriteHealth` is always present and reports bounded process-local success/failure counts for `alertStorage`, `signalOutcomes`, `notificationRedrive`, and `newsDedup`. Each domain is `unconfigured` until a write is observed, `degraded` when the latest 100 attempts fail above 5% or any failure occurred in the last five minutes, and otherwise `ok`. The domain also exposes last-success/failure timestamps and one of four closed failure categories; provider messages and payloads are never returned. Counters reset on process restart. Sustained failures page Sentry once per active domain/category incident after at least 50 attempts and a failure rate above 20%, then re-arm after recovery.

### Firestore read health (issue #1285)

Write counters alone could not detect a total read-path outage: every alert write could succeed while every ordered stored-alert read was rejected, and `dependencies.firestore.ready` still returned `true` because `configured` only validates credential *shape*.

`dependencies.firestoreReadMetrics` is the independent read-side counter set, omitted until at least one read has been recorded and reset on process restart. It reports `readsAttempted`, `readsSucceeded`, `readsFailed`, overall `successRate`, a per-domain `byDomain` breakdown, `consecutiveReadFailures`, `lastReadAt`, `lastReadFailureAt`, and a sanitized `lastErrorCategory`.

`readHealth` is the field that drives readiness:

| Value | Meaning | `dependencies.firestore.ready` |
| :--- | :--- | :--- |
| `unknown` | No read observed yet — no evidence, not a failure | unchanged (`enabled && configured`) |
| `healthy` | Last read succeeded | unchanged |
| `degraded` | Consecutive-failure streak is non-empty | **`false`**, `status: "degraded"` |

While degraded, `dependencies.firestore` additionally carries `readsFailed`, `consecutiveReadFailures`, `lastReadErrorCategory`, and `lastReadFailureAt`. Read health recovers on the first successful read without a process restart.

`lastErrorCategory` is drawn from a closed, sanitized enum — `uninitialized`, `failed_precondition`, `permission_denied`, `unauthenticated`, `unavailable`, `deadline_exceeded`, `not_found`, `resource_exhausted`, `invalid_argument`, `aborted`, `internal`, `unknown_error`. The provider message is **never** returned: Firestore embeds the fully-qualified project/database path and the index definition in it, so both go to the log only.

### Stored-alert `503 STORAGE_UNAVAILABLE`

Stored-alert read endpoints answer `503` with a machine-readable `category` so a rejected query is distinguishable from a credential failure without a Cloud Logging session:

| `category` | Meaning | Fix |
| :--- | :--- | :--- |
| `uninitialized` | The Firestore client never built | Check `FIREBASE_SERVICE_ACCOUNT_JSON` / `GOOGLE_APPLICATION_CREDENTIALS` and the project id |
| `failed_precondition` + `missingIndex: true` | Client was fine; the **query** was rejected for a missing composite index | Deploy the indexes declared in `firestore.indexes.json` |
| `failed_precondition` | Query rejected for another precondition | Inspect the logged provider message |
| `permission_denied` | IAM or Firestore security rules rejected the call | Check service-account roles and `firestore.rules` |
| `unavailable` / `deadline_exceeded` | Backend unreachable or over deadline | Usually transient; retry |
| `resource_exhausted` | Quota or rate limit | Back off and check quotas |

`category` and `missingIndex` are omitted when the failure could not be classified, so consumers must treat them as optional.

`GET /ready?depth=dependencies` runs the same indexed `alerts` read (bounded to one document) in its Firestore probe, so a missing index fails the gate closed instead of only surfacing on the admin console. The probe replaced `listCollections()`, which is a metadata call that never executes a collection query and therefore could not observe this class of fault. See [Observability & Monitoring](monitoring.md) and [Troubleshooting](troubleshooting.md).

`featureFlags.cloudflareAig` reports `ENABLE_CLOUDFLARE_AIG`, while `dependencies.cloudflareAig` reports Cloudflare AI Gateway readiness **including whether the gateway is actually in the runtime request path**. `dependencies.cloudflareAig.provider` is the selected `MODEL_PROVIDER` and `dependencies.cloudflareAig.routed` reports whether that provider is `cloudflare`.

`ENABLE_CLOUDFLARE_AIG` is a telemetry-visibility flag only; it does not route LLM traffic — `MODEL_PROVIDER` does. Setting the flag plus credentials while another provider is selected leaves every request on that provider, so the block reports `ready: false` with `status: "inactive"` rather than claiming readiness. `status` is `ready` only when the gateway is enabled, credentialed, and routed; `misconfigured` when it is routed but credentials are missing; `disabled` when the flag is off.

`notificationChannelIntent` reports the operator-intent view of notification channel configuration (`telegram`, `whatsapp`, `discord`). It mirrors `NotificationChannel.isConfigured()`: a channel counts as `configured` when its enable flag is set **and** its required credentials/chat id/webhook are present — the same `ready` semantics `dependencyStatus` already uses. A channel with a webhook URL present but its enable flag off therefore reports as **not** configured, which is the same verdict the zero-channel admin page reaches because both call that one method. The view answers the question the zero-channel page exists to raise — a channel the operator never set up (`unconfigured`) versus one that is set up but currently failing. The page reports the same two sets, so an operator can reconcile an alert from the page and `/api/status` without inspecting credentials. Only channel names are exposed; never tokens, webhook URLs, or chat IDs.

`adminPaging` reports whether operator pages are actually landing, which channel readiness cannot: a readiness block says `ready` from configuration alone, so it reports `ready` for a channel that is failing 100% of live sends. Operator pages (delivery-failure and zero-channel) are sent over the non-recursive admin path — the Telegram admin chat first, then the other operator-configured channels — and when the primary destination fails the fallback prefers whichever candidate's observed delivery health is best (`healthy` → `unknown` → `degraded` → `failing`, with a deterministic `discord`-then-`whatsapp` tie-break). A channel the operator never configured is never used, so no phantom page is produced. The block is omitted until a `NotificationManager` exists and exposes `status` (`unknown` before the first attempt, `ready` once a page landed, `degraded` when every page failed on every operator channel), `attempts`/`successes`/`failures`, `consecutiveFailures`, `lastSuccessAt`/`lastFailureAt`, `lastSuccessChannel`, `lastErrorCategory`, a truncated sanitized `lastError`, `fallbackEnabled`, and `fallbackChannels`. `consecutiveFailures` is the signal external uptime monitoring can page on. Admin paging never re-enters the broadcast dispatch path, so it cannot inflate `deliveryMetrics` or the dead-letter queue, and no destination value is ever exposed.

### GET /api/delivery-incidents

Retained, read-only timeline of observed degradation and recovery transitions for `admin-paging` and `delivery:<channel>` (`delivery:telegram`, `delivery:whatsapp`, `delivery:discord`). Gated by `admin.viewer` (or admin API key). Destination IDs, credentials, and raw provider error bodies are never persisted or returned.

- **Thresholds & Evidence**: Uses the same health classification as `DeliveryMetricsService` (`failing`, `degraded`, `healthy`, `unknown`) and `adminPaging`. `unknown` and stale evidence (`stale: true` when `lastObservedAt` exceeds `staleAfterMs`) are never treated as recovery.
- **Cursor Pagination**: Pass `nextCursor` as `cursor` on subsequent polls to page forward over retained history (`limit` 1–100, default 50). Returns `503 PERSISTENCE_UNAVAILABLE` (`historyAvailable: false`) if Firestore is uninitialized, and reports `samplingGaps` explicitly when gaps exceed `samplingGapThresholdMs`.
- **Operator follow-up example (grouping notifications by `incidentId`)**:

```js
// Poll forward from the last saved cursor and group transitions by incidentId
let cursor = loadSavedCursor();
const groupedByIncident = new Map();

do {
  const url = new URL('/api/delivery-incidents', baseUrl);
  if (cursor) url.searchParams.set('cursor', cursor);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${viewerToken}` } });
  const page = await res.json();

  for (const tr of page.transitions) {
    const group = groupedByIncident.get(tr.incidentId) || {
      incidentId: tr.incidentId,
      component: tr.component,
      onsetAt: tr.incidentOnsetAt,
      runbookRef: tr.runbookRef,
      transitions: [],
    };
    group.transitions.push(tr);
    groupedByIncident.set(tr.incidentId, group);
  }
  cursor = page.nextCursor;
} while (cursor);
```

When `ENABLE_EQUITY_MARKET_DATA=true`, `dependencies.equityMarketData` reports Twelve Data readiness and the supported `BATS`/`NASDAQ`/`NYSE`/`AMEX`/`NYSE ARCA`/`FX_IDC`/`SPCFD` exchanges without exposing the API key. Signal outcome tracking uses `/quote` for missing entry prices and `/time_series` for bounded historical bars; provider, timeout, malformed-data, and quota failures mark equity outcomes unavailable without blocking alert delivery. Extended-hours data is excluded by default. Confirm current Twelve Data plan limits and licensing before production use: [pricing](https://twelvedata.com/pricing), [US equities coverage](https://support.twelvedata.com/en/articles/9935903-us-equities-market-data), and [commercial usage](https://support.twelvedata.com/en/articles/5332349-commercial-and-personal-usage).
`dependencies.signalOutcomeWorker` reports the scheduler role, shutdown state, cadence/budgets, active entry-price chains, and the last-sweep heartbeat counters (`lastRunAt`, scanned, pending, evaluated, and error counts). The `worker` role is intended for the dedicated Render service; set the web service role to `disabled` during cutover so only one scheduler is active. A disabled local scheduler reports `ready: false` and `status: "disabled"` because it is not the process evaluating outcomes.

The dedicated worker also persists the same non-sensitive heartbeat to `workerHeartbeats/signal-outcome` in Firestore. Heartbeat writes fail open and never block alert delivery.
`featureFlags.firebaseRemoteConfig` reports `ENABLE_FIREBASE_REMOTE_CONFIG`. This is server-side Remote Config: the Firebase Admin SDK loads the published template with `initServerTemplate()` from the `firebase-server` namespace, while no Firebase Web/Client SDK configuration is involved. `dependencies.firebaseRemoteConfig` exposes only `enabled`, `configured`, `ready` (true only after a successful, fresh template load), `templatePublished` (true only after at least one successful load; `enabled` + `configured` alone means the loader is wired up but serving no remote values), `status` (`ready`, `degraded`, `unknown`, `misconfigured`, or `disabled`), `source` (`remote`, `environment`, `default`, or `disabled`), `templateVersion`, `lastSuccessfulLoad`, `lastErrorCategory` (including `template_not_published` when the `firebase-server` namespace has no template yet, distinct from a transient `load_failed`), `consecutiveFailures`, and bounded loader settings; it never returns remote parameter values or credentials.

`GET /api/capabilities` is an alias for the same payload.

`featureFlags.firebaseAdminAuth` reports `ENABLE_FIREBASE_ADMIN_AUTH`, the gate for opt-in Firebase ID-token authentication on the browser admin console. `dependencies.adminAuth` reports the shape and observed health of that trust domain: `provider`, `signIn`, `browserConfigConfigured` (the console can render a sign-in form), `verifierConfigured` (the server holds credentials to verify tokens), `apiKeyFallbackConfigured` (the legacy `WEBHOOK_API_KEY` path is still accepted), `ready`, `status`, and the `verificationSuccessCount`/`verifierUnavailableCount`/`consecutiveFailures` counters with `lastSuccessAt`/`lastUnavailableAt`.

`verifierConfigured` is credential **shape** only, so `ready` is never derived from it — the same rule this service already applies to `firebaseRemoteConfig.ready`, `equityMarketData.ready`, and Firestore `readHealth`. `ready` is true only after a `verifyIdToken()` call has actually succeeded in this process, and `status` is `disabled` (gate off), `misconfigured` (gate on without verifier credentials), `unverified` (shape complete, no sign-in observed yet), `ready`, or `degraded`. Gate state and knowably-absent credentials take precedence over observed health, counters reset on process restart — so `unverified` is the normal state right after a deploy — and a successful verification clears `consecutiveFailures` without needing a restart.

`degraded` is a defensive state ranked below `misconfigured`, so it is only ever reported while `verifierConfigured` is `true`: the credentials are shaped correctly but the Firebase Admin SDK still could not produce an Auth instance. A deployment with no verifier credentials at all reports `misconfigured` and hides its `verifierUnavailableCount` behind that verdict, so do not read a growing `verifierUnavailableCount` alongside `status: "misconfigured"` as a live outage.

A **rejected** bearer token never records a failure. `verifyIdToken()` rejects an expired token, a revoked token, a wrong-project token, and a random `Bearer <garbage>` string with the same indistinguishable rejection, so recording it would let any unauthenticated caller force a false `degraded` verdict with a single request. Only verifier unavailability (`ADMIN_AUTH_UNAVAILABLE`) degrades the dependency. A verified token that simply lacks an admin role is recorded as a success, because the token verified and the role decision is an authorization outcome.

`dependencies.adminAuth` returns booleans and counters only. The Firebase Web configuration is served by `/admin/auth-config` and is never echoed into a status payload, and `/api/public/status` does not include this block at all.

When configured, `featureFlags.binanceTrading` and `dependencies.binanceTrading` expose only the non-sensitive execution gate, selected `testnet`/`demo`/`live` environment, allow-listed symbols, and readiness state.

`featureFlags.binanceOrderAudit` reports `ENABLE_BINANCE_ORDER_AUDIT` (environment value or Remote Config override), and `dependencies.binanceOrderAudit` reports the audit trail's readiness, Firestore collection, and retention days:

```json
"binanceOrderAudit": {
  "enabled": false,
  "configured": true,
  "ready": false,
  "status": "disabled",
  "collection": "binanceOrderAudit",
  "retentionDays": 30
}
```

`configured` reports Firestore credential readiness independently of the gate, so the pair is diagnostic rather than redundant: `enabled: false` with `configured: true` means "audit is off although credentials exist" (turn it on when you want the trail), while `enabled: true` with `configured: false` reports `status: "misconfigured"` — orders still execute but produce **no** audit record, which is the state worth alerting on. `status` is `ready` only when both hold. `ready` is credential readiness only (`enabled && configured`) and does not prove a write has succeeded, since audit writes are fail-open and a failed write is dropped with a warning. The block never exposes an operator identifier (stored only as a PBKDF2 hash), an exchange credential, or an API key. See [Environment Configuration](environment-configuration.md#binance-order-mutation-audit).

### GET /api/public/status

Public, unauthenticated, secrets-free status snapshot for external monitoring widgets, status pages, and trader self-checks. No API key is required and the endpoint is mounted before the global rate limiter so monitoring traffic never consumes the ordinary bucket. The endpoint returns:

`status.lastUpdated` timestamps the cached dependency and channel snapshot (up to 30 seconds old); `status.ok` and `status.shuttingDown` reflect the current process lifecycle on each response.

```json
{
  "service": { "name": "cabros-bot", "version": "0.1.0" },
  "status": {
    "ok": true,
    "uptimeSeconds": 42319,
    "lastUpdated": "2026-08-27T19:30:00.000Z",
    "shuttingDown": false
  },
  "channels": { "enabled": ["telegram"] },
  "dependencies": {
    "gemini":      { "ready": true },
    "tradingview": { "ready": true },
    "firestore":   { "ready": true }
  }
}
```

The snapshot is cached for 30 seconds per process. The endpoint returns HTTP `503` with `code: "SERVICE_NOT_READY"` while the process is still bootstrapping or shutting down; otherwise it returns `200`. Build commit, environment, configuration values, per-channel counters, feature flags, admin chat IDs, the `WEBHOOK_API_KEY`, Sentry DSN, Firebase project ID, and per-feature cost data are intentionally omitted.

### Browser admin authentication

`/admin` is public shell content. With `ENABLE_FIREBASE_ADMIN_AUTH=false` (the default), it keeps the existing session-only `WEBHOOK_API_KEY` console flow. With the flag enabled, the shell shows Firebase email/password sign-in, keeps an API-key field only in memory for API-key-only webhook/news-monitor operations, and does not read or write that key to browser storage. `/admin/auth-config` returns only the public Firebase Web configuration needed by the client.

Both credential controls are native `<form>` elements with a submit handler, so Enter signs in or saves the key and the browser performs constraint validation before the Firebase SDK or session storage is reached. The email field is `type="email"` and `required`, the key field is `required` (an all-whitespace key is refused too, which native `required` alone accepts), and every field carries a stable `name` plus an explicit `label`/`for` pairing. A rejected credential pair is reported once through `#auth-credentials-error`, which both credential inputs reference with `aria-describedby`, with `aria-invalid` cleared on the next edit.

Neither form has an `action`, so a submit the client did not handle would perform a native `GET` and place the credentials in the URL. Both submit listeners are therefore attached before either card is revealed and always cancel the submission; readiness (`initializeApp` plus `setPersistence` having resolved) gates only the authentication call, and the credential card is not shown at all when Firebase auth is unconfigured. Error text is always a fixed string: submitted credentials are never echoed into a message, a log, or a URL. The legacy key remains session-only and is still sent as the `x-api-key` request header.

The server verifies Firebase ID tokens with revoked-token checks enabled. Custom claims may use `roles: ["admin.viewer"]`, `roles: ["admin.operator"]`, `adminRole`, `role`, or the equivalent `admin.viewer`/`admin.operator` boolean claims. Viewers can read status, alerts, analytics, exports, scanner presets, and job metadata; operators can perform the existing preset, replay, and job actions. The legacy API-key path remains available for machine clients. Protected webhook and news-monitor routes remain API-key-only.

When Firebase auth is enabled, configure `FIREBASE_SERVICE_ACCOUNT_JSON` or `GOOGLE_APPLICATION_CREDENTIALS` for server-side Admin SDK token verification, plus the public browser settings listed above. `GOOGLE_APPLICATION_CREDENTIALS` accepts either a service-account key or an Application Default Credentials document (`authorized_user` from `gcloud application-default login`, or `external_account` workload identity); the latter types carry no project id, so `FIREBASE_PROJECT_ID` is required on that path. `FIREBASE_SERVICE_ACCOUNT_JSON` accepts service accounts only. Do not put service-account JSON or ID tokens in browser config, Postman variables, logs, or client error messages.

The public browser configuration may also include `FIREBASE_STORAGE_BUCKET`, `FIREBASE_MESSAGING_SENDER_ID`, and `FIREBASE_MEASUREMENT_ID`; these values are not service-account credentials.

### Firebase Hosting for Admin Console

The console uses self-hosted Vue 3 components for contract-driven forms and readable response cards and tables. Query filters, nested request options, lists, and job variants are editable without JSON. Existing Firebase roles, API-key transport, confirmations, and request deadlines still apply. The responsive theme includes keyboard focus states and a skip link.

`src/admin/admin-components.js` contains the visual editors and result components. It uses Vue render functions with the self-hosted runtime, so no browser template compiler, CDN, or CSP relaxation is required. `pnpm run build:hosting` refreshes the runtime from the locked dependency and copies the admin assets to `public/admin/`; do not edit generated runtime or hosting copies directly.

The `/admin` console is deployed as a static site on Firebase Hosting for the `cabros-bot` project (`https://cabros-bot.web.app/admin`):

- **Build & Artifacts**: `pnpm run build:hosting` synchronizes static console assets from `src/admin/` to `public/admin/` and generates the root redirect `public/index.html`. `firebase.json` defines the hosting root (`public`), ignore patterns, rewrite rules (`/admin/**` -> `/admin/index.html`), and `no-cache` cache-control headers.
- **Backend API Connectivity**: When hosted on Firebase Hosting (`*.web.app` / `*.firebaseapp.com`), the admin console resolves `https://openclaw.tail5e4271.ts.net` by default. The `cabros_backend_origin` localStorage override takes precedence over `?backend=`; both accept only the exact HTTPS origins `https://openclaw.tail5e4271.ts.net` and `https://cabros-bot-production.up.railway.app`; arbitrary origins, wildcards, HTTP URLs, and malformed values are ignored before any credential-bearing request. `?backend=` is preserved across view navigation and filter state.
- **Shareable URLs**: the active view and report filters live in the query string. `?view=<name>` selects one of `overview`, `status`, `alerts`, `outcomes`, `presets`, `jobs`, `orders`, `analysis`, or `playground`; filter fields are namespaced per form as `<scope>.<field>` (for example `?view=alerts&alerts.summary.from=2026-08-01T00:00&alerts.summary.limit=500`). Scope prefixes keep the Alerts summary and export filter sets independent because they are separate forms with separate defaults. Browser Back/Forward move between views without a page reload, a refresh preserves the view and its filters, and an unrecognized `view` value falls back to `overview` and rewrites the URL rather than rendering a blank workspace. A shared link still respects authentication: an unauthenticated deep link shows the sign-in card and issues no API request until sign-in.
- **CORS & CSP Policy**: Backend CORS permits requests from the explicit allowlist (`https://cabros-bot.web.app`, `https://cabros-bot.firebaseapp.com`, `https://cabros-bot-production.up.railway.app`, `http://localhost:*`, and optional `CORS_ALLOWED_ORIGINS`), and Helmet CSP allows `connect-src` to Google Auth, Firebase Hosting origins, and the backend origin.
- **Static-hosting security headers**: `firebase.json` declares `Content-Security-Policy` (with `frame-ancestors 'none'`, `default-src 'self'`, and the same Firebase/Auth/backend `connect-src` set as Helmet), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Permissions-Policy` on both `**` and `/admin/**` so the hosted console is not embeddable in third-party frames. `src/admin/index.html` mirrors the same directives as `<meta http-equiv>` fallback, and `pnpm run build:hosting` regenerates the matching tags in `public/index.html` so the source of truth and the deployed assets stay in sync.
- **CI/CD Deployment**: `.github/workflows/firebase-hosting.yml` automatically deploys pull requests to ephemeral Firebase preview channels and deploys the `live` channel on releases merged to `master`.
- **Console Localization (`en` / `es`)**: The `/admin` console supports bilingual localization matching the bot's primary user language (`es`) and default English (`en`). Operators can toggle languages via the brand lockup selector (`<select id="admin-lang">`), the `?lang=es` or `?lang=en` URL query parameter, or `localStorage.admin_lang` (with fallback to `navigator.language` / `en`). Section titles, common actions, empty and error states, status row labels (`ready`, `degraded`, `unconfigured`, `disabled`, `misconfigured`), and filter form labels update dynamically while maintaining synchronization with `<html lang>`.
- **Browser verification**: With the local console open in Playwright CLI, run `playwright-cli run-code --filename=scripts/check-admin-browser.js`. The check visits contract operations, edits and restores fields, submits to intercepted API responses, and checks mobile overflow. Screenshots are saved under `output/playwright/`.
- **Local Testing**: Run `pnpm run build:hosting` then `firebase emulators:start --only hosting` to test the static hosting deployment locally on port 5000.
- **Rollback**: In the Firebase Console (Hosting > Release history) or via Firebase CLI: `firebase hosting:rollback` / `firebase hosting:clone cabros-bot:previous_version cabros-bot:live`.

.env.example is the canonical operator template. The documentation-alignment test checks static application-owned `process.env` reads against that template; platform-injected values, test-only controls, and deprecated compatibility aliases are explicitly classified instead of being copied into production configuration.

**Response:**
```json
{
  "service": {
    "name": "cabros-bot",
    "version": "0.1.0",
    "commit": "abcdef1234567890",
    "environment": "production"
  },
  "featureFlags": {
    "telegramBot": true,
    "whatsappAlerts": false,
    "geminiGrounding": true,
    "newsMonitor": true,
    "newsMonitorTestMode": false,
    "tradingViewMcpEnrichment": true,
    "tradingViewVolumeConfirmation": false,
    "firestoreAlertStorage": true,
    "firestoreJobStorage": false,
    "sentryMonitoring": true,
    "langfusePrompts": false,
    "marketScanner": true,
    "binancePriceCheck": false,
    "llmAlertEnrichment": false,
    "cloudflareAig": false,
    "messageFooterMetadata": true,
    "equityMarketData": false
  },
  "deliveryChannels": {
    "telegram": { "enabled": true, "status": "ready" },
    "whatsapp": { "enabled": false, "status": "disabled" }
  },
  "notificationChannelIntent": {
    "configured": ["telegram"],
    "unconfigured": ["whatsapp", "discord"]
  },
  "adminPaging": {
    "enabled": true,
    "status": "degraded",
    "telegramAdminChatConfigured": true,
    "fallbackEnabled": false,
    "fallbackChannels": [],
    "attempts": 3,
    "successes": 0,
    "failures": 3,
    "consecutiveFailures": 3,
    "lastSuccessAt": null,
    "lastFailureAt": "2026-09-28T04:00:00.000Z",
    "lastSuccessChannel": null,
    "lastAttemptChannel": "telegram",
    "lastErrorCategory": "PROVIDER_ERROR",
    "lastError": "Bad Request: chat not found",
    "byChannel": [
      { "pageType": "delivery-failure", "channel": "telegram", "success": 0, "failure": 3 }
    ]
  },
  "dependencies": {
    "telegram": { "enabled": true, "configured": true, "ready": true, "status": "ready" },
    "whatsapp": { "enabled": false, "configured": false, "ready": false, "status": "disabled" },
    "gemini": { "enabled": true, "configured": true, "ready": true, "status": "ready" },
    "tradingViewMcp": { "enabled": true, "configured": true, "ready": false, "status": "unknown", "lastCheckedAt": null, "lastSuccessAt": null, "lastFailureAt": null, "lastErrorCategory": null, "successCount": 0, "failureCount": 0, "enrichment": { "alertPath": { "windowMs": 86400000, "totalCount": 0, "appliedCount": 0, "failedCount": 0, "appliedRate24h": 0, "failureRate24h": 0 } }, "toolMetrics": {} },
    "tradingViewVolumeConfirmation": { "enabled": false, "configured": true, "ready": false, "status": "disabled", "lastCheckedAt": null, "lastSuccessAt": null, "lastFailureAt": null, "lastErrorCategory": null, "successCount": 0, "failureCount": 0 },
    "firestore": { "enabled": true, "configured": true, "ready": true, "status": "ready" },
    "firestoreJobStorage": { "enabled": false, "configured": true, "ready": false, "status": "disabled" },
    "signalOutcomeWorker": {
      "enabled": false,
      "configured": true,
      "ready": false,
      "status": "disabled",
      "role": "web",
      "running": false,
      "shutdownRequested": false,
      "lastRunScannedCount": 0,
      "lastRunPendingCount": 0,
      "lastRunEvaluatedCount": 0,
      "lastRunErrorCount": 0
    },
    "sentry": { "enabled": true, "configured": true, "ready": true, "status": "ready" },
    "langfuse": { "enabled": false, "configured": false, "ready": false, "status": "disabled" },
    "braveSearch": { "enabled": false, "configured": false, "ready": false, "status": "disabled" },
    "newsMonitorLlm": { "provider": "gemini", "enabled": true, "configured": true, "ready": true, "status": "ready" },
    "llmAlertEnrichment": { "enabled": false, "configured": false, "ready": false, "status": "disabled" },
    "cloudflareAig": { "enabled": false, "configured": false, "ready": false, "status": "disabled" },
    "equityMarketData": { "provider": null, "enabled": false, "configured": false, "ready": false, "status": "disabled", "supportedExchanges": ["BATS", "NASDAQ", "NYSE", "AMEX", "NYSE ARCA", "FX_IDC", "SPCFD"], "timeoutMs": 5000 }
  }
}
```

---

## Trading Endpoints

### POST /api/trading/binance/orders

The existing operator-gated Spot order route supports `MARKET`, `LIMIT`, `LIMIT_MAKER`, `STOP_LOSS`, `STOP_LOSS_LIMIT`, `TAKE_PROFIT`, and `TAKE_PROFIT_LIMIT`. `trailingDelta` is an integer BIPS offset and must fit the symbol's side/type-specific Binance `TRAILING_DELTA` filter. `GET` lists recent orders or looks up one order with `orderId` / `origClientOrderId`; it also reconciles an OTOCO list with `orderListId` / `listClientOrderId` (exactly one identifier per request). `DELETE` cancels one order using exactly one supported single-order identifier.

Pass `mode=observation` to the authenticated `GET` for a no-write diagnostic read of a Spot order list (issue #1622), for example `GET /api/trading/binance/orders?symbol=BTCUSDT&listClientOrderId=cb-list-77&mode=observation`. The default (no `mode`) is unchanged reconciliation: the lookup refreshes Firestore bracket storage, the order audit trail, and fill-ledger records. In observation mode the response returns sanitized Binance order/leg evidence plus `environment` with `mode: "observation"`, `reconciled: false`, and `persisted: false`, and makes zero state-changing calls — no bracket-storage write or read (so no stored `origin`/`alertId`/`setupType` provenance is invented), no audit record, no fill-ledger recording, and no order submit/cancel. Authorization, rate limits, and environment routing are unchanged. A Binance-not-found stays `404 ORDER_LIST_NOT_FOUND` (`retryable: false`) and a status-unavailable result such as a timeout stays `502 BINANCE_QUERY_FAILED` (`retryable: true`), both carrying the same observation fields; a `404` in observation mode is not permission to release a reservation or replay a signal. Any other `mode` value returns `400 INVALID_ORDER_REQUEST` instead of silently falling back to reconciliation, and `mode=observation` cannot be combined with `reconciliation=ambiguous`.

For market-executed contingent BUYs (`STOP_LOSS` and `TAKE_PROFIT`), the configured notional cap uses `quantity × max(averagePrice, stopPrice)`. A trailing-only BUY without a fixed `stopPrice` fails closed because its trigger has no bounded price. This is a pre-trade estimate; a market fill can still slip beyond its trigger price. Limit-executed contingent orders use their limit `price` for the cap check.

`BRACKET_LIMIT` submits one native Spot order list with a LIMIT entry and pending OCO exits. For a BUY entry, the take-profit is a pending-above `LIMIT_MAKER` and the protective stop is a pending-below `STOP_LOSS_LIMIT`; for a SELL entry, the protective stop is pending-above `STOP_LOSS_LIMIT` and the take-profit is pending-below `TAKE_PROFIT_LIMIT` (using `takeProfitPrice` as both trigger and limit). It requires `quantity`, `price`, `stopPrice`, `stopLimitPrice`, `takeProfitPrice`, and `timeInForce: GTC`. `BRACKET_MARKET` and Futures-only order types are unsupported. Live brackets require a durable Firestore idempotency reservation before the single exchange submission; unavailable storage fails closed and an ambiguous result must be reconciled before retrying with the same key.

Spot Demo BUY brackets use [Binance OPOCO](https://github.com/binance/binance-spot-api-docs/blob/master/faqs/opo.md). The request carries the entry quantity. Binance locks the attributable proceeds and derives both exits from the quantity locked by the entry. For a non-BNB base asset, applicable commission may be deducted from the entry proceeds or from existing free balance. It rounds to the lot filter and checks activation filters when the entry fills completely. The symbol must advertise OPO, OTO and OCO support.

Spot Demo BUY bracket responses can include `orderList.protectionStatus`, including on the no-write observation GET. `no_fill` means the working order has zero execution. `protected` requires both sell legs to be accepted and working, with a common quantity equal to the confirmed net entry fill rounded down to the symbol lot step. `unprotected` means the entry has executed and the pair is absent, inactive or sized differently from the lot-rounded net fill. A partial entry fill remains unprotected until the full entry activates the pair. `unknown` means evidence is incomplete or the observed exit quantity falls within a range of plausible lot-rounded amounts. The trade report gives the commission amount and asset, while the balance that funded it may be unavailable. `exit_filled` means confirmed exit fills cover the lot-rounded net entry. Lot dust may remain. An `ALL_DONE` list with rejected exits leaves the position open. The service retains order and fill evidence for diagnosis.

Bracket lifecycle detail has no expiry while pending or partially filled. Once terminal, `expiresAt` is set to one hour after the observed terminal transition and Firestore TTL cleanup is asynchronous; the permanent reservation remains keyed by the SHA-256 idempotency-key hash. The `/admin` Orders view has an operator-only bracket form whose latest-alert prices remain editable suggestions. No new environment or Firebase Remote Config setting is required.

### GET /api/trading/binance/orders/open

`GET /api/trading/binance/orders/open` is a strictly read-only Spot open-order view mounted behind the same `admin.viewer` / `BINANCE_TRADING_API_KEY` access gate as other Binance reads. It performs zero audit writes, zero trade-ledger writes, zero Firestore writes, and zero order mutations.

Query parameters:
- `symbol` (optional) — normalized uppercase Spot symbol matching `/^[A-Z0-9]{5,20}$/` from `BINANCE_TRADING_ALLOWED_SYMBOLS` (`400 INVALID_ORDER_REQUEST` if invalid or disallowed).

Behavior:
- When `symbol` is supplied, queries `client.getOpenOrders({ symbol })` with `BINANCE_TRADING_TIMEOUT_MS` and propagates single-symbol failures (`400 BINANCE_REQUEST_REJECTED` on definitive exchange rejection, `502 BINANCE_QUERY_FAILED` otherwise).
- When `symbol` is omitted, queries all symbols in `BINANCE_TRADING_ALLOWED_SYMBOLS` with bounded concurrency (max 5 in flight) and collects per-symbol failures fail-open in `errors: [{ symbol, code, error }]` (sanitized, never leaking secrets or raw provider payloads) while still returning all successful orders.
- Returns `{ success: true, environment, orders, count, symbolsQueried, errors }`. Returns `403 FEATURE_DISABLED` when `ENABLE_BINANCE_TRADING=false`, `503 BINANCE_TRADING_UNAVAILABLE` when unconfigured, and `503 BINANCE_CLIENT_UNAVAILABLE` if the client lacks `getOpenOrders`.

### GET /api/trading/binance/brackets

`GET /api/trading/binance/brackets` is a strictly read-only Firestore listing of active (non-terminal) OTOCO bracket orders mounted behind the Binance trading read gate (`admin.viewer` / `BINANCE_TRADING_API_KEY`). It makes zero Binance API calls, zero Firestore writes, and zero TTL mutations.

Query parameters:
- `environment` (optional) — `testnet`, `demo`, or `live` (defaults to `BINANCE_TRADING_ENV`; invalid -> `400 INVALID_REQUEST`).
- `symbol` (optional) — normalized uppercase Spot symbol matching `/^[A-Z0-9]{5,20}$/` (invalid -> `400 INVALID_REQUEST`).
- `limit` (optional) — integer `1`–`50` (default `20`; invalid -> `400 INVALID_REQUEST`).
- `cursor` (optional) — non-empty safe document cursor ID from `pagination.nextCursor`.

Returns `{ success: true, environment, brackets, count, pagination: { limit, nextCursor, hasMore, scanTruncated } }` where each bracket contains sanitized allow-listed fields only (never internal `docSnapshot`, `idempotencyKey`, or raw secrets). Returns `403 FEATURE_DISABLED` when `ENABLE_BINANCE_TRADING=false` and `503 STORAGE_UNAVAILABLE` when bracket storage is unavailable.

### POST /api/trading/binance/orders/preview

`POST /api/trading/binance/orders/preview` returns a pre-trade cost preview without ever calling `submitNewOrder`. It is exposed behind the existing `admin.viewer`/`admin.operator` flow (API-key or Firebase bearer) and fails closed if neither mechanism is configured, mirroring the live endpoint.

The response includes:
- LOT_SIZE-adjusted quantity and projected notional.
- Symbol constraints (`LOT_SIZE`, `MARKET_LOT_SIZE`, `PRICE_FILTER`, `NOTIONAL`, `MIN_NOTIONAL`) from cached exchange-info.
- Maker/taker fee estimate derived from `account.commission` (or 10 bps default) labeled `estimate — not a Binance fill guarantee`.
- Effective price source (`limitPrice` for LIMIT orders, `avgPrice` for MARKET orders, `quoteOrderQty` when only quote quantity is supplied).
- 5-second `expiresAt` token so the preview cannot be replayed against a stale book.
- MARKET BUY orders fetch `GET /api/v3/depth` with a 4-second `AbortController` deadline and expose slippage estimate in basis points; an optional `maxSlippageBps` request field causes `wouldExceedBudget: true` without rejecting the preview.
- `BINANCE_TRADING_MAX_NOTIONAL` is enforced (`403 MAX_NOTIONAL_EXCEEDED` on breach). The preview never mutates Binance and is a no-op when `ENABLE_BINANCE_TRADING=false`.

### GET /api/trading/binance/account/balances

`GET /api/trading/binance/account/balances` is the read-only sibling of the order endpoints and exists so a `SELL` or a "close position" can be sized against the real free balance instead of a guess. It is mounted behind the same `admin.viewer`/`admin.operator` gate as the Binance reads (API-key or Firebase bearer) and fails closed if neither mechanism is configured.

The response is deliberately narrow:

- Only `asset`, `free` and `locked`, for base and quote assets derived from `BINANCE_TRADING_ALLOWED_SYMBOLS`. Assets allowed but absent from the Binance response are reported as `"0.00000000"` rather than omitted, so a caller never has to distinguish "not returned" from "zero".
- `free` and `locked` are the Binance decimal strings verbatim. They are never parsed into JavaScript numbers, so an 18-decimal precision balance survives the round trip.
- Never returned: `accountType`, `permissions`, commission tiers, `canTrade`/`canWithdraw` flags, or any other field of the raw `getAccountInformation` payload.
- `environment` echoes the resolved Binance environment (`testnet`, `demo` or `live`) and `cached` reports whether the answer came from the in-memory cache.

Query parameters are all optional:

- `asset` — restrict to one allow-listed asset (case-insensitive).
- `symbol` — restrict to the base and quote assets of one allow-listed symbol.
- `refresh=true` — bypass the cache and re-query Binance.

An `asset` or `symbol` outside the configured allow-list is rejected with `400 INVALID_ORDER_REQUEST` *before* any provider call, so the endpoint cannot be used to probe arbitrary balances. `ENABLE_BINANCE_TRADING=false` returns `403 FEATURE_DISABLED`; missing credentials return `503 BINANCE_TRADING_UNAVAILABLE`; a Binance timeout, network error or unclassified provider failure returns `502 BINANCE_BALANCE_QUERY_FAILED`. The 502 body and the structured log line carry only the sanitized message — no API key, signature, or raw Binance payload.

Responses are cached in-process for a few seconds so an operator console polling the endpoint cannot spike Binance request weight. See [`BINANCE_BALANCE_CACHE_MS`](environment-configuration.md#binance-spot-order-execution) for the bound and its Remote Config parity.

### GET /api/trading/binance/reconciliation

`GET /api/trading/binance/reconciliation` lists indeterminate auto-trade reservations requiring manual operator reconciliation. Mounted behind `admin.viewer`/`admin.operator` access (API-key or Firebase bearer).

Query parameters:
- `symbol` — restrict to a single trading symbol (e.g. `BTCUSDT`).
- `status` — filter by reservation status (default: `ambiguous`).
- `limit` — integer limit (default: 50, maximum: 100).

Returns `{ success: true, reservations: [...], count, ambiguousCount }`.

### POST /api/trading/binance/reconciliation/:reservationId

`POST /api/trading/binance/reconciliation/:reservationId` resolves an ambiguous auto-trade reservation as `placed` or `not_placed`. Mounted behind `admin.operator` access with idempotency middleware.

Request body:
- `resolvedAs` (`placed` | `not_placed`, required)
- `orderId` (integer, optional)
- `notes` (string, optional)

Behavior:
- When resolved as `not_placed`: marks status as `failed`, clears both Firestore and in-memory repeat suppression cooldowns so subsequent valid signals are not blocked, pages admin chat if configured, and audits the mutation.
- When resolved as `placed`: marks status as `submitted`, updates `orderId`, retains repeat suppression cooldown, and audits the mutation.
- Fully idempotent: repeat calls with identical determinations return `{ success: true, idempotent: true, action: 'already_resolved', reservation }`. Conflicting determinations fail closed with `409 CONFLICT`.

### Automated Spot execution policy gate (issue #1601)

`ENABLE_AUTO_TRADE_POLICY_GATE` (default off, environment-only, excluded from Firebase Remote Config) adds a fail-closed policy gate in front of the existing auto-trade router. When off, behaviour is unchanged. When on, execution and simulation require an active occurrence read from Firestore's watchlist feed by signal ID. Enable `ENABLE_WATCHLIST_FEED` and configure Firestore: webhook ingestion persists the explicit opt-in and a fingerprint of the server-observed signal and enrichment before dispatch. The router matches that evidence and rereads the active occurrence before Binance work and immediately before submission. Missing, expired, superseded, changed, or unreadable evidence fails closed; alert delivery remains fail-open. Caller-supplied occurrence assertions in the request body are never trusted or read. The policy is an operator preauthorization in `AUTO_TRADE_POLICY_JSON` (version, sources, strategies, symbols, sides, `maxNotional`, `maxAgeMs`, `maxPriceDriftPct`, environment); the policy environment is authoritative and the actual environment can never redefine it, and the cap is checked against the actual submitted notional. The occurrence ID must match the ID bound to the durable reservation (`SIGNAL_ID_MISMATCH` otherwise). Replay, test, shadow, assistant-derived, unverified or changed inputs are rejected; authority is never derived from alert text.

With `AUTO_TRADE_DRY_RUN=true` the gate only simulates: `autoTrade.simulated` returns `would-submit`, `blocked` or `unknown` with a closed-enum reason, evidence time, policy version, sizing basis and checks deferred to execution. Simulation places no order, writes no reservation, mutates no cooldown or pause state, redelivers no alert, and is never an approval. Immediately before a live submission the router revalidates policy, freshness, supersession, quote drift, sentiment, outcome suppression, pause (fail-closed when unreadable), environment, allowlist, portfolio limits and protection requirements. SELL requires proven free inventory and is capped by it; shorts are refused. The existing durable `AutoTradeReservationService` reservation remains the single-writer guard across immediate and deferred paths, and ambiguous outcomes stay indeterminate for reconciliation via `GET`/`POST /api/trading/binance/reconciliation/:reservationId`.

Demo verification: keep `BINANCE_TRADING_ENV=testnet` and `AUTO_TRADE_DRY_RUN=true`, enable the watchlist feed and gate with a testnet-scoped policy, send an opted-in webhook with a stable `signalId` and server-enriched strategy, and confirm `SIMULATION_ONLY` plus `would-submit`/`blocked` reasons before enabling any live policy. Rollback is `ENABLE_AUTO_TRADE_POLICY_GATE=false` plus a redeploy; recorded decisions are process-local and expire with the process.

### GET /api/trading/auto-trade/status/:signalId

`GET /api/trading/auto-trade/status/:signalId` returns the scoped, sanitized gate decision and lifecycle state for one signal ID (`blocked`, `reserved`, `submitted`, `partially_filled`, `filled`, `rejected` or `indeterminate` where evidenced), behind `admin.viewer` access. Unknown IDs return `404 SIGNAL_NOT_FOUND`; simulation records no status. In addition to the top-level latest verdict fields, `status` exposes `authorization` (the sanitized evidence snapshot captured at the first preserved reservation/submission/fill lifecycle transition when a prior decision was recorded, or `null` when only a lifecycle record exists) and `latestEvaluation` (the sanitized snapshot of the most recent gate evaluation, or `null`). The response never contains alert text, chat ids, credentials or provider payloads.

### GET /api/trading/auto-trade/decisions

`GET /api/trading/auto-trade/decisions` returns recent sanitized auto-trade execution-policy gate decisions recorded in this process, sorted newest-first (`updatedAt` descending), behind `admin.viewer` access. Strictly read-only with allow-listed fields (`signalId`, `verdict`, `reason`, `policyVersion`, `evidenceTime`, `state`, `symbol`, `side`, `recordedAt`, `updatedAt`, `authorization`, `latestEvaluation`, and optional sanitized `details`), never exposing alert text, chat IDs, credentials, or raw payloads.

Query parameters:
- `symbol` (optional) — symbol filter matching `/^[A-Z0-9._:-]{1,32}$/` (normalized uppercase).
- `decision` / `verdict` (optional) — `would-submit`, `blocked`, or `unknown`.
- `state` (optional) — `blocked`, `reserved`, `submitted`, `partially_filled`, `filled`, `rejected`, or `indeterminate`.
- `limit` (optional) — integer `1`–`100` (default `50`).

Returns `{ success: true, decisions, count, totalTracked, requestId }`. Invalid query parameters return `400 INVALID_REQUEST`. No new environment variables or Firebase Remote Config settings are introduced by these read-only endpoints.

### Binance USDⓈ-M Futures Sandbox (protected shorts, issue #1605)

`GET /api/trading/futures-sandbox/status`, `GET /api/trading/futures-sandbox/position`, `POST|DELETE /api/trading/futures-sandbox/shorts`, `POST /api/trading/futures-sandbox/protection`, and `GET|POST /api/trading/futures-sandbox/reconciliation[/:reservationId]` operate an isolated, opt-in sandbox adapter. It is off by default (`ENABLE_BINANCE_FUTURES_SANDBOX`), uses a dedicated credential, a fixed `https://testnet.binancefuture.com` host, the BTCUSDT USDⓈ-M USDT perpetual only, one-way position mode, isolated margin and 1× leverage. Production endpoints, credential overlap with the Spot pilot, hedge mode, cross margin, leverage above 1×, COIN-M products and unknown exchange state all fail closed before any signed request. Spot routes are unchanged and no automation is wired to this adapter.

Behavior:
- A short may only open while flat and requires a protective `stopPrice` above entry. A fully filled entry is followed by a reduce-only BUY `STOP_MARKET` protection; a partial fill reports protection `unprotected` with `requiresAttention: true` instead of claiming safety.
- Closes and protections are always reduce-only and scoped to the owned quantity; competing reduce-only exits are cancelled before submission, so a close can never grow or reverse the position.
- Live submissions require an `Idempotency-Key`, reuse the deterministic client-order-id pattern of the Spot service, and take a durable hash-only reservation in `futuresSandboxReservations` before submitting. Uncertain submissions become `AMBIGUOUS` and must be reconciled; they are never silently retried.
- Each entry holds a durable symbol claim through pending and ambiguous outcomes; it has no timeout. Retry the original request with the same idempotency key to reconcile a terminal exchange order and release its claim. For an ambiguous or interrupted request, stop and drain **all** sandbox submitters first, verify the order and any open orders directly with Binance, then use the reconciliation endpoint. Select `not_placed` only after confirming no submission can still arrive and no order exists; this releases the matching claim. A `placed` resolution keeps the claim until retrying the original request observes a terminal order. If a process crashed before marking its reservation ambiguous, retry the original key to initiate reconciliation. Never delete the claim merely because time elapsed.
- Position reporting separates realized P&L (closed trades) from mark-to-market unrealized P&L and reports fees, funding, funding rate and liquidation price/risk where available. Raw account payloads and credentials are never returned.
- Emergency pause: set `ENABLE_BINANCE_FUTURES_SANDBOX=false` and redeploy. Rollback is removing that flag (and optionally the dedicated credentials) — no Spot behavior depends on it.

### Trading SSE Event Catalog (`GET /api/admin/events`)

Authenticated admin SSE subscribers on `GET /api/admin/events` receive real-time trading lifecycle events. Every emitter is strictly allow-listed (no API keys, tokens, credentials, raw alert text, operator emails/UIDs, `actor`/`pausedBy`/`resumedBy` identifiers, or chat IDs) and fail-open (SSE broadcast errors never affect HTTP responses, order mutations, ledger writes, reconciliation, or background sweeps):

| Event | Trigger | Allow-listed Payload Fields |
| :--- | :--- | :--- |
| `auto-trade-outcome` | Live auto-trade execution outcome recorded (`autoTradeOutcomeRecorder`) | `status`, `symbol`, `side`, `environment`, `orderId`, `executedQty`, `quoteSpent`, `avgPrice`, `errorCode`, `reservationId`, `expectancySnapshot` (when present), `timestamp` |
| `trading-auto-paused` | Portfolio risk guardrail auto-pauses trading (`PortfolioRiskGuardService`) | `reason`, `pauseReason`, `environment`, `metrics` (`openPositions`, `openSymbols`, `totalExposureQuote`, `dailyRealizedLossQuote`, `consecutiveLosses`, `utcDay`), `timestamp` |
| `trading-order-updated` | Live order `PLACE` (`dryRun !== true`), `CANCEL`, or bracket `RECONCILE` status transition / new fills | `environment`, `symbol`, `side`, `type`, `action` (`PLACE` \| `CANCEL` \| `RECONCILE`), `status`, `orderId`, `orderListId`, `origin`, `timestamp` |
| `trading-fill-recorded` | `TradeLedgerService.recordOrderFills` persists at least 1 new fill (`written > 0`) | `environment`, `symbol`, `side`, `fillCount`, `origin`, `timestamp` |
| `trading-control-changed` | Operator pauses or resumes Binance trading (`POST /api/trading/binance/pause` or `/resume`) | `action` (`pause` \| `resume`), `paused`, `effectiveState`, `reason` (always `null`; operator text is not broadcast), `timestamp` |
| `trading-reconciliation-updated` | Reservation marked `ambiguous` (`action: "created"`) or resolved non-idempotently (`action: "resolved"`) | `action` (`created` \| `resolved`), `reservationId`, `symbol`, `resolvedAs`, `ambiguousCount`, `timestamp` |
