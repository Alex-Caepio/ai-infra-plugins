// Consume the graph's existing SSE stream. The native index supplies exact
// reference sites, so no additional graph comparisons or filesystem scans run.
const scope = /\/sessions\/([^/]+)\/projects\/([a-f0-9]{16})\//.exec(globalThis.location?.pathname ?? '')
const sessionId = scope && decodeURIComponent(scope[1])
const projectId = scope?.[2]
const batches = new Map()
const updates = new EventTarget()
const svgNS = 'http://www.w3.org/2000/svg'

function mergeBatch(batch) {
  if (!Number.isSafeInteger(batch?.id) || !batch.dependency_changes?.sites?.length || batches.has(batch.id)) return false
  batches.set(batch.id, batch)
  return true
}

export function recordDependencyEvents(event) {
  if (event?.project_id !== projectId || !event.dependency_changes?.history_id) return
  const batch = { id: event.dependency_changes.history_id, at: event.at, dependency_changes: event.dependency_changes }
  if (mergeBatch(batch)) updates.dispatchEvent(new CustomEvent('change', { detail: batch }))
}

export function refreshDependencyHistory() { updates.dispatchEvent(new Event('refresh')) }

async function graphRequest(name, query = {}) {
  const url = new URL(`api/projects/${projectId}/graph/${name}`, new URL('./', location.href))
  for (const [key, value] of Object.entries(query)) if (value !== null && value !== undefined) url.searchParams.set(key, value)
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Graph Map ${name} returned HTTP ${response.status}`)
  return response.json()
}

// A database id identifies every committed batch. History pages may arrive
// out of order (e.g. SSE reconnect), so task overlays fold them in id order.
export function foldTaskSites(events, clearedId = 0) {
  const latest = new Map()
  const siteKey = (site, line) => JSON.stringify([site.source_file, site.source_symbol, site.target_file, site.target_symbol, site.relation, line])
  for (const event of [...events].sort((a, b) => a.id - b.id)) {
    if (event.id <= clearedId) continue
    for (const site of event.dependency_changes.sites) {
      if (site.previous_line) {
        const previous = latest.get(siteKey(site, site.previous_line))
        latest.delete(siteKey(site, site.previous_line))
        // A newly created reference remains green even if its line is moved later in the task.
        if (previous?.change === 'added') { latest.set(siteKey(site, site.line), { ...site, change: 'added' }); continue }
      }
      latest.set(siteKey(site, site.line), site)
    }
  }
  return [...latest.values()]
}

const element = (tag, text, className) => {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}
const svg = (tag, attrs = {}) => {
  const node = document.createElementNS(svgNS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  return node
}
const label = { added: 'Added', removed: 'Removed', moved: 'Moved' }
const sign = { added: '+', removed: '−', moved: '↔' }

export function visibleEndpoint(nodes, file, symbol, members) {
  if (!file) return undefined
  if (symbol) {
    const exact = nodes.get(symbol) ?? nodes.get(`${file}#${symbol}`)
    if (exact) return exact
    const member = (members ? members.get(file) ?? [] : [...nodes.values()].filter(node => node.key.startsWith(`${file}#`))).find(node =>
      node.label === symbol || node.key.endsWith(`:${symbol}`))
    if (member) return member
  }
  let path = file
  while (path) {
    if (nodes.has(path)) return nodes.get(path)
    const slash = path.lastIndexOf('/')
    if (slash < 0) break
    path = path.slice(0, slash)
  }
  return undefined
}

