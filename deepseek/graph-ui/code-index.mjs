import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { spawnSync } from 'node:child_process'
import { readRequestFlow } from './request-flow-index.mjs'

// Keep SQLite scans and graph traversal off the Harness event loop. Only the
// selected page leaves the worker, and superseded searches release their reader.
export async function queryCodeIndex({ root, id }, params, signal) {
  signal?.throwIfAborted()
  const query = Object.fromEntries(new URLSearchParams(params))
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { codeIndex: true, root, id, query }, execArgv: [],
  })
  try {
    return await new Promise((resolveQuery, reject) => {
      const abort = () => reject(signal.reason)
      const cleanup = () => signal?.removeEventListener('abort', abort)
      signal?.addEventListener('abort', abort, { once: true })
      worker.once('message', data => { cleanup(); resolveQuery(data) })
      worker.once('error', error => { cleanup(); reject(error) })
      worker.once('exit', () => { cleanup(); reject(new Error('Code index worker stopped.')) })
    })
  } finally { await worker.terminate() }
}

const unavailable = reason => ({ available: false, reason, sites: [], symbols: [], total: 0 })
const integer = (value, fallback, min, max) => Number.isSafeInteger(Number(value)) ? Math.max(min, Math.min(Number(value), max)) : fallback
const safePath = path => !!path && !isAbsolute(path) && !/\0|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)
const qualified = symbol => symbol.parent_name ? symbol.parent_name + '::' + symbol.name : symbol.name
const cleanName = name => name?.replace(/\(\)$/, '').replace(/^\./, '').replace(/^([^.:/]+)\./, '$1::')
const within = (file, path) => !path || file === path || file.startsWith(path + '/')
const typeKinds = new Set(['interface', 'trait', 'class', 'enum', 'struct', 'union', 'type'])

