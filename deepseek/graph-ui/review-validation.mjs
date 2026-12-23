import { posix, join } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { capturedText } from './review-repair.mjs'
import { evaluateGraph } from './graph-eval.mjs'
import { reachableReviewFiles } from './review-context.mjs'
import { captureScenarios, evaluateRepairScenarios, scenarioPromptHash } from './agent-scenarios.mjs'
import { digest } from './review-analysis.mjs'

const manifestNames=new Set(['package.json','composer.json','pyproject.toml','setup.cfg','setup.py','pytest.ini','Cargo.toml','go.mod','pom.xml','build.gradle','build.gradle.kts','Makefile','CMakeLists.txt'])
const packageManagers=new Set(['npm','pnpm','yarn','bun'])
const normalizeDir=path=>path==='.'?'':path
const statusOf=results=>results.some(result=>result.status==='fail')?'fail':results.some(result=>result.status==='unknown')?'unknown':'pass'
const fixedCommands={node:'node --test',npm:'npm test',pytest:'python3 -m pytest -q',unittest:'python3 -m unittest discover',cargo:'cargo test --offline',go:'go test ./...',dotnet:'dotnet test --no-restore',phpunit:'phpunit',jest:'jest --runInBand',vitest:'vitest run',maven:'mvn -o test',gradle:'gradle --offline test'}

function modulesOf(snapshot,changedPaths){
  const paths=[...snapshot.entries].filter(([,entry])=>entry.digest&&!entry.unsupported).map(([path])=>path)
  const roots=new Set([''])
  for(const path of paths)if(manifestNames.has(posix.basename(path))||/\.(?:sln|csproj)$/.test(path))roots.add(normalizeDir(posix.dirname(path)))
  const owner=path=>{
    let dir=normalizeDir(posix.dirname(path))
    while(!roots.has(dir))dir=normalizeDir(posix.dirname(dir))
    return dir
  }
  const selected=new Set(['',...changedPaths.map(owner)]),groups=new Map([...selected].map(dir=>[dir,[]]))
  for(const path of paths){const root=owner(path);if(groups.has(root))groups.get(root).push(path)}
  return groups
}
async function manifest(snapshot,path,signal){
  try{const source=await capturedText(snapshot,path,signal);return source===null?null:JSON.parse(source)}catch(error){if(signal.aborted)throw error;return null}
}
async function localFile(root,dir,path){
  try{return (await stat(join(root,dir,path))).isFile()}catch{return false}
}

