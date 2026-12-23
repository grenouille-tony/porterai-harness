import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PorterAI } from '../dist/app.js'
import { createDynamicAdapter } from '../dist/llm/mock.js'
import { orderTools, TOOL_ORDER_REST, validateToolOrder } from '../dist/core/tool-order.js'
import { makeConfig } from './helpers.mjs'

const tools = [{ name: 'write_file' }, { name: 'read_file' }, { name: 'bg_task' }]

test('工具顺序：默认按名称字典序，与输入顺序无关', () => {
  assert.deepEqual(orderTools(tools, undefined).map((tool) => tool.name), ['bg_task', 'read_file', 'write_file'])
  assert.deepEqual(
    orderTools([...tools].reverse(), undefined).map((tool) => tool.name),
    ['bg_task', 'read_file', 'write_file'],
  )
})

test('工具顺序：配置 toolOrder 时按列出顺序，其余工具在 rest 位置按名称排序', () => {
  const order = ['write_file', TOOL_ORDER_REST, 'read_file']
  assert.deepEqual(
    orderTools(tools, order).map((tool) => tool.name),
    ['write_file', 'bg_task', 'read_file'],
  )
  // knownNames 允许配置项暂时不可见（例如子代理会话里没有多智能体工具）。
  assert.deepEqual(
    orderTools([{ name: 'read_file' }], ['subagent', TOOL_ORDER_REST], new Set(['read_file', 'subagent'])).map(
      (tool) => tool.name,
    ),
    ['read_file'],
  )
})

test('工具顺序：未知名称与非法配置明确失败', () => {
  assert.throws(() => orderTools(tools, ['ghost', TOOL_ORDER_REST]), /未注册的工具/)
  assert.throws(() => validateToolOrder(['read_file']), /unlisted-tools/)
  assert.throws(() => validateToolOrder(['read_file', 'read_file', TOOL_ORDER_REST]), /重复列出/)
  assert.throws(() => validateToolOrder('read_file'), /必须是工具名数组/)
})

test('工具顺序：默认请求与 request/header 使用同一字典序', async () => {
  const { config, cleanup } = makeConfig()
  let names = []
  const adapter = createDynamicAdapter('test', (request) => {
    names = request.tools.map((tool) => tool.name)
    return { text: '完成。', toolCalls: [] }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('测试工具顺序')
      assert.deepEqual(names, [...names].sort())
      const header = runtime.session.events.find((event) => event.type === 'request/header')
      assert.deepEqual(header.data.header.tools.map((tool) => tool.name), names)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('工具顺序：配置的 toolOrder 同时作用于请求体与 request/header', async () => {
  const { config, cleanup } = makeConfig()
  config.toolOrder = ['todo_write', TOOL_ORDER_REST, 'read_file']
  let names = []
  const adapter = createDynamicAdapter('test', (request) => {
    names = request.tools.map((tool) => tool.name)
    return { text: '完成。', toolCalls: [] }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('测试工具顺序')
      const expected = [
        'todo_write',
        ...names.filter((name) => name !== 'todo_write' && name !== 'read_file').sort(),
        'read_file',
      ]
      assert.deepEqual(names, expected)
      const header = runtime.session.events.find((event) => event.type === 'request/header')
      assert.deepEqual(header.data.header.tools.map((tool) => tool.name), expected)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})
