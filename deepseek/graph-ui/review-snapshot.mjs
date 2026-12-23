import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { evaluateGraph } from './graph-eval.mjs'
import { reachableReviewFiles } from './review-context.mjs'

const exec = promisify(execFile)
const maxFile = 2 * 1024 * 1024
const maxBytes = 160 * 1024 * 1024
const maxFiles = 30000
const maxEdges = 250000
const maxChangedText = 24 * 1024 * 1024
const hash = data => createHash('sha256').update(data).digest('hex')
const gitEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', GIT_OPTIONAL_LOCKS: '0' })
const git = (root, args, signal, options = {}) => exec('git', ['--no-optional-locks', '--no-replace-objects',
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
  cwd: root, env: gitEnv(), signal, timeout: 30000, maxBuffer: 8 * 1024 * 1024, ...options,
})
export const reviewPath = path => typeof path === 'string' && path.length > 0 && path.length <= 2048 &&
  !isAbsolute(path) && !/[\x00-\x1f\x7f\\]/.test(path) && path.split('/').every(part => part && !['.', '..', '.git'].includes(part))
const regularBlob = mode => mode === '100644' || mode === '100755'
const validOid = id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)

async function revision(root, ref, signal) {
  if (typeof ref !== 'string' || ref.length > 256 || !ref || ref.startsWith('-') || /[\x00-\x20\x7f]/.test(ref)) throw new Error('Invalid Git revision.')
  const id = (await git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], signal)).stdout.trim()
  if (!validOid(id)) throw new Error('Git revision unavailable.')
  return id
}

// Compare uncopied working files with Git's blob IDs. Hash exactly the size
// observed on the open descriptor, without running filters or buffering a blob.
async function largeBlob(fd, size, format, signal) {
  const digest = createHash(format).update('blob ' + size + '\0')
  const buffer = Buffer.allocUnsafe(128 * 1024)
  let binary = false
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted()
    const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
    if (!bytesRead) throw new Error('Working tree changed during capture.')
    const chunk = buffer.subarray(0, bytesRead)
    digest.update(chunk)
    binary ||= chunk.includes(0)
    offset += bytesRead
  }
  return { unsupported:true, oid:digest.digest('hex'), binary }
}

async function safeFile(root, path, format, signal) {
  const full = join(root, path)
  try {
    const info = await lstat(full)
    if (!info.isFile() || await realpath(full) !== full) return { unsupported: true }
    const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const current = await fd.stat()
      if (!current.isFile() || (current.size > maxFile && !format)) return { unsupported: true }
      const entry = current.size > maxFile ? await largeBlob(fd, current.size, format, signal) : { bytes:await fd.readFile() }
      const after = await fd.stat()
      if (entry.bytes?.length > maxFile || current.mtimeMs !== after.mtimeMs || current.size !== after.size || current.mode !== after.mode) throw new Error('Working tree changed during capture.')
      return { ...entry, mode: (current.mode & 0o111) ? '100755' : '100644' }
    } finally { await fd.close() }
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    if (error.message === 'Working tree changed during capture.') throw error
    return { unsupported: true }
  }
}

async function blobBatch(root, objects, signal) {
  const child = spawn('git', ['--no-replace-objects', 'cat-file', '--batch'], { cwd: root, env: gitEnv(), signal, stdio: ['pipe', 'pipe', 'ignore'] })
  const output = []
  let length = 0
  const exit = new Promise((ok, fail) => {
    child.once('error', fail)
    child.once('close', code => code === 0 ? ok() : fail(new Error('Git could not read review blobs.')))
  })
  // The maximum size was checked against ls-tree, and the stream is bounded.
  child.stdout.on('data', chunk => {
    length += chunk.length
    if (length > maxBytes + maxFiles * 128) child.kill()
    else output.push(chunk)
  })
  child.stdin.on('error', () => {})
  child.stdin.end(objects.map(row => row.oid).join('\n') + '\n')
  await exit
  const buffer = Buffer.concat(output)
  const result = new Map()
  let offset = 0
  for (const row of objects) {
    const end = buffer.indexOf(10, offset)
    const header = buffer.subarray(offset, end).toString('ascii')
    if (end < 0 || header !== row.oid + ' blob ' + row.size || buffer[end + 1 + row.size] !== 10) throw new Error('Git blob capture was incomplete.')
    result.set(row.path, buffer.subarray(end + 1, end + 1 + row.size))
    offset = end + 2 + row.size
  }
  return result
}

