import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

const run=promisify(execFile)
async function executeFixture(t,verifyRepair=false,loopScenario=false){
  const directory=await mkdtemp(join(tmpdir(),'dsh-native-review-')),root=join(directory,'project')
  t.after(()=>rm(directory,{recursive:true,force:true}))
  await mkdir(root)
  const options={cwd:root,env:{PATH:process.env.PATH,HOME:directory,DSH_HOME:join(directory,'dsh'),DSH_TELEMETRY_DISABLED:'1',npm_config_offline:'true'},timeout:90000,maxBuffer:4*1024*1024}
  await writeFile(join(root,'a.js'),'export function a() { return 1 }\n')
  if(loopScenario)await writeFile(join(root,'a.test.mjs'),"import test from 'node:test'; import assert from 'node:assert/strict'; import {a} from './a.js'; test('return contract',()=>assert.equal(a(),1))\n")
  await run('git',['init','-q'],options);await run('git',['add','.'],options)
  await run('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial'],options)
  await writeFile(join(root,'a.js'),'export function a() { return 2 }\n')
  const patch=join(directory,'fixture.yml')
  await writeFile(patch,JSON.stringify([{id:'session-title-llm',disabled:true},{insert:[{id:'review-native-fixture',name:join(import.meta.dirname,'review-native-fixture.mjs'),config:{root,directory,verifyRepair,loopScenario,binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map')}}]}]))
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

test('native Fixer applies proposals and verification reviewers reassess the actual repair in the execution tree',async t=>{
  const {result,execution,originalExecution,reReviewExecution,headers,parent,firstSessionId,secondSessionId,reReviewSnapshot,toolsByChild,final,source,error}=await executeFixture(t,true)
  assert.equal(error,undefined)
  const repair=final.repair
  assert.equal(repair.status,'completed',JSON.stringify(repair));assert.equal(repair.applied,true)
  assert.equal(source,'export function a() { return 1 }\n')
  assert.equal(repair.outcomes[0].status,'verified-fixed');assert.equal(repair.verifiers.length,3);assert.equal(repair.regression.openFindings,0)
  assert.equal(result.findings[0].state,'resolved')
  assert.equal(originalExecution.count,0);assert.notEqual(firstSessionId,parent);assert.notEqual(secondSessionId,firstSessionId);assert.notEqual(secondSessionId,parent)
  assert.equal(execution.count,6,JSON.stringify(execution.runs.map(run=>({name:run.name,status:run.status}))))
  assert.equal(reReviewExecution.count,repair.verifiers.length+repair.regression.plan.plannedCalls)
  assert.equal(repair.reReviewTask.cycleNumber,2);assert.equal(repair.reReviewTask.status,'completed');assert.equal(repair.regression.reviewSessionId,secondSessionId)
  assert.equal(reReviewSnapshot,repair.repairReviewId);assert.deepEqual(final.automation.cycles.map(cycle=>cycle.reviewSessionId),[firstSessionId,secondSessionId])
  assert.deepEqual(headers.map(header=>header.id),[firstSessionId,secondSessionId]);assert.ok(headers.every(header=>!header.isSeeded&&!header.parentSession))
  const fixer=execution.runs.find(run=>run.sessionId===repair.fixer.childSessionId)
  assert.equal(fixer.status,'completed');assert.ok(fixer.turns.some(turn=>turn.steps.some(step=>step.name==='graph_fix_edit')))
  assert.deepEqual(toolsByChild[fixer.sessionId].sort(),['graph_fix_context','graph_fix_create','graph_fix_edit','graph_fix_finish','graph_fix_read'])
  for(const verifier of repair.verifiers){const child=reReviewExecution.runs.find(run=>run.sessionId===verifier.childSessionId);assert.ok(child);assert.equal(child.status,'completed');assert.ok(child.turns.some(turn=>turn.steps.some(step=>step.name==='graph_review_report')))}
})


test('native review loops until previous confirmed findings and new regressions are verified fixed',async t=>{
  const {result,headers,cycleExecutions,priorRepair,priorValidation,lastValidation,validationSeen,final,source,parent,error}=await executeFixture(t,true,true)
  assert.equal(error,undefined,error)
  const repair=final.repair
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
  assert.equal(repair.rounds[0].fixerSessionId,cycles[0].reviewSessionId);assert.equal(repair.rounds[1].fixerSessionId,cycles[1].reviewSessionId)
  assert.equal(repair.rounds[0].reReviewTask.reviewSessionId,cycles[1].reviewSessionId);assert.equal(repair.rounds[1].reReviewTask.reviewSessionId,cycles[2].reviewSessionId)
  assert.ok(cycleExecutions[1].runs.some(run=>run.name.startsWith('fixer-')));assert.ok(cycleExecutions[2].runs.every(run=>!run.name.startsWith('fixer-')))
})
