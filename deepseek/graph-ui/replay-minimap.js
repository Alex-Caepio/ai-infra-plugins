import { curvePath, edgeCurve, REPLAY_NODE_WIDTH, REPLAY_NODE_HEIGHT } from './replay-motion.js'

const svgNS = 'http://www.w3.org/2000/svg'
const clamp = (number, low, high) => Math.min(high, Math.max(low, number))
const center = ([x, y, width, height]) => [x + width / 2, y + height / 2]
const contains = ([x, y, width, height], point) => point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height
const round = value => Math.round(value * 100) / 100

// Group shapes by their visual state. The overview keeps a handful of SVG
// paths even for large graphs, and its graph layer is only redrawn on updates.
export function minimapScene(plan, view, focus) {
  const nodes = new Map(), edges = new Map()
  const add = (groups, change, path) => {
    if (!groups.has(change)) groups.set(change, [])
    groups.get(change).push(path)
  }
  for (const [key, edge] of view.edges) {
    const a = plan.positions.get(edge.source), b = plan.positions.get(edge.target)
    if (!a || !b) continue
    const change = edge.change === 'kept' && focus?.edges.has(key) ? 'focus' : edge.change
    add(edges, change, curvePath(edgeCurve(a, b, edge.source === edge.target)))
  }
  for (const [key, node] of view.nodes) {
    const position = plan.positions.get(key)
    if (!position) continue
    const change = node.change === 'kept' && focus?.nodes.has(key) ? 'focus' : node.change
    add(nodes, change, `M${position.x} ${position.y}h${REPLAY_NODE_WIDTH}v${REPLAY_NODE_HEIGHT}h${-REPLAY_NODE_WIDTH}Z`)
  }
  return { bounds: [-24, -24, plan.width + 48, plan.height + 48], nodes, edges }
}

export function minimapCameraRect(camera, bounds) {
  const [x, y, width, height] = bounds
  const left = clamp(camera[0], x, x + width), top = clamp(camera[1], y, y + height)
  const right = clamp(camera[0] + camera[2], x, x + width), bottom = clamp(camera[1] + camera[3], y, y + height)
  // At extreme zoom or outside the map, retain a small position indicator.
  const w = Math.max(right - left, width * .012), h = Math.max(bottom - top, height * .012)
  return [clamp(left, x, x + width - w), clamp(top, y, y + height - h), w, h]
}

function svg(tag, attributes = {}) {
  const element = document.createElementNS(svgNS, tag)
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value)
  return element
}
function setRect(element, box) {
  for (const [index, attribute] of ['x', 'y', 'width', 'height'].entries()) element.setAttribute(attribute, round(box[index]))
}
function button(text, title) {
  const element = document.createElement('button'); element.type = 'button'; element.textContent = text; element.title = title
  return element
}

