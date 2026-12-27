// Exercise State schema edits against real files in a disposable project.
// The preview and sync paths must never import or execute the agent.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-state-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const sessionId = 'flow-state'
const host = await startWorkbench({ root, sessionId, command: '/usr/bin/false' })
const dir = join(root, 'agents/support-bot')
const read = path => readFileSync(join(dir, path), 'utf8')
const state = () => read('agent/state.py')
const entry = (name, type, reducer = 'replace') => ({ name, type, reducer })
function checkFields(...fields) {
  for (const file of ['source.flow.json', 'agent.json']) {
    const doc = JSON.parse(read(file))
    assert.deepEqual(doc.state_fields, fields.length ? fields : undefined, file)
  }
}
const errors = []
const desktop = { width: 1440, height: 980 }
let browser, page
const shot = async name => {
  if (process.env.LAB_SHOTS) await page.screenshot({ path: join(process.env.LAB_SHOTS, name + '.png') })
}
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true })
  page = await browser.newPage({ viewport: desktop })
  page.setDefaultTimeout(15000)
  page.on('pageerror', err => errors.push(err.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin, host.origin)
    assert.ok(!url.pathname.endsWith('/flow-live'))
    return route.continue()
  })
  const editor = page.locator('#editor')
  const panel = editor.locator('#panel')
  const button = name => editor.getByRole('button', { name, exact: true })
  const click = name => button(name).click()
  const row = name => button('Редактировать · ' + name)
  const synced = () => editor.getByText('Схема и код синхронизированы', { exact: true }).waitFor()
  const name = panel.getByLabel('Имя поля', { exact: true })
  const type = panel.getByLabel('Тип поля', { exact: true })
  const reducer = panel.getByLabel('Редьюсер', { exact: true })
  const viewer = editor.getByRole('dialog', { name: 'Код проекта' })
  const code = viewer.getByLabel('Редактор кода')
  async function fill(field) {
    await name.fill(field.name)
    await type.selectOption(field.type)
    if (await reducer.inputValue() !== field.reducer) await reducer.selectOption(field.reducer)
  }
  async function remove(key) {
    await click('Удалить · ' + key)
    await click('Удалить поле')
    await synced()
    assert.equal(await row(key).count(), 0)
  }

  await page.goto(host.ticket(sessionId).url)
  await page.getByRole('tab', { name: 'LangGraph Builder' }).click()
  await page.getByRole('button', { name: /Конструктор агентов/ }).click()
  await editor.getByText('Схема готова', { exact: true }).waitFor()
  await click('State')
  await click('Добавить поле')
  await name.fill('text')
  await panel.getByRole('alert').waitFor()
  assert.ok(await button('Применить').isDisabled())
  const history = entry('history', 'list[str]', 'add')
  const score = entry('score', 'float')
  await fill(history)
  assert.equal(await panel.locator('.schema-edit pre').textContent(), 'history: Annotated[list[str], add]')
  await shot('state-add')
  await click('Применить')
  await click('Добавить поле')
  await name.fill('history')
  assert.ok(await button('Применить').isDisabled())
  await type.selectOption('bool')
  assert.deepEqual(await reducer.locator('option').allTextContents(), ['Замена'])
  await fill(score)
  await click('Применить')
  await click('Открыть agent/state.py')
  const preview = viewer.locator('.code-surface pre code')
  await preview.waitFor()
  const expected = await preview.textContent()
  assert.match(expected, /history: Annotated\[list\[str\], add\]/)
  assert.match(expected, /score: float/)
  assert.equal(await button('Предпросмотр').getAttribute('aria-pressed'), 'true')
  assert.ok(!existsSync(dir))
  await click('Закрыть код проекта')
  await click('План проекта')
  await click('Создать проект')
  await synced()
  checkFields(history, score)
  assert.equal(state(), expected)
  const graph = read('agent/graph.py')

  await click('State')
  await page.setViewportSize({ width: 390, height: 840 })
  await row('score').click()
  const scores = entry('scores', 'dict[str, int]', 'merge')
  await fill(scores)
  for (const selector of ['#tabs', '#panel', '.schema-edit']) {
    assert.ok(await editor.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1), selector)
  }
  await shot('state-mobile')
  await click('Применить')
  await synced()
  checkFields(history, scores)
  assert.match(state(), /scores: Annotated\[dict\[str, int\], or_\]/)
  await page.setViewportSize(desktop)
  await editor.locator('#undo').click()
  await row('score').waitFor()
  await synced()
  checkFields(history, score)
  await editor.locator('#redo').click()
  await row('scores').waitFor()
  await synced()
  checkFields(history, scores)
  await click('Удалить · scores')
  await click('Отмена')
  await remove('scores')
  checkFields(history)
  assert.doesNotMatch(state(), /scores:/)

  await click('Открыть agent/state.py')
  await click('Редактировать')
  const before = state()
  assert.equal(await code.inputValue(), before)
  await code.fill(before + '    history: int\n')
  await viewer.locator('.flow-map .preview-error').waitFor()
  await code.press('Control+s')
  await viewer.getByRole('alert').waitFor()
  assert.equal(state(), before)
  checkFields(history)

  // Unsupported annotations stay owned by Python. Preserve inline comments
  // on editable fields as well, even across a rename and a reducer change.
  const custom = '    context: dict[str, list[str]]  # Только Python\n'
  const handwritten = before.replace('history: Annotated[list[str], add]', 'items: list[int]  # Баллы') +
    '    accepted: bool\n' + custom
  await code.fill(handwritten)
  await viewer.locator('.flow-map [data-state-field=items]').waitFor()
  await viewer.locator('.flow-map [data-state-field=accepted]').waitFor()
  assert.equal(state(), before)
  checkFields(history)
  await shot('state-code-preview')
  await code.press('Control+s')
  await viewer.getByText('Сохранено на диске', { exact: true }).waitFor()
  await click('Закрыть код проекта')
  await row('items').waitFor()
  await synced()
  assert.equal(state(), handwritten)
  const accepted = entry('accepted', 'bool')
  checkFields(entry('items', 'list[int]'), accepted)
  assert.equal(await row('context').count(), 0)
  await panel.getByText(/context/).waitFor()
  await click('Добавить поле')
  await name.fill('context')
  assert.ok(await button('Применить').isDisabled())
  await click('Отмена')
  await row('items').click()
  const checks = entry('checks', 'list[float]', 'add')
  await fill(checks)
  await click('Применить')
  await synced()
  checkFields(checks, accepted)
  assert.equal(state(), handwritten.replace('items: list[int]', 'checks: Annotated[list[float], add]'))

  const external = state().replace('accepted: bool', 'votes: Annotated[int, add]')
  writeFileSync(join(dir, 'agent/state.py'), external)
  await row('votes').waitFor()
  await synced()
  checkFields(checks, entry('votes', 'int', 'add'))
  assert.equal(state(), external)
  await shot('state-sync')
  await remove('checks')
  await remove('votes')
  checkFields()
  await click('Добавить поле')
  const messages = entry('messages', 'list[AnyMessage]', 'add_messages')
  await fill(messages)
  assert.ok(await reducer.isDisabled())
  await click('Применить')
  await synced()
  checkFields(messages)
  assert.match(state(), /messages: Annotated\[list\[AnyMessage\], add_messages\]/)
  assert.ok(state().includes(custom))
  assert.equal(read('agent/graph.py'), graph)
  assert.deepEqual(errors, [])
  console.log('Flow State passed: field validation, offline preview, reducers, undo, typed Python, external edits and manual annotations.')
} catch (error) {
  if (page) {
    console.error(errors, await page.locator('#syncBar,.code-notice,.preview-error,#panel').allTextContents())
    await shot('state-error')
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, { recursive: true, force: true })
}
