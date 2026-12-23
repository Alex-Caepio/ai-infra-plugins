import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { explainWithModel } from './explanation.mjs'
import { architectureEvidence, readProjectSource } from './workbench-host.mjs'
import { createTrajectoryJournal, locateTrajectoryCall, readTrajectoryActions, validCall, validSessionId } from './trajectory.mjs'
import { createAgentTree } from './agent-tree.mjs'
import { createAgentCorrelation } from './agent-correlation.mjs'
import { captureScenarios, evaluateScenarios, aggregateScenarios } from './agent-scenarios.mjs'
import { solutionQuality, snapshotOf } from './agent-quality.mjs'
import { moduleSignals, normalizeSignal } from './agent-signals.mjs'
import { readAgentSteps } from './agent-steps.mjs'
import { agentReport, inWorkspace, toolOutcome } from './agent-report.mjs'
import { associateTrajectory, findTrajectorySteps, preferredTrajectoryStep } from './trajectory-replay.js'
import { loadReplayBatches } from './task-replay.js'
import { queryCodeIndex } from './code-index.mjs'
import { createRuntimeTraceRegistry } from './runtime-traces.mjs'
import { createTelemetryLauncher } from './telemetry-launch.mjs'
import { createCodeReview } from './review-host.mjs'
import { createNativeReviewers } from './review-native.mjs'
import { createReviewTaskManager } from './review-task.mjs'

export const GRAPH_ROUTE = '/ai-infra/graph-map'
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/embed.css', ['embed.css', 'text/css; charset=utf-8']],
  ['/embed.js', ['embed.js', 'text/javascript; charset=utf-8']],
  ['/review-mode.js', ['review-mode.js', 'text/javascript; charset=utf-8']],
  ['/review-mode.css', ['review-mode.css', 'text/css; charset=utf-8']],
  ['/workbench.js', ['workbench.js', 'text/javascript; charset=utf-8']],
  ['/code-view.js', ['code-view.js', 'text/javascript; charset=utf-8']],
  ['/code-links.js', ['code-links.js', 'text/javascript; charset=utf-8']],
  ['/inline-code.js', ['inline-code.js', 'text/javascript; charset=utf-8']],
  ['/inline-network.js', ['inline-network.js', 'text/javascript; charset=utf-8']],
  ['/request-flow.js', ['request-flow.js', 'text/javascript; charset=utf-8']],
  ['/runtime-trace-view.js', ['runtime-trace-view.js', 'text/javascript; charset=utf-8']],
  ['/request-flow.css', ['request-flow.css', 'text/css; charset=utf-8']],
  ['/inline-code.css', ['inline-code.css', 'text/css; charset=utf-8']],
  ['/code-inspector.js', ['code-inspector.js', 'text/javascript; charset=utf-8']],
  ['/code-view.css', ['code-view.css', 'text/css; charset=utf-8']],
  ['/code-inspector.css', ['code-inspector.css', 'text/css; charset=utf-8']],
  ['/graph-export.js', ['graph-export.js', 'text/javascript; charset=utf-8']],
  ['/live-graph.js', ['live-graph.js', 'text/javascript; charset=utf-8']],
  ['/agent-evaluations.js', ['agent-evaluations.js', 'text/javascript; charset=utf-8']],
  ['/agent-tree.js', ['agent-tree.js', 'text/javascript; charset=utf-8']],
  ['/agent-tree.css', ['agent-tree.css', 'text/css; charset=utf-8']],
  ['/agent-trace.js', ['agent-trace.js', 'text/javascript; charset=utf-8']],
  ['/agent-trace.css', ['agent-trace.css', 'text/css; charset=utf-8']],
  ['/task-history.js', ['task-history.js', 'text/javascript; charset=utf-8']],
  ['/task-replay.js', ['task-replay.js', 'text/javascript; charset=utf-8']],
  ['/replay-motion.js', ['replay-motion.js', 'text/javascript; charset=utf-8']],
  ['/replay-camera.js', ['replay-camera.js', 'text/javascript; charset=utf-8']],
  ['/replay-minimap.js', ['replay-minimap.js', 'text/javascript; charset=utf-8']],
  ['/replay.html', ['replay.html', 'text/html; charset=utf-8']],
  ['/replay-pane.js', ['replay-pane.js', 'text/javascript; charset=utf-8']],
  ['/live-replay.js', ['live-replay.js', 'text/javascript; charset=utf-8']],
  ['/trajectory-replay.js', ['trajectory-replay.js', 'text/javascript; charset=utf-8']],
  ['/boot.js', ['boot.js', 'text/javascript; charset=utf-8']],
  ['/icons/logo.svg', ['icons/logo.svg', 'image/svg+xml']],
  ['/assets/graph_map_ui.js', ['assets/graph_map_ui.js', 'text/javascript; charset=utf-8']],
  ['/assets/graph_map_ui_bg.wasm', ['assets/graph_map_ui_bg.wasm', 'application/wasm']],
])
const GRAPH_READ = new Set(['', '/map', '/find', '/changes', '/file-impact', '/pulls', '/commits', '/branches', '/memory-links', '/runs', '/run-event', '/source', '/code', '/dependency-history', '/task', '/tasks', '/task-actions', '/agent-report', '/agent-snapshot', '/live-events', '/runtime-traces', '/runtime-setup'])
const GRAPH_WRITE = new Set(['', '/memory-links/batch', '/explain', '/analyze', '/task-comparison', '/agent-review', '/agent-prune', '/review', '/runtime-traces', '/runtime-setup'])
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
const MAX_BODY_BYTES = 1024 * 1024

function reply(res, status, message) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(message)
}

function replyJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(data))
}

function projectId(root) {
  return createHash('sha256').update(root).digest('hex').slice(0, 16)
}

async function sessionProject(ctx, sessionId, assets, signal, includeTask = false) {
  let observation
  try {
    observation = await ctx.sessionQuery.observeSession(sessionId, { signal })
  } catch (error) {
    if (error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      return { status: 404, message: 'Graph Map could not find this Harness conversation.' }
    }
    throw error
  }
  let directory, modelSelection, task
  try {
    const values = observation.projections?.values
    if (!values) return { status: 409, message: 'Waiting for the local workspace of this conversation.' }
    if (values.workingDirectoryHost) return { status: 403, message: 'Graph Map is available for local workspaces.' }
    directory = values.workingDirectory ?? observation.header.cwd
    modelSelection = values.modelSelection?.next ?? values.modelSelection?.lastUsed
    if (includeTask) {
      const turn = values.turnOutline?.at(-1)
      const running = ctx.get?.('agents')?.get(sessionId)?.status === 'running'
      const start = turn && await observation.data?.readEvents(turn.seq, turn.seq + 1)
      task = {
        running,
        turn: turn?.seq ?? null,
        startedAt: start?.[0]?.type === 'turn/start' ? new Date(start[0].time).toISOString() : null,
      }
    }
  } finally {
    observation[Symbol.dispose]()
  }
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    return { status: 400, message: 'Select a local project directory in Harness.' }
  }
  try {
    const root = await realpath(directory)
    const home = await realpath(homedir()).catch(() => homedir())
    const bundle = relative(dirname(assets), root)
    if (!(await stat(root)).isDirectory() || root === dirname(root) || root === home ||
        (bundle !== '..' && !bundle.startsWith('../') && !isAbsolute(bundle))) {
      return { status: 400, message: 'Select a specific local project directory in Harness.' }
    }
    return { root, id: projectId(root), modelSelection, task }
  } catch {
    return { status: 404, message: 'This conversation’s project directory is unavailable.' }
  }
}

