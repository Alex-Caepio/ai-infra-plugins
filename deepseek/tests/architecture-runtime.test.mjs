import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {createRuntimeArchitecture} from '../module-ui/architecture-runtime.mjs'

const empty = {nodes:[],edges:[]}
const edge = (source,target,kind='edge')=>({source,target,kind})
const node = id=>({id,label:id})
const declaration = (nodes,edges=[],scope=[])=>({type:'runtime_graph',scope,graph:{nodes,edges}})
const start = (node,id,sources,scope=[])=>({type:'node_start',node,task_id:id,sources,scope})
const end = (node,id,scope=[])=>({type:'node_end',node,task_id:id,scope})
const call = (call_kind,node,name,id,scope=[])=>({type:'call_start',call_kind,node,name,call_id:id,scope})
const result = id=>({type:'call_end',call_id:id})
const find = (graph,source,target)=>graph.edges.find(e=>e.source===source && e.target===target)
const has = (summary,id)=>summary.patterns.some(p=>p.id===id)

test('self-contained reducer overlays runtime declarations and real commands without editing the source diagram',()=>{
  const runtime = runInNewContext('('+createRuntimeArchitecture.toString()+')()')
  const staticGraph = {nodes:[{...node('gate'),role:'guard'},node('known')],
    edges:[{...edge('gate','known'),index:8,label:'branch'}]}
  const original = structuredClone(staticGraph)
  runtime.record(declaration([node('gate'),node('known'),node('new')],
    [edge('gate','known'),edge('gate','new','conditional')]))
  runtime.record(start('gate','g',['__start__']))
  runtime.record(end('gate','g'))
  runtime.record(start('new','z',['gate']))
  runtime.record(end('new','z'))
  runtime.record(start('dynamic','d',['new']))
  const view = runtime.project(staticGraph)
  assert.deepEqual(staticGraph,original)
  assert.equal(view.nodes[0].role,'guard')
  assert.equal(view.nodes[2].runtime.added,true)
  assert.equal(view.edges[0].index,8)
  assert.equal(view.edges[0].label,'branch')
  assert.equal(view.edges[0].runtime.observed,false)
  assert.equal(find(view,'gate','new').runtime.observed,true)
  assert.equal(find(view,'new','dynamic').runtime.observed,true)
  assert.equal(view.nodes.find(n=>n.id==='dynamic').runtime.status,'running')
  assert.ok(has(runtime.summary(),'router'))
})

test('model offers do not count as calls, and an executed tool belongs to its ToolNode',()=>{
  const r=createRuntimeArchitecture()
  r.record(declaration([node('agent'),{...node('exec'),role:'tools',tools:['Calculator','unused']}],
    [edge('agent','exec','conditional'),edge('exec','agent')]))
  r.record(start('agent','a',['__start__']))
  r.record({...call('model','agent','DeepSeek','m',['agent:a']),tools:['Calculator','unused','extra']})
  r.record(result('m'))
  r.record(end('agent','a'))
  r.record({type:'state'})
  assert.equal(r.summary().calls,0)
  assert.equal(r.summary().tools.length,3)
  assert.equal(find(r.project(empty),'exec','@tool:Calculator').runtime.observed,false)
  r.record(start('exec','e',['agent']))
  const c={...call('tool','exec','Calculator','c',['exec:e']),time_ms:11,args:{private:'ignore-this'}}
  r.record(c)
  assert.equal(r.record(c),false)
  assert.equal(r.summary().tools[0].status,'running')
  r.record({...result('c'),time_ms:29,output:'ignore-this'})
  r.record(end('exec','e'))
  r.record({type:'state'})
  r.record(start('agent','a2',['exec']))
  r.record(call('model','agent','DeepSeek','m2',['agent:a2']))
  r.record(result('m2'))
  r.record(end('agent','a2'))
  r.record({type:'result',data:{status:'completed'}})
  const data=r.summary(), view=r.project(empty)
  assert.deepEqual(data.scopes,[[]])
  assert.deepEqual(data.visited,['agent','exec'])
  assert.equal(data.models,2)
  assert.equal(data.calls,1)
  assert.equal(data.tools[0].lastMs,18)
  assert.equal(data.tools[0].status,'completed')
  assert.ok(has(data,'react') && has(data,'cycle') && has(data,'tool-calling'))
  assert.equal(data.tools[1].called,false)
  assert.equal(find(view,'exec','@tool:Calculator').runtime.count,1)
  assert.equal(find(view,'agent','@tool:Calculator'),undefined)
  assert.equal(view.nodes.filter(n=>n.runtime.tool).length,3)
  assert.ok(!JSON.stringify([view,data]).includes('ignore-this'))
  assert.ok(!r.project(empty,[],{tools:false}).nodes.some(n=>n.runtime.tool))
})

