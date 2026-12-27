import { execFile, spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { modules, providerActions } from './catalog.mjs'
import { defaultDeepSeekStatus, readProvider, updateProvider } from './provider.mjs'
import { askMentor } from './mentor.mjs'
import { MAX_DEBUG_PATCH_BYTES, projectErrors, streamFlow, streamApplication, validReviewFields } from './flow-live.mjs'

import { createApplicationJobs } from './application-jobs.mjs'

const MAX_INPUT = 16 * 1024
const MAX_FLOW = 1024 * 1024
const MAX_SOURCE = 1536 * 1024
const MAX_OUTPUT = 4 * 1024 * 1024
const flowActions = new Set(['flow-plan', 'flow-create', 'flow-lab', 'flow-code', 'flow-save', 'flow-project', 'flow-sync'])
const graphFiles = new Set(['source.flow.json', 'agent.json', 'agent/graph.py', 'agent/state.py'])
const validName = name => typeof name === 'string' && name.length <= 64 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)
const validRevision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const validContent = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= MAX_SOURCE

// The lab is a separate, explicit CLI operation. Never forward a command,
// interpreter, path, provider configuration or Python source from the client.
export async function callLab(binary, root, inputs, signal) {
  const allowed = ['action', 'template', 'thread', 'question', 'rounds', 'fault', 'head', 'checkpoint', 'value', 'lesson']
  if (!inputs || Object.keys(inputs).some(key => !allowed.includes(key)) ||
      !['lesson', 'complete', 'start', 'status', 'step', 'run', 'approve', 'reject', 'recover', 'fork'].includes(inputs.action) ||
      !['review-team', 'tool-loop'].includes(inputs.template)) return { error: 'Проверьте параметры урока.' }
  return runBuilder(binary, root, ['lab'], inputs, signal)
}

