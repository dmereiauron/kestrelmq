# KestrelMQ Architecture & Core Invariants

This document is the **single source of truth** for architectural invariants across the entire KestrelMQ multi-repo workspace. Every human engineer and autonomous coding agent (Antigravity and Claude Code) **MUST** read and enforce these invariants before planning or modifying code in any repository.

---

## 1. Repository Topology & Tech Stacks

| Repository | Path | Responsibility | Stack & Tooling |
| :--- | :--- | :--- | :--- |
| **`kestrelmq`** | `./kestrelmq` | Self-hosted multi-tenant notification orchestration & guaranteed webhook delivery data plane + `@kestrelmq/sdk` | Node.js 26 LTS, TypeScript 6.0 (`"type": "module"`, `NodeNext`), NestJS 12, PostgreSQL 18 + Prisma 7 (`@prisma/adapter-pg`), Redis 8.2 + BullMQ 6, Vitest 5 + Testcontainers (`npm`) |
| **`kestrelmq-cloud`** | `./kestrelmq-cloud` | Multi-tenant SaaS Control Plane, tenant lifecycle, usage metering & Polar.sh billing | Node.js 22 LTS, TypeScript 5.9, NestJS 11, PostgreSQL + Prisma 6, Redis + BullMQ 5 (`UsageOutbox`), `@polar-sh/sdk` (`0.x`), Jest 29 (`pnpm@10.29.3`) |
| **`kestrelmq-web`** | `./kestrelmq-web` | Marketing site, Fumadocs documentation (`apps/web`), Control Plane Dashboard & BFF proxy (`apps/dashboard`), shared UI & API client packages | npm workspaces + Turborepo, Next.js 16.4 (App Router, React 19.3, Turbopack), Tailwind CSS v4, `@kestrelmq/ui` (Base UI), `@kestrelmq/api-client` (RFC 9457) (`npm`) |

---

## 2. Core Non-Negotiable Invariants

### 2.1. Transactional Outbox + BullMQ (Process Separation & Idempotency)
- **Strict API / Worker Decoupling (`kestrelmq`):** HTTP request handlers and controllers (`src/main.ts`) MUST NEVER perform synchronous outbound HTTP calls to external notification or webhook targets. Ingestion endpoints persist `events` and `deliveries` atomically inside a PostgreSQL ACID transaction, enqueue BullMQ jobs, and return immediately (`202 Accepted` / `200 OK`). All external delivery execution happens asynchronously in `src/worker.ts`.
- **Transactional Outbox (`kestrelmq-cloud` & Cross-Service Side Effects):** Any state mutation that triggers asynchronous queue work, usage metering, retention sync, or billing webhooks MUST persist an outbox/dedupe record inside the **same database transaction** as the domain state change (e.g., `UsageOutbox` with `OutboxStatus.PENDING` and Polar webhook dedupe records).
  - Post-commit BullMQ dispatch MUST be best-effort with a bounded timeout (`OUTBOX_ENQUEUE_TIMEOUT_MS`) so unreachable Redis never hangs HTTP transactions.
  - A periodic background sweeper (`OUTBOX_SWEEP_INTERVAL_MS`) flushes `PENDING` rows in deterministic order.
  - Every BullMQ job MUST carry a deterministic, stable `jobId`, and every worker/processor MUST be **idempotent** under at-least-once delivery.
- **Retry Classification & DLQ:** Transient failures (`429`, `5xx`, network/DNS timeouts) retry via BullMQ exponential backoff with jitter. Terminal client/policy errors (`400`, `401`, `403`, `404`, `SsrfViolationError`, fatal template errors) mark the delivery `FAILED` immediately without wasting retries. Exhausted retries transition to Dead Letter Queue (`FAILED`) and respect circuit-breaker thresholds.

### 2.2. DNS-Level SSRF Pinning (`SsrfGuard` + `PinnedHttpClient`)
- **Mandatory Guard on All Untrusted / Tenant URLs:** Every outbound HTTP request to a user- or workspace-configurable URL (webhook integrations, inbound source `target_url`, workspace `alert_webhook_url`, or connection test endpoints) MUST pass through `SsrfGuard.resolveAndValidate(url, workspaceId)` and execute via `PinnedHttpClient` (`createPinnedLookup`).
- **URL & IP Blocklist Enforcement:**
  - Reject any scheme other than `http:` or `https:`, any embedded URL credentials (`user:pass@host`), and empty hostnames.
  - Reject cross-workspace sandbox sink targets (`CROSS_WORKSPACE_SANDBOX`); only the owning workspace's exact `/v1/sandbox/sink/<workspaceId>` URL on `PUBLIC_API_URL` may use the sandbox exemption.
  - Block all private, loopback, link-local, CGNAT, benchmarking, multicast, and reserved IP ranges across IPv4 (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`) and IPv6 (`::/96`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`, plus embedded IPv4 validation for `::ffff:0:0/96`, NAT64 `64:ff9b::/96`, and 6to4 `2002::/16`).
