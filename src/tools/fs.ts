/**
 * PorterAI Harness · 文件工具
 *
 * 六个工具覆盖 coding agent 90% 的文件操作：
 *   read_file / write_file / edit_file / list_dir / glob / grep
 *
 * 关键设计：
 *   - **写前必读**：写/改都要过 Observations 门禁（读不存在的路径 = 确认不存在）；
 *   - **原子写**：先写临时文件再 rename，崩溃不会留下半个文件；
 *   - **输出有界**：读文件按行截断、grep/glob 有上限，配合 spill 策略避免撑爆上下文；
 *   - **路径不自己判沙箱**：交给流水线的 sandboxPolicy，工具只负责"做"。
 */

import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { ToolFailure, booleanArg, numberArg, stringArg, type ToolDefinition, type ToolContext } from './types.js'
import { globToRegExp, toPosix, walkFiles } from './paths.js'

const MAX_READ_BYTES = 5 * 1024 * 1024

async function statSafe(path: string): Promise<{ exists: boolean; mtimeMs: number; size: number; isFile: boolean }> {
  try {
    const info = await stat(path)
    return { exists: true, mtimeMs: info.mtimeMs, size: info.size, isFile: info.isFile() }
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, isFile: false }
  }
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 4_096)
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true
  }
  return false
}

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') starts.push(index + 1)
  }
  return starts
}

/* ────────────────────────────── read_file ────────────────────────────── */

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description:
    '读取工作目录下的文本文件。可指定 1-based 的起始行与行数（默认前 2000 行）。' +
    '读取成功会记录一次"已观测"，这是之后修改该文件的前提；读取不存在的路径也会记录"确认不存在"，从而允许随后创建它。',
  category: 'fs',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径' },
      offset: { type: 'integer', description: '起始行号（1-based，默认 1）', minimum: 1 },
      limit: { type: 'integer', description: '读取的最大行数（默认 2000，最多 5000）', minimum: 1, maximum: 5000 },
    },
    required: ['path'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  isConcurrencySafe: () => true,
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const abs = resolve(ctx.cwd, path)
    const info = await statSafe(abs)
    if (!info.exists) {
      ctx.observations.record({ path: abs, exists: false, mtimeMs: 0, size: 0 })
      throw new ToolFailure(
        'ENOENT',
        `read_file: ${path} 不存在（已记录为"确认不存在"；如需创建，可直接调用 write_file）。`,
        'FileNotFoundError',
      )
    }
    if (!info.isFile) throw new ToolFailure('EISDIR', `read_file: ${path} 是目录，请用 list_dir 或 glob。`, 'IsDirectoryError')
    if (info.size > MAX_READ_BYTES) {
      throw new ToolFailure(
        'FILE_TOO_LARGE',
        `read_file: ${path} 有 ${info.size} 字节，超过 ${MAX_READ_BYTES} 字节上限。请用 grep 定位，或分段读取。`,
        'FileTooLargeError',
      )
    }
    const buffer = await readFile(abs)
    if (looksBinary(buffer)) {
      throw new ToolFailure('BINARY_FILE', `read_file: ${path} 看起来是二进制文件，不能按文本读取。`, 'BinaryFileError')
    }
    const text = buffer.toString('utf8')
    ctx.observations.record({ path: abs, exists: true, mtimeMs: info.mtimeMs, size: info.size })

    const offset = Math.max(1, args.offset === undefined ? 1 : numberArg(args, 'offset'))
    const limit = Math.min(5000, Math.max(1, args.limit === undefined ? 2000 : numberArg(args, 'limit')))
    const starts = lineStarts(text)
    const totalLines = starts.length
    if (offset > totalLines) {
      return `（${path} 共 ${totalLines} 行，起始行 ${offset} 超出范围）`
    }
    const startChar = starts[offset - 1] ?? 0
    const endLine = Math.min(totalLines, offset + limit - 1)
    const endChar = endLine < totalLines ? (starts[endLine] ?? text.length) : text.length
    const slice = text.slice(startChar, endChar)
    if (offset === 1 && limit >= totalLines) return slice
    return (
      `（${path} 第 ${offset}–${endLine} 行 / 共 ${totalLines} 行）\n` +
      slice +
      (endLine < totalLines ? `\n…（还有 ${totalLines - endLine} 行；用 offset=${endLine + 1} 继续读）` : '')
    )
  },
}

/* ────────────────────────────── write_file ───────────────────────────── */