// The owner session supplies the workspace root. Only reviewed creation and
// revision-checked edits publish files. Drafts never enter the command line.
export async function callFlow(binary, root, action, inputs, signal) {
  const invalid = { error: 'Проверьте параметры и размер схемы.' }
  if (action === 'flow-sync') {
    if (!validName(inputs?.name)) return invalid
    const { name, ...payload } = inputs
    const keys = Object.keys(payload)
    if (keys.length === 1 && ['preview','preview_state'].includes(keys[0])) {
      if (!validContent(payload[keys[0]])) return invalid
    } else if (keys.length) {
      const { revision, file, content, file_revision } = payload
      if (keys.some(key => !['revision', 'file', 'content', 'file_revision'].includes(key)) ||
          !graphFiles.has(file) || !validRevision(revision) ||
          ('file_revision' in payload && !validRevision(file_revision))) return invalid
      if (!validContent(content)) return { error: 'Ожидается текст UTF-8 до 1,5 МиБ.' }
    }
    // The engine compares all participating files under one lock. Keep the
    // synchronized edit on stdin, including when it contains Python source.
    return runBuilder(binary, root, [action, '--name', name, '--json'], payload, signal)
  }
  const saving = action === 'flow-save'
  if (action === 'flow-code' || saving) {
    // The Rust builder owns the trusted inventory and all filesystem access.
    // Names and relative file identifiers are never resolved by the web host.
    const fields = saving ? ['name', 'file', 'revision', 'content'] : ['name', 'spec', 'file']
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
        Object.keys(inputs).some(k => !fields.includes(k)) ||
        (saving ? fields.some(k => !Object.hasOwn(inputs, k)) : ('name' in inputs) === ('spec' in inputs))) return invalid
    const args = [action, '--json']
    if ('name' in inputs) {
      if (!validName(inputs.name)) return { error: 'Проверьте имя схемы.' }
      args.push('--name', inputs.name)
    } else {
      if (inputs.spec?.flow_version !== 1 || Buffer.byteLength(JSON.stringify(inputs.spec)) > MAX_FLOW) return invalid
      args.push('--spec', '-')
    }
    if ('file' in inputs) {
      if (typeof inputs.file !== 'string' || !/^(?:agent\/|tests\/)?\.?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,80}$/.test(inputs.file)) {
        return { error: 'Недопустимое имя файла.' }
      }
      args.push('--file', inputs.file)
    }
    if (saving) {
      const { content, revision } = inputs
      if (inputs.file === '.langgraph-builder.json') return { code: 'FILE_READ_ONLY', error: 'Манифест проекта доступен только для чтения.' }
      if (!validRevision(revision)) return { error: 'Обновите файл перед сохранением.' }
      if (!validContent(content)) return { error: 'Ожидается текст UTF-8 до 1,5 МиБ.' }
      // The byte count lets the writer reject an interrupted stdin transfer.
      args.push('--revision', revision, '--bytes', String(Buffer.byteLength(content)))
      return runBuilder(binary, root, args, content, signal)
    }
    const result = await runBuilder(binary, root, args, inputs.spec, signal)
    if (!('file' in inputs) && result.code === 'TARGET_MISSING') return { data: { missing: true } }
    return result
  }
  if (!flowActions.has(action) || inputs?.spec?.flow_version !== 1 ||
      Buffer.byteLength(JSON.stringify(inputs.spec)) > MAX_FLOW) return invalid
  const only = (...fields) => Object.keys(inputs).every(key => key === 'spec' || fields.includes(key))
  if (action === 'flow-project') {
    if (!only()) return invalid
    return runBuilder(binary, root, ['flow-project', '--json'], inputs.spec, signal)
  }
  if (action === 'flow-lab') {
    if (!only('action', 'thread_id', 'question', 'decision', 'interrupt_id', 'revision', 'parent_id', 'edited_text', 'comment') ||
        !validReviewFields(inputs) ||
        !['threads', 'start', 'status', 'resume', 'recover', 'fork'].includes(inputs.action)) return invalid
    return runBuilder(binary, root, ['lab'], { ...inputs, template: 'flow' }, signal)
  }
  if (action === 'flow-plan') {
    if (!only()) return invalid
    return runBuilder(binary, root, ['plan', '--spec', '-', '--json'], inputs.spec, signal)
  }
  if (!only('plan_id') || typeof inputs.plan_id !== 'string' || !/^[a-f0-9]{64}$/.test(inputs.plan_id)) return invalid
  const created = await runBuilder(binary, root,
    ['create', '--spec', '-', '--plan-id', inputs.plan_id, '--json'], inputs.spec, signal)
  if (created.error || signal?.aborted) return created
  const checked = await runBuilder(binary, root, ['check', '--name', inputs.spec.name, '--json'], null, signal)
  if (checked.error) return { error: 'Проект записан. Не удалось проверить файлы. ' + checked.error }
  return { data: { ...created.data, check: checked.data } }
}

