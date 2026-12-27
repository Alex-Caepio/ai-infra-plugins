// Run with Playwright, Chromium and AI_INFRA_LAB_PYTHON pointing at the
// template's venv. No provider requests or user profile are needed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')

const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'langgraph-browser-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const host = await startWorkbench({ root, sessionId: 'lab', command: '/usr/bin/false' })
let browser
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true })
  const page = await browser.newPage({ viewport: { width: 1370, height: 900 } })
  page.setDefaultTimeout(9000)
  const errors = [], sent = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/mentor')) sent.push(route.request().postDataJSON().inputs)
    return url.origin === host.origin ? route.continue() : route.abort()
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const click = name => button(name).click()
  const wait = text => page.getByText(text, { exact: true }).first().waitFor()
  const choose = (label, key) => page.getByRole('combobox', { name: label, exact: true }).selectOption(String(key))
  const open = async () => {
    await page.goto(host.ticket('lab').url)
    await page.getByRole('tab', { name: 'LangGraph Builder' }).click()
    await page.getByRole('button', { name: /LangGraph Lab/ }).click()
    await button('Шаг →').waitFor()
  }
  const screen = async name => {
    if (process.env.LAB_SHOTS) await page.screenshot({ path: join(process.env.LAB_SHOTS, name + '.png') })
  }
  await open()
  await click('Шаг →')
  await wait('model → tools')
  await screen('lab')
  const outgoing = page.locator('[data-edge="model->tools"]')
  await outgoing.press('Enter')
  assert.equal(await outgoing.getAttribute('aria-pressed'), 'true')
  await wait('State.status = tools')
  assert.match(await page.locator('.source .highlight').first().textContent(), /add_conditional_edges\("model"/)
  await page.locator('[data-edge="tools->model"]').press('Space')
  assert.equal(await outgoing.getAttribute('aria-pressed'), 'false')
  assert.match(await page.locator('.source .highlight').textContent(), /add_edge\("tools", "model"\)/)
  await page.keyboard.press('Escape')
  await wait('model → tools')
  await page.locator('[data-node="tools"]').press('Enter')
  await page.getByText(/def lookup/).first().waitFor()
  await click('ИИ-наставник')
  await page.getByRole('textbox', { name: 'Ваш вопрос' }).fill('Почему этот путь?')
  assert.equal(sent.length, 0)
  await click('Спросить наставника')
  await page.getByText(/Проверьте общий ключ DeepSeek/).waitFor()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].nodes, ['model'])
  assert.ok(!JSON.stringify(sent[0]).includes('hours'))
  const answers = [1, 2, 0, 1, 2, 0, 1, 2]
  for (const [i, correct] of answers.entries()) {
    if (i) await click('Следующий урок →')
    await page.locator('select[aria-label="Урок"] option:checked[value="' + i + '"]').waitFor({ state: 'attached' })
    await click('До паузы или конца')
    if (i === 3) {
      await click('0 · START')
      await click('Создать ветку с returns')
      await click('До паузы или конца')
      await choose('Ветки', 'normal')
      await choose('Ветки', 'fork')
    }
    if (i === 4) {
      await screen('lab-team')
      await page.locator('[data-edge="facts->judge"]').click()
      assert.match(await page.locator('.source .highlight').textContent(), /list\(ROLES\)/)
      await page.locator('[data-edge="judge->approval"]').click()
      await wait('State.status = ready')
      await click('Отклонить')
    }
    if (i === 5) {
      await click('Одобрить')
      await click('Шаг →')
    }
    if (i === 7) {
      await click('Восстановить шаг')
      await click('До паузы или конца')
    }
    await click('Проверить себя →')
    if (i === 0) {
      await page.getByRole('radio').first().check()
      await click('Проверить')
      await page.getByText(/Попробуйте ещё раз/).waitFor()
    }
    await page.getByRole('radio').nth(correct).check()
    await click('Проверить')
    await page.getByText(/^Верно!/).waitFor()
  }
  await wait('Все восемь уроков пройдены.')
  await choose('Урок', 0)
  await click('Шаг →')
  await page.setViewportSize({ width: 390, height: 820 })
  await screen('lab-narrow')
  const overflow = await page.locator('#module').evaluate(el => el.scrollWidth - el.clientWidth)
  assert.ok(overflow <= 1, String(overflow))
  await page.setViewportSize({ width: 1370, height: 900 })
  if (process.env.AI_INFRA_LAB_PYTHON) {
    await click('Сначала')
    await page.getByText('Запуск в Python и сохранённые потоки').click()
    await page.getByLabel('ID потока', { exact: true }).fill('real-run')
    await click('Начать в Python')
    await wait('Python · real-run')
    await click('Шаг →')
    await button('1 · model').waitFor()
    await open()
    await page.getByText('Учебный режим · 8 из 8', { exact: true }).waitFor()
    await page.getByText('Запуск в Python и сохранённые потоки').click()
    await click('Открыть поток')
    await button('1 · model').waitFor()
    await click('До паузы или конца')
    await wait('Завершено')
    await click('0 · START')
    await page.getByLabel('Новое значение').fill('returns')
    await click('Создать ветку')
    await button('1 · update_state').waitFor()
    await click('До паузы или конца')
    await wait('Завершено')
    await page.locator('td').filter({ hasText: /order number/ }).first().waitFor()
  }
  assert.deepEqual(errors, [])
  console.log('Lab passed: all eight lessons, mentor boundary, narrow view' + (process.env.AI_INFRA_LAB_PYTHON ? ', live resume and fork' : ''))
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, { recursive: true, force: true })
}
