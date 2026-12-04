# Workflow: Autonomous Jira Spec Worker (`run-jira-worker`)

This agent-agnostic workflow claims the highest-priority unblocked ticket in **`Ready for Agent`** on the **KestrelMQ (`KAN`)** board, implements it strictly per `specs/` + `Acceptance Criteria`, passes all quality gates, opens GitHub PR(s), posts a verification summary to Jira, and moves the ticket to **`In Review`**.

---

## HARD PRE-EDIT RULE (ZERO TOLERANCE)

**NEVER modify or create any application source code until you have:**
1. Claimed the target `KAN-XXX` ticket and read its full description and **`Acceptance Criteria`**.
2. Read **`specs/ARCHITECTURE.md`** in full.
3. Read **`specs/features/KAN-XXX-*.md`** in full (or synthesized it from `specs/_TEMPLATE.md` + the Jira ticket if not yet present).

---

## 0. Path & Tooling Resolution

1. **Workspace Root (`<WORKSPACE_ROOT>`):**
   - If `./specs/ARCHITECTURE.md` exists, `<WORKSPACE_ROOT>` is `.`.
   - If `../specs/ARCHITECTURE.md` exists (inside `./kestrelmq`, `./kestrelmq-cloud`, or `./kestrelmq-web`), `<WORKSPACE_ROOT>` is `..`.
2. **Jira Integration Adapter:**
   - **Antigravity (`twg` CLI):** Use `twg --mode agent jira workitem ...`.
   - **Claude Code (`mcp__atlassian__*`):** Use `mcp__atlassian__getAccessibleAtlassianResources`, `mcp__atlassian__searchJiraIssuesUsingJql`, `mcp__atlassian__getJiraIssue`, `mcp__atlassian__getTransitionsForJiraIssue`, `mcp__atlassian__transitionJiraIssue`, `mcp__atlassian__addCommentToJiraIssue`.

---

## 1. Select Highest-Priority Unblocked Issue in `Ready for Agent`

1. If the user explicitly passed an issue key argument (e.g., `KAN-9`), fetch that issue directly. Otherwise, query all `Ready for Agent` issues ordered by priority and creation order:
   ```text
   project = KAN AND status = "Ready for Agent" ORDER BY priority DESC, created ASC
   ```
   - **Antigravity (`twg`):**
     ```bash
     twg --mode agent jira workitem query --jql 'project = KAN AND status = "Ready for Agent" ORDER BY priority DESC, created ASC' --fields summary,status,priority,issuelinks,created -o json --output-summary inline
     ```
   - **Claude Code (`mcp__atlassian__*`):**
     - Call `mcp__atlassian__getAccessibleAtlassianResources` -> `mcp__atlassian__searchJiraIssuesUsingJql` with the JQL above and fields `["summary", "status", "priority", "issuelinks", "description", "created"]`.
2. **Filter out blocked issues:**
   - Inspect `issuelinks` on each candidate in order.
   - An issue is **blocked** if any link has `type.name == "Blocks"` with an `inwardIssue` (`is blocked by`) whose status is **not** `Done` (`statusCategory.key != "done"`). Skip blocked candidates.
3. **Empty Queue Exit Sentinel:**
   - If **zero** unblocked issues exist in `Ready for Agent`, output the exact token `NO_READY_ISSUES` on its own line and stop immediately without modifying any files or branches.
4. Hydrate the selected `<KEY>` (`KAN-XXX`) in full (description, comments, links):
   - **Antigravity (`twg`):** `twg --mode agent jira workitem get <KEY> --full -o json --output-file /tmp/<KEY>.json`
   - **Claude Code (`mcp__atlassian__*`):** `mcp__atlassian__getJiraIssue` for `<KEY>`.

---

## 2. Claim Ticket -> `In Progress`

1. Discover available workflow transitions for `<KEY>` (never hardcode transition IDs without checking):
   - **Antigravity (`twg`):**
     ```bash
     twg --mode agent jira workitem transition --id <KEY> -o json --output-summary inline
     twg --mode agent jira workitem transition --id <KEY> --transition-id <IN_PROGRESS_ID> -o json --output-summary inline
     ```
   - **Claude Code (`mcp__atlassian__*`):**
     - Call `mcp__atlassian__getTransitionsForJiraIssue` -> `mcp__atlassian__transitionJiraIssue` targeting `In Progress`.

---

## 3. Load Architecture & Feature Spec (Before Any Code Edits)

1. Read `<WORKSPACE_ROOT>/specs/ARCHITECTURE.md` and verify how its invariants apply:
   - Transactional Outbox + BullMQ (no synchronous external HTTP in API controllers; deterministic `jobId`; idempotent processors).
   - DNS-level SSRF pinning (`SsrfGuard` + `PinnedHttpClient`, no redirects).
   - Multi-tenant `workspaceId` scoping & `WorkspaceRole` (`OWNER`, `ADMIN`, `VIEWER`) RBAC guards.
   - Prisma migrations (`prisma/migrations/.../migration.sql` + client generation; no auto-migrate at runtime).
   - Zero `any` / `@ts-ignore` and **zero AI attribution footers**.
