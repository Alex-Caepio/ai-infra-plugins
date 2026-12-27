const $ = selector => document.querySelector(selector)
function el(tag, text, className) {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (className) node.className = className
  return node
}
const validSession = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)
const threadPattern = new RegExp('^' + $('#import input').pattern + '$')
const validCall = id => typeof id === 'string' && id.length > 0 && id.length <= 512
const api = '/api/codex/'
async function request(path, body, signal) {
  const options = { cache: 'no-store', signal }
  if (body) Object.assign(options, {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'x-ai-infra-view': '1' },
    body: JSON.stringify(body),
  })
  const response = await fetch(path, options)
  const data = await response.json().catch(() => null)
  if (!response.ok || !data || (data.error && !Array.isArray(data.messages))) {
    throw new Error(data?.error || 'Request failed (' + response.status + ')')
  }
  return data
}
function notice(message = '') {
  $('#notice').textContent = message
  $('#notice').hidden = !message
}

const params = new URLSearchParams(location.search)
const sessions = $('#conversation'), draft = $('#ask textarea')
const modules = new Map(), drafts = new Map()
let root, sessionId, status, turn, turnSeq, updatedAt, view = 'graph', stateTimer, viewTimer, poll, moduleController
let graph, replay, review, requestId = 0, selectionId = 0, pendingCall, replayReady
let selectedCall, selectedRequest, activity, lastScroll, previousChat, previousActions
const linked = new Map()

function mountFrame(container, title, suffix) {
  const frame = el('iframe')
  frame.title = title
  frame.src = '/ai-infra/graph-map/sessions/' + encodeURIComponent(sessionId) + '/' + suffix
  $(container).replaceChildren(frame)
  return frame
}
function post(frame, kind, fields) {
  frame?.contentWindow?.postMessage({ kind: 'ai-infra-graph-' + kind, sessionId, ...fields }, location.origin)
}
function sendTask() {
  if (status) post(graph, 'task', { running: status === 'running', turn: turnSeq ?? null })
}
function show(next) {
  const tabs = [...document.querySelectorAll('[role=tab]')]
  const active = tabs.find(tab => tab.dataset.view === next)
  if (!active || !sessionId) return
  notice()
  if (next !== 'trajectory') split(false)
  if (next !== view) moduleController?.abort()
  view = next
  for (const tab of tabs) {
    tab.setAttribute('aria-selected', String(tab === active))
    tab.tabIndex = tab === active ? 0 : -1
  }
  active.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  for (const panel of document.querySelectorAll('[role=tabpanel]')) panel.hidden = panel.id !== active.getAttribute('aria-controls')
  document.title = active.textContent + ' · ' + $('#project').textContent + ' · Codex'
  if (view === 'graph' && !graph) graph = mountFrame('#graph', 'Graph Map', '')
  if (modules.has(next) && $('#module').dataset.view !== next) renderModule(modules.get(next))
  if (!modules.has(next)) delete $('#module').dataset.view
  updateView()
}

$('nav').onclick = event => show(event.target.dataset.view)
$('nav').onkeydown = event => {
  const tabs = [...document.querySelectorAll('[role=tab]')]
  const i = tabs.indexOf(event.target)
  const index = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key]
  if (!Number.isInteger(index)) return
  event.preventDefault()
  const next = tabs[(index + tabs.length) % tabs.length]
  next.focus()
  show(next.dataset.view)
}

