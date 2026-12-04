# [KAN-11] Global Search (Cmd + K) by Payload & Correlation ID

- **Ticket:** `KAN-11`
- **Status:** `Ready for Agent`
- **Priority:** `Medium`
- **Branch:** `feat/KAN-11-global-delivery-search`

---

## Target Repo

- **Primary Repository:** `kestrelmq`
- **Secondary Repository (if cross-repo):** `kestrelmq-web`
- **Target Modules / Files:**
  - Core: `src/modules/deliveries/dto/list-deliveries-query.dto.ts`, `src/modules/deliveries/deliveries.controller.ts`, `src/modules/deliveries/deliveries.service.ts`, `src/modules/deliveries/deliveries.service.spec.ts`.
  - Core: reuse `src/modules/deliveries/utils/delivery-cursor.util.ts`; add DTO validation tests beside the DTO.
  - Core: `prisma/schema.prisma`, new `prisma/migrations/<timestamp>_event_payload_search_gin/migration.sql`, `docs/SPEC.md`, `.agent/PROGRESS.md`.
  - Core: `src/common/interceptors/logging.interceptor.ts` and `src/common/interceptors/logging.interceptor.spec.ts` for search-term redaction.
  - SDK (in Core): `sdk/src/types.ts`, `sdk/src/client.ts`, `sdk/src/client.spec.ts`, `sdk/README.md`.
  - Integration: `test/kestrelmq.e2e-spec.ts`, reusing `test/helpers/e2e-harness.ts`.
  - Web: `apps/dashboard/src/components/dashboard/global-search-dialog.tsx` (new), `apps/dashboard/src/app/dashboard/layout.tsx`, `apps/dashboard/src/app/dashboard/deliveries/page.tsx`.
  - Web: `apps/dashboard/src/lib/queries/keys.ts`, `apps/dashboard/src/lib/queries/deliveries.ts`, `packages/api-client/src/index.ts` (SDK exports and demo transport/fixtures).
  - Web SDK dependency integration: `apps/dashboard/package.json`, `packages/api-client/package.json`, `package-lock.json` only as required to consume the updated SDK.
  - Reuse `apps/dashboard/src/components/dashboard/delivery-inspector.tsx` and `packages/ui/src/components/ui/dialog.tsx`; no replacement inspector or command-palette dependency.

---

## Context & Problem Statement

Operators need to find deliveries from any dashboard screen using an event name, status, correlation identifier, or payload key, then inspect their attempts. Today Core lists deliveries with exact `eventName`, `status`, and `integrationId` filters and keyset pagination. The dashboard inspector is driven only by local component state, so a search result cannot deep-link to it.

Extend the existing delivery-list endpoint with one optional search term and reuse its metadata response, pagination, SDK, and inspector. In this ticket, correlation identifiers mean the existing event `idempotencyKey`, event UUID, and delivery UUID; there is no `correlationId` column or ingestion-contract change. Payload search means exact top-level JSON object key existence. Nested-path queries, payload-value search, arbitrary JSONPath, fuzzy ranking, and searching resources other than deliveries are outside this ticket.

---

## Contract & Changes

### 1. API / Route / CLI / UI Surface

- **Endpoints / Components / Commands:**
  - Extend `GET /v1/deliveries` with optional `q`; do not introduce a separate search endpoint.
  - Preserve `JwtOrApiKeyGuard` and `@Roles(OWNER, ADMIN, VIEWER)`. For JWTs, the existing guard delegates membership/workspace checks to `RolesGuard`; this repository has no need for an invented `WorkspaceGuard`. API keys remain scoped to their authenticated workspace.
  - Add a global search dialog mounted once in the dashboard layout, available on every dashboard page via a visible Search button and `Meta+K` / `Ctrl+K`.
  - Selecting a result navigates to `/dashboard/deliveries?deliveryId=<UUID>` and opens the existing `DeliveryInspector`, even when the delivery is absent from the currently displayed list page.
