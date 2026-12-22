// Task snapshots aggregate the static index by file and relation. Multiple
// references, and a switch from imports to calls, leave the same directed pair.
const codeRelations = new Set(['imports', 'calls', 'uses', 'reads', 'writes', 'extends', 'implements', 'conforms'])

function adjacency(graph) {
  if (!Array.isArray(graph?.files) || !Array.isArray(graph.links)) return
  const edges = new Map()
  for (const file of graph.files) {
    if (typeof file !== 'string' || !file) return
    edges.set(file, new Set())
  }
  for (const link of graph.links) {
    if (!edges.has(link?.source) || !edges.has(link.target) || typeof link.relation !== 'string' || !link.relation ||
        !Number.isSafeInteger(link.count) || link.count < 1) return
    if (link.source !== link.target && codeRelations.has(link.relation)) edges.get(link.source).add(link.target)
  }
  return edges
}

// Iterative Kosaraju. One pair of traversals for the entire snapshot, even
// when an import chain is deeper than the JavaScript call stack.
function components(edges) {
  const reverse = new Map(), order = [], seen = new Set()
  for (const file of edges.keys()) reverse.set(file, [])
  for (const [file, targets] of edges) for (const target of targets) reverse.get(target).push(file)
  const stack = []
  function visit(file) {
    seen.add(file)
    stack.push([file, edges.get(file).values()])
  }
  for (const file of edges.keys()) {
    if (seen.has(file)) continue
    visit(file)
    while (stack.length) {
      const [current, children] = stack.at(-1)
      const { value, done } = children.next()
      if (done) { order.push(current); stack.pop() }
      else if (!seen.has(value)) visit(value)
    }
  }
  const group = new Map()
  for (const file of order.reverse()) {
    if (group.has(file)) continue
    group.set(file, file)
    const pending = [file]
    while (pending.length) {
      for (const parent of reverse.get(pending.pop())) {
        if (group.has(parent)) continue
        group.set(parent, file)
        pending.push(parent)
      }
    }
  }
  return group
}

function witness(path, target, batches, associations, sessionId) {
  const evidence = { path, target }
  // Only link a unique addition. A repeated addition, overlapping edits or a
  // timing match alone cannot identify who introduced the final dependency.
  let batchId
  for (const batch of batches) {
    if (!batch.dependency_changes?.sites?.some(site => site.change === 'added' &&
      site.source_file === path && site.target_file === target && codeRelations.has(site.relation))) continue
    if (batchId !== undefined && batchId !== batch.id) return evidence
    batchId = batch.id
  }
  if (!Number.isSafeInteger(batchId)) return evidence
  evidence.batchId = batchId
  const edits = (associations?.get(batchId) ?? []).filter(action =>
    (action.evidence === 'observed-mutation' || action.evidence === 'recorded-diff') &&
    Array.isArray(action.paths) && action.paths.includes(path))
  if (sessionId && edits.length === 1 && edits[0].sessionId === sessionId) {
    const callId = edits[0].focusCallId || edits[0].callId
    if (typeof callId === 'string' && callId) evidence.callId = callId
  }
  return evidence
}

export function evaluateGraph({ before, after, complete, batches = [], associations, sessionId }) {
  const result = { id: 'new-cycles', title: 'New dependency cycles', evidence: [] }
  const previous = complete && adjacency(before), current = complete && adjacency(after)
  if (!previous || !current) {
    return { ...result, status: 'unknown', summary: 'Complete before and after dependency snapshots are required.' }
  }
  let group, count = 0
  for (const [path, targets] of current) for (const target of targets) {
    if (previous.get(path)?.has(target)) continue
    // Every new cycle contains a new directed edge. Its reverse path exists
    // exactly when its endpoints share a strongly connected component.
    group ??= components(current)
    if (group.get(path) !== group.get(target)) continue
    count++
    if (result.evidence.length < 8) result.evidence.push(witness(path, target, batches, associations, sessionId))
  }
  if (!count) return { ...result, status: 'pass', summary: 'No new cross-file cycles in the indexed code.' }
  const summary = count === 1 ? '1 new file dependency is part of a cycle.' : `${count} new file dependencies are part of cycles.`
  const shown = count > result.evidence.length ? ` Showing ${result.evidence.length}.` : ''
  return { ...result, status: 'fail', summary: summary + shown }
}
