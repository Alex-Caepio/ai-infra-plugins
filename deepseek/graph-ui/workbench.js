import * as graph from './assets/graph_map_ui.js'
import { mountLiveGraph, visibleEndpoint } from './live-graph.js'
import { mountInlineCode } from './inline-code.js'
import { openBatchCode, openCodeView, projectReader, setCodeDialogHandler, showWorkingSource } from './code-view.js'
import { showTaskHistory } from './task-history.js'
import { graphJson, graphMermaid, graphSvg, graphPng } from './graph-export.js'
import { mountReviewMode } from './review-mode.js'
import { mountRequestFlow } from './request-flow.js'

const scope = /\/sessions\/([^/]+)\/projects\/([a-f0-9]{16})\//.exec(location.pathname)
const sessionId = scope && decodeURIComponent(scope[1])
const projectId = scope?.[2]
const prefix = new URL('./', location.href)
const graphPath = name => new URL(`api/projects/${projectId}/graph/${name}`, prefix)

export function selectionKey(selection, side = 'to') {
  if (selection?.kind === 'link') return selection.data?.[side] ?? ''
  return typeof selection?.data === 'string' ? selection.data : selection?.data?.path ?? selection?.data?.id ?? ''
}

export function sourceLocation(selection, side) {
  const key = selectionKey(selection, side)
  const file = (selection?.kind !== 'link' && selection?.file) || key.split('#')[0]
  const line = (selection?.kind !== 'link' && selection?.line) || Number(/#L(\d+):/.exec(key)?.[1]) || 1
  if (typeof file !== 'string' || !file.split('/').at(-1)?.includes('.') || file.startsWith('layer:') || file.startsWith('sem:')) return null
  return { file, line }
}

export function agentPrompt(selection) {
  const subject = selection.subject ?? selectionKey(selection)
  const evidence = JSON.stringify({ kind: selection.kind, data: selection.data, context: selection.context, graphEvidence: selection.graph_evidence })
  return `Analyze the selected Graph Map ${selection.kind || 'item'}: ${subject}. Explain the dependency and relevant code, and identify any risks or meaningful improvements. Use the supplied graph evidence as context.\n\n${evidence.slice(0, 10000)}`
}

const el = (tag, text, className) => {
  const element = document.createElement(tag)
  if (text !== undefined) element.textContent = text
  if (className) element.className = className
  return element
}
const button = (label, action, className = 'button compact') => {
  const element = el('button', label, className)
  element.type = 'button'
  element.addEventListener('click', event => { event.stopPropagation(); Promise.resolve().then(action).catch(showFailure) })
  return element
}
const snapshot = () => JSON.parse(graph.graph_workbench_snapshot())
const selection = () => JSON.parse(graph.graph_workbench_selection())
function notice(message) {
  const status = document.getElementById('graph-workbench-status')
  if (status) { status.textContent = message; status.hidden = !message }
}
function showFailure(error) { notice(error?.message || 'Graph Map action failed.') }

async function graphRequest(name, body, signal) {
  const url = graphPath(name)
  const headers = { accept: 'application/json' }
  if (body !== undefined) {
    const boot = await fetch(new URL('api/bootstrap', prefix), { signal, cache: 'no-store' })
    if (!boot.ok) throw new Error('Graph Map is unavailable.')
    const token = (await boot.json()).csrf
    headers['content-type'] = 'application/json'
    headers['x-harness-token'] = token
  }
  const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), signal, cache: 'no-store' })
  if (!response.ok) throw new Error((await response.text()).slice(0, 500) || `Graph Map returned HTTP ${response.status}`)
  return response.json()
}

function dialog(title) {
  const element = el('dialog', undefined, 'graph-workbench-dialog')
  element.id = 'graph-workbench-dialog'
  const header = el('div', undefined, 'graph-workbench-head')
  const body = el('div', undefined, 'graph-workbench-body')
  const close = () => graph.graph_workbench_dialog(false)
  header.append(el('h2', title), button('Close', close))
  element.append(header, body)
  element.setAttribute('aria-label', title)
  element.addEventListener('close', () => element.remove(), { once: true })
  document.body.append(element)
  graph.graph_workbench_dialog(true)
  return { element, body, close }
}

