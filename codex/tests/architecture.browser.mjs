// Usage: node codex/tests/architecture.browser.mjs /path/to/agent-service-toolkit
// The Python checkout is read statically. Only the catalog demo runs in Lab.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { architectureCatalog } from '../../deepseek/module-ui/architecture-catalog.mjs'
const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const root = resolve(process.argv[2] || '.build/real-apps/agent-service-toolkit')
const base = mkdtempSync(join(tmpdir(),'architecture-workbench-'))
const home = process.env.HOME
Object.assign(process.env, {
  AI_INFRA_LAB_PYTHON:process.env.AI_INFRA_LAB_PYTHON||join(home,'.local/share/ai-infra-langgraph/venv/bin/python'),
  GRAPH_MAP_GRAPHIFY:process.env.GRAPH_MAP_GRAPHIFY||join(home,'.local/bin/graphify'),
  GRAPH_MAP_CODEX_STATE:join(base,'sessions'),GRAPH_MAP_STATE:join(base,'graph'),
  XDG_STATE_HOME:join(base,'state'), XDG_CONFIG_HOME:join(base,'config'), HOME:base,
})
const host = await startWorkbench({root,sessionId:'architecture-check',command:'/usr/bin/false'})
let browser, page
const capture = async name=>{if(process.env.LAB_SHOTS)await page.screenshot({path:join(process.env.LAB_SHOTS,'architecture-'+name+'.png')})}
try {
  browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium',headless:true})
  page = await browser.newPage({viewport:{width:1440,height:940},colorScheme:'light'})
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if(url.origin!==host.origin || /\/(application-live|flow-live|application-create|flow-create)$/.test(url.pathname))return route.abort()
    return route.continue()
  })
  const label=name=>page.getByLabel(name,{exact:true})
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  await page.goto(host.ticket('architecture-check').url)
  await page.getByRole('tab',{name:'LangGraph Builder'}).click()
  const draft=await page.locator('#editor:visible #name').inputValue()
  await click('Открыть Python-приложение')
  await label('Индексатор').selectOption('graphify')
  await click('Построить схему')
  await page.locator('.arch-trigger').waitFor({timeout:60000})
  await click('Architecture Explorer')
  const panel=page.locator('.architecture-pane')
  const picker=label('Агенты из реестра')
  const names=await picker.locator('option').allTextContents()
  assert.equal(names.length,11)
  const choose=async prefix=>{
    const option=names.find(n=>n.startsWith(prefix+' · '))
    assert.ok(option && !option.includes('Не определено'))
    await picker.selectOption({label:option})
    assert.equal(await panel.locator('.arch-selection h3').textContent(),option.slice(prefix.length+3))
    assert.ok(await panel.locator('.arch-proof button').count()>0)
    assert.ok(await page.locator('g[data-arch-role]').count()>0)
    assert.ok(await page.locator('g .arch-frame').count()>0,prefix)
    assert.equal(await page.locator('.switcher .launch-controls').count(),prefix==='github-mcp-agent'?0:1)
  }
  for(const name of names.slice(1))await choose(name.split(' · ')[0])
  await click('Обзор проекта')
  const overview=page.getByRole('dialog',{name:'Архитектуры проекта'})
  assert.equal(await overview.locator('.arch-entries button').count(),10)
  await capture('overview')
  await overview.getByRole('button',{name:/Все графы/}).click()
  assert.ok(await overview.locator('.arch-entries button').count()>10)
  await overview.getByRole('button',{name:/Из реестра/}).click()
  await label('Поиск архитектуры').fill('supervisor')
  assert.equal(await overview.locator('.arch-entries button').count(),2)
  await overview.getByRole('button',{name:/hierarchy-agent/}).click()
  assert.match(await panel.locator('.arch-selection h3').innerText(),/Иерархия/)

  assert.equal(await page.locator('g[data-arch-role=supervisor]').count(),2)
  await capture('hierarchy')
  await choose('research-assistant')
  assert.match(await panel.locator('.arch-selection h3').innerText(),/ReAct/)
  await capture('react')
  await panel.getByRole('button',{name:/Guardrails/}).click()
  assert.equal(await page.locator('g[data-arch-role=guard] .arch-frame').count(),1)
  await panel.locator('.arch-proof button').first().click()
  await page.locator('.code-pane .current-function').first().waitFor()
  await click('Architecture Explorer')
  await choose('rag-assistant')
  for(const width of [765,390,320]){
    await page.setViewportSize({width,height:930})
    await page.emulateMedia({colorScheme:'dark'})
    assert.ok(await panel.evaluate(el=>el.clientWidth>=el.scrollWidth-1))
    assert.ok(await page.locator('.project-footer').evaluate(el=>el.clientWidth>=el.scrollWidth-1))
    await capture('mobile-'+width)
  }
  await page.setViewportSize({width:1320,height:960})
  await panel.getByRole('button',{name:'Каталог архитектур'}).click()
  const cards=architectureCatalog()
  const menu=label('Архитектура примера')
  assert.equal(await menu.locator('option').count(),cards.length)
  await menu.selectOption('react')
  await capture('catalog')
  await click('Открыть пример в конструкторе')
  const example=page.locator('#editor:visible')
  assert.match(await example.locator('#name').inputValue(),/^demo-react-/)
  await capture('demo')
  await click('Код проекта')
  const viewer=page.getByRole('dialog',{name:'Код проекта'})
  await viewer.waitFor()
  await viewer.locator('pre').first().waitFor()
  await click('Закрыть код проекта')
  await click('Режим запуска')
  await click('Запуск в Lab')
  await label('ID потока Lab').waitFor()
  assert.equal(await example.getByLabel('Вопрос',{exact:true}).inputValue(),cards.find(c=>c.id==='react').question)
  await click('Начать в Python')
  await example.getByText('Завершено',{exact:true}).first().waitFor({timeout:30000})
  await capture('lab')
  await click('← В Python-проект')
  await panel.waitFor()
  assert.match(await panel.locator('.arch-selection h3').innerText(),/Agentic RAG/)
  await click('Конструктор агентов')
  assert.equal(await page.locator('#editor:visible #name').inputValue(),draft)
  assert.deepEqual(errors,[])
  console.log('10 registered agents, sources, hierarchy and isolated catalog demo with Python and Lab OK')
} catch(error) {
  if(page)await capture('failed')
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(base,{recursive:true,force:true})
}
