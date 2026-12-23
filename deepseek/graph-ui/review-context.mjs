import { createHash } from 'node:crypto'

const key = (path, id = null) => JSON.stringify([path, id])
const hash = value => createHash('sha256').update(value).digest('hex')
const callable = new Set(['method', 'function', 'constructor', 'destructor', 'accessor', 'getter', 'setter', 'lambda', 'procedure', 'subroutine'])
const containers = new Set(['class', 'interface', 'trait', 'struct', 'enum', 'union', 'module', 'namespace', 'impl', 'type'])
const validRange = symbol => Number.isSafeInteger(symbol.line) && Number.isSafeInteger(symbol.endLine) &&
  symbol.line > 0 && symbol.endLine >= symbol.line

// The file graph is a superset of every resolved symbol path. Keep these
// captured files available for future reviews without archiving unrelated
// workspace files or depending on the checkout remaining unchanged.
export function reachableReviewFiles(graph, changedPaths) {
  const incoming = new Map(), outgoing = new Map()
  function add(index, from, to) {
    if (!index.has(from)) index.set(from, new Set())
    index.get(from).add(to)
  }
  for (const edge of graph.links ?? []) {
    add(outgoing, edge.source, edge.target)
    add(incoming, edge.target, edge.source)
  }
  const result = new Set(changedPaths)
  for (const index of [incoming, outgoing]) {
    const seen = new Set(changedPaths), queue = [...seen]
    for (let i = 0; i < queue.length; i++) {
      for (const next of index.get(queue[i]) ?? []) {
        if (seen.has(next)) continue
        seen.add(next); queue.push(next); result.add(next)
      }
    }
  }
  return result
}

const graphIndexes=new WeakMap()
function buildIndex(graph) {
  const cached=graphIndexes.get(graph)
  if(cached)return cached
  const nodes = new Map(), symbols = new Map(), byPath = new Map()
  const incoming = new Map(), outgoing = new Map()
  function file(path) {
    const id = key(path)
    if (!nodes.has(id)) nodes.set(id, { id, path, kind: 'file', name: path })
    return nodes.get(id)
  }
  for (const symbol of graph.symbols ?? []) {
    if (!symbol.path || !symbol.id || symbol.kind === 'file') continue
    const base = key(symbol.path, symbol.id)
    const id = key(symbol.path, symbol.id + '@' + (symbol.line ?? '') + ':' + (symbol.endLine ?? ''))
    if (nodes.has(id)) continue
    const node = { id, symbolId: symbol.id, path: symbol.path, kind: symbol.kind, name: symbol.name,
      parent: symbol.parent ?? undefined, signature: symbol.signature ?? undefined,
      line: symbol.line, endLine: symbol.endLine, test: !!symbol.test }
    nodes.set(id, node)
    if (!symbols.has(base)) symbols.set(base, [])
    symbols.get(base).push(node)
    if (!byPath.has(node.path)) byPath.set(node.path, [])
    byPath.get(node.path).push(node)
  }
  // Prefer the narrowest declaration at a recorded line. Ambiguous symbols
  // are kept distinct and are never collapsed by name.
  for (const list of byPath.values()) list.sort((a, b) =>
    (callable.has(a.kind) ? 0 : 1) - (callable.has(b.kind) ? 0 : 1) ||
    ((a.endLine ?? Infinity) - (a.line ?? 0)) - ((b.endLine ?? Infinity) - (b.line ?? 0)) ||
    a.id.localeCompare(b.id))

  function atLine(path, line, candidates = byPath.get(path) ?? []) {
    if (!Number.isSafeInteger(line) || line < 1) return null
    return candidates.find(node => validRange(node) && line >= node.line && line <= node.endLine) ?? null
  }
  function resolve(path, symbolId, line) {
    const candidates = symbols.get(key(path, symbolId)) ?? []
    if (candidates.length === 1) return { node: candidates[0], resolution: 'symbol' }
    const match = atLine(path, line, candidates.length ? candidates : undefined)
    if (match) return { node: match, resolution: 'line' }
    return { node: file(path), resolution: 'file' }
  }
  function add(index, id, edge) {
    if (!index.has(id)) index.set(id, [])
    index.get(id).push(edge)
  }
  const covered = new Set()
  for (const site of graph.sites ?? []) {
    if (!site.source || !site.target) continue
    const source = resolve(site.source, site.sourceSymbol, site.line)
    const target = resolve(site.target, site.targetSymbol, site.targetLine)
    const edge = { from: source.node.id, to: target.node.id, relation: site.relation,
      sourceLine: site.line, targetLine: site.targetLine, confidence: site.confidence,
      resolution: { source: source.resolution, target: target.resolution } }
    covered.add(JSON.stringify([site.source, site.target, site.relation]))
    add(outgoing, edge.from, edge); add(incoming, edge.to, edge)
  }
  // Historical or unresolved references may only be available as aggregate
  // file links. Preserve them as file-scoped evidence.
  for (const link of graph.links ?? []) {
    if (covered.has(JSON.stringify([link.source, link.target, link.relation]))) continue
    const edge = { from: file(link.source).id, to: file(link.target).id, relation: link.relation, count: link.count,
      resolution: { source: 'file', target: 'file' } }
    add(outgoing, edge.from, edge); add(incoming, edge.to, edge)
  }
  const result={ nodes, byPath, symbols, file, atLine, incoming, outgoing }
  graphIndexes.set(graph,result);return result
}

