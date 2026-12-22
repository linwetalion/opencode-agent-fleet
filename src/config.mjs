// Comment-preserving OpenCode configuration edits for the Agent Fleet kill switch.
// Usable from the server plugin (Bun/Node) and from bin/opencode-fleet.mjs (plain Node).
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"

export const PLUGIN_ID = "opencode-agent-fleet"
export const PLUGIN_SPEC = "github:linwetalion/opencode-agent-fleet"
export const CONFIG_SCHEMA = "https://opencode.ai/config.json"

function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir()
}

export function globalConfigDir(env = process.env) {
  if (env.OPENCODE_CONFIG_DIR) return path.resolve(env.OPENCODE_CONFIG_DIR)
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "opencode")
  return path.join(homeDir(env), ".config", "opencode")
}

function existingFiles(files) {
  return files.filter((f) => f && typeof f === "string")
}

async function isFile(file) {
  try {
    const st = await fs.stat(file)
    return st.isFile()
  } catch {
    return false
  }
}

// ---- Minimal JSONC scanner -------------------------------------------------

export function stripCommentsAndTrailingCommas(text) {
  let out = ""
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') {
      const end = skipString(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  // remove trailing commas before } or ] outside strings
  let result = ""
  let inString = false
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]
    if (inString) {
      result += ch
      if (ch === "\\") {
        result += out[j + 1] ?? ""
        j++
      } else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      result += ch
      continue
    }
    if (ch === ",") {
      let k = j + 1
      while (k < out.length && /\s/.test(out[k])) k++
      if (out[k] === "}" || out[k] === "]") continue
    }
    result += ch
  }
  return result
}

export function parseJsonc(text) {
  const cleaned = stripCommentsAndTrailingCommas(text)
  if (!cleaned.trim()) return {}
  return JSON.parse(cleaned)
}

function skipWsComments(text, i) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (text[i] === "/" && text[i + 1] === "/") {
      i += 2
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }
    return i
  }
}

function skipString(text, i) {
  // i points at the opening quote
  let j = i + 1
  while (j < text.length) {
    if (text[j] === "\\") {
      j += 2
      continue
    }
    if (text[j] === '"') return j + 1
    j++
  }
  return j
}

function skipValue(text, i) {
  i = skipWsComments(text, i)
  const ch = text[i]
  if (ch === '"') return skipString(text, i)
  if (ch === "{" || ch === "[") {
    let depth = 0
    let j = i
    while (j < text.length) {
      const c = text[j]
      if (c === '"') {
        j = skipString(text, j)
        continue
      }
      if (c === "/" && text[j + 1] === "/") {
        j += 2
        while (j < text.length && text[j] !== "\n") j++
        continue
      }
      if (c === "/" && text[j + 1] === "*") {
        j += 2
        while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j++
        j += 2
        continue
      }
      if (c === "{" || c === "[") depth++
      else if (c === "}" || c === "]") {
        depth--
        if (depth === 0) return j + 1
      }
      j++
    }
    return j
  }
  let j = i
  while (j < text.length && !/[,\]\}\s]/.test(text[j])) j++
  return j
}

function parseStringToken(text, i) {
  const end = skipString(text, i)
  const raw = text.slice(i, end)
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    value = raw.slice(1, -1)
  }
  return { value, end }
}

/** Finds a top-level property in the root object and returns its value span. */
function findTopLevelProperty(text, key) {
  let i = skipWsComments(text, 0)
  if (text[i] !== "{") return null
  i++
  for (;;) {
    i = skipWsComments(text, i)
    if (i >= text.length || text[i] === "}") return null
    if (text[i] !== '"') return null
    const keyTok = parseStringToken(text, i)
    i = skipWsComments(text, keyTok.end)
    if (text[i] !== ":") return null
    i = skipWsComments(text, i + 1)
    const valueStart = i
    const valueEnd = skipValue(text, valueStart)
    if (keyTok.value === key) return { valueStart, valueEnd }
    i = skipWsComments(text, valueEnd)
    if (text[i] === ",") {
      i++
      continue
    }
    return null
  }
}

