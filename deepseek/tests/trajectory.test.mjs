import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { createTrajectoryJournal, readTrajectoryActions, locateTrajectoryCall } from '../graph-ui/trajectory.mjs'
import { associateTrajectory, findTrajectorySteps, preferredTrajectoryStep } from '../graph-ui/trajectory-replay.js'
import { trajectoryGraphFocus, preferredScope } from '../graph-ui/task-history.js'

const signal = new AbortController().signal
const root = '/project', base = 1_800_000_000_000
const task = { session_id: 'session-a', turn_number: 1, turn_seq: 0, started_at: new Date(base).toISOString(), ended_at: new Date(base + 10000).toISOString() }
const batch = (id, offset, source, target = 'lib.js') => ({ id, at: new Date(base + offset).toISOString(), dependency_changes: { sites: [{ source_file: source, target_file: target }] } })

test('Trajectory exposes successful applied diffs, historical declared paths, and shell timing without raw tool arguments', async () => {
  const events = []
  function record(type, data) { events.push({ type, data, time: base + events.length * 100, seq: events.length }) }
  function call(id, name, args) { record('tool/call', { turn: 1, step: 1, callId: id, name, arguments: JSON.stringify(args) }) }
  function result(id, meta, isError = false) { record('tool/result', { turn: 1, step: 1, message: { source: { callId: id }, isError }, meta }) }
  record('turn/start', { turn: 1 })
  call('edit', 'edit', { file_path: 'src.js', old_string: 'secret', new_string: 'new secret' })
  result('edit', { diffs: [{ path: '/project/src.js', oldText: 'secret', newText: 'new secret' }, { path: '/outside/file.js', oldText: '', newText: 'secret' }] })
  call('create', 'write', { file_path: 'empty.js', content: '' }); result('create', { operation: 'create', path: '/project/empty.js', diffs: [] })
  call('noop', 'edit', { file_path: 'src.js' }); result('noop', { diffs: [] })
  call('failed', 'write', { file_path: 'src.js' }); result('failed', undefined, true)
  call('old', 'apply_patch', { input: '*** Update File: src.js\n*** Move to: renamed.js' }); result('old')
  call('read', 'read', { file_path: 'src.js' }); result('read')
  call('shell', 'bash', { command: 'secret command' }); result('shell')
  record('turn/end', { turn: 1 })
  const ctx = { sessionQuery: { async listEvents() { return events }, async observeSession() { return { header: { cwd: root }, cursor: events.length - 1,
    data: { async readEvents(from, to) { return events.slice(from, to) } }, [Symbol.dispose]() {} } } } }
  const actions = await readTrajectoryActions(ctx, task, root, signal)
  assert.deepEqual(actions.map(action => action.callId), ['edit', 'create', 'old', 'shell'])
  assert.deepEqual(actions[0].files, [{ path: 'src.js', evidence: 'recorded-diff' }])
  assert.deepEqual(actions[1].files, [{ path: 'empty.js', evidence: 'recorded-diff' }])
  assert.deepEqual(actions[2].files, [{ path: 'src.js', evidence: 'declared-file' }, { path: 'renamed.js', evidence: 'declared-file' }])
  assert.equal(actions[3].timingOnly, true)
  assert.doesNotMatch(JSON.stringify(actions), /secret/)
  assert.equal((await locateTrajectoryCall(ctx, 'session-a', 'edit', signal)).turnNumber, 1)
  assert.equal((await locateTrajectoryCall(ctx, 'session-a', 'read', signal)).mayMutate, false)
  assert.equal(await locateTrajectoryCall(ctx, 'session-a', 'unknown', signal), null)
})

test('Replay matches file mutations and applied diffs, keeps temporal candidates uncertain, and does not reuse an old edit', () => {
  const action = (callId, from, to, files, timingOnly = false) => ({ sessionId: task.session_id, callId, tool: timingOnly ? 'bash' : 'edit', startedAt: base + from, endedAt: base + to, files: files.map(path => ({ path, evidence: 'recorded-diff' })), timingOnly })
  const actions = [action('edit-one', 100, 550, ['src.js']), action('edit-two', 800, 900, ['other.js']), action('shell', 1500, 1700, [], true), action('unrelated', 200, 300, ['unused.js'])]
  const observations = [{ sessionId: 'session-a', callId: 'child', rootCallId: 'parent', tool: 'write', at: base + 250, path: 'lib.js', evidence: 'observed-mutation' }]
  const updates = [batch(1, 500, 'src.js'), batch(2, 1000, 'other.js'), batch(3, 1800, 'manual.js'), batch(4, 2500, 'src.js')]
  const matches = associateTrajectory(updates, { actions, observations }, task)
  assert.deepEqual(matches.get(1).map(row => [row.callId, row.evidence]), [['child', 'observed-mutation'], ['edit-one', 'recorded-diff']])
  assert.equal(matches.get(1)[0].focusCallId, 'parent')
  assert.equal(matches.get(2)[0].callId, 'edit-two')
  assert.equal(matches.get(3)[0].evidence, 'timing-only')
  assert.deepEqual(matches.get(4), [])
})

