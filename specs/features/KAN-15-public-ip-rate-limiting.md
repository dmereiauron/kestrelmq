# [KAN-15] Per-IP Rate Limiting on Public Auth & Inbound Routes

- **Ticket:** `KAN-15`
- **Status:** `Ready for Agent`
- **Priority:** `High`
- **Branch:** `feat/KAN-15-public-ip-rate-limiting`

---

## Target Repo

- **Primary Repository:** `kestrelmq`
- **Secondary Repository (if cross-repo):** `None`
- **Target Modules / Files:**
  - `src/config/env.validation.ts`
  - `src/config/env.validation.spec.ts`
  - `src/main.ts`
  - `src/common/decorators/rate-limit.decorator.ts` *(new)*
  - `src/common/guards/rate-limit.guard.ts`
  - `src/common/guards/rate-limit.guard.spec.ts`
  - `src/modules/auth/auth.module.ts`
  - `src/modules/auth/auth.controller.ts`
  - `src/modules/inbound/inbound.module.ts`
  - `src/modules/inbound/inbound-gateway.controller.ts`
  - `.env.example`
  - `test/kestrelmq.e2e-spec.ts` *(or dedicated controller/E2E rate-limit tests)*

---

## Context & Problem Statement

`RateLimitGuard` (`src/common/guards/rate-limit.guard.ts`) currently enforces Redis sliding-window rate limiting exclusively on authenticated workspace routes (`@UseGuards(ApiKeyGuard, RateLimitGuard)`), keyed by `ratelimit:workspace:<workspaceId>`. When `request.workspaceId` is absent, it immediately throws `UnauthorizedException`.

As a result, unauthenticated public endpoints—specifically `POST /v1/auth/register`, `POST /v1/auth/login`, and `POST /v1/inbound/:sourceSlug`—have no application-level per-IP rate limiting. This leaves authentication endpoints exposed to credential stuffing, brute-force login attempts, and account registration spam, and leaves the public inbound webhook gateway exposed to unauthenticated volumetric floods before HMAC signature verification or Redis/DB lookups occur.

This change extends `RateLimitGuard` with metadata-driven per-IP sliding-window rate limiting backed by `RedisService.checkSlidingWindowRateLimit`, adds configurable environment limits (`AUTH_RATE_LIMIT_*`, `INBOUND_RATE_LIMIT_*`, `TRUST_PROXY`), and applies the guard to the public auth and inbound routes while preserving existing workspace-scoped rate-limiting behaviour.

---

## Contract & Changes

### 1. API / Route / CLI / UI Surface
- **Endpoints / Guards:**
  - `POST /v1/auth/register` (`AuthController.register`) — Public route decorated with `@UseGuards(RateLimitGuard)` and `@RateLimit({ scope: 'ip', bucket: 'auth' })`.
  - `POST /v1/auth/login` (`AuthController.login`) — Public route decorated with `@UseGuards(RateLimitGuard)` and `@RateLimit({ scope: 'ip', bucket: 'auth' })`.
  - `POST /v1/inbound/:sourceSlug` (`InboundGatewayController.receiveWebhook`) — `@Public()` route decorated with `@UseGuards(RateLimitGuard)` and `@RateLimit({ scope: 'ip', bucket: 'inbound' })`.
  - Authenticated workspace routes (`EventsController`, `KestrelMcpModule`) continue to use `@UseGuards(ApiKeyGuard, RateLimitGuard)` without `@RateLimit(...)`, defaulting to `scope: 'workspace'` and `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX`.
