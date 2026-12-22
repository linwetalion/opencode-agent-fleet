// Server part of Agent Fleet: registers the RPC surface (used by the TUI and Desktop UIs) and
// fleet_* tools (used by any agent), then wires them to the FleetEngine.
import { Plugin } from "@opencode/plugin"
import { FleetRpc } from "./rpc.js"
import { FleetEngine } from "./engine.js"
import { disablePlugin } from "./config.mjs"
import { errorText, formatCost, formatElapsed, formatModelKey, formatTokens, truncate, unwrap } from "./util.js"

type AnyInput = Record<string, any>

function laneLine(lane: any, now: number): string {
  const parts: string[] = []
  parts.push(`[${lane.status}]`)
  parts.push(lane.id)
  parts.push(`"${truncate(lane.title, 48)}"`)
  if (lane.modelLabel) parts.push(`model=${lane.modelLabel}`)
  else if (lane.model) parts.push(`model=${formatModelKey(lane.model)}`)
  const elapsed = formatElapsed(lane, now)
  if (elapsed) parts.push(`elapsed=${elapsed}`)
  const cost = formatCost(lane.cost)
  if (cost) parts.push(`cost=${cost}`)
  if (lane.pendingPermission) parts.push("needs-permission")
  if (lane.error) parts.push(`error=${truncate(lane.error, 160)}`)
  if (lane.sessionID) parts.push(`session=${lane.sessionID}`)
  return parts.join(" ")
}

function laneBlock(lane: any, now: number, withOutput = false): string {
  const lines = [laneLine(lane, now)]
  if (lane.prompt) lines.push(`  prompt: ${truncate(lane.prompt.replace(/\s+/g, " "), 200)}`)
  if (withOutput && lane.output) {
    const out = lane.output.length > 1200 ? lane.output.slice(0, 1200) + "…" : lane.output
    lines.push("  output:")
    lines.push(String(out).split(/\r?\n/).map((l: string) => "    " + l).join("\n"))
  }
  return lines.join("\n")
}

function statusText(snapshot: any, includeFinished: boolean): string {
  const now = Date.now()
  const lanes = (snapshot.lanes ?? []).filter((l: any) => includeFinished || !["succeeded", "failed", "stopped"].includes(l.status))
  const stats = snapshot.stats ?? {}
  const header = `Agent Fleet: ${stats.active ?? 0} active, ${stats.queued ?? 0} queued, ${stats.succeeded ?? 0} succeeded, ${stats.failed ?? 0} failed, ${stats.stopped ?? 0} stopped (total ${stats.total ?? 0})`
  if (lanes.length === 0) return header + "\nNo lanes" + (includeFinished ? "." : " are active.")
  return header + "\n" + lanes.map((l: any) => laneLine(l, now)).join("\n")
}

