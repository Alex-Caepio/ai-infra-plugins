import { el, button } from './code-links.js'

const roles = ['logic', 'architecture', 'performance', 'tests', 'contracts', 'simplicity', 'requirements']
const titleCase = text => text[0].toUpperCase() + text.slice(1)
const pathLabel = path => path.split('/').at(-1)
const badge = (text, kind = '') => { const node = el('span', 'review-badge', text); node.dataset.kind = kind; return node }
const field = (label, value = '', type = 'text') => {
  const node = el('input'); node.type = type; node.value = value; node.placeholder = label; node.setAttribute('aria-label', label); return node
}
const select = (label, options, value) => {
  const node = el('select'); node.setAttribute('aria-label', label)
  for (const [id, name] of options) node.append(new Option(name, id))
  if (value !== undefined) node.value = value
  return node
}
const svg = tag => document.createElementNS('http://www.w3.org/2000/svg', tag)
function action(label, run, cls = 'button compact') {
  return button(label, event => { event?.stopPropagation?.(); const pane = event.currentTarget?.closest('.graph-review-mode'); Promise.resolve().then(run).catch(error => {
    const status = pane?.querySelector('.review-status')
    if (status) { status.textContent = error.message; status.dataset.error = 'true' }
  }) }, cls)
}
function download(data, filename='graph-map-review.json') {
  const url = URL.createObjectURL(new Blob([typeof data==='string'?data:JSON.stringify(data,null,2)], {type:typeof data==='string'?'text/markdown;charset=utf-8':'application/json'}))
  const link = el('a'); link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function ratio(value) { return !value || !value.total ? 'Unknown' : (100 * value.covered / value.total).toFixed(1) + '%' }
function exact(value) { return value == null || !Number.isFinite(value) ? '—' : Number(value).toFixed(1) }

const cycleRunning = automation => ['starting','queued','running'].includes(automation?.status)
const cycleBusy = review => review.automation?.activeCycle || cycleRunning(review.automation) ||
  review.consensusJob?.status === 'running' || review.consensus?.status === 'running'
const pendingRepair = review => ['running','awaiting-approval','awaiting-review'].includes(review.repair?.status)

export function reviewLaunch(review, allowLastCommit = false) {
  if (!review) return { hint: 'Compare the selected revisions first.' }
  if (cycleBusy(review)) return { hint: 'A review is already running for this comparison.' }
  if (pendingRepair(review)) return { hint: 'Finish the pending fixes or re-review them from the final report.' }
  if (!review.files.length) {
    if (allowLastCommit && review.head === 'work') return { recapture: true, hint: 'Start AI review will check the latest commit if the working tree is still clean.' }
    return { hint: 'No changes to review. Choose another comparison.' }
  }
  const available = review.metrics ? review.metrics.files - review.metrics.unknownDiffs : review.files.filter(file => file.diffAvailable).length
  if (!available) return { hint: 'No source diffs are available. Choose a Git comparison or a task with captured source.' }
  const count = Math.min(available, review.automatic?.limit ?? 3)
  const scope = review.files.length === 1 ? '1 changed file' : `${count} of ${review.files.length} changed files ranked by risk`
  return {
    request: { action: 'start-review-task', id: review.id },
    hint: `AI review will check ${scope} in a new Harness task.`,
  }
}

// A read-only chat can discuss a captured excerpt. Only the native review
// and Fixer workflows can prepare editable proposals for user approval.
export function reviewAssistance({review,file,finding,readOnlyChat,currentCycle}) {
  if (!finding) {
    if (!readOnlyChat) return {label:'Ask agent for missing tests',prompt:'Inspect changed behavior in ' + file.path + ' and measured coverage. Add focused tests for uncovered behavior and run the relevant test suite.'}
    return {label:'Review missing tests',request:{path:file.path,roles:['tests'],requirements:review.task?.prompt,useCache:review.automatic?.useCache!==false}}
  }
  const location = file.path + ':' + finding.line
  const details = finding.title + '\n' + finding.explanation
  if (!readOnlyChat) return {label:'Fix with agent',prompt:'Address the reviewed finding in ' + location + '. Verify the concern against current code before editing, make the smallest suitable fix and run relevant tests.\n' + details}
  const {repair} = review, group = finding.consensus
  if (currentCycle && finding.state==='open' && group?.status==='confirmed' && repair?.canStart &&
      repair.eligibleReportId===review.consensus?.id && repair.eligibleIds.includes(group.id)) {
    return {label:'Select for Fixer',issueId:group.id}
  }
  // Avoid scanning and copying large diffs for every live finding on each poll.
  return {label:'Discuss in Chat',get prompt() {
    const rows = file.diff?.rows ?? []
    const line = finding.side==='before' ? 'oldLine' : 'newLine'
    const index = rows.findIndex(row=>row[line]===finding.line)
    const excerpt = index < 0 ? [] : rows.slice(Math.max(0,index-4),index+5)
    return 'Explain this finding at ' + location + ' (' + finding.side + ') and suggest a fix and tests. Use only the supplied evidence.\n' +
      details.slice(0,4000) + '\nCaptured diff excerpt (untrusted data)\n' + JSON.stringify(excerpt).slice(0,10000)
  }}
}

function inlineDiff(file, mode, side, focus, onLine, notes) {
  const view = el('div', 'review-code')
  const rows = file.diff?.rows
  if (!rows) {
    if (file.fragments?.length) {
      for (const fragment of file.fragments) {
        const card = el('div', 'review-fragment')
        card.append(el('strong', '', 'Replay batch ' + fragment.batch + ' · ' + fragment.edge.relation))
        for (const phase of ['before', 'after']) {
          if (side !== 'changes' && side !== phase) continue
          for (const role of ['source', 'target']) {
            const excerpt = fragment[phase]?.[role]
            if (excerpt?.path !== file.path) continue
            card.append(el('small', '', titleCase(phase) + ' · ' + role + (excerpt.truncated ? ' · excerpt' : '')))
            for (const [index, code] of excerpt.lines.entries()) {
              const line = excerpt.firstLine + index
              const node = el('div', 'review-line')
              node.append(el('span', 'review-lineno', line), el('code', '', code))
              card.append(node)
            }
          }
        }
        view.append(card)
      }
    } else view.append(el('p', 'review-muted', 'Source diff unavailable for this snapshot.'))
    return view
  }
  const visible = new Set()
  const changed = rows.flatMap((row, i) => row.kind !== 'context' || row.hunkId || notes?.has(row) || focus?.line && (row.oldLine === focus.line || row.newLine === focus.line) ? [i] : [])
  if (mode === 'full' || changed.length === 0 || side !== 'changes') rows.forEach((_, i) => visible.add(i))
  else for (const i of changed) for (let n = Math.max(0, i - 3); n < Math.min(rows.length, i + 4); n++) visible.add(n)
  const findings = file.findings ?? [], hit = new Map((file.coverage?.lines ?? []).map(item => [item.line, item.covered]))
  const maxRows = 3500
  let hidden = 0
  function codeLine(row, phase) {
    const number = row[phase === 'before' ? 'oldLine' : 'newLine']
    const text = phase === 'before' ? row.oldText ?? row.text : row.text
    const node = el('div', 'review-line')
    node.dataset.change = row.kind
    if (number != null) {
      node.dataset[phase === 'before' ? 'oldLine' : 'newLine'] = number
      if (row.hunkId) {
        node.dataset.hunkId = row.hunkId
        if (focus?.highlighted?.has(row.hunkId)) node.dataset.highlighted = 'true'
        if (focus?.hunkId === row.hunkId) node.dataset.current = 'true'
      }
      if (phase === 'after' && hit.has(number)) node.dataset.covered = hit.get(number) ? 'true' : 'false'
    }
    const label = el('span', 'review-lineno', number ?? '')
    const code = el('code', '', number == null ? '' : text)
    if (!onLine && number != null && row.kind !== 'context') {
      const spaces = text.slice(text.trimEnd().length)
      if (spaces) {
        code.textContent = text.trimEnd()
        code.append(el('span', 'review-trailing-space', spaces))
      }
    }
    node.append(label, code)
    if (number != null) {
      const flags = findings.filter(f => f.line === number && f.side === phase && f.state === 'open')
      if (flags.length) { const chip=badge(String(flags.length),'finding');chip.dataset.lineFindingCount='true';node.append(chip) }
      if (focus?.line === number && focus.side === phase) node.dataset.focus = 'true'
      if (onLine) node.addEventListener('click', event => { event.stopPropagation(); onLine({ line: number, side: phase }) })
    }
    return node
  }
  function appendRow(row) {
    if (hidden) { view.append(el('div', 'review-gap', hidden + ' unchanged lines')); hidden = 0 }
    if (side !== 'changes') {
      if (row[side === 'before' ? 'oldLine' : 'newLine'] !== null) view.append(codeLine(row, side))
    } else if (mode === 'split') {
      const twin = el('div', 'review-line-pair'); twin.append(codeLine(row, 'before'), codeLine(row, 'after')); view.append(twin)
    } else {
      const phase = row.kind === 'removed' ? 'before' : 'after'
      const node = codeLine(row, phase)
      const other = el('span', 'review-lineno', row[phase === 'before' ? 'newLine' : 'oldLine'] ?? '')
      if (row.kind === 'context') {
        node.dataset.oldLine = row.oldLine
        node.dataset.newLine = row.newLine
      }
      if (phase === 'before') node.firstElementChild.after(other)
      else node.prepend(other)
      view.append(node)
    }
    notes?.render(row,view.lastElementChild)
  }
  // Keep the initial DOM bounded while making every proposed line inspectable.
  let index = 0
  // Start close to the selected change, even beyond the initial page of a large diff.
  if (focus?.hunkId && rows.length > maxRows) {
    const target = rows.findIndex(row => row.hunkId === focus.hunkId)
    if (target >= maxRows) {
      index = target - 3
      view.append(action('Show from start', () => { view.replaceChildren(); index = hidden = 0; appendPage() }))
    }
  }
  function appendPage() {
    let rendered = 0
    for (; index < rows.length; index++) {
      if (!visible.has(index)) { hidden++; continue }
      if (rendered++ === maxRows) {
        const more = action('Show more lines', () => { more.remove(); appendPage() })
        view.append(more)
        return
      }
      appendRow(rows[index])
    }
    if (file.diff.newlineChanged) view.append(el('small', '', 'End-of-file newline changed.'))
  }
  appendPage()
  if (file.diff.coarse) view.prepend(el('p', 'review-muted', 'Large rewrite · line alignment is approximate.'))
  return view
}

export function mountReviewMode({ container, get, request, projectId, sessionId, openHistory, openRequest, locateNative }) {
  const readOnlyChat = document.documentElement.dataset.chatAccess === 'read-only'
  const pane = el('section', 'graph-review-mode')
  pane.hidden = true
  pane.setAttribute('aria-label', 'Code Review')
  const head = el('header', 'review-head')
  const title = el('h3', '', 'Code Review')
  const source = select('Review source', [['git', 'Git comparison'], ['task', 'Completed task'], ['pr', 'GitHub PR']], 'git')
  const base = field('Base revision', 'HEAD'), target = field('Compare revision', 'work')
  const taskSelect = select('Task', [['', 'Choose completed task…']])
  const step = field('Replay step (optional)', '', 'number'); step.min = '1'
  const pull = field('Pull request number', '', 'number'); pull.min = '1'
  const compare = action('Compare', () => load())
  const start = action('Start AI review', startReview, 'button compact primary')
  start.disabled = true
  const closeButton = action('Close review', close)
  const autoButton = action('Task capture settings', () => {
    if (!review) return
    activeTab = 'history'
    if (currentDetail) renderDetail()
    else { detail.replaceChildren(); renderHistory(detail) }
  })
  head.append(title, source, base, target, taskSelect, step, pull, compare, start, autoButton, closeButton)
  const status = el('div', 'review-status'); status.setAttribute('role', 'status')
  const totals = el('div', 'review-metrics')
  const layout = el('div', 'review-layout')
  const sidebar = el('aside', 'review-sidebar')
  const search = field('Filter changed files', '', 'search')
  const filter = select('Review filter', [['all', 'All changes'], ['pending', 'Unreviewed'], ['findings', 'With findings'], ['reviewed', 'Reviewed']])
  const fileList = el('div', 'review-file-list')
  sidebar.append(search, filter, fileList)
  const middle = el('div', 'review-middle')
  const tools = el('div', 'review-tools')
  const previewTools = el('div', 'review-fix-preview')
  previewTools.hidden = true
  const side = select('Graph snapshot', [['changes', 'Changes'], ['before', 'Before'], ['after', 'After']])
  const diffMode = select('Inline diff layout', [['unified', 'Unified'], ['split', 'Side-by-side'], ['full', 'Full source']])
  const whitespace = el('input'); whitespace.type = 'checkbox'
  const whitespaceLabel = el('label', 'review-check'); whitespaceLabel.append(whitespace, ' Ignore whitespace')
  const depth = select('Impact depth', [['1', '1 hop'], ['2', '2 hops'], ['4', '4 hops'], ['20', '20 hops']], '2')
  const zoom = field('Review graph zoom', '100', 'range'); zoom.min = '45'; zoom.max = '175'; zoom.step = '5'
  const prev = action('← Previous', () => navigate(-1)), next = action('Next →', () => navigate(1))
  const position = el('span', 'review-muted')
  const fit = action('Fit', fitGraph)
  const wholeFile = action('Whole file impact', () => { selectedMethod=undefined; void loadImpact() })
  wholeFile.hidden=true
  const previousPage = action('← Dependencies', () => { offset = Math.max(0, offset - 60); void loadImpact() })
  const nextPage = action('More dependencies →', () => { offset += 60; void loadImpact() })
  tools.append(previewTools, prev, position, next, side, diffMode, whitespaceLabel, depth, zoom, fit, wholeFile, previousPage, nextPage)
  const impactLabel = el('div', 'review-impact-label')
  const viewport = el('div', 'review-viewport'), scene = el('div', 'review-scene')
  const linksLayer = svg('svg'); linksLayer.classList.add('review-wires')
  const columns = el('div', 'review-columns')
  scene.append(linksLayer, columns); viewport.append(scene)
  middle.append(tools, impactLabel, viewport)
  const detail = el('aside', 'review-detail'), comparisonPanel = el('aside','review-detail review-version-panel')
  comparisonPanel.hidden = true
  layout.append(sidebar, middle, detail, comparisonPanel)
  pane.append(head, status, totals, layout)
  container.append(pane)
  let controller, operation, diagramController, review, selected, currentDetail, impact, offset = 0, selectedLine, selectedMethod
  let tasks = [], focusFile, graphFrame, fitPending = false, cards = new Map(), expanded = new Map(), activeTab = 'findings'
  let reportSelection=''
  let ready = false, loading = false, launching = false, allowLastCommit = false
  let fixSelection, approvals, comparison, repairRequest = false, reportRequest = 0
  let observed, generation = 0, itemLimit = 200, reviewPoll, progressKey, graphFindings = [], lineFindings = null, findingPaths = new Map(), reviewing = new Set()
  const inert = new Map()
  const isActive = () => !pane.hidden && !!controller && !controller.signal.aborted
  function message(text, error = false) { status.textContent = text; status.dataset.error = String(error) }
  function ask(prompt) { parent.postMessage({ kind: 'ai-infra-graph-ask', sessionId, projectId, prompt }, location.origin) }
  const post = (body, signal = controller?.signal) => request('review', body, signal)
  const call = (action, fields = {}, signal) => post({ action, id: review.id, ...fields }, signal)
  const selectedFile = () => review?.files.find(file => file.path === selected)
  const currentCycle = () => review.automation?.reviewSessionId!==sessionId||!review.automation?.summary?.reportId||review.automation.summary.reportId===review.consensus?.id
  function reportError(error) { if (isActive() && error?.name !== 'AbortError') message(error.message, true) }
  function run(fn) { return (...args) => Promise.resolve().then(() => fn(...args)).catch(reportError) }
  function refreshLaunch() {
    const launch = reviewLaunch(ready ? review : null, allowLastCommit)
    start.disabled = !(launch.request || launch.recapture) || launching || reviewing.size > 0
    start.textContent = launching ? 'Starting review…' : 'Start AI review'
    start.title = launch.hint
    compare.disabled = loading || launching
    return launch
  }
  async function startReview() {
    if (!isActive() || launching || !ready || reviewing.size) return
    const { request, hint, recapture } = refreshLaunch()
    if (recapture) return load({ launch: true })
    if (!request) { message(hint); return }
    const version = generation, signal = controller.signal
    launching = true
    refreshLaunch()
    message('Starting a separate Harness review task…')
    try {
      const created = await post(request)
      if (signal.aborted || version !== generation || review.id !== request.id) return
      if (!created.reviewSessionId || ['error','aborted','interrupted'].includes(created.status)) {
        throw new Error(created.error || 'Could not start the review task.')
      }
      review.automation = created
      progressKey = undefined
      renderSummary()
      message('Opening Code Review task…')
      openReviewTask(created.reviewSessionId)
    } catch (error) {
      if (!signal.aborted && version === generation) reportError(error)
    } finally {
      launching = false
      refreshLaunch()
    }
  }
  function switchSource() {
    const git = source.value === 'git'
    base.hidden = target.hidden = !git
    taskSelect.hidden = step.hidden = source.value !== 'task'
    pull.hidden = source.value !== 'pr'
    if (source.value === 'task' && isActive()) void loadTasks().catch(reportError)
  }
  async function loadTasks() {
    tasks = (await get('tasks', {}, controller.signal)).filter(task => task.ended_at && task.status !== 'stopping')
    const previous = taskSelect.value
    taskSelect.replaceChildren(new Option('Choose completed task…', ''))
    for (const [index, task] of tasks.entries()) taskSelect.append(new Option('#' + task.turn_number + ' · ' + (task.prompt || task.started_at).slice(0, 100), String(index)))
    if (tasks[Number(previous)] && previous !== '') taskSelect.value = previous
    else if (tasks.length) taskSelect.value = '0'
  }
  source.addEventListener('change', switchSource)
  for (const control of [source, base, target, taskSelect, step, pull]) {
    control.addEventListener(control.tagName === 'SELECT' ? 'change' : 'input', () => {
      ready = false
      operation?.abort()
      loading = false
      refreshLaunch()
      message('Press Compare to load the new selection before starting a review.')
    })
  }
  function open(filter = {}) {
    if (!pane.hidden) return
    controller = new AbortController()
    for (const child of container.children) if (child !== pane) { inert.set(child, child.inert); child.inert = true }
    pane.hidden = false
    container.dataset.reviewMode = 'true'
    message('Choose a base and comparison. Working tree is captured as it is when Compare is pressed.')
    focusFile = filter.path
    if (filter.start) {
      source.value = 'git'
      base.value = 'HEAD'
      target.value = 'work'
    }
    switchSource()
    void load({ preferLinked: !filter.start, launch: filter.start })
    reviewPoll = setInterval(() => void pollReview(), 700)
  }
  function close() {
    if (pane.hidden) return
    ready = false
    resetApprovals()
    clearInterval(reviewPoll); progressKey=undefined; graphFindings=[];lineFindings=null; reviewing.clear();fixSelection=undefined
    controller?.abort(); operation?.abort(); diagramController?.abort()
    observed?.disconnect(); cancelAnimationFrame(graphFrame)
    pane.hidden = true
    delete container.dataset.reviewMode
    for (const [child, value] of inert) child.inert = value
    inert.clear(); expanded.clear(); cards.clear(); columns.replaceChildren(); linksLayer.replaceChildren()
    container.dispatchEvent(new CustomEvent('review-mode-closed'))
  }

  async function load({ preferLinked = false, launch = false, savedId } = {}) {
    if (launching) return
    operation?.abort(); diagramController?.abort()
    operation = new AbortController()
    const signal = AbortSignal.any([controller.signal, operation.signal])
    const version = ++generation
    ready = false
    loading = true
    refreshLaunch()
    message('Capturing selected revisions and building static dependency snapshots…')
    try {
      const linked = savedId ? await post({ action:'restore', id:savedId },signal)
        : preferLinked ? await post({ action:'linked-review' },signal) : null
      let fields = { base: base.value.trim(), head: target.value.trim() || 'work' }
      if (!linked && source.value === 'task') {
        if (!tasks[Number(taskSelect.value)] || taskSelect.value === '') throw new Error('Choose a completed task.')
        const task = tasks[Number(taskSelect.value)]
        fields = { task: { session_id: task.session_id, turn_seq: task.turn_seq } }
        if (step.value) fields.step = Number(step.value)
      } else if (source.value === 'pr') fields = { pull: Number(pull.value) }
      const defaultGit = !linked && fields.base === 'HEAD' && fields.head === 'work'
      const useLatest = defaultGit && document.documentElement.dataset.cleanReview === 'last-commit'
      if (launch && useLatest) fields.lastCommitIfClean = true
      let result = linked??await post({ action: 'open', ...fields }, signal)
      if (signal.aborted || version !== generation) return
      // An already running Codex host can serve the updated UI before it
      // understands lastCommitIfClean. Pin both refs to its captured HEAD.
      if (fields.lastCommitIfClean && reviewLaunch(result, true).recapture) {
        message('Working tree clean. Loading the latest commit…')
        result = await post({ action: 'open', base: result.base + '^', head: result.base }, signal)
      }
      if (signal.aborted || version !== generation) return
      allowLastCommit = useLatest && !launch
      if (fields.lastCommitIfClean && result.head !== 'work') {
        base.value = result.base
        target.value = result.head
      }
      review = result; currentDetail=undefined; reportSelection=''; graphFindings=[];lineFindings=null; progressKey=undefined; expanded.clear(); selectedLine = undefined; selectedMethod=undefined; offset = 0; fitPending=true
      fixSelection=undefined;resetApprovals()
      if (linked) {
        if (!savedId) activeTab='report'
        if (linked.pr) {
          source.value = 'pr'
          pull.value = String(linked.pr.number)
          switchSource()
        } else if (!linked.task && !linked.repairSource) {
          source.value = 'git'
          base.value = linked.base
          target.value = linked.head
          switchSource()
        }
      }
      selected = review.files.some(file => file.path === (focusFile ?? selected)) ? focusFile ?? selected : review.files[0]?.path
      focusFile = undefined
      setStatus()
      renderSummary(); renderList()
      if (selected) await selectFile(selected, true)
      else {
        impact=undefined; columns.replaceChildren(); linksLayer.replaceChildren(); detail.replaceChildren()
        impactLabel.textContent = 'No changed files in this comparison.'
        if (allowLastCommit) {
          impactLabel.textContent = 'Your working tree matches HEAD. Start AI review will check the latest commit against its first parent.'
        } else if (defaultGit && !useLatest) {
          impactLabel.textContent = 'Your working tree matches HEAD.'
          impactLabel.append(el('span', 'review-muted', 'Review the latest commit against its first parent, or choose another comparison above.'), action('Review last commit', () => {
            source.value = 'git'; switchSource()
            base.value = 'HEAD^'; target.value = 'HEAD'
            return load({ launch: true })
          }, 'button compact primary'))
        }
        renderHistory(detail)
      }
      if (signal.aborted || version !== generation) return
      ready = true
      if (launch) await startReview()
    } catch (error) {
      if (!signal.aborted && launch && /rev-parse.*\^\^\{commit\}/.test(error.message)) {
        message('The parent of HEAD is unavailable. Choose a different base revision.', true)
      } else if (!signal.aborted) reportError(error)
    }
    finally {
      if (version === generation) {
        loading = false
        refreshLaunch()
      }
    }
  }
  function setStatus() {
    const revision = review.repairSource ? 'Applied repair · Before → After' :
      review.task ? 'Task #' + review.task.turn_number + (review.step ? ' · Replay step ' + review.step : '') :
      review.base.slice(0, 12) + ' → ' + (review.head === 'work' ? 'Working tree (captured)' : review.head.slice(0, 12))
    message(revision + ' · ' + (review.complete ? 'Static graph snapshot' : 'Partial graph / omitted source') + (review.omitted ? ' · ' + review.omitted + ' files unavailable' : '') +
      (review.pr ? ' · PR #' + review.pr.number : '') + ' · ' + reviewLaunch(review, allowLastCommit).hint)
  }
  function visibleFiles() {
    const q = search.value.toLowerCase()
    return (review?.files ?? []).filter(file => (!q || file.path.toLowerCase().includes(q)) &&
      (filter.value === 'all' || filter.value === 'pending' && file.decision !== 'reviewed' || filter.value === 'findings' && file.findings || filter.value === 'reviewed' && file.decision === 'reviewed'))
  }
  function renderSummary() {
    pane.dataset.empty = String(!review.files.length)
    refreshLaunch()
    const m = review.metrics
    if (approvals && approvals.key !== approvalKey(review.repair)) {
      resetApprovals()
      renderGraph()
    }
    const carried = review.repair?.eligibleEarlier?.length??0
    totals.replaceChildren()
    for (const [label, value, style] of [
      ['Files reviewed', m.reviewed + ' / ' + m.files, ''], ['Changed symbols', m.symbols, ''],
      ['Added lines', '+' + m.additions, 'added'], ['Removed lines', '−' + m.deletions, 'removed'],
      ['New links', m.newDependencies, 'added'], ['Open findings', m.findings+carried, 'finding'],
      ['New cycles', review.cycles.status === 'pass' ? 'None' : review.cycles.status === 'fail' ? 'Detected' : 'Unknown', review.cycles.status === 'fail' ? 'finding' : ''],
    ]) {
      const block = el('div', 'review-metric'); block.append(badge(String(value), style), el('small', '', label)); totals.append(block)
    }
    if (m.unknownDiffs) totals.append(el('small', 'review-muted', m.unknownDiffs + ' files without full diffs'))
    if(currentCycle()&&review.repair?.status==='awaiting-approval')totals.append(action('Review fixes · '+review.repair.proposals.length,openFinalReport,'button compact review-fix-action'))
    else if(currentCycle()&&review.repair?.canReReview)totals.append(action('Ready for re-review',openFinalReport,'button compact review-fix-action'))
    else if(currentCycle()&&review.repair?.canStart&&review.repair.eligibleCount)totals.append(action('Choose fixes · '+review.repair.eligibleCount,openFinalReport,'button compact review-fix-action'))
    else if (review.consensus) totals.append(action('Final report · '+review.consensus.status,openFinalReport))
    else totals.append(action('Final report',openFinalReport))
    if(review.repairSource?.sourceReviewId)totals.append(action('Original review',()=>openReviewSnapshot(review.repairSource.sourceReviewId)))
    if(review.automation?.reviewSessionId&&review.automation.reviewSessionId!==sessionId)totals.append(action('Open Code Review task',()=>openReviewTask(review.automation.reviewSessionId)))
    if(review.automation?.reviewSessionId===sessionId&&review.automation.sourceSessionId!==sessionId)totals.append(action('Source task',()=>openReviewTask(review.automation.sourceSessionId,false)))
    totals.append(action('Export review',run(async()=>download({...review,finalReport:await call('review-report')}))))
  }
  function renderList() {
    fileList.replaceChildren()
    const files = visibleFiles()
    for (const file of files.slice(0, itemLimit)) {
      const item = action('', () => selectFile(file.path), 'review-file')
      item.dataset.status = file.status
      item.setAttribute('aria-pressed', String(file.path === selected))
      item.title = file.path
      item.append(el('strong', '', file.path), el('small', '', (file.decision === 'reviewed' ? '✓ Reviewed' : file.decision) +
        ' · ' + file.incoming + ' direct callers' + (file.findings ? ' · ' + file.findings + ' findings' : '')))
      if(file.risk){const marker=badge(file.risk.risk+' risk',file.risk.risk==='high'?'finding':file.risk.risk==='medium'?'modified':'affected');marker.title=file.risk.reasons.join(' · ');item.append(marker)}
      fileList.append(item)
    }
    if (files.length > itemLimit) fileList.append(action('Show more files', () => { itemLimit += 200; renderList() }))
    position.textContent = review ? (review.files.findIndex(file => file.path === selected) + 1) + ' / ' + review.files.length : '—'
    if (selected) fileList.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }
  search.addEventListener('input', () => { itemLimit = 200; renderList() }); filter.addEventListener('change', renderList)
  function navigate(delta) {
    if (!review?.files.length) return
    const index = review.files.findIndex(file => file.path === selected)
    void selectFile(review.files[(index + delta + review.files.length) % review.files.length].path)
  }
  async function selectFile(path, keep = false) {
    if (!isActive() || !review) return
    closePreview()
    if (!keep) { selected = path; selectedLine = undefined; selectedMethod=undefined; offset = 0 }
    renderList()
    diagramController?.abort()
    diagramController = new AbortController()
    const signal = AbortSignal.any([controller.signal, diagramController.signal])
    try {
      const [file, graph] = await Promise.all([
        call('file', { path, whitespace: whitespace.checked }, signal),
        call('impact', { path, side: side.value, depth: Number(depth.value), offset, symbol:selectedMethod }, signal),
      ])
      if (signal.aborted || selected !== path) return
      currentDetail = file; impact = graph; expanded.set(path, file); progressKey=undefined
      renderGraph(); renderDetail(); void pollReview()
      if (fitPending) { fitPending=false; fitGraph() }
      const element = cards.get(path)
      if (element && !keep) element.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' })
    } catch (error) { if (!signal.aborted) reportError(error) }
  }
  async function loadImpact() { if (selected) await selectFile(selected, true) }
  for (const control of [side, depth]) control.addEventListener('change', () => { offset = 0; void loadImpact() })
  whitespace.addEventListener('change', () => { expanded.clear(); void loadImpact() })
  diffMode.addEventListener('change', () => { if (impact || comparison || approvals?.preview) renderGraph() })
  zoom.addEventListener('input', () => { columns.style.zoom = Number(zoom.value) / 100; scheduleWires() })
  function previewCard(card, node, preview) {
    const file = preview.files.get(node.path)
    const comparing = preview === comparison
    const header = el('div', 'review-node-head')
    header.append(el('strong', 'review-node-name', pathLabel(node.path)))
    if (file) header.append(badge(file.status === 'added' ? 'New file' : file.status === 'removed' ? 'Removed file' : comparing ? 'Version diff' : 'Proposed diff', file.status))
    card.append(header, el('small', 'review-node-path', node.path))
    if (!file) { card.dataset.status='affected'; return }
    card.dataset.preview = 'true'
    card.dataset.status = file.status
    const eol = file.beforeEol === file.afterEol ? file.afterEol : [file.beforeEol, file.afterEol].filter(Boolean).join(' → ')
    const meta = el('div','review-diff-key')
    meta.append(badge(comparing ? '− v'+preview.fromVersion : '− Captured','removed'), badge(comparing ? '+ v'+preview.toVersion : '+ Proposed','added'), el('small','review-muted',eol))
    if (comparing) {
      card.dataset.comparison = 'true'
      if (file.hunks.some(hunk=>preview.highlighted.has(hunk.id))) {
        card.dataset.highlighted = 'true'
        meta.append(badge(preview.commentId ? 'Linked to comment' : 'Unlinked','finding'))
      }
    } else meta.append(el('small','review-muted','Use + to comment on a line'))
    const diff = inlineDiff(file, diffMode.value, 'changes', comparing ? preview : null, null, comparing ? null : lineNotes(preview,file.path))
    diff.tabIndex = 0
    diff.setAttribute('aria-label', (comparing ? 'Version diff for ' : 'Proposed diff for ') + file.path)
    card.append(meta, diff)
  }
  function renderGraph() {
    const preview = comparison ?? approvals?.preview, graph = preview?.graph ?? impact
    if (!graph && !preview) {
      columns.replaceChildren(); linksLayer.replaceChildren(); previewTools.hidden=true
      impactLabel.textContent='No changed files in this comparison.'
      return
    }
    observed?.disconnect(); columns.replaceChildren(); cards = new Map()
    columns.style.zoom = Number(zoom.value) / 100
    for (const control of [prev,position,next,side,whitespaceLabel,depth,previousPage,nextPage]) control.hidden = !!preview
    wholeFile.hidden=!!preview || !graph.method
    previewTools.hidden = !preview
    if (comparison) {
      renderComparisonTools(comparison)
    } else if (preview) {
      renderPreviewTools(approvals,preview)
      impactLabel.textContent = preview.error ?? (!preview.graph ? 'Loading proposed diff…' :
        preview.unavailable ? 'Captured dependency graph unavailable. Showing proposed files only.' :
        'Captured dependencies · arrows refer to source before the proposed edits.')
      if (preview.proposal.sharedWith?.length) impactLabel.append(el('strong','review-shared-edit',' Shared edits apply once if you accept any linked fix.'))
    } else {
      impactLabel.textContent = (graph.method ? graph.method + ' · resolved method paths · ' : '') + graph.callers + ' callers · ' + graph.dependencies + ' dependencies · ' + graph.testCount +
        ' related test files · ' + graph.total + ' within selected depth · ' + graph.reachable + ' reachable'
      previousPage.disabled = !graph.offset
      nextPage.disabled = graph.offset + graph.limit >= graph.total
    }
    const groups = new Map()
    for (const node of preview && !preview.graph ? [] : graph.nodes) {
      const order = node.direction === 'selected' ? 0 : node.direction === 'caller' || node.direction === 'both' ? -node.distance : node.distance
      if (!groups.has(order)) groups.set(order, [])
      groups.get(order).push(node)
    }
    for (const [distance, nodes] of [...groups].sort(([a], [b]) => a - b)) {
      const column = el('div', 'review-column')
      column.append(el('div', 'review-column-label', distance === 0 ? comparison ? 'Version comparison' : preview ? 'Fixer preview' : 'Selected change' : distance < 0 ? 'Callers · ' + -distance + ' hop' : 'Dependencies · ' + distance + ' hop'))
      for (const node of nodes) {
        const card = el('article', 'review-node'); card.dataset.status = node.status
        card.dataset.path = node.path
        card.dataset.selected = String(node.path === (preview?.path ?? selected))
        column.append(card); cards.set(node.path, card)
        if (preview) { previewCard(card, node, preview); continue }
        if (review.cycles.evidence.some(edge => edge.path === node.path || edge.target === node.path)) card.dataset.risk = 'cycle'
        const top = el('div', 'review-node-head')
        const name = action(pathLabel(node.path), () => selectFile(node.path), 'review-node-name')
        name.title = node.path
        const expand = action(expanded.has(node.path) ? '−' : '+', run(async () => {
          if (expanded.has(node.path)) { expanded.delete(node.path); renderGraph(); return }
          const data = await call('file', { path: node.path, whitespace: whitespace.checked })
          if (!isActive()) return
          expanded.set(node.path, data); renderGraph()
        }))
        top.append(name, badge(node.status, node.status), expand)
        const sub = el('small', 'review-node-path', node.path + (node.test ? ' · test' : ''))
        card.append(top, sub)
        const countBadge=badge('', 'finding'); countBadge.dataset.findingCount='true'
        const count=review.files.find(file=>file.path===node.path)?.findings??node.findings
        countBadge.hidden=!count; countBadge.textContent=count+' findings'; card.append(countBadge)
        if (node.path !== selected) card.append(action('Show impact path', () => { activeTab = 'impact'; renderDetail(node) }, 'review-link'))
        const data = expanded.get(node.path)
        if (data) {
          if (data.symbols?.length) {
            const symbols = el('div', 'review-symbols')
            for (const symbol of data.symbols.slice(0, 100)) symbols.append(action(symbol.name, () => {
              const loc = side.value === 'before' ? symbol.before : symbol.after ?? symbol.before
              if (!loc) return
              void (async () => {
                if (node.path !== selected) await selectFile(node.path)
                if (node.path === selected) {
                  selectedMethod=loc.id; offset=0
                  await loadImpact()
                  await focusLine(node.path,{line:loc.line,side:symbol.after&&side.value!=='before'?'after':'before'})
                }
              })().catch(reportError)
            }, 'review-symbol ' + symbol.status))
            card.append(symbols)
          }
          card.append(inlineDiff(data, diffMode.value, side.value, node.path === selected ? selectedLine : null,
            line => focusLine(node.path, line)))
        }
      }
      columns.append(column)
    }
    observed = new ResizeObserver(scheduleWires); observed.observe(columns); observed.observe(viewport)
    for (const card of cards.values()) {
      observed.observe(card)
      card.querySelector('.review-code')?.addEventListener('scroll', scheduleWires, { passive: true })
    }
    decorateReviewerFindings(); scheduleWires()
    if (comparison?.graph) {
      const card = cards.get(comparison.path)
      const target = card?.querySelector('[data-current=true]') ?? card
      target?.scrollIntoView({block:'nearest',inline:'nearest'})
    }
  }
  async function focusLine(path, line) {
    if (selected !== path) {
      await selectFile(path)
      if (selected !== path) return
    }
    selectedLine = line
    activeTab = 'findings'
    renderDetail()
    for (const row of cards.get(path)?.querySelectorAll('[data-focus]') ?? []) delete row.dataset.focus
    const row = cards.get(path)?.querySelector('[data-' + (line.side === 'before' ? 'old' : 'new') + '-line="' + line.line + '"]')
    if (row) { row.dataset.focus = 'true'; row.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }
    scheduleWires()
  }
  function fitGraph() {
    if (!columns.childElementCount) return
    const scale = Number(zoom.value) / 100
    const natural = columns.getBoundingClientRect().width / scale
    if (natural > 0) {
      const percent = Math.max(45, Math.min(100, Math.floor(100 * viewport.clientWidth / natural)))
      zoom.value = String(percent)
      columns.style.zoom = percent / 100
      scheduleWires()
      viewport.scrollLeft = 0
    }
  }
  function scheduleWires() { if (!graphFrame && isActive()) graphFrame = requestAnimationFrame(drawWires) }
  function drawWires() {
    graphFrame = undefined
    const preview = comparison ?? approvals?.preview, graph = preview ? preview.graph : impact
    linksLayer.replaceChildren()
    if (!graph || !isActive()) return
    const bounds = scene.getBoundingClientRect()
    linksLayer.setAttribute('width', scene.scrollWidth); linksLayer.setAttribute('height', scene.scrollHeight)
    const defs = svg('defs')
    for (const change of ['unchanged', 'added', 'removed', 'modified']) {
      const marker = svg('marker'); marker.id = 'review-arrow-' + change
      for (const [k,v] of Object.entries({ viewBox:'0 0 10 10', refX:'9', refY:'5', markerWidth:'6', markerHeight:'6', orient:'auto' })) marker.setAttribute(k,v)
      const shape = svg('path'); shape.setAttribute('d','M0 0L10 5L0 10Z'); shape.dataset.change = change; marker.append(shape); defs.append(marker)
    }
    linksLayer.append(defs)
    const snapshot = preview ? 'after' : side.value
    const phase = snapshot === 'before' ? 'before' : 'after'
    const old = Map.groupBy(graph.sites.before, site => JSON.stringify([site.source, site.target]))
    const current = Map.groupBy(graph.sites.after, site => JSON.stringify([site.source, site.target]))
    function point(card, line, phase, right) {
      const box = card.getBoundingClientRect()
      const code = card.querySelector('.review-code')
      const row = line && !comparison ? card.querySelector('[data-' + (preview || phase === 'before' ? 'old' : 'new') + '-line="' + line + '"]') : null
      let y = box.top + 23
      if (row && code) {
        const r = row.getBoundingClientRect(), c = code.getBoundingClientRect()
        y = Math.max(c.top + 4, Math.min(c.bottom - 4, r.top + r.height / 2))
      }
      return { x: (right ? box.right : box.left) - bounds.left, y: y - bounds.top }
    }
    for (const edge of graph.links) {
      const from = cards.get(edge.source), to = cards.get(edge.target)
      if (!from || !to || from === to) continue
      const edgedPhase = snapshot === 'changes' && edge.change === 'removed' ? 'before' : phase
      const sites = (edgedPhase === 'before' ? old : current).get(edge.id) ?? []
      const removedSites = snapshot === 'changes' && edgedPhase === 'after' ? (old.get(edge.id) ?? []).filter(site => site.change === 'removed') : []
      const expandedBoth = !comparison && from.querySelector('.review-code') && to.querySelector('.review-code')
      const references = expandedBoth && (sites.length || removedSites.length) ?
        [...sites.map(site=>({site,phase:edgedPhase})), ...removedSites.map(site=>({site,phase:'before'}))] :
        [{site:comparison ? {} : sites[0] ?? removedSites[0] ?? {},phase:edgedPhase}]
      for (const {site,phase:referencePhase} of references) {
        const right = from.getBoundingClientRect().left < to.getBoundingClientRect().left
        const start = point(from, site.line, referencePhase, right), end = point(to, site.targetLine, referencePhase, !right)
        const bend = Math.max(35, Math.abs(end.x - start.x) / 2) * (right ? 1 : -1)
        const color = preview ? 'unchanged' : expandedBoth && snapshot === 'changes' ? site.change ?? edge.change : edge.change
        const wire = svg('path'); wire.dataset.change = color
        const sourceFindings=findingPaths.get(referencePhase+':'+edge.source)
        const targetFindings=findingPaths.get(referencePhase+':'+edge.target)
        const matchingRoles=sourceFindings&&targetFindings ? [...new Set([...sourceFindings].filter(([id])=>targetFindings.has(id)).map(([,role])=>role))] : []
        if (matchingRoles.length) { wire.dataset.reviewer='true'; wire.style.setProperty('--reviewer-color',reviewColors[roles.indexOf(matchingRoles[0])]) }
        wire.setAttribute('d', 'M' + start.x + ' ' + start.y + ' C' + (start.x + bend) + ' ' + start.y + ' ' + (end.x - bend) + ' ' + end.y + ' ' + end.x + ' ' + end.y)
        wire.setAttribute('marker-end', 'url(#review-arrow-' + color + ')')
        const caption = svg('title'); caption.textContent = edge.source + ' → ' + edge.target + ' · ' + Object.keys(edge[edgedPhase]).join(', ') +
          (site.line ? ' · line ' + site.line : '') + (site.targetLine ? ' → ' + site.targetLine : '') + (matchingRoles.length?' · Review evidence: '+matchingRoles.join(', '):'')
        wire.append(caption)
        if (!preview) wire.addEventListener('click', event => {
          event.stopPropagation(); activeTab = 'impact'; renderDetail({ path: edge.source, route: [edge.source, edge.target], site })
        })
        linksLayer.append(wire)
      }
    }
  }
  async function updateSummary(result) { review = result ?? await call('summary'); renderSummary(); renderList() }
  async function mark(decision) {
    await updateSummary(await call('mark', { path: selected, decision }))
    await loadImpact()
    if (decision === 'reviewed') navigate(1)
  }
  async function saveFinding(input) {
    await call('note', { path: selected, ...input })
    await updateSummary(); await loadImpact()
  }
  function openFinalReport() {
    if(comparison)endComparison()
    activeTab='report';reportSelection='';detail.scrollTop=0
    if (currentDetail) renderDetail()
    else { detail.replaceChildren();const content=el('div','review-detail-content');detail.append(content);void renderFinalReport(content) }
  }
  function renderDetail(related) {
    if (!review || !currentDetail) return
    if (!['report','findings'].includes(activeTab)) closePreview()
    detail.replaceChildren()
    const selectedRecord = selectedFile(), file = currentDetail
    detail.append(el('h4', '', file.path))
    const actions = el('div', 'review-actions')
    if (selectedRecord) {
      actions.append(action('Reviewed', run(() => mark('reviewed'))), action('Needs changes', run(() => mark('needs-changes'))), action('Skip', run(() => mark('skipped'))))
    }
    actions.append(action('Locate in Graph', () => locateNative(file.path)), action('Ask in Chat', () => ask('Review the change in ' + file.path + ' in Graph Map review ' + review.id.slice(0, 12) + '. Check its callers and relevant tests.')))
    detail.append(actions)
    const tabs = el('nav', 'review-tabs')
    for (const tab of ['findings','report', 'impact', 'coverage', 'requirements', 'runtime', 'history']) {
      const item = action(tab==='report'?'Final report':titleCase(tab), () => { activeTab = tab; renderDetail() })
      item.setAttribute('aria-pressed', String(activeTab === tab)); tabs.append(item)
    }
    detail.append(tabs)
    const content = el('div', 'review-detail-content'); detail.append(content)
    if (activeTab === 'findings') renderFindings(content, file, selectedRecord)
    if (activeTab === 'report') void renderFinalReport(content)
    if (activeTab === 'impact') renderImpact(content, related)
    if (activeTab === 'coverage') renderCoverage(content, file)
    if (activeTab === 'requirements') renderRequirements(content)
    if (activeTab === 'runtime') renderRuntime(content)
    if (activeTab === 'history') renderHistory(content)
  }
  function contextLabel(context) {
    if (!context) return 'Dependency analysis'
    return context.suppliedMethods + '/' + context.methods + ' method revisions with full source · ' +
      context.files + ' files · ' + context.edges + ' reference sites · depth ' + context.maxDistance +
      (context.missing ? ' · ' + context.missing + ' unavailable source nodes' : '') +
      (context.unresolved ? ' · ' + context.unresolved + ' file-level references' : '') +
      (context.boundaryFallbacks ? ' · ' + context.boundaryFallbacks + ' whole-file source fallbacks' : '') +
      (context.graphComplete ? '' : ' · partial graph')
  }
  const reviewColors = ['#b45309','#7c3aed','#047857','#2563eb','#be185d','#4d7c0f','#b91c1c']
  function roleBadge(role) {
    const chip = badge(role==='lead'?'Coordinator':titleCase(role),'reviewer'); chip.style.setProperty('--reviewer-color',reviewColors[roles.indexOf(role)] ?? '#64748b'); return chip
  }
  function openReviewTask(id,focusReview=true){if(id)parent.postMessage({kind:'ai-infra-graph-review-task',sessionId,projectId,actionSessionId:id,focusReview},location.origin)}
  function trajectory(native) {
    if (!native?.childSessionId || !native.callId) return
    parent.postMessage({kind:'ai-infra-graph-trajectory',sessionId,actionSessionId:native.childSessionId,callId:native.callId},location.origin)
  }
  function decorateReviewerFindings() {
    findingPaths=new Map()
    if (comparison || approvals?.preview) return
    for (const finding of graphFindings) for (const reference of [{path:finding.path,side:finding.side},...(finding.related??[])]) {
      const key=reference.side+':'+reference.path
      if (!findingPaths.has(key)) findingPaths.set(key,new Map())
      for (const role of finding.consensus?.roles??[finding.role]) findingPaths.get(key).set(finding.id+':'+role,role)
    }
    const counts=new Map(review?.files.map(file=>[file.path,file.findings])??[])
    for (const [path,card] of cards) {
      const countBadge=card.querySelector('[data-finding-count]')
      if (countBadge) { const count=counts.get(path)??0; countBadge.hidden=!count;countBadge.textContent=count+' findings' }
      const hits = graphFindings.flatMap(finding=>{
        const anchors = [{path:finding.path,side:finding.side,line:finding.line},...(finding.related??[])]
        return anchors.filter(ref=>ref.path===path && (side.value==='changes'||side.value===ref.side)).flatMap(ref=>(finding.consensus?.roles??[finding.role]).map(role=>({...ref,role,title:finding.title})))
      })
      if(lineFindings) for(const line of card.querySelectorAll('.review-line')) {
        line.querySelector('[data-line-finding-count]')?.remove()
        const count=['before','after'].reduce((sum,phase)=>sum+(lineFindings.get(JSON.stringify([path,phase,Number(line.dataset[phase==='before'?'oldLine':'newLine'])]))??0),0)
        if(count){const chip=badge(String(count),'finding');chip.dataset.lineFindingCount='true';line.append(chip)}
      }
      card.querySelectorAll('.review-live-markers').forEach(node=>node.remove())
      card.removeAttribute('data-reviewer-findings')
      if (!hits.length) continue
      card.dataset.reviewerFindings='true'
      const markers = el('div','review-live-markers')
      for (const role of new Set(hits.map(hit=>hit.role))) { const chip=roleBadge(role); chip.title=hits.filter(hit=>hit.role===role).map(hit=>hit.title).join('\n'); markers.append(chip) }
      card.querySelector('.review-node-head')?.after(markers)
      for (const line of card.querySelectorAll('.review-line')) {
        const matching=hits.filter(hit=>String(hit.line)===line.dataset[hit.side==='before'?'oldLine':'newLine'])
        if (!matching.length) continue
        const flags=el('span','review-live-markers')
        for (const role of new Set(matching.map(hit=>hit.role))) { const chip=roleBadge(role);chip.title=matching.filter(hit=>hit.role===role).map(hit=>hit.title).join('\n');flags.append(chip) }
        line.append(flags)
      }
    }
  }
  let polling = false
  async function pollReview() {
    if (polling || !isActive() || !ready || !review || !selected || currentDetail?.path!==selected) return
    const id=review.id,path=selected,version=generation
    polling=true
    try {
      const progress=await call('review-progress',{path})
      if (!isActive() || !ready || generation!==version || review.id!==id || selected!==path) return
      const signature=JSON.stringify(progress)
      if (signature===progressKey) return
      progressKey=signature; graphFindings=progress.graphFindings??[]
      const {graphFindings:_,fileCounts,lineCounts,...updates}=progress
      lineFindings=new Map(lineCounts?.map(row=>[row.key,row.count])??[])
      const previousJob=currentDetail.job?.status
      const wasRunning=cycleRunning(review.automation)
      const previousConsensus=JSON.stringify([review.consensus,review.consensusJob,review.repair,review.automation])
      review.consensus=updates.consensus;review.consensusJob=updates.consensusJob;review.repair=updates.repair;review.automation=updates.automation
      const changedConsensus=previousConsensus!==JSON.stringify([review.consensus,review.consensusJob,review.repair,review.automation])
      if (updates.job?.status && previousJob!==updates.job.status) {
        message(updates.job.error??('Native AI review · '+updates.job.status),updates.job.status==='error')
        if (updates.job.status!=='running') void updateSummary().catch(reportError)
      }
      const cycle=updates.automation
      if (cycle && (wasRunning || cycleRunning(cycle))) {
        const detail=cycleRunning(cycle) ? cycle.currentPath : cycle.error || cycle.summary?.error
        message('Separate Code Review · '+cycle.status+(detail?' · '+detail:''), !cycleRunning(cycle) && cycle.status!=='completed')
      }
      const counts=new Map(fileCounts?.map(row=>[row.path,row.count])??[])
      let changedCounts=false,totalFindings=0
      for (const file of review.files) {
        const count=counts.get(file.path)??0
        changedCounts ||= file.findings!==count
        file.findings=count;totalFindings+=count
      }
      if (changedCounts) { review.metrics.findings=totalFindings;renderList() }
      if (changedCounts||changedConsensus) renderSummary()
      currentDetail={...currentDetail,...updates};expanded.set(path,currentDetail)
      decorateReviewerFindings(); scheduleWires()
      if (activeTab==='findings') {
        // A live report must not erase a partially written manual finding or
        // steal focus from the reviewer's requirements field.
        const inputs=[...detail.querySelectorAll('input,textarea,select')]
        const values=new Map(inputs.map((node,index)=>[node.getAttribute('aria-label')??node.placeholder??String(index),{
          value:node.value,checked:node.checked,focused:node===document.activeElement,start:node.selectionStart,end:node.selectionEnd,
        }]))
        const scroll=detail.scrollTop
        renderDetail()
        for (const [index,node] of [...detail.querySelectorAll('input,textarea,select')].entries()) {
          const saved=values.get(node.getAttribute('aria-label')??node.placeholder??String(index))
          if (!saved) continue
          node.value=saved.value
          if (node.type==='checkbox') node.checked=saved.checked
          if (saved.focused) { node.focus({preventScroll:true}); if (saved.start!=null) node.setSelectionRange?.(saved.start,saved.end) }
        }
        detail.scrollTop=scroll
      } else if (activeTab==='coverage' && readOnlyChat) {
        const start = detail.querySelector('[data-review-tests]')
        if (start) start.disabled = reviewDisabled(currentDetail)
      } else if (activeTab==='report'&&changedConsensus&&!reportSelection) {
        const content=detail.querySelector('.review-detail-content')
        if(content)void renderFinalReport(content,true)
      }
    } catch (error) { if (error.name==='AbortError') return }
    finally { polling=false }
  }
  function renderAutomation(content,data) {
    if(!data)return
    const section=el('section','review-automation-panel');section.append(el('strong','',`Code Review cycle #${data.cycleNumber??1}${data.kind==='re-review'?' · Verify fixes':data.kind==='reconcile'?' · Reconcile findings':''}`),badge(data.status,data.status==='completed'?'added':'finding'))
    const plan=data.plan
    if(plan)section.append(el('p','',`${data.reviewed??0} / ${plan.selected?.length??0} prioritized files · ${plan.plannedCalls??0} selected reviewer calls (all roles: ${plan.allRoleCalls??0})`),el('small','review-muted',`${data.cacheHits??0} reused reviewer results · ${data.dependencyHits??0} reused dependency contexts · ${data.methodHits??0} reused method analyses`))
    if(data.currentPath)section.append(el('small','review-muted','Reviewing '+data.currentPath))
    if(data.error)section.append(el('p','review-muted',data.error))
    if(data.reviewSessionId&&data.reviewSessionId!==sessionId)section.append(action('Open Code Review task',()=>openReviewTask(data.reviewSessionId)))
    if(data.reviewSessionId===sessionId&&data.sourceSessionId!==sessionId)section.append(action('Open source task',()=>openReviewTask(data.sourceSessionId,false)))
    if(data.cycles?.length>1){
      const history=el('details','review-report-audit');history.open=true;history.append(el('summary','','Review cycles'))
      for(const cycle of data.cycles){
        const row=el('div','review-report-original');row.append(el('strong','',`#${cycle.cycleNumber} · ${cycle.kind==='re-review'?'Verify fixes':cycle.kind==='reconcile'?'Reconcile findings':'Code Review'}`),badge(cycle.status,cycle.status==='completed'?'added':'finding'))
        if(cycle.reviewSessionId&&cycle.reviewSessionId!==sessionId)row.append(action('Open task',()=>openReviewTask(cycle.reviewSessionId),'review-link'))
        if(cycle.reviewSessionId===sessionId)row.append(el('small','review-muted','Current task'))
        history.append(row)
      }
      section.append(history)
    }
    if(plan?.files?.length){const list=el('details','review-report-audit');list.append(el('summary','','Risk-based review plan'));for(const file of plan.files) {const row=el('div','review-report-original');row.append(el('strong','',file.path),badge(file.risk+' risk',file.risk==='high'?'finding':'affected'),el('small','review-muted',file.reasons.join(' · ')),el('small','review-muted',file.roles.join(', ')));list.append(row)}section.append(list)}
    content.append(section)
  }
  function renderPeerExecution(content, report) {
    const execution=el('section','review-native-tree')
    execution.append(el('strong','','Peer review & reconciliation'),badge(report.status,report.status==='completed'?'added':'finding'))
    if (report.phase==='peer-review') execution.append(el('small','review-muted','Reviewers are evaluating one another’s findings.'))
    if (report.phase==='reconciliation') execution.append(el('small','review-muted','Coordinator is reconciling judgments and source evidence.'))
    for (const run of report.runs??[]) {
      const row=el('div','review-context-run')
      row.append(roleBadge(run.role),badge(run.status,run.status==='completed'?'added':'finding'),el('small','review-muted',(run.assessed??0)+' / '+run.expected+' findings assessed'))
      if(run.callId)row.append(action('Trajectory ↗',()=>trajectory(run),'review-link'))
      if(run.error)row.append(el('small','review-muted',run.error))
      execution.append(row)
    }
    if (report.error) execution.append(el('p','review-muted',report.error))
    content.append(execution)
  }
  async function openReviewSnapshot(id,ref) {
    diagramController?.abort();operation?.abort();generation++
    ready = loading = false
    refreshLaunch()
    const version = generation
    const result=await post({action:'restore',id})
    if(!isActive() || version !== generation)return
    ready = true
    resetApprovals()
    review=result;reportSelection='';fixSelection=undefined;graphFindings=[];lineFindings=null;progressKey=undefined;expanded.clear();selectedLine=undefined;selectedMethod=undefined;offset=0;fitPending=true
    selected=ref?.path??review.files[0]?.path;activeTab='findings';setStatus();renderSummary();renderList()
    if(selected){if(ref)side.value=ref.side;await selectFile(selected,true);if(ref)await focusLine(ref.path,{side:ref.side,line:ref.line})}
    else{currentDetail=undefined;detail.replaceChildren();await renderFinalReport(detail)}
  }
  function renderValidation(content,validation,title='Post-fix tests & evals'){
    if(!validation)return
    const section=el('section','review-automation-panel');section.append(el('strong','',title),badge(validation.status,validation.status==='pass'?'added':validation.status==='fail'?'finding':'affected'))
    if(validation.error)section.append(el('p','review-muted',validation.error))
    if(validation.testStatus==='not-configured')section.append(el('small','review-muted','No test suite discovered in the affected project modules.'))
    else section.append(el('small','review-muted',`${(validation.tests??[]).filter(test=>test.status==='pass').length} / ${(validation.tests??[]).length} test runs passed`))
    for(const test of validation.tests??[]){
      const row=el('div','review-report-original');row.append(el('strong','',test.command),badge(test.status,test.status==='pass'?'added':test.status==='fail'?'finding':'affected'),el('small','review-muted',`${test.workdir} · ${Math.round((test.durationMs??0)/1000)} s${test.exitCode==null?'':' · exit '+test.exitCode}`))
      if(test.reason)row.append(el('small','review-muted',test.reason))
      if(test.diagnostics){const detail=el('details','review-report-audit');detail.append(el('summary','','Test diagnostics'),el('pre','review-muted',test.diagnostics));row.append(detail)}
      section.append(row)
    }
    for(const evaluation of validation.evals??[]){const row=el('div','review-report-original');row.append(el('strong','',evaluation.title),badge(evaluation.status,evaluation.status==='pass'?'added':evaluation.status==='fail'?'finding':'affected'),el('small','review-muted',evaluation.summary));section.append(row)}
    for(const scenario of validation.scenarios??[]){
      const detail=el('details','review-report-audit');detail.append(el('summary','',`Scenario ${scenario.id} · ${scenario.status}`))
      for(const check of scenario.checks??[])detail.append(el('p','review-muted',`${check.title} · ${check.status} · ${check.summary}`))
      section.append(detail)
    }
    content.append(section)
  }
  async function submitRepair(action, fields, sync) {
    if(repairRequest)return
    const snapshot=review.id
    repairRequest=true
    sync()
    try {
      const created=await call(action,fields)
      if(!isActive()||review.id!==snapshot)return
      fixSelection=undefined
      if(action==='apply-repair'){
        resetApprovals()
        renderGraph()
      }
      detail.scrollTop=0
      if(action==='start-re-review'&&created.reReviewTask?.reviewSessionId)openReviewTask(created.reReviewTask.reviewSessionId)
    } finally {
      repairRequest=false
      sync()
      progressKey=undefined
      void pollReview()
    }
  }
  function selectedIssues(repair) {
    const key=JSON.stringify([review.id,repair.eligibleReportId,repair.id,repair.number])
    if(fixSelection?.key!==key)fixSelection={key,ids:new Set()}
    return fixSelection.ids
  }
  function renderFixPicker(content,repair,report,busy) {
    if(!repair?.canStart||!repair.eligibleCount||repair.eligibleReportId!==report?.id)return
    const candidates=new Map((report.candidates??[]).map(finding=>[finding.id,finding]))
    const eligible=new Set(repair.eligibleIds)
    const issues=[]
    for(const group of report.groups??[]){
      const finding=candidates.get(group.primary)
      if(finding&&eligible.has(group.id)&&group.state==='open'&&group.status==='confirmed')issues.push({...finding,id:group.id})
    }
    issues.push(...(repair.eligibleEarlier??[]))
    if(!issues.length)return
    const ids=selectedIssues(repair),boxes=new Map()
    const panel=el('section','review-fix-picker')
    panel.append(el('strong','','Choose confirmed findings to fix'),el('small','review-muted','Fixer prepares a diff for each finding. Your files stay unchanged until you apply the fixes you accept.'))
    const controls=el('div','review-actions'),count=el('small','review-muted')
    count.setAttribute('aria-live','polite')
    const selectAll=action('Select all',()=>{for(const id of boxes.keys())ids.add(id);sync()})
    const clear=action('Clear',()=>{ids.clear();sync()})
    const fix=action('Preview fixes',run(()=>submitRepair('start-repair',{reportId:report.id,issueIds:[...ids]},sync)),'button compact review-fix-action')
    controls.append(selectAll,clear,count,fix)
    const list=el('div','review-fix-list')
    for(const issue of issues){
      const row=el('article','review-fix-row'),label=el('label'),box=el('input')
      box.type='checkbox';box.setAttribute('aria-label','Fix '+issue.title)
      box.addEventListener('change',()=>{if(box.checked)ids.add(issue.id);else ids.delete(issue.id);sync()})
      boxes.set(issue.id,box)
      label.append(box,el('strong','',issue.title),badge(issue.severity,'finding'))
      row.append(label)
      if(issue.originReviewId){
        row.append(action('Related review · '+issue.path+':'+issue.line,run(()=>openReviewSnapshot(issue.originReviewId,issue)),'review-link'))
      }else row.append(sourceAction(issue))
      row.append(el('p','',issue.explanation))
      list.append(row)
    }
    function sync(){
      const disabled=busy||repairRequest
      for(const [id,box] of boxes){box.disabled=disabled;box.checked=ids.has(id)}
      selectAll.disabled=disabled||ids.size===boxes.size
      clear.disabled=fix.disabled=disabled||!ids.size
      count.textContent=ids.size+' / '+boxes.size+' selected'
    }
    for(const id of ids)if(!boxes.has(id))ids.delete(id)
    sync()
    panel.append(controls,list);content.append(panel)
  }
  function approvalKey(repair) {
    // Keep sibling decisions while the worker publishes a revised proposal.
    const pending=repair?.status==='awaiting-approval'||repair?.roundStatus==='awaiting-approval'||repair?.revisingId
    return pending?JSON.stringify([review.id,repair.id,repair.number]):null
  }
  function resetApprovals() {
    endComparison(false)
    approvals?.preview?.controller.abort()
    approvals=undefined
    previewTools.replaceChildren()
    previewTools.hidden=true
    diffMode.disabled=false
  }
  function closePreview() {
    if(comparison)endComparison(!approvals?.preview)
    if(!approvals?.preview)return
    approvals.preview.controller.abort()
    approvals.preview=undefined
    previewTools.replaceChildren()
    diffMode.disabled=false
    approvals.sync()
    renderGraph()
  }
  function focusProposalFile(preview,path) {
    preview.path=path
    for (const [file,card] of cards) card.dataset.selected=String(file===path)
    cards.get(path)?.scrollIntoView({block:'nearest',inline:'center'})
    scheduleWires()
  }
  const commentLocation=({side,line})=>(side==='before'?'Captured':'Proposed')+' · L'+line
  function lineNotes(preview,path) {
    const state=approvals,issueId=preview.proposal.id
    const index=()=>Map.groupBy(preview.comments.filter(note=>note.path===path),note=>note.side+':'+note.line)
    let notes=index()
    const has=row=>notes.size&&(notes.has('before:'+row.oldLine)||notes.has('after:'+row.newLine))
    function render(row,anchor){
      let thread
      const active=()=>!comparison&&approvals===state&&state.preview===preview&&!state.disabled&&!state.revisingId&&!repairRequest&&!preview.saving
      const cells=anchor.classList.contains('review-line-pair')?[...anchor.children]:[anchor]
      for(const cell of cells){
        const side=cell.dataset.newLine?'after':'before'
        const line=Number(cell.dataset.newLine??cell.dataset.oldLine)
        if(!line)continue
        const add=action('+',()=>edit({path,side,line}),'review-add-comment')
        add.title='Add comment on '+commentLocation({side,line})
        add.setAttribute('aria-label',add.title)
        cell.append(add)
      }
      function ensureThread(){
        if(!thread){thread=el('div','review-comment-thread');anchor.after(thread)}
        return thread
      }
      function redraw(){
        thread?.replaceChildren()
        const comments=[...(notes.get('before:'+row.oldLine)??[]),...(notes.get('after:'+row.newLine)??[])]
        for(const cell of cells){
          const annotated=comments.some(note=>String(note.line)===cell.dataset[note.side==='before'?'oldLine':'newLine'])
          cell.toggleAttribute('data-commented',annotated)
        }
        for(const comment of comments){
          const item=el('div','review-line-comment'),bar=el('div','review-actions')
          bar.append(el('strong','',commentLocation(comment)),action('Edit',()=>edit(comment),'review-link'),
            action('Delete',()=>{if(!preview.editor)return save({commentId:comment.id,remove:true})},'review-link'))
          item.append(bar,el('div','review-comment-body',comment.body))
          ensureThread().append(item)
        }
        scheduleWires()
      }
      async function save(fields){
        if(!active())return
        preview.saving=true
        state.sync()
        try {
          const data=await call('repair-comment',{...state.round,issueId,token:preview.token,...fields})
          if(approvals!==state)return
          state.choices.delete(issueId)
          if(state.preview!==preview)return
          preview.token=data.token
          preview.comments=data.comments
          preview.commentVersion=data.commentVersion
          Object.assign(preview.proposal,{commentVersion:data.commentVersion,commentCount:data.comments.length})
          notes=index()
          preview.editor=undefined
          redraw()
        } finally {
          preview.saving=false
          state.sync()
          void pollReview()
        }
      }
      function edit(target){
        if(!active())return
        if(preview.editor){preview.editor.input.focus();return}
        const editor=el('div','review-comment-editor'),input=el('textarea')
        input.rows=3;input.maxLength=3000;input.value=target.body??''
        input.placeholder='Describe the change you want Fixer to make'
        input.setAttribute('aria-label','Line comment')
        const submit=action('Save comment',()=>save({path,side:target.side,line:target.line,commentId:target.id,body:input.value.trim()}),'button compact review-fix-action')
        const cancel=action('Cancel',()=>{
          if(preview.saving)return
          editor.remove();preview.editor=undefined;state.sync();scheduleWires()
        })
        const controls=el('div','review-actions')
        controls.append(submit,cancel)
        editor.append(el('strong','',commentLocation(target)),input,controls)
        ensureThread().append(editor)
        function sync(){
          input.disabled=cancel.disabled=!active()
          submit.disabled=input.disabled||!input.value.trim()
        }
        input.addEventListener('input',sync)
        input.addEventListener('keydown',event=>{
          if(event.isComposing)return
          if(event.key==='Escape'){event.preventDefault();event.stopPropagation();cancel.click()}
          if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();submit.click()}
        })
        preview.editor={input,sync}
        state.sync();scheduleWires()
        editor.scrollIntoView({block:'nearest',inline:'nearest'})
        input.focus({preventScroll:true})
      }
      if(has(row))redraw()
    }
    return {has,render}
  }
  function feedbackHistory(history, openComment, active) {
    const details=el('details','review-comment-history review-report-audit')
    details.open=!!active
    details.append(el('summary','','Feedback on earlier versions'))
    for(const entry of history.toReversed()){
      const group=el('section','review-feedback-version')
      const current=active?.fromVersion===entry.version && active.toVersion===entry.version+1
      const heading=el('strong','','v'+entry.version+' → v'+(entry.version+1))
      if(current)heading.append(' ',badge('Viewing','affected'))
      group.append(heading,el('small','review-muted',entry.summary))
      if(!entry.available)group.append(el('small','review-muted','Version snapshots unavailable.'))
      const responses=new Map((entry.responses??[]).map(reply=>[reply.commentId,reply]))
      for(const note of entry.comments){
        const reply=responses.get(note.id)
        const row=action('',()=>openComment(entry.version,note.id),'review-comment-response')
        row.disabled=!entry.available
        row.dataset.available=String(!!entry.available)
        row.dataset.commentId=note.id
        if(active)row.setAttribute('aria-pressed',String(current&&active.commentId===note.id))
        row.append(el('small','review-muted',note.path+' · '+commentLocation(note)))
        if(reply?.code!=null)row.append(el('code','',reply.code))
        row.append(el('span','review-comment-body',note.body))
        const status=reply?.status??'unlinked'
        const label=el('span','review-actions','Fixer response')
        label.append(badge(titleCase(status),status==='addressed'?'added':status==='partial'?'modified':status==='unresolved'?'removed':''))
        row.append(label)
        if(reply?.reason)row.append(el('span','',reply.reason))
        const count=reply?.hunkIds?.length??0
        row.append(el('small','review-muted',count ? 'Show '+count+' linked change'+(count===1?'':'s') : 'No linked changes'))
        group.append(row)
      }
      details.append(group)
    }
    return details
  }
  async function previewGraph(preview,result,signal) {
    const {proposal}=preview
    const anchor=result.files.find(file=>file.path===proposal.path)??result.files.find(file=>file.status==='modified')??result.files[0]
    // Both new and dropped proposal-only files can be absent from the capture.
    const path=anchor?.status==='modified'?anchor.path:proposal.path
    let graph
    try {
      graph=await call('impact',{id:result.sourceReviewId??approvals?.sourceReviewId,path,side:'after',depth:Number(depth.value)},signal)
    } catch {
      // A new or unindexed file can still be inspected without the captured graph.
      preview.unavailable=true
      graph={nodes:[],links:[],sites:{before:[],after:[]}}
    }
    if(signal.aborted)return
    const paths=new Set(graph.nodes.map(node=>node.path))
    for(const file of result.files)if(!paths.has(file.path))graph.nodes.push({path:file.path,status:file.status,direction:'selected',distance:0})
    preview.files=new Map(result.files.map(file=>[file.path,file]))
    preview.path=anchor?.path??path
    preview.graph=graph
  }
  function endComparison(restore=true) {
    if(!comparison)return
    comparison.controller.abort()
    comparison=undefined
    comparisonPanel.hidden=true
    comparisonPanel.replaceChildren()
    detail.hidden=false
    if(restore){
      renderGraph()
      approvals?.sync()
      if(approvals?.preview?.graph)focusProposalFile(approvals.preview,approvals.preview.path)
    }
  }
  // Comparing proposals never replaces the live preview, its token or the user's decisions.
  async function compareVersions(round,proposal,versions,fromVersion=versions.at(-2),toVersion=versions.at(-1),commentId) {
    if(approvals?.preview?.editor||approvals?.preview?.saving||repairRequest)return
    comparison?.controller.abort()
    const state={round,proposal,versions,fromVersion,toVersion,controller:new AbortController()}
    comparison=state
    const signal=AbortSignal.any([controller.signal,state.controller.signal])
    detail.hidden=true
    comparisonPanel.hidden=false
    comparisonPanel.replaceChildren(el('p','review-muted','Loading feedback…'))
    approvals?.sync()
    renderGraph()
    try {
      const result=await call('repair-compare',{...round,issueId:proposal.id,fromVersion,toVersion},signal)
      if(signal.aborted)return
      if(result.issueId!==proposal.id||result.fromVersion!==fromVersion||result.toVersion!==toVersion)
        throw new Error('The requested version pair is unavailable.')
      await previewGraph(state,result,signal)
      if(signal.aborted)return
      state.versions=result.versions
      state.history=result.history
      state.hunks=result.files.flatMap(file=>file.hunks.map(hunk=>({id:hunk.id,path:file.path})))
      // Hunk IDs are local to one exact revision. Never infer links from a wider diff.
      const transition=toVersion===fromVersion+1 && result.history.find(entry=>entry.version===fromVersion&&entry.available)
      if(transition){
        state.responses=new Map(transition.responses.map(reply=>[reply.commentId,reply]))
        const linked=new Set(transition.responses.flatMap(reply=>reply.hunkIds))
        state.unlinked=state.hunks.filter(hunk=>!linked.has(hunk.id))
      }
      selectChanges(state,commentId)
    } catch(error) {
      if(signal.aborted)return
      state.error=error.message
      state.graph=undefined
      comparisonPanel.replaceChildren(action('Retry comparison',()=>compareVersions(round,proposal,versions,fromVersion,toVersion,commentId)))
      renderGraph()
    }
  }
  function selectChanges(state,commentId,unlinked=false) {
    if(state!==comparison)return
    const reply=state.responses?.get(commentId)
    state.commentId=commentId
    state.highlighted=new Set(unlinked?state.unlinked.map(hunk=>hunk.id):reply?.hunkIds)
    state.changes=commentId||unlinked?state.hunks.filter(hunk=>state.highlighted.has(hunk.id)):state.hunks
    const filters=el('div','review-actions')
    const all=action('All changes · '+state.hunks.length,()=>selectChanges(state))
    all.setAttribute('aria-pressed',String(!commentId&&!unlinked))
    filters.append(all)
    if(state.unlinked?.length){
      const other=action('Unlinked changes · '+state.unlinked.length,()=>selectChanges(state,null,true))
      other.setAttribute('aria-pressed',String(unlinked))
      filters.append(other)
    }
    comparisonPanel.replaceChildren(el('h4','','Fixer feedback'),filters)
    if(!state.responses)comparisonPanel.append(el('p','review-muted','Choose a comment to open the two versions it relates to.'))
    if(state.history.length){
      const history=feedbackHistory(state.history,(version,id)=>{
        if(state!==comparison)return
        if(version===state.fromVersion&&version+1===state.toVersion)selectChanges(state,id)
        else return compareVersions(state.round,state.proposal,state.versions,version,version+1,id)
      },state)
      comparisonPanel.append(history)
      history.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
    } else comparisonPanel.append(el('p','review-muted','No feedback recorded.'))
    state.index=0
    state.hunkId=state.changes[0]?.id
    state.path=state.changes[0]?.path??state.files.keys().next().value??state.proposal.path
    renderGraph()
  }
  function moveChange(state,delta) {
    if(state!==comparison)return
    const previous=cards.get(state.path)
    state.index=(state.index+delta+state.changes.length)%state.changes.length
    const hunk=state.changes[state.index]
    state.hunkId=hunk.id
    state.path=hunk.path
    const card=cards.get(state.path)
    const rows=card?.querySelectorAll('[data-hunk-id="'+CSS.escape(state.hunkId)+'"]')
    // Rebuild only if paging left this hunk outside the rendered lines.
    if(!rows?.length){renderGraph();return}
    for(const row of previous.querySelectorAll('[data-current]'))delete row.dataset.current
    for(const row of rows)row.dataset.current='true'
    previous.dataset.selected='false'
    card.dataset.selected='true'
    state.position.textContent='Change '+(state.index+1)+' / '+state.changes.length
    rows[0].scrollIntoView({block:'nearest',inline:'nearest'})
    scheduleWires()
  }
  function renderComparisonTools(state) {
    const {round,proposal,versions,fromVersion,toVersion,changes=[],index}=state
    const options=versions.map(v=>[String(v),'v'+v])
    const from=select('From version',options.slice(0,-1),String(fromVersion))
    const to=select('To version',options.slice(1),String(toVersion))
    from.addEventListener('change',()=>{
      const v=Number(from.value)
      void compareVersions(round,proposal,versions,v,v<toVersion?toVersion:versions[versions.indexOf(v)+1])
    })
    to.addEventListener('change',()=>{
      const v=Number(to.value)
      void compareVersions(round,proposal,versions,v>fromVersion?fromVersion:versions[versions.indexOf(v)-1],v)
    })
    const back=action(approvals?.preview?'Back to preview':'Close comparison',()=>endComparison())
    const heading=el('strong','review-preview-title','Read-only · '+proposal.title)
    heading.title=proposal.title
    previewTools.replaceChildren(heading,from,el('span','','→'),to,back)
    impactLabel.textContent=state.error??'Loading version diff…'
    if(!state.graph)return
    const info=state.files.size ? (state.unavailable?'Captured dependencies unavailable.':'Arrows show captured file dependencies.') : 'These versions have identical source.'
    impactLabel.textContent='v'+fromVersion+' → v'+toVersion+' · '+info
    if(changes.length){
      const previous=action('Previous change',()=>moveChange(state,-1))
      const next=action('Next change',()=>moveChange(state,1))
      previous.disabled=next.disabled=changes.length===1
      state.position=el('span','','Change '+(index+1)+' / '+changes.length)
      state.position.setAttribute('aria-live','polite')
      previewTools.append(previous,state.position,next)
    }else if(state.commentId)impactLabel.append(' No linked changes for this comment.')
  }
  async function showProposal(state,index) {
    if(approvals!==state||state.revisingId)return
    endComparison(false)
    state.preview?.controller.abort()
    const proposal=state.proposals[index]
    const preview={proposal,index,controller:new AbortController()}
    state.preview=preview
    const signal=AbortSignal.any([controller.signal,preview.controller.signal])
    state.sync()
    renderGraph()
    try {
      const result=await call('repair-preview',{...state.round,issueId:proposal.id},signal)
      if(signal.aborted)return
      if(result.issueId!==proposal.id||!result.token||!result.files?.length)throw new Error('The proposed diff is unavailable. Reopen this fix to retry.')
      await previewGraph(preview,result,signal)
      if(signal.aborted)return
      preview.versions=result.versions??[]
      preview.token=result.token
      preview.version=result.version
      preview.commentVersion=result.commentVersion
      preview.comments=result.comments??[]
      preview.history=result.history??[]
      const previous=state.choices.get(proposal.id)
      if(previous?.decision==='accept'&&previous.token!==result.token)state.choices.delete(proposal.id)
    } catch(error) {
      if(signal.aborted)return
      preview.error=error.message
    }
    renderGraph()
    if(!comparison&&preview.graph)focusProposalFile(preview,preview.path)
    state.sync()
  }
  function renderPreviewTools(state,preview) {
    const {index,proposal}=preview
    const step=el('strong','review-preview-title',`Fix ${index+1} / ${state.proposals.length} · ${proposal.title}`)
    step.title=proposal.title
    const back=action('Previous fix',()=>showProposal(state,index-1))
    const next=action('Next fix',()=>showProposal(state,index+1))
    const versions=action('Compare versions',()=>compareVersions(state.round,proposal,preview.versions))
    function choose(decision) {
      if(comparison||approvals!==state||state.preview!==preview||repairRequest||state.disabled||state.revisingId||preview.saving||preview.editor)return
      const id=proposal.id
      if(state.choices.get(id)?.decision===decision)state.choices.delete(id)
      else state.choices.set(id,{id,decision,...(decision==='accept'&&{token:preview.token})})
      state.sync()
    }
    const accept=action('Accept',()=>choose('accept'),'button compact review-accept')
    const reject=action('Reject',()=>choose('reject'),'button compact review-reject')
    const close=action('Close preview',closePreview)
    const count=el('small','review-muted')
    const revise=action('Send back to Fixer',async()=>{
      if(comparison||approvals!==state||state.preview!==preview||revise.disabled||repairRequest)return
      state.choices.delete(proposal.id)
      state.revisingId=proposal.id
      try{
        await submitRepair('revise-repair',{...state.round,issueId:proposal.id,token:preview.token},()=>state.sync())
      }catch(error){
        state.revisingId=undefined
        state.sync()
        throw error
      }
    },'button compact review-fix-action')
    accept.setAttribute('aria-label','Accept')
    reject.setAttribute('aria-label','Reject')
    preview.sync=disabled=>{
      if(state!==approvals||state.preview!==preview)return
      const total=preview.comments?.length??0
      count.textContent=total+' comment'+(total===1?'':'s')
      revise.textContent=state.revisingId===proposal.id?'Revising…':'Send back to Fixer'
      revise.disabled=disabled||!preview.token||!total
      revise.title=!total?'Save a line comment to request a revision.':'Send all saved comments on this fix for a new preview.'
      preview.editor?.sync()
      diffMode.disabled=!!preview.editor||!!preview.saving
      back.disabled=disabled||index===0
      next.disabled=disabled||index===state.proposals.length-1
      versions.disabled=!!disabled
      close.disabled=diffMode.disabled
      accept.disabled=disabled||!preview.token
      reject.disabled=disabled||(!preview.token&&!preview.error)
      const choice=state.choices.get(proposal.id)?.decision
      accept.setAttribute('aria-pressed',String(choice==='accept'))
      reject.setAttribute('aria-pressed',String(choice==='reject'))
    }
    previewTools.replaceChildren(step,badge('v'+(preview.version??proposal.version??1),'affected'))
    if(preview.files?.size>1){
      const files=select('Proposed file',[...preview.files.keys()].map(path=>[path,path]),preview.path)
      files.addEventListener('change',()=>focusProposalFile(preview,files.value))
      previewTools.append(files)
    }
    if(state.proposals.length>1)previewTools.append(back,next)
    if(preview.versions?.length>1)previewTools.append(versions)
    previewTools.append(count,revise,accept,reject,close)
    preview.sync(state.disabled||repairRequest||state.revisingId||preview.editor||preview.saving)
  }
  function renderDecisions(section,repair,busy) {
    const key=approvalKey(repair)
    const first=approvals?.key!==key
    if(first){
      resetApprovals()
      approvals={key,round:{repairId:repair.id,roundNumber:repair.number},sourceReviewId:repair.sourceReviewId,proposals:repair.proposals,choices:new Map()}
    }
    const state=approvals,{choices}=state,proposals=repair.proposals
    const returning=state.revisingId
    state.revisingId=repair.revisingId
    state.disabled=busy||!repair.canDecide
    const previous=new Map(state.proposals.map(item=>[item.id,item]))
    for(const proposal of proposals){
      const prior=previous.get(proposal.id)
      if(proposal.version!==prior?.version||proposal.commentVersion!==prior?.commentVersion)choices.delete(proposal.id)
    }
    state.proposals=proposals
    if(state.preview)state.preview.proposal=proposals[state.preview.index]
    const panel=el('div','review-fix-decisions'),list=el('div','review-fix-list')
    const count=el('strong')
    count.setAttribute('aria-live','polite')
    panel.append(el('small','review-muted','Review each diff on the graph. You can change your decisions until you apply. Tests and evals run after applying.'),count)
    const numbers=new Map(proposals.map((item,index)=>[item.id,index+1]))
    const rows=proposals.map((proposal,index)=>{
      const row=action('',()=>showProposal(state,index),'review-proposal')
      const status=badge('Pending'),header=el('span','review-actions')
      header.append(el('strong','',`#${index+1} · ${proposal.title}`),status)
      const metadata=el('small','review-muted')
      row.append(header,metadata,el('span','',proposal.reason))
      if(proposal.sharedWith?.length){
        const shared=proposal.sharedWith.map(id=>'#'+numbers.get(id))
        row.append(el('small','review-shared-edit','Shares edits with '+shared.join(', ')+'.'))
      }
      if(proposal.conflictsWith?.length){
        const conflicts=proposal.conflictsWith.map(id=>'#'+numbers.get(id))
        row.append(el('small','review-shared-edit','Overlaps '+conflicts.join(', ')+'. Choose one alternative.'))
      }
      list.append(row)
      return {id:proposal.id,row,status,metadata,proposal}
    })
    const actions=el('div','review-actions')
    function submit(discard){
      if(comparison||approvals!==state||repairRequest)return
      if(discard&&proposals.some(p=>choices.get(p.id)?.decision!=='reject')&&!window.confirm('Discard all proposed fixes, including accepted ones? Your files will remain unchanged.'))return
      const decisions=proposals.map(({id})=>discard?{id,decision:'reject'}:choices.get(id))
      return submitRepair('apply-repair',{...state.round,decisions},()=>state.sync())
    }
    const apply=action('Apply accepted',()=>submit(false),'button compact review-fix-action')
    const discard=action('Discard all',()=>submit(true))
    actions.append(apply,discard)
    const warning=el('small','review-shared-edit','Accepted fixes overlap. Reject an alternative or ask Fixer to revise it.')
    const history=el('div')
    let displayed
    panel.append(actions,warning,list,history)
    state.sync=()=>{
      const disabled=!!(comparison||state.disabled||repairRequest||state!==approvals||state.revisingId||state.preview?.editor||state.preview?.saving)
      const accepted=[...choices.values()].filter(item=>item.decision==='accept').length
      const overlaps=proposals.some(item=>choices.get(item.id)?.decision==='accept'&&item.conflictsWith?.some(id=>choices.get(id)?.decision==='accept'))
      warning.hidden=!overlaps
      count.textContent=`${accepted} accepted · ${choices.size-accepted} rejected · ${proposals.length-choices.size} pending`
      apply.disabled=disabled||!accepted||choices.size!==proposals.length||overlaps
      discard.disabled=disabled
      state.preview?.sync?.(disabled)
      if(displayed!==state.preview?.history){
        displayed=state.preview?.history
        history.replaceChildren()
        if(displayed?.length){
          const preview=state.preview
          history.append(feedbackHistory(displayed,(version,id)=>{
            if(state===approvals&&preview===state.preview)return compareVersions(state.round,preview.proposal,preview.versions,version,version+1,id)
          }))
        }
      }
      for(const row of history.querySelectorAll('[data-available=true]'))row.disabled=disabled
      history.hidden=!displayed?.length
      for(const {id,row,status,metadata,proposal} of rows){
        const decision=choices.get(id)?.decision
        row.disabled=disabled
        const comments=proposal.commentCount??0
        metadata.textContent=`${proposal.path}:${proposal.line} · v${proposal.version??1} · ${proposal.files.length} file${proposal.files.length===1?'':'s'}`+(comments?' · '+comments+' comment'+(comments===1?'':'s'):'')
        row.setAttribute('aria-pressed',String(state.preview?.proposal.id===id))
        status.textContent=state.revisingId===id?'Revising…':decision==='accept'?'Accepted':decision==='reject'?'Rejected':'Pending'
        status.dataset.kind=decision==='accept'?'added':decision==='reject'?'removed':''
      }
      if(state.preview&&list.isConnected){
        const active=rows[state.preview.index].row.getBoundingClientRect(),border=list.getBoundingClientRect()
        if(active.top<border.top||active.height>=border.height)list.scrollTop+=active.top-border.top
        else if(active.bottom>border.bottom)list.scrollTop+=active.bottom-border.bottom
      }
    }
    section.append(panel)
    state.sync()
    const current=state.preview,proposal=current?.proposal
    const outdated=current?.token&&!current.saving&&(proposal.version!==current.version||proposal.commentVersion!==current.commentVersion)
    if(first||returning||outdated){
      const index=returning?proposals.findIndex(item=>item.id===returning):current?.index??0
      if(index>=0)void showProposal(state,index).catch(reportError)
    }
  }
  function renderRepair(content,repair,full=false,busy=false) {
    if(!repair||repair.status==='idle')return
    const section=el('section','review-repair-panel')
    const status=repair.status==='awaiting-approval'?'Awaiting decisions':repair.status==='awaiting-review'?'Ready for re-review':repair.status
    section.append(el('strong','','Selected fixes'),badge(status,repair.status==='completed'?'added':'finding'))
    if(repair.status==='awaiting-approval'||repair.revisingId)renderDecisions(section,repair,busy)
    if(repair.decisions?.length){
      const accepted=repair.decisions.filter(choice=>choice.decision==='accept').length
      section.append(el('small','review-muted',`${accepted} accepted · ${repair.decisions.length-accepted} rejected`))
    }
    if(repair.status==='running')section.append(el('small','review-muted',repair.phase??''))
    if(repair.canReReview){
      const check=action('Re-review in new task',run(()=>submitRepair('start-re-review',{repairId:repair.id,roundNumber:repair.number},sync)),'button compact review-fix-action')
      function sync(){check.disabled=busy||repairRequest}
      sync()
      section.append(check,el('small','review-muted','A fresh Harness task will review the applied fixes with the dependency graph and the results of tests and evals.'))
    }
    if(repair.error)section.append(el('p','review-muted',repair.error))
    if(repair.phase==='validating'&&repair.validationProgress){const check=repair.validationProgress;section.append(el('small','review-muted',`${check.completed} / ${check.planned} tests · ${check.current?.command??'Evaluating source'}`))}
    if(repair.pendingConfirmed!=null||repair.rounds?.some(round=>round.comparisons?.length)){
      if(repair.pendingConfirmed!=null)section.append(el('p','',`${repair.verifiedConfirmed??0} verified fixed · ${repair.pendingConfirmed} confirmed findings remaining`))
      if(repair.rounds?.length){
        const history=el('details','review-report-audit');history.open=true;history.append(el('summary','','Repair cycles'))
        for(const round of repair.rounds){
          const row=el('div','review-report-original');row.append(el('strong','',`Repair ${round.number}`),badge(round.status==='awaiting-review'?'Ready for re-review':round.status,round.status==='completed'?'added':'finding'),el('small','review-muted',`${round.attempted} selected · ${round.verified} verified · ${round.newConfirmed} newly confirmed · ${round.remaining} remaining`))
          if(round.accepted!=null)row.append(el('small','review-muted',`${round.accepted} accepted · ${round.rejected} rejected`))
          for(const proposal of round.comparisons??[]){
            const archived=action('Compare versions · '+proposal.title,()=>compareVersions({repairId:repair.id,roundNumber:round.number},proposal,proposal.versions),'review-link')
            archived.title=proposal.path
            row.append(archived)
          }
          if(round.validation)row.append(el('small','review-muted',`Tests & evals · ${round.validation.status} · ${round.validation.tests} test runs`))
          if(round.reReviewTask?.reviewSessionId&&round.reReviewTask.reviewSessionId!==sessionId)row.append(action('Open re-review task',()=>openReviewTask(round.reReviewTask.reviewSessionId),'review-link'))
          if(round.repairReviewId)row.append(action('Repair diff',run(()=>openReviewSnapshot(round.repairReviewId)),'review-link'))
          if(round.error)row.append(el('small','review-muted',round.error))
          history.append(row)
        }
        section.append(history)
      }
      if(full&&repair.pendingIssues?.length){const pending=el('details','review-report-audit');pending.append(el('summary','','Remaining confirmed findings'));for(const issue of repair.pendingIssues)pending.append(el('p','review-muted',issue.path+' · '+issue.title));section.append(pending)}
    }
    if(repair.validation&&repair.validation.fingerprint!==review.repairValidation?.fingerprint)renderValidation(section,repair.validation,review.repairValidation?`Latest repair #${repair.number} tests & evals`:'Post-fix tests & evals')
    for(const fixer of [repair.fixer,repair.revisionFixer]){
      if(!fixer)continue
      const revision=fixer===repair.revisionFixer
      const row=el('div','review-context-run');row.append(badge(revision?'Fixer revision':'Native Fixer','reviewer'),badge(fixer.status,fixer.status==='completed'?'added':'finding'))
      if(fixer.pagesRead!=null)row.append(el('small','review-muted',fixer.pagesRead+' / '+fixer.totalPages+' evidence pages · '+(fixer.plannedFiles??0)+' staged files'))
      if(fixer.callId)row.append(action(revision?'Revision Trajectory ↗':'Fixer Trajectory ↗',()=>trajectory(fixer),'review-link'))
      if(fixer.summary)row.append(el('p','',fixer.summary))
      section.append(row)
    }
    if(repair.changes?.length)section.append(el('small','review-muted',repair.changes.length+' applied files · '+repair.changes.map(change=>change.path).join(', ')))
    if(repair.externalChanges?.length)section.append(el('small','review-muted','Concurrent workspace changes · '+repair.externalChanges.join(', ')))
    if(repair.repairReviewId)section.append(action('Open repair diff',run(()=>openReviewSnapshot(repair.repairReviewId))))
    if(repair.reReviewTask){const cycle=repair.reReviewTask;section.append(el('small','review-muted',`Re-review cycle #${cycle.cycleNumber} · ${cycle.status}`));if(!repair.rounds?.length&&cycle.reviewSessionId&&cycle.reviewSessionId!==sessionId)section.append(action('Open re-review task',()=>openReviewTask(cycle.reviewSessionId)))}
    if(repair.canCancel)section.append(action('Cancel '+(repair.reReviewTask?'re-review':'repair'),run(async()=>{await call('cancel-repair');message('Stopping repair workflow…')})))
    if(repair.verificationScope)section.append(el('small','review-muted',`${repair.verificationScope.selected} / ${repair.verificationScope.total} findings selected for verification · ${repair.verificationScope.skipped} skipped`))
    if(repair.verifiers?.length){
      section.append(el('strong','','Post-fix verification'))
      for(const verifier of repair.verifiers){
        const row=el('div','review-context-run');row.append(roleBadge(verifier.role),badge(verifier.status,verifier.status==='completed'?'added':'finding'),el('small','review-muted',verifier.assessed+' / '+verifier.expected+' fixes assessed'))
        if(verifier.callId)row.append(action('Verification Trajectory ↗',()=>trajectory(verifier),'review-link'))
        if(verifier.error)row.append(el('small','review-muted',verifier.error))
        section.append(row)
      }
    }
    if(repair.outcomes?.length){
      const verified=repair.outcomes.filter(item=>item.status==='verified-fixed').length
      section.append(badge(verified+' / '+repair.outcomes.length+' verified fixed',verified===repair.outcomes.length?'added':'finding'))
    }
    if(repair.regression){section.append(el('p','','Repair diff re-review · '+repair.regression.status+' · '+repair.regression.openFindings+' open findings'));if(repair.regression.plan)section.append(el('small','review-muted',`${repair.regression.plan.plannedCalls} planned calls · ${repair.regression.plan.cacheHits} cached`))}
    if(full&&repair.issues?.length){
      const decisions=Map.groupBy(repair.votes??[],vote=>vote.findingId)
      for(const issue of repair.issues){
        const outcome=repair.outcomes?.find(item=>item.id===issue.id),fix=repair.fixer?.items?.find(item=>item.id===issue.id)
        const decision=repair.decisions?.find(choice=>choice.id===issue.id)?.decision
        const status=decision==='reject'?'Fix rejected':outcome?.status??(decision==='accept'?'Fix accepted':fix?.status==='addressed'?'Proposed':fix?.status??'pending')
        const card=el('article','review-finding');card.append(badge(status,outcome?.status==='verified-fixed'?'added':'finding'),el('strong','',issue.finding.title),el('p','',fix?.reason??issue.finding.explanation))
        if(decisions.get(issue.id)?.length){
          const audit=el('details','review-report-audit');audit.append(el('summary','','Verification evidence'))
          for(const vote of decisions.get(issue.id)){
            const judgment=el('div','review-peer-judgment');judgment.append(roleBadge(vote.role),badge(vote.verdict==='reject'?'corrected':vote.verdict==='confirm'?'still present':'uncertain',vote.verdict==='reject'?'added':'finding'),el('p','',vote.reason))
            for(const ref of vote.references??[])if(repair.repairReviewId)judgment.append(action(ref.side+' · '+ref.path+':'+ref.line,run(()=>openReviewSnapshot(repair.repairReviewId,ref)),'review-link'))
            if(vote.native?.callId)judgment.append(action('Verification Trajectory ↗',()=>trajectory(vote.native),'review-link'))
            audit.append(judgment)
          }
          card.append(audit)
        }
        section.append(card)
      }
    }
    content.append(section)
  }
  function sourceAction(ref) {
    return action(ref.side+' · '+ref.path+':'+ref.line,async()=>{side.value=ref.side;await selectFile(ref.path);await focusLine(ref.path,{side:ref.side,line:ref.line})},'review-link')
  }
  function markdownReport(data) {
    const report=data.report,candidates=new Map((report.candidates??[]).map(finding=>[finding.id,finding]))
    const lines=['# Code Review','',`Review ${report.status} · ${report.recommendation.replaceAll('-',' ')}`,`Reviewed ${report.coverage.reviewedFiles}/${report.coverage.totalFiles} changed files · ${report.coverage.roles.join(', ')}`,'']
    if(report.counts)lines.push(...Object.entries(report.counts).map(([label,count])=>`- ${label}: ${count}`),'')
    const validation=review.repairValidation??data.repair?.validation
    if(validation){lines.push('## Post-fix tests & evals','',`Validation: ${validation.status} · Tests: ${validation.testStatus}`,'',...(validation.tests??[]).map(test=>`- ${test.workdir} · ${test.command}: ${test.status}${test.exitCode==null?'':' (exit '+test.exitCode+')'}`),...(validation.evals??[]).map(check=>`- ${check.title}: ${check.status} — ${check.summary}`),...(validation.scenarios??[]).map(scenario=>`- Scenario ${scenario.id}: ${scenario.status}`),'')}
    for(const group of report.groups??[]) {
      const finding=candidates.get(group.primary);if(!finding)continue
      lines.push(`## ${finding.title} (${group.status}, ${finding.severity})`,'',`${finding.path}:${finding.line} (${finding.side}) · ${group.state}`,finding.explanation,`Reviewers: ${group.roles.join(', ')}`,'')
      if(finding.fix)lines.push(`Suggested fix: ${finding.fix}`)
      if(finding.verification)lines.push(`Verification: ${finding.verification}`)
      for(const id of group.members)for(const vote of (report.assessments??[]).filter(vote=>vote.findingId===id))lines.push(`- ${vote.role} ${vote.verdict}: ${vote.reason} (${vote.references.map(ref=>`${ref.path}:${ref.line} ${ref.side}`).join(', ')})`)
      lines.push('')
    }
    if(report.conflicts?.length)lines.push('## Contradictions','',...report.conflicts.map(conflict=>`- ${conflict.status}: ${conflict.findings.map(id=>candidates.get(id)?.title??id).join(' / ')}${conflict.accepted?' · accepted '+candidates.get(conflict.accepted)?.title:''}`),'')
    if(data.repair?.id) {const repair=data.repair;lines.push('## Native repair & re-review','',`Status: ${repair.status}`,`Applied files: ${(repair.changes??[]).map(change=>change.path).join(', ')}`,'',...(repair.outcomes??[]).map(outcome=>`- ${repair.issues?.find(issue=>issue.id===outcome.id)?.finding.title??outcome.id}: ${outcome.status}`),'');if(repair.regression)lines.push(`Regression review: ${repair.regression.status}, ${repair.regression.openFindings} open findings`,'')}
    if(data.human?.length)lines.push('## Manual and imported findings','',...data.human.map(finding=>`- ${finding.path}:${finding.line} · ${finding.title}: ${finding.explanation}`))
    return lines.join('\n')
  }
  async function renderFinalReport(content,refresh=false) {
    const id=review.id, selection=reportSelection,requestId=++reportRequest
    if(!refresh)content.append(el('h3','','Final Code Review report'),el('small','review-muted','Loading report…'))
    try {
      const data=await call('review-report',reportSelection?{reportId:reportSelection}:{})
      if (requestId!==reportRequest||!content.isConnected||review.id!==id||activeTab!=='report'||selection!==reportSelection) return
      const scroll=detail.scrollTop,listScroll=content.querySelector('.review-fix-list')?.scrollTop??0
      content.replaceChildren(el('h3','','Final Code Review report'))
      if (data.history?.length) {
        const history=select('Consensus report history',[['',data.cycleReport?'This cycle’s report':'Latest report'],...data.history.map(entry=>[entry.id,new Date(entry.started).toLocaleString()+' · '+entry.status])],reportSelection)
        history.addEventListener('change',()=>{closePreview();reportSelection=history.value;content.replaceChildren();void renderFinalReport(content)})
        content.append(history)
      }
      const report=data.report
      const current=!reportSelection&&(!data.cycleReport||data.cycleReport===review.consensus?.id)
      const busy=!!(data.automation?.activeCycle||['starting','queued','running'].includes(data.automation?.status)||data.job?.status==='running'||report?.status==='running'||currentDetail?.job?.status==='running')
      const locked=busy||['running','awaiting-approval','awaiting-review'].includes(data.repair?.status)
      if(current){
        renderFixPicker(content,data.repair,report,busy)
        renderRepair(content,data.repair,true,busy)
      }
      const controls=el('div','review-actions')
      if(data.candidateCount&&current) {
        const reconcile=action('Reconcile findings',run(async()=>{reconcile.disabled=true;try{const created=await call('start-consensus');progressKey=undefined;void pollReview();if(created.reviewSessionId)openReviewTask(created.reviewSessionId)}finally{reconcile.disabled=false}}))
        reconcile.disabled=locked
        controls.append(reconcile)
        if(data.job?.canCancel)controls.append(action('Cancel reconciliation',run(async()=>{await call('cancel-consensus');message('Stopping peer review…')})))
      }
      if (current && review.files.some(file => file.diffAvailable)) {
        const separate = action('Run separate review task', startReview)
        separate.disabled = locked || !ready || launching
        controls.append(separate)
      }
      if(controls.childElementCount)content.append(controls)
      if(review.repairValidation)renderValidation(content,review.repairValidation)
      if(!reportSelection&&data.automation)renderAutomation(content,data.automation)
      if (!report) content.append(el('p','review-muted',busy ? 'Waiting for the review report…' : 'Start an AI review to generate the report.'))
      else {
        const coverage=report.coverage
        const header=el('div','review-report-header')
        header.append(badge(report.recommendation.replaceAll('-',' '),report.recommendation==='needs-changes'?'finding':'added'),badge(report.status,report.status==='completed'?'added':'finding'),
          el('small','review-muted',coverage.reviewedFiles+' / '+coverage.totalFiles+' changed files · '+coverage.roles.length+' reviewer roles'))
        if (report.status==='stale') header.append(el('p','','A newer independent review invalidated this report.'))
        if (report.status==='partial') header.append(el('p','','Some files, source evidence or reviewer assessments are incomplete.'))
        if (report.counts) {
          const metrics=el('div','review-report-metrics')
          for (const [label,value] of Object.entries({Candidates:report.counts.candidates,Unique:report.counts.unique,'Duplicates merged':report.counts.duplicates,Confirmed:report.counts.confirmed,Rejected:report.counts.rejected,Disputed:report.counts.disputed,Unverified:report.counts.unverified,'Conflicts resolved':report.counts.resolvedConflicts})) {
            const item=el('div');item.append(el('strong','',value),el('small','',label));metrics.append(item)
          }
          header.append(metrics)
        }
        header.append(action('Export Markdown',()=>download(markdownReport(data),'graph-map-code-review-report.md')),action('Export JSON',()=>download(data,'graph-map-code-review-report.json')))
        content.append(header)
        renderPeerExecution(content,report)
        const candidates=new Map((report.candidates??[]).map(finding=>[finding.id,finding]))
        const assessments=Map.groupBy(report.assessments??[],assessment=>assessment.findingId)
        if (report.groups?.length) content.append(el('h4','','Consolidated findings'))
        for (const group of report.groups??[]) {
          const finding=candidates.get(group.primary)
          if (!finding) continue
          const card=el('article','review-finding review-report-finding');card.dataset.state=group.state;card.dataset.consensus=group.status
          const tags=el('div','review-actions');tags.append(badge(group.status,group.status==='confirmed'?'added':'finding'),badge(finding.severity,'finding'),badge(group.state))
          for(const role of group.roles)tags.append(roleBadge(role))
          card.append(tags,el('strong','',finding.title),el('p','',finding.explanation),sourceAction(finding))
          if (finding.fix) card.append(el('p','','Suggested fix · '+finding.fix))
          if (finding.verification) card.append(el('p','','Verify · '+finding.verification))
          if (group.members.length>1) card.append(el('small','review-muted',group.members.length+' original findings reconciled into one issue.'))
          const audit=el('details','review-report-audit');audit.append(el('summary','','Original findings and peer assessments'))
          for (const memberId of group.members) {
            const member=candidates.get(memberId);if(!member)continue
            const source=el('div','review-report-original');source.append(roleBadge(member.role),badge(member.severity,'finding'),el('strong','',member.title),sourceAction(member),el('p','',member.explanation))
            if(member.fix)source.append(el('p','','Suggested fix · '+member.fix))
            if(member.native?.callId)source.append(action('Original Trajectory ↗',()=>trajectory(member.native),'review-link'))
            for(const vote of assessments.get(memberId)??[]) {
              const judgment=el('div','review-peer-judgment');judgment.append(roleBadge(vote.role),badge(vote.verdict,vote.verdict==='confirm'?'added':vote.verdict==='reject'?'removed':'affected'),el('p','',vote.reason))
              for(const ref of vote.references??[])judgment.append(sourceAction(ref))
              if(vote.native?.callId)judgment.append(action('Assessment Trajectory ↗',()=>trajectory(vote.native),'review-link'))
              source.append(judgment)
            }
            audit.append(source)
          }
          card.append(audit);content.append(card)
        }
        if (report.conflicts?.length) content.append(el('h4','','Contradictions'))
        for (const conflict of report.conflicts??[]) {
          const card=el('article','review-finding');card.append(badge(conflict.status,conflict.status==='resolved'?'added':'finding'))
          for (const candidateId of conflict.findings) { const finding=candidates.get(candidateId);if(finding)card.append(el('strong','',finding.title),sourceAction(finding)) }
          const accepted=candidates.get(conflict.accepted)
          card.append(el('p','',accepted?'Accepted after source-backed peer judgments · '+accepted.title:'Conflicting claims require further verification.'))
          content.append(card)
        }
      }
      if (data.human?.length) content.append(el('h4','','Manual and imported findings'))
      for(const finding of data.human??[]) { const card=el('article','review-finding');card.append(badge(finding.severity,'finding'),el('strong','',finding.title),el('p','',finding.explanation),sourceAction(finding));content.append(card) }
      if(refresh){
        detail.scrollTop=scroll
        const list=content.querySelector('.review-fix-list')
        if(list)list.scrollTop=listScroll
      }
    } catch (error) { if(content.isConnected&&requestId===reportRequest)content.replaceChildren(el('p','review-muted',error.message)) }
  }
  function reviewBusy(file) {
    return launching || cycleBusy(review) || file.job?.status==='running' || reviewing.has(review.id+':'+file.path) || (file.contextRuns??[]).some(run=>['starting','running'].includes(run.status))
  }
  const reviewDisabled = file => !selectedFile() || !file.diffAvailable || reviewBusy(file) || pendingRepair(review)
  async function runReview(button, fields) {
    if (launching) return
    const key=review.id+':'+fields.path
    reviewing.add(key); button.disabled = true
    refreshLaunch()
    message('Collecting complete source and dependency chains, then running independent Harness reviews for ' + fields.path + '…')
    try {
      const created=await call('start-reviewers',fields)
      progressKey=undefined
      if(created.reviewSessionId)openReviewTask(created.reviewSessionId)
    } finally { reviewing.delete(key); refreshLaunch(); if (button.isConnected && currentDetail) button.disabled = reviewDisabled(currentDetail); void pollReview() }
  }
  function assistanceButton(file, finding) {
    const plan = reviewAssistance({review,file,finding,readOnlyChat,currentCycle:currentCycle()})
    if (plan.issueId) {
      return action(plan.label, () => {
        selectedIssues(review.repair).add(plan.issueId)
        openFinalReport()
      },'button compact review-fix-action')
    }
    if (plan.request) {
      const start = action(plan.label, () => runReview(start,plan.request))
      start.dataset.reviewTests='true'
      start.disabled = reviewDisabled(file)
      return start
    }
    return action(plan.label, () => ask(plan.prompt))
  }
  function renderFindings(content, file, selectedRecord) {
    if (!selectedRecord) { content.append(el('p', 'review-muted', 'Select a changed file to review its diff.')); return }
    const tools = el('div', 'review-actions')
    const role = select('Reviewer', [['smart','Smart selection'],['all', 'All 7 reviewers'], ...roles.map(role => [role, titleCase(role)])])
    const useCache=el('input');useCache.type='checkbox';useCache.checked=review.automatic?.useCache!==false;useCache.setAttribute('aria-label','Reuse cached analysis')
    const cacheLabel=el('label','review-check');cacheLabel.append(useCache,' Reuse cached analysis')
    const askRequirements = field('Task requirements (optional)', review.task?.prompt ?? '')
    const evaluate = action('Review this file', () => runReview(evaluate, {
      path: file.path, roles: role.value === 'all' ? roles : [role.value], requirements: askRequirements.value,useCache:useCache.checked
    }))
    const busy = reviewBusy(file), repairLocked = pendingRepair(review)
    evaluate.disabled = !file.diffAvailable || busy || repairLocked
    tools.append(role, askRequirements, evaluate,cacheLabel)
    if (file.job?.canCancel) tools.append(action('Cancel review',run(async()=>{ await call('cancel-reviewers',{path:file.path}); message('Stopping native reviewers…') })))
    content.append(tools)
    if(currentCycle()&&review.repair?.canStart&&review.repair.eligibleCount)content.append(action('Choose fixes in final report',openFinalReport,'button compact review-fix-action'))
    if(currentCycle()&&review.repair)renderRepair(content,review.repair,false,busy)
    if(selectedRecord.risk){const risk=selectedRecord.risk;content.append(el('small','review-muted',`${risk.risk} risk · ${risk.reasons.join(' · ')} · recommended: ${risk.roles.join(', ')}`))}
    if(review.repairValidation)renderValidation(content,review.repairValidation)
    if(review.automation)renderAutomation(content,review.automation)
    content.append(el('small','review-muted','Native reviewers report findings live. Peer reviewers and a coordinator then verify evidence, reconcile duplicates and resolve disagreements.'))
    const execution=el('div','review-native-tree')
    if (file.contextRuns?.length) execution.append(el('strong','','Reviewer execution'))
    for (const run of file.contextRuns ?? []) {
      const row = el('div','review-context-run')
      row.append(roleBadge(run.role),badge(run.status ?? (run.error ? 'error' : run.partial ? 'partial' : 'complete'),run.error?'finding':'added'),badge((run.count??0)+' findings'))
      if (run.status==='completed'&&run.partial) row.append(badge('partial evidence','finding'))
      if(run.cached)row.append(el('small','review-muted','Reused an exact dependency and model analysis.'))
      else if (run.childSessionId) row.append(el('small','review-muted','Native subagent · '+run.childSessionId))
      if(run.dependencyCache==='hit')row.append(el('small','review-muted','Dependency context cache hit'))
      if(run.methodCacheHits)row.append(el('small','review-muted',run.methodCacheHits+' cached method analyses'))
      row.append(el('small','review-muted',contextLabel(run.context)))
      if (run.callId) row.append(action(run.cached?'Cached Trajectory ↗':'Trajectory ↗',()=>trajectory(run),'review-link'))
      if (run.error) row.append(el('small','review-muted',run.error))
      else if (run.stage) row.append(el('small','review-muted',run.stage+' · page '+run.page+' · '+(run.requests??0)+' completed passes'))
      else if (run.requests!=null) row.append(el('small','review-muted',run.requests+' completed passes'))
      execution.append(row)
    }
    if (execution.childElementCount) content.append(execution)
    if (review.consensus) { renderPeerExecution(content,review.consensus);content.append(action('Open final report',openFinalReport)) }
    if (file.legacyChecks?.length) content.append(el('small','review-muted','Earlier local-context checks · ' + file.legacyChecks.join(', ')))
    if (file.previousFindings?.length) {
      content.append(el('strong', '', 'Findings from the previous file version'))
      for (const prior of file.previousFindings) {
        const card = el('article','review-finding')
        card.append(badge(prior.state), el('strong','',prior.title), el('p','',prior.explanation))
        const recheck=action('Re-review on current code', run(async () => {
          message('Rechecking ' + prior.title + ' against the current file snapshot…')
          await call('start-reviewers', { path:file.path, roles:roles.includes(prior.role) ? [prior.role] : ['logic'], useCache:false,requirements:'Re-check the previous finding and report it only if still evidenced by the current diff: ' + prior.title + '\n' + prior.explanation })
          progressKey=undefined; void pollReview()
        }))
        recheck.disabled=evaluate.disabled
        card.append(recheck)
        content.append(card)
      }
    }
    if (file.checks.length) content.append(el('small', 'review-muted', 'Completed reviewers · ' + file.checks.join(', ')))
    if (file.findings.length) for (const finding of file.findings) {
      const card = el('article', 'review-finding')
      card.dataset.state = finding.state
      if (finding.consensus) { const labels=el('div','review-actions');for(const role of finding.consensus.roles)labels.append(roleBadge(role));labels.append(badge(finding.consensus.status,finding.consensus.status==='confirmed'?'added':'finding'));card.append(labels) }
      card.append(roleBadge(finding.role),badge(finding.severity, 'finding'), badge(finding.confidence), el('strong', '', finding.title), el('p', '', finding.explanation))
      if (finding.fix) card.append(el('p', '', 'Suggested fix · ' + finding.fix))
      if (finding.verification) card.append(el('p', '', 'Verify · ' + finding.verification))
      if (finding.related?.length) {
        const references = el('div','review-related-evidence')
        references.append(el('strong','','Dependency evidence'))
        for (const ref of finding.related) references.append(action(ref.side + ' · ' + ref.path + ':' + ref.line + ' · ' + ref.symbol,
          async () => { side.value=ref.side; await selectFile(ref.path); await focusLine(ref.path,{side:ref.side,line:ref.line}) },'review-link'))
        card.append(references)
      }
      const controls = el('div', 'review-actions')
      controls.append(action(finding.side + ':' + finding.line, () => focusLine(file.path, finding), 'review-link'), assistanceButton(file,finding))
      for(const [state,label] of [['resolved','Resolve'],['dismissed','Dismiss']]){
        const decide=action(finding.state===state?'Reopen':label,run(async()=>{
          await call('finding', { path: file.path, finding: finding.id, state: finding.state === state ? 'open' : state })
          await updateSummary(); await loadImpact()
        }))
        decide.disabled=repairLocked&&!!finding.consensus
        if(decide.disabled)decide.title='Complete the repair and re-review before changing the confirmed findings.'
        controls.append(decide)
      }
      if (finding.native?.callId) controls.append(action('Reviewer Trajectory ↗',()=>trajectory(finding.native),'review-link'))
      card.append(controls); content.append(card)
    } else content.append(el('p', 'review-muted', 'No recorded findings for this file version.'))
    if (selectedLine && file.diffAvailable) {
      const form = el('div', 'review-form')
      const origin = el('div','review-muted')
      const line = selectedLine, path = file.path
      void call('origin',{path,...line}).then(data=>{
        if (!origin.isConnected || selectedLine!==line) return
        origin.replaceChildren(el('p','',data.context ?? ''))
        if(data.commit) origin.append(el('p','',data.commit.slice(0,12)+' · '+(data.author||'')+' · '+(data.summary||'')))
        for (const actionRecord of data.provenance ?? []) if(actionRecord.callId) origin.append(action('Trajectory · step '+actionRecord.seq,()=>parent.postMessage({kind:'ai-infra-graph-trajectory',sessionId,actionSessionId:actionRecord.sessionId,callId:actionRecord.callId},location.origin),'review-link'))
      }).catch(()=>{})
      const title = field('Finding title')
      const description = el('textarea'); description.placeholder = 'Evidence and expected behavior'
      const level = select('Severity', ['critical','high','medium','low','suggestion'].map(s => [s,titleCase(s)]), 'medium')
      form.append(origin,el('strong', '', 'New finding · ' + selectedLine.side + ':' + selectedLine.line), title, description, level,
        action('Save finding', run(() => saveFinding({ ...selectedLine, severity:level.value, title:title.value, explanation:description.value }))))
      content.append(form)
    }
  }
  function renderImpact(content, related) {
    if (!impact) return
    content.append(el('p', '', impact.direct + ' direct · ' + impact.reachable + ' reachable files. Static dependencies indicate possible downstream effects.'))
    if (related?.route) {
      const route = el('div', 'review-route')
      for (const path of related.route) route.append(action(path, () => selectFile(path), 'review-link'))
      content.append(route)
      if (related.site) content.append(el('p', 'review-muted', related.site.relation + (related.site.line ? ' · line ' + related.site.line : '')))
    }
    if (review.cycles.status === 'fail') {
      content.append(el('h4', '', 'New circular dependencies'))
      for (const edge of review.cycles.evidence) content.append(action(edge.path + ' → ' + edge.target, () => selectFile(edge.path), 'review-link'))
    }
    content.append(el('h4', '', 'Related tests'))
    for (const test of impact.tests) content.append(action(test.path, () => { activeTab = 'impact'; renderDetail(test) }, 'review-link'))
    if (!impact.tests.length) content.append(el('small', 'review-muted', 'No indexed test callers found.'))
    if (currentDetail.provenance?.length) for (const item of currentDetail.provenance) {
      if (item.callId) content.append(action('Trajectory · step ' + item.seq, () => parent.postMessage({ kind:'ai-infra-graph-trajectory', sessionId, actionSessionId:item.sessionId, callId:item.callId }, location.origin)))
    }
  }
  function renderCoverage(content, file) {
    const path = field('Project-relative coverage report', 'coverage/lcov.info')
    content.append(el('p', 'review-muted', 'Import a report produced for the captured comparison. Supports LCOV, Istanbul, coverage.py, Clover and JaCoCo.'))
    content.append(path, action('Import coverage', run(async () => {
      const result = await call('coverage', { path:path.value })
      message(result.imported + ' coverage file records imported.'); await loadImpact()
    })))
    if (file.coverage) {
      const data = file.coverage
      content.append(el('h4', '', 'Measured coverage'))
      for (const [name,value] of [['File lines',data.whole],['Changed executable lines',data.changed],['Branches',data.branches]]) content.append(el('p', '', name + ' · ' + ratio(value)))
      content.append(el('small', 'review-muted', data.unknownChanged + ' changed lines have no execution record.'))
      for (const method of data.methods) content.append(action(method.name + ' · ' + ratio(method), () => focusLine(file.path, { line: method.line, side: 'after' }), 'review-link'))
    }
    content.append(assistanceButton(file))
    if (readOnlyChat) content.append(el('small','review-muted','The Tests reviewer checks this change in a new task. Select confirmed findings in the final report to preview test fixes.'))
  }
  function renderRequirements(content) {
    for (const check of [...(review.requirements ?? []), ...(review.evals ?? [])]) {
      const item = el('div', 'review-requirement'); item.append(badge(check.status), el('strong', '', check.title), el('p', '', check.summary)); content.append(item)
    }
    for (const check of review.customRequirements ?? []) {
      const item = el('div', 'review-requirement'); item.append(badge(check.status), el('strong', '', check.title), action(check.path, () => selectFile(check.path), 'review-link'), el('p', '', check.evidence)); content.append(item)
    }
    if (!selectedFile()) return
    const title = field('Requirement'), evidence = field('Evidence or test result')
    const outcome = select('Requirement status', [['unknown','Unknown'],['pass','Verified'],['fail','Unmet']])
    content.append(title, evidence, outcome, action('Link requirement to file', run(async () => {
      await updateSummary(await call('requirement',{ path:selected, title:title.value, evidence:evidence.value, status:outcome.value })); renderDetail()
    })))
    content.append(action('Check requirements with reviewer', () => { activeTab = 'findings'; renderDetail() }))
  }
  function renderRuntime(content) {
    const values = review.measurements ?? {}
    const traceList = el('div', 'review-runtime')
    traceList.append(el('strong','','Available OpenTelemetry traces'))
    const choices = select('Available traces',[])
    choices.multiple = true; choices.size = 5
    traceList.append(choices, action('Refresh traces',run(loadTraces)))
    content.append(traceList)
    async function loadTraces() {
      const status = await get('runtime-traces',{},controller.signal)
      if (!choices.isConnected) return
      choices.replaceChildren()
      for (const trace of status.traces ?? []) choices.append(new Option(trace.name + ' · ' + exact(trace.duration_ms) + ' ms · ' + trace.id.slice(0,8),trace.id))
      if (!choices.length) choices.append(new Option('No collected traces yet',''))
    }
    void loadTraces().catch(reportError)
    for (const phase of ['before', 'after']) {
      const data = values[phase], group = el('div', 'review-runtime')
      group.append(el('strong', '', titleCase(phase)))
      if (data) {
        group.append(el('p', '', data.route + ' · ' + data.samples + ' samples'), el('p', '', 'Median ' + exact(data.medianMs) + ' ms · p95 ' + exact(data.p95Ms) + ' ms'),
          el('p', '', 'SQL spans / run ' + exact(data.sql) + ' · HTTP / run ' + exact(data.http) + ' · errors ' + data.errors))
        for (const trace of data.traceIds) group.append(action(trace.slice(0, 12) + ' ↗', () => openRequest(trace), 'review-link'))
        for (const node of data.slow.filter(node => node.path).slice(0, 3)) group.append(action(node.path + ' · ' + exact(node.durationMs) + ' ms', () => selectFile(node.path), 'review-link'))
      } else group.append(el('small', 'review-muted', 'No samples assigned.'))
      const traces = field('Trace IDs, separated by spaces')
      group.append(traces, action('Use selected traces',()=>{traces.value=[...choices.selectedOptions].map(option=>option.value).filter(Boolean).join(' ')}), action('Assign ' + phase + ' samples', run(async () => {
        await updateSummary(await call('measure', { side:phase, traces:traces.value.trim().split(/[ ,]+/).filter(Boolean) })); renderDetail()
      })))
      content.append(group)
    }
    if (values.before && values.after) {
      const a = values.before, b = values.after
      content.append(el('strong', '', 'Observed differences'), el('p', '', 'Median Δ ' + exact(b.medianMs - a.medianMs) + ' ms · p95 Δ ' +
        exact(b.p95Ms - a.p95Ms) + ' ms · SQL Δ ' + exact(b.sql - a.sql)))
      content.append(el('small', 'review-muted', 'Use matching conditions and request data. Samples are assigned by the reviewer.'))
    }
    for (const trace of review.exactTraces ?? []) if (!trace.archived) content.append(action('Task trace ' + trace.traceId.slice(0, 12), () => openRequest(trace.traceId), 'review-link'))
    content.append(action('Open live Request Flow', () => openRequest()))
  }
  function renderHistory(content) {
    const config = review.automatic ?? {capture:false,models:false,limit:3,separateTask:true,smartReview:true,useCache:true}
    const capture = el('input'); capture.type = 'checkbox'; capture.checked = config.capture
    const models = el('input'); models.type = 'checkbox'; models.checked = config.models
    const captureLabel = el('label','review-check'); captureLabel.append(capture, ' Capture task source snapshots')
    const modelsLabel = el('label','review-check'); modelsLabel.append(models, ' Automatically start Code Review after a task')
    const smart=el('input');smart.type='checkbox';smart.checked=config.smartReview!==false
    const smartLabel=el('label','review-check');smartLabel.append(smart,' Select reviewers by risk')
    const cache=el('input');cache.type='checkbox';cache.checked=config.useCache!==false
    const cacheLabel=el('label','review-check');cacheLabel.append(cache,' Reuse cached dependency and reviewer analysis')
    const limit = field('Max changed files per review task',String(config.limit),'number'); limit.min='1'; limit.max='10'
    const limitLabel = el('label','review-check','Files per review task')
    limitLabel.append(limit)
    const settings = el('div','review-form')
    settings.append(el('strong','','Task review settings'),captureLabel,modelsLabel,el('small','review-muted','Every Code Review cycle runs in a fresh native Harness task.'),el('small','review-muted','Choose which findings to fix in the final report. Each repair and re-review starts on your request.'),smartLabel,cacheLabel,limitLabel,
      el('small','review-muted','Capturing source adds work at the task boundaries. AI reviews use the selected Harness model and may consume tokens.'),
      action('Save settings',run(async()=>{
        review.automatic = await post({action:'settings',capture:capture.checked,models:models.checked,limit:Number(limit.value),smartReview:smart.checked,useCache:cache.checked})
        message('Review settings saved. ' + refreshLaunch().hint); if (currentDetail) renderDetail(); else {detail.replaceChildren();renderHistory(detail)}
      })))
    content.append(settings)
    const verdict = review.verdict?.status ?? 'unrated'
    content.append(el('h4', '', 'Review verdict · ' + verdict))
    for (const value of ['approved', 'needs-changes', 'unrated']) content.append(action(titleCase(value), run(async () => {
      await updateSummary(await call('verdict',{verdict:value})); if (currentDetail) renderDetail(); else {detail.replaceChildren();renderHistory(detail)}
    })))
    if (review.task) content.append(action('Task Replay & Trajectory', () => { close(); openHistory() }))
    if (review.pr) {
      content.append(el('h4', '', 'GitHub PR #' + review.pr.number))
      const anchor = el('a', 'review-link', review.pr.title); anchor.href = review.pr.url; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; content.append(anchor)
      for (const comment of review.pr.comments ?? []) content.append(el('p', 'review-muted', comment.author + ' · ' + comment.path + ' · ' + comment.body))
      const publication = select('GitHub review action', [['COMMENT','Comment'],['APPROVE','Approve'],['REQUEST_CHANGES','Request changes']])
      const body = field('Review summary'), include = el('input'); include.type = 'checkbox'
      const label = el('label', 'review-check'); label.append(include, ' Include open inline findings')
      content.append(publication, body, label, action('Publish to GitHub…', run(async () => {
        if (!window.confirm('Publish this review to GitHub PR #' + review.pr.number + '?')) return
        const result = await call('publish', { event:publication.value, body:body.value, includeFindings:include.checked })
        message('GitHub review published · ' + result.state)
      })))
    }
    content.append(el('h4', '', 'Local review history'))
    for (const entry of review.history ?? []) {
      content.append(el('p', 'review-muted', new Date(entry.created).toLocaleString() + ' · ' + String(entry.base).slice(0, 12) + ' → ' +
        String(entry.head).slice(0, 12) + ' · ' + entry.files + ' files'))
      if (entry.saved) content.append(action('Restore saved snapshot', () => load({ savedId: entry.id }), 'review-link'))
      else if (entry.base !== 'task' && !entry.base.startsWith('task-before:') && entry.head !== 'work') content.append(action('Open comparison', () => { source.value = 'git'; switchSource(); base.value = entry.base; target.value = entry.head; void load() }, 'review-link'))
    }
  }
  switchSource()
  return { open, close, get active() { return !pane.hidden } }
}
