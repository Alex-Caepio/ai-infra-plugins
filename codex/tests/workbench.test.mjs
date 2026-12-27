import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  const vars={GRAPH_MAP_CODEX_STATE:join(temp,'sessions'),GRAPH_MAP_STATE:join(temp,'graph'),XDG_STATE_HOME:join(temp,'state'),XDG_CONFIG_HOME:join(temp,'config'),HOME:temp}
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

const revisionOf=text=>createHash('sha256').update(text).digest('hex')

async function flowHost(t) {
  const {root}=fixture(t)
  const host=await startWorkbench({root,sessionId,command:'/usr/bin/false'})
  t.after(()=>host.close())
  const signed=await signIn(host.ticket(sessionId).url)
  const cookie=signed.headers.get('set-cookie').split(';')[0]
  const {origin}=host
  const spec=JSON.parse(readFileSync(join(import.meta.dirname,'../../plugins/langgraph-builder/support.flow.json')))
  const post=async (action,body,extra={})=>fetch(origin+'/ai-infra/modules/langgraph-builder/'+action,{
    method:'POST',headers:{cookie,origin,'content-type':'application/json','x-ai-infra-view':'1',...extra},
    body
  })
  const call=(action,inputs,extra,cwd=root)=>post(action,JSON.stringify({cwd,inputs}),extra)
  const dir=join(root,'agents',spec.name)
  return {root,dir,spec,call,post}
}