function projectText(root, path) {
  if (!safePath(path)) return null
  let fd
  try {
    const absolute = realpathSync(resolve(root, path))
    if (!safePath(relative(root, absolute))) return null
    fd = openSync(absolute, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return null
    const text = readFileSync(fd, 'utf8')
    return text.includes('\0') ? null : text
  } catch {
    return null
  } finally { if (fd !== undefined) closeSync(fd) }
}

function excerpt(path, lines, line) {
  if (!Number.isSafeInteger(line) || line < 1 || lines?.[line - 1] === undefined) return null
  const firstLine = Math.max(1, line - 2)
  return { path, firstLine, line, lines: lines.slice(firstLine - 1, line + 2).map(text => text.slice(0, 512)) }
}

// Composer's source files may be excluded from the index. Ask PHP's lexer
// for the closing brace of the resolved declaration. Pass the file contents
// as data on stdin; the project's PHP source is never loaded or executed.
function phpMethodEnd(lines, firstLine) {
  const script = `
    $start = (int) $argv[1];
    $line = 1;
    $found = false;
    $depth = 0;
    $parens = 0;
    foreach (token_get_all(stream_get_contents(STDIN, (int) $argv[2])) as $token) {
      if (is_array($token)) {
        [$kind, $text, $line] = $token;
        if ($line === $start && $kind === T_FUNCTION) $found = true;
        if ($depth && ($kind === T_CURLY_OPEN || $kind === T_DOLLAR_OPEN_CURLY_BRACES)) ++$depth;
      } else {
        $text = $token;
        if ($found) {
          if ($text === '(') ++$parens;
          if ($text === ')') --$parens;
          if ($text === '{' && ($depth || !$parens)) ++$depth;
          if ($text === '}' && $depth && !--$depth) { echo $line; exit; }
          if ($text === ';' && !$depth && !$parens) { echo $line; exit; }
        }
      }
      $line += substr_count($text, "\\n");
    }`
  const input = lines.join('\n')
  const result = spawnSync('php', ['-n', '-d', 'extension=tokenizer', '-r', script, '--',
    String(firstLine), String(Buffer.byteLength(input))], {
    input, encoding: 'utf8', timeout: 1500, maxBuffer: 4096,
  })
  return result.status === 0 && result.stdout.trim() ? Number(result.stdout) : null
}

function symbolBody(readLines, symbol, line, includeAnchor = false) {
  if (!symbol) return null
  const lines = readLines(symbol.file)
  if (!lines || !Number.isSafeInteger(line) || line < 1 || line > lines.length) return null
  const file = symbol.kind === 'file'
  let firstLine = file ? 1 : symbol.line
  let endLine = file ? lines.length : symbol.end_line
  if (endLine == null && symbol.kind === 'method' && symbol.file.endsWith('.php')) {
    endLine = phpMethodEnd(lines, firstLine)
  }
  if (includeAnchor && !file && Number.isSafeInteger(firstLine) && Number.isSafeInteger(endLine)) {
    if (line < firstLine && firstLine - line <= 12) firstLine = line
    if (line > endLine && line - endLine <= 12) endLine = line
  }
  if (!Number.isSafeInteger(firstLine) || !Number.isSafeInteger(endLine) ||
      firstLine < 1 || line < firstLine || line > endLine || endLine > lines.length) return null
  return { path: symbol.file, kind: symbol.kind, firstLine, line, lines: lines.slice(firstLine - 1, endLine) }
}

// Composer may already have read the inherited declaration before the page
// is known. Reuse those lines within this request, with a bounded cache.
function sourceReader(root, inline) {
  const parsed = new Map()
  let budget = inline ? 2 * 1024 * 1024 : 0
  return path => {
    if (parsed.has(path)) return parsed.get(path)
    const text = projectText(root, path)
    if (text == null) return null
    const lines = text.split(/\r?\n/)
    const estimate = text.length * 2 + lines.length * 32
    if (estimate <= budget) {
      parsed.set(path, lines)
      budget -= estimate
    }
    return lines
  }
}

// Group both endpoints of the page, so many calls in one file (or to the
// same method) only need one read. Keep at most five lines per endpoint.
function withSourceLines(readLines, result, inline, snippets) {
  if (!inline && !(snippets && result.sites.length <= 40)) return result
  const requests = []
  for (const site of result.sites) {
    requests.push({ site, path: site.source_file, line: site.line, side: 'source' })
    if (inline) requests.push({ site, path: site.definition_file, line: site.definition_line, side: 'target' })
  }
  for (const [path, references] of Map.groupBy(requests, ref => ref.path)) {
    const lines = readLines(path)
    const excerpts = new Map()
    for (const { site, side, line } of references) {
      if (!inline) {
        site.statement = lines?.[line - 1]?.trim().slice(0, 180) ?? ''
        continue
      }
      if (!excerpts.has(line)) excerpts.set(line, excerpt(path, lines, line))
      const sample = excerpts.get(line)
      site[side + '_excerpt'] = sample
      site[side === 'source' ? 'statement' : 'declaration'] = sample ? sample.lines[line - sample.firstLine] : ''
    }
  }
  return result
}

// Composer's generated maps are read as plain text, never evaluated. Only a
// referenced class's own file may be read, under the selected checkout.
function composerPaths(value) {
  const paths = []
  for (const [, base, suffix] of value.matchAll(/\$(vendorDir|baseDir)\s*\.\s*'\/([^']+)'/g)) {
    const path = (base === 'vendorDir' ? 'vendor/' : '') + suffix
    if (safePath(path)) paths.push(path)
  }
  return paths
}

