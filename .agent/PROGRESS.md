# KestrelMQ Execution & Memory Progress Tracker

## Global Architecture Checklist

### Stage 1: Infrastructure, Database Schema & Cryptography
- [x] Node.js / NestJS project initialization with TypeScript strict mode & nodenext resolution
- [x] Environment validation using Zod (`env.validation.ts` validating POSTGRES_URL, REDIS_URL, APP_SECRET, PORT)
- [x] Docker Compose setup (PostgreSQL 18 alpine, Redis 8.2 alpine with healthchecks and volumes)
- [x] Prisma schema initialization (`schema.prisma` matching SPEC.md Section 4 with composite/partial indexes)
- [x] `CryptoService` implementation (AES-256-GCM AEAD encryption/decryption, HMAC-SHA256 signatures with timestamp)
- [x] `CryptoService` Unit Tests with 100% code coverage in Vitest

### Stage 2: Request Lifecycle, Auth, RBAC & API Keys
- [x] Custom Request Lifecycle setup (Middleware -> Guards -> Interceptors -> Pipes -> Filters)
- [x] Workspace & User models integration in Auth flow
- [x] JWT Authentication & Refresh Token rotation mechanism in Redis (with reuse detection)
- [x] `ApiKeyGuard` with Redis caching layer (SHA-256 hash lookup, 300s TTL)
- [x] `@Roles()` decorator & `RolesGuard` implementation for workspace-level permissions
- [x] Global `HttpExceptionFilter` adhering to RFC 9457 / RFC 7807 (Problem Details)
- [x] Global `LoggingInterceptor` with recursive key masking and WeakSet cycle protection

### Stage 3: Strategy Pattern, Provider Adapters & Templating
- [x] Dynamic `ProviderFactory` setup using NestJS custom dynamic providers
- [x] Abstract `NotificationProvider` interface definition
- [x] `WebhookAdapter` implementation (Outbound HTTP POST, AbortSignal timeout 10000ms per SPEC.md §3.3, HMAC-SHA256 headers)
- [x] `TelegramAdapter` implementation (Telegram Bot API integration with HTML parsing mode)
- [x] `MailgunAdapter` implementation (Mailgun REST API integration)
- [x] Handlebars template compilation engine (`TemplatesService` with disabled prototype access & BYOT fallback)
- [x] Rules evaluation engine (`RulesService` with wildcard matching, JsonLogic evaluation & dynamic target resolution)
- [x] `POST /v1/integrations/:id/test` connectivity ping endpoint
- [x] `EventSchemasModule`: Sample-to-Schema inference & Ajv runtime validation (DISABLED / WARN / STRICT modes)
- [x] Safe nested dot-path resolver utility (`getByPath`) with prototype pollution prevention (`__proto__`, `constructor` checks)

### Stage 4: Ingestion, Idempotency, BullMQ Queues & Workers
- [x] `POST /v1/events` single event ingestion endpoint
- [x] Enable `rawBody: true` in NestJS application setup (`src/main.ts`)
- [x] `InboundModule`: CRUD for `inbound_sources`, public endpoint `POST /v1/inbound/:sourceSlug` with HMAC verification using `req.rawBody`
- [x] Inbound Pause/Resume endpoints (`POST /v1/inbound-sources/:id/pause` & `/resume`) with BullMQ rate-limited delivery
- [x] Support `PAUSED` delivery status in `DeliveryProcessor` worker and database schema
- [x] Dual-tier idempotency in `IngestionService` using Redis `SET key PROCESSING:... NX EX 86400` + PostgreSQL partial unique index recovery (`202 Accepted` on replay)
- [x] Standalone Worker process entry point (`src/worker.ts`)
- [x] BullMQ Producers and Queue configuration (`deliveries`, `deliveries-dlq`, `maintenance`)
- [x] `DeliveryProcessor` worker with error classification (Fatal 4xx vs Retryable 429/5xx/Network) & exponential backoff with jitter
- [x] Audit trail recording into `delivery_attempts` database table
- [x] Graceful shutdown hooks (`SIGTERM` / `SIGINT`) in Worker process to complete active jobs

### Stage 5: Streams, Cursor Pagination, Rate Limiting & Analytics
- [x] `POST /v1/events/bulk` endpoint with Node.js Stream parsing (`stream.pipeline`, `Transform`, backpressure handling)
- [x] High-performance Cursor-based (Keyset) Pagination for `DeliveriesService`
- [x] Replay and Cancellation endpoints (`POST /v1/deliveries/:id/replay`, `POST /v1/deliveries/:id/cancel`)
- [x] Redis Sliding Window Rate Limiting Guard backed by Redis ZSET
- [x] `AnalyticsService` with Cache-Aside aggregation pattern and 60s TTL
- [x] Plan-aware Data Retention repeatable job (`RetentionProcessor` with daily `cleanup-delivery-attempts` scheduler on `maintenance` queue: `FREE` 7d, `PRO` 30d; `ENTERPRISE` retired in Stage 10)

