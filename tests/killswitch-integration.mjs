// Live kill-switch verification: runs a real OpenCode server on a temporary config,
// calls the plugin's own disable RPC, checks the plugin unloads (RPC gone, plugin not listed),
// then re-enables it through installPlugin and checks it loads again.
// Run: node tests/killswitch-integration.mjs [path-to-opencode-executable]
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { installPlugin } from "../src/config.mjs"

const opencodeBin =
  process.argv[2] ||
  path.join(process.env.APPDATA || "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe")
const pluginDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const pluginPath = pluginDir.replace(/\\/g, "/")
const port = 4914
const base = `http://127.0.0.1:${port}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let passed = 0
function check(cond, msg) {
  if (!cond) throw new Error("FAIL: " + msg)
  passed++
  console.log("PASS " + msg)
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fleet-killswitch-"))
const configDir = path.join(tmp, "config")
const projectDir = path.join(tmp, "project")
await fs.mkdir(configDir, { recursive: true })
await fs.mkdir(projectDir, { recursive: true })
const configFile = path.join(configDir, "opencode.json")
const original = `{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": [${JSON.stringify(pluginPath)}]\n}\n`
await fs.writeFile(configFile, original, "utf8")

let child
let output = ""
try {
  child = spawn(opencodeBin, ["serve", "--port", String(port)], {
    cwd: projectDir,
    env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout.on("data", (d) => (output += d.toString()))
  child.stderr.on("data", (d) => (output += d.toString()))
  const deadline = Date.now() + 20000
  let password = null
  while (Date.now() < deadline) {
    const m = /server password (\S+)/.exec(output)
    if (m) {
      password = m[1]
      break
    }
    await sleep(200)
  }
  check(!!password, "OpenCode server started and printed its password")
  const auth = { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") }
  const jsonHeaders = { ...auth, "content-type": "application/json" }
  const rpc = async (method, input = {}) => {
    const res = await fetch(`${base}/api/rpc/opencode-agent-fleet/${method}`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ input }),
    })
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
    const out = body && typeof body === "object" && "output" in body ? body.output : body
    return { status: res.status, ok: res.ok, out, text }
  }
  const pluginListed = async () => {
    const res = await fetch(`${base}/api/plugin`, { headers: auth })
    const j = await res.json()
    return (j.data || []).some((p) => p.id === "opencode-agent-fleet")
  }

  await fetch(`${base}/api/plugin`, { headers: auth }).then((r) => r.text())
  await sleep(1500)
  let st = await rpc("status")
  if (!(st.status === 200 && st.out && st.out.ok === true)) {
    console.log("status response:", st.status, st.text.slice(0, 400))
    console.log("server output:", output.slice(0, 2000))
    console.log("config path:", configFile, "plugin path:", pluginPath)
  }
  check(st.status === 200 && st.out && st.out.ok === true, "plugin loaded: status RPC works")
  check(await pluginListed(), "plugin is listed in /api/plugin")

  // Kill switch through the plugin's own RPC.
  const dis = await rpc("disable")
  check(dis.status === 200 && dis.out && dis.out.ok === true, "disable RPC returns ok")
  const afterDisable = await fs.readFile(configFile, "utf8")
  check(afterDisable.includes('"-opencode-agent-fleet"'), "config now contains the negative kill-switch entry")
  check(!afterDisable.includes(pluginPath), "positive plugin entry was removed from the config")
  check(afterDisable.includes("$schema"), "unrelated config content preserved")

  // OpenCode watches config and reloads plugins; wait for the unload.
  let unloaded = false
  const unloadDeadline = Date.now() + 15000
  while (Date.now() < unloadDeadline) {
    const st2 = await rpc("status")
    const listed = await pluginListed()
    if (st2.status >= 400 && !listed) {
      unloaded = true
      break
    }
    await sleep(300)
  }
  check(unloaded, "after reload OpenCode no longer loads the plugin (RPC gone and plugin unlisted)")

  // Re-enable through the helper with a custom spec, wait for reload.
  const env = { ...process.env, OPENCODE_CONFIG_DIR: configDir, HOME: tmp, USERPROFILE: tmp }
  const en = await installPlugin({ env, directory: projectDir, file: configFile, spec: pluginPath })
  check(en.ok === true && en.changed === true, "installPlugin re-enables the plugin")
  const afterEnable = await fs.readFile(configFile, "utf8")
  check(afterEnable.includes(JSON.stringify(pluginPath)), "positive plugin entry restored")
  check(!afterEnable.includes('"-opencode-agent-fleet"'), "negative entry removed")

  let reloaded = false
  const reloadDeadline = Date.now() + 15000
  while (Date.now() < reloadDeadline) {
    const st3 = await rpc("status")
    if (st3.status === 200 && st3.out && st3.out.ok === true) {
      reloaded = true
      break
    }
    await sleep(300)
  }
  check(reloaded, "after re-enable OpenCode loads the plugin again")
  check(await pluginListed(), "plugin is listed again in /api/plugin")

  console.log(`\nALL KILL-SWITCH CHECKS PASSED (${passed})`)
} finally {
  if (child) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  try {
    await fs.rm(tmp, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
