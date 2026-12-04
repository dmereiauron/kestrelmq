# [KAN-9] Payload Transformations & JSON Content Filters in Routing Rules

- **Ticket:** `KAN-9`
- **Status:** `Ready for Agent`
- **Priority:** `Medium`
- **Branch:** `feat/KAN-9-payload-transforms-json-filters`

---

## Target Repo

- **Primary Repository:** `kestrelmq`
- **Secondary Repository (if cross-repo):** `kestrelmq-web`
- **Target Modules / Files:**
  - **`kestrelmq`:**
    - `prisma/schema.prisma`
    - `prisma/migrations/<timestamp>_add_rule_condition_and_payload_transform/migration.sql` *(new)*
    - `src/modules/rules/dto/create-rule.dto.ts`
    - `src/modules/rules/dto/update-rule.dto.ts`
    - `src/modules/rules/utils/json-logic.util.ts`
    - `src/modules/rules/utils/json-logic.util.spec.ts` *(new)*
    - `src/modules/rules/rules.module.ts`
    - `src/modules/rules/rules.service.ts`
    - `src/modules/rules/rules.service.spec.ts`
    - `src/modules/events/ingestion.service.ts`
    - `src/modules/events/ingestion.service.spec.ts`
    - `src/modules/events/bulk-events.service.ts`
    - `src/modules/events/bulk-events.service.spec.ts`
    - `src/modules/templates/templates.service.ts`
    - `src/modules/templates/templates.service.spec.ts`
    - `src/modules/worker/delivery.processor.ts`
    - `src/modules/worker/delivery.processor.spec.ts`
    - `src/modules/deliveries/deliveries.service.ts`
    - `src/modules/mcp/resources/workspace.resources.ts`
    - `src/modules/mcp/resources/workspace.resources.spec.ts`
    - `test/kestrelmq.e2e-spec.ts`
    - `docs/SPEC.md`
  - **`kestrelmq-web`:**
    - `packages/api-client/src/index.ts`
    - `apps/dashboard/src/app/dashboard/rules/page.tsx`

---

## Context & Problem Statement

KestrelMQ already includes a sandboxed JsonLogic evaluator (`src/modules/rules/utils/json-logic.util.ts`) and `RulesService.evaluateRules(...)`, as well as a Handlebars rendering engine (`TemplatesService`). However, two end-to-end gaps prevent tenants from filtering high-volume event streams by JSON payload content and reshaping outbound webhook/chat payloads directly on routing rules:

1. **Unpersisted & Unwired JSON Content Filters:** `RoutingRule` (`routing_rules`) has no `condition` column in PostgreSQL, `CreateRuleDto` / `UpdateRuleDto` do not accept filter expressions, and `IngestionService.ingestEvent` and `BulkEventsService` construct `EvaluableMatchedRule` objects without passing `rule.condition`. Every event matching `eventName` unconditionally creates a `Delivery` row and BullMQ job even when tenants only want rules triggered for specific payload predicates (e.g., `payload.amount >= 500` or `payload.tier in ["PRO", "ENTERPRISE"]`).
2. **Outbound Payload Transformation & JSON Escaping Gaps:** Connecting a `CUSTOM_WEBHOOK` integration to Slack Incoming Webhooks (`https://hooks.slack.com/services/...`), direct Telegram Bot API endpoints, or third-party webhooks requires reshaping the outbound JSON body, while `TELEGRAM_BOT` rules without a standalone `Template` require `payload.text`. Today, `RoutingRule` has no inline `payloadTransform` field, `TemplatesService` only exposes top-level `payload` properties (not `{{payload.*}}`, `{{recipient.*}}`, `{{event}}`, or `{{eventId}}`), standard Handlebars HTML-escaping corrupts JSON strings (`&quot;`, `&amp;`, unescaped newlines/backslashes), and missing unquoted variables or absent fallback helpers (`{{default ...}}`, `{{json ...}}`) can produce invalid JSON.

This specification adds persisted JsonLogic `condition` filtering and inline Handlebars/JSON `payloadTransform` support to `RoutingRule` in `kestrelmq`, hardens JSON-safe variable interpolation and missing-field fallbacks in `TemplatesService` + `DeliveryProcessor`, and updates `@kestrelmq/api-client` and the Dashboard Routing Rules UI (`kestrelmq-web`) with a condition builder, raw JsonLogic editor, and Slack/Telegram/JSON transform presets.

---

## Contract & Changes

### 1. API / Route / CLI / UI Surface

