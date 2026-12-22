// Headless harness for gui/init.js: stubs the OpenCode Desktop plugin host and walks the UI tree,
// then exercises launch, drag-and-drop, buttons and the kill switch through the fake RPC layer.
// Run: node tests/gui-harness.mjs
import assert from "node:assert/strict"
import fs from "node:fs"

const uiCalls = []
function node(name) {
  return (...args) => {
    const out = { ui: name, args }
    uiCalls.push(out)
    return out
  }
}
const uiStub = {}
for (const name of [
  "box", "row", "col", "frame", "spacer", "divider", "text", "rich", "icon", "image", "video", "shader", "canvas",
  "surface", "metric", "shimmer", "keybind", "button", "iconButton", "switch", "checkbox", "radio", "field", "listbox",
  "option", "select", "segmented", "loader", "progressCircle", "progressBar", "tabs", "collapsible", "slider", "table",
  "tree", "chart", "serverIndicator", "pill", "badge", "settingsRow", "settingsList", "flyoutRow", "dialogHeader",
  "tooltip", "dragItem", "dropZone", "splitPane", "code", "markdown", "virtualList", "terminalSurface", "panelSidebar",
  "genUi", "embed", "each",
]) {
  uiStub[name] = node(name)
}
const pluginStub = { defineWindow: (setup) => ({ __setup: setup }), defineApp: (setup) => ({ __setup: setup }) }

// gui/init.ts is ESM + plain JS (no type annotations), loaded the same way the desktop loader
// sees it: host modules are provided by the loader. Here we translate the two imports for Node.
const guiSource = fs
  .readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
  .replace(/^import plugin from "@opencode\/plugin"\s*$/m, 'const plugin = require("@opencode/plugin")')
  .replace(/^import ui from "@opencode\/ui"\s*$/m, 'const ui = require("@opencode/ui")')
  .replace(/^export default /m, "module.exports = ")
const guiModule = { exports: {} }
new Function("require", "module", "exports", guiSource)(
  (id) => {
    if (id === "@opencode/plugin") return pluginStub
    if (id === "@opencode/ui") return uiStub
    throw new Error("Unexpected require: " + id)
  },
  guiModule,
  guiModule.exports,
)
const pluginDef = guiModule.exports

function makeSignal(initialVersion = 0) {
  let version = initialVersion
  const listeners = []
  return {
    Version: () => version,
    Fire: (...args) => {
      version++
      for (const l of [...listeners]) l(...args)
    },
    Connect: (fn) => {
      listeners.push(fn)
      return () => {
        const idx = listeners.indexOf(fn)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    },
  }
}

function makeEditor(initial) {
  const sig = makeSignal()
  let text = initial || ""
  return {
    Text: () => text,
    SetText: (v) => {
      text = String(v)
      sig.Fire(text)
    },
    Version: () => sig.Version(),
    Focus: () => {},
    Blur: () => {},
    Changed: sig,
    Submitted: makeSignal(),
    FocusChanged: makeSignal(),
    KeyPressed: makeSignal(),
  }
}

const dir = "C:\\work\\demo"
const state = {
  calls: [],
  toasts: [],
  panelOpens: [],
  tabsOpens: [],
  settingsOpens: [],
  store: {},
  lanes: [],
}
const fleetResponse = () => ({
  ok: true,
  lanes: state.lanes,
  groups: ["Default", "Backend"],
  stats: computeStats(state.lanes),
  settings: { concurrency: 4, defaultModel: "deepseek/deepseek-chat" },
  directory: dir,
})
function computeStats(lanes) {
  const s = { total: lanes.length, active: 0, queued: 0, running: 0, waiting: 0, succeeded: 0, failed: 0, stopped: 0 }
  for (const l of lanes) {
    if (l.status === "queued") s.queued++
    else if (l.status === "running" || l.status === "starting") s.running++
    else if (l.status === "waiting") s.waiting++
    else if (l.status === "succeeded") s.succeeded++
    else if (l.status === "failed") s.failed++
    else if (l.status === "stopped") s.stopped++
  }
  s.active = s.running + s.waiting
  return s
}
const ok = (extra) => ({ ok: true, status: 200, json: { output: extra ?? {} }, text: "" })
const handlers = {
  status: () => ok(fleetResponse()),
  catalog: () =>
    ok({
      models: [
        { providerID: "deepseek", modelID: "deepseek-chat", name: "DeepSeek Chat" },
        { providerID: "zhipu", modelID: "glm-5.3", name: "GLM 5.3" },
      ],
      agents: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }],
      defaultModel: "deepseek/deepseek-chat",
    }),
  launch: (input) => {
    const n = input.count || 1
    for (let i = 0; i < n; i++) {
      state.lanes.push({
        id: "ln_" + (state.lanes.length + 1),
        runId: "run_1",
        title: "Lane " + i,
        prompt: input.prompt,
        files: input.files || [],
        model: input.model ? { providerID: input.model.split("/")[0], id: input.model.split("/")[1] } : undefined,
        modelLabel: input.model,
        group: input.group || "Default",
        status: "running",
        sessionID: "ses_" + i,
        createdAt: Date.now(),
        startedAt: Date.now(),
        order: i,
        output: "Working…",
      })
    }
    return ok({ runId: "run_1", lanes: state.lanes })
  },
  move: (input) => {
    const lane = state.lanes.find((l) => l.id === input.id)
    if (lane && input.group) lane.group = input.group
    return ok({ lane })
  },
  setModel: (input) => {
    const lane = state.lanes.find((l) => l.id === input.id)
    if (lane) lane.modelLabel = input.model
    return ok({ lane })
  },
  send: () => ok({ lane: state.lanes[0] }),
  stop: () => ok({ stopped: state.lanes.map((l) => l.id) }),
  retry: () => ok({ lane: state.lanes[0] }),
  remove: () => ok({ removed: true }),
  disable: () => ok({ message: "Agent Fleet disabled in opencode.json." }),
  settings: (input) => ok({ settings: { concurrency: input.concurrency || 4 } }),
}

