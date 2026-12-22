import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { solutionQuality, snapshotOf } from '../graph-ui/agent-quality.mjs'
import { moduleSignals, normalizeSignal } from '../graph-ui/agent-signals.mjs'
import { createTrajectoryJournal } from '../graph-ui/trajectory.mjs'

const projectId = '1234567890abcdef'
const scenario = { id: 'connect', version: 1, revision: 'a'.repeat(40), suite: 'graph-map/2+scenarios/1',
  fingerprint: 'b'.repeat(64), status: 'pass', durationMs: 120, checks: [] }
function report() {
  const evals = ['turn', 'tools', 'denials', 'new-cycles', 'tests'].map(id => ({ id, title: id, status: 'pass', evidence: [] }))
  return { sessionId: 'owner', turnSeq: 0, projectId, suite: 'graph-map/2', startedAt: 1000, endedAt: 1120, available: true,
    steps: [], scenarios: [scenario], evals, exactTraces: [], review: {verdict:'needs-work'} }
}
test('automatic quality requires both technical validation and explicit requirements, independent of manual acceptance', () => {
  const run = report()
  assert.equal(solutionQuality(run).status, 'pass')
  assert.equal(solutionQuality({ ...run, scenarios: [] }).status, 'unknown')
  assert.equal(solutionQuality({ ...run, partial: true }).status, 'review')
  const failed = { ...scenario, status: 'fail', checks: [{status:'fail', evidence:[{stepId:'tool:1'}]}] }
  const score = solutionQuality({ ...run, scenarios: [failed], review: { verdict:'accepted' } })
  assert.equal(score.status, 'fail')
  assert.deepEqual(score.criteria.at(-1).evidence, [{stepId:'tool:1'}])
  assert.equal(score.passed, 3)
  assert.equal(score.total, 4)
  assert.equal(solutionQuality({ ...run, running: true }).status, 'pending')
  run.evals[1].status = 'fail'
  assert.equal(solutionQuality(run).status, 'review')
  run.evals[4].status = 'fail'
  assert.equal(solutionQuality(run).status, 'fail')
  assert.doesNotMatch(JSON.stringify(snapshotOf(run)), /needs-work/)
})

test('delegated calls and skill checks cannot silently pass when their evidence is missing or negative', () => {
  const run = report()
  run.steps.push({ id: 'subagent:1', kind: 'subagent', status: 'ok', callId: 'child' })
  assert.equal(solutionQuality(run).status, 'unknown')
  run.tree = { count: 1, running: true, runs: [{callId: 'child', status:'running', children: [], turns:[]}] }
  assert.equal(solutionQuality(run).status, 'pending')
  run.tree.running = false
  Object.assign(run.tree.runs[0], {status:'refusal', endedAt:1100})
  assert.equal(solutionQuality(run).status, 'review')
  run.tree.runs[0].status = 'completed'
  run.tree.runs[0].turns = [{ status:'completed', partial:false, steps:[] }]
  assert.equal(solutionQuality(run).status, 'pass')
  run.steps.push({ id:'tool:2', signals: [{module:'skillcache', check:'skillcache_gate1', status:'fail'}] })
  assert.equal(solutionQuality(run).status, 'fail')
})

