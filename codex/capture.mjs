#!/usr/bin/env node
// Codex command hook. No prompt, response body or shell argument is copied to
// the listener, log, diagnostic output or hook response.
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { createCodexEvents, descriptorPath, safeHook } from './events.mjs'

async function send(root,payload) {
  let fd
  try {
    fd=openSync(descriptorPath(root),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    const stat=fstatSync(fd)
    if (!stat.isFile() || stat.uid!==process.getuid() || (stat.mode&0o077) || stat.nlink!==1 || stat.size>4096) return false
    const {origin,secret,pid}=JSON.parse(readFileSync(fd,'utf8'))
    if (typeof origin!=='string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) ||
        typeof secret!=='string' || !/^[a-zA-Z0-9_-]{24,256}$/.test(secret) ||
        !Number.isSafeInteger(pid) || pid<=0) return false
    process.kill(pid,0)
    const result=await fetch(origin+'/api/codex/hook',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),
      headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
      body:JSON.stringify(payload),
    })
    await result.body?.cancel()
    return result.status===200
  } catch { return false }
  finally { if (fd!==undefined) closeSync(fd) }
}

async function capture() {
  if (process.env.AI_INFRA_INTERNAL_CODEX==='1' || process.env.AI_INFRA_CODEX_INTERNAL==='1') return
  const chunks=[]
  let bytes=0
  for await (const chunk of process.stdin) {
    bytes+=chunk.length
    if (bytes>8*1024*1024) return
    chunks.push(chunk)
  }
  const input=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const root=realpathSync(input.cwd)
  const payload=safeHook(input,root)
  if (await send(root,payload)) return
  const events=createCodexEvents({root})
  try { await events.record(payload) }
  finally { events.close() }
}

// An unavailable or untrusted state location must never block a Codex task.
await capture().catch(()=>{})
console.log('{}')