const ctx = {
  half: "window",
  id: "opencode-agent-fleet",
  contract: "1.22",
  options: {},
  CreateSignal: () => makeSignal(),
  CreateEditor: (initial) => makeEditor(initial),
  GetService(name) {
    if (name === "Server") {
      return {
        RpcAsync: async (id, method, input) => {
          assert.equal(id, "opencode-agent-fleet")
          state.calls.push({ method, input })
          const h = handlers[method]
          if (!h) return { ok: false, status: 404, error: "unknown method " + method, text: "" }
          const res = await h(input || {})
          return res
        },
        OnEvent: () => makeSignal(),
        Connected: makeSignal(),
        IsLive: () => true,
      }
    }
    if (name === "Tabs") {
      return {
        Open: (spec) => {
          state.tabsOpens.push(spec)
          return "tab_1"
        },
        Changed: makeSignal(),
      }
    }
    if (name === "Models") {
      return {
        List: () => [
          { providerId: "deepseek", modelId: "deepseek-chat", name: "DeepSeek Chat", providerName: "DeepSeek", free: false, paid: true },
          { providerId: "zhipu", modelId: "glm-5.3", name: "GLM 5.3", providerName: "Zhipu", free: false, paid: true },
        ],
        Changed: makeSignal(),
      }
    }
    if (name === "Layout") {
      return {
        OpenPanel: (id) => state.panelOpens.push(["open", id]),
        TogglePanel: (id) => state.panelOpens.push(["toggle", id]),
        OpenSettings: (id) => state.settingsOpens.push(id),
      }
    }
    if (name === "Toast") return { Show: (spec) => state.toasts.push(spec) }
    if (name === "Dialog") {
      return {
        ConfirmAsync: async () => true,
        PromptAsync: async () => "follow up",
        SelectAsync: async () => "zhipu/glm-5.3",
        AlertAsync: async () => {},
      }
    }
    if (name === "Store") {
      return {
        Value: (name, def) => ({
          Get: () => (name in state.store ? state.store[name] : def),
          Set: (v) => {
            state.store[name] = v
          },
          Version: () => 0,
          Changed: makeSignal(),
        }),
      }
    }
    throw new Error("Unexpected service " + name)
  },
  AddPanel: (spec) => {
    ctx.panels.push(spec)
    return { Withdraw() {} }
  },
  AddSettingsPage: (spec) => {
    ctx.settingsPages.push(spec)
    return { Withdraw() {} }
  },
  AddSlot: (spec) => {
    ctx.slots.push(spec)
    return { Withdraw() {} }
  },
  AddCommand: (spec) => {
    ctx.commands.push(spec)
    return { Withdraw() {} }
  },
  Disposing: makeSignal(),
  panels: [],
  settingsPages: [],
  slots: [],
  commands: [],
}

pluginDef.__setup(ctx)
await new Promise((r) => setTimeout(r, 30))

assert.equal(ctx.panels.length, 1, "one panel registered")
assert.equal(ctx.panels[0].id, "fleet")
assert.equal(ctx.settingsPages.length, 1, "one settings page registered")
assert.equal(ctx.slots.length, 1, "one slot registered")
assert.equal(ctx.commands.length, 4, "four commands registered")
assert.equal(ctx.panels[0].render instanceof Function, true)

