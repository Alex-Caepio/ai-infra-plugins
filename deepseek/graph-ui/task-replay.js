import { LIVE_MOTION_TIME } from './replay-motion.js'

// A replay is reconstructed from the immutable task baseline and the ordered
// batches persisted by the native index. Only the current state and the two
// boundary states are kept in memory, even for long tasks.
const linkKey = (source, target, relation) => JSON.stringify([source, target, relation])

function stateFromGraph(graph) {
  const links = new Map()
  for (const link of graph.links ?? []) {
    const key = linkKey(link.source, link.target, link.relation)
    links.set(key, (links.get(key) ?? 0) + link.count)
  }
  return { files: new Set(graph.files ?? []), links }
}
function cloneState(state) { return { files: new Set(state.files), links: new Map(state.links) } }
function graphFromState(state) {
  const files = new Set(state.files), links = []
  for (const [key, count] of state.links) {
    if (count <= 0) continue
    const [source, target, relation] = JSON.parse(key)
    files.add(source); files.add(target)
    links.push({ source, target, relation, count })
  }
  // The graph layout is sorted once from the universe, so frame generation
  // need not sort thousands of unchanged links on each update.
  return { files: [...files], links }
}
function equalState(left, right) {
  return left.files.size === right.files.size && [...left.files].every(file => right.files.has(file)) &&
    left.links.size === right.links.size && [...left.links].every(([key, count]) => right.links.get(key) === count)
}
function compileBatch(batch) {
  const changes = batch.dependency_changes ?? {}, links = new Map()
  for (const site of changes.sites ?? []) {
    if (site.change !== 'added' && site.change !== 'removed') continue
    const key = linkKey(site.source_file, site.target_file, site.relation)
    links.set(key, (links.get(key) ?? 0) + (site.change === 'added' ? 1 : -1))
  }
  const added = new Set(changes.files_added ?? []), removed = new Set(changes.files_removed ?? [])
  // Replacing a file at the same path leaves its membership unchanged.
  for (const path of added) if (removed.has(path)) { added.delete(path); removed.delete(path) }
  return { batch, links, added, removed }
}
function apply(state, delta, direction = 1) {
  let valid = true
  const add = direction === 1 ? delta.added : delta.removed
  const remove = direction === 1 ? delta.removed : delta.added
  for (const file of remove) { if (!state.files.delete(file)) valid = false }
  for (const file of add) { if (state.files.has(file)) valid = false; state.files.add(file) }
  for (const [key, difference] of delta.links) {
    const count = (state.links.get(key) ?? 0) + difference * direction
    if (count === 0) state.links.delete(key)
    else state.links.set(key, count)
    if (count < 0) valid = false
  }
  return valid
}

/** Stable layout universe: include transient files/links that vanish before the task ends. */
function createGraphUniverse(comparison, batches) {
  const files = new Set(), links = new Map()
  let snapshot
  function includeFile(file) { if (!files.has(file)) { files.add(file); snapshot = undefined } }
  function includeLink(source, target, relation) {
    includeFile(source); includeFile(target)
    const key = linkKey(source, target, relation)
    if (!links.has(key)) { links.set(key, { source, target, relation, count: 1 }); snapshot = undefined }
  }
  function includeBatch(batch) {
    const changes = batch.dependency_changes ?? {}
    for (const file of changes.files_added ?? []) includeFile(file)
    for (const file of changes.files_removed ?? []) includeFile(file)
    for (const site of changes.sites ?? []) includeLink(site.source_file, site.target_file, site.relation)
  }
  for (const graph of [comparison.before, comparison.after]) {
    for (const file of graph.files) includeFile(file)
    for (const link of graph.links) includeLink(link.source, link.target, link.relation)
  }
  for (const batch of batches) includeBatch(batch)
  return { includeBatch, get value() { return snapshot ??= { files: [...files], links: [...links.values()] } } }
}

function normalizeMembership(state, delta) {
  let valid = true
  // Older incomplete histories can contain redundant membership changes.
  // Normalize those to no-ops so backward seeks remain exactly reversible.
  for (const file of delta.added) if (state.files.has(file)) { delta.added.delete(file); valid = false }
  for (const file of delta.removed) if (!state.files.has(file)) { delta.removed.delete(file); valid = false }
  return valid
}