export function createReplayMinimap(host, { navigate, readProject, expanded = true, onExpanded = () => {}, signal }) {
  const controller = new AbortController(), lifetime = AbortSignal.any([signal, controller.signal])
  const element = document.createElement('section'); element.className = 'graph-replay-minimap'; element.hidden = true
  const header = document.createElement('div'); header.className = 'graph-minimap-header'
  const toggle = button('Minimap', 'Collapse or expand the minimap'); toggle.className = 'graph-minimap-toggle'
  toggle.setAttribute('aria-label', 'Minimap')
  const project = button('Project', 'Preview the whole project'); project.className = 'graph-minimap-project'; project.hidden = true
  const body = document.createElement('div'); body.className = 'graph-minimap-body'
  const caption = document.createElement('div'); caption.className = 'graph-minimap-caption'
  const map = svg('svg', { role: 'group', tabindex: '0', class: 'graph-minimap-svg', 'aria-label': 'Graph minimap. Click or drag to move the camera. Arrow keys pan.' })
  const graphLayer = svg('g', { 'aria-hidden': 'true' })
  const cameraRect = svg('rect', { class: 'graph-minimap-camera', 'data-minimap-camera': 'true', 'aria-hidden': 'true', 'vector-effect': 'non-scaling-stroke' })
  const scopeRect = svg('rect', { class: 'graph-minimap-scope-marker', 'data-minimap-scope-marker': 'true', 'aria-hidden': 'true', 'vector-effect': 'non-scaling-stroke' })
  map.append(graphLayer, scopeRect, cameraRect); body.append(caption, map); header.append(toggle, project); element.append(header, body); host.append(element)
  let visible = false, projectPreview = false, local, scene, camera, marker, drag

  function setExpanded(value) {
    expanded = value; toggle.setAttribute('aria-expanded', String(value)); toggle.textContent = value ? 'Minimap ▾' : 'Minimap ▸'
    element.dataset.collapsed = String(!value)
    body.hidden = !value; project.hidden = !value || !local?.scope
  }
  setExpanded(expanded)
  function paintCamera() {
    if (!visible || !expanded) return
    const shown = visible && expanded && scene && camera && !projectPreview
    cameraRect.toggleAttribute('hidden', !shown)
    if (shown) setRect(cameraRect, minimapCameraRect(camera, scene.bounds))
  }
  function render() {
    if (!visible || !expanded || !local) return
    if (!local.scope) projectPreview = false
    const data = projectPreview ? readProject() : local
    if (!data) return
    scene = minimapScene(data.plan, data.view, data.focus)
    map.setAttribute('viewBox', scene.bounds.join(' ')); element.dataset.mapLevel = projectPreview ? 'project' : 'area'
    const paths = []
    for (const [kind, groups] of [['edge', scene.edges], ['node', scene.nodes]]) {
      for (const change of ['kept', 'removed', 'changed', 'added', 'focus']) {
        const segments = groups.get(change)
        if (segments) paths.push(svg('path', { class: `graph-minimap-${kind}`, 'data-change': change, d: segments.join(' '), 'vector-effect': 'non-scaling-stroke' }))
      }
    }
    graphLayer.replaceChildren(...paths)
    project.hidden = !local.scope; project.textContent = projectPreview ? 'Area' : 'Project'; project.setAttribute('aria-pressed', String(projectPreview))
    project.title = projectPreview ? 'Return to the current graph area' : 'Preview the whole project'
    caption.textContent = projectPreview ? `Project · ${local.scope}` : local.scope || 'Project'; caption.title = caption.textContent
    const position = projectPreview && data.plan.positions.get(local.scope.split('/')[0])
    marker = position ? [position.x, position.y, REPLAY_NODE_WIDTH, REPLAY_NODE_HEIGHT] : undefined
    scopeRect.toggleAttribute('hidden', !marker)
    if (marker) setRect(scopeRect, marker)
    map.setAttribute('aria-label', projectPreview ? `Project minimap. Current area: ${local.scope}. Select an area to open it.` : 'Graph minimap. Click or drag to move the camera. Arrow keys pan.')
    paintCamera()
  }
  toggle.addEventListener('click', () => { setExpanded(!expanded); onExpanded(expanded); render() }, { signal: lifetime })
  project.addEventListener('click', () => { projectPreview = !projectPreview; render() }, { signal: lifetime })

  function worldPoint(event) {
    const matrix = map.getScreenCTM()
    if (!matrix || !scene) return undefined
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
    const [x, y, w, h] = scene.bounds
    return { x: clamp(point.x, x, x + w), y: clamp(point.y, y, y + h) }
  }
  function move(x, y) { navigate({ x, y, project: projectPreview }) }
  map.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || !camera) return
    const point = worldPoint(event)
    if (!point) return
    const [cx, cy] = center(camera)
    const offset = !projectPreview && contains(camera, point) ? [cx - point.x, cy - point.y] : [0, 0]
    drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, offset, moved: false }
    map.focus({ preventScroll: true }); map.setPointerCapture(event.pointerId); event.preventDefault()
  }, { signal: lifetime })
  map.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 3) return
    const point = worldPoint(event)
    if (!point) return
    drag.moved = true; map.dataset.dragging = 'true'; move(point.x + drag.offset[0], point.y + drag.offset[1])
    event.preventDefault()
  }, { signal: lifetime })
  function endDrag(event) {
    if (drag?.id !== event.pointerId) return
    if (event.type === 'pointerup' && !drag.moved) { const point = worldPoint(event); if (point) move(point.x, point.y) }
    drag = undefined; delete map.dataset.dragging
  }
  function cancelDrag() {
    if (drag && map.hasPointerCapture(drag.id)) map.releasePointerCapture(drag.id)
    drag = undefined; delete map.dataset.dragging
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) map.addEventListener(type, endDrag, { signal: lifetime })
  map.addEventListener('keydown', event => {
    if (!camera || !scene) return
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
    const [x, y] = center(projectPreview ? marker ?? scene.bounds : camera)
    if (direction) move(x + direction[0] * scene.bounds[2] * .08, y + direction[1] * scene.bounds[3] * .08)
    else if (projectPreview && ['Enter', ' '].includes(event.key)) move(x, y)
    else return
    event.preventDefault()
  }, { signal: lifetime })

  return {
    update(data) { local = data; if (!local.scope) projectPreview = false; if (expanded) render() },
    setCamera(box) { camera = box; paintCamera() },
    setVisible(value) {
      if (visible === value) return
      visible = value; element.hidden = !value
      if (value) render()
      else cancelDrag()
    },
    dispose() { cancelDrag(); controller.abort(); element.remove() },
  }
}
