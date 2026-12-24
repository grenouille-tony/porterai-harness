import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PorterAI } from '../dist/app.js'
import { QuestionBroker } from '../dist/interaction/questions.js'
import { createScriptedAdapter } from '../dist/llm/mock.js'
import { makeConfig, waitFor } from './helpers.mjs'

const oneQuestion = {
  text: '先问一下。',
  toolCalls: [
    {
      id: 'q1',
      name: 'ask_user_question',
      args: {
        questions: [
          {
            id: 'mode',
            header: '选择方案',
            question: '要用哪种方式跑？',
            options: [
              { label: '快，先跑通 (Recommended)', description: '跳过边界检查' },
              { label: '稳，补齐测试', description: '慢一点但可回归' },
            ],
          },
        ],
      },
    },
  ],
}

/** 等工具结果出来前的最后一步文本。 */
const doneStep = { text: '按你的选择继续。', toolCalls: [] }

function askToolResult(runtime) {
  return runtime.session.events.find(
    (event) => event.type === 'tool/result' && event.data.name === 'ask_user_question',
  )
}

test('QuestionBroker：没有通道时返回 unavailable', async () => {
  const broker = new QuestionBroker({ timeoutMs: 1000 })
  const handle = broker.request({ sessionId: 's1', questions: [{ id: 'q', question: '继续吗？' }] })
  assert.equal(broker.hasChannel, false)
  assert.equal(broker.pendingCount, 0)
  assert.deepEqual(await handle.wait, { kind: 'unavailable', by: 'unavailable' })
})

test('QuestionBroker：resolve / cancel / timeout / close 都能结算且只结算一次', async () => {
  const broker = new QuestionBroker({ timeoutMs: 60 })
  const settled = []
  broker.onSettled = (request, outcome) => settled.push([request.id, outcome.kind])

  // resolve
  broker.setChannel(() => {})
  const answered = broker.request({ sessionId: 's1', questions: [{ id: 'q', question: '继续吗？' }] })
  assert.equal(broker.pendingCount, 1)
  assert.equal(broker.list().length, 1)
  assert.equal(broker.get(answered.request.id)?.sessionId, 's1')
  assert.equal(broker.resolve(answered.request.id, [{ id: 'q', selected: ['是'] }], 'test'), true)
  assert.deepEqual(await answered.wait, { kind: 'answered', answers: [{ id: 'q', selected: ['是'] }], by: 'test' })
  assert.equal(broker.resolve(answered.request.id, [], 'test'), false)

  // cancel
  const cancelled = broker.request({ sessionId: 's1', questions: [{ id: 'q', question: '继续吗？' }] })
  assert.equal(broker.cancel(cancelled.request.id, 'aborted'), true)
  assert.equal((await cancelled.wait).kind, 'cancelled')

  // timeout
  const timedOut = broker.request({ sessionId: 's1', questions: [{ id: 'q', question: '继续吗？' }] })
  assert.equal((await timedOut.wait).kind, 'timeout')

  // close
  const pending = broker.request({ sessionId: 's1', questions: [{ id: 'q', question: '继续吗？' }] })
  broker.close()
  assert.equal((await pending.wait).kind, 'shutdown')
  assert.equal(broker.hasChannel, false)
  assert.equal(broker.pendingCount, 0)
  assert.equal(settled.length, 4)
})