2. Locate `<WORKSPACE_ROOT>/specs/features/<KEY>-*.md` (or `<WORKSPACE_ROOT>/kestrelmq/specs/features/<KEY>-*.md`).
   - Read the feature spec and cross-check every item against the Jira ticket's `Target Repo`, `Scope`, and `Acceptance Criteria`.
   - If no `specs/features/<KEY>-*.md` file exists yet, create `<WORKSPACE_ROOT>/specs/features/<KEY>-<slug>.md` from `<WORKSPACE_ROOT>/specs/_TEMPLATE.md` grounded in the Jira ticket description and codebase before touching implementation files.

---

## 4. Prepare Clean Feature Branch (`feat/<KEY>-<slug>`)

For each target repository specified in the spec (`<WORKSPACE_ROOT>/kestrelmq`, `<WORKSPACE_ROOT>/kestrelmq-cloud`, and/or `<WORKSPACE_ROOT>/kestrelmq-web`):

1. Check `git status -sb` to confirm a clean working tree (do not clobber unrelated uncommitted work; abort and report if dirty).
2. Fetch latest `main` and create branch `feat/<KEY>-<slug>`:
   ```bash
   git fetch origin main
   git checkout -B feat/<KEY>-<slug> origin/main
   ```

---

## 5. Implement Strictly Per Spec & Acceptance Criteria

1. Implement only the changes defined in `specs/features/<KEY>-<slug>.md` and the Jira `Acceptance Criteria` — no drive-by refactors or undocumented schema fields.
2. Read repo-local agent rules if present (`kestrelmq/.agent/rules/AGENT_RULES.md`, `kestrelmq-web/AGENTS.md` Next.js docs note).
3. Add or update unit tests (`.spec.ts`) and integration/E2E tests covering both happy paths and spec edge cases.

---

## 6. Run Mandatory Quality Gates

Every modified repository MUST pass its full verification suite before committing:

- **`./kestrelmq` (`npm`):**
  ```bash
  npm run prisma:generate
  npm run typecheck
  npm test
  npm --prefix sdk test
  npm run build
  npm run sdk:build
  ```
  *(Run `npm run test:e2e` whenever database, queue, auth, or HTTP pipeline behavior changes and Docker/Postgres/Redis are available.)*

- **`./kestrelmq-cloud` (`pnpm`):**
  ```bash
  pnpm prisma:generate
  pnpm lint
  pnpm test
  pnpm build
  ```

- **`./kestrelmq-web` (`npm` + Turborepo):**
  ```bash
  npm run typecheck
  npm run lint
  npm run build
  ```

If any check fails, fix the root cause and re-run until green. Never bypass checks with `--no-verify` or `@ts-ignore`.

---

## 7. Commit Cleanly & Open GitHub Pull Request(s)

In each modified repository:

1. Stage intended files (`git status`, `git diff`) — ensure no `.env`, build artifacts, or scratch files are staged.
2. Commit using Conventional Commits referencing `<KEY>` with **strictly NO AI footers or `Co-Authored-By` trailers**:
   ```bash
   git commit -m "feat(<KEY>): <concise imperative summary>"
   ```
3. Push the branch and open a Pull Request via `gh pr create` with `<KEY>` in the PR title (required for `.github/workflows/jira-ci-sync.yml` to auto-transition `<KEY>` to `Done` once CI passes on `main`):
   ```bash
   git push -u origin feat/<KEY>-<slug>
   gh pr create \
     --base main \
     --head feat/<KEY>-<slug> \
     --title "feat(<KEY>): <concise imperative summary>" \
     --body "## Summary
   - Resolves <KEY>
   - Spec: \`specs/features/<KEY>-<slug>.md\`

   ## Changes
   - <Key implementation bullets>

   ## Verification
   - [x] Typecheck, lint, unit tests, and production build green"
   ```
   *(Note: If multiple GitHub accounts are authenticated in `gh auth status`, ensure the repo owner account `dmereiauron` is active or pass `GH_TOKEN="$(gh auth token -u dmereiauron)"` if needed.)*

---

## 8. Post Verification Summary & Transition `<KEY>` -> `In Review`

1. Post a structured Markdown comment on `<KEY>` summarizing:
   - Pull Request URL(s) and branch `feat/<KEY>-<slug>`
   - Spec path (`specs/features/<KEY>-<slug>.md`)
   - Files created/modified per repository
   - Exact verification commands executed and pass counts
   - Completed `Acceptance Criteria` checklist
   - **Antigravity (`twg`):**
     ```bash
     twg --mode agent jira workitem comment create --issue-id <KEY> --body-file /tmp/<KEY>-summary.md --body-format markdown -o json --output-summary inline
     twg --mode agent jira workitem link pr --id <KEY> --target "<PR_URL>" --title "feat(<KEY>): <summary>" -o json --output-summary inline
     ```
   - **Claude Code (`mcp__atlassian__*`):**
     - Call `mcp__atlassian__addCommentToJiraIssue` on `<KEY>` with the Markdown summary.
2. Discover transitions and move `<KEY>` to **`In Review`**:
   - **Antigravity (`twg`):**
     ```bash
     twg --mode agent jira workitem transition --id <KEY> -o json --output-summary inline
     twg --mode agent jira workitem transition --id <KEY> --transition-id <IN_REVIEW_ID> -o json --output-summary inline
     twg --mode agent jira workitem get <KEY> -o json --output-summary inline
     ```
   - **Claude Code (`mcp__atlassian__*`):**
     - Call `mcp__atlassian__getTransitionsForJiraIssue` -> `mcp__atlassian__transitionJiraIssue` targeting `In Review`.
