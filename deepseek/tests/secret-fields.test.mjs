import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { visualCatalog } from '../module-ui/catalog.mjs'
import { defaultDeepSeekStatus, readProvider, updateOpenAI, updateProvider } from '../module-ui/provider.mjs'

test('LangGraph sends a masked key only on submit, then clears the input', async () => {
  const catalog = visualCatalog(['langgraph-builder'])
  const code = readFileSync(new URL('../module-ui/client.js.in', import.meta.url), 'utf8')
    .replace('PACKAGE_NAME', '"test"').replace('MODULE_CATALOG', JSON.stringify(catalog))
  const posts = [], state = []
  const fields = [], submits = []
  let module, view, refresh
  runInNewContext(code, {
    window: { __ModuleLoader__: { load(value) { module = value } } },
    document: { baseURI: 'http://localhost/' }, URL, AbortController,
    fetch: async (url, options) => {
      posts.push({ path: url.pathname, inputs: JSON.parse(options.body).inputs })
      return { json: async () => ({ data: { message: 'Saved' } }) }
    },
  })
  const react = {
    useRef: () => ({}), useEffect: effect => effect(),
    useState(initial) {
      const i = state.push(typeof initial === 'function' ? initial() : initial) - 1
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }]
    },
    createElement(tag, props, ...children) {
      if (typeof tag === 'function') return tag(props)
      if (tag === 'input' && props.name === 'api_key') fields.push(props)
      if (tag === 'button' && children[0] === 'Refresh overview') refresh = props.onClick
      if (tag === 'form' && children.at(-1).text === 'Save key') submits.push(props.onSubmit)
      return { text: children[0] }
    },
  }
  module.factory(() => react).apply({ slots: {
    inject: (_, init) => init(), register(_, callback) { view = callback },
  } })
  view({ sessionId: 's1', useSessions: () => '/project', useProjection: () => null })
  assert.equal(fields.length, 2)
  assert.equal(submits.length, 2)
  refresh()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(posts.every(post => post.path.endsWith('/plan') && !('api_key' in post.inputs)))
  for (const [i, provider] of ['openai', 'deepseek'].entries()) {
    const field = fields[i]
    assert.equal(field.type, 'password')
    assert.equal(field.autoComplete, 'new-password')
    assert.equal(field.spellCheck, false)
    assert.equal(field.value, undefined)
    assert.equal(field.onChange, undefined)
    const key = 'sample-key-for-test-' + provider
    const input = { value: key }
    submits[i]({ preventDefault() {}, currentTarget: { elements: { namedItem: () => input } } })
    assert.equal(input.value, '')
    assert.equal(posts.at(-1).path, '/ai-infra/modules/langgraph-builder/save-' + provider)
    assert.equal(posts.at(-1).inputs.api_key, key)
    assert.equal(posts.at(-1).inputs.model_id, i ? 'deepseek-flash' : 'gpt-4.1-mini')
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(!JSON.stringify(state).includes('sample-key-for-test'))
})

test('provider keys are isolated by agent and provider, including rotation and removal', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'langgraph-settings-'))
  const root = join(temp, 'project')
  mkdirSync(root)
  const old = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = join(temp, 'config')
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = old
    rmSync(temp, { recursive: true, force: true })
  })
  const dir = join(process.env.XDG_CONFIG_HOME, 'ai-infra-langgraph')
  const name = 'my-agent'
  const hash = createHash('sha256').update(join(root, 'agents', name)).digest('hex')
  const openai = join(dir, hash + '.json')
  const deepseek = join(dir, hash + '.deepseek.json')
  const ai = { name, api_key: 'fixture-openai', model_id: 'gpt-4.1-mini' }
  const ds = { name, api_key: 'fixture-deepseek', model_id: 'deepseek-flash' }
  const read = path => JSON.parse(readFileSync(path, 'utf8'))
  assert.ok((await updateOpenAI(root, 'save-openai', ai)).data)
  const saved = await updateProvider(root, 'save-deepseek', ds)
  assert.ok(saved.data)
  assert.ok(!JSON.stringify(saved).includes(ds.api_key))
  for (const [path, { model_id, api_key }] of [[openai, ai], [deepseek, ds]]) {
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.deepEqual(read(path), { model_id, api_key })
  }
  for (const invalid of [{ model_id: ai.model_id }, { api_key: 'private value' }, { name: '../other' }]) {
    const result = await updateProvider(root, 'save-deepseek', { ...ds, ...invalid })
    assert.ok(result.error)
    assert.ok(!JSON.stringify(result).includes('private'))
    assert.equal(read(deepseek).api_key, ds.api_key)
  }
  const rotated = { api_key: 'fixture-new', model_id: 'deepseek-v4-pro' }
  await updateProvider(root, 'save-deepseek', { name, ...rotated })
  assert.deepEqual(read(deepseek), rotated)
  assert.equal(read(openai).api_key, ai.api_key)
  await updateProvider(root, 'save-deepseek', { ...ds, name: 'other' })
  await updateProvider(root, 'remove-openai', { name })
  assert.ok(!existsSync(openai))
  assert.deepEqual(read(deepseek), rotated)
  await updateProvider(root, 'remove-deepseek', { name })
  assert.ok(!existsSync(deepseek))
  assert.equal(readdirSync(dir).length, 1)
  assert.equal(read(join(dir, readdirSync(dir)[0])).api_key, ds.api_key)
  assert.deepEqual(readdirSync(root), [])
})

