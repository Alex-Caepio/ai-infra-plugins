import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { detectTelemetryProject } from '../graph-ui/telemetry-plan.mjs'
import { createTelemetryLauncher } from '../graph-ui/telemetry-launch.mjs'
import { createRuntimeTraceRegistry } from '../graph-ui/runtime-traces.mjs'

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'graph-auto-otel-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  for (const [file, contents] of Object.entries(files)) {
    const target = join(root,file)
    await mkdir(join(target,'..'),{recursive:true})
    await writeFile(target,contents)
  }
  return root
}

test('Detects a Nuxt, Symfony, Doctrine and MySQL compose project without evaluating configuration', async t => {
  const root = await fixture(t,{
    'package.json': JSON.stringify({name:'web',dependencies:{nuxt:'^4',typescript:'^5'},scripts:{dev:'nuxt dev --dotenv .env.local'}}),
    'composer.json': JSON.stringify({require:{'symfony/framework-bundle':'^7','doctrine/dbal':'^3'}}),
    'public/index.php':'<?php echo "ok";', 'vendor/autoload.php':'<?php',
    'docker-compose.yml':'services:\n  example-web:\n    ports:\n      - "8082:8080"\n  example-db:\n    image: mysql:8.4\n',
    '.ddev/config.yaml':'type: symfony\n',
    'node_modules/unrelated/package.json':JSON.stringify({dependencies:{fastify:'1'}}),
  })
  const plan=await detectTelemetryProject(root)
  const technology=plan.technologies.map(item=>item.name)
  for(const name of ['Nuxt','Symfony','Doctrine DBAL','MySQL','Docker Compose','DDEV','TypeScript']) assert.ok(technology.includes(name),name)
  assert.ok(!technology.includes('Fastify'))
  const php=plan.services.find(service=>service.kind==='php')
  assert.equal(php.port,8082)
  assert.ok(plan.origins.includes('http://127.0.0.1:8082'))
  assert.ok(plan.containers)
})

async function freePort() {
  const server=createServer()
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const number=server.address().port
  await new Promise(resolve=>server.close(resolve))
  return number
}
async function waitFor(fn, timeout=10000) {
  const until=Date.now()+timeout
  while(Date.now()<until) {
    try { const result=await fn();if(result)return result } catch {}
    await new Promise(resolve=>setTimeout(resolve,80))
  }
  assert.fail('Timed out waiting for the instrumented service')
}

test('Automatic launch propagates OTLP context from an untouched Node app to PHP and observes SQLite', async t => {
  const phpPort=await freePort(), nodePort=await freePort()
  const root=await fixture(t,{
    'package.json':JSON.stringify({name:'client',scripts:{start:'node server.js'}}),
    'server.js':`const {createServer}=require('node:http');const {DatabaseSync}=require('node:sqlite');
const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE orders (id INT);INSERT INTO orders VALUES (7)');
createServer(async(req,res)=>{const row=db.prepare('SELECT * FROM orders').get();const remote=await fetch('http://127.0.0.1:${phpPort}/orders');res.end(JSON.stringify({id:row.id,remote:await remote.text()}));}).listen(Number(process.env.PORT),'127.0.0.1');`,
    'backend/composer.json':JSON.stringify({require:{'symfony/framework-bundle':'^7'}}),
    'backend/vendor/autoload.php':'<?php',
    'backend/public/index.php':'<?php http_response_code(200); echo "php result";',
  })
  const actual=await detectTelemetryProject(root)
  const php=actual.services.find(service=>service.kind==='php'), node=actual.services.find(service=>service.kind==='node')
  if(!php.command){t.skip('PHP is unavailable');return}
  php.port=phpPort;node.port=nodePort
  actual.origins=[`http://127.0.0.1:${phpPort}`,`http://127.0.0.1:${nodePort}`]
  const registry=createRuntimeTraceRegistry(), launcher=createTelemetryLauncher({detect:async()=>actual})
  t.after(async()=>{await launcher.dispose();await registry.dispose()})
  const capture=await registry.start('project',root,{origins:actual.origins})
  const ready=await launcher.prepare('project',root,capture.connection)
  assert.equal(ready.ready,true)
  await launcher.launch('project',root,php.id)
  await waitFor(async()=>{const r=await fetch(`http://127.0.0.1:${phpPort}/warmup`);return r.ok})
  await launcher.launch('project',root,node.id)
  await waitFor(async()=>{const r=await fetch(`http://127.0.0.1:${nodePort}/orders`);return r.ok})
  const flow=await waitFor(async()=>{
    for (const trace of registry.status('project').traces) {
      if(trace.span_count>=4){
        const flow=await registry.flow('project',trace.id)
        if(flow.nodes.some(n=>n.kind==='database')&&flow.nodes.some(n=>n.runtime.service?.includes('Symfony')))return flow
      }
    }
  })
  assert.equal(flow.trace.missing_parents,0)
  assert.ok(flow.nodes.some(n=>n.kind==='database'&&n.name==='SQL SELECT'))
  assert.ok(flow.edges.some(e=>e.kind==='api'))
  assert.ok(flow.edges.every(e=>e.confidence==='OBSERVED'))
  const info=await launcher.status('project',root)
  assert.ok(info.services.every(service=>service.state==='running'))
  launcher.stopCapture('project')
  assert.ok((await launcher.status('project',root)).services.every(service=>service.restartNeeded))
})

test('Python development launcher automatically traces HTTP and SQLite', async t => {
  const port = await freePort()
  const root = await fixture(t, {
    'requirements.txt': '',
    'server.py': `import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import sqlite3
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        db = sqlite3.connect(':memory:')
        db.execute('CREATE TABLE orders (id INT)')
        row = db.execute('SELECT * FROM orders').fetchall()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(str(row).encode())
ThreadingHTTPServer(('127.0.0.1', int(os.environ['PORT'])), Handler).serve_forever()
`,
  })
  const plan = await detectTelemetryProject(root)
  const service = plan.services.find(item => item.kind === 'python')
  if (!service?.command) { t.skip('Python interpreter unavailable'); return }
  service.port = port; plan.origins = [`http://127.0.0.1:${port}`]
  const registry = createRuntimeTraceRegistry(), launcher = createTelemetryLauncher({ detect: async () => plan })
  t.after(async () => { await launcher.dispose(); await registry.dispose() })
  const capture = await registry.start('python', root, { origins: plan.origins })
  await launcher.prepare('python', root, capture.connection)
  await launcher.launch('python', root, service.id)
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/orders`)).ok)
  const flow = await waitFor(async () => {
    for (const trace of registry.status('python').traces) {
      if (trace.span_count < 3) continue
      const flow = await registry.flow('python', trace.id)
      if (flow.nodes.some(node => node.kind === 'database')) return flow
    }
  })
  assert.equal(flow.trace.missing_parents, 0)
  assert.ok(flow.nodes.some(node => node.kind === 'database' && node.name === 'SQL SELECT'))
})
