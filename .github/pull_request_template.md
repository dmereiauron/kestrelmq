## What and why

<!-- 3-5 bullets: what changed and why. Link the issue: "Closes #123". -->

-

## Type

- [ ] `feat`
- [ ] `fix`
- [ ] `refactor`
- [ ] `docs`
- [ ] `chore` / `ci`

## Checklist

- [ ] `npm run typecheck` passes
- [ ] `npm test` and `npm --prefix sdk test` pass
- [ ] `npm run test:e2e` passes (or not affected)
- [ ] `pytest` passes in `packages/python-sdk` (or not affected)
- [ ] New services, adapters or utilities have unit tests
- [ ] No secrets, `any` or `@ts-ignore` added
- [ ] Schema changes include a Prisma migration and a `docs/SPEC.md` update
- [ ] Docs updated for user-facing changes

## Breaking changes / migration notes

<!-- "None" if not applicable. -->
