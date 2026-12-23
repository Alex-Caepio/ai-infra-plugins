import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp,mkdir,readFile,rm,writeFile,symlink,realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createFixAssignment,applyFixChanges,contentDigest } from '../graph-ui/review-repair.mjs'
import { captureReviewWorkspace } from '../graph-ui/review-snapshot.mjs'
import { createCodeReview } from '../graph-ui/review-host.mjs'

const signal=AbortSignal.timeout(90000)
async function repo(t) {
  const directory=await realpath(await mkdtemp(join(tmpdir(),'review-repair-test-'))),root=join(directory,'project');await mkdir(root)
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  await writeFile(join(root,'a.js'),'export function a(){return 1}\n');await writeFile(join(root,'b.js'),'export function b(){return 1}\n')
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial')
  await writeFile(join(root,'a.js'),'export function a(){return 2}\n')
  return {directory,root}
}

test('fixer stages scope-bound exact replacements and refuses incomplete or invented fixes',async t=>{
  const {root}=await repo(t),baseline=await captureReviewWorkspace(root,signal)
  t.after(()=>rm(baseline.directory,{recursive:true,force:true}))
  const issues=[{id:'confirmed',finding:{path:'a.js',side:'after',line:1,title:'Return changed'}}]
  const assignment=createFixAssignment({baseline,issues,records:[],allowedPaths:['a.js'],signal})
  assignment.context(1);await assert.rejects(assignment.read('b.js'),/dependency scope/)
  await assignment.read('a.js')
  assert.throws(()=>assignment.edit({path:'a.js',oldText:'return 2',newText:'return 1',issueIds:['invented']}),/confirmed issue/)
  assert.throws(()=>assignment.finish({items:[{id:'confirmed',status:'addressed',reason:'Fixed'}]}),/net source change/)
  assignment.edit({path:'a.js',oldText:'return 2',newText:'return 1',issueIds:['confirmed']})
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 2}\n')
  assignment.finish({items:[{id:'confirmed',status:'addressed',reason:'Restored return'}],summary:'Corrected'})
  const changes=assignment.changes();assert.equal(changes.length,1)
  await applyFixChanges(root,changes,signal)
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 1}\n')
})

test('preflight rejects a concurrent change and symlink without overwriting existing files',async t=>{
  const {root,directory}=await repo(t)
  const a=await readFile(join(root,'a.js'),'utf8'),b=await readFile(join(root,'b.js'),'utf8')
  await writeFile(join(root,'b.js'),'User update\n')
  await assert.rejects(applyFixChanges(root,[{path:'a.js',before:a,after:'New A',issues:['x']},{path:'b.js',before:b,after:'New B',issues:['x']}],signal),/Workspace changed/)
  assert.equal(await readFile(join(root,'a.js'),'utf8'),a);assert.equal(await readFile(join(root,'b.js'),'utf8'),'User update\n')
  const external=join(directory,'external.js');await writeFile(external,'Outside')
  await symlink(external,join(root,'link.js'))
  await assert.rejects(applyFixChanges(root,[{path:'link.js',before:'Outside',after:'Changed',issues:['x']}],signal),/regular project file/)
  assert.equal(await readFile(external,'utf8'),'Outside')
})