export async function callApplication(binary, root, cwd, action, inputs, signal) {
  const invalid = { error: 'Укажите каталог Python-проекта внутри рабочей папки.' }
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
      typeof inputs.directory !== 'string' || inputs.directory.length > 4096 ||
      inputs.directory.includes('\0')) return invalid
  const allowed = action === 'application-inspect' ? ['directory', 'backend']
    : action === 'application-edit' ? ['directory','request']
    : action === 'application-revision' ? ['directory']
    : action === 'application-plan' ? ['directory','spec']
    : action === 'application-create' ? ['directory','spec','plan_id']
    : ['directory', 'file']
  if (Object.keys(inputs).some(key => !allowed.includes(key))) return invalid
  const base = await projectPath(root, cwd)
  const directory = await projectPath(root, resolve(base, inputs.directory || '.'))
  if (!(await stat(directory)).isDirectory()) return invalid
  if (action === 'application-inspect') {
    const backend = inputs.backend ?? 'auto'
    if (!['auto','graphify','ast','import'].includes(backend)) return invalid
    return runBuilder(binary, directory, ['project-inspect', '--backend', backend, '--json'], null, signal)
  }
  if (action === 'application-plan' || action === 'application-create') {
    if (!inputs.spec || typeof inputs.spec !== 'object' || Array.isArray(inputs.spec) ||
        Buffer.byteLength(JSON.stringify(inputs.spec)) > 16 * 1024) return invalid
    if (action === 'application-create') {
      if (!validRevision(inputs.plan_id)) return { error: 'Сначала проверьте план проекта.' }
      return runBuilder(binary, directory, ['project-create', '--spec', '-', '--plan-id', inputs.plan_id, '--json'], inputs.spec, signal)
    }
    return runBuilder(binary, directory, ['project-plan', '--spec', '-', '--json'], inputs.spec, signal)
  }
  if (action === 'application-revision') return runBuilder(binary, directory, ['project-revision', '--json'], null, signal)
  if (action === 'application-edit') {
    if (!inputs.request || typeof inputs.request !== 'object' || Array.isArray(inputs.request) ||
        Buffer.byteLength(JSON.stringify(inputs.request)) > 4 * 1024 * 1024) return invalid
    return runBuilder(binary, directory, ['project-edit', '--json'], inputs.request, signal)
  }
  if (typeof inputs.file !== 'string' || inputs.file.length > 4096 || inputs.file.includes('\0')) return invalid
  return runBuilder(binary, directory, ['project-source', '--file', inputs.file, '--json'], null, signal)
}

