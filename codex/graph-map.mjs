#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { lstat, readFile, realpath, unlink } from 'node:fs/promises'
import { delimiter, dirname, resolve, isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { descriptorPath } from './events.mjs'
import { validSessionId } from '../deepseek/graph-ui/trajectory.mjs'

async function request(root,action,sessionId) {
  const filename=descriptorPath(root)
  let info
  try { info=await lstat(filename) }
  catch(error) { if(error.code==='ENOENT') return null; throw error }
  if(!info.isFile() || info.uid!==process.getuid() || (info.mode & 0o077) || info.nlink!==1 || info.size>4096)
    throw new Error('Invalid Graph Map state file.')
  const {origin,pid,secret}=JSON.parse(await readFile(filename,'utf8'))
  if(!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || !Number.isSafeInteger(pid) || pid<=0 || !/^[\w-]{43}$/.test(secret))
    throw new Error('Invalid Graph Map service descriptor.')
  try { process.kill(pid,0) }
  catch(error) {
    if(error.code!=='ESRCH') throw error
    if((await lstat(filename)).ino===info.ino) await unlink(filename)
    return null
  }
  const response=await fetch(origin+'/api/codex/'+action,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),
    headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({sessionId}),
  })
  if(!response.ok) throw new Error('The active Graph Map service rejected this request.')
  const result=await response.json()
  if(action==='ticket' && (!result.url?.startsWith(origin+'/open#') || result.root!==root)) throw new Error('Unexpected Graph Map response.')
  return result
}

async function start(root,port,sessionId) {
  // The graph outlives the short MCP tool call. Use IPC for readiness, never a
  // command argument, shared log or stdout for the local service credential.
  const args=[import.meta.filename,'--serve','--project',root,'--port',String(port)]
  if(sessionId)args.push('--session',sessionId)
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('GIT_') && name!=='CODEX_THREAD_ID'))
  env.PATH=[dirname(process.execPath),env.PATH].filter(Boolean).join(delimiter)
  const child=spawn(process.execPath,args,{cwd:root,env,detached:true,stdio:['ignore','ignore','ignore','ipc']})
  try {
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child.kill();reject(new Error('Graph Map startup timed out.'))},20000)
      const done=error=>{clearTimeout(timer);if(error)reject(error);else resolve()}
      child.once('error',done)
      child.once('exit',()=>done(new Error('Graph Map could not start.')))
      child.once('message',({error})=>done(error?new Error(error):null))
    })
  } finally {
    if(child.connected) child.disconnect()
    child.unref()
  }
}

export async function openGraph({root,sessionId=process.env.CODEX_THREAD_ID,port=0}) {
  if(typeof root!=='string'||!isAbsolute(root)) throw new Error('Pass the absolute local project path.')
  root=await realpath(root)
  if(sessionId!==undefined&&!validSessionId(sessionId))throw new Error('Invalid Codex thread ID.')
  const existing=await request(root,'ticket',sessionId)
  if(existing)return existing
  let failure
  try { await start(root,port,sessionId) }
  catch(error) { failure=error }
  // Another simultaneous launch may have won the exclusive descriptor.
  const result=await request(root,'ticket',sessionId)
  if(!result)throw failure??new Error('Graph Map is unavailable.')
  return result
}

export async function stopGraph(root) {
  root=await realpath(root)
  const result=await request(root,'stop')
  if(!result)return {stopped:false}
  for(let i=0;i<100;i++) {
    try { await lstat(descriptorPath(root)) }
    catch(error) { if(error.code==='ENOENT')return result;throw error }
    await delay(50)
  }
  throw new Error('Graph Map is still stopping.')
}

async function main() {
  const {values}=parseArgs({options:{
    project:{type:'string'},session:{type:'string'},serve:{type:'boolean'},stop:{type:'boolean'},port:{type:'string'},help:{type:'boolean'},
  }})
  if(values.help)return console.log('node codex/graph-map.mjs [--project PATH] [--session THREAD_ID] [--port PORT] [--stop]')
  const root=resolve(values.project??'.'),sessionId=values.session,port=Number(values.port??0)
  if(!Number.isInteger(port)||port<0||port>65535)throw new Error('Invalid loopback port.')
  if(values.serve && process.send) {
    const {startWorkbench}=await import('./server.mjs')
    const workbench=await startWorkbench({root,sessionId,port})
    process.once('SIGINT',workbench.close)
    process.once('SIGTERM',workbench.close)
    process.send({ok:true})
  } else console.log(JSON.stringify(values.stop?await stopGraph(root):await openGraph({root,sessionId,port})))
}

if(import.meta.main)main().catch(error=>{
  if(process.send)process.send({error:error.message})
  else console.error(error.message)
  process.exitCode=1
})
