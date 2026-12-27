import test from 'node:test'
import assert from 'node:assert/strict'
import { architectureObservations } from '../module-ui/architecture-explorer.mjs'

const task = (node, kind, status='completed') => ({
  node,status,calls:kind?[kind]:[],tools:kind==='tool'?[{name:'Calculator'}]:[],
})
const step = (...tasks) => ({ kind:'nodes',tasks })
test('runtime evidence uses ordered calls, not node names, and excludes cached tasks',()=>{
  const model=task('ask','model'), tool=task('evaluate','tool')
  const result=architectureObservations([step(model),step(tool),step(model),step(task('ask','model','reused'))])
  assert.equal(result.models,2)
  assert.equal(result.calls,1)
  assert.deepEqual([...result.tools],['Calculator'])
  assert.ok(result.seen.has('react') && result.seen.has('cycle'))
  assert.ok(!architectureObservations([step(task('model')),step(task('tools')),step(task('model'))]).seen.has('react'))
  assert.ok(!architectureObservations([step(model,tool),step(model)]).seen.has('react'))
  assert.ok(!architectureObservations([step(model),step(tool),{kind:'fork',tasks:[]},step(model)]).seen.has('react'))
})
test('observed parallelism and human approval come from distinct graph events',()=>{
  const result=architectureObservations([step(task('a'),task('b')),step(task('approval',null,'waiting'))])
  assert.ok(result.seen.has('parallel'))
  assert.ok(result.seen.has('human-in-the-loop'))
  assert.ok(!result.nodes.has('approval'))
})
