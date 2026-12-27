// The standalone editor embeds both functions by source. Node and field
// definitions are checked by validDraft before checking these references.
export function validStateAccess(flow) {
  if (!flow || typeof flow !== 'object') return false
  if (!Object.hasOwn(flow, 'state_access')) return true
  const access = flow.state_access
  if (!access || typeof access !== 'object' || Array.isArray(access) || !Object.keys(access).length ||
      !Array.isArray(flow.nodes) || !Array.isArray(flow.state_fields ?? [])) return false
  const kinds = new Map(flow.nodes.map(node => [node.id, node.kind]))
  const custom = new Set((flow.state_fields ?? []).map(field => field.name))
  const inputs = new Set(['question', 'text', ...custom])
  const valid = (names, allowed) => Array.isArray(names) && names.length <= allowed.size &&
    names.length === new Set(names).size && names.every(name => allowed.has(name))
  return Object.entries(access).every(([id, value]) => {
    const kind = kinds.get(id)
    if (!kind || ['start', 'end', 'tool', 'model'].includes(kind)) return false
    const outputs = kind === 'router' ? new Set() : kind === 'python' ? inputs : custom
    const inferred = value?.inferred === true && (kind === 'python' || kind === 'router')
    return !!value && typeof value === 'object' && Object.keys(value).length === (inferred ? 3 : 2) &&
      Object.hasOwn(value, 'reads') && Object.hasOwn(value, 'writes') &&
      valid(value.reads, inputs) && valid(value.writes, outputs)
  })
}

export const accessStyle = `
#panel .state-access-editor{display:grid;gap:10px;grid-template-columns:minmax(0,1fr);overflow-wrap:anywhere}
#panel .access-heading{display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap}
#panel .access-heading button{color:var(--accent)}
#panel .access-origin{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
#panel .access-kind{color:#4057a6;background:#edf1ff;border-radius:6px;padding:2px 6px;font-weight:600}
#panel .access-partial{color:#8f4b07}
#panel .access-origin code{font:12px/1.45 ui-monospace,monospace}
#panel .access-table{border:1px solid var(--line);border-radius:10px;border-spacing:0;table-layout:fixed;width:100%;font-size:12px}
#panel .access-table :is(th,td){text-align:center;padding:0}
#panel .access-table th{text-align:left;padding:6px 8px;font-weight:550}
#panel .access-table th small{display:block;font-weight:400;font-size:11px}
#panel .access-table th code{font:600 12px/1.5 ui-monospace,monospace}
#panel .access-table thead th{background:var(--soft);font-size:11px;color:var(--muted)}
#panel .access-table thead th:first-child{border-top-left-radius:9px}
#panel .access-table thead th:last-child{border-top-right-radius:9px}
#panel .access-table thead th+th{text-align:center;width:52px;padding-inline:0;color:var(--accent)}
#panel .access-table thead th+th+th{color:#4057a6}
#panel .access-table tbody :is(th,td){border-top:1px solid var(--line)}
#panel .access-table tbody tr:hover{background:#f9fbfa}
#panel .access-table label{display:grid;place-items:center;cursor:pointer;padding:12px 0}
#panel .access-table input{width:16px;height:16px;margin:0;padding:0;accent-color:var(--accent);cursor:pointer}
#panel .access-table td+td input{accent-color:#4057a6}
#panel .access-table .access-value{color:#4057a6}
#panel .access-help{display:grid;gap:4px;padding:8px 10px;background:#eff8f5;border-radius:8px;color:#355e54}
#panel .access-preview pre{padding:9px 10px;font-size:11.5px;line-height:1.55;max-height:176px;overflow:auto}
#panel .access-actions{display:flex;gap:6px;position:sticky;bottom:0;background:white;padding:6px 0}
#panel .access-actions button:first-child{flex:1}
#inspector:has(.state-access-editor){scroll-padding-block:54px}
`