### Stage 6: E2E Testing, Typed SDK, OpenAPI & Production Docker
- [x] E2E integration tests using Testcontainers (dynamic Postgres 18 + Redis 8.2 containers)
- [x] Simulation tests for Exponential Backoff retries on simulated 500 failures
- [x] `@kestrelmq/sdk` strongly typed TypeScript client wrapper in `sdk/` directory
- [x] Complete OpenAPI / Swagger setup (`/docs` route with `x-api-key` security scheme)
- [x] Production Multi-stage `Dockerfile` (Node 26 Alpine, non-root `USER node`, separate API/Worker entrypoints)
- [x] Final `README.md` update

### Stage 7: Official NestJS MCP Server (`@nestjs/mcp`)
- [x] `McpModule` setup (`@nestjs/mcp` + `@modelcontextprotocol/server`) over Streamable HTTP (`POST/GET/DELETE /mcp`) mounted in `AppModule` only (excluded from `WorkerModule`)
- [x] `ApiKeyGuard` (`Authorization: Bearer kmq_live_...`) workspace resolution and strict multi-tenant isolation on `/mcp`
- [x] MCP Tools (`@Tool`): `send_event`, `list_deliveries`, `inspect_delivery`, `replay_delivery`, `get_analytics_summary`, and `toggle_inbound_source`
- [x] MCP Resources (`@Resource`): `kestrelmq://schemas` (`EventSchemasService`) and `kestrelmq://templates` (`TemplatesService`)
- [x] Vitest unit test suites (`.spec.ts`) for MCP tools, resources, and workspace isolation
- [x] `README.md` MCP client setup instructions (Claude Code & Cursor)

### Stage 8: Post-Audit Hardening & Spec Alignment
- [x] Spike-safe `InboundService.receiveWebhook` (removed ingress `max_rate_per_sec` `429` drop; rate limiting enforced strictly on `resume` pacing and worker egress)
- [x] `HealthModule` (`GET /v1/health`, `@Public()`) probing PostgreSQL (`SELECT 1`) and Redis (`PING`) (`200 OK` / `503 Service Unavailable`)
- [x] Production `Dockerfile` & `docker-compose.yml` hardening (`prisma.config.ts` copied to `runner`, container `HEALTHCHECK` on `/v1/health`, disabled HTTP healthcheck on `worker`)
- [x] PII masking (`email`, `phone`) in logs (`LoggingInterceptor`, `HttpExceptionFilter`) and JSON `response_body` sanitization via `maskSensitiveJsonString` in `DeliveryProcessor`
- [x] `X-RateLimit-Reset` Unix epoch header added to `RateLimitGuard`
- [x] `POST /v1/events` unified to return `202 Accepted` on idempotent replay; retired unused standalone `IdempotencyInterceptor`
- [x] `VIEWER` role enabled on `GET /v1/inbound-sources` and `POST /v1/workspaces/:id/rotate-secret` (`OWNER`, `ADMIN`) implemented
- [x] Fixed `sdk/package.json` `"test": "vitest run"` script and synchronized `docs/SPEC.md` (`sdk/`, `src/modules/worker/`, `JwtOrApiKeyGuard`, `/v1/schemas`, `RESEND`/`SMTP` as `v0.2`)

### Stage 9: CORS, SDK Packaging & CI/CD Pipeline
- [x] Configurable `CORS_ORIGINS` (default `http://localhost:3001`) in `env.validation.ts`, `.env.example`, and `app.enableCors(...)` in `src/main.ts` (`allowedHeaders`, `exposedHeaders`, `credentials: true`)
- [x] Packaged `@kestrelmq/sdk` (`sdk/package.json` with `exports`, `files`, `prepack`, `publishConfig: { "access": "public" }`) and authored `sdk/README.md` (`npm install @kestrelmq/sdk` + `file:../kestrelmq/sdk` local linking note)
- [x] Added GitHub Actions workflow `.github/workflows/ci.yml` (`main`, `develop`, `v*`, `workflow_dispatch`) running `npm ci`, `npx prisma generate`, `npm run typecheck`, `npm test`, `npm --prefix sdk test`, `npm --prefix sdk run build`, `npm run test:e2e`, `docker build -t kestrelmq:ci .`, and manual `workflow_dispatch` npm provenance publishing (`@kestrelmq/sdk`)

