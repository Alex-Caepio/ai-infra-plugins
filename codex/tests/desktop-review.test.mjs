import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createContext } from '../context.mjs'
import { createCodexEvents } from '../events.mjs'
import { installNative } from '../native.mjs'
import { createReviewTaskManager } from '../../deepseek/graph-ui/review-task.mjs'

// An independent app-server sees only what Codex has persisted, not Graph
// Map's session cache. This client makes one request at a time.
function observer(root,env) {
  const child=spawn('codex',['app-server','--stdio'],{cwd:root,env,stdio:['pipe','pipe','ignore']})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const closed=once(child,'close')
  let serial=0
  async function request(method,params) {
    const id=++serial
    child.stdin.write(JSON.stringify({id,method,params})+'\n')
    for (;;) {
      const {value,done}=await lines.next()
      assert.ok(!done,'Codex observer disconnected')
      const message=JSON.parse(value)
      if (message.id!==id || message.method) continue
      if (message.error) throw new Error(message.error.message)
      return message.result
    }
  }
  return {request,async initialize(){
    await request('initialize',{clientInfo:{name:'graph_map_observer',version:'1'},capabilities:{experimentalApi:true}})
    child.stdin.write('{"method":"initialized","params":{}}\n')
  },async close(){child.kill();await closed}}
}

for (const assigned of [false,true]) test('a second Codex client sees and resumes a review for '+(assigned?'an explicitly assigned chat':'a Desktop chat grouped by folder'),
  {timeout:30000},async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'codex desktop ')))
  const root=join(directory,'project'), home=join(directory,'home')
  const env={PATH:process.env.PATH,HOME:home,CODEX_HOME:home}
  const release=Promise.withResolvers()
  let client,events,context,native,tasks,provider
  t.after(async()=>{
    release.resolve()
    await tasks?.dispose()
    await native?.close()
    await context?.close()
    events?.close()
    await client?.close()
    provider?.close()
    await rm(directory,{recursive:true,force:true})
  })
  await Promise.all([mkdir(home),mkdir(root)])
  const version=spawnSync('codex',['--version'],{cwd:root,env,encoding:'utf8'}).stdout
  const match=version?.match(/codex-cli (\d+)\.(\d+)/)
  if (!match || (+match[1]===0 && +match[2]<179)) return t.skip('Requires Codex CLI 0.179+')

  // Loopback Responses fixture. The first request asks for the assigned
  // report. Only a successful tool result contains the full review ID.
  const record={reviewId:randomUUID(),sourceTurnSeq:0}
  let requests=0
  provider=createServer(async (req,res)=>{
    if (req.method!=='POST' || !req.url.endsWith('/responses')) {res.writeHead(404).end();return}
    let body=''
    for await (const chunk of req) body+=chunk
    const id='response'+(++requests)
    const text=body.includes('Follow-up question')?'Follow-up answer':body.includes(record.reviewId)?'Review complete':'Missing report'
    const item=requests===2
      ? {type:'function_call',name:'graph_review_task_report',call_id:'call_report',arguments:'{}'}
      : {type:'message',role:'assistant',id:'message'+requests,content:[{type:'output_text',text}]}
    res.writeHead(200,{'content-type':'text/event-stream'})
    for (const event of [{type:'response.created',response:{id}},{type:'response.output_item.done',item},
      {type:'response.completed',response:{id,usage:{input_tokens:2,output_tokens:2,total_tokens:4}}}])
      res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n')
    res.end()
  })
  provider.listen(0,'127.0.0.1')
  await once(provider,'listening')
  await writeFile(join(home,'config.toml'),`model_provider="fixture"
model="gpt-5"
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:${provider.address().port}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
`)
  client=observer(root,env)
  await client.initialize()
  const {request}=client
  const {project}=await request('project/create',{name:'Review project',roots:[{path:root}],idempotencyKey:randomUUID()})
  // Desktop can group by cwd while the CLI registry still has a matching
  // project. A guessed CLI ID makes the new thread disappear from that group.
  const projectId=assigned?project.id:null
  const {thread:source}=await request('thread/start',{cwd:root,projectId,approvalPolicy:'never',sandbox:'read-only'})
  record.sourceSessionId=source.id
  await request('turn/start',{threadId:source.id,input:[{type:'text',text:'Workspace chat',text_elements:[]}]})
  await t.waitFor(async()=>{
    const {data}=await request('thread/turns/list',{threadId:source.id})
    assert.equal(data[0]?.status,'completed')
  },{timeout:8000})
  events=createCodexEvents({root,stateDirectory:join(home,'state')})
  context=createContext(root,events)
  native=installNative(context.ctx,{root,events,emit:context.emit,env})
  tasks=createReviewTaskManager(context.ctx)
  events.ensureSession(source.id)
  let executing=false
  const scheduled=await tasks.schedule({project:{root},record,signal:t.signal,update(){},
    async execute(){executing=true;await release.promise;return {status:'completed'}}})
  const threadId=scheduled.sessionId
  const turns=async()=> (await request('thread/turns/list',{threadId,sortDirection:'asc'})).data
  await t.waitFor(async()=>{
    assert.ok(executing)
    const {data}=await request('thread/list',{projectId,cwd:root,useStateDbOnly:true})
    assert.deepEqual(new Set(data.map(row=>row.id)),new Set([source.id,threadId]))
    const review=data.find(row=>row.id===threadId)
    assert.equal(review.projectId,projectId)
    assert.match(review.name,/^Code Review #1/)
    assert.match(review.preview,/Code Review/)
    assert.equal(requests,2)
  },{timeout:8000})
  assert.equal(native.chat(threadId).status,'running')
  release.resolve()
  assert.equal((await scheduled.completion).status,'completed')
  await t.waitFor(async()=>{
    assert.equal(native.chat(threadId).status,'completed')
    const [review]=await turns()
    assert.equal(review?.status,'completed')
    assert.equal(review.items.at(-1).text,'Review complete')
  },{timeout:8000})
  await t.waitFor(async()=>{
    const {thread}=await request('thread/resume',{threadId,approvalPolicy:'never',sandbox:'read-only'})
    assert.equal(thread.id,threadId)
  },{timeout:3000})
  await request('turn/start',{threadId,input:[{type:'text',text:'Follow-up question',text_elements:[]}]})
  await t.waitFor(async()=>{
    const history=await turns()
    assert.equal(history[1]?.status,'completed')
    assert.equal(history[1].items.at(-1).text,'Follow-up answer')
  },{timeout:8000})
})