export function createTaskReplay(comparison, batches) {
  const ordered = [...new Map(batches.map(batch => [batch.id, batch])).values()].sort((a, b) => a.id - b.id)
  const deltas = ordered.map(compileBatch)
  const initial = stateFromGraph(comparison.before), recordedEnd = stateFromGraph(comparison.after)
  const derivedEnd = cloneState(initial)
  let valid = true, recordedValid = true
  for (const delta of deltas) {
    valid = normalizeMembership(derivedEnd, delta) && valid
    valid = apply(derivedEnd, delta) && valid
  }
  let consistent = valid && equalState(derivedEnd, recordedEnd)
  const universe = createGraphUniverse(comparison, ordered)
  const boundary = () => deltas.length + 1
  let state = cloneState(initial), eventPosition = 0, position = 0
  let updatedAt = comparison.captured_at ?? comparison.task?.started_at
  const liveAnchor = ordered.length, liveDeltas = []
  const liveState = cloneState(recordedEnd)
  let livePosition = liveAnchor

  function seekEvents(target) {
    // Long seeks may be cheaper from either boundary. No full graph is stored for each intermediate event.
    if (target < Math.abs(target - eventPosition) && target <= deltas.length - target) {
      state = cloneState(initial); eventPosition = 0
    } else if (deltas.length - target < Math.abs(target - eventPosition)) {
      state = cloneState(derivedEnd); eventPosition = deltas.length
    }
    while (eventPosition < target) apply(state, deltas[eventPosition++])
    while (eventPosition > target) apply(state, deltas[--eventPosition], -1)
  }
  // New live updates extend both the reconstructed history and the current
  // authoritative graph snapshot. Even a partially retained older history
  // can therefore display accurate states after the live anchor.
  function seekLive(target) {
    while (livePosition < target) apply(liveState, liveDeltas[livePosition++ - liveAnchor])
    while (livePosition > target) apply(liveState, liveDeltas[--livePosition - liveAnchor], -1)
  }
  function append(incoming) {
    const prior = Math.max(ordered.at(-1)?.id ?? 0, comparison.through_id ?? 0)
    const updates = [...new Map(incoming.map(batch => [batch.id, batch])).values()].filter(batch => batch.id > prior).sort((a, b) => a.id - b.id)
    for (const batch of updates) {
      const delta = compileBatch(batch), currentDelta = compileBatch(batch)
      valid = normalizeMembership(derivedEnd, delta) && valid; valid = apply(derivedEnd, delta) && valid
      recordedValid = normalizeMembership(recordedEnd, currentDelta) && recordedValid; recordedValid = apply(recordedEnd, currentDelta) && recordedValid
      ordered.push(batch); deltas.push(delta); liveDeltas.push(currentDelta); universe.includeBatch(batch); updatedAt = batch.at
    }
    consistent = valid && recordedValid && equalState(derivedEnd, recordedEnd)
    return updates.length
  }
  const startedAt = comparison.task?.started_at
  function endAt() { return comparison.task?.ended_at ?? updatedAt }
  function timeAt(step) {
    return step === 0 ? startedAt : step === boundary() ? endAt() : ordered[step - 1].at
  }
  return {
    get last() { return boundary() }, get eventCount() { return ordered.length }, get universe() { return universe.value }, get consistent() { return consistent },
    get position() { return position },
    append, timeAt, latestGraph() { return graphFromState(recordedEnd) },
    batchAt(step) { return step > 0 && step < boundary() ? ordered[step - 1] : undefined },
    stepForBatch(batchId) { const index = ordered.findIndex(batch => batch.id === batchId); return index < 0 ? undefined : index + 1 },
    seek(step) {
      const last = boundary()
      position = Math.max(0, Math.min(last, Math.trunc(Number(step) || 0)))
      seekEvents(Math.min(position, deltas.length))
      let previous, current
      if (position === 0) {
        previous = current = graphFromState(initial)
      } else if (position === last) {
        previous = graphFromState(state)
        current = graphFromState(recordedEnd)
      } else if (position > liveAnchor) {
        seekLive(position); current = graphFromState(liveState)
        const delta = liveDeltas[position - 1 - liveAnchor]
        apply(liveState, delta, -1); previous = graphFromState(liveState); apply(liveState, delta)
      } else {
        current = graphFromState(state)
        apply(state, deltas[position - 1], -1); previous = graphFromState(state); apply(state, deltas[position - 1])
      }
      return { position, last, batch: position > 0 && position < last ? ordered[position - 1] : null,
        time: timeAt(position), startedAt, endedAt: endAt(), previous, current, consistent,
        label: position === 0 ? 'Before task' : position === last ? (comparison.task?.ended_at ? 'After task' : 'Latest recorded state') : `Update ${position} of ${deltas.length}` }
    },
  }
}

