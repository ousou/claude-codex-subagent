// Runs under `claude plugin test .`: the plugin's hooks against a fake
// bridge (process.open/read/send answered from memory) and a fake file system.
import { expect, mock, test } from 'claude-code/testing'
import type { ChildPiece, On, PromptSubmitInput, PromptSubmitResult } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const TOOL = 'mcp__codex-agents__codex'
const DATA = '/data'
const SESSION = 'sess-1'
const FILE = `${DATA}/sessions/${SESSION}.json`
const PID = '111'

type Piece = ChildPiece
type FakeChild = { argv: readonly string[]; sent: string[]; pieces: Piece[]; wake: (() => void) | null }

/** A world for the plugin: files, a session, and bridge children the test drives. */
function world(on: On, files: Record<string, string> = {}, status: () => string | undefined = () => 'idle') {
  const children: FakeChild[] = []
  const submitted: string[] = []
  const delivered: string[] = []
  const submissions: PromptSubmitResult[] = []
  let deliver: ((e: PromptSubmitInput) => Promise<PromptSubmitResult>) | undefined
  let entering = false
  const runs: string[][] = []
  const timeouts: (number | undefined)[] = []
  let results: Record<string, unknown> = {}
  const push = (child: FakeChild, piece: Piece) => {
    child.pieces.push(piece)
    child.wake?.()
  }
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let sessionId = SESSION
  const alivePids = new Set<string>()
  on('session.id', () => ({ value: sessionId }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA, CLAUDE_PID: PID } }))
  on('fs.read', (_, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error(`fs.read ${e.path} failed: ENOENT`)
    return { value: text }
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  const registered: unknown[] = []
  on('tool.register', (_, e) => {
    registered.push(e)
    return { value: { tool: `mcp__codex-agents__${e.name}` } }
  })
  on('session.info', () => {
    const current = status()
    return { value: { state: current === undefined ? undefined : { status: current } } } as never
  })
  const toasts: unknown[] = []
  on('ui.toast', (_, e) => { toasts.push(e); return { value: undefined } })
  let onSubmit: () => void | Promise<void> = () => {}
  on('prompt.submit', async (_, e) => {
    if (entering) {
      delivered.push(e.text)
      return { text: e.text }
    }
    submitted.push(e.text)
    await onSubmit()
    if (!deliver) return { text: e.text }
    entering = true
    try {
      const result = await deliver(e)
      submissions.push(result)
      return result
    } finally {
      entering = false
    }
  })
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    timeouts.push(e.init?.timeoutMs)
    const verb = e.argv[2]
    const stdout = verb === 'models'
      ? JSON.stringify([{ id: 'm-a', name: 'A', isDefault: true, efforts: ['low'], defaultEffort: 'low' }, { id: 'm-b', name: 'B', isDefault: false, efforts: ['low', 'high'], defaultEffort: 'low' }])
      : verb === 'result' ? JSON.stringify(results[String(e.argv.at(-1))] ?? { failure: 'unknown thread' })
      : verb === 'alive' ? (alivePids.has(String(e.argv[3])) ? 'yes' : 'no') : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  // The engine hands the plugin tokens of its own: find a child by its argv.
  // `sleep` children are the plugin blocking a tool call; they exit on the mock clock.
  const sleepers: (FakeChild & { due: number })[] = []
  let elapsed = 0 // mock time that settle() has advanced
  const byArgv = (argv: readonly string[]) =>
    [...children, ...sleepers].findLast(c => c.argv.join('\0') === argv.join('\0'))!
  on('process.open', (_, e) => {
    const child = { argv: e.argv, sent: [], pieces: [], wake: null }
    if (e.argv[2] === 'sleep') sleepers.push({ ...child, due: elapsed + Number(e.argv[3]) * 1000 })
    else children.push(child)
    return { value: { pid: 1000 + children.length + sleepers.length } }
  })
  on('process.close', (_, e) => {
    const c = sleepers.findLast(s => s.argv.join('\0') === e.subject.argv.join('\0'))
    if (c) {
      push(c, { exit: { code: null, signal: 'SIGTERM' } })
      sleepers.splice(sleepers.indexOf(c), 1)
    }
    return { value: undefined }
  })
  on('process.send', (_, e) => {
    byArgv(e.subject.argv).sent.push(e.text)
    return { value: undefined }
  })
  // Time passing (settle with ms) ends the sleepers; the plugin then checks the clock.
  wakeSleepers = (ms: number) => {
    elapsed += ms
    for (const c of sleepers.filter(c => c.due <= elapsed)) {
      sleepers.splice(sleepers.indexOf(c), 1)
      push(c, { exit: { code: sleepCode, signal: null } })
    }
  }
  on('process.read', async (_, e) => {
    const child = byArgv(e.subject.argv)
    while (child.pieces.length === 0) await new Promise<void>(res => (child.wake = res))
    return { value: child.pieces.shift()! }
  })
  const event = (child: FakeChild, ev: Record<string, unknown>) => push(child, { stream: 'stderr', text: JSON.stringify(ev) + '\n' })
  const end = (child: FakeChild, answer: string | null, status = 'completed', threadId = 'T', code = 0) => {
    if (answer !== null) {
      event(child, { type: 'done', status })
      push(child, { stream: 'stdout', text: `${answer}\n\n[thread_id: ${threadId}]\n` })
    }
    push(child, { exit: { code, signal: null } })
  }
  const stray = (child: FakeChild, text: string) => push(child, { stream: 'stderr', text: text + '\n' })
  return {
    toasts, files, children, sleepers, submitted, delivered, submissions,
    deliverWith: (fn: typeof deliver) => (deliver = fn),
    whenSubmitted: (fn: () => void | Promise<void>) => (onSubmit = fn),
    killSleepers: () => {
      for (const c of sleepers.splice(0)) push(c, { exit: { code: null, signal: 'SIGTERM' } })
    }, runs, timeouts, registered, event, end, stray, alivePids,
    setResults: (r: Record<string, unknown>) => (results = r),
    setSession: (id: string) => (sessionId = id),
  }
}

/** What the model reads from a tool call, answered or refused. */
const out = (r: unknown) => {
  const o = r as { result?: unknown; deny?: string; text?: string }
  return String(o.deny ?? o.text ?? (typeof o.result === 'string' ? o.result : JSON.stringify(o.result)))
}

let wakeSleepers = (_ms: number) => {}
/** The exit code a sleeper ends with (2: a bridge without the `sleep` command). */
let sleepCode = 0

const settle = async (clock: { advance: (ms: number) => Promise<unknown> }, ms = 0) => {
  for (let i = 0; i < 5; i++) await clock.advance(0)
  if (ms) {
    await clock.advance(ms)
    wakeSleepers(ms)
  }
  for (let i = 0; i < 5; i++) await clock.advance(0)
}

const start = { cwd: '/work', surface: 'terminal', isInteractive: true } as const

/** Starts a run through the tool and has its bridge name the thread (and a turn). */
async function launch($: Engine, clock: { advance: (ms: number) => Promise<unknown> }, w: ReturnType<typeof world>, input: Record<string, unknown>, threadId: string, turnId: string | null = 'U1') {
  const call = $.tool.call({ tool: TOOL, ...input } as never)
  await settle(clock)
  const child = w.children.at(-1)!
  w.event(child, { type: 'thread', id: threadId })
  if (turnId) w.event(child, { type: 'turn', id: turnId, stalls: 0 })
  const started = out(await call)
  await settle(clock)
  return { child, started }
}


const T1 = '01a00000-0000-7000-8000-000000000001'

test('a run streams, finishes, wakes Claude, and its report is saved', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child, started } = await launch($, clock, w, { prompt: 'do it', name: 'Do it' }, 'T')
  expect(child.argv).toContain('--control')
  expect(child.argv).toContain('--stall-after=600')
  expect(JSON.parse(child.sent[0]!)).toEqual({ cmd: 'prompt', text: 'do it' })
  expect(started).toContain('thread_id: T')
  w.event(child, { type: 'running', command: 'sleep 20', kind: 'commandExecution', since: 1000 })
  await settle(clock)
  const saved = JSON.parse(w.files[FILE]!)
  expect(saved.runs[0].threadId).toBe('T')
  expect(saved.runs[0].turnId).toBe('U1')
  expect(saved.runs[0].pid).toBe(PID)
  w.end(child, 'ALL DONE')
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('Codex agent "Do it" completed')
  expect(w.submitted.at(-1)).toContain('result: "T"')
  expect(out(await $.tool.call({ tool: TOOL, result: 'T' } as never))).toContain('ALL DONE')
  const after = JSON.parse(w.files[FILE]!)
  expect(after.runs.length).toBe(0)
  expect(after.reports[0][0]).toBe('T')
  expect(after.reported.length).toBe(1)
})

