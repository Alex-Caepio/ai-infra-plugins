import { button, codeEndpoints, el } from './code-links.js'
import { appendSiteLine } from './code-inspector.js'
import { siteKey } from './code-view.js'
import { createInlineNetwork } from './inline-network.js'

// The native camera tops out at 2.4. Use different exit thresholds so small
// trackpad reversals don't repeatedly open and close the branch.
export function detailLevel(scale, previous) {
  if (scale >= 2.35 || (previous === 'body' && scale >= 2.23)) return 'body'
  if (scale >= 2 || (['code', 'body'].includes(previous) && scale >= 1.85)) return 'code'
  if (scale >= 1.6 || (previous && scale >= 1.4)) return 'methods'
  return ''
}

const clamp = (n, low, high) => Math.min(high, Math.max(low, n))
const pageSize = 24
const wireSelector = '.graph-map-hit[data-action="graph-map-link"]:not([data-kind-hidden="true"])'

function hit(target) {
  const wire = target.closest(wireSelector)
  if (wire) {
    const { from, to } = JSON.parse(wire.dataset.payload)
    return { source: from, target: to }
  }
  const scope = target.closest('.graph-map-node')?.dataset.path
  if (scope) return { scope }
}

// Coordinates in graph units. Explicit hits win. For keyboard zoom and
// rasterised graphs pick the nearest exposed segment or node to the focal point.
export function focusAt(layout, point, requested) {
  const { nodes, pairs, nodeWidth: width, nodeHeight: height } = layout
  if (requested && Object.values(requested).every(key => nodes.some(n => n.key === key))) return requested
  let nearest, distance = Infinity
  for (const { key, x, y } of nodes) {
    if (point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height) return { scope: key }
    // Measure both boxes and wires from their centrelines. The taller
    // hit area of a box shouldn't win a zoom into the gap between boxes.
    const d = Math.hypot(point.x - clamp(point.x, x, x + width), point.y - y - height / 2)
    if (d < distance) { distance = d; nearest = { scope: key } }
  }
  for (const [i, j] of pairs) {
    const a = nodes[i], b = nodes[j]
    if (!a || !b || a === b) continue
    const dx = b.x - a.x, dy = b.y - a.y
    const x = point.x - a.x - width / 2, y = point.y - a.y - height / 2
    const t = clamp((x * dx + y * dy) / (dx * dx + dy * dy), 0, 1)
    const d = Math.hypot(x - t * dx, y - t * dy)
    if (d < distance) { distance = d; nearest = { source: a.key, target: b.key } }
  }
  return nearest
}

// Pick a side once the camera settles. The result is inserted into the plane,
// so panning moves the methods and their connectors with the native nodes.
export function branchGeometry(layout, focus, camera, viewport, code, full = false, network = false) {
  const { scale, pan_x, pan_y } = camera
  const { width, height } = viewport
  const keys = focus.scope ? [focus.scope] : [focus.source, focus.target]
  const points = keys.map(key => layout.nodes.find(n => n.key === key)).map(node => ({
    x: (node.x + layout.nodeWidth / 2) * scale + pan_x,
    y: (node.y + layout.nodeHeight / 2) * scale + pan_y,
  }))
  const mean = axis => (points[0][axis] + points.at(-1)[axis]) / 2
  const w = Math.max(0, Math.min(width - 24, full ? 1120 : code ? 928 : 712))
  const x = clamp(mean('x') - w / 2, 12, width - w - 12)
  const narrow = w < 520 && height >= (full ? 280 : 200)
  const reserve = network ? Math.min(height - 24, narrow ? 300 : 253)
    : full ? (narrow ? 250 : 186) : (narrow ? 123 : 78) + (code ? narrow ? 48 : 24 : 0)
  const radar = viewport.radar
  const margin = radar && x + w >= width - radar.width - 16 && height > reserve + radar.height + 38
    ? radar.height + 18 : 12
  const bottom = height - margin
  const pad = layout.nodeHeight * scale / 2 + 19
  const aboveSpace = Math.min(...points.map(p => p.y)) - pad - 12
  const belowSpace = bottom - Math.max(...points.map(p => p.y)) - pad
  const below = belowSpace > aboveSpace
  // For a long diagonal edge use the space alongside its midpoint.
  // At code zoom, use the available canvas for the method columns. They
  // remain anchored to the map and leave the radar and outer margins clear.
  const space = clamp(network ? bottom - 12 : Math.max(aboveSpace, belowSpace), reserve, bottom - 12)
  const lines = !code ? 0 : narrow ? (space >= 239 ? 3 : 1) : space >= 170 ? 5 : space >= 136 ? 3 : 1
  const rowHeight = narrow ? 92 : 46
  const count = clamp(Math.floor((space - 32 - (lines ? (lines * 17 + 7) * (narrow ? 2 : 1) : 0)) / rowHeight), 1, 6)
  const bodyHeight = Math.max(34, Math.floor((space - 32 - (narrow ? 5 : 0)) / (narrow ? 2 : 1) - 58))
  return { x, w, below, points, count, lines, narrow, space, bottom, bodyHeight }
}