test('parallel tasks keep their barriers and aliases, ambiguous destinations stay unmarked',()=>{
  const r=createRuntimeArchitecture()
  const base={nodes:[...['fork','left','right','done'].map(node),{...node('join:1'),parents:['left','right']}],
    edges:[edge('left','join:1'),edge('right','join:1'),edge('join:1','done'),
      {...edge('fork','right'),label:'a'}, {...edge('fork','right'),label:'b'}]}
  for(const name of ['left','right']){
    r.record(start(name,name,['fork']))
    r.record(end(name,name))
  }
  r.record({type:'state'})
  r.record(start('done','d',['left','right']))
  const view=r.project(base)
  assert.ok(has(r.summary(),'parallel'))
  assert.equal(find(view,'left','right'),undefined)
  assert.equal(find(view,'left','done'),undefined)
  assert.equal(find(view,'right','join:1').runtime.count,1)
  assert.equal(find(view,'join:1','done').runtime.count,1)
  assert.equal(find(view,'fork','right').runtime,undefined)
  assert.equal(find(view,'fork','left').runtime.observed,true)
})

test('functional tasks stay in their parent graph even though the callback namespace includes the caller',()=>{
  const r=createRuntimeArchitecture()
  r.record({...start('main','a',['__start__']),step:0,triggers:['__start__']})
  r.record({...start('inner','b',[]),step:0,triggers:['__pregel_push']})
  r.record(call('tool','inner','lookup','c',['main:a','inner:b']))
  r.record(result('c'))
  r.record({...end('inner','b'),sources:['main'],step:0})
  r.record({...end('main','a'),step:0})
  r.record({type:'state'})
  assert.deepEqual(r.summary().scopes,[[]])
  assert.ok(has(r.summary(),'functional') && !has(r.summary(),'parallel'))
  assert.equal(find(r.project(empty),'main','inner').runtime.observed,true)
  assert.equal(find(r.project(empty),'inner','@tool:lookup').runtime.count,1)
})

test('nested namespace and attempt isolation, in-flight errors, callback deduplication and recovery',()=>{
  const r=createRuntimeArchitecture()
  const a=['team:first'], b=['team:second']
  r.record({...start('agent','t',[],a),seq:1,persistedAttempt:1})
  r.record({...call('tool','agent','search','c',[...a,'agent:t']),seq:2,persistedAttempt:1})
  r.record({...result('c'),error:'RuntimeError',seq:3,persistedAttempt:1})
  assert.equal(r.record({...start('other','other',[],a),seq:1,persistedAttempt:1}),false)
  r.record({...end('agent','t',a),interrupted:true})
  r.record({type:'attempt_start',persistedAttempt:2,seq:1})
  r.record({...start('agent','t',[],b),seq:2,persistedAttempt:2})
  r.record(call('tool','agent','search','c',[...b,'agent:t']))
  r.finish('stopped')
  assert.deepEqual(r.summary().scopes,[[],a,b])
  assert.equal(r.summary().calls,0)
  assert.equal(r.summary().children.length,2)
  assert.ok(has(r.summary(),'subgraph'))
  assert.ok(has(r.summary(a),'human-in-the-loop'))
  assert.equal(r.summary(a).tools[0].status,'failed')
  assert.equal(r.summary(b).tools[0].status,'stopped')
  assert.deepEqual(r.summary(a).visited,['agent'])
})

test('branch projection uses only the chosen steps, including inherited tool calls',()=>{
  const r=createRuntimeArchitecture()
  r.record(declaration([node('ask'),node('exec')],[edge('ask','exec','conditional'),edge('exec','ask')]))
  r.record(start('later','t',['ask']))
  r.record(call('tool','later','different','d'))
  const task=(node,tools=[])=>({kind:'nodes',tasks:[{node,tools,status:'completed'}]})
  const steps=[task('ask'),task('exec',[{name:'Calculator'}]),{kind:'fork',tasks:[]},task('ask')]
  const view=r.project(empty,[],{steps})
  assert.equal(view.nodes.find(n=>n.id==='ask').runtime.count,2)
  assert.equal(find(view,'exec','@tool:Calculator').runtime.count,1)
  assert.equal(view.nodes.some(n=>n.id==='later'||n.label==='different'),false)
  assert.equal(find(view,'exec','ask').runtime.observed,true)
  assert.equal(r.project(view).nodes.filter(n=>n.label==='Calculator').length,1)
})

