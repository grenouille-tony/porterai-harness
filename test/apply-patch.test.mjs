import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { applyPatchTool, parsePatch } from '../dist/tools/apply-patch.js'
import { readFileTool } from '../dist/tools/fs.js'
import { Observations } from '../dist/security/observation.js'
import { TodoBoard } from '../dist/core/todo.js'
import { Logger } from '../dist/core/logger.js'
import { PorterAI } from '../dist/app.js'
import { createScriptedAdapter } from '../dist/llm/mock.js'
import { makeConfig } from './helpers.mjs'

const gitAvailable = spawnSync('git', ['--version']).status === 0

function context(cwd) {
  return {
    cwd,
    sessionId: 's-patch',
    mode: 'workspace-write',
    observations: new Observations(),
    signal: new AbortController().signal,
    workspace: cwd,
    stateDir: join(cwd, '.porterai'),
    spillDir: join(cwd, '.porterai', 'spill'),
    todos: new TodoBoard(),
    logger: new Logger({ dir: '', level: 'error' }),
    config: { ignore: ['**/node_modules/**', '**/.git/**'] },
    skillNames: [],
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'porterai-patch-'))
}

function patch(...operations) {
  return ['*** Begin Patch', ...operations, '*** End Patch'].join('\n')
}

const add = (path, content = 'new') => `*** Add File: ${path}\n+${content}`
const update = (path, before = 'old', after = 'new') => `*** Update File: ${path}\n@@\n-${before}\n+${after}`
const remove = (path) => `*** Delete File: ${path}`
const move = (source, destination, before = 'old', after = 'new') =>
  `*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-${before}\n+${after}`

