import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

const run = promisify(execFile)
const builder = join(import.meta.dirname, '..', 'build-deepseek.mjs')

test('a portable bundle can run from a directory containing spaces', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh package '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const build = () => run(process.execPath, [builder, '--dist-dir', dir, '--plugin', 'graph-map'])
  const first = await build()
  assert.match(first.stdout, /^[\da-f]{64} /)
  assert.deepEqual(await build(), first, 'archive digest changed')
  const [archive] = readdirSync(dir).filter(name => name.endsWith('.tgz'))
  await run('tar', ['-xzf', archive], { cwd: dir })
  const folder = join(dir, 'package')
  const pkg = JSON.parse(readFileSync(join(folder, 'package.json')))
  assert.equal(pkg.name, '@alex-caepio/dsh-graph-map')
  const patch = readFileSync(join(folder, pkg.dsh.bundle.patch), 'utf8')
  assert.match(patch, /@deepseek-ai\/dsh-mcp-client/)
  assert.match(patch, /@deepseek-ai\/dsh-skill-filesystem/)
  assert.doesNotMatch(patch, /hooks\.mjs/)
  assert.equal(existsSync(join(folder, 'hooks.mjs')), false)
  assert.equal(readdirSync(join(folder, 'skills')).length, 7)
  const clientPkg = JSON.parse(readFileSync(join(folder, 'graph-ui/package.json')))
  const graphEntry = join(folder, 'graph-ui', clientPkg.main)
  assert.ok(patch.includes('./graph-ui/' + clientPkg.main.slice(2)))
  assert.equal(typeof (await import(pathToFileURL(graphEntry))).apply, 'function')
  assert.equal(clientPkg.dsh.client.platform, 'web')
  assert.equal(clientPkg.exports['./client'], './client.js')
  assert.match(readFileSync(join(folder, 'graph-ui/client.js'), 'utf8'), /conversation\.view/)
  assert.ok(existsSync(join(folder, 'graph-ui/assets/graph_map_ui_bg.wasm')))
  assert.ok(existsSync(join(folder, 'graph-ui/live-graph.js')))
  assert.ok(existsSync(join(folder, 'graph-ui/task-history.js')))
  assert.ok(existsSync(join(folder, 'graph-ui/task-replay.js')))
  for (const file of ['review-mode.js', 'review-mode.css', 'review-host.mjs', 'review-snapshot.mjs', 'review-analysis.mjs', 'review-context.mjs', 'review-model.mjs', 'review-github.mjs', 'code-view.js', 'code-view.css', 'code-links.js', 'code-inspector.js', 'code-inspector.css', 'code-index.mjs', 'inline-code.js', 'inline-network.js', 'inline-code.css',
    'agent-steps.mjs', 'agent-report.mjs', 'graph-eval.mjs', 'agent-trace.js', 'agent-trace.css',
    'agent-store.mjs', 'agent-quality.mjs', 'agent-signals.mjs', 'agent-scenarios.mjs', 'run-scenario.mjs',
    'agent-tree.mjs', 'agent-tree.js', 'agent-tree.css', 'agent-evaluations.js', 'agent-correlation.mjs', 'telemetry-test.cjs',
    'request-flow-index.mjs', 'request-flow.js', 'request-flow.css', 'runtime-traces.mjs', 'otlp-traces.mjs', 'runtime-trace-view.js',
    'telemetry-plan.mjs', 'telemetry-launch.mjs', 'telemetry-node.cjs', 'telemetry-python.py', 'telemetry-php.php',
    'telemetry-php-router.php', 'telemetry-browser.js', 'telemetry-nuxt.mjs']) {
    accessSync(join(folder, 'graph-ui', file), constants.R_OK)
  }
  accessSync(join(folder, 'bin/graph-map'), constants.X_OK)

  const { apply } = await import(pathToFileURL(join(folder, pkg.main)))
  const services = new Map()
  const ctx = { get: key => services.get(key), provide: (k, v) => services.set(k, v), on() {}, inject() {} }
  assert.throws(() => apply(ctx, { root: folder }), /outside the installed bundle/)
  apply(ctx, { root: dir })
  assert.deepEqual(services.get('aiInfra_graph-map'), {
    root: dir, command: join(folder, 'bin/graph-map'), skills: join(folder, 'skills'),
  })
  services.set('aiInfra_ai-infra-mod', {})
  assert.throws(() => apply(ctx, { root: dir }), /Cannot combine/)
})

test('invalid selections fail before invoking DSH or writing packages', async () => {
  for (const args of [
    ['--plugin', '../x'],
    ['--install', '--plugin', 'ai-infra-mod', '--plugin', 'graph-map'],
    ['--install', '--uninstall'],
    ['--install', '--profile', '../x'],
  ]) {
    await assert.rejects(run(process.execPath, [builder, ...args], { env: { PATH: '' } }),
      /Unknown plugin|cannot combine|mutually exclusive|Invalid profile/i)
  }
})
