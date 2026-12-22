'use strict'

// Local development adapter for projects without the official Node.js
// auto-instrumentation package. It reports HTTP and node:sqlite boundaries
// through OTLP and propagates context only between configured local services.
const http = require('node:http')
const https = require('node:https')
const { AsyncLocalStorage } = require('node:async_hooks')
const { randomBytes } = require('node:crypto')
const { errorMonitor } = require('node:events')
const { syncBuiltinESMExports } = require('node:module')
const { relative, isAbsolute, sep } = require('node:path')
const { fileURLToPath } = require('node:url')

const endpoint = process.env.GRAPH_MAP_OTLP_ENDPOINT
const token = process.env.GRAPH_MAP_OTLP_TOKEN
if (endpoint && token && !globalThis.__graphMapLocalTracing) {
  globalThis.__graphMapLocalTracing = true
  const storage = new AsyncLocalStorage()
  const send = globalThis.fetch?.bind(globalThis)
  const root = process.env.GRAPH_MAP_PROJECT_ROOT || process.cwd()
  const origins = new Set(JSON.parse(process.env.GRAPH_MAP_TRACE_ORIGINS || '[]'))
  const id = size => randomBytes(size).toString('hex')
  const parentOf = value => {
    const match = /^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$/i.exec(String(value || ''))
    return match && { traceId: match[1].toLowerCase(), spanId: match[2].toLowerCase() }
  }
  const traceparent = span => '00-' + span.traceId + '-' + span.spanId + '-01'
  const pathOnly = value => String(value || '/').split(/[?#]/)[0].slice(0, 180)
  const location = () => {
    for (const row of String(new Error().stack).split('\n').slice(2, 20)) {
      const match = /(?:\(|\s)(file:\/\/[^ )]+|\/[^ )]+):(\d+):\d+\)?$/.exec(row)
      if (!match) continue
      let file
      try { file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1] } catch { continue }
      const path = relative(root, file)
      if (path && !isAbsolute(path) && !path.startsWith('..' + sep) && !path.includes('node_modules') && /\.[cm]?[jt]sx?$/.test(path)) {
        return { 'code.file.path': path, 'code.line.number': Number(match[2]) }
      }
    }
    return {}
  }
  function attribute([key, value]) {
    return { key, value: typeof value === 'number' ? { intValue: String(Math.round(value)) } : { stringValue: String(value) } }
  }
  function start(name, kind, attributes, parent = storage.getStore()) {
    const now = BigInt(Date.now()) * 1000000n
    return { traceId: parent?.traceId || id(16), spanId: id(8), parentSpanId: parent?.spanId || '',
      name, kind, start: now, clock: process.hrtime.bigint(), attributes, ended: false }
  }
  function end(span, attrs = {}, error = false) {
    if (span.ended) return
    span.ended = true
    const finish = span.start + (process.hrtime.bigint() - span.clock)
    if (!send) return
    const body = JSON.stringify({ resourceSpans: [{
      resource: { attributes: [attribute(['service.name', process.env.OTEL_SERVICE_NAME || 'node']), attribute(['telemetry.sdk.language', 'javascript'])] },
      scopeSpans: [{ scope: { name: 'graph-map.local-node' }, spans: [{
        traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId, name: span.name, kind: span.kind,
        startTimeUnixNano: String(span.start), endTimeUnixNano: String(finish), status: { code: error ? 2 : 1 },
        attributes: Object.entries({ ...span.attributes, ...attrs }).map(attribute),
      }] }],
    }] })
    void send(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-graph-map-token': token }, body,
      signal: AbortSignal.timeout(2000) }).then(response => response.body?.cancel()).catch(() => {})
  }
  function local(url) { try { return origins.has(new URL(url).origin) } catch { return false } }
  function serverInstrumentation(Server) {
    const emit = Server.prototype.emit
    Server.prototype.emit = function (event, ...args) {
      const [req, res] = args
      if (event !== 'request' || !req || !res || req.__graphMapSpan) return emit.call(this, event, ...args)
      const method = String(req.method || 'HTTP').toUpperCase(), route = pathOnly(req.url)
      const span = start(method + ' ' + route, 2, { 'http.request.method': method, 'http.route': route }, parentOf(req.headers?.traceparent))
      req.__graphMapSpan = span.spanId
      res.once('finish', () => end(span, { 'http.response.status_code': res.statusCode }, res.statusCode >= 500))
      res.once('close', () => end(span, { 'http.response.status_code': res.statusCode }, !res.writableFinished || res.statusCode >= 500))
      return storage.run(span, () => emit.call(this, event, ...args))
    }
  }
  serverInstrumentation(http.Server)
  serverInstrumentation(https.Server)
  function clientInstrumentation(module, protocol) {
    const original = module.request
    module.request = function (...args) {
      const request = original.apply(this, args)
      const host = request.getHeader('host') || request.host
      const url = protocol + '//' + host + pathOnly(request.path)
      const method = String(request.method || 'GET').toUpperCase()
      if (url === endpoint) return request
      const span = start(method + ' ' + pathOnly(request.path), 3, { 'http.request.method': method, ...location() })
      if (local(url) && !request.getHeader('traceparent') && !request.headersSent) request.setHeader('traceparent', traceparent(span))
      request.once('response', response => {
        response.once('end', () => end(span, { 'http.response.status_code': response.statusCode || 0 }, response.statusCode >= 500))
        response.once('close', () => end(span, { 'http.response.status_code': response.statusCode || 0 }, !response.complete || response.statusCode >= 500))
      })
      request.once(errorMonitor, () => end(span, {}, true))
      request.once('close', () => end(span, {}, !request.res))
      return request
    }
    module.get = function (...args) { const request = module.request(...args); request.end(); return request }
  }
  clientInstrumentation(http, 'http:')
  clientInstrumentation(https, 'https:')
  if (send) {
    globalThis.fetch = function (input, init) {
      let url
      try { url = new URL(input instanceof Request ? input.url : input) } catch { return send(input, init) }
      if (url.href === endpoint) return send(input, init)
      const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
      const span = start(method + ' ' + pathOnly(url.pathname), 3, { 'http.request.method': method, ...location() })
      let settings = init
      if (local(url)) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
        if (!headers.has('traceparent')) headers.set('traceparent', traceparent(span))
        settings = { ...init, headers }
      }
      return send(input, settings).then(response => {
        end(span, { 'http.response.status_code': response.status }, response.status >= 500)
        return response
      }, error => { end(span, {}, true); throw error })
    }
  }
  // The built-in SQLite driver exposes synchronous statement execution.
  // The adapter records only the operation name and result counts.
  try {
    const { DatabaseSync, StatementSync } = require('node:sqlite')
    const statements = new WeakMap()
    const operation = sql => /^\s*([a-z]+)/i.exec(String(sql))?.[1].toUpperCase() || 'EXECUTE'
    const originalPrepare = DatabaseSync.prototype.prepare
    DatabaseSync.prototype.prepare = function (sql, ...args) {
      const statement = originalPrepare.call(this, sql, ...args)
      statements.set(statement, operation(sql))
      return statement
    }
    function sqlCall(original, op, args, receiver) {
      const span = start('SQL ' + op, 3, { 'db.system.name': 'sqlite', 'db.operation.name': op, ...location() })
      try {
        const value = original.apply(receiver, args)
        const rows = Array.isArray(value) ? value.length : value && typeof value === 'object' && typeof value.changes === 'number' ? value.changes : undefined
        end(span, rows === undefined ? {} : { 'db.response.returned_rows': rows })
        return value
      } catch (error) { end(span, {}, true); throw error }
    }
    const originalExec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function (...args) { return sqlCall(originalExec, operation(args[0]), args, this) }
    for (const name of ['get', 'all', 'run']) {
      const original = StatementSync.prototype[name]
      StatementSync.prototype[name] = function (...args) { return sqlCall(original, statements.get(this) || 'EXECUTE', args, this) }
    }
  } catch { /* node:sqlite is unavailable in older Node releases. */ }
  syncBuiltinESMExports()
}
