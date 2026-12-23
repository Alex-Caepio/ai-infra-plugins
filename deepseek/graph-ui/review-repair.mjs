import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { reviewPath } from './review-snapshot.mjs'
import { packReviewRecords } from './review-model.mjs'
import { compareFixFiles } from './review-versions.mjs'

const exec=promisify(execFile), maxFile=2*1024*1024
export const contentDigest=value=>createHash('sha256').update(value).digest('hex')
const text=(value,n)=>typeof value==='string'?value.trim().slice(0,n):''

// Captures contain plain files copied from Git-known paths. Verify their bytes
// before giving a native fixer access and preserve UTF-8 byte identity.
export async function capturedText(snapshot,path,signal) {
  signal?.throwIfAborted()
  const entry=snapshot.entries.get(path)
  if (!reviewPath(path)||!entry?.digest||entry.unsupported) return null
  const bytes=await readFile(join(snapshot.directory,path),{signal})
  if (bytes.length>maxFile||bytes.includes(0)||contentDigest(bytes)!==entry.digest) return null
  try {return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)} catch {return null}
}

// Exact matches often contain unchanged context from another proposal. Trim
// it before assigning ownership, keeping both halves of a surrogate together.
function replacement(at,before,after,issueIds) {
  let left=0,right=0
  const limit=Math.min(before.length,after.length)
  while(left<limit&&before[left]===after[left])left++
  if(left&&/[\uD800-\uDBFF]/.test(before[left-1]))left--
  while(right<limit-left&&before.at(-1-right)===after.at(-1-right))right++
  if(right&&/[\uDC00-\uDFFF]/.test(before.at(-right)))right--
  return {start:at+left,end:at+before.length-right,text:after.slice(left,after.length-right),issueIds}
}

// Edits enter in staged coordinates. Translate them back to the original
// capture so any subset can be composed without replaying rejected changes.
function stageEdit(file,at,oldText,newText,issueIds) {
  const next=replacement(at,oldText,newText,issueIds),edits=[]
  let index=0
  for(const edit of file.edits){
    const stagedEnd=edit.start+edit.text.length
    const same=edit.issueIds.length===issueIds.length&&edit.issueIds.every(id=>issueIds.includes(id))
    // An insertion exactly on a draft boundary has ambiguous ownership.
    const adjacent=same||next.start===next.end
    if(stagedEnd<next.start||!adjacent&&stagedEnd===next.start){
      next.start+=edit.end-stagedEnd;next.end+=edit.end-stagedEnd
      edits.push(edit)
    }else if(edit.start>next.end||!adjacent&&edit.start===next.end)break
    else {
      if(!same)throw new Error('This change overlaps another proposal. Keep edits independent or revise the shared edit with the same issue IDs.')
      // Compose two revisions of the same proposal, preserving the portions
      // of the previous replacement outside this exact match.
      next.text=edit.text.slice(0,Math.max(0,next.start-edit.start))+next.text+edit.text.slice(Math.max(0,next.end-edit.start))
      next.start=Math.min(edit.start,next.start)
      next.end=edit.end+Math.max(0,next.end-stagedEnd)
    }
    index++
  }
  const original=(file.before??'').slice(next.start,next.end)
  if(original!==next.text)edits.push(replacement(next.start,original,next.text,issueIds))
  return edits.concat(file.edits.slice(index))
}

const bounded=value=>value.isWellFormed()&&!value.includes('\0')&&Buffer.byteLength(value)<=maxFile