test('bounded input, malformed callback names and a collision with a real node',()=>{
  const r=createRuntimeArchitecture()
  r.record(declaration([{id:'@tool:x'}, {id:'tools',tools:['x','bad\nname']},null]))
  r.record({type:'node_start',node:'bad\0name'})
  r.record({...start('tools','t',[]),scope:'not-an-array'})
  r.record(call('tool','tools','x','c'))
  r.record(declaration(Array.from({length:500},(_,i)=>node('n'+i))))
  const view=r.project(empty)
  assert.ok(r.summary().truncated)
  assert.ok(view.nodes.length<=241)
  assert.equal(view.nodes.length,new Set(view.nodes.map(n=>n.id)).size)
  assert.ok(!JSON.stringify(view).includes('bad'))
  assert.equal(view.nodes.find(n=>n.runtime?.tool).label,'x')
})

test('nested handoff registration and actual delegation are distinct',()=>{
  const r=createRuntimeArchitecture()
  r.record(start('lead','a',['__start__']))
  r.record(declaration([{id:'tools',tools:['transfer_to_team']}],[],['lead:a']))
  assert.ok(!has(r.summary(),'supervisor'))
  r.record(call('tool','tools','transfer_to_team','h',['lead:a','tools:b']))
  r.record(result('h'))
  r.record(end('lead','a'))
  r.record(start('team','c',['lead']))
  r.record(declaration([node('lead2'),node('expert')],[edge('lead2','expert'),edge('expert','lead2')],['team:c']))
  const nested=['team:c','lead2:d']
  r.record(declaration([{id:'tools',tools:['transfer_to_expert']}],[],nested))
  r.record(end('team','c'))
  r.record(start('lead','e',['team']))
  assert.ok(has(r.summary(),'supervisor'))
  assert.equal(r.summary().patterns.find(p=>p.id==='hierarchical-supervisor').evidence,'bindings')
  assert.equal(r.summary(nested).calls,0)
  assert.equal(find(r.project(empty,['team:c']),'lead2','expert').runtime.observed,false)
})

test('only completed linear paths count as sequential and terminal-only choices do not create routers',()=>{
  const r=createRuntimeArchitecture()
  r.record(declaration([node('a'),node('b')],[edge('__start__','a'),edge('a','b'),edge('b','__end__','conditional')]))
  for(const [prev,current] of [['__start__','a'],['a','b']]){
    r.record(start(current,current,[prev]))
    r.record(end(current,current))
    r.record({type:'state'})
  }
  assert.ok(!has(r.summary(),'sequential'))
  r.finish('completed')
  assert.ok(has(r.summary(),'sequential') && !has(r.summary(),'router'))
})

test('Classic RAG requires a completed model on the retrieval path and a matching citation',()=>{
  for (const [source,model,cited,expected] of [
    ['search',true,'c1',true],['search',false,'c1',false],['search',true,'c8',false],['other',true,'c1',false],
  ]) {
    const runtime=createRuntimeArchitecture()
    runtime.record(start('search','s',['__start__']))
    runtime.record({...end('search','s'),update:{index_version:'rules@1',status:'found',context_ids:['c1'],hits:[{chunk_id:'c1'}]}})
    runtime.record({type:'state'})
    runtime.record(start('answer','a',[source]))
    if(model){
      runtime.record(call('model','answer','chat','m'))
      runtime.record(result('m'))
    }
    runtime.record({...end('answer','a'),update:{citations:[cited]}})
    assert.equal(has(runtime.summary(),'rag'),expected)
  }
})

const binding={retrieve:'search',answer:'answer',clarify:'clarify'}
const ragFlow=()=>declaration(Object.values(binding).map(node),
  [edge('search','answer','conditional'),edge('search','clarify','conditional')])
const found={index_version:'private@1',status:'found',context_ids:['c1'],
  hits:[{chunk_id:'c1',text:'private passage'}],citations:[]}
const liveRag=(runtime,scope=[])=>runtime.summary(scope,binding).patterns.find(p=>p.id==='rag')
const agentic={...binding,strategy:'agentic',decide:'choose',refine:'rewrite'}
const agenticPattern=(r,scope=[])=>r.summary(scope,agentic).patterns.find(p=>p.id==='agentic-rag')
const pick=(r,decision='search',id='d')=>{
  r.record(start('choose',id,['__start__']))
  assert.equal(agenticPattern(r).evidence,'deciding')
  r.record({...call('model','choose','chat','m'+id),tools:['search_knowledge']})
  r.record(result('m'+id))
  r.record({...end('choose',id),update:{rag_decision:decision,status:decision==='direct'?'direct':'pending',
    rag_query:'private question',rag_call_id:'private request'}})
  r.record({type:'state'})
}

