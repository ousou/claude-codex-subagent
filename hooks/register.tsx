import { atom, read, update } from 'claude-code'
import type { Child, EngineInterface, Register } from 'claude-code'

import type { CodexRun } from '../types'

type Ctx = EngineInterface

const TOOL = 'mcp__codex-agents__codex'
const LINGER_MS = 60_000
// Longer than the bridge's own wait for the daemon (60 s), so its answer comes first.
const ACK_MS = 90_000
const WAKE_RETRY_MS = 30_000
const WAKE_MAX_MS = 90_000
const MAIN_TURN_WAKE_MAX_MS = 30 * 60_000
const POLL_MS = 60_000
const KEEP_SESSION_FILES_MS = 30 * 24 * 3600_000
const MAX_REPORTS = 20
const MAX_REPORTED = 200
const WAIT_DEFAULT_S = 600
const WAIT_MAX_S = 1800

const runs = atom({ plugin: 'codex-agents', key: 'runs' } as const, [], {
  shape: 'runs-5',
})

type Input = {
  prompt?: string
  name?: string
  thread_id?: string
  cwd?: string
  sandbox?: string
  fast?: boolean
  effort?: string
  model?: string
  result?: string
  steer?: { thread_id?: string; text?: string } | string
  stop?: string
  wait?: string
  timeout_s?: number
}

type ModelInfo = {
  id: string
  name: string
  isDefault: boolean
  fast?: boolean
  efforts: string[]
  defaultEffort: string | null
}

/** One JSON line the bridge writes to stderr. */
type BridgeEvent = Record<string, unknown> & { type?: string }

/** A finished run's report, and the turn it reports on. */
type Report = { text: string; turnId: string | null }

/** A run as saved: its row, and the Claude Code process that runs it. */
type SavedRun = CodexRun & { pid?: string }

/**
 * What the plugin keeps on disk per session, so a reload can pick runs up
 * again: the runs still going, the last reports, the runs already reported,
 * and per process the copy of the plugin that owns its runs.
 */
type Wake = { text: string; report: Report; pid: string; at?: number; attempts?: number; retryAt?: number }

type Saved = {
  owners?: Record<string, string>
  runs?: SavedRun[]
  reports?: [string, Report | string][]
  reported?: string[]
  parked?: [string, Wake][]
}

/** A bridge child this copy of the plugin holds open. */
type Live = {
  token: Child
  threadId: string | null
  acks: Map<string, (ev: BridgeEvent) => void>
}

/** A turn of a thread, as `codex_agent.py result` prints it. */
type ThreadResult = {
  threadId: string
  name?: string | null
  model?: string | null
  threadStatus?: string | null
  latestTurnId?: string | null
  turnId?: string | null
  status?: string | null
  items?: number
  error?: string
  answer?: string
  failure?: string
}

function list(value: unknown): string[] {
  const items = Array.isArray(value) ? value.map(String) : String(value ?? '').split(/[\s,]+/)
  return [...new Set(items.map(s => s.trim()).filter(Boolean))]
}

