import { digest } from './review-analysis.mjs'
import { lineDiff } from './review-snapshot.mjs'

function lineEndings(text) {
  if(text===null)return 'New file'
  if(!text)return 'Empty file'
  const crlf=text.includes('\r\n'),lf=/(^|[^\r])\n/.test(text)
  const style=crlf&&lf?'Mixed LF/CRLF':crlf?'CRLF':lf?'LF':''
  return [style,!text.endsWith('\n')?'No final newline':''].filter(Boolean).join(' · ')
}

export function previewFile({path,before,after}) {
  const beforeEol=lineEndings(before),afterEol=lineEndings(after)
  // The normal review diff normalizes CRLF. Make changed or mixed line
  // endings visible here, including when those are the only edits.
  const visible=text=>beforeEol===afterEol&&!beforeEol.startsWith('Mixed')?text:text.replaceAll('\r','␍')
  return {path,status:before===null?'added':'modified',beforeEol,afterEol,diff:lineDiff(visible(before??''),visible(after))}
}

// Captured text and Fixer edits are NUL-free. Mark carriage returns and
// differing final newlines during alignment so an EOL-only change has an
// addressable block, even when the code contains a literal ␍ symbol.
function versionDiff(before,after) {
  const newlineChanged=!!before?.endsWith('\n')!==!!after?.endsWith('\n')
  const encode=text=>(text??'').replaceAll('\r','\0r')+(newlineChanged&&text&&!text.endsWith('\n')?'\0e':'')
  const diff=lineDiff(encode(before),encode(after))
  for(const row of diff.rows)if(row.text.includes('\0'))row.text=row.text.replaceAll('\0r','␍').replaceAll('\0e','')
  // Creating or dropping a completely empty file still needs a visible target.
  if(!diff.rows.length)diff.rows.push(before===null
    ?{kind:'added',oldLine:null,newLine:1,text:'[Empty file]'}
    :{kind:'removed',oldLine:1,newLine:null,text:'[Empty file]'})
  return diff
}

function tagHunks(rows,identity) {
  const hunks=[]
  let index=0
  while(index<rows.length){
    if(rows[index].kind==='context'){index++;continue}
    const first=index
    const range={oldStart:null,oldEnd:null,newStart:null,newEnd:null}
    while(index<rows.length&&rows[index].kind!=='context'){
      const {oldLine,newLine}=rows[index++]
      if(oldLine!==null){range.oldStart??=oldLine;range.oldEnd=oldLine}
      if(newLine!==null){range.newStart??=newLine;range.newEnd=newLine}
    }
    const id=digest([identity,range]).slice(0,20)
    for(let i=first;i<index;i++)rows[i].hunkId=id
    hunks.push({id,...range})
  }
  return hunks
}

// Proposals contain only changed paths. Omission restores the captured
// source, or removes a file if it existed only in the earlier proposal.
export function compareFixFiles(previous,next) {
  const old=new Map(previous.map(file=>[file.path,file]))
  const current=new Map(next.map(file=>[file.path,file]))
  const files=[]
  for(const path of [...new Set([...old.keys(),...current.keys()])].sort()){
    const left=old.get(path),right=current.get(path)
    if(left&&right&&left.before!==right.before)throw new Error('The compared fixes use different captures for '+path)
    const before=left?left.after:right.before,after=right?right.after:left.before
    if(before===after)continue
    const status=before===null?'added':after===null?'removed':'modified'
    const diff=versionDiff(before,after)
    const hunks=tagHunks(diff.rows,digest([path,before,after]))
    files.push({path,status,diff,hunks,beforeEol:lineEndings(before),afterEol:after===null?'Removed file':lineEndings(after)})
  }
  return files
}
