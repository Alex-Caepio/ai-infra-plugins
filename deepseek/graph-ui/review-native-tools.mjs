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
        return JSON.stringify(await run(exec.agent.id, args, exec.callId))
      },
    })
  }
  if (mode==='fix') {
    const issueIds={type:'array',items:text},integer={type:'integer'}
    register('graph_fix_context','Read one numbered page of confirmed findings, source evidence and the allowed dependency scope.',{page:integer},['page'],(id,args,callId)=>broker.fix(id,'context',args,callId))
    register('graph_fix_read','Read exact current staged source at a character offset. Continue using nextOffset when present.',{path:text,offset:integer},['path'],(id,args,callId)=>broker.fix(id,'read',args,callId))
    register('graph_fix_edit','Stage one exact unique replacement in a previously read file. Specify one issue ID per independent change. Use multiple IDs only for a shared edit. Keep the same owners when revising it.',{path:text,oldText:text,newText:text,issueIds},['path','oldText','newText','issueIds'],(id,args,callId)=>broker.fix(id,'edit',args,callId))
    register('graph_fix_create','Propose a new nonempty text source file inside a captured dependency directory, associated with confirmed issue IDs.',{path:text,source:text,issueIds},['path','source','issueIds'],(id,args,callId)=>broker.fix(id,'create',args,callId))
    register('graph_fix_diff','For revisions with line comments, read changed hunks from the previous proposal to the current staged proposal. Start at page 1 and follow nextPage. Re-read all pages after any edit. Cite the resulting fix-hunk ids in responses.',{page:integer},['page'],(id,args,callId)=>broker.fix(id,'diff',args,callId))
    register('graph_fix_finish','Finish proposals with JSON {items:[{id,status:addressed|unresolved,reason}],summary}. For a changed revision include top-level responses:[{commentId,status:addressed|partial|unresolved,reason,hunkIds:[...]}] for every fix-comment using graph_fix_diff ids. Use [] only for unresolved comments.',{report:text},['report'],(id,args,callId)=>broker.fix(id,'finish',JSON.parse(args.report),callId))
    return
  }
  register('graph_review_context', 'Read the current evidence page. Review all records, then submit observations via graph_review_report. A completed response means all evidence and synthesis were processed.', {}, [], (id, _args, callId) => broker.context(id, callId))
  if (mode==='peer') {
    register('graph_review_assessment', 'Assess one assigned finding against captured source. Send JSON with findingId, verdict, reason, references, duplicates and contradicts. Findings from your own role cannot be assessed.', { assessment:text }, ['assessment'], (id,args,callId)=>broker.assessment(id,JSON.parse(args.assessment),callId))
  } else {
    register('graph_review_finding', 'Immediately report one evidenced finding as a JSON object with severity, confidence, side, line, title, explanation, fix, verification and related references. Use the changed line as its anchor.', { finding:text }, ['finding'], (id, args, callId) => broker.finding(id, JSON.parse(args.finding), callId))
  }
  register('graph_review_report', mode==='peer'?'Complete the current page with concise observations and assessments. Report JSON containing observations and assessments arrays; then call graph_review_context for the next page.':'Complete the current page with concise observations (strings citing source, nodes and edges) and any additional findings. Report JSON containing observations and findings and optional methodNotes with sourceId and local source-analysis note; then call graph_review_context for the next page.', { page:{type:'integer'}, report:text }, ['page','report'], (id,args,callId) => broker.report(id,args.page,JSON.parse(args.report),callId))
}
