function xml(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

function nodeLabel(node) {
  return String(node.name ?? node.label ?? node.path ?? node.key ?? '')
}

function graphData(snapshot) {
  const view = snapshot.view ?? {}
  const layout = snapshot.layout ?? {}
  const nodes = Array.isArray(view.nodes) ? view.nodes : []
  const edges = Array.isArray(view.edges) ? view.edges : []
  const positions = new Map((layout.nodes ?? []).map(node => [node.key, node]))
  return { view, layout, nodes, edges, positions }
}

export function graphJson(snapshot) {
  return JSON.stringify(snapshot, null, 2)
}

export function graphMermaid(snapshot) {
  const { nodes, edges } = graphData(snapshot)
  const ids = new Map(nodes.map((node, index) => [node.path ?? node.id, `n${index}`]))
  const label = value => xml(String(value).replace(/[\r\n]/g, ' ')).replaceAll('[', '&#91;').replaceAll(']', '&#93;').replaceAll('|', '&#124;')
  const output = ['flowchart LR']
  for (const node of nodes) output.push(`  ${ids.get(node.path ?? node.id)}["${label(nodeLabel(node))}"]`)
  for (const edge of edges) {
    const from = ids.get(edge.from), to = ids.get(edge.to)
    if (!from || !to) continue
    const weight = Number(edge.links)
    output.push(`  ${from} -->${Number.isFinite(weight) && weight > 1 ? `|${weight}|` : ''} ${to}`)
  }
  return output.join('\n') + '\n'
}

export function graphSvg(snapshot) {
  const { nodes, edges, layout, positions } = graphData(snapshot)
  const width = Math.max(100, Number(layout.width) || 100)
  const height = Math.max(100, Number(layout.height) || 100)
  const boxWidth = Number(layout.nodeWidth) || 164
  const boxHeight = Number(layout.nodeHeight) || 30
  const output = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0 0 L6 3 L0 6Z" fill="#667085"/></marker></defs>',
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`]
  for (const edge of edges) {
    const from = positions.get(edge.from), to = positions.get(edge.to)
    if (!from || !to) continue
    const backwards = to.x < from.x
    const x1 = from.x + (backwards ? 0 : boxWidth), y1 = from.y + boxHeight / 2
    const x2 = to.x + (backwards ? boxWidth : 0), y2 = to.y + boxHeight / 2
    const middle = (x1 + x2) / 2
    const color = edge.architecture_violation ? '#dc2626' : '#667085'
    output.push(`<path d="M${x1} ${y1} C${middle} ${y1},${middle} ${y2},${x2} ${y2}" fill="none" stroke="${color}" stroke-width="${Math.min(3, 1 + Math.log2(Math.max(1, Number(edge.links) || 1)) * .4)}" marker-end="url(#arrow)"><title>${xml(edge.from)} → ${xml(edge.to)}</title></path>`)
  }
  for (const node of nodes) {
    const position = positions.get(node.path ?? node.id)
    if (!position) continue
    const label = nodeLabel(node)
    const shown = label.length > 22 ? label.slice(0, 21) + '…' : label
    const stroke = position.cycle ? '#d97706' : '#98a2b3'
    output.push(`<g transform="translate(${position.x} ${position.y})"><rect width="${boxWidth}" height="${boxHeight}" rx="5" fill="${node.folder ? '#eef2ff' : '#f8fafc'}" stroke="${stroke}"/><title>${xml(node.path ?? label)}</title><text x="9" y="${boxHeight / 2 + 4}" font-family="Arial,sans-serif" font-size="12" fill="#17212f">${xml(shown)}</text></g>`)
  }
  output.push('</svg>')
  return output.join('\n')
}

export async function graphPng(snapshot) {
  const svg = graphSvg(snapshot)
  const { layout } = graphData(snapshot)
  const width = Math.max(100, Number(layout.width) || 100)
  const height = Math.max(100, Number(layout.height) || 100)
  const scale = Math.min(2, 8192 / Math.max(width, height), Math.sqrt(16000000 / (width * height)))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.ceil(width * scale))
  canvas.height = Math.max(1, Math.ceil(height * scale))
  const image = new Image()
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  await image.decode()
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG rendering failed')), 'image/png'))
}
