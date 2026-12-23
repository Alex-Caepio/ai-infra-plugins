import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stageGraphAssets } from '../../deepseek/graph-assets.mjs'
import * as mode from '../../deepseek/graph-ui/review-mode.js'

const review = {
  consensus:{id:'report'},task:{prompt:'Validate empty input'},
  repair:{canStart:true,eligibleReportId:'report',eligibleIds:['group']},
}
const file = {path:'input.js',diffAvailable:true,diff:{rows:[
  {kind:'removed',oldLine:4,newLine:null,text:'return input'},
  {kind:'added',oldLine:null,newLine:4,text:'return input.trim()'},
]}}
const finding = {
  id:'candidate',state:'open',line:4,side:'after',title:'Empty input',explanation:'Handle missing input.',
  consensus:{id:'group',status:'confirmed'},
}

test('only Codex graph assets identify read-only chat',t=>{
  const dir=mkdtempSync(join(tmpdir(),'review-actions-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for (const codex of [true,false]) {
    stageGraphAssets(dir,{codex})
    assert.equal(readFileSync(join(dir,'index.html'),'utf8').includes('data-chat-access="read-only"'),codex)
  }
})

test('Codex routes only eligible confirmed groups to the Fixer picker',()=>{
  const action = fields => mode.reviewAssistance({review,file,finding,currentCycle:true,readOnlyChat:true,...fields})
  assert.equal(action().issueId,'group')
  for (const change of [
    {currentCycle:false},
    {finding:{...finding,state:'resolved'}},
    {finding:{...finding,consensus:undefined}},
    {finding:{...finding,consensus:{id:'group',status:'disputed'}}},
    {review:{...review,repair:{...review.repair,canStart:false}}},
    {review:{...review,repair:{...review.repair,eligibleIds:['other']}}},
    {review:{...review,consensus:{id:'superseded'}}},
  ]) {
    const result = action(change)
    assert.equal(result.issueId,undefined)
    assert.match(result.prompt,/input\.trim\(\)/)
    assert.match(result.prompt,/Handle missing input/)
    assert.doesNotMatch(result.prompt,/make the smallest suitable fix/)
  }
  assert.equal(action({readOnlyChat:false}).label,'Fix with agent')
})

test('Codex routes missing tests to a tests reviewer with the original requirements',()=>{
  const result = mode.reviewAssistance({review,file,readOnlyChat:true})
  assert.deepEqual(result.request,{path:file.path,roles:['tests'],requirements:review.task.prompt,useCache:true})
  assert.equal(result.prompt,undefined)
  assert.equal(mode.reviewAssistance({review,file,readOnlyChat:false}).label,'Ask agent for missing tests')
})
