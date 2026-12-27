// These functions are also bundled into the Harness via Function.toString().
// Use reduced steps for the selected scope, including the inherited prefix
// of a fork. Never infer a model call from a node's name.
export function architectureObservations(steps) {
  const seen = new Set(), tools = new Set(), nodes = new Set()
  let models = 0, calls = 0, lastModel = -1, lastTool = -1
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'resume' || step.kind === 'fork') lastModel = lastTool = -1
    const completed = step.tasks.filter(t => t.status === 'completed')
    if (completed.length > 1) seen.add('parallel')
    for (const task of step.tasks) {
      if (task.status === 'waiting') seen.add('human-in-the-loop')
      if (task.status !== 'completed') continue
      if (nodes.has(task.node)) seen.add('cycle')
      nodes.add(task.node)
      const modelCalls = task.calls.length - task.tools.length
      if (modelCalls > 0) {
        models += modelCalls
        if (lastModel >= 0 && lastModel < lastTool && lastTool < index) seen.add('react')
        lastModel = index
      }
      for (const tool of task.tools) {
        if (tool.error) continue
        tools.add(tool.name)
        calls++
        seen.add('tool-calling')
        lastTool = index
      }
    }
  }
  return {seen, nodes, tools, models, calls}
}

export function createArchitectureExplorer({el, button, select, shadow, catalog, showSource, openMap, openGraph, highlight, openExample, mountRuntime,openFactory}) {
  const cards = new Map(catalog.map(item => [item.id, item]))
  const roles = {
    model:['Модель','#3478dc'], tools:['Инструменты','#9854dc'], retrieval:['Поиск','#089669'],
    human:['Согласование','#dd810e'], guard:['Проверка','#df5353'], supervisor:['Координатор','#5263df'],
    agent:['Агент','#148797'], task:['Задача','#607999'],
  }
  const confidence = {high:'Высокая', medium:'Средняя', low:'Низкая'}
  const title = id => cards.get(id)?.title || 'Не определено'
  const role = name => Object.hasOwn(roles,name) ? roles[name] : null
  let chosen, runtime, pattern
  const active = g => g?.architecture?.patterns.find(p=>p.id===chosen) ||
    g?.architecture?.patterns.find(p=>p.id===g.architecture.primary) || g?.architecture?.patterns[0]

  function describe(host, card) {
    for (const [label, text] of [['Когда полезно',card.benefit],['Ограничение',card.limit],['Альтернатива',card.alternative]]) {
      const row = el('p')
      row.append(el('strong',label+' · '),text)
      host.append(row)
    }
  }
  function showCatalog(initial) {
    const modal = el('dialog',null,'edit-dialog arch-catalog')
    modal.setAttribute('aria-label','Каталог архитектур')
    const bar = el('div',null,'inspector-header')
    const close = button('×',()=>modal.close())
    close.setAttribute('aria-label','Закрыть каталог')
    bar.append(el('strong','Каталог архитектур · '+catalog.length),close)
    const menu = select('Архитектура примера',catalog.map(card=>[card.id,card.title]))
    const content = el('div',null,'arch-body')
    if (cards.has(initial)) menu.value = initial
    const renderCard = () => {
      const item = cards.get(menu.value)
      content.replaceChildren(el('h2',item.title), el('p',item.summary))
      describe(content,item)
      const tip = el('div',null,'arch-demo')
      tip.append(el('strong','Учебный пример'), el('p',item.demo))
      const action = button('Открыть пример в конструкторе',()=>{
        modal.close()
        openExample(item)
      })
      action.className = 'primary'
      content.append(tip,action,el('p','Откроется отдельная схема с Python-кодом. Запуск в Lab или с DeepSeek выбирается вручную.','muted'))
      modal.scrollTop = 0
    }
    menu.onchange = renderCard
    modal.append(bar,menu,content)
    shadow.append(modal)
    modal.addEventListener('close',()=>modal.remove(),{once:true})
    renderCard()
    modal.showModal()
  }
  function refresh(steps,profile) {
    if (!runtime?.isConnected) return
    if (!steps?.length) {
      runtime.textContent='Для проверки пути откройте историю или запустите граф.'
      return
    }
    const {seen, nodes, tools, models, calls} = architectureObservations(steps)
    const facts = [profile+' · вызовов модели '+models+' · инструментов '+calls]
    if (steps.some(step=>step.origin)) facts.push('Включая путь до ветвления')
    if (tools.size) facts.push([...tools].slice(0,8).join(', '))
    if (seen.has('react')) facts.push('Модель → инструмент → модель')
    if (seen.has('cycle')) facts.push('Есть повторные посещения узлов')
    if (seen.has('parallel')) facts.push('Несколько узлов на одном шаге')
    if (seen.has('human-in-the-loop')) facts.push('Зафиксирована пауза')
    if (pattern?.nodes.length) {
      const visited=pattern.nodes.filter(n=>nodes.has(n)).length
      facts.push('Посещено узлов паттерна '+visited+' из '+pattern.nodes.length)
    }
    runtime.textContent=facts.join('\n')
  }
  function overview(data) {
    const modal=el('dialog',null,'edit-dialog arch-catalog arch-overview')
    modal.setAttribute('aria-label','Архитектуры проекта')
    const bar=el('div',null,'inspector-header')
    const close=button('×',()=>modal.close())
    close.setAttribute('aria-label','Закрыть обзор')
    bar.append(el('strong','Архитектуры проекта'),close)
    const registered=data.graphs.filter(g=>g.registry_ids?.length)
    const tabs=el('div',null,'arch-patterns')
    const groups=new Map()
    const list=el('div',null,'arch-entries')
    const input=el('input')
    input.type='search'
    input.placeholder='Имя, архитектура или файл'
    input.setAttribute('aria-label','Поиск архитектуры')
    let items=registered.length?registered:data.graphs
    function render() {
      const term=input.value.trim().toLowerCase()
      list.replaceChildren()
      for (const graph of items) {
        const a=graph.architecture
        const name=graph.registry_ids?.join(', ') || graph.exports[0] || graph.name
        const labels=(a?.patterns||[]).flatMap(p=>[p.id,title(p.id)])
        if (![name,graph.name,graph.source.path,...labels].join(' ').toLowerCase().includes(term))continue
        const row=button('',()=>{modal.close();openGraph(graph.id)})
        row.append(el('strong',name),el('span',title(a?.primary)))
        if(graph.inspection_only)row.append(el('small','Для запуска нужна фабрика'))
        row.title=graph.source.path
        list.append(row)
      }
      if(!list.childElementCount)list.append(el('p','По этому запросу графов нет.'))
      for (const [b,graphs] of groups) b.setAttribute('aria-pressed',String(graphs===items))
    }
    if (registered.length && registered.length!==data.graphs.length) {
      for (const [label,graphs] of [['Из реестра',registered],['Все графы',data.graphs]]) {
        const b=button(label+' · '+graphs.length,()=>{items=graphs;render()})
        groups.set(b,graphs)
        tabs.append(b)
      }
    }
    input.oninput=render
    modal.append(bar,tabs,input,list)
    modal.addEventListener('close',()=>modal.remove(),{once:true})
    shadow.append(modal)
    render()
    modal.showModal()
  }
  function inspect(host, data, g) {
    const a=g.architecture
    const list=el('div',null,'arch-body')
    host.append(list)
    const actions=el('div',null,'arch-actions')
    const all=button('Обзор проекта',()=>overview(data))
    const library=button('Каталог архитектур',()=>showCatalog(active(g)?.id))
    actions.append(all,library)
    list.append(actions)
    const agents=data.graphs.flatMap(item=>(item.registry_ids||[]).map(id=>[item.id,id]))
    if (agents.length) {
      const picker=select('Агенты из реестра',[['','Агенты из реестра · '+agents.length],...agents.map(([id,alias])=>{
        const target=data.graphs.find(item=>item.id===id)
        return [id,alias+' · '+title(target.architecture?.primary)]
      })])
      picker.value=agents.some(([id])=>id===g.id)?g.id:''
      picker.onchange=()=>{if(picker.value)openGraph(picker.value)}
      list.append(picker)
    }
    mountRuntime?.(list,g)
    if(list.querySelector('.runtime-panel'))list.append(el('strong','По коду проекта'))
    const switcher=el('div',null,'arch-patterns')
    switcher.setAttribute('role','group')
    switcher.setAttribute('aria-label','Обнаруженные паттерны')
    const section=el('div',null,'arch-selection')
    pattern=active(g)
    const m=a?.metrics
    if (m) {
      const stats=el('dl',null,'arch-stats')
      const agents=a.patterns.some(p=>p.id==='supervisor')?'Подагенты':'Агенты'
      for (const [key,label] of [['agents',agents],['tools','Инстр.'],['cycles','Циклы'],['branches','Развилки'],['joins','Слияния']]) {
        const metric=el('div')
        if(key==='cycles')metric.title='Группы узлов с обратным путём'
        if(key==='agents'&&agents==='Подагенты')metric.title='Участники всех уровней, кроме главного координатора'
        metric.append(el('dt',label),el('dd',m[key]??(key==='tools'&&m.tools_min?'≥'+m.tools_min:'—')))
        stats.append(metric)
      }
      list.append(stats)
    }
    if (g.inspection_only) {
      list.append(el('p','Для загрузки инструментов укажите фабрику приложения, которая возвращает готовый граф.','notice'))
      if(openFactory)list.append(button('Указать фабрику запуска',openFactory))
    }
    if (g.partial) list.append(el('p',g.architecture_hints?'Возможные переходы восстановлены по коду. Маршрут зависит от запуска.':'Часть схемы определяется при запуске. Показаны известные элементы.','muted'))
    for (const p of a?.patterns||[]) {
      const toggle=button(p.id==='agent'&&a.primary!=='agent'?'Агент в графе':title(p.id),()=>{
        chosen=p.id
        highlight()
      })
      toggle.setAttribute('aria-pressed',String(pattern===p))
      switcher.append(toggle)
    }
    if (switcher.childElementCount) list.append(switcher)
    list.append(section)
    const item=cards.get(pattern?.id)
    if (item) {
      section.append(el('h3',item.title),el('p',item.summary),
        el('strong','Уверенность · '+confidence[pattern.confidence]))
      for(const evidence of pattern.evidence) {
        const row=el('div',null,'arch-proof')
        row.append(el('span',evidence.text))
        if (evidence.path) {
          const link=button(evidence.path.split('/').at(-1)+':'+evidence.line,()=>showSource(evidence))
          link.title=evidence.path
          row.append(link)
        }
        section.append(row)
      }
      const evidenceSymbols=new Set(pattern.evidence.map(e=>e.index_symbol).filter(Boolean))
      const linked=g.nodes.find(n=>evidenceSymbols.has(n.index_symbol)) ||
        g.nodes.find(n=>n.index_symbol && pattern.nodes.includes(n.id))
      if (linked) section.append(button('Карта кода · '+linked.id,()=>openMap(linked.index_symbol)))
      const more=el('details')
      more.append(el('summary','Как применять этот паттерн'))
      describe(more,item)
      section.append(more)
    } else section.append(el('p','Недостаточно данных для классификации. Изучите код и фактический маршрут.'))
    runtime=el('p','Для проверки пути откройте историю или запустите граф.','arch-runtime')
    const legend=el('div',null,'arch-legend')
    for (const name of new Set(g.nodes.map(n=>n.role))) {
      const r=role(name)
      if(!r)continue
      const tag=el('span',r[0])
      tag.style.setProperty('--role',r[1])
      legend.append(tag)
    }
    if (!g.inspection_only || list.querySelector('.runtime-panel')) list.append(el('h3','По истории выполнения'),runtime)
    list.append(legend)
  }
  return {role,title,showCatalog,inspect,refresh,active,choose(id){chosen=id}}
}

