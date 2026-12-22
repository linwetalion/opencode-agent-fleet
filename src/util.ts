// Pure helpers shared by the server engine, the TUI and the tests.
import type { ModelRef } from "./types.js"

export function nowMs(): number {
  return Date.now()
}

export function newId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${Date.now().toString(36)}${rand}`
}

/** Older and newer OpenCode server builds wrap some client results in `{ data }` / `{ output }`. */
export function unwrap<T = any>(value: any): T {
  let current = value
  for (let depth = 0; depth < 4; depth++) {
    if (!current || typeof current !== "object" || Array.isArray(current)) break
    const keys = Object.keys(current)
    if ("data" in current && (keys.length <= 3 || keys.every((k) => ["data", "location", "cursor", "output"].includes(k)))) {
      current = current.data
      continue
    }
    if ("output" in current && keys.includes("output") && keys.every((k) => ["output", "location", "ok"].includes(k))) {
      current = current.output
      continue
    }
    break
  }
  return current as T
}

/** Extracts an array from any of the list shapes OpenCode has used across V2 releases. */
export function unwrapList<T = any>(value: any): T[] {
  const out = unwrap<any>(value)
  if (Array.isArray(out)) return out
  if (out && Array.isArray(out.items)) return out.items
  if (out && Array.isArray(out.data)) return out.data
  if (value && Array.isArray(value.data)) return value.data
  return []
}

export function clampInt(value: any, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function truncate(text: string, max: number): string {
  const s = String(text ?? "")
  if (s.length <= max) return s
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + "…"
}

export function firstLine(text: string, max: number): string {
  const line = String(text ?? "").trim().split(/\r?\n/).find((l) => l.trim().length > 0) ?? ""
  return truncate(line.trim(), max)
}

export function formatModelKey(model: { providerID?: string; id?: string; modelID?: string; variant?: string } | undefined | null): string {
  if (!model || !model.providerID) return ""
  const id = model.id ?? model.modelID ?? ""
  return `${model.providerID}/${id}${model.variant ? "#" + model.variant : ""}`
}

export interface ParsedModel {
  model?: ModelRef
  error?: string
}

/**
 * Resolves `provider/model`, `provider/model#variant`, a bare unique model id, or an object
 * into a ModelRef. Any provider connected to OpenCode is accepted — nothing is Claude/OpenAI specific.
 */
