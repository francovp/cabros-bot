# Isolated Binance Margin — Simulator Runbook (Issue #1604)

## Compatibility verdict

There is **no supported non-production Binance API for isolated margin
account, borrow, order, or repay**. The adapter therefore ships an offline
in-process simulator only and **never falls back to production**. This is the
issue's documented fallback (`deliver an offline simulator and documented
gap; do not fall back to production`), not a workaround to be silently
replaced by live calls later.

Official endpoint coverage checked for this verdict:

| Surface | Official source | Margin borrow/repay coverage |
| --- | --- | --- |
| Margin borrow/repay (production) | [Margin Account Borrow/Repay](https://developers.binance.com/docs/margin_trading/borrow-and-repay/Margin-Account-Borrow-Repay) | Production `/sapi` only |
| Spot Testnet environment | [Testnet general info](https://github.com/binance/binance-spot-api-docs/blob/master/testnet/general-info.md) | `/api` endpoints only; states explicitly that `/sapi` endpoints are not available on the Spot Test Network |
| Demo Mode | [Demo Mode general info](https://github.com/binance/binance-spot-api-docs/blob/master/demo-mode/general-info.md) | Spot `/api` endpoints only (`https://demo-api.binance.com/api`); no margin/`/sapi` coverage documented |
| Binance non-production environments index | [Binance API introduction](https://developers.binance.com/en/docs/introduction) | No isolated-margin sandbox environment listed |

Consequences that are enforced in code, not just documented:

- `MARGIN_MODES` is exactly `['simulator']`. `testnet`, `demo`, `live`, and
  empty-but-explicit modes fail closed with
  `503 MARGIN_SANDBOX_UNAVAILABLE` before any client is built.
- The simulator never `require`s the `binance` package, never reads
  `BINANCE_API_KEY`/`BINANCE_API_SECRET`, and never returns a raw Binance
  account payload.
- Cross margin is unreachable: only `scope: 'isolated'` is accepted; any
  other scope fails with `400 MARGIN_SCOPE_NOT_ALLOWED` before state changes.
- Margin credentials, positions, controls, and records are separate from
  Spot: the margin pause control is an independent in-process control and
  **never reads or writes `tradingControl/state`**. Pausing margin does not
  pause Spot, and pausing Spot does not unpause margin.
- UT Bot and the existing Spot execution workflow are untouched. Automated
  signal initiation is out of scope and still requires the separate policy
  review in #1601.

## Enabling

Off by default. Set exactly one environment variable:

```bash
ENABLE_BINANCE_MARGIN_SIMULATOR=true
```

Valid value is exactly `true`; anything else disables every state-changing
step with `403 FEATURE_DISABLED`. This is a security/startup control and is
**environment-only** — it is excluded from Firebase Remote Config, mirroring
the other trading gates. Alert delivery is never gated by this flag: margin
failures are fail-closed for order/risk state and fail-open for alerts.

## Lifecycle exercised by the simulator

```text
borrow ──► sell (short) ──► buyback ──► repay ──► repaid (flat + complete)
```

Every step validates, before mutating state: enablement, simulator mode,
isolated scope, symbol allow-list, margin-only pause state, borrowability,
balances/debt verifiability, notional against the configured maximum, and
the minimum margin ratio. If protection, balances, or debt cannot be
verified, the step fails closed (`503 MARGIN_STATE_UNVERIFIABLE` or
`503 MARGIN_CONTROL_UNAVAILABLE`) and creates no loan.

The ledger tracks, per loan: `loanRef`, borrow/sell/buyback/repay order
refs, borrowed/sold/repurchased/repaid quantities, available inventory,
principal, accrued interest, repaid amount, and residual debt
(`outstanding principal + outstanding interest`; repayments reduce the
outstanding components, they are not subtracted twice). All quantities are
decimal strings computed with BigInt fixed-point arithmetic — never floats.
Quote funds follow the same lifecycle: sell proceeds are credited, buyback
costs are deducted and must be covered before a fill is accepted, principal
is settled by returning the borrowed base at repay (it was never credited as
quote), and only the interest portion is payable from quote at repay —
interest is accrued before that funds check, so an account that cannot cover
the interest due fails closed with `MARGIN_INSUFFICIENT_BALANCE`.

**Truthful flatness:** `flat` is true only with zero residual debt, zero
available inventory, and no pending reconciliation. `complete` additionally
requires the `repaid` state. A bought-back but unrepaid loan is **not**
flat, and a repaid loan with a pending reconciliation is **not** complete:
debt that remains is reported as debt.

## States

| State | Meaning |
| --- | --- |
| `idle` | No loan exists (status projection only) |
| `borrowed` | Borrow confirmed; inventory available to sell |
| `indeterminate` / `borrow_requested` | Borrow outcome unknown; every further step is blocked until `reconcile()` |
| `sell_partial` | Part of the borrowed inventory sold |
| `sold` | Full borrowed quantity sold |
| `sell_failed` | Short sell failed; reconcile before retry |
| `buyback_ready` | Reconciled after a failed buyback; buyback may be retried |
| `buyback_partial` | Part of the short bought back; liability remains |
| `buyback_filled` | Short fully bought back; principal/interest still owed |
| `buyback_failed` | Buyback canceled/failed; debt remains, retry blocked until `reconcile()` |
| `repay_ready` | Reconciled after a failed repay; repay may be retried |
| `repay_partial` | Part of the debt repaid; residual debt remains |
| `repaid` | Principal and interest fully repaid |
| `repay_failed` | Repay failed; debt remains, retry blocked until `reconcile()` |

## Failure handling

- **Partial fills:** cumulative quantities drive the state, so a second
  partial-fill call that completes the short transitions to `sold`/
  `buyback_filled`. `partialFills` counts each under-filled attempt.
- **Canceled/failed buyback or repay:** the loan keeps its debt, enters
  `buyback_failed`/`repay_failed`, and sets `requiresReconciliation`. Any
  further mutation throws `409 MARGIN_RECONCILIATION_REQUIRED` (and
  increments `retriesBlocked`) until `reconcile()` confirms exchange state.
- **Reconciliation unavailable:** `reconcile()` throws
  `503 MARGIN_RECONCILIATION_UNAVAILABLE` and the indeterminate state is
  preserved. Never retry with a fresh idempotency key to bypass it.
- **Insufficient borrowing:** borrowable inventory below the requested
  quantity fails with `409 MARGIN_INSUFFICIENT_BORROWABLE` and creates no
  loan (`borrowAttempts` increments, `borrowSuccesses` does not).
- **Duplicate/indeterminate loan requests:** the borrow idempotency key is
  claimed with its request fingerprint. Replaying the same key + payload
  returns the same loan (counted in `duplicateLoanRequests`); reusing the
  key with a different payload fails with
  `409 MARGIN_IDEMPOTENCY_CONFLICT`.
- **Restart:** `snapshot()` persists loans, order refs, idempotency claims,
  counters, last error category, exchange view, and pause state;
  `initialState` restores them on a fresh adapter. A loan restored after
  buyback but before repay still reports `flat: false` and cannot repay
  while margin-paused.

## Read-only status and metrics

`GET /api/status` and `GET /api/capabilities` expose
`featureFlags.binanceMarginSimulator` and `dependencies.binanceMargin`
(schema `BinanceMarginDependency` in `src/openapi/openapi.json`): mode,
supported modes, `noLiveFallback: true`, scope, allow-listed symbols,
current state, `loanRef`, `flat`, `complete`, `residualDebt`, paused/blocked,
the closed-enum `lastErrorCategory`, and the process-local counters
(`borrowAttempts`/`borrowSuccesses`, `sellAttempts`/`sellSuccesses`,
`buybackAttempts`/`buybackSuccesses`, `repayAttempts`/`repaySuccesses`,
`partialFills`, `duplicateLoanRequests`, `reconciliations`, `retriesBlocked`,
`failures`). Counters reset on process restart. No credentials, account
payloads, or Spot control state appear. The public status endpoint
(`/api/public/status`) uses an explicit allow-list and does not include
margin state.

## Operator procedure for a stuck loan

1. Read `dependencies.binanceMargin` on `/api/status`: note `state`,
   `residualDebt`, `flat`, `complete`, `lastErrorCategory`, and
   `retriesBlocked`.
2. If `requiresReconciliation` behaviour is observed (retries returning
   `MARGIN_RECONCILIATION_REQUIRED`), call `reconcile({ loanRef })` on the
   adapter. Do not mint a new idempotency key to force a second loan.
3. If reconciliation reports unavailable, fix the exchange/balance/debt
   verification source first; the loan intentionally stays indeterminate.
4. Resume margin only via the margin-only control (`resume()`), never by
   resuming Spot. Spot pause state has no effect on margin and vice versa.
5. Repay only after `buyback_filled`; the adapter rejects repay with
   `409 MARGIN_BUYBACK_INCOMPLETE` while any short remains open.

## Coverage

`tests/unit/binance-margin-adapter.test.js` covers offline: sandbox
isolation (disabled default, non-simulator modes, credential/payload
non-exposure, cross-margin rejection, margin-only pause), the full
borrow → sell → buy back → repay lifecycle with interest accrual, partial
fills, canceled/failed buyback, insufficient borrowing, unverifiable
balances/debt, notional and minimum-margin validation, duplicate and
conflicting idempotency keys, indeterminate borrow + reconciliation,
reconciliation unavailability, repay failure, and snapshot/restart restore.
`tests/integration/status-endpoint.test.js` and
`tests/unit/postman-collection.test.js` cover the status contract.
