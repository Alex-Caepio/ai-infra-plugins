import { button, el } from './code-links.js'
import { nextPinSlot, pinColor } from './inline-network.js'
import { createRuntimeTraceView, formatDuration } from './runtime-trace-view.js'

const svg = tag => document.createElementNS('http://www.w3.org/2000/svg', tag)
const keyOf = (node, line) => JSON.stringify([node, line ?? null])
const stage = { frontend: 'Client / frontend', backend: 'Backend', database: 'Database', unresolved: 'Unresolved API' }

export function flowColumns(flow, databaseOnly = false) {
  const grouped = Map.groupBy(flow.nodes.filter(node => !databaseOnly || node.database_path), node => node.depth)
  return [...grouped].sort(([a], [b]) => a - b).map(([depth, nodes]) => ({ depth, nodes }))
}

export function flowLinks(flow, direction = 'both', databaseOnly = false) {
  const result = []
  for (const edge of flow.edges) {
    if (databaseOnly && !edge.database_path) continue
    if (direction !== 'response') result.push({ id: edge.id + ':request', edge, direction: 'request',
      from: edge.from, fromLine: edge.source_line, to: edge.to, toLine: edge.target_line })
    if (direction !== 'request' && edge.response) {
      for (const line of new Set(edge.response.from_lines)) {
        result.push({ id: edge.id + ':response:' + line, edge, direction: 'response',
          from: edge.to, fromLine: line, to: edge.from, toLine: edge.response.to_line })
      }
      for (const line of edge.response.uses ?? []) {
        result.push({ id: edge.id + ':use:' + line, edge, direction: 'response', localUse: true,
          from: edge.from, fromLine: edge.response.to_line, to: edge.from, toLine: line })
      }
    }
  }
  return result
}

export function flowRows(node, full = false) {
  const rows = new Map(node.rows.map(row => [row.line, row]))
  if (full && node.body) {
    node.body.lines.forEach((text, index) => {
      const line = node.body.firstLine + index
      rows.set(line, { line, text })
    })
  }
  return [...rows.values()].sort((a, b) => a.line - b.line)
}

export function flowNeighborhood(arrows, pins, hover, selected) {
  const links = new Map(), lines = new Map()
  function add(map, key, slot) {
    if (!map.has(key)) map.set(key, [])
    if (!map.get(key).includes(slot)) map.get(key).push(slot)
  }
  for (const arrow of arrows) {
    const from = keyOf(arrow.from, arrow.fromLine), to = keyOf(arrow.to, arrow.toLine)
    const slots = [from, to].filter(key => pins.has(key)).map(key => pins.get(key))
    if (selected === arrow.id || !pins.size && (hover === from || hover === to)) slots.push(null)
    for (const slot of slots) {
      add(links, arrow.id, slot)
      add(lines, from, slot); add(lines, to, slot)
    }
  }
  return { links, lines }
}

export function requestCurve(from, to, sameColumn) {
  if (sameColumn) {
    const side = Math.max(from.x, to.x) + 32
    return `M${from.x} ${from.y} C${side} ${from.y},${side} ${to.y},${to.x} ${to.y}`
  }
  const middle = (from.x + to.x) / 2
  return `M${from.x} ${from.y} C${middle} ${from.y},${middle} ${to.y},${to.x} ${to.y}`
}

