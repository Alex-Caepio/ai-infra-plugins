import { constants } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mkdir, open, realpath, rm } from 'node:fs/promises'
import { join, relative, isAbsolute, resolve } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { gzip, gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { buildReviewSnapshot, captureReviewWorkspace, lineDiff, reviewPath, reviewSource, reviewSourceSide } from './review-snapshot.mjs'
import { coverageSummary, digest, impactGraph, parseCoverage, reviewGraph } from './review-analysis.mjs'
import { reviewers } from './review-model.mjs'
import { createReviewConsensus, consensusSchema } from './review-consensus-host.mjs'
import { createReviewRepair, repairSchema } from './review-repair-host.mjs'
import { validateRepair, captureRepairScenarios } from './review-validation.mjs'
import { planReview, selectedRoles } from './review-planner.mjs'
import { createReviewCache, dependencyFingerprint, reviewerFingerprint, methodFingerprints, reviewCacheSchema } from './review-cache.mjs'
import { collectReviewContext } from './review-context.mjs'
import { loadPull, publishPull } from './review-github.mjs'
import { createTaskReplay } from './task-replay.js'
import { evaluateGraph } from './graph-eval.mjs'
import { queryCodeIndex } from './code-index.mjs'

const compress = promisify(gzip), decompress = promisify(gunzip), exec = promisify(execFile)
const storageMax = 48 * 1024 * 1024
const stateDirectory = () => join(process.env.GRAPH_MAP_STATE || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'graph-map'), 'code-review')
const severity = new Set(['critical', 'high', 'medium', 'low', 'suggestion'])
const states = ['open', 'resolved', 'dismissed']
const decisions = ['unreviewed', 'reviewed', 'needs-changes', 'skipped']
const string = (value, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const lineNumber = value => Number.isSafeInteger(value) && value >= 1
const localPath = (root, path) => {
  const local = isAbsolute(path ?? '') ? relative(root, path) : path
  return reviewPath(local) ? local : null
}
const checkId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)

async function coverageRead(root, path) {
  if (!reviewPath(path)) throw new Error('Choose a project-relative coverage report.')
  const file = resolve(root, path)
  if (await realpath(file) !== file) throw new Error('Coverage report must be a regular project file.')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Coverage report is too large or unavailable.')
    const text = await handle.readFile('utf8')
    return parseCoverage(text)
  } finally { await handle.close() }
}

function reviewTask({ comparison, batches, report, task, step }) {
  if (!comparison?.available) throw new Error('No recorded task graph is available.')
  let before = comparison.before, after = comparison.after
  if (step != null) {
    const replay = createTaskReplay(comparison, batches)
    if (!Number.isSafeInteger(step) || step < 1 || step >= replay.last) throw new Error('Invalid Replay step.')
    const frame = replay.seek(step)
    before = frame.previous; after = frame.current; batches = [frame.batch]
  }
  const changedPaths = new Set(), beforeFiles = new Set(before.files), afterFiles = new Set(after.files)
  for (const path of before.files) if (!afterFiles.has(path)) changedPaths.add(path)
  for (const path of after.files) if (!beforeFiles.has(path)) changedPaths.add(path)
  for (const batch of batches) {
    for (const site of batch.dependency_changes?.sites ?? []) changedPaths.add(site.source_file)
    for (const path of [...(batch.dependency_changes?.files_added ?? []), ...(batch.dependency_changes?.files_removed ?? [])]) changedPaths.add(path)
  }
  const provenance = new Map()
  for (const action of report?.steps ?? []) {
    if (!action.mutated) continue
    for (const path of action.files ?? []) {
      if (step != null && !action.links?.some(link => link.batchId === batches[0]?.id)) continue
      changedPaths.add(path)
      if (!provenance.has(path)) provenance.set(path, [])
      provenance.get(path).push({ callId: action.callId, seq: action.seq, sessionId: task.session_id, links: action.links ?? [] })
    }
  }
  const id = digest([task.session_id, task.turn_seq, comparison.from_id, comparison.through_id, step, before, after])
  const files = [...changedPaths].filter(reviewPath).sort().map(path => ({
    path, status: !beforeFiles.has(path) && afterFiles.has(path) ? 'added' : beforeFiles.has(path) && !afterFiles.has(path) ? 'removed' : 'modified',
    fingerprint: digest([id, path]), additions: null, deletions: null, symbols: [], diffAvailable: false, provenance: provenance.get(path) ?? [],
  }))
  return { id, version: 1, task: { session_id: task.session_id, turn_seq: task.turn_seq, turn_number: task.turn_number, prompt: task.prompt, status: task.status },
    step, batchCount: comparison.through_id === comparison.from_id ? 0 : (step == null ? batches.length : null),
    requirements: report?.scenarios?.flatMap(scenario => scenario.checks.map(check => ({ ...check, scenario: scenario.id }))) ?? [],
    validationScenarios:report?.repairScenarios??[],validationScenarioError:report?.scenarioError??null,validationRunners:[...new Set((report?.steps??[]).map(step=>step.testRunner).filter(Boolean))],
    evals: report?.evals ?? [], exactTraces: report?.exactTraces ?? [],
    files, contents: {}, before, after, batches, complete: comparison.dependency_history_complete === true,
    cycles: evaluateGraph({ before, after, complete: comparison.dependency_history_complete === true }),
  }
}
function normalizeFinding(input, file, rows, role, manual = false) {
  const { side, line } = input ?? {}
  if (!severity.has(input?.severity) || !['before', 'after'].includes(side) || !lineNumber(line) ||
      !rows.some(row => row[side === 'before' ? 'oldLine' : 'newLine'] === line && (manual || row.kind !== 'context'))) return null
  const title = string(input.title, 180), explanation = string(input.explanation, 3000)
  if (!title || !explanation) return null
  const finding = { path: file.path, fingerprint: file.fingerprint, side, line, severity: input.severity, title, explanation,
    confidence: manual ? 'human' : ['high', 'medium', 'low'].includes(input.confidence) ? input.confidence : 'low',
    fix: string(input.fix, 1500), verification: string(input.verification, 1200), role }
  return { ...finding, id: digest([file.fingerprint, role, side, line, title]), state: 'open', createdAt: Date.now() }
}

function metrics(flows) {
  const times = flows.map(flow => flow.trace.duration_ms).filter(Number.isFinite).sort((a, b) => a - b)
  const n = times.length
  return { samples: flows.length, medianMs: n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null,
    p95Ms: n ? times[Math.ceil(n * .95) - 1] : null,
    errors: flows.reduce((sum, flow) => sum + flow.trace.errors, 0),
    sql: flows.reduce((sum, flow) => sum + flow.nodes.filter(node => node.kind === 'database').length, 0) / flows.length,
    http: flows.reduce((sum, flow) => sum + flow.nodes.filter(node => ['SERVER', 'CLIENT'].includes(node.runtime?.span_kind) && node.kind !== 'database').length, 0) / flows.length,
    slow: flows.flatMap(flow => flow.nodes.map(node => ({ path: node.path ?? node.file, line: node.line, name: node.name, durationMs: node.runtime?.duration_ms })))
      .filter(node => Number.isFinite(node.durationMs)).sort((a, b) => b.durationMs - a.durationMs).slice(0, 10),
  }
}

