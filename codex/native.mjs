import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createAppServer } from './app-server.mjs'
import { apply as registerReviewTools } from '../deepseek/graph-ui/review-native-tools.mjs'
import { apply as registerTaskTools } from '../deepseek/graph-ui/review-task-tools.mjs'
import { reviewerPreset,peerPreset,fixerPreset } from '../deepseek/graph-ui/review-native.mjs'
import { reviewTaskPreset } from '../deepseek/graph-ui/review-task.mjs'

const textOf = blocks => blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')

// Register the shared review tools directly. Preset paths are descriptive
// metadata and are never evaluated as imports or commands.
function assignment(ctx, preset) {
  if (!preset) throw new Error('Unknown Graph Map assignment.')
  const task = preset.id === reviewTaskPreset
  const config = suffix => preset.plugins.find(plugin=>plugin.id === (task?'review-task-':'review-') + suffix)?.config
  const allowed = config('registry').allow
  const tools = new Map()
  const registry = {get:key=>ctx.get(key),tools:{register(tool){
    if (allowed.includes(tool.name)) tools.set(tool.name,tool)
  }}}
  if (task) registerTaskTools(registry)
  else registerReviewTools(registry,config('tools'))
  return {tools,instructions:config('persona').prefix}
}

export function installNative(ctx,{root,events,emit,...options}) {
  root = realpathSync(root)
  const server = createAppServer({root,...options})
  const lifetime = new AbortController()
  const presets = new Map(), chats = new Map(), pending = new Set()
  const control = (...signals) => AbortSignal.any([lifetime.signal,...signals.filter(Boolean)])
  const agent = id => {
    const session = events.session(id)
    if (session) return {id,status:session.status,model:{current:()=>chats.get(id)?.selection},
      session:{id,header:{cwd:root,agentPreset:session.agentPreset}}}
  }
  ctx.provide('agents',{get:agent})
  ctx.provide('agentPresets',{async register(preset){
    presets.set(preset.id,preset)
    return () => presets.delete(preset.id)
  }})
  ctx.provide('agentDefaultModel',{currentSelection:()=>({provider:'codex',model:'default'})})
  ctx.provide('codexReview',{
    async requirements(task,signal) {
      const source=events.sessionQuery.reviewTurn(task.session_id,task.turn_seq)
      if (!source) return
      const chat=chats.get(task.session_id)
      const local=chat?.messages.find(item=>item.role==='user' && source.matches(item.text))
      if (local) return local.text.trim()
      const {turns}=await server.read(source.threadId,{turnId:source.turnId,signal:control(signal)})
      for (const item of turns[0]?.items??[]) {
        if (item.type!=='userMessage') continue
        const prompt=textOf(item.content)
        if (source.matches(prompt)) return prompt.trim()
      }
    },
  })
  ctx.provide('llm',{async prepareCall(_config,signal){
    return {config:{},async *stream({system,messages,signal:requestSignal}) {
      const active = control(signal,requestSignal)
      const thread = await server.start({instructions:system,signal:active})
      try {
        const prompt = messages.map(message=>textOf(message.content)).join('\n')
        const {text} = await server.run(thread.id,{prompt,signal:active,tools:new Map()})
        yield {type:'block-end',index:0,block:{type:'text',text}}
        yield {type:'finish',reason:{kind:'stop'}}
      } finally { server.release(thread.id) }
    }}
  }})

  async function open({id,cwd,agentPreset,parentSessionId,title,isolated=false,signal=lifetime.signal}) {
    if (realpathSync(cwd) !== root) throw new Error('This assignment belongs to a different project.')
    const {tools,instructions} = agentPreset ? assignment(ctx,presets.get(agentPreset))
      : {tools:new Map(),instructions:'Answer the Graph Map question using the provided evidence. You have read-only access.'}
    // Pin reviewer children to the resolved model of this particular cycle.
    const parentSelection=chats.get(parentSessionId)?.selection
    const thread = await server.start({isolated,instructions,tools:[...tools.values()],signal,model:parentSelection?.model})
    if (parentSelection && (parentSelection.model!==thread.selection?.model || parentSelection.provider!==thread.selection?.provider)) {
      server.release(thread.id)
      throw new Error('Codex did not select the assigned review model.')
    }
    const sessionId = id ?? thread.id
    events.ensureSession(sessionId,{agentPreset,parentSessionId,title,threadId:thread.id})
    const entry = {sessionId,threadId:thread.id,selection:thread.selection,agentPreset,tools,messages:[],status:'idle'}
    if (!isolated) chats.set(sessionId,entry)
    return entry
  }

  async function turn(entry,prompt,signal) {
    const {sessionId,threadId,tools} = entry
    const base = {cwd:root,session_id:sessionId,turn_id:randomUUID()}
    let remoteTurnId
    const record = (hook_event_name,extra) => events.record({...base,hook_event_name,...extra},emit)
    entry.status = 'running'
    entry.error = undefined
    entry.messages.push({role:'user',text:prompt})
    async function invoke(tool,args,callId) {
      const call = {tool_name:tool.name,tool_use_id:callId}
      await record('PreToolUse',call)
      let exit_code = 1
      try {
        const output = await tool.execute(args,{agent:{id:sessionId},signal,callId})
        exit_code = 0
        return output
      } finally { await record('PostToolUse',{...call,tool_response:{exit_code}}) }
    }
    try {
      // The review manager runs the complete independent review on pre-step.
      // Only after that stage may the summary thread request its report.
      await record('UserPromptSubmit',{prompt})
      signal.throwIfAborted()
      await record('PreModelRequest',{model:'codex'})
      const {text,usage} = await server.run(threadId,{prompt,signal,tools,invoke,onStarted:id=>{remoteTurnId=id}})
      signal.throwIfAborted()
      await record('PostModelRequest',{status:'completed',model:'codex',
        token_usage:{input_tokens:usage?.inputTokens,output_tokens:usage?.outputTokens}})
      if (text) entry.messages.push({role:'assistant',text})
      entry.status = 'completed'
      return {stopReason:'completed'}
    } catch (error) {
      entry.status = signal.aborted ? 'aborted' : 'error'
      entry.error = String(error.message ?? error).slice(0,500)
      throw error
    } finally {
      if (entry.agentPreset === reviewTaskPreset) server.release(threadId)
      await record(signal.aborted?'Interrupt':'Stop',{status:entry.status,remoteTurnId})
    }
  }
  function track(work) {
    pending.add(work)
    const settled = () => pending.delete(work)
    void work.then(settled,settled)
    return work
  }
  function enqueue(entry,prompt,signal) {
    signal.throwIfAborted()
    if (entry.status === 'running') throw new Error('A Codex turn is already running.')
    track(turn(entry,prompt,signal)).catch(error=>ctx.logger?.warn?.('Graph Map Codex turn:',error.message))
    return {sessionId:entry.sessionId}
  }
  ctx.provide('sessionController',{
    async create({sessionId,cwd,agentPreset}) {
      if (agentPreset !== reviewTaskPreset) throw new Error('Expected a Graph Map review task.')
      await open({id:sessionId,cwd,agentPreset})
      return {sessionId}
    },
    async rename({sessionId,title}) {
      const entry = chats.get(sessionId)
      events.ensureSession(sessionId,{title})
      await server.rename(entry.threadId,title)
    },
    async prompt({sessionId,content},signal) {
      return enqueue(chats.get(sessionId),textOf(content),control(signal))
    },
  })
  ctx.provide('subagents',{async startActivation({parent,childId,label,name,cwd,prompt,signal,agentPreset}) {
    const cancel = new AbortController()
    const active = control(signal,cancel.signal)
    const entry = await open({id:childId,cwd,agentPreset,parentSessionId:parent.id,title:label,isolated:true,signal:active})
    const event = {id:childId,parentSessionId:parent.id,runId:randomUUID(),local:true,provider:'codex',name,label}
    try { await emit('subagent/start',event) }
    catch (error) { server.release(entry.threadId);throw error }
    const result = track(turn(entry,textOf(prompt),active).finally(async()=>{
      server.release(entry.threadId)
      await emit('subagent/end',{...event,stopReason:entry.status})
    }))
    return {result,async dispose(){cancel.abort();await result.catch(()=>{})}}
  }})

  async function ask({sessionId,prompt}) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Enter a Graph Map question.')
    // Imported threads belong to the IDE. Never submit to them or resume
    // them implicitly. Only continue a conversation created by this host.
    let entry = chats.get(sessionId)
    if (!entry || entry.agentPreset || entry.imported) {
      entry = await open({cwd:root,title:'Graph Map'})
    }
    return enqueue(entry,prompt,lifetime.signal)
  }
  function chat(sessionId) {
    const entry = chats.get(sessionId) ?? events.session(sessionId)
    const ephemeral = [reviewerPreset,peerPreset,fixerPreset].includes(entry?.agentPreset)
    return {messages:entry?.messages ?? [],status:entry?.status ?? 'idle',threadId:entry?.threadId,ephemeral,error:entry?.error}
  }
  async function importThread(threadId) {
    const thread = await server.read(threadId)
    // Review cycles reserve a host ID before Codex assigns their thread ID.
    // Reopening that thread must keep its original timeline and graph links.
    const sessionId = events.sessions().find(row=>row.threadId === thread.id)?.id ?? thread.id
    events.ensureSession(sessionId,{threadId})
    await events.importThread({...thread,id:sessionId})
    if (!chats.has(sessionId) || chats.get(sessionId).imported) {
      const messages = []
      for (const turn of thread.turns) for (const item of turn.items ?? []) {
        if (item.type === 'userMessage') messages.push({role:'user',text:textOf(item.content)})
        if (item.type === 'agentMessage') messages.push({role:'assistant',text:item.text})
      }
      chats.set(sessionId,{threadId,messages,status:events.session(sessionId)?.status,imported:true})
    }
    return {sessionId}
  }
  async function close() {
    lifetime.abort()
    await server.close()
    await Promise.allSettled([...pending])
    chats.clear()
  }
  return {ask,chat,importThread,close}
}