test('Agentic RAG distinguishes direct answers from invoking a registered search tool',()=>{
  const r=createRuntimeArchitecture()
  r.record(declaration(['choose','rewrite','answer','search','clarify'].map(node),
    [edge('choose','answer','conditional'),edge('choose','search','conditional')]))
  assert.equal(agenticPattern(r),undefined)
  pick(r,'direct')
  assert.deepEqual(agenticPattern(r),{id:'agentic-rag',nodes:['choose'],evidence:'direct',confidence:'high'})
  r.record(start('answer','a',['choose']))
  r.record({...end('answer','a'),update:{text:'private',status:'answered_direct',citations:[]}})
  const info=r.summary([],agentic)
  assert.equal(info.patterns[0].id,'agentic-rag')
  assert.deepEqual(info.patterns[0].nodes,['choose','answer'])
  assert.equal(info.patterns[0].evidence,'direct')
  assert.equal(info.tools[0].registered,true)
  assert.equal(info.tools[0].called,false)
  assert.equal(info.calls,0)
  assert.ok(!has(info,'rag'))
  assert.ok(!has(r.summary(),'agentic-rag'))
  assert.equal(agenticPattern(r,['other:1']),undefined)
  assert.ok(!JSON.stringify(info).includes('private'))
})

test('Agentic RAG tracks a retry and only confirms citations after a successful tool and model call',()=>{
  for(const failed of [false,true]){
    const r=createRuntimeArchitecture()
    pick(r)
    assert.equal(agenticPattern(r).evidence,'search')
    assert.equal(r.summary().calls,0)
    for (const id of ['s','t']) {
      r.record(start('search',id,[id==='s'?'choose':'rewrite']))
      r.record(call('tool','search','search_knowledge','tool'+id))
      assert.equal(agenticPattern(r).evidence,'retrieving')
      r.record({...result('tool'+id),error:failed&&id==='t'})
      if(id==='s'){
        r.record({...end('search',id),update:{index_version:'v1',status:'empty',context_ids:[],hits:[]}})
        assert.equal(agenticPattern(r).evidence,'empty')
        r.record(start('rewrite','rw',['search']))
        assert.equal(agenticPattern(r).evidence,'refining')
        r.record({...end('rewrite','rw'),update:{rag_decision:'search',status:'pending'}})
        assert.equal(agenticPattern(r).evidence,'search')
      }else r.record({...end('search',id),update:found})
    }
    assert.equal(agenticPattern(r).evidence,'found')
    r.record(start('answer','a',['search']))
    r.record(call('model','answer','chat','answer'))
    r.record(result('answer'))
    r.record({...end('answer','a'),update:{citations:['c1']}})
    const info=r.summary([],agentic)
    assert.equal(info.patterns[0].evidence,'citations')
    assert.equal(info.patterns[0].confidence,failed?'medium':'high')
    assert.equal(info.patterns[0].nodes.includes('@tool:search_knowledge'),!failed)
    assert.equal(info.tools[0].count,2)
    assert.ok(!JSON.stringify(info).includes('private'))
    pick(r,'direct','next')
    assert.deepEqual(agenticPattern(r).nodes,['choose'])
    assert.equal(agenticPattern(r).evidence,'direct')
    assert.ok(!has(r.summary([],agentic),'rag'))
  }
})

test('a managed interrupt separates the first miss from the human search or cancellation',()=>{
  for(const cancelled of [false,true]){
    const r=createRuntimeArchitecture()
    const stage=()=>r.summary([],{...agentic,interactive:true}).patterns.find(p=>p.id==='agentic-rag')?.evidence
    pick(r)
    r.record(start('search','s',['choose']))
    r.record({...end('search','s'),update:{index_version:'v1',status:'empty',context_ids:[],hits:[]}})
    r.record(start('clarify','c',['search']))
    r.record({...end('clarify','c'),interrupted:true})
    r.record({type:'interrupt',node:'clarify',value:{kind:'rag_clarification',question:'private'}})
    r.record({type:'result',data:{status:'waiting'}})
    assert.equal(stage(),'waiting')
    r.record({type:'attempt_start',attempt:2})
    r.record(start('clarify','c',['search']))
    const update=cancelled?{rag_decision:'cancelled',status:'cancelled'}:
      {rag_decision:'search',status:'pending',rag_clarification:'private'}
    r.record({...end('clarify','c'),update})
    assert.equal(stage(),cancelled?'cancelled':'search')
    if(!cancelled){
      r.record(start('search','s2',['clarify']))
      r.record({...end('search','s2'),update:found})
      assert.equal(stage(),'found')
    }
    assert.ok(!JSON.stringify(r.summary([],agentic)).includes('private'))
  }
})

