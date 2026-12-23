import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext } from '../context.mjs'
import { createCodexEvents, safeHook } from '../events.mjs'
import { installNative } from '../native.mjs'
import { createCodeReview } from '../../deepseek/graph-ui/review-host.mjs'
import { createReviewTaskManager } from '../../deepseek/graph-ui/review-task.mjs'
import { reviewLaunch } from '../../deepseek/graph-ui/review-mode.js'

// Keep the real event log, snapshots, task manager and cache. Stub only
// the external Codex process and the model's independent review verdict.
async function appServer() {
  const {createInterface}=await import('node:readline')
  const {readFileSync}=await import('node:fs')
  const send=message=>console.log(JSON.stringify(message))
  createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    if (id===undefined) return
    const {turnId,prompt,model}=JSON.parse(readFileSync(process.env.REVIEW_INPUT,'utf8'))
    const respond=result=>send({id,result})
    if(method==='thread/read')return respond({thread:{id:params.threadId,cwd:process.cwd()}})
    if(method==='thread/turns/list'){
      const turn=(id,text)=>({id,items:[{type:'userMessage',content:[{type:'text',text}]}]})
      return respond({data:[turn('later','Unrelated task'),turn(turnId,prompt)]})
    }
    if(method==='thread/start')return respond({
      thread:{id:crypto.randomUUID(),cwd:process.cwd(),ephemeral:params.ephemeral},
      model,modelProvider:'test',approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false},
      isolatedDynamicTools:params.isolatedDynamicTools,
    })
    if(method==='turn/start'){
      const turn={id:crypto.randomUUID(),status:'completed'}
      respond({turn})
      if(params.input[0].text.startsWith('Graph Map has finished.'))
        send({method:'item/completed',params:{threadId:params.threadId,turnId:turn.id,item:{type:'agentMessage',text:'Summary ready'}}})
      return send({method:'turn/completed',params:{threadId:params.threadId,turn}})
    }
    respond({})
  })
}

async function fixture(t,{finding}={}) {
  const dir=await mkdtemp(join(tmpdir(),'codex-review-input-')),root=join(dir,'project')
  await mkdir(root)
  const file=join(root,'calc.js'),input=join(dir,'input.json')
  const before='function round(x) { return x }\n'
  await writeFile(file,before)
  const git=(...args)=>execFileSync('git',args,{cwd:root})
  git('init','-q');git('add','.')
  git('-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','Initial')
  const events=createCodexEvents({root,stateDirectory:join(dir,'state')})
  const {ctx,emit,close}=createContext(root,events)
  const native=installNative(ctx,{root,events,emit,command:process.execPath,env:{REVIEW_INPUT:input},
    args:['--input-type=module','-e','await ('+appServer.toString()+')()']})
  const calls=[],reports=new Map()
  const reviewTasks=createReviewTaskManager(ctx)
  ctx.on('session/event',(session,event)=>{
    if(event.type==='assistant/message'&&reviewTasks.isTask(session))
      reports.set(session.id,ctx.get('aiInfraReviewTaskBroker').report(session.id))
  })
  const project={root,id:'abcdef1234567890'}
  const service=createCodeReview({ctx,reviewTasks,directory:join(dir,'review'),
    binary:join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map'),
    nativeReview:{async run({evidence,role,onFinding}){
      if(finding&&!calls.length)assert.ok(onFinding(finding).accepted)
      calls.push({requirements:evidence.requirements,role})
      return {complete:true,childSessionId:randomUUID()}
    }}})
  t.after(async()=>{await service.dispose();await native.close();await close();events.close();await rm(dir,{recursive:true,force:true})})
  const signal=AbortSignal.timeout(60000)
  async function cycle(prompt,model,storedText=prompt){
    calls.length=0
    const id=randomUUID(),turnId=randomUUID()
    await writeFile(input,JSON.stringify({turnId,prompt:storedText,model}))
    const hook=hook_event_name=>events.record(safeHook({cwd:root,session_id:id,turn_id:turnId,hook_event_name,prompt},root))
    await hook('UserPromptSubmit')
    const call=body=>service.handle(project,id,body,signal)
    await call({action:'settings',capture:true,models:true,limit:1})
    await writeFile(file,before)
    await service.beginTask(project,id,1,signal)
    await writeFile(file,'function round(x) { return Math.round(x) }\n')
    await service.checkpointTask(project,id,1,signal)
    await hook('Stop')
    const [turn]=(await events.sessionQuery.observeSession(id)).projections.values.turnOutline
    const task={session_id:id,turn_seq:turn.seq,turn_number:turn.turn,prompt:turn.prompt,status:'completed'}
    await service.finishTask(project,task,{steps:[],evals:[],scenarios:[]},signal)
    const [snapshot]=(await call({action:'history'})).history
    let review
    do {
      signal.throwIfAborted()
      await new Promise(resolve=>setTimeout(resolve,10))
      review=await call({action:'restore',id:snapshot.id})
    } while(review.automation?.activeCycle)
    assert.ok(!JSON.stringify([review.task,events.sessions(),await events.sessionQuery.listEvents(id)]).includes(prompt))
    return {calls:[...calls],result:review.automation}
  }
  return {cycle,service,project,signal,events,file,input,calls,reports,git}
}

