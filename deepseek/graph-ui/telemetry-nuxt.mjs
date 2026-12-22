import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// The CLI's programmatic overrides accept the separate auto-layer list. Unlike
// the --extends CLI flag, this preserves the project's declared extends chain.
const requireProject = createRequire(join(process.cwd(), 'package.json'))
const { runCommand } = await import(pathToFileURL(requireProject.resolve('@nuxt/cli')))
await runCommand('dev', process.argv.slice(2), {
  overrides: { _extends: [process.env.GRAPH_MAP_NUXT_LAYER] },
})
