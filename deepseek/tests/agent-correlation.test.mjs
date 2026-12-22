import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createAgentCorrelation } from '../graph-ui/agent-correlation.mjs'
import { testRunner } from '../graph-ui/agent-report.mjs'
import { createRuntimeTraceRegistry } from '../graph-ui/runtime-traces.mjs'

const command = 'node --test --require "$DSH_GRAPH_MAP_NODE"'
const scope = { projectId: 'project', sessionId: 'session', turnSeq: 0, startedAt: Date.now() - 100 }
const call = { name: 'bash', agent: { id: scope.sessionId }, callId: 'call', arguments: { command } }
const step = { id: 'tool:3', name: 'bash', callId: call.callId, testRunner: 'node' }
const report = { ...scope, steps: [step] }

function setup(t, onCorrelated) {
  const registry = createRuntimeTraceRegistry({ onCorrelated })
  let resolver
  const ctx = { inject(deps, register) {
    assert.deepEqual(deps, ['shellEnv'])
    register({ shellEnv: { register(contributor) {
      resolver = contributor.resolve
      return () => { resolver = null }
    } } })
  } }
  const correlation = createAgentCorrelation(ctx, { runtimeTraces: registry, taskFor: id => id === scope.sessionId && scope })
  const finish = (extra = {}) => correlation.finish({ ...scope, callId: call.callId,
    outcome: { status: 'ok', testRunner: 'node' }, at: Date.now(), ...extra })
  t.after(async () => { correlation.dispose(); assert.equal(resolver, null); await registry.dispose() })
  return { registry, finish, env: (extra = {}) => resolver({ ...call, ...extra }) }
}

test('Harness only contributes a per-test carrier during a verified local capture', async t => {
  const { registry, env } = setup(t)
  assert.equal(testRunner(command + ' api.test.mjs'), 'node')
  assert.equal(testRunner(command + ' || true'), undefined)
  assert.equal(testRunner(command.replace('NODE', 'OTHER')), undefined)
  assert.equal(testRunner(command + ' --list'), undefined)
  assert.equal(env().DSH_GRAPH_MAP_TRACEPARENT, undefined)
  assert.deepEqual(env({ arguments: { command: 'node --test' } }), {})
  assert.ok(env({ arguments: { command: command + ' --list' } }).DSH_GRAPH_MAP_NODE)
  const capture = await registry.start(scope.projectId, '/project', { origins: ['http://127.0.0.1:8080', 'https://other.invalid'] })
  for (const extra of [{ host: {} }, { name: 'pwsh' }, { agent: { id: 'other' } }, { arguments: { command: 'ls' } },
    { arguments: { command, workdir: '../elsewhere' } }, { arguments: { command, run_in_background: true } }]) {
    assert.equal(env(extra).DSH_GRAPH_MAP_TRACEPARENT, undefined)
  }
  const one = env(), two = env({ callId: 'other', arguments: { command: 'pytest' } })
  assert.match(one.DSH_GRAPH_MAP_TRACEPARENT, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
  assert.deepEqual(JSON.parse(one.DSH_GRAPH_MAP_ORIGINS), ['http://127.0.0.1:8080'])
  assert.notEqual(one.DSH_GRAPH_MAP_TRACEPARENT, two.DSH_GRAPH_MAP_TRACEPARENT)
  assert.ok(two.DSH_GRAPH_MAP_TRACEPARENT)
  assert.ok(!JSON.stringify(one).includes(capture.connection.token))
  assert.deepEqual(registry.status(scope.projectId).traces, [])
  await registry.stop(scope.projectId)
  assert.equal(env().DSH_GRAPH_MAP_TRACEPARENT, undefined)
})

test('requires a received child of the issued parent, resolved tool outcome, project, turn and unambiguous call', async t => {
  const events = []
  const { registry, env, finish } = setup(t, event => {
    events.push(event)
    if (events.length === 2) throw new Error('test observer failure')
  })
  const { connection } = await registry.start(scope.projectId, '/project')
  const [, traceId, parent] = env().DSH_GRAPH_MAP_TRACEPARENT.split('-')
  const send = async (id, parentSpanId, spanId = 'c'.repeat(16)) => {
    const start = BigInt(Date.now()) * 1000000n
    const span = { traceId: id, spanId, parentSpanId, kind: 2, name: 'GET /private',
      startTimeUnixNano: String(start), endTimeUnixNano: String(start + 1000000n),
      attributes: [{ key: 'code.file.path', value: { stringValue: 'api.js' } }, { key: 'code.line.number', value: { intValue: '12' } }] }
    const response = await fetch(connection.endpoint, { method: 'POST',
      headers: { 'content-type': 'application/json', [connection.header]: connection.token },
      body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }) })
    assert.equal(response.status, 200)
    return response.json()
  }
  const exact = (extra = {}) => registry.exact(scope.projectId, { ...report, ...extra })
  assert.equal((await send(traceId, null, parent)).partialSuccess.rejectedSpans, '1')
  assert.deepEqual(registry.status(scope.projectId).traces, [])
  await send(traceId, 'a'.repeat(16))
  await send('b'.repeat(32), parent)
  finish()
  assert.deepEqual(exact(), [])
  await send(traceId, parent)
  const [link] = exact()
  assert.deepEqual(events, [{ ...scope, root: '/project', callId: call.callId, traceId }])
  assert.deepEqual({ ...link, durationMs: 0 }, { stepId: step.id, callId: step.callId, traceId,
    parentSpanId: parent, spanId: 'c'.repeat(16), spanCount: 2, errors: 0, durationMs: 0 })
  assert.ok(link.durationMs >= 1)
  assert.doesNotMatch(JSON.stringify(link), /private|api\.js/)
  for (const mismatch of [{ projectId: 'other' }, { startedAt: scope.startedAt + 1 }, { turnSeq: 1 }, { sessionId: 'other' },
    { steps: [step, step] }, { steps: [{ ...step, callId: 'other' }] }, { steps: [{ ...step, testRunner: 'pytest' }] }]) {
    assert.deepEqual(exact(mismatch), [])
  }
  assert.deepEqual(registry.related(scope.projectId, { ...report, steps: [{ files: ['api.js'] }] }).map(row => row.traceId), ['b'.repeat(32)])
  assert.equal((await send(traceId, null, parent)).partialSuccess.rejectedSpans, '1')
  const flow = await registry.flow(scope.projectId, traceId)
  assert.equal(flow.trace.missing_parents, 0)
  assert.equal(flow.nodes[0].runtime.service, 'DeepSeek Harness')
  assert.equal(flow.edges[0].from, parent)
  assert.equal(flow.edges[0].to, link.spanId)
  const [, nextTrace, nextParent] = env({ callId: 'next' }).DSH_GRAPH_MAP_TRACEPARENT.split('-')
  await send(nextTrace, nextParent)
  const next = { steps: [{ ...step, callId: 'next' }] }
  finish({ callId: 'next', sessionId: 'other' })
  assert.deepEqual(exact(next), [])
  finish({ callId: 'next' })
  assert.equal(exact(next)[0].traceId, nextTrace)
  await send(nextTrace, nextParent)
  await send(nextTrace, nextParent, 'd'.repeat(16))
  assert.equal(events.length, 2)
  assert.equal(events[1].traceId, nextTrace)
  assert.equal(exact(next)[0].spanCount, 3)
  await registry.stop(scope.projectId)
  assert.deepEqual(exact(), [link])
})

