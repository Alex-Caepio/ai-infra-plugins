// Only typed, bounded observations can cross the boundary into a task report.
// A retrieved knowledge ID records delivery, never proof the model relied on it.
const token = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.:@-]{0,127}$/i.test(value) ? value : undefined
const version = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : token(value)
const verdict = value => value === true ? 'pass' : value === false ? 'fail' : 'unknown'
const list = value => Array.isArray(value) ? value.slice(0, 64) : []

export function normalizeSignal(input) {
  const { module, sourceVersion, status } = input ?? {}
  if (!version(sourceVersion)) return
  const base = { module, sourceVersion: version(sourceVersion), status }
  if (module === 'context-graph' && status === 'retrieved') {
    const ids = [...new Set(list(input.ids).map(token).filter(Boolean))]
    if (ids.length) return { ...base, ids }
  } else if (module === 'agent-guardrails' && ['allow', 'warn', 'deny', 'block'].includes(status)) {
    if (token(input.ruleId)) return { ...base, ruleId: input.ruleId }
  } else if (['skillcache', 'skill-foundry'].includes(module) && ['pass', 'fail', 'unknown'].includes(status)) {
    if (token(input.check)) return { ...base, check: input.check, skillId: token(input.skillId), skillVersion: version(input.skillVersion) }
  }
}

export function moduleSignals(exec, result) {
  if (exec.host || result?.isError || typeof exec.name !== 'string') return []
  const match = /^mcp__(ai-infra-mod|context-graph|agent-guardrails|skill-foundry|skillcache)__(\w+)$/.exec(exec.name)
  if (!match) return []
  const [, moduleName, tool] = match
  const value = result.value
  let data = value?.structuredContent
  if (!data && value?.content?.length === 1 && value.content[0]?.type === 'text') {
    const json = value.content[0].text
    if (typeof json !== 'string' || json.length > 256000) return []
    try { data = JSON.parse(json) } catch { return [] }
  }
  if (!data || typeof data !== 'object') return []
  const facts = []
  function add(module, fields) {
    if (moduleName !== 'ai-infra-mod' && moduleName !== module) return
    const signal = normalizeSignal({ module, sourceVersion: version(data.schema_version) ?? 'mcp-v1', ...fields })
    if (signal) facts.push(signal)
  }
  if (['memory_retrieve', 'omnigraph_atoms', 'omnigraph_file_context', 'context_graph_query'].includes(tool)) {
    const entries = data.capsule?.selected ?? data.selected ?? data.atoms ?? data.nodes
    add('context-graph', { status: 'retrieved', ids: list(entries).map(row => row?.memory_id ?? row?.atom_id ?? row?.id) })
  } else if (tool === 'guardrails_check_command' && typeof data.allowed === 'boolean') {
    add('agent-guardrails', { ruleId: token(data.rule_id) ?? token(data.category) ?? 'command-check', status: data.allowed ? 'allow' : 'deny' })
  } else if (['skill_validate', 'skill_vet', 'skill_budget_check'].includes(tool)) {
    const rows = list(data.skills)
    if (!rows.length || rows.length < data.skills.length) rows.unshift(data)
    for (const row of rows) if (row) add('skill-foundry', { check: tool, status: verdict(row.valid ?? row.passed),
      skillId: row.name ?? row.skill_id, skillVersion: row.version ?? row.skill_version })
  } else if (/^skillcache_(gate\d+|qualify|validate|capsule_inspect|execute|replay)$/.test(tool)) {
    const capsule = data.capsule ?? data
    add('skillcache', { check: tool, status: verdict(data.passed ?? data.valid ?? data.qualification?.passed),
      skillId: capsule.capsule_id, skillVersion: capsule.skill_version ?? capsule.version ?? capsule.revision })
  }
  return facts
}
