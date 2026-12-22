// Native graph events and Harness turn/tool signals are wake-ups. Persisted
// history is read by monotonic cursor, including on reconnect and during the
// bounded fallback poll when a different native process writes the index.
export function createLiveReplay({ taskState, graphEvents, sessionEvents, sync, onEnabled = () => {}, onActivity = () => {}, onState = () => {}, onError = () => {}, EventSourceClass = EventSource, pollMs = 5000 }) {
  let controller, work, graphStream, sessionStream, timer, poll, state, pending = {}, busy = false, generation = 0
  let enabled = false
  function queue(flags, boundary = false) {
    if (!enabled) return
    Object.assign(pending, flags)
    if (boundary) work?.abort()
    if (!busy && timer === undefined) timer = setTimeout(flush, 150)
  }
  async function flush() {
    timer = undefined
    if (!enabled || busy) return
    busy = true
    const lifetime = controller, version = generation
    work = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, work.signal])
    const flags = pending; pending = {}
    try {
      if (flags.state || !state) {
        const previous = state
        state = await taskState(signal)
        signal.throwIfAborted()
        if (!previous || previous.turn !== state.turn || previous.running !== state.running) { flags.graph = true; flags.actions = true }
      }
      const result = await sync(state, flags, signal)
      if (!signal.aborted && generation === version) onState(result)
    } catch (error) {
      if (!signal.aborted && generation === version) onError(error)
    } finally {
      if (generation === version) {
        busy = false; work = undefined
        if (enabled && Object.keys(pending).length && timer === undefined) timer = setTimeout(flush, 150)
      }
    }
  }
  function enable() {
    if (enabled) return
    enabled = true; generation++; controller = new AbortController(); state = undefined; pending = {}
    onEnabled(true); onState({ phase: 'connecting' })
    try {
      graphStream = new EventSourceClass(graphEvents)
      graphStream.addEventListener('graph_status', event => {
        try {
          const data = JSON.parse(event.data)
          if (data.dependency_changes?.history_id || data.reason === 'completed') queue({ graph: true })
        } catch { queue({ state: true, graph: true }) }
      })
      graphStream.addEventListener('resync', () => queue({ state: true, graph: true, actions: true }))
      graphStream.addEventListener('open', () => queue({ state: true, graph: true, actions: true }))
      graphStream.addEventListener('error', () => queue({ state: true, graph: true }))
      sessionStream = new EventSourceClass(sessionEvents)
      sessionStream.addEventListener('message', event => {
        let data
        try { data = JSON.parse(event.data) } catch { return }
        switch (data.kind) {
          case 'ready': onActivity(data.activity ?? null); queue({ state: true, graph: true, actions: true }); break
          case 'tool': onActivity(data.activity ?? null); if (data.affectsGraph !== false) queue({ actions: true }); break
          case 'mutation': queue({ actions: true }); break
          case 'turn-start': case 'turn-end': onActivity(null); queue({ state: true, graph: true, actions: true }, true); break
          case 'checkpoint': queue({ state: true, graph: true, actions: true, ...(data.status === 'started' ? { rebase: true } : {}) }); break
          case 'workspace-changed': disable(); break
          case 'resync': if ('activity' in data) onActivity(data.activity); queue({ state: true, graph: true, actions: true }); break
        }
      })
      sessionStream.addEventListener('error', () => queue({ state: true, graph: true, actions: true }))
    } catch (error) { onError(error) }
    // The fallback is one indexed cursor read during a running task, not a
    // graph rebuild or filesystem scan. It also recovers missed boundaries.
    poll = setInterval(() => queue({ state: true, graph: true }), pollMs)
    queue({ state: true, graph: true, actions: true })
  }
  function disable() {
    if (!enabled) return
    enabled = false; generation++; controller?.abort(); work?.abort(); graphStream?.close(); sessionStream?.close()
    clearTimeout(timer); clearInterval(poll); timer = poll = undefined; pending = {}; busy = false; work = undefined
    onActivity(null); onEnabled(false)
  }
  return { enable, disable, get enabled() { return enabled } }
}