function fixtureNative({stillPresent=false,oscillate=false,extraFile=false,attempts=[]}) {
  let fixes=0
  return {
    async run({role,evidence,onFinding,onProgress}) {
      const childSessionId='review-'+role+'-'+evidence.path;onProgress({status:'running',childSessionId})
      if(!evidence.base.startsWith('task-before:'))onFinding({severity:'medium',confidence:'high',side:'after',line:1,title:'Return value changed',explanation:'Return must remain 1.',fix:'Restore return contract.'},{childSessionId,callId:'finding'})
      return {requests:1,sourceBatches:1,synthesisPasses:0,childSessionId}
    },
    async assess({role,phase,records,onFinding,onProgress}) {
      const childSessionId=phase+'-'+role;onProgress({status:'running',childSessionId})
      const candidates=records.filter(record=>record.type==='review-finding')
      for(const {finding} of candidates.filter(record=>record.mustAssess)) {
        const verifying=phase.startsWith('verification')
        const accepted=onFinding({findingId:finding.id,verdict:verifying&&(!stillPresent||oscillate&&fixes===2)?'reject':'confirm',reason:verifying?'Examined actual applied return.':'Confirmed changed contract.',references:[{path:'a.js',side:'after',line:1}],duplicates:verifying?[]:candidates.filter(record=>record.finding.id!==finding.id).map(record=>record.finding.id),contradicts:[]},{childSessionId,callId:'assessment'})
        assert.equal(accepted.accepted,true,JSON.stringify(accepted))
      }
      return {requests:1,sourceBatches:1,synthesisPasses:0,childSessionId}
    },
    async fix({makeFixAssignment,onProgress}) {
      const childSessionId='fixer';onProgress({status:'running',childSessionId})
      const assignment=makeFixAssignment(12000,onProgress),issues=[]
      for(let page=1;page;){const data=assignment.context(page,'context');issues.push(...data.records.filter(item=>item.type==='confirmed-finding'));attempts.push(...data.records.filter(item=>item.type==='previous-repair-attempt'));page=data.nextPage}
      await assignment.read('a.js',0,'read');fixes++
      if(stillPresent&&fixes>1&&!oscillate){
        assignment.finish({items:issues.map(issue=>({id:issue.id,status:'unresolved',reason:'No further applicable changes'})),summary:'Unable to fix'},'finish')
      }else{
        assignment.edit({path:'a.js',oldText:'return '+(!stillPresent||fixes===1?2:3),newText:'return '+(stillPresent?(fixes===1?3:2):1),issueIds:issues.map(issue=>issue.id)},'edit')
        if(extraFile)assignment.create({path:'helper.js',source:'export const result = 1\r\n',issueIds:issues.map(issue=>issue.id)},'create')
        assignment.finish({items:issues.map(issue=>({id:issue.id,status:'addressed',reason:'Updated return'})),summary:'Proposed fix'},'finish')
      }
      return {...assignment.result(),changes:assignment.changes(),childSessionId}
    },
  }
}

function taskManager() {
  let seq=0
  return {
    anchor:()=>null,dispose:async()=>{},
    async schedule({execute,update,signal,executionSignal}){
      const sessionId='fresh-'+(++seq)
      update({reviewSessionId:sessionId,status:'queued'})
      const completion=Promise.resolve().then(async()=>{
        update({status:'running'})
        const result=await execute({sessionId,turnSeq:1,signal:executionSignal??signal})
        update({status:result.status,summary:result})
        return {...result,reviewSessionId:sessionId}
      })
      return {sessionId,completion}
    }
  }
}

