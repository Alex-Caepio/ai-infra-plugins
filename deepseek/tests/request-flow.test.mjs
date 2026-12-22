import assert from 'node:assert/strict'
import test from 'node:test'
import { flowColumns, flowLinks, flowNeighborhood, flowRows, requestCurve } from '../graph-ui/request-flow.js'

const flow = {
  nodes: [
    { id: 'client', depth: 0, database_path: true },
    { id: 'handler', depth: 1, database_path: true },
    { id: 'table', depth: 2, database_path: true },
    { id: 'other', depth: 2, database_path: false },
  ],
  edges: [
    { id: 'api', from: 'client', to: 'handler', source_line: 2, target_line: 9, database_path: true,
      response: { from_lines: [14, 15], to_line: 2, uses: [3] } },
    { id: 'sql', from: 'handler', to: 'table', source_line: 12, target_line: null, database_path: true,
      response: { from_lines: [null], to_line: 12 } },
    { id: 'call', from: 'handler', to: 'other', source_line: 13, target_line: 1, database_path: false,
      response: { from_lines: [2], to_line: 13 } },
  ],
}

test('Request Flow preserves the forward and reverse arrows at their respective source lines', () => {
  assert.deepEqual(flowColumns(flow, true).map(group => group.nodes.map(node => node.id)), [['client'], ['handler'], ['table']])
  const outbound = flowLinks(flow, 'request', true)
  assert.deepEqual(outbound.map(link => [link.from, link.fromLine, link.to, link.toLine]), [
    ['client', 2, 'handler', 9], ['handler', 12, 'table', null],
  ])
  const inbound = flowLinks(flow, 'response', true)
  assert.deepEqual(inbound.map(link => [link.from, link.fromLine, link.to, link.toLine]), [
    ['handler', 14, 'client', 2], ['handler', 15, 'client', 2], ['client', 2, 'client', 3],
    ['table', null, 'handler', 12],
  ])
  assert.equal(flowLinks(flow).length, 8)
  const pins = new Map([[JSON.stringify(['client', 2]), 0], [JSON.stringify(['handler', 14]), 1]])
  const highlighted = flowNeighborhood(inbound, pins)
  assert.deepEqual(highlighted.links.get('api:response:14'), [1, 0])
  assert.deepEqual(highlighted.lines.get(JSON.stringify(['client', 3])), [0])
  assert.equal(highlighted.links.has('sql:response:null'), false)
  pins.delete(JSON.stringify(['handler', 14]))
  assert.deepEqual(flowNeighborhood(inbound, pins).links.get('api:response:14'), [0])
})

test('Expanding a method never hides a route declaration outside its indexed body', () => {
  const node = {
    rows: [{ line: 3, text: '@app.get' }, { line: 5, text: 'return row' }],
    body: { firstLine: 4, lines: ['def handle():', 'return row'] },
  }
  assert.deepEqual(flowRows(node, true).map(row => row.line), [3, 4, 5])
  assert.deepEqual(flowRows(node).map(row => row.line), [3, 5])
  assert.equal(requestCurve({ x: 10, y: 20 }, { x: 50, y: 60 }, false), 'M10 20 C30 20,30 60,50 60')
  assert.equal(requestCurve({ x: 10, y: 20 }, { x: 10, y: 60 }, true), 'M10 20 C42 20,42 60,10 60')
})
