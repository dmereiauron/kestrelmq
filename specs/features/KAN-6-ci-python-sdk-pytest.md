# [KAN-6] Run Python SDK pytest in CI and keep E2E on native postgres/redis services

- **Ticket:** `KAN-6`
- **Status:** `Ready for Agent`
- **Priority:** `High`
- **Branch:** `feat/KAN-6-ci-python-sdk-pytest`

---

## Target Repo

- **Primary Repository:** `kestrelmq`
- **Secondary Repository (if cross-repo):** `None`
- **Target Modules / Files:**
  - `.github/workflows/ci.yml`
  - `packages/python-sdk/pyproject.toml` (read-only: `test` extra and pytest config)
  - `test/helpers/e2e-harness.ts`, `test/usage-reporter.e2e-spec.ts` (read-only: external service support)

---

## Context & Problem Statement

CI does not run the Python SDK tests (55 collected cases in `packages/python-sdk/tests`), so SDK regressions can merge unnoticed.

The ticket also asks to replace Testcontainers in CI E2E with native `services:`. This is **already in place**: the `ci` job declares `postgres:18-alpine` and `redis:7-alpine` services and passes `DATABASE_URL` / `REDIS_URL`; both E2E specs use them and only start Testcontainers when unset (local development). That part is verify-and-preserve only.

---

## Contract & Changes

### 1. API / Route / CLI / UI Surface
- **Endpoints / Components / Commands:** New job `python-sdk` in `.github/workflows/ci.yml`:
  - `runs-on: ubuntu-latest`, `timeout-minutes: 10`, inherits `permissions: contents: read`.
  - Matrix `python-version: ['3.10', '3.13']` (lowest and highest declared classifiers), `fail-fast: false`.
  - `defaults.run.working-directory: packages/python-sdk`.
  - Steps: `actions/checkout@v4`, `actions/setup-python@v5`, `python -m pip install -e '.[test]'`, `pytest`.
- `publish-sdk` changes to `needs: [ci, python-sdk]` so a red workflow never publishes.
- **Request DTO / Input Schema:** `None`.
- **Response DTO / Error Codes:** `None`.

### 2. Database & Prisma Migrations
- **Schema Changes:** `None`
- **Migration Strategy:** `None`

### 3. Queue / Outbox / Async Contracts
- **Queue & Job Name:** `None`

---

## Behavioral Spec

1. **Step-by-Step Execution Flow:**
   - On the existing triggers (push to `main`/`develop`/`v*` tags, PRs to `main`/`develop`, `workflow_dispatch`), `ci` and `python-sdk` run in parallel. Triggers are unchanged.
   - Any pytest failure fails the workflow, which also blocks `jira-ci-sync.yml` (it requires a successful run of `CI & SDK Release`; keep that name).
   - The `ci` job keeps its services, health checks and E2E env.
2. **Architectural Invariant Check (`specs/ARCHITECTURE.md`):**
   - **Outbox + BullMQ / SSRF Pinning / RBAC & Multi-Tenancy:** Not affected (no runtime code).
   - **Secret Masking:** No new secrets; the Python job needs none.

---

## Edge Cases

- **Idempotency & Retries:** The existing concurrency group cancels superseded runs, including the new job.
- **Rate limits:** `services:` images are still pulled from Docker Hub by the runner, as are the base images for `docker build`. Native services remove Testcontainers' pulls but do not guarantee no 429s. Changing registries is out of scope.
- **Redis version:** CI uses `redis:7-alpine` (as the ticket states), while `specs/ARCHITECTURE.md`, `docker-compose.yml` and the Testcontainers fallback use 8.2. Leave unchanged here.
- **Bounds & Malformed Input:** Empty test collection makes `pytest` exit non-zero, which is the desired failure.

---

## Acceptance Criteria

- [ ] CI workflow YAML is valid and runs Python SDK `pytest` (Python 3.10 and 3.13) alongside Node unit and E2E suites.
- [ ] All 55 Python SDK test cases pass in CI.
- [ ] `publish-sdk` depends on both `ci` and `python-sdk`.
- [ ] E2E connects to the native `postgres` and `redis` services; the CI log shows no Testcontainers startup.
- [ ] No new tests are required (workflow-only change); existing unit and E2E tests stay green.
- [ ] All repository quality gates (`typecheck`, `lint` where defined, `test`, `build`) succeed.
- [ ] Clean branch `feat/KAN-6-ci-python-sdk-pytest` and PR opened with `KAN-6` in the title and zero AI attribution footers.
