import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {createApplicationRag} from '../module-ui/application-rag.mjs'
import {createRagInspector} from '../module-ui/application-rag-inspector.mjs'

const graph={id:'shop',rag:{index_version:'shop@v1',answer_field:'text',backend:'pgvector'}}
const chunks=['refund','receipt'].map((text,i)=>({text,doc_id:text+'.md',line:1,chunk_id:'c'+(i+1)}))
const state={
  index_version:graph.rag.index_version,context_ids:['c2','c1'],citations:['c1','c2'],
  hits:chunks.map(({chunk_id,doc_id})=>({chunk_id,doc_id,score:0.87})),
  text:'Без ссылки. Вернуть за 14 дней [ 2 ]. Нужен чек [1]. Оба [2], [1]. Повтор [2]. [3] [01] <b>'
}

// The bundle serializes the whole factory. Use its injected element builders
// so the citation parser can also be exercised in the Node-only test suite.
function el(tag,text,className=''){
  const items=[]
  const node={tag,className,dataset:{},
    get textContent(){return (text||'')+items.map(v=>v.textContent??v).join('')},
    set textContent(value){items.length=0;text=value},
    append(...args){
      for(const child of args)if(typeof child==='object')child.parentElement=node
      items.push(...args)
    },
    replaceChildren(...args){node.textContent='';node.append(...args)},
    setAttribute(key,value){this[key]=value},
    classList:{toggle(key,active){node[key]=active}},
    querySelectorAll(selector){
      return items.flatMap(v=>typeof v==='string'?[]:
        [...(v.className.split(' ').includes(selector.slice(1))?[v]:[]),...v.querySelectorAll(selector)])
    },
  }
  return node
}
const button=(text,click)=>Object.assign(el('button',text),{click})

test('answer links use context order, respect explicit citations and mark only the associated phrases',()=>{
  const factory=runInNewContext('('+createApplicationRag.toString()+')')
  const rag=factory({el,button})
  const clicked=[]
  const quote=rag.answer(graph,state,(id,n)=>clicked.push([id,n]),'c1')
  assert.equal(quote.textContent,state.text)
  const buttons=quote.querySelectorAll('.rag-cite')
  buttons.forEach(b=>b.click())
  assert.deepEqual(clicked,[['c1',2],['c2',1],['c1',2],['c2',1],['c1',2]])
  const marked=()=>quote.querySelectorAll('.rag-claim').filter(v=>v['rag-linked']).map(v=>v.textContent)
  assert.deepEqual(marked(),['Вернуть за 14 дней [ 2 ]','Оба [2], [1]','Повтор [2]'])
  rag.highlight(quote,'c2')
  assert.deepEqual(marked(),['Нужен чек [1]','Оба [2], [1]'])
  rag.highlight(quote,null)
  assert.deepEqual(marked(),[])
  for(const fields of [{citations:[]},{hits:[]},{hits:[state.hits[0]]},{context_ids:['c1','c1']},{index_version:'shop@other'}]){
    const plain=rag.answer(graph,{...state,...fields},()=>assert.fail())
    assert.equal(plain.textContent,state.text)
    assert.equal(plain.querySelectorAll('.rag-cite').length,0)
  }
})

test('passages resolve in context order, reuse a pending request and isolate contexts and runs',async()=>{
  const calls=[]
  const rag=createApplicationRag({knowledge:async req=>{calls.push(req);return {chunks}}})
  const run={}
  const [first,again]=await Promise.all([rag.passages(graph,state,run),rag.passages(graph,state,run)])
  assert.deepEqual(calls,[{action:'passages',index_version:state.index_version,ids:['c2','c1']}])
  assert.equal(first,again)
  assert.deepEqual(first.chunks,[chunks[1],chunks[0]])
  await rag.passages(graph,state,{})
  await rag.passages(graph,{...state,context_ids:['c1']},run)
  await assert.rejects(rag.passages(graph,{...state,index_version:'old'},run),/Версия/)
  await assert.rejects(rag.passages(graph,{...state,context_ids:['c3']},run),/State/)
  assert.equal(calls.length,3)
})

test('only four previously selected contexts per run can be reused',async()=>{
  let calls=0
  const rag=createApplicationRag({knowledge:async()=>{calls++;return {chunks}}})
  const run={}
  const inspect=id=>rag.passages({...graph,id},state,run)
  for(const id of ['one','two','three','four','five'])await inspect(id)
  await inspect('two')
  assert.equal(calls,5)
  await inspect('one')
  assert.equal(calls,6)
})

