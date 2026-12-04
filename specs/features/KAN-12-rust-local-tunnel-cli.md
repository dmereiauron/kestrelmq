# [KAN-12] Local Tunnel CLI in Rust (`kestrelmq listen --forward`) & `/v1/tunnel` Gateway

- **Ticket:** `KAN-12`
- **Status:** `Ready for Agent`
- **Priority:** `High`
- **Branch:** `feat/KAN-12-rust-local-tunnel-cli`

---

## Target Repo

- **Primary Repository:** `kestrelmq`
- **Secondary Repository (if cross-repo):** `None`
- **Target Modules / Files:**
  - `packages/cli/Cargo.toml` (new Rust crate `kestrelmq-cli`, binary `kestrelmq`)
  - `packages/cli/src/main.rs` (CLI entrypoint & `clap` subcommands)
  - `packages/cli/src/config.rs` (URL normalization, `--api-key` / `KESTREL_API_KEY` validation)
  - `packages/cli/src/protocol.rs` (typed WebSocket tunnel frame structs)
  - `packages/cli/src/tunnel.rs` (WebSocket client loop, heartbeats, backoff, graceful shutdown)
  - `packages/cli/src/forwarder.rs` (`reqwest` raw-body HTTP forwarding & terminal logger)
  - `packages/cli/tests/tunnel_e2e.rs` (Rust integration tests against mock WS gateway & local HTTP sink)
  - `src/modules/tunnel/tunnel.constants.ts` (Redis keys, timeouts, close codes, `tunnel.kestrelmq.local` sentinel)
  - `src/modules/tunnel/tunnel.types.ts` (wire protocol interfaces & Zod validators)
  - `src/modules/tunnel/tunnel.service.ts` (`TunnelService`: Redis session registry + worker-side Pub/Sub dispatcher)
  - `src/modules/tunnel/tunnel.service.spec.ts`
  - `src/modules/tunnel/tunnel.gateway.ts` (`TunnelGateway`: `/v1/tunnel` WS upgrade, `ApiKey` auth, Pub/Sub bridge)
  - `src/modules/tunnel/tunnel.gateway.spec.ts`
  - `src/modules/tunnel/tunnel.module.ts` (`TunnelCoreModule` for API + Worker, `TunnelModule` for API Gateway)
  - `src/app.module.ts` (register `TunnelModule`)
  - `src/modules/worker/worker.module.ts` (register `TunnelCoreModule`)
  - `src/modules/events/ingestion.service.ts` & `src/modules/events/ingestion.service.spec.ts` (enqueue tunnel delivery when workspace has an active tunnel session)
  - `src/modules/integrations/integrations.service.ts` & `src/modules/integrations/integrations.service.spec.ts` (allow `http(s)://tunnel.kestrelmq.local` target on `CUSTOM_WEBHOOK`)
  - `src/modules/providers/adapters/webhook.adapter.ts` & `src/modules/providers/adapters/webhook.adapter.spec.ts` (add `X-KestrelMQ-Event` header when `eventName` present; dispatch `tunnel.kestrelmq.local` via `TunnelService`)
  - `src/modules/worker/delivery.processor.ts` & `src/modules/worker/delivery.processor.spec.ts` (handle outbound ephemeral tunnel deliveries where `integration === null && routingRule === null`)
  - `test/tunnel.e2e-spec.ts` (NestJS + PostgreSQL + Redis E2E test covering `/v1/tunnel`, signature preservation, delivery attempt logging, and tenant isolation)
  - `.github/workflows/ci.yml` (add `rust-cli` check/clippy/test/build job)
  - `package.json` (add `ws` and `@types/ws`)
  - `docs/SPEC.md` (document `/v1/tunnel` and `kestrelmq listen`)

---

## Context & Problem Statement

Developing and debugging KestrelMQ webhook consumers locally currently requires exposing `localhost` over third-party reverse tunnels (`ngrok`, `cloudflared`) and either relaxing SSRF protections (`ALLOW_PRIVATE_WEBHOOK_TARGETS=true`, forbidden in production) or reconfiguring webhook integration URLs every time an ephemeral tunnel URL changes.

