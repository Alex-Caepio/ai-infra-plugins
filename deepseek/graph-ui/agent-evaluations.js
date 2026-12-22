import { el, button } from './code-links.js'
import { renderAgentTree } from './agent-tree.js'

function signalLabel(fact) {
  if (fact.ids) return 'Retrieved · ' + fact.ids.join(', ')
  return [fact.ruleId ?? fact.check, fact.skillId, fact.skillVersion && 'v' + fact.skillVersion].filter(Boolean).join(' · ')
}

export function inspectSignals(detail, step, { report, badge, duration, openRequest, openModule }) {
  for (const fact of step.signals ?? []) {
    const row = el('div', 'agent-fact')
    const top = el('div', 'agent-actions')
    top.append(el('strong', '', fact.module), badge(fact.status))
    row.append(top, el('p', '', signalLabel(fact)), el('small', '', fact.sourceVersion))
    if (fact.module !== step.module) row.append(button('Open ' + fact.module, () => openModule(fact.module), 'agent-link'))
    detail.append(row)
  }
  for (const span of report.exactTraces.filter(link => link.stepId === step.id)) {
    const row = el('div', 'agent-fact')
    row.append(el('strong', '', 'OpenTelemetry · ' + duration(span.durationMs)),
      el('small', '', span.spanCount + ' spans · ' + span.errors + ' errors'),
      el('code', '', span.traceId), el('small', '', span.parentSpanId + ' → ' + span.spanId))
    if (!span.archived && openRequest) row.append(button('Request Flow ↗', () => openRequest(span.traceId), 'agent-link'))
    else row.append(el('small', '', 'Saved identifiers · trace details unavailable'))
    detail.append(row)
  }
}

