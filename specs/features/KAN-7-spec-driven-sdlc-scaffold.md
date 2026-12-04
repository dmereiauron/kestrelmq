# [KAN-7] Spec-Driven Autonomous SDLC Scaffold

- **Ticket:** `KAN-7`
- **Status:** `In Progress`
- **Priority:** `Highest`
- **Branch:** `feat/KAN-7-spec-driven-sdlc-scaffold`

---

## Target Repo

- **Primary Repository:** `kestrelmq` (and workspace root)
- **Secondary Repository (if cross-repo):** `kestrelmq-cloud`, `kestrelmq-web`
- **Target Modules / Files:**
  - `specs/ARCHITECTURE.md`
  - `specs/_TEMPLATE.md`
  - `specs/workflows/create-spec-ticket.md`
  - `specs/workflows/run-jira-worker.md`
  - `AGENTS.md`, `CLAUDE.md` (workspace root + `./kestrelmq`, `./kestrelmq-cloud`, `./kestrelmq-web`)
  - `.agent/workflows/create-spec-ticket.md`, `.agent/workflows/run-jira-worker.md`
  - `.claude/commands/create-spec-ticket.md`, `.claude/commands/run-jira-worker.md`
  - `scripts/jira-farm.sh`
  - `.github/workflows/jira-ci-sync.yml` (in `./kestrelmq`, `./kestrelmq-cloud`, `./kestrelmq-web`)

---

## Context & Problem Statement

KestrelMQ spans three repositories (`kestrelmq`, `kestrelmq-cloud`, `kestrelmq-web`) operated by both Antigravity (`twg` CLI) and Claude Code (`mcp__atlassian__*`). Without a shared specification layer and tool-agnostic workflow contract, architectural invariants (Transactional Outbox + BullMQ, DNS-level SSRF pinning, multi-tenant RBAC scoping, Prisma migration safety, clean commit history) and Jira board states (`Ready for Agent` -> `In Progress` -> `In Review` -> `Done`) can drift across agents and repositories.

---

## Contract & Changes

### 1. Shared Specs & Workflows (`specs/`)
- `specs/ARCHITECTURE.md`: Canonical cross-repo invariants.
- `specs/_TEMPLATE.md`: Standard feature spec schema (`Target Repo`, `Contract & Changes`, `Behavioral Spec`, `Edge Cases`, `Acceptance Criteria`).
- `specs/workflows/create-spec-ticket.md`: Dual-agent (`twg` + `mcp__atlassian__*`) spec authoring and Jira `Ready for Agent` ticket creation/update workflow.
- `specs/workflows/run-jira-worker.md`: Dual-agent (`twg` + `mcp__atlassian__*`) autonomous worker loop from `Ready for Agent` through quality gates, PR creation, and `In Review`.

### 2. Native Agent Wrappers
- Root `AGENTS.md` + `CLAUDE.md` and repo-level `AGENTS.md` + `CLAUDE.md` pointers across all 3 repos.
- `.agent/workflows/{create-spec-ticket,run-jira-worker}.md` with YAML frontmatter (`description`) delegating to `specs/workflows/*.md` via `twg`.
- `.claude/commands/{create-spec-ticket,run-jira-worker}.md` delegating to `specs/workflows/*.md` via `mcp__atlassian__*`.

### 3. Batch Runner & Event-Driven CI Jira Sync
- `scripts/jira-farm.sh`: Stateless batch loop invoking `claude -p "/run-jira-worker" --model sonnet --max-turns 30` up to `N` iterations (default `3`), halting immediately when `Ready for Agent` has no unblocked tickets (`NO_READY_ISSUES` or pre-flight JQL check).
- `.github/workflows/jira-ci-sync.yml`: GitHub Actions workflow across all 3 repos that extracts `KAN-\d+` keys from merged PR titles/commits once `main` CI succeeds and transitions matching Jira tickets to `Done` via Jira REST API v3, gracefully skipping when `JIRA_*` secrets are unconfigured.

### 4. Database & Prisma Migrations
- **Schema Changes:** `None` (SDLC & CI infrastructure only).

---

## Behavioral Spec

1. Both Antigravity and Claude Code load `AGENTS.md` / `CLAUDE.md` at workspace root or inside any of the 3 repos, directing them to read `specs/ARCHITECTURE.md` and `specs/workflows/` before touching code.
2. Invoking `/create-spec-ticket` drafts `specs/features/KAN-XXX-<slug>.md` and transitions the corresponding Jira issue to `Ready for Agent`.
3. Invoking `/run-jira-worker` (interactively or via `./scripts/jira-farm.sh [N]`) picks the highest-priority unblocked `Ready for Agent` issue, moves it to `In Progress`, enforces reading `specs/` + `Acceptance Criteria` prior to code edits, runs repo quality gates, opens PR(s) without AI footers, comments verification proof on Jira, and transitions the ticket to `In Review`.
4. Merging the PR to `main` and passing CI triggers `jira-ci-sync.yml`, which discovers the `Done` transition via `/rest/api/3/issue/{key}/transitions` and transitions `KAN-\d+` to `Done` (or exits `0` cleanly if `JIRA_BASE_URL` / `JIRA_USER_EMAIL` / `JIRA_API_TOKEN` secrets are not yet configured).

---

## Edge Cases

- **Blocked `Ready for Agent` Tickets:** Issues with an inward `"Blocks"` link (`is blocked by`) from any non-`Done` issue (e.g., `KAN-4` and `KAN-5` blocked by `KAN-7`) are skipped by `/run-jira-worker` and `jira-farm.sh`.
- **Empty Queue in `jira-farm.sh`:** Exits `0` immediately on `NO_READY_ISSUES` without burning extra LLM turns.
- **Unconfigured `JIRA_*` Secrets in GitHub Actions:** `jira-ci-sync.yml` logs a clear notice and exits `0` so `main` CI badges are never broken before secrets are provisioned.
- **Already `Done` Tickets or Multiple `KAN-\d+` Mentions:** Deduplicates extracted keys (`sort -u`) and skips transitioning if no `Done` transition is needed or available.

---

## Acceptance Criteria

- [ ] All scaffold files and shell scripts pass syntax validation (`bash -n`).
- [ ] Commands clearly enforce reading `specs/` + `Acceptance Criteria` before editing code.
- [ ] YAML workflow syntax validated across `.agent/workflows/` and `.github/workflows/jira-ci-sync.yml` in all 3 repos.
- [ ] Clean commits on `feat/KAN-7-spec-driven-sdlc-scaffold` with zero AI attribution footers, PRs opened, Jira verification summary posted, and `KAN-7` transitioned to `In Review`.
