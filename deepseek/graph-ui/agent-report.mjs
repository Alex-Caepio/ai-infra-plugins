import { isAbsolute, relative, sep } from 'node:path'
import { realpath } from 'node:fs/promises'
import { associateTrajectory } from './trajectory-replay.js'
import { evaluateGraph } from './graph-eval.mjs'

// Classify only simple foreground test invocations. Shell composition, redirects,
// substitutions and background jobs cannot establish the runner's own exit code.
const runners = [
  ['node', /^node --test$/], ['npm', /^(?:npm|pnpm|yarn|bun) (?:run )?test$/],
  ['pytest', /^(?:python3? -m )?pytest$/], ['unittest', /^python3? -m unittest$/],
  ['cargo', /^cargo test$/], ['go', /^go test$/], ['dotnet', /^dotnet test$/],
  ['phpunit', /^(?:php )?(?:(?:\.\/)?vendor\/bin\/|bin\/)?phpunit$/],
  ['jest', /^(?:npx )?jest$/], ['vitest', /^(?:npx )?vitest run$/],
  ['maven', /^(?:mvn|\.\/mvnw) test$/], ['gradle', /^(?:gradle|\.\/gradlew) test$/],
]
export function testRunner(command) {
  if (typeof command !== 'string' || command.length > 4096) return
  // Only the fixed, quoted Graph Map preload is a supported shell expansion.
  command = command.replace(/^([ \t]*node[ \t]+--test)[ \t]+--require[ \t]+"\$DSH_GRAPH_MAP_NODE"(?=[ \t]|$)/, '$1')
  if (/[^\w./:@+,= *\t-]/.test(command)) return
  const words = command.trim().split(/[ \t]+/)
  if (words.some(word => /^--?(?:h|help|version|list.*|no-run|collect-only|dry-run|watch.*|skip.*|if-present|DskipTests.*)$/.test(word))) return
  return runners.find(([, pattern]) => [1, 2, 3].some(n => pattern.test(words.slice(0, n).join(' '))))?.[0]
}

// Called only for a local tools/result event. Do not retain the exec/result
// objects across an asynchronous boundary: they may contain credentials.
export function toolOutcome(exec, result) {
  if (exec.host || !result) return
  if (result.isError) {
    if (['HOOK_DENIED', 'HOOK_BLOCKED', 'TOOL_DENIED'].includes(result.error?.info?.code)) return { status: 'denied' }
    return
  }
  const value = result.value
  if (exec.name !== 'bash' || value?.kind !== 'foreground' || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)) return
  const exitCode = Number.isSafeInteger(value.exitCode) ? value.exitCode : undefined
  const status = value.aborted || value.stopped ? 'cancelled'
    : value.sandbox?.denied ? 'denied'
    : value.timedOut || value.signal || value.sandbox?.runnerFailed ? 'error'
    : exitCode === undefined ? 'unknown' : exitCode === 0 ? 'ok' : 'error'
  return { status, exitCode, cwd: value.cwd, testRunner: testRunner(exec.arguments?.command) }
}

export async function inWorkspace(root, outcome) {
  if (!outcome.cwd) return true
  const path = await realpath(outcome.cwd).catch(() => null)
  if (!path) return false
  const local = relative(root, path)
  return local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local)
}

const modules = [
  ['system-orchestration', /^(orch_|system_|omnigraph_(?:status|sync))/],
  ['context-graph', /^(context_|memory_|omnigraph_)/],
  ['agent-guardrails', /^guardrails_/],
  ['skill-foundry', /^skill_/],
  ['skillcache', /^skillcache_/],
  ['langgraph-builder', /^langgraph_/],
  ['graph-map', /^graph_/],
]
function moduleOf(step) {
  if (step.kind === 'subagent') return 'system-orchestration'
  const match = /^mcp__(ai-infra-mod|graph-map|agent-guardrails|system-orchestration|context-graph|skill-foundry|skillcache|langgraph-builder)__(.+)$/.exec(step.name)
  if (!match) return
  return match[1] === 'ai-infra-mod' ? modules.find(([, pattern]) => pattern.test(match[2]))?.[0] : match[1]
}

const strong = new Set(['observed-mutation', 'recorded-diff'])
const references = steps => steps.map(({ id, callId }) => ({ stepId: id, ...(callId && { callId }) }))
const failure = step => step.status === 'error' || step.status === 'cancelled'
// A child may still be writing after the launching tool returned. Child
// sequence numbers are local to the child, so only compare timestamps here.
function delegatedEdits(tree) {
  const runs = [...(tree?.runs ?? [])]
  let latest = -1
  for (const run of runs) {
    runs.push(...run.children)
    for (const turn of run.turns) for (const step of turn.steps) {
      if (step.mutated) latest = Math.max(latest, step.endedAt ?? Infinity)
    }
  }
  return latest
}

