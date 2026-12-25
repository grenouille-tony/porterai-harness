import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PorterAI } from '../dist/app.js'
import { createDynamicAdapter, createMockAdapter, createScriptedAdapter } from '../dist/llm/mock.js'
import { project } from '../dist/core/projection.js'
import { makeConfig } from './helpers.mjs'

const readMissingThenWrite = [
  {
    text: '先确认 hello.txt 不存在。',
    toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'hello.txt' } }],
  },
  {
    text: '现在创建它。',
    toolCalls: [{ id: 'c2', name: 'write_file', args: { path: 'hello.txt', content: 'hello from test\n' } }],
  },
  {
    text: '记录计划。',
    toolCalls: [
      {
        id: 'c3',
        name: 'todo_write',
        args: { todos: [{ id: '1', content: '创建 hello.txt', status: 'completed' }] },
      },
    ],
  },
  { text: '完成。', toolCalls: [] },
]

test('app：能力装配 + 写前必读 + 事件 + 投影', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter(readMissingThenWrite),
    skipMcp: true,
  })
  try {
    const caps = app.capabilities()
    const names = caps.tools.map((tool) => tool.name)
    for (const expected of ['read_file', 'write_file', 'edit_file', 'glob', 'grep', 'run_cmd', 'web_fetch', 'todo_write', 'memory_search']) {
      assert.ok(names.includes(expected), `缺少工具 ${expected}`)
    }
    assert.equal(caps.multiAgent.enabled, true)

    const runtime = await app.createSession()
    try {
      const result = await runtime.run('创建 hello.txt')
      assert.equal(result.ended.kind, 'completed')
      assert.equal(result.steps, 4)
      assert.ok(existsSync(join(config.workspace, 'hello.txt')))
      assert.equal(readFileSync(join(config.workspace, 'hello.txt'), 'utf8'), 'hello from test\n')

      const results = runtime.session.events.filter((event) => event.type === 'tool/result')
      assert.equal(results[0].data.isError, true)
      assert.equal(results[0].data.error.code, 'ENOENT')
      assert.equal(results[1].data.isError, false)

      const todoEvents = runtime.session.events.filter((event) => event.type === 'todo/updated')
      assert.equal(todoEvents.length, 1)

      const view = project(runtime.session, { cwd: config.workspace, createdAt: Date.now() })
      assert.equal(view.status.state, 'ended')
      assert.ok(view.items.some((item) => item.kind === 'tool' && item.name === 'write_file'))
      assert.equal(view.todos.length, 1)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('app：严格审批走 broker，批准与拒绝都写进日志', async () => {
  const { config, cleanup } = makeConfig()
  config.approval = 'strict'
  let approveNext = true
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter(readMissingThenWrite),
    skipMcp: true,
  })
  app.approvalBroker.setChannel((request) => {
    app.approvalBroker.resolve(request.id, approveNext, 'test')
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('创建 hello.txt')
      const requested = runtime.session.events.filter((event) => event.type === 'approval/requested')
      const decided = runtime.session.events.filter((event) => event.type === 'approval/decided')
      assert.equal(requested.length, 1)
      assert.equal(requested[0].data.tool, 'write_file')
      assert.equal(decided[0].data.approved, true)
      assert.equal(decided[0].data.by, 'test')
    } finally {
      await runtime.close()
    }

    approveNext = false
    const denied = await app.createSession()
    try {
      await denied.run('创建 hello.txt')
      const results = denied.session.events.filter((event) => event.type === 'tool/result')
      const write = results.find((event) => event.data.name === 'write_file')
      assert.equal(write.data.error.code, 'APPROVAL_REJECTED')
    } finally {
      await denied.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('app：严格审批没有通道时 fail-closed', async () => {
  const { config, cleanup } = makeConfig()
  config.approval = 'strict'
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter(readMissingThenWrite),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('创建 hello.txt')
      const write = runtime.session.events.find(
        (event) => event.type === 'tool/result' && event.data.name === 'write_file',
      )
      assert.equal(write.data.error.code, 'APPROVAL_UNAVAILABLE')
      assert.equal(existsSync(join(config.workspace, 'hello.txt')), false)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('app：子代理独立会话，父会话只收到结果', async () => {
  const { config, cleanup } = makeConfig()
  const parentScript = [
    {
      text: '派一个子代理。',
      toolCalls: [{ id: 'a1', name: 'subagent', args: { task: '子任务：统计一些东西' } }],
    },
    { text: '等它结束。', toolCalls: [{ id: 'a2', name: 'wait_agent', args: {} }] },
    { text: '子代理完成了。', toolCalls: [] },
  ]
  const adapter = createDynamicAdapter('test', (request) => {
    const last =
      [...request.messages].reverse().find((message) => message.role === 'user' && message.source === 'user')
        ?.text ?? ''
    if (last.includes('子任务：')) return { text: '子代理结果：42', toolCalls: [] }
    return parentScript.shift() ?? { text: '结束', toolCalls: [] }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('演示子代理')
      const agents = runtime.subagents.list()
      assert.equal(agents.length, 1)
      assert.equal(agents[0].status, 'done')
      assert.match(agents[0].output, /42/)
      const child = await app.store.read(agents[0].sessionId)
      assert.equal(child.loaded.header.parentSessionId, runtime.id)
      const parentResults = runtime.session.events.filter((event) => event.type === 'tool/result')
      assert.ok(parentResults.some((event) => event.data.name === 'wait_agent'))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('app：mock 适配器无需 API key，且明确标注离线', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('你好')
      assert.match(result.answer, /离线 mock 模式/)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('app：连续未知工具会注入重复调用提醒', async () => {
  const script = [
    { text: '', toolCalls: [{ id: 'u1', name: 'run_command', args: { command: 'Get-ChildItem' } }] },
    { text: '', toolCalls: [{ id: 'u2', name: 'run_command', args: { command: 'Get-ChildItem' } }] },
    { text: '', toolCalls: [{ id: 'u3', name: 'run_command', args: { command: 'Get-ChildItem' } }] },
    { text: '无法调用该工具，改为使用 run_cmd。', toolCalls: [] },
  ]
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter(script),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('检查工作区')
      assert.equal(result.ended.kind, 'completed')
      assert.equal(result.steps, 4)
      const reminders = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'repeat-tool-reminder',
      )
      assert.equal(reminders.length, 1)
      assert.match(reminders[0].data.text, /run_command/)
      assert.match(reminders[0].data.text, /run_cmd/)
      const results = runtime.session.events.filter((event) => event.type === 'tool/result')
      assert.match(results[0].data.content, /run_cmd/)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('app：关闭 web.search.enabled 后不注册 web_search', async () => {
  const { config, cleanup } = makeConfig()
  const previousKey = process.env.PORTERAI_TEST_SEARCH_KEY
  process.env.PORTERAI_TEST_SEARCH_KEY = 'search-secret'
  config.web.search.apiKeyEnv = 'PORTERAI_TEST_SEARCH_KEY'
  config.web.search.enabled = false
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  try {
    const names = app.capabilities().tools.map((tool) => tool.name)
    assert.equal(names.includes('web_search'), false)
    assert.equal(names.includes('web_fetch'), true)
  } finally {
    await app.close()
    if (previousKey === undefined) delete process.env.PORTERAI_TEST_SEARCH_KEY
    else process.env.PORTERAI_TEST_SEARCH_KEY = previousKey
    cleanup()
  }
})

test('app：有搜索凭据时注册 web_search 并报告 ready', async () => {
  const { config, cleanup } = makeConfig()
  const previousKey = process.env.PORTERAI_TEST_SEARCH_KEY
  process.env.PORTERAI_TEST_SEARCH_KEY = 'search-secret'
  config.web.search.apiKeyEnv = 'PORTERAI_TEST_SEARCH_KEY'
  config.web.search.maxQueries = 2
  const app = await PorterAI.create(config, { adapterFactory: () => createMockAdapter(), skipMcp: true })
  try {
    const caps = app.capabilities()
    assert.equal(caps.tools.some((tool) => tool.name === 'web_search'), true)
    assert.equal(caps.webSearch.enabled, true)
    assert.equal(caps.webSearch.ready, true)
    assert.equal(caps.webSearch.provider, 'deepseek-search-api')
    const searchTool = app.baseRegistry.entries().find((entry) => entry.tool.name === 'web_search')?.tool
    assert.equal(searchTool?.parameters.properties.queries.maxItems, 2)
  } finally {
    await app.close()
    if (previousKey === undefined) delete process.env.PORTERAI_TEST_SEARCH_KEY
    else process.env.PORTERAI_TEST_SEARCH_KEY = previousKey
    cleanup()
  }
})

test('app：达到 maxSteps 时进入收尾步骤，不执行工具并保留最终回答', async () => {
  const { config, cleanup } = makeConfig()
  config.maxSteps = 3
  const requests = []
  const adapter = createDynamicAdapter('test', (request) => {
    requests.push(request)
    if (request.messages.some((message) => message.role === 'user' && message.text.includes('步数预算已用尽'))) {
      return { text: '收尾答案', toolCalls: [] }
    }
    return {
      text: '继续调查',
      toolCalls: [{
        id: `call-${requests.length}`,
        name: 'todo_write',
        args: { todos: [{ id: '1', content: '继续', status: 'in_progress' }] },
      }],
    }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('完成一个长任务')
      assert.equal(result.ended.kind, 'max-steps')
      assert.equal(result.answer, '收尾答案')
      assert.equal(result.steps, 3)
      assert.equal(requests.length, 3)
      assert.equal(requests[0].tools.length > 0, true)
      assert.equal(requests[2].tools.length > 0, true)
      assert.ok(requests[2].messages.some((message) => message.role === 'user' && message.text.includes('步数预算已用尽')))
      assert.ok(runtime.session.events.some((event) => event.type === 'user/message' && event.data.source === 'finalization'))
      const lastHeader = runtime.session.events.filter((event) => event.type === 'request/header').at(-1)
      assert.equal(lastHeader.data.header.tools.length > 0, true)
      assert.equal(runtime.session.events.filter((event) => event.type === 'request/header').length, 1)
      const view = project(runtime.session, { cwd: config.workspace, createdAt: Date.now() })
      assert.equal(view.status.endedWith, 'max-steps')
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('app：maxSteps 收尾模型仍试图调用工具时不会执行，并返回非空兜底答案', async () => {
  const { config, cleanup } = makeConfig()
  config.maxSteps = 2
  let calls = 0
  const adapter = createDynamicAdapter('test', (request) => {
    calls += 1
    if (request.messages.some((message) => message.role === 'user' && message.text.includes('步数预算已用尽'))) {
      return { text: '', toolCalls: [{ id: 'ignored', name: 'todo_write', args: {} }] }
    }
    return {
      text: '继续调查',
      toolCalls: [{
        id: `call-${calls}`,
        name: 'todo_write',
        args: { todos: [{ id: '1', content: '继续', status: 'in_progress' }] },
      }],
    }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('完成一个长任务')
      assert.equal(result.ended.kind, 'max-steps')
      assert.match(result.answer, /已达到最大步数 2/)
      assert.equal(calls, 2)
      const toolCalls = runtime.session.events.filter((event) => event.type === 'tool/call')
      assert.equal(toolCalls.length, 1)
      const finalAssistant = runtime.session.events.filter((event) => event.type === 'assistant/message').at(-1)
      assert.equal(finalAssistant.data.toolCalls.length, 0)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})