export default Plugin.define({
  id: "opencode-agent-fleet",
  async setup(ctx: any) {
    const engine = new FleetEngine(ctx, ctx.options ?? {})
    // RPC outputs are validated as JSON values: strip undefined object properties (e.g. optional settings).
    const toJsonValue = (value: any) => {
      try {
        return JSON.parse(JSON.stringify(value))
      } catch {
        return { ok: false, error: "Response was not JSON-serializable" }
      }
    }
    const guard = (fn: (input: AnyInput) => Promise<any>) => async (input: AnyInput) => {
      try {
        const result = await fn(input && typeof input === "object" ? input : {})
        return toJsonValue(result ?? { ok: true })
      } catch (err) {
        return { ok: false, error: errorText(err) }
      }
    }

    const registration = await ctx.rpc.register(FleetRpc, {
      status: guard(async () => engine.status()),
      launch: guard(async (input) => engine.launch(input)),
      send: guard(async (input) => engine.send(input)),
      stop: guard(async (input) => engine.stop(input)),
      retry: guard(async (input) => engine.retry(input)),
      setModel: guard(async (input) => engine.setModel(input)),
      move: guard(async (input) => engine.move(input)),
      remove: guard(async (input) => engine.remove(input)),
      clear: guard(async (input) => engine.clear(input)),
      wait: guard(async (input) => engine.wait(input)),
      catalog: guard(async () => ({ ok: true, ...(await engine.getCatalog()) })),
      settings: guard(async (input) => engine.updateSettings(input)),
      disable: guard(async () => disablePlugin({ env: process.env, directory: ctx?.location?.directory })),
    })
    engine.attachRpc(registration)
    await engine.init()

    const toolRegistration = await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "fleet_launch",
        description:
          "Launch parallel OpenCode agents (sessions) on any connected model. Give a shared `prompt` with `count`, or separate `tasks`. Use `models` (e.g. [\"deepseek/deepseek-chat\", \"zhipu/glm-5.3\"]) to spread lanes across different providers/models; omit model to use the settings default or the calling session's model. Returns lane ids immediately unless `wait` is true.",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "Task prompt shared by every lane." },
            count: { type: "number", description: "Number of parallel lanes for `prompt` (1-50)." },
            tasks: {
              type: "array",
              description: "Per-lane tasks. Each item may be a prompt string or an object { prompt, title?, model?, agent?, files?, directory?, group? }.",
              items: {},
            },
            model: { type: "string", description: "One model for every lane, as provider/model or provider/model#variant." },
            models: { type: "array", items: { type: "string" }, description: "Model pool, assigned round-robin across lanes." },
            agent: { type: "string", description: "OpenCode agent id for the lanes (for example build or plan)." },
            group: { type: "string", description: "Group name used to organize lanes in the fleet board." },
            files: { type: "array", items: { type: "string" }, description: "Files attached to every lane's prompt." },
            directory: { type: "string", description: "Working directory for the lanes (defaults to the current project)." },
            concurrency: { type: "number", description: "Maximum lanes running at once (1-16)." },
            wait: { type: "boolean", description: "Wait for every launched lane to finish before returning." },
            timeoutSec: { type: "number", description: "Timeout for `wait` in seconds (default 300)." },
          },
          additionalProperties: false,
        },
        execute: async (input: AnyInput, context: any) => {
          const payload: AnyInput = { ...(input ?? {}) }
          // Inherit the calling session's model when the caller did not choose one.
          if (payload.model === undefined && payload.models === undefined && !Array.isArray(payload.tasks)) {
            try {
              const parent: any = unwrap(await ctx.session.get({ sessionID: context?.sessionID }))
              if (parent?.model) {
                payload.model = formatModelKey(parent.model)
              }
            } catch {
              /* inherit is best-effort */
            }
          }
          const res = await engine.launch(payload)
          if (!res.ok) return { content: `fleet_launch failed: ${res.error ?? "unknown error"}` }
          const lanes = res.lanes ?? []
          const now = Date.now()
          const lines = [`Launched ${lanes.length} lane(s) (run ${res.runId}).`]
          if (payload.wait === true) lines.push(`Layout: finished or timed out after waiting.`)
          for (const lane of lanes) lines.push(laneBlock(lane, now, payload.wait === true))
          return { content: lines.join("\n"), metadata: { runId: res.runId, laneIDs: lanes.map((l: any) => l.id) } }
        },
      })

      editor.add({
        name: "fleet_status",
        description: "Show Agent Fleet lanes: status, model, elapsed time, cost and errors. Use all=true to include finished lanes.",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            all: { type: "boolean", description: "Include finished (succeeded/failed/stopped) lanes." },
            id: { type: "string", description: "Show one lane including its output excerpt." },
          },
          additionalProperties: false,
        },
        execute: async (input: AnyInput) => {
          const snapshot = engine.status()
          if (input?.id) {
            const lane = snapshot.lanes.find((l: any) => l.id === input.id)
            if (!lane) return { content: `No lane with id "${input.id}".` }
            return { content: laneBlock(lane, Date.now(), true) }
          }
          return { content: statusText(snapshot, input?.all === true) }
        },
      })

      editor.add({
        name: "fleet_wait",
        description:
          "Wait until fleet lanes finish, then return their status and output excerpts. Pass ids, a single id, or all=true for every non-finished lane.",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Single lane id to wait for." },
            ids: { type: "array", items: { type: "string" }, description: "Lane ids to wait for." },
            all: { type: "boolean", description: "Wait for every active/queued lane." },
            timeoutSec: { type: "number", description: "Maximum wait in seconds (default 300)." },
          },
          additionalProperties: false,
        },
        execute: async (input: AnyInput, context: any) => {
          const controller = new AbortController()
          const onAbort = () => controller.abort()
          context?.signal?.addEventListener?.("abort", onAbort)
          try {
            const res = await engine.wait(input)
            const now = Date.now()
            const lanes = res.lanes ?? []
            const lines = [res.timedOut ? "Timed out waiting; current state:" : "Lanes settled:"]
            for (const lane of lanes) lines.push(laneBlock(lane, now, true))
            return { content: lines.join("\n") }
          } finally {
            context?.signal?.removeEventListener?.("abort", onAbort)
          }
        },
      })

      editor.add({
        name: "fleet_send",
        description: "Send a follow-up message (optionally with files) to a fleet lane; resumes finished lanes and queues onto running ones.",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Lane id." },
            text: { type: "string", description: "Message text." },
            files: { type: "array", items: { type: "string" }, description: "Files to attach." },
            delivery: { type: "string", enum: ["queue", "steer"], description: "queue (default) or steer (interrupt the current turn)." },
          },
          required: ["id", "text"],
          additionalProperties: false,
        },
        execute: async (input: AnyInput) => {
          const res = await engine.send(input)
          if (!res.ok) return { content: `fleet_send failed: ${res.error ?? "unknown error"}` }
          return { content: `Sent to ${res.lane.id} (${res.lane.status}).` }
        },
      })

      editor.add({
        name: "fleet_stop",
        description: "Stop one fleet lane (id) or every active/queued lane (all=true).",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Lane id to stop." },
            all: { type: "boolean", description: "Stop every active and queued lane." },
          },
          additionalProperties: false,
        },
        execute: async (input: AnyInput) => {
          const res = await engine.stop(input)
          if (res.ok) return { content: `Stopped: ${(res.stopped ?? []).join(", ") || "nothing"}.` }
          return { content: `fleet_stop: stopped ${(res.stopped ?? []).join(", ") || "nothing"}${res.error ? `; ${res.error}` : ""}` }
        },
      })

      editor.add({
        name: "fleet_retry",
        description: "Retry a finished or failed fleet lane by cloning its prompt, files and model into a new queued lane (optionally with another model).",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Lane id to retry." },
            model: { type: "string", description: "Optional different model (provider/model)." },
          },
          required: ["id"],
          additionalProperties: false,
        },
        execute: async (input: AnyInput) => {
          const res = await engine.retry(input)
          if (!res.ok) return { content: `fleet_retry failed: ${res.error ?? "unknown error"}` }
          return { content: `Retrying as ${res.lane.id} (${res.lane.title}).` }
        },
      })

      editor.add({
        name: "fleet_models",
        description: "List models connected to OpenCode that fleet lanes can use (server reports provider/model keys plus display names), optionally filtered by query.",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Case-insensitive filter over provider, model id and name." },
            limit: { type: "number", description: "Maximum lines to return (default 80)." },
          },
          additionalProperties: false,
        },
        execute: async (input: AnyInput) => {
          const catalog = await engine.getCatalog()
          const q = String(input?.query ?? "").trim().toLowerCase()
          const limit = Math.min(400, Math.max(1, Number(input?.limit) || 80))
          const models = catalog.models.filter((m) => !q || `${m.providerID}/${m.modelID} ${m.name}`.toLowerCase().includes(q))
          const lines = models.slice(0, limit).map((m) => `${m.providerID}/${m.modelID} — ${m.name}`)
          if (models.length > limit) lines.push(`… and ${models.length - limit} more; narrow with query.`)
          const header = `Connected chat models: ${models.length}${catalog.defaultModel ? ` (default: ${catalog.defaultModel})` : ""}`
          return { content: [header, ...(lines.length ? lines : ["No matching models."])].join("\n") }
        },
      })
    })

    return async () => {
      try {
        await engine.dispose()
      } catch {
        /* ignore */
      }
      try {
        await toolRegistration?.dispose?.()
      } catch {
        /* ignore */
      }
      try {
        await registration?.dispose?.()
      } catch {
        /* ignore */
      }
    }
  },
})