test('tool adapters extract only typed module facts, including MCP with JSON text results', () => {
  const facts = (tool, data) => moduleSignals({ name:'mcp__ai-infra-mod__' + tool }, { value:{ structuredContent:data } })
  const knowledge = facts('memory_retrieve', { capsule:{ selected:[{id:'doc-1', text:'private'}, {id:'doc-1'}, {id:'../secret'}] } })
  assert.deepEqual(knowledge, [{ module:'context-graph', status:'retrieved', sourceVersion:'mcp-v1', ids:['doc-1'] }])
  const guard = facts('guardrails_check_command', {allowed:false, category:'file-rule', command:'private'})
  assert.equal(guard[0].ruleId, 'file-rule')
  assert.equal(guard[0].status, 'deny')
  const skill = facts('skill_validate', { skills:[{name:'coding', valid:true, version:3, path:'private'}] })
  assert.equal(skill[0].skillVersion, '3')
  assert.equal(skill[0].status, 'pass')
  const cache = moduleSignals({name:'mcp__skillcache__skillcache_gate1'}, { value:{ content:[
    {type:'text', text:JSON.stringify({capsule_id:'unit',passed:false,details:'private'})},
  ] } })
  assert.equal(cache[0].status, 'fail')
  assert.doesNotMatch(JSON.stringify([guard, skill, cache]), /private/)
  assert.equal(normalizeSignal({module:'agent-guardrails',status:'warn',ruleId:'one'}), undefined)
  assert.deepEqual(moduleSignals({host:'external',name:'mcp__skillcache__skillcache_gate1'}, {value:{structuredContent:{passed:true}}}), [])
  assert.deepEqual(facts('unrecognized', {allowed:true}), [])
})

test('v1 migration is idempotent and cursor reads, snapshots, retention and comparisons are isolated', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-sql-'))
  let journal = createTrajectoryJournal({ directory })
  t.after(async () => { await journal.dispose(); await rm(directory, { recursive:true, force:true }) })
  const other = '9876543210abcdef', task = { session_id:'owner', turn_seq:0, started_at:new Date(1000).toISOString() }
  const signal = new AbortController().signal
  const mutation = { sessionId:'owner', at:1010, path:'a.js', callId:'edit', evidence:'observed-mutation' }
  await writeFile(join(directory, projectId + '.jsonl'), JSON.stringify(mutation) + '\nbad line\n')
  await journal.recordOutcome(projectId, 'owner', 0, 'test', 1020, { status:'ok', testRunner:'node', exitCode:0 })
  const [record] = await journal.read(projectId, task, 1100, signal)
  assert.equal(record.path, 'a.js')
  assert.ok(record.cursor)
  assert.deepEqual((await journal.read(projectId, task, 1100, signal, { includeOutcomes:true, after:record.cursor })).map(row => row.kind), ['outcome'])
  assert.equal((await stat(join(directory, projectId + '.sqlite'))).mode & 0o777, 0o600)
  await journal.capture(projectId, task, { revision:'initial' })
  await journal.capture(projectId, task, { revision:'changed' })
  assert.equal((await journal.captured(projectId, task)).revision, 'initial')
  const original = snapshotOf(report())
  const snapshot = await journal.snapshot(projectId, task, original)
  await journal.snapshot(other, task, original)
  await journal.snapshot(projectId, task, {...original, scenarios:[{...scenario,status:'fail'}]})
  assert.equal((await journal.comparable(projectId, [scenario]))[0].status, 'fail')
  assert.deepEqual(await journal.snapshot(projectId, task, original), snapshot)
  assert.equal((await journal.comparable(projectId, [scenario]))[0].status, 'pass')
  assert.equal((await journal.history(projectId, task)).length, 2)
  assert.equal(await journal.history(projectId, {...task,turn_seq:1}, snapshot.digest), undefined)
  assert.deepEqual(await journal.comparable(projectId, [{...scenario, suite:'another'}]), [])
  assert.deepEqual(await journal.comparable(projectId, [{...scenario, comparable:false}]), [])
  await journal.dispose()
  journal = createTrajectoryJournal({ directory })
  assert.equal((await journal.read(projectId, task, 1100, signal)).length, 1)
  assert.equal((await journal.latest(projectId, task)).scenarios[0].status, 'pass')
  assert.deepEqual(await journal.prune(projectId, 1200), { events:2, captures:1, snapshots:2 })
  assert.equal(await journal.snapshot(projectId, task, original), null)
  assert.deepEqual(await journal.history(projectId, task), [])
  assert.deepEqual(await journal.comparable(projectId, [scenario]), [])
  assert.equal((await journal.history(other, task)).length, 1)
  await assert.rejects(journal.prune(projectId, Date.now()+1000), /cutoff/)
})
