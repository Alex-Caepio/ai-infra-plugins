import { createCodeInspector, markReference } from './code-inspector.js'

export const levels = ['Folders', 'Files', 'Classes', 'Methods', 'Code']
export const pageSize = 40
export const el = (tag, cls, label) => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (label !== undefined) node.textContent = label
  return node
}
export function button(label, run, cls = 'button compact') {
  const node = el('button', cls, label)
  node.type = 'button'
  node.addEventListener('click', run)
  return node
}

function nameOf(site, side) {
  const file = site[side + '_file']
  const raw = site[side + '_name'] || site[side + '_symbol'] || file.split('/').at(-1)
  return raw.startsWith('live:') ? raw.split(':' + file + ':').at(-1) : raw
}

export function codeEndpoints(site) {
  return {
    source: { path: site.source_file, line: site.line, symbol: nameOf(site, 'source') },
    target: { path: site.definition_file || site.target_file, line: site.definition_line, symbol: nameOf(site, 'target') },
  }
}

function labelFor(site, side, level) {
  const { path, line, symbol } = codeEndpoints(site)[side]
  const file = site[side + '_file']
  const source = side === 'source'
  const location = path + (line ? ':' + line : '')
  if (level === 'Folders') return [file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '(root)', '']
  if (level === 'Files') return [file.split('/').at(-1), file]
  if (level === 'Classes') {
    const kind = site[side + '_kind']
    const separator = symbol.lastIndexOf('::')
    const owner = separator >= 0 && !['class', 'struct', 'union', 'interface', 'trait', 'enum', 'type'].includes(kind)
      ? symbol.slice(0, separator) : symbol
    return [owner, file]
  }
  if (level === 'Code') {
    const code = source ? site.statement : site.target_signature
    if (code) return [code.trim(), symbol + ' · ' + location]
  }
  return [symbol, (site.inherited && !source ? 'Inherited · ' : '') + location]
}

// Preserve the individual reference even for two different calls on the same line.
// Aggregate only the displayed page. Zooming back in keeps the selected site.
export function groupSites(sites, level) {
  const groups = new Map()
  sites.forEach((site, index) => {
    const source = labelFor(site, 'source', level), target = labelFor(site, 'target', level)
    const key = levels.indexOf(level) < 3 ? JSON.stringify([source, target]) : index
    if (!groups.has(key)) groups.set(key, { source, target, indices: [], relations: new Set() })
    const group = groups.get(key)
    group.indices.push(index)
    group.relations.add(site.relation)
  })
  return [...groups.values()]
}

