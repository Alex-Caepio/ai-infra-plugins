// Display projections sent by Python. The client never recomputes a reducer
// or estimates the previous value from a different branch's last frame.
export const changesStyle = `
.card .access-pin{position:absolute;top:-11px;right:13px;max-width:calc(100% - 35px);border:1px solid #bee2d6;background:#effaf6;color:#146653;gap:6px;padding:2px 7px;border-radius:7px;line-height:1.35;font-size:12px;box-shadow:0 1px 3px #153d3712}
.card .access-pin span{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:95px}
.card .access-pin:hover,.card .access-pin.written{background:#08775f;color:white;border-color:white}
.card .access-pin.reading{background:#3658b5;color:white;border-color:white}
.card:not(:hover,:focus-within,.active) .access-pin.idle{opacity:0;pointer-events:none}
.card:has(.access-pin) .lane{max-width:43%}
.card:has(.code-mark):not(:has(.lane,.iteration)) .access-pin{right:47px;max-width:calc(100% - 66px)}
.card:has(.lane,.iteration) .access-pin~.code-mark{display:none}
.card:has(.lane,.iteration) .access-pin{right:5px;max-width:47%;padding-inline:5px}
.card:has(.access-pin):not(:has(.lane)) .iteration{left:10px;font-size:12px;padding:1px 5px}
.card.needs-review .access-pin{display:none}
#panel .access-link{display:flex;flex-direction:column;align-items:flex-start;gap:3px;padding:9px 11px;white-space:normal;text-align:left;background:#f5faf8;color:#126452}
#panel .access-link small{max-width:100%;font-size:12px;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#panel .state-delta{display:grid;gap:8px;border:1px solid #d5e6e1;background:white;border-radius:10px;padding:10px}
#panel .state-delta h3{margin:0;color:#156450;letter-spacing:0;font:650 13px/1.35 system-ui;text-transform:none}
#panel .delta-field{display:grid;gap:4px;font-size:13px}
#panel .delta-field strong{font:600 13px/1.4 ui-monospace,monospace}
#panel .delta-field small{font-size:12px;line-height:1.4}
#panel .delta-line{display:grid;grid-template-columns:45px 1fr;gap:4px;align-items:baseline}
#panel .delta-line code{font:13px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:92px;overflow:auto}
#panel .delta-line.changed{border-radius:5px;color:#0c604a;background:#edf8f3;padding:3px 4px;margin:0 -4px}
#panel .delta-line.changed small{color:inherit}
#panel .delta-line.dim code{color:var(--muted)}
#panel .state-monitor{display:grid;gap:6px;max-height:235px;overflow:auto;scrollbar-width:thin}
#panel .state-monitor:empty{display:none}
`

export function stateChanges({ el, node, flow, step, title }) {
  const delta = step?.state_delta
  if (!delta) return null
  const root = el('section', 'state-delta')
  root.dataset.nodeId = step.id
  root.dataset.iteration = step.iteration ?? 1
  root.append(el('h3', '', title ?? ('State · ' + (node?.label ?? step.id))))
  const { reads, writes } = delta
  const access = Object.hasOwn(flow.state_access ?? {}, step.id) ? flow.state_access[step.id] : null
  const value = item => item.unset ? 'не задано' : item.hidden ? 'скрыто' : item.preview ??
    (typeof item.value === 'string' && item.value.trim() ? item.value : JSON.stringify(item.value))
  function line(label, item, cls = '') {
    const row = el('div', 'delta-line ' + cls)
    row.append(el('small', '', label), el('code', '', value(item)))
    return row
  }
  for (const [key, {before, after}] of Object.entries(writes?.values ?? {})) {
    const field = el('div', 'delta-field')
    field.dataset.write = key
    const reducer = flow.state_fields?.find(f => f.name === key)?.reducer
    const same = Object.hasOwn(before, 'value') && JSON.stringify(before.value) === JSON.stringify(after.value)
    const label = same ? 'без изменений' : reducer === 'merge' ? 'or_' : reducer && reducer !== 'replace' ? reducer : 'запись'
    const header = el('div', 'row spread')
    header.append(el('strong', '', key), el('small', '', label))
    field.append(header)
    if (!same) field.append(line('Было', before, 'dim'))
    field.append(line(same ? 'Итог' : 'Стало', after, same || after.hidden ? '' : 'changed'))
    root.append(field)
  }
  if (writes && !writes.truncated && access?.writes.length) {
    const skipped = access.writes.filter(k => !Object.hasOwn(writes.values, k))
    if (skipped.length) root.append(el('small', '', 'Без записи · ' + skipped.join(', ')))
  }
  for (const [key, item] of Object.entries(reads?.values ?? {})) {
    if (Object.hasOwn(writes?.values ?? {}, key)) {
      const row = [...root.querySelectorAll('[data-write]')].find(row => row.dataset.write === key)
      row.querySelector('small').prepend('чтение · ')
      continue
    }
    const field = el('div', 'delta-field')
    field.dataset.read = key
    field.append(el('strong', '', key), line('Вход', item))
    root.append(field)
  }
  if (reads?.truncated || writes?.truncated) root.append(el('small', '', 'Часть полей скрыта из-за размера.'))
  return root.childElementCount > 1 ? root : null
}
