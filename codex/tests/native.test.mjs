import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { createAppServer } from '../app-server.mjs'
import { createContext } from '../context.mjs'
import { createCodexEvents } from '../events.mjs'
import { installNative } from '../native.mjs'
import { explainWithModel } from '../../deepseek/graph-ui/explanation.mjs'
import { createNativeReviewers } from '../../deepseek/graph-ui/review-native.mjs'
import { createReviewTaskManager, reviewTaskPreset } from '../../deepseek/graph-ui/review-task.mjs'

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex native '))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const home = join(dir,'home'), root = join(dir,'project')
  await mkdir(home)
  await mkdir(root)
  return {root, env:{HOME:home, CODEX_HOME:home, PATH:process.env.PATH}}
}

test('Codex CLI accepts isolated dynamic tools and read-only persistent threads without a model turn', async t => {
  const options = await scratch(t)
  if (spawnSync('codex',['--version'],{env:options.env}).error?.code === 'ENOENT') return t.skip('Codex CLI unavailable')
  const client = createAppServer(options)
  t.after(() => client.close())
  for (const isolated of [true,false]) {
    const thread = await client.start({isolated, instructions:'Review the assigned source.',
      tools:[{name:'graph_review_context',description:'Read the assigned page.',parameters:{type:'object',properties:{},required:[],additionalProperties:false}}]})
    assert.equal(thread.ephemeral,isolated)
    assert.equal(thread.cwd,options.root)
    assert.ok(thread.id)
  }
})

