// Owner-only live runs. The route selects the runner. Only explicitly paid
// DeepSeek operations may read or forward local provider credentials.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { providerActions } from './catalog.mjs'
import { readProvider, readDefaultDeepSeek, readApplicationDatabase } from './provider.mjs'

const models = providerActions.get('save-deepseek').provider.models
export const MAX_DEBUG_PATCH_BYTES = 512 * 1024
const fields = {
  threads: [], status: ['thread_id'],
  start: ['thread_id', 'question'],
  resume: ['thread_id', 'interrupt_id', 'revision', 'decision', 'edited_text', 'comment'],
  recover: ['thread_id'],
  edit: ['thread_id'],
  fork: ['thread_id', 'parent_id', 'question'],
  'branch-state': ['thread_id', 'step', 'before'],
  branch: ['thread_id', 'parent_id', 'step', 'checkpoint_id', 'scope', 'patch'],
}
const paidActions = new Set(['start', 'resume', 'recover', 'branch'])
const threadId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id)
const events = new Set(['node_start', 'node_end', 'branch_wait', 'approval_draft', 'call_start', 'call_end', 'token', 'result', 'error'])
const failure = 'Выполнение прервано. Откройте поток и проверьте состояние перед повторным запуском.'
const pythonSetup = 'Обновите окружение Python в LangGraph Builder с помощью langgraph-builder lab --requirements.'

export function validReviewFields(inputs) {
  const { action, decision, edited_text, comment } = inputs
  const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 &&
    !value.includes('\0') && [...value].length <= limit
  if (action !== 'resume') return edited_text === undefined && comment === undefined
  if (edited_text !== undefined && !text(edited_text, 65536)) return false
  if (decision === 'revise') return text(comment, 2000)
  return comment === undefined && (decision === 'approve' || decision === 'reject' && edited_text === undefined)
}

function validDebug({ action, debug, spec }) {
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!record(debug)) return false
  const keys = Object.keys(debug)
  if (['threads','status','branch-state','branch'].includes(action)) return !keys.length
  const nodes = new Set(spec.nodes.filter(n => n && !['model', 'tool', 'start', 'end'].includes(n.kind)).map(n => n.id))
  const executable = id => typeof id === 'string' && nodes.has(id)
  const { mode, checkpoint_id, breakpoints, patch, scope } = debug
  const checkpoint = typeof checkpoint_id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(checkpoint_id)
  if (action === 'edit') {
    if (!checkpoint || !record(patch) || keys.some(k => !['checkpoint_id', 'patch', 'scope'].includes(k))) return false
    const names = Object.keys(patch)
    return (scope === undefined || executable(scope)) && names.length > 0 && names.length <= 32 &&
      names.every(k => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(k)) && Buffer.byteLength(JSON.stringify(patch)) <= MAX_DEBUG_PATCH_BYTES
  }
  if (action === 'start') {
    if (keys.length !== 2 || !['pause', 'continue'].includes(mode)) return false
  } else if (!['resume', 'recover'].includes(action) || keys.length !== 3 || !checkpoint || !['step', 'continue'].includes(mode)) {
    return false
  }
  return Array.isArray(breakpoints) && breakpoints.length <= nodes.size &&
    breakpoints.every(executable) && new Set(breakpoints).size === breakpoints.length
}

