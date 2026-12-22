import assert from 'node:assert/strict'
import test from 'node:test'
import { readAgentSteps } from '../graph-ui/agent-steps.mjs'

const root = '/project', epoch = 1_800_000_000_000
function session(cwd = root) {
  const events = [], controller = new AbortController()
  const record = (type, data) => events.push({ seq: events.length, type, data, time: epoch + events.length * 100 })
  const state = { disposed: 0, events, record, controller }
  const ctx = { sessionQuery: { async observeSession(id) {
    return {
      header: { cwd, id }, cursor: state.cursor ?? events.length - 1, inheritedEventCount: state.inherited,
      data: { async readEvents(from, to) {
        state.onRead?.(from, to)
        return events.slice(from, to)
      } },
      [Symbol.dispose]() { state.disposed++ },
    }
  } } }
  const step = (type, data = {}) => record(type, { turn: 1, step: 1, ...data })
  const call = (callId, name, args) => step('tool/call', { name, callId, arguments: JSON.stringify(args) })
  const result = (callId, meta, error) => step('tool/result', {
    message: { source: { callId }, isError: !!error, content: [{ type: 'text', text: 'secret output' }] }, meta, error,
  })
  const read = (task = {}, verified) => readAgentSteps(ctx, { session_id: 's1', turn_seq: 0, turn_number: 1, ...task }, root, controller.signal, verified)
  return Object.assign(state, { step, call, result, read })
}