function evaluateSteps({ steps, status, complete, running, lastEdit, childEdit }) {
  const evaluation = (id, title, verdict, summary, evidence = []) => ({ id, title, status: verdict, summary, evidence })
  const pending = (id, title) => evaluation(id, title, 'pending', 'Waiting for the turn to finish.')
  const closed = status === 'completed'
  const outcome = running ? pending('turn', 'Turn completed')
    : evaluation('turn', 'Turn completed', closed ? 'pass' : ['aborted', 'blocked', 'error', 'max-tokens', 'interrupted'].includes(status) ? 'fail' : 'unknown',
      'Harness stop reason · ' + status)
  const tools = steps.filter(s => s.kind !== 'model')
  const problems = tools.filter(failure)
  const denied = tools.filter(s => s.status === 'denied')
  const uncertain = tools.some(s => s.status === 'unknown' || s.status === 'running' ||
    ['bash', 'bash_persistent', 'pwsh', 'pwsh_persistent'].includes(s.name) && s.status === 'ok' && s.exitCode === undefined)
  const reliability = problems.length
    ? evaluation('tools', 'Error-free tools', 'fail', 'Failed or cancelled calls · ' + problems.length + '. Retries count separately.', references(problems))
    : running ? pending('tools', 'Error-free tools')
    : !complete || uncertain || !tools.some(s => s.status === 'ok')
      ? evaluation('tools', 'Error-free tools', 'unknown', 'No confirmed tool results or incomplete execution data.')
      : evaluation('tools', 'Error-free tools', 'pass', 'No observed tool errors. Denials are counted separately.')
  const policy = evaluation('denials', 'Policy interventions', denied.length ? 'review' : running ? 'pending' : complete && tools.length ? 'pass' : 'unknown',
    denied.length ? denied.length + ' denied or blocked. Inspect the decision in Trajectory.' : 'No denial recorded in the available calls.', references(denied))
  const checks = steps.filter(s => s.testRunner && s.startedAt > childEdit && (!lastEdit || lastEdit.endedAt != null && s.startedAt >= lastEdit.endedAt && s.seq > lastEdit.seq))
  const failed = checks.filter(s => failure(s) || s.status === 'ok' && s.exitCode !== undefined && s.exitCode !== 0)
  const title = lastEdit || childEdit >= 0 ? 'Tests after last edit' : 'Test commands'
  const tests = failed.length
    ? evaluation('tests', title, 'fail', 'Test commands that failed or stopped · ' + failed.length, references(failed))
    : running ? pending('tests', title)
    : complete && checks.length && checks.every(s => s.status === 'ok' && s.exitCode === 0)
      ? evaluation('tests', title, 'pass', 'Test commands with exit code 0 · ' + checks.length + '. Coverage is unknown.', references(checks))
      : evaluation('tests', title, 'unknown', 'No conclusive test exit code for this state.', references(lastEdit ? [lastEdit] : checks))
  return [outcome, reliability, policy, tests]
}