function valid(inputs, lab) {
  const { action, spec, thread_id, project_revision } = inputs ?? {}
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) ||
      (!lab && action === 'fork') ||
      spec?.flow_version !== 1 || !Array.isArray(spec.nodes) ||
      Buffer.byteLength(JSON.stringify(spec)) > 1024 * 1024) return false
  const allowed = ['spec', 'action', ...fields[action]]
  if (Object.hasOwn(inputs, 'debug')) {
    if (!validDebug(inputs)) return false
    allowed.push('debug')
  } else if (action === 'edit') return false
  if (!lab && paidActions.has(action)) allowed.push('confirmed')
  if (Object.hasOwn(inputs, 'project_revision')) {
    if (typeof project_revision !== 'string' || !/^[a-f0-9]{64}$/.test(project_revision)) return false
    allowed.push('project_revision', 'project_confirmed')
  }
  if (Object.keys(inputs).some(k => !allowed.includes(k))) return false
  if (action !== 'threads' && !threadId(thread_id)) return false
  if (action === 'branch-state' || action === 'branch') {
    const { parent_id, step, checkpoint_id, scope, patch } = inputs
    if (!Number.isSafeInteger(step) || step < 0) return false
    if (action === 'branch-state') return inputs.before === undefined || typeof inputs.before === 'boolean'
    return threadId(parent_id) && parent_id !== thread_id &&
      validDebug({action:'edit', spec, debug:{ checkpoint_id, scope, patch }})
  }
  if (action === 'fork' && !threadId(inputs.parent_id)) return false
  if (action === 'start' || action === 'fork') {
    const { question } = inputs
    return typeof question === 'string' && question.trim().length && !question.includes('\0') && [...question].length <= 512
  }
  if (action === 'resume') {
    const { revision, interrupt_id } = inputs
    return Number.isSafeInteger(revision) && revision >= 0 && typeof interrupt_id === 'string' &&
      interrupt_id.length > 0 && interrupt_id.length <= 128 && validReviewFields(inputs)
  }
  return true
}

export const projectErrors = {
  REVIEW_UPGRADE: 'Для правок и доработки обновите agent/graph.py и agent/runtime.py через «Код проекта». Проверьте и сохраните каждый файл. Если служебный код изменён вручную, сравните его с новым шаблоном.',
  APPROVAL_UPGRADE: 'Для раздельного согласования откройте «Код проекта» → agent/runtime.py → «Обновить runtime.py». Проверьте и сохраните файл. Для сервера обновите также agent/queue.py и agent/api.py. Если файл изменён вручную, сравните его с новым шаблоном.',
  STATE_ACCESS_UPGRADE: 'Для настройки полей узлов откройте «Код проекта» → agent/graph.py → «Обновить graph.py». Проверьте и сохраните файл. Если служебный код менялся вручную, перенесите свои функции в новый проект.',
  PARALLEL_UPGRADE: 'Для запуска этой схемы с параллельными ветками обновите agent/graph.py через «Код проекта» → «Обновить graph.py». Если служебный код изменён вручную, перенесите свои функции в новый проект.',
  STALE_PROJECT: 'Код проекта изменился. Проверьте новую версию перед запуском.',
  PROJECT_MISMATCH: 'Проект на диске не соответствует схеме. Проверьте agent.json и блоки на схеме.',
  TARGET_MISSING: 'Проект ещё не создан. Откройте «План проекта», чтобы записать файлы.',
  MANIFEST_INVALID: 'В этой папке нет совместимого проекта, созданного по схеме.',
  TARGET_CONFLICT: 'Не удалось открыть папку проекта. Проверьте права доступа.',
  FILE_UNAVAILABLE: 'Файл недоступен. Проверьте его наличие, формат и размер.',
}

function engineError(stderr, project) {
  // Neither stderr nor parser exceptions are safe to return to the view.
  try {
    const { code } = JSON.parse(stderr)
    if (Object.hasOwn(projectErrors, code)) return { code, error: projectErrors[code] }
    if (code === 'LAB_RUNTIME' && project) return { code, error: 'Ошибка выполнения проекта. Проверьте код Python и зависимости.' }
    if (['LAB_RUNTIME', 'LAB_PYTHON'].includes(code)) return { code, error: pythonSetup }
    if (['SPEC_INVALID', 'FLOW_INVALID', 'INVALID_ARGUMENT'].includes(code)) return { code, error: 'Проверьте схему, модель и параметры запуска.' }
  } catch { /* Missing or unexpected engine response. */ }
  return { error: failure }
}