test('model, parallel calls, nested dispatches and delegation use durable IDs without disclosing contents', async () => {
  const log = session()
  const { record, step, call, result } = log
  record('turn/start', { turn: 1 })
  step('step/start')
  record('user/message', { text: 'secret prompt' })
  step('assistant/attempt', { stream: [{ texts: ['secret reasoning'] }] })
  step('llm/retry', { failure: { message: 'secret failure' } })
  step('llm/retry-started')
  step('assistant/message', { message: { source: { model: 'deepseek/example', replayState: 'secret' }, content: ['secret'] },
    usage: { inputTokens: 0, outputTokens: 35, other: 'secret' } })
  call('a', 'read', { file_path: '/project/lib.js' })
  call('b', 'mcp__ai-infra-mod__graph', { query: 'secret' })
  result('b', { path: '/project/secret' })
  result('a', { path: '/project/lib.js', text: 'secret' })
  call('c', 'programmatic_tool_call', { code: 'secret' })
  const nested = { subCallId: 'c:ptc:1', parentCallId: 'c', rootCallId: 'c', name: 'write', arguments: { content: 'secret' } }
  record('tool/ptc-dispatch-start', nested)
  record('tool/ptc-dispatch', { ...nested, isError: false, content: ['secret'], meta: { diffs: [
    { path: '/project/src/a.js', oldText: 'secret old', newText: 'secret new' },
    { path: '/outside/secret', oldText: 'old', newText: 'new' },
  ] } })
  result('c')
  call('d', 'subagent', { prompt: 'secret' })
  result('d', { kind: 'activation', name: 'secret' })
  step('step/end')
  record('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const trace = await log.read()
  assert.equal(trace.available, true)
  assert.equal(trace.partial, false)
  assert.equal(trace.turnStatus, 'completed')
  assert.equal(trace.startedAt, epoch)
  assert.equal(trace.endedAt, epoch + 1800)
  assert.deepEqual(trace.steps.map(row => row.kind), ['model', 'tool', 'tool', 'tool', 'tool', 'subagent'])
  const [model, read, mcp, parent, write, delegation] = trace.steps
  assert.deepEqual(model, { id: 'model:1', seq: 1, startedAt: epoch + 100, endedAt: epoch + 600,
    status: 'ok', kind: 'model', modelStep: 1, name: 'deepseek/example', retryCount: 1, inputTokens: 0, outputTokens: 35 })
  assert.deepEqual(read.files, ['lib.js'])
  assert.equal(read.endedAt, epoch + 1000)
  assert.equal(mcp.name, 'mcp__ai-infra-mod__graph')
  assert.equal(mcp.endedAt, epoch + 900)
  for (const row of [read, mcp, parent, delegation]) assert.equal(row.parentId, model.id)
  assert.equal(write.parentId, parent.id)
  assert.equal(write.callId, nested.subCallId)
  assert.deepEqual(write.diffs, [{ path: 'src/a.js', evidence: 'recorded-diff' }])
  assert.doesNotMatch(JSON.stringify(trace), /secret|\/project|outside/)
  assert.equal(log.disposed, 1)
})

test('running calls stay open at the observation cursor and keep their IDs through completion', async () => {
  const log = session()
  log.record('turn/start', { turn: 1 })
  log.step('step/start')
  log.step('assistant/message')
  log.call('edit', 'edit', { file_path: 'src/a.js', old_string: 'secret' })
  log.cursor = 3
  log.result('edit')
  log.record('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const live = await log.read()
  assert.equal(live.partial, false)
  assert.equal(live.endedAt, null)
  assert.equal(live.steps[1].status, 'running')
  assert.equal(live.steps[1].endedAt, null)
  log.cursor = 5
  const end = await log.read()
  assert.equal(end.steps[1].id, live.steps[1].id)
  assert.equal(end.steps[1].status, 'ok')
  assert.deepEqual(end.steps[1].diffs, [{ path: 'src/a.js', evidence: 'declared-file' }])
  assert.doesNotMatch(JSON.stringify([live, end]), /secret/)
})

test('failed and repaired calls have distinct outcomes, without invented exit codes or measurements', async () => {
  const { record, step, call, result, read } = session()
  record('turn/start', { turn: 1 })
  step('step/start')
  step('assistant/message', { usage: { inputTokens: -1, outputTokens: 'unknown' } })
  for (const code of ['HOOK_DENIED', 'APPROVAL_REJECTED', 'ABORTED', 'UNKNOWN_TOOL', 'TOOL_OUTCOME_UNKNOWN']) {
    call(code, 'write', { file_path: 'secret' })
    result(code, { path: 'secret' }, { code, reason: 'secret' })
  }
  call('shell', 'bash', { command: 'secret' })
  result('shell', { cwd: root })
  call('shell2', 'bash')
  result('shell2', { exitCode: 2 })
  record('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  const trace = await read()
  assert.equal(trace.partial, true)
  assert.equal(trace.turnStatus, 'interrupted')
  assert.deepEqual(trace.steps.map(row => row.status), ['ok', 'denied', 'denied', 'cancelled', 'error', 'unknown', 'ok', 'error'])
  assert.equal(trace.steps[5].endedAt, null)
  assert.equal(trace.steps[6].exitCode, undefined)
  assert.equal(trace.steps[7].exitCode, 2)
  assert.doesNotMatch(JSON.stringify(trace), /secret|inputTokens|outputTokens/)
})

test('failed model attempts and interrupted messages retain their real settlement time', async () => {
  for (const interrupted of [false, true]) {
    const { record, step, read } = session()
    record('turn/start', { turn: 1 })
    step('step/start')
    record('request/context', { model: 'model-id' })
    if (interrupted) step('assistant/message', { interrupted: true })
    else step('assistant/attempt')
    step('step/end')
    record('turn/end', { turn: 1, reason: { kind: interrupted ? 'aborted' : 'error' } })
    const trace = await read()
    assert.equal(trace.steps[0].name, 'model-id')
    assert.equal(trace.steps[0].endedAt, epoch + 300)
    assert.equal(trace.steps[0].status, interrupted ? 'cancelled' : 'error')
  }
})

test('only the exact local turn is visible, including across page boundaries and host changes', async () => {
  const log = session('/other')
  log.record('turn/start', { turn: 1 })
  log.call('secret-1', 'read')
  log.record('workspace-root/change', { cwd: root, host: { id: 'remote' } })
  log.record('turn/start', { turn: 1 })
  log.call('secret-2', 'read')
  log.record('workspace-root/change', { cwd: root })
  for (let i = 0; i < 135; i++) log.record('user/message', { text: 'secret' })
  const turn_seq = log.events.length
  log.record('turn/start', { turn: 1 })
  log.step('step/start')
  log.step('assistant/message')
  for (let i = 0; i < 130; i++) log.record('user/message', { text: 'secret' })
  log.call('mine', 'read')
  log.result('mine', { path: '/other/secret' })
  log.record('workspace-root/change', { cwd: '/other' })
  log.call('secret-3', 'read')
  log.record('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal((await log.read()).available, false)
  assert.equal((await log.read({ turn_seq: 3 })).available, false)
  assert.equal((await log.read({ turn_seq, turn_number: 2 })).available, false)
  assert.equal((await log.read({ turn_seq: turn_seq + 1 })).available, false)
  const trace = await log.read({ turn_seq })
  assert.equal(trace.partial, true)
  assert.equal(trace.steps.length, 2)
  assert.equal(trace.steps[1].callId, 'mine')
  assert.doesNotMatch(JSON.stringify(trace), /secret|other|completed/)
  assert.equal(log.disposed, 5)
  log.onRead = from => assert.ok(from >= turn_seq, 'a preverified turn never scans earlier events')
  assert.deepEqual(await log.read({ turn_seq }, true), trace)
  assert.equal((await log.read({ turn_seq, turn_number: 2 }, true)).available, false)
})

test('missing sessions are unavailable and an aborted observation always releases its lease', async () => {
  const ctx = { sessionQuery: { async observeSession() {
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } } }
  const log = session()
  const task = { session_id: 's1', turn_number: 1, turn_seq: 0 }
  assert.deepEqual(await readAgentSteps(ctx, task, root, log.controller.signal), { available: false, partial: true, steps: [] })
  log.record('turn/start', { turn: 1 })
  log.onRead = () => log.controller.abort()
  await assert.rejects(log.read(), { name: 'AbortError' })
  assert.equal(log.disposed, 1)
})

test('a fork never claims its inherited tool calls or a subsequent turn', async () => {
  const log = session()
  log.record('turn/start', { turn: 1 })
  log.call('inherited', 'read')
  log.record('turn/end', { turn: 1, reason: { kind: 'forked' } })
  log.inherited = log.events.length
  log.record('turn/start', { turn: 2 })
  log.record('turn/end', { turn: 2, reason: { kind: 'blocked' } })
  log.record('turn/start', { turn: 3 })
  log.step('step/start', { turn: 3 })
  assert.equal((await log.read({}, true)).available, false)
  const trace = await log.read({ turn_seq: log.inherited, turn_number: 2 })
  assert.equal(trace.turnStatus, 'blocked')
  assert.deepEqual(trace.steps, [])
})
