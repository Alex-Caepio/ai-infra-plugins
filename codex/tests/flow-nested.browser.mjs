// Nested branches, conditional exits, streamed Python and barrier replay in a disposable
// workspace. Both the sample and custom functions run without API requests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-nested-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  AI_INFRA_LAB_PYTHON: process.env.AI_INFRA_LAB_PYTHON || join(process.env.HOME, '.local/share/ai-infra-langgraph/venv/bin/python'),
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const sessionId = 'flow-nested'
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
  const lane = path => editor.locator('.branch-row[data-path="' + path + '"]')
  const insert = async (from, to, kind) => {
    await editor.locator('#lines g[data-from='+from+'][data-to='+to+'] .insert').press('Enter')
    await editor.locator('#actions').getByText(kind, {exact:true}).click()
  }
  const port = (id, name) => card(id).locator('[data-name="' + name + '"]').press('Enter')
  await click('Блоки')
  await click('Пример вложения')
  await wait('Схема готова')
  assert.equal(await editor.locator('.card.fork').count(),2)
  await click('Запустить в Lab')
  await click('Начать в Python')
  await wait('Завершено')
  assert.equal(await done.count(),4)
  assert.match(await lane('a/x').innerText(),/Итерация 2.*Да/)
  assert.match(await lane('a/y').innerText(),/Аналитик/)
  assert.match(await lane('b').innerText(),/Консультант/)
  await card('mark').getByText('Итерация 2').waitFor()
  await editor.locator('g.feedback').getByText(/×1/).waitFor()
  await shot('nested-example')
  await lane('a/x').click()
  await editor.locator('.branch-row[data-path="a/x"].current').waitFor()
  await editor.locator('.state p').filter({hasText:'✓ ✓'}).first().waitFor()
  await port('check','yes')
  await port('agent_b','flow')
  await click('Запустить в Lab')
  await editor.getByText(/границу параллельной ветки|своём общем объединении/).first().waitFor()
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
  const helpers = `def seed(state):
    return {"text": "seed"}


async def work(state):
    import asyncio
    await asyncio.sleep(.55)
    return {"text": state["text"] + "|" + str(state["iteration"])}


def choose(state):
    return "again" if state["iteration"] < 2 else "done"


def ready(state):
    return {"text": state["text"] + "|ready"}


def other(state):
    return {"text":"other"}


def collect(state):
    return {"text":"inner(" + state["text"].replace("\\n\\n", ",") + ")"}


def right(state):
    return {"text":"right"}


def finish(state):
    return {"text":"outer(" + state["text"].replace("\\n\\n", ",") + ")"}
`
  const draft = original.replace(/^def configure\(graph, step\).*:\n(?:[ \t]+.*\n|\n)*/m,
    helpers + `

def configure(graph, step):
    graph.add_node('seed', seed)
    graph.add_node('work', work)
    graph.add_node('ready', ready)
    graph.add_node('other', other)
    graph.add_node('collect', collect)
    graph.add_node('right', right)
    graph.add_node('finish', finish)
    graph.add_edge(START, 'seed')
    graph.add_edge(START, 'right')
    graph.add_edge('seed', 'work')
    graph.add_edge('seed', 'other')
    graph.add_conditional_edges('work', choose, {'again': 'work', 'done': 'ready'})  # keep
    graph.add_edge(['ready', 'other'], 'collect')
    graph.add_edge(['collect', 'right'], 'finish')
    graph.add_edge('finish', END)


`)
  await field.fill(draft)
  await viewer.locator('.flow-map [data-node=join_collect]').waitFor()
  await viewer.locator('.flow-map [data-node=join_finish]').waitFor()
  await viewer.locator('.flow-map path.feedback').waitFor()
  await shot('nested-preview')
  assert.equal(graph(),original)
  await field.press('Control+s')
  await wait('Сохранено на диске')
  await click('Закрыть код проекта')
  await synced()
  assert.equal(graph(), draft)
  const router = source().nodes.find(n=>n.kind==='router').id
  for (const doc of [source(),runtime()]) {
    assert.equal(target(doc,'fork_start','seed'),'seed')
    assert.equal(target(doc,'fork_seed','work'),'work')
    assert.equal(target(doc,router,'again'),'work')
    assert.equal(target(doc,router,'done'),'ready')
    assert.equal(target(doc,'ready'),'join_collect')
    assert.equal(target(doc,'collect'),'join_finish')
  }
  const run = async () => {
    await click('Запустить в Lab')
    await editor.getByRole('checkbox', {name:'Доверяю этой версии кода'}).check()
    await click('Начать в Python')
  }
  await run()
  await editor.locator('.card.in-flight[data-id=work] .iteration').filter({hasText:'Итерация 2'}).waitFor()
  assert.equal(await lane('seed/work').getAttribute('data-state'),'running')
  assert.equal(await lane('seed/other').getAttribute('data-state'),'done')
  assert.equal(await lane('right').getAttribute('data-state'),'done')
  assert.equal(await lane('seed').getAttribute('data-state'),'running')
  await shot('nested-live')
  await wait('Завершено')
  await wait('outer(inner(seed|1|2|ready,other),right)')
  await click('Обновить состояние')
  await editor.locator('main:not([inert])').waitFor()
  assert.equal(await done.count(),4)
  await shot('nested-replay')
  await card('join_collect').press('Enter')
  await editor.locator('[data-field=merge]').selectOption('first')
  await synced()
  assert.ok(graph().includes('step("join_collect", merge="first")'))
  assert.ok(graph().includes("graph.add_edge(['collect', 'right'], 'finish')"))
  await insert(router,'ready','Промпт')
  await editor.locator('[data-field=template]').fill('extra·{text}')
  await synced()
  assert.equal(target(source(),router,'done'),'prompt')
  assert.equal(target(runtime(),'prompt'),'ready')
  assert.ok(graph().includes(`'done': "prompt"`))
  assert.ok(graph().includes(helpers))
  assert.ok(graph().includes('# keep'))
  await run()
  await wait('Завершено')
  await wait('outer(inner(extra·seed|1|2|ready),right)')
  assert.deepEqual(errors, [])
  console.log('Nested flow passed: child join, conditional exit, live loop, isolated inputs, replay, invalid crossing and two-way editing.')
} catch (error) {
  if (page) {
    console.error(errors, await page.locator('#syncBar,.code-notice,.preview-error,#panel').allTextContents())
    await shot('nested-error')
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, {recursive:true, force:true})
}