test('visual plans and explicit creation are bound to the workspace and the reviewed source',async t=>{
  const {root,dir,spec,call}=await flowHost(t)
  assert.equal((await call('flow-plan',{spec},{cookie:''})).status,403)
  assert.equal((await call('flow-create',{spec},{origin:'https://example.org'})).status,403)
  assert.equal((await call('flow-plan',{spec},{},tmpdir())).status,400)
  assert.equal((await call('flow-plan',{spec,project:tmpdir()})).status,400)
  assert.equal((await call('flow-lab',{spec,action:'threads',api_key:'invalid'})).status,400)
  assert.equal((await call('flow-lab',{spec,action:'threads'})).status,200)
  const live={spec,action:'start',thread_id:'first',question:'Когда открывается магазин?'}
  assert.equal((await call('flow-live',live,{cookie:''})).status,403)
  assert.equal((await call('flow-live',live,{origin:'https://example.org'})).status,403)
  assert.equal((await call('flow-live',live,{},tmpdir())).status,400)
  assert.match((await (await call('flow-live',live)).json()).error,/Подтвердите/)
  assert.match((await (await call('flow-live',{...live,confirmed:true})).json()).error,/сохраните ключ/)
  for(const extra of [{api_key:'untrusted'}, {action:'fork'}, {base_url:'http://localhost'}, {thread_id:'../data'}]){
    assert.equal((await call('flow-live',{...live,...extra,confirmed:true})).status,400)
  }
  const history=await call('flow-live',{spec,action:'threads'})
  assert.equal(history.status,200)
  assert.match(history.headers.get('content-type'),/^application\/x-ndjson/)
  const result=await history.json()
  assert.equal(result.type,'result')
  assert.deepEqual(result.data.threads,[])
  const {data:{source}}=await (await call('flow-source',{})).json()
  assert.match(source['agent/groups.py'],/add_conditional_edges/)
  assert.match(source['agent/nodes.py'],/create_agent/)
  assert.equal((await call('flow-source',{path:'main.py'})).status,400)
  assert.equal((await call('flow-create',{spec})).status,400)
  const invalid=structuredClone(spec)
  invalid.edges.pop()
  assert.equal((await call('flow-plan',{spec:invalid})).status,400)
  // An ordinary diagram can exceed the old 16 KiB view limit. Other routes
  // must retain their smaller cap.
  for(let i=0;i<6;i++) {
    const id='intro'+i
    const next=spec.edges.find(e=>e.from==='start')
    spec.nodes.push({id,label:id,kind:'prompt',config:{template:'ж'.repeat(1800)}})
    spec.layout[id]={x:0,y:0}
    spec.edges.push({...next,from:id})
    next.to=id
  }
  assert.equal((await call('lab',{action:'lesson',template:'tool-loop',question:'x'.repeat(16400)})).status,400)
  const {data:plan}=await (await call('flow-plan',{spec})).json()
  assert.equal(plan.target,dir)
  const name=spec.name
  const file='agent/graph.py'
  const code=inputs=>call('flow-code',inputs)
  assert.equal((await call('flow-code',{name},{cookie:''})).status,403)
  assert.equal((await call('flow-code',{name},{origin:'https://example.org'})).status,403)
  assert.equal((await call('flow-code',{name},{},tmpdir())).status,400)
  for (const bad of [{},{name,spec},{name,project:root},{name:'..'},{spec,file:'../main.py'},{name,file:1},{spec:invalid}]) {
    assert.equal((await code(bad)).status,400)
  }
  assert.deepEqual((await (await code({name})).json()).data,{missing:true})
  const preview=await (await code({spec})).json()
  assert.deepEqual(preview.data,{target:dir,files:plan.files,plan_id:plan.plan_id})
  const before=await (await code({spec,file})).json()
  assert.match(before.data.content,/StateGraph/)
  assert.equal(before.data.changed,false)
  const moved=structuredClone(spec)
  moved.layout.start.y+=1
  const stale=await call('flow-create',{spec:moved,plan_id:plan.plan_id})
  assert.equal(stale.status,400)
  assert.ok(!existsSync(dir))
  for(const outcome of ['created','already_created']){
    const {data}=await (await call('flow-create',{spec,plan_id:plan.plan_id})).json()
    assert.equal(data.outcome,outcome)
    assert.deepEqual(data.check.issues,[])
    assert.deepEqual(data.check.changed_files,[])
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'source.flow.json'))),spec)
  assert.deepEqual(await (await code({name})).json(),preview)
  assert.equal(before.data.revision,undefined)
  assert.deepEqual((await (await code({name,file})).json()).data,{...before.data,revision:revisionOf(before.data.content)})
  writeFileSync(join(dir,'extra.py'),'# local')
  assert.equal((await code({name,file:'extra.py'})).status,400)
  const graph=join(dir,'agent/graph.py')
  writeFileSync(graph,'# user edit')
  const edited=await code({name,file})
  assert.equal(edited.headers.get('cache-control'),'no-store')
  assert.deepEqual(await edited.json(),{data:{path:file,content:'# user edit',changed:true,revision:revisionOf('# user edit')}})
  assert.deepEqual(await (await code({spec,file})).json(),before)
  assert.equal((await call('flow-create',{spec,plan_id:plan.plan_id})).status,400)
  assert.equal(readFileSync(graph,'utf8'),'# user edit')
})

