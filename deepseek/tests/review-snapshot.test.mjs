import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { buildReviewSnapshot, captureReviewWorkspace } from '../graph-ui/review-snapshot.mjs'

const binary = join(import.meta.dirname, '../../plugins/graph-map/bin/graph-map')

async function fixture(t, initial, ...initArgs) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'graph-snapshot-test-')))
  const signal = AbortSignal.timeout(60000)
  const cleanup = path => t.after(() => rm(path, { recursive:true, force:true }))
  cleanup(root)
  const git = (...args) => execFileSync('git', args, { cwd:root, encoding:'utf8' }).trim()
  const write = async (path, data) => {
    await mkdir(dirname(join(root, path)), { recursive:true })
    await writeFile(join(root, path), data)
  }
  git('init', '-q', ...initArgs)
  for (const [path, data] of Object.entries(initial)) await write(path, data)
  git('add', '-f', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Initial')
  const capture = async () => {
    const snapshot = await captureReviewWorkspace(root, signal)
    cleanup(snapshot.directory)
    return snapshot
  }
  const compare = (baseline, terminal) => buildReviewSnapshot({
    root, binary, base:'HEAD', head:'work', baseline, terminal,
  }, signal)
  return { write, capture, compare, git }
}

test('workspace fingerprints and review diffs exclude untracked Context Graph state only', async t => {
  const tracked = 'memory-bank/local/tracked.js'
  const { write, capture, compare } = await fixture(t, { 'a.js':'export const a = 0', [tracked]:'export const b = 0' })
  const baseline = await capture()
  for (const path of [
    'memory-bank/local/retrieval-manifests/run.json', 'project-brain/local/runtime.lock',
    'project-brain/control/handoffs/task.md', 'project-brain/dynamic/tasks/task.md',
    'project-brain/archive/run.json', 'project-brain/indexes/active.json',
  ]) await write(path, 'generated hook state')
  const next = await capture()
  assert.equal(next.fingerprint, baseline.fingerprint)
  assert.deepEqual([...next.entries.keys()], ['a.js', tracked])

  await write('a.js', 'export const a = 1')
  await write(tracked, 'export const b = 1')
  await write('memory-bank/chunks/new.md', 'project documentation')
  await write('project-brain/localization/new.js', 'export const c = 1')
  const review = await compare()
  const expected = ['a.js', 'memory-bank/chunks/new.md', tracked, 'project-brain/localization/new.js']
  assert.deepEqual(review.files.map(file => file.path), expected)
  assert.deepEqual(Object.keys(review.contents), expected)
})

test('unchanged oversized binaries stay out of Git and task diffs but byte changes invalidate a repair', async t => {
  const asset = Buffer.alloc(2 * 1024 * 1024 + 1)
  const { write, capture, compare } = await fixture(t, { 'a.js':'export const a = 0', 'asset.bin':asset })
  const baseline = await capture()
  await write('a.js', 'export const a = 1')
  const edited = await capture()
  for (const review of [await compare(), await compare(baseline, edited)]) {
    assert.deepEqual(review.files.map(file => file.path), ['a.js'])
    assert.equal(review.complete, true)
    assert.equal(review.omitted, 1)
    assert.equal(review.contents['asset.bin'], undefined)
  }
  asset[asset.length - 1] = 1
  await write('asset.bin', asset)
  const changed = await capture()
  assert.notEqual(changed.fingerprint, edited.fingerprint)
  const review = await compare(edited, changed)
  assert.deepEqual(review.files.map(({ path, status, diffAvailable }) => [path, status, diffAvailable]),
    [['asset.bin', 'unknown', false]])
  assert.equal(review.complete, false)
})

test('oversized source in a SHA-256 repository remains omitted without a false change', async t => {
  const { compare } = await fixture(t, { 'large.js':Buffer.alloc(2 * 1024 * 1024 + 1, 'a') }, '--object-format=sha256')
  const review = await compare()
  assert.deepEqual(review.files, [])
  assert.equal(review.omitted, 1)
  assert.equal(review.complete, false)
  assert.equal(review.cycles.status, 'unknown')
})
