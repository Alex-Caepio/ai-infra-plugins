import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { buildReviewSnapshot, captureReviewWorkspace, lineDiff, reviewPath, reviewSourceSide } from './review-snapshot.mjs'
import { collectReviewContext } from './review-context.mjs'
import { planReview } from './review-planner.mjs'
import { digest } from './review-analysis.mjs'
import { recordsOf, reviewers } from './review-model.mjs'
import { evidenceRanges, findingRevision, normalizeAssessment } from './review-consensus.mjs'
import { applyFixChanges, capturedText, createFixAssignment, fixConflicts, selectFixChanges } from './review-repair.mjs'
import { previewFile } from './review-versions.mjs'
import { changeComment, compareProposals, comparisonArchive, encodeDraft, feedbackFor, proposalToken, revisedDraft, revisionEvidence, versionInfo } from './review-feedback.mjs'

export const repairSchema=`CREATE TABLE IF NOT EXISTS review_repairs(id TEXT PRIMARY KEY,review TEXT,report TEXT,started INTEGER,body TEXT);
  CREATE INDEX IF NOT EXISTS repairs_review ON review_repairs(review,started);
  CREATE TABLE IF NOT EXISTS review_fix_drafts(repair TEXT PRIMARY KEY,round INTEGER,body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_fix_versions(repair TEXT,round INTEGER,body TEXT NOT NULL,PRIMARY KEY(repair,round));`
const message=error=>String(error?.message??error).slice(0,600)

// Keep source out of the frequently polled review summary. An approval names
// both a finding and the exact immutable set of edits shown to the user.
function proposalsFor(round,draft) {
  const {changes}=draft,proposals=new Map(),conflicts=fixConflicts(changes)
  for(const {id,finding} of round.issues){
    const item=round.fixer.items.find(item=>item.id===id)
    if(item?.status!=='addressed')continue
    const {path,line,title,severity}=finding
    const {version,commentVersion,comments}=feedbackFor(draft,id)
    proposals.set(id,{id,path,line,title,severity,reason:item.reason,files:[],sharedWith:new Set(),
      version,commentVersion,commentCount:comments.length,conflictsWith:[...(conflicts.get(id)??[])]})
  }
  for(const file of changes){
    const owners=new Set()
    for(const edit of file.edits)for(const id of edit.issueIds){
      const proposal=proposals.get(id)
      if(!proposal)throw new Error('Invalid issue in proposed fix.')
      owners.add(id)
      for(const other of edit.issueIds)if(other!==id)proposal.sharedWith.add(other)
    }
    for(const id of owners)proposals.get(id).files.push({path:file.path,status:file.before===null?'added':'modified'})
  }
  if(!proposals.size||[...proposals.values()].some(item=>!item.files.length))throw new Error('Missing changes for a proposed fix.')
  return [...proposals.values()].map(item=>({...item,sharedWith:[...item.sharedWith]}))
}

function revisionFailed(record,round,status,error) {
  record.status=record.phase=round.status=round.phase='awaiting-approval'
  record.error=error
  Object.assign(round.revisionFixer,{status,error,endedAt:Date.now()})
  delete round.revisingId
}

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

