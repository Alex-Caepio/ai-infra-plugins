// Debug controls are local to the canvas. Only executable node IDs go to
// LangGraph. No breakpoints or user edits are embedded in generated Python.
export const debugStyle = `
#debugger{border:0;border-left:1px solid var(--line);border-radius:0 6px 6px 0;padding:7px 9px;color:#61489f}
#debugger[aria-pressed=true],#debugger:hover{background:#eee9fc}
.card .breakpoint{position:absolute;left:-13px;top:-11px;width:24px;height:24px;padding:0;border-radius:50%;border:1px solid #d6dfdd;background:white;z-index:1;box-shadow:0 1px 3px #364d4922}
.breakpoint::before,.debug-dot::before{content:'';display:inline-block;width:10px;height:10px;background:white;border-radius:50%;border:2px solid #c5929e}
.breakpoint:is([aria-pressed=true],:hover)::before,.debug-dot::before{background:#d32e50;border-color:#d32e50}
#editor:not(.debugging) .card:not(:hover,:focus-within) .breakpoint[aria-pressed=false]{opacity:0;pointer-events:none}
#editor.streaming .card .breakpoint{display:none}
#editor .card.debug-next{background:#f5f2ff;border-color:#7955c9;box-shadow:0 0 0 3px #7955c9,0 0 0 9px #7955c921}
#editor .card.debug-next .icon{background:#e8e0ff;color:#6042a6}
#panel .debug-heading{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
#panel .debug-heading select{padding:5px 8px;width:auto;font-size:12px}
#panel .debug-pause{background:#f5f2ff;color:#51368d;border:1px solid #dfd6f7;padding:10px;border-radius:10px;display:grid;gap:8px}
#panel .debug-pause small{color:#66578a}
#panel .debug-pause strong{font-size:13px}
#panel .debug-path{display:flex;gap:5px;flex-wrap:wrap}
#panel .debug-path button{white-space:normal;overflow-wrap:anywhere;font-size:12px;padding:4px 7px;text-align:left;color:#51368d;background:white;border-color:#d8cdf2}
#panel .debug-tools{display:grid;grid-template-columns:1fr 1.65fr;gap:6px}
#panel .debug-tools button{padding:8px 4px;gap:4px;white-space:normal}
#panel .debug-tools .proceed{background:#6745ae;border-color:#6745ae;color:white}
#panel .debug-tools .proceed:hover{background:#573b94}
#panel .debug-tools .paid{background:#3454d1;border-color:#3454d1}
#panel .debug-inspector{display:grid;gap:8px}
#panel .debug-inspector select,#panel .debug-inspector textarea{font:13px/1.5 ui-monospace,monospace;padding:7px 9px}
#panel .debug-inspector textarea{min-height:84px;resize:vertical;tab-size:2}
#panel .debug-inspector pre{overflow:auto;max-height:240px;padding:10px;user-select:text}
#panel .debug-before{max-height:76px;overflow:auto;white-space:pre-wrap;padding:6px 9px;border-radius:6px;background:#fff3dc;color:#844313}
#panel .debug-fields{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
#panel .debug-fields button{font:12px/1.45 ui-monospace,monospace;padding:3px 6px;white-space:normal;color:var(--accent);background:#ebfaf4;border-color:#c8ece0}
#panel .debug-invalid{color:#a63625}
#panel .debug-dot{justify-content:flex-start;gap:7px;text-align:left;overflow-wrap:anywhere;white-space:normal;padding:5px 8px;font-size:12px}
#panel .debug-dot::before{width:7px;height:7px;flex:none}
#editor.debugging #panel{gap:10px}
#editor.debugging #feedback:not(.note){display:none}
@container(max-width:600px){
  #debugger span:last-child{display:none}
  #bar #debugger{padding:6px}
  #editor.debugging main{grid-template-rows:41% minmax(0,1fr)}
}
@container(max-width:380px){
  #editor:not(.standalone) #bar button{padding:4px}
  #editor:not(.standalone) #status{max-width:38%;white-space:normal;line-height:1.15;padding:4px}
}
@container(min-width:921px){
  #editor.debugging main{grid-template-columns:176px minmax(0,1fr) clamp(305px,26%,385px)}
}
@container(min-width:1231px){
  #editor.debugging main{grid-template-columns:202px minmax(0,1fr) clamp(305px,26%,385px)}
}
`

