#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { createAppServer } from './app-server.mjs'

const pluginId = 'ai-infra-mod@ai-infra-plugins'
const captureEvents = [
  'sessionStart','userPromptSubmit','preToolUse','postToolUse','subagentStart','subagentStop',
  'preModelRequest','postModelRequest','stop','interrupt','sessionEnd',
]
const expectedSkills = [
  'ai-infra-autopilot','code-graph-intelligence','context-memory-transfer','execution-safety-guardrails',
  'graph-map','multi-agent-orchestration','skill-engineering-suite','skillcache-compiler','build-langgraph-agent',
  ...['autopilot','context','cost','export','guard','import','map','omnigraph','plan','skillcache','status','vet'].map(id=>'mod-'+id),
]

async function mcp(client,name,required,count) {
  // Query only this plugin's named stdio servers. No tool is invoked.
  const tools = new Set()
  let cursor, failed = false
  do {
    const page = await client.inspect('mcpServerStatus/list',{serverName:name,detail:'toolsAndAuthOnly',cursor})
    for (const server of page.data) {
      if (server.name !== name || server.pluginId !== pluginId) continue
      if (server.toolsError || server.runtimeStatus && server.runtimeStatus !== 'connected') failed = true
      for (const key of Object.keys(server.tools)) tools.add(key)
    }
    cursor = page.nextCursor
  } while (cursor)
  return {name,tools:tools.size,ok:!failed && tools.size>=count && required.every(tool=>tools.has(tool))}
}

// Use ordinary profile discovery, without thread/start, a prompt, or any
// trust or configuration writes. Only suite metadata is returned.
export async function verify({root=process.cwd(),command=process.env.CODEX_CLI || 'codex',env,args=['app-server','--stdio']}={}) {
  root = realpathSync(root)
  const client = createAppServer({root,command,env,args})
  try {
    const list = method => client.inspect(method,{cwds:[root]})
    const plugins = await list('plugin/installed')
    const plugin = plugins.marketplaces.flatMap(m=>m.plugins).find(p=>p.id === pluginId)
    const result = {pluginId,installed:!!plugin?.installed,enabled:!!plugin?.enabled,ready:false}
    if (!result.installed || !result.enabled) return result
    const entries = (response,key) => response.data.find(item=>item.cwd===root)?.[key].filter(row=>row.pluginId===pluginId) ?? []
    const skills = entries(await list('skills/list'),'skills').filter(s=>s.enabled).map(s=>s.name.replace(/^ai-infra-mod:/,''))
    const hooks = entries(await list('hooks/list'),'hooks')
    const capture = hooks.filter(h=>h.command?.includes('capture.mjs') && h.enabled)
    const missing = captureEvents.filter(event=>!capture.some(h=>h.eventName===event))
    const trusted = hooks.filter(h=>['trusted','managed'].includes(h.trustStatus)).length
    result.skills = {enabled:skills.length,missing:expectedSkills.filter(id=>!skills.includes(id))}
    result.hooks = {total:hooks.length,disabled:hooks.filter(h=>!h.enabled).length,trusted,missingCaptureEvents:missing}
    result.mcp = [
      await mcp(client,'ai-infra-mod',['mod_status','langgraph_plan','langgraph_create','langgraph_check',
        'langgraph_project_plan','langgraph_project_create','langgraph_project_inspect'],86),
      await mcp(client,'graph-map-codex',['graph_map_open'],1),
    ]
    result.needsHookTrust = trusted < hooks.length
    result.complete = !result.skills.missing.length && !missing.length && !result.hooks.disabled &&
      hooks.length>=20 && result.mcp.every(server=>server.ok)
    result.ready = result.complete && !result.needsHookTrust
    return result
  } finally { await client.close() }
}

if (import.meta.main) {
  const {values} = parseArgs({options:{project:{type:'string'},help:{type:'boolean'}}})
  if (values.help) console.log('node codex/verify.mjs [--project DIRECTORY]')
  else {
    const result = await verify({root:values.project})
    console.log(JSON.stringify(result,null,2))
    process.exitCode = result.ready ? 0 : result.complete && result.needsHookTrust ? 2 : 1
  }
}
