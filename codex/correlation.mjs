import { writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tracePath } from './test-trace.cjs'

// Codex hooks observe the shell without modifying the user's command. Only
// explicitly preloaded tests consume the carrier. Suppress ambiguous overlaps.
export function installCorrelation(ctx,root,directory) {
  const active=new Map()
  let resolver
  const file=id=>tracePath(directory,root,id)
  const clear=id=>{try { unlinkSync(file(id)) } catch {}}
  ctx.inject=(services,setup)=>{
    if(!services.includes('shellEnv'))return
    setup({shellEnv:{register(contributor) {
      resolver=contributor
      return ()=>{resolver=undefined}
    }}})
  }
  ctx.provide('graphTestCommand','node --test --require '+join(import.meta.dirname,'test-trace.cjs'))
  ctx.on('session/event',({id},{type,data})=>{
    if(type==='turn/end'||type==='turn/start') {
      active.delete(id)
      clear(id)
    }
    if(type==='tool/result') {
      const calls=active.get(id)
      if(!calls?.delete(data.message.source.callId))return
      clear(id)
      if(!calls.size)active.delete(id)
    }
    if(type!=='tool/call'||data.name!=='bash'||!resolver)return
    const args=JSON.parse(data.arguments)
    if(args.command!=='node --test')return
    const carrier=resolver.resolve({agent:{id},name:data.name,callId:data.callId,arguments:args})
    if(!carrier.DSH_GRAPH_MAP_TRACEPARENT)return
    if(!active.has(id))active.set(id,new Set())
    const calls=active.get(id)
    calls.add(data.callId)
    clear(id)
    if(calls.size!==1)return
    try {
      writeFileSync(file(id),JSON.stringify({parent:carrier.DSH_GRAPH_MAP_TRACEPARENT,
        origins:carrier.DSH_GRAPH_MAP_ORIGINS,pid:process.pid,expires:Date.now()+300000}),{mode:0o600,flag:'wx'})
    } catch { /* Optional evidence must not block a tool. */ }
  })
  ctx.effect(()=>()=>{for(const id of active.keys())clear(id)})
}
