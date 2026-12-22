import { access, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ignored = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'var', 'coverage', 'cache', 'public', 'tests', 'test', 'docs', 'examples', 'src', 'translations'])
const exists = async path => { try { return (await stat(path)).isFile() } catch { return false } }
async function executable(name) {
  const paths = isAbsolute(name) ? [name] : String(process.env.PATH || '').split(delimiter).filter(Boolean).map(path => join(path, name))
  for (const path of paths) {
    try { await access(path, constants.X_OK); if ((await stat(path)).isFile()) return path } catch {}
  }
  return null
}
async function text(root, file, limit = 512 * 1024) {
  try {
    const path = await realpath(file), rel = relative(root, path)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return ''
    const info = await stat(path)
    return info.isFile() && info.size <= limit ? await readFile(path, 'utf8') : ''
  } catch { return '' }
}
async function json(root, file) { try { return JSON.parse(await text(root, file)) } catch { return null } }
const rel = (root, path) => relative(root, path).split(sep).join('/') || '.'
const names = manifest => new Set([...Object.keys(manifest?.dependencies || {}), ...Object.keys(manifest?.devDependencies || {}), ...Object.keys(manifest?.require || {}), ...Object.keys(manifest?.['require-dev'] || {})])
function installedNode(directory, specifier) {
  try { return createRequire(join(directory, 'package.json')).resolve(specifier) } catch { return null }
}

