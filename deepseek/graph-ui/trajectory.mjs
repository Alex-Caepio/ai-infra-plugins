import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const writers = new Set(['write', 'edit', 'apply_patch'])
const readers = new Set(['read', 'read_image', 'glob', 'grep', 'ls', 'list_files'])
const indirect = new Set(['bash', 'bash_persistent', 'pwsh', 'pwsh_persistent', 'subagent', 'delegate', 'programmatic_tool_call'])
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const validSessionId = value => typeof value === 'string' && sessionPattern.test(value)
export const validCall = value => typeof value === 'string' && value.length > 0 && value.length <= 512

function projectPath(root, path, cwd = root) {
  if (typeof path !== 'string' || !path || path.includes('\0')) return null
  const file = relative(root, resolve(cwd, path))
  return file && file !== '..' && !file.startsWith('..' + sep) && !isAbsolute(file) ? file.split(sep).join('/') : null
}

function resultFiles(root, call, result) {
  if (!writers.has(call.name) || result.message?.isError) return []
  const meta = result.meta ?? result.message?.meta
  const files = new Map()
  const add = (path, evidence) => {
    const file = projectPath(root, path, call.cwd)
    if (file) files.set(file, { path: file, evidence })
  }
  if (Array.isArray(meta?.diffs)) {
    for (const diff of meta.diffs) if (diff.oldText !== diff.newText) add(diff.path, 'recorded-diff')
    if (meta.operation === 'create') add(meta.path, 'recorded-diff')
  } else {
    // Older Harness records can lack applied-diff metadata. A successful
    // call's declared path is weaker evidence and is labelled accordingly.
    let args
    try { args = JSON.parse(call.arguments) } catch { return [] }
    add(args?.file_path ?? args?.path, 'declared-file')
    if (call.name === 'apply_patch' && typeof (args?.input ?? args?.patch) === 'string') {
      for (const match of (args.input ?? args.patch).matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) add(match[1], 'declared-file')
    }
  }
  return [...files.values()]
}

// Resolve a native ledger row to its owning durable turn. Native row keys
// contain the call id, so no command text or display index is needed.
export async function locateTrajectoryCall(ctx, sessionId, callId, signal) {
  if (typeof ctx.sessionQuery.listEvents !== 'function') return null
  const observation = await ctx.sessionQuery.observeSession(sessionId, { signal })
  try {
    const records = await ctx.sessionQuery.listEvents(sessionId)
    const outline = observation.projections?.values?.turnOutline ?? []
    for (let index = records.length - 1; index >= 0; index--) {
      signal.throwIfAborted()
      const record = records[index]
      if (record.type !== 'tool/call' || typeof observation.cursor === 'number' && record.seq > observation.cursor) continue
      const [event] = await observation.data.readEvents(record.seq, record.seq + 1)
      if (event?.data?.callId !== callId) continue
      const turn = outline.find(turn => turn.turn === event.data.turn)
      return { turnSeq: turn?.seq, turnNumber: event.data.turn,
        at: new Date(record.time).getTime(), mayMutate: readers.has(event.data.name) ? false : writers.has(event.data.name) || indirect.has(event.data.name) ? true : undefined }
    }
    return null
  } finally { observation[Symbol.dispose]() }
}