async function materialize(root, dest, ref, signal) {
  const entries = new Map(), missing = []
  let bytes = 0
  async function add(path, entry) {
    signal.throwIfAborted()
    if (!entry || !reviewPath(path)) return
    if (entry.unsupported || !entry.bytes || bytes + entry.bytes.length > maxBytes) {
      entries.set(path, { mode: entry.mode, unsupported: true, oid: entry.oid, binary: entry.binary })
      missing.push(path)
      return
    }
    const content = entry.bytes
    bytes += content.length
    const target = join(dest, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, { mode: 0o600 })
    entries.set(path, { digest: hash(content), size: content.length, mode: entry.mode })
  }
  if (ref === 'work') {
    const format = (await git(root, ['rev-parse', '--show-object-format'], signal)).stdout.trim()
    // Match Context Graph's runtime directories at the project root. Git applies
    // these exclusions to untracked files only, preserving tracked project files.
    const raw = (await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard',
      '--exclude=/memory-bank/local/', '--exclude=/project-brain/local/', '--exclude=/project-brain/control/',
      '--exclude=/project-brain/dynamic/', '--exclude=/project-brain/indexes/', '--exclude=/project-brain/archive/',
    ], signal)).stdout
    const paths = [...new Set(raw.split('\0').filter(reviewPath))].sort()
    if (paths.length > maxFiles) throw new Error('Too many files for a review snapshot.')
    // Copy only the regular files Git knows about. Symlinks and submodules
    // are recorded as unavailable and never traversed by the indexer.
    for (let i = 0; i < paths.length; i += 32) {
      const group = paths.slice(i, i + 32)
      const values = await Promise.all(group.map(path => safeFile(root, path, format, signal)))
      for (let j = 0; j < group.length; j++) await add(group[j], values[j])
    }
  } else {
    const raw = (await git(root, ['ls-tree', '-r', '-l', '-z', ref], signal)).stdout
    const entriesToRead = []
    let planned = 0
    const rows = raw.split('\0').filter(Boolean)
    if (rows.length > maxFiles) throw new Error('Too many files for a review snapshot.')
    for (const row of rows) {
      const tab = row.indexOf('\t')
      const [mode, type, oid, sizeText] = row.slice(0, tab).trim().split(/\s+/)
      const path = row.slice(tab + 1), size = Number(sizeText)
      if (!reviewPath(path)) continue
      if (type !== 'blob' || !regularBlob(mode) || !validOid(oid) || !Number.isSafeInteger(size) || size > maxFile || planned + size > maxBytes) {
        await add(path, { unsupported: true, mode, oid })
      } else {
        planned += size
        entriesToRead.push({ path, mode, oid, size })
      }
    }
    for (let i = 0; i < entriesToRead.length; i += 250) {
      const group = entriesToRead.slice(i, i + 250)
      const blobs = await blobBatch(root, group, signal)
      for (const row of group) await add(row.path, { mode: row.mode, bytes: blobs.get(row.path) })
    }
  }
  const fingerprint = hash(JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b))))
  return { entries, missing, fingerprint }
}

