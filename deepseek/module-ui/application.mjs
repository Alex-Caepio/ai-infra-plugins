import { builderTheme } from './builder-theme.mjs'
import { renderSource } from './project-code.mjs'
import { architectureCatalog } from './architecture-catalog.mjs'
import { architectureStyle, createArchitectureExplorer } from './architecture-explorer.mjs'
import { createRuntimeArchitecture } from './architecture-runtime.mjs'
import { createApplicationCamera } from './application-camera.mjs'
import { createApplicationFollow } from './application-follow.mjs'
import { createApplicationReplay } from './application-replay.mjs'
import { createRagInspector, ragInspectorStyle } from './application-rag-inspector.mjs'
import { createApplicationRag, applicationRagStyle } from './application-rag.mjs'

// Shared by the Workbench and the Harness bundle. All labels originate from
// inspected files and are assigned with textContent.
export function mountApplication(container, { cwd, sessionId, signal, openDefaultKey, onOpen, openExample }) {
  const shadow = container.attachShadow({ mode: 'open' })
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(applicationStyle + applicationRagStyle + builderTheme + architectureStyle + ragInspectorStyle)
  shadow.adoptedStyleSheets = [sheet]

  function el(tag, text, cls) {
    const node = document.createElement(tag)
    if (text != null) node.textContent = text
    if (cls) node.className = cls
    return node
  }
  function button(text, fn) {
    const node = el('button', text)
    node.type = 'button'
    node.onclick = fn
    return node
  }
  function field(text, control) {
    const label = el('label', text)
    label.append(control)
    return label
  }
  function select(label, options) {
    const node = el('select')
    node.setAttribute('aria-label', label)
    for (const [value, text] of options) node.add(new Option(text, value))
    return node
  }
  function svg(tag, attributes = {}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
    return node
  }
  function svgText(text, attrs) {
    const node = svg('text', attrs)
    node.textContent = text
    return node
  }
  // Balance the identifier across the space above the status. Prefer complete
  // segments but always leave enough room for the rest of the name.
  function nodeTitleLines(name, columns) {
    const chars=Array.from(name)
    const count=chars.length>2*columns?3:2
    const capacity=Math.max(columns,Math.ceil(chars.length/count))
    const lines=[]
    for(let left=count;left>1;left--){
      const target=Math.ceil(chars.length/left)
      let cut=target, distance=Infinity
      const first=Math.max(1,chars.length-capacity*(left-1))
      const last=Math.min(capacity,chars.length-left+1)
      for(let i=first;i<=last;i++){
        if(/[-_]/.test(chars[i-1])&&Math.abs(i-target)<distance){
          cut=i
          distance=Math.abs(i-target)
        }
      }
      lines.push(chars.splice(0,cut).join(''))
    }
    return [...lines,chars.join('')]
  }
  const compact = (value, limit=30) => value.length > limit ? value.slice(0, limit-1) + '…' : value
  const panel = el('section')
  panel.className = 'project'
  panel.hidden = true
  const directory = el('input')
  directory.value = '.'
  directory.setAttribute('aria-label', 'Каталог Python-проекта')
  directory.placeholder = 'Например src/my_agent или .'
  const backend = select('Индексатор', [
    ['auto', 'Graphify · автоматически'], ['graphify', 'Graphify'],
    ['import', 'Готовый graphify-out/graph.json'], ['ast', 'Python AST'],
  ])
  const explorer=createArchitectureExplorer({
    el,button,select,shadow,catalog:architectureCatalog(),showSource,openMap,openExample,
    openGraph:id=>showGraph(id,'architecture'),highlight:()=>{if(run)run.pattern=null;showPane('architecture')},
    mountRuntime,openFactory:()=>showPane('launch'),
  })
  const build = button('Построить схему', inspect)
  build.className = 'primary'
  const status = el('p', '', 'status')
  status.setAttribute('role', 'status')
  const error = el('p', '', 'error')
  error.setAttribute('role','alert')
  const form = el('form', null, 'form')
  form.onsubmit = event => { event.preventDefault(); inspect() }
  form.append(field('Каталог проекта', directory), field('Индексатор', backend), build, button('Каталог архитектур',()=>explorer.showCatalog()))
  const result = el('div',null,'project-body')
  panel.append(form, error, result, status)
  shadow.append(panel)
  let data, openedDirectory, graphId, mode='flow', selected, query='', sourceSerial=0
  let pane=null, selectedEdge=null, zoomLevel=null, runSummary, draftBar
  let launchProfile='lab'
  let operation
  let baseData, drafts=new Map(), plan, warnings=[], previewSerial=0, previewTimer
  let busy=false, applying=false, editing=false, checkingRevision=false, staleDrafts=false, connection=null, openedFile, sourceFile, editor, saveButton, draftStatus, rebaseButton
  const loaded=new Map()
  const rag=createApplicationRag({
    el,button,field,select,input,shadow,
    knowledge:inputs=>request('application-knowledge',inputs),
    read:(g,action)=>{
      if(g!==graph())throw Error('Схема изменилась. Откройте коллекцию заново.')
      return request('application-edit',{directory:openedDirectory,request:{...requestDraft(),action:{...action,graph:g.id}}})
    },
    apply:async(g,action)=>{
      if(g!==graph()||run?.running||busy||(!plan&&drafts.size))throw Error('Дождитесь окончания запуска или проверки проекта и откройте настройки заново.')
      if(!await previewChanges(action))throw Error(error.textContent||'Не удалось проверить изменения.')
    }
  })

  const ragInspector=createRagInspector({el,button,rag})
  let run=null, runForm=null, tracePane, liveDetails, canvasView, canvasElements, frame=0, runButtons=[], redraw=false
  let replay=null, replayButton=null
  const camera=createApplicationCamera()
  let follow=null, followButton, speed=1, followLaunch=false
  function newTrace(){
    const route=createApplicationFollow(createRuntimeArchitecture)
    return {replay:createApplicationReplay(),runtime:route.runtime,route}
  }
  const scopeKey=scope=>JSON.stringify(scope||[])
  const scopeName=scope=>scope?.length?scope.join(' / '):'Основной граф'
  const scopeNode=segment=>segment.replace(/:[^:]*$/, '')
  function runScope(g=graph()) {
    if(!run||!g||run.project!==openedDirectory||run.revision!==baseData?.revision)return null
    if(g.id===run.graphId)return run.scopeByGraph.get(g.id)||[]
    const candidates=[...run.scopes.values()].filter(scope=>scopeGraph(scope)===g.id)
    return run.scopeByGraph.get(g.id)||candidates[0]||null
  }
  function scopeGraph(scope) {
    let g=data?.graphs.find(item=>item.id===run?.graphId)
    for(const segment of scope){
      const name=scopeNode(segment)
      g=data.graphs.find(item=>item.id===g?.nodes.find(n=>n.id===name)?.subgraph)
    }
    // A subgraph built at execution time has its own namespace even if
    // there is no corresponding file or graph in the static project index.
    return g?.id || (run?.scopes.has(scopeKey(scope))?run.graphId:null)
  }
  function runtimeScope(g=graph()){
    return mode==='flow'&&!drafts.size&&!connection&&!editing?runScope(g):null
  }
  function selectInvocation(scope,view='architecture'){
    const id=scopeGraph(scope)
    if(!id)return
    run.scopeByGraph.set(id,scope)
    run.staticOnly=false
    run.pattern=null
    showGraph(id,view)
  }
  function scopeLabel(scope){
    if(!scope.length)return 'Основной граф'
    return scope.map(segment=>{
      const name=scopeNode(segment)
      return name+(name!==segment?' · '+segment.slice(name.length+1,name.length+6):'')
    }).join(' / ')
  }
  function scopePicker(scopes,scope,panel){
    const picker=select('Вызов подграфа',scopes.map(s=>{
      const tools=run.runtime.summary(s).tools.filter(t=>t.called).map(t=>t.name)
      return [scopeKey(s),scopeLabel(s)+(tools.length?' · '+tools.join(', '):'')]
    }))
    picker.value=scopeKey(scope)
    picker.onchange=()=>selectInvocation(JSON.parse(picker.value),panel)
    return picker
  }
  // The trace is an overlay on an exact source revision. It never becomes an
  // edit operation, and each concrete invocation has an independent topology.
  let runtimePanel, runtimeSignature
  function mountRuntime(list,g){
    if(!runtimeScope(g)){
      const saved=jobList.find(job=>job.graph_id===g.id&&job.revision===baseData?.revision&&job.status==='completed')
      if(saved&&!run?.running&&!drafts.size&&!busy){
        list.append(button('Показать последний запуск · '+(saved.mode==='lab'?'Lab':'DeepSeek'),()=>{
          openPersistentRun(saved,{explore:true})
        }))
      }
      return
    }
    runtimePanel=el('section',null,'runtime-panel')
    runtimePanel.setAttribute('aria-label','Архитектура запуска')
    list.append(runtimePanel)
    refreshRuntimePanel()
  }
  function refreshRuntimePanel(){
    const scope=runtimeScope()
    if(!runtimePanel||!scope)return
    const info=run.runtime.summary(scope,ragBinding(scope))
    const scopes=[...run.scopes.values()]
    const signature=JSON.stringify([scope,scopes.length,info.visited,info.patterns,info.tools,run.replay.counts,info.edges,info.truncated,run.status])
    if(runtimeSignature===signature)return
    runtimeSignature=signature
    const tabs=el('div',null,'runtime-tabs')
    tabs.append(el('strong','Схема'))
    for(const [text,only] of [['Выполнение',false],['Код',true]]){
      const b=button(text,()=>{
        run.staticOnly=only
        run.pattern=null
        if(only&&scope.length&&graphId===run.graphId)run.scopeByGraph.delete(graphId)
        showPane('architecture')
      })
      b.setAttribute('aria-pressed',String(!!run.staticOnly===only))
      tabs.append(b)
    }
    runtimePanel.replaceChildren(tabs)
    if(scopes.length>1)runtimePanel.append(scopePicker(scopes,scope,'architecture'))
    if(run.staticOnly){
      runtimePanel.append(el('small','Показана схема из исходного кода. События продолжают сохраняться.'))
      return
    }
    const observed=info.edges.filter(e=>e.observed&&e.kind!=='tool').length
    runtimePanel.append(el('small','На этом уровне · узлов '+info.visited.length+' · связей '+observed+' · вызовов инструментов '+info.calls))
    if(scopes.length>1&&!scope.length){
      const calls=el('div',null,'runtime-tools')
      for(const child of scopes.slice(1)){
        for(const t of run.runtime.summary(child).tools.filter(t=>t.called)){
          const item=button(t.name+' · '+t.count+'× ↗',()=>selectInvocation(child))
          item.title=scopeLabel(child)
          calls.append(item)
        }
      }
      if(calls.childElementCount)runtimePanel.append(el('strong','Вызовы в подграфах'),calls)
    }
    if(info.patterns.length){
      const patterns=el('div',null,'arch-patterns')
      for(const p of info.patterns){
        const tag=button(explorer.title(p.id),()=>{
          run.pattern=run.pattern===p.id?null:p.id
          showPane('architecture')
        })
        tag.title=p.evidence==='bindings'?'Вложенный координатор зарегистрировал инструменты передачи задачи':'Признак по событиям выполнения'
        tag.setAttribute('aria-pressed',String(p.id===run.pattern))
        patterns.append(tag)
      }
      runtimePanel.append(el('strong','Обнаружено при запуске'),patterns)
      if(info.patterns.some(p=>p.evidence==='bindings'))runtimePanel.append(el('small','Вложенное делегирование доступно. Вызов второго уровня не зафиксирован.','muted'))
    }
    if(info.tools.length){
      const tools=el('div',null,'runtime-tools')
      for(const tool of info.tools){
        const state=tool.called?(runLabels[tool.status]||'Вызван')+' · '+tool.count+'×':'Доступен'
        const item=button(tool.name+' · '+state,()=>{
          const node=canvasElements.nodes.find(n=>n.runtime?.tool?.name===tool.name)
          if(node)selectNode(node)
        })
        tools.append(item)
      }
      runtimePanel.append(tools)
    }
    runtimePanel.append(el('small','Зелёные линии показывают пройденные связи. Пунктир у инструмента означает, что он доступен, но ещё не вызван.','muted'))
    if(info.truncated)runtimePanel.append(el('small','Достигнут предел размера схемы. Часть событий доступна только в трассе.','notice'))
  }
  function activity(id) {
    if(replay?.comparison)return null
    if(replay)return replay.at(replay.nodeVisits.get(id),replay.index)
    const scope=runScope()
    if(!scope||scopeGraph(scope)!==graphId)return null
    const tasks=[...run.tasks.values()].filter(t=>t.node===id&&scopeKey(t.scope)===scopeKey(scope))
    if(!tasks.length)return null
    const latest=tasks.findLast(t=>t.status==='running')||tasks.at(-1)
    return {state:latest.status,count:new Set(tasks.map(t=>t.task_id||t.id)).size,
      recentUntil:latest.recentUntil,tool:latest.tools?.at(-1)}
  }
  // A start and end can arrive in a single database page, before the next
  // paint. Keep an outline on the completed node without delaying the stream.
  let recentTimer
  function expireHighlights(){
    recentTimer=undefined
    const now=performance.now()
    let remaining=Infinity
    for(const node of canvasView?.querySelectorAll('[data-recent-run]')||[]){
      const delay=Number(node.dataset.recentRun)-now
      if(delay<=0)delete node.dataset.recentRun
      else remaining=Math.min(remaining,delay)
    }
    if(remaining<Infinity)recentTimer=setTimeout(expireHighlights,Math.ceil(remaining))
  }
  const runLabels={running:'Выполняется',completed:'Готов',waiting:'Ожидает',failed:'Ошибка',stopped:'Остановлен',queued:'В очереди',paused:'Приостановлен',blocked:'Заблокирован',reused:'Из checkpoint'}
  let databaseConfigured=true, databaseEnvironment=false, databaseManaged=true, databaseReady=false, databaseVersion, jobList=[], historyPanel=null, refreshSerial=0
  const jobRequest=(action,fields={},requestSignal=signal)=>request('application-jobs',{action,directory:openedDirectory,...fields},requestSignal)
  const jobActive=status=>['queued','running'].includes(status)
  async function databaseSettings(){
    const settings=await jobRequest('settings')
    databaseConfigured=settings.configured;databaseEnvironment=settings.environment;databaseManaged=settings.managed;databaseReady=settings.ready;databaseVersion=settings.version
    return settings
  }
  function databaseDescription(){
    if(!databaseManaged)return 'Подключение к внешней базе PostgreSQL настроено.'
    if(!databaseConfigured)return 'Утилиты PostgreSQL не найдены. Установите сервер PostgreSQL для фоновых запусков.'
    if(databaseReady)return 'Локальная база PostgreSQL'+(databaseVersion?' '+databaseVersion:'')+' готова. State и архив сохраняются автоматически.'
    return 'Локальная база PostgreSQL создастся автоматически при первом фоновом запуске.'
  }
  function configureDatabase(){
    const url=input('Строка подключения PostgreSQL','','postgresql://user:password@localhost/database');url.type='password';url.autocomplete='new-password';url.spellcheck=false
    dialog('Внешняя база PostgreSQL',[['Строка подключения (хранится локально)',url]],async()=>{
      try{await jobRequest('configure',{url:url.value});databaseConfigured=true;databaseManaged=false;databaseReady=true;await refreshJobs(false);render(openedFile?{path:openedFile,line:1}:undefined)}
      catch(failure){error.textContent=failure.message}
      finally{url.value=''}
    },'Сохранить подключение')
  }
  async function refreshJobs(restore=false){
    const serial=++refreshSerial,project=openedDirectory,revision=baseData?.revision
    try{
      await databaseSettings()
      if(serial!==refreshSerial||project!==openedDirectory||!databaseConfigured)return
      const result=await jobRequest('list')
      if(serial!==refreshSerial||project!==openedDirectory||revision!==baseData?.revision)return
      jobList=result.runs
      // An asynchronous history lookup must not replace a launch form that
      // the user opened immediately after importing the project.
      if(restore&&!busy&&!run&&!runForm&&!drafts.size){
        const compatible=jobList.filter(job=>job.revision===revision&&data.graphs.some(g=>g.id===job.graph_id))
        const saved=compatible.find(job=>jobActive(job.status))||compatible[0]
        if(saved)openPersistentRun(saved,{restored:true})
      }
      if(historyPanel)renderHistory()
    }catch(failure){if(serial===refreshSerial&&historyPanel){historyPanel.replaceChildren(el('p',failure.message,'error'))}}
  }
  function showHistory(){
    historyPanel=el('section',null,'run-form')
    showPane('history')
    void refreshJobs(false)
  }
  function renderHistory(){
    historyPanel.replaceChildren(button('Обновить историю',()=>refreshJobs(false)))
    historyPanel.append(el('p',databaseDescription(),'muted'))
    if(!databaseEnvironment){
      const config=el('details');config.append(el('summary','Дополнительные настройки'),button('Подключить внешнюю базу PostgreSQL',configureDatabase));historyPanel.append(config)
    }
    if(!databaseConfigured)return
    if(!jobList.length)historyPanel.append(el('p','Сохранённых запусков пока нет.','muted'))
    for(const job of jobList){
      const matching=job.revision===baseData?.revision&&data.graphs.some(g=>g.id===job.graph_id)
      const row=el('div',null,'job-row')
      const name=matching&&data.graphs.find(g=>g.id===job.graph_id)?.registry_ids?.[0]
      row.append(el('strong',(name?name+' · ':'')+job.entry+' · '+runLabels[job.status]),el('small',(job.mode==='lab'?'Lab':'DeepSeek')+' · '+new Date(job.created_at).toLocaleString()+' · '+job.run_id.slice(0,8)+' · '+job.revision.slice(0,8)))
      if(job.parent_id)row.append(el('small','Ветка от '+job.parent_id.slice(0,8),'branch-origin'))
      const open=button('Открыть запуск',()=>{if(run?.running&&!run.persisted)return;openPersistentRun(job)})
      open.disabled=!matching||!!(busy&&!run?.persisted)
      row.append(open,button('Архив событий',()=>openEventArchive(job)))
      if(!matching)row.append(el('small','Для этой трассы нужна первоначальная версия Python-кода.'))
      historyPanel.append(row)
    }
  }
  async function submitPersistent(options,id,auto){
    const {directory,...saved}=options
    const job=await jobRequest('submit',{request:{...saved,graph_id:id}})
    if(openedDirectory===directory&&baseData?.revision===saved.revision){runForm=null;openPersistentRun(job,{fresh:true,auto})}
    void refreshJobs(false)
  }
  function linkParent(child,parent){
    child.parent=parent
    child.replay.parent=parent.replay
  }
  async function loadParents(current){
    const requestSignal=AbortSignal.any([signal,current.controller.signal])
    const seen=new Set([current.id])
    let child=current
    current.loadingParents=true
    current.parentError=null
    try{
      while(child.parentId){
        if(seen.has(child.parentId))throw new Error('Некорректная цепочка запусков.')
        seen.add(child.parentId)
        const history=createApplicationReplay(), runtime=createRuntimeArchitecture()
        let after=0,page
        do{
          page=await jobRequest('events',{run_id:child.parentId,after},requestSignal)
          if(requestSignal.aborted||run!==current)return
          if(page.run.revision!==current.revision||page.run.graph_id!==current.graphId||page.run.run_id!==child.parentId)
            throw new Error('У исходной записи другая версия графа.')
          for(const row of page.events){
            const event={...row.event,persistedAttempt:row.attempt}
            history.record(event)
            runtime.record(event)
          }
          after=page.cursor
        }while(page.more)
        const job=page.run
        history.finish(job.status)
        runtime.finish(job.status)
        if(!history.has([]))throw new Error('У исходного запуска нет сохранённых шагов.')
        const parent={persisted:true,id:job.run_id,profile:job.mode,status:job.status,revision:job.revision,graphId:job.graph_id,
          project:current.project,replay:history,runtime,parentId:job.parent_id,forkCheckpoint:job.fork_checkpoint}
        linkParent(child,parent)
        child=parent
      }
    }catch(failure){
      if(!requestSignal.aborted&&run===current)current.parentError=failure.message
    }finally{
      current.loadingParents=false
      if(!requestSignal.aborted&&run===current)scheduleTrace()
    }
  }
  function openPersistentRun(job,{restored=false,parent=null,fresh=false,explore=false,auto=false}={}){
    if(run?.running&&!run.persisted)return
    run?.controller.abort()
    graphId=job.graph_id;mode='flow';selected=null;selectedEdge=null
    pane=explore?'architecture':restored&&!jobActive(job.status)?null:'trace'
    explorer.choose(null)
    const controller=new AbortController()
    const current={controller,...newTrace(),persisted:true,id:job.run_id,running:jobActive(job.status),status:job.status,profile:job.mode,graphId:job.graph_id,project:openedDirectory,revision:job.revision,
      parentId:job.parent_id,forkCheckpoint:job.fork_checkpoint,catchingUp:!fresh,
      scopes:new Map([[scopeKey([]),[]]]),scopeByGraph:new Map(),tasks:new Map(),states:new Map(),updates:new Map(),timeline:[],tokens:'',cursor:0,attempt:job.attempt,pending:job.pending||[],questions:new Map(),loading:true}
    run=current;busy=current.running;connection=null;editing=false
    if(parent&&parent.id===current.parentId)linkParent(current,parent)
    else if(current.parentId)void loadParents(current)
    if(auto)beginFollow()
    render(openedFile?{path:openedFile,line:1}:undefined)
    void pollPersistent(current)
  }
  function setJobStatus(current,row){
    current.status=row.status;current.running=jobActive(row.status);current.attempt=row.attempt;current.pending=row.pending||[]
    current.error=row.error?({StaleApplication:'Код проекта изменился. Для восстановления нужна исходная ревизия.',ApplicationPython:'Установите зависимости PostgreSQL в выбранном окружении.',CredentialUnavailable:'Настройте общий ключ DeepSeek.',ApplicationUnavailable:'Проверьте исходники проекта.',RecoveryAttemptsExceeded:'Исчерпан лимит автоматических восстановлений.'}[row.error]||row.error):undefined
  }
  // Subscriptions are bounded by the server. A new subscription (or a
  // regular page on an older host) resumes after the last *applied* cursor.
  async function* persistentPages(current,requestSignal){
    while(!requestSignal.aborted&&run===current){
      const fields=()=>({run_id:current.id,after:current.cursor})
      if(current.running){
        try{
          const response=await post('application-jobs',{action:'watch',directory:current.project,...fields()},requestSignal)
          if(!response.ok)throw new Error()
          let buffer='',received=false
          for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
            buffer+=chunk
            let i
            while((i=buffer.indexOf('\n'))!==-1){
              const page=JSON.parse(buffer.slice(0,i))
              buffer=buffer.slice(i+1)
              if(page.run?.run_id!==current.id||!Array.isArray(page.events)||!Number.isSafeInteger(page.cursor)||page.cursor<current.cursor)throw new Error()
              received=true
              yield page
            }
            if(buffer.length>4*1024*1024)throw new Error()
          }
          if(received&&!buffer)continue
        }catch{
          if(requestSignal.aborted||run!==current)return
        }
      }
      const page=await jobRequest('events',fields(),requestSignal)
      yield page
      if(!page.more&&current.running)await new Promise(resolve=>setTimeout(resolve,250))
    }
  }
  function refreshRunControls(){
    if(!follow)return render(openedFile?{path:openedFile,line:1}:undefined)
    // Keep the canvas and its camera mounted while the launch controls
    // return. Replacing the whole project briefly collapses the drawing.
    const oldBar=draftBar
    result.querySelector('.switcher').replaceWith(createSwitcher(graph()))
    oldBar.replaceWith(draftBar)
    scheduleTrace()
  }
  async function pollPersistent(current){
    if(current.polling)return
    current.polling=true
    const requestSignal=AbortSignal.any([signal,current.controller.signal])
    try{
      for await(const page of persistentPages(current,requestSignal)){
        if(requestSignal.aborted||run!==current)return
        const wasRunning=current.running
        for(const item of page.events){
          recordApplicationEvent({...item.event,persistedAttempt:item.attempt},!current.catchingUp)
        }
        if(!page.more)current.catchingUp=false
        current.cursor=page.cursor;current.loading=!!page.more
        if(!page.more||!wasRunning||jobActive(page.run.status))setJobStatus(current,page.run)
        busy=current.running
        if(!page.more&&!current.running){
          current.replay.finish(current.status)
          current.runtime.finish(current.status)
          for(const task of current.tasks.values())if(task.status==='running')task.status=current.status==='paused'?'stopped':current.status==='waiting'?'waiting':'failed'
        }
        if(wasRunning!==current.running)refreshRunControls()
        else scheduleTrace()
        if(!page.more&&!current.running)break
      }
    }catch(failure){
      if(!requestSignal.aborted&&run===current){current.loading=false;current.error=failure.message;scheduleTrace();if(current.running)setTimeout(()=>{if(run===current&&!requestSignal.aborted)void pollPersistent(current)},2000)}
    }finally{current.polling=false;if(run===current&&!signal.aborted)editControlsStatus()}
  }
  async function jobAction(action,fields={},fromQuestion=false){
    const current=run
    if(!current?.persisted)return
    try{
      const row=await jobRequest(action,{run_id:current.id,...fields})
      if(run!==current)return
      current.loading=true
      setJobStatus(current,row);busy=current.running
      if(fromQuestion&&follow?.owner===current&&current.running)beginFollow()
      render(openedFile?{path:openedFile,line:1}:undefined)
      if(!current.polling)void pollPersistent(current)
      void refreshJobs(false)
    }catch(failure){
      if(run===current){current.error=failure.message;scheduleTrace(false)}
      if(fromQuestion)throw failure
    }
  }
  // The trace may include older interrupts or a waiting checkpoint from a
  // different attempt. Only the server's pending IDs authorize a reply.
  function ragQuestion(g,scope){
    if(!g?.rag?.interactive||!run?.persisted||run.status!=='waiting'||run.loading||run.running||
      !scope||run.revision!==baseData?.revision||run.project!==openedDirectory||drafts.size||
      replay||follow&&follow.index!==run.route.length-1)return
    const current=run
    for(const id of current.pending){
      const event=current.questions.get(id)
      if(!event||scopeKey(event.scope)!==scopeKey(scope)||event.node&&event.node!==g.rag.clarify)continue
      return {id,value:event.value,profile:current.profile,busy:!!current.replying,async onReply(value){
        if(current!==run||current.replying||ragQuestion(g,scope)?.id!==id)
          throw Error('Вопрос уже закрыт или запуск изменился. Обновите трассу.')
        current.replying=true
        try{await jobAction('resume',{interrupt_id:id,value},true)}
        finally{current.replying=false;if(run===current)scheduleTrace(false)}
      }}
    }
  }
  function openEventArchive(job=null){
    const current=job?{id:job.run_id,project:openedDirectory,graphId:job.graph_id,revision:job.revision}:run
    if(!current?.id)return
    const box=el('dialog',null,'edit-dialog review-dialog')
    box.setAttribute('aria-label','Архив событий PostgreSQL')
    const header=el('h2','Архив событий PostgreSQL'),controls=el('div',null,'dialog-actions'),body=el('div')
    const cursors=[0]
    let index=0,serial=0,recordedGraph=null
    const previous=button('Предыдущие события',()=>{if(index>0){index--;void load()}})
    const next=button('Следующие события',()=>{index++;void load()})
    controls.append(previous,next,button('Закрыть',()=>box.close()))
    async function load(){
      const pageSerial=++serial
      previous.disabled=next.disabled=true
      body.replaceChildren(el('p','Чтение сохранённых событий…'))
      try{
        const page=await request('application-jobs',{action:'events',directory:current.project,run_id:current.id,after:cursors[index]})
        if(!box.open||serial!==pageSerial)return
        body.replaceChildren()
        const map=page.events.find(row=>row.event.type==='runtime_graph'&&!row.event.scope?.length)?.event.graph
        if(map)recordedGraph=map
        if(recordedGraph){
          const diagram=el('div',null,'canvas');draw(diagram,{nodes:recordedGraph.nodes.map(n=>({...n,kind:n.id.startsWith('__')?'terminal':'runtime'})),edges:recordedGraph.edges},n=>{
            const event=[...body.querySelectorAll('details')].find(item=>item.dataset.node===n.id);if(event){event.open=true;event.scrollIntoView({block:'nearest'})}
          });body.append(diagram)
        }
        for(const row of page.events){
          const event=row.event,details=el('details')
          const label={state:'State',runtime_graph:'Граф запуска',node_start:'Начало узла',node_end:'Завершение узла',call_start:'Вызов',call_end:'Ответ',checkpoint:'Checkpoint',interrupt:'Прерывание',attempt_start:'Попытка',result:'Результат',error:'Ошибка'}[event.type]||event.type
          if(event.node)details.dataset.node=event.node
          const subject=event.call_kind==='tool'?toolDescription(event):event.name||event.node||scopeName(event.scope)
          details.append(el('summary',row.cursor+' · '+label+' · '+subject+' · попытка '+row.attempt),el('pre',JSON.stringify(event,null,2),'run-json'))
          if(event.node&&run===current){
            details.append(button('Показать узел на схеме',()=>{
              let scope=event.scope||[]
              if(event.call_kind&&scopeNode(scope.at(-1)||'')===event.node)scope=scope.slice(0,-1)
              while(scope.length&&!current.scopes.has(scopeKey(scope)))scope=scope.slice(0,-1)
              graphId=scopeGraph(scope)||current.graphId
              current.scopeByGraph.set(graphId,scope)
              current.staticOnly=false
              mode='flow';selected=event.node;pane='node';selectedEdge=null
              if(event.call_kind==='tool'){
                const tool=graphElements(graph()).nodes.find(n=>n.runtime?.tool?.name===event.name)
                if(tool)selected=tool.id
              }
              box.close();render()
            }))
          }
          body.append(details)
        }
        if(!page.events.length)body.append(el('p','Событий пока нет.','muted'))
        cursors[index+1]=page.cursor
        previous.disabled=index===0;next.disabled=!page.more
      }catch(failure){if(box.open&&serial===pageSerial)body.replaceChildren(el('p',failure.message,'error'))}
    }
    box.append(header,controls,body);shadow.append(box);box.addEventListener('close',()=>box.remove(),{once:true});box.showModal();void load()
  }
  function resumePersistent(){
    const current=run
    if(!current||current.revision!==baseData?.revision||drafts.size){error.textContent='Для восстановления сохраните исходную версию проекта.';return}
    const fields=[]
    let target,value
    if(current.status==='waiting'&&current.pending.length){
      target=select('Прерывание',current.pending.map(id=>[id,id]));value=el('textarea');value.value='true';value.setAttribute('aria-label','Значение возобновления JSON')
      fields.push(['Прерывание',target],['Значение для Command(resume=...) (JSON)',value])
    }
    const confirm=el('input');confirm.type='checkbox';fields.push([current.profile==='deepseek'?'Подтверждаю возобновление с DeepSeek и возможную оплату':'Продолжить сохранённую версию приложения',confirm])
    dialog('Возобновить поток',fields,()=>{
      if(!confirm.checked||run!==current)return
      try{void jobAction('resume',target?{interrupt_id:target.value,value:JSON.parse(value.value)}:{})}
      catch{current.error='Введите корректное JSON-значение.';scheduleTrace(false)}
    },'Возобновить')
  }
  function closePersistentTrace(){
    run?.controller.abort();run=null;busy=false;pane=null
    render(openedFile?{path:openedFile,line:1}:undefined)
  }

  function openRun(profile) {
    if(run?.running){showPane('trace');return}
    if(busy||drafts.size){error.textContent='Сохраните черновики перед запуском приложения.';return}
    const g=graph()
    if(!g)return
    launchProfile=profile
    error.textContent=''
    const form=el('section',null,'run-form')
    const entry=el('input');entry.value=g.runtime_entry?.entry||'';entry.placeholder='package.graph:graph'
    entry.setAttribute('aria-label','Точка входа Python')
    const factory=el('input');factory.type='checkbox';factory.checked=!!g.runtime_entry?.factory||!!g.inspection_only
    const args=el('input');args.value='[]';args.setAttribute('aria-label','Аргументы фабрики JSON')
    const kwargs=el('input');kwargs.value='{}';kwargs.setAttribute('aria-label','Именованные аргументы фабрики JSON')
    const environment=select('Python-окружение',[['lab','LangGraph Lab'],['venv','Виртуальное окружение проекта (.venv)']])
    const inputKind=select('Формат ввода',[['text','Текст / вопрос'],['json','JSON / State']])
    const value=el('textarea');value.setAttribute('aria-label','Входные данные приложения');value.value='Привет!'
    if(g.rag){
      value.value=''
      value.placeholder='Введите вопрос по документам'
      if(g.rag.question_field!=='question'){
        inputKind.value='json'
        value.value=JSON.stringify({[g.rag.question_field]:''},null,2)
      }
    }
    const model=select('Модель DeepSeek',[['deepseek-flash','deepseek-flash'],['deepseek-v4-pro','deepseek-v4-pro']])
    const auto=el('input');auto.type='checkbox';auto.checked=followLaunch
    const interactive=!!g.rag?.interactive
    const persistent=el('input');persistent.type='checkbox';persistent.checked=interactive||databaseConfigured
    persistent.disabled=interactive
    let changedPersistence=false;persistent.onchange=()=>{changedPersistence=true}
    const postgresStatus=el('p',databaseDescription(),'muted')
    const trust=el('input');trust.type='checkbox'
    const confirm=el('input');confirm.type='checkbox'
    const message=el('p',null,'error');message.setAttribute('role','alert')
    const controls=el('div',null,'run-fields')
    controls.append(field('Точка входа module:object',entry),field('Python-окружение',environment),field('Формат входа',inputKind))
    const factoryFields=el('div',null,'run-fields');factoryFields.hidden=!factory.checked
    factoryFields.append(field('Позиционные аргументы (JSON)',args),field('Именованные аргументы (JSON)',kwargs))
    factory.onchange=()=>{factoryFields.hidden=!factory.checked}
    const formRunId=crypto.randomUUID()
    const launch=button(profile==='lab'?'Выполнить в Lab':'Выполнить с DeepSeek',async()=>{
      if(!trust.checked||profile==='deepseek'&&!confirm.checked){message.textContent='Подтвердите доверие к сохранённому коду и параметры запуска.';return}
      if(busy||drafts.size||graphId!==g.id){message.textContent='Обновите форму после сохранения проекта или смены графа.';return}
      launch.disabled=true
      try {
        const factory_args=factory.checked?JSON.parse(args.value):[],factory_kwargs=factory.checked?JSON.parse(kwargs.value):{}
        const input=inputKind.value==='json'?JSON.parse(value.value):value.value
        if(!Array.isArray(factory_args)||!factory_kwargs||typeof factory_kwargs!=='object'||Array.isArray(factory_kwargs))throw new Error('Проверьте JSON аргументов фабрики.')
        if(!entry.value.trim()||inputKind.value==='text'&&!input.trim())throw new Error('Укажите точку входа и входные данные.')
        const options={directory:openedDirectory,mode:profile,revision:baseData.revision,entry:entry.value.trim(),factory:factory.checked,factory_args,factory_kwargs,input_kind:inputKind.value,input,environment:environment.value,run_id:formRunId,trusted:true}
        if(profile==='deepseek')Object.assign(options,{model:model.value,confirmed:true})
        followLaunch=auto.checked
        if(interactive||persistent.checked){await submitPersistent(options,g.id,auto.checked)}
        else{runForm=null;await startApplication(options,g.id,null,auto.checked)}
      }catch(failure){message.textContent=failure instanceof SyntaxError?'Проверьте синтаксис JSON.':failure.message}
      finally{launch.disabled=false}
    });launch.className='primary'
    form.append(el('h3',profile==='lab'?'Запуск Python-приложения в Lab':'Запуск Python-приложения с DeepSeek'),
      el('p',profile==='lab'?'Выполняется сохранённый Python-код и локальная тестовая модель. Используйте доверенный проект.':'Выполняется сохранённый Python-код с выбранной моделью. Запросы к API могут тарифицироваться.','muted'),controls,field('Вызвать фабрику',factory),factoryFields,field('Входные данные',value))
    if(g.rag){
      const agentic=g.rag.strategy==='agentic'
      const backend=g.rag.backend==='pgvector'?'Семантический поиск · pgvector':agentic?'По словам':'Classic RAG'
      const consent=profile==='deepseek'?(agentic?
        ' DeepSeek получит вопрос и название коллекции. Выбор маршрута и переформулировка оплачиваются отдельно. При совпадении отправляются отобранные фрагменты.':
        ' При совпадении вопрос и отобранный текст документов будут переданы DeepSeek.'):
        agentic?' Lab имитирует выбор маршрута. Попробуйте «Привет!» и вопрос по документам.':''
      const limit=interactive?'Agentic RAG · до двух поисков до и после одного уточнения. ':agentic?'Agentic RAG · до двух поисков. ':''
      form.append(el('p',limit+backend+' · '+g.rag.collection+' · до '+g.rag.top_k+' фрагментов.'+consent,'notice'))
    }
    if(profile==='deepseek'){
      form.append(field('Модель DeepSeek',model),button('Настроить общий ключ',()=>openDefaultKey?.(false)),field('Подтверждаю платный запуск',confirm))
      request('default-deepseek',{}).then(info=>{if(info.model_id)model.value=info.model_id}).catch(()=>{})
    }
    form.append(field('Следовать за выполнением',auto),el('small','Live сразу показывает текущий шаг. Для просмотра всех переходов выберите скорость от 0,5× до 4×. Пауза показа не останавливает агента.','muted'))
    form.append(field('PostgreSQL · фоновый запуск и автовосстановление',persistent),postgresStatus,
      el('p',interactive?'Для уточнения на схеме PostgreSQL сохраняет вопрос, ответ, State и события. Вы сможете вернуться к вопросу после перезапуска.':'Фоновый запуск сохраняет State и события. После перезапуска незавершённый шаг может быть выполнен повторно.','muted'))
    form.append(field('Доверяю коду и зависимостям этой версии проекта',trust),el('p','Версия · '+baseData.revision.slice(0,12),'muted'),message,launch,button('Закрыть',()=>showPane(null)))
    runForm=form
    void databaseSettings().then(settings=>{if(runForm===form){if(!changedPersistence&&!interactive)persistent.checked=settings.configured;postgresStatus.textContent=databaseDescription()}}).catch(()=>{})
    showPane('run')
  }
  function recordApplicationEvent(event,live=true) {
    const scope=Array.isArray(event.scope)?event.scope:[], key=scopeKey(scope)
    // Callback namespaces can end in "tools:<task id>" or "model:<task id>".
    // Only graph events create selectable State scopes.
    if(['state','node_start','node_end','interrupt','runtime_graph'].includes(event.type))run.scopes.set(key,scope)
    const changed=run.route.record(event)
    const visit=run.replay.record(event)
    if(event.type==='attempt_start'){
      run.error=null;run.outcome=null
      run.questions?.clear()
      for(const task of run.tasks.values())if(task.status==='running')task.status='stopped'
    }
    if(event.type==='interrupt'&&event.value?.kind==='rag_clarification'&&
       typeof event.value.question==='string'&&typeof event.interrupt_id==='string'){
      run.questions?.set(event.interrupt_id,event)
    }
    if(event.type==='checkpoint'&&!scope.length)run.checkpoint=event.checkpoint_id
    if(event.type==='run_start')run.isolation=event.isolation
    if(event.type==='node_start'||event.type==='node_end'){
      const taskKey=key+' '+(event.persistedAttempt||0)+' '+event.task_id
      const previous=run.tasks.get(taskKey)||{scope,node:event.node,id:event.task_id}
      const task={...previous,...event,scope,tools:visit.tools,status:event.type==='node_start'?'running':visit.status}
      if(event.type==='node_start')task.seenAt=performance.now()
      if(live&&task.status==='completed'&&previous.status==='running'){
        const now=performance.now()
        if(now-task.seenAt<500||event.time_ms-previous.time_ms<500||task.tools.length)task.recentUntil=now+1800
      }
      run.tasks.set(taskKey,task)
    }
    if(event.type==='node_update'){
      run.updates.set(key+' '+event.node,event.update)
      if(event.cached){
        const tasks=[...run.tasks.values()].filter(t=>t.node===event.node&&scopeKey(t.scope)===key)
        const known=tasks.filter(t=>t.status==='running'&&tasks.some(before=>before.task_id===t.task_id&&['completed','reused'].includes(before.status)))
        if(known.length===1){known[0].status='reused';known[0].update=event.update}
      }
    }
    if(event.type==='state'){
      const old=run.states.get(key)?.value
      const value=event.state
      const before=old&&typeof old==='object'?old:{},after=value&&typeof value==='object'?value:{}
      const changed=[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>JSON.stringify(before[k])!==JSON.stringify(after[k]))
      // finish may emit the same State twice. Keep at most one earlier diff.
      const latest=run.states.get(key)
      const lastChange=changed.length?null:latest?.changed.length?latest:latest?.lastChange
      run.states.set(key,{value,changed,before,lastChange})
      run.route.captureState(run.states.get(key))
      run.timeline.push({event:{type:'state',scope,changed,persistedAttempt:event.persistedAttempt},time:new Date(run.persisted?event.time_ms:Date.now()).toLocaleTimeString()})
      if(run.timeline.length>400)run.timeline.shift()
    }
    if(event.type==='token')run.tokens=(run.tokens+String(event.text||'')).slice(-64000)
    else if(!['state','runtime_graph','node_update'].includes(event.type)){
      run.timeline.push({event,time:new Date(run.persisted?event.time_ms:Date.now()).toLocaleTimeString()})
      if(run.timeline.length>400)run.timeline.shift()
    }
    if(event.type==='result'){run.outcome=event.data;run.status=event.data?.status==='waiting'?'waiting':'completed'}
    if(event.type==='error'){run.status='failed';run.error=event.error||'Ошибка выполнения'}
    scheduleTrace(changed||!!event.cached||event.call_kind==='tool'||['node_start','node_end','runtime_graph','interrupt'].includes(event.type))
  }
  function scheduleTrace(graphChanged=true){
    redraw ||= graphChanged
    if(frame||signal.aborted)return
    frame=requestAnimationFrame(()=>{
      frame=0
      if(!follow&&redraw&&canvasView&&canvasElements&&mode==='flow'&&runScope()){
        const left=canvasView.scrollLeft,top=canvasView.scrollTop
        canvasElements=graphElements(graph())
        canvasView.replaceChildren();draw(canvasView,canvasElements,null,true);canvasView.scrollLeft=left;canvasView.scrollTop=top
        refreshRuntimePanel()
      }
      redraw=false
      renderTrace()
    })
  }
  async function startApplication(options,id,parent=null,auto=false){
    graphId=id
    const controller=new AbortController()
    // Keep only launch parameters. Each fork must obtain fresh consent.
    const saved=Object.fromEntries(['directory','mode','revision','entry','factory','factory_args','factory_kwargs',
      'input_kind','input','environment','run_id','model'].filter(key=>Object.hasOwn(options,key)).map(key=>[key,options[key]]))
    run={controller,...newTrace(),running:true,status:'running',profile:options.mode,graphId:id,project:openedDirectory,revision:options.revision,
      id:options.run_id,options:saved,parentId:parent?.id,forkCheckpoint:options.fork?.checkpoint_id,
      scopes:new Map([[scopeKey([]),[]]]),scopeByGraph:new Map(),tasks:new Map(),states:new Map(),updates:new Map(),timeline:[],tokens:''}
    if(parent)linkParent(run,parent)
    busy=true;connection=null;editing=false;pane='trace';selected=null;selectedEdge=null
    if(auto)beginFollow()
    render(openedFile?{path:openedFile,line:1}:undefined)
    const requestSignal=AbortSignal.any([signal,controller.signal])
    try{
      const response=await fetch(new URL('ai-infra/modules/langgraph-builder/application-live',document.baseURI),{
        method:'POST',credentials:'same-origin',mode:'same-origin',redirect:'error',headers:{'content-type':'application/json','x-ai-infra-view':'1'},
        body:JSON.stringify({cwd,sessionId,inputs:options}),signal:requestSignal})
      if(!response.ok){const payload=await response.json();throw new Error(payload.error||'Не удалось запустить приложение.')}
      const reader=response.body.getReader(),decoder=new TextDecoder()
      let buffer='',terminal=false
      while(true){
        const {done,value}=await reader.read()
        if(done)break
        buffer+=decoder.decode(value,{stream:true})
        let i
        while((i=buffer.indexOf('\n'))>=0){
          const event=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1)
          recordApplicationEvent(event)
          if(['result','error'].includes(event.type))terminal=true
        }
      }
      if(!terminal)throw new Error('Поток событий завершился без результата.')
    }catch(failure){
      run.status=requestSignal.aborted?'stopped':'failed'
      if(!requestSignal.aborted)run.error=failure.message
    }finally{
      run.running=false;busy=false
      run.replay.finish(run.status)
      run.runtime.finish(run.status)
      for(const task of run.tasks.values())if(task.status==='running')task.status=run.status==='waiting'?'waiting':run.status==='stopped'?'stopped':'failed'
      if(!signal.aborted)refreshRunControls()
    }
  }
  function displayValue(value){
    return typeof value==='string'?value:JSON.stringify(value)
  }
  function toolArguments(args){
    if(args==null)return ''
    if(typeof args!=='object'||Array.isArray(args))return displayValue(args)
    return Object.entries(args).map(([field,value])=>field+' = '+displayValue(value)).join(', ')
  }
  function toolDescription(tool){
    const args=toolArguments(tool.args)
    const result=tool.error||tool.result
    return tool.name+(args?'('+compact(args,110)+')':'')+(result!=null?' → '+compact(result,100):'')
  }
  function toolSummary(tool){
    const summary=el('div',toolDescription(tool),'run-tools')
    if(tool.error)summary.classList.add('error')
    return summary
  }
  function ragBinding(scope){
    return scope?.length&&graphId===run.graphId?null:graph()?.rag
  }
  function refreshRag(){
    const scope=follow?(follow.view.frame?.scope||[]):replay?.scope||runtimeScope()
    const g=follow?data.graphs.find(item=>item.id===follow.graphId):graph()
    if(!g?.rag||!scope||replay?.comparison||run.staticOnly||scope.length&&g.id===run.graphId){
      ragInspector.detach()
      return
    }
    const latest=run.states.get(scopeKey(scope))
    const snapshot=follow?follow.view.state:replay?replay.steps[replay.index]:
      run.status==='completed'&&latest?.lastChange||latest
    const node=canvasView.querySelector('.ri-retrieve')
    const phase=canvasView.querySelector('.ri-decide[data-run-status=running]')?'deciding':
      canvasView.querySelector('.ri-refine[data-run-status=running]')?'refining':
      node?.dataset.runStatus==='running'?'searching':
      canvasView.querySelector('.ri-answer[data-run-status=running]')?'answering':
      run.status==='failed'&&!replay&&!follow?'failed':'ready'
    // Historical steps must not inherit evidence collected later in the run.
    const evidence=replay?null:(follow?.view.runtime||run.runtime).summary(scope,g.rag).patterns.find(p=>p.id===(g.rag.strategy==='agentic'?'agentic-rag':'rag'))?.evidence
    ragInspector.sync(canvasView.parentElement,g,replay?.source||run,snapshot,node,phase,scopeKey(scope),evidence,ragQuestion(g,scope))
  }
  function renderTrace(){
    if(!tracePane||!run||run.project!==openedDirectory||run.revision!==baseData?.revision)return
    runSummary.textContent=(run.profile==='lab'?'Lab':'DeepSeek')+' · '+(run.loading&&!run.running?'Загрузка…':runLabels[run.status])
    runSummary.className='run-status '+run.status
    replayButton.hidden=!!follow||!canReplay()
    if(followButton)followButton.hidden=!canFollow()
    if(follow)syncFollow()
    refreshRag()
    if(liveDetails && runScope())renderNodeActivity(scopeKey(runScope()))
    if(pane==='architecture') {
      const current=runScope()
      explorer.refresh(current&&!drafts.size?run.replay.history(current):null,run.profile==='lab'?'Lab':'DeepSeek')
    }
    if(pane!=='trace')return
    tracePane.replaceChildren()
    const top=el('div',null,'run-top')
    if(run.persisted){
      if(run.running)top.append(button('Приостановить',()=>jobAction('pause')))
      else if(!run.loading&&['waiting','paused','failed','blocked'].includes(run.status)&&
        !ragQuestion(graph(),runtimeScope()))top.append(button('Возобновить',resumePersistent))
      if(!run.running&&run.error)top.append(button('Обновить трассу',()=>pollPersistent(run)))
      top.append(button('Архив событий',()=>openEventArchive()),button('Закрыть трассу',closePersistentTrace))
    }else if(run.running)top.append(button('Остановить',()=>run.controller.abort()))
    else top.append(button('Очистить трассу',closePersistentTrace))
    tracePane.append(top)
    const {counts,latestTool}=run.replay
    const counters=el('div',null,'run-counts')
    counters.setAttribute('role','group')
    counters.setAttribute('aria-label','Выполнения узлов и вызовы за весь запуск')
    for(const [key,name] of [['nodes','Узлы'],['model','Модель'],['tool','Инструменты']]){
      counters.append(el('span',name+' · '+counts[key]))
    }
    counters.title='Выполнения узлов, обращения к модели и вызовы инструментов за все попытки. Переиспользованные результаты не учитываются.'
    tracePane.append(counters)
    if(latestTool)tracePane.append(toolSummary(latestTool))
    if(run.parentId){
      tracePane.append(el('p','Ветка от '+run.parentId.slice(0,8)+(run.forkCheckpoint?' · checkpoint '+run.forkCheckpoint.slice(0,8):''),'branch-origin'))
      if(run.loadingParents)tracePane.append(el('p','Загружаем исходную историю…','muted'))
      if(run.parentError)tracePane.append(el('p','Не удалось загрузить исходную историю. '+run.parentError,'error'),button('Повторить загрузку',()=>{void loadParents(run);renderTrace()}))
      if(canCompare())tracePane.append(compareButton())
      else if(!run.running&&!run.persisted&&run.parent&&!run.replay.has([])){
        tracePane.append(button('Вернуться к исходному запуску',()=>{
          run=run.parent
          showGraph(run.graphId)
          openReplay()
        }))
      }
    }
    if(run.persisted)tracePane.append(el('p','PostgreSQL · '+run.id.slice(0,8)+' · попытка '+run.attempt+(run.checkpoint?' · checkpoint '+run.checkpoint.slice(0,8):''),'muted'))
    if(run.isolation)tracePane.append(el('p',run.isolation==='network-namespace'?'Lab · изоляция сети':['python-audit','postgres-lab'].includes(run.isolation)?'Lab · сетевые вызовы Python ограничены':'DeepSeek · доверенное Python-окружение','muted'))
    if(run.error)tracePane.append(el('p',run.error,'error'))
    const scope=runScope()||[],key=scopeKey(scope)
    const options=[...run.scopes.values()]
    if(options.length>1)tracePane.append(scopePicker(options,scope,'trace'))
    if(runtimeScope()){
      const summary=run.runtime.summary(scope,ragBinding(scope))
      const primary=summary.patterns.find(p=>['rag','agentic-rag'].includes(p.id)&&p.evidence)||summary.patterns.find(p=>p.id===graph()?.architecture?.primary)||summary.patterns[0]
      const link=button('Архитектура запуска'+(primary?' · '+explorer.title(primary.id):''),()=>{
        run.staticOnly=false
        showPane('architecture')
      })
      link.className='runtime-link'
      if(['rag','agentic-rag'].includes(primary?.id)&&primary.evidence)link.dataset.evidence=primary.evidence
      tracePane.append(link)
    }
    const grid=el('div',null,'run-grid')
    const latest=run.states.get(key),stateBox=el('div'),timeline=el('div')
    const state=graph()?.rag&&run.status==='completed'&&latest?.lastChange||latest
    stateBox.append(el('h3','State · '+scopeName(scope)))
    if(state){
      rag.sources(stateBox,graph(),state.value,run)
      stateBox.append(el('p',state.changed.length?'Последнее изменение · '+state.changed.join(', '):'Снимок без изменений','muted'),el('pre',JSON.stringify(state.value,null,2),'run-json'))
      if(state.changed.length){
        const diff=el('details');diff.append(el('summary','До и после изменения'))
        diff.append(el('pre',JSON.stringify(Object.fromEntries(state.changed.map(name=>[name,{before:state.before[name]??null,after:state.value?.[name]??null}])),null,2),'run-json'));stateBox.append(diff)
      }
    }
    else stateBox.append(el('p','Ожидается снимок State.','muted'))
    if(run.tokens)stateBox.append(el('h3','Ответ модели'),el('pre',run.tokens,'run-json'))
    if(run.outcome?.output!==undefined)stateBox.append(el('h3','Выход Runnable'),el('pre',JSON.stringify(run.outcome.output,null,2),'run-json'))
    timeline.append(el('h3','События'))
    const list=el('div',null,'run-timeline')
    for(const {event,time} of run.timeline.slice(-80).reverse()){
      const name={node_start:'Начало',node_end:event.cached?'Из checkpoint':event.interrupted?'Ожидание':event.error?'Ошибка':'Завершение',call_start:'Вызов',call_end:'Ответ',interrupt:'Прерывание',result:'Результат',run_start:'Запуск',error:'Ошибка',state:'State',attempt_start:event.recovered?'Восстановление':'Попытка',checkpoint:'Checkpoint'}[event.type]||event.type
      const item=el('div',null,'run-event')
      const call=event.type==='call_start'||event.type==='call_end'
      const subject=run.replay.callName(event)||event.node||event.entry||event.type
      item.append(el('small',time),el('strong',name+' · '+subject))
      if(event.call_kind==='tool'){
        const args=toolArguments(event.args)
        if(args)item.append(el('code',args))
        if(!event.error&&event.output!=null){
          const value=event.output?.type==='tool'?event.output.content:event.output
          if(value!=null)item.append(el('code','→ '+compact(displayValue(value),240)))
        }
      }
      if(call&&event.error)item.append(el('span',event.error,'error'))
      item.append(el('small',call&&event.node?'Узел · '+event.node:scopeName(event.scope)))
      if(event.type==='checkpoint')item.append(el('small','Следующие узлы · '+(event.next||[]).join(', ')))
      if(event.persistedAttempt)item.append(el('small','Попытка '+event.persistedAttempt))
      if(event.changed?.length)item.append(el('small',event.changed.join(', ')))
      if(event.task_id)item.append(el('small','Вызов '+event.task_id.slice(0,8)))
      if(event.triggers?.length)item.append(el('small',event.triggers.join(' · ')))
      if(event.type==='interrupt')item.append(el('pre',JSON.stringify(event.value,null,2),'run-json'))
      list.append(item)
    }
    timeline.append(list);grid.append(stateBox,timeline);tracePane.append(grid)
  }

  // Follow is a presentation cursor. It never submits a job, pauses a worker,
  // changes a checkpoint, or borrows the current State for an earlier frame.
  function canFollow(){
    if(follow)return true
    return mode==='flow'&&run&&run.project===openedDirectory&&run.revision===baseData?.revision&&
      !drafts.size&&!connection&&!editing&&!replay?.comparison&&runScope()&&
      (run.running||(!run.loading&&run.route.length>0))
  }
  function beginFollow(){
    endFollow()
    pauseReplay()
    selected=selectedEdge=pane=null
    run.staticOnly=false
    run.pattern=null
    // The toolbar must continue to launch the original entry point even if
    // the camera is inside a separately compiled child when execution ends.
    graphId=run.graphId
    follow={owner:run,index:-1,playing:!panel.hidden,live:run.running&&!panel.hidden,zoom:replay?replay.zoom:zoomLevel}
    zoomLevel=null
    setPosition(run.running?run.route.length-1:0)
  }
  function endFollow(keepScope=false){
    if(!follow)return
    if(keepScope&&follow.owner===run){
      graphId=follow.graphId
      run.scopeByGraph.set(graphId,follow.view.frame?.scope||[])
    }
    clearTimeout(follow.timer)
    camera.stop()
    follow.owner.route.release()
    zoomLevel=follow.zoom
    follow=null
  }
  function pauseFollow(){
    if(!follow)return
    clearTimeout(follow.timer)
    follow.timer=null
    follow.playing=false
    follow.live=false
    updateTransport()
  }
  function manualCamera(){
    if(!follow)return
    pauseFollow()
    camera.stop()
    follow.manual=true
  }
  function setPosition(index){
    const route=run.route
    follow.index=Math.min(route.length-1,Math.max(0,index))
    follow.view=route.view(follow.index,follow.live)
    const scope=follow.view.frame?.scope||[]
    follow.graphId=scopeGraph(scope)||run.graphId
    follow.manual=false
    zoomLevel=null
  }
  function followElements(){
    const {frame,lastTool}=follow.view
    const current=data.graphs.find(g=>g.id===follow.graphId)
    const elements=graphElements(current,frame?.scope||[],follow.view,false)
    follow.marks=run.route.route(frame,elements)
    // A sub-frame tool can start and finish between two paints. Keep it
    // alongside the active node, never invent a link to a sibling scope.
    if(follow.live&&run.running&&lastTool&&!frame?.tool&&scopeKey(frame?.scope)===scopeKey(lastTool.scope)){
      follow.marks.recent=run.route.route(lastTool,elements)
    }
    return elements
  }
  function focusRoute(resized=false){
    if(!follow||follow.manual||!canvasView?.isConnected)return
    const targets=['.follow-current','.follow-recent','.follow-origin'].flatMap(cls=>Array.from(canvasView.querySelectorAll('.node'+cls)))
    const managed=canvasView.querySelector('.ri-decide')&&canvasView.clientWidth>1060
    camera.focus(canvasView,targets,{instant:follow.live||resized,speed,scope:scopeKey(follow.view.frame?.scope),minFit:managed ? .78 : .9})
  }
  function advanceFollow(index,play=false,live=false){
    clearTimeout(follow.timer)
    follow.timer=null
    follow.playing=play
    follow.live=live
    setPosition(index)
    canvasElements=followElements()
    draw(canvasView,canvasElements,null,true)
    focusRoute()
    syncFollow()
  }
  function syncFollow(){
    const last=run.route.length-1
    // Live consumes one snapshot per browser paint, regardless of how
    // many callbacks arrived. Timed replay still visits every single frame.
    if(follow.live&&follow.playing&&last>=0&&
       (follow.index!==last||follow.view.offset!==run.route.offset))return advanceFollow(last,true,true)
    if(follow.index<0&&last>=0)return advanceFollow(0,follow.playing)
    if(!run.running&&!run.loading&&follow.index>=last)follow.playing=follow.live=false
    updateTransport()
    if(!follow.playing||follow.timer||follow.index>=last)return
    const current=follow
    const delay=Math.max(0,1100/speed-(performance.now()-current.since))
    current.timer=setTimeout(()=>{
      if(current===follow&&current.playing)advanceFollow(current.index+1,true)
    },delay)
  }
  function updateTransport(){
    if(!follow?.controls)return
    const {back,prev,play,next,last,range,counter,path,now,phase,picker,call}=follow.controls
    const {index,playing,view,live}=follow
    if(follow.presented!==index){
      follow.presented=index
      follow.since=performance.now()
    }
    const count=run.route.length
    const signature=[index,count,playing,live,run.running,run.loading,run.status].join('/')
    if(follow.controls.signature===signature)return
    follow.controls.signature=signature
    const finished=index>=count-1&&!run.running&&!run.loading
    back.disabled=prev.disabled=index<=0
    next.disabled=index>=count-1
    last.disabled=next.disabled&&(!run.running||live)
    if(!run.running)picker.querySelector('option[value="live"]')?.remove()
    picker.value=live?'live':String(speed)
    play.disabled=finished&&count<2
    play.textContent=playing?'Ⅱ':finished?'↻':'▶'
    play.title=playing?'Пауза показа':finished?'Повторить маршрут':'Продолжить показ'
    play.setAttribute('aria-label',play.title)
    range.max=Math.max(1,count)
    range.value=index+1
    range.disabled=count<2
    counter.textContent=(index+1)+' / '+count
    const step=view.frame
    const name=step?.tool||(step?.node==='__start__'?'START':step?.node==='__end__'?'END':step?.node)
    const label=step?.tool?'Инструмент':step?.status==='waiting'?'Ожидание':step?.status==='failed'?'Ошибка':
      step?.node==='__end__'?'Завершение':step?.node==='__start__'?'Старт':'Узел'
    const segments=(step?.scope||[]).map(scopeNode)
    const trail=['Основной граф',...segments].join('  ›  ')
    path.textContent=trail
    path.title=scopeLabel(step?.scope||[])
    path.scrollTop=path.scrollHeight
    now.textContent=step?label+' · '+name+(step.tool?' · '+runLabels[step.status]:''):'Ожидание событий'
    now.title=now.textContent
    call.hidden=!live||!view.lastTool||!!step?.tool
    call.textContent=call.hidden?'':'Последний вызов · '+view.lastTool.tool+' · '+runLabels[view.lastTool.status]
    phase.classList.toggle('is-live',live)
    phase.textContent=live?'Live':finished?(runLabels[run.status]||'Конец'):!playing?(run.running?'Пауза показа':'Запись · пауза'):
      run.running&&index>=count-1?'Сейчас':run.running?'В очереди · '+(count-index-1):'Запись'
    range.setAttribute('aria-valuetext',counter.textContent+' · '+trail+' · '+now.textContent)
  }
  function speedSelect(reschedule){
    const picker=select('Скорость показа',[['0.5','0,5×'],['1','1×'],['2','2×'],['4','4×']])
    picker.title='Скорость показа. Агент продолжает выполняться независимо.'
    picker.value=String(speed)
    picker.onchange=()=>{if(picker.value!=='live')speed=Number(picker.value);reschedule()}
    return picker
  }
  function mountFollow(desk){
    desk.classList.add('following')
    const summary=el('div',null,'follow-summary')
    const path=el('div',null,'follow-path'),now=el('strong'),phase=el('span')
    const call=el('small',null,'follow-call')
    summary.append(path,now,phase,call)
    const strip=el('div',null,'replay-strip follow-strip')
    strip.setAttribute('role','group')
    strip.setAttribute('aria-label','Показ маршрута')
    const control=(text,title,action)=>{
      const b=button(text,action)
      b.title=title
      b.setAttribute('aria-label',title)
      return b
    }
    const back=control('⇤','В начало маршрута',()=>advanceFollow(0))
    const prev=control('‹','Предыдущее событие',()=>advanceFollow(follow.index-1))
    const play=control('▶','Продолжить показ',()=>{
      if(follow.playing)return pauseFollow()
      const restart=follow.index===run.route.length-1&&!run.running
      follow.since=performance.now()
      advanceFollow(restart?0:follow.index,true)
    })
    play.className='primary'
    const next=control('›','Следующее событие',()=>advanceFollow(follow.index+1))
    const latest=()=>advanceFollow(run.route.length-1,run.running,run.running)
    const last=control('⇥','К последнему событию',latest)
    const range=el('input')
    range.type='range'
    range.min='1'
    range.setAttribute('aria-label','Событие маршрута')
    range.oninput=()=>advanceFollow(Number(range.value)-1)
    const counter=el('span')
    const picker=speedSelect(()=>{
      if(picker.value==='live')return latest()
      follow.live=false
      clearTimeout(follow.timer)
      follow.timer=null
      follow.since=performance.now()
      syncFollow()
    })
    if(run.running){
      picker.add(new Option('Live','live'),0)
      picker.title='Live показывает текущий шаг. Скорость 0,5×–4× показывает все переходы по очереди.'
    }
    follow.controls={back,prev,play,next,last,range,counter,path,now,phase,picker,call}
    strip.append(back,prev,play,next,last,range,counter,picker)
    desk.append(summary,strip)
  }

  function canReplay() {
    if(mode!=='flow'||!run||run.running||run.loading||run.loadingParents||drafts.size||connection)return false
    const scope=runScope()
    return scope && scopeGraph(scope)===graphId && run.replay.has(scope)
  }
  function openReplay(scope=runScope(),original=false,index=0) {
    if(follow)endFollow()
    if(!canReplay())return
    pauseReplay()
    run.scopeByGraph.set(graphId,scope)
    const source=original?run.parent:run
    run.staticOnly=false
    const elements=graphElements(graph(),scope,source,false)
    replay={...source.replay.track(scope,elements),index,scope,owner:run,source,graphId,zoom:replay?replay.zoom:zoomLevel}
    zoomLevel=null
    selected=null
    showPane('replay')
  }
  function canCompare() {
    return run?.parent&&canReplay()&&run.parent.replay.has(runScope())
  }
  function compareButton() {
    const control=button('Сравнить с оригиналом',()=>{
      if(!canCompare())return
      pauseReplay()
      const scope=runScope()
      run.staticOnly=false
      const tracks=run.replay.compare(scope,graphElements(graph(),scope,run,true))
      // Positions belong to this pair of runs and this invocation of a graph.
      // Keep them when temporarily opening an individual recording.
      const saved=run.pairs?.get(scopeKey(scope))
      const pair=saved&&tracks.comparison.steps[saved.left]&&tracks.steps[saved.right]?saved:tracks.end
      replay={...tracks,scope,pair,owner:run,graphId,zoom:replay?replay.zoom:zoomLevel}
      zoomLevel=null
      selected=null
      showPane('compare')
    })
    control.className='open-compare'
    return control
  }
  const comparisonLabels={common:'Общий путь',original:'Только оригинал',branch:'Только ветка'}
  function comparedVisit(collection,id){
    if(!replay?.comparison)return
    const original=replay.comparison[collection].has(id)
    if(replay[collection].has(id))return original?'common':'branch'
    if(original)return 'original'
  }
  function openComparedVisit(collection,id){
    const repeat=replay.focused?.collection===collection&&replay.focused.id===id
    const pair=replay.selectVisit(collection,id,replay.pair,repeat)
    if(!pair){
      replay.hint.textContent='Элемент не отмечен ни в одном из двух запусков.'
      return
    }
    replay.focused={collection,id}
    replay.selectPair(pair)
  }
  function iterationLabel(track,node,index){
    const visits=track.nodeVisits.get(node)
    if(!visits||visits.length<2||visits.at(-1).count<2)return ''
    return 'итерация '+track.at(visits,index).count+' из '+visits.at(-1).count
  }
  function forkSummary(){
    const {fork,manual,comparison,steps,splitNodes}=replay
    if(!fork||!manual)return
    // Only name a route change if both recordings show an unambiguous
    // completed step immediately after the fork.
    const single=step=>step?.kind==='nodes'&&step.tasks.length===1&&step.tasks[0].status==='completed'?step.tasks[0].node:null
    const before=single(comparison.steps[fork.left+1]),after=single(steps[fork.right+1])
    const [node]=splitNodes
    const where=splitNodes.size===1?' на шаге '+(node==='__start__'?'START':node):''
    if(before&&after&&before!==after)return 'После правки State'+where+' вместо '+before+' выполнен '+after+'.'
    return 'В точке ветвления'+where+' изменён State.'
  }
  function compareInspector(details){
    const original=run.parent
    const legend=el('div',null,'compare-legend')
    for(const [key,label] of Object.entries(comparisonLabels)){
      const item=el('span',label)
      item.dataset.compare=key
      legend.append(item)
    }
    const bar=details.querySelector('.inspector-header')
    const expand=button('⤢',()=>{
      const wide=details.classList.toggle('expanded')
      expand.textContent=wide?'⤡':'⤢'
      expand.setAttribute('aria-expanded',String(wide))
      expand.setAttribute('aria-label',wide?'Свернуть сравнение':'Развернуть сравнение')
      details.scrollTop=0
    })
    expand.className='expand-compare'
    expand.setAttribute('aria-label','Развернуть сравнение')
    expand.setAttribute('aria-expanded','false')
    bar.lastChild.before(expand)
    const left=replay.comparison.steps,right=replay.steps
    const pairs=el('div',null,'compare-steps')
    const picker=(track,label,name,side,source)=>{
      const titles={start:'START',end:'END',resume:'Восстановление',state:'Обновление State',fork:'Правка State'}
      const box=select(label,track.steps.map((s,i)=>{
        const nodes=[...new Set(s.tasks.map(t=>t.node))]
        const text=titles[s.kind]||nodes.map(node=>[node,iterationLabel(track,node,i)].filter(Boolean).join(' · ')).join(' + ')
        return [i,(i+1)+' · '+text]
      }))
      const row=field(name,box)
      row.dataset.compare=side
      row.title=source.id+' · '+runLabels[source.status]
      pairs.append(row)
      return box
    }
    const a=picker(replay.comparison,'Шаг оригинала','Оригинал','original',original)
    const b=picker(replay,'Шаг ветки','Ветка','branch',run)
    const output=el('div',null,'comparison-output')
    const jumps=el('div',null,'compare-jumps')
    const same=(a,b)=>a&&b&&a.left===b.left&&a.right===b.right
    const go=pair=>{replay.focused=null;replay.selectPair(pair)}
    const back=button('К выбору',()=>go(run.pairs.get(scopeKey(replay.scope))))
    const fork=button('К точке ветвления',()=>go(replay.fork))
    const last=button('К итогам',()=>go(replay.end))
    const summary=forkSummary()
    if(summary){
      const link=button(summary,()=>go(replay.fork))
      link.className='compare-summary'
      link.setAttribute('aria-description','Показать шаги в точке ветвления')
      details.append(link)
    }
    if(replay.fork)jumps.append(fork)
    jumps.append(last,back)
    const more=el('details',null,'compare-more')
    const actions=el('div',null,'branch-actions')
    actions.append(button('Открыть оригинал',()=>openReplay(replay.scope,true,a.selectedIndex)),
      button('К ветке',()=>openReplay(replay.scope,false,b.selectedIndex)))
    more.append(el('summary','Истории запусков'),actions,
      el('div','Оригинал · '+original.id.slice(0,8)+' · '+runLabels[original.status],'muted'),
      el('div','Ветка · '+run.id.slice(0,8)+' · '+runLabels[run.status],'muted'))
    replay.hint=el('p',null,'muted compare-hint')
    replay.hint.setAttribute('role','status')
    details.append(pairs,jumps,output,legend)
    if(replay.deltas.size)details.append(el('p','Δ State означает, что снимки данных после этого шага различаются. Причиной может быть более ранняя правка.','muted compare-delta'))
    details.append(replay.hint,more)
    replay.selectPair=(pair,initial=false)=>{
      replay.pair=pair
      run.pairs??=new Map()
      const key=scopeKey(replay.scope)
      if(!replay.focused)run.pairs.set(key,pair)
      back.hidden=!replay.focused||same(pair,run.pairs.get(key))
      a.selectedIndex=pair.left
      b.selectedIndex=pair.right
      a.title=a.selectedOptions[0].text
      b.title=b.selectedOptions[0].text
      fork.setAttribute('aria-pressed',String(!!same(pair,replay.fork)))
      last.setAttribute('aria-pressed',String(same(pair,replay.end)))
      const x=left[pair.left],y=right[pair.right]
      const manual=y.kind==='fork'&&same(pair,replay.fork)
      const group=x.tasks.length>1||y.tasks.length>1
      const title=manual?'Ручная правка State':group?'State параллельного шага':null
      output.replaceChildren(x.value===undefined||y.value===undefined
        ?el('p','Для сравнения State нужны снимки обоих запусков.','notice')
        :stateDiff({before:x.value,value:y.value},true,same(pair,replay.end),title))
      replay.hint.textContent=group?'Показан общий результат параллельных узлов после применения редьюсеров.':
        'Нажмите на узел или связь, чтобы сравнить шаги. Повторный клик переключает итерации.'
      details.scrollTop=0
      if(!initial){
        const drawing=canvasView.querySelector('svg')
        restoreDetail(drawing)
        markComparison(drawing,true)
      }
    }
    a.onchange=b.onchange=()=>go({left:a.selectedIndex,right:b.selectedIndex})
    replay.selectPair(replay.pair,true)
  }
  function forkSource(step){
    if(!step.checkpoint||step.value===undefined)return
    let parent=replay.source
    while(step.origin&&parent&&parent.replay!==step.origin)parent=parent.parent
    return parent
  }
  function openFork(step,parent){
    pauseReplay()
    const owner=run, deepseek=parent.profile==='deepseek',scope=replay.scope
    const track=replay.comparison?.steps.includes(step)?replay.comparison:replay
    const index=track.steps.indexOf(step)
    const nodes=[...new Set(step.tasks.map(task=>task.node))]
    const origins={start:'от START',end:'после END',resume:'после восстановления',state:'после обновления State',fork:'после правки State'}
    const origin=origins[step.kind]||((step.kind==='pending'?'перед ':'после ')+nodes.join(' + '))
    const heading='Новая ветка '+origin+' · шаг '+(index+1)+' из '+track.steps.length
    const context=[]
    if(scope.length)context.push(scope.map(part=>part.split(':')[0]).join(' → '))
    if(step.tasks.length>1)context.push('Параллельно · '+step.tasks.length)
    for(const node of nodes){
      const iteration=iterationLabel(track,node,index)
      if(iteration)context.push(node+' · '+iteration)
    }
    const box=el('dialog',null,'edit-dialog fork-form')
    box.setAttribute('aria-label','Новая ветка')
    const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
    const snapshot=isObject(step.value)?step.value:{__root__:step.value}
    const state=el('textarea')
    state.value=JSON.stringify(snapshot,null,2)
    state.spellcheck=false
    state.setAttribute('aria-label','State новой ветки')
    const trust=el('input'),confirm=el('input')
    trust.type=confirm.type='checkbox'
    const message=el('p',null,'error')
    message.setAttribute('role','alert')
    // Keep credentials out of the preview, including keys nested in a JSON edit.
    // The server independently checks the patch before saving or running it.
    function privateField(name,value){
      if(/^(?:apikey|authorization|access_token|refresh_token|private_key|database_url|reasoning_content|reasoning|thinking)$|(?:^|_)(?:api_key|password|secret)$/.test(name.toLowerCase().replaceAll('-','_')))return true
      if(typeof value==='string')return /postgres(?:ql)?:\/\/|sk-[A-Za-z0-9_-]{16,}/i.test(value)
      return value!==null&&typeof value==='object'&&Object.entries(value).some(([k,v])=>privateField(k,v))
    }
    function readChanges(){
      const edited=JSON.parse(state.value)
      if(!isObject(edited))throw new Error('Введите объект JSON с полями State.')
      const changes=parent.replay.changes({before:snapshot,value:edited}).filter(item=>item.after!==undefined)
      if(changes.length>160)throw new Error('За один запуск можно изменить до 160 полей.')
      for(const {name,before,after} of changes){
        if(/\[(?:redacted[^\]]*|depth limit|item limit|event size limit)\]/.test(JSON.stringify(before)))
          throw new Error('Поле «'+name+'» скрыто или показано частично. Оставьте его без изменений.')
        if(privateField(name,after))throw new Error('Не добавляйте секреты и служебные поля в State ветки.')
      }
      return changes
    }
    const preview=el('div',null,'fork-preview')
    state.oninput=()=>{
      message.textContent=''
      preview.replaceChildren()
      let changes
      try{changes=readChanges()}catch(error){
        if(!(error instanceof SyntaxError))message.textContent=error.message
        return
      }
      if(!changes.length)return
      const table=el('table')
      const header=table.createTHead().insertRow()
      header.append(el('th','Поля ('+changes.length+')'),el('th','Оригинал'),el('th','Ветка'))
      const body=table.createTBody()
      for(const {name,before,after} of changes){
        const old=JSON.stringify(before)??'Нет поля',next=JSON.stringify(after)
        // Keep the first differing character visible even in a long list.
        let diff=0
        while(diff<old.length&&old[diff]===next[diff])diff++
        const offset=diff>64?diff-16:0
        const excerpt=text=>(offset?'…':'')+compact(text.slice(offset),88)
        body.insertRow().append(el('th',name),el('td',excerpt(old),'replay-old'),el('td',excerpt(next),'replay-new'))
      }
      preview.append(table)
    }
    const summary=(deepseek?'DeepSeek':'Lab')+' · запуск '+parent.id.slice(0,8)+' · версия '+parent.revision.slice(0,8)
    box.append(el('h2',heading))
    if(context.length)box.append(el('strong',context.join(' · ')))
    if(step.kind==='pending')box.append(el('p','Шаг прерван. Используется последний сохранённый State.','notice'))
    box.append(el('p',summary,'branch-origin'),
      el('p',step.next?.length?'Следующие узлы · '+step.next.join(', ')+'. После изменения State маршрут может измениться.':'После последнего шага можно сохранить новый итоговый State.'),
      field('State новой ветки · JSON',state),preview,
      el('p','Изменённые поля заменяются целиком. Пропущенные и скрытые поля сохраняются. Исходный запуск останется без изменений.','muted'),
      field('Доверяю коду проекта',trust))
    if(scope.length)box.append(el('p','Выполнение продолжится внутри подграфа и вернётся в основной граф. Незавершённые параллельные задачи этого шага могут выполниться повторно.','notice'))
    if(deepseek)box.append(field('Подтверждаю расходы DeepSeek',confirm))
    const actions=el('div',null,'dialog-actions')
    const cancel=button('Отмена',()=>box.close())
    const launch=button('Продолжить в новой ветке',async()=>{
      if(!trust.checked||deepseek&&!confirm.checked){message.textContent='Подтвердите доверие к коду и параметры запуска.';return}
      if(busy||run!==owner||!canReplay()||graphId!==scopeGraph(scope)||parent.revision!==baseData.revision||openedDirectory!==parent.project){
        message.textContent='Откройте шаг заново на сохранённой версии графа.'
        return
      }
      try{
        const changes=readChanges()
        const patch=Object.fromEntries(changes.map(item=>[item.name,item.after]))
        const checkpoint_id=step.checkpoint,child_id=crypto.randomUUID()
        const consent={trusted:true,...(deepseek?{confirmed:true}:{})}
        launch.disabled=cancel.disabled=true
        if(parent.persisted){
          const job=await jobRequest('fork',{run_id:parent.id,child_id,checkpoint_id,scope,patch,revision:parent.revision,mode:parent.profile,...consent})
          box.close()
          if(run===owner&&openedDirectory===parent.project&&baseData.revision===parent.revision)openPersistentRun(job,{fresh:true,parent})
          void refreshJobs(false)
        }else{
          box.close()
          await startApplication({...parent.options,run_id:child_id,fork:{parent_id:parent.id,checkpoint_id,scope,patch},...consent},parent.graphId,parent)
        }
      }catch(failure){
        message.textContent=failure instanceof SyntaxError?'Проверьте синтаксис JSON.':failure.message
        launch.disabled=cancel.disabled=false
      }
    })
    launch.className='primary'
    box.oncancel=event=>{if(launch.disabled)event.preventDefault()}
    actions.append(cancel,launch)
    box.append(message,actions)
    box.addEventListener('close',()=>box.remove(),{once:true})
    shadow.append(box)
    box.showModal()
  }
  function pauseReplay() {
    if(!replay)return
    clearInterval(replay.timer)
    replay.timer=null
    if(replay.play){
      replay.play.textContent='▶'
      replay.play.title='Воспроизвести'
      replay.play.setAttribute('aria-label',replay.play.title)
    }
  }
  function seek(index,playing=false) {
    if(!replay)return
    const last=replay.steps.length-1
    replay.index=Math.max(0,Math.min(index,last))
    if(!playing||replay.index===last)pauseReplay()
    const {scrollLeft,scrollTop}=canvasView
    canvasView.replaceChildren()
    draw(canvasView,canvasElements)
    canvasView.scrollLeft=scrollLeft
    canvasView.scrollTop=scrollTop
    renderStep()
  }
  function jumpToVisit(visits) {
    pauseReplay()
    if(!visits?.length){
      replay.hint.textContent='Этот элемент не отмечен в истории запуска.'
      return
    }
    const visit=replay.at(visits,replay.index)
    const next=visit?.index===replay.index ? visits[visits.indexOf(visit)+1] : visit
    seek((next||visits[0]).index)
  }
  function replayControls() {
    const strip=el('div',null,'replay-strip')
    strip.setAttribute('role','group')
    strip.setAttribute('aria-label','Воспроизведение истории')
    function control(symbol,label,fn) {
      const b=button(symbol,fn)
      b.title=label
      b.setAttribute('aria-label',label)
      return b
    }
    const last=replay.steps.length-1
    replay.first=control('⇤','В начало',()=>seek(0))
    replay.prev=control('‹','Шаг назад',()=>seek(replay.index-1))
    replay.next=control('›','Шаг вперёд',()=>seek(replay.index+1))
    replay.last=control('⇥','В конец',()=>seek(last))
    replay.play=control('▶','Воспроизвести',()=>{
      if(replay.timer){pauseReplay();return}
      if(replay.index===last)seek(0)
      replay.play.textContent='Ⅱ'
      replay.play.title='Пауза'
      replay.play.setAttribute('aria-label','Пауза')
      replay.timer=setInterval(()=>seek(replay.index+1,true),1500/speed)
    })
    replay.play.className='primary'
    replay.play.disabled=!last
    const range=el('input')
    range.type='range'
    range.min='1'
    range.max=last+1
    range.setAttribute('aria-label','Шаг выполнения')
    range.oninput=()=>seek(Number(range.value)-1)
    replay.range=range
    replay.counter=el('span')
    strip.append(replay.first,replay.prev,replay.play,replay.next,replay.last,range,replay.counter,speedSelect(()=>{
      if(replay.timer){
        clearInterval(replay.timer)
        replay.timer=setInterval(()=>seek(replay.index+1,true),1500/speed)
      }
    }))
    return strip
  }
  function stateDiff(step,comparison=false,finalStep=true,title=null) {
    const list=el('div',null,comparison?'replay-changes compare-state':'replay-changes')
    const changes=run.replay.changes(step)
    const summary=step.kind==='start'?'Входной State':changes.length?'Изменения State · '+changes.length:'State без изменений'
    const complete=run.status==='completed'&&run.parent?.status==='completed'
    const context=title||(!finalStep?'State на выбранных шагах':!complete?'Последний State':changes.length?'Что изменилось в State':'Итоговый State')
    const heading=el('strong',comparison?context+(changes.length?' · различий '+changes.length:' совпадает'):summary)
    if(comparison)heading.setAttribute('aria-live','polite')
    list.append(heading)
    const tabs=el('div',null,'changed-fields')
    const fields=[]
    let activeField=0
    if(comparison&&changes.length>1){
      tabs.setAttribute('role','group')
      tabs.setAttribute('aria-label','Различия State')
      // Remember the selected field for this pair only. A detour to the
      // fork may have a completely different set of changed fields.
      run.comparisonFields??=new Map()
      const key=JSON.stringify([replay.scope,replay.pair.left,replay.pair.right])
      activeField=changes.findIndex(change=>change.name===run.comparisonFields.get(key))+1
      for(const [index,name] of ['Все',...changes.map(change=>change.name)].entries()){
        const tab=button(name,()=>{
          if(index)run.comparisonFields.set(key,name)
          else run.comparisonFields.delete(key)
          for(const item of tabs.children)item.setAttribute('aria-pressed',String(item===tab))
          fields.forEach((field,i)=>field.hidden=index!==0&&index!==i+1)
        })
        tab.setAttribute('aria-pressed',String(index===activeField))
        tabs.append(tab)
      }
      list.append(tabs)
    }
    const json=value=>value===undefined?'Нет поля':JSON.stringify(value,null,2)
    for(const {name,before,after} of changes){
      const field=el('div',null,'replay-field')
      fields.push(field)
      field.hidden=activeField!==0&&activeField!==fields.length
      field.append(el('code',name))
      const appended=Array.isArray(before)&&Array.isArray(after)&&after.length>before.length&&
        before.every((item,i)=>JSON.stringify(item)===JSON.stringify(after[i]))
      if(appended&&!comparison){
        field.append(el('small','Добавлено · '+before.length+' → '+after.length),
          el('pre',json(after.slice(before.length)),'replay-new'))
        const full=el('details')
        full.append(el('summary','До и после целиком'),el('pre',json(before),'replay-old'),el('pre',json(after),'replay-new'))
        field.append(full)
      }else{
        if(step.kind!=='start')field.append(el('small',comparison?'Оригинал':'До'),el('pre',json(before),'replay-old'))
        field.append(el('small',comparison?'Ветка':step.kind==='start'?'Вход':'После'),el('pre',json(after),'replay-new'))
      }
      list.append(field)
    }
    return list
  }
  function renderStep() {
    const {index,steps,body,range,counter}=replay
    const step=steps[index],last=steps.length-1
    replay.first.disabled=replay.prev.disabled=index===0
    replay.last.disabled=replay.next.disabled=index===last
    range.value=index+1
    counter.textContent=(index+1)+' / '+steps.length
    const labels={start:'START',end:'END',resume:'Восстановление',state:'Обновление State',fork:'Новая ветка'}
    const title=labels[step.kind]||[...new Set(step.tasks.map(t=>t.node))].join(' + ')
    range.setAttribute('aria-valuetext','Шаг '+(index+1)+' из '+steps.length+' · '+title)
    const heading=el('h3',title,'replay-title')
    heading.setAttribute('aria-live','polite')
    const full=el('details')
    full.open=body.querySelector('.snapshot')?.open||false
    full.className='snapshot'
    full.append(el('summary','State целиком'),el('pre',JSON.stringify(step.value,null,2)??'Снимка нет','run-json replay-snapshot'))
    const meta=[]
    if(run.persisted)meta.push('Попытка '+step.attempt)
    if(step.tasks.length>1)meta.push('Параллельно · '+step.tasks.length)
    for(const task of step.tasks){
      const iteration=iterationLabel(replay,task.node,index)
      if(iteration)meta.push(task.node+' · '+iteration)
      if(task.status!=='completed')meta.push(task.node+' · '+runLabels[task.status])
      const otherCalls=task.calls.filter(name=>!task.tools.some(tool=>tool.name===name))
      if(otherCalls.length)meta.push(otherCalls.join(', '))
    }
    body.replaceChildren(heading)
    if(meta.length)body.append(el('div',meta.join(' · '),'muted'))
    const parent=forkSource(step)
    if(parent){
      const create=button('Ветка отсюда',()=>openFork(step,parent))
      create.className='open-fork'
      body.append(create)
    }
    const routes=[]
    canvasElements.edges.forEach((edge,i)=>{
      if(replay.at(replay.edgeVisits.get(i),index)?.index!==index)return
      const label=id=>canvasElements.nodes.find(n=>n.id===id)?.label||id
      routes.push(label(edge.source)+' → '+label(edge.target)+(edge.label?' · '+edge.label:''))
    })
    if(routes.length)body.append(el('div',routes.join('  /  '),'replay-route'))
    for(const task of step.tasks)for(const tool of task.tools)body.append(toolSummary(tool))
    if(step.kind==='pending')body.append(el('p','Шаг прерван. Показан последний сохранённый State.','notice'))
    if(step.tasks.length&&!routes.length)body.append(el('p','По записи нельзя однозначно определить переход.','muted'))
    if(step.kind==='resume')body.append(el('p','State при возобновлении из checkpoint.','muted'))
    if(step.kind==='fork')body.append(el('p','State в точке ответвления.','branch-origin'))
    rag.sources(body,graph(),step.value,replay.source)
    body.append(stateDiff(step),full)
    replay.hint=el('p','Нажмите на узел или связь, чтобы перейти к этому шагу. Повторный клик переключает итерации.','muted')
    body.append(replay.hint)
    body.parentElement.scrollTop=0
  }
  function replayInspector(details) {
    if(canCompare()){
      const original=replay.source!==run
      const actions=el('div',null,'branch-actions')
      actions.append(original?button('К ветке',()=>openReplay(replay.scope)):button('Открыть оригинал',()=>openReplay(replay.scope,true)),compareButton())
      details.append(el('div',(original?'Оригинал':'Ветка')+' · '+replay.source.id.slice(0,8),'branch-origin'),actions)
    }
    const options=[...run.scopes.values()].filter(scope=>run.replay.has(scope)&&scopeGraph(scope)===graphId)
    if(options.length>1){
      const choose=select('Вызов подграфа',options.map(scope=>[scopeKey(scope),scopeName(scope)]))
      choose.value=scopeKey(replay.scope)
      choose.onchange=()=>openReplay(JSON.parse(choose.value))
      details.append(choose)
    }
    replay.body=el('div',null,'replay-body')
    details.append(replay.body)
    renderStep()
  }

  function renderNodeActivity(key) {
    const dynamic=canvasElements.nodes.find(n=>n.id===selected)?.runtime
    if(dynamic?.tool){
      const t=dynamic.tool
      const details=el('div',null,'runtime-note')
      details.append(el('strong',t.called?(runLabels[t.status]||'Вызван')+' · '+t.count+'×':'Доступен модели · без вызовов'))
      if(Number.isFinite(t.lastMs))details.append(el('div','Последний вызов · '+t.lastMs+' мс'))
      liveDetails.replaceChildren(details)
      const tasks=[...run.tasks.values()].filter(task=>scopeKey(task.scope)===key)
      const visits=tasks.flatMap(task=>task.tools.filter(tool=>tool.name===t.name))
      for(const tool of visits.slice(-8).reverse())liveDetails.append(toolSummary(tool))
      return
    }
    const tasks=[...run.tasks.values()].filter(task=>task.node===selected&&scopeKey(task.scope)===key)
    const latest=tasks.at(-1)
    if(!latest){liveDetails.replaceChildren();return}
    const visits=new Set(tasks.map(task=>task.task_id||task.id)).size
    const summary=el('p','Итераций · '+visits+(run.persisted?' · выполнений в истории '+tasks.length:''),'muted')
    const heading=el('h3','Последний вызов · '+runLabels[latest.status])
    liveDetails.replaceChildren(heading,summary)
    const config=graph()?.rag
    if(config&&[config.retrieve,config.answer,config.clarify,config.decide,config.refine].includes(selected))rag.sources(liveDetails,graph(),run.states.get(key)?.value,run)
    const calls=run.timeline.filter(({event})=>event.type==='call_start'&&event.node===selected&&
      event.persistedAttempt===latest.persistedAttempt&&event.scope?.includes(selected+':'+latest.task_id))
    for(const {event} of calls)if(event.call_kind==='model'){
      liveDetails.append(el('p','Модель · '+run.replay.callName(event)))
    }
    for(const tool of latest.tools)liveDetails.append(toolSummary(tool))
    const update=latest.update??(latest.status==='completed'?run.updates.get(key+' '+selected):undefined)
    if(latest.input!==undefined)liveDetails.append(el('h3','Вход узла'),el('pre',JSON.stringify(latest.input,null,2),'run-json'))
    if(update!==undefined)liveDetails.append(el('h3','Обновление узла'),el('pre',JSON.stringify(update,null,2),'run-json'))
  }

  function post(endpoint, inputs, requestSignal) {
    return fetch(new URL('ai-infra/modules/langgraph-builder/' + endpoint, document.baseURI), {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-ai-infra-view': '1' },
      body: JSON.stringify({ cwd, sessionId, inputs }), signal: requestSignal,
    })
  }
  async function request(endpoint, inputs, requestSignal=signal) {
    const response=await post(endpoint,inputs,requestSignal)
    const payload = await response.json()
    if (!response.ok || !payload.data) throw Object.assign(new Error(payload.error || 'Не удалось прочитать проект.'), {code:payload.code})
    return payload.data
  }
  async function inspect(preserve=false) {
    if (busy) return
    if (drafts.size) {
      error.textContent='Сохраните изменения или отмените черновики перед повторной индексацией.'
      return
    }
    const previous=data?.graphs.find(g=>g.id===graphId)
    operation?.abort()
    const controller = new AbortController()
    operation = controller
    const path = preserve===true&&openedDirectory?openedDirectory:directory.value.trim() || '.'
    const scanSignal = AbortSignal.any([signal, controller.signal])
    error.textContent = ''
    status.textContent = 'Чтение исходников и построение индекса…'
    build.disabled = true
    busy=true
    editControlsStatus()
    try {
      const next = await request('application-inspect', { directory: path, backend: backend.value }, scanSignal)
      if (scanSignal.aborted) return
      if(run&&(run.project!==path||run.revision!==next.revision)){run.controller.abort();run=null;runForm=null}
      if(openedDirectory!==path){historyPanel=null;jobList=[]}
      data = next
      baseData=next
      staleDrafts=false
      loaded.clear()
      plan=null
      warnings=[]
      openedDirectory = path
      graphId = next.graphs.find(g => g.exports.length || g.compile)?.id || next.graphs[0]?.id
      // Prefer a top-level graph over its subgraphs when both were discovered.
      const nested = new Set(next.graphs.flatMap(g => g.nodes.map(n => n.subgraph).filter(Boolean)))
      graphId = next.graphs.find(g => !nested.has(g.id) && g.kind === 'StateGraph')?.id || graphId
      if (preserve===true && previous) {
        graphId=next.graphs.find(g=>g.name===previous.name&&g.source.path===previous.source.path)?.id||graphId
      } else {
        selected=null
        selectedEdge=null
        zoomLevel=null
        pane=null
        connection=null
        runForm=null
        query=''
        mode=graphId?'flow':'map'
        editing=false
        openedFile=null
      }
      const names = {ready:'Graphify', selected:'Python AST', unverified:'Импорт Graphify · версия не подтверждена',
        graphify_missing:'Graphify не найден · Python AST', graphify_failed:'Graphify не завершил сборку · Python AST',
        invalid_import:'Некорректный импорт · Python AST', graphify_invalid:'Не удалось разобрать Graphify · Python AST',
        graphify_limit:'Карта Graphify слишком велика · Python AST'}
      status.textContent = (names[next.index.status] || next.index.engine) + (next.index.version ? ' · ' + next.index.version : '') +
        ' · ' + next.files.length + ' файлов · ' + next.graphs.length + ' графов' +
        (next.index.nodes != null ? ' · ' + next.index.nodes + ' элементов · ' + next.index.edges + ' связей' : '')
      form.hidden=true
      if(preserve!==true)onOpen()
      render(preserve===true&&openedFile?{path:openedFile,line:1}:undefined)
    } catch (failure) {
      if (!scanSignal.aborted) {
        error.textContent = failure.message
        status.textContent = data ? 'Открыт предыдущий снимок' : ''
      }
    } finally {
      if (!scanSignal.aborted && operation === controller) {busy=false;build.disabled=false;editControlsStatus();if(data)void refreshJobs(true)}
    }
  }

  function input(label,value='',placeholder='') {
    const node=el('input')
    node.setAttribute('aria-label',label)
    node.value=value
    node.placeholder=placeholder
    return node
  }
  function openWizard() {
    if(busy||drafts.size){
      onOpen()
      error.textContent=busy?'Дождитесь завершения операции.':'Сохраните изменения или отмените черновики перед созданием нового проекта.'
      return
    }
    const box=el('dialog',null,'application-wizard')
    box.setAttribute('aria-label','Создание Python-приложения')
    const title=el('h2','Новое Python-приложение')
    const closeButton=button('Закрыть',()=>{if(!creating)box.close()})
    const top=el('div',null,'wizard-top')
    top.append(title,closeButton)
    const workspace=el('div',null,'wizard-workspace')
    const options=el('div',null,'wizard-options')
    const parent=input('Каталог размещения','.')
    const name=input('Имя проекта','my-application')
    const kind=select('Тип приложения',[
      ['workflow','LangGraph · свой граф'],
      ['parallel','LangGraph · параллельная проверка'],
      ['chain','LangChain · цепочка Runnable'],
      ['agent','LangChain · агент с инструментом'],
    ])
    const goal=el('textarea')
    goal.setAttribute('aria-label','Задача приложения')
    goal.value='Ответь на вопрос пользователя. При необходимости используй доступный справочник.'
    goal.maxLength=1000
    const provider=select('Провайдер модели',[
      ['fake','Локальная тестовая модель'],
      ['deepseek','DeepSeek'],
      ['openai','OpenAI'],
    ])
    const model=input('Идентификатор модели','','По умолчанию')
    const http=el('input')
    http.type='checkbox'
    http.setAttribute('aria-label','Добавить HTTP API')
    const httpLabel=field('Добавить HTTP API (FastAPI)',http)
    httpLabel.className='wizard-check'
    const setupRag=el('input')
    setupRag.type='checkbox'
    const ragLabel=field('Настроить RAG после создания',setupRag)
    ragLabel.className='wizard-check'
    const providerModel=field('Идентификатор модели',model)
    providerModel.hidden=true
    const moduleLabel=el('p','', 'muted')
    options.append(field('Каталог размещения (в рабочей папке)',parent),field('Имя проекта',name),moduleLabel,
      field('Тип приложения',kind),field('Инструкция для модели',goal),field('Провайдер',provider),providerModel,httpLabel,ragLabel)
    const stagePanel=el('div',null,'wizard-stages')
    options.append(stagePanel)
    const steps=[
      {id:'prepare',kind:'normalize'},
      {id:'answer',kind:'model'},
      {id:'finish',kind:'format'},
    ]
    const blockTypes=[
      ['normalize','Подготовить текст'],
      ['model','Вызвать модель'],
      ['lookup','Вызвать локальный инструмент'],
      ['format','Форматировать результат'],
      ['passthrough','Пользовательская функция'],
    ]
    const summary=el('div',null,'wizard-preview')
    const notice=el('p','Настройте приложение и сформируйте предварительный план.','muted')
    notice.setAttribute('role','status')
    notice.tabIndex=-1
    const problem=el('p','','error')
    problem.setAttribute('role','alert')
    const previewArea=el('div')
    summary.append(notice,problem,previewArea)
    workspace.append(options,summary)
    const actions=el('div',null,'wizard-actions')
    const previewButton=button('Предпросмотр проекта',preview)
    const createButton=button('Создать проект',create)
    createButton.className='primary'
    createButton.disabled=true
    actions.append(previewButton,createButton)
    box.append(top,workspace,actions)
    shadow.append(box)
    let serial=0,reviewed=null,creating=false,planning=false
    const controller=new AbortController()
    signal.addEventListener('abort',()=>controller.abort(),{once:true})
    const requestSignal=AbortSignal.any([signal,controller.signal])
    box.addEventListener('cancel',e=>{if(creating)e.preventDefault()})
    box.addEventListener('close',()=>{controller.abort();box.remove()},{once:true})

    function invalidate(){
      serial++
      reviewed=null
      createButton.disabled=true
      problem.textContent=''
      notice.textContent='Параметры изменены. Обновите предварительный план.'
      previewArea.replaceChildren()
      moduleLabel.textContent='Пакет: app_'+name.value.trim().replaceAll('-','_')
      stagePanel.hidden=kind.value!=='workflow'
      ragLabel.hidden=stagePanel.hidden||!steps.some(step=>step.kind==='model')
      if(ragLabel.hidden)setupRag.checked=false
      providerModel.hidden=provider.value==='fake'
      model.placeholder=provider.value==='deepseek'?'deepseek-flash':provider.value==='openai'?'gpt-4.1-mini':'offline'
      if(!creating){
        planning=false
        previewButton.disabled=false
      }
    }
    for(const control of [parent,name,goal,model])control.addEventListener('input',invalidate)
    for(const control of [kind,provider,http])control.addEventListener('change',invalidate)
    provider.addEventListener('change',()=>{model.value='';invalidate()})

    function stageList(){
      stagePanel.replaceChildren(el('h3','Шаги графа'))
      stagePanel.append(el('div','START','wizard-terminal'))
      for(let index=0;index<steps.length;index++){
        const step=steps[index]
        const row=el('div',null,'wizard-stage')
        const id=input('Имя блока '+(index+1),step.id)
        id.oninput=()=>{step.id=id.value;invalidate()}
        const type=select('Тип блока '+(index+1),blockTypes)
        type.value=step.kind
        type.onchange=()=>{step.kind=type.value;invalidate()}
        const buttons=el('div',null,'stage-buttons')
        const up=button('↑',()=>{[steps[index-1],steps[index]]=[steps[index],steps[index-1]];stageList();invalidate()})
        up.setAttribute('aria-label','Поднять блок '+(index+1))
        up.disabled=index===0
        const down=button('↓',()=>{[steps[index+1],steps[index]]=[steps[index],steps[index+1]];stageList();invalidate()})
        down.setAttribute('aria-label','Опустить блок '+(index+1))
        down.disabled=index===steps.length-1
        const remove=button('×',()=>{steps.splice(index,1);stageList();invalidate()})
        remove.setAttribute('aria-label','Удалить блок '+(index+1))
        remove.disabled=steps.length===1
        buttons.append(up,down,remove)
        row.append(id,type,buttons)
        stagePanel.append(row)
      }
      stagePanel.append(el('div','END','wizard-terminal'))
      const row=el('div',null,'stage-buttons')
      const add=button('+ Блок',()=>{
        let index=steps.length+1
        while(steps.some(s=>s.id==='step_'+index))index++
        steps.push({id:'step_'+index,kind:'passthrough'})
        stageList();invalidate()
      })
      add.disabled=steps.length>=16
      row.append(add,button('Начать с одного блока',()=>{
        steps.splice(0,steps.length,{id:'step',kind:'passthrough'})
        stageList();invalidate()
      }))
      stagePanel.append(row)
    }
    function specification(){
      const spec={name:name.value.trim(),kind:kind.value,goal:goal.value.trim(),provider:provider.value,http:http.checked}
      if(provider.value!=='fake'&&model.value.trim())spec.model=model.value.trim()
      if(kind.value==='workflow')spec.steps=steps.map(s=>({id:s.id.trim(),kind:s.kind}))
      return spec
    }

    function showPlan(plan){
      previewArea.replaceChildren()
      previewArea.append(el('h3',plan.name+' · '+plan.package),el('p',plan.target,'wizard-path'))
      const stats=el('div',null,'wizard-stats')
      stats.append(el('span',plan.files.length+' файлов'),el('span',plan.dependencies.length+' зависимостей'),el('span',plan.tests.length+' набор тестов'))
      previewArea.append(stats)
      const graphs=plan.analysis.graphs
      const diagram=el('div',null,'canvas wizard-canvas')
      const graphMenu=select('Граф создаваемого приложения',graphs.map(g=>[g.id,qualifiedName(g)]))
      const code=el('pre',null,'code')
      const source=el('div',null,'code-scroll wizard-code')
      source.append(code)
      const fileList=select('Файлы создаваемого проекта',plan.files.map(f=>[f.path,f.path]))
      function openFile(path,location){
        const file=plan.files.find(f=>f.path===path)
        if(!file)return
        fileList.value=path
        renderSource(code,path,file.content,true)
        const line=location&&code.querySelector('[data-number="'+location.line+'"]')
        if(line){
          line.classList.add('current-function')
          source.scrollTop=line.offsetTop-code.offsetTop
        }else source.scrollTop=0
      }
      function showGraphPreview(){
        diagram.replaceChildren()
        const g=graphs.find(g=>g.id===graphMenu.value)
        if(g)draw(diagram,graphElements(g),node=>{if(node.source)openFile(node.source.path,node.source)})
      }
      if(graphs.length){
        graphMenu.value=(graphs.find(g=>g.kind==='StateGraph'||g.kind==='LangChain agent')||graphs[0]).id
        graphMenu.onchange=showGraphPreview
        previewArea.append(graphMenu,diagram)
        showGraphPreview()
      }
      const dependency=el('details',null,'wizard-details')
      dependency.append(el('summary','Зависимости и запуск'))
      dependency.append(el('pre',plan.dependencies.join('\n'),'wizard-deps'))
      dependency.append(el('pre',Object.values(plan.commands).join('\n'),'wizard-deps'))
      previewArea.append(dependency)
      const tree=el('details',null,'wizard-details')
      tree.append(el('summary','Структура проекта · '+plan.files.length+' файлов'))
      const branches=el('div',null,'wizard-tree')
      const folders=new Set()
      for(const file of plan.files){
        const parts=file.path.split('/')
        for(let i=1;i<parts.length;i++){
          const folder=parts.slice(0,i).join('/')
          if(folders.has(folder))continue
          folders.add(folder)
          const line=el('div',parts[i-1]+'/','wizard-folder')
          line.style.paddingLeft=((i-1)*15+6)+'px'
          branches.append(line)
        }
        const item=button(parts.at(-1),()=>openFile(file.path))
        item.setAttribute('aria-label','Предпросмотр '+file.path)
        item.style.paddingLeft=((parts.length-1)*15+6)+'px'
        branches.append(item)
      }
      tree.append(branches)
      const files=el('div',null,'wizard-file-select')
      files.append(field('Структура проекта · посмотреть файл',fileList))
      previewArea.append(tree,files,source)
      fileList.onchange=()=>openFile(fileList.value)
      openFile(plan.files.find(f=>f.path==='pyproject.toml')?.path||plan.files[0].path)
      if(plan.state==='conflict'){
        problem.textContent='Каталог уже занят. Измените имя проекта или каталог размещения.'
      }
      createButton.textContent=plan.state==='already_created'?'Открыть созданный проект':'Создать проект'
      createButton.disabled=plan.state==='conflict'
    }
    async function preview(){
      if(creating)return
      const seq=++serial
      const spec=specification(),directory=parent.value.trim()||'.'
      reviewed=null
      planning=true
      createButton.disabled=true
      previewButton.disabled=true
      notice.textContent='Генерирую структуру, зависимости, тесты и проверяю схему…'
      problem.textContent=''
      previewArea.replaceChildren()
      try{
        const plan=await request('application-plan',{directory,spec},requestSignal)
        if(seq!==serial||requestSignal.aborted)return
        reviewed={plan,spec,directory}
        notice.textContent='План готов. Можно выбрать файл или блок для просмотра кода.'
        showPlan(plan)
        options.scrollTop=0
        summary.scrollTop=0
      }catch(failure){
        if(seq===serial&&!requestSignal.aborted){problem.textContent=failure.message;notice.textContent='План не создан.'}
      }finally{
        if(seq===serial&&!requestSignal.aborted){
          planning=false
          previewButton.disabled=false
          if(matchMedia('(max-width:720px)').matches){
            workspace.scrollTop+=summary.getBoundingClientRect().top-workspace.getBoundingClientRect().top
            notice.focus({preventScroll:true})
          }
        }
      }
    }
    async function create(){
      if(!reviewed||creating||planning||reviewed.plan.state==='conflict')return
      if(busy||drafts.size){
        problem.textContent='Сохраните черновики текущего проекта перед созданием нового.'
        return
      }
      const {plan,spec,directory:parentDirectory}=reviewed
      creating=true
      busy=true
      createButton.disabled=true
      previewButton.disabled=true
      closeButton.disabled=true
      problem.textContent=''
      notice.textContent='Создаю проект…'
      try{
        const created=await request('application-create',{directory:parentDirectory,spec,plan_id:plan.plan_id},requestSignal)
        if(requestSignal.aborted)return
        box.close()
        directory.value=created.target
        onOpen()
        backend.value='auto'
        busy=false
        await inspect()
        if(setupRag.checked&&openedDirectory===created.target&&data&&graph()?.kind==='StateGraph'){
          const target=spec.steps.find(step=>step.kind==='model')?.id
          rag.open(graph(),graph().edges.findIndex(edge=>edge.target===target))
        }
      }catch(failure){
        if(!requestSignal.aborted){problem.textContent=failure.message;notice.textContent='Проект не создан.'}
      }finally{
        creating=false
        busy=false
        if(!requestSignal.aborted){previewButton.disabled=false;createButton.disabled=!reviewed||reviewed.plan.state==='conflict';closeButton.disabled=false}
      }
    }
    stageList()
    invalidate()
    notice.textContent='Настройте приложение и сформируйте предварительный план.'
    box.showModal()
  }

  function callbackMenu(label, empty=false) {
    const current=graph()
    const entries=(data.callbacks||[]).filter(cb=>!cb.scope||(cb.source.path===current?.source.path&&(current.scope===cb.scope||current.scope?.startsWith(cb.scope+'.')))).map(cb=>[cb.symbol,cb.module+'.'+(cb.qualified||cb.name)])
    return select(label, empty?[['','Создать функцию'],...entries]:entries)
  }
  function nodeMenu(label,origin=false,initial) {
    const values=graph().nodes.filter(n=>n.kind!=='unknown').map(n=>[n.id,n.id])
    values.unshift(origin?['__start__','START']:['__end__','END'])
    const node=select(label,values)
    if(initial&&values.some(([key])=>key===initial))node.value=initial
    return node
  }
  function dialog(title,fields,submit,label='Применить к схеме') {
    const box=el('dialog',null,'edit-dialog')
    box.setAttribute('aria-label',title)
    const form=el('form')
    const heading=el('h2',title)
    const controls=el('div',null,'dialog-fields')
    for(const [name,node] of fields)controls.append(field(name,node))
    const actions=el('div',null,'dialog-actions')
    const done=el('button',label,'primary')
    done.type='submit'
    actions.append(button('Отмена',()=>box.close()),done)
    form.append(heading,controls,actions)
    form.onsubmit=event=>{
      event.preventDefault()
      box.close()
      submit()
    }
    box.append(form)
    box.addEventListener('close',()=>box.remove(),{once:true})
    shadow.append(box)
    box.showModal()
  }
  function requestDraft() {
    return {base_revision:baseData.revision,changes:[...drafts.values()]}
  }
  function editControlsStatus(message) {
    if(replayButton)replayButton.hidden=!!follow||!canReplay()
    if(followButton)followButton.hidden=!canFollow()
    if (draftStatus) draftStatus.textContent=message||(
      drafts.size?drafts.size+' файлов в черновике · '+(plan?'предпросмотр готов · Python AST':'проверка изменений'):'')
    if(saveButton)saveButton.disabled=busy||!plan||!drafts.size
    if(draftBar)draftBar.hidden=!drafts.size && !message
    if(rebaseButton){rebaseButton.hidden=!staleDrafts;rebaseButton.disabled=busy||!drafts.size}
    build.disabled=busy
    for(const button of runButtons)button.disabled=(busy&&!run?.running)||drafts.size>0
  }
  function queuePreview() {
    previewSerial++
    plan=null
    clearTimeout(previewTimer)
    editControlsStatus('Обновление схемы…')
    previewTimer=setTimeout(()=>previewChanges(),500)
  }
  function captureEditor() {
    if(!editor||!editing||!sourceFile)return null
    return {path:sourceFile.path, start:editor.selectionStart,end:editor.selectionEnd,
      top:editor.scrollTop,left:editor.scrollLeft,focused:shadow.activeElement===editor}
  }
  async function previewChanges(action=null) {
    clearTimeout(previewTimer)
    const ticket=++previewSerial
    if(action&&busy) return
    const oldGraph=graph()
    const editorState=captureEditor()
    const path=openedFile
    const previousPlan=plan
    plan=null
    busy=true
    error.textContent=''
    editControlsStatus('Проверка Python и обновление схемы…')
    try {
      const payload=requestDraft()
      if(action)payload.action={...action,graph:graphId}
      const next=await request('application-edit',{directory:openedDirectory,request:payload})
      if(ticket!==previewSerial||signal.aborted)return
      plan=next
      staleDrafts=false
      drafts=new Map(next.changes.map(({path,revision,content})=>[path,{path,revision,content}]))
      warnings=[...new Set([...warnings,...next.warnings])]
      data=drafts.size?next.preview:baseData
      if(!drafts.size){plan=null;warnings=[]}
      graphId=data.graphs.find(g=>g.name===oldGraph?.name&&g.source.path===oldGraph?.source.path)?.id||data.graphs[0]?.id
      if(!graphId)mode='map'
      if(action?.kind==='insert_rag'||action?.kind==='configure_rag'){
        mode='flow'
        selected=graph()?.rag?.decide||graph()?.rag?.retrieve
        selectedEdge=null
        pane=selected?'node':null
      } else if(action?.kind==='add_node'||action?.kind==='rename_node') {
        mode='flow'
        selected=action.name
        pane='node'
        selectedEdge=null
      } else if(action?.kind==='remove_node') {selected=null;pane=null}
      // The buffer contents are now represented by the new graph.
      render(path?{path,line:1}:undefined,editorState)
      return true
    } catch(failure) {
      if(ticket!==previewSerial||signal.aborted)return
      error.textContent=failure.message
      if(['STALE_APPLICATION','STALE_FILE','STALE_PLAN'].includes(failure.code))staleDrafts=true
      if(action&&!staleDrafts)plan=previousPlan
      editControlsStatus('Схема показывает последнюю корректную версию. Черновики сохранены в редакторе.')
    } finally {
      if(ticket===previewSerial&&!signal.aborted) {
        busy=false
        if(plan)editControlsStatus()
        else if(saveButton)saveButton.disabled=true
        build.disabled=false
      }
    }
  }
  function visual(action) {
    if(busy||(!plan&&drafts.size)) {
      error.textContent='Дождитесь проверки черновика или исправьте синтаксис Python.'
      return
    }
    previewChanges(action)
  }
  function discard() {
    if(applying||run?.running)return
    clearTimeout(previewTimer)
    previewSerial++
    busy=false
    const previous=graph()
    data=baseData
    graphId=data.graphs.find(g=>g.name===previous?.name&&g.source.path===previous?.source.path)?.id||data.graphs[0]?.id
    drafts.clear()
    staleDrafts=false
    plan=null
    warnings=[]
    error.textContent=''
    openedFile=null
    editing=false
    selected=null
    selectedEdge=null
    pane=null
    connection=null
    if(!graphId)mode='map'
    else mode='flow'
    render()
  }
  function showDiff() {
    if(!plan||busy||!drafts.size)return
    const reviewed=plan
    const box=el('dialog',null,'edit-dialog review-dialog')
    box.setAttribute('aria-label','Изменения Python-проекта')
    box.append(el('h2','Изменения Python-проекта'),el('p',reviewed.changes.length+' файлов · проверена компиляция изменённых Python-модулей','muted'))
    for(const warning of warnings)box.append(el('p',warning,'notice'))
    for(const change of reviewed.changes) {
      box.append(el('h3',change.path+(change.revision===null?' · новый файл':'')))
      const diff=el('pre',null,'diff-view')
      for(const line of change.diff.split('\n'))diff.append(el('span',line,line.startsWith('+')?'diff-add':line.startsWith('-')?'diff-remove':''))
      box.append(diff)
    }
    const actions=el('div',null,'dialog-actions')
    const apply=button('Сохранить файлы',async()=>{
      if(plan!==reviewed||busy){box.append(el('p','Исходники на диске изменились или предпросмотр устарел. Проверьте текущий черновик.','error'));return}
      busy=true
      applying=true
      apply.disabled=true
      error.textContent=''
      try {
        const next=await request('application-edit',{directory:openedDirectory,request:{...requestDraft(),plan_id:reviewed.plan_id}})
        if(signal.aborted)return
        const previous=graph()
        baseData=next.preview
        data=next.preview
        graphId=data.graphs.find(g=>g.name===previous?.name&&g.source.path===previous?.source.path)?.id||data.graphs[0]?.id
        drafts.clear()
        loaded.clear()
        warnings=[]
        plan=null
        box.close()
        editing=false
        busy=false
        render(openedFile?{path:openedFile,line:1}:undefined)
        await inspect(true)
      } catch(failure) {
        if(!signal.aborted){
          if(['STALE_APPLICATION','STALE_FILE','STALE_PLAN'].includes(failure.code)){staleDrafts=true;plan=null}
          box.append(el('p',failure.message,'error'))
        }
      } finally {
        busy=false
        applying=false
        apply.disabled=false
        editControlsStatus()
      }
    })
    apply.className='primary'
    actions.append(button('Вернуться к редактированию',()=>{if(!applying)box.close()}),apply)
    box.addEventListener('cancel',e=>{if(applying)e.preventDefault()})
    box.append(actions)
    box.addEventListener('close',()=>box.remove(),{once:true})
    shadow.append(box)
    box.showModal()
  }
  async function rebaseDrafts() {
    if(busy||!drafts.size)return
    busy=true
    editControlsStatus('Сверка файлов с диском…')
    try {
      const current=await request('application-inspect',{directory:openedDirectory,backend:'ast'})
      const revisions=new Map(current.files.map(f=>[f.path,f.revision]))
      const conflicts=[...drafts.values()].filter(draft=>(revisions.get(draft.path)??null)!==draft.revision)
      if(conflicts.length){
        error.textContent='Изменились файлы с черновиками: '+conflicts.map(f=>f.path).join(', ')+'. Скопируйте нужные правки и отмените черновики этих файлов перед повторной сверкой.'
        return
      }
      baseData=current
      staleDrafts=false
      loaded.clear()
      busy=false
      await previewChanges()
    }catch(failure){error.textContent=failure.message}
    finally{busy=false;editControlsStatus()}
  }
  function addNode() {
    const name=input('Имя узла')
    const callback=callbackMenu('Функция узла',true)
    const path=input('Файл функции',graph().source.path)
    const fn=input('Имя функции')
    dialog('Добавить узел', [['Имя узла',name],['Обработчик',callback],['Файл новой функции',path],['Имя новой функции',fn]],()=>{
      visual({kind:'add_node',name:name.value.trim(),...(callback.value?{symbol:callback.value}:{path:path.value.trim(),function:fn.value.trim()||name.value.trim()})})
    })
  }
  function addTransition(origin=selected) {
    const from=nodeMenu('Откуда',true,origin)
    const target=nodeMenu('Куда')
    dialog('Добавить переход',[['Откуда',from],['Куда',target]],()=>visual({kind:'add_edge',source:from.value,target:target.value}))
  }
  function addJoin() {
    const parents=select('Предшественники',graph().nodes.filter(n=>n.kind!=='unknown').map(n=>[n.id,n.id]))
    parents.multiple=true
    parents.size=Math.max(2,Math.min(7,parents.options.length))
    const target=nodeMenu('После объединения')
    dialog('Объединить ветки',[['Предшественники (выберите не менее двух)',parents],['После объединения',target]],()=>visual({
      kind:'add_edge',source:[...parents.selectedOptions].map(o=>o.value),target:target.value}))
  }
  function addCondition() {
    const source=nodeMenu('Условие после узла',true,selected)
    const router=callbackMenu('Функция маршрутизации')
    const branches=el('textarea')
    branches.setAttribute('aria-label','Карта маршрутов JSON')
    branches.value=JSON.stringify({done:'__end__',again:graph().nodes[0]?.id||'__end__'},null,2)
    dialog('Условный переход',[['Узел',source],['Роутер',router],['Ключи и цели (JSON, __end__ = END)',branches]],()=>{
      try{visual({kind:'add_condition',source:source.value,symbol:router.value,branches:JSON.parse(branches.value)})}
      catch{error.textContent='Введите корректную JSON-карту переходов.'}
    })
  }
  function addFile() {
    const path=input('Путь нового Python-файла')
    dialog('Новый Python-файл',[['Относительный путь',path]],()=>{
      const name=path.value.trim()
      if(!name.endsWith('.py')||data.files.some(f=>f.path===name)||drafts.has(name)){
        error.textContent='Введите новый путь к Python-файлу.'
        return
      }
      drafts.set(name,{path:name,revision:null,content:'# Python module\n'})
      openedFile=name
      editing=true
      pane='code'
      render({path:name,line:1})
      queuePreview()
    },'Создать в черновике')
  }
  function showPane(next, location) {
    if(follow)endFollow([null,'node','edge','architecture','trace'].includes(next))
    if(next)revealInspector()
    if (next !== 'history') historyPanel = null
    if (next !== 'run') runForm = null
    if (next !== 'code' && next !== 'edge') selectedEdge = null
    if (!next && mode === 'flow') selected = null
    pane = next
    render(location || (openedFile ? {path:openedFile, line:1} : undefined))
  }
  function showSource(location) {
    showPane('code', location)
  }
  function paneButton(text, name, action) {
    const control = button(text, () => {
      if (pane === name) showPane(null)
      else if (action) action()
      else showPane(name)
    })
    control.setAttribute('aria-pressed',String(pane === name))
    return control
  }
  function compactButton(control,short){
    control.setAttribute('aria-label',control.textContent)
    control.title=control.textContent
    control.replaceChildren(el('span',control.textContent,'full-name'),el('span',short,'short-name'))
    return control
  }
  function editGraphToolbar(row,g,entry) {
    runButtons=[]
    if (!run?.running) {
      const add = paneButton('+ Добавить','add')
      add.className='add-action'
      row.append(compactButton(add,'+'))
    }
    if (mode === 'flow' && g && Object.values(g.schemas || {}).some(Boolean)) row.append(paneButton('State','schema'))
    row.append(paneButton('Код проекта','code', () => showSource(openedFile ? {path:openedFile,line:1} : g?.source)))
    if(g && mode==='flow') {
      const history = paneButton('История','history',showHistory)
      history.setAttribute('aria-label','История PostgreSQL')
      row.append(history)
      if(!run?.running&&!g.inspection_only) {
        const group=el('div',null,'launch-controls')
        const main=button(launchProfile==='lab'?'Запустить в Lab':'Запустить с DeepSeek',()=>openRun(launchProfile))
        main.className='primary'
        const launch=paneButton('','launch')
        launch.setAttribute('aria-label','Режим запуска')
        launch.title='Выбрать Lab или DeepSeek'
        launch.className='primary'
        runButtons=[main,launch]
        group.append(main,launch)
        entry.append(group)
      }
    }
    draftBar=el('div',null,'draft-bar')
    draftStatus=el('span',null,'draft-status')
    saveButton=button('Просмотреть и сохранить',showDiff)
    saveButton.className='primary'
    const cancel=button('Отменить черновики',discard)
    rebaseButton=button('Обновить основу',rebaseDrafts)
    cancel.disabled=!!run?.running
    draftBar.append(draftStatus,saveButton,rebaseButton,cancel)
    editControlsStatus()
  }
  function addControls(details,g) {
    if(mode==='flow'&&g?.kind==='StateGraph'&&g.editable){
      details.append(button('+ Узел',addNode),button('+ Переход',()=>addTransition()),button('+ Условие',addCondition),button('+ Объединение',addJoin),
        button('Соединить блоки',()=>{
          connection={source:null}
          showPane(null)
        }))
      if(!run?.running) {
        const action=button(g.rag?'Настроить RAG':'+ RAG · Поиск по документам',()=>rag.open(g))
        details.append(action)
        if(!g.rag&&(!rag.edges(g).length||!g.schemas?.state?.definition)) {
          action.disabled=true
          details.append(el('small','Для RAG нужны схема State и редактируемый переход к функции ответа с одним входом.','muted'))
        }
      }
    }
    details.append(button('+ Python-файл',addFile))
  }
  function nodeEdits(details,n) {
    const g=graph()
    if(!g||mode!=='flow'||run?.running)return
    if(g.kind==='RunnableSequence'){
      if(g.editable_sequence)details.append(button('Изменить последовательность',()=>{
        const steps=el('textarea')
        steps.setAttribute('aria-label','Порядок Runnable')
        steps.value=g.sequence.join('\n')
        dialog('Последовательность LangChain',[['По одному Runnable на строку',steps]],()=>visual({kind:'sequence',steps:steps.value.split('\n').map(s=>s.trim()).filter(Boolean)}))
      }))
      return
    }
    if(g.kind==='LangChain agent'){
      const config=g.agent
      if(config?.editable_model)details.append(button('Изменить модель',()=>{
        const model=input('Модель',config.model||config.model_expression)
        dialog('Модель LangChain',[['Модель провайдера',model]],()=>visual({kind:'agent_model',model:model.value.trim()}))
      }))
      if(config?.tools)for(const [i,tool] of config.tools.entries()){
        details.append(el('p','Инструмент · '+tool))
        if(config.editable_tools)details.append(button('Удалить инструмент · '+tool,()=>visual({kind:'agent_remove_tool',tool:i})))
      }
      if(config?.editable_tools)details.append(button('+ Инструмент',()=>{
        const tool=callbackMenu('Функция инструмента')
        dialog('Добавить инструмент',[['Функция',tool]],()=>visual({kind:'agent_add_tool',symbol:tool.value}))
      }))
      return
    }
    if(!n)return
    const real=g.nodes.find(item=>item.id===n.id)
    if(real?.editable)details.append(button('Заменить функцию',()=>{
      const callback=callbackMenu('Новая функция узла')
      dialog('Заменить функцию узла',[['Функция',callback]],()=>visual({kind:'rebind_node',node:n.id,symbol:callback.value}))
    }),button('Переименовать узел',()=>{
      const name=input('Новое имя узла',n.id)
      dialog('Переименовать узел',[['Имя',name]],()=>visual({kind:'rename_node',node:n.id,name:name.value.trim()}))
    }),button('Удалить узел',()=>visual({kind:'remove_node',node:n.id})))
  }
  function edgeEdits(details,edge,index) {
    if(!edge||run?.running||mode!=='flow')return
    const g=graph()
    if(g.kind==='StateGraph'&&g.editable&&!g.rag&&g.schemas?.state?.definition&&rag.edges(g).some(([i])=>Number(i)===index))
      details.append(button('+ RAG · Поиск по документам',()=>rag.open(g,index)))
    if(edge.redirectable)details.append(button('Изменить цель',()=>{
      const target=nodeMenu('Новая цель',false,edge.target)
      dialog('Изменить переход',[['Куда',target]],()=>visual({kind:'redirect_edge',edge:index,target:target.value}))
    }))
    if(edge.kind==='conditional'&&edge.editable)details.append(button('+ Ветка условия',()=>{
      const label=input('Ключ ветки'),target=nodeMenu('Цель ветки')
      dialog('Добавить ветку',[['Ключ',label],['Цель',target]],()=>visual({kind:'add_branch',edge:index,label:label.value,target:target.value}))
    }))
    if(edge.editable)details.append(button('Удалить переход',()=>visual({kind:'remove_edge',edge:index})))
  }
  function schemaEdits(details,kind,f) {
    details.append(button('Тип · '+f.name,()=>{
      const annotation=input('Тип или Annotated',f.annotation)
      dialog('Тип поля State',[['Аннотация Python',annotation]],()=>visual({kind:'field_type',schema:kind,field:f.name,annotation:annotation.value}))
    }),button('Переименовать · '+f.name,()=>{
      const name=input('Новое имя поля',f.name)
      dialog('Переименовать поле State',[['Имя поля',name]],()=>visual({kind:'rename_field',schema:kind,field:f.name,name:name.value.trim()}))
    }))
  }
  const graph = () => data.graphs.find(item => item.id === graphId)
  function showGraph(id, nextPane=null) {
    if(follow)endFollow()
    runForm=null
    explorer.choose(null)
    if(run)run.pattern=null
    graphId = id
    pane = nextPane
    selectedEdge = null
    zoomLevel = null
    mode = 'flow'
    selected = null
    connection=null
    render()
  }
  function qualifiedName(g) {
    return g.exports.length ? g.exports.join(' · ') : g.name
  }
  function staticElements(g) {
    const nodes = g.nodes.map(n => ({...n, label:n.kind==='runnable'?n.callback.label:n.id, source:n.callback.definition || n.location}))
    const edges = []
    for (const id of ['__start__', '__end__', '__dynamic__']) {
      if (g.edges.some(e => e.target === id || e.source === id)) {
        nodes.push({id,label:{__start__:'START',__end__:'END',__dynamic__:'Динамическая цель'}[id],kind:'terminal'})
      }
    }
    for (const [index, e] of g.edges.entries()) {
      if (Array.isArray(e.source)) {
        const joinId = 'join:'+index
        nodes.push({id:joinId,label:'Ожидание всех',kind:'join',source:e.location,parents:e.source})
        for (const parent of e.source) edges.push({source:parent,target:joinId,kind:'join',index,location:e.location})
        edges.push({...e,index,source:joinId})
      } else edges.push({...e,index})
    }
    return {nodes,edges}
  }

  function graphElements(g,scope=runtimeScope(g),source=replay?.source||run,compare=!!replay?.comparison){
    const base=staticElements(g)
    if(!scope||!source?.runtime||run.staticOnly)return base
    let local=scope.length&&g.id===run.graphId?{nodes:[],edges:[]}:base
    // Expanded static factories can contain child internals at the root.
    // When the concrete graph is present, display each in its own invocation.
    const info=source.runtime.summary(scope)
    if(!info.truncated&&info.declared&&info.nodes.length){
      const ids=new Set([...info.nodes,'__start__','__end__'])
      for(const n of local.nodes)if(n.parents?.every(parent=>ids.has(parent)))ids.add(n.id)
      local={nodes:local.nodes.filter(n=>ids.has(n.id)),edges:local.edges.filter(e=>ids.has(e.source)&&ids.has(e.target))}
    }
    // Include a branch's inherited calls even if its own first event was a
    // checkpoint after the tool returned. Comparison uses the union of paths.
    const steps=source.parent&&!source.running?source.replay.history(scope):undefined
    const overlay=source.runtime.project(local,scope,{steps})
    if(compare&&run.parent?.runtime){
      return run.parent.runtime.project(overlay,scope,{steps:run.parent.replay.history(scope)})
    }
    return overlay
  }

  function mapElements() {
    const all = data.code_map
    const term = query.trim().toLowerCase()
    let focus = all.nodes.find(n => n.id === selected)
    if (term && (!focus || !String(focus.label+' '+(focus.source?.path||'')).toLowerCase().includes(term))) {
      focus = all.nodes.find(n => String(n.label+' '+(n.source?.path||'')).toLowerCase().includes(term))
    }
    if (!focus && term) return {nodes:[],edges:[]}
    focus ||= all.nodes.find(n => n.source?.path === graph()?.source.path) || all.nodes.find(n => n.source) || all.nodes[0]
    if (!focus) return {nodes:[],edges:[]}
    selected = focus.id
    const ids = new Set([focus.id])
    for (const e of all.edges) {
      if (ids.size >= 45) break
      if (e.source === focus.id || e.target === focus.id) {
        ids.add(e.source); ids.add(e.target)
      }
    }
    return {nodes:all.nodes.filter(n => ids.has(n.id)),edges:all.edges.filter(e => ids.has(e.source) && ids.has(e.target)).slice(0, 120)}
  }

  function revealElements(canvas,items) {
    if(!canvas.isConnected||!items.length)return
    const box=canvas.getBoundingClientRect()
    const rects=Array.from(items,item=>item.getBoundingClientRect())
    const center=(start,end,size)=>{
      const lo=Math.min(...rects.map(r=>r[start])),hi=Math.max(...rects.map(r=>r[end]))
      if(lo>=box[start]+4&&hi<=box[end]-4)return 0
      const middle=hi-lo>box[size]?rects[0][start]+rects[0][end]:lo+hi
      return (middle-box[start]-box[end])/2
    }
    canvas.scrollLeft+=center('left','right','width')
    canvas.scrollTop+=center('top','bottom','height')
  }
  // The explicit overview can be very small. Restore detail in place on
  // selection so keyboard focus and the selected comparison pair survive.
  function restoreDetail(drawing) {
    if(mode!=='flow'||!drawing||zoomLevel!=='fit')return
    const {width,height}=drawing.viewBox.baseVal
    if(Math.min(drawing.clientWidth/width,drawing.clientHeight/height)>=.9)return
    zoomLevel=replay ? .9 : null
    drawing.classList.remove('overview')
    drawing.style.minWidth=Math.ceil(width*.9)+'px'
    drawing.style.minHeight=Math.ceil(height*.9)+'px'
  }
  function markComparison(drawing,reveal) {
    const {comparison,pair,anchor}=replay
    const a=anchor(comparison.steps,pair.left),b=anchor(replay.steps,pair.right)
    for(const item of drawing.querySelectorAll('[data-visit]')){
      const edge=item.classList.contains('edge')
      const key=edge?'edgeVisits':'nodeVisits'
      const id=edge?Number(item.dataset.visit):item.dataset.visit
      const left=comparison.at(comparison[key].get(id),a)?.index===a
      const right=replay.at(replay[key].get(id),b)?.index===b
      if(left||right)item.dataset.cursor=left&&right?'both':left?'original':'branch'
      else delete item.dataset.cursor
      item.setAttribute('aria-pressed',String(left||right))
    }
    if(reveal)revealElements(canvasView,drawing.querySelectorAll('.node[data-cursor]'))
  }

  let resizeDrawing
  function draw(canvas, elements, preview=null, preserveScroll=false) {
    if(!preview)resizeDrawing=null
    const drawingMode=preview?'flow':mode
    const marks=preview?null:follow?.marks
    const exploring=!preview&&drawingMode==='flow'&&pane==='architecture'
    const scope=exploring&&runtimeScope()
    const activePattern=scope&&run.pattern?run.runtime.summary(scope,ragBinding(scope)).patterns.find(p=>p.id===run.pattern):null
    const matched=new Set(exploring?(activePattern?.nodes||(!scope?.length||graphId!==run.graphId?explorer.active(graph())?.nodes:[])):[])
    const activeId=preview?null:selected
    const arrowId=preview?'app-preview-arrow':'app-arrow'
    const {nodes,edges} = elements
    const owner=preview?null:follow?data.graphs.find(item=>item.id===follow.graphId):graph()
    const config=!preview&&drawingMode==='flow'?owner?.rag:null
    const retrieval=config&&nodes.find(n=>n.id===config.retrieve&&!n.runtime?.added)
    const agentic=retrieval&&config.strategy==='agentic'
    const searchTool=agentic&&nodes.find(n=>n.runtime?.tool?.name==='search_knowledge')
    if (!nodes.length) {
      canvas.replaceChildren(el('p','Элементы не найдены.', 'muted'))
      return
    }
    // Arrange forward edges into levels. Back edges keep their own curved
    // path. In the code map, group the selected symbol's dependencies around it.
    const rank = new Map()
    const first = drawingMode === 'flow' ? (nodes.find(n=>n.id==='__start__')||nodes[0]).id : activeId
    rank.set(first, 0)
    const queue = [first]
    const successors = new Map()
    for (const e of edges) {
      // Rank the longer path through the search and refinement first. The
      // direct and exhausted shortcuts otherwise cross the collection card.
      if(agentic&&((e.source===config.decide&&e.target===config.answer)||
          (e.source===config.retrieve&&e.target===config.clarify)))continue
      if (!successors.has(e.source)) successors.set(e.source, [])
      successors.get(e.source).push(e.target)
      if (drawingMode === 'map' && e.target === first) rank.set(e.source, -1)
    }
    for (let i=0;i<queue.length;i++) {
      for (const target of successors.get(queue[i]) || []) {
        if (!rank.has(target)) {
          rank.set(target, rank.get(queue[i])+1)
          queue.push(target)
        }
      }
    }
    if (drawingMode==='flow' && rank.has('__end__')) {
      rank.set('__end__',Math.max(...rank.values())+1)
    }
    if(searchTool&&rank.has(config.decide))rank.set(searchTool.id,rank.get(config.decide))
    const groups = new Map()
    for (const n of nodes) {
      const level = rank.get(n.id) ?? 0
      if (!groups.has(level)) groups.set(level, [])
      groups.get(level).push(n)
    }
    // Reserve a neighbour for the collection only in layout. It must never
    // become a schedulable node, a replay step, or a target for transitions.
    const collection=Symbol('collection')
    if(retrieval){
      const row=groups.get(rank.get(retrieval.id)??0)
      row.splice(row.indexOf(retrieval),0,{id:collection})
    }
    const levels = [...groups.keys()].sort((a,b)=>a-b)
    const points = new Map()
    // Measure the graph's pane, including changes in height when the trace,
    // history or code inspector takes part of the workspace.
    const layoutSize=()=>{
      // Camera zoom can introduce a scrollbar that changes clientWidth
      // across the 350px breakpoint. Use stable outer dimensions to choose
      // the layout, then let the camera fit the actual visible rectangle.
      const width=marks?canvas.offsetWidth:canvas.clientWidth
      const height=marks?canvas.offsetHeight:canvas.clientHeight
      const vertical=drawingMode==='flow'&&(levels.length>(agentic?7:6)||(preview?matchMedia('(max-width:720px)').matches:width<(agentic?1060:replay?1150:860)))
      const small=vertical&&!preview&&width<450
      return [vertical,small,small&&width<350,vertical&&!preview&&height<levels.length*95]
    }
    const layout=layoutSize()
    const [vertical,small,narrow,condensed]=layout
    const largest = Math.max(...[...groups.values()].map(group=>group.length))
    const positions = new Map(levels.map((level,i)=>[level,i]))
    const levelOf = id => rank.get(id)??0
    const sideOf = new Map()
    for (const group of groups.values()) {
      group.forEach((node,row)=>sideOf.set(node.id,Math.sign(2*row+1-group.length)))
    }
    const lanes = [0,0]
    const routes = edges.map(edge => {
      const distance = positions.get(levelOf(edge.target))-positions.get(levelOf(edge.source))
      if (distance===1) return null
      if(searchTool&&edge.target===searchTool.id&&[config.decide,config.retrieve].includes(edge.source))
        return {localTool:true,distance}
      // Route terminal shortcuts on the same side as the branch they leave.
      // A fixed side would draw the shortcut through a sibling node.
      const side = sideOf.get(edge.source)||sideOf.get(edge.target)||(distance>1 ? 1 : -1)
      const lane = lanes[side===1 ? 1 : 0]++
      // These three labelled arcs share the retrieval port. Draw the
      // shorter loop inside the two routes to and from the question.
      if(agentic&&config.interactive&&side===1){
        const order=edge.source===config.refine?0:edge.target===config.clarify?1:edge.source===config.clarify?2:null
        if(order!==null)return {side,distance,offset:order*(vertical?39:28)}
      }
      return {side, distance, offset: Math.min(lane, 8)*26}
    })
    const comparing=!preview && !!replay?.comparison
    // Keep a two-way fork on screen even in a 320 px Workbench pane.
    // Reduce card padding before sacrificing the legibility of its text.
    const tight=narrow&&largest===2
    const cross = vertical ? (tight?155:small?170:242) : 126
    const laneGap=small?22:42
    const pad = small?[5,5]:[12,12]
    routes.forEach((route,i)=>{
      if(!route||route.localTool)return
      const side=route.side===1?1:0
      const label=edges[i].label
      const clearance=label?Math.min(label.length,14)*3.75+11:8
      pad[side]=Math.max(pad[side],laneGap+route.offset+clearance+(agentic?6:0))
    })
    const cardHeight=condensed&&!marks?48:64,terminalHeight=condensed?30:40
    const sizes=levels.map(level=>Math.max(...groups.get(level).map(n=>{
      if(n.id!=='__start__'&&n.id!=='__end__')return vertical?cardHeight:194
      return vertical?terminalHeight:comparing&&(replay.deltas.has(n.id)||replay.splitNodes.has(n.id))?146:104
    })))
    const gap=vertical?(small||condensed?32:48):edges.some(e=>e.label)?74:54
    const labeled=new Set(edges.filter((e,i)=>e.label&&!routes[i]).map(e=>levelOf(e.source)))
    const margin=small||condensed?8:14
    let length=margin
    const centers=sizes.map((size,i)=>{
      const center=length+size/2
      length+=size+(condensed&&!labeled.has(levels[i])?20:gap)
      return center
    })
    length=centers.at(-1)+sizes.at(-1)/2+margin
    const breadth = largest*cross + pad[0]+pad[1]
    const width = vertical ? breadth : length
    const height = vertical ? length : breadth
    for (const [index,level] of levels.entries()) {
      const group = groups.get(level)
      const main = centers[index]
      group.forEach((n,row)=>{
        const offset = pad[0]+(largest-group.length+1+2*row)*cross/2
        const short = n.id==='__start__'||n.id==='__end__'
        const tagged=comparing&&(replay.deltas.has(n.id)||replay.splitNodes.has(n.id))
        points.set(n.id,{x:vertical?offset:main, y:vertical?main:offset, w:short?(tagged?146:104):tight?143:small?158:194, h:short?terminalHeight:cardHeight})
      })
    }
    const drawing = svg('svg',{viewBox:'0 0 '+width+' '+height,width,height,role:'group','aria-label':drawingMode==='flow'?'Блок-схема Python':'Карта зависимостей'})
    if (preview || zoomLevel===null || zoomLevel==='fit') {
      drawing.classList.add('fit')
      drawing.style.maxWidth=Math.round(width*1.25)+'px'
      drawing.style.maxHeight=Math.round(height*1.25)+'px'
      // The full graph is the default. Keep a readable minimum only while
      // inspecting an individual element, in previews and on the code map.
      if(preview || zoomLevel!=='fit'&&(drawingMode==='map'||pane==='node'||pane==='edge')) {
        const minimum=drawingMode==='flow' ? .9 : .72
        drawing.style.minWidth=Math.round(width*minimum)+'px'
        drawing.style.minHeight=Math.round(height*minimum)+'px'
      }
    } else {
      drawing.setAttribute('width',Math.round(width*zoomLevel))
      drawing.setAttribute('height',Math.round(height*zoomLevel))
    }
    const defs = svg('defs')
    const arrows=[['','#71819b'],['-active','#4f46e5'],['-visited','#148562']]
    if(!preview&&replay?.comparison)arrows.push(['-common','#4859ba'],['-original','#b45309'],['-branch','#04785f'])
    for(const [suffix,fill] of arrows){
      const arrow = svg('marker',{id:arrowId+suffix,viewBox:'0 0 10 10',refX:9,refY:5,markerWidth:6,markerHeight:6,orient:'auto'})
      arrow.append(svg('path',{d:'M0 0L10 5L0 10z',fill}))
      defs.append(arrow)
    }
    drawing.append(defs)
    if(retrieval) {
      const a=points.get(collection),b=points.get(retrieval.id)
      const x=vertical?b.x-b.w/2:b.x, y=vertical?b.y:b.y-b.h/2
      const resource=svg('g',{class:'rag-resource',role:'button',tabindex:'0','aria-label':'База знаний · '+config.collection})
      resource.append(svg('line',{x1:a.x,y1:a.y,x2:x,y2:y,stroke:'var(--accent)','stroke-dasharray':'4 3'}),
        svg('rect',{x:a.x-a.w/2,y:a.y-a.h/2,width:a.w,height:a.h,rx:10}),
        svgText('База знаний',{x:a.x,y:a.y-4,'text-anchor':'middle'}),
        svgText(compact(config.collection,small?16:21),{x:a.x,y:a.y+15,class:'rag-name','text-anchor':'middle'}))
      activateWithKeyboard(resource,()=>{
        if(follow||run?.running||replay&&!replay.comparison)ragInspector.show('sources')
        else if(replay)selectNode(retrieval)
        else rag.open(graph())
      })
      drawing.append(resource)
    }
    const directed = drawingMode==='flow' || data.index.engine==='ast' || data.index.directed
    const pairs = new Map(), incoming=new Map()
    for (const [i,e] of edges.entries()) {
      const pair = JSON.stringify([e.source,e.target])
      if(!pairs.has(pair))pairs.set(pair,[])
      pairs.get(pair).push(e)
      if(!routes[i]&&points.has(e.source)){
        if(!incoming.has(e.target))incoming.set(e.target,[])
        incoming.get(e.target).push(e)
      }
    }
    const axis=vertical?'x':'y'
    for(const list of incoming.values())list.sort((l,r)=>points.get(l.source)[axis]-points.get(r.source)[axis])
    const labels = new Map(nodes.map(n=>[n.id,n.label]))
    const highlighted=selectedEdge&&!preview?edges.find(edge=>edgeKey(edge)===selectedEdge):null
    let selectedGroup
    for (const [i,e] of edges.entries()) {
      const a = points.get(e.source), b = points.get(e.target)
      if (!a || !b) continue
      const route = routes[i]
      let path, labelX, labelY
      if (route?.localTool) {
        const same=route.distance===0
        // The tool belongs to the decision while available. During a call
        // the executor points back to it through a separate port.
        if(same)path=vertical?'M'+(a.x+a.w/2)+' '+a.y+' H'+(b.x-b.w/2):
          'M'+a.x+' '+(a.y+a.h/2)+' V'+(b.y-b.h/2)
        else path=vertical?'M'+(a.x+42)+' '+(a.y-a.h/2)+' V'+(b.y+b.h/2):
          'M'+(a.x-a.w/2)+' '+(a.y+18)+' H'+(b.x+b.w/2)
      } else if (route) {
        // Skipping a level or returning to it needs a lane outside the cards.
        const {side,offset,distance}=route
        const lane = side<0 ? pad[0]-laneGap-offset : breadth-pad[1]+laneGap+offset
        const loop = e.source===e.target
        const forward = distance>0
        // Keep the user's return path separate from both the empty
        // shortcut and the retry arrow entering the same retrieval card.
        const reply=agentic&&e.source===config.clarify&&e.target===config.retrieve
        const shift = loop?16:forward?10:reply?12:0
        if(vertical){
          const x=a.x+side*a.w/2, u=b.x+side*(b.w/2+2)
          const y=a.y+shift, v=b.y-shift
          path='M'+x+' '+y+' H'+lane+' V'+v+' H'+u
          labelX=lane;labelY=agentic&&e.source===config.retrieve&&e.label==='empty'?
            v-(v-y)/4:distance>1?y+(v-y)/(2*distance):(y+v)/2
        }else{
          const x=a.x+shift*2, u=b.x-shift*2
          const y=a.y+side*a.h/2, v=b.y+side*(b.h/2+2)
          path='M'+x+' '+y+' V'+lane+' H'+u+' V'+v
          labelX=agentic&&e.source===config.retrieve&&e.label==='empty'?
            u-(u-x)/4:distance>1?x+(u-x)/(2*distance):(x+u)/2;labelY=lane
        }
      } else {
        const pair=pairs.get(JSON.stringify([e.source,e.target]))
        const spread=(pair.indexOf(e)-(pair.length-1)/2)*(vertical?84:30)
        const x=vertical?a.x:a.x+a.w/2, y=vertical?a.y+a.h/2:a.y
        // Give convergent routes separate arrowheads, including the two
        // terminal paths of a comparison.
        const list=incoming.get(e.target)
        const offset=(list.indexOf(e)-(list.length-1)/2)*Math.min(20,(vertical?b.w-36:b.h-18)/Math.max(1,list.length-1))
        const u=vertical?b.x+offset:b.x-b.w/2-2, v=vertical?b.y-b.h/2-2:b.y+offset
        labelX=(x+u)/2+(vertical?spread:0)
        labelY=(y+v)/2+(vertical?0:spread)
        if(spread) {
          path='M'+x+' '+y+' Q'+(labelX+(vertical?spread:0))+' '+(labelY+(vertical?0:spread))+' '+u+' '+v
        } else {
          path=vertical?'M'+x+' '+y+' C'+x+' '+labelY+' '+u+' '+labelY+' '+u+' '+v
            :'M'+x+' '+y+' C'+labelX+' '+y+' '+labelX+' '+v+' '+u+' '+v
        }
      }
      const active=e===highlighted
      const group=svg('g',{class:'edge'+(active?' chosen':'')})
      if(marks?.links.has(e))group.classList.add('follow-route')
      if(marks?.recent?.links.has(e))group.classList.add('follow-recent')
      if(!preview&&!replay&&e.runtime){
        if(e.runtime.observed)group.dataset.runtime='observed'
        else if(e.kind==='tool')group.dataset.runtime='available'
        else if(e.runtime.added)group.dataset.runtime='added'
      }
      if(matched.has(e.source)&&matched.has(e.target))group.dataset.pattern='true'
      const compared=!preview&&comparedVisit('edgeVisits',i)
      if(compared){
        group.setAttribute('data-compare',compared)
        group.dataset.visit=i
      }
      const visit=!preview&&!replay?.comparison&&replay?.at(replay.edgeVisits.get(i),replay.index)
      const current=visit&&visit.index===replay.index
      if(visit)group.setAttribute('data-replay',current?'current':'visited')
      const name=(labels.get(e.source)||e.source)+(directed?' → ':' — ')+(labels.get(e.target)||e.target)
      const info=[name,e.label,e.relation,e.confidence,comparisonLabels[compared]].filter(Boolean).join(' · ')
      const title=svg('title')
      title.textContent=info
      const line=svg('path',{class:'wire',d:path,fill:'none'})
      if(directed)line.setAttribute('marker-end','url(#'+arrowId+(compared?'-'+compared:active||current||marks?.links.has(e)?'-active':visit?'-visited':'')+')')
      if(e.kind==='conditional'||e.kind==='dynamic'||e.confidence==='INFERRED'||e.confidence==='UNKNOWN')line.setAttribute('stroke-dasharray','6 5')
      group.append(title,line)
      if (!preview || e.location || e.router?.definition) {
        group.setAttribute('role','button')
        group.setAttribute('aria-label','Связь · '+info)
        group.setAttribute('aria-pressed',String(active))
        group.setAttribute('tabindex','0')
        group.append(svg('path',{class:'hit',d:path,fill:'none',stroke:'transparent','stroke-width':20}))
        activateWithKeyboard(group,()=>preview ? preview({source:e.router?.definition||e.location}) : selectEdge(e))
      }
      if(drawingMode==='flow' && e.label){
        const text=compact(e.label,vertical?14:11)
        const size=text.length*7.5+14
        group.append(svg('rect',{x:labelX-size/2,y:labelY-11,width:size,height:22,rx:7,class:'label-plate'}))
        group.append(svgText(text,{x:labelX,y:labelY+4,class:'edge-label','text-anchor':'middle'}))
      }
      if(active)selectedGroup=group
      drawing.append(group)
    }
    if(selectedGroup)drawing.append(selectedGroup)
    for (const n of nodes) {
      const {x,y,w,h}=points.get(n.id)
      const active=activeId===n.id && !selectedEdge
      const endpoint=highlighted && (highlighted.source===n.id||highlighted.target===n.id)
      const group=svg('g',{transform:'translate('+(x-w/2)+' '+(y-h/2)+')',role:'button',tabindex:'0','aria-label':n.label,'aria-pressed':active,class:'node'+(active?' chosen':'')+(endpoint?' endpoint':'')})
      const compared=!preview&&comparedVisit('nodeVisits',n.id)
      if(compared){
        group.setAttribute('data-compare',compared)
        group.dataset.visit=n.id
        group.setAttribute('aria-description',comparisonLabels[compared])
      }
      if(marks?.active.has(n.id)){
        group.classList.add('follow-current')
        group.setAttribute('aria-current','step')
      }else if(marks?.origins.has(n.id))group.classList.add('follow-origin')
      if(marks?.recent?.active.has(n.id))group.classList.add('follow-recent')
      if(n===retrieval)group.classList.add('ri-retrieve')
      if(config?.decide===n.id)group.classList.add('ri-decide')
      if(config?.refine===n.id)group.classList.add('ri-refine')
      if(config?.clarify===n.id)group.classList.add('ri-clarify')
      if(config?.answer===n.id)group.classList.add('ri-answer')
      const tool=n.runtime?.tool
      const dynamic=!preview&&!replay&&n.runtime?.added
      if(dynamic&&n.kind!=='terminal')group.dataset.runtime='added'
      if(tool)group.dataset.tool=(replay?replay.at(replay.nodeVisits.get(n.id),replay.index):tool.called)?'called':'available'
      const live=marks?(n.runtime?.count?{state:n.runtime.status,count:n.runtime.count}:null):
        !preview&&drawingMode==='flow'&&!run?.staticOnly?activity(n.id)||(!replay&&tool?.called?{state:tool.status,count:tool.count}:null):null
      if(replay&&live){
        const state=live.index===replay.index?'current':'visited'
        group.setAttribute(tool?'data-tool-replay':'data-replay',state)
      }
      const color={running:['#eee8ff','#7043ba'],completed:['#edfbf5','#19834b'],reused:['#edfbf5','#19834b'],waiting:['#fff0cf','#ac7011'],failed:['#ffe5e1','#bb4433'],stopped:['#eee','#777']}[live?.state]
      if(live)group.setAttribute('data-run-status',live.state)
      if(live?.recentUntil>performance.now()){
        group.dataset.recentRun=String(live.recentUntil)
        if(recentTimer===undefined)recentTimer=setTimeout(expireHighlights,Math.ceil(live.recentUntil-performance.now()))
      }
      const role=(exploring||dynamic)&&explorer.role(n.role)
      if(role){
        group.dataset.archRole=n.role
        group.style.setProperty('--role',role[1])
        group.setAttribute('aria-description',role[0])
      }
      const short=n.id==='__start__'||n.id==='__end__'
      const stroke=color?.[1]||'#c6d0e0'
      group.append(svg('rect',{width:w,height:h,rx:short?20:11,fill:color?.[0]||(n.kind==='join'?'#f4f1ff':'white'),stroke,'stroke-width':live?2:1.5}))
      if(matched.has(n.id))group.append(svg('rect',{x:-5,y:-5,width:w+10,height:h+10,rx:15,class:'arch-frame'}))
      if(short)group.append(svgText(n.label,{x:w/2,y:h/2+5,class:'node-title','text-anchor':'middle'}))
      else {
        const accent=role?.[1]||color?.[1]||(n.kind==='subgraph'?'#8b5bd6':n.callback?.interrupt?'#c87620':'#5562ce')
        const labelX=tight?19:27, limit=tight?13:small?15:19
        const split=(marks||tool)&&n.label.length>limit
        const label=svgText(split?'':compact(n.label,limit),{x:labelX,y:h/2-4,class:'node-title'})
        let dotY=h/2-9, captionY=h/2+16
        if(split){
          const available=w-labelX-6, columns=Math.floor(available/7.6)
          const lines=nodeTitleLines(n.label,columns)
          const baselines=h<64?(lines.length===3?[10,20,30]:[14,27]):lines.length===3?[13,26,39]:[18,33]
          dotY=baselines[0]-4
          captionY=h<64?43:lines.length===3?58:52
          label.classList.add('wrapped')
          if(h<64)group.classList.add('dense-title')
          for(const [i,text] of lines.entries()){
            const row=svg('tspan',{x:labelX,y:baselines[i]})
            if(Array.from(text).length>columns){
              row.setAttribute('textLength',available)
              row.setAttribute('lengthAdjust','spacingAndGlyphs')
            }
            row.textContent=text
            label.append(row)
          }
        }else if(n.label.length>=limit)label.classList.add('long')
        group.append(svg('circle',{cx:labelX-10,cy:dotY,r:4,fill:accent}),label)
        const ragLabel=n===retrieval?(config.backend==='pgvector'?'RAG · pgvector':'RAG · Поиск'):
          config?.decide===n.id?'Искать в базе?':config?.refine===n.id?'Изменить запрос':
          config?.clarify===n.id?(config.interactive?'Вопрос пользователю':'Уточнение'):config?.answer===n.id?(config.strategy==='agentic'?'Ответ модели':'По источникам'):null
        const subtitle=role?role[0]:live?(replay&&live.index===replay.index&&live.state==='completed'?'Текущий шаг':runLabels[live.state])+' · '+live.count+'×':ragLabel||(n.kind==='subgraph'?'Подграф':n.kind==='join'?'Барьер':n.callback?.interrupt?'Согласование':n.source?.path?.split('/').pop()||n.kind)
        const detail=config?.interactive&&config.clarify===n.id&&live?.state==='waiting'?'Жду вашего ответа':
          tool?(live?(runLabels[live.state]||'Вызван')+' · '+live.count+'×':'Доступен'):
          live?.tool&&live.state==='completed'?live.tool.name+' · '+live.count+'×':
          role&&live?role[0]+' · '+live.count+'×':dynamic&&live?(runLabels[live.state]||'Выполнение')+' · '+live.count+'×':dynamic?'При запуске':subtitle
        const caption=compared&&replay.splitNodes.has(n.id)?'Точка ветвления':comparisonLabels[compared]||compact(detail,tight?14:small?16:21)
        group.append(svgText(caption,{x:labelX,y:captionY,class:'node-sub'}))
      }
      const title=svg('title')
      title.textContent=n.label+' · '+(tool?'Инструмент':dynamic?'Узел этого запуска':n.source?.path||n.kind)
      if(live?.tool){
        const label=toolDescription(live.tool)
        group.setAttribute('aria-description',label)
        title.textContent+='\n'+label
      }
      if(compared){
        const delta=replay.deltas.get(n.id)
        const manual=replay.manual&&replay.splitNodes.has(n.id)
        const notes=[]
        if(manual)notes.push('Ручная правка')
        if(delta)notes.push(delta.group?'Δ группы':'Δ State')
        if(notes.length){
          const text=notes.length>1?'Правка · '+notes[1]:notes[0]
          group.dataset.delta=manual?'edit':delta.group?'group':'state'
          const description=delta?text+' · Снимки State различаются'+(delta.group?' после параллельного шага':''):text
          group.setAttribute('aria-description',comparisonLabels[compared]+' · '+description)
          title.textContent+=' · '+description
          if(short){
            group.querySelector('.node-title').textContent=n.label+' · '+(manual?'Правка':'Δ State')
          }else if(vertical){
            const sub=group.querySelector('.node-sub')
            sub.textContent=manual?text:(small?'':comparisonLabels[compared]+' · ')+text
          }else{
            group.append(svgText(text,{x:w-7,y:-8,'text-anchor':'end',class:'delta-badge'}))
          }
        }
        for(const [side,x] of [['original',w/2-22],['branch',w/2+3]]){
          group.append(svg('path',{class:'cursor-'+side,d:'M'+x+' '+(h-5)+'h19'}))
        }
      }
      group.append(title)
      if(n===retrieval)group.append(svg('rect',{x:vertical?-4:w/2-4,y:vertical?h/2-4:-4,width:8,height:8,rx:1,fill:'var(--accent)'}))
      activateWithKeyboard(group,()=>{
        if(preview){preview(n);return}
        if(connection&&drawingMode==='flow'){
          if(n.kind==='join'||n.kind==='unknown'||n.id==='__dynamic__')return
          if(!connection.source){
            if(n.id==='__end__')return
            connection.source=n.id
            selected=n.id
            render(n.source)
          }else{
            if(n.id==='__start__')return
            const source=connection.source
            connection=null
            visual({kind:'add_edge',source,target:n.id})
          }
          return
        }
        selectNode(n)
      })
      drawing.append(group)
    }
    canvas.replaceChildren(drawing)
    if(!preview&&drawingMode==='flow'){
      if(run&&canvas===canvasView)refreshRag()
      const updateOverview=()=>drawing.classList.toggle('overview',Math.min(drawing.clientWidth/width,drawing.clientHeight/height)<.7)
      updateOverview()
      resizeDrawing=()=>{
        if(layoutSize().some((value,i)=>value!==layout[i])){
          const {scrollLeft,scrollTop}=canvas
          draw(canvas,elements,null,true)
          canvas.scrollTo(scrollLeft,scrollTop)
        }else updateOverview()
      }
    }
    if(comparing)markComparison(drawing,false)
    if (!preview && !follow && !preserveScroll && (activeId || selectedEdge || replay)) {
      requestAnimationFrame(()=>{
        if(drawing.isConnected)revealElements(canvas,drawing.querySelectorAll('.chosen, .node[data-replay="current"], .node[data-cursor]'))
      })
    }
  }

  function activateWithKeyboard(group, activate) {
    group.onclick=activate
    group.onkeydown=event=>{
      if(event.key!=='Enter'&&event.key!==' ')return
      event.preventDefault()
      activate()
      if(!group.isConnected)canvasView?.querySelector('.chosen')?.focus({preventScroll:true})
    }
  }
  function edgeKey(edge) {
    return JSON.stringify([edge.index,edge.source,edge.target,edge.label,edge.relation,edge.location])
  }
  function revealInspector(){
    if(container.hasAttribute('data-diagram-only'))container.dispatchEvent(new Event('diagramonlyexit'))
  }
  function selectEdge(edge) {
    revealInspector()
    if(replay?.comparison)return openComparedVisit('edgeVisits',canvasElements.edges.indexOf(edge))
    restoreDetail(canvasView.querySelector('svg'))
    if(replay)return jumpToVisit(replay.edgeVisits.get(canvasElements.edges.indexOf(edge)))
    if(connection)return
    selectedEdge=edgeKey(edge)
    if(mode==='flow')selected=null
    showPane('edge')
  }
  function selectNode(n) {
    revealInspector()
    if(replay?.comparison)return openComparedVisit('nodeVisits',n.id)
    restoreDetail(canvasView.querySelector('svg'))
    if(replay)return jumpToVisit(replay.nodeVisits.get(n.id))
    selected=n.id
    if(mode==='map')query=''
    showPane('node',n.source)
  }

  function locationButton(label,location) {
    return button(label+' · '+location.path+':'+location.line,()=>showSource(location))
  }
  function accessSummary(details,access) {
    if(!access)return
    details.append(el('p','Чтения State: '+(access.reads.join(', ')||'—')),
      el('p','Обновления State: '+(access.writes.join(', ')||'—')))
    if(access.partial)details.append(el('p','Анализ State частичный.','notice'))
  }
  function inspectEdge(details,edge,elements) {
    const source=elements.nodes.find(n=>n.id===edge.source)
    const target=elements.nodes.find(n=>n.id===edge.target)
    const type={conditional:'Условный переход',dynamic:'Динамический переход',join:'Объединение веток',edge:'Прямой переход'}
    details.append(el('h3',edge.relation||type[edge.kind]||'Переход'))
    const path=el('div',null,'endpoints')
    const directed=mode==='flow'||data.index.engine==='ast'||data.index.directed
    path.append(button(source.label,()=>selectNode(source)),el('span',directed?'→':'—'),button(target.label,()=>selectNode(target)))
    details.append(path)
    if(edge.source===edge.target)details.append(el('p','Возврат в тот же узел.'))
    if(edge.label)details.append(el('p','Ветка · '+edge.label,'branch-key'))
    const binding=mode==='flow'&&graph()?.rag
    if(binding?.interactive&&edge.source===binding.clarify){
      details.append(el('p',edge.label==='search'?'Ответ пользователя становится новым запросом. Поиск продолжается в том же запуске.':
        'Завершение по выбору пользователя или после исчерпания попыток поиска.','muted'))
    }else if(binding&&[binding.retrieve,binding.decide,binding.refine].includes(edge.source)){
      const help={found:'Есть источники → ответ по отобранным фрагментам.',empty:'Нет источников → уточнение без вызова модели ответа.',
        retry:'Первый поиск пуст. Агент может изменить запрос и повторить поиск один раз.',
        direct:'Агент выбрал прямой ответ. Запрос к базе знаний не выполняется.',
        search:'Агент передал запрос инструменту search_knowledge. Поиск выполняет узел '+binding.retrieve+'.'}
      if(Object.hasOwn(help,edge.label))details.append(el('p',help[edge.label],'muted'))
    }
    if(edge.confidence)details.append(el('p','Достоверность · '+edge.confidence,'muted'))
    if(edge.router){
      details.append(el('h3','Маршрутизация'),el('code',edge.router.label))
      accessSummary(details,edge.router.access)
      if(edge.router.definition)details.append(locationButton('Функция',edge.router.definition))
      if(edge.router.index_symbol)details.append(button('Карта роутера',()=>openMap(edge.router.index_symbol)))
    }
    if(edge.runtime) {
      const {observed,count,added}=edge.runtime
      details.append(el('p',observed?'Зафиксировано при выполнении · '+count+'×':
        edge.kind==='tool'?'Инструмент доступен, вызов не зафиксирован.':
        added?'Связь найдена в собранном графе. Переход не подтверждён.':'Переход не подтверждён событиями.','runtime-note'))
    }
    const original=mode==='flow'&&!edge.runtime?.added?graph()?.edges[edge.index]:null
    if(Array.isArray(original?.source))details.append(el('p','Ожидание всех узлов · '+original.source.join(', ')))
    if(edge.location)details.append(locationButton(mode==='flow'?'Регистрация':'Исходник',edge.location))
    edgeEdits(details,original,edge.index)
  }
  function openMap(id) {
    selected=id
    mode='map'
    query=''
    zoomLevel=null
    connection=null
    showPane(id?'node':null)
  }
  function inspectNode(details,n,elements) {
    details.append(el('h3',n.label,'selected-name'))
    const g=graph()
    if(mode==='flow'&&g?.rag&&[g.rag.retrieve,g.rag.answer,g.rag.clarify,g.rag.decide,g.rag.refine].includes(n.id)){
      const r=g.rag
      const semantic=r.backend==='pgvector'
      details.append(el('strong',(r.strategy==='agentic'?'Agentic RAG':semantic?'Knowledge Base':'Classic RAG')+' · '+r.collection),el('small','Файлов '+r.documents.length+' · до '+r.top_k+' фрагментов · '+(semantic?'косинусное сходство ≥ '+r.threshold:'порог '+Math.round(r.threshold*100)+'%'),'muted'))
      if(semantic)details.append(el('small','pgvector · версия '+r.index_version.slice(-8)+' · '+r.model_id+' · '+r.dimensions+' измерений','muted'))
      if(!run?.running)details.append(button('Настроить RAG',()=>rag.open(g)))
      if(n.id===r.decide)details.append(el('p','Модель выбирает поиск (search) или прямой ответ (direct). Сам выбор не читает документы.','muted'))
      if(n.id===r.refine)details.append(el('p','После пустой выдачи агент меняет запрос или просит уточнить вопрос. Повтор того же запроса запрещён.','muted'))
      if(n.id===r.clarify&&r.interactive)details.append(el('p','interrupt() сохраняет ход выполнения и ждёт уточнения на схеме. Введите вопрос целиком. После ответа граф проверит базу ещё до двух раз.','muted'))
      if(n.id===r.retrieve)details.append(el('p',r.strategy==='agentic'?'Инструмент search_knowledge ищет по rag_query. Первый промах ведёт к refine, второй — к уточнению.':'Если context_ids пуст, граф перейдёт к уточнению.','muted'))
    }
    if(n.runtime?.added)details.append(el('p',n.runtime.tool?'Инструмент этого запуска':'Узел обнаружен при выполнении','runtime-note'))
    const invocation=runtimeScope()
    if(invocation){
      const children=run.runtime.summary(invocation).children?.filter(c=>c.node===n.id)||[]
      for(const child of children){
        details.append(button('Открыть вызов · '+scopeLabel(child.scope),()=>selectInvocation(child.scope)))
      }
    }
    if(mode==='flow'&&graph()?.architecture&&(!invocation?.length||graphId!==run.graphId)){
      const related=graph().architecture.patterns.filter(p=>p.nodes.includes(n.id))
      if(related.length){
        const tags=el('div',null,'arch-patterns')
        for(const p of related)tags.append(button(explorer.title(p.id),()=>{
          selected=null
          explorer.choose(p.id)
          showPane('architecture')
        }))
        details.append(tags)
      }
    }
    if(n.subgraph)details.append(button('Открыть подграф →',()=>showGraph(n.subgraph)))
    if(n.parents)details.append(el('p','Объединение · '+n.parents.join(', ')))
    if(n.callback?.label&&n.callback.label!==n.label)details.append(el('code',n.callback.label))
    accessSummary(details,n.callback?.access)
    if(n.callback?.interrupt)details.append(el('p','Прерывание · human-in-the-loop'))
    if(n.callback?.partial)details.append(el('p','Реализация требует просмотра кода.','notice'))
    if(mode==='flow'){
      liveDetails=el('div',null,'live-node')
      details.append(liveDetails)
    }
    if(n.source)details.append(locationButton('Исходник',n.source))
    if(n.location && (n.location.path!==n.source?.path||n.location.line!==n.source?.line))details.append(locationButton('Регистрация',n.location))
    if(n.index_symbol)details.append(button('К карте кода →',()=>openMap(n.index_symbol)))
    const adjacent=elements.edges.filter(e=>e.source===n.id||e.target===n.id)
    if(adjacent.length){
      details.append(el('h3','Связи · '+adjacent.length))
      const names=new Map(elements.nodes.map(node=>[node.id,node.label]))
      for(const edge of adjacent){
        const direction=edge.source===n.id?'→ '+names.get(edge.target):'← '+names.get(edge.source)
        const link=button([direction,edge.label,edge.relation].filter(Boolean).join(' · '),()=>selectEdge(edge))
        link.className='neighbor'
        details.append(link)
      }
    }
    if(mode==='map'){
      const related=data.code_map.edges.filter(e=>e.source===n.id||e.target===n.id)
      const byId=new Map(data.code_map.nodes.map(item=>[item.id,item]))
      for(const e of related.slice(0,100)){
        if(adjacent.includes(e))continue
        const other=byId.get(e.source===n.id?e.target:e.source)
        if(other)details.append(button(other.label+' · '+e.relation,()=>selectNode(other)))
      }
      for(const g of data.graphs.filter(g=>g.source.path===n.source?.path||g.nodes.some(node=>node.callback?.symbol && node.callback.symbol===(n.symbol||n.id)))){
        details.append(button('К графу · '+qualifiedName(g),()=>showGraph(g.id)))
      }
    }
    if(!n.runtime?.added)nodeEdits(details,n)
  }
  function inspectSchema(details,g) {
    for(const [kind,schema] of Object.entries(g?.schemas||{})){
      if(!schema)continue
      details.append(el('h3',kind+' · '+schema.name))
      if(schema.definition&&!run?.running)details.append(button('+ Поле · '+kind,()=>{
        const name=input('Имя нового поля'),annotation=input('Аннотация Python','str')
        dialog('Добавить поле State',[['Имя',name],['Тип',annotation]],()=>visual({kind:'field_add',schema:kind,name:name.value.trim(),annotation:annotation.value}))
      }))
      for(const f of schema.fields){
        const row=el('div',null,'transition')
        row.append(button(f.name+': '+f.annotation,()=>showSource(f.source)))
        if(!run?.running)schemaEdits(row,kind,f)
        details.append(row)
      }
    }
  }

  let code, codeName, fileMenu, sourceStatus, sourcePane, editButton, revertFileButton
  function displayFile(file,location,restore) {
    sourceFile=file
    revertFileButton.disabled=!drafts.has(file.path)
    editor.disabled=!!run?.running
    renderSource(code,file.path,file.content,!editing)
    editButton.textContent=editing?'Просмотр кода':'Редактировать код'
    if(editing){
      sourcePane.classList.add('editing')
      editor.hidden=false
      const normalized=file.content.replace(/\r\n/g,'\n')
      if(editor.value!==normalized)editor.value=normalized
      if(restore?.path===file.path){
        editor.setSelectionRange(restore.start,restore.end)
        editor.scrollTop=restore.top
        editor.scrollLeft=restore.left
        if(restore.focused)editor.focus({preventScroll:true})
      }else if(location.line>1){
        const offset=editor.value.split('\n').slice(0,location.line-1).join('\n').length+1
        editor.setSelectionRange(offset,offset)
        editor.scrollTop=(location.line-1)*21
      }
      code.style.transform='translate('+(-editor.scrollLeft)+'px,'+(-editor.scrollTop)+'px)'
    }else{
      sourcePane.classList.remove('editing')
      editor.hidden=true
      const line=code.querySelector('[data-number="'+Math.max(1,location.line||1)+'"]')
      if(line){
        line.classList.add('current-function')
        code.parentNode.scrollTop=line.offsetTop-code.offsetTop
      }
    }
  }
  async function read(location,restore) {
    if(!location?.path||(!data.files.some(f=>f.path===location.path)&&!drafts.has(location.path)))return
    const serial=++sourceSerial,current=data
    openedFile=location.path
    codeName.textContent=location.path
    fileMenu.value=location.path
    code.textContent='Чтение…'
    sourceStatus.textContent=''
    sourceFile=null
    editor.disabled=true
    try {
      const draft=drafts.get(location.path)
      let file
      if(draft)file=draft
      else if(loaded.has(location.path))file=loaded.get(location.path)
      else {
        file=await request('application-source',{directory:openedDirectory,file:location.path})
        if(serial!==sourceSerial||current!==data||signal.aborted)return
        loaded.set(location.path,file)
      }
      file={...file,path:location.path}
      if(!draft&&file.revision!==baseData.files.find(f=>f.path===file.path)?.revision)sourceStatus.textContent='Файл изменился после анализа. Обновите проект.'
      displayFile(file,location,restore)
    }catch(failure){
      if(serial===sourceSerial&&!signal.aborted)code.textContent=failure.message
    }
  }

  function renderCode(details,target,restore,retainedEditor) {
    const codeBar=el('div',null,'codebar')
    codeName=el('code')
    const files=[...new Set([...data.files.map(f=>f.path),...drafts.keys()])].sort()
    fileMenu=select('Файлы проекта',files.map(path=>[path,path+(drafts.has(path)?' *':'')]))
    fileMenu.onchange=()=>read({path:fileMenu.value,line:1})
    sourceStatus=el('p','','notice')
    editButton=button(editing?'Просмотр кода':'Редактировать код',()=>{
      if(!sourceFile||run?.running)return
      editing=!editing
      displayFile(drafts.get(openedFile)||sourceFile,{path:openedFile,line:1})
      if(editing)editor.focus()
    })
    editButton.disabled=!!run?.running
    revertFileButton=button('Отменить правки файла',()=>{
      if(applying||!openedFile||!drafts.has(openedFile))return
      const path=openedFile
      drafts.delete(path)
      loaded.delete(path)
      if(!baseData.files.some(f=>f.path===path))openedFile=graph()?.source.path||baseData.files[0]?.path
      render(openedFile?{path:openedFile,line:1}:undefined)
      queuePreview()
    })
    revertFileButton.disabled=!drafts.has(openedFile)
    codeBar.append(fileMenu,codeName,editButton,revertFileButton)
    code=el('pre',null,'code')
    const scroll=el('div',null,'code-scroll')
    sourcePane=scroll
    editor=retainedEditor||el('textarea',null,'code-editor')
    editor.setAttribute('aria-label','Редактор Python-приложения')
    editor.wrap='off'
    editor.spellcheck=false
    editor.hidden=true
    editor.onscroll=()=>{
      code.style.transform='translate('+(-editor.scrollLeft)+'px,'+(-editor.scrollTop)+'px)'
    }
    editor.oninput=()=>{
      if(!sourceFile)return
      const value=sourceFile.content.includes('\r\n')?editor.value.replace(/\n/g,'\r\n'):editor.value
      const path=sourceFile.path
      const revision=baseData.files.find(f=>f.path===path)?.revision??null
      drafts.set(path,{path,revision,content:value})
      revertFileButton.disabled=false
      const option=[...fileMenu.options].find(o=>o.value===path)
      if(option)option.textContent=path+' *'
      renderSource(code,path,value,false)
      queuePreview()
    }
    editor.onkeydown=event=>{
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){
        event.preventDefault()
        if(plan)showDiff()
        else previewChanges().then(()=>{if(plan)showDiff()})
      }
      if(event.key==='Tab'&&!event.shiftKey){
        event.preventDefault()
        editor.setRangeText('    ',editor.selectionStart,editor.selectionEnd,'end')
        editor.dispatchEvent(new Event('input',{bubbles:true}))
      }
    }
    scroll.append(code,editor)
    details.append(codeBar,sourceStatus,scroll)
    if(target)queueMicrotask(()=>{if(details.isConnected)read(target,restore)})
  }
  function renderInspector(g,elements,n,edge,location,restore,retainedEditor) {
    const titles={architecture:'Architecture Explorer',node:mode==='map'?'Символ':'Узел',edge:'Связь',add:'Добавить',schema:'Схема State',code:'Код проекта',run:'Параметры запуска',launch:'Запуск',history:'История PostgreSQL',trace:'Выполнение',replay:'История шагов',compare:'Сравнение маршрутов',info:'Анализ проекта'}
    const details=el('aside',null,'inspector '+pane+'-pane')
    details.setAttribute('aria-label',titles[pane])
    const bar=el('div',null,'inspector-header')
    const close=button('×',()=>showPane(null))
    close.setAttribute('aria-label','Закрыть панель')
    close.title='Закрыть панель (Esc)'
    if(pane==='code' && (edge||n)){
      const back=button('←',()=>showPane(edge?'edge':'node'))
      back.setAttribute('aria-label','Вернуться к элементу')
      bar.append(back)
    }
    bar.append(el('strong',titles[pane]),close)
    details.append(bar)
    if(pane==='architecture'){
      explorer.inspect(details,data,g)
      explorer.refresh(null)
    }
    if(pane==='node')inspectNode(details,n,elements)
    if(pane==='edge')inspectEdge(details,edge,elements)
    if(pane==='schema')inspectSchema(details,g)
    if(pane==='add')addControls(details,g)
    if(pane==='launch'){
      const lab=button('Запуск в Lab',()=>openRun('lab'))
      const deepseek=button('Запуск с DeepSeek',()=>openRun('deepseek'))
      details.append(lab,el('small','Тестовая модель · без ключа DeepSeek','muted'),deepseek,el('small','Платный API · нужны ключ и подтверждение','muted'))
      runButtons.push(lab,deepseek)
      editControlsStatus()
    }
    if(pane==='run')details.append(runForm)
    if(pane==='history'){
      details.append(historyPanel)
      renderHistory()
    }
    if(pane==='trace')details.append(tracePane)
    if(pane==='replay')replayInspector(details)
    if(pane==='compare')compareInspector(details)
    if(pane==='code'){
      const target=location || n?.source || g?.source || (data.files[0]&&{path:data.files[0].path,line:1})
      renderCode(details,target,restore,retainedEditor)
    }
    if(pane==='info'){
      details.append(el('h3',openedDirectory),el('p',status.textContent,'muted'))
      if(g?.partial)details.append(el('p','Часть узлов или обработчиков определяется во время выполнения.','notice'))
      if(mode==='map')details.append(el('p','Карта показывает выбранный символ и ближайшие зависимости. Пунктир отмечает предполагаемые связи.'))
      if(data.limited||data.index.truncated)details.append(el('p','Достигнут предел размера индекса. Выберите более узкий каталог.','notice'))
      for(const item of [...data.diagnostics,...data.skipped])details.append(el('p',item.path+':'+(item.line||'')+' '+(item.message||item.reason)))
    }
    return details
  }
  function changeZoom(delta) {
    manualCamera()
    const drawing=canvasView.querySelector('svg')
    if(!drawing)return
    const scale=Math.min(drawing.clientWidth/drawing.viewBox.baseVal.width,drawing.clientHeight/drawing.viewBox.baseVal.height)
    zoomLevel=delta===0?'fit':Math.max(.35,Math.min(2.5,scale+delta))
    const centerX=canvasView.scrollLeft+canvasView.clientWidth/2
    const centerY=canvasView.scrollTop+canvasView.clientHeight/2
    canvasView.replaceChildren()
    draw(canvasView,canvasElements,null,true)
    const ratio=zoomLevel==='fit'?0:zoomLevel/scale
    canvasView.scrollLeft=centerX*ratio-canvasView.clientWidth/2
    canvasView.scrollTop=centerY*ratio-canvasView.clientHeight/2
  }
  function attachCanvasEvents(canvas) {
    let drag
    canvas.addEventListener('wheel',manualCamera,{passive:true})
    canvas.addEventListener('touchmove',manualCamera,{passive:true})
    canvas.onpointerdown=event=>{
      if(event.button!==0||event.pointerType==='touch'||event.target.closest('g[role=button]'))return
      drag={x:event.clientX,y:event.clientY,left:canvas.scrollLeft,top:canvas.scrollTop,moved:false}
    }
    canvas.onpointermove=event=>{
      if(!drag||!(event.buttons&1))return
      const dx=event.clientX-drag.x,dy=event.clientY-drag.y
      if(!drag.moved && Math.hypot(dx,dy)<4)return
      if(!drag.moved){manualCamera();canvas.setPointerCapture(event.pointerId)}
      drag.moved=true
      canvas.scrollLeft=drag.left-dx
      canvas.scrollTop=drag.top-dy
    }
    canvas.onpointercancel=()=>{drag=null}
    canvas.onclick=event=>{
      if(!drag?.moved&&!event.target.closest('g[role=button]')&&pane&&!replay)showPane(null)
      drag=null
    }
  }
  function createSwitcher(g){
    const switcher=el('div',null,'switcher')
    const flowButton=button('Блок-схема',()=>showGraph(graphId))
    flowButton.disabled=!data.graphs.length
    flowButton.setAttribute('aria-pressed',String(mode==='flow'))
    const mapButton=button('Карта кода',()=>openMap(null))
    mapButton.setAttribute('aria-pressed',String(mode==='map'))
    switcher.append(compactButton(flowButton,'Схема'),compactButton(mapButton,'Карта'))
    const entry=el('div',null,'switcher-entry')
    if(mode==='flow'){
      const choose=select('Точка входа',data.graphs.map(item=>[item.id,qualifiedName(item)]))
      choose.value=graphId
      choose.title=qualifiedName(g)
      choose.onchange=()=>showGraph(choose.value,pane==='architecture'?pane:null)
      entry.append(choose)
      switcher.append(entry)
    }else{
      const choices=select('Символ карты',data.code_map.nodes.map(item=>[item.id,compact(item.label+' · '+(item.source?.path||'external'),80)]))
      choices.value=selected||''
      choices.onchange=()=>openMap(choices.value)
      switcher.append(choices)
      const search=el('input')
      search.value=query
      search.placeholder='Найти символ или файл'
      search.setAttribute('aria-label','Поиск по карте')
      const find=button('Найти',()=>{query=search.value;selected=null;showPane('node')})
      search.onkeydown=e=>{if(e.key==='Enter')find.click()}
      switcher.append(search,find)
    }
    editGraphToolbar(switcher,g,entry)
    return switcher
  }
  function render(location,restore) {
    const retainedEditor=restore?.path===location?.path?editor:null
    const scrollLeft=canvasView?.scrollLeft||0,scrollTop=canvasView?.scrollTop||0
    sourceSerial++
    editor=null
    sourceFile=null
    liveDetails=null
    runtimePanel=null
    runtimeSignature=null
    const activeRun=run&&run.project===openedDirectory&&run.revision===baseData?.revision
    if(follow&&(!activeRun||follow.owner!==run||mode!=='flow'||pane||drafts.size||connection))endFollow()
    if(follow?.live&&run.route.length)setPosition(run.route.length-1)
    else if(follow&&follow.index<0&&run.route.length)setPosition(0)
    const g=graph()
    if(replay&&(!['replay','compare'].includes(pane)||!activeRun||replay.owner!==run||graphId!==replay.graphId||!canReplay())){
      pauseReplay()
      if(!follow&&graphId===replay.graphId)zoomLevel=replay.zoom
      replay=null
      if(pane==='replay'||pane==='compare')pane=null
    }
    replayButton=followButton=null
    if(!g)mode='map'
    if(pane==='architecture'&&mode!=='flow')pane=null
    const elements=follow?followElements():mode==='flow'?graphElements(g):mapElements()
    const n=elements.nodes.find(node=>node.id===selected)
    const edge=selectedEdge && elements.edges.find(e=>edgeKey(e)===selectedEdge)
    if(!n)selected=null
    if(!edge)selectedEdge=null
    if((pane==='node'&&!n)||(pane==='edge'&&!edge)||(pane==='trace'&&!activeRun)||
       (pane==='history'&&!historyPanel)||(pane==='run'&&!runForm))pane=null
    if(!activeRun||mode!=='flow')ragInspector.detach()
    result.replaceChildren()
    const switcher=createSwitcher(g)
    result.append(switcher,draftBar)
    if(connection){
      const hint=el('div',null,'connect-hint')
      hint.append(el('span',connection.source?'Выберите цель для '+connection.source:'Выберите исходный блок'),
        button('Отменить соединение',()=>{connection=null;showPane(null)}))
      result.append(hint)
    }
    const layout=el('div',null,'layout')
    const desk=el('div',null,'desk')
    const canvas=el('div',null,'canvas')
    canvas.tabIndex=0
    canvas.setAttribute('aria-label',mode==='flow'?'Рабочая область графа':'Рабочая область карты кода')
    attachCanvasEvents(canvas)
    const zoom=el('div',null,'zoom')
    const smaller=button('−',()=>changeZoom(-.2)),larger=button('+',()=>changeZoom(.2))
    smaller.setAttribute('aria-label','Уменьшить')
    larger.setAttribute('aria-label','Увеличить')
    const fit=button('Вписать',()=>changeZoom(0))
    fit.setAttribute('aria-label','Вписать схему')
    zoom.append(smaller,fit,larger)
    desk.append(canvas,zoom)
    layout.append(desk)
    result.append(layout)
    canvasView=canvas;canvasElements=elements
    tracePane=el('section',null,'run-trace')
    if(activeRun){
      runSummary=paneButton('Выполнение','trace')
      runSummary.setAttribute('aria-label','Показать выполнение')
      replayButton=button('История шагов',()=>openReplay())
      replayButton.className='open-replay'
      const tools=el('div',null,'trace-tools')
      followButton=button('Автоследование',()=>{
        if(follow)endFollow(true)
        else beginFollow()
        render()
      })
      followButton.title=follow?'Выключить автоследование':'Показывать маршрут по всем уровням агента'
      followButton.setAttribute('aria-label','Автоследование')
      followButton.setAttribute('aria-pressed',String(!!follow))
      followButton.className='follow-toggle'
      const icon=svg('svg',{width:17,height:17,viewBox:'0 0 20 20','aria-hidden':'true',fill:'none',stroke:'currentColor','stroke-width':1.7})
      icon.append(svg('circle',{cx:10,cy:10,r:6}),svg('path',{d:'M10 1v5M10 14v5M1 10h5M14 10h5'}),svg('circle',{cx:10,cy:10,r:1}))
      followButton.replaceChildren(icon,el('span','Автоследование'))
      tools.append(followButton)
      if(!replay)tools.append(replayButton)
      if(follow)mountFollow(desk)
      tools.append(runSummary)
      desk.append(tools)
      if(replay){
        desk.classList.add('replaying')
        if(replay.comparison)desk.classList.add('comparing')
        else desk.append(replayControls())
      }
    }
    if(pane)layout.append(renderInspector(g,elements,n,edge,location,restore,retainedEditor))
    if(activeRun)renderTrace()
    const bottom=el('div',null,'project-footer')
    const change=button(openedDirectory.split('/').filter(Boolean).at(-1)||openedDirectory,()=>{
      form.hidden=!form.hidden
      if(!form.hidden)directory.focus()
      change.setAttribute('aria-expanded',String(!form.hidden))
    })
    change.setAttribute('aria-expanded',String(!form.hidden))
    change.title='Сменить проект · '+openedDirectory
    change.setAttribute('aria-label','Сменить проект')
    const info=paneButton('Анализ'+(g?.partial||data.diagnostics.length||data.skipped.length||data.limited||data.index.truncated?' · есть замечания':''),'info')
    bottom.append(change)
    if(mode==='flow'&&g?.architecture){
      const architecture=paneButton('Архитектура','architecture',()=>{
        selected=null
        explorer.choose(null)
        showPane('architecture')
      })
      architecture.className='arch-trigger'
      architecture.title='Architecture Explorer · '+explorer.title(g.architecture.primary)
      architecture.setAttribute('aria-label','Architecture Explorer')
      architecture.append(el('span',' · '+explorer.title(g.architecture.primary)))
      bottom.append(architecture)
      const label=info.textContent
      info.setAttribute('aria-label',label)
      info.textContent='Анализ'
      info.append(el('span',label.slice(6),'info-detail'))
    }
    bottom.append(info)
    if(!drafts.size)bottom.append(el('span','Код синхронизирован','sync-label'))
    result.append(bottom)
    // The toolbar, footer and inspector now occupy their final space.
    observer.disconnect()
    draw(canvas,elements)
    observer.observe(canvas)
    focusRoute()
    if(!follow&&(zoomLevel!==null||pane)){
      canvas.scrollLeft=scrollLeft
      canvas.scrollTop=scrollTop
    }
  }
  document.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||signal.aborted||panel.hidden||shadow.querySelector('dialog[open]'))return
    if(event.target!==document.body&&!event.composedPath().includes(panel))return
    if(connection||pane||follow){
      event.preventDefault()
      connection=null
      showPane(null)
      canvasView.focus({preventScroll:true})
    }else if(data)form.hidden=true
  },{signal})
  let storedView
  container.addEventListener('diagramonlychange',event=>{
    if(!canvasView||panel.hidden)return
    if(event.detail){
      storedView={left:canvasView.scrollLeft,top:canvasView.scrollTop,zoomLevel,selected,graphId}
    }else if(storedView&&graphId===storedView.graphId&&selected===storedView.selected){
      // Repaint only the drawing. Keep the inspector and any edits mounted.
      if(storedView.zoomLevel!==zoomLevel){
        zoomLevel=storedView.zoomLevel
        canvasView.replaceChildren()
        draw(canvasView,canvasElements,null,true)
      }else resizeDrawing?.()
      canvasView.scrollTo(storedView.left,storedView.top)
      storedView=null
    }
  },{signal})
  const observer=new ResizeObserver(([entry])=>{
    if(entry.contentRect.width&&entry.target===canvasView&&!panel.hidden){
      resizeDrawing?.()
      focusRoute(true)
    }
  })
  signal.addEventListener('abort',()=>observer.disconnect(),{once:true})
  const revisionTimer=setInterval(async()=>{
    if(!baseData||busy||checkingRevision||panel.hidden||document.hidden||signal.aborted)return
    checkingRevision=true
    const base=baseData,project=openedDirectory
    try {
      const current=await request('application-revision',{directory:project})
      if(base!==baseData||project!==openedDirectory||busy||signal.aborted||current.revision===base.revision)return
      if(drafts.size){
        plan=null
        staleDrafts=true
        error.textContent='Файлы изменились во внешнем редакторе. Черновики сохранены; сохранение заблокировано до разрешения конфликта.'
        editControlsStatus('Конфликт версий')
      }else await inspect(true)
    }catch{ /* A temporarily unavailable directory can be refreshed manually. */ }
    finally{checkingRevision=false}
  },5000)
  signal.addEventListener('abort',()=>{endFollow();pauseReplay();run?.controller.abort();cancelAnimationFrame(frame);clearTimeout(recentTimer);operation?.abort();clearTimeout(previewTimer);clearInterval(revisionTimer);shadow.replaceChildren()},{once:true})
  return {
    get loaded() { return !!data },
    create: openWizard,
    show(visible) {
      if(!visible){pauseReplay();pauseFollow()}
      panel.hidden=!visible
      if(visible && !data)directory.focus()
    }
  }
}

