import { mountTaskReplay, loadReplayBatches } from './task-replay.js'
import { associateTrajectory, matchesTrajectoryCall, findTrajectorySteps, preferredTrajectoryStep } from './trajectory-replay.js'
import { createReplayMotion, curvePath, edgeCurve, removedGraphKeys, prefersReducedReplayMotion, REPLAY_NODE_WIDTH, REPLAY_NODE_HEIGHT } from './replay-motion.js'
import { bindReplayCamera, centerCameraAt, liveCameraBox, overviewCamera, resizeCamera, validCameraBox, zoomCamera } from './replay-camera.js'
import { createCodeLinks } from './code-links.js'
import { codeLinkOptions, projectReader } from './code-view.js'
import { createReplayMinimap } from './replay-minimap.js'
import { mountAgentTrace } from './agent-trace.js'

// Historical task comparisons use the same file/folder hierarchy on both sides.
const svgNS = 'http://www.w3.org/2000/svg'
const nodeWidth = REPLAY_NODE_WIDTH, nodeHeight = REPLAY_NODE_HEIGHT
const el = (tag, text, cls) => {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (cls) node.className = cls
  return node
}
const button = (text, action) => {
  const node = el('button', text, 'button compact'); node.type = 'button'
  node.addEventListener('click', action)
  return node
}
const svg = (tag, attrs = {}) => {
  const node = document.createElementNS(svgNS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  return node
}
const pairKey = (source, target) => JSON.stringify([source, target])
const emptyGraph = { files: [], links: [] }

function inTaskScope(path, scope) { return !scope || path === scope || path.startsWith(`${scope}/`) }
function groupTaskPath(path, scope, fileScope) {
  if (path === scope || fileScope) return path
  if (!inTaskScope(path, scope)) return path.split('/')[0]
  const relative = scope ? path.slice(scope.length + 1) : path
  return (scope ? `${scope}/` : '') + relative.split('/')[0]
}

export function aggregateTaskGraph(state, scope = '') {
  const graph = state ?? emptyGraph
  const inside = path => inTaskScope(path, scope)
  const fileScope = graph.files.includes(scope)
  const group = path => groupTaskPath(path, scope, fileScope)
  const nodes = new Map(), edges = new Map()
  const addNode = path => {
    const key = group(path)
    const prior = nodes.get(key)
    nodes.set(key, { key, folder: !!prior?.folder || key !== path })
    return key
  }
  for (const path of graph.files) if (inside(path)) addNode(path)
  for (const link of graph.links) {
    if (!inside(link.source) && !inside(link.target)) continue
    const source = addNode(link.source), target = addNode(link.target)
    const key = pairKey(source, target)
    let edge = edges.get(key)
    if (!edge) { edge = { source, target, count: 0, kinds: new Map() }; edges.set(key, edge) }
    edge.count += link.count
    edge.kinds.set(link.relation, (edge.kinds.get(link.relation) ?? 0) + link.count)
  }
  return { nodes, edges }
}

export function compareTaskGraphs(before, after, scope = '') {
  const left = aggregateTaskGraph(before, scope), right = aggregateTaskGraph(after, scope)
  const nodes = new Map([...left.nodes, ...right.nodes])
  for (const [key, node] of nodes) nodes.set(key, { ...node, folder: left.nodes.get(key)?.folder || right.nodes.get(key)?.folder,
    change: !left.nodes.has(key) ? 'added' : !right.nodes.has(key) ? 'removed' : 'kept' })
  const edges = new Map()
  for (const key of new Set([...left.edges.keys(), ...right.edges.keys()])) {
    const a = left.edges.get(key), b = right.edges.get(key)
    const kindsChanged = a && b && (a.kinds.size !== b.kinds.size || [...a.kinds].some(([kind, count]) => b.kinds.get(kind) !== count))
    const change = !a ? 'added' : !b ? 'removed' : a.count !== b.count || kindsChanged ? 'changed' : 'kept'
    edges.set(key, { source: (a ?? b).source, target: (a ?? b).target, before: a?.count ?? 0, after: b?.count ?? 0, change, kindsBefore: a?.kinds, kindsAfter: b?.kinds })
  }
  return { left, right, nodes, edges }
}

// Use the original reference sites, including moved lines and file-only
// deltas, so a selected action remains visible even when folder aggregation
// leaves the number of edges unchanged.
export function trajectoryGraphFocus(frame, match, scope = '') {
  const nodes = new Set(), edges = new Set(), movedEdges = new Set()
  if (!frame?.batch || !match) return { nodes, edges, movedEdges }
  const changes = frame.batch.dependency_changes ?? {}, paths = new Set(match.paths ?? [])
  const relevant = path => paths.size === 0 || paths.has(path)
  const fileScope = frame.current.files.includes(scope) || frame.previous.files.includes(scope)
  const group = path => groupTaskPath(path, scope, fileScope)
  for (const path of [...(changes.files_added ?? []), ...(changes.files_removed ?? [])]) {
    if (relevant(path) && inTaskScope(path, scope)) nodes.add(group(path))
  }
  for (const site of changes.sites ?? []) {
    if (!relevant(site.source_file) && !relevant(site.target_file)) continue
    if (!inTaskScope(site.source_file, scope) && !inTaskScope(site.target_file, scope)) continue
    const from = group(site.source_file), to = group(site.target_file)
    nodes.add(from); nodes.add(to); edges.add(pairKey(from, to))
    if (site.change === 'moved') movedEdges.add(pairKey(from, to))
  }
  return { nodes, edges, movedEdges }
}

// Keep indices in the original history order. Snapshot identities include
// the position in this exact batch, including references at the same line.
export function preferredCodeSite(sites, paths = []) {
  const focus = new Set(paths)
  let best = 0, highest = -1
  for (const [i, site] of sites.entries()) {
    const path = focus.has(site.source_file) ? 8 : focus.has(site.target_file) ? 4 : 0
    const score = path + (site.change === 'removed' ? 0 : 2) + (site.relation === 'calls' ? 1 : 0)
    if (score > highest) { highest = score; best = i }
  }
  return best
}

export function preferredScope(paths) {
  if (!paths?.length) return ''
  if (paths.length === 1) return paths[0]
  let parts = paths[0].split('/').slice(0, -1)
  for (const path of paths.slice(1)) while (parts.length && !inTaskScope(path, parts.join('/'))) parts.pop()
  return parts.join('/')
}

export function preferredLiveScope(paths) {
  // Use the edited file's directory so a camera can move between nearby
  // changes in a stable layout with surrounding files still visible.
  return paths?.length === 1 ? paths[0].split('/').slice(0, -1).join('/') : preferredScope(paths)
}

function layout(nodes) {
  const keys = [...nodes.keys()].sort((a, b) => a.localeCompare(b))
  const columns = Math.max(1, Math.min(7, Math.ceil(Math.sqrt(keys.length * 1.5))))
  const positions = new Map(keys.map((key, index) => [key, { x: 30 + index % columns * 240, y: 52 + Math.floor(index / columns) * 92 }]))
  return { positions, width: Math.max(220, columns * 240 - 30), height: Math.max(132, Math.ceil(keys.length / columns) * 92 + 48) }
}

function draw(comparison, plan, side, scope, drill, zoom, changesOnly, focus) {
  const root = svg('svg', { viewBox: `0 0 ${plan.width} ${plan.height}`, role: 'group', 'aria-label': `${side} dependency graph` })
  root.classList.add('graph-task-svg')
  root.style.width = `${zoom}%`
  const defs = svg('defs')
  for (const change of ['kept', 'added', 'removed', 'changed']) {
    const marker = svg('marker', { id: `task-${side}-${change}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto' })
    marker.append(svg('path', { d: 'M0 0L10 5L0 10Z', class: `task-arrow-${change}` })); defs.append(marker)
  }
  root.append(defs)
  const sideGraph = side === 'before' ? comparison.left : comparison.right
  for (const edge of comparison.edges.values()) {
    const focused = focus?.edges.has(pairKey(edge.source, edge.target))
    if (side === 'before' && !edge.before || side === 'after' && !edge.after || changesOnly && edge.change === 'kept' && !focused) continue
    const a = plan.positions.get(edge.source), b = plan.positions.get(edge.target)
    if (!a || !b) continue
    const key = pairKey(edge.source, edge.target)
    const path = svg('path', { d: curvePath(edgeCurve(a, b, edge.source === edge.target)), class: 'graph-task-edge', 'data-change': edge.change,
      'data-edge-key': key, 'data-source': edge.source, 'data-target': edge.target, 'marker-end': `url(#task-${side}-${edge.change})` })
    if (focus?.movedEdges?.has(key)) path.setAttribute('data-reference-moved', 'true')
    if (focused) path.setAttribute('data-action-focus', 'true')
    const title = svg('title'); title.textContent = `${edge.source} → ${edge.target} · ${edge.before} → ${edge.after} references`
    path.append(title); root.append(path)
  }
  for (const [key, node] of comparison.nodes) {
    if (side !== 'changes' && !sideGraph.nodes.has(key)) continue
    const pos = plan.positions.get(key), group = svg('g', { transform: `translate(${pos.x} ${pos.y})`, class: 'graph-task-node', 'data-change': node.change, 'data-node-key': key })
    if (focus?.nodes.has(key)) group.setAttribute('data-action-focus', 'true')
    group.append(svg('rect', { width: nodeWidth, height: nodeHeight, rx: 5 }))
    const title = svg('title'); title.textContent = key; group.append(title)
    const text = svg('text', { x: 8, y: 20 }); const name = key.split('/').at(-1); text.textContent = name.length > 23 ? name.slice(0, 22) + '…' : name; group.append(text)
    if (node.folder && key !== scope) {
      group.setAttribute('role', 'button'); group.setAttribute('tabindex', '0'); group.setAttribute('aria-label', `Open ${key}`)
      group.addEventListener('click', () => drill(key)); group.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); drill(key) } })
    }
    root.append(group)
  }
  return root
}

