import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { testShell } from '../context.mjs'
import { validateRepair } from '../../deepseek/graph-ui/review-validation.mjs'

test('Codex sandbox preserves empty, successful and failed Node test reports for Fixer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex test shell '))
  t.after(() => rm(dir, {recursive:true,force:true}))
  const root = join(dir,'project'), home = join(dir,'home')
  await mkdir(root)
  await mkdir(home)
  const env = {HOME:home, CODEX_HOME:home}
  if (spawnSync('codex',['--version'],{env:{...env,PATH:process.env.PATH}}).error?.code === 'ENOENT')
    return t.skip('Codex CLI unavailable')
  const shell = testShell(root)
  shell.resolve = request => ({...request, env:{...request.env,...env}})
  const graph = {files:['a.js','b.js'],links:[{source:'a.js',target:'b.js',relation:'imports',count:1}]}
  const validate = () => validateRepair({
    ctx:{get:key=>key==='shell'?shell:null}, project:{root}, sessionId:'fixture',
    patch:{before:graph,after:graph,complete:true,files:[{path:'a.js'}]},
    originalReview:{before:graph,complete:true,validationScenarios:[]},
    terminal:{directory:root,entries:new Map(),fingerprint:'fixture'},
    signal:new AbortController().signal,attest:async()=>true,
    previousTests:[{id:'./node',workdir:'.',runner:'node',command:'node --test',status:'fail'}],
  })
  const empty = await validate()
  assert.equal(empty.tests[0].exitCode,0,JSON.stringify(empty.tests))
  assert.equal(empty.testStatus,'unknown')
  assert.match(empty.tests[0].diagnostics,/tests 0/)
  await writeFile(join(root,'a.test.mjs'),'import test from "node:test"; test("ok",()=>{})')
  assert.equal((await validate()).testStatus,'pass')
  await writeFile(join(root,'a.test.mjs'),'import test from "node:test"; test("bad",()=>{throw Error("broken fixture")})')
  const failure = await validate()
  assert.equal(failure.testStatus,'fail')
  assert.match(failure.tests[0].diagnostics,/a\.test\.mjs/)
})
