// The standalone demo and both hosts embed these functions by source.
// Keep validation and the choices offered in the inspector in one place.
export function stateFieldSchema() {
  const builtins = {
    question: 'str', text: 'str', ticket_id: 'str', revision: 'int',
    visits: 'dict[str, int]', iteration: 'int', fork: 'str', branch: 'str',
    branch_path: 'list[str]', branches: 'dict[str, str]', branch_states: 'dict[str, dict]',
    review: 'dict | None', last_resume_id: 'str', route: 'str', status: 'str',
    reason: 'str', trace: 'Annotated[list[dict], add]',
  }
  const reserved = new Set(('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield ' +
    'metadata interrupt_id constructor prototype').split(' '))
  const sensitive = /(?:api|access|private)[_-]?key|token|password|passwd|secret|credential|authorization|cookie/i
  const types = [
    'str', 'int', 'float', 'bool', 'list', 'list[AnyMessage]', 'list[str]', 'list[int]', 'list[float]', 'list[dict]',
    'dict', 'dict[str, str]', 'dict[str, int]', 'dict[str, float]', 'dict[str, bool]',
  ]
  function problem(name) {
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name))
      return 'Начните с латинской буквы. Можно добавить цифры и _. Допустимо до 64 символов.'
    if (Object.hasOwn(builtins, name) || reserved.has(name)) return 'Это имя занято в Python или LangGraph.'
    if (sensitive.test(name)) return 'Выберите другое имя. Ключи и пароли нельзя хранить в State.'
    return ''
  }
  function reducers(type) {
    if (type === 'bool') return ['replace']
    if (type === 'list[AnyMessage]') return ['add_messages']
    if (type === 'list') return ['replace', 'add', 'add_messages']
    return ['replace', type.startsWith('dict') ? 'merge' : 'add']
  }
  function annotation({ name, type, reducer }) {
    const op = reducer === 'merge' ? 'or_' : reducer
    return name + ': ' + (reducer === 'replace' ? type : 'Annotated[' + type + ', ' + op + ']')
  }
  return { builtins, types, problem, reducers, annotation }
}

export function validStateFields(fields) {
  if (!Array.isArray(fields) || !fields.length || fields.length > 64) return false
  const schema = stateFieldSchema()
  const names = new Set()
  for (const field of fields) {
    if (!field || typeof field !== 'object' || Object.keys(field).length !== 3 ||
        !['name', 'type', 'reducer'].every(key => Object.hasOwn(field, key)) ||
        schema.problem(field.name) || names.has(field.name) ||
        !schema.types.includes(field.type) || !schema.reducers(field.type).includes(field.reducer)) return false
    names.add(field.name)
  }
  return true
}

export const stateStyle = `
#panel .schema-list{display:grid;gap:7px}
#panel .schema-row{display:flex;align-items:center;gap:4px;padding:3px;border:1px solid var(--line);border-radius:10px}
#panel .schema-row button:first-child{flex:1;display:grid;gap:3px;justify-items:start;justify-content:stretch;text-align:left;padding:5px 7px}
#panel .schema-row code{font:600 13px/1.45 ui-monospace,monospace;color:var(--ink)}
#panel .schema-row small{font-weight:400}
#panel .schema-row button:last-child{flex:none;color:var(--muted)}
#panel .schema-row button:last-child:hover{color:#ac3333;background:#fff0ee}
#panel .schema-type{color:var(--accent);font-weight:570}
#panel .schema-edit input,#panel .schema-edit select{font-size:13px;padding:7px 9px}
#panel .schema-edit input,#panel .schema-edit .schema-types{font-family:ui-monospace,monospace}
#panel .schema-edit input[aria-invalid=true]{border-color:#b45532}
#panel .schema-error{color:#a63625}
#panel .schema-sample{display:grid;gap:5px;padding:9px 10px;background:#eff8f5;border-radius:8px}
#panel .schema-sample code{color:#146552;font:12px/1.5 ui-monospace,monospace}
#panel .schema-sample small{color:#355e54}
#panel .schema-edit pre{padding:10px 11px;line-height:1.55;border-radius:8px}
#panel .schema-actions{display:flex;gap:7px}
#panel .schema-actions button:first-child{flex:1}
#panel .schema-system{display:grid;gap:6px}
#panel .schema-system code{font:12px/1.5 ui-monospace,monospace}
@container(max-width:920px){
  #editor.schema #inspector{scroll-padding-block:54px}
  #panel .schema-edit{gap:7px}
  #panel .schema-actions{position:sticky;bottom:0;align-self:end;background:white;padding:6px 0}
  #panel .schema-edit :is(input,select){padding:6px 7px}
}
@container(min-width:335px) and (max-width:920px){
  #panel .schema-edit label{grid-template-columns:72px minmax(0,1fr);align-items:center}
}
`

