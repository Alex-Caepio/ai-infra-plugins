import assert from 'node:assert/strict'
import test from 'node:test'
import { branchGeometry, detailLevel, focusAt, lineAttachment } from '../graph-ui/inline-code.js'
import { codeLineKey, codeRows, collectLineHighlights, groupNetwork, lineNeighborhood, nextPinSlot, pinColor } from '../graph-ui/inline-network.js'

const layout = {
  nodeWidth: 164, nodeHeight: 30,
  nodes: [{ key: 'src', x: 248, y: 12 }, { key: 'public', x: 12, y: 12 }],
  pairs: [[1, 0]],
}
const edge = { source: 'public', target: 'src' }

test('all references share method cards and distinct same-line invocations are retained', () => {
  const site = (target, line, definition) => ({
    source_file: 'src/Caller.php', source_name: 'Caller::go', source_id: 'caller',
    source_kind: 'method', source_line: 10, line, target_file: 'src/Service.php',
    target_name: 'Service::' + target, definition_file: 'src/Service.php', definition_line: definition,
    relation: 'calls',
  })
  const network = groupNetwork([site('one', 12, 20), site('two', 12, 26), site('one', 18, 20)])
  assert.equal(network.lanes.source.length, 1)
  assert.equal(network.lanes.target.length, 2)
  assert.equal(network.links.length, 3)
  assert.deepEqual([...network.lanes.source[0].refs.get(12)], ['Service::one', 'Service::two'])
  assert.deepEqual(network.lanes.target[0].links, [0, 2])
  const body = { firstLine: 10, lines: Array(20).fill('code') }
  const excerpts = codeRows(body, network.lanes.source[0].refs, false)
  assert.deepEqual(Array.from({ length: excerpts.count }, (_, i) => excerpts.lineAt(i)), [10, 11, 12, 13, 14, null, 16, 17, 18, 19, 20])
  assert.equal(excerpts.indexOf(18), 8)
  assert.equal(excerpts.indexOf(15), -1)
  const compact = codeRows(body, network.lanes.source[0].refs, false, true)
  assert.deepEqual(Array.from({ length: compact.count }, (_, i) => compact.lineAt(i)), [12, 18])
  assert.equal(compact.indexOf(18), 1)
  assert.equal(codeRows(body, network.lanes.source[0].refs, true).indexOf(18), 8)
})

test('line hover finds every direct incoming and outgoing reference across method roles', () => {
  const site = (from, line, to, target) => ({
    source_file: from, source_name: from + '::caller', source_id: from + ':caller',
    source_kind: 'method', source_line: 1, line, target_file: to, target_name: to + '::callee',
    definition_file: to, definition_line: target, relation: 'calls',
  })
  const network = groupNetwork([
    site('A.php', 12, 'B.php', 20),
    site('A.php', 12, 'B.php', 26),
    site('A.php', 18, 'B.php', 20),
    site('B.php', 20, 'C.php', 7),
    site('C.php', 7, 'D.php', 9),
    site('B.php', 20, 'B.php', 20),
    site('B.php', 20, 'Missing.php', null),
  ])
  const a = codeLineKey('A.php', 12), b = codeLineKey('B.php', 20)
  const source = lineNeighborhood(network, a)
  assert.deepEqual([...source.links], [0, 1])
  assert.deepEqual([...source.lines], [a, b, codeLineKey('B.php', 26)])
  const both = lineNeighborhood(network, b)
  assert.deepEqual([...both.links], [0, 2, 3, 5, 6])
  assert.deepEqual([...both.lines], [b, a, codeLineKey('A.php', 18), codeLineKey('C.php', 7)])
  assert.equal(lineNeighborhood(network, codeLineKey('Unrelated.php', 20)), null)
  assert.equal(lineNeighborhood(network, codeLineKey('Missing.php', null)), null)
})

test('multiple line pins preserve their colors and overlapping links until the last pin is removed', () => {
  const site = (line, name, declaration) => ({
    source_file: 'src/Caller.php', source_name: 'Caller::go', source_id: 'caller',
    source_kind: 'method', source_line: 10, line, target_file: 'src/Service.php',
    target_name: 'Service::' + name, definition_file: 'src/Service.php', definition_line: declaration,
    relation: 'calls',
  })
  const network = groupNetwork([site(12, 'first', 20), site(12, 'second', 26), site(18, 'first', 20)])
  const a = codeLineKey('src/Caller.php', 12), b = codeLineKey('src/Service.php', 20)
  const c = codeLineKey('src/Caller.php', 18)
  const pins = new Map()
  pins.set(a, nextPinSlot(pins))
  pins.set(b, nextPinSlot(pins))
  let highlighted = collectLineHighlights(network, pins)
  assert.deepEqual([...highlighted.links], [[0, [0, 1]], [1, [0]], [2, [1]]])
  assert.deepEqual(highlighted.lines.get(a), [0, 1])
  assert.deepEqual(highlighted.tokens.get(JSON.stringify([a, 'source', 'first'])), [0, 1])
  assert.deepEqual(highlighted.tokens.get(JSON.stringify([a, 'source', 'second'])), [0])
  assert.notEqual(pinColor(pins.get(a)), pinColor(pins.get(b)))
  pins.delete(a)
  highlighted = collectLineHighlights(network, pins)
  assert.deepEqual([...highlighted.links], [[0, [1]], [2, [1]]])
  assert.deepEqual(highlighted.lines.get(a), [1])
  pins.set(c, nextPinSlot(pins))
  assert.equal(pins.get(b), 1)
  assert.equal(pins.get(c), 0)
  assert.deepEqual(collectLineHighlights(network, pins).links.get(2), [1, 0])
  assert.equal(collectLineHighlights(network, new Map()).links.size, 0)
  assert.deepEqual(collectLineHighlights(network, new Map(), a).links.get(0), [null])
  assert.notEqual(pinColor(10), pinColor(11))
})

