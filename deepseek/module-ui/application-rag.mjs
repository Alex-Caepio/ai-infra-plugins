// Shared by Workbench and the single-file Harness bundle. Preview uses the
// built-in services only. Never import or execute the inspected application.
export function createApplicationRag({el,button,field,select,input,shadow,read,apply,knowledge}) {
  const size=docs=>docs.reduce((n,doc)=>n+new TextEncoder().encode(doc.text).length,0)
  const scoreText=(score,vector)=>vector?'cos '+Number(score).toFixed(3):Math.round(score*100)+'%'
  const reasons={threshold:'ниже порога',budget:'не помещается в контекст',limit:'сверх лимита'}
  function edges(graph) {
    return graph.edges.flatMap((e,i)=>{
      if(!e.redirectable||e.target.startsWith('__')||graph.edges.filter(other=>other.target===e.target).length!==1)return []
      const source=Array.isArray(e.source)?e.source.join(' + '):e.source==='__start__'?'START':e.source
      return [[String(i),source+(e.label?' · '+e.label:'')+' → '+e.target]]
    })
  }
  function card(hit,index,vector) {
    const row=el('details',null,'rag-hit')
    const summary=el('summary','['+(index+1)+'] '+hit.doc_id+' · '+scoreText(hit.score,vector))
    row.append(summary)
    return row
  }
  function excerpt(row,chunk) {
    row.append(el('div',chunk.text,'rag-quote'),el('small','Строка '+chunk.line+' · '+chunk.chunk_id,'muted'))
  }
  function preview(panel,result,vector,agentic) {
    const found=result.status==='found'
    const help=vector?'Косинусное сходство от −1 до 1. Чем ближе к 1, тем ближе смысл.':'Оценка показывает долю совпавших слов вопроса.'
    panel.replaceChildren(el('strong',agentic?(found?'Поиск нашёл источники':'Нет совпадений'):found?'Есть источники → Ответ':'Нет источников → Уточнение','rag-route'),
      el('small','В контексте '+result.context_ids.length+' из '+result.total_chunks+' фрагментов. '+help,'muted'))
    if(!found)panel.append(el('p',vector||result.terms.length?'Попробуйте другой запрос или снизьте порог. Модель ответа не вызывается.':'Нужно значимое слово длиной от трёх символов.','muted'))
    result.hits.forEach((hit,i)=>{
      const row=card(hit,i,vector)
      row.open=i===0
      excerpt(row,hit)
      panel.append(row)
    })
    if(result.excluded.length) {
      const row=el('details',null,'rag-hit')
      row.append(el('summary','Что не вошло в контекст'))
      for(const hit of result.excluded)row.append(el('p',hit.doc_id+' · '+hit.chunk_id+' · '+scoreText(hit.score,vector)+' · '+reasons[hit.reason]))
      panel.append(row)
    }
  }

  async function open(g,edgeIndex) {
    const existing=g.rag
    const box=el('dialog',null,'edit-dialog rag-dialog')
    box.setAttribute('aria-label','Classic RAG')
    const title=el('h2')
    const grid=el('div',null,'rag-grid')
    const setup=el('div',null,'rag-column'),test=el('div',null,'rag-column')
    const error=el('p','','error')
    error.setAttribute('role','alert')
    const cancel=button('Отмена',()=>box.close())
    const submit=button(existing?'Обновить схему':'Вставить в схему',save)
    submit.className='primary'
    const actions=el('div',null,'dialog-actions')
    actions.append(cancel,submit)
    grid.append(setup,test)
    box.append(title,grid,error,actions)
    shadow.append(box)
    box.addEventListener('close',()=>box.remove(),{once:true})
    box.addEventListener('cancel',e=>{if(cancel.disabled)e.preventDefault()})
    const chooser=select('Переход для RAG',edges(g))
    const preferred=g.edges.findIndex(e=>g.nodes.some(n=>n.id===e.target&&
      (n.callback?.label?.includes('model_answer')||n.role==='model'||n.id==='answer')))
    const target=String(edgeIndex??preferred)
    if([...chooser.options].some(o=>o.value===target))chooser.value=target
    if(!existing)setup.append(field('Переход перед ответом',chooser))
    else setup.append(el('strong',existing.retrieve+' → '+existing.answer+' / '+existing.clarify))
    const pinned=existing?.backend==='pgvector'
    const strategy=select('Стратегия RAG',[
      ['classic','Classic RAG · искать всегда'],
      ['agentic','Agentic RAG · решает агент'],
    ])
    const managed=existing?.strategy==='agentic'
    if(managed)strategy.value='agentic'
    const agentic=()=>strategy.value==='agentic'
    const strategyHint=el('small',null,'muted')
    const interactive=el('input')
    interactive.type='checkbox'
    interactive.checked=!managed||!!existing.interactive
    const ask=field('Уточнять вопрос на схеме',interactive)
    ask.className='rag-consent'
    setup.append(field('Стратегия RAG',strategy),ask,strategyHint)
    const mode=select('Способ поиска',[
      ['lexical','По словам · в проекте'],
      ['pgvector','Семантический · pgvector'],
    ])
    if(pinned)mode.value='pgvector'
    const semantic=()=>mode.value==='pgvector'
    const kb=el('div',null,'rag-column rag-kb')
    const kbTitle=el('div',null,'rag-kb-title')
    const refresh=button('Обновить',()=>loadVersions(versions.value))
    refresh.setAttribute('aria-label','Обновить список версий')
    kbTitle.append(el('strong','База знаний · PostgreSQL'),refresh)
    const versions=select('Версия базы знаний',[])
    const info=el('div',null,'rag-kb-info')
    const status=el('div',null,'rag-kb-status')
    status.setAttribute('role','status')
    const publishPanel=el('div',null,'rag-column rag-publish')
    const publish=button('Индексировать и опубликовать',index)
    publish.className='primary'
    const resume=button('Продолжить индексацию',index)
    const pause=button('Приостановить',()=>{pausing=true;syncControls()})
    const copy=button('Новая версия',newVersion)
    const kbNotice=el('small','','muted')
    publishPanel.append(el('strong','Публикация версии'),kbNotice,publish)
    const draft=el('div',null,'rag-column')
    kb.append(kbTitle,info,field('Версия базы знаний',versions),status,resume,pause,copy)
    const collection=input('Имя коллекции',!pinned&&existing?.collection||'Мои документы')
    collection.maxLength=80
    const list=el('div',null,'rag-files')
    // Keep uploaded documents distinct from those cloned from PostgreSQL.
    // Switching back to lexical search must never export a database copy.
    let localDraft=null,vectorDraft=null,catalog=null,pausing=false
    let documents=[],pending=false,version=0
    const current=()=>catalog?.collections.find(item=>item.index_version===versions.value)
    const compatible=item=>item.model_id===catalog.model_id&&item.dimensions===catalog.dimensions
    const upload=el('input')
    upload.type='file'
    upload.multiple=true
    upload.accept='.txt,.md'
    upload.setAttribute('aria-label','Файлы TXT или Markdown')
    const question=input('Пробный вопрос','','Введите вопрос по документам')
    question.maxLength=2000
    const sample=button('Пример магазина',()=>{
      documents=[{name:'Возврат.md',text:'Срок возврата товара — 14 дней со дня получения.\n\nДля возврата товара нужен номер заказа.'},
        {name:'Доставка.txt',text:'Срок доставки — от двух до пяти рабочих дней.'}]
      collection.value='Условия магазина'
      question.value=semantic()?'Как долго я могу вернуть покупку?':'Какой срок возврата товара?'
      consent.checked=!semantic()
      showFiles()
      if(!semantic())check()
    })
    const top=select('Лимит фрагментов',Array.from({length:8},(_,i)=>[String(i+1),String(i+1)]))
    top.value=String(existing?.top_k??2)
    const threshold=input('Порог совпадения, %',pinned?'50':String(Number(((existing?.threshold??.5)*100).toFixed(6))))
    threshold.type='number'
    threshold.min='0'
    threshold.max='100'
    threshold.step='any'
    const cosine=input('Порог сходства',String(pinned?existing.threshold:.75))
    cosine.type='number'
    cosine.min='-1'
    cosine.max='1'
    cosine.step='any'
    const thresholdLabel=field('Порог, %',threshold)
    const cosineLabel=field('Порог сходства',cosine)
    const schema=(g.schemas?.state?.fields||[]).map(f=>[f.name,f.name])
    const qField=select('Поле вопроса',schema),aField=select('Поле ответа',schema)
    const names=schema.map(([name])=>name)
    qField.value=existing?.question_field||['question','query','input'].find(k=>names.includes(k))||names[0]||''
    aField.value=existing?.answer_field||['answer','text','output'].find(k=>names.includes(k))||names[1]||''
    // Field bindings are source rewrites, not collection settings.
    qField.disabled=aField.disabled=!!existing
    const fields=el('div',null,'rag-pair')
    fields.append(field('Вопрос · State',qField),field('Ответ · State',aField))
    const params=el('div',null,'rag-pair')
    params.append(field('Лимит · top_k',top),thresholdLabel,cosineLabel)
    const probe=button('Проверить поиск',check)
    const results=el('div',null,'rag-results')
    results.setAttribute('aria-live','polite')
    const consent=el('input')
    consent.type='checkbox'
    consent.checked=!!existing&&!pinned
    const confirm=field('Включить тексты документов в Python-файл проекта и его копии',consent)
    confirm.className='rag-consent'
    draft.append(field('Коллекция',collection),field('TXT или Markdown · UTF-8',upload),
      el('small','До 10 файлов, всего 64 КиБ. Пустая строка разделяет фрагменты.','muted'),list,sample,confirm)
    setup.append(field('Способ поиска',mode),kb,draft)
    test.append(publishPanel,fields,params,field('Пробный вопрос',question),probe,results)
    const notice=el('p',null,'muted')
    box.insertBefore(notice,error)

    function syncControls() {
      const vector=semantic()
      title.textContent=agentic()?'Agentic RAG · Поиск по решению агента':vector?'База знаний · Семантический поиск':existing?'Поиск по документам · Classic RAG':'Вставить Classic RAG'
      box.setAttribute('aria-label',agentic()?'Agentic RAG':vector?'База знаний':'Classic RAG')
      strategy.disabled=managed||!!pending
      strategyHint.hidden=ask.hidden=!agentic()
      interactive.disabled=!!existing?.interactive||!!pending
      strategyHint.textContent='Агент выберет прямой ответ или поиск. При пустой выдаче он может один раз изменить запрос.'+
        (interactive.checked?' Если совпадений нет, граф один раз дождётся вашего ответа. Запуск сохраняется в PostgreSQL.':'')+
        (existing&&!managed?' Сохранение добавит в граф узлы decide и refine.':'')
      notice.textContent=agentic()?'Проверка тестирует только поиск. При запуске с внешней моделью агент передаст ей вопрос и название коллекции, а после успешного поиска — выбранные фрагменты.':
        'Проверка проходит без вызова LLM. При подтверждённом запуске с внешней моделью провайдер получит вопрос и отобранные фрагменты.'
      const item=current()
      const usable=!vector||!!(item?.ready&&compatible(item))
      const indexing=pending==='index'
      kb.hidden=cosineLabel.hidden=!vector
      confirm.hidden=thresholdLabel.hidden=vector
      draft.hidden=vector&&(!catalog||!!versions.value)
      publishPanel.hidden=!vector||draft.hidden||indexing
      mode.disabled=refresh.disabled=versions.disabled=collection.disabled=!!pending
      for(const ctrl of [upload,sample,...list.querySelectorAll('button')])ctrl.disabled=!!pending
      submit.disabled=probe.disabled=!!pending||!usable
      publish.disabled=!!pending||!documents.length
      copy.hidden=!item?.ready||indexing
      copy.disabled=!!pending
      resume.hidden=!item||item.ready||!compatible(item)||indexing
      resume.disabled=!!pending
      pause.hidden=!indexing
      pause.disabled=pausing
      pause.textContent=pausing?'Завершаю пакет…':'Приостановить'
    }
    function setPending(value,saving=false) {
      pending=value
      syncControls()
      cancel.disabled=saving
      grid.inert=saving
    }
    function clear() {
      version++
      error.textContent=''
      const waiting=semantic()&&!current()?.ready
      results.replaceChildren(el('small',waiting?'Выберите готовую версию или опубликуйте новую, затем проверьте поиск.':agentic()?'Здесь можно проверить фрагменты. Решение агента появится при запуске на схеме.':'Проверьте поиск, чтобы увидеть источники и выбранную ветку.','muted'))
    }
    function showFiles() {
      clear()
      list.replaceChildren()
      sample.hidden=!!documents.length
      for(const doc of documents) {
        const row=el('div',null,'rag-file')
        const remove=button('×',()=>{
          documents=documents.filter(d=>d!==doc)
          showFiles()
        })
        remove.setAttribute('aria-label','Убрать '+doc.name)
        row.append(el('span',doc.name),remove)
        list.append(row)
      }
      if(documents.length)list.append(el('small','Файлов '+documents.length+' · '+Math.ceil(size(documents)/1024)+' КиБ','muted'))
      syncControls()
    }

    function showVersion(reset=true) {
      const item=current()
      status.replaceChildren()
      if(item) {
        const label=!compatible(item)?'Нужна новая индексация':item.ready?'Индекс готов':
          pending==='index'?'Индексация':'Индексация приостановлена'
        const heading=el('strong',label,item.ready&&compatible(item)?'rag-route':'')
        status.append(heading,el('small',item.indexed_chunks+' / '+item.total_chunks+' фрагментов','muted'))
        if(!item.ready){
          const progress=el('progress')
          progress.value=item.indexed_chunks
          progress.max=item.total_chunks
          progress.setAttribute('aria-label','Индексация документов')
          status.append(progress)
        }
        if(!compatible(item))status.append(el('small','Версия использует '+item.model_id+' · '+item.dimensions+'. Создайте новую версию с текущей моделью.'))
        const files=el('details',null,'rag-hit')
        files.append(el('summary','Файлов · '+item.documents.length))
        for(const doc of item.documents)files.append(el('p',doc.name+' · '+Math.ceil(doc.bytes/1024)+' КиБ'))
        files.append(el('small',item.index_version,'muted'))
        status.append(files)
      }else if(versions.value)status.append(el('p','Версия проекта недоступна. Выберите другую версию или создайте новую.','notice'))
      if(reset)clear()
      syncControls()
    }
    function showVersions(selected) {
      versions.replaceChildren(new Option('＋ Создать коллекцию',''))
      for(const item of catalog.collections){
        const state=!item.ready?'не готова':item.current?'текущая':'архив'
        versions.add(new Option(item.collection+' · '+state+' · '+item.index_version.slice(-8),item.index_version))
      }
      if(selected&&!catalog.collections.some(item=>item.index_version===selected)){
        versions.add(new Option('Недоступная версия · '+selected.slice(-8),selected))
      }
      versions.value=selected
      showVersion()
    }
    async function loadVersions(selected) {
      setPending(true)
      clear()
      info.replaceChildren(el('small','Подключение к PostgreSQL…','muted'))
      try {
        catalog=await knowledge({action:'list'})
        const location=catalog.managed?'Локальная база':'Внешняя база'
        const model=el('small','Эмбеддинги · '+catalog.model_id.split('@')[0]+' · '+catalog.dimensions+' измерений','muted')
        model.title=catalog.model_id
        info.replaceChildren(el('small',location+' · pgvector','rag-route'),model)
        kbNotice.textContent='Тексты и векторы сохранятся '+(catalog.managed?'в локальной':'во внешней')+
          ' базе PostgreSQL. Коллекцию смогут использовать другие проекты рабочей области. Отмена правок схемы не удалит версию.'
        showVersions(selected)
      }catch(e){
        catalog=null
        info.replaceChildren()
        status.replaceChildren()
        versions.replaceChildren(new Option('Нет подключения',selected))
        error.textContent=e.message
      }finally{setPending(false)}
    }
    async function newVersion() {
      const item=current()
      if(!item||pending)return
      setPending(true)
      clear()
      try {
        const content=await knowledge({action:'contents',index_version:item.index_version})
        collection.value=item.collection
        documents=content.documents
        versions.value=''
        showVersion()
        showFiles()
      }catch(e){error.textContent=e.message}
      finally{setPending(false)}
      if(!versions.value)collection.focus()
    }
    async function index() {
      if(pending)return
      let item=current()
      pausing=false
      setPending('index')
      clear()
      try {
        if(!item){
          if(!collection.value.trim()||!documents.length)throw Error('Укажите имя коллекции и добавьте документы.')
          status.textContent='Сохранение документов…'
          item=await knowledge({action:'stage',collection:collection.value.trim(),documents})
        }
        // A batch is an atomic checkpoint. Closing the dialog stops dispatching
        // further work; a new session can resume using the persisted version.
        while(box.open) {
          catalog.collections=catalog.collections.filter(other=>other.index_version!==item.index_version)
          if(item.current)for(const other of catalog.collections)if(other.collection===item.collection)other.current=false
          catalog.collections.unshift(item)
          showVersions(item.index_version)
          if(item.ready||pausing)break
          const next=await knowledge({action:'build',index_version:item.index_version})
          if(next.index_version!==item.index_version||(!next.ready&&next.indexed_chunks<=item.indexed_chunks))
            throw Error('Нет прогресса индексации. Обновите список версий и продолжите.')
          item=next
        }
      }catch(e){
        error.textContent=e.message
      }finally{
        pausing=false
        setPending(false)
        showVersion(false)
      }
    }
    upload.onchange=async()=>{
      const files=Array.from(upload.files)
      if(!files.length)return
      setPending(true)
      clear()
      try {
        if(files.length+documents.length>10||files.reduce((n,f)=>n+f.size,size(documents))>65536)throw Error('Выберите до 10 файлов общим объёмом до 64 КиБ.')
        const next=documents.slice()
        for(const file of files) {
          if(!/\.(txt|md)$/i.test(file.name))throw Error('Поддерживаются только файлы .txt и .md.')
          if(next.some(doc=>doc.name===file.name))throw Error('Уберите предыдущий файл «'+file.name+'» перед заменой.')
          const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())
          if(!text.trim()||text.includes('\0'))throw Error('Выберите непустые текстовые файлы UTF-8.')
          next.push({name:file.name,text})
        }
        consent.checked=false
        documents=next
        showFiles()
      } catch(e) {error.textContent=e.name==='Error'?e.message:'Не удалось прочитать файл. Проверьте кодировку UTF-8.'}
      finally {upload.value='';setPending(false)}
    }
    function config() {
      if(semantic()) {
        const item=current()
        if(!item?.ready||!compatible(item))throw Error('Выберите готовую версию базы знаний.')
        if(!cosine.value||!cosine.validity.valid)throw Error('Укажите порог сходства от −1 до 1.')
        const {collection,index_version,model_id,dimensions}=item
        return {backend:'pgvector',collection,index_version,model_id,dimensions,top_k:Number(top.value),
          threshold:Number(cosine.value),documents:item.documents.map(({name,bytes})=>({name,bytes}))}
      }
      if(!collection.value.trim()||!documents.length)throw Error('Укажите имя коллекции и добавьте документы.')
      if(!threshold.value||!threshold.validity.valid)throw Error('Порог должен быть от 0 до 100%.')
      return {...(pinned?{backend:'lexical'}:{}),collection:collection.value.trim(),top_k:Number(top.value),threshold:Number(threshold.value)/100,documents}
    }
    async function check() {
      if(pending||probe.disabled)return
      clear()
      const serial=version
      setPending(true)
      try {
        if(!question.value.trim())throw Error('Введите вопрос для проверки поиска.')
        results.textContent='Поиск по документам…'
        const settings=config(),query=question.value.trim()
        const result=semantic()?
          await knowledge({action:'search',index_version:settings.index_version,question:query,top_k:settings.top_k,threshold:settings.threshold}):
          (await read(g,{kind:'rag_preview',...settings,question:query})).rag_preview
        if(serial===version&&box.open)preview(results,result,semantic(),agentic())
      } catch(e) {
        if(serial===version) {results.replaceChildren();error.textContent=e.message}
      } finally {setPending(false)}
    }
    async function save() {
      if(pending)return
      error.textContent=''
      setPending(true,true)
      try {
        const settings=config()
        if(!semantic()&&!consent.checked)throw Error('Подтвердите включение документов в исходники проекта.')
        if(!existing&&(!chooser.value||!aField.value||!qField.value||qField.value===aField.value))throw Error('Нужны переход перед ответом и два разных текстовых поля State.')
        const action=existing?{kind:'configure_rag',...settings}:
          {kind:'insert_rag',edge:Number(chooser.value),question_field:qField.value,answer_field:aField.value,...settings}
        await apply(g,{...action,strategy:strategy.value,...(agentic()?{interactive:interactive.checked}:{})})
        box.close()
      } catch(e) {error.textContent=e.message}
      finally {setPending(false)}
    }
    for(const node of [question,top,threshold,cosine,collection])node.oninput=clear
    versions.onchange=()=>showVersion()
    strategy.onchange=()=>{clear();syncControls()}
    interactive.onchange=syncControls
    mode.onchange=()=>{
      const previous={documents,name:collection.value,consent:consent.checked}
      if(semantic())localDraft=previous
      else vectorDraft=previous
      const next=semantic()?vectorDraft||localDraft:localDraft
      documents=next?.documents||[]
      collection.value=next?.name||'Мои документы'
      consent.checked=!semantic()&&!!next?.consent
      showFiles()
      if(semantic())loadVersions(versions.value)
    }
    question.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();check()}}
    showFiles()
    box.showModal()
    if(pinned) {
      await loadVersions(existing.index_version)
    }else if(existing) {
      setPending(true)
      list.textContent='Чтение коллекции…'
      try {
        documents=(await read(g,{kind:'rag_contents'})).documents
        showFiles()
      } catch(e) {
        list.replaceChildren()
        error.textContent=e.message
        grid.inert=true
        submit.disabled=true
        return
      }
      setPending(false)
    }
  }

  function ranked(g,state) {
    if(!state?.index_version||state.index_version!==g?.rag?.index_version)return null
    // A resumed or edited State can still have hits from a previous turn.
    // Only a completed search can authorize displaying its passages.
    if(g.rag.strategy==='agentic'&&(state.rag_decision!=='search'||state.status!=='found'))return null
    const ids=state.context_ids
    if(!Array.isArray(ids)||ids.length>8||new Set(ids).size!==ids.length||!Array.isArray(state.hits))return null
    const rows=ids.map(id=>typeof id==='string'&&id&&state.hits.find(h=>h?.chunk_id===id))
    return rows.every(row=>row&&typeof row.doc_id==='string')?rows:null
  }
  // Use only the selected snapshot for the decision. A future result in the
  // run history must not change the direct/search branch seen during replay.
  function decision(g,state,phase) {
    if(g?.rag?.strategy!=='agentic')return null
    const labels={waiting:'Ожидание решения',deciding:'Агент выбирает маршрут',direct:'Прямой ответ',
      search:state?.rag_clarification?'Поиск по уточнению':'Агент выбрал поиск',refining:'Агент уточняет запрос',
      clarify:state?.rag_clarification?'Совпадений нет':'Нужно уточнение',cancelled:'Поиск отменён'}
    const kind=phase==='deciding'||phase==='refining'?phase:
      ['search','direct','clarify','cancelled'].includes(state?.rag_decision)?state.rag_decision:'waiting'
    const searching=['search','refining','clarify','cancelled'].includes(kind)
    const attempts=searching&&Number.isInteger(state?.rag_attempts)?state.rag_attempts:0
    const query=searching&&typeof state?.rag_query==='string'?state.rag_query:''
    return {kind,query,attempts,label:labels[kind],count:'Поисков · '+attempts+' из 2',
      found:kind==='search'&&state?.status==='found',answered:kind==='direct'&&state?.status==='answered_direct'}
  }
  // Numbers refer to the order in context_ids, not the order of occurrence
  // in citations. Treat the answer as text, even when it contains markup.
  function answer(g,state,onSource,selectedId) {
    const text=state?.[g?.rag?.answer_field]
    if(typeof text!=='string'||!text)return null
    const d=decision(g,state)
    // Direct routing preserves the upstream text as input for the answer
    // function. Wait for its completion before calling that text an answer.
    if(d&&!d.answered&&!d.found)return null
    const quote=el('div',null,'rag-quote rag-answer')
    const refs=new Map()
    if(Array.isArray(state.citations))ranked(g,state)?.forEach(({chunk_id},i)=>{
      if(state.citations.includes(chunk_id))refs.set(String(i+1),chunk_id)
    })
    let start=0,claim
    for(const match of text.matchAll(/\[\s*(\d+)\s*\]/g)) {
      const before=text.slice(start,match.index)
      start=match.index+match[0].length
      const id=refs.get(match[1])
      if(!id) {
        quote.append(before,match[0])
        claim=null
        continue
      }
      // Only mark the local phrase ending in a citation. Adjacent citations
      // such as "[1], [2]" share that phrase. Never infer uncited sources.
      if(claim&&/^[ \t,]*$/.test(before))claim.append(before)
      else {
        let boundary=0
        for(const stop of before.trimEnd().matchAll(/[.!?…]\s+|\n+/g))boundary=stop.index+stop[0].length
        claim=el('span',before.slice(boundary),'rag-claim')
        quote.append(before.slice(0,boundary),claim)
      }
      const number=Number(match[1])
      const cite=button(match[0],()=>onSource(id,number))
      cite.className='rag-cite'
      cite.dataset.chunkId=id
      cite.setAttribute('aria-label','Источник '+number)
      claim.append(cite)
    }
    quote.append(text.slice(start))
    if(selectedId)highlight(quote,selectedId)
    return quote
  }
  function highlight(quote,id) {
    for(const claim of quote?.querySelectorAll('.rag-claim')||[]) {
      let linked=false
      for(const cite of claim.querySelectorAll('.rag-cite')) {
        const selected=cite.dataset.chunkId===id
        cite.classList.toggle('rag-linked',selected)
        if(selected)linked=true
      }
      claim.classList.toggle('rag-linked',linked)
    }
  }

  // State carries references only. Resolve the original source lazily against
  // the same collection revision, including when stepping through history.
  const contents=new WeakMap()
  function contextKey(g,state) {
    return JSON.stringify([g.id,state.index_version,state.context_ids,state.hits.map(hit=>[hit?.chunk_id,hit?.doc_id])])
  }
  async function passages(g,state,run) {
    if(!state?.index_version||state.index_version!==g?.rag?.index_version)
      throw Error('Версия коллекции изменилась. Отрывки этого запуска недоступны.')
    const ids=state.context_ids
    const hits=ranked(g,state)
    if(!hits)throw Error('Проверьте соответствие источников и контекста в State.')
    if(!ids.length)return {chunks:[]}
    const key=contextKey(g,state)
    const cache=contents.get(run)||new Map()
    if(cache.has(key))return cache.get(key)
    if(run)contents.set(run,cache)
    const load=async()=>{
      const data=g.rag.backend==='pgvector'?
        await knowledge({action:'passages',index_version:state.index_version,ids}):
        await read(g,{kind:'rag_contents'})
      const chunks=hits.map(hit=>{
        const chunk=data.chunks.find(c=>c.chunk_id===hit.chunk_id&&c.doc_id===hit.doc_id)
        if(!chunk)throw Error('Источник отсутствует в этой версии.')
        return chunk
      })
      return {chunks}
    }
    const pending=load().catch(error=>{
      if(cache.get(key)===pending)cache.delete(key)
      throw error
    })
    if(cache.size>=4)cache.delete(cache.keys().next().value)
    cache.set(key,pending)
    return pending
  }
  const expanded=new WeakMap()
  function sources(parent,g,state,run) {
    if(!g?.rag||!state)return
    const d=decision(g,state)
    if(d?.kind==='waiting'||!d&&!state.index_version)return
    const panel=el('div',null,'rag-results rag-sources')
    parent.append(panel)
    if(d){
      panel.append(el('strong',d.label+' · '+d.count,'rag-route'))
      if(d.query)panel.append(el('small','Запрос · '+d.query))
      if(!d.found){
        if(d.answered){
          const direct=answer(g,state)
          if(direct)panel.append(direct)
        }else if(d.kind==='direct')panel.append(el('small','Без поиска по базе знаний'))
        else if(state.status==='empty')panel.append(el('small','Подходящих фрагментов нет.'))
        return
      }
    }
    if(!Array.isArray(state.context_ids)||!Array.isArray(state.hits)){
      panel.append(el('p','Проверьте hits и context_ids в State.','notice'))
      return
    }
    if(state.index_version!==g.rag.index_version) {
      panel.append(el('p','Версия коллекции изменилась. Отрывки этого запуска недоступны.','notice'))
      return
    }
    const ids=state.context_ids
    const citations=Array.isArray(state.citations)?state.citations:[]
    panel.append(el('strong',ids.length?'В контексте · '+ids.length:'Нет источников → Уточнение','rag-route'))
    if(g.rag.backend==='pgvector')panel.append(el('small',g.rag.collection+' · pgvector · '+state.index_version.slice(-8),'muted'))
    // The trace panel is rebuilt during token streaming. Keep the existing
    // disclosure state and pending lookup only for this run and context.
    const key=contextKey(g,state)
    let saved=expanded.get(run)
    if(!saved||saved.key!==key) {
      saved={key,open:new Set()}
      if(run)expanded.set(run,saved)
    }
    const rows=new Map()
    const render=Symbol()
    saved.render=render
    const quote=answer(g,state,(id,n)=>{
      const row=rows.get(n)
      saved.open.add(id)
      row.open=true
      row.querySelector('summary').focus()
      saved.selected=id
      highlight(quote,id)
    },saved.selected)
    ids.slice(0,8).forEach((id,i)=>{
      const hit=state.hits.find(h=>h?.chunk_id===id)
      if(!hit)return
      const row=card(hit,i,g.rag.backend==='pgvector')
      if(citations.includes(id))row.querySelector('summary').append(' · указан в ответе')
      rows.set(i+1,row)
      let restoring=saved.open.has(id)
      row.open=restoring
      row.ontoggle=async()=>{
        if(saved.render!==render)return
        if(row.open) {
          saved.open.add(id)
          if(!restoring)saved.selected=id
        }else {
          saved.open.delete(id)
          if(saved.selected===id)saved.selected=null
        }
        restoring=false
        highlight(quote,saved.selected)
        if(!row.open||row.children.length>1)return
        const msg=el('small','Загрузка источника…')
        row.append(msg)
        try {
          const chunk=(await passages(g,state,run)).chunks[i]
          msg.remove()
          excerpt(row,chunk)
        } catch(e) {
          msg.textContent=e.message
          row.addEventListener('toggle',()=>msg.remove(),{once:true})
        }
      }
    })
    if(quote)panel.append(quote)
    panel.append(...rows.values())
  }
  return {open,edges,sources,answer,highlight,passages,ranked,decision}
}