// A revision is a complete replacement for one finding against the same
// capture. Keep shared edits for their other owners, including new files.
export function replaceFixProposal(changes,issueId,replacement) {
  const files=new Map()
  for(const {path,before,edits} of changes){
    const remaining=[]
    for(const edit of edits){
      const issueIds=edit.issueIds.filter(id=>id!==issueId)
      if(issueIds.length)remaining.push({...edit,issueIds})
    }
    files.set(path,{path,before,edits:remaining})
  }
  for(const {path,before,edits} of replacement){
    const file=files.get(path)??{path,before,edits:[]}
    if(file.before!==before)throw new Error('The revised proposal uses a different capture for '+path)
    for(const edit of edits){
      if(edit.issueIds.length!==1||edit.issueIds[0]!==issueId)throw new Error('A revision can only replace the requested issue.')
      file.edits.push({...edit,issueIds:[issueId]})
    }
    // At a common start, insertions precede replacements. Identical edits
    // belong to both proposals but must be applied only once.
    file.edits.sort((a,b)=>a.start-b.start||a.end-b.end||(a.text<b.text?-1:a.text>b.text?1:0))
    const merged=[]
    for(const edit of file.edits){
      const last=merged.at(-1)
      if(last&&last.start===edit.start&&last.end===edit.end&&last.text===edit.text)last.issueIds.push(...edit.issueIds)
      else merged.push(edit)
    }
    file.edits=merged
    files.set(path,file)
  }
  return [...files.values()].filter(file=>file.edits.length)
}

// Sorted half-open ranges can touch. Two insertions at the same offset
// (including competing versions of a new file) have no unambiguous order.
const overlap=(left,right)=>right.start<left.end||left.start===left.end&&left.start===right.start&&right.start===right.end

export function fixConflicts(changes) {
  const conflicts=new Map()
  function add(id,other){
    if(!conflicts.has(id))conflicts.set(id,new Set())
    conflicts.get(id).add(other)
  }
  for(const {edits} of changes)for(let i=0;i<edits.length;i++){
    for(let j=i+1;j<edits.length&&overlap(edits[i],edits[j]);j++){
      for(const a of edits[i].issueIds)for(const b of edits[j].issueIds){add(a,b);add(b,a)}
    }
  }
  return conflicts
}

// Both the preview and the final write use this projection. An edit explicitly
// shared by multiple findings contributes its bytes only once.
export function selectFixChanges(changes,acceptedIds) {
  const selected=new Set(acceptedIds),result=[]
  for(const {path,before,edits} of changes){
    const source=before??'',issues=new Set()
    let offset=0,after='',previous
    for(const edit of edits){
      const owners=edit.issueIds.filter(id=>selected.has(id))
      if(!owners.length)continue
      if(previous&&overlap(previous,edit))throw new Error('The selected fixes conflict in '+path+'. Choose one or ask Fixer to revise it.')
      previous=edit
      owners.forEach(id=>issues.add(id))
      after+=source.slice(offset,edit.start)+edit.text
      offset=edit.end
    }
    if(!issues.size)continue
    after+=source.slice(offset)
    if(!bounded(after))throw new Error('The selected proposals exceed the text limit for '+path)
    if(after!==before)result.push({path,before,after,issues:[...issues]})
  }
  return result
}

// The Fixer cites the same version-to-version hunks displayed by the graph.
// The model sees bounded excerpts, while IDs cover the full changes.
function revisionHunks(prior,changes) {
  const records=[]
  for(const file of compareFixFiles(prior,changes)){
    const rows=Map.groupBy(file.diff.rows.filter(row=>row.hunkId),row=>row.hunkId)
    for(const hunk of file.hunks){
      const lines=rows.get(hunk.id)??[]
      const sample=lines.length>6?[...lines.slice(0,3),null,...lines.slice(-3)]:lines
      const code=sample.map(row=>row===null?'…':(row.kind==='added'?'+':'-')+
        (row.text.length>240?row.text.slice(0,240).toWellFormed()+'…':row.text)).join('\n')
      records.push({type:'fix-hunk',path:file.path,status:file.status,...hunk,beforeEol:file.beforeEol,afterEol:file.afterEol,code})
    }
  }
  return records
}

function validateResponses(input,commentIds,hunkIds) {
  if(!Array.isArray(input)||input.length!==commentIds.size)
    throw new Error('Include one response per fix-comment in graph_fix_finish.responses.')
  const remaining=new Set(commentIds)
  return input.map(item=>{
    if(!remaining.delete(item?.commentId))throw new Error('Use each fix-comment id exactly once as commentId.')
    const {commentId,status,hunkIds:refs}=item,reason=text(item.reason,1800)
    if(!['addressed','partial','unresolved'].includes(status)||!reason)
      throw new Error('Each comment needs a status (addressed, partial or unresolved) and a reason.')
    if(!Array.isArray(refs)||new Set(refs).size!==refs.length||refs.some(id=>!hunkIds.has(id)))
      throw new Error('Use distinct hunkIds from the latest graph_fix_diff result for each comment.')
    if(status==='unresolved'?refs.length:!refs.length)
      throw new Error('Cite changed hunks for addressed or partial feedback. Use an empty hunkIds array for unresolved feedback.')
    return {commentId,status,reason,hunkIds:[...refs]}
  })
}