function choose(id, next = view) {
  if (!validSession(id)) throw new Error('Invalid Codex thread ID.')
  if (id !== sessionId) {
    split(false)
    moduleController?.abort()
    $('#module').replaceChildren()
    delete $('#module').dataset.view
    $('#graph').replaceChildren()
    graph = review = undefined
    status = turn = turnSeq = updatedAt = undefined
    selectedCall = selectedRequest = lastScroll = undefined
    previousChat = previousActions = undefined
    $('#messages').replaceChildren()
    $('#events').replaceChildren()
    $('#count').textContent = ''
    sessionId = id
    draft.value = drafts.get(id) || ''
    $('#continue').hidden = true
    $('#review-chat').hidden = true
    updateSend()
    const url = new URL(location.href)
    url.searchParams.set('session', id)
    history.replaceState(null, '', url)
    if (![...sessions.options].some(option => option.value === id)) sessions.add(new Option(id, id))
    sessions.value = id
    $('#connection').textContent = 'Connecting'
  }
  show(next)
}
sessions.onchange = () => { choose(sessions.value); refreshState() }
let stateRequest
async function refreshState() {
  clearTimeout(stateTimer)
  stateRequest?.abort()
  const controller = stateRequest = new AbortController()
  try {
    const current = await request(api + 'state', null, controller.signal)
    if (controller.signal.aborted) return
    root = current.root
    $('#project').textContent = root.split(/[\\/]/).filter(Boolean).at(-1) || root
    $('#project').title = root
    for (const spec of current.modules.sort((a, b) => a.order - b.order)) {
      if (modules.has(spec.id)) continue
      modules.set(spec.id, spec)
      const tab = el('button', spec.title)
      tab.dataset.view = spec.id
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-controls', 'module')
      $('nav').append(tab)
    }
    const items = current.sessions.filter(item => validSession(item.id))
    const requested = params.get('session')
    const id = sessionId || (items.some(item => item.id === requested) ? requested : current.sessionId)
    if (!validSession(id)) throw new Error('No conversation yet. Import a Codex thread from this project.')
    const selected = items.find(item => item.id === id)
    const chat = $('#review-chat')
    chat.hidden = selected?.agentPreset !== 'graph-map-review-task' || !threadPattern.test(selected.threadId)
    if (chat.hidden) chat.removeAttribute('href')
    else chat.href = 'codex://threads/' + selected.threadId
    if (!selected) items.unshift({ id })
    const options = items.map(item => {
      const label = (item.parentSessionId ? '↳ ' : '') + (item.title ? item.title + ' · ' + item.id.slice(-8) : item.id)
      return new Option(label, item.id)
    })
    if (options.length !== sessions.length || options.some((o, i) => o.value !== sessions[i].value || o.text !== sessions[i].text)) {
      sessions.replaceChildren(...options)
    }
    sessions.disabled = false
    sessions.value = sessions.title = id
    if (!sessionId) {
      choose(id)
      if (requested && requested !== id) notice('That thread is unavailable here. Import it from this workspace to view it.')
    }
    // Two consecutive turns can both appear as running between polls. The
    // graph expects the event sequence, distinct from Codex's turn number.
    const changed = status !== selected?.status || turn !== selected?.turn || turnSeq !== selected?.turnSeq
    if (changed) {
      status = selected?.status
      turn = selected?.turn
      turnSeq = selected?.turnSeq
      sendTask()
    }
    if (!poll && (changed || updatedAt !== selected?.updatedAt)) updateView()
    updatedAt = selected?.updatedAt
    $('#connection').textContent = status || 'Local'
    $('#connection').dataset.status = status || 'local'
    $('#connection').title = ''
  } catch (error) {
    if (controller.signal.aborted) return
    $('#connection').textContent = 'Reconnecting'
    $('#connection').title = error.message
    if (!sessionId) notice(error.message)
  } finally {
    if (!controller.signal.aborted && !document.hidden) stateTimer = setTimeout(refreshState, status === 'running' ? 1600 : 5000)
  }
}

async function updateView() {
  clearTimeout(viewTimer)
  poll?.abort()
  poll = undefined
  if (!sessionId || document.hidden || !['chat', 'trajectory'].includes(view)) return
  const controller = poll = new AbortController()
  try {
    const result = await request(api + view + '?sessionId=' + encodeURIComponent(sessionId), null, controller.signal)
    if (controller.signal.aborted) return
    if (view === 'trajectory') renderActions(result.actions)
    else renderChat(result)
  } catch (error) {
    if (!controller.signal.aborted) notice(error.message)
  } finally {
    if (!controller.signal.aborted) {
      poll = undefined
      if (!document.hidden) viewTimer = setTimeout(updateView, status === 'running' || activity ? 1400 : 15000)
    }
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(stateTimer)
  else refreshState()
  updateView()
})

// The graph can prepare a draft. Only the user's submit event starts a new thread.
function updateSend() { $('#ask button').disabled = !sessionId || !draft.value.trim() || draft.readOnly }
draft.oninput = () => { drafts.set(sessionId, draft.value); updateSend() }
draft.onkeydown = event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !$('#ask button').disabled) {
    event.preventDefault()
    $('#ask').requestSubmit()
  }
}
$('#ask').onsubmit = async event => {
  event.preventDefault()
  if ($('#ask button').disabled) return
  const source = sessionId
  draft.readOnly = true
  updateSend()
  $('#ask button').textContent = 'Starting…'
  try {
    const result = await request(api + 'ask', { sessionId: source, prompt: draft.value.trim() })
    if (!validSession(result.sessionId)) throw new Error('Codex did not return a thread ID.')
    drafts.delete(source)
    if (sessionId === source) {
      draft.value = ''
      choose(result.sessionId, 'chat')
    }
    refreshState()
  } catch (error) { notice(error.message) }
  finally {
    draft.readOnly = false
    $('#ask button').textContent = 'Ask Codex'
    updateSend()
  }
}