test('steer and stop reach the live bridge and return its ack', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Steer me' }, 'T2')
  const steer = $.tool.call({ tool: TOOL, steer: { thread_id: 'T2', text: 'go left' } } as never)
  await settle(clock)
  const line = JSON.parse(child.sent.at(-1)!)
  expect(line.cmd).toBe('steer')
  expect(line.text).toBe('go left')
  w.event(child, { type: 'ack', cmd: 'steer', id: line.id, ok: true })
  expect(out(await steer)).toContain('Steer delivered')
  const refused = $.tool.call({ tool: TOOL, stop: 'T2' } as never)
  await settle(clock)
  const stop = JSON.parse(child.sent.at(-1)!)
  expect(stop.cmd).toBe('stop')
  w.event(child, { type: 'ack', cmd: 'stop', id: stop.id, ok: false, error: 'turn/interrupt failed: no active turn' })
  expect(out(await refused)).toContain('no active turn')
  expect(out(await $.tool.call({ tool: TOOL, stop: 'nope' } as never))).toContain('No running Codex run')
  w.end(child, '', 'interrupted', 'T2')
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('interrupted')
})

test('a stall shows as recovering, and a second ends the run as stalled', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Stall' }, 'T3')
  w.event(child, { type: 'stall', count: 1, action: 'recover' })
  await settle(clock)
  const ui = await $.ui.mount({ plugin: 'codex-agents', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} } } as never)
  expect(await ui.find({ type: 'Text', text: /stalled · recovering/ })).toBeDefined()
  await ui.unmount()
  expect(JSON.parse(w.files[FILE]!).runs[0].recovering).toBe(true)
  w.event(child, { type: 'turn', id: 'U2', stalls: 1 })
  w.event(child, { type: 'running', command: 'docs.search', kind: 'mcpToolCall', since: 0 })
  await settle(clock)
  const ui2 = await $.ui.mount({ plugin: 'codex-agents', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} } } as never)
  expect(await ui2.find({ type: 'Text', text: /tool/ })).toBeDefined()
  await ui2.unmount()
  w.event(child, { type: 'stall', count: 2, action: 'stop' })
  w.event(child, { type: 'done', status: 'stalled', error: 'stalled twice' })
  w.end(child, null)
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('stalled after')
  expect(out(await $.tool.call({ tool: TOOL, result: 'T3' } as never))).toContain('stalls: 2')
})