test('one shared DeepSeek credential covers projects and survives rotation without copying into agents', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'shared-provider-'))
  const old = process.env.XDG_CONFIG_HOME
  const config = process.env.XDG_CONFIG_HOME = join(tmp, 'config')
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = old
    rmSync(tmp,{recursive:true,force:true})
  })
  const root = join(tmp,'one'), other = join(tmp,'two')
  mkdirSync(root)
  mkdirSync(other)
  const dir = join(config,'ai-infra-langgraph')
  const shared = join(dir,'default.deepseek.json')
  const settings = { api_key: 'fixture-first', model_id: 'deepseek-flash' }
  const save = values => updateProvider(root,'save-default-deepseek',values)
  const load = (project=root, name='test') => readProvider(project,name,'deepseek')
  assert.deepEqual(await defaultDeepSeekStatus(root),{configured:false})
  assert.ok(!existsSync(config))
  assert.ok((await save({...settings,api_key:'invalid key'})).error)
  assert.ok((await save({...settings,model_id:'gpt-4.1-mini'})).error)
  assert.ok((await save({...settings,name:'test'})).error)
  assert.ok(!existsSync(config))
  assert.ok((await save(settings)).data)
  assert.equal(statSync(shared).mode & 0o777, 0o600)
  for (const project of [root,other]) {
    for (const name of ['test','another-agent']) assert.deepEqual(await load(project,name),{...settings,source:'default'})
    assert.deepEqual(readdirSync(project),[])
  }
  assert.deepEqual(readdirSync(dir),['default.deepseek.json'])
  await assert.rejects(readProvider(root,'test','openai'),{code:'ENOENT'})
  await assert.rejects(load(root,'../other'))
  await assert.rejects(load(tmp,'other'))
  const override = {...settings,api_key:'fixture-override'}
  await updateProvider(root,'save-deepseek',{...override,name:'test'})
  const rotated = {model_id:'deepseek-v4-pro',api_key:'fixture-second'}
  await save(rotated)
  assert.deepEqual(await load(),{...override,source:'agent'})
  assert.deepEqual(await load(other),{...rotated,source:'default'})
  const agent = join(dir,readdirSync(dir).find(file=>!file.startsWith('default.')))
  chmodSync(agent,0o644)
  await assert.rejects(load())
  chmodSync(agent,0o600)
  writeFileSync(agent,'damaged')
  await assert.rejects(load())
  await updateProvider(root,'remove-deepseek',{name:'test'})
  assert.deepEqual(await load(),{...rotated,source:'default'})
  symlinkSync(shared,agent)
  await assert.rejects(load())
  await updateProvider(root,'remove-deepseek',{name:'test'})
  chmodSync(shared,0o644)
  await assert.rejects(load())
  await assert.rejects(defaultDeepSeekStatus(root))
  assert.ok((await updateProvider(root,'remove-default-deepseek',{confirmed:false})).error)
  assert.ok(existsSync(shared))
  await updateProvider(root,'remove-default-deepseek',{confirmed:true})
  await assert.rejects(load(other),{code:'ENOENT'})
})
