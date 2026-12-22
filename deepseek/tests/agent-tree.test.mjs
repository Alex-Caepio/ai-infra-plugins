import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgentTree } from '../graph-ui/agent-tree.mjs'

const task = { session_id: 'main', turn_seq: 42, turn_number: 1 }
const project = { root: '/work/repo', id: 'a0b1c2d3e4f56789' }
const other = { root: '/work/other', id: 'b0b1c2d3e4f56789' }
const signal = new AbortController().signal
const child = (id, parentSessionId = 'main') => ({ id, runId: 'run-' + id, parentSessionId, provider: 'spawn', local: true })

async function harness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'graph-tree-'))
  const sessions = new Map(), hooks = new Map(), changes = [], warnings = [], outcomes = [], settled = []
  const tasks = new Map([['main', { project: Promise.resolve(project), turnSeq: 42 }]])
  const ctx = {
    logger: { warn() { warnings.push(true) } },
    on(name, fn, options) {
      assert.equal(options.global, true)
      hooks.set(name, fn)
      return () => hooks.delete(name)
    },
    sessionQuery: {
      async observeSession(id) {
        const events = sessions.get(id)
        if (!events) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return { cursor: events.length - 1, header: { cwd: project.root, id }, inheritedEventCount: events.inherited ?? 0,
          data: { async readEvents(lo, hi) { return events.slice(lo, hi) } }, [Symbol.dispose]() {} }
      },
    },
  }
  const mount = () => createAgentTree(ctx, { directory, projectFor: id => tasks.get(id),
    journal: { async read() { return outcomes } }, changed: id => changes.push(id), settled: key => settled.push(key) })
  let tree = mount()
  t.after(async () => {
    await tree.dispose()
    await rm(directory, { recursive: true, force: true })
    assert.equal(hooks.size, 0)
    assert.equal(warnings.length, 0)
  })
  function append(id, type, data = {}, root = project) {
    if (!sessions.has(id)) sessions.set(id, [])
    const list = sessions.get(id)
    const row = { seq: list.length, type, time: 100 + list.length, data: { turn: 1, step: 1, ...data } }
    if (type === 'turn/start') tasks.set(id, { turnSeq: row.seq, project: Promise.resolve(root) })
    if (type === 'turn/end') tasks.delete(id)
    list.push(row)
    tree.observe(id, row)
  }
  const exec = (id, callId, next, options) => hooks.get('tools/execute')({ agent: { id }, callId, name: 'subagent', arguments: { secret: true }, ...options }, next)
  const start = info => hooks.get('subagent/start')(info)
  const end = (info, stopReason = 'completed') => hooks.get('subagent/end')({ ...info, stopReason, lastAssistantMessage: [{ text: 'secret' }] })
  const launch = (info, callId) => exec(info.parentSessionId, callId, () => start(info))
  const read = steps => tree.read(project, task, signal, steps)
  return { hooks, sessions, changes, outcomes, settled, append, exec, start, end, launch, read, tasks, directory,
    get tree() { return tree }, async remount() { await tree.dispose(); tree = mount() } }
}