- **Core Control Plane Endpoints (`kestrelmq` — `JwtAuthGuard + RolesGuard`):**
  - `POST /v1/rules` — `@Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)`
  - `GET /v1/rules` — `@Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.VIEWER)`
  - `PATCH /v1/rules/:id` — `@Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)`
  - `DELETE /v1/rules/:id` — `@Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)`
- **Request DTOs (`CreateRuleDto` & `UpdateRuleDto`):**
  - `condition?: Record<string, unknown> | null`
    - Optional JsonLogic AST object evaluated against `{ event, payload, recipient }`.
    - `null` (or `{}`) clears/disables content filtering so all events matching `eventName` pass.
    - Must be a non-array plain JSON object (`@IsOptional()`, validated via `validateJsonLogicCondition`), max serialized size `16_384` bytes, max AST depth `32`, max AST operator nodes `128`.
    - Operator keys must belong to the explicit safe JsonLogic operator allowlist (`==`, `===`, `!=`, `!==`, `>`, `>=`, `<`, `<=`, `!`, `!!`, `and`, `or`, `if`, `?:`, `var`, `missing`, `missing_some`, `in`, `cat`, `substr`, `+`, `-`, `*`, `/`, `%`, `min`, `max`), and variable paths must never contain `__proto__`, `constructor`, or `prototype`.
  - `payloadTransform?: string | null`
    - Optional inline Handlebars / JSON transformation template (`@IsOptional()`, `@IsString()`, `@MaxLength(32768)`).
    - Empty/whitespace-only strings normalize to `null`; `null` on `PATCH /v1/rules/:id` clears the inline transform.
    - Validated on create/update via Handlebars AST parse + precompile (`400 Bad Request` on invalid Handlebars syntax). For rules targeting a `WEBHOOK` integration whose trimmed `payloadTransform` starts with `{` or `[`, static syntax validation also verifies balanced Handlebars compilation.
- **Response DTO (`RoutingRuleResponse`, `DeliveryDetailResponse.routingRule`, `McpRoutingRuleEntry`):**
  - `RoutingRuleResponse` includes `condition: Prisma.JsonValue | null` and `payloadTransform: string | null`.
  - `DeliveryDetailResponse.routingRule` includes `condition: Prisma.JsonValue | null` and `payloadTransform: string | null`.
  - `McpRoutingRuleEntry` (`kestrelmq://routing-rules`) includes `hasCondition: boolean` and `hasPayloadTransform: boolean` (explicit metadata allow-list so inline templates containing static tokens or webhook paths are never leaked to MCP clients).
  - Error statuses: `400 Bad Request` (`application/problem+json`) on malformed JsonLogic AST, unsupported operator, prototype-pollution path segment, oversized `condition`/`payloadTransform`, or invalid Handlebars syntax; `403 Forbidden` for `VIEWER` mutations; `404 Not Found` for cross-workspace or nonexistent rule IDs.
- **Dashboard & API Client (`kestrelmq-web`):**
  - `@kestrelmq/api-client`: Add `condition?: Record<string, unknown> | null` and `payloadTransform?: string | null` to `RoutingRuleItem`, `CreateRoutingRuleInput`, and `UpdateRoutingRuleInput`; forward both fields in `createWorkspaceRule` and `updateWorkspaceRule` (including `null` resets on `PATCH`) and support them in Demo Mode (`demoState`).
  - `apps/dashboard/src/app/dashboard/rules/page.tsx`:
    - Support creating (`POST /v1/rules`) and editing (`PATCH /v1/rules/:id`) routing rules.
    - Add an optional **JSON Content Filter** section supporting both a **Visual Condition Builder** (`AND` / `OR` combinator with `field`, `operator` in `== | != | > | >= | < | <= | in | exists`, `value` compiling to JsonLogic, e.g. `payload.amount >= 500` -> `{ ">=": [{ "var": "payload.amount" }, 500] }`) and a **Raw JsonLogic JSON** editor.
    - Add an optional **Outbound Payload Transform** editor with starter presets for **Slack Incoming Webhook (Block Kit JSON)**, **Telegram Bot (`TELEGRAM_BOT` HTML / Bot API JSON)**, and **Custom Webhook JSON**, documenting `{{payload.*}}`, `{{default ...}}`, and `{{{json ...}}}` helpers.
    - Render filter and transform badges on each routing rule row, and disable/hide state-mutating rule/integration controls when `activeWorkspace.role === "VIEWER"`.

### 2. Database & Prisma Migrations

