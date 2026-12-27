// Adapt Codex hooks into the same bounded session log consumed by Graph Map.
// Each checkout gets its own database. Only event metadata crosses this seam.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { testRunner } from '../deepseek/graph-ui/agent-report.mjs'
import { moduleSignals, normalizeSignal } from '../deepseek/graph-ui/agent-signals.mjs'
import { projectPath, validSessionId } from '../deepseek/graph-ui/trajectory.mjs'

const sha = text => createHash('sha256').update(text).digest('hex')
const projectKey = root => sha(realpathSync(root)).slice(0, 16)
export const defaultStateDirectory = () => process.env.GRAPH_MAP_CODEX_STATE ||
  join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'ai-infra-codex')
export const descriptorPath = (root, stateDirectory = defaultStateDirectory()) =>
  join(stateDirectory, projectKey(root) + '.json')

const hooks = new Set(['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest',
  'PreToolUse', 'PostToolUse', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt'])
const tools = new Map([['Bash', 'bash'], ['exec_command', 'bash'], ['shell_command', 'bash'],
  ['Edit', 'edit'], ['Write', 'write'], ['Read', 'read'], ['spawn_agent', 'subagent']])
const nameOf = name => typeof name === 'string' && /^[a-z\d_][a-z\d_.:/-]{0,255}$/i.test(name) ? name : undefined
const natural = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
const writers = new Set(['apply_patch','edit','write'])
const modules = ['ai-infra-mod','agent-guardrails','skillcache','skill-foundry','context-graph','langgraph-builder']
const runners = {
  node:'node --test', npm:'npm test', pytest:'pytest', unittest:'python -m unittest', cargo:'cargo test',
  go:'go test', dotnet:'dotnet test', phpunit:'phpunit', jest:'jest', vitest:'vitest run', maven:'mvn test', gradle:'gradle test',
}

// Codex exec reports literal shell invocations, hook commands usually contain
// the payload alone. Leave compound commands to testRunner's strict filter.
function commandRunner(command) {
  if (typeof command !== 'string') return
  const shell = /^(?:\/(?:usr\/)?bin\/)?(?:bash|zsh|sh) -l?c (['"])([^'"\n]+)\1$/.exec(command)
  return testRunner(shell ? shell[2] : command)
}

// Codex can expose an MCP server with a plugin prefix and/or underscores.
// Only exact aliases for bundled server names may contribute observations.
function toolName(input) {
  const name = tools.get(input) ?? nameOf(input) ?? 'tool'
  const match = /^mcp__(.+?)__(\w+)$/.exec(name)
  if (!match) return name
  const server = match[1].replaceAll('_','-')
  const module = modules.find(id => [id,'plugin-'+id,'plugin-'+id+'-'+id].includes(server))
  return module ? 'mcp__'+module+'__'+match[2] : name
}

function signalsFor(input, name) {
  if (!name.startsWith('mcp__')) return []
  if (Array.isArray(input.codexSignals)) {
    const server = name.split('__')[1]
    return input.codexSignals.slice(0,65).map(normalizeSignal)
      .filter(signal => signal && (server==='ai-infra-mod' || server===signal.module))
  }
  const output = input.tool_response
  const value = { structuredContent:output?.structuredContent ?? output?.structured_content, content:output?.content }
  return moduleSignals({name},{value})
}

function filesFor(root, tool, input) {
  const paths = new Set()
  function add(raw) {
    const path = projectPath(root, raw)
    if (path && path.length <= 4096 && !/[\x00-\x1f]/.test(path) && paths.size < 512) paths.add(path)
  }
  if (tool === 'apply_patch') {
    const patch = input?.command ?? input?.input ?? input?.patch
    if (typeof patch === 'string') {
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) add(match[1])
    }
  } else if (tool === 'read' || writers.has(tool)) add(input?.file_path ?? input?.path)
  return [...paths]
}

function responseFacts(response) {
  // Some CLI versions return plain stdout, which can itself contain exit
  // codes, JSON and success messages. Such results are inconclusive.
  if (!response || typeof response !== 'object') return {}
  const exit = response?.exit_code ?? response?.exitCode ?? response?.metadata?.exit_code
  const exit_code = Number.isSafeInteger(exit) ? exit : undefined
  return { exit_code, isError: response?.isError === true || response?.is_error === true ||
    response?.success === false || response?.status === 'failed' }
}

// Bound filesystem evidence to declared writer paths and their actual
// pre/post metadata. Never read the source or follow links outside the root.
function revision(root,path) {
  const file=join(root,path)
  try {
    if (realpathSync(dirname(file))!==dirname(file)) return
    const stat=lstatSync(file,{bigint:true,throwIfNoEntry:false})
    if (!stat) return 'absent'
    if (stat.isFile()) return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':')
  } catch { /* Missing parents, symlinks and inaccessible paths are not evidence. */ }
}

// Keep this projection idempotent so the short-lived hook can minimize the
// request before sending it to the authenticated loopback listener.
export function safeHook(input, root) {
  if (!input || !hooks.has(input.hook_event_name) || !validSessionId(input.session_id))
    throw new Error('Invalid Codex event')
  if (!isAbsolute(input.cwd ?? '') || realpathSync(input.cwd) !== root)
    throw new Error('Codex event belongs to a different project')
  const event = { session_id: input.session_id, hook_event_name: input.hook_event_name, cwd: root }
  if (validSessionId(input.turn_id)) event.turn_id = input.turn_id
  if (validSessionId(input.agent_id)) event.agent_id = input.agent_id
  const kind = input.hook_event_name
  if ((kind==='Stop'||kind==='Interrupt') && validSessionId(input.remoteTurnId)) event.remoteTurnId=input.remoteTurnId
  if (kind === 'UserPromptSubmit') {
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (prompt) event.codexPromptHash = sha(prompt)
    else if (/^[0-9a-f]{64}$/.test(input.codexPromptHash)) event.codexPromptHash = input.codexPromptHash
  } else if (kind === 'PreToolUse' || kind === 'PostToolUse') {
    event.tool_use_id = nameOf(input.tool_use_id)
    if (!event.tool_use_id) throw new Error('Missing Codex tool identity')
    event.tool_name = toolName(input.tool_name)
    const files = filesFor(root, event.tool_name, input.tool_input)
    if (event.tool_name === 'apply_patch') {
      event.tool_input = {input: files.map(file => '*** Update File: ' + file).join('\n')}
    } else if (files.length) event.tool_input = {file_path:files[0]}
    else if (event.tool_name === 'bash') {
      const runner = commandRunner(input.tool_input?.command ?? input.tool_input?.cmd)
      if (runner) event.tool_input = {command:runners[runner]}
    }
    if (kind === 'PostToolUse') {
      event.tool_response = responseFacts(input.tool_response)
      if (!event.tool_response.isError && !event.tool_response.exit_code && input.status!=='failed') {
        const signals = signalsFor(input,event.tool_name)
        if (signals.length) event.codexSignals = signals
      }
    }
  } else if (kind === 'PreModelRequest' || kind === 'PostModelRequest') {
    event.model = nameOf(input.model)
    const usage = input.token_usage
    event.token_usage = {input_tokens:natural(usage?.input_tokens),output_tokens:natural(usage?.output_tokens)}
  } else if (kind === 'SubagentStart' || kind === 'SubagentStop') {
    if (!event.agent_id || event.agent_id === event.session_id) throw new Error('Invalid subagent identity')
    event.agent_type = nameOf(input.agent_type) ?? 'subagent'
  }
  if (['completed','failed','cancelled','error','aborted','interrupted','blocked'].includes(input.status)) event.status = input.status
  return event
}

function database(root, directory) {
  if (!isAbsolute(directory) || !isAbsolute(root) || root === dirname(root) ||
      root === homedir() || !statSync(root).isDirectory()) throw new Error('Select a local project directory')
  const outside = relative(root, directory)
  if (outside !== '..' && !outside.startsWith('..' + sep) && !isAbsolute(outside))
    throw new Error('Keep Codex Graph Map state outside the project')
  mkdirSync(directory, {recursive:true, mode:0o700})
  const info = lstatSync(directory)
  if (!info.isDirectory() || realpathSync(directory) !== resolve(directory) || info.uid !== process.getuid() || (info.mode & 0o022))
    throw new Error('Use a private Codex state directory')
  const path = join(directory, projectKey(root) + '.sqlite')
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1 || (file.mode & 0o077))
      throw new Error('Invalid Codex event log')
  } finally { closeSync(fd) }
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      PRAGMA busy_timeout=2000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, updated INTEGER, body TEXT);
      CREATE TABLE IF NOT EXISTS events (
        cursor INTEGER PRIMARY KEY, session TEXT, seq INTEGER, time INTEGER,
        type TEXT, data TEXT, key TEXT, source TEXT,
        UNIQUE(session,seq), UNIQUE(session,key)
      );
      CREATE INDEX IF NOT EXISTS by_type ON events(session,type,seq);
    `)
  } catch (error) { db.close(); throw error }
  return db
}

const readEvent = ({seq,time,type,data}) => ({seq,time,type,data:JSON.parse(data)})
const sessionView = ({id,status,updatedAt,parentSessionId,title,threadId,agentPreset,turn,turnId,turnSeq}) =>
  ({id,status,updatedAt,parentSessionId,title,threadId,agentPreset,turn,turnId,turnSeq})

function statusOf(event) {
  if (event.hook_event_name === 'Interrupt' || ['cancelled','aborted'].includes(event.status)) return 'aborted'
  if (event.hook_event_name === 'SessionEnd' || event.status === 'interrupted') return 'interrupted'
  if (['error','failed'].includes(event.status)) return 'error'
  return event.status === 'blocked' ? 'blocked' : 'completed'
}

export function createCodexEvents({root, stateDirectory = defaultStateDirectory()}) {
  root = realpathSync(root)
  const db = database(root, stateDirectory), source = randomUUID()
  const pending = new Map(), watchers = new Set()
  const get = db.prepare('SELECT body FROM sessions WHERE id=?')
  const save = db.prepare('INSERT INTO sessions VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated, body=excluded.body')
  const insert = db.prepare('INSERT INTO events(session,seq,time,type,data,key,source) VALUES(?,?,?,?,?,?,?)')
  const find = db.prepare('SELECT data FROM events WHERE session=? AND key=?')
  const page = db.prepare('SELECT seq,time,type,data FROM events WHERE session=? AND seq>=? AND seq<? ORDER BY seq')
  let closed = false
  function load(id) {
    const row = get.get(id)
    return row && JSON.parse(row.body)
  }
  const view = info => info && { ...sessionView(info), cwd:root }
  const session = id => view(load(id))
  const sessions = () => db.prepare('SELECT body FROM sessions ORDER BY updated DESC,rowid DESC').all().map(row=>view(JSON.parse(row.body)))
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE')
    try { const result = work(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  function ensure(id, options, time) {
    if (!validSessionId(id)) throw new Error('Invalid Codex session id')
    const info = load(id) ?? {id,status:'idle',updatedAt:time,seq:-1,turn:0,step:0}
    for (const key of ['parentSessionId','threadId','agentPreset']) {
      if (validSessionId(options[key])) info[key] = options[key]
    }
    if (typeof options.title === 'string') info.title = options.title.slice(0, 160)
    save.run(id,info.updatedAt,JSON.stringify(info))
    return info
  }
  function ensureSession(id, options = {}) {
    return transaction(() => view(ensure(id, options, Date.now())))
  }
  function required(id) {
    const info = load(id)
    if (!info) throw Object.assign(new Error('Unknown Codex conversation'), {code:'SESSION_QUERY_SESSION_NOT_FOUND'})
    return info
  }
  const sessionQuery = {
    // The local log holds only the identity and digest. An opted-in review
    // can match them against the original text in the project-bound thread.
    reviewTurn(id,seq) {
      const [start,message]=page.all(id,seq,seq+2).map(readEvent)
      if (start?.type!=='turn/start' || start.seq!==seq || message?.type!=='user/message' ||
          start.data.turn!==message.data.turn || !message.data.codexPromptHash) return
      return {threadId:required(id).threadId??id,turnId:start.data.turnId,
        matches:text=>typeof text==='string' && sha(text.trim())===message.data.codexPromptHash}
    },
    async listEvents(id) {
      return page.all(id,0,required(id).seq+1).map(readEvent)
    },
    async observeSession(id, {signal} = {}) {
      signal?.throwIfAborted()
      const info = required(id), cursor = info.seq
      const turnOutline = db.prepare("SELECT seq,data FROM events WHERE session=? AND type='turn/start' AND seq<=? ORDER BY seq")
        .all(id,cursor).map(({seq,data}) => {
          const {turn,turnId} = JSON.parse(data)
          return {seq,turn,turnId,prompt:''}
        })
      return {
        cursor, header:{id,cwd:root,agentPreset:info.agentPreset},
        projections:{values:{turnOutline,workingDirectory:root}},
        data:{async readEvents(from,until) {
          signal?.throwIfAborted()
          return page.all(id,from,Math.min(cursor+1,until)).map(readEvent)
        }},
        [Symbol.dispose]() {},
      }
    },
  }

  function store(input, origin, time = Date.now()) {
    const rows = []
    const {hook_event_name:kind, session_id:id, agent_id:childId} = input
    const childHook = kind === 'SubagentStart' || kind === 'SubagentStop'
    const actor = !childHook && childId && load(childId)?.parentSessionId === id ? childId : id
    const info = ensure(actor,{},time)
    function add(owner,type,data,key=null) {
      const event = {seq:++owner.seq,time,type,data:{turn:owner.turn,...data}}
      owner.updatedAt = time
      insert.run(owner.id,event.seq,time,type,JSON.stringify(event.data),key,origin)
      rows.push({session:owner.id,...event})
    }
    function finish(owner,kind) {
      if (owner.status !== 'running') return
      owner.status = kind
      delete owner.edits
      delete owner.workerTurn
      // Workbench turns open before the App Server assigns its own ID.
      // Index that second ID too, so importing the thread cannot replay it.
      const remote=input.remoteTurnId
      const alias=remote && !find.get(owner.id,'turn:'+remote) ? 'turn:'+remote : null
      add(owner,'turn/end',{reason:{kind}},alias)
    }
    function start(owner,turnId) {
      if (owner.turnId === turnId || find.get(owner.id,'turn:'+turnId)) return
      finish(owner,'interrupted')
      owner.turnId = turnId
      owner.turn++
      owner.step = 0
      owner.status = 'running'
      delete owner.launchCall
      add(owner,'turn/start',{turnId},'turn:'+turnId)
      owner.turnSeq = owner.seq
      if (input.codexPromptHash) add(owner,'user/message',{source:{kind:'user'},codexPromptHash:input.codexPromptHash})
    }
    if (kind === 'SessionStart') return rows
    // SubagentStart carries the parent's turn. The first hook running inside
    // the worker may instead identify its own turn. Both refer to the branch
    // just opened, so retain the branch's original cursor and step sequence.
    if (!childHook && info.runId && info.status==='running' && input.turn_id) {
      info.workerTurn ??= input.turn_id
      if (info.workerTurn===input.turn_id) input.turn_id=info.turnId
    }
    if (childHook) {
      const child = ensure(childId,{},time)
      if (kind === 'SubagentStart') {
        if (child.runId || child.parentSessionId && child.parentSessionId !== id) return rows
        if (info.status !== 'running') start(info,input.turn_id ?? randomUUID())
        child.parentSessionId = id
        child.runId = randomUUID()
        child.parentCall = info.launchCall ?? 'child-'+child.runId
        if (!info.launchCall) add(info,'tool/call',{name:'subagent',callId:child.parentCall,step:info.step})
        child.syntheticCall = !info.launchCall
        delete info.launchCall
        add(info,'subagent/catalog',{version:3,name:input.agent_type,childId,runId:child.runId,callId:child.parentCall})
        start(child,input.turn_id ?? child.runId)
      } else {
        if (child.parentSessionId !== id || !child.runId) return rows
        const status = statusOf(input)
        finish(child,status)
        add(info,'subagent/end',{childId,runId:child.runId,stopReason:status})
        if (child.syntheticCall) add(info,'tool/result',{name:'subagent',step:info.step,message:{source:{callId:child.parentCall},isError:status!=='completed'}})
        delete child.runId
      }
      save.run(child.id,child.updatedAt,JSON.stringify(child))
    } else if (kind === 'SessionEnd' || kind === 'Stop' || kind === 'Interrupt') {
      if (!input.turn_id || input.turn_id === info.turnId) finish(info,statusOf(input))
    } else {
      const turnId = input.turn_id ?? (info.status === 'running' ? info.turnId : randomUUID())
      if (kind === 'UserPromptSubmit' || info.status !== 'running') start(info,turnId)
      if (info.status !== 'running' || info.turnId !== turnId) return rows
      if (kind === 'PreModelRequest') {
        add(info,'step/start',{step:++info.step})
        add(info,'request/context',{step:info.step,model:input.model})
      } else if (kind === 'PostModelRequest') {
        const usage=input.token_usage
        add(info,'assistant/message',{step:info.step,interrupted:input.status !== 'completed',
          message:{source:{model:input.model}},usage:{inputTokens:usage?.input_tokens,outputTokens:usage?.output_tokens}})
      } else if (kind === 'PreToolUse' || kind === 'PostToolUse') {
        const name = input.tool_name, callId = input.tool_use_id, args = input.tool_input ?? {}
        const key = info.turn+':'+callId
        const prior = find.get(info.id,'call:'+key)
        if (!prior) {
          add(info,'tool/call',{name,callId,step:info.step,arguments:JSON.stringify(args)},'call:'+key)
          if (name === 'subagent') info.launchCall = callId
          if (kind==='PreToolUse' && writers.has(name)) {
            const paths=filesFor(root,name,args)
            info.edits ??= {}
            info.edits[key]=paths.map(path=>[path,revision(root,path)]).filter(([,before])=>before!==undefined)
          }
        }
        if (kind === 'PostToolUse' && !find.get(info.id,'result:'+key)) {
          const response=input.tool_response, step=prior ? JSON.parse(prior.data).step : info.step
          const exitCode=response.exit_code
          const isError=!!response.isError || !!exitCode || input.status==='failed'
          const observed=[]
          if (info.edits?.[key]) {
            if (!isError && writers.has(name)) for (const [path,before] of info.edits[key]) {
              const after=revision(root,path)
              if (after!==undefined && before!==after) observed.push(path)
            }
            delete info.edits[key]
          }
          add(info,'tool/result',{name,step,message:{source:{callId},isError},signals:input.codexSignals,observed,
            meta:{exitCode,path:args.file_path},runner:testRunner(args.command)},'result:'+key)
        }
      }
    }
    save.run(info.id,info.updatedAt,JSON.stringify(info))
    return rows
  }

  async function dispatch({session:id,...event},emit) {
    const {type,data}=event, info=session(id)
    const current={...info,header:{id,cwd:root,agentPreset:info.agentPreset}}
    const agent={id,session:current,status:info.status}
    const step={agent,turn:data.turn}
    if (type === 'turn/start') await emit('agent/status',{agent,status:'running'})
    if (type === 'turn/end') await emit('agent/turn-stopping',step)
    if (type === 'subagent/catalog') {
      const exec={agent,name:'subagent',callId:data.callId}
      await emit('tools/execute',exec,()=>emit('subagent/start',{
        id:data.childId,runId:data.runId,parentSessionId:id,local:true,provider:'codex',
      }))
    }
    if (type === 'tool/result') {
      for (const path of data.observed ?? []) {
        const absolute=join(root,path)
        await emit('fs/observed',{targetKey:absolute,displayPath:absolute},undefined,
          {agent,name:data.name,callId:data.message.source.callId})
      }
      for (const signal of data.signals ?? []) await emit('codex/module-signal',{
        sessionId:id,callId:data.message.source.callId,root,signal,codexEndedAt:event.time,
      })
    }
    await emit('session/event',current,event)
    if (type === 'turn/start') await emit('agent/pre-step',step,async()=>({kind:'enter'}))
    if (type === 'turn/end') await emit('agent/status',{agent,status:data.reason.kind})
    if (type === 'subagent/end') await emit('subagent/end',{
      id:data.childId,runId:data.runId,parentSessionId:id,stopReason:data.stopReason,
    })
    if (type === 'tool/result') {
      const exec={agent,name:data.name,callId:data.message.source.callId,codexEndedAt:event.time,
        arguments:{command:runners[data.runner]}}
      const exitCode=data.meta?.exitCode
      await emit('tools/result',exec,{
        isError:data.message.isError && !Number.isSafeInteger(exitCode),
        value:{kind:'foreground',exitCode,cwd:root},
      })
    }
  }

  // A review task can await child sessions from its own pre-step listener.
  // Never hold a SQLite transaction or a global dispatch lock across a hook.
  async function record(payload,emit) {
    const input=safeHook(payload,root)
    const id=input.session_id
    const work=(pending.get(id) ?? Promise.resolve()).catch(()=>{}).then(async()=>{
      const rows=transaction(()=>store(input,emit ? source : null))
      if (emit) for (const row of rows) await dispatch(row,emit)
      return session(id)
    })
    pending.set(id,work)
    try { return await work } finally { if (pending.get(id)===work) pending.delete(id) }
  }

  // A hook can fall back to writing the same project log if the localhost
  // listener is unreachable. Start at the current cursor, never replay old
  // project captures or imported app-server history on service startup.
  function watch(emit) {
    const next=db.prepare('SELECT * FROM events WHERE cursor>? ORDER BY cursor LIMIT 128')
    let cursor=db.prepare('SELECT coalesce(max(cursor),0) AS n FROM events').get().n
    let reading=false
    async function poll() {
      if (reading || closed) return
      reading=true
      try {
        for (const row of next.all(cursor)) {
          if (closed || !watchers.has(stop)) return
          cursor=row.cursor
          if (row.source!==source && row.source!=='history') await dispatch({session:row.session,...readEvent(row)},emit)
        }
      } finally { reading=false }
    }
    const timer=setInterval(()=>poll().catch(()=>{}),150)
    timer.unref()
    function stop() { clearInterval(timer); watchers.delete(stop) }
    watchers.add(stop)
    return stop
  }
  function close() {
    if (closed) return
    closed=true
    for (const stop of watchers) stop()
    db.close()
  }

  // thread/read may include entire messages, tool arguments and diff bodies.
  // Append unseen finished turns without renumbering existing graph cursors.
  // Never synthesize a stop for an active turn to make room for an import.
  function importThread(thread) {
    const base={cwd:thread.cwd,session_id:thread.id}
    safeHook({...base,hook_event_name:'SessionStart'},root)
    return transaction(()=>{
      if (load(thread.id)?.status==='running' || !Array.isArray(thread.turns)) return 0
      let imported=0
      for (const turn of thread.turns) {
        if (!validSessionId(turn.id) || !['completed','interrupted','failed'].includes(turn.status)) continue
        if (find.get(thread.id,'turn:'+turn.id)) continue
        const at=natural(turn.startedAt), end=natural(turn.completedAt)
        if (!at || !end || at>end || end>8640000000000) continue
        const items=Array.isArray(turn.items) ? turn.items : []
        const project=(hook_event_name,extra,time)=>store(safeHook({
          ...base,hook_event_name,turn_id:turn.id,...extra,
        },root),'history',time)
        const user=items.find(item=>item.type==='userMessage')
        project('UserPromptSubmit',{prompt:user?.content?.find(part=>part.type==='text')?.text},at*1000)
        for (const item of items) {
          if (!nameOf(item.id)) continue
          const tool={tool_use_id:item.id}
          if (item.type==='commandExecution') {
            tool.tool_name='bash'
            tool.tool_input={command:item.command}
          } else if (item.type==='fileChange' && Array.isArray(item.changes)) {
            tool.tool_name='apply_patch'
            tool.tool_input={input:item.changes.filter(change=>typeof change.path==='string' && !/[\r\n]/.test(change.path))
              .map(change=>'*** Update File: '+change.path).join('\n')}
          } else if (item.type==='mcpToolCall' || item.type==='dynamicToolCall') tool.tool_name=item.tool
          else continue
          const failed=['failed','declined','interrupted'].includes(item.status)
          project('PostToolUse',{...tool,tool_response:{exit_code:item.exitCode,isError:failed}},end*1000)
        }
        project('Stop',{status:turn.status},end*1000)
        imported++
      }
      return imported
    })
  }
  return {sessionQuery,agents:{get:session},session,sessions,ensureSession,record,watch,close,importThread}
}
