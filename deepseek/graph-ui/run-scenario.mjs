#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdtemp, open, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs, promisify } from 'node:util'
import { agentReport, inWorkspace, toolOutcome } from './agent-report.mjs'
import { solutionQuality } from './agent-quality.mjs'
import { readAgentSteps } from './agent-steps.mjs'
import { aggregateScenarios, evaluateScenarios, scenarioForRun, startingRevision } from './agent-scenarios.mjs'

// Cordis loads this file as an observer only in the one-shot headless process.
// The parent reads a dedicated pipe. Neither stdout nor stderr (which may
// contain model messages or tool output) becomes evidence.
export const name = 'graph-map-scenario'
export const inject = ['sessionQuery']
export function apply(ctx) {
  const root = process.cwd(), outcomes = []
  let task, pending
  ctx.on('tools/result', (exec, result) => {
    if (!task || exec.agent?.id !== task.session_id || pending) return
    const outcome = toolOutcome(exec, result)
    if (!outcome) return
    const { callId } = exec, at = Date.now()
    outcomes.push(inWorkspace(root, outcome).then(local => local && {
      kind: 'outcome', sessionId: task.session_id, turnSeq: task.turn_seq, callId, at,
      exitCode: outcome.exitCode, testRunner: outcome.testRunner, status: outcome.status,
    }))
  }, { global: true })
  ctx.on('session/event', (session, event) => {
    if (!task && event.type === 'turn/start' && session.header?.origin !== 'subagent') {
      task = { session_id: session.id, turn_seq: event.seq, turn_number: event.data.turn,
        started_at: new Date(event.time).toISOString() }
    }
    if (!task || session.id !== task.session_id || pending || event.type !== 'turn/end') return
    task.ended_at = new Date(event.time).toISOString()
    task.status = event.data.reason?.kind
    pending = (async () => {
      const trace = await readAgentSteps(ctx, task, root, AbortSignal.timeout(10000))
      const records = (await Promise.all(outcomes)).filter(Boolean)
      const pipe = createWriteStream(null, { fd: 3 })
      await new Promise((resolve, reject) => {
        pipe.once('error', reject)
        pipe.end(JSON.stringify({ task, trace, records }), resolve)
      })
    })().catch(() => {}) // The controller stops the series if the projection is missing.
  }, { global: true })
  ctx.effect(() => async () => { await pending })
}

const execute = promisify(execFile)
const binary = ['../bin/graph-map','../../bin/graph-map','../../plugins/graph-map/bin/graph-map']
  .map(path => join(import.meta.dirname, path)).find(existsSync)
const localEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C' })

// Use the full file/relation set used by Rust task_history, avoiding UI
// pagination, folder collapsing, and self-link filtering.
async function graph(cwd, state, signal) {
  if (!binary) return
  const { stdout } = await execute(binary, ['--project', cwd, '--state', state, '--json', 'build'], {
    cwd, signal, timeout: 120000, env: { ...localEnv(), GRAPH_MAP_SEMANTIC: 'off' },
  })
  const status = JSON.parse(stdout)
  if (status.state !== 'ready' || status.graph?.ir_summary?.truncated !== false || !/^[0-9a-f]{16}$/.test(status.project_id)) return
  const db = new DatabaseSync(join(state, 'graphs', status.project_id, 'graph_ir.sqlite3'), { readOnly: true })
  try {
    const files = new Set(db.prepare('SELECT path FROM ir_files').all().map(row => row.path))
    const links = db.prepare(`SELECT source_file AS source,target_file AS target,relation,count(*) AS count
      FROM ir_edges GROUP BY source_file,target_file,relation`).all()
    for (const link of links) { files.add(link.source); files.add(link.target) }
    return { files: [...files], links }
  } finally { db.close() }
}

