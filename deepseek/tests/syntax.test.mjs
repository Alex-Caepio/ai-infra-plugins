import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { syntaxTokens } from '../module-ui/syntax.mjs'

function colored(path, text) {
  const tokens = syntaxTokens(path, text)
  assert.equal(tokens.map(([, value]) => value).join(''), text)
  return tokens.filter(([kind]) => kind)
}

test('Python distinguishes decorators, functions, strings, numbers and comments', () => {
  const doc = 'r"""first\r\n# inside the docstring\r\n"""'
  const text = '@app.get("/")\r\nasync def ответ():\r\n    ' + doc +
    '\r\n    return len(f"#{0}") + 0.5e-2  # итог'
  assert.deepEqual(colored('agent/graph.py', text), [
    ['decorator', '@app.get'], ['string', '"/"'], ['keyword', 'async'], ['keyword', 'def'],
    ['name', 'ответ'], ['operator', ':'], ['string', doc], ['keyword', 'return'],
    ['builtin', 'len'], ['string', 'f"#{0}"'], ['operator', '+'], ['number', '0.5e-2'], ['comment', '# итог'],
  ])
  assert.deepEqual(colored('nodes.py', '"unfinished\nreturn 1\n'), [
    ['string', '"unfinished'], ['keyword', 'return'], ['number', '1'],
  ])
})

test('JSON keeps raw markup and escaped quotes inside values, apart from keys', () => {
  const label = JSON.stringify('Ответ "👋" <b>&</b>')
  assert.deepEqual(colored('source.flow.json', '{"prompt" : [' + label + ',-12.5,true,false,null]}'), [
    ['key', '"prompt"'], ['string', label], ['number', '-12.5'],
    ['builtin', 'true'], ['builtin', 'false'], ['builtin', 'null'],
  ])
})

test('TOML, pinned dependencies and Markdown use their own syntax', () => {
  const text = "[project.optional-dependencies]\nchat = ['a#b'] # note\n\"key\" = true\nx = 3"
  assert.deepEqual(colored('pyproject.toml', text), [
    ['keyword', '[project.optional-dependencies]'], ['key', 'chat'], ['operator', '='],
    ['string', "'a#b'"], ['comment', '# note'], ['key', '"key"'], ['operator', '='],
    ['builtin', 'true'], ['key', 'x'], ['operator', '='], ['number', '3'],
  ])
  assert.deepEqual(colored('requirements.lock', 'langchain-core==1.0.0\n'), [
    ['key', 'langchain-core'], ['operator', '=='], ['number', '1.0.0'],
  ])
  assert.deepEqual(colored('README.md', '# Agent\nRun `python`'), [
    ['keyword', '# Agent'], ['string', '`python`'],
  ])
  assert.deepEqual(colored('.gitignore', '*.pyc\n'), [])
  assert.deepEqual(syntaxTokens('tests/__init__.py', ''), [])
})

test('the standalone lexer bounds token counts and preserves incomplete source', () => {
  const embedded = runInNewContext('(' + syntaxTokens.toString() + ')')
  for (const text of ['"""' + '\\'.repeat(100001), 'return 1\n'.repeat(30000)]) {
    const tokens = embedded('main.py', text)
    assert.ok(tokens.length < 25000)
    assert.equal(tokens.map(([, value]) => value).join(''), text)
    assert.equal(tokens[0][0], text.startsWith('"') ? 'string' : 'keyword')
  }
})
