import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const key = edge => JSON.stringify([edge.source, edge.target])
const symbolKey = value => String(value ?? '').replace(/#L\d+:/g, '#')
const siteKey = site => JSON.stringify([symbolKey(site.sourceSymbol), symbolKey(site.targetSymbol), site.relation])

export function compareSites(before = [], after = []) {
  const groups = new Map()
  for (const [phase, sites] of [['before', before], ['after', after]]) for (const site of sites) {
    const id = key(site) + ':' + siteKey(site)
    if (!groups.has(id)) groups.set(id, { before:[], after:[] })
    groups.get(id)[phase].push(site)
  }
  const left = [], right = []
  for (const group of groups.values()) {
    // Match same-position references first, then pair surviving references.
    const available = new Map()
    for (const [index, site] of group.after.entries()) {
      const k = site.line + ':' + site.targetLine
      if (!available.has(k)) available.set(k, [])
      available.get(k).push(index)
    }
    const used = new Set(), unmatched = []
    for (const site of group.before) {
      const matches = available.get(site.line + ':' + site.targetLine)
      if (!matches?.length) { unmatched.push(site); continue }
      const index = matches.pop(); used.add(index)
      left.push({ ...site, change:'unchanged' }); right.push({ ...group.after[index], change:'unchanged' })
    }
    const remaining = group.after.filter((_,index)=>!used.has(index))
    for (let i=0;i<Math.max(unmatched.length,remaining.length);i++) {
      if (unmatched[i]) left.push({ ...unmatched[i], change:remaining[i]?'modified':'removed' })
      if (remaining[i]) right.push({ ...remaining[i], change:unmatched[i]?'modified':'added' })
    }
  }
  return { before:left, after:right }
}

// Store both directions in the index. A caller of a changed file can be
// affected at any distance, even when it was not itself modified.
export function reviewGraph(before, after) {
  const edges = new Map(), incoming = new Map(), outgoing = new Map()
  function consume(side, links) {
    for (const link of links) {
      const id = key(link)
      let edge = edges.get(id)
      if (!edge) {
        edge = { id, source: link.source, target: link.target, before: {}, after: {} }
        edges.set(id, edge)
        if (!incoming.has(edge.target)) incoming.set(edge.target, [])
        if (!outgoing.has(edge.source)) outgoing.set(edge.source, [])
        incoming.get(edge.target).push(edge); outgoing.get(edge.source).push(edge)
      }
      edge[side][link.relation] = (edge[side][link.relation] ?? 0) + link.count
    }
  }
  consume('before', before.links); consume('after', after.links)
  for (const edge of edges.values()) {
    edge.change = !Object.keys(edge.before).length ? 'added' : !Object.keys(edge.after).length ? 'removed' :
      Object.keys(edge.before).length !== Object.keys(edge.after).length ||
      Object.entries(edge.before).some(([relation, count]) => edge.after[relation] !== count) ? 'modified' : 'unchanged'
  }
  const sites = compareSites(before.sites, after.sites)
  for (const phase of ['before','after']) for (const site of sites[phase]) {
    const edge = edges.get(key(site))
    if (edge?.change === 'unchanged' && site.change !== 'unchanged') edge.change = 'modified'
  }
  return { edges, incoming, outgoing, sites }
}

function traverse(start, index, endpoint, side) {
  const distance = new Map([[start, 0]]), next = new Map(), queue = [start]
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]
    for (const edge of index.get(node) ?? []) {
      if (side !== 'changes' && !Object.keys(edge[side] ?? {}).length) continue
      const neighbor = edge[endpoint]
      if (distance.has(neighbor)) continue
      distance.set(neighbor, distance.get(node) + 1)
      next.set(neighbor, node)
      queue.push(neighbor)
    }
  }
  return { distance, next, queue }
}
function route(tree, path) {
  const chain = [path]
  while (tree.next.has(path) && chain.length <= 100) { path = tree.next.get(path); chain.push(path) }
  return chain
}

