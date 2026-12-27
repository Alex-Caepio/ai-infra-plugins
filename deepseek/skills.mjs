import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The Antigravity tree already combines the skills and commands with unique
// names (including both Omnigraph variants). Keep one source for the workflows.
const exampleTool = {
  'ai-infra-mod': 'mod_status',
  'agent-guardrails': 'guardrails_inspect_policy',
  'context-graph': 'memory_status',
  'graph-map': 'graph_status',
  'langgraph-builder': 'langgraph_plan',
  'skill-foundry': 'skill_validate',
  skillcache: 'skillcache_status',
  'system-orchestration': 'system_catalog',
}

function harnessInstructions(plugin, body) {
  const prefix = `mcp__${plugin}__`
  const example = exampleTool[plugin]
  const notes = [
    `In DeepSeek Harness, prefix MCP calls with \`${prefix}\`.`,
    `Load only the tools you need via \`${prefix}load_tools\`, using raw names such as \`{"tools":["${example}"]}\` for \`${prefix}${example}\`.`,
    'Use the target repository’s absolute path for workspace arguments. Keep file paths repository-relative where the tool schema requires it. Stop if the configured root differs from the intended project.',
  ]
  if (body.includes('../../bin/')) {
    notes.push('Resolve CLI executables relative to this skill’s base directory. Run by absolute path from the target repository. Respect the same project and permission limits as MCP.')
  }
  if (/\b(?:orch_(?:session_start|clash_debate|fleet_review)|system_execute)\b/.test(body)) {
    notes.push('External workers require a supported provider such as Claude, Codex or Cursor. DeepSeek Harness hosts this workflow and cannot be selected as an engine worker.')
  }
  return notes.join('\n')
}

function adaptBody(body) {
  return body
    // Remove host-specific working-directory explanations, keeping the path rules.
    .replace(/ \((?:required because `mcp_config\.json`|always pass `"project"` explicitly so `cwd:|in Codex, the MCP server starts)[^)]*\)/g, '')
    .replace(/\.? [Bb]ecause `mcp_config\.json` .+$/gm, '.')
    .replace(/always pass `"root"` explicitly so extension `cwd: .+?plugin cache; /g, '')
    .replace(/ The `plugin-cwd` guard rejects .+?Antigravity extension directory\./g, '')
    .replace(/ via (?:the )?(?:Claude )?Desktop Extension/g, '')
    .replace(/Important Codex & Claude Rule|Codex & MCP note|Important: Extension-Scoped MCP Working Directory/g, 'Workspace paths')
    .replaceAll('**Important for Extension-Scoped MCP callers:** ', '')
    .replace(/ \(also auto-reads .+?frontmatter\)/g, '')
    .replace(/`PostToolUse` on `invoke_subagent` .+?automatically\./g, 'Check that the subagent release hook ran.')
    .replace(/`orch-engine hook subagent-gate` .+?receipts\./g, 'Verify subagent hook coverage before relying on write locks or local dispatch receipts.')
    .replace(/ \(automatically reset on passing `PostToolUse` `Bash` checks\)/g, '')
    .replace(/ \(`skills\/[\w-]+\/SKILL\.md`\)/g, '')
    .replaceAll('Harness runs', 'AI Infrastructure runs')
    // Binaries ship with the bundle, with no global PATH entries or multicall links.
    .replaceAll('"${PLUGIN_ROOT}/bin/orch-engine"', 'orch-engine')
    .replaceAll('ai-infra-mod orch --project "<repo-root>" serve', 'ai-infra-mod orch serve --project "<repo-root>"')
    .replace(/skillcache-run (run|continue) /g, 'skillcache-engine $1 ')
    .replaceAll('skillcache-tool <program_id>', 'skillcache-engine tool <program_id>')
    .replace(/(^[ \t]*|`)(?:\.\/bin\/|bin\/)?(ai-infra-mod|graph-map|orch-engine|context-graph-engine|guardrails|skill-foundry|skillcache-engine|langgraph-builder)(?= )/gm, '$1../../bin/$2')
    .replace(/--root \.(?=\s|`|$)/g, '--root "<repo-root>"')
}

export function buildSkills(repoRoot, pluginName, destDir, instructions = harnessInstructions) {
  if (!Object.hasOwn(exampleTool, pluginName)) throw new Error(`Unknown plugin: ${pluginName}`)
  const src = join(repoRoot, 'antigravity', pluginName, 'skills')
  const names = readdirSync(src).sort()
  for (const name of names) {
    const file = join(src, name, 'SKILL.md')
    const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
    const header = source.match(/^---\nname: ([a-z0-9-]+)\ndescription: .+\n---\n/)
    if (header?.[1] !== name) throw new Error(`Invalid or mismatched skill frontmatter in ${file}`)
    const body = adaptBody(source.slice(header[0].length))
    const folder = join(destDir, name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), `${header[0]}\n${instructions(pluginName, body)}\n${body}`)
  }
  return names.length
}
