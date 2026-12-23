#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { runScenarios } from '../deepseek/graph-ui/run-scenario.mjs'
import { toolOutcome } from '../deepseek/graph-ui/agent-report.mjs'
import { readAgentSteps } from '../deepseek/graph-ui/agent-steps.mjs'
import { projectPath } from '../deepseek/graph-ui/trajectory.mjs'
import { createCodexEvents } from './events.mjs'

// codex exec reports an aggregate token count per turn. Keep a single model
// span for that turn. Only project item metadata, never agent text or stdout.
function projection(events,cwd,prompt) {
  let session_id,task
  const records=[]
  const emit=async(name,exec,result)=>{
    if (name==='tools/result') {
      const outcome=toolOutcome(exec,result)
      if (outcome) records.push({
        kind:'outcome',sessionId:session_id,turnSeq:task.turn_seq,callId:exec.callId,at:exec.codexEndedAt,
        exitCode:outcome.exitCode,testRunner:outcome.testRunner,status:outcome.status,
      })
    } else if (name==='session/event' && result.type==='turn/start') {
      task={session_id,turn_seq:result.seq,turn_number:result.data.turn,started_at:new Date(result.time).toISOString()}
    } else if (name==='session/event' && result.type==='turn/end') {
      task.ended_at=new Date(result.time).toISOString()
      task.status=result.data.reason.kind
    }
  }
  const record=(hook_event_name,extra)=>events.record({cwd,session_id,turn_id:'scenario',hook_event_name,...extra},emit)
  async function processItem(item,done) {
    if (['reasoning','agent_message','todo_list'].includes(item.type)) return
    const tool={tool_use_id:item.id}
    const failed=item.status==='failed' || item.status==='declined'
    if (item.type==='command_execution') {
      tool.tool_name='Bash'
      tool.tool_input={command:item.command}
    } else if (item.type==='file_change') {
      tool.tool_name='apply_patch'
      const paths=(item.changes ?? []).map(change=>projectPath(cwd,change.path)).filter(path=>path && !/[\r\n]/.test(path))
      tool.tool_input={input:paths.map(path=>'*** Update File: '+path).join('\n')}
      if (done && item.status==='completed') {
        for (const path of paths) records.push({evidence:'observed-mutation',sessionId:session_id,
          turnSeq:task.turn_seq,callId:item.id,at:Date.now(),path})
      }
    } else if (['mcp_tool_call','web_search','collab_tool_call'].includes(item.type)) tool.tool_name=item.type
    else throw new Error('Unsupported Codex item')
    if (done) tool.tool_response={exit_code:item.exit_code,isError:failed}
    await record(done?'PostToolUse':'PreToolUse',tool)
  }
  return {
    async accept({type,thread_id,item,usage}) {
      if (type==='thread.started' && !session_id) session_id=thread_id
      else if (type==='turn.started' && !task) {
        await record('UserPromptSubmit',{prompt})
        await record('PreModelRequest',{model:'codex'})
      } else if (task && !task.status && ['item.started','item.completed'].includes(type)) {
        await processItem(item,type==='item.completed')
      } else if (task && !task.status && ['turn.completed','turn.failed'].includes(type)) {
        const status=type==='turn.completed'?'completed':'failed'
        await record('PostModelRequest',{model:'codex',status,token_usage:usage})
        await record('Stop',{status})
      } else if (!['item.updated','error'].includes(type)) throw new Error('Unexpected Codex event')
    },
    async evidence(signal,code) {
      if (!task?.ended_at || code!==0 && task.status==='completed') return
      const trace=await readAgentSteps(events,task,cwd,signal)
      return {task,trace,records}
    },
  }
}

async function codex(cwd,dir,prompt,signal) {
  const events=createCodexEvents({root:cwd,stateDirectory:join(dir,'events')})
  const stream=projection(events,cwd,prompt)
  const env={...process.env,PWD:cwd,AI_INFRA_ROOT:cwd,AI_INFRA_INTERNAL_CODEX:'1',GRAPH_MAP_STATE:join(dir,'state')}
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') || key==='OLDPWD') delete env[key]
  let child,closed
  try {
    child=spawn(process.env.CODEX_CLI || 'codex',[
      'exec','--ephemeral','--json','--sandbox','workspace-write','--disable','hooks','--disable','apps',
      '--disable','plugins','--disable','multi_agent','--no-subagents','-c','web_search="disabled"','-c','mcp_servers={}','-',
    ],{cwd,env,signal,timeout:1800000,stdio:['pipe','pipe','ignore']})
    let failure
    child.on('error',error=>{failure=error})
    child.stdin.on('error',error=>{failure=error})
    closed=new Promise(resolve=>child.once('close',resolve))
    child.stdin.end(prompt)
    let rest=''
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      const lines=(rest+chunk).split('\n')
      rest=lines.pop()
      if (rest.length>8*1024*1024) throw new Error('Codex event too large')
      for (const line of lines) if (line.trim()) await stream.accept(JSON.parse(line))
    }
    const code=await closed
    if (failure) throw failure
    if (rest.trim()) await stream.accept(JSON.parse(rest))
    return await stream.evidence(signal,code)
  } finally {
    if (child?.exitCode===null && !child.signalCode) child.kill()
    await closed
    events.close()
  }
}

const help='From your Git root, use node /path/to/codex/run-scenario.mjs --id NAME [--repeat 1..20] [--run]'
if (import.meta.main) runScenarios({run:codex,suite:'+codex-exec-static/1',profile:'Codex',help}).catch(()=>{
  console.error('Cannot run scenario. Check the scenario file, Git revision, and Codex CLI profile.\n'+help)
  process.exitCode=2
})