`KAN-12` introduces two tightly integrated components inside `kestrelmq`:
1. **`kestrelmq-cli` (`packages/cli`)**: A standalone Rust CLI (`kestrelmq listen --forward <target_url>`) compiled with pure-Rust TLS (`rustls`) into a single self-contained binary with zero Node.js, Python, or OpenSSL runtime dependencies on the developer's machine.
2. **`/v1/tunnel` Gateway & Worker Redis Pub/Sub Bridge (`src/modules/tunnel/`)**: An API-key-authenticated bidirectional WebSocket gateway on the API process (`src/main.ts`) bridged via Redis Pub/Sub to `DeliveryProcessor` on the Worker process (`src/worker.ts`). Outbound workspace events and `tunnel.kestrelmq.local` webhook/inbound deliveries stream to the developer's CLI with original HMAC-SHA256 signatures (`X-KestrelMQ-Signature`) and unmodified raw JSON bytes, while the local server's HTTP status, response body, and latency are returned over the tunnel and recorded as standard `DeliveryAttempt` audit rows.

---

## Contract & Changes

### 1. API / Route / CLI / UI Surface

#### A. Rust CLI Surface (`packages/cli`, binary `kestrelmq`)
- **Command:**
  ```bash
  kestrelmq listen --forward <TARGET_URL> [--api-key <API_KEY>] [--url <API_BASE_URL>]
  ```
- **Arguments & Environment Fallbacks (`clap` derive):**
  - `--forward <TARGET_URL>` (required): Local HTTP destination (e.g., `http://localhost:3000/webhooks`). Must parse as a valid `http://` or `https://` URL with non-empty host and no embedded `username`/`password`.
  - `--api-key <API_KEY>` (optional flag, `env = "KESTREL_API_KEY"`, `hide_env_values = true`): Workspace API key. Must be non-empty and start with `kmq_live_`. Never printed in terminal output or error logs.
  - `--url <API_BASE_URL>` (optional flag, `env = "KESTREL_API_URL"`, default `http://localhost:3000`): KestrelMQ Core API origin. Strips trailing `/` and optional `/v1` suffix, converting `http://` -> `ws://<host>/v1/tunnel` and `https://` -> `wss://<host>/v1/tunnel`.
- **Terminal Output Format:**
  - Connection banner: `Connected · workspace <workspaceId> -> <target_url>`
  - Per-event log line: `<STATUS_CODE> <REASON> · <eventName> · <durationMs>ms` (e.g., `200 OK · order.created · 14ms`), or `ERR · <eventName> · <durationMs>ms (<error summary>)` when the local server refuses/times out.
- **Distribution Scope:**
  - In this ticket: Rust crate in `packages/cli` + CI verification (`cargo fmt --check`, `cargo clippy`, `cargo test`, `cargo build --release`). Cross-platform `cargo-dist` / Homebrew / npm binary wrappers remain an optional follow-up.

#### B. Core WebSocket Endpoint (`GET /v1/tunnel` HTTP Upgrade)
- **Transport:** `ws` (`WebSocketServer({ noServer: true, maxPayload: 1_048_576 })`) attached to `HttpAdapterHost.httpAdapter.getHttpServer()` `'upgrade'` event strictly for pathname `/v1/tunnel`.
- **Authentication & Guards (Pre-Upgrade):**
  - Extracts `Authorization: Bearer kmq_live_...` or `X-API-Key: kmq_live_...` (never query-string tokens, preventing URL log leakage).
  - Validates SHA-256 `keyHash` against Redis cache (`apikey:<keyHash>`) / `prisma.apiKey` (`revokedAt === null`) using the same semantics and `lastUsedAt` update as `ApiKeyGuard`.
  - Checks `WorkspaceStateService.assertNotSuspended(workspaceId)`.
  - Enforces per-workspace concurrent tunnel cap (`MAX_TUNNELS_PER_WORKSPACE = 5`).
