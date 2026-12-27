import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { agentReport, inWorkspace, testRunner, toolOutcome } from '../graph-ui/agent-report.mjs'
import { mountGraphView } from '../graph-ui/host.mjs'

const task = { session_id: 's1', turn_seq: 10, turn_number: 1, prompt: 'private', status: 'completed',
  started_at: new Date(5000).toISOString(), ended_at: new Date(6000).toISOString() }
const edit = { id: 'tool:11', seq: 11, kind: 'tool', callId: 'w', name: 'write', status: 'ok', startedAt: 5100,
  endedAt: 5200, files: ['a.js'], diffs: [{ path: 'a.js', evidence: 'recorded-diff' }] }
const shell = { id: 'tool:12', seq: 12, kind: 'tool', callId: 'b', name: 'bash', status: 'ok', startedAt: 5300, endedAt: 5500 }
const passed = { kind: 'outcome', at: 5400, sessionId: 's1', turnSeq: 10, callId: 'b', status: 'ok', exitCode: 0, testRunner: 'node' }
const grade = (steps, records, extra = {}) => agentReport({ projectId: 'one', task, trace: { available: true, partial: false, turnStatus: 'completed', steps }, records, ...extra })
const scores = report => Object.fromEntries(report.evals.map(e => [e.id, e.status]))

test('only structured test exits after the final observed edit count in the same task', () => {
  const ok = grade([edit, shell], [passed])
  assert.deepEqual(scores(ok), { turn: 'pass', tools: 'pass', tests: 'pass', denials: 'pass', 'new-cycles': 'unknown' })
  assert.equal(ok.stats.inputTokens, null)
  const tree = { runs: [{ children: [], turns: [{ steps: [{ mutated: true, endedAt: 5400 }] }] }] }
  assert.equal(scores(grade([edit, shell], [passed], { tree })).tests, 'unknown')
  for (const mismatch of [{ sessionId: 's2' }, { turnSeq: 11 }, { callId: 'other' }, { at: 5010 }]) {
    const result = grade([edit, shell], [{ ...passed, ...mismatch }])
    assert.equal(scores(result).tests, 'unknown')
    assert.equal(scores(result).tools, 'unknown')
  }
  assert.equal(scores(grade([edit, { ...shell, startedAt: 5180 }], [passed])).tests, 'unknown')
  assert.equal(scores(grade([shell, { ...edit, seq: 13, startedAt: 5600, endedAt: 5700 }], [passed])).tests, 'unknown')
  const failed = grade([shell], [{ ...passed, exitCode: 1, status: 'error' }])
  assert.equal(scores(failed).tests, 'fail')
  assert.equal(scores(failed).tools, 'fail')
  assert.equal(failed.evals.find(e => e.id === 'tests').evidence[0].stepId, 'tool:12')
  assert.equal(scores(grade([shell], [passed], { trace: { available: true, partial: true, turnStatus: 'completed', steps: [shell] } })).tests, 'unknown')
})

test('tool dispatch, policy, task outcome and coverage are independent', () => {
  const denied = grade([{ ...shell, status: 'denied' }, { ...edit, name: 'mcp__ai-infra-mod__memory_status' }], [])
  assert.equal(scores(denied).denials, 'review')
  assert.equal(scores(denied).tools, 'pass')
  assert.equal(denied.steps[1].module, 'context-graph')
  const aborted = grade([], [], { trace: { available: true, turnStatus: 'aborted', steps: [] } })
  assert.equal(scores(aborted).turn, 'fail')
  assert.equal(scores(aborted).tests, 'unknown')
  const unavailable = grade([], [], { trace: { available: false, partial: true, steps: [] } })
  assert.equal(scores(unavailable).tools, 'unknown')
  const active = grade([], [], { trace: { available: true, steps: [] }, task: { ...task, status: 'running', ended_at: null } })
  assert.ok(active.evals.every(item => item.status === 'pending'))
  const reused = grade([shell, { ...shell, seq: 13, id: 'tool:13' }], [passed])
  assert.ok(reused.partial)
  assert.equal(scores(reused).tests, 'unknown')
  assert.equal(reused.stats.tools, 2)
  assert.ok(reused.steps.every(s => !s.callId))
})

test('agent reports attribute standalone and suite LangGraph calls to the builder', () => {
  for (const server of ['ai-infra-mod', 'langgraph-builder']) {
    const report = grade([{ ...shell, name: `mcp__${server}__langgraph_plan` }], [])
    assert.equal(report.steps[0].module, 'langgraph-builder')
  }
})

