import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { queryCodeIndex } from '../graph-ui/code-index.mjs'
import { codeLineKey, groupNetwork, lineNeighborhood } from '../graph-ui/inline-network.js'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'graph code '))
  const root = join(directory, 'project'), id = 'aabbccddeeff0011'
  const storage = join(directory, 'state')
  const previous = process.env.GRAPH_MAP_STATE
  process.env.GRAPH_MAP_STATE = storage
  t.after(() => {
    if (previous === undefined) delete process.env.GRAPH_MAP_STATE
    else process.env.GRAPH_MAP_STATE = previous
    rmSync(directory, { recursive: true, force: true })
  })
  const graph = join(storage, 'graphs', id)
  mkdirSync(graph, { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  const db = new DatabaseSync(join(graph, 'graph_ir.sqlite3'))
  t.after(() => db.close())
  db.exec('CREATE TABLE ir_meta(key TEXT PRIMARY KEY, value TEXT);' +
    'CREATE TABLE ir_symbols(file_path TEXT,symbol_id TEXT,kind TEXT,name TEXT,parent_name TEXT,signature TEXT,start_line INTEGER,end_line INTEGER);' +
    'CREATE TABLE ir_edges(source_file TEXT,source_symbol TEXT,target_file TEXT,target_symbol TEXT,relation TEXT,context TEXT,line INTEGER,confidence TEXT);' +
    'CREATE TABLE ir_file_extractions(file_path TEXT PRIMARY KEY, summary_json TEXT);')
  db.prepare("INSERT INTO ir_meta VALUES('workspace_root', ?)").run(root)
  const addSymbol = db.prepare('INSERT INTO ir_symbols VALUES(?,?,?,?,?,?,?,?)')
  const addEdge = db.prepare('INSERT INTO ir_edges VALUES(?,?,?,?,?,?,?,?)')
  function symbol(type, name, line, kind = 'method') {
    const file = 'src/' + type + '.php'
    const id = 'live:' + kind + ':' + file + ':' + (type === name ? type : type + '::' + name)
    addSymbol.run(file, id, kind, name, type === name ? null : type, name, line, line + 8)
    return id
  }
  function edge(type, source, target, label, line, relation = 'calls', context = 'method') {
    addEdge.run('src/' + type + '.php', source, 'src/' + target + '.php', label, relation, context, line, 'EXTRACTED')
  }
  return { db, root, id, symbol, edge, query: params => queryCodeIndex({ root, id }, params) }
}

test('Code View resolves PHP class keys, direct methods, inherited Composer methods and source lines', async t => {
  const { db, root, symbol, edge, query } = fixture(t)
  const kernel = symbol('Kernel', 'Kernel', 10, 'class')
  symbol('Kernel', 'route', 15)
  edge('Kernel', kernel, 'Kernel', 'BaseKernel', 10, 'extends', 'inheritance')
  edge('index', null, 'Kernel', 'Kernel', 1, 'imports', 'import')
  edge('index', null, 'Kernel', 'Kernel', 2, 'calls', 'constructor')
  edge('index', null, 'Kernel', 'Kernel::handle', 3)
  edge('index', null, 'Kernel', 'Kernel::route', 4)
  db.prepare('INSERT INTO ir_file_extractions VALUES(?,?)').run('src/Kernel.php', JSON.stringify({
    imports: [{ kind: 'import', alias: 'BaseKernel', path: 'Symfony\\Component\\HttpKernel\\Kernel' }],
  }))
  writeFileSync(join(root, 'src/index.php'), 'use App\\Kernel;\n$kernel = new Kernel();\n$kernel->handle();\n$kernel->route();')
  mkdirSync(join(root, 'vendor/composer'), { recursive: true })
  mkdirSync(join(root, 'vendor/symfony/http-kernel'), { recursive: true })
  writeFileSync(join(root, 'vendor/composer/autoload_psr4.php'), "'Symfony\\\\Component\\\\HttpKernel\\\\' => array($vendorDir . '/symfony/http-kernel'),")
  writeFileSync(join(root, 'vendor/symfony/http-kernel/Kernel.php'), 'abstract class Kernel {\n public function __construct() {}\n public function handle() {}\n}')
  const result = await query({ source: 'src/index.php#index.php', target: 'src/Kernel.php#L10:Kernel', snippets: 1 })
  assert.equal(result.total, 4)
  assert.deepEqual(result.sites.map(s => [s.line, s.target_name, s.definition_line, s.inherited]), [
    [1, 'Kernel', 10, false], [2, 'Kernel::__construct', 2, true], [3, 'Kernel::handle', 3, true], [4, 'Kernel::route', 15, false],
  ])
  assert.equal(result.sites[2].definition_file, 'vendor/symfony/http-kernel/Kernel.php')
  assert.equal(result.sites[2].statement, '$kernel->handle();')
  assert.equal((await query({ scope: 'src/Kernel.php', mode: 'incoming', symbol: kernel, line: 4 })).total, 1)
  assert.equal((await query({ scope: 'src', q: 'handle' })).sites[0].line, 3)
  assert.equal((await query({ q: 'Kernel::__construct' })).sites[0].line, 2)
  assert.equal((await query({ mode: 'search', q: 'Kernel::route' })).symbols[0].line, 15)

  const inline = await query({ source: 'src/index.php#L1:index.php', target: 'src/Kernel.php#L10:Kernel', inline: 1 })
  assert.equal(inline.limit, 40)
  assert.deepEqual(inline.sites.map(s => s.line), [3, 4, 2, 1])
  const [handle, route] = inline.sites
  assert.equal(handle.declaration, ' public function handle() {}')
  assert.deepEqual(handle.target_excerpt, {
    path: 'vendor/symfony/http-kernel/Kernel.php', firstLine: 1, line: 3,
    lines: ['abstract class Kernel {', ' public function __construct() {}', ' public function handle() {}', '}'],
  })
  assert.equal(route.statement, '$kernel->route();')
  assert.equal(route.target_excerpt, null)
  assert.equal(route.declaration, '')
})

test('Inline code preserves indentation, extracts ±2 lines, caps line lengths and skips unresolved targets', async t => {
  const { root, symbol, edge, query } = fixture(t)
  const start = symbol('A', 'start', 1)
  symbol('A', 'finish', 6)
  edge('A', start, 'A', 'A::finish', 4)
  edge('A', start, 'A', 'A::unknown', 9)
  const lines = ['function start() {', '    // ' + 'x'.repeat(600), '', '    $this->finish();', '}', 'function finish() {}']
  writeFileSync(join(root, 'src/A.php'), lines.join('\r\n'))
  const params = { inline: 1, source: 'src/A.php#L1:.start()', target: 'src/A.php#L6:.finish()', limit: 40 }
  const data = await query(params)
  assert.equal(data.total, 1)
  const [site] = data.sites
  assert.equal(site.statement, lines[3])
  assert.equal(site.declaration, lines[5])
  assert.deepEqual(site.source_excerpt, { path: 'src/A.php', firstLine: 2, line: 4, lines: lines.slice(1).map(s => s.slice(0, 512)) })
  assert.deepEqual(site.target_excerpt, { path: 'src/A.php', firstLine: 4, line: 6, lines: lines.slice(3) })
  const scoped = await query({ inline: 1, scope: 'src/A.php#L1:.start()' })
  assert.equal(scoped.sites[1].source_excerpt, null)
  assert.equal(scoped.sites[1].target_excerpt, null)
  assert.equal((await query({ ...params, limit: 41 })).sites[0].source_excerpt, undefined)
  assert.equal((await query({ ...params, mode: 'outgoing' })).sites[0].source_excerpt, undefined)
})

test('Full source returns exact indexed ranges and distinguishes same-line calls', async t => {
  const { db, root, symbol, edge, query } = fixture(t)
  const caller = symbol('A', 'start', 2)
  const one = symbol('B', 'one', 2), two = symbol('B', 'two', 5)
  const a = ['<?php', 'function start() {', '  $b->one(); $b->two();', '  // ' + 'x'.repeat(600), '}']
  const b = ['<?php', 'function one() {', '  return 1;', '}', 'function two() {', '  return 2;', '}']
  writeFileSync(join(root, 'src/A.php'), a.join('\n'))
  writeFileSync(join(root, 'src/B.php'), b.join('\n'))
  const range = db.prepare('UPDATE ir_symbols SET end_line=? WHERE symbol_id=?')
  range.run(5, caller); range.run(4, one); range.run(7, two)
  edge('A', caller, 'B', 'B::one', 3)
  edge('A', caller, 'B', 'B::two', 3)
  const params = { mode: 'body', source: 'src/A.php', target: 'src/B.php',
    source_symbol: caller, target_symbol: 'B::one', line: 3, relation: 'calls', context: 'method' }
  const first = await query(params)
  const second = await query({ ...params, target_symbol: 'B::two' })
  assert.deepEqual(first.source_body, { path: 'src/A.php', kind: 'method', firstLine: 2, line: 3, lines: a.slice(1) })
  assert.deepEqual(first.target_body.lines, b.slice(1, 4))
  assert.deepEqual(second.source_body, first.source_body)
  assert.deepEqual(second.target_body, { path: 'src/B.php', kind: 'method', firstLine: 5, line: 5, lines: b.slice(4) })
  assert.equal((await query({ ...params, target_symbol: 'B::missing' })).available, false)
  range.run(99, two)
  assert.equal((await query({ ...params, target_symbol: 'B::two' })).target_body, null)
})

test('The code network returns every scoped dependency without the page limit', async t => {
  const { db, symbol, edge, query } = fixture(t)
  const start = symbol('A', 'start', 1)
  symbol('B', 'end', 2)
  db.exec('BEGIN')
  for (let line = 1; line <= 550; line++) edge('A', start, 'B', 'B::end', line)
  db.exec('COMMIT')
  const params = { source: 'src/A.php', target: 'src/B.php', inline: 1, limit: 24 }
  const page = await query(params)
  assert.equal(page.sites.length, 24)
  const network = await query({ ...params, network: 1 })
  assert.equal(network.total, 550)
  assert.equal(network.sites.length, 550)
  assert.equal(network.sites.at(-1).line, 550)
  assert.equal(network.sites[0].source_excerpt, undefined)
  assert.equal((await query({ inline: 1, network: 1 })).available, false)
})

test('Cross-language database links keep separate target lines in the same method', async t => {
  const { db, root, query } = fixture(t)
  db.exec('ALTER TABLE ir_edges ADD COLUMN target_anchor_line INTEGER')
  const addSymbol = db.prepare('INSERT INTO ir_symbols VALUES(?,?,?,?,?,?,?,?)')
  const addEdge = db.prepare('INSERT INTO ir_edges VALUES(?,?,?,?,?,?,?,?,?)')
  const source = 'src/reader.py', target = 'src/writer.go'
  const reader = 'live:function:src/reader.py:read', writer = 'live:function:src/writer.go:write'
  addSymbol.run(source, reader, 'function', 'read', null, 'read()', 1, 3)
  addSymbol.run(target, writer, 'function', 'write', null, 'write()', 1, 6)
  writeFileSync(join(root, source), "def read():\n    row = db.execute('SELECT * FROM orders')\n    return row\n")
  writeFileSync(join(root, target), 'func write() {\n  begin()\n  insertOrder()\n  commit()\n  updateOrder()\n}\n')
  for (const anchor of [3, 5]) {
    addEdge.run(source, reader, target, writer, 'reads_table', 'bridge:database|table:orders', 2, 'INFERRED', anchor)
  }
  addEdge.run(source, reader, source, reader, 'calls', 'call', 3, 'EXTRACTED', null)
  const filters = { scope: source, cross_language: 1, bridge_kind: 'database', inline: 1, network: 1 }
  const result = await query(filters)
  assert.equal(result.total, 2)
  assert.deepEqual(result.sites.map(s => s.definition_line), [3, 5])
  for (const site of result.sites) {
    assert.equal(site.cross_language, true)
    assert.equal(site.source_language, 'Python')
    assert.equal(site.target_language, 'Go')
    assert.equal(site.bridge_kind, 'database')
    assert.equal(site.contract, 'table:orders')
    assert.equal(site.definition_start_line, 1)
  }
  const network = groupNetwork(result.sites)
  assert.equal(network.lanes.source.length, 1)
  assert.equal(network.lanes.target.length, 1)
  assert.deepEqual(network.links.map(link => link.targetLine), [3, 5])
  assert.equal(lineNeighborhood(network, codeLineKey(source, 2)).links.size, 2)
  assert.equal(lineNeighborhood(network, codeLineKey(target, 5)).links.size, 1)
  assert.equal((await query({ ...filters, certain: 1 })).total, 0)
  assert.equal((await query({ ...filters, bridge_kind: 'api' })).total, 0)
  const body = await query({ mode: 'body', source, target, source_symbol: reader, target_symbol: writer,
    line: 2, relation: 'reads_table', context: 'bridge:database|table:orders', target_anchor_line: 5 })
  assert.equal(body.source_body.line, 2)
  assert.equal(body.target_body.line, 5)
  assert.equal(body.target_body.firstLine, 1)
  assert.equal(body.target_body.lines[4], '  updateOrder()')
})

test('Request Flow links the HTTP caller, exact backend calls, SQL and possible response lines', async t => {
  const { db, root, query } = fixture(t)
  db.exec('ALTER TABLE ir_edges ADD COLUMN target_anchor_line INTEGER; ' +
    'CREATE TABLE ir_semantic_edges(file_path TEXT, kind TEXT, target TEXT, source_symbol TEXT, line INTEGER, evidence TEXT)')
  const addSymbol = db.prepare('INSERT INTO ir_symbols VALUES(?,?,?,?,?,?,?,?)')
  const addEdge = db.prepare('INSERT INTO ir_edges VALUES(?,?,?,?,?,?,?,?,?)')
  const fact = db.prepare('INSERT INTO ir_semantic_edges VALUES(?,?,?,?,?,?)')
  const client = 'src/client.ts', controller = 'src/controller.py', repository = 'src/repository.py'
  const schema = 'src/schema.sql', writer = 'src/worker.go'
  const id = (file, name) => 'live:function:' + file + ':' + name
  const load = id(client, 'load'), handle = id(controller, 'handle'), find = id(repository, 'find')
  const other = id(repository, 'other'), unrelated = id(writer, 'write'), table = 'live:table:' + schema + ':orders'
  for (const [file, symbol, kind, name, first, last] of [
    [client, load, 'function', 'load', 1, 5], [controller, handle, 'function', 'handle', 2, 4],
    [repository, find, 'function', 'find', 1, 3], [repository, other, 'function', 'other', 5, 6],
    [writer, unrelated, 'function', 'write', 1, 2], [schema, table, 'table', 'orders', 1, 3],
  ]) addSymbol.run(file, symbol, kind, name, null, name, first, last)
  writeFileSync(join(root, client), "async function load() {\n const response = await fetch('/orders/3');\n const data = await response.json();\n return data;\n}\n")
  writeFileSync(join(root, controller), "@app.get('/orders/{id}')\ndef handle(id):\n row = find(id)\n return row\n")
  writeFileSync(join(root, repository), "def find(id):\n row = db.execute('SELECT * FROM orders')\n return row\n\ndef other():\n return db.execute('SELECT * FROM secrets')\n")
  writeFileSync(join(root, writer), "func write() {\n db.Exec(\"INSERT INTO orders VALUES (3)\") }")
  writeFileSync(join(root, schema), 'CREATE TABLE orders (\n id INT PRIMARY KEY\n);\n')
  fact.run(client, 'calls_route', 'route:GET /orders/3', load, 2, "fetch('/orders/3')")
  fact.run(controller, 'exposes_route', 'route:GET /orders/{param}', handle, 1, '@app.get')
  fact.run(repository, 'reads_table', 'table:orders', find, 2, 'SELECT * FROM orders')
  fact.run(repository, 'reads_table', 'table:secrets', other, 6, 'SELECT * FROM secrets')
  fact.run(writer, 'writes_table', 'table:orders', unrelated, 2, 'INSERT INTO orders')
  fact.run(schema, 'defines_table', 'table:orders', table, 1, 'CREATE TABLE orders')
  addEdge.run(client, load, controller, handle, 'calls', 'bridge:api|route:GET /orders/{param}', 2, 'EXTRACTED', 1)
  addEdge.run(controller, handle, repository, find, 'calls', 'function', 3, 'EXTRACTED', null)
  addEdge.run(repository, find, writer, unrelated, 'reads_table', 'bridge:database|table:orders', 2, 'INFERRED', 2)
  const requests = await query({ mode: 'requests', scope: controller, q: 'orders' })
  assert.equal(requests.total, 1)
  assert.equal(requests.requests[0].file, client)
  assert.equal(requests.requests[0].handlers, 1)
  const result = await query({ mode: 'request-flow', request: requests.requests[0].id })
  assert.equal(result.available, true)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.nodes.map(n => [n.kind, n.file, n.name]), [
    ['frontend', client, 'load'], ['backend', controller, 'handle'],
    ['backend', repository, 'find'], ['database', schema, 'orders'],
  ])
  assert.deepEqual(result.edges.map(edge => [edge.kind, edge.source_line, edge.target_line, edge.response.from_lines, edge.response.to_line]), [
    ['api', 2, 1, [4], 2], ['call', 3, 1, [3], 3], ['database', 2, 1, [1], 2],
  ])
  assert.ok(result.edges.every(edge => edge.database_path && edge.response.inferred))
  assert.deepEqual(result.edges[0].response.uses, [3, 4])
  assert.deepEqual(result.edges[1].response.uses, [4])
  assert.deepEqual(result.edges[2].response.uses, [3])
  assert.ok(result.nodes[0].marks.find(mark => mark.line === 3)?.roles.includes('response'))
  assert.ok(result.nodes[1].marks.find(mark => mark.line === 1)?.roles.includes('entry'))
  assert.ok(result.nodes[2].marks.find(mark => mark.line === 2)?.roles.includes('database'))
  assert.ok(result.nodes[3].body.lines[0].includes('CREATE TABLE'))
  assert.ok(!result.nodes.some(node => node.file === writer || node.name === 'other'))
  assert.equal((await query({ mode: 'request-flow', request: 'stale' })).available, false)
})

