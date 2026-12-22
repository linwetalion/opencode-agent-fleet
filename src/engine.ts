// Fleet engine: launches parallel OpenCode sessions on any connected model, tracks their state,
// and exposes launch / send / stop / retry / reorder / remove / catalog operations.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import type { FleetCatalog, FleetCatalogAgent, FleetCatalogModel, FleetSettings, FleetState, FleetStats, Lane, LaneStatus, ModelRef } from "./types.js"
import { isActiveStatus, isFinalStatus } from "./types.js"
import {
  clampInt,
  errorText,
  extractAssistantText,
  firstLine,
  formatModelKey,
  modelLabel,
  newId,
  nowMs,
  parseModelSpec,
  sortLanes,
  truncate,
  unwrap,
  unwrapList,
} from "./util.js"

const DEFAULT_CONCURRENCY = 4
const MAX_LANES = 200
const OUTPUT_LIMIT = 1600
const PROMPT_LIMIT = 16000

const WATCHED_EVENTS = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.status",
  "session.deleted",
  "session.idle",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
])

function defaultSettings(options: Record<string, any> = {}): FleetSettings {
  return {
    concurrency: clampInt(options.maxConcurrency ?? options.concurrency, 1, 16, DEFAULT_CONCURRENCY),
    defaultModel: typeof options.defaultModel === "string" && options.defaultModel ? options.defaultModel : undefined,
    defaultAgent: typeof options.defaultAgent === "string" && options.defaultAgent ? options.defaultAgent : undefined,
  }
}

function emptyState(options: Record<string, any> = {}): FleetState {
  return { version: 1, lanes: [], groups: [], settings: defaultSettings(options) }
}

function normalizeState(raw: any, options: Record<string, any> = {}): FleetState {
  const base = emptyState(options)
  if (!raw || typeof raw !== "object") return base
  const lanes: Lane[] = Array.isArray(raw.lanes) ? raw.lanes.filter((l: any) => l && typeof l === "object" && l.id) : []
  const groups: string[] = Array.isArray(raw.groups) ? raw.groups.filter((g: any) => typeof g === "string" && g) : []
  const settings = { ...base.settings, ...(raw.settings && typeof raw.settings === "object" ? raw.settings : {}) }
  settings.concurrency = clampInt(settings.concurrency, 1, 16, DEFAULT_CONCURRENCY)
  const seen = new Set<string>()
  const cleanLanes: Lane[] = []
  for (const lane of lanes) {
    if (seen.has(lane.id)) continue
    seen.add(lane.id)
    const clean: Lane = {
      id: String(lane.id),
      runId: String(lane.runId ?? lane.id),
      title: String(lane.title ?? "Agent lane"),
      prompt: String(lane.prompt ?? ""),
      files: Array.isArray(lane.files) ? lane.files.map(String) : [],
      model: lane.model && lane.model.providerID && (lane.model.id || (lane.model as any).modelID)
        ? { providerID: String(lane.model.providerID), id: String(lane.model.id ?? (lane.model as any).modelID), ...(lane.model.variant ? { variant: String(lane.model.variant) } : {}) }
        : undefined,
      modelLabel: typeof lane.modelLabel === "string" ? lane.modelLabel : undefined,
      agent: typeof lane.agent === "string" && lane.agent ? lane.agent : undefined,
      directory: typeof lane.directory === "string" && lane.directory ? lane.directory : "",
      group: typeof lane.group === "string" && lane.group ? lane.group : "Default",
      status: (["queued", "starting", "running", "waiting", "succeeded", "failed", "stopped"] as LaneStatus[]).includes(lane.status) ? lane.status : "failed",
      sessionID: typeof lane.sessionID === "string" ? lane.sessionID : undefined,
      error: typeof lane.error === "string" ? lane.error : undefined,
      output: typeof lane.output === "string" ? lane.output : undefined,
      createdAt: Number(lane.createdAt) || nowMs(),
      startedAt: Number.isFinite(lane.startedAt) ? Number(lane.startedAt) : undefined,
      finishedAt: Number.isFinite(lane.finishedAt) ? Number(lane.finishedAt) : undefined,
      updatedAt: Number(lane.updatedAt) || nowMs(),
      order: Number.isFinite(lane.order) ? Number(lane.order) : 0,
      cost: Number.isFinite(lane.cost) ? Number(lane.cost) : undefined,
      tokens: lane.tokens && typeof lane.tokens === "object" ? lane.tokens : undefined,
      pendingPermission: lane.pendingPermission === true,
      stopRequested: lane.stopRequested === true,
    }
    if (!groups.includes(clean.group)) groups.push(clean.group)
    cleanLanes.push(clean)
  }
  return { version: 1, lanes: cleanLanes, groups, settings }
}

export class FleetEngine {
  readonly ctx: any
  private options: Record<string, any>
  private storageKey: string
  private state: FleetState = emptyState()
  private disposed = false
  private abort = new AbortController()
  private saveTimer: any = null
  private emitTimer: any = null
  private reconcileTimer: any = null
  private tracking = new Set<string>()
  private finalizing = new Set<string>()
  private waiters = new Set<() => void>()
  private rpcRegistration: any = null
  private started = false