export async function loadReplayBatches(getPage, signal, progress = () => {}) {
  const batches = new Map()
  let cursor = null
  do {
    signal?.throwIfAborted()
    const page = await getPage(cursor, signal)
    signal?.throwIfAborted()
    for (const batch of page.batches) batches.set(batch.id, batch)
    progress(batches.size)
    const next = page.next_before
    if (next !== null && (!Number.isSafeInteger(next) || next <= 0 || cursor !== null && next >= cursor)) throw new Error('Invalid task history cursor.')
    cursor = next
  } while (cursor !== null)
  return [...batches.values()].sort((a, b) => a.id - b.id)
}

const el = (tag, text, cls) => {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (cls) node.className = cls
  return node
}
const button = (text, title, action) => {
  const node = el('button', text, 'button compact'); node.type = 'button'; node.title = title; node.setAttribute('aria-label', title)
  node.addEventListener('click', action)
  return node
}
function elapsedText(milliseconds) {
  if (!Number.isFinite(milliseconds)) return '—'
  const seconds = Math.max(0, Math.floor(milliseconds / 1000)), hours = Math.floor(seconds / 3600)
  const rest = [Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, '0')).join(':')
  return hours ? `${hours}:${rest}` : rest
}

// Keep the live presentation responsive when a reconnect or a write burst
// makes many indexed frames available together. Every batch remains in the
// model/slider; only intermediate animation frames may be sampled.
export function queueLiveSteps(existing, incoming, maximum = 12) {
  const steps = [...new Set([...existing, ...incoming])]
  if (steps.length <= maximum) return steps
  return Array.from({ length: maximum }, (_, i) => steps[Math.round(i * (steps.length - 1) / (maximum - 1))])
}

