import { AsyncLocalStorage } from 'node:async_hooks'
import { constants, closeSync, existsSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { validCall, validSessionId } from './trajectory.mjs'
import { readAgentSteps } from './agent-steps.mjs'
import { agentReport } from './agent-report.mjs'

const state = () => process.env.GRAPH_MAP_STATE || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'graph-map')
const projectId = id => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)
const ordinal = value => Number.isSafeInteger(value) && value >= 0
const reason = value => ['completed', 'aborted', 'refusal', 'error', 'max-tokens', 'interrupted', 'blocked'].includes(value) ? value : 'unknown'

// Persist just the boundaries that Harness session logs cannot reconstruct:
// the invoking call, the residency epoch and the turns belonging to it.
// The log remains authoritative for steps (including a fork's inherited prefix).
async function openStore(directory, id, create) {
  const path = join(directory, id + '.sqlite')
  if (!create && !existsSync(path)) return null
  const { DatabaseSync } = await import('node:sqlite')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT : 0), 0o600)
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Invalid run history')
  } finally { closeSync(fd) }
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      PRAGMA busy_timeout=200;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS runs (
        runId TEXT PRIMARY KEY, treeId TEXT NOT NULL,
        parentSessionId TEXT NOT NULL, parentTurnSeq INTEGER NOT NULL, callId TEXT NOT NULL,
        sessionId TEXT NOT NULL, local INTEGER NOT NULL, provider TEXT NOT NULL,
        startedAt INTEGER NOT NULL, endedAt INTEGER, status TEXT
      );
      CREATE INDEX IF NOT EXISTS parent ON runs(parentSessionId, parentTurnSeq, startedAt);
      CREATE INDEX IF NOT EXISTS trees ON runs(treeId, endedAt);
      CREATE INDEX IF NOT EXISTS child ON runs(sessionId, parentSessionId);
      CREATE TABLE IF NOT EXISTS agents (
        sessionId TEXT NOT NULL, parentSessionId TEXT NOT NULL, name TEXT NOT NULL,
        PRIMARY KEY(sessionId, parentSessionId)
      );
      CREATE TRIGGER IF NOT EXISTS forget_name AFTER DELETE ON runs BEGIN
        DELETE FROM agents WHERE sessionId=OLD.sessionId AND parentSessionId=OLD.parentSessionId
          AND NOT EXISTS (SELECT 1 FROM runs WHERE sessionId=OLD.sessionId AND parentSessionId=OLD.parentSessionId);
      END;
      CREATE TABLE IF NOT EXISTS turns (
        runId TEXT NOT NULL REFERENCES runs(runId) ON DELETE CASCADE,
        turnSeq INTEGER NOT NULL, turnNumber INTEGER NOT NULL,
        startedAt INTEGER NOT NULL, endedAt INTEGER, status TEXT,
        PRIMARY KEY(runId, turnSeq)
      );
    `)
    return {
      start: db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)'),
      name: db.prepare('INSERT OR IGNORE INTO agents VALUES (?, ?, ?)'),
      end: db.prepare('UPDATE runs SET endedAt=?, status=? WHERE runId=? AND endedAt IS NULL'),
      turn: db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?, NULL, NULL)'),
      stop: db.prepare('UPDATE turns SET endedAt=?, status=? WHERE runId=? AND turnSeq=? AND endedAt IS NULL'),
      runs: db.prepare(`SELECT r.runId, parentSessionId, parentTurnSeq, callId, sessionId, local, provider, startedAt, endedAt, status, name
        FROM runs r LEFT JOIN agents USING(sessionId, parentSessionId)
        WHERE parentSessionId=? AND parentTurnSeq=? ORDER BY startedAt, r.rowid`),
      turns: db.prepare('SELECT turnSeq, turnNumber, startedAt, endedAt, status FROM turns WHERE runId=? ORDER BY turnSeq'),
      // Retain whole trees while any descendant is live or unpaired.
      prune: db.prepare(`DELETE FROM runs WHERE treeId IN
        (SELECT treeId FROM runs GROUP BY treeId HAVING COUNT(*)=COUNT(endedAt) AND MAX(endedAt) < ?)`),
      close: () => db.close(),
    }
  } catch (error) { db.close(); throw error }
}

export function createAgentTree(ctx, { projectFor, changed, settled, journal, directory = join(state(), 'agent-tree') }) {
  const scope = new AsyncLocalStorage()
  const stores = new Map(), active = new Map(), local = new Map(), pending = new Set()
  const openBranches = new Map()
  let disposed = false
  const warn = () => ctx.logger?.warn?.('Graph Map could not access subagent history.')
  async function store(id, create = false) {
    if (!projectId(id)) return null
    const opening = stores.get(id)
    if (opening) {
      const current = await opening
      if (current || !create) return current
      return store(id, true)
    }
    const ready = openStore(directory, id, create)
    stores.set(id, ready)
    let result
    try { return result = await ready }
    finally { if (!result) stores.delete(id) }
  }
  function invalidate(run) {
    for (const owner of run.ancestors) changed?.(owner.sessionId)
  }
  // One notification per completed branch group, even when sibling end
  // events race, or a child outlives the turn which delegated to it.
  function release(run) {
    for (const owner of run.ancestors) {
      if (--owner.count) continue
      openBranches.delete(owner.key)
      if (!settled || disposed) continue
      void Promise.resolve(owner.project).then(project => {
        if (!project?.root || disposed || openBranches.has(owner.key)) return
        return settled({ project, sessionId: owner.sessionId, turnSeq: owner.turnSeq })
      }).catch(warn)
    }
  }
  // Session event delivery is synchronous. Queue only small normalized facts,
  // never user messages, tool arguments, results or the child's final answer.
  function write(run, save) {
    pending.add(run)
    const work = run.queue = run.queue.then(async () => {
      const project = await run.project
      if (!project?.root || !projectId(project.id)) return
      await save(await store(project.id, true), project)
      invalidate(run)
    }).catch(warn)
    void work.finally(() => { if (work === run.queue) pending.delete(run) })
  }
  async function execute(exec, next) {
    // Tool names are configurable. Nested tools must always mask the outer
    // context, even when they cannot produce a local launch of their own.
    const parentSessionId = exec.agent?.id
    if (exec.host || !validSessionId(parentSessionId) || !validCall(exec.callId)) return scope.run(null, next)
    const launch = { parentSessionId, callId: exec.callId, ...projectFor(parentSessionId) }
    try { return await scope.run(launch, next) }
    finally { launch.closed = true }
  }
  function start({ id, runId, parentSessionId, local: isLocal, provider }) {
    const launch = scope.getStore()
    if (!launch || launch.closed || launch.parentSessionId !== parentSessionId || !ordinal(launch.turnSeq)
      || (launch.childId && launch.childId !== id) || !launch.project || !validSessionId(id) || !validSessionId(runId) || active.has(runId)
      || id === parentSessionId || isLocal && local.has(id)) return
    const parent = local.get(parentSessionId)
    const key = parentSessionId + ':' + launch.turnSeq
    const owner = openBranches.get(key) ?? { key, count: 0, sessionId: parentSessionId, turnSeq: launch.turnSeq, project: launch.project }
    const ancestors = [owner, ...(parent?.ancestors ?? [])]
    if (ancestors.some(item => item.sessionId === id)) return
    openBranches.set(key, owner)
    for (const item of ancestors) item.count++
    const run = { runId, id, parentSessionId, ancestors, project: launch.project, treeId: parent?.treeId ?? runId, queue: Promise.resolve() }
    const at = Date.now(), name = validSessionId(provider) ? provider : 'subagent'
    active.set(runId, run)
    if (isLocal) local.set(id, run)
    write(run, db => db.start.run(runId, run.treeId, parentSessionId, launch.turnSeq, launch.callId, id, isLocal ? 1 : 0, name, at))
  }
  function end({ id, runId, parentSessionId, stopReason }) {
    const run = active.get(runId)
    if (!run || run.id !== id || run.parentSessionId !== parentSessionId) return
    active.delete(runId)
    if (local.get(id) === run) local.delete(id)
    const at = Date.now(), status = reason(stopReason)
    write(run, db => db.end.run(at, status, runId))
    void run.queue.then(() => release(run))
  }
  const listeners = [ctx.on?.('tools/execute', execute, { global: true }),
    ctx.on?.('subagent/start', start, { global: true }), ctx.on?.('subagent/end', end, { global: true })]

  function observe(id, { type, data, time, seq }) {
    if (type === 'subagent/catalog') {
      // Only the durable agent name is an identifier. The free-form label
      // and the assignment itself may contain user material.
      const name = data?.name
      if (data?.version !== 3 || typeof name !== 'string' || name === 'lead' || !/^[a-z][a-z0-9-]{0,31}$/.test(name)) return
      const child = [...active.values()].find(run => run.id === data.childId && run.parentSessionId === id)
      if (child) write(child, db => db.name.run(child.id, id, name))
      return
    }
    const run = local.get(id)
    if (!run) return
    if (type === 'turn/start' && ordinal(seq) && ordinal(data?.turn) && ordinal(time)) {
      const number = data.turn, projectAtStart = projectFor(id)?.project
      run.turn = { number, seq }
      write(run, async (db, project) => {
        const child = await projectAtStart
        if (child?.id === project.id && child.root === project.root) db.turn.run(run.runId, seq, number, time)
      })
    } else if (type === 'workspace-root/change') {
      run.turn = null
    } else if (type === 'turn/end' && run.turn && run.turn.number === data?.turn && ordinal(time)) {
      const turnSeq = run.turn.seq, status = reason(data.reason?.kind)
      run.turn = null
      write(run, db => db.stop.run(time, status, run.runId, turnSeq))
    } else if (run.turn && ['step/start', 'assistant/message', 'llm/retry-started', 'tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(type)) {
      invalidate(run)
    }
  }

  async function childTurn(project, run, row, signal) {
    const status = row.status ?? (run.status === 'running' ? 'running' : 'unknown')
    const fallback = { ...row, status, steps: [], partial: true, available: false }
    const task = { session_id: run.sessionId, turn_number: row.turnNumber, turn_seq: row.turnSeq, status,
      started_at: new Date(row.startedAt).toISOString(), ended_at: row.endedAt == null ? null : new Date(row.endedAt).toISOString() }
    try {
      const trace = await readAgentSteps(ctx, task, project.root, signal)
      if (!trace.available || trace.startedAt !== row.startedAt) return fallback
      const records = await journal?.read(project.id, task, Date.now(), signal, { includeOutcomes: true })
      const report = agentReport({ projectId: project.id, task, trace, records })
      return { ...row, status: report.status, endedAt: report.endedAt, available: true, partial: report.partial || report.status === 'unknown',
        steps: report.steps, stats: report.stats }
    } catch { signal.throwIfAborted(); return fallback }
  }

  async function read(project, task, signal, steps) {
    signal.throwIfAborted()
    const tree = { runs: [], count: 0, running: false, partial: false }
    if (!project?.root || !validSessionId(task.session_id) || !ordinal(task.turn_seq)) return tree
    try {
      await Promise.all([...pending].filter(run => run.ancestors.some(owner =>
        owner.sessionId === task.session_id && owner.turnSeq === task.turn_seq)).map(run => run.queue))
      const db = await store(project.id)
      if (!db) return tree
      const seen = new Set()
      const queue = [{ sessionId: task.session_id, turnSeq: task.turn_seq, target: tree.runs, steps }]
      for (const item of queue) {
        signal.throwIfAborted()
        const rows = db.runs.all(item.sessionId, item.turnSeq)
        if (!rows.length) continue
        const calls = new Map()
        for (const step of item.steps ?? []) if (step.callId) calls.set(step.callId, (calls.get(step.callId) ?? 0) + 1)
        for (const row of rows) {
          if (seen.has(row.runId)) { tree.partial = true; continue }
          seen.add(row.runId)
          // A lost end event (e.g. host crash) cannot prove that a run is
          // still live. Likewise, ending a parent turn never settles a child.
          const status = row.status ?? (active.has(row.runId) ? 'running' : 'unknown')
          const run = { ...row, local: !!row.local, status, turns: [], children: [] }
          if (!run.callId) { run.callId = null; run.origin = 'review' }
          else if (item.steps && calls.get(run.callId) !== 1) {
            run.callId = null
            tree.partial = true
          }
          item.target.push(run)
          tree.count++
          if (status === 'running') tree.running = true
          if (status === 'unknown' || !run.local) tree.partial = true
          if (!run.local) continue
          for (const turn of db.turns.all(run.runId)) {
            const child = await childTurn(project, run, turn, signal)
            run.turns.push(child)
            if (child.partial) tree.partial = true
            if (child.available) queue.push({ sessionId: run.sessionId, turnSeq: turn.turnSeq, target: run.children, steps: child.steps })
          }
          if (!run.turns.length && status !== 'running') tree.partial = true
        }
      }
    } catch { signal.throwIfAborted(); tree.partial = true; warn() }
    return tree
  }
  return {
    observe, read,
    async launchReviewer({project,parentSessionId,turnSeq,childId},start) {
      if (!ordinal(turnSeq)) return start()
      const launch = { project, parentSessionId, turnSeq, childId, callId:'' }
      try { return await scope.run(launch,start) }
      finally { launch.closed = true }
    },
    async prune(id, beforeMs) {
      if (!projectId(id) || !ordinal(beforeMs)) return 0
      await Promise.all([...pending].map(run => run.queue))
      return (await store(id))?.prune.run(beforeMs).changes ?? 0
    },
    async dispose() {
      disposed = true
      for (const off of listeners) if (typeof off === 'function') off()
      scope.disable()
      await Promise.all([...pending].map(run => run.queue))
      for (const ready of stores.values()) (await ready)?.close()
      stores.clear(); active.clear(); local.clear(); openBranches.clear()
    },
  }
}
