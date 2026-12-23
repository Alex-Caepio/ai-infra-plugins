import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp,mkdir,readFile,rm,writeFile,symlink,realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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

function fixtureNative({stillPresent=false,oscillate=false,steadyChanges=false}) {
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
      for(let page=1;page;){const data=assignment.context(page,'context');issues.push(...data.records.filter(item=>item.type==='confirmed-finding'));page=data.nextPage}
      await assignment.read('a.js',0,'read');fixes++
      if(stillPresent&&fixes>1&&!oscillate&&!steadyChanges){
        assignment.finish({items:issues.map(issue=>({id:issue.id,status:'unresolved',reason:'No further applicable changes'})),summary:'Unable to fix'},'finish')
      }else{
        assignment.edit({path:'a.js',oldText:'return '+(steadyChanges?fixes+1:fixes===1?2:3),newText:'return '+(steadyChanges?fixes+2:stillPresent?(fixes===1?3:2):1),issueIds:issues.map(issue=>issue.id)},'edit')
        assignment.finish({items:issues.map(issue=>({id:issue.id,status:'addressed',reason:'Updated return'})),summary:'Proposed fix'},'finish')
      }
      return {...assignment.result(),changes:assignment.changes(),childSessionId}
    },
  }
}

for(const stillPresent of [false,true])test('automatic native repair '+(stillPresent?'does not resolve a failed verification':'applies and verifies a confirmed issue'),async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const binary=join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),state=join(directory,'state'),make=()=>createCodeReview({ctx:{get:()=>null},binary,nativeReview:fixtureNative({stillPresent}),runtimeTraces:{},directory:state})
  let service=make();t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  const response=await query('reviewers',{path:'a.js',roles:['logic','architecture'],autoFix:true})
  const repair=await query('repair-report')
  assert.equal(repair.applied,true,JSON.stringify(repair))
  assert.equal(repair.fixer.childSessionId,'fixer')
  assert.equal(repair.rounds.length,stillPresent?2:1)
  assert.equal(repair.pendingConfirmed,stillPresent?1:0);assert.equal(repair.verifiedConfirmed,stillPresent?0:1)
  if(stillPresent){assert.equal(repair.rounds[0].verified,0);assert.match(repair.error,/no applicable changes/i);assert.equal(repair.rounds[1].status,'needs-review')}
  else{assert.equal(repair.changes.length,1);assert.equal(repair.verifiers.length,3);assert.equal(repair.outcomes[0].status,'verified-fixed');assert.equal(repair.regression.openFindings,0)}
  assert.equal(await readFile(join(root,'a.js'),'utf8'),`export function a(){return ${stillPresent?3:1}}\n`)
  assert.equal(response.findings.find(finding=>finding.consensus?.status==='confirmed').state,stillPresent?'open':'resolved')
  assert.equal(repair.status,stillPresent?'needs-review':'completed',JSON.stringify(repair))
  const repairSnapshot=await service.handle(project,'session',{action:'restore',id:repair.rounds[0].repairReviewId},signal)
  assert.equal(repairSnapshot.repairSource.sourceReviewId,snapshot.id)
  await service.dispose();service=make();await service.handle(project,'session',{action:'restore',id:snapshot.id},signal)
  const restored=await query('repair-report');assert.equal(restored.pendingConfirmed,repair.pendingConfirmed);assert.deepEqual(restored.rounds,repair.rounds)
})

test('manual repair is opt-in and rejects a stale final report without touching newer edits',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const nativeReview=fixtureNative({});let fixerCalls=0
  const realFix=nativeReview.fix;nativeReview.fix=async args=>{fixerCalls++;return realFix(args)}
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview,runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await query('reviewers',{path:'a.js',roles:['logic','architecture']})
  assert.equal(fixerCalls,0);assert.equal((await query('repair-report')).status,'idle')
  const newer='// New user change\nexport function a(){return 2}\n'
  await writeFile(join(root,'a.js'),newer)
  await query('start-repair')
  for(let attempt=0;attempt<200;attempt++) {
    const record=await query('repair-report')
    if(record.status!=='running') {assert.equal(record.status,'error');assert.match(record.error,/working tree changed/i);break}
    await new Promise(resolve=>setTimeout(resolve,25))
  }
  assert.equal(fixerCalls,0);assert.equal(await readFile(join(root,'a.js'),'utf8'),newer)
})


