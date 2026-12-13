# KestrelMQ: Architectural Specification and Development Plan

## 1. System Overview & Product Value

**Purpose:** A self-hosted, multi-tenant notification orchestration and guaranteed webhook delivery platform (a functional alternative to Novu + HookPulse + Svix).

### Key Problems Solved
- **Primary Backend Offloading:** Relieves main application services and serverless functions (Next.js, Vercel, Cloudflare Workers) from background execution, network latency, and retry management.
- **Unified Notification Gateway:** Single integration point for multi-channel delivery (Email via Mailgun — with Resend & SMTP planned for `v0.2` — Telegram Bot API, Outbound Webhooks).
- **Delayed Execution:** Supports scheduled message delivery and deferred webhook execution via the `deliverAt` parameter.
- **Secure Credential Storage:** Cryptographic protection and rotation of client integration credentials using `AES-256-GCM`.
- **Guaranteed Delivery (At-least-once):** Built-in exponential backoff retries, Dead Letter Queue (DLQ) handling, and manual task re-execution (`Replay`).
- **Inbound Webhook Gateway & Buffering:** Protects client backends from traffic spikes when receiving webhooks from external platforms (Stripe, Shopify, Monobank, GitHub) with incoming HMAC signature verification, rate-limited delivery shaping, and a `Pause / Resume` toggle during deployments or database migrations without losing events.

---

## 2. Technology Stack

- **Language & Runtime:** TypeScript 6.0 (strict mode, full ESM support), Node.js 26 LTS ('Lithium', v26.13+).
- **Framework:** NestJS 12 (v12.6+, modular architecture, Dependency Injection, Guards, Interceptors, Pipes, Exception Filters).
- **Database & ORM:** PostgreSQL 18 + Prisma ORM 7 (ACID transactions, JSONB support, composite and partial indexes).
- **Queues & Caching:** Redis 8.2 Extended + BullMQ 6 (v6.4+; delayed jobs, worker-level rate limiting, exponential backoff, DLQ).
- **Validation & Documentation:** `class-validator`, `class-transformer`, `Zod` (strict runtime environment validation on startup), Swagger / OpenAPI (`@nestjs/swagger`).
- **AI Agent Integration (MCP):** `@nestjs/mcp` + `@modelcontextprotocol/server` (official MCP TypeScript SDK v2; Streamable HTTP Model Context Protocol server for AI coding agents and operational assistants).
- **Security:** Node.js `crypto` (`AES-256-GCM` for credential encryption, `HMAC-SHA256` for outbound webhook signatures, `SHA-256` for workspace API key hashing), `Argon2` for user password hashing.
- **Testing & Infrastructure:** Vitest 5 (v5.1+), Testcontainers (ephemeral real Postgres and Redis containers in E2E tests), Docker (multi-stage build), Docker Compose.
- **Compatibility Note:** `package.json` and `tsconfig.json` must explicitly enforce a consistent module resolution strategy (ESM `"type": "module"` with `moduleResolution: "nodenext"`) for seamless compatibility with NestJS 12, Prisma 7, and BullMQ 6.

---

## 3. System Architecture & Data Flows

### 3.1. Process Separation (API vs. Workers)
- **API Service (`src/main.ts`):** Handles incoming REST requests, authentication, rate limiting, and idempotency checks; persists events transactionally in PostgreSQL; enqueues jobs into BullMQ; and immediately responds with `202 Accepted`. Never makes direct outbound HTTP calls to external providers.
- **Worker Service (`src/worker.ts`):** An isolated process (or standalone container) that consumes jobs from Redis/BullMQ queues, decrypts integration credentials in memory, invokes provider adapters, and records every delivery attempt in PostgreSQL.

