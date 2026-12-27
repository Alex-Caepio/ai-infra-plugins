// Parallel editing, streamed Python and barrier replay in a disposable
// workspace. Both the sample and custom functions run without API requests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-parallel-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  AI_INFRA_LAB_PYTHON: process.env.AI_INFRA_LAB_PYTHON || join(process.env.HOME, '.local/share/ai-infra-langgraph/venv/bin/python'),
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const sessionId = 'flow-parallel'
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

  const card = id => editor.locator('.card[data-id="' + id + '"]')
  const rows = editor.locator('.branch-monitor .branch-row')
  const done = editor.locator('.branch-monitor .branch-row[data-state=done]')
  await click('Блоки')
  await click('Пример ветвления')
  await wait('Схема готова')
  assert.equal(await editor.locator('#lines g.fan-out').count(),2)
  assert.equal(await editor.locator('#lines g.fan-in').count(),2)
  await click('Запустить в Lab')
  await click('Начать в Python')
  await wait('Завершено')
  assert.equal(await done.count(), 2)
  assert.match(await rows.first().innerText(),/Краткий ответ на вопрос/)
  assert.match(await rows.last().innerText(),/Что нужно уточнить по вопросу/)
  await shot('branch-example')
  await rows.first().click()
  await editor.locator('.branch-row[data-branch="a"].current').waitFor()
  // Both agent calls ran in a single superstep. The second model frame
  // must open the checkpoint before both calls, with its own lane selected.
  const replay = editor.getByLabel('Шаг графа')
  const history = await replay.locator('option').allTextContents()
  const call = history.findLastIndex(label=>label.includes('Модель'))
  assert.ok(call>0)
  await replay.selectOption(String(call))
  const lane = history[call].match(/Ветка ([ab])/)[1]
  await click('Ветка отсюда')
  const scope = editor.getByLabel('Ветка State')
  assert.equal(await scope.inputValue(),'agent_'+lane)
  await editor.getByLabel('Поле State').selectOption('text')
  const value = editor.getByLabel('Значение State')
  assert.match(await value.inputValue(),lane==='a'?/Краткий ответ на вопрос/:/Что нужно уточнить по вопросу/)
  await value.fill('Новый черновик')
  const sending = page.waitForRequest(r=>r.url().endsWith('/flow-lab-live')&&r.postDataJSON().inputs.action==='branch')
  await click('Продолжить в новой ветке')
  const branch = (await sending).postDataJSON().inputs
  assert.equal(branch.step,3)
  assert.equal(branch.scope,'agent_'+lane)
  await editor.locator('.branch-compare').waitFor()
  await click('К новой ветке')
  await editor.locator('.branch-row[data-branch='+lane+']').getByText(/Новый черновик/).waitFor()
  await click('Блоки')
  await click('Загрузить исходный пример')
  await click('План проекта')
  await click('Создать проект')
  await synced()
  const original = graph()
  await click('Код проекта')
  await click('agent/graph.py')
  await click('Редактировать')
  const helpers = `async def left(state):
    import asyncio
    await asyncio.sleep(1.0)
    return {"text": "LEFT"}


async def right(state):
    import asyncio
    await asyncio.sleep(0.25)
    return {"text": "RIGHT"}


def combine(state):
    return {"text": "merged|" + state["text"]}
`
  const draft = original.replace(/^def configure\(graph, step\).*:\n(?:[ \t]+.*\n|\n)*/m,
    helpers + `

def configure(graph, step):
    graph.add_node('left', left)
    graph.add_node('right', right)
    graph.add_node('combine', combine)
    graph.add_edge(START, 'left')
    graph.add_edge(START, 'right')
    graph.add_edge(['left', 'right'], 'combine')  # keep note
    graph.add_edge('combine', END)


`)
  await field.fill(draft)
  await viewer.locator('.flow-map [data-node=fork_start]').waitFor()
  await viewer.locator('.flow-map [data-node=join_combine]').waitFor()
  assert.equal(graph(), original)
  await field.press('Control+s')
  await wait('Сохранено на диске')
  await click('Закрыть код проекта')
  await synced()
  assert.equal(graph(), draft)
  for(const doc of [source(), runtime()]) {
    assert.equal(target(doc,'fork_start','left'),'left')
    assert.equal(target(doc,'fork_start','right'),'right')
    assert.equal(target(doc,'left'),'join_combine')
    assert.equal(target(doc,'right'),'join_combine')
    assert.equal(target(doc,'join_combine'),'combine')
  }
  assert.notEqual(source().layout.left.y, source().layout.right.y)
  const run = async () => {
    await click('Запустить в Lab')
    await editor.getByRole('checkbox', {name:'Доверяю этой версии кода'}).check()
    await click('Начать в Python')
  }
  // Inspect concurrent highlights even if both events arrive between polls.
  const observed = await editor.evaluateHandle(root => {
    const state = { both:false, waiting:false }
    const observer = new MutationObserver(() => {
      if (!root.querySelector('#streamStage')) return
      const count = root.querySelectorAll('.branch-row[data-state=running]').length
      if (count === 2 && root.querySelectorAll('.card.in-flight').length === 2
          && root.querySelectorAll('g.fan-out.current').length === 2) state.both=true
      if (count === 1 && root.querySelector('.branch-row[data-branch=right][data-state=done]')
          && root.querySelector('.card[data-id=left].in-flight')) state.waiting=true
      if (state.both && state.waiting) observer.disconnect()
    })
    observer.observe(root, { subtree:true, childList:true })
    return state
  })
  await run()
  await page.waitForFunction(state => state.waiting, observed)
  await shot('branch-live')
  await wait('Завершено')
  assert.ok(await observed.evaluate(state => state.both))
  await observed.dispose()
  const merged = editor.locator('.state p').filter({hasText:/merged\|LEFT\s+RIGHT/}).first()
  await merged.waitFor()
  await click('Обновить состояние')
  await editor.locator('main:not([inert])').waitFor()
  await merged.waitFor()
  assert.equal(await done.count(),2)
  await shot('branch-replay')
  // Extend only one path. Saving a new tail must patch the barrier itself.
  await editor.locator('#lines g[data-from=left][data-to=join_combine] .insert').press('Enter')
  await editor.locator('#actions').getByText('Промпт', {exact:true}).click()
  await editor.locator('[data-field=template]').fill('extra · {text}')
  await synced()
  assert.equal(target(source(),'left'),'prompt')
  assert.equal(target(runtime(),'prompt'),'join_combine')
  assert.match(graph(), /add_edge\(\["prompt", 'right'\], 'combine'\)/)
  assert.ok(graph().indexOf('add_node("prompt"') < graph().indexOf('add_edge(['))
  await card('join_combine').press('Enter')
  await editor.locator('[data-field=merge]').selectOption('last')
  await synced()
  assert.match(graph(), /step\("join_combine", merge="last"\)/)
  assert.ok(graph().includes(helpers))
  assert.ok(graph().includes('# keep note'))
  await run()
  await wait('Завершено')
  await wait('merged|RIGHT')
  assert.match(await rows.first().innerText(),/extra · LEFT/)
  assert.deepEqual(errors, [])
  console.log('Flow parallel passed: fork, join, Python, simultaneous live highlights, ordered results, replay and canvas sync.')
} catch (error) {
  if (page) {
    console.error(errors, await page.locator('#syncBar,.code-notice,.preview-error,#panel').allTextContents())
    await shot('branch-error')
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, {recursive:true, force:true})
}
