import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'

// A stdio server belongs to the Host. A session can change workspaces or
// switch to a remote host without restarting that server.
export function inProject(ctx, root, { agent, host }) {
  if (!agent || host || ctx.workingDirectory.host(agent.session)) return false
  const cwd = ctx.workingDirectory.get(agent.session)
  if (!cwd || !isAbsolute(cwd)) return false
  try {
    const path = relative(root, realpathSync(cwd))
    return path !== '..' && !path.startsWith('../')
  } catch {
    return false
  }
}
