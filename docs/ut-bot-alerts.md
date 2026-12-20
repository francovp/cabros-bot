# Native UT Bot Alerts (issue #1567)

Cabros Bot can evaluate the **UT Bot Alerts** indicator natively on closed
**Binance Spot 4h** candles, without an external TradingView alert or the
inbound `/api/webhook/alert` relay.

`UT Long` and `UT Short` are **informational labels**, not instructions to open
or close a position. The worker never imports or calls the trading/order
pipeline (`AlertSignalRouter`, `BinanceOrderService`), even when
`ENABLE_AUTO_TRADE=true`.

## Indicator semantics

`src/services/utBot/utBotEvaluator.js` is a pure, deterministic port of the
Pine Script v4 indicator:

- Key value `1`, ATR period `10` using Wilder smoothing (RMA). The ATR seed is
  the SMA of the first 10 true ranges; the first bar's true range is `high-low`.
- Recursive trailing stop with Pine `nz()` behavior (a prior `na` stop is `0`).
- `crossover(a, b)` is `a > b and a[1] <= b[1]` — equality on the prior bar
  counts, equality on the current bar does not emit.
- Warm-up: no stop before the 10th bar; no signal on the seed bar. Standard
  candles only (no Heikin Ashi).

## Data handling

Each poll fetches `min(1000, UT_BOT_WARMUP_CANDLES + 1)` 4h klines per symbol
(sequentially, two attempts max) and:

1. drops the in-progress candle (`closeTime >= now`);
2. skips the symbol for that tick when rows are malformed, out of order,
   gapped (missing candle), fewer than `UT_BOT_WARMUP_CANDLES` closed candles
   (`insufficient_history`, reporting `requiredCandles` and `receivedCandles`
   without advancing the close watermark), or when the latest closed candle is
   older than two intervals (stale);
3. evaluates only when a **new** closed candle exists (repeated ticks within the
   same 4h bar are counted as `alreadyEvaluated` and do no work);
4. only the newest closed bar may emit — history is for initialization only, so
   restarts never send a backlog.

Provider or storage failures never throw out of the worker and do not affect
other jobs.

## Delivery and deduplication

- `UT_BOT_MODE=shadow` (default): signals are logged and recorded in status;
  nothing is sent and nothing is reserved.
- `UT_BOT_MODE=delivery`: notifications go only to `UT_BOT_TELEGRAM_CHAT_IDS`
  and `UT_BOT_WHATSAPP_CHAT_IDS` via the shared notification routing. No
  destinations means nothing is sent (no broadcast fallback).
- Stable signal identity:
  `utbot:binance-spot:<SYMBOL>:4h:<closeTimeMs>:<long|short>`. Before each send
  the worker atomically creates a Firestore document in
  `utBotSignalReservations` keyed by `sha256(signalId|channel|recipient)`
  (30-day `expiresAt` for TTL). An existing document counts as a duplicate, so
  retries, restarts and concurrent replicas do not resend. If Firestore is
  unavailable the send is **skipped** (fail-safe against duplicates) and
  `reservationErrors` increments.

Message fields: label, symbol, venue (`Binance Spot`), timeframe, candle-close
timestamp (ISO-8601 UTC), close, trailing stop, and indicator source.

## Configuration

| Variable | Default | Remote Config | Purpose |
| :--- | :--- | :--- | :--- |
| `ENABLE_UT_BOT_ALERTS` | `false` | eligible | Master gate. |
| `UT_BOT_SYMBOLS` | empty | eligible | Allowlist, max 20 `[A-Z0-9]` symbols. |
| `UT_BOT_POLL_INTERVAL_MS` | `60000` | eligible | Poll cadence (15000-3600000). |
| `UT_BOT_WARMUP_CANDLES` | `200` | eligible | Required closed candles for warm-up and fetch target (12-1000). The worker skips evaluation with `insufficient_history` (`requiredCandles`, `receivedCandles`) without advancing the close watermark whenever fewer than `UT_BOT_WARMUP_CANDLES` closed bars are returned. Open bars do not count toward warm-up. Because the provider request limit is capped at `1000`, setting `UT_BOT_WARMUP_CANDLES=1000` only passes when all 1000 returned bars are closed (999 closed + 1 open skips). |
| `UT_BOT_MODE` | `shadow` | environment-only | Controls outbound delivery. |
| `UT_BOT_TELEGRAM_CHAT_IDS` / `UT_BOT_WHATSAPP_CHAT_IDS` | empty | environment-only | Destinations. |
| `UT_BOT_WORKER_ROLE` | `web` | environment-only | `web`, `worker`, `disabled`; process-startup gate. |

## Status

`GET /api/status` and `GET /api/capabilities` expose `featureFlags.utBotAlerts`
and `dependencies.utBotAlertWorker`:

- `running`, `mode`, `workerRole`, `pollIntervalMs`, `warmupCandles`,
  `destinationCounts` (counts only, never IDs);
- `lastRunAt` / `lastRunCompletedAt` — a recent value with no signals means a
  quiet market; a stale value while `running: true` means a stalled worker;
- `symbols.<SYMBOL>.lastEvaluatedCloseTime`, `lastCheckedAt`, `lastSignal`,
  `lastError`;
- `counters`: `ticks`, `evaluations`, `alreadyEvaluated`, `signals`,
  `shadowSignals`, `delivered`, `deliveryFailures`, `duplicates`,
  `reservationErrors`, `noDestinations`, `notificationUnavailable`, and
  `skipped.{providerError,malformed,outOfOrder,gap,insufficientHistory,stale}`.

Counters are process-local and reset on restart.

## Rollout and rollback

1. Set `UT_BOT_SYMBOLS` and `ENABLE_UT_BOT_ALERTS=true` with `UT_BOT_MODE=shadow`;
   compare `lastSignal` against TradingView for a few 4h closes.
2. Configure destinations and set `UT_BOT_MODE=delivery`.
3. Rollback: set `ENABLE_UT_BOT_ALERTS=false` (Remote Config or env) or
   `UT_BOT_MODE=shadow`. No other feature depends on this worker, and
   reservation documents expire via TTL on `expiresAt`.