function lineRow(text, n, active, symbol, side) {
  const row = el('span', 'graph-inline-line')
  row.dataset.line = n
  if (active) row.dataset.active = 'true'
  const code = el('code', 'graph-code-text')
  appendSiteLine(code, text, symbol, side, active)
  row.append(el('span', 'graph-inline-number', n), code)
  return row
}

function endpointTitle(site, side, endpoints) {
  const { path, line, symbol } = endpoints[side]
  const card = el('span', 'graph-inline-method')
  card.dataset.side = side
  const title = el('span', 'graph-inline-title')
  const location = path + (line ? ':' + line : '')
  const inherited = side === 'target' && site.inherited
  title.append(el('strong', '', symbol), el('span', '', (inherited ? 'Inherited · ' : '') + location))
  card.title = symbol + ' · ' + location
  card.append(title)
  return card
}

function endpoint(site, side, endpoints, lines) {
  const card = endpointTitle(site, side, endpoints)
  if (!lines) return card
  const excerpt = site[side + '_excerpt']
  if (!excerpt) {
    card.append(el('span', 'graph-inline-missing', side === 'target' && !endpoints.target.line ? 'Definition unresolved' : 'Source unavailable'))
    return card
  }
  const snippet = el('span', 'graph-inline-snippet')
  snippet.dataset.relatedLine = excerpt.line
  const index = excerpt.line - excerpt.firstLine
  const start = Math.max(0, Math.min(index - Math.floor(lines / 2), excerpt.lines.length - lines))
  const visible = excerpt.lines.slice(start, start + lines)
  const indent = Math.min(...visible.filter(text => text.trim()).map(text => text.search(/\S/)))
  visible.forEach((text, i) => {
    const n = excerpt.firstLine + start + i
    snippet.append(lineRow(text.slice(indent), n, n === excerpt.line, endpoints.target.symbol, side))
  })
  card.append(snippet)
  return card
}

function methodRow(site, selected, lines, select) {
  const endpoints = codeEndpoints(site)
  const row = button('', select, 'graph-inline-row')
  row.setAttribute('aria-pressed', String(selected))
  if (site.change) row.dataset.change = site.change
  const wire = el('span', 'graph-inline-wire')
  wire.append(el('span', '', site.relation))
  row.append(endpoint(site, 'source', endpoints, lines), wire, endpoint(site, 'target', endpoints, lines))
  if (lines) attachLineWire(row)
  return row
}

// Keep the anchor aligned to the line's center while it is visible. When it
// scrolls out of view, pin the anchor to that same pane's visible boundary.
export function lineAttachment(center, top, bottom) {
  const inset = Math.min(2, (bottom - top) / 2)
  return {
    y: clamp(center, top + inset, bottom - inset),
    state: center < top ? 'above' : center > bottom ? 'below' : 'visible',
  }
}