async function settle(query){
  for(let i=0;i<500;i++){
    const result=await query('repair-report')
    if(result.status!=='running')return result
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.fail('Manual repair did not settle.')
}
async function reviewFile(query,path='a.js'){
  await query('reviewers',{path,roles:['logic','architecture'],autoFix:true})
  for(let i=0;i<500;i++){
    const result=await query('review-progress',{path})
    if(result.job?.status!=='running')return result
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.fail('Review did not settle.')
}
async function prepare(query,choose=repair=>repair.eligibleIds){
  const before=await query('repair-report')
  await query('start-repair',{reportId:before.eligibleReportId,issueIds:choose(before)})
  const ready=await settle(query)
  assert.equal(ready.status,'awaiting-approval',JSON.stringify(ready))
  assert.ok(ready.canDecide&&!ready.canStart&&!ready.canReReview)
  assert.deepEqual(ready.changes,[])
  return ready
}
const identity=ready=>({repairId:ready.id,roundNumber:ready.number})
const preview=(query,ready,id)=>query('repair-preview',{...identity(ready),issueId:id})
async function approve(query,ready,accept=()=>true){
  const decisions=[]
  for(const proposal of ready.proposals){
    const {id}=proposal
    if(!accept(proposal)){decisions.push({id,decision:'reject'});continue}
    const data=await preview(query,ready,id)
    assert.equal(data.issueId,id)
    assert.ok(data.token)
    assert.deepEqual(data.files.map(file=>file.path),proposal.files.map(file=>file.path))
    decisions.push({id,decision:'accept',token:data.token})
  }
  await query('apply-repair',{...identity(ready),decisions})
  return settle(query)
}
async function fix(query,choose){return approve(query,await prepare(query,choose))}
async function verify(query,waiting){
  assert.equal(waiting.status,'awaiting-review',JSON.stringify(waiting))
  assert.equal(waiting.canReReview,true)
  const started=await query('start-re-review',{repairId:waiting.id,roundNumber:waiting.number})
  assert.ok(started.reReviewTask?.reviewSessionId,JSON.stringify(started))
  return settle(query)
}

for(const stillPresent of [false,true])test('explicit repair waits across restart for a fresh task and '+(stillPresent?'leaves failed verification open':'verifies the chosen issue'),async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const binary=join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),state=join(directory,'state'),reviewTasks=taskManager()
  const make=()=>createCodeReview({ctx:{get:()=>null},binary,reviewTasks,nativeReview:fixtureNative({stillPresent}),runtimeTraces:{},directory:state})
  let service=make();t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const report=await query('review-report')
  assert.equal(report.repair.status,'idle');assert.equal(report.repair.eligibleIds.length,1)
  const ready=await prepare(query)
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 2}\n')
  assert.equal(ready.proposals.length,1)
  assert.ok(!JSON.stringify(ready).includes('export function'))
  await assert.rejects(query('start-consensus'),/repair|proposal/i)
  await assert.rejects(query('start-re-review',identity(ready)),/repair/i)
  const {id}=ready.proposals[0],draft=await preview(query,ready,id)
  assert.deepEqual(draft.files[0].diff.rows.map(row=>[row.kind,row.text]),[['removed','export function a(){return 2}'],['added','export function a(){return '+(stillPresent?3:1)+'}']])
  await service.dispose();service=make();await query('restore')
  assert.deepEqual(await preview(query,ready,id),draft)
  const waiting=await approve(query,ready)
  await assert.rejects(preview(query,ready,id),/proposal|preview/i)
  assert.equal(waiting.applied,true,JSON.stringify(waiting));assert.equal(waiting.canStart,false)
  assert.equal(waiting.fixer.childSessionId,'fixer');assert.deepEqual(waiting.verifiers,[])
  assert.equal((await query('review-report')).automation.cycles.length,1)
  assert.equal((await query('review-progress',{path:'a.js'})).findings[0].state,'open')
  await assert.rejects(fix(query),/re-review/i)
  await assert.rejects(query('start-re-review',{repairId:waiting.id,roundNumber:0}),/repair/i)
  await assert.rejects(query('start-consensus'),/applied repair/i)
  await assert.rejects(query('finding',{path:'a.js',finding:report.report.groups[0].primary,state:'dismissed'}),/applied repair/i)
  await service.dispose();service=make();await query('restore')
  await assert.rejects(query('start-re-review',{repairId:'outdated'}),/repair/i)
  const repair=await verify(query,await query('repair-report'))
  assert.equal(repair.rounds.length,1);assert.equal(repair.canReReview,false)
  await assert.rejects(query('start-re-review',{repairId:waiting.id,roundNumber:waiting.number}),/repair/i)
  assert.equal(repair.pendingConfirmed,stillPresent?1:0);assert.equal(repair.verifiedConfirmed,stillPresent?0:1)
  if(stillPresent){assert.equal(repair.rounds[0].verified,0);assert.equal(repair.outcomes[0].status,'still-present');assert.equal(repair.canStart,true)}
  else{assert.equal(repair.changes.length,1);assert.equal(repair.verifiers.length,3);assert.equal(repair.outcomes[0].status,'verified-fixed');assert.equal(repair.regression.openFindings,0)}
  assert.equal(await readFile(join(root,'a.js'),'utf8'),`export function a(){return ${stillPresent?3:1}}\n`)
  assert.equal((await query('review-progress',{path:'a.js'})).findings[0].state,stillPresent?'open':'resolved')
  assert.equal(repair.status,stillPresent?'needs-review':'completed',JSON.stringify(repair))
  const repairSnapshot=await service.handle(project,repair.reReviewTask.reviewSessionId,{action:'linked-review'},signal)
  assert.equal(repairSnapshot.repairSource.sourceReviewId,snapshot.id)
  await service.dispose();service=make();await query('restore')
  const restored=await query('repair-report');assert.equal(restored.pendingConfirmed,repair.pendingConfirmed);assert.deepEqual(restored.rounds,repair.rounds)
})

