import assert from 'node:assert/strict'
import test from 'node:test'
import { consolidatedFindings, evidenceRanges, findingRevision, normalizeAssessment, reconcileFindings } from '../graph-ui/review-consensus.mjs'

const finding=(id,role,extra={})=>({id,role,path:'a.js',side:'after',line:2,title:'Issue '+id,explanation:'Assertion '+id,severity:'medium',state:'open',related:[],...extra})
const reference={path:'a.js',side:'after',line:2}
const assessment=(findingId,role,verdict,extra={})=>({findingId,role,verdict,reason:'Examined changed line.',references:[reference],duplicates:[],contradicts:[],...extra})
const ranges=evidenceRanges([{path:'a.js',diff:[{newLine:2,oldLine:2}],dependencyContext:{sources:[{path:'b.js',phases:['after'],firstLine:3,lastLine:8}]}}])

test('peer assessments require independent identities, captured citations and real finding relationships',()=>{
  const a=finding('a','logic'),b=finding('b','architecture'), candidates=new Map([['a',a],['b',b]])
  assert.ok(normalizeAssessment(assessment('a','logic','confirm'),'logic',candidates,ranges).error)
  assert.ok(normalizeAssessment(assessment('missing','tests','confirm'),'tests',candidates,ranges).error)
  assert.ok(normalizeAssessment(assessment('a','tests','reject',{references:[{...reference,line:100}]}),'tests',candidates,ranges).error)
  const valid=normalizeAssessment(assessment('a','tests','confirm',{duplicates:['b','unknown','a']}),'tests',candidates,ranges,{callId:'vote'})
  assert.deepEqual(valid.value.duplicates,['b']);assert.equal(valid.value.native.callId,'vote')
  assert.ok(normalizeAssessment(assessment('a','tests','confirm',{duplicates:['b'],contradicts:['b']}),'tests',candidates,ranges).error)
  assert.ok(normalizeAssessment(assessment('a','tests','uncertain',{references:[]}),'tests',candidates,ranges).value)
})

test('semantic copies across files collapse with independent support and contradictions are adjudicated',()=>{
  const a=finding('a','logic'), b=finding('b','architecture',{path:'b.js',line:5}), c=finding('c','tests')
  const votes=[assessment('a','architecture','confirm',{duplicates:['b'],contradicts:['c']}),assessment('a','lead','confirm',{duplicates:['b'],contradicts:['c']}),
    assessment('b','logic','confirm',{duplicates:['a']}),assessment('b','lead','confirm',{duplicates:['a']}),
    assessment('c','logic','reject',{contradicts:['a']}),assessment('c','lead','reject',{contradicts:['a']})]
  const result=reconcileFindings([a,b,c],votes)
  assert.equal(result.counts.duplicates,1);assert.equal(result.counts.confirmed,1);assert.equal(result.counts.rejected,1)
  assert.equal(result.conflicts[0].status,'resolved');assert.equal(result.conflicts[0].accepted,'a')
  const effective=consolidatedFindings([a,b,c],{...result,applied:true})
  assert.equal(effective.length,1);assert.equal(effective[0].consensus.members.length,2)
  assert.ok(effective[0].related.some(ref=>ref.path!==effective[0].path))
  assert.equal(consolidatedFindings([a,b,c],{...result,applied:false}).length,3)
  assert.notEqual(findingRevision([a,b,c]),findingRevision([{...a,title:'New evidence'},b,c]))
  assert.equal(findingRevision([a,b,c]),findingRevision([{...a,state:'resolved'},b,c]))
})

test('unsupported duplicates and contested rejection stay visible, and a conflicting pair cannot merge transitively',()=>{
  const a=finding('a','logic'),b=finding('b','architecture'),c=finding('c','tests')
  const votes=[assessment('a','lead','reject',{duplicates:['b']}),assessment('a','tests','confirm',{duplicates:['b'],contradicts:['c']}),
    assessment('b','logic','confirm',{duplicates:['c']}),assessment('b','lead','confirm',{duplicates:['c']}),assessment('c','architecture','confirm',{contradicts:['a']})]
  const result=reconcileFindings([a,b,c],votes)
  assert.equal(result.counts.rejected,0);assert.equal(result.conflicts[0].status,'disputed')
  assert.ok(!result.groups.some(group=>group.members.includes('a')&&group.members.includes('c')))
  assert.ok(consolidatedFindings([a,b,c],{...result,applied:true}).some(finding=>finding.consensus.status==='disputed'))
  const unresolved=reconcileFindings([a,b],[assessment('a','lead','reject',{duplicates:['b']})])
  assert.equal(unresolved.groups.length,2);assert.equal(unresolved.counts.rejected,0)
})