// Build a read-only projection of one turn. Graph changes belong to the
// workspace. Only actual mutations and applied diffs can link them to a call.
export function agentReport({ projectId, task, trace, records = [], comparison, batches = [], tree }) {
  const sessionId = task.session_id, turnSeq = task.turn_seq
  const startedAt = trace.startedAt ?? Date.parse(task.started_at)
  const provisional = ['starting', 'started', 'stopping', 'running'].includes(task.status)
  const endedAt = trace.endedAt ?? (!provisional && task.ended_at ? Date.parse(task.ended_at) : null)
  const running = endedAt == null && provisional
  const status = trace.turnStatus ?? (running ? 'running' : task.status)
  const calls = new Set(), ambiguous = new Set()
  for (const { callId } of trace.steps) {
    if (!callId) continue
    if (calls.has(callId)) ambiguous.add(callId)
    calls.add(callId)
  }
  const partial = !!trace.partial || ambiguous.size > 0
  const complete = !!trace.available && !partial && !running && !!trace.turnStatus
  const observations = records.filter(record => record.evidence === 'observed-mutation' &&
    record.at >= startedAt && record.at <= (endedAt ?? Infinity))
  const rating = records.findLast(r => r.kind === 'review' && r.sessionId === sessionId && r.turnSeq === turnSeq && r.startedAt === startedAt)
  const review = !running && ['accepted', 'needs-work'].includes(rating?.verdict)
    ? { verdict: rating.verdict, at: rating.at, ...(rating.stepId && { stepId: rating.stepId }) } : null
  const outcomes = new Map(), mutations = new Map(), signals = new Map()
  for (const record of records) {
    if (record.sessionId !== sessionId || record.at < startedAt || record.at > (endedAt ?? Infinity)) continue
    if (record.kind === 'signal' && record.turnSeq === turnSeq) {
      if (!signals.has(record.callId)) signals.set(record.callId, [])
      signals.get(record.callId).push(record)
    }
    if (record.kind === 'outcome' && record.turnSeq === turnSeq) outcomes.set(record.callId, record)
    if (record.evidence === 'observed-mutation') {
      const id = calls.has(record.callId) ? record.callId : record.rootCallId
      if (!id) continue
      if (!mutations.has(id)) mutations.set(id, new Set())
      mutations.get(id).add(record.path)
    }
  }
  let lastEdit
  const actions = []
  const byCall = new Map()
  const steps = trace.steps.map(({ diffs, ...raw }) => {
    const step = { ...raw, links: [] }, module = moduleOf(raw)
    if (module) step.module = module
    if (!step.callId) return step
    if (ambiguous.has(step.callId)) {
      delete step.callId
      return step
    }
    byCall.set(step.callId, step)
    const facts = signals.get(step.callId)?.filter(record => record.at >= step.startedAt && record.at <= (step.endedAt ?? Infinity))
    if (facts?.length) step.signals = facts.map(record => record.signal)
    const outcome = outcomes.get(step.callId)
    if (outcome && step.endedAt != null && outcome.at >= step.startedAt && outcome.at <= step.endedAt) {
      if (step.status === 'ok' || outcome.status === 'denied') step.status = outcome.status
      if (step.name === 'bash') {
        if (outcome.exitCode !== undefined) step.exitCode = outcome.exitCode
        if (outcome.testRunner) step.testRunner = outcome.testRunner
      }
    }
    const observed = mutations.get(step.callId)
    if (observed) step.files = [...new Set([...(step.files ?? []), ...observed])]
    if (observed || diffs?.some(file => file.evidence === 'recorded-diff')) {
      step.mutated = true
      if (!lastEdit || (step.endedAt ?? Infinity) >= (lastEdit.endedAt ?? Infinity)) lastEdit = step
    }
    if (diffs?.length) actions.push({ sessionId, tool: step.name, callId: step.callId, files: diffs,
      startedAt: step.startedAt, endedAt: step.endedAt })
    return step
  })
  const associations = associateTrajectory(batches, { observations, actions }, task)
  for (const [index, batch] of batches.entries()) {
    for (const action of associations.get(batch.id)) {
      if (action.sessionId !== sessionId || !strong.has(action.evidence)) continue
      const step = byCall.get(action.callId) ?? byCall.get(action.focusCallId)
      if (!step) continue
      step.links.push({ batchId: batch.id, position: index + 1, evidence: action.evidence, paths: action.paths, tool: step.name })
    }
  }
  const childEdit = delegatedEdits(tree)
  const evals = evaluateSteps({ steps, status, running, complete, lastEdit, childEdit })
  const graphComplete = !!(comparison?.available && comparison.dependency_history_complete && !running &&
    !['started', 'stopping', 'running'].includes(comparison.task?.status))
  const graph = evaluateGraph({ before: comparison?.before, after: comparison?.after, complete: graphComplete, batches, associations, sessionId })
  if (running) { graph.status = 'pending'; graph.summary = 'Waiting for the final graph.' }
  for (const link of graph.evidence) {
    if (link.callId && byCall.has(link.callId)) link.stepId = byCall.get(link.callId).id
    else delete link.callId
  }
  evals.push(graph)
  const tokens = key => {
    const reported = steps.filter(s => Number.isSafeInteger(s[key]))
    return reported.length ? reported.reduce((total, step) => total + step[key], 0) : null
  }
  return {
    version: 2, suite: 'graph-map/2', projectId, sessionId, turnSeq, status, startedAt, endedAt, running,
    available: trace.available, partial, graphComplete, review,
    ...(childEdit >= 0 && { lastChildEditAt: Number.isFinite(childEdit) ? childEdit : null }),
    stats: { models: steps.filter(s => s.kind === 'model').length, tools: steps.filter(s => s.kind !== 'model').length,
      edits: steps.filter(s => s.mutated).length, inputTokens: tokens('inputTokens'), outputTokens: tokens('outputTokens'),
      updates: comparison?.available ? batches.length : null },
    steps, evals,
  }
}