export const applicationRagStyle = `
.rag-dialog{width:min(800px,94vw);overflow-wrap:anywhere}
.rag-dialog [hidden]{display:none!important}
.rag-grid,.rag-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.rag-column,.rag-column label,.rag-files,.rag-results{display:grid;align-content:start;gap:10px}
.rag-column label{gap:4px;font-weight:550}
.rag-column input,.rag-column select{width:100%;font-weight:400}
.rag-column input[type=file]{padding:6px}
.rag-column select{text-overflow:ellipsis}
.rag-kb,.rag-publish{padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--soft,#f3f6fa);gap:8px}
.rag-kb-title{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px}
.rag-kb-title button{font-size:12px;padding:4px 8px}
.rag-kb-info,.rag-kb-status{display:grid;gap:4px}
.rag-kb-status:empty{display:none}
.rag-kb-status progress{width:100%;accent-color:var(--accent)}
.rag-kb-status p{margin:4px 0}
.rag-kb-status .rag-hit{background:var(--surface,white);margin-top:4px}
.rag-column .rag-consent,.rag-file{display:flex;align-items:center;gap:8px}
.rag-file{justify-content:space-between}
.rag-file button{padding:1px 8px;flex-shrink:0}
.rag-column input[type=checkbox]{width:auto;flex-shrink:0}
.rag-column .rag-consent{font-weight:450}
.rag-files,.rag-results{gap:7px;overflow-wrap:anywhere}
.rag-pair{gap:10px}
.rag-grid button:not(.rag-file button),.rag-dialog .dialog-actions .primary{text-align:center}
.rag-results p{margin:4px 0}
.rag-route{color:var(--success,#007050)}
.rag-hit{border:1px solid var(--line);border-radius:8px;padding:8px 10px}
.rag-hit summary{cursor:pointer;font-weight:550}
.rag-quote{max-height:200px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0}
.rag-quote .rag-cite{display:inline;padding:0 2px;background:transparent;color:var(--accent);border:0;text-decoration:underline}
.rag-answer .rag-claim.rag-linked{background:#ffdf6559;border-radius:3px}
.rag-answer .rag-cite.rag-linked{color:white;background:var(--accent,#4245c8);border-radius:4px;text-decoration:none}
.rag-sources{margin:6px 0;padding:10px;background:var(--soft,#f3f6fa);border-radius:10px}
.rag-dialog .dialog-actions{position:sticky;bottom:-20px;background:var(--surface,white);border-top:1px solid var(--line);padding:12px 0}
.rag-resource{cursor:pointer;outline-offset:3px}
.rag-resource rect{fill:var(--soft,#f4f2ff);stroke:var(--accent);stroke-dasharray:4 3}
.rag-resource:hover rect,.rag-resource:focus-visible rect{stroke-width:2}
.rag-resource text{fill:var(--ink);font:600 13px system-ui}
.rag-resource .rag-name{fill:var(--muted);font:12px system-ui}
@media(max-width:640px){
  .edit-dialog.rag-dialog{padding:14px}
  .rag-grid{grid-template-columns:1fr}
  .rag-dialog .dialog-actions{bottom:-14px}
}
`