async function headless(cwd, dir, prompt, signal) {
  const patch = join(dir, 'observer.yml')
  await writeFile(patch, JSON.stringify([{ insert: [{ id: name, name: import.meta.filename }] }]), { mode: 0o600 })
  // Give headless a seekable stdin descriptor. Unlink it before writing
  // anything so the prompt stays out of argv and the clone.
  const path = join(dir, 'prompt')
  const input = await open(path, 'wx+', 0o600)
  const env = { ...process.env, AI_INFRA_ROOT: cwd, GRAPH_MAP_STATE: join(dir, 'run-state'), PWD: cwd }
  // A Git hook can set these even when cwd changes. Avoid redirecting Git
  // writes back into the original checkout, index or object store.
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') || key === 'OLDPWD') delete env[key]
  let child
  try {
    await unlink(path)
    if ((await input.write(prompt, 0)).bytesWritten !== Buffer.byteLength(prompt)) throw new Error('Incomplete input')
    child = spawn('dsh', ['headless', '--patch', patch, '--json', '-'], {
      cwd, stdio: [input.fd, 'ignore', 'ignore', 'pipe'], signal, timeout: 1800000,
      env,
    })
  } finally { input.close().catch(() => {}) }
  const chunks = []
  let size = 0
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
    child.stdio[3].on('error', reject).on('data', chunk => {
      size += chunk.length
      if (size <= 8 * 1024 * 1024) chunks.push(chunk)
    })
  })
  if (!size || size > 8 * 1024 * 1024) return
  const evidence = JSON.parse(Buffer.concat(chunks).toString())
  if (code !== 0 && evidence.task.status === 'completed') return
  return evidence
}

async function repeat(root, scenario, prompt, signal, run, suite) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'graph-map-scenario-')))
  const cwd = join(dir, 'workspace')
  try {
    const git = (...args) => execute('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: dir, env: localEnv(), timeout: 120000, signal })
    await git('clone', '--no-hardlinks', '--no-checkout', '--quiet', '--', root, cwd)
    await git('-C', cwd, 'checkout', '--quiet', '--detach', scenario.revision)
    await git('-C', cwd, 'remote', 'remove', 'origin')
    const capture = { scenarios: [scenario], ...await startingRevision(cwd) }
    if (!capture.clean || capture.revision !== scenario.revision) throw new Error('Checkout unavailable')
    const needGraph = scenario.noNewCycles || scenario.expectedLinks.length || scenario.forbiddenLinks.length
    const snapshot = suffix => graph(cwd, join(dir, suffix), signal).catch(() => undefined)
    const before = needGraph && await snapshot('before')
    signal.throwIfAborted()
    const evidence = await run(cwd, dir, prompt, signal)
    if (evidence?.trace?.promptHash !== scenario.promptHash) throw new Error('Turn unavailable')
    const after = before && await snapshot('after')
    signal.throwIfAborted()
    const comparison = after ? { available: true, dependency_history_complete: true, before, after } : undefined
    const report = agentReport({ ...evidence, comparison })
    // Keep headless static-only snapshots separate from Web runs, which can
    // include compiler and language-server edges.
    report.suite += suite
    report.scenarios = evaluateScenarios({ report, comparison, capture, promptHash: evidence.trace.promptHash })
    return { ...report.scenarios[0], quality: solutionQuality(report) }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const usage = 'From your Git root, use node /path/to/graph-ui/run-scenario.mjs --id NAME [--repeat 1..20] [--run]'
export async function runScenarios({ run = headless, suite = '+headless-static/1',
  profile = 'DSH headless', help = usage } = {}) {
  const { values } = parseArgs({ options: {
    id: { type: 'string' }, repeat: { type: 'string', default: '1' }, run: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return console.log(help)
  if (!values.id || !/^(?:[1-9]|1\d|20)$/.test(values.repeat)) throw new Error('Invalid options')
  const root = await realpath(process.cwd())
  const { scenario, prompt } = await scenarioForRun(root, values.id)
  const { id, version, revision, fingerprint } = scenario, count = Number(values.repeat)
  if (!values.run) return console.log(JSON.stringify({ id, version, revision, fingerprint, count,
    notice: 'Review the scenario prompt in .graph-map/scenarios.json. Add --run to invoke your ' + profile + ' profile in disposable local clones. Model usage may be billed.' }))
  const cancellation = new AbortController()
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => cancellation.abort())
  const results = []
  try {
    for (let i = 0; i < count; i++) {
      cancellation.signal.throwIfAborted()
      results.push(await repeat(root, scenario, prompt, cancellation.signal, run, suite))
    }
  } finally {
    if (results.length) console.log(JSON.stringify({ requested: count, results, aggregates: aggregateScenarios(results) }, null, 2))
  }
  if (results.some(result => result.status !== 'pass')) process.exitCode = 1
}

if (import.meta.main) runScenarios().catch(() => {
  console.error('Cannot run scenario. Check the scenario file, Git revision, and DSH headless profile.\n' + usage)
  process.exitCode = 2
})