test('Request Flow matches same-language APIs, follows service calls without looping, and reports missing routes', async t => {
  const { db, root, query } = fixture(t)
  db.exec('CREATE TABLE ir_semantic_edges(file_path TEXT, kind TEXT, target TEXT, source_symbol TEXT, line INTEGER, evidence TEXT)')
  const addSymbol = db.prepare('INSERT INTO ir_symbols VALUES(?,?,?,?,?,?,?,?)')
  const addEdge = db.prepare('INSERT INTO ir_edges VALUES(?,?,?,?,?,?,?,?)')
  const fact = db.prepare('INSERT INTO ir_semantic_edges VALUES(?,?,?,?,?,?)')
  const file = 'src/app.ts'
  for (const [name, first, last] of [['load', 1, 3], ['handler', 4, 6], ['service', 7, 9], ['alternative', 10, 11]]) {
    addSymbol.run(file, name, 'function', name, null, name, first, last)
  }
  writeFileSync(join(root, file), 'function load(){\n fetch("/items/7")\n}\nfunction handler(){\n return service()\n}\nfunction service(){\n return handler()\n}\nfunction alternative(){\n return 0 }')
  fact.run(file, 'calls_route', 'route:GET /items/7', 'load', 2, 'fetch("/items/7")')
  fact.run(file, 'calls_route', 'route:GET /missing', 'load', 2, 'fetch("/missing")')
  fact.run(file, 'exposes_route', 'route:GET /items/7', 'handler', 4, 'app.get')
  fact.run(file, 'exposes_route', 'route:GET /items/{param}', 'alternative', 10, 'app.get')
  fact.run(file, 'writes_table', 'table:items', 'service', 8, 'UPDATE items')
  addEdge.run(file, 'handler', file, 'service', 'calls', 'function', 5, 'EXTRACTED')
  addEdge.run(file, 'service', file, 'handler', 'calls', 'function', 8, 'EXTRACTED')
  const list = await query({ mode: 'requests' })
  const selected = list.requests.find(request => request.route === 'GET /items/7')
  assert.equal(selected.handlers, 1)
  const flow = await query({ mode: 'request-flow', request: selected.id })
  assert.equal(flow.truncated, false)
  assert.deepEqual(flow.nodes.map(node => node.name), ['load', 'handler', 'service', 'items'])
  const database = flow.nodes.find(node => node.kind === 'database')
  assert.equal(database.file, null)
  assert.equal(flow.edges.length, 4)
  assert.equal(flow.edges.find(edge => edge.kind === 'database').response.label, 'Write result')
  const missing = await query({ mode: 'request-flow', request: list.requests.find(request => request.route === 'GET /missing').id })
  assert.equal(missing.nodes[1].kind, 'unresolved')
  assert.equal(missing.edges[0].response, undefined)
})