- **Schema Changes (`kestrelmq/prisma/schema.prisma` — `model RoutingRule`):**
  ```prisma
  model RoutingRule {
    id               String   @id @default(uuid()) @db.Uuid
    workspaceId      String   @map("workspace_id") @db.Uuid
    eventName        String   @map("event_name")
    integrationId    String   @map("integration_id") @db.Uuid
    templateId       String?  @map("template_id") @db.Uuid
    targetOverride   String?  @map("target_override")
    condition        Json?    @map("condition")
    payloadTransform String?  @map("payload_transform") @db.Text
    isActive         Boolean  @default(true) @map("is_active")
    createdAt        DateTime @default(now()) @map("created_at")
    ...
  }
  ```
- **Migration Strategy:**
  - Create `prisma/migrations/<timestamp>_add_rule_condition_and_payload_transform/migration.sql` with nullable `ADD COLUMN "condition" JSONB` and `ADD COLUMN "payload_transform" TEXT` on `"routing_rules"`, then run `npm run prisma:generate`.
  - Fully backward-compatible with zero-downtime `prisma migrate deploy`: existing rows default to `NULL` (`condition = null`, `payloadTransform = null`), preserving current unconditional routing and `templateId` / BYOT behavior.

### 3. Queue / Outbox / Async Contracts

- **Queue & Job Name:** Existing `deliveries` BullMQ queue (`DELIVER_OUTBOUND`, deterministic `jobId: delivery.id`). No job payload schema changes required.
- **Ingestion Filtering Guarantee:** JSON content filters (`rule.condition`) execute synchronously in memory during `IngestionService.ingestEvent` and `BulkEventsService` *before* the PostgreSQL transaction creates `Delivery` rows and *before* `deliveriesQueue.addBulk(...)`. Unmatched rules create zero `Delivery` records, zero `DeliveryAttempt` records, and zero BullMQ jobs.
- **Worker Transformation Guarantee:** Outbound payload transformation executes inside `DeliveryProcessor.#executeOutboundDelivery` in `src/worker.ts`. Fatal template/JSON-transform rendering errors throw `TemplateResolutionError` (classified as `retryable: false` -> immediate `DeliveryStatus.FAILED` + DLQ audit without incrementing `CircuitBreakerService`).

---

## Behavioral Spec

1. **Rule CRUD & Validation (`RulesService`):**
   - On `createRule` and `updateRule`:
     - Validate `workspaceId` ownership of `integrationId` and `templateId` (when provided).
     - Validate `condition` via `validateJsonLogicCondition(dto.condition)`: `undefined` leaves unchanged on `PATCH` (`null` on `POST`), `null` or `{}` stores `Prisma.DbNull` (`null` in responses), invalid types/operators/depths/forbidden paths throw `BadRequestException`.
     - Normalize `payloadTransform`: trim whitespace; if non-empty, validate syntax via Handlebars AST parser (`BadRequestException` on syntax error); store `null` when empty or `null`.
2. **Event Ingestion & Filter Evaluation (`IngestionService` & `BulkEventsService`):**
   - `RulesService.findMatchingRules(workspaceId, eventName)` fetches active rules (whose target `integration.isActive === true`) including `condition` and `payloadTransform`.
   - Both `IngestionService.ingestEvent` and `BulkEventsService.#getCandidateRulesForEvent` include `condition` on each `EvaluableMatchedRule` passed to `RulesService.evaluateRules(rules, { eventName, payload, recipient })`.
   - `evaluateJsonLogicCondition(condition, context)`:
     - Returns `true` when `condition` is `null`, `undefined`, or `{}`.
     - Evaluates against cloned null-prototype `{ event, payload, recipient }`.
     - Guards numeric relational operators (`<`, `<=`, `>`, `>=`) against `null` / `undefined` / `boolean` / `NaN` operands: if a referenced field is missing (`null`/`undefined`) or cannot coerce to a finite number (unless comparing two strings lexicographically), the relational comparison evaluates to `false` rather than coercing `null` to `0` in JavaScript.
     - Any rule returning `false` is skipped cleanly: the `Event` row is still persisted (`202 Accepted`), while only rules returning `true` produce `Delivery` rows and BullMQ jobs.