test('Observed changes survive journal recreation and exclude other projects and times', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-trajectory-'))
  try {
    const project = { root, id: 'aabbccddeeff0011' }
    const actor = { agent: { id: 'session-a' }, callId: 'call', rootCallId: 'root-call', name: 'write' }
    const journal = createTrajectoryJournal({ directory })
    await Promise.all([
      journal.recordMutation(project, actor, '/project/a.js', base + 100),
      journal.recordMutation(project, actor, '/project/b.js', base + 200),
      journal.recordMutation(project, actor, '/outside/file', base + 100),
      journal.recordMutation(project, { ...actor, name: 'read' }, '/project/file', base + 200),
      journal.recordMutation(project, actor, '/project/old.js', base - 100),
    ])
    const restored = createTrajectoryJournal({ directory })
    const records = await restored.read(project.id, task, base + 10000, signal)
    assert.deepEqual(records.map(row => row.path), ['a.js', 'b.js'])
    assert.equal(records[0].rootCallId, 'root-call')
    assert.deepEqual(await restored.read('aabbccddeeff0022', task, base + 10000, signal), [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})


test('Trajectory reverse lookup returns every matching batch, including a nested parent, preferring strongest evidence', () => {
  const updates = [batch(10, 500, 'src.js'), batch(20, 1000, 'next.js'), batch(30, 2000, 'src.js')]
  const row = (sessionId, callId, evidence, paths, focusCallId) => ({ sessionId, callId, focusCallId, tool: 'write', evidence, paths })
  const associations = new Map([
    [10, [row('session-a', 'parent', 'timing-only', [])]],
    [20, [row('session-b', 'parent', 'observed-mutation', ['next.js'])]],
    [30, [row('session-a', 'nested', 'observed-mutation', ['src.js'], 'parent')]],
  ])
  const steps = findTrajectorySteps(updates, associations, 'session-a', 'parent')
  assert.deepEqual(steps.map(step => [step.batchId, step.position]), [[10, 1], [30, 3]])
  assert.equal(preferredTrajectoryStep(steps).batchId, 30)
  assert.deepEqual(findTrajectorySteps(updates, associations, 'session-a', 'unknown'), [])
  assert.deepEqual(findTrajectorySteps(updates, associations, 'session-a', 'nested').map(step => step.batchId), [30])
})

test('selected action focuses file nodes and moved dependency sites, excluding other changes in the same batch', () => {
  const frame = { previous: { files: ['src/a.js', 'lib/b.js', 'src/other.js'] }, current: { files: ['src/a.js', 'lib/b.js', 'src/other.js', 'src/new.js'] },
    batch: { dependency_changes: { sites: [{ source_file: 'src/a.js', target_file: 'lib/b.js', change: 'moved' }, { source_file: 'src/other.js', target_file: 'lib/b.js', change: 'added' }], files_added: ['src/new.js'] } } }
  const file = trajectoryGraphFocus(frame, { paths: ['src/a.js'] }, 'src/a.js')
  assert.deepEqual([...file.nodes], ['src/a.js', 'lib/b.js'])
  assert.deepEqual([...file.edges], [JSON.stringify(['src/a.js', 'lib/b.js'])])
  assert.deepEqual([...file.movedEdges], [JSON.stringify(['src/a.js', 'lib/b.js'])])
  const added = trajectoryGraphFocus(frame, { paths: ['src/new.js'] }, 'src')
  assert.deepEqual([...added.nodes], ['src/new.js'])
  assert.equal(added.edges.size, 0)
})


test('split Replay can follow a changed file or the common directory of a multi-file action', () => {
  assert.equal(preferredScope(['src/admin/entities/User.php']), 'src/admin/entities/User.php')
  assert.equal(preferredScope(['src/admin/entities/User.php', 'src/admin/entities/Role.php']), 'src/admin/entities')
  assert.equal(preferredScope(['src/A.php', 'public/index.php']), '')
})
