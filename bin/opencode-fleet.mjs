#!/usr/bin/env node
// One-command install / enable / disable / status for the Agent Fleet OpenCode plugin.
//   opencode-fleet install            add github:linwetalion/opencode-agent-fleet to opencode.json
//   opencode-fleet install --local    add this checkout (absolute folder path) to opencode.json
//   opencode-fleet install <spec>     add a custom package spec (npm name, github:..., local dir)
//   opencode-fleet enable [spec]      remove the kill switch and enable the plugin
//   opencode-fleet disable            full kill switch: remove entries and add "-opencode-agent-fleet"
//   opencode-fleet status             show what OpenCode will load
import { runCli } from "../src/config.mjs"

try {
  const result = await runCli(process.argv.slice(2), process.env)
  if (result && result.ok === false) {
    console.error(result.error || "Command failed")
    process.exit(1)
  }
  if (result && result.message) console.log(result.message)
  else console.log(JSON.stringify(result, null, 2))
  if (result && result.enabled !== undefined) {
    console.log(result.enabled ? "Status: enabled" : result.disabledByKillSwitch ? "Status: disabled (kill switch)" : "Status: not installed")
    for (const f of result.files || []) {
      console.log("  " + f.file + "  entries=" + JSON.stringify(f.entries || []) + "  disabled=" + f.disabled)
    }
  }
} catch (err) {
  console.error(err && err.stack ? err.stack : String(err))
  process.exit(1)
}
