'use strict'
// Explicit Node test preload. The workbench publishes only the current test's
// W3C parent and allowed local origins. No control token or source is needed.
const { createHash } = require('node:crypto')
const { readFileSync, realpathSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

function tracePath(directory,root,sessionId) {
  const name=createHash('sha256').update(root+'\0'+sessionId).digest('hex')
  return join(directory,'test-'+name+'.json')
}

function preload() {
  const sessionId=process.env.CODEX_THREAD_ID
  if(!sessionId)return
  const directory=process.env.GRAPH_MAP_CODEX_STATE || join(process.env.XDG_STATE_HOME||join(homedir(),'.local/state'),'ai-infra-codex')
  const file=tracePath(directory,realpathSync(process.cwd()),sessionId)
  const {parent,origins,expires,pid}=JSON.parse(readFileSync(file,'utf8'))
  if(!Number.isSafeInteger(expires)||expires<=Date.now()||!(pid>0))return
  process.kill(pid,0)
  process.env.DSH_GRAPH_MAP_TRACEPARENT=parent
  process.env.DSH_GRAPH_MAP_ORIGINS=origins
  require('../deepseek/graph-ui/telemetry-test.cjs')
}
module.exports={tracePath}
if(module.parent?.id==='internal/preload') {
  try { preload() } catch { /* Running without live capture is supported. */ }
}