// Invalid requests return a message before the first byte. After headers,
// every outcome is an NDJSON event including errors and human interrupts.
export async function streamFlow(binary, root, inputs, signal, res, lab) {
  if (!valid(inputs, lab)) return 'Проверьте параметры запуска и размер схемы.'
  const { spec, action, confirmed, project_confirmed, ...payload } = inputs
  if (!payload.project_revision && spec.nodes.some(n => n?.kind === 'python' || n?.kind === 'router')) {
    return 'Для запуска узлов Python и роутеров выберите код проекта на диске.'
  }
  if (payload.project_revision && action !== 'threads' && project_confirmed !== true) {
    return 'Подтвердите доверие к этой версии кода проекта.'
  }
  if (!lab) {
    const connections = spec.nodes.filter(n => n?.kind === 'model')
    if (!connections.length || connections.some(n => n.config?.provider !== 'deepseek' || !models.includes(n.config.model))) {
      return 'Выберите DeepSeek и поддерживаемую модель во всех блоках «Модель».'
    }
  }
  const request = { template: 'flow', spec, action, ...payload }
  if (!lab && paidActions.has(action)) {
    if (confirmed !== true) return 'Подтвердите платный запуск DeepSeek.'
    let settings
    try { settings = await readProvider(root, spec.name, 'deepseek') }
    catch { return 'Если ключ недоступен, сохраните ключ в разделе «Общий ключ DeepSeek» или проверьте отдельный ключ агента.' }
    if (JSON.stringify(request).includes(settings.api_key)) return 'Уберите ключ API из схемы и параметров запуска.'
    request.api_key = settings.api_key
  }
  return streamRunner(binary, root, [lab ? 'flow-lab-live' : 'flow-live', '--project', root, '--cancel-stdin'],
    request, signal, res, events, stderr => engineError(stderr, request.project_revision))
}

const applicationEvents = new Set([...events,'run_start','runtime_graph','state','node_update','interrupt','step_start','step_end','checkpoint'])
const applicationFailures = {
  STALE_APPLICATION:'Исходники изменились. Обновите схему и подтвердите новую версию.',
  APPLICATION_INCOMPLETE:'Снимок приложения неполный. Проверьте пропущенные файлы в диагностике.',
  APPLICATION_PYTHON:'Проверьте выбранное Python-окружение и установленные зависимости.',
  LAB_PYTHON:pythonSetup,
  APPLICATION_RUNTIME:'Исполнение приложения остановлено. Проверьте зависимости и точку входа.',
  INVALID_ARGUMENT:'Проверьте точку входа, входные данные и параметры запуска.',
}
function applicationError(stderr) {
  try {
    const {code}=JSON.parse(stderr)
    if(Object.hasOwn(applicationFailures,code))return {code,error:applicationFailures[code]}
  }catch{}
  return {error:'Не удалось выполнить приложение. Проверьте код, окружение и точку входа.'}
}
export async function streamApplication(binary, root, inputs, signal, res, session, workspace=root) {
  if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))return 'Проверьте параметры исполнения.'
  const {mode,revision,entry,factory,factory_args,factory_kwargs,input_kind,input,environment,run_id,trusted,confirmed,model}=inputs
  const allowed=['mode','revision','entry','factory','factory_args','factory_kwargs','input_kind','input','environment','run_id','trusted','confirmed','model','fork']
  if(Object.keys(inputs).some(k=>!allowed.includes(k))||
    !['lab','deepseek'].includes(mode)||trusted!==true||
    typeof revision!=='string'||!/^[a-f0-9]{64}$/.test(revision)||
    typeof entry!=='string'||entry.length>256||!/^[a-zA-Z_][a-zA-Z0-9_.]*:[a-zA-Z_][a-zA-Z0-9_]*$/.test(entry)||
    typeof factory!=='boolean'||!Array.isArray(factory_args)||factory_args.length>32||
    !factory_kwargs||typeof factory_kwargs!=='object'||Array.isArray(factory_kwargs)||Object.keys(factory_kwargs).length>32||
    !['text','json'].includes(input_kind)||!Object.hasOwn(inputs,'input')||
    (input_kind==='text'&&(typeof input!=='string'||!input.trim()||Buffer.byteLength(input)>65536))||
    Buffer.byteLength(JSON.stringify(inputs))>(inputs.fork?620:360)*1024||
    !['lab','venv'].includes(environment)||!threadId(run_id))return 'Проверьте параметры и подтвердите доверие к сохранённому коду.'
  const request={revision,entry,factory,factory_args,factory_kwargs,input_kind,input,environment,run_id,trusted}
  if(Object.hasOwn(inputs,'fork')){
    const fork=inputs.fork
    if(!session||!fork||!threadId(fork.parent_id)||!threadId(fork.checkpoint_id)||fork.parent_id===run_id||
       !fork.patch||Array.isArray(fork.patch)||typeof fork.patch!=='object'||Object.keys(fork).some(k=>!['parent_id','checkpoint_id','scope','patch'].includes(k)))
      return 'Проверьте выбранный шаг и State новой ветки.'
    request.fork=fork
  }
  if(mode==='deepseek'){
    if(confirmed!==true||!models.includes(model))return 'Подтвердите платный запуск DeepSeek и выберите модель.'
    try {
      const settings=await readDefaultDeepSeek(root)
      if(JSON.stringify(request).includes(settings.api_key))return 'Уберите ключ из входных данных.'
      request.api_key=settings.api_key
      request.model=model
      request.confirmed=true
    }catch{return 'Сохраните общий ключ DeepSeek в настройках LangGraph Builder.'}
  }else if(Object.hasOwn(inputs,'model')||Object.hasOwn(inputs,'confirmed'))return 'Lab использует локальную модель.'
  return streamRunner(binary,root,[mode==='lab'?'application-lab-live':'application-live','--project',root,'--cancel-stdin'],
    request,signal,res,applicationEvents,applicationError,session,workspace)
}