function linePosition(scroll, scale) {
  const bounds = scroll.getBoundingClientRect()
  const top = bounds.top + scroll.clientTop * scale
  const bottom = top + scroll.clientHeight * scale
  const related = scroll.querySelector('[data-active]').getBoundingClientRect()
  const center = related.top + related.height / 2
  return lineAttachment(center, top, bottom)
}

function svgElement(tag, cls) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  if (cls) node.setAttribute('class', cls)
  return node
}

function attachLineWire(row) {
  const sourceCard = row.querySelector('[data-side="source"]')
  const targetCard = row.querySelector('[data-side="target"]')
  const sourceScroll = sourceCard.querySelector('.graph-inline-snippet[data-related-line]')
  const targetScroll = targetCard.querySelector('.graph-inline-snippet[data-related-line]')
  // A missing declaration has no source line to connect to.
  if (!sourceScroll || !targetScroll) return

  const label = row.querySelector('.graph-inline-wire > *')
  row.classList.add('graph-inline-line-linked')
  label.classList.add('graph-inline-line-label')
  const svg = svgElement('svg', 'graph-inline-line-wire')
  svg.setAttribute('aria-hidden', 'true')
  const path = svgElement('path', 'graph-inline-line-path')
  const from = svgElement('circle', 'graph-inline-line-origin')
  from.setAttribute('r', '3')
  const arrow = svgElement('path', 'graph-inline-line-arrow')
  const sourceHint = svgElement('text', 'graph-inline-line-indicator')
  const targetHint = svgElement('text', 'graph-inline-line-indicator')
  svg.append(path, from, arrow, sourceHint, targetHint)
  row.append(svg)

  function indicator(node, point, direction) {
    node.textContent = point.state === 'above' ? '↑' : point.state === 'below' ? '↓' : ''
    node.setAttribute('x', point.x + direction * 11)
    node.setAttribute('y', point.y + (point.state === 'above' ? 12 : -12))
  }

  function update() {
    if (!row.isConnected || !row.offsetWidth || !row.offsetHeight) return
    const bounds = row.getBoundingClientRect()
    const sx = bounds.width / row.offsetWidth, sy = bounds.height / row.offsetHeight
    if (!sx || !sy) return
    const narrow = row.closest('.graph-inline-branch').dataset.narrow === 'true'
    const source = linePosition(sourceScroll, sy), target = linePosition(targetScroll, sy)
    source.x = (sourceCard.getBoundingClientRect().right - bounds.left) / sx
    target.x = ((narrow ? targetCard.getBoundingClientRect().right : targetCard.getBoundingClientRect().left) - bounds.left) / sx
    source.y = (source.y - bounds.top) / sy
    target.y = (target.y - bounds.top) / sy
    const bend = narrow ? Math.max(source.x, target.x) + 22 : (source.x + target.x) / 2
    const d = 'M ' + source.x + ' ' + source.y + ' C ' + bend + ' ' + source.y + ' ' + bend + ' ' + target.y + ' ' + target.x + ' ' + target.y
    svg.setAttribute('viewBox', '0 0 ' + row.offsetWidth + ' ' + row.offsetHeight)
    path.setAttribute('d', d)
    from.setAttribute('cx', source.x)
    from.setAttribute('cy', source.y)
    const back = target.x + (narrow ? 8 : -8)
    arrow.setAttribute('d', 'M ' + back + ' ' + (target.y - 4) + ' L ' + target.x + ' ' + target.y + ' L ' + back + ' ' + (target.y + 4) + ' Z')
    indicator(sourceHint, source, 1)
    indicator(targetHint, target, narrow ? 1 : -1)
    row.dataset.sourceLineState = source.state
    row.dataset.targetLineState = target.state
    row.style.setProperty('--line-link-x', (source.x + target.x) / 2 + 'px')
    row.style.setProperty('--line-link-y', (source.y + target.y) / 2 + 'px')
    row.style.setProperty('--line-link-width', Math.max(32, target.x - source.x - 12) + 'px')
  }

  let frame = 0
  const schedule = () => {
    if (frame) return
    frame = requestAnimationFrame(() => { frame = 0; update() })
  }
  sourceScroll.addEventListener('scroll', schedule, { passive: true })
  targetScroll.addEventListener('scroll', schedule, { passive: true })
  row.updateLineWire = update
  schedule()
}

