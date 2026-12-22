import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateGraph } from '../graph-ui/graph-eval.mjs'
import { associateTrajectory } from '../graph-ui/trajectory-replay.js'

const link = (source, target, relation = 'imports', count = 1) => ({ source, target, relation, count })
const graph = links => ({ files: [...new Set(links.flatMap(({ source, target }) => [source, target]))], links })
const sessionId = 'agent-a'
const check = (before, after, options) => evaluateGraph({
  before: graph(before), after: graph(after), complete: true, sessionId, ...options,
})
const baseline = [link('a.ts', 'b.ts'), link('b.ts', 'c.ts', 'uses')]
const cyclic = [...baseline, link('c.ts', 'a.ts', 'calls')]
const addition = (id, path = 'c.ts', target = 'a.ts') => ({
  id, at: '2026-01-01T10:00:02Z',
  dependency_changes: { sites: [{ change: 'added', relation: 'calls', source_file: path, target_file: target }] },
})

test('new cyclic dependency links to its source mutation even among unrelated actions in one batch', () => {
  const task = { started_at: '2026-01-01T10:00:00Z' }
  const batches = [addition(42)]
  const observations = ['a.ts', 'c.ts'].map(path => ({
    path, sessionId, tool: 'edit', at: Date.parse(task.started_at) + 10, callId: path, rootCallId: 'parent-' + path,
  }))
  const associations = associateTrajectory(batches, { observations }, task)
  const result = check(baseline, [...cyclic, link('c.ts', 'd.ts')], { batches, associations })
  assert.equal(result.status, 'fail')
  assert.deepEqual(result.evidence, [{ path: 'c.ts', target: 'a.ts', batchId: 42, callId: 'parent-c.ts' }])
})

test('a cycle is still a graph finding when the agent or edit is uncertain', () => {
  const batches = [addition(12)]
  const edit = { sessionId, callId: 'edit', paths: ['c.ts'], evidence: 'recorded-diff' }
  const evidence = (actions, updates = batches) => check(baseline, cyclic, {
    batches: updates, associations: new Map([[12, actions]]),
  }).evidence
  for (const actions of [
    [{ ...edit, sessionId: 'another-agent' }], [{ ...edit, evidence: 'timing-only' }],
    [{ ...edit, evidence: 'declared-file' }], [{ ...edit, paths: ['a.ts'] }], [edit, { ...edit, callId: 'edit-2' }],
  ]) assert.deepEqual(evidence(actions), [{ path: 'c.ts', target: 'a.ts', batchId: 12 }])
  assert.equal(evidence([edit])[0].callId, edit.callId)
  assert.deepEqual(evidence([edit], [addition(12), addition(14)]), [{ path: 'c.ts', target: 'a.ts' }])
  assert.deepEqual(evidence([edit], [addition(12, 'a.ts', 'c.ts')]), [{ path: 'c.ts', target: 'a.ts' }])
})

test('prior cycles, added references on an existing pair, structure, data coupling and self-references are harmless', () => {
  const result = check(cyclic, [...cyclic, link('a.ts', 'b.ts', 'calls', 4), link('a.ts', 'a.ts'),
    link('c.ts', 'd.ts'), link('d.ts', 'a.ts', 'reads_table'), link('d.ts', 'a.ts', 'contains')], { batches: [addition(1)] })
  assert.equal(result.status, 'pass')
  assert.deepEqual(result.evidence, [])
  assert.equal(check(cyclic, baseline).status, 'pass')
  assert.equal(check([], []).status, 'pass')
})

test('multiple references collapse into one new directed pair even inside a previously cyclic component', () => {
  const result = check(cyclic, [...cyclic, link('b.ts', 'a.ts', 'reads'), link('b.ts', 'a.ts', 'writes', 7)])
  assert.equal(result.status, 'fail')
  assert.deepEqual(result.evidence, [{ path: 'b.ts', target: 'a.ts' }])
})

test('unavailable or incomplete graph history cannot pass or fail an eval', () => {
  for (const options of [{ complete: false }, { before: null }, { after: {} }, { after: { files: [], links: cyclic } },
    { after: graph([link('a', 'b', 'calls', 0)]) }]) {
    const result = check(baseline, cyclic, options)
    assert.equal(result.status, 'unknown')
    assert.deepEqual(result.evidence, [])
  }
})

test('deep chains avoid recursion and all new cyclic pairs are counted with bounded evidence', () => {
  const chain = Array.from({ length: 20_000 }, (_, i) => link('f' + i, 'f' + (i + 1)))
  assert.equal(check([], chain).status, 'pass')
  const result = check([], [...chain, link('f20000', 'f0', 'implements')])
  assert.equal(result.status, 'fail')
  assert.match(result.summary, /^20001 /)
  assert.equal(result.evidence.length, 8)
})
