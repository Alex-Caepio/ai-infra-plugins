import assert from 'node:assert/strict'
import test from 'node:test'
import { createFlowSync } from '../module-ui/flow-sync.mjs'

function fixture(t) {
  const prior = globalThis.window
  globalThis.window = new EventTarget()
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    if (prior === undefined) delete globalThis.window
    else globalThis.window = prior
  })
  let state, revision = 0, delay, valid = true
  const flow = { name:'demo', value:'first' }, writes = []
  let disk = structuredClone(flow)
  const sync = createFlowSync({
    signal: controller.signal, idle:()=>true, read:()=>flow, valid:()=>valid,
    show:next=>{state=next}, replace:doc=>Object.assign(flow,doc),
    async request(action, input) {
      assert.equal(action,'flow-sync')
      const pending = delay
      delay = null
      if (pending) await pending.promise
      if (input.content) {
        writes.push(input)
        if (input.revision !== String(revision)) {
          return Response.json({code:'STALE_FILE',error:'conflict'},{status:409})
        }
        disk = JSON.parse(input.content)
        revision++
      }
      return Response.json({data:{spec:disk,revision:String(revision),available:true,revisions:{}}})
    },
  })
  return {
    sync, writes, flow, get state(){return state},
    pause(){delay=Promise.withResolvers();return delay.resolve},
    edit(value, complete=true){flow.value=value;valid=complete;sync.edited()},
    external(value){disk.value=value;revision++},
  }
}

test('canvas drains in-flight saves in order and leaves the latest edit visible',async t=>{
  const f=fixture(t)
  await f.sync.connect()
  const release=f.pause()
  f.edit('second')
  const saving=f.sync.flush()
  f.edit('third')
  f.edit('last')
  release()
  assert.equal(await saving,true)
  assert.deepEqual(f.writes.map(w=>[w.revision,JSON.parse(w.content).value]),[['0','second'],['1','last']])
  assert.equal(f.flow.value,'last')
  assert.equal(f.state.draft,false)
})

test('incomplete graph stays local even if a previous save finishes',async t=>{
  const f=fixture(t)
  await f.sync.connect()
  const release=f.pause()
  f.edit('valid')
  const saving=f.sync.flush()
  f.edit('unfinished',false)
  release()
  assert.equal(await saving,false)
  assert.equal(f.state.paused,true)
  assert.equal(f.writes.length,1)
  assert.equal(f.flow.value,'unfinished')
  f.edit('complete')
  assert.equal(await f.sync.flush(),true)
  assert.equal(f.writes[1].revision,'1')
})

test('a same-name import cannot overwrite a different project and a stale save pauses until resolved',async t=>{
  const f=fixture(t)
  f.external('different')
  await f.sync.connect()
  assert.equal(f.state.conflict,true)
  assert.equal(await f.sync.flush(),false)
  assert.equal(f.writes.length,0)
  await f.sync.resolve('disk')
  assert.equal(f.flow.value,'different')
  f.edit('canvas')
  f.external('elsewhere')
  assert.equal(await f.sync.flush(),false)
  assert.equal(f.flow.value,'canvas')
  assert.equal(f.state.conflict,true)
  await f.sync.resolve('canvas')
  assert.equal(f.flow.value,'canvas')
  assert.equal(f.state.draft,false)
})

test('switching drawings drops stale responses and preserves early edits while connecting',async t=>{
  const f=fixture(t)
  let release=f.pause()
  const opening=f.sync.connect()
  f.edit('early')
  release()
  await opening
  assert.equal(await f.sync.flush(),true)
  assert.equal(f.writes.length,1)
  release=f.pause()
  f.edit('prior project')
  const saving=f.sync.flush()
  f.sync.disconnect()
  f.flow.name='other'
  release()
  await saving
  assert.equal(f.state,null)
  assert.equal(f.sync.revision,undefined)
})