// Drive the actual line protocol, including interleaved calls from parallel
// threads. No model connection or saved Codex profile is used.
async function scriptedServer() {
  const {createInterface} = await import('node:readline')
  const {randomUUID} = await import('node:crypto')
  const {default:assert} = await import('node:assert/strict')
  const {writeFileSync,readFileSync,existsSync} = await import('node:fs')
  const threads = new Map(), pending = new Map(), submitted = new Map(), names = new Map()
  const mode = process.env.TEST_REVIEW_MODE
  const saved = id => process.env.HOME+'/'+id+'.json'
  assert.equal(process.env.AI_INFRA_INTERNAL_CODEX,'1')
  const send = message => console.log(JSON.stringify(message))
  createInterface({input:process.stdin}).on('line',async line=>{
    const {id,method,params,result,error} = JSON.parse(line)
    const respond = result => send({id,result})
    if (!method) return pending.get(id)({result,error})
    if (method === 'initialized') return
    if (method === 'project/list') return respond({data:[{id:'unrelated-cli-project',roots:[{path:process.cwd()}]}]})
    if (method === 'thread/name/set') {
      names.set(params.threadId,params.name)
      return respond({})
    }
    if (method === 'thread/read') {
      if (params.threadId===process.env.TEST_REVIEW_SOURCE) {
        assert.equal(params.includeTurns,false)
        if (mode==='missing') return send({id,error:{code:-32602,message:'Thread not found'}})
        return respond({thread:{id:params.threadId,cwd:mode==='foreign'?process.env.HOME:process.cwd(),
          projectId:mode==='desktop'?null:'assigned'}})
      }
      return respond({thread:{id:params.threadId,cwd:params.threadId.startsWith('00000000-')?process.env.HOME:process.cwd()}})
    }
    if (method === 'thread/turns/list') {
      if(existsSync(saved(params.threadId)))return respond({data:JSON.parse(readFileSync(saved(params.threadId))).turns})
      if(submitted.has(params.threadId))return respond({data:submitted.get(params.threadId)})
      if (params.cursor) return respond({data:[{id:'history2',status:'completed',startedAt:21,completedAt:22,items:[
        {id:'call',type:'commandExecution',command:'echo private data',exitCode:0},{id:'agent',type:'agentMessage',text:'saved answer'}]}]})
      return respond({data:[{id:'history1',status:'completed',startedAt:10,completedAt:20,items:[
        {id:'user',type:'userMessage',content:[{type:'text',text:'saved question'}]}]}],nextCursor:'next'})
    }
    if (method === 'thread/start') {
      assert.equal(params.cwd,process.cwd())
      assert.equal(params.sandbox,'read-only')
      assert.equal(params.approvalPolicy,'never')
      assert.deepEqual(params.environments,[])
      assert.equal(params.isolatedDynamicTools,params.ephemeral)
      const thread = {id:randomUUID(),ephemeral:params.ephemeral,cwd:params.cwd}
      threads.set(thread.id,params.dynamicTools.map(tool=>tool.name))
      if (threads.get(thread.id).includes('graph_review_task_report')) {
        assert.equal(thread.ephemeral,false)
        assert.equal(params.projectId,mode==='assigned'?'assigned':undefined)
      } else assert.equal(params.projectId,undefined)
      return respond({thread,approvalPolicy:'never',isolatedDynamicTools:params.isolatedDynamicTools,
        sandbox:{type:'readOnly',networkAccess:false}})
    }
    if (method !== 'turn/start') return respond({})
    const threadId = params.threadId,turnId = randomUUID()
    if (mode === 'denied') return send({id,error:{code:-1,message:'Turn admission failed'}})
    const tools = threads.get(threadId)
    const input = params.input[0].text
    if(!submitted.has(threadId))submitted.set(threadId,[])
    submitted.get(threadId).push({id:turnId,status:'completed',startedAt:21,completedAt:22,items:[
      {type:'userMessage',content:params.input},{type:'agentMessage',text:'Answer to '+input}]})
    if (tools.includes('graph_review_task_report'))
      writeFileSync(saved(threadId),JSON.stringify({name:names.get(threadId),turns:submitted.get(threadId)}))
    respond({turn:{id:turnId}})
    if (input === 'wait') return
    if (input === 'disconnect' || mode === 'disconnect') process.exit(1)
    async function call(tool,args={},turn=turnId) {
      const id = randomUUID()
      const reply = new Promise(resolve=>pending.set(id,resolve))
      send({id,method:'item/tool/call',params:{threadId,turnId:turn,callId:id,tool,arguments:args}})
      const {result,error} = await reply
      pending.delete(id)
      if (turn !== turnId) return assert.equal(result.success,false)
      if (tool === 'out_of_scope') return assert.equal(error.code,-32601)
      assert.ok(result.success,result.contentItems[0].text)
      return JSON.parse(result.contentItems[0].text)
    }
    let text = 'Answer to ' + input
    if (tools.includes('graph_review_context')) {
      const peer = tools.includes('graph_review_assessment')
      assert.equal(tools.includes('graph_review_finding'),!peer)
      await call('out_of_scope')
      await call('graph_review_context',{},'other-turn')
      const context = await call('graph_review_context')
      if (peer) await call('graph_review_assessment',{assessment:JSON.stringify({findingId:'f1'})})
      else await call('graph_review_finding',{finding:JSON.stringify({title:context.path})})
      const report = await call('graph_review_report',{page:context.page,report:JSON.stringify({
        observations:['Source checked'],[peer?'assessments':'findings']:[]})})
      assert.equal(report.complete,true)
    } else if (tools.includes('graph_fix_finish')) {
      assert.equal(tools.length,6)
      const {path} = await call('graph_fix_context',{page:1})
      await call('graph_fix_read',{path})
      await call('graph_fix_edit',{path,oldText:'before',newText:'after',issueIds:['f1']})
      await call('graph_fix_finish',{report:JSON.stringify({summary:'Proposal ready'})})
    } else if (tools.includes('graph_review_task_report')) {
      assert.equal(tools.length,1)
      if (mode === 'skip-tool') {
        text = submitted.get(threadId).length === 1 ? 'Waiting for review' : 'Summary of '+JSON.parse(input.split('\n').at(-1)).reviewId
      } else text = 'Reviewed ' + (await call('graph_review_task_report')).reviewId
    }
    send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',phase:'final_answer',text}}})
    send({method:'thread/tokenUsage/updated',params:{threadId,turnId,tokenUsage:{last:{inputTokens:123,outputTokens:20}}}})
    send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
  })
}