test('consensus spans successive file reviews, keeps original judgments and persists group decisions',async t=>{
  const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os'),{join}=await import('node:path'),{execFileSync}=await import('node:child_process'),{createHash}=await import('node:crypto')
  const {createCodeReview}=await import('../graph-ui/review-host.mjs')
  const directory=await mkdtemp(join(tmpdir(),'review-consensus-')),root=join(directory,'project');await mkdir(root)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'})
  for(const name of ['a','b'])await writeFile(join(root,name+'.js'),`export function ${name}(){return 1}\n`)
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','Initial')
  for(const name of ['a','b'])await writeFile(join(root,name+'.js'),`export function ${name}(){return 2}\n`)
  const project={root,id:createHash('sha256').update(root).digest('hex').slice(0,16)},signal=AbortSignal.timeout(60000)
  const binary=join(import.meta.dirname,'../../plugins/graph-map/bin/graph-map')
  const nativeReview={
    async run({role,evidence,onFinding,onProgress}) {
      const childSessionId='review-'+role+'-'+evidence.path
      onProgress({status:'running',childSessionId});onFinding({severity:'medium',confidence:'high',side:'after',line:1,title:'Return changed '+evidence.path+' '+role,explanation:'Common return contract changed.'},{childSessionId,callId:'finding'})
      return {requests:1,sourceBatches:1,synthesisPasses:0,childSessionId}
    },
    async assess({role,records,onFinding,onProgress}) {
      const childSessionId='peer-'+role
      onProgress({status:'running',childSessionId})
      const candidates=records.filter(record=>record.type==='review-finding')
      for(const {finding} of candidates.filter(record=>record.mustAssess)) {
        assert.equal(onFinding({findingId:finding.id,verdict:'confirm',reason:'The common contract changes in both files.',references:[{path:finding.path,side:finding.side,line:finding.line}],duplicates:candidates.filter(record=>record.finding.id!==finding.id).map(record=>record.finding.id),contradicts:[]},{childSessionId,callId:'peer-vote'}).accepted,true)
      }
      return {requests:1,sourceBatches:1,synthesisPasses:0,childSessionId}
    },
  }
  const make=()=>createCodeReview({ctx:{get:()=>null},binary,nativeReview,runtimeTraces:{},directory:join(directory,'state')})
  let service=make();t.after(async()=>{await service.dispose();await rm(directory,{recursive:true,force:true})})
  const snapshot=await service.handle(project,'session',{action:'open',base:'HEAD',head:'work'},signal)
  const query=(action,fields={})=>service.handle(project,'session',{action,id:snapshot.id,...fields},signal)
  await query('reviewers',{path:'a.js',roles:['logic','architecture']})
  await query('note',{path:'a.js',severity:'low',side:'after',line:1,title:'Human note',explanation:'Keep this manual finding.'})
  await query('reviewers',{path:'b.js',roles:['logic','architecture']})
  let {report,human,history}=await query('review-report')
  assert.equal(report.candidates.length,4);assert.equal(report.counts.unique,1);assert.equal(report.counts.duplicates,3)
  assert.equal(human.length,1);assert.equal(history.length,2)
  assert.equal((await query('summary')).metrics.findings,2)
  const primary=report.candidates.find(finding=>finding.id===report.groups[0].primary)
  await query('finding',{path:primary.path,finding:primary.id,state:'resolved'})
  assert.equal((await query('summary')).metrics.findings,1)
  assert.equal((await query('review-report')).report.groups[0].state,'resolved')
  await service.dispose();service=make()
  await service.handle(project,'session',{action:'restore',id:snapshot.id},signal)
  ;({report,human,history}=await query('review-report'))
  assert.equal(report.groups[0].state,'resolved');assert.equal(report.candidates.length,4);assert.equal(human.length,1);assert.equal(history.length,2)
  await query('finding',{path:primary.path,finding:primary.id,state:'open'})
  assert.equal((await query('summary')).metrics.findings,2)
  await query('start-consensus')
  for(let attempt=0;attempt<200;attempt++) {
    const result=await query('review-report')
    if(result.job?.status!=='running') {assert.equal(result.job.status,'completed');break}
    await new Promise(resolve=>setTimeout(resolve,25))
  }
  ;({report,history}=await query('review-report'))
  assert.equal(history.length,3);assert.equal(report.counts.unique,1);assert.equal(report.groups[0].state,'open')
})
