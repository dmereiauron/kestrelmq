# Workflow: Create Spec & Ready-for-Agent Jira Ticket (`create-spec-ticket`)

This agent-agnostic workflow translates a feature request, bug report, or existing `To Do` Jira issue on the **KestrelMQ (`KAN`)** board into:
1. A canonical engineering specification at `specs/features/KAN-XXX-<slug>.md` adhering strictly to `specs/ARCHITECTURE.md` and `specs/_TEMPLATE.md`.
2. A structured Jira ticket on `KAN` containing `Target Repo`, `Scope`, and `Acceptance Criteria`, transitioned into **`Ready for Agent`**.

---

## 0. Path & Tooling Resolution

1. **Workspace Root Resolution (`<WORKSPACE_ROOT>`):**
   - If `./specs/ARCHITECTURE.md` exists in the current directory, `<WORKSPACE_ROOT>` is `.`.
   - If `../specs/ARCHITECTURE.md` exists (when invoked inside `./kestrelmq`, `./kestrelmq-cloud`, or `./kestrelmq-web`), `<WORKSPACE_ROOT>` is `..`.
2. **Jira Integration Adapter (Dual-Agent Support):**
   - **Antigravity (`twg` CLI):** Use `twg --mode agent jira workitem ...` commands.
   - **Claude Code (`mcp__atlassian__*`):** Use the connected Atlassian MCP tools (`mcp__atlassian__getAccessibleAtlassianResources`, `mcp__atlassian__getJiraIssue`, `mcp__atlassian__searchJiraIssuesUsingJql`, `mcp__atlassian__createJiraIssue`, `mcp__atlassian__editJiraIssue`, `mcp__atlassian__getTransitionsForJiraIssue`, `mcp__atlassian__transitionJiraIssue`).

---

## 1. Mandatory Pre-Read (Before Drafting)

**STOP AND READ FIRST** — Never draft a spec or ticket without grounding in the codebase and invariants:

1. Read `<WORKSPACE_ROOT>/specs/ARCHITECTURE.md` (core invariants: Transactional Outbox + BullMQ, `SsrfGuard` + `PinnedHttpClient`, `workspaceId` RBAC scoping, Prisma migrations, no AI commit footers).
2. Read `<WORKSPACE_ROOT>/specs/_TEMPLATE.md`.
3. Inspect the relevant modules, schemas, DTOs, and existing tests in the target repository (`<WORKSPACE_ROOT>/kestrelmq`, `<WORKSPACE_ROOT>/kestrelmq-cloud`, or `<WORKSPACE_ROOT>/kestrelmq-web`) so file paths, method signatures, and Prisma models in the spec are 100% accurate.

---

## 2. Create or Hydrate the Jira Ticket (`KAN-XXX`)

Determine whether the user supplied an existing Jira key (e.g., `KAN-8`) or a net-new feature prompt:

### Case A: Existing `KAN-XXX` Issue Supplied
- **Antigravity (`twg`):**
  ```bash
  twg --mode agent jira workitem get KAN-XXX --full -o json --output-file /tmp/kan-issue.json
  ```
- **Claude Code (`mcp__atlassian__*`):**
  - Call `mcp__atlassian__getAccessibleAtlassianResources` to obtain `cloudId` (site `dmitriy1597531.atlassian.net`).
  - Call `mcp__atlassian__getJiraIssue` with `cloudId` and `issueIdOrKey: "KAN-XXX"`.

### Case B: New Ticket Needed
Check for duplicates on `KAN` first, then create the ticket to obtain its real `KAN-XXX` key before naming the spec file:
- **Antigravity (`twg`):**
  ```bash
  twg --mode agent jira workitem query --jql 'project = KAN ORDER BY key DESC' --limit 20 -o json --output-summary inline
  twg --mode agent jira workitem field create-metadata --space KAN --type Task -o json --output-summary inline
  twg --mode agent jira workitem create --space KAN --type Task --summary "[<Area>] <Concise Title>" --description "Provisioning spec..." --description-format markdown -o json --output-summary inline
  ```