async function setup(t,mode) {
  const {root,env} = await scratch(t)
  if (mode) env.TEST_REVIEW_MODE=mode
  if (['desktop','assigned','missing','foreign'].includes(mode)) env.TEST_REVIEW_SOURCE=randomUUID()
  const events = createCodexEvents({root,stateDirectory:join(env.HOME,'state')})
  const {ctx,emit,close} = createContext(root,events)
  const emitted = []
  ctx.logger.warn = () => {}
  for (const name of ['subagent/start','subagent/end']) ctx.on(name,event=>emitted.push([name,event]))
  const options = {root,events,emit,env,command:process.execPath,args:['--input-type=module','-e','await ('+scriptedServer.toString()+')()']}
  const native = installNative(ctx,options)
  const reviewers = createNativeReviewers(ctx), tasks = createReviewTaskManager(ctx)
  t.after(async()=>{await reviewers.dispose();await tasks.dispose();await native.close();await close();events.close()})
  events.ensureSession('source',{threadId:env.TEST_REVIEW_SOURCE})
  return {root,env,events,emitted,ctx,native,reviewers,tasks,signal:AbortSignal.timeout(10000)}
}
async function finished(native,id) {
  for (let i=0;i<200;i++) {
    const chat = native.chat(id)
    if (chat.status !== 'running') return chat
    await sleep(10)
  }
  assert.fail('Codex turn did not finish')
}

