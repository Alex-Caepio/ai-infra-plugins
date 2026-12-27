// Real LangGraph checkpoints in an isolated Lab. Each execution control must
// reach the Python runner. Replaying a recorded frame would not change State.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-debug-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  AI_INFRA_LAB_PYTHON: process.env.AI_INFRA_LAB_PYTHON || join(process.env.HOME, '.local/share/ai-infra-langgraph/venv/bin/python'),
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const sessionId = 'flow-debug'
const host = await startWorkbench({ root, sessionId, command: '/usr/bin/false' })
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
  const results = new Map()
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin, host.origin)
    assert.ok(!url.pathname.endsWith('/flow-live'))
    // The UI closes its reader on the terminal NDJSON line. Capture the
    // original reply before Chromium releases the response buffer.
    if (url.pathname.endsWith('/flow-lab-live')) {
      const response = await route.fetch()
      results.set(route.request().postDataJSON().inputs.action, (await response.text()).trim())
      return route.fulfill({response})
    }
    return route.continue()
  })

  const editor = page.locator('#editor')
  const inspector = editor.locator('.debug-inspector')
  const card = id => editor.locator('.card[data-id="' + id + '"]')
  const click = name => editor.getByRole('button', { name, exact: true }).click()
  const wait = text => editor.getByText(text, { exact: true }).first().waitFor()
  const command = async (label, action) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/flow-lab-live') && r.request().postDataJSON().inputs.action === action),
      click(label),
    ])
    const request = response.request().postDataJSON().inputs
    assert.ok(request.debug)
    const terminal = JSON.parse(results.get(action).split('\n').at(-1))
    assert.equal(terminal.type, 'result', terminal.error)
    await editor.locator('header:not([inert]) + div + main:not([inert])').waitFor()
    return terminal.data
  }
  const paused = async (snapshot, next) => {
    assert.equal(snapshot.status, 'paused')
    assert.deepEqual(snapshot.debug.next, [next])
    await editor.locator('.card.debug-next[data-id="' + next + '"]').waitFor()
    await inspector.waitFor()
  }
  const edit = async (name, value) => {
    await inspector.getByLabel('Поле State').selectOption(name)
    await inspector.getByLabel('Значение State').fill(value)
    const changed = await command('Применить State', 'edit')
    await wait('State обновлён')
    assert.equal(changed.debug.scopes.find(scope => scope.id === '').values[name], value)
    return changed
  }
  const saved = editor.getByLabel('Сохранённые потоки схемы')
  await page.goto(host.ticket(sessionId).url)
  await page.getByRole('tab', { name: 'LangGraph Builder' }).click()
  await page.getByRole('button', { name: /Конструктор агентов/ }).click()
  await wait('Схема готова')

  // Change the question before the first tool call. Reopen the persisted
  // checkpoint and verify that the tool reads the new input exactly once.
  await click('State')
  await click('Добавить поле')
  await editor.getByLabel('Имя поля', { exact: true }).fill('priority')
  await editor.getByLabel('Тип поля', { exact: true }).selectOption('int')
  await click('Применить')
  await click('Отладчик')
  const first = await command('Начать отладку', 'start')
  await paused(first, 'agent')
  assert.deepEqual(first.trace, [])
  await inspector.getByLabel('Поле State').selectOption('priority')
  await inspector.getByLabel('Значение State').fill('false')
  assert.ok(await inspector.getByRole('button', { name: 'Применить State' }).isDisabled())
  await inspector.getByLabel('Значение State').fill('4')
  const initialized = await command('Применить State', 'edit')
  assert.equal(initialized.debug.scopes[0].values.priority, 4)
  const changed = await edit('question', 'Как оформить возврат?')
  assert.notEqual(changed.debug.checkpoint_id, first.debug.checkpoint_id)
  assert.deepEqual(changed.trace, [])
  await click('Другой запуск')
  await saved.selectOption(first.thread_id)
  const restored = await command('Открыть поток', 'status')
  await paused(restored, 'agent')
  assert.equal(restored.debug.checkpoint_id, changed.debug.checkpoint_id)
  assert.equal(restored.question, 'Как оформить возврат?')
  assert.equal(restored.debug.scopes[0].values.priority, 4)
  const answer = await command('Шаг', 'recover')
  await wait('Завершено')
  assert.match(answer.text, /номер заказа/)
  assert.deepEqual(answer.trace.map(step => step.id), ['agent'])
  assert.equal(answer.trace[0].calls.filter(call => call.kind === 'tool').length, 1)
  await click('Запустить в Lab')
  await wait('Начать в Python')
  assert.equal(await saved.count(), 0)

  // A persistent breakpoint must stop before the condition on every pass.
  // Replacing its input should choose the exit one pass earlier than normal.
  await click('Блоки')
  await click('Пример цикла')
  await click('Отладчик')
  await wait('Начать отладку')
  const breakpoint = card('check').locator('.breakpoint')
  await breakpoint.click()
  assert.equal(await breakpoint.getAttribute('aria-pressed'), 'true')
  const start = await command('Начать отладку', 'start')
  await paused(start, 'agent')
  const step = await command('Шаг', 'recover')
  await paused(step, 'mark')
  assert.deepEqual(step.trace.map(item => item.id), ['agent'])
  const hit = await command('Продолжить', 'recover')
  await paused(hit, 'check')
  assert.equal(hit.debug.reason, 'breakpoint')
  assert.deepEqual(hit.trace.map(item => item.id), ['agent', 'mark'])
  await shot('debug-breakpoint')
  const repeated = await command('Продолжить', 'recover')
  await paused(repeated, 'check')
  assert.equal(repeated.debug.reason, 'breakpoint')
  assert.deepEqual(repeated.trace.map(item => item.id), ['agent', 'mark', 'check', 'mark'])
  await card('mark').getByText('Итерация 2').waitFor()
  const replacement = 'Готово ✓ ✓ ✓'
  const updated = await edit('text', replacement)
  await paused(updated, 'check')
  assert.deepEqual(updated.trace, repeated.trace)
  await shot('debug-state')
  await page.setViewportSize({ width: 390, height: 980 })
  assert.ok(await editor.evaluate(el => el.scrollWidth - el.clientWidth <= 1))
  await shot('debug-mobile')
  await page.setViewportSize({ width: 1440, height: 980 })
  await breakpoint.click()
  assert.equal(await breakpoint.getAttribute('aria-pressed'), 'false')
  const done = await command('Шаг', 'recover')
  await wait('Завершено')
  assert.equal(done.text, replacement)
  assert.deepEqual(done.trace.filter(item => item.id === 'check').map(item => item.out), ['no', 'yes'])
  assert.equal(await editor.locator('.card.debug-next').count(), 0)

  // A single marked branch suspends the whole superstep. An edit targeted
  // at one branch must not propagate into the input of its sibling.
  await click('Блоки')
  await click('Пример ветвления')
  await click('Отладчик')
  await editor.getByLabel('Точка останова на блоке').selectOption('agent_b')
  const fork = await command('Начать отладку', 'start')
  await paused(fork, 'fork')
  const both = await command('Продолжить', 'recover')
  assert.deepEqual(both.debug.next.toSorted(), ['agent_a', 'agent_b'])
  assert.equal(await editor.locator('.card.debug-next').count(), 2)
  const lane = inspector.getByLabel('Ветка State')
  assert.equal(await lane.inputValue(), 'agent_b')
  await inspector.getByLabel('Поле State').selectOption('text')
  const value = inspector.getByLabel('Значение State')
  await value.fill('Только для оператора')
  assert.ok(await editor.getByRole('button', {name:'Шаг',exact:true}).isDisabled())
  await command('Применить State', 'edit')
  await wait('State обновлён')
  await lane.selectOption('agent_a')
  assert.match(await value.inputValue(), /Краткий ответ/)
  await card('agent_b').click()
  assert.equal(await lane.inputValue(), 'agent_b')
  assert.equal(await value.inputValue(), 'Только для оператора')
  await shot('debug-branches')
  const joined = await command('Шаг', 'recover')
  await paused(joined, 'join')
  const finished = await command('Шаг', 'recover')
  const branches = finished.debug.scopes[0].values.branches
  assert.doesNotMatch(branches.a, /Только для оператора/)
  assert.match(branches.b, /Только для оператора/)
  assert.deepEqual(errors, [])
  console.log('Flow debugger passed: checkpoint restore, live stepping, repeated breakpoints, State edits, routing and isolated Lab history.')
} catch (error) {
  if (page) {
    console.error(errors, (await page.locator('#panel').allTextContents()).map(s => s.slice(0, 900)))
    await shot('debug-error')
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, {recursive:true, force:true})
}
