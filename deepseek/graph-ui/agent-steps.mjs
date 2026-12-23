import { scenarioPromptHash } from './agent-scenarios.mjs'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { projectPath, resultFiles, validCall, validSessionId } from './trajectory.mjs'

const page = 128
const unavailable = () => ({ available: false, partial: true, steps: [] })
const count = n => Number.isSafeInteger(n) && n >= 0
const label = (name, fallback) => typeof name === 'string' && /^[a-z0-9_][a-z0-9._:/-]{0,255}$/i.test(name) ? name : fallback
const cancelled = new Set(['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'APPROVAL_CANCELLED'])
const denied = new Set(['APPROVAL_REJECTED', 'APPROVAL_UNAVAILABLE', 'HOOK_DENIED', 'HOOK_BLOCKED', 'TOOL_DENIED'])

// Use the last host selection *at the turn*, never today's workingDirectory.
// The observation owns a contiguous log. Bounded slices avoid a second full
// sessionQuery.listEvents() surface fold and never advance past its cursor.
async function localTurn(observation, seq, root, signal) {
  let directory = observation.header.cwd
  for (let end = seq; end > 0; end -= page) {
    const events = await observation.data.readEvents(Math.max(0, end - page), end)
    signal.throwIfAborted()
    const change = events.findLast(event => event.type === 'workspace-root/change')
    if (!change) continue
    if (change.data?.host) return false
    directory = change.data?.cwd
    break
  }
  return directory === root || (typeof directory === 'string' && isAbsolute(directory)
    && await realpath(directory).catch(() => undefined) === root)
}

function settleTool(root, { row, args }, data) {
  const code = data.error?.code
  // A crash repair creates an artificial result at the last known event time.
  if (code === 'TOOL_OUTCOME_UNKNOWN' || code === 'TOOL_NOT_STARTED') {
    row.status = 'unknown'
    row.endedAt = null
    return
  }
  const meta = data.meta ?? data.message?.meta
  if (['bash', 'bash_persistent', 'pwsh', 'pwsh_persistent'].includes(row.name) && Number.isSafeInteger(meta?.exitCode)) {
    row.exitCode = meta.exitCode
  }
  // isError describes dispatch. In particular a successful shell dispatch
  // alone never attests to a command's exit code. Don't parse stdout.
  if (cancelled.has(code) || data.error?.name === 'AbortError') row.status = 'cancelled'
  else if (denied.has(code)) row.status = 'denied'
  else if (data.error || data.message?.isError || data.isError || row.exitCode) row.status = 'error'
  else row.status = 'ok'
  if (row.status !== 'ok') return
  if (['write', 'edit', 'apply_patch'].includes(row.name)) {
    const call = { name: row.name, cwd: root, arguments: typeof args === 'string' ? args : JSON.stringify(args) }
    row.diffs = resultFiles(root, call, data)
    row.files = row.diffs.map(file => file.path)
  } else if (row.name === 'read' || row.name === 'read_image') {
    const path = projectPath(root, meta?.path)
    if (path) row.files = [path]
  }
}

// A row is a duration anchored at a durable seq. Model time uses the same
// step/start → assistant/message boundaries as Harness sessionStats. parentId
// links the requesting model or enclosing programmatic call, not elapsed time.
async function projectTurn(observation, task, root, signal) {
  const steps = [], pending = new Map()
  const trace = { available: true, partial: false, steps, endedAt: null }
  let model, attemptAt, step, truncated = false, userMessageSeen = false
  function start(event, kind, name) {
    const row = { id: kind + ':' + event.seq, seq: event.seq, kind, name, startedAt: event.time, endedAt: null, status: 'running' }
    steps.push(row)
    return row
  }
  function finish(row, time) {
    if (count(time) && time >= row.startedAt) row.endedAt = time
    else trace.partial = true
  }
  outer: for (let from = task.turn_seq; from <= observation.cursor; from += page) {
    const events = await observation.data.readEvents(from, Math.min(from + page, observation.cursor + 1))
    signal.throwIfAborted()
    for (const event of events) {
      const { type, data, time } = event
      if (event.seq === task.turn_seq) {
        if (type !== 'turn/start' || data?.turn !== task.turn_number || !count(time)) return unavailable()
        trace.startedAt = time
        continue
      }
      if (type === 'turn/start' || type === 'workspace-root/change') {
        truncated = true
        break outer
      }
      if (data?.turn !== undefined && data.turn !== task.turn_number) continue
      if (type === 'turn/end') {
        trace.turnStatus = label(data?.reason?.kind, 'unknown')
        finish(trace, time)
        if (['interrupted', 'forked'].includes(trace.turnStatus)) trace.partial = true
        break outer
      }
      if (!data || !count(time)) { trace.partial = true; continue }
      if (type === 'user/message' && data.source?.kind === 'user' && !userMessageSeen) {
        userMessageSeen = true
        // Codex captures only a digest of the prompt in the local hook journal.
        trace.promptHash = scenarioPromptHash(data.content) ??
          (/^[a-f0-9]{64}$/.test(data.codexPromptHash) ? data.codexPromptHash : undefined)
      }
      if (type === 'step/start') {
        model = start(event, 'model', 'model')
        step = data.step
        if (count(step)) model.modelStep = step
        attemptAt = undefined
      } else if (type === 'request/context' && model?.status === 'running') {
        model.name = label(data.model, 'model')
      } else if (type === 'assistant/message' || type === 'assistant/attempt' || type === 'llm/retry-started') {
        if (model?.status !== 'running' || step !== data.step) { trace.partial = true; continue }
        if (type === 'assistant/attempt') { attemptAt = time; continue }
        if (type === 'llm/retry-started') {
          model.retryCount = (model.retryCount ?? 0) + 1
          attemptAt = undefined
          continue
        }
        model.name = label(data.message?.source?.model, model.name)
        model.status = data.interrupted ? 'cancelled' : 'ok'
        finish(model, time)
        for (const key of ['inputTokens', 'outputTokens']) if (count(data.usage?.[key])) model[key] = data.usage[key]
      } else if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
        const nested = type === 'tool/ptc-dispatch-start'
        const id = nested ? data.subCallId : data.callId
        if (!validCall(id) || pending.has(id)) { trace.partial = true; continue }
        const parent = nested ? pending.get(data.parentCallId)?.row : step === data.step ? model : null
        const kind = ['subagent', 'subagent_fork', 'delegate'].includes(data.name) ? 'subagent' : 'tool'
        const row = start(event, kind, label(data.name, 'tool'))
        row.callId = id
        if (parent) row.parentId = parent.id
        else trace.partial = true
        pending.set(id, { row, args: data.arguments, step: data.step })
      } else if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
        const id = type === 'tool/result' ? data.message?.source?.callId : data.subCallId
        const call = pending.get(id)
        if (!call || call.step !== data.step) { trace.partial = true; continue }
        pending.delete(id)
        finish(call.row, time)
        settleTool(root, call, data)
        if (call.row.status === 'unknown') trace.partial = true
      }
    }
  }
  if (trace.startedAt === undefined) return unavailable()
  if (trace.turnStatus || truncated || task.ended_at) {
    if (!trace.turnStatus) trace.partial = true
    for (const row of steps) {
      if (row.status !== 'running') continue
      if (row === model && ['aborted', 'error'].includes(trace.turnStatus)) {
        row.status = trace.turnStatus === 'aborted' ? 'cancelled' : 'error'
        finish(row, attemptAt)
      } else {
        row.status = 'unknown'
        trace.partial = true
      }
    }
  }
  return trace
}

// Only these projected facts leave the host. Arguments, message and stream
// contents, result bodies, error details and absolute paths stay in Harness.
// The host can skip the historical lookup only for a workspace it already
// verified at this session's exact turn/start. Still stop at any later change.
export async function readAgentSteps(ctx, task, root, signal, workspaceVerified = false) {
  signal.throwIfAborted()
  if (!validSessionId(task.session_id) || !count(task.turn_seq) || !count(task.turn_number)
    || !ctx.sessionQuery?.observeSession) return unavailable()
  let observation
  try {
    observation = await ctx.sessionQuery.observeSession(task.session_id, { signal, projectionMode: 'none' })
    signal.throwIfAborted()
    // Fork seeds replay the parent's prefix. Never credit those calls to the child.
    if (!count(observation.cursor) || observation.cursor < task.turn_seq || !observation.data?.readEvents
      || task.turn_seq < (observation.inheritedEventCount ?? 0)
      || (observation.header.id && observation.header.id !== task.session_id)
      || (workspaceVerified !== true && !await localTurn(observation, task.turn_seq, root, signal))) return unavailable()
    return await projectTurn(observation, task, root, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return unavailable()
    throw error
  } finally { observation?.[Symbol.dispose]() }
}