/** Owns playback, one coalesced slider render and a bounded live-motion queue. */
export function mountTaskReplay({ container, comparison, getPage, onFrame, onLoaded = () => {}, onManual = () => {}, signal }) {
  const status = el('p', 'Load the task timeline to replay its recorded changes.', 'knowledge-note')
  const controls = el('div', undefined, 'graph-replay-controls')
  const timeline = el('div', undefined, 'graph-replay-timeline')
  const timestamp = el('div', undefined, 'graph-replay-time')
  const slider = el('input'); slider.type = 'range'; slider.min = '0'; slider.max = '1'; slider.step = '1'; slider.value = '0'; slider.setAttribute('aria-label', 'Task timeline position')
  const position = el('output', '0 / 0', 'graph-replay-position')
  const play = button('▶ Play', 'Play replay', () => { onManual(); playing ? pause() : resume() })
  const start = button('|◀', 'Go to task start', () => { onManual(); seek(0) })
  const previous = button('◀', 'Previous update', () => { onManual(); seek(model.position - 1) })
  const next = button('▶', 'Next update', () => { onManual(); seek(model.position + 1) })
  const end = button('▶|', 'Go to task end', () => { onManual(); seek(model.last) })
  const speed = el('select'); speed.setAttribute('aria-label', 'Replay speed')
  for (const value of [.5, 1, 2, 4, 8]) { const option = el('option', `${value}×`); option.value = value; speed.append(option) }
  speed.value = '1'
  const timing = el('select'); timing.setAttribute('aria-label', 'Replay timing')
  for (const [value, label] of [['compact','Compact timing'], ['recorded','Recorded timing']]) { const option = el('option',label); option.value=value; timing.append(option) }
  const timingNote = el('small', 'Long intervals are compressed. Recorded timing uses event timestamps.', 'graph-replay-hint')
  controls.append(start, previous, play, next, end, speed, timing)
  timeline.append(slider, position); container.append(status, controls, timeline, timestamp, timingNote)
  let model, loading, loadController, active = false, playing = false, timer, scheduledAt, scheduledDelay, scheduledFraction = 1, fraction = 1, sliderFrame = 0, pendingStep, showGeneration = 0
  let liveQueue = [], liveTimer

  function syncControls() {
    const ready = !!model && active
    for (const control of [slider, play, start, previous, next, end, speed, timing]) control.disabled = !ready
    if (!ready) return
    start.disabled = previous.disabled = model.position === 0
    next.disabled = end.disabled = model.position === model.last
    play.textContent = playing ? 'Ⅱ Pause' : '▶ Play'
    play.setAttribute('aria-label', playing ? 'Pause replay' : 'Play replay')
    play.setAttribute('aria-pressed', String(playing))
  }
  function present(step, transition) {
    const frame = model.seek(step); slider.value = String(frame.position); position.textContent = `${frame.position} / ${frame.last}`
    const date = Date.parse(frame.time), startDate = Date.parse(frame.startedAt)
    timestamp.textContent = `${frame.label} · ${Number.isFinite(date) ? new Date(date).toLocaleString() : 'Time unavailable'} · +${elapsedText(date - startDate)}`
    slider.setAttribute('aria-valuetext', `${frame.label}, ${elapsedText(date - startDate)} elapsed`)
    onFrame(frame, model.universe, transition); syncControls()
  }
  function clearTimer(keepRemaining) {
    if (timer !== undefined) {
      if (keepRemaining) fraction = Math.max(0, scheduledFraction * (1 - (performance.now() - scheduledAt) / scheduledDelay))
      clearTimeout(timer); timer = undefined
    }
  }
  function stopLiveQueue() {
    if (liveTimer !== undefined) clearTimeout(liveTimer)
    liveTimer = undefined; liveQueue = []
  }
  function pause() { stopLiveQueue(); clearTimer(true); playing = false; syncControls() }
  function playLiveQueue() {
    if (!active || signal.aborted || liveTimer !== undefined || !liveQueue.length) return
    const count = liveQueue.length, step = liveQueue.shift()
    const duration = Math.max(100, Math.min(LIVE_MOTION_TIME, Math.round(1000 / count)))
    present(step, { animate: true, duration })
    // Include a small paint margin so a transition can land before the next
    // queued frame. Fast arrivals are coalesced by queueLiveSteps instead.
    liveTimer = setTimeout(() => { liveTimer = undefined; playLiveQueue() }, duration + 24)
  }
  function enqueueLive(from, through) {
    clearTimer(false); playing = false; cancelSliderFrame()
    const steps = []
    for (let step = from; step <= through; step++) steps.push(step)
    liveQueue = queueLiveSteps(liveQueue, steps); playLiveQueue()
  }
  function cancelSliderFrame() { if (sliderFrame) cancelAnimationFrame(sliderFrame); sliderFrame = 0 }
  function seek(step, transition) { cancelSliderFrame(); pause(); fraction = 1; present(step, transition) }
  function schedule() {
    if (!playing || !active || signal.aborted) return
    if (model.position === model.last) { pause(); fraction = 1; return }
    const gap = Date.parse(model.timeAt(model.position + 1)) - Date.parse(model.timeAt(model.position))
    const actual = Number.isFinite(gap) ? Math.max(50, gap) : 500
    const base = timing.value === 'recorded' ? actual : Math.max(200, Math.min(2000, actual))
    scheduledFraction = fraction
    scheduledDelay = Math.max(25, Math.min(2147483647, base * fraction / Number(speed.value)))
    scheduledAt = performance.now()
    timer = setTimeout(() => {
      timer = undefined; fraction = 1
      if (!playing || !active || signal.aborted) return
      present(model.position + 1); schedule()
    }, scheduledDelay)
  }
  function resume() {
    if (!model || !active || signal.aborted) return
    if (sliderFrame) { cancelSliderFrame(); fraction = 1; present(pendingStep) }
    if (model.position === model.last) { fraction = 1; present(0) }
    playing = true; syncControls(); schedule()
  }
  const updateTiming = () => { if (playing) { clearTimer(true); schedule() } }
  speed.addEventListener('change', updateTiming); timing.addEventListener('change', updateTiming)
  slider.addEventListener('input', () => {
    onManual(); pause(); fraction = 1; pendingStep = Number(slider.value)
    if (!sliderFrame) sliderFrame = requestAnimationFrame(() => { sliderFrame = 0; if (active && !signal.aborted) present(pendingStep) })
  })
  function hide() {
    active = false; showGeneration++; pause(); cancelSliderFrame(); container.hidden = true
    if (!model && loading) { loadController?.abort(); loading = undefined }
  }
  signal.addEventListener('abort', hide, { once: true })
  let currentComparison = comparison
  function describeModel() {
    slider.max = String(model.last)
    const partial = currentComparison.dependency_history_complete === false || currentComparison.file_history_complete === false
    status.textContent = `${model.eventCount} recorded updates${!model.consistent ? ' · The reconstructed end differs from the saved checkpoint; the final frame uses the checkpoint.' : partial ? ' · Older history may be incomplete.' : ''}`
    status.classList.toggle('graph-replay-warning', !model.consistent || partial)
  }
  syncControls()
  return {
    async show(initialStep, batchId, latest = false) {
      if (signal.aborted) return
      const generation = ++showGeneration
      active = true; pause(); container.hidden = false
      if (!model) {
        status.textContent = 'Loading recorded updates…'; syncControls()
        if (!loading) {
          loadController = new AbortController()
          loading = loadReplayBatches(getPage, AbortSignal.any([signal, loadController.signal]), count => { status.textContent = `Loading recorded updates… ${count}` })
        }
        const request = loading
        try {
          const batches = await request
          if (signal.aborted || request !== loading || generation !== showGeneration) return
          if (!model) { model = createTaskReplay(currentComparison, batches); onLoaded(batches) }
          describeModel()
        } catch (error) {
          if (!signal.aborted && request === loading) { status.textContent = error.message || 'Replay history is unavailable.'; loading = undefined }
          return
        }
      }
      if (active && generation === showGeneration) {
        const matched = batchId === undefined ? undefined : model.stepForBatch(batchId)
        if (batchId !== undefined && matched === undefined) status.textContent = 'The selected graph update is no longer in this task history.'
        seek(latest ? model.eventCount || model.last : matched ?? initialStep ?? model.position)
      }
    },
    hide, pause,
    appendLive(updates, { animate = false } = {}) {
      if (!model || !active || signal.aborted) return undefined
      const before = model.eventCount
      if (!model.append(updates)) return undefined
      describeModel()
      if (animate) enqueueLive(before + 1, model.eventCount)
      else seek(model.eventCount || model.last)
      // The persisted graph cursor can advance independently of the visible
      // step while the short motion queue is playing.
      return model.latestGraph()
    },
    replaceLive(nextComparison, batches, { animate = false } = {}) {
      if (signal.aborted || !active) return
      const previousBatch = model?.batchAt(model.position)?.id
      stopLiveQueue()
      currentComparison = nextComparison; model = createTaskReplay(nextComparison, batches)
      describeModel()
      const previous = previousBatch === undefined ? 0 : model.stepForBatch(previousBatch)
      if (animate && previous !== undefined && previous < model.eventCount) enqueueLive(previous + 1, model.eventCount)
      else if (animate && previous === model.eventCount && previous > 0) {
        // The sealed checkpoint may change task metadata without changing the
        // current visible update. Keep its transition if geometry is equal.
        present(previous, { animate: true, duration: LIVE_MOTION_TIME })
      } else seek(model.eventCount || model.last)
    },
    latest(transition) { if (model && active) seek(model.eventCount || model.last, transition) },
    seekBatch(batchId) { if (model && active) { const step = model.stepForBatch(batchId); if (step !== undefined) seek(step) } },
  }
}
