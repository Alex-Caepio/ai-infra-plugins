import assert from 'node:assert/strict'
import test from 'node:test'
import { codeEndpoints, groupSites, historicalPair, explainCodeSite } from '../graph-ui/code-links.js'
import { siteKey } from '../graph-ui/code-view.js'
import { preferredCodeSite } from '../graph-ui/task-history.js'

const caller = 'src/AuditLog/Logger.php', target = 'src/AuditLog/Record.php'
function site(name, line) {
  return { source_file: caller, source_symbol: 'live:method:' + caller + ':Logger::entry', line: 66, relation: 'calls',
    target_file: target, target_symbol: 'Record::' + name, definition_file: target, definition_line: line }
}

test('two invocations on the same line have separate targets throughout semantic zoom', () => {
  const sites = [site('getMessage', 52), site('getTranslatable', 67)]
  assert.notEqual(siteKey(sites[0]), siteKey(sites[1]))
  for (const level of ['Folders', 'Files', 'Classes']) {
    assert.deepEqual(groupSites(sites, level).map(row => row.indices), [[0, 1]])
  }
  for (const level of ['Methods', 'Code']) {
    assert.deepEqual(groupSites(sites, level).map(row => row.indices), [[0], [1]])
  }
  assert.equal(codeEndpoints(sites[0]).source.symbol, 'Logger::entry')
  assert.deepEqual(codeEndpoints(sites[1]).target, { path: target, line: 67, symbol: 'Record::getTranslatable' })
})

test('inherited implementations and unresolved references do not point at the local class declaration', () => {
  const link = { source_file: 'public/index.php', target_file: 'src/Kernel.php', target_symbol: 'Kernel::handle', line: 28, relation: 'calls', target_line: 10 }
  assert.equal(codeEndpoints(link).target.line, undefined)
  const resolved = { ...link, inherited: true, definition_file: 'vendor/symfony/http-kernel/Kernel.php', definition_line: 184 }
  assert.equal(codeEndpoints(resolved).target.line, 184)
  assert.match(explainCodeSite(resolved), /inherited.*src\/Kernel\.php.*vendor\/symfony\/http-kernel\/Kernel\.php:184/)
})

test('historical code uses the correct phase and never substitutes today’s excerpt for a missing snapshot', () => {
  const link = { ...site('getMessage', 52), change: 'moved', previous_line: 17 }
  const snapshots = { before: { source: { lines: ['before'], firstLine: 17, line: 17 } },
    after: { source: { lines: ['after'], firstLine: 66, line: 66 } } }
  const moved = historicalPair(link, snapshots, true)
  assert.equal(moved.previous.source.line, 17)
  assert.equal(moved.previous.source.lines[0], 'before')
  assert.equal(moved.source.lines[0], 'after')
  assert.equal(moved.target.lines, undefined)
  const removed = historicalPair({ ...link, change: 'removed' }, snapshots)
  assert.equal(removed.source, undefined)
  assert.equal(removed.previous.source.line, 17)
  const old = historicalPair({ ...link, change: 'added' }, { available: false })
  assert.equal(old.previous, undefined)
  assert.equal(old.source.lines, undefined)
  assert.equal(old.historical, true)
})

test('Trajectory file selection takes priority, preserving the original snapshot index in a batch', () => {
  const sites = [{ ...site('old', 12), change: 'removed', source_file: 'a.php' },
    { ...site('replacement', 44), change: 'added', relation: 'imports' }, { ...site('replacement', 44), change: 'added' }]
  assert.equal(preferredCodeSite(sites), 2)
  assert.equal(preferredCodeSite(sites, ['a.php']), 0)
  assert.equal(preferredCodeSite(sites, [caller]), 2)
})
