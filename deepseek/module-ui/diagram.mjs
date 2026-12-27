// Coordinates follow the two templates' graph.py. Keep this function portable
// so the workbench and the Harness bundle can use the same SVG.
export function labDiagram(template, nodes, next, selected, onSelect) {
  function element(tag, attributes, parent, text) {
    const item = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, value)
    if (text) item.textContent = text
    parent?.append(item)
    return item
  }
  const team = template === 'review-team'
  const svg = element('svg', {
    viewBox: team ? '0 0 400 420' : '0 0 400 284', width: '100%',
    role: 'group', 'aria-label': 'Граф ' + template, 'text-anchor': 'middle',
    'font-family': 'system-ui, sans-serif',
  })
  const defs = element('defs', {}, svg)
  const prefix = 'lab-arrow-' + Math.random().toString(36).slice(2)
  const colors = { normal: '#8797ac', active: '#0f766e', selected: '#4338ca' }
  for (const [key, fill] of Object.entries(colors)) {
    const marker = element('marker', {
      id: prefix + key, refX: 8, refY: 4, markerWidth: 9, markerHeight: 8,
      orient: 'auto', markerUnits: 'userSpaceOnUse',
    }, defs)
    element('path', { d: 'M0 0L8 4L0 8Z', fill }, marker)
  }
  function selectable(group, item) {
    group.addEventListener('click', () => onSelect(item))
    group.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      if (!event.repeat) onSelect(item)
    })
  }
  function edge(from, to, d, condition, x, y) {
    const active = nodes.includes(from) && next.includes(to)
    const pressed = selected?.from === from && selected?.to === to
    const key = pressed ? 'selected' : active ? 'active' : 'normal'
    const label = ['Переход ' + from + ' → ' + to, condition, active && 'текущий шаг'].filter(Boolean).join(', ')
    const group = element('g', {
      role: 'button', tabindex: 0, cursor: 'pointer', 'data-edge': from + '->' + to,
      'aria-label': label, 'aria-pressed': pressed,
    }, svg)
    element('title', {}, group, label)
    element('path', {
      d, fill: 'none', stroke: 'transparent', 'stroke-width': 20, 'pointer-events': 'stroke',
    }, group)
    element('path', {
      d, fill: 'none', stroke: colors[key], 'stroke-width': pressed ? 3.2 : active ? 2.6 : 1.7,
      'stroke-dasharray': condition ? '5 3' : 'none', 'marker-end': 'url(#' + prefix + key + ')',
    }, group)
    if (condition) element('text', {
      x, y, 'font-size': 14, 'font-weight': pressed || active ? 700 : 500,
      fill: pressed || active ? colors[key] : '#475569',
    }, group, condition)
    selectable(group, { from, to, condition, active })
  }
  function node(name, x, y) {
    const terminal = name === 'START' || name === 'END'
    const child = name === 'facts' || name === 'policy'
    const width = terminal ? 90 : child ? 122 : 108
    const height = terminal ? 28 : child ? 50 : 34
    const radius = terminal ? 14 : 9
    const done = nodes.includes(name), upcoming = next.includes(name)
    const state = done ? 'выполнен' : upcoming ? 'следующий' : ''
    const label = [name, child && 'подграф check → report', state].filter(Boolean).join(', ')
    const group = element('g', {
      transform: 'translate(' + x + ' ' + y + ')', role: 'button', tabindex: 0, cursor: 'pointer',
      'aria-label': label, 'aria-pressed': selected === name, 'data-node': name,
    }, svg)
    element('title', {}, group, label)
    if (selected === name) element('rect', {
      x: -width / 2 - 4, y: -height / 2 - 4, width: width + 8, height: height + 8, rx: radius + 4,
      fill: 'none', stroke: '#172554', 'stroke-width': 2,
    }, group)
    element('rect', {
      x: -width / 2, y: -height / 2, width, height, rx: radius,
      fill: done ? '#4338ca' : upcoming ? '#ccfbf1' : '#fff',
      stroke: done ? '#4338ca' : upcoming ? colors.active : '#a3b2c5', 'stroke-width': upcoming ? 2 : 1.3,
    }, group)
    const fill = done ? '#fff' : upcoming ? '#115e59' : '#1e293b'
    element('text', { y: child ? -3 : 5, fill, 'font-size': terminal ? 14 : 16, 'font-weight': 650 }, group, name)
    if (child) element('text', { y: 15, fill, 'font-size': 12.5 }, group, 'check → report')
    selectable(group, name)
  }
  if (team) {
    edge('START', 'draft', 'M200 34V58')
    edge('draft', 'facts', 'M175 93V97Q175 104 168 104H137Q130 104 130 111V116')
    edge('draft', 'policy', 'M225 93V97Q225 104 232 104H263Q270 104 270 111V116')
    edge('facts', 'judge', 'M130 167V173Q130 181 138 181H167Q175 181 175 189V194')
    edge('policy', 'judge', 'M270 167V173Q270 181 262 181H233Q225 181 225 189V194')
    edge('judge', 'draft', 'M146 212H42Q30 212 30 200V88Q30 76 42 76H145', 'revise', 89, 205)
    edge('judge', 'END', 'M254 212H358Q370 212 370 224V388Q370 400 358 400H246', 'exhausted', 310, 205)
    edge('judge', 'approval', 'M200 229V258', 'ready', 229, 248)
    edge('approval', 'END', 'M146 276H42Q30 276 30 288V388Q30 400 42 400H154', 'rejected', 89, 269)
    edge('approval', 'deliver', 'M200 293V322', 'approved', 242, 312)
    edge('deliver', 'END', 'M200 357V385')
    node('START', 200, 20)
    node('draft', 200, 76)
    node('facts', 130, 142)
    node('policy', 270, 142)
    node('judge', 200, 212)
    node('approval', 200, 276)
    node('deliver', 200, 340)
    node('END', 200, 400)
  } else {
    edge('START', 'model', 'M97 46V120')
    edge('model', 'tools', 'M151 138H248', 'tools', 200, 130)
    edge('tools', 'model', 'M303 121V84Q303 72 291 72H141Q129 72 129 84V120')
    edge('model', 'END', 'M97 155V238', 'completed / exhausted', 193, 201)
    node('START', 97, 32)
    node('model', 97, 138)
    node('tools', 303, 138)
    node('END', 97, 253)
  }
  return svg
}
