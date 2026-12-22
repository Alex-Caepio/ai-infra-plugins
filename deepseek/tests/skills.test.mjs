import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { buildSkills } from '../skills.mjs'

const repo = resolve(import.meta.dirname, '../..')
const counts = {
  'ai-infra-mod': 19,
  'agent-guardrails': 4,
  'context-graph': 14,
  'graph-map': 7,
  'skill-foundry': 8,
  skillcache: 7,
  'system-orchestration': 12,
}

test('all seven bundles provide distinct, relocatable DeepSeek Harness skills', t => {
  const stage = mkdtempSync(join(tmpdir(), 'dsh skills-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  const skills = new Map()
  for (const [plugin, count] of Object.entries(counts)) {
    const root = join(stage, plugin, 'skills')
    assert.equal(buildSkills(repo, plugin, root), count)
    assert.equal(readdirSync(root).length, count)
    for (const name of readdirSync(root)) {
      const body = readFileSync(join(root, name, 'SKILL.md'), 'utf8')
      assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      assert.match(body, new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`))
      assert.ok(!skills.has(name), name)
      skills.set(name, body)
      assert.ok(body.includes(`mcp__${plugin}__load_tools`), name)
      assert.ok(!body.includes(stage) && !body.includes(repo), name)
      assert.doesNotMatch(body, /\$\{?PLUGIN_ROOT|\$ARGUMENTS|mcp_config\.json|invoke_subagent|Antigravity|Desktop Extension|skills\/[\w-]+\/SKILL\.md|--root \.(?=\s|`|$)/i)
      for (const [, bin] of body.matchAll(/\.\.\/\.\.\/bin\/([\w-]+)/g)) {
        assert.ok(existsSync(join(repo, 'plugins', plugin, 'bin', bin)), `${name} refers to missing ${bin}`)
      }
    }
  }
  assert.equal(skills.size, 71)
  assert.match(skills.get('mod-status'), /mcp__ai-infra-mod__mod_status/)
  assert.match(skills.get('mod-omnigraph'), /context_omnigraph_merge_keep/)
  assert.match(skills.get('cg-omnigraph'), /omnigraph_merge_keep/)
  assert.match(skills.get('cg-import'), /"dry_run": true/)
  assert.match(skills.get('orch-ui'), /\.\.\/\.\.\/bin\/orch-engine/)
  assert.match(skills.get('skillcache-warm-run'), /skillcache-engine continue/)
})
