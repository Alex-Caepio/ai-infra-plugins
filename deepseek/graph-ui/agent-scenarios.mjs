import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const sha = value => createHash('sha256').update(value).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const positive = value => Number.isSafeInteger(value) && value > 0
const revisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const runners = new Set(['node', 'npm', 'pytest', 'unittest', 'cargo', 'go', 'dotnet', 'phpunit', 'jest', 'vitest', 'maven', 'gradle'])
const maxBytes = 128 * 1024
const source = '.graph-map/scenarios.json'

// turnOutline truncates prompts. Match only a complete text-only first user
// message from the turn journal. Never return the prompt in the capture.
export function scenarioPromptHash(content) {
  if (!Array.isArray(content) || !content.length ||
      content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) return
  const prompt = content.map(block => block.text).join(' ').trim()
  if (prompt && prompt.length <= 8192) return sha(prompt)
}

class InvalidScenario extends Error {}
function requireValid(value, message) {
  if (!value) throw new InvalidScenario(message)
}
function fields(value, allowed) {
  requireValid(object(value) && Object.keys(value).every(key => allowed.includes(key)), 'Unexpected object or field.')
}
function file(path) {
  return typeof path === 'string' && path.length <= 512 && !/[\\:\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..')
}
function links(rows = []) {
  requireValid(Array.isArray(rows) && rows.length <= 32, 'Expected a list of up to 32 links.')
  return rows.map(row => {
    fields(row, ['source', 'target', 'relation'])
    const { source, target, relation } = row
    requireValid(file(source) && file(target), 'Link endpoints must be relative project files.')
    requireValid(relation === undefined || typeof relation === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(relation), 'Invalid link relation.')
    return { source, target, relation }
  })
}

function decode(data) {
  fields(data, ['version', 'scenarios'])
  requireValid(data.version === 1 && Array.isArray(data.scenarios) && data.scenarios.length <= 32,
    'Expected version 1 and a list of up to 32 scenarios.')
  const ids = new Set()
  return data.scenarios.map(item => {
    fields(item, ['id', 'version', 'revision', 'prompt', 'expectedLinks', 'forbiddenLinks', 'tests', 'noNewCycles', 'budgets'])
    const { id, version, revision, prompt, tests = [], noNewCycles = false, budgets = {} } = item
    requireValid(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id) && !ids.has(id),
      'Invalid or duplicate scenario ID.')
    ids.add(id)
    requireValid(positive(version), 'Expected a positive integer scenario version.')
    requireValid(typeof revision === 'string' && revisionPattern.test(revision), 'Expected a full lowercase Git commit ID.')
    requireValid(typeof prompt === 'string' && prompt.trim() && prompt.length <= 8192 && !prompt.includes('\0'),
      'Expected a text prompt of up to 8192 characters.')
    const expectedLinks = links(item.expectedLinks), forbiddenLinks = links(item.forbiddenLinks)
    requireValid(Array.isArray(tests) && tests.every(name => runners.has(name)) && new Set(tests).size === tests.length,
      'Expected unique, supported test runner names.')
    requireValid(typeof noNewCycles === 'boolean', 'Expected a boolean noNewCycles.')
    fields(budgets, ['durationMs', 'tokens', 'tools'])
    requireValid(Object.values(budgets).every(value => Number.isSafeInteger(value) && value >= 0),
      'Budgets must be nonnegative integers.')
    requireValid(expectedLinks.length || forbiddenLinks.length || tests.length || noNewCycles || Object.keys(budgets).length,
      'Expected at least one check.')
    const { durationMs, tokens, tools } = budgets
    const definition = { id, version, revision, promptHash: sha(prompt.trim()), expectedLinks, forbiddenLinks, tests,
      noNewCycles, budgets: { durationMs, tokens, tools } }
    return { ...definition, fingerprint: sha(JSON.stringify(definition)) }
  })
}

