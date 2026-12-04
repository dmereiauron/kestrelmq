# [KAN-XXX] <Concise Feature Title>

- **Ticket:** `KAN-XXX`
- **Status:** `Draft` | `Ready for Agent` | `In Progress` | `In Review` | `Done`
- **Priority:** `Highest` | `High` | `Medium` | `Low`
- **Branch:** `feat/KAN-XXX-<kebab-slug>`

---

## Target Repo

- **Primary Repository:** `kestrelmq` | `kestrelmq-cloud` | `kestrelmq-web`
- **Secondary Repository (if cross-repo):** `None` | `kestrelmq` | `kestrelmq-cloud` | `kestrelmq-web`
- **Target Modules / Files:**
  - `path/to/module-or-file.ts`
  - `path/to/module-or-file.spec.ts`

---

## Context & Problem Statement

<1-3 concise paragraphs describing why this change is needed, what user/system pain point or invariant gap it solves, and how it fits into the KestrelMQ architecture.>

---

## Contract & Changes

### 1. API / Route / CLI / UI Surface
- **Endpoints / Components / Commands:**
  - `<METHOD> /v1/...` — Auth guard (`JWT + WorkspaceGuard` | `ApiKey` | `InternalSecret`), required `@Roles(...)` (`OWNER` | `ADMIN` | `VIEWER`).
- **Request DTO / Input Schema:**
  - Explicit field names, types, validation constraints (`class-validator` / `Zod`), defaults, and bounds.
- **Response DTO / Error Codes:**
  - Success status & payload shape; RFC 9457 (`application/problem+json`) error statuses (`400`, `401`, `402`, `403`, `404`, `409`, `429`).

### 2. Database & Prisma Migrations
- **Schema Changes:** `None` — or exact `prisma/schema.prisma` models, columns, indexes, and foreign-key cascades.
- **Migration Strategy:** Backward-compatibility notes for rolling `migrate:deploy`.

### 3. Queue / Outbox / Async Contracts
- **Queue & Job Name:** `None` — or BullMQ queue name, deterministic `jobId` pattern, payload shape, retry/backoff policy, and Transactional Outbox / idempotency guarantees.

---

## Behavioral Spec

1. **Step-by-Step Execution Flow:**
   - Detail exact deterministic runtime behavior from entrypoint through persistence, queue dispatch, worker processing, and UI rendering.
2. **Architectural Invariant Check (`specs/ARCHITECTURE.md`):**
   - **Outbox + BullMQ:** Confirm zero synchronous external HTTP calls in API controllers and idempotent job processing.
   - **SSRF Pinning:** Confirm any dynamic/tenant URL passes through `SsrfGuard` + `PinnedHttpClient` with redirects disabled.
   - **RBAC & Multi-Tenancy:** Confirm every query scopes by `workspaceId` and enforces `WorkspaceRole`.
   - **Secret Masking:** Confirm no sensitive keys leak into logs, audit tables, or client responses.

---

## Edge Cases

- **Idempotency & Retries:** Duplicate requests, network timeouts, BullMQ re-delivery, or partial batch failures.
- **Multi-Tenant Boundaries:** Cross-workspace IDs (`404`/`403`), suspended workspaces (`402 WORKSPACE_SUSPENDED`), and `VIEWER` role write attempts (`403`).
- **Bounds & Malformed Input:** Empty sets, large payloads/pagination limits, invalid UUIDs/JSON, or unreachable Redis/upstream services.

---

## Acceptance Criteria

- [ ] <Testable functional requirement 1>
- [ ] <Testable functional requirement 2>
- [ ] <Security / multi-tenancy / SSRF / idempotency requirement>
- [ ] Unit tests (`.spec.ts`) and integration/E2E tests added or updated covering happy path and edge cases.
- [ ] All target repository quality gates pass (`typecheck`, `lint`, `test`, `build`) with zero `any` or `@ts-ignore`.
- [ ] Clean branch `feat/KAN-XXX-<kebab-slug>` and PR opened with `KAN-XXX` in the PR title and zero AI attribution footers.
