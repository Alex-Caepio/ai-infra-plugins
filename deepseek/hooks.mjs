// Cordis entry. Keep the existing engines' Claude wire format internal to this adapter.
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { inProject } from './workspace.mjs'

export const name = 'ai-infra-hooks'
export const inject = ['workingDirectory']

const contextRoles = {
  'session-start': ['local-context', 'context-continuity'],
  'user-prompt': ['working-memory-read', 'context-continuity'],
  stop: ['working-memory-write', 'context-continuity'],
}
const guardRoles = {
  'pre-bash': 'bash-guard',
  'pre-write-edit': 'naming-check',
  'post-write-edit': 'edit-loop',
  'pre-subagent': 'subagent-gate',
  'subagent-stop': 'subagent-release',
}

function commands(plugin, role) {
  // Both engines share the writer lock. Acquire and release it only once.
  // Aborted launches must not report a completion to the dispatch channel.
  if (role === 'unlock') return [['guardrails', 'hook', 'claude', 'subagent-release']]
  if (role === 'subagent-stop' && plugin !== 'agent-guardrails') {
    return [['orch-engine', 'hook', 'subagent-dispatch', '--host', 'claude']]
  }
  if (plugin === 'ai-infra-mod' && role !== 'pre-subagent') {
    return [['ai-infra-mod', 'hook', 'claude', role]]
  }
  if (plugin === 'context-graph') {
    return contextRoles[role].map(task => ['context-graph-engine', 'hook', 'claude', task, '--root', '.'])
  }
  if (plugin === 'system-orchestration') {
    const operation = role === 'pre-subagent' ? 'subagent-gate' : 'subagent-dispatch'
    return [['orch-engine', 'hook', operation, '--host', 'claude']]
  }
  return [['guardrails', 'hook', 'claude', guardRoles[role]]]
}

function invoke([binary, ...args], root, payload, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(join(import.meta.dirname, 'bin', binary), args, {
      cwd: root,
      timeout: 12_000,
      signal,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        SUBAGENT_WRITE_LOCK_DIR: process.env.SUBAGENT_WRITE_LOCK_DIR,
        SUBAGENT_WRITE_LOCK_TTL_MINUTES: process.env.SUBAGENT_WRITE_LOCK_TTL_MINUTES,
        CONTEXT_TASK_ID: process.env.CONTEXT_TASK_ID,
        ORCH_TASK_ID: process.env.ORCH_TASK_ID,
        AI_INFRA_ROOT: root,
        AI_INFRA_RESTRICT_ROOT: '1',
      },
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim() || error.message))
      const output = stdout.trim()
      if (!output.startsWith('{')) return resolve(output)
      try {
        const response = JSON.parse(output)
        resolve(response.hookSpecificOutput?.additionalContext ?? '')
      } catch {
        // Context Graph also emits unstructured working-memory text.
        resolve(output)
      }
    })
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify({ cwd: root, ...payload }))
  })
}

function text(blocks = []) {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('')
}

function message(content) {
  return {
    id: randomUUID(), role: 'user', source: { kind: name },
    content: [{ type: 'text', text: content }],
  }
}

function toolPayload(ctx, exec, event) {
  const args = exec.arguments ?? {}
  const cwd = ctx.workingDirectory.get(exec.agent.session)
  const payload = {
    session_id: exec.agent.session.header.id, hook_event_name: event,
    tool_use_id: exec.callId, tool_name: exec.name, tool_input: args,
  }
  switch (exec.name) {
    case 'subagent':
    case 'subagent_fork':
      payload.tool_name = 'Agent'
      payload.tool_input = { subagent_type: args.agent_preset ?? 'general-purpose' }
      break
    // Rust evaluates policy globs at the project root. DSH resolves file
    // arguments from the (possibly nested) session directory.
    case 'write':
    case 'edit':
    case 'str_replace_editor':
      payload.tool_name = exec.name === 'write' ? 'write' : 'edit'
      payload.tool_input = { file_path: resolve(cwd, args.file_path ?? args.path) }
      break
    case 'apply_patch':
      payload.tool_input = {
        input: args.input.replace(/^(\*\*\* (?:Add File|Update File|Delete File|Move to): )(.+)$/gm,
          (_, operation, path) => operation + resolve(cwd, path)),
      }
      break
  }
  return payload
}

