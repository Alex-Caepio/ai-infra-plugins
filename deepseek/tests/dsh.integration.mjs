import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import catalog from '../marketplace.json' with { type: 'json' }

const run = promisify(execFile)
const builder = join(import.meta.dirname, '..', 'build-deepseek.mjs')
const modules = Object.keys(catalog.plugins).filter(id => id !== catalog.default)

// Discover names independently of Harness, then require every one of them
// to appear on the agent's tool list after a real on-demand load.
async function discover(binary, options) {
  const request = [
    { id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list', params: {} },
  ]
  const server = run(binary, ['mcp'], options)
  server.child.stdin.end(request.map(msg => JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n').join(''))
  const { stdout } = await server
  const responses = stdout.trim().split('\n').map(line => JSON.parse(line))
  return responses.find(msg => msg.id === 2).result.tools.map(tool => tool.name)
}

for (const unified of [true, false]) {
  const ids = unified ? [catalog.default] : modules
  test('DSH install, run, remove ' + ids.join(', '), async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const cwd = join(dir, 'test project')
    const env = {
      PATH: process.env.PATH, HOME: dir, DSH_HOME: join(dir, 'profile data'), TMPDIR: dir,
      DSH_TELEMETRY_DISABLED: '1', npm_config_offline: 'true', AI_INFRA_ROOT: cwd,
    }
    const options = { cwd, env, timeout: 90000, maxBuffer: 8 * 1024 * 1024 }
    const profile = join(env.DSH_HOME, 'profiles', 'headless')
    const build = (...args) => run(process.execPath, [
      builder, '--dist-dir', join(dir, 'dist'), '--profile', 'headless', ...args,
    ], options)
    const packages = unified ? [] : ids.flatMap(id => ['--plugin', id])
    mkdirSync(join(cwd, '.agent-guardrails'), { recursive: true })
    writeFileSync(join(cwd, '.agent-guardrails/policy.json'), JSON.stringify({
      naming_rules: { blocked_globs: ['blocked.txt'] },
      subagent_gate: { allowed_agents: ['reviewer'] },
    }))
    await run('dsh', ['headless', '--dump-config'], options)
    const userPatch = join(profile, 'cordis.patch.yml')
    const original = '# User preference\n- id: session-title-llm\n  disabled: true\n'
    writeFileSync(userPatch, original)
    await build('--install', ...packages)
    await assert.rejects(build('--install', '--plugin', unified ? 'graph-map' : catalog.default), /Cannot combine/)

    const calls = [['skill', { name: unified ? 'mod-status' : 'graph-map' }]]
    const expected = []
    for (const id of ids) {
      const metadata = catalog.plugins[id]
      const path = join(profile, 'node_modules', '@alex-caepio', 'dsh-' + id)
      const names = await discover(join(path, 'bin', metadata.binary), options)
      assert.equal(new Set(names).size, metadata.tools)
      calls.push(['mcp__' + id + '__load_tools', { tools: names }])
      expected.push(...names.map(name => 'mcp__' + id + '__' + name))
    }
    const server = unified ? catalog.default : 'langgraph-builder'
    const spec = {
      spec_version: 1, name: 'dsh-demo', template: 'tool-loop', goal: 'Answer from the local handbook',
      model: 'fake', max_rounds: 3, max_attempts: 2, timeout_seconds: 30,
    }
    calls.push([`mcp__${server}__langgraph_plan`, { project: cwd, spec }])
    calls.push([unified ? 'mcp__ai-infra-mod__mod_status' : 'mcp__graph-map__graph_status', {}])
    calls.push(['subagent', { description: 'Check roster enforcement', prompt: 'Return OK' }])
    calls.push(['bash', { command: 'git clean --dry-run --force', description: 'Dry run' }])
    calls.push(['write', { file_path: 'blocked.txt', content: 'blocked by test policy' }])

    async function turn(requests, root) {
      const patch = join(dir, 'fixture.yml')
      writeFileSync(patch, JSON.stringify([{ insert: [{
        id: 'scripted', name: join(import.meta.dirname, 'scripted-model.mjs'), config: { calls: requests },
      }] }]))
      const { stdout } = await run('dsh', ['headless', '--patch', patch, '--json', 'Offline test'],
        { ...options, env: { ...env, AI_INFRA_ROOT: root } })
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      const results = events.filter(e => e.type === 'tool_result')
      assert.equal(results.length, requests.length, stdout)
      assert.equal(events.at(-1).type, 'final')
      return { results, report: JSON.parse(events.at(-1).text) }
    }
    const { results, report } = await turn(calls, cwd)
    assert.equal(report.contextSeen, true)
    assert.equal(report.skills.length, unified ? 20 : 53)
    assert.ok(report.skills.includes('build-langgraph-agent'))
    for (const operation of ['plan', 'create', 'check', 'project_plan', 'project_create', 'project_inspect']) {
      assert.ok(report.tools.includes(`mcp__${server}__langgraph_${operation}`))
    }
    for (const name of expected) assert.ok(report.tools.includes(name), name)
    for (const result of results.slice(0, -3)) assert.equal(result.status, 'completed', result.result)
    const plan = JSON.parse(results.at(-5).result)
    assert.ok(plan.plan_id)
    assert.ok(!existsSync(join(cwd, 'agents', spec.name)))
    const status = JSON.parse(results.at(-4).result)
    if (unified) {
      assert.equal(status.total_tools, catalog.plugins[catalog.default].tools)
      assert.equal(status.active_root, cwd)
      assert.equal(status.restricted_mode, true)
      assert.equal(status.subsystems.filter(sub => sub.available).length, 7)
    } else assert.equal(status.tool.available, true)
    assert.match(results.at(-3).result, /general-purpose.*not listed/)
    assert.match(results.at(-2).result, /blocked by agent-guardrails/)
    assert.match(results.at(-1).result, /blocked_globs/)
    assert.ok(!existsSync(join(cwd, 'blocked.txt')))
    // Load the tools in a fresh session to prove the plan survives a restart.
    const created = await turn([
      [`mcp__${server}__load_tools`, { tools: ['langgraph_create', 'langgraph_check'] }],
      [`mcp__${server}__langgraph_create`, { project: cwd, spec, plan_id: plan.plan_id }],
      [`mcp__${server}__langgraph_check`, { project: cwd, name: spec.name }],
    ], cwd)
    for (const result of created.results) assert.equal(result.status, 'completed', result.result)
    assert.equal(JSON.parse(created.results[1].result).outcome, 'created')
    assert.ok(existsSync(join(cwd, 'agents', spec.name, 'agent', 'tools.py')))
    const checked = JSON.parse(created.results[2].result)
    assert.deepEqual(checked.issues, [])
    assert.deepEqual(checked.changed_files, [])
    const elsewhere = join(dir, 'another project')
    mkdirSync(elsewhere)
    const other = await turn([calls[1]], elsewhere)
    assert.match(other.results[0].result, /another workspace/)
    assert.equal(other.report.contextSeen, false)
    await build('--uninstall', ...packages)
    const manifest = JSON.parse(readFileSync(join(profile, 'package.json')))
    assert.ok(!manifest.dsh.profile.bundles.some(name => name.startsWith('@alex-caepio/dsh-')))
    assert.equal(readFileSync(userPatch, 'utf8'), original)
  })
}
