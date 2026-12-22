import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { aggregateScenarios, captureScenarios, evaluateScenarios, scenarioPromptHash } from '../graph-ui/agent-scenarios.mjs'

const execute = promisify(execFile)
const cli = join(import.meta.dirname, '../graph-ui/run-scenario.mjs')
const prompt = 'Private task text with more than fifty characters to distinguish it from the preview.'
const hash = text => scenarioPromptHash([{ type: 'text', text }])
const edge = { source: 'src/app.js', target: 'src/lib.js', relation: 'imports' }
const blocked = { source: edge.target, target: edge.source }
const template = { id: 'api', version: 3, prompt, tests: ['node'], noNewCycles: true,
  expectedLinks: [edge], forbiddenLinks: [blocked], budgets: { durationMs: 2000, tokens: 150, tools: 2 } }

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'graph-scenario-')), root = join(dir, 'project')
  const path = join(root, '.graph-map/scenarios.json')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(root, '.graph-map'), { recursive: true })
  const git = (...args) => execute('git', args, { cwd: root, env: { PATH: process.env.PATH, HOME: dir } })
  await git('init', '-q')
  await writeFile(join(root, 'a.js'), 'export function a(){}')
  await git('add', 'a.js')
  await git('-c', 'user.email=test@local', '-c', 'user.name=Test', 'commit', '-qm', 'initial')
  const revision = (await git('rev-parse', 'HEAD')).stdout.trim()
  const scenario = { ...template, revision }
  const write = (...scenarios) => writeFile(path, JSON.stringify({ version: 1, scenarios }))
  return { dir, root, path, scenario, write }
}

test('capture binds the initial commit, full first prompt and definition without persisting plaintext', async t => {
  const { root, scenario, write } = await fixture(t)
  assert.deepEqual(await captureScenarios(root), {})
  await write(scenario)
  const capture = await captureScenarios(root)
  assert.equal(capture.clean, true)
  assert.equal(capture.revision, scenario.revision)
  assert.equal(capture.scenarios[0].promptHash, hash('  ' + prompt + '\n'))
  assert.doesNotMatch(JSON.stringify(capture), /Private task/)
  assert.deepEqual(evaluateScenarios({ capture, report: {}, promptHash: hash(prompt.slice(0, 49) + '…') }), [])
  assert.equal(scenarioPromptHash([{ type: 'text', text: prompt }, { type: 'image' }]), undefined)
  const fingerprint = capture.scenarios[0].fingerprint
  for (const edit of [{ revision: 'c'.repeat(40) }, { version: 4 }, { tests: ['pytest'] }, { prompt: prompt + '!' }]) {
    await write({ ...scenario, ...edit })
    assert.notEqual((await captureScenarios(root)).scenarios[0].fingerprint, fingerprint)
  }
  await write(scenario)
  await writeFile(join(root, 'extra.js'), '')
  assert.equal((await captureScenarios(root)).clean, false)
  await rm(join(root, 'extra.js'))
  await writeFile(join(root, 'a.js'), 'different')
  assert.equal((await captureScenarios(root)).clean, false)
})

test('bounded declarative configuration rejects commands, traversal, invalid fields, duplicates and symlinks', async t => {
  const { root, dir, path, scenario, write } = await fixture(t)
  async function rejected() {
    const result = await captureScenarios(root)
    assert.ok(result.error)
    assert.doesNotMatch(JSON.stringify(result), /secret|Private task/)
    assert.equal(result.scenarios, undefined)
  }
  for (const edit of [{ id: '../x' }, { revision: 'HEAD' }, { tests: ['npm test'] }, { tests: ['node', 'node'] },
    { budgets: { durationMs: -1 } }, { budgets: { tools: 1.5 } }, { budgets: { invalid: 0 } },
    { expectedLinks: [{ ...edge, source: '../secret' }] }, { forbiddenLinks: [{ ...edge, target: '/etc/a.js' }] },
    { forbiddenLinks: [{ ...edge, source: 'x\\y' }] }, { tests: null }, { noNewCycles: 'yes' }, { command: 'secret' }]) {
    await write({ ...scenario, ...edit })
    await rejected()
  }
  await write(scenario, scenario)
  await rejected()
  await writeFile(path, '{"secret":')
  await rejected()
  await writeFile(path, ' '.repeat(130 * 1024))
  await rejected()
  await rm(path)
  await writeFile(join(dir, 'scenarios.json'), JSON.stringify({ version: 1, scenarios: [scenario] }))
  await symlink(join(dir, 'scenarios.json'), path)
  await rejected()
  await rm(join(root, '.graph-map'), { recursive: true })
  await symlink(dir, join(root, '.graph-map'))
  await rejected()
})

const comparison = { after: { files: [edge.source, edge.target], links: [{ ...edge, count: 2 }] } }
const model = { kind: 'model', inputTokens: 100, outputTokens: 50 }
const edit = { id: 'tool:3', seq: 3, kind: 'tool', mutated: true, endedAt: 150 }
const runner = { id: 'tool:4', seq: 4, callId: '4', kind: 'tool', testRunner: 'node', startedAt: 151, status: 'ok', exitCode: 0 }
const report = { suite: 'graph-map/2', startedAt: 100, endedAt: 2100, stats: { tools: 2 },
  steps: [model, edit, runner], graphComplete: true, available: true, partial: false,
  evals: [{ id: 'turn', status: 'pass' }, { id: 'new-cycles', status: 'pass' }] }
