import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { homedir } from 'node:os'
import manifest from './package.json' with { type: 'json' }
import { inProject } from './workspace.mjs'

export const name = manifest.name
export const inject = ['workingDirectory']

// Cordis resolves relative plugin modules beside the bundle patch. YAML's
// baseUrl instead names the profile, which can move independently of the bundle.
export function apply(ctx, config = {}) {
  const { plugin, binary, conflicts } = manifest.aiInfra
  for (const other of conflicts) {
    if (ctx.get('aiInfra_' + other)) throw new Error(`Cannot combine ${plugin} with ${other}`)
  }
  const requested = config.root ?? process.env.AI_INFRA_ROOT ?? process.cwd()
  if (!isAbsolute(requested)) throw new Error('AI_INFRA_ROOT must be an absolute project path')
  const root = realpathSync(requested)
  const dir = import.meta.dirname
  if (!statSync(root).isDirectory() || root === sep || root === homedir() ||
      root === dir || root.startsWith(dir + sep)) {
    throw new Error('Set AI_INFRA_ROOT to a project directory outside the installed bundle')
  }
  const command = join(dir, 'bin', binary)
  accessSync(command, constants.X_OK)
  ctx.on('tools/pre-execute', (exec, next) => {
    if (!exec.name.startsWith('mcp__' + plugin + '__') || inProject(ctx, root, exec)) return next()
    return { kind: 'deny', reason: `${plugin} is bound to another workspace. Start DSH in the intended project.` }
  }, { prepend: true })
  ctx.provide('aiInfra_' + plugin, { root, command, skills: join(dir, 'skills') })
}
