import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const MAX_SOURCE = 2 * 1024 * 1024

export async function readProjectSource(root, path, requestedLine) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\0')) return null
  let handle
  try {
    const file = await realpath(resolve(root, path))
    const within = relative(root, file)
    if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) return null
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!info.isFile()) return null
    const buffer = Buffer.alloc(Math.min(MAX_SOURCE, info.size))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const contents = buffer.subarray(0, bytesRead).toString('utf8')
    if (contents.includes('\0')) return null
    const lines = contents.split(/\r?\n/)
    const wanted = Math.max(1, Number.parseInt(requestedLine, 10) || 1)
    if (wanted > lines.length && bytesRead < info.size) {
      return { path, requestedLine: wanted, line: null, firstLine: 1, lines: [], truncated: true }
    }
    const line = Math.min(wanted, lines.length)
    const firstLine = Math.max(1, line - 60)
    const lastLine = Math.min(lines.length, firstLine + 179)
    return { path, line, firstLine, lines: lines.slice(firstLine - 1, lastLine), truncated: bytesRead < info.size || lastLine < lines.length || firstLine > 1 }
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

// The provider receives a bounded, server-resolved architecture summary,
// never a browser-supplied graph or arbitrary prompt.
export function architectureEvidence(view) {
  const nodes = Array.isArray(view.nodes) ? view.nodes : []
  const edges = Array.isArray(view.edges) ? view.edges : []
  const count = value => Number.isFinite(Number(value)) ? Number(value) : 0
  const rank = new Map()
  for (const edge of edges) {
    const weight = Math.max(1, count(edge.links))
    for (const path of [edge.from, edge.to]) rank.set(path, (rank.get(path) ?? 0) + weight)
  }
  const important = [...nodes].sort((a, b) => (rank.get(b.path) ?? 0) - (rank.get(a.path) ?? 0)).slice(0, 30)
  const dependencies = [...edges].sort((a, b) => count(b.links) - count(a.links)).slice(0, 35)
  const fact = value => String(value ?? '').replace(/[\r\n]/g, ' ').slice(0, 240)
  const lines = [
    `Scope: ${fact(view.scope) || '(project root)'}`,
    `Visible graph: ${nodes.length} nodes, ${edges.length} dependency connections.`,
    'High-connectivity nodes:',
    ...important.map(node => `- ${fact(node.path)} (${fact(node.kind || node.what || (node.folder ? 'folder' : 'file'))}) · ${rank.get(node.path) ?? 0} links${node.circle || node.cycle ? ' · cycle' : ''}`),
    'Strongest dependency connections:',
    ...dependencies.map(edge => `- ${fact(edge.from)} → ${fact(edge.to)} (${count(edge.links)} links${count(edge.architecture_violation) ? ', architecture violation' : ''})`),
  ]
  // Graph Map's architecture and cycle analysis may contain useful extra
  // evidence. Include a bounded representation alongside the ranked graph.
  for (const key of ['architecture', 'circles', 'patterns']) {
    if (view[key] != null) lines.push(`${key}: ${JSON.stringify(view[key]).slice(0, 2400)}`)
  }
  return { kind: 'architecture', answer: lines.join('\n'), raw: { kind: 'architecture', scope: view.scope } }
}