function connect(branch, geometry, top, height, nodeHeight) {
  const { points, below, x, w, narrow } = geometry
  const element = tag => document.createElementNS('http://www.w3.org/2000/svg', tag)
  const svg = element('svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', w)
  svg.setAttribute('height', height)
  const endY = below ? (points.length === 2 && !narrow ? 32 : 0) : height
  for (const [i, point] of points.entries()) {
    const startX = point.x - x, startY = point.y - top + (below ? 1 : -1) * nodeHeight / 2
    const endX = points.length === 1 || narrow ? w / 2 : w * (i ? .75 : .25)
    const mid = (startY + endY) / 2
    const path = element('path')
    path.setAttribute('d', 'M' + startX + ' ' + startY + ' C' + startX + ' ' + mid + ' ' + endX + ' ' + mid + ' ' + endX + ' ' + endY)
    svg.append(path)
  }
  branch.prepend(svg)
}

function centerCalls(branch) {
  for (const mark of branch.querySelectorAll('mark')) {
    const scroll = mark.closest('.graph-inline-snippet')
    const offset = mark.getBoundingClientRect().left - scroll.getBoundingClientRect().left
    if (offset + mark.offsetWidth > scroll.clientWidth - 10) scroll.scrollLeft = offset - scroll.clientWidth / 2
  }
}
function preference(projectId) {
  const key = 'graph-map-inline-code:' + projectId
  const label = el('label', 'checkbox')
  const toggle = el('input')
  toggle.id = 'graph-map-inline-code'
  toggle.type = 'checkbox'
  toggle.checked = true
  try { toggle.checked = localStorage.getItem(key) !== 'off' } catch {}
  toggle.addEventListener('change', () => {
    try { localStorage.setItem(key, toggle.checked ? 'on' : 'off') } catch {}
  })
  label.title = 'Zoom to 160% for methods, 200% for linked lines and 235% for full source'
  label.append(toggle, 'Code on zoom')
  document.getElementById('graph-map-display-popover')?.append(label)
  return toggle
}