3. **Worker Outbound Payload Transformation (`TemplatesService` & `DeliveryProcessor`):**
   - `DeliveryProcessor` selects `routingRule.payloadTransform` alongside `routingRule.targetOverride` and `routingRule.template`, passing `payloadTransform`, `recipient: recipientObj`, and `eventMetadata: { eventId: delivery.event.id, eventName: delivery.event.eventName }` into `TemplatesService.resolveContent(...)`.
   - **Transform Precedence:**
     1. If `routingRule.payloadTransform` is non-empty, use `{ subjectTemplate: routingRule.template?.subjectTemplate ?? null, bodyTemplate: routingRule.payloadTransform }`.
     2. Else if `routingRule.template` is present, use `routingRule.template`.
     3. Else use existing BYOT fallback (`payload.subject` / `payload.html` / `payload.text` / `JSON.stringify(payload)`).
   - **Unified Safe Variable Context & Helpers:**
     - Context exposes top-level sanitized `payload` keys (`{{orderId}}`, `{{customer.name}}` — preserving 100% compatibility with existing templates) plus `payload` (`{{payload.orderId}}`), `recipient` (`{{recipient.email}}`, `{{recipient.telegramChatId}}`), `event` (`{{event}}`), and `eventId` (`{{eventId}}`) when not shadowed by an explicit top-level `payload` key.
     - Register safe built-in helpers on the service's isolated Handlebars environments:
       - `{{default value fallback}}` / `{{coalesce a b ...}}`: returns the first argument that is not `undefined`, `null`, or `""`, else `""`.
       - `{{json value [fallback]}}`: serializes `value ?? fallback ?? null` via `JSON.stringify` as a `Handlebars.SafeString` so nested objects, arrays, numbers, booleans, and `null` embed cleanly into JSON bodies.
   - **Channel-Specific Escaping & Missing-Field Safety:**
     - **`WEBHOOK` channel (`CUSTOM_WEBHOOK`, including Slack Incoming Webhooks & Telegram Bot API webhooks):** Render `bodyTemplate` with a JSON-string-escaping Handlebars instance (`escapeExpression` escapes `"`, `\`, `\n`, `\r`, `\t`, and control chars U+0000..U+001F via `JSON.stringify(String(val)).slice(1, -1)` without HTML-encoding `&`, `'`, `<`, `>`). If the trimmed template starts with `{` or `[`:
       - Replace any bare empty JSON value slots produced by missing unquoted variables (e.g. `"amount": ,` or `"amount": }` outside string literals) with `null`.
       - Validate the final rendered string with `JSON.parse`; if still invalid JSON, throw `TemplateResolutionError` (`retryable: false`).
       - `WebhookAdapter` signs the exact rendered `rawBody` with `X-KestrelMQ-Signature` (`HMAC-SHA256`) and dispatches via `SsrfGuard` + `PinnedHttpClient`.
     - **`TELEGRAM`, `SLACK`, and `EMAIL` channels:** Render with HTML-escaping Handlebars so interpolated variables remain safe for Telegram `parse_mode: 'HTML'` and HTML emails while missing fields resolve to `""` (or `{{default ...}}` fallback). Empty rendered bodies continue to throw `TemplateResolutionError`.
4. **Architectural Invariant Check (`specs/ARCHITECTURE.md`):**
   - **Outbox + BullMQ:** API controllers (`RulesController`, `EventsController`) perform zero outbound HTTP requests. Filter evaluation is CPU-only in memory; transformation and HTTP delivery run exclusively in `DeliveryProcessor` (`src/worker.ts`) with idempotent `PROCESSING` claims.
   - **SSRF Pinning:** All outbound webhook/Slack/Telegram requests continue to flow through `WebhookAdapter` / `TelegramAdapter` -> `SsrfGuard.resolveAndValidate(url, workspaceId)` + `PinnedHttpClient` with redirects disabled. Dynamic `targetOverride` values remain validated at send time by `SsrfGuard`.
   - **RBAC & Multi-Tenancy:** Every rule, integration, template, event, and delivery query filters explicitly by `workspaceId`. `RulesController` enforces `OWNER` / `ADMIN` on `POST` / `PATCH` / `DELETE` and `OWNER` / `ADMIN` / `VIEWER` on `GET`; Dashboard UI disables write actions for `VIEWER`.
   - **Secret Masking:** `DeliveryProcessor` passes `requestSnapshot` and signed bodies through `maskSensitiveData` / `recordSignedRequest`, redacting sensitive keys (`password`, `apiKey`, `credentials`, `token`, `secret`, `privateKey`) in `delivery_attempts`, logs, and DLQ payloads; `WorkspaceResources` omits raw `payloadTransform` text from MCP output.

---

## Edge Cases

- **Missing Fields in Numeric Filter Expressions:** An event `{ payload: {} }` evaluated against `{ "<": [{ "var": "payload.amount" }, 500] }` or `{ ">=": [{ "var": "payload.amount" }, 0] }` MUST evaluate to `false` (not `true` via JS `Number(null) === 0`), while explicit null checks `{ "==": [{ "var": "payload.deletedAt" }, null] }` and `{ "missing": ["payload.amount"] }` still evaluate to `true`.
- **All Rules Filtered Out on Ingestion:** When `POST /v1/events` matches candidate rules by `eventName` but every candidate fails `condition` (and no active local tunnel session applies), the `Event` is still persisted and cached under `Idempotency-Key`, returning `202 Accepted` with `deliveries: []` and `deliveryIds: []` and enqueueing zero BullMQ jobs.
- **Special Characters & Missing Fields in JSON Webhook Transforms:** Interpolating strings containing `"`, `\`, `\n`, `&`, or `'` into a Slack/Telegram/Webhook JSON template produces valid JSON without HTML entities (`&amp;`, `&quot;`); missing quoted variables render `""`, missing `{{default field "fallback"}}` renders `"fallback"`, and missing unquoted JSON property values (e.g. `"amount": {{payload.amount}}`) safely coerce to `null` rather than failing `JSON.parse`.
- **Prototype Pollution & Malicious ASTs / Templates:** `condition` objects or paths referencing `__proto__`, `constructor`, or `prototype`, unknown JsonLogic operators (`{"foo": 1}`, `{"log": "x"}`), or AST depth > `32` are rejected with `400 Bad Request` at rule write time; Handlebars continues to run with `allowProtoPropertiesByDefault: false` and `allowProtoMethodsByDefault: false` over null-prototype sanitized contexts.
- **Cross-Workspace References & RBAC:** Supplying an `integrationId` or `templateId` belonging to another workspace returns `400 Bad Request`; `PATCH` / `DELETE` on another workspace's `ruleId` returns `404 Not Found`; `VIEWER` role receives `403 Forbidden` on write routes and read-only UI in `kestrelmq-web`; suspended workspaces continue to receive `402 WORKSPACE_SUSPENDED` on event ingestion before rule evaluation.
- **Clearing Filter or Transform via `PATCH /v1/rules/:id`:** Sending `{ "condition": null, "payloadTransform": null }` removes the stored filter/transform and reverts the rule to unconditional matching and `templateId` / BYOT content resolution.

---

## Acceptance Criteria

- [ ] Prisma migration adds nullable `condition` (`JSONB`) and `payload_transform` (`TEXT`) columns to `routing_rules`, client types are regenerated (`npm run prisma:generate`), and `docs/SPEC.md` is updated.
- [ ] `POST /v1/rules`, `GET /v1/rules`, and `PATCH /v1/rules/:id` validate, persist, update, clear (`null`), and return `condition` and `payloadTransform`, rejecting invalid JsonLogic operators/ASTs, prototype-pollution paths, and malformed Handlebars templates with `400 Bad Request` (`application/problem+json`).
- [ ] Events ingested via both `POST /v1/events` (`IngestionService`) and `POST /v1/events/bulk` (`BulkEventsService`) that fail a rule's `condition` (including missing fields on `<`, `<=`, `>`, `>=`) are skipped cleanly without creating `Delivery` rows, `DeliveryAttempt` rows, or BullMQ jobs.
- [ ] Outbound deliveries in `DeliveryProcessor` + `TemplatesService` apply `routingRule.payloadTransform` (supporting `{{payload.*}}`, `{{recipient.*}}`, `{{event}}`, `{{eventId}}`, top-level `{{field}}`, `{{default ...}}`, and `{{json ...}}`), escape JSON strings safely for `WEBHOOK` targets (Slack Incoming Webhooks, Telegram Bot API webhooks, custom webhooks), and fall back safely on missing fields.
- [ ] `@kestrelmq/api-client` and `apps/dashboard/src/app/dashboard/rules/page.tsx` in `kestrelmq-web` support creating and editing routing rules with visual/raw JsonLogic filters, Slack/Telegram/JSON payload transform presets, rule list badges, and `VIEWER` read-only RBAC gating.
- [ ] Unit tests (`.spec.ts`) and Testcontainers E2E tests (`test/kestrelmq.e2e-spec.ts`) cover filter match/skip behavior, missing-field relational comparisons, Slack/Telegram/JSON payload transformations, missing-field fallbacks, and prototype-pollution / invalid-AST rejections.
- [ ] All quality gates pass in both `kestrelmq` (`npm run typecheck && npm test && npm --prefix sdk test && npm run build`) and `kestrelmq-web` (`npm run typecheck && npm run lint && npm run build`) with zero `any` or `@ts-ignore`.
- [ ] Clean branch `feat/KAN-9-payload-transforms-json-filters` and PR(s) opened with `KAN-9` in the PR title and zero AI attribution footers.