// Discover conventional project test entry points without accepting shell text
// from findings, prompts or scenario definitions. Commands run in the actual
// project through Harness' shell service, using its installed dependencies.
export async function planRepairTests(root,snapshot,changedPaths,requiredRunners,signal){
  const groups=modulesOf(snapshot,changedPaths),plan=[]
  function add(dir,runner,command){if(!plan.some(item=>item.workdir===dir&&item.command===command))plan.push({id:`${dir||'.'}/${runner}`,runner,command,workdir:dir||'.'})}
  for(const [dir,paths] of groups){
    signal.throwIfAborted()
    const pathOf=name=>dir?dir+'/'+name:name
    const has=name=>snapshot.entries.get(pathOf(name))?.digest!=null
    const packageJson=has('package.json')?await manifest(snapshot,pathOf('package.json'),signal):null
    const packageManager=String(packageJson?.packageManager??'').split('@')[0]
    const manager=packageManagers.has(packageManager)?packageManager:has('pnpm-lock.yaml')?'pnpm':has('yarn.lock')?'yarn':has('bun.lock')||has('bun.lockb')?'bun':'npm'
    const nodeTests=paths.some(path=>/(?:^|\/)(?:test|tests|__tests__)(?:\/|\.)[^/]*.*\.[cm]?js$|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test-[^/]+\.[cm]?js$/.test(path))
    if(typeof packageJson?.scripts?.test==='string'&&packageJson.scripts.test.trim()&&!/no test specified/i.test(packageJson.scripts.test))add(dir,'npm',manager==='bun'?'bun run test':manager+' test')
    else if(nodeTests){
      const dependencies={...packageJson?.dependencies,...packageJson?.devDependencies}
      if(dependencies.vitest)add(dir,'vitest',await localFile(root,dir,'node_modules/.bin/vitest')?'./node_modules/.bin/vitest run':fixedCommands.vitest)
      else if(dependencies.jest)add(dir,'jest',await localFile(root,dir,'node_modules/.bin/jest')?'./node_modules/.bin/jest --runInBand':fixedCommands.jest)
      else add(dir,'node',fixedCommands.node)
    }
    const composer=has('composer.json')?await manifest(snapshot,pathOf('composer.json'),signal):null
    if(composer?.scripts?.test)add(dir,'composer','composer test')
    if(has('phpunit.xml')||has('phpunit.xml.dist')||composer?.['require-dev']?.['phpunit/phpunit']||paths.some(path=>/Test\.php$/.test(path))){
      if(!composer?.scripts?.test||requiredRunners.includes('phpunit'))add(dir,'phpunit',await localFile(root,dir,'vendor/bin/phpunit')?'php vendor/bin/phpunit':has('bin/phpunit')?'php bin/phpunit':fixedCommands.phpunit)
    }
    const pythonTests=paths.some(path=>/(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(path))
    if(pythonTests||has('pytest.ini')||has('conftest.py'))add(dir,requiredRunners.includes('unittest')&&!requiredRunners.includes('pytest')?'unittest':'pytest',requiredRunners.includes('unittest')&&!requiredRunners.includes('pytest')?fixedCommands.unittest:fixedCommands.pytest)
    if(has('Cargo.toml'))add(dir,'cargo',fixedCommands.cargo)
    if(has('go.mod'))add(dir,'go',fixedCommands.go)
    if(paths.some(path=>/\.(?:sln|csproj)$/.test(path)))add(dir,'dotnet',fixedCommands.dotnet)
    if(has('pom.xml'))add(dir,'maven',has('mvnw')?'./mvnw -o test':fixedCommands.maven)
    if(has('build.gradle')||has('build.gradle.kts'))add(dir,'gradle',has('gradlew')?'./gradlew --offline test':fixedCommands.gradle)
    if(has('Makefile')){
      const makefile=await capturedText(snapshot,pathOf('Makefile'),signal)
      if(/^test\s*:/m.test(makefile??''))add(dir,'make','make test')
    }
    if(has('CMakeLists.txt')&&await localFile(root,dir,'build/CTestTestfile.cmake')&&!plan.some(item=>item.workdir===(dir||'.')&&item.runner==='make')){
      add(dir,'cmake-build','cmake --build build');add(dir,'ctest','ctest --test-dir build --output-on-failure')
    }
  }
  // Previously observed runners and matching scenario requirements are also
  // retained, even when a framework has no conventional manifest.
  for(const runner of requiredRunners)if(Object.hasOwn(fixedCommands,runner)&&!plan.some(item=>item.runner===runner))add('',runner,fixedCommands[runner])
  return plan
}

function redact(text){
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'')
    .replace(/((?:authorization|api[_-]?key|access[_-]?token|password|passwd|secret|credential)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi,'$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g,'$1[redacted]@').replace(/([?&](?:token|key|password|secret|signature)=)[^&\s]+/gi,'$1[redacted]')
}
function diagnostics(output){
  const lines=output.split('\n').map(line=>line.trim()).filter(Boolean)
  const relevant=lines.filter(line=>/^[#ℹ] tests 0$|\b(?:fail(?:ed|ure)?|error|exception|assert(?:ion)?|expected|actual|panic|fatal|not found|cannot|timeout|denied)\b|\.[a-z]{1,6}:\d+/i.test(line))
  return [...new Set(relevant.length?relevant:lines.slice(-8))].slice(-30).join('\n').slice(0,3500)
}

async function executeTest(ctx,root,sessionId,item,signal){
  const started=Date.now(),workdir=join(root,item.workdir)
  const summary=(status,rest={})=>({...item,status,durationMs:Date.now()-started,...rest})
  signal.throwIfAborted()
  try{
    if(await realpath(workdir)!==workdir)return summary('unknown',{reason:'The test directory is no longer the captured project directory.'})
    const shell=ctx.get?.('shell')
    if(!shell?.resolve||!shell?.execute)return summary('unknown',{reason:'Harness shell executor is unavailable.'})
    const session=ctx.get?.('agents')?.get(sessionId)?.session,policy=session?ctx.get?.('sandboxPolicy')?.resolve({session}):undefined
    const spec=shell.resolve({command:item.command,workdir,timeoutMs:300000,onExpiry:'kill',stdoutMaxBytes:16000,signal,env:{CI:'true',NODE_ENV:'test',npm_config_offline:'true',GOPROXY:'off',COREPACK_ENABLE_NETWORK:'0',YARN_ENABLE_NETWORK:'0',COMPOSER_DISABLE_NETWORK:'1'},...(policy?{sandboxPolicy:policy}:{})})
    const result=await (await shell.execute(spec)).result()
    signal.throwIfAborted()
    const output=redact((result.stderr?.text??'')+'\n'+(result.stdout?.text??''))
    // Node's TAP (#) and spec (ℹ) reporters both exit successfully on an empty suite.
    const emptySuite=/^[#ℹ] tests 0$/m.test(output)
    const missingSummary=item.runner==='node'&&result.exitCode===0&&!/^[#ℹ] tests \d+$/m.test(output)
    const unavailable=emptySuite||missingSummary||/missing script:.*test|no tests (?:found|executed|collected)|collected 0 items|no module named ['"]?pytest|could not open input file:|module lookup disabled by GOPROXY|cannot access.*offline mode|no matching package named.*found/i.test(output)
    const incomplete=unavailable||result.timedOut||result.aborted||result.signal||result.sandbox?.denied||result.sandbox?.runnerFailed||!Number.isSafeInteger(result.exitCode)||[126,127].includes(result.exitCode)
    const status=incomplete?'unknown':result.exitCode===0?'pass':'fail'
    if(status==='pass')return summary(status,{exitCode:result.exitCode})
    const reason=result.timedOut?'Test deadline expired.'
      :result.sandbox?.denied?'Harness sandbox denied the test command.'
      :emptySuite?'No tests were discovered.'
      :missingSummary?'Node did not report a test count.'
      :incomplete?'Test runner did not complete successfully.':undefined
    return summary(status,{exitCode:result.exitCode,diagnostics:diagnostics(output),reason})
  }catch(error){
    signal.throwIfAborted();return summary('unknown',{reason:'The test runner could not be started or observed.'})
  }
}

export async function captureRepairScenarios(root,review,requirements,signal){
  if(Array.isArray(review.validationScenarios))return {definitions:review.validationScenarios,error:review.validationScenarioError??null}
  const prompt=requirements||review.task?.prompt
  if(!prompt)return {definitions:[],error:null}
  const capture=await captureScenarios(root),promptHash=scenarioPromptHash([{type:'text',text:prompt}])
  signal.throwIfAborted()
  return {definitions:(capture.scenarios??[]).filter(scenario=>scenario.promptHash===promptHash),error:capture.error??null}
}

export async function validateRepair({ctx,project,sessionId,patch,originalReview,terminal,changedPaths=patch.files.map(file=>file.path),previousTests=[],signal,progress=()=>{},attest}){
  const definitions=originalReview.validationScenarios??[]
  const required=[...new Set([...(originalReview.validationRunners??[]),...definitions.flatMap(scenario=>scenario.tests??[])])]
  const affected=new Set(changedPaths)
  for(const graph of [originalReview.before,patch.before,patch.after])for(const path of reachableReviewFiles(graph,changedPaths))affected.add(path)
  const plan=await planRepairTests(project.root,terminal,[...affected],required,signal),tests=[]
  // Previously executed suites are part of the validation contract. Removing
  // a manifest or test file must not turn a failed check into a missing check.
  for(const {id,runner,command,workdir} of previousTests)if(!plan.some(item=>item.runner===runner&&item.workdir===workdir))plan.push({id,runner,command,workdir})
  const initiallyStable=!plan.length||await attest()
  for(const item of plan){
    signal.throwIfAborted();progress({planned:plan.length,completed:tests.length,current:item})
    if(!initiallyStable)tests.push({...item,status:'unknown',durationMs:0,reason:'The working tree changed before validation.'})
    else if(item.runner==='ctest'&&tests.some(test=>test.runner==='cmake-build'&&test.workdir===item.workdir&&test.status!=='pass'))tests.push({...item,status:'unknown',durationMs:0,reason:'The preceding build did not complete.'})
    else tests.push(await executeTest(ctx,project.root,sessionId,item,signal))
  }
  const stable=initiallyStable&&(!plan.length||await attest())
  if(!stable)for(const test of tests){test.observedStatus=test.status;test.status='unknown';test.reason='The working tree changed during validation.'}
  const before=originalReview.before,after=patch.after,complete=originalReview.complete&&patch.complete
  const repairCycles=evaluateGraph({before:patch.before,after,complete:patch.complete}),overallCycles=evaluateGraph({before,after,complete})
  const evals=[{...repairCycles,id:'repair-new-cycles',title:'New cycles introduced by repair'},{...overallCycles,id:'task-new-cycles',title:'New cycles since original task baseline'}]
  if(originalReview.validationScenarioError)evals.push({id:'scenario-configuration',title:'Scenario configuration',status:'unknown',summary:originalReview.validationScenarioError,evidence:[]})
  if(!stable)for(const evaluation of evals){evaluation.status='unknown';evaluation.summary='The working tree changed during validation.'}
  const scenarios=evaluateRepairScenarios({definitions,graph:after,complete:complete&&stable,cycles:evals[1],tests})
  const status=stable?statusOf([...tests,...evals,...scenarios.filter(item=>item.status!=='not-applicable')]):'unknown'
  const testStatus=tests.length?statusOf(tests):'not-configured'
  const fingerprint=digest(['repair-validation/1',terminal.fingerprint,stable,tests.map(({durationMs,...test})=>test),evals,scenarios])
  const result={version:1,fingerprint,sourceFingerprint:terminal.fingerprint,status,testStatus,workspaceStable:stable,tests,evals,scenarios,completedAt:Date.now()}
  progress({planned:plan.length,completed:tests.length,current:null,status,testStatus})
  return result
}