export const applicationStyle = `
:host{display:block;container-type:inline-size;color-scheme:light;--ink:#1e293b;--muted:#607087;--accent:#4053cd;--line:#dce2ed;color:var(--ink);font:13px/1.5 system-ui,sans-serif}
*{box-sizing:border-box;min-width:0}
button,input,select{font:inherit;color:inherit;border:1px solid var(--line);background:white;border-radius:8px;padding:7px 10px;max-width:100%}
button{cursor:pointer;text-align:left;font-weight:550}
button:hover:not(:disabled){background:#f4f6fc;border-color:#b9c5d8}
button:disabled{opacity:.55;cursor:default}
button[aria-pressed=true]{color:var(--accent);background:#eef1ff;border-color:#ced5fc}
button.primary,button.primary:hover:not(:disabled){background:var(--accent);color:white;border-color:var(--accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
section{padding:12px;border:1px solid var(--line);border-radius:10px;background:white;margin-bottom:12px}
.project{padding:0;overflow:hidden;border-radius:14px}
.project-body:not(:empty){display:flex;flex-direction:column;height:var(--builder-height,calc(100dvh - 166px));min-height:440px}
.form,.switcher,.codebar,.draft-bar,.connect-hint,.project-footer{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:10px 12px}
.form{align-items:end;gap:12px}
.form label{display:grid;gap:4px;flex:1;min-width:150px}.form input,.form select{width:100%}
.form label:first-child{flex-grow:2}
.switcher{border-bottom:1px solid var(--line)}
.switcher select{flex:1;min-width:155px;text-overflow:ellipsis}
.switcher input{flex:1;min-width:120px}
.switcher button:not(.primary){border-color:transparent}
.switcher button:hover{border-color:var(--line)}
.switcher-entry{display:contents}
.switcher .short-name{display:none}
.launch-controls{display:flex;order:1}
.launch-controls button:first-child{border-radius:8px 0 0 8px}
.launch-controls button:last-child{border-radius:0 8px 8px 0;border-left-color:#ffffff60;width:34px;text-align:center}
.launch-controls button:last-child::after{content:'';display:inline-block;width:7px;height:7px;border:solid currentColor;border-width:0 2px 2px 0;transform:translateY(-2px) rotate(45deg)}
:host([data-diagram-only]) :is(.project-footer,.switcher,.inspector,.draft-bar){display:none}
.project-footer{padding:4px 10px;border-top:1px solid var(--line);color:var(--muted)}
.project-footer button{font-weight:500;padding:3px 6px;border-color:transparent;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:42%}
.project-footer button:first-child{color:var(--accent)}
.sync-label{margin-left:auto}
.status,.muted{color:var(--muted)}
.status:empty,.error:empty,.notice:empty{display:none}
.project>.status{margin:0;padding:7px 12px}
.project:has(.project-body:not(:empty))>.status{display:none}
.project>.error{margin:0;padding:8px 12px;background:#fff2eb}
.error,.notice{color:#925318}
.layout{display:flex;flex:1;min-height:0;overflow:hidden}
.desk{position:relative;flex:1;min-height:0;display:grid;grid-template-columns:max-content minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;--inset:14px;background:radial-gradient(var(--grid,#d7dfed) .9px,transparent 1px) 0 0/18px 18px,var(--canvas,#f7f9fd)}
.canvas{background:radial-gradient(#d7dfed .9px,transparent 1px) 0 0/18px 18px,#f7f9fd;overflow:auto;overscroll-behavior:contain}
.desk>.canvas{grid-area:1/1/2/-1;min-height:0;display:flex;padding:var(--inset) var(--inset) 0;outline-offset:-3px;background:none}
.desk:not(:has(.trace-tools))>.canvas{grid-row:1/-1;padding-bottom:calc(44px + var(--inset))}
.canvas svg{display:block;margin:auto;flex:none;user-select:none}
.canvas svg.fit{width:100%;height:100%}
.canvas svg.overview .node-sub{display:none}
.canvas svg.overview .node:not(:has(.delta-badge)) .node-title{transform:translateY(4px)}
.canvas g[role=button]{cursor:pointer;outline:none}
.canvas .node rect{filter:drop-shadow(0 2px 2px #1224570a)}
.canvas .node:is(:focus-visible,:hover,.endpoint,.chosen) rect{stroke:var(--accent);stroke-width:2}
.canvas .node.chosen rect{stroke-width:3;filter:drop-shadow(0 2px 5px #4053cd30)}
.canvas .node[data-recent-run] rect{
  fill:#cef7e8;stroke:#008865;stroke-width:3;vector-effect:non-scaling-stroke;
  filter:drop-shadow(0 0 5px #00b78588)
}
.canvas .node[data-run-status=running] rect{stroke-width:3;vector-effect:non-scaling-stroke}
.node-title{fill:#1e293b;font:600 14.5px ui-monospace,monospace}.node-title.long{font-size:13.5px}.node-title.wrapped{font-size:12px}
.node-sub{fill:#50617a;font:13.5px system-ui}
.dense-title .node-title.wrapped,.dense-title .node-sub{font-size:10px}
.edge-label{fill:#5145a6;font:600 13.5px system-ui}
.canvas .edge .wire{stroke:#71819b;stroke-width:1.75;stroke-linejoin:round}
.canvas .edge .label-plate{fill:#f4f2ff;stroke:#d9d8fa}
.canvas .edge:is(:hover,:focus-visible,.chosen) .wire{stroke:var(--accent);stroke-width:3}
.canvas .edge:is(:hover,:focus-visible,.chosen) .label-plate{stroke:var(--accent);fill:white}
.canvas .edge.chosen .edge-label{fill:var(--accent)}
.zoom,.trace-tools,.replay-strip{border:1px solid var(--line);border-radius:9px;box-shadow:0 2px 6px #15243b0d;background:white}
.zoom,.trace-tools{grid-row:2;align-self:center;display:flex;align-items:center;margin:5px var(--inset) var(--inset);padding:2px}
.zoom{grid-column:1;z-index:1}
.zoom button{padding:4px 9px;border:none;text-align:center}
.zoom button:not(:nth-child(2)){font-size:17px;line-height:1.2}
.trace-tools{grid-column:2;justify-self:end;margin-left:0;overflow-wrap:anywhere}
.trace-tools button{border:0;padding:6px 9px}
.open-replay{color:var(--accent)}
.canvas .edge[data-replay=visited] .wire{stroke:#148562;stroke-width:2.5}
.canvas .edge[data-replay=current] .wire{stroke:#4f46e5;stroke-width:3.5}
.canvas .edge[data-replay=current] .label-plate{stroke:#4f46e5;fill:#eef0ff}
.canvas .node[data-replay=current] rect{stroke:#4f46e5;stroke-width:3;fill:#eeefff;filter:drop-shadow(0 3px 4px #4f46e52a)}
.canvas .node[data-replay=current] .node-sub{fill:var(--accent)}
.canvas .node[data-replay=current] circle{fill:#4f46e5}
.desk.replaying{grid-template-rows:auto minmax(0,1fr) auto}
.replaying .zoom,.replaying .trace-tools{grid-row:1;margin-block:8px 4px}
.desk.replaying>.canvas{grid-row:2;padding:0 8px}
.replay-strip{grid-area:3/1/4/-1;justify-self:center;display:flex;align-items:center;gap:3px;margin:6px 0 7px;width:min(92%,560px);padding:4px}
.replay-strip button{width:32px;flex:none;border:none;text-align:center;padding:0;line-height:32px;font-size:18px}
.replay-strip button.primary{font-size:14px}
.replay-strip input{margin:0 8px;cursor:pointer;flex:1;padding:0;accent-color:var(--accent)}
.replay-strip span{font-variant-numeric:tabular-nums;margin-right:6px;white-space:nowrap}
.replay-strip select{width:72px;flex:none;padding:5px 3px;font-variant-numeric:tabular-nums}
.trace-tools button.follow-toggle{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.trace-tools button.follow-toggle[hidden]{display:none}
.trace-tools button.follow-toggle[aria-pressed=true]{color:var(--accent);background:var(--soft,#edf0ff)}
.follow-toggle svg{flex:none}
.desk.following{grid-template-rows:auto minmax(0,1fr) auto auto}
.desk.following>.canvas{grid-row:2;padding:4px var(--inset)}
.following .zoom,.following .trace-tools{grid-row:4;margin-block:0 var(--inset)}
.follow-summary{grid-area:1/1/2/-1;align-self:start;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:12px;padding:10px 16px;background:var(--surface,white);border-bottom:1px solid var(--line);line-height:1.55}
.follow-summary strong{font-size:15px;overflow-wrap:anywhere;letter-spacing:-.15px}
.follow-path{grid-area:1/1/2/2;color:var(--muted);font-size:12px;overflow-wrap:anywhere;max-height:3.1em;overflow:auto}
.follow-summary span{grid-area:1/2/3/3;border-radius:20px;padding:3px 10px;background:var(--soft,#eef1ff);color:var(--accent);font-weight:600;white-space:nowrap;font-size:12px}
.follow-summary span.is-live{color:#106347;background:#d9f8eb}
.follow-summary .is-live::before{content:'';display:inline-block;width:7px;height:7px;margin-right:5px;border-radius:50%;background:currentColor;vertical-align:1px}
.follow-call{grid-column:1/-1;color:var(--muted);font-size:12px;overflow-wrap:anywhere}
.desk.following .canvas .node.follow-recent>rect:first-child,.desk.following .canvas .edge.follow-recent .wire{stroke:#15966c;stroke-width:3;vector-effect:non-scaling-stroke;stroke-dasharray:none}
.following .follow-strip{grid-row:3;width:min(92%,660px);margin:7px auto;gap:5px}
.following .follow-strip button{height:34px}
.desk.following .canvas .node.follow-current>rect:first-child{stroke:#5646df;stroke-width:3.5;stroke-dasharray:none;fill:#eeedff;vector-effect:non-scaling-stroke;filter:drop-shadow(0 3px 5px #4f46e546)}
.desk.following .canvas .node.follow-current :is(.node-title,.node-sub){fill:#302982}
.desk.following .canvas .node.follow-current circle{fill:#5646df}
.desk.following .canvas .edge.follow-route .wire{stroke:#5646df;stroke-width:3.5;stroke-dasharray:none}
.desk.following .canvas .edge.follow-route .label-plate{stroke:#5646df;fill:#eeedff}
@media(prefers-color-scheme:dark){
  .desk.following .canvas .node.follow-current>rect:first-child{stroke:#acbaff;fill:#333669}
  .desk.following .canvas .node.follow-current :is(.node-title,.node-sub){fill:#f4f4ff}
  .desk.following .canvas .node.follow-current circle{fill:#b8c5ff}
  .follow-summary span.is-live{color:#91f5ce;background:#103e36}
  .desk.following .canvas .node.follow-recent>rect:first-child,.desk.following .canvas .edge.follow-recent .wire{stroke:#69deb4}
  .desk.following .canvas .edge.follow-route .wire{stroke:#acbaff}
}
@container(max-width:670px){
  .trace-tools .follow-toggle span{display:none}
  .trace-tools .follow-toggle{align-self:stretch}
  .follow-summary{padding:7px 10px;column-gap:5px}
  .follow-summary strong{font-size:13px}
  .follow-summary span{font-size:11px;padding:2px 6px}
  .following .follow-strip{width:calc(100% - 12px);gap:1px}
  .replay-strip select{width:60px;font-size:12px}
}
@container(max-width:365px){
  .replay-strip{display:grid;grid-template-columns:repeat(5,minmax(24px,1fr)) auto auto;font-size:12px}
  .replay-strip input{grid-row:1;grid-column:1/-1;width:calc(100% - 12px);margin:auto;height:16px}
  .replay-strip span{margin:0 4px;line-height:1.2}
  .trace-tools button{font-size:12px}
}

.replay-title{font:600 16px ui-monospace,monospace;margin:7px 0}
.replay-route{color:var(--accent);margin:6px 0}
.replay-changes{border-top:1px solid var(--line);margin-top:12px;padding-top:10px}
.replay-field{margin:9px 0}
.replay-field>code{font-weight:600;margin-right:8px}
.replay-field small{color:var(--muted);font:inherit}
.replay-field pre{margin:4px 0 8px;padding:7px 10px;overflow:auto;max-height:210px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.5 ui-monospace,monospace}
.replay-old{background:#fff1ed;color:#863c28}
.replay-new{background:#e8f8f2;color:#116247}
.replay-body details{margin-top:6px}
.open-fork,.open-compare{color:var(--accent);background:#f4f6ff;margin:6px 0}
.branch-origin{color:#4053a8;font-weight:600}
.branch-actions,.compare-legend{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}
.branch-actions button{margin:0;padding:5px 8px}
[data-compare=common]{--path-color:#4859ba;--path-bg:#edf0ff}
[data-compare=original]{--path-color:#b45309;--path-bg:#fff3dc}
[data-compare=branch]{--path-color:#04785f;--path-bg:#e1f8f0}
.canvas .node[data-compare] rect,.canvas .edge[data-compare] .label-plate{stroke:var(--path-color);stroke-width:2;fill:var(--path-bg)}
.canvas .node[data-compare] :is(circle,.node-sub),.canvas .edge[data-compare] .edge-label{fill:var(--path-color)}
.canvas .edge[data-compare] .wire{stroke:var(--path-color);stroke-width:2.8}
.canvas .node[data-cursor] rect{stroke-width:3;filter:drop-shadow(0 2px 3px #253c7940)}
.canvas .edge[data-cursor] .wire{stroke-width:3.6}
.canvas .delta-badge{fill:#253656;font:650 13px system-ui;paint-order:stroke;stroke:#f7f9fd;stroke-width:5px;stroke-linejoin:round}
.canvas .node :is(.cursor-original,.cursor-branch){display:none;stroke-width:3.5;stroke-linecap:round}
.node:is([data-cursor=original],[data-cursor=both]) .cursor-original{display:block;stroke:#b45309}
.node:is([data-cursor=branch],[data-cursor=both]) .cursor-branch{display:block;stroke:#04785f}
.canvas [data-compare]:is(:focus-visible,:hover) :is(rect,.wire){stroke-width:4}
.compare-legend{border-top:1px solid var(--line);margin:12px 0 0;padding-top:10px;gap:6px 12px}
.compare-legend span{color:var(--path-color);font-weight:600}
.compare-legend span::before{content:'';display:inline-block;width:8px;height:8px;margin-right:5px;background:currentColor;border-radius:50%}
.compare-pane .inspector-header{margin-bottom:8px}
.compare-pane>.compare-summary{color:var(--accent);line-height:1.4;background:#f4f6ff;border-color:transparent;text-wrap:pretty}
.compare-pane>.compare-summary:hover{text-decoration:underline}
.compare-delta{margin:6px 0}
.compare-pane .inspector-header .expand-compare{display:none;margin-left:auto}
.compare-hint,.compare-more{margin:6px 0 0}
.compare-more summary{color:var(--accent);font-weight:550;padding:4px 0}
.compare-state .replay-old{background:#fff3dc;color:#844313}
.compare-state .replay-new{background:#e1f8f0;color:#095944}
.compare-steps{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.compare-steps label{display:grid;gap:3px;color:var(--path-color);font-weight:600}
.compare-steps select{color:var(--ink);padding:6px;font-weight:500;border-left:3px solid var(--path-color)}
.compare-jumps,.changed-fields{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin:6px 0}
.compare-jumps button,.changed-fields button{min-height:36px;min-width:36px;padding:5px 8px;border:0;border-radius:6px;background:#f1f4f9;color:#344665;overflow-wrap:anywhere}
.compare-jumps button:not([aria-pressed=true]){color:var(--accent);background:white}
.changed-fields{max-height:88px;overflow:auto}
.changed-fields button:focus-visible{outline-offset:-2px}
@media(pointer:coarse){.changed-fields button,.compare-jumps button{min-height:40px;min-width:40px}}
.changed-fields button:not(:first-child){font-family:ui-monospace,monospace}
.changed-fields button[aria-pressed=true],.compare-jumps button[aria-pressed=true]{color:#3548b4;background:#e8edff}
.compare-pane .branch-actions button{padding-block:4px}
.compare-pane .compare-state{margin-top:7px;padding-top:6px}
.compare-pane .replay-field{margin:4px 0}
.compare-state .replay-field:not([hidden]){display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 6px}
.compare-state .replay-field code{grid-column:span 2}
.compare-state .replay-field small{grid-row:2}
.compare-state .replay-field pre{margin-top:0}
.edit-dialog.fork-form{width:min(600px,94vw);color:var(--ink);border-color:var(--line);overflow-wrap:anywhere}
.edit-dialog.fork-form h2{margin-bottom:5px;line-height:1.35;text-wrap:balance}
.fork-form p{margin:8px 0}
.fork-form .branch-origin{color:var(--muted);font-weight:500;margin-top:3px}
.fork-form .fork-preview{max-height:18dvh;overflow:auto;overscroll-behavior:contain}
.fork-form table{width:100%;table-layout:fixed;border-spacing:3px}
.fork-form th,.fork-form td{border-radius:4px;padding:4px 6px;text-align:left;vertical-align:top}
.fork-form thead th{position:sticky;top:0;background:white;color:var(--muted);font-weight:600}
.fork-form th:first-child{width:26%}
.fork-form tbody{font:13px/1.45 ui-monospace,monospace}
.fork-form .replay-old{background:#fff3dc;color:#844313}
.fork-form .replay-new{background:#e1f8f0;color:#095944}
.fork-form label{display:flex;align-items:center;gap:6px;margin:8px 0}
.fork-form label:has(textarea){display:grid;font-weight:600}
.fork-form textarea{resize:vertical;height:clamp(120px,24dvh,265px);padding:12px;border:1px solid var(--line);border-radius:8px;font:13px/1.5 ui-monospace,monospace;color:#172035;background:#f7f9fd}
.inspector{width:clamp(308px,29%,420px);border-left:1px solid var(--line);padding:0 16px 16px;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere}
.inspector-header{display:flex;gap:10px;align-items:center;position:sticky;top:0;z-index:2;background:white;border-bottom:1px solid var(--line);padding:9px 0;margin-bottom:14px}
.inspector-header strong{font-size:14px}
.inspector-header button{border:0;font:20px/1 system-ui;padding:4px 8px;color:var(--muted)}
.inspector-header button:last-child{margin-left:auto}
.inspector>button,.transition button,.endpoints button{display:block;width:100%;margin:7px 0;overflow-wrap:anywhere}
.inspector button.neighbor{color:var(--accent);border:0;background:#f3f5fc}
.endpoints{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
.endpoints button{width:auto;color:var(--accent);font-family:ui-monospace,monospace}
.branch-key{font:600 13px ui-monospace,monospace;color:#5145a6}
.inspector .selected-name{font:600 16px ui-monospace,monospace}
.inspector .run-form,.inspector .run-trace{border:0;background:white;margin:0;padding:0}
.inspector .run-form textarea{width:100%}
.run-form label:has(input[type=checkbox]) input{flex:none}
.inspector.code-pane{width:48%;min-width:390px;display:flex;flex-direction:column}
.inspector.code-pane .code-scroll{flex:1;max-height:none;min-height:160px;border-radius:8px;background:#172035}
.inspector.code-pane .codebar{border:0;padding:0 0 10px}
.codebar select{width:100%}
.codebar code{display:none}
.codebar button{padding:6px 9px}
.codebar button:disabled{display:none}
h3{margin:12px 0 8px;font-size:14px;overflow-wrap:anywhere}
p{margin:9px 0;overflow-wrap:anywhere}
.code-scroll{position:relative;max-height:350px;overflow:auto;background:#172035;color:#ecf6f1;min-height:150px}
.code,.code-editor{font:13px/22px ui-monospace,monospace;white-space:pre}
.code{margin:0;padding:10px 0;min-width:max-content}
.source-line{display:block;min-height:22px;padding-right:10px}
.source-line:before{content:attr(data-number);display:inline-block;width:3em;text-align:right;padding-right:1em;color:#adc4bb;user-select:none}
.current-function{background:#28554a}
.tok-keyword,.tok-decorator{color:#d9b8ff}.tok-string{color:#a7e8ba}.tok-number,.tok-builtin{color:#ffd3a0}.tok-comment{color:#adc4bb}.tok-name{color:#8edaf1}
[hidden]{display:none!important}
.draft-bar,.connect-hint{border-bottom:1px solid var(--line);background:#f8faff}
.draft-status{color:#547069;margin-right:auto}
.transition{border-top:1px solid #d5e5de;padding-top:5px;margin-top:8px}
.transition p{font-weight:600}
.edit-dialog{width:min(720px,94vw);max-height:88dvh;border:1px solid #d5e5de;border-radius:12px;padding:20px;color:#203730;background:white;box-shadow:0 12px 64px #18342b44}
.edit-dialog::backdrop{background:#18342b70}
.edit-dialog h2{margin:0 0 16px;font-size:19px}
.dialog-fields{display:grid;gap:12px}
.dialog-fields label{display:grid;gap:5px}
.dialog-fields input,.dialog-fields select,.dialog-fields textarea{width:100%;font:inherit;border:1px solid #d5e5de;border-radius:7px;padding:8px}
.dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:18px}
.review-dialog{width:min(960px,94vw)}
.review-dialog .dialog-actions{position:sticky;bottom:-20px;background:white;padding:10px 0;border-top:1px solid #d5e5de}
.diff-view{white-space:pre;overflow:auto;max-height:240px;background:#f5f8f6;padding:8px;font:13px/1.6 ui-monospace,monospace}
.diff-view span{display:block;min-height:1em}.diff-add{background:#dff3e8;color:#126743}.diff-remove{background:#ffe5e1;color:#9c372e}

.code-scroll.editing{height:320px;overflow:hidden}
.code-scroll.editing .code{position:absolute;inset:0;padding:12px;tab-size:4;pointer-events:none}
.code-editor{position:absolute;inset:0;width:100%;height:100%;background:transparent;color:transparent;caret-color:white;padding:12px;tab-size:4;border:0;resize:none;overflow:auto}
.code-editor::selection{background:#5b9e8d55;color:transparent}
.code-scroll:not(.editing) .code{transform:none!important}
 .application-wizard{width:min(1200px,96vw);max-height:92dvh;border:1px solid #d5e5de;border-radius:13px;padding:0;color:#203730;background:white;box-shadow:0 12px 64px #18342b44}
.application-wizard[open]{display:grid;grid-template-rows:auto minmax(0,1fr) auto;height:min(860px,92dvh)}
.application-wizard::backdrop{background:#18342b73}
.wizard-top,.wizard-actions{display:flex;gap:10px;justify-content:space-between;align-items:center;padding:15px 20px;background:white;position:sticky;z-index:2}
.wizard-top{top:0;border-bottom:1px solid #d5e5de}.wizard-top h2{margin:0;font-size:19px}
.wizard-actions{bottom:0;justify-content:flex-end;border-top:1px solid #d5e5de}
.wizard-workspace{display:grid;grid-template-columns: minmax(280px,340px) minmax(0,1fr);min-height:0;overflow:hidden}
.wizard-options{padding:18px;border-right:1px solid #d5e5de;display:flex;flex-direction:column;gap:9px;min-width:0;overflow:auto;min-height:0}.wizard-options>*{flex-shrink:0}
.wizard-options label,.wizard-file-select label{display:grid;gap:4px;font-weight:600}
.wizard-options textarea{width:100%;min-height:84px;font:inherit;border:1px solid #d5e5de;border-radius:7px;padding:8px;resize:vertical}
.wizard-options input,.wizard-options select,.wizard-file-select select,.wizard-preview>select{width:100%}
.wizard-options .wizard-check{display:flex;align-items:center;gap:8px}.wizard-check input{width:auto}
.wizard-stages{padding-top:8px;border-top:1px solid #d5e5de}.wizard-terminal{width:max-content;padding:4px 12px;border:1px solid #c4dfd4;border-radius:16px;margin:6px auto;font:13px ui-monospace,monospace}
.wizard-stage{display:grid;grid-template-columns:1fr;gap:5px;border:1px solid #d5e5de;border-radius:8px;padding:8px;margin:9px 0;background:#f8fbf9}
.wizard-stage input,.wizard-stage select{padding:6px}
.wizard-stage:after{content:'';position:relative;height:9px;width:1px;background:#67968b;margin-bottom:-14px;justify-self:center}
.stage-buttons{display:flex;gap:5px;flex-wrap:wrap}.stage-buttons button{padding:5px 8px}
.wizard-preview{padding:18px;min-width:0;min-height:0;overflow:auto}.wizard-path{font:13px ui-monospace,monospace;color:#547069}
.wizard-stats{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}.wizard-stats span{background:#edf6f1;border-radius:5px;padding:5px 9px}
.wizard-canvas{margin-top:8px;border:1px solid #d5e5de;border-radius:8px;max-height:360px;overscroll-behavior-y:auto}.wizard-canvas svg.fit{height:auto;max-height:350px!important}
.wizard-deps{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f8f6;padding:10px;font:13px/1.6 ui-monospace,monospace}
.wizard-tree{display:grid;gap:3px;max-height:240px;overflow:auto;margin-top:8px;padding:4px;background:#f5f8f6;border-radius:7px}.wizard-tree button{background:transparent;border:0;padding:4px;font:13px ui-monospace,monospace}.wizard-tree button:hover{background:#e2eee8}.wizard-folder{font:600 13px ui-monospace,monospace;color:#557469}.wizard-file-select{margin:12px 0 8px}.wizard-code{border-radius:8px;min-height:180px;max-height:370px}
@media(max-width:720px){
  .application-header{flex-wrap:wrap}.application-header .expand{flex:1!important;min-width:180px}
  .wizard-workspace{display:block;overflow:auto}
  .wizard-options,.wizard-preview{height:auto;overflow:visible;padding:12px}
  .wizard-options{border-right:0;border-bottom:1px solid #d5e5de}
  .wizard-top,.wizard-actions{padding:10px}
  .wizard-canvas{max-height:min(480px,55dvh)}
  .wizard-actions button{padding-inline:7px;text-align:center}
}
.run-form,.run-trace{margin-top:12px;background:#f8fbf9}.run-form>label{display:flex;align-items:center;gap:8px;margin:9px 0}.run-form>label:has(textarea){display:grid}.run-form textarea{min-height:90px;resize:vertical;font:inherit;border:1px solid #d5e5de;border-radius:7px;padding:8px}.run-form button{margin:5px 5px 0 0}.run-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px}.run-fields label{display:grid;gap:4px}.run-top{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.run-top h3{margin-right:auto}.run-status{padding:4px 10px;border-radius:5px;background:#edf5ee}.run-status.running{background:#eee8ff;color:#7043ba}.job-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:8px;border-top:1px solid #d5e5de}.job-row small{color:#547069}.job-row strong{min-width:120px}.run-status.waiting,.run-status.queued,.run-status.paused,.run-status.blocked{background:#fff0cf;color:#925318}.run-status.failed{background:#ffe5e1;color:#a33024}.run-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:12px}.run-grid>div{min-width:0}.run-json{white-space:pre-wrap;overflow-wrap:anywhere;max-height:300px;overflow:auto;background:#172035;color:#ecf6f1;padding:10px;border-radius:6px;font:13px/1.6 ui-monospace,monospace}.run-timeline{max-height:370px;overflow:auto}.run-event{display:grid;padding:7px 4px;gap:2px;border-bottom:1px solid #d5e5de;overflow-wrap:anywhere}.run-event small{color:#547069}
.run-counts{display:flex;flex-wrap:wrap;gap:3px 14px;margin:9px 0 5px;font-weight:600;font-variant-numeric:tabular-nums}
.run-counts span{white-space:nowrap}
.run-tools{margin:6px 0;padding:7px 9px;border-radius:6px;background:var(--soft,#edf1ff);color:var(--ink);font:13px/1.5 ui-monospace,monospace;overflow-wrap:anywhere;white-space:pre-wrap}
.run-tools.error{color:var(--orange,#9d311c)}
.run-trace .run-event{border-color:var(--line)}
.run-trace .run-event small{color:var(--muted)}
.run-event code{color:var(--accent);white-space:pre-wrap;max-height:7em;overflow:auto}
.run-trace .run-event,.run-tools{unicode-bidi:plaintext}
@media(prefers-color-scheme:dark){
  .inspector :is(.open-fork,.open-compare){background:var(--soft);color:var(--accent)}
  .trace-tools .run-status.completed{background:var(--success-bg);color:var(--success)}
  .trace-tools .run-status.running{background:#372c54;color:var(--purple)}
}
details{margin-top:12px}details summary{cursor:pointer}
@container(max-width:860px){
  .project-body:has(.replaying) .switcher :is(button,.launch-controls){display:none}
  .layout{flex-direction:column}
  .inspector,.inspector.code-pane{width:100%;min-width:0;max-height:52%;border:0;border-top:1px solid var(--line);padding:0 12px 10px}
  .inspector.code-pane{height:52%}
  .inspector:is(.node-pane,.edge-pane){max-height:clamp(170px,calc(100% - 420px),46%)}
  .inspector-header{margin-bottom:6px;padding:5px 0}
  .switcher{gap:4px;padding:7px}
  .switcher button,.switcher select{padding:6px 8px}
  .desk{--inset:7px}
  .inspector.trace-pane{height:52%;flex:none}
  .inspector:is(.replay-pane,.compare-pane){height:43%;flex:none}
  .inspector.compare-pane.expanded{height:78%;max-height:78%}
  .compare-pane .inspector-header .expand-compare{display:block}
  .compare-pane .inspector-header button:last-child{margin-left:0}
  .compare-pane .inspector-header{margin-bottom:5px}
  .compare-steps label{grid-template-columns:auto minmax(0,1fr);align-items:center;gap:6px}
  .compare-jumps{margin:4px 0}
  .compare-pane .compare-state{margin-top:4px;padding-top:5px}
  .compare-state .replay-field pre{font-size:13px}
  .project-body:not(:empty){min-height:550px}
}
@container(max-width:570px){
  .inspector.compare-pane:not(.expanded){height:49%}
  .compare-pane>.compare-summary{padding:4px 6px;margin:4px 0}
  .compare-steps label{grid-template-columns:1fr;gap:1px}
  .compare-pane .compare-state{display:flex;flex-direction:column;border:0;padding:0}
  .compare-pane .compare-state .replay-field{margin:0}
  .compare-pane .compare-state .replay-field small,.compare-pane .compare-state:has(.changed-fields button:not(:first-child)[aria-pressed=true]) .replay-field code{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
  .compare-pane .compare-state .replay-field pre{padding:5px 7px}
  .changed-fields{margin:3px 0}
  .compare-pane .inspector-header{padding:3px 0}
  .edit-dialog.fork-form{padding:14px}
  .fork-form .dialog-actions{display:grid;grid-template-columns:1fr}
  .fork-form .dialog-actions button{text-align:center}
  .fork-form .primary{grid-row:1}
  .trace-tools button{padding:5px;font-size:12px}
  .zoom button{padding:4px 7px}
  .replay-strip{width:calc(100% - 12px);gap:1px}
  .replay-strip button{width:27px}
  .replay-strip input{margin:0 4px}
  .switcher{gap:3px;padding:5px}
  .switcher-entry{display:flex;order:-1;flex-basis:100%;gap:5px}
  .switcher select{min-width:0}
  .switcher>select{min-width:50%}
  .switcher>button{flex:auto;text-align:center;padding-inline:4px;min-height:36px}
  .switcher>button.add-action{min-width:36px;font:600 19px/1 system-ui}
  .switcher .full-name{display:none}
  .switcher .short-name{display:inline}
  .switcher .launch-controls{flex:none}
  .launch-controls button:last-child{width:36px}
  .project-footer{gap:3px;padding:4px}
  .project-footer .sync-label{display:none}
  .draft-bar{padding:6px}
  .draft-bar button{padding:5px}
  .desk>.canvas{padding-inline:6px}
}
@container(max-width:365px){
  .switcher>button{padding-inline:1px}
  .switcher>button:nth-child(-n+2)[aria-pressed=true]{display:none}
}
`