- **Request DTO / Input Schema:**
  - `q?: string`: trim with `class-transformer`; validate with `class-validator` as a string of 1–255 characters after trimming. Missing `q` preserves current behavior; supplied empty/whitespace-only, repeated/array, or overlong terms return `400`. Treat the entire term literally, with no token/operator syntax.
  - Keep `limit` (default 20, range 1–100), `cursor` (existing Base64URL timestamp/UUID, max 512), `status`, `eventName`, `integrationId`, and authenticated workspace selection unchanged.
  - The search predicate is an OR across: case-insensitive literal substring of `Event.eventName`; case-sensitive exact `Event.idempotencyKey`; exact event UUID or delivery UUID when the term parses as a UUID; case-insensitive exact lifecycle status; and case-sensitive exact top-level object key in `Event.payload`.
  - All eight statuses are supported: `PENDING`, `SCHEDULED`, `RETRYING`, `PROCESSING`, `DELIVERED`, `FAILED`, `CANCELED`, `PAUSED`.
  - Explicit filters, authenticated workspace predicates, search OR, and cursor boundary combine with AND. `%`, `_`, backslashes, quotes, and SQL-looking strings remain literal search text. Never cast an arbitrary term to UUID or interpolate it into SQL identifiers, JSONPath, or SQL text.
- **Response DTO / Error Codes:**
  - Preserve `200 { data: DeliveryListItem[], nextCursor: string | null, hasMore: boolean }`, sorted by delivery `createdAt DESC, id DESC`. An event with multiple deliveries returns one row per matching delivery; events with no deliveries return no results.
  - Retain the existing list metadata projection. Do not include raw payloads, recipient data, idempotency keys, credentials, attempt bodies, or match snippets in search results.
  - Existing RFC 9457 errors remain: `400` invalid query/cursor/workspace input, `401` invalid authentication, `403` unauthorized workspace, `402 WORKSPACE_SUSPENDED` where enforced by API-key authentication. Detail deep links use the existing scoped `GET /v1/deliveries/:id`, including `404` for missing or foreign deliveries.
  - Extend SDK `ListDeliveriesParams` with `q?: string` and forward it through `KestrelClient.#listDeliveries`; preserve exports and existing callers. Add it to dashboard filters/query keys and SDK calls. Do not send credentials or tenant URLs as search inputs automatically.
  - Update the Web demo transport to implement the same matching rules for `q`; retain demo idempotency metadata internally for seeded and newly ingested events without adding it to public list/detail responses. Preserve existing no-`q` behavior.

### 2. Database & Prisma Migrations

- **Schema Changes:** Add `@@index([payload(ops: JsonbOps)], type: Gin, map: "events_payload_search_gin_idx")` to `Event`. No new tables, columns, extensions, or enums.
- **Migration Strategy:** Commit versioned SQL equivalent to `CREATE INDEX "events_payload_search_gin_idx" ON "events" USING GIN ("payload" jsonb_ops);`, regenerate the Prisma client with `npm run prisma:generate`, and document the index in `docs/SPEC.md`. Use `jsonb_ops`, since `jsonb_path_ops` does not support key-existence searches.
- Run the migration as the existing isolated pre-deploy migration job, never on API/worker startup. It is additive and compatible with old application versions. Standard index creation can block writes during construction: record migration timing on a representative database and schedule deployment accordingly; do not claim lock-free deployment.

### 3. Queue / Outbox / Async Contracts

- **Queue & Job Name:** `None`. Search and inspector navigation are read-only. Preserve ingestion transactions/outbox, deterministic delivery job IDs, retry classification, and idempotent workers without modifying them.

---

## Behavioral Spec

