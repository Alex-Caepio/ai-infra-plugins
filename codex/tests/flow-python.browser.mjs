// Real project, static Python preview, editing from both sides, then two
// offline Lab executions. All state belongs to this disposable workspace.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-python-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  AI_INFRA_LAB_PYTHON: process.env.AI_INFRA_LAB_PYTHON || join(process.env.HOME, '.local/share/ai-infra-langgraph/venv/bin/python'),
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const sessionId = 'flow-python'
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
  await click('План проекта')
  await click('Создать проект')
  await synced()
  const initial = source(), original = graph()
  await click('Код проекта')
  await click('agent/graph.py')
  await click('Редактировать')
  assert.equal(await field.inputValue(), original)
  const helpers = `# Hand-written functions must survive changes to the diagram.
def clean(state):
    return {"text": "clean|" + state["question"].strip()}


def choose(state):
    return "yes" if state["text"] == "clean|show" else "no"
`
  const draft = original.replace(/^def configure\(graph, step\).*:\n(?:[ \t]+.*\n|\n)*/m,
    helpers + `

def configure(graph, step):
    graph.add_node('clean', clean)
    graph.add_node('agent', step('agent'))
    graph.add_edge(START, 'clean')
    # Keep both paths visible.
    graph.add_conditional_edges(
        'clean', choose,
        {'yes': 'agent', 'no': END},
    )
    graph.add_edge('agent', END)


`)
  assert.notEqual(draft, original)
  await field.fill(draft.replace('def clean(state):', 'def clean(state)'))
  await field.press('Control+s')
  await viewer.getByRole('alert').waitFor()
  assert.equal(graph(), original)
  assert.deepEqual(source(), initial)
  await field.fill(original.replace('    graph.add_edge(START', "    graph.add_node('clean', clean)\n    graph.add_edge(START"))
  await viewer.locator('.flow-map [data-node=clean]').waitFor()
  await viewer.locator('.flow-map .preview-error').waitFor()
  assert.equal(graph(), original)
  await field.fill(draft)
  await viewer.locator('.flow-map [data-node=route_clean]').waitFor()
  await viewer.locator('.flow-map [data-node=clean][data-inferred=true]').waitFor()
  assert.equal(graph(), original)
  assert.deepEqual(source(), initial)
  await field.press('Control+Home')
  await field.press('PageDown')
  await shot('python-preview')
  await field.press('Control+s')
  await wait('Сохранено на диске')
  await click('Закрыть код проекта')
  await synced()
  assert.equal(graph(), draft)
  const saved = source()
  assert.deepEqual(saved.layout.agent, initial.layout.agent)
  const router = saved.nodes.find(n => n.kind === 'router')
  assert.equal(router.config.router, 'choose')
  assert.deepEqual([...router.config.branches].sort(), ['no', 'yes'])
  for (const doc of [saved, runtime()]) {
    assert.deepEqual(doc.state_access, {
      clean: { reads: ['question'], writes: ['text'], inferred: true },
      [router.id]: { reads: ['text'], writes: [], inferred: true },
    })
    const clean = doc.nodes.find(n => n.id === 'clean')
    assert.equal(clean.kind, 'python')
    assert.equal(clean.config.action, 'clean')
    assert.equal(target(doc, 'start'), 'clean')
    assert.equal(target(doc, 'clean'), router.id)
    assert.equal(target(doc, router.id, 'yes'), 'agent')
    assert.equal(target(doc, router.id, 'no'), 'end')
    assert.equal(target(doc, 'agent'), 'end')
  }
  await editor.locator('.card[data-id=clean]').waitFor()
  for (const branch of ['yes', 'no']) {
    await editor.locator(`.card[data-id="${router.id}"] [data-name="${branch}"]`).waitFor()
  }
  await shot('python-canvas')
  // A body-only edit changes the canvas. A field remap changes just the
  // corresponding expression, without creating any explicit permissions.
  const access = editor.locator('.state-access-editor')
  const readField = name => access.getByLabel('Читать · ' + name, { exact: true })
  await click('Поля State · clean')
  await access.getByText('Из Python', {exact:true}).waitFor()
  assert.ok(await readField('question').isChecked())
  assert.ok(await access.getByLabel('Записывать · text', {exact:true}).isChecked())
  await shot('inferred-function')
  await readField('question').uncheck()
  await readField('text').check()
  await click('Применить')
  await synced()
  const rebound = draft.replace('state["question"].strip()', 'state["text"].strip()')
  assert.equal(graph(), rebound)
  await click('Открыть agent/graph.py')
  await viewer.locator('.current-function').filter({ hasText:'def clean' }).waitFor()
  await click('Редактировать')
  await field.fill(draft)
  await field.press('Control+s')
  await wait('Сохранено на диске')
  await click('Закрыть код проекта')
  await synced()
  assert.ok(await readField('question').isChecked())
  assert.ok(!await readField('text').isChecked())
  assert.equal(graph(), draft)
  await readField('question').uncheck()
  await click('Применить')
  await editor.locator('#syncBar').getByText(/Чтение используется/).waitFor()
  assert.equal(graph(), draft)
  await click('Вернуть сохранённую схему')
  await synced()
  assert.ok(await readField('question').isChecked())
  assert.deepEqual(source(), saved)
  // Use the accessible action even if the connector passes under a card.
  const agent = saved.nodes.find(n => n.id === 'agent')
  await editor.getByRole('button', {
    name: 'Вставить блок между ' + router.label + ' и ' + agent.label + ' · yes', exact: true,
  }).press('Enter')
  await editor.locator('#actions').getByText('Промпт', {exact:true}).click()
  await editor.locator('[data-field=template]').fill('route|{text}')
  await synced()
  for (const doc of [source(), runtime()]) {
    assert.equal(target(doc, router.id, 'yes'), 'prompt')
    assert.equal(target(doc, router.id, 'no'), 'end')
    assert.equal(target(doc, 'prompt'), 'agent')
    assert.equal(doc.nodes.find(n => n.id === 'prompt').config.template, 'route|{text}')
  }
  const regenerated = graph()
  assert.ok(regenerated.includes(helpers))
  assert.ok(regenerated.includes('# Keep both paths visible.'))
  assert.match(regenerated, /graph\.add_node\(\s*['"]prompt['"],\s*step\(\s*['"]prompt['"]\s*\)/)
  assert.match(regenerated, /graph\.add_edge\(\s*['"]prompt['"],\s*['"]agent['"]/)
  assert.match(regenerated, /graph\.add_conditional_edges\(\s*['"]clean['"],\s*choose\s*,/)
  assert.match(regenerated, /['"]yes['"]\s*:\s*['"]prompt['"]/)
  assert.match(regenerated, /['"]no['"]\s*:\s*END/)

  await click('Запустить в Lab')
  assert.equal(await editor.getByLabel('Источник запуска').inputValue(), 'disk')
  const trust = editor.getByRole('checkbox', {name:'Доверяю этой версии кода'})
  assert.ok(!await trust.isChecked())
  await trust.check()
  async function run(question, answer, viaAgent) {
    await editor.getByLabel('Вопрос', {exact:true}).fill(question)
    await editor.getByLabel('ID потока Lab').fill('python-' + question)
    await click('Начать в Python')
    await wait('Завершено')
    await wait(answer)
    await editor.locator('.card.visited[data-id=clean]').waitFor()
    await editor.locator(`.card.visited[data-id="${router.id}"]`).waitFor()
    for (const id of ['prompt', 'agent']) {
      assert.equal(await editor.locator(`.card.visited[data-id="${id}"]`).count(), Number(viaAgent))
    }
    await shot('python-lab-' + question)
  }
  await run('show', 'Демонстрационный ответ на «route|clean|show»', true)
  await click('Другой запуск')
  await run('skip', 'clean|skip', false)
  await editor.getByRole('button', {name:'Вставить блок между Начало и clean', exact:true}).press('Enter')
  await editor.locator('#actions').getByText('Узел Python',{exact:true}).click()
  await synced()
  assert.match(graph(), /def python_1\(state\):/)
  assert.match(graph(), /graph\.add_node\("python_1", python_1\)/)
  await click('Открыть agent/graph.py')
  await viewer.locator('.current-function').filter({ hasText:'def python_1' }).waitFor()
  await click('Закрыть код проекта')
  // An external editor can publish a partial draft, followed by a fix.
  const path = join(root, 'agents/support-bot/agent/graph.py')
  const before = graph()
  writeFileSync(path, before.replace('def clean(state):', 'def clean('))
  await editor.locator('#syncBar').getByText(/синтаксис Python/).waitFor()
  assert.equal(source().nodes.find(n=>n.id==='clean').config.action,'clean')
  writeFileSync(path, before.replace('def clean(state):', 'def prepare(state):')
    .replace("graph.add_node('clean', clean)", "graph.add_node('clean', prepare)"))
  await editor.locator('.card[data-id=clean]').getByText('prepare').waitFor()
  assert.equal(runtime().nodes.find(n=>n.id==='clean').config.action,'prepare')
  await click('Поля State · clean')
  const dynamic = graph().replace('state["question"].strip()', 'state.get(key, state["text"])')
  writeFileSync(path, dynamic)
  await access.getByText(/Частично/).waitFor()
  assert.ok(await readField('text').isChecked())
  assert.ok(await readField('text').isDisabled())
  assert.equal(graph(), dynamic)
  assert.deepEqual(runtime().state_access.clean, {reads:['text'], writes:['text'], inferred:true})
  assert.deepEqual(errors, [])
  console.log('Flow Python passed: syntax guard, draft preview, nodes, conditional rewiring, comments and both Lab paths.')
} catch (error) {
  if (page) {
    console.error(errors, await page.locator('#syncBar,.code-notice,.preview-error,#panel').allTextContents())
    await shot('python-error')
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, {recursive:true, force:true})
}
