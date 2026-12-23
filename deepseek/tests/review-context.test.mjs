import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { collectReviewContext, reachableReviewFiles } from '../graph-ui/review-context.mjs'
import { createReviewPages } from '../graph-ui/review-native.mjs'
import { createCodeReview } from '../graph-ui/review-host.mjs'


function fixtureNative(ctx) {
  return { async run({role,evidence,signal,onFinding,onProgress}) {
    const childSessionId='fixture-'+role
    onProgress({status:'running',childSessionId,runId:'run-'+role})
    const prepared=await ctx.get('llm').prepareCall()
    let findings=[]
    for await(const chunk of prepared.stream({messages:[{content:[{text:JSON.stringify(evidence)}]}]})) {
      signal.throwIfAborted()
      if(chunk.type==='block-end')findings=JSON.parse(chunk.block.text)
    }
    for(const item of findings)onFinding(item,{childSessionId,callId:'fixture-call'})
    return {requests:1,sourceBatches:1,synthesisPasses:0,reported:findings.length,childSessionId,runId:'run-'+role}
  } }
}

const signal = AbortSignal.timeout(90000)
const binary = join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map')
const projectFor = root => ({ root, id:createHash('sha256').update(root).digest('hex').slice(0,16), modelSelection:{provider:'fixture',model:'fixture'} })

function graphFixture() {
  const symbol = (name,path=name+'.js',line=1,endLine=4) => ({
    path,id:path+'#L'+line+':'+name,name,kind:'function',line,endLine,
  })
  const root=symbol('changed','main.js')
  const callers=Array.from({length:25},(_,i)=>symbol('caller'+i))
  const helper=symbol('helper','main.js',6,9), leaf=symbol('leaf'), oldLeaf=symbol('oldLeaf')
  const unrelated=symbol('unrelated','main.js',11,14)
  const edge=(from,to)=>({source:from.path,target:to.path,sourceSymbol:from.id,targetSymbol:to.id,line:from.line+1,targetLine:to.line,relation:'calls',confidence:'exact'})
  const sites=[edge(callers[0],root), ...callers.slice(1).map((caller,i)=>edge(caller,callers[i])),
    edge(root,helper),edge(helper,leaf),edge(leaf,helper)]
  const symbols=[root,...callers,helper,leaf,oldLeaf,unrelated]
  const graph=edges=>({files:[...new Set(symbols.map(s=>s.path))],symbols,sites:edges,
    links:edges.map(site=>({source:site.source,target:site.target,relation:site.relation,count:1})),complete:true})
  const file={path:'main.js',status:'modified',symbols:[{name:'changed',before:root,after:root}]}
  const before=graph([...sites.filter(site=>site.target!==leaf.path&&site.source!==leaf.path),edge(helper,oldLeaf)])
  const after=graph(sites)
  const texts = new Map(symbols.filter(s=>s.path!=='main.js').map(s=>[s.path,'function '+s.name+'(){\n  const marker = "'+s.name+'-begin";\n  return "'+s.name+'-end";\n}']))
  texts.set('main.js','function changed(){\n let amount=1;\n return helper(amount);\n}\n\nfunction helper(){\n let value=3;\n return value;\n}\n\nfunction unrelated(){\n return "not-reached";\n}\n')
  return {review:{before,after,complete:true},file,texts}
}

test('dependency context traverses all exact callers and callees, preserves snapshot boundaries and full source', async()=>{
  const {review,file,texts}=graphFixture()
  const rows=[{kind:'removed',oldLine:2,newLine:null,text:'let amount=1;'},{kind:'added',oldLine:null,newLine:2,text:'let amount=2;'}]
  const context=await collectReviewContext(review,file,rows,async(side,path)=>texts.get(path),signal)
  const before=context.phases[0], after=context.phases[1]
  assert.equal(after.nodes.find(n=>n.name==='caller24').reach.callers.distance,25)
  assert.ok(after.nodes.some(n=>n.name==='helper'&&n.reach.dependencies.distance===1))
  assert.ok(after.nodes.some(n=>n.name==='leaf'&&n.reach.dependencies.distance===2))
  assert.ok(before.nodes.some(n=>n.name==='oldLeaf'))
  assert.ok(!after.nodes.some(n=>n.name==='oldLeaf'))
  assert.ok(!after.nodes.some(n=>n.name==='unrelated'))
  assert.equal(context.stats.maxDistance,25)
  assert.equal(context.stats.methods,56)
  assert.equal(context.stats.suppliedMethods,56)
  const deepest=after.nodes.find(n=>n.name==='caller24')
  const code=context.sources.find(s=>s.id===deepest.source.id).code
  assert.match(code,/caller24-begin/)
  assert.match(code,/caller24-end/)
  assert.ok(code.endsWith('}'))
  assert.deepEqual(new Set(context.sources.find(s=>s.id===deepest.source.id).phases),new Set(['before','after']))
  assert.ok(reachableReviewFiles(review.after,[file.path]).has('caller24.js'))
})

