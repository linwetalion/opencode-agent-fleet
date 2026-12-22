// TUI part of Agent Fleet: a native terminal board (route), a sidebar footer hint, palette/slash
// commands and keyboard-first lane management. Colors come from OpenCode's own theme tokens.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { FleetRpc } from "./rpc.js"
import { errorText, formatCost, formatElapsed, formatTokens, truncate } from "./util.js"

type AnyRecord = Record<string, any>

function normalizeRpc(res: any): any {
  if (res && typeof res === "object") {
    if ("output" in res && res.output && typeof res.output === "object") return res.output
    if ("json" in res && res.json && typeof res.json === "object") {
      const j = res.json
      return j.output && typeof j.output === "object" ? j.output : j
    }
  }
  return res ?? { ok: true }
}

function makeApi(context: any) {
  const rpc = context.client.rpc(FleetRpc) as any
  return async (method: string, input: AnyRecord = {}): Promise<any> => {
    try {
      const res = await rpc[method](input)
      return normalizeRpc(res)
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  }
}

function statusColor(theme: any, status: string): any {
  const fb = theme?.text?.feedback
  switch (status) {
    case "running":
    case "starting":
      return fb?.info?.base ?? theme?.text?.base
    case "waiting":
      return fb?.warning?.base ?? theme?.text?.base
    case "succeeded":
      return fb?.success?.base ?? theme?.text?.base
    case "failed":
      return fb?.error?.base ?? theme?.text?.base
    case "queued":
      return theme?.text?.muted ?? theme?.text?.faint
    case "stopped":
      return theme?.text?.muted ?? theme?.text?.faint
    default:
      return theme?.text?.base
  }
}

function statusGlyph(status: string): string {
  switch (status) {
    case "queued":
      return "○"
    case "starting":
      return "◌"
    case "running":
      return "●"
    case "waiting":
      return "◐"
    case "succeeded":
      return "✓"
    case "failed":
      return "✗"
    case "stopped":
      return "■"
    default:
      return "·"
  }
}

function laneModel(lane: any): string {
  if (lane?.modelLabel) return lane.modelLabel
  if (lane?.model?.providerID) return `${lane.model.providerID}/${lane.model.id}`
  return "default model"
}

function summaryText(snapshot: any): string {
  const s = snapshot?.stats ?? {}
  const parts: string[] = []
  if (s.running) parts.push(`${s.running} running`)
  if (s.waiting) parts.push(`${s.waiting} waiting`)
  if (s.queued) parts.push(`${s.queued} queued`)
  if (s.succeeded) parts.push(`${s.succeeded} done`)
  if (s.failed) parts.push(`${s.failed} failed`)
  if (s.stopped) parts.push(`${s.stopped} stopped`)
  return parts.length ? parts.join(" · ") : "idle"
}

async function openNewRunDialog(context: any, api: (m: string, i?: AnyRecord) => Promise<any>, prefill?: string): Promise<boolean> {
  const prompt = await context.ui.dialog.prompt({
    title: "New parallel run",
    description: "The prompt is sent to every lane. Lanes run in parallel on the model you pick.",
    placeholder: "What should the agents do?",
    ...(prefill ? { value: prefill } : {}),
  })
  if (!prompt || !prompt.trim()) return false

  const catalog = await api("catalog", {})
  const models: any[] = Array.isArray(catalog.models) ? catalog.models : []
  const modelOptions = [
    { title: "Default model (OpenCode default)", value: "", description: catalog.defaultModel ? `currently ${catalog.defaultModel}` : "inherit OpenCode default" },
    ...models.map((m: any) => ({
      title: `${m.providerID}/${m.modelID}`,
      value: `${m.providerID}/${m.modelID}`,
      description: m.name && m.name !== m.modelID ? m.name : undefined,
      category: m.providerID,
    })),
  ]
  const model = await context.ui.dialog.select({
    title: "Model for every lane",
    placeholder: "Search connected models…",
    current: catalog.defaultModel ?? "",
    options: modelOptions,
    search: (query: string, options: any[]) => {
      const q = query.trim().toLowerCase()
      if (!q) return options
      return options.filter((o) => `${o.title} ${o.description ?? ""}`.toLowerCase().includes(q))
    },
  })
  if (model === undefined) return false

  const countOptions = [1, 2, 3, 4, 5, 6, 8].map((n) => ({
    title: `${n} lane${n === 1 ? "" : "s"}`,
    value: String(n),
    description: n === 1 ? "one agent" : `${n} agents in parallel`,
  }))
  const countRaw = await context.ui.dialog.select({
    title: "How many parallel lanes?",
    current: "2",
    options: countOptions,
  })
  if (countRaw === undefined) return false

  const res = await api("launch", {
    prompt,
    model: model || undefined,
    count: Number(countRaw) || 1,
    directory: context.location?.directory,
  })
  if (res?.ok === false || res?.error) {
    context.ui.toast.show({ title: "Agent Fleet", message: `Launch failed: ${res?.error ?? "unknown error"}`, variant: "error" })
    return false
  }
  const launched = Array.isArray(res.lanes) ? res.lanes.length : Number(countRaw) || 1
  context.ui.toast.show({ title: "Agent Fleet", message: `Launched ${launched} lane(s).`, variant: "success" })
  return true
}

function openBoard(context: any, data: AnyRecord = {}): void {
  context.ui.router.navigate({ type: "plugin", name: "fleet", data })
}

async function confirmAndStopAll(context: any, api: (m: string, i?: AnyRecord) => Promise<any>): Promise<void> {
  const yes = await context.ui.dialog.confirm({
    title: "Stop all fleet runs?",
    message: "Every active and queued lane will be interrupted.",
    label: { confirm: "Stop all", cancel: "Cancel" },
  })
  if (!yes) return
  const res = await api("stop", { all: true })
  context.ui.toast.show({
    title: "Agent Fleet",
    message: res?.ok === false ? `Stop failed: ${res.error ?? "unknown error"}` : `Stopped ${(res.stopped ?? []).length} lane(s).`,
    variant: res?.ok === false ? "error" : "success",
  })
}

async function confirmAndDisable(context: any, api: (m: string, i?: AnyRecord) => Promise<any>): Promise<void> {
  const yes = await context.ui.dialog.confirm({
    title: "Disable Agent Fleet?",
    message:
      "The plugin is switched off in your OpenCode config (a '-' entry in plugins). OpenCode reloads and no longer loads its tools, commands, panels or RPC. Run `opencode plugin add` or `opencode-fleet enable` to turn it back on.",
    label: { confirm: "Disable", cancel: "Cancel" },
  })
  if (!yes) return
  const res = await api("disable", {})
  context.ui.toast.show({
    title: "Agent Fleet",
    message: res?.ok === false ? `Disable failed: ${res.error ?? "unknown error"}` : res?.message ?? "Agent Fleet disabled.",
    variant: res?.ok === false ? "error" : "success",
    duration: 6000,
  })
}

async function handleFleetInput(context: any, input?: string): Promise<void> {
  const api = makeApi(context)
  const raw = String(input ?? "").trim()
  if (!raw) {
    openBoard(context)
    return
  }
  const [cmd, ...rest] = raw.split(/\s+/)
  const lower = cmd.toLowerCase()
  if (lower === "new") {
    openBoard(context, { autoNew: true, prefill: rest.join(" ") })
    return
  }
  if (lower === "status" || lower === "open" || lower === "board") {
    openBoard(context)
    return
  }
  if (lower === "stop" || lower === "stopall" || lower === "stop-all") {
    await confirmAndStopAll(context, api)
    return
  }
  if (lower === "disable") {
    await confirmAndDisable(context, api)
    return
  }
  if (lower === "help") {
    await context.ui.dialog.alert({
      title: "Agent Fleet",
      message:
        "/fleet — open the fleet board\n/fleet new <prompt> — start a parallel run\n/fleet <prompt> — same as new\n/fleet stop — stop all runs\n/fleet disable — switch the plugin off (kill switch)\n\nBoard keys: n new · Enter open session · a message · m model · s stop · x stop all · r retry · d remove · g group · Esc back",
    })
    return
  }
  // Anything else is treated as the prompt of a new parallel run.
  openBoard(context, { autoNew: true, prefill: raw })
}

// ---- Board -------------------------------------------------------------------------------------

function LaneRow(props: { lane: any; selected: boolean; theme: any }) {
  const lane = () => props.lane
  const color = () => statusColor(props.theme, lane().status)
  return (
    <box flexDirection="column" marginBottom={1}>
      <box
        flexDirection="row"
        backgroundColor={props.selected ? props.theme.background.raised.base : undefined}
        paddingLeft={1}
        paddingRight={1}
      >
        <text fg={color()}>{statusGlyph(lane().status) + " "}</text>
        <text fg={props.theme.text.base}>{truncate(String(lane().title ?? "Agent lane"), 42) + "  "}</text>
        <text fg={props.theme.text.muted}>{truncate(laneModel(lane()), 34) + "  "}</text>
        <text fg={props.theme.text.faint}>{formatElapsed(lane())}</text>
        <Show when={formatCost(lane().cost)}>
          <text fg={props.theme.text.faint}>{"  " + formatCost(lane().cost)}</text>
        </Show>
        <Show when={formatTokens(lane().tokens)}>
          <text fg={props.theme.text.faint}>{"  " + formatTokens(lane().tokens)}</text>
        </Show>
        <text fg={color()}>{"  " + lane().status}</text>
        <Show when={lane().pendingPermission}>
          <text fg={props.theme.text.feedback?.warning?.base ?? props.theme.text.base}>{"  needs input"}</text>
        </Show>
      </box>
      <Show when={props.selected && (lane().error || lane().output)}>
        <box paddingLeft={5}>
          <text fg={lane().error ? props.theme.text.feedback?.error?.base ?? props.theme.text.base : props.theme.text.faint}>
            {truncate(String(lane().error ?? lane().output ?? "").replace(/\s+/g, " "), 140)}
          </text>
        </box>
      </Show>
    </box>
  )
}

function FleetBoard(props: { data?: AnyRecord }) {
  const context = usePlugin() as any
  const api = makeApi(context)
  const [snapshot, setSnapshot] = createSignal<any>(null)
  const [selected, setSelected] = createSignal(0)
  const [modal, setModal] = createSignal(false)
  const [message, setMessage] = createSignal("")
  let inflight = false
  let autoHandled = false

  const lanes = createMemo<any[]>(() => {
    const s = snapshot()
    return Array.isArray(s?.lanes) ? s.lanes : []
  })

  const refresh = async () => {
    if (inflight) return
    inflight = true
    try {
      const res = await api("status", {})
      if (res && res.ok !== false) {
        setSnapshot(res)
        if (res.error) setMessage(String(res.error))
      } else if (res?.error) {
        setMessage(String(res.error))
      }
      const list = Array.isArray(res?.lanes) ? res.lanes : []
      setSelected((cur) => (list.length === 0 ? 0 : Math.min(cur, list.length - 1)))
    } finally {
      inflight = false
    }
  }

  const selectedLane = () => {
    const list = lanes()
    if (list.length === 0) return undefined
    return list[Math.min(selected(), list.length - 1)]
  }

  const move = (delta: number) => {
    const len = lanes().length
    if (len === 0) return
    setSelected((cur) => (cur + delta + len) % len)
  }

  const withModal = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setModal(true)
    try {
      return await fn()
    } finally {
      setModal(false)
      await refresh()
    }
  }

  const newRun = async () => {
    await withModal(async () => {
      await openNewRunDialog(context, api, typeof props.data?.prefill === "string" ? props.data.prefill : undefined)
    })
  }

  const openSelected = async () => {
    const lane = selectedLane()
    if (!lane) return
    if (!lane.sessionID) {
      setMessage("This lane has no session yet.")
      return
    }
    context.ui.router.navigate({ type: "session", sessionID: lane.sessionID })
  }

  const stopSelected = async () => {
    const lane = selectedLane()
    if (!lane) return
    const res = await api("stop", { id: lane.id })
    setMessage(res?.ok === false ? `Stop failed: ${res.error}` : `Stopped ${lane.id}.`)
    await refresh()
  }

  const stopAll = async () => {
    await withModal(async () => {
      await confirmAndStopAll(context, api)
    })
  }

  const sendSelected = async () => {
    const lane = selectedLane()
    if (!lane) return
    if (!lane.sessionID) {
      setMessage("This lane has no session yet.")
      return
    }
    await withModal(async () => {
      const text = await context.ui.dialog.prompt({ title: `Message ${lane.id}`, description: "Queued to the lane; it resumes the session." })
      if (!text || !text.trim()) return
      const res = await api("send", { id: lane.id, text })
      setMessage(res?.ok === false ? `Send failed: ${res.error}` : `Message queued to ${lane.id}.`)
    })
  }

  const modelSelected = async () => {
    const lane = selectedLane()
    if (!lane) return
    await withModal(async () => {
      const catalog = await api("catalog", {})
      const models: any[] = Array.isArray(catalog.models) ? catalog.models : []
      const currentKey = lane.model ? `${lane.model.providerID}/${lane.model.id}` : ""
      const picked = await context.ui.dialog.select({
        title: `Model for ${lane.id}`,
        placeholder: "Search connected models…",
        current: currentKey,
        options: models.map((m: any) => ({
          title: `${m.providerID}/${m.modelID}`,
          value: `${m.providerID}/${m.modelID}`,
          description: m.name && m.name !== m.modelID ? m.name : undefined,
          category: m.providerID,
        })),
        search: (query: string, options: any[]) => {
          const q = query.trim().toLowerCase()
          if (!q) return options
          return options.filter((o) => `${o.title} ${o.description ?? ""}`.toLowerCase().includes(q))
        },
      })
      if (!picked) return
      const res = await api("setModel", { id: lane.id, model: picked })
      setMessage(res?.ok === false ? `Model switch failed: ${res.error}` : `Model set to ${picked}.`)
    })
  }

  const retrySelected = async () => {
    const lane = selectedLane()
    if (!lane) return
    const res = await api("retry", { id: lane.id })
    setMessage(res?.ok === false ? `Retry failed: ${res.error}` : `Retrying as ${res.lane?.id ?? "new lane"}.`)
    await refresh()
  }

  const removeSelected = async () => {
    const lane = selectedLane()
    if (!lane) return
    await withModal(async () => {
      const yes = await context.ui.dialog.confirm({
        title: `Remove ${lane.id}?`,
        message: "The lane leaves the fleet board. The OpenCode session stays available in OpenCode.",
        label: { confirm: "Remove", cancel: "Cancel" },
      })
      if (!yes) return
      const res = await api("remove", { id: lane.id })
      setMessage(res?.ok === false ? `Remove failed: ${res.error}` : `Removed ${lane.id}.`)
    })
  }

  const groupSelected = async () => {
    const lane = selectedLane()
    if (!lane) return
    await withModal(async () => {
      const group = await context.ui.dialog.prompt({
        title: `Move ${lane.id} to group`,
        description: "Groups organize lanes on the board.",
        value: String(lane.group ?? "Default"),
      })
      if (!group || !group.trim()) return
      const res = await api("move", { id: lane.id, group: group.trim() })
      setMessage(res?.ok === false ? `Move failed: ${res.error}` : `Moved ${lane.id} to ${group.trim()}.`)
    })
  }

  const help = async () => {
    await withModal(async () => {
      await context.ui.dialog.alert({
        title: "Agent Fleet keys",
        message:
          "↑/k ↓/j  select lane\nEnter  open the lane's OpenCode session\na  send a message to the selected lane\nm  change the selected lane's model\ns  stop selected · x  stop all\nr  retry selected\nd  remove from board\ng  move to group\nn  new parallel run\nEsc  back",
      })
    })
  }

  onMount(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 1500)
    const stopListening = context.data.listen(({ details }: any) => {
      if (details?.type?.startsWith("rpc.opencode-agent-fleet.")) void refresh()
    })
    onCleanup(() => {
      clearInterval(timer)
      stopListening?.()
    })
    if (props.data?.autoNew && !autoHandled) {
      autoHandled = true
      void newRun()
    }
  })

  context.keymap.layer(() => ({
    mode: "global",
    priority: 30,
    enabled: () => !modal(),
    commands: [
      { id: "fleet.board.up", bind: "up", run: () => move(-1) },
      { id: "fleet.board.k", bind: "k", run: () => move(-1) },
      { id: "fleet.board.down", bind: "down", run: () => move(1) },
      { id: "fleet.board.j", bind: "j", run: () => move(1) },
      { id: "fleet.board.open", bind: "return", run: () => void openSelected() },
      { id: "fleet.board.new", bind: "n", run: () => void newRun() },
      { id: "fleet.board.send", bind: "a", run: () => void sendSelected() },
      { id: "fleet.board.model", bind: "m", run: () => void modelSelected() },
      { id: "fleet.board.stop", bind: "s", run: () => void stopSelected() },
      { id: "fleet.board.stopall", bind: "x", run: () => void stopAll() },
      { id: "fleet.board.retry", bind: "r", run: () => void retrySelected() },
      { id: "fleet.board.remove", bind: "d", run: () => void removeSelected() },
      { id: "fleet.board.group", bind: "g", run: () => void groupSelected() },
      { id: "fleet.board.help", bind: "h", run: () => void help() },
      { id: "fleet.board.back", bind: "escape", run: () => context.ui.router.navigate({ type: "home" }) },
    ],
    bindings: [
      "fleet.board.up",
      "fleet.board.k",
      "fleet.board.down",
      "fleet.board.j",
      "fleet.board.open",
      "fleet.board.new",
      "fleet.board.send",
      "fleet.board.model",
      "fleet.board.stop",
      "fleet.board.stopall",
      "fleet.board.retry",
      "fleet.board.remove",
      "fleet.board.group",
      "fleet.board.help",
      "fleet.board.back",
    ],
  }))

  return (
    <box flexDirection="column" flexGrow={1} backgroundColor={context.theme.background.base}>
      <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1} paddingTop={1}>
        <text fg={context.theme.text.base}>Agent Fleet</text>
        <text fg={context.theme.text.muted}>{summaryText(snapshot())}</text>
      </box>
      <box paddingLeft={1} paddingRight={1}>
        <text fg={context.theme.text.faint}>
          {"n new · Enter open · a message · m model · s stop · x stop all · r retry · d remove · g group · h help · Esc back"}
        </text>
      </box>
      <scrollbox flexGrow={1} marginTop={1} paddingLeft={1} paddingRight={1}>
        <Show
          when={lanes().length > 0}
          fallback={
            <box paddingTop={1}>
              <text fg={context.theme.text.muted}>No lanes yet. Press n to launch parallel agents on any connected model.</text>
            </box>
          }
        >
          <For each={lanes()}>
            {(lane, index) => <LaneRow lane={lane} selected={index() === selected()} theme={context.theme} />}
          </For>
        </Show>
      </scrollbox>
      <box paddingLeft={1} paddingRight={1} paddingBottom={1}>
        <text fg={context.theme.text.faint}>
          {message() || (snapshot()?.settings ? `concurrency ${snapshot().settings.concurrency} · ${lanes().length} lane(s) · OpenCode theme` : "")}
        </text>
      </box>
    </box>
  )
}

