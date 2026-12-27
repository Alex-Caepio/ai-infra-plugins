import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import recordings from '../../plugins/langgraph-builder/lab/recordings.json' with { type: 'json' }
import { callLab } from '../module-ui/host.mjs'
import { explainStep, lessons } from '../module-ui/lessons.mjs'

test('each exercise requires an observed result from its Python trace', () => {
  const cases = ['normal', 'normal', 'short', 'fork', 'normal', 'reject', 'timeout', 'recovery']
  const all = lessons()
  assert.equal(all.length, cases.length)
  for (const [i, lesson] of all.entries()) {
    const template = lesson.team ? 'review-team' : 'tool-loop'
    const sample = recordings[template][cases[i]]
    const fault = lesson.scenario ?? 'none'
    assert.ok(!lesson.check(sample.slice(0, 1), fault), lesson.title)
    assert.ok(lesson.check(sample, fault), lesson.title)
    for (const frame of sample) assert.ok(explainStep(frame, template, fault), frame.id)
  }
  assert.ok(all[5].check(recordings['review-team'].approve))
  assert.ok(!all[6].check(recordings['tool-loop'].transient, 'transient'))
  assert.ok(!all[7].check(recordings['tool-loop'].normal, 'none'))
})

test('the lab serves built-in Python and recordings without executing project files', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'langgraph-lab-'))
  const root = join(tmp, 'workspace')
  mkdirSync(root)
  const before = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = join(tmp, 'state')
  t.after(() => {
    if (before === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = before
    rmSync(tmp, { recursive: true, force: true })
  })
  const binary = resolve(import.meta.dirname, '../../plugins/ai-infra-mod/bin/langgraph-builder')
  const call = args => callLab(binary, root, { template: 'tool-loop', action: 'lesson', ...args })
  for (const invalid of [{ action: 'create' }, { template: '../x' }, { api_key: 'test' }, { python: 'other' }]) {
    assert.ok((await call(invalid)).error)
  }
  const { data } = await call({})
  assert.deepEqual(data.demo, recordings['tool-loop'])
  assert.match(data.source['agent/graph.py'], /add_conditional_edges/)
  assert.match(data.runner, /aupdate_state/)
  assert.deepEqual(data.completed, [])
  assert.deepEqual((await call({ action: 'complete', lesson: 5 })).data, { lesson: 5 })
  assert.deepEqual((await call({ template: 'review-team' })).data.completed, [5])
  assert.deepEqual(readdirSync(root), [])
})
