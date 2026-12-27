#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import catalog from './marketplace.json' with { type: 'json' }
import { stageGraphAssets } from './graph-assets.mjs'
import { buildSkills } from './skills.mjs'
import { modules, visualCatalog } from './module-ui/catalog.mjs'
import { createFlowDebugger, debugStyle } from './module-ui/flow-debug.mjs'
import { accessStyle, validStateAccess, stateAccessEditor } from './module-ui/flow-access.mjs'
import { changesStyle, stateChanges } from './module-ui/flow-changes.mjs'
import { stateStyle, stateFieldSchema, validStateFields, createStateEditor } from './module-ui/flow-state.mjs'
import { createFlowSync } from './module-ui/flow-sync.mjs'
import { feedbackEdges, renderFlowPreview } from './module-ui/flow-preview.mjs'
import { mountFlow } from './module-ui/flow.mjs'
import { syntaxTokens } from './module-ui/syntax.mjs'
import { renderSource, openProjectCode, projectCodeStyle } from './module-ui/project-code.mjs'
import { mountLab } from './module-ui/lab.mjs'
import { mountApplication, applicationStyle } from './module-ui/application.mjs'
import { createApplicationCamera } from './module-ui/application-camera.mjs'
import { createApplicationFollow } from './module-ui/application-follow.mjs'
import { createRagInspector, ragInspectorStyle } from './module-ui/application-rag-inspector.mjs'
import { createApplicationRag, applicationRagStyle } from './module-ui/application-rag.mjs'
import { architectureCatalog } from './module-ui/architecture-catalog.mjs'
import { architectureStyle, createArchitectureExplorer, architectureObservations } from './module-ui/architecture-explorer.mjs'
import { createRuntimeArchitecture } from './module-ui/architecture-runtime.mjs'
import { createApplicationReplay } from './module-ui/application-replay.mjs'
import { labDiagram } from './module-ui/diagram.mjs'
import { lessons, explainStep } from './module-ui/lessons.mjs'
import { builderTheme } from './module-ui/builder-theme.mjs'
import { labStyle } from './module-ui/lab-style.mjs'

const source = import.meta.dirname
const repo = resolve(source, '..')
const plugins = Object.keys(catalog.plugins)
const suite = catalog.default
const packageName = id => '@alex-caepio/dsh-' + id
const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

function cordisPatch(id, timeout, hooks, graphEntry, moduleIds) {
  let template = readFileSync(join(source, 'cordis.patch.yml.in'), 'utf8')
  if (hooks) template += `
    - id: infra-PLUGIN-hooks
      name: ./hooks.mjs
      inject: [aiInfra_PLUGIN]
      config:
        plugin: PLUGIN
        root: !!js ctx.get('aiInfra_PLUGIN').root
`
  if (graphEntry) template += `
    - id: infra-PLUGIN-graph-view
      name: ./graph-ui/${graphEntry}
      inject: [aiInfra_PLUGIN]
`
  if (moduleIds.length) template += `
    - id: infra-PLUGIN-module-views
      name: ./module-ui/entry.mjs
      inject: [aiInfra_PLUGIN]
      config:
        root: !!js ctx.get('aiInfra_PLUGIN').root
        ids: ${JSON.stringify(moduleIds)}
`
  return template.replaceAll('PLUGIN', id).replace('TIMEOUT_MS', String(timeout))
}

// DSH discovers client modules by the nearest package manifest. Keep each
// view package distinct from the existing MCP and hook loader rows.
function writeClientPackage(directory, name, version, client, entry = 'entry.mjs') {
  const main = './' + entry
  const manifest = {
    name, version, type: 'module', main,
    exports: { '.': main, './client': './client.js', './package.json': './package.json' },
    dsh: { client: { platform: 'web', inject: [
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-client-ui-renderer',
      '@deepseek-ai/dsh-client-ui-session',
    ] } },
  }
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(join(directory, 'client.js'), client.replace('PACKAGE_NAME', JSON.stringify(name)))
}