export const architectureStyle = `
.project-footer button.arch-trigger{font-weight:600;color:var(--accent);border:1px solid var(--line);max-width:45%;background:var(--soft,#f5f7fb)}
.project-footer .arch-trigger[aria-pressed=true]{border-color:var(--accent)}
.arch-body{display:grid;gap:11px;line-height:1.5}
.arch-actions{display:flex;gap:6px}
.arch-actions button{flex:auto;text-align:center;padding:6px 4px;color:var(--accent)}
dialog.arch-catalog.arch-overview{width:min(710px,94vw)}
.arch-overview input{margin:12px 0;width:100%}
.arch-entries{display:grid}
.arch-entries button{display:grid;grid-template-columns:1fr 1fr;gap:5px 16px;align-items:center;padding:11px 6px;border:0;border-bottom:1px solid var(--line);border-radius:0;overflow-wrap:anywhere}
.arch-entries strong{font:550 13px/1.5 ui-monospace,monospace}
.arch-entries span{color:var(--accent)}
.arch-entries small{grid-column:1/-1;color:var(--muted)}
@media(max-width:550px){.arch-entries button{grid-template-columns:1fr}}
.arch-body p,.arch-body h3,.arch-body h2,.arch-body details{margin:0}
.arch-body h3{font-size:14px;letter-spacing:normal;color:var(--ink);text-transform:none}
.arch-body .notice{font-size:13px}
.arch-body button{overflow-wrap:anywhere}
.arch-patterns,.arch-legend{display:flex;gap:6px;flex-wrap:wrap}
.arch-patterns button{padding:5px 9px;font-size:12px}
.arch-patterns button[aria-pressed=true]{background:var(--soft,#edf1ff);border-color:var(--accent)}
.arch-selection{display:grid;gap:9px}
.arch-stats{display:grid;grid-template-columns:repeat(5,1fr);margin:0;padding:8px 0;border-block:1px solid var(--line);text-align:center}
.arch-stats dt{color:var(--muted);font-size:11px}
.arch-stats dd{margin:0;font:600 16px/1.5 ui-monospace,monospace}
.arch-selection details p{margin:8px 0}
.arch-selection summary{font-weight:600}
.arch-proof{border-left:2px solid var(--line);padding-left:10px;display:grid;gap:3px}
.arch-proof button{border:0;padding:2px 0;background:none;color:var(--accent);font:500 12px/1.5 ui-monospace,monospace}
.arch-legend span{font-size:12px;display:flex;gap:6px;align-items:center}
.arch-legend span::before{content:'';border-radius:50%;width:9px;height:9px;background:var(--role)}
.arch-runtime,.arch-demo{background:var(--soft,#f1f5fb);padding:10px 12px;white-space:pre-line;border-radius:8px}
.runtime-panel{display:grid;min-width:0;gap:8px;background:var(--soft,#edf1ff);border-radius:9px;padding:10px}
.runtime-panel select{min-width:0;width:100%}
.runtime-panel .arch-patterns button{background:var(--surface,white)}
.runtime-panel .arch-patterns button[aria-pressed=true]{color:var(--accent)}
.runtime-panel .runtime-tabs{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.runtime-tabs button{font-size:12px;padding:4px 7px}
.runtime-tabs button[aria-pressed=true]{background:var(--accent);color:var(--surface,white)}
.runtime-tools{display:grid;gap:4px}
.runtime-tools button{border:0;background:transparent;overflow-wrap:anywhere;white-space:normal;text-align:left;padding:3px;color:var(--accent)}
.canvas .node[data-runtime=added]:not([data-run-status]) > rect:first-child{stroke:var(--accent);stroke-dasharray:5 3}
.canvas .node[data-tool] > rect:first-child{stroke:var(--purple,#8154bc)}
.canvas .node[data-tool-replay=current] > rect:first-child{stroke:var(--accent);stroke-width:3}
.canvas .node[data-tool=available]:not(.chosen) > rect:first-child{stroke-dasharray:4 4}
.canvas .edge[data-runtime=observed]:not(.chosen) .wire{stroke:var(--success,#148562);stroke-width:2.8}
.canvas .edge[data-runtime=available] .wire{stroke:var(--purple,#8154bc);stroke-dasharray:3 5}
.canvas .edge[data-runtime=added] .wire{stroke:var(--accent);stroke-dasharray:4 3}
.runtime-note{padding:7px 10px;border-left:3px solid var(--accent);background:var(--soft,#f1f5fb);font-size:13px;overflow-wrap:anywhere}
.run-trace .runtime-link{margin-block:5px;color:var(--accent)}
dialog.arch-catalog{width:min(540px,94vw);max-height:88dvh;color:var(--ink);padding:0 20px 20px}
.arch-catalog select{width:100%;margin-bottom:14px}
.arch-catalog .arch-body h2{font-size:20px;letter-spacing:-.4px}
.arch-catalog .primary{text-align:center}
.canvas .node[data-arch-role] > rect:first-child{stroke:var(--role);stroke-width:2}
.canvas .node[data-arch-role]:not([data-run-status]) > rect:first-child{fill:color-mix(in srgb,var(--role) 8%,var(--surface,white))}
.canvas .node .arch-frame{fill:none!important;stroke:var(--role,var(--accent))!important;stroke-width:1.6;stroke-dasharray:6 4;pointer-events:none}
.canvas .edge[data-pattern] .wire{stroke:var(--accent);stroke-width:2.6}
@container(max-width:860px){.architecture-pane{height:48%;flex:none}.arch-body{gap:9px}}
@container(max-width:570px){
  .project-footer:has(.arch-trigger){flex-wrap:nowrap}
  .project-footer:has(.arch-trigger)>button{min-height:32px}
  .project-footer:has(.arch-trigger)>button:first-child{flex:1}
  .project-footer .arch-trigger{max-width:41%;flex:none}
  .project-footer .arch-trigger span,.project-footer .info-detail{display:none}
}
`
