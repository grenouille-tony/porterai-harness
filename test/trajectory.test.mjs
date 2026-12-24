import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SessionLog } from '../dist/core/session.js'
import { projectTrajectory } from '../dist/core/trajectory.js'
import { getRequestDetail } from '../dist/core/requests.js'
import { PorterAI } from '../dist/app.js'
import { createScriptedAdapter } from '../dist/llm/mock.js'
import { makeConfig } from './helpers.mjs'

const toolA = { name: 'tool_a', description: 'A tool', parameters: { type: 'object', properties: {} } }
const toolB = { name: 'tool_b', description: 'B tool', parameters: { type: 'object', properties: {} } }

test('轨迹：初始系统提示词、工具、上下文替换、思考、工具结果和更新', () => {
  const session = SessionLog.create('s-trajectory')
  session.append('turn/start', { turn: 1 })
  const sys1 = session.append('system/message', {
    text: 'SYS ONE',
    sections: [{ name: 'identity', order: 0, chars: 7, text: 'SYS ONE' }],
  })
  session.append('request/header', {
    header: { provider: 'test', model: 'model', tools: [toolA, toolB] },
    reason: 'initial',
  })
  session.append('user/message', { text: 'hello', source: 'user' })
  session.append('step/start', { turn: 1, step: 1 })
  const ctx1 = session.append('user/message', { text: 'old context', source: 'runtime-context' })
  session.append('assistant/message', {
    text: 'working',
    reasoning: 'think about it',
    toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }],
  })
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: 'c1',
    name: 'read_file',
    args: JSON.stringify({ path: 'a.txt' }),
  })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    callId: 'c1',
    name: 'read_file',
    content: 'file content',
    isError: false,
    durationMs: 4,
  })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('step/start', { turn: 1, step: 2 })
  const ctx2 = session.append(
    'user/message',
    { text: 'new context', source: 'runtime-context' },
    { surfaceOp: { op: 'replace', startSeq: ctx1.seq, endSeq: ctx1.seq }, sourceEventSeqs: [ctx1.seq] },
  )
  session.append('assistant/message', { text: 'done', toolCalls: [] })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  session.append('turn/start', { turn: 2 })
  session.append(
    'system/message',
    {
      text: 'SYS TWO',
      sections: [{ name: 'identity', order: 0, chars: 7, text: 'SYS TWO' }],
    },
    { surfaceOp: { op: 'replace', startSeq: sys1.seq, endSeq: sys1.seq }, sourceEventSeqs: [sys1.seq] },
  )
  session.append('request/header', {
    header: { provider: 'test', model: 'model', tools: [toolA] },
    reason: 'change',
  })
  session.append('user/message', { text: 'next', source: 'user' })

  const { items } = projectTrajectory(session)
  const prompts = items.filter((item) => item.kind === 'prompt')
  assert.equal(prompts.length, 2)
  assert.equal(prompts[0].change, 'initial')
  assert.equal(prompts[0].system, 'SYS ONE')
  assert.equal(prompts[0].sections?.[0].name, 'identity')
  assert.equal(prompts[0].tools?.length, 2)
  assert.equal(prompts[0].toolsRecorded, true)
  assert.equal(prompts[1].change, 'system-and-tools')
  assert.equal(prompts[1].system, 'SYS TWO')
  assert.equal(prompts[1].tools?.length, 1)
  assert.equal(prompts[1].previousSeq, prompts[0].seq)

  const assistant = items.find((item) => item.kind === 'assistant')
  assert.equal(assistant.reasoning, 'think about it')
  assert.match(assistant.text, /working/)

  const tool = items.find((item) => item.kind === 'tool')
  assert.equal(tool.name, 'read_file')
  assert.equal(tool.status, 'ok')
  assert.equal(tool.result, 'file content')
  assert.equal(tool.durationMs, 4)
  assert.match(tool.args, /a\.txt/)

  const oldContext = items.find((item) => item.kind === 'context' && item.seq === ctx1.seq)
  const activeContext = items.find((item) => item.kind === 'context' && item.seq === ctx2.seq)
  assert.equal(oldContext.active, false)
  assert.equal(oldContext.replacedBy, ctx2.seq)
  assert.equal(activeContext.active, true)

  // 新版 system prompt 使用 replace：模型历史里只剩当前系统提示词。
  assert.equal(session.deriveMessages().filter((message) => message.role === 'system').length, 1)
  assert.equal(session.deriveMessages()[0].text, 'SYS TWO')
})

