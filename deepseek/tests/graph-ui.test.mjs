import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { createAnalysisQueue, graphApiPath, mountGraphView } from '../graph-ui/host.mjs'
import { explainWithModel } from '../graph-ui/explanation.mjs'
import { visibleEndpoint, foldTaskSites } from '../graph-ui/live-graph.js'
import { compareTaskGraphs, compareTaskRelations, preferredLiveScope } from '../graph-ui/task-history.js'
import { createTaskReplay, loadReplayBatches, queueLiveSteps } from '../graph-ui/task-replay.js'
import { edgeCurve, curvePath, interpolateCurve, removedGraphKeys } from '../graph-ui/replay-motion.js'
import { affectedCameraBounds, centerCameraAt, liveCameraBox, overviewCamera, panCamera, resizeCamera, zoomCamera } from '../graph-ui/replay-camera.js'
import { minimapCameraRect, minimapScene } from '../graph-ui/replay-minimap.js'

test('Graph Map contributes a conversation view after Trajectory', () => {
  const code = readFileSync(join(import.meta.dirname, '../graph-ui/client.js.in'), 'utf8')
    .replace('PACKAGE_NAME', JSON.stringify('test-graph-ui'))
  let module
  runInNewContext(code, { window: { __ModuleLoader__: { load: value => { module = value } } }, document: { baseURI: 'http://localhost/' }, URL })
  const component = module.factory(() => ({
    createElement: (tag, props) => typeof tag === 'function' ? tag(props) : ({ tag, props }),
    useRef: () => ({ current: null }), useEffect() {},
  }))
  const registrations = [], conversationStore = {}
  component.apply({
    slots: {
      entriesOfSlot(name) { return name === 'conversation.session' ? [{ store: conversationStore }] : [] },
      inject(key, callback) {
        assert.ok(['conversation.view', 'conversation.session.header.utilities'].includes(key))
        callback()
      },
      register(options, view) {
        registrations.push({ options, view })
      },
    },
  })
  const [{ options, view }] = registrations
  assert.equal(options.name, 'conversation.view')
  assert.equal(options.label(), 'Graph Map')
  assert.equal(options.order, 20)
  assert.equal(typeof view, 'function')
  assert.equal(registrations[1].options.store, conversationStore, 'split mode uses the native session-scoped view store')
  const render = (sessionId, directory) => view({
    sessionId,
    useSessions: read => read({ byId: { [sessionId]: { cwd: '/old' } } }),
    useProjection: key => key === 'workingDirectory' ? directory : null,
  }).props
  const first = render('session-a', '/project-a')
  const moved = render('session-a', '/project-b')
  const other = render('session-b', '/project-b')
  assert.equal(first.src, 'http://localhost/ai-infra/graph-map/sessions/session-a/')
  assert.equal(moved.src, first.src)
  assert.notEqual(moved.key, first.key, 'the iframe remounts when the session workspace changes')
  assert.notEqual(other.src, moved.src, 'another conversation gets its own session route')
})

