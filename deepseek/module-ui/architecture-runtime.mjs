// The Harness inlines this factory. Keep its state per run, including the
// invocation namespace. Do not retain prompts, tool inputs, outputs or State.
export function createRuntimeArchitecture(onVisit) {
  const graphs = new Map(), pending = new Map()
  const START = '__start__', END = '__end__'
  const roles = new Set(['model','tools','agent','task','retrieval','human','guard','supervisor'])
  const key = JSON.stringify
  const valid = id => typeof id === 'string' && id.length > 0 && id.length <= 256 &&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(id) && id !== '[item limit]'
  const list = value => Array.isArray(value) ? value : []
  const parentName = segment => segment.includes(':') ? segment.slice(0,segment.lastIndexOf(':')) : segment
  const terminal = id => id === START || id === END
  let truncated = false, attempt = 0, seq = 0
  function limited(g) {
    if (g) g.truncated = true
    else truncated = true
  }
  function graph(scope) {
    const id = key(scope)
    if (!graphs.has(id)) {
      if (graphs.size >= 128) return limited()
      graphs.set(id, {
        scope:[...scope], nodes:new Map(), edges:new Map(), tools:new Map(),
        models:0, calls:0, visits:0, children:[], patterns:new Map(), bindings:0,
        tasks:new Map(), frontier:new Set(), previous:new Set(), seen:new Set(),
      })
      if (scope.length) {
        const owner = graph(scope.slice(0,-1)), node = parentName(scope.at(-1))
        if (owner && valid(node)) {
          owner.children.push({node,scope:[...scope]})
          pattern(owner,'subgraph',[node])
        }
      }
    }
    return graphs.get(id)
  }
  graph([])
  function pattern(g,id,names) {
    if (!g.patterns.has(id)) g.patterns.set(id,new Set())
    const nodes = g.patterns.get(id)
    for (const name of names) if (valid(name) && nodes.size < 240) nodes.add(name)
  }
  function node(g,id) {
    if (!valid(id)) return
    if (!g.nodes.has(id)) {
      if (g.nodes.size >= 240) return limited(g)
      g.nodes.set(id, {id,count:0,active:0})
    }
    return g.nodes.get(id)
  }
  // A transfer tool also exists in swarms. Require that a child actually
  // handed work to this destination, which then returned to the caller.
  function delegation(g,worker,coordinator) {
    if (!g.edges.get(key([coordinator,worker]))?.count) return
    const toolName = 'transfer_to_'+worker.toLowerCase().replace(/\s+/gu,'_')
    const children = id=>g.children.filter(child=>child.node===id).map(child=>graphs.get(key(child.scope)))
    if (!children(coordinator).some(child=>child.tools.get(toolName)?.completed)) return
    g.nodes.get(coordinator).role='supervisor'
    pattern(g,'supervisor',[coordinator,worker])
    // At the second level, the worker may answer directly. Its loaded tool
    // bindings and bidirectional handoff routes still describe a hierarchy.
    for (const team of children(worker)) {
      for (const child of team.children) {
        const bindings=graphs.get(key(child.scope)).tools
        const nested=[...team.edges.values()].find(e=>e.source===child.node &&
          team.edges.has(key([e.target,e.source])) &&
          bindings.has('transfer_to_'+e.target.toLowerCase().replace(/\s+/gu,'_')))
        if (nested) {
          team.nodes.get(child.node).role='supervisor'
          pattern(g,'hierarchical-supervisor',[coordinator,worker])
          if (team.patterns.has('supervisor')) g.nestedCall=true
        }
      }
    }
  }
  function connect(g,source,target,kind,observed=false) {
    if (!valid(source) || !valid(target) || source === END || target === START) return
    const id = key([source,target])
    if (!g.edges.has(id)) {
      if (g.edges.size >= 480) return limited(g)
      if (!node(g,source) || !node(g,target)) return
      g.edges.set(id,{source,target,kind,count:0})
    }
    const edge = g.edges.get(id)
    if (!observed) {
      edge.declared = true
      edge.kind = kind
      return
    }
    if (edge.kind === 'conditional' && !terminal(source) && !terminal(target)) pattern(g,'router',[source,target])
    edge.count++
    if (terminal(source) || terminal(target)) return
    if (g.children.length && source!==target) delegation(g,source,target)
    if (edge.count>1) return
    // A real cycle needs a return path. Multiple Send calls to one node
    // may share a step and must not be interpreted as a loop.
    const parents = new Map([[target,null]])
    for (const from of parents.keys()) {
      if (from === source) {
        const path = []
        for (let id=source; id; id=parents.get(id)) path.push(id)
        pattern(g,'cycle',path)
        break
      }
      for (const e of g.edges.values()) {
        if (e.count && e.source === from && !parents.has(e.target)) parents.set(e.target,from)
      }
    }
  }
  function tool(g,name,owner,origin) {
    if (!valid(name)) return
    if (!g.tools.has(name)) {
      if (g.tools.size >= 80) return limited(g)
      g.tools.set(name,{id:'@tool:'+name,name,owners:new Map(),count:0,active:0})
    }
    const item = g.tools.get(name)
    if (origin !== 'call') item.registered = true
    if (owner) {
      if (!item.owners.has(owner)) {
        if (g.bindings >= 320) {
          limited(g)
          return item
        }
        g.bindings++
        item.owners.set(owner,{count:0})
      }
      const link = item.owners.get(owner)
      if (origin === 'call') link.count++
      if (origin === 'graph') link.executor = true
    }
    return item
  }
  function declare(g,data) {
    const nodes = list(data?.nodes), edges = list(data?.edges)
    if(nodes.length)g.declared=true
    if (data?.truncated || nodes.length > 240 || edges.length > 480) limited(g)
    for (const n of nodes.slice(0,240)) {
      const current = node(g,n?.id)
      if (!current) continue
      current.declared = true
      if (valid(n.label)) current.label = n.label
      if (valid(n.kind)) current.kind = n.kind
      if (roles.has(n.role)) current.role = n.role
      for (const name of list(n.tools).slice(0,81)) tool(g,name,n.id,'graph')
    }
    for (const e of edges.slice(0,480)) connect(g,e?.source,e?.target,e?.kind==='conditional'?'conditional':'edge')
  }
  // Old archives contain scheduler channel names instead of resolved sources.
  // Never connect siblings in arrival order, even if they finish sequentially.
  function sources(g,event) {
    // An explicitly empty array means that the scheduler could not identify
    // the sender. Legacy channels apply only to archives without this field.
    const result = new Set(list(event.sources).slice(0,240).filter(valid))
    if (Array.isArray(event.sources)) return result
    for (const t of list(event.triggers).slice(0,240)) {
      if (!valid(t)) continue
      if (t === START || t === 'start:'+event.node) result.add(START)
      else if (t.startsWith('join:')) {
        for (const id of t.split(':')[1].split('+')) if (g.nodes.has(id)) result.add(id)
      } else if (t.startsWith('branch:') && !t.startsWith('branch:to:') && t.split(':').length >= 4) {
        result.add(t.split(':')[1])
      } else if (g.nodes.has(t)) result.add(t)
    }
    if (!result.size) {
      const possible = [...g.previous].filter(id=>g.edges.has(key([id,event.node])))
      if (possible.length === 1) result.add(possible[0])
    }
    return result
  }
  function commit(g) {
    if (!g.frontier.size) return
    if (g.frontier.size > 1) pattern(g,'parallel',g.frontier)
    g.previous = g.frontier
    g.frontier = new Set()
  }
  function begin(item) {
    item.count++
    item.active++
    item.status = 'running'
  }
  function end(item,status,started,ended) {
    item.active = Math.max(0,item.active-1)
    item.status = item.active ? 'running' : status
    if (Number.isFinite(started) && Number.isFinite(ended) && ended>=started) item.lastMs = ended-started
  }
  function retrieval(update) {
    if (!valid(update?.index_version) || !Array.isArray(update.hits) ||
        !Array.isArray(update.context_ids) || update.context_ids.length>8 ||
        !['found','empty'].includes(update.status)) return null
    const ids=new Set(update.context_ids)
    if (ids.size!==update.context_ids.length) return null
    if (update.status==='empty' ? ids.size || update.hits.length : !ids.size) return null
    for (const id of ids) {
      if (!valid(id) || !update.hits.some(h=>h?.chunk_id===id)) return null
    }
    return {ids,targets:new Set()}
  }
  function decision(update) {
    if (update?.status==='answered_direct') return 'direct'
    if (update?.rag_decision==='direct' && update.status==='direct') return 'direct'
    if (update?.rag_decision==='search' && update.status==='pending') return 'search'
    if (update?.rag_decision==='clarify' && update.status==='empty') return 'empty'
    if (update?.rag_decision==='cancelled' && update.status==='cancelled') return 'cancelled'
  }
  function task(g,event) {
    const n = node(g,event.node)
    if (!n) return false
    const id = valid(event.task_id) ? event.task_id : event.node
    const status = event.interrupted ? 'waiting' : event.error ? 'failed' : event.cached ? 'reused' : 'completed'
    if (event.type === 'node_start') {
      if (Number.isInteger(event.step) && g.step !== event.step) {
        commit(g)
        g.step = event.step
      }
      if (g.tasks.has(id)) return false
      if (g.tasks.size >= 1024) return limited(g)
      const from = sources(g,event)
      if (event.step===0 && list(event.triggers).includes(START)) pattern(g,'functional',[n.id])
      for (const source of from) {
        connect(g,source,n.id,'dynamic',true)
        g.nodes.get(source)?.retrieval?.targets.add(n.id)
      }
      if (!n.active) {
        n.model = false
        n.fromModel = null
        n.retrieval = null
        n.decision = null
        n.searched = false
      }
      n.visit=++g.visits
      g.tasks.set(id,{node:n,started:event.time_ms,from})
      begin(n)
      onVisit?.(g.scope,n.id,[...from],null,'running')
    } else {
      const started = g.tasks.get(id)
      if (!started) {
        n.visit=++g.visits
        begin(n)
      }
      // @task calls inside an @entrypoint are scheduled within the same
      // step. Their parent sometimes becomes known only at task completion.
      const parents = list(event.sources).slice(0,240).filter(valid)
      for (const source of parents) if (!started?.from.has(source)) connect(g,source,n.id,'dynamic',true)
      if (parents.length && event.step===0) pattern(g,'functional',[...parents,n.id])
      g.tasks.delete(id)
      end(n,status,started?.started,event.time_ms)
      if (!started || status!=='completed' || g.children.some(child=>child.scope.at(-1)===n.id+':'+id)) {
        onVisit?.(g.scope,n.id,parents.length?parents:[...(started?.from||[])],null,status)
      }
      if (status === 'waiting') {
        pattern(g,'human-in-the-loop',[n.id])
        n.role = 'human'
      }
      if (status === 'completed' || status === 'reused') {
        // A router alone is not evidence that a model used retrieved data.
        // Match the retrieval update, the actual route and the cited IDs
        // within this invocation. Do not retain source text in the reducer.
        const update=event.update
        n.decision=decision(update)
        n.retrieval=retrieval(update)
        if (n.retrieval) n.role='retrieval'
        if (n.model && Array.isArray(update?.citations) && update.citations.length) {
          for (const id of started?.from || parents) {
            const search=g.nodes.get(id)?.retrieval
            if (search?.ids.size && update.citations.every(c=>search.ids.has(c))) {
              search.citedBy=n.id
              pattern(g,'rag',[id,n.id])
            }
          }
        }
        if (!parents.length || event.step!==0) g.frontier.add(n.id)
      }
    }
    return true
  }
  function call(g,event) {
    const isTool = event.call_kind === 'tool'
    if (!isTool && event.call_kind !== 'model') return false
    if (pending.size >= 1024) return limited(g)
    const n = node(g,event.node) || (g.tasks.size===1 ? g.tasks.values().next().value.node : null)
    if (n && (!n.role || n.role==='task')) n.role = isTool ? 'tools' : 'model'
    let item
    if (isTool) {
      item = tool(g,event.name,n?.id,'call')
      if (!item) return false
      begin(item)
      g.calls++
      onVisit?.(g.scope,n?.id,[],item.name,'running')
      pattern(g,'tool-calling',[n?.id])
    } else {
      for (const name of list(event.tools).slice(0,81)) tool(g,name,n?.id,'model')
      g.models++
    }
    if (valid(event.call_id)) pending.set(event.call_id,{g,n,item,started:event.time_ms})
    return true
  }
  function finishCall({g,n,item,started},status,time) {
    if (item) end(item,status,started,time)
    if (status !== 'completed' || !n) return
    // Require a model -> tool -> model route in this invocation. An unrelated
    // call from a sibling branch must not count as a ReAct iteration.
    if (item) {
      item.completed = true
      if (item.name==='search_knowledge') n.searched=true
      for (const id of g.previous) {
        if (g.nodes.get(id)?.model && g.edges.get(key([id,n.id]))?.count) n.fromModel = id
      }
    } else {
      for (const id of g.previous) {
        if (g.nodes.get(id)?.fromModel === n.id && g.edges.get(key([id,n.id]))?.count) pattern(g,'react',[id,n.id])
      }
      n.model = true
    }
  }
  function finish(status) {
    const state = status==='waiting' ? 'waiting' : status==='failed' ? 'failed' : 'stopped'
    for (const info of pending.values()) finishCall(info,state)
    pending.clear()
    for (const g of graphs.values()) {
      const unfinished=g.tasks.size>0
      for (const {node} of g.tasks.values()) end(node,state)
      g.tasks.clear()
      commit(g)
      if (status==='completed' && !unfinished) {
        for (const source of g.previous) {
          const edge = g.edges.get(key([source,END]))
          if (edge && !edge.count) connect(g,source,END,'edge',true)
        }
        const visited=[...g.nodes.values()].filter(n=>n.count>0)
        const traversed=[...g.edges.values()].filter(e=>e.count)
        const linear=visited.length>1 && visited.every(n=>n.count===1) &&
          !g.patterns.has('router') && !g.patterns.has('parallel') &&
          traversed.length===visited.length+1 && traversed.every(e=>e.count===1) &&
          new Set(traversed.map(e=>e.source)).size===traversed.length &&
          new Set(traversed.map(e=>e.target)).size===traversed.length
        if (linear) pattern(g,'sequential',visited.map(n=>n.id))
      }
    }
  }
  function record(event) {
    if (!event || !['runtime_graph','node_start','node_end','call_start','call_end','state','result','error','interrupt','attempt_start','checkpoint'].includes(event.type)) return false
    const current = event.persistedAttempt || event.attempt || attempt
    if (current !== attempt) {
      seq = 0
      attempt = current
    }
    if (Number.isSafeInteger(event.seq)) {
      if (event.seq <= seq) return false
      seq = event.seq
    }
    if (event.type === 'result' || event.type === 'error') {
      finish(event.type==='error'?'failed':event.data?.status || 'completed')
      return true
    }
    if (event.type === 'attempt_start') {
      finish('stopped')
      for (const g of graphs.values()) {
        g.previous.clear()
        g.seen.clear()
        g.patterns.delete('sequential')
        for (const n of g.nodes.values()) delete n.fromModel
      }
      return true
    }
    if (event.type === 'call_end') {
      const info = pending.get(event.call_id)
      if (!info) return false
      pending.delete(event.call_id)
      finishCall(info,event.error?'failed':'completed',event.time_ms)
      if (info.item) onVisit?.(info.g.scope,info.n?.id,[],info.item.name,event.error?'failed':'completed')
      return true
    }
    let scope = event.scope ?? []
    if (!Array.isArray(scope) || scope.length>32 || !scope.every(valid)) return false
    if (event.type === 'call_start' && valid(event.node) && scope.at(-1)?.startsWith(event.node+':')) {
      const taskId = scope.at(-1).slice(event.node.length+1)
      scope=scope.slice(0,-1)
      // Functional @task callbacks may carry parent task IDs in the
      // checkpoint namespace without introducing a subgraph at all.
      for (let i=scope.length; i>=0; i--) {
        const owner = graphs.get(key(scope.slice(0,i)))?.tasks.get(taskId)
        if (owner?.node.id===event.node) {scope=scope.slice(0,i);break}
      }
    }
    const g = graph(scope)
    if (!g) return false
    const id = event.type === 'call_start' ? event.call_id : event.task_id
    if (valid(id)) {
      const token = event.type+':'+id
      if (g.seen.has(token)) return false
      if (g.seen.size >= 4096) g.seen.delete(g.seen.values().next().value)
      g.seen.add(token)
    }
    switch (event.type) {
      case 'runtime_graph': declare(g,event.graph); break
      case 'node_start': case 'node_end': return !!task(g,event)
      case 'call_start': return !!call(g,event)
      case 'interrupt': pattern(g,'human-in-the-loop',[event.node]); break
      case 'checkpoint': if (event.step != null) commit(g); break
      case 'state':
        if (!g.previous.size && !g.frontier.size && !g.tasks.size) g.previous.add(START)
        commit(g)
        break
    }
    return true
  }
  function toolInfo(item) {
    // Prefer actual executors over model bindings. Do not draw a second
    // "call" edge to the model that merely advertised the same tool.
    const all = [...item.owners]
    const executors = all.filter(([,owner])=>owner.executor || owner.count)
    const owners = (executors.length ? executors : all).map(([id])=>id)
    return {id:item.id,name:item.name,owners,registered:!!item.registered,called:item.count>0,
      count:item.count,status:item.status,lastMs:item.lastMs}
  }
  // Only an adapter recognized by the project reader can establish a RAG
  // route before a model finishes. Keep provisional evidence out of the
  // accumulated patterns, including when a later iteration starts a search.
  function managedAgentic(g,binding) {
    if (!g || ![binding.decide,binding.refine].every(valid)) return
    const [decide,refine,search,answer,clarify]=
      [binding.decide,binding.refine,binding.retrieve,binding.answer,binding.clarify].map(id=>g.nodes.get(id))
    // The same graph can run multiple times in one namespace. After a new
    // decision the previous search and its citations belong to an older turn.
    const reply=binding.interactive&&(clarify?.decision||clarify?.status==='waiting')?clarify:null
    const current=[decide,refine,search,reply,answer?.decision==='direct'?answer:null]
      .filter(n=>n?.visit).sort((a,b)=>b.visit-a.visit)[0]
    if (!current) return
    const since=decide?.visit||0
    const visits=[decide,refine,search,answer,clarify].filter(n=>n?.visit>=since)
      .sort((a,b)=>a.visit-b.visit)
    const nodes=visits.map(n=>n.id)
    const searched=search?.visit>=since && search.searched
    if (searched) nodes.push('@tool:search_knowledge')
    let evidence
    if (current===reply&&current.status==='waiting') {
      evidence='waiting'
    } else if (current.active) {
      evidence=current===search?'retrieving':current===refine?'refining':'deciding'
    } else if (current===search) {
      if (!search.retrieval) return
      evidence=search.retrieval.citedBy===binding.answer?'citations':search.retrieval.ids.size?'found':'empty'
    } else {
      evidence=current.decision
      if (!evidence) return
    }
    const confirmed=decide?.model && (evidence==='direct' || (searched && evidence==='citations'))
    return {id:'agentic-rag',nodes,evidence,confidence:confirmed?'high':'medium'}
  }
  function managedRag(g,binding) {
    if (!binding || ![binding.retrieve,binding.answer,binding.clarify].every(valid)) return
    if (binding.strategy==='agentic') return managedAgentic(g,binding)
    const n=g?.nodes.get(binding.retrieve)
    if (!n?.active && !n?.retrieval) return
    const nodes=[n.id], search=n.retrieval
    let evidence='retrieving'
    if (search && !n.active) {
      const target=search.ids.size ? binding.answer : binding.clarify
      if (search.targets.has(target) || search.citedBy===target) nodes.push(target)
      evidence=search.citedBy===binding.answer ? 'citations' : search.ids.size ? 'found' : 'empty'
    }
    return {id:'rag',nodes,evidence,confidence:evidence==='citations'?'high':'medium'}
  }
  function summary(scope=[],binding) {
    const g = graphs.get(key(scope))
    const nodes = [...(g?.nodes.values() || [])].filter(n=>!terminal(n.id))
    const tools = [...(g?.tools.values() || [])].map(toolInfo)
    const patterns = [...(g?.patterns || [])].map(([id,ids])=>({
      id,confidence:id.endsWith('supervisor')?'medium':'high',nodes:[...ids,...(id==='tool-calling'?tools.filter(t=>t.called).map(t=>t.id):[])],
      ...(id==='hierarchical-supervisor'?{evidence:g.nestedCall?'calls':'bindings'}:{}),
    }))
    const rag=managedRag(g,binding)
    if (rag) {
      const previous=patterns.findIndex(p=>p.id==='rag')
      if (previous>=0) patterns.splice(previous,1)
      patterns.unshift(rag)
    }
    return {
      nodes:nodes.map(n=>n.id), visited:nodes.filter(n=>n.count).map(n=>n.id),
      edges:[...(g?.edges.values() || [])].map(e=>({...e,observed:e.count>0})),
      tools,models:g?.models||0,calls:g?.calls||0,patterns,
      scopes:[...graphs.values()].map(item=>item.scope),children:g?.children||[],
      declared:!!g?.declared,truncated:truncated || !!g?.truncated,
    }
  }

  // A fork can begin after a tool call. Use only its inherited prefix and
  // selected steps, never the tail of the original run.
  function replay(g,steps) {
    const view = {nodes:new Map(),edges:new Map(),tools:new Map(),patterns:new Map(),bindings:0,children:[]}
    for (const n of g?.nodes.values() || []) {
      if (n.declared || terminal(n.id)) view.nodes.set(n.id,{...n,count:0,active:0,status:undefined,lastMs:undefined})
    }
    for (const [id,e] of g?.edges || []) if (e.declared) view.edges.set(id,{...e,count:0})
    for (const t of g?.tools.values() || []) {
      for (const [id,owner] of t.owners) if (owner.executor) tool(view,t.name,id,'graph')
    }
    let previous = new Set([START])
    for (const step of steps) {
      const completed = new Set()
      for (const t of list(step.tasks)) {
        const n = node(view,t.node)
        if (!n) continue
        n.count++
        n.status = t.status
        n.role ||= g?.nodes.get(t.node)?.role
        const candidates = [...previous].filter(source=>g?.edges.has(key([source,n.id])))
        if (candidates.length===1) connect(view,candidates[0],n.id,'dynamic',true)
        if (t.status==='completed' || t.status==='reused') completed.add(t.node)
        for (const call of list(t.tools)) {
          const info = tool(view,call.name,t.node,'call')
          if (!info) continue
          info.count++
          info.status = call.error ? 'failed' : t.status
        }
      }
      if (completed.size) previous=completed
      if (step.kind==='end') for (const source of previous) {
        const edge = view.edges.get(key([source,END]))
        if (edge) edge.count++
      }
    }
    return view
  }
  function project(elements,scope=[],options={}) {
    const trace = graphs.get(key(scope))
    const g = Array.isArray(options.steps) ? replay(trace,options.steps) : trace
    if (!g) return elements
    const nodes = [...elements.nodes],edges = [...elements.edges]
    const ids = new Map(nodes.map((n,i)=>[n.id,i]))
    const links = new Map()
    const pair = (source,target)=>key([source,target])
    const joins = new Map()
    for (const [i,e] of edges.entries()) {
      const id = pair(e.source,e.target)
      links.set(id,links.has(id)?null:i)
      // A visual barrier represents a single LangGraph join channel. Preserve
      // both halves of the editable edge instead of bypassing the barrier.
      const parents = nodes[ids.get(e.source)]?.parents
      for (const parent of parents || []) joins.set(pair(parent,e.target),e.source)
    }
    for (const n of g.nodes.values()) {
      const i = ids.get(n.id)
      const current = nodes[i]
      const role = current?.role && current.role!=='task' ? current.role : n.role || current?.role
      const value = current || {id:n.id,label:n.id===START?'START':n.id===END?'END':n.label||n.id,
        kind:terminal(n.id)?'terminal':n.kind||'runtime'}
      const runtime = {added:current?.runtime?.added ?? !current,observed:n.count>0,
        count:n.count,status:n.status,lastMs:n.lastMs,declared:!!n.declared}
      if (i===undefined) ids.set(n.id,nodes.length)
      nodes[i??nodes.length] = {...value,role,runtime}
    }
    function addEdge(source,target,kind,count,relation) {
      const id = pair(source,target)
      const i = links.get(id)
      // Shared endpoints cannot tell us which route label was taken.
      if (i===null) return
      const current = edges[i]
      const runtime = {added:current?.runtime?.added ?? !current,observed:count>0,count}
      if (current) edges[i] = {...current,runtime}
      else {
        links.set(id,edges.length)
        edges.push({source,target,kind,relation,runtime})
      }
    }
    for (const e of g.edges.values()) {
      const barrier = joins.get(pair(e.source,e.target))
      if (barrier) {
        addEdge(e.source,barrier,'join',e.count)
        addEdge(barrier,e.target,'join',e.count)
      } else addEdge(e.source,e.target,e.kind,e.count)
    }
    if (options.tools!==false) for (const t of g.tools.values()) {
      const info = toolInfo(t)
      while (ids.has(info.id) && nodes[ids.get(info.id)].runtime?.tool?.name!==info.name) info.id='@'+info.id
      if (!ids.has(info.id)) {
        ids.set(info.id,nodes.length)
        nodes.push({id:info.id,label:info.name,kind:'tool',role:'tools',
          runtime:{added:true,observed:info.called,count:info.count,status:info.status,lastMs:info.lastMs,tool:info}})
      }
      for (const owner of info.owners) {
        if (!ids.has(owner)) continue
        const {count} = t.owners.get(owner)
        addEdge(owner,info.id,'tool',count,count?'Вызов инструмента':'Инструмент доступен')
      }
    }
    return {nodes,edges}
  }
  return {record,project,summary,finish}
}
