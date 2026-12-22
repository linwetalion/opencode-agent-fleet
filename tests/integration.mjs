// End-to-end integration test for the server part against a real OpenCode server
// configured with a mock OpenAI-compatible model provider (see tests/integration.md).
// Usage: node tests/integration.mjs <baseUrl> <servicePassword>
const base = process.argv[2] || "http://127.0.0.1:4910"
const password = process.argv[3]
if (!password) {
  console.error("Usage: node tests/integration.mjs <baseUrl> <servicePassword>")
  process.exit(2)
}
const auth = { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") }
const jsonHeaders = { ...auth, "content-type": "application/json" }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let passed = 0
function check(cond, message) {
  if (!cond) throw new Error("FAIL: " + message)
  passed++
  console.log("PASS " + message)
}

async function rpc(method, input = {}) {
  const res = await fetch(`${base}/api/rpc/opencode-agent-fleet/${method}`, {
    method: "POST",
    headers: jsonHeaders,
    // OpenCode 2.2.x wraps RPC input in { input }; newer builds also accept this shape.
    body: JSON.stringify({ input }),
  })
  const text = await res.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`RPC ${method} returned non-JSON (${res.status}): ${text.slice(0, 300)}`)
  }
  if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}: ${text.slice(0, 500)}`)
  const out = body && typeof body === "object" && "output" in body ? body.output : body
  return out
}

const info = await (await fetch(`${base}/api/info`, { headers: auth })).json()
console.log("server version", info.version)
// Trigger location/plugin loading, then wait for the plugin.
await fetch(`${base}/api/plugin`, { headers: auth }).then((r) => r.text())
await sleep(1500)

// 0. Clean any leftover fleet state from a previous test run
await rpc("stop", { all: true }).catch(() => {})
await rpc("clear", { finishedOnly: true }).catch(() => {})
await sleep(150)

// 1. Status (empty fleet)
let status = await rpc("status", {})
check(status.ok === true, "status returns ok")
check(Array.isArray(status.lanes) && status.lanes.length === 0, "fleet starts empty")
check(typeof status.settings?.concurrency === "number", "status carries settings")

// 2. Catalog: mock provider models must be visible (any connected provider, not Claude/OpenAI specific)
const catalog = await rpc("catalog", {})
check(catalog.ok !== false, "catalog returns ok")
const modelKeys = (catalog.models || []).map((m) => `${m.providerID}/${m.modelID}`)
check(modelKeys.includes("mock/mock-1") && modelKeys.includes("mock/mock-2"), "catalog lists connected mock models: " + modelKeys.filter((k) => k.startsWith("mock/")).join(", "))

// 3. Launch 2 parallel lanes with different models (fan-out)
const t0 = Date.now()
const launch = await rpc("launch", {
  prompt: "Say hello from the fleet integration test",
  count: 2,
  models: ["mock/mock-1", "mock/mock-2"],
  group: "Tests",
})
check(launch.ok === true, "launch returns ok")
check(launch.lanes?.length === 2, "launch created 2 lanes")
const laneIds = launch.lanes.map((l) => l.id)
const modelsUsed = launch.lanes.map((l) => `${l.model?.providerID}/${l.model?.id}`)
check(modelsUsed.includes("mock/mock-1") && modelsUsed.includes("mock/mock-2"), "models pool spread across lanes: " + modelsUsed.join(", "))
check(launch.lanes.every((l) => l.status === "queued" || l.status === "starting" || l.status === "running"), "lanes start queued/starting/running")

// 4. Wait for both lanes to finish
let snapshot = status
const deadline = Date.now() + 25000
for (;;) {
  snapshot = await rpc("status", {})
  const lanes = snapshot.lanes.filter((l) => laneIds.includes(l.id))
  if (lanes.length === 2 && lanes.every((l) => ["succeeded", "failed", "stopped"].includes(l.status))) break
  if (Date.now() > deadline) break
  await sleep(300)
}
const done = snapshot.lanes.filter((l) => laneIds.includes(l.id))
check(done.length === 2 && done.every((l) => l.status === "succeeded"), "both lanes succeeded: " + done.map((l) => `${l.id}:${l.status}:${l.error || ""}`).join(", "))
check(done.every((l) => typeof l.output === "string" && l.output.includes("Mock reply")), "lane output captured from assistant messages")
check(done.every((l) => l.sessionID && l.sessionID.startsWith("ses_")), "lanes have OpenCode session ids")
check(done.every((l) => l.tokens && l.tokens.input > 0), "token usage recorded")
const wall = Date.now() - t0
check(wall < 15000, `parallel launch completed quickly (${wall}ms, two mock requests each ~300ms)`)

// 5. Send a follow-up to a finished lane (resumes its session)
const first = done[0]
const sent = await rpc("send", { id: first.id, text: "Follow-up question to the same session" })
check(sent.ok === true, "send returns ok")
check(sent.lane?.status === "running", "send resumes a finished lane (status running)")
const sendDeadline = Date.now() + 20000
let afterSend
for (;;) {
  snapshot = await rpc("status", {})
  afterSend = snapshot.lanes.find((l) => l.id === first.id)
  if (afterSend && afterSend.status === "succeeded" && afterSend.finishedAt) break
  if (Date.now() > sendDeadline) break
  await sleep(300)
}
check(afterSend && afterSend.status === "succeeded", "lane settled again after follow-up: " + (afterSend && afterSend.status))

// 6. Per-lane tasks with explicit models, move to group, setModel, retry, remove
const tasksLaunch = await rpc("launch", {
  tasks: [
    { prompt: "Task A", model: "mock/mock-1", title: "Task A title", group: "Alpha" },
    { prompt: "Task B", model: "mock/mock-2", title: "Task B title", group: "Alpha" },
  ],
})
check(tasksLaunch.ok === true && tasksLaunch.lanes.length === 2, "launch with tasks[] creates one lane per task")
const [a, b] = tasksLaunch.lanes
check(a.group === "Alpha" && b.title === "Task B title", "per-lane group/title respected")
const moved = await rpc("move", { id: a.id, group: "Beta", beforeId: undefined })
check(moved.ok === true && moved.lane?.group === "Beta", "move changes the lane group")
const movedBack = await rpc("move", { id: a.id, group: "Alpha", beforeId: b.id })
check(movedBack.ok === true && movedBack.lane?.group === "Alpha", "move back with beforeId works")
const changed = await rpc("setModel", { id: a.id, model: "mock/mock-2" })
check(changed.ok === true && changed.lane?.model?.id === "mock-2", "setModel updates the lane model")

// Wait for tasks launch lanes to finish before retrying one of them
const waitRes = await rpc("wait", { ids: [a.id, b.id], timeoutSec: 25 })
check(waitRes.ok === true && waitRes.timedOut === false, "wait resolves when lanes settle")
check(waitRes.lanes.every((l) => l.status === "succeeded"), "tasks lanes succeeded")

const retried = await rpc("retry", { id: a.id, model: "mock/mock-1" })
check(
  retried.ok === true && retried.lane?.id !== a.id && ["queued", "starting", "running"].includes(retried.lane?.status),
  "retry clones into a new lane (" + (retried.lane && retried.lane.status) + ")" + (retried.error ? " error=" + retried.error : ""),
)
const waitRetry = await rpc("wait", { ids: [retried.lane.id], timeoutSec: 25 })
check(waitRetry.ok === true && waitRetry.lanes.every((l) => l.status === "succeeded"), "retried lane succeeded")
check(waitRetry.lanes[0].model?.id === "mock-1", "retry used the requested model override")

// 7. Stop all + clear finished
const stopped = await rpc("stop", { all: true })
check(stopped.ok === true, "stop all returns ok")
const cleared = await rpc("clear", { finishedOnly: true })
check(cleared.ok === true && cleared.cleared > 0, "clear removes finished lanes")
status = await rpc("status", {})
check(status.lanes.length === 0, "fleet empty after clear")

// 8. Remove
const oneMore = await rpc("launch", { prompt: "to remove", model: "mock/mock-1" })
const removed = await rpc("remove", { id: oneMore.lanes[0].id, deleteSession: true })
check(removed.ok === true, "remove deletes a lane")
status = await rpc("status", {})
check(status.lanes.length === 0, "fleet empty after remove")

console.log(`\nALL INTEGRATION CHECKS PASSED (${passed}) on OpenCode ${info.version}`)
