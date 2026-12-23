import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { lineDiff, reviewPath } from '../graph-ui/review-snapshot.mjs'
import { reviewGraph, impactGraph, parseCoverage, coverageSummary } from '../graph-ui/review-analysis.mjs'
import { loadPull, publishPull } from '../graph-ui/review-github.mjs'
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

const binary = join(import.meta.dirname, '../../plugins/graph-map/bin/graph-map')
const signal = AbortSignal.timeout(90000)

test('line diff keeps exact before and after line coordinates, including newline and whitespace changes', () => {
  const diff = lineDiff('a\nb\nc\n', 'a\nx\nc\nd')
  assert.deepEqual(diff.rows.map(r => [r.kind,r.oldLine,r.newLine,r.text]), [
    ['context',1,1,'a'],['removed',2,null,'b'],['added',null,2,'x'],['context',3,3,'c'],['added',null,4,'d'],
  ])
  assert.equal(diff.newlineChanged,true)
  const whitespace = lineDiff('  a()', 'a()', {ignoreWhitespace:true})
  assert.equal(whitespace.rows[0].kind,'context')
  assert.equal(whitespace.rows[0].oldText,'  a()')
  assert.equal(reviewPath('../anything'),false)
  assert.equal(reviewPath('.git/config'),false)
})

test('impact follows reverse and forward dependencies transitively, including removed links', () => {
  const link = (source,target,count=1) => ({source,target,count,relation:'calls'})
  const before = {files:['a','b','c','d'],links:[link('a','b'),link('b','c'),link('c','d')]}
  const after = {...before,links:[link('a','b'),link('b','c'),link('d','c')]}
  const view = { before, after, index:reviewGraph(before,after) }
  const impact = impactGraph(view,'c','changes',4)
  assert.equal(impact.callers,3)
  assert.equal(impact.dependencies,1)
  assert.deepEqual(impact.nodes.find(n=>n.path==='a').route,['a','b','c'])
  assert.equal(impact.links.find(e=>e.source==='c').change,'removed')
  assert.equal(impact.links.find(e=>e.source==='d').change,'added')
  assert.equal(impactGraph(view,'c','after',4).dependencies,0)
  const left={files:['a','b','c'],links:[link('a','b')]}
  const right={files:['a','b','c'],links:[link('b','c')]}
  assert.equal(impactGraph({before:left,after:right,index:reviewGraph(left,right)},'c','changes',4).callers,1)
})

test('coverage records measured changed lines, branches and unknown lines', () => {
  const reports = [
    'SF:src/a.js\nDA:1,1\nDA:2,0\nBRDA:1,0,0,1\nBRDA:1,0,1,0\nend_of_record',
    JSON.stringify({files:{'src/a.js':{executed_lines:[1],missing_lines:[2],executed_branches:[[1,2]],missing_branches:[[1,3]]}}}),
    '<coverage><project><file name="src/a.js"><line num="1" count="1"/><line num="2" count="0"/></file></project></coverage>',
    '<report><package name="src"><sourcefile name="a.js"><line nr="1" ci="1" mi="0" cb="1" mb="1"/><line nr="2" ci="0" mi="1" cb="0" mb="0"/></sourcefile></package></report>',
    JSON.stringify({'src/a.js':{statementMap:{1:{start:{line:1}},2:{start:{line:2}}},s:{1:1,2:0}}}),
  ]
  for (const text of reports) {
    const data = coverageSummary(parseCoverage(text).get('src/a.js'),[1,2,3])
    assert.deepEqual(data.changed,{covered:1,total:2})
    assert.equal(data.unknownChanged,1)
  }
  assert.throws(()=>parseCoverage('{}'),/No supported/)
})