export function createStateEditor({ el, btn, details, panel, read, commit, openCode, renderSource,
  extras = () => [], users = () => [], openNode, current = () => null, example }) {
  const schema = stateFieldSchema()
  const labels = { replace: 'Замена', add: 'Сложение · add', merge: 'Объединение · or_', add_messages: 'История · add_messages' }
  let draft

  function reset() { draft = null }
  function start(index, remove = false) {
    const original = read()[index]
    draft = { index, remove, field: original ? { ...original } : { name: '', type: 'str', reducer: 'replace' } }
    render()
    panel.parentElement.scrollTop = 0
    panel.querySelector('input, .schema-cancel').focus({ preventScroll: true })
  }
  function finish(save) {
    const { index, remove, field } = draft
    reset()
    if (save) {
      const next = read().slice()
      if (remove) next.splice(index, 1)
      else next[index] = field
      commit(next)
    } else render()
    const rows = panel.querySelectorAll('.schema-row button:first-child')
    const target = rows[index] ?? (remove && save ? rows[rows.length - 1] : null) ?? panel.querySelector('.schema-add')
    target?.focus()
  }
  function actions(label) {
    const row = el('div', 'schema-actions')
    const save = btn(label, () => finish(true), draft.remove ? 'stop compact' : 'primary compact')
    row.append(save, btn('Отмена', () => finish(false), 'schema-cancel compact'))
    return row
  }
  function sample(box, { type, reducer }) {
    if (reducer === 'add_messages') {
      box.replaceChildren(
        el('small', '', 'Сообщение с тем же ID заменяет предыдущее. Новый ID добавляет сообщение в конец.'),
        el('code', '', '1 «А» + 1 «Б» → 1 «Б»'),
        el('code', '', '1 «А» + 2 «Б» → 1 «А», 2 «Б»'),
      )
      return
    }
    const [before, after, sum] = {
      bool: ['False', 'True'], str: ['"А"', '"Б"', '"АБ"'], int: ['2', '3', '5'],
      float: ['1.5', '2.0', '3.5'], 'list[int]': ['[1]', '[2]', '[1, 2]'],
      'list[float]': ['[1.5]', '[2.0]', '[1.5, 2.0]'], 'list[dict]': ['[{}]', '[{"x": 1}]', '[{}, {"x": 1}]'],
      'dict[str, str]': ['{"x": "А"}', '{"y": "Б"}'], 'dict[str, float]': ['{"x": 1.5}', '{"y": 2.0}'],
      'dict[str, bool]': ['{"x": False}', '{"y": True}'],
    }[type] ?? (type.startsWith('dict') ? ['{"x": 1}', '{"y": 2}'] : ['["А"]', '["Б"]', '["А", "Б"]'])
    const description = {
      replace: 'Узел заменяет предыдущее значение. За один шаг поле обновляет один узел.',
      add: type === 'str' ? 'Новая строка дописывается в конец.' : type.startsWith('list')
        ? 'Узел возвращает список новых элементов. Они добавляются в конец.' : 'Узел возвращает прибавку к текущему числу.',
      merge: 'Ключи словарей объединяются. При совпадении ключа используется новое значение.',
    }
    let result = before + ' → ' + after
    if (reducer === 'add') result = before + ' + ' + after + ' → ' + sum
    if (reducer === 'merge') result = before + ' | ' + after + ' → ' + before.slice(0, -1) + ', ' + after.slice(1)
    box.replaceChildren(el('small', '', description[reducer]), el('code', '', result))
  }
  function edit() {
    const { field, index, remove } = draft
    const original = read()[index]
    const box = el('section', 'schema-edit stack')
    box.onkeydown = event => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        finish(false)
      }
    }
    panel.append(box)
    if (remove) {
      const usedBy = users(field.name)
      if (usedBy.length) {
        box.append(el('h2', '', field.name), el('p', 'note', 'Перед удалением снимите отметки чтения и записи в этих блоках.'))
        if (usedBy.some(n => n.kind === 'python' || n.kind === 'router')) {
          box.append(el('small', '', 'Если функция использует поле в выражении, сначала измените её код в graph.py.'))
        }
        for (const n of usedBy) box.append(btn(n.label, () => { reset(); openNode(n) }, 'compact'))
        box.append(btn('Отмена', () => finish(false), 'schema-cancel compact'))
        return
      }
      box.append(el('h2', '', 'Удалить ' + field.name + '?'),
        el('p', 'note caution', 'Объявление исчезнет из State. Проверьте все обращения к полю в Python.'),
        actions('Удалить поле'))
      return
    }
    box.append(el('h2', '', original ? 'Изменить поле' : 'Новое поле State'))
    function control(title, tag, cls) {
      const label = el('label', '', title)
      const input = el(tag, cls)
      input.setAttribute('aria-label', title)
      label.append(input)
      box.append(label)
      return input
    }
    const name = control('Имя поля', 'input')
    name.value = field.name
    name.placeholder = 'Например, history'
    name.spellcheck = false
    name.autocomplete = 'off'
    const error = el('small', 'schema-error')
    error.id = 'state-name-error'
    error.setAttribute('role', 'alert')
    name.setAttribute('aria-describedby', error.id)
    box.append(error)
    const type = control('Тип поля', 'select', 'schema-types')
    for (const t of schema.types) type.add(new Option(t, t))
    type.value = field.type
    const reducer = control('Редьюсер', 'select')
    const example = el('div', 'schema-sample')
    const code = el('pre')
    const warning = el('small', '', 'Проверьте обращения к полю в Python после переименования.')
    const buttons = actions('Применить')
    box.append(example, code, warning, buttons)
    function preview() {
      field.name = name.value
      const duplicate = read().some((f, i) => f.name === field.name && i !== index) || extras().includes(field.name)
      const problem = schema.problem(field.name) || (duplicate ? 'В State уже есть поле с таким именем.' : '')
      error.textContent = problem
      error.hidden = !field.name || !problem
      name.setAttribute('aria-invalid', String(!error.hidden))
      warning.hidden = !original || !!problem || field.name === original.name
      buttons.firstChild.disabled = !!problem || !!original && field.name === original.name &&
        field.type === original.type && field.reducer === original.reducer
      const line = schema.annotation({ ...field, name: problem ? 'field' : field.name })
      if (renderSource) renderSource(code, 'state.py', line)
      else code.textContent = line
    }
    name.oninput = preview
    name.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing && !buttons.firstChild.disabled) {
        event.preventDefault()
        finish(true)
      }
    }
    reducer.onchange = () => {
      field.reducer = reducer.value
      sample(example, field)
      preview()
    }
    type.onchange = () => {
      field.type = type.value
      const choices = schema.reducers(field.type)
      reducer.replaceChildren(...choices.map(key => new Option(labels[key], key)))
      reducer.value = choices.includes(field.reducer) ? field.reducer : choices[0]
      reducer.disabled = choices.length === 1
      reducer.onchange()
    }
    type.onchange()
  }
  function render() {
    panel.replaceChildren()
    if (draft) return edit()
    const fields = read()
    const heading = el('div', 'row spread')
    heading.append(el('h2', '', 'Схема State'), el('span', 'badge', fields.length + ' из 64'))
    const add = btn('Добавить поле', () => start(fields.length), 'schema-add primary', 'plus')
    add.disabled = fields.length >= 64
    panel.append(heading)
    if (!fields.length) panel.append(el('p', '', 'Добавьте поле для данных между шагами. Редьюсер определяет, как узлы обновляют его значение.'))
    panel.append(add)
    if (fields.length) {
      const list = el('div', 'schema-list')
      fields.forEach(({ name, type, reducer }, index) => {
        const row = el('div', 'schema-row')
        const change = btn('', () => start(index), 'flat')
        const remove = btn('', () => start(index, true), 'flat', 'trash')
        change.setAttribute('aria-label', change.title = 'Редактировать · ' + name)
        remove.setAttribute('aria-label', remove.title = 'Удалить · ' + name)
        const info = el('small')
        info.append(el('span', 'schema-type', type), ' · ' + labels[reducer])
        change.append(el('code', '', name), info)
        const uses = users(name)
        if (uses.length) change.append(el('small', '', 'В блоках · ' + uses.map(n => n.label).join(', ')))
        row.append(change, remove)
        list.append(row)
      })
      panel.append(list)
    }
    const custom = extras()
    if (custom.length) panel.append(el('p', 'note', 'Поля со своей аннотацией редактируются в Python. ' + custom.join(', ')))
    const selected = current()
    if (selected) {
      const link = btn('Чтение и запись', () => openNode(selected), 'access-link')
      link.append(el('small', '', selected.label + ' →'))
      panel.append(link)
    }
    if (example) {
      const demo = btn('Пример State', example, 'compact', 'loop')
      demo.title = 'Открыть учебную схему со счётчиком проходов и историей в Lab'
      panel.append(demo)
    }
    if (openCode) panel.append(btn('Открыть agent/state.py', openCode, 'compact', 'code'))
    const system = el('div', 'schema-system')
    system.append(el('small', '', 'Схема встроенных полей доступна только для чтения.'))
    for (const [name, type] of Object.entries(schema.builtins)) system.append(el('code', '', name + ': ' + type))
    panel.append(details('Системные поля · ' + Object.keys(schema.builtins).length, system))
  }
  return { render, reset, get editing() { return !!draft && !!panel.querySelector('.schema-edit') } }
}
