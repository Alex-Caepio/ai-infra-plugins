import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createCodexEvents, descriptorPath, safeHook } from '../events.mjs'
import { trajectory } from '../context.mjs'
import { readTrajectoryActions } from '../../deepseek/graph-ui/trajectory.mjs'
import { readAgentSteps } from '../../deepseek/graph-ui/agent-steps.mjs'
import { toolOutcome } from '../../deepseek/graph-ui/agent-report.mjs'

const run = promisify(execFile)
const signal = AbortSignal.timeout(30000)

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-events-'))
  const root = join(dir, 'test project'), stateDirectory = join(dir, 'state')
  mkdirSync(root)
  const options = { root, stateDirectory }
  const events = createCodexEvents(options)
  t.after(() => { events.close(); rmSync(dir, {recursive:true, force:true}) })
  const hook = (hook_event_name, extra={}) => ({hook_event_name, cwd:root, session_id:'thread-1', turn_id:'turn-1', ...extra})
  const emitted=[]
  const emit = async (type,...args) => {
    emitted.push({type,args})
    if (type === 'agent/pre-step' || type === 'tools/execute') return args.at(-1)()
  }
  const record = (name, data) => events.record(hook(name,data),emit)
  return {dir,root,stateDirectory,options,events,hook,emit,emitted,record}
}

test('Codex projects safe model and tool facts to the graph task, replay and eval interfaces', async t => {
  const {root,events,record,emitted,stateDirectory}=fixture(t)
  const sensitive='token-should-not-leak'
  await record('SessionStart')
  await record('UserPromptSubmit',{prompt:sensitive})
  assert.equal(events.agents.get('thread-1').status,'running')
  assert.ok(emitted.some(e=>e.type==='agent/pre-step'))
  await record('PreModelRequest',{model:'test-model'})
  await record('PostModelRequest',{model:'test-model',status:'completed',token_usage:{input_tokens:19,output_tokens:8}})
  const patch={tool_name:'apply_patch',tool_use_id:'call-1',tool_input:{command:'*** Begin Patch\n*** Add File: a.js\n+'+sensitive+'\n*** Update File: ../outside.js\n*** End Patch'}}
  await record('PreToolUse',patch)
  writeFileSync(join(root,'a.js'),'test')
  await record('PostToolUse',{...patch,tool_response:{output:sensitive,metadata:{exit_code:0}}})
  const shell={tool_name:'Bash',tool_use_id:'call-2',tool_input:{command:'cargo test '+sensitive}}
  await record('PreToolUse',shell)
  await record('PostToolUse',{...shell,tool_response:{exit_code:1,stdout:sensitive}})
  await record('Stop',{last_assistant_message:sensitive})
  const observer=await events.sessionQuery.observeSession('thread-1',{signal})
  const [turn]=observer.projections.values.turnOutline
  const task={session_id:'thread-1',turn_number:turn.turn,turn_seq:turn.seq}
  const actions=await readTrajectoryActions(events,task,root,signal)
  assert.deepEqual(actions.map(action=>action.callId),['call-1','call-2'])
  assert.deepEqual(actions[0].files.map(file=>file.path),['a.js'])
  const trace=await readAgentSteps(events,task,root,signal)
  assert.equal(trace.turnStatus,'completed')
  assert.deepEqual(trace.steps.map(row=>[row.name,row.status]),[['test-model','ok'],['apply_patch','ok'],['bash','error']])
  assert.equal(trace.steps[0].outputTokens,8)
  assert.equal(trace.steps[2].exitCode,1)
  const outcome=emitted.find(e=>e.type==='tools/result'&&e.args[0].callId==='call-2')
  assert.equal(toolOutcome(...outcome.args).testRunner,'cargo')
  assert.deepEqual(emitted.filter(e=>e.type==='fs/observed').map(e=>e.args[0].targetKey),[join(root,'a.js')])
  const rows=await observer.data.readEvents(0,observer.cursor+1)
  assert.equal(rows.find(row=>row.type==='user/message').data.codexPromptHash,createHash('sha256').update(sensitive).digest('hex'))
  assert.ok(!JSON.stringify(rows).includes(sensitive))
  for (const file of readdirSync(stateDirectory)) assert.ok(!readFileSync(join(stateDirectory,file)).includes(sensitive))
  observer[Symbol.dispose]()
})

