// A fast, real ToolNode round trip through the foreground Lab runner.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const python = process.env.AI_INFRA_LAB_PYTHON || join(process.env.HOME, '.local/share/ai-infra-langgraph/venv/bin/python')
const temp = mkdtempSync(join(tmpdir(), 'application-tools-'))
const root = join(temp, 'workspace'), app = join(root, 'app')
let host, browser
try {
  mkdirSync(app, { recursive:true })
  execFileSync('git', ['init', '-q', root])
  writeFileSync(join(app, 'graph.py'), `from langchain.chat_models import init_chat_model
from langchain_core.tools import tool
from langgraph.graph import MessagesState, StateGraph, START, END
from langgraph.prebuilt import ToolNode, tools_condition

@tool
def Calculator(expression: str) -> str:
    """Add two integers."""
    a, b = expression.split("+")
    return str(int(a) + int(b))

chat = init_chat_model("offline").bind_tools([Calculator])

def model(state: MessagesState):
    return {"messages": [chat.invoke(state["messages"])]}

builder = StateGraph(MessagesState)
builder.add_node("model", model)
builder.add_node("tools", ToolNode([Calculator]))
builder.add_edge(START, "model")
builder.add_conditional_edges("model", tools_condition, {"tools": "tools", "__end__": END})
builder.add_edge("tools", "model")
graph = builder.compile()

def build_late(name="lookup"):
    import time
    @tool(name)
    def lookup(query: str) -> str:
        """Perform a delayed local lookup."""
        time.sleep(2)
        return "match"
    def execute(state):
        return {"messages": [("assistant", lookup.invoke({"query": "local"}))]}
    key = "".join(["late", "_worker"])
    dynamic = StateGraph(MessagesState)
    dynamic.add_node(key, execute)
    dynamic.add_edge(START,key)
    dynamic.add_edge(key,END)
    return dynamic.compile()
`)
  Object.assign(process.env, {
    AI_INFRA_LAB_PYTHON:python, GRAPH_MAP_CODEX_STATE:join(temp, 'sessions'), GRAPH_MAP_STATE:join(temp, 'graph'),
    XDG_STATE_HOME:join(temp, 'state'), XDG_CONFIG_HOME:join(temp, 'config'), HOME:temp,
  })
  host = await startWorkbench({ root, sessionId:'application-tools', command:'/usr/bin/false' })
  browser = await chromium.launch({ executablePath:process.env.CHROMIUM || '/usr/bin/chromium', headless:true })
  const page = await browser.newPage({ viewport:{ width:1440, height:950 } })
  page.setDefaultTimeout(25000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  let runs = 0
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== host.origin) return route.abort()
    if (!url.pathname.endsWith('/application-live')) return route.continue()
    const { inputs } = route.request().postDataJSON()
    if (inputs.mode !== 'lab' || inputs.environment !== 'lab') return route.abort()
    runs++
    if(runs===2||runs===3)return route.continue()
    // Deliver the real trace in a single burst, even when Python starts slowly.
    await route.fulfill({ response:await route.fetch() })
  })
  const click = name => page.getByRole('button', { name, exact:true }).click()
  await page.goto(host.ticket('application-tools').url)
  await page.getByRole('tab', { name:'LangGraph Builder' }).click()
  await click('Открыть Python-приложение')
  await page.getByLabel('Каталог Python-проекта').fill('app')
  await page.getByLabel('Индексатор', { exact:true }).selectOption('ast')
  await click('Построить схему')
  await page.locator('.project .switcher').getByRole('button', { name:'Запустить в Lab', exact:true }).click()
  await page.getByLabel('PostgreSQL · фоновый запуск и автовосстановление').uncheck()
  await page.getByLabel('Входные данные приложения').fill('17 + 25')
  await page.getByLabel('Доверяю коду и зависимостям этой версии проекта').check()

  // Sample rendered frames from before launch. A transient DOM mutation between
  // two paints would never be visible to a user.
  const observed = await page.locator('.project').evaluateHandle(project => {
    const state = { outline:0 }
    requestAnimationFrame(function sample() {
      const tools = project.querySelector('g[aria-label="tools"][data-recent-run][data-run-status="completed"]')
      if (tools?.checkVisibility({ opacityProperty:true, visibilityProperty:true }) && tools.getBoundingClientRect().width) {
        state.outline = parseFloat(getComputedStyle(tools.querySelector('rect')).strokeWidth)
      } else requestAnimationFrame(sample)
    })
    return state
  })
  await click('Выполнить в Lab')
  const trace = page.locator('.run-trace')
  await page.locator('.run-status.completed, .run-status.failed').waitFor()
  assert.equal(await page.locator('.run-status.completed').count(), 1, await trace.innerText())
  const calculator=page.locator('g[data-tool=called][aria-label=Calculator]')
  assert.equal(await calculator.count(),1)
  assert.equal(await page.locator('.edge[data-runtime=observed][aria-label*="tools → Calculator"]').count(),1)
  await page.waitForFunction(state => state.outline > 0, observed, { timeout:3000 })
  if (process.env.LAB_SHOTS) await page.screenshot({ path:join(process.env.LAB_SHOTS, 'application-tools.png'), fullPage:true })
  const messages = JSON.parse(await trace.locator('.run-grid .run-json').first().innerText()).messages
  assert.deepEqual(messages.map(m => m.type), ['human', 'ai', 'tool', 'ai'])
  assert.equal(messages[2].name, 'Calculator')
  assert.equal(messages[2].content, '42')
  assert.match(messages[3].content, /42$/)
  assert.equal(await trace.getByLabel('Вызов подграфа').count(), 0, 'Tool callbacks must not create spurious subgraphs')
  assert.deepEqual(await trace.locator('.run-counts span:visible').allInnerTexts(), ['Узлы · 3', 'Модель · 2', 'Инструменты · 1'])
  const toolSummary = await trace.locator('.run-tools').innerText()
  assert.match(toolSummary, /Calculator.*expression.*17 \+ 25.*→ 42/s)
  const call = trace.locator('.run-event').filter({ hasText:'Вызов · Calculator' })
  assert.match(await call.innerText(), /expression.*17 \+ 25/s)
  const answer = trace.locator('.run-event').filter({ hasText:'Ответ · Calculator' })
  assert.match(await answer.innerText(), /→ 42/)
  await page.locator('g[data-recent-run]').first().waitFor({ state:'detached', timeout:5000 })
  const normal = await page.locator('g[aria-label="tools"] rect').evaluate(rect => parseFloat(getComputedStyle(rect).strokeWidth))
  assert.ok((await observed.jsonValue()).outline > normal, 'The completed tools node briefly has a stronger outline')
  await observed.dispose()
  for (const [node, count] of [['model', 2], ['tools', 1]]) {
    const group = page.locator('g[aria-label="' + node + '"][data-run-status="completed"]')
    assert.ok((await group.locator('.node-sub').textContent()).includes(count + '×'))
  }
  await click('История шагов')
  assert.equal(await page.getByRole('slider', { name:'Шаг выполнения' }).getAttribute('max'), '5')
  for (const node of ['START', 'model', 'tools', 'model', 'END']) {
    if (node !== 'START') await click('Шаг вперёд')
    assert.equal(await page.locator('g[data-replay="current"].node').getAttribute('aria-label'), node)
    assert.equal(await page.locator('g[data-recent-run]').count(), 0)
    assert.equal(await page.locator('g[aria-label=Calculator][data-tool-replay=current]').count(),node==='tools'?1:0)
    assert.deepEqual(await page.locator('.replay-body .run-tools:visible').allInnerTexts(), node === 'tools' ? [toolSummary] : [])
    if (node === 'tools') {
      const snapshot = JSON.parse(await page.locator('.replay-snapshot').textContent())
      assert.deepEqual(snapshot.messages, messages.slice(0, 3))
    }
  }
  await click('Architecture Explorer')
  const inspector = page.locator('.architecture-pane')
  assert.match(await inspector.locator('.arch-runtime').innerText(),/вызовов модели 2.*инструментов 1[\s\S]*Calculator[\s\S]*Модель → инструмент → модель/)
  assert.match(await inspector.locator('.arch-selection h3').innerText(), /ReAct/)
  assert.equal(await page.locator('.node .arch-frame').count(),2)
  await inspector.locator('.runtime-panel').getByRole('button',{name:'Код',exact:true}).click()
  assert.equal(await page.locator('g[data-tool]').count(),0)
  await inspector.locator('.runtime-panel').getByRole('button',{name:'Выполнение',exact:true}).click()
  await calculator.click()
  assert.match(await page.locator('.node-pane .live-node').innerText(),/Calculator.*17 \+ 25.*42/s)
  assert.equal(await page.locator('.node-pane').getByText('Удалить узел').count(),0)
  // This second run streams immediately. Neither the factory's generated
  // node ID nor the late-bound lookup tool occurs in the static graph.
  await click('Запустить в Lab')
  await page.getByLabel('PostgreSQL · фоновый запуск и автовосстановление').uncheck()
  await page.getByLabel('Точка входа Python').fill('graph:build_late')
  await page.getByLabel('Вызвать фабрику').check()
  await page.getByLabel('Доверяю коду и зависимостям этой версии проекта').check()
  await click('Выполнить в Lab')
  const late=page.locator('g[data-runtime=added][aria-label=late_worker]')
  await page.locator('g[aria-label=lookup][data-run-status=running]').waitFor()
  assert.equal(await late.getAttribute('data-run-status'),'running')
  assert.equal(await page.locator('g.edge[data-runtime=observed][aria-label*="late_worker → lookup"]').count(),1)
  await page.locator('.run-status.completed').waitFor()
  assert.equal(await late.getAttribute('data-run-status'),'completed')
  await late.click()
  assert.match(await page.locator('.live-node').innerText(),/match/)
  // Repeat the local factory with the camera armed before the worker starts.
  // The fake model cannot contact a provider. Pausing the cursor must never
  // stop the underlying tool or leak its future status into the selected step.
  const handoff='transfer_to_sub-agent-research_expert'
  await page.setViewportSize({width:390,height:850})
  await click('Запустить в Lab')
  await page.getByLabel('PostgreSQL · фоновый запуск и автовосстановление').uncheck()
  await page.getByLabel('Точка входа Python').fill('graph:build_late')
  await page.getByLabel('Вызвать фабрику').check()
  await page.getByLabel('Аргументы фабрики JSON',{exact:true}).fill(JSON.stringify([handoff]))
  await page.getByLabel('Следовать за выполнением').check()
  await page.getByLabel('Доверяю коду и зависимостям этой версии проекта').check()
  await click('Выполнить в Lab')
  const speed=page.getByRole('combobox',{name:'Скорость показа',exact:true})
  assert.equal(await speed.inputValue(),'live')
  const activeTool=page.locator('g.follow-current[aria-label="'+handoff+'"]')
  await activeTool.waitFor()
  assert.equal(await page.locator('.run-status.running').count(),1)
  const desk=await page.locator('.desk.following').elementHandle()
  await speed.selectOption('4')
  await click('В начало маршрута')
  assert.equal(await page.getByLabel('Событие маршрута').inputValue(),'1')
  await speed.selectOption('live')
  await activeTool.waitFor()
  assert.equal(await page.locator('.follow-summary .is-live').textContent(),'Live')
  await click('Пауза показа')
  const cursor=page.getByLabel('Событие маршрута')
  const position=await cursor.inputValue()
  assert.equal(await activeTool.getAttribute('data-run-status'),'running')
  await page.locator('.run-status.completed').waitFor()
  assert.ok(await desk.evaluate(d=>d.isConnected && d.querySelector('.canvas svg').getBoundingClientRect().width>0),'Completion preserves the visible canvas')
  assert.equal(await speed.locator('option[value=live]').count(),0)
  assert.equal(await cursor.inputValue(),position)
  assert.equal(await activeTool.getAttribute('data-run-status'),'running')
  for(const width of [390,320,1440]){
    await page.setViewportSize({width,height:850})
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    const title=await activeTool.evaluate(current=>{
      const box=current.querySelector('rect').getBoundingClientRect()
      const text=current.querySelector('.node-title')
      const bounds=text.getBoundingClientRect()
      const sub=current.querySelector('.node-sub').getBoundingClientRect()
      return {text:text.textContent,box:box.toJSON(),bounds:bounds.toJSON(),sub:sub.toJSON()}
    })
    assert.equal(title.text,handoff)
    const {box,bounds,sub}=title
    assert.ok(bounds.width>0 && bounds.left>=box.left && Math.max(bounds.right,sub.right)<=box.right &&
      bounds.top>=box.top && bounds.bottom<=sub.top && sub.bottom<=box.bottom,
      'The complete tool name and status should fit the card at '+width+'px: '+JSON.stringify(title))
  }
  await click('Продолжить показ')
  await page.locator('g.follow-current[aria-label=END]').waitFor()
  assert.equal(await late.getAttribute('data-run-status'),'completed')
  await click('Автоследование')
  assert.equal(await cursor.count(),0)
  // Deliver every frame in one response. Live must already be on END in
  // the completion paint, even if the previous replay speed was very slow.
  await click('Запустить в Lab')
  await page.getByLabel('PostgreSQL · фоновый запуск и автовосстановление').uncheck()
  await page.getByLabel('Входные данные приложения').fill('17 + 25')
  await page.getByLabel('Следовать за выполнением').check()
  await page.getByLabel('Доверяю коду и зависимостям этой версии проекта').check()
  await click('Выполнить в Lab')
  await page.locator('.desk.following .run-status.completed').waitFor()
  assert.equal(await page.locator('g.follow-current[aria-label=END]').count(),1)
  assert.equal(await cursor.inputValue(),await cursor.getAttribute('max'))
  await click('В начало маршрута')
  assert.equal(await cursor.inputValue(),'1')
  await click('Следующее событие')
  assert.equal(await cursor.inputValue(),'2')
  assert.equal(runs, 4)
  assert.deepEqual(errors, [])
  console.log('Calculator burst, five replay steps, live factory nodes, tool links and independent follow playback OK')
} finally {
  await browser?.close()
  await host?.close()
  rmSync(temp, { recursive:true, force:true })
}