const dialog = $('#import')
$('#open-import').onclick = () => {
  $('#import [role=alert]').textContent = ''
  dialog.showModal()
}
$('#import button[type=button]').onclick = () => dialog.close()
$('#import form').onsubmit = async event => {
  event.preventDefault()
  const button = $('#import button[type=submit]')
  if (button.disabled) return
  button.disabled = true
  try {
    const result = await request(api + 'import', { threadId: $('#import input').value.trim() })
    if (dialog.open) {
      choose(result.sessionId)
      dialog.close()
      event.target.reset()
    }
    refreshState()
  } catch (error) { $('#import [role=alert]').textContent = error.message }
  finally { button.disabled = false }
}

function renderChat({ messages, status, threadId, error, ephemeral }) {
  const list = $('#messages'), signature = JSON.stringify([messages, status, threadId, error, ephemeral])
  if (previousChat === signature) return
  const resumeId = ephemeral ? null : threadId || (threadPattern.test(sessionId) ? sessionId : null)
  $('#continue').hidden = !validSession(resumeId)
  if (validSession(resumeId)) $('#continue code').textContent = 'codex resume ' + resumeId
  const atBottom = !previousChat || list.scrollHeight - list.scrollTop - list.clientHeight < 80
  previousChat = signature
  list.replaceChildren(...messages.map(({ role, text }) => {
    const message = el('article', null, role === 'user' ? 'user' : 'assistant')
    message.append(el('strong', role === 'user' ? 'You' : role === 'assistant' ? 'Codex' : role), el('p', text))
    return message
  }))
  if (error) list.append(el('p', error, 'error'))
  else if (status === 'running') list.append(el('p', 'Codex is working…', 'muted'))
  else if (!messages.length) {
    const text = ephemeral ? 'This temporary agent thread cannot be resumed. Open Trajectory to inspect its actions.'
      : 'No messages loaded. Ask about the project or import an existing Codex thread.'
    list.append(el('p', text, 'empty'))
    if (threadPattern.test(resumeId)) {
      const load = el('button', 'Load this Codex thread')
      load.onclick = () => {
        $('#import input').value = resumeId
        $('#import').showModal()
        $('#import form').requestSubmit()
      }
      list.append(load)
    }
  }
  if (atBottom) list.scrollTop = list.scrollHeight
}

const divider = $('#divider'), stacked = matchMedia('(max-width: 740px)')
function resize(ratio = stacked.matches ? 36 : 33) {
  const percent = Math.max(24, Math.min(65, Math.round(ratio)))
  $('#trajectory').style.setProperty('--ratio', percent + '%')
  divider.setAttribute('aria-valuenow', percent)
  divider.setAttribute('aria-orientation', stacked.matches ? 'horizontal' : 'vertical')
}
divider.onpointerdown = event => divider.setPointerCapture(event.pointerId)
divider.onpointermove = event => {
  if (!divider.hasPointerCapture(event.pointerId)) return
  const rect = $('#trajectory').getBoundingClientRect()
  resize(100 * (stacked.matches ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width))
}
divider.onkeydown = event => {
  const change = { ArrowLeft: -3, ArrowRight: 3, ArrowUp: -3, ArrowDown: 3 }[event.key]
  if (!change) return
  event.preventDefault()
  resize(Number(divider.getAttribute('aria-valuenow')) + change)
}
divider.ondblclick = () => resize()
stacked.onchange = () => resize()
resize()

