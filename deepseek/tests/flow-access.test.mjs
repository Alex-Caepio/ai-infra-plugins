import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { stateAccessEditor, validStateAccess } from '../module-ui/flow-access.mjs'
import { createFlowSync } from '../module-ui/flow-sync.mjs'

const builtins = ['agent', 'loop', 'parallel', 'subgraph', 'prompt', 'condition', 'approval', 'fork', 'join']
const resources = ['start', 'end', 'model', 'tool']
const flow = {
  state_fields: [
    { name: 'history', type: 'list[str]', reducer: 'add' },
    { name: 'score', type: 'int', reducer: 'replace' },
  ],
  nodes: [...builtins, ...resources, 'python', 'router'].map(kind => ({ id: kind, kind })),
}
const valid = state_access => validStateAccess({ ...flow, state_access })
const empty = { reads: [], writes: [] }

test('State access keeps unconfigured flows and explicit empty node inputs distinct', () => {
  assert.ok(validStateAccess(flow))
  assert.ok(valid({ python: empty, agent: empty, router: empty }))
  for (const access of [null, [], {}, false, 'agent', undefined]) assert.ok(!valid(access))
  for (const rule of [null, [], {}, 'history', { reads: [] }, { writes: [] }, { ...empty, extra: true },
    { ...empty, reads: 'question' }, { ...empty, writes: { score: 1 } }]) {
    assert.ok(!valid({ agent: rule }))
  }
})

test('State access separates builtin assignments, Python updates and route inputs', () => {
  const reads = ['text', 'score', 'question', 'history']
  for (const kind of builtins) {
    assert.ok(valid({ [kind]: { reads, writes: ['score', 'history'] } }), kind)
    for (const name of ['text', 'question']) assert.ok(!valid({ [kind]: { reads, writes: [name] } }), kind)
  }
  assert.ok(valid({ python: { reads, writes: reads }, router: { reads, writes: [] } }))
  assert.ok(!valid({ router: { reads, writes: ['score'] } }))
  for (const id of [...resources, 'missing', 'constructor', '__proto__']) assert.ok(!valid({ [id]: empty }))
})

test('State access rejects stale fields, duplicates and runtime metadata on either side', () => {
  for (const names of [['missing'], ['Score'], ['score', 'score'], ['branch'], ['trace'], ['ticket_id'],
    ['visits'], ['__proto__'], [42], [null], [['score']]]) {
    for (const key of ['reads', 'writes']) assert.ok(!valid({ python: { ...empty, [key]: names } }))
  }
  const reference = { reads: ['question'], writes: ['history'] }
  assert.ok(!validStateAccess({ nodes: flow.nodes, state_access: { agent: reference } }))
})

test('State access validates without module dependencies in the offline editor', () => {
  const editor = runInNewContext([validStateAccess, stateAccessEditor, '({validStateAccess, stateAccessEditor})'].join('\n'))
  assert.equal(typeof editor.stateAccessEditor, 'function')
  assert.ok(editor.validStateAccess({ nodes: flow.nodes, state_access: { agent: { reads: ['question'], writes: [] } } }))
})

test('only Python callbacks can carry inferred State access', () => {
  const inferred = { reads: ['question'], writes: ['text'], inferred: true }
  assert.ok(valid({ python: inferred, router: { ...inferred, writes: [] } }))
  for (const id of [...builtins, ...resources]) assert.ok(!valid({ [id]: { ...empty, inferred: true } }))
  for (const flag of [false, null, 1, 'true']) assert.ok(!valid({ python: { ...inferred, inferred: flag } }))
  assert.ok(!valid({ router: inferred }))
  assert.ok(!valid({ python: { ...inferred, extra: true } }))
})

// Model one linked callback and the parser's response after switching from a
// hand-written STATE_ACCESS rule back to inferring fields from its return.
async function linkedCallback(t, transform) {
  const previous = globalThis.window
  globalThis.window = new EventTarget()
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  const sent = []
  let state, canvas = { name: 'demo', nodes: [{ id: 'clean', kind: 'python', label: 'Clean', config: { action: 'clean' } }],
    state_access: { clean: empty } }
  let disk = structuredClone(canvas)
  const sync = createFlowSync({
    signal: controller.signal, idle: () => true, read: () => canvas, valid: () => true,
    show: next => { state = next }, replace: next => { canvas = next },
    async request(action, input) {
      assert.equal(action, 'flow-sync')
      if (input.content) {
        const draft = JSON.parse(input.content)
        sent.push(structuredClone(draft))
        const updated = await transform(draft, sent.length)
        if (updated instanceof Response) return updated
        disk = updated
      }
      return Response.json({ data: { spec: disk, revision: String(sent.length), available: true, revisions: {},
        state_analysis: { clean: { function: 'clean', line: 42, partial: false } } } })
    },
  })
  await sync.connect()
  delete canvas.state_access
  sync.edited()
  return { sync, sent, get state() { return state }, get canvas() { return canvas } }
}

test('automatic fields returned by Python join the current draft without losing a concurrent edit', async t => {
  const wait = Promise.withResolvers()
  const rule = { reads: ['question'], writes: ['text'], inferred: true }
  const f = await linkedCallback(t, async (draft, count) => {
    if (count === 1) {
      await wait.promise
      draft.state_access = { clean: rule }
    }
    return draft
  })
  const saving = f.sync.flush()
  f.canvas.nodes[0].label = 'Changed'
  f.sync.edited()
  wait.resolve()
  assert.equal(await saving, true)
  assert.deepEqual(f.canvas.state_access.clean, rule)
  assert.equal(f.state.analysis.clean.line, 42)
  assert.equal(f.canvas.nodes[0].label, 'Changed')
  assert.equal(f.sent.length, 2)
  assert.deepEqual(f.sent[1], f.canvas)
  assert.equal(f.sync.unsaved, false)
})

test('inference cannot introduce a manual rule or silently change code bindings', async t => {
  const f = await linkedCallback(t, draft => ({ ...draft, state_access: { clean: empty } }))
  assert.equal(await f.sync.flush(), false)
  assert.equal(f.canvas.state_access, undefined)
  assert.ok(f.state.error)
})

test('a refused rewrite keeps the draft until undo restores the last saved selection', async t => {
  const f = await linkedCallback(t, () => Response.json({ code: 'INVALID_GRAPH_CODE', error: 'Edit in Python' }, { status: 400 }))
  assert.equal(await f.sync.flush(), false)
  assert.equal(f.state.error, 'Edit in Python')
  assert.ok(f.sync.unsaved)
  f.canvas.state_access = { clean: empty }
  f.sync.edited()
  assert.equal(await f.sync.flush(), true)
  assert.equal(f.state.error, '')
  assert.equal(f.sent.length, 1)
})
