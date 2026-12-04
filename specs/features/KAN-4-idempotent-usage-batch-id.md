# [KAN-4] Idempotent batchId in UsageReporterService

- **Ticket:** `KAN-4`
- **Status:** `Ready for Agent`
- **Priority:** `High`
- **Branch:** `feat/KAN-4-idempotent-usage-batch-id`

---

## Target Repo

- **Primary Repository:** `kestrelmq`
- **Secondary Repository (if cross-repo):** `kestrelmq-cloud` (compatibility verification only, no code change expected)
- **Target Modules / Files:**
  - `src/modules/usage-reporter/usage-reporter.service.ts`
  - `src/modules/usage-reporter/usage-reporter.service.spec.ts`
  - `test/usage-reporter.e2e-spec.ts` (new; Lua scripts against real Redis)
  - `docs/SPEC.md` ("Usage reporting" bullet)

---

## Context & Problem Statement

`UsageReporterService` drains `usage:pending:*` counters, builds a payload with `batchId: randomUUID()`, and on any failure merges the counts back into the counters. The next flush sends them under a **new** `batchId`.

If Cloud committed the batch but the response was lost (timeout, 502 from a proxy), Cloud cannot recognise the retry and counts the deliveries again, which can double-bill PRO overage or suspend a FREE workspace early.

Cloud already deduplicates correctly: `UsageService.ingestBatch` writes `ProcessedUsageBatch(batchId)` in the same transaction as the counters, and returns `200 { ok: true, deduplicated: true }` for a repeat. Core only has to resend the same batch.

---

## Contract & Changes

### 1. API Surface
- `POST /internal/usage/deliveries` (Cloud, `x-cloud-secret`): **unchanged**. Body stays `{ batchId, timestamp, deliveries: [{ coreWorkspaceId, count }] }`.
- A retry MUST carry the same `batchId`, `timestamp` and `deliveries` as the first attempt.

### 2. Database & Prisma Migrations
- **Schema Changes:** `None` in either repository.

### 3. Queue / Outbox / Async Contracts
- **Queue:** `None` (existing 60 s timer in the worker).
- **New Redis key** `usage:inflight`: JSON of the one unacknowledged `UsageBatchPayload`, no TTL.
- **Claim (one Lua script, atomic):**
  1. If `usage:inflight` exists, return it, flagged as a replay.
  2. Otherwise drain up to `USAGE_MAX_WORKSPACES_PER_BATCH` counters, store `{ batchId, timestamp, deliveries }` in `usage:inflight`, and return it. `batchId` and `timestamp` are passed in from Node as arguments.
  3. If nothing is pending, store nothing and return nothing.
- **Acknowledge (one Lua script):** delete `usage:inflight` only if its `batchId` equals the acknowledged one.
- **Count cap:** Cloud rejects `count > 100_000_000`. Claim takes at most that per workspace and leaves the remainder pending (workspace stays in `usage:pending:index`).

---

## Behavioral Spec

1. `flush()` claims a batch and POSTs it.
2. HTTP `200` or `201`: acknowledge. Only then can a new `batchId` be created.
3. Anything else (timeout, network error, other status including other 2xx, 4xx, 5xx): leave `usage:inflight` untouched, count the batch as failed, stop this flush. The next tick resends the stored payload.
4. Counts recorded meanwhile accumulate in `usage:pending:*` and are **not** merged into the in-flight batch. `#requeue` is removed.
5. After a successful replay the loop continues to pending counters. It stops after a newly created batch smaller than the workspace limit, when nothing is left, or at `MAX_BATCHES_PER_FLUSH`.
6. Restart or shutdown with an unacknowledged batch: it stays in Redis and the next worker flush sends it.
7. **Invariant check (`specs/ARCHITECTURE.md`):**
   - Outbound HTTP stays in the worker process; delivery of a batch is at-least-once with a stable id and an idempotent receiver.
   - SSRF: `CLOUD_USAGE_WEBHOOK_URL` is operator configuration, not tenant input; no change.
   - Tenancy/RBAC: no tenant-facing surface; counters remain keyed by `coreWorkspaceId`.
   - Secrets: `x-cloud-secret` is never stored in Redis or logged.

---

## Edge Cases

- **Cloud committed, response lost:** replay returns `200 deduplicated`; Core acknowledges.
- **Several worker replicas:** all see the same in-flight batch and may send it concurrently; Cloud's unique `batchId` makes this safe. Compare-and-delete stops a late acknowledgement from removing a newer batch.
- **Acknowledge fails (Redis down):** the batch is resent and deduplicated.
- **Claim reply lost after the script ran:** the batch is already stored and is picked up next tick.
- **Persistent rejection (wrong secret, 4xx):** the batch is retried until the operator fixes it. Later usage accumulates behind it. Log batch id and status on each failure.
- **Unparseable `usage:inflight`:** rename to `usage:inflight:corrupt:<timestamp>`, log an error, continue. Never delete it silently.
- **Redis durability:** relies on persistence (`--appendonly yes` in the shipped compose files).
- **Rolling deploy / rollback:** old workers ignore `usage:inflight`. After a rollback, a stored batch is not sent until the new version runs again.
- **Month boundary (existing behaviour, out of scope):** Cloud assigns the period by receipt time, so a batch delayed across months counts in the later month.
- **Dedupe retention:** `ProcessedUsageBatch` rows are currently never pruned. Any future pruning must keep them longer than the longest expected outage.

---

## Acceptance Criteria

- [ ] Unit tests: after a timeout, a network error and a `502`, the retry sends a byte-identical body (same `batchId`, `timestamp`, `deliveries`).
- [ ] A new `batchId` is generated only after the previous batch got HTTP `200`/`201`.
- [ ] Deliveries recorded during an outage are sent in a later batch, with none lost or counted twice.
- [ ] A new service instance on the same Redis resends the unacknowledged batch.
- [ ] A stale acknowledgement does not delete a different in-flight batch.
- [ ] Per-workspace counts above `100_000_000` are split across batches without loss.
- [ ] Redis E2E test covers the claim and acknowledge scripts.
- [ ] Verified that `kestrelmq-cloud` returns `200 { deduplicated: true }` for a repeated `batchId` (existing `usage.service.spec.ts`).
- [ ] `docs/SPEC.md` describes the replay behaviour.
- [ ] `npm run typecheck && npm test && npm run test:e2e && npm run build` pass with no `any` or `@ts-ignore`.
- [ ] Branch `feat/KAN-4-idempotent-usage-batch-id`, PR title containing `KAN-4`, no AI attribution.
