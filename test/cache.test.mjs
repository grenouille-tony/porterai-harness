import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { PorterAI } from '../dist/app.js'
import { SessionLog } from '../dist/core/session.js'
import { TimeContext } from '../dist/core/context.js'
import { buildOpenAiRequestBody, createOpenAiAdapter, shouldReplayReasoning } from '../dist/llm/openai.js'
import { createDynamicAdapter, createScriptedAdapter } from '../dist/llm/mock.js'
import { formatCacheHit } from '../dist/cli/ui.js'
import { makeConfig } from './helpers.mjs'

test('缓存：多步请求保持前缀稳定，运行时上下文只追加', async () => {
  const { config, cleanup } = makeConfig()
  const requests = []
  const adapter = createDynamicAdapter('test', (request) => {
    requests.push(request)
    if (requests.length === 1) {
      return {
        text: '记录计划。',
        usage: { input: 100, output: 10, cacheHitTokens: 80, cacheMissTokens: 20 },
        toolCalls: [{
          id: 'c1',
          name: 'todo_write',
          args: { todos: [{ id: '1', content: '检查缓存', status: 'in_progress' }] },
        }],
      }
    }
    return {
      text: '完成。',
      usage: { input: 150, output: 5, cacheHitTokens: 120, cacheMissTokens: 30 },
      toolCalls: [],
    }
  })
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('检查缓存')
      assert.equal(result.ended.kind, 'completed')
      assert.deepEqual(result.usage, {
        input: 250,
        output: 15,
        cacheHitTokens: 200,
        cacheMissTokens: 50,
        estimated: false,
      })
      assert.equal(requests.length, 2)
      const first = requests[0].messages
      const second = requests[1].messages
      assert.ok(first.length < second.length)
      assert.deepEqual(second.slice(0, first.length), first)
      const runtimeContexts = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'runtime-context',
      )
      assert.equal(runtimeContexts.length, 1)
      assert.ok(runtimeContexts.every((event) => event.surfaceOp === 'append'))
      const timeContexts = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'time-context',
      )
      assert.equal(timeContexts.length, 1)
      assert.ok(timeContexts.every((event) => event.surfaceOp === 'append'))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('上下文：工具创建文件不会触发运行事实快照重新追加', async () => {
  const { config, cleanup } = makeConfig()
  const adapter = createScriptedAdapter([
    {
      text: '先确认文件不存在。',
      toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'created.txt' } }],
    },
    {
      text: '创建文件。',
      toolCalls: [{ id: 'w1', name: 'write_file', args: { path: 'created.txt', content: 'hello\n' } }],
    },
    { text: '完成。', toolCalls: [] },
  ])
  const app = await PorterAI.create(config, { adapterFactory: () => adapter, skipMcp: true })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('创建文件')
      assert.equal(result.ended.kind, 'completed')
      assert.equal(existsSync(join(config.workspace, 'created.txt')), true)
      const runtimeContexts = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'runtime-context',
      )
      assert.equal(runtimeContexts.length, 1)
      assert.equal(runtimeContexts[0].data.text.includes('文件数'), false)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('上下文：时间采样按刷新间隔注入，运行事实不重复追加', () => {
  const time = new TimeContext(600_000)
  assert.match(time.render({ turn: 1, step: 1 }, 1_000) ?? '', /Time sampled while preparing turn 1, step 1:/)
  assert.equal(time.render({ turn: 1, step: 2 }, 1_001), undefined)
  assert.match(time.render({ turn: 1, step: 3 }, 601_000) ?? '', /Time sampled while preparing turn 1, step 3:/)

  const everyStep = new TimeContext(0)
  assert.match(everyStep.render({ turn: 1, step: 1 }, 0) ?? '', /step 1:/)
  assert.match(everyStep.render({ turn: 1, step: 2 }, 1) ?? '', /step 2:/)
})

test('缓存：会话用量聚合命中与未命中 token', () => {
  const session = SessionLog.create('s-cache-usage')
  session.append('turn/start', { turn: 1 })
  session.append('assistant/message', {
    text: 'a',
    toolCalls: [],
    usage: { input: 100, output: 5, cacheHitTokens: 80, cacheMissTokens: 20 },
  })
  session.append('assistant/message', {
    text: 'b',
    toolCalls: [],
    usage: { input: 200, output: 7, cacheHitTokens: 150, cacheMissTokens: 50 },
  })
  assert.deepEqual(session.usage(), {
    input: 300,
    output: 12,
    cacheHitTokens: 230,
    cacheMissTokens: 70,
    estimated: false,
  })
})

