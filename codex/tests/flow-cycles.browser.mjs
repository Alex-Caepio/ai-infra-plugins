// Cycle editing, real streamed Python and checkpoint replay in a disposable
// workspace. Both the sample and custom functions run without API requests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-cycles-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  AI_INFRA_LAB_PYTHON: process.env.AI_INFRA_LAB_PYTHON || join(process.env.HOME, '.local/share/ai-infra-langgraph/venv/bin/python'),
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const sessionId = 'flow-cycles'
const host = await startWorkbench({ root, sessionId, command: '/usr/bin/false' })
const read = file => readFileSync(join(root, 'agents/support-bot', file), 'utf8')
const source = () => JSON.parse(read('source.flow.json'))
const runtime = () => JSON.parse(read('agent.json'))
const graph = () => read('agent/graph.py')
const target = (doc, id, out = 'next') => doc.edges.find(e => e.from === id && e.out === out)?.to
const errors = []
let browser, page
const shot = async name => {
  if (process.env.LAB_SHOTS) await page.screenshot({path:join(process.env.LAB_SHOTS, name + '.png')})
}
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true })
  page = await browser.newPage({ viewport: { width: 1440, height: 980 } })
  page.setDefaultTimeout(20000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin, host.origin)
    assert.ok(!url.pathname.endsWith('/flow-live'))
    return route.continue()
  })
  const editor = page.locator('#editor')
  const viewer = editor.getByRole('dialog', { name: 'Код проекта' })
  const field = viewer.getByLabel('Редактор кода')
  const click = name => editor.getByRole('button', { name, exact: true }).click()
  const wait = text => editor.getByText(text, { exact: true }).first().waitFor()
  const synced = () => wait('Схема и код синхронизированы')
  await page.goto(host.ticket(sessionId).url)
  await page.getByRole('tab', { name: 'LangGraph Builder' }).click()
  await page.getByRole('button', { name: /Конструктор агентов/ }).click()
  await wait('Схема готова')

  const iterations = editor.getByLabel('Итерации блоков')
  let requests = 0
  page.on('request', req => { if (req.url().endsWith('/flow-lab-live')) requests++ })
  const limit = editor.getByLabel('Лимит итераций')
  const card = id => editor.locator('.card[data-id="' + id + '"]')
  const feedback = editor.locator('#lines g.feedback')
  const count = async (id, value) => card(id).getByText('Итерация ' + value, {exact:true}).waitFor()
  const port = (id, name) => card(id).locator('[data-name="' + name + '"]').press('Enter')
  await click('Блоки')
  await click('Пример цикла')
  assert.equal(await limit.inputValue(), '5')
  assert.equal(await feedback.count(), 1)
  await feedback.locator('.wire').press('Enter')
  const inspector = editor.locator('#inspector')
  await inspector.getByRole('heading', { name: 'Обратная связь' }).waitFor()
  assert.match(await inspector.innerText(), /Лимит посещений каждого блока · 5/)
  await page.keyboard.press('Escape')
  await inspector.waitFor({state:'hidden'})
  await click('Запустить в Lab')
  const follow = editor.getByRole('button', {name:'Автоследование'})
  const speed = editor.getByLabel('Скорость показа')
  assert.equal(await follow.getAttribute('aria-pressed'),'false')
  assert.deepEqual(await speed.locator('option').allTextContents(),['0,5×','1×','2×','4×'])
  await follow.click()
  await click('Начать в Python')
  await wait('Завершено')
  assert.equal(await follow.getAttribute('aria-pressed'),'true')
  await count('mark',3)
  await count('check',3)
  await feedback.getByText('↺ Нет ×2').waitFor()
  await editor.locator('.state p').filter({hasText:'✓ ✓ ✓'}).first().waitFor()
  await shot('cycles-example')
  const before = requests
  await click('Показать ход по шагам')
  await speed.selectOption('4')
  await count('mark', 1)
  await click('Пауза')
  await wait('Показать ход по шагам')
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.setViewportSize({width:390,height:840})
  const range = editor.getByLabel('Шаг выполнения')
  const transform = () => editor.locator('#world').evaluate(el => el.style.transform)
  await range.press('Home')
  const start = await transform()
  await range.press('End')
  assert.notEqual(await transform(),start)
  assert.ok(await card('end').evaluate(el => {
    const area = el.closest('#viewport').getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return box.left >= area.left && box.right <= area.right && box.top >= area.top && box.bottom <= area.bottom
  }))
  const area = await editor.locator('#viewport').boundingBox()
  await page.mouse.move(area.x + 8,area.y + 70)
  await page.mouse.down()
  await page.mouse.move(area.x + 53,area.y + 85)
  await page.mouse.up()
  assert.equal(await follow.getAttribute('aria-pressed'),'false')
  const manual = await transform()
  await range.press('Home')
  assert.equal(await transform(),manual)
  await page.setViewportSize({width:1440,height:980})
  await page.emulateMedia({reducedMotion:'no-preference'})
  assert.equal(requests, before)
  // Conditional self-return is valid if the other branch can finish.
  await port('check','no')
  await port('check','flow')
  await editor.locator('g.feedback[data-from="check"][data-to="check"]').waitFor()
  await wait('Схема готова')
  await port('check','yes')
  await port('check','flow')
  await click('Запустить в Lab')
  await editor.getByText(/Цикл без выхода/).first().waitFor()
  assert.equal(await editor.getByText('Начать в Python').count(),0)
  await click('Блоки')
  await click('Загрузить исходный пример')
  await click('План проекта')
  await click('Создать проект')
  await synced()
  const original = graph()
  await click('Код проекта')
  await click('agent/graph.py')
  await click('Редактировать')
  const helpers = `def revise(state):
    import time
    time.sleep(0.35)
    return {"text": state.get("text", "") + str(state["iteration"])}


def choose(state):
    return "again" if state["iteration"] < 3 else "done"
`
  const draft = original.replace(/^def configure\(graph, step\).*:\n(?:[ \t]+.*\n|\n)*/m,
    `MAX_ITERATIONS: int = 4  # Local note


` + helpers + `

def configure(graph, step):
    graph.add_node('revise', revise)
    graph.add_edge(START, 'revise')
    graph.add_conditional_edges(
        'revise', choose, {'again': 'revise', 'done': END},
    )


`)
  await field.fill(draft.replace('int = 4','int = 51'))
  await viewer.locator('.preview-error').filter({ hasText: /MAX_ITERATIONS/ }).waitFor()
  await field.fill(draft)
  await viewer.locator('.flow-map path.feedback').waitFor()
  assert.equal(graph(),original)
  await field.press('Control+s')
  await wait('Сохранено на диске')
  await click('Закрыть код проекта')
  await synced()
  assert.equal(graph(), draft)
  assert.equal(await limit.inputValue(),'4')
  const router = source().nodes.find(n=>n.kind==='router').id
  for (const doc of [source(),runtime()]) {
    assert.equal(doc.max_iterations,4)
    assert.equal(target(doc,router,'again'),'revise')
    assert.equal(target(doc,router,'done'),'end')
  }
  // Rewire both ways through the canvas. No unrelated code is regenerated.
  await port(router,'again')
  await port('end','flow')
  await synced()
  assert.equal(await feedback.count(),0)
  assert.match(graph(), /'again': END/)
  await port(router,'again')
  await port('revise','flow')
  await synced()
  assert.match(graph(), /'again': "revise"/)
  assert.ok(graph().includes(helpers))
  assert.equal(await feedback.count(),1)
  const run = async () => {
    await click('Запустить в Lab')
    await editor.getByRole('checkbox', {name:'Доверяю этой версии кода'}).check()
    if (await follow.getAttribute('aria-pressed') === 'false') await follow.click()
    // The stream can advance between two Playwright polls. Capture the
    // simultaneous node, badge and return count while Python is still live.
    const observed = await editor.evaluateHandle(root => {
      const state = { second: false, following: false }
      const observer = new MutationObserver(() => {
        if (!root.querySelector('#streamStage')?.textContent.includes('Итерация 2')) return
        if (root.querySelector('.card[data-id=revise] .iteration')?.textContent !== 'Итерация 2') return
        if (!root.querySelector('g.feedback text')?.textContent.includes('×1')) return
        state.following = !!root.querySelector('#autoFollow[aria-pressed=true]') &&
          !!root.querySelector('.card.active[data-id=revise]') &&
          !!root.querySelector('g.feedback.current .wire + path[stroke="#4053cd"]')
        state.second = true
        observer.disconnect()
      })
      observer.observe(root, { subtree:true, childList:true })
      return state
    })
    await click('Начать в Python')
    await page.waitForFunction(state => state.second, observed)
    assert.ok(await observed.evaluate(state => state.following))
    await observed.dispose()
  }
  await run()
  await wait('Завершено')
  await count('revise',3)
  await feedback.getByText(/×2/).waitFor()
  await wait('123')
  assert.equal(await iterations.locator('optgroup').count(),2)
  await iterations.selectOption('2')
  await count('revise',1)
  await editor.locator('g.feedback.current').waitFor()
  await feedback.getByText(/×1/).waitFor()
  await iterations.selectOption('3')
  await count('revise',2)
  await editor.locator('.state').getByText('12',{exact:true}).waitFor()
  await shot('cycles-replay')
  await click('Обновить состояние')
  await wait('123')
  await feedback.getByText(/×2/).waitFor()
  await limit.fill('2')
  await limit.press('Tab')
  await synced()
  assert.match(graph(), /MAX_ITERATIONS: int = 2  # Local note/)
  assert.equal(source().max_iterations,2)
  assert.equal(runtime().max_iterations,2)
  await run()
  await wait('Достигнут лимит итераций')
  await count('revise',2)
  await feedback.getByText(/×1/).waitFor()
  assert.equal(await card('end').evaluate(c=>c.classList.contains('visited')),false)
  assert.equal(await iterations.locator('optgroup option').count(),4)
  await shot('cycles-limit')
  // Removing the constant in an external editor restores the default.
  writeFileSync(join(root, 'agents/support-bot/agent/graph.py'), graph().replace(/^MAX_ITERATIONS.*\n/m,''))
  await page.waitForFunction(el => el.value === '10', await limit.elementHandle())
  assert.equal(await limit.inputValue(),'10')
  assert.equal(source().max_iterations,undefined)
  assert.equal(runtime().max_iterations,undefined)
  assert.deepEqual(errors, [])
  console.log('Flow cycles passed: sample, self-return, traps, Python sync, live visits, replay, limit and reset.')
} catch (error) {
  if (page) {
    console.error(errors, await page.locator('#syncBar,.code-notice,.preview-error,#panel').allTextContents())
    await shot('cycles-error')
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, {recursive:true, force:true})
}
