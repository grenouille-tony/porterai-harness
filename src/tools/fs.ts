/**
 * PorterAI Harness · 文件工具
 *
 * 覆盖 coding agent 90% 的文件操作：
 *   read_file / read_image / write_file / apply_patch / edit_file / list_dir / glob / grep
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
import { PROMPT_ORDERS } from '../core/prompt.js'
import { applyPatchTool } from './apply-patch.js'
import { readImageTool } from './image.js'

const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_READ_LINES = 2_000
const MAX_READ_BYTES = 50 * 1024
const MAX_READ_LINE_LENGTH = 2_000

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

function textLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function clipReadLine(line: string): string {
  return line.length > MAX_READ_LINE_LENGTH
    ? `${line.slice(0, MAX_READ_LINE_LENGTH)}…（此行过长，已截断）`
    : line
}

/* ────────────────────────────── read_file ────────────────────────────── */

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description:
    '读取工作目录下的文本文件。返回带行号的文本，单次默认最多 2000 行或 50KB，超长行会截断；' +
    '大文件用 offset/limit 分段读。读取成功会记录一次"已观测"，这是之后修改该文件的前提；' +
    '读取不存在的路径也会记录"确认不存在"，从而允许随后创建它。',
  category: 'fs',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径' },
      offset: { type: 'integer', description: '起始行号（1-based，默认 1）', minimum: 1 },
      limit: { type: 'integer', description: '读取的最大行数（默认 2000，最多 2000）', minimum: 1, maximum: MAX_READ_LINES },
    },
    required: ['path'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  promptSections: [{
    name: 'tool:read',
    order: PROMPT_ORDERS.TOOL_READ,
    text: (ctx) => ctx.tools.includes('read_file')
      ? '修改已有文件前先 read_file 当前内容；它返回带行号的文本，大文件用 offset/limit 分段读，不要凭记忆或旧输出改文件。'
      : '',
  }],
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
    if (info.size > MAX_FILE_BYTES) {
      throw new ToolFailure(
        'FILE_TOO_LARGE',
        `read_file: ${path} 有 ${info.size} 字节，超过 ${MAX_FILE_BYTES} 字节上限。请用 grep 定位，或分段读取。`,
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
    const limit = Math.min(MAX_READ_LINES, Math.max(1, args.limit === undefined ? MAX_READ_LINES : numberArg(args, 'limit')))
    const lines = textLines(text)
    const totalLines = lines.length
    if (totalLines === 0) return `（${path} 是空文件，共 0 行）`
    if (offset > totalLines) {
      return `（${path} 共 ${totalLines} 行，起始行 ${offset} 超出范围）`
    }

    const rendered: string[] = []
    let outputBytes = 0
    let cappedByBytes = false
    const lastCandidate = Math.min(totalLines, offset - 1 + limit)
    for (let lineIndex = offset - 1; lineIndex < lastCandidate; lineIndex += 1) {
      const renderedLine = `${lineIndex + 1}: ${clipReadLine(lines[lineIndex] ?? '')}`
      const lineBytes = Buffer.byteLength(renderedLine, 'utf8') + (rendered.length > 0 ? 1 : 0)
      if (outputBytes + lineBytes > MAX_READ_BYTES) {
        cappedByBytes = true
        break
      }
      rendered.push(renderedLine)
      outputBytes += lineBytes
    }
    const endLine = rendered.length > 0 ? offset + rendered.length - 1 : offset - 1
    const footer = cappedByBytes
      ? `（输出已截断：显示第 ${offset}–${endLine} 行；用 offset=${endLine + 1} 继续）`
      : endLine < totalLines
        ? `（显示第 ${offset}–${endLine} 行 / 共 ${totalLines} 行；用 offset=${endLine + 1} 继续）`
        : `（文件结束，共 ${totalLines} 行）`
    return `${rendered.join('\n')}\n\n${footer}`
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
    '创建或完整覆盖一个文件。仅用于新文件或整文件重写；对已有文件的局部修改优先用 edit_file。' +
    '必须先 read_file 过该路径（不存在的路径读一次也算确认不存在），否则会被拒绝。' +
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
  promptSections: [{
    name: 'tool:write',
    order: PROMPT_ORDERS.TOOL_WRITE,
    text: (ctx) => {
      if (!ctx.tools.includes('write_file')) return ''
      const lines = ['write_file 仅用于新建文件或整文件重写。']
      lines.push(ctx.tools.includes('edit_file') ? '局部修改优先 edit_file。' : '局部修改优先使用精确编辑工具。')
      lines.push(ctx.tools.includes('read_file') ? '覆盖已有文件前必须先 read_file。' : '覆盖已有文件前必须先读取当前内容。')
      return lines.join('')
    },
  }],
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const content = String(args.content ?? '')
    const abs = resolve(ctx.cwd, path)
    const before = await statSafe(abs)
    if (before.exists && !before.isFile) {
      throw new ToolFailure('EISDIR', `write_file: ${path} 是目录，不能覆盖。`, 'IsDirectoryError')
    }
    const verdict = ctx.observations.check(abs, before)
    if (!verdict.ok) throw new ToolFailure(verdict.code, verdict.reason, 'FsObservationError')

    await atomicWrite(abs, content)
    const after = await statSafe(abs)
    ctx.observations.record({ path: abs, exists: true, mtimeMs: after.mtimeMs, size: after.size })
    return `${before.exists ? '已覆盖' : '已创建'} ${path}（${Buffer.byteLength(content, 'utf8')} 字节，${content.split('\n').length} 行）`
  },
}

/* ────────────────────────────── edit_file ───────────────────────────── */

interface FileEditRequest {
  oldString: string
  newString: string
  replaceAll: boolean
}

interface FileEditMatch {
  start: number
  end: number
  newText: string
  editIndex: number
}

function parseFileEdits(args: Record<string, unknown>): FileEditRequest[] {
  const hasSingleEdit = args.old_string !== undefined || args.new_string !== undefined
  if (args.edits !== undefined) {
    if (hasSingleEdit || args.replace_all === true) {
      throw new ToolFailure(
        'INVALID_ARGS',
        'edit_file: edits 不能和 old_string / new_string / replace_all 同时使用',
        'InvalidArgsError',
      )
    }
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      throw new ToolFailure('INVALID_ARGS', 'edit_file: edits 必须是非空数组', 'InvalidArgsError')
    }
    return args.edits.map((raw, index) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new ToolFailure('INVALID_ARGS', `edit_file: edits[${index}] 必须是对象`, 'InvalidArgsError')
      }
      const entry = raw as Record<string, unknown>
      if (typeof entry.old_string !== 'string' || entry.old_string === '') {
        throw new ToolFailure('INVALID_ARGS', `edit_file: edits[${index}].old_string 必须是非空字符串`, 'InvalidArgsError')
      }
      if (typeof entry.new_string !== 'string') {
        throw new ToolFailure('INVALID_ARGS', `edit_file: edits[${index}].new_string 必须是字符串`, 'InvalidArgsError')
      }
      return { oldString: entry.old_string, newString: entry.new_string, replaceAll: false }
    })
  }
  if (typeof args.old_string !== 'string' || args.old_string === '') {
    throw new ToolFailure('INVALID_ARGS', 'edit_file: old_string 必须是非空字符串', 'InvalidArgsError')
  }
  if (typeof args.new_string !== 'string') {
    throw new ToolFailure('INVALID_ARGS', 'edit_file: new_string 必须是字符串', 'InvalidArgsError')
  }
  return [{
    oldString: args.old_string,
    newString: args.new_string,
    replaceAll: booleanArg(args, 'replace_all', false),
  }]
}

