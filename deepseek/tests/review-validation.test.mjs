import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { mkdir,mkdtemp,realpath,rm,writeFile } from 'node:fs/promises'
import { dirname,join } from 'node:path'
import { tmpdir } from 'node:os'
import { contentDigest } from '../graph-ui/review-repair.mjs'
import { planRepairTests,validateRepair } from '../graph-ui/review-validation.mjs'
import { evaluateRepairScenarios } from '../graph-ui/agent-scenarios.mjs'

async function snapshot(t,files){
  const directory=await realpath(await mkdtemp(join(tmpdir(),'review-validation-'))),entries=new Map()
  t.after(()=>rm(directory,{recursive:true,force:true}))
  for(const [path,code] of Object.entries(files)){
    await mkdir(dirname(join(directory,path)),{recursive:true});await writeFile(join(directory,path),code)
    entries.set(path,{digest:contentDigest(code),size:Buffer.byteLength(code),mode:'100644'})
  }
  return {directory,entries,fingerprint:'fixture-workspace'}
}
const graph={files:['a.js','b.js'],links:[{source:'a.js',target:'b.js',relation:'imports',count:1}]}
const scenario={id:'api',version:1,revision:'a'.repeat(40),fingerprint:'scenario',expectedLinks:[{source:'a.js',target:'b.js',relation:'imports'}],forbiddenLinks:[{source:'b.js',target:'a.js'}],tests:['node'],noNewCycles:true,budgets:{tools:3}}

test('test discovery selects root and affected modules using fixed conventional commands',async t=>{
  const capture=await snapshot(t,{
    'package.json':JSON.stringify({packageManager:'pnpm@9.0.0',scripts:{test:'project-owned-test-script'}}),
    'src/app.js':'export const value=1',
    'api/composer.json':JSON.stringify({'require-dev':{'phpunit/phpunit':'^10'}}),'api/phpunit.xml':'<phpunit/>','api/src/a.php':'<?php',
    'worker/pyproject.toml':'[project]\nname="worker"','worker/tests/test_worker.py':'def test_ok(): pass','worker/worker.py':'pass',
    'service/go.mod':'module example.test/service','service/main.go':'package main',
    'rust/Cargo.toml':'[package]\nname="example"','rust/src/lib.rs':'fn example() {}',
    'other/pom.xml':'<project/>','other/src/Main.java':'class Main {}'
  })
  await mkdir(join(capture.directory,'api/vendor/bin'),{recursive:true});await writeFile(join(capture.directory,'api/vendor/bin/phpunit'),'fixture')
  const plan=await planRepairTests(capture.directory,capture,['src/app.js','api/src/a.php','worker/worker.py','service/main.go','rust/src/lib.rs'],[],new AbortController().signal)
  assert.deepEqual(new Set(plan.map(item=>`${item.workdir}:${item.command}`)),new Set(['.:pnpm test','api:php vendor/bin/phpunit','worker:python3 -m pytest -q','service:go test ./...','rust:cargo test --offline']))
  assert.ok(!JSON.stringify(plan).includes('project-owned-test-script'));assert.ok(!plan.some(item=>item.workdir==='other'))
})

test('repair scenario evals use actual graph links and test outcomes without replaying the original prompt budget',()=>{
  const result=evaluateRepairScenarios({definitions:[scenario],graph,complete:true,cycles:{id:'new-cycles',status:'pass',summary:'No cycles.',evidence:[]},tests:[{id:'node',runner:'node',status:'fail'}]})[0]
  assert.equal(result.status,'fail');assert.equal(result.checks.find(check=>check.id==='expected-0').status,'pass');assert.equal(result.checks.find(check=>check.id==='forbidden-0').status,'pass')
  assert.equal(result.checks.find(check=>check.id==='test-node').status,'fail');assert.equal(result.checks.find(check=>check.id==='agent-budgets').status,'not-applicable')
  const unavailable=evaluateRepairScenarios({definitions:[scenario],graph,complete:false,cycles:{status:'unknown'},tests:[]})[0]
  assert.equal(unavailable.status,'unknown');assert.equal(unavailable.checks.find(check=>check.id==='test-node').status,'unknown')
})

test('validation uses native shell policy, preserves failed test evidence, redacts diagnostics and invalidates results on source changes',async t=>{
  const terminal=await snapshot(t,{'a.test.mjs':'fixture','a.js':'export const a=1','b.js':'export const b=2'})
  const session={id:'source-session'},policy={mode:'workspace-write',workspaceRoot:terminal.directory};let request,exitCode=1,attestCount=0
  const services={agents:{get:()=>({session})},sandboxPolicy:{resolve:({session:caller})=>{assert.equal(caller,session);return policy}},shell:{resolve(value){request=value;return value},async execute(){return {async result(){return {exitCode,stdout:{text:exitCode===0?'# tests 1':'AssertionError: expected 1 password=example-only'},stderr:{text:''}}}}}}}
  const patch={before:graph,after:graph,complete:true,files:[{path:'a.js'}]},project={root:terminal.directory},originalReview={before:graph,complete:true,validationScenarios:[scenario],validationRunners:['node']}
  const validate=attest=>validateRepair({ctx:{get:key=>services[key]},project,sessionId:session.id,patch,originalReview,terminal,signal:new AbortController().signal,attest})
  const failed=await validate(async()=>{attestCount++;return true})
  assert.equal(failed.status,'fail');assert.equal(failed.testStatus,'fail');assert.equal(failed.scenarios[0].status,'fail');assert.equal(attestCount,2)
  assert.equal(request.command,'node --test');assert.equal(request.workdir,terminal.directory);assert.deepEqual(request.sandboxPolicy,policy)
  assert.match(failed.tests[0].diagnostics,/AssertionError/);assert.doesNotMatch(JSON.stringify(failed),/example-only/)
  exitCode=0
  const passed=await validate(async()=>true);assert.equal(passed.status,'pass');assert.notEqual(passed.fingerprint,failed.fingerprint)
  let count=0
  const changed=await validate(async()=>++count===1);assert.equal(changed.status,'unknown');assert.equal(changed.tests[0].observedStatus,'pass');assert.equal(changed.tests[0].status,'unknown')
})


test('removing a discovered test entry point cannot erase the previous validation requirement',async t=>{
  const terminal=await snapshot(t,{'a.js':'export const a=1','b.js':'export const b=2'})
  const patch={before:graph,after:graph,complete:true,files:[{path:'a.js'}]},project={root:terminal.directory},originalReview={before:graph,complete:true,validationScenarios:[],validationRunners:[]}
  for(const [reporter,color] of [['tap','0'],['spec','0'],['spec','1'],['missing','0']]){
    const text=reporter==='missing'?'':execFileSync(process.execPath,['--test','--test-reporter='+reporter],{
      cwd:terminal.directory,encoding:'utf8',env:{FORCE_COLOR:color}
    })
    let runs=0
    const shell={resolve:request=>request,async execute(request){assert.equal(request.command,'node --test');runs++;return {async result(){return {exitCode:0,stdout:{text},stderr:{text:''}}}}}}
    const result=await validateRepair({ctx:{get:key=>key==='shell'?shell:null},project,sessionId:'source-session',patch,originalReview,terminal,signal:new AbortController().signal,attest:async()=>true,previousTests:[{id:'./node',workdir:'.',runner:'node',command:'node --test',status:'fail'}]})
    assert.equal(runs,1);assert.equal(result.testStatus,'unknown',text);assert.equal(result.status,'unknown')
  }
})