export async function detectTelemetryProject(root) {
  const technologies = new Map(), services = [], usedPorts = new Set()
  function technology(name, evidence) {
    if (!technologies.has(name)) technologies.set(name, { name, evidence: [] })
    const entry = technologies.get(name)
    if (entry.evidence.length < 8 && !entry.evidence.includes(evidence)) entry.evidence.push(evidence)
  }
  function port(preferred) {
    while (usedPorts.has(preferred)) preferred++
    usedPorts.add(preferred)
    return preferred
  }
  function service(directory, kind, label, properties) {
    const path = rel(root, directory)
    const id = createHash('sha256').update(path + ':' + kind).digest('hex').slice(0, 16)
    services.push({ id, path, cwd: directory, kind, label, ...properties })
  }

  const compose = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']
  let webPort = 8000
  for (const name of compose) {
    const content = await text(root, join(root, name))
    if (!content) continue
    technology('Docker Compose', name)
    for (const [pattern, nameOf] of [[/image:\s*["']?mysql[:\s]/i, 'MySQL'], [/image:\s*["']?mariadb[:\s]/i, 'MariaDB'], [/image:\s*["']?postgres(?:ql)?[:\s]/i, 'PostgreSQL'], [/image:\s*["']?redis[:\s]/i, 'Redis'], [/image:\s*["']?getmeili\/meilisearch[:\s]/i, 'Meilisearch']]) {
      if (pattern.test(content)) technology(nameOf, name)
    }
    // Prefer the published HTTP port from a web/PHP service in local compose.
    const block = /^ {2}[\w-]*(?:web|php|backend)[\w-]*:\s*\n((?: {4,}[^\n]*\n|\n)*)/im.exec(content)?.[1]
    const exposed = block && /-\s*["']?(\d{2,5}):(80|8080)["']?\s*(?:\n|$)/.exec(block)
    if (exposed && Number(exposed[1]) < 65536 && Number(exposed[1]) >= 1024) webPort = Number(exposed[1])
  }
  const ddev = await text(root, join(root, '.ddev/config.yaml'))
  if (ddev) technology('DDEV', '.ddev/config.yaml')
  const directories = [{ directory: root, depth: 0 }]
  const visited = []
  for (let i = 0; i < directories.length && i < 100; i++) {
    const { directory, depth } = directories[i]
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch { continue }
    visited.push({ directory, entries })
    if (depth >= 3) continue
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name) && directories.length < 100) {
        directories.push({ directory: join(directory, entry.name), depth: depth + 1 })
      }
    }
  }
  const php = await executable('php')
  const pythonGlobal = await executable('python3') ?? await executable('python')
  let phpExtension = false
  if (php) {
    try { phpExtension = /^opentelemetry$/im.test((await exec(php, ['-m'], { timeout: 2000, maxBuffer: 32768 })).stdout) } catch {}
  }
  const javaAgent = [process.env.OTEL_JAVAAGENT_PATH, join(homedir(), '.local/share/graph-map/agents/opentelemetry-javaagent.jar')].filter(Boolean)
  let agent = null
  for (const candidate of javaAgent) if (isAbsolute(candidate) && await exists(candidate)) { agent = candidate; break }
  for (const { directory, entries } of visited) {
    const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
    const path = rel(root, directory)
    const evidence = name => path === '.' ? name : path + '/' + name
    if (files.has('package.json')) {
      const pkg = await json(root, join(directory, 'package.json'))
      if (pkg && typeof pkg === 'object') {
        const deps = names(pkg), scripts = pkg.scripts || {}
        technology('Node.js', evidence('package.json'))
        if (deps.has('typescript')) technology('TypeScript', evidence('package.json'))
        for (const [dependency, framework] of [['nuxt','Nuxt'],['next','Next.js'],['vite','Vite'],['vue','Vue'],['react','React'],['express','Express'],['fastify','Fastify'],['@nestjs/core','NestJS'],['pg','PostgreSQL'],['mysql2','MySQL'],['better-sqlite3','SQLite'],['prisma','Prisma']]) {
          if (deps.has(dependency)) technology(framework, evidence('package.json'))
        }
        const script = ['dev', 'start', 'serve'].find(name => typeof scripts[name] === 'string') ?? null
        const framework = deps.has('nuxt') ? 'Nuxt' : deps.has('next') ? 'Next.js' : deps.has('vite') ? 'Vite' : deps.has('express') ? 'Express' : deps.has('fastify') ? 'Fastify' : deps.has('@nestjs/core') ? 'NestJS' : 'Node.js'
        if (script || framework === 'Nuxt' || framework === 'Next.js' || framework === 'Vite') {
          const preferred = port(framework === 'Vite' ? 5173 : ['Nuxt','Next.js'].includes(framework) ? 3000 : 3001)
          let command, args = [], browser = false
          const cliName = framework === 'Nuxt' ? 'nuxt' : framework === 'Next.js' ? 'next' : framework === 'Vite' ? 'vite' : null
          const cli = cliName && join(directory, 'node_modules/.bin', cliName)
          if (cli && await exists(cli)) {
            command = process.execPath
            args = framework === 'Nuxt' ? [cli, 'dev', '--host', '127.0.0.1', '--port', String(preferred)] :
              framework === 'Next.js' ? [cli, 'dev', '--hostname', '127.0.0.1', '--port', String(preferred)] :
              [cli, '--host', '127.0.0.1', '--port', String(preferred), '--strictPort']
            if (framework === 'Nuxt') {
              const dotenv = /(?:^|\s)--dotenv\s+([\w./-]+)/.exec(scripts.dev || '')?.[1]
              if (dotenv && !isAbsolute(dotenv) && !dotenv.split('/').includes('..') && await exists(join(directory, dotenv))) args.push('--dotenv', dotenv)
              browser = true
            }
          } else if (script) {
            const direct = /^node\s+([\w./-]+)$/.exec(scripts[script].trim())
            const entry = direct && resolve(directory, direct[1])
            if (entry && !relative(directory, entry).startsWith('..' + sep) && await exists(entry)) {
              command = process.execPath; args = [entry]
            } else {
              const preferredManager = String(pkg.packageManager || '').split('@')[0] || (files.has('yarn.lock') ? 'yarn' : files.has('pnpm-lock.yaml') ? 'pnpm' : 'npm')
              if (['npm','pnpm','yarn','bun'].includes(preferredManager)) command = await executable(preferredManager)
              if (command) args = ['run', script]
            }
          }
          const official = installedNode(directory, '@opentelemetry/auto-instrumentations-node/register')
          service(directory, 'node', framework + ' · ' + (pkg.name || basename(directory)), {
            framework, command, args, port: preferred, browser, adapter: official ? 'node-otel' : 'node-local', agent: official,
            coverage: official ? 'Installed OpenTelemetry Node.js auto-instrumentation' :
              (browser ? 'Browser fetch, Node HTTP and SQLite (bundled OTLP adapter)' : 'Node HTTP and SQLite (bundled OTLP adapter)'),
            reason: command ? null : 'Install the project dependencies or make its package manager available.',
          })
        }
      }
    }
    if (files.has('composer.json')) {
      const manifest = await json(root, join(directory, 'composer.json')), deps = names(manifest)
      technology('PHP', evidence('composer.json'))
      const symfony = [...deps].some(name => name.startsWith('symfony/')) || await exists(join(directory, 'symfony.lock'))
      const laravel = deps.has('laravel/framework')
      if (symfony) technology('Symfony', evidence('composer.json'))
      if (laravel) technology('Laravel', evidence('composer.json'))
      if (deps.has('doctrine/dbal') || await exists(join(directory, 'vendor/doctrine/dbal/composer.json'))) technology('Doctrine DBAL', evidence('composer.json'))
      if (await exists(join(directory, 'public/index.php'))) {
        const official = phpExtension && await exists(join(directory, 'vendor/open-telemetry/sdk/composer.json'))
        const ready = await exists(join(directory, 'vendor/autoload.php'))
        const preferred = port(webPort)
        const framework = symfony ? 'Symfony' : laravel ? 'Laravel' : 'PHP'
        service(directory, 'php', framework + ' · ' + basename(directory), { framework, command: ready ? php : null,
          args: [], port: preferred, adapter: official ? 'php-otel' : 'php-local', browser: false,
          coverage: official ? 'Installed OpenTelemetry PHP SDK and observer extension' :
            symfony ? 'Request timing and available Symfony profiler events / Doctrine totals' : 'PHP HTTP request timing (bundled OTLP adapter)',
          reason: !ready ? 'Composer dependencies are missing.' : !php ? 'PHP is not available in PATH.' : null,
        })
      }
    }
    if (files.has('pyproject.toml') || files.has('requirements.txt') || files.has('Pipfile') || files.has('manage.py') || files.has('main.py') || files.has('app.py')) {
      const manifest = (await text(root, join(directory, 'pyproject.toml'))) + '\n' + (await text(root, join(directory, 'requirements.txt')))
      technology('Python', evidence(files.has('pyproject.toml') ? 'pyproject.toml' : files.has('requirements.txt') ? 'requirements.txt' : files.has('manage.py') ? 'manage.py' : files.has('main.py') ? 'main.py' : 'app.py'))
      const django = files.has('manage.py') || /\bdjango\b/i.test(manifest)
      const fastapi = /\bfastapi\b/i.test(manifest)
      const flask = /\bflask\b/i.test(manifest)
      if (django) technology('Django', evidence('manage.py'))
      if (fastapi) technology('FastAPI', evidence('pyproject.toml / requirements.txt'))
      if (flask) technology('Flask', evidence('pyproject.toml / requirements.txt'))
      const preferred = port(8000)
      let args
      if (files.has('manage.py')) args = ['manage.py', 'runserver', '127.0.0.1:' + preferred, '--noreload']
      else if (fastapi && (files.has('main.py') || files.has('app.py'))) args = ['-m','uvicorn',(files.has('main.py') ? 'main' : 'app') + ':app','--host','127.0.0.1','--port',String(preferred)]
      else if (flask && files.has('app.py')) args = ['-m','flask','--app','app','run','--host','127.0.0.1','--port',String(preferred),'--no-reload']
      else {
        for (const name of ['main.py','app.py','server.py']) {
          if (files.has(name) && /\b(?:HTTPServer|ThreadingHTTPServer|serve_forever)\b/.test(await text(root, join(directory,name)))) { args = [name]; break }
        }
      }
      if (args) {
        const interpreter = await executable(join(directory,'.venv/bin/python')) ?? await executable(join(directory,'venv/bin/python')) ?? pythonGlobal
        const official = interpreter && await executable(join(dirname(interpreter),'opentelemetry-instrument'))
        const framework = django ? 'Django' : fastapi ? 'FastAPI' : flask ? 'Flask' : 'Python'
        service(directory, 'python', framework + ' · ' + basename(directory), { framework, command: interpreter, args, port: preferred,
          adapter: official ? 'python-otel' : 'python-local', agent: official, browser: false,
          coverage: official ? 'Installed OpenTelemetry Python auto-instrumentation' : 'Python HTTP, WSGI/ASGI and SQLite (bundled OTLP adapter)',
          reason: interpreter ? null : 'Python is not available.',
        })
      }
    }
    if (files.has('pom.xml') || files.has('build.gradle') || files.has('build.gradle.kts')) {
      const name = files.has('pom.xml') ? 'pom.xml' : files.has('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle'
      const manifest = await text(root, join(directory, name))
      technology(name.endsWith('.kts') ? 'Kotlin/JVM' : 'Java/JVM', evidence(name))
      if (/spring-boot/i.test(manifest)) {
        technology('Spring Boot', evidence(name))
        const maven = files.has('pom.xml')
        const command = maven ? await executable(join(directory,'mvnw')) ?? await executable('mvn') : await executable(join(directory,'gradlew')) ?? await executable('gradle')
        const sdk = /opentelemetry/i.test(manifest)
        service(directory, 'jvm', 'Spring Boot · ' + basename(directory), { framework:'Spring Boot', command: agent || sdk ? command : null,
          args: [maven ? 'spring-boot:run' : 'bootRun'], port: port(8080), adapter: 'jvm', agent,
          coverage: agent ? 'Installed OpenTelemetry Java agent' : sdk ? 'Existing SDK · automatic exporter settings' : 'Java agent or SDK required',
          reason: !agent && !sdk ? 'No installed Java agent or project SDK was detected.' : !command ? 'Build runner unavailable.' : null,
        })
      }
    }
    if (files.has('go.mod')) {
      const manifest = await text(root,join(directory,'go.mod'))
      technology('Go',evidence('go.mod'))
      if (files.has('main.go') && /go\.opentelemetry\.io\/otel/.test(manifest)) service(directory,'go','Go · '+basename(directory),{
        framework:'Go',command:await executable('go'),args:['run','.'],port:port(8080),adapter:'sdk',coverage:'Existing Go SDK · automatic exporter settings',
      })
    }
    if (files.has('Cargo.toml')) {
      const manifest = await text(root,join(directory,'Cargo.toml'))
      technology('Rust',evidence('Cargo.toml'))
      if (/opentelemetry/i.test(manifest) && await exists(join(directory,'src/main.rs'))) service(directory,'rust','Rust · '+basename(directory),{
        framework:'Rust',command:await executable('cargo'),args:['run'],port:port(8080),adapter:'sdk',coverage:'Existing Rust SDK · automatic exporter settings',
      })
    }
    if (files.has('Gemfile')) technology('Ruby', evidence('Gemfile'))
    if (files.has('CMakeLists.txt') || files.has('Makefile')) technology('C/C++ build', evidence(files.has('CMakeLists.txt') ? 'CMakeLists.txt' : 'Makefile'))
    if (files.has('Package.swift')) technology('Swift', evidence('Package.swift'))
    if (files.has('build.sbt')) technology('Scala', evidence('build.sbt'))
    const csproj = [...files].find(name => extname(name) === '.csproj')
    if (csproj) {
      technology('.NET / C#', evidence(csproj))
      const manifest = await text(root,join(directory,csproj))
      if (/OpenTelemetry/i.test(manifest)) service(directory,'dotnet','.NET · '+basename(csproj,'.csproj'),{
        framework:'.NET',command:await executable('dotnet'),args:['run','--project',csproj],port:port(5000),adapter:'sdk',coverage:'Existing .NET SDK · automatic exporter settings',
      })
    }
  }
  const origins = [...new Set(services.filter(item => item.port).flatMap(item => ['http://127.0.0.1:' + item.port, 'http://localhost:' + item.port]))]
  return { technologies: [...technologies.values()], services, origins, containers: technologies.has('Docker Compose') || technologies.has('DDEV') }
}
