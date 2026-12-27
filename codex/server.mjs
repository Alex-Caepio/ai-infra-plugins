import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { mountGraphView } from '../deepseek/graph-ui/host.mjs'
import { validSessionId } from '../deepseek/graph-ui/trajectory.mjs'
import { mountModuleViews } from '../deepseek/module-ui/host.mjs'
import { modules, visualCatalog } from '../deepseek/module-ui/catalog.mjs'
import { createCodexEvents, defaultStateDirectory, descriptorPath } from './events.mjs'
import { createContext, trajectory } from './context.mjs'
import { installNative } from './native.mjs'
import { installCorrelation } from './correlation.mjs'

const token = () => randomBytes(32).toString('base64url')
const web = join(import.meta.dirname,'web')
const files = new Map([['/',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/app.css',['app.css','text/css']]])
for (const name of ['lab.mjs', 'application.mjs', 'application-camera.mjs', 'application-follow.mjs', 'application-replay.mjs', 'application-rag.mjs', 'application-rag-inspector.mjs', 'architecture-catalog.mjs', 'architecture-explorer.mjs', 'architecture-runtime.mjs', 'flow.mjs', 'flow-debug.mjs', 'flow-state.mjs', 'flow-access.mjs', 'flow-changes.mjs', 'flow-sync.mjs', 'flow-preview.mjs', 'project-code.mjs', 'syntax.mjs', 'diagram.mjs', 'lessons.mjs', 'lab-style.mjs', 'builder-theme.mjs']) {
  files.set('/'+name, ['../../deepseek/module-ui/'+name, 'text/javascript'])
}
const prefix = '/api/codex/'
const catalog = visualCatalog(Object.keys(modules))
const signin = '<!doctype html><meta charset="utf-8"><title>Graph Map · Codex</title><p>Opening Graph Map…</p><script src="/sign-in.js"></script>'
const exchange = "const ticket=location.hash.slice(1);history.replaceState(null,'','/open');" +
  "fetch('/api/codex/sign-in',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ticket})})" +
  ".then(r=>r.json()).then(data=>{if(!data.sessionId)throw Error();location.replace('/?session='+encodeURIComponent(data.sessionId))})" +
  ".catch(()=>document.querySelector('p').textContent='This link expired. Ask Codex to open Graph Map again.')"

function send(res, status, data, mime='application/json') {
  res.writeHead(status,{'content-type':mime+'; charset=utf-8'})
  res.end(mime==='application/json'?JSON.stringify(data):data)
}
async function body(req) {
  if(req.headers['content-type']?.split(';')[0]!=='application/json') throw new Error('Expected JSON.')
  let size=0
  const chunks=[]
  for await (const chunk of req) {
    if((size+=chunk.length)>4*1024*1024) throw new Error('Request too large.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString())
}

export async function startWorkbench({root,sessionId,port=0,stateDirectory=defaultStateDirectory(),command=process.env.CODEX_CLI||'codex',args}) {
  root=await realpath(root)
  const descriptor=descriptorPath(root,stateDirectory)
  const events=createCodexEvents({root,stateDirectory})
  const host=createContext(root,events,command)
  const {ctx,emit,routes}=host
  const tickets = new Map(), secret=token(), browserKey=token()
  let origin,cookie,temporary,native,stopping,stopWatching
  function select(id) {
    if(id==null) id=events.sessions().find(s=>!s.parentSessionId)?.id??'codex-local'
    if(!validSessionId(id)) throw new Error('Invalid Codex conversation.')
    if(!events.session(id)) events.ensureSession(id,/^[a-f0-9-]{36}$/i.test(id)?{threadId:id}:{})
    return id
  }
  function ticket(id) {
    const selected=select(id)
    const key=token()
    for(const [key,item] of tickets) if(item.expires<Date.now()) tickets.delete(key)
    if(tickets.size>=64)tickets.delete(tickets.keys().next().value)
    tickets.set(key,{sessionId:selected,expires:Date.now()+15*60*1000})
    return {url:origin+'/open#'+key,sessionId:selected,root}
  }
  const server=createServer((req,res)=>{
    res.setHeader('cache-control','no-store')
    res.setHeader('referrer-policy','no-referrer')
    res.setHeader('x-content-type-options','nosniff')
    res.setHeader('content-security-policy',"default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
    handle(req,res).catch(error=>{
      if(!res.headersSent)send(res,400,{error:error instanceof SyntaxError?'Invalid JSON.':error.message.slice(0,400)})
      else res.destroy()
    })
  })
  async function handle(req,res) {
    const deny = () => send(res,403,{error:'Open Graph Map from Codex for this project.'})
    if(!origin || 'http://'+req.headers.host!==origin || !req.url.startsWith('/') || req.url.startsWith('//')) return deny()
    const {pathname:path,searchParams:query,origin:target}=new URL(req.url,origin)
    const get=req.method==='GET',post=req.method==='POST'
    if(target!==origin || req.headers.origin && req.headers.origin!==origin) return deny()
    if(get && path==='/open')return send(res,200,signin,'text/html')
    if(get && path==='/sign-in.js')return send(res,200,exchange,'text/javascript')
    const action=path.startsWith(prefix)?path.slice(prefix.length):null
    if(post && req.headers.authorization==='Bearer '+secret && !req.headers.origin) {
      if(action==='ticket')return send(res,200,ticket((await body(req)).sessionId))
      if(action==='hook') {
        await events.record(await body(req),emit)
        return send(res,200,{ok:true})
      }
      if(action==='stop') {
        res.once('finish',()=>void close())
        return send(res,200,{stopped:true})
      }
    }
    const site=req.headers['sec-fetch-site']
    if(site && site!=='same-origin' && site!=='none' || !get && req.method!=='HEAD' && (!post || req.headers.origin!==origin))return deny()
    if(post && action==='sign-in') {
      const {ticket:key}=await body(req)
      const entry=tickets.get(key)
      tickets.delete(key)
      if(!entry||entry.expires<Date.now())return deny()
      res.setHeader('set-cookie',cookie+'; HttpOnly; SameSite=Strict; Path=/')
      return send(res,200,{sessionId:entry.sessionId})
    }
    if(!req.headers.cookie?.split(/;\s*/).includes(cookie))return deny()
    if(get && files.has(path)) {
      const [filename,mime]=files.get(path)
      return send(res,200,await readFile(join(web,filename)),mime)
    }
    if(action) {
      if(get && action==='state')return send(res,200,{root,sessionId,sessions:events.sessions(),modules:catalog})
      if(get && ['trajectory','chat'].includes(action)) {
        const id=query.get('sessionId')
        if(!validSessionId(id)||!events.session(id))return deny()
        return send(res,200,action==='chat'?await native.chat(id):await trajectory(events,id,root))
      }
      if(post && req.headers['x-ai-infra-view']==='1') {
        if(action==='import')return send(res,200,await native.importThread((await body(req)).threadId))
        if(action==='ask') {
          const {sessionId:id,prompt}=await body(req)
          if(!validSessionId(id)||!events.session(id))return deny()
          return send(res,200,await native.ask({sessionId:id,prompt}))
        }
      }
    }
    for(const [prefix,handler] of routes) if(path.startsWith(prefix+'/')) {
      return handler(req,res,{principal:{kind:'owner'}})
    }
    send(res,404,{error:'Unknown route.'})
  }

  function close() {
    return stopping ??= (async()=>{
      stopWatching?.()
      server.close()
      server.closeAllConnections()
      try {
        if(JSON.parse(await readFile(descriptor,'utf8')).secret===secret)await unlink(descriptor)
      } catch { /* No descriptor if startup failed. */ }
      try { await host.close() }
      finally {
        await native?.close()
        events.close()
        if(temporary)await rm(temporary,{recursive:true,force:true})
      }
    })()
  }
  try {
    sessionId=select(sessionId)
    let assets=join(import.meta.dirname,'../deepseek/graph-ui')
    let binDir=join(import.meta.dirname,'../bin')
    if(!existsSync(join(assets,'index.html'))) {
      temporary=await mkdtemp(join(stateDirectory,'assets-'))
      assets=join(temporary,'web')
      const {stageGraphAssets}=await import('../deepseek/graph-assets.mjs')
      stageGraphAssets(assets,{codex:true})
      binDir=join(import.meta.dirname,'../plugins/ai-infra-mod/bin')
    }
    installCorrelation(ctx,root,stateDirectory)
    native=await installNative(ctx,{root,events,emit,command,args})
    mountGraphView(ctx,{binary:join(binDir,'graph-map'),assets})
    mountModuleViews(ctx,{root,binDir,ids:Object.keys(modules)})
    stopWatching=events.watch(emit)
    server.listen(port,'127.0.0.1')
    await once(server,'listening')
    origin='http://127.0.0.1:'+server.address().port
    cookie='gm_'+server.address().port+'='+browserKey
    await writeFile(descriptor,JSON.stringify({origin,secret,sessionId,pid:process.pid}),{mode:0o600,flag:'wx'})
    return {origin,ticket,close}
  } catch(error) {
    await close()
    throw error
  }
}