test('fallback keeps file-level uncertainty and marks missing historical source', async()=>{
  const {review,file,texts}=graphFixture()
  review.after.links.push({source:'unknown.js',target:'main.js',relation:'imports',count:1})
  const context=await collectReviewContext(review,file,[{kind:'added',newLine:2}],async(side,path)=>path==='leaf.js'||path==='unknown.js'?null:texts.get(path),signal)
  assert.equal(context.stats.complete,false)
  assert.ok(context.stats.missing>=2)
  assert.ok(context.stats.unresolved>=1)
  assert.ok(context.phases[1].nodes.some(node=>node.path==='unknown.js'&&node.sourceUnavailable))
})

test('large review sends every source and edge in bounded requests and synthesizes across batches',async()=>{
  const {review,file,texts}=graphFixture()
  texts.set('leaf.js','function leaf(){\n'+('  // unicode Ж漢🚀 and quoted "\\\\"\n').repeat(850)+'  return 3;\n}')
  review.after.symbols.find(symbol=>symbol.name==='leaf').endLine=853
  const diff=[{kind:'added',newLine:2,oldLine:null,text:'let amount=2;'}]
  const dependencyContext=await collectReviewContext(review,file,diff,async(side,path)=>texts.get(path),signal)
  const evidence={path:file.path,base:'base',head:'head',diff,dependencyContext,symbols:file.symbols}
  const sent=[]
  const pages=createReviewPages(evidence,7500,()=>({accepted:true}),()=>{})
  for(let page=pages.context('context');!page.complete;page=pages.context('context')) {
    sent.push(page)
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=7500,'context payload exceeded the conservative budget')
    pages.report(page.page,{observations:['Observed actual records in batch '+page.batch],findings:[]},'report')
  }
  const result=pages.result()
  assert.ok(result.sourceBatches>2)
  assert.ok(result.synthesisPasses>=1)
  assert.equal(result.requests,sent.length)
  const records=sent.filter(p=>p.stage==='dependency-analysis').flatMap(p=>p.records)
  assert.equal(records.filter(r=>r.type==='graph-edge').length,dependencyContext.stats.edges)
  for(const block of dependencyContext.sources) {
    const matches=records.filter(r=>r.type==='source-block'&&r.id===block.id).sort((a,b)=>(a.offset??0)-(b.offset??0))
    assert.equal(matches.map(r=>r.code).join(''),block.code,'source was not fully transmitted: '+block.path)
  }
  assert.ok(sent.some(p=>p.stage==='dependency-synthesis'))
})