### 3.2. Inbound Event Lifecycle (Ingestion & Fan-out Flow)
1. Client sends `POST /v1/events` with headers `Authorization: Bearer kmq_live_...` and `Idempotency-Key: <unique_key>`, along with body (`event`, `recipient`, `payload`, `deliverAt`).
2. `AuthGuard` validates the API key by hashing the incoming token (`SHA-256`) and looking up the active key in Redis/PostgreSQL to extract `workspaceId`.
3. `RateLimitGuard` enforces workspace request quotas using a Redis Sliding Window algorithm (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`). Exceeding limits returns `429 Too Many Requests` with a `Retry-After` header.
4. `IngestionService` checks `idempotency:{workspaceId}:{key}` in Redis (`SET NX EX 86400`) backed by PostgreSQL's partial unique index `(workspace_id, idempotency_key)`. If the key already exists, returns the cached `202 Accepted` response (`idempotentReplay: true`) without duplicate enqueueing.
5. `EventSchemasService` validates `payload` against the stored schema in `event_schemas` (if configured for `workspaceId + event_name`):
   - **DISABLED (default):** Accepts `payload` without validation.
   - **WARN:** Enqueues the event even on schema mismatch, but records validation warnings in `schema_warnings` for UI highlighting.
   - **STRICT:** Immediately rejects invalid payloads with `400 Bad Request` and detailed Ajv validation errors (releasing any in-flight idempotency lock).
6. Persists the record into `events` within a single PostgreSQL transaction.
7. Queries all active `routing_rules` matching `workspaceId` and `event_name` (e.g., `order.paid`, prefix wildcard `order.*`, or wildcard `*`) and evaluates each rule's optional JsonLogic `condition` AST against `{ event, payload, recipient }` (guarding `<`, `<=`, `>`, `>=` so missing/`null` fields evaluate to `false`).
8. For each rule passing both `event_name` and `condition`, creates a `deliveries` record (`PENDING` or `SCHEDULED`) and enqueues a job in BullMQ (with `delay` if `deliverAt` is set). Rules failing `condition` skip `deliveries` creation and BullMQ dispatch cleanly. If `recipient` is omitted in the event envelope, target fields (`email`, `telegramChatId`, `webhookUrl`) are resolved dynamically from nested `payload` properties via `getByPath`.
9. API responds with `202 Accepted`, returning `eventId` and created `deliveryIds`.

### 3.3. Delivery Lifecycle & Failure Handling (Delivery & Retry Flow)
1. Worker dequeues a `deliveryId` job from BullMQ.
2. Fetches `delivery`, its parent `event`, and associated `integration`.
3. Decrypts provider credentials (e.g., Mailgun `apiKey` and `domain`) in memory using `ENCRYPTION_MASTER_KEY`.
4. Selects the appropriate adapter via `ProviderFactory` (Strategy pattern).
5. **Content Resolution Priority:**
   - **When `payload_transform` is present on `routing_rule`:** Compiles the inline `payload_transform` Handlebars/JSON template (with `subject_template` inherited from `template` if also attached) using the unified context (`{{payload.*}}`, `{{recipient.*}}`, `{{event}}`, `{{eventId}}`, plus top-level `payload` keys) and built-in `{{default ...}}` / `{{coalesce ...}}` / `{{json ...}}` helpers. For `WEBHOOK` integrations (including Slack Incoming Webhooks and Telegram Bot API webhooks), strings are JSON-escaped safely without HTML entities, missing unquoted JSON value slots coerce to `null`, and final JSON output is verified via `JSON.parse`.
   - **Else when `template_id` is present on `routing_rule`:** Compiles `subject_template` and `body_template` via `TemplatesService` (Handlebars) using the unified variable context.
   - **When both `payload_transform` and `template_id` are `null` (BYOT — Bring Your Own Template mode, e.g., client-rendered React Email or MJML):** Reads pre-rendered fields directly from `event.payload` (`payload.subject`, `payload.html`, `payload.text` for Email; `payload.text` or serialized JSON for Telegram/Webhook). If neither a template/transform nor raw content (`html` / `text`) is provided for Email/Telegram channels, the delivery fails immediately with a fatal validation error.
6. Executes the external provider request with a strict timeout (default 10s).
7. Appends a detailed audit record to `delivery_attempts` (attempt number, HTTP status, response body or error message, duration in ms).
8. **Outcome Handling:**
   - **Success (HTTP 2xx):** Updates `deliveries.status` to `DELIVERED`.
   - **Transient Failure (HTTP 429, 5xx, network timeout):** Throws an error to trigger BullMQ exponential backoff retries (`10s -> 1m -> 5m -> 30m -> 2h`, max 5 attempts) with jitter. Keeps status as `RETRYING`.
   - **Fatal Client Error (HTTP 400, 401, 403, 404):** Retries are futile; immediately marks delivery as `FAILED`.
   - **Max Attempts Exhausted:** Moves job to Dead Letter Queue (DLQ) and sets status to `FAILED`.

### 3.4. Outbound Webhook Security (HMAC Signature)
When dispatching outbound webhooks to a client URL, the worker attaches:
- `X-KestrelMQ-Timestamp`: Current Unix timestamp (in seconds).
- `X-KestrelMQ-Signature`: `v1=` + HMAC-SHA256 hex digest.

Signature formula:
`HMAC-SHA256("{timestamp}.{rawJsonBody}", workspace_signing_secret)`

**Rotation grace window.** `POST /v1/workspaces/:id/rotate-secret` keeps the outgoing secret (AES-256-GCM encrypted in `previous_signing_secret_encrypted`) until `previous_signing_secret_expires_at` (default 24h, body `gracePeriodHours` `0`-`720`, `0` = immediate invalidation). While `expires_at > now()` the worker signs with both secrets and emits `X-KestrelMQ-Signature: v1=<new_hex>,v1=<old_hex>`; receivers accept the request if any `v1=` entry matches. Expiry is enforced lazily at signing time and the daily maintenance job nulls expired columns.

Receiving servers can verify authenticity and prevent replay attacks by rejecting timestamps older than 5 minutes.


### 3.4.1. Integration Circuit Breaker
Consecutive terminal, `5xx` and timeout/network delivery failures per outbound integration are counted atomically in Redis (`kmq:cb:failures:{integrationId}`, 7d TTL). Any `2xx` resets the counter to `0`. `429`, configuration, template and SSRF errors do not count. When the counter reaches `CIRCUIT_BREAKER_THRESHOLD` (default `25`, `0` disables) the integration is auto-paused (`is_active=false`, `paused_at`, `paused_reason`) via a conditional update (exactly once across workers) and an `integration.circuit_breaker_paused` audit line is logged. `PATCH /v1/integrations/:id { "isActive": true }` clears the pause markers and the counter.

### 3.5. Inbound Webhook Flow (Inbound Ingestion & Buffering Flow)
1. External provider (Stripe / Shopify / Monobank / Custom) sends `POST /v1/inbound/:sourceSlug`.
2. `InboundController` captures the raw request buffer (`rawBody` for exact cryptographic verification), looks up `inbound_sources` by `sourceSlug`, decrypts the source secret via `CryptoService`, and verifies the incoming provider signature (Stripe `t=...,v1=...`, Shopify `X-Shopify-Hmac-Sha256`, GitHub `X-Hub-Signature-256`, or `Custom HMAC`).
3. Transactionally creates an `events` record (`direction: INBOUND`, `inbound_source_id`) and a `deliveries` task targeting `inbound_sources.target_url`.
4. If `is_paused = true` on the source, the delivery is stored with status `PAUSED` until `POST /v1/inbound-sources/:id/resume` is invoked, after which workers drain buffered deliveries smoothly according to `max_rate_per_sec` (BullMQ rate limiter).
5. API immediately responds `200 OK` to the upstream provider.

### 3.6. Local Development Tunnel (`/v1/tunnel`, `kestrelmq listen`)

```bash
KESTREL_API_KEY=kmq_live_... kestrelmq listen --forward http://localhost:3000/webhooks [--url <api_base_url>]
```

The Rust CLI (`packages/cli`) opens a WebSocket to `/v1/tunnel`, authenticating with `Authorization: Bearer` or `X-API-Key` (never a query parameter). Upgrades are rejected with `401` (invalid or revoked key), `402` (suspended workspace) or `429` (more than 5 sessions per workspace). Revocation closes a live session with `4001`, suspension with `4002`, at the next 15s heartbeat.

- **Frames (JSON text):** server `connected` and `event` (`requestId`, `deliveryId`, `eventId`, `eventName`, `direction`, `method`, `headers`, `rawBody`); client `response` (`requestId`, `statusCode | null`, `responseBody`, `error`, `durationMs`).
- **Bridge:** the worker publishes to `tunnel:session:<sessionId>` and receives replies on `tunnel:worker:<instanceId>`; live sessions are tracked in `tunnel:sessions:<workspaceId>`. The newest session receives each delivery.
- **Routing:** while a session is active, `POST /v1/events` adds one ephemeral delivery (`integrationId` and `routingRuleId` are `null`) unless a matched webhook rule already targets the tunnel. That delivery's `id` is derived from the event id, which is how the worker tells it apart from a delivery whose integration was deleted (still `FAILED`). `CUSTOM_WEBHOOK` integrations and inbound `targetUrl`s may use `http(s)://tunnel.kestrelmq.local`.
- **Outcomes:** `2xx` is `DELIVERED`; `408`, `429`, `5xx`, no session, timeout (10s) or unreachable local target retry; other statuses fail immediately. Redirects are not followed.

---

## 4. Database Design (PostgreSQL)

### Tables & Data Types (12 Models)

1. **`users`** — System user accounts.
   - `id` (UUID, PK)
   - `email` (VARCHAR, UNIQUE)
   - `password_hash` (VARCHAR — Argon2)
   - `full_name` (VARCHAR)
   - `created_at` (TIMESTAMP), `updated_at` (TIMESTAMP)

2. **`workspaces`** — Isolated multi-tenant workspaces.
   - `alert_webhook_url` (nullable text) and `dlq_alerts_enabled` (boolean, default `true`): operator alerts. A dead-lettered delivery queues one alert per workspace + event name per 5 minutes on the `alerts` queue; Slack, Discord and Telegram URLs get native payloads, any other URL gets signed JSON. The control plane uses `PATCH /internal/workspaces/:id` and `POST /internal/workspaces/:id/alerts`.
   - `id` (UUID, PK)
   - `name` (VARCHAR)
   - `slug` (VARCHAR, UNIQUE)
   - `is_suspended` (BOOLEAN, default `false`) — when `true`, ingestion is rejected with `402 WORKSPACE_SUSPENDED`
   - `suspended_reason` (VARCHAR, NULLABLE)
   - `external_ref` (VARCHAR, UNIQUE, NULLABLE) — opaque control-plane tenant id set through the Internal Admin API
   - `retention_days` (INTEGER, NULLABLE): audit retention window; null falls back to `RETENTION_DAYS`
   - `webhook_signing_secret` (VARCHAR)
   - `previous_signing_secret_encrypted` (TEXT, NULLABLE) — outgoing secret kept during the rotation grace window
   - `previous_signing_secret_expires_at` (TIMESTAMP, NULLABLE)
   - `created_at` (TIMESTAMP), `updated_at` (TIMESTAMP)

3. **`workspace_members`** — User-to-workspace membership & RBAC.
   - `id` (UUID, PK)
   - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
   - `user_id` (FK -> `users.id`, ON DELETE CASCADE)
   - `role` (ENUM: `OWNER`, `ADMIN`, `VIEWER`)
   - `created_at` (TIMESTAMP)
   - *Unique Index:* `(workspace_id, user_id)`

4. **`api_keys`** — Ingestion API authentication keys.
   - `id` (UUID, PK)
   - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
   - `name` (VARCHAR)
   - `key_hash` (VARCHAR, UNIQUE — SHA-256)
   - `last_used_at` (TIMESTAMP, NULLABLE)
   - `revoked_at` (TIMESTAMP, NULLABLE)
   - `created_at` (TIMESTAMP)

5. **`integrations`** — External provider configurations.
   - `id` (UUID, PK)
   - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
   - `name` (VARCHAR)
   - `channel` (ENUM: `EMAIL`, `TELEGRAM`, `WEBHOOK`, `SLACK`)
   - `provider` (ENUM: `MAILGUN`, `RESEND` *(v0.2)*, `SMTP` *(v0.2)*, `TELEGRAM_BOT`, `CUSTOM_WEBHOOK`)
   - `encrypted_credentials` (TEXT)
   - `iv` (VARCHAR)
   - `auth_tag` (VARCHAR)
   - `is_active` (BOOLEAN, DEFAULT true)
   - `paused_at` (TIMESTAMP, NULLABLE) — set when the circuit breaker auto-paused the integration
   - `paused_reason` (TEXT, NULLABLE)
   - `created_at` (TIMESTAMP), `updated_at` (TIMESTAMP)

6. **`templates`** — Message templates.
   - `id` (UUID, PK)
   - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
   - `name` (VARCHAR)
   - `subject_template` (VARCHAR, NULLABLE)
   - `body_template` (TEXT)
   - `created_at` (TIMESTAMP), `updated_at` (TIMESTAMP)

7. **`routing_rules`** — Event-to-channel routing rules.
   - `id` (UUID, PK)
   - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
   - `event_name` (VARCHAR — e.g., `order.paid` or `*`)
   - `integration_id` (FK -> `integrations.id`, ON DELETE CASCADE)
   - `template_id` (FK -> `templates.id`, NULLABLE, ON DELETE SET NULL)
   - `target_override` (VARCHAR, NULLABLE)
   - `condition` (JSONB, NULLABLE) — optional JsonLogic AST content filter evaluated at ingestion
   - `payload_transform` (TEXT, NULLABLE) — optional inline Handlebars / JSON outbound payload transformation template
   - `is_active` (BOOLEAN, DEFAULT true)
   - `created_at` (TIMESTAMP)
   - *Composite Index:* `(workspace_id, event_name, is_active)`

8. **`events`** — Ingested events log.
   - `id` (UUID, PK)
   - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
   - `idempotency_key` (VARCHAR, NULLABLE)
   - `event_name` (VARCHAR)
   - `recipient` (JSONB)
   - `payload` (JSONB)
   - `scheduled_for` (TIMESTAMP, NULLABLE)
   - `triggered_by` (ENUM `api` | `dashboard` | `mcp`, DEFAULT `api`; also on `deliveries`, updated on replay)
   - `schema_warnings` (JSONB, NULLABLE)
   - `direction` (ENUM: `OUTBOUND`, `INBOUND`, DEFAULT `OUTBOUND`)
   - `inbound_source_id` (FK -> `inbound_sources.id`, NULLABLE, ON DELETE SET NULL)
   - `created_at` (TIMESTAMP)
   - *Partial Unique Index:* `(workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL`

9. **`deliveries`** — Individual delivery tasks.
   - `id` (UUID, PK)
   - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
   - `event_id` (FK -> `events.id`, ON DELETE CASCADE)
   - `routing_rule_id` (FK -> `routing_rules.id`, NULLABLE)
   - `integration_id` (FK -> `integrations.id`, NULLABLE)
   - `status` (ENUM: `PENDING`, `SCHEDULED`, `RETRYING`, `PROCESSING`, `DELIVERED`, `FAILED`, `CANCELED`, `PAUSED`)
   - `attempt_count` (INT, DEFAULT 0)
   - `max_attempts` (INT, DEFAULT 5)
   - `next_retry_at` (TIMESTAMP, NULLABLE)
   - `delivered_at` (TIMESTAMP, NULLABLE)
   - `created_at` (TIMESTAMP), `updated_at` (TIMESTAMP)
   - *Composite Index:* `(workspace_id, status, created_at DESC)`

10. **`delivery_attempts`** — Execution attempt audit logs.
    - `id` (UUID, PK)
    - `delivery_id` (FK -> `deliveries.id`, ON DELETE CASCADE)
    - `attempt_number` (INT)
    - `request_payload` (JSONB)
    - `response_status` (INT, NULLABLE)
    - `response_body` (TEXT, NULLABLE)
    - `error_message` (TEXT, NULLABLE)
    - `duration_ms` (INT)
    - `created_at` (TIMESTAMP)
    - *Composite Index:* `(delivery_id, attempt_number)`

11. **`event_schemas`** — Custom event schemas for validation and autocomplete.
    - `id` (UUID, PK)
    - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
    - `event_name` (VARCHAR)
    - `sample_payload` (JSONB)
    - `json_schema` (JSONB)
    - `validation_mode` (ENUM: `DISABLED`, `WARN`, `STRICT`, DEFAULT `DISABLED`)
    - `created_at` (TIMESTAMP), `updated_at` (TIMESTAMP)
    - *Unique Index:* `(workspace_id, event_name)`

12. **`inbound_sources`** — Inbound webhook gateway endpoints.
    - `id` (UUID, PK)
    - `workspace_id` (FK -> `workspaces.id`, ON DELETE CASCADE)
    - `name` (VARCHAR)
    - `source_slug` (VARCHAR, UNIQUE)
    - `provider_type` (ENUM: `STRIPE`, `SHOPIFY`, `GITHUB`, `CUSTOM_HMAC`, `NONE`)
    - `encrypted_signing_secret` (TEXT, NULLABLE)
    - `iv` (VARCHAR, NULLABLE), `auth_tag` (VARCHAR, NULLABLE)
    - `target_url` (VARCHAR)
    - `max_rate_per_sec` (INT, DEFAULT 10)
    - `is_paused` (BOOLEAN, DEFAULT false)
    - `created_at` (TIMESTAMP), `updated_at` (TIMESTAMP)

---

## 5. NestJS Module Architecture & Project Structure

- `src/config/`: Environment variable loading and validation via Zod.
- `src/common/`: Guards (`JwtAuthGuard`, `ApiKeyGuard`, `JwtOrApiKeyGuard`, `RolesGuard`, `RateLimitGuard`), Decorators (`@Public()`, `@Roles()`, `@CurrentUser()`, `@CurrentWorkspaceId()`), Interceptors (`LoggingInterceptor` with recursive secret + PII masking), `HttpExceptionFilter` (RFC 9457 / RFC 7807), `CryptoService`, and `getByPath` helper.
- `src/modules/health/`: Public liveness/readiness probe (`GET /v1/health`) verifying PostgreSQL (`SELECT 1`) and Redis (`PING`).
- `src/modules/auth/`: User registration, login, JWT Access (15m) and Refresh (7d) tokens, Redis refresh token rotation.
- `src/modules/workspaces/`: Workspace management, RBAC member assignments, API key generation, and `webhook_signing_secret` rotation (`POST /v1/workspaces/:id/rotate-secret`).
- `src/modules/integrations/`: Provider connections, `AES-256-GCM` secret encryption, `POST /v1/integrations/:id/test`.
- `src/modules/providers/`: Strategy pattern (`NotificationProvider`, `ProviderFactory`, active `v0.1` adapters for Mailgun, Telegram, and Webhook; `RESEND` and `SMTP` adapters scheduled for `v0.2`).
- `src/modules/templates/`: Handlebars template compilation engine + fallback resolution for pre-rendered `payload.html` / `payload.text` (BYOT).
- `src/modules/rules/`: Routing rules mapping `event_name -> integration + template`.
- `src/modules/schemas/`: Sample-to-Schema JSON Schema inference, Ajv validation, dot-path variable extraction, and `/v1/schemas` CRUD controller.
- `src/modules/inbound/`: Public inbound webhook receiver (`rawBody`), upstream HMAC signature verification (zero ingress drops on bursts), `inbound_sources` CRUD, and `Pause / Resume` rate-limited queue draining.
- `src/modules/events/`: Single event ingestion (`POST /v1/events`), fan-out orchestration, and streaming CSV bulk import (`POST /v1/events/bulk`).
- `src/modules/deliveries/`: Cursor-based delivery logs, attempt inspection, `Replay`, and `Cancel` (`JwtOrApiKeyGuard`).
- `src/modules/analytics/`: Aggregated delivery metrics with Redis Cache-Aside caching (60s TTL, `JwtOrApiKeyGuard`).
- `src/modules/mcp/`: Official Model Context Protocol (MCP) server (`@nestjs/mcp` + `@modelcontextprotocol/server`) exposing workspace-isolated tools and resources over Streamable HTTP.
- `src/modules/worker/`: BullMQ background processors (`DeliveryProcessor`, `RetentionProcessor`, `WorkerModule`) bootstrapped by `src/worker.ts` with Graceful Shutdown hooks.
- `sdk/`: Strongly typed zero-dependency TypeScript client SDK (`@kestrelmq/sdk`, installable via `npm install @kestrelmq/sdk`).

---

## 6. REST API Specification

| Method | Path | Auth | Description | Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/v1/health` | Public (`@Public`) | Readiness & liveness check (`SELECT 1` + Redis `PING`) | `200, 503` |
| `GET` | `/health/live` | Public (`@Public`) | Liveness probe, no dependency checks (outside the `/v1` prefix) | `200` |
| `GET` | `/health/ready` | Public (`@Public`) | Readiness probe: PostgreSQL `SELECT 1` + Redis `PING` (outside the `/v1` prefix) | `200, 503` |
| `POST` | `/v1/auth/register` | Public | Register a new user | `201, 400, 409` |
| `POST` | `/v1/auth/login` | Public | Authenticate user and issue token pair | `200, 401` |
| `POST` | `/v1/auth/refresh` | Refresh JWT | Rotate Refresh token and issue new Access token | `200, 401` |
| `POST` | `/v1/auth/logout` | Access JWT | Revoke current Refresh token | `204, 401` |
| `POST` | `/v1/workspaces` | Access JWT | Create a new workspace | `201, 400, 401, 409` |
| `PATCH` | `/v1/integrations/:id` | Access JWT (`OWNER, ADMIN`) | Update integration (webhook URL SSRF-validated) | `200, 404, 422` |
| `GET` | `/v1/workspaces/:id` | Access JWT (`OWNER, ADMIN, VIEWER`) | Get workspace with effective limits (`rateLimitPerMinute` from `RATE_LIMIT_MAX`, `retentionDays` from the workspace, else `RETENTION_DAYS`) | `200, 403, 404` |
| `PATCH` | `/v1/workspaces/:id` | Access JWT (`OWNER, ADMIN`) | Update workspace `name`, `alertWebhookUrl` (SSRF-validated; `null` removes) and `dlqAlertsEnabled` | `200, 400, 403, 404` |
| `POST` | `/v1/workspaces/:id/alerts/test` | Access JWT (`OWNER, ADMIN`) | Queue a test message to the saved alert webhook | `202, 400, 403, 404, 429` |
| `GET` | `/v1/workspaces/:id/members` | Access JWT (`OWNER, ADMIN, VIEWER`) | List members: `id` (membership UUID), `workspaceId`, `userId`, `email`, `fullName`, `role`, `createdAt` | `200, 403` |
| `POST` | `/v1/workspaces/:id/members` | Access JWT (`OWNER, ADMIN`) | Add member to workspace | `201, 403, 404, 409` |
| `PATCH` | `/v1/workspaces/:id/members/:memberId` | Access JWT (`OWNER, ADMIN`) | Change member role; only `OWNER` may change/grant `OWNER`; demoting the sole `OWNER` is rejected (`403`, code `SOLE_OWNER_DEMOTION_FORBIDDEN`) | `200, 400, 403, 404` |
| `DELETE` | `/v1/workspaces/:id/members/:memberId` | Access JWT (`OWNER, ADMIN`) | Remove member; only `OWNER` may remove an `OWNER`; removing the sole `OWNER` is rejected (`403`, code `SOLE_OWNER_DEMOTION_FORBIDDEN`) | `204, 403, 404` |
| `POST` | `/v1/workspaces/:id/api-keys` | Access JWT (`OWNER, ADMIN`) | Generate new API key `kmq_live_...` | `201, 403` |
| `POST` | `/v1/workspaces/:id/api-keys/:keyId/revoke` | Access JWT (`OWNER, ADMIN`) | Revoke API key; purges `apikey:{sha256}` cache so the key is rejected immediately | `204, 403, 404` |
| `DELETE` | `/v1/workspaces/:id/api-keys/:keyId` | Access JWT (`OWNER, ADMIN`) | Delete API key; purges the auth cache entry | `204, 403, 404` |
| `POST` | `/v1/workspaces/:id/rotate-secret` | Access JWT (`OWNER, ADMIN`) | Rotate workspace outbound `webhook_signing_secret`; optional body `{ gracePeriodHours }` (default `SECRET_ROTATION_GRACE_HOURS`=24, `0` = no grace). Response includes `previousSigningSecretExpiresAt` | `200, 400, 403, 404` |
| `POST` | `/v1/integrations` | Access JWT (`OWNER, ADMIN`) | Create provider integration | `201, 400` |
| `GET` | `/v1/integrations` | Access JWT (`OWNER, ADMIN, VIEWER`) | List workspace integrations | `200` |
| `POST` | `/v1/integrations/:id/test` | Access JWT (`OWNER, ADMIN`) | Send test connectivity ping | `200, 400, 404, 502` |
| `DELETE` | `/v1/integrations/:id` | Access JWT (`OWNER, ADMIN`) | Delete integration | `204, 404` |
| `POST` | `/v1/templates` | Access JWT (`OWNER, ADMIN`) | Create message template | `201, 400` |
| `GET` | `/v1/templates` | Access JWT (`OWNER, ADMIN, VIEWER`) | List message templates | `200` |
| `GET` | `/v1/templates/:id` | Access JWT (`OWNER, ADMIN, VIEWER`) | Get template by ID | `200, 404` |
| `PATCH` | `/v1/templates/:id` | Access JWT (`OWNER, ADMIN`) | Update message template | `200, 404` |
| `DELETE` | `/v1/templates/:id` | Access JWT (`OWNER, ADMIN`) | Delete message template | `204, 404` |
| `POST` | `/v1/rules` | Access JWT (`OWNER, ADMIN`) | Create routing rule | `201, 400` |
| `GET` | `/v1/rules` | Access JWT (`OWNER, ADMIN, VIEWER`) | List routing rules | `200` |
| `PATCH` | `/v1/rules/:id` | Access JWT (`OWNER, ADMIN`) | Update routing rule | `200, 404` |
| `DELETE` | `/v1/rules/:id` | Access JWT (`OWNER, ADMIN`) | Delete routing rule | `204, 404` |
| `POST` | `/v1/schemas/infer` | Access JWT (`OWNER, ADMIN, VIEWER`) | Infer JSON Schema and dot-paths from sample payload | `200, 400` |
| `POST` | `/v1/schemas` | Access JWT (`OWNER, ADMIN`) | Create or upsert event schema & validation mode | `201, 400` |
| `GET` | `/v1/schemas` | Access JWT (`OWNER, ADMIN, VIEWER`) | List registered workspace event schemas | `200` |
| `PATCH` | `/v1/schemas/:id` | Access JWT (`OWNER, ADMIN`) | Update event schema or validation mode | `200, 404` |
| `DELETE` | `/v1/schemas/:id` | Access JWT (`OWNER, ADMIN`) | Delete event schema | `204, 404` |
| `POST` | `/v1/events` | API Key | Ingest single event (Idempotency -> `202`, `deliverAt`) | `202, 400, 401, 409, 429` |
| `POST` | `/v1/events/bulk` | API Key | Stream CSV bulk ingestion (`multipart/form-data`) | `202, 400, 401, 413, 429` |
| `GET` | `/v1/deliveries` | Access JWT / API Key (`JwtOrApiKeyGuard`) | List deliveries (cursor pagination) | `200` |
| `GET` | `/v1/deliveries/:id` | Access JWT / API Key (`JwtOrApiKeyGuard`) | Get delivery details and attempt history | `200, 404` |
| `POST` | `/v1/deliveries/:id/replay` | Access JWT (`OWNER, ADMIN`) / API Key | Re-enqueue delivery for execution | `200, 404` |
| `POST` | `/v1/deliveries/:id/cancel` | Access JWT (`OWNER, ADMIN`) / API Key | Cancel scheduled/pending delivery | `200, 400, 404` |
| `GET` | `/v1/analytics/summary` | Access JWT / API Key (`JwtOrApiKeyGuard`) | Delivery metrics summary (`24h`, `7d`, `30d`) | `200` |
| `POST` | `/v1/inbound-sources` | Access JWT (`OWNER, ADMIN`) | Create inbound webhook source | `201, 400, 409` |
| `GET` | `/v1/inbound-sources` | Access JWT (`OWNER, ADMIN, VIEWER`) | List inbound webhook sources | `200` |
| `DELETE` | `/v1/inbound-sources/:id` | Access JWT (`OWNER, ADMIN`) | Delete inbound webhook source | `204, 404` |
| `POST` | `/v1/inbound-sources/:id/pause` | Access JWT (`OWNER, ADMIN`) | Pause forwarding (deployment buffer mode) | `200, 404` |
| `POST` | `/v1/inbound-sources/:id/resume` | Access JWT (`OWNER, ADMIN`) | Resume forwarding buffered webhooks | `200, 404` |
| `POST` | `/v1/inbound/:sourceSlug` | Public (HMAC) | Public inbound webhook receiver (spike-safe buffering) | `200, 401, 404` |
| `GET` (WebSocket upgrade) | `/v1/tunnel` | API Key | Local development tunnel (see 3.6) | `101, 401, 402, 429` |
| `POST / GET / DELETE` | `/mcp` | API Key | Model Context Protocol (MCP) Streamable HTTP endpoint (stateless; `GET`/`DELETE` → `405`) | `200, 202, 400, 401, 405, 429` |

---

## 7. Model Context Protocol (MCP) Server

### 7.1. Packages & Streamable HTTP Transport
- **Stack:** Built with the official `@nestjs/mcp` module paired with `@modelcontextprotocol/server` (the official MCP TypeScript SDK v2 server package required by `@nestjs/mcp`).
- **Process Boundary:** Mounted exclusively inside the HTTP API Gateway (`AppModule` via `src/main.ts`) over stateless Streamable HTTP at `/mcp` (outside the `/v1` global prefix): `POST` carries every JSON-RPC message; `GET` and `DELETE` (2025-era session streams) are answered `405` because no session state is kept between requests. Never mounted in `WorkerModule` (`src/worker.ts`), preserving strict API/Worker process decoupling and ensuring MCP tool invocations enqueue background jobs rather than making direct external provider HTTP calls.

### 7.2. Authentication & Multi-Tenant Isolation
- **Guard:** Protected by `ApiKeyGuard` (`Authorization: Bearer kmq_live_...` or `X-API-Key`).
- **Workspace Resolution:** Incoming API keys are hashed with `SHA-256` and resolved via Redis/PostgreSQL to attach `workspaceId` to the request context. Every MCP `@Tool` execution and `@Resource` read derives its tenant scope strictly from this verified `workspaceId` (never from client-supplied arguments).

### 7.3. MCP Tools (`@Tool`)
1. **`send_event`** — Enqueues an outbound notification event via `IngestionService.ingestEvent` (accepting `event`, `payload`, optional `recipient`, `idempotencyKey`, and `deliverAt`), returning `eventId` and created `deliveryIds`.
2. **`list_deliveries`** — Queries recent workspace deliveries via `DeliveriesService.listDeliveries` using high-performance keyset cursor pagination with optional `limit`, `cursor`, `status`, `eventName`, and `integrationId` filters.
3. **`inspect_delivery`** — Fetches full delivery details alongside the ordered `delivery_attempts` audit timeline (with sensitive keys recursively masked via `maskSensitiveData`) via `DeliveriesService.getDeliveryById`.
4. **`replay_delivery`** — Resets a delivery to `PENDING` (`nextRetryAt: null`) and re-enqueues a fresh BullMQ job via `DeliveriesService.replayDelivery` (`POST /v1/deliveries/:id/replay` semantics).
5. **`get_analytics_summary`** — Returns workspace delivery metrics (`24h` | `7d` | `30d` window: total events, status counts, success rate %, and avg/p95 `durationMs`) via `AnalyticsService.getSummary` backed by 60s Redis Cache-Aside.
6. **`toggle_inbound_source`** — Pauses (`pause`) or resumes (`resume`, draining buffered `PAUSED` deliveries smoothly at `max_rate_per_sec`) an inbound webhook source via `InboundService`.

### 7.4. MCP Resources (`@Resource`)
1. **`kestrelmq://schemas`** — Exposes registered workspace event names, validation modes (`DISABLED`, `WARN`, `STRICT`), extracted dot-path variables, and JSON Schemas via `EventSchemasService.listSchemas` so AI agents can inspect payload contracts before invoking `send_event`.
2. **`kestrelmq://templates`** — Exposes available workspace notification templates and associated routing channels via `TemplatesService` so AI agents can discover template structure and variable placeholders.
3. **`kestrelmq://routing-rules`** — Exposes workspace routing rules with origin-redacted URL targets and boolean `hasCondition` / `hasPayloadTransform` metadata flags (never exposing raw `payloadTransform` template text).
4. **`kestrelmq://integrations`** — Exposes workspace outbound integration metadata without credentials or signing secrets.

---

## 8. Demo Playground (Web UI) & Deployment Strategy

### 8.1. Web UI Playground Screens (`apps/web`, Next.js 16)
1. **Provider Connections:** Form to add Mailgun, Telegram Bot Token, or Webhook URL with a `Test Connection` button.
2. **Routing Rules & Schemas:** Bind events to integrations and templates, run `Infer Schema from Sample`, select validation modes (`DISABLED`, `WARN`, `STRICT`), and use `{{...}}` variable autocomplete.
3. **Live Event Playground:** Interactive form to dispatch events with `deliverAt` delay, `Idempotency-Key` generation, and a "Simulate 500 Failure" toggle to demonstrate retries.
4. **Live Delivery Logs:** Delivery table with statuses (`PENDING`, `RETRYING`, `DELIVERED`, `FAILED`, `PAUSED`), expandable `delivery_attempts` audit logs, and a manual `Replay` action.
5. **Inbound Webhook Buffer (Deployment Simulation):** `Pause Endpoint` button, burst dispatch of simulated Stripe webhooks, and `Resume` to observe rate-limited queue draining.

### 8.2. Deployment Strategy
- **Docker Compose (VPS):** `api`, `worker`, `postgres:18-alpine`, `redis:8.2-alpine`, `web` behind Caddy/Nginx with automatic HTTPS (Let's Encrypt).
- **Public Demo Access:** Pre-seeded demo workspace (one-click login via startup seed script), Swagger UI (`/docs`), and a built-in mock webhook receiver.

---

## Internal Admin API (`/internal/*`) & Cloud Reporting

Optional surface that lets a control plane (e.g. `kestrelmq-cloud`) use this service as a data plane. It adds no external dependencies and is inert unless `CORE_ADMIN_SECRET` / `CLOUD_USAGE_WEBHOOK_URL` are set.

- **Auth:** `InternalSecretGuard` compares header `x-internal-secret` with `CORE_ADMIN_SECRET` using `crypto.timingSafeEqual`; missing/mismatched header or unset secret → `401`.
- **Routes** (outside the `/v1` prefix, excluded from OpenAPI):
  - `POST /internal/workspaces` `{ externalRef, name }` → `201 { coreWorkspaceId, externalRef, apiKey, createdAt }` (creates the workspace and an initial live API key; caches `workspace:{id}:state`)
  - `PATCH /internal/workspaces/:id/status` `{ isSuspended, reason? }` → `200 { coreWorkspaceId, isSuspended, suspendedReason, updatedAt }` (PostgreSQL + Redis `workspace:{id}:state`)
  - `PATCH /internal/workspaces/:id/plan` `{ plan: FREE|PRO, retentionDays? }` → `200 { coreWorkspaceId, retentionDays }` (defaults: `FREE` 7, `PRO` 30; new internal workspaces start at 7)
  - `GET /internal/workspaces/:id/metrics` → `200 { coreWorkspaceId, totalDeliveriesCurrentMonth, failedDeliveriesCurrentMonth, activeEndpoints }`
  - `DELETE /internal/workspaces/:id` → `204` (cascade delete; clears the state and API key caches)
- **Suspension enforcement:** `POST /v1/events`, `POST /v1/events/bulk` and `POST /v1/inbound/:sourceSlug` read `workspace:{id}:state` from Redis (PostgreSQL fallback + cache repopulation) and reject with `402 { code: 'WORKSPACE_SUSPENDED', message: 'Workspace ingestion is suspended', reason }`.
- **Usage reporting (worker only):** every successful delivery increments `usage:pending:{coreWorkspaceId}`; when `CLOUD_USAGE_WEBHOOK_URL` is set a 60 s timer drains the counters atomically and POSTs `{ batchId, timestamp, deliveries: [{ coreWorkspaceId, count }] }` with header `x-cloud-secret`. The unacknowledged batch is persisted in `usage:inflight` and resent byte-identical (same `batchId`, `timestamp`, `deliveries`) until the control plane answers `200`/`201`; any other outcome stops the flush until the next tick. Usage recorded meanwhile stays in the pending counters and goes into a later batch. `count` is capped at 100,000,000 per workspace per batch, with the remainder left pending. An unreadable in-flight value is renamed to `usage:inflight:corrupt:<timestamp>`. Durability relies on Redis persistence.

## KAN-11: Delivery search

`GET /v1/deliveries?q=<literal>` adds optional trimmed 1–255 character search, preserving JWT/API-key authentication and OWNER/ADMIN/VIEWER reads. Blank, repeated/array and overlong terms return RFC 9457 400. Search matches event-name substrings (case insensitive), exact idempotency keys (case sensitive), event/delivery UUIDs, exact lifecycle statuses (case insensitive), and exact top-level payload object keys (case sensitive, including null-valued keys). Arrays/scalars/null do not match keys; dotted keys are literal. Search OR, workspace predicates on both tables, explicit filters and keyset cursor combine with AND before LIMIT. Results preserve metadata projection and `(createdAt DESC, id DESC)` ordering. No writes, queues, payload/value snippets, new correlation fields or external search service. Search terms are redacted from structured query/URL logs and Problem Details instances, including errors.

Migration `20261204220000_event_payload_search_gin` adds `events_payload_search_gin_idx` using GIN `jsonb_ops`, supporting JSONB `?`. GIN does not accelerate event-name substring matching. Standard CREATE INDEX can block writes; run through the existing pre-deploy job and measure on a representative production-sized database before scheduling rollout. Fixture timing is a smoke check, not a production estimate. API/worker startup never migrates.

Dashboard Search and Cmd/Ctrl+K use scoped SDK queries and `?deliveryId=<UUID>` links to the existing inspector. Rollout order: Core migration/API, publish SDK 0.3.0 through the existing manual release workflow, then merge/deploy Web. The implementation worker does not publish SDKs or deploy production.

Policy clarification verified against Core: `ApiKeyGuard` and delivery reads do not check suspension. Ingestion suspension still returns 402; JWT and API-key search reads preserve existing behavior. This corrects the feature spec assumption about API-key delivery read suspension.

## KAN-10 Bulk replay

POST /v1/deliveries/replay-failed uses replay authorization and optional eventName (exact or trailing star), from and to (inclusive ISO creation times). Returns 202 with accepted count. deliveries.bulk_replay_pending (boolean default false, partial index on updated_at and id for flagged pending rows) marks durable work for the global 10 per second outbox dispatcher. Audit records include workspaceId, triggeredBy and count.