// The supported package target is Linux. Pin the directory descriptor while
// opening the file, so a concurrent symlink swap cannot redirect either open.
async function load(root) {
  const dir = await open(join(root, '.graph-map'), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  let handle
  try {
    handle = await open('/proc/self/fd/' + dir.fd + '/scenarios.json', constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const stat = await handle.stat()
    requireValid(stat.isFile() && stat.size <= maxBytes, 'Expected a regular file of up to 128 KiB.')
    const buffer = Buffer.alloc(maxBytes + 1)
    const { bytesRead } = await handle.read(buffer)
    requireValid(bytesRead === stat.size, 'File changed during capture.')
    let data
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))) }
    catch { throw new InvalidScenario('Invalid UTF-8 JSON.') }
    return { scenarios: decode(data), data }
  } finally {
    await handle?.close()
    await dir.close()
  }
}

// This is the only path that handles an unredacted prompt outside load().
// Used by the explicit, local command line runner, never by the Web API.
export async function scenarioForRun(root, id) {
  const { scenarios, data } = await load(root)
  const scenario = scenarios.find(item => item.id === id)
  requireValid(scenario, 'No such scenario.')
  return { scenario, prompt: data.scenarios.find(item => item.id === id).prompt.trim() }
}

export async function startingRevision(root) {
  const git = async (...args) => (await execute('git', ['--no-optional-locks', '--no-replace-objects',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, timeout: 3000, maxBuffer: 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C' },
  })).stdout
  try {
    if ((await git('rev-parse', '--show-toplevel')).trimEnd() !== root) return {}
    const rows = (await git('status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=none',
      '--', '.', ':(exclude)' + source)).split('\0')
    const revision = rows.find(row => row.startsWith('# branch.oid '))?.slice(13)
    if (revisionPattern.test(revision)) return { revision, clean: rows.every(row => !row || row.startsWith('# ')) }
  } catch { /* Missing Git, an unborn branch or an unbounded status cannot attest the starting state. */ }
  return {}
}