### Stage 10: 2-Tier Pricing & Workspace Entitlements
- [x] Retired `ENTERPRISE` plan: migration `20261130120000_remove_enterprise_plan` maps rows to `PRO` and recreates `workspace_plan` enum (`FREE`, `PRO`); legacy cached `ENTERPRISE` maps to `PRO` in `RateLimitGuard`
- [x] Shared `src/common/billing/plan-entitlements.ts` (`FREE`: 60 req/min, 10,000 monthly deliveries, 7d; `PRO`: 3,000 req/min, 500,000 monthly deliveries, 30d); `RATE_LIMIT_PRO_MAX` default `3000`, `RATE_LIMIT_ENTERPRISE_MAX` removed
- [x] `GET /v1/workspaces/:id` and `PATCH /v1/workspaces/:id` returning `rateLimitPerMinute`, `monthlyDeliveries`, `retentionDays`, `billingMode`, `canSelfManagePlan`; plan change invalidates `workspace:plan:<id>` cache
- [x] `BILLING_MODE` (`self-hosted` default | `cloud`) env; cloud mode rejects plan changes with RFC 9457 `403`

### Stage 11: HttpOnly Cookie Browser Auth
- [x] `COOKIE_DOMAIN` (optional) and `COOKIE_SAMESITE` (`none` default in production, `lax` otherwise; `none` rejected outside production) in `env.validation.ts`; `cookie-parser` registered in `main.ts` and the E2E harness
- [x] `POST /v1/auth/{register,login,refresh}` set `kmq_access` (`Path=/`) and `kmq_refresh` (`Path=/v1/auth`) HttpOnly cookies via `AuthCookieService`; JSON token payload retained for CLI/SDK/MCP; refresh reads cookie -> Bearer header -> body
- [x] `POST /v1/auth/logout` is now idempotent/public: revokes the family from refresh cookie/body or (expiry-ignored) access token and clears both cookies with matching attributes (`204`)
- [x] `JwtAuthGuard` accepts `Authorization: Bearer` first, then `kmq_access` cookie (API-key tokens never fall back)
- [x] `GET /v1/auth/session` (public, `Cache-Control: no-store`) returns `{ authenticated, user? }`, always `200`
- [x] `cookie`/`set-cookie` headers masked in logs (`isSensitiveKey`)
- [x] `CsrfOriginMiddleware`: cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` (no `Authorization`/`X-API-Key`) must carry an `Origin` (or `Referer` origin) in `CORS_ORIGINS`, else RFC 9457 `403` `CSRF origin validation failed`

### Stage 12: Production Hardening (SSRF, Graceful Shutdown, Monthly Quota)
- [x] `src/common/security/ssrf-guard.ts`: `http(s)` only, no embedded credentials, `dns.promises.lookup({ all, verbatim })`, every IPv4/IPv6 answer checked (incl. IPv4-mapped, NAT64, 6to4); `ALLOW_PRIVATE_WEBHOOK_TARGETS` dev/test bypass rejected when `NODE_ENV=production`
- [x] `PinnedHttpClient` pins validated IPs into the socket `lookup` (original `Host`/SNI kept, redirects never followed); `WebhookAdapter` uses it; SSRF violations -> `ProviderSsrfBlockedError` -> terminal `FAILED` + DLQ + `ssrf.delivery_blocked` audit log
- [x] `POST` + new `PATCH /v1/integrations/:id` return `422` for blocked webhook targets
- [x] Worker graceful shutdown (`graceful-shutdown.ts`): idempotent `SIGTERM`/`SIGINT`, `WORKER_SHUTDOWN_TIMEOUT_MS` (25000), order workers -> queues -> Prisma -> Redis -> Nest context, exit `0`/`1`; compose `stop_grace_period: 30s`
- [x] Redis Lua monthly quota (`kmq:quota:deliveries:{ws}:{YYYY-MM}`, 40d `EXPIRE NX`): `FREE` hard cap 10,000 (rollback + `429` + `X-Quota-*`), `PRO` soft cap 500,000 with overage metering via `BillingMeterPort`, `self-hosted` = `UNLIMITED`; enforced in single/bulk ingestion and inbound gateway, reservations released on failed writes
- [x] `MailProviderPort` (`NoopMailProvider` default, `ResendMailProvider` with `RESEND_API_KEY` + `MAIL_FROM`); deduped 80%/100% alerts (`SET NX EX 3456000`) -> `quota-alerts` BullMQ queue -> `QuotaAlertProcessor` (mail stays out of the request path) + in-process `QuotaEvents`
- [x] `GET /v1/workspaces/:id/usage` returns `quotaState`, `overageCount`, usage and limit
- [x] `GET /v1/workspaces/:id` also returns `quotaState`, `overageCount`, `monthlyDeliveriesUsed` (same `DeliveryQuotaService.getUsage` source, saves the dashboard a round-trip); `/usage` also returns `monthlyDeliveriesUsed`
- [x] Unit specs for all of the above + Testcontainers Lua spec (`test/delivery-quota-lua.e2e-spec.ts`)

### Stage 13: Zero-Downtime Secret Rotation & Integration Circuit Breaker
- [x] Prisma migration `20261201120000_add_secret_rotation_and_circuit_breaker`: `workspaces.previous_signing_secret_encrypted` / `previous_signing_secret_expires_at`, `integrations.paused_at` / `paused_reason` (all nullable)
- [x] `POST /v1/workspaces/:id/rotate-secret` accepts `{ gracePeriodHours }` (`0`-`720`, default `SECRET_ROTATION_GRACE_HOURS`=24, `0` = immediate invalidation); outgoing secret stored AES-256-GCM encrypted; response adds `previousSigningSecretExpiresAt`
- [x] Worker signs with both secrets inside the window: `X-KestrelMQ-Signature: v1=<new>,v1=<old>` (`CryptoService.signWebhookPayloadMulti`); `verifyWebhookSignature` accepts any `v1=` entry; lazy expiry (`resolveActivePreviousSecret`) + `RetentionProcessor` nulls expired columns daily
- [x] `CircuitBreakerService` (Redis `kmq:cb:failures:{integrationId}`, reset on `2xx` and on manual resume); auto-pause at `CIRCUIT_BREAKER_THRESHOLD` (default 25, `0` off) sets `isActive=false`, `pausedAt`, `pausedReason` with a conditional `updateMany` (one pause + one alert per event)
- [x] Alert `integration-paused-alert` on the `quota-alerts` queue (`jobId = integration-paused:{id}:{pausedAtMs}`) mailed to `OWNER`/`ADMIN` via `MailProviderPort`
- [x] Unit specs (rotation, dual signatures, expiry, breaker, alert, retention, env) + E2E Flow 7 (dual -> single signature, `gracePeriodHours=0`, auto-pause, resume, reset); README + SPEC updated

---

## Architecture Decision Log (ADL)
| Decision ID | Title | Summary & Rationale | Status |
|---|---|---|---|
| ADL-001 | Separate API and Worker processes | Decoupled HTTP API from queue execution to allow independent scaling and prevent Worker failures from crashing API gateway. | Approved |
| ADL-002 | Keyset Pagination for Deliveries | Avoided `OFFSET` in SQL queries to maintain O(1) performance on millions of delivery records. | Approved |
| ADL-003 | RFC 9457 Problem Details | Standardized error API output format across all services. | Approved |
| ADL-004 | Prisma 7 Rust-Free ESM Client & Driver Adapter | Adopted Prisma 7.10 `prisma-client` ESM generator (`src/generated/prisma`), `prisma.config.ts`, `@prisma/adapter-pg` (`pg.Pool`), and native `partialIndexes` preview feature for partial unique idempotency index. | Approved |
| ADL-005 | Key Separation & Canonical AES-256-GCM Layout | Enforced separate `APP_SECRET` (min 32 chars) and `ENCRYPTION_MASTER_KEY` (64 hex chars / 32B) in Zod v4 env validation; standardized `CryptoService` on `[IV (12B) \| AuthTag (16B) \| CipherText]` packed layout plus detached Prisma column helpers. | Approved |
| ADL-006 | Atomic Redis Lua Refresh Token Rotation & Domain-Separated JWTs | Enforced distinct `JWT_ACCESS_SECRET` (15m, `type: 'access'`) and `JWT_REFRESH_SECRET` (7d, `type: 'refresh'`) in Zod v4 env validation, and implemented atomic single-roundtrip Redis `EVAL` Lua rotation on `auth:rt:family:{sid}` with OAuth 2.0 (RFC 9700) reuse detection that immediately revokes compromised session families. | Approved |
| ADL-007 | Strategy Provider Adapters, Prototype-Safe Templating/JsonLogic & Ajv Schema Engine | Standardized `WebhookAdapter`, `TelegramAdapter`, and `MailgunAdapter` on `AbortSignal.timeout(10_000)` (`SPEC.md` §3.3) with typed `ProviderDeliveryError` (`retryable` classification for Stage 4 BullMQ backoff vs fatal 4xx) and secret redaction; hardened `getByPath`, isolated `Handlebars.create()` (`allowProtoPropertiesByDefault: false`, `allowProtoMethodsByDefault: false` + null-prototype context cloning), and `json-logic-js` AST inspection against `__proto__`/`constructor`/`prototype` traversal while preserving `SPEC.md` `routing_rules` schema; integrated `Ajv` v8 + `ajv-formats` (`DISABLED` / `WARN` / `STRICT`) with RFC 9457 `HttpExceptionFilter` error arrays. | Approved |
| ADL-008 | Dual-Tier Atomic Idempotency, RawBody Constant-Time Inbound Gateway & BullMQ 6 Worker Isolation | Extracted producer-only `QueueModule` (`deliveries` + `deliveries-dlq`, `maxRetriesPerRequest: null`) so `AppModule` (`src/main.ts`) never mounts `@Processor` consumers, while `WorkerModule` (`src/worker.ts`) runs via `NestFactory.createApplicationContext` with idempotent `SIGTERM`/`SIGINT` drain; paired Redis `SET NX EX 86400` (`PROCESSING` lock + compare-and-delete Lua cleanup) with PostgreSQL partial unique index `(workspace_id, idempotency_key)` `P2002` recovery; implemented 5 raw-body `timingSafeEqual` inbound verifiers + atomic Redis ZSET Lua sliding-window rate limiting + two-layer `Pause`/`Resume` pacing (staggered BullMQ delays + worker `DelayedError` egress shaping); mapped fatal errors to BullMQ `UnrecoverableError` (`-1` backoff) and transient errors to `10s -> 1m -> 5m -> 30m -> 2h` jittered backoff. | Approved |
| ADL-009 | Backpressure-Driven CSV Stream Ingestion, Keyset Cursor Pagination, Stampede-Guarded Cache-Aside Analytics & Bounded Retention Purging | Built `POST /v1/events/bulk` using `busboy` + `stream.pipeline` + RFC 4180 `CsvParserStream` (`Transform` in `readableObjectMode`) feeding an `objectMode` `Writable` sink that flushes `500`-row PostgreSQL `createMany` transactions and BullMQ `addBulk` enqueues before releasing stream callbacks for end-to-end TCP backpressure; enforced zero-`OFFSET` `(createdAt DESC, id DESC)` keyset pagination (`take: limit + 1`) with Base64URL cursors, replay with unique BullMQ `jobId` + cumulative retry budget (`attemptCount + maxAttempts`), and atomic `updateMany` cancellation; added plan-aware ZSET `RateLimitGuard` (`FREE`/`PRO`/`ENTERPRISE` with Redis plan caching), `AnalyticsService` (`PERCENTILE_CONT(0.95)`, `60s` Redis Cache-Aside + `SET NX EX` stampede lock), and isolated `maintenance` queue `RetentionProcessor` (`upsertJobScheduler` daily `0 3 * * *` purging `delivery_attempts` in bounded `1,000`-row batches per plan). | Approved |
| ADL-010 | Official NestJS MCP Server (`@nestjs/mcp`) & API-Key Tenant Isolation | Adopted `@nestjs/mcp` + `@modelcontextprotocol/server` (official MCP TypeScript SDK v2, the peer dependency of `@nestjs/mcp@0.0.5`) over Streamable HTTP (`/mcp`) in `AppModule` only (excluded from `WorkerModule`) gated by `ApiKeyGuard` (`kmq_live_...` -> `workspaceId`) to expose tenant-isolated operational `@Tool`s (`send_event`, `list_deliveries`, `inspect_delivery`, `replay_delivery`, `get_analytics_summary`, `toggle_inbound_source`) and discovery `@Resource`s (`kestrelmq://schemas`, `kestrelmq://templates`) reusing existing domain services with `maskSensitiveData` redaction and zero direct outbound HTTP calls. | Approved |
| ADL-011 | Dual-Scheme SDK/JWT Guard, Zero-Dependency ESM `@kestrelmq/sdk`, Testcontainers E2E Isolation & Multi-Stage Node 26 Alpine Image | Introduced `JwtOrApiKeyGuard` on `DeliveriesController` and `AnalyticsController` so server-side `@kestrelmq/sdk` clients (`kmq_live_...`) and browser RBAC sessions (`Bearer <jwt>` + `x-workspace-id`) share operational endpoints seamlessly; mounted OpenAPI 3.0 Swagger UI at `/docs` (`useGlobalPrefix: false`) with explicit DTO decorators (no AST plugin magic); built zero-dependency native-`fetch` `@kestrelmq/sdk` (`KestrelClient` + RFC 9457 `KestrelApiError`); isolated E2E Testcontainers (`postgres:18-alpine`, `redis:8.2-alpine`) via `ignoreEnvFile: NODE_ENV === 'test'`, dynamic module imports after container boot, Colima/OrbStack Docker context auto-discovery, and `BACKOFF_SCALE_FACTOR`; packaged a 3-stage `node:26-alpine` `Dockerfile` running as non-root `USER node` supporting both `node dist/main.js` and `node dist/worker.js`. | Approved |
| ADL-012 | Dual-Layer MCP Auth, Prefix-Excluded Stateless Endpoint & MCP-Aware Global Enhancers | Mounted `KestrelMcpModule` (`McpModule.forRoot` with `include: [McpPrimitivesModule]`) at `/mcp` via `setGlobalPrefix('v1', { exclude: ['mcp'] })` in `main.ts` and the E2E harness. Kept the default stateless Streamable HTTP mode (`GET`/`DELETE` -> `405`) for load-balancer-friendly scaling. Gated the endpoint controller with `decorators: [UseGuards(ApiKeyGuard, RateLimitGuard), ApiExcludeController()]`, so unauthenticated requests (including `initialize`/`tools/list`) get an RFC 9457 `401` and MCP traffic counts against the workspace sliding-window quota. Re-applied `ApiKeyGuard` at call level on every tool/resource class; it reads the request via `McpExecutionContext.getRequest()` and returns early when the endpoint pass already resolved the same request. This layer is also what the in-memory `connectMcpClient` exercises. Tenant scope comes only from `request.workspaceId` (`resolveMcpWorkspaceId`), and all tool input schemas are `z.strictObject`, so a client-supplied `workspaceId` is rejected. Made the global `HttpExceptionFilter` rethrow on `host.getType() === 'mcp'` (masked logging for non-HTTP errors), so `@nestjs/mcp` maps errors to `isError` tool results / JSON-RPC errors instead of writing problem+json into the JSON-RPC stream. Added an MCP branch to `LoggingInterceptor` (masked input, no result body). Tool args are typed as `z.infer` aliases, so the global `ValidationPipe` (metatype `Object`) is a no-op and Zod is the single validator. | Approved |
| ADL-013 | Stage 8 Post-Audit Hardening & Spec Alignment | Removed ingress `max_rate_per_sec` drops from `InboundService.receiveWebhook` so burst webhooks are persisted losslessly (`PENDING`/`PAUSED`) and shaped exclusively on egress (`resumeSource` + `DeliveryProcessor`); added `@Public()` `GET /v1/health` (`SELECT 1` + Redis `PING`) and `Dockerfile` `HEALTHCHECK` + `prisma.config.ts`; extended `maskSensitiveData` with opt-in PII (`email`, `phone`) redaction for logs and `maskSensitiveJsonString` for `delivery_attempts.response_body`; added `X-RateLimit-Reset` to `RateLimitGuard`, standardized `POST /v1/events` idempotent replays on `202 Accepted` (retiring unused `IdempotencyInterceptor`), enabled `VIEWER` on `GET /v1/inbound-sources`, added `POST /v1/workspaces/:id/rotate-secret`, fixed standalone `sdk` test runner, and aligned `SPEC.md`. | Approved |
| ADL-014 | CORS Configuration, Public npm SDK Packaging & CI/Release Pipeline | Added Zod-validated `CORS_ORIGINS` (`http://localhost:3001` default, comma-separated origins) wired into `app.enableCors` in `src/main.ts` with explicit `allowedHeaders` (`Content-Type`, `Authorization`, `Idempotency-Key`, `X-Request-Id`), `exposedHeaders` (`X-RateLimit-*`, `Retry-After`, `X-Request-Id`), and `credentials: true`; packaged `sdk/` as `@kestrelmq/sdk` (`publishConfig: { "access": "public" }`, `prepack` build + `dist`/`README.md` whitelist, local dev linking via `file:../kestrelmq/sdk`); split `.github/workflows/ci.yml` into a `ci` gate (`contents: read`, Prisma codegen, typecheck, unit + SDK + Testcontainers E2E suites, Docker build on `main`/`develop`/`v*`) and a manual-only (`workflow_dispatch`) `publish-sdk` job (`id-token: write`, `NPM_TOKEN`, `--access public --provenance` to `https://registry.npmjs.org`). | Approved |
| ADL-015 | 2-Tier Pricing, Derived Rate Limits & `BILLING_MODE` Guard | Dropped `ENTERPRISE` with a data-preserving enum migration (`ENTERPRISE` -> `PRO`, then type recreate) instead of keeping a dead enum value. `rateLimitPerMinute` is derived from `plan` + `RATE_LIMIT_<PLAN>_MAX` (normalised to `RATE_LIMIT_WINDOW_MS`) rather than stored in a new column, so it never drifts from what `RateLimitGuard` enforces and no unspecified schema field is added; env vars remain the explicit self-hosted override. `monthlyDeliveries` was initially reported but not enforced; enforcement landed in Stage 12 (ADL-017: Redis Lua counter, `FREE` hard cap and `PRO` soft cap under `BILLING_MODE=cloud`). `BILLING_MODE=cloud` makes plan changes billing-owned (`403`); renames stay allowed. | Approved (quota enforcement resolved) |
| ADL-016 | HttpOnly Cookie Sessions alongside Bearer Auth | Browser sessions use `kmq_access`/`kmq_refresh` HttpOnly cookies set by `AuthCookieService`; Bearer tokens remain first-class for CLI/SDK/MCP and are checked before the cookie. Logout no longer requires a live access token so expired browser sessions can still sign out. `GET /auth/session` probes state without 401s. Existing `CORS_ORIGINS` (plural) is reused. CSRF: `CsrfOriginMiddleware` enforces the `CORS_ORIGINS` allowlist on cookie-authenticated mutating requests (wildcard `*` disables the check). | Approved |
| ADL-017 | SSRF Guard with DNS Pinning, Quota Ports & Ordered Worker Shutdown | Resolve-then-pin (not resolve-then-fetch) prevents DNS rebinding; `node:http(s)` with custom `lookup` replaces `fetch` because undici is not a direct dependency. No audit table exists in `SPEC.md` (no new tables allowed), so overage/SSRF audit records are structured logs; `BillingMeterPort` is where a `PolarBillingMeterAdapter` (network I/O must be queued) plugs in. Mail is sent only from a worker queue. Quota counts deliveries (matched rules; 1 per inbound hook); a bulk batch that would cross the FREE cap is rejected whole, earlier chunks stay imported. | Approved |
| ADL-018 | Outbox Sweeper & Delivery/Event ID Headers | Persist-then-enqueue could strand `PENDING` rows if the enqueue failed. A dedicated `outbox-sweeper` queue (not `maintenance`, whose single `@Processor` handles only retention) runs a 60s `upsertJobScheduler` job that re-adds stale `PENDING` rows with deterministic `jobId = delivery.id`, relying on BullMQ id dedupe instead of inspecting Redis. `SCHEDULED`/`PAUSED` rows are excluded. Reserved webhook headers now include the delivery and event IDs so receivers can dedupe exactly. | Approved |
| ADL-019 | Sandbox Echo Sink & Cloud Anti-Abuse Package | Sandbox config (`mode`: `200`/`500`/`429`/`timeout`, 24h TTL) and the last 20 received requests live in Redis only (no new tables); `POST /v1/sandbox/sink/:workspaceId` is public but rate-limited (300/min/workspace), requires an existing workspace, never stores `Authorization`/`Cookie`/`X-API-Key`, and caps concurrent `timeout` holds. `SsrfGuard` skips the address block-list ONLY for `<PUBLIC_API_URL origin>/v1/sandbox/sink/<uuid>` (exact path, no query), still DNS-pinned; every other target stays blocked. Cloud anti-abuse: one free workspace per owner (`403 FREE_WORKSPACE_LIMIT_REACHED`, per-user Redis lock against races), gmail alias collapsing via a user-requested nullable unique `users.normalized_email` column (migration backfills oldest-wins; populated only when `BILLING_MODE=cloud`), and a disposable-domain block. `HttpExceptionFilter` now emits an optional RFC 9457 `code` member. | Approved |
| ADL-020 | Rotation Grace Window & Integration Circuit Breaker | Rotating the signing secret kept no history, so receivers had a hard cutover. The outgoing secret is now stored encrypted (reusing `ENCRYPTION_MASTER_KEY`, no new key) in nullable workspace columns and signed alongside the new one until expiry (one previous secret only; expiry checked lazily plus daily cleanup). `integrations` has `is_active` rather than a status enum, so "PAUSED" is modelled as `is_active=false` plus nullable `paused_at`/`paused_reason` instead of adding an enum and migrating every reader; manual resume is `isActive:true`. Failure counting lives in Redis (atomic `INCR` + TTL) and the pause uses a conditional `updateMany` so concurrent workers pause and alert once. The alert reuses the `quota-alerts` queue/`MailProviderPort` (no workspace alert webhook exists in the codebase). Breaker faults are swallowed so they never affect delivery bookkeeping. | Approved |