// Edits are proposals against an immutable capture. The model has no direct
// filesystem tool and cannot write into the user's checkout while reasoning.
export function createFixAssignment({baseline,issues,records,allowedPaths,signal,budget=12000,onProgress=()=>{}}) {
  const ids=new Set(issues.map(issue=>issue.id)), allowed=new Set(allowedPaths), dirs=new Set([...allowed].map(dirname))
  const pages=packReviewRecords([{type:'fix-scope',issues:issues.map(({id,finding})=>({id,path:finding.path,side:finding.side,line:finding.line,title:finding.title}))},
    ...issues.map(issue=>({type:'confirmed-finding',...issue})),...records,...[...allowed].map(path=>({type:'editable-path',path,exists:baseline.entries.has(path)}))],{page:999999999,totalPages:999999999},budget)
  const visited=new Set(), files=new Map()
  const commentIds=new Set(records.filter(record=>record.type==='fix-comment').map(record=>record.id))
  const prior=records.filter(record=>record.type==='prior-fix')
  const netChanges=()=>[...files.values()].filter(file=>file.before!==file.after)
  let result=null,comparison
  const assertActive=()=>{signal.throwIfAborted();if(result)throw new Error('The fixer already submitted its final result.')}
  const issueList=value=>{
    if (!Array.isArray(value)||!value.length||value.some(id=>!ids.has(id))) throw new Error('Associate every edit with at least one confirmed issue ID.')
    return [...new Set(value)]
  }
  function progress(callId) { onProgress({pagesRead:visited.size,totalPages:pages.length,plannedFiles:[...files.values()].filter(file=>file.before!==file.after).length,callId}) }
  function context(page,callId) {
    assertActive()
    if (!Number.isSafeInteger(page)||page<1||page>pages.length)throw new Error('Choose a valid evidence page.')
    visited.add(page);progress(callId)
    return {page,totalPages:pages.length,nextPage:page<pages.length?page+1:null,records:pages[page-1]}
  }
  function currentDiff() {
    if(!comparison){
      const hunks=revisionHunks(prior,netChanges())
      const groups=packReviewRecords(hunks,{page:999999999,totalPages:999999999,nextPage:999999999},budget)
      comparison={pages:groups.length?groups:[[]],visited:new Set(),ids:new Set(hunks.map(hunk=>hunk.id))}
    }
    return comparison
  }
  function diff(page,callId) {
    assertActive()
    if(!commentIds.size||!prior.length)throw new Error('graph_fix_diff is for a revision with a prior fix and line comments.')
    const current=currentDiff(),totalPages=current.pages.length
    if(!Number.isSafeInteger(page)||page<1||page>totalPages)throw new Error('Choose a valid graph_fix_diff page starting at 1.')
    current.visited.add(page);progress(callId)
    return {page,totalPages,nextPage:page<totalPages?page+1:null,records:current.pages[page-1]}
  }
  async function read(path,offset=0,callId) {
    assertActive()
    if (!reviewPath(path)||!allowed.has(path)&&!files.has(path)) throw new Error('Choose a captured file in the confirmed dependency scope.')
    if (!files.has(path)) {
      const before=await capturedText(baseline,path,signal)
      if (before===null) throw new Error('The captured file is unavailable as editable text.')
      if(!files.has(path))files.set(path,{path,before,after:before,edits:[]})
    }
    const file=files.get(path)
    if (!Number.isSafeInteger(offset)||offset<0||offset>file.after.length)throw new Error('Invalid source offset.')
    let end=Math.min(file.after.length,offset+Math.min(8000,Math.floor(budget/2)))
    while(end>offset&&Buffer.byteLength(JSON.stringify(file.after.slice(offset,end)))>Math.min(9000,budget-600))end=offset+Math.floor((end-offset)/2)
    if(end<file.after.length&&end>offset&&/[\uD800-\uDBFF]/.test(file.after[end-1]))end--
    if(end===offset&&offset<file.after.length)throw new Error('The selected source fragment cannot fit in context.')
    progress(callId)
    return {path,offset,nextOffset:end<file.after.length?end:null,length:file.after.length,source:file.after.slice(offset,end)}
  }
  function edit({path,oldText,newText,issueIds},callId) {
    assertActive()
    const linked=issueList(issueIds),file=files.get(path)
    if (!file)throw new Error('Read the captured file before editing it.')
    if(typeof oldText!=='string'||!oldText.isWellFormed()||(!oldText&&file.after!=='')||typeof newText!=='string'||oldText===newText)throw new Error('Provide different exact old and new source text.')
    const at=file.after.indexOf(oldText)
    if(at<0||oldText&&file.after.indexOf(oldText,at+1)>=0)throw new Error('The exact old text must occur once in the current staged source. Read it again.')
    const after=file.after.slice(0,at)+newText+file.after.slice(at+oldText.length)
    if(!bounded(after))throw new Error('The replacement is not bounded UTF-8 text.')
    file.edits=stageEdit(file,at,oldText,newText,linked)
    comparison=undefined
    file.after=after
    if(file.before===null&&!after)files.delete(path)
    progress(callId)
    return {accepted:true,path,digest:contentDigest(after),issueIds:linked}
  }
  function create({path,source,issueIds},callId) {
    assertActive()
    const linked=issueList(issueIds)
    if(!reviewPath(path)||baseline.entries.has(path)||files.has(path)||!dirs.has(dirname(path)))throw new Error('Choose a new file within a captured dependency directory.')
    if(typeof source!=='string'||!source||!bounded(source))throw new Error('Provide nonempty bounded UTF-8 source text.')
    comparison=undefined
    files.set(path,{path,before:null,after:source,edits:[{start:0,end:0,text:source,issueIds:linked}]});progress(callId)
    return {accepted:true,path,digest:contentDigest(source),issueIds:linked}
  }
  function finish(input,callId) {
    assertActive()
    if(visited.size!==pages.length)throw new Error('Read every evidence page before completing fixes.')
    if(!Array.isArray(input?.items)||input.items.length!==ids.size)throw new Error('Report a result for each confirmed issue.')
    const outcomes=new Map()
    for(const item of input.items) {
      if(!ids.has(item?.id)||outcomes.has(item.id)||!['addressed','unresolved'].includes(item.status)||!text(item.reason,1800))throw new Error('Each issue requires one valid status and explanation.')
      outcomes.set(item.id,{id:item.id,status:item.status,reason:text(item.reason,1800)})
    }
    const changes=netChanges()
    for(const outcome of outcomes.values()) {
      const owned=changes.some(file=>file.edits.some(edit=>edit.issueIds.includes(outcome.id)))
      if(outcome.status==='unresolved'&&owned)throw new Error('Revert unfinished proposals before marking an issue unresolved.')
      if(outcome.status==='addressed'&&!owned)throw new Error('An addressed issue must have a net source change.')
    }
    const projected=selectFixChanges(changes,ids)
    if(changes.some((file,i)=>file.path!==projected[i]?.path||file.after!==projected[i].after))
      throw new Error('The individual proposals do not reproduce the staged source. Review each edit before finishing.')
    let responses
    if(changes.length&&commentIds.size&&prior.length){
      const current=currentDiff()
      if(current.ids.size){
        if(current.visited.size!==current.pages.length)throw new Error('Read every graph_fix_diff page after your last edit before responding to comments.')
        responses=validateResponses(input.responses,commentIds,current.ids)
      }
    }
    result={complete:true,items:[...outcomes.values()],summary:text(input.summary,3000),callId,...(responses&&{responses})}
    progress(callId)
    return {complete:true,changedFiles:changes.map(file=>file.path),items:result.items}
  }
  return {context,read,edit,create,diff,finish,result:()=>result??{complete:false},changes:()=>result?netChanges().map(file=>({...file,issues:[...new Set(file.edits.flatMap(edit=>edit.issueIds))]})):[]}
}

