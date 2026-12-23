import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { planFile,planReview } from '../graph-ui/review-planner.mjs'
import { createReviewCache,dependencyFingerprint,reviewerFingerprint,methodFingerprints,reviewCacheSchema } from '../graph-ui/review-cache.mjs'
import { reviewGraph } from '../graph-ui/review-analysis.mjs'
import { recordsOf } from '../graph-ui/review-model.mjs'
import { createReviewPages } from '../graph-ui/review-native.mjs'

function graphFixture(){
  const link=(source,target)=>({source,target,relation:'calls',count:1})
  const graph={complete:true,files:['api/controller.js','core.js','isolated.js','docs/guide.md','caller.js'],symbols:[],sites:[],links:[link('caller.js','api/controller.js'),link('api/controller.js','core.js')]}
  const entries=new Map(graph.files.map((path,i)=>[path,{digest:String(i).repeat(64),mode:'100644',size:10}]))
  const files=[{path:'core.js',status:'modified',additions:2,deletions:1,symbols:[],diffAvailable:true},{path:'isolated.js',status:'modified',additions:1,deletions:1,symbols:[],diffAvailable:true},{path:'docs/guide.md',status:'modified',additions:1,deletions:0,symbols:[],diffAvailable:true}]
  return {before:structuredClone(graph),after:structuredClone(graph),index:reviewGraph(graph,graph),versions:{before:new Map(entries),after:new Map(entries)},files,complete:true,cycles:{evidence:[]},contents:{'core.js':{oldText:'return 1',newText:'return 2'},'isolated.js':{oldText:'value=1',newText:'value=2'},'docs/guide.md':{oldText:'Title',newText:'Title\nExplanation'}}}
}

test('risk-based planning prioritizes dependency callers and chooses fewer roles for simple changes',()=>{
  const review=graphFixture(),plan=planReview(review,{limit:2,smart:true})
  assert.equal(plan.selected[0],'core.js');assert.equal(plan.files[0].callers,2)
  assert.ok(plan.plannedCalls<plan.allRoleCalls)
  assert.deepEqual(planFile(review,review.files[2]).roles,['simplicity','requirements'])
  const high={...review.files[0],path:'api/controller.js',status:'removed',additions:0,deletions:100,symbols:[]}
  review.cycles.evidence=[{path:high.path,target:'core.js'}]
  assert.equal(planFile(review,high,'requirements').risk,'high')
  assert.equal(planFile(review,high,'requirements').roles.length,7)
})

test('dependency fingerprint reuses unrelated edits and invalidates source and graph changes in a reachable chain',()=>{
  const review=graphFixture(),file=review.files[0],rows=[{kind:'added',newLine:1,text:'return 2'}]
  const key=dependencyFingerprint(review,file,rows)
  review.versions.after.set('isolated.js',{digest:'new',size:10})
  assert.equal(dependencyFingerprint(review,file,rows),key)
  review.versions.after.set('caller.js',{digest:'changed',size:10})
  assert.notEqual(dependencyFingerprint(review,file,rows),key)
  const next=graphFixture();next.after={...next.after,links:[...next.after.links,{source:'isolated.js',target:'core.js',relation:'calls',count:1}]}
  assert.notEqual(dependencyFingerprint(next,file,rows),key)
})

test('persistent cache keys include complete dependency evidence, role, model, requirements and verification inputs',async()=>{
  const db=new DatabaseSync(':memory:');db.exec(reviewCacheSchema)
  const cache=createReviewCache(),evidence={dependencyCache:{key:'exact'},dependencyContext:{stats:{complete:true}},requirements:'Task',coverage:{covered:1},cycles:{evidence:[]},previousFindings:[]}
  const selection={provider:'fixture',model:'fixture'},key=reviewerFingerprint({evidence,role:'logic',selection})
  assert.ok(key);assert.notEqual(reviewerFingerprint({evidence:{...evidence,requirements:'Different'},role:'logic',selection}),key)
  assert.notEqual(reviewerFingerprint({evidence,role:'tests',selection}),key)
  assert.notEqual(reviewerFingerprint({evidence,role:'logic',selection:{...selection,model:'other'}}),key)
  assert.notEqual(reviewerFingerprint({evidence:{...evidence,repairValidation:{fingerprint:'failed-test'}},role:'logic',selection}),reviewerFingerprint({evidence:{...evidence,repairValidation:{fingerprint:'passed-test'}},role:'logic',selection}))
  assert.equal(reviewerFingerprint({evidence:{...evidence,dependencyContext:{stats:{complete:false}}},role:'logic',selection}),null)
  await cache.put(db,'reviewer',key,{findings:[],complete:true});assert.deepEqual(await cache.get(db,'reviewer',key),{findings:[],complete:true});db.close()
})


test('method notes are reusable only with identical local source, adjacent references and model',()=>{
  const block={id:'method-a',code:'function a(){return b()}',path:'a.js',phases:['before','after']}
  const other={id:'method-b',code:'function b(){return 1}',path:'b.js',phases:['before','after']}
  const phases=['before','after'].map(phase=>({phase,roots:['a'],nodes:[{id:'a',source:{id:block.id}},{id:'b',source:{id:other.id}}],edges:[{from:'a',to:'b',relation:'calls'}]}))
  const context={sources:[block,other],phases,stats:{complete:true}},selection={provider:'fixture',model:'fixture'}
  const key=methodFingerprints(context,'logic',selection).get(block.id)
  assert.ok(key)
  const changed=structuredClone(context);changed.phases[1].nodes[1].source.id='changed';changed.sources[1].phases=['before']
  assert.notEqual(methodFingerprints(changed,'logic',selection).get(block.id),key)
  assert.equal(methodFingerprints(changed,'logic',selection).has(other.id),false)
  assert.notEqual(methodFingerprints(context,'logic',{...selection,model:'other'}).get(block.id),key)
  const evidence={path:block.path,base:'before',head:'after',diff:[],dependencyContext:context,methodAnalysis:[{sourceId:block.id,note:'Calls b.'}]}
  const records=recordsOf(evidence)
  assert.ok(records.some(row=>row.type==='source-block'&&row.code===block.code))
  assert.ok(records.some(row=>row.type==='cached-method-analysis'&&row.sourceId===block.id&&row.note==='Calls b.'))
  const notes=[]
  const pages=createReviewPages(evidence,32768,()=>({}),()=>{},{onMethodNote:(id,note)=>{notes.push([id,note]);return true}})
  const page=pages.context('context')
  const report=pages.report(page.page,{observations:['Checked source'],findings:[],methodNotes:[{sourceId:block.id,note:'Calls b.'},{sourceId:'unknown',note:'Not part of evidence'}]},'report')
  assert.equal(report.methodNotesAccepted,1);assert.deepEqual(notes,[[block.id,'Calls b.']])
})
