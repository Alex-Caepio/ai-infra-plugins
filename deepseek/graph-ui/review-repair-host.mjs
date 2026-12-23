import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { buildReviewSnapshot, captureReviewWorkspace, lineDiff, reviewPath } from './review-snapshot.mjs'
import { collectReviewContext,reachableReviewFiles } from './review-context.mjs'
import { planReview } from './review-planner.mjs'
import { recordsOf, reviewers } from './review-model.mjs'
import { evidenceRanges, findingRevision, normalizeAssessment } from './review-consensus.mjs'
import { applyFixChanges, capturedText, createFixAssignment } from './review-repair.mjs'

export const repairSchema=`CREATE TABLE IF NOT EXISTS review_repairs(id TEXT PRIMARY KEY,review TEXT,report TEXT,started INTEGER,body TEXT);
  CREATE INDEX IF NOT EXISTS repairs_review ON review_repairs(review,started);`
const message=error=>String(error?.message??error).slice(0,600)

function finalIssues(report,raw) {
  if(!report?.applied||!['completed','partial'].includes(report.status))return []
  const byId=new Map(raw.map(finding=>[finding.id,finding]))
  return (report.groups??[]).filter(group=>group.status==='confirmed'&&group.members.some(id=>byId.get(id)?.state==='open')).flatMap(group=>{
    const finding=byId.get(group.primary)
    if(!finding)return []
    const members=group.members.map(id=>byId.get(id)).filter(Boolean)
    return [{id:group.id,finding,members,judgments:group.judgments}]
  })
}
function snapshotChanges(before,after,changes) {
  const byPath=new Map(changes.map(change=>[change.path,change]))
  const unexpected=[]
  for(const path of new Set([...before.entries.keys(),...after.entries.keys(),...byPath.keys()])) {
    const old=before.entries.get(path),current=after.entries.get(path),change=byPath.get(path)
    if(change) {
      if(current?.digest!==change.afterDigest||current.mode!==(old?.mode??'100644'))unexpected.push(path)
    }else if(JSON.stringify(old)!==JSON.stringify(current))unexpected.push(path)
  }
  return unexpected
}