test('classic lookups only return selected fragments and retry after failures',async()=>{
  const g={...graph,rag:{...graph.rag,backend:'lexical'}}
  const run={}
  let calls=0
  const rag=createApplicationRag({read:async()=>{
    if(!calls++)return {chunks:[{...chunks[0],doc_id:'wrong.md'}]}
    return {chunks,documents:[{text:'original'}]}
  }})
  const one={...state,context_ids:['c1']}
  await assert.rejects(rag.passages(g,one,run),/отсутствует/)
  assert.deepEqual(await rag.passages(g,one,run),{chunks:[chunks[0]]})
  assert.equal(calls,2)
})

const agentic={...graph,rag:{...graph.rag,strategy:'agentic',question_field:'question',collection:'shop'}}
const pending={question:'Какие документы нужны?',status:'pending',rag_decision:'search',
  rag_query:'документы для возврата',rag_attempts:0,index_version:'',hits:[],context_ids:[],citations:[]}

test('Agentic RAG bypass never reads the index or promotes stale text and citations',async()=>{
  const rag=createApplicationRag({el,button,knowledge:()=>assert.fail('unexpected knowledge lookup')})
  const direct={...state,rag_decision:'direct',status:'direct',text:'Input [1]'}
  assert.equal(rag.decision(graph,direct),null)
  assert.equal(rag.answer(agentic,direct),null)
  const done={...direct,status:'answered_direct',text:'Hello [1]'}
  assert.equal(rag.ranked(agentic,done),null)
  await assert.rejects(rag.passages(agentic,done,{}),/State/)
  for(const s of [direct,done]){
    const pane=el('div')
    rag.sources(pane,agentic,s,{})
    assert.match(pane.textContent,/Прямой ответ · Поисков · 0 из 2/)
    assert.doesNotMatch(pane.textContent,/Input|refund|receipt|Уточнение/)
    assert.equal(pane.querySelectorAll('.rag-cite').length,0)
    assert.equal(pane.querySelectorAll('.rag-answer').length,s===done?1:0)
  }
})

test('Agentic inspector follows decision, refinement, results and direct replay without stale sources',()=>{
  const rag=createApplicationRag({el,button,knowledge:async()=>({chunks})})
  const make=runInNewContext('('+createRagInspector.toString()+')')
  const inspector=make({el,button,rag})
  const desk=el('div'),owner={replay:{changes:()=>[]}}
  const sync=(value,phase='ready')=>{
    inspector.sync(desk,agentic,owner,{value},null,phase,'')
    return desk.querySelectorAll('.rag-inspector')[0]
  }
  const empty={...pending,index_version:state.index_version,status:'empty',rag_attempts:1}
  assert.equal(sync(pending,'deciding').dataset.decision,'deciding')
  const panel=sync(pending)
  assert.equal(panel.dataset.decision,'search')
  assert.equal(panel.dataset.attempts,'0')
  assert.equal(panel.querySelectorAll('.ri-query')[0].textContent,pending.rag_query)
  assert.equal(sync(empty,'refining').dataset.decision,'refining')
  assert.equal(panel.dataset.attempts,'1')
  sync({...pending,rag_query:'возврат чек',rag_attempts:1},'searching')
  assert.equal(panel.querySelectorAll('.ri-query')[0].textContent,'возврат чек')
  sync({...pending,...state,status:'found',rag_attempts:2})
  assert.equal(panel.dataset.attempts,'2')
  assert.equal(panel.querySelectorAll('.ri-hit').length,2)
  assert.ok(panel.querySelectorAll('.rag-cite').length)
  sync({...empty,rag_decision:'clarify',rag_attempts:2})
  assert.equal(panel.dataset.decision,'clarify')
  assert.match(panel.textContent,/Подходящих фрагментов нет/)
  assert.equal(panel.querySelectorAll('.ri-hit').length,0)
  const direct={...pending,rag_decision:'direct',status:'answered_direct',text:'Привет!'}
  sync(direct)
  assert.equal(panel.dataset.decision,'direct')
  assert.match(panel.querySelectorAll('.ri-status')[0].textContent,/Без поиска/)
  assert.equal(panel.querySelectorAll('.rag-answer')[0].textContent,'Привет!')
  assert.equal(panel.querySelectorAll('.ri-query').length,0)
  assert.equal(panel.querySelectorAll('.rag-cite').length,0)
  sync({...direct,status:'direct'})
  assert.doesNotMatch(panel.textContent,/Привет!/)
  inspector.show('context')
  assert.equal(panel.querySelectorAll('.ri-text')[0].textContent,direct.question)
  assert.equal(panel.querySelectorAll('.ri-text').length,1)
  sync(pending)
  assert.equal(panel.querySelectorAll('.ri-text')[1].textContent,pending.rag_query)
})
