import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SessionLog } from '../dist/core/session.js'
import { projectTrajectory } from '../dist/core/trajectory.js'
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

test('循环：系统提示词更新使用 replace，请求头只在工具变化时记录', async () => {
  const { config, cleanup } = makeConfig()
  config.instructions = ['PORTERAI.md']
  writeFileSync(join(config.workspace, 'PORTERAI.md'), 'RULE A\n', 'utf8')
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
      assert.ok((firstSystem.data.sections ?? []).some((section) => section.name === 'instructions'))
      assert.match(firstSystem.data.text, /RULE A/)

      writeFileSync(join(config.workspace, 'PORTERAI.md'), 'RULE B CHANGED\n', 'utf8')
      await runtime.run('second')
      const systems = runtime.session.events.filter((event) => event.type === 'system/message')
      assert.equal(systems.length, 2)
      assert.equal(systems[1].surfaceOp?.op, 'replace')
      assert.match(systems[1].data.text, /RULE B CHANGED/)
      assert.equal(runtime.session.deriveMessages().filter((message) => message.role === 'system').length, 1)
      assert.equal(runtime.session.events.filter((event) => event.type === 'request/header').length, 1)

      const prompts = projectTrajectory(runtime.session).items.filter((item) => item.kind === 'prompt')
      assert.equal(prompts.length, 2)
      assert.equal(prompts[0].change, 'initial')
      assert.equal(prompts[1].change, 'system')
      assert.match(prompts[1].system, /RULE B CHANGED/)
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})