export function createFlowDebugger({ el, btn, details, node, nodes, fields = () => [], panel, render, focus, submit, switchProvider, trusted }) {
  const stops = new Set()
  let scopeId = '', field = '', draft, baseline
  const allowed = n => n && !['start','end','model','tool'].includes(n.kind)
  const ids = () => [...stops].filter(key => allowed(node(key)))
  const name = key => node(key)?.label ?? key
  const clear = () => { scopeId = field = ''; baseline = draft = null }
  const format = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  function accept(previous, result, action) {
    const current = result.debug
    if (!current) return
    const reopened = previous?.thread_id !== result.thread_id
    if (reopened) {
      clear()
      if (action === 'status') {
        stops.clear()
        for (const id of current.breakpoints) stops.add(id)
      }
    } else if (previous.debug?.checkpoint_id !== current.checkpoint_id || result.status !== previous.status) {
      baseline = previous.debug?.scopes
      draft = null
      if (action !== 'edit') field = ''
    }
    if (!current.scopes.some(s => s.id === scopeId) || !scopeId && action !== 'edit') {
      scopeId = current.scopes.find(s => stops.has(s.id))?.id ?? current.scopes[1]?.id ?? ''
    }
  }

  function marker(n) {
    if (!allowed(n)) return
    const active = stops.has(n.id)
    const b = btn('', e => {
      active ? stops.delete(n.id) : stops.add(n.id)
      render()
      if (!e.detail) panel.getRootNode().querySelector('.card[data-id="' + n.id + '"] .breakpoint')?.focus()
    }, 'breakpoint')
    b.title = (active ? 'Снять точку останова' : 'Поставить точку останова') + ' · ' + n.label
    b.setAttribute('aria-label', b.title)
    b.setAttribute('aria-pressed', String(active))
    return b
  }

  function heading(paid) {
    const row = el('div', 'debug-heading')
    const select = el('select')
    select.setAttribute('aria-label', 'Модель отладчика')
    select.add(new Option('Lab', 'lab'))
    select.add(new Option('DeepSeek', 'deepseek'))
    select.value = paid ? 'deepseek' : 'lab'
    select.onchange = () => switchProvider(select.value === 'deepseek')
    row.append(el('h2', '', 'Отладчик'), select)
    panel.append(row)
  }

  function points() {
    const keys = ids()
    const info = el('div', 'stack')
    const select = el('select')
    select.setAttribute('aria-label', 'Точка останова на блоке')
    select.add(new Option('Выберите блок…', ''))
    for (const n of nodes().filter(allowed)) {
      select.add(new Option((stops.has(n.id) ? 'Снять' : 'Поставить') + ' · ' + n.label + ' · ' + n.id, n.id))
    }
    select.onchange = () => {
      const id = select.value
      if (!id) return
      stops.has(id) ? stops.delete(id) : stops.add(id)
      render()
    }
    info.append(el('small', '', 'Нажмите кружок на блоке или выберите его в списке. Пауза сработает перед каждым проходом.'), select)
    for (const id of keys) info.append(btn(name(id), () => focus(id), 'debug-dot'))
    if (keys.length) info.append(btn('Снять все точки', () => { stops.clear(); render() }, 'compact'))
    const list = details('Точки останова · ' + keys.length, info)
    list.open = !panel.querySelector('.debug-inspector')
    panel.append(list)
  }

  function inspect(snapshot, paid, disabled, onBranchEdit, initialScope) {
    const { scopes, next, reason, checkpoint_id } = snapshot.debug
    if (initialScope !== undefined) scopeId = initialScope
    const paused = snapshot.status === 'paused'
    const box = el('section', 'debug-inspector')
    const edits = new Map()
    let controls = []
    if (paused) {
      const area = el('div', 'debug-pause')
      const captions = { breakpoint: 'Точка останова', entry: 'Перед первым шагом', step: 'Шаг выполнен', edit: 'State обновлён' }
      const title = el('strong', '', captions[reason] ?? 'Пауза')
      title.setAttribute('role', 'status')
      const path = el('div', 'debug-path')
      for (const id of next) path.append(btn('→ ' + name(id), () => focus(id)))
      const row = el('div', 'debug-tools')
      controls = [
        btn('Шаг', () => submit('step'), '', 'step'),
        btn('Продолжить', () => submit('continue'), paid ? 'paid' : 'proceed', 'play'),
      ]
      row.append(...controls)
      area.append(title, path, row)
      if (next.length > 1) area.append(el('small', '', 'Один шаг выполнит все готовые ветки вместе.'))
      if (paid) area.append(el('small', '', 'Шаг и продолжение могут вызвать платную модель DeepSeek.'))
      panel.append(area)
    }
    function show() {
      box.replaceChildren()
      const current = scopes.find(s => s.id === scopeId) ?? scopes[0]
      const { values, editable, truncated } = current
      // The next node ID changes from step to step, even within one branch.
      const old = baseline?.find(s => s.id === current.id) ??
        baseline?.find(s => JSON.stringify(s.path) === JSON.stringify(current.path)) ?? baseline?.[0]
      const keys = [...new Set([...Object.keys(values), ...editable])]
      const row = el('div', 'debug-heading')
      const checkpoint = el('small', 'code', '№ ' + checkpoint_id.slice(0, 8))
      checkpoint.title = checkpoint_id
      row.append(el('strong', '', 'State'), checkpoint)
      box.append(row)
      const location = el('select')
      if (scopes.length > 1) {
        location.setAttribute('aria-label', 'Ветка State')
        for (const s of scopes) location.add(new Option(s.id ? s.path.join(' / ') + ' · ' + name(s.id) : 'Общее состояние', s.id))
        location.value = current.id
        location.onchange = () => { scopeId = location.value; field = ''; show() }
        box.append(location)
      }
      const changed = old ? keys.filter(k => JSON.stringify(old.values[k]) !== JSON.stringify(values[k])) : []
      const picker = el('select')
      picker.setAttribute('aria-label', 'Поле State')
      for (const key of keys) picker.add(new Option(key + (truncated.includes(key) ? ' · сокращено' : ''), key))
      if (!field || !keys.includes(field)) {
        const upcoming = node(current.id || next[0])
        const read = upcoming?.kind === 'condition' ? upcoming.config.field : 'text'
        field = onBranchEdit && editable.length ? (editable.includes(read) ? read : editable[0]) :
          Object.hasOwn(values, read) ? read : keys[0]
      }
      picker.value = field
      picker.onchange = () => { field = picker.value; show() }
      if (!keys.length) {
        for (const b of controls) b.disabled = disabled
        return
      }
      if (changed.length) {
        const list = el('div', 'debug-fields')
        list.append(el('small', '', 'Изменились'))
        for (const key of changed) list.append(btn(key, () => { field = key; show() }))
        box.append(list)
      }
      box.append(picker)
      const definition = fields().find(f => f.name === field)
      if (definition) {
        const { type, reducer } = definition
        const caption = { replace: 'Замена', add: 'add', merge: 'or_', add_messages: 'add_messages' }[reducer]
        const missing = Object.hasOwn(values, field) ? '' : ' · ещё не задано'
        box.append(el('small', 'code', type + ' · ' + caption + missing))
      }
      const original = Object.hasOwn(values, field) ? format(values[field]) : ''
      if (changed.includes(field) && Object.hasOwn(old.values, field)) {
        box.append(details('До изменения', el('pre', '', format(old.values[field]))))
      }
      const input = el('textarea')
      const plain = typeof values[field] === 'string' || ((field === 'text' || definition?.type === 'str') && !Object.hasOwn(values, field))
      const writable = editable.includes(field) && trusted()
      const update = () => ({ patch: { [field]: parse() }, ...(current.id ? { scope: current.id } : {}) })
      const save = btn('Применить State', () => {
        if (!save.disabled) submit('edit', update())
      }, 'primary')
      save.hidden = !!onBranchEdit
      const cancel = btn('Отменить правку', () => { draft = null; edits.delete(field); show() }, 'compact')
      const summary = el('small', 'code')
      const before = el('div', 'code debug-before', 'Было · ' + (Object.hasOwn(values,field) ? original : 'не задано'))
      const warning = el('small', 'debug-invalid')
      warning.setAttribute('role', 'alert')
      function parse() { return plain ? input.value : JSON.parse(input.value) }
      function accepts(value, type) {
        if (!type) return true
        if (type === 'bool') return typeof value === 'boolean'
        if (type === 'int') return Number.isSafeInteger(value)
        if (type === 'float') return Number.isFinite(value)
        if (type === 'str') return typeof value === 'string'
        if (type.startsWith('list')) return Array.isArray(value) &&
          (type === 'list' || value.every(v => accepts(v, type.slice(5, -1))))
        if (type.startsWith('dict')) return value !== null && typeof value === 'object' && !Array.isArray(value) &&
          (type === 'dict' || Object.values(value).every(v => accepts(v, type.slice(10, -1))))
        return false
      }
      function validate() {
        const dirty = writable && input.value !== original
        draft = dirty ? input.value : null
        location.disabled = picker.disabled = dirty
        for (const b of box.querySelectorAll('.debug-fields button')) b.disabled = dirty
        for (const b of controls) b.disabled = disabled || dirty
        let error = ''
        if (dirty) {
          if (input.value.includes('\0') || ['text','question'].includes(field) && !input.value.trim()) error = 'Введите непустое значение.'
          else if (plain && [...input.value].length > (field === 'question' ? 512 : 65536)) error = 'Значение слишком длинное.'
          else try {
            if (!accepts(parse(), definition?.type)) error = 'Ожидается значение типа ' + definition.type + '.'
          } catch { error = 'Проверьте синтаксис JSON.' }
        }
        warning.hidden = !error
        warning.textContent = error
        cancel.hidden = !dirty
        save.disabled = !dirty || !!error
        // A fork carries its edit in the creation request. The source
        // checkpoint must never receive the debugger's in-place command.
        if (onBranchEdit) {
          before.hidden = !dirty
          if (!dirty) edits.delete(field)
          else if (!error) edits.set(field, parse())
          location.disabled = !!error || edits.size > 0
          picker.disabled = !!error
          summary.hidden = !edits.size
          summary.textContent = 'Изменены · ' + [...edits.keys()].join(', ')
          if (edits.size>32) summary.textContent = 'Измените не более 32 полей в одной ветке.'
          onBranchEdit(error || !edits.size || edits.size>32 ? null :
            {patch:Object.fromEntries(edits), ...(current.id ? {scope:current.id} : {})})
        }
      }
      if (writable) {
        input.setAttribute('aria-label', 'Значение State')
        input.placeholder = plain ? 'Введите текст' : 'Значение JSON'
        input.spellcheck = false
        input.rows = 3
        input.value = onBranchEdit ? (edits.has(field) ? format(edits.get(field)) : original) : draft ?? original
        input.oninput = validate
        if (onBranchEdit) box.append(before)
        box.append(input, warning, save, cancel)
      } else {
        box.append(el('pre', '', original))
        if (paused || onBranchEdit) box.append(el('small', '', 'Только чтение на этом шаге.'))
      }
      validate()
      if(onBranchEdit)box.append(summary)
      box.append(details('Снимок State', el('pre', '', JSON.stringify(values, null, 2))))
    }
    show()
    panel.append(box)
  }
  function choose(id, snapshot) {
    if (draft != null || !snapshot.debug.scopes.some(s => s.id === id)) return
    scopeId = id
    field = ''
    render()
  }
  return { ids, marker, heading, points, inspect, accept, choose, clear,
    forget: id => stops.delete(id), reset: () => { clear(); stops.clear() } }
}
