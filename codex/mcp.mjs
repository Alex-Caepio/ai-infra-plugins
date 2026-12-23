#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { openGraph } from './graph-map.mjs'

const tool={
  name:'graph_map_open',
  description:'Open or reconnect to Graph Map for the selected local Codex workspace. Returns a private, single-use link for the user. No model request is sent.',
  inputSchema:{type:'object',properties:{
    project:{type:'string',description:'Absolute local path of the project currently selected in Codex.'},
    sessionId:{type:'string',description:'Current Codex thread UUID, if available.'},
  },required:['project'],additionalProperties:false},
}

async function respond({method,id,params}) {
  if(id===undefined)return
  const send=message=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...message})+'\n')
  if(method==='initialize')return send({result:{
    protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'graph-map-codex',version:'1.0.0'},
  }})
  if(method==='ping')return send({result:{}})
  if(method==='tools/list')return send({result:{tools:[tool]}})
  if(method!=='tools/call')return send({error:{code:-32601,message:'Unknown method.'}})
  if(params?.name!==tool.name)return send({error:{code:-32602,message:'Unknown tool.'}})
  try {
    const {project,sessionId}=params.arguments??{}
    const data=await openGraph({root:project,sessionId})
    send({result:{content:[{type:'text',text:JSON.stringify(data)}]}})
  } catch(error) {
    send({result:{isError:true,content:[{type:'text',text:error.message}]}})
  }
}

for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  try { await respond(JSON.parse(line)) }
  catch { process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid MCP request.'}})+'\n') }
}