function stage(id, dir) {
  const { binary, skills, hooks } = catalog.plugins[id]
  const src = join(repo, 'plugins', id)
  const { version, license, author, homepage } = readJson(join(src, '.claude-plugin/plugin.json'))
  const { description } = readJson(join(repo, 'antigravity', id, 'plugin.json'))
  const timeout = readJson(join(src, '.codex-mcp.json')).mcpServers[id].tool_timeout_sec
  const graphView = id === suite || id === 'graph-map'
  const moduleIds = id === suite ? Object.keys(modules) : Object.hasOwn(modules, id) ? [id] : []
  const manifest = {
    name: packageName(id), version, description, license, author, homepage,
    type: 'module', main: './entry.mjs', icon: './logo.svg',
    os: ['linux'], cpu: ['x64'], engines: { dsh: '>=0.3.0-rc.4 <0.4.0' },
    dsh: { bundle: { patch: './cordis.patch.yml', platforms: ['linux'] } },
    aiInfra: { plugin: id, binary, conflicts: id === suite ? plugins.filter(p => p !== suite) : [suite] },
  }
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  let graphEntry
  copyFileSync(join(source, 'entry.mjs'), join(dir, 'entry.mjs'))
  copyFileSync(join(source, 'workspace.mjs'), join(dir, 'workspace.mjs'))
  if (graphView) {
    const web = join(dir, 'graph-ui')
    stageGraphAssets(web)
    // Cordis and Node cache plugin entries and ES modules by URL. An
    // in-place update must register new server routes before serving the UI.
    const entry = readFileSync(join(web, 'entry.mjs'), 'utf8')
    const host = readFileSync(join(web, 'host.mjs'), 'utf8')
    const dependencies = ['review-host.mjs', 'review-snapshot.mjs', 'review-analysis.mjs', 'review-context.mjs', 'review-model.mjs', 'review-planner.mjs', 'review-cache.mjs', 'review-task.mjs', 'review-task-tools.mjs', 'review-consensus.mjs', 'review-consensus-host.mjs', 'review-repair.mjs', 'review-feedback.mjs', 'review-versions.mjs', 'review-repair-host.mjs', 'review-validation.mjs', 'review-native.mjs', 'review-native-tools.mjs', 'review-github.mjs', 'agent-store.mjs', 'agent-quality.mjs', 'agent-signals.mjs', 'agent-scenarios.mjs',
      'run-scenario.mjs', 'agent-tree.mjs', 'agent-correlation.mjs', 'agent-steps.mjs', 'agent-report.mjs', 'graph-eval.mjs', 'trajectory.mjs',
      'code-index.mjs', 'request-flow-index.mjs', 'runtime-traces.mjs', 'otlp-traces.mjs',
      'telemetry-plan.mjs', 'telemetry-launch.mjs']
    const digest = createHash('sha256').update(entry).update(host)
    for (const file of dependencies) digest.update(readFileSync(join(web, file)))
    const revision = digest.digest('hex').slice(0, 12)
    for (const file of ['host.mjs', ...dependencies]) {
      const source = readFileSync(join(web, file), 'utf8')
      writeFileSync(join(web, file), source.replace(/from '(\.\/[^']+\.mjs)'/g, "from '$1?v=" + revision + "'"))
    }
    graphEntry = 'entry-' + revision + '.mjs'
    writeFileSync(join(web, graphEntry), entry.replace('./host.mjs', './host.mjs?v=' + revision))
    writeClientPackage(web, manifest.name + '-graph-ui', version, readFileSync(join(source, 'graph-ui/client.js.in'), 'utf8'), graphEntry)
  }
  writeFileSync(join(dir, 'cordis.patch.yml'), cordisPatch(id, timeout * 1000, hooks, graphEntry, moduleIds))
  if (moduleIds.length) {
    const web = join(dir, 'module-ui')
    mkdirSync(web)
    for (const file of ['entry.mjs', 'host.mjs', 'catalog.mjs', 'provider.mjs', 'mentor.mjs', 'flow-live.mjs', 'application-jobs.mjs']) {
      copyFileSync(join(source, 'module-ui', file), join(web, file))
    }
    const client = readFileSync(join(source, 'module-ui/client.js.in'), 'utf8')
      .replace('MODULE_CATALOG', JSON.stringify(visualCatalog(moduleIds)))
      .replace('/* LANGGRAPH_LAB */', () => moduleIds.includes('langgraph-builder')
        ? [`const builderTheme = ${JSON.stringify(builderTheme)}`, `const labStyle = ${JSON.stringify(labStyle)}`, lessons, explainStep, labDiagram,
          `const projectCodeStyle = ${JSON.stringify(projectCodeStyle)}`,
          `const debugStyle = ${JSON.stringify(debugStyle)}`, createFlowDebugger,
          `const stateStyle = ${JSON.stringify(stateStyle)}`, stateFieldSchema, validStateFields, createStateEditor,
          `const accessStyle = ${JSON.stringify(accessStyle)}`, validStateAccess, stateAccessEditor,
          `const changesStyle = ${JSON.stringify(changesStyle)}`, stateChanges,
          syntaxTokens, renderSource, feedbackEdges, renderFlowPreview, createFlowSync, openProjectCode, mountFlow,
          `const applicationStyle = ${JSON.stringify(applicationStyle)}`, createApplicationCamera, createApplicationFollow, createApplicationReplay,
          `const ragInspectorStyle = ${JSON.stringify(ragInspectorStyle)}`, createRagInspector,
          `const applicationRagStyle = ${JSON.stringify(applicationRagStyle)}`, createApplicationRag,
          `const architectureStyle = ${JSON.stringify(architectureStyle)}`, architectureCatalog, architectureObservations, createRuntimeArchitecture, createArchitectureExplorer, mountApplication, mountLab].join('\n')
        : '')
    writeClientPackage(web, manifest.name + '-module-ui', version, client)
  }
  if (hooks) copyFileSync(join(source, 'hooks.mjs'), join(dir, 'hooks.mjs'))
  if (id === 'langgraph-builder') {
    for (const file of ['agent.schema.json', 'support-reply.json', 'flow.schema.json', 'support.flow.json']) copyFileSync(join(src, file), join(dir, file))
  }
  copyFileSync(join(src, 'LICENSE'), join(dir, 'LICENSE'))
  writeFileSync(join(dir, 'README.md'), [
    '# ' + manifest.name,
    description,
    'Launch DeepSeek Harness from the project root on Linux x86-64. Set AI_INFRA_ROOT to the absolute project path.',
    `Call \`mcp__${id}__load_tools\` to load tools by name. This bundle provides ${skills} [skills](./skills/).`,
    id === 'langgraph-builder' ? 'Use the [sample agent](./support-reply.json) and [input schema](./agent.schema.json) to preview a project via langgraph_plan.' : '',
    graphView ? 'Open the Graph Map tab next to Chat and Trajectory in the Harness Web conversation. It follows the conversation’s selected local workspace without restarting Harness. Enable the graph if the project has no index yet.' : '',
    moduleIds.length ? 'The Harness Web conversation also includes project-scoped views for ' + moduleIds.map(id => modules[id].title).join(', ') + '.' : '',
    hooks ? 'The [Cordis hooks](./hooks.mjs) run automatically for local sessions in this project.' : '',
    'See [the bundle configuration](./cordis.patch.yml) and the installation guide in deepseek/README.md in ai-infra-plugins.',
  ].filter(Boolean).join('\n\n') + '\n')
  copyFileSync(join(src, 'assets/logo.svg'), join(dir, 'logo.svg'))
  for (const component of id === suite ? plugins : [id]) {
    const file = 'bin/' + catalog.plugins[component].binary
    copyFileSync(join(src, file), join(dir, file))
    chmodSync(join(dir, file), 0o755)
    if (component !== id) {
      copyFileSync(join(repo, 'plugins', component, 'LICENSE'), join(dir, 'LICENSE-' + component))
    }
  }
  // orch-engine couples unlocking to completion reporting. Cancelled launches
  // need the guardrails release command to unlock without recording a completion.
  if (id === 'system-orchestration') {
    const guard = join(repo, 'plugins/agent-guardrails')
    copyFileSync(join(guard, 'bin/guardrails'), join(dir, 'bin/guardrails'))
    chmodSync(join(dir, 'bin/guardrails'), 0o755)
    copyFileSync(join(guard, 'LICENSE'), join(dir, 'LICENSE-agent-guardrails'))
  }
  const count = buildSkills(repo, id, join(dir, 'skills'))
  if (count !== skills) throw new Error(`${id} expected ${skills} skills, found ${count}`)
  return version
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} exited with ${signal ?? code}`))
    })
  })
}

async function pack(id, dist) {
  const temp = mkdtempSync(join(dist, '.build-'))
  try {
    const version = stage(id, join(temp, 'package'))
    // npm expects a single package/ prefix. Keep Unix execute bits on the Rust engines.
    await run('tar', [
      '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
      '--mode=u=rwX,go=rX', '-czf', 'bundle.tgz', 'package',
    ], temp)
    // pnpm can reuse the previous file: dependency if the path hasn't changed.
    const bundle = join(temp, 'bundle.tgz')
    const digest = createHash('sha256').update(readFileSync(bundle)).digest('hex')
    const archive = join(dist, `dsh-${id}-${version}-${digest.slice(0, 12)}.tgz`)
    renameSync(bundle, archive)
    console.log(digest, archive)
    return archive
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function checkSelection(profile, ids) {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const file = join(home, 'profiles', profile, 'package.json')
  const manifest = existsSync(file) ? readJson(file) : {}
  const active = new Set([
    ...(manifest.dsh?.profile?.bundles ?? []),
    ...Object.keys(manifest.dependencies ?? {}),
    ...ids.map(packageName),
  ])
  if (active.has(packageName(suite)) && plugins.some(id => id !== suite && active.has(packageName(id)))) {
    throw new Error('Cannot combine ai-infra-mod and individual modules in one profile. Remove the other selection first.')
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'dist-dir': { type: 'string', default: join(source, 'dist') },
    plugin: { type: 'string', multiple: true },
    profile: { type: 'string', default: 'web' },
    install: { type: 'boolean' },
    uninstall: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log(`Usage: ./deepseek/build-deepseek.mjs [--plugin NAME ...] [--dist-dir DIR]
       [--install | --uninstall] [--profile NAME]

