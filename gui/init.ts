// Agent Fleet — OpenCode Desktop GUI part (contract 1.22).
// A native side panel + settings page that launch and manage parallel agents through the
// server plugin's RPC surface. All styling uses OpenCode's own semantic tokens so it follows
// the active theme; all drag-and-drop interactions (lane reorder, lane → group, model → lane,
// OS file drops) use the host's native dragItem/dropZone/onFileDrop APIs.
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const RPC_ID = "opencode-agent-fleet"
const EVENT_PREFIX = "rpc." + RPC_ID + "."
const MAX_ATTACHMENTS = 20

const STATUS_TOKEN = {
  queued: "text-weaker",
  starting: "status-info",
  running: "status-info",
  waiting: "status-warning",
  succeeded: "status-success",
  failed: "status-danger",
  stopped: "text-weaker",
}

const STATUS_GLYPH = {
  queued: "○",
  starting: "◌",
  running: "●",
  waiting: "◐",
  succeeded: "✓",
  failed: "✗",
  stopped: "■",
}

function shortText(value, max) {
  const s = String(value == null ? "" : value).replace(/\s+/g, " ").trim()
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s
}

function baseName(p) {
  const s = String(p || "")
  const parts = s.split(/[\\/]/)
  return parts[parts.length - 1] || s
}

function formatElapsed(lane) {
  const start = lane.startedAt || lane.createdAt
  if (!start) return ""
  const end = lane.finishedAt || Date.now()
  const ms = Math.max(0, end - start)
  if (ms < 1000) return ms + "ms"
  const s = Math.floor(ms / 1000)
  if (s < 60) return s + "s"
  const m = Math.floor(s / 60)
  if (m < 60) return m + "m " + (s % 60) + "s"
  return Math.floor(m / 60) + "h " + (m % 60) + "m"
}

function formatCost(cost) {
  const n = Number(cost || 0)
  if (!Number.isFinite(n) || n <= 0) return ""
  return n < 0.01 ? "$" + n.toFixed(4) : "$" + n.toFixed(2)
}

function formatTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return ""
  const input = Number(tokens.input || 0)
  const output = Number(tokens.output || 0)
  if (input <= 0 && output <= 0) return ""
  const fmt = (v) => (v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(v))
  return fmt(input) + " in / " + fmt(output) + " out"
}

function normalizeRpc(res) {
  if (!res || typeof res !== "object") return { ok: false, error: "No response from the Agent Fleet server part." }
  let body = res.json !== undefined ? res.json : res
  if (body && typeof body === "object" && "output" in body && body.output && typeof body.output === "object") body = body.output
  if (body && typeof body === "object" && "data" in body && !("lanes" in body) && body.data && typeof body.data === "object") body = body.data
  return body
}

function isFinal(status) {
  return status === "succeeded" || status === "failed" || status === "stopped"
}