function rootsFor(index, file, phase, rows) {
  const roots = new Set()
  const lineField = phase === 'before' ? 'oldLine' : 'newLine'
  const changedRows = rows.filter(row => row.kind !== 'context' && Number.isSafeInteger(row[lineField]))
  for (const row of changedRows) roots.add((index.atLine(file.path, row[lineField]) ?? index.file(file.path)).id)
  for (const change of file.symbols ?? []) {
    const symbol = change[phase]
    if (!symbol || !callable.has(symbol.kind)) continue
    const candidates = index.symbols.get(key(file.path, symbol.id)) ?? []
    const exact = candidates.find(node => node.line === symbol.line && node.endLine === symbol.endLine)
    if (exact) roots.add(exact.id)
  }
  if (!roots.size) roots.add(index.file(file.path).id)
  return [...roots]
}

function phasePlan(graph, file, phase, rows) {
  const index = buildIndex(graph)
  // An added file has no definition in the base revision, and vice versa.
  if ((phase === 'before' && file.status === 'added') || (phase === 'after' && file.status === 'removed'))
    return { phase, roots: [], nodes: [], edges: [] }
  const roots = rootsFor(index, file, phase, rows)
  const included = new Map(), edges = new Map()
  function addNode(id, direction, distance, via, reason) {
    const source = index.nodes.get(id)
    if (!included.has(id)) included.set(id, { ...source, phase, reach: {} })
    const node = included.get(id)
    const previous = node.reach[direction]
    if (!previous || distance < previous.distance) node.reach[direction] = { distance, via, reason }
  }
  for (const [direction, adjacency, endpoint] of [['callers', index.incoming, 'from'], ['dependencies', index.outgoing, 'to']]) {
    const best = new Map(), fallbackProbed = new Set(), buckets = []
    function visit(id, distance, via, reason) {
      addNode(id, direction, distance, via, reason)
      if (best.has(id) && best.get(id) <= distance) return
      best.set(id,distance)
      if (!buckets[distance]) buckets[distance] = []
      buckets[distance].push(id)
    }
    for (const id of roots) visit(id, 0, null, 'changed')
    function follow(id, distance) {
      for (const edge of adjacency.get(id) ?? []) {
        const edgeId = JSON.stringify(edge)
        edges.set(edgeId, edge)
        visit(edge[endpoint], distance + 1, id, edge.resolution.source === 'file' || edge.resolution.target === 'file' ? 'file-reference' : 'reference')
      }
    }
    // Membership expansion has zero cost and a dependency edge costs one
    // hop. Processing distance buckets preserves the shortest real depth.
    for (let distance = 0; distance < buckets.length; distance++) {
      const layer = buckets[distance] ?? []
      for (let cursor = 0; cursor < layer.length; cursor++) {
        const id = layer[cursor]
        if (best.get(id)!==distance) continue
        const node = index.nodes.get(id)
        follow(id, distance)
        // When an actual dependency resolves only to the file or a type,
        // consider its members conservatively and explicitly label the scope.
        if (node.kind === 'file' || containers.has(node.kind)) {
          for (const member of index.byPath.get(node.path) ?? []) {
            if (!callable.has(member.kind) || member.id === id) continue
            if (node.kind !== 'file' && !(validRange(node) && validRange(member) && member.line >= node.line && member.endLine <= node.endLine)) continue
            visit(member.id, distance, id, 'scope-member')
          }
        } else {
          const fileNode = index.file(node.path)
          // A file-level import or unresolved caller may affect this method.
          // Probe the file once per direction without making unrelated methods
          // in the same file exact callers of this particular method.
          if (!fallbackProbed.has(fileNode.id) && adjacency.has(fileNode.id)) {
            fallbackProbed.add(fileNode.id)
            addNode(fileNode.id, direction, distance, id, 'file-context')
            follow(fileNode.id, distance)
          }
        }
      }
    }
  }
  // Include all actual connections between reached endpoints, including
  // alternate routes and cycles. Reachability is computed independently for
  // each snapshot and for each traversal direction.
  for (const id of included.keys()) for (const edge of index.outgoing.get(id) ?? []) {
    if (included.has(edge.to)) edges.set(JSON.stringify(edge), edge)
  }
  const nodes = [...included.values()].sort((a,b) =>
    Math.min(...Object.values(a.reach).map(r=>r.distance)) - Math.min(...Object.values(b.reach).map(r=>r.distance)) ||
    a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0))
  return { phase, roots, nodes, edges: [...edges.values()] }
}