- **Pre-Upgrade HTTP Rejection Codes (RFC 9457 `application/problem+json` over raw HTTP socket before socket destroy):**
  - `401 Unauthorized` — Missing, malformed, unknown, or revoked API key.
  - `402 Payment Required` (`WORKSPACE_SUSPENDED`) — Suspended workspace.
  - `429 Too Many Requests` — Workspace already has `5` active tunnel sessions.
- **WebSocket Wire Protocol (UTF-8 JSON Text Frames, validated via `Zod` / `serde`):**
  - **Server -> Client `connected`:**
    ```json
    {
      "type": "connected",
      "sessionId": "<uuid>",
      "workspaceId": "<uuid>",
      "heartbeatIntervalMs": 15000
    }
    ```
  - **Server -> Client `event`:**
    ```json
    {
      "type": "event",
      "requestId": "<uuid>",
      "deliveryId": "<uuid>",
      "eventId": "<uuid>",
      "eventName": "order.created",
      "direction": "OUTBOUND",
      "method": "POST",
      "headers": {
        "content-type": "application/json",
        "user-agent": "KestrelMQ-Webhook/1.0",
        "x-kestrelmq-timestamp": "1733310000",
        "x-kestrelmq-signature": "v1=...",
        "x-kestrelmq-delivery-id": "<uuid>",
        "x-kestrelmq-event-id": "<uuid>",
        "x-kestrelmq-event": "order.created"
      },
      "rawBody": "{\"orderId\":\"ord_123\"}"
    }
    ```
  - **Client -> Server `response`:**
    ```json
    {
      "type": "response",
      "requestId": "<uuid>",
      "statusCode": 200,
      "responseBody": "{\"ok\":true}",
      "error": null,
      "durationMs": 14
    }
    ```
    Constraints: `statusCode` is integer `100..599` or `null` (when local target connection failed); `responseBody` max `16_384` chars or `null`; `error` max `1_024` chars or `null`; `durationMs` non-negative integer.
  - **Heartbeats:** Standard RFC 6455 WebSocket `Ping` / `Pong` control frames every `15_000`ms from `TunnelGateway` (plus CLI client-side `Ping` every `15_000`ms with `45_000`ms read-deadline reconnect trigger).

#### C. Virtual Tunnel Target Sentinel (`tunnel.kestrelmq.local`) & Ephemeral Catch-All
- **Zero-Config Catch-All (`POST /v1/events`):** When `TunnelService.hasActiveSession(workspaceId)` is `true` during `IngestionService.ingestEvent` and none of the matched active `CUSTOM_WEBHOOK` routing rules already targets `tunnel.kestrelmq.local`, `IngestionService` creates an additional `Delivery` row (`routingRuleId: null`, `integrationId: null`, `status: initialStatus`, `triggeredBy`) inside the same DB transaction and enqueues `DELIVER_OUTBOUND` (`jobId: delivery.id`).
- **Explicit Sentinel URL (`http(s)://tunnel.kestrelmq.local[/...]`):** `CUSTOM_WEBHOOK` integrations and `InboundSource.targetUrl` may also be configured with hostname `tunnel.kestrelmq.local` (validated for `http:`/`https:` scheme and no embedded credentials). `WebhookAdapter` dispatches any `tunnel.kestrelmq.local` target through `TunnelService.dispatch(...)`, enabling inbound webhook sources (`POST /v1/inbound/:sourceSlug`) and rule-filtered/templated outbound webhooks to stream directly over the CLI tunnel.

### 2. Database & Prisma Migrations
- **Schema Changes:** `None` (`Delivery.routingRuleId` and `Delivery.integrationId` are already nullable `@db.Uuid` columns; `DeliveryAttempt` already stores `requestPayload`, `responseStatus`, `responseBody`, `errorMessage`, and `durationMs`).
- **Migration Strategy:** `None`.

