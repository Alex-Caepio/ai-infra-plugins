// A request flow is a static call graph rooted at one indexed HTTP call (or
// handler). Table access is a terminal operation, never a call to another
// component that happens to use the same table.
const maxNodes = 400
const maxEdges = 2000
const callable = new Set(['method', 'function', 'constructor', 'lambda', 'closure'])
const keyOf = fact => JSON.stringify([fact.kind, fact.file_path, fact.source_symbol, fact.line, fact.target])
const symbolKey = symbol => JSON.stringify([symbol.file, symbol.id ?? null])
const contractName = fact => fact.target.replace(/^route:/, '')

function routeParts(target) {
  const match = /^route:([^ ]+) (\/.*)$/.exec(target)
  return match && { verb: match[1], segments: match[2].split('/').filter(Boolean) }
}

function segmentMatches(left, right) {
  if (left === right || left === '{param}' || right === '{param}') return true
  const fits = (pattern, literal) => {
    const parts = pattern.split('{param}')
    return parts.length === 2 && literal.startsWith(parts[0]) && literal.endsWith(parts[1]) &&
      literal.length >= parts[0].length + parts[1].length
  }
  return fits(left, right) || fits(right, left)
}

function routeMatcher(providers) {
  const byLength = new Map()
  for (const fact of providers) {
    const route = routeParts(fact.target)
    if (!route) continue
    const options = byLength.get(route.segments.length) ?? []
    options.push({ fact, route })
    byLength.set(route.segments.length, options)
  }
  return client => {
    const route = routeParts(client.target)
    if (!route) return []
    let best = -1, matches = []
    for (const endpoint of byLength.get(route.segments.length) ?? []) {
      const { verb, segments } = endpoint.route
      if (verb !== route.verb && verb !== '*' && route.verb !== '*') continue
      if (!segments.every((part, index) => segmentMatches(part, route.segments[index]))) continue
      const score = 2 * segments.filter(part => !part.includes('{param}')).length + Number(verb === route.verb)
      if (score > best) { best = score; matches = [] }
      if (score === best) matches.push(endpoint.fact)
    }
    const origin = /https?:\/\/([^/\s"'\x60)]+)/i.exec(client.evidence)?.[1]
    const local = !origin || /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?$/i.test(origin)
    const certain = matches.length === 1 && route.verb !== '*' &&
      !route.segments.some(segment => segment.includes('{param}')) && local
    return matches.map(fact => ({ fact, confidence: certain ? 'EXTRACTED' : 'INFERRED' }))
  }
}

function tableMatcher(definitions) {
  const exact = Map.groupBy(definitions, fact => fact.target.toLowerCase())
  const byShort = Map.groupBy([...exact.keys()], name => name.split('.').at(-1))
  return target => {
    const name = target.toLowerCase()
    if (exact.has(name)) return exact.get(name)
    const short = name.split('.').at(-1)
    const aliases = byShort.get(short) ?? []
    // A qualified name can only fall back to an unqualified definition.
    if (name.includes('.')) return exact.get(short) ?? []
    return aliases.length === 1 ? exact.get(aliases[0]) : []
  }
}

function responseLines(body) {
  if (!body) return []
  const result = []
  for (const [index, raw] of body.lines.entries()) {
    const text = raw.trim()
    if (/^(?:\/\/|#|\/\*|\*|--)/.test(text)) continue
    if (/(?:^|[;{}])\s*(?:return|yield)\b/.test(text) ||
        /^(?:return\s+)?(?:res|response|reply|ctx|c|w)\s*(?:\.|->)\s*(?:json|send|end|write|writeJson|JSON|Send|SendString|Write|WriteHeader|Respond)\s*\(/.test(text)) {
      result.push(body.firstLine + index)
    }
  }
  return result
}

// The assigned value of a request or call can be consumed on later lines.
// Follow simple local assignments within the indexed body and stop when the
// binding is overwritten. These are possible response uses, not runtime data.
function markResponseUses(node, body) {
  if (!body) return
  const bindingOf = text => /^\s*(?:(?:const|let|var|auto|val)\s+)?([$A-Za-z_][\w$]*)(?:\s*[:,]\s*[^=]+)?\s*(?::=|=(?!=))/.exec(text)
  const bindings = new Map()
  for (const [index, raw] of body.lines.entries()) {
    const text = raw.trim()
    if (/^(?:\/\/|#|\/\*|\*|--)/.test(text)) continue
    const number = body.firstLine + index
    const assigned = bindingOf(text)
    const rhs = assigned ? text.slice(assigned[0].length) : text
    const used = [...new Set(rhs.match(/[$A-Za-z_][\w$]*/g) ?? [])].filter(token => bindings.has(token))
    const origins = new Set(used.flatMap(token => [...bindings.get(token)]))
    if (origins.size) {
      mark(node, number, 'response', 'Possible use of ' + used.join(', '))
      for (const origin of origins) {
        if (!node.responseUses.has(origin)) node.responseUses.set(origin, [])
        node.responseUses.get(origin).push(number)
      }
    }
    if (assigned) {
      const entry = node.marks.get(number)
      if (entry?.roles.has('request') || entry?.roles.has('database')) origins.add(number)
      if (origins.size) bindings.set(assigned[1], origins)
      else bindings.delete(assigned[1])
    }
  }
}

function codeFor(node, helpers, includeFull) {
  const { readLines, symbolBody } = helpers
  const lines = node.file ? readLines(node.file) : null
  const firstAnchor = [...node.marks.keys()].sort((a, b) => a - b)[0]
  const body = node.symbolInfo && (callable.has(node.symbolInfo.kind) || ['table', 'view'].includes(node.symbolInfo.kind))
    ? symbolBody(readLines, node.symbolInfo, node.symbolInfo.line || firstAnchor, true) : null
  node.response_lines = node.kind === 'database' ? [] : responseLines(body)
  for (const line of node.response_lines) mark(node, line, 'response', 'Possible return or response')
  if (node.kind !== 'database') markResponseUses(node, body)
  const selected = new Set()
  const anchors = [...node.marks.keys()]
  const first = body ? Math.min(body.firstLine, ...anchors) : 1
  const last = body ? Math.max(body.firstLine + body.lines.length - 1, ...anchors) : Number.MAX_SAFE_INTEGER
  for (const line of node.marks.keys()) {
    for (let offset = -2; offset <= 2; offset++) {
      if (line + offset >= first && line + offset <= last) selected.add(line + offset)
    }
  }
  node.rows = [...selected].sort((a, b) => a - b)
    .filter(line => lines?.[line - 1] !== undefined || node.marks.has(line))
    .map(line => ({ line, text: lines?.[line - 1]?.slice(0, 800) ?? null }))
  const full = body && body.lines.length <= 160 && body.lines.reduce((sum, line) => sum + line.length, 0) <= 12000
    ? body : null
  if (includeFull && full) node.body = { firstLine: full.firstLine, lines: full.lines }
}

function mark(node, line, role, label) {
  if (!Number.isSafeInteger(line) || line < 1) return
  let entry = node.marks.get(line)
  if (!entry) { entry = { line, roles: new Set(), labels: new Set() }; node.marks.set(line, entry) }
  entry.roles.add(role)
  if (label) entry.labels.add(label)
}

const factSymbol = (resolve, fact) => resolve.source({
  source_file: fact.file_path, source_symbol: fact.source_symbol, line: fact.line,
})

export function readRequestFlow(db, query, helpers) {
  const { safePath, resolve, codeLanguage, parsePlace, matches, edgeSelection, supportsTargetAnchor, uniqueEdges, testFilter } = helpers
  const unavailable = reason => ({ available: false, reason, requests: [], nodes: [], edges: [], total: 0 })
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ir_semantic_edges' AND type='table'").get()) {
    return unavailable('Refresh the project index to discover HTTP and SQL contracts.')
  }
  const factColumns = 'file_path, kind, target, source_symbol, line, evidence'
  const factOrder = 'file_path, line, target, source_symbol'
  const exclude = query.notests === '1' ? testFilter(db) : null
  const accepted = fact => safePath(fact.file_path) && Number.isSafeInteger(fact.line) && fact.line > 0 &&
    !exclude?.({ source_file: fact.file_path, target_file: fact.file_path, source_symbol: fact.source_symbol, target_symbol: fact.source_symbol })
  const facts = kind => db.prepare(`SELECT ${factColumns} FROM ir_semantic_edges WHERE kind=? ORDER BY ${factOrder}`)
    .all(kind).filter(accepted)
  const providers = facts('exposes_route')
  const clients = facts('calls_route')
  const matchRoute = routeMatcher(providers)
  const scope = parsePlace(query.scope, query.symbol)
  if (scope.file && !safePath(scope.file)) return unavailable('Invalid request scope.')
  resolve.identify(scope)

  if (query.mode === 'requests') {
    const requests = [], covered = new Set()
    const filter = (query.q ?? '').trim().toLowerCase()
    const offset = Math.max(0, Number.parseInt(query.offset, 10) || 0)
    const limit = 100
    let total = 0
    function list(fact, targets) {
      const symbol = factSymbol(resolve, fact)
      const endpoint = fact.kind === 'exposes_route'
      const locations = targets.map(({ fact }) => factSymbol(resolve, fact))
      if (scope.file && !matches(scope, symbol) && !locations.some(target => matches(scope, target))) return
      if (filter && ![contractName(fact), fact.file_path, symbol.name, ...locations.flatMap(target => [target.file, target.name])]
        .some(value => value.toLowerCase().includes(filter))) return
      if (total++ < offset || requests.length >= limit) return
      requests.push({ id: keyOf(fact), route: contractName(fact), file: fact.file_path, line: fact.line,
        symbol: symbol.name, endpoint_only: endpoint, language: codeLanguage(fact.file_path),
        handlers: endpoint ? 1 : targets.length })
    }
    for (const client of clients) {
      const targets = matchRoute(client)
      for (const { fact } of targets) covered.add(keyOf(fact))
      list(client, targets)
    }
    for (const provider of providers) if (!covered.has(keyOf(provider))) list(provider, [])
    return { available: true, requests, total, offset, limit }
  }

  const request = [...clients, ...providers].find(fact => keyOf(fact) === query.request)
  if (!request) return unavailable('This request has changed. Select it again from the current index.')
  const maxDepth = Math.min(48, Math.max(1, Number.parseInt(query.depth, 10) || 24))
  const nodes = new Map(), edges = [], edgeKeys = new Set(), queue = []
  const semanticByFile = new Map(), callsByFile = new Map(), visited = new Set()
  const tables = tableMatcher(facts('defines_table'))
  const readFacts = db.prepare(`SELECT ${factColumns} FROM ir_semantic_edges WHERE file_path=?
    AND kind IN ('calls_route','reads_table','writes_table') ORDER BY ${factOrder}`)
  const calls = db.prepare(`SELECT rowid, ${edgeSelection(supportsTargetAnchor(db))}, confidence FROM ir_edges
    WHERE source_file=? AND relation='calls' AND (context IS NULL OR context NOT LIKE 'bridge:api|%')
    ORDER BY source_file, line, target_file, target_symbol, relation, source_symbol, context, target_anchor_line, confidence, rowid`)
  let truncated = false, unresolvedCalls = 0

  function nodeFor(key, properties) {
    if (nodes.has(key)) return nodes.get(key)
    if (nodes.size >= maxNodes) { truncated = true; return null }
    const node = { id: key, ...properties, marks: new Map(), responseUses: new Map() }
    nodes.set(key, node)
    return node
  }
  function codeNode(symbol, kind, depth) {
    return nodeFor(symbolKey(symbol), { kind, depth, file: symbol.file, name: symbol.name,
      symbol: symbol.id ?? null, line: symbol.line ?? null, language: codeLanguage(symbol.file), symbolInfo: symbol })
  }
  function link(from, to, { kind, label, sourceLine, targetLine, confidence, evidence, operation }) {
    if (!from || !to) return
    const key = JSON.stringify([from.id, to.id, kind, sourceLine, targetLine, label])
    if (edgeKeys.has(key)) return
    if (edges.length >= maxEdges) { truncated = true; return }
    edgeKeys.add(key)
    const edge = { id: 'e' + edges.length, from: from.id, to: to.id, kind, label,
      source_line: sourceLine, target_line: targetLine ?? null, confidence, evidence, operation }
    edges.push(edge)
    mark(from, sourceLine, kind === 'database' ? 'database' : 'request', label)
    mark(to, targetLine, kind === 'database' ? 'database' : 'entry', label)
    return edge
  }
  function enqueue(node) {
    if (node && !visited.has(node.id)) { visited.add(node.id); queue.push(node) }
  }
  function api(from, fact, depth) {
    const results = matchRoute(fact)
    if (!results.length) {
      const to = nodeFor('unresolved:' + fact.target, { kind: 'unresolved', depth, name: contractName(fact), line: null })
      link(from, to, { kind: 'api', label: contractName(fact), sourceLine: fact.line,
        confidence: 'UNRESOLVED', evidence: fact.evidence })
      return
    }
    for (const { fact: provider, confidence } of results) {
      const symbol = factSymbol(resolve, provider)
      const to = codeNode(symbol, 'backend', depth)
      if (link(from, to, { kind: 'api', label: contractName(provider), sourceLine: fact.line,
        targetLine: provider.line, confidence, evidence: fact.evidence })) enqueue(to)
    }
  }
  function database(from, fact) {
    const table = fact.target.replace(/^table:/, '')
    const schemas = tables(fact.target)
    for (const schema of schemas.length ? schemas : [null]) {
      const symbol = schema && factSymbol(resolve, schema)
      const to = nodeFor('database:' + table + ':' + (schema ? keyOf(schema) : ''), {
        kind: 'database', depth: from.depth + 1, name: table,
        file: schema?.file_path ?? null, symbol: symbol?.id ?? null,
        line: schema?.line ?? null, language: schema ? codeLanguage(schema.file_path) : 'SQL', symbolInfo: symbol,
      })
      link(from, to, { kind: 'database', label: (fact.kind === 'reads_table' ? 'READ ' : 'WRITE ') + table,
        sourceLine: fact.line, targetLine: schema?.line, confidence: schema ? 'INFERRED' : 'EXTRACTED',
        evidence: fact.evidence, operation: fact.kind === 'reads_table' ? 'read' : 'write' })
    }
  }
  function fileFacts(file) {
    if (!semanticByFile.has(file)) semanticByFile.set(file, Map.groupBy(readFacts.all(file).filter(accepted),
      fact => factSymbol(resolve, fact).id ?? null))
    return semanticByFile.get(file)
  }
  function fileCalls(file) {
    if (!callsByFile.has(file)) callsByFile.set(file, Map.groupBy(uniqueEdges(calls.iterate(file), exclude),
      edge => resolve.source(edge).id ?? null))
    return callsByFile.get(file)
  }

  const endpointOnly = request.kind === 'exposes_route'
  const start = codeNode(factSymbol(resolve, request), endpointOnly ? 'backend' : 'frontend', 0)
  mark(start, request.line, endpointOnly ? 'entry' : 'request', contractName(request))
  if (endpointOnly) enqueue(start)
  else api(start, request, 1)
  for (let index = 0; index < queue.length; index++) {
    const from = queue[index]
    if (edges.length >= maxEdges || nodes.size >= maxNodes) { truncated = true; break }
    const factsAtSymbol = fileFacts(from.file).get(from.symbol) ?? []
    for (const fact of factsAtSymbol) {
      if (fact.kind === 'reads_table' || fact.kind === 'writes_table') database(from, fact)
      else if (from.depth < maxDepth) api(from, fact, from.depth + 1)
      else truncated = true
    }
    const outgoing = fileCalls(from.file).get(from.symbol) ?? []
    if (from.depth >= maxDepth) { if (outgoing.length) truncated = true; continue }
    for (const edge of outgoing) {
      const target = resolve.target(edge)
      const definition = target.definition ?? (!target.unresolved ? target : null)
      // Only identifiable callable bodies (or explicit process targets) can
      // prove another step. A class/type or unresolved name is not a call path.
      const process = edge.context?.startsWith('bridge:process|')
      const destination = definition ?? (process && { file: edge.target_file, id: null, kind: 'file', name: edge.target_file, line: edge.target_anchor_line ?? 1 })
      if (!destination || !safePath(destination.file) || (!callable.has(destination.kind) && !process)) {
        unresolvedCalls++; continue
      }
      const to = codeNode(destination, 'backend', from.depth + 1)
      const kind = edge.context?.startsWith('bridge:ffi|') ? 'ffi' : process ? 'process' : 'call'
      if (link(from, to, { kind, label: destination.name, sourceLine: edge.line,
        targetLine: edge.target_anchor_line ?? destination.line, confidence: edge.confidence,
        evidence: edge.context })) enqueue(to)
    }
  }

  // Mark the complete subgraph that reaches a table, including converging
  // branches and cycles. A shared table never implies a call into its writer.
  const incoming = Map.groupBy(edges, edge => edge.to)
  const databaseReach = new Set([...nodes.values()].filter(node => node.kind === 'database').map(node => node.id))
  const pending = [...databaseReach]
  for (let i = 0; i < pending.length; i++) {
    for (const edge of incoming.get(pending[i]) ?? []) {
      edge.database_path = true
      if (!databaseReach.has(edge.from)) { databaseReach.add(edge.from); pending.push(edge.from) }
    }
  }
  let fullBudget = 1024 * 1024
  for (const node of nodes.values()) {
    node.database_path = databaseReach.has(node.id)
    codeFor(node, helpers, fullBudget > 0)
    if (node.body) fullBudget -= node.body.lines.reduce((sum, text) => sum + text.length, 0)
  }
  for (const edge of edges) {
    const target = nodes.get(edge.to)
    if (target.kind === 'unresolved') continue
    const fromLines = target.kind === 'database' || !target.response_lines.length
      ? [edge.target_line] : target.response_lines
    const source = nodes.get(edge.from)
    edge.response = { from_lines: fromLines, to_line: edge.source_line, uses: source.responseUses.get(edge.source_line) ?? [], inferred: true,
      label: edge.kind === 'api' ? 'HTTP response' : edge.kind === 'database' ?
        (edge.operation === 'read' ? 'Rows / result' : 'Write result') : edge.kind === 'process' ? 'Process result' : 'Return value' }
    mark(source, edge.source_line, 'response', edge.response.label)
  }
  return { available: true, request: { id: keyOf(request), route: contractName(request), endpoint_only: endpointOnly,
    file: request.file_path, line: request.line }, start: start.id, truncated, unresolved_calls: unresolvedCalls,
    nodes: [...nodes.values()].map(({ marks, symbolInfo, responseUses, ...node }) => ({
      ...node, marks: [...marks.values()].sort((a, b) => a.line - b.line)
        .map(entry => ({ ...entry, roles: [...entry.roles], labels: [...entry.labels] })),
    })), edges, total: edges.length }
}