async function graph(binary, dest, state, signal) {
  const { stdout } = await exec(binary, ['--project', dest, '--state', state, '--json', 'build'], {
    cwd: dest, env: { ...gitEnv(), GRAPH_MAP_SEMANTIC: 'off' },
    signal, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
  })
  const result = JSON.parse(stdout)
  if (result.state !== 'ready' || !/^[a-f0-9]{16}$/.test(result.project_id)) throw new Error('Graph index unavailable.')
  const db = new DatabaseSync(join(state, 'graphs', result.project_id, 'graph_ir.sqlite3'), { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
    const files = db.prepare('SELECT path FROM ir_files ORDER BY path').all().map(row => row.path)
    const symbols = db.prepare('SELECT file_path AS path,symbol_id AS id,kind,name,parent_name AS parent,signature,start_line AS line,end_line AS endLine,body_fingerprint AS body,is_test AS test FROM ir_symbols ORDER BY file_path,start_line LIMIT ?').all(maxEdges + 1)
    const sites = db.prepare('SELECT source_file AS source,source_symbol AS sourceSymbol,target_file AS target,target_symbol AS targetSymbol,relation,line,target_anchor_line AS targetLine,confidence FROM ir_edges ORDER BY source_file,line LIMIT ?').all(maxEdges + 1)
    const complete = result.graph?.ir_summary?.truncated === false && sites.length <= maxEdges && symbols.length <= maxEdges
    sites.length = Math.min(sites.length, maxEdges)
    symbols.length = Math.min(symbols.length, maxEdges)
    const targetLines = new Map()
    for (const symbol of symbols) {
      const key = JSON.stringify([symbol.path, symbol.id])
      if (targetLines.has(key)) targetLines.set(key, null)
      else targetLines.set(key, symbol.line)
    }
    for (const site of sites) if (!site.targetLine && site.targetSymbol) site.targetLine = targetLines.get(JSON.stringify([site.target, site.targetSymbol])) ?? null
    const links = new Map()
    const paths = new Set(files)
    for (const site of sites) {
      paths.add(site.source); paths.add(site.target)
      const key = JSON.stringify([site.source, site.target, site.relation])
      if (!links.has(key)) links.set(key, { source: site.source, target: site.target, relation: site.relation, count: 0 })
      links.get(key).count++
    }
    return { files: [...paths], symbols, sites, links: [...links.values()], complete }
  } finally { db.close() }
}

const split = text => text === '' ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
const row = (kind, oldLine, newLine, text) => ({ kind, oldLine, newLine, text })

// Bounded LCS for changed regions. Large rewrites retain exact old/new rows
// and are explicitly marked coarse. Equal prefixes and suffixes remain mapped.
export function lineDiff(before, after, { ignoreWhitespace = false } = {}) {
  const a = split(before), b = split(after)
  const key = text => ignoreWhitespace ? text.trim().replace(/\s+/g, ' ') : text
  const ak = a.map(key), bk = b.map(key)
  let prefix = 0, tail = 0
  while (prefix < a.length && prefix < b.length && ak[prefix] === bk[prefix]) prefix++
  while (tail < a.length - prefix && tail < b.length - prefix && ak[a.length - tail - 1] === bk[b.length - tail - 1]) tail++
  const n = a.length - prefix - tail, m = b.length - prefix - tail
  const rows = []
  function same(i, j) { rows.push({ ...row('context', i + 1, j + 1, b[j]), ...(a[i] !== b[j] && { oldText: a[i] }) }) }
  for (let i = 0; i < prefix; i++) same(i, i)
  const coarse = n * m > 2000000
  const width = m + 1
  const table = coarse ? null : new Uint32Array((n + 1) * width)
  if (table) for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) table[i * width + j] = ak[prefix + i] === bk[prefix + j] ?
      1 + table[(i + 1) * width + j + 1] : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
  }
  let i = 0, j = 0
  while (i < n || j < m) {
    if (!coarse && i < n && j < m && ak[prefix + i] === bk[prefix + j]) same(prefix + i++, prefix + j++)
    else if (i < n && (coarse || j === m || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      rows.push(row('removed', prefix + i + 1, null, a[prefix + i])); i++
    } else { rows.push(row('added', null, prefix + j + 1, b[prefix + j])); j++ }
  }
  for (let k = tail; k > 0; k--) same(a.length - k, b.length - k)
  return { rows, coarse, newlineChanged: before.endsWith('\n') !== after.endsWith('\n') }
}

