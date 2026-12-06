export type CodexRun = {
  key: string
  /** The short label Claude passed as `name` (or the start of the prompt). */
  name: string
  threadId: string | null
  model: string | null
  effort: string | null
  status: 'starting' | 'running' | 'completed' | 'failed' | 'interrupted'
  /** Codex's latest progress note ("I'll read the config first."), or '' for none yet. */
  activity: string
  /** Total tokens the thread has used so far, as Codex reports it. */
  tokens: number
  /** Why the run failed, when it did. */
  error: string
  startedAt: number
  endedAt: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'codex-agents': { runs: Shaped<CodexRun[]> }
  }
}
