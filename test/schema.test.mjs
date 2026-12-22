import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateArgs } from '../dist/core/schema.js'
import { editFileTool } from '../dist/tools/fs.js'

const spec = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    mode: { type: 'string', enum: ['a', 'b'] },
    tags: { type: 'array', items: { type: 'string' } },
  },
  required: ['path'],
  additionalProperties: false,
}

test('schema：合法参数通过', () => {
  assert.deepEqual(validateArgs(spec, { path: 'a.txt', limit: 10, mode: 'a', tags: ['x'] }), [])
})

test('schema：缺必填、类型错误、越界、枚举、额外字段都能报出来', () => {
  const violations = validateArgs(spec, { limit: 0, mode: 'c', extra: true, tags: ['x', 2] })
  assert.ok(violations.some((line) => line.includes('path is required')))
  assert.ok(violations.some((line) => line.includes('limit must be >= 1')))
  assert.ok(violations.some((line) => line.includes('mode must be one of')))
  assert.ok(violations.some((line) => line.includes('extra is not allowed')))
  assert.ok(violations.some((line) => line.includes('tags[1] must be string')))
})

test('schema：整数与非整数区分', () => {
  assert.equal(validateArgs(spec, { path: 'x', limit: 1.5 }).some((line) => line.includes('must be integer')), true)
})

test('schema：未知类型不误杀（宁可放过）', () => {
  assert.deepEqual(validateArgs({ type: 'object', properties: { x: { type: 'unknown-type' } } }, { x: 123 }), [])
})

test('schema：edit_file 的批量 edits 参数可以通过模型参数校验', () => {
  assert.deepEqual(validateArgs(editFileTool.parameters, {
    path: 'a.txt',
    edits: [
      { old_string: 'a', new_string: 'b' },
      { old_string: 'c', new_string: 'd' },
    ],
  }), [])
})