test('Inline graph filters and method priority precede pagination and leave other modes alone', async t => {
  const { db, symbol, edge, query } = fixture(t)
  const source = symbol('Client', 'go', 1), test = symbol('Client', 'example', 22)
  const testMethod = symbol('Server', 'forTests', 7)
  db.exec('ALTER TABLE ir_symbols ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0')
  db.prepare('UPDATE ir_symbols SET is_test=1 WHERE symbol_id IN (?,?)').run(test, testMethod)
  edge('Client', source, 'Server', 'Server', 1, 'imports', 'import')
  edge('Client', source, 'Server', 'Server::value', 2, 'reads', 'property')
  edge('Client', source, 'Server', 'Server', 3, 'calls', 'constructor')
  edge('Client', source, 'Server', 'Server::go', 5)
  edge('Client', source, 'Server', 'Server::end', 6)
  edge('Client', source, 'Server', 'Server::inferred', 7)
  db.exec("UPDATE ir_edges SET confidence='INFERRED' WHERE line=7")
  edge('Client', source, 'Server', 'Server::forTests', 8)
  edge('Client', test, 'Server', 'Server::go', 23)
  edge('Client', source, 'ServerTest', 'ServerTest::go', 9)
  edge('__tests__/Runner', null, 'Server', 'Server::go', 1)
  edge('checks.spec', null, 'Server', 'Server::go', 1)
  const params = { inline: 1, scope: 'src', notests: 1, certain: 1, hidden: 'imports,reads' }
  const data = await query({ ...params, limit: 2 })
  assert.equal(data.total, 3)
  assert.deepEqual(data.sites.map(s => s.line), [5, 6])
  assert.equal((await query({ ...params, limit: 1, offset: 2 })).sites[0].line, 3)
  assert.equal((await query({ ...params, inline: 0 })).total, 11)
  assert.equal((await query({ ...params, mode: 'outgoing' })).total, 11)
})

