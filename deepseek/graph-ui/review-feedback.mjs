import { randomUUID } from 'node:crypto'
import { digest } from './review-analysis.mjs'
import { contentDigest, replaceFixProposal, selectFixChanges } from './review-repair.mjs'
import { compareFixFiles } from './review-versions.mjs'

export function encodeDraft(draft) {
  const body=JSON.stringify(draft)
  if(Buffer.byteLength(body)>48*1024*1024)throw new Error('The fix preview is too large. Prepare fewer findings at once.')
  return body
}

// Drafts saved before line comments were introduced start at version 1.
export function feedbackFor(draft,id) {
  return draft.feedback?.find(item=>item.id===id)??{id,version:1,commentVersion:0,comments:[],history:[]}
}

function saveFeedback(draft,item) {
  return {...draft,feedback:[...(draft.feedback??[]).filter(other=>other.id!==item.id),item]}
}

function fingerprint(files) {
  return digest(files.map(({path,before,after})=>[path,before===null?null:contentDigest(before),contentDigest(after)])
    .sort(([a],[b])=>a<b?-1:a>b?1:0))
}

// A sibling proposal can change ownership of a shared edit without changing
// this diff. Only the exact projection and this discussion affect approval.
export function proposalToken(repairId,number,draft,id) {
  const {version,commentVersion,comments}=feedbackFor(draft,id)
  return digest([repairId,number,id,version,commentVersion,comments,fingerprint(selectFixChanges(draft.changes,[id]))])
}