async function streamRunner(binary, root, args, request, signal, res, acceptedEvents, errorFromEngine, session, workspace) {
  if (signal.aborted) return
  const env = { AI_INFRA_ROOT: root, AI_INFRA_RESTRICT_ROOT: '1' }
  if(session)env.AI_INFRA_APPLICATION_SESSION=session
  if(workspace){
    env.AI_INFRA_KB_WORKSPACE=workspace
    for (const key of ['XDG_DATA_HOME','AI_INFRA_KB_MODEL_DIR','AI_INFRA_POSTGRES_BIN','AI_INFRA_PGVECTOR_DIR']) {
      if(process.env[key])env[key]=process.env[key]
    }
    // Only the native host receives this setting. The reviewed interpreter
    // runs with an empty environment and a read-only channel for its versions.
    const url=await readApplicationDatabase(workspace)
    if(url)env.AI_INFRA_APPLICATION_DATABASE_URL=url
  }
  for (const key of ['HOME', 'XDG_STATE_HOME', 'AI_INFRA_LAB_PYTHON']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const child = spawn(binary, args, {cwd:'/',env,detached:true,stdio:['pipe','pipe','pipe']})
  let stderr = '', stopped = false, force
  const closed = new Promise(resolve => {
    child.once('error', () => resolve(false))
    child.once('close', code => { clearTimeout(force); resolve(code === 0) })
  })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
  child.stdin.on('error', () => {})
  const deadline = AbortSignal.timeout(310000)
  const cancel = AbortSignal.any([signal, deadline])
  function stop() {
    if (stopped) return
    stopped = true
    child.stdin.end()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(-child.pid, 'SIGKILL') } catch { /* Already stopped. */ }
        }
      }, 2500).unref()
    }
  }
  cancel.addEventListener('abort', stop, { once: true })
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store, no-transform',
    'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  let buffer = '', total = 0, terminal
  try {
    child.stdin.write(JSON.stringify(request) + '\n')
    child.stdout.setEncoding('utf8')
    for await (const chunk of child.stdout) {
      if (cancel.aborted) break
      total += Buffer.byteLength(chunk)
      if (total > 64 * 1024 * 1024) throw new Error()
      buffer += chunk
      let i
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        const event = JSON.parse(line)
        if (terminal || !acceptedEvents.has(event.type) || (request.api_key && line.includes(request.api_key))) throw new Error()
        if (event.type === 'result' || event.type === 'error') terminal = event
        else if (!res.write(line + '\n')) await once(res, 'drain', { signal: cancel })
      }
      if (buffer.length > 4 * 1024 * 1024) throw new Error()
    }
    if (!await closed || buffer || !terminal) terminal = { type: 'error', ...errorFromEngine(stderr) }
  } catch {
    stop()
    terminal = { type: 'error', error: failure }
  } finally {
    cancel.removeEventListener('abort', stop)
    if (!signal.aborted && !res.destroyed) {
      if (deadline.aborted) terminal = { type: 'error', error: 'Превышено время запуска. Проверьте состояние потока.' }
      res.end(JSON.stringify(terminal) + '\n')
    }
  }
}
