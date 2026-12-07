// Runs under `claude plugin test tests`: the plugin's hooks against a fake
// bridge (process.open/read/send answered from memory) and a fake file system.
import { expect, mock, test } from 'claude-code/testing'
import type { ChildPiece, On } from 'claude-code'

const TOOL = 'mcp__codex-agents__codex'
const DATA = '/data'
const SESSION = 'sess-1'
const FILE = `${DATA}/sessions/${SESSION}.json`

type Piece = ChildPiece
type FakeChild = { argv: readonly string[]; sent: string[]; pieces: Piece[]; wake: (() => void) | null }

/** A world for the plugin: files, a session, and bridge children the test drives. */
function world(on: On, files: Record<string, string> = {}) {
  const children: FakeChild[] = []
  const submitted: string[] = []
  const runs: string[][] = []
  let results: Record<string, unknown> = {}
  const push = (child: FakeChild, piece: Piece) => {
    child.pieces.push(piece)
    child.wake?.()
  }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: SESSION }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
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
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const verb = e.argv[2]
    const stdout = verb === 'models'
      ? JSON.stringify([{ id: 'm-a', name: 'A', isDefault: true, efforts: ['low'], defaultEffort: 'low' }, { id: 'm-b', name: 'B', isDefault: false, efforts: ['low', 'high'], defaultEffort: 'low' }])
      : verb === 'result' ? JSON.stringify(results[String(e.argv.at(-1))] ?? { failure: 'unknown thread' }) : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  // The engine hands the plugin tokens of its own: find a child by its argv.
  const byArgv = (argv: readonly string[]) => children.findLast(c => c.argv.join('\0') === argv.join('\0'))!
  on('process.open', (_, e) => {
    children.push({ argv: e.argv, sent: [], pieces: [], wake: null })
    return { value: { pid: 1000 + children.length } }
  })
  on('process.send', (_, e) => {
    byArgv(e.subject.argv).sent.push(e.text)
    return { value: undefined }
  })
  on('process.read', async (_, e) => {
    const child = byArgv(e.subject.argv)
    while (child.pieces.length === 0) await new Promise<void>(res => (child.wake = res))
    return { value: child.pieces.shift()! }
  })
  const event = (child: FakeChild, ev: Record<string, unknown>) => push(child, { stream: 'stderr', text: JSON.stringify(ev) + '\n' })
  const end = (child: FakeChild, answer: string | null, status = 'completed', threadId = 'T') => {
    if (answer !== null) {
      event(child, { type: 'done', status })
      push(child, { stream: 'stdout', text: `${answer}\n\n[thread_id: ${threadId}]\n` })
    }
    push(child, { exit: { code: 0, signal: null } })
  }
  return { files, children, submitted, runs, registered, event, end, setResults: (r: Record<string, unknown>) => (results = r) }
}

/** What the model reads from a tool call, answered or refused. */
const out = (r: unknown) => {
  const o = r as { result?: unknown; deny?: string; text?: string }
  return String(o.deny ?? o.text ?? (typeof o.result === 'string' ? o.result : JSON.stringify(o.result)))
}

const settle = async (clock: { advance: (ms: number) => Promise<unknown> }, ms = 0) => {
  for (let i = 0; i < 5; i++) await clock.advance(0)
  if (ms) await clock.advance(ms)
  for (let i = 0; i < 5; i++) await clock.advance(0)
}

const start = { cwd: '/work', surface: 'terminal', isInteractive: true } as const

test('a run streams, finishes, wakes Claude, and its report is saved', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const call = $.tool.call({ tool: TOOL, prompt: 'do it', name: 'Do it' } as never)
  await settle(clock)
  const child = w.children[0]!
  expect(child.argv).toContain('--control')
  expect(child.argv).toContain('--stall-after=600')
  expect(JSON.parse(child.sent[0]!)).toEqual({ cmd: 'prompt', text: 'do it' })
  w.event(child, { type: 'thread', id: 'T', model: 'm-a' })
  const started = out(await call)
  expect(started).toContain('thread_id: T')
  w.event(child, { type: 'turn', id: 'U1', stalls: 0 })
  w.event(child, { type: 'running', command: 'sleep 20', since: 1000 })
  await settle(clock)
  const saved = JSON.parse(w.files[FILE]!)
  expect(saved.runs[0].threadId).toBe('T')
  expect(saved.runs[0].turnId).toBe('U1')
  w.end(child, 'ALL DONE')
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('Codex agent "Do it" completed')
  expect(w.submitted.at(-1)).toContain('result: "T"')
  const report = out(await $.tool.call({ tool: TOOL, result: 'T' } as never))
  expect(report).toContain('ALL DONE')
  const after = JSON.parse(w.files[FILE]!)
  expect(after.runs.length).toBe(0)
  expect(after.reports[0][0]).toBe('T')
})

