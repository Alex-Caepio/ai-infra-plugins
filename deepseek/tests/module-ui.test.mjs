import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { modules, visualCatalog } from '../module-ui/catalog.mjs'
import { callEngine, resolveAction } from '../module-ui/host.mjs'

test('all module views register ordered native conversation tabs, without duplication', () => {
  const ids = Object.keys(modules)
  const code = readFileSync(join(import.meta.dirname, '../module-ui/client.js.in'), 'utf8')
    .replace('PACKAGE_NAME', JSON.stringify('test-module-ui')).replace('MODULE_CATALOG', JSON.stringify(visualCatalog(ids)))
  let module
  runInNewContext(code, { window: { __ModuleLoader__: { load: value => { module = value } } } })
  const registered = []
  const { apply } = module.factory(() => ({ createElement() {} }))
  let dispose
  apply({ slots: {
    inject(key, callback) { assert.equal(key, 'conversation.view'); dispose = callback() },
    register(options, view) { assert.equal(typeof view, 'function'); registered.push(options); return () => registered.splice(registered.indexOf(options), 1) },
  } })
  assert.deepEqual(registered.map(entry => entry.label()), ['System Orchestration', 'Context Graph', 'Skill Foundry', 'Agent Guardrails', 'SkillCache', 'LangGraph Builder'])
  assert.deepEqual(registered.map(entry => entry.order), [30, 40, 50, 60, 70, 80])
  dispose()
  assert.equal(registered.length, 0)
})

test('module actions validate the workspace, scope paths and reject unsupported operations', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'dsh module views '))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  mkdirSync(join(root, 'skills'), { recursive: true })
  const outside = join(temp, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(root, 'escape'))
  const request = { cwd: root, inputs: { path: 'skills' } }
  const valid = await resolveAction('skill-foundry', 'validate', root, request)
  assert.equal(valid.action.tool, 'skill_validate')
  assert.equal(valid.args.path, join(root, 'skills'))
  await assert.rejects(resolveAction('skill-foundry', 'validate', root, { ...request, inputs: { path: '../outside' } }), /inside the configured project/)
  await assert.rejects(resolveAction('skill-foundry', 'validate', root, { ...request, inputs: { path: 'escape' } }), /inside the configured project/)
  await assert.rejects(resolveAction('skillcache', 'status', root, { cwd: outside }), /inside the configured project/)
  await assert.rejects(resolveAction('agent-guardrails', 'guardrails_init_policy', root, request), /Unknown action/)
  await assert.rejects(resolveAction('context-graph', 'graph', root, { cwd: root, inputs: { depth: '100' } }), /Invalid Depth/)
  const builder = 'langgraph-builder'
  const inputs = { name: 'my-agent', goal: 'Answer questions', template: 'tool-loop', max_rounds: '4', project: outside }
  const plan = await resolveAction(builder, 'plan', root, { cwd: root, inputs })
  assert.equal(plan.action.tool, 'langgraph_plan')
  assert.deepEqual(plan.args, { project: root, spec: {
    name: 'my-agent', goal: 'Answer questions', template: 'tool-loop', model: 'fake',
    spec_version: 1, max_rounds: 4, max_attempts: 3, timeout_seconds: 30,
  } })
  for (const model of ['openai', 'deepseek']) {
    const provider = await resolveAction(builder, 'plan', root, {
      cwd: root, inputs: { ...inputs, model, api_key: 'private-test-input' },
    })
    assert.equal(provider.args.spec.model, model)
    assert.ok(!JSON.stringify(provider.args).includes('private-test-input'))
    await assert.rejects(resolveAction(builder, 'save-' + model, root, request), /Unknown action/)
    await assert.rejects(resolveAction(builder, 'remove-' + model, root, request), /Unknown action/)
  }
  const check = await resolveAction(builder, 'check', root, { cwd: root, inputs })
  assert.equal(check.action.tool, 'langgraph_check')
  assert.deepEqual(check.args, { project: root, name: 'my-agent' })
  await assert.rejects(resolveAction(builder, 'create', root, { cwd: root, inputs }), /Unknown action/)
})

test('each module returns data from its own Rust engine in an isolated project', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh engine views '))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'project')
  const home = join(directory, 'home')
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(join(root, 'skills/demo'), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(root, 'skills/demo/SKILL.md'), '---\nname: demo\ndescription: A test skill.\n---\n\nDemo.\n')
  const cases = [
    ['system-orchestration', 'sessions', data => Array.isArray(data.sessions)],
    ['context-graph', 'memory', data => Number.isInteger(data.documents)],
    ['skill-foundry', 'validate', data => data.valid === true && data.count === 1],
    ['agent-guardrails', 'policy', data => Number.isInteger(data.effective_rule_count)],
    ['skillcache', 'status', data => typeof data.sandbox_available === 'boolean'],
    ['langgraph-builder', 'plan', data => data.plan_id && data.files.length > 0],
  ]
  for (const [id, action, check] of cases) {
    const operation = await resolveAction(id, action, root, { cwd: root, inputs: {} })
    const binary = resolve(import.meta.dirname, '../../plugins', id, 'bin', operation.binary)
    const data = await callEngine(binary, root, operation.action.tool, operation.args, undefined, { PATH: process.env.PATH, HOME: home, TMPDIR: directory })
    assert.ok(check(data), id)
  }
})
