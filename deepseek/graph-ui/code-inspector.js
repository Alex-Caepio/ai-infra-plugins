// The caller loads both excerpts together. Never substitute the working tree for
// a missing historical excerpt: opening the current file is a separate action.
const element = (tag, className, text) => {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function button(label, action) {
  const node = element('button', 'button compact', label)
  node.type = 'button'
  node.addEventListener('click', action)
  return node
}

const keywords = new Set(('abstract as async await break case catch class const continue def default do else enum export extends false final finally fn for foreach from func function if implements import in instanceof interface let match namespace new nil none null override package private protected public readonly require return static struct super switch this throw trait true try type use var void while yield').split(' '))
const lexicalToken = /\/\/.*|\/\*.*?(?:\*\/|$)|#(?!\[).*|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\x60(?:\\.|[^\x60\\])*\x60?|\$?[\p{ID_Start}_][\p{ID_Continue}$]*|\b\d+(?:\.\d+)?/gu

function tokenKind(token, following) {
  if (token.startsWith('/') || token.startsWith('#')) return 'comment'
  if (/^["'\x60]/.test(token)) return 'string'
  if (token.startsWith('$')) return 'variable'
  if (/^\d/.test(token)) return 'number-literal'
  if (keywords.has(token.toLowerCase())) return 'keyword'
  if (following === '(') return 'function'
  if (/^\p{Lu}/u.test(token)) return 'type'
}

function symbolLeaf(symbol) {
  return String(symbol ?? '').split('(')[0].trim().split(/[:.\\/#]/).at(-1)
}

// Prefer the actual call in e.g. "$save = $store->save()" when the index
// has a line but no column. Strings and comments are never candidates.
function highlightAt(text, highlight, column) {
  let exact, variable
  for (const { 0: token, index } of text.matchAll(lexicalToken)) {
    const end = index + token.length
    const kind = tokenKind(token, text[end])
    if (kind === 'comment' || kind === 'string') continue
    if (column > 0) {
      if (index < column && column <= end) return index
    } else if (token === highlight) {
      if (text[end] === '(') return index
      exact ??= index
    } else if (token === '$' + highlight) variable ??= index
  }
  return exact ?? variable
}

function calledSymbol(target) {
  const member = symbolLeaf(target)
  return member === '__construct' ? symbolLeaf(target.split('::')[0]) : member
}

export function markReference(node, text, target) {
  const highlight = calledSymbol(target)
  const offset = highlightAt(text, highlight)
  if (offset === undefined) return
  const start = offset + Number(text[offset] === '$' && highlight[0] !== '$')
  node.replaceChildren(text.slice(0, start), element('mark', 'graph-code-match', text.slice(start, start + highlight.length)), text.slice(start + highlight.length))
}

export function referenceToken(target, side) {
  return side === 'source' ? calledSymbol(target) : symbolLeaf(target)
}

export function appendSiteLine(node, text, target, side, active) {
  const name = symbol => referenceToken(symbol, side)
  const highlight = Array.isArray(target) ? target.map(name) : name(target)
  appendCode(node, text, highlight, active ? {} : undefined)
}

function appendCode(node, text, highlight, location) {
  // Keep the entire line selectable, even in generated or minified files.
  if (text.length > 2048) { node.textContent = text; return }
  const marks = location ? new Set((Array.isArray(highlight) ? highlight : [highlight]).map(name => highlightAt(text, name, location.column))) : null
  let cursor = 0
  for (const match of text.matchAll(lexicalToken)) {
    const token = match[0], end = match.index + token.length
    const kind = tokenKind(token, text[end])
    if (marks?.has(match.index)) {
      node.append(text.slice(cursor, match.index), element('mark', 'graph-code-match', token))
    } else if (kind) {
      node.append(text.slice(cursor, match.index), element('span', 'graph-code-' + kind, token))
    } else continue
    cursor = end
  }
  node.append(text.slice(cursor))
}

function renderLines(scroll, excerpt, highlight) {
  const first = excerpt.firstLine ?? 1
  const rows = element('div', 'graph-code-lines')
  const activeIndex = excerpt.line - first
  let active
  for (const [index, text] of excerpt.lines.entries()) {
    const row = element('div', 'graph-code-row')
    row.dataset.line = first + index
    const number = element('span', 'graph-code-number', first + index)
    number.setAttribute('aria-hidden', 'true')
    const code = element('code', 'graph-code-text')
    if (index === activeIndex) {
      active = row
      row.dataset.active = 'true'
      row.setAttribute('aria-current', 'location')
      appendCode(code, text, highlight, excerpt)
    } else appendCode(code, text)
    row.append(number, code)
    rows.append(row)
  }
  scroll.style.setProperty('--digits', String(first + excerpt.lines.length - 1).length)
  if (active) {
    // Pad only when a selected line is too near a file boundary to center.
    scroll.style.setProperty('--above', activeIndex + .5)
    scroll.style.setProperty('--below', excerpt.lines.length - activeIndex - .5)
  }
  scroll.append(rows)
  return active
}

// Keep the two highlighted lines aligned, even when their absolute line
// numbers, excerpt lengths and positions within the files differ.
function setTop(pane, value) {
  pane.scroll.scrollTop = value
  pane.lastTop = pane.scroll.scrollTop
}

function centerPane(pane) {
  const { scroll, active } = pane
  if (!active || !scroll.clientHeight) return
  pane.origin = active.offsetTop + (active.offsetHeight - scroll.clientHeight) / 2
  setTop(pane, pane.origin)
  const mark = active.querySelector('mark')
  const width = scroll.clientWidth
  if (mark && mark.offsetLeft + mark.offsetWidth > width - 12) {
    const gutter = active.firstElementChild.offsetWidth
    const midpoint = mark.offsetLeft + mark.offsetWidth / 2
    scroll.scrollLeft = Math.min(mark.offsetLeft - gutter - 8, midpoint - (width + gutter) / 2)
  } else scroll.scrollLeft = 0
}

const changeLabels = { added: 'Added', removed: 'Removed', moved: 'Moved', changed: 'Changed' }
const hasLocation = excerpt => !!(excerpt?.path || excerpt?.lines?.length)

/** Mount a read-only pair of {path, line, firstLine, lines, symbol} excerpts. */
export function createCodeInspector(container, { onOpen, signal } = {}) {
  const root = element('section', 'graph-code-inspector')
  root.setAttribute('aria-label', 'Dependency source and definition')
  const controls = element('div', 'graph-code-controls')
  const status = element('span', 'graph-code-status')
  status.setAttribute('role', 'status')
  const versions = element('div', 'graph-code-versions')
  versions.setAttribute('role', 'group')
  versions.setAttribute('aria-label', 'Recorded version')
  const before = button('Before', () => render('before'))
  const after = button('After', () => render('after'))
  versions.append(before, after)
  const syncLabel = element('label', 'graph-code-sync')
  const sync = element('input', 'graph-code-sync-toggle')
  sync.type = 'checkbox'; sync.checked = true
  syncLabel.append(sync, 'Sync scroll')
  const center = button('Center lines', () => panes.forEach(centerPane))
  const panels = element('div', 'graph-code-panels')
  const message = element('div', 'graph-code-note')
  message.setAttribute('role', 'status')
  controls.append(status, versions, syncLabel, center)
  root.append(controls, panels, message)
  root.hidden = true
  container.append(root)

  let state, disposed = false, panes = []
  const resize = new ResizeObserver(entries => {
    for (const pane of panes) {
      if (entries.some(entry => entry.target === pane.scroll)) centerPane(pane)
    }
  })
  sync.addEventListener('change', () => { if (sync.checked) panes.forEach(centerPane) })

  function makePane(side, excerpt, highlight, version) {
    const source = side === 'source'
    const heading = source ? 'Usage' : 'Definition'
    const panel = element('section', 'graph-code-pane')
    panel.dataset.side = side
    const header = element('div', 'graph-code-head')
    const labels = element('div', 'graph-code-labels')
    labels.append(element('strong', 'graph-code-side', heading))
    const path = excerpt?.path, line = excerpt?.line || excerpt?.requestedLine
    const location = path ? path + (line > 0 ? ':' + line : '') : ''
    if (location) labels.append(element('span', 'graph-code-path', location))
    header.append(labels)
    if (path && onOpen) {
      const open = button(version === 'current' ? 'Open' : 'Open current', async () => {
        try {
          await onOpen({ path, line, side, version, symbol: excerpt.symbol })
        } catch (error) {
          if (panel.isConnected) { message.textContent = error.message || 'Source unavailable.'; message.hidden = false }
        }
      })
      open.dataset.openSource = side
      open.setAttribute('aria-label', 'Open current ' + heading.toLowerCase() + ' in ' + location)
      header.append(open)
    }
    panel.append(header)
    panels.append(panel)
    if (!excerpt?.lines?.length || !excerpt.line) {
      const missing = version !== 'current' ? 'Snapshot unavailable' : !line && !source ? 'Definition location unavailable' : 'Source unavailable'
      panel.append(element('div', 'graph-code-note', missing))
      return
    }
    const scroll = element('div', 'graph-code-scroll')
    scroll.tabIndex = 0
    scroll.setAttribute('role', 'region')
    scroll.setAttribute('aria-label', heading + ' · ' + location)
    const active = renderLines(scroll, excerpt, highlight)
    panel.append(scroll)
    if (!active) {
      panel.append(element('div', 'graph-code-note', 'Line outside this excerpt'))
      return
    }
    const pane = { scroll, active, lastTop: 0, origin: 0 }
    panes.push(pane)
    resize.observe(scroll)
    scroll.addEventListener('scroll', () => {
      const top = scroll.scrollTop
      if (pane.lastTop === top) return
      pane.lastTop = top
      if (!sync.checked || sync.disabled) return
      const peer = panes.find(other => other !== pane)
      if (peer) setTop(peer, peer.origin + top - pane.origin)
    }, { passive: true })
  }

  function reset() {
    resize.disconnect()
    panes = []
    panels.replaceChildren()
    message.hidden = true
    message.textContent = ''
  }

  function render(version) {
    reset()
    root.hidden = controls.hidden = panels.hidden = false
    root.dataset.version = version
    root.dataset.change = state.change || 'kept'
    const label = version === 'current' ? 'Working tree' : 'Snapshot'
    const parts = [state.live ? 'Live' : '', changeLabels[state.change], label]
    if (versions.hidden && version !== 'current') parts.push(version === 'before' ? 'Before' : 'After')
    status.textContent = parts.filter(Boolean).join(' · ')
    before.setAttribute('aria-pressed', String(version === 'before'))
    after.setAttribute('aria-pressed', String(version === 'after'))
    const { source, target } = version === 'before' ? state.previous ?? state : state
    const symbol = symbolLeaf(target?.symbol)
    const called = calledSymbol(target?.symbol)
    makePane('source', source, symbolLeaf(source?.highlight) || called, version)
    makePane('target', target, symbolLeaf(target?.highlight) || symbol, version)
    sync.disabled = panes.length !== 2
    center.disabled = !panes.length
    panes.forEach(centerPane)
  }

  function clear() {
    reset()
    root.hidden = true
    state = undefined
  }
  function dispose() {
    disposed = true
    signal?.removeEventListener('abort', dispose)
    clear()
    root.remove()
  }
  if (signal?.aborted) dispose()
  else signal?.addEventListener('abort', dispose, { once: true })
  return {
    show(data) {
      if (disposed) return
      state = data
      const hasPrevious = hasLocation(data.previous?.source) || hasLocation(data.previous?.target)
      const hasCurrent = hasLocation(data.source) || hasLocation(data.target)
      versions.hidden = !hasPrevious || !hasCurrent
      if (hasPrevious && (!hasCurrent || data.change === 'removed')) render('before')
      else if (data.historical || hasPrevious) render(data.change === 'removed' ? 'before' : 'after')
      else render('current')
    },
    loading(text = 'Loading source…') {
      if (disposed) return
      clear()
      root.hidden = message.hidden = false
      controls.hidden = panels.hidden = true
      message.textContent = text
    },
    clear, dispose,
  }
}
