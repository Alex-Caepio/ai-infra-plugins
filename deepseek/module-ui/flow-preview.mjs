// Both canvases identify returns by control flow, even after dragging the
// destination to the right of the source. Keep original edge references for
// matching the live trace. Include disconnected draft fragments as well.
export function feedbackEdges(doc) {
  const outgoing = new Map(doc.nodes.map(n => [n.id, []]))
  for (const edge of doc.edges) if (edge.in === 'flow') outgoing.get(edge.from)?.push(edge)
  const seen = new Set(), active = new Set(), returns = new Set()
  function visit(id) {
    if (seen.has(id)) return
    seen.add(id)
    active.add(id)
    for (const edge of outgoing.get(id) ?? []) {
      if (active.has(edge.to)) returns.add(edge)
      else visit(edge.to)
    }
    active.delete(id)
  }
  for (const n of doc.nodes) if (n.kind === 'start') visit(n.id)
  for (const n of doc.nodes) visit(n.id)
  return returns
}

// Preview drafts locally, without running project code. The engine validates
// and publishes the files on save.
export function renderFlowPreview(container, file, text, base, projection, analysis) {
  function note(message, error = false) {
    const item = document.createElement('small')
    item.className = error ? 'preview-error' : 'preview-hint'
    item.textContent = message
    container.append(item)
  }
  function svg(parent, tag, attrs, value) {
    const item = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [k,v] of Object.entries(attrs)) item.setAttribute(k, v)
    if (value) item.textContent = value
    parent.append(item)
    return item
  }
  container.replaceChildren()
  if (typeof text !== 'string' || new Blob([text]).size > 1536 * 1024) return note('Файл слишком большой для просмотра.', true)
  const python = file === 'agent/graph.py'
  let doc, legacy = false
  try {
    if (projection) doc = projection
    else if (python) {
      const markers = [...text.matchAll(/^[ \t]*# (BEGIN|END) LANGGRAPH BUILDER[^\n]*/gm)]
      legacy = !markers.length
      doc = base
      if (!legacy) {
        const [start,end] = markers
        if (markers.length !== 2 || start[0].trimEnd() !== '# BEGIN LANGGRAPH BUILDER' ||
            end[0].trimEnd() !== '# END LANGGRAPH BUILDER') return note('Проверьте границы блока FLOW_EDGES.', true)
        const body = text.slice(start.index + start[0].length + 1,end.index)
        const match = /^FLOW_EDGES[ \t]*=[ \t]*(\[[\s\S]*\])\s*$/.exec(body)
        doc = { ...base, edges: JSON.parse(match[1]) }
      }
    } else doc = JSON.parse(text)
  } catch {
    return note(python ? 'Завершите список FLOW_EDGES в формате JSON.' : 'Завершите ввод JSON, чтобы увидеть изменения.', true)
  }
  if (!Array.isArray(doc?.nodes) || !doc.nodes.length || doc.nodes.length > 100 ||
      !Array.isArray(doc.edges) || doc.edges.length > 200) return note('Укажите до 100 блоков и до 200 связей.', true)

  const original = new Map((base?.nodes ?? []).map(n => [n.id,n]))
  const positions = file === 'agent.json' ? base?.layout : doc.layout
  const points = new Map()
  const changed = new Set()
  for (const n of doc.nodes) {
    if (!n || typeof n.id !== 'string' || !n.id || n.id.length > 64 || points.has(n.id) ||
        typeof n.kind !== 'string' || !n.config || typeof n.config !== 'object' || Array.isArray(n.config)) return note('Проверьте блоки и их идентификаторы.', true)
    const old = original.get(n.id)
    const label = file === 'agent.json' ? old?.label ?? n.id : n.label
    if (typeof label !== 'string' || !label || label.length > 160) return note('Укажите название блока.', true)
    const added = file === 'agent.json' && !old
    const p = added ? undefined : positions?.[n.id], before = base?.layout?.[n.id]
    if (!added && (!Number.isFinite(p?.x) || !Number.isFinite(p?.y) ||
      Math.abs(p.x) > 100000 || Math.abs(p.y) > 100000)) return note('Проверьте координаты в layout.', true)
    const branches = ['router','fork'].includes(n.kind) && Array.isArray(n.config.branches)
      ? n.config.branches.filter(k=>typeof k==='string') : null
    const rule = doc.state_access?.[n.id], saved = base?.state_access?.[n.id]
    const access = Array.isArray(rule?.reads) && Array.isArray(rule?.writes) ? rule : null
    if (saved?.inferred !== rule?.inferred || JSON.stringify(saved?.reads) !== JSON.stringify(rule?.reads) ||
        JSON.stringify(saved?.writes) !== JSON.stringify(rule?.writes)) changed.add(n.id)
    const subtitle = access ? '↓ ' + access.reads.length + '  ↑ ' + access.writes.length : branches ? branches.join(' · ') : n.kind === 'join' ? 'merge · '+n.config.merge : n.kind
    points.set(n.id, { id:n.id, kind:n.kind, label, subtitle, branches, access, x:p?.x, y:p?.y })
    if (!old || old.kind !== n.kind || old.label !== label || before?.x !== p?.x || before?.y !== p?.y ||
        Object.keys(old.config).length !== Object.keys(n.config).length ||
        Object.keys(n.config).some(key => JSON.stringify(n.config[key]) !== JSON.stringify(old.config[key]))) changed.add(n.id)
  }
  const nodes = [...points.values()]
  // Only runtime JSON lacks positions. Place newly added nodes in free cells.
  const placed = nodes.filter(n => n.x != null)
  const left = placed.length ? Math.min(...placed.map(n => n.x)) : 36
  const top = placed.length ? Math.min(...placed.map(n => n.y)) : 60
  let cell = 0
  for (const n of nodes.filter(n => n.x == null)) {
    do {
      n.x = left + (cell % 6) * (left > 98000 ? -300 : 300)
      n.y = top + Math.floor(cell++ / 6) * (top > 80000 ? -180 : 180)
    } while (placed.some(p => Math.abs(n.x-p.x) < 280 && Math.abs(n.y-p.y) < 164))
    placed.push(n)
  }
  const key = e => JSON.stringify([e.from,e.out,e.to,e.in])
  if (doc.edges.some(e => !points.has(e?.from) || !points.has(e?.to) || typeof e.in !== 'string' ||
    typeof e.out !== 'string' || e.out.length > 64 || e.in.length > 64)) return note('Проверьте блоки и порты в списке связей.', true)
  const oldEdges = new Set((base?.edges ?? []).map(key))
  const newEdges = new Set(doc.edges.map(key))
  for (const e of [...doc.edges,...(base?.edges ?? [])]) {
    if (oldEdges.has(key(e)) !== newEdges.has(key(e))) {
      changed.add(e.from)
      changed.add(e.to)
    }
  }

  // Center the cards on the canvas rows. The larger agent cards start
  // slightly higher than prompts on the same row.
  for (const n of nodes) {
    if (['agent','loop','subgraph','parallel'].includes(n.kind)) n.y += 24
    if (['condition','approval'].includes(n.kind)) n.y += 12
    if (n.kind === 'fork' && n.branches) n.y += n.branches.length*13-12
  }
  // Rotate the layout for a tall inspector, but keep labels upright.
  const w = container.clientWidth || 330, h = container.clientHeight || 420
  const tall = h > w, compact = h < 220
  const bw = compact ? 78 : 106, bh = compact ? 32 : 46
  const range = axis => Math.max(...nodes.map(n => n[axis])) - Math.min(...nodes.map(n => n[axis]))
  const rotated = tall && range('x') > range('y')
  if (rotated) for (const p of nodes) [p.x,p.y] = [p.y,p.x]
  // Preserve enough separation between adjacent cards when the graph
  // extends beyond the inspector. SVG scales the whole drawing to fit.
  function extent(axis,size,scale) {
    const cross = axis==='x' ? 'y' : 'x'
    // Reserve room for a shared model between adjacent branch rows,
    // including the rotated layout where labels are wider than tall.
    for (const a of nodes) for (const b of nodes) {
      const gap = b[axis]-a[axis]
      if (gap>0 && Math.abs(a[cross]-b[cross]) < 80)
        scale = Math.max(scale,Math.min(1,(size+16)/gap))
    }
    return Math.min(1600,range(axis)*scale+size+14)
  }
  const width = Math.max(300,w,extent('x',bw,compact ? .37 : .48))
  const height = Math.max(140,Math.min(h - (compact ? 8 : 68),530),extent('y',bh,.28))
  function fit(axis, length, size) {
    const start = Math.min(...nodes.map(n => n[axis])), extent = range(axis)
    const scale = (length-size-14) / Math.max(120,extent)
    for (const p of nodes) p[axis] = length/2 + scale*(p[axis]-start-extent/2)
  }
  fit('x',width,bw)
  fit('y',height,bh)
  const feedback = feedbackEdges(doc)
  const returns = new Map()
  const pad = {top:0,bottom:0,left:0,right:0}
  for (const edge of feedback) {
    const a=points.get(edge.from), b=points.get(edge.to)
    const horizontal = a === b ? !tall : Math.abs(b.x-a.x)/bw > Math.abs(b.y-a.y)/bh
    const far = horizontal ? a.y+b.y>height : a.x+b.x>width
    const side = far ? 1 : -1
    const margin = horizontal ? (far?'bottom':'top') : (far?'right':'left')
    const lane = (far ? (horizontal?height:width) : 0) + side*(pad[margin]+=16)
    returns.set(edge, { horizontal, lane, side })
  }
  for (const k of Object.keys(pad)) if (pad[k]) pad[k]+=4
  const root = svg(container,'svg',{viewBox:[-pad.left,-pad.top,width+pad.left+pad.right,height+pad.top+pad.bottom].join(' '), width:'100%',height:'100%',
    role:'img','aria-label':'Схема по коду · блоков '+nodes.length+' · связей '+doc.edges.length})
  root.style.minHeight = '0'
  const accent = '#6555c8'
  function spread(items,index) {
    if (items.length < 2 || index < 0) return 0
    return (index-(items.length-1)/2)*Math.min(14,(bh-10)/(items.length-1))
  }
  const joinOffsets = new Map(), order = rotated ? 'x' : 'y'
  for (const n of nodes.filter(n=>n.kind==='join')) {
    const inputs = doc.edges.filter(e=>e.to===n.id && e.in==='flow')
      .sort((a,b)=>points.get(a.from)[order]-points.get(b.from)[order])
    inputs.forEach((edge,index)=>joinOffsets.set(edge,spread(inputs,index)))
  }
  for (const e of doc.edges) {
    const a=points.get(e.from), b=points.get(e.to)
    const dx=b.x-a.x, dy=b.y-a.y
    const route = returns.get(e)
    const fork = a.kind==='fork' && a.branches, join = joinOffsets.has(e)
    const horizontal = route?.horizontal ?? ((fork || join) && Math.abs(rotated ? dy : dx) > (rotated ? bh : bw)
      ? !rotated : Math.abs(dx)/bw > Math.abs(dy)/bh)
    const sign = Math.sign(horizontal ? dx : dy)
    const branch = ['yes','approve'].includes(e.out) ? -6 : ['no','reject'].includes(e.out) ? 6 : 0
    const ox = horizontal ? sign*bw/2 : 0, oy = horizontal ? 0 : sign*bh/2
    const from = fork ? spread(fork,fork.indexOf(e.out)) : branch
    const to = joinOffsets.get(e) ?? (fork ? 0 : branch)
    const x = a.x+ox+(horizontal?0:from), y = a.y+oy+(horizontal?from:0)
    let u = b.x-ox+(horizontal?0:to), v = b.y-oy+(horizontal?to:0)
    const cx = horizontal ? (u-x)/2 : 0, cy = horizontal ? 0 : (v-y)/2
    let d = 'M'+x+' '+y+' C'+(x+cx)+' '+(y+cy)+' '+(u-cx)+' '+(v-cy)+' '+u+' '+v
    let angle = Math.atan2(oy,ox)*180/Math.PI
    // A link skipping a card in the same row/column must not look as
    // though it leads into that card. Curve around its side instead.
    const axis = horizontal ? 'x' : 'y', cross = horizontal ? 'y' : 'x'
    const radius = (horizontal ? bh : bw)/2
    if (route) {
      // Cards attach on the same side of the loop. Offset both endpoints
      // even for a return to the same card.
      const direction = sign || 1, {lane,side} = route
      const start = a[axis] - direction*10, finish = b[axis] + direction*10
      const bend = direction*8, corner = lane-side*8
      if (horizontal) {
        u=finish; v=b.y+side*radius; angle=-side*90
        d='M'+start+' '+(a.y+side*radius)+' V'+corner+' Q'+start+' '+lane+' '+(start+bend)+' '+lane+
          ' H'+(finish-bend)+' Q'+finish+' '+lane+' '+finish+' '+corner+' V'+v
      } else {
        u=b.x+side*radius; v=finish; angle=side>0?180:0
        d='M'+(a.x+side*radius)+' '+start+' H'+corner+' Q'+lane+' '+start+' '+lane+' '+(start+bend)+
          ' V'+(finish-bend)+' Q'+lane+' '+finish+' '+corner+' '+finish+' H'+u
      }
    } else if (Math.abs(a[cross]-b[cross]) < radius && nodes.some(n =>
      (n[axis]-a[axis])*(n[axis]-b[axis]) < 0 && Math.abs(n[cross]-a[cross]) < radius)) {
      const side = a[cross]+b[cross] < (horizontal ? height : width) ? 1 : -1
      const offset = side*radius, bend = side*34
      if (horizontal) {
        u=b.x; v=b.y+offset; angle=-side*90
        d='M'+a.x+' '+(a.y+offset)+' C'+a.x+' '+(a.y+offset+bend)+' '+u+' '+(v+bend)+' '+u+' '+v
      } else {
        u=b.x+offset; v=b.y; angle=side>0?180:0
        d='M'+(a.x+offset)+' '+a.y+' C'+(a.x+offset+bend)+' '+a.y+' '+(u+bend)+' '+v+' '+u+' '+v
      }
    }
    const color = route ? '#7854b9' : !oldEdges.has(key(e)) ? accent : e.in==='flow' ? '#67867e' : '#9d8bb8'
    const path = svg(root,'path',{d, 'data-from':e.from,'data-out':e.out,'data-to':e.to,
      class:route?'feedback':fork?'fan-out':join?'fan-in':'',
      stroke:color,fill:'none','stroke-width':1.7,'stroke-dasharray':e.in==='flow'?'none':'4 3'})
    svg(path,'title',{},(route?'Обратная связь · ':'')+a.label+' · '+e.out+' → '+b.label)
    svg(root,'path',{d:'M0 0L-7 -4V4Z',fill:color,transform:'translate('+u+' '+v+') rotate('+angle+')'})
  }
  for (const n of nodes) {
    const active = changed.has(n.id)
    const group = svg(root,'g',{transform:'translate('+n.x+' '+n.y+')','text-anchor':'middle','data-node':n.id,'data-kind':n.kind,'data-changed':active,
      'data-inferred':!!n.access?.inferred})
    const terminal = ['start','end'].includes(n.kind)
    const parallel = ['fork','join'].includes(n.kind)
    const label = [...n.label], max = compact ? 10 : 13
    svg(group,'title',{},n.label+' · '+n.id+(parallel?' · '+n.subtitle:'')+(n.access?.inferred?' · Из Python':'')+
      (n.access?' · Читает · '+n.access.reads.join(', ')+' · Пишет · '+n.access.writes.join(', '):''))
    svg(group,'rect',{x:-bw/2,y:-bh/2,width:bw,height:bh,rx:terminal?bh/2:9,
      fill:active?'#eeebff':parallel?'#edf6ff':terminal?'#f0f5f4':'white',stroke:active?accent:parallel?'#729ed1':'#8bad9f','stroke-width':active?2:1.2})
    svg(group,'text',{y:compact?4:-2,fill:active?accent:'#1b4137','font-size':compact?11:12,'font-weight':640},
      label.length > max ? label.slice(0,max-1).join('')+'…' : n.label)
    if (!compact) svg(group,'text',{y:13,fill:'#54726a','font-size':10},n.subtitle.slice(0,14))
  }
  if (!compact) {
    const removed = [...original.keys()].filter(id=>!points.has(id))
    const labels = nodes.filter(n=>changed.has(n.id)).map(n=>n.label)
    const summary = [labels.length ? 'Изменены · '+labels.slice(0,3).map(s=>s.length>16?s.slice(0,15)+'…':s).join(', ') : '', removed.length ? 'Удалено блоков · '+removed.length : ''].filter(Boolean).join('. ')
    const updates = nodes.filter(n=>changed.has(n.id)&&(n.access||base?.state_access?.[n.id])).map(n=>
      n.label+(n.access?.inferred?' · Из Python':'')+' · ↓ '+(n.access?.reads.join(', ')||'—')+' · ↑ '+(n.access?.writes.join(', ')||'—'))
    const partial = nodes.filter(n=>analysis?.[n.id]?.partial).map(n=>n.label)
    const hint = (updates.length ? updates.join(' · ').slice(0,200) : summary) || (legacy ? 'Для изменения связей откройте agent.json.' :
      projection ? 'Измените функции или связи графа. Сохраните код, чтобы обновить холст.' : python ? 'Измените список FLOW_EDGES, чтобы увидеть новый маршрут.' : 'После сохранения схема обновится на холсте.')
    note(partial.length ? hint+'\nЧастично определены поля · '+partial.join(', ').slice(0,100) : hint)
  }
}
