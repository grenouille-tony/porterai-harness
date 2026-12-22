import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    const read = await readFileTool.execute({ path: 'a.txt' }, ctx)
    assert.match(read, /^1: hello$/m)
    assert.match(read, /文件结束，共 1 行/)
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
    assert.match(await readFileTool.execute({ path: 'c.txt' }, ctx), /1: x x b/)

    await readFileTool.execute({ path: 'c.txt' }, ctx)
    await editFileTool.execute({ path: 'c.txt', old_string: 'x x', new_string: '$& literal $1' }, ctx)
    assert.match(await readFileTool.execute({ path: 'c.txt' }, ctx), /1: \$& literal \$1 b/)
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

test('fs：read_file 带行号、分页与长行截断', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'lines.txt'), 'one\ntwo\nthree\nfour\n', 'utf8')
    const ctx = context(dir)
    const page = await readFileTool.execute({ path: 'lines.txt', offset: 2, limit: 2 }, ctx)
    assert.match(page, /^2: two\n3: three/m)
    assert.match(page, /显示第 2–3 行 \/ 共 4 行；用 offset=4 继续/)

    writeFileSync(join(dir, 'long.txt'), 'x'.repeat(2_100), 'utf8')
    await readFileTool.execute({ path: 'long.txt' }, ctx)
    const long = await readFileTool.execute({ path: 'long.txt', limit: 1 }, ctx)
    assert.match(long, /^1: x{2000}…（此行过长，已截断）/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：read_file 按字节上限截断', async () => {
  const dir = tempDir()
  try {
    const content = Array.from({ length: 1000 }, (_, index) => `line ${index + 1} ${'x'.repeat(50)}`).join('\n')
    writeFileSync(join(dir, 'big.txt'), content, 'utf8')
    const ctx = context(dir)
    const result = await readFileTool.execute({ path: 'big.txt' }, ctx)
    assert.match(result, /输出已截断/)
    assert.ok(Buffer.byteLength(result, 'utf8') < 60 * 1024)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：edit_file 一次提交多个替换，重叠时拒绝且不写文件', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'multi.txt'), 'one two three\n', 'utf8')
    const ctx = context(dir)
    await readFileTool.execute({ path: 'multi.txt' }, ctx)
    const result = await editFileTool.execute({
      path: 'multi.txt',
      edits: [
        { old_string: 'one', new_string: '1' },
        { old_string: 'three', new_string: '3' },
      ],
    }, ctx)
    assert.match(result, /替换 2 处/)
    assert.match(await readFileTool.execute({ path: 'multi.txt' }, ctx), /1: 1 two 3/)

    writeFileSync(join(dir, 'overlap.txt'), 'abcdef', 'utf8')
    await readFileTool.execute({ path: 'overlap.txt' }, ctx)
    await assert.rejects(
      () => editFileTool.execute({
        path: 'overlap.txt',
        edits: [
          { old_string: 'abc', new_string: 'x' },
          { old_string: 'cde', new_string: 'y' },
        ],
      }, ctx),
      (error) => error.code === 'EDIT_OVERLAP',
    )
    assert.equal(readFileSync(join(dir, 'overlap.txt'), 'utf8'), 'abcdef')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：edit_file 兼容模型发送的 LF 匹配 CRLF 文件', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'crlf.txt'), 'first\r\nsecond\r\n', 'utf8')
    const ctx = context(dir)
    await readFileTool.execute({ path: 'crlf.txt' }, ctx)
    await editFileTool.execute({
      path: 'crlf.txt',
      old_string: 'first\nsecond',
      new_string: '1\n2',
    }, ctx)
    assert.equal(readFileSync(join(dir, 'crlf.txt'), 'utf8'), '1\r\n2\r\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs：write_file 不能覆盖目录', async () => {
  const dir = tempDir()
  try {
    mkdirSync(join(dir, 'sub'))
    const ctx = context(dir)
    await assert.rejects(
      () => writeFileTool.execute({ path: 'sub', content: 'x' }, ctx),
      (error) => error.code === 'EISDIR',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