test('Code View keeps distinct same-line calls and traverses exact methods across cycles and pages', async t => {
  const { symbol, edge, query } = fixture(t)
  const start = symbol('A', 'start', 10), mid = symbol('B', 'mid', 30), other = symbol('B', 'other', 40)
  const end = symbol('C', 'end', 50)
  edge('A', start, 'B', 'B::mid', 12)
  edge('A', start, 'B', 'B::mid', 12)
  edge('A', start, 'B', 'B::other', 12)
  edge('B', mid, 'C', 'C::end', 32)
  edge('C', end, 'A', 'A::start', 52)
  edge('B', other, 'C', 'C::property', 42, 'reads', 'property')
  const focus = { scope: 'src/A.php#L10:start()' }
  assert.equal((await query(focus)).total, 3)
  assert.equal((await query({ ...focus, mode: 'incoming' })).total, 1)
  assert.equal((await query({ ...focus, mode: 'outgoing' })).total, 2)
  const chain = await query({ ...focus, mode: 'chain', limit: 1, offset: 2 })
  assert.equal(chain.total, 4)
  assert.equal(chain.sites[0].depth, 2)
  assert.deepEqual(chain.sites[0].trail.map(item => item.name), ['A::start', 'B::mid', 'C::end'])
  const impact = await query({ mode: 'impact', depth: 2, scope: 'src/C.php', symbol: end })
  assert.deepEqual(impact.sites.map(site => site.line), [32, 12])
  assert.deepEqual(impact.sites.at(-1).trail.map(item => item.id), [end, mid, start])
  const unknown = await query({ scope: 'src/B.php', symbol: other, relation: 'reads' })
  assert.equal(unknown.sites[0].resolution, 'unresolved')
  assert.equal(unknown.sites[0].definition_line, null)
})

