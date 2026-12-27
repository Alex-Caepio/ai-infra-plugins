// One ordered route per application run. Keep the existing per-scope State
// histories intact. The UI can lag behind the runner without projecting future
// tool calls or green edges into the selected frame.
export function createApplicationFollow(createArchitecture) {
  const events=[], frames=[]
  // Keep references to the existing per-scope snapshots, never payloads in
  // the architecture log. Many frames can point at one reduced State.
  const snapshots=[], latest=new Map(), lastChange=new Map()
  const key=scope=>JSON.stringify(scope||[])
  let projection, cursor=0, lastTool, pendingState, awaitingBarrier=false
  function visit(scope,node,sources,tool,status) {
    const frame={scope,node,sources,tool,status,offset:events.length+1}
    frames.push(frame)
    snapshots.push((node==='__end__'?lastChange:latest).get(key(scope)))
    awaitingBarrier=node==='__start__'
    if(tool)lastTool=frame
  }
  const runtime=createArchitecture(visit)
  // Preserve only bounded Builder references for route-local RAG detection.
  // In particular, do not replay arbitrary updates, answers or file names.
  function ragUpdate(update){
    const id=value=>typeof value==='string'&&/^c[1-9]\d{0,3}$/.test(value)
    const ids=value=>Array.isArray(value)&&value.length<=8&&value.every(id)
    if(update?.status==='answered_direct')return {status:'answered_direct'}
    if(update?.status==='cancelled'&&update.rag_decision==='cancelled')return {status:'cancelled',rag_decision:'cancelled'}
    if(['direct','search','clarify'].includes(update?.rag_decision)&&
       ['direct','pending','empty'].includes(update.status)&&!update.index_version)
      return {rag_decision:update.rag_decision,status:update.status}
    if(typeof update?.index_version==='string'&&update.index_version&&
       ['found','empty'].includes(update.status)&&ids(update.context_ids)&&
       Array.isArray(update.hits)&&update.hits.length<=8&&update.hits.every(h=>id(h?.chunk_id))){
      return {index_version:'pinned',status:update.status,context_ids:update.context_ids.slice(),
        hits:update.hits.map(({chunk_id})=>({chunk_id}))}
    }
    if(ids(update?.citations)&&update.citations.length)return {citations:update.citations.slice()}
  }
  function record(event) {
    pendingState=undefined
    if(!runtime.record(event))return false
    const {type,scope,node,seq,step,time_ms,task_id,call_kind,call_id,name,tools,
      triggers,sources,interrupted,cached,attempt,persistedAttempt}=event
    // State is only a barrier to the architecture reducer. Never copy a
    // prompt, result body, callback payload, traceback or checkpoint value.
    const row={type,scope,seq,persistedAttempt}
    if(type==='runtime_graph'){
      row.graph=event.graph
      if(!scope?.length&&!frames.length&&row.graph?.nodes?.some(n=>n.id==='__start__'))
        visit([],'__start__',[],null,'completed')
    }else if(type==='node_start'||type==='node_end'){
      Object.assign(row,{node,task_id,step,triggers,sources,time_ms,cached,interrupted,error:!!event.error})
      if(type==='node_end'){
        const last=frames.at(-1)
        const update=ragUpdate(event.update)
        // A managed search ends with a tool frame. Attach the reduced hits
        // there, never to the earlier frame that started the tool.
        if(last&&last.node===node&&key(last.scope)===key(scope)&&
           (!last.tool||last.tool==='search_knowledge'&&last.status==='completed'&&update?.context_ids))
          awaitingBarrier=true
        if(update)row.update=update
      }
    }else if(type==='call_start'||type==='call_end'){
      Object.assign(row,{node,call_id,call_kind,name,time_ms,tools,error:!!event.error})
      // Bindings are often known a moment after the model node starts.
      const last=frames.at(-1)
      if(type==='call_start'&&call_kind==='model'&&last&&!last.tool&&last.node===node&&
        last.status==='running'&&last.scope.every((s,i)=>s===scope?.[i])&&
        (scope?.length||0)<=last.scope.length+1)last.offset=events.length+1
    }else if(type==='result'||type==='error'){
      const status=type==='error'?'failed':event.data?.status||'completed'
      row.data={status}
      if(status==='completed')visit([],'__end__',[],null,status)
      else if(frames.length){
        const last=frames.at(-1)
        if(last.status===status)last.offset=events.length+1
        else visit(last.scope,last.node,last.sources,last.tool,status)
      }
    }else if(type==='checkpoint')row.step=step
    else if(type==='attempt_start'){
      row.attempt=attempt
      lastTool=undefined
      awaitingBarrier=false
      latest.clear()
      lastChange.clear()
    }else if(type==='state')pendingState=row
    else if(type==='interrupt')row.node=node
    events.push(row)
    return true
  }
  // Called immediately after an accepted State event, with the same object
  // shown by the trace. Do not patch earlier siblings with a later join.
  function captureState(snapshot){
    if(!pendingState)return
    const scope=key(pendingState.scope)
    pendingState=undefined
    latest.set(scope,snapshot)
    // The runner may emit an unchanged final snapshot after finish.
    if(snapshot.changed.length||!lastChange.has(scope))lastChange.set(scope,snapshot)
    const last=frames.at(-1)
    if(awaitingBarrier&&last&&key(last.scope)===scope){
      snapshots[frames.length-1]=snapshot
      last.offset=events.length
      awaitingBarrier=false
    }
  }
  function view(index,live=false) {
    const frame=frames[index]
    // At the head, also project late tool bindings and node completions
    // that did not create another frame. The projection freezes on pause.
    const head=live&&index===frames.length-1
    const end=head?events.length:frame?.offset||0
    if(!projection||end<cursor){
      projection=createArchitecture()
      cursor=0
    }
    while(cursor<end)projection.record(events[cursor++])
    const state=head&&frame?.node!=='__end__'?latest.get(key(frame?.scope)):snapshots[index]
    return {frame,runtime:projection,offset:end,lastTool:head?lastTool:undefined,state}
  }
  // Match only the scheduler's actual predecessors, including both sides
  // of a visual join. Consecutive parallel callbacks are not an edge.
  function route(frame,{nodes,edges}) {
    const active=new Set(), origins=new Set(), links=new Set()
    if(frame){
      const target=frame.tool?nodes.find(n=>n.runtime?.tool?.name===frame.tool)?.id:frame.node
      const from=new Set(frame.tool?[frame.node]:frame.sources)
      if(target)active.add(target)
      const joins=new Set(nodes.filter(n=>n.parents?.some(p=>from.has(p))).map(n=>n.id))
      for(const edge of edges){
        if(!edge.runtime?.observed)continue
        if(edge.target===target&&(from.has(edge.source)||joins.has(edge.source)||target==='__end__')){
          links.add(edge)
          origins.add(edge.source)
        }
      }
      for(const edge of edges)if(joins.has(edge.target)&&origins.has(edge.target)&&
          from.has(edge.source)&&edge.runtime?.observed)links.add(edge)
    }
    return {active,origins,links}
  }
  function release(){projection=null;cursor=0}
  return {runtime,record,captureState,view,route,release,get length(){return frames.length},get offset(){return events.length}}
}
