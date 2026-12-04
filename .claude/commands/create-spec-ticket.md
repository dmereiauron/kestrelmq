---
description: Generate specs/features/KAN-XXX-<slug>.md and create or update a Ready for Agent Jira ticket on KAN via Atlassian MCP.
argument-hint: "[KAN-XXX or feature description]"
---

# `/create-spec-ticket` (Claude Code -> `mcp__atlassian__*`)

Input / Arguments: `$ARGUMENTS`

Read and execute the canonical Spec-Driven workflow at `specs/workflows/create-spec-ticket.md` (check `./specs/workflows/create-spec-ticket.md` first, or `../specs/workflows/create-spec-ticket.md` when running inside `./kestrelmq`, `./kestrelmq-cloud`, or `./kestrelmq-web`).

## Mandatory Rules

1. **Read `specs/` Before Drafting:** Read `specs/ARCHITECTURE.md` and `specs/_TEMPLATE.md` in full, and inspect the relevant target repo modules before writing the spec or Jira ticket.
2. **Use Atlassian MCP (`mcp__atlassian__*`):**
   - Resolve `cloudId` with `mcp__atlassian__getAccessibleAtlassianResources` (`dmitriy1597531.atlassian.net`, project key `KAN`).
   - Create or update the `KAN-XXX` Task via `mcp__atlassian__createJiraIssue` / `mcp__atlassian__editJiraIssue` with `Target Repo`, `Scope`, and `Acceptance Criteria`.
   - Write `specs/features/KAN-XXX-<slug>.md` matching `specs/_TEMPLATE.md`.
   - Discover transitions via `mcp__atlassian__getTransitionsForJiraIssue` and transition the issue to `Ready for Agent` via `mcp__atlassian__transitionJiraIssue`.
