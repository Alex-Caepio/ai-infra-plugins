import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

const run=promisify(execFile)
test('native reviewers report live, peer-review each other and reconcile duplicates in the execution tree',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'dsh-native-review-')),root=join(directory,'project')
  t.after(()=>rm(directory,{recursive:true,force:true}))
  await mkdir(root)
  const options={cwd:root,env:{PATH:process.env.PATH,HOME:directory,DSH_HOME:join(directory,'dsh'),DSH_TELEMETRY_DISABLED:'1',npm_config_offline:'true'},timeout:90000,maxBuffer:4*1024*1024}
  await writeFile(join(root,'a.js'),'export function a() { return 1 }\n')
  await run('git',['init','-q'],options);await run('git',['add','.'],options)
  await run('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial'],options)
  await writeFile(join(root,'a.js'),'export function a() { return 2 }\n')
  const patch=join(directory,'fixture.yml')
  await writeFile(patch,JSON.stringify([{id:'session-title-llm',disabled:true},{insert:[{id:'review-native-fixture',name:join(import.meta.dirname,'review-native-fixture.mjs'),config:{root,directory,binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map')}}]}]))
  await run('dsh',['headless','--patch',patch,'--json','Native code review fixture'],options)
  const {result,execution,toolsByChild,seenLive,final,error}=JSON.parse(await readFile(join(directory,'review-result.json'),'utf8'))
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
