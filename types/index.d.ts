export type CodexRun = {
  key: string
  /** The short label Claude passed as `name` (or the start of the prompt). */
  name: string
  threadId: string | null
  /** The turn running now, once Codex has started one. */
  turnId: string | null
  model: string | null
  effort: string | null
  /** The working directory the run was started in. */
  cwd: string
  /**
   * `detached`: the plugin lost its connection to a run that may still be going
   * (it checks Codex for the end); `stalled`: Codex went silent twice.
   */
  status: 'starting' | 'running' | 'completed' | 'failed' | 'interrupted' | 'stalled' | 'detached'
  /** Codex's latest progress note ("I'll read the config first."), or '' for none yet. */
  activity: string
  /** Total tokens the thread has used so far, as Codex reports it. */
  tokens: number
  /** Why the run failed, when it did. */
  error: string
  /** Stalls so far in this run (the second one ends it). */
  stalls: number
  /** True between a first stall and the start of the turn that continues the thread. */
  recovering: boolean
  /** The shell command Codex is running now, and since when (epoch ms). */
  command: string | null
  commandSince: number | null
  startedAt: number
  endedAt: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'codex-agents': { runs: Shaped<CodexRun[]> }
  }
}
