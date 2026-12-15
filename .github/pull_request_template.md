## What changed

## Why

## Checklist

- [ ] `pnpm build` and `pnpm check` are green
- [ ] New behavior is covered by tests
- [ ] No repository method returns memories or messages without an `Audience` parameter (type test in `packages/memory/test/audience-types.test.ts`)
- [ ] Memory writes take the run's `Taint`; nothing lets a caller pick a looser visibility
- [ ] Leak tests still green if memory, context building or output routing changed
- [ ] No secrets in code, logs, fixtures or the activity log
- [ ] New runtime dependencies have a one-line reason in the commit message
- [ ] `CHANGELOG.md` has an entry under `[Unreleased]`; `README.md` updated if users see the change
