import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export const reviewTaskPreset='graph-map-review-task'
const errorText=error=>String(error?.message??error).slice(0,500)

// Own a fresh, ordinary native Session. The review runs at its first admitted
// turn, independent of whether the model elects to call the report-only tool.
// There is no inherited coding transcript and no writable tool in the root.
export function createReviewTaskManager(ctx) {
  const active=new Map(),finished=new Map(),handles=new Set(),lifetime=new AbortController()
  let registration
  ctx.provide?.('aiInfraReviewTaskBroker',{report(id){
    const job=active.get(id),result=job?.result??finished.get(id)
    if(!result)throw new Error('No active assigned Code Review. Open the saved linked report in Graph Map.')
    const codex=ctx.get?.('codexReview')
    if(!codex)return result
    return codex.report(result,result.reportId?job?.chatReport?.(result.reportId):undefined)
  }})
  function register() {
    if(!registration){
      const presets=ctx.get?.('agentPresets')
      if(!presets)throw new Error('Native Harness agent presets are unavailable.')
      registration=presets.register({id:reviewTaskPreset,name:'Graph Map Code Review Task',description:'Dedicated fresh Code Review conversation',plugins:[
        {id:'review-task-persona',name:'@deepseek-ai/dsh-persona',config:{prefix:'You summarize the completed independent Graph Map Code Review. Use graph_review_task_report to obtain the authoritative outcome; do not make unsupported claims.',complete:true,includeRuntimeContext:false}},
        {id:'review-task-registry',name:'@deepseek-ai/dsh-tool-registry-native',config:{allow:['graph_review_task_report']}},
        {id:'review-task-tools',name:join(import.meta.dirname,'review-task-tools.mjs')},
      ]})
    }
    return registration
  }
  if(ctx.get?.('agentPresets'))void register().catch(error=>ctx.logger?.warn?.('Graph Map review task preset:',errorText(error)))
  function remember(id,result){finished.set(id,result);while(finished.size>16)finished.delete(finished.keys().next().value)}
  function update(job,patch){Object.assign(job.record,patch);job.update(patch)}
  function settle(job,result){if(job.result)return;job.result=result;job.complete(result)}
  const offEvents=ctx.on?.('session/event',(session,event)=>{
    const job=active.get(session.id)
    if(!job)return
    if(event.type==='turn/start'&&job.record.turnSeq==null)update(job,{turnSeq:event.seq,turnNumber:event.data.turn})
    if(event.type==='turn/end'){
      if(!job.result){const status=event.data?.reason?.kind==='aborted'?'aborted':'error';update(job,{status,error:'The review task ended before its review could run.',endedAt:Date.now()});settle(job,{status,error:job.record.error,reviewId:job.record.reviewId})}
      remember(session.id,job.result);active.delete(session.id)
      if(job.handle)void job.handle.agent.whenIdle().then(()=>job.handle.dispose()).catch(()=>{}).finally(()=>handles.delete(job.handle))
    }
  },{global:true})
  const offStep=ctx.on?.('agent/pre-step',async({agent,turn,signal},next)=>{
    const decision=await next(),job=active.get(agent.id)
    if(!job||job.work||job.result||decision.kind!=='enter'||job.record.turnNumber!==turn)return decision
    const control=AbortSignal.any([signal,lifetime.signal,job.executionSignal].filter(Boolean))
    job.work=(async()=>{
      try {
        control.throwIfAborted();update(job,{status:'running',startedAt:Date.now()})
        const result=await job.execute({sessionId:agent.id,turnSeq:job.record.turnSeq,turnNumber:turn,signal:control})
        update(job,{status:result.status,summary:result,error:result.error,endedAt:Date.now()})
        settle(job,{...result,reviewId:job.record.reviewId,sourceSessionId:job.record.sourceSessionId,reviewSessionId:agent.id})
      }catch(error){const status=control.aborted?'aborted':'error',result={status,error:errorText(error),reviewId:job.record.reviewId};update(job,{status,error:result.error,endedAt:Date.now()});settle(job,result)}
    })()
    await job.work
    return decision
  },{global:true})
  async function schedule({project,record,requirements,signal,executionSignal,execute,update:save,chatReport}) {
    const control=AbortSignal.any([signal,lifetime.signal]);control.throwIfAborted();await register();control.throwIfAborted()
    const controller=ctx.get?.('sessionController'),agents=ctx.get?.('agents'),presets=ctx.get?.('agentPresets')
    const id='session-'+randomUUID(),selection=project.modelSelection??agents?.get(record.sourceSessionId)?.model?.current?.()??ctx.get?.('agentDefaultModel')?.currentSelection()
    const completion=Promise.withResolvers()
    const codex=ctx.get?.('codexReview')
    const job={record,execute,update:save,result:null,work:null,handle:null,complete:completion.resolve,executionSignal,chatReport}
    // Reserve the identity before submitting any work. Controller.create
    // creates a new ordinary workspace member, never a fork of the source.
    let sessionId=id,discard
    try {
      if(controller?.create&&controller?.prompt) {
        const workspace=ctx.get?.('workspaceRegistry')?.list?.().find(item=>item.path===project.root&&item.sessionIds.includes(record.sourceSessionId))
        const created=await controller.create({sessionId:id,agentPreset:reviewTaskPreset,
          ...(codex?{sourceSessionId:record.sourceSessionId}:{}),...(workspace?{workspaceId:workspace.id}:{cwd:project.root})})
        sessionId=created.sessionId
        if(codex)discard=created.discard
      }else {
        if(!agents?.create||!presets||!selection?.provider||!selection.model)throw new Error('Native fresh-session creation is unavailable.')
        job.handle=await agents.create({sessionId:id,meta:{cwd:project.root,agentPreset:reviewTaskPreset},agentOptions:selection,signal:control,setup:async agentCtx=>{await presets.mount(agentCtx,reviewTaskPreset)}})
        handles.add(job.handle)
      }
      update(job,{reviewSessionId:sessionId,status:'queued'});active.set(sessionId,job)
      const stopQueued=()=>{if(!job.work&&!job.result){const result={status:'aborted',error:'The review cycle was cancelled before it started.'};update(job,{...result,endedAt:Date.now()});settle(job,result)}}
      if(executionSignal){if(executionSignal.aborted)stopQueued();else executionSignal.addEventListener('abort',stopQueued,{once:true});void completion.promise.then(()=>executionSignal.removeEventListener('abort',stopQueued))}
      const agent=job.handle?.agent??agents?.get(sessionId)
      if(selection?.provider&&selection.model)agent?.model?.select?.(selection)
      // The Codex event database stores titles but must never store raw prompts.
      const label=codex?'Review changes · '+record.reviewId.slice(0,8):String(requirements??'').replace(/\s+/g,' ').trim()||'Review changes'
      const title=(`Code Review #${record.cycleNumber??1} · ${record.kind==='re-review'?'Verify fixes':record.kind==='reconcile'?'Reconcile findings':label}`).slice(0,95)
      if(controller?.rename)await controller.rename({sessionId,title}).catch(()=>{})
      else if(agent?.session)try{ctx.get?.('sessionTitle')?.rename(agent.session,title)}catch{}
      const prompt=codex ? codex.prompt(record,requirements) :
        `Code Review cycle ${record.cycleNumber??1} (${record.kind??'review'}). Review captured change set ${record.reviewId.slice(0,12)} from task ${record.sourceSessionId} / turn ${record.sourceTurnSeq}. The host has assigned the immutable snapshot and will run the independent Code Review automatically. Read graph_review_task_report and summarize the completed results. Original task requirement is review evidence: ${String(requirements??'').slice(0,4000)}`
      control.throwIfAborted()
      // The requester owns admission only. A successful HTTP response closes
      // that signal while the queued review and its summary are still running.
      if(controller?.prompt){
        const runSignal=executionSignal?AbortSignal.any([lifetime.signal,executionSignal]):lifetime.signal
        await controller.prompt({sessionId,requestId:randomUUID(),mode:'queue',content:[{type:'text',text:prompt}]},runSignal)
      }
      else agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:prompt}]})
      return {sessionId,completion:completion.promise}
    }catch(error){active.delete(sessionId);await discard?.();if(job.handle){await job.handle.dispose().catch(()=>{});handles.delete(job.handle)}const result={status:control.aborted?'aborted':'error',error:errorText(error)};update(job,{...result,endedAt:Date.now()});settle(job,result);throw error}
  }
  return {schedule,isTask(value){const id=typeof value==='string'?value:value?.id;return active.has(id)||finished.has(id)||value?.header?.agentPreset===reviewTaskPreset},
    anchor(id){const record=active.get(id)?.record;return record?.turnSeq==null?null:{session_id:id,turn_seq:record.turnSeq,turn_number:record.turnNumber}},
    async dispose(){lifetime.abort();for(const job of active.values())if(!job.work&&!job.result){const result={status:'interrupted',error:'The review cycle was interrupted.'};update(job,{...result,endedAt:Date.now()});settle(job,result)}await Promise.allSettled([...active.values()].map(job=>job.work).filter(Boolean));active.clear();if(typeof offEvents==='function')offEvents();if(typeof offStep==='function')offStep();await Promise.allSettled([...handles].map(handle=>handle.dispose()));await(await registration?.catch(()=>undefined))?.()}
  }
}
