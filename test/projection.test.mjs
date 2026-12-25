import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog } from '../dist/core/session.js'
import { project } from '../dist/core/projection.js'

test('投影：消息 / 工具卡片 / 通知 / 压缩 / 状态 / 用量', () => {
  const session = SessionLog.create('s-project')
  session.append('turn/start', { turn: 1 })
  session.append('system/message', { text: 'system' })
  session.append('user/message', { text: '读一下文件', source: 'user' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    text: '我来读。',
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
    content: '内容',
    isError: false,
    metadata: {
      provider: 'deepseek-search-api',
      queries: ['a.txt'],
      sources: [{ title: 'Example', url: 'https://example.com/a' }],
    },
    durationMs: 3,
  })
  session.append('user/message', { text: '后台任务完成', source: 'job-notice' })
  session.append('todo/updated', {
    todos: [{ id: '1', content: '读文件', status: 'completed' }],
  })
  session.append('assistant/message', { text: '读完了。', toolCalls: [], usage: { input: 100, output: 20 } })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const view = project(session, { createdAt: 1000, cwd: '/w', model: 'test', contextWindowTokens: 1000 })
  assert.equal(view.status.state, 'ended')
  assert.equal(view.status.endedWith, 'completed')
  assert.equal(view.todos.length, 1)
  assert.equal(view.usage.input, 100)
  assert.equal(view.context.usedTokens, 100)
  assert.equal(view.context.maxTokens, 1000)
  assert.equal(view.context.percent, 10)

  const userMessage = view.items.find((item) => item.kind === 'message' && item.role === 'user')
  assert.equal(userMessage.turn, 1)
  assert.equal(typeof userMessage.startedAt, 'number')
  assert.equal(typeof userMessage.endedAt, 'number')
  assert.equal(userMessage.durationMs, userMessage.endedAt - userMessage.startedAt)

  const kinds = view.items.map((item) => item.kind)
  assert.ok(kinds.includes('message'))
  assert.ok(kinds.includes('tool'))
  assert.ok(kinds.includes('notice'))

  const tool = view.items.find((item) => item.kind === 'tool')
  assert.equal(tool.name, 'read_file')
  assert.match(tool.args, /a\.txt/)
  assert.equal(tool.durationMs, 3)
  assert.equal(tool.isError, false)
  assert.equal(tool.metadata?.sources[0].url, 'https://example.com/a')
})

test('投影：压缩检查点显示为压缩标记，而不是普通消息', () => {
  const session = SessionLog.create('s-cmp')
  session.append('system/message', { text: 'system' })
  const user = session.append('user/message', { text: '旧问题', source: 'user' })
  const assistant = session.append('assistant/message', { text: '旧回答', toolCalls: [] })
  session.append('compaction/start', { compactionId: 'c1', turn: 1 })
  session.append('compaction/summary', {
    compactionId: 'c1',
    summary: '旧对话摘要',
    shadowedRange: { start: user.seq, end: assistant.seq },
    shadowedSeqs: [user.seq, assistant.seq],
    shadowedTokenCount: 10,
    provider: 'test',
    model: 'test',
  })
  session.append(
    'user/message',
    { text: '以下是更早对话的摘要：旧对话摘要', source: 'compact-checkpoint' },
    { surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: assistant.seq }, sourceEventSeqs: [user.seq, assistant.seq] },
  )
  const view = project(session)
  const compaction = view.items.find((item) => item.kind === 'compaction')
  assert.ok(compaction !== undefined)
  assert.equal(compaction.shadowed, 2)
  assert.match(compaction.summary, /旧对话摘要/)
  assert.equal(view.items.some((item) => item.kind === 'message' && item.text === '旧问题'), false)
})

test('投影：错误状态带出 message', () => {
  const session = SessionLog.create('s-error')
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'error', message: '模型挂了', code: 'LLM_HTTP_ERROR' } })
  const view = project(session)
  assert.equal(view.status.endedWith, 'error')
  assert.equal(view.status.error, '模型挂了')
})
