import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SessionStore,
  SessionFile,
  readSessionFile,
  sessionPath,
  SESSION_FORMAT,
} from '../dist/core/persistence.js'
import { SessionLog } from '../dist/core/session.js'

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'porterai-session-'))
}

test('持久化：创建 → 追加 → 读回，header 与事件都完整', () => {
  const root = tempRoot()
  const store = new SessionStore(root, { fsync: false })
  try {
    const { file, session } = store.create('/workspace', 's-test-1')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', { text: '你好', source: 'user' })
    session.append('assistant/message', { text: '你好！', toolCalls: [] })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    file.close()

    const loaded = readSessionFile(sessionPath(root, 's-test-1'))
    assert.equal(loaded.header.format, SESSION_FORMAT)
    assert.equal(loaded.header.sessionId, 's-test-1')
    assert.equal(loaded.events.length, 4)
    assert.equal(loaded.tornTail, false)
    assert.equal(loaded.events[1].data.text, '你好')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('持久化：会话锁阻止第二个写者', () => {
  const root = tempRoot()
  try {
    const first = SessionFile.create(root, 's-lock', '/workspace', { fsync: false })
    assert.throws(
      () => SessionFile.open(root, 's-lock', { fsync: false }),
      (error) => error.code === 'SESSION_LOCKED',
    )
    first.close()
    const reopened = SessionFile.open(root, 's-lock', { fsync: false })
    assert.equal(reopened.loaded.header.sessionId, 's-lock')
    reopened.file.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('持久化：只容忍最后一行残缺（崩溃现场）', () => {
  const root = tempRoot()
  const store = new SessionStore(root, { fsync: false })
  try {
    const { file, session } = store.create('/workspace', 's-torn')
    session.append('turn/start', { turn: 1 })
    file.close()
    appendFileSync(store.pathOf('s-torn'), '{"type":"user/message","seq":1,"time":1,"data":{"text":"写到一半', 'utf8')
    const loaded = readSessionFile(store.pathOf('s-torn'))
    assert.equal(loaded.tornTail, true)
    assert.equal(loaded.events.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('会话：surface replace 遮蔽旧节点，但旧事件仍在日志里', () => {
  const session = SessionLog.create('s-surface')
  const user = session.append('system/message', { text: 'system' })
  const first = session.append('user/message', { text: '第一问', source: 'user' })
  const second = session.append('assistant/message', { text: '第一答', toolCalls: [] })
  session.append(
    'user/message',
    { text: '摘要：第一问与第一答', source: 'compact-checkpoint' },
    {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: second.seq },
      sourceEventSeqs: [first.seq, second.seq],
    },
  )
  assert.equal(session.events.length, 4)
  assert.deepEqual(session.surfaceNodes(), [user.seq, 3])
  const messages = session.deriveMessages()
  assert.deepEqual(messages.map((message) => message.text), ['system', '摘要：第一问与第一答'])
})

test('会话：openTail 识别未闭合调用，repair 只追加不重写', () => {
  const session = SessionLog.create('s-crash')
  session.append('turn/start', { turn: 1 })
  session.append('user/message', { text: '写文件', source: 'user' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    text: '',
    toolCalls: [{ id: 'c1', name: 'write_file', args: { path: 'a.txt', content: 'x' } }],
  })
  session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'write_file', args: '{}' })

  const tail = session.openTail()
  assert.equal(tail.turn, 1)
  assert.equal(tail.pending.length, 1)

  const before = session.events.length
  const repaired = session.repair()
  assert.equal(session.events.length, before + repaired.length)
  assert.equal(session.openTail(), null)
  const result = session.events.find((event) => event.type === 'tool/result')
  assert.equal(result.data.isError, true)
  assert.equal(result.data.error.code, 'TOOL_OUTCOME_UNKNOWN')
})

test('会话：title / usage / todos / stats', () => {
  const session = SessionLog.create('s-meta')
  session.append('user/message', { text: '  第一行标题\n第二行  ', source: 'user' })
  session.append('assistant/message', {
    text: 'ok',
    toolCalls: [],
    usage: { input: 10, output: 3 },
  })
  session.append('todo/updated', {
    todos: [
      { id: '1', content: 'a', status: 'completed' },
      { id: '2', content: 'b', status: 'pending' },
    ],
  })
  assert.equal(session.title(), '第一行标题 第二行')
  assert.deepEqual(session.usage(), { input: 10, output: 3, estimated: false })
  assert.equal(session.todos().length, 2)
  assert.equal(session.stats().messages, 2)
})

test('会话：计划只属于最近一轮，新的一轮不沿用上一轮旧计划', () => {
  const session = SessionLog.create('s-todo-turn')
  session.append('turn/start', { turn: 1 })
  session.append('todo/updated', { todos: [{ id: '1', content: '旧计划', status: 'completed' }] })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  assert.deepEqual(session.todos(), [])
  session.append('todo/updated', { todos: [{ id: '2', content: '新计划', status: 'in_progress' }] })
  assert.deepEqual(session.todos().map((todo) => todo.content), ['新计划'])
})

test('会话：重命名写入日志并覆盖标题，空名称恢复自动标题', () => {
  const session = SessionLog.create('s-rename')
  session.append('user/message', { text: '原始任务', source: 'user' })
  assert.equal(session.title(), '原始任务')
  session.append('session/renamed', { title: '我的会话' })
  assert.equal(session.title(), '我的会话')
  session.append('session/renamed', { title: '' })
  assert.equal(session.title(), '原始任务')
})

test('仓库：list 跳过子代理、audit 报告未闭合 turn', () => {
  const root = tempRoot()
  const store = new SessionStore(root, { fsync: false })
  try {
    const parent = store.create('/workspace', 's-parent')
    parent.session.append('user/message', { text: '父会话', source: 'user' })
    parent.file.close()
    const child = store.create('/workspace', 's-child', { parentSessionId: 's-parent' })
    child.session.append('user/message', { text: '子会话', source: 'user' })
    child.file.close()

    const summaries = store.list()
    assert.equal(summaries.length, 2)
    assert.equal(summaries.find((summary) => summary.id === 's-child').parentSessionId, 's-parent')

    const crash = store.create('/workspace', 's-open')
    crash.session.append('turn/start', { turn: 1 })
    crash.file.close()
    const audit = store.audit()
    const issue = audit.find((entry) => entry.id === 's-open')
    assert.equal(issue.ok, false)
    assert.ok(issue.problems.some((problem) => problem.includes('未闭合')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
