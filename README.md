# KestrelMQ

[![Node.js](https://img.shields.io/badge/Node.js-22%2B%20%2F%2026-5FA04E?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Redis](https://img.shields.io/badge/Redis-8.2-FF4438?logo=redis&logoColor=white)](https://redis.io)
[![MCP](https://img.shields.io/badge/MCP-Enabled-8A2BE2)](#mcp-server-integration-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**Self-hosted, multi-tenant notification orchestration and guaranteed webhook delivery platform.**

KestrelMQ decouples outbound notifications (Webhooks, Email via Mailgun, Telegram Bot API) and inbound third-party webhooks (Stripe, Shopify, GitHub, Custom HMAC) from primary application backends with transactional persistence, BullMQ exponential backoff retries, cryptographic secret storage, and zero-downtime deployment buffering.

**[Self-Host in 5 Minutes](#self-host-in-5-minutes)** · **[Live Cloud](https://app.kestrelmq.dev)** · **[Engineering Blog](https://kestrelmq.dev/blog)** · **[API Collection](docs/api-collection/)** · **[Contributing](CONTRIBUTING.md)**

---

## Self-Host in 5 Minutes

Requires Docker with Compose v2, `openssl`, `curl` and `git`.

```bash
git clone https://github.com/dmereiauron/kestrelmq.git
cd kestrelmq
./scripts/selfhost-up.sh
```

This generates `.env.selfhost`, starts PostgreSQL, Redis, migrations, API, worker and dashboard, then prints the dashboard URL (<http://localhost:3000>; API on `:8080`). Variables, HTTPS reverse proxy and upgrades: [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

---

## Table of Contents

- [Self-Host in 5 Minutes](#self-host-in-5-minutes)
- [Send Your First Event](#send-your-first-event)
- [Core Capabilities](#core-capabilities)
- [Architecture Overview](#architecture-overview)
- [Technology Stack](#technology-stack)
- [Quickstart](#quickstart)
- [Zero to First Delivered Webhook in 3 Minutes](#zero-to-first-delivered-webhook-in-3-minutes)
- [Server Configuration, Rate Limits & Data Retention](#server-configuration-rate-limits--data-retention)
  - [Environment Variables Reference](#environment-variables-reference)
  - [Rate Limits & Data Retention](#rate-limits--data-retention)
  - [Internal Admin API & Control-Plane Integration](#internal-admin-api--control-plane-integration)
  - [Rate Limit Response Headers](#rate-limit-response-headers)
- [Reliability & Security Guarantees](#reliability--security-guarantees)
- [Production Deployment & Operations](#production-deployment--operations)
  - [Database Migrations](#database-migrations)
  - [Reverse Proxy (Caddy & Nginx)](#reverse-proxy-caddy--nginx)
  - [Horizontal Scaling & Zero-Downtime Deploys](#horizontal-scaling--zero-downtime-deploys)
- [Bulk CSV Ingestion Format](#bulk-csv-ingestion-format)
- [Interactive OpenAPI / Swagger Documentation](#interactive-openapi--swagger-documentation-docs)
- [`@kestrelmq/sdk` Usage](#kestrelmqsdk-usage)
- [Python SDK (`kestrelmq`)](#python-sdk-kestrelmq)
- [API Collection (Postman / Bruno)](#api-collection-postman--bruno)
- [MCP Server Integration](#mcp-server-integration-mcp)
- [Testing & Verification Commands](#testing--verification-commands)
- [Contributing](#contributing)

---

## Send Your First Event

Every client needs a workspace API key (`kmq_live_...`). Create one in the dashboard, or follow [Zero to First Delivered Webhook](#zero-to-first-delivered-webhook-in-3-minutes). Point `KESTRELMQ_BASE_URL` at your instance (`http://localhost:8080` for the self-host bundle, `http://localhost:3000` in local development) and export the key:

```bash
export KESTRELMQ_BASE_URL=http://localhost:8080
export KESTRELMQ_API_KEY=kmq_live_...
```

<details open>
<summary><strong>TypeScript</strong> (<code>@kestrelmq/sdk</code>)</summary>

```bash
npm install @kestrelmq/sdk
```

```ts
import { KestrelClient } from '@kestrelmq/sdk';

const kestrel = new KestrelClient({
  baseUrl: process.env.KESTRELMQ_BASE_URL!,
  apiKey: process.env.KESTRELMQ_API_KEY!,
});

const receipt = await kestrel.events.send({
  event: 'order.paid',
  payload: { orderId: 'ord_9001', amount: 149.99 },
  idempotencyKey: 'order-paid-ord_9001',
});
console.log(receipt.eventId, receipt.deliveryIds);
```

</details>

<details>
<summary><strong>Python</strong> (<code>kestrelmq</code>)</summary>

```bash
pip install kestrelmq
```

```python
from kestrelmq import KestrelMQ

with KestrelMQ() as kestrel:  # reads KESTRELMQ_API_KEY and KESTRELMQ_BASE_URL
    receipt = kestrel.send_event(
        "order.paid",
        {"orderId": "ord_9001", "amount": 149.99},
        idempotency_key="order-paid-ord_9001",
    )
    print(receipt["eventId"], receipt["deliveryIds"])
```

Async: `AsyncKestrelMQ` has the same API with `await`. See [Python SDK](#python-sdk-kestrelmq).

</details>

<details>
<summary><strong>cURL</strong></summary>

```bash
curl -sS -X POST "$KESTRELMQ_BASE_URL/v1/events" \
  -H "Authorization: Bearer $KESTRELMQ_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-paid-ord_9001' \
  -d '{"event":"order.paid","payload":{"orderId":"ord_9001","amount":149.99}}'
```

Returns `202 Accepted` with `eventId` and `deliveryIds`. Repeating the request with the same `Idempotency-Key` returns the original event (`"idempotentReplay": true`).

</details>

<details>
<summary><strong>Claude Code / Cursor</strong> (MCP)</summary>

Claude Code:

```bash
claude mcp add --transport http kestrelmq "$KESTRELMQ_BASE_URL/mcp" --header "Authorization: Bearer $KESTRELMQ_API_KEY"
```

Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "kestrelmq": {
      "url": "http://localhost:8080/mcp",
      "headers": { "Authorization": "Bearer ${env:KESTRELMQ_API_KEY}" }
    }
  }
}
```

Then ask: *"Send an order.paid event for ord_9001 and show me its delivery attempts."* See [MCP Server Integration](#mcp-server-integration-mcp) for all tools.

</details>

---

## Core Capabilities

- **Strict API vs. Worker Separation:** The HTTP API Gateway (`src/main.ts`) validates, persists, and enqueues events in `<10ms` (`202 Accepted`) without ever performing external HTTP calls. Isolated background workers (`src/worker.ts`) execute deliveries, decrypt credentials in memory, and record audit trails.
- **At-Least-Once Delivery & Jittered Backoff:** Automatic retry progression (`10s -> 1m -> 5m -> 30m -> 2h` with ±10% jitter, max 5 attempts), fatal `4xx` vs. transient `429`/`5xx`/network classification, Dead Letter Queue (`deliveries-dlq`), and manual `Replay` / `Cancel`.
- **Cryptographic Security:**
  - `AES-256-GCM` AEAD encryption at rest for provider credentials and inbound signing secrets.
  - `SHA-256` hashed workspace API keys (`kmq_live_...`) with 300s Redis lookup caching.
  - `Argon2id` user password hashing + atomic Redis Lua refresh-token rotation with OAuth 2.0 reuse detection.
  - Outbound `X-KestrelMQ-Timestamp` + `X-KestrelMQ-Signature` (`v1=<hmac-sha256>`) webhook signing.
  - Recursive sensitive-key redaction across logs and `delivery_attempts` audit snapshots.
- **Routing, Templating & Schema Contracts:** Wildcard (`order.*`, `*`) and prototype-safe JsonLogic rule evaluation, sandboxed Handlebars templates with Bring-Your-Own-Template (BYOT) fallback, Sample-to-Schema JSON Schema inference, and Ajv validation (`DISABLED`, `WARN`, `STRICT`).
- **Inbound Webhook Gateway & Buffering:** Constant-time `rawBody` HMAC verification (`Stripe`, `Shopify`, `GitHub`, `Custom HMAC`), ingress/egress rate shaping, and `Pause` / `Resume` buffering during downstream deployments or migrations.
- **High-Throughput Operations:** Backpressure-driven RFC 4180 streaming CSV bulk ingestion (`POST /v1/events/bulk`), zero-`OFFSET` keyset cursor pagination, Redis ZSET sliding-window rate limiting, 60s Cache-Aside analytics (`PERCENTILE_CONT(0.95)`), and daily retention cleanup.
- **Typed SDKs & OpenAPI Docs:** Zero-dependency `@kestrelmq/sdk` TypeScript client, the `kestrelmq` Python client (sync + async, `httpx`), RFC 9457 error parsing, a Postman/Bruno collection, and interactive Swagger UI at `/docs`.
- **MCP Server for AI Agents:** Official `@nestjs/mcp` Streamable HTTP server at `/mcp`. It exposes six tenant-isolated tools and two discovery resources to Claude Code, Cursor, and other MCP clients, authenticated with workspace API keys.

---

## Architecture Overview

### Delivery Pipeline

Every event takes the same path from ingestion to a terminal state:

```mermaid
flowchart LR
  Ingest["Ingest\nPOST /v1/events\n/v1/inbound/:slug · /mcp"]
  Outbox[("Postgres Outbox\nevent + deliveries\none transaction")]
  Queue[["BullMQ\ndeliveries queue\n(Redis)"]]
  Worker["SSRF-Pinned Worker\nresolve → block private IPs\n→ pin IP → HMAC-sign"]
  Target(["Destination\nWebhook · Mailgun · Telegram"])
  DLQ[["DLQ\ndeliveries-dlq"]]
  Sweeper["Outbox Sweeper\n(every 60s)"]

  Ingest -->|"202 Accepted"| Outbox
  Outbox -->|"enqueue after commit"| Queue
  Sweeper -.->|"re-enqueue stale PENDING"| Queue
  Outbox -.-> Sweeper
  Queue --> Worker
  Worker -->|"2xx → DELIVERED"| Target
  Worker -->|"429 / 5xx / network\nbackoff 10s → 2h"| Queue
  Worker -->|"fatal 4xx or 5 attempts\n→ FAILED"| DLQ
  DLQ -.->|"manual replay"| Queue
```

1. **Ingest:** the API gateway validates the request, applies idempotency and rate limits, and makes no outbound calls.
2. **Postgres outbox:** the event and one delivery row per matching routing rule are written in a single transaction, so an accepted event is never lost.
3. **BullMQ:** jobs are enqueued after commit (`jobId = delivery.id`). The outbox sweeper re-enqueues any `PENDING` delivery older than 30 seconds, covering a crash between commit and enqueue.
4. **SSRF-pinned worker:** the isolated worker resolves the destination, rejects private and reserved addresses, and connects to the pinned IP, which blocks DNS rebinding. It decrypts credentials in memory, signs the body and records every attempt.
5. **DLQ:** fatal `4xx` responses or an exhausted retry budget move the delivery to `deliveries-dlq` as `FAILED`, ready for inspection and replay.

### System Components

```mermaid
flowchart LR
  subgraph Clients["Client Apps & Upstream Senders"]
    Backend["App Backend\n(@kestrelmq/sdk)"]
    Dashboard["Admin / Web UI\n(Bearer JWT)"]
    Agent["AI Agents\n(Claude Code / Cursor)"]
    External["Stripe / GitHub / Shopify\n(Signed Webhooks)"]
  end

  subgraph Gateway["API Gateway Process (src/main.ts)"]
    EventsAPI["POST /v1/events\nPOST /v1/events/bulk"]
    InboundAPI["POST /v1/inbound/:slug\n(rawBody HMAC + Pause/Resume)"]
    MgmtAPI["Workspaces / Rules / Templates\nDeliveries / Analytics / Docs"]
    McpAPI["/mcp\n(MCP Streamable HTTP)"]
  end

  subgraph Storage["State & Queue Layer"]
    PG[("PostgreSQL 18\n12 ACID Tables")]
    Redis[("Redis 8.2\nBullMQ + Rate Limits\nIdempotency + Cache")]
  end

  subgraph Workers["Isolated Worker Process (src/worker.ts)"]
    DeliveryProc["DeliveryProcessor\n(deliveries + deliveries-dlq)"]
    RetentionProc["RetentionProcessor\n(maintenance queue)"]
  end

  subgraph Targets["External Destinations"]
    WebhookTarget["Client Webhook URLs\n(X-KestrelMQ-Signature)"]
    Mailgun["Mailgun REST API"]
    Telegram["Telegram Bot API"]
  end

  Backend -->|"Bearer kmq_live_..."| EventsAPI
  Dashboard -->|"Bearer JWT + X-Workspace-Id"| MgmtAPI
  External -->|"HMAC Signature"| InboundAPI
  Agent -->|"Bearer kmq_live_..."| McpAPI

  EventsAPI --> PG
  EventsAPI --> Redis
  InboundAPI --> PG
  InboundAPI --> Redis
  MgmtAPI --> PG
  MgmtAPI --> Redis
  McpAPI --> PG
  McpAPI --> Redis

  Redis --> DeliveryProc
  Redis --> RetentionProc
  DeliveryProc --> PG
  RetentionProc --> PG

  DeliveryProc --> WebhookTarget
  DeliveryProc --> Mailgun
  DeliveryProc --> Telegram
```

---

## Technology Stack

| Layer | Technology |
| :--- | :--- |
| **Runtime & Language** | Node.js 26 LTS (`>=22.12.0` compatible), TypeScript 6.0 (`strict`, ESM `nodenext`) |
| **Framework** | NestJS 12 (`@nestjs/platform-express`, `@nestjs/bullmq`, `@nestjs/swagger`) |
| **Database & ORM** | PostgreSQL 18 Alpine + Prisma 7 (`prisma-client` ESM generator + `@prisma/adapter-pg`) |
| **Queues & Caching** | Redis 8.2 Alpine + BullMQ 6 + `ioredis` Lua scripts |
| **AI Agent Integration** | `@nestjs/mcp` + `@modelcontextprotocol/server` (stateless Streamable HTTP), Zod 4 tool schemas |
| **Testing** | Vitest 5 + `@testcontainers/postgresql` & `@testcontainers/redis` |

---

## Quickstart

### 1. Configure Environment Variables

Copy `.env.example` to `.env` and generate cryptographic secrets:

```bash
cp .env.example .env
```

Generate random secrets with OpenSSL and populate `.env`:

```bash
# Generate 64-hex-char AES-256-GCM master key (32 bytes) and distinct signing secrets:
openssl rand -hex 32   # -> ENCRYPTION_MASTER_KEY
openssl rand -hex 32   # -> APP_SECRET
openssl rand -hex 32   # -> JWT_ACCESS_SECRET
openssl rand -hex 32   # -> JWT_REFRESH_SECRET
```

### 2. Local Development (Infrastructure in Docker, App on Host)

Start PostgreSQL 18 and Redis 8.2:

```bash
docker compose up -d postgres redis
```

Install dependencies, generate the Prisma 7 ESM client, and apply migrations:

```bash
npm install
npx prisma generate
npx prisma migrate deploy
```

Start the **HTTP API Gateway** and the **Background Worker** in separate terminals:

```bash
# Terminal 1 — HTTP API Gateway (http://localhost:3000)
npm run start:dev

# Terminal 2 — Standalone BullMQ Worker (no HTTP listener)
npm run start:worker:dev
```

### 3. Full Production Deployment with Docker Compose

Build the multi-stage Alpine image (runs as non-root `USER node`) and start `postgres`, `redis`, `api`, and `worker`:

```bash
docker compose --profile full up --build -d
```

Or build and run the immutable image directly with separate entrypoints:

```bash
docker build -t kestrelmq:latest .

# Run HTTP API Gateway
docker run --rm -p 3000:3000 --env-file .env kestrelmq:latest node dist/main.js

# Run Isolated BullMQ Worker
docker run --rm --env-file .env kestrelmq:latest node dist/worker.js
```

---

## Zero to First Delivered Webhook in 3 Minutes

A fresh instance has no users, workspaces, or keys. This walkthrough bootstraps one end to end with `curl` and `jq`, against either deployment mode from the [Quickstart](#quickstart). Both the API and the worker must be running.

Pick a webhook target you can inspect (any HTTPS request bin, or a local receiver). If the worker runs in Docker and the receiver runs on your host, use `http://host.docker.internal:<port>` (Docker Desktop; on Linux add `extra_hosts: ["host.docker.internal:host-gateway"]` to the `worker` service).

```bash
export KMQ=http://localhost:3000
export WEBHOOK_URL=https://your-receiver.example.com/kestrelmq
```

**1. Register the first user** (`POST /v1/auth/register`) and capture the access token (valid for `JWT_ACCESS_TTL_SEC`, 15 minutes by default):

```bash
ACCESS_TOKEN=$(curl -sf -X POST "$KMQ/v1/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"email":"ops@example.com","password":"change-me-Str0ng!","fullName":"Platform Ops"}' \
  | jq -r '.accessToken')
```

Passwords must be 8–128 characters. When the token expires, sign in again with `POST /v1/auth/login` (`email`, `password`).

**2. Create a workspace** (`POST /v1/workspaces`). The creator becomes `OWNER`. The response also contains `webhookSigningSecret`, the HMAC key your receivers use to [verify `X-KestrelMQ-Signature`](#verifying-outbound-webhook-signatures-x-kestrelmq-signature); store it now.

```bash
WORKSPACE=$(curl -sf -X POST "$KMQ/v1/workspaces" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Acme Commerce","slug":"acme-commerce"}')
WORKSPACE_ID=$(echo "$WORKSPACE" | jq -r '.id')
WEBHOOK_SIGNING_SECRET=$(echo "$WORKSPACE" | jq -r '.webhookSigningSecret')
```

**3. Generate a workspace API key** (`POST /v1/workspaces/:id/api-keys`, `OWNER` or `ADMIN`). The plaintext `kmq_live_...` key is returned once; only its SHA-256 hash is stored.

```bash
KMQ_API_KEY=$(curl -sf -X POST "$KMQ/v1/workspaces/$WORKSPACE_ID/api-keys" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Production Checkout Service"}' \
  | jq -r '.apiKey')
```

**4. Create an outbound webhook integration and a routing rule.** Management routes take the JWT plus the target workspace in `X-Workspace-Id`. Credentials are encrypted with AES-256-GCM before they are stored.

```bash
INTEGRATION_ID=$(curl -sf -X POST "$KMQ/v1/integrations" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "X-Workspace-Id: $WORKSPACE_ID" \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --arg url "$WEBHOOK_URL" \
        '{name:"Order Fulfillment Webhook",channel:"WEBHOOK",provider:"CUSTOM_WEBHOOK",credentials:{url:$url}}')" \
  | jq -r '.id')

curl -sf -X POST "$KMQ/v1/rules" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "X-Workspace-Id: $WORKSPACE_ID" \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --arg id "$INTEGRATION_ID" '{eventName:"order.paid",integrationId:$id}')" | jq
```

`eventName` also accepts wildcards (`order.*`, `*`). Optional rule fields are `templateId`, `targetOverride` and `isActive`. Webhook target resolution order: `targetOverride` (a literal URL, or a `payload.*` / `recipient.*` dot-path), then `recipient.webhookUrl` on the event, then the integration's `credentials.url`.

**5. Send a test event** (`POST /v1/events`, API key auth) **and verify delivery** (`GET /v1/deliveries`):

```bash
curl -s -X POST "$KMQ/v1/events" \
  -H "Authorization: Bearer $KMQ_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-paid-ord_9001' \
  -d '{"event":"order.paid","payload":{"orderId":"ord_9001","amount":149.99}}' \
  | jq '{eventId, deliveryIds}'

sleep 2

curl -s "$KMQ/v1/deliveries?limit=5" \
  -H "Authorization: Bearer $KMQ_API_KEY" \
  | jq '.data[] | {id, status, attemptCount, event: .event.eventName}'
```

The event returns `202 Accepted` (or `200` when the same `Idempotency-Key` is replayed within 24h). A healthy pipeline shows `"status": "DELIVERED"`. For the full attempt timeline (masked request payload, response status and body, error message, duration), call `GET /v1/deliveries/:id`. Failed deliveries can be retried with `POST /v1/deliveries/:id/replay`.

| Symptom | Likely cause |
| :--- | :--- |
| `deliveryIds` is empty | No active rule matches the event name. |
| Status stays `PENDING` | The worker process is not running, or it cannot reach Redis. |
| Status `RETRYING` | Target returned `429`/`5xx` or timed out (10s); the retry schedule is `10s -> 1m -> 5m -> 30m -> 2h`. |
| Status `FAILED` after one attempt | Target returned a non-`429` `4xx` (fatal, not retried). |

---

## Server Configuration, Rate Limits & Data Retention

### Environment Variables Reference

Both processes validate their environment with Zod at boot (`src/config/env.validation.ts`) and refuse to start on any violation, printing every failing field.

| Variable | Type | Default | Required | Description |
| :--- | :--- | :--- | :---: | :--- |
| `NODE_ENV` | `development` \| `production` \| `test` | `development` | No | Runtime mode. `test` skips loading `.env` (used by the Testcontainers E2E suite). |
| `PORT` | integer `1`–`65535` | `3000` | No | HTTP listen port of the API gateway. The worker has no HTTP listener. |
| `POSTGRES_URL` | `postgres://` or `postgresql://` URL | — | **Yes** | PostgreSQL connection string used by Prisma (`@prisma/adapter-pg`) and `prisma migrate`. |
| `REDIS_URL` | `redis://` or `rediss://` URL | — | **Yes** | Redis connection for BullMQ queues, rate limits, idempotency locks, refresh-token families, and caches. Use `rediss://` for TLS. |
| `APP_SECRET` | string, min 32 chars | — | **Yes** | Application secret, validated at boot. Not consumed by any module yet; reserved for application-level signing. |
| `ENCRYPTION_MASTER_KEY` | exactly 64 hex chars (32 bytes) | — | **Yes** | AES-256-GCM master key for integration credentials and inbound signing secrets. Changing it makes existing encrypted rows unreadable. |
| `JWT_ACCESS_SECRET` | string, min 32 chars | — | **Yes** | HMAC secret for access JWTs. Must differ from `JWT_REFRESH_SECRET`. |
| `JWT_REFRESH_SECRET` | string, min 32 chars | — | **Yes** | HMAC secret for refresh JWTs. Must differ from `JWT_ACCESS_SECRET`. |
| `JWT_ACCESS_TTL_SEC` | positive integer | `900` | No | Access token lifetime (15 minutes). |
| `JWT_REFRESH_TTL_SEC` | positive integer | `604800` | No | Refresh token lifetime (7 days). |
| `RATE_LIMIT_WINDOW_MS` | positive integer | `60000` | No | Sliding-window length for the per-workspace API rate limit. |
| `RATE_LIMIT_MAX` | positive integer | `3000` | No | Requests per window for every workspace. |
| `RETENTION_DAYS` | positive integer | `30` | No | Default age after which terminal deliveries and their `delivery_attempts` are purged; a workspace `retention_days` value overrides it. |
| `BACKOFF_SCALE_FACTOR` | positive number | `1` | No | Multiplier applied to the retry schedule (`10s -> 1m -> 5m -> 30m -> 2h`). Keep `1` in production; tests use small values to compress retries. |
| `CORS_ORIGINS` | comma-separated origins | `http://localhost:3001` | No | Allowed browser origins for CORS and for the CSRF origin check on cookie-authenticated mutating requests. |
| `COOKIE_DOMAIN` | string | unset | No | Domain of the `kmq_access` / `kmq_refresh` cookies. Unset binds them to the API host. |
| `COOKIE_SAMESITE` | `none` \| `lax` \| `strict` | `none` in production, `lax` otherwise | No | `SameSite` attribute of the session cookies. `none` is rejected unless `NODE_ENV=production`. |
| `ALLOW_PRIVATE_WEBHOOK_TARGETS` | boolean | `false` | No | Dev/test only: skips the SSRF address block-list so webhooks can target `localhost` and private ranges (DNS pinning stays on). Boot fails if it is `true` with `NODE_ENV=production`. |
| `WORKER_SHUTDOWN_TIMEOUT_MS` | positive integer | `25000` | No | Maximum time the worker drains in-flight jobs after `SIGTERM`/`SIGINT` before forcing shutdown. |
| `CIRCUIT_BREAKER_THRESHOLD` | non-negative integer | `25` | No | Consecutive terminal/`5xx`/timeout delivery failures that auto-pause an outbound integration. `0` disables the circuit breaker. |
| `SECRET_ROTATION_GRACE_HOURS` | integer `0`-`720` | `24` | No | Default grace window after `POST /v1/workspaces/:id/rotate-secret` during which the previous signing secret still signs requests. Overridable per call with `gracePeriodHours`. |
| `CORE_ADMIN_SECRET` | string | unset | No | *Optional, control-plane only.* Shared secret for the [Internal Admin API](#internal-admin-api--control-plane-integration) (`x-internal-secret`). While unset every `/internal/*` request returns `401`. |
| `CLOUD_USAGE_WEBHOOK_URL` | `http(s)://` URL | unset | No | *Optional, control-plane only.* When set, the worker reports completed-delivery counts here every 60 seconds. Reporting is fully disabled while unset. |
| `CLOUD_USAGE_SECRET` | string | unset | No | *Optional, control-plane only.* Sent as the `x-cloud-secret` header on usage reports. |

`docker-compose.yml` additionally reads these from `.env` to provision the bundled containers:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | — (required) | Credentials of the bundled PostgreSQL container. The `api` and `worker` services build `POSTGRES_URL` from them. |
| `POSTGRES_PORT` | `5432` | Host port published for PostgreSQL. |
| `REDIS_PORT` | `6379` | Host port published for Redis. |

> **Compose precedence:** the `api` and `worker` services load the whole `.env` via `env_file`, so optional tuning such as `RATE_LIMIT_*` and `BACKOFF_SCALE_FACTOR` applies without extra configuration. Their explicit `environment:` block still wins for `NODE_ENV` (`production`), `PORT` (`3000`, API only), and the container-network `POSTGRES_URL` / `REDIS_URL`, so the host-oriented `localhost` URLs in `.env` do not leak into containers. Host processes (`npm run start:*`) and `docker run --env-file .env` read every variable directly.

### Rate Limits & Data Retention

KestrelMQ has no plans, tiers or built-in usage caps. Every workspace shares the same limits, set per deployment:

- **API rate limit.** `RateLimitGuard` enforces `RATE_LIMIT_MAX` requests per `RATE_LIMIT_WINDOW_MS` per workspace (Redis sliding window). Restart the API after changing either value.
- **Retention.** On startup the worker registers a BullMQ job scheduler on the `maintenance` queue that runs `cleanup-delivery-attempts` daily at `03:00` (cron `0 3 * * *`, evaluated in the worker's time zone; UTC in the default container image). It deletes `delivery_attempts` older than `RETENTION_DAYS`, then the terminal (`DELIVERED`, `FAILED`, `CANCELED`) `deliveries` past the same cutoff, in batches of `1,000` rows, up to `100` batches per run. Non-terminal deliveries and `events` rows are not purged.

`GET /v1/workspaces/:id` (any member) returns `id`, `name`, `slug`, `rateLimitPerMinute` (`RATE_LIMIT_MAX` normalised to `RATE_LIMIT_WINDOW_MS`), `retentionDays`, `createdAt` and `updatedAt`. `PATCH /v1/workspaces/:id` (`OWNER`, `ADMIN`) renames the workspace.

### Internal Admin API & Control-Plane Integration

The core boots with only `POSTGRES_URL`, `REDIS_URL` and the JWT/crypto secrets. To run it as the data plane of a hosted service, set `CORE_ADMIN_SECRET` and a control plane can provision and manage tenants through `/internal/*` (outside the `/v1` prefix, hidden from `/docs`). Every request needs the header `x-internal-secret: <CORE_ADMIN_SECRET>` (compared in constant time); a missing or wrong header, or an unset `CORE_ADMIN_SECRET`, returns `401`.

| Method | Path | Body | Success |
| :--- | :--- | :--- | :--- |
| `POST` | `/internal/workspaces` | `{ "externalRef": string, "name": string }` | `201 { coreWorkspaceId, externalRef, apiKey, createdAt }`. `apiKey` is a live workspace key (`kmq_live_...`), shown once. `409` if `externalRef` exists. |
| `PATCH` | `/internal/workspaces/:id/status` | `{ "isSuspended": boolean, "reason"?: string }` | `200 { coreWorkspaceId, isSuspended, suspendedReason, updatedAt }` |
| `PATCH` | `/internal/workspaces/:id/plan` | `{ "plan": "FREE" \| "PRO", "retentionDays"?: number }` | `200 { coreWorkspaceId, retentionDays }`. Defaults: `FREE` 7, `PRO` 30. Workspaces created through this API start at 7. |
| `GET` | `/internal/workspaces/:id/metrics` | — | `200 { coreWorkspaceId, totalDeliveriesCurrentMonth, failedDeliveriesCurrentMonth, activeEndpoints }` (deliveries created since the start of the current UTC month; bounded by `RETENTION_DAYS`) |
| `DELETE` | `/internal/workspaces/:id` | — | `204`. Cascades to all workspace data and purges the key and state caches. |

**Suspension.** The state lives in `workspaces.is_suspended` / `suspended_reason` and is mirrored to Redis (`workspace:{id}:state`) on every change. `POST /v1/events`, `POST /v1/events/bulk` and `POST /v1/inbound/:sourceSlug` check the Redis entry first (falling back to PostgreSQL on a miss and repopulating the cache) and reject suspended workspaces with `402 Payment Required`:

```json
{ "code": "WORKSPACE_SUSPENDED", "message": "Workspace ingestion is suspended", "reason": "Payment overdue" }
```

The response is an RFC 9457 problem document that also carries `type`, `title`, `status`, `detail`, `instance` and `timestamp`. Deliveries already queued are still processed.

**Usage reporting.** With `CLOUD_USAGE_WEBHOOK_URL` set, the worker counts each successful delivery in Redis (`usage:pending:{coreWorkspaceId}`) and every 60 seconds drains the counters atomically and sends

```json
{ "batchId": "uuid", "timestamp": "ISO-8601", "deliveries": [{ "coreWorkspaceId": "uuid", "count": 12 }] }
```

with the header `x-cloud-secret: <CLOUD_USAGE_SECRET>`. On a network error, timeout or any non-2xx response the counts are put back, so nothing is lost; because a response can be lost after the control plane processed a batch, receivers should treat usage as at-least-once. Each attempt uses a fresh `batchId`.

### Rate Limit Response Headers

Every request that passes through `RateLimitGuard` carries:

| Header | When | Value |
| :--- | :--- | :--- |
| `X-RateLimit-Limit` | Always | Quota (`RATE_LIMIT_MAX`) for the current window. |
| `X-RateLimit-Remaining` | Always | Requests left in the window (`0` when rejected). |
| `Retry-After` | `429` only | Seconds until the oldest request leaves the window (minimum `1`). |

An exceeded rate limit returns `429 Too Many Requests` with an RFC 9457 `application/problem+json` body:

```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/problem+json
X-RateLimit-Limit: 3000
X-RateLimit-Remaining: 0
Retry-After: 17

{
  "type": "https://errors.kestrelmq.dev/too-many-requests",
  "title": "Too Many Requests",
  "status": 429,
  "detail": "Workspace rate limit exceeded",
  "instance": "/v1/events",
  "timestamp": "2026-11-27T10:15:42.120Z"
}
```

Inbound sources answer `429` with `Retry-After` in the same format (`detail`: `Inbound webhook rate limit exceeded`). Whether the sender retries depends on the provider (Stripe and Shopify retry failed deliveries automatically; GitHub requires a manual redelivery). The SDK exposes the header as `KestrelApiError.retryAfterSec`.

---

## Reliability & Security Guarantees

### At-Least-Once Delivery

1. **Persist, then enqueue.** `POST /v1/events` writes the event and its `PENDING` deliveries in one PostgreSQL transaction, then enqueues one BullMQ job per delivery (`jobId` = delivery ID). The API never calls a destination itself; the worker does.
2. **Retry with jittered backoff.** Up to `5` attempts on `10s -> 1m -> 5m -> 30m -> 2h` with ±10% jitter. `429`, `5xx`, timeouts and network errors retry; other `4xx` responses are fatal.
3. **Dead Letter Queue.** Deliveries that exhaust their attempts or fail fatally are also enqueued on `deliveries-dlq` for inspection and can be re-run with `POST /v1/deliveries/:id/replay`.
4. **Crash recovery.** If a worker dies mid-job, BullMQ marks the job stalled and another worker picks it up.
5. **Outbox Sweeper.** A repeatable job (every 60s) re-enqueues rows that have no live BullMQ job: stale `PENDING`, overdue `SCHEDULED`/`RETRYING`, and `PROCESSING` older than 5 minutes. Every delivery uses `jobId = delivery.id`, and a worker must atomically claim the row (`PROCESSING`) before sending.

**Consumer-side idempotency.** Delivery is at-least-once, so a receiver can see the same delivery more than once (retries, stalled-job recovery, sweeper re-enqueues, replays). Every webhook request carries stable IDs next to the signature:

| Header | Value |
| :--- | :--- |
| `X-KestrelMQ-Delivery-Id` | `delivery.id`. Identical on every retry of the same delivery. |
| `X-KestrelMQ-Event-Id` | `event.id`. Shared by all deliveries fanned out from one event. |
| `X-KestrelMQ-Timestamp` / `X-KestrelMQ-Signature` | Signing timestamp and `v1=<hmac-sha256>`. |

Deduplicate on `X-KestrelMQ-Delivery-Id` (store it for at least the retry window, about 3 hours) and verify the signature before trusting a request. A manual `POST /v1/deliveries/:id/replay` starts a fresh attempt budget under the same delivery ID. Producers can also send an `Idempotency-Key` on `POST /v1/events` to avoid duplicate events (24h Redis lock plus a unique `(workspace_id, idempotency_key)` index).

### Outbound Security

- **SSRF protection with DNS pinning.** Before every webhook delivery the worker resolves the hostname, rejects loopback, private, link-local and cloud-metadata addresses, and then connects to the validated IP only (custom socket `lookup`). A DNS rebinding answer between check and connect cannot redirect the request. For local testing set `ALLOW_PRIVATE_WEBHOOK_TARGETS=true`; the address block-list is then skipped, and boot fails if it is set with `NODE_ENV=production`. Inbound source `targetUrl` values are checked at delivery time.
- **Credentials at rest.** Integration credentials and inbound signing secrets are encrypted with AES-256-GCM using `ENCRYPTION_MASTER_KEY` and decrypted only inside the worker.
- **Signed requests.** Every webhook carries `X-KestrelMQ-Timestamp` and `X-KestrelMQ-Signature` (`v1=<HMAC-SHA256 of "{timestamp}.{body}">`, keyed with the workspace signing secret). See [Verifying Outbound Webhook Signatures](#verifying-outbound-webhook-signatures-x-kestrelmq-signature).

### Zero-Downtime Secret Rotation

`POST /v1/workspaces/:id/rotate-secret` (optional body `{ "gracePeriodHours": 0-720 }`, default `SECRET_ROTATION_GRACE_HOURS`=`24`, `0` invalidates the old secret immediately) issues a new `whsec_...` secret and keeps the outgoing one, encrypted with AES-256-GCM, for the grace window. While it is open the worker signs every request with both secrets:

```text
X-KestrelMQ-Signature: v1=<hmac with new secret>,v1=<hmac with old secret>
```

Receivers accept the request when **any** `v1=` entry matches their stored secret, so you can deploy the new secret on your side at any point inside the window. After `previousSigningSecretExpiresAt` the header falls back to a single `v1=<new>`; expiry is checked on every signing and the daily maintenance job nulls the stored old secret. Only one previous secret is retained: rotating twice inside the window drops the oldest.

### Integration Circuit Breaker

A failing destination should not burn retries forever. The worker counts consecutive failures per outbound integration in Redis (`kmq:cb:failures:{integrationId}`): terminal responses, `5xx`, timeouts and network errors count; `429`, configuration and SSRF errors do not; any `2xx` resets the counter. At `CIRCUIT_BREAKER_THRESHOLD` (default `25`, `0` disables) the integration is paused automatically: `isActive` becomes `false`, `pausedAt` and `pausedReason` are recorded, and an `integration.circuit_breaker_paused` audit line is logged. Deliveries that reach a paused integration fail terminally (`FAILED`) and can be replayed after the fix. Resume with `PATCH /v1/integrations/:id` `{ "isActive": true }`, which clears the pause markers and resets the counter.

### Operational Resilience

- **Graceful shutdown.** `SIGTERM`/`SIGINT` drains in-flight deliveries for up to `WORKER_SHUTDOWN_TIMEOUT_MS` (see [Horizontal Scaling](#horizontal-scaling--zero-downtime-deploys)).
- **Retention.** A daily `RetentionProcessor` job purges old `delivery_attempts` and terminal `deliveries` (`RETENTION_DAYS`, default `30`; see [Rate Limits & Data Retention](#rate-limits--data-retention)).
- **Suspension.** A workspace suspended through the [Internal Admin API](#internal-admin-api--control-plane-integration) is rejected at ingestion with `402 WORKSPACE_SUSPENDED` via an O(1) Redis lookup.

---

## Production Deployment & Operations

### Database Migrations

The runtime image prunes dev dependencies, so the `prisma` CLI is not available inside the `api`/`worker` containers. Apply migrations from a checkout (or a CI job) before starting new application versions:

```bash
POSTGRES_URL='postgresql://kestrelmq:<password>@db.internal:5432/kestrelmq?schema=public' \
  npx prisma migrate deploy
```

With the bundled Compose stack, PostgreSQL is published on `localhost:${POSTGRES_PORT:-5432}`, so the `POSTGRES_URL` from `.env.example` works as-is.

### Reverse Proxy (Caddy & Nginx)

Put a TLS-terminating proxy in front of the API gateway on `:3000`. Requirements:

- **Forward client addresses** with `X-Forwarded-For` / `X-Real-IP` for access logs. Rate limits are keyed by workspace, not IP, so they are unaffected by proxying.
- **Pass request bodies through byte-for-byte.** Inbound signatures (`Stripe-Signature`, `X-Hub-Signature-256`, `X-Shopify-Hmac-Sha256`, `X-KestrelMQ-Signature`) are verified over the raw body (`rawBody: true`). Do not enable body rewriting, re-encoding, or WAF normalization on `/v1/inbound/`.
- **Allow bulk uploads**: CSV files may be up to 10 MiB, plus multipart overhead.
- **Disable response buffering on `/mcp`** so Streamable HTTP responses reach MCP clients as they are written.

**Caddy** (`Caddyfile`, automatic HTTPS; `X-Forwarded-For` is set by default):

```caddyfile
kestrelmq.example.com {
	request_body {
		max_size 11MB
	}

	handle /mcp* {
		reverse_proxy 127.0.0.1:3000 {
			flush_interval -1
			header_up X-Real-IP {remote_host}
		}
	}

	handle {
		reverse_proxy 127.0.0.1:3000 {
			header_up X-Real-IP {remote_host}
		}
	}
}
```

**Nginx:**

```nginx
upstream kestrelmq_api {
    server 127.0.0.1:3000;
    keepalive 32;
}

server {
    listen 443 ssl;
    http2 on;
    server_name kestrelmq.example.com;

    ssl_certificate     /etc/ssl/kestrelmq/fullchain.pem;
    ssl_certificate_key /etc/ssl/kestrelmq/privkey.pem;

    client_max_body_size 11m;   # 10 MiB CSV + multipart overhead

    proxy_http_version 1.1;
    proxy_set_header Connection        "";
    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    location / {
        proxy_pass http://kestrelmq_api;
    }

    # Stream bulk CSV uploads straight to the backpressure-aware parser
    location = /v1/events/bulk {
        proxy_request_buffering off;
        proxy_pass http://kestrelmq_api;
    }

    # Streamable HTTP for MCP clients
    location /mcp {
        proxy_buffering    off;
        proxy_cache        off;
        proxy_read_timeout 300s;
        proxy_pass http://kestrelmq_api;
    }
}
```

Compose publishes the API on `0.0.0.0:${PORT}` and PostgreSQL/Redis on their host ports. On an internet-facing host, firewall those ports so only the proxy is reachable.

### Horizontal Scaling & Zero-Downtime Deploys

The API gateway and the worker are separate processes from the same image (`node dist/main.js` / `node dist/worker.js`) and scale independently:

- **API (`api`)** is stateless: JWT auth, Redis-backed refresh tokens, idempotency, and rate limits, plus stateless MCP (no session affinity). Run as many replicas as needed behind the proxy.
- **Workers (`worker`)** compete for jobs on the shared `deliveries` queue. Each process runs `10` concurrent delivery jobs and one `maintenance` job at a time; the retention scheduler is upserted by ID, so multiple workers do not duplicate it.

```bash
docker compose --profile full up -d --scale worker=3
```

> `api` and `worker` have no fixed `container_name`, so Compose names replicas `<project>-worker-1`, `<project>-worker-2`, and so on. Use service names in commands (`docker compose logs -f worker`, `docker compose exec api sh`). Scaling `api` on one host additionally requires dropping its fixed `ports` mapping (`${PORT}:3000` can bind only once) and routing through the proxy or a load balancer.

**Graceful worker shutdown.** On `SIGTERM`/`SIGINT` the worker stops taking new jobs, waits for in-flight deliveries to finish, closes queues, database and Redis in order, and exits `0`. If the drain exceeds `WORKER_SHUTDOWN_TIMEOUT_MS` (default `25000`) it force-closes and exits `1`. A single webhook attempt is bounded by a 10s timeout, but Docker sends `SIGKILL` after 10s by default, so keep `stop_grace_period` above `WORKER_SHUTDOWN_TIMEOUT_MS`:

```yaml
# docker-compose.override.yml
services:
  worker:
    stop_grace_period: 35s
```

If a worker is killed mid-job anyway, BullMQ marks the job stalled and another worker picks it up. Delivery is at-least-once, so receivers should deduplicate.

**Rolling deploy order:**

1. Apply migrations (`npx prisma migrate deploy`).
2. Roll workers: start new worker replicas, then stop old ones with `SIGTERM`; in-flight jobs drain.
3. Roll API replicas one at a time behind the proxy. Accepted events are already persisted and queued in PostgreSQL/Redis, so no traffic is lost while either tier restarts.

**Downstream maintenance with Inbound `Pause` / `Resume`.** When the service behind an inbound source's `targetUrl` is being deployed or migrated, pause the source instead of letting deliveries fail and burn retries:

```bash
# Buffer: keep accepting provider webhooks (200, "buffered": true) and park queued deliveries as PAUSED
curl -s -X POST "$KMQ/v1/inbound-sources/$SOURCE_ID/pause" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "X-Workspace-Id: $WORKSPACE_ID"

# ...deploy the downstream service...

# Drain: re-enqueue PAUSED deliveries, staggered at the source's maxRatePerSec
curl -s -X POST "$KMQ/v1/inbound-sources/$SOURCE_ID/resume" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "X-Workspace-Id: $WORKSPACE_ID" \
  | jq '.resumedDeliveriesCount'
```

Both endpoints require the `OWNER` or `ADMIN` role. AI agents can do the same through the `toggle_inbound_source` MCP tool.

---

## Bulk CSV Ingestion Format

`POST /v1/events/bulk` accepts a single RFC 4180 CSV file as `multipart/form-data` (API key auth, any field name) and streams it through the parser with end-to-end backpressure.

```bash
curl -s -X POST "$KMQ/v1/events/bulk" \
  -H "Authorization: Bearer $KMQ_API_KEY" \
  -F 'file=@events.csv;type=text/csv' | jq
```

**Columns** (header row required, names case-insensitive, any order):

| Column | Required | Format |
| :--- | :---: | :--- |
| `event_name` or `event` | **Yes** (exactly one of the two) | Event identifier, max 128 chars, no whitespace. |
| `payload` | **Yes** | Non-empty JSON object. |
| `recipient` | No | JSON object (e.g. `{"email": "..."}`, `{"webhookUrl": "..."}`). Empty means `{}`. |
| `idempotency_key` | No | 1–255 non-whitespace chars. Duplicates within the file or already stored for the workspace are skipped. |
| `deliver_at` | No | Strict ISO-8601 with `Z` or an offset (`2026-12-01T12:00:00Z`). Future values create `SCHEDULED` deliveries; past values deliver immediately. |

Unknown or duplicate columns reject the whole file with `400`. A UTF-8 BOM is stripped automatically.

**Example `events.csv`** (the file used in the SDK example below). JSON fields are quoted and inner quotes are doubled, per RFC 4180:

```csv
event_name,payload,recipient,idempotency_key,deliver_at
order.paid,"{""orderId"":""ord_9001"",""amount"":149.99,""customer"":{""name"":""Ada Lovelace"",""email"":""ada@example.com""}}","{""email"":""ada@example.com""}",order-paid-ord_9001,
order.paid,"{""orderId"":""ord_9002"",""amount"":89.5,""customer"":{""name"":""Grace Hopper"",""email"":""grace@example.com""}}","{""email"":""grace@example.com""}",order-paid-ord_9002,2026-12-01T12:00:00Z
order.refunded,"{""orderId"":""ord_8800"",""amount"":25}",,order-refunded-ord_8800,
```

**Safety limits:**

| Limit | Value | Behavior |
| :--- | :--- | :--- |
| Max file size | `10 MiB` | `413`, checked against `Content-Length` upfront and enforced again while streaming. |
| Max data rows | `10,000` | `413` once the row count is exceeded. |
| Files per request | `1` (max `5` form fields) | `400`. |
| Transactional batch | `500` rows | Each batch of events and deliveries is written in one PostgreSQL transaction, then enqueued with BullMQ `addBulk`. Batches committed before a fatal error stay committed. |
| Reported row errors | first `100` | Invalid rows (bad JSON, column count mismatch, `STRICT` schema failures) are counted in `failedRows` and skipped; valid rows are still imported. |

**Response** (`202 Accepted`; with only the `order.paid` rule from the onboarding walkthrough, the `order.refunded` row is imported but creates no delivery):

```json
{
  "totalRows": 3,
  "importedEvents": 3,
  "createdDeliveries": 2,
  "skippedDuplicates": 0,
  "failedRows": 0,
  "errors": []
}
```

---

## Interactive OpenAPI / Swagger Documentation (`/docs`)

When the API Gateway is running, open:

- **Swagger UI:** `http://localhost:3000/docs`
- **OpenAPI 3.0 JSON Spec:** `http://localhost:3000/docs-json`

Click **Authorize** in Swagger UI to authenticate using either:
1. **`bearerAuth` (`JWT`):** Paste an `accessToken` from `POST /v1/auth/login` (supply your workspace UUID in the `x-workspace-id` header parameter for workspace-scoped routes).
2. **`apiKey` (`x-api-key`):** Paste a workspace API key (`kmq_live_...`) generated via `POST /v1/workspaces/:id/api-keys` for event ingestion, delivery inspection, replay/cancel, and analytics endpoints.

---

## `@kestrelmq/sdk` Usage

Install the zero-dependency TypeScript SDK from npm:

```bash
npm install @kestrelmq/sdk
```

Or build the standalone SDK locally in `sdk/` (for monorepo or sibling repository linking via `file:../kestrelmq/sdk`):

```bash
npm run sdk:build
```

### Sending Events, Bulk CSV Uploads, Cursor Pagination & Analytics

```ts
import { readFile } from 'node:fs/promises';
import { KestrelApiError, KestrelClient } from '@kestrelmq/sdk';

const kestrel = new KestrelClient({
  baseUrl: 'http://localhost:3000',
  apiKey: process.env.KESTREL_API_KEY!, // kmq_live_...
  timeoutMs: 10_000,
});

try {
  // 1. Ingest an idempotent outbound event (optional delayed execution via deliverAt)
  const receipt = await kestrel.events.send({
    event: 'order.paid',
    payload: {
      orderId: 'ord_9001',
      amount: 149.99,
      customer: { name: 'Ada Lovelace', email: 'ada@example.com' },
    },
    idempotencyKey: 'order-paid-ord_9001',
    deliverAt: new Date(Date.now() + 60_000), // optional schedule
  });
  console.log('Created deliveries:', receipt.deliveryIds);

  // 2. Stream/upload a bulk CSV batch (Blob, Buffer, string, or Readable stream)
  const csvBuffer = await readFile('./events.csv');
  const bulk = await kestrel.events.sendBulk(csvBuffer, { filename: 'events.csv' });
  console.log(`Imported ${bulk.importedEvents}/${bulk.totalRows} events`);

  // 3. Keyset cursor pagination over deliveries
  const page = await kestrel.deliveries.list({ limit: 20, status: 'FAILED' });
  for (const delivery of page.data) {
    const detail = await kestrel.deliveries.get(delivery.id);
    console.log(detail.id, detail.attempts.length);
    await kestrel.deliveries.replay(delivery.id);
  }

  // 4. Workspace analytics summary (24h | 7d | 30d)
  const metrics = await kestrel.analytics.summary('24h');
  console.log(`Success rate: ${metrics.successRate}%, p95: ${metrics.p95DurationMs}ms`);
} catch (error) {
  if (error instanceof KestrelApiError) {
    // Typed RFC 9457 Problem Details (application/problem+json)
    console.error(error.status, error.type, error.detail, error.errors);
    if (error.status === 429 && error.retryAfterSec !== null) {
      console.error(`Rate limited — retry after ${error.retryAfterSec}s`);
    }
  }
}
```

### Verifying Outbound Webhook Signatures (`X-KestrelMQ-Signature`)

Outbound webhooks attach `X-KestrelMQ-Timestamp` (Unix seconds), `X-KestrelMQ-Signature` (`v1=<hex>`; during a [secret rotation grace window](#zero-downtime-secret-rotation) it holds two comma-separated entries, `v1=<new>,v1=<old>`), `X-KestrelMQ-Delivery-Id` and `X-KestrelMQ-Event-Id`:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyKestrelWebhook(
  rawBody: string,
  timestampHeader: string,
  signatureHeader: string,
  workspaceSigningSecret: string,
  toleranceSec = 300,
): boolean {
  const timestamp = Number(timestampHeader);
  const candidates = signatureHeader
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('v1='));
  if (!Number.isSafeInteger(timestamp) || candidates.length === 0) {
    return false;
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > toleranceSec) {
    return false;
  }

  const expected = createHmac('sha256', workspaceSigningSecret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest();
  // Accept if ANY v1= entry matches (two entries while a rotation grace window is open).
  return candidates.some((candidate) => {
    const provided = Buffer.from(candidate.slice(3), 'hex');
    return provided.byteLength === expected.byteLength && timingSafeEqual(provided, expected);
  });
}
```

---

## Python SDK (`kestrelmq`)

Lightweight Python 3.10+ client in [`packages/python-sdk/`](packages/python-sdk/). Its only dependency is `httpx`. It has sync and async clients, and webhook verification built on the standard library.

```bash
pip install kestrelmq
```

```python
import os
from kestrelmq import AsyncKestrelMQ, KestrelAPIError, KestrelMQ, verify_webhook_signature

# Sync
with KestrelMQ(api_key=os.environ["KESTRELMQ_API_KEY"], base_url="http://localhost:3000") as kestrel:
    try:
        kestrel.send_event(
            "order.paid",
            {"orderId": "ord_9001"},
            recipient={"email": "ada@example.com"},
            deliver_at="2030-01-01T09:00:00Z",
            idempotency_key="order-paid-ord_9001",
        )
    except KestrelAPIError as err:  # RFC 9457 Problem Details
        print(err.status, err.detail, err.retry_after)

# Async
async def notify() -> None:
    async with AsyncKestrelMQ() as kestrel:
        await kestrel.send_event("user.signup", {"userId": "u_1"})

# Webhook receiver: verify the raw body; supports v1=<new>,v1=<old> rotation headers
ok = verify_webhook_signature(
    raw_body,
    headers["X-KestrelMQ-Signature"],
    secrets=[os.environ["KESTRELMQ_SIGNING_SECRET"]],
    tolerance_seconds=300,
    timestamp=headers["X-KestrelMQ-Timestamp"],
)
```

Full reference, including Flask and FastAPI receivers: [`packages/python-sdk/README.md`](packages/python-sdk/README.md).

---

## API Collection (Postman / Bruno)

[`docs/api-collection/`](docs/api-collection/) has a ready-to-import Postman v2.1 collection (Bruno imports it too). It covers auth, workspaces, endpoints, routing rules, templates, events, deliveries, inbound sources and `/mcp`. Post-response scripts chain `accessToken` → `workspaceId` → `apiKey` → `deliveryId`, so you can run it top to bottom against a fresh instance.

---

## MCP Server Integration (`/mcp`)

KestrelMQ ships an official [Model Context Protocol](https://modelcontextprotocol.io) server built with `@nestjs/mcp` and `@modelcontextprotocol/server`. AI agents can send events, follow and replay deliveries, read analytics, and pause or resume inbound sources directly from the conversation.

- **Endpoint:** `http://localhost:3000/mcp`, stateless Streamable HTTP. It sits outside the `/v1` prefix and needs no session affinity behind a load balancer.
- **Auth:** a workspace API key, sent as `Authorization: Bearer kmq_live_...` or `X-API-Key`. Every HTTP request passes `ApiKeyGuard` and the workspace `RateLimitGuard`. A missing or invalid key gets `401` and an exceeded quota gets `429`, both as RFC 9457 problem details. Each tool and resource call is checked again.
- **Tenant isolation:** every call is scoped to the workspace of the API key. No tool accepts a `workspaceId` argument, and strict input schemas reject one. IDs from another workspace return `not found`.
- **Process separation:** the server is mounted in the API gateway (`src/main.ts`) only. Tools enqueue BullMQ jobs and never call external providers; the worker (`src/worker.ts`) performs every outbound delivery.

### Claude Code

Add a project-scoped `.mcp.json`. Claude Code expands `${KESTRELMQ_API_KEY}` from your environment, so the key never lands in the repository:

```json
{
  "mcpServers": {
    "kestrelmq": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer ${KESTRELMQ_API_KEY}"
      }
    }
  }
}
```

Or register it from the CLI:

```bash
claude mcp add --transport http kestrelmq http://localhost:3000/mcp --header "Authorization: Bearer $KESTRELMQ_API_KEY"
```

### Cursor

Add the server to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "kestrelmq": {
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer ${env:KESTRELMQ_API_KEY}"
      }
    }
  }
}
```

### Tools

| Tool | Arguments | Description |
| :--- | :--- | :--- |
| `send_event` | `event`, `payload`, `recipient?`, `idempotencyKey?`, `deliverAt?` | Enqueues an outbound event and fans it out by routing rules. Returns `eventId` and `deliveryIds`. |
| `list_deliveries` | `limit?` (1–100), `cursor?`, `status?`, `eventName?`, `integrationId?` | Newest-first workspace deliveries with keyset cursor pagination (`nextCursor`, `hasMore`). |
| `inspect_delivery` | `deliveryId` | Delivery details with the ordered `delivery_attempts` audit timeline, with sensitive keys masked. |
| `replay_delivery` | `deliveryId` | Resets the delivery to `PENDING` and re-enqueues it with a fresh retry budget. |
| `get_analytics_summary` | `window?` (`24h` \| `7d` \| `30d`) | Event and delivery totals, status counts, success rate, and avg/p95 duration (60s cache). |
| `toggle_inbound_source` | `sourceId`, `action` (`pause` \| `resume`) | Buffers inbound webhooks as `PAUSED`, or drains them at `max_rate_per_sec`. |

### Resources

| URI | Contents |
| :--- | :--- |
| `kestrelmq://schemas` | Registered event names, validation modes (`DISABLED` / `WARN` / `STRICT`), dot-path payload variables, and JSON Schemas. Sample payloads are omitted. |
| `kestrelmq://templates` | Notification templates with their subject, Handlebars variable placeholders, and the routing rules (event name, channel) that use them. |

---

## Testing & Verification Commands

```bash
# Strict TypeScript 6.0 typecheck across backend, E2E tests, and @kestrelmq/sdk
npm run typecheck

# Build @kestrelmq/sdk and NestJS production bundles (dist/main.js & dist/worker.js)
npm run sdk:build
npm run build

# Run fast unit test suites (Backend + SDK)
npm test

# Run unit tests with V8 coverage report
npm run test:cov

# Run full E2E integration suite with ephemeral PostgreSQL 18 + Redis 8.2 Testcontainers
npm run test:e2e

# Python SDK unit tests
cd packages/python-sdk && pip install -e ".[test]" && pytest
```

---

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, quality gates and commit conventions. Report security issues privately through [GitHub security advisories](https://github.com/dmereiauron/kestrelmq/security/advisories/new).

- **Self-hosted:** [5-minute setup](#self-host-in-5-minutes) · [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)
- **Cloud:** [app.kestrelmq.dev](https://app.kestrelmq.dev)
- **Engineering blog:** [kestrelmq.dev/blog](https://kestrelmq.dev/blog)
