// Opt in with the isolated toolkit_runtime PostgreSQL profile and finished jobs.
// node codex/tests/application-follow.browser.mjs <staged-project-relative-to-cwd>
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory=process.argv[2]
assert.ok(directory && process.env.XDG_STATE_HOME && process.env.XDG_CONFIG_HOME,
  'Specify the staged project and isolated PostgreSQL test profile')
const { chromium }=createRequire(import.meta.url)('playwright')
const { startWorkbench }=await import(process.env.LAB_WORKBENCH || '../server.mjs')
const temp=mkdtempSync(join(tmpdir(),'application-follow-'))
Object.assign(process.env,{GRAPH_MAP_CODEX_STATE:join(temp,'sessions'),GRAPH_MAP_STATE:join(temp,'graph')})
const sessionId='application-follow'
let host,browser
try {
  host=await startWorkbench({root:process.cwd(),sessionId,command:'/usr/bin/false'})
  browser=await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium',headless:true})
  const page=await browser.newPage({viewport:{width:1480,height:1000},colorScheme:'light'})
  page.setDefaultTimeout(18000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>{
    const request=route.request()
    const url=new URL(request.url())
    if(url.origin!==host.origin || /-live$/.test(url.pathname)){
      errors.push('Unexpected external request or live execution')
      return route.abort()
    }
    if(url.pathname.endsWith('/application-jobs') && !['settings','list','events'].includes(request.postDataJSON().inputs.action)){
      errors.push('Unexpected request to change a saved run')
      return route.abort()
    }
    return route.continue()
  })
  const button=name=>page.getByRole('button',{name,exact:true})
  const label=name=>page.getByLabel(name,{exact:true})
  const capture=async name=>{
    if(process.env.LAB_SHOTS)await page.screenshot({path:join(process.env.LAB_SHOTS,'follow-'+name+'.png')})
  }
  await page.goto(host.ticket(sessionId).url)
  await page.getByRole('tab',{name:'LangGraph Builder'}).click()
  await button('Открыть Python-приложение').click()
  await label('Каталог Python-проекта').fill(directory)
  await label('Индексатор').selectOption('graphify')
  await button('Построить схему').click()
  await page.locator('.run-status.completed').waitFor({timeout:50000})
  await button('Architecture Explorer').click()
  const picker=label('Агенты из реестра')
  const hierarchy=(await picker.locator('option').allTextContents()).find(text=>text.startsWith('langgraph-supervisor-hierarchy-agent · '))
  assert.ok(hierarchy,'The staged toolkit must include the supervisor hierarchy')
  await picker.selectOption({label:hierarchy})
  const panel=page.locator('.runtime-panel')
  if(!await panel.isVisible())await button('Показать последний запуск · DeepSeek').click()
  await panel.getByRole('button',{name:/^multiply · /}).waitFor()

  const canvas=page.locator('.project .desk>.canvas')
  const follow=button('Автоследование')
  const next=button('Следующее событие')
  const previous=button('Предыдущее событие')
  const speed=page.getByRole('combobox',{name:'Скорость показа',exact:true})
  const range=label('Событие маршрута')
  const position=async()=>Number(await range.inputValue())
  const current=name=>canvas.locator('.node.follow-current[aria-label="'+name+'"]')
  const researcher='sub-agent-research_expert',math='sub-agent-math_expert'

  // Measuring without clicking the node keeps Playwright from scrolling it into view.
  async function checkVisible(name){
    const node=current(name)
    await node.waitFor()
    const deadline=Date.now()+3000
    do {
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
      const visible=await node.evaluate(item=>{
        const area=item.closest('.canvas').getBoundingClientRect()
        const box=item.getBoundingClientRect()
        return box.width>0 && box.height>0 &&
          box.left>=Math.max(area.left,0)-1 && box.right<=Math.min(area.right,innerWidth)+1 &&
          box.top>=Math.max(area.top,0)-1 && box.bottom<=Math.min(area.bottom,innerHeight)+1
      })
      if(visible)return
    } while(Date.now()<deadline)
    assert.fail('Active node outside the visible graph area: '+name)
  }
  async function visit(name,direction=1){
    const move=direction===1?next:previous
    while(!await current(name).count()){
      const before=await position()
      assert.ok(await move.isEnabled(),'Route ended before '+name)
      await move.click()
      assert.equal(await position(),before+direction,'Move one event while paused')
    }
    await checkVisible(name)
  }

  assert.equal(await follow.getAttribute('aria-pressed'),'false')
  await follow.click()
  assert.equal(await follow.getAttribute('aria-pressed'),'true')
  const [first,last,start]=await range.evaluate(input=>[Number(input.min),Number(input.max),input.valueAsNumber])
  assert.ok(last>first)
  assert.equal(start,first,'A saved run begins at the start of the route')
  await page.getByRole('button',{name:'Предыдущее событие',exact:true,disabled:false}).waitFor()
  await button('Пауза показа').click()
  assert.ok(await position()>first,'Playback advanced automatically')
  await button('В начало маршрута').click()
  assert.equal(await position(),first)
  assert.deepEqual(await speed.locator('option').evaluateAll(options=>options.map(option=>option.value)),['0.5','1','2','4'])
  await speed.selectOption('4')
  await visit(researcher)
  await page.setViewportSize({width:390,height:810})
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'})
  await visit('agent')
  // With native scrollbars the available area straddles the compact card
  // breakpoint. A stationary focus must never alternate between two layouts.
  const widths=await canvas.evaluate(async area=>{
    const sizes=[]
    for(let i=0;i<12;i++){
      await new Promise(resolve=>requestAnimationFrame(resolve))
      sizes.push(Math.round(area.querySelector('svg').getBoundingClientRect().width))
    }
    return sizes
  })
  assert.ok(widths[0]>0 && new Set(widths.slice(2)).size===1,'Unstable camera zoom: '+widths)
  await visit('transfer_to_'+math)
  assert.equal(await current('transfer_to_'+math).locator('.node-title').textContent(),'transfer_to_'+math)
  await capture('handoff')
  await page.setViewportSize({width:1480,height:1000})
  await page.emulateMedia({colorScheme:'light',reducedMotion:'no-preference'})
  await visit(math)
  await visit('multiply')
  assert.equal(await canvas.locator('.node[aria-label="supervisor"]').count(),0)
  assert.ok(await canvas.locator('.edge.follow-route[aria-label*="multiply"]').count(),'Highlight the route into the tool')
  await capture('multiply')

  await page.setViewportSize({width:390,height:900})
  await page.emulateMedia({colorScheme:'dark'})
  await checkVisible('multiply')
  assert.ok(await range.evaluate(input=>input.parentElement.scrollWidth<=input.parentElement.clientWidth+1))
  await capture('mobile')
  await page.setViewportSize({width:320,height:820})
  await checkVisible('multiply')
  assert.ok(await range.evaluate(input=>input.parentElement.scrollWidth<=input.parentElement.clientWidth+1))
  await page.setViewportSize({width:390,height:900})
  await page.emulateMedia({reducedMotion:'reduce'})
  await checkVisible('multiply')
  await visit('supervisor')
  await visit('multiply',-1)
  await visit(math,-1)
  await visit(researcher,-1)
  assert.equal(await canvas.locator('.node[aria-label="multiply"]').count(),0)
  await capture('back')

  await range.press('End')
  assert.equal(await position(),last)
  await previous.click()
  assert.equal(await position(),last-1)
  await button('Продолжить показ').click()
  await page.getByRole('button',{name:'Следующее событие',exact:true,disabled:true}).waitFor()
  assert.equal(await position(),last)
  assert.equal(await follow.getAttribute('aria-pressed'),'true')
  await button('В начало маршрута').click()
  for(let i=first;i<last;i++){
    await next.click()
    assert.equal(await position(),i+1)
    assert.ok(await canvas.locator('.node.follow-current').count(),'The route should retain step '+(i+1))
  }
  console.log('Verified all '+last+' route positions')
  await button('Повторить маршрут').click()
  await button('Увеличить').click()
  await button('Продолжить показ').waitFor()
  await button('Продолжить показ').click()
  await current('multiply').waitFor()
  await checkVisible('multiply')
  await current('supervisor').waitFor()
  await current('END').waitFor()
  await follow.click()
  assert.equal(await follow.getAttribute('aria-pressed'),'false')
  await range.waitFor({state:'hidden'})
  assert.equal(await canvas.locator('.follow-current,.follow-route').count(),0)
  assert.deepEqual(errors,[])
  console.log('Saved hierarchy follow: automatic playback, nested tools, mobile, reverse navigation and exit OK')
} finally {
  await browser?.close()
  await host?.close()
  rmSync(temp,{recursive:true,force:true})
}
