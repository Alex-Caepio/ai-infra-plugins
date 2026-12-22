import assert from 'node:assert/strict'
import test from 'node:test'
import { graphJson, graphMermaid, graphSvg } from '../graph-ui/graph-export.js'
import { architectureEvidence } from '../graph-ui/workbench-host.mjs'

const snapshot = {
  state: { scope: 'src', spread: ['src/domain'] },
  view: {
    scope: 'src',
    nodes: [{ path: 'src/a.ts', name: 'A & <B>' }, { path: 'src/b.ts', name: 'B' }],
    edges: [{ from: 'src/a.ts', to: 'src/b.ts', links: 4 }],
  },
  layout: {
    width: 400, height: 100, nodeWidth: 164, nodeHeight: 30,
    nodes: [{ key: 'src/a.ts', x: 10, y: 30 }, { key: 'src/b.ts', x: 220, y: 30 }],
  },
}

test('all graph exports retain the same nodes, edges and direction', () => {
  assert.deepEqual(JSON.parse(graphJson(snapshot)), snapshot)
  assert.match(graphMermaid(snapshot), /n0 -->\|4\| n1/)
  assert.match(graphMermaid(snapshot), /A &amp; &lt;B&gt;/)
  const svg = graphSvg(snapshot)
  assert.match(svg, /viewBox="0 0 400 100"/)
  assert.match(svg, /M174 45 C197 45,197 45,220 45/)
  assert.match(svg, /A &amp; &lt;B&gt;/)
  assert.equal((svg.match(/<g transform=/g) ?? []).length, 2)
})

test('architecture evidence ranks real dependency connections and bounds model input', () => {
  const result = architectureEvidence(snapshot.view)
  assert.equal(result.raw.kind, 'architecture')
  assert.match(result.answer, /2 nodes, 1 dependency connections/)
  assert.match(result.answer, /src\/a.ts → src\/b.ts \(4 links\)/)
})