export function explainCodeSite(site) {
  const { source, target } = codeEndpoints(site)
  const verbs = { calls: 'calls', imports: 'imports', reads: 'reads from', writes: 'writes to', uses: 'uses',
    reads_table: 'shares a table with', writes_table: 'writes to a table defined by',
    extends: 'inherits from', implements: 'implements', conforms: 'conforms to' }
  const action = site.context === 'constructor' ? 'creates an instance via' : verbs[site.relation] || 'references'
  const from = source.symbol + ' (' + source.path + ':' + source.line + ')'
  const details = [from + ' ' + action + ' ' + target.symbol + '.']
  if (site.cross_language) details.push('Language boundary: ' + site.source_language + ' → ' + site.target_language + '.')
  if (site.bridge_kind && site.contract) {
    const label = { api: 'HTTP API', database: 'Shared database table', ffi: 'Foreign function binding', process: 'Interpreter or process call' }[site.bridge_kind] ?? 'Contract'
    details.push(label + ': ' + site.contract.replace(/^(route:|table:|ffi:|process:)/, '') + '.')
  }
  if (site.bridge_kind === 'database') details.push('Shared table usage indicates possible data coupling. Connections can point to different database instances.')
  if (site.inherited) details.push('The method is inherited by the class in ' + site.target_file + '.')
  if (target.line) details.push('Definition at ' + target.path + ':' + target.line + '.')
  else if (site.resolution === 'unresolved') details.push('The index could not resolve the exact definition in ' + target.path + '.')
  else details.push('Target file: ' + target.path + '.')
  if (site.context === 'lsp_definition') details.push('Definition resolved by the language server (LSP).')
  if (site.context === 'clang_compiler') details.push('Overload or call resolved by the Clang compiler.')
  if (site.context === 'clang_macro') details.push('Call resolved by Clang through a macro expansion.')
  if (site.context === 'clang_pointer') details.push('Possible function-pointer target identified by Clang. The runtime target can differ.')
  else if (site.context === 'lsp_implementation') details.push('Possible implementation reported by the language server. The runtime target can differ.')
  else if (site.confidence === 'INFERRED') {
    details.push(site.bridge_kind ? 'This link is inferred from matching contracts. The runtime target can differ.' : 'This link is inferred from the type hierarchy. The runtime target can differ.')
  }
  if (site.bridge_kind === 'api') details.push('A change to the route, request or response contract can affect this caller.')
  else if (site.bridge_kind === 'database') details.push('A change to the table schema or stored data can affect these operations.')
  else if (site.relation === 'calls') details.push('A change to the parameters or return type can affect this caller.')
  if (site.relation === 'imports') details.push('This import makes the name available in the file. It does not execute the method.')
  if (site.relation === 'implements') details.push('Check the implementation when the interface contract changes.')
  if (site.change) details.push('This reference was ' + site.change + (site.previous_line ? ' from line ' + site.previous_line : '') + '.')
  return details.join(' ')
}

export function historicalPair(site, snapshot, live) {
  const endpoints = codeEndpoints(site)
  const part = (version, side) => {
    const item = { ...endpoints[side] }
    if (version === 'before' && side === 'source' && site.previous_line) item.line = site.previous_line
    return { ...item, ...snapshot?.[version]?.[side] }
  }
  const pair = version => ({ source: part(version, 'source'), target: part(version, 'target') })
  return { historical: true, live, change: site.change,
    ...(site.change !== 'removed' ? pair('after') : {}),
    previous: site.change === 'added' ? undefined : pair('before') }
}

async function currentPair(site, get, signal) {
  const { source, target } = codeEndpoints(site)
  async function load(point) {
    if (!point.line) return point
    try {
      const excerpt = await get('source', { path: point.path, line: point.line }, signal)
      // A file can shrink between index and read. Never mark a different line.
      if (excerpt.line === point.line) return { ...point, ...excerpt }
    } catch { signal.throwIfAborted() }
    return point
  }
  const [usage, definition] = await Promise.all([load(source), load(target)])
  return { source: usage, target: definition, change: site.change }
}