const savedRun = (over: Record<string, unknown>) => ({
  key: 'cx1-1', name: 'Old run', threadId: 'T4', turnId: 'U4', model: 'm-a', effort: null, cwd: '/work',
  status: 'running', activity: 'working', tokens: 10, error: '', stalls: 1, recovering: false,
  command: null, commandKind: null, commandSince: null, startedAt: 1000, endedAt: null, pid: PID, ...over,
})

test('a reload reattaches saved runs to their own turn, and result falls back to Codex', async ($, on) => {
  const clock = mock.clock(on, { now: 5000 })
  const w = world(on, { [FILE]: JSON.stringify({ owners: { [PID]: 'previous-copy' }, runs: [savedRun({ recovering: true, fast: true })], reports: [] }) })
  w.setResults({ OLD: { threadId: 'OLD', name: 'older', model: 'm-b', threadStatus: 'notLoaded', turnId: 'X', status: 'completed', error: '', answer: 'PONG' } })
  await $.session.start(start)
  await settle(clock)
  const child = w.children[0]!
  expect(child.argv).toContain('attach')
  expect(child.argv).toContain('--stalls=1')
  expect(child.argv).toContain('--turn=U4')
  expect(child.argv).toContain('--recovering')
  expect(child.argv).toContain('--fast')
  expect(child.argv.at(-1)).toBe('T4')
  expect(JSON.parse(w.files[FILE]!).owners[PID]).not.toBe('previous-copy')
  w.event(child, { type: 'thread', id: 'T4' })
  w.end(child, 'FINISHED', 'completed', 'T4')
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('Codex agent "Old run" completed')
  const old = out(await $.tool.call({ tool: TOOL, result: 'OLD' } as never))
  expect(old).toContain('PONG')
  expect(old).toContain('read from Codex')
})

test('a reload before the turn started ends the run and tells Claude; reported runs are not reported again', async ($, on) => {
  const clock = mock.clock(on, { now: 5000 })
  const w = world(on, {
    [FILE]: JSON.stringify({
      runs: [savedRun({ key: 'cx-a', name: 'No turn', turnId: null }), savedRun({ key: 'cx-b', name: 'Done before' }), savedRun({ key: 'cx-c', name: 'Other process', pid: '222' })],
      reported: ['cx-b'],
    }),
  })
  w.alivePids.add('222')
  await $.session.start(start)
  await settle(clock, 10)
  expect(w.children.length).toBe(0) // nothing to attach: no turn, reported, or another live process's
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0]).toContain('Codex agent "No turn" failed')
  expect(w.submitted[0]).toContain('confirmed the turn started')
  const file = JSON.parse(w.files[FILE]!)
  expect(file.runs.map((r: { key: string }) => r.key)).toEqual(['cx-c'])
})