function composerLookup(root, readLines) {
  // Generated classmaps can have tens of thousands of entries. Look up only
  // referenced classes instead of constructing a JS object for every class.
  const classmap = projectText(root, 'vendor/composer/autoload_classmap.php') ?? ''
  const psr4 = projectText(root, 'vendor/composer/autoload_psr4.php') ?? ''
  const prefixes = []
  for (const [, pattern, paths] of psr4.matchAll(/^\s*'([^']+)'\s*=>\s*(.+)$/gm)) {
    for (const path of composerPaths(paths)) prefixes.push([pattern.replaceAll('\\\\', '\\'), path])
  }
  prefixes.sort(([a], [b]) => b.length - a.length)
  const cache = new Map()
  return name => {
    if (cache.has(name)) return cache.get(name)
    const key = "'" + name.replaceAll('\\', '\\\\') + "'"
    const start = classmap.indexOf(key)
    const entry = start < 0 ? null : /^\s*=>\s*(.+)/.exec(classmap.slice(start + key.length))
    const paths = entry ? composerPaths(entry[1]) : []
    for (const [prefix, directory] of prefixes) {
      if (name.startsWith(prefix)) paths.push(directory + '/' + name.slice(prefix.length).replaceAll('\\', '/') + '.php')
    }
    const short = name.split('\\').at(-1)
    const declarations = new Map()
    for (const file of new Set(paths)) {
      const lines = readLines(file)
      if (!lines) continue
      let owner
      for (const [index, raw] of lines.entries()) {
        const signature = raw.trim()
        const type = /^(?:(?:abstract|final|readonly)\s+)*(class|trait|interface)\s+(\w+)/.exec(signature)
        if (type) owner = type[2]
        if (owner !== short) continue
        const method = /^(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+&?(\w+)\s*\(/.exec(signature)
        if (!type && !method) continue
        const label = method ? short + '::' + method[1] : short
        declarations.set(label, { file, line: index + 1, name: label, kind: type?.[1] ?? 'method', signature })
      }
      if (declarations.size) break
    }
    cache.set(name, declarations)
    return declarations
  }
}

function declarations(db, root, readLines) {
  const files = new Map(), parents = new Map(), imported = new Map()
  const hasFingerprint = db.prepare('PRAGMA table_info(ir_symbols)').all().some(column => column.name === 'body_fingerprint')
  const bodyFlag = hasFingerprint ? 'COALESCE(length(body_fingerprint), 0) > 0' : '0'
  const readFile = db.prepare(`SELECT symbol_id AS id, kind, name, parent_name, signature, start_line AS line, end_line, ${bodyFlag} AS has_body FROM ir_symbols WHERE file_path=? ORDER BY start_line, id`)
  // PHP gives imported trait methods priority over a superclass. An interface
  // declaration is a fallback, never itself an implementation of a method.
  const inheritance = db.prepare(`SELECT source_symbol, target_file, target_symbol, relation FROM ir_edges
    WHERE source_file=? AND (relation IN ('extends','implements','conforms') OR
      (relation='uses' AND (context='trait' OR context IS NULL)))
    ORDER BY CASE relation WHEN 'uses' THEN 0 WHEN 'extends' THEN 1 ELSE 2 END`)
  let external, extraction
  function symbols(file) {
    if (!files.has(file)) {
      const names = new Map()
      for (const row of readFile.all(file)) {
        const record = { ...row, file, name: qualified(row) }
        for (const key of new Set([row.id, row.name, record.name])) {
          if (!names.has(key)) names.set(key, [])
          names.get(key).push(record)
        }
      }
      files.set(file, names)
    }
    return files.get(file)
  }
  function find(file, name, line) {
    if (!name) return undefined
    const candidates = symbols(file).get(name)
    if (candidates?.length === 1) return candidates[0]
    if (Number.isSafeInteger(line)) return candidates?.find(item => line >= item.line && line <= item.end_line)
    const implementations = candidates?.filter(item => item.has_body)
    return implementations?.length === 1 ? implementations[0] : undefined
  }
  function directParents(file, type) {
    if (!parents.has(file)) parents.set(file, inheritance.all(file))
    return parents.get(file).filter(row => row.source_symbol === type.id || row.source_symbol === type.name)
  }
  function externalClass(file, alias) {
    if (!file.endsWith('.php')) return
    extraction ??= db.prepare("SELECT json_extract(summary_json, '$.imports') AS imports FROM ir_file_extractions WHERE file_path=?")
    if (!imported.has(file)) imported.set(file, JSON.parse(extraction.get(file)?.imports ?? '[]'))
    const imports = imported.get(file)
    const found = imports.find(entry => entry.kind === 'import' && (entry.alias ?? entry.path?.split('\\').at(-1)) === alias)
    if (!found?.path) return
    external ??= composerLookup(root, readLines)
    return { name: found.path.split('\\').at(-1), members: external(found.path) }
  }
  function inherited(file, type, member, concrete = false, seen = new Set()) {
    if (!type || seen.has(type.id)) return
    seen.add(type.id)
    for (const row of directParents(file, type)) {
      const parent = find(row.target_file, row.target_symbol)
      if (row.relation === 'uses' && parent?.kind !== 'trait') continue
      if (concrete && (parent?.kind === 'interface' || ['implements', 'conforms'].includes(row.relation))) continue
      if (parent) {
        const declaration = find(parent.file, parent.name + '::' + member) ?? inherited(parent.file, parent, member, concrete, seen)
        if (declaration) return declaration
      } else {
        const vendor = externalClass(file, row.target_symbol)
        const declaration = vendor?.members.get(vendor.name + '::' + member)
        if (declaration) return declaration
      }
    }
  }
  function source(edge) {
    const file = edge.source_file
    return find(file, edge.source_symbol, edge.line) ?? { file, name: edge.source_symbol ?? basename(file), id: edge.source_symbol, line: edge.line, kind: edge.source_symbol ? 'symbol' : 'file' }
  }
  function target(edge, resolveExternal = true) {
    const file = edge.target_file
    const label = edge.target_symbol ?? basename(file)
    const separator = label.lastIndexOf('::')
    const owner = separator < 0 ? label : label.slice(0, separator)
    const member = separator < 0 ? undefined : label.slice(separator + 2)
    const constructor = !member && edge.context === 'constructor' && edge.relation === 'calls'
    const method = constructor ? (file.endsWith('.php') ? '__construct' : 'constructor') : member
    const name = constructor ? owner + '::' + method : label
    const direct = find(file, name)
    if (direct) return direct
    const type = method && find(file, owner)
    let definition
    if (resolveExternal && method) definition = inherited(file, type, method)
    if (resolveExternal && edge.context === 'inheritance') {
      const vendor = externalClass(edge.source_file, label)
      definition = vendor?.members.get(vendor.name)
    }
    return { file, name, id: name, kind: definition?.kind ?? edge.context ?? 'symbol', line: type?.line ?? null,
      signature: definition?.signature, definition, unresolved: !definition }
  }
  function identify(place) {
    if (!place.symbol || !place.file) return
    const symbol = find(place.file, place.symbol, place.line)
    if (symbol && typeKinds.has(symbol.kind)) {
      place.symbol = symbol.name
      place.includeMembers = true
    }
    return symbol
  }
  function implementation(type, method) {
    if (type.kind === 'interface') return
    const member = method.name.split('::').at(-1)
    return find(type.file, type.name + '::' + member) ?? inherited(type.file, type, member, true)
  }
  return { source, target, implementation, identify }
}

function parsePlace(path = '', symbol) {
  const [file, suffix] = path.replace(/\/+$/, '').split('#')
  const match = /^(?:L(\d+):)?(.+?)(?:~\d+)?$/.exec(suffix ?? '')
  const label = symbol || match?.[2]
  return { file, symbol: label?.startsWith('live:') ? label : cleanName(label === basename(file) ? undefined : label),
    line: Number(match?.[1]) || undefined }
}

function matches(place, symbol) {
  if (!within(symbol.file, place.file)) return false
  if (!place.symbol) return true
  if (place.includeMembers && symbol.name.startsWith(place.symbol + '::')) return true
  if (place.line && symbol.line !== place.line) return false
  return symbol.id === place.symbol || symbol.name === place.symbol ||
    symbol.name.split('::').at(-1) === place.symbol || symbol.name.startsWith(place.symbol + '::')
}

const languageExtensions = new Map([
  ['php','PHP'],['phtml','PHP'],['inc','PHP'],['rs','Rust'],['go','Go'],['c','C'],['h','C/C++'],['cc','C++'],['cpp','C++'],['cxx','C++'],['hpp','C++'],['hh','C++'],['hxx','C++'],['ipp','C++'],['inl','C++'],['tpp','C++'],['ts','TypeScript'],['tsx','TypeScript'],['mts','TypeScript'],['cts','TypeScript'],['js','JavaScript'],['jsx','JavaScript'],['mjs','JavaScript'],['cjs','JavaScript'],['py','Python'],['pyi','Python'],['java','Java'],['cs','C#'],['rb','Ruby'],['kt','Kotlin'],['kts','Kotlin'],['swift','Swift'],['scala','Scala'],['sc','Scala'],['sql','SQL'],
])
export function codeLanguage(file = '') {
  const ext = file.split('.').at(-1)
  if (ext === 'C' || ext === 'H') return 'C++'
  return languageExtensions.get(ext?.toLowerCase()) ?? null
}
function crossLanguage(edge) {
  const from = codeLanguage(edge.source_file), to = codeLanguage(edge.target_file)
  return !!(from && to && from !== to && !(from === 'C/C++' && ['C','C++'].includes(to)) && !(to === 'C/C++' && ['C','C++'].includes(from)))
}
function anchoredDefinition(edge, to) {
  const definition = to.definition ?? (to.unresolved ? null : to)
  if (edge.target_anchor_line && !definition) {
    return { file: edge.target_file, name: basename(edge.target_file), kind: 'file', line: 1 }
  }
  return definition
}
function asSite({ rowid, ...edge }, from, to, depth, trail) {
  const definition = anchoredDefinition(edge, to)
  const inherited = !!to.definition && to.name.includes('::')
  const bridge = edge.context?.startsWith('bridge:') ? edge.context.slice(7).split('|') : null
  return { ...edge, source_name: from.name, target_name: to.name, source_id: from.id, target_id: to.id,
    source_kind: from.kind, target_kind: definition?.kind ?? to.kind, source_signature: from.signature ?? null, target_signature: to.signature ?? null,
    source_line: from.line, source_end_line: from.end_line ?? null, target_line: to.line,
    definition_file: definition?.file ?? null, definition_line: edge.target_anchor_line ?? definition?.line ?? null,
    definition_start_line: definition?.line ?? null, definition_end_line: definition?.end_line ?? null,
    source_language: codeLanguage(edge.source_file), target_language: codeLanguage(edge.target_file), cross_language: crossLanguage(edge),
    bridge_kind: bridge?.[0] ?? null, contract: bridge?.slice(1).join('|') ?? null,
    inherited, resolution: !definition ? 'unresolved' : inherited ? 'inherited' : 'direct', depth, trail }
}

// Fetch one indexed reference, whose identity includes both symbols and the
// call line. This also distinguishes two different calls on the same line.
function readBodies(db, root, query) {
  const line = Number(query.line)
  if (!safePath(query.source) || !safePath(query.target) || !Number.isSafeInteger(line) || line < 1 || !query.relation) {
    return unavailable('Invalid code reference.')
  }
  const hasAnchor = supportsTargetAnchor(db)
  const anchorCondition = hasAnchor && query.target_anchor_line ? ' AND target_anchor_line=?' : ''
  const args = [query.source, query.target, line, query.relation, query.source_symbol || '', query.target_symbol || '', query.context || '']
  if (anchorCondition) args.push(Number(query.target_anchor_line))
  const edge = db.prepare(`SELECT rowid, ${edgeSelection(hasAnchor)}, confidence FROM ir_edges
    WHERE source_file=? AND target_file=? AND line=? AND relation=?
    AND coalesce(source_symbol,'')=? AND coalesce(target_symbol,'')=? AND coalesce(context,'')=?${anchorCondition} LIMIT 1`).get(...args)
  if (!edge) return unavailable('This reference has changed. Refresh the graph.')
  const readLines = sourceReader(root, true)
  const resolve = declarations(db, root, readLines)
  const from = resolve.source(edge), to = resolve.target(edge)
  const definition = anchoredDefinition(edge, to)
  const targetLine = edge.target_anchor_line ?? definition?.line
  let sourceBody = symbolBody(readLines, from, edge.line)
  let targetBody = symbolBody(readLines, definition, targetLine, !!edge.target_anchor_line)
  if (query.network === '1') {
    // Older indexes can lack a method range. The actual file still provides
    // every known call line, with the file-level fallback clearly identified.
    sourceBody ??= symbolBody(readLines, { file: from.file, kind: 'file' }, edge.line)
    if (!targetBody && definition?.file) {
      const sample = excerpt(definition.file, readLines(definition.file), targetLine)
      if (sample) targetBody = { ...sample, kind: 'excerpt' }
    }
  }
  return {
    available: true,
    source_body: sourceBody,
    target_body: targetBody,
  }
}

function constrainPath(column, path, args) {
  if (!path) return '1'
  args.push(path, path + '/', path + '0')
  // The byte immediately after '/' is '0'. The range preserves the path
  // index and also treats '%' and '_' in file names literally.
  return '(' + column + ' = ? OR (' + column + ' >= ? AND ' + column + ' < ?))'
}

function searchSymbols(db, query, scope, result) {
  const args = []
  const path = constrainPath('file_path', scope.file, args)
  const rows = db.prepare('SELECT file_path AS file, symbol_id AS id, kind, name, parent_name, signature, start_line AS line FROM ir_symbols WHERE ' + path + ' ORDER BY file_path, start_line, id')
  for (const row of rows.iterate(...args)) {
    const name = qualified(row)
    if (!safePath(row.file) || !((row.file + ' ' + name).toLowerCase().includes(query))) continue
    if (result.total++ >= result.offset && result.symbols.length < result.limit) result.symbols.push({ ...row, name })
  }
  return result
}

const edgeColumns = ['source_file', 'source_symbol', 'target_file', 'target_symbol', 'relation', 'context', 'line', 'target_anchor_line']
const supportsTargetAnchor = db => !!db.prepare("SELECT 1 FROM pragma_table_info('ir_edges') WHERE name='target_anchor_line'").get()
const edgeSelection = hasAnchor => edgeColumns.map(column => column === 'target_anchor_line' && !hasAnchor ? 'NULL AS target_anchor_line' : column).join(', ')
const trailItem = ({ file, name, id, line }) => ({ file, name, id, line })

// Keep inline references consistent with graph/file_types.rs::is_test_path.
// File-only edges can have no symbol to carry ir_symbols.is_test.
const testFolders = new Set(['test', 'tests', '__tests__', 'spec', 'testdata', 'fixtures', '__fixtures__', '__mocks__', 'e2e', 'cypress'])
function isTestPath(file) {
  const folders = file.split('/')
  const [stem, ...parts] = folders.pop().split('.')
  if (folders.some(part => testFolders.has(part) || /(?:^|[._-])tests?$/i.test(part) || /[a-z0-9]T[eE][sS][tT][sS]?$/.test(part))) return true
  return parts.slice(0, -1).some(part => /^(?:tests?|specs?|cy|e2e)$|-(?:spec|test)$/.test(part)) ||
    /^(?:tests?|conftest|fixtures?)$|^test_|_(?:tests?|spec|fixtures?)$|[a-z0-9](?:TestCase|Tests?|Fixtures?)$/.test(stem)
}

function testFilter(db) {
  const files = new Map()
  const hasFlags = db.prepare("SELECT 1 FROM pragma_table_info('ir_symbols') WHERE name='is_test'").get()
  const symbols = hasFlags && db.prepare('SELECT symbol_id, name, parent_name FROM ir_symbols WHERE file_path=? AND is_test=1')
  function isTest(file, symbol) {
    if (!files.has(file)) {
      if (isTestPath(file)) files.set(file, true)
      else {
        const tests = new Set()
        for (const row of symbols?.iterate(file) ?? []) {
          tests.add(row.symbol_id)
          tests.add(qualified(row))
        }
        files.set(file, tests)
      }
    }
    const tests = files.get(file)
    return tests === true || tests.has(symbol)
  }
  return row => isTest(row.source_file, row.source_symbol) || isTest(row.target_file, row.target_symbol)
}

// Query in display order, confidence last. This keeps equal references
// adjacent, so one streaming pass suffices for both pagination and totals.
function* uniqueEdges(rows, exclude) {
  let previous
  for (const row of rows) {
    if (previous && row.line === previous.line && edgeColumns.every(key => row[key] === previous[key])) continue
    previous = row
    if (safePath(row.source_file) && safePath(row.target_file) && !exclude?.(row)) yield row
  }
}

function narrowSearch(filters, args, q) {
  // SQLite LIKE only case-folds ASCII. Verify candidates against the actual
  // display labels later, including normalized constructors and opaque IDs.
  if (!q || !/^[ -~]{1,128}$/.test(q)) return
  const pattern = '%' + q.replace(/[!%_]/g, '!$&') + '%'
  const columns = ['source_file', 'target_file', 'source_symbol', 'target_symbol', 'context', 'relation']
  const candidates = columns.map(column => column + " LIKE ? ESCAPE '!'")
  for (const key of ['symbol_id', 'name']) {
    const symbols = "SELECT " + key + " FROM ir_symbols WHERE (coalesce(parent_name || '::','') || name) LIKE ? ESCAPE '!'"
    candidates.push('source_symbol IN (' + symbols + ')', 'target_symbol IN (' + symbols + ')')
  }
  args.push(...Array(candidates.length).fill(pattern))
  candidates.push("context='constructor'")
  filters.push('(' + candidates.join(' OR ') + ')')
}

function readSites(db, root, query) {
  const { mode = 'links', source_symbol, target_symbol, symbol } = query
  const source = parsePlace(query.source, source_symbol), target = parsePlace(query.target, target_symbol)
  const scope = parsePlace(query.scope, symbol)
  if ([source, target, scope].some(place => place.file && !safePath(place.file))) return unavailable('Invalid graph path.')
  const q = (query.q ?? '').trim().toLowerCase()
  const wantsInline = mode === 'links' && query.inline === '1'
  const network = wantsInline && query.network === '1'
  if (network && !source.file && !target.file && !scope.file) return unavailable('Choose a graph node or link.')
  const limit = network ? Number.MAX_SAFE_INTEGER : integer(query.limit, wantsInline ? 40 : 100, 1, 500)
  const inline = wantsInline && !network && limit <= 40
  const result = { available: true, sites: [], symbols: [], total: 0, offset: network ? 0 : integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit }
  if (mode === 'search') return searchSymbols(db, q, scope, result)
  const readLines = sourceReader(root, inline || network)
  const resolve = declarations(db, root, readLines)
  const selected = resolve.identify(scope)
  resolve.identify(source); resolve.identify(target)
  const incoming = ['incoming', 'impact', 'implementations'].includes(mode)
  const walk = ['chain', 'impact', 'implementations'].includes(mode)
  const maxDepth = walk ? integer(query.depth, 5, 1, 12) : 1
  const side = incoming ? 'target_file' : 'source_file'
  const args = []
  const filters = [constrainPath('source_file', source.file, args), constrainPath('target_file', target.file, args)]
  if (mode === 'links') filters.push('(' + constrainPath('source_file', scope.file, args) + ' OR ' + constrainPath('target_file', scope.file, args) + ')')
  else filters.push(constrainPath(side, scope.file, args))
  const relation = mode === 'chain' ? "relation='calls'" : mode === 'implementations' ? "relation IN ('extends','implements','conforms')" : '1'
  const select = 'SELECT rowid AS rowid, ' + edgeSelection(supportsTargetAnchor(db)) + ', confidence FROM ir_edges WHERE ' + relation
  let order = 'source_file, line, target_file, target_symbol, relation, source_symbol, context, target_anchor_line, confidence, rowid'
  if (wantsInline) {
    order = "CASE WHEN relation='calls' AND context IN ('method','lsp_definition','clang_compiler','clang_macro','clang_pointer','lsp_implementation') THEN 0 WHEN relation='calls' THEN 1 ELSE 2 END, " + order
    if (query.certain === '1') filters.push("(confidence IS NULL OR confidence='EXTRACTED' COLLATE NOCASE)")
    if (query.hidden) {
      filters.push('relation NOT IN (SELECT value FROM json_each(?))')
      args.push(JSON.stringify(query.hidden.split(',').map(kind => kind.trim()).filter(Boolean)))
    }
  } else if (!source.file && !target.file && !scope.file) {
    order = "CASE WHEN source_file <> target_file AND relation='calls' AND context IN ('method','lsp_definition','clang_compiler','clang_macro','clang_pointer','lsp_implementation') THEN 0 ELSE 1 END, " + order
  }
  if (!walk && query.line) { filters.push('line = ?'); args.push(Number(query.line)) }
  if (!walk && query.relation) { filters.push('relation = ?'); args.push(query.relation) }
  if (!walk && !source.file && !target.file && !scope.file) narrowSearch(filters, args, q)
  const ordered = select + ' AND ' + filters.join(' AND ') + ' ORDER BY ' + order
  const rows = uniqueEdges(db.prepare(ordered).iterate(...args), wantsInline && query.notests === '1' ? testFilter(db) : null)
  // Skip per-symbol resolution beyond the requested page for broad views.
  if (!walk && !q && !scope.symbol && !source.symbol && !target.symbol) {
    for (const edge of rows) {
      if (query.cross_language === '1' && !crossLanguage(edge)) continue
      if (query.bridge_kind && !edge.context?.startsWith('bridge:' + query.bridge_kind + '|')) continue
      if (result.total++ < result.offset || result.sites.length >= result.limit) continue
      result.sites.push(asSite(edge, resolve.source(edge), resolve.target(edge), 1))
    }
    if (network) result.limit = result.sites.length
    return withSourceLines(readLines, result, inline, query.snippets === '1')
  }
  const adjacent = db.prepare(select + ' AND ' + side + '=? ORDER BY ' + order)
  const seen = new Set(), expanded = new Set()
  let queue = []
  const byFile = new Map()
  const implementation = mode === 'implementations' && selected?.kind === 'method' && selected.parent_name ? selected : null
  const declarationsSeen = new Set()
  if (implementation) { scope.symbol = implementation.parent_name; scope.line = undefined }

  function visit(edge, depth, trail) {
    if (query.cross_language === '1' && !crossLanguage(edge)) return
    if (query.bridge_kind && !edge.context?.startsWith('bridge:' + query.bridge_kind + '|')) return
    let from = resolve.source(edge), to = resolve.target(edge, false)
    const start = incoming ? to : from, end = incoming ? from : to
    if (!trail) {
      if (!matches(source, from) || !matches(target, to)) return
      if (!matches(scope, start) && !(mode === 'links' && matches(scope, to))) return
    }
    if (walk) {
      // The same edge may be reached again through a cycle. Keep its compact
      // SQLite rowid, not a string copy of its two paths and symbol IDs.
      if (seen.has(edge.rowid)) return
      seen.add(edge.rowid)
    }
    let path = walk ? [...(trail ?? [trailItem(start)]), trailItem(end)] : undefined
    if (depth < maxDepth && end.id && (scope.file || scope.symbol || source.file || target.file)) {
      const destination = incoming || !to.unresolved ? end : resolve.target(edge).definition
      const key = destination?.file + '#' + destination?.id
      if (destination?.id && !expanded.has(key)) {
        expanded.add(key)
        queue.push({ end: destination, depth, path })
      }
    }
    if (implementation) {
      // Traverse through subinterfaces even when they don't redeclare a
      // method. Emit the real method bodies only once, including trait bodies.
      const override = resolve.implementation(from, implementation)
      if (!override) return
      const key = override.id ?? override.file + '#' + override.name
      if (declarationsSeen.has(key)) return
      declarationsSeen.add(key)
      from = override
      to = implementation
      path = [trailItem(to), ...path.slice(1, -1), trailItem(from)]
      edge = { ...edge, source_file: from.file, source_symbol: from.id ?? from.name, line: from.line,
        target_file: to.file, target_symbol: to.name, context: 'method', confidence: 'INFERRED' }
    }
    if (query.line && edge.line !== Number(query.line) || query.relation && edge.relation !== query.relation) return
    if (q && ![from.name, to.name, from.file, to.file, edge.relation, edge.context].some(text => text?.toLowerCase().includes(q))) return
    if (result.total++ < result.offset || result.sites.length >= result.limit) return
    result.sites.push(asSite(edge, from, implementation ? to : resolve.target(edge), depth, path))
  }
  for (const edge of rows) visit(edge, 1)
  while (queue.length) {
    const level = queue
    queue = []
    for (const { end, depth, path } of level) {
      if (!byFile.has(end.file)) {
        // Many symbols in a chain can live in one file. Read its adjacency
        // list once and route by exact symbol, avoiding unrelated siblings.
        const entries = Map.groupBy(uniqueEdges(adjacent.iterate(end.file)), edge =>
          incoming ? resolve.target(edge, false).id : resolve.source(edge).id)
        byFile.set(end.file, entries)
      }
      for (const edge of byFile.get(end.file).get(end.id) ?? []) visit(edge, depth + 1, path)
      byFile.get(end.file).delete(end.id)
    }
  }
  if (network) result.limit = result.sites.length
  return withSourceLines(readLines, result, inline, query.snippets === '1')
}

function snapshot(db, query) {
  const batch = Number(query.batch), site = Number(query.site)
  if (!Number.isSafeInteger(batch) || !Number.isSafeInteger(site) || batch <= 0 || site < 0 || !query.site) return { available: false }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ir_dependency_code' AND type IN ('table','view')").get()) return { available: false }
  const result = { available: false, before: {}, after: {} }
  const rows = db.prepare('SELECT phase, role, path, line, first_line, lines, truncated FROM ir_dependency_code WHERE history_id=? AND site_index=?')
  for (const row of rows.iterate(batch, site)) {
    if (!['before', 'after'].includes(row.phase) || !['target', 'source'].includes(row.role) || !safePath(row.path)) continue
    const lines = JSON.parse(row.lines)
    if (!Array.isArray(lines) || !lines.every(line => typeof line === 'string')) continue
    result[row.phase][row.role] = { path: row.path, line: row.line, firstLine: row.first_line, lines, truncated: !!row.truncated }
    result.available = true
  }
  return result.available ? result : { available: false }
}

async function readIndex({ root, id, query }) {
  if (!isAbsolute(root) || !/^[a-f0-9]{16}$/.test(id)) return unavailable('Invalid project.')
  const state = process.env.GRAPH_MAP_STATE || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'graph-map')
  const file = resolve(root, state, 'graphs', id, 'graph_ir.sqlite3')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true, timeout: 1000 })
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN')
    const workspace = db.prepare("SELECT value FROM ir_meta WHERE key='workspace_root'").get()
    if (workspace?.value !== root) return unavailable('The graph belongs to a different project.')
    if (query.mode === 'snapshot') return snapshot(db, query)
    if (query.mode === 'body') return readBodies(db, root, query)
    if (['requests', 'request-flow'].includes(query.mode)) {
      const readLines = sourceReader(root, true)
      return readRequestFlow(db, query, {
        safePath, readLines, symbolBody, resolve: declarations(db, root, readLines), codeLanguage,
        parsePlace, matches, edgeSelection, supportsTargetAnchor, uniqueEdges, testFilter,
      })
    }
    return readSites(db, root, query)
  } finally { db.close() }
}

if (workerData?.codeIndex && parentPort) {
  try { parentPort.postMessage(await readIndex(workerData)) }
  catch { parentPort.postMessage(unavailable('The code index is unavailable. Build or refresh the project graph.')) }
}
