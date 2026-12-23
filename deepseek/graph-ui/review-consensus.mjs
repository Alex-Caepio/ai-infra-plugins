import { digest } from './review-analysis.mjs'

const verdicts = new Set(['confirm','reject','uncertain'])
const severity = ['critical','high','medium','low','suggestion']
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0,limit) : ''
const pairKey = (a,b) => JSON.stringify([a,b].sort())

// Only captured source ranges and actual changed-line anchors can support a
// peer judgment. A model cannot introduce finding IDs or new source locations.
export function evidenceRanges(evidences) {
  const ranges = new Map()
  function add(path,side,first,last) {
    if (!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<1||last<first) return
    const key=JSON.stringify([path,side])
    if (!ranges.has(key)) ranges.set(key,[])
    ranges.get(key).push([first,last])
  }
  for (const evidence of evidences) {
    for (const row of evidence.diff) {
      add(evidence.path,'before',row.oldLine,row.oldLine)
      add(evidence.path,'after',row.newLine,row.newLine)
    }
    for (const block of evidence.dependencyContext.sources) for (const side of block.phases??[])
      add(block.path,side,block.firstLine,block.lastLine)
  }
  return ranges
}

export function normalizeAssessment(input, role, candidates, ranges, native) {
  const target=candidates.get(input?.findingId)
  if (!target || target.role===role || !verdicts.has(input.verdict)) return {error:'Choose an assigned finding by another reviewer and a valid verdict.'}
  const reason=text(input.reason,1800)
  if (!reason) return {error:'Explain the judgment using captured evidence.'}
  const references=[], seen=new Set()
  if (Array.isArray(input.references)) for (const ref of input.references.slice(0,20)) {
    if (!ref||!['before','after'].includes(ref.side)||typeof ref.path!=='string'||!Number.isSafeInteger(ref.line)) continue
    if (!ranges.get(JSON.stringify([ref.path,ref.side]))?.some(([first,last])=>ref.line>=first&&ref.line<=last)) continue
    const key=JSON.stringify([ref.path,ref.side,ref.line])
    if (!seen.has(key)) { references.push({path:ref.path,side:ref.side,line:ref.line}); seen.add(key) }
  }
  const related=key=>Array.isArray(input[key])?[...new Set(input[key].filter(id=>id!==target.id&&candidates.has(id)))]:[]
  const duplicates=related('duplicates'), contradicts=related('contradicts')
  if ((input.verdict!=='uncertain'||duplicates.length||contradicts.length)&&!references.length)
    return {error:'A confirming, rejecting or relationship judgment requires a valid captured source citation.'}
  if (duplicates.some(id=>contradicts.includes(id))) return {error:'The same finding cannot be both a duplicate and a contradiction.'}
  return {value:{findingId:target.id,role,verdict:input.verdict,reason,references,duplicates,contradicts,native}}
}

export function findingRevision(candidates) {
  return digest([...candidates].sort((a,b)=>a.id.localeCompare(b.id)).map(finding=>{
    const {state,createdAt,updatedAt,...evidence}=finding
    return evidence
  }))
}

function disposition(votes) {
  const counts={confirm:0,reject:0,uncertain:0}
  for (const vote of votes) counts[vote.verdict]++
  const lead=votes.find(vote=>vote.role==='lead')?.verdict
  if (lead==='confirm'&&counts.confirm>=2&&counts.confirm>counts.reject) return {status:'confirmed',counts}
  if (lead==='reject'&&counts.reject>=2&&counts.reject>counts.confirm) return {status:'rejected',counts}
  return {status:counts.confirm&&counts.reject?'disputed':'unverified',counts}
}