test('Unchanged files, failed edits, external symlinks and raw command output are not proof of success',async t=>{
  const {root,dir,record,emitted}=fixture(t)
  await record('UserPromptSubmit')
  writeFileSync(join(root,'unchanged.js'),'no changes')
  symlinkSync(dir,join(root,'external'))
  const patch={tool_name:'apply_patch',tool_use_id:'declared',tool_input:{
    command:'*** Update File: unchanged.js\n*** Update File: external/out.js',
  }}
  await record('PreToolUse',patch)
  writeFileSync(join(dir,'out.js'),'external')
  await record('PostToolUse',patch)
  const failed={...patch,tool_use_id:'failed'}
  await record('PreToolUse',failed)
  writeFileSync(join(root,'unchanged.js'),'concurrent modification')
  await record('PostToolUse',{...failed,tool_response:{exit_code:1}})
  assert.equal(emitted.filter(e=>e.type==='fs/observed').length,0)
  await record('PostToolUse',{tool_use_id:'plain',tool_name:'Bash',tool_input:{command:'pytest'},tool_response:'{"exit_code":0}'})
  const shell=emitted.find(e=>e.type==='tools/result'&&e.args[0].callId==='plain')
  assert.equal(toolOutcome(...shell.args).status,'unknown')
})

test('Codex observations are isolated, snapshot-consistent, duplicate-safe and durable',async t=>{
  const {events,options,dir,hook,record,emitted}=fixture(t)
  await record('UserPromptSubmit')
  await record('UserPromptSubmit')
  const before=await events.sessionQuery.observeSession('thread-1')
  await record('UserPromptSubmit',{turn_id:'t2'})
  await record('Stop')
  assert.equal(events.session('thread-1').status,'running')
  await record('Interrupt',{turn_id:'t2'})
  assert.equal(emitted.filter(e=>e.type==='agent/pre-step').length,2)
  assert.equal((await before.data.readEvents(0,100)).length,before.cursor+1)
  events.close()
  const reopened=createCodexEvents(options)
  t.after(()=>reopened.close())
  assert.equal(reopened.session('thread-1').status,'aborted')
  const rows=await reopened.sessionQuery.listEvents('thread-1')
  assert.deepEqual(rows.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['interrupted','aborted'])
  const other=join(dir,'other')
  mkdirSync(other)
  const foreign=createCodexEvents({...options,root:other})
  t.after(()=>foreign.close())
  assert.equal(foreign.sessions().length,0)
  await assert.rejects(foreign.sessionQuery.observeSession('thread-1'),{code:'SESSION_QUERY_SESSION_NOT_FOUND'})
  await assert.rejects(foreign.record(hook('SessionStart')),/workspace|project/)
  assert.throws(()=>foreign.ensureSession('../evil'))
  assert.throws(()=>createCodexEvents({...options,stateDirectory:join(options.root,'private')}))
  const link=join(dir,'unsafe')
  symlinkSync(options.stateDirectory,link)
  assert.throws(()=>createCodexEvents({...options,stateDirectory:link}))
})

test('Codex subagent hooks bind the execution tree to the parent tool call',async t=>{
  const {record,events,emitted}=fixture(t)
  await record('UserPromptSubmit')
  await record('PreToolUse',{tool_name:'spawn_agent',tool_use_id:'launch'})
  const identity={agent_id:'worker',agent_type:'explorer'}
  await record('SubagentStart',identity)
  await record('PreModelRequest',{agent_id:'worker',turn_id:'sub-turn',model:'worker-model'})
  await record('PostModelRequest',{agent_id:'worker',turn_id:'sub-turn',model:'worker-model',status:'completed'})
  await record('PreToolUse',{session_id:'worker',turn_id:'sub-turn',tool_name:'read',tool_use_id:'read-1'})
  await record('PostToolUse',{session_id:'worker',turn_id:'sub-turn',tool_name:'read',tool_use_id:'read-1'})
  await record('SubagentStop',identity)
  assert.equal(events.session('worker').parentSessionId,'thread-1')
  assert.equal(events.session('worker').status,'completed')
  assert.equal(events.session('thread-1').status,'running')
  assert.equal(emitted.find(e=>e.type==='tools/execute').args[0].callId,'launch')
  const start=emitted.find(e=>e.type==='subagent/start').args[0]
  assert.equal(start.parentSessionId,'thread-1')
  assert.equal(emitted.find(e=>e.type==='subagent/end').args[0].runId,start.runId)
  const worker=await events.sessionQuery.listEvents('worker')
  assert.equal(worker.filter(e=>e.type==='tool/call').length,1)
  assert.equal(worker.filter(e=>e.type==='turn/start').length,1)
  assert.equal(worker.filter(e=>e.type==='assistant/message').length,1)
})

test('Codex normalizes LangGraph tool names without recording the agent spec', t=>{
  const {root,hook}=fixture(t)
  const payload=safeHook(hook('PreToolUse',{
    tool_name:'mcp__plugin_langgraph_builder_langgraph_builder__langgraph_plan',
    tool_use_id:'plan',tool_input:{spec:{goal:'private'}},
  }),root)
  assert.equal(payload.tool_name,'mcp__langgraph-builder__langgraph_plan')
  assert.ok(!JSON.stringify(payload).includes('private'))
})