function isGuarded(exec) {
  return ['bash', 'write', 'edit', 'apply_patch'].includes(exec.name)
    || (exec.name === 'str_replace_editor' && exec.arguments?.command !== 'view')
}

function isDelegation(exec) {
  return exec.name === 'subagent' || exec.name === 'subagent_fork'
}

export function apply(ctx, { plugin, root: configuredRoot }) {
  if (!isAbsolute(configuredRoot)) throw new Error('Hooks require an absolute project root')
  const root = realpathSync(configuredRoot)
  const unified = plugin === 'ai-infra-mod'
  const guard = unified || plugin === 'agent-guardrails'
  const orch = unified || plugin === 'system-orchestration'

  const local = event => inProject(ctx, root, event)

  async function run(role, payload, signal) {
    const output = []
    for (const command of commands(plugin, role)) {
      const result = await invoke(command, root, payload, signal)
      if (result) output.push(result)
    }
    return output.join('\n\n')
  }
  const warn = error => ctx.logger.warn(`${plugin} hook failed: ${error.message}`)

  if (unified || plugin === 'context-graph') {
    ctx.on('agent/created', async ({ agent, source, signal }) => {
      if (!local({ agent })) return
      const context = await run('session-start', {
        hook_event_name: 'SessionStart', session_id: agent.session.header.id, source,
      }, signal).catch(warn)
      if (context) agent.inject(message(context))
    })

    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || !decision.messages.length || !local({ agent })) return decision
      const prompt = text(decision.messages.filter(m => m.source?.kind !== name).flatMap(m => m.content))
      if (!prompt) return decision
      const context = await run('user-prompt', {
        hook_event_name: 'UserPromptSubmit', session_id: agent.session.header.id, prompt,
      }, signal).catch(warn)
      return context ? { ...decision, messages: [...decision.messages, message(context)] } : decision
    })

    const lastSteered = new WeakMap()
    ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
      if (!local({ agent })) return
      const session = agent.session
      const latest = await session.readEvents(Math.max(0, session.seq - 32))
      const answer = latest.findLast(e => e.type === 'assistant/message' && e.data.turn === turn)
      const active = lastSteered.get(agent) === turn
      const context = await run('stop', {
        hook_event_name: 'Stop', session_id: session.header.id, stop_hook_active: active,
        last_assistant_message: text(answer?.data.message.content),
      }, signal).catch(warn)
      if (context && !active) {
        lastSteered.set(agent, turn)
        agent.steer(message(context))
      }
    })
  }

  // Observability must never influence a policy decision. The host checks
  // that this call is live in the same project and binds the exact turn.
  function signalGuard(exec, ruleId, status) {
    try {
      ctx.get?.('aiInfraGraphMap')?.recordSignal?.({ root, sessionId: exec.agent.id, callId: exec.callId,
        signal: { module: 'agent-guardrails', sourceVersion: 'hooks-v1', ruleId, status } })
    } catch { /* Graph Map is optional. */ }
  }
  const warnings = new WeakMap()
  if (guard) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (!isGuarded(exec) || !local(exec)) return next()
      const role = exec.name === 'bash' ? 'pre-bash' : 'pre-write-edit'
      try {
        const context = await run(role, toolPayload(ctx, exec, 'PreToolUse'), exec.signal)
        signalGuard(exec, guardRoles[role], context ? 'warn' : 'allow')
        if (context) warnings.set(exec.token, context)
      } catch (error) {
        if (exec.signal.aborted) return { kind: 'cancel' }
        signalGuard(exec, guardRoles[role], 'deny')
        return { kind: 'deny', reason: error.message, info: { name: 'HookError', code: 'HOOK_DENIED' } }
      }
      return next()
    }, { prepend: true })
  }

  if (!guard && !orch) return

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const delegated = orch && isDelegation(exec)
    if (!(delegated || (guard && isGuarded(exec))) || !local(exec)) return next()
    const payload = toolPayload(ctx, exec, 'PostToolUse')
    if (result.isError) payload.error = result.error.message
    if (exec.name === 'bash') {
      payload.exit_code = result.value?.exitCode
      payload.stderr = result.value?.stderr?.text
    }
    let output
    try {
      output = await run(delegated ? 'post-subagent' : 'post-write-edit', payload, exec.signal)
    } catch (error) {
      if (exec.signal.aborted) return next()
      if (!delegated) signalGuard(exec, 'edit-loop', 'block')
      return {
        kind: 'block', feedback: [{ type: 'text', text: error.message }],
        info: { name: 'HookError', code: 'HOOK_BLOCKED' },
      }
    }
    const decision = await next()
    const notes = [warnings.get(exec.token), output].filter(Boolean).map(message)
    return notes.length ? { ...decision, additionalContexts: [...notes, ...(decision.additionalContexts ?? [])] } : decision
  })

  // DSH returns an activation immediately. Acquire after approval, bind the
  // lease to the exact run at publication, and release only when it settles.
  const launching = new AsyncLocalStorage()
  const active = new Map()
  const finishing = new Set()
  const release = (payload, info) => run(info ? 'subagent-stop' : 'unlock', {
    ...payload, hook_event_name: 'SubagentStop', agent_id: info?.id,
    status: info?.stopReason, last_assistant_message: text(info?.lastAssistantMessage),
  }).catch(warn)

  // With both independent modules enabled, Orchestration owns the lifecycle
  // and delegates admission to the project's Guardrails policy.
  const admit = (payload, signal) => run('pre-subagent', payload, signal)
  if (plugin === 'agent-guardrails') ctx.provide('aiInfraGuardHooks', { root, admit })
  if (plugin === 'system-orchestration') ctx.provide('aiInfraOrchHooks', { root })
  ctx.on('tools/execute', async (exec, next) => {
    if (!isDelegation(exec) || !local(exec)) return next()
    if (!orch && ctx.get('aiInfraOrchHooks')?.root === root) return next()
    const payload = toolPayload(ctx, exec, 'PreToolUse')
    const policy = ctx.get('aiInfraGuardHooks')
    try {
      await (policy?.root === root ? policy.admit : admit)(payload, exec.signal)
      if (guard || policy?.root === root) signalGuard(exec, 'subagent-gate', 'allow')
    } catch (error) {
      if (guard || policy?.root === root) signalGuard(exec, 'subagent-gate', 'deny')
      return {
        isError: true, content: [{ type: 'text', text: error.message }],
        error: { message: error.message, info: { name: 'HookError', code: 'HOOK_DENIED' } },
      }
    }
    const launch = { payload, started: false }
    try {
      return await launching.run(launch, next)
    } finally {
      if (!launch.started) await release(payload)
    }
  })
  ctx.on('subagent/start', info => {
    const launch = launching.getStore()
    if (!launch || launch.started || launch.payload.session_id !== info.parentSessionId) return
    launch.started = true
    active.set(info.runId, launch.payload)
  })
  ctx.on('subagent/end', info => {
    const payload = active.get(info.runId)
    if (!payload) return
    active.delete(info.runId)
    const done = release(payload, info)
    finishing.add(done)
    return done.finally(() => finishing.delete(done))
  })
  ctx.effect(() => async () => {
    launching.disable()
    await Promise.all([...finishing, ...Array.from(active.values(), payload => release(payload))])
    active.clear()
  })
}
