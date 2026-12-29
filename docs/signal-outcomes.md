# Signal Outcomes Tracking (CB-199)

[← Back to README](../README.md) | [API Reference](api-reference.md)

### Signal Outcomes (CB-199)

#### GET /api/outcomes

Query durably recorded signal outcomes record-by-record with pagination and filtering by symbol, exchange, status, window, and date range. Requires `x-api-key` header (or deprecated `api-key` query parameter — see [GH-756](https://github.com/francovp/cabros-bot/issues/756)) or Firebase Bearer token with `admin.viewer` or `admin.operator` role. Returns `403 FEATURE_DISABLED` if `ENABLE_SIGNAL_OUTCOME_TRACKING !== 'true'`, and `503 STORAGE_UNAVAILABLE` if Firestore is enabled but inaccessible.

**Query Parameters:**
- `limit` - Integer between `1` and `100` (default: `50`)
- `before` - Either an ISO-8601 timestamp cursor or the opaque `nextBefore` token from a previous response
- `symbol` - Filter by trading symbol (e.g. `BTCUSDT` or `BINANCE:BTCUSDT`)
- `exchange` - Filter by exchange identifier (e.g. `BINANCE`, `NASDAQ`)
- `status` - Filter by evaluation status (`pending`, `evaluated`, `unavailable`)
- `window` - Filter by measurement window (`1h`, `4h`, `1D`, `1W`)
- `from` - Optional ISO-8601 lower bound timestamp
- `to` - Optional ISO-8601 upper bound timestamp

**Response (200 OK):**
```json
{
  "success": true,
  "outcomes": [
    {
      "id": "outcome-doc-1",
      "receivedAt": "2026-08-23T12:00:00.000Z",
      "observedAt": "2026-08-23T12:00:00.000Z",
      "decisionBarClosedAt": null,
      "tradableAt": "2026-08-23T12:00:00.000Z",
      "anchorMode": "raw_received_at",
      "anchorVersion": "v1",
      "calendarId": null,
      "calendarTimeZone": null,
      "sessionContext": "crypto_24_7",
      "measurementCohort": "raw_received_at",
      "requestId": "req-1",
      "source": "news-monitor",
      "symbol": "BTCUSDT",
      "exchange": "BINANCE",
      "assetClass": "crypto",
      "timeframe": "1h",
      "setupType": "breakout",
      "score": 0.9,
      "side": "BUY",
      "price": 65000,
      "observedPrice": 65000,
      "tradablePrice": 65000,
      "entryPriceSource": "tradingview-mcp",
      "stop": 63000,
      "target": 68000,
      "marketDataProvider": "binance",
      "eligibilityState": "supported_provider",
      "eligibilityReason": null,
      "outcomeEvaluated": true,
      "outcomes": {
        "1h": {
          "status": "evaluated",
          "reason": null,
          "targetTime": "2026-08-23T13:00:00.000Z",
          "anchorMode": "raw_received_at",
          "anchorVersion": "v1",
          "measurementCohort": "raw_received_at",
          "price": 66000,
          "return": 1.5385,
          "maxFavorableExcursion": 2.0,
          "maxAdverseExcursion": -0.2,
          "firstHit": null,
          "targetHit": false,
          "stopHit": false,
          "firstHitTime": null,
          "firstBarPartial": false,
          "lastBarPartial": false,
          "rMultiple": 0.5
        }
      },
      "sources": [],
      "tokenUsage": {
        "inputTokens": 100,
        "outputTokens": 40,
        "totalTokens": 140,
        "totalCost": 0.00003,
        "pricing": {
          "unknownModelPricing": false,
          "unknownModels": []
        }
      },
      "processingTimeMs": 150
    }
  ],
  "pagination": {
    "limit": 50,
    "hasMore": false,
    "nextBefore": null
  }
}
```

Equity records also persist `sessionContext`, `decisionBarClosedAt`, `tradableAt`, and separate observed/tradable price fields. Post-close or holiday records are labeled `raw_received_at_after_hours` or `raw_market_closed`; they remain in the shadow raw-observation cohort until a separate executable-session price is available.

#### GET /api/outcomes/summary

Query aggregated performance and coverage metrics for recorded signal outcomes, with optional filtering by symbol, exchange, setup type, status, window, and date range. Explicit `from`/`to` ranges may include archived records restored from backups; requests without `from` remain bounded by the configured retention window. When no outcomes match the filters or tracking is enabled with an empty dataset, the endpoint returns `200 OK` with `available: false` and a typed empty summary structure. Requires `x-api-key` header (or deprecated `api-key` query parameter — see [GH-756](https://github.com/francovp/cabros-bot/issues/756)) or Firebase Bearer token with `admin.viewer` or `admin.operator` role.

**Query Parameters:**
- `limit` - Maximum number of recent outcomes to aggregate (integer between `1` and `100`, default: `50`)
- `symbol` - Filter by trading symbol (e.g. `BTCUSDT` or `BINANCE:BTCUSDT`)
- `exchange` - Filter by exchange identifier (e.g. `BINANCE`, `NASDAQ`)
- `setupType` - Single, non-empty, case-insensitive filter applied before the summary limit and aggregation; repeated query parameters return `400 INVALID_REQUEST`.
- `breakdown` - Optional comma-separated values `symbol`, `setup`, or both. Each requested grouping is keyed by dimension plus exchange and capped at 100 buckets; unknown, empty, or repeated query values return `400 INVALID_REQUEST`.
- `status` - Filter by evaluation status (`pending`, `evaluated`, `unavailable`)
- `window` - Filter by measurement window (`1h`, `4h`, `1D`, `1W`)
- `from` - Optional ISO-8601 lower bound timestamp
- `to` - Optional ISO-8601 upper bound timestamp

**Response (200 OK):**
```json
{
  "success": true,
  "summary": {
    "available": true,
    "totalSignalsReceived": 50,
    "totalSignalsEligible": 45,
    "totalSignalsEvaluated": 40,
    "totalSignalsPending": 5,
    "totalSignalsUnavailable": 5,
    "coveragePercent": 80,
    "isCoverageComplete": false,
    "targetHitRatePercent": 65.5,
    "stopHitRatePercent": 25,
    "expectancyR": 1.25,
    "populationNote": "Metrics represent 40 evaluated signals out of 50 total received signals (80% coverage).",
    "exchangeBreakdown": {
      "BINANCE": {
        "received": 40,
        "eligible": 40,
        "evaluated": 35,
        "pending": 3,
        "unavailable": 2
      }
    },
    "providerBreakdown": {
      "binance": {
        "received": 40,
        "eligible": 40,
        "evaluated": 35,
        "pending": 3,
        "unavailable": 2
      }
    },
    "entryPriceSourceBreakdown": {
      "tradingview-mcp": 40
    },
    "eligibilityBreakdown": {
      "supported_provider": 45
    },
    "windows": {
      "1h": {
        "totalSignals": 35,
        "hitRatePercent": 60,
        "targetEligibleWindows": 30,
        "stopEligibleWindows": 30,
        "targetHitRatePercent": 55,
        "stopHitRatePercent": 20,
        "expectancyR": 0.85,
        "expectancySampleCount": 30,
        "averageReturnPercent": 2.15,
        "averageMfePercent": 3.45,
        "averageMaePercent": -1.1,
        "maxAdverseExcursionPercent": -4.5
      }
    },
    "drawdownProxy": {
      "averageMaxAdverseExcursionPercent": -1.85,
      "absoluteMaxAdverseExcursionPercent": -7.2
    },
    "falsePositiveCandidatesCount": 0,
    "falsePositiveCandidates": [],
    "latencyCostMetadata": {
      "averageProcessingTimeMs": 450,
      "tokenUsage": {
        "inputTokens": 1200,
        "outputTokens": 400,
        "totalCost": 0.0035,
        "pricing": {
          "unknownModelPricing": false,
          "unknownModels": []
        }
      }
    }
  }
}
```

When `breakdown` is requested, the response adds `symbolBreakdown` and/or `setupBreakdown`, plus `truncated`. Each group includes received/eligible/evaluated/pending/unavailable coverage counts, barrier-eligible target and stop hit rates as ratios from `0` to `1`, and per-window evaluated counts, rates, and average MFE/MAE. Symbol groups use `(symbol, exchange)`; setup groups use `(setupType, exchange)`. Missing dimensions are grouped under `UNKNOWN`. `truncated` is true if either grouping reaches its 100-bucket cap and omits further groups.

```text
GET /api/outcomes/summary?setupType=breakout&breakdown=symbol,setup
```

`GET /api/alerts/summary` accepts the same `breakdown` values to add these arrays inside its `shadowModeMetrics` object when that object is available.

#### GET /api/outcomes/leaderboard

Rank signal outcome cohorts (`setupType`, `symbol`, `exchange`, `side`, `promptSource`, single or up to 3 composite axes) over the bounded `tradingSignalOutcomes` window (`max 31 days`, `max 1000 scanned documents`, 60-second filter-keyed in-process memoization cache invalidated on outcome writes).

- **Query parameters**:
  - `groupBy`: `setupType | symbol | exchange | side | promptSource` (comma-separated or repeated up to 3 axes; default `setupType`). Legacy records without `promptProvenance` group under `promptSource: null` rather than being dropped.
  - `window`: `1h | 4h | 1D | 1W` (case-insensitive, default `1D`).
  - `minTrades`: integer `1..1000` (default `10`). Cohorts below `minTrades` are surfaced in `unreliableCohorts` and counted in `excludedBelowThreshold`.
  - `sort`: `expectancy | hitRate | sampleSize | consistency` (default `expectancy`).
  - `order`: `asc | desc` (default `desc`).
  - `limit`: integer `1..100` (default `20`).
  - `from`, `to`: optional ISO-8601 timestamps (`from <= to`, range `<= 31 days`; defaults to trailing 30 days).
- **Statistical intervals**:
  - `hitRateCI95`: two-sided Wilson score 95% interval (`z = 1.96`).
  - `expectancyRCI95`: normal-approximation 95% confidence interval (`expectancyR ± 1.96 * sampleStdDevR / sqrt(n)`); `null` when fewer than 2 trades have finite `rMultiple`.
  - `rSampleCount` and `missingRCount`: finite R observations used for expectancy and evaluated trades without a finite R observation, respectively.
  - `isStatisticallyReliable`: `true` iff `rSampleCount >= 30` and `expectancyRCI95` excludes zero (`lower > 0` or `upper < 0`). This threshold does not guarantee statistical significance in markets. Wilson hit-rate intervals continue to use all evaluated trades.
- **Feature gate**: requires `ENABLE_SIGNAL_OUTCOME_TRACKING=true` and Remote Config `ENABLE_OUTCOMES_LEADERBOARD !== false` (reflected in `GET /api/status` under `featureFlags.outcomesLeaderboard`). Returns `403 FEATURE_DISABLED` when disabled, `400 INVALID_REQUEST` on bad params, and `503 STORAGE_UNAVAILABLE` when Firestore cannot be read.

#### GET /api/outcomes/cooccurrence

Compute source-pair co-occurrence and agreement lift over a bounded `tradingSignalOutcomes` window (`max 31 days`, `max 1000 scanned documents`, 60-second filter-keyed in-process memoization cache invalidated on outcome writes). Also surfaced in summary form under `cooccurrence.topPairs` (capped at 5 pairs) on `GET /api/outcomes/summary`.

- **Bucketing**: groups signals by `(symbol, exchange, windowBucket)` where `bucketMinutes` is configurable from `1` to `60` minutes (default `5`). Deduplicates same-source bursts within a bucket and compares unordered `(sourceA, sourceB)` pairs.
- **Query parameters**:
  - `from`, `to`: optional ISO-8601 timestamps (`from <= to`, range `<= 31 days`; defaults to trailing 30 days).
  - `bucketMinutes`: integer `1..60` (default `5`).
  - `window`: `1h | 4h | 1D | 1W` (case-insensitive, default `1D`).
  - `minSamples`: integer `1..1000` (default `20`) gating pairs to suppress single-sample noise.
  - `limit`: integer `1..50` (default `10`).
  - `offset`: integer `0..1000` (default `0`).
  - `source`, `enriched` (`true`/`false`), `symbol`, `exchange`: optional filters.
- **Metrics**: `alignedCount`, `contradictedCount`, `sampleCount`, `agreementRate`, `hitRateWhenAligned`, `hitRateWhenContradicted`, `overallHitRate`, and `lift` (`hitRateWhenAligned / overallHitRate`), ordered by `lift desc`.

#### GET /api/outcomes/trend

Query precomputed daily outcome snapshot metrics (hit rate, wins, losses, MFE, MAE) over time for a given evaluation window (`1h`, `4h`, `1D`, `1W`) and date range (up to 180 days, default 30 days).

Snapshots are stored in `tradingSignalOutcomesDaily` keyed by `${date}_${bucket}_${window}`, finalized once per mature cohort with 180-day TTL.

```http
GET /api/outcomes/trend?window=1D&bucket=all&from=2026-08-01&to=2026-08-20
```

**Response (200 OK):**
```json
{
  "success": true,
  "window": "1D",
  "bucket": "all",
  "from": "2026-08-01",
  "to": "2026-08-20",
  "totalDays": 2,
  "trend": [
    {
      "date": "2026-08-19",
      "window": "1D",
      "bucket": "all",
      "sampleSize": 12,
      "wins": 8,
      "losses": 4,
      "hitRatePercent": 66.67,
      "avgMfe": 2.45,
      "avgMae": -0.85,
      "finalized": true,
      "updatedAt": "2026-08-21T01:00:00.000Z"
    },
    {
      "date": "2026-08-20",
      "window": "1D",
      "bucket": "all",
      "sampleSize": 10,
      "wins": 7,
      "losses": 3,
      "hitRatePercent": 70.0,
      "avgMfe": 2.8,
      "avgMae": -0.65,
      "finalized": true,
      "updatedAt": "2026-08-22T01:00:00.000Z"
    }
  ]
}
```

#### GET /api/outcomes/{outcomeId}

Retrieve one stored signal outcome by Firestore document ID. Its fields use the same sanitized representation as `GET /api/outcomes`; raw MCP payloads, provider responses, and prompt text are not returned. Requires `x-api-key` or a Firebase bearer token with `admin.viewer` or `admin.operator` role. Returns `404 NOT_FOUND` for missing or retention-expired IDs, `403 FEATURE_DISABLED` when outcome tracking is disabled, and `503 STORAGE_UNAVAILABLE` when Firestore cannot be read.

#### GET /api/outcomes/export

Stream a bounded outcome window as JSON Lines (`application/x-ndjson`) or CSV (`text/csv`). Both `from` and `to` are required ISO-8601 timestamps and may span at most 31 days. `limit` accepts `1`–`1000` and defaults to `100`; optional `symbol`, `exchange`, and `setupType` filters narrow the rows. Each request scans at most 10,000 documents; if that cannot collect the requested row limit, the endpoint returns `400 INVALID_REQUEST` and asks you to narrow the time range or add a filter. The scan also stops paging when the request deadline expires or the client disconnects. CSV fields are escaped and formula-leading ASCII and full-width text is prefixed with an apostrophe. Export records contain only `id`, `receivedAt`, `source`, `symbol`, `exchange`, `side`, `price`, `setupType`, `score`, and `outcomes`.

Example:

```text
GET /api/outcomes/export?format=csv&from=2026-08-23T00:00:00.000Z&to=2026-08-24T00:00:00.000Z&limit=100
```

Requires `x-api-key` or a Firebase bearer token with `admin.viewer` or `admin.operator` role. Invalid bounds, ranges over 31 days, unsupported formats, or an incomplete scan return `400 INVALID_REQUEST`; unavailable Firestore returns `503 STORAGE_UNAVAILABLE`.

#### GET /api/outcomes/calibration

Query empirical confidence calibration feedback metrics comparing news-monitor and alert confidence scores against realized signal outcomes. Groups evaluated signals into confidence buckets (`<0.70`, `0.70-0.75`, `0.75-0.80`, `0.80-0.85`, `0.85-0.90`, `0.90-1.00`), calculating count, average 1h and 4h returns, and target hit rate per bucket. Also computes a recommended confidence threshold with deterministic rationale once an empirical sample of at least 20 scored alerts is available. Requires `x-api-key` header (or `api-key` query parameter) or Firebase Bearer token with `admin.viewer` or `admin.operator` role.

**Query Parameters:**
- `limit` - Maximum number of recent signals to evaluate for calibration (integer between `1` and `1000`, default: `1000`)
- `symbol` - Filter by trading symbol (e.g. `BTCUSDT` or `BINANCE:BTCUSDT`)
- `exchange` - Filter by exchange identifier (e.g. `BINANCE`, `NASDAQ`)
- `window` - Evaluation window for hit-rate benchmark (`1h`, `4h`, `1D`, `1W`, default: `4h`)
- `from` - Optional ISO-8601 lower bound timestamp
- `to` - Optional ISO-8601 upper bound timestamp

**Firestore index prerequisite:** When the recent sample is capped before enough eligible confidence scores are found, calibration runs bounded source-specific recovery queries. Deploy these composites before deploying the application change, then wait for both to reach `READY` in Firebase Console (Firestore → Indexes):

- `tradingSignalOutcomes`: `source ASC`, `receivedAt DESC`
- `tradingSignalOutcomes`: `source ASC`, `confidenceScoreOrigin ASC`, `receivedAt DESC`

```bash
firebase deploy --only firestore:indexes --project <project-id>
```

If recovery needs an index that is missing or still building, `GET /api/outcomes/calibration` returns `503 STORAGE_UNAVAILABLE` until the index is ready.

**Response (200 OK):**
```json
{
  "success": true,
  "calibration": {
    "available": true,
    "totalScoredAlerts": 45,
    "buckets": [
      {
        "range": "0.70-0.75",
        "count": 10,
        "avgReturn1h": 0.45,
        "avgReturn4h": 0.82,
        "targetHitRate": 0.4
      },
      {
        "range": "0.75-0.80",
        "count": 15,
        "avgReturn1h": 1.12,
        "avgReturn4h": 1.85,
        "targetHitRate": 0.6
      },
      {
        "range": "0.80-0.85",
        "count": 12,
        "avgReturn1h": 1.45,
        "avgReturn4h": 2.3,
        "targetHitRate": 0.67
      },
      {
        "range": "0.85-0.90",
        "count": 6,
        "avgReturn1h": 1.95,
        "avgReturn4h": 3.1,
        "targetHitRate": 0.83
      },
      {
        "range": "0.90-1.00",
        "count": 2,
        "avgReturn1h": 2.4,
        "avgReturn4h": 3.8,
        "targetHitRate": 1.0
      }
    ],
    "suggestedThreshold": 0.75,
    "suggestedThresholdRationale": "Alerts at 0.75+ show 60%+ target hit rate at 4h window"
  }
}
```

---

### Evaluation Worker: Single-Evaluator Guarantee

`ENABLE_SIGNAL_OUTCOME_TRACKING=true` (enabled in production) records signals on the alert path and starts the evaluation sweep. The sweep runs in whichever process matches its own `SIGNAL_OUTCOME_WORKER_ROLE` — `web` for the web service, `worker` for the dedicated `cabros-crypto-bot-signal-outcome-worker`, `disabled` to suppress it. Both services are declared in `render.yaml` and may be enabled at the same time.

Each sweep is therefore claimed with a Firestore lease in the `signalOutcomeLocks` collection:

- The replica that loses the claim skips with `reason: "lease-held"` and makes no market-data calls, so a pending signal is never evaluated twice.
- Ownership is also checked while the sweep runs. A renewal that proves the lease was taken over mid-sweep **halts** the sweep before the next document, so a losing replica stops pricing signals rather than finishing the batch.
- An expired lease is taken over rather than skipped indefinitely.
- If Firestore is unavailable or the lease write cannot be attempted, the sweep **proceeds anyway**. A lock-service failure degrades to single-process behaviour instead of stopping outcome evaluation. Only *proven* ownership loss stops a sweep; an unchecked lease is not proof of loss.
- Duration: `SIGNAL_OUTCOME_EVALUATION_LEASE_MS` (`10000`-`600000`, default `120000`). The worker warns at startup if the lease does not exceed `SIGNAL_OUTCOME_EVALUATION_MAX_DURATION_MS`, because a sweep that outlives its own lease can legitimately be taken over mid-run.

Check `GET /api/status` (or `/api/capabilities`) under `dependencies.signalOutcomeWorker`:

| Field | Meaning |
| :--- | :--- |
| `leaseMs` | Configured lease duration. |
| `lastRunLeaseHeld` | The most recent sweep did not run to completion as the lease holder. |
| `leaseHeldSkipCount` | Cumulative sweeps since start that did not run to completion as the lease holder. |

A sweep halted by a lost lease can still report a non-zero `lastRunEvaluatedCount` for the documents it finished before ownership moved on — the abort is counted, not the individual documents. A replica whose `leaseHeldSkipCount` keeps climbing while its `lastRunEvaluatedCount` stays at `0` is not the evaluator — that is how you identify which process is actually doing the work. A `lastRunAt` that never advances, or counters stuck at zero, means the sweep is not running at all regardless of what `featureFlags.signalOutcomeTracking` reports.

### Entry & Horizon Candle Boundaries and Partial Bar Flags

Binance outcome windows only include candles fully contained within `[receivedAt, targetTime]`:
- Any candle opened before `receivedAt` (`openTime < receivedAtMs`) is excluded; `firstBarPartial` is `true` when `receivedAt` falls between candle boundaries (`receivedAtMs % intervalMs !== 0`) and `false` when boundary-aligned.
- Any candle closing after `targetTime` (`openTime + intervalMs > targetTimeMs`) is excluded so post-horizon price action cannot affect hits, excursions, exit prices, or `traderPlanOutcome`; `lastBarPartial` is `true` when `targetTime` falls between candle boundaries (`targetTimeMs % intervalMs !== 0`) and `false` when boundary-aligned.
- If filtering leaves zero fully contained candles (for example, a short window where `targetTime - receivedAt < intervalMs` or misaligned boundaries), no values are fabricated: the window records `lastError: 'no_data'` and remains `pending` until the retry budget expires (`unavailable`).
- Historical records already in `evaluated` or `unavailable` states remain immutable and are not retroactively recalculated; pending outcomes use the bounded horizon filter on the next sweep. The 1h window uses 5-minute candles.