// A selection ID ties iframe replies to the user's most recent action. The
// embedded Replay pane can emit initialization frames before it becomes ready.
function split(enabled) {
  if (enabled === !!replay) return
  $('#split').setAttribute('aria-pressed', String(enabled))
  divider.hidden = $('#replay').hidden = !enabled
  if (enabled) {
    replay = mountFrame('#replay', 'Replay', 'replay')
    return
  }
  $('#replay').replaceChildren()
  replay = pendingCall = activity = undefined
  replayReady = false
  selectionId = 0
  linked.clear()
  highlight()
}
$('#split').onclick = () => split(!replay)
function selectAction(callId) {
  split(true)
  selectedCall = callId
  selectedRequest = activity = undefined
  linked.clear()
  highlight()
  const selection = { callId, selectionId: ++selectionId }
  if (replayReady) post(replay, 'split-select', selection)
  else pendingCall = selection
}
function highlight() {
  const preferred = activity?.callId || selectedCall
  for (const row of $('#events').querySelectorAll('[data-call-id]')) {
    const id = row.dataset.callId
    const focused = preferred === id
    row.setAttribute('aria-current', String(focused))
    if (linked.has(id)) row.dataset.linked = linked.get(id)
    else delete row.dataset.linked
    if (activity?.callId === id) row.dataset.live = activity.status
    else delete row.dataset.live
    if (focused && id !== lastScroll) {
      row.scrollIntoView({ block: 'nearest' })
      lastScroll = id
    }
  }
}
function renderActions(actions) {
  const signature = JSON.stringify(actions)
  if (selectedRequest) {
    const found = actions.find(action => action.turn === selectedRequest.turn && action.step === selectedRequest.step)
    if (found) {
      selectedCall = found.callId
      selectedRequest = undefined
      lastScroll = undefined
      notice()
      if (previousActions === signature) highlight()
    } else notice('That request has no recorded tool action in this thread.')
  }
  if (previousActions === signature) return
  const list = $('#events')
  const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 60
  const focused = document.activeElement?.dataset.callId
  previousActions = signature
  $('#count').textContent = actions.length
  const rows = actions.map((action, index) => {
    const row = el('button', null, 'action')
    row.title = 'Show the graph update in Replay · ' + action.callId
    row.dataset.callId = action.callId
    row.dataset.status = action.status || ''
    row.onclick = () => selectAction(action.callId)
    const info = el('span', null, 'action-info')
    info.append(el('strong', action.tool))
    const files = action.files?.map(file => file.path).filter(Boolean)
    info.append(el('small', files?.length ? files.join(' · ') : action.callId))
    const timing = el('span', null, 'timing')
    timing.append(el('time', new Date(action.startedAt).toLocaleTimeString()))
    const ms = action.endedAt - action.startedAt
    const duration = ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'
    timing.append(el('small', [action.status, action.endedAt == null ? null : duration].filter(Boolean).join(' · ')))
    row.append(el('span', index + 1, 'step'), info, timing)
    return row
  })
  list.replaceChildren(...rows)
  if (!rows.length) list.append(el('p', 'No agent actions recorded for this thread yet.', 'empty'))
  if (focused) rows.find(row => row.dataset.callId === focused)?.focus({ preventScroll: true })
  if (follow && !selectedCall) list.scrollTop = list.scrollHeight
  highlight()
}
function replayMessage(message) {
  switch (message.kind) {
    case 'ai-infra-graph-split-ready':
      replayReady = true
      if (pendingCall) post(replay, 'split-select', pendingCall)
      pendingCall = undefined
      break
    case 'ai-infra-graph-split-frame': {
      if (pendingCall || selectionId !== message.selectionId) return
      linked.clear()
      for (const row of message.frame?.actions || []) {
        if (row.sessionId !== sessionId || !validCall(row.callId)) continue
        linked.set(row.callId, row.evidence || 'timing-only')
        if (validCall(row.focusCallId)) linked.set(row.focusCallId, row.evidence || 'timing-only')
      }
      const preferred = message.frame?.selectedCallId
      if (message.frame) selectedCall = linked.has(preferred) ? preferred : linked.keys().next().value
      highlight()
      break
    }
    case 'ai-infra-graph-split-live':
      activity = message.enabled && validCall(message.activity?.callId) ? message.activity : undefined
      highlight()
      if (activity && !poll) {
        clearTimeout(viewTimer)
        viewTimer = setTimeout(updateView, 150)
      }
      break
  }
}