test('a follow-up whose bridge fails before its turn fails with the real error, not detached', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'more', thread_id: T1, name: 'Follow up' }, T1, null)
  w.stray(child, 'thread/resume failed: no rollout found for thread id')
  w.end(child, null, 'completed', T1, 1)
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('Codex agent "Follow up" failed')
  expect(w.submitted.at(-1)).toContain('before its turn started')
  expect(w.submitted.at(-1)).toContain('no rollout found')
  expect(w.runs.some(a => a[2] === 'result')).toBe(false)
})

test('a detached run reattaches to its own turn, and ends as stalled when Codex shows no progress', { options: { stallAfter: '2m' } }, async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Fragile' }, 'T5', 'U5')
  w.end(child, null) // the bridge dies mid-turn
  await settle(clock, 1500)
  expect(JSON.parse(w.files[FILE]!).runs[0].status).toBe('detached')
  w.setResults({ T5: { threadId: 'T5', threadStatus: 'active', turnId: 'U5', latestTurnId: 'U5', status: 'inProgress', items: 3, answer: '' } })
  await settle(clock, 60_000)
  expect(w.runs.find(a => a[2] === 'result')).toContain('--turn=U5')
  const again = w.children.at(-1)!
  expect(again.argv).toContain('attach')
  expect(again.argv).toContain('--turn=U5')
  // Attaching works: steer reaches the run again.
  w.event(again, { type: 'thread', id: 'T5' })
  await settle(clock)
  const steer = $.tool.call({ tool: TOOL, steer: { thread_id: 'T5', text: 'hi' } } as never)
  await settle(clock)
  w.event(again, { type: 'ack', cmd: 'steer', id: JSON.parse(again.sent.at(-1)!).id, ok: true })
  expect(out(await steer)).toContain('Steer delivered')
  // Then attaching keeps failing and the turn does not move.
  for (let i = 0; i < 4 && w.submitted.length === 0; i++) {
    w.end(w.children.at(-1)!, null)
    await settle(clock, 1500)
    await settle(clock, 60_000)
  }
  expect(w.submitted.at(-1)).toContain('Codex agent "Fragile" stalled')
  expect(w.submitted.at(-1)).toContain('no progress')
})

test('a detached run reports its own turn, not a later one', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Mine' }, 'T8', 'U8')
  w.end(child, null)
  await settle(clock, 1500)
  w.setResults({ T8: { threadId: 'T8', threadStatus: 'idle', turnId: 'U8', latestTurnId: 'U9', status: 'interrupted', items: 2, answer: 'MINE' } })
  await settle(clock, 60_000)
  expect(w.submitted.at(-1)).toContain('Codex agent "Mine" interrupted')
  expect(out(await $.tool.call({ tool: TOOL, result: 'T8' } as never))).toContain('MINE')
})

test('result prefers a live run, then a newer turn in Codex over the saved report', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const first = await launch($, clock, w, { prompt: 'p', name: 'First' }, T1, 'U1')
  w.end(first.child, 'FIRST ANSWER', 'completed', T1)
  await settle(clock, 1500)
  w.setResults({ [T1]: { threadId: T1, threadStatus: 'idle', turnId: 'U1', latestTurnId: 'U1', status: 'completed', answer: 'FIRST ANSWER' } })
  expect(out(await $.tool.call({ tool: TOOL, result: T1 } as never))).toContain('wall clock')
  const second = await launch($, clock, w, { prompt: 'more', thread_id: T1, name: 'Second' }, T1, 'U2')
  expect(out(await $.tool.call({ tool: TOOL, result: T1 } as never))).toContain('is still running')
  w.end(second.child, null)
  await settle(clock, 1500)
  // Detached now: still this run's. Then a turn made elsewhere is newer than the report.
  expect(out(await $.tool.call({ tool: TOOL, result: T1 } as never))).toContain('still detached')
  w.setResults({ [T1]: { threadId: T1, threadStatus: 'idle', turnId: 'U2', latestTurnId: 'U2', status: 'completed', answer: 'SECOND ANSWER' } })
  await settle(clock, 60_000)
  w.setResults({ [T1]: { threadId: T1, threadStatus: 'idle', turnId: 'U3', latestTurnId: 'U3', status: 'completed', answer: 'ELSEWHERE' } })
  const read = out(await $.tool.call({ tool: TOOL, result: T1 } as never))
  expect(read).toContain('ELSEWHERE')
  expect(read).toContain('newer than the report')
})

