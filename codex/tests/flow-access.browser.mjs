// The temporary project uses the offline Lab model. Exercise the installed
// workbench via LAB_WORKBENCH or use the editor from the checkout.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { startWorkbench } = await import(process.env.LAB_WORKBENCH || '../server.mjs')
const { chromium } = createRequire(import.meta.url)('playwright')
const temp = mkdtempSync(join(tmpdir(), 'flow-access-'))
const root = join(temp, 'project')
mkdirSync(root)
execFileSync('git', ['init', '-q', root])
Object.assign(process.env, {
  AI_INFRA_LAB_PYTHON: process.env.AI_INFRA_LAB_PYTHON || join(process.env.HOME, '.local/share/ai-infra-langgraph/venv/bin/python'),
  GRAPH_MAP_CODEX_STATE: join(temp, 'sessions'), GRAPH_MAP_STATE: join(temp, 'graph'),
  XDG_STATE_HOME: join(temp, 'state'), XDG_CONFIG_HOME: join(temp, 'config'), HOME: temp,
})
const sessionId = 'flow-access'
const host = await startWorkbench({ root, sessionId, command: '/usr/bin/false' })
const read = file => readFileSync(join(root, 'agents/support-bot', file), 'utf8')
function checkAccess(...writes) {
  for (const file of ['source.flow.json', 'agent.json']) {
    assert.deepEqual(JSON.parse(read(file)).state_access, { agent: { reads: ['question'], writes } }, file)
  }
}
const desktop = { width: 1440, height: 980 }
const errors = []
let browser, page
const shot = async name => {
  if (process.env.LAB_SHOTS) await page.screenshot({ path: join(process.env.LAB_SHOTS, name + '.png') })
}
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true })
  page = await browser.newPage({ viewport: desktop })
  page.setDefaultTimeout(20000)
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
  const field = name => panel.getByLabel(name, { exact: true })
  const synced = () => editor.getByText('Схема и код синхронизированы', { exact: true }).waitFor()
  const badge = button('Поля State · Ассистент')
  await page.goto(host.ticket(sessionId).url)
  await page.getByRole('tab', { name: 'LangGraph Builder' }).click()
  await page.getByRole('button', { name: /Конструктор агентов/ }).click()
  await editor.getByText('Схема готова', { exact: true }).waitFor()
  await click('State')
  for (const [name, type] of [['history', 'list[str]'], ['score', 'int']]) {
    await click('Добавить поле')
    await field('Имя поля').fill(name)
    await field('Тип поля').selectOption(type)
    await field('Редьюсер').selectOption('add')
    await click('Применить')
  }
  await editor.locator('.card[data-id=agent]').click()
  await click('Поля State')
  await field('Читать · question').check()
  await field('Записывать · history').check()
  assert.equal(await field('Записывать · text').count(), 0)
  await shot('access-editor')
  await click('Применить')
  assert.match(await badge.getAttribute('title'), /Пишет · history/)
  await click('План проекта')
  await click('Создать проект')
  await synced()
  checkAccess('history')
  const graph = read('agent/graph.py')
  assert.ok(graph.includes('STATE_ACCESS = {\n    "agent": {"reads": ["question"], "writes": ["history"]},\n}'))

  await badge.click()
  assert.ok(await field('Читать · question').isChecked())
  assert.ok(await field('Записывать · history').isChecked())
  assert.ok(!await field('Записывать · score').isChecked())
  await page.setViewportSize({ width: 390, height: 840 })
  for (const selector of ['#panel', '.state-access-editor', '.access-table']) {
    assert.ok(await editor.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1), selector)
  }
  await shot('access-mobile')
  await page.setViewportSize(desktop)
  await click('Открыть agent/graph.py')
  await click('Редактировать')
  const viewer = editor.getByRole('dialog', { name: 'Код проекта' })
  const code = viewer.getByLabel('Редактор кода')
  assert.equal(await code.inputValue(), graph)
  const revised = graph.replace('["history"]},', '["history", "score"]},  # Store one count per answer')
  await code.fill(revised)
  await code.press('Control+s')
  await viewer.getByText('Сохранено на диске', { exact: true }).waitFor()
  await click('Закрыть код проекта')
  await synced()
  assert.equal(read('agent/graph.py'), revised)
  checkAccess('history', 'score')
  assert.ok(await field('Записывать · score').isChecked())

  await click('Схема State')
  await click('Редактировать · score')
  await field('Имя поля').fill('count')
  await click('Применить')
  await synced()
  checkAccess('history', 'count')
  assert.equal(read('agent/graph.py'), revised.replace('"score"', '"count"'))
  assert.match(read('agent/state.py'), /count: Annotated\[int, add\]/)
  await click('Удалить · history')
  await panel.getByText(/Перед удалением снимите отметки/).waitFor()
  assert.equal(await button('Удалить поле').count(), 0)
  await panel.getByRole('button', { name: 'Ассистент', exact: true }).click()
  assert.ok(await field('Записывать · count').isChecked())
  checkAccess('history', 'count')

  await click('Запустить в Lab')
  assert.equal(await field('Источник запуска').inputValue(), 'disk')
  await panel.getByRole('checkbox', { name: 'Доверяю этой версии кода' }).check()
  await field('Вопрос').fill('ping')
  // Capture actual transient DOM updates even if Python finishes both events
  // in one browser tick. The completed stepper is checked independently.
  const live = await panel.evaluateHandle(el => {
    const events = []
    new MutationObserver(records => {
      for (const { target, addedNodes } of records) {
        if (!target.matches('.state-monitor')) continue
        for (const step of addedNodes) if (step.dataset.nodeId === 'agent') {
          events.push({
            question: step.querySelector('[data-read="question"] code')?.textContent,
            count: step.querySelector('[data-write="count"] .changed code')?.textContent ?? null,
          })
        }
      }
    }).observe(el, { subtree: true, childList: true })
    return events
  })
  await click('Начать в Python')
  await editor.getByText('Завершено', { exact: true }).first().waitFor()
  await panel.locator('.run-status').getByText('Завершено').waitFor()
  assert.equal(await panel.locator('.state .result').textContent(),'Демонстрационный ответ на «ping»')
  const runSettings = panel.getByText('Параметры запуска', { exact:true })
  await runSettings.waitFor()
  assert.ok(await field('Источник запуска').isHidden())
  await runSettings.click()
  assert.ok(await panel.getByRole('checkbox', { name:'Доверяю этой версии кода' }).isChecked())
  await runSettings.click()
  assert.deepEqual(await live.jsonValue(), [{ question: 'ping', count: null }, { question: 'ping', count: '1' }])
  const delta = panel.locator('.state-delta[data-node-id="agent"]')
  const after = key => delta.locator('[data-write="' + key + '"] .delta-line.changed code').textContent()
  assert.equal(await delta.locator('[data-read="question"] code').textContent(), 'ping')
  assert.deepEqual(JSON.parse(await after('history')), ['Демонстрационный ответ на «ping»'])
  assert.equal(await after('text'), 'Демонстрационный ответ на «ping»')
  assert.equal(await after('count'), '1')
  assert.match(await badge.getAttribute('title'), /Записано · .*history/)
  await delta.scrollIntoViewIfNeeded()
  await shot('access-result')
  await click('State')
  await click('Пример State')
  assert.ok(await field('Читать · text').isChecked())
  assert.ok(await field('Записывать · passes').isChecked())
  await click('Запустить в Lab')
  await field('Вопрос').fill('ping')
  await click('Начать в Python')
  await editor.getByText('Завершено', { exact: true }).first().waitFor()
  await panel.locator('[data-node-id="check"][data-iteration="3"] [data-write="done"]').waitFor()
  assert.equal(await panel.locator('[data-read="passes"] code').textContent(), '3')
  assert.equal(await panel.locator('[data-write="done"] .changed code').textContent(), 'true')
  await click('Предыдущий шаг')
  await click('Предыдущий шаг')
  const mark = panel.locator('[data-node-id="mark"][data-iteration="3"]')
  await panel.locator('.step-caption').getByText('Итерация 3 из 3').waitFor()
  assert.match(await mark.locator('h3').innerText(),/Что изменилось в State/)
  assert.deepEqual(await mark.locator('[data-write="passes"] code').allTextContents(), ['2','3'])
  assert.equal(JSON.parse(await mark.locator('[data-write="history"] .changed code').textContent()).length, 3)
  await mark.scrollIntoViewIfNeeded()
  await shot('access-loop')
  // The trace, not the current selection, owns the replay cursor.
  const runs = []
  page.on('request', request => { if (/\/flow-(lab-)?live$/.test(request.url())) runs.push(request.url()) })
  const range = editor.getByRole('slider', { name: 'Шаг выполнения' })
  const position = await range.inputValue()
  await click('Закрыть панель')
  await editor.locator('.card[data-id=mark][data-replay=current]').waitFor()
  await editor.locator('.card[data-id=check]').press('Enter')
  await click('Закрыть панель')
  await editor.locator('g.feedback .wire').press('Enter')
  await click('Закрыть панель')
  assert.equal(await range.inputValue(), position)
  await click('Шаг назад')
  await editor.locator('g.feedback[data-replay=current]').waitFor()
  await editor.locator('.card[data-id=check][data-replay=current]').waitFor()
  await click('Шаг вперёд')
  assert.equal(await range.inputValue(), position)
  await click('Показать State выбранного шага')
  assert.deepEqual(await mark.locator('[data-write="passes"] code').allTextContents(), ['2','3'])
  await click('В начало')
  assert.equal(await range.inputValue(), '0')
  assert.equal(await editor.locator('.card.visited').count(), 1)
  assert.equal(await editor.locator('g.visited').count(), 1)
  assert.equal(await editor.locator('.state-delta').count(), 0)
  await click('Закрыть панель')
  await page.setViewportSize({ width: 390, height: 840 })
  await range.press('ArrowRight')
  assert.equal(await range.inputValue(), '1')
  await shot('access-replay-mobile')
  assert.ok(await editor.locator('#playback').evaluate(bar =>
    bar.scrollWidth <= bar.clientWidth + 1 &&
    bar.getBoundingClientRect().left >= bar.parentElement.querySelector('#zoom').getBoundingClientRect().right))
  await click('Воспроизвести')
  await click('Пауза')
  await range.press('End')
  assert.equal(await range.inputValue(), await range.getAttribute('max'))
  await click('Показать State выбранного шага')
  await click('Шаг назад')
  await click('Шаг назад')
  assert.deepEqual(await mark.locator('[data-write="passes"] code').allTextContents(), ['2','3'])
  const visibleResult=()=>panel.locator('.step .state .result').evaluate(el=>{
    const result=el.getBoundingClientRect()
    const inspector=el.closest('#inspector')
    return result.top>=inspector.querySelector('#tabs').getBoundingClientRect().bottom &&
      result.bottom<=inspector.getBoundingClientRect().bottom &&
      result.bottom<=inspector.querySelector('[aria-label="Шаг графа"]').getBoundingClientRect().top
  })
  assert.ok(await visibleResult())
  await shot('access-replay-mobile-state')
  assert.deepEqual(runs, [])
  // The repeated mark node did not diverge on its first visit. Its badge
  // opens the first differing pass rather than the first trace occurrence.
  await page.setViewportSize(desktop)
  const graphStep=field('Шаг графа')
  const markSteps=(await graphStep.locator('option').allTextContents()).flatMap((t,i)=>t.includes('Добавить ✓')?[i]:[])
  assert.equal(markSteps.length,3)
  await graphStep.selectOption(String(markSteps[0]))
  await click('Ветка отсюда')
  await field('Поле State').selectOption('text')
  await field('Значение State').fill('другая версия')
  await click('Продолжить в новой ветке')
  const loopCard=editor.locator('.card[data-id=mark]')
  await loopCard.locator('.delta').click()
  for (const name of ['Шаг оригинала','Шаг ветки']) {
    assert.equal(await field(name).inputValue(),String(markSteps[1]))
  }
  await shot('branch-cycle')
  await loopCard.press('Enter')
  assert.equal(await field('Шаг ветки').inputValue(),String(markSteps[2]))
  await click('К выбору')
  await click('Закрыть панель')
  // Branch from the real checkpoint before a condition. Change its input
  // and ensure only the post-checkpoint path is executed again.
  await page.setViewportSize(desktop)
  const project = {
    flow_version: 1, name: 'branch-test',
    nodes: [
      {id:'start',kind:'start',label:'Начало',config:{}},
      {id:'seed',kind:'agent',label:'Черновик',config:{instructions:'Дай короткий ответ.',max_rounds:1}},
      {id:'model',kind:'model',label:'Модель',config:{provider:'fake',model:'fake'}},
      {id:'match',kind:'condition',label:'Доставка?',config:{field:'text',operator:'equals',value:'доставка'}},
      {id:'send',kind:'prompt',label:'Доставка',config:{template:'Курьер · {text}'}},
      {id:'pickup',kind:'prompt',label:'Самовывоз',config:{template:'Магазин · {text}'}},
      {id:'end',kind:'end',label:'Ответ',config:{}},
    ],
    edges: [['start','seed'],['seed','match'],['match','send','yes'],['match','pickup','no'],['send','end'],['pickup','end']]
      .map(([from,to,out='next'])=>({from,to,out,in:'flow'})).concat({from:'model',out:'model',to:'seed',in:'model'}),
    layout: {start:{x:0,y:95},seed:{x:250,y:95},model:{x:190,y:300},match:{x:540,y:80},send:{x:850,y:0},pickup:{x:850,y:190},end:{x:1160,y:95}},
  }
  const loadDiagram = async () => {
    await editor.locator('#file').setInputFiles({name:'route.flow.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(project))})
    await editor.locator('.card[data-id=pickup]').waitFor()
    await click('Запустить в Lab')
    await field('ID потока Lab').waitFor()
  }
  await loadDiagram()
  await field('ID потока Lab').fill('original')
  await field('Вопрос').fill('самовывоз')
  await click('Начать в Python')
  await editor.getByText('Завершено',{exact:true}).first().waitFor()
  await click('В начало')
  await click('Шаг вперёд')
  await click('Шаг вперёд')
  const liveAction = action => page.waitForRequest(r=>r.url().endsWith('/flow-lab-live') && r.postDataJSON().inputs.action===action)
  const reading = liveAction('branch-state')
  await click('Ветка отсюда')
  assert.equal((await reading).postDataJSON().inputs.step,1)
  await field('Поле State').selectOption('text')
  const initialText = await field('Значение State').inputValue()
  assert.match(initialText,/самовывоз/)
  assert.ok(await button('Продолжить в новой ветке').isDisabled())
  await field('Значение State').fill('доставка')
  await field('Поле State').selectOption('question')
  await field('Значение State').fill('курьер')
  await field('Поле State').selectOption('text')
  assert.equal(await field('Значение State').inputValue(),'доставка')
  assert.equal(await panel.locator('.debug-before').textContent(),'Было · '+initialText)
  await panel.getByRole('heading',{name:'Ветка после «Черновик»'}).waitFor()
  await panel.getByText('Шаг 2 из 5 · Черновик').waitFor()
  await panel.getByText('Изменены · text, question').waitFor()
  await shot('branch-checkpoint')
  const sending = liveAction('branch')
  await click('Продолжить в новой ветке')
  const submitted = (await sending).postDataJSON().inputs
  assert.deepEqual(submitted.patch,{text:'доставка',question:'курьер'})
  assert.equal(submitted.step,1)
  assert.equal(submitted.parent_id,'original')
  assert.ok(submitted.checkpoint_id)
  assert.notEqual(submitted.thread_id,submitted.parent_id)
  assert.equal(submitted.confirmed,undefined)
  const compare = panel.locator('.branch-compare')
  await compare.waitFor()
  await editor.locator('.card[data-id=seed][data-compare=common]').waitFor()
  await editor.locator('.card[data-id=pickup][data-compare=original]').waitFor()
  await editor.locator('.card[data-id=send][data-compare=branch]').waitFor()
  for (const [from,to,category] of [['seed','match','common'],['match','pickup','original'],['match','send','branch']]) {
    await editor.locator('g[data-from='+from+'][data-to='+to+'][data-compare='+category+']').waitFor()
  }
  const diff = compare.locator('[data-field=text] code')
  assert.deepEqual(await diff.allTextContents(),['Магазин · '+initialText,'Курьер · доставка'])
  const card = id => editor.locator('.card[data-id='+id+']')
  await card('send').getByText('Ветка',{exact:true}).waitFor()
  await card('pickup').getByText('Оригинал',{exact:true}).waitFor()
  await card('seed').getByText('Правка',{exact:true}).waitFor()
  await card('end').getByText('Δ State').waitFor()
  assert.equal(await card('seed').locator('.delta').count(),0)
  const edge=(from,to)=>editor.locator('g[data-from='+from+'][data-to='+to+'] .wire')
  for (const to of ['send','pickup']) {
    assert.equal(await edge('match',to).evaluate(el=>el.nextElementSibling.getAttribute('stroke-dasharray')),'6 5')
    assert.equal(await edge(to,'end').evaluate(el=>el.nextElementSibling.hasAttribute('stroke-dasharray')),false)
  }
  await shot('branch-diff')
  const a=field('Шаг оригинала'),b=field('Шаг ветки')
  const pair=()=>Promise.all([a.inputValue(),b.inputValue()])
  const beforeCompare = runs.length
  assert.deepEqual(await pair(),['5','5'])
  const route=compare.locator('.branch-route')
  assert.match(await route.innerText(),/Правка · text, question\s+Доставка\? · Самовывоз → Доставка/)
  await click('text')
  await route.press('Enter')
  assert.deepEqual(await pair(),['3','3'])
  assert.deepEqual(await diff.allTextContents(),[initialText,'доставка'])
  await click('К выбору')
  assert.deepEqual(await pair(),['5','5'])
  assert.equal(await button('text').getAttribute('aria-pressed'),'true')
  await a.selectOption('4')
  await b.selectOption('4')
  await card('seed').click()
  assert.deepEqual(await pair(),['2','2'])
  await compare.getByText('Узел · Черновик').waitFor()
  await click('К выбору')
  assert.deepEqual(await pair(),['4','4'])
  await card('match').press('Enter')
  assert.deepEqual(await pair(),['3','3'])
  assert.deepEqual(await diff.allTextContents(),[initialText,'доставка'])
  await edge('match','send').press('Enter')
  assert.deepEqual(await pair(),['4','3'])
  await compare.getByText('Связь · Доставка? → Доставка').waitFor()
  await click('К выбору')
  assert.deepEqual(await pair(),['4','4'])
  assert.equal(runs.length,beforeCompare)
  await click('К точке ветвления')
  await compare.getByText('Изменено вручную · text, question').waitFor()
  await click('question')
  assert.deepEqual(await diff.allTextContents(),[initialText,'доставка'])
  assert.deepEqual(await pair(),['2','2'])
  await shot('branch-point')
  await click('К итогам')
  assert.deepEqual(await pair(),['5','5'])
  assert.equal(await button('text').getAttribute('aria-pressed'),'true')
  const requests = runs.length
  await click('К исходной истории')
  assert.equal(await range.inputValue(),'2')
  await click('В конец')
  await editor.locator('.card[data-id=pickup].visited').waitFor()
  assert.equal(await editor.locator('.card[data-id=send].visited').count(),0)
  await click('Сравнить ветки')
  await click('К новой ветке')
  await editor.locator('.card[data-id=send].visited').waitFor()
  assert.equal(runs.length,requests)
  await page.reload()
  await page.getByRole('tab', {name:'LangGraph Builder'}).click()
  await page.getByRole('button', {name:/Конструктор агентов/}).click()
  await editor.getByText('Схема готова',{exact:true}).waitFor()
  await loadDiagram()
  await field('Сохранённые потоки схемы').selectOption(submitted.thread_id)
  await click('Открыть поток')
  await click('Сравнить ветки')
  await compare.waitFor()
  assert.deepEqual(await diff.allTextContents(),['Магазин · '+initialText,'Курьер · доставка'])
  await click('К точке ветвления')
  await compare.getByText(/^Изменено вручную · /).waitFor()
  assert.deepEqual(await diff.allTextContents(),[initialText,'доставка'])
  await click('К итогам')
  await page.setViewportSize({width:765,height:1000})
  assert.ok(await compare.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await page.setViewportSize({width:390,height:840})
  assert.ok(await compare.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await click('text')
  assert.equal(await compare.locator('.branch-diff').first().getAttribute('data-field'),'text')
  assert.ok(await compare.locator('.branch-focus').evaluate(el=>
    el.getBoundingClientRect().bottom<=el.closest('#inspector').getBoundingClientRect().bottom))
  await shot('branch-diff-mobile')
  await click('Развернуть сравнение')
  assert.ok(await editor.locator('#inspector').evaluate(el=>el.clientHeight>400))
  await click('Свернуть сравнение')
  // Same route, different output. Only confirmed node writes and terminal
  // outcomes get a delta, never a downstream read of an unchanged field.
  await page.setViewportSize(desktop)
  await click('К исходной истории')
  await click('В начало')
  await click('Ветка отсюда')
  await field('Поле State').selectOption('question')
  await field('Значение State').fill('другая заявка')
  await click('Продолжить в новой ветке')
  await compare.waitFor()
  await card('seed').getByText('Δ State').waitFor()
  assert.equal(await card('match').locator('.delta').count(),0)
  assert.equal(await card('pickup').getAttribute('data-compare'),'common')
  await card('pickup').getByText('Δ State').waitFor()
  assert.match(await route.innerText(),/Маршрут совпадает/)
  await shot('branch-identical-path')
  // The rejection identifies the decision and leaves the result above
  // the playback controls even when the inspector is a mobile bottom sheet.
  const approval=structuredClone(project)
  approval.name='decision-test'
  approval.nodes=approval.nodes.filter(n=>['start','seed','model','end'].includes(n.id))
  approval.nodes.push({id:'approval',kind:'approval',label:'Согласование',config:{prompt:'Одобрить ответ?'}})
  approval.edges=approval.edges.filter(e=>e.to==='seed')
  approval.edges.push({from:'seed',out:'next',to:'approval',in:'flow'},
    ...['approve','reject'].map(out=>({from:'approval',out,to:'end',in:'flow'})))
  approval.layout={start:{x:0,y:95},seed:{x:250,y:95},model:{x:190,y:300},approval:{x:540,y:80},end:{x:850,y:95}}
  await editor.locator('#file').setInputFiles({name:'approval.flow.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(approval))})
  await card('approval').waitFor()
  await page.setViewportSize({width:390,height:840})
  await click('Запустить в Lab')
  await field('Вопрос').fill('ping')
  await click('Начать в Python')
  await click('Отклонить')
  await panel.locator('.run-status').getByText('Отклонено').waitFor()
  assert.equal(await panel.locator('.run-decision').innerText(),'Согласование · «Одобрить ответ?»')
  assert.ok(await visibleResult())
  await shot('access-decision-mobile')
  assert.deepEqual(errors, [])
  console.log('Flow access passed: node selection, Python round trip, rename, delete guard, live State and local replay on desktop and mobile.')
} catch (error) {
  if (page) {
    console.error(errors, await page.locator('#syncBar,.code-notice,.preview-error,#panel').allTextContents())
    await shot('access-error')
  }
  throw error
} finally {
  await browser?.close()
  await host.close()
  rmSync(temp, { recursive: true, force: true })
}
