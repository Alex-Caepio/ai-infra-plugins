import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplicationReplay } from '../module-ui/application-replay.mjs'

const graph = (...edges) => ({nodes:[], edges:edges.map(([source,target,kind='edge'])=>({source,target,kind}))})
function events() {
  const replay=createApplicationReplay()
  const send=(type,props={})=>replay.record({type,...props})
  const state=(state,scope=[])=>send('state',{state,scope})
  const start=(node,task_id,scope=[])=>send('node_start',{node,task_id,scope})
  const end=(node,task_id,scope=[],extra={})=>send('node_end',{node,task_id,scope,...extra})
  return {replay,send,state,start,end}
}

test('tool attachments follow task scope and runtime routes use explicit causal sources',()=>{
  const {replay,send,state,start,end}=events()
  state({})
  start('a','1');start('b','2')
  end('a','1');end('b','2');state({step:1})
  send('node_start',{node:'worker',task_id:'3',sources:['a']})
  send('call_start',{node:'worker',call_id:'4',scope:['parent:1','worker:3'],call_kind:'tool',name:'lookup'})
  send('call_end',{call_id:'4',output:'42'})
  end('worker','3');state({step:2})
  const map=graph(['a','worker'],['b','worker'],['worker','@tool:lookup','tool'])
  map.nodes.push({id:'@tool:lookup',runtime:{tool:{name:'lookup'}}})
  const {nodeVisits,edgeVisits}=replay.track([],map)
  assert.equal(nodeVisits.get('@tool:lookup')[0].index,2)
  assert.deepEqual([...edgeVisits.keys()].sort(),[0,2])
})

test('separates visits, model and tool starts across retries, cache hits and a long history',()=>{
  const {replay,send,state,start,end}=events()
  send('run_start',{model:'deepseek-flash'})
  assert.equal(replay.callName({call_kind:'model',name:'SelectedDeepSeek'}),'deepseek-flash')
  assert.equal(replay.callName({call_kind:'model',name:'CustomModel'}),'CustomModel')
  state({n:1})
  start('guard','g');end('guard','g');state({n:2})
  start('model','m')
  send('call_start',{node:'model',scope:['model:m'],call_kind:'model',name:'Test'})
  send('attempt_start',{persistedAttempt:2})
  start('guard','g');end('guard','g',[],{cached:true})
  start('model','m')
  send('call_start',{node:'model',scope:['model:m'],call_kind:'model',name:'Test'})
  end('model','m');state({n:3})
  start('tools','t')
  send('call_start',{node:'tools',scope:['tools:t'],call_kind:'tool',name:'Calculator',call_id:'1',args:{expression:'347*83'}})
  send('call_end',{call_id:'1',output:{type:'tool',content:'28801'}})
  end('tools','t');state({n:4})
  for(let i=0;i<510;i++)send('token',{text:'x'})
  replay.finish('completed')
  assert.deepEqual(replay.counts,{nodes:4,model:2,tool:1})
  const task=replay.history([]).at(-2).tasks[0]
  assert.deepEqual(task.tools[0].args,{expression:'347*83'})
  assert.equal(task.tools[0].result,'28801')
  assert.equal(task.tools[0],replay.latestTool)
})

test('parallel tools with the same name are paired by call ID inside the correct subgraph',()=>{
  const {replay,send,state,start,end}=events()
  for(const scope of [['left:1'],['right:2']]){
    state({},scope);start('tools','t',scope)
    send('call_start',{node:'tools',scope:[...scope,'tools:t'],call_kind:'tool',name:'lookup',call_id:scope[0],args:{query:scope[0]}})
  }
  send('call_end',{call_id:'right:2',output:'right result'})
  send('call_end',{call_id:'left:1',error:'ValueError'})
  replay.finish('failed')
  assert.equal(replay.history(['left:1']).at(-1).tasks[0].tools[0].error,'ValueError')
  assert.equal(replay.history(['right:2']).at(-1).tasks[0].tools[0].result,'right result')
  assert.equal(replay.latestTool.result,'right result')
  assert.deepEqual(replay.counts,{nodes:2,model:0,tool:2})
})

