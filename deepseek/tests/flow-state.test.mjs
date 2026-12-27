import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createStateEditor, stateFieldSchema, validStateFields } from '../module-ui/flow-state.mjs'

const field = (name, type = 'str', reducer = 'replace') => ({ name, type, reducer })

test('State offers the same type and reducer pairs that its import validator accepts', () => {
  const schema = stateFieldSchema()
  const all = [
    [['replace'], ['bool']],
    [['replace', 'add'], ['str', 'int', 'float', 'list[str]', 'list[int]', 'list[float]', 'list[dict]']],
    [['replace', 'merge'], ['dict', 'dict[str, str]', 'dict[str, int]', 'dict[str, float]', 'dict[str, bool]']],
    [['replace', 'add', 'add_messages'], ['list']],
    [['add_messages'], ['list[AnyMessage]']],
  ]
  assert.deepEqual(schema.types.slice().sort(), all.flatMap(([, types]) => types).sort())
  for (const [operations, types] of all) {
    for (const type of types) {
      assert.deepEqual(schema.reducers(type), operations)
      for (const reducer of ['replace', 'add', 'merge', 'add_messages', 'custom']) {
        assert.equal(validStateFields([field('events', type, reducer)]), operations.includes(reducer))
      }
    }
  }
})

test('State rejects reserved, private, ambiguous or malformed field names', () => {
  const invalid = [
    '', 'a'.repeat(65), 'has space', 'name\n', '0x', '_updates', 'x-y', 'имя',
    'class', 'None', 'async', 'metadata', 'interrupt_id', 'constructor', 'prototype',
    'API_KEY', 'password', 'authToken', 'privateKey', 'secret_value', 'access_key',
    ...Object.keys(stateFieldSchema().builtins),
  ]
  for (const name of invalid) assert.equal(validStateFields([field(name)]), false, name)
  assert.equal(validStateFields([field('A_1'), field('a_1'), field('z'.repeat(64))]), true)
  assert.equal(validStateFields([field('cost'), field('cost', 'float', 'add')]), false)
})

test('State enforces the canonical shape and count of user-defined fields', () => {
  const limit = Array.from({ length: 64 }, (_, i) => field('field_' + i))
  assert.equal(validStateFields(limit), true)
  assert.equal(validStateFields([...limit, field('extra')]), false)
  for (const invalid of [null, {}, [], [null], [false], ['str'], [{}], [{ name: 'value', type: 'int' }],
    [{ ...field('notes'), init: [] }], [field('tags', 'list[str] | None')], [field('a', 'dict[str,str]')],
    [field('a', 'str', 'operator.add')], [field('b', 1)], [field(null)]]) {
    assert.equal(validStateFields(invalid), false)
  }
})

test('State annotations match Python TypedDict syntax in the offline editor', () => {
  const { schema, valid, create } = runInNewContext([
    stateFieldSchema, validStateFields, createStateEditor,
    '({schema: stateFieldSchema(), valid: validStateFields, create: createStateEditor})',
  ].join('\n'))
  const values = [
    field('active', 'bool'), field('steps', 'list[str]', 'add'), field('scores', 'dict[str, float]', 'merge'),
    field('history', 'list[AnyMessage]', 'add_messages'), field('messages', 'list', 'add_messages'),
  ]
  assert.equal(valid(values), true)
  assert.deepEqual(values.map(schema.annotation), [
    'active: bool', 'steps: Annotated[list[str], add]', 'scores: Annotated[dict[str, float], or_]',
    'history: Annotated[list[AnyMessage], add_messages]', 'messages: Annotated[list, add_messages]',
  ])
  assert.equal(create({}).editing, false)
})