export function parseModelSpec(spec: any, catalog: Array<{ providerID: string; modelID?: string; id?: string; name?: string }> = []): ParsedModel {
  if (spec === undefined || spec === null || spec === "") return {}
  if (typeof spec === "object") {
    const providerID = spec.providerID ?? spec.provider ?? (typeof spec.key === "string" ? spec.key.split("/")[0] : undefined)
    const id = spec.id ?? spec.modelID ?? spec.model ?? (typeof spec.key === "string" ? String(spec.key).replace(/^[^/]+\//, "").split("#")[0] : undefined)
    const variant = spec.variant
    if (!providerID || !id) return { error: "Model object needs providerID and id (for example { providerID: 'deepseek', id: 'deepseek-chat' })" }
    return { model: { providerID: String(providerID), id: String(id), ...(variant ? { variant: String(variant) } : {}) } }
  }
  let raw = String(spec).trim()
  if (!raw) return {}
  let variant: string | undefined
  const hash = raw.lastIndexOf("#")
  if (hash > 0) {
    variant = raw.slice(hash + 1).trim() || undefined
    raw = raw.slice(0, hash)
  }
  if (!raw.includes("/")) {
    const matches = catalog.filter((m) => (m.modelID ?? m.id) === raw || m.name === raw)
    if (matches.length === 1) {
      const m = matches[0]
      return { model: { providerID: m.providerID, id: String(m.modelID ?? m.id), ...(variant ? { variant } : {}) } }
    }
    if (matches.length > 1) {
      const list = matches.slice(0, 6).map((m) => `${m.providerID}/${m.modelID ?? m.id}`).join(", ")
      return { error: `Model "${raw}" exists in several providers (${list}); write provider/model instead.` }
    }
    return { error: `Model "${raw}" needs a provider prefix, for example "deepseek/${raw}" or "openrouter/${raw}".` }
  }
  const slash = raw.indexOf("/")
  const providerID = raw.slice(0, slash).trim()
  const id = raw.slice(slash + 1).trim()
  if (!providerID || !id) return { error: `Invalid model "${String(spec)}"; use provider/model.` }
  return { model: { providerID, id, ...(variant ? { variant } : {}) } }
}

export function modelLabel(model: ModelRef | undefined | null, catalog: Array<{ providerID: string; modelID?: string; id?: string; name?: string }> = []): string {
  if (!model || !model.providerID) return "Default model"
  const id = model.id
  const found = catalog.find((m) => m.providerID === model.providerID && (m.modelID ?? m.id) === id)
  const base = found?.name ? `${found.name} · ${model.providerID}/${id}` : `${model.providerID}/${id}`
  return model.variant ? `${base}#${model.variant}` : base
}

export function formatElapsed(lane: { status?: string; startedAt?: number; finishedAt?: number; createdAt?: number }, now = Date.now()): string {
  const start = lane.startedAt ?? lane.createdAt
  if (!start) return ""
  const end = lane.finishedAt ?? (lane.status === "succeeded" || lane.status === "failed" || lane.status === "stopped" ? now : now)
  const ms = Math.max(0, end - start)
  if (ms < 1000) return `${ms}ms`
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

export function formatCost(cost: any): string {
  const n = typeof cost === "number" ? cost : Number(cost ?? 0)
  if (!Number.isFinite(n) || n <= 0) return ""
  if (n < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toFixed(2)}`
}

export function formatTokens(tokens: any): string {
  if (!tokens || typeof tokens !== "object") return ""
  const input = Number(tokens.input ?? 0)
  const output = Number(tokens.output ?? 0)
  if (!Number.isFinite(input) && !Number.isFinite(output)) return ""
  if (input <= 0 && output <= 0) return ""
  const fmt = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v))
  return `${fmt(input || 0)} in / ${fmt(output || 0)} out`
}

export function errorText(error: any): string {
  if (!error) return "Unknown error"
  if (typeof error === "string") return error
  if (typeof error === "object") {
    const parts: string[] = []
    if (error.type && typeof error.type === "string") parts.push(error.type)
    if (error.message && typeof error.message === "string") parts.push(error.message)
    if (error.error && typeof error.error === "string") parts.push(error.error)
    if (parts.length) return truncate(parts.join(": "), 400)
    try {
      return truncate(JSON.stringify(error), 400)
    } catch {
      return String(error)
    }
  }
  return truncate(String(error), 400)
}

export function extractAssistantText(message: any): string {
  if (!message || typeof message !== "object") return ""
  const content = Array.isArray(message.content) ? message.content : []
  const texts: string[] = []
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") texts.push(part.text)
  }
  return texts.join("\n").trim()
}

export function sortLanes<T extends { group?: string; order?: number; createdAt?: number }>(lanes: T[], groups: string[] = []): T[] {
  const groupRank = (g: string | undefined) => {
    const idx = groups.indexOf(g ?? "")
    return idx >= 0 ? idx : groups.length + 1
  }
  return [...lanes].sort((a, b) => {
    const ga = groupRank(a.group)
    const gb = groupRank(b.group)
    if (ga !== gb) return ga - gb
    const ag = a.group ?? ""
    const bg = b.group ?? ""
    if (ag !== bg) return ag.localeCompare(bg)
    const ao = a.order ?? 0
    const bo = b.order ?? 0
    if (ao !== bo) return ao - bo
    return (a.createdAt ?? 0) - (b.createdAt ?? 0)
  })
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
