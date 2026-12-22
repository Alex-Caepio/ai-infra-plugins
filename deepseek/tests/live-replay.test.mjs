import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveReplay } from '../graph-ui/live-replay.js'

const wait = (ms = 200) => new Promise(resolve => setTimeout(resolve, ms))
class FakeStream extends EventTarget {
  static opened = []
  constructor(url) { super(); this.url = url; this.closed = false; FakeStream.opened.push(this) }
  send(kind, data) { this.dispatchEvent(new MessageEvent(kind, { data: JSON.stringify(data) })) }
  close() { this.closed = true }
}

test('live scheduler coalesces graph and tool signals, tracks a turn boundary and closes both subscriptions', async () => {
  let task = { running: false, turn: null }, taskReads = 0
  let synced = [], activities = []
  const live = createLiveReplay({ EventSourceClass: FakeStream, graphEvents: 'graph', sessionEvents: 'session', pollMs: 10000,
    taskState: async () => { taskReads++; return task }, sync: async (state, flags) => { synced.push({ state, flags }); return { phase: state.running ? 'running' : 'idle' } }, onActivity: action => activities.push(action) })
  live.enable(); await wait(); assert.equal(taskReads, 1)
  const [graph, session] = FakeStream.opened.slice(-2)
  task = { running: true, turn: 12 }
  session.send('message', { kind: 'turn-start' })
  session.send('message', { kind: 'tool', activity: { callId: 'call', tool: 'write', status: 'running' } })
  graph.send('graph_status', { dependency_changes: { history_id: 5 } })
  graph.send('graph_status', { dependency_changes: { history_id: 6 } })
  await wait()
  assert.equal(synced.length, 2)
  assert.deepEqual(synced.at(-1), { state: task, flags: { state: true, graph: true, actions: true } })
  assert.equal(activities.at(-1).callId, 'call')
  graph.send('graph_status', { dependency_changes: { history_id: 7 } })
  await wait(); assert.equal(taskReads, 2, 'ordinary graph updates reuse the current turn state')
  live.disable(); assert.equal(graph.closed, true); assert.equal(session.closed, true)
  graph.send('graph_status', { dependency_changes: { history_id: 8 } }); await wait()
  assert.equal(synced.length, 3)
})