// Turn metadata comes from Harness rather than inferring task boundaries
// from filesystem timestamps. Only this project's local turns are exposed.
async function conversationTasks(ctx, sessionId, root, signal) {
  if (typeof ctx.sessionQuery.listEvents !== 'function') return []
  const observation = await ctx.sessionQuery.observeSession(sessionId, { signal })
  try {
    const outline = new Map((observation.projections?.values?.turnOutline ?? []).map(turn => [turn.seq, turn]))
    const records = await ctx.sessionQuery.listEvents(sessionId)
    let directory = observation.header.cwd, remote = false, current = null
    const tasks = []
    const canonical = new Map()
    const sameProject = async () => {
      if (remote || !directory) return false
      if (!canonical.has(directory)) canonical.set(directory, await realpath(directory).catch(() => undefined))
      return canonical.get(directory) === root
    }
    for (const event of records) {
      if (signal.aborted) throw signal.reason
      if (typeof observation.cursor === 'number' && event.seq > observation.cursor) break
      if (event.type === 'workspace-root/change') {
        const [change] = await observation.data.readEvents(event.seq, event.seq + 1)
        directory = change?.data?.cwd ?? directory
        remote = !!change?.data?.host
      } else if (event.type === 'turn/start') {
        const turn = outline.get(event.seq)
        current = turn && await sameProject() ? { session_id: sessionId, turn_seq: event.seq, turn_number: turn.turn,
          prompt: turn.prompt ?? '', started_at: new Date(event.time).toISOString(), ended_at: null, status: 'running' } : null
        if (current) tasks.push(current)
      } else if (event.type === 'turn/end' && current) {
        const [end] = await observation.data.readEvents(event.seq, event.seq + 1)
        current.ended_at = new Date(event.time).toISOString()
        current.status = end?.data?.reason?.kind ?? 'completed'
        current = null
      }
    }
    return tasks
  } finally { observation[Symbol.dispose]() }
}

async function completedTurn(ctx, sessionId, event, signal) {
  const observation = await ctx.sessionQuery.observeSession(sessionId, { signal })
  try {
    const turn = observation.projections?.values?.turnOutline?.find(item => item.turn === event.data.turn)
    if (!turn) return null
    const [start] = await observation.data.readEvents(turn.seq, turn.seq + 1)
    if (start?.type !== 'turn/start') return null
    return { session_id: sessionId, turn_seq: turn.seq, turn_number: turn.turn, prompt: (turn.prompt ?? '').slice(0, 1000),
      started_at: new Date(start.time).toISOString(), ended_at: event.data.reason?.kind === 'started' ? null : new Date(event.time).toISOString(), status: event.data.reason?.kind ?? 'completed' }
  } finally { observation[Symbol.dispose]() }
}

// The standalone graph-map UI and MCP engine use the same persistent graph store.
// Bind its HTTP process to an OS-assigned loopback port and own it with the
// Cordis route lifetime; no manual serve command is needed.
export function createGraphBackend(binary) {
  let runningChild, readiness, stopped = false
  function start(root) {
    if (stopped) throw new Error('Graph Map is stopping')
    if (readiness) return readiness
    const child = spawn(binary, ['--project', root, 'serve', '--host', '127.0.0.1', '--port', '0'], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: Object.fromEntries(
        ['HOME', 'PATH', 'XDG_STATE_HOME', 'GRAPH_MAP_STATE', 'GRAPH_MAP_SEMANTIC', 'TMPDIR', 'LANG']
          .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]),
      ),
    })
    runningChild = child
    readiness = new Promise((resolve, reject) => {
      let diagnostic = ''
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('Graph Map did not become ready')) }, 15000)
      function finish(error, address) {
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(address)
      }
      child.stderr.on('data', chunk => {
        diagnostic = (diagnostic + chunk.toString()).slice(-8192)
        const port = diagnostic.match(/graph-map UI listening at http:\/\/127\.0\.0\.1:(\d+)\b/)?.[1]
        if (port) finish(null, `http://127.0.0.1:${port}`)
      })
      child.once('error', error => finish(error))
      child.once('close', code => {
        finish(new Error(`Graph Map exited (${code ?? 'signal'})`))
        if (runningChild === child) { runningChild = undefined; readiness = undefined }
      })
    })
    return readiness
  }
  async function stop() {
    stopped = true
    const child = runningChild
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    await new Promise(resolve => {
      const timeout = setTimeout(() => child.kill('SIGKILL'), 2000)
      child.once('close', () => { clearTimeout(timeout); resolve() })
      child.kill('SIGTERM')
    })
  }
  return { start, stop }
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('Graph Map request too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function graphApiPath(method, path, id) {
  if (method === 'GET' && ['/api/bootstrap', '/api/health', '/api/events/stream'].includes(path)) return true
  const base = `/api/projects/${id}/graph`
  if (!path.startsWith(base)) return false
  const suffix = path.slice(base.length)
  return method === 'GET' ? GRAPH_READ.has(suffix) : method === 'POST' && GRAPH_WRITE.has(suffix)
}

// The native analysis handlers run blocking jobs which cannot be cancelled by
// disconnecting an HTTP client. Keep one upstream job alive until completion,
// share identical requests, and skip queued work that nobody is waiting for.
export function createAnalysisQueue(lifetime, fetchResponse = fetch) {
  const pending = new Map()
  let tail = Promise.resolve()

  return function analyze(url, headers, signal) {
    if (signal.aborted || lifetime.aborted) return Promise.resolve(undefined)
    let task = pending.get(url)
    if (!task) {
      const consumers = new Set()
      const promise = tail.then(async () => {
        try {
          if (lifetime.aborted || !consumers.size) return undefined
          const response = await fetchResponse(url, { headers, signal: lifetime, redirect: 'error' })
          return {
            status: response.status,
            contentType: response.headers.get('content-type') ?? 'application/json',
            body: Buffer.from(await response.arrayBuffer()),
          }
        } finally {
          pending.delete(url)
        }
      })
      task = { consumers, promise }
      pending.set(url, task)
      tail = promise.then(() => {}, () => {})
    }

    return new Promise((resolve, reject) => {
      const consumer = () => {
        finish()
        resolve(undefined)
      }
      function finish() {
        signal.removeEventListener('abort', consumer)
        task.consumers.delete(consumer)
      }
      task.consumers.add(consumer)
      signal.addEventListener('abort', consumer, { once: true })
      task.promise.then(value => { finish(); resolve(value) }, error => { finish(); reject(error) })
    })
  }
}