---

## Context Memory Buffer
This section is updated by the AI Agent after every successful execution session.

- **Last Session Date:** 2026-12-01
- **Active Stage:** All stages complete (Stages 1–13)
- **Latest Session:** QA retest hardening: added `DELETE /v1/workspaces/:id/members/:memberId` (shared row-locked sole-`OWNER` guard with `PATCH`, `403 SOLE_OWNER_DEMOTION_FORBIDDEN`) and E2E Flow 8 (`create -> use -> revoke/delete -> immediate 401` on `/v1/events` and `/mcp`, cache key purged, sole-owner demotion/removal `403`). Production still serving the pre-PR #5 build means the Railway service must redeploy `main`. Previous: QA fixes: `ApiKeysService` revoke/delete (`POST .../api-keys/:keyId/revoke`, `DELETE .../api-keys/:keyId`) purge Redis `apikey:{sha256}` right after the DB write (shared `apiKeyCacheKey`), and `PATCH /v1/workspaces/:id/members/:memberId` rejects demoting the sole `OWNER` (row-locked count in a transaction, `403 SOLE_OWNER_DEMOTION_FORBIDDEN`). Previous: Regression test for first-workspace creation in `BILLING_MODE=cloud` (0 owned -> allowed, 2nd -> `403 FREE_WORKSPACE_LIMIT_REACHED`); limit check already counted only the caller's `OWNER` memberships and `register` creates no workspace, so no service change was needed. Previous: Secret rotation grace window + integration circuit breaker (ADL-020, Stage 13). Previous: Sandbox echo sink + cloud anti-abuse (ADL-019): `SandboxModule` (`/v1/sandbox/sink/:workspaceId` POST/`config`/`requests`), SSRF exemption via `PUBLIC_API_URL`, single-free-workspace limit, `normalized_email` + disposable-domain block. Previous: Reliability gaps closed (ADL-018): `OutboxSweeperProcessor` (`outbox-sweeper` queue, scheduler `outbox-sweeper-cron` every 60s) re-enqueues `PENDING` deliveries older than 30s (max 200/tick, `jobId = delivery.id`); outbound webhooks now send `X-KestrelMQ-Delivery-Id` and `X-KestrelMQ-Event-Id`. Previous: Ops hardening: `RetentionProcessor` now purges only terminal (`DELIVERED`/`FAILED`/`CANCELED`) `delivery_attempts` then `deliveries` older than plan retention (FREE 7d / PRO 30d, from `DEFAULT_PLAN_LIMITS`; self-hosted uses the same defaults) in bounded 1,000-row batches via `resolveRetentionCutoff`. E2E harness reuses `DATABASE_URL` + `REDIS_URL` when both are set (CI `services`: `postgres:18-alpine`, `redis:7-alpine`), else Testcontainers. Previous: Stage 11 (HttpOnly cookie auth, ADL-016). Previous: Stage 10 (2-tier `FREE`/`PRO` pricing, `GET`/`PATCH /v1/workspaces/:id` entitlements, `BILLING_MODE`). See ADL-015. Stage 12 added SSRF pinning, worker graceful shutdown and Redis monthly quota (ADL-017). `GET /v1/workspaces/:id` now embeds live quota state (one extra Redis read per call; `PATCH`/create responses do not carry it). Tech debt: no `PolarBillingMeterAdapter` yet; inbound source `targetUrl` is SSRF-checked only at delivery time.
- **Completed Milestones:** Stage 9 complete (CORS, SDK Packaging & GitHub Actions CI/Release). Added `CORS_ORIGINS` env validation (`http://localhost:3001` default) and `app.enableCors(...)` in `src/main.ts`; configured `@kestrelmq/sdk` in `sdk/package.json` (`publishConfig: { "access": "public" }`, `prepack`, `files: ["dist", "README.md"]`) with `sdk/README.md` (`npm install @kestrelmq/sdk` + `file:../kestrelmq/sdk` sibling linking); created `.github/workflows/ci.yml` running full CI checks (`typecheck`, `unit`, `sdk`, `e2e`, `docker build -t kestrelmq:ci .`) on `main`/`develop`/`v*` and gating npm provenance publication behind manual `workflow_dispatch`.
- **Key Decisions Made:** Used `@modelcontextprotocol/server` instead of `@modelcontextprotocol/sdk` because `@nestjs/mcp` peer-depends on SDK v2 (`/server` + `/client`). Put tool/resource providers in a separate `McpPrimitivesModule` so `McpModule.forRoot({ include })` does not self-reference its host module. `kestrelmq://templates` joins `RulesService.listRules` with `IntegrationsService.listIntegrations` for channels, so no new queries or schema changes were needed. The E2E MCP flow uses a second workspace because Flow 5 intentionally exhausts the primary workspace quota, which also proves `/mcp` is rate limited. See ADL-012.
- **Known Blockers / Technical Debt:** `@nestjs/mcp` is pre-1.0 (`0.0.5`), so pin it and review its changelog on upgrade. `http.allowedOrigins` keeps its localhost-only default: browser-origin MCP clients on other hosts are refused with 403, while non-browser agents (no `Origin` header) are unaffected. `send_event` over MCP does not accept an `Idempotency-Key` header; deduplication uses the `idempotencyKey` argument.

---

## Agent Instructions for Updating Progress
1. Mark completed checklist items with `[x]` upon verifying green Vitest / typecheck runs.
2. Update `Context Memory Buffer` with date, active stage, decisions, and any tech debt identified.
3. Log significant architectural changes in the `Architecture Decision Log` table.