test('the project editor writes only the selected disk revision and preserves source bytes',async t=>{
  const {root,dir,spec,call,post}=await flowHost(t)
  const name=spec.name, file='agent/graph.py'
  const {data:{plan_id}}=await (await call('flow-plan',{spec})).json()
  assert.equal((await call('flow-create',{spec,plan_id})).status,200)
  const read=async file=>(await (await call('flow-code',{name,file})).json()).data
  const original=await read(file)
  const graph=join(dir,file)
  const edit={name,file,revision:original.revision,content:'# Поддержка 👋\r\nprint("changed")'}
  const save=patch=>call('flow-save',{...edit,...patch})

  assert.equal((await call('flow-save',edit,{cookie:''})).status,403)
  assert.equal((await call('flow-save',edit,{origin:'https://example.org'})).status,403)
  assert.equal((await call('flow-save',edit,{'x-ai-infra-view':''})).status,405)
  assert.equal((await call('flow-save',edit,{},tmpdir())).status,400)
  for(const patch of [
    {name:'..'}, {file:'../main.py'}, {file:undefined}, {spec}, {project:root}, {content:null},
    {revision:undefined}, {revision:'x'.repeat(64)}, {content:'\uD800'}, {content:'я'.repeat(768*1024+1)},
  ]) assert.equal((await save(patch)).status,400)
  const body=JSON.stringify({cwd:root,inputs:edit})
  assert.equal((await post('flow-save',body.slice(0,-1))).status,400)
  const broken=Buffer.from(body)
  broken[broken.indexOf('changed')]=0xff
  assert.equal((await post('flow-save',broken)).status,400)
  const manifest=await read('.langgraph-builder.json')
  assert.equal((await (await save({file:manifest.path,revision:manifest.revision})).json()).code,'FILE_READ_ONLY')
  assert.deepEqual(await read(manifest.path),manifest)
  const json=await read('agent.json')
  const invalid=await (await save({file:json.path,revision:json.revision,content:'{private-test-fragment'})).json()
  assert.equal(invalid.code,'INVALID_JSON')
  assert.ok(!JSON.stringify(invalid).includes('private-test-fragment'))
  assert.deepEqual(await read(json.path),json)
  assert.equal(readFileSync(graph,'utf8'),original.content)

  let revision=original.revision
  for(const content of [edit.content,'','"'.repeat(1536*1024),original.content]) {
    const response=await save({revision,content})
    assert.equal(response.status,200)
    assert.equal(response.headers.get('cache-control'),'no-store')
    revision=revisionOf(content)
    const changed=content!==original.content
    assert.deepEqual(await response.json(),{data:{path:file,revision,changed}})
    assert.equal(readFileSync(graph,'utf8'),content)
    assert.deepEqual(await read(file),{path:file,revision,changed,content})
  }
  writeFileSync(graph,'# changed by another editor')
  const conflict=await save({})
  assert.equal(conflict.status,409)
  assert.equal((await conflict.json()).code,'STALE_FILE')
  assert.equal(readFileSync(graph,'utf8'),'# changed by another editor')
})