// Registration is performed by the host using the session's canonical root.
// The standalone UI's project-list API is never forwarded to the browser.
async function projectBootstrap(origin, { root, id }, signal) {
  const response = await fetch(origin + '/api/bootstrap', { signal, redirect: 'error' })
  if (!response.ok) throw new Error('Graph Map bootstrap failed')
  const bootstrap = await response.json()
  let project = bootstrap.projects?.find(item => item.id === id && item.path === root)
  if (!project) {
    const registration = await fetch(origin + '/api/projects', {
      method: 'POST', signal, redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-harness-token': bootstrap.csrf },
      body: JSON.stringify({ path: root + '/.' }),
    })
    if (!registration.ok) throw new Error('Graph Map could not register the session workspace')
    project = await registration.json()
  }
  if (project?.id !== id || project.path !== root) throw new Error('Graph Map registered an unexpected workspace')
  return { csrf: bootstrap.csrf, selected: id, projects: [project] }
}

export function mountGraphView(ctx, { binary, assets }) {
  const backend = createGraphBackend(binary)
  const runtimeTraces = createRuntimeTraceRegistry({
    onCorrelated({ projectId, root, sessionId, turnSeq }) {
      if (lifetime.signal.aborted) return
      publishLive(sessionId, { kind: 'test-trace', turn: turnSeq })
      // A queued OTLP export can arrive after the turn's last checkpoint.
      refreshFinal({ project: { id: projectId, root }, sessionId, turnSeq })
    },
  })
  const telemetryLauncher = createTelemetryLauncher()
  const nativeReview = createNativeReviewers(ctx)
  const reviewTasks=createReviewTaskManager(ctx)
  const codeReview = createCodeReview({ ctx, binary, runtimeTraces, nativeReview,reviewTasks,
    async launchReviewer({ project, sessionId, review, childId, signal }, start) {
      const task = review.task?.session_id === sessionId ? review.task : reviewTasks.anchor(sessionId)
      const owner = task ?? (await conversationTasks(ctx,sessionId,project.root,signal)).at(-1)
      return tree.launchReviewer({project,parentSessionId:sessionId,turnSeq:owner?.turn_seq,childId},start)
    }, async taskFor(project, sessionId, identity, signal) {
    if (!validSessionId(identity?.session_id) || !Number.isSafeInteger(identity?.turn_seq) || identity.turn_seq < 0)
      throw new Error('Invalid task identity.')
    const origin = await backend.start(project.root)
    const { csrf } = await projectBootstrap(origin, project, signal)
    const task = (await projectTasks(origin, project, sessionId, signal)).find(row =>
      row.session_id === identity.session_id && row.turn_seq === identity.turn_seq)
    if (!task || !task.ended_at || task.status === 'stopping') throw new Error('Select a completed task in this project.')
    const data = await loadTaskGraph(origin, project, csrf, task, signal)
    const report = await reportFor(project, sessionId, task.session_id, task.turn_seq, signal, task)
    return { task, report, ...data }
  } })
  const lifetime = new AbortController()
  const analyze = createAnalysisQueue(lifetime.signal)
  const journal = createTrajectoryJournal()
  const pendingObservations = new Set()
  // Scoped, metadata-only signals complement the native dependency SSE. The
  // durable task/action APIs remain authoritative after reconnects.
  const liveSubscribers = new Map(), liveActivity = new Map()
  const activeProjects = new Map(), captures = new Map(), finalizing = new Set(), retained = new Map()
  const tree = createAgentTree(ctx, { journal,
    projectFor: id => ({ turnSeq: liveActivity.get(id)?.seq, project: activeProjects.get(id) }),
    changed: id => publishLive(id, { kind: 'agent-step' }),
    settled: refreshFinal,
  })
  const correlation = createAgentCorrelation(ctx, { runtimeTraces, taskFor(sessionId) {
    const active = liveActivity.get(sessionId)
    if (active?.projectId) return { projectId: active.projectId, turnSeq: active.seq, startedAt: active.startedAt }
  } })
  const refreshes = new Map()
  function refreshFinal({ project, sessionId, turnSeq }) {
    if (lifetime.signal.aborted || liveActivity.get(sessionId)?.seq === turnSeq) return
    const key = [project.id, sessionId, turnSeq].join(':')
    const existing = refreshes.get(key)
    if (existing) { existing.dirty = true; return }
    const job = { dirty: true }
    refreshes.set(key, job)
    const done = (async () => {
      while (job.dirty && !lifetime.signal.aborted) {
        job.dirty = false
        await reportFor(project, sessionId, sessionId, turnSeq, lifetime.signal)
      }
    })().catch(logCheckpoint).finally(() => { refreshes.delete(key); finalizing.delete(done) })
    finalizing.add(done)
  }
  function publishLive(sessionId, event) {
    for (const send of liveSubscribers.get(sessionId) ?? []) { try { send(event) } catch { /* A disconnected browser must never interrupt an agent event. */ } }
  }
  function recordActivity(sessionId, event) {
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      liveActivity.set(sessionId, { turn: data.turn, seq: event.seq, startedAt: event.time, evidence: [], calls: new Map(), latest: null })
      publishLive(sessionId, { kind: 'turn-start', activity: null }); return
    }
    if (event.type === 'turn/end') {
      liveActivity.delete(sessionId)
      publishLive(sessionId, { kind: 'turn-end', activity: null }); return
    }
    if (event.type === 'workspace-root/change') {
      liveActivity.delete(sessionId)
      publishLive(sessionId, { kind: 'workspace-changed' }); return
    }
    if (['step/start', 'assistant/message', 'llm/retry-started', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(event.type)) {
      publishLive(sessionId, { kind: 'agent-step' }); return
    }
    if (event.type !== 'tool/call' && event.type !== 'tool/result') return
    const callId = event.type === 'tool/call' ? data.callId : data.message?.source?.callId
    if (!validCall(callId)) return
    let state = liveActivity.get(sessionId)
    if (!state || state.turn !== data.turn) {
      state = { turn: data.turn, calls: new Map(), latest: null }; liveActivity.set(sessionId, state)
    }
    const readOnly = name => ['read', 'read_image', 'glob', 'grep', 'ls', 'list_files'].includes(name)
    let tool = state.calls.get(callId)?.tool
    if (event.type === 'tool/call') {
      const action = { callId, tool: typeof data.name === 'string' ? data.name : 'Tool', at: new Date(event.time).getTime(), status: 'running', mayMutate: !readOnly(data.name) }
      state.calls.set(callId, action); state.latest = action; tool = action.tool
    } else {
      const action = state.calls.get(callId)
      state.calls.delete(callId)
      state.latest = [...state.calls.values()].at(-1) ?? { callId, tool: action?.tool ?? 'Tool', at: new Date(event.time).getTime(), status: data.message?.isError ? 'failed' : 'completed', mayMutate: !readOnly(action?.tool) }
    }
    publishLive(sessionId, { kind: 'tool', activity: { ...state.latest, runningCount: state.calls.size }, affectsGraph: !readOnly(tool) })
  }
  async function streamLive(sessionId, res, signal) {
    if (signal.aborted) return
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' })
    res.flushHeaders?.()
    let congested = false
    const send = event => {
      if (signal.aborted || res.writableEnded) return
      if (!congested) congested = !res.write(`data: ${JSON.stringify(event)}\n\n`)
      if (event.kind === 'workspace-changed') res.end()
    }
    const drain = () => { const activity = liveActivity.get(sessionId); congested = false; send({ kind: 'resync', activity: activity?.latest ? { ...activity.latest, runningCount: activity.calls.size } : null }) }
    res.on('drain', drain)
    const subscribers = liveSubscribers.get(sessionId) ?? new Set()
    liveSubscribers.set(sessionId, subscribers); subscribers.add(send)
    const state = liveActivity.get(sessionId)
    send({ kind: 'ready', activity: state?.latest ? { ...state.latest, runningCount: state.calls.size } : null })
    const heartbeat = setInterval(() => { if (!congested && !res.writableEnded) congested = !res.write(': keepalive\n\n') }, 15000)
    heartbeat.unref?.()
    try { if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) }
    finally {
      clearInterval(heartbeat); res.off('drain', drain); subscribers.delete(send)
      if (!subscribers.size && liveSubscribers.get(sessionId) === subscribers) liveSubscribers.delete(sessionId)
      if (!res.writableEnded) res.end()
    }
  }
  async function recordedTasks(origin, id, signal) {
    const response = await fetch(`${origin}/api/projects/${id}/graph/task-records`, { signal })
    if (!response.ok) throw new Error(`Task history returned HTTP ${response.status}`)
    return response.json()
  }
  async function projectTasks(origin, project, sessionId, signal) {
    const recorded = await recordedTasks(origin, project.id, signal)
    const turns = await conversationTasks(ctx, sessionId, project.root, signal)
    const tasks = new Map(turns.map(task => [`${task.session_id}:${task.turn_seq}`, { ...task, captured: false }]))
    for (const task of recorded) {
      const key = `${task.session_id}:${task.turn_seq}`
      // The stop checkpoint can precede the terminal outcome or a continuation.
      const current = tasks.get(key)
      tasks.set(key, { ...task, ...(current && { status: current.status, ended_at: current.ended_at }), captured: true })
    }
    return [...tasks.values()].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
  }
  async function taskTrajectory(project, task, signal) {
    await Promise.allSettled([...pendingObservations])
    const observations = await journal.read(project.id, task, Date.now(), signal)
    let actions = [], trajectoryAvailable = true
    try { actions = await readTrajectoryActions(ctx, task, project.root, signal) }
    catch (error) {
      if (signal.aborted || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      trajectoryAvailable = false
    }
    return { actions, observations, trajectoryAvailable }
  }
  async function loadTaskGraph(origin, project, csrf, task, signal) {
    const graph = `${origin}/api/projects/${project.id}/graph`
    const response = await fetch(`${graph}/task-comparison`, { method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-harness-token': csrf }, body: JSON.stringify({ ...task, prompt: '' }) })
    if (!response.ok) throw new Error(`Task comparison returned HTTP ${response.status}`)
    const comparison = await response.json()
    if (!comparison.available || comparison.from_id === comparison.through_id) return { comparison, batches: [] }
    const batches = await loadReplayBatches(async cursor => {
      const query = new URLSearchParams({ after_id: comparison.from_id, through_id: comparison.through_id, limit: 100 })
      if (cursor !== null) query.set('before', cursor)
      const page = await fetch(`${graph}/dependency-history?${query}`, { signal })
      if (!page.ok) throw new Error(`Dependency history returned HTTP ${page.status}`)
      return page.json()
    }, signal)
    return { comparison, batches }
  }

  // The host resolves identity, scope and checkpoints. Neither the browser
  // nor another module supplies prompts, file paths or snapshots for grading.
  async function reportFor(project, sessionId, taskSession, turnSeq, signal, knownTask, finishedTrace) {
    const active = liveActivity.get(taskSession)
    const verified = sessionId === taskSession && active?.seq === turnSeq && (await activeProjects.get(sessionId))?.id === project.id
    let task, graph = {}
    if (verified) {
      task = { session_id: taskSession, turn_number: active.turn, turn_seq: turnSeq,
        started_at: new Date(active.startedAt).toISOString(), status: 'running' }
    } else {
      const origin = await backend.start(project.root)
      const { csrf } = await projectBootstrap(origin, project, signal)
      task = knownTask ?? (await projectTasks(origin, project, sessionId, signal)).find(row => row.session_id === taskSession && row.turn_seq === turnSeq)
      if (!task) return null
      if (task.ended_at) {
        try { graph = await loadTaskGraph(origin, project, csrf, task, signal) }
        catch { signal.throwIfAborted() } // The session trace works even with an unavailable index.
      }
    }
    const trace = finishedTrace?.turnStatus && finishedTrace.startedAt === Date.parse(task.started_at)
      ? finishedTrace : await readAgentSteps(ctx, task, project.root, signal, verified)
    signal.throwIfAborted()
    if (!verified) await Promise.allSettled([...pendingObservations])
    await captures.get(taskKey(taskSession, task.turn_number))
    const records = verified ? active.evidence : await journal.read(project.id, task, Date.now(), signal, { includeOutcomes: true })
    const [capture, prior, execution] = await Promise.all([
      journal.captured(project.id, task), verified ? null : journal.latest(project.id, task),
      tree.read(project, task, signal, trace.steps),
    ])
    signal.throwIfAborted()
    const report = agentReport({ projectId: project.id, task, trace, records, ...graph, tree: execution })
    report.tree = execution
    report.scenarios = evaluateScenarios({ report, comparison: graph.comparison, capture, promptHash: trace.promptHash })
    report.repairScenarios=(capture?.scenarios??[]).filter(scenario=>scenario.promptHash===trace.promptHash)
    if (capture?.error) report.scenarioError = capture.error
    report.scenarioCount = capture?.scenarios?.length ?? 0
    report.quality = solutionQuality(report)
    const exact = new Map()
    for (const link of prior?.exactTraces ?? []) exact.set(link.traceId, { ...link, archived: true })
    for (const link of runtimeTraces.exact(project.id, report)) exact.set(link.traceId, link)
    report.exactTraces = [...exact.values()]
    report.relatedTraces = runtimeTraces.related(project.id, report).filter(link => !exact.has(link.traceId))
    if (report.endedAt != null && !report.running && task.status !== 'stopping' && !execution.running) {
      report.snapshot = await journal.snapshot(project.id, task, snapshotOf(report, graph.comparison))
      report.history = await journal.history(project.id, task)
    }
    report.aggregate = aggregateScenarios(await journal.comparable(project.id, report.scenarios))
    return report
  }
  // The trusted plugin supplies a bounded fact. The task identity, timestamp
  // and project always come from the live host, including for policy hooks.
  function recordSignal({ sessionId, callId, root, signal, codexEndedAt }, fromHook = true) {
    const active = liveActivity.get(sessionId), fact = normalizeSignal(signal)
    if (!fact || !Number.isSafeInteger(active?.seq) || !validCall(callId) ||
        fromHook && (!active.calls.has(callId) || typeof root !== 'string') || lifetime.signal.aborted) return false
    const at = Number.isSafeInteger(codexEndedAt) ? codexEndedAt : Date.now()
    const entry = { kind: 'signal', sessionId, turnSeq: active.seq, callId, at, signal: fact }
    const pending = Promise.resolve(activeProjects.get(sessionId)).then(async project => {
      if (!project?.root || fromHook && project.root !== root) return
      active.evidence.push(entry)
      await journal.append(project.id, entry)
      publishLive(sessionId, { kind: 'agent-step' })
    }).catch(() => { if (!lifetime.signal.aborted) ctx.logger.warn('Graph Map could not save a module observation.') })
    pendingObservations.add(pending)
    void pending.finally(() => pendingObservations.delete(pending))
    return true
  }
  ctx.provide?.('aiInfraGraphMap', {
    recordSignal: data => recordSignal(data),
    async report({ projectId, sessionId, turnSeq }, signal = lifetime.signal) {
      if (!validSessionId(sessionId) || !Number.isSafeInteger(turnSeq) || turnSeq < 0) return null
      const control = AbortSignal.any([signal, lifetime.signal])
      const project = await sessionProject(ctx, sessionId, assets, control)
      if (!project.root || projectId !== project.id) return null
      return reportFor(project, sessionId, sessionId, turnSeq, control)
    },
  })

  async function replayFocus(project, sessionId, callId, signal) {
    const call = await locateTrajectoryCall(ctx, sessionId, callId, signal)
    if (call?.mayMutate === false) return { matched: false }
    const origin = await backend.start(project.root)
    const { csrf } = await projectBootstrap(origin, project, signal)
    const tasks = await projectTasks(origin, project, sessionId, signal)
    if (!tasks.length) return { matched: false }
    const direct = call && tasks.find(task => task.session_id === sessionId &&
      (call.turnSeq === undefined ? task.turn_number === call.turnNumber : task.turn_seq === call.turnSeq))
    // Nested calls can have observations without a top-level tool/call event.
    // Use the journal's exact identity, then inspect only tasks spanning it.
    await Promise.allSettled([...pendingObservations])
    const oldest = tasks.at(-1).started_at
    const observed = (await journal.read(project.id, { started_at: oldest }, Date.now(), signal))
      .filter(entry => entry.sessionId === sessionId && (entry.callId === callId || entry.rootCallId === callId))
    const ownTask = task => task.session_id === sessionId
    const candidates = tasks.filter(task => task !== direct && observed.some(entry =>
      entry.at >= Date.parse(task.started_at) && entry.at <= (Date.parse(task.ended_at) || Date.now())))
      .sort((a, b) => Number(ownTask(b)) - Number(ownTask(a)))
    if (direct && (call.mayMutate || observed.length)) candidates.unshift(direct)
    for (const task of candidates) {
      signal.throwIfAborted()
      const { batches } = await loadTaskGraph(origin, project, csrf, task, signal)
      if (!batches.length) continue
      const trajectory = await taskTrajectory(project, task, signal)
      const matches = findTrajectorySteps(batches, associateTrajectory(batches, trajectory, task), sessionId, callId)
      if (matches.length) return { matched: true, projectId: project.id, sessionId, callId,
        taskSessionId: task.session_id, turnSeq: task.turn_seq, batchId: preferredTrajectoryStep(matches).batchId, matches }
    }
    return { matched: false }
  }
  const dispose = ctx.webServer.register({ kind: 'prefix', path: GRAPH_ROUTE, auth: 'required', handler: async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') return reply(res, 403, 'Graph Map is available to the Harness owner.')
    const url = new URL(req.url, 'http://localhost')
    const route = /^\/sessions\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(?:(replay-focus|replay)|projects\/([a-f0-9]{16})(\/.*))?$/.exec(url.pathname.slice(GRAPH_ROUTE.length))
    if (!route) return reply(res, 404, 'Graph Map route unavailable')
    const [, sessionId, focusRoute, requestedId, path] = route
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, lifetime.signal])
    res.once('close', () => controller.abort())
    try {
      const project = await sessionProject(ctx, sessionId, assets, signal, path?.endsWith('/graph/task'))
      if (signal.aborted) return
      if (!project.root) return reply(res, project.status, project.message)
      const { id, root } = project
      if (focusRoute === 'replay-focus') {
        if (req.method !== 'GET') return reply(res, 405, 'Method not allowed')
        const callId = url.searchParams.get('call_id')
        if (!validCall(callId)) return reply(res, 400, 'Invalid tool call identity.')
        const focus = await replayFocus(project, sessionId, callId, signal)
        if (!signal.aborted) return replyJson(res, 200, focus)
        return
      }
      if (!requestedId) {
        if (!['GET', 'HEAD'].includes(req.method)) return reply(res, 405, 'Method not allowed')
        // A project-scoped URL keeps the iframe's requests and event stream
        // bound to this exact workspace if the session later changes projects.
        res.writeHead(302, { location: `${GRAPH_ROUTE}/sessions/${sessionId}/projects/${id}/${focusRoute === 'replay' ? 'replay.html' : ''}`, 'cache-control': 'no-store' })
        return res.end()
      }
      if (requestedId !== id) return reply(res, 409, 'The conversation’s project changed. Reopen Graph Map to show the current project.')
      const asset = ASSETS.get(path)
      if (asset) {
        if (!['GET', 'HEAD'].includes(req.method)) return reply(res, 405, 'Method not allowed')
        const contents = await readFile(join(assets, asset[0]))
        res.writeHead(200, { 'content-type': asset[1], 'content-security-policy': CSP, 'x-frame-options': 'SAMEORIGIN', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' })
        return res.end(req.method === 'HEAD' ? undefined : contents)
      }
      if (!graphApiPath(req.method, path, id)) return reply(res, 404, 'Graph Map route unavailable for this project')
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/task`) return replyJson(res, 200, project.task)
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/live-events`) { await streamLive(sessionId, res, signal); return }
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/agent-snapshot`) {
        const owner = url.searchParams.get('session_id'), seq = url.searchParams.get('turn_seq'), digest = url.searchParams.get('digest')
        if (!validSessionId(owner) || !/^\d+$/.test(seq) || !/^[0-9a-f]{64}$/.test(digest)) return reply(res, 400, 'Invalid snapshot identity.')
        const tasks = await projectTasks(await backend.start(root), project, sessionId, signal)
        const task = tasks.find(row => row.session_id === owner && row.turn_seq === Number(seq))
        const saved = task && await journal.history(id, task, digest)
        return saved ? replyJson(res, 200, saved) : reply(res, 404, 'Snapshot unavailable.')
      }
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/agent-report`) {
        const owner = url.searchParams.get('session_id'), seq = url.searchParams.get('turn_seq')
        if (!validSessionId(owner) || !/^\d+$/.test(seq) || !Number.isSafeInteger(Number(seq))) return reply(res, 400, 'Invalid task identity.')
        const result = await reportFor(project, sessionId, owner, Number(seq), signal)
        if (!signal.aborted) return result ? replyJson(res, 200, result) : reply(res, 404, 'Task is unavailable in this project.')
        return
      }
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/code`) {
        const result = await queryCodeIndex({ id, root }, url.searchParams, signal)
        if (!signal.aborted) return replyJson(res, 200, result)
        return
      }
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/runtime-traces`) {
        const traceId = url.searchParams.get('trace_id')
        const result = traceId ? await runtimeTraces.flow(id, traceId) : runtimeTraces.status(id)
        const testCommand = ctx.get?.('graphTestCommand')
        if (!traceId && testCommand) result.agentTestCommand = testCommand
        if (!signal.aborted) return replyJson(res, 200, result)
        return
      }
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/runtime-setup`) {
        const result = await telemetryLauncher.status(id, root)
        if (!signal.aborted) return replyJson(res, 200, result)
        return
      }
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/source`) {
        const source = await readProjectSource(root, url.searchParams.get('path'), url.searchParams.get('line'))
        if (signal.aborted) return
        return source ? replyJson(res, 200, source) : reply(res, 404, 'Source file is unavailable in this project.')
      }
      const origin = await backend.start(root)
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/tasks`) {
        await projectBootstrap(origin, project, signal)
        return replyJson(res, 200, await projectTasks(origin, project, sessionId, signal))
      }
      if (req.method === 'GET' && path === `/api/projects/${id}/graph/task-actions`) {
        const taskSession = url.searchParams.get('session_id'), turn = Number(url.searchParams.get('turn_seq'))
        if (!validSessionId(taskSession) || !url.searchParams.has('turn_seq') || !Number.isSafeInteger(turn) || turn < 0) return reply(res, 400, 'Invalid task identity.')
        await projectBootstrap(origin, project, signal)
        const recorded = await recordedTasks(origin, id, signal)
        const task = recorded.find(row => row.session_id === taskSession && row.turn_seq === turn)
          ?? (taskSession === sessionId ? (await conversationTasks(ctx, sessionId, root, signal)).find(row => row.turn_seq === turn) : undefined)
        if (!task) return reply(res, 404, 'Task is unavailable in this project.')
        const trajectory = await taskTrajectory(project, task, signal)
        if (!signal.aborted) return replyJson(res, 200, trajectory)
        return
      }
      if (path === '/api/bootstrap') {
        const bootstrap = await projectBootstrap(origin, project, signal)
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        return res.end(JSON.stringify(bootstrap))
      }
      if (path === '/api/events/stream') url.searchParams.set('project_id', id)
      const headers = { accept: req.headers.accept ?? 'application/json' }
      if (req.headers['last-event-id']) headers['last-event-id'] = req.headers['last-event-id']
      let body
      if (req.method === 'POST') {
        const token = req.headers['x-harness-token']
        if (typeof token !== 'string' || !token) return reply(res, 403, 'Missing Graph Map token')
        headers['x-harness-token'] = token
        headers['content-type'] = 'application/json'
        body = await readBody(req)
      }
      if (req.method === 'POST' && path === `/api/projects/${id}/graph/review`) {
        const { csrf } = await projectBootstrap(origin, project, signal)
        if (headers['x-harness-token'] !== csrf) return reply(res, 403, 'Invalid Graph Map token')
        try {
          const result = await codeReview.handle(project, sessionId, JSON.parse(body.toString()), signal)
          if (!signal.aborted) return replyJson(res, 200, result)
        } catch (error) {
          if (!signal.aborted) return reply(res, 400, String(error.message).slice(0, 400))
        }
        return
      }
      if (req.method === 'POST' && path === `/api/projects/${id}/graph/agent-prune`) {
        const { csrf } = await projectBootstrap(origin, project, signal)
        if (headers['x-harness-token'] !== csrf) return reply(res, 403, 'Invalid Graph Map token')
        let selection
        try { selection = JSON.parse(body.toString()) } catch { return reply(res, 400, 'Invalid cleanup request.') }
        if (selection?.projectId !== id || ![7, 30, 90, 365].includes(selection.days)) return reply(res, 400, 'Invalid retention period.')
        return replyJson(res, 200, await prune(id, selection.days))
      }
      if (req.method === 'POST' && path === `/api/projects/${id}/graph/agent-review`) {
        const { csrf } = await projectBootstrap(origin, project, signal)
        if (headers['x-harness-token'] !== csrf) return reply(res, 403, 'Invalid Graph Map token')
        let selection
        try { selection = JSON.parse(body.toString()) } catch { return reply(res, 400, 'Invalid task review.') }
        const { session_id, turn_seq, verdict, stepId } = selection ?? {}
        if (!validSessionId(session_id) || !Number.isSafeInteger(turn_seq) || turn_seq < 0 ||
            !['accepted', 'needs-work', 'unrated'].includes(verdict)) return reply(res, 400, 'Invalid task review.')
        const task = (await projectTasks(origin, project, sessionId, signal)).find(row => row.session_id === session_id && row.turn_seq === turn_seq)
        if (!task) return reply(res, 404, 'Task is unavailable in this project.')
        if (!task.ended_at || task.status === 'stopping') return reply(res, 409, 'Wait for the task to finish.')
        if (stepId !== undefined) {
          const trace = await readAgentSteps(ctx, task, root, signal)
          if (!trace.steps.some(step => step.id === stepId)) return reply(res, 400, 'Invalid review step.')
        }
        signal.throwIfAborted()
        await journal.recordReview(id, task, verdict, verdict === 'unrated' ? undefined : stepId)
        return replyJson(res, 200, { saved: true })
      }
      if (req.method === 'POST' && path === `/api/projects/${id}/graph/runtime-traces`) {
        const bootstrap = await projectBootstrap(origin, project, signal)
        if (headers['x-harness-token'] !== bootstrap.csrf) return reply(res, 403, 'Invalid Graph Map token')
        const selection = JSON.parse(body.toString())
        if (!['start', 'stop'].includes(selection.action)) return reply(res, 400, 'Unknown trace capture action')
        try {
          let result
          if (selection.action === 'start') {
            const setup = await telemetryLauncher.status(id, root, true)
            result = await runtimeTraces.start(id, root, { fields: selection.fields, origin: selection.origin, origins: setup.origins })
            result.setup = await telemetryLauncher.prepare(id, root, result.connection)
          } else {
            result = await runtimeTraces.stop(id)
            telemetryLauncher.stopCapture(id)
          }
          if (!signal.aborted) return replyJson(res, 200, result)
          return
        } catch (error) {
          if (!signal.aborted) return reply(res, 400, error.message)
          return
        }
      }
      if (req.method === 'POST' && path === `/api/projects/${id}/graph/runtime-setup`) {
        const bootstrap = await projectBootstrap(origin, project, signal)
        if (headers['x-harness-token'] !== bootstrap.csrf) return reply(res, 403, 'Invalid Graph Map token')
        const selection = JSON.parse(body.toString())
        try {
          let result
          if (selection.action === 'refresh') result = await telemetryLauncher.status(id, root, true)
          else if (selection.action === 'launch') result = await telemetryLauncher.launch(id, root, selection.service)
          else if (selection.action === 'stop') result = await telemetryLauncher.stop(id, selection.service)
          else return reply(res, 400, 'Unknown instrumentation action')
          if (!signal.aborted) return replyJson(res, 200, result)
          return
        } catch (error) {
          if (!signal.aborted) return reply(res, 400, error.message)
          return
        }
      }
      if (req.method === 'POST' && path === `/api/projects/${id}/graph/analyze`) {
        const bootstrap = await projectBootstrap(origin, project, signal)
        if (headers['x-harness-token'] !== bootstrap.csrf) return reply(res, 403, 'Invalid Graph Map token')
        const selection = JSON.parse(body.toString())
        const query = new URLSearchParams({ scope: typeof selection.scope === 'string' ? selection.scope : '', patterns: '1' })
        if (typeof selection.target === 'string' && selection.target) query.set('target', selection.target)
        for (const key of ['notests', 'certain']) if (selection[key] === true) query.set(key, '1')
        const response = await fetch(`${origin}/api/projects/${id}/graph/map?${query}`, { signal, redirect: 'error' })
        if (!response.ok) return reply(res, response.status, 'Architecture graph is unavailable.')
        const view = await response.json()
        if (!Array.isArray(view.nodes)) return reply(res, 409, 'Wait for the graph index to become ready.')
        const result = await explainWithModel(ctx, project, architectureEvidence(view), {
          task: 'architecture', target: query.get('target'), languageHeader: req.headers['accept-language'], sessionId, signal,
        })
        if (!signal.aborted) return replyJson(res, 200, result)
        return
      }
      if (req.method === 'GET' && [`/api/projects/${id}/graph/changes`, `/api/projects/${id}/graph/file-impact`].includes(path)) {
        const analysisUrl = new URL(origin + path + url.search)
        analysisUrl.searchParams.sort()
        const result = await analyze(analysisUrl.href, headers, signal)
        if (signal.aborted || !result) return
        res.writeHead(result.status, { 'content-type': result.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        return res.end(result.body)
      }
      const upstream = await fetch(origin + path + url.search, { method: req.method, headers, body, signal, redirect: 'error' })
      if (req.method === 'POST' && path === `/api/projects/${id}/graph/explain` && upstream.ok) {
        const native = await upstream.json()
        const selection = JSON.parse(body.toString())
        const target = selection.context?.target
        const result = await explainWithModel(ctx, project, native, {
          target, task: selection.task === 'refactor' ? 'refactor' : 'explain', languageHeader: req.headers['accept-language'], sessionId, signal,
        })
        if (signal.aborted) return
        return replyJson(res, 200, result)
      }
      const responseHeaders = { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
      res.writeHead(upstream.status, responseHeaders)
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res, { signal })
      else res.end()
    } catch (error) {
      if (signal.aborted) return
      ctx.logger.warn('Graph Map request failed:', error.message)
      if (!res.headersSent) reply(res, 502, 'Graph Map could not complete the request. Reopen the tab to retry.')
      else res.destroy()
    }
  } })
  // Keep the native watcher alive for tasks started from Chat, even when
  // the Graph Map iframe has not been opened since Harness restarted.
  const stopWatchingTasks = ctx.on?.('agent/status', ({ agent, status }) => {
    if (status !== 'running' || lifetime.signal.aborted) return
    void (async () => {
      const project = await sessionProject(ctx, agent.id, assets, lifetime.signal)
      if (!project.root || lifetime.signal.aborted) return
      const origin = await backend.start(project.root)
      await projectBootstrap(origin, project, lifetime.signal)
    })().catch(error => {
      if (!lifetime.signal.aborted) ctx.logger.warn('Graph Map task watcher:', error.message)
    })
  }, { global: true })
  // Harness awaits the turn-stopping hook before entering another turn.
  // Capture there, then use turn/end to finalize the saved task metadata.
  async function prune(id, days) {
    const before = Date.now() - days * 86400000
    const removed = await journal.prune(id, before)
    return { ...removed, runs: await tree.prune(id, before) }
  }
  const checkpoints = new Map()
  const taskProjects = new Map()
  const startedTasks = new Set()
  const taskKey = (sessionId, turn) => `${sessionId}:${turn}`
  async function captureTask(sessionId, event, signal) {
    const project = await (taskProjects.get(taskKey(sessionId, event.data.turn)) ?? sessionProject(ctx, sessionId, assets, signal))
    if (!project?.root || signal.aborted) return
    const task = await completedTurn(ctx, sessionId, event, signal)
    if (!task) return
    const previous = checkpoints.get(project.id) ?? Promise.resolve()
    const checkpoint = previous.catch(() => {}).then(async () => {
      const origin = await backend.start(project.root)
      const bootstrap = await projectBootstrap(origin, project, signal)
      for (let attempt = 0; attempt < 5 && !signal.aborted; attempt++) {
        const response = await fetch(`${origin}/api/projects/${project.id}/graph/task-capture`, {
          method: 'POST', signal,
          headers: { 'content-type': 'application/json', 'x-harness-token': bootstrap.csrf }, body: JSON.stringify(task),
        })
        if (response.ok) { await response.json(); publishLive(sessionId, { kind: 'checkpoint', turn: task.turn_seq, status: task.status }); return }
        if (response.status !== 503 || attempt === 4) throw new Error(`Task checkpoint returned HTTP ${response.status}`)
        await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)))
      }
    })
    checkpoints.set(project.id, checkpoint)
    try { await checkpoint } finally { if (checkpoints.get(project.id) === checkpoint) checkpoints.delete(project.id) }
    return { project, task }
  }
  function logCheckpoint(error) { if (!lifetime.signal.aborted) ctx.logger.warn('Graph Map task checkpoint:', error.message) }
  const stopTaskStarting = ctx.on?.('agent/pre-step', async ({ agent, turn, signal }, next) => {
    const decision = await next()
    if (nativeReview.isReviewer(agent.session)||reviewTasks.isTask(agent.session)) return decision
    const key = taskKey(agent.id, turn)
    if (decision.kind !== 'enter' || startedTasks.has(key)) return decision
    startedTasks.add(key)
    const control = AbortSignal.any([lifetime.signal, signal].filter(Boolean))
    try {
      await Promise.all([captures.get(key), captureTask(agent.id, { time: Date.now(), data: { turn, reason: { kind: 'started' } } }, control),
        Promise.resolve(taskProjects.get(key)).then(project => codeReview.beginTask(project, agent.id, turn, control))])
    } catch (error) { if (!control.aborted) logCheckpoint(error) }
    return decision
  }, { global: true })
  const stopTaskStopping = ctx.on?.('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (nativeReview.isReviewer(agent.session)||reviewTasks.isTask(agent.session)) return
    const control = AbortSignal.any([lifetime.signal, signal].filter(Boolean))
    try {
      await Promise.all([captureTask(agent.id, { time: Date.now(), data: { turn, reason: { kind: 'stopping' } } }, control),
        Promise.resolve(taskProjects.get(taskKey(agent.id, turn))).then(project => codeReview.checkpointTask(project, agent.id, turn, control))])
    } catch (error) { if (!control.aborted) logCheckpoint(error) }
  }, { global: true })
  const stopTaskCapture = ctx.on?.('session/event', (session, event) => {
    if (lifetime.signal.aborted) return
    // Pin the terminal cursor now. On immediate profile shutdown the session
    // service can disappear before the graph checkpoint's HTTP round trip.
    const ending = event.type === 'turn/end' && liveActivity.get(session.id)
    const trace = ending?.root && ending.turn === event.data.turn && Number.isSafeInteger(ending.seq)
      ? readAgentSteps(ctx, { session_id: session.id, turn_seq: ending.seq, turn_number: ending.turn },
        ending.root, lifetime.signal, true).catch(() => undefined) : undefined
    recordActivity(session.id, event)
    if (event.type === 'turn/start') {
      const project = sessionProject(ctx, session.id, assets, lifetime.signal).catch(error => { logCheckpoint(error); return null })
      taskProjects.set(taskKey(session.id, event.data.turn), project)
      activeProjects.set(session.id, project)
      tree.observe(session.id, event)
      if (nativeReview.isReviewer(session)||reviewTasks.isTask(session)) {
        const active=liveActivity.get(session.id)
        void project.then(resolved=>{if(active&&resolved?.root){active.projectId=resolved.id;active.root=resolved.root}})
        taskProjects.delete(taskKey(session.id,event.data.turn));return
      }
      const active = liveActivity.get(session.id), key = taskKey(session.id, event.data.turn)
      const task = { session_id: session.id, turn_seq: event.seq, started_at: new Date(event.time).toISOString() }
      captures.set(key, project.then(async resolved => {
        if (!resolved?.root || !Number.isSafeInteger(event.seq)) return
        active.projectId = resolved.id
        active.root = resolved.root
        const capture = await captureScenarios(resolved.root)
        await journal.capture(resolved.id, task, capture)
        const days = Number(process.env.GRAPH_MAP_AGENT_RETENTION_DAYS)
        if (Number.isSafeInteger(days) && days > 0 && days <= 3650 && (retained.get(resolved.id) ?? 0) < Date.now() - 86400000) {
          retained.set(resolved.id, Date.now())
          await prune(resolved.id, days)
        }
      }).catch(logCheckpoint))
      return
    }
    tree.observe(session.id, event)
    if (event.type === 'workspace-root/change') { activeProjects.delete(session.id); return }
    if (event.type !== 'turn/end') return
    activeProjects.delete(session.id)
    if (nativeReview.isReviewer(session)||reviewTasks.isTask(session)) return
    // Also covers aborted or failed turns that skipped turn-stopping.
    const key = taskKey(session.id, event.data.turn)
    const done = captureTask(session.id, event, lifetime.signal).then(async captured => {
      if (!captured || lifetime.signal.aborted) return
      const report = await reportFor(captured.project, session.id, session.id, captured.task.turn_seq, lifetime.signal, captured.task, await trace)
      await codeReview.finishTask(captured.project, captured.task, report, lifetime.signal)
    }).catch(logCheckpoint).finally(() => {
      taskProjects.delete(key); startedTasks.delete(key); captures.delete(key); finalizing.delete(done)
    })
    finalizing.add(done)
  }, { global: true })
  const stopOutcomes = ctx.on?.('tools/result', (exec, result) => {
    const sessionId = exec.agent?.id, active = liveActivity.get(sessionId)
    if (!active || !Number.isSafeInteger(active.seq) || !validCall(exec.callId) || lifetime.signal.aborted) return
    for (const signal of moduleSignals(exec, result)) recordSignal({ sessionId, callId: exec.callId, signal }, false)
    const outcome = toolOutcome(exec, result)
    if (!outcome) return
    // Codex records the end of the call before delivering its hook. Keep the
    // outcome inside that step's recorded time interval for evaluation.
    const at = Number.isSafeInteger(exec.codexEndedAt) ? exec.codexEndedAt : Date.now()
    const callId = exec.callId, turnSeq = active.seq
    const pending = Promise.resolve(activeProjects.get(sessionId)).then(async project => {
      if (!project?.root || !await inWorkspace(project.root, outcome)) return
      correlation.finish({ projectId: project.id, sessionId, turnSeq, startedAt: active.startedAt, callId, at, outcome })
      const { exitCode, testRunner, status } = outcome
      active.evidence.push({ kind: 'outcome', sessionId, turnSeq, callId, at, exitCode, testRunner, status })
      publishLive(sessionId, { kind: 'agent-step' })
      await journal.recordOutcome(project.id, sessionId, turnSeq, callId, at, outcome)
    }).catch(() => { if (!lifetime.signal.aborted) ctx.logger.warn('Graph Map could not save a tool outcome.') })
    pendingObservations.add(pending)
    void pending.finally(() => pendingObservations.delete(pending))
  }, { global: true })
  const stopTrajectory = ctx.on?.('fs/observed', (target, _observation, actor) => {
    if (lifetime.signal.aborted || actor?.host || !validSessionId(actor?.agent?.id) || !['write', 'edit', 'apply_patch'].includes(actor.name)) return
    // Observers run on the file tool's success path. Capture the timestamp
    // synchronously; do project resolution and persistence off that path.
    const at = Date.now(), sessionId = actor.agent.id
    let absolute
    try { absolute = ctx.get?.('fs')?.processPath(target) ?? String(target.targetKey) }
    catch { absolute = target.displayPath }
    if (!isAbsolute(absolute ?? '')) absolute = target.displayPath
    if (!isAbsolute(absolute ?? '')) return
    const activeProject = activeProjects.get(sessionId), active = liveActivity.get(sessionId)
    const pending = Promise.resolve().then(async () => {
      const project = await (activeProject ?? sessionProject(ctx, sessionId, assets, lifetime.signal))
      if (project?.root) {
        const entry = await journal.recordMutation(project, actor, absolute, at)
        if (entry) active?.evidence?.push(entry)
        publishLive(sessionId, { kind: 'mutation' })
      }
    }).catch(error => { if (!lifetime.signal.aborted) ctx.logger.warn('Graph Map trajectory journal:', error.message) })
    pendingObservations.add(pending)
    void pending.finally(() => pendingObservations.delete(pending))
  }, { global: true })
  ctx.effect(() => async () => {
    stopOutcomes?.()
    correlation.dispose()
    stopTrajectory?.()
    stopWatchingTasks?.()
    stopTaskStarting?.()
    stopTaskStopping?.()
    stopTaskCapture?.()
    // A profile may shut down immediately after turn/end. Give its queued
    // checkpoint a chance to persist before cancelling network operations.
    const grace = setTimeout(() => lifetime.abort(), 5000)
    await Promise.allSettled([...pendingObservations, ...captures.values(), ...finalizing])
    clearTimeout(grace)
    lifetime.abort()
    await Promise.allSettled([...finalizing])
    await nativeReview.dispose()
    await tree.dispose()
    await journal.dispose()
    liveActivity.clear(); liveSubscribers.clear()
    dispose()
    await telemetryLauncher.dispose()
    await codeReview.dispose()
    await runtimeTraces.dispose()
    await backend.stop()
  }, 'Graph Map view')
}
