export type CodexRun = {
  key: string
  /** The short label Claude passed as `name` (or the start of the prompt). */
  name: string
  threadId: string | null
  /** This run's turn (the latest, after a stall recovery), once Codex has started it. */
  turnId: string | null
  model: string | null
  fast?: boolean
  effort: string | null
  /** The working directory the run was started in. */
  cwd: string
  /**
   * `detached`: the plugin lost its connection to a run that may still be going
   * (it reads Codex and tries to reattach every minute); `stalled`: Codex went
   * silent twice, or a detached run showed no progress for too long.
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
  /**
   * What Codex is busy with now (a shell command, a tool call...), its item type
   * (`commandExecution`, `mcpToolCall`...), and since when (epoch ms).
   */
  command: string | null
  commandKind: string | null
  commandSince: number | null
  startedAt: number
  endedAt: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'codex-agents': { runs: Shaped<CodexRun[]> }
  }
}
