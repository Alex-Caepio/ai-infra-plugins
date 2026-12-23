import { el, button } from './code-links.js'

function badge(status) {
  const node = el('span', 'agent-badge', status)
  node.dataset.status = ({ completed: 'ok', aborted: 'cancelled', refusal: 'denied', blocked: 'denied', 'max-tokens': 'error' })[status] ?? status
  return node
}

function elapsed(row) {
  const ms = row.endedAt == null ? null : row.endedAt - row.startedAt
  return ms == null || ms < 0 ? '—' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s'
}

// Keep expanded turns open through live refreshes. The native disclosure
// controls are keyboard accessible and hidden steps cost no DOM until opened.
export function renderAgentTree(tree, { state = new Set(), selectCall, trajectory } = {}) {
  const panel = el('section', 'agent-tree'), heading = el('div', 'agent-actions')
  heading.append(el('h4', '', 'Subagent execution · ' + tree.count))
  if (tree.partial) heading.append(el('small', '', 'Partial trace'))
  if (tree.running) heading.append(badge('running'))
  panel.append(heading)
  const all = [...tree.runs]
  let start = Infinity, end = 0
  const now = Date.now()
  for (const run of all) {
    start = Math.min(start, run.startedAt)
    end = Math.max(end, run.endedAt ?? (run.status === 'running' ? now : run.startedAt))
    all.push(...run.children)
  }
  const span = Math.max(1, end - start)
  function showTurn(run, turn) {
    const key = run.runId + '/' + turn.turnSeq
    const block = el('details'), summary = el('summary')
    const text = 'Turn #' + turn.turnNumber + ' · ' + (turn.available ? turn.steps.length + ' steps' : 'Steps unavailable')
    summary.append(text, badge(turn.status), el('small', '', elapsed(turn)))
    if (turn.partial) summary.append(el('small', '', 'Partial'))
    block.append(summary)
    function showSteps() {
      if (block.childElementCount > 1) return
      const steps = el('div', 'agent-tree-steps')
      for (const step of turn.steps) {
        const row = el('div'), label = '#' + step.seq + ' · ' + (step.testRunner ? step.testRunner + ' test' : step.name) +
          (step.exitCode == null ? '' : ' · exit ' + step.exitCode)
        const jump = step.callId && trajectory
        const name = jump ? button(label + ' ↗', () => trajectory(run.sessionId, step.callId), 'agent-link') : el('span', '', label)
        if (jump) name.title = 'Open child call in Trajectory'
        row.append(name, el('small', '', elapsed(step)), badge(step.status))
        steps.append(row)
      }
      if (!turn.steps.length) steps.append(el('small', '', turn.available ? 'No model or tool steps yet.' : 'The local log could not be verified.'))
      block.append(steps)
    }
    if (state.has(key)) { block.open = true; showSteps() }
    block.addEventListener('toggle', () => {
      if (block.open) { state.add(key); showSteps() }
      else state.delete(key)
    })
    return block
  }
  function branches(runs, root) {
    const list = el('ol')
    for (const run of runs) {
      const item = el('li'), line = el('div', 'agent-tree-run')
      const label = el('strong', '', (run.name ?? run.sessionId.slice(0, 10)) + ' · ' + run.provider)
      label.title = 'Session ' + run.sessionId + ' · Run ' + run.runId
      const track = el('span', 'agent-track'), fill = el('span')
      fill.style.left = Math.min(99, 100 * (run.startedAt - start) / span) + '%'
      fill.style.width = Math.max(0, 100 * ((run.endedAt ?? (run.status === 'running' ? now : run.startedAt)) - run.startedAt) / span) + '%'
      track.append(fill)
      track.title = 'Started ' + new Date(run.startedAt).toLocaleTimeString()
      line.append(label, track, el('small', '', elapsed(run)), badge(run.status))
      item.append(line)
      const meta = el('div', 'agent-tree-meta')
      const jump = root && selectCall ? () => selectCall(run.callId) : trajectory && (() => trajectory(run.parentSessionId, run.callId))
      if (run.callId && jump) {
        const launch = button(root && selectCall ? 'Show launch' : 'Launch in Trajectory ↗', jump, 'agent-link')
        launch.title = 'Parent call ' + run.callId
        meta.append(launch)
      }
      if (run.origin === 'review') meta.append(el('small', '', run.name?.startsWith('fixer-')?'Graph Map Fixer':run.name?.startsWith('verify-')?'Graph Map Verification Reviewer':'Graph Map AI Reviewer'))
      if (!run.local) meta.append(el('small', '', 'External executor · lifecycle only'))
      else if (!run.turns.length) meta.append(el('small', '', run.status === 'running' ? 'Waiting for first turn…' : 'No local turn recorded'))
      if (meta.childElementCount) item.append(meta)
      const byTurn = new Map()
      for (const child of run.children) {
        if (!byTurn.has(child.parentTurnSeq)) byTurn.set(child.parentTurnSeq, [])
        byTurn.get(child.parentTurnSeq).push(child)
      }
      for (const turn of run.turns) {
        item.append(showTurn(run, turn))
        if (byTurn.has(turn.turnSeq)) item.append(branches(byTurn.get(turn.turnSeq), false))
      }
      list.append(item)
    }
    return list
  }
  panel.append(branches(tree.runs, true))
  return panel
}
