// Loaded by the native Harness agent preset. The broker owns immutable review
// evidence and authorizes calls by the actual resident child session identity.
export const name = 'graph-map-review-tools'
export const inject = ['tools', 'aiInfraReviewBroker']

export function apply(ctx, {mode='review'}={}) {
  const broker = ctx.get('aiInfraReviewBroker')
  const text = { type: 'string' }
  function register(name, description, properties, required, run) {
    ctx.tools.register({ name, description, host: 'independent',
      parameters: { type:'object', properties, required, additionalProperties:false },
      output: { schema: text, render: (_args, value) => [{ type:'text', text:value }] },
      async execute(args, exec) {
        if (!exec.agent || exec.host) throw new Error('Review tools require the assigned local reviewer.')
        exec.signal.throwIfAborted()
        return JSON.stringify(run(exec.agent.id, args, exec.callId))
      },
    })
  }
  register('graph_review_context', 'Read the current evidence page. Review all records, then submit observations via graph_review_report. A completed response means all evidence and synthesis were processed.', {}, [], (id, _args, callId) => broker.context(id, callId))
  if (mode==='peer') {
    register('graph_review_assessment', 'Assess one assigned finding against captured source. Send JSON with findingId, verdict, reason, references, duplicates and contradicts. Findings from your own role cannot be assessed.', { assessment:text }, ['assessment'], (id,args,callId)=>broker.assessment(id,JSON.parse(args.assessment),callId))
  } else {
    register('graph_review_finding', 'Immediately report one evidenced finding as a JSON object with severity, confidence, side, line, title, explanation, fix, verification and related references. Use the changed line as its anchor.', { finding:text }, ['finding'], (id, args, callId) => broker.finding(id, JSON.parse(args.finding), callId))
  }
  register('graph_review_report', mode==='peer'?'Complete the current page with concise observations and assessments. Report JSON containing observations and assessments arrays; then call graph_review_context for the next page.':'Complete the current page with concise observations (strings citing source, nodes and edges) and any additional findings. Report JSON containing observations and findings; then call graph_review_context for the next page.', { page:{type:'integer'}, report:text }, ['page','report'], (id,args,callId) => broker.report(id,args.page,JSON.parse(args.report),callId))
}