test('one-click review on a clean checkout runs the last commit in its own Codex chat',async t=>{
  const {service,project,signal,events,file,input,calls,git}=await fixture(t)
  const id=randomUUID()
  events.ensureSession(id)
  await writeFile(input,JSON.stringify({model:'model-a'}))
  const call=body=>service.handle(project,id,body,signal)
  const compare={action:'open',base:'HEAD',head:'work'}
  const quick={...compare,lastCommitIfClean:true}
  const rev=ref=>git('rev-parse',ref).toString().trim()
  const initial=rev('HEAD')
  await writeFile(file,'function round(x) { return Math.round(x) }\n')
  git('-c','user.name=Test','-c','user.email=test@example.com','commit','-qam','Round values')
  const latest=rev('HEAD')
  assert.equal((await call(compare)).files.length,0)
  assert.equal((await call({...quick,base:latest})).files.length,0)
  const snapshot=await call(quick)
  assert.equal(snapshot.base,initial)
  assert.equal(snapshot.head,latest)
  assert.deepEqual(snapshot.files.map(file=>file.path),['calc.js'])
  assert.equal(snapshot.id,(await call({action:'open',base:'HEAD^',head:'HEAD'})).id)
  assert.equal(calls.length,0)
  const created=await call(reviewLaunch(snapshot).request)
  assert.notEqual(created.reviewSessionId,id)
  assert.equal(events.session(created.reviewSessionId).threadId,created.reviewSessionId)
  await t.waitFor(async()=>{
    const linked=await service.handle(project,created.reviewSessionId,{action:'linked-review'},signal)
    assert.equal(linked.id,snapshot.id)
    assert.equal(linked.automation.status,'completed')
  },{timeout:10000})
  assert.ok(calls.length>0)
})

test('one-click review never falls back past an empty commit or over local changes',async t=>{
  const {service,project,signal,events,file,calls,git}=await fixture(t)
  const id=randomUUID()
  events.ensureSession(id)
  const quick=()=>service.handle(project,id,{action:'open',base:'HEAD',head:'work',lastCommitIfClean:true},signal)
  await assert.rejects(quick(),/first parent/)
  git('-c','user.name=Test','-c','user.email=test@example.com','commit','--allow-empty','-qm','Empty')
  const empty=await quick()
  assert.equal(empty.head,git('rev-parse','HEAD').toString().trim())
  assert.equal(reviewLaunch(empty).request,undefined)
  await writeFile(file,'function round(x) { return Math.floor(x) }\n')
  git('add','calc.js')
  await writeFile(join(project.root,'extra.js'),'export const extra = 1\n')
  const dirty=await quick()
  assert.equal(dirty.head,'work')
  assert.deepEqual(dirty.files.map(file=>file.path).sort(),['calc.js','extra.js'])
  assert.equal(calls.length,0)
})

test('Start AI review creates a new Codex task for the displayed Git snapshot with automatic review off',async t=>{
  const {service,project,signal,events,file,input,calls}=await fixture(t)
  const id=randomUUID()
  events.ensureSession(id)
  await writeFile(input,JSON.stringify({model:'model-a'}))
  const call=body=>service.handle(project,id,body,signal)
  const clean=await call({action:'open',base:'HEAD',head:'work'})
  assert.equal(reviewLaunch(clean).request,undefined)
  await writeFile(file,'function round(x) { return Math.round(x) }\n')
  const snapshot=await call({action:'open',base:'HEAD',head:'work'})
  assert.equal(snapshot.automatic.models,false)
  assert.equal(calls.length,0)
  const created=await call(reviewLaunch(snapshot).request)
  assert.ok(created.reviewSessionId)
  assert.equal(events.session(created.reviewSessionId).threadId,created.reviewSessionId)
  assert.notEqual(created.reviewSessionId,id)
  let linked
  do {
    signal.throwIfAborted()
    await new Promise(resolve=>setTimeout(resolve,10))
    linked=await service.handle(project,created.reviewSessionId,{action:'linked-review'},signal)
  } while(linked.automation.activeCycle)
  assert.equal(linked.id,snapshot.id)
  assert.equal(linked.automation.status,'completed')
  assert.ok(calls.length>0)
})

test('the review chat receives scoped findings and coverage without copying diff bodies into the task log',async t=>{
  const finding={line:1,side:'after',severity:'medium',title:'Rounding behavior',explanation:'Verify half values.'}
  const {cycle,reports,events}=await fixture(t,{finding})
  const {result}=await cycle('Round up','model-a')
  await t.waitFor(()=>assert.ok(reports.has(result.reviewSessionId)),{timeout:3000})
  const report=reports.get(result.reviewSessionId)
  assert.equal(report.reviewId,result.reviewId)
  assert.equal(report.coverage.reviewedFiles,1)
  assert.deepEqual(report.findings,[{...finding,path:'calc.js',status:'unverified'}])
  assert.doesNotMatch(JSON.stringify(report),/Math\.round/)
  assert.doesNotMatch(JSON.stringify([result.summary,await events.sessionQuery.listEvents(result.reviewSessionId)]),/Rounding behavior/)
})

test('automatic Codex review loads only the matching requirement and caches by actual model and requirement',async t=>{
  const {cycle}=await fixture(t)
  const up='Round half up',down='Round half down'
  const first=await cycle(up,'model-a')
  assert.ok(first.calls.some(call=>call.role==='requirements'))
  assert.ok(first.calls.every(call=>call.requirements===up),JSON.stringify(first.calls))
  assert.equal((await cycle(up,'model-a')).calls.length,0)
  const changed=await cycle(down,'model-a')
  assert.ok(changed.calls.length>0&&changed.calls.every(call=>call.requirements===down))
  assert.ok((await cycle(down,'model-b')).calls.length>0)
  for(let i=0;i<2;i++)assert.ok((await cycle(down,undefined)).calls.length>0)
})

test('mismatched Codex history cannot supply a different requirement or a clean cached verdict',async t=>{
  const {cycle}=await fixture(t)
  const {calls,result}=await cycle('Round up','model-a','Round down')
  assert.ok(calls.length>0&&calls.every(call=>!call.requirements))
  assert.equal(result.status,'partial')
  assert.match(result.error,/requirements/i)
})
