import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { modules } from './catalog.mjs'

const MAX_INPUT = 16 * 1024
const MAX_OUTPUT = 4 * 1024 * 1024

function within(root, target) {
  const rel = relative(root, target)
  return rel !== '..' && !rel.startsWith('../')
}

async function projectPath(root, path) {
  const canonical = await realpath(resolve(root, path))
  if (!within(root, canonical)) throw new Error('Path must be inside the configured project.')
  return canonical
}

export async function resolveAction(moduleId, actionId, root, body) {
  const module = modules[moduleId]
  const action = module?.actions.find(item => item.id === actionId)
  if (!action) throw new Error('Unknown action')
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.cwd !== 'string' || !isAbsolute(body.cwd)) {
    throw new Error('Select a local project first.')
  }
  const cwd = await projectPath(root, body.cwd)
  if (!(await stat(cwd)).isDirectory()) throw new Error('Select a local project directory.')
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

async function readJson(req) {
  let received = 0
  const chunks = []
  for await (const chunk of req) {
    received += chunk.length
    if (received > MAX_INPUT) throw new Error('Request is too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function mountModuleViews(ctx, { root, binDir, ids }) {
  const lifetime = new AbortController()
  const disposers = ids.map(id => {
    const prefix = '/ai-infra/modules/' + id
    return ctx.webServer.register({ kind: 'prefix', path: prefix, auth: 'required', handler: async (req, res, peer) => {
      if (peer?.principal?.kind !== 'owner') return send(res, 403, { error: 'Available to the Harness owner.' })
      if (req.method !== 'POST' || req.headers['x-ai-infra-view'] !== '1' || !req.headers['content-type']?.startsWith('application/json')) {
        return send(res, 405, { error: 'Use the module view inside Harness.' })
      }
      const actionId = new URL(req.url, 'http://localhost').pathname.slice(prefix.length + 1)
      const controller = new AbortController()
      const signal = AbortSignal.any([lifetime.signal, controller.signal])
      res.once('close', () => controller.abort())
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
