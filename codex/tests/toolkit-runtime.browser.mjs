// Explicit, read-only browser check of the PostgreSQL runs of toolkit_runtime.
// Run with the isolated test profile and a staged project path relative to cwd.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const { chromium }=createRequire(import.meta.url)('playwright')
const { startWorkbench }=await import(process.env.LAB_WORKBENCH || '../server.mjs')
const directory=process.argv[2]
assert.ok(directory && process.env.XDG_STATE_HOME && process.env.XDG_CONFIG_HOME,'Specify the staged project and isolated PostgreSQL test profile')
const temp=mkdtempSync(join(tmpdir(),'toolkit-replay-'))
Object.assign(process.env,{GRAPH_MAP_CODEX_STATE:join(temp,'sessions'),GRAPH_MAP_STATE:join(temp,'graph')})
const host=await startWorkbench({root:process.cwd(),sessionId:'toolkit-history',command:'/usr/bin/false'})
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium',headless:true})
  const page=await browser.newPage({viewport:{width:1480,height:1000},colorScheme:'light'})
  page.setDefaultTimeout(18000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin!==host.origin || /-live$/.test(url.pathname))return route.abort()
    if(url.pathname.endsWith('/application-jobs')&&!['settings','events','list'].includes(route.request().postDataJSON().inputs.action))return route.abort()
    return route.continue()
  })
  const capture=async name=>{if(process.env.LAB_SHOTS)await page.screenshot({path:join(process.env.LAB_SHOTS,'runtime-'+name+'.png')})}
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  const label=name=>page.getByLabel(name,{exact:true})
  await page.goto(host.ticket('toolkit-history').url)
  await page.getByRole('tab',{name:'LangGraph Builder'}).click()
  await click('Открыть Python-приложение')
  await label('Каталог Python-проекта').fill(directory)
  await label('Индексатор').selectOption('graphify')
  await click('Построить схему')
  await page.locator('.run-status.completed').waitFor({timeout:50000})
  const canvas=page.locator('.desk>.canvas')
  const panel=page.locator('.runtime-panel')
  const seen=new Set()
  await click('Architecture Explorer')
  const picker=label('Агенты из реестра')
  const options=await picker.locator('option').allTextContents()
  assert.equal(options.length,11)
  for(const option of options.slice(1)){
    const id=option.split(' · ')[0]
    await picker.selectOption({label:option})
    if(!await panel.isVisible())await click('Показать последний запуск · DeepSeek')
    await panel.getByText('Обнаружено при запуске').waitFor()
    await page.locator('.open-replay:visible').waitFor()
    await canvas.locator('.node[data-run-status=completed]').first().waitFor()
    assert.ok(await canvas.locator('.edge[data-runtime=observed]').count()>0,id)
    if(id==='command-agent'){
      assert.equal(await canvas.locator('.node[data-run-status=completed]').count(),2)
      assert.match(await panel.innerText(),/Router/)
    }
    const expected={'github-mcp-agent':'get_repository','rag-assistant':'Database_Search','research-assistant':'Calculator'}[id]
    if(expected){
      const tool=canvas.locator('g[data-tool=called][aria-label="'+expected+'"]')
      await tool.waitFor()
      assert.equal(await canvas.locator('.edge[data-runtime=observed][aria-label*="'+expected+'"]').count(),1)
      if(id==='research-assistant'){
        await canvas.locator('[data-tool=available][aria-label=WebSearch]').waitFor()
        await capture('research')
        await tool.click()
        assert.match(await page.locator('.node-pane .live-node').innerText(),/5024/)
        await click('Architecture Explorer')
      }
    }
    if(id.startsWith('langgraph-supervisor')){
      const hierarchy=id.includes('hierarchy')
      await panel.getByText(hierarchy?/Иерархия координаторов/:/Координатор · Supervisor/).first().waitFor()
      const child=panel.getByRole('button',{name:/^multiply · /})
      await child.waitFor()
      if(hierarchy)await capture('hierarchy')
      await child.click()
      await canvas.locator('g[data-tool=called][aria-label=multiply]').waitFor()
      assert.equal(await canvas.locator('g[aria-label=supervisor]').count(),0)
      if(hierarchy){
        await capture('math')
        await page.setViewportSize({width:390,height:900})
        await page.emulateMedia({colorScheme:'dark'})
        assert.ok(await panel.evaluate(el=>el.clientWidth>=el.scrollWidth-1))
        await capture('mobile')
        await page.setViewportSize({width:1480,height:1000})
        await page.emulateMedia({colorScheme:'light'})
      }
    }
    if(id==='interrupt-agent')assert.match(await panel.innerText(),/Согласование с человеком/)
    seen.add(id)
    console.log(id,'ok')
  }
  assert.equal(seen.size,10)
  assert.deepEqual(errors,[])
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp,{recursive:true,force:true})
}
