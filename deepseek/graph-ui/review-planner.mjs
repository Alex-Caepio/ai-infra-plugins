import { reviewers } from './review-model.mjs'
import { lineDiff } from './review-snapshot.mjs'

const allRoles=Object.keys(reviewers)
const docPath=path=>/(?:^|\/)docs?\//i.test(path)||/\.(?:md|rst|adoc|txt)$/i.test(path)
const testPath=path=>/(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)|(?:[._-](?:test|spec)\.|Test\.[^.]+$)/i.test(path)
const apiPath=path=>/(?:^|\/)(?:api|routes?|controllers?|migrations?|schemas?|models?|entities|contracts?|auth)(?:\/|$)|\.(?:proto|graphql|sql)$/i.test(path)
const roleNames=new Set(allRoles)

// Bounded breadth-first traversal is used only to estimate ranking cost.
// Evidence collection still traverses the complete resolved graph.
function callerEstimate(index,path) {
  const reached=new Set(), cap=512
  for(const phase of ['before','after']) {
    const queue=[path],seen=new Set(queue)
    for(let i=0;i<queue.length&&reached.size<cap;i++) {
      for(const edge of index.incoming.get(queue[i])??[]) {
        if(!Object.keys(edge[phase]??{}).length||seen.has(edge.source))continue
        seen.add(edge.source);queue.push(edge.source);reached.add(edge.source)
        if(reached.size>=cap)break
      }
    }
  }
  reached.delete(path)
  return {count:reached.size,capped:reached.size>=cap-1}
}

export function planFile(review,file,requirements='',smart=true) {
  const callers=callerEstimate(review.index,file.path),outgoing=review.index.outgoing.get(file.path)??[],incoming=review.index.incoming.get(file.path)??[]
  const changedLinks=new Set([...incoming,...outgoing].filter(edge=>edge.change!=='unchanged').map(edge=>edge.id)).size
  const volume=(file.additions??0)+(file.deletions??0),contents=review.contents?.[file.path]
  const changedText=contents?lineDiff(contents.oldText,contents.newText).rows.filter(row=>row.kind!=='context').map(row=>row.text).join('\n'):''
  const contract=apiPath(file.path)||file.symbols?.some(symbol=>symbol.status==='added'||symbol.status==='removed'||symbol.before&&symbol.after&&symbol.before.signature!==symbol.after.signature)||/\b(?:export|public|interface|type|schema|route|endpoint|migration|protobuf)\b/i.test(changedText)
  const sensitive=/(?:^|\/)(?:auth|security|payments?|billing|permissions?|database)(?:\/|$)/i.test(file.path)||/\b(?:authorization|permission|authentication|transaction|sanitize|validate|token)\b/i.test(changedText)
  const performance=/\b(?:for|while|map|reduce|filter|await|query|select|fetch|cache|index|join)\b/i.test(changedText)||callers.count>=12
  const cycle=(review.cycles?.evidence??[]).some(edge=>edge.path===file.path||edge.target===file.path)
  const test=testPath(file.path),docs=docPath(file.path)
  const reasons=[],selected=new Set(docs?['requirements','simplicity']:['logic','tests'])
  let score=Math.min(20,Math.round(Math.log2(1+volume)*3))+Math.min(30,Math.round(Math.log2(1+callers.count)*5))
  if(callers.count)reasons.push(`${callers.capped?'At least ':''}${callers.count} transitive callers`)
  if(volume>=30){score+=8;selected.add('simplicity');reasons.push('Large source change')}
  if(file.status==='added'||file.status==='removed'){score+=8;selected.add('architecture');selected.add('contracts');reasons.push('File added or removed')}
  if(changedLinks){score+=Math.min(20,changedLinks*3);selected.add('architecture');reasons.push(`${changedLinks} changed dependency links`)}
  if(contract&&!docs){score+=12;selected.add('contracts');reasons.push('Public contract or data boundary')}
  if(sensitive&&!docs){score+=18;selected.add('contracts');selected.add('architecture');reasons.push('Sensitive business or data boundary')}
  if(performance&&!docs){score+=8;selected.add('performance');reasons.push('Performance-sensitive code or broad impact')}
  if(cycle){score+=20;selected.add('architecture');reasons.push('New dependency cycle')}
  if(typeof requirements==='string'&&requirements.trim())selected.add('requirements')
  if(test){score+=4;selected.add('tests');reasons.push('Test change')}
  if(docs&&!changedLinks&&!callers.count){score=Math.min(score,12);reasons.push('Documentation-only scope')}
  if(!file.diffAvailable){score+=20;reasons.push('Source diff unavailable')}
  const risk=score>=55?'high':score>=27?'medium':'low'
  if(risk==='high'&&!docs)for(const role of allRoles)selected.add(role)
  return {path:file.path,score,risk,reasons:reasons.length?reasons:['Localized change'],roles:smart?allRoles.filter(role=>selected.has(role)):allRoles,
    callers:callers.count,callersCapped:callers.capped,changedLinks,diffAvailable:file.diffAvailable===true}
}
export function planReview(review,{requirements='',limit=Infinity,smart=true,paths}={}) {
  const permitted=paths?new Set(paths):null
  const entries=review.files.filter(file=>!permitted||permitted.has(file.path)).map(file=>planFile(review,file,requirements,smart))
    .sort((a,b)=>b.score-a.score||b.callers-a.callers||a.path.localeCompare(b.path))
  const selected=entries.filter(item=>item.diffAvailable).slice(0,limit)
  return {mode:smart?'smart':'all',files:entries,selected:selected.map(item=>item.path),total:entries.length,plannedCalls:selected.reduce((sum,item)=>sum+item.roles.length,0),allRoleCalls:selected.length*allRoles.length}
}
export function selectedRoles(review,file,input,requirements='') {
  const roles=[...new Set(input??[])]
  if(roles.length===1&&roles[0]==='smart')return planFile(review,file,requirements,true).roles
  if(!roles.length||roles.some(role=>!roleNames.has(role)))throw new Error('Choose reviewer roles.')
  return roles
}