const symbolKinds = new Set(['method', 'function', 'constructor', 'class', 'interface', 'trait', 'struct', 'enum'])
function symbolChanges(before, after, rows) {
  const group = symbols => Map.groupBy(symbols.filter(s => symbolKinds.has(s.kind)), s => JSON.stringify([s.kind, s.parent, s.name, s.signature]))
  const old = group(before), current = group(after)
  const oldLines = rows.filter(r => r.kind === 'removed').map(r => r.oldLine)
  const newLines = rows.filter(r => r.kind === 'added').map(r => r.newLine)
  function touches(lines, sym) { return lines.some(line => line >= sym.line && line <= sym.endLine) }
  const result = []
  for (const key of new Set([...old.keys(), ...current.keys()])) {
    const left = old.get(key) ?? [], right = current.get(key) ?? []
    // Ambiguous overloads are kept as separate entries.
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const a = left[i], b = right[i]
      const status = !a ? 'added' : !b ? 'removed' : a.body !== b.body || touches(oldLines, a) || touches(newLines, b) ? 'modified' : 'unchanged'
      if (status !== 'unchanged') result.push({ name: [ (b ?? a).parent, (b ?? a).name ].filter(Boolean).join('::'), status, before: a ?? null, after: b ?? null })
    }
  }
  return result
}

function contentRead(root, path) {
  return safeFile(root, path).then(entry => {
    if (!entry?.bytes || entry.bytes.includes(0)) return null
    try { return new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes) } catch { return null }
  })
}

// The two temporary checkouts contain the exact bytes that were indexed.
// Archive only the reachable source files, in a project-local content store.
// A private digest key deduplicates unchanged files across revisions and tasks.
async function archiveSources(directory, snapshotRoot, entries, paths, signal) {
  if (!directory) return
  await mkdir(directory, { recursive:true, mode:0o700 })
  if (await realpath(directory) !== directory) throw new Error('Review source storage is unavailable.')
  const list = [...paths].filter(path => reviewPath(path) && entries.get(path)?.digest)
  const archived = new Set()
  for (let i=0;i<list.length;i+=16) {
    signal.throwIfAborted()
    await Promise.all(list.slice(i,i+16).map(async path => {
      const expected = entries.get(path).digest
      if (archived.has(expected)) return
      archived.add(expected)
      const existing = await safeFile(directory, expected)
      if (existing?.bytes && hash(existing.bytes) === expected) return
      const entry = await safeFile(snapshotRoot, path)
      if (!entry?.bytes || hash(entry.bytes) !== expected) return
      // Archive only text that can be supplied as source. Large or binary
      // files are not expanded outside the review snapshot's original limits.
      if (entry.bytes.includes(0)) return
      try { new TextDecoder('utf-8', { fatal:true }).decode(entry.bytes) } catch { return }
      const temporary = join(directory, '.' + randomUUID())
      try {
        await writeFile(temporary, entry.bytes, { mode:0o600, flag:'wx' })
        await rename(temporary, join(directory, expected))
      } finally { await rm(temporary, { force:true }) }
    }))
  }
}

function unchanged(a, b) {
  if (!a || !b || a.mode !== b.mode) return false
  if (a.unsupported || b.unsupported) return a.unsupported && b.unsupported && !!a.oid && a.oid === b.oid
  return a.digest === b.digest
}