- **Environment Configuration (`src/config/env.validation.ts`):**
  - `AUTH_RATE_LIMIT_WINDOW_MS`: `z.coerce.number().int().positive().default(60_000)`
  - `AUTH_RATE_LIMIT_MAX`: `z.coerce.number().int().positive().default(20)`
  - `INBOUND_RATE_LIMIT_WINDOW_MS`: `z.coerce.number().int().positive().default(60_000)`
  - `INBOUND_RATE_LIMIT_MAX`: `z.coerce.number().int().positive().default(600)`
  - `TRUST_PROXY`: `z.stringbool().default(false)` — When `true`, `main.ts` calls `app.set('trust proxy', 1)` so Express `req.ip` resolves the client IP from the leftmost trusted `X-Forwarded-For` hop; when `false`, `req.ip` uses the direct socket remote address and ignores spoofed `X-Forwarded-For` headers.
- **Response Headers & Error Codes:**
  - On all guarded requests (allowed or rejected), set:
    - `X-RateLimit-Limit: <maxRequests>`
    - `X-RateLimit-Remaining: <remaining>`
    - `X-RateLimit-Reset: <epochSeconds>`
  - When limit is exceeded (`allowed === false`):
    - Set `Retry-After: <seconds>` (`Math.max(1, Math.ceil(result.retryAfterMs / 1_000))`).
    - Throw `HttpException('Rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS)` (formatted by `HttpExceptionFilter` as RFC 9457 `application/problem+json` with `status: 429` and `type: 'https://errors.kestrelmq.dev/too-many-requests'`).

### 2. Database & Prisma Migrations
- **Schema Changes:** `None`
- **Migration Strategy:** `N/A`

### 3. Queue / Outbox / Async Contracts
- **Queue & Job Name:** `None` — Rate limiting executes synchronously against Redis via `RedisService.checkSlidingWindowRateLimit` (Lua `SLIDING_WINDOW_RATE_LIMIT_LUA`) prior to controller handler execution.
- **Redis Key Patterns:**
  - Workspace scope (unchanged): `ratelimit:workspace:<workspaceId>`
  - IP scope (new): `ratelimit:ip:<bucket>:<normalizedIp>` (e.g., `ratelimit:ip:auth:203.0.113.5`, `ratelimit:ip:inbound:203.0.113.5`)

---

## Behavioral Spec

1. **Decorator & Metadata Resolution:**
   - Define `@RateLimit(options: RateLimitOptions)` in `src/common/decorators/rate-limit.decorator.ts` using `SetMetadata(RATE_LIMIT_OPTIONS_KEY, options)`, where `RateLimitOptions` is `{ readonly scope: 'workspace' } | { readonly scope: 'ip'; readonly bucket: 'auth' | 'inbound' }`.
   - `RateLimitGuard` injects `RedisService`, `ConfigService<EnvConfig, true>`, and `Reflector` (`@Optional()` so existing direct unit-test instantiation remains backward-compatible, defaulting to workspace scope when `Reflector` is omitted or no metadata is present).
2. **Client IP Extraction & Normalization:**
   - For `scope: 'ip'`, `RateLimitGuard` resolves the client IP from `request.ip` (populated by Express according to `trust proxy`), falling back to `request.socket?.remoteAddress`.
   - Strip any IPv6-mapped IPv4 prefix (`::ffff:`) so `::ffff:127.0.0.1` and `127.0.0.1` share the same rate-limit bucket; fall back to `'unknown'` only if no socket address is present.
3. **Sliding-Window Enforcement:**
   - Select `(windowMs, maxRequests)` by bucket:
     - `'auth'` -> `AUTH_RATE_LIMIT_WINDOW_MS`, `AUTH_RATE_LIMIT_MAX`
     - `'inbound'` -> `INBOUND_RATE_LIMIT_WINDOW_MS`, `INBOUND_RATE_LIMIT_MAX`
     - `'workspace'` (default) -> `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX` (requires `request.workspaceId`, throwing `UnauthorizedException` if missing).
   - Call `RedisService.checkSlidingWindowRateLimit(rateLimitKey, maxRequests, windowMs)`.
   - Set `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` on `response`.
   - If `!result.allowed`, set `Retry-After` and throw `429 Too Many Requests`.
4. **Module Wiring:**
   - Register `RateLimitGuard` in `AuthModule` (`providers`) and `InboundModule` (`providers`), or export it from a shared module if appropriate, so NestJS DI resolves `RateLimitGuard` on `AuthController` and `InboundGatewayController`.
