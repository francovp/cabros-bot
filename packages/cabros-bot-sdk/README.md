# cabros-bot-sdk

Official thin Node.js client SDK for the Cabros Bot HTTP API.

- Native `fetch` with `AbortController` timeouts (zero runtime dependencies)
- Automatic `x-api-key` header authentication (never placed in URL query strings)
- First-class `Idempotency-Key` pass-through and `{ data, status, idempotencyReplay, etag }` response envelope
- JSDoc-typed for IDE autocomplete in plain JavaScript and TypeScript projects
- Contract-aligned with the bot's [OpenAPI 3.1 specification](../../src/openapi/openapi.json)

## 4-Step Quickstart

### 1. Install

In this monorepo workspace:

```bash
pnpm install
pnpm --filter cabros-bot-sdk build
```

Or import directly from the workspace package:

```js
const { CabrosBotClient, CHANNELS, JOB_TYPES } = require('cabros-bot-sdk');
```

### 2. Instantiate

```js
const client = new CabrosBotClient({
	baseUrl: process.env.CABROS_BOT_URL || 'http://127.0.0.1:3000',
	apiKey: process.env.WEBHOOK_API_KEY,
	timeoutMs: 15000,
});
```

### 3. Call

```js
const statusRes = await client.getStatus();
console.log(statusRes.status, statusRes.data);

const alertRes = await client.sendAlert(
	{
		text: 'BINANCE:BTCUSDT broke resistance with strong volume',
		channels: [CHANNELS[0]],
	},
	{
		idempotencyKey: 'btc-breakout-2026-12-09-01',
		dryRun: true,
	},
);
```

### 4. Handle Replay

Every method resolves to `{ data, status, idempotencyReplay, etag }`. `etag` is the exact server validator, or `null` if absent. `idempotencyReplay` is derived strictly from the server's `Idempotency-Replay` response header:

For conditional polling, retain the previous data when the server returns 304 (unchanged):

```js
const first = await client.getStatus();
const next = await client.getStatus({ ifNoneMatch: first.etag ?? undefined });
const currentData = next.status === 304 ? first.data : next.data;
// Retain next.etag when present for the following poll.
```

```js
if (alertRes.idempotencyReplay) {
	console.log('Server replayed cached response for idempotency key');
} else {
	console.log('Freshly processed:', alertRes.data);
}
```

## Available Methods

- `sendAlert(input, options?)` — `POST /api/webhook/alert`
- `sendMessage(input, options?)` — `POST /api/webhook/message`
- `replayAlert(alertId, input?, options?)` — `POST /api/alerts/{alertId}/replay`
- `createJob(type, input?, options?)` — `POST /api/jobs/tradingview-analysis`
- `getJob(jobId, options?)` — `GET /api/jobs/{jobId}`
- `listAlerts(input?, options?)` — `GET /api/alerts`
- `summarizeAlerts(input?, options?)` — `GET /api/alerts/summary`
- `getStatus(options?)` — `GET /api/status`

## Scripts

```bash
pnpm --filter cabros-bot-sdk build
pnpm --filter cabros-bot-sdk test
```

# Response protocol errors

SDK methods return JSON objects on successful responses. If a success response
has an incompatible content type, malformed JSON, or a non-object JSON value,
the client throws `CabrosBotError` with code `INVALID_RESPONSE`, the HTTP
status, and `retryable: false`. The error does not retain the response body.
HTTP 204, 205 without a body, and 304 still return `data: null`; non-success responses remain HTTP
errors.

HTTP error `details` contains only the numeric `retryAfterSeconds` when present;
other response fields are not retained there.