test('runs move to the new session file when the session id changes', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Mover' }, 'T9')
  expect(JSON.parse(w.files[FILE]!).runs.length).toBe(1)
  w.setSession('sess-2')
  w.event(child, { type: 'stall', count: 1, action: 'recover' }) // anything that saves
  await settle(clock)
  expect(JSON.parse(w.files[FILE]!).runs.length).toBe(0)
  expect(JSON.parse(w.files[`${DATA}/sessions/sess-2.json`]!).runs[0].threadId).toBe('T9')
})

test('allowedModels filters the offered models, names the model, and holds on follow-ups', { options: { allowedModels: 'm-b', stallAfter: '30s' } }, async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  expect(out(await $.tool.call({ tool: TOOL, prompt: 'p', model: 'm-a' } as never))).toContain('not allowed')
  expect(out(await $.tool.call({ tool: TOOL, prompt: 'p', thread_id: T1, model: 'm-a' } as never))).toContain('not allowed')
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Pick' }, 'T6')
  expect(child.argv).toContain('--model=m-b')
  expect(child.argv).toContain('--stall-after=30')
  const follow = await launch($, clock, w, { prompt: 'p', thread_id: T1, name: 'Follow' }, T1)
  expect(follow.child.argv).toContain('--allowed-models=m-b')
  const named = await launch($, clock, w, { prompt: 'p', thread_id: 'T7', model: 'm-b', name: 'Named' }, 'T7')
  expect(named.child.argv).toContain('--model=m-b')
  const spec = w.registered.at(-1) as { inputSchema: { properties: { model: { enum: string[] } } }; description: string }
  expect(w.registered.length).toBe(2)
  expect(spec.inputSchema.properties.model.enum).toEqual(['m-b'])
  expect(spec.description).toContain('silent for 30s')
})

const BAND = { plugin: 'codex-agents', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} } } as never

test('a /clear that empties the rows mid-run loses nothing: the row comes back and Claude is told', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  // What /clear does to the plugin's state: reads find nothing until the plugin writes again.
  let wiped = false
  on('state.get', async (_, e, next) => {
    const real = (await next(e)) as unknown as { value: { version: number } }
    return (wiped ? { value: { value: undefined, version: real.value.version } } : real) as never
  })
  on('state.set', (_, e, next) => {
    wiped = false
    return next(e)
  })
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Survivor' }, 'T10', 'U10')
  // /clear: a new session id, and the rows gone.
  w.setSession('sess-3')
  wiped = true
  await settle(clock, 1000)
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /Survivor/ })).toBeDefined()
  await ui.unmount()
  w.event(child, { type: 'commentary', text: 'Still going.' })
  await settle(clock)
  expect(JSON.parse(w.files[`${DATA}/sessions/sess-3.json`]!).runs[0].key).toBeDefined()
  expect(JSON.parse(w.files[FILE]!).runs.length).toBe(0)
  w.end(child, 'SURVIVED', 'completed', 'T10')
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('Codex agent "Survivor" completed')
  expect(out(await $.tool.call({ tool: TOOL, result: 'T10' } as never))).toContain('SURVIVED')
})

test('wait blocks until the run ends and takes the report instead of the wake message', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child, started } = await launch($, clock, w, { prompt: 'p', name: 'Sub run' }, 'T11', 'U11')
  expect(started).toContain('wait')
  w.event(child, { type: 'commentary', text: 'Reading files.' })
  await settle(clock)
  // A short wait times out with the run's state.
  const short = $.tool.call({ tool: TOOL, wait: 'T11', timeout_s: 5 } as never)
  await settle(clock, 5000)
  const early = out(await short)
  expect(early).toContain('still running')
  expect(early).toContain('Reading files')
  expect(early).toContain('wait again')
  const waiting = $.tool.call({ tool: TOOL, wait: 'T11' } as never)
  await settle(clock, 1000)
  w.end(child, 'FOR THE SUBAGENT', 'completed', 'T11')
  await settle(clock, 1500)
  expect(out(await waiting)).toContain('FOR THE SUBAGENT')
  expect(w.submitted.length).toBe(0)
  // The report is saved all the same, and wait on an ended run returns it at once.
  expect(out(await $.tool.call({ tool: TOOL, wait: 'T11' } as never))).toContain('FOR THE SUBAGENT')
  expect(JSON.parse(w.files[FILE]!).reports.at(-1)[0]).toBe('T11')
})

