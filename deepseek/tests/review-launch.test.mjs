import test from 'node:test'
import assert from 'node:assert/strict'
import { reviewLaunch } from '../graph-ui/review-mode.js'

const snapshot = {
  id: 'snapshot', automatic: { limit: 1 },
  files: [{ diffAvailable: false }, { diffAvailable: true }, { diffAvailable: true }],
}

test('the review button targets the displayed snapshot and shows the configured scope', () => {
  for (const source of [{ head: 'work' }, { pr: { number: 12 } }, { task: { turn_seq: 42 } }]) {
    const launch = reviewLaunch({ ...snapshot, ...source })
    assert.deepEqual(launch.request, { action: 'start-review-task', id: 'snapshot' })
    assert.match(launch.hint, /1 of 3/)
  }
  assert.ok(reviewLaunch({ ...snapshot, automation: { status: 'completed' } }).request)
})

test('the review button never schedules empty, unavailable, busy or repair-locked comparisons', () => {
  for (const state of [
    { files: [] }, { files: [{ diffAvailable: false }] },
    { automation: { activeCycle: true } }, { consensus: { status: 'running' } },
    { consensusJob: { status: 'running' } },
    ...['starting', 'queued', 'running'].map(status => ({ automation: { status } })),
    ...['running', 'awaiting-approval', 'awaiting-review'].map(status => ({ repair: { status } })),
  ]) {
    const launch = reviewLaunch({ ...snapshot, ...state })
    assert.equal(launch.request, undefined)
    assert.ok(launch.hint)
  }
})
