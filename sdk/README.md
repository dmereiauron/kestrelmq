# `@kestrelmq/sdk`

Zero-dependency, strongly typed ESM TypeScript client SDK for [KestrelMQ](https://github.com/dmereiauron/kestrelmq) built on native `fetch` with RFC 9457 (`application/problem+json`) error parsing.

## Installation

```bash
npm install @kestrelmq/sdk
```

> **Local development across sibling repositories:** Before publishing a new version to npm, you can link the SDK directly from a local checkout (e.g., from a neighboring frontend or service repo) via `"@kestrelmq/sdk": "file:../kestrelmq/sdk"` in `package.json` after running `npm --prefix ../kestrelmq/sdk run build`.

## Quickstart

```ts
import {
  KestrelApiError,
  KestrelClient,
  KestrelTimeoutError,
} from '@kestrelmq/sdk';

const kestrel = new KestrelClient({
  baseUrl: process.env.KESTREL_BASE_URL ?? 'http://localhost:3000',
  apiKey: process.env.KESTREL_API_KEY!, // kmq_live_...
  timeoutMs: 10_000,
});

try {
  // Dispatch an idempotent outbound notification event
  const receipt = await kestrel.events.send({
    event: 'order.paid',
    payload: {
      orderId: 'ord_9001',
      amount: 149.99,
      customer: { email: 'ada@example.com' },
    },
    idempotencyKey: 'order-paid-ord_9001',
  });

  console.log('Queued deliveries:', receipt.deliveryIds);

  // Inspect deliveries with cursor pagination & fetch workspace analytics
  const deliveries = await kestrel.deliveries.list({ limit: 20, status: 'FAILED' });
  const summary = await kestrel.analytics.summary('24h');
  console.log({ failedCount: deliveries.data.length, successRate: summary.successRate });
} catch (error) {
  if (error instanceof KestrelApiError) {
    console.error(error.status, error.title, error.detail, error.retryAfterSec);
  } else if (error instanceof KestrelTimeoutError) {
    console.error(error.message);
  }
}
```

## Send an event

```ts
import { KestrelClient, type SendEventResponse } from '@kestrelmq/sdk';

const kestrel = new KestrelClient({ baseUrl: 'http://localhost:3000', apiKey: process.env.KESTREL_API_KEY! });

// sendEvent is exposed as `events.send`
const receipt: SendEventResponse = await kestrel.events.send({
  event: 'order.paid',
  payload: { orderId: 'ord_9001' },
  idempotencyKey: 'order-paid-ord_9001',
});
```

## Verify a webhook

Pass the raw request body, not re-serialized JSON.

```ts
import { verifyWebhookSignature } from '@kestrelmq/sdk';

// KestrelMQ Core sends the timestamp and signature as separate headers.
const valid: boolean = verifyWebhookSignature({
  payload: rawBody,
  signatureHeader: req.headers['x-kestrelmq-signature'] as string, // v1=<new>,v1=<old>
  timestamp: req.headers['x-kestrelmq-timestamp'] as string,
  secret: process.env.KESTREL_WEBHOOK_SECRET!,
  toleranceSec: 300, // default
});
```

A combined `t=<ts>,v1=<sig>,v1=<sig>` header also works; omit `timestamp`.

## API Surface

- `kestrel.events.send(input)` — `POST /v1/events` (idempotent event ingestion & `deliverAt` scheduling)
- `kestrel.events.sendBulk(csv, options?)` — `POST /v1/events/bulk` (`Blob`, `Buffer`, `Uint8Array`, `string`, or stream)
- `kestrel.deliveries.list(params?)` — `GET /v1/deliveries` (keyset cursor pagination)
- `kestrel.deliveries.get(id)` — `GET /v1/deliveries/:id` (delivery details + attempt audit trail)
- `kestrel.deliveries.replay(id)` — `POST /v1/deliveries/:id/replay`
- `kestrel.deliveries.cancel(id)` — `POST /v1/deliveries/:id/cancel`
- `kestrel.analytics.summary(window?)` — `GET /v1/analytics/summary` (`'24h' | '7d' | '30d'`)

## License

MIT

## Search deliveries (0.3.0)

```ts
const page = await kestrel.deliveries.list({ q: 'orderId', limit: 20 });
const next = page.nextCursor
  ? await kestrel.deliveries.list({ q: 'orderId', limit: 20, cursor: page.nextCursor })
  : null;
```

`q` is literal, trimmed to 1–255 characters by Core. It matches case-insensitive event-name substrings and exact lifecycle statuses; case-sensitive exact idempotency keys and top-level payload object keys; and exact event/delivery UUIDs. Dotted keys stay literal. Results contain delivery metadata without payloads or idempotency keys. Omit `q` to preserve normal listing. Deploy the KAN-11 Core migration/API before consumers use this option.