test('flow-sync keeps canvas and project edits in one checked revision without executing Python',async t=>{
  const {root,dir,spec,call}=await flowHost(t)
  const name=spec.name, source='source.flow.json', config='agent.json', graph='agent/graph.py'
  const sync=(payload={})=>call('flow-sync',{name,...payload})
  const read=file=>readFileSync(join(dir,file),'utf8')
  assert.deepEqual(await (await sync()).json(),{data:{available:false}})
  assert.ok(!existsSync(dir))
  const {data:{plan_id}}=await (await call('flow-plan',{spec})).json()
  assert.equal((await call('flow-create',{spec,plan_id})).status,200)
  const {data:initial}=await (await sync()).json()
  assert.deepEqual(initial.spec,spec)
  assert.match(initial.revision,/^[a-f0-9]{64}$/)
  const edit={file:source,revision:initial.revision,content:JSON.stringify(spec)}
  for(const payload of [{name},{name,...edit}]){
    assert.equal((await call('flow-sync',payload,{cookie:''})).status,403)
    assert.equal((await call('flow-sync',payload,{origin:'https://example.org'})).status,403)
    assert.equal((await call('flow-sync',payload,{'x-ai-infra-view':''})).status,405)
    assert.equal((await call('flow-sync',payload,{},tmpdir())).status,400)
  }
  for(const patch of [
    {name:'..'}, {file:'agent/nodes.py'}, {file:'../graph.py'}, {project:root}, {api_key:'invalid'},
    {revision:undefined}, {file_revision:'bad'}, {content:null}, {content:'\uD800'}, {content:'я'.repeat(768*1024+1)},
  ]) assert.equal((await sync({...edit,...patch})).status,400)
  for(const content of ['{private-fragment', JSON.stringify({...spec,edges:[{from:'private-fragment'}]})]){
    const invalid=await sync({...edit,content})
    assert.equal(invalid.status,400)
    assert.doesNotMatch(await invalid.text(),/private-fragment/)
  }
  assert.equal((await sync({...edit,file_revision:'0'.repeat(64)})).status,409)
  assert.deepEqual((await (await sync()).json()).data,initial)

  // The graph module can contain arbitrary local code outside the managed region.
  const marker=join(root,'imported')
  const custom='from pathlib import Path\nPath('+JSON.stringify(marker)+').touch()\n'
  const body=custom+read(graph)
  const {data:python}=await (await sync({file:graph,revision:initial.revision,file_revision:revisionOf(read(graph)),content:body})).json()
  assert.equal(python.file_revision,revisionOf(body))
  assert.notEqual(python.revision,initial.revision)
  const runtime=JSON.parse(read(config))
  runtime.nodes.find(n=>n.id==='agent').config.instructions='Привет из редактора'
  const afterCode=await sync({revision:python.revision,file:config,content:JSON.stringify(runtime),file_revision:revisionOf(read(config))})
  assert.equal(afterCode.status,200)
  assert.equal(afterCode.headers.get('cache-control'),'no-store')
  const {data:canvas}=await afterCode.json()
  assert.equal(canvas.spec.nodes.find(n=>n.id==='agent').config.instructions,'Привет из редактора')
  assert.deepEqual(canvas.spec.layout,spec.layout)
  assert.deepEqual(JSON.parse(read(source)),canvas.spec)

  const next=canvas.spec
  next.nodes.push({id:'intro',kind:'prompt',label:'Вопрос',config:{template:'Задача {question}'}})
  next.layout.intro={x:116,y:34}
  next.edges.find(e=>e.from==='start').to='intro'
  next.edges.push({from:'intro',out:'next',to:'agent',in:'flow'})
  const saved=await sync({revision:canvas.revision,file:source,content:JSON.stringify(next)})
  assert.equal(saved.status,200)
  assert.deepEqual((await saved.json()).data.spec,next)
  assert.ok(read(graph).startsWith(custom))
  assert.match(read(graph),/intro/)
  assert.ok(JSON.parse(read(config)).nodes.some(n=>n.id==='intro'))
  const stale=await sync(edit)
  assert.equal(stale.status,409)
  assert.equal((await stale.json()).code,'STALE_FILE')
  assert.deepEqual(JSON.parse(read(source)),next)

  const {data:current}=await (await sync()).json()
  const editGraph=content=>sync({file:graph,revision:current.revision,file_revision:revisionOf(read(graph)),content})
  const original=read(graph)
  const invalid=await editGraph(original.replace('graph.add_edge(START, "intro")', 'graph.add_edge(START, private_function())'))
  assert.equal(invalid.status,400)
  assert.equal((await invalid.json()).code,'INVALID_GRAPH_CODE')
  const routes={start:'agent',agent:'intro',intro:'end'}
  const program=original.replace('graph.add_edge(START, "intro")','graph.add_edge(START, "agent")')
    .replace('graph.add_edge("agent", END)','graph.add_edge("agent", "intro")')
    .replace('graph.add_edge("intro", "agent")','graph.add_edge("intro", END)')
  const preview=await (await sync({preview:program})).json()
  assert.equal(preview.data.spec.edges.find(e=>e.from==='agent').to,'intro')
  assert.equal(read(graph),original)
  const rerouted=await editGraph(program)
  assert.equal(rerouted.status,200)
  for(const path of [source,config]){
    const edges=JSON.parse(read(path)).edges
    for(const [from,to] of Object.entries(routes)) assert.equal(edges.find(e=>e.from===from).to,to)
  }
  assert.ok(read(graph).startsWith(custom))
  assert.ok(!existsSync(marker))
})

