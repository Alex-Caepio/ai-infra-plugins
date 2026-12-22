import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { createRuntimeTraceRegistry } from '../graph-ui/runtime-traces.mjs'
import { flowLinks } from '../graph-ui/request-flow.js'
import { otlpSettings, formatDuration } from '../graph-ui/runtime-trace-view.js'

const traceId = 'a'.repeat(32), clientId = '1'.repeat(16), backendId = '2'.repeat(16), databaseId = '3'.repeat(16)
const now = 1760000000000000000n
const attr = (key, value) => ({ key, value: typeof value === 'string' ? { stringValue: value } : { intValue: String(value) } })
function span(spanId, parentSpanId, name, kind, start, end, attributes = []) {
  return { traceId, spanId, parentSpanId, name, kind, startTimeUnixNano: String(now + BigInt(start) * 1000000n),
    endTimeUnixNano: String(now + BigInt(end) * 1000000n), attributes, status: { code: 1 } }
}
const batch = (service, ...spans) => ({ resourceSpans: [{
  resource: { attributes: [attr('service.name', service), attr('telemetry.sdk.language', 'javascript')] },
  scopeSpans: [{ spans }],
}] })
const headers = connection => ({ 'content-type': 'application/json', [connection.header]: connection.token })

test('Live receiver joins exported spans, preserves measured timing, filters data, and isolates projects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'graph-runtime-')), registry = createRuntimeTraceRegistry()
  t.after(async () => { await registry.dispose(); await rm(root, { recursive: true, force: true }) })
  await mkdir(join(root, 'backend'))
  await writeFile(join(root, 'backend/handler.js'), 'function handle() {\n  const row = query();\n  return row;\n}\n')
  assert.equal(registry.status('one').active, false)
  await assert.rejects(registry.start('one', root, { fields: 'password' }), /non-sensitive/)
  const capture = await registry.start('one', root, { fields: 'order_id, status, item_count', origin: 'http://localhost:5173' })
  const other = await registry.start('two', root)
  assert.notEqual(capture.connection.endpoint, other.connection.endpoint)
  const send = async (service, ...spans) => fetch(capture.connection.endpoint, {
    method: 'POST', headers: headers(capture.connection), body: JSON.stringify(batch(service, ...spans)),
  })
  const db = span(databaseId, backendId, 'SELECT * FROM orders', 3, 5, 12, [
    attr('db.system.name', 'sqlite'), attr('db.operation.name', 'SELECT'), attr('db.response.returned_rows', 1),
    attr('graphmap.request.order_id', 7), attr('graphmap.response.item_count', 1), attr('graphmap.request.password', 'ignored'),
    attr('db.query.text', 'SELECT secret FROM orders'), attr('graphmap.response.unlisted', 'ignored'),
  ])
  assert.equal((await send('database', db)).status, 200)
  let flow = await registry.flow('one', traceId)
  assert.equal(flow.trace.missing_parents, 1)
  assert.ok(flow.nodes.some(node => node.runtime.missing))
  assert.equal(flow.edges[0].response, undefined)
  assert.deepEqual(registry.status('two').traces, [])
  const backend = span(backendId, clientId, 'GET /orders/{id}', 2, 2, 15, [
    attr('http.request.method', 'GET'), attr('http.route', '/orders/{id}'), attr('http.response.status_code', 200),
    attr('code.file.path', join(root, 'backend/handler.js')), attr('code.line.number', 2),
    attr('graphmap.request.order_id', 7), attr('graphmap.response.status', 'ok'),
  ])
  const frontend = span(clientId, '', 'GET /orders/7', 3, 0, 20, [
    attr('graphmap.component', 'frontend'), attr('graphmap.request.order_id', 7),
    attr('graphmap.response.status', 'ok'), attr('graphmap.response.item_count', 1),
  ])
  assert.equal((await send('backend', backend)).status, 200)
  const compressed = gzipSync(JSON.stringify(batch('frontend', frontend)))
  assert.equal((await fetch(capture.connection.endpoint, { method: 'POST',
    headers: { ...headers(capture.connection), 'content-encoding': 'gzip', origin: 'http://localhost:5173' },
    body: compressed })).status, 200)
  flow = await registry.flow('one', traceId)
  assert.equal(flow.trace.span_count, 3)
  assert.equal(flow.trace.duration_ms, 20)
  const task = { steps: [{ files: ['backend/handler.js'] }], startedAt: Number(now / 1000000n), endedAt: Number(now / 1000000n) + 10 }
  assert.deepEqual(registry.related('one', task), [{ traceId, path: 'backend/handler.js', line: 2, durationMs: 20 }])
  assert.deepEqual(registry.related('two', task), [])
  assert.deepEqual(registry.related('one', { ...task, startedAt: task.startedAt + 3 }), [])
  assert.deepEqual(registry.related('one', { ...task, steps: [] }), [])
  assert.equal(flow.trace.missing_parents, 0)
  assert.deepEqual(flow.nodes.map(node => [node.kind, node.runtime.offset_ms, node.runtime.duration_ms]), [
    ['frontend', 0, 20], ['backend', 2, 13], ['database', 5, 7],
  ])
  const handler = flow.nodes[1]
  assert.equal(handler.file, 'backend/handler.js')
  assert.equal(handler.marks[0].line, 2)
  assert.ok(handler.rows.some(row => row.text.includes('const row = query()')))
  assert.deepEqual(flow.nodes[2].runtime.request, { order_id: 7 })
  assert.deepEqual(flow.nodes[2].runtime.response, { item_count: 1 })
  assert.equal(flow.nodes[2].name, 'SQL SELECT')
  assert.equal(flow.edges.every(edge => edge.confidence === 'OBSERVED' && edge.response.observed), true)
  assert.equal(flowLinks(flow, 'response').length, 2)
  assert.ok(!JSON.stringify(flow).includes('SELECT secret'))
  assert.ok(!JSON.stringify(flow).includes(capture.connection.token))
  const revision = flow.trace.revision
  await send('database', db)
  assert.equal((await registry.flow('one', traceId)).trace.revision, revision)
  assert.equal((await fetch(capture.connection.endpoint, { method: 'POST',
    headers: { ...headers(capture.connection), origin: 'https://other.invalid' }, body: '{}' })).status, 403)
  assert.equal((await fetch(capture.connection.endpoint, { method: 'POST',
    headers: headers(other.connection), body: '{}' })).status, 403)
  assert.equal((await fetch(capture.connection.endpoint, { method: 'OPTIONS',
    headers: { origin: 'http://localhost:5173' } })).status, 204)
  const stopped = await registry.stop('one')
  assert.equal(stopped.active, false)
  assert.equal(stopped.connection, null)
  assert.equal(stopped.traces.length, 1)
})

