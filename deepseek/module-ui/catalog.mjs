// The view catalog is also the host allowlist. Only these specific local engine
// operations are reachable from the graphical interface.
const project = root => ({ project: root })
const field = (name, label, placeholder, initial = '') => ({ name, label, placeholder, initial })
const choice = (name, label, options, initial = options[0]) => ({ name, label, options, initial })
const action = (id, label, tool, args, fields = [], options = {}) => ({ id, label, tool, args, fields, ...options })
const providers = [
  { id: 'openai', title: 'OpenAI', initial: 'gpt-4.1-mini' },
  { id: 'deepseek', title: 'DeepSeek', models: ['deepseek-flash', 'deepseek-v4-pro'] },
]

export const modules = {
  'system-orchestration': {
    title: 'System Orchestration', order: 30, binary: 'orch-engine',
    description: 'Inspect service topology, supervised sessions and project knowledge.',
    actions: [
      action('sessions', 'Sessions', 'orch_session_status', project, [], { initial: true, tables: ['sessions'] }),
      action('catalog', 'System catalog', 'system_catalog', project, [], { initial: true, missingSystem: true, tables: ['services', 'contracts'] }),
      action('system-graph', 'System graph', 'system_graph_status', root => ({ project: root, check: true }), [], { initial: true, missingSystem: true }),
      action('omnigraph', 'Omnigraph status', 'omnigraph_status', project, [], { initial: true }),
      action('session', 'Inspect session', 'orch_session_status', (root, values) => ({ project: root, session_id: values.session }), [field('session', 'Session ID', 'Session ID')]),
      action('locate', 'Locate affected services', 'system_locate', (root, values) => ({ project: root, task: values.task }), [field('task', 'Task', 'Describe the change')], { missingSystem: true }),
    ],
  },
  'context-graph': {
    title: 'Context Graph', order: 40, binary: 'context-graph-engine',
    description: 'Explore project memory, context relationships, knowledge atoms and handoffs.',
    actions: [
      action('memory', 'Memory status', 'memory_status', project, [], { initial: true }),
      action('graph', 'Context graph', 'context_graph_query', (root, values) => ({ project: root, ...(values.node ? { node: values.node } : {}), depth: Number(values.depth), direction: 'both', limit: 100 }), [field('node', 'Node ID (optional)', 'Task, memory or file node'), choice('depth', 'Depth', ['1', '2', '3', '4'], '2')], { initial: true, optionalFields: ['node'], tables: ['nodes', 'edges'] }),
      action('atoms', 'Knowledge atoms', 'omnigraph_atoms', (root, values) => ({ project: root, branch: values.branch, ...(values.query ? { q: values.query } : {}), limit: 50 }), [field('branch', 'Branch', 'main', 'main'), field('query', 'Search (optional)', 'Filter atoms')], { initial: true, optionalFields: ['query'], tables: ['atoms'] }),
      action('retrieve', 'Retrieve memory', 'memory_retrieve', (root, values) => ({ project: root, task_id: values.task, query: values.query }), [field('task', 'Task ID', 'TASK-001'), field('query', 'Query', 'Search project memory')]),
      action('handoff', 'Latest handoff', 'context_handoff_load', root => ({ project: root, latest: true })),
    ],
  },
  'skill-foundry': {
    title: 'Skill Foundry', order: 50, binary: 'skill-foundry',
    description: 'Validate Agent Skills, estimate their token budgets and inspect quality gates.',
    actions: [
      action('validate', 'Validate skills', 'skill_validate', (root, values) => ({ path: values.path }), [field('path', 'Project-relative skill path', 'skills/my-skill', '.')], { initial: true, pathFields: ['path'], tables: ['skills'] }),
      action('budget', 'Token budget', 'skill_budget_check', (root, values) => ({ path: values.path }), [field('path', 'Project-relative path', 'skills', '.')], { pathFields: ['path'], tables: ['per_skill'] }),
      action('vet', 'Quality & security gates', 'skill_vet', (root, values) => ({ path: values.path }), [field('path', 'Skill or plugin path', 'skills/my-skill', '.')], { pathFields: ['path'], tables: ['binary_gates', 'scored_gates'] }),
    ],
  },
  'agent-guardrails': {
    title: 'Agent Guardrails', order: 60, binary: 'guardrails',
    description: 'Inspect the active policy, repeated-command counters and subagent write lock.',
    actions: [
      action('policy', 'Policy', 'guardrails_inspect_policy', root => ({ root }), [], { initial: true }),
      action('loops', 'Session counters', 'guardrails_loop_status', (root, values, sessionId) => ({ root, ...(sessionId ? { session_id: sessionId } : {}) }), [], { initial: true }),
      action('check', 'Inspect command', 'guardrails_check_command', (root, values) => ({ root, command: values.command }), [field('command', 'Shell command (static inspection)', 'git status')]),
    ],
  },
  skillcache: {
    title: 'SkillCache', order: 70, binary: 'skillcache-engine',
    description: 'Monitor sandbox readiness, verified capsules, qualification results and recorded traces.',
    actions: [
      action('status', 'Compiler and sandbox status', 'skillcache_status', project, [], { initial: true, tables: ['providers'] }),
      action('capsules', 'Capsules', 'skillcache_capsules_list', (root, values) => ({ project: root, ...(values.status === 'all' ? {} : { status: values.status }) }), [choice('status', 'Status', ['all', 'active', 'compiling', 'stale', 'needs_recompile', 'failed', 'retired'])], { initial: true, tables: ['capsules'] }),
      action('traces', 'Recorded traces', 'skillcache_traces', root => ({ project: root, action: 'list' }), [], { initial: true, tables: ['traces'] }),
      action('inspect', 'Inspect capsule', 'skillcache_capsule_inspect', (root, values) => ({ project: root, capsule_id: values.id }), [field('id', 'Capsule ID', 'Capsule ID')]),
      action('gate1', 'Validate capsule package', 'skillcache_gate1', (root, values) => ({ package_dir: values.path }), [field('path', 'Project-relative package path', 'capsules/example')], { pathFields: ['path'] }),
    ],
  },
  'langgraph-builder': {
    title: 'LangGraph Builder', order: 80, binary: 'langgraph-builder',
    description: 'Соберите агента из блоков, проверьте его в Lab или запустите с DeepSeek. Ниже доступны шаблоны, проверка файлов и настройка ключей.',
    actions: [
      action('plan', 'Preview agent', 'langgraph_plan', (root, values) => ({
        project: root, spec: {
          spec_version: 1, name: values.name, goal: values.goal, template: values.template, model: values.model,
          max_rounds: Number(values.max_rounds), max_attempts: Number(values.max_attempts), timeout_seconds: Number(values.timeout_seconds),
        },
      }), [
        field('name', 'Agent name', 'support-reply', 'support-reply'),
        field('goal', 'Goal', 'Describe the task', 'Draft a reply and request missing order details.'),
        choice('template', 'Template', ['review-team', 'tool-loop']), choice('model', 'Model', ['fake', 'chat', ...providers.map(p => p.id)]),
        choice('max_rounds', 'Max rounds', ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], '3'),
        choice('max_attempts', 'Attempts per call', ['1', '2', '3', '4', '5'], '3'),
        field('timeout_seconds', 'Timeout (seconds)', '1–300', '30'),
      ], { initial: true, tables: ['warnings', 'files'] }),
      action('check', 'Check generated agent', 'langgraph_check', (root, values) => ({ project: root, name: values.name }),
        [field('name', 'Agent name', 'support-reply')], { tables: ['issues', 'changed_files'] }),
    ],
  },
}