function findRootClose(text) {
  let i = skipWsComments(text, 0)
  if (text[i] !== "{") return -1
  i++
  for (;;) {
    i = skipWsComments(text, i)
    if (i >= text.length) return -1
    if (text[i] === "}") return i
    if (text[i] !== '"') return -1
    const keyTok = parseStringToken(text, i)
    i = skipWsComments(text, keyTok.end)
    if (text[i] !== ":") return -1
    i = skipWsComments(text, i + 1)
    i = skipValue(text, i)
    i = skipWsComments(text, i)
    if (text[i] === "}") return i
    if (text[i] === ",") {
      i++
      continue
    }
    return -1
  }
}

function arrayElements(text, start, end) {
  // start points at '[', end at the matching ']' (exclusive)
  const elements = []
  let i = start + 1
  let prevComma = null
  while (i < end) {
    i = skipWsComments(text, i)
    if (i >= end || text[i] === "]") break
    const elStart = i
    const elEnd = skipValue(text, elStart)
    i = skipWsComments(text, elEnd)
    let commaAfter = null
    if (text[i] === ",") {
      commaAfter = i
      i++
    }
    elements.push({ start: elStart, end: elEnd, commaAfter, prevComma })
    prevComma = commaAfter
    if (commaAfter == null) {
      i = skipWsComments(text, i)
      if (text[i] === "]") break
      // Be defensive: stop if the scanner lost sync.
      if (text[i] !== ",") break
    }
  }
  return elements
}

function elementValue(text, el) {
  const raw = text.slice(el.start, el.end).trim()
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw.slice(1, -1)
    }
  }
  if (raw.startsWith("{")) {
    try {
      return parseJsonc(raw)
    } catch {
      return null
    }
  }
  return null
}

function applyLineIndent(text, pos) {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1
  const match = /^[ \t]*/.exec(text.slice(lineStart, pos))
  return match ? match[0] : ""
}

function appendToArray(text, key, values) {
  const prop = findTopLevelProperty(text, key)
  if (!prop || text[prop.valueStart] !== "[") return null
  const close = prop.valueEnd - 1
  const els = arrayElements(text, prop.valueStart, prop.valueEnd)
  const closeIndent = applyLineIndent(text, close)
  const multiline = text.slice(prop.valueStart, close).includes("\n")
  if (els.length === 0) {
    if (multiline) {
      const inner = "\n" + closeIndent + "  " + values.map((v) => JSON.stringify(v)).join(",\n" + closeIndent + "  ") + "\n" + closeIndent
      return text.slice(0, prop.valueStart + 1) + inner + text.slice(close)
    }
    return text.slice(0, prop.valueStart + 1) + values.map((v) => JSON.stringify(v)).join(", ") + text.slice(close)
  }
  const last = els[els.length - 1]
  if (multiline) {
    const itemIndent = applyLineIndent(text, last.start) || closeIndent + "  "
    const hasTrailingComma = last.commaAfter != null
    const insertion = (hasTrailingComma ? "" : ",") + values.map((v) => "\n" + itemIndent + JSON.stringify(v)).join(",")
    if (hasTrailingComma) {
      const afterComma = last.commaAfter + 1
      return text.slice(0, afterComma) + insertion + text.slice(afterComma)
    }
    return text.slice(0, last.end) + insertion + text.slice(last.end)
  }
  const hasTrailingComma = last.commaAfter != null
  const insertion = (hasTrailingComma ? " " : ", ") + values.map((v) => JSON.stringify(v)).join(", ")
  if (hasTrailingComma) {
    return text.slice(0, last.commaAfter + 1) + insertion + text.slice(last.commaAfter + 1)
  }
  return text.slice(0, last.end) + insertion + text.slice(last.end)
}

function removeFromArray(text, key, predicate) {
  const prop = findTopLevelProperty(text, key)
  if (!prop || text[prop.valueStart] !== "[") return text
  let current = text
  for (let pass = 0; pass < 50; pass++) {
    const span = findTopLevelProperty(current, key)
    if (!span || current[span.valueStart] !== "[") return current
    const els = arrayElements(current, span.valueStart, span.valueEnd)
    let removed = false
    for (let idx = els.length - 1; idx >= 0; idx--) {
      const el = els[idx]
      const value = elementValue(current, el)
      if (!predicate(value)) continue
      let from = el.start
      let to = el.end
      if (el.commaAfter != null) {
        to = el.commaAfter + 1
        // also swallow one following newline indentation block for multiline arrays
        while (to < current.length && (current[to] === " " || current[to] === "\t")) to++
      } else if (el.prevComma != null) {
        from = el.prevComma
      }
      current = current.slice(0, from) + current.slice(to)
      removed = true
      break
    }
    if (!removed) return current
  }
  return current
}

