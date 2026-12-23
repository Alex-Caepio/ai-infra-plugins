import assert from 'node:assert/strict'
import { execFile,spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createFixAssignment } from '../graph-ui/review-repair.mjs'

test('native Fixer binds one response per comment to the latest reviewed hunks',()=>{
  const path='helper.js',issueIds=['issue'],source='export const value = 1\n'
  function assignment(){
    const fix=createFixAssignment({baseline:{entries:new Map()},issues:[{id:'issue',finding:{path}}],allowedPaths:[path],
      signal:new AbortController().signal,records:[
        {type:'prior-fix',path,before:null,after:source},
        {type:'fix-comment',id:'first'},{type:'fix-comment',id:'second'},
      ]})
    fix.context(1)
    fix.create({path,source,issueIds})
    return fix
  }
  const report={items:[{id:'issue',status:'addressed',reason:'Proposed helper.'}]}
  assert.ok(assignment().finish(report).complete)
  const fix=assignment()
  fix.edit({path,oldText:'1',newText:'2',issueIds})
  const stale=fix.diff(1).records[0].id
  fix.edit({path,oldText:'2',newText:'3',issueIds})
  assert.throws(()=>fix.finish(report),/graph_fix_diff/)
  const current=fix.diff(1).records[0].id
  assert.notEqual(current,stale)
  const linked={commentId:'first',status:'partial',reason:'Updated the constant.',hunkIds:[current]}
  const pending={commentId:'second',status:'unresolved',reason:'Needs more context.',hunkIds:[]}
  const finish=(...responses)=>fix.finish({...report,responses})
  assert.throws(()=>finish(linked),/one response/)
  assert.throws(()=>finish(linked,linked),/commentId/)
  assert.throws(()=>finish(linked,{...pending,commentId:'invented'}),/commentId/)
  assert.throws(()=>finish({...linked,hunkIds:[stale]},pending),/hunkIds/)
  assert.throws(()=>finish({...linked,hunkIds:[current,current]},pending),/hunkIds/)
  assert.throws(()=>finish({...linked,hunkIds:[]},pending),/Cite/)
  assert.throws(()=>finish(linked,{...pending,hunkIds:[current]}),/unresolved/)
  assert.throws(()=>finish({...linked,reason:' '},pending),/reason/)
  assert.ok(finish(linked,pending).complete)
  assert.deepEqual(fix.result().responses,[linked,pending])
})