export function createReviewRepair({binary,nativeReview,consensus,launchReviewer,loadEvidence,saveSnapshot,loadSnapshot,reviewPatch,runReviewCycle,validateRepair,captureValidationScenarios,sourceDirectory}) {
  const active=new Map(),lifetime=new AbortController(),cache=new WeakMap()
  function records(db){if(!cache.has(db))cache.set(db,new Map());return cache.get(db)}
  function remember(db,id,record){const entries=records(db);entries.delete(id);entries.set(id,record);while(entries.size>8)entries.delete(entries.keys().next().value)}
  const current=(db,review)=>{
    const live=[...active.values()].find(job=>job.db===db&&job.reviewIds.has(review.id))
    if(live)return live.record
    if(records(db).has(review.id))return records(db).get(review.id)
    const own=db.prepare('SELECT body FROM review_repairs WHERE review=? ORDER BY started DESC,rowid DESC LIMIT 1').get(review.id)
    const stored=own??(review.repair?.repairId?db.prepare('SELECT body FROM review_repairs WHERE id=?').get(review.repair.repairId):null)
    const record=stored?JSON.parse(stored.body):null
    if(record?.status==='running') {
      const round=record.rounds?.at(-1)
      if(round?.revisingId)revisionFailed(record,round,'interrupted','Revision interrupted. Your previous preview and comments are still available.')
      else {
        record.status=record.manual&&round?.repairReviewId&&!round.regression?'awaiting-review':'interrupted'
        if(round?.status==='running')round.status=record.status
        record.error='Fix or verification was interrupted. Inspect the working tree and saved repair snapshot.'
      }
      save(db,record)
    }
    remember(db,review.id,record);return record
  }
  function save(db,record) {
    // The draft is claimed and archived together. A failed preflight, abort
    // or interrupted apply must not leave an unused source archive behind.
    const round=record.rounds?.at(-1)
    if(record.status!=='running'&&round?.comparisons&&!round.applied){
      db.prepare('DELETE FROM review_fix_versions WHERE repair=? AND round=?').run(record.id,round.number)
      delete round.comparisons
    }
    db.prepare('INSERT INTO review_repairs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(record.id,record.reviewId,record.reportId,record.startedAt,JSON.stringify(record))
    remember(db,record.reviewId,record)
    for(const round of record.rounds??[])if(round.repairReviewId&&records(db).has(round.repairReviewId))remember(db,round.repairReviewId,record)
  }
  // The latest patch and the initial comparison share one list of open
  // groups. Keep each group bound to the report that actually confirmed it.
  function eligibility(db,review,record) {
    if(!review.versions?.after||review.head!=='work'||!review.workFingerprint)return {reason:'Repairs require a captured local working-tree comparison.'}
    if(!nativeReview?.fix||!nativeReview?.assess)return {reason:'Native fix and verification agents are unavailable.'}
    const report=consensus.latest(db,review)
    if(!report?.applied||!['completed','partial'].includes(report.status))return {reason:'Wait for the current final report.'}
    const origins=new Map([[review.id,report.id]])
    if(record?.manual)for(const issue of record.pendingIssues??[])if(issue.originReviewId!==review.id)origins.set(issue.originReviewId,issue.originReportId)
    const sources=[]
    for(const [id,reportId] of origins){
      const source={id},latest=consensus.latest(db,source)
      if(!latest?.applied||latest.id!==reportId)continue
      const issues=finalIssues(latest,consensus.raw(db,source))
      if(issues.length)sources.push({review:source,report:latest,issues})
    }
    const issues=sources.flatMap(source=>source.issues)
    return {report,sources,issues,reason:issues.length?null:'There are no open confirmed findings in the current final report.'}
  }
  function briefIssue({id,finding,originReviewId,originReportId}){
    const {path,side,line,title,severity,explanation}=finding
    return {id,path,side,line,title,severity,explanation,originReviewId,originReportId}
  }
  function repairSummary(record,full){
    if(!record.rounds){const {issues,votes,...summary}=record;return full?record:summary}
    const {rounds,...workflow}=record,last=rounds.at(-1)??{}
    const {issues,votes,comparisons,status:roundStatus,...details}=last
    const history=rounds.map(round=>{
      const {number,sourceReviewId,repairReviewId,fixerSessionId,reReviewTask,status,decisions,validation}=round
      const accepted=decisions?.filter(choice=>choice.decision==='accept').length
      return {number,sourceReviewId,repairReviewId,fixerSessionId,reReviewTask,status,attempted:round.issues.length,
        ...(decisions&&{accepted,rejected:decisions.length-accepted}),
        ...(round.applied&&round.comparisons&&{comparisons:round.comparisons}),
        verified:round.verified??0,newConfirmed:round.newConfirmed??0,
        validation:validation?{status:validation.status,testStatus:validation.testStatus,tests:validation.tests.length,failed:validation.tests.filter(test=>test.status==='fail').length}:null,
        remaining:round.remainingAfter??round.issues.length,error:round.error??null}
    })
    return {...details,...workflow,roundStatus,...(full?{issues:issues??[],votes:votes??[]}:{}),rounds:history}
  }
  function view(db,project,review,sessionId,full=false) {
    const record=current(db,review),job=active.get(project.id),access=eligibility(db,review,record)
    const waiting=record?.status==='awaiting-review',deciding=record?.status==='awaiting-approval'
    const eligibleIds=[],eligibleEarlier=[]
    for(const source of access.sources??[])for(const issue of source.issues){
      if(source.review.id===review.id)eligibleIds.push(issue.id)
      else eligibleEarlier.push(briefIssue({...issue,originReviewId:source.review.id,originReportId:source.report.id}))
    }
    const running=job?.reviewIds.has(review.id)
    return {...(record?repairSummary(record,full):{}),status:running?'running':record?.status??'idle',
      canStart:!job&&!waiting&&!deciding&&!access.reason,canCancel:!!running&&job.sessions.has(sessionId),canDecide:!job&&deciding,
      canReReview:!job&&waiting&&!!runReviewCycle,eligibleCount:eligibleIds.length+eligibleEarlier.length,eligibleIds,eligibleEarlier,
      eligibleReportId:access.report?.id??null,reason:deciding?'Accept or discard the proposed fixes first.':waiting?'Start a re-review of the applied repair first.':access.reason}
  }
  function launch(project,sessionId,review,role,signal) {
    return (childId,start)=>launchReviewer?launchReviewer({project,sessionId,review,role,childId,signal},start):start()
  }
  async function verification({project,sessionId,repair,record,control,publish,roles,targetIssues}) {
    const selectedIds=new Set(targetIssues.map(issue=>issue.id))
    const paths=new Set(repair.files.map(file=>file.path))
    for(const issue of targetIssues){
      for(const finding of issue.members){paths.add(finding.path);for(const ref of finding.related??[])paths.add(ref.path)}
      for(const assessment of issue.assessments??[])for(const ref of assessment.references??[])paths.add(ref.path)
    }
    // The user can wait or restart Harness between fixing and reviewing.
    // Rehydrate sources by their recorded digest, never by an unchecked path.
    const read=(side,path)=>reviewSourceSide(project.root,path,repair,side,control,sourceDirectory(project))
    const evidences=[]
    for(const path of paths) {
      control.throwIfAborted()
      if(!reviewPath(path))continue
      const before=repair.versions.before.get(path),after=repair.versions.after.get(path)
      if(!before?.digest&&!after?.digest)continue
      const file=repair.files.find(file=>file.path===path)??{path,status:!before?'added':!after?'removed':'modified',symbols:[]}
      const oldText=before?await read('before',path):'',newText=after?await read('after',path):''
      const diff=oldText!==null&&newText!==null?lineDiff(oldText,newText).rows:[]
      const dependencyContext=await collectReviewContext(repair,file,diff,read,control)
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
    const evidence={path:'Applied repair',base:repair.base,head:repair.head,diff:[],repairValidation:repair.validation??null,dependencyContext:{stats:{files:evidences.length},phases:[],sources:[]}}
    let partial=evidences.some(item=>!item.dependencyContext.stats.complete)
    async function assess(role,phase) {
      const run={role,phase,status:'starting',expected:candidates.length,assessed:0,startedAt:Date.now()}
      record.verifiers.push(run);publish()
      const votes=new Map(),records=[...(repair.validation?[{type:'repair-validation',value:repair.validation}]:[]),...candidates.map(finding=>({type:'review-finding',mustAssess:true,finding})),
        ...(phase==='verification-lead'?record.votes.map(assessment=>({type:'peer-assessment',assessment})):[]),...evidenceRecords]
      try {
        const result=await nativeReview.assess({project,sessionId,role,phase,evidence,records,assignment:role,requiredIds:[...byId.keys()],signal:control,
          launch:launch(project,sessionId,repair,role,control),onProgress:update=>{Object.assign(run,update);publish()},
          onFinding(input,native) {
            control.throwIfAborted()
            const judgment=normalizeAssessment({...input,references:(Array.isArray(input?.references)?input.references:[]).filter(ref=>ref?.side==='after'),duplicates:[],contradicts:[]},role,byId,ranges,native)
            if(!judgment.value)return {accepted:false,reason:judgment.error}
            votes.set(judgment.value.findingId,judgment.value);run.assessed=votes.size
            record.votes=[...record.votes.filter(vote=>vote.role!==role||vote.findingId!==judgment.value.findingId),judgment.value];publish()
            return {accepted:true,findingId:judgment.value.findingId}
          }})
        Object.assign(run,result,{status:votes.size===candidates.length?'completed':'partial',endedAt:Date.now()})
      }catch(error){Object.assign(run,{status:control.aborted?'aborted':'error',error:message(error),endedAt:Date.now()})}
      partial ||= run.status!=='completed';publish()
    }
    if(candidates.length){await Promise.all(roles.map(role=>assess(role,'verification')));control.throwIfAborted();await assess('lead','verification-lead');control.throwIfAborted()}
    const grouped=Map.groupBy(record.votes,vote=>vote.findingId)
    const outcomes=record.issues.filter(issue=>!record.decisions||selectedIds.has(issue.id)).map(issue=>{
      if(!selectedIds.has(issue.id))return {id:issue.id,status:'unverified',reason:'No changed source in the captured dependency chain.',counts:{confirm:0,reject:0,uncertain:0}}
      const votes=grouped.get(issue.id)??[],counts={confirm:0,reject:0,uncertain:0}
      for(const vote of votes)counts[vote.verdict]++
      const lead=votes.find(vote=>vote.role==='lead')?.verdict
      const status=lead==='reject'&&counts.reject>=2&&counts.reject>counts.confirm?'verified-fixed':
        lead==='confirm'&&counts.confirm>=2&&counts.confirm>counts.reject?'still-present':counts.confirm&&counts.reject?'disputed':'unverified'
      return {id:issue.id,status,counts}
    })
    return {outcomes,partial}
  }
  function registerIssues(job,review,report,issues) {
    if(!issues.length)return 0
    const assessments=Map.groupBy(report.assessments??[],vote=>vote.findingId)
    if(!job.sources.has(review.id)){
      const repairIds=new Map(report.candidates.map(finding=>[finding.id,finding.repairId]))
      job.sources.set(review.id,{review,report,repairIds})
    }
    let added=0
    for(const issue of issues)if(!job.pending.has(issue.id)&&!job.resolved.has(issue.id)){
      job.pending.set(issue.id,{...issue,originReviewId:review.id,originReportId:report.id,assessments:issue.members.flatMap(finding=>assessments.get(finding.id)??[])})
      added++
    }
    return added
  }
  function publish(job) {
    const record=job.record,round=record.rounds.at(-1)
    record.pendingConfirmed=job.pending.size
    record.verifiedConfirmed=job.resolved.size
    record.totalConfirmed=job.pending.size+job.resolved.size
    record.pendingIssues=[...job.pending.values()].map(briefIssue)
    if(record.status==='running'&&round?.status==='running')record.phase=round.phase
    save(job.db,record)
  }
  function assertCurrentReports(job) {
    const expected=Map.groupBy([...job.pending.values()],issue=>issue.originReviewId)
    for(const [id,source] of job.sources){
      const latest=consensus.latest(job.db,source.review),raw=consensus.raw(job.db,source.review)
      // Resolution metadata written by this workflow does not change the
      // captured evidence against which the original report was adjudicated.
      const candidates=raw.filter(finding=>finding.contextReviewId===id&&Object.hasOwn(reviewers,finding.role)).map(finding=>{
        if(finding.repairId!==job.record.id)return finding
        const {repairId,...original}=finding
        if(source.repairIds.get(finding.id)!==undefined)original.repairId=source.repairIds.get(finding.id)
        return original
      })
      const actual=finalIssues(latest,raw).map(issue=>issue.id).sort()
      const pending=(expected.get(id)??[]).map(issue=>issue.id).sort()
      if(latest?.id!==source.report.id||!latest.applied||findingRevision(candidates)!==source.report.revision||actual.join()!==pending.join())throw new Error('The confirmed findings changed during repair. Start again from the current final report.')
    }
  }
  async function fixerEvidence({job,project,review,baseline,issues,control}) {
    const evidenceRecords=[],allowed=new Set(),contexts=new Set(),origins=Map.groupBy(issues,issue=>issue.originReviewId)
    const append=(evidence,originReviewId,current)=>{
      for(const item of recordsOf(evidence))evidenceRecords.push({...item,reviewFile:evidence.path,originReviewId,currentSource:current})
      if(current){
        contexts.add(evidence.path)
        for(const block of evidence.dependencyContext.sources)if(block.phases.includes('after'))allowed.add(block.path)
        allowed.add(evidence.path)
      }
    }
    for(const [originId,group] of origins){
      const origin=await loadSnapshot(project,job.db,originId)
      const paths=new Set(group.flatMap(issue=>issue.members.map(finding=>finding.path)))
      for(const path of paths){
        const evidence=await loadEvidence(project,job.db,origin,path,control)
        append(evidence,originId,originId===review.id)
      }
    }
    const livePaths=new Set(issues.flatMap(issue=>issue.members.map(finding=>finding.path)))
    for(const issue of issues){
      for(const finding of issue.members)for(const ref of finding.related??[])if(ref.side==='after'&&baseline.entries.get(ref.path)?.digest)livePaths.add(ref.path)
      for(const assessment of issue.assessments??[])for(const ref of assessment.references??[])if(ref.side==='after'&&baseline.entries.get(ref.path)?.digest)livePaths.add(ref.path)
    }
    // Earlier findings remain anchored to their original reports. Supply an
    // independent exact view of today's source and dependency graph as well.
    const currentGraph={before:review.after,after:review.after,complete:review.complete}
    for(const path of livePaths){
      if(contexts.has(path))continue
      const file={path,status:'modified',symbols:[]}
      const dependencyContext=await collectReviewContext(currentGraph,file,[],(_side,sourcePath)=>capturedText(baseline,sourcePath,control),control)
      append({path,base:review.head,head:review.head,diff:[],symbols:[],dependencyContext,requirements:'Current captured source for outstanding confirmed findings.',repairValidation:review.validation??null},review.id,true)
    }
    return {evidenceRecords,allowed}
  }
  async function releaseCaptures(...captures){
    await Promise.allSettled(captures.filter(Boolean).map(snapshot=>rm(snapshot.directory,{recursive:true,force:true})))
  }
  async function prepareRound({job,project,review,sessionId,control}) {
    const {db,record}=job,issues=job.selected.map(id=>job.pending.get(id))
    const round={number:record.rounds.length+1,sourceReviewId:review.id,fixerSessionId:sessionId,status:'running',phase:'preflight',issues,startedAt:Date.now(),applied:false,changes:[],verifiers:[],votes:[],outcomes:[]}
    record.rounds.push(round);job.reviewIds.add(review.id);job.sessions.add(sessionId)
    const update=()=>publish(job)
    let baseline
    update()
    try {
      control.throwIfAborted();assertCurrentReports(job)
      baseline=await captureReviewWorkspace(project.root,control)
      if(baseline.fingerprint!==review.workFingerprint)throw new Error('The working tree changed since the final review. Compare and review the current source first.')
      round.beforeFingerprint=baseline.fingerprint
      const {evidenceRecords,allowed}=await fixerEvidence({job,project,review,baseline,issues,control})
      // Declined proposals never ran. Do not ascribe the validation of an
      // accepted patch to another proposal from the same round or file.
      const previousAttempts=[]
      for(const previous of record.rounds.slice(0,-1)){
        if(!previous.applied)continue
        for(const finding of previous.fixer?.items??[]){
          if(!job.selected.includes(finding.id))continue
          const changedPaths=previous.changes.filter(change=>change.issueIds?.includes(finding.id)).map(change=>change.path)
          if(!changedPaths.length)continue
          const {validation}=previous
          previousAttempts.push({type:'previous-repair-attempt',cycle:previous.number,issueId:finding.id,fixer:finding,changedPaths,
            verification:previous.outcomes.find(outcome=>outcome.id===finding.id),
            validation:validation?{fingerprint:validation.fingerprint,status:validation.status,testStatus:validation.testStatus}:null})
        }
      }
      round.phase='fixing';round.fixer={status:'starting',startedAt:Date.now()};update()
      const fixed=await nativeReview.fix({project,sessionId,signal:control,launch:launch(project,sessionId,review,'fixer',control),
        makeFixAssignment:(budget,onProgress)=>createFixAssignment({baseline,issues,records:[...previousAttempts,...evidenceRecords],allowedPaths:[...allowed],signal:control,budget,onProgress}),
        onProgress:progress=>{Object.assign(round.fixer,progress);update()}})
      const {changes,...fixResult}=fixed
      Object.assign(round.fixer,fixResult,{status:'completed',endedAt:Date.now()});update()
      if(!changes.length){round.status=record.status='needs-review';round.error=record.error='The fixer produced no applicable changes. Confirmed findings remain open.';return null}
      control.throwIfAborted();assertCurrentReports(job)
      const {validationScenarios,validationScenarioError}=job.originalReview
      const draft={changes:changes.map(({path,before,edits})=>({path,before,edits})),validationScenarios,validationScenarioError}
      round.proposals=proposalsFor(round,draft)
      const body=encodeDraft(draft)
      db.exec('BEGIN IMMEDIATE')
      try{
        db.prepare('INSERT INTO review_fix_drafts VALUES(?,?,?)').run(record.id,round.number,body)
        round.phase=round.status=record.phase=record.status='awaiting-approval'
        update()
        db.exec('COMMIT')
      }catch(error){db.exec('ROLLBACK');throw error}
    }catch(error){
      round.status=control.aborted?'aborted':'error';round.error=message(error)
      if(['running','starting'].includes(round.fixer?.status))Object.assign(round.fixer,{status:round.status,error:round.error,endedAt:Date.now()})
      throw error
    }finally{
      if(round.status!=='awaiting-approval'){round.phase='finished';round.endedAt=Date.now()}
      await releaseCaptures(baseline);update()
    }
  }
  async function applyRound({job,project,review,sessionId,control,changes}){
    const {db,record}=job,round=record.rounds.at(-1),update=()=>publish(job)
    let baseline,terminal
    try{
      baseline=await captureReviewWorkspace(project.root,control)
      if(baseline.fingerprint!==round.beforeFingerprint)throw new Error('The working tree changed since the preview. Review the current source before applying fixes.')
      control.throwIfAborted();assertCurrentReports(job)
      round.phase='applying';update()
      round.changes=await applyFixChanges(project.root,changes,control);round.applied=true;record.applied=true;update()
      terminal=await captureReviewWorkspace(project.root,control)
      round.externalChanges=snapshotChanges(baseline,terminal,round.changes)
      const patch=await buildReviewSnapshot({root:project.root,binary,base:'HEAD',head:'work',baseline,terminal,sourceDirectory:sourceDirectory(project)},control)
      patch.repair={sourceReviewId:review.id,repairId:record.id}
      if(review.task)patch.task={...review.task}
      if(validateRepair){
        round.phase='validating';update()
        const attest=async()=>{
          const captured=await captureReviewWorkspace(project.root,control)
          try{return captured.fingerprint===terminal.fingerprint}finally{await releaseCaptures(captured)}
        }
        try{round.validation=await validateRepair({project,sessionId,patch,originalReview:job.originalReview,terminal,changedPaths:[...new Set([...job.originalReview.files.map(file=>file.path),...record.rounds.flatMap(item=>item.changes.map(change=>change.path))])],previousTests:record.rounds.slice(0,-1).flatMap(item=>item.validation?.tests??[]),signal:control,attest,progress:progress=>{round.validationProgress=progress;update()}})}
        catch(error){control.throwIfAborted();round.validation={version:1,fingerprint:digest(['validation-error',terminal.fingerprint]),sourceFingerprint:terminal.fingerprint,status:'unknown',testStatus:'unknown',workspaceStable:false,tests:[],evals:[],scenarios:[],error:'Repair validation could not be completed.'}}
        patch.validation=round.validation
        // The captured artifact and its validation evidence belong to this
        // particular round, even if an earlier patch had identical source.
        patch.id=digest([patch.id,record.id,round.number,patch.validation.fingerprint])
        patch.validationScenarios=job.originalReview.validationScenarios??[];patch.validationScenarioError=job.originalReview.validationScenarioError??null;patch.validationRunners=job.originalReview.validationRunners??[]
        update()
      }
      job.reviewIds.add(patch.id)
      await saveSnapshot(patch,project,db)
      round.repairReviewId=patch.id
      const changedPaths=new Set(patch.files.map(file=>file.path))
      const targetIssues=round.issues.filter(issue=>round.targetIds.includes(issue.id))
      const planned=planReview(patch,{smart:true}),needed=new Set(planned.files.flatMap(file=>file.roles))
      for(const issue of targetIssues)for(const member of issue.members)needed.add(member.role)
      const previousRoles=[...new Set(targetIssues.flatMap(issue=>job.sources.get(issue.originReviewId).report.coverage.roles))].filter(role=>Object.hasOwn(reviewers,role)),roles=previousRoles.filter(role=>needed.has(role))
      for(const role of previousRoles)if(roles.length<2&&!roles.includes(role))roles.push(role)
      for(const role of ['logic','tests'])if(roles.length<2&&!roles.includes(role))roles.push(role)
      round.verificationScope={total:round.issues.length,selected:targetIssues.length,skipped:round.issues.length-targetIssues.length,roles,changedFiles:[...changedPaths]}
      round.status=record.status='awaiting-review'
      round.phase='awaiting-review';round.remainingAfter=job.pending.size
      round.fixedAt=Date.now()
    }catch(error){
      if(error.appliedPaths?.length){round.applied=true;record.applied=true;round.partialWrites=error.appliedPaths}
      round.status=control.aborted?'aborted':'error';round.error=message(error)
      throw error
    }finally{
      if(round.status!=='awaiting-review'){round.phase='finished';round.endedAt=Date.now()}
      await releaseCaptures(baseline,terminal);update()
    }
  }
  function resolveVerified(job,round) {
    const verified=new Set(round.outcomes.filter(item=>item.status==='verified-fixed').map(item=>item.id))
    const ids=new Set(round.issues.filter(issue=>verified.has(issue.id)).flatMap(issue=>issue.members.map(finding=>finding.id)))
    const raw=[...job.sources.values()].flatMap(source=>consensus.raw(job.db,source.review)),updates=job.db.prepare('UPDATE findings SET body=? WHERE id=?')
    job.db.exec('BEGIN IMMEDIATE')
    try{for(const finding of raw.filter(finding=>ids.has(finding.id)&&finding.state==='open'))updates.run(JSON.stringify({...finding,state:'resolved',updatedAt:Date.now(),repairId:job.record.id}),finding.id);job.db.exec('COMMIT')}
    catch(error){job.db.exec('ROLLBACK');throw error}
    round.resolvedIds=[...verified]
    for(const id of verified){job.pending.delete(id);job.resolved.add(id)}
    return verified.size
  }
  async function checkRound({job,project,prepared,sessionId,control,progress}) {
    const {record,db}=job,{round,patch,roles,targetIssues}=prepared
    const update=()=>publish(job)
    let finalCapture
    try{
      progress({phase:'verification'})
      const verificationResult=await verification({project,sessionId,repair:patch,record:round,control,publish:update,roles,targetIssues})
      round.outcomes=verificationResult.outcomes;round.phase='regression-review';update()
      progress({phase:'regression-review'})
      round.regression=await reviewPatch({project,sessionId,review:patch,roles,signal:control,progress});update()
      finalCapture=await captureReviewWorkspace(project.root,control)
      round.workspaceStable=finalCapture.fingerprint===patch.workFingerprint&&!round.externalChanges.length&&round.validation?.workspaceStable!==false
      let reportCurrent=true
      try{assertCurrentReports(job)}catch(error){reportCurrent=false;round.error=message(error)}
      const repeated=record.rounds.some(item=>item.beforeFingerprint===patch.workFingerprint)
      // Returning to a state that already contained unresolved findings is
      // not proof of convergence, even when a reviewer changes its opinion.
      if(round.workspaceStable&&reportCurrent&&!verificationResult.partial&&!repeated)round.verified=resolveVerified(job,round)
      else {
        const reason=repeated?'The repair returned to a previously reviewed workspace state.':
          verificationResult.partial?'Verification was incomplete.':'The workspace or report changed.'
        verificationResult.outcomes=round.outcomes=round.outcomes.map(outcome=>outcome.status==='verified-fixed'?{...outcome,status:'unverified',reason}:outcome)
      }
      const patchReport=consensus.latest(db,patch)
      round.newConfirmed=registerIssues(job,patch,patchReport,finalIssues(patchReport,consensus.raw(db,patch)))
      round.remainingAfter=job.pending.size
      const complete=!verificationResult.partial&&round.regression.complete
      if(!round.workspaceStable||!reportCurrent){record.status='needs-review';record.error=round.error??'The workspace changed during verification. Review the current source before applying more fixes.'}
      else if(!complete){record.status='needs-review';record.error='Verification or regression analysis was incomplete. The review cannot be marked clean.'}
      else if(!job.pending.size){
        const validationPending=round.validation&&round.validation.status!=='pass'
        record.status=round.regression.openFindings||validationPending?'needs-review':'completed'
        if(validationPending)record.error='All confirmed findings are verified fixed, but repair tests or evals failed or could not be verified.'
        else if(round.regression.openFindings)record.error='All confirmed findings are verified fixed. Other review findings still need assessment.'
      }
      else {
        record.status='needs-review'
        if(repeated)record.error='The fixer returned to an already reviewed workspace state. Confirmed findings remain open.'
      }
      round.status=record.status==='completed'||complete&&round.workspaceStable&&reportCurrent?'completed':'needs-review'
      return {status:complete?'completed':'partial',verificationResult,regression:round.regression,reportId:round.regression.reportId,counts:round.regression.counts,remainingConfirmed:job.pending.size,verifiedConfirmed:job.resolved.size,validation:round.validation??null}
    }finally{round.phase='finished';round.endedAt=Date.now();await releaseCaptures(finalCapture);update()}
  }
  function createJob(db,project,review,sessionId,record,sources) {
    const reviewIds=new Set([review.id,record.reviewId,...record.rounds.map(round=>round.repairReviewId).filter(Boolean)])
    const resolved=new Set(record.rounds.flatMap(round=>round.resolvedIds??[]))
    for(const source of sources)for(const issue of source.issues)resolved.delete(issue.id)
    const job={db,reviewIds,sessions:new Set([sessionId]),controller:new AbortController(),record,sources:new Map(),pending:new Map(),resolved}
    for(const source of sources)registerIssues(job,source.review,source.report,source.issues)
    record.status='running';delete record.error;delete record.endedAt
    active.set(project.id,job)
    return job
  }
  function run(job,project,work) {
    const control=AbortSignal.any([job.controller.signal,lifetime.signal]),{record}=job
    job.work=work(control).catch(error=>{
      const round=record.rounds.at(-1),retry=round?.status==='running'&&round.repairReviewId&&!round.regression
      if(round?.revisingId)return revisionFailed(record,round,control.aborted?'aborted':'error',control.aborted?'Revision cancelled. Your previous preview and comments are still available.':message(error))
      record.status=retry?'awaiting-review':control.aborted?'aborted':'error'
      record.error=message(error)
      if(round?.status==='running'){round.status=record.status;round.error=record.error;round.phase=retry?'awaiting-review':'finished'}
    }).finally(()=>{
      active.delete(project.id)
      if(['awaiting-review','awaiting-approval'].includes(record.status))record.phase=record.status
      else{record.phase='finished';record.endedAt=Date.now()}
      publish(job)
    })
  }
  function start({db,project,review,sessionId,reportId,issueIds}) {
    if(active.has(project.id))throw new Error('A repair is already running in this project.')
    const previous=current(db,review)
    if(previous?.status==='awaiting-approval')throw new Error('Accept or discard the proposed fixes first.')
    if(previous?.status==='awaiting-review')throw new Error('Start a re-review of the applied repair first.')
    const admission=eligibility(db,review,previous)
    if(admission.reason)throw new Error(admission.reason)
    if(reportId!==admission.report.id)throw new Error('The final report changed. Select findings from the current report.')
    const allowed=new Set(admission.issues.map(issue=>issue.id))
    if(!Array.isArray(issueIds)||!issueIds.length||new Set(issueIds).size!==issueIds.length||issueIds.some(id=>!allowed.has(id)))
      throw new Error('Select one or more distinct open confirmed findings from the current report.')
    const record=previous?.manual?previous:{id:randomUUID(),manual:true,reviewId:review.id,reportId,startedAt:Date.now(),rounds:[],applied:false}
    const job=createJob(db,project,review,sessionId,record,admission.sources)
    job.selected=[...issueIds]
    record.phase='preflight';publish(job)
    run(job,project,async control=>{
      const baseId=record.rounds.findLast(round=>round.repairReviewId)?.repairReviewId??record.reviewId
      const base=await loadSnapshot(project,db,baseId)
      const original=await loadSnapshot(project,db,record.reviewId)
      job.originalReview=original
      if(captureValidationScenarios){
        const {definitions,error}=await captureValidationScenarios(project,base,original.task?.prompt,control)
        job.originalReview={...original,validationScenarios:definitions,validationScenarioError:error}
      }
      await prepareRound({job,project,review:base,sessionId,control})
    })
  }
  function restoreSources(db,record){
    const sources=[]
    for(const [id,pending] of Map.groupBy(record.pendingIssues,item=>item.originReviewId)){
      const source={id},report=consensus.latest(db,source)
      const issues=finalIssues(report,consensus.raw(db,source))
      if(!report?.applied||pending.some(item=>item.originReportId!==report.id||!issues.some(issue=>issue.id===item.id)))
        throw new Error('The confirmed findings changed. Review the current source again.')
      sources.push({review:source,report,issues})
    }
    return sources
  }
  function pendingDraft(db,project,review,{repairId,roundNumber}){
    if(active.has(project.id))throw new Error('A repair is already running in this project.')
    const record=current(db,review),round=record?.rounds?.at(-1)
    if(!record?.manual||record.id!==repairId||record.status!=='awaiting-approval'||round?.number!==roundNumber)
      throw new Error('Select the latest fix preview awaiting approval.')
    const row=db.prepare('SELECT body FROM review_fix_drafts WHERE repair=? AND round=?').get(repairId,roundNumber)
    if(!row)throw new Error('This fix preview is no longer available.')
    const draft=JSON.parse(row.body)
    return {record,round,draft,body:row.body,token:id=>proposalToken(repairId,roundNumber,draft,id)}
  }
  async function preview({db,project,review,input}){
    const {round,draft,token}=pendingDraft(db,project,review,input)
    const {issueId}=input
    if(!round.proposals.some(proposal=>proposal.id===issueId))throw new Error('Select a finding with a proposed fix.')
    const files=selectFixChanges(draft.changes,[issueId]).map(previewFile)
    if(!files.length)throw new Error('The selected fix has no previewable changes.')
    await loadSnapshot(project,db,round.sourceReviewId)
    const {version,commentVersion,comments}=feedbackFor(draft,issueId)
    return {issueId,sourceReviewId:round.sourceReviewId,files,token:token(issueId),version,commentVersion,comments,...versionInfo(draft,issueId)}
  }
  async function compare({db,project,review,input}){
    const record=current(db,review),{repairId,roundNumber,issueId,fromVersion,toVersion}=input
    const round=record?.rounds?.find(item=>item.number===roundNumber)
    if(!round||record.id!==repairId||!round.proposals?.some(item=>item.id===issueId))
      throw new Error('Select a proposal in this repair.')
    let draft
    if(round.applied&&round.comparisons?.some(item=>item.id===issueId)){
      const row=db.prepare('SELECT body FROM review_fix_versions WHERE repair=? AND round=?').get(repairId,roundNumber)
      if(!row)throw new Error('These proposal versions are unavailable.')
      draft=JSON.parse(row.body)
    }else if(round===record.rounds.at(-1)&&record.status==='awaiting-approval'){
      draft=pendingDraft(db,project,review,input).draft
    }else throw new Error('No versions are available for this proposal.')
    const comparison=compareProposals(draft,issueId,fromVersion,toVersion)
    await loadSnapshot(project,db,round.sourceReviewId)
    return {...comparison,sourceReviewId:round.sourceReviewId}
  }
  function editableDraft(db,project,review,input) {
    const pending=pendingDraft(db,project,review,input)
    if(!pending.round.proposals.some(proposal=>proposal.id===input.issueId)||input.token!==pending.token(input.issueId))
      throw new Error('This fix preview changed. Reopen the current proposal before sending feedback.')
    return pending
  }
  // Commit feedback and the summary together. A delayed native response
  // cannot replace a different draft or a proposal that was already applied.
  function updateDraft(db,{record,round,body},draft,updates={}) {
    const next={...round,...updates,phase:'awaiting-approval',status:'awaiting-approval'}
    delete next.revisingId
    next.proposals=proposalsFor(next,draft)
    const workflow={...record,phase:next.phase,status:next.status,rounds:[...record.rounds.slice(0,-1),next]}
    delete workflow.error
    const encoded=encodeDraft(draft)
    db.exec('BEGIN IMMEDIATE')
    try {
      const saved=db.prepare('UPDATE review_fix_drafts SET body=? WHERE repair=? AND round=? AND body=?')
        .run(encoded,record.id,round.number,body)
      if(!saved.changes)throw new Error('The fix preview changed while updating it. Reopen the proposal.')
      save(db,workflow)
      db.exec('COMMIT')
    }catch(error){db.exec('ROLLBACK');throw error}
    Object.assign(record,workflow)
    delete record.error
  }
  function comment({db,project,review,input}){
    const pending=editableDraft(db,project,review,input)
    const draft=changeComment(pending.draft,input)
    updateDraft(db,pending,draft)
    const {version,commentVersion,comments}=feedbackFor(draft,input.issueId)
    return {version,commentVersion,comments,token:proposalToken(input.repairId,input.roundNumber,draft,input.issueId)}
  }
  function revise({db,project,review,sessionId,input}) {
    const pending=editableDraft(db,project,review,input)
    const {record,round,draft}=pending,{issueId}=input
    const feedback=revisionEvidence(draft,issueId)
    const issue=round.issues.find(item=>item.id===issueId)
    const job=createJob(db,project,review,sessionId,record,restoreSources(db,record))
    round.status='running';round.phase='revising';round.revisingId=issueId
    round.revisionFixer={issueId,status:'starting',startedAt:Date.now()}
    publish(job)
    run(job,project,async control=>{
      let baseline
      try{
        const base=await loadSnapshot(project,db,round.sourceReviewId)
        assertCurrentReports(job)
        baseline=await captureReviewWorkspace(project.root,control)
        if(baseline.fingerprint!==round.beforeFingerprint)throw new Error('The working tree changed since the preview. Review the current source before requesting a revision.')
        const {allowed,evidenceRecords}=await fixerEvidence({job,project,review:base,baseline,issues:[issue],control})
        // The first assignment may have edited a dependency shared by
        // multiple findings. Keep the prior proposal's own files in scope.
        for(const entry of feedback)if(entry.type==='prior-fix')allowed.add(entry.path)
        const {changes,responses,...result}=await nativeReview.fix({project,sessionId,signal:control,launch:launch(project,sessionId,base,'fixer',control),
          makeFixAssignment:(budget,onProgress)=>createFixAssignment({baseline,issues:[issue],records:[...feedback,...evidenceRecords],allowedPaths:[...allowed],signal:control,budget,onProgress}),
          onProgress:progress=>{Object.assign(round.revisionFixer,progress);publish(job)}})
        await releaseCaptures(baseline);baseline=null
        control.throwIfAborted();assertCurrentReports(job)
        const item=result.items?.find(item=>item.id===issueId)
        if(item?.status!=='addressed'||!changes?.length)throw new Error(item?.reason||'Fixer could not revise the proposal. The previous preview is still available.')
        const revised=revisedDraft(draft,issueId,changes,result.summary||item.reason,responses)
        const fixer={...round.fixer,items:round.fixer.items.map(previous=>previous.id===issueId?item:previous)}
        const revisionFixer={...round.revisionFixer,...result,status:'completed',endedAt:Date.now()}
        updateDraft(db,pending,revised,{fixer,revisionFixer})
      }finally{await releaseCaptures(baseline)}
    })
  }
  function decide({db,project,review,sessionId,input}){
    const {record,round,draft,token,body}=pendingDraft(db,project,review,input)
    const pending=new Set(round.proposals.map(item=>item.id))
    if(!Array.isArray(input.decisions)||input.decisions.length!==pending.size)
      throw new Error('Accept or reject each proposed fix.')
    const decisions=input.decisions.map(item=>{
      if(!pending.delete(item?.id)||!['accept','reject'].includes(item.decision))
        throw new Error('Choose exactly one decision per proposed fix.')
      if(item.decision==='accept'&&item.token!==token(item.id))throw new Error('Open the current preview of each fix before accepting it.')
      return {id:item.id,decision:item.decision}
    })
    const accepted=decisions.filter(item=>item.decision==='accept').map(item=>item.id)
    const sources=accepted.length?restoreSources(db,record):[]
    const changes=accepted.length?selectFixChanges(draft.changes,accepted):[]
    if(accepted.some(id=>!changes.some(file=>file.issues.includes(id))))throw new Error('The chosen fixes no longer match their previews.')
    const archive=comparisonArchive(draft,accepted)

    // Claim a draft exactly once, including across simultaneous requests from
    // different Harness tabs. Discarding never needs a valid workspace.
    db.exec('BEGIN IMMEDIATE')
    try{
      const deleted=db.prepare('DELETE FROM review_fix_drafts WHERE repair=? AND round=? AND body=?').run(record.id,round.number,body)
      if(!deleted.changes)throw new Error('This preview was already decided.')
      if(archive){
        db.prepare('INSERT INTO review_fix_versions VALUES(?,?,?)').run(record.id,round.number,encodeDraft(archive))
        round.comparisons=archive.feedback.map(({id})=>{
          const {title,path}=round.proposals.find(proposal=>proposal.id===id)
          return {id,title,path,versions:versionInfo(archive,id).versions}
        })
      }
      round.decisions=decisions;round.targetIds=accepted
      round.status=record.status=accepted.length?'running':'discarded'
      round.phase=record.phase=accepted.length?'preflight':'finished'
      if(!accepted.length){
        round.endedAt=record.endedAt=Date.now()
        round.remainingAfter=record.pendingConfirmed
      }
      save(db,record)
      db.exec('COMMIT')
    }catch(error){db.exec('ROLLBACK');throw error}
    if(!accepted.length)return
    const job=createJob(db,project,review,sessionId,record,sources)
    run(job,project,async control=>{
      const base=await loadSnapshot(project,db,round.sourceReviewId)
      const original=await loadSnapshot(project,db,record.reviewId)
      job.originalReview={...original,validationScenarios:draft.validationScenarios,validationScenarioError:draft.validationScenarioError}
      await applyRound({job,project,review:base,sessionId,control,changes})
    })
  }
  async function reReview({db,project,review,sessionId,repairId,roundNumber}) {
    if(active.has(project.id))throw new Error('A repair is already running in this project.')
    const record=current(db,review),round=record?.rounds?.at(-1)
    if(!record?.manual||record.id!==repairId||record.status!=='awaiting-review'||!round?.repairReviewId||round.number!==roundNumber)
      throw new Error('Select the latest applied repair awaiting review.')
    if(!runReviewCycle)throw new Error('Native separate review tasks are unavailable.')
    const sources=restoreSources(db,record)
    const job=createJob(db,project,review,sessionId,record,sources)
    round.status='running';round.phase='verifying';round.verifiers=[];round.votes=[];round.outcomes=[]
    delete round.error;delete round.reReviewTask
    publish(job)
    const scheduled=Promise.withResolvers()
    run(job,project,async control=>{
      const base=await loadSnapshot(project,db,round.sourceReviewId)
      const patch=await loadSnapshot(project,db,round.repairReviewId)
      control.throwIfAborted();assertCurrentReports(job)
      const prepared={round,patch,roles:round.verificationScope.roles,targetIssues:round.issues.filter(issue=>round.targetIds.includes(issue.id))}
      const cycle=await runReviewCycle({db,project,review:base,repair:patch,sessionId,signal:control,
        execute:({sessionId,signal,progress})=>checkRound({job,project,prepared,sessionId,control:signal,progress}),
        onUpdate:task=>{
          round.reReviewTask={cycleId:task.cycleId,cycleNumber:task.cycleNumber,reviewSessionId:task.reviewSessionId,status:task.status,error:task.error??null}
          if(task.reviewSessionId)job.sessions.add(task.reviewSessionId)
          publish(job)
        }})
      if(cycle.record.reviewSessionId&&!['error','aborted'].includes(cycle.record.status))scheduled.resolve()
      const outcome=await cycle.completion
      if(!outcome.verificationResult||!outcome.regression)throw new Error(outcome.error??'The separate repair review did not finish.')
      round.regression.reviewSessionId=cycle.record.reviewSessionId
    })
    await Promise.race([scheduled.promise,job.work])
    if(!round.reReviewTask?.reviewSessionId||record.status==='awaiting-review')throw new Error(record.error??'Could not start the new review task.')
  }
  return {view,start,preview,compare,comment,revise,decide,reReview,hasPendingRepair:(db,review)=>{
    const record=current(db,review)
    return ['awaiting-review','awaiting-approval'].includes(record?.status)||record?.phase==='revising'
  },
    isRunning:project=>active.has(project.id),hasActiveSnapshot(projectId,reviewId){return active.get(projectId)?.reviewIds.has(reviewId)},cancel(project,review,sessionId){
    const job=active.get(project.id)
    if(!job||!job.sessions.has(sessionId)||!job.reviewIds.has(review.id))throw new Error('No cancellable repair in this conversation.')
    job.controller.abort()
  },async dispose(){lifetime.abort();await Promise.allSettled([...active.values()].map(job=>job.work))}}
}
