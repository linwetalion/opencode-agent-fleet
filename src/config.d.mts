// Type declarations for the plain-JS config helper (src/config.mjs).

export const PLUGIN_ID: string
export const PLUGIN_SPEC: string
export const CONFIG_SCHEMA: string

export interface ConfigEditResult {
  ok: boolean
  file?: string
  files?: string[]
  changed: boolean
  message?: string
  error?: string
}

export function disablePlugin(options?: { env?: Record<string, string | undefined>; directory?: string }): Promise<ConfigEditResult>
export function installPlugin(options?: { spec?: string; env?: Record<string, string | undefined>; directory?: string; file?: string }): Promise<ConfigEditResult>
export const enablePlugin: typeof installPlugin
export function statusPlugin(options?: { env?: Record<string, string | undefined>; directory?: string }): Promise<any>
export function runCli(argv?: string[], env?: Record<string, string | undefined>): Promise<any>
