import { button, el } from './code-links.js'

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '—'
  if (ms < 1) return ms.toFixed(3) + ' ms'
  if (ms < 1000) return ms.toFixed(ms < 10 ? 2 : 1) + ' ms'
  return (ms / 1000).toFixed(2) + ' s'
}

export function otlpSettings(connection) {
  if (!connection) return ''
  return [
    'export OTEL_TRACES_EXPORTER=otlp',
    'export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
    'export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf',
    "export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT='" + connection.endpoint + "'",
    "export OTEL_EXPORTER_OTLP_TRACES_HEADERS='" + connection.header + '=' + connection.token + "'",
    'export OTEL_BSP_SCHEDULE_DELAY=250',
    'export OTEL_PROPAGATORS=tracecontext,baggage',
    'export OTEL_METRICS_EXPORTER=none',
    'export OTEL_LOGS_EXPORTER=none',
  ].join('\n')
}

export function createRuntimeTraceView({ get, request, onFlow, onStatus }) {
  const controls = el('div', 'runtime-trace-controls')
  controls.hidden = true
  const start = button('Start capture', () => changeCapture('start'))
  const stop = button('Stop capture', () => changeCapture('stop'))
  stop.disabled = true
  const captureState = el('span', 'runtime-capture-state', 'Capture off')
  captureState.setAttribute('role', 'status')
  const picker = el('select', 'runtime-trace-picker')
  picker.setAttribute('aria-label', 'Recorded trace')
  picker.disabled = true
  const followLabel = el('label', 'request-flow-check')
  const follow = el('input')
  follow.type = 'checkbox'; follow.checked = true
  followLabel.append(follow, document.createTextNode(' Follow latest'))
  const automatic = el('details', 'runtime-trace-settings runtime-auto-setup')
  const autoSummary = el('summary', '', 'Detecting project technologies…')
  const autoBody = el('div', 'runtime-auto-body')
  const autoTech = el('div', 'runtime-auto-technologies')
  const autoServices = el('div', 'runtime-auto-services')
  const autoNotice = el('p', 'runtime-trace-note')
  const autoRefresh = button('Detect again', () => changeSetup('refresh'))
  const runAll = button('Run instrumented services', async () => {
    const services = (autoPlan?.services ?? []).filter(service => service.launchable && !['running','starting'].includes(service.state))
      .sort((a, b) => Number(!!a.browser) - Number(!!b.browser))
    for (const service of services) {
      if (!active || !(await changeSetup('launch', service.id, true))) break
    }
  })
  runAll.disabled = true
  autoBody.append(autoTech, autoNotice, autoServices, runAll, autoRefresh)
  automatic.append(autoSummary, autoBody)
  const settings = el('details', 'runtime-trace-settings')
  settings.append(el('summary', '', 'OpenTelemetry setup'))
  const setup = el('div', 'runtime-trace-setup')
  const fields = el('input')
  fields.type = 'text'; fields.maxLength = 1000; fields.placeholder = 'order_id, item_count, status'
  fields.setAttribute('aria-label', 'Allowed data fields')
  const origin = el('input')
  origin.type = 'url'; origin.maxLength = 256; origin.placeholder = 'http://localhost:5173'
  origin.setAttribute('aria-label', 'Allowed browser origin')
  const fieldLabel = el('label', '', 'Allowed data fields (optional)')
  fieldLabel.append(fields)
  const originLabel = el('label', '', 'Browser origin (optional)')
  originLabel.append(origin)
  const note = el('p', 'runtime-trace-note', 'Graph Map configures detected development launchers automatically. For other SDKs, use the generated OTLP settings. Record selected fields as graphmap.request.<field> and graphmap.response.<field>.')
  const tests = el('div', 'runtime-trace-note')
  tests.append(el('strong', '', 'Trace an agent test'),
    el('p', '', 'Start capture and run a traced service. Ask the agent to use this command in Harness for Node HTTP tests.'),
    el('code', '', 'node --test --require "$DSH_GRAPH_MAP_NODE"'),
    el('p', '', 'The preload sends traceparent only to configured local origins. Other test runners can forward DSH_GRAPH_MAP_TRACEPARENT to the service. Confirmed calls appear in Agent trace & evals.'))
  const snippet = el('pre', 'runtime-trace-config')
  snippet.hidden = true
  const copy = button('Copy OTLP settings', async () => {
    try { await navigator.clipboard.writeText(snippet.textContent); copy.textContent = 'Copied' }
    catch {
      const range = document.createRange(); range.selectNodeContents(snippet)
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range)
      note.textContent = 'Select and copy the settings shown below.'
    }
  })
  copy.hidden = true
  setup.append(fieldLabel, originLabel, tests, note, snippet, copy)
  settings.append(setup)
  controls.append(start, stop, captureState, picker, followLabel, automatic, settings)

  let active = false, timer, controller, action, current = null, selectedId = '', rendered = '', lastList = '', lastConnection = ''
  let autoPlan, autoKey = '', setupAction, lastSetupCheck = 0
  const cancel = () => { clearTimeout(timer); controller?.abort() }
  function applyStatus(status) {
    current = status
    if (status.agentTestCommand) {
      tests.querySelector('code').textContent = status.agentTestCommand
      tests.lastElementChild.textContent = 'Run from the project root in the active Codex thread. Only configured local origins receive the trace context. Confirmed calls appear in Agent trace & evals.'
    }
    const enabled = !!status.active
    captureState.textContent = enabled ? '● Receiving spans' : 'Capture off'
    captureState.dataset.active = String(enabled)
    start.disabled = enabled || !!action; stop.disabled = !enabled || !!action
    fields.disabled = origin.disabled = enabled || !!action
    if (enabled) {
      fields.value = (status.fields ?? []).join(', ')
      origin.value = status.origin ?? ''
    }
    const connection = otlpSettings(status.connection)
    if (connection !== lastConnection) {
      lastConnection = connection
      snippet.textContent = connection
      snippet.hidden = copy.hidden = !connection
      copy.textContent = 'Copy OTLP settings'
      if (enabled) automatic.open = true
    }
    const traces = status.traces ?? []
    const listKey = JSON.stringify(traces.map(trace => [trace.id, trace.revision]))
    if (listKey !== lastList) {
      lastList = listKey
      picker.replaceChildren()
      for (const trace of traces) {
        const label = trace.name + ' · ' + trace.service + ' · ' + formatDuration(trace.duration_ms) +
          ' · ' + trace.span_count + ' spans · ' + trace.id.slice(0, 8)
        const option = el('option', '', label)
        option.value = trace.id; picker.append(option)
      }
    }
    if (follow.checked || !selectedId) selectedId = traces[0]?.id ?? ''
    picker.disabled = !traces.length
    if (selectedId) picker.value = selectedId
    if (status.setup) applySetup(status.setup)
    return traces.find(trace => trace.id === selectedId)
  }
  function applySetup(plan) {
    if (!plan?.available) return
    autoPlan = plan
    const key = JSON.stringify([plan.ready, plan.technologies, plan.services])
    if (key === autoKey) return
    autoKey = key
    const technologies = plan.technologies.map(item => item.name)
    autoSummary.textContent = technologies.length ? 'Auto setup · ' + technologies.slice(0, 4).join(', ') +
      (technologies.length > 4 ? ' +' + (technologies.length - 4) : '') : 'Auto setup'
    autoTech.replaceChildren()
    for (const tech of plan.technologies) {
      const badge = el('span', 'runtime-tech-badge', tech.name)
      badge.title = tech.evidence.join(', ')
      autoTech.append(badge)
    }
    autoNotice.textContent = (plan.ready ? 'OTLP environment prepared. Start a traced development service.' :
      'Start capture to configure the detected services automatically.') +
      (plan.containers ? ' Docker Compose / DDEV detected; the launch profiles below are local development processes.' : '')
    autoServices.replaceChildren()
    for (const service of plan.services) {
      const row = el('div', 'runtime-auto-service')
      const info = el('div', 'runtime-auto-service-info')
      info.append(el('strong', '', service.label), el('small', '', [service.path, service.port ? '127.0.0.1:' + service.port : '',
        service.coverage, service.reason, service.restartNeeded ? 'Restart to use current capture' : service.state,
        service.exitCode !== undefined ? 'Exit ' + service.exitCode : null].filter(Boolean).join(' · ')))
      const running = ['running','starting','stopping'].includes(service.state)
      const run = button(running ? 'Stop' : 'Run instrumented', () => changeSetup(running ? 'stop' : 'launch', service.id))
      run.setAttribute('aria-label', (running ? 'Stop ' : 'Run instrumented ') + service.label)
      run.disabled = running ? service.state === 'stopping' : !plan.ready || !service.launchable
      row.append(info, run); autoServices.append(row)
    }
    if (!plan.services.length) autoServices.append(el('p', 'runtime-trace-note', 'No supported local launch command was detected. Existing instrumented SDKs can still export to Graph Map.'))
    runAll.disabled = !plan.ready || !plan.services.some(item => item.launchable && !['running','starting','stopping'].includes(item.state))
  }
  async function changeSetup(kind, service, retain = false) {
    if (!active || setupAction) return false
    const mutation = new AbortController()
    setupAction = mutation
    autoNotice.textContent = kind === 'launch' ? 'Starting instrumented service…' : kind === 'stop' ? 'Stopping managed service…' : 'Detecting project technologies…'
    try {
      const plan = await request('runtime-setup', { action: kind, service }, mutation.signal)
      if (mutation.signal.aborted) return false
      autoKey = ''; applySetup(plan)
      return true
    } catch (error) {
      if (!mutation.signal.aborted) autoNotice.textContent = error.message || 'Automatic instrumentation unavailable.'
      return false
    } finally {
      if (setupAction === mutation) setupAction = undefined
      if (active && !retain) poll(true)
    }
  }
  async function poll(force = false) {
    if (!active || action) return
    cancel()
    const signalController = new AbortController()
    controller = signalController
    try {
      const status = await get('runtime-traces', {}, signalController.signal)
      if (signalController.signal.aborted) return
      const trace = applyStatus(status)
      if (!setupAction && Date.now() - lastSetupCheck > 1800) {
        lastSetupCheck = Date.now()
        try {
          const setup = await get('runtime-setup', {}, signalController.signal)
          if (!signalController.signal.aborted) applySetup(setup)
        } catch { if (!autoPlan && !signalController.signal.aborted) autoSummary.textContent = 'Technology detection unavailable' }
      }
      if (!trace) {
        if (rendered) { rendered = ''; onFlow(null) }
        onStatus(selectedId ? 'Selected trace is no longer available. Choose a trace or follow the latest.' :
          status.active ? 'Waiting for OpenTelemetry spans. Run a request in the instrumented application.' :
          'Start a local capture to view actual traces from an instrumented application.')
      } else {
        const key = trace.id + ':' + trace.revision
        if (force || rendered !== key) {
          const flow = await get('runtime-traces', { trace_id: trace.id }, signalController.signal)
          if (signalController.signal.aborted) return
          if (flow.available) { rendered = key; onFlow(flow) }
          else { rendered = ''; onFlow(null); onStatus(flow.reason || 'Trace unavailable.') }
        }
      }
    } catch (error) {
      if (!signalController.signal.aborted) onStatus(error.message || 'Trace receiver unavailable.')
    } finally {
      if (active && controller === signalController && !signalController.signal.aborted && !action) {
        timer = setTimeout(poll, current?.active ? 700 : 1800)
      }
    }
  }
  async function changeCapture(kind) {
    if (!active || action) return
    cancel()
    const mutation = new AbortController()
    action = mutation
    start.disabled = stop.disabled = true
    onStatus(kind === 'start' ? 'Starting local OTLP receiver…' : 'Stopping capture…')
    try {
      const status = await request('runtime-traces', { action: kind, fields: fields.value, origin: origin.value.trim() }, mutation.signal)
      if (!mutation.signal.aborted) applyStatus(status)
    } catch (error) {
      if (!mutation.signal.aborted) {
        onStatus(error.message || 'Capture could not be changed.')
        settings.open = true
        note.textContent = error.message || 'Capture could not be changed.'
      }
    } finally {
      if (action === mutation) action = undefined
      if (active) {
        if (current) applyStatus(current)
        else start.disabled = false
        poll(true)
      }
    }
  }
  picker.addEventListener('change', () => { selectedId = picker.value; follow.checked = false; poll(true) })
  follow.addEventListener('change', () => poll(true))
  return {
    controls,
    open(traceId) {
      if (traceId) { selectedId = traceId; follow.checked = false }
      active = true; controls.hidden = false; rendered = ''; lastSetupCheck = 0; poll(true)
    },
    close() { active = false; controls.hidden = true; cancel(); action?.abort(); setupAction?.abort(); action = setupAction = undefined; rendered = '' },
  }
}
