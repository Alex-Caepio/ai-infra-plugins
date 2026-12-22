import { button, createCodeLinks, el, explainCodeSite, levels, pageSize } from './code-links.js'

export function projectReader(graphPath) {
  return async (name, query = {}, signal) => {
    const url = graphPath(name)
    for (const [key, value] of Object.entries(query)) if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, value)
    const response = await fetch(url, { signal, cache: 'no-store' })
    if (!response.ok) throw new Error(response.status === 409 ? 'Project changed. Reopen Graph Map.' : 'Graph Map returned HTTP ' + response.status)
    return response.json()
  }
}

// The split Replay page has no WASM runtime and uses native dialogs directly.
let dialogHandler, nextId = 0
export function setCodeDialogHandler(handler) { dialogHandler = handler }

function modal(title, cls, parentSignal) {
  const box = el('dialog', 'graph-workbench-dialog ' + cls)
  const controller = new AbortController()
  box.id = 'graph-code-dialog-' + ++nextId
  const close = () => dialogHandler ? dialogHandler(box.id, false) : box.close()
  const head = el('div', 'graph-workbench-head')
  const body = el('section', 'graph-code-body')
  const end = button('Close', close)
  head.append(el('h2', '', title), end)
  box.append(head, body)
  box.setAttribute('aria-label', title)
  box.addEventListener('keydown', event => event.stopPropagation())
  box.addEventListener('close', () => { controller.abort(); box.remove() }, { once: true })
  parentSignal?.addEventListener('abort', close, { signal: controller.signal })
  document.body.append(box)
  if (dialogHandler) dialogHandler(box.id, true)
  else box.showModal()
  return { box, head, body, end, signal: controller.signal }
}

export async function showWorkingSource({ path, line }, get, signal) {
  if (!path || signal?.aborted) return
  const win = modal(path, 'graph-code-file', signal)
  win.body.append(el('p', 'knowledge-note', 'Reading source…'))
  try {
    const data = await get('source', { path, line }, win.signal)
    if (win.signal.aborted) return
    if (!data.line || line && data.line !== line) {
      win.body.replaceChildren(el('p', 'knowledge-note', 'Line ' + line + ' is unavailable in the working tree.'))
      return
    }
    const label = 'Working tree · lines ' + data.firstLine + '–' + (data.firstLine + data.lines.length - 1) + (data.truncated ? ' (excerpt)' : '')
    const code = el('pre', 'graph-source-code')
    let active
    data.lines.forEach((text, index) => {
      const number = data.firstLine + index
      const row = el('div', 'graph-source-line')
      row.append(el('span', 'graph-source-number', number), el('span', 'graph-source-text', text || ' '))
      if (number === line) { row.dataset.active = 'true'; active = row }
      code.append(row)
    })
    win.body.replaceChildren(el('p', 'knowledge-note', label), code)
    active?.scrollIntoView({ block: 'center' })
  } catch {
    if (!win.signal.aborted) win.body.replaceChildren(el('p', 'error-text', 'Source file is unavailable in the current checkout.'))
  }
}

function choice(label, entries) {
  const select = el('select')
  select.setAttribute('aria-label', label)
  for (const [value, name] of entries) select.append(new Option(name, value))
  return select
}

function askCode({ sessionId, projectId }, site, batch, index) {
  const when = batch ? 'Historical update ' + batch + ', reference ' + (index + 1) + '. Current files may differ. ' : ''
  const prompt = 'Explain this Graph Map dependency and how a change to the target would affect callers. Check the source before suggesting edits.\n\n' +
    when + explainCodeSite(site) + (site.statement ? '\nReference: ' + site.statement : '')
  window.parent.postMessage({ kind: 'ai-infra-graph-ask', sessionId, projectId, prompt: prompt.slice(0, 18000) }, location.origin)
}

export function codeLinkOptions(context, signal) {
  return {
    signal, get: context.get,
    onOpen: point => showWorkingSource(point, context.get, signal),
    onExplore: filters => openCodeView({ ...context, signal }, filters),
    ask: (site, batch, index) => askCode(context, site, batch, index),
  }
}

export function siteKey(site) {
  return JSON.stringify([site.source_file, site.source_symbol, site.line, site.target_file, site.target_symbol, site.relation, site.context, site.target_anchor_line ?? null])
}

export function openBatchCode(context, batch, index) {
  const win = modal('Code View · ' + new Date(batch.at).toLocaleString(), 'graph-code-view', context.signal)
  const links = createCodeLinks(win.body, codeLinkOptions(context, win.signal))
  links.show({ batch, sites: batch.dependency_changes.sites, index })
}

const modes = [['links', 'Dependencies'], ['incoming', 'Find usages'], ['outgoing', 'Outgoing'], ['chain', 'Call chain'],
  ['impact', 'Analyze impact'], ['implementations', 'Implementations'], ['search', 'Find symbol']]