export async function captureScenarios(root) {
  try {
    const { scenarios } = await load(root)
    return scenarios.length ? { scenarios, ...await startingRevision(root) } : {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    return { error: source + ' · ' + (error instanceof InvalidScenario ? error.message : 'Cannot read local scenario definitions.') }
  }
}

const linkKey = ({ source, target, relation }) => source + '\0' + target + '\0' + (relation ?? '')
function indexLinks(graph, definitions) {
  if (!Array.isArray(graph?.files) || !Array.isArray(graph.links)) return
  const wanted = new Set(definitions.flatMap(item => [...item.expectedLinks, ...item.forbiddenLinks].map(linkKey)))
  const files = new Set(graph.files), result = new Set()
  for (const link of graph.links) {
    if (!object(link)) return
    const { source, target, relation, count } = link
    if (!files.has(source) || !files.has(target) || typeof relation !== 'string' || !relation || !positive(count)) return
    const pair = linkKey({ source, target })
    if (wanted.has(pair)) result.add(pair)
    if (wanted.has(pair + relation)) result.add(pair + relation)
  }
  return result
}

function finalTests(steps, childEdit = -1) {
  let latest = -1, seq = -1
  for (const step of steps) if (step.mutated) {
    latest = Math.max(latest, step.endedAt ?? Infinity)
    seq = Math.max(seq, step.seq)
  }
  const tests = new Map()
  for (const step of steps) {
    if (!step.testRunner || childEdit === null || step.startedAt <= childEdit || !(step.startedAt >= latest && step.seq > seq)) continue
    if (!tests.has(step.testRunner)) tests.set(step.testRunner, [])
    tests.get(step.testRunner).push(step)
  }
  return tests
}

function testCheck(report, runner, attempts = []) {
  const evidence = attempts.slice(0, 8).map(step => ({ stepId: step.id, callId: step.callId }))
  const failed = attempts.some(step => ['error', 'cancelled'].includes(step.status) || step.status === 'ok' && step.exitCode)
  const passed = attempts.length && attempts.every(step => step.status === 'ok' && step.exitCode === 0)
  const status = !report.available || report.partial ? 'unknown' : failed ? 'fail' : passed ? 'pass' : 'unknown'
  return { id: 'test-' + runner, title: 'Test runner · ' + runner, status, evidence,
    summary: status === 'unknown' ? 'No conclusive results for the final edit.' :
      failed ? 'Failed or stopped after the last edit.' : 'All observed runs after the last edit exited with 0.' }
}

function budgetChecks(report, definition, durationMs) {
  const complete = report.available && !report.partial
  const models = report.steps.filter(step => step.kind === 'model')
  const known = complete && models.length && models.every(step => !step.retryCount &&
    Number.isSafeInteger(step.inputTokens) && Number.isSafeInteger(step.outputTokens))
  const values = { durationMs, tools: complete ? report.stats.tools : null,
    tokens: known ? models.reduce((total, step) => total + step.inputTokens + step.outputTokens, 0) : null }
  const titles = { durationMs: 'Duration (ms)', tokens: 'Model tokens', tools: 'Tool calls' }
  return Object.entries(definition).filter(([, limit]) => limit !== undefined).map(([name, limit]) => {
    const value = values[name], known = Number.isSafeInteger(value)
    return { id: 'budget-' + name, title: titles[name], status: known ? value <= limit ? 'pass' : 'fail' : 'unknown',
      summary: (known ? value : 'Unavailable') + ' · limit ' + limit, evidence: [] }
  })
}

export function evaluateScenarios({ report, comparison, capture, promptHash }) {
  if (!capture?.scenarios?.length || !promptHash) return []
  const matching = capture.scenarios.filter(item => item.promptHash === promptHash)
  let links, tests
  const durationMs = Number.isSafeInteger(report.startedAt) && Number.isSafeInteger(report.endedAt) && report.endedAt >= report.startedAt
    ? report.endedAt - report.startedAt : null
  return matching.map(item => {
    const { id, version, revision, fingerprint } = item
    const comparable = capture.clean === true && capture.revision === revision
    const base = { id, version, revision, fingerprint, suite: report.suite + '+scenarios/1', durationMs, comparable }
    const checks = [{ id: 'revision', title: 'Starting revision', status: comparable ? 'pass' : 'unknown', evidence: [],
      summary: comparable ? 'Clean checkout · ' + revision.slice(0, 12) : !capture.revision ? 'Starting revision unavailable.' :
        !capture.clean ? 'The starting checkout had local changes.' : 'Expected ' + revision.slice(0, 12) + ', observed ' + capture.revision.slice(0, 12) + '.' }]
    if (!comparable || report.running || report.tree?.running) return { ...base, status: comparable ? 'pending' : 'unknown', checks }
    for (const key of ['turn', ...(item.noNewCycles ? ['new-cycles'] : [])]) {
      const check = report.evals.find(check => check.id === key)
      checks.push(check ?? { id: key, title: key, status: 'unknown', summary: 'Check unavailable.', evidence: [] })
    }
    for (const [kind, rows] of [['expected', item.expectedLinks], ['forbidden', item.forbiddenLinks]]) {
      if (rows.length && links === undefined) links = report.graphComplete ? indexLinks(comparison?.after, matching) ?? null : null
      for (const [index, { source, target, relation }] of rows.entries()) {
        const present = links?.has(linkKey({ source, target, relation }))
        checks.push({ id: kind + '-' + index, title: (kind === 'expected' ? 'Required' : 'Forbidden') + ' link · ' + (relation ?? 'any relation'),
          status: !links ? 'unknown' : present === (kind === 'expected') ? 'pass' : 'fail',
          summary: source + ' → ' + target + (!links ? ' · final graph unavailable' : present ? ' · present' : ' · absent'),
          evidence: [{ path: source, target }] })
      }
    }
    if (report.lastChildEditAt === null || report.lastChildEditAt > report.endedAt) {
      checks.push({ id: 'late-edit', title: 'Changes after checkpoint', status: 'unknown', evidence: [],
        summary: 'A child edited the workspace beyond the parent snapshot. Verify the later state in a new turn.' })
    }
    if (item.tests.length) tests ??= finalTests(report.steps, report.lastChildEditAt)
    checks.push(...item.tests.map(runner => testCheck(report, runner, tests.get(runner))), ...budgetChecks(report, item.budgets, durationMs))
    const status = checks.some(check => check.status === 'fail') ? 'fail' :
      checks.every(check => check.status === 'pass') ? 'pass' : 'unknown'
    return { ...base, status, checks }
  })
}

// A repair evaluates the captured acceptance conditions against the patched
// artifact, not a second run of the original agent prompt or its time budget.
export function evaluateRepairScenarios({definitions,graph,complete,cycles,tests}) {
  const links=complete?indexLinks(graph,definitions):null,byRunner=Map.groupBy(tests,test=>test.runner)
  return definitions.map(item=>{
    const checks=[]
    if(item.noNewCycles)checks.push({...cycles,id:'new-cycles'})
    for(const [kind,rows] of [['expected',item.expectedLinks??[]],['forbidden',item.forbiddenLinks??[]]])for(const [index,{source,target,relation}] of rows.entries()){
      const present=links?.has(linkKey({source,target,relation}))
      checks.push({id:`${kind}-${index}`,title:kind==='expected'?'Required dependency':'Forbidden dependency',status:!links?'unknown':present===(kind==='expected')?'pass':'fail',summary:`${source} → ${target}${links?(present?' · present':' · absent'):' · graph unavailable'}`,evidence:[{path:source,target}]})
    }
    for(const runner of item.tests??[]){
      const results=byRunner.get(runner)??[]
      const status=!results.length?'unknown':results.some(result=>result.status==='fail')?'fail':results.every(result=>result.status==='pass')?'pass':'unknown'
      checks.push({id:'test-'+runner,title:'Test runner · '+runner,status,summary:results.length?`${results.filter(result=>result.status==='pass').length}/${results.length} test runs passed on the repaired source.`:'No test execution was available for this runner.',evidence:results.map(result=>({testId:result.id}))})
    }
    if(Object.values(item.budgets??{}).some(limit=>limit!==undefined))checks.push({id:'agent-budgets',title:'Original agent execution budgets',status:'not-applicable',summary:'Agent execution budgets are measured on the originating task, not a repair validation.',evidence:[]})
    const applicable=checks.filter(check=>check.status!=='not-applicable')
    const status=!applicable.length?'not-applicable':applicable.some(check=>check.status==='fail')?'fail':applicable.every(check=>check.status==='pass')?'pass':'unknown'
    return {id:item.id,version:item.version,revision:item.revision,fingerprint:item.fingerprint,suite:'repair-validation/1',status,checks}
  })
}

export function aggregateScenarios(results) {
  const groups = new Map()
  for (const { id, version, revision, fingerprint, suite, comparable, status, durationMs } of results) {
    if (comparable === false || status === 'pending') continue
    const key = JSON.stringify([id, version, revision, fingerprint, suite])
    if (!groups.has(key)) groups.set(key, { id, version, revision, fingerprint, suite, total: 0, passed: 0, failed: 0, incomplete: 0, times: [] })
    const group = groups.get(key)
    group.total++
    if (status === 'pass') group.passed++
    else if (status === 'fail') group.failed++
    else { group.incomplete++; continue }
    if (Number.isSafeInteger(durationMs) && durationMs >= 0) group.times.push(durationMs)
  }
  return [...groups.values()].map(({ times, ...group }) => {
    const conclusive = group.passed + group.failed
    times.sort((a, b) => a - b)
    const n = times.length
    return { ...group, passRate: conclusive ? group.passed / conclusive : null,
      medianMs: n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null,
      p95Ms: n ? times[Math.ceil(n * 0.95) - 1] : null }
  })
}