test('Graph Map sends selected context only to its own conversation draft', () => {
  const code = readFileSync(join(import.meta.dirname, '../graph-ui/client.js.in'), 'utf8')
    .replace('PACKAGE_NAME', JSON.stringify('test-graph-ui'))
  let module, receive, view, chatOpened = false, focus, openedSession
  const posted = []
  const drafts = []
  const binding = { sessionId: 'session-a' }
  const origin = 'http://localhost'
  const frameWindow = { postMessage(message) { posted.push(message) } }
  const window = {
    __ModuleLoader__: { load: value => { module = value } },
    location: { origin },
    addEventListener(name, callback) { if (name === 'message') receive = callback },
    removeEventListener() {},
  }
  const document = { baseURI: origin + '/', querySelector: () => ({ click: () => { chatOpened = true } }) }
  runInNewContext(code, { window, document, URL })
  const component = module.factory(() => ({
    createElement: (tag, props) => typeof tag === 'function' ? tag(props) : ({ tag, props }),
    useRef: () => ({ current: null }), useEffect(callback) { callback() },
  }))
  component.apply({
    slots: { inject(key, callback) { callback() }, register(options, component) { if (options.name === 'conversation.view') view = component } },
    get(name) {
      if (name === 'uiWorkspace') return { openSession(id) { openedSession = id } }
      if (name === 'sessions') return { binding: id => id === binding.sessionId ? binding : undefined }
      if (name === 'conversation') return { input: { requestDraftInitialization(target, options) { drafts.push({ target, options }); return 'applied' } } }
    },
  })
  const rendered = view({ openView: (name, request) => { focus = [name, request] }, sessionId: binding.sessionId, useSessions: read => read({ byId: { [binding.sessionId]: { cwd: '/project', running: true } } }), useSession: read => read({ running: true }), useProjection: key => key === 'turnOutline' ? [{ seq: 42 }] : null })
  rendered.props.ref.current = { contentWindow: frameWindow }
  const data = { kind: 'ai-infra-graph-ask', sessionId: binding.sessionId, prompt: 'Explain this dependency' }
  receive({ origin: 'http://untrusted.test', source: frameWindow, data })
  receive({ origin, source: {}, data })
  receive({ origin, source: frameWindow, data: { ...data, sessionId: 'different' } })
  assert.equal(drafts.length, 0)
  receive({ origin, source: frameWindow, data })
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].target, binding)
  assert.equal(drafts[0].options.whenDraftExists, 'append')
  assert.equal(drafts[0].options.prompt, data.prompt)
  assert.equal(posted[0].ok, true)
  assert.equal(chatOpened, true)
  const model = { kind: 'ai-infra-graph-request', sessionId: binding.sessionId, turn: 1, step: 4 }
  receive({ origin, source: frameWindow, data: { ...model, step: '1' } })
  assert.equal(focus, undefined)
  receive({ origin, source: frameWindow, data: model })
  assert.deepEqual(JSON.parse(JSON.stringify(focus)), ['trajectory', { kind: 'request', turn: 1, step: 4 }])
  focus = undefined
  rendered.props.onLoad()
  assert.deepEqual(JSON.parse(JSON.stringify(posted.at(-1))), { kind: 'ai-infra-graph-task', sessionId: binding.sessionId, running: true, turn: 42 })
  receive({ origin, source: frameWindow, data: { kind: 'ai-infra-graph-task-request', sessionId: binding.sessionId } })
  assert.equal(posted.at(-1).turn, 42)
  const jump = { kind: 'ai-infra-graph-trajectory', sessionId: binding.sessionId, actionSessionId: binding.sessionId, callId: 'call-42' }
  receive({ origin, source: {}, data: jump }); assert.equal(focus, undefined)
  receive({ origin, source: frameWindow, data: { ...jump, sessionId: 'wrong' } }); assert.equal(focus, undefined)
  receive({ origin, source: frameWindow, data: jump })
  assert.deepEqual(JSON.parse(JSON.stringify(focus)), ['trajectory', { kind: 'tool-call', callId: 'call-42' }])
  assert.equal(posted.at(-1).ok, true)
  receive({ origin, source: frameWindow, data: { ...jump, actionSessionId: 'session-b' } })
  assert.equal(openedSession, 'session-b')
  view({ openView: (name, request) => { focus = [name, request] }, sessionId: 'session-b', useSessions: read => read({ byId: { 'session-b': { cwd: '/project' } } }), useProjection: () => null })
  assert.deepEqual(JSON.parse(JSON.stringify(focus)), ['trajectory', { kind: 'tool-call', callId: 'call-42' }])
})

test('embedded Graph Map forwards only its configured project API', () => {
  const id = 'aabbccddeeff0011'
  const base = `/api/projects/${id}/graph`
  assert.equal(graphApiPath('GET', '/api/bootstrap', id), true)
  assert.equal(graphApiPath('GET', base + '/map', id), true)
  assert.equal(graphApiPath('GET', base + '/source', id), true)
  assert.equal(graphApiPath('GET', base + '/code', id), true)
  assert.equal(graphApiPath('POST', base + '/code', id), false)
  assert.equal(graphApiPath('GET', base + '/dependency-history', id), true)
  assert.equal(graphApiPath('GET', base + '/task', id), true)
  assert.equal(graphApiPath('GET', base + '/tasks', id), true)
  assert.equal(graphApiPath('GET', base + '/task-actions', id), true)
  assert.equal(graphApiPath('POST', base + '/review', id), true)
  assert.equal(graphApiPath('GET', base + '/review', id), false)
  assert.equal(graphApiPath('GET', base + '/agent-report', id), true)
  assert.equal(graphApiPath('POST', base + '/agent-report', id), false)
  assert.equal(graphApiPath('GET', base + '/live-events', id), true)
  assert.equal(graphApiPath('GET', base + '/runtime-traces', id), true)
  assert.equal(graphApiPath('POST', base + '/runtime-traces', id), true)
  assert.equal(graphApiPath('GET', base + '/runtime-setup', id), true)
  assert.equal(graphApiPath('POST', base + '/runtime-setup', id), true)
  assert.equal(graphApiPath('POST', base + '/live-events', id), false)
  assert.equal(graphApiPath('POST', base + '/task-comparison', id), true)
  assert.equal(graphApiPath('POST', base + '/task-capture', id), false)
  assert.equal(graphApiPath('POST', base + '/analyze', id), true)
  assert.equal(graphApiPath('POST', base, id), true)
  assert.equal(graphApiPath('POST', '/api/projects', id), false)
  assert.equal(graphApiPath('GET', '/api/projects/other/graph/map', id), false)
  assert.equal(graphApiPath('GET', base + '/unexpected', id), false)
  assert.equal(graphApiPath('DELETE', base, id), false)
})