function runBuilder(binary, root, args, inputs, signal) {
  const env = { AI_INFRA_ROOT: root, AI_INFRA_RESTRICT_ROOT: '1' }
  if (args[0] === 'project-inspect') {
    for (const key of ['HOME', 'GRAPH_MAP_GRAPHIFY']) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  if (args[0] === 'lab') {
    for (const key of ['HOME', 'XDG_STATE_HOME', 'AI_INFRA_LAB_PYTHON']) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  return new Promise(resolve => {
    const child = execFile(binary, [...args, '--project', root], {
      cwd: '/', env,
      signal: args[0] === 'project-create' || (args[0] === 'project-edit' && inputs?.plan_id) ? undefined : signal,
      timeout: args[0] === 'project-create' || (args[0] === 'project-edit' && inputs?.plan_id) ? 0 : args[0] === 'project-inspect' || args[0] === 'project-edit' ? 80000 : 30000,
      maxBuffer: args[0] === 'project-edit' ? 12 * 1024 * 1024 : MAX_OUTPUT,
    }, (failure, stdout, stderr) => {
      try {
        if (!failure) return resolve({ data: JSON.parse(stdout) })
        const detail = JSON.parse(stderr)
        if (['project-inspect','project-source','project-edit','project-plan','project-create'].includes(args[0])) {
          const messages = {
            APPLICATION_SPEC: typeof detail.message === 'string' ? detail.message.slice(0,240) : 'Проверьте параметры проекта.',
            SPEC_INVALID: 'Используйте имя проекта в формате my-application.',
            TARGET_CONFLICT: 'Каталог уже занят. Выберите другое имя или родительский каталог.',
            GRAPHIFY_IMPORT: 'Файл graphify-out/graph.json отсутствует или слишком велик.',
            PYTHON_PARSER: 'Для анализа нужен системный python3.',
            APPLICATION_ANALYSIS: 'Анализатор не смог завершить работу. Попробуйте выбрать меньший пакет.',
            FILE_ENCODING: 'Исходник не в UTF-8.',
            FILE_LIMIT: 'Размер файла больше 512 КиБ.',
            INVALID_ARGUMENT: 'Недопустимый путь или параметры правки.',
            STALE_APPLICATION: 'Исходники на диске изменились. Сохраните черновик отдельно или обновите проект.',
            STALE_PLAN: 'Предпросмотр устарел. Проверьте изменения заново.',
            STALE_FILE: 'Файл изменился или новый путь уже занят.',
            FILE_READ_ONLY: 'Файл доступен только для чтения.',
            FILE_UNAVAILABLE: 'Файл или родительский каталог недоступен.',
            SYNC_ROLLBACK: 'Не удалось восстановить все файлы. Проверьте рабочую папку.',
            EDIT_UNSUPPORTED: typeof detail.message === 'string' ? detail.message.slice(0,240) : 'Эту конструкцию можно изменить в коде.',
            INVALID_APPLICATION_CODE: typeof detail.message === 'string' ? detail.message.slice(0,240) : 'Исправьте синтаксис Python.',

          }
          return resolve({ code: detail.code, error: messages[detail.code] || 'Не удалось прочитать Python-проект.' })
        }
        if (['flow-code', 'flow-save', 'flow-project', 'flow-sync'].includes(args[0])) {
          const errors = {
            ...projectErrors,
            FILE_READ_ONLY: 'Файл доступен только для чтения.',
            INVALID_JSON: 'Исправьте синтаксис JSON перед сохранением.',
            STALE_FILE: 'Файл на диске изменился. Скопируйте свои правки и обновите файл.',
            PYTHON_PARSER: 'Для синхронизации Python нужен системный python3.',
            INVALID_GRAPH_CODE: typeof detail.message === 'string' && detail.message.length <= 240
              ? detail.message : 'Проверьте объявления узлов и связей в graph.py.',
            SYNC_CONFLICT: 'На диске изменены разные версии графа. Выберите, какую версию использовать.',
            SYNC_ROLLBACK: 'Не удалось восстановить все файлы. Проверьте проект на диске перед следующей правкой.',
          }
          if (Object.hasOwn(errors, detail.code)) return resolve({ code: detail.code, error: errors[detail.code] })
          if (args[0] === 'flow-sync') {
            // Only structured flow validation has a localized, fixed message.
            // Never send parser diagnostics or arbitrary stderr to the editor.
            if (detail.code === 'SPEC_INVALID') {
              const field = /^\/(?:nodes|edges|state_fields)(?:\/\d+(?:\/(?:id|config|label))?)?$/.test(detail.pointer) ? detail.pointer + ' · ' : ''
              const message = detail.reason ? detail.message : 'Проверьте имя проекта, блоки и связи в схеме.'
              return resolve({ code: detail.code, error: field + message })
            }
            return resolve({ error: 'Не удалось синхронизировать схему. Проверьте файлы проекта.' })
          }
          if (args[0] === 'flow-save') return resolve({ error: 'Не удалось сохранить файл. Проверьте доступ к проекту.' })
          if (args[0] === 'flow-project') return resolve({ code: 'PROJECT_UNAVAILABLE', error: 'Не удалось проверить проект. Проверьте файлы проекта и схему.' })
        }
        if (['LAB_ACTION', 'SPEC_INVALID', 'FLOW_INVALID'].includes(detail.code)) {
          const field = detail.node_id || detail.pointer
          return resolve({ error: (field ? field + ' · ' : '') + detail.message })
        }
        if (detail.code === 'STALE_PLAN') return resolve({ error: 'Схема изменилась. Запросите новый план.' })
        if (detail.code === 'TARGET_CONFLICT') return resolve({ error: 'Каталог уже занят. Измените имя схемы. Файлы сохранены без изменений.' })
        if (detail.code === 'LAB_RUNTIME' || detail.code === 'LAB_PYTHON') {
          if (inputs?.template === 'flow') return resolve({ error: 'Обновите окружение Lab с LangChain по команде langgraph-builder lab --requirements.' })
          return resolve({ error: 'Проверьте окружение Python и зависимости Lab. Можно открыть запись примера.' })
        }
      } catch { /* Do not reflect stderr or malformed engine output. */ }
      resolve({ error: 'Не удалось выполнить операцию. Проверьте установку Builder и доступ к каталогу.' })
    })
    child.stdin.on('error', () => {})
    if (args[0] === 'flow-save') child.stdin.end(inputs)
    else child.stdin.end(inputs ? JSON.stringify(inputs) : undefined)
  })
}

function within(root, target) {
  const rel = relative(root, target)
  return rel !== '..' && !rel.startsWith('../')
}

async function projectPath(root, path) {
  const canonical = await realpath(resolve(root, path))
  if (!within(root, canonical)) throw new Error('Path must be inside the configured project.')
  return canonical
}

async function validateWorkspace(root, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.cwd !== 'string' || !isAbsolute(body.cwd)) {
    throw new Error('Select a local project first.')
  }
  const cwd = await projectPath(root, body.cwd)
  if (!(await stat(cwd)).isDirectory()) throw new Error('Select a local project directory.')
}

export async function resolveAction(moduleId, actionId, root, body) {
  const module = modules[moduleId]
  const action = module?.actions.find(item => item.id === actionId)
  if (!action) throw new Error('Unknown action')
  await validateWorkspace(root, body)
  const inputs = body.inputs ?? {}
  if (typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error('Invalid inputs')
  const values = {}
  for (const field of action.fields) {
    const value = inputs[field.name] ?? field.initial
    if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) throw new Error('Invalid ' + field.label)
    if (!value.trim() && !action.optionalFields?.includes(field.name)) throw new Error(field.label + ' is required.')
    if (field.options && !field.options.includes(value)) throw new Error('Invalid ' + field.label)
    values[field.name] = action.pathFields?.includes(field.name) ? await projectPath(root, value) : value.trim()
  }
  const sessionId = typeof body.sessionId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(body.sessionId) ? body.sessionId : undefined
  return { action, binary: module.binary, args: action.args(root, values, sessionId) }
}

const ENV_KEYS = ['HOME', 'PATH', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'GRAPH_MAP_STATE', 'SKILLCACHE_STATE_DIR', 'TMPDIR', 'LANG', 'CONTEXT_TASK_ID', 'ORCH_TASK_ID', 'SUBAGENT_WRITE_LOCK_DIR']

/** Execute a single known MCP operation directly on its existing Rust engine. */
export function callEngine(binary, root, tool, args, signal, ambientEnv = process.env) {
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-module-ui', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: tool, arguments: args } },
  ].map(value => JSON.stringify({ jsonrpc: '2.0', ...value })).join('\n') + '\n'
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['mcp'], {
      cwd: root, signal, stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...Object.fromEntries(ENV_KEYS.filter(key => ambientEnv[key] !== undefined).map(key => [key, ambientEnv[key]])),
        AI_INFRA_ROOT: root, AI_INFRA_RESTRICT_ROOT: '1',
      },
    })
    let buffer = '', stderr = '', bytes = 0, failure
    const timer = setTimeout(() => { failure = new Error('Engine request timed out.'); child.kill('SIGKILL') }, 30000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > MAX_OUTPUT) { failure = new Error('Engine result is too large. Narrow the query.'); child.kill('SIGKILL'); return }
      buffer += chunk
    })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
    child.stdin.on('error', () => {})
    child.on('error', error => { failure = error })
    child.on('close', code => {
      clearTimeout(timer)
      if (failure) return reject(failure)
      if (code !== 0) return reject(new Error(stderr || 'Engine exited with code ' + code))
      try {
        const response = buffer.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(value => value.id === 2)
        if (!response || response.error) throw new Error(response?.error?.message ?? 'Missing engine response')
        const result = response.result
        const text = result?.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? ''
        if (result?.isError) throw new Error(text || 'Engine returned an error')
        try { resolve(JSON.parse(text)) } catch { resolve({ text }) }
      } catch (error) { reject(error) }
    })
    child.stdin.end(messages)
  })
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(value))
}