function FleetSidebar() {
  const context = usePlugin() as any
  const api = makeApi(context)
  const [snapshot, setSnapshot] = createSignal<any>(null)
  let inflight = false
  const refresh = async () => {
    if (inflight) return
    inflight = true
    try {
      const res = await api("status", {})
      if (res && res.ok !== false) setSnapshot(res)
    } finally {
      inflight = false
    }
  }
  onMount(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 3000)
    const stop = context.data.listen(({ details }: any) => {
      if (details?.type?.startsWith("rpc.opencode-agent-fleet.")) void refresh()
    })
    onCleanup(() => {
      clearInterval(timer)
      stop?.()
    })
  })
  return (
    <Show when={(snapshot()?.stats?.total ?? 0) > 0}>
      <text fg={context.theme.text.muted}>{"Fleet: " + summaryText(snapshot())}</text>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-agent-fleet.tui",
  async setup(context: any) {
    const unregisterRoute = context.ui.router.register({
      name: "fleet",
      render: (input: any) => <FleetBoard data={input?.data} />,
    })
    const unregisterSlot = context.ui.slot({
      append: "sidebar.footer",
      render: () => <FleetSidebar />,
    })
    context.keymap.layer(() => ({
      mode: "global",
      priority: 20,
      commands: [
        {
          id: "opencode-agent-fleet.open",
          title: "Fleet: Open board",
          group: "Fleet",
          palette: true,
          slash: { name: "fleet", arguments: true },
          run: async (input?: string) => {
            await handleFleetInput(context, input)
          },
        },
        {
          id: "opencode-agent-fleet.new",
          title: "Fleet: New parallel run…",
          group: "Fleet",
          palette: true,
          run: () => openBoard(context, { autoNew: true }),
        },
        {
          id: "opencode-agent-fleet.stopall",
          title: "Fleet: Stop all runs",
          group: "Fleet",
          palette: true,
          run: async () => {
            await confirmAndStopAll(context, makeApi(context))
          },
        },
        {
          id: "opencode-agent-fleet.disable",
          title: "Agent Fleet: Disable plugin",
          group: "Fleet",
          palette: true,
          run: async () => {
            await confirmAndDisable(context, makeApi(context))
          },
        },
      ],
    }))
    return () => {
      try {
        unregisterRoute?.()
      } catch {
        /* ignore */
      }
      try {
        unregisterSlot?.()
      } catch {
        /* ignore */
      }
    }
  },
})