test('Code View exposes interface implementations, derived classes and inherited members', async t => {
  const { symbol, edge, query } = fixture(t)
  const contract = symbol('Contract', 'Contract', 1, 'interface')
  const method = symbol('Contract', 'run', 3)
  const base = symbol('Base', 'Base', 5, 'class')
  const override = symbol('Base', 'run', 7)
  const child = symbol('Child', 'Child', 3, 'class')
  edge('Base', base, 'Contract', 'Contract', 5, 'implements', 'inheritance')
  edge('Child', child, 'Base', 'Base', 3, 'extends', 'inheritance')
  edge('client', null, 'Child', 'Child::run', 1)
  const implementations = await query({ mode: 'implementations', scope: 'src/Contract.php', symbol: contract })
  assert.deepEqual(implementations.sites.map(site => [site.source_id, site.depth]), [[base, 1], [child, 2]])
  const methods = await query({ mode: 'implementations', scope: 'src/Contract.php', symbol: method })
  assert.equal(methods.total, 1)
  assert.equal(methods.sites[0].source_id, override)
  assert.equal(methods.sites[0].definition_line, 3)
  const call = (await query({ source: 'src/client.php' })).sites[0]
  assert.equal(call.definition_file, 'src/Base.php')
  assert.equal(call.definition_line, 7)
  assert.equal(call.inherited, true)
})