function drawChanges(plane, layout, sites) {
  plane.querySelector(':scope > .graph-live-overlay')?.remove()
  if (!layout?.nodes?.length || !sites.length) return
  const nodes = new Map(layout.nodes.map(node => [node.key, node]))
  const members = new Map()
  for (const node of layout.nodes) {
    if (!node.key.includes('#')) continue
    const file = node.key.split('#')[0]
    if (!members.has(file)) members.set(file, [])
    members.get(file).push(node)
  }
  const overlay = svg('svg', { class: 'graph-live-overlay', width: layout.width, height: layout.height, 'aria-hidden': 'true' })
  const defs = svg('defs')
  for (const change of Object.keys(label)) {
    const marker = svg('marker', { id: `graph-live-arrow-${change}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 5, markerHeight: 5, orient: 'auto-start-reverse' })
    marker.append(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', 'data-change': change, class: 'graph-live-marker' }))
    defs.append(marker)
  }
  overlay.append(defs)
  const drawn = new Set()
  const width = layout.nodeWidth, height = layout.nodeHeight
  const markNode = (node, kind) => {
    if (!node || drawn.has(`node:${node.key}:${kind}`)) return
    drawn.add(`node:${node.key}:${kind}`)
    overlay.append(svg('rect', { x: node.x - 3, y: node.y - 3, width: width + 6, height: height + 6, rx: 7, class: 'graph-live-node', 'data-change': kind }))
  }
  for (const site of sites) {
    const from = visibleEndpoint(nodes, site.source_file, site.source_symbol, members)
    const to = visibleEndpoint(nodes, site.target_file, site.target_symbol, members)
    markNode(from, site.change)
    markNode(to, site.change)
    if (!from || !to || from.key === to.key) continue
    const pair = JSON.stringify([from.key, to.key, site.change])
    if (drawn.has(pair)) continue
    drawn.add(pair)
    const right = from.x <= to.x
    const x1 = from.x + (right ? width : 0), x2 = to.x + (right ? 0 : width)
    const offset = site.change === 'removed' ? 5 : site.change === 'moved' ? -5 : 0
    const y1 = from.y + height / 2 + offset, y2 = to.y + height / 2 + offset
    const curve = Math.max(28, Math.abs(x2 - x1) / 2) * (right ? 1 : -1)
    overlay.append(svg('path', { d: `M ${x1} ${y1} C ${x1 + curve} ${y1} ${x2 - curve} ${y2} ${x2} ${y2}`,
      class: 'graph-live-edge', 'data-change': site.change, 'marker-end': `url(#graph-live-arrow-${site.change})` }))
  }
  if (drawn.size) plane.append(overlay)
}

export function mountLiveGraph({ snapshot, openSource, openBatch, locate, showFailure }) {
  const note = document.getElementById('graph-map-note')
  const canvas = document.getElementById('graph-map-canvas')
  if (!note || !canvas) return
  const panel = element('details', undefined, 'graph-live-panel')
  panel.id = 'graph-live-panel'
  const summary = element('summary', 'Live dependencies · waiting for changes')
  summary.setAttribute('aria-live', 'polite')
  const list = element('div', undefined, 'graph-live-list')
  list.setAttribute('role', 'list')
  const footer = element('div', undefined, 'graph-live-footer')
  const more = element('button', 'Show more', 'button compact')
  const clear = element('button', 'Clear highlights', 'button compact')
  const info = element('span', undefined, 'graph-live-info')
  more.type = clear.type = 'button'
  footer.append(info, more, clear)
  panel.append(summary, list, footer)
  note.after(panel)
  let limit = 50, initialized = false, picked, frame = 0, clearedId = 0
  let recentSites = [], manualBatch, task, taskGeneration = 0, taskRequest = 0, parentState, taskPoll
  let historyCursor = null, historyHighWater = 0, historyHighWaterAt, historyLoaded = false, historyLoading = false, refreshQueued = false
  const taskBatches = new Map()

  function includeInTask(batch) {
    if (!task || taskBatches.has(batch.id) || Date.parse(batch.at) < Date.parse(task.startedAt)) return false
    taskBatches.set(batch.id, batch)
    return true
  }

  async function loadHistory(older = false) {
    if (historyLoading) { if (!older) refreshQueued = true; return }
    if (older && (!historyLoaded || historyCursor === null)) return
    historyLoading = true
    more.disabled = true
    try {
      const previousNewest = historyHighWater
      const since = older ? undefined : historyHighWaterAt
      let changed = !historyLoaded || older
      let cursor = older ? historyCursor : null
      do {
        const page = await graphRequest('dependency-history', { before: cursor, since, limit: 25 })
        for (const batch of page.batches) {
          changed = mergeBatch(batch) || changed
          changed = includeInTask(batch) || changed
          if (batch.id > historyHighWater) { historyHighWater = batch.id; historyHighWaterAt = batch.at }
        }
        if (older || !historyLoaded) historyCursor = page.next_before
        cursor = page.next_before
        // A reconnect may have missed more than one page. Fill the gap
        // back to the newest batch previously seen by this view.
        if (older || !previousNewest || page.batches.some(batch => batch.id <= previousNewest)) break
      } while (cursor !== null)
      historyLoaded = true
      if (changed) render()
    } catch (error) { showFailure(error) }
    finally {
      historyLoading = false
      more.disabled = false
      if (refreshQueued) { refreshQueued = false; void loadHistory() }
    }
  }

  async function restoreTaskHistory(active, generation) {
    try {
      let cursor = null
      do {
        const page = await graphRequest('dependency-history', { before: cursor, since: active.startedAt, limit: 25 })
        if (generation !== taskGeneration || task !== active) return
        for (const batch of page.batches) includeInTask(batch)
        cursor = page.next_before
      } while (cursor !== null)
      updateHighlights()
      render()
    } catch (error) { if (generation === taskGeneration) showFailure(error) }
  }

  function stopTask() {
    ++taskGeneration
    ++taskRequest
    task = undefined
    taskBatches.clear()
    manualBatch = undefined
    clearedId = 0
    clearInterval(taskPoll)
    taskPoll = undefined
    render()
  }

  async function syncTask() {
    if (parentState?.running === false) { if (task) stopTask(); return }
    const request = ++taskRequest
    try {
      const current = await graphRequest('task')
      if (request !== taskRequest || parentState?.running === false) return
      if (!(parentState?.running ?? current.running)) { if (task) stopTask(); return }
      if (!current.startedAt || (parentState?.turn !== null && parentState?.turn !== undefined && parentState.turn !== current.turn)) return
      if (task?.turn === current.turn && task.startedAt === current.startedAt) return
      const generation = ++taskGeneration
      task = { turn: current.turn, startedAt: current.startedAt }
      taskBatches.clear()
      manualBatch = undefined
      clearedId = 0
      for (const batch of batches.values()) includeInTask(batch)
      clearInterval(taskPoll)
      // Periodic indexed reads also pick up changes persisted by a separate
      // MCP graph process, even if its process-local SSE event was unavailable.
      taskPoll = setInterval(() => { void loadHistory(); if (!parentState) void syncTask() }, 5000)
      render()
      await restoreTaskHistory(task, generation)
    } catch (error) { if (request === taskRequest) showFailure(error) }
  }

  function receiveTask(event) {
    if (event.origin !== location.origin || event.source !== window.parent || event.data?.kind !== 'ai-infra-graph-task' || event.data.sessionId !== sessionId || typeof event.data.running !== 'boolean') return
    const previous = parentState
    parentState = { running: event.data.running, turn: event.data.turn }
    if (!parentState.running) { if (task || previous?.running) stopTask(); return }
    if (previous?.running && previous.turn === parentState.turn && task?.turn === parentState.turn) return
    void syncTask()
  }

  function queuePaint() {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const plane = canvas.querySelector('.graph-map-plane')
      if (!plane) return
      if (!recentSites.length && !picked) { plane.querySelector(':scope > .graph-live-overlay')?.remove(); return }
      try {
        const active = snapshot()
        const sites = active.state?.target && active.state.target !== 'live' ? [] : picked ? [picked, ...recentSites] : recentSites
        drawChanges(plane, active.layout, sites)
      } catch (error) { showFailure(error) }
    })
  }

  function updateHighlights() {
    recentSites = task ? foldTaskSites(taskBatches.values(), clearedId) : manualBatch && manualBatch.id > clearedId ? manualBatch.dependency_changes.sites : []
    clear.hidden = !recentSites.length && !picked
    queuePaint()
  }

  function render() {
    const recent = [...batches.values()].sort((a, b) => b.id - a.id)
    const totals = { added: 0, removed: 0, moved: 0 }
    const sites = []
    for (const event of recent) {
      for (const kind of Object.keys(totals)) totals[kind] += event.dependency_changes[kind] ?? 0
      sites.push(...event.dependency_changes.sites.map((site, index) => ({ ...site, at: event.at, batch: event, index })))
    }
    const total = totals.added + totals.removed + totals.moved
    summary.textContent = `Live dependencies · ${task ? 'Task running' : 'Task idle'}${total ? ` · +${totals.added} −${totals.removed} ↔${totals.moved}` : ' · waiting for changes'}`
    if (total && !initialized) { panel.open = true; initialized = true }
    const fragment = document.createDocumentFragment()
    for (const site of sites.slice(0, limit)) {
      const row = element('div', undefined, 'graph-live-row'); row.setAttribute('role', 'listitem'); row.dataset.change = site.change
      const kind = element('span', `${sign[site.change]} ${label[site.change]}`, 'graph-live-kind')
      const content = element('div', undefined, 'graph-live-content')
      const location = element('button', `${site.source_file}:${site.line}`, 'graph-live-location'); location.type = 'button'
      location.title = site.change === 'removed' ? 'Open the former reference location in the current checkout' : 'Open the reference line in the current checkout'
      location.addEventListener('click', () => openSource({ file: site.source_file, line: site.line }).catch(showFailure))
      const relation = element('span', `${site.relation} → ${site.target_file}${site.target_symbol ? ` · ${site.target_symbol}` : ''}`, 'graph-live-relation')
      const time = element('span', `${new Date(site.at).toLocaleString()}${site.previous_line ? ` · from line ${site.previous_line}` : ''}${site.change === 'removed' ? ' · former line' : ''}`, 'graph-live-time')
      content.append(location, relation, time)
      const show = element('button', 'Locate', 'button compact'); show.type = 'button'
      show.addEventListener('click', async () => {
        picked = site
        updateHighlights()
        try { await locate(site); queuePaint() } catch (error) { showFailure(error) }
      })
      const code = element('button', 'Code', 'button compact'); code.type = 'button'
      code.addEventListener('click', () => openBatch(site.batch, site.index))
      row.append(kind, content, code, show); fragment.append(row)
    }
    if (!sites.length) fragment.append(element('p', 'New references will appear here as indexed files change.', 'knowledge-note'))
    list.replaceChildren(fragment)
    info.textContent = total ? `${Math.min(limit, sites.length)} of ${total} loaded changes${historyCursor !== null ? ' · older history available' : ''}` : ''
    more.hidden = limit >= sites.length && historyCursor === null
    updateHighlights()
  }
  more.addEventListener('click', async () => {
    limit += 50
    const available = [...batches.values()].reduce((count, batch) => count + batch.dependency_changes.sites.length, 0)
    if (available < limit && historyCursor !== null) await loadHistory(true)
    render()
  })
  clear.addEventListener('click', () => {
    picked = undefined
    clearedId = 0
    for (const id of batches.keys()) clearedId = Math.max(clearedId, id)
    for (const id of taskBatches.keys()) clearedId = Math.max(clearedId, id)
    manualBatch = undefined
    updateHighlights()
  })
  updates.addEventListener('change', event => {
    window.dispatchEvent(new CustomEvent('graph-code-update', { detail: event.detail }))
    if (task) includeInTask(event.detail)
    else if (!parentState?.running) manualBatch = event.detail
    render()
  })
  updates.addEventListener('refresh', () => { void loadHistory(); if (!parentState || parentState.running) void syncTask() })
  window.addEventListener('message', receiveTask)
  window.parent.postMessage({ kind: 'ai-infra-graph-task-request', sessionId }, location.origin)
  void loadHistory()
  void syncTask()
  window.addEventListener('pagehide', () => clearInterval(taskPoll), { once: true })
  // Graph replacement or a completed in-place patch may change the layout.
  new MutationObserver(queuePaint).observe(canvas, { childList: true, attributes: true, attributeFilter: ['aria-busy'] })
  canvas.addEventListener('pointerup', queuePaint)
  render()
}