- **Socket-Level DNS Pinning & Redirect Prohibition:**
  - Pre-validated IP addresses MUST be pinned directly onto the socket `lookup` function (`createPinnedLookup`) while keeping the original hostname for HTTP `Host` and TLS SNI (`servername`) certificate verification.
  - **Redirects (`3xx`) MUST NEVER be followed** on outbound webhook/alert requests (`PinnedHttpClient`), preventing DNS rebinding and open-redirect SSRF bypasses.

### 2.3. Multi-Tenant Isolation & RBAC Role Scoping
- **Mandatory `workspaceId` Scoping (Zero IDOR):** Every database query (`findUnique`/`findFirst`/`findMany`/`updateMany`/`deleteMany`), Redis key, and queue action on tenant resources MUST explicitly filter by the authenticated `workspaceId`. Never look up or mutate a resource by primary `id` alone without verifying `workspaceId` ownership.
- **Role Hierarchy (`WorkspaceRole`: `OWNER` > `ADMIN` > `VIEWER`):**
  - `VIEWER`: Read-only access to workspace dashboards, events, delivery logs, schemas, rules, and masked integration metadata. Must be rejected (`403 Forbidden`) on all state-mutating endpoints.
  - `ADMIN`: Full operational write access within the workspace (integrations, templates, routing rules, event schemas, API keys, inbound sources, pause/resume, manual/bulk DLQ replay).
  - `OWNER`: Workspace-level administrative & financial authority, including billing checkout/portal (`kestrelmq-cloud`), member role management, and destructive workspace operations.
- **Auth Plane Separation:**
  - Tenant Control Plane routes require validated JWT session + `WorkspaceGuard` + `@Roles(...)`.
  - High-throughput Ingestion routes (`/v1/events`) authenticate via SHA-256 hashed workspace API keys (`kmq_live_...`) and enforce workspace suspension (`402 WORKSPACE_SUSPENDED`) and sliding-window rate limits (`429`).
  - Internal Cloud <-> Core routes (`/internal/*`) authenticate strictly via constant-time shared secret headers (`x-cloud-secret` / internal admin key) and are never accessible to tenant tokens.

### 2.4. Prisma Schema & Migration Discipline
- **Spec-First Schema Changes:** Never add undocumented tables, columns, enums, or indexes not specified in `docs/SPEC.md` or an approved `specs/features/KAN-XXX-<slug>.md` specification.
- **Deterministic Migrations:** Every `prisma/schema.prisma` modification MUST include:
  1. A versioned SQL migration under `prisma/migrations/<timestamp>_<descriptive_name>/migration.sql` (never rely on `prisma db push` for committed work).
  2. Regenerated Prisma client types (`npm run prisma:generate` in `kestrelmq`; `pnpm prisma:generate` in `kestrelmq-cloud`).
- **Zero-Downtime & Pre-Deploy Execution:** Production runtime containers (`kestrelmq` and `kestrelmq-cloud`) intentionally do **not** run migrations on container startup. Migrations run as an isolated one-off pre-deploy job (`migrate:deploy`), so schema changes must remain backward-compatible with rolling deployments (expand-and-contract for destructive column changes).

### 2.5. Type Safety, Secret Hygiene & Clean Git Commits (No AI Footers)
- **Strict TypeScript:** `any`, `@ts-ignore`, and `@ts-nocheck` are strictly forbidden across all 3 repositories. Enforce `Zod` for environment/config schemas, `class-validator` / `Ajv` for request DTOs & event schemas, and RFC 9457 (`application/problem+json`) error responses.
- **Cryptographic & Log Hygiene:** Encrypt third-party credentials at rest with `AES-256-GCM`. Recursively mask sensitive keys (`password`, `apiKey`, `credentials`, `token`, `secret`, `privateKey`) in structured logs, error details, and API responses. Never commit secrets or `.env` files.
- **No AI Commit or PR Footers (Hard Rule):**
  - Format commits using clean Conventional Commits referencing the Jira issue key: `<type>(KAN-XXX): <imperative summary>` (e.g., `feat(KAN-10): implement bulk DLQ replay endpoint and dashboard action`).
  - **NEVER** append `Co-Authored-By:` trailers for AI assistants (Claude, Antigravity, Gemini, Copilot, etc.), `Generated with Claude Code` / `Generated by Antigravity` lines, emoji robot badges, or AI attribution footers in commit messages, pull request descriptions, Jira comments, or code comments.