### 3. Queue / Outbox / Async Contracts
- **BullMQ Queue:** Existing `deliveries` (`DELIVERIES_QUEUE`), deterministic `jobId: delivery.id`, `attempts: DEFAULT_DELIVERY_MAX_ATTEMPTS` (`5`), `backoff: { type: 'kestrel-exponential' }`.
- **Redis Session Registry & Pub/Sub Keys:**
  - `tunnel:sessions:<workspaceId>` (Sorted Set: member = `sessionId`, score = `expiresAtMs`; key `PEXPIRE` = `60_000`ms; session lease `45_000`ms refreshed on every heartbeat).
  - `tunnel:session:<sessionId>` (Pub/Sub channel subscribed by the owning `TunnelGateway` replica).
  - `tunnel:worker:<workerInstanceId>` (Pub/Sub reply channel subscribed lazily once per `WorkerModule` process).
- **Timeout & Retry Policy:**
  - `TUNNEL_REQUEST_TIMEOUT_MS = 10_000` (matches `DEFAULT_PROVIDER_TIMEOUT_MS`).
  - `200..299` from CLI -> `DeliveryStatus.DELIVERED` + `UsageReporterService.recordDelivery`.
  - `429`, `500..599`, `statusCode === null` (local connection refused/timeout), tunnel disconnect/timeout, or no active session -> retryable `ProviderDeliveryError` (exponential backoff, then DLQ after `maxAttempts`).
  - `400..499` (except `408`/`429`) -> non-retryable `ProviderDeliveryError` (`DeliveryStatus.FAILED` + DLQ immediately).

---

## Behavioral Spec

1. **Step-by-Step Execution Flow:**
   1. Developer runs `kestrelmq listen --forward http://localhost:3000/webhooks` with `KESTREL_API_KEY=kmq_live_...`.
   2. Rust CLI validates flags, derives `ws(s)://<host>/v1/tunnel`, and initiates WebSocket handshake with `Authorization: Bearer <key>` and `User-Agent: kestrelmq-cli/<version>`.
   3. `TunnelGateway` authenticates the API key, verifies the workspace is not suspended, atomically checks and inserts `sessionId` in `tunnel:sessions:<workspaceId>` (rejecting if `>= 5` live sessions), subscribes its dedicated `ioredis` subscriber connection to `tunnel:session:<sessionId>`, completes the WS upgrade, and sends the `connected` JSON frame.
   4. When `POST /v1/events` ingests an event for `workspaceId`, `IngestionService` checks `TunnelService.hasActiveSession(workspaceId)`. When `true` (and no matched rule already targets `tunnel.kestrelmq.local`), it persists the `Event` and an ephemeral tunnel `Delivery` (`integrationId: null, routingRuleId: null`) in one PostgreSQL transaction, enqueues `DELIVER_OUTBOUND` (`jobId: delivery.id`), and returns `202 Accepted` immediately.
   5. In `src/worker.ts`, `DeliveryProcessor` atomically claims the `Delivery` (`PROCESSING`). Seeing `direction === OUTBOUND && integration === null && routingRule === null`, it delegates to `WebhookAdapter.send` with `url: 'https://tunnel.kestrelmq.local/'` and the workspace's `webhookSigningSecret` (+ active `previousSigningSecret`).
   6. `WebhookAdapter` signs the raw JSON body (`X-KestrelMQ-Signature`, `X-KestrelMQ-Timestamp`, `X-KestrelMQ-Delivery-Id`, `X-KestrelMQ-Event-Id`, `X-KestrelMQ-Event`), records `signedRequest` on `requestSnapshot`, and calls `TunnelService.dispatch(...)`.
   7. `TunnelService` prunes expired entries from `tunnel:sessions:<workspaceId>`, picks the freshest `sessionId` (`ZREVRANGE ... 0 0`), registers a `10_000`ms pending promise keyed by `requestId`, and `PUBLISH`es the signed request envelope (including `replyChannel: "tunnel:worker:<workerInstanceId>"`) to `tunnel:session:<sessionId>`. If `PUBLISH` returns `0` subscribers, it evicts that stale `sessionId` (`ZREM`) and tries the next live session or throws a retryable `ProviderDeliveryError`.
   8. `TunnelGateway` verifies `envelope.workspaceId === session.workspaceId`, records `requestId -> replyChannel` in the socket's in-flight map, and writes the `event` frame to the CLI WebSocket.
   9. Rust CLI forwards `rawBody` **byte-for-byte unmodified** via `reqwest` (`Policy::none()` for redirects, `9_000`ms local timeout) to `--forward` with all forwarded headers (filtering hop-by-hop headers `host`, `content-length`, `connection`, `transfer-encoding`), logs `<status> · <eventName> · <ms>ms`, and sends the `response` frame back over WebSocket.
   10. `TunnelGateway` pops `requestId` from the socket's in-flight map, publishes the response to `replyChannel`, and `TunnelService` resolves `DeliveryProcessor`, which writes the `DeliveryAttempt` row (with `sanitizeResponseBody` PII/secret masking and `16_384`-char truncation) and updates `Delivery` status.

