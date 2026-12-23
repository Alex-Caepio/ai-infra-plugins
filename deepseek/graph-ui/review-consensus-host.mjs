import { randomUUID } from 'node:crypto'
import { recordsOf, reviewers } from './review-model.mjs'
import { consolidatedFindings, evidenceRanges, findingRevision, normalizeAssessment, reconcileFindings } from './review-consensus.mjs'

export const consensusSchema = `CREATE TABLE IF NOT EXISTS review_consensus(id TEXT PRIMARY KEY,review TEXT,started INTEGER,body TEXT);
  CREATE INDEX IF NOT EXISTS consensus_review ON review_consensus(review,started);
  CREATE TABLE IF NOT EXISTS review_peer_assessments(report TEXT,role TEXT,finding TEXT,body TEXT,PRIMARY KEY(report,role,finding));`

export function createReviewConsensus({nativeReview,launchReviewer,loadEvidence}) {
  const cache=new WeakMap(), queues=new Map(), lifetime=new AbortController()
  const keyOf=(project,review)=>project.id+':'+review.id
  function reports(db) {
    if (!cache.has(db)) cache.set(db,new Map())
    return cache.get(db)
  }
  function raw(db,review) {
    return db.prepare(`SELECT f.body FROM file_versions v JOIN findings f ON f.fingerprint=v.fingerprint
      WHERE v.review=? AND (json_extract(f.body,'$.contextReviewId') IS NULL OR json_extract(f.body,'$.contextReviewId')=v.review)`)
      .all(review.id).map(row=>JSON.parse(row.body))
  }
  const candidatesOf=(db,review)=>raw(db,review).filter(finding=>finding.contextReviewId===review.id&&Object.hasOwn(reviewers,finding.role))
  function save(db,report) {
    db.prepare('INSERT INTO review_consensus VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(report.id,report.reviewId,report.startedAt,JSON.stringify(report))
    reports(db).set(report.reviewId,report)
  }
  function latest(db,review) {
    if (reports(db).has(review.id)) return reports(db).get(review.id)
    const stored=db.prepare('SELECT body FROM review_consensus WHERE review=? ORDER BY started DESC,rowid DESC LIMIT 1').get(review.id)
    const report=stored?JSON.parse(stored.body):null
    if (report?.status==='running') {
      report.status='interrupted';report.applied=false;report.error='Peer review was interrupted.';save(db,report)
    } else reports(db).set(review.id,report)
    return report
  }
  function invalidate(db,review) {
    const report=latest(db,review)
    if (!report||report.status==='stale'||report.status==='running'&&report.invalidated) return
    if (report.status==='running') report.invalidated=true
    else { report.status='stale';report.applied=false }
    save(db,report)
  }
  function effective(db,review,findings=raw(db,review)) { return consolidatedFindings(findings,latest(db,review)) }
  function summary(db,review) {
    const report=latest(db,review)
    if (!report) return null
    const {id,status,phase,coverage,runs,counts,error,startedAt,endedAt,applied}=report
    return {id,status,phase,coverage,runs,counts,error,startedAt,endedAt,applied}
  }
  function getReport(db,review,id) {
    const report=id==null?latest(db,review):JSON.parse(db.prepare('SELECT body FROM review_consensus WHERE id=? AND review=?').get(id,review.id)?.body??'null')
    const findings=raw(db,review), byId=new Map(findings.map(finding=>[finding.id,finding]))
    const human=findings.filter(finding=>(!Object.hasOwn(reviewers,finding.role)||finding.contextReviewId!==review.id)&&finding.state==='open')
    const candidateCount=findings.filter(finding=>Object.hasOwn(reviewers,finding.role)&&finding.contextReviewId===review.id).length
    const history=db.prepare('SELECT id,started,json_extract(body,\'$.status\') AS status,json_extract(body,\'$.counts.unique\') AS uniqueFindings FROM review_consensus WHERE review=? ORDER BY started DESC,rowid DESC LIMIT 50').all(review.id)
    if (!report) return {report:null,human,history,candidateCount}
    const groups=(report.groups??[]).map(group=>({...group,state:group.members.some(id=>byId.get(id)?.state==='open')?'open':byId.get(group.primary)?.state??'resolved'}))
    const active=groups.filter(group=>group.state==='open')
    const recommendation=!report.applied?'pending':human.length||active.some(g=>g.status==='confirmed')?'needs-changes':
      report.status!=='completed'||report.coverage.reviewedFiles<report.coverage.totalFiles||active.some(g=>g.status!=='rejected')?'needs-review':'no-confirmed-findings'
    const savedAssessments=db.prepare('SELECT body FROM review_peer_assessments WHERE report=? ORDER BY role,finding').all(report.id).map(row=>JSON.parse(row.body))
    return {report:{...report,groups,recommendation,assessments:savedAssessments.length?savedAssessments:report.assessments},human,history,candidateCount}
  }
  function coverageOf(db,review) {
    const runs=db.prepare('SELECT fingerprint,body FROM reviewer_context_runs WHERE review=?').all(review.id).map(row=>({fingerprint:row.fingerprint,...JSON.parse(row.body)}))
    const complete=runs.filter(run=>['completed','cached'].includes(run.status)&&!run.error)
    return {roles:[...new Set(complete.map(run=>run.role))].filter(role=>Object.hasOwn(reviewers,role)).sort(),reviewedFiles:new Set(complete.map(run=>run.fingerprint)).size,
      totalFiles:review.files.length,independentRuns:runs.length,partialRuns:runs.filter(run=>run.error||run.partial).length}
  }
  async function reconcile({db,project,review,sessionId,signal,evidenceCache=new Map()}) {
    const control=AbortSignal.any([signal,lifetime.signal]);control.throwIfAborted()
    const candidates=candidatesOf(db,review), byId=new Map(candidates.map(finding=>[finding.id,finding]))
    const report={id:randomUUID(),reviewId:review.id,revision:findingRevision(candidates),status:'running',phase:'peer-review',startedAt:Date.now(),
      coverage:coverageOf(db,review),candidates,runs:[],assessments:[],applied:false}
    save(db,report)
    let partial=report.coverage.partialRuns>0||report.coverage.reviewedFiles<report.coverage.totalFiles
    try {
      if (candidates.length&&nativeReview?.assess) {
        const evidences=[]
        for (const path of new Set(candidates.map(finding=>finding.path))) {
          control.throwIfAborted()
          evidences.push(evidenceCache.get(path)??await loadEvidence(project,db,review,path,control))
        }
        const ranges=evidenceRanges(evidences), evidenceRecords=[], sharedSources=new Map()
        for (const evidence of evidences) for (const record of recordsOf(evidence)) {
          if (record.type==='source-block') {
            const previous=sharedSources.get(record.id)
            if (previous) { previous.phases=[...new Set([...previous.phases,...record.phases])];previous.reviewFiles.push(evidence.path);continue }
            const source={...record,reviewFiles:[evidence.path]};sharedSources.set(record.id,source);evidenceRecords.push(source)
          } else evidenceRecords.push({...record,reviewFile:evidence.path})
        }
        const evidence={path:'Code Review',base:review.base,head:review.head,diff:[],dependencyContext:{stats:{files:evidences.length},phases:[],sources:[]}}
        partial ||= evidences.some(item=>!item.dependencyContext.stats.complete)
        async function assess(role,phase) {
          const required=candidates.filter(finding=>finding.role!==role)
          if (!required.length) return
          const run={role,phase,status:'starting',expected:required.length,assessed:0,startedAt:Date.now()}
          report.runs.push(run);save(db,report)
          const assessments=new Map(), assigned=new Set(required.map(finding=>finding.id))
          const records=[...candidates.map(finding=>({type:'review-finding',mustAssess:assigned.has(finding.id),finding})),
            ...(phase==='lead'?report.assessments.map(assessment=>({type:'peer-assessment',assessment})):[]),...evidenceRecords]
          try {
            const result=await nativeReview.assess({project,sessionId,role,phase,evidence,records,assignment:role,requiredIds:[...assigned],signal:control,
              launch:(childId,start)=>launchReviewer?launchReviewer({project,sessionId,review,role,childId,signal:control},start):start(),
              onProgress:update=>{Object.assign(run,update);save(db,report)},
              onFinding(item,native) {
                control.throwIfAborted()
                const accepted=normalizeAssessment(item,role,byId,ranges,native)
                if (!accepted.value) return {accepted:false,reason:accepted.error}
                assessments.set(accepted.value.findingId,accepted.value)
                db.prepare('INSERT OR REPLACE INTO review_peer_assessments VALUES(?,?,?,?)').run(report.id,role,accepted.value.findingId,JSON.stringify(accepted.value))
                run.assessed=assessments.size
                return {accepted:true,findingId:accepted.value.findingId}
              },
            })
            Object.assign(run,result,{status:assessments.size===required.length?'completed':'partial',endedAt:Date.now()})
            if (run.status==='partial') run.error='Some assigned findings did not receive a valid assessment.'
          } catch(error) {
            Object.assign(run,{status:control.aborted?'aborted':'error',error:String(error.message??'Peer reviewer failed.').slice(0,400),endedAt:Date.now()})
          }
          partial ||= run.status!=='completed'
          report.assessments.push(...assessments.values());save(db,report)
        }
        await Promise.all(report.coverage.roles.map(role=>assess(role,'peer')))
        control.throwIfAborted()
        report.phase='reconciliation';save(db,report)
        await assess('lead','lead')
        control.throwIfAborted()
      } else if (candidates.length) partial=true
      const result=reconcileFindings(candidates,report.assessments)
      Object.assign(report,result,{endedAt:Date.now(),phase:'finished'})
      // A concurrently re-reviewed file may have changed the candidate set.
      // Until the queued reconciliation runs, keep every original finding visible.
      if (report.invalidated||findingRevision(candidatesOf(db,review))!==report.revision) {
        report.status='stale';report.applied=false
      } else {
        report.status=partial?'partial':'completed';report.applied=true
      }
      save(db,report)
      return report
    } catch(error) {
      Object.assign(report,{status:control.aborted?'aborted':'error',error:String(error.message??'Consensus failed.').slice(0,400),applied:false,endedAt:Date.now()})
      save(db,report)
      control.throwIfAborted()
      return report
    }
  }
  return {raw,effective,latest,invalidate,summary,getReport,run(args) {
    const key=keyOf(args.project,args.review), previous=queues.get(key)??Promise.resolve()
    const work=previous.catch(()=>{}).then(()=>reconcile(args));queues.set(key,work)
    void work.then(()=>{if(queues.get(key)===work)queues.delete(key)},()=>{if(queues.get(key)===work)queues.delete(key)})
    return work
  },async dispose(){lifetime.abort();await Promise.allSettled([...queues.values()])}}
}
