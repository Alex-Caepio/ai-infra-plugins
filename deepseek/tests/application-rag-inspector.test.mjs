import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {createApplicationRag} from '../module-ui/application-rag.mjs'
import {createRagInspector} from '../module-ui/application-rag-inspector.mjs'

// Keep the factory serializable for the Harness and exercise its DOM callbacks
// without a browser dependency in the Node suite.
function el(tag,text='',className=''){
  const children=[]
  return {
    tag,className,children,dataset:{},value:'',classList:{toggle(){}},
    get textContent(){return (text||'')+children.map(c=>c.textContent).join('')},
    set textContent(value){this.replaceChildren();text=value},
    setAttribute(key,value){this[key]=value},
    append(...nodes){
      for(const node of nodes){node.remove();node.parentElement=this;children.push(node)}
    },
    replaceChildren(...nodes){
      for(const node of children)node.parentElement=null
      children.length=0
      this.append(...nodes)
    },
    remove(){
      const list=this.parentElement?.children
      if(list)list.splice(list.indexOf(this),1)
      this.parentElement=null
    },
    querySelectorAll(selector){
      return children.flatMap(n=>[
        ...(selector===n.tag||selector==='.'+n.className?[n]:[]),...n.querySelectorAll(selector)
      ])
    },
    scrollIntoView(){}
  }
}
const button=(text,onclick)=>Object.assign(el('button',text),{onclick,type:'button'})
const graph={id:'shop',rag:{strategy:'agentic',question_field:'question',answer_field:'answer'}}
const value={kind:'rag_clarification',question:'Какой товар вы хотите вернуть?',original_question:'Можно вернуть?'}
const snapshot={value:{question:value.original_question,rag_decision:'clarify',rag_attempts:2,status:'empty'}}
const run=()=>({replay:{changes:()=>[]}})
const event={preventDefault(){}}
function fixture(){
  const make=runInNewContext('('+createRagInspector.toString()+')')
  const inspector=make({el,button,rag:createApplicationRag({el,button})})
  const desk=el('div'),owner=run(),replies=[]
  const sync=(pending,state=snapshot,source=owner)=>inspector.sync(desk,graph,source,state,null,'ready','','empty',pending)
  const live={id:'a',profile:'lab',value,onReply:async reply=>{replies.push(reply)}}
  const get=selector=>desk.querySelectorAll(selector)[0]
  const type=text=>{const input=get('textarea');input.value=text;input.oninput()}
  return {inspector,desk,sync,live,replies,get,type}
}

test('only a live RAG interrupt can submit and the draft belongs to that run and interrupt',async()=>{
  const {inspector,sync,live,replies,get,type}=fixture()
  sync({...live,value:{kind:'approval'}})
  assert.equal(get('form'),undefined)
  get('.ri-toggle').onclick()
  sync(live)
  const input=get('textarea'),form=get('form')
  assert.equal(input['aria-label'],'Уточнённый вопрос')
  assert.ok(get('.ri-prompt').textContent.includes(value.question))
  assert.ok(get('.ri-prompt').textContent.includes(value.original_question))
  assert.equal(get('.notice'),undefined)
  type('  Пальто?  ')
  sync({...live,busy:true})
  assert.equal(get('textarea'),input)
  assert.ok(input.disabled)
  await form.onsubmit(event)
  await get('.ri-actions').children[1].onclick()
  sync(live,{...snapshot})
  assert.equal(input.disabled,false)
  inspector.show('context')
  assert.equal(get('form'),undefined)
  inspector.show('sources')
  assert.equal(get('textarea').value,'  Пальто?  ')
  inspector.detach()
  sync(live)
  assert.equal(get('textarea').value,'  Пальто?  ')
  sync()
  assert.equal(get('form'),undefined)
  await form.onsubmit(event)
  sync({...live,id:'b'})
  assert.equal(get('textarea').value,'')
  await form.onsubmit(event)
  type('Другой вопрос')
  sync({...live,id:'b'},snapshot,run())
  assert.equal(get('textarea').value,'')
  assert.deepEqual(replies,[])
})

test('validate trimmed questions and submit once using the latest callback across polls',async()=>{
  const {sync,live,replies,get,type}=fixture()
  sync(live)
  const submit=get('.primary'),input=get('textarea'),form=get('form')
  for(const text of ['','  \n  ','я'.repeat(10001)]){
    type(text)
    assert.ok(submit.disabled)
    await form.onsubmit(event)
  }
  assert.match(get('.error').textContent,/10 000/)
  type('  '+'😀'.repeat(10000)+'  ')
  assert.equal(submit.disabled,false)
  assert.equal(get('.error').textContent,'')
  type('  Можно вернуть пальто? \n')
  let release
  sync({...live,onReply:reply=>new Promise(resolve=>{replies.push(reply);release=resolve})})
  const sent=input.onkeydown({...event,key:'Enter',ctrlKey:true})
  sync(live)
  assert.ok(input.disabled&&submit.disabled&&get('.ri-actions').children[1].disabled)
  await form.onsubmit(event)
  await get('.ri-actions').children[1].onclick()
  release()
  await sent
  assert.deepEqual(replies,['Можно вернуть пальто?'])
})

test('DeepSeek notice, retry after a failed reply, explicit cancellation and resumed context',async()=>{
  const {inspector,sync,live,replies,get,type}=fixture()
  const pending={...live,profile:'deepseek'}
  sync({...pending,onReply:async()=>{throw Error('Повторите отправку')}})
  assert.match(get('.notice').textContent,/DeepSeek.*оплата/)
  type('Можно вернуть пальто?')
  await get('form').onsubmit(event)
  assert.match(get('.error').textContent,/Повторите/)
  assert.equal(get('textarea').value,'Можно вернуть пальто?')
  assert.equal(get('.primary').disabled,false)
  sync(pending)
  type('')
  await get('.ri-actions').children[1].onclick()
  assert.deepEqual(JSON.parse(JSON.stringify(replies)),[{cancel:true}])
  sync(null,{value:{...snapshot.value,status:'cancelled',rag_decision:'cancelled'}})
  assert.equal(get('form'),undefined)
  assert.match(get('.ri-wait').textContent,/Поиск отменён/)
  const question='Можно вернуть пальто?'
  sync(null,{value:{...snapshot.value,rag_decision:'search',rag_query:question,
    rag_original_question:value.original_question,rag_clarification:question}})
  inspector.show('context')
  assert.deepEqual(get('.ri-context').querySelectorAll('.ri-text').map(n=>n.textContent),[question,value.original_question])
  sync()
  assert.equal(get('.ri-context').textContent.includes(question),false)
})