export function stateAccessEditor({ el, btn, panel, node, flow, analysis, linked, commit, cancel, openCode, openState, renderSource }) {
  const { id, kind } = node
  const python = kind === 'python' || kind === 'router'
  const agent = ['agent', 'loop', 'parallel', 'subgraph'].includes(kind)
  const saved = Object.hasOwn(flow.state_access ?? {}, id) ? flow.state_access[id] : null
  const inferred = python && (saved ? saved.inferred === true : !!linked)
  const manual = python && linked && !inferred
  const readOnly = inferred && linked && analysis?.partial
  const custom = flow.state_fields ?? []
  const fieldType = name => custom.find(f => f.name === name)?.type ?? 'str'
  // Read order can affect model input. Keep the order from Python even if
  // the user toggles a write on a field higher up in the table.
  const reads = new Set(saved?.reads)
  const writes = new Set(saved?.writes)
  const editor = el('section', 'state-access-editor')
  const heading = el('div', 'access-heading')
  heading.append(el('h2', '', 'Поля State'), btn('Схема State', openState, 'compact'))
  const summary = el('small')
  summary.setAttribute('role', 'status')
  editor.append(heading, el('strong', '', node.label))
  if (inferred || manual) {
    const origin = el('small', 'access-origin')
    const fn = analysis?.function ?? node.config.action ?? node.config.router
    origin.append(el('span', 'access-kind', inferred ? 'Из Python' : 'STATE_ACCESS'),
      el('code', '', fn + (analysis?.line ? ' · стр. ' + analysis.line : '')))
    if (analysis?.partial) {
      origin.append(el('span', 'access-partial', 'Частично · видны только распознанные поля. Проверьте динамические ключи и вызовы других функций в коде.'))
    }
    if (analysis?.internal_reads?.length) origin.append(el('span', '', 'Служебные поля · ' + analysis.internal_reads.join(', ')))
    editor.append(origin)
  }
  editor.append(summary)

  const table = el('table', 'access-table')
  table.setAttribute('aria-label', 'Поля State · ' + node.label)
  const head = el('thead'), body = el('tbody'), titles = el('tr')
  for (const text of ['Поле', 'Читает', 'Пишет']) titles.append(el('th', '', text))
  head.append(titles)
  table.append(head, body)
  editor.append(table)

  function output({ type, reducer }) {
    if (python) return 'из функции Python'
    if (reducer === 'add_messages') return 'сообщение ИИ'
    const text = kind === 'condition' ? 'yes / no' : 'текст'
    if (type === 'list[dict]') return '[{' + id + ' → ' + text + '}]'
    const value = type.includes('int') ? '1' : type.includes('float') ? '1.0' : type.includes('bool') ? 'успех шага' : text
    if (type.startsWith('dict')) return '{' + id + ' → ' + value + '}'
    return type.startsWith('list') ? '[' + value + ']' : value
  }
  function choice(name, selection, hint) {
    const cell = el('td'), label = el('label'), input = el('input')
    input.type = 'checkbox'
    input.checked = selection.has(name)
    if (readOnly) input.disabled = true
    label.title = (selection === reads ? 'Читать · ' : 'Записывать · ') + name
    input.setAttribute('aria-label', label.title)
    input.onchange = () => {
      if (input.checked) selection.add(name)
      else selection.delete(name)
      if (hint) hint.hidden = !input.checked
      preview()
    }
    label.append(input)
    cell.append(label)
    return cell
  }
  for (const field of [{ name: 'question', type: 'str' }, { name: 'text', type: 'str' }, ...custom]) {
    const row = el('tr'), title = el('th')
    const { name, type, reducer } = field
    title.scope = 'row'
    title.append(el('code', '', name), el('small', '', type + (reducer && reducer !== 'replace' ? ' · ' + reducer : '')))
    row.append(title, choice(name, reads))
    if (kind === 'router' || !reducer && !python) {
      const blocked = el('td', 'muted', '—')
      blocked.title = kind === 'router' ? 'Роутер выбирает переход' : 'Полем управляет граф'
      row.append(blocked)
    } else {
      const hint = el('small', 'access-value', '← ' + output(field))
      hint.hidden = !writes.has(name)
      title.append(hint)
      row.append(choice(name, writes, hint))
    }
    body.append(row)
  }
  const help = el('small', 'access-help')
  editor.append(help)
  if (!python && !custom.length) editor.append(el('small', '', 'Для записи результата добавьте поле в разделе «Схема State».'))
  const code = el('pre')
  if (!inferred) {
    const snippet = el('details', 'access-preview')
    snippet.append(el('summary', '', 'Python · STATE_ACCESS'), code)
    editor.append(snippet)
  }
  const source = openCode && btn('Открыть agent/graph.py', openCode, 'compact', 'code')
  if (source) editor.append(source)
  const actions = el('div', 'access-actions')
  const selected = () => ({ reads: [...reads], writes: [...writes] })
  const save = btn('Применить', () => {
    if (!inferred) return commit(selected())
    commit(reads.size || writes.size ? { ...selected(), inferred: true } : null)
  }, 'primary compact')
  const reset = inferred ? btn('Отмена', cancel, 'compact') :
    btn(manual ? 'Из Python' : 'По умолчанию', () => commit(null), 'compact')
  reset.disabled = !saved
  reset.title = inferred ? 'Отменить выбор' : manual ? 'Снять ограничения STATE_ACCESS и определить поля из функции' : 'Вернуть стандартное поведение узла'
  actions.append(save, reset)
  if (!readOnly) editor.append(actions)
  panel.append(editor)

  function preview() {
    const data = selected()
    const changed = key => inferred
      ? data[key].length !== saved[key].length || data[key].some(name => !saved[key].includes(name))
      : JSON.stringify(data[key]) !== JSON.stringify(saved[key])
    const dirty = saved ? ['reads', 'writes'].some(changed) :
      !!(reads.size || writes.size)
    editor.toggleAttribute('data-dirty', dirty)
    save.disabled = !dirty && (!!saved || !python || inferred)
    if (source) source.disabled = dirty
    summary.textContent = !inferred && !saved && !dirty ? 'По умолчанию' : 'Чтение · ' + reads.size + '   /   Запись · ' + writes.size
    if (inferred) {
      reset.disabled = !dirty
      if (readOnly) {
        help.textContent = 'Измените функцию в graph.py. После сохранения кода конструктор заново определит поля.'
        return
      }
      help.textContent = linked
        ? 'Чтобы заменить ключ, снимите одну отметку и поставьте другую в том же столбце. Изменения попадут в функцию в graph.py.'
        : 'Откройте связанный проект в конструкторе для синхронизации с функцией Python.'
      for (const key of ['reads', 'writes']) {
        const old = saved?.[key] ?? []
        const removed = old.filter(name => !data[key].includes(name))
        const added = data[key].filter(name => !old.includes(name))
        if (removed.length === 1 && added.length === 1) {
          help.append(el('code', '', (key === 'reads' ? 'Чтение' : 'Запись') + ' · ' + removed[0] + ' → ' + added[0]))
          if (fieldType(removed[0]) !== fieldType(added[0])) {
            help.append(el('span', 'access-partial', 'Типы полей различаются. Проверьте выражение в Python перед запуском.'))
          }
        } else if (removed.length && added.length) {
          help.append(el('span', 'access-partial', 'Заменяйте по одному полю в столбце за раз.'))
          save.disabled = true
        } else if (key === 'reads') {
          if (added.length) help.append(el('span', '', 'Добавится вызов ' + (analysis?.param || 'state') + '.get для каждого нового поля. Используйте его результат в коде функции.'))
          if (removed.length) help.append(el('span', '', 'Если значение участвует в выражении, удалите чтение в Python.'))
        } else {
          if (removed.length) help.append(el('span', '', 'Из простого return удалится запись вместе с её значением.'))
          if (added.length) {
            const initial = name => {
              const type = fieldType(name)
              return type.startsWith('list') ? '[]' : type.startsWith('dict') ? '{}' :
                { str: '"…"', int: '1', float: '1.0', bool: 'True' }[type]
            }
            help.append(el('span', '', 'В return добавятся начальные значения. Замените их в Python.'),
              el('code', '', added.map(name => name + ' → ' + initial(name)).join(', ')))
          }
        }
      }
      return
    }
    if (python) {
      help.textContent = 'После применения функция получит только выбранные входы и служебные данные. ' +
        (kind === 'router' ? 'Роутер возвращает имя перехода.' : 'Можно вернуть только поля, отмеченные для записи.')
      if (manual) {
        if (analysis) help.append(el('span', '', 'В коде · ↓ ' + (analysis.reads.join(', ') || '—') + ' · ↑ ' + (analysis.writes.join(', ') || '—')))
        help.append(el('span', '', 'Кнопка «Из Python» удалит ручное правило. Функция снова получит весь State.'))
      }
    } else {
      const use = agent ? 'Выбранные данные получит модель.' :
        kind === 'condition' ? 'Условие проверит выбранные данные.' :
        kind === 'prompt' ? 'Вставьте {text} в шаблон для подстановки данных. {question} сохранит исходный вопрос.' :
        kind === 'join' ? 'Выбранные данные дополнят результат объединения.' :
        kind === 'approval' ? 'Выбранный текст увидит проверяющий.' : 'Выбранный текст получит каждая ветка.'
      help.textContent = reads.size ? use : 'Без выбранных входов узел использует обычный ввод.'
      if (reads.size > 1) help.append(el('code', '', data.reads.join(' → ')))
      if (reads.size) help.append(el('span', '', 'Если все входы пусты, шаг остановится. Заполните поле на предыдущем шаге или в отладчике.'))
    }
    const entry = JSON.stringify(id) + ': {\n  "reads": ' + JSON.stringify(data.reads) +
      ',\n  "writes": ' + JSON.stringify(data.writes) + '\n}'
    if (renderSource) renderSource(code, 'graph.py', entry)
    else code.textContent = entry
  }
  preview()
}