function sourceLines(text) {
  return text.replace(/\r\n/g, '\n').split('\n')
}

// Every reached method receives a reference to its entire captured body.
// Nested bodies share a larger source block when their enclosing declaration
// was also reached. Identical blocks are shared across the two revisions.
export async function collectReviewContext(review, file, rows, readSource, signal) {
  const phases = ['before', 'after'].map(phase => phasePlan(review[phase], file, phase, rows))
  const sources = new Map()
  let missing = 0, methods = 0, supplied = 0, unresolved = 0, boundaryFallbacks = 0, maxDistance = 0
  for (const plan of phases) {
    unresolved += plan.edges.filter(edge => Object.values(edge.resolution).includes('file')).length
    const byPath = Map.groupBy(plan.nodes, node => node.path)
    for (const [path, nodes] of byPath) {
      signal?.throwIfAborted()
      const text = await readSource(plan.phase, path)
      const lines = typeof text === 'string' ? sourceLines(text) : null
      const ranges = []
      for (const node of nodes) {
        const isMethod = callable.has(node.kind)
        if (isMethod) methods++
        maxDistance = Math.max(maxDistance, ...Object.values(node.reach).map(r => r.distance))
        if (!lines) {
          node.sourceUnavailable = true
          missing++
          continue
        }
        const wholeFile = node.kind === 'file' || !validRange(node) || node.endLine > lines.length
        if (wholeFile && node.kind !== 'file') { node.boundaryUnavailable = true; boundaryFallbacks++ }
        const start = wholeFile ? 1 : node.line
        const end = wholeFile ? lines.length : node.endLine
        ranges.push({ node, start, end })
        if (isMethod) supplied++
      }
      ranges.sort((a,b)=>a.start-b.start||b.end-a.end)
      let enclosing
      for (const range of ranges) {
        if (!enclosing || range.start < enclosing.start || range.end > enclosing.end) {
          const code = lines.slice(range.start-1, range.end).join('\n')
          const id = hash(JSON.stringify([path,range.start,range.end,code]))
          enclosing = { start:range.start, end:range.end, id }
          if (!sources.has(id)) sources.set(id, { id, path, firstLine:range.start, lastLine:range.end, code, phases:[] })
        }
        const block = sources.get(enclosing.id)
        if (!block.phases.includes(plan.phase)) block.phases.push(plan.phase)
        range.node.source = { id: enclosing.id, firstLine: range.start, lastLine: range.end }
      }
    }
  }
  const stats = { methods, suppliedMethods:supplied, nodes:phases.reduce((n,p)=>n+p.nodes.length,0),
    files:new Set(phases.flatMap(p=>p.nodes.map(n=>n.path))).size, edges:phases.reduce((n,p)=>n+p.edges.length,0),
    sourceBlocks:sources.size, missing, unresolved, boundaryFallbacks, maxDistance, graphComplete:review.complete === true,
    complete:review.complete === true && !missing }
  return { phases, sources:[...sources.values()], stats }
}