const run=promisify(execFile)
async function runWebFixture(options,patch,resultPath){
  const profile=join(options.env.DSH_HOME,'profiles','web')
  await mkdir(profile,{recursive:true})
  await writeFile(join(profile,'cordis.patch.yml'),await readFile(patch))
  const child=spawn('dsh',['web','--no-open','--port','0'],{cwd:options.cwd,env:options.env,stdio:'ignore'})
  const exit=once(child,'exit')
  try{
    const deadline=Date.now()+60000
    while(Date.now()<deadline){
      if(child.exitCode!==null)throw new Error('Native Web fixture exited before completing review.')
      try{return JSON.parse(await readFile(resultPath,'utf8'))}
      catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error}
      await sleep(100)
    }
    throw new Error('Native Web review timed out.')
  }finally{
    child.kill('SIGINT')
    await Promise.race([exit,sleep(3000,undefined,{ref:false})])
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')
  }
}
async function executeFixture(t,{verifyRepair=false,loopScenario=false,web=false,rejectSecond=false,reviseFirst=false}={}){
  const directory=await mkdtemp(join(tmpdir(),'dsh-native-review-')),root=join(directory,'project')
  t.after(()=>rm(directory,{recursive:true,force:true}))
  await mkdir(root)
  const options={cwd:root,env:{PATH:process.env.PATH,HOME:directory,DSH_HOME:join(directory,'dsh'),DSH_TELEMETRY_DISABLED:'1',npm_config_offline:'true'},timeout:90000,maxBuffer:4*1024*1024}
  const selective=verifyRepair&&!loopScenario
  await writeFile(join(root,'a.js'),'export function a() { return 1 }\n'+(selective?'export function b() { return 4 }\n':''))
  if(verifyRepair)await writeFile(join(root,'caller.js'),"import { a } from './a.js'\nexport function caller() { return a() }\n")
  if(loopScenario)await writeFile(join(root,'a.test.mjs'),"import test from 'node:test'; import assert from 'node:assert/strict'; import {a} from './a.js'; test('return contract',()=>assert.equal(a(),1))\n")
  await run('git',['init','-q'],options);await run('git',['add','.'],options)
  await run('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial'],options)
  await writeFile(join(root,'a.js'),'export function a() { return 2 }\n'+(selective?'export function b() { return 5 }\n':''))
  const patch=join(directory,'fixture.yml')
  await writeFile(patch,JSON.stringify([{id:'session-title-llm',disabled:true},{insert:[{id:'review-native-fixture',name:join(import.meta.dirname,'review-native-fixture.mjs'),config:{root,directory,verifyRepair,loopScenario,web,rejectSecond,reviseFirst,binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map')}}]}]))
  if(web)return runWebFixture(options,patch,join(directory,'review-result.json'))
  await run('dsh',['headless','--patch',patch,'--json','Native code review fixture'],options)
  return JSON.parse(await readFile(join(directory,'review-result.json'),'utf8'))
}
test('native reviewers report live, peer-review each other and reconcile duplicates in the execution tree',async t=>{
  const {result,execution,originalExecution,headers,parent,firstSessionId,reconciliation,toolsByChild,seenLive,final,error}=await executeFixture(t)
  assert.equal(error,undefined)
  assert.equal(result.outcomes.length,7)
  assert.ok(result.outcomes.every(item=>item.status==='completed'),JSON.stringify(result.outcomes))
  const children=new Set(result.outcomes.map(item=>item.childSessionId))
  assert.equal(children.size,7)
  assert.equal(result.findings.length,1,JSON.stringify(final.report))
  assert.equal(final.report.counts.candidates,7)
  assert.equal(final.report.counts.duplicates,5)
  assert.equal(final.report.counts.confirmed,1)
  assert.equal(final.report.counts.rejected,1)
  assert.equal(final.report.counts.conflicts,6)
  assert.equal(final.report.counts.resolvedConflicts,6)
  assert.equal(final.report.runs.length,8)
  assert.ok(final.report.runs.every(run=>run.status==='completed'),JSON.stringify(final.report.runs))
  assert.ok(final.report.assessments.every(vote=>vote.role!==final.report.candidates.find(finding=>finding.id===vote.findingId).role))
  assert.equal(seenLive.length,7)
  assert.ok(seenLive.every(item=>item.finding&&item.status==='running'),JSON.stringify(seenLive))
  assert.equal(execution.count,15)
  assert.notEqual(reconciliation.cycle.reviewSessionId,firstSessionId);assert.notEqual(reconciliation.cycle.reviewSessionId,parent);assert.equal(reconciliation.report.job.status,'completed')
  assert.equal(reconciliation.tree.count,8);assert.equal(reconciliation.report.automation.kind,'reconcile');assert.equal(reconciliation.report.automation.cycleNumber,2);assert.equal(reconciliation.priorReportId,final.report.id)
  assert.equal(originalExecution.count,0);assert.notEqual(firstSessionId,parent);assert.equal(headers[0].id,firstSessionId);assert.ok(!headers[0].isSeeded);assert.equal(headers[0].parentSession,undefined)
  const peers=new Set(final.report.runs.map(run=>run.childSessionId))
  for(const branch of execution.runs) {
    assert.ok(children.has(branch.sessionId)||peers.has(branch.sessionId))
    assert.equal(branch.origin,'review')
    assert.equal(branch.status,'completed')
    const peer=peers.has(branch.sessionId)
    assert.ok(branch.turns.some(turn=>turn.steps.some(step=>step.name===(peer?'graph_review_report':'graph_review_finding'))))
    assert.deepEqual(toolsByChild[branch.sessionId].sort(),peer?['graph_review_assessment','graph_review_context','graph_review_report']:['graph_review_context','graph_review_finding','graph_review_report'])
  }
})

function assertPreview({preview,issueIds},source,after,shared=false){
  assert.equal(preview.canDecide,true);assert.equal(preview.canReReview,false)
  assert.equal(preview.source,source);assert.equal(preview.changes,0);assert.equal(preview.validated,false)
  assert.deepEqual(preview.proposals.map(item=>item.issueId).toSorted(),issueIds.toSorted())
  for(const item of preview.proposals){
    const line=shared?1:issueIds.indexOf(item.issueId)+1
    assert.deepEqual(item.sharedWith,shared?issueIds.filter(id=>id!==item.issueId):[])
    assert.deepEqual(item.files,[{path:'a.js',status:'modified',rows:[
      {kind:'removed',oldLine:line,newLine:null,text:source.split('\n')[line-1]},
      {kind:'added',oldLine:null,newLine:line,text:after[line-1]},
    ]}])
  }
}

for(const {web,rejectSecond} of [{web:false},{web:true},{web:false,rejectSecond:true}])test(
  rejectSecond?'native Fixer previews independent edits in one file and verifies only the accepted issue':
    `manual fixes from ${web?'a completed Web review task':'headless Harness'} ignore autoFix and load dependencies into a fresh re-review task on demand`,async t=>{
  const {initial,pauses,fixScopes,workspaceSessions,dependencySeen,result,execution,originalExecution,reReviewExecution,headers,parent,firstSessionId,secondSessionId,reReviewSnapshot,toolsByChild,final,source,error}=await executeFixture(t,{verifyRepair:true,web,rejectSecond})
  assert.equal(error,undefined)
  const repair=final.repair
  assert.equal(initial.status,'idle');assert.equal(initial.cycles,1);assert.equal(initial.eligibleIds.length,2)
  assert.equal(initial.source,'export function a() { return 2 }\nexport function b() { return 5 }\n')
  const [pause]=pauses
  assertPreview(pause,initial.source,['export function a() { return 1 }','export function b() { return 4 }'])
  assert.equal(pause.status,'awaiting-review');assert.equal(pause.canReReview,true)
  assert.equal(pause.open,2);assert.equal(pause.verifiers,0);assert.equal(pause.cycles,1);assert.ok(!pause.reReviewTask)
  assert.equal(pause.reviewSessionId,secondSessionId);assert.equal(pause.patchId,reReviewSnapshot)
  const accepted=result.findings.find(finding=>finding.line===1).consensus.id,other=result.findings.find(finding=>finding.line===2).consensus.id
  const selected=rejectSecond?[accepted,other]:[accepted]
  assert.deepEqual(fixScopes,[{sessionId:repair.fixer.childSessionId,issueIds:selected}])
  assert.deepEqual(repair.decisions,selected.map(id=>({id,decision:id===accepted?'accept':'reject'})))
  assert.deepEqual(repair.targetIds,[accepted]);assert.deepEqual(repair.changes[0].issueIds,[accepted])
  assert.equal(repair.status,'needs-review',JSON.stringify(repair));assert.equal(repair.applied,true);assert.equal(repair.pendingConfirmed,1)
  assert.equal(source,'export function a() { return 1 }\nexport function b() { return 5 }\n')
  assert.equal(repair.outcomes.find(item=>item.id===accepted).status,'verified-fixed');assert.equal(repair.verifiers.length,3);assert.equal(repair.regression.openFindings,0)
  assert.equal(result.findings.find(finding=>finding.line===1).state,'resolved')
  assert.equal(result.findings.find(finding=>finding.line===2).state,'open')
  if(web){
    assert.ok(initial.ended)
    for(const id of [parent,firstSessionId,secondSessionId])assert.ok(workspaceSessions.includes(id))
  }
  assert.equal(originalExecution.count,web?0:1);assert.notEqual(firstSessionId,parent);assert.notEqual(secondSessionId,firstSessionId);assert.notEqual(secondSessionId,parent)
  assert.equal(execution.count,web?6:5,JSON.stringify(execution.runs.map(run=>({name:run.name,status:run.status}))))
  assert.equal(reReviewExecution.count,repair.verifiers.length+repair.regression.plan.plannedCalls)
  for(const child of reReviewExecution.runs)assert.ok(dependencySeen.includes(child.sessionId),'Missing caller.js in '+child.name)
  assert.equal(repair.reReviewTask.cycleNumber,2);assert.equal(repair.reReviewTask.status,'completed');assert.equal(repair.regression.reviewSessionId,secondSessionId)
  assert.equal(reReviewSnapshot,repair.repairReviewId);assert.deepEqual(final.automation.cycles.map(cycle=>cycle.reviewSessionId),[firstSessionId,secondSessionId])
  assert.deepEqual(headers.map(header=>header.id),[firstSessionId,secondSessionId]);assert.ok(headers.every(header=>!header.isSeeded&&!header.parentSession))
  const fixer=(web?execution:originalExecution).runs.find(run=>run.sessionId===repair.fixer.childSessionId)
  assert.equal(fixer.status,'completed');assert.ok(fixer.turns.some(turn=>turn.steps.some(step=>step.name==='graph_fix_edit')))
  assert.deepEqual(toolsByChild[fixer.sessionId].sort(),['graph_fix_context','graph_fix_create','graph_fix_diff','graph_fix_edit','graph_fix_finish','graph_fix_read'])
  for(const verifier of repair.verifiers){const child=reReviewExecution.runs.find(run=>run.sessionId===verifier.childSessionId);assert.ok(child);assert.equal(child.status,'completed');assert.ok(child.turns.some(turn=>turn.steps.some(step=>step.name==='graph_review_report')))}
})


test('Web sends a line comment to a fresh native Fixer and preserves the other same-file approval',async t=>{
  const {initial,pauses,fixScopes,execution,final,source,error}=await executeFixture(t,{web:true,verifyRepair:true,reviseFirst:true})
  assert.equal(error,undefined,error)
  const [pause]=pauses,[first,second]=pause.issueIds
  assert.equal(pause.issueIds.length,2)
  assertPreview(pause,initial.source,['export function a() { return 1 }','export function b() { return 4 }'])
  const {revision}=pause
  assert.equal(revision.status,'awaiting-approval')
  assert.equal(revision.validated,false)
  assert.equal(revision.source,initial.source)
  assert.equal(revision.version,2)
  assert.equal(revision.commentChangedToken,true)
  assert.equal(revision.revisionChangedToken,true)
  assert.deepEqual(revision.comments,[])
  assert.equal(revision.history.length,1)
  assert.equal(revision.history[0].version,1)
  const comment={path:'a.js',side:'after',line:1,body:'Add a semicolon after the restored return value.'}
  assert.deepEqual(revision.history[0].comments.map(({path,side,line,body})=>({path,side,line,body})),[comment])
  assert.deepEqual(revision.rows,[
    {kind:'removed',oldLine:1,newLine:null,text:'export function a() { return 2 }'},
    {kind:'added',oldLine:null,newLine:1,text:'export function a() { return 1; }'},
  ])
  assert.deepEqual(fixScopes.map(scope=>scope.issueIds),[[first,second],[first]])
  const [original,revisionScope]=fixScopes
  assert.notEqual(revisionScope.sessionId,original.sessionId)
  for(const scope of fixScopes){
    const child=execution.runs.find(run=>run.sessionId===scope.sessionId)
    assert.equal(child?.status,'completed')
    assert.ok(child.turns.some(turn=>turn.steps.some(step=>step.name==='graph_fix_edit')))
  }
  assert.equal(revisionScope.captured,initial.source)
  const commentId=revision.history[0].comments[0].id,code='export function a() { return 1 }'
  assert.deepEqual(revisionScope.comments,[{...comment,id:commentId,issueId:first,code}])
  assert.deepEqual(revisionScope.prior,[{issueId:first,version:1,path:'a.js',before:initial.source,after:initial.source.replace('return 2','return 1')}])
  const revisionRun=execution.runs.find(run=>run.sessionId===revisionScope.sessionId)
  assert.ok(revisionRun.turns.some(turn=>turn.steps.some(step=>step.name==='graph_fix_diff')))
  assert.equal(revisionScope.hunks.length,1)
  const {id:hunkId,path}=revisionScope.hunks[0]
  assert.ok(hunkId);assert.equal(path,'a.js')
  const {comparison}=revision
  assert.deepEqual(comparison.versions,[1,2])
  assert.deepEqual(comparison.history[0].responses,revision.history[0].responses)
  assert.equal(comparison.history[0].responses.length,1)
  const response=comparison.history[0].responses[0]
  assert.equal(response.commentId,commentId);assert.equal(response.status,'addressed')
  assert.equal(response.reason,'Added the requested semicolon.');assert.equal(response.code,code)
  assert.deepEqual(response.hunkIds,[hunkId])
  assert.equal(comparison.files.length,1)
  assert.equal(comparison.files[0].path,path)
  assert.deepEqual(comparison.files[0].diff.rows.filter(row=>row.kind!=='context').map(row=>[row.kind,row.text,row.hunkId]),[
    ['removed',code,hunkId],['added','export function a() { return 1; }',hunkId],
  ])
  assert.equal(final.repair.rounds.length,1)
  assert.equal(final.repair.verifiedConfirmed,2)
  assert.deepEqual(final.repair.targetIds,[first,second])
  assert.equal(source,'export function a() { return 1; }\nexport function b() { return 4 }\n')
})

test('each manual fix runs validation and waits for a new re-review task even with failures and new confirmed regressions',async t=>{
  const {pauses,fixScopes,result,headers,cycleExecutions,priorRepair,priorValidation,lastValidation,validationSeen,final,source,parent,error}=await executeFixture(t,{verifyRepair:true,loopScenario:true})
  assert.equal(error,undefined,error)
  const repair=final.repair
  assert.deepEqual(pauses.map(pause=>pause.validation),['fail','pass'])
  assert.deepEqual(pauses.map(pause=>pause.cycles),[1,2])
  assert.deepEqual(pauses.map(pause=>pause.issueIds.length),[1,2])
  assertPreview(pauses[0],'export function a() { return 2 }\n',['export function a() { return 3 }'])
  assertPreview(pauses[1],'export function a() { return 3 }\n',['export function a() { return 1 }'],true)
  assert.ok(pauses.every(pause=>pause.canReReview&&pause.status==='awaiting-review'&&!pause.reReviewTask&&!pause.verifiers))
  assert.deepEqual(fixScopes.map(scope=>scope.issueIds.toSorted()),pauses.map(pause=>pause.issueIds.toSorted()))
  assert.equal(repair.status,'completed',JSON.stringify(repair));assert.equal(repair.pendingConfirmed,0);assert.equal(repair.verifiedConfirmed,2)
  assert.equal(repair.rounds.length,2);assert.equal(repair.rounds[0].verified,0);assert.equal(repair.rounds[0].newConfirmed,1);assert.equal(repair.rounds[0].remaining,2);assert.equal(repair.rounds[1].verified,2)
  assert.equal(priorValidation.tests[0].runner,'node');assert.equal(priorValidation.testStatus,'fail',JSON.stringify(priorValidation));assert.equal(lastValidation.testStatus,'pass',JSON.stringify(lastValidation))
  assert.ok(priorValidation.evals.every(check=>check.status==='pass'));assert.ok(lastValidation.evals.every(check=>check.status==='pass'))
  assert.ok(validationSeen.some(item=>item.status==='fail'&&item.type==='repair-validation'));assert.ok(validationSeen.some(item=>item.status==='fail'&&item.type==='review-metadata'));assert.ok(validationSeen.some(item=>item.status==='pass'&&item.type==='repair-validation'));assert.ok(validationSeen.some(item=>item.status==='pass'&&item.type==='review-metadata'))
  assert.equal(source,'export function a() { return 1 }\n')
  assert.ok(result.findings.every(finding=>finding.state==='resolved'));assert.ok(priorRepair.findings.every(finding=>finding.state==='resolved'))
  const cycles=final.automation.cycles
  assert.deepEqual(cycles.map(cycle=>cycle.cycleNumber),[1,2,3]);assert.equal(new Set(cycles.map(cycle=>cycle.reviewSessionId)).size,3)
  assert.ok(headers.every(header=>!header.isSeeded&&!header.parentSession&&header.id!==parent))
  assert.ok(repair.rounds.every(round=>round.fixerSessionId===parent))
  assert.equal(repair.rounds[0].reReviewTask.reviewSessionId,cycles[1].reviewSessionId);assert.equal(repair.rounds[1].reReviewTask.reviewSessionId,cycles[2].reviewSessionId)
  assert.ok(cycleExecutions.every(cycle=>cycle.runs.every(run=>!run.name.startsWith('fixer-'))))
})
