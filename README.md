# opencode-concurrency-limit

An opencode plugin that enforces per-model concurrency limits. It solves the
problem of providers with hard caps on simultaneous requests per model
(e.g. z.ai: GLM-4.6 — 3, GLM-4.7 — 2, GLM-Image — 1).

Requests over the limit are queued FIFO until a slot opens — no 429 errors,
no lost work.

## Install

```bash
bun add opencode-concurrency-limit
# or
npm i opencode-concurrency-limit
```

## Usage

The limit is configured right next to the model in `opencode.json`, via
`options.concurrency`:

```json
{
  "plugin": ["opencode-concurrency-limit"],
  "provider": {
    "zhipu": {
      "models": {
        "glm-4.6":         { "options": { "concurrency": 3 } },
        "glm-4.6v-flashx": { "options": { "concurrency": 3 } },
        "glm-4.7":         { "options": { "concurrency": 2 } },
        "glm-image":       { "options": { "concurrency": 1 } }
      }
    }
  }
}
```

The plugin itself is enabled with a single line. All per-model settings live
in one place — next to the model definition.

## Behavior

- A slot is **acquired** right before the LLM request is sent.
- A slot is **released** when an LLM step finishes
  (`message.part.updated` with `step-finish`), or on `session.idle` /
  `session.error` as a safety net. While tools (`Bash`, `Edit`, etc.) are
  running, the slot is free — another concurrent session can start.
- **FIFO queue**, no timeout. Requests never fail because of a busy limiter.
- The `concurrency` field is **stripped** from the options before the request
  is sent, so the AI SDK / provider never sees an unknown option.

## Debug logging

Enable acquire/queued tracing on stderr:

```bash
OPENCODE_CONCURRENCY_LIMIT_LOG=1 opencode
```

Output:

```
[concurrency-limit] queued zhipu/glm-4.6 active=3/3 queued=1
[concurrency-limit] acquired zhipu/glm-4.6 active=3/3 queued=0
```

## Edge cases

- If `concurrency` is missing or invalid, the plugin is a no-op for that model.
- Sub-agents / the task tool use distinct `sessionID`s and share the same
  per-model queue.
- Changing `concurrency` in the config between requests takes effect on the
  next acquire.

## License

MIT
