import assert from 'node:assert/strict'
import test from 'node:test'
import { compareFixFiles, previewFile } from '../graph-ui/review-versions.mjs'
import { changeComment, compareProposals, comparisonArchive, revisedDraft, versionInfo } from '../graph-ui/review-feedback.mjs'

const file=(path,after,before='captured\n')=>({path,before,after})

test('an accepted proposal retains dropped captures but excludes rejected edits and unsent notes',()=>{
  const first={path:'a.js',before:'1\n2\n',edits:[
    {start:0,end:1,text:'one',issueIds:['keep']},
    {start:2,end:3,text:'rejected',issueIds:['other']},
  ]}
  const dropped={path:'b.js',before:'initial\n',edits:[{start:0,end:7,text:'temporary',issueIds:['keep']}]}
  const draft=changeComment({changes:[first,dropped]},{issueId:'keep',path:'b.js',side:'after',line:1,body:'Restore b.js.'})
  const hunk=compareFixFiles([file('b.js','temporary\n','initial\n')],[])[0].hunks[0]
  const response={commentId:draft.feedback[0].comments[0].id,status:'addressed',reason:'Restored.',hunkIds:[hunk.id]}
  const updated=revisedDraft(draft,'keep',[{...first,edits:first.edits.slice(0,1)}],'Dropped b.js.',[response])
  const pending=changeComment(updated,{issueId:'keep',path:'a.js',side:'after',line:1,body:'Unsent note'})
  const archive=comparisonArchive(pending,['keep'])
  assert.doesNotMatch(JSON.stringify(archive),/rejected|other|Unsent note/)
  assert.equal(comparisonArchive(pending,['other']),null)
  const comparison=compareProposals(archive,'keep',1,2)
  assert.deepEqual(comparison,compareProposals(pending,'keep',1,2))
  assert.deepEqual(comparison.files.map(entry=>entry.path),['b.js'])
  assert.deepEqual(comparison.files[0].hunks,[hunk])
  assert.deepEqual(comparison.files[0].diff.rows.map(row=>row.text),['temporary','initial'])
})

test('legacy feedback shows its discussion but only captured version pairs can be compared',()=>{
  const current={path:'a.js',before:'old',edits:[{start:0,end:3,text:'v2',issueIds:['fix']}]}
  const legacy={version:1,summary:'Updated',comments:[{id:'prior',body:'Try again.'}]}
  const draft={changes:[current],feedback:[{id:'fix',version:2,history:[legacy],comments:[],commentVersion:0}]}
  const info=versionInfo(draft,'fix')
  assert.deepEqual(info.versions,[2])
  assert.equal(info.history[0].available,false)
  assert.equal(info.history[0].responses[0].status,'unlinked')
  assert.throws(()=>compareProposals(draft,'fix',1,2),/available versions/)
  const saved=changeComment(draft,{issueId:'fix',path:'a.js',side:'after',line:1,body:'Use v3.'})
  const hunk=compareFixFiles([file('a.js','v2','old')],[file('a.js','v3','old')])[0].hunks[0]
  const updated=revisedDraft(saved,'fix',[{...current,edits:[{...current.edits[0],text:'v3'}]}],'Updated again.',[
    {commentId:saved.feedback[0].comments[0].id,status:'addressed',reason:'Done.',hunkIds:[hunk.id]},
  ])
  const comparison=compareProposals(updated,'fix',2,3)
  assert.deepEqual(comparison.versions,[2,3])
  assert.deepEqual(comparison.history.map(entry=>entry.available),[false,true])
  assert.deepEqual(comparison.files[0].hunks,[hunk])
})

test('comparison restores omitted captured files, removes dropped additions and excludes unchanged projections',()=>{
  const previous=[file('z.js','first\n'),file('keep.js','same\n'),file('old.js','temporary\n',null)]
  const next=[file('keep.js','same\n'),file('added.js','new\n',null),file('b.js','second\n')]
  const files=compareFixFiles(previous,next)
  assert.deepEqual(files.map(item=>[item.path,item.status,item.diff.rows.map(row=>row.text)]),[
    ['added.js','added',['new']],
    ['b.js','modified',['captured','second']],
    ['old.js','removed',['temporary']],
    ['z.js','modified',['first','captured']],
  ])
  assert.deepEqual(files,compareFixFiles(previous.toReversed(),next.toReversed()))
  assert.deepEqual(compareFixFiles(previous,previous),[])
  assert.throws(()=>compareFixFiles([file('z.js','first')],[file('z.js','second','other')]),/capture/)
})

test('each contiguous block links to its exact 1-based inclusive old and new ranges',()=>{
  const [result]=compareFixFiles([file('a.js','one\nstay\nthree\nfour\n')],[file('a.js','one!\ntwo\nstay\nthree\nfour!\n')])
  const {hunks,diff:{rows}}=result
  assert.deepEqual(hunks.map(({id,...ranges})=>ranges),[
    {oldStart:1,oldEnd:1,newStart:1,newEnd:2},
    {oldStart:4,oldEnd:4,newStart:5,newEnd:5},
  ])
  const [a,b]=hunks.map(hunk=>hunk.id)
  assert.ok(a&&b&&a!==b)
  assert.deepEqual(rows.map(row=>row.hunkId),[a,a,a,undefined,undefined,b,b])
  assert.deepEqual(rows.map(row=>row.kind),['removed','added','added','context','context','removed','added'])
})

test('hunk IDs bind the path, locations and both source versions',()=>{
  const id=(path='a.js',before='one\n',after='two\n')=>compareFixFiles([file(path,before)],[file(path,after)])[0].hunks[0].id
  assert.equal(id(),id())
  assert.equal(new Set([id(),id('b.js'),id('a.js','ONE\n'),id('a.js','one\n','TWO\n'),id('a.js','one\n','two')]).size,5)
  const [{hunks}]=compareFixFiles([file('a.js','one\nstay\none\n')],[file('a.js','two\nstay\ntwo\n')])
  assert.notEqual(hunks[0].id,hunks[1].id)
})

test('one-sided changes use null ranges, including empty files',()=>{
  for(const text of ['hello\nworld\n','']){
    const added=[file('new.js',text,null)],end=text?2:1
    const [addition]=compareFixFiles([],added),[removal]=compareFixFiles(added,[])
    assert.deepEqual(addition.hunks,[{id:addition.diff.rows[0].hunkId,oldStart:null,oldEnd:null,newStart:1,newEnd:end}])
    assert.deepEqual(removal.hunks,[{id:removal.diff.rows[0].hunkId,oldStart:1,oldEnd:end,newStart:null,newEnd:null}])
    assert.equal(addition.status,'added')
    assert.equal(removal.status,'removed')
  }
})

test('final newline, CRLF and whitespace edits are attributable without changing regular previews',()=>{
  for(const [a,b] of [['a','a\n'],['a\r\n','a\n'],['a \n','a\n'],['x\r\ny\n','x\ny\r\n'],['a␍\n','a\r\n'],['','\n']]){
    const [result]=compareFixFiles([file('a',a)],[file('a',b)])
    assert.equal(result.hunks.length,1)
    assert.ok(result.diff.rows.every(row=>row.hunkId===result.hunks[0].id&&!row.text.includes('\0')))
    assert.equal(result.diff.newlineChanged,a.endsWith('\n')!==b.endsWith('\n'))
  }
  const regular=previewFile(file('a','line\r\n',null))
  assert.equal(regular.afterEol,'CRLF')
  assert.deepEqual(regular.diff.rows,[{kind:'added',oldLine:null,newLine:1,text:'line␍'}])
})
