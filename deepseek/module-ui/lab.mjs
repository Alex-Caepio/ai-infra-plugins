import { labDiagram } from './diagram.mjs'
import { lessons, explainStep } from './lessons.mjs'
import { labStyle } from './lab-style.mjs'
import { mountFlow } from './flow.mjs'
import { mountApplication } from './application.mjs'

// Shared by the Codex module and the Harness conversation view. The shadow
// tree keeps host styles out and external text is always rendered as text.
export function mountLab(container, { cwd, sessionId, signal }) {
  const shadow = container.shadowRoot ?? container.attachShadow({ mode: 'open' })
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(labStyle)
  shadow.adoptedStyleSheets = [sheet]
  const course = lessons()
  const labels = { ready: 'Можно продолжить', failed: 'Сбой', waiting: 'Нужно решение', finished: 'Завершено' }
  const scenarios = { normal: 'Обычный запуск', short: 'Один раунд', transient: 'Ошибка связи', timeout: 'Тайм-аут', failure: 'Сбой до восстановления' }
  const parts = { state: 'State', code: 'Python', practice: 'Практика', mentor: 'ИИ-наставник' }
  const sources = { START: 'graph', model: 'nodes', tools: 'tools', draft: 'nodes', facts: 'reviewers', policy: 'reviewers', judge: 'nodes', approval: 'nodes', deliver: 'nodes', END: 'graph', update_state: 'runner' }
  const descriptions = {
    START: 'Точка входа, задаваемая через add_edge(START, …).',
    model: 'Возвращает сообщения, число раундов и status для выбора маршрута.',
    tools: 'ToolNode выполняет запросы модели к локальному справочнику.',
    draft: 'Готовит текст с учётом feedback и увеличивает revision.',
    facts: 'Проверяет факты. Подграф получает Draft, возвращает Feedback.',
    policy: 'Проверяет правила. Поле note остаётся внутри подграфа.',
    judge: 'Собирает отзывы текущей редакции после завершения обоих подграфов.',
    approval: 'Приостанавливается через interrupt и ждёт approve или reject.',
    deliver: 'Принимает только одобренный текст. В Lab доставка имитируется.',
    END: 'Выход из графа. Выполнять больше нечего.',
  }
  const completed = new Set()
  let index = 0
  let catalog, template, scenario, record, trace, position, selected, source, tab
  let provider = 'deepseek', agentName = 'support-reply', busy = false, branched = false
  let draftQuestion = '', feedback = '', answer, mentorReply = '', settingsOpen = false

  function el(tag, text, cls) {
    const node = document.createElement(tag)
    if (text != null) node.textContent = text
    if (cls) node.className = cls
    return node
  }
  function box(cls, ...children) {
    const item = el('div', null, cls)
    item.append(...children)
    return item
  }
  function button(text, fn, cls) {
    const btn = el('button', text, cls)
    btn.type = 'button'
    btn.onclick = fn
    return btn
  }
  function select(label, options, value, change) {
    const field = el('select')
    field.setAttribute('aria-label', label)
    for (const [key, name] of Object.entries(options)) field.add(new Option(name, key))
    field.value = value
    if (change) field.onchange = () => change(field.value)
    return field
  }
  function input(label, value, size = 512) {
    const field = el('input')
    field.setAttribute('aria-label', label)
    field.maxLength = size
    field.value = value
    field.required = true
    return field
  }
  function field(name, control) {
    const row = el('label', name)
    row.append(control)
    return row
  }
  const tiny = text => el('p', text, 'muted')
  const toggle = button('Уроки', () => showWorkspace('lab'))
  toggle.setAttribute('aria-label','LangGraph Lab · Уроки')
  const progress = el('span', '', 'progress')
  const panel = el('section')
  panel.hidden = true
  panel.lang = 'ru'
  const error = el('p', null, 'error')
  error.setAttribute('role', 'alert')
  const screen = el('div')
  const pending = el('p', null, 'pending')
  pending.setAttribute('role', 'status')
  panel.append(progress, error, pending, screen)
  const editor = el('div')
  const shared = defaultKeySettings()
  const application = el('div')
  const canvas = button('Конструктор', () => showWorkspace('canvas'))
  canvas.setAttribute('aria-label','Конструктор агентов')
  const project = button('Python-проект', () => showWorkspace('project'))
  project.setAttribute('aria-label','Открыть Python-приложение')
  const create = button('+ ', () => app.create(), 'new-project')
  create.setAttribute('aria-label','Новое Python-приложение')
  create.title = 'Новое Python-приложение'
  create.append(el('span', 'Новый '), el('span', 'проект'))
  const navigation = el('slot')
  navigation.name = 'navigation'
  const focus = button('Только схема', () => setDiagramOnly(!container.hasAttribute('data-diagram-only')), 'diagram-only')
  focus.setAttribute('aria-pressed','false')
  const modes = box('workspace-modes', canvas, project, toggle)
  modes.setAttribute('role','group')
  modes.setAttribute('aria-label','Рабочая область LangGraph')
  const bar = box('workspace-bar', navigation, modes, create, focus, shared.node)
  bar.lang = 'ru'
  const demo = el('div')
  const demoTitle = el('strong')
  const demoBar = box('example-bar',button('← В Python-проект',()=>showWorkspace('project')),demoTitle)
  shadow.replaceChildren(bar, application, editor, panel, demoBar, demo)
  let sample
  function openExample(item) {
    if (sample?.id !== item.id && !sample?.flow.busy) {
      sample?.controller.abort()
      const controller = new AbortController()
      const local = mountFlow(demo,{cwd,sessionId,signal:AbortSignal.any([controller.signal,signal]),
        embedded:true,openDefaultKey:shared.open,lesson:item})
      sample = {id:item.id, controller, flow:local}
      demoTitle.textContent = 'Пример · '+item.title
      demoTitle.title = item.demo
    }
    showWorkspace('example')
  }
  const app = mountApplication(application, { cwd, sessionId, signal, openDefaultKey: shared.open, openExample,
    onOpen: () => showWorkspace('project') })
  const flow = mountFlow(editor, { cwd, sessionId, signal, openDefaultKey: shared.open, embedded: true })
  // Keep the mounted editor, including selections and unsaved work, intact.
  function setDiagramOnly(active, focusButton = true) {
    shared.close()
    // Capture scroll positions before a taller canvas can clamp them. On exit,
    // restore them only once both layers have their original dimensions.
    const workspace = editor.hidden ? application : editor
    const change = new CustomEvent('diagramonlychange', { detail: active })
    if (active) workspace.dispatchEvent(change)
    container.toggleAttribute('data-diagram-only', active)
    workspace.toggleAttribute('data-diagram-only', active)
    focus.textContent = active ? 'Выйти из режима схемы' : 'Только схема'
    focus.setAttribute('aria-pressed',String(active))
    if (active) {
      focus.setAttribute('aria-keyshortcuts', 'Escape')
      const shortcut = el('kbd', 'Esc')
      shortcut.setAttribute('aria-hidden', 'true')
      focus.append(shortcut)
    } else focus.removeAttribute('aria-keyshortcuts')
    if (!active) workspace.dispatchEvent(change)
    if (focusButton) focus.focus({ preventScroll: true })
    bar.scrollIntoView({ block: 'nearest' })
  }
  for (const workspace of [editor, application]) {
    workspace.addEventListener('diagramonlyexit', () => {
      if (workspace.hasAttribute('data-diagram-only')) setDiagramOnly(false, false)
    }, { signal })
  }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !container.hasAttribute('data-diagram-only') || event.defaultPrevented) return
    // Let native dialogs and popovers handle their own Escape first.
    if ([document, shadow, editor.shadowRoot, application.shadowRoot].some(root =>
      root.querySelector('dialog[open], :popover-open'))) return
    event.preventDefault()
    event.stopPropagation()
    setDiagramOnly(false)
  }, { capture: true, signal })
  function showWorkspace(name) {
    if (container.hasAttribute('data-diagram-only')) setDiagramOnly(false)
    shared.close()
    app.show(name === 'project')
    panel.hidden = name !== 'lab'
    demoBar.hidden = demo.hidden = name !== 'example'
    editor.hidden = name !== 'canvas' && !(name === 'project' && !app.loaded)
    focus.hidden = name === 'lab' || name === 'example' || (name === 'project' && !app.loaded)
    for (const [mode, control] of Object.entries({ canvas, project, lab:toggle })) {
      control.setAttribute('aria-pressed',String(name === mode))
    }
    if (!panel.hidden && !catalog) load(index)
  }
  showWorkspace('canvas')
  shared.load()
  signal.addEventListener('abort', () => {
    container.removeAttribute('data-diagram-only')
    shadow.replaceChildren()
  }, { once: true })
  function summary() {
    progress.textContent = 'Учебный режим  ·  ' + (catalog ? completed.size + ' из ' + course.length : '8 уроков')
  }
  summary()

  async function request(endpoint, inputs) {
    const url = new URL('ai-infra/modules/langgraph-builder/' + endpoint, document.baseURI)
    const result = await fetch(url, {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', 'x-ai-infra-view': '1' },
      body: JSON.stringify({ cwd, sessionId, inputs }),
    })
    const payload = await result.json()
    if (!result.ok || !payload.data) throw new Error(payload.error || 'Не удалось получить ответ.')
    return payload.data
  }

  // A single, separate form for both hosts. Only the public configuration
  // status survives a submit. No credentials enter the lesson or flow state.
  function defaultKeySettings() {
    const node = box('shared')
    node.id = 'defaultDeepSeek'
    node.lang = 'ru'
    const toggle = button('', () => form.hidden ? open(false) : close(), 'row')
    toggle.id = 'defaultDeepSeekToggle'
    toggle.setAttribute('aria-label', 'Общий ключ DeepSeek')
    toggle.setAttribute('aria-controls', 'defaultDeepSeekForm')
    const badge = el('span', '', 'tag')
    toggle.title = 'Общий ключ DeepSeek'
    const indicator = el('span', '', 'key-indicator')
    indicator.id = 'defaultDeepSeekStatus'
    toggle.setAttribute('aria-describedby', indicator.id)
    toggle.append(el('span', 'Ключ DeepSeek'), indicator)
    const form = el('form')
    form.id = 'defaultDeepSeekForm'
    form.autocomplete = 'off'
    form.noValidate = true
    const key = input('Общий API-ключ DeepSeek', '', 4096)
    key.type = 'password'
    key.name = 'api_key'
    key.autocomplete = 'new-password'
    key.spellcheck = false
    key.placeholder = 'Введите ключ'
    const model = select('Модель по умолчанию', {
      'deepseek-flash': 'deepseek-flash', 'deepseek-v4-pro': 'deepseek-v4-pro',
    }, 'deepseek-flash')
    model.name = 'model_id'
    const save = el('button', 'Сохранить общий ключ', 'primary')
    save.type = 'submit'
    const remove = button('Удалить общий ключ', () => {
      key.value = ''
      confirm.hidden = false
      fields.hidden = true
      message.textContent = ''
      cancel.focus()
    }, 'danger')
    const cancel = button('Отмена', () => {
      confirm.hidden = true
      fields.hidden = false
      remove.focus()
    })
    remove.hidden = true
    const confirm = box('row', el('p', 'Удалить общий ключ для всех проектов? Ключи отдельных агентов сохранятся.'),
      button('Подтвердить удаление', () => update('remove-default-deepseek'), 'danger'), cancel)
    const fields = box('row', field('Общий API-ключ DeepSeek', key), field('Модель по умолчанию', model), save, remove)
    const message = el('p')
    message.setAttribute('role', 'status')
    const retry = button('Повторить проверку', () => update('default-deepseek'))
    retry.hidden = true
    form.append(badge, el('p', 'Ключ хранится локально без шифрования и доступен во всех проектах текущего пользователя ОС.'),
      tiny('Ключ отдельного агента имеет приоритет. Конструктор использует модели, указанные в схеме.'),
      fields, confirm, message, retry)
    node.append(toggle, form)
    let pending = false, returnToEditor = false, savedModel = model.value
    function open(fromEditor = true) {
      if (container.hasAttribute('data-diagram-only')) setDiagramOnly(false)
      returnToEditor = fromEditor
      toggle.setAttribute('aria-expanded', 'true')
      form.hidden = false
      node.scrollIntoView({ block: 'nearest' })
      if (!fields.hidden) key.focus({ preventScroll: true })
    }
    function close() {
      key.value = ''
      model.value = savedModel
      form.hidden = confirm.hidden = true
      fields.hidden = false
      message.textContent = ''
      toggle.setAttribute('aria-expanded', 'false')
      returnToEditor = false
    }
    form.onsubmit = event => {
      event.preventDefault()
      if (confirm.hidden) update('save-default-deepseek')
    }
    async function update(endpoint) {
      const write = endpoint !== 'default-deepseek'
      const saving = endpoint === 'save-default-deepseek'
      if (pending || signal.aborted) return
      if (write && (flow.busy || sample?.flow.busy)) {
        key.value = ''
        message.textContent = 'Дождитесь окончания операции в конструкторе.'
        return
      }
      if (saving && !/^[!-~]{1,4096}$/.test(key.value)) {
        key.value = ''
        message.textContent = 'Введите ключ без пробелов.'
        key.focus()
        return
      }
      // Keep Escape and keyboard navigation available while the form is inert.
      if (form.contains(shadow.activeElement)) toggle.focus({ preventScroll: true })
      pending = form.inert = true
      if (write) demo.inert = editor.inert = true
      badge.textContent = write ? 'Сохраняю…' : 'Проверяю…'
      indicator.textContent = badge.textContent
      message.textContent = ''
      try {
        const requestResult = request(endpoint, saving ? { api_key: key.value, model_id: model.value } : write ? { confirmed: true } : {})
        key.value = ''
        const data = await requestResult
        if (signal.aborted) return
        badge.textContent = data.configured ? 'Подключён · ' + data.model_id : 'Не задан'
        badge.classList.toggle('live', data.configured)
        indicator.textContent = data.configured ? 'Подключён' : 'Не задан'
        indicator.classList.toggle('configured', data.configured)
        toggle.title = 'Общий ключ DeepSeek · ' + badge.textContent
        retry.hidden = confirm.hidden = true
        fields.hidden = false
        model.value = savedModel = data.model_id ?? 'deepseek-flash'
        save.textContent = data.configured ? 'Заменить общий ключ' : 'Сохранить общий ключ'
        remove.hidden = !data.configured
        key.placeholder = data.configured ? 'Введите новый ключ' : 'Введите ключ'
        if (write) {
          const back = returnToEditor
          if (back) close()
          else message.textContent = data.configured ? 'Общий ключ сохранён.' : 'Общий ключ удалён.'
          demo.inert = editor.inert = false
          if (!demo.hidden) sample?.flow.refreshKey(back)
          else flow.refreshKey(back)
        }
      } catch {
        if (signal.aborted) return
        // Never echo a submitted value or a raw error from credential handling.
        badge.textContent = 'Проверьте настройку'
        badge.classList.remove('live')
        indicator.classList.remove('configured')
        indicator.textContent = 'Проверить'
        toggle.title = badge.textContent
        message.textContent = write ? 'Не удалось изменить настройку. Проверьте права на запись и повторите проверку.' : 'Не удалось проверить общий ключ. Можно заменить настройку новым ключом.'
        save.textContent = 'Заменить общий ключ'
        fields.hidden = remove.hidden = false
        confirm.hidden = true
        retry.hidden = false
      } finally {
        pending = form.inert = false
        if (write) demo.inert = editor.inert = false
      }
    }
    close()
    signal.addEventListener('abort', close, { once: true })
    node.onkeydown = event => {
      if (event.key === 'Escape' && !form.hidden) {
        close()
        toggle.focus()
      }
    }
    shadow.addEventListener('pointerdown', event => {
      if (!form.hidden && !node.contains(event.target) && !pending) close()
    }, { signal })
    return { node, open, close, load: () => update('default-deepseek') }
  }
  async function perform(task, message = 'Загрузка…') {
    if (busy || signal.aborted) return
    busy = screen.inert = true
    pending.textContent = message
    error.textContent = ''
    try {
      await task()
      if (!signal.aborted) render()
    } catch (reason) {
      if (!signal.aborted) {
        error.textContent = reason.message
        if (!catalog) screen.replaceChildren(button('Повторить', () => load(index)))
      }
    } finally {
      busy = screen.inert = false
      pending.textContent = ''
    }
  }
  function load(i) {
    return perform(async () => {
      const get = name => request('lab', { action: 'lesson', template: name })
      const name = course[i].team ? 'review-team' : 'tool-loop'
      const data = await get(name)
      for (const id of data.completed) completed.add(id)
      if (!catalog) i = Math.max(0, course.findIndex((_, id) => !completed.has(id)))
      const target = course[i].team ? 'review-team' : 'tool-loop'
      catalog = name === target ? data : await get(target)
      template = target
      index = i
      summary()
      answer = undefined
      feedback = draftQuestion = ''
      settingsOpen = false
      startDemo(course[i].scenario ?? 'normal')
    })
  }
  function focusStep(i) {
    position = i
    selected = null
    source = 'graph'
    tab = 'state'
    mentorReply = feedback = ''
    error.textContent = ''
  }
  function phase(frame) {
    return frame.interrupt ? 'waiting' : frame.failure ? 'failed' : frame.next.length ? 'ready' : 'finished'
  }

  // A recording contains a whole run. Reveal only the traversed prefix.
  // A failure or interrupt attaches to an existing checkpoint, so advancing
  // to that checkpoint and attempting the next node are separate actions.
  function showDemo(key, end, stop = false) {
    record = key
    const frames = catalog.demo[record].slice(0, end + 1)
    if (!stop) {
      const current = { ...frames.at(-1) }
      if (current.failure) current.attempts = 0
      delete current.interrupt
      delete current.failure
      frames[frames.length - 1] = current
    }
    const fault = ['timeout', 'transient', 'failure'].includes(scenario) ? scenario : 'none'
    trace = { frames, status: phase(frames.at(-1)), fault, rounds: scenario === 'short' ? 1 : 3 }
    focusStep(frames.length - 1)
  }
  function startDemo(key) {
    scenario = key
    branched = false
    showDemo(key, 0)
  }
  function advance(action, extra = {}) {
    if (trace.thread) return live(action, { thread: trace.thread, head: trace.head, ...extra })
    if (action === 'fork') {
      branched = true
      showDemo('fork', 1)
    } else {
      const key = ({ approve: 'approve', reject: 'reject', recover: 'recovery' })[action] ?? record
      const end = action === 'run' ? catalog.demo[key].length - 1 : position + 1
      showDemo(key, end, action === 'run' || end >= catalog.demo[key].length)
    }
    render()
  }
  function live(action, extra) {
    return perform(async () => {
      trace = await request('lab', { template, action, ...extra })
      settingsOpen = false
      catalog.threads = [trace.thread, ...catalog.threads.filter(id => id !== trace.thread)]
      focusStep(trace.frames.length - 1)
    }, 'LangGraph выполняет запрос…')
  }

  function settings() {
    const controls = el('details', null, 'settings')
    controls.open = settingsOpen
    controls.ontoggle = () => { if (controls.isConnected) settingsOpen = controls.open }
    controls.append(el('summary', 'Запуск в Python и сохранённые потоки'))
    const setup = el('details')
    setup.open = !catalog.live
    setup.append(el('summary', 'Как установить зависимости Python'),
        tiny('Для своих запусков установите зависимости в отдельное окружение Python 3.11+ и заново откройте урок. Выполните в терминале с доступной командой ai-infra-mod.'),
        el('pre', 'lab="$HOME/.local/share/ai-infra-langgraph/venv"\npython3 -m venv "$lab"\nai-infra-mod langgraph lab --requirements > "$lab/requirements.lock"\n"$lab/bin/python" -m pip install -r "$lab/requirements.lock"'),
        tiny('Для другого окружения перед запуском хоста задайте AI_INFRA_LAB_PYTHON с абсолютным путём к Python вне проекта.'),
        button('Проверить окружение', () => load(index)))
    if (!catalog.live) {
      controls.append(setup)
      return controls
    }
    const thread = input('ID потока', 'lab-' + Date.now().toString(36), 64)
    thread.pattern = '[a-z0-9\\-]{1,64}'
    thread.title = 'Латинские строчные буквы, цифры и дефис'
    const question = input('Вопрос', catalog.demo.normal[0].state.question)
    const rounds = select('Раунды', { 1: '1', 2: '2', 3: '3', 4: '4', 5: '5' }, trace.rounds)
    const fault = select('Сбой', { none: 'Нет', transient: 'Ошибка связи', timeout: 'Тайм-аут', failure: 'До восстановления' }, trace.fault)
    const form = el('form', null, 'row')
    form.append(field('Вопрос', question), field('ID потока', thread), field('Раунды', rounds), field('Сбой', fault), el('button', 'Начать в Python', 'primary'))
    form.onsubmit = event => {
      event.preventDefault()
      live('start', { thread: thread.value, question: question.value, rounds: Number(rounds.value), fault: fault.value })
    }
    controls.append(tiny('Локальная FakeModel. Состояние хранится в SQLite вне проекта. Используйте учебные данные. Для lookup попробуйте hours или returns.'), form)
    const list = select('Сохранённые потоки', Object.fromEntries(catalog.threads.map(id => [id, id])), trace.thread ?? catalog.threads[0])
    const resume = box('row')
    if (catalog.threads.length) resume.append(field('Недавние потоки', list), button('Открыть поток', () => live('status', { thread: list.value })))
    const manual = input('Открыть по ID', '', 64)
    manual.placeholder = 'ID потока'
    resume.append(field('Открыть по ID', manual), button('Загрузить', () => live('status', { thread: manual.value })))
    controls.append(resume, setup)
    return controls
  }
  function toolbar() {
    const picker = select('Урок', Object.fromEntries(course.map((lesson, i) => [i, (completed.has(i) ? '✓ ' : '') + (i + 1) + '. ' + lesson.title])), index, i => load(Number(i)))
    const choices = Object.fromEntries(Object.entries(scenarios).filter(([id]) => catalog.demo[id]))
    const top = box('row top', picker, el('code', template, 'tag'))
    if (trace.thread) {
      top.append(el('span', 'Python  ·  ' + trace.thread, 'tag live'), el('span', 'Раундов до ' + trace.rounds + ' · ' + (scenarios[trace.fault] ?? 'Без сбоя'), 'tag'),
        button('Обновить поток', () => live('status', { thread: trace.thread })),
        button('К записи', () => { startDemo(scenario); render() }))
    } else {
      top.append(el('span', 'Запись', 'tag'), select('Запись', choices, scenario, key => { startDemo(key); render() }),
        button('Сначала', () => { startDemo(scenario); render() }))
    }
    const text = el('p', course[index].goal, 'goal')
    return box('intro', top, text, settings())
  }
  function historyBar(frame) {
    const row = box('row history')
    const last = trace.frames.at(-1)
    for (const [i, step] of trace.frames.entries()) {
      const btn = button(i + ' · ' + step.nodes.join(' + '), () => { focusStep(i); render() })
      btn.setAttribute('aria-current', String(i === position))
      btn.title = step.id
      row.append(btn)
    }
    const actions = box('row controls')
    const run = (label, action, cls) => button(label, () => advance(action), cls)
    if (frame !== last) {
      actions.append(button('К последнему шагу', () => { focusStep(trace.frames.length - 1); render() }))
    } else if (trace.thread && last.id !== trace.head) {
      actions.append(tiny('Архивная ветка'), button('К активной ветке', () => live('status', { thread: trace.thread })))
    } else if (trace.status === 'ready') {
      actions.append(run('Шаг →', 'step', 'primary'), run('До паузы или конца', 'run'))
    } else if (trace.status === 'waiting') {
      actions.append(run('Одобрить', 'approve', 'primary'), run('Отклонить', 'reject'))
    } else if (trace.status === 'failed') {
      actions.append(run('Восстановить шаг', 'recover', 'primary'))
    } else {
      actions.append(button('Проверить себя →', () => { tab = 'practice'; render() }, 'primary'))
    }
    actions.append(el('span', labels[phase(frame)], 'tag ' + phase(frame)))
    const result = box('history-bar', box('row split', row, actions))
    if (frame.interrupt) {
      const { revision, text } = frame.interrupt.value
      result.append(el('p', 'Согласование  ·  Редакция ' + revision + '  ·  ' + text, 'attention'))
    }
    if (frame.failure) result.append(el('p', frame.failure, 'attention'))
    return result
  }
  function checkpoint(frame) {
    const area = box('checkpoint', tiny('Checkpoint  ·  ' + frame.id))
    if (trace.thread && trace.branches.length > 1) {
      const options = Object.fromEntries(trace.branches.map(({ id, question, text }, i) =>
        [id, (i ? 'Ветка ' + (trace.branches.length - i) : 'Активная') + ' · ' + (text || question).slice(0, 60)]))
      area.append(field('Ветки', select('Ветки', options, trace.frames.at(-1).id, id =>
        live('status', { thread: trace.thread, checkpoint: id }))))
    } else if (!trace.thread && branched && trace.status === 'finished') {
      area.append(field('Ветки', select('Ветки', { normal: 'Исходная · hours', fork: 'Ветка · returns' }, record, key => {
        showDemo(key, catalog.demo[key].length - 1)
        render()
      })))
    }
    if (frame.edit && trace.thread) {
      const value = input('Новое значение', frame.state[frame.edit])
      const form = el('form', null, 'row')
      form.append(field('Изменить ' + frame.edit, value), el('button', 'Создать ветку'))
      form.onsubmit = event => {
        event.preventDefault()
        advance('fork', { checkpoint: frame.id, value: value.value })
      }
      area.append(form)
    } else if (!trace.thread && record === 'normal' && template === 'tool-loop' && position === 0 && trace.status === 'finished') {
      area.append(button('Создать ветку с returns', () => advance('fork')))
    }
    return area
  }
  function graph(frame) {
    const next = frame.next.length ? frame.next : ['END']
    const nodes = frame.nodes.includes('update_state') ? [] : frame.nodes
    const svg = labDiagram(template, nodes, next, selected, item => {
      selected = item
      source = typeof item === 'string' ? sources[item] : 'graph'
      tab = 'code'
      render()
      screen.querySelector('.map svg [aria-pressed=true]')?.focus({ preventScroll: true })
    })
    svg.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !selected) return
      const current = event.target.closest('[data-node], [data-edge]')
      const attr = current?.hasAttribute('data-node') ? 'data-node' : 'data-edge'
      const id = current?.getAttribute(attr)
      selected = null
      tab = 'state'
      render()
      screen.querySelector('.map [' + attr + '="' + id + '"]')?.focus({ preventScroll: true })
    })
    return box('map', box('row legend', el('span', 'Выполнено', 'done'), el('span', 'Далее', 'next'), el('span', '┄ Условие')),
      svg, tiny('Выберите узел или связь для просмотра кода.'), checkpoint(frame))
  }
  function transitionDetails({ from, to, condition, active }) {
    const title = box('row', el('strong', from + ' → ' + to))
    if (active) title.append(el('span', 'Текущий переход', 'tag live'))
    const panel = box('transition', title)
    if (condition) {
      const reason = {
        tools: 'Модель запросила инструмент. ToolNode прочитает вызов из последнего сообщения.',
        'completed / exhausted': 'Граф завершится, когда модель даст ответ или запросит инструмент после исчерпания лимита раундов.',
        revise: 'Есть замечания и остались раунды. Узел draft получит отзывы из feedback и подготовит новую редакцию.',
        ready: 'Оба рецензента приняли текст. Узел approval запросит решение человека через interrupt().',
        exhausted: 'После последней допустимой редакции остались замечания. Граф завершится без отправки ответа.',
        approved: 'Человек одобрил текст. Узел deliver выполнит доставку.',
        rejected: 'Человек отклонил текст. Граф завершится без доставки.',
      }
      panel.append(el('code', 'State.status = ' + condition), el('p', reason[condition]))
    } else if (from === 'draft') {
      panel.append(el('p', 'После draft параллельно запускаются подграфы facts и policy. Оба получают текущий текст и номер редакции.'))
    } else if (to === 'judge') {
      panel.append(el('p', 'Узел judge ждёт завершения facts и policy. Редьюсер merge_reviews объединяет их отзывы в State.reviews.'))
    } else if (from === 'tools') {
      panel.append(el('p', 'После выполнения инструментов граф всегда возвращается в model. Модель читает результаты из messages.'))
    } else {
      panel.append(el('p', from === 'START' ? 'Граф начинает выполнение с узла ' + to + '.' : 'После доставки граф завершает выполнение.'))
    }
    return panel
  }
  function transitionSource({ from, to, condition }) {
    if (condition) return 'add_conditional_edges("' + from + '"'
    if (from === 'draft') return 'add_edge("draft", role)'
    if (to === 'judge') return 'add_edge(list(ROLES), "judge")'
    const name = node => ['START', 'END'].includes(node) ? node : '"' + node + '"'
    return 'add_edge(' + name(from) + ', ' + name(to) + ')'
  }
  function inspect(frame, previous, fields) {
    const title = el('strong', frame.nodes.join(' + ') + '  →  ' + (frame.next.join(' + ') || 'END'))
    const summary = box('row split', title)
    if (frame.attempts) summary.append(el('code', 'Попыток модели · ' + frame.attempts, 'tag'))
    const pane = box('pane', summary, el('p', explainStep(frame, template, trace.fault), 'explain'))
    if (frame.interrupt) pane.append(tiny('interrupt.id  ·  ' + frame.interrupt.id))
    if (frame.state.status === 'tools' && frame.nodes.includes('tools')) {
      pane.append(tiny('Поле status осталось прежним. Из tools выходит обычное ребро, поэтому граф не проверяет его повторно.'))
    }
    function value(data) {
      if (data === undefined) return el('span', '—', 'muted')
      if (Array.isArray(data) && data.length && data[0]?.type) {
        const messages = box('messages')
        for (const msg of data) {
          const content = msg.content || msg.tool_calls?.map(call => call.name + '(' + JSON.stringify(call.args) + ')').join(', ')
          messages.append(box('msg', el('b', msg.type), el('span', content)))
        }
        return messages
      }
      return el('code', typeof data === 'string' && data ? data : JSON.stringify(data))
    }
    const table = el('table')
    const tr = table.createTHead().insertRow()
    for (const name of ['Поле', 'До', 'После']) tr.append(el('th', name))
    const body = table.createTBody()
    const keys = [...new Set([...fields, ...Object.keys(frame.state)])]
    for (const key of keys) {
      const row = body.insertRow()
      if (fields.includes(key)) row.className = 'changed'
      const name = el('th', key)
      if (key === 'messages' || key === 'reviews') {
        name.append(button(key === 'messages' ? 'add_messages' : 'merge_reviews', () => { source = 'state'; tab = 'code'; render() }, 'link'))
      }
      row.append(name)
      row.insertCell().append(value(previous[key]))
      row.insertCell().append(value(frame.state[key]))
    }
    const raw = el('details')
    raw.append(el('summary', 'Снимок State · JSON'), el('pre', JSON.stringify(frame.state, null, 2)))
    pane.append(table, tiny('Изменённые поля выделены цветом.' + (frame.state.messages ? ' Список messages показан без служебных данных.' : '')), raw)
    return pane
  }
  function code() {
    const files = ['graph', 'state', 'nodes', template === 'review-team' ? 'reviewers' : 'tools', 'adapters', 'model', 'runner']
    const picker = select('Файл Python', Object.fromEntries(files.map(id => [id, id + '.py'])), source, key => { source = key; render() })
    const text = source === 'runner' ? catalog.runner : catalog.source['agent/' + source + '.py']
    const body = el('pre', null, 'source')
    const edge = selected?.from ? selected : null
    const fn = ({ model: 'answer', tools: 'lookup', facts: 'reviewer', policy: 'reviewer' })[selected] ?? selected
    const target = edge ? transitionSource(edge) : 'def ' + fn + '('
    const lines = text.trimEnd().split('\n')
    let highlight = false
    const mark = lines.findIndex(line => line.includes(target))
    lines.forEach((line, i) => {
      if (edge) highlight = mark >= 0 && i >= mark && i <= mark + (edge.condition ? 2 : 0)
      else if (/^\S/.test(line)) highlight = i === mark
      body.append(el('span', line + '\n', highlight ? 'highlight' : ''))
    })
    const pane = box('pane', box('row split', picker, tiny(source === 'runner' ? 'Код лаборатории' : 'Шаблон · agent/')))
    if (edge) pane.append(transitionDetails(edge))
    else if (selected) pane.append(el('p', selected + ' · ' + descriptions[selected], 'explain'))
    pane.append(body)
    return pane
  }
  function practice() {
    const lesson = course[index]
    const passed = completed.has(index)
    const observed = lesson.check(trace.frames, trace.fault, trace.branches)
    const pane = box('pane', el('p', lesson.concept, 'explain'), el('strong', lesson.quiz))
    for (const [i, option] of lesson.options.entries()) {
      const radio = el('input')
      radio.type = 'radio'
      radio.name = 'prediction'
      radio.checked = answer === i
      radio.onchange = () => { answer = i }
      const label = el('label', null, 'option')
      label.append(radio, el('span', option))
      pane.append(label)
    }
    const controls = box('row', button('Проверить', () => {
      if (answer === undefined) feedback = 'Выберите ответ.'
      else if (answer !== lesson.correct) feedback = 'Попробуйте ещё раз. ' + lesson.hint
      else if (!observed) feedback = 'Ответ верный. Осталось выполнить задание в графе. ' + lesson.goal
      else {
        return perform(async () => {
          await request('lab', { action: 'complete', template, lesson: index })
          completed.add(index)
          feedback = 'Верно! ' + lesson.hint
          summary()
        }, 'Сохраняю результат…')
      }
      render()
    }, 'primary'))
    if (passed && index < course.length - 1) controls.append(button('Следующий урок →', () => load(index + 1)))
    pane.append(controls, tiny(observed ? 'Условие задания выполнено.' : 'Условие задания ещё не выполнено.'))
    if (feedback) pane.append(el('p', feedback, 'explain'))
    if (passed) pane.append(el('strong', completed.size === course.length ? 'Все восемь уроков пройдены.' : 'Урок пройден ✓'),
      el('p', lesson.experiment, 'explain'))
    return pane
  }
  function mentor(frame, fields) {
    const providerField = select('Провайдер', { deepseek: 'DeepSeek', openai: 'OpenAI' }, provider, value => { provider = value })
    const name = input('Имя агента', agentName, 64)
    const question = el('textarea')
    question.maxLength = 1000
    question.required = true
    question.rows = 3
    question.value = draftQuestion
    question.placeholder = 'Почему граф выбрал этот переход?'
    question.oninput = () => { draftQuestion = question.value }
    name.oninput = () => { agentName = name.value }
    const form = el('form', null, 'pane')
    const submit = el('button', 'Спросить наставника', 'primary')
    form.append(el('strong', 'Разбор шага ' + position + ' · ' + frame.nodes.join(' + ')),
      tiny('Для DeepSeek используется ключ указанного агента или общий ключ вверху вкладки. Для OpenAI сохраните ключ агента в карточке провайдера ниже.'),
      box('row', field('Провайдер', providerField), field('Имя агента', name)), field('Ваш вопрос', question),
      tiny('Провайдер получит вопрос, шаблон, статус, названия узлов и изменённых полей. Значения State остаются здесь. Запрос может быть платным. Не вводите секреты.'),
      box('row', submit))
    form.onsubmit = event => {
      event.preventDefault()
      const inputs = { name: name.value, provider, question: question.value, template, fields,
        nodes: frame.nodes.filter(n => n !== 'update_state'), next: frame.next, status: phase(frame) }
      mentorReply = ''
      perform(async () => { mentorReply = (await request('mentor', inputs)).message }, 'Наставник отвечает…')
    }
    if (mentorReply) form.append(el('p', mentorReply, 'reply'))
    return form
  }
  function render() {
    const frame = trace.frames[position]
    const previous = trace.frames[position - 1]?.state ?? {}
    const fields = Object.keys(frame.state).filter(key => JSON.stringify(previous[key]) !== JSON.stringify(frame.state[key]))
    const tabs = box('row tabs')
    for (const [id, label] of Object.entries(parts)) {
      const btn = button(label, () => { tab = id; render() })
      btn.setAttribute('aria-pressed', String(tab === id))
      tabs.append(btn)
    }
    const view = { state: () => inspect(frame, previous, fields), code, practice, mentor: () => mentor(frame, fields) }
    const split = box('split-view', graph(frame), box('inspector', tabs, view[tab]()))
    screen.replaceChildren(toolbar(), historyBar(frame), split)
    const target = screen.querySelector('.highlight')
    if (target) target.parentElement.scrollTop = Math.max(0, target.offsetTop - target.parentElement.offsetTop - 40)
  }
}