test('recovery retains a stopped visit, does not invent a loop or count the retry as a new iteration',()=>{
  const {replay,send,state,start,end}=events()
  const map=graph(['__start__','model'],['model','tools','conditional'],['tools','model'],['model','__end__','conditional'],['tools','tools'])
  send('attempt_start',{persistedAttempt:1})
  state({n:0})
  start('model','m1');end('model','m1');state({n:1})
  start('tools','t')
  send('attempt_start',{persistedAttempt:2,recovered:true})
  state({n:1});state({n:1})
  start('tools','t')
  send('call_start',{node:'tools',scope:['tools:t'],name:'Calculator'})
  end('tools','t');state({n:2})
  start('model','m2');end('model','m2');state({n:2})
  state({n:2});send('result',{data:{status:'completed'}});replay.finish('completed')
  const {steps,nodeVisits,edgeVisits,at}=replay.track([],map)
  assert.deepEqual(steps.map(s=>s.kind),['start','nodes','pending','resume','nodes','nodes','end'])
  assert.deepEqual(steps[4].tasks[0].calls,['Calculator'])
  assert.equal(steps[2].tasks[0].status,'stopped')
  assert.equal(steps[3].attempt,2)
  assert.equal(at(nodeVisits.get('tools'),1),undefined)
  assert.equal(at(nodeVisits.get('tools'),4).count,1)
  assert.equal(at(nodeVisits.get('model'),5).count,2)
  assert.equal(edgeVisits.has(4),false)
  assert.deepEqual(edgeVisits.get(1),[{index:2},{index:4}])
  assert.deepEqual(edgeVisits.get(3),[{index:6}])
  assert.deepEqual(replay.changes(steps[5]),[])
})

test('parallel branches, a delayed join, and nested namespaces keep reducer snapshots separate',()=>{
  const {replay,state,start,end}=events()
  const map=graph(['__start__','left'],['__start__','right'],['right','child'],['left','join:3'],['child','join:3'],['join:3','finish'])
  map.nodes.push({id:'join:3',parents:['left','child']})
  state({results:[]})
  start('left','l');start('right','r')
  end('right','r');end('left','l')
  state({results:['L','R']})
  start('child','c')
  const scope=['child:c']
  state({results:['inner']},scope)
  start('left','l',scope);end('left','l',scope);state({results:['inside']},scope)
  end('child','c');state({results:['L','R','C']})
  start('finish','f');end('finish','f');state({results:['all']})
  const {steps,edgeVisits,nodeVisits}=replay.track([],map)
  assert.deepEqual(steps[1].tasks.map(t=>t.node),['left','right'])
  assert.deepEqual(steps[2].before.results,['L','R'])
  assert.equal(steps.length,4)
  assert.equal(replay.track(scope,map).steps.length,2)
  assert.equal(nodeVisits.get('join:3')[0].index,3)
  for(const id of [3,4,5])assert.deepEqual(edgeVisits.get(id),[{index:3}])
})

test('interrupt and failure preserve the last recorded state without a fake END',()=>{
  for (const status of ['waiting','failed','paused']) {
    const {replay,state,start,end}=events()
    state({value:1})
    start('review','1')
    if(status==='waiting')end('review','1',[],{interrupted:true})
    replay.finish(status)
    const {steps,nodeVisits}=replay.track([],graph(['review','__end__']))
    assert.equal(steps.at(-1).value.value,1)
    assert.equal(steps.at(-1).tasks[0].status,status==='paused'?'stopped':status)
    assert.equal(nodeVisits.has('__end__'),false)
  }
})

test('diff distinguishes missing, null, and scalar state',()=>{
  const {replay}=events()
  assert.deepEqual(replay.changes({before:{a:null},value:{b:null}}),[
    {name:'a',before:null,after:undefined},{name:'b',before:undefined,after:null}
  ])
  assert.deepEqual(replay.changes({before:1,value:0}),[{name:'State',before:1,after:0}])
})

