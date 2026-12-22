// Unit tests for the comment-preserving config editor and kill switch.
// Run: node --test tests/unit.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  PLUGIN_ID,
  PLUGIN_SPEC,
  parseJsonc,
  readPluginEntries,
  readArrayEntries,
  disabledStateFromText,
  mentionsPluginEntry,
  installPlugin,
  enablePlugin,
  disablePlugin,
  statusPlugin,
  runCli,
} from "../src/config.mjs"

async function tmpdir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), "fleet-config-test-"))
}

test("parseJsonc strips comments and trailing commas", () => {
  const obj = parseJsonc(`{
    // a comment
    "a": 1, /* block */
    "b": [1, 2,],
  }`)
  assert.deepEqual(obj, { a: 1, b: [1, 2] })
})

test("disabledStateFromText understands positive and negative entries", () => {
  assert.equal(disabledStateFromText(`{"plugins":["opencode-agent-fleet"]}`).disabled, false)
  assert.equal(disabledStateFromText(`{"plugins":["opencode-agent-fleet"]}`).positive, true)
  assert.equal(disabledStateFromText(`{"plugins":["opencode-agent-fleet","-opencode-agent-fleet"]}`).disabled, true)
  assert.equal(disabledStateFromText(`{"plugin":["opencode-agent-fleet"],"plugins":["-opencode-agent-fleet"]}`).disabled, true)
  assert.equal(disabledStateFromText(`{"plugins":["-opencode-agent-fleet","opencode-agent-fleet"]}`).disabled, false)
  assert.equal(disabledStateFromText(`{"plugins":["other-plugin"]}`).positive, false)
  assert.equal(disabledStateFromText(`{"plugins":["github:someone/opencode-agent-fleet#main"]}`).positive, true)
  assert.equal(disabledStateFromText(`{"plugins":[{"package":"opencode-agent-fleet","options":{}}]}`).positive, true)
  assert.equal(mentionsPluginEntry("-opencode-agent-fleet"), true)
  assert.equal(mentionsPluginEntry("opencode-swarm"), false)
})

test("installPlugin adds native plugins entry without disturbing legacy plugin, then disable removes it and adds the kill switch", async () => {
  const dir = await tmpdir()
  const configDir = path.join(dir, "config")
  await fs.mkdir(configDir, { recursive: true })
  const file = path.join(configDir, "opencode.json")
  const original = `{
  "$schema": "https://opencode.ai/config.json",
  // my providers
  "plugin": ["opencode-swarm"],
  "model": "deepseek/deepseek-chat"
}
`
  await fs.writeFile(file, original, "utf8")
  const env = { HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: path.join(dir, ".config"), OPENCODE_CONFIG_DIR: configDir }

  const installed = await installPlugin({ env, directory: dir })
  assert.equal(installed.ok, true)
  assert.equal(installed.changed, true)
  let text = await fs.readFile(file, "utf8")
  assert.match(text, /\/\/ my providers/, "comments are preserved")
  let parsed = parseJsonc(text)
  assert.deepEqual(parsed.plugin, ["opencode-swarm"])
  assert.deepEqual(parsed.plugins, [PLUGIN_SPEC])
  assert.equal(parsed.model, "deepseek/deepseek-chat")
  let status = await statusPlugin({ env, directory: dir })
  assert.equal(status.enabled, true)

  // Installing again is a no-op.
  const again = await installPlugin({ env, directory: dir })
  assert.equal(again.changed, false)

  const disabled = await disablePlugin({ env, directory: dir })
  assert.equal(disabled.ok, true)
  assert.equal(disabled.changed, true)
  text = await fs.readFile(file, "utf8")
  assert.match(text, /\/\/ my providers/)
  parsed = parseJsonc(text)
  assert.deepEqual(parsed.plugin, ["opencode-swarm"], "legacy entries stay")
  assert.deepEqual(parsed.plugins, [`-${PLUGIN_ID}`], "positive entry replaced by the negative kill switch")
  status = await statusPlugin({ env, directory: dir })
  assert.equal(status.enabled, false)
  assert.equal(status.disabledByKillSwitch, true)

  // Disable again is a no-op.
  const disabledAgain = await disablePlugin({ env, directory: dir })
  assert.equal(disabledAgain.changed, false)

  // Enable removes the negative entry and re-adds the package.
  const enabled = await enablePlugin({ env, directory: dir })
  assert.equal(enabled.ok, true)
  parsed = parseJsonc(await fs.readFile(file, "utf8"))
  assert.deepEqual(parsed.plugins, [PLUGIN_SPEC])
  status = await statusPlugin({ env, directory: dir })
  assert.equal(status.enabled, true)
})