test('a line connection follows the visible line and pins to the correct scrolling boundary', () => {
  assert.deepEqual(lineAttachment(140, 100, 200), { y: 140, state: 'visible' })
  assert.deepEqual(lineAttachment(118, 100, 200), { y: 118, state: 'visible' })
  assert.deepEqual(lineAttachment(85, 100, 200), { y: 102, state: 'above' })
  assert.deepEqual(lineAttachment(240, 100, 200), { y: 198, state: 'below' })
  assert.deepEqual(lineAttachment(101, 100, 200), { y: 102, state: 'visible' })
  assert.deepEqual(lineAttachment(25, 20, 21), { y: 20.5, state: 'below' })
})

test('inline zoom tolerates trackpad jitter and restores the ordinary map', () => {
  let level
  const sequence = [1, 1.59, 1.60, 1.46, 1.98, 2, 2.34, 2.35, 2.4, 2.29, 2.22, 1.9, 1.84, 1.39]
  assert.deepEqual(sequence.map(value => level = detailLevel(value, level)),
    ['', '', 'methods', 'methods', 'methods', 'code', 'code', 'body', 'body', 'body', 'code', 'code', 'methods', ''])
  assert.equal(detailLevel(2.4), 'body')
  assert.equal(detailLevel(.25, 'code'), '')
})

test('centre zoom selects the closest directed edge, including an offset canvas and dense graphs', () => {
  assert.deepEqual(focusAt(layout, { x: 212, y: -36 }), edge)
  assert.deepEqual(focusAt(layout, { x: 212, y: 27 }), edge)
  assert.deepEqual(focusAt(layout, { x: 97, y: 27 }), { scope: 'public' })
  assert.deepEqual(focusAt(layout, { x: 94, y: 27 }, edge), edge)
  assert.deepEqual(focusAt(layout, { x: 212, y: 27 }, { scope: 'stale' }), edge)
  assert.deepEqual(focusAt(layout, { x: 212, y: 27 }, { scope: 'src' }), { scope: 'src' })
})

test('links and method keys survive projection, including two symbols of the same file', () => {
  const keys = ['src/Model.php#L58:.entry()', 'src/Model.php#L82:.save()']
  const model = { ...layout, nodes: layout.nodes.map((node, i) => ({ ...node, key: keys[i] })) }
  const link = focusAt(model, { x: 211, y: 29 })
  assert.deepEqual(link, { source: keys[1], target: keys[0] })
  const camera = { scale: 2, pan_x: 30, pan_y: 21 }
  const geo = branchGeometry(model, link, camera, { width: 1100, height: 530 }, true)
  assert.deepEqual(geo.points, [{ x: 218, y: 75 }, { x: 690, y: 75 }])
  assert.equal(geo.below, true)
  assert.equal(geo.lines, 5)
})

test('method rows leave room for the radar, have a compact code view and adapt to the available side', () => {
  const cam = { scale: 2.4, pan_x: -250, pan_y: 160 }
  const viewport = { width: 800, height: 320, radar: { width: 180, height: 42 } }
  const compact = branchGeometry(layout, edge, cam, viewport, true)
  assert.equal(compact.below, false)
  assert.ok(compact.x >= 12 && compact.x + compact.w <= viewport.width - 12)
  assert.equal(compact.lines, 3)
  assert.equal(compact.count, 1)
  assert.ok(compact.bottom < viewport.height - viewport.radar.height)
  assert.equal(branchGeometry(layout, edge, cam, viewport, false).lines, 0)
  const narrow = branchGeometry(layout, { scope: 'src' }, cam, { width: 412, height: 700 }, true)
  assert.equal(narrow.narrow, true)
  assert.equal(narrow.below, true)
  assert.equal(narrow.lines, 3)
  assert.equal(narrow.points.length, 1)
  const full = branchGeometry(layout, edge, cam, viewport, true, true)
  assert.ok(full.bodyHeight >= 34)
  assert.ok(full.w <= viewport.width - 24)
})