const get = projectReader(graphPath)
const codeContext = { get, projectId, sessionId }
const openSource = ({ file, line }) => showWorkingSource({ path: file, line }, get)
function openCode(item) {
  const { focus, scope } = snapshot().state
  const filter = item?.kind === 'link'
    ? { source: selectionKey(item, 'from'), target: selectionKey(item, 'to') }
    : { scope: selectionKey(item) || item?.file || focus || scope || '' }
  openCodeView(codeContext, filter)
}

let requestFlow, requestFlowButton, reviewMode, reviewButton
function openRequestFlow(item) {
  reviewMode?.close()
  const key = item ? selectionKey(item, 'from') || item.file || '' : ''
  const route = /^sem:route:(.+)$/.exec(key)
  const filter = route ? { q: route[1] } : key && !/^(?:sem:|layer:)/.test(key) ? { scope: key } : {}
  requestFlow?.open(filter)
  requestFlowButton?.setAttribute('aria-pressed', 'true')
}

function installCodeLinks() {
  const link = document.getElementById('graph-link')
  if (!link) return
  link.querySelector('.graph-map-head-actions')?.prepend(button('Code View', () =>
    openCodeView(codeContext, { source: link.dataset.source, target: link.dataset.target })))
  function follow(event) {
    if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return
    const wire = event.target.closest('.graph-map-hit[data-explain-kind="link"]')
    if (!wire) return
    const data = JSON.parse(wire.dataset.payload)
    event.preventDefault(); event.stopPropagation()
    openCode({ kind: 'link', data })
  }
  link.addEventListener('click', follow, true)
  link.addEventListener('keydown', follow, true)
}

let aiRequest
async function analyze(task, item) {
  aiRequest?.abort()
  const controller = new AbortController()
  aiRequest = controller
  const explanation = document.getElementById('graph-explanation')
  const abort = () => controller.abort()
  explanation.addEventListener('close', abort, { once: true })
  const active = snapshot()
  const subject = task === 'architecture' ? `Architecture · ${active.view?.scope || 'Project'}` : `Refactoring · ${item.subject}`
  graph.graph_workbench_show_explanation(subject, 'The Harness model is analyzing the graph…', '')
  try {
    const architecture = task === 'architecture'
    const body = architecture ? {
      scope: active.view?.scope ?? active.state.scope,
      target: active.view?.target ?? active.state.target,
      notests: active.state.notests,
      certain: active.state.certain,
    } : { ...item, task: 'refactor' }
    const result = await graphRequest(architecture ? 'analyze' : 'explain', body, controller.signal)
    if (!controller.signal.aborted && explanation.open) graph.graph_workbench_show_explanation(subject, '', result.answer)
  } catch (error) {
    if (!controller.signal.aborted && explanation.open) graph.graph_workbench_show_explanation(subject, '', `**Analysis unavailable**\n\n${error.message}`)
  } finally {
    explanation.removeEventListener('close', abort)
    if (aiRequest === controller) aiRequest = undefined
  }
}

function askAgent(item) {
  window.parent.postMessage({ kind: 'ai-infra-graph-ask', sessionId, projectId, prompt: agentPrompt(item) }, location.origin)
}