test('the Node test preload propagates fetch and http context only to configured local services', async t => {
  const { registry, env } = setup(t)
  const root = await mkdtemp(join(tmpdir(), 'graph-otel-test-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const seen = new Map()
  async function server() {
    const service = createServer((req, res) => {
      seen.set(req.url, req.headers.traceparent)
      if (req.url === '/redirect') res.writeHead(302, { location: other + '/outside' })
      res.end('ok')
    })
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
    t.after(() => { service.close(); service.closeAllConnections() })
    return 'http://127.0.0.1:' + service.address().port
  }
  const other = await server(), local = await server()
  await registry.start(scope.projectId, root, { origins: [local] })
  const vars = env(), own = '00-' + 'e'.repeat(32) + '-' + 'd'.repeat(16) + '-01'
  await writeFile(join(root, 'api.test.mjs'), `
    import { get } from 'node:http'
    import test from 'node:test'
    test('request', async () => {
      await fetch('${local}/redirect')
      await fetch('${local}/own', { headers: { traceparent: '${own}' } })
      await new Promise((resolve, reject) => get('${local}/http', res => { res.resume(); res.on('end', resolve) }).on('error', reject))
    })
  `)
  await promisify(execFile)(process.execPath, ['--test', '--require', vars.DSH_GRAPH_MAP_NODE],
    { cwd: root, env: vars, timeout: 10000 })
  assert.equal(seen.get('/redirect'), vars.DSH_GRAPH_MAP_TRACEPARENT)
  assert.equal(seen.get('/http'), vars.DSH_GRAPH_MAP_TRACEPARENT)
  assert.equal(seen.get('/own'), own)
  assert.ok(seen.has('/outside'))
  assert.equal(seen.get('/outside'), undefined)
})