test('Codex MCP aliases yield only typed module facts while their parent call is active',async t=>{
  const {root,hook,events,record,emit,emitted}=fixture(t)
  await record('UserPromptSubmit')
  const checks=[
    ['mcp__plugin_ai_infra_mod_ai_infra_mod__memory_retrieve',
      {structured_content:{schema_version:2,capsule:{selected:[{id:'doc-1',text:'private'}]}}},
      {module:'context-graph',status:'retrieved',sourceVersion:'2',ids:['doc-1']}],
    ['mcp__agent_guardrails__guardrails_check_command',
      {content:[{type:'text',text:JSON.stringify({allowed:false,rule_id:'rule',reason:'private'})}]},
      {module:'agent-guardrails',status:'deny',sourceVersion:'mcp-v1',ruleId:'rule'}],
    ['mcp__skill-foundry__skill_validate',
      {structuredContent:{skills:[{name:'coding',version:3,valid:true,path:'private'}]}},
      {module:'skill-foundry',status:'pass',sourceVersion:'mcp-v1',check:'skill_validate',skillId:'coding',skillVersion:'3'}],
    ['mcp__skillcache__skillcache_gate1',
      {structuredContent:{capsule_id:'unit',passed:false,details:'private'}},
      {module:'skillcache',status:'fail',sourceVersion:'mcp-v1',check:'skillcache_gate1',skillId:'unit'}],
    ['mcp__external__guardrails_check_command',{structuredContent:{allowed:false}}],
    ['mcp__ai-infra-mod__guardrails_check_command',{isError:true,structuredContent:{allowed:false}}],
  ]
  for (const [index,[tool_name,tool_response,expected]] of checks.entries()) {
    const tool_use_id='mcp-'+index
    const payload=safeHook(hook('PostToolUse',{tool_name,tool_response,tool_use_id,tool_input:{token:'private'}}),root)
    assert.ok(!JSON.stringify(payload).includes('private'))
    await events.record(JSON.parse(JSON.stringify(payload)),emit)
    const ordered=emitted.filter(e=>e.type==='codex/module-signal' && e.args[0].callId===tool_use_id ||
      e.type==='session/event' && e.args[1].type==='tool/result' && e.args[1].data.message.source.callId===tool_use_id)
    assert.deepEqual(ordered.map(e=>e.type),expected?['codex/module-signal','session/event']:['session/event'])
    if (expected) {
      const {signal,codexEndedAt}=ordered[0].args[0]
      assert.deepEqual(JSON.parse(JSON.stringify(signal)),expected)
      assert.equal(codexEndedAt,ordered[1].args[1].time)
    }
  }
  assert.ok(!JSON.stringify(await events.sessionQuery.listEvents('thread-1')).includes('private'))
})

async function invoke({root,stateDirectory},payload,overrides={}) {
  const processInfo = run(process.execPath,[join(import.meta.dirname,'../capture.mjs')],{
    cwd:root,timeout:10000,
    env:{...process.env,GRAPH_MAP_CODEX_STATE:stateDirectory,AI_INFRA_INTERNAL_CODEX:'',AI_INFRA_CODEX_INTERNAL:'',...overrides},
  })
  processInfo.child.stdin.end(JSON.stringify(payload))
  const {stdout}=await processInfo
  assert.deepEqual(JSON.parse(stdout),{})
}