test('agentic decision evidence requires the managed callback binding and a consistent result',()=>{
  const r=createRuntimeArchitecture()
  r.record(start('choose','d',['__start__']))
  r.record({...end('choose','d'),update:{rag_decision:'search',status:'direct'}})
  assert.equal(agenticPattern(r),undefined)
  r.record(start('rewrite','rw',['search']))
  r.record({...end('rewrite','rw'),update:{rag_decision:'clarify',status:'empty'}})
  r.record(start('clarify','e',['rewrite']))
  assert.equal(agenticPattern(r).evidence,'empty')
  assert.ok(agenticPattern(r).nodes.includes('clarify'))
  assert.equal(r.summary().calls,0)
  assert.equal(liveRag(r),undefined)
})

test('a managed search is visible during retrieval and generation, but confirmation needs a cited model response',()=>{
  const r=createRuntimeArchitecture()
  r.record(ragFlow())
  assert.equal(liveRag(r),undefined)
  r.record(start('search','s',['__start__']))
  assert.deepEqual(liveRag(r),{id:'rag',nodes:['search'],confidence:'medium',evidence:'retrieving'})
  r.record({...end('search','s'),update:found})
  assert.equal(liveRag(r).evidence,'found')
  r.record({type:'state'})
  r.record(start('answer','a',['search']))
  r.record(call('model','answer','chat','m',['answer:a']))
  assert.ok(has(r.summary(),'router'))
  assert.ok(!has(r.summary(),'rag'))
  const live=r.summary([],binding)
  assert.deepEqual(live.patterns[0],{id:'rag',nodes:['search','answer'],confidence:'medium',evidence:'found'})
  assert.ok(!JSON.stringify(live).includes('private'))
  r.record(result('m'))
  assert.equal(liveRag(r).evidence,'found')
  r.record({...end('answer','a'),update:{citations:['c1']}})
  assert.deepEqual(liveRag(r),{id:'rag',nodes:['search','answer'],confidence:'high',evidence:'citations'})
  assert.ok(has(r.summary(),'rag'))
  r.record(start('search','next',['answer']))
  assert.equal(liveRag(r).evidence,'retrieving')
})

test('empty retrieval identifies a managed clarification branch without attributing a model call',()=>{
  const r=createRuntimeArchitecture()
  r.record(ragFlow())
  r.record(start('search','s',['__start__']))
  r.record({...end('search','s'),update:{index_version:'v1',status:'empty',context_ids:[],hits:[]}})
  r.record({type:'state'})
  r.record(start('clarify','c',['search']))
  r.record(end('clarify','c'))
  r.finish('completed')
  const data=r.summary([],binding)
  assert.deepEqual(data.patterns[0],{id:'rag',nodes:['search','clarify'],confidence:'medium',evidence:'empty'})
  assert.equal(data.models,0)
  assert.ok(has(data,'router'))
  assert.ok(!has(r.summary(),'rag'))
})

test('a failed call or a wrong citation keeps retrieval provisional',()=>{
  for(const failed of [false,true]){
    const r=createRuntimeArchitecture()
    r.record(start('search','s',['__start__']))
    r.record({...end('search','s'),update:found})
    r.record(start('answer','a',['search']))
    r.record(call('model','answer','chat','m'))
    r.record({...result('m'),error:failed})
    r.record({...end('answer','a'),update:{citations:[failed?'c1':'other']}})
    assert.equal(liveRag(r).evidence,'found')
    assert.equal(liveRag(r).confidence,'medium')
    assert.ok(!has(r.summary(),'rag'))
  }
})

test('a router, mismatched source ids, and another invocation do not provide managed retrieval evidence',()=>{
  for(const update of [undefined, {...found,hits:[]}, {...found,status:'empty'},
    {...found,context_ids:['wrong']}, {...found,index_version:''}, {...found,context_ids:['c1','c1']}]) {
    const r=createRuntimeArchitecture()
    r.record(ragFlow())
    r.record(start('search','s',['__start__']))
    r.record({...end('search','s'),update})
    r.record(start('answer','a',['search']))
    assert.equal(liveRag(r),undefined)
    assert.ok(has(r.summary([],binding),'router'))
  }
  const r=createRuntimeArchitecture()
  r.record(start('search','s',[],['agent:x']))
  assert.equal(liveRag(r),undefined)
  r.record({...end('search','s',['agent:x']),error:'aborted',update:found})
  assert.equal(liveRag(r,['agent:x']),undefined)
})