2. **Architectural Invariant Check (`specs/ARCHITECTURE.md`):**
   - **Outbox + BullMQ:** API controllers and `IngestionService` perform zero outbound network or WebSocket waits; all delivery dispatch and response waiting happen asynchronously inside `DeliveryProcessor` (`src/worker.ts`) with deterministic `jobId = delivery.id`, atomic `PROCESSING` claim, and `OutboxSweeperProcessor` / `DeliveriesService.replayDelivery` compatibility.
   - **SSRF Pinning:** Core never opens outbound HTTP connections to `localhost` or private IPs. `SsrfGuard` remains strictly enforced on all real HTTP URLs; only the non-routable sentinel `tunnel.kestrelmq.local` routes to `TunnelService` Pub/Sub. In the CLI, `reqwest` disables redirect following (`redirect::Policy::none()`).
   - **RBAC & Multi-Tenancy:** Every session is bound at handshake to the API key's `workspaceId`. Redis keys (`tunnel:sessions:<workspaceId>`), Pub/Sub verification (`envelope.workspaceId === session.workspaceId`), and per-socket `inFlightRequests` maps guarantee zero cross-tenant event leakage or response spoofing.
   - **Secret Masking:** API keys are accepted only via headers/env (`hide_env_values = true`), never logged, and `DeliveryAttempt` request/response payloads pass through `maskSensitiveData` / `maskSensitiveJsonString`.

---

## Edge Cases

- **Orphaned Deliveries:** The ephemeral delivery's `id` is derived from `eventId` (`tunnelDeliveryId`). Only that row is sent to the tunnel; any other delivery with `integration === null && routingRule === null` (deleted integration) still fails terminally.

- **CLI Reconnect & Exponential Backoff:** On network drop, missed `Pong`, or `5xx` handshake error, the CLI reconnects using exponential backoff (`500ms` base, `2x` factor, max `30s`, `±20%` jitter). On `401 Unauthorized` or `402 Payment Required`, the CLI exits non-zero immediately with a clear error message instead of hammering Core with a rejected API key.
- **Mid-Session Key Revocation or Workspace Suspension:** On every `15_000`ms heartbeat tick, `TunnelGateway` checks the cached/DB API key validity (`apikey:<keyHash>` is purged immediately on `ApiKeysService.revoke`/`delete`) and `WorkspaceStateService.assertNotSuspended`. Revoked or suspended sessions are closed immediately (`4001` / `4002`) and evicted from `tunnel:sessions:<workspaceId>`.
- **Graceful Shutdown (`SIGINT` / `SIGTERM`):** Both the Rust CLI (`tokio::signal`) and `TunnelGateway` (`OnApplicationShutdown`) stop accepting new work, send a clean WebSocket `Close` frame (`1000` / `1001`), remove `sessionId` from `tunnel:sessions:<workspaceId>`, and close Redis duplicate subscribers cleanly.
- **Stale / Spoofed / Oversized Client Frames:** WebSocket `maxPayload` is capped at `1 MiB`; invalid JSON, unknown frame types, or `response` frames referencing an unknown/expired `requestId` for that socket are ignored and logged at `warn` without crashing the gateway.
- **Multiple Concurrent Sessions / Reconnect Overlap:** Selecting the highest-score (`ZREVRANGE 0 0`) `sessionId` routes events to a single active CLI (preferring the newest reconnected session) rather than fanning out duplicate local POSTs, while dead `sessionId`s (`PUBLISH == 0`) fail over immediately to any remaining live session.
- **Circuit Breaker Isolation:** Ephemeral tunnel deliveries (`integration === null`) never trip `CircuitBreakerService`; explicit `CUSTOM_WEBHOOK` integrations using `tunnel.kestrelmq.local` follow standard integration circuit-breaker rules.