  constructor(ctx: any, options: Record<string, any> = {}) {
    this.ctx = ctx
    this.options = options ?? {}
    const dir = String(ctx?.location?.directory ?? "")
    const suffix = dir ? createHash("sha1").update(dir).digest("hex").slice(0, 12) : "default"
    this.storageKey = `opencode-agent-fleet/state/v1/${suffix}`
    this.state = emptyState(this.options)
  }

  attachRpc(registration: any): void {
    this.rpcRegistration = registration
  }

  async init(): Promise<void> {
    if (this.started) return
    this.started = true
    try {
      const raw = await this.ctx.storage?.get?.(this.storageKey)
      this.state = normalizeState(raw, this.options)
    } catch (err) {
      console.log(`[agent-fleet] could not load stored state: ${errorText(err)}`)
      this.state = emptyState(this.options)
    }
    // Recover lanes that were active when the plugin unloaded: re-attach a wait driver, or requeue.
    for (const lane of this.state.lanes) {
      if (lane.status === "starting" && !lane.sessionID) {
        lane.status = "queued"
        lane.startedAt = undefined
      } else if (isActiveStatus(lane.status) && lane.sessionID) {
        lane.updatedAt = nowMs()
        this.trackLane(lane.id)
      }
    }
    this.startEventLoop()
    this.reconcileTimer = setInterval(() => void this.reconcileActive(), 5000)
    void this.dispatch()
    this.notify()
  }

  private startEventLoop(): void {
    const subscribe = this.ctx?.event?.subscribe
    if (typeof subscribe !== "function") return
    void (async () => {
      try {
        const stream = subscribe.call(this.ctx.event, { signal: this.abort.signal })
        for await (const ev of stream) {
          if (this.disposed) break
          if (ev && typeof ev.type === "string" && WATCHED_EVENTS.has(ev.type)) this.handleEvent(ev)
        }
      } catch (err) {
        if (!this.disposed && !this.abort.signal.aborted) {
          console.log(`[agent-fleet] event stream ended: ${errorText(err)}`)
        }
      }
    })()
  }

  private findLane(id: string): Lane | undefined {
    return this.state.lanes.find((l) => l.id === id)
  }

  private findLaneBySession(sessionID: string | undefined): Lane | undefined {
    if (!sessionID) return undefined
    return this.state.lanes.find((l) => l.sessionID === sessionID)
  }

  private laneCopy(lane: Lane): Lane {
    return { ...lane, files: [...lane.files], model: lane.model ? { ...lane.model } : undefined, tokens: lane.tokens ? { ...lane.tokens } : undefined }
  }

  private stats(): FleetStats {
    const s: FleetStats = { total: this.state.lanes.length, active: 0, queued: 0, running: 0, waiting: 0, succeeded: 0, failed: 0, stopped: 0 }
    for (const lane of this.state.lanes) {
      if (lane.status === "queued") s.queued++
      else if (lane.status === "running" || lane.status === "starting") s.running++
      else if (lane.status === "waiting") s.waiting++
      else if (lane.status === "succeeded") s.succeeded++
      else if (lane.status === "failed") s.failed++
      else if (lane.status === "stopped") s.stopped++
    }
    s.active = s.running + s.waiting
    return s
  }

  private orderedLanes(): Lane[] {
    return sortLanes(this.state.lanes, this.state.groups)
  }

  private nextOrder(group: string): number {
    let max = -1
    for (const lane of this.state.lanes) if (lane.group === group && lane.order > max) max = lane.order
    return max + 1
  }

  private prune(): void {
    if (this.state.lanes.length <= MAX_LANES) return
    const finished = this.orderedLanes().filter((l) => isFinalStatus(l.status))
    const excess = this.state.lanes.length - MAX_LANES
    const removeIds = new Set(finished.slice(0, excess).map((l) => l.id))
    if (removeIds.size) this.state.lanes = this.state.lanes.filter((l) => !removeIds.has(l.id))
  }