async function atomicWrite(abs: string, content: string): Promise<void> {
  await mkdir(dirname(abs), { recursive: true })
  const temp = join(dirname(abs), `.${basename(abs)}.porterai-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  try {
    await writeFile(temp, content, 'utf8')
    await rename(temp, abs)
  } catch (error) {
    try {
      await unlink(temp)
    } catch {
      // 临时文件可能根本没建出来。
    }
    throw error
  }
}

export const writeFileTool: ToolDefinition = {
  name: 'write_file',
  description:
    '创建或覆盖文件。必须先 read_file 过该路径（不存在的路径读一次也算确认不存在），否则会被拒绝。' +
    '写入是原子的（临时文件 + rename），不会留下半个文件。',
  category: 'fs',
  mutating: true,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径' },
      content: { type: 'string', description: '要写入的完整内容' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const content = String(args.content ?? '')
    const abs = resolve(ctx.cwd, path)
    const before = await statSafe(abs)
    const verdict = ctx.observations.check(abs, before)
    if (!verdict.ok) throw new ToolFailure(verdict.code, verdict.reason, 'FsObservationError')

    await atomicWrite(abs, content)
    const after = await statSafe(abs)
    ctx.observations.record({ path: abs, exists: true, mtimeMs: after.mtimeMs, size: after.size })
    return `${before.exists ? '已覆盖' : '已创建'} ${path}（${Buffer.byteLength(content, 'utf8')} 字节，${content.split('\n').length} 行）`
  },
}

/* ────────────────────────────── edit_file ───────────────────────────── */

export const editFileTool: ToolDefinition = {
  name: 'edit_file',
  description:
    '在文件里做精确字符串替换。old_string 必须与文件内容完全一致（含缩进），且默认必须唯一；' +
    'replace_all=true 时替换所有出现。改之前必须先 read_file（否则 FS_NOT_OBSERVED）。',
  category: 'fs',
  mutating: true,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径' },
      old_string: { type: 'string', description: '要被替换的原文（必须精确匹配）' },
      new_string: { type: 'string', description: '替换后的新文本（可为空字符串，表示删除）' },
      replace_all: { type: 'boolean', description: '是否替换所有出现（默认 false）' },
    },
    required: ['path', 'old_string', 'new_string'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const oldString = String(args.old_string ?? '')
    const newString = String(args.new_string ?? '')
    const replaceAll = booleanArg(args, 'replace_all', false)
    if (oldString === '') throw new ToolFailure('INVALID_ARGS', 'old_string 不能为空', 'InvalidArgsError')

    const abs = resolve(ctx.cwd, path)
    const before = await statSafe(abs)
    if (!before.exists) {
      ctx.observations.record({ path: abs, exists: false, mtimeMs: 0, size: 0 })
      throw new ToolFailure('ENOENT', `edit_file: ${path} 不存在。请先 read_file 确认，或改用 write_file。`, 'FileNotFoundError')
    }
    const verdict = ctx.observations.check(abs, before)
    if (!verdict.ok) throw new ToolFailure(verdict.code, verdict.reason, 'FsObservationError')

    const original = await readFile(abs, 'utf8')
    const occurrences = original.split(oldString).length - 1
    if (occurrences === 0) {
      throw new ToolFailure(
        'EDIT_NOT_FOUND',
        `edit_file: 在 ${path} 里找不到 old_string。请重新 read_file，确保包含完整缩进与换行后重试。`,
        'EditConflictError',
      )
    }
    if (occurrences > 1 && !replaceAll) {
      throw new ToolFailure(
        'EDIT_NOT_UNIQUE',
        `edit_file: old_string 在 ${path} 里出现 ${occurrences} 次。请提供更长的唯一片段，或设置 replace_all=true。`,
        'EditConflictError',
      )
    }
    const updated = replaceAll
      ? original.split(oldString).join(newString)
      : original.replace(oldString, () => newString)
    await atomicWrite(abs, updated)
    const after = await statSafe(abs)
    ctx.observations.record({ path: abs, exists: true, mtimeMs: after.mtimeMs, size: after.size })
    return `已修改 ${path}（替换 ${replaceAll ? occurrences : 1} 处，${Buffer.byteLength(updated, 'utf8')} 字节）`
  },
}

/* ────────────────────────────── list_dir ───────────────────────────── */

export const listDirTool: ToolDefinition = {
  name: 'list_dir',
  description: '列出目录内容（默认当前工作目录），显示类型与大小。不递归；需要递归请用 glob。',
  category: 'fs',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的目录路径（默认 "."）' },
    },
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  isConcurrencySafe: () => true,
  async execute(args, ctx) {
    const path = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
    const abs = resolve(ctx.cwd, path)
    const info = await statSafe(abs)
    if (!info.exists) throw new ToolFailure('ENOENT', `list_dir: ${path} 不存在`, 'FileNotFoundError')
    if (!info.isFile) {
      const entries = await readdir(abs, { withFileTypes: true })
      const lines: string[] = [`${path}（${entries.length} 项）`]
      const sorted = entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      })
      for (const entry of sorted.slice(0, 500)) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.porterai') continue
        if (entry.isDirectory()) {
          lines.push(`dir  ${entry.name}/`)
        } else {
          let size = 0
          try {
            size = (await stat(join(abs, entry.name))).size
          } catch {
            // 文件可能刚被删。
          }
          lines.push(`file ${String(size).padStart(9)}  ${entry.name}`)
        }
      }
      if (sorted.length > 500) lines.push(`…（只显示前 500 项，共 ${sorted.length} 项）`)
      return lines.join('\n')
    }
    return `（${path} 是文件，不是目录；用 read_file 读取）`
  },
}

/* ────────────────────────────── glob ───────────────────────────── */

export const globTool: ToolDefinition = {
  name: 'glob',
  description:
    '按 glob 模式查找文件（支持 **、*、?、{a,b}），返回相对工作目录的路径。' +
    '自动跳过 .git / node_modules / .porterai 与配置里的 ignore。',
  category: 'fs',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '例如 "src/**/*.ts" 或 "**/*.test.mjs"' },
      path: { type: 'string', description: '搜索根目录（默认 "."）' },
      max_results: { type: 'integer', description: '最多返回多少条（默认 200，最多 1000）', minimum: 1, maximum: 1000 },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  isConcurrencySafe: () => true,
  async execute(args, ctx) {
    const pattern = stringArg(args, 'pattern')
    const rootRel = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
    const root = resolve(ctx.cwd, rootRel)
    const maxResults = Math.min(1000, Math.max(1, args.max_results === undefined ? 200 : numberArg(args, 'max_results')))
    const matcher = globToRegExp(pattern)
    const files = await walkFiles(root, {
      ignore: ctx.config.ignore,
      maxFiles: 50_000,
      signal: ctx.signal,
    })
    const hits = files.filter((file) => matcher.test(file.rel)).slice(0, maxResults)
    if (hits.length === 0) return `没有文件匹配 ${pattern}（搜索根：${rootRel}）`
    return hits.map((file) => toPosix(relative(ctx.cwd, file.abs))).join('\n') +
      (hits.length >= maxResults ? `\n…（达到上限 ${maxResults} 条，请缩小范围）` : '')
  },
}

/* ────────────────────────────── grep ───────────────────────────── */

export const grepTool: ToolDefinition = {
  name: 'grep',
  description:
    '在工作目录内按正则搜索文件内容，返回 路径:行号: 文本。默认忽略大小写；可用 include 限定文件（如 "*.ts"）。' +
    '适合在大仓库里定位代码，不要用 run_cmd 调 grep/findstr。',
  category: 'fs',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式（JavaScript 语法）' },
      path: { type: 'string', description: '搜索根目录（默认 "."）' },
      include: { type: 'string', description: '只搜索匹配此 glob 的文件，例如 "*.ts"' },
      ignore_case: { type: 'boolean', description: '是否忽略大小写（默认 true）' },
      max_results: { type: 'integer', description: '最多返回多少条（默认 200，最多 1000）', minimum: 1, maximum: 1000 },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  isConcurrencySafe: () => true,
  async execute(args, ctx) {
    const pattern = stringArg(args, 'pattern')
    const rootRel = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
    const root = resolve(ctx.cwd, rootRel)
    const include = typeof args.include === 'string' && args.include !== '' ? globToRegExp(args.include) : undefined
    const ignoreCase = booleanArg(args, 'ignore_case', true)
    const maxResults = Math.min(1000, Math.max(1, args.max_results === undefined ? 200 : numberArg(args, 'max_results')))
    let regex: RegExp
    try {
      regex = new RegExp(pattern, ignoreCase ? 'i' : '')
    } catch (error) {
      throw new ToolFailure(
        'INVALID_ARGS',
        `grep: 非法正则 ${JSON.stringify(pattern)}：${error instanceof Error ? error.message : String(error)}`,
        'InvalidArgsError',
      )
    }

    const files = await walkFiles(root, {
      ignore: ctx.config.ignore,
      maxFiles: 20_000,
      maxFileBytes: 2 * 1024 * 1024,
      signal: ctx.signal,
    })
    const hits: string[] = []
    for (const file of files) {
      if (ctx.signal.aborted) break
      if (include !== undefined && !include.test(file.rel) && !include.test(toPosix(file.abs))) continue
      let text: string
      try {
        const buffer = await readFile(file.abs)
        if (looksBinary(buffer)) continue
        text = buffer.toString('utf8')
      } catch {
        continue
      }
      const lines = text.split(/\r?\n/)
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? ''
        if (!regex.test(line)) continue
        const rel = toPosix(relative(ctx.cwd, file.abs))
        hits.push(`${rel}:${index + 1}: ${line.trim().slice(0, 240)}`)
        if (hits.length >= maxResults) break
      }
      if (hits.length >= maxResults) break
    }
    if (hits.length === 0) return `没有匹配 ${JSON.stringify(pattern)} 的内容（搜索根：${rootRel}）`
    return hits.join('\n') + (hits.length >= maxResults ? `\n…（达到上限 ${maxResults} 条，请缩小范围）` : '')
  },
}

export const fsTools: readonly ToolDefinition[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  globTool,
  grepTool,
]
