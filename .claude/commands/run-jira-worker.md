---
description: Pick up the highest-priority unblocked Ready for Agent KAN issue, implement strictly per specs/ + Acceptance Criteria, open PR, and transition to In Review.
argument-hint: "[optional KAN-XXX]"
---

# `/run-jira-worker` (Claude Code -> `mcp__atlassian__*`)

Optional Target Issue Override: `$ARGUMENTS`

Read and execute the canonical Spec-Driven autonomous worker workflow at `specs/workflows/run-jira-worker.md` (check `./specs/workflows/run-jira-worker.md` first, or `../specs/workflows/run-jira-worker.md` when running inside `./kestrelmq`, `./kestrelmq-cloud`, or `./kestrelmq-web`).

## Mandatory Rules

1. **Hard Pre-Edit Gate:** NEVER edit or write application code until you have fetched the `KAN-XXX` issue, verified its `Acceptance Criteria`, and read both `specs/ARCHITECTURE.md` and `specs/features/<KEY>-*.md` (synthesizing the feature spec from `specs/_TEMPLATE.md` first if missing).
2. **Use Atlassian MCP (`mcp__atlassian__*`):**
   - Query `project = KAN AND status = "Ready for Agent" ORDER BY priority DESC, created ASC` via `mcp__atlassian__searchJiraIssuesUsingJql` (unless `$ARGUMENTS` names a specific `KAN-XXX`).
   - Skip any issue blocked by an unresolved inward `"Blocks"` (`is blocked by`) link. If no unblocked `Ready for Agent` issue exists, print `NO_READY_ISSUES` on its own line and exit immediately.
   - Transition `<KEY>` to `In Progress` via `mcp__atlassian__getTransitionsForJiraIssue` + `mcp__atlassian__transitionJiraIssue`.
3. **Branch, Verify, PR & Hand Off:**
   - Checkout `feat/<KEY>-<slug>` from `origin/main` in the target repo(s).
   - Implement strictly per `specs/` + `Acceptance Criteria` and pass all quality gates (`typecheck`, `lint`, `test`, `build`).
   - Commit cleanly with `feat(<KEY>): <summary>` — **NEVER include AI attribution footers or `Co-Authored-By` trailers**.
   - Push and open a GitHub PR (`gh pr create`) with `<KEY>` in the PR title, post a verification summary via `mcp__atlassian__addCommentToJiraIssue`, and transition `<KEY>` to `In Review`.