const view = {
  Memo: (key, version, build) => build(),
  Handler: (fn) => fn,
}

function walk(value, visit, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit, seen)
    return
  }
  if (value.ui) visit(value)
  for (const key of ["args"]) {
    if (key in value) walk(value[key], visit, seen)
  }
}

function find(root, uiName, predicate) {
  let found
  walk(root, (node) => {
    if (node.ui === uiName && (!predicate || predicate(node))) found = node
  })
  return found
}
function findAll(root, uiName) {
  const out = []
  walk(root, (node) => {
    if (node.ui === uiName) out.push(node)
  })
  return out
}
function nodeProps(node) {
  for (const arg of node.args || []) if (arg && typeof arg === "object" && !Array.isArray(arg) && !arg.ui) return arg
  return {}
}

// 1. Empty board renders onboarding
const props = { sessionId: "ses_root", directory: dir, active: true, placement: "side", width: 420, height: 800 }
let tree = ctx.panels[0].render(view, props)
assert.ok(tree, "panel renders")
let texts = []
walk(tree, (n) => {
  if (n.ui === "text") texts.push(String(n.args[0]))
})
assert.ok(texts.some((t) => t.includes("No agents running")), "empty state text present: " + texts.slice(0, 8).join(" | "))
assert.ok(texts.some((t) => t.includes("No lanes yet") || t.includes("No agents running")))
assert.ok(find(tree, "field", (n) => nodeProps(n).key === "fleet-prompt"), "prompt field exists")
assert.ok(find(tree, "dragItem", (n) => nodeProps(n).group === "fleet-model"), "model palette has draggable model chips")
assert.ok(find(tree, "field", (n) => nodeProps(n).key === "fleet-model-filter"), "model filter field exists")

// 2. Drop files onto the composer, then launch 2 lanes on GLM
const composer = find(tree, "frame", (n) => nodeProps(n).key === "fleet-composer")
assert.ok(composer && typeof nodeProps(composer).onFileDrop === "function", "composer has onFileDrop")
nodeProps(composer).onFileDrop({ paths: ["C:\\work\\demo\\a.ts", "C:\\work\\demo\\b.png"] })
tree = ctx.panels[0].render(view, props)
// Set prompt text
const promptEditor = ctx.CreateEditor ? null : null
// The editor instance is internal; find the field node and use its editor prop
const promptField = find(tree, "field", (n) => nodeProps(n).key === "fleet-prompt")
assert.ok(promptField, "prompt field after drop")
nodeProps(promptField).editor.SetText("Fix the login page")
tree = ctx.panels[0].render(view, props)
const launchBtn = find(tree, "button", (n) => nodeProps(n).key === "fleet-launch")
assert.ok(launchBtn, "launch button exists")
await nodeProps(launchBtn).onPress()
await new Promise((r) => setTimeout(r, 20))
const launchCall = state.calls.find((c) => c.method === "launch")
assert.ok(launchCall, "launch RPC called")
assert.equal(launchCall.input.prompt, "Fix the login page")
assert.equal(launchCall.input.count, 2)
assert.deepEqual(launchCall.input.files, ["C:\\work\\demo\\a.ts", "C:\\work\\demo\\b.png"])
assert.equal(launchCall.input.directory, dir)

// 3. Board now shows lane cards with drag/drop + actions
tree = ctx.panels[0].render(view, props)
assert.equal(state.lanes.length, 2)
texts = []
walk(tree, (n) => {
  if (n.ui === "text") texts.push(String(n.args[0]))
})
assert.ok(texts.some((t) => t === "Lane 0"), "lane titles rendered")
const laneDrags = findAll(tree, "dragItem").filter((n) => nodeProps(n).group === "fleet-lane")
assert.equal(laneDrags.length, 2, "two draggable lanes")
const laneDropZones = findAll(tree, "dropZone").filter((n) => nodeProps(n).group === "fleet-lane")
assert.ok(laneDropZones.length >= 2, "lane drop zones exist")
const modelDropZone = find(tree, "dropZone", (n) => nodeProps(n).key === "modelzone-ln_1")
assert.ok(modelDropZone, "lane model drop zone exists")

// Drag lane 2 before lane 1
const dropOnLane1 = findAll(tree, "dropZone").find((n) => nodeProps(n).key === "drop-ln_1")
await nodeProps(dropOnLane1).onDrop({ data: "ln_2", placement: "before" })
await new Promise((r) => setTimeout(r, 10))
const moveCall = state.calls.find((c) => c.method === "move" && c.input.id === "ln_2")
assert.ok(moveCall, "move RPC called on lane drop")
assert.equal(moveCall.input.beforeId, "ln_1")

