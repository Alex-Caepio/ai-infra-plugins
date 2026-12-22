import { showTaskHistory } from './task-history.js'
import { createLiveReplay } from './live-replay.js'

const scope = /\/sessions\/([^/]+)\/projects\/([a-f0-9]{16})\//.exec(location.pathname)
const sessionId = scope && decodeURIComponent(scope[1]), projectId = scope?.[2]
const prefix = new URL('./', location.href)
const graphPath = name => new URL(`api/projects/${projectId}/graph/${name}`, prefix)
const parentMessage = (kind, fields = {}) => window.parent.postMessage({ kind, sessionId, projectId, ...fields }, location.origin)
const status = document.getElementById('graph-split-status')
const host = document.getElementById('graph-split-replay')
function notice(message = '') { status.textContent = message }

const media = matchMedia('(prefers-color-scheme: dark)')
function theme(value) { document.documentElement.dataset.theme = value === 'dark' || value === 'light' ? value : media.matches ? 'dark' : 'light' }
theme(); media.addEventListener('change', () => theme())

// A Replay-only surface reuses the task comparison and player without
// instantiating the live WebAssembly graph or its event stream a second time.
function dialog() {
  const element = document.createElement('section')
  element.open = true; element.className = 'graph-inline-history'
  const body = document.createElement('div'); body.className = 'graph-inline-history-body'
  element.append(body); host.replaceChildren(element)
  const close = () => { element.open = false; element.dispatchEvent(new Event('close')); element.remove() }
  return { element, body, close }
}
async function request(name, body, signal) {
  const boot = await fetch(new URL('api/bootstrap', prefix), { signal, cache: 'no-store' })
  if (!boot.ok) throw new Error('Graph Map is unavailable.')
  const response = await fetch(graphPath(name), { method: 'POST', signal, cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-harness-token': (await boot.json()).csrf }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`Graph Map returned HTTP ${response.status}`)
  return response.json()
}

let replay, pendingSelection, lookup, selectionVersion = 0, selectionId = 0, publish = true, live, activity, livePhase, shownFrame, liveUserTouched = false
const liveToggle = document.getElementById('graph-live-toggle'), liveState = document.getElementById('graph-live-state')
liveToggle.disabled = true
function renderLiveStatus() {
  if (!live?.enabled) { liveState.hidden = true; return }
  liveState.hidden = false
  const messages = { connecting: 'Connecting…', idle: 'Waiting for a task', waiting: 'Waiting for the task graph', running: `${livePhase?.updates ?? 0} updates`, finishing: 'Saving final graph…', completed: `Task completed · ${livePhase?.updates ?? 0} updates · waiting for next task`, error: 'Reconnecting…' }
  const running = livePhase?.phase === 'running'
  const matched = shownFrame?.actions?.some(row => row.sessionId === sessionId && (row.callId === activity?.callId || row.focusCallId === activity?.callId))
  const action = activity && running ? ` · ${activity.tool ?? 'Tool'} ${activity.status === 'running' ? 'running' : activity.status === 'failed' ? 'failed' : 'completed'}${activity.runningCount > 1 ? ` · ${activity.runningCount} active` : ''}${!matched ? activity.mayMutate === false ? ' · read-only action' : activity.status === 'running' ? ' · awaiting graph update' : ' · no matching graph update yet' : ''}` : ''
  liveState.textContent = `Live · ${messages[livePhase?.phase] ?? 'Waiting for a task'}${action}`
}
function stopLive() { liveUserTouched = true; live?.disable() }
async function readTaskState(signal) {
  const response = await fetch(graphPath('task'), { signal, cache: 'no-store' })
  if (!response.ok) throw new Error('Current task is unavailable.')
  return response.json()
}
function initLive() {
  live = createLiveReplay({ taskState: readTaskState, graphEvents: new URL('api/events/stream', prefix), sessionEvents: graphPath('live-events'),
    sync: (state, flags, signal) => replay.syncLive(state, flags, signal),
    onEnabled(enabled) {
      liveToggle.setAttribute('aria-pressed', String(enabled)); liveToggle.title = enabled ? 'Stop following the live task' : 'Follow the running Harness task'
      if (!enabled) { replay.leaveLive(); livePhase = undefined; activity = undefined; liveState.hidden = true }
      else { lookup?.abort(); publish = true; replay.pause(); replay.enterLive(); notice() }
      parentMessage('ai-infra-graph-split-live', { enabled, activity: null })
    },
    onActivity(value) { activity = value; renderLiveStatus(); parentMessage('ai-infra-graph-split-live', { enabled: !!live?.enabled, activity: value }) },
    onState(value) { livePhase = value; renderLiveStatus() },
    onError(error) { livePhase = { phase: 'error' }; renderLiveStatus(); console.warn('Graph Map Live:', error.message) },
  })
  liveToggle.disabled = false
  liveToggle.addEventListener('click', () => { liveUserTouched = true; live.enabled ? live.disable() : live.enable() })
}
async function selectCall(callId, id) {
  stopLive()
  const version = ++selectionVersion
  selectionId = id; publish = false
  lookup?.abort()
  if (!replay) { pendingSelection = { callId, id }; return }
  replay.pause(); notice('Finding graph update…')
  publish = true
  if (replay.focusCall(callId)) { notice(); return }
  publish = false
  lookup = new AbortController(); const { signal } = lookup
  try {
    const url = new URL('../../replay-focus', prefix)
    url.searchParams.set('call_id', callId)
    const response = await fetch(url, { signal, cache: 'no-store' })
    if (!response.ok) throw new Error('Replay lookup unavailable.')
    const focus = await response.json()
    if (signal.aborted || version !== selectionVersion) return
    if (!focus.matched) {
      notice('No recorded graph update for this action.')
      publish = true; parentMessage('ai-infra-graph-split-frame', { frame: null, selectionId })
      return
    }
    if (focus.sessionId !== sessionId || focus.projectId !== projectId || focus.callId !== callId) throw new Error('The action belongs to a different project.')
    publish = true; await replay.focusAction(focus)
    if (!signal.aborted && version === selectionVersion) notice()
  } catch (error) { if (!signal.aborted && version === selectionVersion) { publish = true; notice(error.message); parentMessage('ai-infra-graph-split-frame', { frame: null, selectionId }) } }
}
window.addEventListener('message', event => {
  const message = event.data
  if (event.origin !== location.origin || event.source !== window.parent || message?.sessionId !== sessionId) return
  if (message.kind === 'ai-infra-graph-split-select' && Number.isSafeInteger(message.selectionId) && typeof message.callId === 'string' && message.callId.length > 0 && message.callId.length <= 512) void selectCall(message.callId, message.selectionId)
  if (message.kind === 'ai-infra-graph-split-theme') theme(message.theme)
})
window.addEventListener('pagehide', () => { stopLive(); lookup?.abort(); replay?.pause() })
let hasBookmark = false
try { hasBookmark = !!sessionStorage.getItem(`graph-map:replay:${sessionId}:${projectId}`) } catch {}
notice('Loading task history…')
try {
  replay = await showTaskHistory({ dialog, request, graphPath, sessionId, projectId, embedded: true, onManual: stopLive,
    onReplayFrame(frame) { shownFrame = frame; renderLiveStatus(); if (publish) parentMessage('ai-infra-graph-split-frame', { frame, selectionId }) } })
  notice(); initLive()
  parentMessage('ai-infra-graph-split-ready')
  if (pendingSelection) { const { callId, id } = pendingSelection; pendingSelection = undefined; void selectCall(callId, id) }
  else if (!hasBookmark) void readTaskState().then(state => { if (state.running && !live.enabled && !liveUserTouched && selectionVersion === 0) live.enable() }).catch(() => {})
} catch (error) { notice(error.message) }