// Encode a minimal real proto3 ExportTraceServiceRequest using the OTLP field
// numbers. This fixture also exercises fixed64 timestamps and signed values.
function v(value) {
  const bytes = []
  for (let n = BigInt(value); ; n >>= 7n) {
    bytes.push(Number(n & 127n) | (n > 127n ? 128 : 0))
    if (n <= 127n) return Buffer.from(bytes)
  }
}
function field(number, bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  return Buffer.concat([v(number * 8 + 2), v(data.length), data])
}
function integer(number, value) { return Buffer.concat([v(number * 8), v(value)]) }
function fixed(number, value) {
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value)
  return Buffer.concat([v(number * 8 + 1), bytes])
}
function keyValue(key, value) { return Buffer.concat([field(1, key), field(2, value)]) }
test('links binary OTLP spans with W3C IDs and drops unconfirmed carriers on capture restart', async t => {
  const registry = createRuntimeTraceRegistry()
  t.after(() => registry.dispose())
  const scope = { sessionId: 'session', turnSeq: 1, startedAt: Date.now(), callId: 'tests', runner: 'pytest' }
  const step = { id: 'tool:3', name: 'bash', callId: scope.callId, testRunner: scope.runner }
  const report = { projectId: 'project', ...scope, steps: [step] }
  await registry.start('project', '/repo')
  const stale = registry.beginTest('project', scope)
  await registry.stop('project')
  const { connection } = await registry.start('project', '/repo')
  const fresh = registry.beginTest('project', scope)
  for (const carrier of [stale, fresh]) {
    const [, id, parent] = carrier.traceparent.split('-')
    const start = BigInt(Date.now()) * 1000000n
    const span = Buffer.concat([
      field(1, Buffer.from(id, 'hex')), field(2, Buffer.from(backendId, 'hex')), field(4, Buffer.from(parent, 'hex')),
      field(5, 'GET /orders'), integer(6, 2), fixed(7, start), fixed(8, start + 4500000n),
    ])
    const response = await fetch(connection.endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-protobuf', [connection.header]: connection.token },
      body: field(1, field(2, field(2, span))),
    })
    assert.equal(response.status, 200)
    await response.arrayBuffer()
  }
  registry.finishTest('project', scope, Date.now(), 'ok')
  const links = registry.exact('project', report)
  assert.equal(links.length, 1)
  assert.equal(links[0].traceId, fresh.traceparent.split('-')[1])
  assert.equal(links[0].parentSpanId, fresh.traceparent.split('-')[2])
  assert.equal(links[0].spanId, backendId)
})