export function createCodeLinks(container, { get, signal, onOpen, onSelect, onExplore, ask }) {
  const root = el('section', 'graph-code-links')
  const rows = el('div', 'graph-code-rows'), actions = el('div', 'graph-code-tools')
  const pages = el('div', 'graph-code-tools')
  const info = el('div', 'graph-code-info'), menu = el('div', 'graph-code-menu')
  info.setAttribute('role', 'status')
  menu.setAttribute('role', 'group')
  menu.setAttribute('aria-label', 'Code actions')
  root.append(pages, rows, actions, info, menu)
  container.append(root)
  const inspector = createCodeInspector(root, { signal, onOpen })
  let request, state, selected, activeRow
  const dismiss = () => { menu.hidden = true }
  dismiss()
  document.addEventListener('pointerdown', event => { if (!menu.contains(event.target)) dismiss() }, { signal })
  document.addEventListener('keydown', event => {
    if (!menu.hidden && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); activeRow?.focus() }
  }, { capture: true, signal })
  window.addEventListener('resize', dismiss, { signal })
  rows.addEventListener('wheel', dismiss, { passive: true })
  signal.addEventListener('abort', () => request?.abort(), { once: true })

  function renderActions(site, index, side) {
    const { source, target } = codeEndpoints(site)
    const historical = !!state.batch
    const explain = () => { info.textContent = explainCodeSite(site); info.hidden = false }
    const explore = (mode, end = 'target') => onExplore({
      mode, scope: site[end + '_file'], symbol: site[end + '_id'] || nameOf(site, end), label: nameOf(site, end),
    })
    const options = [
      ['Explain', explain], ['Find usages', () => explore('incoming')],
      ['Call chain', () => explore('chain', 'source')], ['Analyze impact', () => explore('impact')],
      ['Implementations', () => explore('implementations')], ['Ask in Chat', () => ask(site, state.batch?.id, index)],
    ]
    const full = [
      [historical ? 'Open current source' : 'Open source', () => onOpen(source)],
      [historical ? 'Open current target' : 'Open definition', () => onOpen(target)],
      options[0],
      ['Find usages', () => explore('incoming', side)],
      ['Outgoing', () => explore('outgoing', side || 'source')],
      ['Call chain', () => explore('chain', side || 'source')],
      ['Analyze impact', () => explore('impact', side)],
      ['Implementations', () => explore('implementations', side)],
      options.at(-1),
    ]
    const action = ([label, run]) => button(label, () => { dismiss(); run() })
    actions.replaceChildren()
    if (site.trail?.length) {
      const trail = el('div', 'graph-code-trail')
      trail.append(el('span', '', 'Depth ' + site.depth))
      site.trail.forEach((step, i) => {
        if (i) trail.append(state.mode === 'chain' ? ' → ' : ' ← ')
        const link = button(step.name, () => onExplore({ mode: 'links', scope: step.file, symbol: step.id, label: step.name }), 'graph-code-step')
        link.title = step.file + (step.line ? ':' + step.line : '')
        trail.append(link)
      })
      actions.append(trail)
    }
    if (historical) {
      const step = delta => button(delta < 0 ? '‹' : '›', () => {
        const next = index + delta
        const row = rows.querySelector('[data-site="' + next + '"]')
        if (row) pick(next, row, true)
        else show({ ...state, index: next })
      })
      const prev = step(-1), next = step(1)
      prev.disabled = index === 0; next.disabled = index === state.sites.length - 1
      prev.setAttribute('aria-label', 'Previous reference'); next.setAttribute('aria-label', 'Next reference')
      actions.append(prev, el('strong', 'graph-code-change', (index + 1) + ' / ' + state.sites.length + (site.previous_line ? ' · ' + site.previous_line + ' → ' + site.line : '')), next,
        action(options[0]), button('Explore current code', () => onExplore({ source: site.source_file, target: site.target_file })))
    } else {
      actions.append(...options.map(action))
      if (site.resolution === 'unresolved') actions.append(el('span', 'graph-code-muted', 'Definition unresolved'))
      else if (site.inherited) actions.append(el('span', 'graph-code-muted', 'Inherited via ' + site.target_file))
    }
    const more = button('Actions ⋯', event => {
      const rect = event.currentTarget.getBoundingClientRect()
      if (menu.hidden) showMenu(rect.left, rect.bottom)
      else dismiss()
    })
    actions.append(more)
    menu.replaceChildren(...full.map(action))
  }

  function showMenu(x, y) {
    menu.hidden = false
    menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 8)) + 'px'
    menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 8)) + 'px'
    menu.firstChild.focus({ preventScroll: true })
  }

  function center() {
    if (!activeRow) return
    rows.scrollTop = activeRow.offsetTop - (rows.clientHeight - activeRow.offsetHeight) / 2
  }
  const observer = new ResizeObserver(center)
  observer.observe(rows)
  signal.addEventListener('abort', () => observer.disconnect(), { once: true })

  async function pick(index, row, manual = false, side) {
    const site = state.sites[index]
    selected = index
    activeRow?.setAttribute('aria-pressed', 'false')
    activeRow = row
    row.setAttribute('aria-pressed', 'true')
    if (!manual || !side) center()
    dismiss()
    request?.abort()
    request = new AbortController()
    const control = request.signal
    info.hidden = true
    renderActions(site, index, side)
    onSelect?.(site, index, manual)
    inspector.loading()
    const { batch, live } = state
    try {
      const pair = batch
        ? historicalPair(site, await get('code', { mode: 'snapshot', batch: batch.id, site: index }, control), live)
        : await currentPair(site, get, control)
      if (!control.aborted) inspector.show(pair)
    } catch (error) {
      if (!control.aborted) inspector.loading('Source unavailable. ' + error.message)
    }
  }

  function endpoint([name, detail]) {
    const node = el('span', 'graph-code-node')
    node.append(el('strong', '', name))
    if (detail) node.append(el('small', '', detail))
    node.title = [name, detail].filter(Boolean).join('\n')
    return node
  }
  function clear() {
    request?.abort()
    dismiss()
    rows.replaceChildren(); actions.replaceChildren(); info.hidden = true
    inspector.clear()
    activeRow = state = undefined
    root.hidden = true
  }
  function show(data) {
    clear()
    if (!data.sites?.length) return
    root.hidden = false
    state = data
    const { sites, level = 'Methods', index = 0, onZoom } = state
    selected = Math.min(sites.length - 1, Math.max(0, index))
    const start = Math.floor(selected / pageSize) * pageSize
    const groups = groupSites(sites.slice(start, start + pageSize), level)
    pages.hidden = sites.length <= pageSize
    if (!pages.hidden) {
      const prev = button('Previous', () => show({ ...data, index: start - pageSize }))
      const next = button('Next', () => show({ ...data, index: start + pageSize }))
      prev.disabled = !start
      next.disabled = start + pageSize >= sites.length
      pages.replaceChildren(el('span', 'graph-code-count', (start + 1) + '–' + Math.min(start + pageSize, sites.length) + ' of ' + sites.length + ' changes'), prev, next)
    }
    const fragment = document.createDocumentFragment()
    let focus
    for (const group of groups) {
      if (start) group.indices = group.indices.map(i => i + start)
      const first = group.indices[0], site = sites[first]
      const currentIndex = () => group.indices.includes(selected) ? selected : first
      const row = button('', () => {
        const index = currentIndex()
        if (onZoom && level !== 'Code') onZoom(levels[levels.indexOf(level) + 1], index)
        else pick(index, row, true)
      }, 'graph-code-link')
      row.dataset.site = first
      row.dataset.change = site.change || 'kept'
      row.setAttribute('aria-pressed', 'false')
      const count = group.indices.length
      const relation = group.relations.size === 1 ? site.relation : 'links'
      const arrow = el('span', 'graph-code-arrow')
      const bridge = {api:'API',database:'DB',ffi:'FFI',process:'Process'}[site.bridge_kind]
      const boundary = site.cross_language ? ' · ' + site.source_language + ' → ' + site.target_language : ''
      const caption = count > 1 ? count + ' ' + (bridge || relation) : (site.change ? site.change + ' · ' : '') + (bridge || relation) + boundary
      arrow.append(el('span', '', caption))
      const source = endpoint(group.source)
      if (level === 'Code' && site.statement) markReference(source.firstChild, group.source[0], nameOf(site, 'target'))
      row.append(source, arrow, endpoint(group.target))
      row.addEventListener('contextmenu', event => {
        event.preventDefault(); event.stopPropagation()
        const node = event.target.closest('.graph-code-node')
        const side = !node ? undefined : node === row.firstChild ? 'source' : 'target'
        pick(currentIndex(), row, true, side)
        showMenu(event.clientX, event.clientY)
      })
      if (group.indices.includes(selected)) focus = row
      fragment.append(row)
    }
    rows.append(fragment)
    pick(selected, focus)
  }
  clear()
  return { show, clear, get index() { return selected } }
}