export function mountEvaluations(host, { query, signal, request, get, choose, send, duration, badge, saveReport, reload }) {
  const treeState = new Set(), expanded = new Set()
  const verdict = el('details', 'agent-quality'), tree = el('div'), cases = el('div', 'agent-scenarios')
  const history = el('details', 'agent-snapshots'), storage = el('details', 'agent-storage')
  const cutoff = el('select')
  cutoff.setAttribute('aria-label', 'Retention period')
  for (const days of [7, 30, 90, 365]) cutoff.append(new Option('Older than ' + days + ' days', String(days)))
  cutoff.value = '90'
  const result = el('small')
  result.setAttribute('role', 'status')
  let report, reading
  const clear = button('Delete older records…', async () => {
    const days = Number(cutoff.value)
    if (!window.confirm('Delete local agent records older than ' + days + ' days for project ' + report.projectId + '? This includes reviews and saved evaluations. This cannot be undone.')) return
    clear.disabled = true
    try {
      const counts = await request('agent-prune', { projectId: report.projectId, days }, signal)
      result.textContent = Object.entries(counts).map(([name, count]) => count + ' ' + name).join(' · ') + ' deleted'
      await reload()
    } catch (error) { if (!signal.aborted) result.textContent = error.message }
    finally { clear.disabled = false }
  })
  const retention = el('div', 'agent-actions')
  retention.append(cutoff, clear, result)
  storage.append(el('summary', '', 'Project retention'), el('p', '', 'Removes indexed events, reviews, closed subagent runs and evaluation snapshots. Harness sessions, graph history and legacy backups are preserved.'), retention)
  host.append(verdict, tree, cases)
  function showHistory() {
    reading?.abort()
    history.hidden = !report.history?.length
    if (history.hidden) return
    const select = el('select'), body = el('div', 'agent-snapshot')
    select.setAttribute('aria-label', 'Saved evaluation')
    select.append(new Option('Choose a snapshot…', ''))
    for (const row of report.history) select.append(new Option([new Date(row.saved).toLocaleString(), row.suite, row.digest.slice(0, 10)].join(' · '), row.digest))
    select.addEventListener('change', async () => {
      reading?.abort()
      body.replaceChildren()
      if (!select.value) return
      reading = new AbortController()
      const control = AbortSignal.any([signal, reading.signal])
      try {
        const saved = await get('agent-snapshot', { ...query, digest: select.value }, control)
        if (control.aborted) return
        const title = el('div', 'agent-actions')
        title.append(el('strong', '', saved.quality.rubric), badge(saved.quality.status), button('Export snapshot', () => saveReport(saved)))
        body.append(title, el('p', '', saved.quality.summary))
        for (const item of saved.quality.criteria) {
          const now = report.quality.criteria.find(c => c.id === item.id)
          const line = el('div', 'agent-actions')
          line.append(el('span', '', item.title), badge(item.status))
          if (now && now.status !== item.status) line.append(el('small', '', 'Now · ' + now.status))
          body.append(line)
        }
      } catch (error) { if (!control.aborted) body.textContent = error.message }
    })
    history.replaceChildren(el('summary', '', 'Evaluation snapshots · ' + report.history.length), select, body)
  }
  function showScenario(item, previous) {
    const details = el('details', 'agent-scenario'), top = el('summary')
    const aggregate = report.aggregate.find(row => row.fingerprint === item.fingerprint && row.suite === item.suite)
    const base = previous?.scenarios.find(row => row.comparable && item.comparable && row.fingerprint === item.fingerprint && row.suite === item.suite)
    top.append(el('strong', '', item.id + ' v' + item.version), badge(item.status))
    if (base) top.append(el('small', '', 'Base · ' + base.status))
    if (aggregate) {
      const rate = aggregate.passRate == null ? '—' : (aggregate.passRate * 100).toFixed(0) + '%'
      top.append(el('small', '', rate + ' passed · ' + aggregate.total + (aggregate.total === 1 ? ' run · ' : ' runs · ') + aggregate.incomplete + ' incomplete · median ' +
        duration(aggregate.medianMs) + ' · p95 ' + duration(aggregate.p95Ms)))
    }
    details.append(top, el('small', '', item.suite + ' · ' + item.revision.slice(0, 12)))
    for (const row of item.checks) {
      const line = el('div', 'agent-check')
      line.append(badge(row.status), el('strong', '', row.title), el('span', '', row.summary))
      for (const link of row.evidence) {
        const step = report.steps.find(s => s.id === link.stepId)
        if (step) line.append(button('#' + step.seq + ' ' + step.name, () => choose(step), 'agent-link'))
      }
      details.append(line)
    }
    details.open = expanded.has(item.fingerprint)
    details.ontoggle = () => {
      if (details.isConnected) details.open ? expanded.add(item.fingerprint) : expanded.delete(item.fingerprint)
    }
    cases.append(details)
  }
  function update(value, previous) {
    report = value
    const quality = report.quality, top = el('summary')
    top.append(el('strong', '', 'Solution quality'), badge(quality.status), el('span', '', quality.summary),
      el('small', '', quality.passed + '/' + quality.total + ' passed · ' + quality.assessed + ' conclusive'))
    if (previous?.quality.rubric === quality.rubric) top.append(el('small', '', 'Base · ' + previous.quality.status))
    verdict.replaceChildren(top, el('p', '', 'Automatic checks · ' + quality.rubric + '. Human acceptance is independent.'))
    for (const item of quality.criteria) {
      const row = el('div', 'agent-actions')
      row.append(el('span', '', item.title), badge(item.status))
      verdict.append(row)
    }
    for (const note of quality.notes) verdict.append(el('p', '', note))
    cases.replaceChildren()
    if (report.scenarioError) cases.append(el('p', 'error-text', report.scenarioError))
    else if (!report.scenarios.length) {
      verdict.append(el('p', '', report.scenarioCount ? 'No matching scenario for this prompt.' :
        'No scenario recorded for this turn. Define expected links, tests and budgets in .graph-map/scenarios.json before starting a task.'))
    }
    for (const item of report.scenarios) showScenario(item, previous)
    tree.replaceChildren()
    if (report.tree.count) tree.append(renderAgentTree(report.tree, {
      state: treeState,
      selectCall(callId) { const step = report.steps.find(s => s.callId === callId); if (step) choose(step) },
      trajectory: (actionSessionId, callId) => send('ai-infra-graph-trajectory', { actionSessionId, callId }),
    }))
    showHistory()
  }
  return { update, history, storage }
}
