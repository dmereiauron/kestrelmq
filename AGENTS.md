# KestrelMQ Core Agent Instructions (`AGENTS.md` / `CLAUDE.md`)

Before reading or modifying any code in this repository, **ALWAYS** load and enforce these files in order:

## 1. Shared Spec-Driven SDLC & Cross-Repo Invariants
- [`specs/ARCHITECTURE.md`](./specs/ARCHITECTURE.md) *(workspace root: `../specs/ARCHITECTURE.md`)* — Core invariants across all 3 repos: Transactional Outbox + BullMQ, DNS-level SSRF pinning (`SsrfGuard` + `PinnedHttpClient`), multi-tenant `workspaceId` RBAC scoping, Prisma migration discipline, and **zero AI commit footers**.
- [`specs/_TEMPLATE.md`](./specs/_TEMPLATE.md) & `specs/features/KAN-XXX-<slug>.md` — Feature specification and Jira `Acceptance Criteria` that MUST be read before editing code.
- [`specs/workflows/create-spec-ticket.md`](./specs/workflows/create-spec-ticket.md) & [`specs/workflows/run-jira-worker.md`](./specs/workflows/run-jira-worker.md) — Canonical workflows invoked via `/create-spec-ticket` and `/run-jira-worker` in both Antigravity (`.agent/workflows/`, `twg` CLI) and Claude Code (`.claude/commands/`, `mcp__atlassian__*`).

## 2. Core Data-Plane Rules & Specifications
- [`.agent/rules/AGENT_RULES.md`](./.agent/rules/AGENT_RULES.md) — Strict architectural rules, Node.js 26 / TypeScript 6 ESM / NestJS 12 / Prisma 7 stack, and testing gates (`npm run typecheck`, `npm test`, `npm --prefix sdk test`, `npm run build`).
- [`docs/SPEC.md`](./docs/SPEC.md) — Complete KestrelMQ data-plane product specification, schemas, and API design.
- [`.agent/PROGRESS.md`](./.agent/PROGRESS.md) — Current execution state, checklists, and active session memory buffer.
