import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { buildMarketplace } from '../install.mjs'
import { verify } from '../verify.mjs'

test('the portable Codex marketplace ships the real engines, views, review tools and hooks', t => {
  const temp = mkdtempSync(join(tmpdir(), 'codex packages '))
  t.after(() => rmSync(temp,{recursive:true,force:true}))
  const folder = join(temp, 'market')
  buildMarketplace(folder)
  const json = name => JSON.parse(readFileSync(join(folder,name),'utf8'))
  const items = json('.agents/plugins/marketplace.json').plugins
  assert.equal(items.length,8)
  assert.ok(items.some(item=>item.name==='langgraph-builder'))
  for(const entry of items){
    const plugin=entry.source.path
    const manifest=json(join(plugin,'.codex-plugin/plugin.json'))
    assert.equal(manifest.name,entry.name)
    const mcp=json(join(plugin,manifest.mcpServers)).mcpServers
    assert.ok(statSync(join(folder,plugin,mcp[entry.name].command)).mode & 0o111)
  }
  const base='plugins/ai-infra-mod'
  for(const name of ['provider','lab','application','application-camera','application-follow','application-replay','application-rag', 'application-rag-inspector','architecture-catalog','architecture-explorer', 'architecture-runtime','application-jobs','flow','flow-live','flow-preview','flow-sync','project-code','syntax','diagram','lessons','lab-style','mentor']) {
    assert.ok(statSync(join(folder,base,'deepseek/module-ui',name+'.mjs')).isFile())
  }
  for(const provider of ['openai','deepseek']){
    assert.ok(json('plugins/langgraph-builder/agent.schema.json').properties.model.enum.includes(provider))
  }
  assert.equal(json('plugins/langgraph-builder/support-reply.json').spec_version,
    json('plugins/langgraph-builder/agent.schema.json').properties.spec_version.const)
  assert.equal(json('plugins/langgraph-builder/support.flow.json').flow_version,
    json('plugins/langgraph-builder/flow.schema.json').properties.flow_version.const)
  for(const name of ['ai-infra-mod','langgraph-builder']){
    const plugin=join(folder,'plugins',name)
    const skill=readFileSync(join(plugin,'skills/build-langgraph-agent/SKILL.md'),'utf8')
    assert.ok(skill.includes('Use the '+name+' MCP server in Codex'))
    assert.ok(statSync(join(plugin,'bin/langgraph-builder')).mode & 0o111)
    for(const file of ['install_embeddings.py','knowledge_embeddings.py','install_pgvector.py','knowledge.lock']){
      assert.ok(statSync(join(plugin,'lab',file)).size>0)
    }
    const server=json('plugins/'+name+'/.codex-mcp.json').mcpServers[name]
    const message={jsonrpc:'2.0',id:1,method:'tools/list',params:{}}
    const response=execFileSync(server.command,server.args,{
      cwd:plugin,input:JSON.stringify(message)+'\n',encoding:'utf8',timeout:15000,
    })
    const tools=JSON.parse(response).result.tools.map(tool=>tool.name)
    assert.deepEqual(tools.filter(tool=>tool.startsWith('langgraph_')).sort(),
      ['langgraph_check','langgraph_create','langgraph_plan','langgraph_project_create','langgraph_project_inspect','langgraph_project_plan'])
  }
  const hooks=json(base+'/hooks/codex-hooks.json').hooks
  for(const event of ['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','Stop','SubagentStart','SubagentStop']){
    const commands=hooks[event].flatMap(group=>group.hooks.map(hook=>hook.command))
    assert.ok(commands.some(command=>command.includes('capture.mjs')))
    if(event==='PreToolUse')assert.ok(commands.some(command=>command.includes('pre-bash')))
  }
  const files=['skills/graph-map/SKILL.md','skills/mod-status/SKILL.md','codex/web/index.html','deepseek/graph-ui/review-versions.mjs','deepseek/graph-ui/assets/graph_map_ui_bg.wasm','deepseek/module-ui/catalog.mjs','deepseek/module-ui/builder-theme.mjs']
  for(const path of files)assert.ok(statSync(join(folder,base,path)).size>0)
  assert.match(readFileSync(join(folder,base,'deepseek/graph-ui/index.html'),'utf8'),/src="\.\/embed.js"/)
  const launch = json(base+'/.codex-mcp.json').mcpServers['graph-map-codex']
  const result = execFileSync(launch.command,launch.args,{cwd:join(folder,base),input:'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',encoding:'utf8',timeout:10000})
  assert.equal(JSON.parse(result).result.tools[0].name,'graph_map_open')
  buildMarketplace(folder)
  assert.equal(json(base+'/hooks/codex-hooks.json').hooks.Stop.flatMap(item=>item.hooks).filter(h=>h.command.includes('capture.mjs')).length,1)
})

test('Codex discovers the installed plugin and both MCP servers before the user trusts hooks',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'codex-profile-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'project'), home=join(dir,'home')
  mkdirSync(root)
  mkdirSync(home)
  const env={PATH:process.env.PATH,HOME:home,CODEX_HOME:home,XDG_DATA_HOME:join(dir,'data')}
  if(spawnSync('codex',['--version'],{env}).error?.code==='ENOENT') return t.skip('Codex CLI unavailable')
  const cli=join(import.meta.dirname,'../install.mjs')
  const install=()=>JSON.parse(execFileSync(process.execPath,[cli,'--install'],{
    cwd:root,env,encoding:'utf8',timeout:60000,stdio:['ignore','pipe','pipe'],
  }))
  const initial=install()
  assert.equal(install().result.installedPath,initial.result.installedPath)
  const result=await verify({root,env})
  assert.equal(result.complete,true,JSON.stringify(result))
  assert.equal(result.hooks.trusted,0)
  assert.equal(result.needsHookTrust,true)
  assert.equal(result.ready,false)
})
