// Shared data types for the Agent Fleet plugin.

export type LaneStatus = "queued" | "starting" | "running" | "waiting" | "succeeded" | "failed" | "stopped"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface Lane {
  id: string
  runId: string
  title: string
  prompt: string
  files: string[]
  model?: ModelRef
  modelLabel?: string
  agent?: string
  directory: string
  group: string
  status: LaneStatus
  sessionID?: string
  error?: string
  output?: string
  createdAt: number
  startedAt?: number
  finishedAt?: number
  updatedAt: number
  order: number
  cost?: number
  tokens?: { input?: number; output?: number; reasoning?: number }
  pendingPermission?: boolean
  stopRequested?: boolean
}

export interface FleetSettings {
  concurrency: number
  defaultModel?: string
  defaultAgent?: string
}

export interface FleetState {
  version: 1
  lanes: Lane[]
  groups: string[]
  settings: FleetSettings
}

export interface FleetCatalogModel {
  providerID: string
  modelID: string
  id: string
  name: string
  label: string
  providerName?: string
}

export interface FleetCatalogAgent {
  id: string
  name: string
  description?: string
  mode?: string
}

export interface FleetCatalog {
  models: FleetCatalogModel[]
  agents: FleetCatalogAgent[]
  defaultModel?: string
  defaultAgent?: string
}

export interface FleetStats {
  total: number
  active: number
  queued: number
  running: number
  waiting: number
  succeeded: number
  failed: number
  stopped: number
}

export const FINAL_STATUSES: readonly LaneStatus[] = ["succeeded", "failed", "stopped"]

export function isFinalStatus(status: string | undefined | null): boolean {
  return status === "succeeded" || status === "failed" || status === "stopped"
}

export function isActiveStatus(status: string | undefined | null): boolean {
  return status === "starting" || status === "running" || status === "waiting"
}
