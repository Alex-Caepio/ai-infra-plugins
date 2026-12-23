import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { startWorkbench } from '../server.mjs'
import { openGraph, stopGraph } from '../graph-map.mjs'
import { descriptorPath } from '../events.mjs'

const sessionId='codex-session'
function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'codex-workbench-'))
  const root=join(temp,'local project')
  mkdirSync(root)
  const vars={GRAPH_MAP_CODEX_STATE:join(temp,'sessions'),GRAPH_MAP_STATE:join(temp,'graph'),XDG_STATE_HOME:join(temp,'state'),HOME:temp}
  const before={...process.env}
  Object.assign(process.env,vars)
  t.after(()=>{
    for(const key of Object.keys(vars))if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key]
    rmSync(temp,{recursive:true,force:true})
  })
  const git=(...args)=>execFileSync('git',args,{cwd:root})
  git('init','-q','-b','main')
  const write=text=>writeFileSync(join(root,'main.py'),text)
  write('print(1)\n')
  writeFileSync(join(root,'helper.py'),'def helper():\n    return 3\n')
  git('add','.')
  git('-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','Initial')
  return {root,write}
}
async function signIn(url) {
  const {origin,hash}=new URL(url)
  return fetch(origin+'/api/codex/sign-in',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({ticket:hash.slice(1)})})
}

test('loopback tickets protect the project, hooks, native engines and live Replay',async t=>{
  const {root,write}=fixture(t)
  const host=await startWorkbench({root,sessionId,command:'/usr/bin/false'})
  try {
    const {origin}=host
    const {url}=host.ticket(sessionId)
    assert.equal(statSync(descriptorPath(root)).mode&0o777,0o600)
    const {secret}=JSON.parse(readFileSync(descriptorPath(root)))
    assert.ok(!url.includes(secret))
    assert.equal((await fetch(origin+'/api/codex/state')).status,403)
    const signed=await signIn(url)
    assert.equal(signed.status,200)
    assert.equal((await signIn(url)).status,403)
    const cookie=signed.headers.get('set-cookie').split(';')[0]
    const get=path=>fetch(origin+path,{headers:{cookie}})
    const post=(path,input,extra={})=>fetch(origin+path,{method:'POST',headers:{cookie,origin,'content-type':'application/json','x-ai-infra-view':'1',...extra},body:JSON.stringify(input)})
    const data=async path=>{
      const response=await get(path)
      assert.equal(response.status,200,path)
      return response.json()
    }
    const state=await data('/api/codex/state')
    assert.equal(state.root,root)
    assert.equal(state.modules.length,5)
    assert.ok(!JSON.stringify(state).includes(secret))
    assert.equal((await post('/api/codex/hook',{})).status,404)
    assert.equal((await post('/api/codex/ask',{sessionId,prompt:'ignored'},{origin:'http://localhost:9999'})).status,403)
    assert.equal((await get('/ai-infra/graph-map/sessions/unknown/')).status,404)
    assert.equal((await post('/ai-infra/modules/system-orchestration/sessions',{cwd:root})).status,200)
    const view=await get('/ai-infra/graph-map/sessions/'+sessionId+'/')
    assert.equal(view.status,200)
    const base=new URL(view.url).pathname
    const {csrf,projects,selected}=await data(base+'api/bootstrap')
    assert.deepEqual(projects.map(p=>p.path),[root])
    const graph=base+'api/projects/'+selected+'/graph'
    const api=(path,body)=>post(graph+path,body,{'x-harness-token':csrf})
    assert.equal((await api('',{action:'enable'})).status,200)
    for(let i=0;i<80 && (await data(graph)).state!=='ready';i++)await delay(100)
    assert.equal((await data(graph)).state,'ready')
    async function record(hook_event_name,extra) {
      const child=spawn(process.execPath,[join(import.meta.dirname,'../capture.mjs')],{cwd:root,env:{...process.env,AI_INFRA_INTERNAL_CODEX:'0',AI_INFRA_CODEX_INTERNAL:'0'}})
      child.stdin.end(JSON.stringify({cwd:root,session_id:sessionId,turn_id:'turn-a',hook_event_name,...extra}))
      assert.equal((await once(child,'close'))[0],0)
    }
    await record('UserPromptSubmit',{prompt:'private task text'})
    assert.equal((await data(graph+'/task')).running,true)
    const tool={tool_use_id:'call-1',tool_name:'apply_patch',tool_input:{input:'*** Update File: main.py\n+private source'}}
    await record('PreToolUse',tool)
    write('from helper import helper\nprint(helper())\n')
    await record('PostToolUse',{...tool,tool_response:{exit_code:0}})
    const capture=await api('/runtime-traces',{action:'start',fields:'',origin:'http://localhost:5173'})
    assert.equal(capture.status,200)
    const {agentTestCommand}=await data(graph+'/runtime-traces')
    const testTool={tool_use_id:'call-2',tool_name:'Bash',tool_input:{command:agentTestCommand}}
    await record('PreToolUse',testTool)
    const carrier=()=>execFileSync(process.execPath,['--require',join(import.meta.dirname,'../test-trace.cjs'),
      '-e','console.log(process.env.DSH_GRAPH_MAP_TRACEPARENT??"none")'],{
      cwd:root,env:{...process.env,CODEX_THREAD_ID:sessionId},encoding:'utf8'}).trim()
    assert.match(carrier(),/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
    await record('PostToolUse',{...testTool,tool_response:{exit_code:0}})
    assert.equal(carrier(),'none')
    assert.equal((await api('/runtime-traces',{action:'stop'})).status,200)
    await record('Stop')
    const {actions}=await data('/api/codex/trajectory?sessionId='+sessionId)
    assert.deepEqual(actions[0].files.map(file=>file.path),['main.py'])
    assert.equal(actions[0].status,'completed')
    assert.ok(!JSON.stringify(actions).includes('private'))
    const tasks=await data(graph+'/tasks')
    assert.equal(tasks.length,1)
    assert.equal(tasks[0].status,'completed')
    assert.equal(tasks[0].captured,true)
    const compare=await api('/task-comparison',tasks[0])
    assert.equal(compare.status,200)
    const diff=await compare.json()
    assert.ok(diff.available && diff.from_id<diff.through_id)
    const query='?session_id='+sessionId+'&turn_seq='+tasks[0].turn_seq
    const report=await data(graph+'/agent-report'+query)
    assert.ok(report.quality)
    const calls=await data(graph+'/task-actions'+query)
    assert.ok(JSON.stringify(calls).includes('call-1'))
    const code=await data(graph+'/code?source=main.py&target=helper.py&snippets=1')
    assert.ok(code.sites.some(site=>site.definition_file==='helper.py'))
  } finally { await host.close() }
})

test('MCP and CLI share a detached service and issue distinct per-thread launch links',async t=>{
  const {root}=fixture(t)
  try {
    const call={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'graph_map_open',arguments:{project:root,sessionId}}}
    const line=execFileSync(process.execPath,[join(import.meta.dirname,'../mcp.mjs')],{input:JSON.stringify(call)+'\n',encoding:'utf8',timeout:30000})
    const first=JSON.parse(JSON.parse(line).result.content[0].text)
    const second=await openGraph({root,sessionId:'second'})
    assert.equal(new URL(first.url).origin,new URL(second.url).origin)
    assert.notEqual(first.url,second.url)
    assert.equal((await (await signIn(second.url)).json()).sessionId,'second')
    assert.equal((await (await signIn(first.url)).json()).sessionId,sessionId)
  } finally { await stopGraph(root) }
})
