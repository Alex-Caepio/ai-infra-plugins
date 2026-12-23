import { randomUUID } from 'node:crypto'
import { digest } from './review-analysis.mjs'
import { contentDigest, replaceFixProposal, selectFixChanges } from './review-repair.mjs'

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

export function revisedDraft(draft,issueId,changes,summary) {
  const previous=feedbackFor(draft,issueId)
  const replacement=replaceFixProposal(draft.changes,issueId,changes)
  const files=selectFixChanges(replacement,[issueId])
  if(!files.length||fingerprint(files)===fingerprint(selectFixChanges(draft.changes,[issueId])))
    throw new Error('Fixer returned no changes to the preview. Your comments and previous proposal are still available.')
  const history=[...previous.history,{version:previous.version,comments:previous.comments,summary}]
  return saveFeedback({...draft,changes:replacement},{id:issueId,version:previous.version+1,commentVersion:0,comments:[],history})
}