test('Receives OTLP HTTP protobuf and reports rejection without exposing body data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'graph-otlp-')), registry = createRuntimeTraceRegistry()
  t.after(async () => { await registry.dispose(); await rm(root, { recursive: true, force: true }) })
  const capture = await registry.start('project', root, { fields: 'count, status' })
  const raw = Buffer.concat([
    field(1, Buffer.from(traceId, 'hex')), field(2, Buffer.from(clientId, 'hex')),
    field(5, 'query'), integer(6, 3), fixed(7, now), fixed(8, now + 4500000n),
    field(9, keyValue('graphmap.request.count', integer(3, 42))),
    field(9, keyValue('graphmap.response.status', field(1, 'user@example.com'))),
    field(15, integer(3, 2)),
  ])
  const resource = field(1, keyValue('service.name', field(1, 'protobuf-service')))
  const request = field(1, Buffer.concat([field(1, resource), field(2, field(2, raw))]))
  const options = { method: 'POST', headers: { 'content-type': 'application/x-protobuf', [capture.connection.header]: capture.connection.token } }
  const response = await fetch(capture.connection.endpoint, { ...options, body: request })
  assert.equal(response.status, 200)
  assert.equal((await response.arrayBuffer()).byteLength, 0)
  const flow = await registry.flow('project', traceId)
  assert.equal(flow.nodes[0].runtime.service, 'protobuf-service')
  assert.equal(flow.trace.duration_ms, 4.5)
  assert.equal(flow.trace.errors, 1)
  assert.deepEqual(flow.nodes[0].runtime.request, { count: 42 })
  assert.deepEqual(flow.nodes[0].runtime.response, { status: '[redacted]' })
  assert.equal((await fetch(capture.connection.endpoint, { ...options, body: Buffer.from([255]) })).status, 400)
  const invalid = await fetch(capture.connection.endpoint, { method: 'POST', headers: headers(capture.connection),
    body: JSON.stringify(batch('bad', { ...span(clientId, '', 'invalid', 3, 10, 5), spanId: '0000000000000000' })) })
  assert.equal(invalid.status, 200)
  assert.equal((await invalid.json()).partialSuccess.rejectedSpans, '1')
})

test('Runtime capture settings use the signal-specific OTLP endpoint and measured duration units', () => {
  const settings = otlpSettings({ endpoint: 'http://127.0.0.1:1234/v1/traces', header: 'x-graph-map-token', token: 'example' })
  assert.ok(settings.includes("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT='http://127.0.0.1:1234/v1/traces'"))
  assert.ok(settings.includes('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf'))
  assert.equal(formatDuration(0.125), '0.125 ms')
  assert.equal(formatDuration(4200), '4.20 s')
})