test('decisions are bound to an exact preview and discarding leaves a multi-file repair untouched',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const attempts=[]
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview:fixtureNative({extraFile:true,attempts}),reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const ready=await prepare(query),id=ready.proposals[0].id
  await assert.rejects(prepare(query),/discard/i)
  await assert.rejects(preview(query,ready,'another-finding'),/finding/i)
  const data=await preview(query,ready,id)
  assert.deepEqual(data.files.map(file=>[file.path,file.status]),[['a.js','modified'],['helper.js','added']])
  assert.equal(data.files[1].afterEol,'CRLF')
  const apply=(round,decisions)=>query('apply-repair',{...identity(round),decisions})
  const valid={id,decision:'accept',token:data.token}
  for(const decisions of [[],[valid,valid],[{...valid,id:'unknown'}],[{...valid,decision:'approve'}],[{id,decision:'accept'}],[{...valid,token:'stale'}]]){
    await assert.rejects(apply(ready,decisions),/accept|decision|preview/i)
  }
  const discarded=await approve(query,ready,()=>false)
  assert.equal(discarded.status,'discarded')
  assert.ok(discarded.canStart&&!discarded.canReReview&&!discarded.validation&&!discarded.applied)
  assert.equal(discarded.pendingConfirmed,1)
  assert.deepEqual(discarded.decisions,[{id,decision:'reject'}])
  await assert.rejects(apply(ready,[valid]),/preview/i)
  const next=await prepare(query)
  assert.deepEqual(attempts,[])
  assert.equal(next.rounds[0].accepted,0);assert.equal(next.rounds[0].rejected,1)
  await assert.rejects(apply(next,[valid]),/preview/i)
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 2}\n')
  await assert.rejects(readFile(join(root,'helper.js')),{code:'ENOENT'})
  const {token}=await preview(query,next,id)
  await apply(next,[{id,token,decision:'accept',after:'client input is ignored'}])
  await assert.rejects(apply(next,[{id,token,decision:'accept'}]),/running|preview/i)
  const waiting=await settle(query)
  assert.equal(waiting.status,'awaiting-review',waiting.error)
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 1}\n')
  assert.equal(await readFile(join(root,'helper.js'),'utf8'),'export const result = 1\r\n')
})

test('a concurrent workspace change after preview blocks all writes and checks',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview:fixtureNative({extraFile:true}),reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const ready=await prepare(query)
  await preview(query,ready,ready.proposals[0].id)
  await writeFile(join(root,'b.js'),'// External edit\n')
  const failed=await approve(query,ready)
  assert.equal(failed.status,'error');assert.match(failed.error,/working tree changed/i)
  assert.ok(!failed.applied&&!failed.validation&&!failed.canReReview)
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 2}\n')
  assert.equal(await readFile(join(root,'b.js'),'utf8'),'// External edit\n')
  await assert.rejects(readFile(join(root,'helper.js')),{code:'ENOENT'})
})

test('manual repair is opt-in and rejects a stale final report without touching newer edits',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const nativeReview=fixtureNative({});let fixerCalls=0
  const realFix=nativeReview.fix;nativeReview.fix=async args=>{fixerCalls++;return realFix(args)}
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview,reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const {eligibleReportId:reportId,eligibleIds:issueIds}=await query('repair-report')
  for(const selection of [{},{reportId,issueIds:[]},{reportId,issueIds:[...issueIds,'unknown']},{reportId:'stale',issueIds},{reportId,issueIds:[...issueIds,...issueIds]}])
    await assert.rejects(query('start-repair',selection),/select|report|confirmed/i)
  assert.equal(fixerCalls,0);assert.equal((await query('repair-report')).status,'idle')
  const newer='// New user change\nexport function a(){return 2}\n'
  await writeFile(join(root,'a.js'),newer)
  await query('start-repair',{reportId,issueIds})
  const record=await settle(query)
  assert.equal(record.status,'error');assert.match(record.error,/working tree changed/i)
  assert.equal(fixerCalls,0);assert.equal(await readFile(join(root,'a.js'),'utf8'),newer)
})

test('a failed task launch allows a manual retry without applying a second fix',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const reviewTasks=taskManager(),schedule=reviewTasks.schedule
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview:fixtureNative({}),reviewTasks,runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const waiting=await fix(query)
  reviewTasks.schedule=async()=>{throw new Error('Task manager offline')}
  await assert.rejects(query('start-re-review',{repairId:waiting.id,roundNumber:waiting.number}),/Task manager offline/)
  reviewTasks.schedule=schedule
  const retry=await query('repair-report')
  assert.equal(retry.canStart,false);assert.equal(retry.repairReviewId,waiting.repairReviewId)
  const verified=await verify(query,retry)
  assert.equal(verified.status,'completed');assert.equal(verified.rounds.length,1)
  assert.equal(verified.fixer.childSessionId,waiting.fixer.childSessionId)
})

test('returning to a previously reviewed workspace cannot silently resolve a finding',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview:fixtureNative({stillPresent:true,oscillate:true}),reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  await verify(query,await fix(query))
  const repair=await verify(query,await fix(query))
  assert.equal(repair.status,'needs-review',JSON.stringify(repair));assert.equal(repair.pendingConfirmed,1);assert.equal(repair.rounds.length,2)
  assert.match(repair.error,/already reviewed workspace state/i);assert.equal(repair.outcomes[0].status,'unverified');assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 2}\n')
})

