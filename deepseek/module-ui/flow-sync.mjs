// One binding per canvas. Never infer permission to overwrite a different
// drawing from a matching folder name alone. All writes pin the full revision.
export function createFlowSync({ signal, request, read, valid, replace, show, idle }) {
  const source = 'source.flow.json'
  const files = [source, 'agent.json', 'agent/graph.py', 'agent/state.py']
  const key = doc => JSON.stringify(doc, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)
  let link, timer

  async function send(name, edit = {}, action = 'flow-sync') {
    const response = await request(action, { name, ...edit })
    const { data, error, code } = await response.json()
    if (!response.ok || !data) throw Object.assign(new Error(error || 'Не удалось прочитать проект.'), { code })
    return data
  }

  const active = s => !signal.aborted && link === s && s.name === read().name
  const dirty = s => s.saved !== key(read())
  // The parser can discover a new callback's fields, restore them after
  // clearing a manual rule, or reorder them to follow the function body.
  // Accept only those differences. Never replace a newer draft in flight.
  function applyInferred(sent, saved) {
    const current = read()
    const next = { ...current, state_access: { ...current.state_access } }
    const expected = { ...sent, state_access: { ...sent.state_access } }
    const sameSchema = key(sent.state_fields) === key(current.state_fields)
    const rule = (doc, id) => Object.hasOwn(doc.state_access ?? {}, id) ? doc.state_access[id] : undefined
    for (const { id, kind, config } of sent.nodes ?? []) {
      if (kind !== 'python' && kind !== 'router') continue
      const before = rule(sent, id), after = rule(saved, id)
      if (key(before) === key(after) || (before && !before.inferred) || (after && !after.inferred)) continue
      const update = doc => {
        if (after) doc.state_access[id] = after
        else delete doc.state_access[id]
      }
      update(expected)
      const node = current.nodes.find(n => n.id === id)
      if (sameSchema && node?.kind === kind && key(node.config) === key(config) &&
          key(rule(current, id)) === key(before)) update(next)
    }
    for (const doc of [expected, next]) if (!Object.keys(doc.state_access).length) delete doc.state_access
    if (key(expected) !== key(saved)) throw Error()
    if (key(current) !== key(next)) replace(next, true)
  }
  function status(s) {
    if (!active(s)) return
    const draft = dirty(s)
    show({
      files: s.disk?.changed_files ?? [], extra: s.disk?.state_extra ?? [], analysis: s.disk?.state_analysis, conflict: s.conflict,
      error: s.error, refused: s.writeError && s.retryRead, graph: s.disk?.graph_edges, python: s.disk?.graph_python, draft, pending: !!s.writing,
      paused: draft && !valid(),
    })
  }
  function failed(s, error) {
    if (!active(s)) return
    s.writeError = !!s.writing
    if (['STALE_FILE','SYNC_CONFLICT'].includes(error.code)) s.conflict = true
    // An external editor may save an incomplete graph while the user is
    // typing. Keep the last good revision until the next valid disk edit.
    s.retryRead = ['INVALID_GRAPH_CODE','SPEC_INVALID','INVALID_JSON'].includes(error.code)
    s.error = error.code ? error.message : 'Нет связи с проектом. Черновик остался на холсте.'
    status(s)
  }
  function disconnect() {
    clearTimeout(timer)
    link = null
    show(null)
  }
  function adopt(s, data) {
    if (!active(s)) return
    if (!data.spec || data.spec.name !== s.name) throw Error()
    s.disk = data
    s.conflict = false
    s.writeError = false
    s.retryRead = false
    s.error = ''
    s.saved = key(data.spec)
    if (dirty(s)) replace(data.spec)
    status(s)
  }

  // Read the chosen file without evaluating Python. Include both revisions
  // so even changes between this read and the write stop the transaction.
  async function fromFile(s, data, file) {
    const current = await send(s.name, { file }, 'flow-code')
    if (!active(s) || data.revisions[file] !== current.revision) {
      throw Object.assign(new Error('Файл на диске изменился. Обновите проект.'), { code: 'STALE_FILE' })
    }
    return send(s.name, { file, content: current.content, revision: data.revision, file_revision: current.revision })
  }

  async function inspect(s, initial, open) {
    const before = key(read())
    const data = await send(s.name)
    if (!active(s)) return
    if (!data.available) {
      if (!s.disk) return disconnect()
      throw Object.assign(new Error('Папка проекта недоступна.'), { code: 'TARGET_MISSING' })
    }
    if (!initial && !idle()) return
    const changed = s.disk ? files.filter(f => data.revisions[f] !== s.disk.revisions[f]) : []
    if (!initial && data.revision === s.disk.revision) {
      s.disk = data
      if (s.retryRead) {
        s.retryRead = false
        s.error = ''
      }
      return status(s)
    }
    let matches = before === key(data.spec)
    if (initial && !open && !matches && data.sync_from) {
      // The imported source may be the exact disk file while the runtime
      // has a more recent, unambiguous change from an external editor.
      const current = await send(s.name, { file: source }, 'flow-code')
      if (!active(s)) return
      matches = data.revisions[source] === current.revision && before === key(JSON.parse(current.content))
    }
    if (initial && matches && !data.conflict && !data.sync_from && before !== key(read())) {
      s.disk = data
      return edited()
    }
    if (before !== key(read()) || (!open && initial && !matches)) {
      s.conflict = true
      s.disk = data
      return status(s)
    }
    // A single external edit has an unambiguous direction even after several
    // prior saves, when the generator's original checksums all differ.
    const from = changed.length === 1 ? changed[0] : data.sync_from
    if ((data.conflict || data.sync_from) && from && changed.length <= 1) {
      const next = await fromFile(s, data, from)
      if (!active(s)) return
      if (before === key(read())) return adopt(s, next)
      s.disk = next
      s.conflict = true
    } else if (data.conflict || data.sync_from) {
      s.disk = data
      s.conflict = true
    } else {
      return adopt(s, data)
    }
    status(s)
  }

  function check(s, initial = false, open = false) {
    if (s.checking || s.writing) return
    s.checking = inspect(s, initial, open).catch(error => failed(s, error)).finally(() => { s.checking = null })
    return s.checking
  }
  function connect(open = false) {
    disconnect()
    link = { name: read().name, saved: key(read()) }
    return check(link, true, open)
  }

  async function flush() {
    clearTimeout(timer)
    const s = link
    if (!s) return true
    if (s.checking) await s.checking
    if (!active(s)) return !link
    if (s.writing) await s.writing
    if (!active(s) || s.conflict || s.error || !s.disk) return false
    if (!dirty(s)) return true
    if (!valid()) return false
    // Coalesce edits while a request is in flight. A response for an older
    // draft updates our base revision but never replaces the newer canvas.
    s.writing = (async () => {
      while (active(s) && valid() && dirty(s)) {
        const content = JSON.stringify(read())
        const data = await send(s.name, { file: source, revision: s.disk.revision, content })
        if (!active(s)) return
        const sent = JSON.parse(content)
        if (key(data.spec) !== key(sent)) applyInferred(sent, data.spec)
        s.disk = data
        s.saved = key(data.spec)
      }
    })().catch(error => failed(s, error)).finally(() => {
      s.writing = null
      status(s)
    })
    status(s)
    await s.writing
    return active(s) && !s.error && !s.conflict && !dirty(s)
  }

  function edited() {
    const s = link
    if (!s) return
    if (!active(s)) return disconnect()
    clearTimeout(timer)
    if (!s.disk || s.conflict) return
    if (s.writeError && !dirty(s)) s.error = ''
    if (dirty(s) && valid()) {
      s.error = ''
      timer = setTimeout(flush, 420)
    }
    status(s)
  }

  async function resolve(file) {
    const s = link
    if (!s || s.writing || s.checking) return
    const before = key(read())
    s.writing = (async () => {
      const data = await send(s.name)
      if (!active(s) || !data.available || before !== key(read())) return
      // Loading a consistent disk copy is read-only. Overwriting disk
      // requires a separate explicit choice on the conflict bar.
      if (file === 'disk' && !data.conflict && !data.sync_from) return adopt(s, data)
      const next = file === 'canvas'
        ? await send(s.name, { file: source, revision: data.revision, content: JSON.stringify(read()) })
        : await fromFile(s, data, file === 'disk' ? data.sync_from || source : file)
      if (before === key(read())) adopt(s, next)
      else s.conflict = true
    })().catch(error => failed(s, error)).finally(() => {
      s.writing = null
      status(s)
    })
    status(s)
    await s.writing
  }

  function poll() {
    const s = link
    if (s?.disk && active(s) && !s.conflict && (!s.error || s.retryRead) && idle() && !dirty(s)) return check(s)
  }
  function warn(e) {
    if (link?.disk && (dirty(link) || link.writing)) {
      e.preventDefault()
      e.returnValue = true
    }
  }
  const interval = setInterval(poll, 3500)
  window.addEventListener('focus', poll, { signal })
  window.addEventListener('beforeunload', warn, { signal })
  signal.addEventListener('abort', () => { clearTimeout(timer); clearInterval(interval) }, { once: true })

  return {
    connect, disconnect, edited, flush, resolve, poll,
    get unsaved() { return !!link?.disk && dirty(link) },
    get revision() { return link?.disk?.revision },
    saved(data) {
      if (!link) link = { name: read().name }
      adopt(link, data)
    },
  }
}