test('parallel launches bind actual calls, independent child turns and their nested runs across parent completion', async t => {
  const h = await harness(t)
  const a = child('a'), b = child('b'), nested = child('c', 'a')
  const first = Promise.withResolvers()
  const later = h.exec('main', 'first', async () => { await first.promise; h.start(a) })
  await h.launch(b, 'second')
  first.resolve()
  await later
  h.append('main', 'turn/end') // Parent turn can be gone before the first child turn.
  h.end({ ...b, runId: a.runId }, 'error')
  h.append('a', 'turn/start')
  h.append('a', 'step/start')
  h.append('a', 'assistant/message', { usage: { inputTokens: 7 }, content: 'secret' })
  h.append('a', 'tool/call', { callId: 'inner', name: 'subagent_fork', arguments: 'secret' })
  await h.launch(nested, 'inner')
  h.append('a', 'tool/result', { message: { source: { callId: 'inner' } } })
  h.append('a', 'turn/end', { reason: { kind: 'completed' } })
  h.append('b', 'turn/start')
  h.append('b', 'turn/end', { reason: { kind: 'error' } })
  h.end(b, 'error')
  h.append('c', 'turn/start')
  h.append('c', 'step/start')
  const live = await h.read()
  assert.equal(live.count, 3)
  assert.equal(live.running, true)
  assert.equal(live.partial, false)
  assert.ok(h.changes.includes('main') && h.changes.includes('a'))
  const branch = live.runs.find(r => r.callId === 'first')
  assert.equal(branch.sessionId, 'a')
  assert.equal(branch.status, 'running')
  assert.equal(branch.turns[0].stats.inputTokens, 7)
  assert.equal(branch.children[0].callId, 'inner')
  assert.equal(branch.children[0].turns[0].steps[0].status, 'running')
  assert.equal(live.runs.find(r => r.callId === 'second').status, 'error')
  h.append('a', 'turn/start', { turn: 2 })
  h.append('a', 'step/start', { turn: 2 })
  h.append('a', 'assistant/message', { turn: 2 })
  h.append('a', 'tool/call', { callId: 'test', name: 'bash', turn: 2 })
  h.append('a', 'tool/result', { turn: 2, message: { source: { callId: 'test' } } })
  h.append('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  h.outcomes.push({ kind: 'outcome', sessionId: 'a', turnSeq: 6, at: 110, callId: 'test', status: 'ok', testRunner: 'node', exitCode: 0 })
  h.end(a)
  assert.equal((await h.read()).running, true)
  assert.deepEqual(h.settled, [])
  h.append('c', 'assistant/message')
  h.append('c', 'turn/end', { reason: { kind: 'aborted' } })
  h.end(nested, 'aborted')
  const report = await h.read()
  assert.equal(report.running, false)
  assert.deepEqual(h.settled, [{ project, sessionId: 'a', turnSeq: 0 }, { project, sessionId: 'main', turnSeq: 42 }])
  const completed = report.runs.find(r => r.sessionId === 'a')
  assert.equal(completed.turns.length, 2)
  assert.equal(completed.turns[1].steps.at(-1).testRunner, 'node')
  assert.equal(completed.children[0].status, 'aborted')
  assert.doesNotMatch(JSON.stringify(report), /secret/)
  await h.remount()
  assert.deepEqual(await h.read(), report)
  const path = join(h.directory, project.id + '.sqlite')
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.doesNotMatch((await readFile(path)).toString(), /secret/)
})

test('simultaneous sibling completions finalize their parent once, after all writes', async t => {
  const h = await harness(t)
  const a = child('a'), b = child('b')
  await Promise.all([h.launch(a, 'first'), h.launch(b, 'second')])
  h.end(a); h.end(b); h.end(a)
  const tree = await h.read()
  assert.equal(tree.running, false)
  assert.deepEqual(h.settled, [{ project, sessionId: 'main', turnSeq: 42 }])
})

test('resuming a child starts a new epoch, unrelated or ambiguous calls cannot inherit its launch link', async t => {
  const h = await harness(t)
  const a = child('a')
  h.start(a)
  await h.exec('other', 'wrong', () => h.start(a))
  await h.exec('main', 'remote', () => h.start(a), { host: { name: 'remote' } })
  const stale = Promise.withResolvers()
  let late
  await h.exec('main', 'late', () => { late = stale.promise.then(() => h.start(a)) })
  stale.resolve()
  await late
  assert.equal((await h.read()).count, 0)
  await h.launch(a, 'first')
  h.append('main', 'subagent/catalog', { version: 3, childId: 'a', name: 'reviewer', label: 'secret' })
  h.append('a', 'turn/start')
  h.append('a', 'turn/end', { reason: { kind: 'completed' } })
  h.end(a)
  const resume = { ...a, runId: 'another' }
  await h.exec('main', 'next', () => h.start(resume), { name: 'send_message' })
  h.append('a', 'turn/start', { turn: 2 })
  h.end(a, 'error')
  const tree = await h.read([{ callId: 'first' }, { callId: 'next' }, { callId: 'next' }])
  assert.equal(tree.count, 2)
  assert.deepEqual(tree.runs.map(r => r.name), ['reviewer', 'reviewer'])
  assert.doesNotMatch(JSON.stringify(tree), /secret/)
  assert.deepEqual(tree.runs.map(r => [r.callId, r.status, r.turns.map(t => t.turnNumber)]),
    [['first', 'completed', [1]], [null, 'running', [2]]])
  assert.ok(tree.partial)
  await h.remount()
  const interrupted = await h.read()
  assert.equal(interrupted.runs[1].status, 'unknown')
  assert.equal(interrupted.runs[1].endedAt, null)
  assert.equal(interrupted.running, false)
  assert.equal(interrupted.partial, true)
  assert.equal((await h.tree.read(other, task, signal)).count, 0)
  assert.equal((await h.tree.read(project, { ...task, turn_seq: 43 }, signal)).count, 0)
  await assert.rejects(h.tree.read(project, task, AbortSignal.abort()), { name: 'AbortError' })
})

test('profile cleanup keeps a whole tree while a descendant has no terminal event', async t => {
  const h = await harness(t)
  const a = child('a'), nested = child('c', 'a')
  await h.launch(a, 'first')
  h.append('a', 'turn/start')
  h.append('a', 'step/start')
  h.append('a', 'assistant/message')
  h.append('a', 'tool/call', { callId: 'inner', name: 'subagent' })
  await h.launch(nested, 'inner')
  h.append('a', 'tool/result', { message: { source: { callId: 'inner' } } })
  h.append('a', 'turn/end', { reason: { kind: 'completed' } })
  h.end(a)
  assert.equal(await h.tree.prune(project.id, Date.now() + 10), 0)
  assert.equal((await h.read()).count, 2)
  h.end(nested)
  assert.equal(await h.tree.prune(other.id, Date.now() + 10), 0)
  assert.equal(await h.tree.prune(project.id, 0), 0)
  assert.equal(await h.tree.prune(project.id, Date.now() + 10), 2)
  assert.equal((await h.read()).count, 0)
})

test('external executors, unrelated workspaces, inherited fork turns and unavailable logs are never inspected as local work', async t => {
  const h = await harness(t)
  const external = { ...child('peer'), local: false }
  await h.launch(external, 'external')
  h.append('peer', 'turn/start')
  h.end(external)
  for (const id of ['elsewhere', 'fork', 'gone']) {
    const info = child(id)
    await h.launch(info, id)
    h.append(id, 'turn/start', {}, id === 'elsewhere' ? other : project)
    h.append(id, 'step/start')
    h.append(id, 'assistant/message')
    h.append(id, 'turn/end')
    h.end(info)
  }
  h.sessions.get('fork').inherited = 4
  h.sessions.delete('gone')
  const tree = await h.read()
  assert.equal(tree.count, 4)
  assert.equal(tree.partial, true)
  assert.equal(tree.runs[0].local, false)
  assert.deepEqual(tree.runs.map(run => run.turns.length), [0, 0, 1, 1])
  assert.ok(tree.runs.every(run => run.turns.every(turn => !turn.available && !turn.steps.length)))
})

test('native Review Mode launch is attached to the originating task without inventing a tool call', async t => {
  const h=await harness(t), info=child('reviewer')
  await h.tree.launchReviewer({project,parentSessionId:'main',turnSeq:42,childId:'reviewer'},()=>h.start(info))
  h.append('reviewer','turn/start')
  h.append('reviewer','tool/call',{callId:'review-report',name:'graph_review_finding'})
  h.append('reviewer','tool/result',{message:{source:{callId:'review-report'}}})
  let tree=await h.read([])
  assert.equal(tree.count,1)
  assert.equal(tree.runs[0].origin,'review')
  assert.equal(tree.runs[0].callId,null)
  assert.equal(tree.running,true)
  h.append('reviewer','turn/end',{reason:{kind:'completed'}})
  h.end(info)
  await h.remount()
  tree=await h.read([])
  assert.equal(tree.runs[0].status,'completed')
  assert.equal(tree.runs[0].turns[0].steps.find(step=>step.callId==='review-report')?.name,'graph_review_finding')
})