test('successive repairs retain unrelated pending findings after resolving part of an original report',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  await writeFile(join(root,'b.js'),'export function b(){return 2}\n')
  let fixCalls=0
  const nativeReview={
    async run({role,evidence,onFinding,onProgress}){
      const childSessionId='review-'+role+'-'+evidence.path;onProgress({status:'running',childSessionId})
      if(!evidence.base.startsWith('task-before:'))onFinding({severity:'medium',confidence:'high',side:'after',line:1,title:'Incorrect return in '+evidence.path,explanation:'Return must remain 1.'},{childSessionId,callId:'finding'})
      return {requests:1,sourceBatches:1,synthesisPasses:0,childSessionId}
    },
    async assess({role,phase,records,onFinding,onProgress}){
      const childSessionId=phase+'-'+role;onProgress({status:'running',childSessionId})
      const candidates=records.filter(record=>record.type==='review-finding')
      for(const {finding} of candidates.filter(record=>record.mustAssess)){
        const verifying=phase.startsWith('verification')
        const vote=onFinding({findingId:finding.id,verdict:verifying?'reject':'confirm',reason:'Examined captured source.',references:[{path:finding.path,side:'after',line:1}],duplicates:verifying?[]:candidates.filter(record=>record.finding.id!==finding.id&&record.finding.path===finding.path).map(record=>record.finding.id),contradicts:[]},{childSessionId,callId:'assessment'})
        assert.equal(vote.accepted,true,JSON.stringify(vote))
      }
      return {requests:1,sourceBatches:1,synthesisPasses:0,childSessionId}
    },
    async fix({makeFixAssignment,onProgress}){
      const childSessionId='fixer-'+(++fixCalls);onProgress({status:'running',childSessionId})
      const assignment=makeFixAssignment(12000,onProgress),issues=[],records=[]
      for(let page=1;page;){const data=assignment.context(page,'context');issues.push(...data.records.filter(item=>item.type==='confirmed-finding'));records.push(...data.records);page=data.nextPage}
      const path=fixCalls===1?'a.js':'b.js',chosen=issues.filter(issue=>issue.finding.path===path)
      assert.equal(issues.length,1);assert.equal(issues[0].finding.path,path)
      if(fixCalls===2)assert.ok(records.some(record=>record.currentSource&&record.type==='source-block'&&record.path==='b.js'&&record.code.includes('return 2')))
      await assignment.read(path,0,'read')
      assignment.edit({path,oldText:'return 2',newText:'return 1',issueIds:chosen.map(issue=>issue.id)},'edit')
      assignment.finish({items:issues.map(issue=>({id:issue.id,status:issue.finding.path===path?'addressed':'unresolved',reason:'Repair one affected file at a time.'})),summary:'Confirmed fix'},'finish')
      return {...assignment.result(),changes:assignment.changes(),childSessionId}
    }
  }
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview,reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query);await reviewFile(query,'b.js')
  const {report,repair:initial}=await query('review-report')
  assert.equal(initial.eligibleIds.length,2)
  const first=report.groups.find(group=>report.candidates.find(finding=>finding.id===group.primary).path==='a.js')
  const part=await verify(query,await fix(query,()=>[first.id]))
  assert.equal(fixCalls,1);assert.equal(part.pendingConfirmed,1);assert.equal(part.verifiedConfirmed,1)
  assert.equal(await readFile(join(root,'b.js'),'utf8'),'export function b(){return 2}\n')
  const current=(action,fields={})=>query(action,{id:part.repairReviewId,...fields})
  const next=await current('repair-report')
  assert.equal((await current('review-report')).report.recommendation,'needs-changes')
  assert.equal(next.eligibleEarlier.length,1);assert.equal(next.eligibleEarlier[0].path,'b.js')
  await assert.rejects(current('start-repair',{reportId:next.eligibleReportId,issueIds:[first.id]}),/confirmed|select/i)
  const repair=await verify(current,await fix(current,()=>[next.eligibleEarlier[0].id]))
  assert.equal(repair.status,'completed',JSON.stringify(repair));assert.equal(repair.pendingConfirmed,0);assert.equal(repair.verifiedConfirmed,2)
  assert.deepEqual(repair.rounds.map(round=>[round.attempted,round.verified,round.remaining]),[[1,1,1],[1,1,0]])
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 1}\n');assert.equal(await readFile(join(root,'b.js'),'utf8'),'export function b(){return 1}\n')
})