async function compare({ root, binary, base, head, signal, baseline, terminal, sourceDirectory, lastCommitIfClean }) {
  if ((await git(root, ['rev-parse', '--show-toplevel'], signal)).stdout.trimEnd() !== root) throw new Error('Select the Git repository root for Review Mode.')
  let baseId = baseline ? 'task-before:' + baseline.fingerprint : await revision(root, base, signal)
  let headId = head === 'work' ? 'work' : await revision(root, head, signal)
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'graph-review-')))
  try {
    let beforeRoot = baseline?.directory ?? join(temp, 'before'), afterRoot = terminal?.directory ?? join(temp, 'after')
    if (!baseline) await mkdir(beforeRoot)
    if (!terminal) await mkdir(afterRoot)
    let left = baseline ?? await materialize(root, beforeRoot, baseId, signal)
    let right = terminal ?? await materialize(root, afterRoot, headId, signal)
    // Decide from the captured files before indexing. Reuse the pinned HEAD
    // as the new right side even if the branch moves during graph construction.
    if (lastCommitIfClean && left.entries.size === right.entries.size &&
        [...left.entries].every(([path, entry]) => unchanged(entry, right.entries.get(path)))) {
      const parents = await git(root, ['rev-list', '--parents', '-1', baseId], signal)
      const parent = parents.stdout.trim().split(' ')[1]
      if (!validOid(parent)) throw new Error('The latest commit has no available first parent. Choose another comparison.')
      headId = baseId
      afterRoot = beforeRoot
      right = left
      baseId = parent
      beforeRoot = join(temp, 'parent')
      await mkdir(beforeRoot)
      left = await materialize(root, beforeRoot, baseId, signal)
    }
    const emptyGraph = { files: [], links: [], symbols: [], sites: [], complete: false }
    const before = await graph(binary, beforeRoot, join(temp, 'state-before'), signal).catch(() => emptyGraph)
    signal.throwIfAborted()
    const after = await graph(binary, afterRoot, join(temp, 'state-after'), signal).catch(() => emptyGraph)
    signal.throwIfAborted()
    const oldSymbols = Map.groupBy(before.symbols, s => s.path), newSymbols = Map.groupBy(after.symbols, s => s.path)
    const files = [], contents = Object.create(null)
    const omitted = new Set([...left.missing, ...right.missing])
    let unchangedBinaries = 0
    let budget = maxChangedText
    for (const path of [...new Set([...left.entries.keys(), ...right.entries.keys()])].sort()) {
      const a = left.entries.get(path), b = right.entries.get(path)
      if (unchanged(a, b)) {
        if (a.binary || b.binary) unchangedBinaries++
        continue
      }
      const status = a?.unsupported || b?.unsupported ? 'unknown' : !a ? 'added' : !b ? 'removed' : 'modified'
      const file = { path, status, fingerprint: hash(JSON.stringify([path, a, b])), additions: null, deletions: null, symbols: [], diffAvailable: false }
      files.push(file)
      if (status === 'unknown' || (a?.size ?? 0) + (b?.size ?? 0) > budget) continue
      const oldText = a ? await contentRead(beforeRoot, path) : ''
      const newText = b ? await contentRead(afterRoot, path) : ''
      if (oldText === null || newText === null || split(oldText).length > 50000 || split(newText).length > 50000) continue
      const diff = lineDiff(oldText, newText)
      budget -= (a?.size ?? 0) + (b?.size ?? 0)
      file.diffAvailable = true
      file.additions = diff.rows.filter(r => r.kind === 'added').length
      file.deletions = diff.rows.filter(r => r.kind === 'removed').length
      file.symbols = symbolChanges(oldSymbols.get(path) ?? [], newSymbols.get(path) ?? [], diff.rows)
      contents[path] = { oldText, newText }
    }
    const changedPaths = files.map(file => file.path)
    // Commit-backed source can also be recovered from Git. Archiving both
    // phases allows historical review even when the working tree or refs move.
    await archiveSources(sourceDirectory, beforeRoot, left.entries, reachableReviewFiles(before, changedPaths), signal)
    await archiveSources(sourceDirectory, afterRoot, right.entries, reachableReviewFiles(after, changedPaths), signal)
    // Omitted source can hide dependencies. Unchanged binary artifacts cannot.
    const complete = before.complete && after.complete && omitted.size === unchangedBinaries
    return { version: 1, id: hash(JSON.stringify([baseId, headId, left.fingerprint, right.fingerprint])),
      base: baseId, head: headId, workFingerprint: right.fingerprint, files, contents, versions: { before: left.entries, after: right.entries },
      before, after, complete, omitted: omitted.size,
      cycles: evaluateGraph({ before, after, complete }) }
  } finally { await rm(temp, { recursive: true, force: true }) }
}

