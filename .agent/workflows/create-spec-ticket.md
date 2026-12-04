---
name: create-spec-ticket
description: Generate specs/features/KAN-XXX-<slug>.md and create or update a Ready for Agent Jira ticket on the KAN board using twg CLI.
---

# `/create-spec-ticket` (Antigravity -> `twg` CLI)

Delegate directly to the shared canonical workflow in `specs/workflows/create-spec-ticket.md` (resolve `./specs/workflows/create-spec-ticket.md` at workspace root, or `../specs/workflows/create-spec-ticket.md` / `./specs/workflows/create-spec-ticket.md` inside a repository).

## Required Execution Rules

1. **Read Specs First:** Before drafting or editing anything, read `specs/ARCHITECTURE.md` and `specs/_TEMPLATE.md`, then inspect the target repository files referenced by the request.
2. **Use Antigravity `twg` CLI Adapter:** Execute all Jira reads, metadata checks, creates/updates, and `Ready for Agent` workflow transitions using `twg --mode agent jira workitem ...` (load the `twg` and `twg-jira` skills if not yet loaded in context).
3. **Follow Every Step of `specs/workflows/create-spec-ticket.md`:**
   - Produce `specs/features/KAN-XXX-<slug>.md` with `Target Repo`, `Contract & Changes`, `Behavioral Spec`, `Edge Cases`, and testable `Acceptance Criteria`.
   - Populate `Target Repo`, `Scope`, and `Acceptance Criteria` in the `KAN-XXX` Jira description and transition the ticket to `Ready for Agent`.
