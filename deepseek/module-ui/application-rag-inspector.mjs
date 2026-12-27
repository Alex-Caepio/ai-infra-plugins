// The same factory ships in the native Workbench and the single-file Harness.
// Only the live run supplies a reply callback. Replayed snapshots are read-only.
export function createRagInspector({el,button,rag}) {
  const panel=el('div',null,'rag-inspector')
  panel.setAttribute('role','region')
  panel.setAttribute('aria-label','RAG Inspector')
  const head=el('div',null,'ri-head'),body=el('div',null,'ri-body')
  const name=el('strong','RAG Inspector','ri-name'),status=el('span',null,'ri-status')
  status.setAttribute('role','status')
  const tabs=el('div',null,'ri-tabs')
  tabs.setAttribute('role','group')
  tabs.setAttribute('aria-label','Данные RAG на схеме')
  const modes=[['sources','Фрагменты'],['context','Контекст'],['state','State']]
  const controls=new Map()
  for(const [key,text] of modes){
    const tab=button(text,()=>show(key))
    tab.setAttribute('aria-label',text+' на схеме')
    controls.set(key,tab)
    tabs.append(tab)
  }
  const size=button('⤢',()=>{
    const large=panel.classList.toggle('ri-large')
    size.setAttribute('aria-pressed',String(large))
    size.title=large?'Обычная высота':'Увеличить область чтения'
  })
  size.className='ri-size'
  size.setAttribute('aria-pressed','false')
  size.setAttribute('aria-label','Увеличить область чтения')
  size.title='Увеличить область чтения'
  const toggle=button('',()=>{collapsed=!collapsed;paint()})
  toggle.className='ri-toggle'
  head.append(name,status,tabs,size,toggle)
  const route=el('div',null,'ri-decision')
  route.hidden=true
  panel.append(head,route,body)
  let current,mode='sources',collapsed=false,selection,version,field,loaded,failed,request
  const drafts=new WeakMap()
  function show(key){
    collapsed=false
    mode=key
    paint()
  }
  function detach(){
    if(!current)return
    panel.remove()
    current=request=loaded=failed=version=null
    body.replaceChildren()
  }
  const cosine=score=>Number.isFinite(score)?'cos '+score.toFixed(3):'—'
  const percent=score=>Number.isFinite(score)?Math.round(score*100)+'%':'—'
  // Update the actual SVG node after the reducer barrier, which can arrive
  // separately from the graph redraw. Keep its original hit area/keyboard id.
  function annotate(node,rows,result,vector,searching) {
    if(!node)return
    const sub=node.querySelector('.node-sub')
    if(!sub)return
    if(sub.dataset.original===undefined){
      sub.dataset.original=sub.textContent
      sub.dataset.label=node.querySelector('title')?.textContent||''
    }
    const fmt=vector?cosine:percent
    const caption=searching?'Поиск…':rows.length?rows.length+' фр. · '+fmt(rows[0].score):
      result==='empty'?'Нет совпадений':result==='direct'?'Пропущен':null
    if(!caption){
      sub.textContent=sub.dataset.original
      node.classList.remove('ri-annotated')
      node.removeAttribute('aria-description')
      const title=node.querySelector('title')
      if(title)title.textContent=sub.dataset.label
      return
    }
    node.classList.add('ri-annotated')
    sub.textContent=caption
    const detail=rows.map((h,i)=>'['+(i+1)+'] '+h.doc_id+' · '+fmt(h.score)).join('\n')
    node.setAttribute('aria-description',detail||caption)
    const title=node.querySelector('title')
    if(title)title.textContent='RAG · '+caption+(detail?'\n'+detail:'')
  }
  function sync(desk,g,owner,snapshot,node,phase,scope,evidence,pending) {
    if(!desk||!g?.rag||!owner){detach();return}
    const s=snapshot?.value
    const vector=g.rag.backend==='pgvector'
    const d=rag.decision(g,s,phase)
    const searching=phase==='searching'&&(!d||d.kind==='search')
    const ranked=rag.ranked(g,s)
    const rows=searching||d&&!d.found?[]:ranked||[]
    const result=d?.kind==='direct'?'direct':d&&!d.attempts?null:s?.status
    annotate(node,rows,result,vector,searching)
    if(panel.parentElement!==desk)desk.append(panel)
    let form
    if(pending?.id&&pending.value?.kind==='rag_clarification'&&typeof pending.onReply==='function'){
      form=drafts.get(owner)
      if(form?.id!==pending.id){
        form=clarificationForm(pending)
        drafts.set(owner,form)
      }
    }
    if(current&&current.form===form&&current.owner===owner&&current.snapshot===snapshot&&current.g===g&&
       current.phase===phase&&current.scope===scope&&current.evidence===evidence){
      current.pending=pending
      form?.update()
      return
    }
    if(current?.owner!==owner||form&&form!==current?.form){
      mode='sources'
      collapsed=false
      field=null
    }
    const key=JSON.stringify([g.id,scope,s?.index_version,rows.map(h=>[h.chunk_id,h.doc_id])])
    if(current?.owner!==owner||version!==key){
      version=key
      request=failed=loaded=null
      selection=rows[0]?.chunk_id
    }
    const changes=snapshot?owner.replay.changes(snapshot):[]
    const invalid=d?d.found&&!ranked?.length:!!s?.index_version&&!ranked
    current={g,owner,snapshot,s,rows,changes,vector,phase,scope,evidence,invalid,d,form,pending}
    paint()
  }
  function clarificationForm({id,value,profile}){
    const root=el('form',null,'ri-clarification')
    root.setAttribute('aria-label','Уточнение вопроса')
    const prompt=el('div',null,'ri-prompt')
    prompt.id='ri-prompt'
    prompt.append(el('strong',value.question))
    if(value.original_question){
      const original=el('span','Исходный вопрос · '+value.original_question,'ri-original')
      original.title=value.original_question
      prompt.append(original)
    }
    const entry=el('div',null,'ri-entry'),input=el('textarea')
    input.rows=2
    input.placeholder='Введите вопрос целиком'
    input.setAttribute('aria-label','Уточнённый вопрос')
    const error=el('span',null,'error')
    error.setAttribute('role','alert')
    entry.append(input,error)
    const actions=el('div',null,'ri-actions')
    const submit=el('button','Продолжить поиск','primary')
    submit.type='submit'
    submit.title='Продолжить поиск (Ctrl / ⌘ + Enter)'
    submit.setAttribute('aria-keyshortcuts','Control+Enter Meta+Enter')
    const cancel=button('Завершить без ответа',()=>reply(true))
    actions.append(submit,cancel)
    root.append(prompt,entry,actions)
    input.setAttribute('aria-describedby',profile==='deepseek'?'ri-prompt ri-cost':'ri-prompt')
    if(profile==='deepseek'){
      const notice=el('span','DeepSeek получит вопрос. Возможна оплата.','notice')
      notice.id='ri-cost'
      entry.append(notice)
      submit.setAttribute('aria-describedby',notice.id)
    }
    let sending=false
    function update(){
      const busy=sending||!!current?.pending?.busy
      const question=input.value.trim()
      // Match Python's character count, including characters outside the BMP.
      const tooLong=question.length>10000&&Array.from(question).length>10000
      input.disabled=cancel.disabled=busy
      submit.disabled=busy||!question||tooLong
      input.setAttribute('aria-invalid',String(tooLong))
      root.setAttribute('aria-busy',String(busy))
      if(tooLong)error.textContent='Максимум 10 000 символов.'
      return question
    }
    async function reply(cancelled){
      // Recheck the mounted interrupt and use the latest callback after a poll.
      if(current?.form?.root!==root||collapsed||mode!=='sources')return
      const question=update()
      if(cancelled?cancel.disabled:submit.disabled)return
      sending=true
      error.textContent=''
      update()
      try{
        await current.pending.onReply(cancelled?{cancel:true}:question)
      }catch(e){
        sending=false
        error.textContent=e?.message||'Не удалось отправить ответ. Попробуйте ещё раз.'
        update()
      }
    }
    input.oninput=()=>{error.textContent='';update()}
    input.onkeydown=e=>{
      if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&!e.isComposing){e.preventDefault();return reply(false)}
    }
    root.onsubmit=e=>{e.preventDefault();return reply(false)}
    return {id,root,update}
  }
  function fetchChunks(){
    if(request||loaded||failed||!current.rows.length)return
    const {g,s,owner}=current
    const pending=rag.passages(g,s,owner)
    request=pending
    pending.then(({chunks})=>{
      if(request!==pending)return
      loaded=chunks
      fillExcerpts()
    }).catch(e=>{
      if(request!==pending)return
      failed=e.message||'Не удалось получить фрагменты.'
      fillExcerpts()
    })
  }
  function fillExcerpts(){
    for(const box of body.querySelectorAll('[data-excerpt]')){
      const chunk=loaded?.find(c=>c.chunk_id===box.dataset.excerpt)
      if(chunk)box.textContent=chunk.text
      else if(failed){
        box.replaceChildren(el('span',failed),button('Повторить чтение',()=>{
          request=failed=null
          paint()
        }))
      }
    }
  }
  function excerpt(id){
    const text=el('div','Загрузка фрагмента…','ri-text')
    text.dataset.excerpt=id
    return text
  }
  function renderSources(){
    const {g,s,rows,vector}=current
    const list=el('div',null,'ri-list'),excerptBox=el('div',null,'ri-passage'),answer=el('div',null,'ri-output')
    const fmt=vector?cosine:percent
    const quote=rag.answer(g,s,id=>choose(id,true),selection)
    const choice=[]
    function choose(id,focus=false){
      const index=rows.findIndex(h=>h.chunk_id===id)
      if(index<0)return
      selection=id
      choice.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)))
      const h=rows[index]
      excerptBox.replaceChildren(el('strong','['+(index+1)+'] '+h.doc_id+' · строка '+h.line,'ri-label'),excerpt(id))
      excerptBox.scrollTop=0
      fillExcerpts()
      if(quote)rag.highlight(quote,id)
      if(focus){
        choice[index].scrollIntoView({block:'nearest',inline:'nearest'})
        excerptBox.scrollIntoView({block:'nearest'})
      }
    }
    rows.forEach((h,i)=>{
      const b=button('',()=>choose(h.chunk_id))
      b.className='ri-hit'
      b.setAttribute('aria-label','Фрагмент '+(i+1)+' · '+h.doc_id)
      b.title=h.doc_id+' · '+h.chunk_id+' · '+fmt(h.score)
      b.append(el('span','['+(i+1)+'] '+h.doc_id),el('span',fmt(h.score),'ri-score'))
      choice.push(b)
      list.append(b)
    })
    answer.append(el('strong','Ответ и ссылки','ri-label'))
    if(quote){
      for(const cite of quote.querySelectorAll('.rag-cite'))cite.setAttribute('aria-label','Ссылка на источник '+cite.textContent.replace(/\D/g,''))
      answer.append(quote)
    }else answer.append(el('div',current.phase==='answering'?'Модель формирует ответ…':'Ответа на этом шаге ещё нет.','muted'))
    body.append(list,excerptBox,answer)
    choose(selection)
  }
  function renderQuestion(stack,label){
    const {s,g}=current
    const question=s.rag_clarification||s[g.rag.question_field]
    stack.append(el('strong',s.rag_clarification?'Уточнённый вопрос':label,'ri-label'),el('div',question,'ri-text'))
    if(s.rag_clarification&&s.rag_original_question){
      stack.append(el('strong','Исходный вопрос','ri-label'),el('div',s.rag_original_question,'ri-text'))
    }
    return question
  }
  function renderContext(){
    const {g,rows,d}=current
    const stack=el('div',null,'ri-context')
    const question=renderQuestion(stack,'Вопрос · '+g.rag.question_field)
    if(d?.query&&d.query!==question){
      stack.append(el('strong','Поисковый запрос агента','ri-label'),el('div',d.query,'ri-text'))
    }
    for(const [i,h] of rows.entries()){
      stack.append(el('strong','['+(i+1)+'] '+h.doc_id+' · '+h.chunk_id,'ri-label'),excerpt(h.chunk_id))
    }
    body.append(stack)
    fillExcerpts()
  }
  function renderDecision(){
    const {d}=current
    route.hidden=!d||collapsed||!!current.form&&mode==='sources'
    route.replaceChildren()
    if(!d){
      delete panel.dataset.decision
      delete panel.dataset.attempts
      return
    }
    panel.dataset.decision=d.kind
    panel.dataset.attempts=String(d.attempts)
    if(route.hidden)return
    route.append(el('strong',d.label),el('span',d.count,'ri-count'))
    if(d.query){
      const query=el('span',d.query,'ri-query')
      query.title=d.query
      route.append(query)
    }
  }
  function renderDirect(){
    const {g,s,phase}=current
    const question=el('div',null,'ri-question'),output=el('div',null,'ri-output')
    renderQuestion(question,'Вопрос')
    output.append(el('strong','Ответ без обращения к базе','ri-label'))
    output.append(rag.answer(g,s)||el('div',phase==='answering'?'Модель формирует ответ…':
      phase==='failed'?'Ошибка запуска. Откройте журнал выполнения.':'Ответа на этом шаге ещё нет.','muted'))
    body.append(question,output)
  }
  function renderState(){
    const {s,changes}=current
    if(!s){body.append(el('p','Ожидание первого снимка State…','muted'));return}
    const fields=[...new Set([...changes.map(c=>c.name),...Object.keys(s)])]
    if(!fields.length){body.append(el('p','State пуст.','muted'));return}
    const list=el('div',null,'ri-list'),values=el('div',null,'ri-values')
    const buttons=[]
    function choose(name){
      field=name
      const change=changes.find(c=>c.name===name)
      buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(fields[i]===name)))
      values.replaceChildren()
      const column=(label,value)=>{
        const col=el('div')
        col.append(el('strong',label+' · '+name,'ri-label'),el('pre',value===undefined?'Нет поля':JSON.stringify(value,null,2)))
        values.append(col)
      }
      if(change)column('До',change.before)
      column(change?'После':'Без изменения',s[name])
    }
    for(const key of fields){
      const changed=changes.some(c=>c.name===key)
      const b=button((changed?'Δ  ':'')+key,()=>choose(key))
      b.setAttribute('aria-label','Поле State · '+key)
      buttons.push(b)
      list.append(b)
    }
    body.append(list,values)
    choose(fields.includes(field)?field:fields[0])
    buttons[fields.indexOf(field)].scrollIntoView({block:'nearest',inline:'nearest'})
  }
  function describe(){
    const {g,s,rows,phase,d,invalid}=current
    if(current.form)return ['Нужно уточнение']
    if(phase==='failed')return ['Ошибка запуска','Запуск не завершён. Откройте журнал выполнения.']
    if(s?.status==='cancelled')return ['Без ответа',s[g.rag.answer_field]||'Поиск отменён.']
    if(d?.kind==='direct')return ['Без поиска']
    if(phase==='searching')return ['Поиск…','Ищем фрагменты в коллекции «'+g.rag.collection+'»…']
    if(invalid)return ['Проверьте State','Проверьте версию базы знаний, hits и context_ids в State.']
    if(rows.length)return ['В контексте · '+rows.length]
    if(d){
      switch(d.kind){
        case 'waiting':
        case 'deciding':return ['Выбор маршрута','Агент определит, нужны ли документы для ответа.']
        case 'refining':return ['Нет совпадений','Первый поиск не дал результатов. Агент решает, как изменить запрос.']
        case 'search':
          if(s.status==='empty')return ['Нет совпадений','Агент может изменить запрос и повторить поиск.']
          return ['Запрос готов','Запрос к базе подготовлен. Результатов на этом шаге ещё нет.']
      }
    }
    if(s?.status==='empty')return [d?'Нет источников':'Нет источников · уточнение',
      s[g.rag.answer_field]||'Подходящих фрагментов нет. Модель ответа пропущена.']
    return ['Ожидание поиска','На этом шаге поиск ещё не вернул фрагменты.']
  }
  function paint(){
    if(!current)return
    const {g,s,rows,changes,vector,phase,d,form}=current
    const [text,detail]=describe()
    const evidence=current.evidence
    const stage=rows.length&&evidence==='citations'?' · Есть ссылки':phase==='answering'?' · Генерация':''
    panel.dataset.evidence=evidence||''
    const backend=vector?'pgvector':'По словам'
    status.textContent=d?text+stage+' · Agentic RAG'+(d.kind==='search'?' · '+backend:''):backend+' · '+text+stage
    status.title=g.rag.collection+' · '+g.rag.index_version+' · top_k '+g.rag.top_k+' · порог '+g.rag.threshold
    renderDecision()
    const sources=controls.get('sources')
    sources.textContent=form?'Уточнить':'Фрагменты'
    sources.setAttribute('aria-label',sources.textContent+' на схеме')
    for(const [key,b] of controls)b.setAttribute('aria-pressed',String(!collapsed&&key===mode))
    controls.get('state').textContent='State'+(changes.length?' Δ'+changes.length:'')
    controls.get('state').title=changes.map(c=>c.name).join(', ')||'Текущий State'
    toggle.textContent=collapsed?'⌃':'⌄'
    toggle.title=collapsed?'Развернуть RAG Inspector':'Свернуть RAG Inspector'
    toggle.setAttribute('aria-label',toggle.title)
    toggle.setAttribute('aria-expanded',String(!collapsed))
    const asking=form&&mode==='sources'&&!collapsed
    size.hidden=collapsed||!!asking
    body.hidden=collapsed
    if(asking){
      body.dataset.view='clarification'
      // Keep focus, selection and the draft intact across incremental updates.
      if(form.root.parentElement!==body)body.replaceChildren(form.root)
      form.update()
      return
    }
    body.replaceChildren()
    if(collapsed)return
    body.dataset.view=mode
    body.scrollTop=0
    if(mode==='state'){renderState();return}
    if(mode==='context'&&s&&(form||s.rag_clarification||rows.length||d&&!current.invalid)){
      renderContext()
      fetchChunks()
      return
    }
    if(d?.kind==='direct'){renderDirect();return}
    if(!rows.length){
      const info=el('div',null,'ri-wait')
      info.append(el('strong',detail))
      if(!d||d.kind==='search')info.append(el('span','Лимит '+g.rag.top_k+' · порог '+(vector?g.rag.threshold:percent(g.rag.threshold)),'muted'))
      body.append(info)
      return
    }
    renderSources()
    fetchChunks()
  }
  return {sync,detach,show}
}