test('real Graph Map review restores full transitive source from captured revisions even after checkout changes',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'review-chain-')), root=join(dir,'project')
  await mkdir(root)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  await writeFile(join(root,'main.js'),'export function total(value) {\n  return value;\n}\n')
  for(let i=0;i<26;i++){
    const dependency=i===0?'main':'caller'+(i-1),fn=i===0?'total':'caller'+(i-1)
    await writeFile(join(root,'caller'+i+'.js'),"import { "+fn+" } from './"+dependency+".js'\nexport function caller"+i+"(value) {\n  const marker = 'captured-"+i+"';\n  return "+fn+"(value);\n}\n")
  }
  await writeFile(join(root,'leaf.js'),'export function leaf(value) {\n  return value + 1;\n}\n')
  await writeFile(join(root,'helper.js'),"import { leaf } from './leaf.js'\nexport function helper(value) {\n  return leaf(value);\n}\n")
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial')
  await writeFile(join(root,'main.js'),"import { helper } from './helper.js'\nexport function total(value) {\n  return helper(value);\n}\n")
  const project=projectFor(root), received=[]
  const ctx={get:name=>name==='llm'?{async prepareCall(){return {config:{},context:{contextWindow:500000},async *stream(options){
    const data=JSON.parse(options.messages[0].content[0].text);received.push(data)
    yield {type:'block-end',index:0,block:{type:'text',text:JSON.stringify([{severity:'medium',confidence:'high',side:'after',line:3,title:'Fixture finding',explanation:'Trace the caller.',related:[
      {path:'caller25.js',side:'after',line:4},{path:'leaf.js',side:'after',line:2},{path:'outside.js',side:'after',line:2}
    ]}])}}
    yield {type:'finish',reason:{kind:'stop'}}
  }}}}:undefined}
  const directory=join(dir,'state')
  let service=createCodeReview({ctx,nativeReview:fixtureNative(ctx),binary,runtimeTraces:{},directory})
  t.after(async()=>{await service.dispose();await rm(dir,{recursive:true,force:true})})
  const first=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  await service.dispose()
  await writeFile(join(root,'caller25.js'),"export function caller25(){return 'checkout-mutated'}\n")
  service=createCodeReview({ctx,nativeReview:fixtureNative(ctx),binary,runtimeTraces:{},directory})
  await service.handle(project,'session',{action:'restore',id:first.id},signal)
  const review=await service.handle(project,'session',{action:'reviewers',id:first.id,path:'main.js',roles:['logic']},signal)
  assert.equal(received.length,1)
  assert.ok(review.context.methods>50)
  assert.ok(review.context.maxDistance>20)
  assert.equal(review.context.suppliedMethods,review.context.methods)
  const snapshot=received[0].dependencyContext
  const after=snapshot.phases.find(p=>p.phase==='after')
  const distant=after.nodes.find(node=>node.name==='caller25')
  assert.ok(distant?.source,'missing distant method')
  const code=snapshot.sources.find(block=>block.id===distant.source.id).code
  assert.match(code,/captured-25/)
  assert.match(code,/return caller24\(value\)/)
  assert.doesNotMatch(code,/checkout-mutated/)
  assert.ok(after.nodes.some(node=>node.name==='leaf'))
  assert.equal(review.findings[0].related.length,2)
  assert.deepEqual(review.checks,['logic'])
  const second=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const newFile=await service.handle(project,'session',{action:'file',id:second.id,path:'main.js'},signal)
  assert.deepEqual(newFile.checks,[])
  assert.equal(newFile.findings.length,0)
})

test('automatic task review uses dependency source captured at the dirty task boundaries',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'review-chain-task-')),root=join(dir,'project')
  await mkdir(root)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  await writeFile(join(root,'a.js'),'export function a(){return 1}\n')
  await writeFile(join(root,'b.js'),"import { a } from './a.js'\nexport function b(){return a()+1}\n")
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial')
  const project=projectFor(root),task={session_id:'session',turn_seq:4,turn_number:1,prompt:'Change a',status:'completed'}
  const received=[]
  const ctx={get:name=>name==='llm'?{async prepareCall(){return {config:{},context:{contextWindow:128000},async *stream(options){
    received.push(JSON.parse(options.messages[0].content[0].text))
    yield {type:'block-end',index:0,block:{type:'text',text:'[]'}};yield {type:'finish',reason:{kind:'stop'}}
  }}}}:undefined}
  const service=createCodeReview({ctx,nativeReview:fixtureNative(ctx),binary,runtimeTraces:{},taskFor:async()=>({task}),directory:join(dir,'state')})
  t.after(async()=>{await service.dispose();await rm(dir,{recursive:true,force:true})})
  await service.handle(project,'session',{action:'settings',capture:true,models:true,limit:1,smartReview:false,separateTask:false},signal)
  await writeFile(join(root,'b.js'),"import { a } from './a.js'\nexport function b(){return a()+27}\n")
  await service.beginTask(project,'session',1,signal)
  await writeFile(join(root,'a.js'),'export function a(){return 2}\n')
  await service.checkpointTask(project,'session',1,signal)
  await writeFile(join(root,'b.js'),"export function b(){return 999}\n")
  await service.finishTask(project,task,{steps:[],evals:[],scenarios:[]},signal)
  assert.equal(received.length,7)
  for(const payload of received){
    const context=payload.dependencyContext
    const sources=context.sources.filter(source=>source.path==='b.js')
    assert.ok(sources.some(source=>source.code.includes('a()+27')))
    assert.ok(sources.every(source=>!source.code.includes('999')))
    assert.ok(context.phases.every(phase=>phase.nodes.some(node=>node.name==='b'&&node.source)))
  }
})