function insertProperty(text, key, values) {
  const close = findRootClose(text)
  if (close < 0) return null
  const before = text.slice(0, close)
  const trimmed = before.replace(/\s+$/, "")
  const rootEmpty = /^\s*\{\s*$/.test(before)
  const multiline = text.slice(0, close).includes("\n")
  const semi = JSON.stringify(key) + ": [" + values.map((v) => JSON.stringify(v)).join(", ") + "]"
  if (rootEmpty) {
    return text.slice(0, trimmed.length) + (multiline ? "\n  " : " ") + semi + (multiline ? "\n" : " ") + text.slice(close)
  }
  const needsComma = !trimmed.endsWith(",") && !trimmed.endsWith("{")
  if (multiline) {
    return trimmed + (needsComma ? "," : "") + "\n  " + semi + "\n" + text.slice(close)
  }
  return trimmed + (needsComma ? ", " : " ") + semi + " " + text.slice(close)
}

/** Reads a top-level array (string values and `{ package }` objects). */
export function readArrayEntries(text, key) {
  const prop = findTopLevelProperty(text, key)
  if (!prop || text[prop.valueStart] !== "[") return []
  const els = arrayElements(text, prop.valueStart, prop.valueEnd)
  const out = []
  for (const el of els) {
    const value = elementValue(text, el)
    if (typeof value === "string") out.push(value)
    else if (value && typeof value === "object" && typeof value.package === "string") out.push(value.package)
  }
  return out
}

export function readPluginEntries(text) {
  const legacy = readArrayEntries(text, "plugin")
  const plugins = readArrayEntries(text, "plugins")
  return { legacy, plugins, all: [...legacy, ...plugins] }
}

export function mentionsPluginEntry(entry) {
  if (typeof entry !== "string") return false
  const raw = entry.trim().toLowerCase()
  if (!raw) return false
  if (raw.startsWith("-")) return mentionsPluginEntry(entry.trim().slice(1))
  return raw.includes(PLUGIN_ID) || raw.includes("opencode.agent-fleet") || raw === "./opencode-agent-fleet"
}

function isNegativeForPlugin(entry) {
  if (typeof entry !== "string") return false
  const raw = entry.trim()
  if (!raw.startsWith("-")) return false
  const target = raw.slice(1).trim().toLowerCase()
  if (target === PLUGIN_ID || target === "opencode.agent-fleet") return true
  if (target === "*" || target === "opencode.*" || target === "opencode.*") return true
  if (target.endsWith(".*")) {
    const prefix = target.slice(0, -1)
    return PLUGIN_ID.startsWith(prefix)
  }
  return false
}

/** Effective disabled state from the entries of one config file (legacy plugin list first, then plugins). */
export function disabledStateFromText(text) {
  const { legacy, plugins, all } = readPluginEntries(text)
  let disabled = false
  let positive = false
  for (const entry of legacy) {
    if (typeof entry !== "string") continue
    if (isNegativeForPlugin(entry)) disabled = true
    else if (mentionsPluginEntry(entry)) {
      positive = true
      disabled = false
    }
  }
  for (const entry of plugins) {
    if (typeof entry !== "string") continue
    if (isNegativeForPlugin(entry)) disabled = true
    else if (mentionsPluginEntry(entry)) {
      positive = true
      disabled = false
    }
  }
  return { disabled, positive, entries: all.filter(mentionsPluginEntry) }
}

async function editConfigFile(file, mutate, { create = false, fallback } = {}) {
  let text = ""
  let exists = await isFile(file)
  if (exists) {
    text = await fs.readFile(file, "utf8")
  } else if (create) {
    text = `{\n  "$schema": "${CONFIG_SCHEMA}"\n}\n`
  } else {
    return { file, changed: false, created: false }
  }
  let next
  try {
    next = mutate(text)
  } catch {
    next = null
  }
  if (next == null && fallback) {
    // Fallback: parse, mutate structurally, and write formatted JSON (comments lost only in this rare case).
    try {
      const obj = parseJsonc(text)
      const mutated = fallback(obj)
      next = JSON.stringify(mutated, null, 2) + "\n"
    } catch (err) {
      throw new Error(`Could not edit ${file}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (next == null) next = text
  if (next === text) return { file, changed: false, created: false, exists }
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.fleet-${process.pid}-${Date.now()}.tmp`
  await fs.writeFile(tmp, next, "utf8")
  await fs.rename(tmp, file)
  return { file, changed: true, created: !exists, exists }
}

function mutateTextRemoveExtras(text, keepSpec) {
  // Remove negative entries for our plugin, then remove existing positive entries for our plugin
  // (so re-enabling with a new spec replaces the old one), then append the requested spec.
  let next = removeFromArray(text, "plugins", isNegativeForPlugin)
  next = removeFromArray(next, "plugin", isNegativeForPlugin)
  next = removeFromArray(next, "plugins", mentionsPluginEntry)
  // Legacy `plugin` entries for this plugin are dropped as well; the native `plugins` entry replaces them.
  next = removeFromArray(next, "plugin", mentionsPluginEntry)
  let appended = appendToArray(next, "plugins", [keepSpec])
  if (appended == null) appended = insertProperty(next, "plugins", [keepSpec])
  if (appended == null) return null
  return appended
}

function mutateTextDisable(text) {
  let next = removeFromArray(text, "plugins", mentionsPluginEntry)
  next = removeFromArray(next, "plugin", mentionsPluginEntry)
  const hasNegative = readArrayEntries(next, "plugins").some(isNegativeForPlugin)
  if (!hasNegative) {
    let appended = appendToArray(next, "plugins", [`-${PLUGIN_ID}`])
    if (appended == null) appended = insertProperty(next, "plugins", [`-${PLUGIN_ID}`])
    if (appended == null) return null
    next = appended
  }
  return next
}

// Structurally mutated variants are only used when the JSONC scanner cannot edit the text.
function mutateObject(obj, kind, payload) {
  const clone = structuredClone(obj ?? {})
  const plugins = Array.isArray(clone.plugins) ? clone.plugins : []
  if (kind === "enable") {
    const filtered = plugins.filter((e) => !(isNegativeForPlugin(e) || mentionsPluginEntry(e)))
    filtered.push(payload.spec)
    clone.plugins = filtered
    if (Array.isArray(clone.plugin)) clone.plugin = clone.plugin.filter((e) => !(isNegativeForPlugin(e) || mentionsPluginEntry(e)))
    return clone
  }
  const filtered = plugins.filter((e) => !mentionsPluginEntry(e))
  if (!filtered.some(isNegativeForPlugin)) filtered.push(`-${PLUGIN_ID}`)
  clone.plugins = filtered
  if (Array.isArray(clone.plugin)) clone.plugin = clone.plugin.filter((e) => !mentionsPluginEntry(e))
  return clone
}

export async function candidateConfigFiles({ env = process.env, directory } = {}) {
  const out = []
  const add = (f) => {
    if (!f) return
    const resolved = path.resolve(f)
    if (!out.includes(resolved)) out.push(resolved)
  }
  if (env.OPENCODE_CONFIG) add(env.OPENCODE_CONFIG)
  if (directory) {
    let dir = path.resolve(directory)
    const seen = new Set()
    while (!seen.has(dir)) {
      seen.add(dir)
      add(path.join(dir, ".opencode", "opencode.jsonc"))
      add(path.join(dir, ".opencode", "opencode.json"))
      add(path.join(dir, "opencode.jsonc"))
      add(path.join(dir, "opencode.json"))
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const gdir = globalConfigDir(env)
  add(path.join(gdir, "opencode.jsonc"))
  add(path.join(gdir, "opencode.json"))
  const existing = []
  for (const f of out) if (await isFile(f)) existing.push(f)
  return existing
}

async function pickGlobalWriteFile(env) {
  if (env.OPENCODE_CONFIG) return path.resolve(env.OPENCODE_CONFIG)
  const gdir = globalConfigDir(env)
  const jsonc = path.join(gdir, "opencode.jsonc")
  const json = path.join(gdir, "opencode.json")
  if (await isFile(jsonc)) return jsonc
  if (await isFile(json)) return json
  return json
}

/**
 * Adds the plugin to the global OpenCode config (native V2 `plugins` list) and removes kill-switch
 * negatives, so OpenCode loads it again after the config watcher reloads.
 */
export async function installPlugin({ spec = PLUGIN_SPEC, env = process.env, directory, file } = {}) {
  const target = file ? path.resolve(file) : await pickGlobalWriteFile(env)
  const result = await editConfigFile(
    target,
    (text) => mutateTextRemoveExtras(text, spec),
    { create: true, fallback: (obj) => mutateObject(obj, "enable", { spec }) },
  )
  return {
    ok: true,
    file: result.file,
    changed: result.changed,
    message: result.changed ? `Agent Fleet enabled in ${result.file}` : `Agent Fleet is already enabled in ${result.file}`,
  }
}

export const enablePlugin = installPlugin

/**
 * Full kill switch: removes positive plugin entries from every discovered config file and adds the
 * documented negative entry (`-opencode-agent-fleet`) to the `plugins` list. After OpenCode reloads
 * the config it does not load the plugin at all — no tools, commands, panels, slots or RPC.
 */
export async function disablePlugin({ env = process.env, directory } = {}) {
  const candidates = await candidateConfigFiles({ env, directory })
  const edited = []
  let hadPositive = false
  for (const file of candidates) {
    let text = ""
    try {
      text = await fs.readFile(file, "utf8")
    } catch {
      continue
    }
    const state = disabledStateFromText(text)
    if (!state.positive) continue
    hadPositive = true
    const result = await editConfigFile(file, (t) => mutateTextDisable(t), { fallback: (obj) => mutateObject(obj, "disable") })
    if (result.changed) edited.push(file)
  }
  if (!hadPositive) {
    const target = await pickGlobalWriteFile(env)
    const result = await editConfigFile(target, (t) => mutateTextDisable(t), {
      create: true,
      fallback: (obj) => mutateObject(obj, "disable"),
    })
    if (result.changed) edited.push(result.file)
  }
  return {
    ok: true,
    files: edited,
    changed: edited.length > 0,
    message: edited.length
      ? `Agent Fleet disabled in ${edited.join(", ")}. OpenCode reloads the config and unloads the plugin.`
      : "Agent Fleet is already disabled.",
  }
}

export async function statusPlugin({ env = process.env, directory } = {}) {
  const candidates = await candidateConfigFiles({ env, directory })
  const files = []
  let positiveAnywhere = false
  let negativeAnywhere = false
  for (const file of candidates) {
    let text = ""
    try {
      text = await fs.readFile(file, "utf8")
    } catch {
      continue
    }
    const state = disabledStateFromText(text)
    if (state.positive) positiveAnywhere = true
    if (state.disabled && !state.positive) negativeAnywhere = true
    if (state.entries.length || state.disabled) {
      files.push({ file, ...state })
    }
  }
  return {
    ok: true,
    enabled: positiveAnywhere && !negativeAnywhere,
    positive: positiveAnywhere,
    disabledByKillSwitch: negativeAnywhere,
    files,
    globalConfigDir: globalConfigDir(env),
  }
}

/** argv entry point used by bin/opencode-fleet.mjs */
export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const [command = "status", ...rest] = argv
  const args = rest.filter((a) => !a.startsWith("--"))
  const localIdx = rest.indexOf("--local")
  const directory = process.cwd()
  switch (command) {
    case "install":
    case "enable": {
      let spec = args[0]
      if (!spec) {
        spec = localIdx >= 0 ? path.resolve(directory) : PLUGIN_SPEC
      }
      return installPlugin({ spec, env, directory })
    }
    case "disable":
      return disablePlugin({ env, directory })
    case "status":
      return statusPlugin({ env, directory })
    default:
      return {
        ok: false,
        error: `Unknown command "${command}". Use: install [spec] | enable [spec] | disable | status`,
      }
  }
}