1. **Step-by-Step Execution Flow:**
   - Authenticate and resolve workspace exactly as the current delivery-list endpoint does, then validate the query DTO.
   - Keep the existing no-`q` path. For search, evaluate the complete predicate in PostgreSQL before pagination; never fetch an arbitrary first page and filter it in memory.
   - Where Prisma cannot express JSONB key existence, use typed parameterized `Prisma.sql` / `$queryRaw` with explicit `deliveries.workspace_id` and `events.workspace_id` predicates. Use `jsonb_typeof(events.payload) = 'object' AND events.payload ? <bound term>` for the payload branch. Null/scalar/array payloads cannot match a key; null-valued object properties can.
   - Reuse the cursor codec and `limit + 1` approach. Parenthesize search OR independently from the cursor OR. If selecting IDs then hydrating via Prisma, scope hydration to the same workspace, preserve SQL ordering, and paginate from actual returned rows. Keep the response projection unchanged.
   - Do not add a count query, OFFSET pagination, external search service, or background indexer. Verify the migration's operator class/catalog definition and an index-eligible key predicate with PostgreSQL EXPLAIN; do not force a tiny-fixture planner to use the GIN index or claim that GIN accelerates event-name substring searches.
   - Open the dialog with focus in its labeled input. Debounce nonempty input by 250 ms, request at most 20 results initially, and offer Load more using the existing cursor when `hasMore` is true. Show guidance for empty input rather than issuing an unfiltered list request.
   - Use the existing scope-aware query infrastructure and `@kestrelmq/api-client` auth/error handling. Search is a GET and follows the current SDK transport (direct Core origin with existing cookie/cloud-session handling); the existing BFF also forwards GET query strings unchanged. No new browser mutations or auth transport redesign is required.
   - Include `q`, cursor, workspace ID, and demo/live mode in cache keys. Do not use previous results as placeholder data for a changed term or workspace. Reset result/cursor/selection state on term or scope changes, and ensure late responses cannot display/select results belonging to a previous scope. Disable requests without a resolved workspace or while closed; show loading, no-results, and normalized Problem Details/retry states.
   - Results show event name, delivery status, delivery ID, and creation time. Support Arrow keys, Enter, Escape, normal Tab navigation, focus trapping, and focus restoration using the shared dialog primitives. Provide accessible labels and an announced results/loading state. Remove shortcut listeners on unmount and avoid registering duplicates; do not activate during IME composition.
   - Close the dialog on selection and navigate using only the encoded delivery UUID. On the deliveries page, validate `deliveryId`, open the inspector independently of list filters, and synchronize close/back/forward with the URL while preserving unrelated query parameters. Invalid UUIDs produce no detail request; missing/foreign IDs show the existing error UI. Clear the selected inspector on workspace or demo/live changes so a persisted layout cannot show stale tenant details.
   - Keep raw `q` out of application logs on success and failure: redact it both in `LoggingInterceptor`'s structured query object and in the logged URL query string for this endpoint. Do not echo it in new diagnostic messages or validation error instances. The dashboard route URL contains only the delivery UUID, never the term. Do not introduce search-history persistence.
2. **Architectural Invariant Check (`specs/ARCHITECTURE.md`):**
   - **Outbox + BullMQ:** No state mutation, queue dispatch, or synchronous external HTTP delivery in Core request handlers.
   - **SSRF Pinning:** Search text is never fetched or treated as a destination; existing tenant URL execution remains behind `SsrfGuard` + `PinnedHttpClient` with redirects disabled.
   - **RBAC & Multi-Tenancy:** Every search selection/hydration query filters authenticated `workspaceId`, including both sides of any raw SQL join. `VIEWER` can search/read; no new write permission is granted. Never trust a cursor, URL ID, or query parameter as proof of ownership.
   - **Secret Masking:** Search only key existence in payloads, never secret values. Return metadata only and reuse the masked detail endpoint. Preserve existing masking and redact raw search terms from application logging.

---

## Edge Cases

- **Idempotency & Retries:** Repeating a search has no writes or enqueue side effects. Matching one delivery through multiple OR branches returns it once. Read failures show retry UI without stale selection. Search does not depend on Redis queue availability.
- **Multi-Tenant Boundaries:** Identical terms, event names, and idempotency keys in two workspaces remain isolated; foreign cursors cannot escape workspace predicates. Workspace changes and demo toggles clear results/inspector state. Preserve current suspension policy: API-key reads may return `402`; JWT read behavior remains as currently implemented, with existing suspension banners and unchanged replay/cancel guards.
- **Bounds & Malformed Input:** Test omitted/blank/overlong/non-string `q`, all statuses, invalid cursor, malformed UUID-like text, SQL injection strings, `%`/`_`/backslashes, case behavior, Unicode, nullable idempotency keys, missing/null payload keys, scalar/array payloads, duplicate timestamps, and multiple deliveries for one event. A dotted key is a literal top-level key, not a nested path.
- **Retention & Concurrent Updates:** A selected result may disappear before inspection (`404`). Status changes can alter membership between pages; preserve normal keyset semantics rather than promising snapshot consistency. Do not resurrect retained-away data or index external storage.
- **SDK Delivery:** Web currently imports registry `@kestrelmq/sdk@^0.2.0` from both dashboard and API-client packages. Validate Web against the updated locally built sibling SDK, then use the normal SDK release/dependency workflow for a reproducible deployed dependency. Do not claim a Web build against stale registry types verifies the new parameter; record any release dependency in the implementation PR. Do not commit machine-specific absolute paths or generated node_modules changes.