async function readJson(req, limit = MAX_INPUT) {
  let received = 0
  const chunks = []
  for await (const chunk of req) {
    received += chunk.length
    if (received > limit) throw new Error('Request is too large')
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}

export function mountModuleViews(ctx, { root, binDir, ids }) {
  const lifetime = new AbortController()
  let applicationSession
  lifetime.signal.addEventListener('abort',()=>{
    if(applicationSession)rmSync(applicationSession,{recursive:true,force:true})
  },{once:true})
  const applicationJobs=ids.includes('langgraph-builder')?createApplicationJobs(join(binDir,'langgraph-builder'),root,projectPath,lifetime.signal):null
  const disposers = ids.map(id => {
    const prefix = '/ai-infra/modules/' + id
    return ctx.webServer.register({ kind: 'prefix', path: prefix, auth: 'required', handler: async (req, res, peer) => {
      if (peer?.principal?.kind !== 'owner') return send(res, 403, { error: 'Available to the Harness owner.' })
      if (req.method !== 'POST' || req.headers['x-ai-infra-view'] !== '1' || !req.headers['content-type']?.startsWith('application/json')) {
        return send(res, 405, { error: 'Use the module view inside Harness.' })
      }
      const actionId = new URL(req.url, 'http://localhost').pathname.slice(prefix.length + 1)
      const applicationLive=actionId==='application-live'
      const live = actionId === 'flow-live' || actionId === 'flow-lab-live' || applicationLive
      const application = ['application-inspect','application-source','application-edit','application-revision','application-plan','application-create','application-jobs','application-knowledge'].includes(actionId)
      const edit = actionId === 'flow-save' || actionId === 'flow-sync'
      if (edit || actionId === 'flow-project' || live || application) {
        const { origin, host, 'sec-fetch-site': site } = req.headers
        if (!host || (site && site !== 'same-origin') || (origin !== 'http://' + host && origin !== 'https://' + host)) {
          return send(res, 403, { error: 'Выполните действие в локальной панели проекта.' })
        }
      }
      if (id === 'langgraph-builder' && (providerActions.has(actionId) || actionId === 'flow-provider' || actionId === 'default-deepseek')) {
        // JSON parser and filesystem errors may contain user input. Do not
        // forward them to the normal module result or the engine process.
        try {
          const body = await readJson(req)
          await validateWorkspace(root, body)
          if (actionId === 'default-deepseek') {
            if (!body.inputs || typeof body.inputs !== 'object' || Array.isArray(body.inputs) ||
                Object.keys(body.inputs).length) return send(res, 400, { error: 'Укажите только рабочую папку.' })
            return send(res, 200, { data: await defaultDeepSeekStatus(root) })
          }
          if (actionId === 'flow-provider') {
            const { name, provider } = body.inputs
            if (Object.keys(body.inputs).length !== 2 || !['deepseek', 'openai'].includes(provider)) {
              return send(res, 400, { error: 'Проверьте поставщика модели и имя агента.' })
            }
            // Return only the effective scope, never credentials or file paths.
            const source = await readProvider(root, name, provider).then(settings => settings.source, error => {
              if (error.code === 'ENOENT') return null
              throw error
            })
            const data = { configured: source !== null }
            if (provider === 'deepseek') data.source = source
            return send(res, 200, { data })
          }
          const result = await updateProvider(root, actionId, body.inputs)
          return send(res, result.error ? 400 : 200, result)
        } catch {
          return send(res, 400, { error: 'Проверьте рабочую папку и права доступа к локальным настройкам провайдера.' })
        }
      }
      const controller = new AbortController()
      const signal = AbortSignal.any([lifetime.signal, controller.signal])
      res.once('close', () => controller.abort())
      if (id === 'langgraph-builder' && (actionId === 'lab' || actionId === 'mentor' || actionId === 'flow-source' || live || application || flowActions.has(actionId))) {
        try {
          const flow = flowActions.has(actionId)
          // JSON.stringify may double valid source bytes when escaping text.
          const limit = ['application-jobs','application-knowledge'].includes(actionId) ? MAX_FLOW : actionId === 'application-edit' ? 4 * 1024 * 1024 : ['application-plan','application-create'].includes(actionId) ? 16 * 1024 : edit ? 2 * MAX_SOURCE : flow || live ? MAX_FLOW : 0
          const extraBytes = live ? MAX_DEBUG_PATCH_BYTES : actionId === 'flow-lab' ? 6 * (65536 + 2000) : 0
          const body = await readJson(req, limit + MAX_INPUT + extraBytes)
          await validateWorkspace(root, body)
          const binary = join(binDir, 'langgraph-builder')
          let result
          if(actionId==='application-knowledge'){
            const response=await applicationJobs.knowledge(body.inputs,signal)
            if(!signal.aborted)send(res,response.error?400:200,response)
            return
          }
          if(actionId==='application-jobs'){
            const inputs=body.inputs
            if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))return send(res,400,{error:'Проверьте параметры запуска.'})
            const {directory,...options}=inputs
            let project=root
            if(!['settings','configure'].includes(options.action)){
              if(typeof directory!=='string'||directory.length>4096)return send(res,400,{error:'Укажите каталог приложения.'})
              const base=await projectPath(root,body.cwd)
              project=await projectPath(root,resolve(base,directory||'.'))
              if(!(await stat(project)).isDirectory())return send(res,400,{error:'Каталог приложения недоступен.'})
            }
            if(options.action==='watch'){
              const error=await applicationJobs.watch(project,options,signal,res)
              if(error&&!signal.aborted)send(res,400,{error})
              return
            }
            const response=await applicationJobs.handle(project,options)
            if(!signal.aborted)send(res,response.error?400:200,response)
            return
          }
          if (applicationLive) {
            if(!body.inputs||typeof body.inputs.directory!=='string'||body.inputs.directory.length>4096) {
              return send(res,400,{error:'Укажите каталог приложения.'})
            }
            const base=await projectPath(root,body.cwd)
            const directory=await projectPath(root,resolve(base,body.inputs.directory||'.'))
            if(!(await stat(directory)).isDirectory())return send(res,400,{error:'Каталог приложения недоступен.'})
            const {directory:ignored,...inputs}=body.inputs
            applicationSession??=mkdtempSync(join(tmpdir(),'langgraph-workbench-'))
            const failure=await streamApplication(binary,directory,inputs,signal,res,applicationSession,root)
            if(failure&&!signal.aborted)send(res,400,{error:failure})
            return
          }
          if (live) {
            const error = await streamFlow(binary, root, body.inputs, signal, res, actionId === 'flow-lab-live')
            if (error && !signal.aborted) send(res, 400, { error })
            return
          }
          if (application) result = await callApplication(binary, root, body.cwd, actionId, body.inputs, signal)
          else if (flow) result = await callFlow(binary, root, actionId, body.inputs, signal)
          else if (actionId === 'flow-source') {
            if (Object.keys(body.inputs ?? {}).length) return send(res, 400, { error: 'Укажите только рабочую папку.' })
            result = await runBuilder(binary, root, ['lab'], {template: 'flow', action: 'source'}, signal)
          } else if (actionId === 'mentor') result = await askMentor(root, body.inputs, signal)
          else result = await callLab(binary, root, body.inputs, signal)
          if (!signal.aborted) send(res, ['STALE_FILE','SYNC_CONFLICT','STALE_APPLICATION','STALE_PLAN'].includes(result.code) ? 409 : result.error ? 400 : 200, result)
        } catch {
          if (res.headersSent) res.destroy()
          else if (!signal.aborted) send(res, 400, { error: 'Проверьте рабочую папку, размер и параметры запроса.' })
        }
        return
      }
      let operation
      try {
        operation = await resolveAction(id, actionId, root, await readJson(req))
        const data = await callEngine(join(binDir, operation.binary), root, operation.action.tool, operation.args, signal)
        if (!signal.aborted) send(res, 200, { data })
      } catch (error) {
        if (signal.aborted) return
        const message = error.message
        if (operation?.action.missingSystem && /source file is missing|system\.json|not found/i.test(message)) {
          return send(res, 200, { empty: 'No system.json or system configuration was found for this project.' })
        }
        send(res, operation ? 422 : 400, { error: message })
      }
    } })
  })
  ctx.effect(() => () => { lifetime.abort(); for (const dispose of disposers) dispose() }, 'AI Infrastructure module views')
}