Build all ${plugins.length} .tgz files or select plugins with repeated --plugin.
Install or remove only ai-infra-mod by default, using dsh plugin (default profile web).
Plugins: ${plugins.join(', ')}`)
    return
  }
  const { install, uninstall, profile } = values
  if (install && uninstall) throw new Error('--install and --uninstall are mutually exclusive')
  if (!/^\w[\w.-]*$/.test(profile)) throw new Error('Invalid profile name')
  const ids = [...new Set(values.plugin ?? (install || uninstall ? [suite] : plugins))]
  for (const id of ids) {
    if (!plugins.includes(id)) throw new Error('Unknown plugin ' + id)
  }
  const manage = (action, packages) =>
    run('dsh', ['plugin', '--profile', profile, action, ...packages])
  if (uninstall) return manage('remove', ids.map(packageName))
  if (install) checkSelection(profile, ids)
  const dist = resolve(values['dist-dir'])
  mkdirSync(dist, { recursive: true })
  const archives = []
  for (const id of ids) archives.push(await pack(id, dist))
  if (install) await manage('add', archives)
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  if (error.code === 'ENOENT' && error.path === 'dsh') {
    console.error('Install @deepseek-ai/dsh and pnpm or follow the npx instructions in deepseek/README.md.')
  }
  process.exitCode = 1
}
