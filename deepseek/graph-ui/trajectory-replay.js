const identity = action => JSON.stringify([action.sessionId, action.callId])
const fileIdentity = (action, path) => JSON.stringify([action.sessionId, action.callId, path])
const priority = { 'observed-mutation': 3, 'recorded-diff': 2, 'declared-file': 1, 'timing-only': 0 }

function affectedFiles(batch) {
  const changes = batch.dependency_changes ?? {}
  const files = new Set([...(changes.files_added ?? []), ...(changes.files_removed ?? [])])
  for (const site of changes.sites ?? []) {
    if (site.source_file) files.add(site.source_file)
    // Adding or deleting the destination can also change resolved references.
    if (site.target_file) files.add(site.target_file)
  }
  return files
}

// A graph update is a watcher batch, not a tool invocation. Several actions
// may contribute to it. Match actual file paths and timestamps first, and
// explicitly mark temporal candidates when no mutation evidence is present.
export function associateTrajectory(batches, { actions = [], observations = [] }, task) {
  const start = Date.parse(task.started_at), result = new Map(), previousFiles = new Map(), used = new Set()
  const ordered = [...batches].sort((a, b) => a.id - b.id)
  const byCall = new Map(actions.map(action => [identity(action), action]))
  const observedByPath = new Map(), actionsByPath = new Map()
  for (const entry of observations) {
    if (!observedByPath.has(entry.path)) observedByPath.set(entry.path, [])
    observedByPath.get(entry.path).push(entry)
  }
  for (const action of actions) for (const file of action.files ?? []) {
    if (!actionsByPath.has(file.path)) actionsByPath.set(file.path, [])
    actionsByPath.get(file.path).push({ action, evidence: file.evidence })
  }
  let previousBatch = start
  for (const batch of ordered) {
    const at = Date.parse(batch.at), files = affectedFiles(batch), matches = new Map()
    function add(action, path, evidence) {
      const key = identity(action), existing = matches.get(key)
      if (existing) {
        if (path && !existing.paths.includes(path)) existing.paths.push(path)
        if (priority[evidence] > priority[existing.evidence]) existing.evidence = evidence
      } else matches.set(key, { ...action, paths: path ? [path] : [], evidence })
    }
    for (const path of files) {
      const since = previousFiles.get(path) ?? start - 1
      const observationsForPath = (observedByPath.get(path) ?? []).filter(entry => entry.at > since && entry.at <= at)
      for (const entry of observationsForPath) {
        const root = entry.rootCallId || entry.callId
        const action = byCall.get(identity(entry))
        add({ ...action, sessionId: entry.sessionId, callId: entry.callId, focusCallId: root,
          tool: entry.tool, startedAt: entry.at, endedAt: entry.at }, path, 'observed-mutation')
        used.add(fileIdentity(entry, path))
        used.add(fileIdentity({ ...entry, callId: root }, path))
      }
      for (const { action, evidence } of actionsByPath.get(path) ?? []) {
        const key = fileIdentity(action, path)
        if (used.has(key) || action.startedAt > at || action.endedAt <= since) continue
        // Applied results can be emitted after the watcher saw the edit, but
        // the tool must have been requested before this graph update.
        add(action, path, evidence)
        used.add(key)
      }
      previousFiles.set(path, at)
    }
    if (!matches.size) for (const action of actions) {
      if (!action.timingOnly || action.startedAt > at || action.endedAt < previousBatch) continue
      add(action, null, 'timing-only')
    }
    result.set(batch.id, [...matches.values()].sort((a, b) => priority[b.evidence] - priority[a.evidence] || a.startedAt - b.startedAt))
    previousBatch = at
  }
  return result
}

// Both directions use the same stored associations. Include a parent call's
// observed nested mutations and keep every matching graph update addressable.
export function matchesTrajectoryCall(action, sessionId, callId) {
  return action.sessionId === sessionId && (action.callId === callId || action.focusCallId === callId)
}

export function findTrajectorySteps(batches, associations, sessionId, callId) {
  const steps = []
  const ordered = [...new Map(batches.map(batch => [batch.id, batch])).values()].sort((a, b) => a.id - b.id)
  for (const [index, batch] of ordered.entries()) {
    const matches = (associations.get(batch.id) ?? []).filter(action => matchesTrajectoryCall(action, sessionId, callId))
    if (!matches.length) continue
    const strongest = matches.reduce((best, action) => priority[action.evidence] > priority[best.evidence] ? action : best)
    steps.push({ batchId: batch.id, position: index + 1, evidence: strongest.evidence,
      paths: [...new Set(matches.flatMap(action => action.paths))], tool: strongest.tool })
  }
  return steps
}

export function preferredTrajectoryStep(steps) {
  return steps.reduce((best, step) => !best || priority[step.evidence] > priority[best.evidence] ? step : best, undefined)
}
