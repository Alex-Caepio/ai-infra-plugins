import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {createApplicationFollow} from '../module-ui/application-follow.mjs'
import {createRuntimeArchitecture} from '../module-ui/architecture-runtime.mjs'

const graph=(scope,ids)=>({type:'runtime_graph',scope,graph:{
  nodes:ids.map(id=>({id})),edges:ids.slice(1).map((target,i)=>({source:ids[i],target})),
}})
const start=(node,task_id,sources,scope=[])=>({type:'node_start',node,task_id,scope,sources})
const end=(node,task_id,scope=[])=>({type:'node_end',node,task_id,scope})
const done={type:'result',data:{status:'completed'}}
function fixture(){
  const route=createApplicationFollow(createRuntimeArchitecture)
  const record=event=>route.record(event)
  function frameAt(index,base={nodes:[],edges:[]}) {
    const {runtime,frame}=route.view(index)
    const elements=runtime.project(base,frame.scope)
    const {links,active}=route.route(frame,elements)
    return {frame,active:[...active],elements,edges:[...links].map(e=>[e.source,e.target])}
  }
  return {route,record,frameAt}
}

test('frames unfold nested invocations, including a fast tool and its return, with reversible projection',()=>{
  const {route,record,frameAt}=fixture()
  const scope=['research:r'],nested=[...scope,'math:m']
  const all=[graph([],['__start__','research','__end__']),start('research','r',['__start__']),
    graph(scope,['__start__','math','__end__']),start('math','m',['__start__'],scope),
    graph(nested,['__start__','tools','__end__']),start('tools','t',['__start__'],nested),
    {type:'call_start',call_kind:'tool',name:'multiply',scope:[...nested,'tools:t'],node:'tools',call_id:'1'},
    {type:'call_end',call_id:'1'},end('tools','t',nested),end('math','m',scope),end('research','r'),done]
  all.forEach(record)
  assert.deepEqual(Array.from({length:route.length},(_,i)=>frameAt(i).active[0]),
    ['__start__','research','math','tools','@tool:multiply','@tool:multiply','math','research','__end__'])
  assert.deepEqual(frameAt(8).edges,[['research','__end__']])
  assert.deepEqual(frameAt(4).frame.scope,nested)
  assert.deepEqual(frameAt(4).edges,[['tools','@tool:multiply']])
  assert.equal(frameAt(4).elements.nodes.at(-1).runtime.status,'running')
  assert.equal(frameAt(5).elements.nodes.at(-1).runtime.status,'completed')
  assert.ok(!frameAt(3).elements.nodes.some(n=>n.runtime.tool),'no future tools when scrubbing back')
  route.release()
  assert.equal(frameAt(4).elements.nodes.at(-1).runtime.count,1)
  assert.equal(route.runtime.summary(nested).calls,1,'seeking must never mutate the current run')
})

test('siblings do not imply transitions, and join highlights both legs',()=>{
  const {record,frameAt}=fixture()
  ;[start('a','1',['__start__']),start('b','2',['__start__']),end('b','2'),end('a','1'),
    {type:'state'},start('sink','3',['a','b'])].forEach(record)
  assert.deepEqual(frameAt(1).edges,[['__start__','b']])
  const base={nodes:[{id:'barrier',parents:['a','b']}],edges:[
    {source:'a',target:'barrier'},{source:'b',target:'barrier'},{source:'barrier',target:'sink'}]}
  assert.deepEqual(frameAt(2,base).edges.sort(),[['a','barrier'],['b','barrier'],['barrier','sink']])
})

test('live burst keeps a fast scoped tool, late bindings and a reversible history',()=>{
  const {record,route,frameAt}=fixture()
  const scope=['research:r','math:m']
  record(start('tools','t',[],scope))
  record({type:'call_start',call_kind:'tool',name:'multiply',scope:[...scope,'tools:t'],node:'tools',call_id:'1'})
  record({type:'call_end',call_id:'1'})
  record(end('tools','t',scope))
  record(start('model','m',['tools'],scope))
  const live=route.view(route.length-1,true)
  assert.equal(live.frame.node,'model')
  assert.equal(live.lastTool.tool,'multiply')
  assert.equal(live.lastTool.status,'completed')
  assert.deepEqual(live.lastTool.scope,scope)
  assert.equal(live.offset,route.offset)
  record({type:'call_start',call_kind:'model',call_id:'2',node:'model',scope:[...scope,'model:m'],tools:['add']})
  assert.equal(route.length,4)
  assert.ok(live.offset<route.offset,'Bindings change without advancing the cursor')
  assert.ok(!live.runtime.summary(scope).tools.some(t=>t.name==='add'),'A paused projection does not follow new events')
  assert.ok(route.view(3,true).runtime.summary(scope).tools.some(t=>t.name==='add'))
  assert.equal(route.view(0,true).lastTool,undefined,'An old frame must not leak the latest call')
  assert.equal(frameAt(1).frame.status,'running')
  assert.equal(frameAt(2).frame.status,'completed')
  record({type:'attempt_start',attempt:2})
  assert.equal(route.view(3,true).lastTool,undefined)
})

