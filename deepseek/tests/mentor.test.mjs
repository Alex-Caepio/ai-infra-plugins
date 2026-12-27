import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { askMentor } from '../module-ui/mentor.mjs'
import { updateProvider } from '../module-ui/provider.mjs'

const input = {
  provider: 'deepseek', name: 'my-private-agent', template: 'review-team',
  question: 'Почему есть сразу два узла?', nodes: ['draft'], next: ['facts', 'policy'],
  fields: ['text', 'revision', 'status'], status: 'ready',
}
const credentials = {
  deepseek: { model_id: 'deepseek-flash', api_key: 'fixture-deepseek' },
  openai: { model_id: 'gpt-4.1-mini', api_key: 'fixture-openai' },
}
const reply = content => Response.json({ choices: [{ message: { content, reasoning_content: 'omit' } }] })

async function setup(t, providers = ['deepseek']) {
  const tmp = await mkdtemp(join(tmpdir(), 'langgraph-mentor-'))
  const root = join(tmp, 'workspace')
  await mkdir(root)
  const old = process.env.XDG_CONFIG_HOME
  const config = process.env.XDG_CONFIG_HOME = join(tmp, 'config')
  t.after(async () => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = old
    await rm(tmp, { recursive: true, force: true })
  })
  for (const id of providers) {
    assert.ok((await updateProvider(root, 'save-' + id, { name: input.name, ...credentials[id] })).data)
  }
  return { root, config, dir: join(config, 'ai-infra-langgraph') }
}

test('mentor sends only the question and graph metadata to the selected provider', async t => {
  const { root } = await setup(t, ['deepseek', 'openai'])
  const cases = [input, {
    ...input, provider: 'openai', template: 'tool-loop', nodes: ['tools'], next: ['model'], fields: ['messages'],
  }]
  for (const { name, provider, ...context } of cases) {
    const calls = []
    const result = await askMentor(root, { name, provider, ...context }, new AbortController().signal, async (url, opts) => {
      calls.push({ url, opts })
      return reply('  Проверьте следующий шаг.  ')
    })
    assert.deepEqual(result, { data: { message: 'Проверьте следующий шаг.' } })
    assert.equal(calls.length, 1)
    const [{ url, opts }] = calls
    const deepseek = provider === 'deepseek'
    assert.equal(url, deepseek ? 'https://api.deepseek.com/chat/completions' : 'https://api.openai.com/v1/chat/completions')
    assert.equal(opts.headers.authorization, 'Bearer ' + credentials[provider].api_key)
    assert.equal(opts.method, 'POST')
    assert.equal(opts.redirect, 'error')
    assert.ok(opts.signal instanceof AbortSignal)
    const body = JSON.parse(opts.body)
    assert.equal(body.model, credentials[provider].model_id)
    assert.equal(body.messages.length, 2)
    assert.match(body.messages[0].content, deepseek ? /merge_reviews/ : /add_messages/)
    assert.deepEqual(JSON.parse(body.messages[1].content), context)
    for (const privateValue of [root, name, ...Object.values(credentials).map(c => c.api_key)]) {
      assert.ok(!opts.body.includes(privateValue))
    }
  }
})

test('no provider call for invalid context, extra values, missing credentials or cancellation', async t => {
  const { root } = await setup(t)
  const request = t.mock.fn(() => reply('unexpected'))
  for (const overrides of [
    { state: { text: 'private' } }, { api_key: 'private' }, { name: '../here' }, { name: 'another-agent' },
    { provider: 'openai' }, { provider: 'other' }, { template: 'constructor' }, { question: ' ' },
    { question: 'x'.repeat(1001) }, { question: credentials.deepseek.api_key }, { nodes: ['model'] },
    { next: 'draft' }, { fields: ['text=private'] }, { status: 'private' },
  ]) {
    const result = await askMentor(root, { ...input, ...overrides }, undefined, request)
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /private|fixture/)
  }
  assert.ok((await askMentor(root, input, AbortSignal.abort(), request)).error)
  assert.equal(request.mock.callCount(), 0)
})

test('mentor uses the shared DeepSeek key and model only when the agent has no override', async t => {
  const { root } = await setup(t)
  const shared = { api_key:'fixture-shared-mentor', model_id:'deepseek-v4-pro' }
  await updateProvider(root, 'save-default-deepseek', shared)
  for (const [name, selected] of [[input.name,credentials.deepseek], ['other-agent',shared]]) {
    const result = await askMentor(root,{...input,name},undefined,async (url, opts) => {
      assert.equal(opts.headers.authorization,'Bearer ' + selected.api_key)
      assert.equal(JSON.parse(opts.body).model,selected.model_id)
      assert.ok(!opts.body.includes(selected.api_key))
      return reply('Готово')
    })
    assert.equal(result.data?.message, 'Готово')
  }
})

test('reading settings never creates a key directory and rejects unsafe local files', async t => {
  const { root, config, dir } = await setup(t, [])
  const request = t.mock.fn(() => reply('unexpected'))
  async function unavailable() {
    const result = await askMentor(root, input, undefined, request)
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /fixture|private/)
    assert.equal(request.mock.callCount(), 0)
  }
  await unavailable()
  await assert.rejects(readdir(config), { code: 'ENOENT' })
  await updateProvider(root, 'save-deepseek', { name: input.name, ...credentials.deepseek })
  const path = join(dir, (await readdir(dir))[0])
  await chmod(path, 0o644)
  await unavailable()
  await chmod(path, 0o600)
  await rename(path, path + '.old')
  await symlink(path + '.old', path)
  await unavailable()
  await rm(path)
  for (const bad of ['fixture', JSON.stringify({ ...credentials.deepseek, model_id: 'wrong' }), ' '.repeat(17000)]) {
    await writeFile(path, bad, { mode: 0o600 })
    await unavailable()
  }
})

test('provider failures and unexpected bodies cannot return secrets to the view', async t => {
  const { root } = await setup(t)
  const secret = credentials.deepseek.api_key
  for (const request of [
    () => { throw new Error(secret) },
    () => new Response(secret, { status: 401 }),
    () => new Response(secret, { status: 429 }),
    () => new Response(secret),
    () => reply('Token ' + secret),
    () => reply(''),
    () => reply('x'.repeat(6001)),
    () => Response.json({ padding: 'x'.repeat(65536), choices: [{ message: { content: 'unexpected' } }] }),
  ]) {
    const result = await askMentor(root, input, undefined, request)
    assert.ok(result.error)
    assert.doesNotMatch(JSON.stringify(result), /fixture|unexpected/)
  }
})