// Look up code in the server's captured or proposed source. Never accept a
// client-provided excerpt or map an old line onto a different revision.
function sourceLines(files) {
  const lines=new Map()
  return ({path,side,line})=>{
    const file=files.find(file=>file.path===path)
    if(!file||!['before','after'].includes(side)||!Number.isSafeInteger(line)||line<1)
      throw new Error('Choose a line on the current fix preview.')
    const key=side+':'+path
    if(!lines.has(key)){
      const text=file[side]??''
      lines.set(key,text===''?[]:text.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n'))
    }
    const code=lines.get(key)[line-1]
    if(code===undefined)throw new Error('That line does not exist on this side of the fix preview.')
    return code
  }
}

export function changeComment(draft,input) {
  const {issueId,commentId,path,side,line}=input
  const feedback=feedbackFor(draft,issueId),comments=[...feedback.comments]
  const index=comments.findIndex(item=>item.id===commentId)
  if((commentId!==undefined||input.remove===true)&&index<0)throw new Error('Choose a comment on the current proposal.')
  if(input.remove===true)comments.splice(index,1)
  else {
    const body=typeof input.body==='string'?input.body.trim():''
    if(!body||body.length>3000||!body.isWellFormed()||body.includes('\0'))throw new Error('Enter a line comment of 1 to 3000 characters.')
    if(index>=0)comments[index]={...comments[index],body}
    else {
      sourceLines(selectFixChanges(draft.changes,[issueId]))({path,side,line})
      comments.push({id:randomUUID(),path,side,line,body})
    }
  }
  return saveFeedback(draft,{...feedback,commentVersion:feedback.commentVersion+1,comments})
}

export function revisionEvidence(draft,issueId) {
  const {version,comments}=feedbackFor(draft,issueId)
  if(!comments.length)throw new Error('Save at least one line comment before sending this fix back.')
  const files=selectFixChanges(draft.changes,[issueId]),lookup=sourceLines(files)
  return [
    ...comments.map(comment=>({type:'fix-comment',issueId,version,...comment,code:lookup(comment)})),
    ...files.map(({path,before,after})=>({type:'prior-fix',issueId,version,path,before,after}))
  ]
}

// Store edits in captured coordinates, never a copy of the entire project or
// the other proposals. Keep one baseline per path even when a later version
// drops a file. No comparison depends on what is in the checkout today.
function ownedEdits(changes,owners) {
  const files=[]
  for(const {path,edits} of changes){
    const selected=[]
    for(const edit of edits){
      const issueIds=edit.issueIds.filter(id=>owners.has(id))
      if(issueIds.length)selected.push({...edit,issueIds})
    }
    if(selected.length)files.push({path,edits:selected})
  }
  return files
}

function withBaselines(draft,changes,feedback) {
  const original=new Map([...(draft.retired??[]),...draft.changes].map(file=>[file.path,file.before]))
  const retired=new Map()
  for(const item of feedback)for(const version of item.history)for(const {path} of version.files??[]){
    if(!original.has(path))throw new Error('Missing capture for an earlier version of '+path)
    retired.set(path,{path,before:original.get(path)})
  }
  for(const file of changes)retired.delete(file.path)
  return {changes,feedback,retired:[...retired.values()]}
}

export function revisedDraft(draft,issueId,changes,summary,responses) {
  const previous=feedbackFor(draft,issueId)
  const replacement=replaceFixProposal(draft.changes,issueId,changes)
  const prior=selectFixChanges(draft.changes,[issueId]),files=selectFixChanges(replacement,[issueId])
  if(!files.length||fingerprint(files)===fingerprint(prior))
    throw new Error('Fixer returned no changes to the preview. Your comments and previous proposal are still available.')
  const lookup=sourceLines(prior)
  const replies=previous.comments.map(comment=>{
    const reply=responses?.find(item=>item.commentId===comment.id)
    if(!reply)throw new Error('Fixer did not report how it handled every comment. The earlier preview is still available.')
    const code=lookup(comment)
    return {...reply,code:code.length>500?code.slice(0,500).toWellFormed()+'…':code}
  })
  const history=[...previous.history,{version:previous.version,comments:previous.comments,summary,
    responses:replies,files:ownedEdits(draft.changes,new Set([issueId]))}]
  const next=saveFeedback(draft,{id:issueId,version:previous.version+1,commentVersion:0,comments:[],history})
  return {...next,...withBaselines(draft,replacement,next.feedback)}
}

// Old installations saved only the discussion. Never guess historical source
// or attribute an edit by proximity to a comment.
export function versionInfo(draft,issueId) {
  const item=feedbackFor(draft,issueId)
  const versions=item.history.filter(entry=>entry.files?.length).map(entry=>entry.version).concat(item.version)
  const history=item.history.map(({version,comments,summary,responses})=>({
    version,comments,summary,available:versions.includes(version)&&versions.includes(version+1),
    responses:responses??comments.map(({id})=>({commentId:id,status:'unlinked',hunkIds:[],reason:'No changes were recorded for this comment in the earlier preview format.'}))
  }))
  return {versions,history}
}

export function compareProposals(draft,issueId,fromVersion,toVersion) {
  const info=versionInfo(draft,issueId),item=feedbackFor(draft,issueId)
  if(!info.versions.includes(fromVersion)||!info.versions.includes(toVersion)||fromVersion>=toVersion)
    throw new Error('Select two available versions of the same proposal, earlier version first.')
  const original=new Map([...(draft.retired??[]),...draft.changes].map(file=>[file.path,file.before]))
  function project(version) {
    if(version===item.version)return selectFixChanges(draft.changes,[issueId])
    const {files}=item.history.find(entry=>entry.version===version)
    return selectFixChanges(files.map(file=>({...file,before:original.get(file.path)})),[issueId])
  }
  return {...info,issueId,fromVersion,toVersion,files:compareFixFiles(project(fromVersion),project(toVersion))}
}

// Archive only accepted, versioned proposals. In particular, do not retain
// rejected edits, unsent notes, or validation settings with the comparison.
export function comparisonArchive(draft,accepted) {
  const feedback=(draft.feedback??[]).filter(item=>accepted.includes(item.id)&&item.history.some(entry=>entry.files?.length))
    .map(({id,version,history})=>({id,version,history}))
  if(!feedback.length)return null
  const original=new Map(draft.changes.map(file=>[file.path,file.before]))
  const changes=ownedEdits(draft.changes,new Set(feedback.map(item=>item.id)))
    .map(file=>({...file,before:original.get(file.path)}))
  return withBaselines(draft,changes,feedback)
}
