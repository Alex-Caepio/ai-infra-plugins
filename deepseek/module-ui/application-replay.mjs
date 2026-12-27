// The Harness serializes this factory into its client bundle. Keep it self-contained.
export function createApplicationReplay() {
  const traces = new Map()
  const key = scope => JSON.stringify(scope || [])
  // Count starts over the whole run, independently of the visible event window.
  const counts = {nodes:0, model:0, tool:0}
  const pendingTools = new Map()
  let latestTool, model
  let attempt = 1
  const callName = event => event.call_kind === 'model' && event.name === 'SelectedDeepSeek' && model ? model : event.name

  function trace(scope) {
    const id = key(scope)
    if (!traces.has(id)) traces.set(id, {scope, steps:[], pending:new Map()})
    return traces.get(id)
  }

  // State is the values stream after reducers. Parallel writes and partial results
  // from a failed attempt must never be merged by the browser.
  function append(t, kind, value, fallback) {
    const previous = t.steps.at(-1)
    const tasks = [...t.pending.values()].map(task => ({...task, status:task.status || fallback}))
    t.pending.clear()
    const point = ['end','pending'].includes(kind) ? previous : t.snapshot
    t.steps.push({kind, attempt, tasks, before:previous?.value, value,
      checkpoint:point?.checkpoint, next:point?.next, forkFrom:t.snapshot?.forkFrom})
    t.snapshot = null
  }
  function flush(status) {
    pendingTools.clear()
    for (const t of traces.values()) {
      if (t.pending.size) append(t, 'pending', t.steps.at(-1)?.value, status)
    }
  }
  function record(event) {
    const {type, node, task_id:id} = event
    const scope = event.scope || []
    if (type === 'attempt_start') {
      flush('stopped')
      attempt = event.persistedAttempt || event.attempt || attempt
      for (const t of traces.values()) t.resuming = t.steps.length > 0
    } else if (type === 'run_start') {
      model = event.model
    } else if (type === 'checkpoint' && event.checkpoint_id && event.step !== -1) {
      const t = trace(scope)
      const point = {checkpoint:event.checkpoint_id, next:event.next || []}
      // Streaming checkpoints follow the reduced values. Explicit snapshots
      // (start of an attempt or a fork) announce the checkpoint first.
      if (event.step == null) t.snapshot = {...point, forkFrom:event.fork_checkpoint}
      else if (t.steps.length) {
        // A no-op node may advance the scheduler without a values event.
        if (t.pending.size) append(t, 'nodes', t.steps.at(-1).value, 'completed')
        const step = t.steps.at(-1)
        Object.assign(step, point)
        if (event.fork_checkpoint && step.kind === 'start') {
          step.kind = 'fork'
          step.forkFrom = event.fork_checkpoint
        }
      }
    } else if (type === 'node_start' || type === 'node_end') {
      const t = trace(scope)
      if (!t.steps.length) append(t, 'start', undefined)
      const task = t.pending.get(id) || {id, node, calls:[], tools:[]}
      if (Array.isArray(event.sources)) task.sources=event.sources
      if (type === 'node_start' && !t.pending.has(id)) counts.nodes++
      if (type === 'node_end') {
        if (event.cached && t.pending.has(id) && !task.status) counts.nodes--
        task.status = event.error ? 'failed' : event.interrupted ? 'waiting' : event.cached ? 'reused' : 'completed'
      }
      t.pending.set(id, task)
      return task
    } else if (type === 'call_start') {
      if (event.call_kind === 'model') counts.model++
      if (event.call_kind === 'tool') {
        counts.tool++
        latestTool = {name:event.name, args:event.args, node}
        if (event.call_id) pendingTools.set(event.call_id, latestTool)
      }
      // Model/tool callbacks can include the task itself in the namespace.
      const last = scope.at(-1)
      if (node && last?.startsWith(node + ':')) {
        const id=last.slice(node.length+1)
        // Functional tasks can share their parent's State scope while
        // callbacks include multiple nested task IDs.
        let task
        for(let i=scope.length-1;i>=0;i--){
          const owner=traces.get(key(scope.slice(0,i)))?.pending.get(id)
          if(owner?.node===node){task=owner;break}
        }
        if (task) {
          task.calls.push(callName(event))
          if (event.call_kind === 'tool') task.tools.push(latestTool)
        }
      }
    } else if (type === 'call_end' && pendingTools.has(event.call_id)) {
      const tool = pendingTools.get(event.call_id)
      pendingTools.delete(event.call_id)
      tool.error = event.error
      // The exact output is already in State/the archive. Keep a bounded preview.
      const value = event.output?.type === 'tool' ? event.output.content : event.output
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      if (text !== undefined) tool.result = text.length > 240 ? text.slice(0,239) + '…' : text
    } else if (type === 'state') {
      const t = trace(scope)
      const previous = t.steps.at(-1)
      const kind = !previous ? (t.snapshot?.forkFrom ? 'fork' : 'start') : t.pending.size ? 'nodes' : t.resuming ? 'resume' : 'state'
      t.resuming = false
      if (kind === 'state' && JSON.stringify(previous.value) === JSON.stringify(event.state)) {
        if (t.snapshot) Object.assign(previous, t.snapshot)
        t.snapshot = null
        return
      }
      append(t, kind, event.state, 'completed')
    } else if (type === 'result') {
      finish(event.data?.status || 'completed')
    } else if (type === 'error') flush('failed')
  }
  function finish(status) {
    flush(status === 'waiting' ? 'waiting' : status === 'failed' ? 'failed' : 'stopped')
    if (status !== 'completed') return
    for (const t of traces.values()) {
      if (t.steps.length && t.steps.at(-1).kind !== 'end') append(t, 'end', t.steps.at(-1).value)
    }
  }

  function equal(a,b) {
    if (a===b) return true
    if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false
    const keys=Object.keys(a)
    return keys.length===Object.keys(b).length && keys.every(k=>Object.hasOwn(b,k)&&equal(a[k],b[k]))
  }
  function changes({before, value}) {
    const fields = state => state === undefined ? {} :
      state && typeof state === 'object' && !Array.isArray(state) ? state : {State:state}
    const a = fields(before), b = fields(value)
    return [...new Set([...Object.keys(a),...Object.keys(b)])]
      .filter(name => !Object.hasOwn(a,name)||!Object.hasOwn(b,name)||!equal(a[name],b[name]))
      .map(name => ({name, before:Object.hasOwn(a,name) ? a[name] : undefined, after:Object.hasOwn(b,name) ? b[name] : undefined}))
  }

  // Keep the shared prefix in its original thread. A retry or an interrupt
  // may refer to the same checkpoint as the last completed superstep.
  function history(scope) {
    const steps = traces.get(key(scope))?.steps || []
    const first = steps[0]
    if (!first?.forkFrom || !api.parent) return steps
    const parent = api.parent.history(scope)
    const index = parent.findIndex(s => s.checkpoint === first.forkFrom && !s.origin)
    if (index < 0) return steps
    const prefix = parent.slice(0,index+1).map(s => s.origin ? s : {...s,origin:api.parent})
    return [...prefix,{...first,before:parent[index].value},...steps.slice(1)]
  }

  // Index visits once per playback. Store only the nodes and edges that changed
  // at each step, even for long loops. Edge numbers refer to the displayed SVG.
  function track(scope, {nodes, edges}) {
    const steps = history(scope)
    const incoming = new Map(), joins = new Map(), fired = new Map()
    const nodeVisits = new Map(), edgeVisits = new Map(), ids = new Map()
    const add = (map, id, item) => {
      if (!map.has(id)) map.set(id, [])
      map.get(id).push(item)
    }
    const tools = new Map()
    nodes.forEach(n => {
      if (n.parents) joins.set(n.id, n.parents)
      if (n.runtime?.tool) tools.set(n.runtime.tool.name,n.id)
    })
    edges.forEach((edge, i) => add(incoming, edge.target, i))
    let previous = new Set()
    const completed = new Map()
    for (const [index, step] of steps.entries()) {
      const group = new Map()
      for (const task of step.tasks) add(group, task.node, task)
      if (step.kind === 'start') group.set('__start__', [])
      if (step.kind === 'end') group.set('__end__', [])
      const visit = (node, tasks) => {
        if (!ids.has(node)) ids.set(node, new Set())
        const calls = ids.get(node)
        for (const task of tasks) calls.add(task.id)
        const state = tasks.find(t => !['completed','reused'].includes(t.status))?.status || tasks.at(-1)?.status || 'completed'
        add(nodeVisits, node, {index, state, count:calls.size || (nodeVisits.get(node)?.length || 0) + 1})
      }
      const committed = step.kind !== 'pending' && step.tasks.every(t => ['completed','reused'].includes(t.status))
      for (const task of step.tasks) for (const call of task.tools) {
        const tool=tools.get(call.name)
        if(!tool)continue
        const count=(nodeVisits.get(tool)?.at(-1)?.count||0)+1
        add(nodeVisits,tool,{index,state:call.error?'failed':'completed',count})
        for(const i of incoming.get(tool)||[])if(edges[i].kind==='tool'&&edges[i].source===task.node)add(edgeVisits,i,{index})
      }
      for (const [target, tasks] of group) {
        visit(target, tasks)
        // A restarted scheduler has no in-memory predecessors. Its first
        // tasks can still be connected to an unambiguous checkpoint prefix.
        const afterRestore=['resume','fork'].includes(steps[index-1]?.kind)
        const known=tasks.length && tasks.every(t=>Array.isArray(t.sources)&&(!afterRestore||t.sources.length))
        const sources=known?new Set(tasks.flatMap(t=>t.sources)):previous
        const candidates = (incoming.get(target) || []).filter(i => {
          const {source} = edges[i]
          const parents = joins.get(source)
          if (!parents) return sources.has(source)
          return parents.every(id => (completed.get(id) ?? -1) > (fired.get(source) ?? -1))
        })
        for (const i of candidates) {
          const edge = edges[i]
          // Multiple routes may share a destination. A scheduled target alone
          // doesn't identify which conditional route fired.
          if (known ? candidates.some(j=>j!==i&&edges[j].source===edge.source)
                   : candidates.length > 1 && candidates.some(j => edges[j].kind !== 'edge')) continue
          add(edgeVisits, i, {index})
          if (joins.has(edge.source)) {
            visit(edge.source, [])
            for (const j of incoming.get(edge.source) || []) add(edgeVisits, j, {index})
            if (committed) fired.set(edge.source, index)
          }
        }
      }
      if (committed && group.size) {
        previous = new Set(group.keys())
        for (const node of previous) completed.set(node, index)
      }
    }
    function at(visits, index) {
      if (!visits) return
      let l=0, r=visits.length
      while (l < r) {
        const mid=Math.floor((l+r)/2)
        if (visits[mid].index <= index) l=mid+1
        else r=mid
      }
      return visits[l-1]
    }
    return {steps, nodeVisits, edgeVisits, at}
  }
  // Match recorded visits, not absolute step numbers. A fork inserts its own
  // snapshot and retries may add pending steps to just one side.
  function compare(scope,elements) {
    const left=api.parent.track(scope,elements), right=track(scope,elements)
    const split=right.steps.findIndex(s=>s.kind==='fork'&&!s.origin)
    const anchor=(steps,index)=>{
      while(index>=0 && ['fork','resume','state'].includes(steps[index].kind))index--
      return index
    }
    const splitIndex=anchor(right.steps,split-1)
    const splitNodes=new Set(), deltas=new Map()
    const visible=s=>s && s.value!==undefined && s.value!=='[event size limit]' && s.kind!=='pending'
    const changed=(a,b)=>visible(a)&&visible(b)&&!equal(a.value,b.value)
    const manual=split>0&&changed(left.steps[split-1],right.steps[split])
    const pair=(a,b)=>({left:a,right:b})
    const fork=split>0 ? pair(split-1,split) : null
    const end=pair(left.steps.length-1,right.steps.length-1)
    const completed=(side,id)=> (side.nodeVisits.get(id)||[]).filter(v=>{
      const step=side.steps[v.index]
      return step.kind==='nodes'&&step.tasks.every(t=>['completed','reused'].includes(t.status))
    })
    // A reduced parallel State belongs to the whole group. Never present it
    // as one task's write or attribute a change to an unrecorded checkpoint.
    for (const [id,visits] of right.nodeVisits) {
      if(id.startsWith('join:'))continue
      if(visits.some(v=>v.index===splitIndex))splitNodes.add(id)
      if(id==='__end__')continue
      const original=completed(left,id),branch=completed(right,id)
      for (let i=0;i<Math.min(original.length,branch.length);i++) {
        const x=original[i].index,y=branch[i].index
        if(y<split)continue
        const a=left.steps[x],b=right.steps[y]
        if(!changed(a,b))continue
        deltas.set(id,{...pair(x,y),group:a.tasks.length>1||b.tasks.length>1})
        break
      }
    }
    if(!deltas.size && left.steps.at(-1)?.kind==='end' && right.steps.at(-1)?.kind==='end' &&
       changed(left.steps.at(-1),right.steps.at(-1)))deltas.set('__end__',end)
    // A private route moves only its own cursor. Repeated clicks cycle
    // through visits without leaving the comparison or resetting its peer.
    function selectVisit(collection,id,current,repeat) {
      const a=left[collection].get(id), b=right[collection].get(id)
      if(!a&&!b)return
      if(collection==='nodeVisits'&&(!repeat||Math.max(a?.length||0,b?.length||0)===1)){
        const delta=deltas.get(id)
        if(delta)return pair(delta.left,delta.right)
        if(splitNodes.has(id)&&fork)return fork
      }
      const pick=(visits,index)=>{
        if(!visits)return index
        const pos=visits.findIndex(v=>v.index===index)
        if(pos<0)return visits[0].index
        return visits[repeat ? (pos+1)%visits.length : pos].index
      }
      return pair(pick(a,current.left),pick(b,current.right))
    }
    return {...right,comparison:left,splitNodes,manual,deltas,fork,end,anchor,selectVisit}
  }
  const api = {record, finish, track, compare, changes, history, counts, callName, get latestTool(){return latestTool},
    has:scope => !!traces.get(key(scope))?.steps.length}
  return api
}