test('steer and stop reach the live bridge and return its ack', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const call = $.tool.call({ tool: TOOL, prompt: 'p', name: 'Steer me' } as never)
  await settle(clock)
  const child = w.children[0]!
  w.event(child, { type: 'thread', id: 'T2' })
  await call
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
  w.event(child, { type: 'ack', cmd: 'stop', id: stop.id, ok: false, error: 'no turn to steer right now (recovering)' })
  expect(out(await refused)).toContain('recovering')
  const unknown = out(await $.tool.call({ tool: TOOL, stop: 'nope' } as never))
  expect(unknown).toContain('No running Codex run')
  w.end(child, '', 'interrupted', 'T2')
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('interrupted')
})

test('a stall shows as recovering, and a second ends the run as stalled', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const call = $.tool.call({ tool: TOOL, prompt: 'p', name: 'Stall' } as never)
  await settle(clock)
  const child = w.children[0]!
  w.event(child, { type: 'thread', id: 'T3' })
  await call
  w.event(child, { type: 'stall', count: 1, action: 'recover' })
  await settle(clock)
  const ui = await $.ui.mount({ plugin: 'codex-agents', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} } } as never)
  expect(await ui.find({ type: 'Text', text: /stalled · recovering/ })).toBeDefined()
  await ui.unmount()
  w.event(child, { type: 'turn', id: 'U2', stalls: 1 })
  w.event(child, { type: 'stall', count: 2, action: 'stop' })
  w.event(child, { type: 'done', status: 'stalled', error: 'stalled twice' })
  w.end(child, null)
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('stalled after')
  const report = out(await $.tool.call({ tool: TOOL, result: 'T3' } as never))
  expect(report).toContain('stalls: 2')
})

test('a reload reattaches saved runs, and result falls back to Codex', async ($, on) => {
  const clock = mock.clock(on, { now: 5000 })
  const run = {
    key: 'cx1-1', name: 'Old run', threadId: 'T4', turnId: 'U4', model: 'm-a', effort: null, cwd: '/work',
    status: 'running', activity: 'working', tokens: 10, error: '', stalls: 1, recovering: false,
    command: null, commandSince: null, startedAt: 1000, endedAt: null,
  }
  const w = world(on, { [FILE]: JSON.stringify({ owner: 'previous-copy', runs: [run], reports: [] }) })
  w.setResults({ OLD: { threadId: 'OLD', name: 'older', model: 'm-b', threadStatus: 'notLoaded', turnId: 'X', status: 'completed', error: '', answer: 'PONG' } })
  await $.session.start(start)
  await settle(clock)
  const child = w.children[0]!
  expect(child.argv).toContain('attach')
  expect(child.argv).toContain('--stalls=1')
  expect(child.argv.at(-1)).toBe('T4')
  expect(JSON.parse(w.files[FILE]!).owner).not.toBe('previous-copy')
  w.event(child, { type: 'thread', id: 'T4' })
  w.end(child, 'FINISHED', 'completed', 'T4')
  await settle(clock, 1500)
  expect(w.submitted.at(-1)).toContain('Codex agent "Old run" completed')
  const old = out(await $.tool.call({ tool: TOOL, result: 'OLD' } as never))
  expect(old).toContain('PONG')
  expect(old).toContain('read from Codex')
})

test('a bridge that dies mid-turn leaves the run detached until Codex says it ended', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const call = $.tool.call({ tool: TOOL, prompt: 'p', name: 'Fragile' } as never)
  await settle(clock)
  const child = w.children[0]!
  w.event(child, { type: 'thread', id: 'T5' })
  await call
  w.end(child, null)
  await settle(clock, 1500)
  expect(JSON.parse(w.files[FILE]!).runs[0].status).toBe('detached')
  w.setResults({ T5: { threadId: 'T5', threadStatus: 'active', status: 'inProgress', answer: '' } })
  await settle(clock, 60_000)
  expect(w.submitted.length).toBe(0)
  w.setResults({ T5: { threadId: 'T5', threadStatus: 'idle', status: 'completed', answer: 'LATE' } })
  await settle(clock, 60_000)
  expect(w.submitted.at(-1)).toContain('Codex agent "Fragile" completed')
  const report = out(await $.tool.call({ tool: TOOL, result: 'T5' } as never))
  expect(report).toContain('LATE')
})

test('allowedModels filters the offered models and refuses others', { options: { allowedModels: 'm-b', stallAfter: '30s' } }, async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on)
  await $.session.start(start)
  await settle(clock)
  const denied = out(await $.tool.call({ tool: TOOL, prompt: 'p', model: 'm-a' } as never))
  expect(denied).toContain('not allowed')
  const call = $.tool.call({ tool: TOOL, prompt: 'p', name: 'Pick' } as never)
  await settle(clock)
  const child = w.children[0]!
  expect(child.argv).toContain('--model=m-b')
  expect(child.argv).toContain('--stall-after=30')
  w.event(child, { type: 'thread', id: 'T6' })
  await call
  const spec = w.registered.at(-1) as { inputSchema: { properties: { model: { enum: string[] } } }; description: string }
  expect(w.registered.length).toBe(2)
  expect(spec.inputSchema.properties.model.enum).toEqual(['m-b'])
  expect(spec.description).toContain('silent for 30s')
})
