import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { detectTelemetryProject } from './telemetry-plan.mjs'

const adapter = name => fileURLToPath(new URL(name, import.meta.url))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const envOption = value => JSON.stringify(value)

async function availablePort(port) {
  if (!port) return true
  const server = createServer()
  return new Promise(resolve => {
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

function publicService(service, running, connection) {
  return {
    id: service.id, path: service.path, kind: service.kind, label: service.label, framework: service.framework, browser: service.browser,
    port: service.port, coverage: service.coverage, launchable: !!service.command,
    reason: service.reason, state: running?.state ?? 'idle', exitCode: running?.exitCode,
    restartNeeded: running?.state === 'running' && running.token !== connection?.token,
  }
}

export function telemetryEnvironment(service, connection, origins, extra = {}) {
  return {
    ...process.env,
    // Export only this launched component to this project's collector.
    OTEL_SERVICE_NAME: service.label.replace(/[^\w.-]+/g, '-').slice(0, 100),
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_ENDPOINT: connection.endpoint.replace(/\/v1\/traces$/, ''),
    OTEL_EXPORTER_OTLP_HEADERS: connection.header + '=' + connection.token,
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: connection.endpoint,
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: connection.header + '=' + connection.token,
    OTEL_BSP_SCHEDULE_DELAY: '250',
    OTEL_PROPAGATORS: 'tracecontext,baggage',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_LOGS_EXPORTER: 'none',
    GRAPH_MAP_OTLP_ENDPOINT: connection.endpoint,
    GRAPH_MAP_OTLP_TOKEN: connection.token,
    GRAPH_MAP_PROJECT_ROOT: extra.root || service.cwd,
    GRAPH_MAP_TRACE_ORIGINS: JSON.stringify(origins),
    ...(service.port ? { PORT: String(service.port), HOST: '127.0.0.1' } : {}),
    ...extra.env,
  }
}

async function nuxtLayer(directory, service, connection, origins, propagateOrigins) {
  const layer = join(directory, 'nuxt-' + service.id)
  await mkdir(layer, { recursive: true, mode: 0o700 })
  const source = await readFile(adapter('telemetry-browser.js'), 'utf8')
  const config = JSON.stringify({ endpoint: connection.endpoint, token: connection.token, service: service.label + '-browser', origins, propagateOrigins })
  await writeFile(join(layer, 'graph-map.client.mjs'), source +
    '\nexport default function () { installGraphMapBrowser(' + config + ') }\n', { mode: 0o600 })
  const configuration = 'import { fileURLToPath } from "node:url";\nexport default { plugins: [fileURLToPath(new URL("./graph-map.client.mjs", import.meta.url))] };\n'
  await writeFile(join(layer, 'nuxt.config.mjs'), configuration, { mode: 0o600 })
  return layer
}

export function createTelemetryLauncher({ detect = detectTelemetryProject } = {}) {
  const projects = new Map()
  let disposed = false
  async function project(id, root, refresh = false) {
    let record = projects.get(id)
    if (!record) { record = { root, plan: null, scan: null, processes: new Map(), directories: new Set(), connection: null }; projects.set(id, record) }
    if (!record.plan || refresh) {
      record.scan ??= detect(root).then(plan => { record.plan = plan; return plan }).finally(() => { record.scan = null })
      await record.scan
    }
    return record
  }
  function summary(record) {
    return {
      available: true, ready: !!record.connection, technologies: record.plan.technologies,
      containers: record.plan.containers, origins: record.plan.origins,
      services: record.plan.services.map(service => publicService(service, record.processes.get(service.id), record.connection)),
    }
  }
  async function status(id, root, refresh = false) { return summary(await project(id, root, refresh)) }
  async function prepare(id, root, connection) {
    if (disposed) throw new Error('Instrumentation launcher is closed.')
    const record = await project(id, root)
    if (record.connection?.token === connection.token) return summary(record)
    const directory = await mkdtemp(join(tmpdir(), 'graph-map-otel-'))
    record.directories.add(directory)
    await writeFile(join(directory, 'sitecustomize.py'), await readFile(adapter('telemetry-python.py')), { mode: 0o600 })
    record.connection = connection
    record.directory = directory
    return summary(record)
  }
  function stopCapture(id) {
    const record = projects.get(id)
    if (record) record.connection = null
  }
  async function launch(id, root, serviceId) {
    if (disposed) throw new Error('Instrumentation launcher is closed.')
    const record = await project(id, root)
    if (!record.connection) throw new Error('Start Live capture before launching a service.')
    const service = record.plan.services.find(item => item.id === serviceId)
    if (!service?.command) throw new Error('No supported launch command for this service.')
    const existing = record.processes.get(serviceId)
    if (existing && ['starting', 'running'].includes(existing.state)) return summary(record)
    const connection = record.connection
    const running = { state: 'starting', child: null, token: connection.token }
    record.processes.set(serviceId, running)
    try {
      if (!await availablePort(service.port)) throw new Error('Port ' + service.port + ' is already in use. Stop that development server before launching a traced instance.')
      if (record.connection?.token !== connection.token) throw new Error('The active capture has changed. Start the service again.')
      let command = service.command
      const args = [...service.args]
      const extra = {}
      if (service.adapter.startsWith('node-')) {
        const preload = service.agent || adapter('telemetry-node.cjs')
        extra.NODE_OPTIONS = [process.env.NODE_OPTIONS, '--require=' + envOption(preload)].filter(Boolean).join(' ')
        if (service.browser && service.framework === 'Nuxt') {
          const propagate = record.plan.services.filter(item => item.id !== service.id &&
            item.adapter === 'php-local' &&
            record.processes.get(item.id)?.state === 'running').flatMap(item =>
            ['http://127.0.0.1:' + item.port, 'http://localhost:' + item.port])
          const layer = await nuxtLayer(record.directory, service, connection, record.plan.origins, propagate)
          extra.GRAPH_MAP_NUXT_LAYER = layer
          args.splice(0, 2, adapter('telemetry-nuxt.mjs'))
        }
      } else if (service.adapter.startsWith('php-')) {
        if (service.adapter === 'php-otel') extra.OTEL_PHP_AUTOLOAD_ENABLED = 'true'
        extra.GRAPH_MAP_PHP_PREPEND = service.adapter === 'php-local' ? adapter('telemetry-php.php') : ''
        args.push('-S', '127.0.0.1:' + service.port, '-t', 'public', adapter('telemetry-php-router.php'))
      } else if (service.adapter === 'python-otel') {
        args.unshift(command)
        command = service.agent
      } else if (service.adapter === 'python-local') {
        extra.PYTHONPATH = [record.directory, process.env.PYTHONPATH].filter(Boolean).join(delimiter)
        extra.PYTHONDONTWRITEBYTECODE = '1'
      } else if (service.adapter === 'jvm' && service.agent) {
        extra.JAVA_TOOL_OPTIONS = [process.env.JAVA_TOOL_OPTIONS, '-javaagent:' + envOption(service.agent)].filter(Boolean).join(' ')
        extra.SERVER_PORT = String(service.port)
      }
      if (record.connection?.token !== connection.token) throw new Error('The active capture has changed. Start the service again.')
      const child = spawn(command, args, {
        cwd: service.cwd, env: telemetryEnvironment(service, connection, record.plan.origins, { root, env: extra }),
        stdio: 'ignore', detached: process.platform !== 'win32',
      })
      running.child = child
      child.once('exit', (code, signal) => {
        running.exitCode = code ?? signal
        running.state = running.state === 'stopping' ? 'stopped' : 'exited'
        running.child = null
      })
      await new Promise((resolveSpawn, rejectSpawn) => {
        child.once('spawn', resolveSpawn); child.once('error', rejectSpawn)
      })
      if (running.child) running.state = 'running'
      return summary(record)
    } catch (error) {
      running.state = 'failed'; running.child = null
      throw error
    }
  }
  async function stop(id, serviceId) {
    const record = projects.get(id), running = record?.processes.get(serviceId)
    if (!running?.child) return record ? summary(record) : null
    const child = running.child
    running.state = 'stopping'
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM')
      else child.kill('SIGTERM')
    } catch {}
    for (let i = 0; i < 10 && running.child; i++) await sleep(100)
    if (running.child) {
      try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL') } catch {}
    }
    return summary(record)
  }
  return {
    status, prepare, launch, stop, stopCapture,
    async dispose() {
      disposed = true
      for (const [id, record] of projects) {
        await Promise.all([...record.processes.keys()].map(serviceId => stop(id, serviceId)))
        await Promise.all([...record.directories].map(directory => rm(directory, { recursive: true, force: true })))
      }
      projects.clear()
    },
  }
}