async function currentFile(root,path) {
  const full=join(root,path)
  if(!reviewPath(path)||await realpath(dirname(full))!==dirname(full))throw new Error('Fix target escapes the captured workspace.')
  let info
  try{info=await lstat(full)}catch(error){if(error.code==='ENOENT')return null;throw error}
  if(!info.isFile()||await realpath(full)!==full)throw new Error('Fix target is not a regular project file.')
  const handle=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=await handle.stat()
    if(!stat.isFile()||stat.size>maxFile)throw new Error('Fix target is unavailable or too large.')
    const bytes=await handle.readFile(),after=await handle.stat()
    if(stat.ino!==info.ino||stat.dev!==info.dev||stat.mtimeMs!==after.mtimeMs||stat.size!==after.size)throw new Error('Fix target changed while being checked.')
    return {digest:contentDigest(bytes),mode:stat.mode&0o777,bytes}
  }finally{await handle.close()}
}

async function prepare(full,bytes,mode) {
  const temp=join(dirname(full),'.graph-map-fix-'+randomUUID())
  const handle=await open(temp,'wx',0o600)
  try {await handle.writeFile(bytes);await handle.chmod(mode);await handle.sync();await handle.close();return temp}
  catch(error){await handle.close().catch(()=>{});await rm(temp,{force:true});throw error}
}

