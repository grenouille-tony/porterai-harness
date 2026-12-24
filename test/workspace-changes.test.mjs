import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { NullLogger } from '../dist/core/logger.js'
import { WorkspaceChangeRecorder } from '../dist/core/workspace-changes.js'
import { PorterAI } from '../dist/app.js'
import { project } from '../dist/core/projection.js'
import { createScriptedAdapter } from '../dist/llm/mock.js'
import { startServer } from '../dist/server/server.js'
import { makeConfig, sleep } from './helpers.mjs'

const gitAvailable = spawnSync('git', ['--version']).status === 0

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-changes-repo-'))
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr || result.stdout)
  }
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  return { dir, git }
}

test('工作区改动：记录 git 修改与未跟踪文件，并排除 stateDir', { skip: !gitAvailable }, async () => {
  const { dir } = makeRepo()
  const recorder = new WorkspaceChangeRecorder({
    workspace: dir,
    stateDir: join(dir, '.porterai'),
    logger: new NullLogger(),
  })
  try {
    const start = await recorder.beginTurn('s1', 1)
    assert.ok(start !== undefined)
    writeFileSync(join(dir, 'a.txt'), 'one\nchanged\nthree\n')
    writeFileSync(join(dir, 'b.txt'), 'new\n')
    mkdirSync(join(dir, '.porterai'), { recursive: true })
    writeFileSync(join(dir, '.porterai', 'noise.txt'), 'noise\n')
    const summary = await recorder.finishTurn(start)
    assert.ok(summary !== undefined)
    assert.deepEqual(summary.files.map((file) => file.path).sort(), ['a.txt', 'b.txt'])
    const changed = summary.files.find((file) => file.path === 'a.txt')
    assert.equal(changed.additions, 2)
    assert.equal(changed.deletions, 1)
    const index = summary.files.findIndex((file) => file.path === 'a.txt')
    const diff = await recorder.diff('s1', 1, index)
    assert.ok(diff !== undefined)
    assert.ok(diff.diff.includes('+changed'))
    assert.ok(diff.diff.includes('-two'))
    // 上一轮的改动成为下一轮基线，重复记录为空。
    const second = await recorder.beginTurn('s1', 2)
    assert.equal(await recorder.finishTurn(second), undefined)
  } finally {
    recorder.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('工作区改动：非 git 工作区用文件捕获记录', { skip: !gitAvailable }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-changes-nogit-'))
  const recorder = new WorkspaceChangeRecorder({ workspace: dir, logger: new NullLogger() })
  try {
    const start = await recorder.beginTurn('s1', 1)
    assert.ok(start !== undefined)
    recorder.captureBefore('s1', 1, join(dir, 'a.txt'))
    writeFileSync(join(dir, 'a.txt'), 'hello\nworld\n')
    const summary = await recorder.finishTurn(start)
    assert.ok(summary !== undefined)
    assert.deepEqual(summary.files.map((file) => file.path), ['a.txt'])
    assert.equal(summary.files[0].additions, 2)
    const diff = await recorder.diff('s1', 1, 0)
    assert.ok(diff !== undefined)
    assert.ok(diff.diff.includes('+hello'))
    assert.ok(diff.diff.includes('+world'))
  } finally {
    recorder.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('工作区改动：非 git 工作区里文件工具修改也会进入事件', { skip: !gitAvailable }, async () => {
  const { config, cleanup } = makeConfig()
  writeFileSync(join(config.workspace, 'a.txt'), 'old\n')
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: '读', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'a.txt' } }] },
      { text: '改', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.txt', old_string: 'old', new_string: 'new' } }] },
      { text: '完成', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('改一下 a.txt')
      assert.equal(result.ended.kind, 'completed')
      const event = runtime.session.events.find((item) => item.type === 'workspace/changes')
      assert.ok(event !== undefined)
      assert.deepEqual(event.data.files.map((file) => file.path), ['a.txt'])
      const view = project(runtime.session, { cwd: config.workspace, createdAt: Date.now() })
      assert.equal(view.items.at(-1).kind, 'changes')
      const detail = await app.workspaceChanges.diff(runtime.id, 1, 0)
      assert.ok(detail !== undefined)
      assert.ok(detail.diff.includes('-old'))
      assert.ok(detail.diff.includes('+new'))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('工作区改动：一轮工具修改后写入事件、投影和 diff', { skip: !gitAvailable }, async () => {
  const { config, cleanup } = makeConfig()
  const workspace = config.workspace
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr || result.stdout)
  }
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(workspace, 'a.txt'), 'old\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: '读', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'a.txt' } }] },
      { text: '改', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.txt', old_string: 'old', new_string: 'new' } }] },
      { text: '完成', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('改一下 a.txt')
      assert.equal(result.ended.kind, 'completed')
      const event = runtime.session.events.find((item) => item.type === 'workspace/changes')
      assert.ok(event !== undefined)
      assert.deepEqual(event.data.files.map((file) => file.path), ['a.txt'])
      const view = project(runtime.session, { cwd: workspace, createdAt: Date.now() })
      assert.equal(view.items.at(-1).kind, 'changes')
      assert.equal(view.items.at(-1).total, 1)
      const detail = await app.workspaceChanges.diff(runtime.id, 1, 0)
      assert.ok(detail !== undefined)
      assert.ok(detail.diff.includes('-old'))
      assert.ok(detail.diff.includes('+new'))
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('工作区改动：HTTP 接口可读取本轮改动与文件 diff', { skip: !gitAvailable }, async () => {
  const { config, cleanup } = makeConfig()
  const workspace = config.workspace
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr || result.stdout)
  }
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(workspace, 'a.txt'), 'old\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  config.server = { host: '127.0.0.1', port: 0 }
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: '读', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'a.txt' } }] },
      { text: '改', toolCalls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.txt', old_string: 'old', new_string: 'new' } }] },
      { text: '完成', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  const server = await startServer(app, { port: 0, idleReleaseMs: 0 })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const created = await (await fetch(`${base}/api/sessions`, { method: 'POST' })).json()
    const posted = await fetch(`${base}/api/sessions/${created.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '改一下 a.txt' }),
    })
    assert.equal(posted.status, 202)
    let view
    const started = Date.now()
    while (Date.now() - started < 5000) {
      view = await (await fetch(`${base}/api/sessions/${created.id}`)).json()
      if (view.status.state === 'ended' && view.items.some((item) => item.kind === 'changes')) break
      await sleep(30)
    }
    assert.equal(view.status.state, 'ended')
    const changes = view.items.find((item) => item.kind === 'changes')
    assert.ok(changes !== undefined)
    assert.equal(changes.files[0].path, 'a.txt')
    const response = await fetch(`${base}/api/sessions/${created.id}/changes/1/0`)
    assert.equal(response.status, 200)
    const detail = await response.json()
    assert.ok(detail.diff.includes('-old'))
    assert.ok(detail.diff.includes('+new'))
  } finally {
    await server.close()
    await app.close()
    cleanup()
  }
})
