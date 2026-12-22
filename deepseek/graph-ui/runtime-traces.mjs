import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { decodeOtlpProtobuf, protobufTraceResponse } from './otlp-traces.mjs'
import { readProjectSource } from './workbench-host.mjs'

const MAX_BODY = 2 * 1024 * 1024
const MAX_BATCH = 1000
const MAX_TRACES = 120
const MAX_SPANS = 6000
const MAX_TRACE_SPANS = 500
const MAX_PENDING_TESTS = MAX_TRACES * 2
const MAX_PROJECTS = 8
const TTL = 30 * 60 * 1000
const HEADER = 'x-graph-map-token'
const kinds = ['UNSPECIFIED', 'INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER']
const statuses = ['UNSET', 'OK', 'ERROR']
const forbiddenField = /(?:password|passwd|secret|token|cookie|authorization|credential|api[_-]?key|private[_-]?key|session[_-]?id|ssn|email|phone|card[_-]?number|address|payload|body|headers|statement|query)/i
const sourceExtension = /\.(?:[cm]?[jt]sx?|pyi?|php|phtml|inc|rb|go|rs|c|h|cc|cpp|cxx|hpp|hh|hxx|java|cs|kt|kts|swift|scala|sc|sql)$/i
const metaKeys = new Set([
  'http.request.method', 'http.method', 'http.route', 'http.response.status_code', 'http.status_code',
  'http.request.body.size', 'http.response.body.size', 'http.request_content_length', 'http.response_content_length',
  'db.system.name', 'db.system', 'db.operation.name', 'db.operation', 'db.namespace', 'db.collection.name',
  'db.response.returned_rows', 'rpc.system', 'rpc.method', 'messaging.system', 'messaging.operation.name', 'error.type',
  'graphmap.instrumentation', 'graphmap.db.query_count', 'graphmap.db.duration_ms',
])