// Drag lane 1 onto the Backend group
const groupDrop = find(tree, "dropZone", (n) => nodeProps(n).key === "group-Backend")
assert.ok(groupDrop, "group Backend drop zone exists")
await nodeProps(groupDrop).onDrop({ data: "ln_1", placement: "inside" })
await new Promise((r) => setTimeout(r, 10))
assert.ok(state.calls.some((c) => c.method === "move" && c.input.id === "ln_1" && c.input.group === "Backend"))

// Drag GLM model chip onto lane 1
const modelZone = findAll(tree, "dropZone").find((n) => nodeProps(n).key === "modelzone-ln_1")
assert.ok(modelZone, "lane model zone before model drop")
await nodeProps(modelZone).onDrop({ data: "zhipu/glm-5.3" })
await new Promise((r) => setTimeout(r, 10))
assert.ok(state.calls.some((c) => c.method === "setModel" && c.input.id === "ln_1" && c.input.model === "zhipu/glm-5.3"))

// Drop files on a lane -> send RPC
const cardFrame = find(tree, "frame", (n) => nodeProps(n).key === "card-ln_1")
assert.ok(cardFrame && typeof nodeProps(cardFrame).onFileDrop === "function", "lane frame has onFileDrop")
await nodeProps(cardFrame).onFileDrop({ paths: ["C:\\work\\demo\\spec.md"] })
await new Promise((r) => setTimeout(r, 10))
const sendCall = state.calls.find((c) => c.method === "send" && c.input.id === "ln_1")
assert.ok(sendCall, "send RPC called on lane file drop")
assert.deepEqual(sendCall.input.files, ["C:\\work\\demo\\spec.md"])

// Open button opens the session tab
tree = ctx.panels[0].render(view, props)
const openBtn = find(tree, "button", (n) => nodeProps(n).key === "open-ln_1")
assert.ok(openBtn, "open button exists")
nodeProps(openBtn).onPress()
assert.equal(state.tabsOpens.length, 1)
assert.equal(state.tabsOpens[0].sessionId, "ses_0")

// 4. Settings page renders, can change concurrency and disable
const settingsTree = ctx.settingsPages[0].render(view, {})
assert.ok(settingsTree, "settings page renders")
const settingsSelect = find(settingsTree, "select", (n) => nodeProps(n).key === "fleet-setting-concurrency")
assert.ok(settingsSelect, "concurrency select exists")
await nodeProps(settingsSelect).onChange({ value: "8" })
await new Promise((r) => setTimeout(r, 10))
assert.ok(state.calls.some((c) => c.method === "settings" && c.input.concurrency === 8))
const disableBtn = find(settingsTree, "button", (n) => nodeProps(n).key === "fleet-disable-button")
assert.ok(disableBtn, "disable button exists")
await nodeProps(disableBtn).onPress()
await new Promise((r) => setTimeout(r, 10))
assert.ok(state.calls.some((c) => c.method === "disable"), "disable RPC called")

// 5. Commands
const cmdOpen = ctx.commands.find((c) => c.id === "open")
await cmdOpen.run("disable")
assert.ok(state.calls.filter((c) => c.method === "disable").length >= 2, "slash disable calls RPC")
const cmdNew = ctx.commands.find((c) => c.id === "new")
cmdNew.run()
assert.ok(state.panelOpens.some((p) => p[0] === "open" && p[1] === "fleet"), "new opens panel")
const cmdStop = ctx.commands.find((c) => c.id === "stop-all")
await cmdStop.run()
assert.ok(state.calls.some((c) => c.method === "stop" && c.input.all === true))

// 6. Sidebar slot renders with active fleet
const slot = ctx.slots.find((s) => s.id === "fleet-sidebar")
const slotTree = slot.render(view, {})
assert.ok(slotTree, "sidebar slot renders with lanes")
let slotText = ""
walk(slotTree, (n) => {
  if (n.ui === "text") slotText += String(n.args[0])
})
assert.ok(slotText.includes("Fleet:"), "sidebar text mentions Fleet: " + slotText)

console.log("PASS gui-harness: panel, composer file drop, launch, lane reorder/group drop, model drop, lane file drop, settings, commands, sidebar")
// Stop the plugin's timers so the Node process exits.
try {
  ctx.Disposing.Fire("quit")
} catch {
  /* ignore */
}
process.exit(0)
