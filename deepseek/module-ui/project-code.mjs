import { syntaxTokens } from './syntax.mjs'
import { renderFlowPreview } from './flow-preview.mjs'

// Source is untrusted text, including comments and model prompts. Keep the
// original bytes represented by textContent and the line numbers in CSS.
export function renderSource(target, path, text, numbered = false) {
  const fragment = document.createDocumentFragment()
  let line, number = 0
  for (const [kind, value] of syntaxTokens(path, text)) {
    let start = 0
    while (start < value.length) {
      if (numbered && !line) {
        line = document.createElement('span')
        line.className = 'source-line'
        line.dataset.number = ++number
        fragment.append(line)
      }
      // A file full of newlines shouldn't create millions of DOM nodes.
      const newline = numbered && number < 10000 ? value.indexOf('\n', start) : -1
      const end = newline < 0 ? value.length : newline + 1
      const piece = value.slice(start, end)
      const parent = line ?? fragment
      if (kind) {
        const token = document.createElement('span')
        token.className = 'tok-' + kind
        token.textContent = piece
        parent.append(token)
      } else parent.append(piece)
      if (newline >= 0) line = null
      start = end
    }
  }
  target.replaceChildren(fragment)
}

// Both hosts embed this function. Only an explicit save writes a generated
// file. The run panel rechecks saved code before the next execution.
export function openProjectCode({ editor, request, signal, flow, sync, el, btn, icon, onSaved, onClose, openPlan, focusFunction, focusNode, mode = 'auto', file = 'agent/graph.py' }) {
  const dialog = el('dialog')
  dialog.id = 'projectCode'
  dialog.setAttribute('aria-labelledby', 'codeTitle')
  const heading = el('div', 'code-top')
  const title = el('h2', '', 'Код проекта')
  title.id = 'codeTitle'
  title.prepend(icon('code'))
  const project = el('span', 'code-project', flow.name)
  const switcher = el('div', 'code-switch')
  switcher.setAttribute('role', 'group')
  switcher.setAttribute('aria-label', 'Источник файлов')
  const disk = btn('На диске', () => navigate(() => load('disk')))
  const preview = btn('Предпросмотр', () => navigate(() => load('preview')))
  switcher.append(disk, preview)
  function action(label, run, symbol) {
    const button = btn('', run, 'flat', symbol)
    button.title = label
    button.setAttribute('aria-label', label)
    return button
  }
  const close = action('Закрыть код проекта', () => navigate(() => dialog.close()), 'close')
  const refresh = action('Обновить файлы', () => navigate(() => load(mode)), 'reset')
  heading.append(title, project, switcher, refresh, close)

  const files = el('nav', 'code-files')
  files.setAttribute('aria-label', 'Файлы проекта')
  const picker = el('select', 'code-picker')
  picker.setAttribute('aria-label', 'Файл проекта')
  picker.onchange = () => {
    const target = picker.value
    picker.value = file
    navigate(() => load(mode, target))
  }
  const pane = el('div', 'code-pane')
  const linked = () => ['agent.json', 'source.flow.json', 'agent/graph.py', 'agent/state.py'].includes(file)
  let base, previewFrame, previewTimer, parsing
  const mini = el('section', 'flow-mini')
  const map = el('div','flow-map')
  map.setAttribute('aria-label','Предпросмотр схемы')
  mini.append(el('h3','','Схема'), map)
  function stopPreview() {
    cancelAnimationFrame(previewFrame)
    clearTimeout(previewTimer)
    parsing?.abort()
    parsing = null
  }
  function statePreview(original, doc, extra) {
    const before = new Map((original?.state_fields ?? []).map(f => [f.name, f]))
    const fields = doc?.state_fields ?? []
    const labels = { replace: 'Замена', add: 'Сложение · add', merge: 'Объединение · or_', add_messages: 'История · add_messages' }
    map.replaceChildren(el('strong', '', 'Поля State · ' + fields.length))
    for (const { name, type, reducer } of fields) {
      const row = el('div', 'field-preview')
      row.dataset.stateField = name
      const old = before.get(name)
      const change = !old ? 'Добавлено' : old.type !== type || old.reducer !== reducer ? 'Изменено' : ''
      row.append(el('b', '', name), el('span', '', type + ' · ' + labels[reducer]))
      if (change) row.append(el('em', '', change))
      map.append(row)
      before.delete(name)
    }
    for (const name of before.keys()) {
      if (!extra?.includes(name)) map.append(el('small', 'preview-error', 'Удалено · ' + name))
    }
    if (extra?.length) map.append(el('small', '', 'Только в Python · ' + extra.join(', ')))
    if (!fields.length && !before.size) map.append(el('small', '', 'Добавьте аннотацию в class State, например history: Annotated[list[str], add].'))
  }
  function drawPreview() {
    stopPreview()
    if (mini.hidden) return
    previewFrame = requestAnimationFrame(() => {
      if (!dialog.open || mini.hidden) return
      const text = input.value, original = base?.spec ?? flow
      const state = file === 'agent/state.py'
      if (!state && (file !== 'agent/graph.py' || (!base?.graph_python && !/^(?:def configure\b|.*=\s*StateGraph\()/m.test(text)))) {
        return renderFlowPreview(map, file, text, original)
      }
      if (!dirty && !base?.conflict) {
        if (state) return statePreview(original, original, base?.state_extra)
        return renderFlowPreview(map, file, text, original, original, base?.state_analysis)
      }
      // Reuse the same isolated parser as the save operation. Superseded
      // drafts can never replace the preview of a more recent edit.
      const controller = parsing = new AbortController()
      const { signal } = controller
      previewTimer = setTimeout(async () => {
        const note = el('small', 'preview-error')
        try {
          const result = await request('flow-sync', {name:flow.name, [state ? 'preview_state' : 'preview']:text}, signal)
          const { data, error } = await result.json()
          if (signal.aborted) return
          if (result.ok && data?.spec) {
            if (state) return statePreview(original, data.spec, data.state_extra)
            renderFlowPreview(map, file, text, original, data.spec, data.state_analysis)
            if (data.warning) {
              note.textContent = data.warning
              map.querySelector('.preview-hint')?.remove()
              map.append(note)
            }
            return
          }
          note.textContent = error || 'Проверьте код графа.'
        } catch {
          if (signal.aborted) return
          note.textContent = 'Не удалось получить схему из Python.'
        }
        map.replaceChildren(note)
      }, 240)
    })
  }
  const resize = new ResizeObserver(drawPreview)
  resize.observe(map)
  const bar = el('div', 'code-bar')
  const path = el('strong')
  const changed = el('span', 'code-changed', 'Изменён')
  changed.title = 'На диске файл отличается от созданного генератором'
  const unsaved = el('span', 'code-dirty', 'Не сохранено')
  const surface = el('div', 'code-surface')
  const pre = el('pre')
  const input = el('textarea', 'code-input')
  input.setAttribute('aria-label', 'Редактор кода')
  input.setAttribute('autocorrect', 'off')
  input.autocapitalize = 'off'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.hidden = true
  const wrap = action('Перенос строк', () => {
    wrap.setAttribute('aria-pressed', String(pre.classList.toggle('wrap')))
    input.wrap = pre.classList.contains('wrap') ? 'soft' : 'off'
    if (editing) syncScroll()
  }, 'wrap')
  pre.tabIndex = 0
  if (matchMedia('(max-width: 720px)').matches) pre.classList.add('wrap')
  wrap.setAttribute('aria-pressed', String(pre.classList.contains('wrap')))
  const code = el('code')
  pre.append(code)
  surface.append(pre, input)
  const status = el('span')
  status.setAttribute('role', 'status')
  const detail = el('span')
  const footer = el('div', 'code-footer')
  const scope = el('span', 'code-scope', 'После сохранения проверьте версию кода в Lab или DeepSeek')
  scope.hidden = true
  footer.append(status, scope, detail)
  const note = el('p', 'code-note')
  note.setAttribute('role', 'status')
  const notice = el('div', 'code-notice')
  const error = el('span')
  error.setAttribute('role', 'alert')
  const reload = btn('Загрузить с диска', () => navigate(() => load('disk', file)), 'flat')
  notice.append(error, reload)
  notice.hidden = true
  let pending, source, revision, baseline, nextAction
  let editing = false, dirty = false, saving = false, conflict = false, frame = 0
  let changedOnDisk = false
  let missing = false, language = '', eol = '\n'
  const copy = btn('Копировать', async () => {
    const active = pending
    try {
      await navigator.clipboard.writeText(content())
      if (active === pending) status.textContent = 'Код скопирован'
    } catch {
      if (active !== pending) return
      if (editing) {
        input.select()
        status.textContent = 'Выделено · Ctrl+C / ⌘C'
        return
      }
      const range = document.createRange()
      range.selectNodeContents(code)
      const selection = document.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      status.textContent = 'Выделено · Ctrl+C / ⌘C'
    }
  }, 'flat', 'copy')
  copy.setAttribute('aria-label', 'Копировать')
  copy.title = 'Копировать'
  const edit = btn('Редактировать', startEdit, 'code-action', 'edit')
  let upgradeContent
  const upgrade = btn('Обновить graph.py', async () => {
    const active = pending
    try {
      let proposal = upgradeContent
      if (!proposal) {
        const result = await request('flow-code', {spec:base.spec, file}, active.signal)
        const { data } = await result.json()
        if (!result.ok || !data?.content) throw Error()
        proposal = data.content
      }
      if (active.signal.aborted || editing) return
      startEdit()
      input.value = proposal
      input.oninput()
      status.textContent = 'Проверьте новый '+file.split('/').pop()+' и нажмите Ctrl+S'
    } catch {
      if (!active.signal.aborted) status.textContent = 'Не удалось подготовить обновление'
    }
  }, 'flat')
  upgrade.title = 'Обновить исполнение графа для редактирования ответа и возврата агенту с комментарием. Проверьте изменения перед сохранением.'
  const save = btn('Сохранить', () => saveFile(), 'code-action', 'save')
  save.title = 'Сохранить на диск (Ctrl+S / ⌘S)'
  const finish = btn('Готово', () => navigate(stopEdit), 'flat')
  const plan = btn('К плану проекта', () => { dialog.close(); openPlan() }, 'code-action')
  bar.append(path, changed, unsaved, wrap, copy, upgrade, edit, finish, save, plan)
  pane.append(bar, notice, surface, note, footer)

  const confirm = el('dialog', 'code-confirm')
  const question = el('h2', '', 'Сохранить изменения?')
  question.id = 'codeQuestion'
  confirm.setAttribute('aria-labelledby', question.id)
  const description = el('p')
  const keep = btn('Продолжить правку', () => confirm.close())
  const discard = btn('Без сохранения', () => {
    confirm.close()
    nextAction()
  }, 'code-discard')
  const accept = btn('Сохранить', async () => {
    confirm.close()
    if (await saveFile()) nextAction()
  }, 'primary')
  const choices = el('div')
  choices.append(keep, discard, accept)
  confirm.append(question, description, choices)
  mini.hidden = true
  dialog.append(heading, files, picker, pane, mini, confirm)
  function navigate(action) {
    if (saving || confirm.open) return
    if (!dirty) return action()
    nextAction = action
    description.textContent = 'Правки в ' + file + ' будут потеряны, если продолжить без сохранения.'
    accept.hidden = conflict
    confirm.showModal()
    keep.focus()
  }
  dialog.oncancel = event => {
    if (event.target !== dialog) return
    event.preventDefault()
    navigate(() => dialog.close())
  }
  dialog.onkeydown = event => {
    event.stopPropagation()
    if ((event.ctrlKey || event.metaKey) && event.code === 'KeyS') {
      event.preventDefault()
      if (!confirm.open) saveFile()
    }
  }
  function warn(event) {
    event.preventDefault()
    event.returnValue = true
  }
  function dispose() {
    resize.disconnect()
    stopPreview()
    cancelAnimationFrame(frame)
    window.removeEventListener('beforeunload', warn)
    pending?.abort()
    dialog.remove()
    signal.removeEventListener('abort', dispose)
  }
  dialog.onclose = () => {
    dispose()
    onClose?.()
  }
  signal.addEventListener('abort', dispose, { once: true })
  editor.append(dialog)
  dialog.showModal()

  function inventory(paths) {
    files.replaceChildren()
    picker.replaceChildren()
    const diagram = ['agent.json', 'source.flow.json']
    for (const [label, entries] of [
      ['Схема', diagram.filter(path => paths.includes(path))],
      ['agent', paths.filter(path => path.startsWith('agent/'))],
      ['Проект', paths.filter(path => !path.includes('/') && !diagram.includes(path))],
      ['tests', paths.filter(path => path.startsWith('tests/'))],
    ]) {
      const group = el('div', 'code-group')
      const name = el('h3', '', label)
      name.prepend(icon(label === 'Схема' ? 'logo' : 'folder'))
      group.append(name)
      for (const entry of entries) {
        const button = btn(entry.split('/').pop(), () => navigate(() => load(mode, entry)))
        button.dataset.path = entry
        button.setAttribute('aria-label', entry)
        const ext = entry.split('.').pop()
        const badge = el('span', 'file-' + ext, ({ py: 'Py', json: '{}', md: 'M↓', toml: '≡' })[ext] || '·')
        badge.setAttribute('aria-hidden', 'true')
        button.prepend(badge)
        group.append(button)
        picker.add(new Option(entry, entry))
      }
      files.append(group)
    }
  }

  function content() {
    if (!editing || !dirty) return source
    // Textareas normalize newlines to LF. Preserve the file's line ending.
    return eol === '\n' ? input.value : input.value.replaceAll('\n', eol)
  }

  function controls() {
    const editable = mode === 'disk' && !!revision && file !== '.langgraph-builder.json'
    edit.hidden = editing || !editable
    upgrade.textContent = 'Обновить ' + file.split('/').pop()
    const canUpgrade = linked()
      ? file === 'agent/graph.py' && (base?.upgrade || upgradeContent) && !base?.conflict && !base?.sync_from && base?.revisions[file] === revision
      : !!upgradeContent
    upgrade.hidden = edit.hidden || !canUpgrade
    plan.hidden = !missing || mode !== 'preview'
    save.hidden = finish.hidden = !editing
    scope.hidden = !editing
    mini.hidden = !editing || !linked()
    dialog.classList.toggle('has-map', !mini.hidden)
    map.classList.toggle('state-preview', file === 'agent/state.py')
    map.setAttribute('aria-label', file === 'agent/state.py' ? 'Предпросмотр State' : 'Предпросмотр схемы')
    scope.textContent = mini.hidden ? 'После сохранения проверьте версию кода в Lab или DeepSeek'
      : file === 'agent/state.py' ? 'Поля и редьюсеры · class State'
      : file === 'agent/graph.py' ? 'Узлы, переходы и поля State в функциях' : 'Сохранение обновит схему и связанные файлы'
    finish.textContent = dirty ? 'Отменить' : 'Готово'
    save.disabled = !dirty || saving || conflict
    input.readOnly = saving
    for (const item of [files, picker, switcher, close, refresh, finish]) item.inert = saving
    changed.hidden = dirty || !changedOnDisk
    unsaved.hidden = !dirty
    copy.disabled = wrap.disabled = !editing && !source
    if (dirty && !signal.aborted) window.addEventListener('beforeunload', warn)
    else window.removeEventListener('beforeunload', warn)
  }

  function draw(text) {
    renderSource(code, file, text, true)
    let count = !text || text.endsWith('\n') ? 0 : 1
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++
    if (editing && (!text || text.endsWith('\n'))) {
      // The caret can also occupy the blank line after the last newline.
      const last = el('span', 'source-line')
      last.dataset.number = ++count
      code.append(last)
    }
    detail.textContent = language + ' · ' + count + ' стр.'
  }

  function syncScroll() {
    if (editing) pre.scrollTo(input.scrollLeft, input.scrollTop)
  }
  input.onscroll = syncScroll

  function startEdit() {
    editing = true
    const { scrollLeft, scrollTop } = pre
    const line = Number(code.querySelector('.current-function')?.dataset.number)
    eol = source.match(/\r\n?|\n/)?.[0] ?? '\n'
    input.wrap = pre.classList.contains('wrap') ? 'soft' : 'off'
    input.value = source
    baseline = input.value
    input.hidden = surface.hidden = false
    surface.classList.add('editing')
    pre.setAttribute('aria-hidden', 'true')
    pre.tabIndex = -1
    note.hidden = true
    status.textContent = 'Сохранение на диск · Ctrl+S / ⌘S'
    controls()
    draw(baseline)
    drawPreview()
    input.focus({ preventScroll: true })
    const caret = line > 1 ? baseline.split('\n', line - 1).join('\n').length + 1 : 0
    input.setSelectionRange(caret, caret)
    input.scrollTo(scrollLeft, scrollTop)
    syncScroll()
  }

  function stopEdit() {
    if (!editing) return
    stopPreview()
    cancelAnimationFrame(frame)
    frame = 0
    editing = dirty = conflict = false
    input.hidden = notice.hidden = true
    input.value = baseline = ''
    surface.classList.remove('editing')
    pre.removeAttribute('aria-hidden')
    pre.tabIndex = 0
    surface.hidden = !source
    note.hidden = !!source
    note.textContent = 'Пустой файл'
    status.textContent = 'agents/' + flow.name + ' · На диске'
    controls()
    draw(source)
    edit.focus({ preventScroll: true })
  }

  input.oninput = () => {
    dirty = input.value !== baseline
    if (!conflict) notice.hidden = true
    status.textContent = 'Сохранение на диск · Ctrl+S / ⌘S'
    controls()
    drawPreview()
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0
      draw(input.value)
      syncScroll()
    })
  }
  input.onkeydown = event => {
    if (saving || event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key !== 'Tab' && event.key !== 'Enter') return
    const { value, selectionStart: start, selectionEnd: end } = input
    const prefix = value.slice(value.lastIndexOf('\n', start - 1) + 1, start)
    const spaces = prefix.match(/^[ \t]*/)[0]
    const extra = file.endsWith('.py') && prefix.trimEnd().endsWith(':') ? '    ' : ''
    if (event.key === 'Enter' && !spaces && !extra) return
    event.preventDefault()
    const text = event.key === 'Tab' ? '    ' : '\n' + spaces + extra
    // Prefer a native insertion so browser undo/redo includes indentation.
    if (!document.execCommand('insertText', false, text)) {
      input.setRangeText(text, start, end, 'end')
      input.oninput()
    }
  }

  function failure(message) {
    notice.hidden = false
    reload.hidden = !conflict
    error.textContent = message
    status.textContent = 'Правки остаются в редакторе'
    return false
  }

  async function saveFile() {
    if (!editing || !dirty || saving || conflict || signal.aborted) return false
    const text = content()
    if (new Blob([text]).size > 1536 * 1024) return failure('Файл превышает лимит 1,5 МиБ.')
    saving = true
    notice.hidden = true
    status.textContent = 'Сохраняю…'
    controls()
    try {
      if (linked() && sync.unsaved) return failure('Сначала завершите изменения на холсте. Скопируйте текст и вернитесь к схеме.')
      if (linked() && !base?.revision) return failure('Обновите файлы проекта перед сохранением.')
      if (linked() && base.sync_from && base.sync_from !== file) {
        return failure('На диске изменён ' + base.sync_from + '. Скопируйте правки и вернитесь на холст для синхронизации.')
      }
      const response = linked()
        ? await request('flow-sync', { name: flow.name, file, revision: base.revision, file_revision: revision, content: text })
        : await request('flow-save', { name: flow.name, file, revision, content: text })
      const { data, error, code } = await response.json()
      if (signal.aborted) return false
      if (!response.ok || data?.path !== file || !data?.revision || (linked() && !data.file_revision)) {
        conflict = code === 'STALE_FILE' || code === 'SYNC_CONFLICT'
        return failure(error || 'Не удалось сохранить файл.')
      }
      // Saving either JSON file can also refresh the fields inferred from
      // the linked Python. Continue editing the revision actually written.
      source = data.normalized_content ?? text
      if (source !== text) {
        eol = source.match(/\r\n?|\n/)?.[0] ?? '\n'
        input.value = source
        draw(input.value)
        syncScroll()
      }
      upgradeContent = null
      baseline = input.value
      revision = data.file_revision ?? data.revision
      if (linked()) {
        base = data
        flow = data.spec
        drawPreview()
      }
      changedOnDisk = data.changed
      dirty = false
      status.textContent = 'Сохранено на диске'
      onSaved(data)
      return true
    } catch {
      if (!signal.aborted) return failure('Нет подтверждения записи. Проверьте подключение и повторите сохранение.')
      return false
    } finally {
      saving = false
      controls()
    }
  }

  async function load(next, selected) {
    stopEdit()
    pending?.abort()
    pending = new AbortController()
    const { signal: current } = pending
    const auto = next === 'auto'
    mode = auto ? 'disk' : next
    file = selected ?? file
    const saved = mode === 'disk'
    disk.setAttribute('aria-pressed', String(saved))
    preview.setAttribute('aria-pressed', String(!saved))
    bar.hidden = surface.hidden = true
    note.hidden = false
    note.textContent = 'Загружаю код…'
    status.textContent = saved ? 'agents/' + flow.name + ' · На диске' : 'По текущей схеме · Без записи файлов'
    detail.textContent = ''
    code.replaceChildren()
    source = ''
    if (!selected) {
      files.replaceChildren()
      picker.replaceChildren()
    }
    const read = async extra => {
      const inputs = saved ? { name: flow.name } : { spec: flow }
      const response = await request('flow-code', { ...inputs, ...extra }, current)
      const body = await response.json()
      if (current.aborted) throw current.reason
      if (!response.ok || !body.data) {
        note.textContent = body.error || 'Не удалось прочитать проект.'
        return null
      }
      return body.data
    }
    try {
      if (!selected) {
        const list = await read({})
        if (!list || current.aborted) return
        if (saved) missing = !!list.missing
        if (list.missing) {
          if (auto) return load('preview')
          note.textContent = 'Проект ещё не создан. Посмотрите код в режиме «Предпросмотр» или создайте проект через «План проекта».'
          return
        }
        inventory(list.files)
        if (!list.files.includes(file)) file = list.files[0]
      }
      picker.value = file
      for (const button of files.querySelectorAll('button')) {
        const active = button.dataset.path === file
        button.setAttribute('aria-current', String(active))
        if (active && !selected) button.scrollIntoView({ block: 'nearest' })
      }
      base = null
      if (saved && linked()) {
        const response = await request('flow-sync', { name: flow.name }, current)
        const snapshot = await response.json()
        if (current.aborted) return
        if (response.ok) base = snapshot.data
      }
      const data = await read({ file })
      if (!data || current.aborted) return
      if (data.path !== file || typeof data.content !== 'string') throw new Error()
      path.textContent = file
      changedOnDisk = data.changed
      revision = saved ? data.revision : undefined
      upgradeContent = data.upgrade_content
      if (saved && file === '.langgraph-builder.json') status.textContent = 'Служебный файл · Только чтение'
      bar.hidden = false
      source = data.content
      language = ({ py: 'Python', json: 'JSON', toml: 'TOML', md: 'Markdown' })[file.split('.').pop()] || 'Текст'
      controls()
      draw(source)
      if (!source) {
        note.textContent = 'Пустой файл'
        return
      }
      note.hidden = true
      surface.hidden = false
      pre.scrollTo(0, 0)
      if (focusFunction && file.endsWith('.py')) {
        // Use the parser's exact definition for inline lambdas and local
        // functions. Fall back to the name only for older projects.
        const info = file === 'agent/graph.py' && base?.revisions?.[file] === revision && base?.state_analysis?.[focusNode]
        const index = info?.line && info.function === focusFunction ? info.line - 1 : source.split('\n').findIndex(line => {
          if (focusFunction === 'STATE_ACCESS') return /^STATE_ACCESS\s*[:=]/.test(line)
          const match = /^\s*(?:async\s+)?def\s+(\w+)\s*\(/.exec(line)
          return match && match[1] === focusFunction
        })
        if (index >= 0) {
          const row = code.children[index]
          row?.scrollIntoView({ block: 'center' })
          row?.classList.add('current-function')
        }
        focusFunction = null
      }
    } catch {
      if (!current.aborted) note.textContent = 'Не удалось загрузить код. Проверьте подключение к панели и обновите файлы.'
    }
  }
  load(mode)
}

