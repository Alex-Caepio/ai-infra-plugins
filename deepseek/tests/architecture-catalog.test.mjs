import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { architectureCatalog } from '../module-ui/architecture-catalog.mjs'
import { callFlow } from '../module-ui/host.mjs'

test('the architecture catalogue is self-contained and each example opens as an independent draft', () => {
  const catalog = architectureCatalog()
  const bundled = runInNewContext('(' + architectureCatalog.toString() + ')()')
  assert.deepEqual(JSON.parse(JSON.stringify(bundled)), catalog)
  assert.deepEqual(catalog.map(item => item.id).sort(), [
    'sequential', 'router', 'parallel', 'human-in-the-loop', 'subgraph', 'react', 'tool-calling',
    'rag', 'agentic-rag', 'supervisor', 'hierarchical-supervisor', 'plan-execute', 'reflection',
    'evaluator-optimizer', 'swarm', 'functional', 'mcp', 'guardrails', 'background', 'cycle', 'agent',
  ].sort())
  assert.equal(new Set(catalog.map(item => item.example.name)).size, catalog.length)
  for (const item of catalog) {
    for (const key of ['title', 'summary', 'benefit', 'limit', 'alternative', 'demo', 'question']) {
      assert.match(item[key], /[а-яё]/iu, item.id + '.' + key)
      assert.doesNotMatch(item[key], /;/)
    }
    assert.ok(item.question.length <= 512)
    const models = item.example.nodes.filter(n => n.kind === 'model')
    assert.ok(models.length > 0, item.id)
    for (const model of models) assert.deepEqual(model.config, { provider: 'deepseek', model: 'deepseek-flash' })
    assert.equal(item.example.nodes.some(n => ['python', 'router'].includes(n.kind)), false, item.id)
  }
  catalog[0].example.nodes[0].label = 'Changed locally'
  assert.equal(architectureCatalog()[0].example.nodes[0].label, 'Начало')
  assert.equal(catalog[1].example.nodes[0].label, 'Начало')
})

test('examples expose real control flow and describe the scope of simulations', () => {
  const items = Object.fromEntries(architectureCatalog().map(item => [item.id, item]))
  const kinds = id => items[id].example.nodes.map(n => n.kind).filter(kind => kind !== 'model')
  assert.deepEqual(kinds('parallel'), ['start', 'fork', 'prompt', 'prompt', 'agent', 'agent', 'join', 'end'])
  assert.deepEqual(kinds('router'), ['start', 'condition', 'agent', 'agent', 'end'])
  assert.ok(kinds('subgraph').includes('subgraph'))
  assert.ok(kinds('reflection').includes('loop'))
  assert.ok(items['human-in-the-loop'].example.edges.some(e => e.out === 'revise'))
  assert.ok(items['evaluator-optimizer'].example.edges.some(e => e.from === 'improve' && e.to === 'evaluate'))
  assert.ok(items.cycle.example.edges.some(e => e.from === 'done' && e.to === 'mark'))
  assert.ok(kinds('rag').includes('condition'))
  assert.ok(kinds('agentic-rag').includes('tool'))
  assert.match(items.mcp.demo, /локально/)
  assert.match(items.functional.demo, /StateGraph/)
  assert.match(items.background.demo, /без очереди/)
})

test('every flow previews Python and generates a project that passes the Builder static checks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'langgraph-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const binary = resolve(import.meta.dirname, '../../plugins/ai-infra-mod/bin/langgraph-builder')
  for (const { id, example: spec } of architectureCatalog()) {
    async function call(action, fields = {}) {
      const { data, error } = await callFlow(binary, root, action, { spec, ...fields })
      assert.equal(error, undefined, [id, action, error].join(' '))
      return data
    }
    const preview = await call('flow-code', { file: 'agent/graph.py' })
    assert.match(preview.content, /def configure\(graph, step\)/, id)
    const plan = await call('flow-plan')
    assert.deepEqual(plan.providers, ['deepseek'], id)
    await call('flow-create', { plan_id: plan.plan_id })
    const project = await call('flow-project')
    assert.equal(project.available, true, id)
    assert.deepEqual(project.changed_files, [], id)
  }
})