test('Code View finds trait methods before interfaces and follows subinterfaces to the concrete declaration', async t => {
  const { symbol, edge, query } = fixture(t)
  symbol('Contract', 'Contract', 1, 'interface')
  const run = symbol('Contract', 'run', 3)
  const specialized = symbol('Specialized', 'Specialized', 2, 'interface')
  const child = symbol('Child', 'Child', 3, 'class')
  symbol('Trait', 'Trait', 4, 'trait')
  const body = symbol('Trait', 'run', 7)
  edge('Specialized', specialized, 'Contract', 'Contract', 2, 'extends', 'inheritance')
  edge('Child', child, 'Specialized', 'Specialized', 3, 'implements', 'inheritance')
  edge('Child', child, 'Trait', 'Trait', 4, 'uses', null)
  edge('client', null, 'Child', 'Child::run', 1)
  const options = { mode: 'implementations', scope: 'src/Contract.php', symbol: run, q: 'run' }
  assert.equal((await query({ ...options, depth: 1 })).total, 0)
  const methods = await query(options)
  assert.equal(methods.total, 1)
  const [site] = methods.sites
  assert.deepEqual([site.source_file, site.line, site.target_file, site.definition_line], ['src/Trait.php', 7, 'src/Contract.php', 3])
  assert.deepEqual(site.trail.map(step => step.id), [run, specialized, body])
  assert.equal(site.confidence, 'INFERRED')
  const call = (await query({ source: 'src/client.php' })).sites[0]
  assert.equal(call.definition_file, 'src/Trait.php')
  assert.equal(call.definition_line, 7)
})

