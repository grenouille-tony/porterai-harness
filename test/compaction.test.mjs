import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog } from '../dist/core/session.js'
import { compactIfNeeded, shouldCompact, templateSummarizer } from '../dist/core/compaction.js'

function buildSession() {
  const session = SessionLog.create('s-compact')
  session.append('system/message', { text: 'SYSTEM PROMPT' })
  session.append('user/message', { text: '第一问：'.repeat(60), source: 'user' })
  session.append('assistant/message', {
    text: '第一答：'.repeat(60),
    toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }],
  })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    callId: 'c1',
    name: 'read_file',
    content: '文件内容'.repeat(200),
    isError: false,
  })
  session.append('assistant/message', { text: '读完文件，继续。', toolCalls: [] })
  session.append('user/message', { text: '第二问：'.repeat(40), source: 'user' })
  session.append('assistant/message', { text: '第二答：'.repeat(40), toolCalls: [] })
  session.append('user/message', { text: '第三问（保留在尾部）', source: 'user' })
  session.append('assistant/message', { text: '第三答（保留在尾部）', toolCalls: [] })
  return session
}

const summarizer = async () => '摘要：用户问了三次，读过一个文件。'

test('压缩：超过阈值才触发', async () => {
  const session = buildSession()
  const messages = session.deriveMessages()
  assert.equal(shouldCompact(messages, { maxTokens: 10_000, reserveTokens: 0 }), false)
  assert.equal(shouldCompact(messages, { maxTokens: 100, reserveTokens: 0 }), true)

  const untouched = await compactIfNeeded(session, {
    maxTokens: 10_000,
    keepTail: 2,
    reserveTokens: 0,
    summarize: summarizer,
    provider: 'test',
    model: 'test',
  })
  assert.equal(untouched, null)
})

test('压缩：遮蔽旧节点、插入摘要、保留尾部与系统提示词', async () => {
  const session = buildSession()
  const beforeEvents = session.events.length
  const record = await compactIfNeeded(session, {
    maxTokens: 200,
    keepTail: 2,
    reserveTokens: 0,
    summarize: summarizer,
    provider: 'test',
    model: 'test',
  })
  assert.ok(record !== null)
  assert.ok(record.shadowedSeqs.length >= 2)
  assert.ok(record.afterTokens < record.beforeTokens)
  assert.ok(session.events.length > beforeEvents)

  const messages = session.deriveMessages()
  assert.equal(messages[0].role, 'system')
  assert.equal(messages[0].text, 'SYSTEM PROMPT')
  const checkpoint = messages.find((message) => message.text.includes('更早对话的摘要'))
  assert.ok(checkpoint !== undefined)
  assert.ok(checkpoint.text.includes('摘要：用户问了三次'))
  // 保留的尾巴不能以孤立 tool/result 开头
  const firstKept = messages[2]
  assert.notEqual(firstKept.role, 'tool')

  // 三条压缩事件都在
  const types = session.events.map((event) => event.type)
  assert.ok(types.includes('compaction/start'))
  assert.ok(types.includes('compaction/summary'))
  assert.ok(types.includes('compaction/end'))
})

test('压缩：摘要器失败时保持历史不变（不拖垮整轮）', async () => {
  const session = buildSession()
  const before = session.events.length
  const record = await compactIfNeeded(session, {
    maxTokens: 200,
    keepTail: 2,
    reserveTokens: 0,
    summarize: async () => {
      throw new Error('model down')
    },
    provider: 'test',
    model: 'test',
  })
  assert.equal(record, null)
  assert.equal(session.events.length, before)
})

test('压缩：模板摘要器离线可用且包含关键信息', async () => {
  const summary = await templateSummarizer([
    { role: 'user', text: '修复登录 bug' },
    { role: 'assistant', text: '', toolCalls: [{ id: '1', name: 'read_file', args: {} }] },
    { role: 'tool', text: '文件不存在', isError: true, toolCallId: '1' },
  ])
  assert.match(summary, /修复登录 bug/)
  assert.match(summary, /read_file/)
  assert.match(summary, /失败记录/)
})

test('压缩：触发前先裁剪超大工具结果，保留原始日志并避免不必要的摘要', async () => {
  const session = SessionLog.create('s-compact-prune')
  session.append('system/message', { text: 'SYSTEM' })
  session.append('user/message', { text: '任务', source: 'user' })
  session.append('assistant/message', {
    text: '',
    toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'big.txt' } }],
  })
  const original = 'A'.repeat(2_000)
  const originalResult = session.append('tool/result', {
    turn: 1,
    step: 1,
    callId: 'c1',
    name: 'read_file',
    content: original,
    isError: false,
  })

  const record = await compactIfNeeded(session, {
    maxTokens: 200,
    keepTail: 2,
    reserveTokens: 0,
    summarize: async () => '不应生成压缩摘要',
    provider: 'test',
    model: 'test',
    pruneToolResults: true,
    toolResultPruneThresholdChars: 200,
    toolResultPruneHeadChars: 20,
    toolResultPruneTailChars: 20,
  })
  assert.equal(record, null)

  const results = session.events.filter((event) => event.type === 'tool/result')
  assert.equal(results.length, 2)
  assert.equal(results[0].data.content, original)
  assert.match(results[1].data.content, /tool result middle pruned/)
  assert.ok(results[1].data.content.length < original.length)
  const pruneEvent = session.events.find((event) => event.type === 'compaction/prune')
  assert.ok(pruneEvent !== undefined)
  assert.deepEqual(pruneEvent.data.prunedSeqs, [originalResult.seq])
  const visible = session.deriveMessages()
  const visibleResult = visible.find((message) => message.role === 'tool')
  assert.ok(visibleResult !== undefined)
  assert.match(visibleResult.text, /tool result middle pruned/)
})