test('a changed workspace during the pause prevents a stale fix being marked resolved',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview:fixtureNative({}),reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const waiting=await fix(query)
  await writeFile(join(root,'a.js'),'// Different working tree\n')
  const result=await verify(query,waiting)
  assert.equal(result.status,'needs-review');assert.equal(result.verifiedConfirmed,0);assert.equal(result.pendingConfirmed,1)
  assert.equal(result.outcomes[0].status,'unverified')
  assert.match(result.error,/workspace changed/i);assert.equal(await readFile(join(root,'a.js'),'utf8'),'// Different working tree\n')
})

test('a failed post-fix test reaches reviewers and prevents a clean final repair without confirmed regressions',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  await writeFile(join(root,'a.test.mjs'),'// Test fixture\n')
  execFileSync('git',['add','a.test.mjs'],{cwd:root});execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Track tests'],{cwd:root})
  let runs=0,reviewedFailure=false
  const shell={resolve:request=>request,async execute(request){assert.equal(request.command,'node --test');runs++;return {async result(){return {exitCode:1,stdout:{text:'Assertion failed'},stderr:{text:''}}}}}}
  const nativeReview=fixtureNative({}),run=nativeReview.run
  nativeReview.run=async args=>{if(args.evidence.repairValidation?.testStatus==='fail')reviewedFailure=true;return run(args)}
  const service=createCodeReview({ctx:{get:key=>key==='shell'?shell:null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview,reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const repair=await verify(query,await fix(query))
  assert.equal(runs,1);assert.equal(reviewedFailure,true);assert.equal(repair.pendingConfirmed,0);assert.equal(repair.verifiedConfirmed,1)
  assert.equal(repair.rounds.length,1);assert.equal(repair.status,'needs-review');assert.equal(repair.validation.testStatus,'fail');assert.match(repair.error,/tests or evals failed/)
})

async function revisionFixture(t) {
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const nativeReview=fixtureNative({extraFile:true}),initial=nativeReview.fix,received=[]
  const make=()=>createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview,reviewTasks:taskManager(),runtimeTraces:{},directory:join(directory,'state')})
  let service=make(),behavior='revise'
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await reviewFile(query)
  const ready=await prepare(query),issueId=ready.proposals[0].id,round=identity(ready)
  const request=(action,{token},data={})=>query(action,{...round,issueId,token,...data})
  nativeReview.fix=async args=>{
    if(behavior==='unchanged')return initial(args)
    const assignment=args.makeFixAssignment(12000,args.onProgress),records=[]
    for(let page=1;page;){const data=assignment.context(page);records.push(...data.records);page=data.nextPage}
    received.push(records)
    if(behavior==='fail')throw new Error('Revision offline')
    if(behavior==='block')await new Promise((resolve,reject)=>{
      args.signal.throwIfAborted()
      args.signal.addEventListener('abort',()=>reject(args.signal.reason),{once:true})
    })
    await assignment.read('a.js')
    assignment.edit({path:'a.js',oldText:'return 2',newText:behavior==='revise'?'return 1;':'return (1);',issueIds:[issueId]})
    const hunks=[]
    for(let page=1;page;){const data=assignment.diff(page);hunks.push(...data.records.filter(item=>item.type==='fix-hunk'));page=data.nextPage}
    const responses=records.filter(record=>record.type==='fix-comment').map(comment=>{
      if(comment.side==='before')return {commentId:comment.id,status:'unresolved',reason:'No change to the original signature.',hunkIds:[]}
      return {commentId:comment.id,status:'addressed',reason:'Updated '+comment.path,hunkIds:hunks.filter(item=>item.path===comment.path).map(item=>item.id)}
    })
    assignment.finish({items:[{id:issueId,status:'addressed',reason:'Revised the proposed return.'}],responses,summary:'Updated after feedback.'})
    return {...assignment.result(),changes:assignment.changes(),childSessionId:'revision-child'}
  }
  return {root,ready,issueId,query,received,dbPath:join(directory,'state',project.id+'.sqlite'),behavior:value=>{behavior=value},read:()=>preview(query,ready,issueId),
    compare:(fromVersion,toVersion,extra)=>query('repair-compare',{...round,issueId,fromVersion,toVersion,...extra}),
    comment:(data,input)=>request('repair-comment',data,input),revise:data=>request('revise-repair',data),
    restart:async()=>{await service.dispose();service=make();await query('restore')},
    apply:data=>query('apply-repair',{...round,decisions:[{id:issueId,decision:'accept',token:data.token}]})}
}