test('ask_user_question：回答进入工具结果、事件与提示词', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([oneQuestion, doneStep]),
    skipMcp: true,
  })
  try {
    const names = app.capabilities().tools.map((tool) => tool.name)
    assert.ok(names.includes('ask_user_question'))
    const captured = []
    app.questionBroker.setChannel((request) => {
      captured.push(request)
      app.questionBroker.resolve(
        request.id,
        [{ id: 'mode', selected: ['快，先跑通 (Recommended)'] }],
        'test',
      )
    })
    const runtime = await app.createSession()
    try {
      const section = runtime.promptAssembly().sections.find((item) => item.name === 'tool:ask_user')
      assert.ok(section !== undefined, '缺少 tool:ask_user 提示词段落')
      assert.match(section.text, /ask_user_question/)

      const result = await runtime.run('看看该用哪种方式')
      assert.equal(result.ended.kind, 'completed')
      assert.equal(captured.length, 1)
      assert.equal(captured[0].questions[0].multiSelect, undefined)
      assert.equal(captured[0].questions[0].options.length, 2)

      const toolResult = askToolResult(runtime)
      assert.equal(toolResult.data.isError, false)
      assert.deepEqual(JSON.parse(toolResult.data.content), {
        answers: [{ id: 'mode', selected: ['快，先跑通 (Recommended)'] }],
      })

      const requested = runtime.session.events.filter((event) => event.type === 'question/requested')
      const answered = runtime.session.events.filter((event) => event.type === 'question/answered')
      assert.equal(requested.length, 1)
      assert.equal(requested[0].data.questions[0].question, '要用哪种方式跑？')
      assert.equal(answered.length, 1)
      assert.equal(answered[0].data.outcome, 'answered')
      assert.equal(answered[0].data.by, 'test')
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('ask_user_question：没有通道时返回 QUESTION_UNAVAILABLE，不假装回答过', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([oneQuestion, doneStep]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('看看该用哪种方式')
      const toolResult = askToolResult(runtime)
      assert.equal(toolResult.data.isError, true)
      assert.equal(toolResult.data.error.code, 'QUESTION_UNAVAILABLE')
      const answered = runtime.session.events.find((event) => event.type === 'question/answered')
      assert.equal(answered.data.outcome, 'unavailable')
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('ask_user_question：子代理调用返回 DELEGATED_CALLER', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([oneQuestion, doneStep]),
    skipMcp: true,
  })
  app.questionBroker.setChannel((request) => {
    app.questionBroker.resolve(request.id, [{ id: 'mode', selected: [] }], 'test')
  })
  try {
    const child = await app.createSession({ depth: 1, parentSessionId: 'parent' })
    try {
      await child.run('子任务')
      const toolResult = askToolResult(child)
      assert.equal(toolResult.data.isError, true)
      assert.equal(toolResult.data.error.code, 'DELEGATED_CALLER')
      assert.equal(child.session.events.some((event) => event.type === 'question/requested'), false)
    } finally {
      await child.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('ask_user_question：无效参数被拒绝（重复 id / 超过上限 / 多选但没有选项）', async () => {
  const { config, cleanup } = makeConfig()
  const invalidArgs = {
    text: '参数不对。',
    toolCalls: [
      {
        id: 'q1',
        name: 'ask_user_question',
        args: {
          questions: [
            { id: 'dup', question: '第一个问题？' },
            { id: 'dup', question: '第二个问题？' },
          ],
        },
      },
      {
        id: 'q2',
        name: 'ask_user_question',
        args: {
          questions: [{ id: 'multi', question: '选哪些？', multi_select: true }],
        },
      },
      {
        id: 'q3',
        name: 'ask_user_question',
        args: {
          questions: Array.from({ length: 6 }, (_, index) => ({ id: `q${index}`, question: `问题 ${index}？` })),
        },
      },
    ],
  }
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([invalidArgs, doneStep]),
    skipMcp: true,
  })
  app.questionBroker.setChannel((request) => {
    app.questionBroker.resolve(request.id, [], 'test')
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('参数校验')
      const results = runtime.session.events.filter(
        (event) => event.type === 'tool/result' && event.data.name === 'ask_user_question',
      )
      assert.equal(results.length, 3)
      for (const result of results) {
        assert.equal(result.data.isError, true)
        assert.equal(result.data.error.code, 'INVALID_ARGS')
      }
      assert.equal(runtime.session.events.some((event) => event.type === 'question/requested'), false)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('ask_user_question：工具预算覆盖 toolTimeoutMs，但仍受 questionTimeoutMs 约束', async () => {
  const { config, cleanup } = makeConfig()
  config.toolTimeoutMs = 60
  config.questionTimeoutMs = 2000
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([oneQuestion, doneStep]),
    skipMcp: true,
  })
  app.questionBroker.setChannel((request) => {
    // 比 toolTimeoutMs 慢，但比 questionTimeoutMs 快：默认预算会误杀，工具自己的预算不会。
    setTimeout(() => app.questionBroker.resolve(request.id, [{ id: 'mode', selected: [] }], 'test'), 150)
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('慢一点回答')
      const toolResult = askToolResult(runtime)
      assert.equal(toolResult.data.isError, false)
      assert.deepEqual(JSON.parse(toolResult.data.content), { answers: [{ id: 'mode', selected: [] }] })
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }

  const second = makeConfig()
  second.config.questionTimeoutMs = 30
  const timeoutApp = await PorterAI.create(second.config, {
    adapterFactory: () => createScriptedAdapter([oneQuestion, doneStep]),
    skipMcp: true,
  })
  timeoutApp.questionBroker.setChannel(() => {})
  try {
    const runtime = await timeoutApp.createSession()
    try {
      await runtime.run('没人回答')
      const toolResult = askToolResult(runtime)
      assert.equal(toolResult.data.isError, true)
      assert.equal(toolResult.data.error.code, 'QUESTION_TIMEOUT')
      const answered = runtime.session.events.find((event) => event.type === 'question/answered')
      assert.equal(answered.data.outcome, 'timeout')
    } finally {
      await runtime.close()
    }
  } finally {
    await timeoutApp.close()
    second.cleanup()
  }
})

test('ask_user_question：运行被取消时提问也结算为 cancelled', async () => {
  const { config, cleanup } = makeConfig()
  config.questionTimeoutMs = 5000
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([oneQuestion, doneStep]),
    skipMcp: true,
  })
  app.questionBroker.setChannel(() => {
    // 不回答：等用户取消运行。
  })
  try {
    const runtime = await app.createSession()
    try {
      const running = runtime.run('问一个问题然后被取消')
      await waitFor(() => runtime.session.events.some((event) => event.type === 'question/requested'))
      runtime.cancel()
      await running
      const answered = runtime.session.events.find((event) => event.type === 'question/answered')
      assert.equal(answered.data.outcome, 'cancelled')
      const toolResult = askToolResult(runtime)
      assert.equal(toolResult.data.isError, true)
      assert.equal(toolResult.data.error.code, 'QUESTION_CANCELLED')
      assert.equal(app.questionBroker.pendingCount, 0)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})
