import { button, codeEndpoints, el } from './code-links.js'
import { appendSiteLine, referenceToken } from './code-inspector.js'

const lineHeight = 17
const spacing = 7
const clamp = (n, low, high) => Math.min(high, Math.max(low, n))
const svgElement = (tag, cls) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  if (cls) node.setAttribute('class', cls)
  return node
}

// Shared across the two roles. The same file line can appear in both a
// caller and a declaration card, including a resolved inherited method.
export function codeLineKey(path, line) {
  return path && Number.isSafeInteger(line) && line > 0 ? JSON.stringify([path, line]) : null
}

// A method is drawn once per role, irrespective of how often it is called.
// Keep the original site on every edge, including distinct calls on one line.
export function groupNetwork(sites) {
  const lanes = { source: [], target: [] }
  const byKey = new Map()
  const lineLinks = new Map()
  const links = sites.map((site, index) => {
    const endpoints = codeEndpoints(site)
    const nodes = ['source', 'target'].map(side => {
      const endpoint = endpoints[side]
      const key = side === 'source'
        ? JSON.stringify([side, endpoint.path, site.source_id || site.source_symbol || null,
          ['file', 'symbol'].includes(site.source_kind) ? null : site.source_line])
        : JSON.stringify([side, endpoint.path, site.target_id || site.target_symbol || endpoint.symbol, site.definition_start_line || endpoint.line])
      let node = byKey.get(key)
      if (!node) {
        node = { id: side + '-' + lanes[side].length, index: lanes[side].length, side, ...endpoint,
          endLine: side === 'source' ? site.source_end_line : site.definition_end_line,
          inherited: side === 'target' && site.inherited, refs: new Map(), links: [], sample: index }
        if (side === 'source' && site.source_kind !== 'file' && site.source_kind !== 'symbol') node.line = site.source_line || endpoint.line
        if (side === 'target' && site.target_kind !== 'file' && site.target_kind !== 'symbol') node.line = site.definition_start_line || endpoint.line
        byKey.set(key, node)
        lanes[side].push(node)
      }
      const line = endpoint.line
      if (line) {
        if (!node.refs.has(line)) node.refs.set(line, new Set())
        node.refs.get(line).add(endpoints.target.symbol)
      }
      if (!(sites[node.sample].line > 0) && site.line > 0) node.sample = index
      node.links.push(index)
      return node
    })
    const sourceKey = codeLineKey(nodes[0].path, endpoints.source.line)
    const targetKey = codeLineKey(nodes[1].path, endpoints.target.line)
    for (const key of new Set([sourceKey, targetKey])) {
      if (!key) continue
      if (!lineLinks.has(key)) lineLinks.set(key, new Set())
      lineLinks.get(key).add(index)
    }
    return { index, source: nodes[0], target: nodes[1], sourceLine: endpoints.source.line,
      targetLine: endpoints.target.line, sourceKey, targetKey, site }
  })
  return { lanes, links, lineLinks }
}

export function lineNeighborhood(network, key) {
  const links = network.lineLinks.get(key)
  if (!links?.size) return null
  const lines = new Set([key])
  for (const index of links) {
    const { sourceKey, targetKey } = network.links[index]
    if (sourceKey) lines.add(sourceKey)
    if (targetKey) lines.add(targetKey)
  }
  return { origin: key, links, lines }
}

// Keep pin identities stable while other lines are added and removed.
export function nextPinSlot(pins) {
  const used = new Set(pins.values())
  let slot = 0
  while (used.has(slot)) slot++
  return slot
}

const palette = [
  ['#6841c6', '#baa4ff'], ['#0969bd', '#77b9ff'], ['#b84d0e', '#ff9d67'],
  ['#13764d', '#67d8a5'], ['#b12278', '#f38cc5'], ['#966600', '#f9d56d'],
  ['#00798b', '#68d4e4'], ['#c13743', '#ff949c'], ['#4249ad', '#a8afff'],
  ['#596e16', '#c4df78'],
]

export function pinColor(slot) {
  const pair = palette[slot]
  if (pair) return 'light-dark(' + pair.join(', ') + ')'
  const hue = ((slot * 137.508 + 31) % 360).toFixed(2)
  return 'light-dark(hsl(' + hue + ' 68% 39%), hsl(' + hue + ' 75% 72%))'
}

const normalizeToken = token => String(token ?? '').replace(/^\$/, '')
const tokenKey = (line, side, token) => JSON.stringify([line, side, normalizeToken(token)])

