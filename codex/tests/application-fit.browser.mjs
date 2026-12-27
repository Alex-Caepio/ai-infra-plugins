// A local Lab graph with two conditional routes, an early exit and a tools loop.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const {startWorkbench}=await import(process.env.LAB_WORKBENCH||'../server.mjs')
const {chromium}=createRequire(import.meta.url)('playwright')
const temp=mkdtempSync(join(tmpdir(),'application-fit-'))
const root=join(temp,'workspace'),app=join(root,'app')
const python=process.env.AI_INFRA_LAB_PYTHON||join(process.env.HOME,'.local/share/ai-infra-langgraph/venv/bin/python')
mkdirSync(app,{recursive:true})
execFileSync('git',['init','-q',root])
writeFileSync(join(app,'graph.py'),`from time import sleep
from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    count: int

def guard_input(state):
    return {"count": 0}
def block_unsafe_content(state):
    return {"count": -1}
def model(state):
    sleep(1)
    return {"count": state["count"] + 1}
def tools(state):
    return {"count": state["count"]}
def check(state):
    return "safe"
def decide(state):
    return "tools" if state["count"] == 1 else "done"

builder = StateGraph(State)
builder.add_node("guard_input", guard_input)
builder.add_node("block_unsafe_content", block_unsafe_content)
builder.add_node("model", model)
builder.add_node("tools", tools)
builder.add_edge(START, "guard_input")
builder.add_conditional_edges("guard_input", check, {"unsafe": "block_unsafe_content", "safe": "model"})
builder.add_edge("block_unsafe_content", END)
builder.add_conditional_edges("model", decide, {"tools": "tools", "done": END})
builder.add_edge("tools", "model")
graph = builder.compile()
`)
Object.assign(process.env,{AI_INFRA_LAB_PYTHON:python,GRAPH_MAP_CODEX_STATE:join(temp,'sessions'),GRAPH_MAP_STATE:join(temp,'graph'),XDG_STATE_HOME:join(temp,'state'),XDG_CONFIG_HOME:join(temp,'config'),HOME:temp})
const host=await startWorkbench({root,sessionId:'application-fit',command:'/usr/bin/false'})
let browser
try{
  browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium',headless:true})
  const page=await browser.newPage({viewport:{width:765,height:990}})
  page.setDefaultTimeout(15000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  page.on('console',message=>{if(['warning','error'].includes(message.type()))errors.push(message.text())})
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin!==host.origin)return route.abort()
    if(url.pathname.endsWith('/application-live')&&route.request().postDataJSON().inputs.mode!=='lab')return route.abort()
    return route.continue()
  })
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  const canvas=page.locator('.project .desk>.canvas')
  const measure=()=>canvas.evaluate(async area=>{
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    const svg=area.querySelector('svg')
    const box=area.getBoundingClientRect()
    const controls=[...area.parentElement.querySelectorAll('.zoom,.trace-tools,.replay-strip')].map(e=>e.getBoundingClientRect())
    const items=[...svg.querySelectorAll('.node,.edge')]
    const clipped=items.filter(item=>{
      const b=item.getBoundingClientRect()
      return b.left<box.left||b.top<box.top||b.right>box.right||b.bottom>box.bottom||
        controls.some(c=>b.left<c.right&&b.top<c.bottom&&b.right>c.left&&b.bottom>c.top)
    })
    const scale=svg.getScreenCTM().a
    const title=svg.querySelector('[aria-label=model] .node-title')
    return {clipped:clipped.map(item=>item.getAttribute('aria-label')),count:items.length,scale,
      font:parseFloat(getComputedStyle(title).fontSize)*scale,
      boxes:[...svg.querySelectorAll('.node rect')].map(e=>e.getBoundingClientRect().toJSON())}
  })
  async function checkFit(name){
    const metrics=await measure()
    if(process.env.LAB_SHOTS)await page.screenshot({path:join(process.env.LAB_SHOTS,'application-fit-'+name+'.png')})
    assert.equal(metrics.count,13,name)
    assert.deepEqual(metrics.clipped,[],name)
    return metrics
  }
  async function launch(autoFit){
    await click('Запустить в Lab')
    await page.getByLabel('PostgreSQL · фоновый запуск и автовосстановление').uncheck()
    await page.getByLabel('Формат ввода').selectOption('json')
    await page.getByLabel('Входные данные приложения').fill('{"count":0}')
    await page.getByLabel('Доверяю коду и зависимостям этой версии проекта').check()
    if(autoFit)await checkFit('launch')
    await click('Выполнить в Lab')
    await canvas.locator('.node[aria-label=model][data-run-status=running]').waitFor()
  }
  await page.goto(host.ticket('application-fit').url)
  await page.getByRole('tab',{name:'LangGraph Builder'}).click()
  assert.equal(new URL(page.url()).origin,host.origin)
  assert.match(await page.title(),/LangGraph Builder/)
  await click('Открыть Python-приложение')
  await page.getByLabel('Каталог Python-проекта').fill('app')
  await page.getByLabel('Индексатор',{exact:true}).selectOption('ast')
  await click('Построить схему')
  await canvas.locator('.node[aria-label=END]').waitFor()
  await checkFit('open')
  await launch(true)
  const running=await checkFit('running')
  await canvas.locator('.node[aria-label=tools][data-run-status=completed]').waitFor()
  assert.deepEqual((await measure()).boxes,running.boxes,'Live updates should keep nodes in place')
  await page.locator('.run-status.completed').waitFor()
  const done=await checkFit('done')
  assert.ok(done.font>=12,'Readable labels with the trace open')
  await click('История шагов')
  const replay=await checkFit('replay')
  await click('В конец')
  assert.deepEqual((await measure()).boxes,replay.boxes,'Stepping through the history should keep the entire graph visible')
  await page.setViewportSize({width:390,height:840})
  assert.ok((await checkFit('mobile')).font>=12,'Readable labels in mobile history')
  await page.setViewportSize({width:1440,height:950})
  await checkFit('desktop')
  await click('Закрыть панель')
  await click('Показать выполнение')
  await page.setViewportSize({width:320,height:840})
  await checkFit('narrow')
  await page.setViewportSize({width:765,height:990})
  await checkFit('resized')
  await click('Увеличить')
  await click('Увеличить')
  const manual=await measure()
  assert.ok(manual.scale>done.scale+.35)
  await launch(false)
  assert.ok(Math.abs((await measure()).scale-manual.scale)<.005)
  await canvas.evaluate(area=>area.scrollTo(40,40))
  const zoomed=await measure()
  await canvas.locator('.node[aria-label=tools][data-run-status=completed]').waitFor()
  assert.deepEqual((await measure()).boxes,zoomed.boxes,'Manual zoom and pan should survive live updates')
  await page.locator('.run-status.completed').waitFor()
  assert.equal((await measure()).scale,manual.scale)
  await click('Вписать схему')
  await checkFit('restored')
  assert.deepEqual(errors,[])
  console.log('Application fit: Lab launch, live updates, completed trace and step history OK')
}finally{await browser?.close();await host.close();rmSync(temp,{recursive:true,force:true})}
