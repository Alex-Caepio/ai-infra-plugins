import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { testShell } from '../context.mjs'
import { validateRepair } from '../../deepseek/graph-ui/review-validation.mjs'

async function fixture(t, scripted = false) {
  const dir = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'codex test shell '))
  t.after(() => rm(dir, {recursive:true,force:true}))
  const root = join(dir,'project'), home = join(dir,'home')
  await mkdir(root)
  await mkdir(home)
  const env = {HOME:home, CODEX_HOME:home}
  let command = 'codex'
  if (scripted) {
    // Exercise the real test runner and both output streams on every host.
    // Only the Codex CLI boundary is simulated, with a fixed argv and cwd.
    command = join(dir,'fixture.mjs')
    await writeFile(command, '#!' + process.execPath + '\n' + `
      import assert from 'node:assert/strict'
      import { spawnSync } from 'node:child_process'
      import { fstatSync } from 'node:fs'
      assert.deepEqual(process.argv.slice(2), [
        'sandbox','-C',process.cwd(),'--permission-profile',':workspace','--','node','--test',
      ])
      if (process.platform === 'linux') {
        assert.ok(fstatSync(1).isFIFO())
        assert.ok(fstatSync(2).isFIFO())
      }
      const result = spawnSync(process.execPath,['--test'],{stdio:'inherit'})
      process.exitCode = result.status ?? 1
    `,{mode:0o700})
  }
  const shell = testShell(root,command)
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
  return {root,validate}
}

async function checkReports({root,validate},empty) {
  assert.equal(empty.tests[0].exitCode,0,JSON.stringify(empty.tests))
  assert.equal(empty.testStatus,'unknown')
  assert.match(empty.tests[0].diagnostics,/tests 0/)
  await writeFile(join(root,'a.test.mjs'),'import test from "node:test"; test("ok",()=>{})')
  assert.equal((await validate()).testStatus,'pass')
  await writeFile(join(root,'a.test.mjs'),'import test from "node:test"; test("bad",()=>{throw Error("broken fixture")})')
  const failure = await validate()
  assert.equal(failure.testStatus,'fail')
  assert.match(failure.tests[0].diagnostics,/a\.test\.mjs/)
}

test('Fixer transports empty, successful and failed Node reports through the Codex shell adapter', async t => {
  const suite = await fixture(t,true)
  await checkReports(suite,await suite.validate())
})

test('real Codex sandbox preserves Node reports or reports an unavailable loopback namespace', async t => {
  if (spawnSync('codex',['--version']).error?.code === 'ENOENT') return t.skip('Codex CLI unavailable')
  const suite = await fixture(t)
  const empty = await suite.validate()
  // Some hosted Ubuntu runners prohibit bwrap from initializing loopback.
  // On these hosts the only valid outcome is an explicit, incomplete check.
  const [run] = empty.tests
  if (run.diagnostics?.includes('bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted')) {
    assert.equal(run.exitCode,1)
    assert.equal(run.reason,'Harness sandbox denied the test command.')
    assert.equal(empty.testStatus,'unknown')
    assert.equal(empty.status,'unknown')
    t.diagnostic('Host denied bwrap loopback setup. Verified that Fixer reports incomplete validation.')
    return
  }
  await checkReports(suite,empty)
})