const check = (result, key) => result.checks.find(item => item.id === key)
async function evaluation(t) {
  const { root, scenario, write } = await fixture(t)
  await write(scenario)
  const original = JSON.parse(JSON.stringify(await captureScenarios(root)))
  return (patch = {}, graph = comparison, start = {}) => evaluateScenarios({
    report: { ...report, ...patch }, comparison: graph, capture: { ...original, ...start }, promptHash: hash(prompt),
  })[0]
}

test('requires a clean, matching starting revision and never reconstructs a missing graph', async t => {
  const run = await evaluation(t)
  const result = run()
  assert.equal(result.status, 'pass')
  assert.deepEqual(check(result, 'test-node').evidence, [{ stepId: runner.id, callId: '4' }])
  assert.equal(run({ running: true }).status, 'pending')
  for (const start of [{ clean: false }, { revision: '0'.repeat(40) }, { revision: null }]) {
    const unknown = run({}, comparison, start)
    assert.equal(unknown.status, 'unknown')
    assert.equal(unknown.comparable, false)
  }
  assert.equal(run({ graphComplete: false }).status, 'unknown')
  assert.equal(check(run({}, {}), 'forbidden-0').status, 'unknown')
  assert.equal(check(run({}, { after: { ...comparison.after, links: [null] } }), 'expected-0').status, 'unknown')
  assert.equal(check(run({}, { after: { ...comparison.after, links: [{ ...edge, relation: 'calls', count: 1 }] } }), 'expected-0').status, 'fail')
  const reverse = { ...blocked, relation: 'calls', count: 1 }
  assert.equal(check(run({}, { after: { ...comparison.after, links: [reverse] } }), 'forbidden-0').status, 'fail')
  assert.equal(run({ evals: [{ id: 'turn', status: 'fail' }] }).status, 'fail')
})

test('retries, missing usage, stale tests and incomplete logs cannot satisfy checks', async t => {
  const run = await evaluation(t)
  assert.equal(run({ partial: true }).status, 'unknown')
  assert.equal(check(run({ steps: [model, edit, { ...runner, startedAt: 149 }] }), 'test-node').status, 'unknown')
  assert.equal(check(run({ steps: [model, edit, { ...runner, exitCode: 2 }] }), 'test-node').status, 'fail')
  assert.equal(check(run({ steps: [model, edit, { ...runner, testRunner: 'pytest' }] }), 'test-node').status, 'unknown')
  for (const patch of [{ retryCount: 1 }, { inputTokens: undefined }, { outputTokens: null }]) {
    assert.equal(check(run({ steps: [{ ...model, ...patch }, edit, runner] }), 'budget-tokens').status, 'unknown')
  }
  assert.equal(check(run({ steps: [model, model, edit, runner] }), 'budget-tokens').status, 'fail')
  assert.equal(check(run({ stats: { tools: 3 } }), 'budget-tools').status, 'fail')
  assert.equal(check(run({ endedAt: 2101 }), 'budget-durationMs').status, 'fail')
  assert.equal(check(run({ endedAt: null }), 'budget-durationMs').status, 'unknown')
})

test('aggregate excludes running and incomparable tasks, keeps distinct definitions, revisions and suites apart', async t => {
  const run = await evaluation(t), first = run()
  const rows = [first, { ...first, status: 'fail', durationMs: 500 }, run({ graphComplete: false }), run({ running: true }),
    run({}, comparison, { clean: false }), ...['suite', 'revision', 'fingerprint', 'version'].map(key => ({ ...first, [key]: 'other' }))]
  const groups = aggregateScenarios(rows)
  assert.equal(groups.length, 5)
  const { total, passed, failed, incomplete, passRate, medianMs, p95Ms } = groups[0]
  assert.deepEqual({ total, passed, failed, incomplete, passRate, medianMs, p95Ms },
    { total: 3, passed: 1, failed: 1, incomplete: 1, passRate: 0.5, medianMs: 1250, p95Ms: 2000 })
  assert.equal(aggregateScenarios([run({ graphComplete: false })])[0].passRate, null)
  assert.equal(aggregateScenarios(Array.from({ length: 20 }, (_, i) => ({ ...first, durationMs: i + 1 })))[0].p95Ms, 19)
})

test('scenario CLI only plans by default and rejects invalid repetition counts before invocation', async t => {
  const { dir, root, scenario, write } = await fixture(t)
  await write(scenario)
  const path = join(dir, 'plan.json')
  const output = await open(path, 'w')
  t.after(() => output.close())
  const invoke = (...args) => spawnSync(process.execPath, [cli, '--id', 'api', ...args], {
    cwd: root, env: { PATH: '/nonexistent' }, stdio: ['ignore', output.fd, 'ignore'],
  }).status
  assert.equal(invoke('--repeat', '2'), 0)
  const stdout = await readFile(path, 'utf8')
  assert.equal(JSON.parse(stdout).count, 2)
  assert.doesNotMatch(stdout, /Private task/)
  for (const value of ['21', '-1', '0', 'NaN']) assert.equal(invoke('--repeat=' + value, '--run'), 2)
})