test('the repair loop stops explicitly when a fixer returns to a previously reviewed workspace',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview:fixtureNative({stillPresent:true,oscillate:true}),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  await service.handle(project,'session',{action:'reviewers',id:snapshot.id,path:'a.js',roles:['logic','architecture'],autoFix:true},signal)
  const repair=await service.handle(project,'session',{action:'repair-report',id:snapshot.id},signal)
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
      assert.equal(issues.length,fixCalls===1?2:1)
      if(fixCalls===2)assert.ok(records.some(record=>record.currentSource&&record.type==='source-block'&&record.path==='b.js'&&record.code.includes('return 2')))
      await assignment.read(path,0,'read')
      assignment.edit({path,oldText:'return 2',newText:'return 1',issueIds:chosen.map(issue=>issue.id)},'edit')
      assignment.finish({items:issues.map(issue=>({id:issue.id,status:issue.finding.path===path?'addressed':'unresolved',reason:'Repair one affected file at a time.'})),summary:'Confirmed fix'},'finish')
      return {...assignment.result(),changes:assignment.changes(),childSessionId}
    }
  }
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview,runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const review=(path,autoFix)=>service.handle(project,'session',{action:'reviewers',id:snapshot.id,path,roles:['logic','architecture'],autoFix},signal)
  await review('a.js',false);await review('b.js',true)
  const repair=await service.handle(project,'session',{action:'repair-report',id:snapshot.id},signal)
  assert.equal(repair.status,'completed',JSON.stringify(repair));assert.equal(repair.pendingConfirmed,0);assert.equal(repair.verifiedConfirmed,2)
  assert.deepEqual(repair.rounds.map(round=>[round.attempted,round.verified,round.remaining]),[[2,1,1],[1,1,0]])
  assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 1}\n');assert.equal(await readFile(join(root,'b.js'),'utf8'),'export function b(){return 1}\n')
})


test('unique edits without a reduction in confirmed findings stop the loop with an explicit remaining backlog',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const service=createCodeReview({ctx:{get:()=>null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview:fixtureNative({stillPresent:true,steadyChanges:true}),runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  await service.handle(project,'session',{action:'reviewers',id:snapshot.id,path:'a.js',roles:['logic','architecture'],autoFix:true},signal)
  const repair=await service.handle(project,'session',{action:'repair-report',id:snapshot.id},signal)
  assert.equal(repair.status,'needs-review',JSON.stringify(repair));assert.equal(repair.pendingConfirmed,1);assert.equal(repair.rounds.length,3)
  assert.match(repair.error,/did not reduce the confirmed finding backlog/i);assert.equal(await readFile(join(root,'a.js'),'utf8'),'export function a(){return 5}\n')
})

test('a failed post-fix test reaches reviewers and prevents a clean final repair without confirmed regressions',async t=>{
  const {root,directory}=await repo(t),project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  await writeFile(join(root,'a.test.mjs'),'// Test fixture\n')
  execFileSync('git',['add','a.test.mjs'],{cwd:root});execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Track tests'],{cwd:root})
  let runs=0,reviewedFailure=false
  const shell={resolve:request=>request,async execute(request){assert.equal(request.command,'node --test');runs++;return {async result(){return {exitCode:1,stdout:{text:'Assertion failed'},stderr:{text:''}}}}}}
  const nativeReview=fixtureNative({}),run=nativeReview.run
  nativeReview.run=async args=>{if(args.evidence.repairValidation?.testStatus==='fail')reviewedFailure=true;return run(args)}
  const service=createCodeReview({ctx:{get:key=>key==='shell'?shell:null},binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),nativeReview,runtimeTraces:{},directory:join(directory,'state')})
  t.after(()=>service.dispose())
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  await service.handle(project,'session',{action:'reviewers',id:snapshot.id,path:'a.js',roles:['logic','architecture'],autoFix:true},signal)
  const repair=await service.handle(project,'session',{action:'repair-report',id:snapshot.id},signal)
  assert.equal(runs,1);assert.equal(reviewedFailure,true);assert.equal(repair.pendingConfirmed,0);assert.equal(repair.verifiedConfirmed,1)
  assert.equal(repair.rounds.length,1);assert.equal(repair.status,'needs-review');assert.equal(repair.validation.testStatus,'fail');assert.match(repair.error,/tests or evals failed/)
})