- **Claude Code (`mcp__atlassian__*`):**
  - Call `mcp__atlassian__searchJiraIssuesUsingJql` with `jql: "project = KAN ORDER BY key DESC"`.
  - Call `mcp__atlassian__createJiraIssue` with `projectKey: "KAN"`, `issueTypeName: "Task"`, and `summary: "[<Area>] <Concise Title>"`.

---

## 3. Generate Feature Specification (`specs/features/KAN-XXX-<slug>.md`)

1. Construct `<slug>` as a concise lowercase kebab-case identifier (max 5 words, e.g., `bulk-dlq-replay`).
2. Write `<WORKSPACE_ROOT>/specs/features/KAN-XXX-<slug>.md` following `<WORKSPACE_ROOT>/specs/_TEMPLATE.md` verbatim:
   - **`Target Repo`:** Explicitly name the primary repo (`kestrelmq`, `kestrelmq-cloud`, or `kestrelmq-web`), any secondary repo, and exact target files.
   - **`Contract & Changes`:** Define routes, DTOs, RBAC roles, Prisma migrations, and BullMQ/Outbox contracts.
   - **`Behavioral Spec`:** Walk through deterministic execution steps and explicitly verify every invariant in `specs/ARCHITECTURE.md`.
   - **`Edge Cases`:** Cover retries/idempotency, tenant isolation/IDOR, SSRF, workspace suspension, and malformed inputs.
   - **`Acceptance Criteria`:** Provide unambiguous, testable `- [ ]` checkboxes including unit/E2E tests and repo quality gates.
3. If `<WORKSPACE_ROOT>/kestrelmq/specs/features/` also exists alongside `<WORKSPACE_ROOT>/specs/features/`, mirror the spec file to `<WORKSPACE_ROOT>/kestrelmq/specs/features/KAN-XXX-<slug>.md` so it stays versioned in Git.

---

## 4. Update Jira Description & Transition to `Ready for Agent`

1. Format the Jira issue description in clean Markdown containing at minimum:
   ```markdown
   ## Target Repo
   - `<kestrelmq | kestrelmq-cloud | kestrelmq-web>`

   ## Spec File
   - `specs/features/KAN-XXX-<slug>.md`

   ## Scope
   - <Bullet summary of target files, endpoints, schema/queue changes, and architectural invariants>

   ## Acceptance Criteria
   - [ ] <Criterion 1>
   - [ ] <Criterion 2>
   - [ ] Unit/integration tests pass and all quality gates (`typecheck`, `lint`, `test`, `build`) succeed.
   ```
2. **Update the Jira issue description:**
   - **Antigravity (`twg`):** Write the Markdown body to `/tmp/kan-XXX-desc.md` and run:
     ```bash
     twg --mode agent jira workitem update --id KAN-XXX --description-file /tmp/kan-XXX-desc.md --description-format markdown -o json --output-summary inline
     ```
   - **Claude Code (`mcp__atlassian__*`):** Call `mcp__atlassian__editJiraIssue` with `issueIdOrKey: "KAN-XXX"` and `fields.description`.
3. **Discover transitions and move `KAN-XXX` to `Ready for Agent`:**
   - **Antigravity (`twg`):**
     ```bash
     twg --mode agent jira workitem transition --id KAN-XXX -o json --output-summary inline
     twg --mode agent jira workitem transition --id KAN-XXX --transition-id <READY_FOR_AGENT_ID> -o json --output-summary inline
     twg --mode agent jira workitem get KAN-XXX -o json --output-summary inline
     ```
   - **Claude Code (`mcp__atlassian__*`):**
     - Call `mcp__atlassian__getTransitionsForJiraIssue` for `KAN-XXX`, locate the transition where `to.name == "Ready for Agent"` (or `name == "Ready for Agent"`), and call `mcp__atlassian__transitionJiraIssue`.
4. Output the created/updated spec path (`specs/features/KAN-XXX-<slug>.md`), Jira key, status (`Ready for Agent`), and browse URL.
