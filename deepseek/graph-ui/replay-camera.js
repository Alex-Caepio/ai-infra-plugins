import { edgeCurve, REPLAY_NODE_WIDTH, REPLAY_NODE_HEIGHT } from './replay-motion.js'

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const center = ([x, y, width, height]) => [x + width / 2, y + height / 2]
const centeredBox = (x, y, width, height) => [x - width / 2, y - height / 2, width, height]

export function validCameraBox(box) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0
}

function fitBounds(bounds, size, minimumWidth = 0) {
  const aspect = size.width / size.height
  const width = Math.max(bounds[2], bounds[3] * aspect, minimumWidth)
  return centeredBox(...center(bounds), width, width / aspect)
}

export function overviewCamera(plan, size) {
  return fitBounds([0, 0, plan.width, plan.height], size)
}

// Include removed nodes, isolated files and the control points of every
// affected curve, even if the change is hidden by the current display filter.
export function affectedCameraBounds(positions, focus, edges) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  const include = (x, y) => {
    left = Math.min(left, x); top = Math.min(top, y)
    right = Math.max(right, x); bottom = Math.max(bottom, y)
  }
  for (const key of focus.nodes) {
    const position = positions.get(key)
    if (!position) continue
    include(position.x, position.y)
    include(position.x + REPLAY_NODE_WIDTH, position.y + REPLAY_NODE_HEIGHT)
  }
  for (const [key, edge] of edges) {
    if (!focus.edges.has(key)) continue
    const a = positions.get(edge.source), b = positions.get(edge.target)
    if (!a || !b) continue
    const curve = edgeCurve(a, b, edge.source === edge.target)
    for (let i = 0; i < curve.length; i += 2) include(curve[i], curve[i + 1])
  }
  return Number.isFinite(left) ? [left, top, right - left, bottom - top] : undefined
}

export function liveCameraBox(plan, size, focus, edges, previous) {
  const bounds = affectedCameraBounds(plan.positions, focus, edges)
  const aspect = size.width / size.height
  const compatible = validCameraBox(previous) && Math.abs(previous[2] / previous[3] / aspect - 1) < .02
  if (!bounds) return compatible ? previous : overviewCamera(plan, size)
  const [x, y, width, height] = bounds
  // Keep labels readable and leave enough room for arrows, nearby context and
  // the entrance/exit motion. An isolated node never fills the entire pane.
  const target = fitBounds([x - 46, y - 38, width + 92, height + 76], size, size.width / 1.5)
  if (compatible) {
    const [px, py, pw, ph] = previous
    const scaleRatio = target[2] / pw
    const contained = x >= px + pw * .08 && y >= py + ph * .08 && x + width <= px + pw * .92 && y + height <= py + ph * .92
    if (contained && scaleRatio >= .72 && scaleRatio <= 1.12) return previous
  }
  return target
}

function boundCamera(box, overview) {
  const [x, y] = center(box)
  return centeredBox(clamp(x, overview[0], overview[0] + overview[2]), clamp(y, overview[1], overview[1] + overview[3]), box[2], box[3])
}

export function zoomCamera(box, size, overview, factor, anchor = [.5, .5]) {
  const minimum = Math.min(overview[2], size.width / 4)
  const width = clamp(box[2] / factor, minimum, overview[2] * 2)
  const height = width * box[3] / box[2]
  return boundCamera([box[0] + (box[2] - width) * anchor[0], box[1] + (box[3] - height) * anchor[1], width, height], overview)
}

export function panCamera(box, size, overview, dx, dy) {
  return boundCamera([box[0] - dx * box[2] / size.width, box[1] - dy * box[3] / size.height, box[2], box[3]], overview)
}

export function centerCameraAt(box, overview, x, y) {
  return boundCamera(centeredBox(x, y, box[2], box[3]), overview)
}

export function resizeCamera(box, oldSize, size) {
  return centeredBox(...center(box), box[2] * size.width / oldSize.width, box[3] * size.height / oldSize.height)
}

// Pointer and keyboard input share the same world-coordinate zoom/pan logic.
export function bindReplayCamera(viewport, { read, write, signal }) {
  let drag
  const size = () => ({ width: viewport.clientWidth, height: viewport.clientHeight })
  function apply(action) {
    const state = read(), dimensions = size()
    if (!state || !dimensions.width || !dimensions.height) return
    write(action(state.box, dimensions, state.overview))
  }
  viewport.tabIndex = 0
  viewport.setAttribute('role', 'region')
  viewport.setAttribute('aria-label', 'Replay graph camera. Drag to pan, scroll or use plus and minus to zoom.')
  viewport.addEventListener('wheel', event => {
    if (!read()) return
    event.preventDefault()
    const rect = viewport.getBoundingClientRect()
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1)
    const anchor = [clamp((event.clientX - rect.left) / rect.width, 0, 1), clamp((event.clientY - rect.top) / rect.height, 0, 1)]
    apply((box, dimensions, overview) => zoomCamera(box, dimensions, overview, Math.exp(clamp(-delta * .002, -.7, .7)), anchor))
  }, { passive: false, signal })
  viewport.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || event.target.closest('[role="button"]')) return
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, started: false }
  }, { signal })
  viewport.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y
    if (!drag.started && Math.hypot(dx, dy) < 5) return
    if (!drag.started) { drag.started = true; viewport.setPointerCapture(event.pointerId); viewport.dataset.cameraDragging = 'true' }
    drag.x = event.clientX; drag.y = event.clientY
    apply((box, dimensions, overview) => panCamera(box, dimensions, overview, dx, dy))
    event.preventDefault()
  }, { signal })
  function endDrag(event) {
    if (drag?.id !== event.pointerId) return
    drag = undefined; delete viewport.dataset.cameraDragging
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) viewport.addEventListener(type, endDrag, { signal })
  viewport.addEventListener('pointerleave', event => { if (!drag?.started) endDrag(event) }, { signal })
  viewport.addEventListener('keydown', event => {
    if (event.target !== viewport) return
    const pan = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[event.key]
    if (pan) apply((box, dimensions, overview) => panCamera(box, dimensions, overview, ...pan))
    else if (['+', '=', '-'].includes(event.key)) apply((box, dimensions, overview) => zoomCamera(box, dimensions, overview, event.key === '-' ? 1 / 1.25 : 1.25))
    else return
    event.preventDefault()
  }, { signal })
}