const walks = new Set(['chain', 'impact', 'implementations'])

export function openCodeView(context, initial = {}) {
  const { get } = context
  const win = modal('Code View', 'graph-code-view', context.signal)
  const { body, signal } = win
  const subtitle = el('span', 'graph-code-title')
  const back = button('← Back', () => { if (stack.length) load(stack.pop()) })
  const project = button('Project', () => navigate({}))
  const refresh = button('Refresh', () => load(state))
  win.end.before(subtitle, back, project, refresh)
  const toolbar = el('form', 'graph-code-tools graph-code-filters')
  const mode = choice('Dependency mode', modes)
  const relation = choice('Relation', [['', 'All relations'], ...['calls','imports','uses','reads','writes','reads_table','writes_table','extends','implements','conforms'].map(value => [value, value])])
  const boundary = choice('Language boundary', [['', 'All languages'], ['cross', 'Cross-language'], ['api', 'API contracts'], ['database', 'Database links'], ['ffi', 'Foreign calls'], ['process', 'Process calls']])
  const depth = choice('Maximum depth', Array.from({ length: 12 }, (_, i) => [i + 1, 'Depth ' + (i + 1)]))
  const search = el('input')
  search.type = 'search'; search.placeholder = 'Filter by file or symbol'; search.maxLength = 256
  search.setAttribute('aria-label', 'Filter by file or symbol')
  const submit = el('button', 'button compact', 'Filter'); submit.type = 'submit'
  const symbols = button('Find symbol', () => navigate({ mode: 'search', q: search.value.trim() }))
  symbols.title = 'Find a class, interface or method in the project'
  toolbar.append(mode, relation, boundary, depth, search, submit, symbols)
  const nav = el('div', 'graph-code-tools'), zoom = el('div', 'graph-code-levels')
  zoom.title = 'Change detail with Ctrl + wheel over dependencies'
  const count = el('span', 'graph-code-count')
  count.setAttribute('role', 'status')
  const previous = button('Previous', () => page(-1)), next = button('Next', () => page(1))
  const status = el('div', 'graph-code-note')
  status.setAttribute('role', 'status')
  const results = el('div', 'graph-code-symbols')
  const note = el('div', 'graph-code-info')
  nav.append(zoom, count, previous, next)
  body.append(toolbar, nav, status, results)
  const links = createCodeLinks(body, { ...codeLinkOptions(context, signal), onExplore: navigate,
    onSelect(site, index) { state.index = index; state.key = siteKey(site) },
  })
  note.hidden = true
  body.append(note)
  const stack = []
  let state, data, request, refreshTimer, lastWheel = 0

  function navigate(query) {
    if (state) stack.push({ ...state })
    load({ level: state?.level === 'Code' ? 'Code' : 'Methods', ...query })
  }
  function page(direction) {
    load({ ...state, offset: Math.max(0, state.offset + direction * pageSize), index: 0, key: undefined })
  }
  function switchMode(value) {
    const seed = data?.sites?.[state.index]
    const incoming = ['incoming', 'impact', 'implementations'].includes(value)
    const side = incoming ? 'target' : 'source'
    if (value === 'search') return navigate({ mode: value, q: search.value.trim() })
    if (value === 'links' || state.scope) return navigate({ mode: value, scope: state.scope, symbol: state.symbol, label: state.label })
    if (seed) return navigate({ mode: value, scope: seed[side + '_file'], symbol: seed[side + '_id'], label: seed[side + '_name'] })
    const scope = incoming ? state.target : state.source
    if (scope) navigate({ mode: value, scope })
    else { mode.value = state.mode; showStatus('Select a dependency or find a symbol first.') }
  }
  function filter() {
    navigate({ ...state, q: search.value.trim(), relation: relation.value, cross_language: boundary.value === 'cross' ? 1 : undefined, bridge_kind: ['api','database','ffi','process'].includes(boundary.value) ? boundary.value : undefined, depth: depth.value, offset: 0, index: 0, key: undefined })
  }
  mode.addEventListener('change', () => switchMode(mode.value))
  relation.addEventListener('change', filter)
  boundary.addEventListener('change', filter)
  depth.addEventListener('change', filter)
  search.addEventListener('search', () => { if (!search.value && state.q) filter() })
  toolbar.addEventListener('submit', event => { event.preventDefault(); event.stopPropagation(); filter() })
  const levelButtons = levels.map(level => button(level, () => renderLevel(level)))
  zoom.append(...levelButtons)
  body.addEventListener('wheel', event => {
    if (!event.ctrlKey || !event.target.closest('.graph-code-rows') || !data?.sites.length) return
    event.preventDefault()
    if (performance.now() - lastWheel < 175) return
    lastWheel = performance.now()
    const to = levels.indexOf(state.level) + (event.deltaY < 0 ? 1 : -1)
    if (levels[to]) renderLevel(levels[to])
  }, { passive: false })

  function renderLevel(level, index = state.index) {
    if (!data) return
    state.level = level
    levelButtons.forEach((node, i) => node.setAttribute('aria-pressed', String(levels[i] === level)))
    links.show({ sites: data.sites, level, index, mode: state.mode, onZoom: renderLevel })
  }
  function showStatus(text) {
    status.textContent = text
    status.hidden = !text
  }
  function symbolRows(entries) {
    for (const symbol of entries) {
      const row = el('div', 'graph-code-symbol')
      const target = { scope: symbol.file, symbol: symbol.id, label: symbol.name }
      const open = button(symbol.name, () => navigate(target), 'graph-code-step')
      open.title = symbol.signature || symbol.name
      row.append(open, el('small', '', symbol.kind + ' · ' + symbol.file + ':' + symbol.line))
      for (const [value, name] of modes.slice(1, -1)) row.append(button(name, () => navigate({ ...target, mode: value })))
      row.append(button('Open', () => showWorkingSource({ path: symbol.file, line: symbol.line }, get, signal)))
      results.append(row)
    }
  }

  async function load(query, changes) {
    clearTimeout(refreshTimer)
    request?.abort()
    request = new AbortController()
    const control = request.signal
    state = { mode: 'links', level: 'Methods', index: 0, offset: 0, depth: 5, ...query }
    if (!changes) data = undefined
    const { level, index, label, key, ...params } = state
    back.disabled = !stack.length
    const heading = label ? label + ' · ' + state.scope : state.scope || [state.source, state.target].filter(Boolean).join(' → ') || 'Project'
    subtitle.textContent = 'Working tree · ' + heading
    subtitle.title = subtitle.textContent
    mode.value = state.mode; relation.value = state.relation || ''; depth.value = state.depth; search.value = state.q || ''
    const finding = state.mode === 'search'
    boundary.value = state.bridge_kind || (state.cross_language ? 'cross' : '')
    boundary.hidden = finding
    relation.hidden = finding || ['chain', 'implementations'].includes(state.mode)
    depth.hidden = !walks.has(state.mode)
    symbols.hidden = finding
    previous.hidden = next.hidden = zoom.hidden = true
    count.textContent = ''
    results.replaceChildren()
    if (!changes) { links.clear(); showStatus('Reading code index…') }
    try {
      const result = await get('code', { ...params, limit: pageSize, snippets: 1 }, control)
      if (control.aborted) return
      if (!result.available) { links.clear(); showStatus(result.reason || 'Build the project graph to inspect code.'); return }
      data = result
      const entries = finding ? data.symbols : data.sites
      if (!entries.length && state.offset && data.total) return load({ ...state, offset: Math.floor((data.total - 1) / pageSize) * pageSize })
      count.textContent = (data.total > pageSize ? (data.offset + 1) + '–' + (data.offset + entries.length) + ' of ' : '') +
        data.total + (finding ? ' symbols' : ' references')
      previous.hidden = next.hidden = data.total <= pageSize
      previous.disabled = !data.offset; next.disabled = data.offset + entries.length >= data.total
      if (!entries.length) { links.clear(); showStatus('No matches in the index. Try another symbol or clear the filter.'); return }
      showStatus('')
      if (finding) { symbolRows(entries); return }
      zoom.hidden = false
      let match = key ? data.sites.findIndex(site => siteKey(site) === key) : -1
      if (changes) {
        const changed = new Map(changes.filter(item => item.change !== 'removed').map(item => [siteKey(item), item.change]))
        for (const site of data.sites) site.change = changed.get(siteKey(site))
        const first = data.sites.findIndex(site => site.change)
        if (first >= 0) match = first
      }
      renderLevel(level, match >= 0 ? match : index)
    } catch (error) {
      if (!control.aborted) { links.clear(); showStatus(error.message) }
    }
  }

  window.addEventListener('graph-code-update', event => {
    if (state.mode === 'search') return
    clearTimeout(refreshTimer)
    const changes = event.detail.dependency_changes?.sites || []
    refreshTimer = setTimeout(() => load(state, changes), 350)
  }, { signal })
  window.addEventListener('message', event => {
    if (event.origin !== location.origin || event.source !== parent || event.data?.sessionId !== context.sessionId || event.data.kind !== 'ai-infra-graph-ask-result') return
    note.textContent = event.data.ok ? 'Added to Chat draft.' : 'Chat draft is busy. Try again.'
    note.hidden = false
  }, { signal })
  signal.addEventListener('abort', () => { request?.abort(); clearTimeout(refreshTimer) }, { once: true })
  load(initial)
}