export function mountInlineCode({ snapshot, get, projectId }) {
  const canvas = document.getElementById('graph-map-canvas')
  const map = document.getElementById('graph-map')
  const lens = document.getElementById('graph-map-lens-dependencies')
  if (!canvas || !map || !lens) return
  const toggle = preference(projectId)
  const branch = el('div', 'graph-inline-branch')
  branch.setAttribute('role', 'group')
  const scale = () => Number(canvas.dataset.scale)
  const enabled = () => toggle.checked && map.open && lens.getAttribute('aria-selected') === 'true'
  let plane, layout, state, focus, intent, point, level = '', lastScale, dismissed, preview
  let query, page, selected = 0, request, timer, changes
  let networkState, networkView, pinnedLines = [], highlightKeys = new Map()
  const radar = document.getElementById('graph-map-canvas-radar')
  const viewport = () => ({
    width: canvas.clientWidth, height: canvas.clientHeight,
    radar: radar?.offsetHeight ? { width: radar.offsetWidth, height: radar.offsetHeight } : null,
  })
  const camera = () => ({
    scale: scale(),
    pan_x: parseFloat(plane.style.getPropertyValue('--graph-pan-x')) || 0,
    pan_y: parseFloat(plane.style.getPropertyValue('--graph-pan-y')) || 0,
  })

  function stopNetwork() {
    networkState?.controller.abort()
    networkView?.destroy()
    networkState = networkView = null
  }

  function requestNetwork() {
    if (networkState) return
    const controller = new AbortController()
    const pending = { controller, result: null, initial: 0 }
    networkState = pending
    get('code', { ...query, mode: 'links', inline: 1, network: 1 }, controller.signal).then(result => {
      if (networkState !== pending || controller.signal.aborted) return
      pending.result = result
      if (result.available && result.sites.length) {
        const previous = page?.sites[selected - page.offset]
        const index = previous ? result.sites.findIndex(site => siteKey(site) === siteKey(previous)) : -1
        pending.initial = Math.max(0, index)
        for (const site of result.sites) site.change = highlightKeys.get(siteKey(site))
        networkView = createInlineNetwork(result.sites, get, {
          pinnedLines,
          onPinChange: pins => { pinnedLines = pins },
        })
      } else if (result.available) {
        pending.result = { ...result, reason: 'No indexed references' }
      }
      render()
    }).catch(error => {
      if (networkState !== pending || controller.signal.aborted) return
      pending.result = { available: false, reason: error.message }
      render()
    })
  }

  function clear(keepPin = false) {
    request?.abort()
    stopNetwork()
    if (!keepPin) pinnedLines = []
    request = query = page = focus = intent = point = changes = null
    selected = 0
    highlightKeys.clear()
    preview = false
    branch.remove()
    branch.replaceChildren()
  }
  function collapse() {
    dismissed = true
    clear()
    canvas.focus({ preventScroll: true })
  }

  function show(index, keyboard = false) {
    if (index < 0 || index >= page.total) return
    if (index < page.offset || index >= page.offset + page.sites.length) {
      load(index)
      return
    }
    selected = index
    render()
    if (keyboard) branch.querySelector('[aria-pressed="true"], .graph-inline-body-scroll')?.focus({ preventScroll: true })
  }

  function render() {
    if (!plane?.isConnected || !page || !query || !level) return
    const cam = camera(), size = viewport()
    const full = level === 'body'
    const network = full || level === 'code'
    const code = network || preview
    const geo = branchGeometry(layout, focus, cam, size, code, network, network)
    const { sites, total, offset } = page
    if (network && sites.length && !request) requestNetwork()
    const label = focus.scope || focus.source + ' → ' + focus.target
    const heading = el('span', 'graph-inline-label', label)
    heading.title = label
    const bar = el('div', 'graph-inline-bar')
    const action = (name, title, run, disabled = false) => {
      const control = button(name, run, 'graph-inline-control')
      control.title = title
      control.setAttribute('aria-label', title)
      control.disabled = disabled
      bar.append(control)
    }
    bar.append(heading)
    if (network && sites.length) {
      const count = networkState?.result?.total ?? total
      const status = el('span', 'graph-inline-position', count + ' references')
      bar.append(status)
      if (networkView) {
        action('‹', 'Previous reference', () => networkView.shift(-1))
        action('›', 'Next reference', () => networkView.shift(1))
      }
    } else if (sites.length) {
      if (total > pageSize) action('«', 'Previous page', () => show(offset - pageSize), !offset)
      action('‹', 'Previous reference', () => show(selected - 1), !selected)
      const position = el('span', 'graph-inline-position', (selected + 1) + ' / ' + total)
      position.setAttribute('aria-live', 'polite')
      bar.append(position)
      action('›', 'Next reference', () => show(selected + 1), selected + 1 >= total)
      if (total > pageSize) action('»', 'Next page', () => show(offset + pageSize), offset + pageSize >= total)
    }
    action('×', 'Collapse code (Esc)', collapse)
    branch.dataset.level = full ? 'body' : code ? 'code' : 'methods'
    branch.dataset.narrow = geo.narrow
    branch.setAttribute('aria-label', 'Dependencies · ' + label)
    if (network && networkView?.element.parentElement === branch) {
      branch.querySelector(':scope > svg')?.remove()
      branch.querySelector(':scope > .graph-inline-bar').replaceWith(bar)
    } else branch.replaceChildren(bar)
    if (!sites.length) {
      bar.insertBefore(el('span', 'graph-inline-status', page.reason || 'No indexed references'), bar.lastChild)
      if (page.reason) action('↻', 'Retry', () => load(0))
    } else if (network) {
      if (networkView) {
        if (networkView.element.parentElement !== branch) branch.append(networkView.element)
      }
      else {
        const reason = networkState?.result?.reason
        branch.append(el('div', 'graph-inline-network-pending', reason || 'Loading all code references…'))
        if (reason) action('↻', 'Retry', () => { stopNetwork(); render() })
      }
    } else {
      const start = clamp(selected - offset - Math.floor(geo.count / 2), 0, Math.max(0, sites.length - geo.count))
      for (let i = start; i < Math.min(sites.length, start + geo.count); i++) {
        const active = selected === offset + i
        branch.append(methodRow(sites[i], active, active ? geo.lines : 0, event => {
          if (event.target.closest('.graph-inline-snippet') && !window.getSelection().isCollapsed) return
          preview = level === 'methods' && (!active || !preview)
          show(offset + i, event.detail === 0)
        }))
      }
    }
    branch.style.width = geo.w + 'px'
    if (branch.parentElement !== plane) plane.append(branch)
    if (network && networkView) {
      networkView.layout({ full, narrow: geo.narrow, height: geo.space - 54 })
      networkView.refresh()
    }
    const height = branch.offsetHeight
    const top = Math.max(0, geo.below ? geo.bottom - geo.space : geo.space + 12 - height)
    branch.style.left = (geo.x - cam.pan_x) / cam.scale + 'px'
    branch.style.top = (top - cam.pan_y) / cam.scale + 'px'
    if (sites.length) connect(branch, geo, top, height, layout.nodeHeight * cam.scale)
    if (network && networkView) {
      if (!networkState.initialized) {
        networkState.initialized = true
        networkView.select(networkState.initial)
      }
    } else centerCalls(branch)
    for (const row of branch.querySelectorAll('.graph-inline-line-linked')) row.updateLineWire()
  }

  async function load(index) {
    request?.abort()
    stopNetwork()
    const controller = new AbortController()
    request = controller
    const offset = Math.floor(index / pageSize) * pageSize
    const previous = page?.sites[selected - page.offset]
    try {
      const data = await get('code', { ...query, mode: 'links', inline: 1, limit: pageSize, offset }, controller.signal)
      if (controller.signal.aborted) return
      if (offset && !data.sites?.length && data.available) return load(Math.max(0, data.total - 1))
      page = { sites: [], total: 0, offset, ...data }
      selected = Math.min(index, Math.max(0, page.total - 1))
      if (changes) {
        const keys = new Map(changes.filter(item => item.change !== 'removed').map(item => [siteKey(item), item.change]))
        for (const site of page.sites) site.change = keys.get(siteKey(site))
        let match = page.sites.findIndex(site => site.change)
        if (match < 0 && previous) match = page.sites.findIndex(site => siteKey(site) === siteKey(previous))
        if (match >= 0) selected = offset + match
        changes = null
      }
    } catch (error) {
      if (controller.signal.aborted) return
      page = { sites: [], reason: error.message }
    }
    request = null
    render()
  }

  function update() {
    if (!enabled() || !level || dismissed) return
    if (canvas.getAttribute('aria-busy') === 'true' || canvas.dataset.panning === 'true') return
    const next = canvas.querySelector('.graph-map-plane')
    if (!next) return clear(true)
    // The full WASM snapshot can be large. Read it only on a new graph, never
    // on animation frames, wheel ticks, or whilst dragging the canvas.
    if (next !== plane) {
      const current = snapshot()
      plane = next
      layout = current.layout
      state = current.state
    }
    if (!layout?.nodes?.length || (state.target && state.target !== 'live')) return clear()
    const cam = camera(), size = viewport()
    const center = point || { x: size.width / 2, y: size.height / 2 }
    point = null
    focus = focusAt(layout, { x: (center.x - cam.pan_x) / cam.scale, y: (center.y - cam.pan_y) / cam.scale }, intent || focus)
    intent = null
    if (!focus || Object.values(focus).some(key => !key || /^(layer|sem):/.test(key))) return clear()
    let hidden
    try { hidden = localStorage.getItem('graph-map-links-off') } catch {}
    const filters = { ...focus, hidden, certain: state.certain ? 1 : undefined, notests: state.notests ? 1 : undefined }
    if (JSON.stringify(filters) !== JSON.stringify(query)) {
      query = filters
      branch.remove()
      page = null
      preview = false
      load(0)
    } else if (changes && !request) load(selected)
    else render()
  }

  function schedule(delay = 95) {
    clearTimeout(timer)
    const previous = level
    const active = enabled()
    level = active ? detailLevel(scale(), level) : ''
    if (!level) {
      dismissed = false
      if (previous || branch.isConnected || (!active && pinnedLines.length)) clear(active)
      return
    }
    if (previous !== level) preview = false
    if (['code', 'body'].includes(previous) && !['code', 'body'].includes(level)) stopNetwork()
    if (!dismissed) timer = setTimeout(update, delay)
  }

  canvas.addEventListener('wheel', event => {
    if (!enabled() || branch.contains(event.target) || event.deltaY >= 0) return
    const rect = canvas.getBoundingClientRect()
    point = { x: event.clientX - rect.left, y: event.clientY - rect.top }
    const target = hit(event.target)
    if (target || !branch.isConnected) intent = target
    if (target) dismissed = false
    // At the zoom ceiling another wheel gesture can target a different link.
    if (level && target) schedule()
  }, { capture: true, passive: true })

  document.getElementById('graph-map-zoom-in')?.addEventListener('click', () => {
    if (!level) point = intent = null
  })

  canvas.addEventListener('click', event => {
    if (!level || !enabled() || !event.target.closest(wireSelector) || (state?.target && state.target !== 'live')) return
    event.preventDefault()
    event.stopPropagation()
    intent = hit(event.target)
    dismissed = false
    schedule(0)
  }, true)
  for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick']) branch.addEventListener(type, event => event.stopPropagation())
  branch.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.target.closest('.graph-inline-network-lane')) return
    if (networkView && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault()
      networkView.shift(event.key === 'ArrowUp' ? -1 : 1)
      return
    }
    if (!page?.sites.length || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    show(selected + (event.key === 'ArrowUp' ? -1 : 1), true)
  })
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !branch.isConnected || !map.contains(event.target) || document.querySelector('dialog[open]:not(#graph-map)')) return
    if (!canvas.contains(event.target) && !event.target.id?.startsWith('graph-map-zoom-')) return
    event.preventDefault()
    event.stopPropagation()
    collapse()
  }, true)
  toggle.addEventListener('change', () => schedule(0))
  const observer = new MutationObserver(records => {
    const changed = lastScale !== scale()
    lastScale = scale()
    // The renderer can also patch an existing plane after a filter change.
    if (records.some(r => r.attributeName === 'aria-busy')) plane = null
    if (changed || records.some(r => r.type === 'childList' || !['data-scale', 'data-panning'].includes(r.attributeName))) {
      schedule(canvas.dataset.wheeling === 'true' ? 215 : 90)
    } else if (level && canvas.dataset.panning !== 'true' && records.some(r => r.attributeName === 'data-panning')) {
      const rect = branch.getBoundingClientRect(), box = canvas.getBoundingClientRect()
      if (rect.bottom < box.top || rect.top > box.bottom || rect.left > box.right || rect.right < box.left) {
        // A pinned code area belongs to graph coordinates. Let it move out
        // of the viewport and return with the same selection when panned back.
        if (pinnedLines.length && ['code', 'body'].includes(level)) return
        clear()
        schedule()
      }
    }
  })
  observer.observe(canvas, { childList: true, attributes: true, attributeFilter: ['data-scale', 'aria-busy', 'data-panning', 'data-wheeling'] })
  observer.observe(map, { attributes: true, attributeFilter: ['open'] })
  observer.observe(lens, { attributes: true, attributeFilter: ['aria-selected'] })
  new ResizeObserver(() => schedule()).observe(canvas)
  window.addEventListener('graph-code-update', event => {
    if (!query) return
    changes = event.detail.dependency_changes?.sites || []
    highlightKeys = new Map(changes.filter(item => item.change !== 'removed').map(item => [siteKey(item), item.change]))
    stopNetwork()
    request?.abort()
    request = null
    schedule(300)
  })
  schedule()
}