test("installPlugin handles a legacy plugin entry for this plugin by moving it to plugins", async () => {
  const dir = await tmpdir()
  const configDir = path.join(dir, "config")
  await fs.mkdir(configDir, { recursive: true })
  const file = path.join(configDir, "opencode.json")
  await fs.writeFile(file, JSON.stringify({ plugin: ["opencode-swarm", "opencode-agent-fleet"] }, null, 2), "utf8")
  const env = { HOME: dir, USERPROFILE: dir, OPENCODE_CONFIG_DIR: configDir }
  await installPlugin({ spec: "github:linwetalion/opencode-agent-fleet", env, directory: dir })
  const parsed = parseJsonc(await fs.readFile(file, "utf8"))
  assert.deepEqual(parsed.plugin, ["opencode-swarm"])
  assert.deepEqual(parsed.plugins, ["github:linwetalion/opencode-agent-fleet"])
})

test("disablePlugin adds the kill switch to the global config when no positive entry exists", async () => {
  const dir = await tmpdir()
  const configDir = path.join(dir, "config")
  await fs.mkdir(configDir, { recursive: true })
  const file = path.join(configDir, "opencode.json")
  await fs.writeFile(file, `{"plugins": ["opencode-swarm"]}\n`, "utf8")
  const env = { HOME: dir, USERPROFILE: dir, OPENCODE_CONFIG_DIR: configDir }
  const res = await disablePlugin({ env, directory: dir })
  assert.equal(res.ok, true)
  assert.equal(res.changed, true)
  const parsed = parseJsonc(await fs.readFile(file, "utf8"))
  assert.deepEqual(parsed.plugins, ["opencode-swarm", "-opencode-agent-fleet"])
  const status = await statusPlugin({ env, directory: dir })
  assert.equal(status.enabled, false)
  assert.equal(status.disabledByKillSwitch, true)
})

test("disablePlugin removes a positive entry from a project config too", async () => {
  const base = await tmpdir()
  const configDir = path.join(base, "global")
  const project = path.join(base, "proj")
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(path.join(project, ".opencode"), { recursive: true })
  const projectFile = path.join(project, ".opencode", "opencode.jsonc")
  await fs.writeFile(projectFile, `{\n  "plugins": ["./local/opencode-agent-fleet", "other"],\n}\n`, "utf8")
  const env = { HOME: base, USERPROFILE: base, OPENCODE_CONFIG_DIR: configDir }
  const res = await disablePlugin({ env, directory: project })
  assert.equal(res.ok, true)
  const projectParsed = parseJsonc(await fs.readFile(projectFile, "utf8"))
  assert.deepEqual(projectParsed.plugins, ["other", "-opencode-agent-fleet"])
})

test("installPlugin creates a config file when none exists", async () => {
  const dir = await tmpdir()
  const env = { HOME: dir, USERPROFILE: dir, OPENCODE_CONFIG_DIR: path.join(dir, "cfg") }
  const res = await installPlugin({ env, directory: dir, spec: "opencode-agent-fleet" })
  assert.equal(res.ok, true)
  assert.equal(res.changed, true)
  const parsed = parseJsonc(await fs.readFile(res.file, "utf8"))
  assert.deepEqual(parsed.plugins, ["opencode-agent-fleet"])
  assert.equal(parsed.$schema, "https://opencode.ai/config.json")
})

test("runCli dispatch: install/status/disable", async () => {
  const dir = await tmpdir()
  const configDir = path.join(dir, "cfg")
  await fs.mkdir(configDir, { recursive: true })
  await fs.writeFile(path.join(configDir, "opencode.json"), `{}\n`, "utf8")
  const env = { HOME: dir, USERPROFILE: dir, OPENCODE_CONFIG_DIR: configDir }
  const inst = await runCli(["install"], env)
  assert.equal(inst.ok, true)
  const st = await runCli(["status"], env)
  assert.equal(st.enabled, true)
  const dis = await runCli(["disable"], env)
  assert.equal(dis.ok, true)
  const st2 = await runCli(["status"], env)
  assert.equal(st2.enabled, false)
  const bad = await runCli(["nope"], env)
  assert.equal(bad.ok, false)
})

test("readArrayEntries and readPluginEntries parse object plugin entries", () => {
  const text = `{"plugins":[{"package":"opencode-agent-fleet","options":{"a":1}}, "x"], "plugin":["y"]}`
  assert.deepEqual(readArrayEntries(text, "plugins"), ["opencode-agent-fleet", "x"])
  const entries = readPluginEntries(text)
  assert.deepEqual(entries.legacy, ["y"])
  assert.deepEqual(entries.plugins, ["opencode-agent-fleet", "x"])
})
