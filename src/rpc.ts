// Portable RPC contract shared by the server part, the TUI part and external clients.
// Schemas stay permissive on purpose so the plugin keeps working across OpenCode V2 releases.
import { Rpc } from "@opencode/plugin/rpc"

const AnyObject = { type: "object", additionalProperties: true } as const

export const FleetRpc = Rpc.define({
  id: "opencode-agent-fleet",
  methods: {
    status: { input: AnyObject, output: AnyObject },
    launch: { input: AnyObject, output: AnyObject },
    send: { input: AnyObject, output: AnyObject },
    stop: { input: AnyObject, output: AnyObject },
    retry: { input: AnyObject, output: AnyObject },
    setModel: { input: AnyObject, output: AnyObject },
    move: { input: AnyObject, output: AnyObject },
    remove: { input: AnyObject, output: AnyObject },
    clear: { input: AnyObject, output: AnyObject },
    wait: { input: AnyObject, output: AnyObject },
    catalog: { input: AnyObject, output: AnyObject },
    settings: { input: AnyObject, output: AnyObject },
    disable: { input: AnyObject, output: AnyObject },
  },
  events: {
    changed: { schema: { type: "object", additionalProperties: true } },
  },
})

export const FLEET_RPC_ID = FleetRpc.id
export const FLEET_RPC_EVENT_PREFIX = `rpc.${FleetRpc.id}.`