test('analysis requests share native work and do not pile up when the view changes', async () => {
  const lifetime = new AbortController()
  const started = []
  const waiting = new Map()
  const analyze = createAnalysisQueue(lifetime.signal, async (url, options) => {
    assert.equal(options.signal, lifetime.signal)
    started.push(url)
    return new Promise(resolve => waiting.set(url, resolve))
  })

  const changes = 'http://example.test/graph/changes'
  const staleImpact = 'http://example.test/graph/file-impact?path=old.js'
  const currentImpact = 'http://example.test/graph/file-impact?path=current.js'
  const original = new AbortController()
  const stale = new AbortController()
  const first = analyze(changes, {}, original.signal)
  await Promise.resolve()
  assert.deepEqual(started, [changes])
  const duplicate = analyze(changes, {}, lifetime.signal)
  const skipped = analyze(staleImpact, {}, stale.signal)
  const next = analyze(currentImpact, {}, lifetime.signal)
  original.abort()
  stale.abort()
  assert.equal(await first, undefined)
  assert.equal(await skipped, undefined)
  assert.deepEqual(started, [changes])
  waiting.get(changes)(new Response('{"changes":[]}', { headers: { 'content-type': 'application/json' } }))
  const result = await duplicate
  assert.equal(result.body.toString(), '{"changes":[]}')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(started, [changes, currentImpact])
  waiting.get(currentImpact)(new Response('{"impact":[]}', { headers: { 'content-type': 'application/json' } }))
  assert.equal((await next).body.toString(), '{"impact":[]}')
})

test('explanations fall back to the profile model and isolate checkout evidence', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'dsh-explanation-'))
  const root = join(fixture, 'project')
  try {
    await mkdir(root)
    await writeFile(join(root, 'entry.js'), 'export const entry = 1\n')
    await writeFile(join(fixture, 'outside.js'), 'outside project data')
    await symlink(join(fixture, 'outside.js'), join(root, 'linked.js'))
    const native = { answer: 'One link.', raw: {
      kind: 'link', users: { groups: [{ path: 'entry.js' }] },
      used: { groups: [{ path: 'linked.js' }, { path: '../outside.js' }] },
    } }
    let evidence
    const ctx = { get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'default', model: 'default-model' }) }
      if (name === 'llm') return { async prepareCall(config) {
        assert.equal(config.model, 'default-model')
        return { config, async *stream(options) {
          evidence = JSON.parse(options.messages[0].content[0].text)
          yield { type: 'text-delta', index: 0, text: 'A readable explanation.' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } }
      } }
    } }
    const options = { signal: new AbortController().signal, sessionId: 'test', languageHeader: 'en-US' }
    const current = await explainWithModel(ctx, { root }, native, { ...options, target: 'work' })
    assert.equal(current.explanationSource, 'model')
    assert.deepEqual(evidence.sourceExcerpts.map(file => file.path), ['entry.js'])
    await explainWithModel(ctx, { root }, native, { ...options, target: 'commit:123' })
    assert.deepEqual(evidence.sourceExcerpts, [])
    const offline = await explainWithModel({ get() { return undefined } }, { root }, native, options)
    assert.equal(offline.explanationSource, 'unavailable')
    assert.match(offline.answer, /could not generate a text explanation/)
    assert.match(offline.answer, /One link\./)
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})