export function createCodeReview({ ctx, binary, runtimeTraces, taskFor, nativeReview, launchReviewer, reviewTasks, directory = stateDirectory() }) {
  const sessions = new Map(), databases = new Map(), building = new Map(), taskCaptures = new Map()
  const runningReviewers = new WeakMap(), jobs = new Map(), activeAutomation=new WeakMap(), activeSnapshots=new Set(), riskPlans=new WeakMap()
  const analysisCache=createReviewCache()
  function automated(db){if(!activeAutomation.has(db))activeAutomation.set(db,new Set());return activeAutomation.get(db)}
  function runningRoles(db) {
    if (!runningReviewers.has(db)) runningReviewers.set(db,new Set())
    return runningReviewers.get(db)
  }
  const jobKey = (project,review,path) => [project.id,review.id,path].join(':')
  let disposed = false
  const consensus=createReviewConsensus({nativeReview,launchReviewer,loadEvidence:(project,db,review,path,signal)=>evidenceFor(project,db,review,fileOf(review,path),review.task?.prompt,signal)})
  const repair=createReviewRepair({binary,nativeReview,consensus,launchReviewer,
    loadEvidence:(project,db,review,path,signal)=>evidenceFor(project,db,review,fileOf(review,path),review.task?.prompt,signal),
    saveSnapshot:remember,loadSnapshot,sourceDirectory:project=>sourcesFor(project),validateRepair:options=>validateRepair({ctx,...options}),captureValidationScenarios:(project,review,requirements,signal)=>captureRepairScenarios(project.root,review,requirements,signal),runReviewCycle:reviewTasks?runRepairReviewCycle:undefined,reviewPatch:async({project,sessionId,review,roles,signal,progress=()=>{}})=>{
      const db=await database(project.id),files=review.files.filter(file=>file.diffAvailable),evidenceCache=new Map()
      const plan=planReview(review,{requirements:'Independently review this applied repair for regressions and missing validation.',smart:true})
      const filesByPath=new Map(files.map(file=>[file.path,file]))
      let cacheHits=0,reviewed=0,dependencyHits=0,methodHits=0
      for(const entry of plan.files.filter(entry=>entry.diffAvailable)) {
        signal.throwIfAborted();progress({currentPath:entry.path,reviewed,cacheHits,dependencyHits,methodHits})
        const file=filesByPath.get(entry.path)
        const result=await handle(project,sessionId,{action:'reviewers',id:review.id,path:file.path,roles:entry.roles,requirements:'Independently review this applied repair for regressions and missing validation.',useCache:true},signal,{deferConsensus:true,evidenceCache,internalRepair:true})
        reviewed++;cacheHits+=result.outcomes.filter(run=>run.cached).length
        if(result.outcomes.some(run=>run.dependencyCache==='hit'))dependencyHits++
        methodHits+=result.outcomes.reduce((sum,run)=>sum+(run.methodCacheHits??0),0)
      }
      progress({phase:'consensus',currentPath:null,reviewed,cacheHits,dependencyHits,methodHits})
      const report=files.length?await consensus.run({db,project,review,sessionId,signal,evidenceCache}):null
      const openFindings=consensus.effective(db,review).filter(finding=>finding.state==='open').length
      return {reviewId:review.id,reportId:report?.id,status:report?.status??'partial',openFindings,counts:report?.counts,plan:{files:plan.selected,plannedCalls:plan.plannedCalls,allRoleCalls:plan.allRoleCalls,cacheHits},complete:report?.status==='completed'&&files.length===review.files.length}
    }})
  async function database(projectId) {
    if (!/^[a-f0-9]{16}$/.test(projectId)) throw new Error('Invalid project.')
    if (!databases.has(projectId)) {
      const job = (async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const path = join(directory, projectId + '.sqlite')
        const fd = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
        try { if (!(await fd.stat()).isFile()) throw new Error('Review storage unavailable.') } finally { await fd.close() }
        const db = new DatabaseSync(path)
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000;
          CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY, created INTEGER, summary TEXT);
          CREATE TABLE IF NOT EXISTS decisions(fingerprint TEXT PRIMARY KEY, value TEXT, updated INTEGER);
          CREATE TABLE IF NOT EXISTS findings(id TEXT PRIMARY KEY, fingerprint TEXT, body TEXT);
          CREATE INDEX IF NOT EXISTS finding_file ON findings(fingerprint);
          CREATE INDEX IF NOT EXISTS finding_review ON findings(json_extract(body,'$.contextReviewId'),json_extract(body,'$.state'));
          CREATE TABLE IF NOT EXISTS requirements(review TEXT,id TEXT,body TEXT,PRIMARY KEY(review,id));
          CREATE TABLE IF NOT EXISTS measurements(review TEXT,side TEXT,body TEXT,PRIMARY KEY(review,side));
          CREATE TABLE IF NOT EXISTS reviewer_runs(fingerprint TEXT,role TEXT,updated INTEGER,PRIMARY KEY(fingerprint,role));
          CREATE TABLE IF NOT EXISTS reviewer_context_runs(review TEXT,fingerprint TEXT,role TEXT,updated INTEGER,body TEXT,
            PRIMARY KEY(review,fingerprint,role));
          CREATE TABLE IF NOT EXISTS approvals(review TEXT PRIMARY KEY,body TEXT);
          CREATE TABLE IF NOT EXISTS review_snapshots(id TEXT PRIMARY KEY, data BLOB NOT NULL);
          CREATE TABLE IF NOT EXISTS file_versions(review TEXT,path TEXT,fingerprint TEXT,base TEXT,created INTEGER,PRIMARY KEY(review,path));
          CREATE INDEX IF NOT EXISTS previous_files ON file_versions(path,base,created);
          CREATE TABLE IF NOT EXISTS coverage_records(review TEXT PRIMARY KEY,body TEXT);
          CREATE TABLE IF NOT EXISTS task_reviews(session TEXT,turn INTEGER,review TEXT,PRIMARY KEY(session,turn));
          CREATE TABLE IF NOT EXISTS review_settings(key TEXT PRIMARY KEY,value TEXT);
          ${consensusSchema}
          ${repairSchema}
          ${reviewCacheSchema}
          CREATE TABLE IF NOT EXISTS review_automation(review TEXT PRIMARY KEY,session TEXT,body TEXT);
          CREATE INDEX IF NOT EXISTS automation_session ON review_automation(session);
          CREATE TABLE IF NOT EXISTS review_task_links(session TEXT PRIMARY KEY,review TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS review_cycles(id TEXT PRIMARY KEY,root TEXT NOT NULL,review TEXT NOT NULL,session TEXT,number INTEGER NOT NULL,body TEXT NOT NULL);
          CREATE UNIQUE INDEX IF NOT EXISTS review_cycle_number ON review_cycles(root,number);
          CREATE INDEX IF NOT EXISTS review_cycle_session ON review_cycles(session);`)
        return db
      })()
      databases.set(projectId, job)
      job.catch(() => databases.delete(projectId))
    }
    return databases.get(projectId)
  }
  function fileOf(review, path) { return review.byPath.get(path) }
  const sourcesFor = project => resolve(directory, project.id + '-sources')
  function details(db, file, review, projected) {
    const decision = db.prepare('SELECT value FROM decisions WHERE fingerprint=?').get(file.fingerprint)?.value ?? 'unreviewed'
    const findings = projected ?? (consensus.latest(db,review)?.applied ? consensus.effective(db,review).filter(finding=>finding.path===file.path) :
      db.prepare('SELECT body FROM findings WHERE fingerprint=?').all(file.fingerprint).map(row => JSON.parse(row.body))
        .filter(finding => !finding.contextReviewId || finding.contextReviewId === review.id))
    const contextRuns = db.prepare('SELECT body FROM reviewer_context_runs WHERE review=? AND fingerprint=? ORDER BY role')
      .all(review.id,file.fingerprint).map(row=>JSON.parse(row.body))
    for (const run of contextRuns) {
      if (['starting','running'].includes(run.status) && !runningRoles(db).has([review.id,file.fingerprint,run.role].join(':'))) {
        run.status = 'interrupted'; run.error = 'Reviewer was interrupted.'; run.partial = true
      }
    }
    const checks = contextRuns.filter(run=>!run.error && !run.partial).map(run=>run.role)
    const legacyChecks = db.prepare('SELECT role FROM reviewer_runs WHERE fingerprint=? ORDER BY role').all(file.fingerprint)
      .map(row=>row.role).filter(role=>!contextRuns.some(run=>run.role===role))
    return { decision, findings, checks, contextRuns, legacyChecks }
  }
  function saveFinding(db, finding) {
    const existing = db.prepare('SELECT body FROM findings WHERE id=?').get(finding.id)
    if (existing) finding = { ...finding, state: JSON.parse(existing.body).state }
    db.prepare('INSERT INTO findings VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(finding.id, finding.fingerprint, JSON.stringify(finding))
    return finding
  }
  function previousFindings(db, review, file) {
    const base = review.base ?? 'task:' + review.task?.session_id + ':' + review.task?.turn_seq
    const previous = db.prepare(`SELECT fingerprint,review FROM file_versions WHERE path=? AND base=? AND review!=?
      AND created < coalesce((SELECT created FROM file_versions WHERE review=? AND path=?), 9223372036854775807)
      ORDER BY created DESC LIMIT 1`).get(file.path, base, review.id, review.id, file.path)
    if (!previous) return []
    return db.prepare('SELECT body FROM findings WHERE fingerprint=?').all(previous.fingerprint)
      .map(row => JSON.parse(row.body)).filter(row => row.state !== 'dismissed' &&
        (row.contextReviewId ? row.contextReviewId === previous.review : previous.fingerprint !== file.fingerprint)).slice(0, 20)
  }
  async function evidenceFor(project,db,review,file,requirements,signal,useCache=true) {
    if (!file||!Object.hasOwn(review.contents,file.path)) throw new Error('Captured source diff is unavailable for peer review.')
    const path=file.path, contents=review.contents[path], rows=lineDiff(contents.oldText,contents.newText).rows
    const key=dependencyFingerprint(review,file,rows)
    let dependencyContext=useCache?await analysisCache.get(db,'dependency',key):null,hit=!!dependencyContext
    if(!dependencyContext){
      dependencyContext=await collectReviewContext(review,file,rows,
        (side,sourcePath)=>reviewSourceSide(project.root,sourcePath,review,side,signal,sourcesFor(project)),signal)
      if(useCache&&dependencyContext.stats.complete)await analysisCache.put(db,'dependency',key,dependencyContext).catch(()=>{})
    }
    signal.throwIfAborted()
    return {path,base:review.base,head:review.head,diff:rows,symbols:file.symbols,dependencyContext,dependencyCache:{key,hit},
      requirements:typeof requirements==='string'?requirements.trim():'',repairValidation:review.validation??null,previousFindings:previousFindings(db,review,file),cycles:review.cycles,
      coverage:review.coverage?.get(path)?coverageSummary(review.coverage.get(path),rows.filter(row=>row.kind==='added').map(row=>row.newLine)).changed:null}
  }
  function settings(db) {
    return {smartReview:true,useCache:true,...JSON.parse(db.prepare("SELECT value FROM review_settings WHERE key='automatic'").get()?.value ?? '{"capture":false,"models":false,"limit":3}'),separateTask:true,autoFix:false}
  }
  function latestAutomation(db,reviewId){return JSON.parse(db.prepare('SELECT body FROM review_automation WHERE review=?').get(reviewId)?.body??'null')}
  function automationRecord(db,review,sessionId) {
    const latest=latestAutomation(db,review.id)
    const row=sessionId?db.prepare('SELECT body FROM review_cycles WHERE session=? AND review=?').get(sessionId,review.id):null
    const record=row?JSON.parse(row.body):latest
    if(!record)return null
    if(record.cycleId===latest?.cycleId&&['starting','queued','running'].includes(record.status)&&!automated(db).has(review.id)){
      record.status='interrupted';record.error='Code Review cycle was interrupted.';saveAutomation(db,record)
    }
    const cycles=db.prepare('SELECT body FROM review_cycles WHERE root=? ORDER BY number').all(record.rootReviewId??review.id).map(row=>{
      const {cycleId,cycleNumber,kind,reviewId,reviewSessionId,sourceSessionId,status,createdAt}=JSON.parse(row.body)
      return {cycleId,cycleNumber,kind,reviewId,reviewSessionId,sourceSessionId,status,createdAt}
    })
    return {...record,cycles,activeCycle:automated(db).has(review.id)}
  }
  function saveAutomation(db,record){
    const body=JSON.stringify(record)
    db.prepare('INSERT OR REPLACE INTO review_automation VALUES(?,?,?)').run(record.reviewId,record.reviewSessionId??null,body)
    if(record.cycleId)db.prepare('INSERT INTO review_cycles VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET session=excluded.session,body=excluded.body').run(record.cycleId,record.rootReviewId,record.reviewId,record.reviewSessionId??null,record.cycleNumber,body)
    if(record.reviewSessionId&&record.reviewSessionId!==record.sourceSessionId)db.prepare('INSERT OR REPLACE INTO review_task_links VALUES(?,?)').run(record.reviewSessionId,record.reviewId)
  }
  function riskPlan(review){if(!riskPlans.has(review))riskPlans.set(review,planReview(review,{requirements:review.task?.prompt??''}));return riskPlans.get(review)}
  function describe(project, review, db, sessionId) {
    const projected=Map.groupBy(consensus.effective(db,review),finding=>finding.path)
    const risks=new Map(riskPlan(review).files.map(item=>[item.path,item]))
    const files = review.files.map(file => {
      const { decision, findings, checks } = details(db, file, review, projected.get(file.path)??[])
      const open = findings.filter(f => f.state === 'open')
      return { ...file, risk:risks.get(file.path), decision, priorFindings: previousFindings(db, review, file).length, findings: open.length, highest: [...severity].find(level => open.some(f => f.severity === level)), checks,
        incoming: (review.index.incoming.get(file.path) ?? []).length, outgoing: (review.index.outgoing.get(file.path) ?? []).length }
    }).sort((a, b) => Number(a.decision === 'reviewed') - Number(b.decision === 'reviewed') || b.findings - a.findings ||
      (b.risk?.score??0)-(a.risk?.score??0) || b.incoming - a.incoming || a.path.localeCompare(b.path))
    const metrics = {
      files: files.length, reviewed: files.filter(file => file.decision === 'reviewed').length,
      additions: files.reduce((total, file) => total + (file.additions ?? 0), 0),
      deletions: files.reduce((total, file) => total + (file.deletions ?? 0), 0),
      unknownDiffs: files.filter(file => !file.diffAvailable).length,
      symbols: files.reduce((total, file) => total + file.symbols.length, 0),
      findings: files.reduce((total, file) => total + file.findings, 0),
      newDependencies: [...review.index.edges.values()].filter(edge => edge.change === 'added').length,
    }
    return { id: review.id, version: 1, automation:automationRecord(db,review,sessionId), consensus:consensus.summary(db,review), repair:repair.view(db,project,review,sessionId), base: review.base, head: review.head, complete: review.complete, omitted: review.omitted,
      task: review.task, repairSource:review.repair, repairValidation:review.validation??null, step: review.step, batchCount: review.batchCount, cycles: review.cycles, requirements: review.requirements, evals: review.evals,
      exactTraces: review.exactTraces, pr: review.pr, metrics, files, automatic: settings(db),
      verdict: JSON.parse(db.prepare('SELECT body FROM approvals WHERE review=?').get(review.id)?.body ?? 'null'),
      history: db.prepare('SELECT r.id,r.created,r.summary, EXISTS(SELECT 1 FROM review_snapshots s WHERE s.id=r.id) AS saved FROM reviews r ORDER BY created DESC LIMIT 50').all().map(row => ({ id: row.id, created: row.created, saved: !!row.saved, ...JSON.parse(row.summary) })),
      customRequirements: db.prepare('SELECT body FROM requirements WHERE review=?').all(review.id).map(row => JSON.parse(row.body)),
      measurements: Object.fromEntries(db.prepare('SELECT side,body FROM measurements WHERE review=?').all(review.id).map(row => [row.side, JSON.parse(row.body)])),
    }
  }
  async function remember(review, project, db, save = true, sessionId) {
    if (save && !db.prepare('SELECT 1 FROM review_snapshots WHERE id=?').get(review.id)) {
      // Only a captured comparison is persisted. Review status and coverage
      // live separately so the immutable source/graph can be reopened later.
      const doc = JSON.stringify({ ...review, versions: review.versions && {
        before: [...review.versions.before], after: [...review.versions.after],
      } })
      if (Buffer.byteLength(doc) <= 144 * 1024 * 1024) {
        const data = await compress(doc, { level: 3 })
        if (data.length <= storageMax) db.prepare('INSERT OR IGNORE INTO review_snapshots VALUES(?,?)').run(review.id, data)
      }
    }
    const coverage = db.prepare('SELECT body FROM coverage_records WHERE review=?').get(review.id)
    if (coverage) review.coverage = new Map(JSON.parse(coverage.body).map(([path, value]) => [path, { lines: new Map(value.lines), branches: new Map(value.branches) }]))

    review.index = reviewGraph(review.before, review.after)
    review.byPath = new Map(review.files.map(file => [file.path, file]))
    review.siteBefore = Map.groupBy(review.index.sites.before, edge => edge.source)
    review.siteAfter = Map.groupBy(review.index.sites.after, edge => edge.source)
    const key = project.id + ':' + review.id
    sessions.set(key, review)
    while (sessions.size > 4) {
      const evictable=[...sessions.keys()].find(candidate=>{
        const [projectId,reviewId]=candidate.split(':')
        return candidate!==key&&!activeSnapshots.has(candidate)&&!repair.hasActiveSnapshot(projectId,reviewId)&&![...jobs.values()].some(job=>job.snapshot===candidate&&job.status==='running')
      })
      if (!evictable) break
      sessions.delete(evictable)
      for (const [id,job] of jobs) if (job.snapshot===evictable&&job.status!=='running') jobs.delete(id)
    }
    db.prepare('INSERT OR IGNORE INTO reviews VALUES(?,?,?)').run(review.id, Date.now(), JSON.stringify({
      base: review.base ?? 'task', head: review.head ?? 'task', files: review.files.length, task: review.task?.turn_seq,
    }))
    const version = db.prepare('INSERT OR IGNORE INTO file_versions VALUES(?,?,?,?,?)')
    const stamp = Date.now()
    const base = review.base ?? 'task:' + review.task?.session_id + ':' + review.task?.turn_seq
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const file of review.files) version.run(review.id, file.path, file.fingerprint, base, stamp)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    return describe(project, review, db, sessionId)
  }
  async function loadSnapshot(project,db,id) {
    if (!checkId(id)) throw new Error('Invalid review identity.')
    const key=project.id+':'+id
    if(sessions.has(key))return sessions.get(key)
    const stored=db.prepare('SELECT data FROM review_snapshots WHERE id=?').get(id)
    if(!stored)throw new Error('Saved review snapshot is unavailable. Compare the current source again.')
    const data=JSON.parse((await decompress(stored.data,{maxOutputLength:144*1024*1024})).toString())
    if(data.versions)data.versions={before:new Map(data.versions.before),after:new Map(data.versions.after)}
    await remember(data,project,db,false)
    return data
  }
  async function taskFragments(project, review, path, signal) {
    const fragments = []
    for (const batch of review.batches ?? []) {
      for (const [site, edge] of (batch.dependency_changes?.sites ?? []).entries()) {
        if (edge.source_file !== path && edge.target_file !== path) continue
        if (fragments.length >= 12) return fragments
        const result = await queryCodeIndex(project, { mode: 'snapshot', batch: batch.id, site }, signal)
        if (result.available) fragments.push({ batch: batch.id, site, edge, ...result })
      }
    }
    return fragments
  }
  async function handle(project, sessionId, input, signal, {deferConsensus=false,evidenceCache=new Map(),internalRepair=false,missingRequirements=false}={}) {
    if (disposed || !input || typeof input !== 'object') throw new Error('Review unavailable.')
    const db = await database(project.id)
    if (input.action === 'settings') {
      if (typeof input.capture !== 'boolean' || typeof input.models !== 'boolean' ||
          !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 10) throw new Error('Invalid automatic review settings.')
      const previous=settings(db)
      const value = { capture: input.capture, models: input.capture && input.models, limit: input.limit,autoFix:false,
        separateTask:true,smartReview:(input.smartReview??previous.smartReview)===true,useCache:(input.useCache??previous.useCache)===true }
      db.prepare("INSERT OR REPLACE INTO review_settings VALUES('automatic',?)").run(JSON.stringify(value))
      return value
    }
    if(input.action==='linked-review'){
      const row=db.prepare('SELECT review FROM review_task_links WHERE session=?').get(sessionId)??db.prepare('SELECT review FROM review_automation WHERE session=?').get(sessionId)
      if(!row)return null
      const live=sessions.get(project.id+':'+row.review)
      return live?describe(project, live,db,sessionId):handle(project,sessionId,{action:'restore',id:row.review},signal)
    }
    if (input.action === 'history') return { history: db.prepare('SELECT r.id,r.created,r.summary, EXISTS(SELECT 1 FROM review_snapshots s WHERE s.id=r.id) AS saved FROM reviews r ORDER BY created DESC LIMIT 50').all().map(row => ({ id:row.id, created:row.created, saved:!!row.saved, ...JSON.parse(row.summary) })) }
    if (input.action === 'restore') {
      return describe(project, await loadSnapshot(project,db,input.id),db,sessionId)
    }
    if (input.action === 'open') {
      if (input.task && input.step == null) {
        const observed = await taskFor(project, sessionId, input.task, signal)
        const taskReview = db.prepare('SELECT review FROM task_reviews WHERE session=? AND turn=?').get(observed.task.session_id, observed.task.turn_seq)
        if (taskReview) return handle(project, sessionId, { action:'restore', id:taskReview.review }, signal)
      }
      let pr
      if (input.pull != null) pr = await loadPull(project.root, input.pull, signal)
      const lastCommitIfClean = !pr && !input.task && input.lastCommitIfClean === true && input.base === 'HEAD' && input.head === 'work'
      const key = JSON.stringify([project.id, input.task, input.step, pr?.mergeBase ?? input.base, pr?.head ?? input.head, pr?.number, lastCommitIfClean])
      if (building.has(key)) throw new Error('Review is already being prepared.')
      const controller = new AbortController()
      const control = AbortSignal.any([signal, controller.signal])
      building.set(key, controller)
      try {
        const review = input.task
          ? reviewTask({ ...await taskFor(project, sessionId, input.task, control), step: input.step })
          : await buildReviewSnapshot({ root: project.root, binary, base: pr?.mergeBase ?? input.base ?? 'HEAD', head: pr?.head ?? input.head ?? 'work', lastCommitIfClean, sourceDirectory:sourcesFor(project) }, control)
        control.throwIfAborted()
        if (pr) {
          review.pr = pr
          // Only comments for this exact head have a current line anchor.
          for (const comment of pr.comments) {
            const file = review.files.find(file => file.path === comment.path)
            if (!file || comment.commit !== pr.head || !lineNumber(comment.line) || !review.contents[file.path]) continue
            const finding = normalizeFinding({ ...comment, title: 'GitHub · ' + comment.author, explanation: comment.body, severity: 'medium' },
              file, lineDiff(review.contents[file.path].oldText, review.contents[file.path].newText).rows, 'github-' + comment.id, true)
            if (finding) saveFinding(db, finding)
          }
        }
        return await remember(review, project, db, true, sessionId)
      } finally { building.delete(key) }
    }
    if (!checkId(input.id)) throw new Error('Invalid review identity.')
    const review = sessions.get(project.id + ':' + input.id)
    if (!review) throw new Error('Review snapshot expired. Reopen Review Mode.')
    if (input.action === 'summary') return describe(project, review, db, sessionId)
    const consensusKey=project.id+':'+review.id
    const standaloneConsensus=()=>{
      const job=jobs.get(consensusKey)
      return job?{status:job.status,error:job.error??null,canCancel:job.status==='running'&&(job.sessionId===sessionId||job.reviewSessionId===sessionId)}:null
    }
    if (input.action === 'review-report') {
      const automation=automationRecord(db,review,sessionId)
      const cycleReport=automation?.reviewSessionId===sessionId?automation.summary?.reportId:undefined
      const result=consensus.getReport(db,review,input.reportId??cycleReport)
      const status=repair.view(db,project,review,sessionId,true)
      if(result.report?.id===status.eligibleReportId&&result.report?.recommendation==='no-confirmed-findings'){
        if(status.eligibleEarlier.length)result.report.recommendation='needs-changes'
        else if(status.status==='needs-review')result.report.recommendation='needs-review'
      }
      return {...result,automation,cycleReport:cycleReport??null,job:standaloneConsensus(),repair:status}
    }
    if(!internalRepair&&['start-consensus','start-reviewers','start-review-task','reviewers'].includes(input.action)&&repair.hasPendingRepair(db,review))
      throw new Error('Decide pending proposals or review the applied repair before replacing this report.')
    if(input.action==='start-review-task'){
      if(!reviewTasks)throw new Error('Native separate review tasks are unavailable.')
      if(automated(db).has(review.id)||repair.isRunning(project)||[...jobs.values()].some(job=>job.snapshot===consensusKey&&job.status==='running')||
        [...runningRoles(db)].some(key=>key.startsWith(review.id+':'))||consensus.latest(db,review)?.status==='running')throw new Error('Review is already running.')
      const config={...settings(db),separateTask:true,models:true}
      if(input.smartReview===false)config.smartReview=false
      return startPlannedTask({db,project,review,task:cycleSource(db,review,sessionId,input.requirements),config,signal})
    }
    if (input.action === 'repair-report') return repair.view(db,project,review,sessionId,true)
    if (input.action === 'repair-preview') return repair.preview({db,project,review,input})
    if (input.action === 'repair-compare') return repair.compare({db,project,review,input})
    if (input.action === 'repair-comment') return repair.comment({db,project,review,input})
    if (input.action === 'cancel-repair') {repair.cancel(project,review,sessionId);return {status:'cancelling'}}
    if (['start-repair','revise-repair','apply-repair','start-re-review'].includes(input.action)) {
      if(automated(db).has(review.id)||[...jobs.values()].some(job=>job.snapshot===consensusKey&&job.status==='running')||
        [...runningRoles(db)].some(key=>key.startsWith(review.id+':'))||consensus.latest(db,review)?.status==='running')throw new Error('Wait for the final Code Review before starting repairs.')
      // Background operations survive closing the initiating iframe.
      if(input.action==='start-re-review')await repair.reReview({db,project,review,sessionId,repairId:input.repairId,roundNumber:input.roundNumber})
      else if(input.action==='revise-repair')repair.revise({db,project,review,sessionId,input})
      else if(input.action==='apply-repair')repair.decide({db,project,review,sessionId,input})
      else repair.start({db,project,review,sessionId,reportId:input.reportId,issueIds:input.issueIds})
      return repair.view(db,project,review,sessionId)
    }
    if (input.action === 'start-consensus'||input.action==='cancel-consensus') {
      const previous=jobs.get(consensusKey)
      if (input.action==='cancel-consensus') {
        if(previous?.status!=='running'||(previous.sessionId!==sessionId&&previous.reviewSessionId!==sessionId))throw new Error('No cancellable consensus run in this conversation.')
        previous.controller.abort();return {status:'cancelling'}
      }
      if (automated(db).has(review.id)||repair.isRunning(project)||[...jobs.values()].some(job=>job.snapshot===consensusKey&&job.status==='running')||
        [...runningRoles(db)].some(key=>key.startsWith(review.id+':'))||consensus.latest(db,review)?.status==='running')throw new Error('A review is already running for this snapshot.')
      if (!nativeReview?.assess) throw new Error('Native peer reviewers are unavailable.')
      const job={sessionId,snapshot:consensusKey,status:'running',controller:new AbortController()}
      jobs.set(consensusKey,job)
      if(reviewTasks){
        const task=cycleSource(db,review,sessionId,'Independently reconcile the current review findings against the captured evidence.')
        return bindCycleJob(job,{db,project,review,task,kind:'reconcile',execute:async({sessionId,signal:control})=>{
          const report=await consensus.run({db,project,review,sessionId,signal:control})
          return {status:report.status,reportId:report.id,counts:report.counts}
        }})
      }
      job.work=consensus.run({db,project,review,sessionId,signal:job.controller.signal}).then(report=>{job.status=report.status},error=>{
        job.status=job.controller.signal.aborted?'aborted':'error';job.error=string(error.message,400)
      })
      return {status:job.status}
    }
    if (input.action === 'coverage') {
      if (review.task && !review.versions) throw new Error('Import coverage against a captured source snapshot.')
      review.coverage = new Map()
      for (const [path, record] of await coverageRead(project.root, input.path)) {
        const local = localPath(project.root, path)
        if (local) review.coverage.set(local, record)
      }
      const body = JSON.stringify([...review.coverage].map(([path, value]) => [path, { lines: [...value.lines], branches: [...value.branches] }]))
      if (body.length <= 16 * 1024 * 1024) db.prepare('INSERT OR REPLACE INTO coverage_records VALUES(?,?)').run(review.id, body)
      return { imported: review.coverage.size }
    }
    if (input.action === 'measure') {
      if (!['before', 'after'].includes(input.side) || !Array.isArray(input.traces) || input.traces.length < 1 || input.traces.length > 30 ||
          input.traces.some(id => !/^[a-f0-9]{32}$/.test(id))) throw new Error('Select between 1 and 30 runtime traces.')
      const flows = []
      for (const id of new Set(input.traces)) {
        const flow = await runtimeTraces.flow(project.id, id)
        if (!flow?.available || !flow.runtime || flow.truncated) throw new Error('A selected runtime trace is incomplete.')
        flows.push(flow)
      }
      if (new Set(flows.map(flow => flow.request.route)).size !== 1) throw new Error('Choose repeats of the same request.')
      const value = { route: flows[0].request.route, traceIds: [...new Set(input.traces)], ...metrics(flows), at: Date.now() }
      const other = JSON.parse(db.prepare('SELECT body FROM measurements WHERE review=? AND side!=?').get(review.id, input.side)?.body ?? 'null')
      if (other && (other.route !== value.route || other.traceIds.some(id => value.traceIds.includes(id)))) throw new Error('The baseline and comparison must use distinct traces of the same request.')
      db.prepare('INSERT OR REPLACE INTO measurements VALUES(?,?,?)').run(review.id, input.side, JSON.stringify(value))
      return describe(project, review, db, sessionId)
    }
    if (input.action === 'requirement') {
      const title = string(input.title, 400), path = string(input.path, 2048), status = input.status
      if (!title || !fileOf(review, path) || !['unknown', 'pass', 'fail'].includes(status)) throw new Error('Invalid requirement.')
      const id = digest([title, path])
      db.prepare('INSERT OR REPLACE INTO requirements VALUES(?,?,?)').run(review.id, id, JSON.stringify({ id, title, path, status, evidence: string(input.evidence, 1000) }))
      return describe(project, review, db, sessionId)
    }
    if (input.action === 'verdict') {
      if (!['approved', 'needs-changes', 'unrated'].includes(input.verdict)) throw new Error('Invalid review verdict.')
      const value = { status: input.verdict, at: Date.now() }
      db.prepare('INSERT OR REPLACE INTO approvals VALUES(?,?)').run(review.id, JSON.stringify(value))
      return describe(project, review, db, sessionId)
    }
    if (input.action === 'publish') {
      if (!review.pr || !['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(input.event)) throw new Error('Open a GitHub pull request first.')
      const summary = describe(project, review, db, sessionId)
      const comments = []
      if (input.includeFindings === true) for (const file of review.files) {
        const diff = review.contents[file.path]
        if (!diff) continue
        const rows = lineDiff(diff.oldText, diff.newText).rows
        for (const finding of details(db, file, review).findings) {
          if (finding.state !== 'open' || finding.role.startsWith('github-') || !rows.some(row =>
            row.kind !== 'context' && row[finding.side === 'before' ? 'oldLine' : 'newLine'] === finding.line)) continue
          comments.push({ path: file.path, side: finding.side, line: finding.line, body: finding.title + '\n\n' + finding.explanation })
        }
      }
      return publishPull(project.root, review.pr, { event: input.event, body: 'Graph Map review · ' + summary.metrics.reviewed + '/' + summary.metrics.files +
        ' files reviewed, ' + summary.metrics.findings + ' open findings.\n\n' + string(input.body, 3000), comments: comments.slice(0, 30) }, signal)
    }
    const path = input.path, file = fileOf(review, path)
    if (input.action === 'impact') {
      if (!reviewPath(path) || !file && !review.before.files.includes(path) && !review.after.files.includes(path)) throw new Error('File is unavailable in this review.')
      const side = ['before', 'after', 'changes'].includes(input.side) ? input.side : 'changes'
      const depth = Math.max(1, Math.min(20, Number(input.depth) || 2))
      const offset = Math.max(0, Math.min(100000, Math.floor(Number(input.offset) || 0)))
      const method = input.symbol ? file?.symbols.find(symbol => symbol.before?.id === input.symbol || symbol.after?.id === input.symbol) : null
      if (input.symbol && !method) throw new Error('Method is unavailable in this review.')
      const impact = impactGraph(review, path, side, depth, 60, offset, method)
      const visible = new Set(impact.nodes.map(node => node.path))
      const sitesFor = map => impact.nodes.flatMap(node => (map.get(node.path) ?? []).filter(site => visible.has(site.target))).slice(0, 3000)
      const { all, methodSites, ...result } = impact
      const open=Map.groupBy(consensus.effective(db,review).filter(finding=>finding.state==='open'),finding=>finding.path)
      return { ...result, nodes: result.nodes.map(node => {
        const f = fileOf(review, node.path)
        return { ...node, status: f?.status ?? 'affected', findings: open.get(node.path)?.length??0 }
      }), sites: methodSites ? {
        before: methodSites.before.filter(site=>visible.has(site.source)&&visible.has(site.target)).slice(0,3000),
        after: methodSites.after.filter(site=>visible.has(site.source)&&visible.has(site.target)).slice(0,3000),
      } : { before: sitesFor(review.siteBefore), after: sitesFor(review.siteAfter) } }
    }
    if (input.action === 'file' && !file && reviewPath(path)) {
      const contents = await reviewSource(project.root, path, review, signal, sourcesFor(project))
      return { path, status: 'affected', diff: contents && lineDiff(contents.oldText, contents.newText), diffAvailable: !!contents,
        symbols: [], findings: [], checks: [], fragments: review.task && !contents ? await taskFragments(project, review, path, signal) : [] }
    }
    if (input.action === 'review-progress') {
      if (!file && !reviewPath(path)) throw new Error('File is unavailable in this review.')
      const projected=consensus.effective(db,review)
      const active=projected.filter(finding=>finding.state==='open')
      const graphFindings=active.filter(finding=>finding.native?.childSessionId).map(({id,path,side,line,role,related,title,consensus})=>({id,path,side,line,role,related,title,consensus}))
      const fileCounts=[...Map.groupBy(active,finding=>finding.path)].map(([path,items])=>({path,count:items.length}))
      const lineCounts=[...Map.groupBy(active,finding=>JSON.stringify([finding.path,finding.side,finding.line]))].map(([key,items])=>({key,count:items.length}))
      const job=jobs.get(jobKey(project,review,path))
      return { ...(file ? details(db,file,review,projected.filter(finding=>finding.path===path)) : { findings:[],checks:[],contextRuns:[] }),graphFindings,fileCounts,lineCounts,consensus:consensus.summary(db,review),consensusJob:standaloneConsensus(),automation:automationRecord(db,review,sessionId),repair:repair.view(db,project,review,sessionId),
        job:job ? { status:job.status,error:job.error??null,canCancel:job.status==='running'&&(job.sessionId===sessionId||job.reviewSessionId===sessionId) } : null }
    }
    if (!file) throw new Error('File is unavailable in this review.')
    const contents = Object.hasOwn(review.contents, path) ? review.contents[path] : null
    const rows = contents ? lineDiff(contents.oldText, contents.newText).rows : []
    if (input.action === 'origin') {
      if (!['before','after'].includes(input.side) || !lineNumber(input.line)) throw new Error('Invalid source line.')
      if (review.task) return { provenance: file.provenance ?? [], context: 'Recorded file mutations for this task. Exact line authorship is unavailable.' }
      const row = rows.find(row=>row[input.side==='before'?'oldLine':'newLine']===input.line)
      if (!row) return { context:'No source record for this line.' }
      let ref = input.side === 'before' ? review.base : review.head
      let line = input.line
      if (ref === 'work') {
        if (row.kind !== 'context' || row.oldText !== undefined) return { context:'Uncommitted line in the captured working tree.' }
        ref = review.base; line = row.oldLine
      }
      if (!/^[a-f0-9]{40,64}$/.test(ref) || !lineNumber(line)) return { context:'Git line origin unavailable.' }
      try {
        const {stdout}=await exec('git',['--no-replace-objects','-c','core.fsmonitor=false','blame','--line-porcelain','-L',line+','+line,ref,'--',path],
          {cwd:project.root,signal,timeout:10000,maxBuffer:64000,env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C',GIT_OPTIONAL_LOCKS:'0'}})
        const commit = stdout.split(' ')[0]
        if (!/^[a-f0-9]{40,64}$/.test(commit)) return { context:'Git line origin unavailable.' }
        const field = name => stdout.split('\n').find(row=>row.startsWith(name+' '))?.slice(name.length+1)
        return { commit, author:field('author'), summary:field('summary'), at:Number(field('author-time'))*1000,
          context:review.head==='work' && input.side==='after'?'Unchanged line traced to the selected base.':'Git blame at the selected revision.' }
      } catch { signal.throwIfAborted(); return { context:'Git line origin unavailable.' } }
    }
    if (input.action === 'file') {
      const diff = contents ? lineDiff(contents.oldText, contents.newText, { ignoreWhitespace: input.whitespace === true }) : null
      const cov = coverageSummary(review.coverage?.get(path), rows.filter(r => r.kind === 'added').map(r => r.newLine),
        (review.after.symbols ?? []).filter(s => s.path === path && ['method', 'function', 'constructor'].includes(s.kind)))
      return { ...file, ...details(db, file, review), previousFindings: previousFindings(db, review, file), diff, coverage: cov, fragments: review.task && !contents ? await taskFragments(project, review, path, signal) : [] }
    }
    if (input.action === 'mark') {
      if (!decisions.includes(input.decision)) throw new Error('Invalid file decision.')
      db.prepare('INSERT OR REPLACE INTO decisions VALUES(?,?,?)').run(file.fingerprint, input.decision, Date.now())
      return describe(project, review, db, sessionId)
    }
    if (input.action === 'note') {
      const finding = normalizeFinding(input, file, rows, 'human', true)
      if (!finding) throw new Error('Choose a valid source line and describe the finding.')
      saveFinding(db, finding)
      return details(db, file, review)
    }
    if (input.action === 'finding') {
      const raw=consensus.raw(db,review), existing=raw.find(finding=>finding.id===input.finding&&finding.path===path)
      if (!existing || !states.includes(input.state)) throw new Error('Invalid finding decision.')
      const report=consensus.latest(db,review)
      const group=report?.applied?report.groups.find(group=>group.primary===existing.id):null
      if(group&&repair.hasPendingRepair(db,review))throw new Error('Decide pending proposals or review the applied repair before changing these findings.')
      const ids=new Set(group?.members??[existing.id]), save=db.prepare('UPDATE findings SET body=? WHERE id=?')
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const finding of raw.filter(finding=>ids.has(finding.id))) save.run(JSON.stringify({...finding,state:input.state,updatedAt:Date.now()}),finding.id)
        db.exec('COMMIT')
      } catch(error) { db.exec('ROLLBACK');throw error }
      return details(db,file,review)
    }
    if (input.action === 'start-reviewers' || input.action === 'cancel-reviewers') {
      const key=jobKey(project,review,path), previous=jobs.get(key)
      if (input.action==='cancel-reviewers') {
        if (previous?.status!=='running'||(previous.sessionId!==sessionId&&previous.reviewSessionId!==sessionId)) throw new Error('No cancellable review in this conversation.')
        previous.controller.abort();return {status:'cancelling'}
      }
      if (!contents) throw new Error('Source diff unavailable for AI review.')
      const task=reviewTasks?await resolveTask(review,cycleSource(db,review,sessionId,input.requirements),signal):null
      const roles=selectedRoles(review,file,input.roles,task?.prompt??input.requirements??'')
      if (automated(db).has(review.id)||repair.isRunning(project)||jobs.get(consensusKey)?.status==='running'||previous?.status==='running'||roles.some(role=>runningRoles(db).has([review.id,file.fingerprint,role].join(':'))))
        throw new Error('A selected reviewer is already running for this file.')
      if (!nativeReview) throw new Error('Native Harness review is unavailable.')
      const job={sessionId,snapshot:project.id+':'+review.id,status:'running',controller:new AbortController()}
      jobs.set(key,job)
      if(reviewTasks){
        const plan=planReview(review,{requirements:task.prompt,paths:[file.path]})
        plan.files[0].roles=roles;plan.plannedCalls=roles.length
        const config={...settings(db),useCache:input.useCache!==false}
        return bindCycleJob(job,{db,project,review,task,plan,execute:({sessionId,signal:control,progress})=>runPlannedReview({db,project,review,sessionId,task,config,plan,signal:control,progress})})
      }
      // The admitted job belongs to the Harness conversation, not the HTTP
      // request. Navigating to a reviewer's Trajectory must not cancel it.
      job.work=handle(project,sessionId,{...input,action:'reviewers',roles},job.controller.signal).then(result=>{
        job.status=result.outcomes.some(run=>run.error)||['partial','error','stale'].includes(result.consensus?.status)?'partial':'completed'
      },error=>{
        job.status=job.controller.signal.aborted?'aborted':'error'
        job.error=string(error.message,400)
      })
      return {status:job.status}
    }
    if (input.action === 'reviewers') {
      if(reviewTasks&&!deferConsensus&&!internalRepair)return handle(project,sessionId,{...input,action:'start-reviewers'},signal)
      if (!contents) throw new Error('Source diff unavailable for AI review.')
      const roles=selectedRoles(review,file,input.roles,input.requirements??'')
      const evidence=await evidenceFor(project,db,review,file,input.requirements,signal,input.useCache!==false)
      evidenceCache.set(path,evidence)
      const dependencyContext=evidence.dependencyContext
      // A reference can only point into a captured source range supplied to
      // the selected reviewer. Never persist an invented dependency citation.
      const sourceNodes = new Map()
      for (const phase of dependencyContext.phases) sourceNodes.set(phase.phase, Map.groupBy(
        phase.nodes.filter(node=>node.source), node=>node.path))
      function relatedReferences(item) {
        const references = []
        const seen = new Set()
        if (!Array.isArray(item.related)) return references
        for (const ref of item.related.slice(0,30)) {
          if (!['before','after'].includes(ref?.side) || !reviewPath(ref.path) || !lineNumber(ref.line)) continue
          const candidates = sourceNodes.get(ref.side)?.get(ref.path) ?? []
          const matches = candidates.filter(node=>(!ref.symbolId||node.symbolId===ref.symbolId) &&
            ref.line>=node.source.firstLine && ref.line<=node.source.lastLine)
          const node = matches.sort((a,b)=>(a.source.lastLine-a.source.firstLine)-(b.source.lastLine-b.source.firstLine))[0]
          if (!node) continue
          const key = JSON.stringify([ref.side,ref.path,ref.line])
          if (seen.has(key)) continue
          seen.add(key)
          references.push({ path:ref.path, side:ref.side, line:ref.line, symbol:node.name })
        }
        return references
      }
      const keys = roles.map(role=>[review.id,file.fingerprint,role].join(':'))
      if (keys.some(key=>runningRoles(db).has(key))) throw new Error('A selected reviewer is already running for this file.')
      keys.forEach(key=>runningRoles(db).add(key))
      consensus.invalidate(db,review)
      let outcomes
      try {
        outcomes = await Promise.all(roles.map(async (role,index) => {
          const found = new Set()
          let outcome = { role,status:'starting',parentSessionId:sessionId,partial:true,context:dependencyContext.stats,dependencyCache:evidence.dependencyCache.hit?'hit':'miss',count:0,startedAt:Date.now() }
          function save(update) {
            outcome = { ...outcome, ...update }
            db.prepare('INSERT OR REPLACE INTO reviewer_context_runs VALUES(?,?,?,?,?)')
              .run(review.id,file.fingerprint,role,Date.now(),JSON.stringify(outcome))
          }
          save({})
          try {
            const selection=ctx.get?.('agents')?.get(sessionId)?.model?.current?.()??project.modelSelection??ctx.get?.('agentDefaultModel')?.currentSelection()
            const cacheKey=input.useCache===false||missingRequirements?null:reviewerFingerprint({evidence,role,selection})
            const accepted=[]
            function persist(item,native) {
              signal.throwIfAborted()
              const finding=normalizeFinding(item,file,rows,role)
              if(!finding)return {accepted:false,reason:'A finding must cite a changed source line and include title, explanation and severity.'}
              const id=digest([finding.id,review.id]),related=relatedReferences(item)
              consensus.invalidate(db,review)
              saveFinding(db,{...finding,id,contextReviewId:review.id,related,native})
              found.add(id);accepted.push({item:{...finding,related},native});save({count:found.size})
              return {accepted:true,id}
            }
            const cached=await analysisCache.get(db,'reviewer',cacheKey)
            if(cached){
              for(const item of cached.findings)persist(item.item,item.native)
              save({...cached.stats,status:'cached',cached:true,count:found.size,partial:false,endedAt:Date.now(),cacheSource:cached.stats.childSessionId??null,methodCacheHits:0})
            }else{
              const notes=new Map(),methodKeys=input.useCache===false||!dependencyContext.stats.complete?new Map():methodFingerprints(dependencyContext,role,selection),methodAnalysis=[]
              for(const [sourceId,key] of methodKeys){const prior=await analysisCache.get(db,'method',key);if(prior?.note)methodAnalysis.push({sourceId,note:prior.note})}
              if(!nativeReview)throw new Error('Native Harness review is unavailable.')
              const result=await nativeReview.run({project,sessionId,role,evidence:{...evidence,methodAnalysis},signal,
                onMethodNote:(sourceId,note)=>{if(!methodKeys.has(sourceId))return false;notes.set(sourceId,note);return true},
                launch:(childId,start)=>launchReviewer?launchReviewer({project,sessionId,review,role,childId,signal},start):start(),
                onProgress:save,onFinding:persist})
              save({...result,status:'completed',count:found.size,partial:missingRequirements||!dependencyContext.stats.complete,endedAt:Date.now(),methodCacheHits:methodAnalysis.length,methodNotesStored:notes.size})
              if(result.complete===true&&dependencyContext.stats.complete)for(const [sourceId,note] of notes)await analysisCache.put(db,'method',methodKeys.get(sourceId),{note}).catch(()=>{})
              if(result.complete===true&&dependencyContext.stats.complete)await analysisCache.put(db,'reviewer',cacheKey,{findings:accepted,stats:result}).catch(()=>{})
            }
          } catch (error) {
            save({status:signal.aborted?'aborted':'error',error:string(error.message,400)||'Reviewer could not complete dependency analysis.',partial:true,endedAt:Date.now()})
          } finally { runningRoles(db).delete(keys[index]) }
          return outcome
        }))
      } finally { keys.forEach(key=>runningRoles(db).delete(key)) }
      signal.throwIfAborted()
      if (!deferConsensus) await consensus.run({db,project,review,sessionId,signal,evidenceCache})
      signal.throwIfAborted()
      return { ...details(db, file, review), outcomes, context:dependencyContext.stats,consensus:consensus.summary(db,review) }
    }
    throw new Error('Unknown review action.')
  }
  const taskKey = (project, sessionId, turn) => project.id + ':' + sessionId + ':' + turn
  async function cleanup(capture) {
    for (const snapshot of [capture?.baseline, capture?.terminal]) if (snapshot?.directory) await rm(snapshot.directory, { recursive:true, force:true })
  }
  async function beginTask(project, sessionId, turn, signal) {
    if (disposed || !project?.id) return
    const db = await database(project.id), config = settings(db)
    if (!config.capture) return
    const key = taskKey(project, sessionId, turn)
    if (taskCaptures.has(key)) return
    const baseline = await captureReviewWorkspace(project.root, signal)
    taskCaptures.set(key, { baseline, config })
  }
  async function checkpointTask(project, sessionId, turn, signal) {
    if (!project?.id) return
    const capture = taskCaptures.get(taskKey(project, sessionId, turn))
    if (!capture) return
    const terminal = await captureReviewWorkspace(project.root, signal)
    if (capture.terminal) await rm(capture.terminal.directory, { recursive:true, force:true })
    capture.terminal = terminal
  }
  async function runPlannedReview({db,project,review,sessionId,task,config,plan,signal,progress=()=>{}}){
    const evidenceCache=new Map(),entries=new Map(plan.files.map(entry=>[entry.path,entry]))
    let reviewed=0,cacheHits=0,dependencyHits=0,methodHits=0
    for(const path of plan.selected){
      signal.throwIfAborted();progress({currentPath:path,reviewed,cacheHits,dependencyHits,methodHits})
      const result=await handle(project,sessionId,{action:'reviewers',id:review.id,path,roles:entries.get(path).roles,requirements:task.prompt,useCache:config.useCache},signal,{deferConsensus:true,evidenceCache,missingRequirements:task.missingRequirements})
      reviewed++;cacheHits+=result.outcomes.filter(run=>run.cached).length
      if(result.outcomes.some(run=>run.dependencyCache==='hit'))dependencyHits++
      methodHits+=result.outcomes.reduce((sum,run)=>sum+(run.methodCacheHits??0),0)
    }
    progress({currentPath:null,reviewed,cacheHits,dependencyHits,methodHits,phase:'consensus'})
    if(!reviewed)return {status:'completed',reviewed,cacheHits,dependencyHits,methodHits,counts:null}
    const report=await consensus.run({db,project,review,sessionId,signal,evidenceCache})
    return {status:report.status==='completed'?'completed':'partial',reviewed,cacheHits,dependencyHits,methodHits,reportId:report.id,counts:report.counts,
      ...(task.missingRequirements?{error:'Original Codex requirements unavailable. Enter the task requirements and rerun the review.'}:{})}
  }
  // Resolve only for opted-in model calls. The persisted task snapshot keeps
  // the original metadata, never a copy of the Codex conversation.
  async function resolveTask(review,task,signal){
    const codex=ctx.get?.('codexReview')
    if(!codex||!review.task||task.prompt?.trim()&&!/^Codex · \d+$/.test(task.prompt))return task
    const prompt=await codex.requirements(review.task,signal).catch(()=>undefined)
    signal.throwIfAborted()
    return {...task,prompt:prompt??'',missingRequirements:!prompt}
  }
  function cycleSource(db,review,sessionId,requirements){
    const source=review.task?.session_id===sessionId?review.task:reviewTasks?.anchor(sessionId)
    const prior=latestAutomation(db,review.id)
    return {session_id:sessionId,turn_seq:source?.turn_seq??(prior?.reviewSessionId===sessionId?prior.turnSeq:null),prompt:typeof requirements==='string'?string(requirements,4000):review.task?.prompt??''}
  }
  // Read only this cycle's report for the chat. Keep source, diffs and peer
  // transcripts out of the saved conversation and the automation record.
  function chatReport(db,review,id){
    const {report}=consensus.getReport(db,review,id)
    if(!report)return {recommendation:'pending'}
    const candidates=new Map(report.candidates.map(item=>[item.id,item]))
    const open=report.applied?report.groups.filter(group=>group.state==='open'&&group.status!=='rejected'):[]
    const findings=open.slice(0,20).map(({primary,status})=>{
      const {path,line,side,severity,title,explanation}=candidates.get(primary)
      return {path,line,side,severity,status,title:string(title,200),explanation:string(explanation,500)}
    })
    return {recommendation:report.recommendation,coverage:report.coverage,findings,omittedFindings:open.length-findings.length}
  }
  async function startCycle({db,project,review,task,plan,signal,executionSignal,kind='review',rootReviewId,onUpdate,execute}){
    const prior=latestAutomation(db,review.id),ancestor=review.repair?.sourceReviewId?latestAutomation(db,review.repair.sourceReviewId):null
    const root=rootReviewId??prior?.rootReviewId??ancestor?.rootReviewId??review.repair?.sourceReviewId??review.id
    if(automated(db).has(review.id))throw new Error('A Code Review cycle is already running for this snapshot.')
    const nextNumber=()=>1+(db.prepare('SELECT max(number) AS last FROM review_cycles WHERE root=?').get(root).last??0)
    for(const legacy of [ancestor,prior])if(legacy&&!legacy.cycleId){Object.assign(legacy,{cycleId:randomUUID(),rootReviewId:root,cycleNumber:nextNumber(),kind:'review'});saveAutomation(db,legacy)}
    const record={cycleId:randomUUID(),cycleNumber:nextNumber(),kind,rootReviewId:root,reviewId:review.id,sourceSessionId:task.session_id,sourceTurnSeq:task.turn_seq,status:'starting',createdAt:Date.now(),plan:plan?{...plan,files:plan.files.filter(entry=>plan.selected.includes(entry.path))}:null,reviewed:0,cacheHits:0,dependencyHits:0,methodHits:0}
    automated(db).add(review.id);activeSnapshots.add(project.id+':'+review.id);saveAutomation(db,record)
    function update(patch){
      Object.assign(record,patch);saveAutomation(db,record)
      if(!['starting','queued','running'].includes(record.status)){automated(db).delete(review.id);activeSnapshots.delete(project.id+':'+review.id)}
      onUpdate?.(record)
    }
    if(reviewTasks){
      try{
        const scheduled=await reviewTasks.schedule({project,record,requirements:task.prompt,signal,executionSignal,update,
          chatReport:id=>chatReport(db,review,id),execute:({sessionId,turnSeq,signal:control})=>{
          db.prepare('INSERT OR REPLACE INTO task_reviews VALUES(?,?,?)').run(sessionId,turnSeq,review.id)
          return execute({sessionId,signal:control,progress:update})
        }})
        return {record,completion:scheduled.completion}
      }catch(error){const result={status:signal.aborted?'aborted':'error',error:string(error.message,400)};update({...result,endedAt:Date.now()});return {record,completion:Promise.resolve(result)}}
    }
    // Standalone host fixtures have no Harness task manager.
    let outcome
    try{update({status:'running',reviewSessionId:task.session_id});outcome=await execute({sessionId:task.session_id,signal,progress:update});update({...outcome,summary:outcome,endedAt:Date.now()})}
    catch(error){outcome={status:signal.aborted?'aborted':'error',error:string(error.message,400)};update({...outcome,endedAt:Date.now()})}
    return {record,completion:Promise.resolve(outcome)}
  }
  async function bindCycleJob(job,options){
    try{
      const {record,completion}=await startCycle({...options,signal:job.controller.signal,executionSignal:job.controller.signal})
      job.reviewSessionId=record.reviewSessionId
      job.work=completion.then(result=>{job.status=result.status;job.error=result.error??null})
      return {status:job.status,reviewSessionId:record.reviewSessionId,cycleNumber:record.cycleNumber}
    }catch(error){job.status=job.controller.signal.aborted?'aborted':'error';job.error=string(error.message,400);throw error}
  }
  async function startPlannedTask({db,project,review,task,config,signal}){
    task=await resolveTask(review,task,signal)
    const plan=planReview(review,{requirements:task.prompt??'',limit:config.limit,smart:config.smartReview})
    if(!plan.selected.length)return {reviewId:review.id,status:'completed',plan,reviewed:0}
    const {record}=await startCycle({db,project,review,task,plan,signal,execute:({sessionId,signal:control,progress})=>runPlannedReview({db,project,review,sessionId,task,config,plan,signal:control,progress})})
    return record
  }
  async function runRepairReviewCycle({db,project,review,repair:patch,sessionId,signal,execute,onUpdate}){
    const requirements='Verify the confirmed fixes and independently review the applied repair for regressions.'
    const task=cycleSource(db,review,sessionId,requirements),plan=planReview(patch,{requirements,smart:true})
    return startCycle({db,project,review:patch,task,kind:'re-review',plan,rootReviewId:latestAutomation(db,review.id)?.rootReviewId??review.id,signal,executionSignal:signal,onUpdate,execute})
  }
  async function finishTask(project, task, report, signal) {
    const key = taskKey(project, task.session_id, task.turn_number)
    const capture = taskCaptures.get(key)
    if (!capture) return
    taskCaptures.delete(key)
    try {
      if (!capture.terminal || task.status !== 'completed') return
      const db = await database(project.id)
      const review = await buildReviewSnapshot({ root:project.root, binary, base:'HEAD', head:'work',
        baseline:capture.baseline, terminal:capture.terminal, sourceDirectory:sourcesFor(project) }, signal)
      review.id = digest([review.id, task.session_id, task.turn_seq])
      review.task = { session_id:task.session_id, turn_seq:task.turn_seq, turn_number:task.turn_number, prompt:task.prompt, status:task.status }
      review.requirements = report?.scenarios?.flatMap(s => s.checks) ?? []
      review.validationScenarios=report?.repairScenarios??[]
      review.validationScenarioError=report?.scenarioError??null
      review.validationRunners=[...new Set((report?.steps??[]).map(step=>step.testRunner).filter(Boolean))]
      review.evals = report?.evals ?? []
      review.exactTraces = report?.exactTraces ?? []
      review.complete = review.complete && !report?.tree?.running
      for (const file of review.files) file.provenance = (report?.steps ?? []).filter(step => step.mutated && step.files?.includes(file.path) && step.callId)
        .map(step => ({ callId:step.callId, seq:step.seq, sessionId:task.session_id, links:step.links }))
      await remember(review, project, db)
      db.prepare('INSERT OR REPLACE INTO task_reviews VALUES(?,?,?)').run(task.session_id, task.turn_seq, review.id)
      if(capture.config.models&&!automationRecord(db,review))await startPlannedTask({db,project,review,task,config:capture.config,signal})
    } finally { await cleanup(capture) }
  }
  return { handle, beginTask, checkpointTask, finishTask, async dispose() {
    disposed = true
    for (const controller of building.values()) controller.abort()
    for (const job of jobs.values()) if (job.status==='running') job.controller.abort()
    await reviewTasks?.dispose()
    await repair.dispose()
    await consensus.dispose()
    await Promise.allSettled([...jobs.values()].map(job=>job.work))
    jobs.clear()
    for (const capture of taskCaptures.values()) await cleanup(capture)
    taskCaptures.clear()
    sessions.clear()
    for (const handle of databases.values()) (await handle.catch(() => null))?.close()
    databases.clear()
  } }
}
