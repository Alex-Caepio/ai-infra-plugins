import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cli = join(import.meta.dirname, '../graph-ui/run-scenario.mjs')

test('two explicitly requested headless runs use clean disposable clones and real tools without a provider', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scenario-integration-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'test project')
  const env = {
    PATH: process.env.PATH, HOME: dir, DSH_HOME: join(dir, 'test profile'), TMPDIR: dir,
    DSH_TELEMETRY_DISABLED: '1', npm_config_offline: 'true',
  }
  await mkdir(join(cwd, '.graph-map'), { recursive: true })
  const git = (...args) => run('git', args, { cwd, env })
  await git('init', '-q')
  await writeFile(join(cwd, 'a.js'), 'export function a(){}')
  await git('add', 'a.js')
  await git('-c', 'user.email=test@local', '-c', 'user.name=Test', 'commit', '-qm', 'initial')
  const revision = (await git('rev-parse', 'HEAD')).stdout.trim()
  const scenario = { id: 'api', version: 1, revision,
    prompt: 'A private offline scenario longer than fifty characters to test exact prompt matching.',
    expectedLinks: [{ source: 'b.js', target: 'a.js', relation: 'imports' }],
    forbiddenLinks: [{ source: 'a.js', target: 'b.js' }], tests: ['node'], noNewCycles: true, budgets: { tools: 3 } }
  await writeFile(join(cwd, '.graph-map/scenarios.json'), JSON.stringify({ version: 1, scenarios: [scenario] }))
  const before = (await git('status', '--porcelain')).stdout

  await run('dsh', ['headless', '--dump-config'], { cwd, env })
  const calls = [
    ['read', { file_path: 'a.js' }],
    ['write', { file_path: 'b.js', content: "import { a } from './a.js'\nexport function b(){return a()}\n" }],
    ['bash', { command: 'node --test', description: 'Offline tests' }],
  ]
  const mock = { id: 'scripted', name: join(import.meta.dirname, 'scripted-model.mjs'), config: { calls } }
  await writeFile(join(env.DSH_HOME, 'profiles/headless/cordis.patch.yml'),
    JSON.stringify([{ id: 'session-title-llm', disabled: true }, { insert: [mock] }]))
  const output = join(dir, 'results.json')
  const file = await open(output, 'w')
  try {
    const child = spawn(process.execPath, [cli, '--id', 'api', '--repeat', '2', '--run'],
      { cwd, env, timeout: 90000, stdio: ['ignore', file.fd, 'inherit'] })
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve) })
    assert.equal(code, 0)
  } finally { await file.close() }
  const stdout = await readFile(output, 'utf8')
  assert.doesNotMatch(stdout, /private offline|node --test|export function|import \{/)
  const { results, aggregates } = JSON.parse(stdout)
  assert.equal(aggregates.length, 1)
  assert.equal(aggregates[0].passed, 2)
  assert.equal(aggregates[0].passRate, 1)
  assert.equal(results.length, 2)
  for (const result of results) {
    assert.equal(result.revision, revision)
    assert.equal(result.quality.status, 'pass')
    assert.ok(result.checks.every(check => check.status === 'pass'))
    assert.equal(result.checks.find(check => check.id === 'test-node').evidence[0].callId, 'test-3')
  }
  assert.equal((await git('status', '--porcelain')).stdout, before)
  assert.ok(!(await readdir(dir)).some(path => path.startsWith('graph-map-scenario-')))
})