test('retains the beginning of long traces, including self-loops without writes',()=>{
  const {replay,state,start,end}=events()
  const map=graph(['__start__','a'],['a','a'],['a','b','conditional'],['a','b','conditional'])
  state({value:true})
  for(let i=0;i<510;i++){start('a',i);end('a',i);state({value:true})}
  start('b',511);end('b',511);state({value:false})
  const {steps,nodeVisits,edgeVisits,at}=replay.track([],map)
  assert.equal(steps.length,512)
  assert.equal(at(nodeVisits.get('a'),2).count,2)
  assert.equal(at(nodeVisits.get('a'),510).count,510)
  assert.equal(edgeVisits.get(1).length,509)
  assert.equal(edgeVisits.has(2)||edgeVisits.has(3),false)
})

test('checkpoint mapping covers no-op tasks, restored attempts, END and inherited steps',()=>{
  const base=events()
  base.send('checkpoint',{checkpoint_id:'input',step:-1})
  base.state({n:1})
  base.send('checkpoint',{checkpoint_id:'c0',step:0,next:['decide']})
  base.start('decide','task');base.end('decide','task')
  base.send('checkpoint',{checkpoint_id:'c1',step:1,next:['left']})
  base.start('left','l')
  base.send('attempt_start',{persistedAttempt:2})
  base.send('checkpoint',{checkpoint_id:'c1',next:['left']})
  base.state({n:1})
  base.start('left','l');base.end('left','l');base.state({n:2})
  base.send('checkpoint',{checkpoint_id:'c2',step:2,next:[]})
  base.replay.finish('completed')
  const original=base.replay.history([])
  assert.deepEqual(original.map(s=>s.checkpoint),['c0','c1','c1','c1','c2','c2'])
  const branch=events()
  branch.replay.parent=base.replay
  branch.send('checkpoint',{checkpoint_id:'b0',fork_checkpoint:'c1',next:['right']})
  branch.state({n:5})
  branch.start('right','r');branch.end('right','r');branch.state({n:6})
  branch.send('checkpoint',{checkpoint_id:'b1',step:2,next:[]})
  branch.replay.finish('completed')
  const map=graph(['__start__','decide'],['decide','left'],['decide','right'],['right','__end__'])
  const {steps,edgeVisits}=branch.replay.track([],map)
  assert.deepEqual(steps.map(s=>s.kind),['start','nodes','fork','nodes','end'])
  assert.deepEqual(steps[2].before,{n:1})
  assert.equal(steps[1].origin,base.replay)
  assert.deepEqual([...edgeVisits.keys()],[0,2,3])
  assert.equal(original.at(-1).value.n,2)
  assert.equal(original[1].origin,undefined)
  const grandchild=events()
  grandchild.replay.parent=branch.replay
  grandchild.send('checkpoint',{checkpoint_id:'g0',fork_checkpoint:'b0'})
  grandchild.state({n:7})
  assert.deepEqual(grandchild.replay.history([]).map(s=>s.value.n),[1,1,5,7])
})

test('a nested branch inherits only the selected invocation',()=>{
  const base=events(),child=events(),scope=['sub:one']
  base.state({value:'root'})
  base.state({value:'inside'},scope)
  base.send('checkpoint',{checkpoint_id:'inside',step:0,scope})
  child.replay.parent=base.replay
  child.state({value:'edited'},scope)
  child.send('checkpoint',{checkpoint_id:'new',fork_checkpoint:'inside',step:0,scope})
  assert.deepEqual(child.replay.history(scope).map(s=>s.value.value),['inside','edited'])
  assert.deepEqual(child.replay.history(['sub:two']),[])
})

