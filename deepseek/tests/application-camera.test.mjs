import assert from 'node:assert/strict'
import test from 'node:test'
import {runInNewContext} from 'node:vm'
import {createApplicationCamera} from '../module-ui/application-camera.mjs'

// Exercise the serialized factory with deterministic animation frames.
function fixture(reduced = false) {
  let now = 0, serial = 0
  const pending = new Map()
  const camera = runInNewContext('(' + createApplicationCamera + ')()', {
    getComputedStyle: () => ({paddingLeft:'8px', paddingRight:'8px', paddingTop:'0px', paddingBottom:'0px'}),
    matchMedia: () => ({matches:reduced}),
    performance: {now:() => now},
    requestAnimationFrame(fn) { pending.set(++serial, fn); return serial },
    cancelAnimationFrame(id) { pending.delete(id) }
  })
  const canvas = {clientWidth:376, clientHeight:300, scrollLeft:0, scrollTop:0}
  const draw = (width = 400, height = 1200) => {
    const svg = {
      isConnected:true, style:{}, viewBox:{baseVal:{width,height}},
      classList:{toggle(name, active) { svg[name] = active }},
      getScreenCTM:() => ({a:.25,d:.25,e:100,f:50})
    }
    const node = (x, y) => ({
      ownerSVGElement:svg,
      getBoundingClientRect:() => ({left:100+x/4, top:50+y/4, right:150+x/4, bottom:65+y/4})
    })
    return {svg, node, scale:() => parseFloat(svg.style.width) / width}
  }
  function advance(ms) {
    now += ms
    for (const [id, fn] of [...pending]) { pending.delete(id); fn(now) }
  }
  return {camera, canvas, pending, draw, advance}
}

test('focus frames the adjacent source, ignores a distant return and respects resize', () => {
  const {camera, canvas, draw} = fixture()
  const {svg, node, scale} = draw()
  const targets = [node(100, 700), node(100, 500), node(100, 10)]
  camera.focus(canvas, targets, {instant:true})
  assert.ok(scale() >= 1)
  assert.ok(500 * scale() - canvas.scrollTop >= 7)
  assert.ok(760 * scale() - canvas.scrollTop <= canvas.clientHeight - 7)
  assert.equal(svg.overview, false)
  canvas.clientHeight = 1200
  camera.focus(canvas, targets, {instant:true})
  assert.equal(scale(), .9)
  assert.equal(canvas.scrollTop, 0)
  assert.equal(canvas.scrollLeft, 0)
})

test('fast steps continue from the last frame across redraws and stop releases scrolling', () => {
  const {camera, canvas, draw, advance, pending} = fixture()
  const first = draw()
  camera.focus(canvas, [first.node(100, 700)])
  advance(75)
  const midway = canvas.scrollTop
  assert.ok(midway > 0 && midway < 680)
  const next = draw()
  camera.focus(canvas, [next.node(100, 50)], {speed:2})
  assert.equal(next.scale(), first.scale())
  assert.equal(canvas.scrollTop, midway)
  assert.equal(pending.size, 1)
  advance(150)
  assert.equal(canvas.scrollTop, 0)
  assert.equal(pending.size, 0)
  camera.focus(canvas, [next.node(100, 900)])
  camera.stop()
  canvas.scrollTop = 42
  advance(500)
  assert.equal(canvas.scrollTop, 42)
  const manual = draw()
  camera.focus(canvas, [manual.node(100, 900)])
  assert.equal(manual.scale(), .25)
})

test('reduced motion and a new subgraph skip the transition', () => {
  for (const reduced of [true, false]) {
    const {camera, canvas, draw, pending} = fixture(reduced)
    if (!reduced) camera.focus(canvas, [draw().node(100, 5)], {scope:'parent'})
    const {node} = draw()
    camera.focus(canvas, [node(100, 700)], {scope:'child'})
    assert.ok(canvas.scrollTop > 650)
    assert.equal(pending.size, 0)
  }
})