// The lead must corroborate at least one other role's source-backed verdict
// before rejecting a finding. Duplicate links require independent agreement;
// contradictory groups are never collapsed, even via transitive duplicates.
export function reconcileFindings(candidates, assessments) {
  const byId=new Map(candidates.map(finding=>[finding.id,finding]))
  const latest=new Map()
  for (const vote of assessments) if (byId.has(vote.findingId)&&vote.role!==byId.get(vote.findingId).role)
    latest.set(JSON.stringify([vote.role,vote.findingId]),vote)
  const votes=[...latest.values()], byFinding=Map.groupBy(votes,vote=>vote.findingId)
  const verdictById=new Map(candidates.map(finding=>[finding.id,disposition(byFinding.get(finding.id)??[])]))
  const pairs=new Map()
  function relation(a,b,type,role) {
    if (!byId.has(a)||!byId.has(b)||a===b) return
    const key=pairKey(a,b)
    if (!pairs.has(key)) pairs.set(key,{ids:JSON.parse(key),duplicate:new Set(),conflict:new Set(),exact:false})
    pairs.get(key)[type].add(role)
  }
  for (const vote of votes) {
    for (const id of vote.duplicates) relation(vote.findingId,id,'duplicate',vote.role)
    for (const id of vote.contradicts) relation(vote.findingId,id,'conflict',vote.role)
  }
  // Identical anchored assertions can be coalesced without a language model.
  const exact=Map.groupBy(candidates,finding=>JSON.stringify([finding.path,finding.side,finding.line,finding.title.trim().toLowerCase(),finding.explanation.trim()]))
  for (const group of exact.values()) for (let i=1;i<group.length;i++) {
    const a=group[0].id,b=group[i].id,key=pairKey(a,b)
    relation(a,b,'duplicate','exact');pairs.get(key).exact=true
  }
  const groupOf=new Map(candidates.map(finding=>[finding.id,new Set([finding.id])]))
  const relationships=[...pairs.values()].sort((a,b)=>pairKey(...a.ids).localeCompare(pairKey(...b.ids)))
  for (const pair of relationships) {
    if (pair.conflict.size||!(pair.exact||pair.duplicate.size>=2)) continue
    const [a,b]=pair.ids, left=groupOf.get(a),right=groupOf.get(b)
    if (left===right) continue
    if ([...left].some(x=>[...right].some(y=>pairs.get(pairKey(x,y))?.conflict.size))) continue
    const group=new Set([...left,...right])
    for (const id of group) groupOf.set(id,group)
  }
  const groups=[]
  for (const members of new Set(groupOf.values())) {
    const ids=[...members].sort(), statuses=new Set(ids.map(id=>verdictById.get(id).status))
    const status=statuses.has('disputed')||statuses.has('confirmed')&&statuses.has('rejected')?'disputed':statuses.has('confirmed')?'confirmed':statuses.size===1&&statuses.has('rejected')?'rejected':'unverified'
    const rank={confirmed:0,disputed:1,unverified:2,rejected:3}
    const primary=[...ids].sort((a,b)=>rank[verdictById.get(a).status]-rank[verdictById.get(b).status]||
      severity.indexOf(byId.get(a).severity)-severity.indexOf(byId.get(b).severity)||a.localeCompare(b))[0]
    groups.push({id:digest(ids),primary,members:ids,status,roles:[...new Set(ids.map(id=>byId.get(id).role))].sort(),
      judgments:ids.map(id=>({findingId:id,...verdictById.get(id)}))})
  }
  const byMember=new Map(groups.flatMap(group=>group.members.map(id=>[id,group])))
  const conflicts=[], disputed=new Set()
  for (const pair of relationships.filter(pair=>pair.conflict.size)) {
    const [a,b]=pair.ids,left=byMember.get(a),right=byMember.get(b)
    const resolved=left.status==='confirmed'&&right.status==='rejected'?a:right.status==='confirmed'&&left.status==='rejected'?b:null
    if (!resolved) { disputed.add(left);disputed.add(right) }
    conflicts.push({findings:pair.ids,roles:[...pair.conflict].sort(),status:resolved?'resolved':'disputed',accepted:resolved})
  }
  for (const group of disputed) group.status='disputed'
  groups.sort((a,b)=>severity.indexOf(byId.get(a.primary).severity)-severity.indexOf(byId.get(b.primary).severity)||a.primary.localeCompare(b.primary))
  return {groups,conflicts,assessments:votes,counts:{candidates:candidates.length,unique:groups.length,duplicates:candidates.length-groups.length,
    confirmed:groups.filter(g=>g.status==='confirmed').length,rejected:groups.filter(g=>g.status==='rejected').length,
    disputed:groups.filter(g=>g.status==='disputed').length,unverified:groups.filter(g=>g.status==='unverified').length,
    conflicts:conflicts.length,resolvedConflicts:conflicts.filter(c=>c.status==='resolved').length}}
}

// Keep original findings and their human decisions intact. The approved
// consensus only changes the projected issue list and its graph references.
export function consolidatedFindings(raw, report) {
  if (!report?.applied) return raw
  const byId=new Map(raw.map(finding=>[finding.id,finding]))
  const consumed=new Set(), merged=[]
  const votes=Map.groupBy(report.assessments??[],vote=>vote.findingId)
  for (const group of report.groups??[]) {
    const members=group.members.map(id=>byId.get(id))
    if (members.some(finding=>!finding)) continue
    for (const finding of members) consumed.add(finding.id)
    if (group.status==='rejected') continue
    const primary=byId.get(group.primary)
    const state=members.some(finding=>finding.state==='open')?'open':primary.state
    const references=members.flatMap(finding=>[...(finding.related??[]),...(finding.id===primary.id?[]:[{path:finding.path,side:finding.side,line:finding.line,symbol:'Peer finding'}])])
    for(const member of members)for(const vote of votes.get(member.id)??[])if(vote.verdict==='confirm'||group.status==='disputed'&&vote.verdict==='reject')
      references.push(...vote.references.map(ref=>({...ref,symbol:'Peer evidence'})))
    const related=[...new Map(references.map(ref=>[JSON.stringify([ref.path,ref.side,ref.line]),ref])).values()]
    merged.push({...primary,state,related,consensus:{id:group.id,status:group.status,roles:group.roles,members:group.members}})
  }
  return [...raw.filter(finding=>!consumed.has(finding.id)),...merged]
}