export function mountRequestFlow({ container, get, request, openSource }) {
  const pane = el('section', 'graph-request-flow')
  pane.setAttribute('role', 'region')
  pane.setAttribute('aria-label', 'Request Flow')
  pane.hidden = true
  const head = el('header', 'request-flow-head')
  const title = el('h3', '', 'Request Flow')
  const subtitle = el('small', 'request-flow-caption', 'Working tree · Static request and possible response paths')
  const modes = el('div', 'request-flow-directions')
  modes.setAttribute('role', 'group'); modes.setAttribute('aria-label', 'Request flow mode')
  const staticMode = button('Static', () => switchMode(false))
  const runtimeMode = button('Live', () => switchMode(true))
  staticMode.setAttribute('aria-pressed', 'true'); runtimeMode.setAttribute('aria-pressed', 'false')
  modes.append(staticMode, runtimeMode)
  const scopeLabel = el('span', 'request-flow-scope')
  const allProject = button('All requests', () => { scope = ''; updateList(0) })
  const closeButton = button('Back to graph', () => close())
  head.append(title, modes, subtitle, scopeLabel, allProject, closeButton)
  const controls = el('div', 'request-flow-controls')
  const search = el('input')
  search.type = 'search'; search.placeholder = 'Find HTTP route, file or method'; search.maxLength = 256
  search.setAttribute('aria-label', 'Filter HTTP requests')
  const previous = button('‹', () => updateList(offset - 100))
  previous.setAttribute('aria-label', 'Previous requests')
  const count = el('span', 'request-flow-count')
  const next = button('›', () => updateList(offset + 100))
  next.setAttribute('aria-label', 'Next requests')
  const picker = el('select')
  picker.setAttribute('aria-label', 'HTTP request')
  const refresh = button('Refresh', () => updateList(offset, true))
  const directions = el('div', 'request-flow-directions')
  directions.setAttribute('role', 'group')
  directions.setAttribute('aria-label', 'Flow direction')
  let direction = 'both'
  const directionButtons = ['both', 'request', 'response'].map(value => {
    const element = button({ both: 'Both', request: 'Request →', response: '← Response' }[value], () => {
      direction = value; updateDirections(); redrawArrows()
    })
    directions.append(element)
    return element
  })
  const dbLabel = el('label', 'request-flow-check')
  const dbOnly = el('input')
  dbOnly.type = 'checkbox'
  dbLabel.append(dbOnly, document.createTextNode(' Database paths only'))
  const depth = el('select')
  depth.setAttribute('aria-label', 'Maximum call depth')
  for (const n of [12, 24, 48]) {
    const option = el('option', '', n + ' call levels')
    option.value = String(n); depth.append(option)
  }
  depth.value = '24'
  const zoom = el('div', 'request-flow-directions')
  let cardWidth = 300, fitOnTrace = true
  const zoomLevel = button('Fit', () => { fitOnTrace = true; fitGraph() })
  zoomLevel.setAttribute('aria-label', 'Fit request flow to viewport')
  const zoomOut = button('−', () => { fitOnTrace = false; changeZoom(cardWidth - 30) })
  zoomOut.setAttribute('aria-label', 'Zoom out request flow')
  const zoomIn = button('+', () => { fitOnTrace = false; changeZoom(cardWidth + 30) })
  zoomIn.setAttribute('aria-label', 'Zoom in request flow')
  zoom.append(zoomOut, zoomLevel, zoomIn)
  controls.append(search, picker, previous, count, next, refresh, directions, dbLabel, depth, zoom)
  const info = el('div', 'request-flow-info')
  const summary = el('span', 'request-flow-summary')
  summary.setAttribute('role', 'status')
  const legend = el('span', 'request-flow-legend')
  const requestKey = el('span', 'request-flow-key request', 'Request / call')
  const responseKey = el('span', 'request-flow-key response', 'Possible response')
  legend.append(requestKey, responseKey,
    el('span', 'request-flow-key database', 'SQL access'))
  const unpin = button('Clear highlights', () => { pins.clear(); selected = null; updateHighlights() })
  unpin.hidden = true
  info.append(summary, legend, unpin)
  const viewport = el('div', 'request-flow-viewport')
  viewport.tabIndex = 0
  viewport.setAttribute('aria-label', 'Request flow graph')
  const scene = el('div', 'request-flow-scene')
  const columns = el('div', 'request-flow-columns')
  const wires = svg('svg')
  wires.setAttribute('class', 'request-flow-wires')
  wires.setAttribute('aria-label', 'Request and response arrows')
  scene.append(wires, columns); viewport.append(scene)
  const detail = el('p', 'request-flow-detail')
  detail.setAttribute('aria-live', 'polite')
  pane.append(head, controls, info, viewport, detail)
  container.append(pane)

  let scope = '', offset = 0, flow, listRequest, traceRequest, refreshTimer, frame
  let requestId = '', arrows = [], paths = [], selected = null, hover = null
  let liveMode = false
  const pins = new Map(), cards = new Map()
  const inert = new Map()
  const observer = new ResizeObserver(scheduleDraw)
  observer.observe(scene)
  const runtime = createRuntimeTraceView({ get, request, onFlow: showRuntime, onStatus: setSummary })
  controls.prepend(runtime.controls)

  function changeZoom(width) {
    cardWidth = Math.max(210, Math.min(480, width))
    zoomLevel.textContent = Math.round(cardWidth / 3) + '%'
    columns.style.setProperty('--request-card-width', cardWidth + 'px')
    scheduleDraw()
  }
  function fitGraph() {
    if (!flow) return
    const groups = flowColumns(flow, dbOnly.checked)
    const style = getComputedStyle(columns)
    const padding = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight)
    const gap = Number.parseFloat(style.columnGap) || 0
    const available = viewport.clientWidth - padding - gap * Math.max(0, groups.length - 1)
    changeZoom(Math.floor(Math.min(300, available / Math.max(1, groups.length))))
    if (fitOnTrace) zoomLevel.textContent = 'Fit'
  }
  function updateDirections() {
    directionButtons.forEach((element, index) => element.setAttribute('aria-pressed', String(['both', 'request', 'response'][index] === direction)))
  }
  updateDirections()
  function setSummary(text) { summary.textContent = text }
  function setScopeLabel() {
    scopeLabel.textContent = !liveMode && scope ? 'Scope · ' + scope : ''
    allProject.hidden = liveMode || !scope
  }
  function switchMode(value, force = false, traceId) {
    if (pane.hidden || !force && liveMode === value) return
    listRequest?.abort(); traceRequest?.abort(); clearTimeout(refreshTimer); runtime.close()
    liveMode = value
    staticMode.setAttribute('aria-pressed', String(!value)); runtimeMode.setAttribute('aria-pressed', String(value))
    for (const control of [search, picker, previous, count, next, refresh, depth]) control.hidden = value
    subtitle.textContent = value ? 'Observed OpenTelemetry spans · live capture' : 'Working tree · Static request and possible response paths'
    requestKey.textContent = value ? 'Recorded parent → child' : 'Request / call'
    responseKey.textContent = value ? 'Completion / response' : 'Possible response'
    dbOnly.checked = false
    setScopeLabel(); clearGraph()
    if (value) runtime.open(traceId)
    else updateList(0)
  }
  function showRuntime(result) {
    if (!liveMode || pane.hidden) return
    if (!result) { clearGraph(); return }
    if (flow?.trace?.id !== result.trace.id) clearGraph()
    flow = result
    const trace = result.trace
    const tables = result.nodes.some(node => node.kind === 'database')
    dbOnly.disabled = !tables
    if (!tables) dbOnly.checked = false
    const parts = [trace.name, trace.span_count + ' spans', formatDuration(trace.duration_ms) + ' observed window']
    if (trace.errors) parts.push(trace.errors + ' errors')
    if (trace.missing_parents) parts.push(trace.missing_parents + ' parent spans not received')
    if (trace.truncated) parts.push('Trace retention limit reached')
    parts.push('trace ' + trace.id)
    setSummary(parts.join(' · '))
    render()
  }
  function clearGraph() {
    flow = undefined
    for (const card of cards.values()) observer.unobserve(card.code)
    cards.clear(); columns.replaceChildren(); wires.replaceChildren()
    arrows = []; paths = []; hover = selected = null; pins.clear()
    detail.textContent = ''; unpin.hidden = true
    dbOnly.disabled = true
  }
  function open(filter = {}) {
    if (pane.hidden) {
      for (const child of container.children) {
        if (child === pane) continue
        inert.set(child, child.inert)
        child.inert = true
      }
      pane.hidden = false
      container.dataset.requestFlow = 'true'
    }
    scope = filter.scope ?? ''
    search.value = filter.q ?? ''
    requestId = ''
    fitOnTrace = true
    switchMode(filter.traceId ? true : filter.scope || filter.q ? false : liveMode, true, filter.traceId)
    if (!liveMode) search.focus()
  }
  function close() {
    if (pane.hidden) return
    runtime.close()
    listRequest?.abort(); traceRequest?.abort()
    clearTimeout(refreshTimer); cancelAnimationFrame(frame); frame = undefined
    pane.hidden = true
    delete container.dataset.requestFlow
    for (const [child, wasInert] of inert) child.inert = wasInert
    inert.clear()
    clearGraph()
    container.dispatchEvent(new CustomEvent('request-flow-closed'))
  }
  async function updateList(from, retain = false) {
    if (pane.hidden || liveMode) return
    listRequest?.abort(); traceRequest?.abort()
    const controller = new AbortController()
    listRequest = controller
    offset = Math.max(0, from)
    setScopeLabel()
    picker.disabled = true
    previous.disabled = next.disabled = true
    if (!retain) { requestId = ''; clearGraph() }
    setSummary('Finding indexed HTTP requests…')
    try {
      const result = await get('code', { mode: 'requests', scope, q: search.value.trim(), offset, notests: 1 }, controller.signal)
      if (controller.signal.aborted) return
      if (!result.available) { clearGraph(); setSummary(result.reason || 'Build the project graph first.'); return }
      picker.replaceChildren()
      count.textContent = result.total ? (result.offset + 1) + '–' + (result.offset + result.requests.length) + ' / ' + result.total : '0'
      previous.disabled = !result.offset
      next.disabled = result.offset + result.requests.length >= result.total
      if (!result.requests.length) {
        clearGraph()
        if (offset && result.total) return updateList(Math.floor((result.total - 1) / 100) * 100)
        setSummary(scope ? 'No request found in this scope. Choose All requests to search the project.' :
          'No matching HTTP requests or exposed routes in the index.')
        return
      }
      for (const request of result.requests) {
        const label = request.route + ' · ' + request.file + ':' + request.line +
          (request.endpoint_only ? ' (handler only)' : request.handlers ? '' : ' (handler unresolved)')
        const option = el('option', '', label)
        option.value = request.id
        picker.append(option)
      }
      picker.disabled = false
      const preserved = result.requests.some(request => request.id === requestId)
      if (preserved) picker.value = requestId
      await trace(picker.value, retain && preserved)
    } catch (error) {
      if (!controller.signal.aborted) setSummary(error.message || 'Request list unavailable.')
    }
  }
  async function trace(id, retain = false) {
    traceRequest?.abort()
    const controller = new AbortController()
    traceRequest = controller
    requestId = id
    if (!retain) clearGraph()
    setSummary('Following API handlers, calls and SQL operations…')
    try {
      const result = await get('code', { mode: 'request-flow', request: id, depth: depth.value, notests: 1 }, controller.signal)
      if (controller.signal.aborted) return
      if (!result.available) { clearGraph(); setSummary(result.reason || 'Request flow unavailable.'); return }
      flow = result
      selected = hover = null
      const currentLines = new Set(flow.nodes.flatMap(node => node.marks.map(mark => keyOf(node.id, mark.line))))
      for (const key of pins.keys()) if (!currentLines.has(key)) pins.delete(key)
      const tables = flow.nodes.filter(node => node.kind === 'database').length
      const api = flow.edges.filter(edge => edge.kind === 'api').length
      const database = flow.edges.filter(edge => edge.kind === 'database').length
      dbOnly.disabled = !tables
      if (!tables) dbOnly.checked = false
      const parts = [flow.request.route, api + ' API ' + (api === 1 ? 'link' : 'links'), database + ' SQL ' + (database === 1 ? 'operation' : 'operations')]
      if (!tables) parts.push('No reachable indexed SQL access')
      if (flow.request.endpoint_only) parts.push('No indexed client for this handler')
      if (flow.unresolved_calls) parts.push(flow.unresolved_calls + ' calls without a resolved body')
      if (flow.truncated) parts.push('Trace limit reached — raise call depth or narrow the request')
      setSummary(parts.join(' · '))
      render()
    } catch (error) {
      if (!controller.signal.aborted) { clearGraph(); setSummary(error.message || 'Request flow unavailable.') }
    }
  }

  picker.addEventListener('change', () => trace(picker.value))
  depth.addEventListener('change', () => { if (requestId) trace(requestId, true) })
  dbOnly.addEventListener('change', render)
  search.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); updateList(0) }
  })
  search.addEventListener('search', () => updateList(0))
  pane.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close() }
    event.stopPropagation()
  })
  viewport.addEventListener('wheel', event => {
    if (!event.ctrlKey) return
    event.preventDefault(); event.stopPropagation()
    fitOnTrace = false
    changeZoom(cardWidth + (event.deltaY < 0 ? 30 : -30))
  }, { passive: false })
  window.addEventListener('graph-code-update', () => {
    if (pane.hidden || liveMode || !requestId) return
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => updateList(offset, true), 700)
  })

  function render() {
    if (!flow) return
    const viewState = new Map([...cards].map(([id, card]) => [id, {
      full: card.full, top: card.code.scrollTop, left: card.code.scrollLeft, dataOpen: card.data?.open,
    }]))
    for (const card of cards.values()) observer.unobserve(card.code)
    cards.clear(); columns.replaceChildren()
    const groups = flowColumns(flow, dbOnly.checked)
    for (const group of groups) {
      const column = el('section', 'request-flow-column')
      const kinds = new Set(group.nodes.map(node => node.kind))
      const label = kinds.size === 1 ? stage[group.nodes[0].kind] : 'API / backend / data'
      column.append(el('h4', 'request-flow-column-title', label))
      for (const node of group.nodes) column.append(makeCard(node, viewState.get(node.id)))
      columns.append(column)
    }
    for (const [id, card] of cards) {
      const state = viewState.get(id)
      if (state) { card.code.scrollTop = state.top; card.code.scrollLeft = state.left }
    }
    if (fitOnTrace) fitGraph()
    redrawArrows()
  }

  function makeCard(node, state) {
    const element = el('article', 'request-flow-card')
    element.dataset.kind = node.kind
    element.dataset.databasePath = String(node.database_path)
    const heading = el('header', 'request-flow-card-head')
    const type = el('small', 'request-flow-card-type', (node.runtime?.missing ? 'Unreceived parent span' : stage[node.kind]) +
      (node.runtime?.service ? ' · ' + node.runtime.service : '') + (node.language ? ' · ' + node.language : ''))
    const name = el('strong', '', node.name)
    heading.append(type, name)
    if (node.runtime && !node.runtime.missing) {
      const timing = el('div', 'runtime-span-timing')
      timing.append(el('strong', 'runtime-span-duration', formatDuration(node.runtime.duration_ms)),
        el('span', 'runtime-span-offset', '+' + formatDuration(node.runtime.offset_ms)),
        el('span', 'runtime-span-status', node.runtime.status === 'ERROR' ? 'Error' : node.runtime.span_kind))
      timing.dataset.status = node.runtime.status
      const track = el('div', 'runtime-span-track'), bar = el('span')
      const window = Math.max(flow.trace.duration_ms, 0.000001)
      bar.style.left = Math.max(0, Math.min(100, node.runtime.offset_ms / window * 100)) + '%'
      bar.style.width = Math.max(1, Math.min(100, node.runtime.duration_ms / window * 100)) + '%'
      track.append(bar)
      heading.append(timing, track)
      if (node.runtime.function) heading.append(el('small', 'request-flow-card-type', node.runtime.function))
    }
    if (node.file) {
      const location = button(node.file + (node.line ? ':' + node.line : ''), () =>
        openSource({ path: node.file, line: node.line || node.marks[0]?.line || 1 }), 'request-flow-file')
      location.title = node.file
      heading.append(location)
    }
    const code = el('div', 'request-flow-code')
    const footer = el('footer', 'request-flow-card-footer')
    const record = { node, element, code, rows: new Map(), full: !!state?.full }
    cards.set(node.id, record)
    if (node.body) {
      const toggle = button(record.full ? 'Related lines' : 'Full code', () => {
        record.full = !record.full
        toggle.textContent = record.full ? 'Related lines' : 'Full code'
        toggle.setAttribute('aria-pressed', String(record.full))
        fillCode(record); scheduleDraw(); updateHighlights()
      }, 'button compact')
      toggle.setAttribute('aria-pressed', String(record.full))
      footer.append(toggle)
    }
    if (node.runtime && !node.file) {
      code.append(el('div', 'request-flow-resource', node.runtime.missing ? 'Awaiting the parent span export' :
        'Runtime span · source location unavailable'))
    } else if (node.kind === 'database' && !node.file) {
      code.append(el('div', 'request-flow-resource', 'Indexed table access'), el('div', 'request-flow-resource', 'Rows / write result'))
    } else if (node.kind === 'unresolved') {
      code.append(el('div', 'request-flow-resource', 'Handler not resolved in the project'))
    } else fillCode(record)
    element.append(heading, code)
    if (node.runtime && !node.runtime.missing) {
      record.data = runtimeData(node.runtime, state?.dataOpen)
      record.data.addEventListener('toggle', scheduleDraw)
      element.append(record.data)
    }
    if (footer.childElementCount) element.append(footer)
    code.addEventListener('scroll', scheduleDraw, { passive: true })
    observer.observe(code)
    return element
  }
  function runtimeData(span, expanded) {
    const details = el('details', 'runtime-span-data')
    const requestCount = Object.keys(span.request ?? {}).length, responseCount = Object.keys(span.response ?? {}).length
    details.open = expanded ?? !!(requestCount || responseCount)
    details.append(el('summary', '', 'Recorded data · ' + requestCount + ' in / ' + responseCount + ' out'))
    for (const [title, data] of [['Request', span.request], ['Response', span.response], ['Attributes', span.metadata]]) {
      const items = Object.entries(data ?? {})
      if (!items.length) continue
      const group = el('div', 'runtime-span-fields')
      group.append(el('strong', '', title))
      for (const [key, value] of items) {
        const row = el('div', 'runtime-span-field')
        row.append(el('span', '', key), el('code', '', typeof value === 'string' ? value : JSON.stringify(value)))
        group.append(row)
      }
      details.append(group)
    }
    if (details.childElementCount === 1) details.append(el('p', 'runtime-trace-note', 'No request or response fields recorded.'))
    return details
  }
  function fillCode(card) {
    const marked = new Map(card.node.marks.map(mark => [mark.line, mark]))
    card.rows.clear(); card.code.replaceChildren()
    let previousLine
    for (const row of flowRows(card.node, card.full)) {
      if (previousLine !== undefined && row.line > previousLine + 1) card.code.append(el('div', 'request-flow-ellipsis', '…'))
      previousLine = row.line
      const mark = marked.get(row.line)
      const key = keyOf(card.node.id, row.line)
      const line = mark ? el('button', 'request-flow-line') : el('div', 'request-flow-line')
      line.append(el('span', 'request-flow-line-number', row.line), el('code', '', row.text ?? 'Source unavailable'))
      if (mark) {
        line.type = 'button'
        line.dataset.roles = mark.roles.join(' ')
        line.title = mark.labels.join(' · ')
        line.setAttribute('aria-label', 'Line ' + row.line + ': ' + mark.labels.join(', '))
        line.addEventListener('pointerenter', () => { hover = key; updateHighlights() })
        line.addEventListener('pointerleave', () => { if (hover === key) { hover = null; updateHighlights() } })
        line.addEventListener('focus', () => { hover = key; updateHighlights() })
        line.addEventListener('blur', () => { if (hover === key) { hover = null; updateHighlights() } })
        line.addEventListener('click', () => {
          if (pins.has(key)) pins.delete(key)
          else pins.set(key, nextPinSlot(pins))
          selected = null; updateHighlights()
        })
      }
      card.rows.set(row.line, line)
      card.code.append(line)
    }
    if (!card.code.childElementCount) card.code.append(el('div', 'request-flow-resource', 'Source unavailable'))
  }

  function redrawArrows() {
    if (!flow) return
    arrows = flowLinks(flow, direction, dbOnly.checked)
    if (!arrows.some(arrow => arrow.id === selected)) selected = null
    wires.replaceChildren(); paths = []
    const defs = svg('defs')
    for (const type of ['request', 'response', 'database']) {
      const marker = svg('marker')
      marker.setAttribute('id', 'request-flow-arrow-' + type)
      marker.setAttribute('viewBox', '0 0 10 10'); marker.setAttribute('refX', '9'); marker.setAttribute('refY', '5')
      marker.setAttribute('markerWidth', '5'); marker.setAttribute('markerHeight', '5'); marker.setAttribute('orient', 'auto')
      const arrowhead = svg('path'); arrowhead.setAttribute('d', 'M0 0L10 5L0 10Z'); arrowhead.dataset.type = type
      marker.append(arrowhead); defs.append(marker)
    }
    wires.append(defs)
    for (const arrow of arrows) {
      const group = svg('g'), path = svg('path'), hit = svg('path'), overlays = svg('g')
      const type = arrow.direction === 'response' ? 'response' : arrow.edge.kind === 'database' ? 'database' : 'request'
      group.dataset.direction = arrow.direction
      group.dataset.type = type
      group.dataset.confidence = arrow.direction === 'response' ? (arrow.edge.response.observed ? 'OBSERVED' : 'INFERRED') : arrow.edge.confidence || 'INFERRED'
      group.dataset.databasePath = String(!!arrow.edge.database_path)
      path.setAttribute('class', 'request-flow-wire')
      path.setAttribute('marker-end', 'url(#request-flow-arrow-' + type + ')')
      hit.setAttribute('class', 'request-flow-wire-hit')
      hit.setAttribute('tabindex', '0'); hit.setAttribute('role', 'button')
      const label = describe(arrow)
      hit.setAttribute('aria-label', label)
      const tooltip = svg('title'); tooltip.textContent = label
      overlays.setAttribute('class', 'request-flow-pin-wires')
      group.append(path, overlays, hit, tooltip)
      const choose = () => {
        selected = selected === arrow.id ? null : arrow.id
        if (selected) {
          revealLine(arrow.from, arrow.fromLine); revealLine(arrow.to, arrow.toLine)
        }
        hover = null; updateHighlights()
      }
      hit.addEventListener('click', choose)
      hit.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() }
      })
      hit.addEventListener('pointerenter', () => { if (!selected) detail.textContent = label })
      hit.addEventListener('pointerleave', () => { if (!selected) detail.textContent = '' })
      wires.append(group); paths.push({ arrow, group, path, hit, overlays })
    }
    scheduleDraw(); updateHighlights()
  }
  function describe(arrow) {
    const from = cards.get(arrow.from)?.node, to = cards.get(arrow.to)?.node
    const label = arrow.localUse ? 'Possible response use' :
      arrow.direction === 'response' ? arrow.edge.response.label + (arrow.edge.response.observed ? '' : ' (possible)') : arrow.edge.label
    const confidence = arrow.direction === 'response' ? '' : arrow.edge.confidence === 'INFERRED' ? ' · inferred' :
      arrow.edge.confidence === 'UNRESOLVED' ? ' · handler unresolved' : ''
    const runtime = arrow.edge.runtime
    const values = runtime && Object.entries(runtime[arrow.direction] ?? {})
    return label + ' · ' + (from?.name ?? '') + (arrow.fromLine ? ':' + arrow.fromLine : '') +
      ' → ' + (to?.name ?? '') + (arrow.toLine ? ':' + arrow.toLine : '') + confidence +
      (runtime ? ' · ' + formatDuration(runtime.duration_ms) : '') +
      (values?.length ? ' · ' + values.map(([key, value]) => key + '=' + JSON.stringify(value)).join(', ') : '')
  }
  function revealLine(id, line) {
    const card = cards.get(id), row = card?.rows.get(line)
    if (!row) return
    const box = card.code.getBoundingClientRect(), rect = row.getBoundingClientRect()
    if (rect.top < box.top) card.code.scrollTop += rect.top - box.top
    else if (rect.bottom > box.bottom) card.code.scrollTop += rect.bottom - box.bottom
    scheduleDraw()
  }
  function scheduleDraw() {
    if (!pane.hidden && frame === undefined) frame = requestAnimationFrame(draw)
  }
  function draw() {
    frame = undefined
    if (pane.hidden) return
    const origin = scene.getBoundingClientRect()
    wires.setAttribute('width', String(origin.width))
    wires.setAttribute('height', String(origin.height))
    function point(card, line, right, response) {
      const outer = card.element.getBoundingClientRect(), code = card.code.getBoundingClientRect()
      const row = card.rows.get(line)?.getBoundingClientRect()
      const center = row ? (row.top + row.bottom) / 2 : (code.top + code.bottom) / 2
      const y = Math.max(code.top + 6, Math.min(code.bottom - 6, center)) + (response ? 3 : -3)
      return { x: (right ? outer.right : outer.left) - origin.left, y: y - origin.top }
    }
    for (const { arrow, path, hit, overlays } of paths) {
      const from = cards.get(arrow.from), to = cards.get(arrow.to)
      if (!from || !to) continue
      const a = from.element.getBoundingClientRect(), b = to.element.getBoundingClientRect()
      const sameColumn = Math.abs(a.left - b.left) < 2
      const right = sameColumn || b.left > a.left
      const response = arrow.direction === 'response'
      const first = point(from, arrow.fromLine, right, response)
      const second = point(to, arrow.toLine, sameColumn || !right, response)
      const d = requestCurve(first, second, sameColumn)
      path.setAttribute('d', d); hit.setAttribute('d', d)
      for (const overlay of overlays.children) overlay.setAttribute('d', d)
    }
  }
  function updateHighlights() {
    const marked = flowNeighborhood(arrows, pins, hover, selected)
    const active = marked.links.size > 0
    for (const { arrow, group, path, overlays } of paths) {
      const slots = marked.links.get(arrow.id)
      group.dataset.highlight = slots ? 'true' : ''
      group.dataset.dim = String(active && !slots)
      group.style.setProperty('--request-pin', slots?.[0] != null ? pinColor(slots[0]) : '')
      overlays.replaceChildren()
      const colors = slots?.filter(slot => slot != null) ?? []
      if (colors.length > 1) {
        colors.forEach((slot, index) => {
          const overlay = svg('path')
          overlay.setAttribute('class', 'request-flow-pin-wire')
          overlay.setAttribute('d', path.getAttribute('d') ?? '')
          overlay.setAttribute('transform', 'translate(0 ' + (index - (colors.length - 1) / 2) * 3 + ')')
          overlay.style.setProperty('--request-pin', pinColor(slot))
          overlays.append(overlay)
        })
      }
    }
    for (const [id, card] of cards) {
      for (const [line, row] of card.rows) {
        const key = keyOf(id, line), slots = marked.lines.get(key) ?? (pins.has(key) ? [pins.get(key)] : null)
        row.dataset.highlight = slots ? 'true' : ''
        if (row.tagName === 'BUTTON') row.setAttribute('aria-pressed', String(pins.has(key)))
        row.style.setProperty('--request-pin', slots?.[0] != null ? pinColor(slots[0]) : '')
      }
    }
    unpin.hidden = !pins.size && !selected
    const arrow = arrows.find(item => item.id === selected)
    detail.textContent = arrow ? describe(arrow) : pins.size ? pins.size + ' pinned code ' + (pins.size === 1 ? 'line' : 'lines') : ''
  }
  return { open, close, get active() { return !pane.hidden } }
}