test('a project chat has its own native ID, title and first turn while reviewers are still working',async t=>{
  const {root,env,events,native,tasks,signal}=await setup(t)
  const record={reviewId:randomUUID(),sourceSessionId:'source',sourceTurnSeq:0}
  const started=Promise.withResolvers(), release=Promise.withResolvers()
  try {
    const scheduled=await tasks.schedule({project:{root},record,signal,update(){},
      async execute(){started.resolve();await release.promise;return {status:'completed'}}})
    await started.promise
    const id=scheduled.sessionId
    assert.equal(id,events.session(id).threadId)
    assert.equal(id,record.reviewSessionId)
    const saved=JSON.parse(await readFile(join(env.HOME,id+'.json'),'utf8'))
    assert.match(saved.name,/^Code Review #1/)
    assert.match(saved.turns[0].items[0].content[0].text,/Code Review/)
    assert.equal(native.chat(id).status,'running')
    assert.equal(native.chat(id).messages.length,1)
    assert.equal(events.session('source').turn,0)
    release.resolve()
    assert.equal((await scheduled.completion).status,'completed')
    assert.equal((await finished(native,id)).messages.at(-1).text,'Reviewed '+record.reviewId)
  } finally {release.resolve()}
})

for (const mode of ['desktop','assigned','missing','foreign']) test('review only takes project membership from a matching source thread ('+mode+')',async t=>{
  const {root,native,tasks,signal}=await setup(t,mode)
  const record={reviewId:randomUUID(),sourceSessionId:'source',sourceTurnSeq:0}
  const {sessionId,completion}=await tasks.schedule({project:{root},record,signal,update(){},
    async execute(){return {status:'completed'}}})
  assert.equal((await completion).status,'completed')
  assert.equal((await finished(native,sessionId)).status,'completed')
})

test('a failed first turn is reported before starting any reviewers',async t=>{
  const {root,tasks,signal}=await setup(t,'denied')
  const record={reviewId:randomUUID(),sourceSessionId:'source',sourceTurnSeq:0}
  let ran=false
  await assert.rejects(tasks.schedule({project:{root},record,signal,update(){},
    async execute(){ran=true;return {status:'completed'}}}),/Turn admission failed/)
  assert.equal(record.status,'error')
  assert.equal(ran,false)
})

test('a summary that skipped its report tool gets the result once in the same project chat',async t=>{
  const {root,native,tasks,signal,events}=await setup(t,'skip-tool')
  const record={reviewId:randomUUID(),sourceSessionId:'source',sourceTurnSeq:0}
  let runs=0
  const {sessionId,completion}=await tasks.schedule({project:{root},record,signal,update(){},
    async execute(){runs++;return {status:'completed',validation:{status:'pass',output:'test log'}}}})
  await completion
  const chat=await finished(native,sessionId)
  assert.equal(chat.messages.length,4)
  assert.equal(chat.messages.at(-1).text,'Summary of '+record.reviewId)
  assert.doesNotMatch(JSON.stringify(chat.messages),/test log/)
  assert.equal(runs,1)
  assert.equal((await native.importThread(sessionId)).sessionId,sessionId)
  assert.equal(events.session(sessionId).turn,1)
})

test('losing the summary client does not discard an admitted independent review',async t=>{
  const {root,native,tasks,signal}=await setup(t,'disconnect')
  const record={reviewId:randomUUID(),sourceSessionId:'source',sourceTurnSeq:0}
  const {sessionId,completion}=await tasks.schedule({project:{root},record,signal,update(){},
    async execute(){await sleep(75);return {status:'completed',reviewed:1}}})
  assert.equal((await completion).reviewed,1)
  assert.equal((await finished(native,sessionId)).status,'error')
})

test('independent Codex review cycles run real reviewer, peer and staged Fixer brokers with separate identities',async t=>{
  const {root,native,reviewers,tasks,signal,events,emitted} = await setup(t)
  const project = {root}, ids = new Set()
  for (const cycleNumber of [1,2]) {
    const record = {reviewId:randomUUID(),sourceSessionId:'source',sourceTurnSeq:0,cycleNumber}
    const scheduled = await tasks.schedule({project,record,requirements:'test',signal,update(){},
      async execute({sessionId}) {
        const base = {project,sessionId,signal,role:'logic',launch:(_id,start)=>start(),onProgress(){},
          evidence:{path:'path.js',diff:[],dependencyContext:{stats:{},sources:[],phases:[]}}}
        const findings = []
        const children = await Promise.all(['a.js','b.js'].map(path=>reviewers.run({...base,
          evidence:{...base.evidence,path},onFinding:(entry,meta)=>findings.push({...entry,...meta})})))
        for (const [index,child] of children.entries()) {
          assert.equal(findings.find(row=>row.childSessionId===child.childSessionId).title,['a.js','b.js'][index])
          assert.ok(child.runId)
          const row = events.session(child.childSessionId)
          assert.equal(row.parentSessionId,sessionId)
          assert.equal(native.chat(row.id).ephemeral,true)
          assert.equal(row.status,'completed')
          assert.ok(row.threadId && !ids.has(row.threadId))
          ids.add(row.threadId)
          const log = await events.sessionQuery.listEvents(child.childSessionId)
          assert.equal(log.filter(entry=>entry.type==='tool/call').length,3)
          assert.equal(log.find(entry=>entry.type==='assistant/message').data.usage.inputTokens,123)
          assert.ok(!JSON.stringify(log).includes('a.js'))
        }
        const peer = await reviewers.assess({...base,requiredIds:['f1'],onFinding:({findingId})=>({accepted:true,findingId})})
        assert.ok(peer.complete)
        const staged = []
        let complete = false
        const fixed = await reviewers.fix({...base,makeFixAssignment:()=>({
          context:()=>({path:'path.js'}),read:()=>({text:'before'}),edit:args=>{staged.push(args);return {ok:true}},
          finish:()=>({complete:complete=true}),result:()=>({complete}),changes:()=>staged,
        })})
        assert.equal(fixed.changes[0].newText,'after')
        return {status:'completed'}
      }})
    const result = await scheduled.completion
    assert.equal(result.status,'completed',result.error)
    const chat = await finished(native,scheduled.sessionId)
    assert.equal(chat.messages.at(-1).text,'Reviewed '+record.reviewId)
    assert.equal(chat.status,'completed')
    const row = events.session(scheduled.sessionId)
    assert.equal(row.agentPreset,reviewTaskPreset)
    assert.ok(row.threadId && !ids.has(row.threadId))
    assert.equal((await native.importThread(row.threadId)).sessionId,scheduled.sessionId)
    assert.equal(events.session(scheduled.sessionId).turn,1)
    ids.add(row.threadId)
  }
  assert.equal(emitted.filter(([name])=>name==='subagent/start').length,8)
  assert.equal(emitted.filter(([name])=>name==='subagent/end').length,8)
})

test('a queued review outlives its HTTP response and still honors explicit cancellation',async t=>{
  const {root,native,tasks,events} = await setup(t)
  for (const cancel of [false,true]) {
    const request = new AbortController(), execution = new AbortController()
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    const record = {reviewId:randomUUID(),sourceSessionId:'source',sourceTurnSeq:0}
    const scheduled = await tasks.schedule({project:{root},record,signal:request.signal,
      executionSignal:cancel ? execution.signal : undefined,update(){},
      async execute({signal}) {
        started.resolve()
        await release.promise
        signal.throwIfAborted()
        return {status:'completed'}
      }})
    // The host closes the response as soon as the task is queued.
    request.abort()
    await started.promise
    if (cancel) execution.abort()
    release.resolve()
    const expected = cancel ? 'aborted' : 'completed'
    assert.equal((await scheduled.completion).status,expected)
    const chat = await finished(native,scheduled.sessionId)
    assert.equal(chat.status,expected)
    assert.equal(events.session(scheduled.sessionId).status,expected)
    if (!cancel) assert.equal(chat.messages.at(-1).text,'Reviewed '+record.reviewId)
  }
})

test('chat, explanations and explicit paginated import stay within the project and never inject into IDE threads',async t=>{
  const {ctx,root,native,signal,events} = await setup(t)
  await assert.rejects(native.importThread('invalid'),/thread ID/)
  await assert.rejects(native.importThread('00000000-0000-0000-0000-000000000000'),/different project/)
  const threadId = randomUUID()
  const imported = await native.importThread(threadId)
  assert.equal(imported.sessionId,threadId)
  assert.deepEqual(native.chat(threadId).messages.map(row=>row.text),['saved question','saved answer'])
  assert.equal(events.session(threadId).turn,2)
  assert.ok(!JSON.stringify(await events.sessionQuery.listEvents(threadId)).includes('private data'))
  const {sessionId} = await native.ask({sessionId:threadId,prompt:'first'})
  assert.notEqual(sessionId,threadId)
  assert.equal((await finished(native,sessionId)).messages.at(-1).text,'Answer to first')
  assert.deepEqual(await native.ask({sessionId,prompt:'second'}),{sessionId})
  assert.equal((await finished(native,sessionId)).messages.length,4)
  await native.importThread(sessionId)
  assert.equal(events.session(sessionId).turn,2)
  const explanation = await explainWithModel(ctx,{root},{answer:'Link A to B',raw:{kind:'link'}},{sessionId,signal})
  assert.equal(explanation.explanationSource,'model')
  assert.match(explanation.answer,/Answer to .*Link A to B/)
})

test('running turns reject overlapping prompts, fail on disconnect and abort on close',async t=>{
  const {native,events} = await setup(t)
  const failed = await native.ask({prompt:'disconnect'})
  assert.equal((await finished(native,failed.sessionId)).status,'error')
  const {sessionId} = await native.ask({prompt:'wait'})
  await assert.rejects(native.ask({sessionId,prompt:'unexpected'}),/already running/)
  await native.close()
  assert.equal(events.session(sessionId).status,'aborted')
})
