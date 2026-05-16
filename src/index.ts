import type { Plugin } from "@opencode-ai/plugin"
import { Limiter } from "./limiter.js"

const OPTION_KEY = "concurrency"

const LOG_ENABLED = process.env["OPENCODE_CONCURRENCY_LIMIT_LOG"] === "1"

function ts(): string {
  const d = new Date()
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  const ss = String(d.getSeconds()).padStart(2, "0")
  const ms = String(d.getMilliseconds()).padStart(3, "0")
  return `${hh}:${mm}:${ss}.${ms}`
}

function log(message: string) {
  if (LOG_ENABLED) console.warn(`[concurrency-limit] ${ts()} ${message}`)
}

function shortID(id: string | undefined): string {
  if (!id) return "?"
  // Show prefix + tail so sibling sessions created in the same minute remain
  // visually distinguishable (the tail bytes include random base62 chars).
  if (id.length <= 18) return id
  return `${id.slice(0, 12)}…${id.slice(-6)}`
}

function readLimit(
  output: { options?: Record<string, unknown> },
  model: { id?: string; options?: Record<string, unknown> },
): number | undefined {
  const raw = output.options?.[OPTION_KEY] ?? model.options?.[OPTION_KEY]
  if (raw === undefined || raw === null) return undefined
  const num = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(num) || num <= 0) {
    log(`ignoring invalid concurrency value ${JSON.stringify(raw)} for ${model.id ?? "?"}`)
    return undefined
  }
  return Math.floor(num)
}

type Pending = {
  key: string
  acquireID: number
  acquiredAt: number
  release: () => void
}

export const ConcurrencyLimitPlugin: Plugin = async () => {
  const limiter = new Limiter()
  const pendingBySession = new Map<string, Pending>()
  let nextAcquireID = 1

  function releaseFor(sessionID: string | undefined, reason: string) {
    if (!sessionID) return
    const pending = pendingBySession.get(sessionID)
    if (!pending) return
    pendingBySession.delete(sessionID)
    const heldMs = Date.now() - pending.acquiredAt
    pending.release()
    const after = limiter.stats(pending.key)
    log(
      `release  session=${shortID(sessionID)} key=${pending.key} acq#${pending.acquireID} heldMs=${heldMs} reason=${reason}` +
        (after ? ` -> active=${after.active}/${after.limit} queued=${after.queued}` : ""),
    )
  }

  return {
    "chat.params": async (input, output) => {
      const opts = (output.options ?? {}) as Record<string, unknown>
      const limit = readLimit({ options: opts }, input.model as any)
      // Always strip the field so it never leaks to the provider.
      if (OPTION_KEY in opts) delete opts[OPTION_KEY]
      if (limit === undefined) return

      const key = `${input.model.providerID}/${input.model.id}`
      const acquireID = nextAcquireID++
      const sessionID = input.sessionID

      // Defensive: previous step's release event might not have arrived yet.
      releaseFor(sessionID, "defensive-before-acquire")

      const before = limiter.stats(key)
      const willWait = before ? before.active >= limit : false
      log(
        `request  session=${shortID(sessionID)} key=${key} acq#${acquireID} limit=${limit}` +
          (before ? ` active=${before.active}/${before.limit} queued=${before.queued}` : "") +
          (willWait ? " -> WAITING" : " -> immediate"),
      )

      const t0 = Date.now()
      const release = await limiter.acquire(key, limit)
      const waitMs = Date.now() - t0
      pendingBySession.set(sessionID, {
        key,
        acquireID,
        acquiredAt: Date.now(),
        release,
      })

      const after = limiter.stats(key)
      log(
        `acquired session=${shortID(sessionID)} key=${key} acq#${acquireID} waitMs=${waitMs}` +
          (after ? ` active=${after.active}/${after.limit} queued=${after.queued}` : ""),
      )
    },

    event: async ({ event }) => {
      const evt = event as { type: string; properties?: Record<string, any> }
      const props = evt.properties
      if (!props) return

      switch (evt.type) {
        // EventV2 (preferred): precise per-step signals from
        // packages/core/src/session-event.ts.  Both step.ended (success) and
        // step.failed (error) deliver `sessionID` directly in their data.
        // Idempotent with the legacy paths below thanks to the
        // released-once guard inside releaseFor.
        case "session.next.step.ended":
          releaseFor(props["sessionID"] as string | undefined, "step.ended")
          return
        case "session.next.step.failed": {
          const sid = props["sessionID"] as string | undefined
          const err = props["error"] as { message?: string } | undefined
          log(`event    session=${shortID(sid)} step.failed msg=${(err?.message ?? "").slice(0, 100)}`)
          releaseFor(sid, "step.failed")
          return
        }
        case "session.next.retried": {
          // Internal opencode retry — same step, same slot.  Do not release;
          // log so we can see it in the trace.
          const sid = props["sessionID"] as string | undefined
          const err = props["error"] as { message?: string } | undefined
          log(
            `event    session=${shortID(sid)} retried attempt=${props["attempt"] ?? "?"} msg=${(err?.message ?? "").slice(0, 100)}`,
          )
          return
        }

        // Legacy bus events — still published in parallel via the dual-write
        // in processor.ts / status.ts and the EventV2 bridge.  Kept as a
        // safety net until upstream removes them.
        case "message.part.updated": {
          const part = props["part"] as { type?: string; sessionID?: string } | undefined
          if (part?.type === "step-finish") {
            const sid = (props["sessionID"] ?? part.sessionID) as string | undefined
            releaseFor(sid, "step-finish")
          }
          return
        }
        case "session.idle":
          releaseFor(props["sessionID"] as string | undefined, "session.idle")
          return
        case "session.error": {
          const sid = props["sessionID"] as string | undefined
          const err = props["error"] as { name?: string; message?: string } | undefined
          log(`event    session=${shortID(sid)} session.error name=${err?.name ?? "?"} msg=${(err?.message ?? "").slice(0, 100)}`)
          releaseFor(sid, "session.error")
          return
        }
        case "session.deleted": {
          const sid = (props["info"]?.id ?? props["sessionID"]) as string | undefined
          releaseFor(sid, "session.deleted")
          return
        }
        case "session.status": {
          const sid = props["sessionID"] as string | undefined
          const status = props["status"] as { type?: string; attempt?: number; message?: string; next?: number } | undefined
          if (status?.type === "retry") {
            log(
              `event    session=${shortID(sid)} session.status type=retry attempt=${status.attempt ?? "?"} msg=${(status.message ?? "").slice(0, 100)}`,
            )
          }
          return
        }
        case "session.created": {
          const info = props["info"] as { id?: string; parentID?: string; agent?: string } | undefined
          log(
            `event    session=${shortID(info?.id)} session.created parent=${shortID(info?.parentID)} agent=${info?.agent ?? "?"}`,
          )
          return
        }
      }
    },
  }
}

export default ConcurrencyLimitPlugin
