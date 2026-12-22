import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

// Model the Cordis waterfalls, with the real stdio hook executables of the chosen bundle.
async function fixture(t, plugin) {
  const stage = mkdtempSync(join(tmpdir(), 'dsh hooks-'))
  const root = join(stage, 'working project')
  mkdirSync(root)
  mkdirSync(join(root, '.agent-guardrails'))
  const tmp = process.env.TMPDIR
  process.env.TMPDIR = stage
  t.after(() => {
    if (tmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = tmp
    rmSync(stage, { recursive: true, force: true })
  })
  const src = resolve(import.meta.dirname, '..')
  copyFileSync(join(src, 'hooks.mjs'), join(stage, 'hooks.mjs'))
  copyFileSync(join(src, 'workspace.mjs'), join(stage, 'workspace.mjs'))
  mkdirSync(join(stage, 'bin'))
  const bin = resolve(src, '../plugins', plugin, 'bin')
  for (const exe of readdirSync(bin)) symlinkSync(join(bin, exe), join(stage, 'bin', exe))
  if (plugin === 'system-orchestration') {
    symlinkSync(resolve(src, '../plugins/agent-guardrails/bin/guardrails'), join(stage, 'bin/guardrails'))
  }
  const { apply } = await import(pathToFileURL(join(stage, 'hooks.mjs')))
  const on = {}
  const context = [], facts = []
  const warnings = []
  const ctx = {
    on(name, fn) { on[name] = fn },
    provide() {},
    get(key) { if (key === 'aiInfraGraphMap') return { recordSignal(data) { facts.push(data) } } },
    effect(setup) { t.after(setup()) },
    workingDirectory: {
      get: session => session.cwd,
      host: session => session.host,
    },
    logger: { warn: str => warnings.push(str) },
  }
  const agent = {
    id: 'test-1', session: { header: { id: 'test-1' }, cwd: root, seq: 0, readEvents: async () => [] },
    inject: message => context.push(message),
    steer: message => context.push(message),
  }
  apply(ctx, { plugin, root })
  const call = (name, args) => ({
    agent, name, arguments: args, callId: 'call', token: Symbol(), signal: new AbortController().signal,
  })
  const pre = (name, args, next = async () => ({ kind: 'allow' })) =>
    on['tools/pre-execute'](call(name, args), next)
  return { root, agent, context, on, pre, call, warnings, facts }
}

for (const plugin of ['agent-guardrails', 'ai-infra-mod']) {
  test(`${plugin} enforces command and file policies inside the selected local project`, async t => {
    const { pre, agent, root, facts } = await fixture(t, plugin)
    const command = 'git clean --dry-run --force'
    const denied = await pre('bash', { command })
    assert.equal(denied.kind, 'deny')
    assert.equal(denied.info.code, 'HOOK_DENIED')
    assert.deepEqual(facts[0], { root, sessionId:'test-1', callId:'call', signal:{
      module:'agent-guardrails', sourceVersion:'hooks-v1', ruleId:'bash-guard', status:'deny' } })
    assert.equal((await pre('bash', { command: 'git status' })).kind, 'allow')
    const ask = { kind: 'ask', reason: 'host policy' }
    assert.equal(await pre('bash', { command: 'pwd' }, async () => ask), ask)
    writeFileSync(join(root, '.agent-guardrails/policy.json'), JSON.stringify({
      naming_rules: { blocked_globs: ['blocked.txt', 'src/nested.txt'] },
    }))
    assert.equal((await pre('write', { file_path: 'blocked.txt' })).kind, 'deny')
    assert.equal((await pre('str_replace_editor', { command: 'view', path: 'blocked.txt' })).kind, 'allow')
    const input = '*** Begin Patch\n*** Add File: blocked.txt\n+hello\n*** End Patch'
    assert.equal((await pre('apply_patch', { input })).kind, 'deny')
    agent.session.cwd = join(root, 'src')
    mkdirSync(agent.session.cwd)
    assert.equal((await pre('write', { file_path: 'nested.txt' })).kind, 'deny')
    assert.equal((await pre('apply_patch', { input: input.replace('blocked', 'nested') })).kind, 'deny')
    assert.equal((await pre('write', { file_path: 'blocked.txt' })).kind, 'allow')
    agent.session.host = { id: 'remote', cwd: root }
    assert.equal((await pre('bash', { command })).kind, 'allow')
    agent.session.host = undefined
    agent.session.cwd = root + '-other'
    mkdirSync(agent.session.cwd)
    assert.equal((await pre('bash', { command })).kind, 'allow')
  })

  test(`${plugin} forwards edit warnings and turns repeated failures into feedback`, async t => {
    const { call, on, root } = await fixture(t, plugin)
    writeFileSync(join(root, '.agent-guardrails/policy.json'), JSON.stringify({
      loop_thresholds: { edit_warn: 1, edit_block: 2 },
    }))
    const edit = () => on['tools/post-execute'](call('edit', { file_path: 'file.txt' }),
      { isError: false }, async () => ({ kind: 'accept', additionalContexts: ['downstream'] }))
    const first = await edit()
    assert.equal(first.kind, 'accept')
    assert.match(first.additionalContexts[0].content[0].text, /WARNING/)
    assert.equal(first.additionalContexts[1], 'downstream')
    const second = await edit()
    assert.equal(second.kind, 'block')
    assert.match(second.feedback[0].text, /BLOCKED/)
  })
}

for (const plugin of ['context-graph', 'ai-infra-mod']) {
  test(`${plugin} injects context and preserves downstream prompt policy`, async t => {
    const { on, agent, context, warnings } = await fixture(t, plugin)
    await on['agent/created']({ agent, source: 'startup' })
    assert.match(context[0].content[0].text, /Context Graph ready/)
    const messages = [{ content: [{ type: 'text', text: 'test' }], source: { kind: 'user' } }]
    const reject = { kind: 'reject' }
    assert.equal(await on['agent/pre-step']({ agent, messages }, async () => reject), reject)
    const entered = await on['agent/pre-step']({ agent, messages }, async () => ({ kind: 'enter', messages }))
    assert.equal(entered.messages[0], messages[0])
    await on['agent/turn-stopping']({ agent, turn: 1 })
    assert.deepEqual(warnings, [])
  })
}

for (const plugin of ['agent-guardrails', 'system-orchestration', 'ai-infra-mod']) {
  test(`${plugin} holds the writer lock through asynchronous subagent completion`, async t => {
    const { on, root, call, agent } = await fixture(t, plugin)
    mkdirSync(join(root, '.claude/agents'), { recursive: true })
    writeFileSync(join(root, '.claude/agents/general-purpose.md'), '---\nname: general-purpose\nwrites: true\n---\n')
    const info = { id: 'child', runId: 'run', parentSessionId: agent.session.header.id }
    const start = name => on['tools/execute'](call(name, {}), async () => {
      on['subagent/start'](info)
      return { isError: false, value: { kind: 'activation', name: 'child' } }
    })
    await assert.rejects(on['tools/execute'](call('subagent', {}),
      async () => { throw new Error('not started') }), /not started/)
    assert.equal((await start('subagent')).isError, false)
    assert.equal((await start('subagent_fork')).isError, true)
    await on['subagent/end']({ ...info, stopReason: 'completed' })
    assert.equal((await start('subagent_fork')).isError, false)
    await on['subagent/end']({ ...info, stopReason: 'completed' })
  })
}