test('a reattached row drops "reconnecting" at the first event, and a long command after a reattach is no stall', { options: { stallAfter: '2m' }, timeoutMs: 30_000 }, async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Long' }, 'T12', 'U12')
  w.end(child, null)
  await settle(clock, 1500)
  w.setResults({ T12: { threadId: 'T12', threadStatus: 'active', turnId: 'U12', latestTurnId: 'U12', status: 'inProgress', items: 3, answer: '' } })
  await settle(clock, 60_000)
  const again = w.children.at(-1)!
  expect(again.argv).toContain('attach')
  const before = await $.ui.mount(BAND)
  expect(await before.find({ type: 'Text', text: /reconnecting/ })).toBeDefined()
  await before.unmount()
  w.event(again, { type: 'thread', id: 'T12' })
  w.event(again, { type: 'turn', id: 'U12', stalls: 0 })
  w.event(again, { type: 'running', command: 'make test', kind: 'commandExecution', since: 1 })
  await settle(clock)
  const after = await $.ui.mount(BAND)
  expect(await after.find({ type: 'Text', text: /reconnecting/ })).toBeUndefined()
  await after.unmount()
  await settle(clock, 5 * 60_000) // one long command (longer than stallAfter), then the bridge is lost again
  w.end(again, null)
  await settle(clock, 1500)
  await settle(clock, 60_000)
  expect(w.submitted.length).toBe(0)
  expect(w.children.at(-1)).not.toBe(again) // attached once more instead of ending as stalled
})

test('result answers from the saved report at once when Codex cannot be reached', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Saved' }, T1, 'U1')
  w.end(child, 'KEPT', 'completed', T1)
  await settle(clock, 1500)
  w.setResults({}) // the bridge cannot read the thread
  expect(out(await $.tool.call({ tool: TOOL, result: T1 } as never))).toContain('KEPT')
  expect(w.timeouts.at(-1)).toBe(10_000)
})

test('a wait cut off by a reload of the plugin ends, and the run still wakes Claude', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Reloaded' }, 'T13', 'U13')
  const waiting = $.tool.call({ tool: TOOL, wait: 'T13' } as never)
  await settle(clock)
  // A new copy of the plugin claims the session's runs.
  const file = JSON.parse(w.files[FILE]!)
  w.files[FILE] = JSON.stringify({ ...file, owners: { [PID]: 'newer-copy' } })
  w.killSleepers() // a reload ends the plugin's children at once
  await settle(clock, 1000)
  expect(out(await waiting)).toContain('cut off')
  expect(w.children.length).toBe(1)
  expect(child.argv).toContain('start')
})

test('a sleeper that exits at once (an older bridge) ends a wait instead of spinning', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  await launch($, clock, w, { prompt: 'p', name: 'Old bridge' }, 'T14', 'U14')
  sleepCode = 2
  try {
    const waiting = $.tool.call({ tool: TOOL, wait: 'T14', timeout_s: 5 } as never)
    await settle(clock)
    w.killSleepers()
    await settle(clock)
    expect(out(await waiting)).toContain('cut off')
    expect(w.sleepers.length).toBe(0)
  } finally {
    sleepCode = 0
  }
})

for (const mode of ['wait', 'result', 'flush']) test(`busy finish parks its wake until ${mode}`, async ($, on) => {
  const clock = mock.clock(on)
  let status = 'busy'
  const w = world(on, {}, () => status)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Late waiter' }, 'T15', 'U15')
  w.end(child, 'LATE REPORT', 'completed', 'T15')
  await settle(clock, 1500)
  expect(w.submitted.length).toBe(0)
  if (mode !== 'flush') {
    expect(out(await $.tool.call({ tool: TOOL, [mode]: 'T15' } as never))).toContain('LATE REPORT')
    expect(w.sleepers.length).toBe(0)
  }
  status = 'idle'
  await settle(clock, 2000)
  expect(w.submitted.length).toBe(mode === 'flush' ? 1 : 0)
  await settle(clock, 2000)
  expect(w.submitted.length).toBe(mode === 'flush' ? 1 : 0)
})

test('a saved parked wake is restored and flushed once', async ($, on) => {
  const clock = mock.clock(on)
  const report = { text: 'RESTORED REPORT', turnId: 'U1' }
  const w = world(on, { [FILE]: JSON.stringify({
    owners: { [PID]: 'old' }, reported: ['finished'],
    parked: [['T1', { text: 'RESTORED WAKE', report, pid: PID }]],
  }) })
  await $.session.start(start)
  await settle(clock, 2000)
  expect(w.submitted).toEqual(['RESTORED WAKE'])
  expect(JSON.parse(w.files[FILE]!).parked).toEqual([])
  await settle(clock, 2000)
  expect(w.submitted).toEqual(['RESTORED WAKE'])
})