function limitedText(value, max = 256) {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim()
  if (!text || text.length > max) return undefined
  if (/\b(?:bearer\s+|basic\s+[a-z0-9+/=]+|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.|(?:password|token|secret|api[_-]?key)\s*[:=])/i.test(text) ||
      /[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(text)) return '[redacted]'
  return text
}
function scalar(value, depth = 0) {
  if (!value || typeof value !== 'object') return undefined
  if (typeof value.stringValue === 'string') {
    const text = value.stringValue.trim()
    // Payload strings and byte blobs are deliberately excluded from the
    // allowlisted attribute channel, even if an exporter labels them as text.
    if (/^[{[]/.test(text)) return '[redacted]'
    return limitedText(text)
  }
  if (typeof value.boolValue === 'boolean') return value.boolValue
  if (typeof value.intValue === 'string' || typeof value.intValue === 'number') {
    if (!/^-?\d{1,20}$/.test(String(value.intValue))) return undefined
    const number = Number(value.intValue)
    return Number.isSafeInteger(number) ? number : String(value.intValue)
  }
  if (Number.isFinite(value.doubleValue)) return value.doubleValue
  if (depth < 1 && Array.isArray(value.arrayValue?.values)) {
    return value.arrayValue.values.slice(0, 12).map(item => scalar(item, depth + 1)).filter(item => item !== undefined)
  }
}
function attributeMap(attributes) {
  const result = new Map()
  for (const entry of Array.isArray(attributes) ? attributes.slice(0, 256) : []) {
    if (typeof entry?.key !== 'string' || entry.key.length > 200) continue
    const value = scalar(entry.value)
    if (value !== undefined) result.set(entry.key, value)
  }
  return result
}
function identity(value, length) {
  const text = typeof value === 'string' ? value.toLowerCase() : ''
  return text.length === length && /^[a-f0-9]+$/.test(text) && /[1-9a-f]/.test(text) ? text : null
}
function timestamp(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null
  if (!/^\d{1,20}$/.test(String(value))) return null
  const result = BigInt(value)
  return result > 0n && result <= 0xffffffffffffffffn ? result : null
}
function enumeration(value, values, prefix = '') {
  return values[Number(value)] ?? (typeof value === 'string' && values.includes(value.replace(prefix, '')) ? value.replace(prefix, '') : values[0])
}
function fieldNames(value) {
  const items = (Array.isArray(value) ? value : String(value ?? '').split(',')).map(item => String(item).trim()).filter(Boolean)
  if (items.length > 20 || items.some(item => !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(item) || forbiddenField.test(item))) {
    throw new Error('Use up to 20 non-sensitive field names, such as order_id, item_count or status.')
  }
  return [...new Set(items)]
}
function browserOrigin(value) {
  if (!value) return null
  const url = new URL(String(value))
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== String(value).replace(/\/$/, '') || url.username || url.password) {
    throw new Error('Enter a browser origin, such as http://localhost:5173, without a path.')
  }
  return url.origin
}
function sourcePath(root, path) {
  if (typeof path !== 'string' || path.includes('\0') || !sourceExtension.test(path) || path.length > 1024) return null
  const file = relative(root, isAbsolute(path) ? path : resolve(root, path))
  return file && file !== '..' && !file.startsWith('..' + sep) && !isAbsolute(file) ? file.split(sep).join('/') : null
}
function normalizeSpan(raw, resource, capture) {
  if (!raw || typeof raw !== 'object') return null
  const traceId = identity(raw.traceId, 32), spanId = identity(raw.spanId, 16)
  const parent = identity(raw.parentSpanId, 16)
  const start = timestamp(raw.startTimeUnixNano), end = timestamp(raw.endTimeUnixNano)
  if (!traceId || !spanId || parent === spanId || (raw.parentSpanId && !parent) || !start || !end || end < start) return null
  const attrs = attributeMap(raw.attributes)
  const metadata = Object.fromEntries([...attrs].filter(([key, value]) => metaKeys.has(key) && !Array.isArray(value)))
  if (typeof metadata['http.route'] === 'string') metadata['http.route'] = metadata['http.route'].split(/[?#]/)[0]
  for (const key of ['db.operation.name', 'db.operation']) {
    if (typeof metadata[key] !== 'string') continue
    const operation = /^[a-zA-Z][a-zA-Z_.-]{0,40}/.exec(metadata[key].trim())?.[0]
    if (operation) metadata[key] = operation
    else delete metadata[key]
  }
  const data = { request: {}, response: {} }
  for (const field of capture.fields) for (const direction of ['request', 'response']) {
    const value = attrs.get('graphmap.' + direction + '.' + field)
    if (value !== undefined) data[direction][field] = value
  }
  const component = attrs.get('graphmap.component') ?? resource.get('graphmap.component')
  const database = !!(metadata['db.system.name'] || metadata['db.system'] || metadata['db.operation.name'] || metadata['db.operation'] || component === 'database')
  const method = metadata['http.request.method'] ?? metadata['http.method']
  const route = metadata['http.route']
  const operation = metadata['db.operation.name'] ?? metadata['db.operation']
  const rawName = typeof raw.name === 'string' ? raw.name : ''
  const sqlVerb = /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|WITH|EXEC)\b/i.exec(rawName)?.[1]
  const dbLabel = sqlVerb || /sqlite|postgres|mysql|mariadb|mssql|oracle|sql/i.test(String(metadata['db.system.name'] ?? metadata['db.system'] ?? '')) ? 'SQL ' : 'DB '
  const name = limitedText(database ? dbLabel + (operation || sqlVerb?.toUpperCase() || 'operation') :
    method && route ? method + ' ' + String(route).split(/[?#]/)[0] : rawName.split('?')[0], 200) || 'Unnamed span'
  const kind = enumeration(raw.kind, kinds, 'SPAN_KIND_')
  const file = sourcePath(capture.root, attrs.get('graphmap.source.file') ?? attrs.get('code.file.path') ?? attrs.get('code.filepath'))
  const line = Number(attrs.get('graphmap.source.line') ?? attrs.get('code.line.number') ?? attrs.get('code.lineno'))
  return {
    traceId, spanId, parent, start: start.toString(), end: end.toString(), name, kind,
    status: enumeration(raw.status?.code, statuses, 'STATUS_CODE_'),
    service: limitedText(resource.get('service.name'), 160) || 'unknown service',
    language: limitedText(resource.get('telemetry.sdk.language'), 40) || null,
    component: database || component === 'database' ? 'database' : component === 'frontend' || component === 'client' ? 'frontend' : 'backend',
    file: file && Number.isSafeInteger(line) && line > 0 ? file : null,
    line: file && Number.isSafeInteger(line) && line > 0 ? line : null,
    function: limitedText(attrs.get('code.function.name') ?? attrs.get('code.function'), 160),
    metadata, data,
  }
}
function otlpSpans(message, capture) {
  if (!message || !Array.isArray(message.resourceSpans)) throw new Error('Invalid OTLP trace export')
  const spans = []
  let rejected = 0, count = 0
  for (const group of message.resourceSpans) {
    const resource = attributeMap(group?.resource?.attributes)
    for (const scope of Array.isArray(group?.scopeSpans) ? group.scopeSpans : []) {
      for (const raw of Array.isArray(scope?.spans) ? scope.spans : []) {
        count++
        if (count > MAX_BATCH) { rejected++; continue }
        const span = normalizeSpan(raw, resource, capture)
        if (span) spans.push(span)
        else rejected++
      }
    }
  }
  return { spans, rejected }
}
const milliseconds = value => Number(value) / 1e6

function traceSummary(trace) {
  const spans = [...trace.spans.values()]
  let first = BigInt(spans[0].start), last = BigInt(spans[0].end), missing = 0
  const roots = []
  for (const span of spans) {
    const start = BigInt(span.start), end = BigInt(span.end)
    if (start < first) first = start
    if (end > last) last = end
    if (!span.parent) roots.push(span)
    else if (!trace.spans.has(span.parent)) missing++
  }
  const entry = roots.sort((a, b) => BigInt(a.start) < BigInt(b.start) ? -1 : 1)[0] ?? spans[0]
  return { id: trace.id, revision: trace.revision, name: entry.name, service: entry.service,
    span_count: spans.length, start: first.toString(), duration_ms: milliseconds(last - first),
    updated: trace.updated, missing_parents: missing, truncated: trace.truncated,
    errors: spans.filter(span => span.status === 'ERROR').length }
}

function sameTest(test, task, callId, runner) {
  return test.sessionId === task.sessionId && test.turnSeq === task.turnSeq && test.startedAt === task.startedAt &&
    test.callId === callId && test.runner === runner
}

class TraceStore {
  traces = new Map()
  pendingTests = new Map()
  revision = 0
  spanCount = 0
  listCache = { revision: -1, traces: [] }
  constructor(onCorrelated) { this.onCorrelated = onCorrelated }
  remove(id) {
    const trace = this.traces.get(id)
    if (!trace) return
    this.spanCount -= trace.spans.size
    this.traces.delete(id); this.revision++
  }
  prune(now = Date.now()) {
    for (const [id, test] of this.pendingTests) {
      if (now - test.issued <= TTL && this.pendingTests.size <= MAX_PENDING_TESTS) break
      this.pendingTests.delete(id)
    }
    for (const [id, trace] of this.traces) if (now - trace.updated > TTL) this.remove(id)
    while (this.traces.size > MAX_TRACES || this.spanCount > MAX_SPANS) this.remove(this.traces.keys().next().value)
  }
  issue(scope) {
    const issued = Date.now()
    const traceId = randomBytes(16).toString('hex'), parent = randomBytes(8).toString('hex')
    this.pendingTests.set(traceId, { ...scope, parent, issued })
    this.prune(issued)
    return '00-' + traceId + '-' + parent + '-01'
  }
  finish(scope, at, status) {
    this.prune()
    for (const [traceId, test] of this.pendingTests) {
      if (!sameTest(test, scope, scope.callId, scope.runner) || test.at != null || !Number.isSafeInteger(at) || at < test.issued) continue
      test.at = at
      test.status = status === 'ok' ? 'OK' : ['error', 'cancelled'].includes(status) ? 'ERROR' : 'UNSET'
      this.attachTest(this.traces.get(traceId), test)
    }
    this.prune()
  }
  // The tool may finish before a batched OTLP export arrives, or vice versa.
  // Only materialize its measured interval once both sides attest the link.
  attachTest(trace, test) {
    if (!trace || !test?.at || trace.spans.size >= MAX_TRACE_SPANS || trace.spans.has(test.parent)) return
    const child = [...trace.spans.values()].find(span => span.parent === test.parent)
    if (!child) return
    this.pendingTests.delete(trace.id)
    trace.test = { ...test, child: child.spanId }
    trace.spans.set(test.parent, {
      traceId: trace.id, spanId: test.parent, parent: null,
      start: String(BigInt(test.issued) * 1000000n), end: String(BigInt(test.at) * 1000000n),
      name: test.runner + ' test', kind: 'INTERNAL', status: test.status, service: 'DeepSeek Harness',
      component: 'frontend', file: null, line: null, metadata: { 'graphmap.instrumentation': 'shell-test' },
      data: { request: {}, response: {} },
    })
    this.spanCount++; trace.revision++; this.revision++
    // Removing the pending context above makes this a one-shot transition.
    // Notify after the batch, without holding up either the export or the test.
    if (this.onCorrelated) {
      const { sessionId, turnSeq, startedAt, callId } = test
      void Promise.resolve().then(() => this.onCorrelated({ sessionId, turnSeq, startedAt, callId, traceId: trace.id }))
        .catch(() => { /* An observer failure cannot invalidate accepted telemetry. */ })
    }
  }
  ingest(spans) {
    let rejected = 0
    const now = Date.now()
    this.prune(now)
    for (const span of spans) {
      let trace = this.traces.get(span.traceId)
      const test = this.pendingTests.get(span.traceId)
      // The receiver cannot replace a locally issued parent or re-parent a
      // confirmed child by sending a later batch with the same span identity.
      if (span.spanId === (test ?? trace?.test)?.parent ||
          span.spanId === trace?.test?.child && span.parent !== trace.test.parent) { rejected++; continue }
      if (!trace) {
        trace = { id: span.traceId, spans: new Map(), revision: 0, updated: now, truncated: false }
        this.traces.set(span.traceId, trace)
      }
      const previous = trace.spans.get(span.spanId)
      if (previous && JSON.stringify(previous) === JSON.stringify(span)) continue
      // Reserve a slot for a pending test interval if a large batch arrives first.
      if (!previous && trace.spans.size >= MAX_TRACE_SPANS - (test ? 1 : 0)) {
        rejected++
        if (!trace.truncated) { trace.truncated = true; trace.revision++; this.revision++ }
        continue
      }
      if (!previous) this.spanCount++
      trace.spans.set(span.spanId, span); trace.updated = now; trace.revision++; this.revision++
      if (span.parent === test?.parent) this.attachTest(trace, test)
      // LRU by last new span, so a recently updated trace survives eviction.
      this.traces.delete(trace.id); this.traces.set(trace.id, trace)
    }
    this.prune(now)
    return rejected
  }
  list() {
    this.prune()
    if (this.listCache.revision !== this.revision) {
      this.listCache = { revision: this.revision, traces: [...this.traces.values()].reverse().map(traceSummary) }
    }
    return this.listCache.traces
  }
}

function authenticate(header, token) {
  return typeof token === 'string' && typeof header === 'string' && /^[a-f0-9]{64}$/.test(header) &&
    timingSafeEqual(Buffer.from(header), Buffer.from(token))
}
async function requestBytes(req) {
  const length = Number(req.headers['content-length'] || 0)
  if (length > MAX_BODY) throw new RangeError('OTLP export too large')
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_BODY) throw new RangeError('OTLP export too large')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  const encoding = req.headers['content-encoding']
  if (!encoding || encoding === 'identity') return bytes
  if (encoding !== 'gzip') throw new Error('Unsupported OTLP content encoding')
  return gunzipSync(bytes, { maxOutputLength: MAX_BODY })
}
function receiver(capture) {
  return createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const finish = (status, type, body) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end(body)
    }
    if (req.url !== '/v1/traces') return finish(404, 'text/plain', 'Not found')
    const origin = req.headers.origin
    if (origin && !capture.origins.includes(origin)) return finish(403, 'text/plain', 'Browser origin is not enabled')
    if (origin) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'Origin')
      res.setHeader('access-control-allow-methods', 'POST, OPTIONS')
      res.setHeader('access-control-allow-headers', 'content-type, content-encoding, ' + HEADER)
      res.setHeader('access-control-allow-private-network', 'true')
    }
    if (req.method === 'OPTIONS' && origin) return finish(204, 'text/plain', '')
    if (req.method !== 'POST') return finish(405, 'text/plain', 'POST required')
    if (!authenticate(req.headers[HEADER], capture.token)) return finish(403, 'text/plain', 'Invalid capture token')
    const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (!['application/json', 'application/x-protobuf'].includes(type)) return finish(415, 'text/plain', 'OTLP HTTP JSON or protobuf required')
    try {
      const bytes = await requestBytes(req)
      const message = type === 'application/json' ? JSON.parse(bytes.toString('utf8')) : decodeOtlpProtobuf(bytes)
      const { spans, rejected } = otlpSpans(message, capture)
      const dropped = rejected + capture.store.ingest(spans)
      return finish(200, type, type === 'application/json' ?
        JSON.stringify(dropped ? { partialSuccess: { rejectedSpans: String(dropped), errorMessage: 'Invalid or over-limit spans' } } : {}) :
        protobufTraceResponse(dropped))
    } catch (error) {
      req.resume()
      return finish(error instanceof RangeError ? 413 : 400, 'text/plain', 'Invalid or oversized OTLP export')
    }
  })
}