export function createReviewRepair({binary,nativeReview,consensus,launchReviewer,loadEvidence,saveSnapshot,reviewPatch,runReviewCycle,sourceDirectory}) {
  const active=new Map(),lifetime=new AbortController(),cache=new WeakMap()
  function records(db){if(!cache.has(db))cache.set(db,new Map());return cache.get(db)}
  function remember(db,id,record){const entries=records(db);entries.delete(id);entries.set(id,record);while(entries.size>8)entries.delete(entries.keys().next().value)}
  const current=(db,review)=>{
    const live=[...active.values()].find(job=>job.db===db&&job.reviewId===review.id)
    if(live)return live.record
    if(records(db).has(review.id))return records(db).get(review.id)
    const stored=db.prepare('SELECT body FROM review_repairs WHERE review=? ORDER BY started DESC,rowid DESC LIMIT 1').get(review.id)
    const record=stored?JSON.parse(stored.body):null
    if(record?.status==='running') {
      record.status='interrupted';record.error='Fix or verification was interrupted. Inspect the working tree and saved repair snapshot.'
      save(db,record)
    }
    remember(db,review.id,record);return record
  }
  function save(db,record) {
    db.prepare('INSERT INTO review_repairs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(record.id,record.reviewId,record.reportId,record.startedAt,JSON.stringify(record))
    remember(db,record.reviewId,record)
  }
  function eligibility(db,review) {
    if(!review.versions?.after||review.head!=='work'||!review.workFingerprint)return {eligible:false,reason:'Repairs require a captured local working-tree comparison.'}
    const report=consensus.latest(db,review),raw=consensus.raw(db,review)
    const issues=finalIssues(report,raw)
    if(!issues.length)return {eligible:false,reason:'There are no open confirmed findings in the current final report.'}
    if(!nativeReview?.fix||!nativeReview?.assess)return {eligible:false,reason:'Native fix and verification agents are unavailable.'}
    return {eligible:true,issues,report}
  }
  function view(db,project,review,sessionId,full=false) {
    const record=current(db,review),job=active.get(project.id),access=eligibility(db,review)
    const canStart=!job&&access.eligible,canCancel=job?.reviewId===review.id&&job.sessionId===sessionId
    if(!record)return {status:'idle',canStart,canCancel:false,eligibleCount:access.issues?.length??0,reason:access.reason??null}
    // Omit source payloads and full judgments from the frequent progress poll.
    const {issues,votes, ...summary}=record
    return {...(full?record:summary),canStart,canCancel,eligibleCount:access.issues?.length??0,reason:access.reason??null}
  }
  function launch(project,sessionId,review,role,signal) {
    return (childId,start)=>launchReviewer?launchReviewer({project,sessionId,review,role,childId,signal},start):start()
  }
  async function verification({project,sessionId,review,repair,baseline,terminal,record,control,db,roles,targetIssues}) {
    const selectedIds=new Set(targetIssues.map(issue=>issue.id))
    const paths=new Set(repair.files.map(file=>file.path))
    for(const issue of targetIssues){
      for(const finding of issue.members){paths.add(finding.path);for(const ref of finding.related??[])paths.add(ref.path)}
      for(const assessment of issue.assessments??[])for(const ref of assessment.references??[])paths.add(ref.path)
    }
    const evidences=[]
    for(const path of paths) {
      control.throwIfAborted()
      if(!reviewPath(path))continue
      const before=baseline.entries.get(path),after=terminal.entries.get(path)
      if(!before?.digest&&!after?.digest)continue
      const file=repair.files.find(file=>file.path===path)??{path,status:!before?'added':!after?'removed':'modified',symbols:[]}
      const oldText=before?await capturedText(baseline,path,control):'',newText=after?await capturedText(terminal,path,control):''
      const diff=oldText!==null&&newText!==null?lineDiff(oldText,newText).rows:[]
      const dependencyContext=await collectReviewContext(repair,file,diff,(side,sourcePath)=>capturedText(side==='before'?baseline:terminal,sourcePath,control),control)
      evidences.push({path,base:repair.base,head:repair.head,diff,symbols:file.symbols,dependencyContext})
    }
    const candidates=targetIssues.map(issue=>({...issue.finding,id:issue.id,role:'original',originalRole:issue.finding.role,members:issue.members,fixer:record.fixer.items.find(item=>item.id===issue.id)}))
    const byId=new Map(candidates.map(finding=>[finding.id,finding])),ranges=evidenceRanges(evidences)
    const sources=new Map(),evidenceRecords=[]
    for(const evidence of evidences)for(const item of recordsOf(evidence)) {
      if(item.type==='source-block') {
        const existing=sources.get(item.id)
        if(existing){existing.phases=[...new Set([...existing.phases,...item.phases])];continue}
        const source={...item};sources.set(item.id,source);evidenceRecords.push(source)
      }else evidenceRecords.push({...item,reviewFile:evidence.path})
    }
    const evidence={path:'Applied repair',base:repair.base,head:repair.head,diff:[],dependencyContext:{stats:{files:evidences.length},phases:[],sources:[]}}
    let partial=evidences.some(item=>!item.dependencyContext.stats.complete)
    async function assess(role,phase) {
      const run={role,phase,status:'starting',expected:candidates.length,assessed:0,startedAt:Date.now()}
      record.verifiers.push(run);save(db,record)
      const votes=new Map(),records=[...candidates.map(finding=>({type:'review-finding',mustAssess:true,finding})),
        ...(phase==='verification-lead'?record.votes.map(assessment=>({type:'peer-assessment',assessment})):[]),...evidenceRecords]
      try {
        const result=await nativeReview.assess({project,sessionId,role,phase,evidence,records,assignment:role,requiredIds:[...byId.keys()],signal:control,
          launch:launch(project,sessionId,review,role,control),onProgress:update=>{Object.assign(run,update);save(db,record)},
          onFinding(input,native) {
            control.throwIfAborted()
            const judgment=normalizeAssessment({...input,references:(Array.isArray(input?.references)?input.references:[]).filter(ref=>ref?.side==='after'),duplicates:[],contradicts:[]},role,byId,ranges,native)
            if(!judgment.value)return {accepted:false,reason:judgment.error}
            votes.set(judgment.value.findingId,judgment.value);run.assessed=votes.size
            record.votes=[...record.votes.filter(vote=>vote.role!==role||vote.findingId!==judgment.value.findingId),judgment.value];save(db,record)
            return {accepted:true,findingId:judgment.value.findingId}
          }})
        Object.assign(run,result,{status:votes.size===candidates.length?'completed':'partial',endedAt:Date.now()})
      }catch(error){Object.assign(run,{status:control.aborted?'aborted':'error',error:message(error),endedAt:Date.now()})}
      partial ||= run.status!=='completed';save(db,record)
    }
    if(candidates.length){await Promise.all(roles.map(role=>assess(role,'verification')));control.throwIfAborted();await assess('lead','verification-lead');control.throwIfAborted()}
    const grouped=Map.groupBy(record.votes,vote=>vote.findingId)
    const outcomes=record.issues.map(issue=>{
      if(!selectedIds.has(issue.id))return {id:issue.id,status:'unverified',reason:'No changed source in the captured dependency chain.',counts:{confirm:0,reject:0,uncertain:0}}
      const votes=grouped.get(issue.id)??[],counts={confirm:0,reject:0,uncertain:0}
      for(const vote of votes)counts[vote.verdict]++
      const lead=votes.find(vote=>vote.role==='lead')?.verdict
      const addressed=record.fixer.items.find(item=>item.id===issue.id)?.status==='addressed'&&record.changes.some(change=>change.issueIds.includes(issue.id))
      const status=addressed&&lead==='reject'&&counts.reject>=2&&counts.reject>counts.confirm?'verified-fixed':
        lead==='confirm'&&counts.confirm>=2&&counts.confirm>counts.reject?'still-present':counts.confirm&&counts.reject?'disputed':'unverified'
      return {id:issue.id,status,counts}
    })
    return {outcomes,partial}
  }
  async function execute({db,project,review,sessionId,signal,job,report,issues}) {
    const control=AbortSignal.any([signal,job.controller.signal,lifetime.signal]), record=job.record
    let baseline,terminal,preflight,finalCapture
    try {
      control.throwIfAborted()
      baseline=await captureReviewWorkspace(project.root,control)
      if(baseline.fingerprint!==review.workFingerprint)throw new Error('The working tree changed since the final review. Compare and review the current source first.')
      const evidenceRecords=[],allowed=new Set(),originalContexts=new Map(),paths=new Set(issues.flatMap(issue=>issue.members.map(finding=>finding.path)))
      for(const path of paths) {
        const evidence=await loadEvidence(project,db,review,path,control)
        originalContexts.set(path,evidence.dependencyContext)
        for(const item of recordsOf(evidence))evidenceRecords.push({...item,reviewFile:path})
        for(const block of evidence.dependencyContext.sources)if(block.phases.includes('after'))allowed.add(block.path)
        allowed.add(path)
      }
      for(const issue of issues) {
        for(const finding of issue.members)for(const ref of finding.related??[])if(ref.side==='after'&&baseline.entries.get(ref.path)?.digest)allowed.add(ref.path)
        for(const assessment of issue.assessments??[])for(const ref of assessment.references??[])if(ref.side==='after'&&baseline.entries.get(ref.path)?.digest)allowed.add(ref.path)
      }
      record.phase='fixing';record.fixer={status:'starting',startedAt:Date.now()};save(db,record)
      const fixed=await nativeReview.fix({project,sessionId,signal:control,launch:launch(project,sessionId,review,'fixer',control),
        makeFixAssignment:(budget,onProgress)=>createFixAssignment({baseline,issues,records:evidenceRecords,allowedPaths:[...allowed],signal:control,budget,onProgress}),
        onProgress:update=>{Object.assign(record.fixer,update);save(db,record)}})
      const {changes,...fixResult}=fixed
      Object.assign(record.fixer,fixResult,{status:'completed',endedAt:Date.now()});save(db,record)
      if(!changes.length) {record.status='needs-review';record.phase='finished';record.error='The fixer produced no applicable changes.';return record}
      control.throwIfAborted()
      function assertCurrentReport() {
        const latest=consensus.latest(db,review)
        if(latest?.id!==report.id||!latest.applied||findingRevision(consensus.raw(db,review).filter(finding=>finding.contextReviewId===review.id&&Object.hasOwn(reviewers,finding.role)))!==report.revision||
          finalIssues(latest,consensus.raw(db,review)).map(issue=>issue.id).sort().join()!==issues.map(issue=>issue.id).sort().join())
          throw new Error('The confirmed findings changed during repair. Start again from the current final report.')
      }
      assertCurrentReport()
      record.phase='applying';save(db,record)
      preflight=await captureReviewWorkspace(project.root,control)
      if(preflight.fingerprint!==baseline.fingerprint)throw new Error('The working tree changed while the fixer was preparing edits.')
      await rm(preflight.directory,{recursive:true,force:true});preflight=null
      assertCurrentReport()
      record.changes=await applyFixChanges(project.root,changes,control);record.applied=true;save(db,record)
      terminal=await captureReviewWorkspace(project.root,control)
      record.externalChanges=snapshotChanges(baseline,terminal,record.changes)
      const repair=await buildReviewSnapshot({root:project.root,binary,base:'HEAD',head:'work',baseline,terminal,sourceDirectory:sourceDirectory(project)},control)
      repair.repair={sourceReviewId:review.id,repairId:record.id}
      if(review.task)repair.task={...review.task}
      await saveSnapshot(repair,project,db)
      record.repairReviewId=repair.id;record.phase='verifying';save(db,record)
      const changedPaths=new Set(repair.files.map(file=>file.path))
      const targetIssues=issues.filter(issue=>{
        if(record.changes.some(change=>change.issueIds.includes(issue.id)))return true
        for(const finding of issue.members){
          const context=originalContexts.get(finding.path)
          if(!context?.stats.complete||!repair.complete)return true
          const paths=new Set([finding.path,...(finding.related??[]).map(ref=>ref.path),...context.phases.flatMap(phase=>phase.nodes.map(node=>node.path))])
          for(const graph of [repair.before,repair.after])for(const path of reachableReviewFiles(graph,[finding.path]))paths.add(path)
          if([...paths].some(path=>changedPaths.has(path)))return true
        }
        return false
      })
      const planned=planReview(repair,{smart:true}),needed=new Set(planned.files.flatMap(file=>file.roles))
      for(const issue of targetIssues)for(const member of issue.members)needed.add(member.role)
      const previousRoles=report.coverage.roles.filter(role=>Object.hasOwn(reviewers,role)),roles=previousRoles.filter(role=>needed.has(role))
      for(const role of previousRoles)if(roles.length<2&&!roles.includes(role))roles.push(role)
      for(const role of ['logic','tests'])if(roles.length<2&&!roles.includes(role))roles.push(role)
      record.verificationScope={total:issues.length,selected:targetIssues.length,skipped:issues.length-targetIssues.length,roles,changedFiles:[...changedPaths]};save(db,record)
      // One independent re-review cycle owns both checks against the applied
      // patch: verification of confirmed findings and regression analysis.
      async function verifyAndReview({sessionId:reviewSessionId,signal:reviewControl,progress=()=>{}}){
        progress({phase:'verification'})
        const verificationResult=await verification({project,sessionId:reviewSessionId,review,repair,baseline,terminal,record,control:reviewControl,db,roles,targetIssues})
        record.outcomes=verificationResult.outcomes;record.phase='regression-review';save(db,record)
        progress({phase:'regression-review'})
        record.regression=await reviewPatch({project,sessionId:reviewSessionId,review:repair,roles,signal:reviewControl,progress});save(db,record)
        return {status:verificationResult.partial||!record.regression.complete?'partial':'completed',verificationResult,regression:record.regression,reportId:record.regression.reportId,counts:record.regression.counts}
      }
      const checked=runReviewCycle?await runReviewCycle({db,project,review,repair,sessionId,signal:control,execute:verifyAndReview,onUpdate:cycle=>{
        record.reReviewTask={cycleId:cycle.cycleId,cycleNumber:cycle.cycleNumber,reviewSessionId:cycle.reviewSessionId,status:cycle.status,error:cycle.error??null};save(db,record)
      }}):await verifyAndReview({sessionId,signal:control})
      const {verificationResult}=checked
      if(checked.reviewSessionId){record.regression.reviewSessionId=checked.reviewSessionId;save(db,record)}
      // Do not attribute a verification to a working tree that subsequently
      // changed or overwrite a human decision made while the fixer was active.
      finalCapture=await captureReviewWorkspace(project.root,control)
      const stable=finalCapture.fingerprint===terminal.fingerprint&&!record.externalChanges.length
      record.workspaceStable=stable
      const reportStillCurrent=consensus.latest(db,review)?.id===report.id&&consensus.latest(db,review)?.applied&&findingRevision(consensus.raw(db,review).filter(finding=>finding.contextReviewId===review.id&&Object.hasOwn(reviewers,finding.role)))===report.revision
      if(stable&&reportStillCurrent) {
        const verified=new Set(record.outcomes.filter(item=>item.status==='verified-fixed').map(item=>item.id))
        const ids=new Set(issues.filter(issue=>verified.has(issue.id)).flatMap(issue=>issue.members.map(finding=>finding.id)))
        const raw=consensus.raw(db,review),updates=db.prepare('UPDATE findings SET body=? WHERE id=?')
        db.exec('BEGIN IMMEDIATE')
        try{for(const finding of raw.filter(finding=>ids.has(finding.id)&&finding.state==='open'))updates.run(JSON.stringify({...finding,state:'resolved',updatedAt:Date.now(),repairId:record.id}),finding.id);db.exec('COMMIT')}
        catch(error){db.exec('ROLLBACK');throw error}
      }
      record.status=stable&&reportStillCurrent&&!verificationResult.partial&&record.outcomes.every(item=>item.status==='verified-fixed')&&record.regression?.complete&&!record.regression.openFindings?'completed':'needs-review'
      record.phase='finished';return record
    }catch(error) {
      if(error.appliedPaths?.length){record.applied=true;record.partialWrites=error.appliedPaths}
      record.status=control.aborted?'aborted':'error';record.error=message(error)
      if(record.fixer?.status==='running'||record.fixer?.status==='starting')Object.assign(record.fixer,{status:record.status,error:record.error,endedAt:Date.now()})
      return record
    }finally {
      record.endedAt=Date.now();save(db,record)
      await Promise.allSettled([baseline,terminal,preflight,finalCapture].filter(Boolean).map(snapshot=>rm(snapshot.directory,{recursive:true,force:true})))
    }
  }
  function start({db,project,review,sessionId,signal}) {
    if(active.has(project.id))throw new Error('A repair is already running in this project.')
    const admission=eligibility(db,review)
    if(!admission.eligible)throw new Error(admission.reason)
    const {report}=admission, assessments=Map.groupBy(report.assessments??[],vote=>vote.findingId)
    const issues=admission.issues.map(issue=>({...issue,assessments:issue.members.flatMap(finding=>assessments.get(finding.id)??[])}))
    const record={id:randomUUID(),reviewId:review.id,reportId:report.id,status:'running',phase:'preflight',startedAt:Date.now(),issues,applied:false,changes:[],verifiers:[],votes:[],outcomes:[]}
    const job={db,reviewId:review.id,sessionId,controller:new AbortController(),record}
    save(db,record);active.set(project.id,job)
    job.work=execute({db,project,review,sessionId,signal,job,report,issues}).finally(()=>active.delete(project.id))
    return job.work
  }
  return {eligibility,view,start,isRunning:project=>active.has(project.id),cancel(project,review,sessionId){
    const job=active.get(project.id)
    if(!job||job.sessionId!==sessionId||job.reviewId!==review.id)throw new Error('No cancellable repair in this conversation.')
    job.controller.abort()
  },async dispose(){lifetime.abort();await Promise.allSettled([...active.values()].map(job=>job.work))}}
}