export async function reviewSourceSide(root, path, review, side, signal, sourceDirectory) {
  if (!reviewPath(path) || !review.versions || !['before','after'].includes(side)) return null
  signal?.throwIfAborted()
  const known = review.versions[side].get(path)
  if (!known || known.unsupported || !/^[a-f0-9]{64}$/.test(known.digest ?? '')) return null
  const captured = Object.hasOwn(review.contents ?? {}, path) ? review.contents[path] : null
  if (captured) {
    const text = captured[side === 'before' ? 'oldText' : 'newText']
    if (typeof text === 'string') return text
  }
  let bytes
  if (sourceDirectory) {
    const archived = (await safeFile(sourceDirectory, known.digest))?.bytes
    if (archived && hash(archived) === known.digest) bytes = archived
  }
  if (!bytes) {
    const ref = side === 'before' ? review.base : review.head
    if (ref === 'work' || typeof ref === 'string' && ref.startsWith('task-before:'))
      bytes = (await safeFile(root, path))?.bytes
    else if (typeof ref === 'string' && validOid(ref)) {
      try { bytes = (await git(root, ['cat-file', 'blob', ref + ':' + path], signal, { encoding:'buffer', maxBuffer:maxFile })).stdout }
      catch { signal?.throwIfAborted(); return null }
    }
  }
  signal?.throwIfAborted()
  if (!bytes || bytes.includes(0) || hash(bytes) !== known.digest) return null
  try { return new TextDecoder('utf-8', { fatal:true }).decode(bytes) } catch { return null }
}

export async function reviewSource(root, path, review, signal, sourceDirectory) {
  const [oldText, newText] = await Promise.all(['before','after'].map(side =>
    reviewSourceSide(root, path, review, side, signal, sourceDirectory)))
  return oldText === null || newText === null ? null : { oldText, newText }
}

export function buildReviewSnapshot(options, signal) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { review: true, ...options }, execArgv: [] })
  return new Promise((ok, fail) => {
    const aborted = () => worker.postMessage('abort')
    if (signal?.aborted) aborted()
    signal?.addEventListener('abort', aborted, { once: true })
    worker.once('message', data => data.error ? fail(new Error(data.error)) : ok(data))
    worker.once('error', fail)
    worker.once('exit', code => { signal?.removeEventListener('abort', aborted); if (code !== 0) fail(new Error('Review snapshot stopped.')) })
  })
}
export async function captureReviewWorkspace(root, signal) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'graph-review-task-')))
  try {
    const data = await buildReviewSnapshot({ root, captureDirectory: directory }, signal)
    return { ...data, directory }
  } catch (error) { await rm(directory, { recursive:true, force:true }); throw error }
}

if (workerData?.review) {
  const controller = new AbortController()
  parentPort.on('message', value => { if (value === 'abort') controller.abort() })
  try {
    const options = { ...workerData, signal: controller.signal }
    parentPort.postMessage(workerData.captureDirectory
      ? await materialize(options.root, workerData.captureDirectory, 'work', options.signal)
      : await compare(options))
  } catch (error) {
    parentPort.postMessage({ error: error.message === 'The operation was aborted' ? 'Review cancelled.' : String(error.message).slice(0, 300) })
  } finally { parentPort.close() }
}