test('apply_patch：语法错误返回 PATCH_SYNTAX', async () => {
  const dir = tempDir()
  try {
    const ctx = context(dir)
    await assert.rejects(
      () => applyPatchTool.execute({ input: 'invalid' }, ctx),
      (error) => error.code === 'PATCH_SYNTAX',
    )
    assert.deepEqual(parsePatch(patch()), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply_patch：跨文件新增/更新/删除/移动；修改前必须先读', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'a.txt'), 'old\ntail\n', 'utf8')
    writeFileSync(join(dir, 'c.txt'), 'bye\n', 'utf8')
    writeFileSync(join(dir, 'm.txt'), 'old\n', 'utf8')
    const ctx = context(dir)

    await assert.rejects(
      () => applyPatchTool.execute({ input: patch(update('a.txt')) }, ctx),
      (error) => error.code === 'FS_NOT_OBSERVED',
    )
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'old\ntail\n')

    await readFileTool.execute({ path: 'a.txt' }, ctx)
    await readFileTool.execute({ path: 'c.txt' }, ctx)
    await readFileTool.execute({ path: 'm.txt' }, ctx)

    const result = await applyPatchTool.execute({
      input: patch(
        '*** Add File: b.txt\n+hello\n+world',
        '*** Update File: a.txt\n@@\n-old\n+new\n tail',
        move('m.txt', 'moved.txt', 'old', 'moved'),
        remove('c.txt'),
      ),
    }, ctx)
    assert.match(result, /补丁已应用（共 4 个操作）/)
    assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'hello\nworld\n')
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'new\ntail\n')
    assert.equal(readFileSync(join(dir, 'moved.txt'), 'utf8'), 'moved\n')
    assert.equal(existsSync(join(dir, 'c.txt')), false)
    assert.equal(existsSync(join(dir, 'm.txt')), false)
    assert.equal(ctx.observations.get(join(dir, 'm.txt')).exists, false)
    assert.equal(ctx.observations.get(join(dir, 'moved.txt')).exists, true)
    assert.equal(ctx.observations.get(join(dir, 'b.txt')).exists, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply_patch：预检失败不改任何文件（跨文件整体预检）', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'a.txt'), 'old\n', 'utf8')
    const ctx = context(dir)
    await readFileTool.execute({ path: 'a.txt' }, ctx)

    await assert.rejects(
      () => applyPatchTool.execute({
        input: patch(
          add('b.txt'),
          '*** Update File: a.txt\n@@\n-missing\n+new',
        ),
      }, ctx),
      (error) => error.code === 'PATCH_MISMATCH' && /预检失败，未修改任何文件/.test(error.message),
    )
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'old\n')
    assert.equal(existsSync(join(dir, 'b.txt')), false)
    assert.equal(ctx.observations.get(join(dir, 'b.txt')), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply_patch：同一补丁内按顺序模拟（新增后更新、删除后重建）', async () => {
  const dir = tempDir()
  try {
    const ctx = context(dir)
    const result = await applyPatchTool.execute({
      input: patch(
        add('a.txt', 'old'),
        update('a.txt', 'old', 'new'),
        add('d.txt', 'first'),
        remove('d.txt'),
        add('d.txt', 'reborn'),
      ),
    }, ctx)
    assert.match(result, /共 5 个操作/)
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'new\n')
    assert.equal(readFileSync(join(dir, 'd.txt'), 'utf8'), 'reborn\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply_patch：保留 CRLF，并支持多 hunk 与 End of File', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'crlf.txt'), 'first\r\nsecond\r\nthird\r\n', 'utf8')
    const ctx = context(dir)
    await readFileTool.execute({ path: 'crlf.txt' }, ctx)
    await applyPatchTool.execute({
      input: patch(
        '*** Update File: crlf.txt\n@@\n-first\n+1\n@@\n-third\n+3\n*** End of File',
      ),
    }, ctx)
    assert.equal(readFileSync(join(dir, 'crlf.txt'), 'utf8'), '1\r\nsecond\r\n3\r\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply_patch：Add File 覆盖已有文件前必须先读', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'existing.txt'), 'keep\n', 'utf8')
    const ctx = context(dir)
    await assert.rejects(
      () => applyPatchTool.execute({ input: patch(add('existing.txt', 'new')) }, ctx),
      (error) => error.code === 'FS_NOT_OBSERVED',
    )
    assert.equal(readFileSync(join(dir, 'existing.txt'), 'utf8'), 'keep\n')

    await readFileTool.execute({ path: 'existing.txt' }, ctx)
    await applyPatchTool.execute({ input: patch(add('existing.txt', 'new')) }, ctx)
    assert.equal(readFileSync(join(dir, 'existing.txt'), 'utf8'), 'new\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply_patch：拒绝目录、缺失文件与移动到自身', async () => {
  const dir = tempDir()
  try {
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.txt'), 'old\n', 'utf8')
    const ctx = context(dir)
    await readFileTool.execute({ path: 'a.txt' }, ctx)

    await assert.rejects(
      () => applyPatchTool.execute({ input: patch(remove('sub')) }, ctx),
      (error) => error.code === 'EISDIR',
    )
    await assert.rejects(
      () => applyPatchTool.execute({ input: patch(update('missing.txt')) }, ctx),
      (error) => error.code === 'ENOENT',
    )
    await assert.rejects(
      () => applyPatchTool.execute({ input: patch(move('a.txt', './a.txt')) }, ctx),
      (error) => error.code === 'PATCH_SAME_TARGET',
    )
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'old\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply_patch：注册为内置工具并按 paths() 捕获工作区改动', { skip: !gitAvailable }, async () => {
  const { config, cleanup } = makeConfig()
  writeFileSync(join(config.workspace, 'a.txt'), 'old\n')
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      { text: '读', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'a.txt' } }] },
      {
        text: '改',
        toolCalls: [{
          id: 'p1',
          name: 'apply_patch',
          args: {
            input: patch(
              update('a.txt', 'old', 'new'),
              add('b.txt', 'created'),
            ),
          },
        }],
      },
      { text: '完成', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    assert.ok(app.capabilities().tools.some((tool) => tool.name === 'apply_patch'))
    const runtime = await app.createSession()
    try {
      const result = await runtime.run('用补丁修改 a 并新增 b')
      assert.equal(result.ended.kind, 'completed')
      assert.equal(readFileSync(join(config.workspace, 'a.txt'), 'utf8'), 'new\n')
      assert.equal(readFileSync(join(config.workspace, 'b.txt'), 'utf8'), 'created\n')
      const event = runtime.session.events.find((item) => item.type === 'workspace/changes')
      assert.ok(event !== undefined)
      assert.deepEqual(event.data.files.map((file) => file.path).sort(), ['a.txt', 'b.txt'])
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})
