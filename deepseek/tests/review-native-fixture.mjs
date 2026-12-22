import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { createAgentTree } from '../graph-ui/agent-tree.mjs'
import { createNativeReviewers } from '../graph-ui/review-native.mjs'
import { createCodeReview } from '../graph-ui/review-host.mjs'

export const name='native-review-fixture'
export const inject=['agents','subagents','agentPresets','llm','sessionQuery']
export function apply(ctx,{directory,binary,root}) {
  const project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const nativeReview=createNativeReviewers(ctx), turnSeq=new Map(), steps=new Map(), toolsByChild={}, seenLive=[]
  let parent, snapshot, result
  const tree=createAgentTree(ctx,{directory:join(directory,'tree'),projectFor:id=>({project,turnSeq:turnSeq.get(id)})})
  const review=createCodeReview({ctx,binary,nativeReview,runtimeTraces:{},directory:join(directory,'review'),
    launchReviewer:({sessionId,childId},start)=>tree.launchReviewer({project,parentSessionId:sessionId,turnSeq:turnSeq.get(sessionId),childId},start)})
  ctx.on('session/event',(session,event)=>{
    if(event.type==='turn/start')turnSeq.set(session.id,event.seq)
    tree.observe(session.id,event)
  },{global:true})
  ctx.on('llm/stream',async function* (request) {
    const names=request.tools.map(tool=>tool.name),id=request.sessionId
    if(names.includes('graph_review_context')) {
      toolsByChild[id]=names
      const index=steps.get(id)??0;steps.set(id,index+1)
      const report=JSON.stringify({observations:['Examined actual source and changed line.'],findings:[]})
      const finding=JSON.stringify({severity:'medium',confidence:'high',side:'after',line:1,title:'Fixture issue',explanation:'Changed return value.'})
      const call=[['graph_review_context',{}],['graph_review_finding',{finding}],['graph_review_report',{page:1,report}]][index]
      if(call) {
        const [name,input]=call,callId='review-call-'+index,args=JSON.stringify(input)
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'tool-call-delta',index:0,id:callId,name,argumentsDelta:args}
        yield {type:'block-end',index:0,block:{type:'tool-call',name,id:callId,arguments:args}}
        yield {type:'finish',reason:{kind:'tool-calls'}};return
      }
    }
    const text='Completed fixture.'
    yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text}
    yield {type:'block-end',index:0,block:{type:'text',text}};yield {type:'finish',reason:{kind:'stop'}}
  })
  ctx.on('tools/result',async(exec)=>{
    if(!parent||!snapshot||!nativeReview.isReviewer(exec.agent?.id)||exec.callId!=='review-call-1')return
    const data=await review.handle(project,parent,{action:'review-progress',id:snapshot.id,path:'a.js'},new AbortController().signal)
    const finding=data.findings.find(item=>item.native?.childSessionId===exec.agent.id)
    const run=data.contextRuns.find(item=>item.childSessionId===exec.agent.id)
    seenLive.push({finding,status:run?.status})
  },{global:true})
  ctx.on('agent/turn-stopping',async({agent,signal})=>{
    if(parent)return;parent=agent.id
    try {
      snapshot=await review.handle(project,parent,{action:'open',base:'HEAD',head:'work'},signal)
      const request=new AbortController()
      await review.handle(project,parent,{action:'start-reviewers',id:snapshot.id,path:'a.js',roles:['logic','architecture','performance','tests','contracts','simplicity','requirements']},request.signal)
      request.abort() // Leaving the Graph Map iframe does not cancel native execution.
      for(let attempt=0;attempt<400;attempt++) {
        result=await review.handle(project,parent,{action:'review-progress',id:snapshot.id,path:'a.js'},signal)
        if(result.job?.status!=='running')break
        await new Promise(resolve=>setTimeout(resolve,25))
      }
      result.outcomes=result.contextRuns
      const execution=await tree.read(project,{session_id:parent,turn_seq:turnSeq.get(parent)},signal,[])
      await writeFile(join(directory,'review-result.json'),JSON.stringify({result,execution,toolsByChild,seenLive}))
    } catch(error) { await writeFile(join(directory,'review-result.json'),JSON.stringify({error:error.stack})) }
  },{global:true})
  ctx.effect(()=>async()=>{await nativeReview.dispose();await tree.dispose();await review.dispose()})
}