function contextMenu() {
  const explain = document.getElementById('graph-explain-action')
  if (!explain) return
  const menu = el('div', undefined, 'graph-workbench-menu')
  menu.hidden = true
  menu.setAttribute('role', 'group')
  menu.setAttribute('aria-label', 'Dependency actions')
  const closeThen = callback => async () => {
    const item = selection()
    graph.graph_workbench_close_menu()
    if (item?.kind) await callback(item)
  }
  const semanticAction = action => closeThen(async item => {
    if (!await graph.graph_workbench_action(action, selectionKey(item))) throw new Error('This action is unavailable for the selected item.')
  })
  const source = button('Open source file', closeThen(item => openSource(sourceLocation(item, 'from'))), 'button graph-workbench-menu-item')
  const target = button('Open target file', closeThen(item => openSource(sourceLocation(item, 'to'))), 'button graph-workbench-menu-item')
  menu.append(
    button('Open Code View', closeThen(openCode), 'button graph-workbench-menu-item'),
    button('Trace request flow', closeThen(openRequestFlow), 'button graph-workbench-menu-item'),
    source, target,
    button('Open in graph', semanticAction('open'), 'button graph-workbench-menu-item'),
    button('Find usages', semanticAction('usages'), 'button graph-workbench-menu-item'),
    button('Analyze impact', semanticAction('blast'), 'button graph-workbench-menu-item'),
    button('Review changes', closeThen(item => { requestFlow?.close(); reviewMode?.open({ path: sourceLocation(item, 'from')?.file ?? selectionKey(item) }); reviewButton?.setAttribute('aria-pressed', 'true') }), 'button graph-workbench-menu-item'),
    button('Find circular dependencies', semanticAction('cycles'), 'button graph-workbench-menu-item'),
    button('Suggest refactoring', closeThen(item => analyze('refactor', item)), 'button graph-workbench-menu-item'),
    button('Ask agent in Chat', closeThen(askAgent), 'button graph-workbench-menu-item'),
  )
  document.body.append(menu)
  const sync = () => {
    if (explain.hidden) { menu.hidden = true; return }
    const item = selection()
    if (!item?.kind) { menu.hidden = true; return }
    source.hidden = !sourceLocation(item, 'from')
    target.hidden = item.kind !== 'link' || !sourceLocation(item, 'to')
    explain.parentElement?.append(menu)
    menu.hidden = false
    const bounds = explain.getBoundingClientRect()
    const left = Math.max(0, Math.min(bounds.left, innerWidth - menu.offsetWidth - 8))
    const top = Math.max(0, Math.min(bounds.top, innerHeight - bounds.height - menu.offsetHeight - 8))
    explain.style.left = `${left}px`; explain.style.top = `${top}px`
    menu.style.left = `${left}px`; menu.style.top = `${top + bounds.height}px`
  }
  new MutationObserver(sync).observe(explain, { attributes: true, attributeFilter: ['hidden'] })
  sync()
}

function namedViews() {
  const key = `graph-map-named-views-v1:${projectId}`
  const win = dialog('Saved views')
  const form = el('form', undefined, 'graph-workbench-form')
  const input = el('input'); input.type = 'text'; input.placeholder = 'View name'; input.maxLength = 100; input.required = true
  const save = el('button', 'Save current view', 'button compact'); save.type = 'submit'
  form.append(input, save)
  const list = el('div', undefined, 'graph-view-list')
  win.body.append(form, list)
  const read = () => { try { const data = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(data) ? data : [] } catch { return [] } }
  const write = data => localStorage.setItem(key, JSON.stringify(data))
  const render = () => {
    list.replaceChildren()
    for (const item of read()) {
      const row = el('div', undefined, 'graph-view-row')
      row.append(el('span', item.name),
        button('Restore', async () => { win.close(); await graph.graph_workbench_restore_view(JSON.stringify(item.snapshot)) }),
        button('Delete', () => { write(read().filter(view => view.name !== item.name)); render() }))
      list.append(row)
    }
    if (!list.childElementCount) list.append(el('p', 'No saved views.', 'knowledge-note'))
  }
  form.addEventListener('submit', event => {
    event.preventDefault(); event.stopPropagation()
    const name = input.value.trim()
    if (!name) return
    try { write([...read().filter(item => item.name !== name), { name, snapshot: JSON.parse(graph.graph_workbench_save_view()) }]); input.value = ''; render() } catch (error) { showFailure(error) }
  })
  win.body.append(button('Reset to project overview', async () => { win.close(); await graph.graph_workbench_action('reset', 'overview') }))
  render()
}

function compareRevisions() {
  const win = dialog('Compare Git revisions')
  const form = el('form', undefined, 'graph-workbench-form')
  const base = el('input'); base.value = 'HEAD~1'; base.required = true; base.setAttribute('aria-label', 'Base revision'); base.placeholder = 'Base revision'
  const head = el('input'); head.value = 'HEAD'; head.required = true; head.setAttribute('aria-label', 'Head revision'); head.placeholder = 'Head revision'
  const start = el('button', 'Compare', 'button compact'); start.type = 'submit'
  form.append(base, head, start); win.body.append(form)
  form.addEventListener('submit', async event => {
    event.preventDefault(); event.stopPropagation(); win.close()
    if (!await graph.graph_workbench_action('compare', `range:${base.value.trim()}..${head.value.trim()}`)) notice('Enter valid Git revisions.')
  })
}

