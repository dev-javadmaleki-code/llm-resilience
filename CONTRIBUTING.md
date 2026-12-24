# Contributing

Thanks for considering a contribution.

## Ground rules

- Be precise and technically direct; keep discussions focused on the change.
- All changes must keep the quality gates green:

```bash
npm run lint           # ESLint
npm run format:check   # Prettier
npm run typecheck      # tsc --noEmit
npm run test:coverage  # Vitest with thresholds (85/85/80/85)
npm run build          # tsup build + d.ts
```

## Workflow

1. **Discuss first for behavior changes.** Open an issue describing the use
   case before changing public API.
2. **Branch & commit.** Use Conventional Commit messages
   (`feat:`, `fix:`, `test:`, `docs:`, `chore:`, `ci:`).
3. **Tests required.** Bug fixes need a regression test that fails without the
   fix. New behavior needs unit coverage plus, where timing or randomization
   is involved, deterministic tests via the injectable `sleep`/`now` hooks or
   `vi.useFakeTimers()`.
4. **Docs required for public API changes.** Update `README.md` and
   `CHANGELOG.md` (Unreleased section).

## Design constraints

- **Zero runtime dependencies** in `dependencies` — new runtime deps will be
  rejected. The library must stay pure TypeScript on native Node.js APIs.
- No network I/O anywhere in `src/`. Providers are a one-method interface
  supplied by the caller; `src/` never imports an SDK.
- Error classification is data, not control flow: failures surface as
  `ProviderError` with a stable `code` and `retryable` flag.
- Time must be injectable (`sleep`, `now`) so tests never depend on real
  delays to observe backoff, cooldown or refill behavior.
- Cancellation must be honored: `AbortSignal` paths are load-bearing
  behavior, not decoration.

## Reporting bugs

Include: minimal reproduction (ideally a failing test), Node version, the
`ErrorCode` and `error.telemetry` of the failure, and expected vs actual
behavior. Never include real API keys or private credentials.