// Each line, edge and token retains the identities of every pin that reaches
// it. An overlapping dependency must not disappear when one pin is removed.
export function collectLineHighlights(network, pins, hoverKey = null) {
  const links = new Map(), lines = new Map(), tokens = new Map()
  function add(map, key, slot) {
    if (key == null) return
    if (!map.has(key)) map.set(key, [])
    const slots = map.get(key)
    if (!slots.includes(slot)) slots.push(slot)
  }
  const groups = pins.size ? pins : new Map([[hoverKey, null]])
  for (const [key, slot] of groups) {
    const neighborhood = lineNeighborhood(network, key)
    if (!neighborhood) continue
    for (const line of neighborhood.lines) add(lines, line, slot)
    for (const index of neighborhood.links) {
      add(links, index, slot)
      if (slot === null) continue
      const edge = network.links[index]
      for (const side of ['source', 'target']) {
        const line = edge[side + 'Key']
        if (line) add(tokens, tokenKey(line, side, referenceToken(edge.target.symbol, side)), slot)
      }
    }
  }
  return { links, lines, tokens }
}

function colorBands(colors, direction) {
  if (colors.length === 1) return colors[0]
  return 'linear-gradient(' + direction + ', ' + colors.map((color, i) =>
    color + ' ' + (i * 100 / colors.length) + '% ' + ((i + 1) * 100 / colors.length) + '%').join(', ') + ')'
}

function applyColors(element, slots, primary, strength = 21) {
  if (!slots?.length || slots[0] === null) {
    if (!element.dataset.pinSlots) return
    delete element.dataset.pinSlots
    for (const prop of ['--pin-color', '--pin-background', '--pin-gutter']) element.style.removeProperty(prop)
    return
  }
  element.dataset.pinSlots = slots.join(' ')
  const colors = slots.map(pinColor)
  element.style.setProperty('--pin-color', pinColor(primary ?? slots[0]))
  element.style.setProperty('--pin-background', colorBands(colors.map(color =>
    'color-mix(in srgb, ' + color + ' ' + strength + '%, var(--paper))'), 'to right'))
  element.style.setProperty('--pin-gutter', colorBands(colors, 'to bottom'))
}

// At the excerpt zoom, merge all related ranges: one line is shown once even
// if it contains several invocations. The full zoom uses the unabridged body.
export function codeRows(body, refs, full, compact = false) {
  if (full || body.kind === 'excerpt') return {
    count: body.lines.length,
    lineAt: index => body.firstLine + index,
    indexOf: line => line >= body.firstLine && line < body.firstLine + body.lines.length ? line - body.firstLine : -1,
  }
  const lines = new Set()
  const last = body.firstLine + body.lines.length - 1
  for (const line of refs.keys()) {
    if (compact) {
      if (line >= body.firstLine && line <= last) lines.add(line)
    } else for (let n = Math.max(body.firstLine, line - 2); n <= Math.min(last, line + 2); n++) lines.add(n)
  }
  const visible = [...lines].sort((a, b) => a - b)
  const rows = [], indexes = new Map()
  for (const n of visible) {
    if (!compact && rows.length && n > rows.at(-1) + 1) rows.push(null)
    indexes.set(n, rows.length)
    rows.push(n)
  }
  return { count: rows.length, lineAt: i => rows[i], indexOf: n => indexes.get(n) ?? -1 }
}

function allowScroll(node) {
  node.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) event.stopPropagation()
  }, { passive: true })
}

function createCode(node, body, full, height, position, applyLineFocus) {
  const scroll = el('div', 'graph-inline-snippet graph-inline-body-scroll graph-inline-network-code')
  scroll.tabIndex = 0
  scroll.setAttribute('role', 'region')
  scroll.setAttribute('aria-label', node.symbol + ' source code')
  scroll.title = full ? 'Scroll code · Ctrl+wheel to zoom graph' : 'Related lines · Zoom further for complete source'
  allowScroll(scroll)
  const rows = codeRows(body, node.refs, full, !full)
  const contents = el('div', 'graph-inline-body-lines')
  scroll.append(contents)
  const virtual = rows.count > 180
  if (virtual) {
    let columns = 0
    for (const text of body.lines) columns = Math.max(columns, text.length + (text.match(/\t/g)?.length || 0))
    contents.style.minWidth = 'calc(' + columns + 'ch + 56px)'
  }
  let first = -1
  function draw() {
    const start = virtual ? Math.max(0, Math.floor(scroll.scrollTop / lineHeight) - 8) : 0
    if (start === first) return
    first = start
    const end = virtual ? Math.min(rows.count, start + Math.ceil(height / lineHeight) + 28) : rows.count
    contents.style.paddingTop = start * lineHeight + 'px'
    contents.style.paddingBottom = (rows.count - end) * lineHeight + 'px'
    const fragment = document.createDocumentFragment()
    for (let i = start; i < end; i++) {
      const line = rows.lineAt(i)
      const row = el('span', 'graph-inline-line')
      if (line === null) {
        row.append(el('span', 'graph-inline-number', '⋯'), el('span', 'graph-inline-network-gap', '⋯'))
      } else {
        row.dataset.line = line
        row.dataset.lineKey = codeLineKey(node.path, line)
        row.dataset.lineSide = node.side
        const symbols = node.refs.get(line)
        if (symbols) row.dataset.active = 'true'
        const code = el('code', 'graph-code-text')
        appendSiteLine(code, body.lines[line - body.firstLine], symbols ? [...symbols] : [], node.side, !!symbols)
        const number = el('span', 'graph-inline-number', line)
        row.append(number, code)
        applyLineFocus(row)
      }
      fragment.append(row)
    }
    contents.replaceChildren(fragment)
  }
  scroll.indexOfLine = rows.indexOf
  scroll.centerLine = (line, symbol) => {
    const index = rows.indexOf(line)
    if (index < 0) return
    scroll.scrollTop = Math.max(0, index * lineHeight - (scroll.clientHeight - lineHeight) / 2)
    draw()
    const marks = [...scroll.querySelectorAll('[data-line="' + line + '"] mark')]
    const token = symbol ? referenceToken(symbol, node.side) : null
    const active = marks.find(mark => mark.textContent === token || mark.textContent.replace(/^\$/, '') === token?.replace(/^\$/, '')) || marks[0]
    if (active) {
      const offset = active.getBoundingClientRect().left - scroll.getBoundingClientRect().left
      if (offset > scroll.clientWidth - 24 || offset < 36) scroll.scrollLeft = Math.max(0, scroll.scrollLeft + offset - scroll.clientWidth / 2)
    }
  }
  scroll.addEventListener('scroll', draw, { passive: true })
  draw()
  scroll.restorePosition = () => {
    if (position) {
      scroll.scrollTop = position.top
      scroll.scrollLeft = position.left
      draw()
    } else {
      const firstLine = [...node.refs.keys()].sort((a, b) => a - b)[0]
      if (firstLine) scroll.centerLine(firstLine)
    }
  }
  return scroll
}