test('轨迹：旧会话没有 header/分段元数据时仍能显示，并标记工具未记录', () => {
  const session = SessionLog.create('s-trajectory-legacy')
  session.append('turn/start', { turn: 1 })
  session.append('system/message', { text: 'LEGACY SYSTEM' })
  session.append('user/message', { text: 'hello', source: 'user' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', { text: 'hi', toolCalls: [] })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const view = projectTrajectory(session)
  const prompt = view.items.find((item) => item.kind === 'prompt')
  assert.equal(prompt.system, 'LEGACY SYSTEM')
  assert.equal(prompt.sections, undefined)
  assert.equal(prompt.toolsRecorded, false)
  assert.equal(prompt.tools, undefined)
  assert.equal(view.items.some((item) => item.kind === 'assistant' && item.text === 'hi'), true)
})

test('轨迹：压缩摘要作为一个边界记录，检查点消息不重复显示', () => {
  const session = SessionLog.create('s-trajectory-compaction')
  session.append('system/message', { text: 'system' })
  const user = session.append('user/message', { text: 'old question', source: 'user' })
  const assistant = session.append('assistant/message', { text: 'old answer', toolCalls: [] })
  session.append('compaction/start', { compactionId: 'c1', turn: null })
  session.append('compaction/summary', {
    compactionId: 'c1',
    summary: 'summary text',
    shadowedRange: { start: user.seq, end: assistant.seq },
    shadowedSeqs: [user.seq, assistant.seq],
    shadowedTokenCount: 10,
    provider: 'test',
    model: 'test',
  })
  session.append(
    'user/message',
    { text: 'summary checkpoint', source: 'compact-checkpoint' },
    { surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: assistant.seq }, sourceEventSeqs: [user.seq, assistant.seq] },
  )
  session.append('compaction/end', { compactionId: 'c1' })

  const view = projectTrajectory(session)
  const compaction = view.items.find((item) => item.kind === 'compaction')
  assert.equal(compaction.summary, 'summary text')
  assert.equal(compaction.shadowed, 2)
  assert.equal(view.items.some((item) => item.kind === 'context'), false)
})

test('轨迹：分页窗口按 seq 切片，hasMore/nextBefore 指向更早历史并与全量投影一致', () => {
  const session = SessionLog.create('s-trajectory-pages')
  session.append('turn/start', { turn: 1 })
  const sys1 = session.append('system/message', { text: 'SYS 1' })
  session.append('request/header', {
    header: { provider: 'test', model: 'model', tools: [toolA] },
    reason: 'initial',
  })
  for (let turn = 1; turn <= 30; turn += 1) {
    if (turn > 1) session.append('turn/start', { turn })
    if (turn === 15) {
      session.append(
        'system/message',
        { text: 'SYS 2' },
        { surfaceOp: { op: 'replace', startSeq: sys1.seq, endSeq: sys1.seq }, sourceEventSeqs: [sys1.seq] },
      )
    }
    session.append('user/message', { text: `question ${turn}`, source: 'user' })
    session.append('step/start', { turn, step: 1 })
    session.append('assistant/message', {
      text: `answer ${turn}`,
      toolCalls: [{ id: `c${turn}`, name: 'tool_a', args: {} }],
    })
    session.append('tool/call', {
      turn,
      step: 1,
      callId: `c${turn}`,
      name: 'tool_a',
      args: '{}',
    })
    session.append('tool/result', {
      turn,
      step: 1,
      callId: `c${turn}`,
      name: 'tool_a',
      content: `result ${turn}`,
      isError: false,
    })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }

  const full = projectTrajectory(session)
  assert.equal(full.hasMore, false)
  assert.equal(full.nextBefore, undefined)
  assert.ok(full.items.length > 40)

  // 从尾部分页向前加载，每一页都必须与全量投影的同一段完全一致。
  const pages = []
  let cursor
  for (let guard = 0; guard < 20; guard += 1) {
    const page = projectTrajectory(session, {
      limit: 20,
      ...(cursor === undefined ? {} : { before: cursor.nextBefore }),
    })
    pages.unshift(page.items)
    if (!page.hasMore) break
    assert.equal(page.nextBefore, page.items[0].seq)
    cursor = page
  }
  assert.deepEqual(pages.flat(), full.items)

  const latest = projectTrajectory(session, { limit: 20 })
  assert.deepEqual(latest.items, full.items.slice(-20))
  assert.equal(latest.hasMore, true)
  const older = pages[0]
  assert.equal(older.some((item) => item.kind === 'prompt'), true)
  const update = full.items.find((item) => item.kind === 'prompt' && item.change === 'system')
  assert.ok(update !== undefined)
  assert.equal(update.previousSeq, full.items.find((item) => item.kind === 'prompt').seq)

  // from 用于刷新已加载区间：只返回该 seq 之后的条目，并仍能判断更早历史是否存在。
  const oldestLoaded = latest.items[0].seq
  const refreshed = projectTrajectory(session, { from: oldestLoaded })
  assert.deepEqual(refreshed.items, full.items.filter((item) => item.seq >= oldestLoaded))
  assert.equal(refreshed.hasMore, full.items.some((item) => item.seq < oldestLoaded))
  const fromStart = projectTrajectory(session, { from: full.items[0].seq })
  assert.deepEqual(fromStart.items, full.items)
  assert.equal(fromStart.hasMore, false)
})

test('循环：项目说明与技能作为上下文更新，系统提示词保持稳定', async () => {
  const { config, cleanup } = makeConfig()
  config.instructions = ['PORTERAI.md']
  config.skillsDirs = [join(config.workspace, 'skills')]
  writeFileSync(join(config.workspace, 'PORTERAI.md'), 'RULE A\n', 'utf8')
  mkdirSync(join(config.workspace, 'skills', 'review'), { recursive: true })
  writeFileSync(
    join(config.workspace, 'skills', 'review', 'SKILL.md'),
    ['---', 'name: review', 'description: 代码审查清单', '---', '', '# 审查'].join('\n'),
    'utf8',
  )
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: 'first answer', toolCalls: [] },
      { text: 'second answer', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('first')
      const firstHeaders = runtime.session.events.filter((event) => event.type === 'request/header')
      assert.equal(firstHeaders.length, 1)
      assert.equal(firstHeaders[0].data.reason, 'initial')
      assert.ok(firstHeaders[0].data.header.tools.some((tool) => tool.name === 'read_file'))
      const firstSystem = runtime.session.events.find((event) => event.type === 'system/message')
      assert.ok(firstSystem !== undefined)
      assert.equal(
        (firstSystem.data.sections ?? []).some((section) => section.name === 'instructions' || section.name === 'skills'),
        false,
      )
      assert.equal(firstSystem.data.text.includes('RULE A'), false)
      const firstInstructions = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'instructions-context',
      )
      assert.equal(firstInstructions.length, 1)
      assert.match(firstInstructions[0].data.text, /RULE A/)
      const firstSkills = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'skills-context',
      )
      assert.equal(firstSkills.length, 1)
      assert.match(firstSkills[0].data.text, /代码审查清单/)

      writeFileSync(join(config.workspace, 'PORTERAI.md'), 'RULE B CHANGED\n', 'utf8')
      await runtime.run('second')
      const systems = runtime.session.events.filter((event) => event.type === 'system/message')
      assert.equal(systems.length, 1)
      assert.equal(runtime.session.deriveMessages().filter((message) => message.role === 'system').length, 1)
      const instructionsContexts = runtime.session.events.filter(
        (event) => event.type === 'user/message' && event.data.source === 'instructions-context',
      )
      assert.equal(instructionsContexts.length, 2)
      assert.match(instructionsContexts[1].data.text, /RULE B CHANGED/)
      assert.equal(instructionsContexts[1].data.text.includes('RULE A'), false)
      assert.equal(
        runtime.session.events.filter(
          (event) => event.type === 'user/message' && event.data.source === 'skills-context',
        ).length,
        1,
      )
      assert.equal(runtime.session.events.filter((event) => event.type === 'request/header').length, 1)

      const prompts = projectTrajectory(runtime.session).items.filter((item) => item.kind === 'prompt')
      assert.equal(prompts.length, 1)
      assert.equal(prompts[0].change, 'initial')
      assert.equal((prompts[0].system ?? '').includes('RULE B CHANGED'), false)

      const requests = runtime.session.events.filter((event) => event.type === 'request')
      assert.equal(requests.length, 2)
      const detail = getRequestDetail(runtime.session, requests[1].data.requestId)
      assert.ok(detail !== undefined)
      assert.equal(detail.messages.filter((message) => message.role === 'system').length, 1)
      assert.equal(detail.messages.find((message) => message.role === 'system').text.includes('RULE B CHANGED'), false)
      assert.ok(detail.messages.some((message) => message.text.includes('RULE B CHANGED')))
      assert.ok(detail.messages.some((message) => message.text.includes('代码审查清单')))
      const contextItem = projectTrajectory(runtime.session).items
        .filter((item) => item.kind === 'context' && item.source === 'instructions-context')
        .at(-1)
      assert.ok(contextItem !== undefined)
      assert.match(contextItem.text, /RULE B CHANGED/)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('循环：工具集合变化使用 replace 更新系统提示词', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: 'first answer', toolCalls: [] },
      { text: 'second answer', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      await runtime.run('first')
      runtime.registry.register({
        source: 'plugin',
        origin: 'test',
        tool: {
          name: 'extra_tool',
          description: 'Extra tool',
          parameters: { type: 'object', properties: {} },
          execute: async () => 'ok',
          promptSections: [{ name: 'tool:extra', order: 9999, text: 'EXTRA GUIDANCE' }],
        },
      })
      await runtime.run('second')
      const systems = runtime.session.events.filter((event) => event.type === 'system/message')
      assert.equal(systems.length, 2)
      assert.equal(systems[1].surfaceOp?.op, 'replace')
      assert.match(systems[1].data.text, /EXTRA GUIDANCE/)
      const headers = runtime.session.events.filter((event) => event.type === 'request/header')
      assert.equal(headers.length, 2)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('请求详情：按请求边界重放消息，并生成不含密钥的 OpenAI HTTP body', () => {
  const session = SessionLog.create('s-request-detail')
  session.append('turn/start', { turn: 1 })
  const firstSystem = session.append('system/message', {
    text: 'OLD SYSTEM',
    sections: [{ name: 'identity', order: 0, chars: 10, text: 'OLD SYSTEM' }],
  })
  const firstHeader = session.append('request/header', {
    header: {
      provider: 'deepseek',
      model: 'model-x',
      tools: [toolA],
      config: { temperature: 0.2, maxOutputTokens: 100, streaming: true },
    },
    reason: 'initial',
  })
  session.append('user/message', { text: 'first question', source: 'user' })
  session.append('step/start', { turn: 1, step: 1 })
  const oldContext = session.append('user/message', { text: 'OLD CONTEXT', source: 'runtime-context' })
  session.append('request', {
    requestId: 'r-1-1',
    turn: 1,
    step: 1,
    kind: 'chat',
    headerSeq: firstHeader.seq,
  })
  session.append('assistant/message', { text: 'first answer', toolCalls: [] })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  session.append('turn/start', { turn: 2 })
  session.append(
    'system/message',
    { text: 'NEW SYSTEM', sections: [{ name: 'identity', order: 0, chars: 10, text: 'NEW SYSTEM' }] },
    { surfaceOp: { op: 'replace', startSeq: firstSystem.seq, endSeq: firstSystem.seq }, sourceEventSeqs: [firstSystem.seq] },
  )
  const secondHeader = session.append('request/header', {
    header: {
      provider: 'deepseek',
      model: 'model-x',
      tools: [toolB],
      config: { temperature: 0.7, maxOutputTokens: 200, streaming: false },
    },
    reason: 'change',
  })
  session.append('user/message', { text: 'second question', source: 'user' })
  session.append('step/start', { turn: 2, step: 1 })
  session.append(
    'user/message',
    { text: 'NEW CONTEXT', source: 'runtime-context' },
    { surfaceOp: { op: 'replace', startSeq: oldContext.seq, endSeq: oldContext.seq }, sourceEventSeqs: [oldContext.seq] },
  )
  const secondRequest = session.append('request', {
    requestId: 'r-2-1',
    turn: 2,
    step: 1,
    kind: 'chat',
    headerSeq: secondHeader.seq,
  })
  session.append('assistant/message', { text: 'second answer', toolCalls: [] })

  const first = getRequestDetail(session, 'r-1-1')
  assert.ok(first !== undefined)
  assert.deepEqual(first.messages.map((message) => message.role), ['system', 'user', 'user'])
  assert.equal(first.messages[0].text, 'OLD SYSTEM')
  assert.match(first.messages[2].text, /OLD CONTEXT/)
  assert.equal(first.header.tools[0].name, 'tool_a')
  assert.equal(first.wire?.body.model, 'model-x')
  assert.equal(first.wire?.body.temperature, 0.2)
  assert.equal(first.wire?.body.max_tokens, 100)
  assert.equal(first.wire?.body.stream, true)
  assert.deepEqual(first.wire?.body.messages, [
    { role: 'system', content: 'OLD SYSTEM' },
    { role: 'user', content: 'first question' },
    { role: 'user', content: 'OLD CONTEXT' },
  ])
  assert.equal(JSON.stringify(first.wire).includes('apiKey'), false)
  assert.equal(JSON.stringify(first.wire).includes('authorization'), false)

  const second = getRequestDetail(session, 'r-2-1')
  assert.ok(second !== undefined)
  assert.deepEqual(second.messages.map((message) => message.role), ['system', 'user', 'user', 'assistant', 'user'])
  assert.equal(second.messages[0].text, 'NEW SYSTEM')
  assert.equal(second.messages.some((message) => message.text === 'OLD CONTEXT'), false)
  assert.match(second.messages[2].text, /NEW CONTEXT/)
  assert.equal(second.messages.at(-1).text, 'second question')
  assert.equal(second.wire?.body.tools[0].function.name, 'tool_b')
  assert.equal(second.wire?.body.temperature, 0.7)
  assert.equal(second.wire?.body.max_tokens, 200)
  assert.equal(second.wire?.body.stream, false)
  assert.equal(second.requestId, secondRequest.data.requestId)
  assert.equal(getRequestDetail(session, 'missing'), undefined)
  const requests = projectTrajectory(session).items.filter((item) => item.kind === 'request')
  assert.deepEqual(requests.map((item) => item.requestId), ['r-1-1', 'r-2-1'])
})