window.addEventListener('message', event => {
  const message = event.data
  if (event.origin !== location.origin || !event.source || message?.sessionId !== sessionId) return
  const frame = event.source === graph?.contentWindow ? graph : event.source === replay?.contentWindow ? replay : null
  if (!frame) return
  switch (message.kind) {
    case 'ai-infra-graph-task-request':
      sendTask()
      break
    case 'ai-infra-graph-review-task': {
      if (!validSession(message.actionSessionId)) return
      const focus = message.focusReview === true && /^[a-f0-9]{16}$/.test(message.projectId)
      choose(message.actionSessionId, focus ? 'graph' : 'chat')
      if (focus) {
        review = { projectId: message.projectId, requestId: ++requestId }
        post(graph, 'review-focus', review)
      }
      refreshState()
      break
    }
    case 'ai-infra-graph-review-ready':
      if (review) post(graph, 'review-focus', review)
      break
    case 'ai-infra-graph-review-accepted':
      if (message.requestId === review?.requestId) review = undefined
      break
    case 'ai-infra-graph-split-open':
      show('trajectory')
      split(true)
      break
    case 'ai-infra-graph-trajectory': {
      const ok = validSession(message.actionSessionId) && validCall(message.callId)
      post(frame, 'trajectory-result', { ok })
      if (!ok) return
      choose(message.actionSessionId, 'trajectory')
      selectedCall = message.callId
      selectedRequest = lastScroll = activity = undefined
      highlight()
      refreshState()
      break
    }
    case 'ai-infra-graph-request':
      if (![message.turn, message.step].every(value => Number.isSafeInteger(value) && value >= 0)) return
      selectedRequest = message
      show('trajectory')
      break
    case 'ai-infra-graph-module': {
      const ok = modules.has(message.module)
      post(frame, 'module-result', { ok })
      if (ok) show(message.module)
      break
    }
    case 'ai-infra-graph-ask': {
      const text = typeof message.prompt === 'string' ? message.prompt.trim() : ''
      const value = draft.value ? draft.value + '\n\n' + text : text
      const ok = !!text && value.length <= draft.maxLength && !draft.readOnly
      post(frame, 'ask-result', { ok })
      if (!ok) return
      draft.value = value
      draft.oninput()
      show('chat')
      draft.focus()
      break
    }
    default:
      if (frame === replay) replayMessage(message)
  }
})

// Module actions and fields come from the same allowlisted catalog as the host.
const label = key => key.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase())
const display = value => value == null ? '—' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value)
function resultTable(name, value) {
  const values = Array.isArray(value) ? value : Object.entries(value).map(([name, v]) => ({ name, ...(v && typeof v === 'object' ? v : { value: v }) }))
  const rows = values.slice(0, 100).map(row => row && typeof row === 'object' ? row : { value: row })
  const keys = [...new Set(rows.flatMap(row => Object.keys(row).filter(key => typeof row[key] !== 'object')))].slice(0, 6)
  const box = el('div', null, 'table')
  box.append(el('strong', label(name) + ' · ' + values.length))
  if (!keys.length) return box
  const table = el('table')
  const header = table.createTHead().insertRow()
  for (const key of keys) header.append(el('th', label(key)))
  const body = table.createTBody()
  for (const entry of rows) {
    const row = body.insertRow()
    for (const key of keys) row.append(el('td', display(entry[key])))
  }
  box.append(table)
  if (rows.length < values.length) box.append(el('p', 'Showing the first 100 rows.', 'muted'))
  return box
}
function moduleResult(output, action, { data, empty }) {
  output.replaceChildren()
  if (empty || !data || typeof data !== 'object') return output.append(el('p', empty || display(data)))
  for (const text of [data.text, data.message, data.automatic_memory?.reason]) {
    if (typeof text === 'string') output.append(el('p', text))
  }
  const metrics = el('dl')
  for (const [name, value] of Object.entries(data)) {
    if (['text', 'message'].includes(name)) continue
    const entries = ['counts', 'summary', 'stats', 'measured', 'estimated_tokens', 'layers', 'loop_thresholds'].includes(name) &&
      value && typeof value === 'object' ? Object.entries(value) : [[name, value]]
    for (const [key, val] of entries) {
      if (typeof val === 'object' || display(val).length > 60 || metrics.childElementCount >= 20) continue
      const tile = el('div')
      if (display(val).length > 16) tile.className = 'wide'
      tile.append(el('dt', label(key)), el('dd', display(val)))
      metrics.append(tile)
    }
  }
  if (metrics.childElementCount) output.append(metrics)
  const tables = new Set([...action.tables, ...Object.keys(data).filter(key => Array.isArray(data[key]) && data[key].length)])
  for (const key of tables) if (data[key] && typeof data[key] === 'object') output.append(resultTable(key, data[key]))
  const details = el('details')
  details.append(el('summary', 'Full engine result'))
  details.ontoggle = () => {
    if (details.open && !details.querySelector('pre')) details.append(el('pre', JSON.stringify(data, null, 2)))
  }
  output.append(details)
}