test('Code View applies literal, case-insensitive filters to real symbol labels and counts distinct references', async t => {
  const { db, edge, query } = fixture(t)
  db.prepare('INSERT INTO ir_symbols VALUES(?,?,?,?,?,?,?,?)')
    .run('src/Client.php', 'opaque', 'method', 'open_file', 'Client', null, 2, 8)
  edge('Client', 'opaque', 'B', 'B::read', 3)
  edge('Client', 'opaque', 'B', 'B::read', 3)
  edge('Client', 'opaque', 'B', 'B::openXfile', 5)
  edge('Other', null, 'B', 'B::openXfile', 6)
  edge('Other', null, 'B', 'B::Записать', 7)
  const page = await query({ q: 'OPEN_file', limit: 1, offset: 1 })
  assert.equal(page.total, 2)
  assert.equal(page.sites[0].line, 5)
  assert.equal((await query({ q: 'Записать' })).sites[0].line, 7)
  assert.equal((await query({ q: '%' })).total, 0)
  assert.equal((await query({ limit: 1, offset: 5 })).total, 4)
})

test('Code View reads exact historical snippets from a view and handles missing snapshots', async t => {
  const { db, query } = fixture(t)
  const params = { mode: 'snapshot', batch: 7, site: 0 }
  assert.equal((await query(params)).available, false)
  db.exec("CREATE VIEW ir_dependency_code AS SELECT 7 AS history_id, 0 AS site_index, 'before' AS phase, 'source' AS role, 'src/old.php' AS path, 12 AS line, 11 AS first_line, '[\"old\",\"call\"]' AS lines, 1 AS truncated")
  const snapshot = await query(params)
  assert.deepEqual(snapshot.before.source, { path: 'src/old.php', line: 12, firstLine: 11, lines: ['old', 'call'], truncated: true })
  assert.deepEqual(snapshot.after, {})
  assert.equal((await query({ ...params, site: 1 })).available, false)
})