for (const reject of [false, true]) test(`a pending wake ${reject ? 'rejection preserves the report' : 'enters when wait has not taken the report'}`, async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  w.deliverWith(e => $.prompt.submit(e))
  let enter = () => {}
  const idle = new Promise<void>(resolve => (enter = resolve))
  w.whenSubmitted(async () => {
    await idle
    if (reject) throw new Error('wake rejected')
  })
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Pending wake' }, 'T17', 'U17')
  w.end(child, 'SAVED REPORT', 'completed', 'T17')
  await settle(clock, 1500)
  expect(w.submitted.length).toBe(1)
  expect(w.delivered.length).toBe(0)
  enter()
  await settle(clock)
  expect(w.delivered.length).toBe(reject ? 0 : 1)
  if (!reject) expect(w.submissions[0]).toEqual({ text: w.submitted[0] })
  expect(out(await $.tool.call({ tool: TOOL, wait: 'T17' } as never))).toContain('SAVED REPORT')
  expect(out(await $.tool.call({ tool: TOOL, result: 'T17' } as never))).toContain('SAVED REPORT')
})

test('steer waits for its ack past a hook budget, by blocking on a held child', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p', name: 'Slow ack' }, 'T16', 'U16')
  const steer = $.tool.call({ tool: TOOL, steer: { thread_id: 'T16', text: 'x' } } as never)
  await settle(clock)
  expect(w.sleepers.length).toBe(1)
  await settle(clock, 20_000)
  w.event(child, { type: 'ack', cmd: 'steer', id: JSON.parse(child.sent.at(-1)!).id, ok: true })
  expect(out(await steer)).toContain('Steer delivered')
  const unanswered = $.tool.call({ tool: TOOL, steer: { thread_id: 'T16', text: 'y' } } as never)
  await settle(clock)
  await settle(clock, 90_000)
  expect(out(await unanswered)).toContain('no answer from the run in 90 s')
})

