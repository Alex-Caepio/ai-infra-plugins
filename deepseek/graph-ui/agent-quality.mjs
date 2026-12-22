// Automatic acceptance rubric. The numerator only counts demonstrated criteria.
// Transient tool failures and policy interventions need context, not a weighted
// guess at how good the answer is. A human verdict never changes these facts.
export function solutionQuality(report) {
  const criteria = []
  const add = (id, title, status, evidence = []) => criteria.push({ id, title, status, evidence })
  const check = id => report.evals.find(item => item.id === id)
  for (const id of ['turn', 'tests', 'new-cycles']) {
    const item = check(id)
    add(id, item.title, item.status, item.evidence)
  }
  const scenarios = report.scenarios ?? []
  for (const item of scenarios) add('scenario/' + item.id, item.id + ' v' + item.version, item.status,
    item.checks.filter(row => row.status !== 'pass').flatMap(row => row.evidence ?? []).slice(0, 8))
  if (!scenarios.length) add('requirements', 'Task-specific requirements', report.running ? 'pending' : 'unknown')
  const skillChecks = report.steps.flatMap(step => (step.signals ?? [])
    .filter(fact => fact.module === 'skill-foundry' || fact.module === 'skillcache')
    .map(fact => ({ stepId: step.id, status: fact.status })))
  if (skillChecks.length) add('skills', 'Skill checks', skillChecks.some(item => item.status === 'fail') ? 'fail'
    : skillChecks.every(item => item.status === 'pass') ? 'pass' : 'unknown', skillChecks.slice(0, 8))
  const launches = report.steps.filter(step => step.kind === 'subagent' && step.status === 'ok')
  if (launches.length || report.tree?.count || report.tree?.partial) {
    const runs = []
    const pending = [...(report.tree?.runs ?? [])]
    while (pending.length) { const run = pending.pop(); runs.push(run); pending.push(...run.children) }
    const missing = launches.some(step => !step.callId || !report.tree?.runs?.some(r => r.callId === step.callId))
    const unsuccessful = new Set(['error', 'aborted', 'failed', 'cancelled', 'blocked', 'refusal', 'max-tokens', 'interrupted'])
    const status = report.tree?.running ? 'pending' : runs.some(run =>
      unsuccessful.has(run.status) || run.turns.some(t => unsuccessful.has(t.status))) ? 'review'
      : missing || report.tree?.partial || !runs.length || runs.some(run => !run.endedAt || run.status !== 'completed' || !run.turns.length || run.turns.some(t => t.partial || t.status !== 'completed')) ? 'unknown' : 'pass'
    add('subagents', 'Delegated work finished', status, launches.map(step => ({ stepId: step.id })))
  }
  const notes = []
  if (report.endedAt != null && (report.lastChildEditAt === null || report.lastChildEditAt > report.endedAt)) {
    notes.push('A subagent edited the workspace after the parent checkpoint. Verify the later state.')
  }
  if (check('tools').status === 'fail') notes.push('Inspect failed or cancelled tool calls.')
  if (check('denials').status === 'review' || report.steps.some(step => step.signals?.some(
    fact => fact.module === 'agent-guardrails' && ['warn', 'block', 'deny'].includes(fact.status)))) notes.push('Inspect policy interventions.')
  if (report.scenarioError) notes.push('Scenario configuration unavailable.')
  if (report.partial || !report.available) notes.push('The session trace is incomplete.')
  const failed = criteria.filter(c => c.status === 'fail')
  const passed = criteria.filter(c => c.status === 'pass').length
  const missing = criteria.filter(c => c.status === 'unknown')
  const status = report.running || report.tree?.running ? 'pending' : failed.length ? 'fail' : criteria.some(c => c.status === 'pending') ? 'pending'
    : notes.length || criteria.some(c => c.status === 'review') ? 'review' : missing.length ? 'unknown' : 'pass'
  const summary = status === 'pending' ? 'Waiting for execution to finish.'
    : failed.length ? 'Failed · ' + failed.map(c => c.title).join(', ')
    : status === 'review' ? 'Review the recorded interventions or incomplete execution.'
    : missing.length ? 'Unverified · ' + missing.map(c => c.title).join(', ')
    : 'All measured criteria passed for this scenario.'
  return { rubric: 'solution/1', status, passed, assessed: passed + failed.length, total: criteria.length, summary, notes, criteria }
}

export function snapshotOf(report, comparison) {
  const { projectId, sessionId, turnSeq, startedAt, endedAt, suite, stats, quality, evals, scenarios, exactTraces } = report
  return { projectId, sessionId, turnSeq, startedAt, endedAt, suite, stats, quality, evals, scenarios,
    checkpoints: comparison?.available ? { from: comparison.from_id, through: comparison.through_id } : null,
    signals: report.steps.filter(s => s.signals?.length).map(({ id, signals }) => ({ stepId: id, signals })),
    exactTraces: exactTraces.map(({ archived, ...link }) => link) }
}