test('line comments persist against an exact fix version and revised previews require fresh approval',async t=>{
  const f=await revisionFixture(t),first=await f.read()
  assert.equal(first.version,1);assert.deepEqual(first.comments,[])
  assert.deepEqual(first.versions,[1])
  const added=await f.comment(first,{path:'a.js',line:1,side:'after',body:' Please add a semicolon. ',code:'ignored'})
  const edited=await f.comment(added,{commentId:added.comments[0].id,body:'Add a semicolon.'})
  const removed=await f.comment(edited,{path:'a.js',line:1,side:'before',body:'Keep the function name.'})
  const extra=await f.comment(removed,{path:'helper.js',line:1,side:'after',body:'Remove this helper.'})
  const temp=await f.comment(extra,{path:'a.js',line:1,side:'after',body:'Draft only'})
  const saved=await f.comment(temp,{commentId:temp.comments.at(-1).id,remove:true})
  assert.equal(saved.comments.length,3);assert.notEqual(saved.token,first.token)
  await f.restart()
  assert.deepEqual((await f.read()).comments,saved.comments)
  assert.equal((await f.query('repair-report')).proposals[0].commentCount,3)
  await assert.rejects(f.apply(first),/preview/i)
  await f.revise(saved)
  const ready=await settle(f.query)
  assert.equal(ready.status,'awaiting-approval',ready.error);assert.equal(ready.rounds.length,1)
  assert.equal(ready.revisionFixer.childSessionId,'revision-child')
  assert.equal(ready.proposals[0].version,2);assert.equal(ready.proposals[0].commentCount,0)
  assert.ok(!ready.validation&&!ready.applied)
  assert.ok(!JSON.stringify(ready).includes('Add a semicolon.'))
  const evidence=f.received[0]
  assert.deepEqual(evidence.filter(r=>r.type==='fix-comment').map(r=>[r.issueId,r.side,r.line,r.code,r.body]),[
    [f.issueId,'after',1,'export function a(){return 1}','Add a semicolon.'],
    [f.issueId,'before',1,'export function a(){return 2}','Keep the function name.'],
    [f.issueId,'after',1,'export const result = 1','Remove this helper.']])
  assert.equal(evidence.find(r=>r.type==='prior-fix'&&r.path==='a.js').after,'export function a(){return 1}\n')
  await f.restart()
  const second=await f.read()
  assert.notEqual(second.token,saved.token);assert.equal(second.version,2);assert.deepEqual(second.comments,[])
  assert.deepEqual(second.history[0].comments,saved.comments)
  assert.deepEqual(second.versions,[1,2])
  assert.equal(second.history[0].available,true)
  assert.equal('files' in second.history[0],false)
  const pair=await f.compare(1,2)
  const source=pair.files.find(file=>file.path==='a.js'),helper=pair.files.find(file=>file.path==='helper.js')
  assert.equal(helper.status,'removed')
  assert.deepEqual(source.diff.rows.map(row=>row.text),['export function a(){return 1}','export function a(){return 1;}'])
  const [semicolon,signature,deletion]=pair.history[0].responses
  assert.equal(semicolon.commentId,saved.comments[0].id)
  assert.equal(semicolon.code,'export function a(){return 1}')
  assert.deepEqual(semicolon.hunkIds,[source.hunks[0].id])
  assert.ok(source.diff.rows.every(row=>row.hunkId===semicolon.hunkIds[0]))
  assert.equal(signature.status,'unresolved');assert.deepEqual(signature.hunkIds,[])
  assert.equal(signature.code,'export function a(){return 2}')
  assert.deepEqual(deletion.hunkIds,[helper.hunks[0].id])
  assert.equal('token' in pair,false)
  for(const [a,b] of [[0,2],[1,1],[2,1],['1',2],[1,3]])await assert.rejects(f.compare(a,b),/version/i)
  for(const extra of [{issueId:'wrong'},{repairId:'wrong'},{roundNumber:17}])
    await assert.rejects(f.compare(1,2,extra),/proposal|repair|version/i)
  assert.equal(second.files.length,1);assert.equal(second.files[0].diff.rows.at(-1).text,'export function a(){return 1;}')
  await assert.rejects(f.apply(saved),/preview/i)
  await assert.rejects(f.revise(saved),/preview/i)
  f.behavior('another')
  await f.revise(await f.comment(second,{path:'a.js',line:1,side:'after',body:'Also add parentheses.'}))
  await settle(f.query)
  const third=await f.read()
  assert.equal(third.version,3);assert.equal(third.history.length,2)
  assert.deepEqual(third.versions,[1,2,3])
  assert.deepEqual((await f.compare(1,2)).files,pair.files)
  const combined=await f.compare(1,3)
  assert.deepEqual(combined.files.find(file=>file.path==='a.js').diff.rows.map(row=>row.text),['export function a(){return 1}','export function a(){return (1);}'])
  assert.equal((await f.compare(2,3)).files.length,1)
  assert.equal(await readFile(join(f.root,'a.js'),'utf8'),'export function a(){return 2}\n')
  await f.apply(third)
  const applied=await settle(f.query)
  assert.equal(applied.status,'awaiting-review')
  assert.deepEqual(applied.rounds[0].comparisons[0].versions,[1,2,3])
  assert.ok(!JSON.stringify(applied).includes('Add a semicolon.'))
  assert.equal(await readFile(join(f.root,'a.js'),'utf8'),'export function a(){return (1);}\n')
  await assert.rejects(readFile(join(f.root,'helper.js')),{code:'ENOENT'})
  await f.restart()
  await writeFile(join(f.root,'a.js'),'// Later edit\n')
  assert.deepEqual(await f.compare(1,3),combined)
  await assert.rejects(f.read(),/preview/i)
})