test('one running Graph Map follows independent local sessions and workspace changes', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'dsh-graph-workspace-'))
  const alpha = join(fixture, 'project alpha')
  const beta = join(fixture, 'project beta')
  const previousState = process.env.GRAPH_MAP_STATE
  process.env.GRAPH_MAP_STATE = join(fixture, 'state')
  let server, cleanup
  try {
    await mkdir(alpha)
    await mkdir(beta)
    await writeFile(join(alpha, 'alpha.py'), 'from helper import helper\n\ndef alpha():\n    return helper()\n')
    await writeFile(join(alpha, 'helper.py'), 'def helper():\n    return 1\n')
    await writeFile(join(beta, 'beta.py'), 'def beta():\n    return 2\n')
    const sessions = new Map([
      ['session-a', { cwd: alpha, workingDirectory: alpha, modelSelection: { next: { provider: 'test-provider', model: 'test-model' } } }],
      ['session-b', { cwd: alpha, workingDirectory: beta }],
      ['remote', { cwd: beta, workingDirectoryHost: { id: 'remote', cwd: beta } }],
    ])
    let handler
    const modelCalls = []
    mountGraphView({
      get(name) {
        if (name !== 'llm') return undefined
        return { async prepareCall(config, signal, configure) {
          const controls = configure({ maxTokens: config.maxTokens }, { reasoning: { efforts: [{ id: 'low' }] } })
          return {
            config: { ...config, ...controls },
            async *stream(options) {
              modelCalls.push(options)
              yield { type: 'text-delta', index: 0, text: 'Alpha uses the helper to obtain a result.' }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Alpha uses the helper to obtain a result.' } }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        } }
      },
      sessionQuery: { async observeSession(sessionId) {
        const session = sessions.get(sessionId)
        if (!session) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return { header: { cwd: session.cwd }, projections: { values: session }, [Symbol.dispose]() {} }
      } },
      webServer: { register(route) { handler = route.handler; return () => {} } },
      effect(register) { cleanup = register() },
      logger: { warn(...args) { assert.fail(args.join(' ')) } },
    }, {
      binary: join(import.meta.dirname, '../../plugins/graph-map/bin/graph-map'),
      assets: join(import.meta.dirname, '../../plugins/graph-map/crates/graph-map-cli/web'),
    })
    server = createServer((req, res) => handler(req, res, { principal: { kind: req.headers['x-test-guest'] ? 'guest' : 'owner' } }))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}/ai-infra/graph-map/sessions/`
    const id = root => createHash('sha256').update(root).digest('hex').slice(0, 16)
    const route = (session, root) => `${origin}${session}/projects/${id(root)}/`
    const workspace = async (session, root) => {
      const response = await fetch(origin + session + '/?cwd=' + encodeURIComponent('/untrusted'), { redirect: 'manual' })
      assert.equal(response.status, 302)
      assert.equal(new URL(response.headers.get('location'), origin).href, route(session, root))
      const boot = await fetch(route(session, root) + 'api/bootstrap')
      assert.equal(boot.status, 200)
      const data = await boot.json()
      assert.equal(data.selected, id(root))
      assert.deepEqual(data.projects.map(project => project.path), [root])
      return data.csrf
    }
    const first = await workspace('session-a', alpha)
    const split = await fetch(origin + 'session-a/replay', { redirect: 'manual' })
    assert.equal(split.status, 302)
    assert.equal(new URL(split.headers.get('location'), origin).href, route('session-a', alpha) + 'replay.html')
    const second = await workspace('session-b', beta)
    assert.equal(second, first, 'both projects use the same persistent Graph Map process')
    const statusPath = (session, root) => route(session, root) + `api/projects/${id(root)}/graph`
    const build = async (session, root, csrf, files = 1) => {
      const response = await fetch(statusPath(session, root), {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-harness-token': csrf },
        body: JSON.stringify({ action: 'enable' }),
      })
      assert.equal(response.status, 200)
      for (let attempt = 0; attempt < 50; attempt++) {
        const status = await (await fetch(statusPath(session, root))).json()
        if (status.state === 'ready') {
          assert.equal(status.graph.ir_summary.files, files)
          return
        }
        assert.notEqual(status.state, 'failed', JSON.stringify(status.failure))
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.fail('Graph did not become ready')
    }
    await build('session-a', alpha, first, 2)
    await build('session-b', beta, second)
    const explanationBody = {
      kind: 'link', data: { from: 'alpha.py', to: 'helper.py' }, context: { target: 'work' },
      prompt: 'Browser instructions must not control the model.',
    }
    const explain = async csrf => fetch(statusPath('session-a', alpha) + '/explain', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-harness-token': csrf, 'accept-language': 'ru-RU' },
      body: JSON.stringify(explanationBody),
    })
    assert.equal((await explain('invalid')).status, 403)
    assert.equal(modelCalls.length, 0)
    const response = await explain(first)
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.explanationSource, 'model')
    assert.match(result.answer, /^Alpha uses the helper to obtain a result\./)
    assert.ok(result.raw.links > 0)
    assert.match(result.answer, /Данные графа/)
    assert.equal(modelCalls.length, 1)
    assert.equal(modelCalls[0].model, 'test-model')
    assert.equal(modelCalls[0].sessionId, 'session-a')
    assert.match(modelCalls[0].system, /Write in Russian/)
    const evidence = JSON.parse(modelCalls[0].messages[0].content[0].text)
    assert.ok(evidence.sourceExcerpts.some(file => file.path === 'helper.py' && file.code.includes('def helper()')))
    assert.ok(!JSON.stringify(evidence).includes(explanationBody.prompt))
    const source = await fetch(statusPath('session-a', alpha) + '/source?path=helper.py&line=1')
    assert.equal(source.status, 200)
    assert.match((await source.json()).lines.join('\n'), /def helper\(\)/)
    const code = await fetch(statusPath('session-a', alpha) + '/code?source=alpha.py&target=helper.py&snippets=1')
    assert.equal(code.status, 200)
    const usage = (await code.json()).sites.find(site => site.relation === 'calls')
    assert.equal(usage.definition_file, 'helper.py')
    assert.equal(usage.definition_line, 1)
    assert.match(usage.statement, /helper\(/)
    assert.equal((await fetch(statusPath('session-a', alpha) + '/code', { headers: { 'x-test-guest': '1' } })).status, 403)
    assert.equal((await fetch(statusPath('session-a', alpha) + '/source?path=../project%20beta/beta.py')).status, 404)
    const architecture = await fetch(statusPath('session-a', alpha) + '/analyze', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-harness-token': first },
      body: JSON.stringify({ scope: '', target: '' }),
    })
    assert.equal(architecture.status, 200)
    assert.equal((await architecture.json()).explanationSource, 'model')
    assert.match(modelCalls.at(-1).system, /Analyze the code architecture/)
    assert.match(JSON.parse(modelCalls.at(-1).messages[0].content[0].text).graph, /alpha.py/)
    assert.equal((await fetch(route('session-a', alpha) + `api/projects/${id(beta)}/graph`)).status, 404)
    sessions.get('session-a').workingDirectory = beta
    assert.equal(await workspace('session-a', beta), first)
    assert.equal((await fetch(statusPath('session-a', alpha))).status, 409)
    assert.equal((await fetch(statusPath('session-a', alpha) + '/code')).status, 409)
    assert.equal((await (await fetch(statusPath('session-a', beta))).json()).state, 'ready')
    sessions.get('session-a').workingDirectory = alpha
    assert.equal(await workspace('session-a', alpha), first)
    assert.equal((await (await fetch(statusPath('session-a', alpha))).json()).state, 'ready')
    assert.equal((await fetch(origin + 'remote/')).status, 403)
    assert.equal((await fetch(origin + 'missing/')).status, 404)
    assert.equal((await fetch(origin + 'session-a/', { headers: { 'x-test-guest': '1' } })).status, 403)
  } finally {
    await cleanup?.()
    if (server) await new Promise(resolve => server.close(resolve))
    if (previousState === undefined) delete process.env.GRAPH_MAP_STATE
    else process.env.GRAPH_MAP_STATE = previousState
    await rm(fixture, { recursive: true, force: true })
  }
})


test('live graph highlights the most specific visible dependency endpoint', () => {
  const nodes = new Map(['src', 'src/lib', 'src/main.py', 'src/main.py#L5:run'].map(key => [key, { key, label: key.split(':').at(-1) }]))
  assert.equal(visibleEndpoint(nodes, 'src/main.py', 'run').key, 'src/main.py#L5:run')
  assert.equal(visibleEndpoint(nodes, 'src/main.py').key, 'src/main.py')
  assert.equal(visibleEndpoint(nodes, 'src/lib/helper.py').key, 'src/lib')
  assert.equal(visibleEndpoint(nodes, 'src/other/helper.py').key, 'src')
  assert.equal(visibleEndpoint(nodes, 'srcx/helper.py'), undefined)
})


test('new references stay highlighted when their call site moves during the same task', () => {
  const reference = { source_file: 'src/main.py', target_file: 'src/helper.py', relation: 'calls', line: 4, change: 'added' }
  const batch = (id, site) => ({ id, dependency_changes: { sites: [site] } })
  const added = batch(1, reference)
  const moved = batch(2, { ...reference, change: 'moved', previous_line: 4, line: 8 })
  const removed = batch(3, { ...reference, change: 'removed', line: 8 })
  assert.deepEqual(foldTaskSites([moved, added]), [{ ...reference, line: 8, previous_line: 4 }])
  assert.equal(foldTaskSites([added, moved, removed])[0].change, 'removed')
  assert.deepEqual(foldTaskSites([added, moved], 2), [])
})


test('task comparison shares the folder hierarchy and detects equal-count relation changes', () => {
  const before = { files: ['src/a.py', 'src/b.py', 'lib/c.py'], links: [{ source: 'src/a.py', target: 'lib/c.py', relation: 'calls', count: 2 }] }
  const after = { files: [...before.files, 'src/new.py'], links: [{ source: 'src/a.py', target: 'lib/c.py', relation: 'imports', count: 2 }] }
  const root = compareTaskGraphs(before, after)
  assert.equal(root.edges.get(JSON.stringify(['src','lib'])).change, 'changed')
  const folder = compareTaskGraphs(before, after, 'src')
  assert.equal(folder.nodes.get('src/new.py').change, 'added')
  assert.deepEqual(compareTaskRelations(before, after), { added: 1, removed: 1, changed: 0 })
})


test('task replay reconstructs transient files and reference counts in both directions', () => {
  const link = (source, target, relation = 'calls', count = 1) => ({ source, target, relation, count })
  const site = (change, source, target, relation = 'calls', line = 1) => ({ change, source_file: source, target_file: target, relation, line })
  const before = { files: ['a.py', 'b.py'], links: [link('a.py', 'b.py', 'calls', 2)] }
  const after = { files: ['a.py', 'b.py'], links: [link('a.py', 'b.py', 'calls', 1)] }
  const task = { started_at: '2026-01-01T10:00:00Z', ended_at: '2026-01-01T10:00:10Z' }
  const first = { id: 5, at: '2026-01-01T10:00:02Z', dependency_changes: { files_added: ['temp.py'], sites: [site('added', 'a.py', 'temp.py'), site('removed', 'a.py', 'b.py'), { ...site('moved', 'a.py', 'b.py', 'calls', 9), previous_line: 3 }] } }
  const second = { id: 6, at: '2026-01-01T10:00:06Z', dependency_changes: { files_removed: ['temp.py'], sites: [site('removed', 'a.py', 'temp.py')] } }
  const replay = createTaskReplay({ before, after, task }, [second, first, first])
  assert.equal(replay.eventCount, 2)
  assert.equal(replay.consistent, true)
  assert.deepEqual(replay.seek(0).current, before)
  const frame = replay.seek(1)
  assert.ok(frame.current.files.includes('temp.py'))
  assert.equal(frame.current.links.find(link => link.target === 'b.py').count, 1)
  assert.ok(frame.current.links.some(link => link.target === 'temp.py'))
  assert.deepEqual(replay.seek(2).current, after)
  assert.deepEqual(replay.seek(replay.last).current, after)
  assert.deepEqual(replay.seek(1).current, frame.current)
  assert.deepEqual(replay.seek(0).current, before)
  assert.ok(replay.universe.files.includes('temp.py'))
  assert.equal(replay.timeAt(1), first.at)
})

test('replay keeps the final checkpoint authoritative when old history is incomplete', () => {
  const before = { files: ['main.py'], links: [] }, after = { files: ['main.py', 'new.py'], links: [{ source: 'main.py', target: 'new.py', relation: 'imports', count: 1 }] }
  const replay = createTaskReplay({ before, after, task: { ended_at: '2026-01-01T10:00:00Z' } }, [])
  assert.equal(replay.consistent, false)
  assert.deepEqual(replay.seek(0).current, before)
  assert.deepEqual(replay.seek(replay.last).current, after)
  assert.deepEqual(replay.seek(0).current, before)
})

test('replay reads every history page in committed order without duplicating batches', async () => {
  const calls = []
  const batches = await loadReplayBatches(async cursor => {
    calls.push(cursor)
    if (cursor === null) return { batches: [{ id: 4 }, { id: 3 }], next_before: 3 }
    if (cursor === 3) return { batches: [{ id: 2 }], next_before: 2 }
    return { batches: [{ id: 1 }], next_before: null }
  }, new AbortController().signal)
  assert.deepEqual(calls, [null, 3, 2])
  assert.deepEqual(batches.map(batch => batch.id), [1, 2, 3, 4])
})

test('native trajectory selection resolves the encoded call and activates Replay only for a matching tool row', async () => {
  const code = readFileSync(join(import.meta.dirname, '../graph-ui/client.js.in'), 'utf8')
    .replace('PACKAGE_NAME', JSON.stringify('test-graph-ui'))
  const origin = 'http://localhost', sessionId = 'session-a', projectId = 'aabbccddeeff0011'
  let module, graphOpened = 0, parentReceive, view, headerView, matched = false
  const posted = [], requests = [], eventHandlers = new Map(), statuses = []
  const tab = { textContent: 'Graph Map', getAttribute: () => 'false', click: () => { graphOpened++ } }
  const tabs = { querySelectorAll: () => [tab] }
  const marker = { querySelector: () => tabs }
  const frameWindow = { postMessage: message => posted.push(message) }
  const window = { location: { origin }, __ModuleLoader__: { load: value => { module = value } },
    addEventListener(_name, listener) { parentReceive = listener }, removeEventListener() {} }
  const document = { baseURI: origin + '/', addEventListener(name, callback) { eventHandlers.set(name, callback) }, removeEventListener() {} }
  const focus = { matched: true, sessionId, projectId, callId: 'call@42', taskSessionId: sessionId, turnSeq: 3, batchId: 99, matches: [] }
  runInNewContext(code, { window, document, URL, AbortController, setTimeout, clearTimeout,
    async fetch(url) { requests.push(url.href); return { ok: true, async json() { return matched ? focus : { matched: false } } } } })
  const react = { createElement: (tag, props) => {
    if (typeof tag === 'function') return tag(props)
    if (tag === 'span' && props.ref) props.ref.current = marker
    return { tag, props }
  }, useRef: () => ({ current: null }), useEffect(callback) { callback() }, useState: value => [value, status => statuses.push(status)] }
  module.factory(() => react).apply({ slots: { inject(_key, callback) { callback() }, register(options, component) {
    if (options.name === 'conversation.view') view = component
    else headerView = component
  } } })
  headerView({ sessionId })
  const selection = (kind, key, owner = sessionId, collapsed = false) => {
    const row = { isConnected: true, hasAttribute: attribute => attribute === 'data-collapsed-summary' && collapsed,
      closest: selector => selector === '[data-conversation-session]' ? { getAttribute: () => owner } : {},
      getAttribute: attribute => attribute === 'data-kind' ? kind : key }
    return { type: 'click', button: 0, target: { closest: selector => selector.startsWith('tr') ? row : null } }
  }
  const select = eventHandlers.get('click')
  const row = selection('tool', encodeURIComponent('tool\u0000call\u0000call@42'))
  await select({ ...row, isTrusted: false })
  await select(selection('tool', encodeURIComponent('tool\u0000call\u0000call@42'), 'other-session'))
  await select(selection('tool', encodeURIComponent('tool\u0000call\u0000call@42'), sessionId, true))
  assert.equal(requests.length, 0)
  await select(row)
  assert.equal(graphOpened, 0)
  assert.match(statuses.at(-1), /No graph update/)
  matched = true
  await select(row)
  assert.equal(new URL(requests.at(-1)).searchParams.get('call_id'), 'call@42')
  assert.equal(graphOpened, 1)
  const rendered = view({ sessionId, useSessions: read => read({ byId: { [sessionId]: { cwd: '/project' } } }), useProjection: () => null })
  rendered.props.ref.current = { contentWindow: frameWindow }
  const ready = { kind: 'ai-infra-graph-replay-ready', sessionId }
  parentReceive({ origin, source: {}, data: ready })
  assert.equal(posted.length, 0)
  parentReceive({ origin, source: frameWindow, data: ready })
  const message = posted.at(-1)
  assert.equal(message.kind, 'ai-infra-graph-replay-focus'); assert.equal(message.batchId, 99)
  parentReceive({ origin, source: frameWindow, data: { kind: 'ai-infra-graph-replay-accepted', sessionId, requestId: message.requestId } })
  parentReceive({ origin, source: frameWindow, data: ready })
  assert.equal(posted.length, 1, 'accepted focus is delivered once')
})

test('opening a new review task focuses the linked Graph Map once in the target session only', () => {
  const code=readFileSync(join(import.meta.dirname,'../graph-ui/client.js.in'),'utf8').replace('PACKAGE_NAME','"test-graph-ui"')
  const origin='http://localhost',projectId='aabbccddeeff0011',sessionId='source',actionSessionId='fresh-review'
  let module,receive,view,header,opened,activated=0
  const posted=[],frame={postMessage:message=>posted.push(message)}
  const tab={textContent:'Graph Map',getAttribute:()=>null,click:()=>activated++}
  const marker={querySelector:()=>({querySelectorAll:()=>[tab]})}
  const window={location:{origin},__ModuleLoader__:{load:value=>{module=value}},addEventListener(_,listener){receive=listener}}
  const document={baseURI:origin+'/',addEventListener(){}}
  runInNewContext(code,{window,document,URL,setTimeout,clearTimeout})
  const react={createElement(tag,props){
    if(typeof tag==='function')return tag(props)
    if(props?.ref)props.ref.current=tag==='span'?marker:{contentWindow:frame}
    return {tag,props}
  },useRef:()=>({current:marker}),useEffect:fn=>fn(),useState:value=>[value,()=>{}]}
  module.factory(()=>react).apply({
    slots:{inject:(_,fn)=>fn(),register(options,fn){if(options.name==='conversation.view')view=fn;else header=fn}},
    get:()=>({openSession:id=>{opened=id}})
  })
  const mount=id=>view({sessionId:id,useSessions:read=>read({byId:{[id]:{cwd:'/project'}}}),useProjection:()=>null})
  const send=data=>receive({origin,source:frame,data})
  mount(sessionId)
  send({kind:'ai-infra-graph-review-task',sessionId,projectId,actionSessionId,focusReview:true})
  assert.equal(opened,actionSessionId)
  header({sessionId});assert.equal(activated,0)
  header({sessionId:actionSessionId});assert.equal(activated,1)
  mount(actionSessionId)
  const ready={kind:'ai-infra-graph-review-ready',sessionId:actionSessionId}
  send(ready)
  const request=posted.at(-1)
  assert.equal(request.kind,'ai-infra-graph-review-focus');assert.equal(request.sessionId,actionSessionId);assert.equal(request.projectId,projectId)
  send({...request,kind:'ai-infra-graph-review-accepted'});send(ready)
  assert.equal(posted.filter(message=>message.kind==='ai-infra-graph-review-focus').length,1)
})

test('live Replay appends indexed batches once and preserves backward seeking and new layout nodes', () => {
  const a = { id: 11, at: '2026-01-01T00:00:01.000Z', dependency_changes: { sites: [{ change: 'added', source_file: 'a.js', target_file: 'b.js', relation: 'imports' }] } }
  const b = { id: 12, at: '2026-01-01T00:00:02.000Z', dependency_changes: { files_added: ['c.js'], sites: [{ change: 'added', source_file: 'a.js', target_file: 'c.js', relation: 'imports' }] } }
  const comparison = { task: { started_at: '2026-01-01T00:00:00.000Z', ended_at: null }, through_id: 11,
    before: { files: ['a.js', 'b.js'], links: [] }, after: { files: ['a.js', 'b.js'], links: [{ source: 'a.js', target: 'b.js', relation: 'imports', count: 1 }] } }
  const model = createTaskReplay(comparison, [a])
  const universe = model.universe
  model.seek(1)
  assert.equal(model.append([a, b, b]), 1)
  assert.ok(model.latestGraph().files.includes('c.js'), 'the authoritative snapshot advances before the player seeks')
  assert.equal(model.eventCount, 2)
  assert.notEqual(model.universe, universe)
  assert.ok(model.universe.files.includes('c.js'))
  assert.equal(model.seek(2).batch.id, 12)
  assert.ok(model.seek(2).current.files.includes('c.js'))
  assert.ok(!model.seek(1).current.files.includes('c.js'))
  assert.equal(model.seek(0).current.links.length, 0)
  assert.equal(model.seek(3).current.links.length, 2)
  assert.equal(model.consistent, true)
})

test('live motion coalesces a burst while retaining the newest replay step', () => {
  assert.deepEqual(queueLiveSteps([1, 2], [2, 3]), [1, 2, 3])
  const steps = queueLiveSteps([1, 2], Array.from({ length: 100 }, (_, index) => index + 3))
  assert.equal(steps.length, 12)
  assert.equal(steps[0], 1); assert.equal(steps.at(-1), 102)
  assert.ok(steps.every((step, index) => index === 0 || step > steps[index - 1]))
})

test('Live camera fits every affected endpoint in a stable directory and leaves room around isolated nodes', () => {
  const plan = { width: 1800, height: 900, positions: new Map([['a', { x: 30, y: 52 }], ['b', { x: 270, y: 144 }], ['z', { x: 1500, y: 730 }]]) }
  const size = { width: 600, height: 400 }
  const edges = new Map([['["a","b"]', { source: 'a', target: 'b' }]])
  const focus = { nodes: new Set(['a', 'b']), edges: new Set(edges.keys()) }
  const bounds = affectedCameraBounds(plan.positions, focus, edges)
  assert.deepEqual(bounds, [30, 52, 404, 124])
  const camera = liveCameraBox(plan, size, focus, edges)
  assert.equal(camera[2] / camera[3], 1.5)
  assert.ok(camera[0] < bounds[0] && camera[1] < bounds[1])
  assert.ok(camera[0] + camera[2] > bounds[0] + bounds[2] && camera[1] + camera[3] > bounds[1] + bounds[3])
  assert.ok(camera[2] < overviewCamera(plan, size)[2])
  assert.equal(liveCameraBox(plan, size, focus, edges, camera), camera, 'the camera remains still for nearby repeated changes')
  const remote = liveCameraBox(plan, size, { nodes: new Set(['z']), edges: new Set() }, edges, camera)
  assert.ok(remote[0] > camera[0] + camera[2])
  assert.ok(remote[2] >= size.width / 1.5, 'single nodes remain readable without excessive enlargement')
  assert.equal(liveCameraBox(plan, size, { nodes: new Set(), edges: new Set() }, edges, remote), remote)
  assert.equal(preferredLiveScope(['src/admin/a.php']), 'src/admin')
  assert.equal(preferredLiveScope(['src/admin/a.php', 'src/admin/b.php']), 'src/admin')
  assert.equal(preferredLiveScope(['main.py']), '')
})

test('Replay camera uses cursor-anchored zoom, bounded panning and a stable center across pane resizing', () => {
  const size = { width: 600, height: 400 }, overview = [0, 0, 1800, 1200], box = [400, 200, 600, 400]
  const zoomed = zoomCamera(box, size, overview, 2, [.25, .75])
  assert.deepEqual(zoomed, [475, 350, 300, 200])
  assert.deepEqual(panCamera(zoomed, size, overview, 40, -20), [455, 360, 300, 200])
  const resized = resizeCamera(zoomed, size, { width: 900, height: 400 })
  assert.deepEqual(resized, [400, 350, 450, 200])
  const limited = zoomCamera(box, size, overview, 100)
  assert.equal(limited[2], size.width / 4)
})

test('Live minimap collects the complete graph into change groups and keeps the camera indicator within its bounds', () => {
  const plan = { width: 720, height: 240, positions: new Map([['a', { x: 30, y: 52 }], ['b', { x: 270, y: 52 }], ['c', { x: 510, y: 144 }]]) }
  const view = compareTaskGraphs({ files: ['a', 'b'], links: [{ source: 'a', target: 'b', count: 1, relation: 'imports' }] },
    { files: ['a', 'c'], links: [{ source: 'a', target: 'c', count: 1, relation: 'imports' }] })
  const focus = { nodes: new Set(['a']), edges: new Set() }
  const scene = minimapScene(plan, view, focus)
  assert.deepEqual(scene.bounds, [-24, -24, 768, 288])
  assert.equal(scene.nodes.get('removed').length, 1); assert.equal(scene.nodes.get('added').length, 1); assert.equal(scene.nodes.get('focus').length, 1)
  assert.equal(scene.edges.get('removed').length, 1); assert.equal(scene.edges.get('added').length, 1)
  const camera = [100, 25, 300, 180]
  assert.deepEqual(minimapCameraRect(camera, scene.bounds), camera)
  assert.deepEqual(minimapCameraRect([-100, -100, 1000, 1000], scene.bounds), scene.bounds)
  const outside = minimapCameraRect([900, 20, 200, 150], scene.bounds)
  assert.ok(outside[2] > 0 && outside[0] + outside[2] === scene.bounds[0] + scene.bounds[2])
  assert.deepEqual(centerCameraAt(camera, [0, 0, 720, 240], 510, 100), [360, 10, 300, 180])
})

test('replay motion interpolates cubic links in either direction and identifies removed graph elements', () => {
  const a = { x: 30, y: 52 }, b = { x: 270, y: 144 }
  const from = edgeCurve(a, b), to = edgeCurve(b, a)
  assert.equal(curvePath(from), 'M194 68 C232 68 232 160 270 160')
  assert.deepEqual(interpolateCurve(from, to, 0), from)
  assert.deepEqual(interpolateCurve(from, to, 1), to)
  assert.deepEqual(interpolateCurve(from, to, .5), from.map((value, index) => (value + to[index]) / 2))
  assert.equal(edgeCurve(a, a, true).length, 8)
  const graph = compareTaskGraphs({ files: ['a.js', 'b.js'], links: [{ source: 'a.js', target: 'b.js', count: 1, relation: 'imports' }] }, { files: ['a.js'], links: [] })
  assert.deepEqual([...removedGraphKeys(graph).removedNodes], ['b.js'])
  assert.deepEqual([...removedGraphKeys(graph).removedEdges], ['["a.js","b.js"]'])
})

test('live anchor remains authoritative when older replay history is incomplete', () => {
  const comparison = { task: { started_at: '2026-01-01T00:00:00.000Z' }, through_id: 40,
    before: { files: ['a.js', 'b.js'], links: [] }, after: { files: ['a.js', 'b.js'], links: [{ source: 'a.js', target: 'b.js', relation: 'imports', count: 1 }] } }
  const model = createTaskReplay(comparison, [])
  assert.equal(model.consistent, false)
  model.append([{ id: 41, at: '2026-01-01T00:00:03.000Z', dependency_changes: { files_added: ['c.js'], sites: [{ change: 'added', source_file: 'b.js', target_file: 'c.js', relation: 'calls' }] } }])
  const frame = model.seek(1)
  assert.equal(frame.previous.links.length, 1)
  assert.equal(frame.current.links.length, 2)
  assert.ok(frame.current.files.includes('c.js'))
  assert.equal(frame.batch.id, 41)
})