// On phones the same navigation and conversation controls expand above
// the builder. Keep the existing tablist and its keyboard shortcuts.
function mountNavigation(lab, signal) {
  const toggle = el('button', '☰', 'builder-navigation')
  toggle.slot = 'navigation'
  toggle.setAttribute('aria-label', 'Навигация Codex')
  toggle.setAttribute('aria-controls', 'workspace-header workspace-views')
  toggle.setAttribute('aria-expanded', 'false')
  lab.append(toggle)
  const active = $('nav [aria-selected=true]')
  function expand(open) {
    toggle.setAttribute('aria-expanded', String(open))
    if (open) active.focus()
    else toggle.focus({ preventScroll: true })
  }
  toggle.onclick = () => expand(toggle.getAttribute('aria-expanded') !== 'true')
  active.addEventListener('click', () => {
    if (toggle.offsetWidth) expand(false)
  }, { signal })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && toggle.offsetWidth && toggle.getAttribute('aria-expanded') === 'true'
        && (event.target === toggle || event.target.closest('.masthead,nav'))) {
      event.preventDefault()
      expand(false)
    }
  }, { signal })
  if (toggle.offsetWidth && document.activeElement === active) toggle.focus()
}

function renderModule(spec) {
  const panel = $('#module')
  const { signal } = moduleController = new AbortController()
  panel.dataset.view = spec.id
  panel.setAttribute('aria-label', spec.title)
  const heading = el('header', null, 'row'), refresh = el('button', 'Refresh overview')
  heading.append(el('h1', spec.title), refresh)
  const cards = el('div', null, 'cards'), initial = []
  panel.replaceChildren(heading, el('p', spec.description, 'muted'), cards)
  panel.scrollTop = 0
  if (spec.id === 'langgraph-builder') {
    const lab = el('div', null, 'builder-workspace')
    const more = el('details', null, 'builder-actions')
    more.append(el('summary', 'Дополнительные инструменты LangGraph'), heading, panel.querySelector('p'), cards)
    panel.replaceChildren(lab, more)
    import('./lab.mjs').then(({ mountLab }) => {
      if (signal.aborted) return
      mountLab(lab, { cwd: root, sessionId, signal })
      mountNavigation(lab, signal)
    }).catch(() => { lab.textContent = 'Не удалось загрузить LangGraph Lab.' })
  }
  for (const action of spec.actions) {
    const form = el('form'), output = el('div', null, 'result')
    const secrets = []
    const row = el('div', null, 'row'), button = el('button', action.submitLabel ?? (action.initial && !action.fields.length ? 'Refresh' : 'Run'))
    row.append(el('h2', action.label), button)
    form.append(row)
    if (action.hint) form.append(el('p', action.hint, 'muted'))
    for (const field of action.fields) {
      const fieldLabel = el('label', field.label)
      const input = el(field.options ? 'select' : 'input')
      input.name = field.name
      if (field.options) for (const option of field.options) input.add(new Option(option, option))
      else input.placeholder = field.placeholder
      if (field.type === 'password') {
        input.type = 'password'
        input.autocomplete = 'new-password'
        input.spellcheck = false
        input.autocapitalize = 'none'
        input.required = true
        secrets.push(input)
        signal.addEventListener('abort', () => { input.value = '' }, { once: true })
      } else input.value = field.initial
      fieldLabel.append(input)
      form.append(fieldLabel)
    }
    output.setAttribute('aria-live', 'polite')
    form.append(output)
    cards.append(form)
    async function run() {
      if (signal.aborted || button.disabled) return
      button.disabled = true
      output.replaceChildren(el('p', 'Running…', 'muted'))
      const inputs = Object.fromEntries(action.fields.map(({ name }) => [name, form.elements.namedItem(name).value]))
      for (const input of secrets) input.value = ''
      try {
        const data = await request('/ai-infra/modules/' + spec.id + '/' + action.id, { cwd: root, sessionId, inputs }, signal)
        if (signal.aborted) return
        if (secrets.length) output.replaceChildren(el('p', data.data?.message, 'muted'))
        else moduleResult(output, action, data)
      } catch (error) {
        if (!signal.aborted) output.replaceChildren(el('p', error.message, 'error'))
      } finally { button.disabled = false }
    }
    form.onsubmit = event => { event.preventDefault(); run() }
    if (action.initial && !secrets.length) initial.push(run)
  }
  refresh.onclick = async () => {
    refresh.disabled = true
    for (const run of initial) await run()
    refresh.disabled = false
  }
  refresh.click()
}

refreshState()
