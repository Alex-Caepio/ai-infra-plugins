export const name='graph-map-review-task-tools'
export const inject=['tools','aiInfraReviewTaskBroker']
export function apply(ctx) {
  const broker=ctx.get('aiInfraReviewTaskBroker')
  ctx.tools.register({name:'graph_review_task_report',description:'Read the report of this assigned automatic Code Review task.',host:'independent',
    parameters:{type:'object',properties:{},required:[],additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    async execute(_args,exec){if(!exec.agent||exec.host)throw new Error('Review task report requires the assigned local conversation.');exec.signal.throwIfAborted();return JSON.stringify(broker.report(exec.agent.id))}})
}