test('Code View rejects mismatched workspaces and does not read snippets through escaping symlinks', async t => {
  const { root, id, query, edge } = fixture(t)
  writeFileSync(join(root, '../outside.php'), 'external')
  symlinkSync(join(root, '../outside.php'), join(root, 'src/link.php'))
  edge('link', null, 'Target', 'Target::go', 1)
  assert.equal((await query({ snippets: 1 })).sites[0].statement, '')
  assert.equal((await query({ inline: 1 })).sites[0].source_excerpt, null)
  assert.equal((await query({ scope: '../outside.php' })).available, false)
  assert.equal((await queryCodeIndex({ root: root + '/other', id }, {})).available, false)
  await assert.rejects(queryCodeIndex({ root, id }, {}, AbortSignal.abort()), { name: 'AbortError' })
})


test('C++ Code View prefers a unique implementation over a same-file prototype', async t => {
  const { db, root, query } = fixture(t)
  const path = 'src/engine.cpp'
  db.exec('ALTER TABLE ir_symbols ADD COLUMN body_fingerprint TEXT')
  const symbol = db.prepare('INSERT INTO ir_symbols VALUES(?,?,?,?,?,?,?,?,?)')
  symbol.run(path, 'first', 'method', 'first', 'demo::Engine', 'void first()', 2, 4, 'first-body')
  symbol.run(path, 'declaration', 'method', 'second', 'demo::Engine', 'void second()', 1, 1, null)
  symbol.run(path, 'implementation', 'method', 'second', 'demo::Engine', 'void second()', 5, 7, 'second-body')
  db.prepare('INSERT INTO ir_edges VALUES(?,?,?,?,?,?,?,?)').run(path, 'first', path, 'demo::Engine::second', 'calls', 'method', 3, 'EXTRACTED')
  writeFileSync(join(root, path), 'void demo::Engine::second();\nvoid demo::Engine::first() {\n  second();\n}\nvoid demo::Engine::second() {\n  work();\n}\n')
  const links = await query({ mode: 'links', scope: path, network: 1, inline: 1 })
  assert.equal(links.sites.length, 1)
  assert.equal(links.sites[0].definition_line, 5)
  const body = await query({ mode: 'body', source: path, target: path, source_symbol: 'first', target_symbol: 'demo::Engine::second', line: 3, context: 'method', relation: 'calls' })
  assert.deepEqual(body.target_body.lines, ['void demo::Engine::second() {', '  work();', '}'])
})
