import assert from 'node:assert/strict'
import { mkdtemp,readFile,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { contentDigest,createFixAssignment,fixConflicts,replaceFixProposal,selectFixChanges } from '../graph-ui/review-repair.mjs'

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

test('a revised proposal replaces only its own edits and can remove a proposed file',async t=>{
  const before='call(1, 200)'
  const old=await draft(t,before),revision=await draft(t,before)
  old.edit('call','check','first','second')
  old.edit('1','50','first')
  old.edit('200','6','second')
  old.assignment.create({path:'old.js',source:'old()',issueIds:['first']})
  const changes=old.finish(),saved=structuredClone(changes)
  revision.edit('1','3','first')
  revision.edit('call','check','first')
  revision.assignment.create({path:'new.js',source:'newer()',issueIds:['first']})
  const replacement=revision.finish(['second'])
  const next=replaceFixProposal(changes,'first',replacement)
  assert.deepEqual(changes,saved)
  assert.deepEqual(selectFixChanges(next,['second']),selectFixChanges(changes,['second']))
  assert.deepEqual(selectFixChanges(next,['first']),selectFixChanges(replacement,['first']))
  assert.deepEqual(selectFixChanges(next,['first','second']).map(file=>file.after),['check(3, 6)','newer()'])
  assert.equal(fixConflicts(next).size,0)
  assert.throws(()=>replaceFixProposal(changes,'second',replacement),/issue|owner/i)
  assert.throws(()=>replaceFixProposal(changes,'first',[{...replacement[0],before:'changed'}]),/baseline|capture/i)
})

test('revising a shared fix preserves both options and a later identical revision reconciles them',async t=>{
  const before='return 200'
  const old=await draft(t,before),revision=await draft(t,before),retry=await draft(t,before)
  old.edit('200','7','first','second')
  revision.edit('200','99','first')
  retry.edit('200','99','second')
  const next=replaceFixProposal(old.finish(),'first',revision.finish(['second']))
  assert.equal(selectFixChanges(next,['first'])[0].after,'return 99')
  assert.equal(selectFixChanges(next,['second'])[0].after,'return 7')
  assert.deepEqual(fixConflicts(next),new Map([['first',new Set(['second'])],['second',new Set(['first'])]]))
  assert.throws(()=>selectFixChanges(next,['first','second']),/conflict.*example.js/i)
  const reconciled=replaceFixProposal(next,'second',retry.finish(['first']))
  assert.equal(fixConflicts(reconciled).size,0)
  assert.equal(reconciled[0].edits.length,1)
  assert.equal(selectFixChanges(reconciled,['second','first'])[0].after,'return 99')
})

test('revision conflicts include competing new files, overlapping ranges and insertions',()=>{
  const change=(before,start,end,text,id)=>[{path:'example.js',before,edits:[{start,end,text,issueIds:[id]}]}]
  for(const [before,from,to,left,right] of [[null,0,0,0,0],['abc',1,1,1,1],['abc',0,2,1,1],['abc',1,3,0,2]]){
    const shared=change(before,from,to,'A','one')
    shared[0].edits[0].issueIds.push('two')
    const updated=change(before,left,right,'B','two')
    const next=replaceFixProposal(shared,'two',updated)
    assert.deepEqual(selectFixChanges(next,['one']),selectFixChanges(shared,['one']))
    assert.deepEqual(selectFixChanges(next,['two']),selectFixChanges(updated,['two']))
    assert.ok(fixConflicts(next).get('two').has('one'))
    assert.throws(()=>selectFixChanges(next,['one','two']),/conflict/i)
    const same=replaceFixProposal(next,'one',change(before,left,right,'B','one'))
    assert.equal(fixConflicts(same).size,0)
    assert.equal(selectFixChanges(same,['one','two'])[0].after,selectFixChanges(updated,['two'])[0].after)
  }
})

test('a broad revision conflicts with every covered proposal and keeps adjacent edits independent',()=>{
  const file=edits=>[{path:'example.js',before:'abcdef',edits}]
  const original=file([
    {start:0,end:1,text:'A',issueIds:['first']},
    {start:1,end:1,text:'!',issueIds:['prefix']},
    {start:1,end:2,text:'B',issueIds:['second']},
    {start:3,end:4,text:'D',issueIds:['third']},
    {start:4,end:5,text:'E',issueIds:['fourth']},
  ])
  const next=replaceFixProposal(original,'first',file([{start:1,end:4,text:'X',issueIds:['first']}]))
  const conflicts=fixConflicts(next)
  assert.deepEqual(conflicts.get('first'),new Set(['second','third']))
  assert.throws(()=>selectFixChanges(next,['first','third']),/conflict/i)
  assert.equal(selectFixChanges(next,['first','prefix','fourth'])[0].after,'a!XEf')
  const others=['second','third','fourth','prefix']
  assert.deepEqual(selectFixChanges(next,others),selectFixChanges(original,others))
})
