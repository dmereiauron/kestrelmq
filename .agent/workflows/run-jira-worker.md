---
name: run-jira-worker
description: Claim the highest-priority unblocked Ready for Agent KAN ticket, implement strictly per specs/ and Acceptance Criteria, verify, open a PR, and move to In Review via twg CLI.
---

# `/run-jira-worker` (Antigravity -> `twg` CLI)

Delegate directly to the shared canonical workflow in `specs/workflows/run-jira-worker.md` (resolve `./specs/workflows/run-jira-worker.md` at workspace root, or `../specs/workflows/run-jira-worker.md` / `./specs/workflows/run-jira-worker.md` inside a repository).

## Required Execution Rules

1. **Hard Pre-Edit Gate:** NEVER edit or create application code before reading `specs/ARCHITECTURE.md`, `specs/features/<KEY>-*.md`, and the Jira issue's `Acceptance Criteria`.
2. **Use Antigravity `twg` CLI Adapter:** Query `project = KAN AND status = "Ready for Agent" ORDER BY priority DESC, created ASC`, filter out issues with unresolved inward `"Blocks"` links, transition to `In Progress`, post the verification summary comment, link the PR, and transition to `In Review` using `twg --mode agent jira workitem ...`.
3. **Strict Implementation & Clean History:**
   - Create branch `feat/<KEY>-<slug>` in the target repo(s).
   - Pass all repo quality gates (`typecheck`, `lint`, `test`, `build`).
   - Commit without any AI attribution footers or `Co-Authored-By` lines, and open the GitHub PR via `gh pr create` with `<KEY>` in the PR title.
