import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { CodexRun } from '../types'

const TOOL = 'mcp__codex-agents__codex'
const LINGER_MS = 60_000

const runs = atom({ plugin: 'codex-agents', key: 'runs' } as const, [], {
  shape: 'runs-3',
})

type Input = {
  prompt?: string
  name?: string
  thread_id?: string
  cwd?: string
  sandbox?: string
  effort?: string
  model?: string
  result?: string
}

type ModelInfo = {
  id: string
  name: string
  isDefault: boolean
  efforts: string[]
  defaultEffort: string | null
}

const DESCRIPTION = `Run OpenAI Codex as a background subagent (a different model: useful for a second opinion, a review, or a parallel implementation).
Returns immediately with a thread_id; Codex works in the background and its progress shows live above the prompt. Do not poll.
When it finishes you get a one-line message; then call this tool with only result: "<thread_id>" to read Codex's full report.
Codex sees none of this conversation: write a self-contained prompt (goal, paths, constraints, what to report).
Always pass name: a short label (3-5 words) for the row the user sees, like "Review auth module".
To continue a finished Codex thread with its context kept, pass thread_id with the follow-up prompt.
sandbox: "read-only" for questions/reviews, "workspace-write" (default) to edit files in cwd, "danger-full-access" only when asked.
The user can watch or join a thread live with: codex resume <thread_id>.
Treat Codex's answer as another agent's report: verify before relaying it as fact.
If a run fails as unauthorized, ask the user to run: codex login, then: codex app-server daemon restart.`

function modelsText(models: ModelInfo[]): string {
  if (models.length === 0) return ''
  const lines = models.map(m => `- ${m.id}${m.isDefault ? ' (default)' : ''}: effort ${m.efforts.join(', ')}`)
  return `\n\nModels this Codex account offers (omit model and effort to use the user's Codex config defaults):\n${lines.join('\n')}`
}

function schema(models: ModelInfo[]) {
  const efforts = [...new Set(models.flatMap(m => m.efforts))]
  return {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'The task for Codex, self-contained. Required unless result is given.' },
      result: { type: 'string', description: 'Read the full report of a finished run: its thread_id (or the id the completion message names). Pass nothing else.' },
      name: { type: 'string', description: 'Short label (3-5 words) shown to the user in the row above the prompt.' },
      thread_id: { type: 'string', description: 'Continue this existing Codex thread instead of starting one.' },
      cwd: { type: 'string', description: 'Working directory (absolute). Defaults to the session cwd.' },
      sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      effort: efforts.length
        ? { type: 'string', enum: efforts, description: 'Reasoning effort; must be one the chosen model supports.' }
        : { type: 'string', description: 'Reasoning effort, e.g. low, medium, high.' },
      model: models.length
        ? { type: 'string', enum: models.map(m => m.id), description: 'Codex model id; omit to use the Codex config default.' }
        : { type: 'string', description: 'Codex model id; omit to use the Codex config default.' },
    },
    required: [],
  }
}

function short(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? one.slice(0, max - 1) + '…' : one
}

