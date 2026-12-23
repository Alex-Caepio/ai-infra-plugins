import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { createAgentTree } from '../graph-ui/agent-tree.mjs'
import { createNativeReviewers } from '../graph-ui/review-native.mjs'
import { createReviewTaskManager } from '../graph-ui/review-task.mjs'
import { createCodeReview } from '../graph-ui/review-host.mjs'

export const name='native-review-task-fixture'
export const inject=['agents','subagents','agentPresets','llm','sessionQuery']
export function apply(ctx,{directory,binary,root,web=false}){
  const project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const nativeReview=createNativeReviewers(ctx),reviewTasks=createReviewTaskManager(ctx),turns=new Map(),ends=new Set(),responses=new Map(),counts=new Map()
  let parent,task,snapshot,workspace
  const tree=createAgentTree(ctx,{directory:join(directory,'tree'),projectFor:id=>({project,turnSeq:turns.get(id)})})
  const service=createCodeReview({ctx,binary,nativeReview,reviewTasks,runtimeTraces:{},directory:join(directory,'review'),
    taskFor:async()=>({task}),launchReviewer:({sessionId,childId},start)=>tree.launchReviewer({project,parentSessionId:sessionId,turnSeq:turns.get(sessionId),childId},start)})
  ctx.on('session/event',(session,event)=>{if(event.type==='turn/start')turns.set(session.id,event.seq);if(event.type==='turn/end')ends.add(session.id);tree.observe(session.id,event)},{global:true})
  ctx.on('tools/result',(exec,result)=>{try{const value=JSON.parse(result.content?.find(block=>block.type==='text')?.text??'null');if(value)responses.set(exec.agent.id,value)}catch{}},{global:true})
  ctx.on('llm/stream',async function* (request){
    const id=request.sessionId,tools=request.tools.map(tool=>tool.name),index=counts.get(id)??0;counts.set(id,index+1)
    let call
    if(tools.includes('graph_review_task_report')){if(!index)call=['graph_review_task_report',{}]}
    else if(tools.includes('graph_review_context')){
      const previous=responses.get(id)
      if(!index||previous?.nextPage)call=['graph_review_context',{}]
      else if(previous?.page)call=['graph_review_report',{page:previous.page,report:JSON.stringify({observations:['Verified captured dependency scope.'],findings:[]})}]
    }
    if(call){const [name,args]=call,callId='task-fixture-'+index,input=JSON.stringify(args);yield {type:'block-start',index:0,blockType:'tool-call'};yield {type:'tool-call-delta',index:0,id:callId,name,argumentsDelta:input};yield {type:'block-end',index:0,block:{type:'tool-call',name,id:callId,arguments:input}};yield {type:'finish',reason:{kind:'tool-calls'}};return}
    const text='Completed fixture.';yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text};yield {type:'block-end',index:0,block:{type:'text',text}};yield {type:'finish',reason:{kind:'stop'}}
  })
  async function waitReport(signal){
    for(let i=0;i<1200;i++){
      const data=await service.handle(project,parent,{action:'review-report',id:snapshot.id},signal)
      const link=data.automation
      if(link?.status==='error'||link?.status==='aborted')throw new Error(JSON.stringify(link))
      if(link?.reviewSessionId&&ends.has(link.reviewSessionId)&&!['starting','queued','running'].includes(link.status))return data
      await new Promise(resolve=>setTimeout(resolve,25))
    }
    throw new Error('Review task did not finish.')
  }
  ctx.on('agent/turn-stopping',async({agent,turn,signal})=>{
    if(parent)return;parent=agent.id
    try{
      task={session_id:parent,turn_seq:turns.get(parent),turn_number:turn,prompt:'Adjust the return value',status:'completed'}
      project.modelSelection=agent.model.current()
      const settings=await service.handle(project,parent,{action:'settings',capture:true,models:true,limit:3,separateTask:false,smartReview:true,useCache:true,autoFix:true},signal)
      await service.beginTask(project,parent,turn,signal)
      await writeFile(join(root,'a.js'),'export function a(){return 2}\n')
      await service.checkpointTask(project,parent,turn,signal)
      await service.finishTask(project,task,{steps:[],scenarios:[],evals:[]},signal)
      snapshot=await service.handle(project,parent,{action:'open',task:{session_id:parent,turn_seq:task.turn_seq}},signal)
      const first=await waitReport(signal),firstId=first.automation.reviewSessionId
      const execution=await tree.read(project,{session_id:firstId,turn_seq:turns.get(firstId)},signal,[])
      const originalTree=await tree.read(project,{session_id:parent,turn_seq:turns.get(parent)},signal,[])
      const linked=await service.handle(project,firstId,{action:'linked-review'},signal)
      const observation=await ctx.sessionQuery.observeSession(firstId,{signal})
      const header={id:observation.header.id,isSeeded:observation.header.isSeeded,parentSession:observation.header.parentSession,inherited:observation.inheritedEventCount,cwd:observation.header.cwd};observation[Symbol.dispose]()
      await service.handle(project,parent,{action:'start-review-task',id:snapshot.id,autoFix:true},signal)
      const second=await waitReport(signal),secondTree=await tree.read(project,{session_id:second.automation.reviewSessionId,turn_seq:turns.get(second.automation.reviewSessionId)},signal,[])
      const previousLink=await service.handle(project,firstId,{action:'linked-review'},signal)
      const previousReport=await service.handle(project,firstId,{action:'review-report',id:snapshot.id},signal)
      await writeFile(join(directory,'review-task-result.json'),JSON.stringify({settings,first,second,execution,originalTree,secondTree,linked:{id:linked?.id,autoFix:linked?.automatic?.autoFix,previousId:previousLink?.id,previousCycle:previousLink?.automation?.cycleNumber,previousReport:previousReport.report?.id},header,parent,snapshotId:snapshot.id,workspaceSessions:workspace?[...workspace.sessionIds]:undefined}))
    }catch(error){await writeFile(join(directory,'review-task-result.json'),JSON.stringify({error:error.stack}))}
  },{global:true})
  if(web)ctx.inject(['sessionController','workspaceRegistry'],scope=>{
    void (async()=>{
      workspace=await scope.workspaceRegistry.create(root,'Review fixture')
      const {sessionId}=await scope.sessionController.create({workspaceId:workspace.id})
      await scope.sessionController.prompt({sessionId,requestId:'review-task-fixture',mode:'queue',content:[{type:'text',text:'Original coding task'}]},new AbortController().signal)
    })().catch(error=>writeFile(join(directory,'review-task-result.json'),JSON.stringify({error:error.stack})))
  })
  ctx.effect(()=>async()=>{await service.dispose();await nativeReview.dispose();await tree.dispose()})
}