// These forms are handled by the owner-only host. They have no MCP tool.
export const providerActions = new Map()
const saveForms = [], removeForms = []
for (const provider of providers) {
  const { id, title, initial, models } = provider
  providerActions.set('save-' + id, { provider, remove: false })
  providerActions.set('remove-' + id, { provider, remove: true })
  if (id === 'deepseek') {
    // The shared key has dedicated controls in the Builder, outside the
    // agent form. An omitted or empty agent name can never update it.
    providerActions.set('save-default-deepseek', { provider, shared: true, remove: false })
    providerActions.set('remove-default-deepseek', { provider, shared: true, remove: true })
  }
  saveForms.push({
    id: 'save-' + id, label: title + ' API key', submitLabel: 'Save key',
    hint: id === 'deepseek'
      ? 'Необязательно. Этот ключ заменяет общий только для указанного агента. Он хранится вне проекта в личном файле без шифрования.'
      : `Choose ${id} when creating the agent. Its key is stored outside the project in a private, unencrypted file for this OS user. Saving replaces only the ${title} key.`,
    fields: [
      field('name', 'Agent name', 'support-reply'),
      models ? choice('model_id', title + ' model ID', models) : field('model_id', title + ' model ID', 'Model ID', initial),
      { ...field('api_key', 'API key', `Paste your ${title} API key`), type: 'password' },
    ],
  })
  removeForms.push({
    id: 'remove-' + id, label: `Remove saved ${title} key`, submitLabel: 'Remove key',
    hint: id === 'deepseek'
      ? 'Удаляет только отдельный ключ этого агента. Если сохранён общий ключ, агент начнёт использовать его. Сам ключ в DeepSeek останется действительным.'
      : `Enter the agent name to delete its local ${title} key and model setting. This does not revoke the key at ${title}.`,
    fields: [field('name', 'Agent name', 'support-reply')],
  })
}

export function visualCatalog(ids) {
  return ids.map(id => {
    const { title, order, description, actions } = modules[id]
    const forms = actions.map(({ id, label, fields, initial, tables }) => ({ id, label, fields, initial: !!initial, tables: tables ?? [] }))
    if (id === 'langgraph-builder') {
      const local = form => ({ ...form, initial: false, tables: [] })
      forms.splice(1, 0, ...saveForms.map(local))
      forms.push(...removeForms.map(local))
    }
    return { id, title, order, description, actions: forms }
  })
}
