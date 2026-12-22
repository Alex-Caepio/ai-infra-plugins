// Replace only the LLM stream. Harness still discovers, approves and executes
// every tool, runs its hooks and persists the resulting session events.
export const name = 'ai-infra-test-model'
export const inject = ['llm', 'skills']

export function apply(ctx, { calls }) {
  let index = 0
  let contextSeen = false
  ctx.on('llm/stream', async function* ({ messages, tools }) {
    if (index === 0) contextSeen = JSON.stringify(messages).includes('Context Graph ready')
    const call = calls[index++]
    if (call) {
      const id = 'test-' + index
      const [name, inputs] = call
      const args = JSON.stringify(inputs)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const skills = []
    for (const { provider, name } of await ctx.skills.list()) {
      if (!provider.startsWith('ai-infra-')) continue
      const skill = await ctx.skills.get(name)
      if (skill?.content.includes('__load_tools')) skills.push(name)
    }
    const text = JSON.stringify({ contextSeen, skills, tools: tools.map(tool => tool.name) })
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
}