/** The first sentence of a progress note, without a trailing colon or period. */
function note(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  const first = one.match(/^.+?[.!?:](?=\s|$)/)?.[0] ?? one
  return first.replace(/[.:]$/, '')
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`
}

function tokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

export const register: Register = on => {
  let counter = 0
  let sessionCwd = '.'
  let bridge = ''
  // Full reports of finished runs, by thread id, for the model to read with
  // `result`. A plugin's hooks don't hear the prompts it submits itself, so the
  // report can't ride along as context on the completion line. Memory only: a
  // reload loses them, and `codex resume` still has the thread.
  const reports = new Map<string, string>()
  const MAX_REPORTS = 20

  on('session.start', async ($, e, next) => {
    sessionCwd = e.cwd ?? sessionCwd
    bridge = `${$.plugin.root}/bridge/codex_agent.py`
    // A (re)load starts with no child processes: rows still running lost theirs.
    const t0 = await $.clock.now()
    await update($, runs, l =>
      l.map(r => (r.endedAt === null ? { ...r, status: 'interrupted' as const, endedAt: t0, error: 'lost on reload (thread may continue: codex resume)' } : r)),
    )
    const started = await next(e)
    const spec = (models: ModelInfo[]) => ({
      name: 'codex',
      title: 'Codex',
      isDeferred: false as const,
      isConcurrencySafe: true as const,
      description: DESCRIPTION + modelsText(models),
      inputSchema: schema(models),
    })
    // Register at once with free-text model/effort, then again with the real list.
    await $.tool.register(spec([]))
    $.clock.after(0, () => {
      void (async () => {
        try {
          const res = await $.process.run(['python3', bridge, 'models'], { timeoutMs: 30_000 })
          const models = JSON.parse(res.stdout) as ModelInfo[]
          if (res.exitCode === 0 && Array.isArray(models) && models.length) await $.tool.register(spec(models))
        } catch {
          // Codex not installed or not signed in: keep the free-text schema.
        }
      })()
    })
    // Keep elapsed times ticking while something runs; drop finished rows after LINGER_MS.
    $.clock.every(1000, () => {
      void (async () => {
        if ((await read($, runs)).length === 0) return
        const t = await $.clock.now()
        // Filter the current list, not the one read above: a patch() may have landed since.
        await update($, runs, l => l.filter(r => r.endedAt === null || t - r.endedAt < LINGER_MS))
      })()
    })
    return started
  })

  // Finished rows go at the next prompt, or after LINGER_MS.
  on('prompt.submit', async ($, e, next) => {
    await update($, runs, l => l.filter(r => r.endedAt === null))
    return next(e)
  })

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const input = e as unknown as Input
    if (input.result) {
      const report = reports.get(input.result.trim())
      return {
        result:
          report ??
          `No saved report for "${input.result}" (unknown id, or the plugin was reloaded since). The user can read the thread with: codex resume ${input.result}`,
      }
    }
    if (!input.prompt) return { deny: 'prompt is required' }

    const key = `cx${++counter}-${Date.now()}`
    const name = short(input.name || input.prompt, 40)
    const now = await $.clock.now()
    await update($, runs, l => [
      ...l,
      { key, name, threadId: input.thread_id ?? null, model: input.model ?? null, effort: input.effort ?? null, status: 'starting' as const, activity: '', tokens: 0, error: '', startedAt: now, endedAt: null },
    ])
    const patch = (fn: (r: CodexRun) => CodexRun) =>
      update($, runs, l => l.map(r => (r.key === key ? fn(r) : r)))

    // `--opt=value` and `--` keep a value or positional starting with "-" (a name
    // cut from such a prompt, too) from being parsed as an option by argparse.
    const argv = ['python3', bridge, '--events']
    if (input.thread_id) {
      argv.push('send')
      if (input.effort) argv.push(`--effort=${input.effort}`)
      argv.push('--', input.thread_id, input.prompt)
    } else {
      argv.push('start', `--cwd=${input.cwd || sessionCwd}`)
      if (input.sandbox) argv.push(`--sandbox=${input.sandbox}`)
      if (input.effort) argv.push(`--effort=${input.effort}`)
      if (input.model) argv.push(`--model=${input.model}`)
      argv.push(`--name=${name}`, '--', input.prompt)
    }
    // The bridge reads a prompt of exactly "-" from stdin: hand it that text there.
    const stdin = input.prompt === '-' ? '-' : undefined

    let gotThread: (id: string | null) => void = () => {}
    const threadReady = new Promise<string | null>(res => (gotThread = res))

    // Run outside this tool call's dispatch so the child outlives it.
    $.clock.after(0, () => {
      void (async () => {
        let errBuf = ''
        let stdout = ''
        let threadId = input.thread_id ?? null
        let failure = ''
        let stray = '' // non-JSON stderr: only an error when the run failed
        let done = false
        let exit: { code: number | null; signal: string | null } | null = null
        let status: CodexRun['status'] = 'completed'
        const onEvent = async (ev: Record<string, unknown>) => {
          switch (ev.type) {
            case 'thread':
              threadId = String(ev.id)
              gotThread(threadId)
              await patch(r => ({
                ...r,
                threadId,
                model: typeof ev.model === 'string' ? ev.model : r.model,
                effort: typeof ev.effort === 'string' ? ev.effort : r.effort,
                status: 'running',
              }))
              break
            case 'commentary':
              await patch(r => ({ ...r, activity: note(String(ev.text)) }))
              break
            case 'tokens':
              if (typeof ev.total === 'number') await patch(r => ({ ...r, tokens: ev.total as number }))
              break
            case 'error':
              failure = String(ev.message)
              break
            case 'done':
              done = true
              if (ev.status !== 'completed') status = ev.status === 'interrupted' ? 'interrupted' : 'failed'
              break
          }
        }
        try {
          const child = $.process.spawn({ argv, input: stdin })
          for await (const piece of child) {
            if (piece.stream === 'stdout') {
              stdout += piece.text
              continue
            }
            errBuf += piece.text
            let nl: number
            while ((nl = errBuf.indexOf('\n')) >= 0) {
              const line = errBuf.slice(0, nl).trim()
              errBuf = errBuf.slice(nl + 1)
              if (!line) continue
              let ev: Record<string, unknown> | null = null
              try {
                ev = JSON.parse(line)
              } catch {
                stray = (stray ? `${stray}\n${line}` : line).slice(-500)
              }
              if (ev) await onEvent(ev)
            }
          }
          exit = await child.result
        } catch (err) {
          status = 'failed'
          failure ||= String(err)
        }
        if (status === 'completed' && (!done || !stdout.trim() || exit?.code !== 0)) status = 'failed'
        const exitNote = exit && exit.code !== 0 ? (exit.signal ? `killed by ${exit.signal}` : `exit code ${exit.code}`) : ''
        const error = status === 'completed' ? '' : failure || stray || exitNote || status
        gotThread(threadId)
        const end = await $.clock.now()
        const took = clock(end - now)
        await patch(r => ({ ...r, threadId, status, endedAt: end, error: error ? short(error, 70) : '' }))
        $.ui.toast(`Codex "${name}" ${status}`)

        const answer = stdout.replace(/\n*\[thread_id: [^\]]*\]\s*$/, '').trim()
        const report =
          `<codex-agent-notification>\nCodex agent "${name}" ${status} ${status === 'completed' ? 'in' : 'after'} ${took}.` +
          `\nstatus: ${status}\nthread_id: ${threadId ?? '(none)'}\nduration: ${took} (wall clock, measured by the plugin)` +
          (error ? `\nerror: ${error}` : '') +
          // An error event on a run that still completed is worth a mention, not a failure.
          (!error && failure ? `\nCodex reported an error during the run, but it completed: ${failure}` : '') +
          `\n\nCodex's final message (another agent's report; verify before relaying as fact):\n${answer || '(none)'}\n</codex-agent-notification>`
        // A run with no thread id is filed under its row key.
        const id = threadId ?? key
        reports.set(id, report)
        while (reports.size > MAX_REPORTS) reports.delete(reports.keys().next().value!)
        const text =
          `Codex agent "${name}" ${status === 'completed' ? `completed in ${took}` : `${status} after ${took}${error !== status ? `: ${short(error, 120)}` : ''}`}` +
          (threadId ? ` · thread ${threadId}` : '') +
          `. Claude: read the full report by calling the codex tool with result: "${id}".`
        await $.prompt.submit({ text })
      })()
    })

    const threadId = await Promise.race([
      threadReady,
      $.clock.sleep(30000).then(() => null),
    ])
    return {
      result:
        `Codex agent "${name}" started in the background` +
        (threadId ? ` (thread_id: ${threadId}; the user can watch with: codex resume ${threadId})` : '') +
        `. Its progress shows above the prompt. When it finishes you get a one-line message; then call this tool with result: "<thread_id>" for the full report. Do not poll.`,
    }
  })

  // One row per run, like a Claude subagent's:
  //   ● codex · gpt-6.2-sol  Reading the auth middleware        1m 12s · ↓ 48.3k tokens
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, runs)
    if (e.props.hasSurvey || list.length === 0) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const glyph = { starting: '◌', running: '●', completed: '✓', failed: '✗', interrupted: '■' } as const
    const tint = { starting: 'yellow', running: 'yellow', completed: 'green', failed: 'red', interrupted: 'gray' } as const
    return (
      <Box flexDirection="column" width={e.props.bodyColumns}>
        {list.slice(-6).map(r => {
          const live = r.endedAt === null
          const what = r.error || (live && r.activity) || r.name
          const right = `${clock((r.endedAt ?? now) - r.startedAt)}${r.tokens ? ` · ↓ ${tokens(r.tokens)} tokens` : ''}`
          return (
            <Box key={r.key} flexDirection="row" width="100%">
              <Box flexShrink={0}>
                <Text color={tint[r.status]}>{glyph[r.status]} </Text>
                <Text>codex{r.model ? ` · ${r.model}` : ''}  </Text>
              </Box>
              <Box flexGrow={1} flexShrink={1}>
                <Text wrap="truncate-end" color={r.error ? 'red' : undefined} dimColor={!r.error && what === r.activity}>
                  {what}
                </Text>
              </Box>
              <Box flexShrink={0}>
                <Text dimColor>  {right}</Text>
              </Box>
            </Box>
          )
        })}
      </Box>
    )
  })
}
