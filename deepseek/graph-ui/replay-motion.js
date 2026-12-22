// A single animation loop interpolates the positions and cubic edge paths
// already computed by Replay. No physics simulation or graph rebuild runs
// during an animation.
export const REPLAY_NODE_WIDTH = 164
export const REPLAY_NODE_HEIGHT = 32
export const LIVE_MOTION_TIME = 360
const nodeWidth = REPLAY_NODE_WIDTH, nodeHeight = REPLAY_NODE_HEIGHT
const keyOf = (source, target) => JSON.stringify([source, target])
const lerp = (a, b, t) => a + (b - a) * t
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const rounded = value => Math.round(value * 100) / 100

export function edgeCurve(a, b, loop = false) {
  if (loop) return [a.x + nodeWidth, a.y + 10, a.x + nodeWidth + 36, a.y - 36, a.x + 40, a.y - 42, a.x + 30, a.y]
  const forward = a.x <= b.x, x1 = a.x + (forward ? nodeWidth : 0), x2 = b.x + (forward ? 0 : nodeWidth)
  const y1 = a.y + nodeHeight / 2, y2 = b.y + nodeHeight / 2, bend = Math.max(30, Math.abs(x2 - x1) / 2) * (forward ? 1 : -1)
  return [x1, y1, x1 + bend, y1, x2 - bend, y2, x2, y2]
}
export function curvePath(curve) {
  const [x1, y1, cx1, cy1, cx2, cy2, x2, y2] = curve.map(rounded)
  return `M${x1} ${y1} C${cx1} ${cy1} ${cx2} ${cy2} ${x2} ${y2}`
}
export function interpolateCurve(from, to, t) { return to.map((value, index) => lerp(from[index], value, t)) }