5. **Architectural Invariant Check (`specs/ARCHITECTURE.md`):**
   - **Outbox + BullMQ:** No synchronous external HTTP calls are added to controllers; inbound/auth flows remain unchanged after guard approval.
   - **SSRF Pinning:** Not applicable (no outbound HTTP requests introduced).
   - **RBAC & Multi-Tenancy:** Authenticated workspace routes retain `ApiKeyGuard` + `RateLimitGuard` (`ratelimit:workspace:<workspaceId>`) with zero regression; public routes use isolated `ratelimit:ip:<bucket>:<ip>` keys and never touch tenant state on `429`.
   - **Secret Masking:** Client IP and rate-limit keys contain no credentials or secrets; no sensitive fields are logged or returned in `429` Problem Details.

---

## Edge Cases

- **Proxy Header Spoofing:** When `TRUST_PROXY=false` (default), forged `X-Forwarded-For` headers MUST NOT bypass or alter the rate-limit IP key because Express `req.ip` ignores forwarded headers unless `trust proxy` is enabled.
- **IPv6 & IPv4-Mapped Addresses:** `::ffff:192.0.2.1` and `192.0.2.1` normalize to `192.0.2.1` so dual-stack clients cannot double their quota.
- **Independent Buckets:** Exhausting `ratelimit:ip:auth:<ip>` MUST NOT block `ratelimit:ip:inbound:<ip>` from the same IP, and vice versa; exhausting a public IP bucket MUST NOT affect authenticated `ratelimit:workspace:<workspaceId>` quotas.
- **Retry-After Floor:** When `retryAfterMs` is between `1` and `999` ms, `Retry-After` rounds up to at least `1` second (`Math.max(1, Math.ceil(retryAfterMs / 1_000))`).
- **Missing `workspaceId` in Workspace Scope:** Calling `RateLimitGuard` without `@RateLimit({ scope: 'ip', ... })` when `request.workspaceId` is undefined MUST still throw `UnauthorizedException`.
- **Invalid Env Values:** Non-positive or non-integer `AUTH_RATE_LIMIT_*` / `INBOUND_RATE_LIMIT_*` values MUST fail fast in `validateEnv`.

---

## Acceptance Criteria

- [ ] `src/config/env.validation.ts` validates and provides defaults for `AUTH_RATE_LIMIT_WINDOW_MS`, `AUTH_RATE_LIMIT_MAX`, `INBOUND_RATE_LIMIT_WINDOW_MS`, `INBOUND_RATE_LIMIT_MAX`, and `TRUST_PROXY` (documented in `.env.example`, with `main.ts` configuring `app.set('trust proxy', 1)` when `TRUST_PROXY=true`).
- [ ] `POST /v1/auth/register`, `POST /v1/auth/login`, and `POST /v1/inbound/:sourceSlug` enforce per-IP sliding-window rate limits via `RateLimitGuard` + `@RateLimit(...)` and return HTTP `429` (`application/problem+json`) with `X-RateLimit-*` and `Retry-After` headers when exceeded.
- [ ] Authenticated workspace routes (`EventsController`, `KestrelMcpModule`) keep existing `ratelimit:workspace:<workspaceId>` limits and `UnauthorizedException` guard behaviour without regression.
- [ ] Unit tests in `src/common/guards/rate-limit.guard.spec.ts` and `src/config/env.validation.spec.ts` cover workspace scope, `auth` & `inbound` IP scopes, IPv6-mapped IPv4 normalization, `Retry-After` / `X-RateLimit-*` headers, and env validation.
- [ ] Integration/E2E coverage verifies `429` + `Retry-After` on public auth/inbound routes and non-regression on workspace routes.
- [ ] All `kestrelmq` quality gates pass (`npm run typecheck && npm run lint && npm test && npm run build`) with zero `any` or `@ts-ignore`.