test('Git comparison indexes both snapshots and keeps decisions tied to the exact file revision', async t => {
  const dir = await mkdtemp(join(tmpdir(),'review-fixture-'))
  const root = join(dir,'project')
  await mkdir(root)
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  await writeFile(join(root,'a.js'),'export function a() { return 1 }\n')
  await writeFile(join(root,'b.js'),"import { a } from './a.js'\nexport function b(){return a()}\n")
  await writeFile(join(root,'removed.js'),'export const removed = true\n')
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial')
  const base = git('rev-parse','HEAD')
  await writeFile(join(root,'a.js'),"import { c } from './c.js'\nexport function a() { return c() }\n")
  await writeFile(join(root,'c.js'),'export function c() { return 3 }\n')
  await rm(join(root,'removed.js'))
  await symlink('/etc/passwd',join(root,'external.js'))
  const service = createCodeReview({ctx:{get:()=>null},binary, runtimeTraces:{},directory:join(dir,'state')})
  t.after(async()=>{ await service.dispose(); await rm(dir,{recursive:true,force:true}) })
  const project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const call=(body)=>service.handle(project,'session',body,signal)
  const review = await call({action:'open',base:'HEAD',head:'work'})
  assert.equal(review.base,base)
  assert.ok(review.files.some(f=>f.path==='a.js' && f.status==='modified'))
  assert.ok(review.files.some(f=>f.path==='removed.js' && f.status==='removed'))
  assert.ok(review.files.some(f=>f.path==='c.js' && f.status==='added'))
  assert.ok(review.files.some(f=>f.path==='external.js' && f.status==='unknown' && !f.diffAvailable))
  const file=await call({action:'file',id:review.id,path:'a.js'})
  assert.ok(file.symbols.some(s=>s.name==='a'))
  assert.ok(file.diff.rows.some(row=>row.kind==='added' && row.text.includes('c()')))
  const origin=await call({action:'origin',id:review.id,path:'a.js',side:'before',line:1})
  assert.equal(origin.commit,base)
  assert.match((await call({action:'origin',id:review.id,path:'a.js',side:'after',line:2})).context,/Uncommitted/)
  const graph=await call({action:'impact',id:review.id,path:'a.js',depth:2})
  assert.ok(graph.nodes.some(node=>node.path==='b.js' && node.direction==='caller'))
  assert.ok(graph.links.some(edge=>edge.source==='a.js'&&edge.target==='c.js'&&edge.change==='added'))
  assert.ok(graph.sites.after.some(site=>site.source==='a.js'&&site.target==='c.js'&&site.line))
  const method=file.symbols.find(s=>s.name==='a'&&s.after)
  const methodGraph=await call({action:'impact',id:review.id,path:'a.js',symbol:method.after.id,depth:2})
  assert.equal(methodGraph.method,'a')
  const unchanged=await call({action:'file',id:review.id,path:'b.js'})
  assert.equal(unchanged.diffAvailable,true)
  await call({action:'mark',id:review.id,path:'a.js',decision:'reviewed'})
  await call({action:'note',id:review.id,path:'a.js',side:'after',line:2,severity:'medium',title:'Review example',explanation:'Check behavior'})
  const saved=await call({action:'file',id:review.id,path:'a.js'})
  assert.equal(saved.decision,'reviewed');assert.equal(saved.findings.length,1)
  await writeFile(join(root,'a.js'),'export function a(){return 4}\n')
  const reopened=await call({action:'open',base:'HEAD',head:'work'})
  assert.notEqual(reopened.id,review.id)
  assert.equal(reopened.files.find(f=>f.path==='a.js').decision,'unreviewed')
  assert.equal((await call({action:'file',id:reopened.id,path:'a.js'})).findings.length,0)
  assert.equal((await call({action:'file',id:review.id,path:'a.js'})).decision,'reviewed')
  await assert.rejects(call({action:'file',id:review.id,path:'../secret'}),/unavailable/)
  assert.equal((await call({action:'file',id:reopened.id,path:'a.js'})).previousFindings.length,1)
  await service.dispose()
  const restoredService = createCodeReview({ctx:{get:()=>null},binary,runtimeTraces:{},directory:join(dir,'state')})
  t.after(()=>restoredService.dispose())
  const restored = await restoredService.handle(project,'session',{action:'restore',id:review.id},signal)
  assert.equal(restored.files.find(f=>f.path==='a.js').decision,'reviewed')
  const archived = await restoredService.handle(project,'session',{action:'file',id:review.id,path:'a.js'},signal)
  assert.ok(archived.diff.rows.some(row=>row.kind==='added' && row.text.includes('c()')))

})

