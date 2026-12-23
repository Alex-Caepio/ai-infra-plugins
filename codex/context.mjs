import { spawn } from 'node:child_process'
import { relative, isAbsolute, sep } from 'node:path'
import { resultFiles } from '../deepseek/graph-ui/trajectory.mjs'

// Only the shared test planner calls this service, after an approved repair.
// Run its fixed argument vectors under Codex. Never retry outside the sandbox.
export function testShell(root, codex = 'codex') {
  return {
    resolve(spec) { return spec },
    execute({command,workdir,env,timeoutMs,signal,stdoutMaxBytes}) {
      const dir = relative(root,workdir)
      if (isAbsolute(dir) || dir === '..' || dir.startsWith('..'+sep) || !/^[a-zA-Z0-9._/ -]+$/.test(command)) throw new Error('Invalid test plan.')
      const clean = Object.fromEntries(['PATH','HOME','CODEX_HOME','LANG','TMPDIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
      const argv = [codex,'sandbox','-C',workdir,'--permission-profile',':workspace','--',...command.split(' ')]
      // On Linux, spawn's "pipe" uses Unix sockets. Node inside Codex can exit
      // with code 0 but write nothing to those sockets. Forward ordinary pipes
      // to the bounded readers below. The entire Codex command stays in argv.
      if (process.platform === 'linux')
        argv.unshift('/bin/bash','-c','exec "$@" > >(/bin/cat) 2> >(/bin/cat >&2)','graph-map-tests')
      const child = spawn(argv[0],argv.slice(1),{
        cwd:workdir,env:{...clean,...env,AI_INFRA_INTERNAL_CODEX:'1'},stdio:['ignore','pipe','pipe'],detached:true,
      })
      let timedOut = false
      const log = stream => {
        const output = {text:''}
        stream.setEncoding('utf8').on('data', chunk => {output.text=(output.text+chunk).slice(-stdoutMaxBytes)})
        return output
      }
      const stdout = log(child.stdout), stderr = log(child.stderr)
      const stop = () => { if(child.pid)try {process.kill(-child.pid,'SIGKILL')} catch {} }
      const timer = setTimeout(()=>{timedOut=true;stop()},timeoutMs)
      signal.addEventListener('abort',stop,{once:true})
      const pending = new Promise((resolve,reject) => {
        child.once('error',reject)
        child.once('close',(exitCode,term)=>resolve({exitCode,signal:term,stdout,stderr,timedOut,aborted:signal.aborted,
          sandbox:{denied:/bwrap:|sandbox denied|failed to install|error: unexpected argument|failed to apply sandbox/i.test(stderr.text)}}))
      }).finally(()=>{clearTimeout(timer);signal.removeEventListener('abort',stop)})
      return {result:()=>pending}
    },
  }
}

export function createContext(root,events,command) {
  const routes = new Map(), services = new Map(), listeners = new Map(), effects = []
  const ctx = {
    sessionQuery:events.sessionQuery,logger:{warn:console.warn},
    get:name=>services.get(name),
    provide(name,service) { services.set(name,service) },
    effect(start) { effects.push(start()) },
    on(name,listener) {
      if (!listeners.has(name)) listeners.set(name,new Set())
      const group=listeners.get(name)
      group.add(listener)
      return ()=>group.delete(listener)
    },
    webServer:{register({path,kind,auth,handler}) {
      if (auth!=='required'||kind!=='prefix'||routes.has(path)) throw new Error('Unexpected workbench route.')
      routes.set(path,handler)
      return ()=>routes.delete(path)
    }},
  }
  ctx.provide('agents',events.agents)
  ctx.provide('shell',testShell(root,command))
  ctx.on('codex/module-signal',fact=>ctx.get('aiInfraGraphMap')?.recordSignal(fact))

  async function emit(name,...args) {
    const chain = Array.from(listeners.get(name)??[])
    if (name==='agent/pre-step'||name==='tools/execute') {
      const [input,terminal=async()=>({kind:'enter'})] = args
      const next = chain.reduceRight((then,listener)=>()=>listener(input,then),terminal)
      return next()
    }
    for (const listener of chain) await listener(...args)
  }
  async function close() {
    for(const dispose of effects.reverse()) await dispose?.()
    listeners.clear()
  }
  return {ctx,emit,routes,close}
}

// Send only display metadata to the browser. Calls and outcomes are correlated
// by tool identity within a turn, including pending and non-mutating tools.
export async function trajectory(events,sessionId,root) {
  const actions=[], open=new Map()
  for (const {type,time,data} of await events.sessionQuery.listEvents(sessionId)) {
    if(type==='tool/call') {
      const action={sessionId,callId:data.callId,tool:data.name,startedAt:time,turn:data.turn,
        step:data.step,status:'running',files:[],timingOnly:true}
      actions.push(action)
      open.set(data.callId,{action,call:data})
    } else if(type==='tool/result') {
      const id=data.message?.source?.callId, match=open.get(id)
      if (!match) continue
      const {action,call}=match
      action.endedAt=time
      action.status=data.message?.isError?'failed':'completed'
      action.files=resultFiles(root,call,data)
      action.timingOnly=!action.files.length
      open.delete(id)
    } else if(type==='turn/end') {
      for(const {action} of open.values()) Object.assign(action,{status:'interrupted',endedAt:time})
      open.clear()
    }
  }
  return {actions}
}
