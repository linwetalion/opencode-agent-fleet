# Integration checks

These tests run the real plugin inside an OpenCode server (`opencode serve`) without touching your
global configuration or using paid model APIs.

## 1. Engine test with a mock model provider

`tests/integration.mjs` uses two mock chat models served by a tiny local OpenAI-compatible server,
so launch / wait / send / retry / stop / clear are exercised against real OpenCode sessions.

Terminal A — mock model provider (OpenAI-compatible SSE, ~150 ms per chunk):

```sh
node tests/mock-llm.mjs 4999 150
```

(`tests/mock-llm.mjs` is a tiny OpenAI-compatible mock server; any other mock works too.)

Terminal B — an isolated OpenCode server with the plugin loaded from this checkout:

```powershell
$env:OPENCODE_CONFIG_DIR = "$PWD\_scratch\cfg-empty"
$env:OPENCODE_CONFIG_CONTENT = '{"providers":{"mock":{"name":"Mock","package":"aisdk:@ai-sdk/openai-compatible","settings":{"baseURL":"http://127.0.0.1:4999/v1","apiKey":"mock-key"},"models":{"mock-1":{"name":"Mock One","limit":{"context":100000,"output":10000}},"mock-2":{"name":"Mock Two","limit":{"context":100000,"output":10000}}}}},"plugins":["C:/path/to/opencode-agent-fleet"]}'
opencode serve --port 4912
```

Terminal C — run the assertions with the printed server password:

```sh
node tests/integration.mjs http://127.0.0.1:4912 <server password>
```

Verified results:
- OpenCode **2.2.5** — 32/32 PASS
- OpenCode **2.6.6** — 32/32 PASS

## 2. Live kill switch test (no mock provider needed)

Spawns its own temporary OpenCode server and config, calls the plugin's `disable` RPC, waits for
OpenCode's config watcher to unload the plugin (RPC gone + plugin unlisted), then re-enables via
`installPlugin` and checks it loads again:

```sh
node tests/killswitch-integration.mjs
# optional: pass another OpenCode CLI binary
node tests/killswitch-integration.mjs "C:\path\to\opencode.exe"
```

Verified: 13/13 PASS on OpenCode 2.2.5 and 13/13 PASS on OpenCode 2.6.6.

## 3. Quick local checks

```sh
node --test tests/unit.test.mjs     # JSONC editor + install/enable/disable/status
node tests/gui-harness.mjs          # Desktop GUI tree + all drag&drop paths + commands
npm run typecheck                   # server + TUI types against @opencode/plugin 2.6.7
```