test('discarded revision history cannot reopen a rejected proposal',async t=>{
  const f=await revisionFixture(t)
  await f.revise(await f.comment(await f.read(),{path:'a.js',side:'after',line:1,body:'Add a semicolon.'}))
  const ready=await settle(f.query)
  assert.ok((await f.compare(1,2)).files.length)
  const discarded=await approve(f.query,ready,()=>false)
  assert.equal(discarded.status,'discarded')
  await f.restart()
  await assert.rejects(f.compare(1,2),/proposal|version/i)
})

test('a stale workspace prevents archiving a revision which was never applied',async t=>{
  const f=await revisionFixture(t)
  await f.revise(await f.comment(await f.read(),{path:'a.js',side:'after',line:1,body:'Add a semicolon.'}))
  await settle(f.query)
  const revised=await f.read()
  await writeFile(join(f.root,'a.js'),'// New changes\n')
  await f.apply(revised)
  const failed=await settle(f.query)
  assert.match(failed.error,/working tree changed/i)
  assert.equal(failed.rounds[0].comparisons,undefined)
  const db=new DatabaseSync(f.dbPath,{readOnly:true})
  try{assert.equal(db.prepare('SELECT count(*) AS n FROM review_fix_versions').get().n,0)}
  finally{db.close()}
})

test('line comments validate anchors and preserve the original draft across failed or cancelled revisions',async t=>{
  const f=await revisionFixture(t),first=await f.read(),valid={path:'a.js',side:'after',line:1,body:'Please revise.'}
  await assert.rejects(f.revise(first),/comment/i)
  for(const invalid of [{line:0},{line:2},{line:1.2},{path:'b.js'},{path:'helper.js',side:'before'},{side:'added'},{body:'   '},{body:'x'.repeat(3001)},{commentId:'unknown',remove:true}]){
    await assert.rejects(f.comment(first,{...valid,...invalid}),/comment|line|preview/i)
  }
  const saved=await f.comment(first,valid)
  await assert.rejects(f.comment(first,valid),/preview/i)
  for(const behavior of ['fail','unchanged','block']){
    f.behavior(behavior)
    await f.revise(saved)
    if(behavior==='block'){
      await assert.rejects(f.revise(saved),/running/i)
      await assert.rejects(f.apply(saved),/running/i)
      await f.query('cancel-repair')
    }
    const result=await settle(f.query)
    assert.equal(result.status,'awaiting-approval',result.error);assert.ok(result.canDecide&&result.error)
    assert.equal((await f.read()).token,saved.token)
    assert.deepEqual((await f.read()).comments,saved.comments)
  }
  await writeFile(join(f.root,'a.js'),'// Newer source\n')
  const count=f.received.length
  await f.revise(saved)
  const stale=await settle(f.query)
  assert.match(stale.error,/working tree changed/i);assert.equal(stale.status,'awaiting-approval')
  assert.equal(f.received.length,count)
  assert.equal(await readFile(join(f.root,'a.js'),'utf8'),'// Newer source\n')
  assert.equal((await approve(f.query,stale,()=>false)).status,'discarded')
})
