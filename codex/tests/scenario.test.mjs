import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const run=promisify(execFile)
const cli=join(import.meta.dirname,'../run-scenario.mjs')

// Execute only a scripted CLI. Guard argv and cwd inside the child so a
// regression can never silently invoke a signed-in Codex profile.
async function mockCLI() {
  const assert=(await import('node:assert/strict')).default
  const {appendFileSync,writeFileSync}=await import('node:fs')
  const args=process.argv.slice(2)
  assert.equal(args[0],'exec')
  assert.equal(args.at(-1),'-')
  assert.ok(args.includes('--ephemeral'))
  assert.ok(args.includes('--json'))
  assert.equal(args[args.indexOf('--sandbox')+1],'workspace-write')
  assert.equal(process.env.GIT_DIR,undefined)
  assert.match(process.cwd(),/graph-map-scenario-.*\/workspace$/)
  assert.ok(!JSON.stringify(args).includes('private'))
  let prompt=''
  for await (const chunk of process.stdin) prompt+=chunk
  assert.equal(prompt,'private instruction')
  appendFileSync(process.env.HOME+'/runs',process.cwd()+'\n')
  const send=(type,extra)=>console.log(JSON.stringify({type,...extra}))
  send('thread.started',{thread_id:'test-thread'})
  send('turn.started')
  writeFileSync('b.js',"import { a } from './a.js'\nexport function b(){return a()}\n")
  send('item.completed',{item:{id:'edit',type:'file_change',status:'completed',changes:[{path:'b.js',kind:'add'}]}})
  const command={type:'command_execution',id:'tests',command:"/usr/bin/bash -lc 'node --test'"}
  send('item.started',{item:{...command,status:'in_progress'}})
  const failed=process.env.MOCK_EXIT==='1'
  send('item.completed',{item:{...command,status:failed?'failed':'completed',exit_code:failed?1:0,aggregated_output:'private-output'}})
  send('item.completed',{item:{id:'answer',type:'agent_message',text:'private response'}})
  send('turn.completed',{usage:{input_tokens:100,output_tokens:20}})
}

async function setup(t) {
  const dir=await mkdtemp(join(tmpdir(),'codex-scenario-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const cwd=join(dir,'test project')
  const executable=join(dir,'codex.mjs')
  const env={PATH:process.env.PATH,HOME:dir,CODEX_HOME:dir,CODEX_CLI:executable,TMPDIR:dir}
  await writeFile(executable,'#!'+process.execPath+'\nawait ('+mockCLI.toString()+')()',{mode:0o700})
  await mkdir(join(cwd,'.graph-map'),{recursive:true})
  const git=(...args)=>run('git',args,{cwd,env})
  await git('init','-q')
  await writeFile(join(cwd,'a.js'),'export function a(){}')
  await git('add','a.js')
  await git('-c','user.name=Test','-c','user.email=test@local','commit','-qm','initial')
  const revision=(await git('rev-parse','HEAD')).stdout.trim()
  const scenario={id:'feature',version:1,revision,prompt:'private instruction',tests:['node'],
    expectedLinks:[{source:'b.js',target:'a.js',relation:'imports'}],noNewCycles:true,budgets:{tokens:120,tools:2}}
  await writeFile(join(cwd,'.graph-map/scenarios.json'),JSON.stringify({version:1,scenarios:[scenario]}))
  const invoke=(args,extra)=>run(process.execPath,[cli,'--id','feature',...args],{cwd,env:{...env,GIT_DIR:'/wrong',...extra},timeout:30000})
  return {dir,invoke,git}
}

test('Codex scenario dry-run never invokes a model and rejects invalid repetition counts',async t=>{
  const {dir,invoke}=await setup(t)
  const {stdout}=await invoke(['--repeat','2'])
  assert.match(JSON.parse(stdout).notice,/Codex/)
  assert.doesNotMatch(stdout,/private/)
  await assert.rejects(invoke(['--run','--repeat','21']),{code:2})
  assert.ok(!(await readdir(dir)).includes('runs'))
})

test('Codex scenarios compare real dependency snapshots in disposable checkouts using scripted JSONL',async t=>{
  const {dir,invoke,git}=await setup(t)
  const before=await git('status','--porcelain')
  const {stdout}=await invoke(['--repeat','2','--run'])
  assert.doesNotMatch(stdout,/private|node --test|export function/)
  const {results,aggregates}=JSON.parse(stdout)
  assert.equal(results.length,2)
  assert.equal(aggregates[0].passed,2)
  assert.equal(results[0].checks.find(check=>check.id==='test-node').evidence[0].callId,'tests')
  assert.match(results[0].suite,/codex-exec-static/)
  assert.equal(new Set((await readFile(join(dir,'runs'),'utf8')).trim().split('\n')).size,2)
  assert.deepEqual(await git('status','--porcelain'),before)
  assert.ok(!(await readdir(dir)).some(name=>name.startsWith('graph-map-scenario-')))
  await assert.rejects(invoke(['--run'],{MOCK_EXIT:'1'}),error=>{
    assert.equal(error.code,1)
    const result=JSON.parse(error.stdout).results[0]
    assert.equal(result.checks.find(check=>check.id==='test-node').status,'fail')
    return true
  })
})