// Read one task's durable conversation log, never returning command arguments,
// source text or tool output to the Graph Map iframe.
export async function readTrajectoryActions(ctx, task, root, signal) {
  if (typeof ctx.sessionQuery.listEvents !== 'function') return []
  const observation = await ctx.sessionQuery.observeSession(task.session_id, { signal })
  try {
    const records = await ctx.sessionQuery.listEvents(task.session_id)
    let cwd = observation.header.cwd ?? root, remote = false
    const pending = new Map(), actions = []
    for (const record of records) {
      signal.throwIfAborted()
      if (typeof observation.cursor === 'number' && record.seq > observation.cursor) break
      if (record.seq > task.turn_seq && record.type === 'turn/start') break
      if (record.type === 'workspace-root/change') {
        const [event] = await observation.data.readEvents(record.seq, record.seq + 1)
        cwd = event?.data?.cwd ?? cwd; remote = !!event?.data?.host
      }
      if (record.seq < task.turn_seq) continue
      if (record.type === 'turn/end') break
      if (record.type !== 'tool/call' && record.type !== 'tool/result') continue
      const [event] = await observation.data.readEvents(record.seq, record.seq + 1)
      const data = event?.data
      if (!data || data.turn !== task.turn_number) continue
      if (record.type === 'tool/call') {
        if (remote || !validCall(data.callId) || typeof data.name !== 'string' || !writers.has(data.name) && !indirect.has(data.name)) continue
        pending.set(data.callId, { ...data, cwd, startedAt: new Date(record.time).getTime() })
      } else {
        const id = data.message?.source?.callId, call = pending.get(id)
        if (!call) continue
        pending.delete(id)
        const files = resultFiles(root, call, data)
        if (files.length || indirect.has(call.name)) actions.push({ sessionId: task.session_id, callId: id, tool: call.name,
          startedAt: call.startedAt, endedAt: new Date(record.time).getTime(), files, timingOnly: indirect.has(call.name) })
      }
    }
    // In-flight indirect calls are candidates only; they can be visible in
    // Trajectory before their result has been emitted.
    for (const [callId, call] of pending) if (indirect.has(call.name)) actions.push({ sessionId: task.session_id, callId,
      tool: call.name, startedAt: call.startedAt, endedAt: Date.parse(task.ended_at) || Date.now(), files: [], timingOnly: true })
    return actions
  } finally { observation[Symbol.dispose]() }
}

const stateDirectory = () => process.env.GRAPH_MAP_STATE || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'graph-map')

// fs/observed is emitted at the actual successful mutation (before the tool
// result reaches the model), so it can resolve updates even inside nested calls.
// A private append-only project journal survives restarts and plugin reloads.
export function createTrajectoryJournal({ directory = join(stateDirectory(), 'trajectory-evidence') } = {}) {
  const appends = new Map()
  const filename = projectId => join(directory, `${projectId}.jsonl`)
  async function append(projectId, entry) {
    if (!/^[a-f0-9]{16}$/.test(projectId)) return
    const previous = appends.get(projectId) ?? Promise.resolve()
    const write = previous.catch(() => {}).then(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const file = await open(filename(projectId), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
      try { await file.writeFile(JSON.stringify(entry) + '\n') } finally { await file.close() }
    })
    appends.set(projectId, write)
    try { await write } finally { if (appends.get(projectId) === write) appends.delete(projectId) }
  }
  return {
    recordMutation(project, actor, absolute, at) {
      const path = isAbsolute(absolute ?? '') && projectPath(project.root, absolute)
      if (!path || !writers.has(actor.name) || !validSessionId(actor.agent?.id) || !validCall(actor.callId)) return
      return append(project.id, { sessionId: actor.agent.id, callId: actor.callId, rootCallId: actor.rootCallId || actor.callId,
        tool: actor.name, at, path, evidence: 'observed-mutation' })
    },
    async read(projectId, task, until, signal) {
      if (!/^[a-f0-9]{16}$/.test(projectId)) return []
      await appends.get(projectId)?.catch(() => {})
      let file
      try { file = await open(filename(projectId), constants.O_RDONLY | constants.O_NOFOLLOW) }
      catch (error) { if (error.code === 'ENOENT') return []; throw error }
      const observations = []
      try {
        const from = Date.parse(task.started_at), end = Date.parse(task.ended_at) || until
        for await (const line of file.readLines()) {
          signal.throwIfAborted()
          let entry
          try { entry = JSON.parse(line) } catch { continue }
          if (entry.at >= from && entry.at <= end && validSessionId(entry.sessionId) && validCall(entry.callId)) observations.push(entry)
        }
      } finally { await file.close() }
      return observations
    },
  }
}