async function exportGraph(format) {
  const active = snapshot()
  if (!active.view?.nodes?.length || !active.layout) throw new Error('Open a ready graph before exporting.')
  const formats = {
    json: ['application/json', () => graphJson(active)],
    mmd: ['text/plain', () => graphMermaid(active)],
    svg: ['image/svg+xml', () => graphSvg(active)],
    png: ['image/png', () => graphPng(active)],
  }
  const [type, render] = formats[format]
  const data = await render()
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }))
  const link = el('a'); link.href = url; link.download = `graph-${projectId}-${Date.now()}.${format}`
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function mountWorkbench() {
  const bar = document.querySelector('#graph-map .graph-map-bar')
  if (!bar || !projectId) return
  const group = el('div', undefined, 'graph-workbench-toolbar')
  const status = el('span', undefined, 'graph-workbench-status'); status.id = 'graph-workbench-status'; status.setAttribute('role', 'status'); status.hidden = true
  const exportSelect = el('select'); exportSelect.setAttribute('aria-label', 'Export graph')
  for (const [value, label] of [['', 'Export…'], ['svg', 'SVG'], ['png', 'PNG'], ['mmd', 'Mermaid'], ['json', 'JSON']]) {
    const option = el('option', label); option.value = value; exportSelect.append(option)
  }
  exportSelect.addEventListener('change', event => { event.stopPropagation(); const value = exportSelect.value; exportSelect.value = ''; if (value) exportGraph(value).catch(showFailure) })
  const openHistory = (focus, trace = false) => showTaskHistory({
    dialog, request: graphRequest, graphPath, sessionId, projectId, focus, trace,
    openRequest: document.getElementById('graph-map')?.open ? traceId => {
      reviewMode?.close()
      requestFlow?.open({ traceId })
      requestFlowButton?.setAttribute('aria-pressed', 'true')
    } : undefined,
  })
  const traceButton = () => button('Agent trace & evals', () => openHistory(undefined, true))
  const actions = el('div', undefined, 'graph-workbench-toolbar')
  actions.append(traceButton())
  document.querySelector('.standalone-toolbar')?.append(actions)
  const quickReview = open => {
    const start = button('Start AI review', open, 'button compact primary graph-start-review')
    start.title = document.documentElement.dataset.cleanReview === 'last-commit'
      ? 'Review local changes or, if the working tree is clean, the latest commit in a new Harness chat.'
      : 'Review working changes against HEAD in a new Harness task using the configured AI reviewers.'
    return start
  }
  const mapBody = document.querySelector('#graph-map .graph-map-body')
  if (mapBody) {
    requestFlow = mountRequestFlow({ container: mapBody, get, request: graphRequest, openSource: location => showWorkingSource(location, get) })
    reviewMode = mountReviewMode({ container: mapBody, get, request: graphRequest, sessionId, projectId,
      openHistory: () => openHistory(),
      openRequest: traceId => { reviewMode.close(); requestFlow.open(traceId ? { traceId } : {}); requestFlowButton?.setAttribute('aria-pressed', 'true') },
      locateNative: async path => { reviewMode.close(); await graph.graph_workbench_action('reset', 'overview'); await graph.graph_workbench_action('open', path) },
    })
    reviewButton = button('Review', () => {
      if (reviewMode.active) reviewMode.close()
      else { requestFlow.close(); reviewMode.open(); reviewButton.setAttribute('aria-pressed', 'true') }
    })
    reviewButton.setAttribute('aria-pressed', 'false')
    mapBody.addEventListener('review-mode-closed', () => reviewButton.setAttribute('aria-pressed', 'false'))
    function openStandaloneReview(start = false) {
      if (document.getElementById('graph-workbench-dialog')?.open) return
      const win = dialog('Code Review')
      win.element.classList.add('review-standalone-dialog')
      const standalone = mountReviewMode({ container: win.body, get, request: graphRequest, sessionId, projectId,
        openHistory: () => { win.close(); openHistory() },
        openRequest: () => { win.close(); notice('Open the Graph Map and switch to Request Flow.') },
        locateNative: () => { win.close(); document.getElementById('graph-view')?.click() },
      })
      win.element.addEventListener('close', () => standalone.close(), { once: true })
      win.body.addEventListener('review-mode-closed', () => win.close(), { once: true })
      standalone.open({ start })
    }
    actions.append(button('Code Review', () => openStandaloneReview()), quickReview(() => openStandaloneReview(true)))
    let reviewRequest
    window.addEventListener('message', event => {
      const message = event.data
      if (event.origin !== location.origin || event.source !== window.parent || message?.kind !== 'ai-infra-graph-review-focus' ||
          message.sessionId !== sessionId || message.projectId !== projectId || !Number.isSafeInteger(message.requestId)) return
      window.parent.postMessage({ kind: 'ai-infra-graph-review-accepted', sessionId, requestId: message.requestId }, location.origin)
      if (reviewRequest === message.requestId) return
      reviewRequest = message.requestId
      if (document.getElementById('graph-map')?.open) {
        requestFlow.close()
        reviewMode.close()
        reviewMode.open()
        reviewButton.setAttribute('aria-pressed', 'true')
      } else if (!document.getElementById('graph-workbench-dialog')?.open) openStandaloneReview()
    })
    window.parent.postMessage({ kind: 'ai-infra-graph-review-ready', sessionId }, location.origin)
    requestFlowButton = button('Request Flow', () => requestFlow.active ? requestFlow.close() : openRequestFlow())
    requestFlowButton.setAttribute('aria-pressed', 'false')
    mapBody.addEventListener('request-flow-closed', () => requestFlowButton.setAttribute('aria-pressed', 'false'))
    document.getElementById('graph-map-lens-tabs')?.addEventListener('click', () => { requestFlow.close(); reviewMode.close() }, true)
    document.getElementById('graph-map')?.addEventListener('close', () => { requestFlow.close(); reviewMode.close() })
  }
  group.append(traceButton(), button('Code View', () => openCode()))
  if (requestFlowButton) group.append(requestFlowButton, reviewButton, quickReview(() => {
    requestFlow.close()
    reviewMode.open({ start: true })
    reviewButton.setAttribute('aria-pressed', 'true')
  }))
  group.append(button('Refresh view', () => graph.graph_workbench_action('refresh', 'view')), button('AI architecture', () => analyze('architecture')), button('Compare Git', compareRevisions), button('Task history', () => openHistory()), button('Views', namedViews), exportSelect, status)
  bar.append(group)
  contextMenu()
  setCodeDialogHandler(graph.graph_code_dialog)
  installCodeLinks()
  mountInlineCode({ snapshot, get, projectId })
  mountLiveGraph({ snapshot, openSource, openBatch: (batch, index) => openBatchCode(codeContext, batch, index), showFailure, locate: async site => {
    const active = snapshot()
    const nodes = new Map((active.layout?.nodes ?? []).map(node => [node.key, node]))
    const source = visibleEndpoint(nodes, site.source_file, site.source_symbol)
    const target = visibleEndpoint(nodes, site.target_file, site.target_symbol)
    const historical = active.state?.target && active.state.target !== 'live'
    if (!historical && source && target && source.key !== target.key) return
    // Descend into the closest common directory to expose the actual link.
    let scope = site.source_file === site.target_file ? site.source_file : site.source_file.split('/').slice(0, -1).join('/')
    if (site.source_file !== site.target_file) {
      while (scope && !site.target_file.startsWith(`${scope}/`)) scope = scope.split('/').slice(0, -1).join('/')
    }
    if (historical || !scope) await graph.graph_workbench_action('reset', 'overview')
    if (scope && !await graph.graph_workbench_action('open', scope)) throw new Error('Open the working-tree graph to locate this reference.')
  } })
  window.addEventListener('pagehide', () => graph.graph_workbench_save_view())
  let lastFocusRequest
  window.addEventListener('message', event => {
    const message = event.data
    if (event.origin !== location.origin || event.source !== window.parent || message?.sessionId !== sessionId) return
    if (message.kind === 'ai-infra-graph-ask-result') notice(message.ok ? 'Graph context added to Chat draft.' : 'Chat draft is busy. Try again.')
    if (message.kind !== 'ai-infra-graph-replay-focus' || message.projectId !== projectId || !Number.isSafeInteger(message.requestId) ||
        !Number.isSafeInteger(message.batchId) || !Number.isSafeInteger(message.turnSeq) || typeof message.callId !== 'string' || typeof message.taskSessionId !== 'string' || !Array.isArray(message.matches)) return
    window.parent.postMessage({ kind: 'ai-infra-graph-replay-accepted', sessionId, requestId: message.requestId }, location.origin)
    if (lastFocusRequest === message.requestId) return
    lastFocusRequest = message.requestId
    const existing = document.getElementById('graph-workbench-dialog')
    if (existing?.open) { graph.graph_workbench_dialog(false); existing.remove() }
    void openHistory(message).catch(showFailure)
  })
  window.parent.postMessage({ kind: 'ai-infra-graph-replay-ready', sessionId }, location.origin)
}