test('Hook dispatch waits for pre-step, sends only projected facts and does not double-emit via watch',async t=>{
  const {events,options,hook,emit,emitted,root,stateDirectory}=fixture(t)
  const secret='x'.repeat(32), requests=[]
  let started=false
  const server=createServer(async(req,res)=>{
    let body=''
    for await (const chunk of req) body+=chunk
    requests.push({url:req.url,auth:req.headers.authorization,payload:body})
    await events.record(JSON.parse(body),async(type,...args)=>{
      if (type==='agent/pre-step') { await delay(50); started=true }
      await emit(type,...args)
    })
    res.end('{}')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  writeFileSync(descriptorPath(root,stateDirectory),JSON.stringify({
    pid:process.pid,origin:'http://127.0.0.1:'+server.address().port,secret,
  }),{mode:0o600})
  const stop=events.watch(emit)
  await invoke(options,hook('UserPromptSubmit',{prompt:'private-prompt'}))
  assert.equal(started,true)
  await invoke(options,hook('PostToolUse',{
    tool_use_id:'call-1',tool_name:'Bash',tool_input:{command:'pytest private-test'},
    tool_response:{metadata:{exit_code:0},output:'private-output'},
  }))
  await invoke(options,hook('Stop'))
  await invoke(options,hook('UserPromptSubmit',{session_id:'native'}),{AI_INFRA_INTERNAL_CODEX:'1'})
  await delay(260)
  stop()
  assert.equal(requests.length,3)
  for(const request of requests) {
    assert.equal(request.url,'/api/codex/hook')
    assert.equal(request.auth,'Bearer '+secret)
    assert.ok(!request.payload.includes('private-'))
  }
  assert.equal(events.session('native'),undefined)
  assert.equal(emitted.filter(row=>row.type==='agent/pre-step').length,1)
  assert.equal(emitted.filter(row=>row.type==='tools/result').length,1)
  assert.equal(emitted.filter(row=>row.type==='agent/turn-stopping').length,1)
})

test('Untrusted descriptor falls back to local capture and watchers see new rows only',async t=>{
  const {events,options,hook,record,emit,emitted,root,stateDirectory}=fixture(t)
  await record('UserPromptSubmit')
  emitted.length=0
  const descriptor=descriptorPath(root,stateDirectory)
  writeFileSync(descriptor,JSON.stringify({pid:process.pid,origin:'https://example.invalid:8000',secret:'x'.repeat(32)}),{mode:0o600})
  let resolve
  const done=new Promise(r=>{resolve=r})
  const stop=events.watch(async(type,...args)=>{
    await emit(type,...args)
    if (type==='agent/status') resolve()
  })
  await invoke(options,hook('Interrupt'))
  await Promise.race([done,delay(2500,undefined,{ref:false})])
  stop()
  assert.equal(events.session('thread-1').status,'aborted')
  assert.deepEqual(emitted.map(row=>row.type),['agent/turn-stopping','session/event','agent/status'])
})

test('Thread import is project bound, filters payloads and does not replay earlier checkpoints',async t=>{
  const {events,root,emit,emitted,dir}=fixture(t)
  const thread={id:'old',cwd:root,turns:[
    {id:'old-turn',status:'completed',startedAt:1700000000,completedAt:1700000010,items:[
      {type:'userMessage',content:[{type:'text',text:'private-prompt'}]},
      {type:'commandExecution',id:'cmd',command:'git show private-arg',exitCode:0},
      {type:'fileChange',id:'patch',changes:[{path:join(root,'foo.js'),diff:'private-source'}]},
      {type:'agentMessage',text:'private-output'},
    ]},
    {id:'pending',status:'inProgress',items:[]},
  ]}
  const stop=events.watch(emit)
  assert.equal(events.importThread(thread),1)
  assert.equal(events.importThread(thread),0)
  assert.throws(()=>events.importThread({...thread,cwd:dir}))
  const history=await events.sessionQuery.listEvents('old')
  assert.ok(!JSON.stringify(history).includes('private-'))
  assert.equal(history[0].time,1700000000000)
  assert.equal(history.at(-1).time,1700000010000)
  assert.equal(events.session('old').status,'completed')
  await delay(200)
  stop()
  assert.equal(emitted.length,0)
})

test('import appends only unseen completed turns, even after a hook or restart, without replaying history',async t=>{
  const {events,root,options,record,emit,emitted}=fixture(t)
  await record('UserPromptSubmit')
  await record('Stop')
  const saved=await events.sessionQuery.listEvents('thread-1')
  emitted.length=0
  const other=createCodexEvents(options)
  t.after(()=>other.close())
  other.watch(emit)
  const finished=n=>({id:'turn-'+n,status:'completed',startedAt:1700000000+n*10,completedAt:1700000005+n*10,
    items:[{id:'call-'+n,type:'commandExecution',command:'node --test',exitCode:0}]})
  const thread={cwd:root,id:'thread-1',turns:[finished(1),finished(2),finished(2),{...finished(3),status:'inProgress'}]}
  assert.equal(events.importThread(thread),1)
  thread.turns[3]=finished(3)
  assert.equal(other.importThread(thread),1)
  assert.equal(events.importThread(thread),0)
  const rows=await events.sessionQuery.listEvents(thread.id)
  assert.deepEqual(rows.slice(0,saved.length),saved)
  assert.deepEqual(rows.filter(row=>row.type==='turn/start').map(row=>row.data.turnId),['turn-1','turn-2','turn-3'])
  assert.deepEqual((await trajectory(events,thread.id,root)).actions.map(a=>[a.callId,a.turn]),[['call-2',2],['call-3',3]])
  await delay(250)
  assert.deepEqual(emitted,[])
})

test('import during a live turn does not interrupt or duplicate the running task',async t=>{
  const {events,root,record}=fixture(t)
  await record('UserPromptSubmit')
  const thread={cwd:root,id:'thread-1',turns:[{id:'earlier',status:'completed',startedAt:10,completedAt:20,items:[]}]}
  const live=events.session(thread.id)
  assert.equal(events.importThread(thread),0)
  assert.deepEqual(events.session(thread.id),live)
  await record('Stop')
  assert.equal(events.importThread(thread),1)
})