const isTest = path => /(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)|(?:[._-](?:test|spec)\.|Test\.[^.]+$)/i.test(path)
export function impactGraph(review, path, side = 'changes', depth = 2, limit = 80, offset = 0, method = null) {
  const { incoming, outgoing, edges } = review.index
  const paths = new Map(), callerPaths = new Set(), dependencyPaths = new Set(), permittedEdges = new Set(), methodSites = {before:[],after:[]}
  const testFiles = new Set((review.after.symbols ?? []).filter(s => s.test).map(s => s.path))
  const phases = side === 'changes' ? ['before', 'after'] : [side]
  // Calculate paths per revision. Combining old and new edges in one traversal
  // could invent a route that existed in neither version of the application.
  for (const phase of phases) {
    let source = path, incomingIndex = incoming, outgoingIndex = outgoing, fileOf = value => value
    if (method) {
      const symbol = method[phase]
      if (!symbol) continue
      const symbolKey = (file, id) => JSON.stringify([file, id])
      source = symbolKey(path, symbol.id)
      fileOf = value => JSON.parse(value)[0]
      incomingIndex = new Map(); outgoingIndex = new Map()
      for (const site of review.index.sites[phase]) {
        if (!site.sourceSymbol || !site.targetSymbol) continue
        const edge = { source:symbolKey(site.source,site.sourceSymbol), target:symbolKey(site.target,site.targetSymbol),
          [phase]: { [site.relation]:1 }, fileEdge:key(site), site }
        if (!incomingIndex.has(edge.target)) incomingIndex.set(edge.target,[])
        if (!outgoingIndex.has(edge.source)) outgoingIndex.set(edge.source,[])
        incomingIndex.get(edge.target).push(edge); outgoingIndex.get(edge.source).push(edge)
      }
    }
    const callers = traverse(source, incomingIndex, 'source', phase)
    const dependencies = traverse(source, outgoingIndex, 'target', phase)
    if (method) {
      const reachable = new Set([...callers.queue,...dependencies.queue])
      for (const endpoint of reachable) for (const edge of outgoingIndex.get(endpoint) ?? []) {
        if (reachable.has(edge.target)) { permittedEdges.add(edge.fileEdge); methodSites[phase].push(edge.site) }
      }
    }
    for (const [direction, tree, known] of [['caller',callers,callerPaths],['dependency',dependencies,dependencyPaths]]) {
      for (const endpoint of tree.queue) {
        const file = fileOf(endpoint)
        if (endpoint === source) continue
        if (file !== path) known.add(file)
        const chain = route(tree, endpoint)
        if (method) {
          for (let i=0;i<chain.length-1;i++) {
            const from = direction==='caller'?chain[i]:chain[i+1], to = direction==='caller'?chain[i+1]:chain[i]
            permittedEdges.add(key({source:fileOf(from),target:fileOf(to)}))
          }
        }
        if (file === path) continue
        const distance = tree.distance.get(endpoint)
        const linkPath = chain.map(fileOf).filter((value,i,arr)=>i===0||value!==arr[i-1])
        if (direction === 'dependency') linkPath.reverse()
        const previous = paths.get(file)
        if (!previous || distance < previous.distance) paths.set(file,{path:file,distance,route:linkPath,phase,
          test:testFiles.has(file)||isTest(file)})
      }
    }
  }
  const list = [...paths.values()].map(item => ({ ...item, direction: callerPaths.has(item.path) && dependencyPaths.has(item.path) ? 'both' :
    callerPaths.has(item.path) ? 'caller' : 'dependency' })).sort((a,b)=>a.distance-b.distance||a.path.localeCompare(b.path))
  const testPaths = list.filter(item => item.test && item.direction !== 'dependency')
  const visible = list.filter(item => item.distance <= depth)
  const selected = visible.slice(offset,offset+limit)
  const nodes = [{path,distance:0,direction:'selected',route:[path]},...selected]
  const shown = new Set(nodes.map(n=>n.path))
  const links = [...edges.values()].filter(edge => shown.has(edge.source) && shown.has(edge.target) &&
    (!method || permittedEdges.has(edge.id)) && (side==='changes'||Object.keys(edge[side] ?? {}).length))
  return {nodes,links,direct:list.filter(n=>n.distance===1).length,callers:callerPaths.size,dependencies:dependencyPaths.size,
    tests:testPaths.slice(0,100),testCount:testPaths.length,total:visible.length,reachable:list.length,offset,limit,all:list,
    method:method?.name??null, methodSites:method?methodSites:null}
}