function allOccurrences(haystack: string, needle: string): number[] {
  if (needle === '') return []
  const result: number[] = []
  let position = 0
  while (position <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, position)
    if (found === -1) break
    result.push(found)
    position = found + needle.length
  }
  return result
}

function resolveEditText(
  original: string,
  request: FileEditRequest,
): { oldText: string; newText: string; starts: number[] } {
  let oldText = request.oldString
  let newText = request.newString
  let starts = allOccurrences(original, oldText)
  if (starts.length === 0) {
    if (original.includes('\r\n') && !oldText.includes('\r')) {
      const crlfOld = oldText.replace(/\n/g, '\r\n')
      const crlfStarts = allOccurrences(original, crlfOld)
      if (crlfStarts.length > 0) {
        oldText = crlfOld
        newText = newText.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
        starts = crlfStarts
      }
    } else if (!original.includes('\r\n') && oldText.includes('\r\n')) {
      const lfOld = oldText.replace(/\r\n/g, '\n')
      const lfStarts = allOccurrences(original, lfOld)
      if (lfStarts.length > 0) {
        oldText = lfOld
        newText = newText.replace(/\r\n/g, '\n')
        starts = lfStarts
      }
    }
  }
  return { oldText, newText, starts }
}

function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let position = 0; position < index; position += 1) {
    if (text.charCodeAt(position) === 10) line += 1
  }
  return line
}

function applyFileEdits(original: string, path: string, requests: readonly FileEditRequest[]): {
  updated: string
  matches: FileEditMatch[]
} {
  const matches: FileEditMatch[] = []
  for (const [editIndex, request] of requests.entries()) {
    const prefix = requests.length > 1 ? `第 ${editIndex + 1} 个 ` : ''
    const { oldText, newText, starts } = resolveEditText(original, request)
    if (starts.length === 0) {
      throw new ToolFailure(
        'EDIT_NOT_FOUND',
        `edit_file: 在 ${path} 里找不到${prefix}old_string。请重新 read_file，确保复制的是原始文本（不要带行号）并包含完整缩进与换行。`,
        'EditConflictError',
      )
    }
    if (!request.replaceAll && starts.length > 1) {
      throw new ToolFailure(
        'EDIT_NOT_UNIQUE',
        `edit_file: ${prefix}old_string 在 ${path} 里出现 ${starts.length} 次。请提供更长的唯一片段，或使用单次 replace_all 或拆分 edits。`,
        'EditConflictError',
      )
    }
    for (const start of starts) {
      matches.push({ start, end: start + oldText.length, newText, editIndex })
    }
  }

  matches.sort((left, right) => left.start - right.start || left.end - right.end)
  for (let index = 1; index < matches.length; index += 1) {
    const previous = matches[index - 1]
    const current = matches[index]
    if (previous !== undefined && current !== undefined && current.start < previous.end) {
      throw new ToolFailure(
        'EDIT_OVERLAP',
        `edit_file: ${path} 的 edits 存在重叠（第 ${String(previous.editIndex + 1)} 项与第 ${String(current.editIndex + 1)} 项）。请合并重叠区域或缩短 old_string。`,
        'EditConflictError',
      )
    }
  }

  let updated = original
  for (const match of [...matches].sort((left, right) => right.start - left.start)) {
    updated = updated.slice(0, match.start) + match.newText + updated.slice(match.end)
  }
  return { updated, matches }
}