test('思考：DeepSeek 请求体回传历史 reasoning_content', () => {
  const request = {
    messages: [
      { role: 'user', text: 'q' },
      { role: 'assistant', text: 'a', reasoning: 'prior thinking', toolCalls: [] },
      { role: 'user', text: 'next' },
    ],
    tools: [],
  }
  const deepseek = buildOpenAiRequestBody(request, {
    model: 'deepseek-flash',
    temperature: 0,
    streaming: false,
    includeReasoning: true,
  })
  assert.equal(deepseek.messages[1].reasoning_content, 'prior thinking')
  const plain = buildOpenAiRequestBody(request, { model: 'gpt-4o', temperature: 0, streaming: false })
  assert.equal('reasoning_content' in plain.messages[1], false)
  assert.equal(shouldReplayReasoning('deepseek', 'deepseek-flash'), true)
  assert.equal(shouldReplayReasoning('openai', 'gpt-4o'), false)
})

test('思考：assistant 消息的 reasoning 进入派生历史', () => {
  const session = SessionLog.create('s-reasoning-history')
  session.append('assistant/message', { text: 'ok', reasoning: 'thinking', toolCalls: [] })
  assert.equal(session.deriveMessages()[0].reasoning, 'thinking')
})

test('思考：DeepSeek 适配器实际请求回传 reasoning_content', async () => {
  let body
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    const adapter = createOpenAiAdapter({
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${address.port}`,
      model: 'deepseek-flash',
      headers: {},
      temperature: 0,
      requestTimeoutMs: 5000,
      retries: 0,
      streaming: false,
    }, 'deepseek')
    await adapter.call({
      messages: [
        { role: 'user', text: 'q' },
        { role: 'assistant', text: 'a', reasoning: 'think', toolCalls: [] },
        { role: 'user', text: 'next' },
      ],
      tools: [],
    })
    assert.equal(body.messages[1].reasoning_content, 'think')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('缓存：展示命中 token 与命中率', () => {
  assert.equal(
    formatCacheHit({ input: 1000, output: 20, cacheHitTokens: 600, cacheMissTokens: 400 }),
    '缓存命中 600（60.0%）',
  )
  assert.equal(formatCacheHit({ input: 1000, output: 20 }), '')
})

async function callAdapter(streaming, contentType, responseBody) {
  const server = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'content-type': contentType })
    response.end(responseBody)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    const adapter = createOpenAiAdapter({
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${address.port}`,
      model: 'test-model',
      headers: {},
      temperature: 0,
      requestTimeoutMs: 5000,
      retries: 0,
      streaming,
    })
    return await adapter.call(
      { messages: [{ role: 'user', text: 'hi' }], tools: [] },
      streaming ? { onTextDelta: () => {} } : {},
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('缓存：OpenAI 适配器解析缓存命中与未命中字段', async () => {
  const deepseek = await callAdapter(
    false,
    'application/json',
    JSON.stringify({
      choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 20,
        prompt_cache_hit_tokens: 800,
        prompt_cache_miss_tokens: 200,
      },
    }),
  )
  assert.deepEqual(deepseek.usage, {
    input: 1000,
    output: 20,
    cacheHitTokens: 800,
    cacheMissTokens: 200,
  })

  const openai = await callAdapter(
    false,
    'application/json',
    JSON.stringify({
      choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 600 },
      },
    }),
  )
  assert.deepEqual(openai.usage, {
    input: 1000,
    output: 20,
    cacheHitTokens: 600,
    cacheMissTokens: 400,
  })

  const streamed = await callAdapter(
    true,
    'text/event-stream',
    [
      'data: {"choices":[{"delta":{"content":"ok"}}]}',
      '',
      'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":20,"prompt_cache_hit_tokens":700,"prompt_cache_miss_tokens":300}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'),
  )
  assert.equal(streamed.text, 'ok')
  assert.deepEqual(streamed.usage, {
    input: 1000,
    output: 20,
    cacheHitTokens: 700,
    cacheMissTokens: 300,
  })
})