function isActive(status) {
  return status === "starting" || status === "running" || status === "waiting"
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Tabs = ctx.GetService("Tabs")
  const Models = ctx.GetService("Models")
  const Layout = ctx.GetService("Layout")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Store = ctx.GetService("Store")

  const changed = ctx.CreateSignal()
  const promptEditor = ctx.CreateEditor("")
  const filterEditor = ctx.CreateEditor("")
  const groupEditor = ctx.CreateEditor("")

  const prefsStore = Store.Value("fleet-ui", { model: "", count: 2, group: "Default" })

  let fleet = { lanes: [], groups: [], stats: {}, settings: {} }
  let catalog = { models: [], agents: [], defaultModel: "", defaultAgent: "" }
  let catalogLoaded = false
  let modelEntries = []
  let attachments = []
  let busy = false
  let errorText = ""
  let messageText = ""
  let inflight = false
  // The panel render callback is synchronous; remember the panel's workspace folder for launch().
  let panelDirectory = ""

  function prefs() {
    try {
      const p = prefsStore.Get()
      return p && typeof p === "object" ? p : { model: "", count: 2, group: "Default" }
    } catch (_) {
      return { model: "", count: 2, group: "Default" }
    }
  }
  function setPrefs(patch) {
    try {
      prefsStore.Set(Object.assign({}, prefs(), patch))
    } catch (_) {
      /* ignore */
    }
  }

  let label = prefs().group || "Default"
  if (!groupEditor.Text()) groupEditor.SetText(label)
  groupEditor.Changed.Connect((text) => {
    label = String(text || "").trim() || "Default"
  })
  filterEditor.Changed.Connect(() => changed.Fire())

  function touch() {
    changed.Fire()
  }

  async function call(method, input) {
    try {
      const res = await Server.RpcAsync(RPC_ID, method, input || {})
      if (!res || !res.ok) {
        return { ok: false, error: (res && (res.error || res.text)) || "Server request failed" }
      }
      const out = normalizeRpc(res)
      if (out && typeof out === "object" && out.ok === false) return out
      return out && typeof out === "object" ? out : { ok: true }
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) }
    }
  }

  function refreshModels() {
    try {
      const list = Models.List() || []
      modelEntries = list.map((m) => ({
        providerID: m.providerId,
        modelID: m.modelId,
        key: m.providerId + "/" + m.modelId,
        name: m.name || m.modelId,
        providerName: m.providerName || m.providerId,
      }))
    } catch (_) {
      modelEntries = []
    }
    if (modelEntries.length === 0 && Array.isArray(catalog.models)) {
      modelEntries = catalog.models.map((m) => ({
        providerID: m.providerID,
        modelID: m.modelID,
        key: m.providerID + "/" + m.modelID,
        name: m.name || m.modelID,
        providerName: m.providerName || m.providerID,
      }))
    }
  }

  async function refresh() {
    if (inflight) return
    inflight = true
    try {
      const res = await call("status", {})
      if (res.ok === false) {
        errorText = res.error || "Status failed"
      } else {
        fleet = res
        errorText = ""
        if (res.settings && Number.isFinite(res.settings.concurrency)) {
          // reflect persisted server settings in the UI without writing again
        }
      }
      if (!catalogLoaded) {
        const cat = await call("catalog", {})
        if (cat && cat.ok !== false) {
          catalog = cat
          catalogLoaded = true
          refreshModels()
        }
      }
      touch()
    } finally {
      inflight = false
    }
  }

  function showToast(title, description, variant) {
    try {
      Toast.Show({ title, description, variant: variant || "default" })
    } catch (_) {
      /* ignore */
    }
  }

  async function launch() {
    const prompt = promptEditor.Text().trim()
    if (!prompt) {
      showToast("Agent Fleet", "Type a task prompt first.", "default")
      return
    }
    const p = prefs()
    const count = Math.max(1, Math.min(16, Number(p.count) || 2))
    const model = p.model || ""
    busy = true
    messageText = ""
    touch()
    const res = await call("launch", {
      prompt,
      count,
      model: model || undefined,
      group: label || "Default",
      files: attachments.slice(),
      directory: currentDirectory(),
    })
    busy = false
    if (res.ok === false) {
      showToast("Agent Fleet", "Launch failed: " + (res.error || "unknown error"), "error")
      messageText = "Launch failed: " + (res.error || "unknown error")
      touch()
      return
    }
    promptEditor.SetText("")
    attachments = []
    const n = Array.isArray(res.lanes) ? res.lanes.length : count
    showToast("Agent Fleet", "Launched " + n + " lane(s)", "success")
    touch()
    await refresh()
  }

  async function stopAll() {
    const res = await call("stop", { all: true })
    if (res.ok === false) showToast("Agent Fleet", "Stop failed: " + (res.error || "unknown error"), "error")
    else showToast("Agent Fleet", "Stopped " + ((res.stopped || []).length) + " lane(s)", "success")
    await refresh()
  }

  async function disablePlugin() {
    const ok = await Dialog.ConfirmAsync({
      title: "Disable Agent Fleet?",
      body:
        "The plugin is switched off in your OpenCode config (a '-' entry in plugins). OpenCode reloads and no longer loads its tools, commands, panel, settings or RPC. Run `opencode-fleet enable` or re-add the plugin entry to turn it back on.",
      confirmLabel: "Disable",
      cancelLabel: "Cancel",
    })
    if (!ok) return
    const res = await call("disable", {})
    if (res.ok === false) showToast("Agent Fleet", "Disable failed: " + (res.error || "unknown error"), "error")
    else showToast("Agent Fleet", res.message || "Agent Fleet disabled.", "success")
  }

  function currentDirectory() {
    return panelDirectory || undefined
  }

  function addAttachments(paths) {
    if (!Array.isArray(paths)) return
    let added = 0
    for (const raw of paths) {
      const p = String(raw || "").trim()
      if (!p) continue
      if (attachments.includes(p)) continue
      if (attachments.length >= MAX_ATTACHMENTS) {
        showToast("Agent Fleet", "Attachment limit reached (" + MAX_ATTACHMENTS + " files).", "error")
        break
      }
      attachments.push(p)
      added++
    }
    if (added > 0) {
      messageText = "Attached " + added + " file(s)."
      touch()
    }
  }

  async function sendMessage(lane) {
    if (!lane.sessionID) {
      showToast("Agent Fleet", "This lane has no session yet.", "default")
      return
    }
    const text = await Dialog.PromptAsync({
      title: "Message " + lane.id,
      body: "Queued to the lane's OpenCode session; a finished lane resumes.",
      placeholder: "Follow-up message…",
      confirmLabel: "Send",
    })
    if (!text || !text.trim()) return
    const res = await call("send", { id: lane.id, text })
    if (res.ok === false) showToast("Agent Fleet", "Send failed: " + (res.error || "unknown error"), "error")
    else showToast("Agent Fleet", "Message sent to " + lane.id, "success")
    await refresh()
  }

  async function pickModelForLane(lane) {
    const models = modelOptions()
    if (!models.length) {
      showToast("Agent Fleet", "No connected models found.", "error")
      return
    }
    const current = lane.model ? lane.model.providerID + "/" + lane.model.id : ""
    const picked = await Dialog.SelectAsync({
      title: "Model for " + lane.id,
      placeholder: "Search connected models…",
      value: current,
      options: models,
    })
    if (!picked) return
    await switchLaneModel(lane, picked)
  }

  async function switchLaneModel(lane, modelKey) {
    const res = await call("setModel", { id: lane.id, model: modelKey })
    if (res.ok === false) showToast("Agent Fleet", "Model switch failed: " + (res.error || "unknown error"), "error")
    else showToast("Agent Fleet", "Model set to " + modelKey, "success")
    await refresh()
  }

  async function stopLane(lane) {
    const res = await call("stop", { id: lane.id })
    if (res.ok === false) showToast("Agent Fleet", "Stop failed: " + (res.error || "unknown error"), "error")
    await refresh()
  }

  async function retryLane(lane) {
    const res = await call("retry", { id: lane.id })
    if (res.ok === false) showToast("Agent Fleet", "Retry failed: " + (res.error || "unknown error"), "error")
    else showToast("Agent Fleet", "Retrying as " + (res.lane ? res.lane.id : "a new lane"), "success")
    await refresh()
  }

  async function removeLane(lane) {
    const ok = await Dialog.ConfirmAsync({
      title: "Remove " + lane.id + " from the board?",
      body: "The lane leaves the fleet board. Its OpenCode session stays in OpenCode.",
      confirmLabel: "Remove",
      cancelLabel: "Cancel",
    })
    if (!ok) return
    const res = await call("remove", { id: lane.id })
    if (res.ok === false) showToast("Agent Fleet", "Remove failed: " + (res.error || "unknown error"), "error")
    await refresh()
  }

  // ---- drag & drop -----------------------------------------------------------------------------

  async function dropOnLane(ev, target) {
    const draggedId = ev && ev.data
    if (!draggedId || draggedId === target.id) return
    const placement = ev.placement || "after"
    const input =
      placement === "before"
        ? { id: draggedId, group: target.group, beforeId: target.id }
        : { id: draggedId, group: target.group, afterId: target.id }
    const res = await call("move", input)
    if (res.ok === false) showToast("Agent Fleet", "Move failed: " + (res.error || "unknown error"), "error")
    await refresh()
  }

  async function dropOnGroup(ev, groupName) {
    const draggedId = ev && ev.data
    if (!draggedId) return
    const res = await call("move", { id: draggedId, group: groupName })
    if (res.ok === false) showToast("Agent Fleet", "Move failed: " + (res.error || "unknown error"), "error")
    await refresh()
  }

  async function dropModelOnLane(ev, lane) {
    const modelKey = ev && ev.data
    if (!modelKey) return
    await switchLaneModel(lane, modelKey)
  }

  async function dropFilesOnLane(lane, ev) {
    const paths = ev && Array.isArray(ev.paths) ? ev.paths : []
    if (!paths.length) return
    if (!lane.sessionID) {
      showToast("Agent Fleet", "This lane has no session yet.", "default")
      return
    }
    const res = await call("send", {
      id: lane.id,
      text: "Attached files: " + paths.map(baseName).join(", "),
      files: paths,
    })
    if (res.ok === false) showToast("Agent Fleet", "Drop failed: " + (res.error || "unknown error"), "error")
    else showToast("Agent Fleet", "Sent " + paths.length + " file(s) to " + lane.id, "success")
    await refresh()
  }

  // ---- shared helpers --------------------------------------------------------------------------

  function modelOptions() {
    if (modelEntries.length === 0) refreshModels()
    return modelEntries.map((m) => ({
      value: m.key,
      label: m.providerName + " · " + m.name,
      description: m.key,
      group: m.providerName,
    }))
  }

  function selectModelOptions() {
    const def = catalog.defaultModel ? " (" + catalog.defaultModel + ")" : ""
    const base = [{ value: "", label: "Default model" + def }]
    return base.concat(modelOptions().map((m) => ({ value: m.value, label: m.label })))
  }

  function summary() {
    const s = fleet.stats || {}
    const parts = []
    if (s.running) parts.push(s.running + " running")
    if (s.waiting) parts.push(s.waiting + " waiting")
    if (s.queued) parts.push(s.queued + " queued")
    if (s.succeeded) parts.push(s.succeeded + " done")
    if (s.failed) parts.push(s.failed + " failed")
    if (s.stopped) parts.push(s.stopped + " stopped")
    return parts.length ? parts.join(" · ") : "idle"
  }

  function groupNames() {
    const out = []
    for (const g of fleet.groups || []) if (g && !out.includes(g)) out.push(g)
    for (const lane of fleet.lanes || []) if (lane.group && !out.includes(lane.group)) out.push(lane.group)
    if (!out.includes("Default")) out.unshift("Default")
    return out
  }

  function lanesOf(group) {
    return (fleet.lanes || []).filter((l) => (l.group || "Default") === group)
  }

  // ---- panel UI --------------------------------------------------------------------------------

  function buildComposer(view) {
    const p = prefs()
    const groupNamesList = groupNames()
    const agentOptions = (catalog.agents || []).map((a) => ({ value: a.id, label: a.name || a.id }))
    const controls = []
    controls.push(
      ui.col({ gap: 2, grow: 1, minW: 150 }, [
        ui.text("Model", { size: 11, color: "text-weaker" }),
        ui.select({
          key: "fleet-new-model",
          value: p.model || "",
          options: selectModelOptions(),
          placeholder: "Default model",
          onChange: view.Handler((ev) => {
            setPrefs({ model: ev && ev.value ? ev.value : "" })
            touch()
          }),
        }),
      ]),
    )
    controls.push(
      ui.col({ gap: 2, w: 92 }, [
        ui.text("Lanes", { size: 11, color: "text-weaker" }),
        ui.select({
          key: "fleet-new-count",
          value: String(p.count || 2),
          options: [1, 2, 3, 4, 5, 6, 8, 12].map((n) => ({ value: String(n), label: String(n) })),
          onChange: view.Handler((ev) => {
            setPrefs({ count: Number(ev && ev.value) || 2 })
            touch()
          }),
        }),
      ]),
    )
    if (agentOptions.length > 0) {
      controls.push(
        ui.col({ gap: 2, w: 140 }, [
          ui.text("Agent", { size: 11, color: "text-weaker" }),
          ui.select({
            key: "fleet-new-agent",
            value: p.agent || "",
            options: [{ value: "", label: "Default agent" }].concat(agentOptions),
            onChange: view.Handler((ev) => {
              setPrefs({ agent: ev && ev.value ? ev.value : "" })
              touch()
            }),
          }),
        ]),
      )
    }
    controls.push(
      ui.col({ gap: 2, w: 150 }, [
        ui.text("Group", { size: 11, color: "text-weaker" }),
        ui.field({
          key: "fleet-new-group",
          editor: groupEditor,
          placeholder: "Default",
          size: "small",
        }),
      ]),
    )
    controls.push(
      ui.col({ gap: 2 }, [
        ui.text(" ", { size: 11 }),
        ui.button({
          key: "fleet-launch",
          text: busy ? "Launching…" : "Launch",
          variant: "primary",
          size: "normal",
          loading: busy,
          disabled: busy,
          onPress: view.Handler(() => launch()),
        }),
      ]),
    )

    const children = []
    children.push(
      ui.row({ gap: 8, align: "center" }, [
        ui.text("New parallel run", { size: 12, weight: "semibold", color: "text-weak", grow: 1 }),
        ui.text(attachments.length ? attachments.length + " file(s) attached" : "Drop files here or on a lane", {
          size: 11,
          color: "text-weaker",
        }),
      ]),
    )
    children.push(
      ui.field({
        key: "fleet-prompt",
        editor: promptEditor,
        placeholder: "Describe the task for the agents…  (drop files here to attach)",
        multiline: true,
        minH: 60,
        maxH: 150,
      }),
    )
    if (attachments.length > 0) {
      children.push(
        ui.row({ gap: 6, wrap: true, align: "center" }, [
          ...attachments.map((file, i) =>
            ui.row(
              {
                key: "att-" + i,
                gap: 4,
                align: "center",
                px: 8,
                py: 2,
                fill: "surface-2",
                border: "border-weak",
                borderWidth: 1,
                radius: 999,
              },
              [
                ui.text(shortText(baseName(file), 36), { size: 11, color: "text-weak", truncate: true, maxW: 220, help: file }),
                ui.button({
                  text: "×",
                  size: "small",
                  variant: "ghost",
                  label: "Remove " + baseName(file),
                  onPress: view.Handler(() => {
                    attachments.splice(i, 1)
                    touch()
                  }),
                }),
              ],
            ),
          ),
        ]),
      )
    }
    children.push(ui.row({ gap: 8, wrap: true, align: "end" }, controls))
    return ui.frame(
      {
        key: "fleet-composer",
        direction: "col",
        gap: 8,
        pad: 10,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 10,
        onFileDrop: view.Handler((ev) => addAttachments(ev && ev.paths)),
      },
      children,
    )
  }

  function buildModelPalette(view) {
    if (modelEntries.length === 0) return null
    const q = String(filterEditor.Text() || "").trim().toLowerCase()
    const matched = modelEntries.filter((m) => !q || (m.providerName + " " + m.name + " " + m.key).toLowerCase().includes(q))
    const shown = matched.slice(0, 18)
    const chips = shown.map((m) =>
      ui.dragItem(
        {
          key: "chip-" + m.key,
          group: "fleet-model",
          data: m.key,
          label: m.name,
          help: "Drag " + m.key + " onto a lane to switch its model",
        },
        [
          ui.frame(
            {
              px: 8,
              py: 3,
              fill: "surface-2",
              border: "border-weak",
              borderWidth: 1,
              radius: 999,
              cursor: "grab",
            },
            [ui.text(shortText(m.providerName + " · " + m.name, 28), { size: 11, color: "text-weak", noWrap: true })],
          ),
        ],
      ),
    )
    return ui.frame(
      {
        key: "fleet-model-palette",
        direction: "col",
        gap: 6,
        pad: 10,
        fill: "bg-weak",
        border: "border-weak",
        borderWidth: 1,
        radius: 10,
      },
      [
        ui.row({ gap: 8, align: "center" }, [
          ui.text("Drag a model onto a lane", { size: 11, weight: "semibold", color: "text-weak" }),
          ui.text(
            matched.length > shown.length
              ? "showing " + shown.length + " of " + matched.length + " — filter to narrow"
              : matched.length + " model(s)",
            { size: 11, color: "text-weaker", grow: 1 },
          ),
        ]),
        ui.field({
          key: "fleet-model-filter",
          editor: filterEditor,
          placeholder: "Filter connected models for drag & drop…",
          size: "small",
        }),
        ui.row({ gap: 6, wrap: true, align: "center" }, chips),
      ],
    )
  }

  function buildLaneCard(view, lane) {
    const token = STATUS_TOKEN[lane.status] || "text-weaker"
    const modelText = lane.modelLabel || (lane.model ? lane.model.providerID + "/" + lane.model.id : "Default model")
    const meta = []
    meta.push(modelText)
    const elapsed = formatElapsed(lane)
    if (elapsed) meta.push(elapsed)
    const cost = formatCost(lane.cost)
    if (cost) meta.push(cost)
    const tokens = formatTokens(lane.tokens)
    if (tokens) meta.push(tokens)

    const actions = []
    if (lane.sessionID) {
      actions.push(
        ui.button({
          key: "open-" + lane.id,
          text: "Open",
          size: "small",
          variant: "secondary",
          help: "Open the lane's OpenCode session",
          onPress: view.Handler(() => {
            try {
              Tabs.Open({ sessionId: lane.sessionID })
            } catch (_) {
              /* ignore */
            }
          }),
        }),
      )
    }
    if (!isFinal(lane.status)) {
      actions.push(
        ui.button({
          key: "stop-" + lane.id,
          text: "Stop",
          size: "small",
          variant: "secondary",
          onPress: view.Handler(() => stopLane(lane)),
        }),
      )
    }
    if (lane.sessionID) {
      actions.push(
        ui.button({
          key: "msg-" + lane.id,
          text: "Message…",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => sendMessage(lane)),
        }),
      )
    }
    actions.push(
      ui.button({
        key: "model-" + lane.id,
        text: "Model…",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => pickModelForLane(lane)),
      }),
    )
    if (isFinal(lane.status)) {
      actions.push(
        ui.button({
          key: "retry-" + lane.id,
          text: "Retry",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => retryLane(lane)),
        }),
      )
    }
    actions.push(
      ui.button({
        key: "rm-" + lane.id,
        text: "Remove",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => removeLane(lane)),
      }),
    )

    const body = []
    body.push(
      ui.row({ gap: 8, align: "center" }, [
        ui.text(STATUS_GLYPH[lane.status] || "·", { size: 13, color: token, noWrap: true }),
        ui.text(shortText(lane.title || "Agent lane", 64), { size: 13, weight: "semibold", color: "text-strong", grow: 1, truncate: true }),
        ui.text(lane.status, { size: 11, color: token, noWrap: true }),
      ]),
    )
    body.push(
      ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.text(lane.id, { size: 10, color: "text-weaker", mono: true, noWrap: true }),
        ui.text(meta.join("  ·  "), { size: 11, color: "text-weak", truncate: true, grow: 1 }),
      ]),
    )
    if (lane.prompt) {
      body.push(ui.text(shortText(lane.prompt, 220), { size: 11, color: "text-weaker", maxLines: 2, truncate: true }))
    }
    if (lane.pendingPermission) {
      body.push(
        ui.text("Waiting for input — open the session to answer the permission request.", {
          size: 11,
          color: "status-warning",
        }),
      )
    }
    if (lane.error) {
      body.push(ui.text(shortText(lane.error, 240), { size: 11, color: "status-danger", maxLines: 2, truncate: true, selectable: true }))
    }
    if (lane.output) {
      body.push(
        ui.frame(
          {
            direction: "col",
            pad: 6,
            fill: "bg-base",
            border: "border-weak",
            borderWidth: 1,
            radius: 6,
          },
          [ui.text(shortText(lane.output, 420), { size: 11, color: "text-weak", mono: true, maxLines: 4, truncate: true, selectable: true })],
        ),
      )
    }
    body.push(ui.row({ gap: 6, wrap: true, align: "center" }, actions))

    const card = ui.frame(
      {
        key: "card-" + lane.id,
        direction: "col",
        gap: 6,
        pad: 10,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 10,
        onFileDrop: view.Handler((ev) => dropFilesOnLane(lane, ev)),
        help: "Drag to reorder or move to another group · drop a model chip to switch its model · drop files to send them to this lane",
      },
      body,
    )

    // Inner drop zone: model chips → lane model. Outer drop zone: lane drags → reorder / move group.
    const modelZone = ui.dropZone(
      {
        key: "modelzone-" + lane.id,
        group: "fleet-model",
        onDrop: view.Handler((ev) => dropModelOnLane(ev, lane)),
      },
      [card],
    )
    const laneDrag = ui.dragItem(
      {
        key: "lanejig-" + lane.id,
        group: "fleet-lane",
        data: lane.id,
        label: lane.title || lane.id,
      },
      [modelZone],
    )
    return ui.dropZone(
      {
        key: "drop-" + lane.id,
        group: "fleet-lane",
        onDrop: view.Handler((ev) => dropOnLane(ev, lane)),
      },
      [laneDrag],
    )
  }

  function buildBoard(view) {
    const groups = groupNames()
    const total = (fleet.lanes || []).length
    if (total === 0) {
      return ui.frame(
        { key: "fleet-empty", direction: "col", gap: 8, pad: 14, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 },
        [
          ui.text("No agents running", { size: 13, weight: "semibold", color: "text-strong" }),
          ui.text(
            "Pick any model connected to OpenCode (Claude, GPT, DeepSeek, GLM, Qwen, local OpenAI-compatible providers…), write a task and press Launch. OpenCode runs one session per lane in parallel.",
            { size: 12, color: "text-weak" },
          ),
          ui.text(
            "Drag & drop: drag lane cards to reorder them or onto a group to move them; drag a model chip onto a lane to switch its model; drop files from your file manager on the composer or on a lane to attach them.",
            { size: 11, color: "text-weaker" },
          ),
        ],
      )
    }
    return ui.col({ gap: 10 }, groups.map((g) => {
      const lanes = lanesOf(g)
      const header = ui.row(
        {
          key: "ghead-" + g,
          gap: 8,
          align: "center",
          px: 4,
          py: 2,
        },
        [
          ui.text(g, { size: 12, weight: "semibold", color: "text-weak" }),
          ui.text(String(lanes.length), { size: 11, color: "text-weaker" }),
          ui.text("drop lane cards here to move them into this group", { size: 10, color: "text-weaker", revealOnHover: true }),
        ],
      )
      const section = ui.dropZone(
        {
          key: "group-" + g,
          group: "fleet-lane",
          onDrop: view.Handler((ev) => dropOnGroup(ev, g)),
        },
        [
          header,
          ...(lanes.length
            ? lanes.map((lane) => ui.box({ key: "wrap-" + lane.id, mb: 8 }, [buildLaneCard(view, lane)]))
            : [
                ui.frame(
                  { key: "gempty-" + g, direction: "col", pad: 10, fill: "bg-weak", border: "border-weak", borderWidth: 1, radius: 8 },
                  [ui.text("Drop a lane here", { size: 11, color: "text-weaker" })],
                ),
              ]),
        ],
      )
      return section
    }))
  }

  function renderPanel(view, props) {
    // Lanes are launched in the panel's workspace folder when it belongs to a session.
    panelDirectory = props && typeof props.directory === "string" ? props.directory : ""
    const version = [
      changed.Version(),
      promptEditor.Version(),
      filterEditor.Version(),
      groupEditor.Version(),
      props.width,
      props.height,
      panelDirectory,
    ].join(":")
    return view.Memo("fleet-panel", version, () => {
      return ui.col({ w: "full", h: "full", gap: 0, fill: "bg-base" }, [
        ui.frame(
          { key: "fleet-header", direction: "row", gap: 8, align: "center", px: 12, py: 8, fill: "bg-weak", border: "border-weak", borderWidth: 1 },
          [
            ui.text("Agent Fleet", { size: 13, weight: "semibold", color: "text-strong" }),
            ui.text(summary(), { size: 11, color: "text-weak", grow: 1, truncate: true }),
            ui.button({
              key: "fleet-refresh",
              text: "Refresh",
              size: "small",
              variant: "ghost",
              loading: inflight,
              onPress: view.Handler(() => refresh()),
            }),
            ui.button({
              key: "fleet-stop-all",
              text: "Stop all",
              size: "small",
              variant: "secondary",
              disabled: !(fleet.stats && (fleet.stats.active || fleet.stats.queued)),
              onPress: view.Handler(() => stopAll()),
            }),
          ],
        ),
        ui.box({ key: "fleet-scroll", grow: 1, scrollY: true, px: 12, py: 10, gap: 10 }, [
          errorText ? ui.text("Error: " + errorText, { size: 11, color: "status-danger" }) : null,
          messageText ? ui.text(messageText, { size: 11, color: "text-weaker" }) : null,
          buildComposer(view),
          buildModelPalette(view),
          buildBoard(view),
        ]),
      ])
    })
  }

  // ---- settings page ---------------------------------------------------------------------------

  function renderSettings(view) {
    const version = [changed.Version(), catalogLoaded ? "1" : "0", String(fleet.settings && fleet.settings.concurrency)].join(":")
    return view.Memo("fleet-settings", version, () => {
      const concurrencyOptions = [1, 2, 3, 4, 5, 6, 8, 12, 16].map((n) => ({ value: String(n), label: String(n) }))
      const concurrency = Number((fleet.settings && fleet.settings.concurrency) || 4)
      const defaultModel = (fleet.settings && fleet.settings.defaultModel) || ""
      const defaultAgent = (fleet.settings && fleet.settings.defaultAgent) || ""
      const agentOptions = [{ value: "", label: "Default agent" }].concat(
        (catalog.agents || []).map((a) => ({ value: a.id, label: a.name || a.id })),
      )
      return ui.col({ w: "full", gap: 12, pad: 16, fill: "bg-base" }, [
        ui.text("Agent Fleet", { size: 16, weight: "semibold", color: "text-strong" }),
        ui.text(
          "Parallel agents on any model connected to OpenCode. The plugin adds a Fleet panel, palette/slash commands and fleet_* tools; disabling it removes all of them.",
          { size: 12, color: "text-weak" },
        ),
        ui.settingsList({ key: "fleet-settings-list" }, [
          ui.settingsRow(
            { id: "fleet-concurrency", title: "Max concurrent lanes", description: "How many lanes run at the same time; the rest stay queued." },
            ui.select({
              key: "fleet-setting-concurrency",
              value: String(concurrency),
              options: concurrencyOptions,
              onChange: view.Handler(async (ev) => {
                const res = await call("settings", { concurrency: Number(ev && ev.value) || concurrency })
                if (res.ok === false) showToast("Agent Fleet", "Could not save: " + (res.error || "unknown error"), "error")
                await refresh()
              }),
            }),
          ),
          ui.settingsRow(
            { id: "fleet-default-model", title: "Default model", description: "Used when a launch does not name a model." },
            ui.select({
              key: "fleet-setting-model",
              value: defaultModel,
              options: selectModelOptions(),
              placeholder: "OpenCode default",
              onChange: view.Handler(async (ev) => {
                const res = await call("settings", { defaultModel: ev && ev.value ? ev.value : "" })
                if (res.ok === false) showToast("Agent Fleet", "Could not save: " + (res.error || "unknown error"), "error")
                await refresh()
              }),
            }),
          ),
          ...(agentOptions.length > 1
            ? [
                ui.settingsRow(
                  { id: "fleet-default-agent", title: "Default agent", description: "OpenCode agent used by lanes when a launch does not name one." },
                  ui.select({
                    key: "fleet-setting-agent",
                    value: defaultAgent,
                    options: agentOptions,
                    onChange: view.Handler(async (ev) => {
                      const res = await call("settings", { defaultAgent: ev && ev.value ? ev.value : "" })
                      if (res.ok === false) showToast("Agent Fleet", "Could not save: " + (res.error || "unknown error"), "error")
                      await refresh()
                    }),
                  }),
                ),
              ]
            : []),
          ui.settingsRow(
            {
              id: "fleet-disable",
              title: "Disable Agent Fleet (1-click kill switch)",
              description:
                "Writes a '-' entry into the plugins list of your opencode.json. OpenCode reloads and no longer sees the plugin at all: no tools, commands, panels, slots, RPC or UI. Re-enable with `opencode-fleet enable`.",
            },
            ui.button({
              key: "fleet-disable-button",
              text: "Disable…",
              size: "small",
              variant: "danger",
              onPress: view.Handler(() => disablePlugin()),
            }),
          ),
        ]),
        ui.text("Drag & drop inside the Fleet panel", { size: 12, weight: "semibold", color: "text-weak" }),
        ui.text(
          "• Drag a lane card onto another card to reorder it (before/after), or onto another group to move it.\n• Drag a model chip from the model strip onto a lane to switch that lane's model.\n• Drop files from your file manager onto the composer to attach them to the next run, or onto a lane to send them to that lane.",
          { size: 11, color: "text-weaker" },
        ),
        ui.text(
          "Model list: " + (modelEntries.length || (catalog.models || []).length) + " connected chat model(s)" + (catalog.defaultModel ? " · default " + catalog.defaultModel : ""),
          { size: 11, color: "text-weaker" },
        ),
      ])
    })
  }

  // ---- contributions ---------------------------------------------------------------------------

  function openBoard() {
    try {
      Layout.OpenPanel("fleet")
    } catch (_) {
      /* ignore */
    }
  }

  ctx.AddPanel({
    id: "fleet",
    title: "Fleet",
    description: "Launch and manage parallel agents on any connected model",
    order: 40,
    width: 460,
    mobile: { title: "Fleet", order: 60, kind: "menu" },
    render: (view, props) => renderPanel(view, props),
  })

  ctx.AddSettingsPage({
    id: "settings",
    title: "Agent Fleet",
    description: "Parallel agents on any connected model",
    entries: [
      { id: "fleet-concurrency", title: "Max concurrent lanes", description: "How many lanes run at the same time.", keywords: "fleet parallel agents concurrency" },
      { id: "fleet-default-model", title: "Default model", description: "Model used when a launch does not name one.", keywords: "fleet model" },
      { id: "fleet-disable", title: "Disable Agent Fleet", description: "Switch the plugin off in opencode.json.", keywords: "fleet disable kill switch plugin" },
    ],
    render: (view) => renderSettings(view),
  })

  ctx.AddSlot({
    id: "fleet-sidebar",
    at: "sidebar.footer",
    order: 60,
    render: (view) => {
      if (!fleet.stats || !fleet.stats.total) return null
      return view.Memo("fleet-sidebar", String(changed.Version()), () =>
        ui.row({ gap: 6, px: 12, py: 6, align: "center" }, [
          ui.text("Fleet: " + summary(), { size: 11, color: "text-weaker", truncate: true, grow: 1 }),
        ]),
      )
    },
  })

  ctx.AddCommand({
    id: "open",
    title: "Agent Fleet: Open board",
    description: "Open the Fleet panel in the current session",
    group: "Fleet",
    keywords: "fleet parallel agents",
    slash: { name: "fleet", arguments: true },
    run: async (input) => {
      const raw = String(input == null ? "" : input).trim()
      const lower = raw.toLowerCase()
      if (lower === "disable") {
        await disablePlugin()
        return
      }
      if (lower === "stop" || lower === "stopall" || lower === "stop-all") {
        await stopAll()
        return
      }
      if (lower.startsWith("new")) {
        const rest = raw.slice(3).trim()
        if (rest) promptEditor.SetText(rest)
        openBoard()
        promptEditor.Focus()
        return
      }
      if (raw && lower !== "open" && lower !== "status" && lower !== "board") {
        // /fleet <prompt> fills the composer prompt for the next run.
        promptEditor.SetText(raw)
      }
      openBoard()
    },
  })

  ctx.AddCommand({
    id: "new",
    title: "Agent Fleet: New parallel run…",
    group: "Fleet",
    keywords: "fleet new launch parallel agents",
    run: () => {
      openBoard()
      promptEditor.Focus()
    },
  })

  ctx.AddCommand({
    id: "stop-all",
    title: "Agent Fleet: Stop all runs",
    group: "Fleet",
    keywords: "fleet stop all interrupt",
    run: async () => {
      await stopAll()
    },
  })

  ctx.AddCommand({
    id: "disable",
    title: "Agent Fleet: Disable plugin",
    description: "Switch Agent Fleet off in opencode.json (kill switch)",
    group: "Fleet",
    keywords: "fleet disable kill switch off plugin",
    run: async () => {
      await disablePlugin()
    },
  })

  // ---- background sync -------------------------------------------------------------------------

  refreshModels()
  void refresh()

  const timer = setInterval(() => void refresh(), 1500)
  const stopRpcEvents = Server.OnEvent(EVENT_PREFIX).Connect(() => {
    void refresh()
  })
  const stopConnected = Server.Connected.Connect(() => {
    catalogLoaded = false
    void refresh()
  })
  const stopModels = Models.Changed.Connect(() => {
    refreshModels()
    touch()
  })
  ctx.Disposing.Connect(() => {
    clearInterval(timer)
    try {
      stopRpcEvents()
    } catch (_) {
      /* ignore */
    }
    try {
      stopConnected()
    } catch (_) {
      /* ignore */
    }
    try {
      stopModels()
    } catch (_) {
      /* ignore */
    }
  })
})
