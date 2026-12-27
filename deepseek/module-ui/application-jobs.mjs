// The owner-local Workbench owns the worker lifecycle. Browser subscriptions
// only read persisted events and never control the process lifetime.
import { execFile, spawn } from 'node:child_process'
import { readApplicationDatabase, saveApplicationDatabase, readDefaultDeepSeek } from './provider.mjs'

const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(id)
const errorMessage='Не удалось обратиться к PostgreSQL. Проверьте подключение, зависимости и состояние запуска.'

function environment(root,url) {
  const env={AI_INFRA_ROOT:root,AI_INFRA_RESTRICT_ROOT:'1',AI_INFRA_APPLICATION_DATABASE_URL:url}
  for(const key of ['HOME','XDG_DATA_HOME','AI_INFRA_KB_MODEL_DIR','AI_INFRA_LAB_PYTHON'])if(process.env[key])env[key]=process.env[key]
  return env
}

function control(binary,root,url,request) {
  return new Promise((resolve,reject)=>{
    const child=execFile(binary,['application-db','--project',root],{cwd:'/',env:environment(root,url),timeout:30000,maxBuffer:4*1024*1024},(error,stdout)=>{
      if(error)return reject(new Error(errorMessage))
      try{resolve(JSON.parse(stdout))}catch{reject(new Error(errorMessage))}
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(JSON.stringify(request))
  })
}

const localMessages={
  LOCAL_POSTGRES_BIN:'Не найдены утилиты PostgreSQL подходящей версии. Установите PostgreSQL или укажите AI_INFRA_POSTGRES_BIN.',
  LOCAL_POSTGRES:'Не удалось запустить локальный PostgreSQL. Проверьте права на каталог данных или журнал сервера.',
}
function managedCommand(binary,root,action){
  const env={AI_INFRA_ROOT:root,AI_INFRA_RESTRICT_ROOT:'1'}
  for(const key of ['HOME','XDG_STATE_HOME','XDG_DATA_HOME','AI_INFRA_PGVECTOR_DIR','AI_INFRA_POSTGRES_BIN'])if(process.env[key])env[key]=process.env[key]
  return new Promise((resolve,reject)=>{
    execFile(binary,['application-postgres','--project',root,action],{cwd:'/',env,timeout:85000,maxBuffer:16384},(err,stdout,stderr)=>{
      if(err){
        let code='LOCAL_POSTGRES'
        try{const detail=JSON.parse(stderr);if(Object.hasOwn(localMessages,detail.code))code=detail.code}catch{}
        reject(Object.assign(new Error(localMessages[code]),{code}));return
      }
      try{resolve(JSON.parse(stdout))}catch{reject(Object.assign(new Error(localMessages.LOCAL_POSTGRES),{code:'LOCAL_POSTGRES'}))}
    })
  })
}

// Several workspace hosts share the same OS-user cluster. The native command
// serializes provisioning with an OS file lock. Cache only successful checks;
// a lost database invalidates the connection and the next tick starts it again.
function localDatabase(binary,root){
  let info,infoAt=0,ready,readyAt=0,statusRequest,ensureRequest
  async function status(){
    if(info&&Date.now()-infoAt<10000)return info
    statusRequest??=managedCommand(binary,root,'--status').then(result=>{info=result;infoAt=Date.now();return result}).finally(()=>{statusRequest=null})
    return statusRequest
  }
  async function ensure(create){
    if(ready&&Date.now()-readyAt<10000)return ready
    if(ensureRequest)return ensureRequest
    const current=await status()
    if(!current.exists&&!create)return null
    if(!current.available)throw Object.assign(new Error(localMessages.LOCAL_POSTGRES_BIN),{code:'LOCAL_POSTGRES_BIN'})
    ensureRequest??=managedCommand(binary,root,'--ensure').then(result=>{
      ready=result;readyAt=Date.now();info={exists:true,available:true,version:result.version};infoAt=readyAt
      return result
    }).finally(()=>{ensureRequest=null})
    return ensureRequest
  }
  function invalidate(){ready=null;readyAt=0;infoAt=0}
  return {status,ensure,invalidate}
}

export function createApplicationJobs(binary,root,projectPath,signal) {
  let checking=false,closed=false
  const local=localDatabase(binary,root)
  async function connection(create=false){
    const explicit=await readApplicationDatabase(root)
    if(explicit)return {url:explicit,managed:false}
    return local.ensure(create)
  }
  async function settings(){
    const explicit=await readApplicationDatabase(root)
    if(explicit)return {configured:true,ready:true,managed:false,environment:!!(process.env.AI_INFRA_APPLICATION_DATABASE_URL||process.env.AGENT_DATABASE_URL)}
    const info=await local.status()
    const ready=info.exists&&info.available?await local.ensure(false):null
    return {configured:info.available,ready:!!ready,managed:true,environment:false,version:info.version}
  }
  async function knowledge(inputs,requestSignal) {
    if(!['list','stage','build','search','contents','passages'].includes(inputs?.action))return {error:'Неизвестная операция базы знаний.'}
    try {
      const {url,managed}=await connection(true)
      const data=await new Promise((resolve,reject)=>{
        const child=execFile(binary,['application-knowledge','--project',root],{
          cwd:'/',env:environment(root,url),timeout:90000,maxBuffer:4*1024*1024,signal:requestSignal
        },(err,stdout,stderr)=>{
          if(err) {
            try{
              const info=JSON.parse(stderr)
              if(['KNOWLEDGE_BASE','LAB_PYTHON','INVALID_ARGUMENT'].includes(info.code))
                return reject(Object.assign(new Error(info.message),{code:'KNOWLEDGE_BASE'}))
            }catch{}
            return reject(new Error(errorMessage))
          }
          try{resolve(JSON.parse(stdout))}catch{reject(new Error(errorMessage))}
        })
        child.stdin.on('error',()=>{})
        child.stdin.end(JSON.stringify(inputs))
      })
      if(inputs.action==='list')data.managed=!!managed
      return {data}
    }catch(failure){
      local.invalidate()
      return {error:failure.code==='KNOWLEDGE_BASE'?failure.message:localMessages[failure.code]||errorMessage}
    }
  }
  const workers=new Map()
  async function block(url,project,run_id,reason) {
    try{await control(binary,root,url,{action:'block',project,run_id,reason})}catch{/* Connection may be interrupted. The job remains recoverable. */}
  }
  async function launch(url,job) {
    const options=job.request,id=options.run_id
    if(closed||workers.has(id)||!validId(id))return
    let project
    try{project=await projectPath(root,job.project)}catch{await block(url,job.project,id,'ApplicationUnavailable');return}
    if(closed||workers.has(id))return
    const request={...options,workspace:root}
    if(options.mode==='deepseek'){
      try{request.api_key=(await readDefaultDeepSeek(root)).api_key}catch{await block(url,project,id,'CredentialUnavailable');return}
    }
    if(closed||workers.has(id))return
    const child=spawn(binary,['application-durable-live','--project',project,'--cancel-stdin'],{cwd:'/',env:environment(root,url),detached:true,stdio:['pipe','pipe','pipe']})
    workers.set(id,child)
    let claimed=false,preflightFailure='',buffer=''
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      buffer+=chunk
      let i
      while((i=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,i);buffer=buffer.slice(i+1)
        try{
          const event=JSON.parse(line)
          if(event.type==='attempt_start')claimed=true
          if(!claimed&&event.type==='error'&&['ImportError','ModuleNotFoundError'].includes(event.code))preflightFailure='ApplicationPython'
        }catch{}
      }
      if(buffer.length>4*1024*1024)buffer=''
    })
    let stderr=''
    child.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-4096)})
    child.stdin.on('error',()=>{})
    child.on('error',()=>{})
    child.once('close',code=>{
      if(workers.get(id)===child)workers.delete(id)
      if(closed)return
      if(preflightFailure){void block(url,project,id,preflightFailure);return}
      if(code===0)return
      // A killed worker or a database outage remains queued/running. Only a
      // deterministic pre-execution validation failure blocks automatic retries.
      let reason
      try{reason={STALE_APPLICATION:'StaleApplication',APPLICATION_INCOMPLETE:'ApplicationUnavailable',APPLICATION_PYTHON:'ApplicationPython',LAB_PYTHON:'ApplicationPython',INVALID_ARGUMENT:'ApplicationUnavailable'}[JSON.parse(stderr).code]}catch{}
      if(reason)void block(url,project,id,reason)
    })
    child.stdin.write(JSON.stringify(request)+'\n')
  }
  async function tick() {
    if(checking||closed||workers.size>=2)return
    checking=true
    try{
      const database=await connection(false)
      if(!database||closed)return
      const {url}=database
      const {runs}=await control(binary,root,url,{action:'recoverable'})
      for(const row of runs){
        if(closed||workers.size>=2)break
        if(!workers.has(row.request.run_id))await launch(url,row)
      }
    }catch{local.invalidate()/* Retry when PostgreSQL or the configured environment becomes available. */}
    finally{checking=false}
  }
  const timer=setInterval(tick,2500);timer.unref?.();void tick()
  function dispose() {
    if(closed)return
    closed=true;clearInterval(timer)
    for(const child of workers.values()){
      child.stdin.end()
      const force=setTimeout(()=>{if(child.pid&&child.exitCode===null&&child.signalCode===null){try{process.kill(-child.pid,'SIGKILL')}catch{}}},3000)
      force.unref?.();child.once('close',()=>clearTimeout(force))
    }
  }
  signal.addEventListener('abort',dispose,{once:true})
  // A subscriber owns only this short-lived, read-only database process.
  // Keep the worker independent of the browser and let stdout.pipe apply
  // backpressure. Reconnect from the last complete page on any interruption.
  async function watch(project,inputs,requestSignal,res){
    const {run_id,after}=inputs
    if(!validId(run_id)||!Number.isSafeInteger(after)||after<0||
       Object.keys(inputs).some(k=>!['action','run_id','after'].includes(k)))return errorMessage
    const database=await connection(false)
    if(!database)return errorMessage
    if(requestSignal.aborted)return
    const child=spawn(binary,['application-db','--project',root],{
      cwd:'/',env:environment(root,database.url),detached:true,stdio:['pipe','pipe','ignore']
    })
    const cancel=AbortSignal.any([requestSignal,AbortSignal.timeout(45000)])
    const stop=()=>{
      if(child.pid&&child.exitCode===null&&child.signalCode===null){
        try{process.kill(-child.pid,'SIGTERM')}catch{/* Already exited. */}
      }
    }
    const closed=new Promise(resolve=>{
      child.once('error',()=>resolve(false))
      child.once('close',code=>resolve(code===0))
    })
    cancel.addEventListener('abort',stop,{once:true})
    child.stdin.on('error',()=>{})
    child.stdout.on('error',stop)
    child.stdin.end(JSON.stringify({action:'watch',project,run_id,after}))
    res.setHeader('content-type','application/x-ndjson; charset=utf-8')
    res.setHeader('cache-control','no-store, no-transform')
    res.setHeader('x-content-type-options','nosniff')
    res.setHeader('x-accel-buffering','no')
    child.stdout.pipe(res,{end:false})
    const ok=await closed
    cancel.removeEventListener('abort',stop)
    if(requestSignal.aborted||res.destroyed)return
    if(!ok&&!res.headersSent)return errorMessage
    res.end()
  }
  async function handle(project,inputs) {
    if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))return {error:'Проверьте параметры PostgreSQL.'}
    const {action}=inputs
    try{
      if(action==='settings')return {data:await settings()}
      if(action==='configure'){
        if(workers.size)return {error:'Дождитесь остановки активных запусков.'}
        if(Object.keys(inputs).some(k=>!['action','url'].includes(k)))return {error:'Проверьте строку подключения.'}
        await saveApplicationDatabase(root,inputs.url);void tick();return {data:{configured:true,ready:true,managed:false}}
      }
      if(!['submit','fork','list','events','pause','resume'].includes(action))return {error:'Неизвестная операция.'}
      // Do not initialize a new database just to display an empty history.
      // First durable submission initializes it, and existing clusters resume
      // automatically even before a browser opens the application.
      const database=await connection(action==='submit')
      if(!database)return action==='list'?{data:{runs:[]}}:{error:'История локального PostgreSQL ещё не создана.'}
      const {url}=database
      const request={...inputs,project}
      if(action==='submit'||action==='fork'){
        const options=action==='fork'?request:request.request
        if(!options||typeof options!=='object'||Array.isArray(options)||!validId(options.run_id)||options.trusted!==true||!['lab','deepseek'].includes(options.mode))return {error:'Проверьте параметры запуска.'}
        if(action==='fork'&&(!validId(options.child_id)||options.child_id===options.run_id||!validId(options.checkpoint_id)||
           !options.patch||typeof options.patch!=='object'||Array.isArray(options.patch)||Buffer.byteLength(JSON.stringify(options.patch))>256*1024))
          return {error:'Проверьте выбранный шаг и State новой ветки.'}
        if(options.mode==='deepseek'){
          if(options.confirmed!==true)return {error:'Подтвердите платный запуск DeepSeek.'}
          const settings=await readDefaultDeepSeek(root).catch(()=>null)
          if(!settings?.api_key)return {error:'Сохраните общий ключ DeepSeek в настройках LangGraph Builder.'}
          const {api_key}=settings
          if(JSON.stringify(options).includes(api_key))return {error:'Уберите ключ из входных данных.'}
        }
        if(JSON.stringify(options).includes(url))return {error:'Уберите строку подключения из данных запуска.'}
      }
      const result=await control(binary,root,url,request)
      if(action==='submit'||action==='resume'||action==='fork')void tick()
      return {data:result}
    }catch(failure){local.invalidate();return {error:localMessages[failure.code]||errorMessage}}
  }
  return {handle,knowledge,watch,dispose}
}