---

## Acceptance Criteria

- [ ] `packages/cli` (`kestrelmq-cli`) builds a standalone `kestrelmq` binary using `clap` (derive), `tokio`, `tokio-tungstenite` (`rustls`), `reqwest` (`rustls`), and `serde_json` with zero Node.js, Python, or OpenSSL runtime dependencies.
- [ ] `kestrelmq listen --forward http://localhost:3000/webhooks` supports `--api-key` (falling back to `KESTREL_API_KEY`) and `--url` (falling back to `KESTREL_API_URL`, default `http://localhost:3000`), `Ping`/`Pong` heartbeats, exponential backoff reconnect on transient disconnects, immediate exit on `401`/`402`, and graceful shutdown on `SIGINT`/`SIGTERM`.
- [ ] `TunnelGateway` (`/v1/tunnel`) authenticates API keys (`Authorization: Bearer` / `X-API-Key`), enforces workspace suspension (`402`) and per-workspace session limits (`429`), registers sessions in Redis, and bridges events/responses via dedicated `ioredis` Pub/Sub connections without blocking HTTP ingestion.
- [ ] Outbound workspace events (`POST /v1/events` when a tunnel is active) and `http(s)://tunnel.kestrelmq.local` webhook/inbound deliveries stream over `/v1/tunnel` with unmodified `rawBody` and original headers (`X-KestrelMQ-Signature`, `X-KestrelMQ-Timestamp`, `X-KestrelMQ-Delivery-Id`, `X-KestrelMQ-Event-Id`, `X-KestrelMQ-Event`), so SDK `verifyWebhookSignature` succeeds on the local receiver.
- [ ] CLI forwards unmodified raw bytes and headers to `--forward`, prints `<status> · <eventName> · <latency>ms` in the terminal, and returns `{ statusCode, responseBody, durationMs }` to Core, which persists the `DeliveryAttempt` and updates `Delivery` status (`DELIVERED` on `2xx`, retry/DLQ on failure).
- [ ] Strict tenant isolation verified: Workspace A's tunnel never receives Workspace B's events, spoofed `requestId` responses are rejected, and revoking an API key terminates active tunnel sessions on the next heartbeat/check.
- [ ] Unit tests (`tunnel.service.spec.ts`, `tunnel.gateway.spec.ts`, updated adapter/processor/ingestion specs), NestJS E2E test (`test/tunnel.e2e-spec.ts`), and Rust CLI integration tests (`cargo test` in `packages/cli`) pass.
- [ ] `.github/workflows/ci.yml` includes a `rust-cli` job running `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, and `cargo build --release`, and all `kestrelmq` quality gates (`npm run typecheck`, `npm test`, `npm --prefix sdk test`, `npm run test:e2e`, `npm run build`) pass with zero `any` or `@ts-ignore`.
- [ ] Clean branch `feat/KAN-12-rust-local-tunnel-cli` and PR opened with `KAN-12` in the PR title and zero AI attribution footers.
