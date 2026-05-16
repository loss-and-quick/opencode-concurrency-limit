# AGENTS.md

## Commands

```bash
bun run build        # tsc -> dist/
bun run typecheck    # tsc --noEmit
bun test             # bun test runner (no tests exist yet)
```

No linter is configured. Run `typecheck` after edits — the project uses `strict: true`.

## Architecture

Two source files, both exported from the package entry:

- `src/index.ts` — the `ConcurrencyLimitPlugin` (implements `Plugin` from `@opencode-ai/plugin`). Hooks into `chat.params` (acquire slot) and `event` (release slot).
- `src/limiter.ts` — `Limiter` class: per-key semaphore with FIFO queue. Standalone, no plugin deps.

## Key conventions

- **ESM + nodenext**: imports use `.js` extensions (e.g. `from "./limiter.js"`). Required by `moduleResolution: nodenext`.
- **Build output** is `dist/`, excluded from git. The `files` field in `package.json` publishes only `dist/` and `README.md`.
- **No tests yet** — `bun test` is wired but has nothing to run.
- **Peer dep**: `@opencode-ai/plugin >=1.0.0`; dev dep pins `^1.14.46` for building.