export const ragInspectorStyle=`
.desk:has(>.rag-inspector){container:ragdesk / size}
.desk:not(.replaying,.following):has(>.rag-inspector){grid-template-rows:minmax(0,1fr) auto auto}
.desk:not(.replaying,.following):has(>.rag-inspector) :is(.zoom,.trace-tools){grid-row:3}
.desk.following:has(>.rag-inspector){grid-template-rows:auto minmax(0,1fr) auto auto auto}
.desk.following:has(>.rag-inspector) :is(.zoom,.trace-tools){grid-row:5}
.desk.replaying:has(>.rag-inspector){grid-template-rows:auto minmax(0,1fr) auto auto}
.desk:has(>.rag-inspector) .replay-strip{grid-row:4/5}
.desk .rag-inspector{grid-area:2/1/3/-1}
.desk:is(.following,.replaying) .rag-inspector{grid-row:3/4}
.rag-inspector{margin:6px var(--inset) 0;background:var(--surface,white);border:1px solid var(--line);border-radius:12px;box-shadow:0 3px 12px #223a6f09;overflow:hidden}
.ri-head,.ri-tabs,.ri-wait,.ri-hit{display:flex;align-items:center}
.ri-head{padding:7px 10px 7px 15px;gap:12px;line-height:1.35}
.ri-name{font-size:14px;letter-spacing:-.25px;white-space:nowrap;flex:none}
.ri-status,.ri-hit span,.ri-label,.ri-query{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ri-status{color:var(--muted);font-size:12px}
.ri-decision:not([hidden]){display:flex;align-items:center;padding:6px 15px;gap:12px;background:var(--soft,#edf1ff);font-size:13px;border-top:1px solid var(--line)}
.ri-decision strong{color:var(--accent);font-weight:600;flex:none}
.ri-count{flex:none;color:var(--muted);font-size:12px}
.ri-query{padding-left:12px;border-left:1px solid var(--line)}
.ri-query::before{content:'Запрос · ';color:var(--muted)}
.ri-question+.ri-output{grid-column:2/-1}
.ri-tabs{margin-left:auto;gap:3px}
.ri-head button{font-size:13px;border:0;background:transparent;padding:6px 10px;white-space:nowrap;text-align:center;flex:none}
.ri-head button[aria-pressed=true],.ri-list button[aria-pressed=true]{color:var(--accent);background:var(--soft,#edf1ff)}
.ri-head .ri-size,.ri-head .ri-toggle{font:600 19px/1 system-ui;padding:4px 8px;color:var(--muted)}
.ri-body{border-top:1px solid var(--line);display:grid;grid-template-columns:minmax(182px,23%) minmax(0,1fr) minmax(0,1.08fr);height:clamp(122px,18cqh,180px);overflow:auto;overscroll-behavior:contain}
.ri-body[hidden],.ri-head button[hidden]{display:none}
.ri-head .ri-size{margin-right:-9px}
.rag-inspector.ri-large .ri-body{height:min(40cqh,380px);max-height:40cqh}
.ri-body>*{overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;padding:12px 16px}
.ri-body>*+*{border-left:1px solid var(--line)}
.ri-body .ri-list{padding:8px;display:flex;flex-direction:column;gap:3px}
.ri-list button{border:1px solid transparent;padding:8px 10px;flex-shrink:0;line-height:1.4;overflow-wrap:anywhere}
.ri-list button[aria-pressed=true]{border-color:color-mix(in srgb,var(--accent) 23%,transparent)}
.ri-list .ri-hit{justify-content:space-between;gap:6px}
.ri-score{font-variant-numeric:tabular-nums;color:var(--muted);font-size:12px;flex:none}
.ri-label{display:block;color:var(--muted);font-size:12px;font-weight:600;margin-bottom:6px}
.ri-output .rag-quote,.ri-text{white-space:pre-wrap;max-height:none;overflow:visible;margin:0;font-size:14px;line-height:1.55}
.ri-output .rag-cite{font-weight:650;font-size:13px}
.ri-context,.ri-wait{grid-column:1/-1}
.ri-context .ri-text+.ri-label{margin-top:12px}
.ri-wait{gap:10px;justify-content:center;flex-wrap:wrap}
.ri-wait strong{font-weight:500}
.ri-values{grid-column:2/-1;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:14px;padding-block:9px}
.ri-values pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.45 ui-monospace,monospace}
.canvas svg.overview .node.ri-annotated .node-sub{display:block}
.canvas svg.overview .node.ri-annotated .node-title{transform:none}
@container ragdesk (max-width:820px){
  .ri-body{grid-template-columns:minmax(172px,32%) 1fr;grid-auto-rows:max-content;max-height:28cqh}
  .ri-body>*{overflow:visible;padding:8px 10px}
  .ri-body>.ri-output{grid-column:1/-1;border-left:0;border-top:1px solid var(--line)}
  .ri-question{grid-column:1/-1}
  .ri-decision:not([hidden]){gap:7px;padding:5px 10px;font-size:12px}
  .ri-list .ri-hit{padding:6px 5px}
  .ri-head{gap:5px}
  .ri-head button{padding-inline:7px}
}
@container ragdesk (max-width:620px){
  .ri-head{flex-wrap:wrap;padding:6px 9px;gap:3px 7px}
  .ri-name{font-size:13px}
  .ri-status{flex:1}
  .ri-tabs{order:3;flex:1 0 100%;justify-content:space-between;margin:0}
  .ri-head button{padding:4px 6px;font-size:12px}
  .ri-head .ri-size,.ri-head .ri-toggle{padding:0 4px;font-size:18px}
  .ri-decision:not([hidden]){flex-wrap:wrap;gap:3px 8px}
  .ri-decision strong{flex:1;min-width:0}
  .ri-query{padding:0;border:0;flex-basis:100%}
  .ri-body{display:block;max-height:30cqh}
  .ri-body .ri-list{flex-direction:row;overflow-x:auto;gap:5px}
  .ri-body>*+*{border:0;border-top:1px solid var(--line)}
  .ri-list .ri-hit{font-size:12px;max-width:90%}
  .ri-output .rag-quote,.ri-text{font-size:13px}
  .ri-values{grid-auto-flow:row}
  .ri-body .ri-wait{display:block}
  .ri-wait span{display:block}
}
@container ragdesk (max-height:420px){
  .ri-body{height:27cqh}
  .ri-head{padding-block:3px}
  .ri-name,.ri-status{display:none}
  .ri-tabs{order:0;flex:1;justify-content:flex-start}
  .ri-head button{font-size:11px;padding:4px}
  .ri-head .ri-size{margin-right:0}
  .ri-decision:not([hidden]){padding-block:3px;line-height:1.2}
}
.rag-inspector .ri-body[data-view=clarification]:not([hidden]){display:block;height:auto;max-height:none}
.rag-inspector .ri-clarification{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;align-items:center;gap:14px;margin:0}
.ri-clarification :is(.ri-prompt,.ri-entry,.ri-actions){display:grid;gap:6px;line-height:1.4}
.ri-clarification .ri-prompt strong{font-size:14px;font-weight:600}
.ri-clarification .ri-original{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted)}
.ri-clarification textarea{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;font:inherit;font-size:14px;color:inherit;background:var(--surface,white);resize:none}
.ri-clarification :is(.error,.notice){font-size:12px}
.ri-clarification button{text-align:center}
@container (max-width:860px){
  .layout:has(.ri-clarification) .inspector{max-height:clamp(64px,100% - 390px,38%)}
}
@container ragdesk (max-width:820px){
  .rag-inspector .ri-clarification{grid-template-columns:minmax(0,1fr) auto;gap:8px 12px}
  .ri-clarification .ri-prompt{grid-column:1/-1;gap:3px}
  .ri-clarification button{padding:5px 8px}
}
@container ragdesk (max-width:480px){
  .desk:has(.ri-clarification) .trace-tools .run-status{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-inline:5px}
  .rag-inspector .ri-clarification{grid-template-columns:minmax(0,1fr);gap:6px}
  .ri-clarification :is(.ri-prompt,.ri-entry){gap:3px;line-height:1.3}
  .ri-clarification .ri-original{font-size:12px}
  .ri-clarification .ri-actions{grid-template-columns:repeat(2,minmax(0,1fr))}
  .ri-clarification :is(.ri-prompt strong,textarea){font-size:13px}
  .ri-clarification textarea{padding:5px 8px}
  .ri-clarification button{font-size:12px;line-height:1.3}
}
@container ragdesk (max-height:480px){
  .rag-inspector:has(.ri-clarification) :is(.ri-name,.ri-status){display:none}
  .rag-inspector:has(.ri-clarification) .ri-tabs{order:0;flex:1;justify-content:flex-start}
  .desk:has(.ri-clarification) .follow-summary{display:flex;padding:5px 10px}
  .desk:has(.ri-clarification) .follow-summary :is(.follow-path,strong){white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .desk:has(.ri-clarification) .follow-summary span{flex:none;margin-left:auto}
  .desk:has(.ri-clarification) .follow-strip{margin-block:4px}
  .rag-inspector .ri-clarification{padding-block:6px}
  .ri-clarification button{padding-block:5px}
  .ri-clarification textarea{height:34px;padding-block:5px}
}
`