// Preflight every target, stage same-directory replacements, then recheck each
// target immediately before install. Failed transactions restore only files
// whose content still matches our applied bytes, preserving external edits.
export async function applyFixChanges(root,changes,signal) {
  const prepared=[], applied=[]
  if(await realpath(root)!==root)throw new Error('Selected workspace changed.')
  try {
    for(const change of changes) {
      signal.throwIfAborted()
      const current=await currentFile(root,change.path), expected=change.before===null?null:contentDigest(change.before)
      if((current?.digest??null)!==expected)throw new Error('Workspace changed before applying fix: '+change.path)
      if(expected===null) {
        try {
          await exec('git',['--no-optional-locks','-c','core.fsmonitor=false','check-ignore','--quiet','--',change.path],{cwd:root,signal,timeout:10000})
          throw new Error('New fix file is ignored by Git: '+change.path)
        }catch(error){if(error.code!==1)throw error}
      }
      const full=join(root,change.path),mode=current?.mode??0o644
      const temp=await prepare(full,Buffer.from(change.after),mode)
      prepared.push({change,full,temp,mode,expected,original:current?.bytes??null,digest:contentDigest(change.after)})
    }
    for(const entry of prepared) {
      signal.throwIfAborted()
      const current=await currentFile(root,entry.change.path)
      if((current?.digest??null)!==entry.expected||current&&current.mode!==entry.mode)throw new Error('Workspace changed during fix: '+entry.change.path)
      if(entry.expected===null)await link(entry.temp,entry.full)
      else await rename(entry.temp,entry.full)
      applied.push(entry)
    }
    return applied.map(entry=>({path:entry.change.path,beforeDigest:entry.expected,afterDigest:entry.digest,issueIds:entry.change.issues}))
  }catch(error){
    const conflicts=[]
    for(const entry of applied.reverse())try{
      const current=await currentFile(root,entry.change.path)
      if(current?.digest!==entry.digest||current.mode!==entry.mode){conflicts.push(entry.change.path);continue}
      if(entry.original===null)await rm(entry.full)
      else {
        const backup=await prepare(entry.full,entry.original,entry.mode)
        try{await rename(backup,entry.full)}finally{await rm(backup,{force:true})}
      }
    }catch{conflicts.push(entry.change.path)}
    if(conflicts.length){const failure=new Error(String(error.message)+'; concurrent edits could not be rolled back: '+conflicts.join(', '));failure.appliedPaths=conflicts;throw failure}
    throw error
  }finally{await Promise.allSettled(prepared.map(entry=>rm(entry.temp,{force:true})))}
}
