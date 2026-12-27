// Read only already persisted toolkit runs. Never submit, retry or resume a job.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'
import {createRuntimeArchitecture} from '../../../../deepseek/module-ui/architecture-runtime.mjs'
import {createApplicationReplay} from '../../../../deepseek/module-ui/application-replay.mjs'

const [directory,executable='plugins/ai-infra-mod/bin/langgraph-builder']=process.argv.slice(2)
assert.ok(directory && process.env.XDG_STATE_HOME,'Set XDG_STATE_HOME to the isolated test profile and specify a staged project')
const project=resolve(directory)
function run(...args){
  const payload=args.pop()
  const output=execFileSync(resolve(executable),args,{input:JSON.stringify(payload),maxBuffer:5*1024*1024})
  return JSON.parse(output)
}
const inspect=run('project-inspect','--project',project,'--backend','ast','--json',null)
const registry=new Map(inspect.graphs.flatMap(g=>(g.registry_ids||[]).map(id=>[id,g])))
assert.equal(registry.size,10)
const db=(action,fields={})=>run('application-db','--project',process.cwd(),{action,project,...fields})
const jobs=db('list').runs.filter(row=>row.mode==='deepseek'&&row.revision===inspect.revision)
const totals=()=>({runs:0,events:0,nodes:0,models:0,tools:0,failures:0})
const report={project:'agent-service-toolkit',revision:inspect.revision,
  fixtures:['local handbook for Bedrock and Chroma','in-memory FastMCP for GitHub','offline web search','no external guard classifier'],
  allAttempts:totals(),latestSuccessful:totals(),agents:{}}
function sum(total,row){
  for(const key of Object.keys(total))total[key]+=row[key]
}
const expected={
 'chatbot':'functional','research-assistant':'react','rag-assistant':'react','interrupt-agent':'human-in-the-loop',
 'command-agent':'router','bg-task-agent':'sequential','github-mcp-agent':'react','knowledge-base-agent':'sequential',
 'langgraph-supervisor-agent':'supervisor','langgraph-supervisor-hierarchy-agent':'hierarchical-supervisor',
}
for(const [id,g] of registry){
  for (const job of jobs.filter(x=>x.graph_id===g.id)){
    const runtime=createRuntimeArchitecture(),history=createApplicationReplay()
    const rows=[]
    let cursor=0,page
    do{
      page=db('events',{run_id:job.run_id,after:cursor})
      for (const row of page.events){
        const e={...row.event,persistedAttempt:row.attempt}
        rows.push(e)
        runtime.record(e)
        history.record(e)
      }
      cursor=page.cursor
    }while(page.more)
    const counts={runs:1,events:rows.length,nodes:history.counts.nodes,models:history.counts.model,tools:history.counts.tool,failures:Number(job.status!=='completed')}
    sum(report.allAttempts,counts)
    if(job.status!=='completed'||report.agents[id])continue
    for(const kind of ['node','call']){
      const ids=phase=>rows.filter(e=>e.type===kind+'_'+phase).map(e=>[e.persistedAttempt,e.call_id||e.task_id]).sort()
      assert.deepEqual(ids('start'),ids('end'),id+' missing '+kind+' end')
    }
    assert.equal(rows.at(-1).data.status,'completed')
    const model=rows.find(e=>e.type==='run_start').model
    assert.match(model,/^deepseek-/)
    assert.equal(counts.models>0,id!=='command-agent',id)
    const names=rows.filter(e=>e.type==='call_start'&&e.call_kind==='model').map(e=>e.name)
    assert.ok(names.every(name=>name==='SelectedDeepSeek'))
    assert.ok(!rows.some(e=>e.type==='call_end'&&e.error))
    const scopes=runtime.summary().scopes.map(scope=>{
      const s=runtime.summary(scope)
      assert.ok(!s.truncated)
      return {invocation:scope.map(segment=>segment.replace(/:[^:]+$/,'')),models:s.models,visits:s.visited,
        observed:s.edges.filter(e=>e.observed).map(e=>[e.source,e.target,e.count]),
        patterns:s.patterns.map(({id,confidence,evidence})=>({id,confidence,evidence})),
        tools:s.tools.map(({name,count,registered,status})=>({name,count,registered,status}))}
    })
    assert.ok(scopes[0].patterns.some(p=>p.id===expected[id]),id)
    assert.equal(scopes.reduce((n,s)=>n+s.models,0),counts.models)
    assert.equal(scopes.flatMap(s=>s.tools).reduce((n,t)=>n+t.count,0),counts.tools)
    const called=rows.filter(e=>e.type==='call_start'&&e.call_kind==='tool').map(e=>e.name)
    const tool={'research-assistant':'Calculator','rag-assistant':'Database_Search','github-mcp-agent':'get_repository'}[id]
    if(tool)assert.ok(called.includes(tool),id)
    const interrupts=rows.filter(e=>e.type==='interrupt').length
    if(id==='interrupt-agent')assert.ok(job.attempt>1&&interrupts>0)
    sum(report.latestSuccessful,counts)
    report.agents[id]={status:job.status,model,attempts:job.attempt,interrupts,staticPattern:g.architecture.primary,counts,called,scopes}
  }
  assert.ok(report.agents[id],id+' has no complete run')
}
console.log(JSON.stringify(report,null,2))