test('does not classify compound commands or background dispatch as a test outcome', async t => {
  for (const cmd of ['npm test || true', 'node --test\necho ok', 'cargo test --no-run', 'pytest --collect-only',
    'npm test --if-present', 'echo pytest', 'cat sample | pytest', 'npm test; exit 0', 'node --test $(echo)']) {
    assert.equal(testRunner(cmd), undefined, cmd)
  }
  for (const cmd of ['npm run test', 'node --test src/*.js', 'python3 -m pytest -q', 'cargo test --offline', 'go test ./...', 'vendor/bin/phpunit']) {
    assert.ok(testRunner(cmd), cmd)
  }
  const exec = { name: 'bash', arguments: { command: 'node --test' } }
  assert.equal(toolOutcome(exec, { value: { kind: 'background', exitCode: 0 } }), undefined)
  const value = { kind: 'foreground', exitCode: 0, timedOut: true, cwd: '/dir', stdout: 'private' }
  assert.equal(toolOutcome({ ...exec, host: {} }, { value }), undefined)
  assert.equal(toolOutcome(exec, { value }).status, 'error')
  assert.equal(toolOutcome(exec, { isError: true, error: { info: { code: 'HOOK_BLOCKED' } } }).status, 'denied')
  const dir = await mkdtemp(join(tmpdir(), 'graph-scope-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'root')
  await mkdir(root)
  await symlink(dir, join(root, 'outside'))
  assert.ok(await inWorkspace(root, { cwd: root }))
  assert.equal(await inWorkspace(root, { cwd: join(root, 'outside') }), false)
})

test('trace links use mutation evidence, tolerate concurrent sessions and avoid timing-only attribution', () => {
  const before = { files: ['a.js', 'b.js'], links: [{ source: 'b.js', target: 'a.js', count: 1, relation: 'imports' }] }
  const after = { ...before, links: [...before.links, { source: 'a.js', target: 'b.js', count: 1, relation: 'calls' }] }
  const batches = [{ id: 8, at: new Date(5500).toISOString(), dependency_changes: {
    sites: [{ source_file: 'a.js', target_file: 'b.js', relation: 'calls', change: 'added' }] } }]
  const graph = { batches, comparison: { available: true, dependency_history_complete: true, before, after } }
  const foreign = { sessionId: 's2', callId: 'w', at: 5300, path: 'a.js', evidence: 'observed-mutation' }
  const report = grade([edit, shell], [foreign], graph)
  assert.equal(report.steps[0].links[0].batchId, 8)
  assert.deepEqual(report.steps[1].links, [])
  assert.equal(scores(report)['new-cycles'], 'fail')
  assert.equal(report.evals.at(-1).evidence[0].stepId, undefined)
  assert.equal(grade([edit], [], graph).evals.at(-1).evidence[0].stepId, edit.id)
  assert.deepEqual(grade([{ ...edit, diffs: [{ path: 'a.js', evidence: 'declared-file' }] }], [foreign], graph).steps[0].links, [])
  assert.doesNotMatch(JSON.stringify(report), /private|s2/)
})

test('owner can trace a turn live and after remount with real checkpoints and scoped replay links', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'graph-trace-')), root = join(dir, 'project')
  const state = process.env.GRAPH_MAP_STATE
  process.env.GRAPH_MAP_STATE = join(dir, 'state')
  let cleanup, handler, server, api, selected = root
  t.after(async () => {
    server?.closeAllConnections()
    server?.close()
    await cleanup?.()
    if (state === undefined) delete process.env.GRAPH_MAP_STATE
    else process.env.GRAPH_MAP_STATE = state
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(root)
  await mkdir(join(dir, 'other'))
  const entry = join(root, 'a.js')
  const oldText = 'export function a(){return 1}\n'
  const newText = "import { b } from './b.js'\nexport function a(){return b()}\n"
  await writeFile(entry, oldText)
  await writeFile(join(root, 'b.js'), "import { a } from './a.js'\nexport function b(){return a()}\n")
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('add', 'a.js', 'b.js')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture')
  const revision = git('rev-parse', 'HEAD')
  await mkdir(join(root, '.graph-map'))
  const definitions = join(root, '.graph-map', 'scenarios.json')
  await writeFile(definitions, JSON.stringify({ version: 1, scenarios: [
    { id: 'connect', version: 1, prompt: 'private prompt', revision, tests: ['node'], noNewCycles: true,
      expectedLinks: [{source:'a.js',target:'b.js'}], budgets: {tokens: 20} },
  ] }))
  const events = [], hooks = new Map(), turns = []
  const session = { id: 'session' }
  const append = (type, data = {}) => {
    const row = { seq: events.length, type, time: Date.now(), data: { turn: 1, step: 1, ...data } }
    events.push(row)
    hooks.get('session/event')(session, row)
  }
  let shellEnv
  const mount = () => mountGraphView({
    inject(services, install) {
      if (services.includes('shellEnv')) install({ shellEnv: { register(contributor) { shellEnv = contributor.resolve; return () => {} } } })
    },
    sessionQuery: {
      async observeSession() {
        return { cursor: events.length - 1, header: { cwd: root }, projections: { values: { workingDirectory: selected, turnOutline: turns } },
          data: { async readEvents(start, end) { return events.slice(start, end) } }, [Symbol.dispose]() {} }
      },
      async listEvents() { return events },
    },
    on(name, cb) { hooks.set(name, cb); return () => hooks.delete(name) },
    provide(name, service) { if (name === 'aiInfraGraphMap') api = service },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    effect(register) { cleanup = register() }, logger: { warn() {} },
  }, { binary: join(import.meta.dirname, '../../plugins/graph-map/bin/graph-map'), assets: join(import.meta.dirname, '../graph-ui') })
  mount()
  server = createServer((req, res) => handler(req, res, { principal: { kind: req.headers.guest ? 'guest' : 'owner' } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const id = createHash('sha256').update(root).digest('hex').slice(0, 16)
  const prefix = 'http://127.0.0.1:' + server.address().port + '/ai-infra/graph-map/sessions/session/projects/' + id + '/'
  const graph = prefix + 'api/projects/' + id + '/graph'
  const url = graph + '/agent-report?session_id=session&turn_seq=0'
  const { csrf } = await (await fetch(prefix + 'api/bootstrap')).json()
  // Session traces are independent of index activation.
  turns.push({ seq: 0, turn: 1, prompt: 'Earlier question' })
  for (const type of ['turn/start', 'step/start', 'assistant/message', 'turn/end']) {
    events.push({ seq: events.length, type, time: Date.now(), data: { turn: 1, step: 1, reason: { kind: 'completed' } } })
  }
  const noIndex = await (await fetch(url)).json()
  assert.equal(noIndex.steps[0].kind, 'model')
  assert.equal(scores(noIndex)['new-cycles'], 'unknown')
  assert.equal(scores(noIndex).turn, 'pass')
  events.length = turns.length = 0
  const review = (data, token = csrf) => fetch(graph + '/agent-review', {
    method: 'POST', headers: { 'x-harness-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: session.id, turn_seq: 0, verdict: 'needs-work', ...data }),
  })
  const enabled = await fetch(graph, { method: 'POST', headers: { 'x-harness-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable' }) })
  assert.equal(enabled.status, 200)
  async function until(fn) {
    for (let i = 0; i < 100; i++) { const value = await fn(); if (value) return value; await sleep(100) }
    assert.fail('Timed out waiting for graph checkpoint')
  }
  await until(async () => (await (await fetch(graph)).json()).state === 'ready')
  turns.push({ seq: 0, turn: 1, prompt: 'private prompt' })
  append('turn/start')
  const agent = { id: session.id }, signal = new AbortController().signal
  await hooks.get('agent/pre-step')({ agent, turn: 1, signal }, () => ({ kind: 'enter' }))
  append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'private prompt' }] })
  await writeFile(definitions, '{}') // No retrospective changes to the task's contract.
  append('step/start')
  append('assistant/message', { usage: { inputTokens: 10, outputTokens: 3 } })
  append('tool/call', { name: 'write', callId: 'edit', arguments: 'private input' })
  const live = await (await fetch(url)).json()
  assert.equal((await review({})).status, 409)
  assert.equal(live.steps[1].status, 'running')
  assert.equal(live.stats.outputTokens, 3)
  assert.equal(live.scenarios[0].status, 'pending')
  assert.equal(live.quality.status, 'pending')
  assert.ok(api.recordSignal({ root, sessionId: session.id, callId: 'edit', signal: {
    module: 'agent-guardrails', sourceVersion: 'hooks-v1', ruleId: 'naming-check', status: 'allow', payload: 'private' } }))
  await writeFile(entry, newText)
  hooks.get('fs/observed')({ displayPath: entry }, null, { agent, callId: 'edit', name: 'write' })
  append('tool/result', { message: { source: { callId: 'edit' } }, meta: { diffs: [{ path: entry, oldText, newText }] } })
  const { connection } = await (await fetch(graph + '/runtime-traces', { method:'POST',
    headers: { 'x-harness-token':csrf, 'content-type':'application/json' }, body:JSON.stringify({action:'start'}) })).json()
  append('tool/call', { name: 'bash', callId: 'test' })
  const exec = { agent, name: 'bash', callId: 'test', arguments: { command: 'node --test' } }
  const [, traceId, parentSpanId] = shellEnv(exec).DSH_GRAPH_MAP_TRACEPARENT.split('-')
  hooks.get('tools/result')(exec,
    { isError: false, value: { kind: 'foreground', exitCode: 2, cwd: root, stderr: 'private error' } })
  append('tool/result', { message: { source: { callId: 'test' } } })
  await hooks.get('agent/turn-stopping')({ agent, turn: 1, signal })
  append('turn/end', { reason: { kind: 'completed' } })
  const report = await until(async () => { const data = await (await fetch(url)).json(); return data.graphComplete && data })
  assert.deepEqual(scores(report), { turn: 'pass', tools: 'fail', denials: 'pass', tests: 'fail', 'new-cycles': 'fail' })
  assert.equal(report.evals.at(-1).evidence[0].stepId, live.steps[1].id)
  assert.equal(report.evals.at(-1).evidence[0].batchId, report.steps[1].links[0].batchId)
  assert.doesNotMatch(JSON.stringify(report), /private|import \{|export function|node --test/)
  assert.equal(report.quality.status, 'fail')
  assert.equal(report.scenarios[0].status, 'fail')
  assert.equal(report.scenarios[0].checks.find(c => c.id === 'expected-0').status, 'pass')
  assert.equal(report.scenarios[0].checks.find(c => c.id === 'budget-tokens').status, 'pass')
  assert.equal(report.aggregate[0].failed, 1)
  assert.equal(report.steps[1].signals[0].ruleId, 'naming-check')
  const db = join(dir, 'state', 'trajectory-evidence', id + '.sqlite')
  for (const file of [db, db + '-wal']) assert.doesNotMatch(await readFile(file, 'utf8'), /private|node --test|cwd/)
  const snapshot = url.replace('/agent-report?', '/agent-snapshot?') + '&digest=' + report.snapshot.digest
  const saved = await (await fetch(snapshot)).json()
  assert.deepEqual(saved.quality, report.quality)
  assert.equal((await fetch(snapshot.replace('session_id=session', 'session_id=other'))).status, 404)
  assert.equal((await fetch(snapshot.replace(report.snapshot.digest, 'x'))).status, 400)
  assert.equal((await review({}, 'bad-token')).status, 403)
  assert.equal((await review({ session_id: 'another' })).status, 404)
  assert.equal((await review({ verdict: 'yes' })).status, 400)
  assert.equal((await review({ stepId: 'tool:345' })).status, 400)
  assert.equal((await review({ stepId: live.steps[1].id })).status, 200)
  // Simulate an OTLP export arriving after the final snapshot. No GET
  // should be needed to make the exact association survive a remount.
  const start = BigInt(Date.now()) * 1000000n
  const span = { traceId, parentSpanId, spanId:'b'.repeat(16), name:'private', kind:2,
    startTimeUnixNano:String(start), endTimeUnixNano:String(start+1000000n) }
  assert.equal((await fetch(connection.endpoint, {method:'POST',
    headers:{'content-type':'application/json',[connection.header]:connection.token},
    body:JSON.stringify({resourceSpans:[{scopeSpans:[{spans:[span]}]}]})})).status, 200)
  await cleanup()
  mount()
  const restored = await api.report({ projectId: id, sessionId: 'session', turnSeq: 0 })
  assert.equal(restored.review.verdict, 'needs-work')
  assert.equal(restored.review.stepId, live.steps[1].id)
  assert.equal(restored.exactTraces[0].traceId, traceId)
  assert.equal(restored.exactTraces[0].archived, true)
  assert.equal(restored.exactTraces[0].callId, 'test')
  assert.equal(restored.history.length, report.history.length + 1)
  assert.equal(restored.aggregate[0].total, 1)
  assert.deepEqual({ ...restored, review: null, exactTraces: [], history: report.history, snapshot: report.snapshot }, report)
  const bootstrap = await (await fetch(prefix + 'api/bootstrap')).json()
  assert.equal((await review({ verdict: 'unrated' }, bootstrap.csrf)).status, 200)
  assert.equal((await (await fetch(url)).json()).review, null)
  assert.equal((await fetch(url, { headers: { guest: '1' } })).status, 403)
  assert.equal((await fetch(url.replace('session_id=session', 'session_id=other'))).status, 404)
  assert.equal((await fetch(url.replace('turn_seq=0', 'turn_seq='))).status, 400)
  const prune = (projectId, days, token = bootstrap.csrf) => fetch(graph + '/agent-prune', { method: 'POST',
    headers: { 'x-harness-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ projectId, days }) })
  assert.equal((await prune(id, 7, 'bad')).status, 403)
  assert.equal((await prune('other', 7)).status, 400)
  assert.equal((await prune(id, 0)).status, 400)
  assert.equal((await (await prune(id, 7)).json()).snapshots, 0)
  assert.deepEqual(await (await fetch(snapshot)).json(), saved)
  selected = join(dir, 'other')
  assert.equal((await fetch(url)).status, 409)
  assert.equal(await api.report({ projectId: id, sessionId: 'session', turnSeq: 0 }), null)
})