export const projectCodeStyle = `
#projectCode{
  margin:auto;padding:0;width:min(1240px,95vw);height:min(900px,92dvh);max-width:100vw;max-height:100dvh;
  border:0;border-radius:15px;box-shadow:0 20px 85px #071e2e55;overflow:hidden;
  color:var(--ink);background:white;grid-template-columns:235px minmax(0,1fr);
  grid-template-rows:auto minmax(0,1fr)
}
#projectCode[open]{display:grid}
#projectCode.has-map{grid-template-columns:220px minmax(0,1fr) min(28vw,350px)}
.flow-mini{display:flex;flex-direction:column;min-height:0;padding:14px 12px 18px;gap:12px;background:#f6faf8}
.flow-map{min-height:0;flex:1;display:flex;flex-direction:column;gap:8px;overflow:hidden}
.flow-map small{overflow-wrap:anywhere;white-space:pre-wrap;max-height:30%;overflow:auto}
.flow-map .preview-error{color:#894817;max-height:100%}
.flow-map.state-preview{overflow:auto;font-size:13px}
.flow-map.state-preview small{max-height:none;overflow:visible}
.field-preview{display:grid;gap:3px;padding:8px 10px;background:white;border:1px solid var(--line);border-radius:8px;overflow-wrap:anywhere}
.field-preview b{font:600 13px ui-monospace,monospace}
.field-preview span{color:var(--muted);font-size:12px}
.field-preview em{color:var(--accent);font-style:normal;font-size:12px}
.code-surface .current-function{background:#1d4746}
@media(max-width:1110px){
  #projectCode.has-map{grid-template-columns:200px minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) min(25vh,175px)}
  #projectCode.has-map .code-files{grid-row:2/4}
  .flow-mini{padding:7px;gap:0;grid-column:2}
  .flow-mini h3{display:none!important}
}
#projectCode::backdrop{background:rgba(7,28,34,.5)}
#projectCode .code-top{grid-column:1/-1;display:flex;align-items:center;gap:12px;padding:13px 15px 13px 20px;border-bottom:1px solid var(--line)}
#projectCode h2,#projectCode h3{display:flex;gap:9px;align-items:center;flex:none}
#projectCode h2 .i{color:var(--accent);width:21px;height:21px}
.code-project{font-size:13px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.code-switch{margin-left:auto;background:#edf3f1;border-radius:9px;padding:3px;display:flex;flex:none}
.code-switch button{color:#496861;background:none;border-color:transparent;padding:6px 12px}
.code-switch button[aria-pressed=true]{color:var(--accent);background:white;border-color:#dbe7e1;box-shadow:0 1px 3px #01291e14}
.code-files{background:#f8faf9;padding:14px 10px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
.code-group+.code-group{margin-top:16px}
#projectCode h3{color:#526a64;letter-spacing:0;text-transform:none;font-size:13px;padding:5px 10px 6px}
.code-group button{background:none;border:0;border-radius:6px;width:100%;font-size:13px;color:#425853;justify-content:start;padding:6px 8px 6px 19px;font-weight:450}
.code-group button:hover{background:#edf3f0}
.code-group button[aria-current=true]{background:#d6f1e7;font-weight:630;color:#075b49}
.code-group button span{width:20px;flex:none;color:#687b75;font:700 11px/1.5 ui-monospace,monospace;text-align:center}
.code-group .file-py{color:#2767a2}
.code-group .file-json{color:#985510}
.code-group .file-md{color:#6948a7}
.code-picker{display:none}
.code-pane{min-height:0;display:grid;grid-template-rows:auto auto minmax(0,1fr) auto;background:#102027;color:#dce7ea;color-scheme:dark}
.code-bar,.code-footer{display:flex;align-items:center;gap:10px;padding:9px 16px;font-size:12px;background:#1a3039;color:#b1c8cc}
.code-bar strong{font:550 13px/1.4 ui-monospace,monospace;color:#e3f2ef;text-overflow:ellipsis;overflow:hidden;white-space:nowrap}
.code-bar button{color:inherit;flex:none;font-size:12px}
.code-bar button:hover,.code-bar button[aria-pressed=true]{background:#33525b;color:white}
.code-bar button:first-of-type{margin-left:auto}
.code-changed,.code-dirty{color:#ffcb77;white-space:nowrap;flex:none}
.code-dirty::before{content:"";display:inline-block;width:7px;height:7px;background:currentColor;border-radius:50%;margin-right:6px}
.code-bar .code-action{color:#10372e;background:#8ee4c5;border:0}
.code-bar .code-action:hover{background:#b4f1db;color:#10372e}
.code-notice{display:flex;gap:8px;align-items:center;justify-content:space-between;grid-row:2;padding:8px 14px;background:#49342c;color:#ffe0c5;font-size:13px}
.code-notice button{color:inherit;white-space:normal;flex:none}
.code-notice button:hover{background:#67483b}
.code-footer{grid-row:4;justify-content:space-between;border-top:1px solid #253a44;background:#13272e;padding-block:7px}
.code-footer span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.code-footer span:last-child{flex:none}
.code-note{grid-row:3;align-self:center;justify-self:center;max-width:490px;padding:20px;text-align:center;color:#c3d6da}
.code-surface{grid-row:3;position:relative;min-height:0;--gutter:5.2em;--end:20px}
#projectCode pre,#projectCode .code-input{
  position:absolute;inset:0;overflow:auto;overscroll-behavior:contain;border-radius:0;padding:14px 0;
  white-space:pre;background:none;color:inherit;font:13px/22px "JetBrains Mono","Cascadia Mono",ui-monospace,monospace;
  font-variant-ligatures:none;tab-size:4;outline-offset:-2px;scrollbar-color:#456069 #102027
}
#projectCode .code-input{
  resize:none;border:none;left:var(--gutter);width:calc(100% - var(--gutter));height:100%;min-height:0;
  padding-right:var(--end);caret-color:#affeec;color:transparent;-webkit-text-fill-color:transparent;outline:0
}
#projectCode .editing pre{pointer-events:none;user-select:none;scrollbar-color:transparent transparent}
#projectCode .editing:focus-within::after{content:"";position:absolute;inset:0 auto 0 0;width:3px;background:#72d9b6;pointer-events:none}
#projectCode .code-input::selection{background:#599cca66;color:transparent}
#projectCode .code-input[wrap=soft]{white-space:pre-wrap;overflow-wrap:anywhere}
@media(forced-colors:active){
  #projectCode .editing pre{visibility:hidden}
  #projectCode .code-input{color:CanvasText;-webkit-text-fill-color:CanvasText}
}
#projectCode code{font:inherit;display:block;width:max-content;min-width:100%}
#projectCode .source-line{display:block;padding:0 var(--end) 0 var(--gutter);min-height:22px}
/* Chromium reserves only the caret pixel after the longest unwrapped line
   in an overflowing textarea. Keep both layers aligned at the right edge. */
#projectCode .editing pre:not(.wrap) .source-line{padding-right:1px}
#projectCode .source-line:hover{background:#192e37}
#projectCode .source-line::before{
  content:attr(data-number);display:inline-block;position:sticky;left:0;box-sizing:border-box;
  width:4em;padding-right:1em;margin:0 1.2em 0 calc(-1 * var(--gutter));color:#819ba4;background:#102027;
  border-right:1px solid #253b42;text-align:right;user-select:none
}
#projectCode pre.wrap{white-space:pre-wrap;overflow-wrap:anywhere}
#projectCode pre.wrap code{width:100%}
.code-confirm{margin:auto;border:0;border-radius:14px;padding:22px;width:min(510px,94vw);color:var(--ink);box-shadow:0 12px 48px #0e242e55}
.code-confirm::backdrop{background:#07192288}
.code-confirm p{font-size:14px;margin:12px 0 20px;overflow-wrap:anywhere}
.code-confirm div{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}
.code-confirm .code-discard{color:#a8423e}
@media(max-width:1020px){
  .code-scope{display:none}
}
@media(max-width:820px){
  #projectCode{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto minmax(0,1fr)}
  #projectCode.has-map{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto minmax(0,1fr) min(23dvh,165px)}
  .flow-mini{grid-column:1}
  .code-files{display:none}
  .code-picker{display:block;align-self:center;border:none;border-radius:0;padding:10px 15px;background:#f4f8f6;font-weight:600}
  #projectCode .code-top{padding:9px 12px;gap:7px}
  .code-bar{padding:6px 10px;gap:6px}
  .code-bar strong{display:none}
}
@media(max-width:600px){
  #projectCode{width:100vw;height:100dvh;border-radius:0}
  #projectCode .code-top{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto}
  .code-switch{grid-row:2;grid-column:1/-1;width:100%}
  .code-switch button{flex:1}
  #projectCode pre,#projectCode .code-input{font-size:12px}
  .code-surface{--end:10px}
  .code-bar button[aria-label="Копировать"]{font-size:0;gap:0}
  .code-bar button{padding:7px 6px}
  .code-notice{flex-wrap:wrap}
  .code-footer{padding:8px;font-size:11px}
}
@media(max-width:440px){
  .code-bar{padding-inline:6px;gap:3px}
  .code-bar .code-action .i{display:none}
}
@media(max-width:350px){
  .code-dirty{font-size:0}
  .code-dirty::before{margin:0;vertical-align:middle}
}`