test('automatic task capture compares actual dirty workspace boundaries and evaluates selected files with independent model calls', async t => {
  const dir = await mkdtemp(join(tmpdir(),'review-auto-')), root=join(dir,'project')
  await mkdir(root)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  await writeFile(join(root,'a.js'),'export function a(){return 1}\n')
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial')
  const task={session_id:'session',turn_seq:4,turn_number:1,prompt:'Change a',status:'completed'}
  let requests=0
  const ctx={get:name=>name==='llm'?{async prepareCall(){return {config:{},async *stream(){requests++
    yield {type:'block-end',index:0,block:{type:'text',text:'[]'}}
    yield {type:'finish',reason:{kind:'stop'}}
  }}}}:undefined}
  const project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16),modelSelection:{provider:'fixture',model:'fixture'}}
  const service=createCodeReview({ctx,nativeReview:fixtureNative(ctx),binary,runtimeTraces:{},taskFor:async()=>({task}),directory:join(dir,'state')})
  t.after(async()=>{await service.dispose();await rm(dir,{recursive:true,force:true})})
  await service.handle(project,'session',{action:'settings',capture:true,models:true,limit:1,smartReview:false,separateTask:false},signal)
  await writeFile(join(root,'a.js'),'export function a(){return 2}\n')
  await service.beginTask(project,'session',1,signal)
  await writeFile(join(root,'a.js'),'export function a(){return 3}\n')
  await service.checkpointTask(project,'session',1,signal)
  await writeFile(join(root,'a.js'),'export function a(){return 4}\n')
  await service.finishTask(project,task,{steps:[],evals:[],scenarios:[]},signal)
  assert.equal(requests,7)
  const review=await service.handle(project,'session',{action:'open',task:{session_id:'session',turn_seq:4}},signal)
  const file=await service.handle(project,'session',{action:'file',id:review.id,path:'a.js'},signal)
  assert.equal(file.checks.length,7)
  assert.equal(file.diff.rows.find(row=>row.kind==='removed').text,'export function a(){return 2}')
  assert.equal(file.diff.rows.find(row=>row.kind==='added').text,'export function a(){return 3}')
})

test('GitHub review transport uses the local origin, merge base and a structured publication body', async t => {
  const dir=await mkdtemp(join(tmpdir(),'review-gh-')), root=join(dir,'project'), bin=join(dir,'bin')
  await mkdir(root);await mkdir(bin)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  await writeFile(join(root,'a.js'),'export const a=1;\n')
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial')
  const base=git('rev-parse','HEAD')
  await writeFile(join(root,'a.js'),'export const a=2;\n')
  git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Change')
  const head=git('rev-parse','HEAD')
  git('remote','add','origin','https://github.com/example/review.git')
  const output=join(dir,'published.json')
  const fixture={number:14,title:'Fixture',base:{sha:base},head:{sha:head},state:'open'}
  await writeFile(join(bin,'gh'), '#!'+process.execPath+'\n'+
    'const fs=require("node:fs");const args=process.argv.slice(2);'+
    'if(args.includes("POST")){fs.writeFileSync('+JSON.stringify(output)+',fs.readFileSync(args[args.indexOf("--input")+1]));console.log(JSON.stringify({id:42,state:"COMMENTED"}));}'+
    'else if(args.some(a=>a.endsWith("/comments")))console.log("[]");else console.log('+JSON.stringify(JSON.stringify(fixture))+');\n',{mode:0o700})
  const original=process.env.PATH;process.env.PATH=bin+':'+original
  t.after(async()=>{process.env.PATH=original;await rm(dir,{recursive:true,force:true})})
  const pr=await loadPull(root,14,signal)
  assert.equal(pr.mergeBase,base);assert.equal(pr.head,head);assert.equal(pr.repo,'example/review')
  await publishPull(root,pr,{event:'COMMENT',body:'Fixture review',comments:[{path:'a.js',side:'after',line:1,body:'Check value'}]},signal)
  const publication=JSON.parse(await readFile(output,'utf8'))
  assert.equal(publication.commit_id,head)
  assert.deepEqual(publication.comments,[{path:'a.js',line:1,side:'RIGHT',body:'Check value'}])
  await assert.rejects(publishPull(root,{...pr,head:base},{event:'COMMENT',body:'stale',comments:[]},signal),/changed/)
})