function countReferences(graph) { return graph.links.reduce((sum, link) => sum + link.count, 0) }
export function compareTaskRelations(before, after) {
  const key = link => JSON.stringify([link.source, link.target, link.relation])
  const left = new Map(before.links.map(link => [key(link), link.count])), right = new Map(after.links.map(link => [key(link), link.count]))
  const totals = { added: 0, removed: 0, changed: 0 }
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    if (!left.has(id)) totals.added++
    else if (!right.has(id)) totals.removed++
    else if (left.get(id) !== right.get(id)) totals.changed++
  }
  return totals
}

function renderTaskBatch(batch, openSite, compact = false, focus) {
  const section = el('div', undefined, 'graph-task-batch')
  section.append(el('small', new Date(batch.at).toLocaleString()))
  const changes = batch.dependency_changes
  const focused = path => focus && (!focus.paths.length || focus.paths.includes(path))
  for (const [kind, paths] of [['added', changes.files_added ?? []], ['removed', changes.files_removed ?? []]]) {
    for (const path of paths) { const row = el('div', `${kind === 'added' ? '+' : '−'} File ${path}`, 'graph-task-file-change'); row.dataset.change = kind; if (focused(path)) row.dataset.actionFocus = 'true'; section.append(row) }
  }
  const sites = changes.sites ?? []
  const list = el('div')
  section.append(list)
  let shown = 0
  const renderSite = (site, index) => {
    const row = el('div', undefined, 'graph-live-row'); row.dataset.change = site.change
    if (focused(site.source_file) || focused(site.target_file)) row.dataset.actionFocus = 'true'
    const location = button(site.source_file + ':' + site.line, () => openSite(batch, index))
    location.title = 'Open both sides of this dependency in Replay Code View'
    row.append(el('span', site.change, 'graph-live-kind'), location, el('span', `${site.relation} → ${site.target_file}${site.previous_line ? ` · from line ${site.previous_line}` : ''}`, 'graph-live-content'))
    return row
  }
  const more = button('Show more references', appendSites)
  function appendSites() {
    const end = compact ? Math.min(shown + 50, sites.length) : sites.length
    const fragment = document.createDocumentFragment()
    for (let i = shown; i < end; i++) fragment.append(renderSite(sites[i], i))
    list.append(fragment); shown = end
    more.hidden = shown >= sites.length
    more.textContent = `Show more references (${sites.length - shown} remaining)`
  }
  appendSites(); section.append(more)
  return section
}

