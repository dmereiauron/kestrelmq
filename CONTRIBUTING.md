# Contributing to KestrelMQ

Thanks for helping. Bug reports, docs fixes, SDK improvements and new provider adapters are all welcome.

## Before you start

- **Bugs:** search [existing issues](https://github.com/dmereiauron/kestrelmq/issues) first, then open one with the *Bug report* template.
- **Features and larger changes:** open a *Feature request* issue before writing code, so we can agree on scope. Changes to the database schema or public API need a short design discussion first.
- **Security vulnerabilities:** do not open a public issue. Use [GitHub private vulnerability reporting](https://github.com/dmereiauron/kestrelmq/security/advisories/new).

## Repository layout

| Path | What lives there |
| :--- | :--- |
| `src/main.ts` | HTTP API gateway (NestJS). Validates, persists and enqueues; never calls external providers. |
| `src/worker.ts` | BullMQ worker process. Performs every outbound delivery. |
| `src/modules/` | Feature modules (events, deliveries, rules, integrations, inbound, mcp, ...). |
| `prisma/` | Schema and migrations. |
| `sdk/` | `@kestrelmq/sdk` (TypeScript, zero dependencies). |
| `packages/python-sdk/` | `kestrelmq` Python SDK. |
| `test/` | Testcontainers end-to-end suite. |
| `docs/` | Product spec, self-hosting guide, API collection. |

## Development setup

Requirements: Node.js 22.12+ (26 LTS recommended), Docker with Compose v2, and Python 3.10+ for the Python SDK.

```bash
git clone https://github.com/dmereiauron/kestrelmq.git
cd kestrelmq
npm ci
cp .env.example .env            # fill in the generated secrets, see README "Quickstart"
docker compose up -d postgres redis
npx prisma migrate dev
npm run start:dev               # API on http://localhost:3000, Swagger at /docs
npm run start:worker:dev        # in a second terminal
```

## Quality gates

Every pull request must pass the same checks CI runs:

```bash
npm run typecheck   # strict TypeScript, backend + SDK
npm test            # Vitest unit suites
npm --prefix sdk test
npm run test:e2e    # Testcontainers: needs Docker
```

Python SDK:

```bash
cd packages/python-sdk
python3 -m venv .venv && . .venv/bin/activate
pip install -e ".[test]"
pytest
```

## Engineering rules

These are enforced in review. The full list is in [`.agent/rules/AGENT_RULES.md`](.agent/rules/AGENT_RULES.md) and the data model in [`docs/SPEC.md`](docs/SPEC.md).

- No `any`, `@ts-ignore` or `@ts-nocheck`.
- No secrets in code or tests. Read them from configuration or the environment.
- No outbound HTTP calls from controllers or request-scoped services. Enqueue a BullMQ job and let the worker do it.
- No new tables, columns or relations unless `docs/SPEC.md` is updated in the same PR.
- Errors are RFC 9457 Problem Details via the global `HttpExceptionFilter`.
- Relative imports use explicit `.js` extensions (NodeNext ESM).
- Every new service, adapter or utility ships with a `.spec.ts` unit suite. Core flows get E2E coverage.

## Commits and pull requests

- Branch from `main`: `<type>/<short-kebab-description>`, e.g. `feat/resend-adapter`, `fix/cursor-pagination-tie`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat(scope): imperative summary`, max 72 characters in the header.
- Keep PRs focused. Fill in the PR template, link the issue, and note any migration or breaking change.
- Update docs (`README.md`, `docs/`, SDK READMEs) when behaviour or the public API changes.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
