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

test('only Codex graph assets opt into read-only chat and last-commit review',t=>{
  const dir=mkdtempSync(join(tmpdir(),'review-actions-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for (const codex of [true,false]) {
    stageGraphAssets(dir,{codex})
    const html=readFileSync(join(dir,'index.html'),'utf8')
    assert.equal(html.includes('data-chat-access="read-only"'),codex)
    assert.equal(html.includes('data-clean-review="last-commit"'),codex)
  }
})

test('an empty default preview recaptures on Start instead of scheduling an empty snapshot',()=>{
  const clean={id:'empty',files:[],head:'work'}
  const plan=mode.reviewLaunch(clean,true)
  assert.equal(plan.recapture,true)
  assert.equal(plan.request,undefined)
  assert.equal(mode.reviewLaunch(clean).recapture,undefined)
  for(const other of [{head:'commit'},{automation:{activeCycle:true}},{repair:{status:'awaiting-review'}}]){
    const blocked=mode.reviewLaunch({...clean,...other},true)
    assert.equal(blocked.recapture,undefined)
    assert.equal(blocked.request,undefined)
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