export async function showTaskHistory({ dialog, request, graphPath, sessionId, projectId, focus, trace = false, openRequest, embedded = false, onReplayFrame = () => {}, onManual = () => {} }) {
  const win = dialog('Task history'); win.element.classList.add('graph-task-dialog')
  const shell = el('div', undefined, 'graph-task-shell'), sidebar = el('aside', undefined, 'graph-task-sidebar'), content = el('section', undefined, 'graph-task-content')
  shell.append(sidebar, content); win.body.append(shell)
  let tasks = [], selected, selectionVersion = 0
  let controller, activeReplay, liveTurn, liveFinalized, liveMode = false, autoCamera = true, minimapExpanded = true
  const bookmarkKey = `graph-map:replay:${sessionId}:${projectId}`
  let bookmark
  let requestedFocus = focus
  try { bookmark = JSON.parse(sessionStorage.getItem(bookmarkKey)) } catch {}
  // The focus request may unmount the Graph Map iframe. Restore the exact
  // task and replay step when the user opens Task history again.
  const saveBookmark = value => { try { sessionStorage.setItem(bookmarkKey, JSON.stringify(value)) } catch {} }
  const close = () => { controller?.abort(); activeReplay = undefined }
  win.element.addEventListener('close', close, { once: true })
  const get = projectReader(graphPath)
  let codePreference
  const keyOf = task => `${task.session_id}:${task.turn_seq}`
  function renderTasks() {
    sidebar.replaceChildren(el('h3', 'Tasks'))
    const refresh = button('Refresh tasks', () => { onManual(); return loadTasks().catch(error => content.replaceChildren(el('p', error.message, 'error-text'))) }); sidebar.append(refresh)
    if (embedded) {
      const picker = el('select'); picker.setAttribute('aria-label', 'Replay task')
      for (const task of tasks) {
        const option = el('option', `${task.prompt || `Task ${task.turn_number}`}${task.session_id === sessionId ? '' : ' · Other conversation'}`)
        option.value = keyOf(task); picker.append(option)
      }
      if (selected) picker.value = keyOf(selected)
      picker.disabled = !tasks.length; picker.addEventListener('change', () => { const task = tasks.find(item => keyOf(item) === picker.value); if (task) { onManual(); void select(task) } })
      sidebar.append(picker)
      if (!tasks.length) sidebar.append(el('p', 'No tasks for this project yet.', 'knowledge-note'))
      return
    }
    for (const task of tasks) {
      const row = button('', () => { onManual(); return select(task) })
      row.className = 'graph-task-list-row'; row.setAttribute('aria-pressed', String(selected && keyOf(selected) === keyOf(task)))
      row.append(el('strong', task.prompt || `Task ${task.turn_number}`), el('small', `${new Date(task.started_at).toLocaleString()} · ${task.ended_at ? task.status : 'running'}${task.captured ? ' · saved' : ''}`))
      sidebar.append(row)
    }
    if (!tasks.length) sidebar.append(el('p', 'No tasks for this project yet.', 'knowledge-note'))
  }
  async function loadTasks() {
    tasks = await get('tasks')
    if (!win.element.open) return
    const taskKey = requestedFocus ? `${requestedFocus.taskSessionId}:${requestedFocus.turnSeq}` : selected ? keyOf(selected) : trace ? undefined : bookmark?.task
    const current = tasks.find(task => keyOf(task) === taskKey)
    if (requestedFocus && !current) {
      renderTasks(); content.replaceChildren(el('p', 'The selected action’s task is unavailable in this project.', 'knowledge-note')); requestedFocus = undefined; return
    }
    renderTasks()
    const initial = current ?? (embedded || trace ? tasks.find(task => task.session_id === sessionId) : undefined) ?? tasks[0]
    if (initial) await select(initial)
    else content.replaceChildren(el('p', 'Task comparisons appear when Harness starts running tasks in this workspace.', 'knowledge-note'))
  }
  async function select(task, startLive = false) {
    let selectedFocus = requestedFocus && keyOf(task) === `${requestedFocus.taskSessionId}:${requestedFocus.turnSeq}` ? requestedFocus : undefined
    requestedFocus = undefined
    selected = task; renderTasks()
    controller?.abort(); activeReplay = undefined; if (embedded) onReplayFrame(null); controller = new AbortController(); const { signal } = controller; const version = ++selectionVersion
    const title = el('h3', task.prompt || `Task ${task.turn_number}`)
    const detail = el('p', `${new Date(task.started_at).toLocaleString()} → ${task.ended_at ? new Date(task.ended_at).toLocaleString() : 'Now'} · ${task.status}`, 'knowledge-note')
    const tabs = el('div', undefined, 'graph-task-controls')
    if (!embedded) {
      for (const [value, name] of [[true, 'Agent trace & evals'], [false, 'Graph history']]) {
        const tab = button(name, () => { if (trace !== value) { trace = value; void select(task) } })
        tab.classList.add('agent-activate')
        tab.setAttribute('aria-pressed', String(trace === value))
        tabs.append(tab)
      }
    }
    const header = embedded ? [] : [tabs, title, detail]
    content.scrollTop = 0
    content.replaceChildren(...header)
    if (trace) {
      mountAgentTrace(content, {
        task, tasks, sessionId, get, request, graphPath, signal,
        onFinal(report) {
          if (report.endedAt == null || task.status === report.status && task.ended_at) return
          task.status = report.status; task.ended_at = new Date(report.endedAt).toISOString()
          detail.textContent = new Date(task.started_at).toLocaleString() + ' → ' + new Date(report.endedAt).toLocaleString() + ' · ' + task.status
          renderTasks()
        },
        openRequest: openRequest && (traceId => { win.close(); openRequest(traceId) }),
        openReplay(step, batchId, path) {
          const matches = step?.links.some(link => link.batchId === batchId) ? step.links
            : [{ batchId, paths: path ? [path] : [], evidence: 'graph-update', tool: 'Dependency change' }]
          requestedFocus = { taskSessionId: task.session_id, turnSeq: task.turn_seq, sessionId: task.session_id,
            callId: step?.callId, batchId, matches, fromAgent: true }
          trace = false
          void select(task)
        },
      })
      return
    }
    content.append(el('p', 'Loading task comparison…', 'knowledge-note'))
    try {
      let comparison = await request('task-comparison', task, signal)
      if (signal.aborted || version !== selectionVersion) return
      content.replaceChildren(...header)
      if (!comparison.available) { content.append(el('p', comparison.reason || 'History is unavailable for this task.', 'knowledge-note')); return }
      if (!comparison.dependency_history_complete) content.append(el('p', 'This comparison is reconstructed from retained dependency history. Earlier unrecorded changes may be missing.', 'knowledge-note'))
      if (!comparison.file_history_complete) content.append(el('p', 'File-only changes from earlier versions may be unavailable.', 'knowledge-note'))
      const stats = el('div', undefined, 'graph-task-stats')
      function renderStats() {
        const changes = compareTaskRelations(comparison.before, comparison.after)
        stats.replaceChildren()
        for (const [label, value] of [['Files', `${comparison.before.files.length} → ${comparison.after.files.length}`], ['References', `${countReferences(comparison.before)} → ${countReferences(comparison.after)}`], ['Added links', changes.added], ['Removed links', changes.removed], ['Changed links', changes.changed]]) {
          const item = el('div'); item.append(el('strong', value), el('span', label)); stats.append(item)
        }
      }
      renderStats()
      if (!embedded) content.append(stats)
      const controls = el('div', undefined, 'graph-task-controls'), maps = el('div', undefined, 'graph-task-maps'), rows = el('div', undefined, 'graph-task-diff-list')
      const replayPanel = el('section', undefined, 'graph-replay-panel'); replayPanel.hidden = true
      const replayDetail = el('section', undefined, 'graph-replay-detail'); replayDetail.hidden = true
      let scope = '', zoom = 100, mode = 'side-by-side', changesOnly = false, showRemoved = true, followChanges = embedded
      let replayFrame, replayUniverse, replayPlan, replayScope, replayViewport, replayHeading, replayMotion
      let cameraSize, cameraView, cameraFocus, resizeObserver, restoredCamera
      let minimap, projectPlan, projectUniverse
      const trajectoryPanel = el('section', undefined, 'graph-replay-trajectory'); trajectoryPanel.hidden = true
      let batches, trajectory, linkedActions, actionError, actionRequest, actionVersion = 0, replayReady
      function disposeReplayViewport() {
        resizeObserver?.disconnect(); resizeObserver = undefined
        minimap?.dispose(); minimap = undefined
        replayMotion?.dispose(); replayMotion = undefined; replayViewport = undefined; cameraSize = undefined
      }
      signal.addEventListener('abort', disposeReplayViewport, { once: true })
      const focusPanel = el('section', undefined, 'graph-replay-focus'); focusPanel.hidden = true
      let matches = selectedFocus?.matches ?? []
      const currentMatch = () => matches.find(match => match.batchId === replayFrame?.batch?.id)
      const graphFocus = () => currentMatch() ?? (embedded && replayFrame?.batch ? { paths: [] } : undefined)
      function followFrame() {
        if (!followChanges || !replayFrame || liveMode && !autoCamera) return
        const changes = replayFrame.batch?.dependency_changes
        const paths = currentMatch()?.paths
        const sources = paths?.length ? paths : [...new Set([...(changes?.files_added ?? []), ...(changes?.files_removed ?? []), ...(changes?.sites ?? []).map(site => site.source_file)])]
        const next = liveMode ? preferredLiveScope(sources) : preferredScope(sources)
        if (scope !== next) { scope = next; zoom = 100 }
      }
      function publishFrame() {
        if (!embedded || mode !== 'replay' || !replayFrame) return
        const actions = (linkedActions?.get(replayFrame.batch?.id) ?? []).map(action => ({
          sessionId: action.sessionId, callId: action.callId, focusCallId: action.focusCallId, evidence: action.evidence,
        }))
        onReplayFrame({ batchId: replayFrame.batch?.id ?? null, position: replayFrame.position, taskSessionId: task.session_id,
          turnSeq: task.turn_seq, actions, selectedCallId: selectedFocus?.callId ?? null })
      }
      const bookmarkFrame = () => {
        if (replayFrame) saveBookmark({ task: keyOf(task), position: replayFrame.position, scope, zoom,
          ...(embedded && replayMotion?.cameraBox && cameraSize ? { camera: replayMotion.cameraBox, cameraSize } : {}) })
      }
      if (embedded) window.addEventListener('pagehide', bookmarkFrame, { signal })
      let focusMatch = selectedFocus && matches.find(match => match.batchId === selectedFocus.batchId)
      function renderFocus() {
        focusPanel.hidden = mode !== 'replay' || !selectedFocus
        if (focusPanel.hidden) return
        focusPanel.replaceChildren(el('strong', `From ${selectedFocus.fromAgent ? 'Agent trace' : 'Trajectory'} · ${focusMatch?.tool ?? 'Selected action'}`))
        const match = currentMatch(), index = matches.indexOf(match)
        focusPanel.append(el('span', match ? `${evidenceLabels[match.evidence]} · Match ${index + 1} of ${matches.length}` : `${matches.length} linked graph ${matches.length === 1 ? 'update' : 'updates'}`, 'graph-replay-focus-note'))
        const previousMatch = index < 0 ? matches.findLast(item => item.position < replayFrame?.position) : matches[index - 1]
        const nextMatch = index < 0 ? matches.find(item => item.position > replayFrame?.position) : matches[index + 1]
        const previous = button('← Previous match', () => jumpMatch(previousMatch))
        const next = button('Next match →', () => jumpMatch(nextMatch))
        previous.disabled = !previousMatch; next.disabled = !nextMatch
        focusPanel.append(previous, next)
      }
      function jumpMatch(match) {
        if (!match) return
        onManual()
        focusMatch = match; scope = preferredScope(match.paths); zoom = 100; showRemoved = true; ghosts.checked = true
        player.seekBatch(match.batchId)
      }

      window.addEventListener('message', event => {
        if (event.source === window.parent && event.origin === window.location.origin && event.data?.kind === 'ai-infra-graph-trajectory-result' && event.data.sessionId === sessionId && event.data.ok === false)
          trajectoryPanel.append(el('p', 'Trajectory could not be opened for this conversation.', 'error-text'))
      }, { signal })
      const evidenceLabels = { 'graph-update': 'Indexed graph update', 'observed-mutation': 'Observed file mutation', 'recorded-diff': 'Recorded tool diff', 'declared-file': 'Declared file path', 'timing-only': 'Timing only · possible action' }
      function updateAssociations() {
        if (batches && trajectory) linkedActions = associateTrajectory(batches, trajectory, task)
        renderTrajectory(); publishFrame()
      }
      function loadActions(force = false, loadSignal = signal) {
        if (actionRequest && !force) return actionRequest
        const generation = ++actionVersion
        actionError = undefined
        actionRequest = get('task-actions', { session_id: task.session_id, turn_seq: task.turn_seq }, loadSignal).then(value => {
          if (loadSignal.aborted || generation !== actionVersion) return
          trajectory = value; updateAssociations()
        }).catch(error => {
          if (!loadSignal.aborted && generation === actionVersion) { actionError = error.message; actionRequest = undefined; renderTrajectory() }
          else if (generation === actionVersion) actionRequest = undefined
        })
        return actionRequest
      }

      function renderTrajectory() {
        trajectoryPanel.hidden = mode !== 'replay' || !replayFrame
        if (trajectoryPanel.hidden) return
        trajectoryPanel.replaceChildren(el('h4', 'Agent actions in Trajectory'))
        if (!replayFrame.batch) {
          trajectoryPanel.append(el('p', 'Task checkpoint.', 'knowledge-note')); return
        }
        if (actionError) {
          trajectoryPanel.append(el('p', 'Trajectory could not be loaded.', 'knowledge-note'), button('Retry', () => { loadActions(); renderTrajectory() })); return
        }
        if (!linkedActions) { trajectoryPanel.append(el('p', 'Matching recorded actions…', 'knowledge-note')); return }
        const actions = linkedActions.get(replayFrame.batch.id) ?? []
        if (!actions.length) {
          trajectoryPanel.append(el('p', trajectory.trajectoryAvailable === false ? 'The original Trajectory is no longer available.' : 'No matching agent action was recorded for this graph update.', 'knowledge-note')); return
        }
        for (const action of actions) {
          const row = el('div', undefined, 'graph-trajectory-action')
          const focused = selectedFocus && currentMatch() ? !!selectedFocus.callId && matchesTrajectoryCall(action, selectedFocus.sessionId, selectedFocus.callId) : embedded && action.sessionId === sessionId
          if (focused) row.dataset.actionFocus = 'true'
          const description = el('div', undefined, 'graph-trajectory-description')
          const name = el('strong', action.tool)
          const evidence = el('span', evidenceLabels[action.evidence], 'graph-trajectory-evidence'); evidence.dataset.evidence = action.evidence
          description.append(name, evidence)
          if (focused) description.append(el('span', selectedFocus?.fromAgent ? 'Selected in Agent trace' : selectedFocus && currentMatch() ? 'Selected in Trajectory' : 'At this Replay step', 'graph-trajectory-selected'))
          const time = new Date(action.startedAt)
          description.append(el('small', `${Number.isFinite(time.getTime()) ? time.toLocaleTimeString() : 'Time unavailable'}${action.sessionId !== task.session_id ? ' · Other conversation' : ''}`))
          if (action.paths.length) description.append(el('small', action.paths.join(' · '), 'graph-trajectory-paths'))
          const jump = button(embedded && action.sessionId === sessionId ? 'Focus in Trajectory' : 'Open in Trajectory ↗', () => {
            onManual(); player.pause()
            bookmarkFrame()
            window.parent.postMessage({ kind: 'ai-infra-graph-trajectory', sessionId, actionSessionId: action.sessionId,
              callId: action.focusCallId ?? action.callId }, window.location.origin)
          })
          row.append(description, jump); trajectoryPanel.append(row)
        }
      }

      const modeSelect = el('select'); modeSelect.setAttribute('aria-label', 'Comparison view')
      for (const [value, label] of [['side-by-side','Before / After'], ['changes','Changes overlay'], ['before','Before'], ['after','After'], ['replay','Replay timeline']]) { const option = el('option',label); option.value=value;modeSelect.append(option) }
      const scopeLabel = el('span', 'Project', 'graph-task-scope')
      const up = button('Up', () => { stopAutoCamera(); followChanges = false; follow.checked = false; scope=scope.split('/').slice(0,-1).join('/'); renderMaps() })
      const check = el('input'); check.type='checkbox'; const checkLabel=el('label'); checkLabel.append(check, ' Changed links only')
      const ghosts = el('input'); ghosts.type='checkbox'; ghosts.checked=true
      const ghostsLabel = el('label'); ghostsLabel.hidden=true; ghostsLabel.append(ghosts, ' Show removed links')
      const follow = el('input'); follow.type = 'checkbox'; follow.checked = followChanges
      const followLabel = el('label'); followLabel.hidden = true; followLabel.append(follow, ' Follow changes')
      const auto = el('input'); auto.type = 'checkbox'; auto.checked = autoCamera
      const autoLabel = el('label'); autoLabel.hidden = true; autoLabel.append(auto, ' Auto camera')
      autoLabel.title = 'Follow changed nodes and links. Manual zoom or pan pauses the camera while Live continues.'
      function updateCameraControls() {
        autoLabel.hidden = !embedded || !liveMode || mode !== 'replay'
        auto.checked = autoCamera
        follow.disabled = embedded && liveMode && !autoCamera
        followLabel.title = follow.disabled ? 'Enable Auto camera to follow changed directories' : 'Automatically open the directory containing the changes'
        minimap?.setVisible(embedded && liveMode && mode === 'replay')
      }
      function stopAutoCamera() {
        if (liveMode && autoCamera) { autoCamera = false; updateCameraControls() }
      }
      function viewportSize() {
        return { width: replayViewport?.clientWidth || 560, height: replayViewport?.clientHeight || 360 }
      }
      function readCamera() {
        const box = replayMotion?.cameraBox
        return box && replayPlan ? { box, overview: overviewCamera(replayPlan, viewportSize()) } : undefined
      }
      function manualCamera(box) {
        stopAutoCamera(); replayMotion?.setCamera(box)
      }
      function projectOverview() {
        if (!replayFrame || !replayUniverse) return undefined
        if (projectUniverse !== replayUniverse) {
          projectUniverse = replayUniverse; projectPlan = layout(aggregateTaskGraph(replayUniverse, '').nodes)
        }
        return { plan: projectPlan, view: compareTaskGraphs(replayFrame.previous, replayFrame.current, ''), focus: trajectoryGraphFocus(replayFrame, graphFocus(), '') }
      }
      function navigateMinimap({ x, y, project }) {
        const camera = readCamera()
        if (!camera) return
        if (project && scope) {
          const whole = projectOverview()
          if (!whole) return
          stopAutoCamera(); scope = ''; zoom = 100
          const overview = overviewCamera(whole.plan, viewportSize())
          renderMaps(undefined, centerCameraAt(camera.box, overview, x, y))
        } else manualCamera(centerCameraAt(camera.box, camera.overview, x, y))
      }
      function resizeReplayCamera() {
        if (!replayViewport || !replayMotion?.cameraBox || !replayPlan || !cameraSize || signal.aborted) return
        const size = viewportSize()
        if (size.width === cameraSize.width && size.height === cameraSize.height) return
        const previous = replayMotion.cameraBox, oldOverview = overviewCamera(replayPlan, cameraSize)
        let box
        if (liveMode && autoCamera && cameraFocus && replayFrame.batch) box = liveCameraBox(replayPlan, size, cameraFocus, cameraView.edges)
        else if (previous.every((value, index) => Math.abs(value - oldOverview[index]) < .02)) box = overviewCamera(replayPlan, size)
        else box = resizeCamera(previous, cameraSize, size)
        cameraSize = size; replayMotion.setCamera(box)
      }
      auto.addEventListener('change', () => {
        autoCamera = auto.checked; updateCameraControls()
        if (autoCamera) { followFrame(); renderMaps({ animate: true }) }
        else if (replayMotion?.cameraBox) replayMotion.setCamera(replayMotion.cameraBox)
      })
      follow.addEventListener('change', () => { followChanges = follow.checked; followFrame(); renderMaps(liveMode && autoCamera ? { animate: true } : undefined) })
      check.addEventListener('change',()=> {changesOnly=check.checked;renderMaps()})
      ghosts.addEventListener('change',()=> {showRemoved=ghosts.checked;renderMaps()})
      function changeZoom(value) {
        const previousZoom = zoom; zoom = value
        replayMotion?.finish()
        if (mode === 'replay' && replayViewport) {
          const drawing = replayViewport.querySelector('svg')
          if (drawing) {
            const anchorX = replayViewport.scrollLeft + replayViewport.clientWidth/2, anchorY = replayViewport.scrollTop + replayViewport.clientHeight/2
            replayMotion?.setZoom(zoom); drawing.style.width = `${zoom}%`
            replayViewport.scrollLeft = zoom === 100 ? 0 : anchorX * zoom / previousZoom - replayViewport.clientWidth/2
            replayViewport.scrollTop = zoom === 100 ? 0 : anchorY * zoom / previousZoom - replayViewport.clientHeight/2
            return
          }
        }
        renderMaps()
      }
      function zoomControl(direction) {
        const camera = embedded && mode === 'replay' && readCamera()
        if (camera) {
          const factor = direction > 0 ? 1.25 : 1 / 1.25
          manualCamera(direction === 0 ? camera.overview : zoomCamera(camera.box, viewportSize(), camera.overview, factor))
        } else changeZoom(direction === 0 ? 100 : Math.max(50, Math.min(300, zoom + direction * 25)))
      }
      let resumeStep, resumeBatch, resumeLatest = startLive
      const splitButton = button('Split with Trajectory', () => {
        player.pause(); bookmarkFrame()
        window.parent.postMessage({ kind: 'ai-infra-graph-split-open', sessionId, projectId }, window.location.origin)
      })
      splitButton.hidden = true
      const codePanel = el('section', undefined, 'graph-replay-code')
      const emptyCode = el('p', 'No changed references at this step.', 'knowledge-note')
      codePanel.hidden = true
      codePanel.append(emptyCode)
      let selectedCode, pendingSite
      const codeButton = button('Code View', () => {
        codePreference = !codeEnabled()
        renderCode()
        if (codePreference) codePanel.scrollIntoView({ block: 'nearest' })
      })
      codeButton.classList.add('graph-code-toggle')
      codeButton.hidden = true
      const codeEnabled = () => mode === 'replay' && (codePreference ?? (embedded || !!selectedFocus))
      const codeLinks = createCodeLinks(codePanel, {
        ...codeLinkOptions({ get, sessionId, projectId }, signal),
        onSelect(site, index, manual) {
          selectedCode = { id: replayFrame.batch.id, index }
          if (manual && !liveMode) player.pause()
          markCodeEdge()
        },
      })
      function edgeForSite(site) {
        const fileScope = replayFrame.current.files.includes(scope) || replayFrame.previous.files.includes(scope)
        return pairKey(groupTaskPath(site.source_file, scope, fileScope), groupTaskPath(site.target_file, scope, fileScope))
      }
      function markCodeEdge() {
        const batch = replayFrame?.batch
        const site = codeEnabled() && selectedCode && batch?.id === selectedCode.id && batch.dependency_changes.sites[selectedCode.index]
        const key = site && edgeForSite(site)
        for (const edge of maps.querySelectorAll('.graph-task-edge[data-code-index]')) {
          edge.toggleAttribute('data-code-focus', edge.dataset.edgeKey === key)
        }
      }
      function enableCodeEdges(graph) {
        const sites = replayFrame.batch?.dependency_changes?.sites
        if (!sites?.length) return
        const indices = new Map()
        sites.forEach((site, index) => {
          const key = edgeForSite(site)
          if (!indices.has(key)) indices.set(key, index)
        })
        for (const edge of graph.querySelectorAll('.graph-task-edge')) {
          const index = indices.get(edge.dataset.edgeKey)
          if (index === undefined) continue
          edge.dataset.codeIndex = index
          edge.setAttribute('role', 'button')
          edge.setAttribute('tabindex', '0')
          edge.setAttribute('aria-label', 'View code for ' + edge.querySelector('title').textContent)
        }
      }
      function openEdge(event) {
        if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return
        const edge = event.target.closest('.graph-task-edge[data-code-index]')
        if (!edge || !replayFrame?.batch || edge.dataset.replayMotion === 'exit' && edge.dataset.change !== 'removed') return
        const index = Number(edge.dataset.codeIndex)
        const site = replayFrame.batch.dependency_changes.sites[index]
        if (!site || edgeForSite(site) !== edge.dataset.edgeKey) return
        event.preventDefault()
        openSite(replayFrame.batch, index)
      }
      maps.addEventListener('click', openEdge)
      maps.addEventListener('keydown', openEdge)
      function openSite(batch, index) {
        codePreference = true
        pendingSite = { id: batch.id, index }
        if (mode === 'replay' && replayFrame?.batch?.id === batch.id) {
          if (!liveMode) player.pause()
          renderCode()
        } else {
          onManual()
          resumeBatch = batch.id
          selectMode('replay')
        }
      }
      function renderCode() {
        const enabled = codeEnabled()
        codeButton.hidden = mode !== 'replay'
        codeButton.setAttribute('aria-pressed', String(enabled))
        codePanel.hidden = !enabled
        const batch = replayFrame?.batch
        const sites = batch?.dependency_changes?.sites ?? []
        // A resize would interrupt the ongoing camera animation on file-only
        // steps or when the first dependency arrives in an empty timeline.
        maps.dataset.code = String(enabled)
        emptyCode.hidden = !!sites.length
        if (!enabled || !sites.length) { codeLinks.clear(); markCodeEdge(); return }
        const requested = pendingSite?.id === batch.id
        const index = requested ? pendingSite.index : preferredCodeSite(sites, currentMatch()?.paths)
        pendingSite = undefined
        codeLinks.show({ sites, index, batch, live: liveMode })
        if (requested) codePanel.scrollIntoView({ block: 'nearest' })
      }

      const replayButton = button('Replay', () => { onManual(); selectMode(mode === 'replay' ? 'side-by-side' : 'replay') })
      function selectMode(value) {
        mode = value; modeSelect.value = value
        maps.dataset.code = String(codeEnabled())
        replayButton.textContent = mode === 'replay' ? 'Comparison' : 'Replay'
        replayButton.setAttribute('aria-pressed', String(mode === 'replay'))
        ghostsLabel.hidden = mode !== 'replay'
        followLabel.hidden = !embedded || mode !== 'replay'
        updateCameraControls()
        splitButton.hidden = embedded || mode !== 'replay'
        if (mode === 'replay') { renderMaps(); loadActions(); replayReady = player.show(resumeStep, resumeBatch, resumeLatest); resumeStep = resumeBatch = undefined; resumeLatest = false; renderTrajectory(); renderFocus() }
        else { player.hide(); renderCode(); replayDetail.hidden = true; trajectoryPanel.hidden = true; focusPanel.hidden = true; if (embedded) onReplayFrame(null); renderMaps() }
      }
      modeSelect.addEventListener('change',()=>{ onManual(); selectMode(modeSelect.value) })
      controls.append(up, scopeLabel, modeSelect, replayButton, splitButton, codeButton, checkLabel, ghostsLabel, followLabel, autoLabel,
        button('−',()=>zoomControl(-1)), button('Fit',()=>zoomControl(0)),button('+',()=>zoomControl(1)))
      const player = mountTaskReplay({container: replayPanel, comparison, signal, onManual,
        getPage: (cursor, replaySignal) => get('dependency-history', { before: cursor, after_id: comparison.from_id, through_id: comparison.through_id, limit: 100 }, replaySignal),
        onLoaded(loaded) { batches = loaded; updateAssociations() },
        onFrame(frame, universe, transition) {
          if (replayUniverse !== universe) replayPlan = undefined
          replayFrame = frame; replayUniverse = universe
          if (mode !== 'replay') return
          followFrame(); renderMaps(transition); renderCode(); renderTrajectory(); renderFocus(); publishFrame()
          const heading = el('h4', frame.batch ? 'Changes at this update' : frame.label)
          replayDetail.replaceChildren(heading)
          if (frame.batch) replayDetail.append(renderTaskBatch(frame.batch, openSite, true, graphFocus()))
          else replayDetail.append(el('p', frame.position === 0 ? 'The saved graph before the task started.' : 'The saved graph at the final checkpoint.', 'knowledge-note'))
          replayDetail.hidden = false
        },
      })
      function renderMaps(transition, cameraOverride) {
        scopeLabel.textContent=scope||'Project'; up.disabled=!scope
        if (mode === 'replay' && !replayFrame) {
          disposeReplayViewport(); maps.replaceChildren(el('p','Loading timeline…','knowledge-note')); rows.replaceChildren(); return
        }
        const view = mode === 'replay' ? compareTaskGraphs(replayFrame.previous, replayFrame.current, scope) : compareTaskGraphs(comparison.before, comparison.after, scope)
        const drill=path=>{stopAutoCamera();followChanges=false;follow.checked=false;scope=path;zoom=100;renderMaps()}
        if (mode === 'replay') {
          const scopeChanged = replayScope !== scope
          if (scopeChanged || !replayPlan) { replayPlan = layout(aggregateTaskGraph(replayUniverse, scope).nodes); replayScope = scope }
          if (!replayViewport) {
            maps.replaceChildren(); maps.dataset.mode = 'replay'
            const box = el('section', undefined, 'graph-task-map-box'); replayHeading = el('h4')
            replayViewport = el('div', undefined, 'graph-task-map-viewport graph-replay-viewport'); box.append(replayHeading, replayViewport); maps.append(box)
            replayMotion = createReplayMotion(replayViewport, { onCameraChange: camera => minimap?.setCamera(camera) })
            if (embedded) {
              box.classList.add('graph-minimap-host')
              replayViewport.classList.add('graph-camera-viewport')
              bindReplayCamera(replayViewport, { read: readCamera, write: manualCamera, signal })
              minimap = createReplayMinimap(box, { navigate: navigateMinimap, readProject: projectOverview, expanded: minimapExpanded,
                onExpanded(value) { minimapExpanded = value }, signal })
              minimap.setVisible(liveMode)
              resizeObserver = new ResizeObserver(resizeReplayCamera); resizeObserver.observe(replayViewport)
            }
          }
          replayHeading.textContent = `${replayFrame.label} · ${replayFrame.current.files.length} files · ${countReferences(replayFrame.current)} references`
          const x = replayViewport.scrollLeft, y = replayViewport.scrollTop
          const actionFocus = trajectoryGraphFocus(replayFrame, graphFocus(), scope)
          const graph = draw(view, replayPlan, showRemoved ? 'changes' : 'after', scope, drill, embedded ? 100 : zoom, changesOnly, actionFocus)
          if (embedded) {
            const size = viewportSize(), previous = scopeChanged ? undefined : replayMotion.cameraBox
            const overview = overviewCamera(replayPlan, size)
            let camera = previous ?? overview
            if (cameraOverride) camera = cameraOverride
            else if (liveMode && autoCamera) {
              camera = replayFrame.batch ? liveCameraBox(replayPlan, size, actionFocus, view.edges, scopeChanged ? undefined : replayMotion.cameraTargetBox) : overview
            } else if (restoredCamera?.scope === scope) {
              camera = resizeCamera(restoredCamera.box, restoredCamera.size, size)
            } else if (!previous && zoom !== 100) camera = zoomCamera(overview, size, overview, zoom / 100)
            restoredCamera = undefined
            graph.setAttribute('viewBox', camera.join(' '))
            cameraSize = size; cameraView = view; cameraFocus = actionFocus
            minimap.update({ scope, plan: replayPlan, view, focus: actionFocus })
          }
          enableCodeEdges(graph)
          replayMotion.update(graph, replayPlan.positions,
            { animate: transition?.animate === true, duration: transition?.duration, ...(transition?.animate ? removedGraphKeys(view) : {}) })
          markCodeEdge()
          if (!embedded) { replayViewport.scrollLeft = scopeChanged ? 0 : x; replayViewport.scrollTop = scopeChanged ? 0 : y }
        } else {
          disposeReplayViewport(); maps.replaceChildren(); maps.dataset.mode=mode
          const plan = layout(view.nodes)
          const sides = mode==='side-by-side'?['before','after']:[mode]
          for (const side of sides) {
            const box=el('section',undefined,'graph-task-map-box'); box.append(el('h4', side==='before'?'Before':side==='after'?'After':'Changes'))
            const viewport=el('div',undefined,'graph-task-map-viewport'); viewport.append(draw(view,plan,side,scope,drill,zoom,changesOnly));box.append(viewport);maps.append(box)
          }
        }
        rows.replaceChildren(el('h4', mode === 'replay' ? 'Dependency changes at this step' : 'Changed dependencies in this view'))
        const changes=[...view.edges.values()].filter(e=>e.change!=='kept')
        for (const edge of changes) { const row=el('div',undefined,'graph-task-diff-row');row.dataset.change=edge.change;row.append(el('span',`${edge.source} → ${edge.target}`),el('strong',`${edge.change === 'added' ? '+' : edge.change === 'removed' ? '−' : '↔'} ${edge.before} → ${edge.after}`));rows.append(row) }
        if(!changes.length) rows.append(el('p','No net dependency changes in this view.','knowledge-note'))
      }
      const legend = el('div', undefined, 'graph-task-legend')
      for (const [kind, label] of [['added', '+ Added'], ['removed', '− Removed'], ['changed', '↔ Changed'], ['kept', 'Unchanged']]) { const item = el('span', label); item.dataset.change = kind; legend.append(item) }
      function applyFocus(next) {
        selectedFocus = next; matches = next.matches; focusMatch = matches.find(match => match.batchId === next.batchId)
        scope = preferredScope(focusMatch?.paths); zoom = 100; showRemoved = true; ghosts.checked = true
        resumeBatch = next.batchId; selectMode('replay')
      }
      async function readUpdates(after, through, refreshSignal) {
        return loadReplayBatches((cursor, pageSignal) => get('dependency-history', { before: cursor, after_id: after, through_id: through, limit: 100 }, pageSignal), refreshSignal)
      }
      function mergeUpdates(updates) {
        batches = [...new Map([...(batches ?? []), ...updates].map(batch => [batch.id, batch])).values()].sort((a, b) => a.id - b.id)
        if (trajectory) linkedActions = associateTrajectory(batches, trajectory, task)
      }
      async function followLive() {
        selectedFocus = undefined; matches = []; focusMatch = undefined
        if (mode !== 'replay') { resumeLatest = true; selectMode('replay') }
        await replayReady
        if (!signal.aborted) { player.latest({ animate: true }); renderFocus() }
      }
      async function refreshLive({ graph, actions, finalTask, refreshSignal }) {
        const control = AbortSignal.any([signal, refreshSignal])
        await replayReady; control.throwIfAborted()
        if (!batches) { replayReady = player.show(undefined, undefined, true); await replayReady; control.throwIfAborted(); if (!batches) return false }
        if (finalTask) {
          const finalComparison = await request('task-comparison', finalTask, control)
          control.throwIfAborted()
          if (!finalComparison.available) return false
          const reuse = comparison.from_id === finalComparison.from_id
          const from = reuse ? Math.min(comparison.through_id, finalComparison.through_id) : finalComparison.from_id
          const updates = await readUpdates(from, finalComparison.through_id, control)
          control.throwIfAborted()
          if (!reuse) batches = []
          batches = (batches ?? []).filter(batch => batch.id > finalComparison.from_id && batch.id <= finalComparison.through_id)
          comparison = finalComparison; Object.assign(task, finalTask); mergeUpdates(updates)
          player.replaceLive(comparison, batches, { animate: !prefersReducedReplayMotion() }); renderStats(); resetHistory(); void loadPage()
          await loadActions(true, control)
          return true
        }
        let updates = []
        if (graph) {
          updates = await readUpdates(comparison.through_id, undefined, control)
          control.throwIfAborted()
          if (updates.length) {
            mergeUpdates(updates)
            const latest = player.appendLive(updates, { animate: !prefersReducedReplayMotion() })
            if (latest) {
              comparison = { ...comparison, after: latest, through_id: updates.at(-1).id, captured_at: updates.at(-1).at }
              renderStats(); prependHistory(updates)
            }
          }
        }
        if (actions || updates.length) await loadActions(true, control)
        return updates.length > 0
      }
      activeReplay = { pause() {
          player.pause()
          if (embedded && replayMotion?.cameraBox) replayMotion.setCamera(replayMotion.cameraBox)
          replayMotion?.finish()
        },
        updateCameraControls,
        followLive, refreshLive, get updateCount() { return batches?.length ?? 0 },
        focus: applyFocus,
        hasBatch: id => !batches || batches.some(batch => batch.id === id),
        focusCall(callId) {
          player.pause()
          if (!batches || !linkedActions) return false
          const matched = findTrajectorySteps(batches, linkedActions, sessionId, callId)
          const best = preferredTrajectoryStep(matched)
          if (!best) return false
          applyFocus({ sessionId, callId, taskSessionId: task.session_id, turnSeq: task.turn_seq, matches: matched, batchId: best.batchId }); return true
        },
      }
      if (embedded) content.append(controls, replayPanel, legend, maps, codePanel, focusPanel, trajectoryPanel, rows, replayDetail, stats)
      else content.append(controls, replayPanel, focusPanel, trajectoryPanel, legend, maps, codePanel, rows, replayDetail)
      renderMaps()
      if (startLive) { bookmark = undefined; try { sessionStorage.removeItem(bookmarkKey) } catch {}; selectMode('replay') }
      else if (selectedFocus) {
        resumeBatch = selectedFocus.batchId; scope = preferredScope(focusMatch?.paths)
        bookmark = undefined; try { sessionStorage.removeItem(bookmarkKey) } catch {}
        selectMode('replay')
      } else if (bookmark?.task === keyOf(task)) {
        resumeStep = bookmark.position; scope = typeof bookmark.scope === 'string' ? bookmark.scope : ''; zoom = Math.max(50, Math.min(300, Number(bookmark.zoom) || 100))
        if (validCameraBox(bookmark.camera) && Number.isFinite(bookmark.cameraSize?.width) && bookmark.cameraSize.width > 0 && Number.isFinite(bookmark.cameraSize?.height) && bookmark.cameraSize.height > 0) restoredCamera = { scope, box: bookmark.camera, size: bookmark.cameraSize }
        bookmark = undefined; try { sessionStorage.removeItem(bookmarkKey) } catch {}
        selectMode('replay')
      } else if (embedded) { selectMode('replay') }
      const history=el('section',undefined,'graph-task-events'); history.append(el('h4','Task change history'))
      const entries=el('div',undefined,'graph-task-events-list'), more=button('Show older changes',()=>loadPage()); history.append(entries,more);content.append(history)
      let cursor=null, first=true, loading=false, historyVersion=0
      const historyIds = new Set()
      function appendHistoryBatch(batch) {
        if (historyIds.has(batch.id)) return undefined
        historyIds.add(batch.id)
        return renderTaskBatch(batch, openSite, embedded)
      }
      function prependHistory(updates) {
        const fragment = document.createDocumentFragment()
        for (const batch of [...updates].reverse()) { const entry = appendHistoryBatch(batch); if (entry) fragment.append(entry) }
        entries.querySelector('[data-empty-history]')?.remove(); entries.prepend(fragment)
      }
      function resetHistory() {
        historyVersion++; historyIds.clear(); entries.replaceChildren(); cursor = null; first = true; loading = false; more.hidden = false
      }
      async function loadPage() {
        if (loading || !first && cursor===null) return
        const generation = historyVersion
        loading=true;more.disabled=true
        try {
          const page=await get('dependency-history',{before:cursor,after_id:comparison.from_id,through_id:comparison.through_id,limit:10},signal)
          if(signal.aborted || generation !== historyVersion)return
          for (const batch of page.batches) { const entry = appendHistoryBatch(batch); if (entry) entries.append(entry) }
          if(first&&!page.batches.length&&!historyIds.size) { const empty=el('p','No dependency changes recorded for this task.','knowledge-note'); empty.dataset.emptyHistory='true'; entries.append(empty) }
          first=false;cursor=page.next_before;more.hidden=cursor===null
        } catch(error) { if(!signal.aborted && generation===historyVersion)entries.append(el('p',error.message,'error-text')) }
        finally {if(generation===historyVersion){loading=false;more.disabled=false}}
      }
      await loadPage()
    } catch (error) { if (!signal.aborted && version===selectionVersion) content.replaceChildren(...header, el('p', error.message, 'error-text')) }
  }
  try { await loadTasks() } catch (error) { if (win.element.open) content.replaceChildren(el('p', error.message, 'error-text')) }
  return {
    pause() { activeReplay?.pause() },
    enterLive() { liveMode = true; activeReplay?.updateCameraControls() },
    leaveLive() { liveMode = false; liveTurn = undefined; liveFinalized = false; activeReplay?.pause(); activeReplay?.updateCameraControls() },
    async syncLive(state, flags, refreshSignal) {
      refreshSignal.throwIfAborted()
      if (!win.element.open) return { phase: 'idle' }
      const turn = state?.turn
      if (state?.running && Number.isSafeInteger(turn)) {
        if (liveTurn !== turn || flags.rebase || !activeReplay || keyOf(selected) !== `${sessionId}:${turn}`) {
          tasks = await get('tasks', {}, refreshSignal); refreshSignal.throwIfAborted()
          const target = tasks.find(task => task.session_id === sessionId && task.turn_seq === turn && !task.ended_at)
          if (!target) return { phase: 'waiting' }
          liveTurn = turn; liveFinalized = false
          if (!flags.rebase && selected && keyOf(selected) === keyOf(target) && activeReplay) { await activeReplay.followLive() }
          else { await select(target, true); refreshSignal.throwIfAborted(); await activeReplay?.followLive() }
        }
        refreshSignal.throwIfAborted()
        if (!activeReplay) return { phase: 'waiting' }
        await activeReplay.refreshLive({ ...flags, refreshSignal })
        return { phase: 'running', updates: activeReplay.updateCount }
      }
      if (liveTurn === undefined && Number.isSafeInteger(turn) && selected?.session_id === sessionId && selected.turn_seq === turn && !selected.ended_at && activeReplay) liveTurn = turn
      if (liveTurn !== undefined && !liveFinalized) {
        tasks = await get('tasks', {}, refreshSignal); refreshSignal.throwIfAborted()
        const finalTask = tasks.find(task => task.session_id === sessionId && task.turn_seq === liveTurn && task.ended_at && task.captured && task.status !== 'stopping')
        if (!finalTask || !activeReplay) {
          const pending = tasks.find(task => task.session_id === sessionId && task.turn_seq === liveTurn && !task.ended_at)
          if (pending && activeReplay) { await activeReplay.refreshLive({ ...flags, refreshSignal }); return { phase: 'waiting' } }
          return { phase: 'finishing' }
        }
        if (!await activeReplay.refreshLive({ finalTask, refreshSignal })) return { phase: 'finishing' }
        refreshSignal.throwIfAborted(); liveFinalized = true; renderTasks()
        return { phase: 'completed', updates: activeReplay.updateCount }
      }
      return { phase: liveFinalized ? 'completed' : 'idle', updates: activeReplay?.updateCount ?? 0 }
    },
    focusCall(callId) { return activeReplay?.focusCall(callId) ?? false },
    async focusAction(next) {
      if (!win.element.open) return
      if (selected && keyOf(selected) === `${next.taskSessionId}:${next.turnSeq}` && activeReplay?.hasBatch(next.batchId)) { activeReplay.focus(next); return }
      requestedFocus = next
      const task = tasks.find(item => keyOf(item) === `${next.taskSessionId}:${next.turnSeq}`)
      if (task) await select(task)
      else await loadTasks()
    },
    close: win.close,
  }
}
