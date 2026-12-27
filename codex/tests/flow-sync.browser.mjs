// Exercise both directions using a real workbench in a disposable repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-sync-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init','-q',root])
Object.assign(process.env, {
  GRAPH_MAP_CODEX_STATE: join(temp,'sessions'), GRAPH_MAP_STATE: join(temp,'graph'),
  XDG_STATE_HOME: join(temp,'state'), XDG_CONFIG_HOME: join(temp,'config'), HOME: temp,
})
const sessionId = 'flow-sync'
const host = await startWorkbench({root,sessionId,command:'/usr/bin/false'})
const dir = join(root,'agents/support-bot')
const text = path => readFileSync(join(dir,path),'utf8')
const source = () => JSON.parse(text('source.flow.json'))
const runtime = () => JSON.parse(text('agent.json'))
const graph = () => text('agent/graph.py')
const agent = doc => doc.nodes.find(n=>n.id==='agent')
const json = doc => JSON.stringify(doc,null,2)+'\n'
const errors = []
let browser, page
try {
  browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium',headless:true})
  page = await browser.newPage({viewport:{width:1440,height:980}})
  page.setDefaultTimeout(11000)
  page.on('pageerror', e=>errors.push(e.message))
  await page.route('**/*', route=>{
    assert.equal(new URL(route.request().url()).origin,host.origin)
    return route.continue()
  })
  const editor = page.locator('#editor')
  const viewer = editor.getByRole('dialog',{name:'Код проекта'})
  const field = viewer.getByLabel('Редактор кода')
  const file = path => viewer.getByRole('button',{name:path,exact:true}).click()
  const click = name => editor.getByRole('button',{name,exact:true}).click()
  const wait = name => editor.getByText(name,{exact:true}).first().waitFor()
  const synced = () => wait('Схема и код синхронизированы')
  const shot = async name => {
    if (process.env.LAB_SHOTS) await page.screenshot({path:join(process.env.LAB_SHOTS,name+'.png')})
  }
  async function save() {
    await field.press('Control+s')
    await wait('Сохранено на диске')
  }
  async function open() {
    await page.goto(host.ticket(sessionId).url)
    await page.getByRole('tab',{name:'LangGraph Builder'}).click()
    await page.getByRole('button',{name:/Конструктор агентов/}).click()
    await wait('Схема готова')
  }
  await open()
  await click('План проекта')
  await click('Создать проект')
  await synced()
  const first = source()
  await click('Код проекта')
  await file('agent.json')
  await click('Редактировать')
  await field.fill('{')
  await viewer.locator('.preview-error').waitFor()
  await field.press('Control+s')
  await viewer.getByRole('alert').waitFor()
  assert.deepEqual(source(),first)
  const updated = runtime()
  agent(updated).config.max_rounds = 5
  updated.nodes.push({id:'extra',kind:'prompt',config:{template:'Question {question}'}})
  updated.edges.find(e=>e.from==='agent').to='extra'
  updated.edges.push({from:'extra',out:'next',to:'end',in:'flow'})
  await field.fill(json(updated))
  await viewer.locator('.flow-map [data-node=extra][data-changed=true]').waitFor()
  // The new prompt is placed beyond the end card. The edge from the
  // assistant must bypass that card, or the route appears unchanged.
  assert.ok(await viewer.locator('.flow-map svg').evaluate(svg => {
    const path = [...svg.querySelectorAll('path')].find(p=>p.textContent.endsWith('→ extra'))
    const end = svg.querySelector('[data-node=end] rect').getBoundingClientRect()
    return Array.from({length:51},(_,i)=>path.getPointAtLength(path.getTotalLength()*i/50)
      .matrixTransform(path.getScreenCTM())).every(p=>
      p.x<end.left || p.x>end.right || p.y<end.top || p.y>end.bottom)
  }))
  assert.deepEqual(source(),first)
  await shot('sync-typing')
  await page.setViewportSize({width:390,height:840})
  await viewer.locator('.flow-map svg').waitFor()
  assert.ok(await viewer.evaluate(element=>element.scrollWidth<=element.clientWidth+1))
  await shot('sync-typing-mobile')
  await page.setViewportSize({width:1440,height:980})
  await save()
  assert.deepEqual(runtime(),updated)
  assert.deepEqual(source().layout.agent,first.layout.agent)
  assert.deepEqual(agent(source()).config,agent(updated).config)
  assert.match(graph(),/"extra"/)
  // Read the synchronized graph without leaving the dialog. Change its route.
  await file('agent/graph.py')
  await click('Редактировать')
  const prior = await field.inputValue()
  const manual = '# Keep this custom line\n'
  const edit = manual+prior.replace('graph.add_edge(START, "agent")', 'graph.add_edge(START, "extra")')
    .replace('graph.add_edge("agent", "extra")', 'graph.add_edge("agent", END)')
    .replace('graph.add_edge("extra", END)', 'graph.add_edge("extra", "agent")')
  await field.fill(edit)
  await viewer.locator('.flow-map [data-node=extra][data-changed=true]').waitFor()
  await save()
  assert.equal(graph(),edit)
  for(const doc of [source(),runtime()])assert.equal(doc.edges.find(e=>e.from==='start').to,'extra')
  await file('source.flow.json')
  await click('Редактировать')
  const label = 'Приветствие'
  const labels = source()
  labels.nodes.find(n=>n.id==='extra').label=label
  labels.layout.extra={x:250,y:20}
  await field.fill(json(labels))
  await save()
  await click('Закрыть код проекта')
  await editor.locator('.card[data-id=extra]').getByText(label).waitFor()
  const card = editor.locator('.card[data-id=agent]')
  await card.click()
  const instructions = editor.locator('textarea[data-field=instructions]')
  await instructions.fill('Первый вариант')
  await instructions.fill('Новая инструкция с холста')
  await synced()
  assert.equal(agent(runtime()).config.instructions,'Новая инструкция с холста')
  assert.equal(graph(),edit)
  await shot('sync-canvas')
  const current = source()
  await editor.getByRole('button',{name:'Вставить блок между Ассистент и Ответ',exact:true}).click()
  await editor.locator('#actions').getByText('Согласование').click()
  await wait('Черновик · исправьте схему для синхронизации')
  assert.deepEqual(source(),current)
  await editor.locator('[data-name=reject]').dragTo(editor.locator('[data-id=end] [data-name=flow]'))
  await synced()
  assert.ok(runtime().nodes.some(n=>n.kind==='approval'))
  assert.match(graph(),/"approval"/)
  assert.ok(graph().startsWith(manual))
  await editor.locator('#undo').click()
  await wait('Черновик · исправьте схему для синхронизации')
  await editor.locator('#undo').click()
  await synced()
  assert.deepEqual(source(),current)
  assert.ok(!runtime().nodes.some(n=>n.kind==='approval'))
  assert.ok(graph().startsWith(manual))
  // Only one external file changes. Both the canvas and its partner follow.
  const external = runtime()
  agent(external).config.max_rounds = 8
  writeFileSync(join(dir,'agent.json'),json(external))
  await card.getByText('LangChain · лимит 8').waitFor()
  assert.equal(agent(source()).config.max_rounds,8)
  await card.click()
  await instructions.focus()
  const conflict = source()
  agent(conflict).label='С диска'
  writeFileSync(join(dir,'source.flow.json'),json(conflict))
  await instructions.fill('Параллельная правка')
  await editor.getByLabel('Источник для синхронизации').waitFor()
  assert.equal(agent(source()).label,'С диска')
  assert.equal(await instructions.inputValue(),'Параллельная правка')
  await editor.getByLabel('Источник для синхронизации').selectOption('source.flow.json')
  await click('Применить')
  await click('Обновить схему и файлы')
  await synced()
  await card.getByText('С диска').waitFor()
  assert.equal(agent(runtime()).config.instructions,'Новая инструкция с холста')
  await open()
  await card.getByText('С диска').waitFor()
  await synced()
  assert.deepEqual(errors,[])
  console.log('Flow sync passed: two-way JSON, graph.py, live preview, draft safety, undo, external edits, conflicts and reload.')
} catch(error) {
  if (page) {
    console.error(errors,await page.locator('#syncBar,.code-notice,.preview-error').allTextContents())
    if (process.env.LAB_SHOTS) await page.screenshot({path:join(process.env.LAB_SHOTS,'sync-error.png')})
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp,{recursive:true,force:true})
}
