import assert from 'node:assert/strict'
import test from 'node:test'
import { createReviewPages } from '../graph-ui/review-native.mjs'

const source={id:'full-source',path:'a.js',firstLine:1,lastLine:500,code:'export function f(){return 1}\n'.repeat(500),phases:['after']}
const graph={ phases:[{phase:'after',roots:['root'],nodes:[{id:'root',path:'a.js',source:{id:source.id}},{id:'target',path:'b.js'}],edges:[{from:'root',to:'target'}]}], sources:[source],stats:{} }
const evidence={path:'a.js',diff:[{kind:'added',newLine:1,text:'export function f(){}'}],dependencyContext:graph}

test('one native reviewer consumes every source fragment and synthesizes all pages while emitting live findings',()=>{
  const sent=[], findings=[], updates=[]
  const pages=createReviewPages(evidence,5000,(item,callId)=>{findings.push({item,callId});return {accepted:true}},value=>updates.push(value))
  assert.throws(()=>pages.finding({},'forged'),/active evidence/)
  let page=pages.context('context-1')
  assert.equal(pages.finding({title:'Issue'},'finding-1').accepted,true)
  assert.equal(findings[0].callId,'finding-1')
  assert.equal(pages.result().complete,false)
  assert.throws(()=>pages.report(page.page+1,{observations:['note'],findings:[]},'invalid'),/active page/)
  while(!page.complete) {
    sent.push(page)
    pages.report(page.page,{observations:['Observed source and dependency edge.'],findings:[]},'report-'+page.page)
    page=pages.context('next')
  }
  const records=sent.filter(value=>value.stage==='dependency-analysis').flatMap(value=>value.records)
  assert.equal(records.filter(value=>value.type==='source-block').map(value=>value.code).join(''),source.code)
  assert.equal(records.filter(value=>value.type==='graph-edge').length,1)
  assert.ok(sent.some(value=>value.stage==='dependency-synthesis'))
  assert.ok(pages.result().sourceBatches>1)
  assert.equal(pages.result().requests,sent.length)
  assert.equal(pages.result().complete,true)
  assert.ok(updates.some(value=>value.callId==='context-1'))
})

test('peer review keeps the native assignment open until every required finding has a valid assessment',()=>{
  const evidence={path:'a.js',diff:[],dependencyContext:{stats:{},phases:[],sources:[]}}
  const pages=createReviewPages(evidence,5000,item=>item.findingId==='a'||item.findingId==='b'?{accepted:true,findingId:item.findingId}:{accepted:false},()=>{},
    {phase:'peer',assignment:'logic',records:[{type:'review-finding',finding:{id:'a'}},{type:'review-finding',finding:{id:'b'}}],requiredIds:['a','b']})
  const page=pages.context('read')
  const report=pages.report(page.page,{observations:['checked evidence'],assessments:[{findingId:'a'}]},'report')
  assert.equal(report.complete,false);assert.equal(report.remaining,1)
  const missing=pages.context('missing')
  assert.equal(missing.stage,'assessment-completion');assert.equal(missing.records[0].findingId,'b')
  assert.equal(pages.finding({findingId:'unassigned'},'vote').accepted,false)
  assert.equal(pages.finding({findingId:'b'},'vote').accepted,true)
  assert.equal(pages.report(missing.page,{observations:['all assessed'],assessments:[]},'done').complete,true)
  assert.equal(pages.result().complete,true)
})