test('two invocations with the same node name keep separate counts and bindings',()=>{
  const {record,frameAt}=fixture()
  for (const id of ['a','b']){
    const scope=['worker:'+id]
    record(start('model',id,['__start__'],scope))
    record({type:'call_start',name:'chat',call_kind:'model',node:'model',call_id:id,tools:[id],scope:[...scope,'model:'+id]})
    record({type:'call_end',call_id:id})
    record(end('model',id,scope))
  }
  assert.equal(frameAt(1).elements.nodes.find(n=>n.runtime.tool).label,'b')
  assert.equal(frameAt(0).elements.nodes.find(n=>n.runtime.tool).label,'a')
  assert.equal(frameAt(1).elements.nodes.find(n=>n.id==='model').runtime.count,1)
})

test('interrupts, duplicate pages and retries never fabricate a successful END',()=>{
  const {record,route,frameAt}=fixture()
  const row={...start('review','1',['__start__']),persistedAttempt:1,seq:1}
  record(row);record(row)
  assert.equal(route.length,1)
  record({...end('review','1'),interrupted:true,seq:2})
  record({type:'result',data:{status:'waiting'},seq:3})
  assert.equal(route.length,2)
  assert.equal(frameAt(route.length-1).frame.status,'waiting')
  record({type:'attempt_start',persistedAttempt:2})
  record({...row,persistedAttempt:2})
  assert.equal(frameAt(route.length-1).elements.nodes.find(n=>n.id==='review').runtime.count,2)
  record({type:'error',error:'failed'})
  const stop=frameAt(route.length-1)
  assert.deepEqual(stop.active,['review'])
  assert.equal(stop.frame.status,'failed')
  assert.ok(!stop.elements.nodes.some(n=>n.id==='__end__'))
})

test('Harness serialization and untrusted values outside route metadata',()=>{
  const route=runInNewContext('('+createApplicationFollow.toString()+')('+createRuntimeArchitecture.toString()+')')
  const invalid=()=>{throw new Error('must not read callback bodies or State')}
  route.record({type:'state',get state(){return invalid()}})
  route.record(start('worker','1',['__start__']))
  route.record({type:'token',get text(){return invalid()}})
  route.record({type:'call_start',node:'worker',call_kind:'tool',name:'calculator',call_id:'t',get args(){return invalid()}})
  route.record({type:'call_end',call_id:'t',get output(){return invalid()}})
  assert.equal(route.length,3)
  assert.equal(route.view(2).frame.tool,'calculator')
})

test('RAG snapshots follow the actual reduced State, pause and rewind without leaking future citations',()=>{
  const {record,route}=fixture()
  const stateAt=(index,live=false)=>route.view(index,live).state
  const binding={retrieve:'retrieve',answer:'answer',clarify:'clarify'}
  const evidence=view=>view.runtime.summary([],binding).patterns.find(p=>p.id==='rag')?.evidence
  const snapshot=(value,before={},changed=Object.keys(value))=>{
    record({type:'state',state:value})
    const state={value,before,changed}
    route.captureState(state)
    return state
  }
  record(graph([],['__start__','retrieve','answer','finish','__end__']))
  const input=snapshot({question:'Can I return this?'})
  record(start('retrieve','r',['__start__']))
  const paused=route.view(1,true)
  assert.equal(paused.state,input)
  assert.equal(evidence(paused),'retrieving')
  const update={index_version:'rules@1',status:'found',context_ids:['c2','c1'],
    hits:[{chunk_id:'c2',doc_id:'A',score:.87},{chunk_id:'c1',doc_id:'B',score:.84}],text:'',citations:[]}
  record({...end('retrieve','r'),update})
  assert.equal(route.view(1,true).state,input,'a node update is not a reduced State')
  const hits=snapshot({...input.value,...update},input.value,Object.keys(update))
  assert.equal(stateAt(1,true),hits)
  assert.equal(paused.state,input,'the paused live snapshot does not change')
  record(start('answer','a',['retrieve']))
  record({type:'call_start',call_kind:'model',node:'answer',call_id:'1',scope:['answer:a']})
  assert.equal(stateAt(2,true),hits)
  assert.equal(evidence(route.view(2,true)),'found')
  record({type:'call_end',call_id:'1'})
  const response={text:'Return your purchase [2].',citations:['c1']}
  record({...end('answer','a'),update:response})
  const answer=snapshot({...hits.value,...response},hits.value,Object.keys(response))
  record(start('finish','f',['answer']))
  record(end('finish','f'))
  snapshot({...answer.value},answer.value,[])
  snapshot({...answer.value},answer.value,[])
  record(done)
  assert.equal(stateAt(4,true),answer,'final duplicates preserve the last diff')
  assert.equal(stateAt(4),answer)
  assert.equal(stateAt(2),answer)
  assert.equal(evidence(route.view(2)),'citations')
  assert.equal(stateAt(1,true),hits)
  assert.equal(evidence(route.view(1)),'found')
  assert.deepEqual(stateAt(1).value.citations,[])
  assert.equal(stateAt(0),input)
  assert.equal(evidence(route.view(0)),undefined)
  route.release()
  assert.equal(stateAt(1),hits)
})

