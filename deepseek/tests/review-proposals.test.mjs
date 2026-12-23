import assert from 'node:assert/strict'
import { mkdtemp,readFile,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { contentDigest,createFixAssignment,selectFixChanges } from '../graph-ui/review-repair.mjs'

async function draft(t,before) {
  const directory=await mkdtemp(join(tmpdir(),'review-proposals-')),path='example.js'
  t.after(()=>rm(directory,{recursive:true,force:true}))
  await writeFile(join(directory,path),before)
  const baseline={directory,entries:new Map([[path,{digest:contentDigest(before)}]])}
  const issues=['first','second'].map(id=>({id,finding:{path,side:'after',line:1,title:id}}))
  const assignment=createFixAssignment({baseline,issues,records:[],allowedPaths:[path],signal:AbortSignal.timeout(10000)})
  assignment.context(1)
  await assignment.read(path)
  return {
    assignment,
    edit:(oldText,newText,...issueIds)=>assignment.edit({path,oldText,newText,issueIds}),
    finish:(unresolved=[])=>{
      assignment.finish({items:issues.map(({id})=>({id,status:unresolved.includes(id)?'unresolved':'addressed',reason:id}))})
      return JSON.parse(JSON.stringify(assignment.changes()))
    },
    current:()=>readFile(join(directory,path),'utf8')
  }
}

test('independent edits on one line retain original offsets across staged revisions',async t=>{
  const before='\ufeffconst pair = [1, 200] // 😁\r\n'
  const {edit,finish,current}=await draft(t,before)
  edit('[1, 200]','[120, 200]','first')
  edit('[120, 200]','[120, 4]','second')
  edit('120','30','first')
  edit('😁','😀','second')
  const changes=finish()
  assert.equal(await current(),before)
  assert.deepEqual(selectFixChanges(changes,[]),[])
  assert.deepEqual(selectFixChanges(changes,['first']),[{path:'example.js',before,after:before.replace('1','30'),issues:['first']}])
  assert.deepEqual(selectFixChanges(changes,['second']),[{path:'example.js',before,after:before.replace('200','4').replace('😁','😀'),issues:['second']}])
  assert.equal(selectFixChanges(changes,['first','second'])[0].after,'\ufeffconst pair = [30, 4] // 😀\r\n')
})

test('a shared edit is previewed once per owner, written once and never attributes rejected issues',async t=>{
  const {edit,assignment,finish}=await draft(t,'call(a, b)')
  edit('call','check','first','second')
  edit('check','verify','second','first')
  edit('(a, b)','(x, b)','first')
  edit('(x, b)','(x, y)','second')
  assignment.create({path:'test.js',source:'test()',issueIds:['second']})
  assert.throws(()=>assignment.edit({path:'test.js',oldText:'test()',newText:'test(1)',issueIds:['first']}),/overlap|owner/i)
  assignment.edit({path:'test.js',oldText:'test()',newText:'test(2)',issueIds:['second']})
  const changes=finish()
  assert.deepEqual(selectFixChanges(changes,['first']),[{path:'example.js',before:'call(a, b)',after:'verify(x, b)',issues:['first']}])
  const second=selectFixChanges(changes,['second'])
  assert.equal(second[0].after,'verify(a, y)')
  assert.deepEqual(second[1],{path:'test.js',before:null,after:'test(2)',issues:['second']})
  assert.equal(selectFixChanges(changes,['second','first'])[0].after,'verify(x, y)')
})

test('overlap, partial Unicode and unfinished edits cannot leak into a completed proposal',async t=>{
  const {assignment,edit,finish}=await draft(t,'alpha + beta')
  edit('alpha','result','first')
  assert.throws(()=>edit('result','other','second'),/overlap/i)
  assert.throws(()=>edit('result','result2','second'),/overlap/i)
  assert.throws(()=>edit('beta','\ud800','second'),/text/i)
  assert.equal((await assignment.read('example.js')).source,'result + beta')
  edit('beta','temp','second')
  assert.throws(()=>finish(['second']),/unresolved|unfinished/i)
  edit('temp','beta','second')
  assert.throws(()=>finish(),/net source change/)
  const changes=finish(['second'])
  assert.deepEqual(changes[0].issues,['first'])
  assert.deepEqual(selectFixChanges(changes,['second']),[])
  assert.equal(selectFixChanges(changes,['first'])[0].after,'result + beta')
})

test('deletions, insertions and repeated edits compose in either direction',async t=>{
  const {edit,finish}=await draft(t,'abcdefg')
  edit('d','D!','first')
  edit('f','FF','first')
  edit('cD!eFF','C','first')
  edit('ab','a','second')
  edit('g','gh','second')
  const changes=finish()
  assert.equal(selectFixChanges(changes,['first'])[0].after,'abCg')
  assert.equal(selectFixChanges(changes,['second'])[0].after,'acdefgh')
  assert.equal(selectFixChanges(changes,['first','second'])[0].after,'aCgh')
})