async function closeServer(capture) {
  if (!capture.server) return
  const server = capture.server
  capture.server = null; capture.token = null
  await new Promise(done => { server.close(done); server.closeAllConnections() })
}

async function attachCode(readSource, span) {
  if (!span.file || !span.line) return { file: null, line: null, rows: [], marks: [] }
  const source = await readSource(span.file, span.line)
  if (!source || source.line !== span.line) return { file: null, line: null, rows: [], marks: [] }
  return { file: span.file, line: span.line,
    rows: source.lines.map((text, index) => ({ line: source.firstLine + index, text: text.slice(0, 800) }))
      .filter(row => Math.abs(row.line - span.line) <= 3),
    marks: [{ line: span.line, roles: [span.component === 'database' ? 'database' : 'request'],
      labels: ['Reported runtime source location'] }] }
}

async function runtimeFlow(trace, root) {
  const summary = traceSummary(trace), start = BigInt(summary.start)
  const spans = new Map(trace.spans)
  for (const span of trace.spans.values()) {
    if (span.parent && !spans.has(span.parent)) spans.set(span.parent, { spanId: span.parent, missing: true, parent: null })
  }
  const children = Map.groupBy(spans.values(), span => span.parent)
  const depth = new Map()
  function visit(base) {
    const queue = [base]; depth.set(base.spanId, 0)
    for (let i = 0; i < queue.length; i++) {
      for (const child of children.get(queue[i].spanId) ?? []) {
        if (depth.has(child.spanId)) continue
        depth.set(child.spanId, depth.get(queue[i].spanId) + 1); queue.push(child)
      }
    }
  }
  for (const span of children.get(null) ?? []) if (!depth.has(span.spanId)) visit(span)
  for (const span of spans.values()) if (!depth.has(span.spanId)) visit(span)
  const nodes = []
  const sourceCache = new Map()
  function readSource(file, line) {
    const key = JSON.stringify([file, line])
    if (!sourceCache.has(key)) sourceCache.set(key, readProjectSource(root, file, line))
    return sourceCache.get(key)
  }
  // Bounded batches avoid hundreds of concurrent filesystem reads.
  const entries = [...spans.values()]
  for (let offset = 0; offset < entries.length; offset += 16) {
    nodes.push(...await Promise.all(entries.slice(offset, offset + 16).map(async span => {
      const d = depth.get(span.spanId)
      if (span.missing) return { id: span.spanId, depth: d, kind: 'unresolved', name: 'Parent span not received', file: null,
        line: null, rows: [], marks: [], runtime: { missing: true } }
      const code = await attachCode(readSource, span)
      const kind = span.component === 'backend' && !span.parent && span.kind === 'CLIENT' ? 'frontend' : span.component
      return { id: span.spanId, depth: d, kind, name: span.name, language: span.language, ...code,
        runtime: { service: span.service, span_kind: span.kind, status: span.status, function: span.function,
          offset_ms: milliseconds(BigInt(span.start) - start), duration_ms: milliseconds(BigInt(span.end) - BigInt(span.start)),
          metadata: span.metadata, request: span.data.request, response: span.data.response } }
    })))
  }
  const byId = new Map(nodes.map(node => [node.id, node]))
  const edges = []
  for (const span of trace.spans.values()) {
    if (!span.parent) continue
    const parent = spans.get(span.parent), from = byId.get(span.parent), to = byId.get(span.spanId)
    const kind = span.component === 'database' ? 'database' : span.metadata['http.request.method'] || span.metadata['http.method'] ||
      span.kind === 'SERVER' || span.kind === 'CLIENT' ? 'api' : 'call'
    const edge = { id: span.parent + '-' + span.spanId, from: span.parent, to: span.spanId, kind,
      source_line: from.line, target_line: to.line, label: span.name, confidence: 'OBSERVED',
      runtime: { duration_ms: to.runtime.duration_ms, request: span.data.request, response: span.data.response } }
    if (!parent.missing && !['PRODUCER', 'CONSUMER'].includes(span.kind) && !['PRODUCER', 'CONSUMER'].includes(parent.kind)) {
      const reportedResponse = Object.keys(span.data.response).length || span.metadata['http.response.status_code'] !== undefined ||
        span.metadata['http.status_code'] !== undefined || span.metadata['db.response.returned_rows'] !== undefined
      edge.response = { from_lines: [to.line], to_line: from.line, observed: true,
        label: reportedResponse ? 'Response reported' : 'Span completed' }
    }
    edges.push(edge)
  }
  const reachable = new Set(nodes.filter(node => node.kind === 'database').map(node => node.id))
  const incoming = Map.groupBy(edges, edge => edge.to), pending = [...reachable]
  for (let index = 0; index < pending.length; index++) for (const edge of incoming.get(pending[index]) ?? []) {
    edge.database_path = true
    if (!reachable.has(edge.from)) { reachable.add(edge.from); pending.push(edge.from) }
  }
  for (const node of nodes) node.database_path = reachable.has(node.id)
  nodes.sort((a, b) => a.depth - b.depth || (a.runtime.offset_ms ?? -1) - (b.runtime.offset_ms ?? -1))
  return { available: true, runtime: true, trace: summary, request: { route: summary.name },
    nodes, edges, start: nodes[0]?.id, truncated: summary.truncated, total: edges.length }
}