---

## Acceptance Criteria

- [ ] Versioned migration adds `events_payload_search_gin_idx` on `events.payload` using GIN `jsonb_ops`; Prisma validates/generates, migration applies against PostgreSQL with existing events, and index catalog/EXPLAIN checks confirm key-existence support. Migration write-lock implications are documented.
- [ ] `GET /v1/deliveries?q=...` matches literal event-name substrings, exact idempotency keys, exact event/delivery UUIDs, all statuses, and exact top-level payload keys according to the specified case rules; missing `q` preserves existing API results and response shape.
- [ ] Search/filter/cursor combinations paginate in `createdAt DESC, id DESC` order without duplicate rows at equal timestamps; all predicates run before limiting. Invalid query/cursor input returns RFC 9457 `400`.
- [ ] Unit tests cover DTO validation, OR/AND composition, parameter binding, projection, cursor behavior, and redaction in both success/error application logs. SDK tests verify encoded `q` forwarding and compatibility when omitted.
- [ ] PostgreSQL-backed E2E tests verify each search branch, literal wildcard/SQL-looking text, object versus array/null keys, a fan-out event, equal timestamps across pages, JWT `OWNER`/`ADMIN`/`VIEWER` reads, unauthorized access, API-key suspension, and cross-workspace search/detail rejection. Search never writes or queues jobs.
- [ ] SDK, API-client demo transport/fixtures, dashboard filters, and query keys carry the new contract. Web is validated against the updated SDK; required release/dependency ordering is recorded.
- [ ] From every dashboard page, Search button, Cmd+K, and Ctrl+K open the shared accessible dialog; debounce, keyboard selection, loading/empty/error/retry, and Load more work. Closing the dialog stops new search requests. Workspace/demo changes and late responses never expose stale results.
- [ ] Selecting a search result opens the existing inspector through `?deliveryId=<UUID>` regardless of current list page/filters; reload, close, browser back/forward, invalid IDs, deleted/foreign IDs, and workspace/demo switches behave as specified.
- [ ] Record a browser smoke check for the palette/inspector flow and a focused automated test or dependency-free assert-based check for any extracted search/URL-state logic. Web currently has no `test` script; do not claim a nonexistent test gate passed or add a general test framework solely for this ticket.
- [ ] Core gates pass: `npm run prisma:validate`, `npm run prisma:generate`, `npm run typecheck`, `npm test`, `npm --prefix sdk test`, `npm run test:e2e`, `npm run build`. Web gates pass: `npm run typecheck`, `npm run lint`, `npm run build`. Core has no lint script; no `any`, `@ts-ignore`, or `@ts-nocheck` is introduced.
- [ ] Update Core `docs/SPEC.md` and `.agent/PROGRESS.md`; keep this spec mirrored under Core `specs/features/`. Clean implementation branches/PRs reference `KAN-11` with Conventional Commits and zero AI attribution footers; Core migration/API/SDK deployment precedes the consuming Web rollout.

## Implementation verification (2026-12-04)

- Preserved actual suspension policy: Core `ApiKeyGuard` does not gate delivery-list reads on suspension; both JWT and API-key search reads remain available, while ingestion keeps 402 enforcement. E2E covers the existing behavior rather than adding a new read restriction.
- Migration applied to existing fixture events plus 50,000 synthetic events with 1KB payload padding in an isolated PostgreSQL schema: 196.66 ms on this developer machine. Catalog confirms `jsonb_ops`; EXPLAIN chooses the GIN index for a selective object-key predicate without planner overrides. Production-sized timing and scheduling remain deployment work because CREATE INDEX blocks writes.
- SDK version 0.3.0 is prepared for the existing manual publish workflow. Web consumes `^0.3.0`; its lock checksum comes from the locally packed release tarball. Publish that exact package before Web CI/merge/deployment; registry 0.2.0 does not validate `q`. Local Web gates run against the built 0.3.0 tarball, with no committed local paths.