// LCOV, coverage.py JSON and Istanbul JSON all describe measured lines. Missing
// files are unknown, and non-executable changed lines do not count as misses.
export function parseCoverage(text) {
  const files = new Map()
  function entry(path) {
    if (!files.has(path)) files.set(path, { lines: new Map(), branches: new Map() })
    return files.get(path)
  }
  const add = (path, line, hit) => {
    if (typeof path !== 'string' || !Number.isSafeInteger(line) || line < 1 || typeof hit !== 'boolean') return
    const lines = entry(path).lines
    lines.set(line, !!lines.get(line) || hit)
  }
  if (text.trimStart().startsWith('{')) {
    const json = JSON.parse(text)
    if (json.files && typeof json.files === 'object') {
      for (const [path, file] of Object.entries(json.files)) {
        for (const line of file.executed_lines ?? []) add(path, line, true)
        for (const line of file.missing_lines ?? []) add(path, line, false)
        for (const [from, to] of file.executed_branches ?? []) entry(path).branches.set(from + ':' + to, { line: from, hit: true })
        for (const [from, to] of file.missing_branches ?? []) entry(path).branches.set(from + ':' + to, { line: from, hit: false })
      }
    } else for (const [path, file] of Object.entries(json)) {
      if (!file?.statementMap || !file.s) continue
      for (const [id, statement] of Object.entries(file.statementMap)) add(file.path ?? path, statement.start?.line, Number(file.s[id]) > 0)
      for (const [id, branch] of Object.entries(file.branchMap ?? {})) {
        for (const [i, location] of (branch.locations ?? []).entries()) {
          entry(file.path ?? path).branches.set(id + ':' + i, { line: location.start?.line, hit: Number(file.b?.[id]?.[i]) > 0 })
        }
      }
    }
  } else if (text.trimStart().startsWith('<')) {
    // Parse the small report vocabulary without evaluating DTDs or resolving
    // external entities. JaCoCo package/sourcefile names and Clover paths.
    const attr = (source, name) => new RegExp('(?:^|\\s)' + name + '="([^"]*)"').exec(source)?.[1]?.replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
    let prefix = '', path
    for (const match of text.matchAll(/<\/?(?:package|sourcefile|file|line)\b[^>]*>/g)) {
      const tag = match[0]
      if (tag.startsWith('<package')) prefix = attr(tag, 'name') ?? ''
      else if (tag.startsWith('</package')) prefix = ''
      else if (tag.startsWith('<sourcefile')) path = [prefix, attr(tag, 'name')].filter(Boolean).join('/')
      else if (tag.startsWith('<file')) path = attr(tag, 'path') ?? attr(tag, 'name')
      else if (tag.startsWith('</file') || tag.startsWith('</sourcefile')) path = undefined
      else if (tag.startsWith('<line') && path) {
        const number = Number(attr(tag, 'num') ?? attr(tag, 'nr'))
        const count = attr(tag, 'count') ?? attr(tag, 'ci')
        if (count !== undefined) add(path, number, Number(count) > 0)
        const covered = Number(attr(tag, 'cb')), missing = Number(attr(tag, 'mb'))
        if (Number.isSafeInteger(covered) && Number.isSafeInteger(missing) && covered >= 0 && missing >= 0 && covered + missing <= 1000)
          for (let i = 0; i < covered + missing; i++) entry(path).branches.set(number + ':' + i, { line: number, hit: i < covered })
      }
    }
  } else {
    let path
    for (const record of text.split(/\r?\n/)) {
      if (record.startsWith('SF:')) path = record.slice(3)
      else if (record === 'end_of_record') path = undefined
      else if (path && record.startsWith('DA:')) {
        const [line, count] = record.slice(3).split(',')
        if (/^\d+$/.test(line) && /^\d+$/.test(count)) add(path, Number(line), Number(count) > 0)
      } else if (path && record.startsWith('BRDA:')) {
        const [line, block, branch, taken] = record.slice(5).split(',')
        if (/^\d+$/.test(line)) entry(path).branches.set([line, block, branch].join(':'), { line: Number(line), hit: Number(taken) > 0 })
      }
    }
  }
  if (!files.size) throw new Error('No supported coverage records found.')
  return files
}

export function coverageSummary(report, addedLines, symbols = []) {
  if (!report) return null
  const tally = lines => ({ covered: lines.filter(Boolean).length, total: lines.length })
  const changed = addedLines.map(line => report.lines.get(line)).filter(value => value !== undefined)
  return {
    whole: tally([...report.lines.values()]), changed: tally(changed),
    unknownChanged: addedLines.length - changed.length,
    branches: tally([...report.branches.values()].map(item => item.hit)),
    lines: [...report.lines].map(([line, covered]) => ({ line, covered })),
    methods: symbols.map(symbol => {
      const values = [...report.lines].filter(([line]) => line >= symbol.line && line <= symbol.endLine).map(([, hit]) => hit)
      return { name: symbol.name, line: symbol.line, ...tally(values) }
    }),
  }
}