test('only bounded RAG references reach the architecture projection',()=>{
  const rows=[]
  const route=createApplicationFollow(visit=>visit?createRuntimeArchitecture(visit):{record:event=>rows.push(event)})
  route.record(start('retrieve','r',['__start__']))
  route.record({...end('retrieve','r'),update:{index_version:'private',context_ids:['c1'],status:'found',
    hits:[{chunk_id:'c1',doc_id:'private',text:'private'}]}})
  route.record({type:'state',state:{question:'private'}})
  route.captureState({value:{question:'private'},changed:['question']})
  route.record(start('answer','a',['retrieve']))
  route.record({...end('answer','a'),update:{text:'private',citations:['c1']}})
  route.record({...end('custom','c'),update:{citations:['private']}})
  route.record(done)
  route.view(route.length-1)
  assert.deepEqual(rows.filter(e=>e.update).map(e=>e.update),[
    {index_version:'pinned',context_ids:['c1'],status:'found',hits:[{chunk_id:'c1'}]},
    {citations:['c1']},
  ])
  assert.ok(!JSON.stringify(rows).includes('private'))
})

test('Agentic RAG preserves decisions and attaches retrieved State only to the completed tool frame',()=>{
  const {record,route}=fixture()
  const binding={strategy:'agentic',decide:'choose',retrieve:'search',refine:'rewrite',answer:'answer',clarify:'ask'}
  const evidence=i=>route.view(i).runtime.summary([],binding).patterns[0]?.evidence
  const commit=value=>{
    record({type:'state',state:value})
    route.captureState({value,changed:Object.keys(value)})
  }
  const pending={rag_decision:'search',status:'pending',rag_query:'private'}
  const update={index_version:'private',context_ids:['c1'],hits:[{chunk_id:'c1'}],status:'found'}
  record(start('choose','d',['__start__']))
  record({...end('choose','d'),update:pending})
  commit(pending)
  record(start('search','s',['choose']))
  record({type:'call_start',call_kind:'tool',node:'search',name:'search_knowledge',call_id:'1'})
  record({type:'call_end',call_id:'1'})
  record({...end('search','s'),update})
  commit(update)
  record(start('answer','a',['search']))
  assert.equal(evidence(3),'found')
  assert.equal(route.view(3).state.value,update)
  assert.equal(evidence(2),'retrieving')
  assert.equal(route.view(2).state.value,pending)
  assert.equal(evidence(0),'search')
  assert.equal(route.view(0).runtime.summary().calls,0)
})

test('Agentic RAG projection keeps direct route markers without text, model arguments or tool IDs',()=>{
  const rows=[]
  const route=createApplicationFollow(visit=>visit?createRuntimeArchitecture(visit):{record:event=>rows.push(event)})
  route.record(start('decide','d',['__start__']))
  route.record({...end('decide','d'),update:{rag_decision:'direct',status:'direct',rag_query:'private',rag_call_id:'private'}})
  route.record(start('answer','a',['decide']))
  route.record({...end('answer','a'),update:{status:'answered_direct',text:'private'}})
  route.record({...end('other','o'),update:{rag_decision:'private',status:'private'}})
  route.record(done)
  route.view(route.length-1)
  assert.deepEqual(rows.filter(e=>e.update).map(e=>e.update),[
    {rag_decision:'direct',status:'direct'},{status:'answered_direct'},
  ])
  assert.ok(!JSON.stringify(rows).includes('private'))
})

test('a concurrent branch, repeated page or retry cannot replace a captured State',()=>{
  const {record,route}=fixture()
  const root={value:{root:true},changed:['root']}
  const child={value:{child:true},changed:['child']}
  const joined={value:{left:1,right:1},changed:['left','right']}
  const scope=['worker:a']
  record({type:'state',scope:[],seq:1})
  route.captureState(root)
  record(start('left','l',['__start__']))
  record(start('right','r',['__start__']))
  record(end('right','r'))
  record(end('left','l'))
  record({type:'state',scope:[],seq:2})
  route.captureState(joined)
  record({type:'state',scope:[],seq:2})
  route.captureState(child)
  assert.equal(route.view(0).state,root)
  assert.equal(route.view(1,true).state,joined)
  record(start('worker','a',['left','right']))
  record(start('retrieve','c',['__start__'],scope))
  assert.equal(route.view(3,true).state,undefined)
  record(end('retrieve','c',scope))
  record({type:'state',scope})
  route.captureState(child)
  assert.equal(route.view(3,true).state,child)
  record(end('worker','a'))
  assert.equal(route.view(4,true).state,joined)
  record({type:'attempt_start',attempt:2})
  record(start('retrieve','c',['__start__'],scope))
  assert.equal(route.view(5,true).state,undefined)
  assert.equal(route.view(3).state,child)
  assert.equal(route.view(2).state,joined)
})