function bodyQuery(site) {
  return { mode: 'body', network: 1, source: site.source_file, target: site.target_file,
    source_symbol: site.source_symbol, target_symbol: site.target_symbol, line: site.line, target_anchor_line: site.target_anchor_line,
    relation: site.relation, context: site.context }
}

function indexAt(column, y) {
  const offsets = column.offsets
  let low = 0, high = column.nodes.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (offsets[mid + 1] <= y) low = mid + 1
    else high = mid
  }
  return Math.min(low, Math.max(0, column.nodes.length - 1))
}

export function createInlineNetwork(sites, get, { pinnedLines = [], onPinChange = () => {} } = {}) {
  const network = groupNetwork(sites)
  const { lanes, links, lineLinks } = network
  const root = el('div', 'graph-inline-network')
  root.dataset.linkCount = links.length
  root.dataset.sourceCount = lanes.source.length
  root.dataset.targetCount = lanes.target.length
  root.setAttribute('role', 'group')
  root.setAttribute('aria-label', 'All code dependencies')
  const board = el('div', 'graph-inline-network-board')
  const status = el('div', 'graph-inline-network-status')
  const statusText = el('span', 'graph-inline-network-status-text')
  statusText.setAttribute('aria-live', 'polite')
  const pinList = el('div', 'graph-inline-pin-list')
  pinList.setAttribute('role', 'group')
  pinList.setAttribute('aria-label', 'Pinned lines')
  pinList.hidden = true
  allowScroll(pinList)
  pinList.addEventListener('wheel', event => {
    if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) ||
        pinList.scrollWidth <= pinList.clientWidth) return
    event.preventDefault()
    pinList.scrollLeft += event.deltaY
  }, { passive: false })
  status.append(statusText, pinList)
  const svg = svgElement('svg', 'graph-inline-network-wires')
  svg.setAttribute('aria-label', 'Line connections')
  const wireLayer = svgElement('g')
  const focusLayer = svgElement('g')
  svg.append(wireLayer, focusLayer)
  root.append(board, status)
  const columns = {}
  const codeCache = new Map(), requests = new Set(), waiting = new Set(), positions = new Map()
  const controller = new AbortController()
  let selected = 0, full = false, narrow = false, height = 0, frame = 0, activeRequests = 0
  const pins = new Map(pinnedLines.filter(pin => lineLinks.has(pin.key) && Number.isSafeInteger(pin.slot) && pin.slot >= 0)
    .map(pin => [pin.key, pin.slot]))
  let hoveredKey = null, suppressedHover = null, focusedLines, pointer
  const paths = new Map()

  function serializedPins() {
    return [...pins].map(([key, slot]) => ({ key, slot }))
  }

  function applyLineFocus(row) {
    const key = row.dataset.lineKey
    const slots = focusedLines?.lines.get(key)
    if (slots) row.dataset.lineFocus = pins.has(key) || (!pins.size && key === hoveredKey) ? 'origin' : 'related'
    else delete row.dataset.lineFocus
    const locked = pins.has(key)
    applyColors(row, slots, pins.get(key), locked ? 31 : 21)
    for (const mark of row.querySelectorAll('mark')) {
      const markSlots = focusedLines?.tokens.get(tokenKey(key, row.dataset.lineSide, mark.textContent))
      applyColors(mark, markSlots, pins.get(key), 25)
    }
    const linked = lineLinks.has(key)
    if (!linked) return
    if (locked) row.dataset.linePinned = 'true'
    else delete row.dataset.linePinned
    const number = row.querySelector('.graph-inline-number')
    if (!row.dataset.lineLinked) {
      row.dataset.lineLinked = 'true'
      number.tabIndex = 0
      number.setAttribute('role', 'button')
    }
    if (number.getAttribute('aria-pressed') !== String(locked)) {
      number.setAttribute('aria-pressed', String(locked))
      number.setAttribute('aria-label', (locked ? 'Unpin' : 'Pin') + ' dependencies at line ' + row.dataset.line)
      number.title = locked ? 'Click again to release the line' : 'Click to pin dependencies at line ' + row.dataset.line
      row.title = number.title
    }
  }

  function applyWireFocus(index, item) {
    const { group } = item
    const slots = focusedLines?.links.get(index)
    const related = !!slots
    if (related) group.dataset.lineRelated = 'true'
    else delete group.dataset.lineRelated
    if (slots?.[0] != null) {
      group.dataset.pinSlots = slots.join(' ')
      group.style.color = pinColor(slots[0])
    } else {
      delete group.dataset.pinSlots
      group.style.removeProperty('color')
    }
    // At most two pinned endpoints share an edge. Show both colors as
    // neighboring curves rather than letting one overwrite the other.
    if (slots?.length > 1 && slots[1] != null) {
      if (!item.secondary) {
        const layer = svgElement('g', 'graph-inline-network-shared')
        const path = svgElement('path', 'graph-inline-line-path')
        const origin = svgElement('circle', 'graph-inline-line-origin')
        origin.setAttribute('r', '2')
        const arrow = svgElement('path', 'graph-inline-line-arrow')
        layer.append(path, origin, arrow)
        group.insertBefore(layer, item.relation)
        item.secondary = { layer, path, origin, arrow }
      }
      item.secondary.layer.style.color = pinColor(slots[1])
    } else if (item.secondary) {
      item.secondary.layer.remove()
      item.secondary = null
    }
    const layer = related ? focusLayer : wireLayer
    if (group.parentNode !== layer) layer.append(group)
  }

  function keyAt(target) {
    const row = target?.closest?.('.graph-inline-network-code .graph-inline-line[data-line-key]')
    return row && board.contains(row) && lineLinks.has(row.dataset.lineKey) ? row.dataset.lineKey : null
  }

  function updateLineFocus(repaint = true) {
    const key = hoveredKey !== suppressedHover ? hoveredKey : null
    const mode = pins.size ? 'pinned' : key ? 'hover' : ''
    focusedLines = collectLineHighlights(network, pins, key)
    if (focusedLines.links.size) {
      root.dataset.lineFocused = 'true'
      root.dataset.lineFocusMode = mode
      root.dataset.relatedLinks = focusedLines.links.size
    } else {
      delete root.dataset.lineFocused
      delete root.dataset.lineFocusMode
      delete root.dataset.relatedLinks
    }
    if (pins.size) {
      root.dataset.linePinned = 'true'
      root.dataset.pinnedCount = pins.size
      root.dataset.pinnedLines = JSON.stringify(serializedPins())
    } else {
      delete root.dataset.linePinned
      delete root.dataset.pinnedCount
      delete root.dataset.pinnedLines
    }
    if (mode === 'hover') {
      root.dataset.lineHover = 'true'
      root.dataset.hoverLine = key
    } else {
      delete root.dataset.lineHover
      delete root.dataset.hoverLine
    }
    for (const row of board.querySelectorAll('.graph-inline-line[data-line-key]')) applyLineFocus(row)
    for (const [index, item] of paths) applyWireFocus(index, item)
    if (repaint) schedulePaint()
  }

  function syncPinList(scrollToEnd = false) {
    const scrollLeft = pinList.scrollLeft
    const active = [...pinList.children].indexOf(document.activeElement)
    const chips = []
    for (const [key, slot] of pins) {
      const [path, line] = JSON.parse(key)
      const label = path.split('/').at(-1) + ':' + line
      const chip = button(label + ' ×', () => changePin(key), 'graph-inline-pin-chip')
      chip.dataset.pinKey = key
      chip.dataset.pinSlot = slot
      chip.style.setProperty('--pin-color', pinColor(slot))
      chip.setAttribute('aria-label', 'Unpin ' + path + ':' + line)
      chip.title = 'Remove pin for ' + path + ':' + line
      chips.push(chip)
    }
    pinList.replaceChildren(...chips)
    pinList.hidden = !pins.size
    pinList.scrollLeft = scrollToEnd ? pinList.scrollWidth : scrollLeft
    if (active >= 0 && chips.length) chips[Math.min(active, chips.length - 1)].focus({ preventScroll: true })
  }

  function hoverAt(target, repaint = true) {
    const key = keyAt(target)
    if (key === hoveredKey) return
    hoveredKey = key
    if (suppressedHover !== key) suppressedHover = null
    if (!pins.size) updateLineFocus(repaint)
  }

  function changePin(key) {
    if (!lineLinks.has(key)) return
    // Releasing while the cursor is still on the same line must actually
    // clear the emphasis. Ordinary hover resumes when the pointer leaves it.
    const adding = !pins.has(key)
    if (!adding) {
      pins.delete(key)
      suppressedHover = hoveredKey
    } else {
      pins.set(key, nextPinSlot(pins))
      suppressedHover = null
    }
    onPinChange(serializedPins())
    syncPinList(adding)
    updateLineFocus()
  }

  board.addEventListener('click', event => {
    const key = keyAt(event.target)
    if (!key || event.button !== 0 || event.ctrlKey || event.metaKey) return
    // A drag selecting text isn't a pin gesture. A quick second click on an
    // already pinned line can still release it even if it selects a word.
    if (window.getSelection()?.isCollapsed === false && !(event.detail > 1 && pins.has(key))) return
    hoveredKey = key
    changePin(key)
  })
  board.addEventListener('keydown', event => {
    if (!['Enter', ' '].includes(event.key) || !event.target.matches('.graph-inline-number[role="button"]')) return
    const key = keyAt(event.target)
    if (!key) return
    event.preventDefault()
    event.stopPropagation()
    changePin(key)
  })

  function trackPointer(event) {
    if (event.pointerType === 'touch') return
    pointer = { x: event.clientX, y: event.clientY }
    hoverAt(event.target)
  }
  function leave() {
    pointer = null
    hoverAt(null)
  }
  board.addEventListener('pointerover', trackPointer, { passive: true })
  board.addEventListener('pointermove', trackPointer, { passive: true })
  board.addEventListener('pointerleave', leave)
  board.addEventListener('pointercancel', leave)
  if (pins.size !== pinnedLines.length) onPinChange(serializedPins())
  syncPinList()
  if (pins.size) updateLineFocus(false)

  function save(card) {
    const scroll = card.querySelector('.graph-inline-network-code')
    if (scroll) positions.set(card.dataset.node + ':' + full, { top: scroll.scrollTop, left: scroll.scrollLeft })
  }

  function cardCode(node, card) {
    const existing = card.querySelector('.graph-inline-network-code, .graph-inline-network-pending')
    existing?.remove()
    const range = card.querySelector('.graph-inline-range')
    const body = codeCache.get(node.id)
    if (body === undefined) {
      range.textContent = ''
      card.append(el('span', 'graph-inline-network-pending', 'Loading source…'))
      return
    }
    if (!body) {
      range.textContent = ''
      card.append(el('span', 'graph-inline-network-pending', node.side === 'target' && !node.line ? 'Definition unresolved' : 'Source unavailable'))
      return
    }
    range.textContent = (body.kind === 'file' ? 'File ' : body.kind === 'excerpt' ? 'Excerpt ' : 'Lines ') +
      body.firstLine + '–' + (body.firstLine + body.lines.length - 1)
    const scroll = createCode(node, body, full, columns[node.side].heights[node.index],
      positions.get(node.id + ':' + full), applyLineFocus)
    card.append(scroll)
    scroll.restorePosition()
    if (card.pendingLine) {
      scroll.centerLine(card.pendingLine.line, card.pendingLine.symbol)
      card.pendingLine = null
    }
    scroll.addEventListener('scroll', schedulePaint, { passive: true })
  }

  function makeCard(node, column) {
    const card = el('div', 'graph-inline-method graph-inline-network-card')
    card.dataset.node = node.id
    card.dataset.side = node.side
    card.style.top = column.offsets[node.index] + 'px'
    card.style.height = column.heights[node.index] + 'px'
    const title = el('span', 'graph-inline-title')
    title.append(el('strong', '', node.symbol), el('span', '', (node.inherited ? 'Inherited · ' : '') + node.path + (node.line ? ':' + node.line : '')))
    title.title = node.symbol + ' · ' + node.path
    card.append(title, el('span', 'graph-inline-range'))
    column.content.append(card)
    cardCode(node, card)
    return card
  }

  for (const side of ['source', 'target']) {
    const lane = el('div', 'graph-inline-network-lane')
    lane.dataset.side = side
    lane.tabIndex = 0
    lane.setAttribute('aria-label', side === 'source' ? 'Calling methods' : 'Called methods')
    allowScroll(lane)
    const content = el('div', 'graph-inline-network-lane-content')
    lane.append(content)
    board.append(lane)
    const column = { side, lane, content, nodes: lanes[side], cards: new Map(), offsets: [0], heights: [] }
    columns[side] = column
    lane.addEventListener('scroll', () => { refreshCards(column); pump(); schedulePaint() }, { passive: true })
  }
  board.append(svg)

  function refreshCards(column) {
    const { lane, nodes, cards } = column
    if (!lane.clientHeight) return
    const first = Math.max(0, indexAt(column, lane.scrollTop) - 1)
    const last = Math.min(nodes.length, indexAt(column, lane.scrollTop + lane.clientHeight) + 2)
    for (const [index, card] of cards) {
      if (index >= first && index < last) continue
      save(card)
      card.remove()
      cards.delete(index)
    }
    for (let index = first; index < last; index++) {
      if (!cards.has(index)) cards.set(index, makeCard(nodes[index], column))
    }
  }

  function storeBody(node, body) {
    if (codeCache.has(node.id)) return
    codeCache.set(node.id, body || null)
    const card = columns[node.side].cards.get(node.index)
    if (card) cardCode(node, card)
    // Keep source text bounded as the reader moves through large directories.
    if (codeCache.size > 96) {
      for (const key of codeCache.keys()) {
        const [side, index] = key.split('-')
        if (!columns[side].cards.has(Number(index))) { codeCache.delete(key); break }
      }
    }
  }

  function pump() {
    if (controller.signal.aborted || !root.isConnected) return
    const visible = Object.values(columns).flatMap(column => [...column.cards.keys()].map(index => column.nodes[index]))
    for (const node of visible) {
      if (activeRequests >= 4) break
      if (codeCache.has(node.id) || waiting.has(node.id)) continue
      const link = links[node.sample]
      if (requests.has(link.index)) continue
      const claimed = [link.source, link.target].filter(n => !codeCache.has(n.id) && !waiting.has(n.id))
      claimed.forEach(n => waiting.add(n.id))
      requests.add(link.index)
      activeRequests++
      get('code', bodyQuery(link.site), controller.signal).then(result => {
        if (controller.signal.aborted) return
        storeBody(link.source, result.source_body)
        storeBody(link.target, result.target_body)
      }).catch(() => {
        if (!controller.signal.aborted) claimed.forEach(n => storeBody(n, null))
      }).finally(() => {
        activeRequests--
        requests.delete(link.index)
        claimed.forEach(n => waiting.delete(n.id))
        pump()
        schedulePaint()
      })
    }
  }

  function reveal(node, line, symbol) {
    const column = columns[node.side]
    const y = column.offsets[node.index], cardHeight = column.heights[node.index]
    if (y < column.lane.scrollTop || y + cardHeight > column.lane.scrollTop + column.lane.clientHeight) {
      column.lane.scrollTop = Math.max(0, y - (column.lane.clientHeight - cardHeight) / 2)
    }
    refreshCards(column)
    const card = column.cards.get(node.index)
    const scroll = card?.querySelector('.graph-inline-network-code')
    if (scroll) scroll.centerLine(line, symbol)
    else if (card) card.pendingLine = { line, symbol }
  }

  function select(index, center = true) {
    if (!links.length) return
    selected = (index + links.length) % links.length
    root.dataset.selectedLink = selected
    if (center) {
      const edge = links[selected]
      reveal(edge.source, edge.sourceLine, edge.target.symbol)
      reveal(edge.target, edge.targetLine, edge.target.symbol)
      pump()
    }
    schedulePaint()
  }

  function measurePort(node, line, geometry) {
    const column = columns[node.side], lane = column.lane
    const { bounds, sx, sy } = geometry
    const laneRect = lane.getBoundingClientRect()
    const laneTop = laneRect.top + lane.clientTop * sy
    const laneBottom = laneTop + lane.clientHeight * sy
    const card = column.cards.get(node.index)
    const cardRect = card?.getBoundingClientRect()
    const right = node.side === 'source' || narrow
    const laneLeft = laneRect.left + lane.clientLeft * sx
    const laneRight = laneLeft + lane.clientWidth * sx
    const x = ((cardRect ? right ? cardRect.right : cardRect.left : right ? laneRight : laneLeft) - bounds.left) / sx
    if (!cardRect || cardRect.bottom <= laneTop || cardRect.top >= laneBottom) {
      const above = column.offsets[node.index] < lane.scrollTop
      return { x, y: ((above ? laneTop + 2 : laneBottom - 2) - bounds.top) / sy, state: above ? 'above' : 'below', cardVisible: false }
    }
    const scroll = card.querySelector('.graph-inline-network-code')
    const lineIndex = scroll?.indexOfLine(line) ?? -1
    const scrollRect = scroll?.getBoundingClientRect()
    const top = Math.max(laneTop, scrollRect?.top ?? cardRect.top)
    const bottom = Math.min(laneBottom, scrollRect ? scrollRect.top + (scroll.clientTop + scroll.clientHeight) * sy : cardRect.bottom)
    const center = lineIndex >= 0 ? scrollRect.top + (scroll.clientTop + lineIndex * lineHeight + lineHeight / 2 - scroll.scrollTop) * sy
      : clamp(cardRect.top + 17 * sy, laneTop, laneBottom)
    const low = Math.min(top, laneBottom), high = Math.max(low, Math.min(bottom, laneBottom))
    const y = clamp(center, low + Math.min(2, (high - low) / 2), high - Math.min(2, (high - low) / 2))
    const state = lineIndex < 0 ? 'unavailable' : center < top ? 'above' : center > bottom ? 'below' : 'visible'
    return { x, y: (y - bounds.top) / sy, state, cardVisible: true }
  }

  function wire(edge) {
    const group = svgElement('g', 'graph-inline-network-edge')
    group.dataset.link = edge.index
    group.dataset.sourceLine = edge.sourceLine ?? ''
    group.dataset.targetLine = edge.targetLine ?? ''
    const path = svgElement('path', 'graph-inline-line-path')
    const origin = svgElement('circle', 'graph-inline-line-origin')
    origin.setAttribute('r', '2.5')
    const arrow = svgElement('path', 'graph-inline-line-arrow')
    const hit = svgElement('path', 'graph-inline-line-hit')
    const relation = svgElement('text', 'graph-inline-network-relation')
    const bridgeLabel = { api: 'API', database: 'DB', ffi: 'FFI', process: 'Process' }[edge.site.bridge_kind]
    relation.textContent = (edge.site.confidence === 'INFERRED' ? 'possible ' : '') + (bridgeLabel || edge.site.relation)
    const sourceHint = svgElement('text', 'graph-inline-line-indicator')
    const targetHint = svgElement('text', 'graph-inline-line-indicator')
    const hint = svgElement('title')
    hint.textContent = edge.source.symbol + ':' + (edge.sourceLine || '?') + ' → ' + edge.target.symbol + ':' + (edge.targetLine || '?') + ' · ' + relation.textContent + (edge.site.cross_language ? ' · ' + edge.site.source_language + ' → ' + edge.site.target_language : '') + (edge.site.contract ? ' · ' + edge.site.contract : '') + (['lsp_definition', 'lsp_implementation', 'clang_compiler', 'clang_macro', 'clang_pointer'].includes(edge.site.context) ? ' · ' + edge.site.context.replaceAll('_', ' ') : '')
    group.append(hint, path, origin, arrow, relation, sourceHint, targetHint, hit)
    hit.addEventListener('click', event => { event.stopPropagation(); select(edge.index) })
    group.addEventListener('pointerenter', () => group.dataset.hover = 'true')
    group.addEventListener('pointerleave', () => delete group.dataset.hover)
    const item = { group, path, origin, arrow, hit, relation, sourceHint, targetHint }
    paths.set(edge.index, item)
    applyWireFocus(edge.index, item)
    return item
  }

  function drawCurve(item, a, b, bend, offset) {
    const ay = a.y + (a.state === 'visible' ? offset : 0)
    const by = b.y + (b.state === 'visible' ? offset : 0)
    const d = 'M ' + a.x + ' ' + ay + ' C ' + bend + ' ' + (ay + offset) +
      ' ' + bend + ' ' + (by + offset) + ' ' + b.x + ' ' + by
    item.path.setAttribute('d', d)
    item.origin.setAttribute('cx', a.x)
    item.origin.setAttribute('cy', ay)
    const back = b.x + (narrow ? 7 : -7)
    const half = offset ? 2.5 : 3.5
    item.arrow.setAttribute('d', 'M ' + back + ' ' + (by - half) + ' L ' + b.x + ' ' + by + ' L ' + back + ' ' + (by + half) + ' Z')
  }

  function paint() {
    if (!root.isConnected || !board.offsetWidth || !board.offsetHeight) return
    // A scroll or a virtual card replacement can change the line beneath a
    // stationary pointer. Reconcile hover only during existing paint work.
    if (pointer && !pins.size) hoverAt(document.elementFromPoint(pointer.x, pointer.y), false)
    const bounds = board.getBoundingClientRect()
    const sx = bounds.width / board.offsetWidth, sy = bounds.height / board.offsetHeight
    if (!sx || !sy) return
    // A single call line can fan out to many methods. Measure it once per
    // frame, then reuse the same port for all of those connections.
    const ports = new Map()
    function port(node, line) {
      const key = node.id + ':' + line
      if (!ports.has(key)) ports.set(key, measurePort(node, line, { bounds, sx, sy }))
      return ports.get(key)
    }
    svg.setAttribute('viewBox', '0 0 ' + board.offsetWidth + ' ' + board.offsetHeight)
    const edges = new Set([selected])
    if (focusedLines) for (const index of focusedLines.links.keys()) edges.add(index)
    for (const column of Object.values(columns)) {
      for (const index of column.cards.keys()) for (const id of column.nodes[index].links) edges.add(id)
    }
    let visible = 0
    const keep = new Set()
    for (const index of edges) {
      const edge = links[index]
      if (!edge) continue
      const a = port(edge.source, edge.sourceLine)
      const b = port(edge.target, edge.targetLine)
      if (!a.cardVisible && !b.cardVisible && index !== selected && !focusedLines?.links.has(index)) continue
      const item = paths.get(index) || wire(edge)
      const { group, hit, relation, sourceHint, targetHint, secondary } = item
      const spread = ((index % 9) - 4) * 2
      const bend = narrow ? Math.max(a.x, b.x) + 22 + spread / 2 : (a.x + b.x) / 2 + spread
      const d = 'M ' + a.x + ' ' + a.y + ' C ' + bend + ' ' + a.y + ' ' + bend + ' ' + b.y + ' ' + b.x + ' ' + b.y
      hit.setAttribute('d', d)
      drawCurve(item, a, b, bend, secondary ? -2.7 : 0)
      if (secondary) drawCurve(secondary, a, b, bend, 2.7)
      group.dataset.sourceLineState = a.state
      group.dataset.targetLineState = b.state
      group.dataset.selected = String(index === selected)
      relation.setAttribute('x', narrow ? bend : (a.x + b.x) / 2)
      relation.setAttribute('y', (a.y + b.y) / 2)
      for (const [hint, point, direction] of [[sourceHint, a, 1], [targetHint, b, narrow ? 1 : -1]]) {
        hint.textContent = point.state === 'above' ? '↑' : point.state === 'below' ? '↓' : ''
        hint.setAttribute('x', point.x + direction * 11)
        hint.setAttribute('y', point.y + (point.state === 'above' ? 12 : -12))
      }
      if (edge.site.change) group.dataset.change = edge.site.change
      if (a.state === 'visible' && b.state === 'visible') visible++
      keep.add(index)
    }
    for (const [index, item] of paths) {
      if (!keep.has(index)) { item.group.remove(); paths.delete(index) }
    }
    const active = paths.get(selected)
    if (active && active.group.parentNode.lastChild !== active.group) active.group.parentNode.append(active.group)
    root.dataset.visibleLinks = visible
    root.dataset.drawnLinks = keep.size
    const message = lanes.source.length + ' calling · ' + lanes.target.length + ' called · ' +
      visible + '/' + links.length + ' links in view · ' +
      (pins.size ? pins.size + ' pinned · ' : '') +
      (focusedLines?.links.size ? focusedLines.links.size + ' related' : (selected + 1) + '/' + links.length + ' selected') +
      (keep.size < links.length ? ' · ' + (links.length - keep.size) + ' outside view' : '')
    if (statusText.textContent !== message) statusText.textContent = message
    statusText.title = message
  }

  function schedulePaint() {
    if (frame || controller.signal.aborted) return
    frame = requestAnimationFrame(() => { frame = 0; paint() })
  }

  function refresh() {
    if (!root.isConnected) return
    for (const column of Object.values(columns)) refreshCards(column)
    pump()
    schedulePaint()
  }

  function layout(options) {
    const nextHeight = Math.max(80, Math.round(options.height))
    if (height === nextHeight && full === options.full && narrow === options.narrow) return
    const previousFull = full, previousNarrow = narrow
    const offsets = {}
    for (const column of Object.values(columns)) {
      const index = height ? indexAt(column, column.lane.scrollTop) : 0
      offsets[column.side] = { index, displacement: column.lane.scrollTop - (column.offsets[index] || 0) }
      for (const card of column.cards.values()) save(card)
      column.cards.clear()
      column.content.replaceChildren()
    }
    height = nextHeight
    full = options.full
    narrow = options.narrow
    board.style.height = height + 'px'
    root.dataset.narrow = String(narrow)
    root.dataset.full = String(full)
    for (const column of Object.values(columns)) {
      const area = narrow ? (height - spacing) / 2 : height
      const gap = full ? spacing : 4
      column.heights = column.nodes.map(node => {
        if (!full) return Math.max(36, Math.min(area - 4, 19 + Math.max(1, node.refs.size) * lineHeight))
        const max = column.nodes.length === 1 ? Math.max(54, area - 4)
          : Math.max(84, Math.min(area - 4, Math.max(120, area * .46)))
        const natural = node.endLine && node.line ? 54 + (node.endLine - node.line + 1) * lineHeight : max
        return Math.max(68, Math.min(max, natural))
      })
      column.offsets = [0]
      for (const size of column.heights) column.offsets.push(column.offsets.at(-1) + size + gap)
      column.content.style.height = Math.max(0, column.offsets.at(-1) - gap) + 'px'
      const anchor = offsets[column.side]
      column.lane.scrollTop = column.offsets[anchor.index] + Math.min(anchor.displacement, column.heights[anchor.index])
    }
    refresh()
    if ((previousFull !== full || previousNarrow !== narrow) && links.length) requestAnimationFrame(() => {
      if (root.isConnected && !controller.signal.aborted) select(selected)
    })
  }

  return { element: root, layout, refresh, select, shift: delta => select(selected + delta),
    destroy() { controller.abort(); cancelAnimationFrame(frame) } }
}