export function prefersReducedReplayMotion() {
  return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function edgeOpacity(element) {
  return element.dataset.actionFocus === 'true' || element.dataset.change !== 'kept' ? 1 : .65
}
function edgeWidth(element) {
  return element.dataset.actionFocus === 'true' ? 4 : element.dataset.change === 'kept' ? 1.3 : 2
}
function nodeTarget(element, position, animate) {
  const removed = element.dataset.change === 'removed'
  return { element, x: position.x, y: position.y, scale: animate && removed ? .95 : 1, opacity: animate && removed ? .38 : 1 }
}
function edgeTarget(element, a, b, animate) {
  const removed = element.dataset.change === 'removed'
  return { element, curve: edgeCurve(a, b, element.dataset.source === element.dataset.target), opacity: animate && removed ? .34 : edgeOpacity(element), progress: 1, width: edgeWidth(element) }
}
function viewBox(root) {
  const values = (root.getAttribute('viewBox') ?? '').split(/\s+/).map(Number)
  return values.length === 4 ? values : [0, 0, 220, 132]
}
function scene(root, positions, motion) {
  const nodes = new Map(), edges = new Map()
  for (const element of root.querySelectorAll('[data-node-key]')) {
    const key = element.dataset.nodeKey, position = positions.get(key)
    if (position) nodes.set(key, nodeTarget(element, position, motion))
  }
  for (const element of root.querySelectorAll('[data-edge-key]')) {
    const a = positions.get(element.dataset.source), b = positions.get(element.dataset.target)
    if (a && b) edges.set(element.dataset.edgeKey, edgeTarget(element, a, b, motion))
  }
  return { root, nodes, edges, box: viewBox(root), zoom: Number.parseFloat(root.style.width) || 100 }
}
function paintNode(node) {
  const { element, x, y, scale, opacity } = node
  const position = `translate(${rounded(x)} ${rounded(y)})`
  element.setAttribute('transform', scale === 1 ? position : `${position} translate(${nodeWidth / 2} ${nodeHeight / 2}) scale(${rounded(scale)}) translate(${-nodeWidth / 2} ${-nodeHeight / 2})`)
  element.style.opacity = String(rounded(opacity))
}
function paintEdge(edge) {
  const { element, curve, opacity, progress, width, dash } = edge
  element.setAttribute('d', curvePath(curve))
  element.style.opacity = String(rounded(opacity)); element.style.strokeWidth = String(rounded(width))
  if (progress < 1 && element.dataset.change !== 'removed') {
    element.setAttribute('pathLength', '1'); element.style.strokeDasharray = '1'; element.style.strokeDashoffset = String(rounded(1 - progress))
  } else {
    element.removeAttribute('pathLength'); element.style.removeProperty('stroke-dasharray')
    if (dash) element.style.strokeDashoffset = String(rounded(dash))
    else element.style.removeProperty('stroke-dashoffset')
  }
}
function paintCamera(frame) {
  frame.root.setAttribute('viewBox', frame.box.map(rounded).join(' '))
  frame.root.style.width = `${rounded(frame.zoom)}%`
}
function paintScene(frame) {
  paintCamera(frame)
  for (const edge of frame.edges.values()) paintEdge(edge)
  for (const node of frame.nodes.values()) paintNode(node)
}
function departing(element) {
  const copy = element.cloneNode(true)
  copy.setAttribute('aria-hidden', 'true'); copy.removeAttribute('role'); copy.removeAttribute('tabindex')
  copy.style.pointerEvents = 'none'; copy.dataset.replayMotion = 'exit'
  return copy
}
function sameScene(from, to) {
  if (!from || from.nodes.size !== to.nodes.size || from.edges.size !== to.edges.size) return false
  return from.zoom === to.zoom && from.box.every((value, i) => value === to.box[i]) && [...to.nodes].every(([key, target]) => {
    const source = from.nodes.get(key)
    return source && source.x === target.x && source.y === target.y && source.opacity === target.opacity && source.element.dataset.change === target.element.dataset.change && source.element.dataset.actionFocus === target.element.dataset.actionFocus
  }) && [...to.edges].every(([key, target]) => {
    const source = from.edges.get(key)
    return source && source.curve.every((value, i) => value === target.curve[i]) && source.opacity === target.opacity && source.element.dataset.change === target.element.dataset.change && source.element.dataset.actionFocus === target.element.dataset.actionFocus && source.element.dataset.referenceMoved === target.element.dataset.referenceMoved && source.element.textContent === target.element.textContent
  })
}

/** A viewport owns one motion clock, and retargets from the actual painted scene. */
export function createReplayMotion(viewport, { reducedMotion = prefersReducedReplayMotion, requestFrame = globalThis.requestAnimationFrame?.bind(globalThis), cancelFrame = globalThis.cancelAnimationFrame?.bind(globalThis), onCameraChange = () => {} } = {}) {
  let visible, target, transition, raf = 0
  function stop() { if (raf) cancelFrame(raf); raf = 0; transition = undefined }
  function finish() {
    stop()
    if (!target) return
    for (const [key, node] of visible?.nodes ?? []) if (!target.nodes.has(key)) node.element.remove()
    for (const [key, edge] of visible?.edges ?? []) if (!target.edges.has(key)) edge.element.remove()
    for (const node of target.nodes.values()) node.element.removeAttribute('data-replay-motion')
    for (const edge of target.edges.values()) edge.element.removeAttribute('data-replay-motion')
    target.root.removeAttribute('data-replay-animating'); paintScene(target); visible = target
    onCameraChange(target.box)
  }
  function update(root, positions, { animate = false, duration = LIVE_MOTION_TIME, removedNodes = new Set(), removedEdges = new Set() } = {}) {
    const motion = animate && !reducedMotion()
    // Never restart a still-running transition just because association data
    // arrived or the player emitted an identical frame.
    const next = scene(root, positions, motion)
    if (motion && transition && sameScene(target, next)) return
    if (!motion || !visible || sameScene(visible, next)) {
      stop(); target = visible = next; viewport.replaceChildren(root)
      if (motion) paintScene(next)
      onCameraChange(next.box)
      return
    }
    stop()
    const prior = visible
    target = next
    const nodes = new Map(), edges = new Map(), nodeTransitions = [], edgeTransitions = []
    for (const [key, to] of next.nodes) {
      const existing = prior.nodes.get(key)
      const removed = to.element.dataset.change === 'removed'
      const from = existing ?? { ...to, y: to.y + (removed ? 0 : 10), scale: removed ? 1 : .82, opacity: removed ? 1 : 0 }
      const node = { ...from, element: to.element }; nodes.set(key, node)
      const kind = removed ? 'exit' : !existing ? 'enter' : from.x !== to.x || from.y !== to.y ? 'move' : undefined
      if (kind) to.element.dataset.replayMotion = kind
      if (from.x !== to.x || from.y !== to.y || from.opacity !== to.opacity || from.scale !== to.scale) nodeTransitions.push({ node, from: { ...from }, to: { ...to } })
    }
    for (const [key, previous] of prior.nodes) {
      if (next.nodes.has(key) || previous.opacity <= 0) continue
      const element = departing(previous.element)
      if (removedNodes.has(key)) element.dataset.change = 'removed'
      else if (element.dataset.change !== 'removed') element.dataset.change = 'kept'
      const node = { ...previous, element }; nodes.set(key, node); root.append(element)
      nodeTransitions.push({ node, from: { ...previous }, to: { ...previous, scale: .80, opacity: 0 } })
    }
    for (const [key, to] of next.edges) {
      const previous = prior.edges.get(key), removed = to.element.dataset.change === 'removed'
      const a = nodes.get(to.element.dataset.source), b = nodes.get(to.element.dataset.target)
      const from = previous ?? { ...to, curve: a && b ? edgeCurve(a, b, a === b) : to.curve, opacity: removed ? 1 : 0, progress: removed ? 1 : 0 }
      const edge = { ...from, element: to.element }; edges.set(key, edge)
      const moved = to.element.dataset.referenceMoved === 'true'
      const kind = removed ? 'exit' : !previous ? 'enter' : moved || !from.curve.every((value, index) => value === to.curve[index]) ? 'move' : to.element.dataset.change === 'changed' ? 'change' : undefined
      if (kind) to.element.dataset.replayMotion = kind
      const pulse = moved || to.element.dataset.change === 'changed'
      if (kind || pulse || from.opacity !== to.opacity || from.width !== to.width || from.progress !== to.progress) edgeTransitions.push({ edge, from: { ...from }, to: { ...to }, moved, pulse })
    }
    const firstNode = root.querySelector('[data-node-key]')
    for (const [key, previous] of prior.edges) {
      if (next.edges.has(key) || previous.opacity <= 0) continue
      const element = departing(previous.element)
      if (removedEdges.has(key)) element.dataset.change = 'removed'
      else if (element.dataset.change !== 'removed') element.dataset.change = 'kept'
      const marker = root.querySelector(`[id$="-${element.dataset.change}"]`)
      if (marker) element.setAttribute('marker-end', `url(#${marker.id})`)
      const edge = { ...previous, element }; edges.set(key, edge); root.insertBefore(element, firstNode)
      edgeTransitions.push({ edge, from: { ...previous }, to: { ...previous, opacity: 0, progress: 1 } })
    }
    visible = { root, nodes, edges, box: [...prior.box], zoom: prior.zoom }
    const cameraMoves = prior.zoom !== next.zoom || prior.box.some((value, index) => value !== next.box[index])
    if (!nodeTransitions.length && !edgeTransitions.length && !cameraMoves) {
      viewport.replaceChildren(root); finish(); return
    }
    root.dataset.replayAnimating = 'true'; viewport.replaceChildren(root); paintScene(visible); onCameraChange(visible.box)
    const startBox = [...prior.box], startZoom = prior.zoom
    transition = { start: undefined, duration: clamp(duration, 90, 600), cameraMoves }
    function tick(now) {
      raf = 0
      if (!transition) return
      transition.start ??= now
      const raw = clamp((now - transition.start) / transition.duration, 0, 1)
      const t = 1 - (1 - raw) ** 3
      if (transition.cameraMoves) {
        visible.box = next.box.map((value, index) => lerp(startBox[index], value, t)); visible.zoom = lerp(startZoom, next.zoom, t)
        paintCamera(visible)
        onCameraChange(visible.box)
      }
      for (const { node, from, to } of nodeTransitions) {
        node.x = lerp(from.x, to.x, t); node.y = lerp(from.y, to.y, t); node.scale = lerp(from.scale, to.scale, t); node.opacity = lerp(from.opacity, to.opacity, t)
        paintNode(node)
      }
      for (const { edge, from, to, moved, pulse } of edgeTransitions) {
        edge.curve = interpolateCurve(from.curve, to.curve, t); edge.opacity = lerp(from.opacity, to.opacity, t); edge.progress = lerp(from.progress, to.progress, t)
        edge.width = lerp(from.width, to.width, t) + (pulse ? Math.sin(Math.PI * raw) * 1.8 : 0)
        edge.dash = moved ? 12 * (1 - t) : 0
        paintEdge(edge)
      }
      if (raw < 1) raf = requestFrame(tick)
      else finish()
    }
    raf = requestFrame(tick)
  }
  return {
    update, finish,
    get cameraBox() { return visible && [...visible.box] },
    get cameraTargetBox() { return target && [...target.box] },
    setCamera(box) {
      if (!visible || !target) return
      // Manual camera input cancels just the camera tween. Nodes and links
      // continue their transition on the same animation clock.
      if (transition) transition.cameraMoves = false
      target.box = [...box]; visible.box = [...box]; paintCamera(visible); onCameraChange(visible.box)
    },
    setZoom(zoom) { finish(); if (target) { target.zoom = zoom; target.root.style.width = `${zoom}%` } },
    dispose() { stop(); visible = target = undefined },
  }
}

export function removedGraphKeys(comparison) {
  return { removedNodes: new Set([...comparison.nodes].filter(([, node]) => node.change === 'removed').map(([key]) => key)),
    removedEdges: new Set([...comparison.edges.values()].filter(edge => edge.change === 'removed').map(edge => keyOf(edge.source, edge.target))) }
}