test('comparison keeps the other cursor, distinguishes the manual snapshot, and aligns loop visits',()=>{
  const base=events(), child=events()
  const map=graph(['__start__','gate'],['gate','normal'],['gate','high'],['normal','review'],['high','review'],['review','review'],['review','__end__'])
  function done(t,node,n){
    t.start(node,node+n); t.end(node,node+n); t.state({n})
  }
  base.state({n:0})
  done(base,'gate',1)
  base.send('checkpoint',{checkpoint_id:'gate',step:1})
  done(base,'normal',2)
  done(base,'review',3)
  done(base,'review',4)
  base.replay.finish('completed')
  child.replay.parent=base.replay
  child.send('checkpoint',{checkpoint_id:'new',fork_checkpoint:'gate'})
  child.state({n:10})
  done(child,'high',11)
  done(child,'review',3)
  done(child,'review',13)
  child.replay.finish('completed')
  const c=child.replay.compare([],map)
  assert.deepEqual(c.fork,{left:1,right:2})
  assert.equal(c.manual,true)
  assert.deepEqual([...c.splitNodes],['gate'])
  assert.deepEqual([...c.deltas],[['review',{left:4,right:5,group:false}]])
  assert.deepEqual(c.selectVisit('nodeVisits','gate',c.end),c.fork)
  assert.deepEqual(c.selectVisit('edgeVisits',2,c.fork),{left:1,right:3})
  assert.deepEqual(c.selectVisit('nodeVisits','normal',c.fork),{left:2,right:2})
  const different=c.selectVisit('nodeVisits','review',c.end)
  assert.deepEqual(different,{left:4,right:5})
  assert.deepEqual(c.selectVisit('nodeVisits','review',different,true),{left:3,right:4})
  assert.equal(c.selectVisit('nodeVisits','absent',c.end),undefined)
})

test('comparison marks a parallel snapshot as a group and ignores pending retries and reordered keys',()=>{
  const base=events(), child=events()
  base.state({a:1,b:2})
  base.send('checkpoint',{checkpoint_id:'c0',step:0})
  child.replay.parent=base.replay
  child.send('checkpoint',{checkpoint_id:'new',fork_checkpoint:'c0'})
  child.state({b:2,a:1})
  for(const t of [base,child]){
    if(t===base){t.start('left','l');t.send('attempt_start',{attempt:2});t.state({a:1,b:2})}
    t.start('left','l');t.start('right','r');t.end('right','r');t.end('left','l')
    t.state({answer:t===base?5:6})
    t.replay.finish('completed')
  }
  const c=child.replay.compare([],graph(['__start__','left'],['__start__','right']))
  assert.equal(c.manual,false)
  assert.deepEqual(c.deltas.get('left'),{left:3,right:2,group:true})
  assert.deepEqual(c.deltas.get('right'),c.deltas.get('left'))
  assert.deepEqual(child.replay.changes({before:{k:{a:1,b:2}},value:{k:{b:2,a:1}}}),[])
})

test('when no intermediate pair is available, only the end carries the difference',()=>{
  const base=events(),child=events()
  child.replay.parent=base.replay
  for(const t of [base,child]) {
    t.state({})
    const name=t===base?'normal':'high'
    t.start(name,name);t.end(name,name);t.state({route:name})
    t.replay.finish('completed')
  }
  const c=child.replay.compare([],graph())
  assert.deepEqual([...c.deltas],[['__end__',c.end]])
  assert.equal(c.fork,null)
})

test('forking inside a loop distinguishes the edited visit from the first different result',()=>{
  const base=events(),child=events()
  const step=(t,id,n)=>{t.start('count',id);t.end('count',id);t.state({n})}
  base.state({n:0})
  step(base,'first',1)
  base.send('checkpoint',{checkpoint_id:'p',step:1})
  step(base,'second',2)
  child.replay.parent=base.replay
  child.send('checkpoint',{checkpoint_id:'c',fork_checkpoint:'p'})
  child.state({n:8})
  step(child,'next',9)
  const c=child.replay.compare([],graph(['__start__','count'],['count','count']))
  assert.deepEqual(c.fork,{left:1,right:2})
  assert.equal(c.manual,true)
  const pair=c.selectVisit('nodeVisits','count',c.fork)
  assert.deepEqual(pair,{left:2,right:3})
  assert.deepEqual(c.selectVisit('nodeVisits','count',pair,true),{left:1,right:1})
})
