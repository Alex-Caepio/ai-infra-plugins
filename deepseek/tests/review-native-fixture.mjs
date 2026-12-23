import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readFile,writeFile } from 'node:fs/promises'
import { createAgentTree } from '../graph-ui/agent-tree.mjs'
import { createNativeReviewers } from '../graph-ui/review-native.mjs'
import { createCodeReview } from '../graph-ui/review-host.mjs'
import { createReviewTaskManager } from '../graph-ui/review-task.mjs'

export const name='native-review-fixture'
export const inject=['agents','subagents','agentPresets','llm','sessionQuery']
export function apply(ctx,{directory,binary,root,verifyRepair=false,loopScenario=false,web=false,rejectSecond=false,reviseFirst=false}) {
  const project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)}
  const nativeReview=createNativeReviewers(ctx),reviewTasks=createReviewTaskManager(ctx), turnSeq=new Map(), steps=new Map(), responses=new Map(), fixStates=new Map(), toolsByChild={}, seenLive=[],validationSeen=[]
  const selective=verifyRepair&&!loopScenario,fixScopes=[],dependencySeen=new Set(),pauses=[]
  const ended=new Set()
  let parent, snapshot, result, workspace, actor
  const tree=createAgentTree(ctx,{directory:join(directory,'tree'),projectFor:id=>({project,turnSeq:turnSeq.get(id)})})
  const review=createCodeReview({ctx,binary,nativeReview,reviewTasks,runtimeTraces:{},directory:join(directory,'review'),
    launchReviewer:({sessionId,childId},start)=>tree.launchReviewer({project,parentSessionId:sessionId,turnSeq:turnSeq.get(sessionId),childId},start)})
  ctx.on('session/event',(session,event)=>{
    if(event.type==='turn/start')turnSeq.set(session.id,event.seq)
    if(event.type==='turn/end')ended.add(session.id)
    tree.observe(session.id,event)
  },{global:true})
  ctx.on('llm/stream',async function* (request) {
    const names=request.tools.map(tool=>tool.name),id=request.sessionId
    if(names.includes('graph_review_context')||names.includes('graph_fix_context')) {
      toolsByChild[id]=names
      const index=steps.get(id)??0;steps.set(id,index+1)
      const peer=names.includes('graph_review_assessment'),fixer=names.includes('graph_fix_context')
      const repair=verifyRepair?await review.handle(project,parent,{action:'repair-report',id:snapshot.id},new AbortController().signal):null
      const verifying=repair?.verifiers?.some(run=>run.childSessionId===id)
      const reviewingPatch=repair?.phase==='regression-review'
      const regression=reviewingPatch&&!peer&&!fixer,round=repair?.number??0
      let call
      if(fixer) {
        const state=fixStates.get(id)??'context',response=responses.get(id)
        const scope=fixScopes.find(scope=>scope.sessionId===id),issueIds=scope?.issueIds
        if(state==='context') {
          if(index===0||response?.nextPage)call=['graph_fix_context',{page:response?.nextPage??1}]
          else {call=['graph_fix_read',{path:'a.js',offset:0}];fixStates.set(id,'read')}
        }else if(state==='read'){
          if(reviseFirst)scope.captured=response.source
          const independent=(rejectSecond||reviseFirst)&&issueIds.length===2
          const newText=scope.comments?.some(comment=>comment.body.includes('semicolon'))?'return 1;':loopScenario&&round===1?'return 3':'return 1'
          call=['graph_fix_edit',{path:'a.js',oldText:loopScenario&&round===2?'return 3':'return 2',newText,issueIds:independent?[issueIds[0]]:issueIds}]
          fixStates.set(id,independent?'second':scope.comments?.length?'diff':'edited')
        }else if(state==='second'){
          call=['graph_fix_edit',{path:'a.js',oldText:'return 5',newText:'return 4',issueIds:[issueIds[1]]}]
          fixStates.set(id,'edited')
        }else if(state==='diff'){
          call=['graph_fix_diff',{page:1}]
          fixStates.set(id,'edited')
        }else if(state==='edited'){
          const report={items:issueIds.map(id=>({id,status:'addressed',reason:'Restored return value.'})),summary:'Proposed return contract repair.'}
          if(scope.comments?.length)report.responses=scope.comments.map(comment=>({
            commentId:comment.id,status:'addressed',reason:'Added the requested semicolon.',hunkIds:scope.hunks.map(hunk=>hunk.id)
          }))
          call=['graph_fix_finish',{report:JSON.stringify(report)}];fixStates.set(id,'finished')
        }
      } else if (!peer) {
        const data=await review.handle(project,parent,{action:'review-progress',id:regression?repair.repairReviewId:snapshot.id,path:'a.js'},new AbortController().signal)
        const role=data.contextRuns.find(run=>run.childSessionId===id)?.role
        const report=JSON.stringify({observations:['Examined actual source and changed line.'],findings:[]})
        const other=selective&&!regression&&role==='architecture'
        const finding=JSON.stringify({severity:'medium',confidence:'high',side:'after',line:other?2:1,title:regression?'New regression after repair':role==='contracts'?'Return stayed identical':'Return changed · '+role,explanation:regression?'The first patch introduced return value 3.':role==='contracts'?'The return value did not change.':'The changed return value changes behavior.'})
        const response=responses.get(id)
        if(!index||response?.nextPage)call=['graph_review_context',{}]
        else if(index===1&&(!regression||loopScenario&&round===1))call=['graph_review_finding',{finding}]
        else if(!response?.complete)call=['graph_review_report',{page:response?.page??1,report}]
      } else {
        const data=verifying?null:await review.handle(project,parent,{action:'review-report',id:reviewingPatch?repair.repairReviewId:snapshot.id},new AbortController().signal)
        const role=verifying?repair.verifiers.find(run=>run.childSessionId===id).role:data.report.runs.find(run=>run.childSessionId===id)?.role
        const response=responses.get(id)
        const candidates=verifying?repair.issues.filter(issue=>repair.targetIds.includes(issue.id)).map(issue=>({...issue.finding,id:issue.id,role:'original'})):data.report.candidates
        const votes=candidates.filter(finding=>finding.role!==role).map(finding=>({findingId:finding.id,verdict:verifying?(loopScenario&&round===1?'confirm':'reject'):!reviewingPatch&&finding.role==='contracts'?'reject':'confirm',reason:verifying?(loopScenario&&round===1?'The initial issue is still present in return 3.':'The applied source now returns 1.'):'Confirmed the changed behavior against captured source.',references:[{path:'a.js',side:'after',line:finding.line}],
          duplicates:selective||verifying||!reviewingPatch&&finding.role==='contracts'?[]:candidates.filter(other=>other.id!==finding.id&&(reviewingPatch||other.role!=='contracts')).map(other=>other.id),
          contradicts:verifying||reviewingPatch?[]:candidates.filter(other=>other.id!==finding.id&&(finding.role==='contracts')!==(other.role==='contracts')).map(other=>other.id)}))
        if(index===0||response?.nextPage)call=['graph_review_context',{}]
        else if(response?.page)call=['graph_review_report',{page:response.page,report:JSON.stringify({observations:['Checked source and all peer assertions.'],assessments:votes})}]
        else if(!response?.complete)throw new Error('Missing fixture peer context response: '+JSON.stringify(response))
      }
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
  ctx.on('tools/result',async(exec,result)=>{
    if(exec.agent?.id&&nativeReview.isReviewer(exec.agent.id)) {
      let value
      try {value=JSON.parse(result.content?.find(block=>block.type==='text')?.text??'null')}catch{}
      if(value)responses.set(exec.agent.id,value)
      for(const record of value?.records??[]){
        const validation=record.type==='repair-validation'?record.value:record.type==='review-metadata'?record.value?.repairValidation:null
        if(validation)validationSeen.push({type:record.type,status:validation.testStatus,sessionId:exec.agent.id})
        if(record.type==='fix-scope')fixScopes.push({sessionId:exec.agent.id,issueIds:record.issues.map(issue=>issue.id),...(reviseFirst&&{comments:[],prior:[],hunks:[]})})
        if(record.type==='fix-hunk')fixScopes.find(item=>item.sessionId===exec.agent.id).hunks.push(record)
        if(record.type==='fix-comment'){
          const {id,issueId,path,side,line,body,code}=record
          const scope=fixScopes.find(item=>item.sessionId===exec.agent.id)
          scope.comments.push({id,issueId,path,side,line,body,code})
        }
        if(record.type==='prior-fix'){
          const {issueId,path,before,after,version}=record
          const scope=fixScopes.find(item=>item.sessionId===exec.agent.id)
          scope.prior.push({issueId,path,before,after,version})
        }
        if(record.type==='source-block'&&record.path==='caller.js'&&record.code.includes('return a()')&&record.phases.includes('after'))dependencySeen.add(exec.agent.id)
      }
    }
    if(!parent||!snapshot||!nativeReview.isReviewer(exec.agent?.id)||exec.callId!=='review-call-1'||toolsByChild[exec.agent.id]?.includes('graph_review_assessment')||toolsByChild[exec.agent.id]?.includes('graph_fix_context'))return
    const data=await review.handle(project,parent,{action:'review-progress',id:snapshot.id,path:'a.js'},new AbortController().signal)
    const finding=data.findings.find(item=>item.native?.childSessionId===exec.agent.id)
    const run=data.contextRuns.find(item=>item.childSessionId===exec.agent.id)
    if(finding&&run)seenLive.push({finding,status:run.status})
  },{global:true})
  async function waitForRepair(signal){
    for(let attempt=0;attempt<1200;attempt++){
      const state=await review.handle(project,actor,{action:'review-report',id:snapshot.id},signal)
      if(state.repair.status!=='running'&&!state.repair.canCancel)return state
      await new Promise(resolve=>setTimeout(resolve,25))
    }
    throw new Error('Manual repair action timed out.')
  }
  async function requestRevision(round,decision,signal){
    const request=(action,fields)=>review.handle(project,actor,{action,...round,issueId:decision.id,...fields},signal)
    const saved=await request('repair-comment',{token:decision.token,path:'a.js',side:'after',line:1,body:'Add a semicolon after the restored return value.'})
    await request('revise-repair',{token:saved.token})
    const {repair}=await waitForRepair(signal)
    if(repair.status!=='awaiting-approval'||repair.error)throw new Error('Revision failed: '+JSON.stringify(repair))
    const {version,comments,history,files,token}=await request('repair-preview')
    const comparison=await request('repair-compare',{fromVersion:1,toVersion:2})
    const revision={status:repair.status,validated:!!repair.validation,source:await readFile(join(root,'a.js'),'utf8'),version,comments,history,comparison,
      commentChangedToken:saved.token!==decision.token,revisionChangedToken:token!==saved.token,rows:files[0].diff.rows.filter(row=>row.kind!=='context')}
    // Keep the original token for the other approved proposal in a.js.
    decision.token=token
    return revision
  }
  async function fixThenReReview(source,issueIds,signal){
    const request=new AbortController(),id=source.report.reviewId
    await review.handle(project,actor,{action:'start-repair',id,reportId:source.report.id,issueIds},request.signal)
    request.abort()
    const {repair:draft}=await waitForRepair(signal)
    if(draft.status!=='awaiting-approval')throw new Error('Expected to wait for approval: '+JSON.stringify(draft))
    const round={id,repairId:draft.id,roundNumber:draft.number}
    const proposals=[],decisions=[]
    for(const proposal of draft.proposals){
      const {issueId,token,files}=await review.handle(project,actor,{action:'repair-preview',...round,issueId:proposal.id},signal)
      proposals.push({issueId,sharedWith:proposal.sharedWith,files:files.map(({path,status,diff})=>({path,status,rows:diff.rows.filter(row=>row.kind!=='context')}))})
      decisions.push(rejectSecond&&issueId===issueIds[1]?{id:issueId,decision:'reject'}:{id:issueId,decision:'accept',token})
    }
    const preview={canDecide:draft.canDecide,canReReview:draft.canReReview,changes:draft.changes.length,validated:!!draft.validation,
      source:await readFile(join(root,'a.js'),'utf8'),proposals}
    const revision=reviseFirst?await requestRevision(round,decisions.find(item=>item.id===issueIds[0]),signal):undefined
    await review.handle(project,actor,{action:'apply-repair',...round,decisions},signal)
    const {repair,report,automation}=await waitForRepair(signal)
    if(repair.status!=='awaiting-review')throw new Error('Expected to wait for re-review: '+JSON.stringify(repair))
    const pause={preview,revision,status:repair.status,canReReview:repair.canReReview,issueIds,validation:repair.validation.testStatus,cycles:automation.cycles.length,
      patchId:repair.repairReviewId,verifiers:repair.verifiers.length,reReviewTask:repair.reReviewTask,open:report.groups.filter(group=>group.state==='open').length}
    pauses.push(pause)
    const started=await review.handle(project,actor,{action:'start-re-review',id:source.report.reviewId,repairId:repair.id,roundNumber:repair.number},signal)
    pause.reviewSessionId=started.reReviewTask.reviewSessionId
    return waitForRepair(signal)
  }
  ctx.on('agent/turn-stopping',async({agent,signal})=>{
    if(parent)return;parent=agent.id
    try {
      project.modelSelection=agent.model.current()
      snapshot=await review.handle(project,parent,{action:'open',base:'HEAD',head:'work'},signal)
      const request=new AbortController()
      const started=await review.handle(project,parent,{action:'start-reviewers',id:snapshot.id,path:'a.js',roles:verifyRepair?['logic','architecture']:['logic','architecture','performance','tests','contracts','simplicity','requirements'],autoFix:verifyRepair},request.signal)
      request.abort() // Leaving the Graph Map iframe does not cancel native execution.
      // The Web user selects findings from the completed review's own tab.
      // Headless sessions are disposed at turn end, so use the source task there.
      actor=web?started.reviewSessionId:parent
      for(let attempt=0;attempt<1200;attempt++) {
        result=await review.handle(project,parent,{action:'review-progress',id:snapshot.id,path:'a.js'},signal)
        if(result.job?.status!=='running'&&(!web||ended.has(actor)))break
        await new Promise(resolve=>setTimeout(resolve,25))
      }
      let final=await review.handle(project,actor,{action:'review-report',id:snapshot.id},signal)
      const initial={status:final.repair.status,ended:ended.has(actor),cycles:final.automation.cycles.length,eligibleIds:final.repair.eligibleIds,source:await readFile(join(root,'a.js'),'utf8')}
      if(verifyRepair){
        if(initial.status!=='idle')throw new Error('Legacy autoFix unexpectedly launched a repair.')
        const selected=result.findings.find(finding=>finding.line===1).consensus.id
        const chosen=rejectSecond||reviseFirst?[selected,result.findings.find(finding=>finding.line===2).consensus.id]:[selected]
        final=await fixThenReReview(final,chosen,signal)
        if(loopScenario){
          const next=await review.handle(project,parent,{action:'review-report',id:final.repair.repairReviewId},signal)
          final=await fixThenReReview(next,[...next.repair.eligibleEarlier.map(issue=>issue.id),...next.repair.eligibleIds],signal)
        }
        result=await review.handle(project,parent,{action:'review-progress',id:snapshot.id,path:'a.js'},signal)
      }
      result.outcomes=result.contextRuns
      const firstSessionId=started.reviewSessionId,secondSessionId=final.repair?.reReviewTask?.reviewSessionId
      const execution=await tree.read(project,{session_id:firstSessionId,turn_seq:turnSeq.get(firstSessionId)},signal,[])
      const originalExecution=await tree.read(project,{session_id:parent,turn_seq:turnSeq.get(parent)},signal,[])
      const reReviewExecution=secondSessionId?await tree.read(project,{session_id:secondSessionId,turn_seq:turnSeq.get(secondSessionId)},signal,[]):null
      const headers=[],cycleExecutions=[]
      const cycleIds=loopScenario?final.automation.cycles.map(cycle=>cycle.reviewSessionId):[firstSessionId,secondSessionId].filter(Boolean)
      for(const id of cycleIds){
        const observation=await ctx.sessionQuery.observeSession(id,{signal});headers.push({id:observation.header.id,isSeeded:observation.header.isSeeded,parentSession:observation.header.parentSession});observation[Symbol.dispose]()
        if(loopScenario)cycleExecutions.push(await tree.read(project,{session_id:id,turn_seq:turnSeq.get(id)},signal,[]))
      }
      const reReviewSnapshot=secondSessionId?await review.handle(project,secondSessionId,{action:'linked-review'},signal):null
      let reconciliation
      if(!verifyRepair){
        const cycle=await review.handle(project,firstSessionId,{action:'start-consensus',id:snapshot.id},signal)
        let report
        for(let attempt=0;attempt<1200;attempt++){
          report=await review.handle(project,parent,{action:'review-report',id:snapshot.id},signal)
          if(report.job?.status!=='running')break
          await new Promise(resolve=>setTimeout(resolve,25))
        }
        const treeResult=await tree.read(project,{session_id:cycle.reviewSessionId,turn_seq:turnSeq.get(cycle.reviewSessionId)},signal,[])
        const priorReport=await review.handle(project,firstSessionId,{action:'review-report',id:snapshot.id},signal)
        reconciliation={cycle,report,tree:treeResult,priorReportId:priorReport.report?.id}
      }
      const priorRepair=loopScenario?await review.handle(project,parent,{action:'review-progress',id:final.repair.rounds[0].repairReviewId,path:'a.js'},signal):null
      const priorValidation=loopScenario?(await review.handle(project,parent,{action:'summary',id:final.repair.rounds[0].repairReviewId},signal)).repairValidation:null
      await writeFile(join(directory,'review-result.json'),JSON.stringify({initial,pauses,fixScopes,workspaceSessions:workspace?[...workspace.sessionIds]:undefined,dependencySeen:[...dependencySeen],result,execution,originalExecution,reReviewExecution,headers,cycleExecutions,priorRepair,priorValidation,lastValidation:reReviewSnapshot?.repairValidation,validationSeen,parent,firstSessionId,secondSessionId,reReviewSnapshot:reReviewSnapshot?.id,reconciliation,toolsByChild,seenLive,final,source:await readFile(join(root,'a.js'),'utf8')}))
    } catch(error) { await writeFile(join(directory,'review-result.json'),JSON.stringify({error:error.stack})) }
  },{global:true})
  if(web)ctx.inject(['sessionController','workspaceRegistry'],scope=>{
    void (async()=>{
      workspace=await scope.workspaceRegistry.create(root,'Native review fixture')
      const {sessionId}=await scope.sessionController.create({workspaceId:workspace.id})
      await scope.sessionController.prompt({sessionId,requestId:'review-native-fixture',mode:'queue',content:[{type:'text',text:'Original coding task'}]},new AbortController().signal)
    })().catch(error=>writeFile(join(directory,'review-result.json'),JSON.stringify({error:error.stack})))
  })
  ctx.effect(()=>async()=>{await review.dispose();await nativeReview.dispose();await tree.dispose()})
}