export function createRuntimeTraceRegistry({ onCorrelated } = {}) {
  const captures = new Map()
  let operations = Promise.resolve(), disposed = false
  const serialize = operation => {
    const result = operations.then(operation)
    operations = result.catch(() => {})
    return result
  }
  function status(id) {
    const capture = captures.get(id)
    if (!capture) return { available: true, active: false, traces: [], revision: 0 }
    const traces = capture.store.list()
    return { available: true, active: !!capture.server, revision: capture.store.revision, traces,
      fields: capture.fields, origin: capture.origin, origins: capture.origins,
      connection: capture.server ? { endpoint: 'http://127.0.0.1:' + capture.server.address().port + '/v1/traces',
        header: HEADER, token: capture.token } : null }
  }
  return {
    status,
    beginTest(id, scope, workdir) {
      const capture = captures.get(id)
      if (!capture?.server || disposed) return
      if (workdir) {
        const path = relative(capture.root, resolve(capture.root, workdir))
        if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return
      }
      const origins = capture.origins.filter(origin => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname))
      return { traceparent: capture.store.issue(scope), origins }
    },
    finishTest(id, scope, at, status) { captures.get(id)?.store.finish(scope, at, status) },
    exact(id, report) {
      const store = captures.get(id)?.store
      if (!store || id !== report.projectId) return []
      const calls = new Map()
      for (const step of report.steps) {
        if (step.callId) calls.set(step.callId, calls.has(step.callId) ? null : step)
      }
      const links = []
      for (const trace of store.list()) {
        const test = store.traces.get(trace.id).test
        if (!test) continue
        const step = calls.get(test.callId)
        if (step?.name !== 'bash' || !sameTest(test, report, step.callId, step.testRunner)) continue
        links.push({ stepId: step.id, callId: step.callId, traceId: trace.id, spanId: test.child,
          parentSpanId: test.parent, durationMs: trace.duration_ms, errors: trace.errors, spanCount: trace.span_count })
      }
      return links
    },
    // Same project, source file and time window are navigation hints only.
    // Do not export span contents or treat this overlap as a causal edge.
    related(id, { steps, startedAt, endedAt }) {
      const store = captures.get(id)?.store
      if (!store) return []
      const paths = new Set(steps.flatMap(step => step.files ?? []))
      if (!paths.size) return []
      const matches = [], until = endedAt ?? Date.now()
      for (const trace of store.list()) {
        if (store.traces.get(trace.id).test || store.pendingTests.has(trace.id)) continue
        for (const span of store.traces.get(trace.id).spans.values()) {
          if (!paths.has(span.file)) continue
          const at = Number(BigInt(span.start) / 1000000n)
          if (at < startedAt || at > until) continue
          matches.push({ traceId: trace.id, path: span.file, line: span.line, durationMs: trace.duration_ms })
          break
        }
      }
      return matches
    },
    start(id, root, options = {}) {
      return serialize(async () => {
        if (disposed) throw new Error('Trace receiver is closed')
        let capture = captures.get(id)
        if (capture?.server) return status(id)
        const fields = fieldNames(options.fields), origin = browserOrigin(options.origin)
        const origins = [...new Set([origin, ...(options.origins ?? []).map(browserOrigin)].filter(Boolean))]
        if (!capture && captures.size >= MAX_PROJECTS) {
          const inactive = [...captures].find(([, candidate]) => !candidate.server)
          if (!inactive) throw new Error('Stop another project capture before starting this one.')
          captures.delete(inactive[0])
        }
        capture ??= { root, store: new TraceStore(onCorrelated && (event => {
          if (!disposed) return onCorrelated({ projectId: id, root, ...event })
        })) }
        capture.store.pendingTests.clear()
        Object.assign(capture, { fields, origin, origins, token: randomBytes(32).toString('hex') })
        const server = receiver(capture)
        await new Promise((resolveListen, rejectListen) => {
          server.once('error', rejectListen)
          server.listen(0, '127.0.0.1', () => { server.off('error', rejectListen); resolveListen() })
        })
        server.on('error', () => { void closeServer(capture) })
        server.unref(); capture.server = server; captures.set(id, capture)
        return status(id)
      })
    },
    stop(id) { return serialize(async () => { const capture = captures.get(id); if (capture) await closeServer(capture); return status(id) }) },
    async flow(id, traceId) {
      const capture = captures.get(id)
      capture?.store.prune()
      const trace = capture?.store.traces.get(identity(traceId, 32))
      if (!trace) return { available: false, reason: 'This trace has expired or has not arrived.' }
      return runtimeFlow({ ...trace, spans: new Map(trace.spans) }, capture.root)
    },
    dispose() {
      disposed = true
      return serialize(async () => { await Promise.all([...captures.values()].map(closeServer)); captures.clear() })
    },
  }
}