test('live Lab and DeepSeek run only the approved project revision and keep billing separate',async t=>{
  const {root,dir,spec,call}=await flowHost(t)
  // Inspect the runner's input without importing project code or calling a model.
  const probe=join(process.env.HOME,'runner-probe')
  const previous=process.env.AI_INFRA_LAB_PYTHON
  process.env.AI_INFRA_LAB_PYTHON=probe
  t.after(()=>{
    if(previous===undefined) delete process.env.AI_INFRA_LAB_PYTHON
    else process.env.AI_INFRA_LAB_PYTHON=previous
  })
  writeFileSync(probe,`#!/usr/bin/python3 -I
import json, pathlib, sys
payload = json.load(sys.stdin)
mode = sys.argv[-1]
pathlib.Path(__file__ + ".called").touch()
assert "confirmed" not in payload and "project_confirmed" not in payload
assert pathlib.Path("agent/tools.py").read_text() == "# local version"
if mode == "deepseek" and payload["action"] not in ("status", "edit"):
    assert payload["api_key"] == "fixture-only-deepseek"
else:
    assert "api_key" not in payload
print(json.dumps({"type":"node_start", "id":"agent"}), flush=True)
print(json.dumps({"type":"result", "data":{"mode":mode, "action":payload["action"]}}))
`,{mode:0o700})
  const project=async()=> (await call('flow-project',{spec})).json()
  assert.deepEqual(await project(),{data:{available:false}})
  assert.equal((await call('flow-project',{spec,project:root})).status,400)
  const {data:{plan_id}}=await (await call('flow-plan',{spec})).json()
  assert.equal((await call('flow-create',{spec,plan_id})).status,200)
  const {data:initial}=await project()
  assert.equal(initial.available,true)
  assert.deepEqual(initial.changed_files,[])
  const file='agent/tools.py'
  writeFileSync(join(dir,file),'# local version')
  const {data:edited}=await project()
  assert.match(edited.revision,/^[a-f0-9]{64}$/)
  assert.notEqual(edited.revision,initial.revision)
  assert.deepEqual(edited.changed_files,[file])
  const changed=structuredClone(spec)
  changed.nodes.find(n=>n.kind==='model').config.model='deepseek-v4-pro'
  const mismatch=await call('flow-project',{spec:changed})
  assert.equal(mismatch.status,400)
  assert.equal((await mismatch.json()).code,'PROJECT_MISMATCH')

  const history={spec,action:'threads',project_revision:edited.revision}
  const status={...history,action:'status',thread_id:'first'}
  const start={...status,action:'start',question:'Когда открывается магазин?'}
  const trusted={...start,project_confirmed:true}
  const checkpoint_id='1f0a9399-7822-68de-a6bc-1234567890ab'
  const debugStart={...trusted,debug:{mode:'pause',breakpoints:['agent']}}
  const debugStep={...status,action:'recover',project_confirmed:true,debug:{mode:'step',breakpoints:[],checkpoint_id}}
  const edit={...status,action:'edit',debug:{checkpoint_id,patch:{text:'Пример'}}}
  assert.equal((await call('flow-lab',history)).status,400)
  for(const path of ['flow-project','flow-lab-live','flow-live']){
    const body=path==='flow-project'?{spec}:history
    assert.equal((await call(path,body,{cookie:''})).status,403)
    assert.equal((await call(path,body,{origin:'https://example.org'})).status,403)
    assert.equal((await call(path,body,{'x-ai-infra-view':''})).status,405)
    assert.equal((await call(path,body,{},tmpdir())).status,400)
    if(path==='flow-project') continue
    assert.deepEqual(await (await call(path,history)).json(),{type:'result',data:{threads:[],live:true}})
    for(const patch of [
      {project_revision:'invalid'}, {project_revision:undefined,project_confirmed:true},
      {project:root}, {api_key:'invalid'}, {code:'print()'}, {path:file}, {template:'flow'},
    ]) assert.equal((await call(path,{...history,...patch})).status,400)
    assert.match((await (await call(path,status)).json()).error,/доверие/)
    assert.match((await (await call(path,edit)).json()).error,/доверие/)
    for (const bad of [
      {...trusted, debug:{mode:'step',breakpoints:[]}},
      {...trusted, debug:{mode:'pause',breakpoints:['agent','agent']}},
      {...trusted, debug:{mode:'continue',breakpoints:['model']}},
      {...debugStep, debug:{mode:'continue',breakpoints:[]}},
      {...debugStep, debug:{...debugStep.debug,checkpoint_id:'stale'}},
      {...debugStep, action:'edit',debug:undefined},
      {...debugStep, action:'edit',debug:{checkpoint_id,patch:{_updates:[]}}},
      {...debugStep, action:'edit',debug:{checkpoint_id,patch:{text:'x'.repeat(512*1024)}}},
      {...debugStep, action:'edit',debug:{checkpoint_id,scope:'tool',patch:{text:'wrong'}}},
      {...edit, project_confirmed:true,confirmed:true},
      {...edit, project_confirmed:true,api_key:'invalid'},
    ]) assert.equal((await call(path,bad)).status,400)
    const stale=await call(path,{...status,project_confirmed:true,project_revision:initial.revision})
    assert.equal((await stale.json()).code,'STALE_PROJECT')
  }
  assert.match((await (await call('flow-live',{...start,confirmed:true})).json()).error,/доверие/)
  assert.match((await (await call('flow-live',trusted)).json()).error,/платный/)
  assert.match((await (await call('flow-live',debugStep)).json()).error,/платный/)
  assert.equal((await call('flow-lab-live',{...trusted,confirmed:true})).status,400)
  assert.equal((await call('flow-lab-live',{...trusted,action:'fork',parent_id:'../other'})).status,400)
  assert.ok(!existsSync(probe+'.called'))

  assert.equal((await call('save-default-deepseek',{model_id:'deepseek-flash',api_key:'fixture-only-deepseek'})).status,200)
  for(const [path,input,mode] of [
    ['flow-lab-live',trusted,'lab-live'],
    ['flow-lab-live',debugStart,'lab-live'],
    ['flow-lab-live',debugStep,'lab-live'],
    ['flow-lab-live',{...edit,project_confirmed:true},'lab-live'],
    ['flow-lab-live',{...trusted,action:'fork',parent_id:'prior'},'lab-live'],
    ['flow-live',{...status,project_confirmed:true},'deepseek'],
    ['flow-live',{...edit,project_confirmed:true},'deepseek'],
    ['flow-live',{...debugStep,confirmed:true},'deepseek'],
    ['flow-live',{...trusted,confirmed:true},'deepseek'],
  ]){
    const response=await call(path,input)
    assert.match(response.headers.get('content-type'),/^application\/x-ndjson/)
    assert.deepEqual((await response.text()).trim().split('\n').map(line=>JSON.parse(line)),[
      {type:'node_start',id:'agent'}, {type:'result',data:{mode,action:input.action}},
    ])
  }
})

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
    assert.equal(state.modules.length,6)
    const forms=state.modules.find(mod=>mod.id==='langgraph-builder').actions
    assert.deepEqual(forms.map(action=>action.id),['plan','save-openai','save-deepseek','check','remove-openai','remove-deepseek'])
    for (const form of forms.filter(action=>action.id.startsWith('save-'))) {
      const field=form.fields.find(input=>input.name==='api_key')
      assert.equal(field.type,'password')
      assert.equal(field.initial,'')
      assert.equal(form.initial,false)
    }
    assert.deepEqual(forms[2].fields.find(input=>input.name==='model_id').options,['deepseek-flash','deepseek-v4-pro'])
    assert.ok(!JSON.stringify(state).includes(secret))
    assert.equal((await post('/api/codex/hook',{})).status,404)
    assert.equal((await post('/api/codex/ask',{sessionId,prompt:'ignored'},{origin:'http://localhost:9999'})).status,403)
    assert.equal((await get('/ai-infra/graph-map/sessions/unknown/')).status,404)
    assert.equal((await post('/ai-infra/modules/system-orchestration/sessions',{cwd:root})).status,200)
    const preview=await post('/ai-infra/modules/langgraph-builder/plan',{cwd:root})
    assert.equal(preview.status,200)
    assert.ok((await preview.json()).data.plan_id)
    const settings='/ai-infra/modules/langgraph-builder/'
    for (const asset of ['lab', 'application-camera', 'application-follow', 'application-rag', 'flow', 'diagram', 'lab-style', 'lessons']) {
      assert.equal((await get('/'+asset+'.mjs')).status,200)
    }
    const example={cwd:root,inputs:{action:'lesson',template:'review-team'}}
    assert.equal((await get(settings+'lab')).status,405)
    assert.equal((await post(settings+'lab',example,{origin:'https://example.org'})).status,403)
    assert.equal((await post(settings+'lab',{...example,cwd:tmpdir()})).status,400)
    const lab=await post(settings+'lab',example)
    assert.equal(lab.status,200)
    assert.equal((await lab.json()).data.demo.normal.at(-1).interrupt.value.revision,2)
    assert.equal((await post(settings+'mentor',example)).status,400)
    for(const [provider,model_id] of [['openai','gpt-4.1-mini'],['deepseek','deepseek-flash']]){
      const inputs={name:'example',model_id,api_key:'sk-local-example-for-tests-'+provider}
      const save=(values,extra)=>post(settings+'save-'+provider,{cwd:root,inputs:values},extra)
      const state=async()=> (await post(settings+'flow-provider',{cwd:root,inputs:{name:'example',provider}})).json()
      const empty=provider==='deepseek'?{configured:false,source:null}:{configured:false}
      assert.deepEqual(await state(),{data:empty})
      assert.equal((await save(inputs,{origin:'https://example.org'})).status,403)
      assert.equal((await save({...inputs,name:'../other'})).status,400)
      const saved=await save(inputs)
      assert.equal(saved.status,200)
      assert.ok(!(await saved.text()).includes(inputs.api_key))
      assert.deepEqual(await state(),{data:provider==='deepseek'?{configured:true,source:'agent'}:{configured:true}})
      assert.ok(!JSON.stringify(await data('/api/codex/state')).includes(inputs.api_key))
      assert.equal((await get(settings+'save-'+provider)).status,405)
      assert.equal((await post(settings+'remove-'+provider,{cwd:root,inputs:{name:'example'}})).status,200)
      assert.deepEqual(await state(),{data:empty})
    }
    const shared={model_id:'deepseek-v4-pro',api_key:'fixture-user-deepseek'}
    const settingsCall=(id,inputs={},extra={})=>post(settings+id,{cwd:root,inputs},extra)
    const sharedStatus=async()=> (await settingsCall('default-deepseek')).json()
    const keyStatus=async (name,provider='deepseek')=> (await settingsCall('flow-provider',{name,provider})).json()
    assert.deepEqual(await sharedStatus(),{data:{configured:false}})
    assert.equal((await settingsCall('save-default-deepseek',shared,{cookie:''})).status,403)
    assert.equal((await settingsCall('save-default-deepseek',shared,{origin:'https://example.org'})).status,403)
    assert.equal((await settingsCall('save-default-deepseek',{...shared,name:'other'})).status,400)
    assert.equal((await settingsCall('default-deepseek',shared)).status,400)
    assert.equal((await settingsCall('save-deepseek',{...shared,name:''})).status,400)
    assert.deepEqual(await sharedStatus(),{data:{configured:false}})
    const publicSettings={data:{configured:true,model_id:shared.model_id}}
    assert.deepEqual(await (await settingsCall('save-default-deepseek',shared)).json(),publicSettings)
    assert.deepEqual(await sharedStatus(),publicSettings)
    for (const name of ['example','new-agent']) {
      assert.deepEqual(await keyStatus(name),{data:{configured:true,source:'default'}})
    }
    assert.deepEqual(await keyStatus('example','openai'),{data:{configured:false}})
    assert.ok(!JSON.stringify(await data('/api/codex/state')).includes(shared.api_key))
    assert.equal((await settingsCall('remove-default-deepseek')).status,400)
    assert.deepEqual(await sharedStatus(),publicSettings)
    assert.equal((await settingsCall('save-deepseek',{...shared,name:'example',api_key:'fixture-override'})).status,200)
    assert.deepEqual(await keyStatus('example'),{data:{configured:true,source:'agent'}})
    assert.deepEqual(await (await settingsCall('remove-default-deepseek',{confirmed:true})).json(),{data:{configured:false}})
    assert.deepEqual(await keyStatus('new-agent'),{data:{configured:false,source:null}})
    assert.deepEqual(await keyStatus('example'),{data:{configured:true,source:'agent'}})
    assert.equal((await post('/ai-infra/modules/langgraph-builder/create',{cwd:root})).status,400)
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