for (const mode of ['absent', 'background', 'waiting', 'main', 'unknown', 'missed', 'event']) test(`wake eligibility: ${mode}`, { timeoutMs: 15000 }, async ($, on) => {
  const clock = mock.clock(on)
  let status: string | undefined = mode === 'absent' ? undefined : mode === 'waiting' ? 'waiting' : 'busy'
  const w = world(on, {}, () => status)
  await $.session.start(start)
  await settle(clock)
  if (mode === 'main' || mode === 'missed' || mode === 'background') {
    await $.turn.start({ turnId: 'main', text: '' })
    if (mode === 'background') await $.turn.complete({ turnId: 'main', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
  }
  const { child } = await launch($, clock, w, { prompt: 'p' }, 'TX', 'UX')
  w.end(child, 'REPORT', 'completed', 'TX')
  await settle(clock, 1500)
  expect(w.submitted.length).toBe(mode === 'absent' || mode === 'background' ? 1 : 0)
  if (mode === 'main' || mode === 'missed') {
    await settle(clock, 91_000)
    expect(w.submitted.length).toBe(0)
  }
  if (mode === 'main') {
    await $.turn.complete({ turnId: 'agent', agentId: 'agent', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await settle(clock)
    expect(w.submitted.length).toBe(0)
    await $.turn.complete({ turnId: 'main', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
  } else if (mode === 'unknown') {
    await settle(clock, 91_000)
  } else if (mode === 'missed') {
    await settle(clock, 30 * 60_000)
  } else if (mode === 'waiting' || mode === 'event') {
    status = 'idle'
    await $.session.state({ status: 'idle' })
  }
  await settle(clock)
  expect(w.submitted.length).toBe(1)
})

for (const failure of ['drop', 'reject']) test(`wake ${failure} retries once and gives up`, async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  w.deliverWith(async () => ({ drop: 'stopped' }))
  if (failure === 'reject') w.whenSubmitted(() => { throw new Error('offline') })
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p' }, 'TX', 'UX')
  w.end(child, 'REPORT', 'completed', 'TX')
  await settle(clock, 5000)
  expect(w.submitted.length).toBe(1)
  await settle(clock, 30_000)
  expect(w.submitted.length).toBe(2)
  expect(JSON.parse(w.files[FILE]!).parked).toEqual([])
  expect(JSON.stringify(w.toasts)).toContain('could not deliver')
})

test('result consumes a wake while submission is pending', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  let resume = () => {}
  w.whenSubmitted(() => new Promise<void>(resolve => { resume = resolve }))
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p' }, 'TX', 'UX')
  w.end(child, 'REPORT', 'completed', 'TX')
  await settle(clock, 1500)
  expect(JSON.parse(w.files[FILE]!).parked.length).toBe(1)
  expect(out(await $.tool.call({ tool: TOOL, result: 'TX' } as never))).toContain('REPORT')
  resume()
  await settle(clock, 2000)
  expect(w.submitted.length).toBe(1)
  expect(JSON.parse(w.files[FILE]!).parked).toEqual([])
})

test('a follow-up clears the earlier parked wake before releasing its report', { timeoutMs: 15000 }, async ($, on) => {
  const clock = mock.clock(on)
  let status = 'busy'
  const w = world(on, {}, () => status)
  await $.session.start(start)
  await settle(clock)
  const first = await launch($, clock, w, { prompt: 'one' }, 'TX', 'U1')
  w.end(first.child, 'FIRST', 'completed', 'TX')
  await settle(clock, 1500)
  const second = await launch($, clock, w, { prompt: 'two', thread_id: 'TX' }, 'TX', 'U2')
  expect(JSON.parse(w.files[FILE]!).parked).toEqual([])
  const waiting = $.tool.call({ tool: TOOL, wait: 'TX' } as never)
  await settle(clock)
  w.end(second.child, 'SECOND', 'completed', 'TX')
  await settle(clock, 1500)
  expect(out(await waiting)).toContain('SECOND')
  status = 'idle'
  await settle(clock, 2000)
  expect(w.submitted.length).toBe(0)
})

test('a parked wake loaded mid-turn has a bounded wait', async ($, on) => {
  const clock = mock.clock(on)
  const report = { text: 'SAVED', turnId: 'U1' }
  const w = world(on, { [FILE]: JSON.stringify({
    owners: { [PID]: 'old' },
    parked: [['TX', { text: 'WAKE', report, pid: PID, at: -100_000 }]],
  }) }, () => 'busy')
  await $.session.start(start)
  await settle(clock, 1000)
  expect(w.submitted.length).toBe(0)
  await settle(clock, 91_000)
  expect(w.submitted).toEqual(['WAKE'])
})

test('an old copy cannot save after a reload takes its pending wake', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  let resume = () => {}
  w.whenSubmitted(() => new Promise<void>(resolve => { resume = resolve }))
  await $.session.start(start)
  await settle(clock)
  const { child } = await launch($, clock, w, { prompt: 'p' }, 'TX', 'UX')
  w.end(child, 'REPORT', 'completed', 'TX')
  await settle(clock, 1500)
  const saved = JSON.parse(w.files[FILE]!)
  saved.owners[PID] = 'replacement'
  const replacement = JSON.stringify(saved)
  w.files[FILE] = replacement
  expect(out(await $.tool.call({ tool: TOOL, result: 'TX' } as never))).toContain('REPORT')
  expect(w.files[FILE]).toBe(replacement)
  resume()
  await settle(clock, 2000)
  expect(w.files[FILE]).toBe(replacement)
})

test('load prunes dead owners and retains live owners', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, { [FILE]: JSON.stringify({
    owners: { [PID]: 'old', dead: 'gone', live: 'present' },
    parked: [['OTHER', { text: 'OTHER', report: { text: 'report', turnId: null }, pid: 'live' }]],
  }) })
  w.alivePids.add('live')
  await $.session.start(start)
  await settle(clock)
  const owners = JSON.parse(w.files[FILE]!).owners
  expect(owners.dead).toBe(undefined)
  expect(owners.live).toBe('present')
  expect(owners[PID]).not.toBe('old')
  expect(w.runs.filter(argv => argv[2] === 'alive' && argv[3] === 'live').length).toBe(1)
})

test('Fast is passed for new runs and follow-ups, but only with prompt', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  for (const [i, input] of [
    { prompt: 'fast new', fast: true },
    { prompt: 'fast follow-up', thread_id: 'OLD', fast: true },
    { prompt: 'normal follow-up', thread_id: 'OLD2' },
    { prompt: 'explicit normal', fast: false },
  ].entries()) {
    const { child } = await launch($, clock, w, input, `FAST${i}`)
    expect(child.argv.includes('--fast')).toBe(input.fast === true)
    const saved = JSON.parse(w.files[FILE]!)
    expect(saved.runs.at(-1).fast).toBe(input.fast === true)
    w.end(child, 'done', 'completed', `FAST${i}`)
    await settle(clock, 1500)
  }
  for (const mode of ['result', 'wait', 'steer', 'stop']) {
    for (const fast of [true, false]) {
      expect(out(await $.tool.call({ tool: TOOL, [mode]: 'T', fast } as never))).toContain('fast is only valid with prompt')
    }
  }
})
