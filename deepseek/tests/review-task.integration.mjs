import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile,spawn } from 'node:child_process'
import { mkdtemp,mkdir,readFile,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
const run=promisify(execFile)

for(const web of [false,true])test(`automatic task review creates a fresh native ${web?'web workspace':'headless'} session and reuses exact cached results`,async t=>{
  const directory=await mkdtemp(join(tmpdir(),'dsh-review-task-')),root=join(directory,'project');t.after(()=>rm(directory,{recursive:true,force:true}));await mkdir(root)
  const options={cwd:root,env:{PATH:process.env.PATH,HOME:directory,DSH_HOME:join(directory,'dsh'),DSH_TELEMETRY_DISABLED:'1',npm_config_offline:'true'},timeout:90000,maxBuffer:4*1024*1024}
  await writeFile(join(root,'a.js'),'export function a(){return 1}\n')
  await run('git',['init','-q'],options);await run('git',['add','.'],options);await run('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial'],options)
  const patch=join(directory,'fixture.yml')
  await writeFile(patch,JSON.stringify([{id:'session-title-llm',disabled:true},{insert:[{id:'review-task-fixture',name:join(import.meta.dirname,'review-task-fixture.mjs'),config:{root,directory,web,binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map')}}]}]))
  const resultPath=join(directory,'review-task-result.json')
  if(web){
    const profile=join(directory,'dsh','profiles','web');await mkdir(profile,{recursive:true});await writeFile(join(profile,'cordis.patch.yml'),await readFile(patch))
    const child=spawn('dsh',['web','--no-open','--port','0'],{cwd:root,env:options.env,stdio:['ignore','pipe','pipe']})
    let diagnostics='';for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{diagnostics=(diagnostics+data).slice(-6000)})
    try{
      const deadline=Date.now()+60000
      while(Date.now()<deadline){
        if(child.exitCode!==null)throw new Error('Web fixture exited: '+diagnostics.replace(/token=[^\s]+/g,'token=[redacted]'))
        try{JSON.parse(await readFile(resultPath,'utf8'));break}catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error}
        await sleep(100)
      }
    }finally{child.kill('SIGINT');await Promise.race([new Promise(resolve=>child.once('exit',resolve)),sleep(3000)]);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')}
  }else await run('dsh',['headless','--patch',patch,'--json','Original coding task'],options)
  const result=JSON.parse(await readFile(resultPath,'utf8'))
  assert.equal(result.error,undefined,result.error)
  const first=result.first.automation,second=result.second.automation
  assert.equal(result.settings.autoFix,false);assert.equal(result.linked.autoFix,false)
  assert.notEqual(first.reviewSessionId,result.parent);assert.equal(result.header.id,first.reviewSessionId);assert.ok(!result.header.isSeeded);assert.equal(result.header.parentSession,undefined)
  assert.equal(result.linked.id,result.snapshotId);assert.equal(result.linked.previousId,result.snapshotId);assert.equal(first.sourceSessionId,result.parent)
  assert.ok(first.plan.plannedCalls<first.plan.allRoleCalls);assert.equal(result.execution.count,first.plan.plannedCalls)
  assert.equal(result.originalTree.count,0)
  assert.notEqual(second.reviewSessionId,first.reviewSessionId);assert.equal(second.cacheHits,second.plan.plannedCalls);assert.equal(result.secondTree.count,0)
  assert.ok(second.dependencyHits>=1)
  assert.equal(first.cycleNumber,1);assert.equal(second.cycleNumber,2);assert.equal(result.linked.previousCycle,1);assert.equal(result.linked.previousReport,first.summary.reportId);assert.deepEqual(second.cycles.map(cycle=>cycle.reviewSessionId),[first.reviewSessionId,second.reviewSessionId])
  if(web)for(const id of [result.parent,first.reviewSessionId,second.reviewSessionId])assert.ok(result.workspaceSessions.includes(id),`Missing native workspace session ${id}`)
})