export const editFileTool: ToolDefinition = {
  name: 'edit_file',
  description:
    '对已有文件做精确字符串替换。推荐用 edits 数组一次提交多个互不重叠的位置，所有替换都基于原文件；' +
    '也兼容单个 old_string/new_string。old_string 必须与文件原始文本完全一致（含缩进、换行，不要带 read_file 的行号前缀），' +
    '且默认必须唯一；单个替换时 replace_all=true 可替换所有出现。改之前必须先 read_file（否则 FS_NOT_OBSERVED）。',
  category: 'fs',
  mutating: true,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径' },
      old_string: { type: 'string', description: '单个替换时要被替换的原文（必须精确匹配，不要带行号前缀）' },
      new_string: { type: 'string', description: '替换后的新文本（可为空字符串，表示删除）' },
      replace_all: { type: 'boolean', description: '是否替换所有出现（默认 false）' },
      edits: {
        type: 'array',
        description: '一次提交多个精确替换；每项 old_string 必须唯一且互不重叠，全部基于原始文件匹配',
        items: {
          type: 'object',
          properties: {
            old_string: { type: 'string', description: '要被替换的原文（必须唯一，不要带行号前缀）' },
            new_string: { type: 'string', description: '替换后的新文本' },
          },
          required: ['old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  promptSections: [{
    name: 'tool:edit',
    order: PROMPT_ORDERS.TOOL_EDIT,
    text: (ctx) => {
      if (!ctx.tools.includes('edit_file')) return ''
      return [
        'edit_file 做精确文本替换；old_string 必须与原始文本完全一致且唯一。',
        ctx.tools.includes('read_file') ? '不要复制 read_file 的行号前缀。' : '不要复制阅读工具的行号前缀。',
        '多个位置用 edits 数组一次提交。',
      ].join('')
    },
  }],
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const requests = parseFileEdits(args)

    const abs = resolve(ctx.cwd, path)
    const before = await statSafe(abs)
    if (!before.exists) {
      ctx.observations.record({ path: abs, exists: false, mtimeMs: 0, size: 0 })
      throw new ToolFailure('ENOENT', `edit_file: ${path} 不存在。请先 read_file 确认，或改用 write_file。`, 'FileNotFoundError')
    }
    const verdict = ctx.observations.check(abs, before)
    if (!verdict.ok) throw new ToolFailure(verdict.code, verdict.reason, 'FsObservationError')

    const original = await readFile(abs, 'utf8')
    const { updated, matches } = applyFileEdits(original, path, requests)
    await atomicWrite(abs, updated)
    const after = await statSafe(abs)
    ctx.observations.record({ path: abs, exists: true, mtimeMs: after.mtimeMs, size: after.size })
    const lineNumbers = [...new Set(matches.map((match) => lineNumberAt(original, match.start)))].sort((a, b) => a - b)
    const location = lineNumbers.length > 0 ? `，第 ${lineNumbers.join('、')} 行` : ''
    return `已修改 ${path}（替换 ${matches.length} 处${location}，${Buffer.byteLength(updated, 'utf8')} 字节）`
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
  promptSections: [{
    name: 'tool:list_dir',
    order: PROMPT_ORDERS.TOOL_LIST_DIR,
    text: (ctx) => ctx.tools.includes('list_dir') ? 'list_dir 只看一层目录；递归查找用 glob。' : '',
  }],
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
  promptSections: [{
    name: 'tool:glob',
    order: PROMPT_ORDERS.TOOL_GLOB,
    text: (ctx) => ctx.tools.includes('glob')
      ? '按文件路径用 glob 定位，先缩小 pattern/path 范围，再读取相关片段，不要把整棵目录树倒进上下文。'
      : '',
  }],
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
  promptSections: [{
    name: 'tool:grep',
    order: PROMPT_ORDERS.TOOL_GREP,
    text: (ctx) => ctx.tools.includes('grep')
      ? '按正文用 grep 定位；先用 path/include 缩小范围，再 read_file 命中位置附近内容，不要把整棵目录树或大文件倒进上下文。'
      : '',
  }],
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
  readImageTool,
  writeFileTool,
  applyPatchTool,
  editFileTool,
  listDirTool,
  globTool,
  grepTool,
]
