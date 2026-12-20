import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileTool, writeFileTool, editFileTool, listDirTool, globTool, grepTool } from '../dist/tools/fs.js'
import { Observations } from '../dist/security/observation.js'
import { TodoBoard } from '../dist/core/todo.js'
import { Logger } from '../dist/core/logger.js'

function context(cwd) {
  return {
    cwd,
    sessionId: 's-fs',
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
  return mkdtempSync(join(tmpdir(), 'porterai-fs-'))
}

test('fs：读不存在的文件会记录"确认不存在"，随后可以写', async () => {
  const dir = tempDir()
  try {
    const ctx = context(dir)
    await assert.rejects(() => readFileTool.execute({ path: 'a.txt' }, ctx), (error) => error.code === 'ENOENT')
    const observation = ctx.observations.get(join(dir, 'a.txt'))
    assert.equal(observation.exists, false)

    const result = await writeFileTool.execute({ path: 'a.txt', content: 'hello' }, ctx)
    assert.match(result, /已创建 a\.txt/)
    assert.equal((await readFileTool.execute({ path: 'a.txt' }, ctx)), 'hello')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：没读过就写被拒绝（FS_NOT_OBSERVED）', async () => {
  const dir = tempDir()
  try {
    const ctx = context(dir)
    await assert.rejects(
      () => writeFileTool.execute({ path: 'b.txt', content: 'x' }, ctx),
      (error) => error.code === 'FS_NOT_OBSERVED',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：编辑要求唯一匹配，replace_all 与字面量 $ 都正确', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'c.txt'), 'a a b', 'utf8')
    const ctx = context(dir)
    await readFileTool.execute({ path: 'c.txt' }, ctx)
    await assert.rejects(
      () => editFileTool.execute({ path: 'c.txt', old_string: 'a', new_string: 'x' }, ctx),
      (error) => error.code === 'EDIT_NOT_UNIQUE',
    )
    await editFileTool.execute({ path: 'c.txt', old_string: 'a', new_string: 'x', replace_all: true }, ctx)
    assert.equal(await readFileTool.execute({ path: 'c.txt' }, ctx), 'x x b')

    await readFileTool.execute({ path: 'c.txt' }, ctx)
    await editFileTool.execute({ path: 'c.txt', old_string: 'x x', new_string: '$& literal $1' }, ctx)
    assert.equal(await readFileTool.execute({ path: 'c.txt' }, ctx), '$& literal $1 b')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：edit 找不到 old_string 时给出可操作错误', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'd.txt'), 'abc', 'utf8')
    const ctx = context(dir)
    await readFileTool.execute({ path: 'd.txt' }, ctx)
    await assert.rejects(
      () => editFileTool.execute({ path: 'd.txt', old_string: 'zzz', new_string: 'x' }, ctx),
      (error) => error.code === 'EDIT_NOT_FOUND',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：list_dir / glob / grep 的基本形状', async () => {
  const dir = tempDir()
  try {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const answer = 42\n', 'utf8')
    const ctx = context(dir)

    const listing = await listDirTool.execute({ path: '.' }, ctx)
    assert.match(listing, /README\.md/)
    assert.match(listing, /src\//)

    const globbed = await globTool.execute({ pattern: 'src/**/*.ts' }, ctx)
    assert.match(globbed, /src\/a\.ts|src\\a\.ts/)

    const grepped = await grepTool.execute({ pattern: 'answer\\s*=\\s*42', path: 'src' }, ctx)
    assert.match(grepped, /a\.ts:1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：二进制文件拒绝按文本读取', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
    const ctx = context(dir)
    await assert.rejects(
      () => readFileTool.execute({ path: 'bin.dat' }, ctx),
      (error) => error.code === 'BINARY_FILE',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