/** Seconds from "600", "90s", "10m", "1h"; 0 for "0" or "off". Bad input: the default. */
function seconds(value: unknown, fallback: number): number {
  const v = String(value ?? '').trim().toLowerCase()
  if (v === 'off' || v === '0') return 0
  const m = v.match(/^(\d+(?:\.\d+)?)\s*(s|m|h)?$/)
  if (!m) return fallback
  return Number(m[1]) * ({ s: 1, m: 60, h: 3600 } as Record<string, number>)[m[2] ?? 's']!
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
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`
}

function tokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function describe(models: ModelInfo[], stallAfter: number): string {
  const stall = stallAfter
    ? `\nIf Codex goes silent for ${clock(stallAfter * 1000)} while no command or tool call is running, the plugin interrupts the turn and continues the thread once; a second stall ends the run as "stalled".`
    : ''
  const lines = models.map(m => `- ${m.id}${m.isDefault ? ' (default)' : ''}${m.fast ? ' (Fast available)' : ''}${m.efforts.length ? `: effort ${m.efforts.join(', ')}` : ''}`)
  const offered = models.length
    ? `\n\nModels you may use (omit model and effort to use the default):\n${lines.join('\n')}`
    : ''
  return `Run OpenAI Codex as a background subagent (a different model: useful for a second opinion, a review, or a parallel implementation).
Returns immediately with a thread_id; Codex works in the background and its progress shows live above the prompt. Do not poll.
When it finishes you get a one-line message; then call this tool with only result: "<thread_id>" to read Codex's full report. result also reads the last answer of any older Codex thread.
If you are a subagent (the finish message goes to the main session, not to you), or you want to block until a run ends, call wait: "<thread_id>" instead (optional timeout_s, default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S}); it returns the full report, or says the run is still going so you can wait again.
Codex sees none of this conversation: write a self-contained prompt (goal, paths, constraints, what to report).
Always pass name: a short label (3-5 words) for the row the user sees, like "Review auth module".
fast: true selects Codex’s Fast service tier (about 2x speed, higher quota use), only for models whose model/list lists a priority service tier. Omit for normal speed, including follow-ups.
To continue a finished Codex thread with its context kept, pass thread_id with the follow-up prompt.
To redirect a running run, pass only steer: {thread_id, text}; Codex reads the text mid-turn. To end one, pass only stop: "<thread_id>"; it ends as interrupted and can be continued later with thread_id + prompt.
Use sandbox "workspace-write" (default) for sandboxed edits in cwd with network access. Codex auto-review judges escalation requests. If unavailable, escalation is disabled and network stays on.
Use "read-only" for questions and reviews without network access or approvals. Use "danger-full-access" (no sandbox) only when explicitly asked.
The user can watch or join a thread live with: codex resume <thread_id>.
Treat Codex's answer as another agent's report: verify before relaying it as fact.
If a run fails as unauthorized, ask the user to run: codex login, then: codex app-server daemon restart.${stall}${offered}`
}

function schema(models: ModelInfo[]) {
  const efforts = [...new Set(models.flatMap(m => m.efforts))]
  return {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'The task for Codex, self-contained. Required unless result, steer or stop is given.' },
      result: { type: 'string', description: 'Read the full report of a finished run: its thread_id (or the id the completion message names). Pass nothing else.' },
      steer: {
        type: 'object',
        description: 'Send a message to a running run mid-turn. Pass nothing else.',
        properties: {
          thread_id: { type: 'string', description: 'The running thread.' },
          text: { type: 'string', description: 'What Codex should know or do differently.' },
        },
        required: ['thread_id', 'text'],
      },
      stop: { type: 'string', description: 'Interrupt the running run on this thread_id. Pass nothing else.' },
      wait: { type: 'string', description: 'Block until the run on this thread_id ends, then return its full report. Pass only timeout_s with it.' },
      timeout_s: { type: 'number', description: `How long wait blocks, in seconds (default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S}).` },
      name: { type: 'string', description: 'Short label (3-5 words) shown to the user in the row above the prompt.' },
      thread_id: { type: 'string', description: 'Continue this existing Codex thread instead of starting one.' },
      cwd: { type: 'string', description: 'Working directory (absolute). Defaults to the session cwd.' },
      sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      fast: { type: 'boolean', description: 'Use the Fast priority tier: about 2x speed at higher quota use. Only for models supporting priority. Omit or false for normal speed, including follow-ups.' },
      effort: efforts.length
        ? { type: 'string', enum: efforts, description: 'Reasoning effort; must be one the chosen model supports.' }
        : { type: 'string', description: 'Reasoning effort, e.g. low, medium, high.' },
      model: models.length
        ? { type: 'string', enum: models.map(m => m.id), description: 'Codex model id; omit to use the default.' }
        : { type: 'string', description: 'Codex model id; omit to use the Codex config default.' },
    },
    required: [],
  }
}

/** This copy of the plugin's own state; a reload starts a fresh copy. */
const S = {
  // Names this copy. The session's file names, per process, the copy that owns
  // its runs, so a copy a reload replaced leaves them to the new one.
  gen: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  pid: '',
  allowed: [] as string[],
  stallAfter: 600,
  counter: 0,
  sessionCwd: '.',
  sessionId: '',
  bridge: '',
  dataDir: '',
  models: [] as ModelInfo[],
  // Full reports of finished runs, by thread id, for the model to read with
  // `result`. Saved with the session's runs; `result` reads Codex's own
  // thread when it is newer. Other hooks in this plugin hear its submitted
  // prompts.
  reports: new Map<string, Report>(),
  // Runs whose finish message went out: never sent twice.
  reported: new Set<string>(),
  live: new Map<string, Live>(), // bridge children, by row key
  // The runs going on, by row key: the authoritative list. The atom is a view of
  // it that a /clear empties; the rows come back from here.
  rows: new Map<string, CodexRun>(),
  // Tool calls blocked in `wait`, by thread id: each takes the finished run's report.
  waiters: new Map<string, Set<(report: string) => void>>(),
  // Threads whose run finish() is ending right now: a wait arriving then still gets the report.
  finishing: new Map<string, Report | undefined>(),
  parked: new Map<string, Wake>(),
  flushing: false,
  mainTurn: 'unknown' as 'unknown' | 'running' | 'idle',
  owner: undefined as string | undefined,
  // A run's last progress note, to show again once it is reattached.
  notes: new Map<string, string>(),
  // Detached runs: when Codex last showed progress (items in the turn).
  progress: new Map<string, { items: number; at: number }>(),
  saving: Promise.resolve() as Promise<void>,
}

function sessionFile(id: string) {
  return S.dataDir && id ? `${S.dataDir}/sessions/${id}.json` : ''
}

async function loadFile($: Ctx, path: string): Promise<Saved> {
  try {
    return path ? (JSON.parse(await $.fs.read(path)) as Saved) : {}
  } catch {
    return {}
  }
}

async function load($: Ctx): Promise<Saved> {
  return loadFile($, sessionFile(await $.session.id()))
}

function trimSet(set: Set<string>, max: number) {
  while (set.size > max) set.delete(set.values().next().value!)
}

/**
 * Writes this process's runs still going, the reports and the runs reported
 * into the session's file, keeping what other processes saved there. When the
 * session id changed (/clear, /resume), the runs move to the new id's file,
 * and runs saved there that nobody runs are picked up.
 */
function persist($: Ctx, alive?: Map<string, boolean>) {
  S.saving = S.saving.then(async () => {
    try {
      const id = await $.session.id()
      // An old copy can resume after an awaited submit or tool call.
      if (S.sessionId && (await loadFile($, sessionFile(S.sessionId))).owners?.[S.pid] !== S.owner) return
      const moved = S.sessionId && id !== S.sessionId ? S.sessionId : ''
      S.sessionId = id
      if (moved) {
        const oldPath = sessionFile(moved)
        const old = await loadFile($, oldPath)
        if (oldPath && old.runs) {
          const owners = { ...old.owners }
          delete owners[S.pid]
          await $.fs.write(oldPath, JSON.stringify({ ...old, owners, runs: old.runs.filter(r => r.pid !== S.pid) }))
        }
      }
      const path = sessionFile(id)
      if (!path) return
      const saved = await loadFile($, path)
      const owners = { ...saved.owners }
      if (alive) {
        for (const pid of Object.keys(owners)) {
          if (pid === S.pid) continue
          if (!alive.has(pid)) alive.set(pid, await processAlive($, pid))
          if (!alive.get(pid)) delete owners[pid]
        }
      }
      const mine = [...S.rows.values()]
      for (const k of saved.reported ?? []) S.reported.add(k)
      trimSet(S.reported, MAX_REPORTED)
      const others = (saved.runs ?? []).filter(
        r => r.pid !== S.pid && !mine.some(m => m.key === r.key) && !S.reported.has(r.key),
      )
      const reports = new Map<string, Report | string>(saved.reports ?? [])
      for (const [k, v] of S.reports) {
        reports.delete(k)
        reports.set(k, v)
      }
      while (reports.size > MAX_REPORTS) reports.delete(reports.keys().next().value!)
      const next: Saved = {
        // Keep ownership even when only a parked wake remains.
        owners: {
          ...owners,
          [S.pid]: S.gen,
        },
        runs: [...others, ...mine.map(r => ({ ...r, pid: S.pid }))],
        reports: [...reports],
        reported: [...S.reported],
        parked: [...(saved.parked ?? []).filter(([id, w]) => w.pid !== S.pid && !S.parked.has(id)), ...S.parked],
      }
      await $.fs.write(path, JSON.stringify(next))
      S.owner = S.gen
      if (moved && others.length) $.clock.after(0, () => void adoptRuns($, others, false).catch(() => {}))
    } catch {
      // No data folder: runs then live only as long as this copy of the plugin.
    }
  })
  return S.saving
}

/** False once a reload's new copy in this process has taken the session's runs over. */
async function owns($: Ctx) {
  const owner = (await load($)).owners?.[S.pid]
  return owner === undefined || owner === S.gen
}

/** Writes a row to the list of runs going on and to the atom (adding it back if a /clear dropped it). */
function putRow($: Ctx, row: CodexRun) {
  if (row.endedAt === null) S.rows.set(row.key, row)
  else S.rows.delete(row.key)
  return update($, runs, l => (l.some(r => r.key === row.key) ? l.map(r => (r.key === row.key ? row : r)) : [...l, row]))
}

async function patch($: Ctx, key: string, fn: (r: CodexRun) => CodexRun) {
  const base = S.rows.get(key) ?? (await read($, runs)).find(r => r.key === key)
  if (base) await putRow($, fn(base))
}

async function findRow($: Ctx, key: string) {
  return S.rows.get(key) ?? (await read($, runs)).find(r => r.key === key)
}

/** The run going on on a thread, if any. */
function rowByThread(threadId: string) {
  return [...S.rows.values()].find(r => r.threadId === threadId)
}

function liveByThread(threadId: string) {
  return [...S.live.values()].find(l => l.threadId === threadId)
}

/** Ends a run: its row, its report, and the one-line message that wakes Claude (once). */
async function finish(
  $: Ctx,
  key: string,
  end: { status: CodexRun['status']; error: string; answer: string; failure?: string },
) {
  S.live.delete(key)
  S.progress.delete(key)
  const row = await findRow($, key)
  if (!row || row.endedAt !== null) {
    if (row?.threadId) release($, row.threadId, S.reports.get(row.threadId)?.text)
    return
  }
  if (row.threadId) S.finishing.set(row.threadId, undefined)
  try {
    await finishRow($, key, row, end)
  } finally {
    if (row.threadId) {
      S.finishing.delete(row.threadId)
      // A wait that arrived while the wake message or the save was on its way.
      release($, row.threadId, S.reports.get(row.threadId)?.text)
    }
  }
}

/**
 * Hands a finished run's report to the tool calls waiting on its thread.
 * True when one took it (then no wake message is needed).
 */
function release($: Ctx, threadId: string, report: string | undefined) {
  const waiting = S.waiters.get(threadId)
  if (!waiting?.size) return false
  S.waiters.delete(threadId)
  const removed = S.parked.delete(threadId)
  for (const give of waiting) give(report ?? `The Codex run on thread ${threadId} has ended; read it with result: "${threadId}".`)
  if (removed) void persist($)
  return true
}

// Busy includes background agents. Unknown main turns fall back after 90 s;
// known running turns wait up to 30 min for a missed end. Waiting stays parked.
async function flushWakes($: Ctx) {
  if (!S.parked.size || S.flushing) return
  S.flushing = true
  try {
    if (!(await owns($))) return
    for (const [id, wake] of S.parked) {
      const status = (await $.session.info()).state?.status
      const now = await $.clock.now()
      if (wake.retryAt !== undefined && now < wake.retryAt) continue
      if (status === 'idle') S.mainTurn = 'idle'
      if (status === 'waiting') break
      const limit = S.mainTurn === 'running' ? MAIN_TURN_WAKE_MAX_MS : WAKE_MAX_MS
      if (status !== undefined && S.mainTurn !== 'idle' && now - (wake.at ?? now) < limit) break
      if (!(await owns($)) || S.parked.get(id) !== wake) continue
      let delivered = false
      try {
        delivered = (await $.prompt.submit({ text: wake.text })).drop === undefined
      } catch {
        // Retry once after 30 seconds; the full report stays available.
      }
      if (!(await owns($)) || S.parked.get(id) !== wake) continue
      wake.attempts = (wake.attempts ?? 0) + 1
      if (!delivered) wake.retryAt = now + WAKE_RETRY_MS
      if (delivered || wake.attempts >= 2) {
        S.parked.delete(id)
        if (!delivered) $.ui.toast('Codex could not deliver its finish notice; read the report with result.')
      }
      await persist($)
    }
  } finally {
    S.flushing = false
  }
}

async function finishRow(
  $: Ctx,
  key: string,
  row: CodexRun,
  end: { status: CodexRun['status']; error: string; answer: string; failure?: string },
) {
  const { status, answer, failure } = end
  const error = status === 'completed' ? '' : end.error || status
  const t = await $.clock.now()
  const took = clock(t - row.startedAt)
  const name = row.name
  const threadId = row.threadId
  await patch($, key, r => ({
    ...r,
    status,
    endedAt: t,
    error: error ? short(error, 70) : '',
    recovering: false,
    command: null,
    commandKind: null,
    commandSince: null,
  }))
  if (S.reported.has(key)) {
    if (threadId) release($, threadId, S.reports.get(threadId)?.text)
    return persist($)
  }
  S.reported.add(key)
  trimSet(S.reported, MAX_REPORTED)
  $.ui.toast(`Codex "${name}" ${status}`)
  const report =
    `<codex-agent-notification>\nCodex agent "${name}" ${status} ${status === 'completed' ? 'in' : 'after'} ${took}.` +
    `\nstatus: ${status}\nthread_id: ${threadId ?? '(none)'}\nduration: ${took} (wall clock, measured by the plugin)` +
    (row.stalls ? `\nstalls: ${row.stalls} (a stall: no event from Codex for ${clock(S.stallAfter * 1000)} while no command or tool call ran)` : '') +
    (error ? `\nerror: ${error}` : '') +
    // An error event on a run that still completed is worth a mention, not a failure.
    (!error && failure ? `\nCodex reported an error during the run, but it completed: ${failure}` : '') +
    `\n\nCodex's final message (another agent's report; verify before relaying as fact):\n${answer || '(none)'}\n</codex-agent-notification>`
  // A run with no thread id is filed under its row key.
  const id = threadId ?? key
  S.reports.delete(id)
  const saved = { text: report, turnId: row.turnId }
  S.reports.set(id, saved)
  if (threadId) S.finishing.set(threadId, saved)
  while (S.reports.size > MAX_REPORTS) S.reports.delete(S.reports.keys().next().value!)
  // A tool call waiting on this thread takes the report: no wake message then.
  if (threadId && release($, threadId, report)) return persist($)
  const text =
    `Codex agent "${name}" ${status === 'completed' ? `completed in ${took}` : `${status} after ${took}${error !== status ? `: ${short(error, 120)}` : ''}`}` +
    (threadId ? ` · thread ${threadId}` : '') +
    `. Claude: If wait or result already returned this run’s report, ignore this notice; otherwise read the full report by calling the codex tool with result: "${id}".`
  S.parked.set(id, { text, report: saved, pid: S.pid, at: t })
  await persist($)
  await flushWakes($)
}

/** Reads a turn of the thread (its last one, or `turnId`) from Codex. */
async function threadResult($: Ctx, threadId: string, turnId?: string | null, timeoutMs = 120_000): Promise<ThreadResult> {
  try {
    const argv = ['python3', S.bridge, 'result', ...(turnId ? [`--turn=${turnId}`] : []), '--', threadId]
    const res = await $.process.run(argv, { timeoutMs })
    return JSON.parse(res.stdout) as ThreadResult
  } catch (err) {
    return { threadId, failure: String(err) }
  }
}

/** How a turn read from Codex ended, as a run's end; null while it still runs. */
function ending(res: ThreadResult): { status: CodexRun['status']; error: string; answer: string } | null {
  if (res.status === 'inProgress' && res.threadStatus === 'active') return null
  if (res.status === 'inProgress') {
    return { status: 'failed', error: 'the turn never finished (the Codex daemon may have restarted)', answer: res.answer ?? '' }
  }
  const status = res.status === 'completed' ? 'completed' : res.status === 'interrupted' ? 'interrupted' : 'failed'
  return { status, error: res.error || (res.status ? '' : 'the thread has no turns'), answer: res.answer ?? '' }
}

/**
 * A run whose bridge went away mid-turn: every POLL_MS, read its own turn from
 * Codex. Ended: report it. Still running: attach again, which brings back live
 * events, steer, stop and stall recovery. When attaching keeps failing (no
 * bridge reaches the run) and the turn shows no progress for longer than
 * stallAfter (an hour with stall detection off), the run ends as stalled.
 */
function watchDetached($: Ctx, key: string) {
  $.clock.after(0, () => {
    void (async () => {
      let misses = 0
      for (;;) {
        await $.clock.sleep(POLL_MS)
        const row = await findRow($, key)
        if (!row || row.endedAt !== null || row.status !== 'detached' || !row.threadId || !(await owns($))) return
        const res = await threadResult($, row.threadId, row.turnId)
        if (res.failure) {
          if (/not found in thread/.test(res.failure)) return finish($, key, { status: 'failed', error: res.failure, answer: '' })
          if (++misses < 10) continue
          return finish($, key, { status: 'failed', error: `lost the run, and Codex did not answer: ${res.failure}`, answer: '' })
        }
        misses = 0
        const ended = ending(res)
        if (ended) return finish($, key, ended)
        const t = await $.clock.now()
        const seen = S.progress.get(key)
        if (!seen || seen.items !== res.items) S.progress.set(key, { items: res.items ?? 0, at: t })
        const bound = (S.stallAfter || 3600) * 1000
        const since = S.progress.get(key)!.at
        if (t - since > bound) {
          return finish($, key, {
            status: 'stalled',
            error: `lost the connection to the run, and Codex showed no progress for ${clock(t - since)}`,
            answer: res.answer ?? '',
          })
        }
        if (row.activity && row.activity !== 'reconnecting') S.notes.set(key, row.activity)
        await patch($, key, r => ({ ...r, activity: 'reconnecting' }))
        return drive($, key, attachArgv(row), null, () => {})
      }
    })().catch(() => {})
  })
}

/**
 * Runs one bridge child for a row, held open so steer and stop can reach it,
 * and turns its events into the row. Ends the run when the bridge says so.
 */
function drive($: Ctx, key: string, argv: string[], prompt: string | null, gotThread: (id: string | null) => void) {
  // Run outside the calling hook's dispatch so the child outlives it.
  $.clock.after(0, () => {
    void (async () => {
      let errBuf = ''
      let stdout = ''
      let threadId = (await findRow($, key))?.threadId ?? null
      let failure = ''
      let stray = '' // non-JSON stderr: only an error when the run failed
      let done: { status: CodexRun['status']; error: string } | null = null
      let exit: { code: number | null; signal: string | null } | null = null
      let entry: Live | null = null
      // Signs that the run is alive (a bridge reached it, a turn, a command, output),
      // which restart the detached runs' no-progress clock.
      const working = () => S.progress.delete(key)
      let reconnected = false
      const onEvent = async (ev: BridgeEvent) => {
        if (!reconnected && !['thread', 'ack', 'error', 'done'].includes(String(ev.type))) {
          // The first sign of the run after a reconnect: drop the "reconnecting" note.
          reconnected = true
          const note = S.notes.get(key) ?? ''
          S.notes.delete(key)
          await patch($, key, r => (r.activity === 'reconnecting' ? { ...r, activity: note } : r))
        }
        switch (ev.type) {
          case 'thread':
            // A bridge connected to the run again: its own stall watch takes over.
            working()
            threadId = String(ev.id)
            if (entry) entry.threadId = threadId
            gotThread(threadId)
            await patch($, key, r => ({
              ...r,
              threadId,
              model: typeof ev.model === 'string' ? ev.model : r.model,
              effort: typeof ev.effort === 'string' ? ev.effort : r.effort,
              status: 'running',
            }))
            await persist($)
            break
          case 'turn':
            working()
            await patch($, key, r => ({
              ...r,
              turnId: String(ev.id),
              stalls: typeof ev.stalls === 'number' ? Math.max(ev.stalls, r.stalls) : r.stalls,
              recovering: false,
              status: 'running',
              activity: r.recovering ? 'continuing after a stall' : r.activity,
            }))
            await persist($)
            break
          case 'commentary':
            working()
            await patch($, key, r => ({ ...r, activity: note(String(ev.text)) }))
            await persist($) // so a restart shows it again
            break
          case 'running':
            working()
            await patch($, key, r => ({
              ...r,
              command: String(ev.command ?? ''),
              commandKind: typeof ev.kind === 'string' ? ev.kind : 'commandExecution',
              commandSince: typeof ev.since === 'number' ? ev.since : Date.now(),
            }))
            break
          case 'idle':
            await patch($, key, r => ({ ...r, command: null, commandKind: null, commandSince: null }))
            break
          case 'command':
          case 'message':
          case 'file':
            working()
            break
          case 'tokens':
            working()
            if (typeof ev.total === 'number') await patch($, key, r => ({ ...r, tokens: ev.total as number }))
            break
          case 'stall':
            await patch($, key, r => ({
              ...r,
              stalls: typeof ev.count === 'number' ? ev.count : r.stalls + 1,
              recovering: ev.action === 'recover',
            }))
            await persist($)
            break
          case 'ack':
            entry?.acks.get(String(ev.id))?.(ev)
            break
          case 'error':
            failure = String(ev.message)
            break
          case 'done': {
            const s = String(ev.status)
            const status = (['completed', 'interrupted', 'stalled'] as const).find(x => x === s) ?? 'failed'
            done = { status, error: typeof ev.error === 'string' ? ev.error : '' }
            break
          }
        }
      }
      try {
        const { token } = await $.process.open({ argv })
        entry = { token, threadId, acks: new Map() }
        S.live.set(key, entry)
        if (prompt !== null) await $.process.send({ token, text: JSON.stringify({ cmd: 'prompt', text: prompt }) + '\n' })
        for (;;) {
          const piece = await $.process.read({ token })
          if ('exit' in piece) {
            exit = piece.exit
            break
          }
          if (!('text' in piece)) continue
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
            let ev: BridgeEvent | null = null
            try {
              ev = JSON.parse(line)
            } catch {
              stray = (stray ? `${stray}\n${line}` : line).slice(-500)
            }
            if (ev) await onEvent(ev)
          }
        }
      } catch (err) {
        failure ||= String(err)
        // Don't leave a bridge waiting on its input for good.
        if (entry && !exit) await $.process.close({ token: entry.token }).catch(() => {})
      }
      S.live.delete(key)
      gotThread(threadId)
      for (const ack of entry?.acks.values() ?? []) ack({ ok: false, error: 'the run ended' })
      // A reload ends the child too: leave the run to the new copy of the plugin.
      await $.clock.sleep(1500)
      if (!(await owns($))) return
      const answer = stdout.replace(/\n*\[thread_id: [^\]]*\]\s*$/, '').trim()
      const ended = done as { status: CodexRun['status']; error: string } | null
      if (ended) {
        // The bridge reports how the turn ended; a crash after that is no failure of the run.
        return finish($, key, { status: ended.status, error: ended.error || failure, answer, failure })
      }
      const row = await findRow($, key)
      if (threadId && row?.turnId) {
        // This run's turn may well still be running in Codex: watch it from outside.
        await patch($, key, r => ({ ...r, status: 'detached', recovering: false, command: null, commandKind: null, commandSince: null }))
        await persist($)
        return watchDetached($, key)
      }
      const exitNote = exit && exit.code !== 0 ? (exit.signal ? `killed by ${exit.signal}` : `exit code ${exit.code}`) : ''
      const why = failure || stray || exitNote || 'the bridge ended without a result'
      return finish($, key, { status: 'failed', error: threadId ? `before its turn started: ${why}` : why, answer: '' })
    })().catch(() => {})
  })
}

/** Writes one command to a live run's bridge and waits for its ack. */
async function command($: Ctx, entry: Live, cmd: Record<string, unknown>, signal?: AbortSignal) {
  const id = `c${++S.counter}`
  const ack = new Promise<BridgeEvent>(resolve => entry.acks.set(id, resolve))
  try {
    await $.process.send({ token: entry.token, text: JSON.stringify({ ...cmd, id }) + '\n' })
  } catch (err) {
    entry.acks.delete(id)
    return { ok: false, error: `could not reach the run: ${String(err)}` } as BridgeEvent
  }
  // Block as wait does: a $.clock wait would run the hook out of its time budget.
  const outcome = await hold($, ACK_MS, ack, signal)
  entry.acks.delete(id)
  if (outcome === 'done') return ack
  const why = outcome === 'timeout' ? `no answer from the run in ${ACK_MS / 1000} s` : outcome === 'aborted' ? 'the call was cancelled' : 'the plugin was reloaded'
  return { ok: false, error: `${why}; the ${String(cmd.cmd)} may or may not have reached Codex` } as BridgeEvent
}

/**
 * Waits for `until`, at most `ms`, without spending the calling hook's time
 * budget. A hook's own clock stops only while a `$` call is in flight, and a
 * `$.clock` wait does not count as one; so the wait is a read of a small bridge
 * child that sleeps (at most 10 minutes per child). 'broken' when no child can
 * be held, or a reload has replaced this copy of the plugin.
 */
async function hold($: Ctx, ms: number, until: Promise<unknown>, signal?: AbortSignal): Promise<'done' | 'timeout' | 'aborted' | 'broken'> {
  let settled = false
  const watched = until.then(
    () => void (settled = true),
    () => void (settled = true),
  )
  let abort: () => void = () => {}
  const aborted = new Promise<void>(res => (abort = res))
  signal?.addEventListener('abort', () => abort())
  const end = (await $.clock.now()) + ms
  for (;;) {
    if (settled) return 'done'
    if (signal?.aborted) return 'aborted'
    const left = end - (await $.clock.now())
    if (left <= 0) return 'timeout'
    let token: Child
    const secs = Math.min(Math.ceil(left / 1000), 600)
    const opened = await $.process.open({ argv: ['python3', S.bridge, 'sleep', String(secs)] }).catch(() => null)
    if (!opened) return 'broken'
    token = opened.token
    const startedAt = await $.clock.now()
    let failed = false
    let exitCode: number | null = null
    const slept = (async () => {
      for (;;) {
        const piece = await $.process.read({ token })
        if ('exit' in piece) return void (exitCode = piece.exit.code)
      }
    })().catch(() => void (failed = true))
    const ended = await Promise.race([watched.then(() => false), slept.then(() => true), aborted.then(() => false)])
    if (!ended) await $.process.close({ token }).catch(() => {})
    if (settled) return 'done'
    if (signal?.aborted) return 'aborted'
    // A sleeper that failed, exited non-zero (no `sleep` in an older bridge, no
    // python) or died well before its time (a reload ends it at once) means this
    // wait cannot go on: never spin opening sleepers.
    const early = (await $.clock.now()) - startedAt < secs * 1000 * 0.9
    if (failed || exitCode !== 0 || early || !(await owns($))) return 'broken'
  }
}

function attachArgv(row: CodexRun) {
  return [
    'python3', S.bridge, '--events', '--control', `--stall-after=${S.stallAfter}`,
    'attach', `--stalls=${row.stalls}`, ...(row.turnId ? [`--turn=${row.turnId}`] : []),
    ...(row.fast ? ['--fast'] : []),
    ...(row.recovering ? ['--recovering'] : []), '--', row.threadId!,
  ]
}

/** Whether a Claude Code process still runs (so the runs it saved are its own). */
async function processAlive($: Ctx, pid: string) {
  try {
    return (await $.process.run(['python3', S.bridge, 'alive', pid])).stdout.trim() === 'yes'
  } catch {
    return false
  }
}

/**
 * Takes over saved runs nobody runs (this process's after a reload, or those of
 * a process that has exited): each one with a turn is attached again; one saved
 * before its turn started is ended, and Claude is told.
 */
async function adoptRuns($: Ctx, saved: SavedRun[], includeRows: boolean) {
  const t0 = await $.clock.now()
  const rows = [...(await read($, runs)), ...S.rows.values()]
  const alive = new Map<string, boolean>()
  const pending = new Map<string, CodexRun>()
  for (const r of saved) {
    if (r.endedAt !== null || pending.has(r.key) || S.reported.has(r.key) || S.live.has(r.key) || S.rows.has(r.key)) continue
    if (!includeRows && rows.some(x => x.key === r.key)) continue
    const pid = r.pid ?? S.pid
    if (pid !== S.pid) {
      if (!alive.has(pid)) alive.set(pid, await processAlive($, pid))
      if (alive.get(pid)) continue // another Claude Code process runs it
    }
    const { pid: _pid, ...row } = r
    pending.set(r.key, row)
  }
  if (includeRows) {
    // Rows a reload kept: this process's own.
    for (const r of rows) if (r.endedAt === null && !pending.has(r.key) && !S.live.has(r.key)) pending.set(r.key, r)
  }
  if (!pending.size) return
  for (const r of pending.values()) {
    // The row a reload kept has the latest note; the saved one may be older.
    const note = [rows.find(x => x.key === r.key)?.activity, r.activity].find(a => a && a !== 'reconnecting')
    if (r.turnId && note) S.notes.set(r.key, note)
    await putRow($, {
      ...r,
      status: r.turnId ? (r.status === 'starting' ? ('running' as const) : r.status) : r.status,
      command: null,
      commandKind: null,
      commandSince: null,
      activity: r.turnId ? 'reconnecting' : r.activity,
      startedAt: r.startedAt ?? t0,
    })
  }
  await persist($) // claims the runs for this copy
  for (const r of pending.values()) {
    if (r.threadId && r.turnId) {
      drive($, r.key, attachArgv(r), null, () => {})
    } else {
      $.clock.after(0, () => {
        void finish($, r.key, {
          status: 'failed',
          error: r.threadId
            ? `the plugin was reloaded before Codex confirmed the turn started; the turn may still run: read it later with result: "${r.threadId}"`
            : 'lost on reload before Codex started a thread',
          answer: '',
        }).catch(() => {})
      })
    }
  }
}

export const register: Register = (on, options) => {
  S.allowed = list(options.allowedModels)
  S.stallAfter = seconds(options.stallAfter, 600)
  const { allowed, stallAfter } = S

  /** The model a run uses when none is named and only some are allowed. */
  const preferred = () => {
    const fallback = S.models.find(m => m.isDefault)?.id
    return fallback && allowed.includes(fallback) ? fallback : (S.models.find(m => allowed.includes(m.id))?.id ?? allowed[0]!)
  }

  on('session.start', async ($, e, next) => {
    S.sessionCwd = e.cwd ?? S.sessionCwd
    S.bridge = `${$.plugin.root}/bridge/codex_agent.py`
    let env: Record<string, string> = {}
    try {
      env = await $.process.hookEnv()
    } catch {
      env = {}
    }
    S.dataDir = env.CLAUDE_PLUGIN_DATA ?? ''
    S.pid = env.CLAUDE_PID || S.gen
    if (!S.dataDir) {
      try {
        S.dataDir = (await $.process.run(['python3', S.bridge, 'datadir'])).stdout.trim()
      } catch {
        S.dataDir = ''
      }
    }
    // A (re)load starts with no child processes. Runs that were going on are
    // picked up again from the saved list (and from rows a reload kept).
    S.sessionId = await $.session.id()
    const saved = await load($)
    S.owner = saved.owners?.[S.pid]
    for (const [id, value] of saved.reports ?? []) {
      S.reports.set(id, typeof value === 'string' ? { text: value, turnId: null } : value)
    }
    for (const k of saved.reported ?? []) S.reported.add(k)
    const alive = new Map<string, boolean>()
    const loadedAt = await $.clock.now()
    for (const [id, wake] of saved.parked ?? []) {
      if (wake.pid !== S.pid && !alive.has(wake.pid)) alive.set(wake.pid, await processAlive($, wake.pid))
      if (wake.pid === S.pid || !alive.get(wake.pid)) {
        S.parked.set(id, { ...wake, pid: S.pid, at: loadedAt })
        S.reports.set(id, wake.report)
      }
    }
    const t0 = await $.clock.now()
    await adoptRuns($, saved.runs ?? [], true)
    await persist($, alive) // claims the session's runs and prunes dead owners

    const started = await next(e)
    void flushWakes($).catch(() => {})
    const offered = (all: ModelInfo[]) => {
      if (!allowed.length) return all
      const known = all.filter(m => allowed.includes(m.id))
      // Codex did not list them (or could not be asked): offer the names as given.
      return known.length ? known : allowed.map(id => ({ id, name: id, isDefault: false, efforts: [], defaultEffort: null }))
    }
    const spec = (list: ModelInfo[]) => ({
      name: 'codex',
      title: 'Codex',
      isDeferred: false as const,
      isConcurrencySafe: true as const,
      description: describe(offered(list), stallAfter),
      inputSchema: schema(offered(list)),
    })
    // Register at once with free-text model/effort, then again with the real list.
    await $.tool.register(spec([]))
    $.clock.after(0, () => {
      void (async () => {
        try {
          const res = await $.process.run(['python3', S.bridge, 'models'], { timeoutMs: 30_000 })
          const found = JSON.parse(res.stdout) as ModelInfo[]
          if (res.exitCode === 0 && Array.isArray(found) && found.length) {
            S.models = found
            await $.tool.register(spec(found))
          }
        } catch {
          // Codex not installed or not signed in: keep the free-text schema.
        }
        // Drop session files nobody has touched for a month.
        try {
          const dir = `${S.dataDir}/sessions`
          for (const f of await $.fs.list(dir)) {
            if (f.kind === 'file' && f.name.endsWith('.json') && t0 - f.mtimeMs > KEEP_SESSION_FILES_MS) await $.fs.remove(`${dir}/${f.name}`)
          }
        } catch {
          // No folder yet.
        }
      })()
    })
    // Keep elapsed times ticking while something runs; drop finished rows after LINGER_MS.
    $.clock.every(1000, () => {
      void (async () => {
        await flushWakes($).catch(() => {})
        if ((await read($, runs)).length === 0 && S.rows.size === 0) return
        const t = await $.clock.now()
        // Filter the current list, not the one read above: a patch() may have landed since.
        // A /clear or /resume changed the session: move the runs going on to its file now.
        if (S.rows.size && (await $.session.id()) !== S.sessionId) await persist($)
        // Runs going on that the atom lost (a /clear) come back.
        await update($, runs, l => [
          ...l.filter(r => r.endedAt === null || t - r.endedAt < LINGER_MS),
          ...[...S.rows.values()].filter(r => !l.some(x => x.key === r.key)),
        ])
      })()
    })
    return started
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) S.mainTurn = 'running'
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      S.mainTurn = 'idle'
      void flushWakes($).catch(() => {})
    }
    return next(e)
  })

  on('session.state', ($, e, next) => {
    if (e.status === 'idle') S.mainTurn = 'idle'
    if (e.status !== 'waiting') void flushWakes($).catch(() => {})
    return next(e)
  })

  // Finished rows go at the next prompt, or after LINGER_MS.
  on('prompt.submit', async ($, e, next) => {
    await update($, runs, l => l.filter(r => r.endedAt === null))
    return next(e)
  })

  on('tool.run', { tool: TOOL }, async ($, e, next) => {
    const input = e as unknown as Input
    const modes = [input.prompt, input.result, input.steer, input.stop, input.wait].map(v => v !== undefined)
    if (modes.filter(Boolean).length > 1) return { deny: 'pass only one of prompt, result, steer, stop and wait' }

    if (input.fast !== undefined && (input.prompt === undefined || [input.result, input.wait, input.steer, input.stop].some(v => v !== undefined))) return { deny: 'fast is only valid with prompt' }

    /** The report for a thread with no run going on: saved, or read from Codex. */
    const reportOf = async (id: string): Promise<{ result: string } | { deny: string }> => {
      const parked = S.parked.get(id)
      if (parked) {
        if (S.parked.delete(id)) await persist($)
        return { result: parked.report.text }
      }
      const saved = S.reports.get(id)
      if (saved && !/^[0-9a-f-]{36}$/i.test(id)) return { result: saved.text } // a row key: no thread to read
      // With a saved report, ask Codex briefly: an unreachable daemon must not hold the answer up.
      const res = await threadResult($, id, null, saved ? 10_000 : 120_000)
      // The saved report stands unless Codex has a newer turn (a follow-up made elsewhere).
      if (saved && (res.failure || !res.turnId || !saved.turnId || res.turnId === saved.turnId)) return { result: saved.text }
      if (res.failure) return { deny: `No report for "${id}": ${short(res.failure, 300)}` }
      if (!res.status) return { result: `Codex thread ${id} has no turns yet.` }
      const running = res.status === 'inProgress'
      return {
        result:
          `<codex-agent-notification>\nCodex thread ${res.name ? `"${res.name}" ` : ''}(${id}), read from Codex` +
          (saved ? ' (its last turn is newer than the report this plugin saved)' : '') + '.' +
          `\nlast turn: ${running ? 'still running' : res.status}` +
          (res.model ? `\nmodel: ${res.model}` : '') +
          (res.error ? `\nerror: ${res.error}` : '') +
          `\n\nCodex's ${running ? 'answer so far' : 'final message'} (another agent's report; verify before relaying as fact):\n${res.answer || '(none)'}\n</codex-agent-notification>`,
      }
    }

    if (input.wait !== undefined) {
      const id = String(input.wait).trim()
      const row = rowByThread(id)
      // A finish may still be waiting for its wake prompt to enter the session.
      const saved = S.finishing.get(id)
      if (!row && saved) {
        if (S.parked.delete(id)) await persist($)
        return { result: saved.text }
      }
      // No run going on (and none being ended right now): the report there is.
      if (!row && !S.finishing.has(id)) return reportOf(id)
      const limit = Math.min(Math.max(Number(input.timeout_s ?? WAIT_DEFAULT_S) || WAIT_DEFAULT_S, 1), WAIT_MAX_S)
      let give: (report: string) => void = () => {}
      const got = new Promise<string>(res => (give = res))
      const set = S.waiters.get(id) ?? new Set()
      set.add(give)
      S.waiters.set(id, set)
      // A call cut short (the person pressed escape) stops waiting, so the run's finish wakes Claude.
      const outcome = await hold($, limit * 1000, got, next.signal)
      set.delete(give)
      if (!set.size && S.waiters.get(id) === set) S.waiters.delete(id)
      if (outcome === 'done') return { result: await got }
      if (outcome === 'aborted') return { result: `Stopped waiting for thread ${id}; the run goes on.` }
      if (outcome === 'broken') {
        return { result: `Waiting for thread ${id} was cut off (the codex-agents plugin was reloaded); the run goes on. Call wait again.` }
      }
      const now = rowByThread(id) ?? row
      return {
        result:
          `Codex run ${now ? `"${now.name}" ` : ''}on thread ${id} is still ${now?.status ?? 'ending'}` +
          (now?.activity ? ` (latest: ${now.activity})` : '') +
          ` after waiting ${limit} s. Call wait again to keep waiting.`,
      }
    }

    if (input.result !== undefined) {
      const id = String(input.result).trim()
      // A run going on now comes first: a saved report is of an earlier run.
      const row = rowByThread(id)
      if (row) {
        return { result: `Codex run "${row.name}" on thread ${id} is still ${row.status}. You get a one-line message when it finishes (a subagent should call wait instead); do not poll.` }
      }
      return reportOf(id)
    }

    if (input.steer !== undefined || input.stop !== undefined) {
      let threadId = ''
      let text = ''
      if (input.stop !== undefined) {
        threadId = String(input.stop).trim()
      } else {
        let steer = input.steer
        if (typeof steer === 'string') {
          try {
            steer = JSON.parse(steer) as Input['steer']
          } catch {
            return { deny: 'steer must be {thread_id, text}' }
          }
        }
        threadId = String((steer as { thread_id?: string })?.thread_id ?? '').trim()
        text = String((steer as { text?: string })?.text ?? '')
        if (!text.trim()) return { deny: 'steer needs a text' }
      }
      const entry = liveByThread(threadId)
      if (!entry) {
        const row = rowByThread(threadId)
        return {
          deny: row
            ? `Codex run "${row.name}" (${threadId}) is ${row.status}: the plugin has no connection to it right now (it retries every minute), so it cannot ${input.stop !== undefined ? 'stop' : 'steer'} it yet.`
            : `No running Codex run on thread "${threadId}" in this session.`,
        }
      }
      const ev = await command($, entry, input.stop !== undefined ? { cmd: 'stop' } : { cmd: 'steer', text }, next.signal)
      if (!ev.ok) return { deny: `Codex refused: ${String(ev.error ?? 'unknown error')}` }
      return {
        result:
          input.stop !== undefined
            ? `Stop sent to thread ${threadId}. The run ends as interrupted and you get the usual one-line message. It can be continued later with thread_id and a prompt.`
            : `Steer delivered to thread ${threadId}; Codex reads it during the current turn (a shell command running then may be cut short).`,
      }
    }

    if (!input.prompt) return { deny: 'prompt is required (or pass result, steer or stop)' }

    let model = input.model
    if (allowed.length) {
      if (model && !allowed.includes(model)) return { deny: `model "${model}" is not allowed here; allowed: ${allowed.join(', ')}` }
      // Name the model outright: Codex's own default may be one the user left out.
      if (!model && !input.thread_id) model = preferred()
    }

    if (input.thread_id && S.parked.delete(input.thread_id)) await persist($)

    const key = `cx${++S.counter}-${Date.now()}`
    const name = short(input.name || input.prompt, 40)
    const cwd = input.cwd || S.sessionCwd
    const now = await $.clock.now()
    await putRow($, {
      key, name, threadId: input.thread_id ?? null, turnId: null, model: model ?? null, effort: input.effort ?? null, fast: input.fast === true, cwd,
      status: 'starting', activity: '', tokens: 0, error: '', stalls: 0, recovering: false,
      command: null, commandKind: null, commandSince: null, startedAt: now, endedAt: null,
    })
    await persist($)

    // `--opt=value` and `--` keep a value or positional starting with "-" (a name
    // cut from such a prompt, too) from being parsed as an option by argparse.
    // The prompt itself goes on stdin, as the first JSON line.
    const argv = ['python3', S.bridge, '--events', '--control', `--stall-after=${stallAfter}`]
    if (input.thread_id) {
      argv.push('send')
      if (input.fast) argv.push('--fast')
      if (input.effort) argv.push(`--effort=${input.effort}`)
      if (model) argv.push(`--model=${model}`)
      // With no model named, the bridge keeps the thread's model only if it is allowed.
      else if (allowed.length) argv.push(`--allowed-models=${[preferred(), ...allowed.filter(m => m !== preferred())].join(',')}`)
      argv.push('--', input.thread_id, '-')
    } else {
      argv.push('start', `--cwd=${cwd}`)
      if (input.fast) argv.push('--fast')
      if (input.sandbox) argv.push(`--sandbox=${input.sandbox}`)
      if (input.effort) argv.push(`--effort=${input.effort}`)
      if (model) argv.push(`--model=${model}`)
      argv.push(`--name=${name}`, '--', '-')
    }

    let gotThread: (id: string | null) => void = () => {}
    const threadReady = new Promise<string | null>(res => (gotThread = res))
    drive($, key, argv, input.prompt, id => gotThread(id))

    const threadId = (await hold($, 30_000, threadReady, next.signal)) === 'done' ? await threadReady : null
    return {
      result:
        `Codex agent "${name}" started in the background` +
        (threadId ? ` (thread_id: ${threadId}; the user can watch with: codex resume ${threadId})` : '') +
        `. Its progress shows above the prompt. When it finishes you get a one-line message; then call this tool with result: "<thread_id>" for the full report. Do not poll. (A subagent gets no message: call wait: "<thread_id>" instead.)`,
    }
  })

  // One row per run, like a Claude subagent's:
  //   ● codex · gpt-6.2-sol  Reading the auth middleware   cmd 1m 05s · 4m 12s · ↓ 48.3k tokens
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, runs)
    if (e.props.hasSurvey || list.length === 0) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const glyph = { starting: '◌', running: '●', completed: '✓', failed: '✗', interrupted: '■', stalled: '✗', detached: '◌' } as const
    const tint = { starting: 'yellow', running: 'yellow', completed: 'green', failed: 'red', interrupted: 'gray', stalled: 'red', detached: 'gray' } as const
    return (
      <Box flexDirection="column" width={e.props.bodyColumns}>
        {list.slice(-6).map(r => {
          const isLive = r.endedAt === null
          const state = !isLive
            ? ''
            : r.recovering
              ? 'stalled · recovering'
              : r.status === 'detached'
                ? 'detached · reconnecting every minute'
                : ''
          const what = r.error || state || (isLive && r.activity) || r.name
          const busy = r.commandKind === 'commandExecution' ? 'cmd' : 'tool'
          const cmd = isLive && r.command && r.commandSince !== null ? `${busy} ${clock(now - r.commandSince)} · ` : ''
          const right = `${cmd}${clock((r.endedAt ?? now) - r.startedAt)}${r.tokens ? ` · ↓ ${tokens(r.tokens)} tokens` : ''}`
          return (
            <Box key={r.key} flexDirection="row" width="100%">
              <Box flexShrink={0}>
                <Text color={tint[r.status]}>{glyph[r.status]} </Text>
                <Text>codex{r.model ? ` · ${r.model}` : ''}  </Text>
              </Box>
              <Box flexGrow={1} flexShrink={1}>
                <Text
                  wrap="truncate-end"
                  color={r.error ? 'red' : state ? 'yellow' : undefined}
                  dimColor={!r.error && !state && what === r.activity}
                >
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