  private scheduleSave(): void {
    if (this.disposed) return
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.saveNow()
    }, 200)
  }

  async saveNow(): Promise<void> {
    if (!this.ctx?.storage?.set) return
    try {
      this.prune()
      await this.ctx.storage.set(this.storageKey, JSON.parse(JSON.stringify(this.state)))
    } catch (err) {
      console.log(`[agent-fleet] could not save state: ${errorText(err)}`)
    }
  }

  private notify(): void {
    if (this.disposed) return
    for (const resolve of Array.from(this.waiters)) {
      this.waiters.delete(resolve)
      resolve()
    }
    this.scheduleSave()
    if (this.rpcRegistration?.events?.emit) {
      if (!this.emitTimer) {
        this.emitTimer = setTimeout(() => {
          this.emitTimer = null
          try {
            void this.rpcRegistration?.events?.emit("changed", { at: nowMs() })
          } catch {
            /* event emission is best-effort */
          }
        }, 120)
      }
    }
  }

  private changed(timeoutMs = 500): Promise<void> {
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        this.waiters.delete(finish)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      this.waiters.add(finish)
    })
  }

  // ---- catalog (models / agents across every connected provider) -------------------------------

  async getCatalog(): Promise<FleetCatalog> {
    let modelsRaw: any = []
    try {
      modelsRaw = await this.ctx.model.list()
    } catch (err) {
      console.log(`[agent-fleet] model list failed: ${errorText(err)}`)
    }
    const rawList = unwrapList<any>(modelsRaw)
    const models: FleetCatalogModel[] = []
    const seen = new Set<string>()
    for (const m of rawList) {
      if (!m || typeof m !== "object") continue
      const providerID = String(m.providerID ?? "")
      const modelID = String(m.modelID ?? m.id ?? "")
      if (!providerID || !modelID) continue
      if (m.enabled === false) continue
      if (m.type && m.type !== "chat") continue
      if (m.capabilities && m.capabilities.tools === false && m.capabilities.input && !m.capabilities.input.includes("text")) continue
      const key = `${providerID}/${modelID}`
      if (seen.has(key)) continue
      seen.add(key)
      const name = String(m.name ?? modelID)
      models.push({
        providerID,
        modelID,
        id: modelID,
        name,
        label: `${providerID}/${name} (${modelID})`,
        providerName: typeof m.providerName === "string" ? m.providerName : undefined,
      })
    }
    models.sort((a, b) => a.providerID.localeCompare(b.providerID) || a.name.localeCompare(b.name))

    let defaultModel: string | undefined
    try {
      const def = unwrap<any>(await this.ctx.model.default())
      if (def && def.providerID && (def.modelID || def.id)) defaultModel = `${def.providerID}/${def.modelID ?? def.id}`
    } catch {
      /* ignore */
    }

    let agentsRaw: any = []
    try {
      agentsRaw = await this.ctx.agent.list()
    } catch {
      /* ignore */
    }
    const agents: FleetCatalogAgent[] = []
    for (const a of unwrapList<any>(agentsRaw)) {
      if (!a || typeof a !== "object" || !a.id) continue
      if (a.hidden === true) continue
      if (a.mode === "subagent") continue
      agents.push({
        id: String(a.id),
        name: String(a.name ?? a.id),
        description: typeof a.description === "string" ? a.description : undefined,
        mode: typeof a.mode === "string" ? a.mode : undefined,
      })
    }
    return {
      models,
      agents,
      defaultModel: defaultModel ?? this.state.settings.defaultModel,
      defaultAgent: this.state.settings.defaultAgent,
    }
  }

  // ---- public operations ------------------------------------------------------------------------

  status(): any {
    return {
      ok: true,
      plugin: "opencode-agent-fleet",
      lanes: this.orderedLanes().map((l) => this.laneCopy(l)),
      groups: [...this.state.groups],
      stats: this.stats(),
      settings: { ...this.state.settings },
      directory: this.ctx?.location?.directory ?? "",
      now: nowMs(),
    }
  }

  async launch(input: any): Promise<any> {
    const rawInput = input && typeof input === "object" ? input : {}
    const catalog = await this.getCatalog()
    let specs: Array<{ prompt: string; title?: string; model?: any; agent?: string; files?: string[]; directory?: string; group?: string }> = []
    if (Array.isArray(rawInput.tasks) && rawInput.tasks.length > 0) {
      for (const task of rawInput.tasks) {
        if (typeof task === "string") {
          if (task.trim()) specs.push({ prompt: task })
        } else if (task && typeof task === "object" && typeof task.prompt === "string" && task.prompt.trim()) {
          specs.push({
            prompt: task.prompt,
            title: typeof task.title === "string" ? task.title : undefined,
            model: task.model,
            agent: typeof task.agent === "string" ? task.agent : undefined,
            files: Array.isArray(task.files) ? task.files.map(String) : undefined,
            directory: typeof task.directory === "string" ? task.directory : undefined,
            group: typeof task.group === "string" ? task.group : undefined,
          })
        }
      }
      const count = clampInt(rawInput.count, 1, 50, 0)
      if (count > 1) {
        const base = specs
        specs = []
        for (let i = 0; i < count; i++) specs.push(...base.map((s) => ({ ...s })))
      }
    } else if (typeof rawInput.prompt === "string" && rawInput.prompt.trim()) {
      const count = clampInt(rawInput.count, 1, 50, 1)
      for (let i = 0; i < count; i++) specs.push({ prompt: rawInput.prompt })
    }
    if (specs.length === 0) return { ok: false, error: "Nothing to launch: pass `prompt` or `tasks`." }
    if (specs.length > 50) return { ok: false, error: "Too many lanes in one launch (maximum 50)." }

    const modelPoolRaw: any[] = Array.isArray(rawInput.models) && rawInput.models.length > 0
      ? rawInput.models
      : rawInput.model !== undefined && rawInput.model !== null && rawInput.model !== ""
        ? [rawInput.model]
        : []
    const resolvedPool: ModelRef[] = []
    for (const spec of modelPoolRaw) {
      const parsed = parseModelSpec(spec, catalog.models)
      if (parsed.error) return { ok: false, error: parsed.error }
      if (parsed.model) resolvedPool.push(parsed.model)
    }
    const fallbackSpec = rawInput.model ?? this.state.settings.defaultModel
    let fallbackModel: ModelRef | undefined
    if (fallbackSpec !== undefined && fallbackSpec !== null && fallbackSpec !== "") {
      const parsed = parseModelSpec(fallbackSpec, catalog.models)
      if (parsed.error) return { ok: false, error: parsed.error }
      fallbackModel = parsed.model
    }

    if (rawInput.concurrency !== undefined) {
      this.state.settings.concurrency = clampInt(rawInput.concurrency, 1, 16, this.state.settings.concurrency)
    }

    const baseDir = path.resolve(String(this.ctx?.location?.directory ?? process.cwd()))
    const runId = newId("run")
    const created: Lane[] = []
    const now = nowMs()
    const inputFiles = Array.isArray(rawInput.files) ? rawInput.files.map(String) : []

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]
      let model: ModelRef | undefined
      let label: string | undefined
      if (spec.model !== undefined && spec.model !== null && spec.model !== "") {
        const parsed = parseModelSpec(spec.model, catalog.models)
        if (parsed.error) return { ok: false, error: parsed.error }
        model = parsed.model
      } else if (rawInput.models === undefined && rawInput.model !== undefined && rawInput.model !== null && rawInput.model !== "" && rawInput.tasks) {
        model = fallbackModel
      } else if (resolvedPool.length > 0) {
        model = resolvedPool[i % resolvedPool.length]
      } else if (fallbackModel) {
        model = fallbackModel
      }
      if (model) label = modelLabel(model, catalog.models)
      const directory = path.resolve(baseDir, String(spec.directory ?? rawInput.directory ?? "."))
      const group = String(spec.group ?? rawInput.group ?? "Default").trim().slice(0, 40) || "Default"
      if (!this.state.groups.includes(group)) this.state.groups.push(group)
      const prompt = String(spec.prompt).slice(0, PROMPT_LIMIT)
      const title = truncate(String(spec.title ?? "").trim() || firstLine(prompt, 48) || "Agent lane", 72)
      const lane: Lane = {
        id: newId("ln"),
        runId,
        title,
        prompt,
        files: [...inputFiles, ...(spec.files ?? [])],
        model: model ? { ...model } : undefined,
        modelLabel: label,
        agent: spec.agent ?? (typeof rawInput.agent === "string" ? rawInput.agent : this.state.settings.defaultAgent),
        directory,
        group,
        status: "queued",
        createdAt: now + i,
        updatedAt: now + i,
        order: this.nextOrder(group),
      }
      this.state.lanes.push(lane)
      created.push(lane)
    }

    this.notify()
    void this.dispatch()
    const ids = created.map((l) => l.id)
    if (rawInput.wait === true) {
      const timeoutSec = clampInt(rawInput.timeoutSec, 1, 3600, 300)
      await this.waitFor(ids, timeoutSec * 1000)
    }
    return {
      ok: true,
      runId,
      lanes: created.map((l) => this.laneCopy(this.findLane(l.id) ?? l)),
    }
  }

  private async dispatch(): Promise<void> {
    if (this.disposed) return
    const concurrency = clampInt(this.state.settings.concurrency, 1, 16, DEFAULT_CONCURRENCY)
    let active = this.state.lanes.filter((l) => isActiveStatus(l.status)).length
    if (active >= concurrency) return
    const queued = this.state.lanes.filter((l) => l.status === "queued").sort((a, b) => a.createdAt - b.createdAt || a.order - b.order)
    for (const lane of queued) {
      if (active >= concurrency) break
      if (lane.status !== "queued") continue
      lane.status = "starting"
      lane.updatedAt = nowMs()
      active++
      this.notify()
      void this.startLane(lane.id)
    }
  }

  private filesToPromptFiles(files: string[]): Array<{ uri: string; name?: string }> {
    const out: Array<{ uri: string; name?: string }> = []
    for (const file of files) {
      const raw = String(file ?? "").trim()
      if (!raw) continue
      try {
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) out.push({ uri: raw })
        else {
          const abs = path.resolve(raw)
          out.push({ uri: pathToFileURL(abs).href, name: path.basename(abs) })
        }
      } catch {
        /* skip malformed path */
      }
    }
    return out
  }

  private async startLane(laneId: string): Promise<void> {
    const lane = this.findLane(laneId)
    if (!lane || this.disposed) return
    try {
      const createInput: any = {
        title: lane.title.slice(0, 80),
        location: { directory: lane.directory || this.ctx.location?.directory },
      }
      if (lane.model) createInput.model = { ...lane.model }
      if (lane.agent) createInput.agent = lane.agent
      const created: any = unwrap<any>(await this.ctx.session.create(createInput))
      if (!created || typeof created.id !== "string") throw new Error("session.create returned no session id")
      if (this.disposed || !this.findLane(laneId)) {
        try {
          await this.ctx.session.remove({ sessionID: created.id })
        } catch {
          /* ignore */
        }
        return
      }
      lane.sessionID = created.id
      lane.startedAt = nowMs()
      lane.updatedAt = nowMs()
      if (created.model && created.model.providerID && !lane.model) {
        lane.model = { providerID: created.model.providerID, id: created.model.id ?? created.model.modelID, ...(created.model.variant ? { variant: created.model.variant } : {}) }
      }
      this.notify()
      const promptInput: any = {
        sessionID: created.id,
        text: lane.prompt,
        delivery: "queue",
      }
      const files = this.filesToPromptFiles(lane.files)
      if (files.length) promptInput.files = files
      await this.ctx.session.prompt(promptInput)
      if (this.disposed) return
      const current = this.findLane(laneId)
      if (!current) return
      if (current.status !== "stopped" && current.status !== "failed") current.status = "running"
      current.updatedAt = nowMs()
      this.notify()
      this.trackLane(laneId)
    } catch (err) {
      const current = this.findLane(laneId)
      if (!current || this.disposed) return
      current.status = "failed"
      current.error = errorText(err)
      current.finishedAt = nowMs()
      current.updatedAt = nowMs()
      this.notify()
      void this.dispatch()
    }
  }

  /** Attaches a wait driver to a lane's session. Safe to call repeatedly. */
  private trackLane(laneId: string): void {
    if (this.tracking.has(laneId) || this.disposed) return
    const lane = this.findLane(laneId)
    if (!lane?.sessionID) return
    if (isFinalStatus(lane.status)) return
    if (typeof this.ctx?.session?.wait !== "function") return
    this.tracking.add(laneId)
    void (async () => {
      try {
        await this.ctx.session.wait({ sessionID: lane.sessionID })
        if (!this.disposed) await this.finalizeLane(laneId)
      } catch (err) {
        if (!this.disposed) {
          const current = this.findLane(laneId)
          if (current && !isFinalStatus(current.status)) {
            // The session may have vanished; let reconcile/finalize decide the outcome.
            await this.finalizeLane(laneId, errorText(err))
          }
        }
      } finally {
        this.tracking.delete(laneId)
      }
    })()
  }

  private async finalizeLane(laneId: string, fallbackError?: string): Promise<void> {
    if (this.finalizing.has(laneId) || this.disposed) return
    const lane = this.findLane(laneId)
    if (!lane || !lane.sessionID) return
    if (isFinalStatus(lane.status) && lane.finishedAt) return
    this.finalizing.add(laneId)
    try {
      let info: any
      try {
        info = unwrap<any>(await this.ctx.session.get({ sessionID: lane.sessionID }))
      } catch {
        info = undefined
      }
      let messages: any[] = []
      try {
        const raw = await this.ctx.session.context({ sessionID: lane.sessionID })
        messages = unwrapList<any>(raw)
      } catch {
        messages = []
      }
      const lastAssistant = [...messages].reverse().find((m: any) => m && m.type === "assistant")
      const text = extractAssistantText(lastAssistant)
      const outcome = info?.outcome
      const current = this.findLane(laneId)
      if (!current) return
      current.cost = Number.isFinite(info?.cost) ? Number(info.cost) : current.cost
      if (info?.tokens && typeof info.tokens === "object") {
        current.tokens = {
          input: Number(info.tokens.input ?? 0),
          output: Number(info.tokens.output ?? 0),
          reasoning: Number(info.tokens.reasoning ?? 0),
        }
      }
      if (text) current.output = truncate(text, OUTPUT_LIMIT)
      let status: LaneStatus
      if (current.stopRequested || outcome === "interrupted") status = "stopped"
      else if (outcome === "failed" || lastAssistant?.error || lastAssistant?.finish === "error") status = "failed"
      else if (outcome === "succeeded") status = "succeeded"
      else if (info === undefined && fallbackError) status = "failed"
      else if (lastAssistant || text) status = "succeeded"
      else status = "failed"
      current.status = status
      current.pendingPermission = false
      current.finishedAt = nowMs()
      current.updatedAt = nowMs()
      if (status === "failed") {
        const rawError = lastAssistant?.error ?? info?.error ?? fallbackError
        current.error = rawError ? errorText(rawError) : current.error ?? "The agent run failed."
      } else if (status === "succeeded" || status === "stopped") {
        current.error = undefined
      }
      this.notify()
      void this.dispatch()
    } finally {
      this.finalizing.delete(laneId)
    }
  }

  private handleEvent(ev: any): void {
    const type = ev.type as string
    const data = ev.data && typeof ev.data === "object" ? ev.data : {}
    const lane = this.findLaneBySession(typeof data.sessionID === "string" ? data.sessionID : undefined)
    if (!lane) return
    const now = nowMs()
    switch (type) {
      case "session.execution.started": {
        if (!isFinalStatus(lane.status)) {
          lane.status = "running"
          lane.startedAt = lane.startedAt ?? now
          lane.pendingPermission = false
          lane.updatedAt = now
          this.notify()
        }
        break
      }
      case "session.execution.succeeded": {
        void this.finalizeLane(lane.id)
        break
      }
      case "session.execution.failed": {
        if (data.error) lane.error = errorText(data.error)
        void this.finalizeLane(lane.id)
        break
      }
      case "session.execution.interrupted": {
        lane.stopRequested = true
        void this.finalizeLane(lane.id)
        break
      }
      case "permission.asked": {
        lane.pendingPermission = true
        if (!isFinalStatus(lane.status)) lane.status = "waiting"
        lane.updatedAt = now
        this.notify()
        break
      }
      case "permission.replied": {
        lane.pendingPermission = false
        if (lane.status === "waiting") lane.status = "running"
        lane.updatedAt = now
        this.notify()
        break
      }
      case "form.created": {
        lane.pendingPermission = true
        if (!isFinalStatus(lane.status)) lane.status = "waiting"
        lane.updatedAt = now
        this.notify()
        break
      }
      case "form.replied":
      case "form.cancelled": {
        lane.pendingPermission = false
        if (lane.status === "waiting") lane.status = "running"
        lane.updatedAt = now
        this.notify()
        break
      }
      case "session.deleted": {
        if (!isFinalStatus(lane.status)) {
          lane.status = "failed"
          lane.error = "The OpenCode session was deleted."
          lane.finishedAt = now
          lane.updatedAt = now
          this.notify()
          void this.dispatch()
        }
        break
      }
      case "session.status":
      case "session.idle": {
        // Status events only wake reconciliation; execution.* and wait carry the real outcome.
        if (!isFinalStatus(lane.status) && !this.tracking.has(lane.id) && lane.sessionID) this.trackLane(lane.id)
        break
      }
    }
  }

  private async reconcileActive(): Promise<void> {
    if (this.disposed) return
    for (const lane of [...this.state.lanes]) {
      if (!isActiveStatus(lane.status)) continue
      if (lane.status === "starting" && !lane.sessionID) {
        if (lane.startedAt && nowMs() - lane.startedAt > 60_000) {
          lane.status = "failed"
          lane.error = "The lane did not start in time."
          lane.finishedAt = nowMs()
          lane.updatedAt = nowMs()
          this.notify()
          void this.dispatch()
        }
        continue
      }
      if (!lane.sessionID) continue
      try {
        const info: any = unwrap<any>(await this.ctx.session.get({ sessionID: lane.sessionID }))
        if (!info) {
          lane.status = "failed"
          lane.error = "Session not found."
          lane.finishedAt = nowMs()
          lane.updatedAt = nowMs()
          this.notify()
          void this.dispatch()
          continue
        }
        if (Number.isFinite(info.cost)) lane.cost = Number(info.cost)
        if (info.tokens && typeof info.tokens === "object") {
          lane.tokens = { input: Number(info.tokens.input ?? 0), output: Number(info.tokens.output ?? 0), reasoning: Number(info.tokens.reasoning ?? 0) }
        }
        if (info.outcome === "succeeded" || info.outcome === "failed" || info.outcome === "interrupted") {
          void this.finalizeLane(lane.id)
        } else if (!this.tracking.has(lane.id)) {
          this.trackLane(lane.id)
        }
      } catch {
        /* transient API error; try again next tick */
      }
    }
  }

  async send(input: any): Promise<any> {
    const id = String(input?.id ?? "")
    const text = typeof input?.text === "string" ? input.text : ""
    if (!id) return { ok: false, error: "Missing lane `id`." }
    if (!text.trim() && !(Array.isArray(input?.files) && input.files.length)) return { ok: false, error: "Missing message `text` or `files`." }
    const lane = this.findLane(id)
    if (!lane) return { ok: false, error: `No lane with id "${id}".` }
    if (!lane.sessionID) return { ok: false, error: "This lane has not started yet; wait until it has a session." }
    const wasFinal = isFinalStatus(lane.status)
    const promptInput: any = {
      sessionID: lane.sessionID,
      text: text || "Attached files:",
      delivery: input?.delivery === "steer" ? "steer" : "queue",
    }
    const files = this.filesToPromptFiles(Array.isArray(input?.files) ? input.files.map(String) : [])
    if (files.length) promptInput.files = files
    try {
      await this.ctx.session.prompt(promptInput)
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
    if (wasFinal) {
      lane.status = "running"
      lane.finishedAt = undefined
      lane.stopRequested = false
      lane.startedAt = lane.startedAt ?? nowMs()
    }
    lane.pendingPermission = false
    lane.updatedAt = nowMs()
    this.notify()
    this.trackLane(lane.id)
    return { ok: true, lane: this.laneCopy(lane) }
  }

  async stop(input: any): Promise<any> {
    const id = typeof input?.id === "string" ? input.id : ""
    const all = input?.all === true || (!id && input?.all !== false)
    const targets = all ? this.state.lanes.filter((l) => !isFinalStatus(l.status)) : [this.findLane(id)].filter(Boolean) as Lane[]
    if (!all && !id) return { ok: false, error: "Pass `id` or `all: true`." }
    if (!all && targets.length === 0) return { ok: false, error: `No lane with id "${id}".` }
    const stopped: string[] = []
    const errors: string[] = []
    const now = nowMs()
    for (const lane of targets) {
      if (!lane || isFinalStatus(lane.status)) continue
      if (!lane.sessionID) {
        lane.stopRequested = true
        lane.status = "stopped"
        lane.finishedAt = now
        lane.updatedAt = now
        stopped.push(lane.id)
        continue
      }
      try {
        await this.ctx.session.interrupt({ sessionID: lane.sessionID })
      } catch (err) {
        errors.push(`${lane.id}: ${errorText(err)}`)
      }
      lane.stopRequested = true
      lane.pendingPermission = false
      lane.status = "stopped"
      lane.finishedAt = now
      lane.updatedAt = now
      stopped.push(lane.id)
    }
    this.notify()
    void this.dispatch()
    return { ok: errors.length === 0, stopped, ...(errors.length ? { error: errors.join("; ") } : {}) }
  }

  async retry(input: any): Promise<any> {
    const id = String(input?.id ?? "")
    const source = this.findLane(id)
    if (!source) return { ok: false, error: `No lane with id "${id}".` }
    if (isActiveStatus(source.status)) return { ok: false, error: "Stop the lane before retrying it." }
    const catalog = await this.getCatalog()
    let model = source.model ? { ...source.model } : undefined
    let label = source.modelLabel
    if (input?.model !== undefined && input?.model !== null && input?.model !== "") {
      const parsed = parseModelSpec(input.model, catalog.models)
      if (parsed.error) return { ok: false, error: parsed.error }
      model = parsed.model
      label = model ? modelLabel(model, catalog.models) : undefined
    }
    const now = nowMs()
    const lane: Lane = {
      ...source,
      id: newId("ln"),
      runId: newId("run"),
      title: truncate(source.title.replace(/\s*\(retry( \d+)?\)$/i, "") + " (retry)", 72),
      model,
      modelLabel: label,
      status: "queued",
      sessionID: undefined,
      error: undefined,
      output: undefined,
      cost: undefined,
      tokens: undefined,
      pendingPermission: false,
      stopRequested: false,
      createdAt: now,
      startedAt: undefined,
      finishedAt: undefined,
      updatedAt: now,
      order: this.nextOrder(source.group),
      files: [...source.files],
    }
    this.state.lanes.push(lane)
    this.notify()
    void this.dispatch()
    return { ok: true, lane: this.laneCopy(lane) }
  }

  async setModel(input: any): Promise<any> {
    const id = String(input?.id ?? "")
    const lane = this.findLane(id)
    if (!lane) return { ok: false, error: `No lane with id "${id}".` }
    const catalog = await this.getCatalog()
    const parsed = parseModelSpec(input?.model, catalog.models)
    if (parsed.error) return { ok: false, error: parsed.error }
    if (!parsed.model) return { ok: false, error: "Missing `model` (for example deepseek/deepseek-chat)." }
    const model = parsed.model
    let switchError: string | undefined
    if (lane.sessionID) {
      try {
        await this.ctx.session.switchModel({ sessionID: lane.sessionID, model: { ...model } })
      } catch (err) {
        switchError = errorText(err)
      }
    }
    if (switchError && isActiveStatus(lane.status)) {
      return { ok: false, error: `Could not switch the session model: ${switchError}` }
    }
    lane.model = model
    lane.modelLabel = modelLabel(model, catalog.models)
    lane.updatedAt = nowMs()
    this.notify()
    return { ok: true, lane: this.laneCopy(lane), ...(switchError ? { warning: switchError } : {}) }
  }

  async move(input: any): Promise<any> {
    const id = String(input?.id ?? "")
    const lane = this.findLane(id)
    if (!lane) return { ok: false, error: `No lane with id "${id}".` }
    const targetGroup = typeof input?.group === "string" && input.group.trim() ? input.group.trim().slice(0, 40) : lane.group
    if (!this.state.groups.includes(targetGroup)) this.state.groups.push(targetGroup)
    const beforeId = typeof input?.beforeId === "string" ? input.beforeId : undefined
    const afterId = typeof input?.afterId === "string" ? input.afterId : undefined
    const hasIndex = Number.isFinite(input?.index)
    const targetList = () => this.orderedLanes().filter((l) => l.group === targetGroup && l.id !== lane.id)
    lane.group = targetGroup
    const others = targetList()
    let index = others.length
    if (beforeId) {
      const idx = others.findIndex((l) => l.id === beforeId)
      if (idx >= 0) index = idx
    } else if (afterId) {
      const idx = others.findIndex((l) => l.id === afterId)
      if (idx >= 0) index = idx + 1
    } else if (hasIndex) {
      index = Math.max(0, Math.min(others.length, Math.trunc(Number(input.index))))
    }
    others.splice(index, 0, lane)
    others.forEach((l, i) => {
      l.order = i
    })
    lane.updatedAt = nowMs()
    this.notify()
    return { ok: true, lane: this.laneCopy(lane) }
  }

  async remove(input: any): Promise<any> {
    const id = String(input?.id ?? "")
    const lane = this.findLane(id)
    if (!lane) return { ok: false, error: `No lane with id "${id}".` }
    if (lane.sessionID && isActiveStatus(lane.status)) {
      try {
        await this.ctx.session.interrupt({ sessionID: lane.sessionID })
      } catch {
        /* best effort */
      }
    }
    if (input?.deleteSession === true && lane.sessionID) {
      try {
        await this.ctx.session.remove({ sessionID: lane.sessionID })
      } catch {
        /* best effort */
      }
    }
    this.state.lanes = this.state.lanes.filter((l) => l.id !== id)
    this.notify()
    void this.dispatch()
    return { ok: true, removed: id }
  }

  async clear(input: any): Promise<any> {
    const finishedOnly = input?.finishedOnly !== false
    const targets = this.state.lanes.filter((l) => (finishedOnly ? isFinalStatus(l.status) : isFinalStatus(l.status)))
    if (input?.all === true) {
      const active = this.state.lanes.filter((l) => isActiveStatus(l.status))
      if (active.length) return { ok: false, error: "Stop active lanes before clearing everything." }
    }
    for (const lane of targets) {
      if (input?.deleteSessions === true && lane.sessionID) {
        try {
          await this.ctx.session.remove({ sessionID: lane.sessionID })
        } catch {
          /* best effort */
        }
      }
    }
    const ids = new Set(targets.map((l) => l.id))
    this.state.lanes = this.state.lanes.filter((l) => !ids.has(l.id))
    this.notify()
    return { ok: true, cleared: ids.size }
  }

  async waitFor(ids: string[], timeoutMs = 120_000): Promise<{ lanes: Lane[]; timedOut: boolean }> {
    const wanted = new Set(ids)
    const deadline = nowMs() + Math.max(0, timeoutMs)
    for (;;) {
      const lanes = this.orderedLanes().filter((l) => wanted.has(l.id))
      const pending = lanes.some((l) => !isFinalStatus(l.status))
      if (!pending) return { lanes: lanes.map((l) => this.laneCopy(l)), timedOut: false }
      if (this.disposed) return { lanes: lanes.map((l) => this.laneCopy(l)), timedOut: true }
      if (nowMs() >= deadline) return { lanes: lanes.map((l) => this.laneCopy(l)), timedOut: true }
      await this.changed(500)
    }
  }

  async wait(input: any): Promise<any> {
    const all = input?.all === true
    let ids: string[]
    if (all) ids = this.state.lanes.filter((l) => !isFinalStatus(l.status)).map((l) => l.id)
    else if (Array.isArray(input?.ids)) ids = input.ids.map(String)
    else if (Array.isArray(input?.lanes)) ids = input.lanes.map(String)
    else if (typeof input?.id === "string") ids = [input.id]
    else ids = this.state.lanes.filter((l) => !isFinalStatus(l.status)).map((l) => l.id)
    if (ids.length === 0) return { ok: true, lanes: [], timedOut: false }
    const timeoutSec = clampInt(input?.timeoutSec, 1, 3600, 300)
    const res = await this.waitFor(ids, timeoutSec * 1000)
    return { ok: true, ...res }
  }

  async updateSettings(input: any): Promise<any> {
    if (input && typeof input === "object") {
      if (input.concurrency !== undefined) this.state.settings.concurrency = clampInt(input.concurrency, 1, 16, this.state.settings.concurrency)
      if (input.defaultModel !== undefined) this.state.settings.defaultModel = input.defaultModel ? String(input.defaultModel) : undefined
      if (input.defaultAgent !== undefined) this.state.settings.defaultAgent = input.defaultAgent ? String(input.defaultAgent) : undefined
      this.notify()
    }
    return { ok: true, settings: { ...this.state.settings } }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    try {
      this.abort.abort()
    } catch {
      /* ignore */
    }
    if (this.reconcileTimer) clearInterval(this.reconcileTimer)
    if (this.emitTimer) clearTimeout(this.emitTimer)
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    for (const resolve of Array.from(this.waiters)) {
      this.waiters.delete(resolve)
      resolve()
    }
    try {
      await this.ctx.storage?.set?.(this.storageKey, JSON.parse(JSON.stringify(this.state)))
    } catch {
      /* best effort */
    }
  }
}
