/**
 * PorterAI Harness · apply_patch 工具
 *
 * 用一份补丁批量新增、更新、删除、移动 UTF-8 文本文件：
 *   - 跨文件或多个分离区域优先于多次 edit_file；
 *   - 整份补丁先做只读预检（语法/观测门禁/匹配/路径），任一失败则不改任何文件；
 *   - 预检通过后按顺序应用，遇到失败立即停止、不回滚（与 dsh 一致，重试前需重新 read_file）；
 *   - 修改/删除/移动已有文件仍需通过写前观测门禁（read_file 记录）；新建不存在的文件可直接 Add File。
 *
 * 补丁格式（Codex 风格）：
 *   *** Begin Patch
 *   *** Add File: path
 *   +line
 *   *** Update File: path
 *   *** Move to: path
 *   @@ context
 *    context
 *   -old
 *   +new
 *   *** End of File
 *   *** Delete File: path
 *   *** End Patch
 */

import { lstat, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { ToolFailure, stringArg, type ToolContext, type ToolDefinition } from './types.js'
import { PROMPT_ORDERS } from '../core/prompt.js'

const MAX_FILE_BYTES = 5 * 1024 * 1024

const BEGIN = '*** Begin Patch'
const END = '*** End Patch'
const EOF_MARKER = '*** End of File'
const MOVE_PREFIX = '*** Move to: '
const ADD_PREFIX = '*** Add File: '
const DELETE_PREFIX = '*** Delete File: '
const UPDATE_PREFIX = '*** Update File: '

/* ────────────────────────────── 补丁解析 ────────────────────────────── */

export interface PatchHunk {
  /** 补丁输入里的 1-based 行号（@@ 标记行或第一个内容行） */
  lineNumber: number
  /** `@@ ` 后的锚点文本（可选） */
  context?: string
  /** 上下文 + 删除行（去掉行首前缀与行尾） */
  oldLines: string[]
  /** 上下文 + 新增行（去掉行首前缀与行尾） */
  newLines: string[]
  /** 是否由 `*** End of File` 锚定到文件末尾 */
  isEndOfFile: boolean
}

export type PatchOperation =
  | { kind: 'add'; path: string; lineNumber: number; content: string }
  | { kind: 'delete'; path: string; lineNumber: number }
  | {
      kind: 'update'
      path: string
      lineNumber: number
      moveTo?: string
      hunks: PatchHunk[]
    }

export class PatchParseError extends Error {
  readonly lineNumber: number
  readonly reason: string

  constructor(lineNumber: number, reason: string) {
    super(`Invalid patch at line ${lineNumber}: ${reason}`)
    this.name = 'PatchParseError'
    this.lineNumber = lineNumber
    this.reason = reason
  }
}

interface InputLine {
  text: string
  number: number
}

function trimEndWhitespace(value: string): string {
  let end = value.length
  while (end > 0 && /\s/.test(value.charAt(end - 1))) end -= 1
  return value.slice(0, end)
}

function patchLines(patch: string): InputLine[] {
  const raw = patch.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  let start = 0
  while (start < raw.length && (raw[start] ?? '').trim() === '') start += 1
  let end = raw.length
  while (end > start && (raw[end - 1] ?? '').trim() === '') end -= 1
  let lines = raw.slice(start, end).map((text, index) => ({ text, number: start + index + 1 }))

  const first = lines[0]
  const last = lines.at(-1)
  if (first === undefined || last === undefined) {
    throw new PatchParseError(1, `Expected '${BEGIN}'`)
  }
  if (
    ['<<EOF', "<<'EOF'", '<<"EOF"'].includes(first.text.trim()) &&
    last.text.trim().endsWith('EOF') &&
    lines.length >= 4
  ) {
    lines = lines.slice(1, -1)
  }
  const head = lines[0]
  const tail = lines.at(-1)
  if (head === undefined || tail === undefined) {
    throw new PatchParseError(1, `Expected '${BEGIN}'`)
  }
  if (head.text.trim() !== BEGIN) {
    throw new PatchParseError(head.number, `Expected '${BEGIN}'`)
  }
  if (tail.text.trim() !== END) {
    throw new PatchParseError(tail.number, `Expected '${END}'`)
  }
  return lines
}

function emptyHunk(hunk: PatchHunk): boolean {
  return hunk.oldLines.length === 0 && hunk.newLines.length === 0
}

function ensureUpdate(operation: PatchOperation | undefined, lineNumber: number): void {
  if (operation?.kind !== 'update') return
  const last = operation.hunks.at(-1)
  if (last === undefined) {
    throw new PatchParseError(operation.lineNumber, `Update for '${operation.path}' requires at least one hunk`)
  }
  if (emptyHunk(last)) {
    throw new PatchParseError(lineNumber, 'Update hunk must contain context, added, or removed lines')
  }
}

function newHunk(lineNumber: number): PatchHunk {
  return { lineNumber, oldLines: [], newLines: [], isEndOfFile: false }
}

function readUpdate(operation: Extract<PatchOperation, { kind: 'update' }>, line: InputLine): void {
  const markerText = trimEndWhitespace(line.text)
  const previous = operation.hunks.at(-1)
  const isMarker = markerText === '@@' || markerText.startsWith('@@ ')

  if (previous?.isEndOfFile === true) {
    if (line.text === '') return
    if (!isMarker) throw new PatchParseError(line.number, "Expected '@@' after '*** End of File'")
  }
  if (previous === undefined && operation.moveTo === undefined && markerText.startsWith(MOVE_PREFIX)) {
    const destination = markerText.slice(MOVE_PREFIX.length).trim()
    if (destination === '') throw new PatchParseError(line.number, '*** Move to: requires a path')
    operation.moveTo = destination
    return
  }
  if (isMarker) {
    if (previous !== undefined && emptyHunk(previous)) {
      throw new PatchParseError(line.number, 'Update hunk must contain context, added, or removed lines')
    }
    const hunk = newHunk(line.number)
    if (markerText.startsWith('@@ ')) hunk.context = markerText.slice(3)
    operation.hunks.push(hunk)
    return
  }
  if (markerText === EOF_MARKER) {
    if (previous !== undefined) {
      if (emptyHunk(previous)) {
        throw new PatchParseError(line.number, 'Update hunk must contain context, added, or removed lines')
      }
      previous.isEndOfFile = true
    }
    return
  }
  const prefix = line.text.charAt(0)
  if (line.text !== '' && prefix !== ' ' && prefix !== '+' && prefix !== '-') {
    throw new PatchParseError(line.number, "Expected a context (' '), added ('+'), removed ('-') line, or '@@'")
  }
  const hunk = previous ?? newHunk(line.number)
  if (previous === undefined) operation.hunks.push(hunk)
  const content = line.text.slice(1)
  if (prefix === '+') {
    hunk.newLines.push(content)
  } else if (prefix === '-') {
    hunk.oldLines.push(content)
  } else {
    hunk.oldLines.push(content)
    hunk.newLines.push(content)
  }
}

/** 解析完整补丁（只做文本解析，不读取或修改文件）。 */
export function parsePatch(patch: string): PatchOperation[] {
  const lines = patchLines(patch)
  const operations: PatchOperation[] = []
  // 首行与末行已由 patchLines 校验为 Begin/End，内部按顺序解析操作。
  for (const line of lines.slice(1, -1)) {
    const operation = operations.at(-1)
    const header = operation?.kind === 'update' ? trimEndWhitespace(line.text) : line.text.trim()
    if (header === END) {
      throw new PatchParseError(line.number, `Unexpected '${END}'`)
    } else if (header.startsWith(ADD_PREFIX)) {
      ensureUpdate(operation, line.number)
      const path = header.slice(ADD_PREFIX.length).trim()
      if (path === '') throw new PatchParseError(line.number, '*** Add File: requires a path')
      operations.push({ kind: 'add', path, lineNumber: line.number, content: '' })
    } else if (header.startsWith(DELETE_PREFIX)) {
      ensureUpdate(operation, line.number)
      const path = header.slice(DELETE_PREFIX.length).trim()
      if (path === '') throw new PatchParseError(line.number, '*** Delete File: requires a path')
      operations.push({ kind: 'delete', path, lineNumber: line.number })
    } else if (header.startsWith(UPDATE_PREFIX)) {
      ensureUpdate(operation, line.number)
      const path = header.slice(UPDATE_PREFIX.length).trim()
      if (path === '') throw new PatchParseError(line.number, '*** Update File: requires a path')
      operations.push({ kind: 'update', path, lineNumber: line.number, hunks: [] })
    } else if (operations.length === 0 && header.startsWith('*** Environment ID:')) {
      throw new PatchParseError(line.number, 'Environment ID headers are unsupported')
    } else if (operation?.kind === 'add' && line.text.startsWith('+')) {
      operation.content += `${line.text.slice(1)}\n`
    } else if (operation?.kind === 'update') {
      readUpdate(operation, line)
    } else {
      throw new PatchParseError(
        line.number,
        'Expected an Add File, Delete File, or Update File header; added content must start with +',
      )
    }
  }
  ensureUpdate(operations.at(-1), lines.at(-1)?.number ?? 1)
  return operations
}

/** 从补丁文本提取会涉及的路径（源路径与 Move to 目标）；解析失败返回空数组。 */
export function patchAffectedPaths(input: string): string[] {
  let operations: PatchOperation[]
  try {
    operations = parsePatch(input)
  } catch {
    return []
  }
  const paths: string[] = []
  for (const operation of operations) {
    paths.push(operation.path)
    if (operation.kind === 'update' && operation.moveTo !== undefined) paths.push(operation.moveTo)
  }
  return paths
}

/* ────────────────────────────── hunk 应用 ────────────────────────────── */

export interface HunkApplyFailure {
  hunkLineNumber: number
  stage: 'context' | 'oldLines'
  searchStart: number
  pattern: string[]
}

export type ApplyHunksResult =
  | { ok: true; after: string }
  | { ok: false; failure: HunkApplyFailure }

const WHITE_SPACE = /\p{White_Space}/u

function trimWhitespace(value: string, leading: boolean): string {
  let start = 0
  let end = value.length
  if (leading) {
    while (start < end && WHITE_SPACE.test(value.charAt(start))) start += 1
  }
  while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end -= 1
  return value.slice(start, end)
}

function normalizePunctuation(value: string): string {
  return trimWhitespace(value, true)
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/[\u2018-\u201B]/gu, "'")
    .replace(/[\u201C-\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, ' ')
}

const MATCH_PASSES: ReadonlyArray<(value: string) => string> = [
  (value) => value,
  (value) => trimWhitespace(value, false),
  (value) => trimWhitespace(value, true),
  normalizePunctuation,
]

function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof: boolean,
): number | undefined {
  if (pattern.length === 0) return start
  if (pattern.length > lines.length) return undefined
  const last = lines.length - pattern.length
  const first = eof ? last : start
  if (first > last || first < 0) return undefined
  for (const normalize of MATCH_PASSES) {
    const expected = pattern.map(normalize)
    for (let index = first; index <= last; index += 1) {
      if (expected.every((line, offset) => normalize(lines[index + offset] ?? '') === line)) return index
    }
  }
  return undefined
}

interface Replacement {
  start: number
  oldLength: number
  newLines: readonly string[]
}

/**
 * 把 hunk 应用到 LF 文本；所有搜索都基于原文本，失败时不返回半成品。
 * 成功后的非空文本以 LF 结尾（与 dsh/Codex 行为一致）。
 */
export function applyHunks(before: string, hunks: readonly PatchHunk[]): ApplyHunksResult {
  const original = before.replace(/\r\n/g, '\n').split('\n')
  if (original.at(-1) === '') original.pop()
  const replacements: Replacement[] = []
  let lineIndex = 0

  for (const hunk of hunks) {
    if (hunk.context !== undefined) {
      const pattern = [hunk.context]
      const found = seekSequence(original, pattern, lineIndex, false)
      if (found === undefined) {
        return {
          ok: false,
          failure: { hunkLineNumber: hunk.lineNumber, stage: 'context', searchStart: lineIndex, pattern },
        }
      }
      lineIndex = found + 1
    }
    if (hunk.oldLines.length === 0) {
      const start = original.at(-1) === '' ? original.length - 1 : original.length
      replacements.push({ start, oldLength: 0, newLines: hunk.newLines })
      continue
    }

    let pattern = hunk.oldLines
    let newLines = hunk.newLines
    let found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile)
    if (found === undefined && pattern.at(-1) === '') {
      pattern = pattern.slice(0, -1)
      if (newLines.at(-1) === '') newLines = newLines.slice(0, -1)
      found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile)
    }
    if (found === undefined) {
      return {
        ok: false,
        failure: {
          hunkLineNumber: hunk.lineNumber,
          stage: 'oldLines',
          searchStart: lineIndex,
          pattern: [...pattern],
        },
      }
    }
    replacements.push({ start: found, oldLength: pattern.length, newLines })
    lineIndex = found + pattern.length
  }

  replacements.sort((left, right) => left.start - right.start)
  let lines = original
  for (const replacement of replacements.reverse()) {
    lines = [
      ...lines.slice(0, replacement.start),
      ...replacement.newLines,
      ...lines.slice(replacement.start + replacement.oldLength),
    ]
  }
  if (lines.at(-1) !== '') lines.push('')
  return { ok: true, after: lines.join('\n') }
}

/* ────────────────────────────── 文件状态与预检 ────────────────────────────── */

interface StatInfo {
  exists: boolean
  isFile: boolean
  isDirectory: boolean
  mtimeMs: number
  size: number
}

async function statSafe(abs: string): Promise<StatInfo> {
  try {
    const info = await stat(abs)
    return {
      exists: true,
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      mtimeMs: info.mtimeMs,
      size: info.size,
    }
  } catch {
    return { exists: false, isFile: false, isDirectory: false, mtimeMs: 0, size: 0 }
  }
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 4_096)
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true
  }
  return false
}

async function atomicWrite(abs: string, content: string): Promise<void> {
  await mkdir(dirname(abs), { recursive: true })
  const temp = joinTempName(abs)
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

function joinTempName(abs: string): string {
  return `${dirname(abs)}/.${basename(abs)}.porterai-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
}

interface SimulatedFile {
  abs: string
  exists: boolean
  isFile: boolean
  isDirectory: boolean
  isSymbolicLink: boolean
  mtimeMs: number
  size: number
  /** 规范化为 LF 的文本；undefined 表示尚未加载 */
  content?: string
  hadCrlf: boolean
  /** 本补丁中更早的操作已经改动过它（后续操作不再重复观测检查） */
  touched: boolean
}

type PlannedOperation =
  | { kind: 'add'; path: string; abs: string; content: string }
  | { kind: 'delete'; path: string; abs: string }
  | { kind: 'update'; path: string; abs: string; content: string; hadCrlf: boolean }
  | {
      kind: 'move'
      srcPath: string
      srcAbs: string
      destPath: string
      destAbs: string
      content: string
      hadCrlf: boolean
    }

interface PatchRefusal {
  index: number
  code: string
  message: string
}

function formatPreview(pattern: readonly string[]): string {
  const first = pattern.slice(0, 1).join('')
  const characters = Array.from(first)
  return characters.length > 80 ? `${characters.slice(0, 80).join('')}…` : first
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

class PatchPlanner {
  private readonly states = new Map<string, SimulatedFile>()
  private readonly ctx: ToolContext

  constructor(ctx: ToolContext) {
    this.ctx = ctx
  }

  private async state(abs: string): Promise<SimulatedFile> {
    const existing = this.states.get(abs)
    if (existing !== undefined) return existing
    const info = await statSafe(abs)
    let isSymbolicLink = false
    if (info.exists) {
      try {
        isSymbolicLink = (await lstat(abs)).isSymbolicLink()
      } catch {
        // 无法 lstat 时按普通文件处理。
      }
    }
    const created: SimulatedFile = {
      abs,
      exists: info.exists,
      isFile: info.isFile,
      isDirectory: info.isDirectory,
      isSymbolicLink,
      mtimeMs: info.mtimeMs,
      size: info.size,
      hadCrlf: false,
      touched: false,
    }
    this.states.set(abs, created)
    return created
  }

  private requirePresentObservation(state: SimulatedFile): void {
    if (state.touched) return
    const verdict = this.ctx.observations.check(state.abs, {
      exists: state.exists,
      mtimeMs: state.mtimeMs,
      size: state.size,
    })
    if (!verdict.ok) throw new ToolFailure(verdict.code, verdict.reason, 'FsObservationError')
  }

  private requireDestinationObservation(state: SimulatedFile): void {
    if (state.touched || !state.exists) return
    const verdict = this.ctx.observations.check(state.abs, {
      exists: state.exists,
      mtimeMs: state.mtimeMs,
      size: state.size,
    })
    if (!verdict.ok) throw new ToolFailure(verdict.code, verdict.reason, 'FsObservationError')
  }

  private async ensureContent(state: SimulatedFile, display: string): Promise<string> {
    if (state.content !== undefined) return state.content
    if (!state.exists) {
      throw new ToolFailure('ENOENT', `cannot patch "${display}": not found`, 'FileNotFoundError')
    }
    if (!state.isFile) {
      throw new ToolFailure('EISDIR', `cannot patch "${display}": not a regular file`, 'IsDirectoryError')
    }
    if (state.size > MAX_FILE_BYTES) {
      throw new ToolFailure(
        'FILE_TOO_LARGE',
        `cannot patch "${display}": ${state.size} 字节超过 ${MAX_FILE_BYTES} 字节上限`,
        'FileTooLargeError',
      )
    }
    const buffer = await readFile(state.abs)
    if (looksBinary(buffer)) {
      throw new ToolFailure('BINARY_FILE', `cannot patch "${display}": binary file`, 'BinaryFileError')
    }
    const raw = buffer.toString('utf8')
    state.hadCrlf = raw.includes('\r\n')
    state.content = raw.replace(/\r\n/g, '\n')
    return state.content
  }

  async planAdd(operation: Extract<PatchOperation, { kind: 'add' }>): Promise<PlannedOperation> {
    const abs = resolve(this.ctx.cwd, operation.path)
    const state = await this.state(abs)
    if (state.isDirectory) {
      throw new ToolFailure('EISDIR', `cannot write "${operation.path}": is a directory`, 'IsDirectoryError')
    }
    if (state.exists && !state.isFile) {
      throw new ToolFailure('EISDIR', `cannot write "${operation.path}": not a regular file`, 'IsDirectoryError')
    }
    this.requireDestinationObservation(state)
    const content = operation.content.replace(/\r\n/g, '\n')
    state.exists = true
    state.isFile = true
    state.isDirectory = false
    state.isSymbolicLink = false
    state.content = content
    state.hadCrlf = false
    state.touched = true
    state.size = Buffer.byteLength(content, 'utf8')
    return { kind: 'add', path: operation.path, abs, content }
  }

  async planDelete(operation: Extract<PatchOperation, { kind: 'delete' }>): Promise<PlannedOperation> {
    const abs = resolve(this.ctx.cwd, operation.path)
    const state = await this.state(abs)
    if (state.isSymbolicLink) {
      throw new ToolFailure(
        'PATCH_SYMLINK_SOURCE',
        `cannot delete "${operation.path}": path is a symbolic link — operate on its target path instead`,
        'PatchError',
      )
    }
    if (!state.exists) {
      throw new ToolFailure('ENOENT', `cannot delete "${operation.path}": not found`, 'FileNotFoundError')
    }
    if (!state.isFile) {
      throw new ToolFailure('EISDIR', `cannot delete "${operation.path}": not a regular file`, 'IsDirectoryError')
    }
    this.requirePresentObservation(state)
    state.exists = false
    state.isFile = false
    state.isDirectory = false
    state.content = undefined
    state.touched = true
    state.size = 0
    state.mtimeMs = 0
    return { kind: 'delete', path: operation.path, abs }
  }

  async planUpdate(operation: Extract<PatchOperation, { kind: 'update' }>): Promise<PlannedOperation> {
    const srcAbs = resolve(this.ctx.cwd, operation.path)
    const source = await this.state(srcAbs)
    if (operation.moveTo !== undefined && source.isSymbolicLink) {
      throw new ToolFailure(
        'PATCH_SYMLINK_SOURCE',
        `cannot move "${operation.path}": path is a symbolic link — operate on its target path instead`,
        'PatchError',
      )
    }
    if (!source.exists) {
      throw new ToolFailure('ENOENT', `cannot modify "${operation.path}": not found`, 'FileNotFoundError')
    }
    if (!source.isFile) {
      throw new ToolFailure(
        'EISDIR',
        `cannot modify "${operation.path}": not a regular file`,
        'IsDirectoryError',
      )
    }
    this.requirePresentObservation(source)
    const beforeLf = await this.ensureContent(source, operation.path)
    const applied = applyHunks(beforeLf, operation.hunks)
    if (!applied.ok) {
      const failure = applied.failure
      throw new ToolFailure(
        'PATCH_MISMATCH',
        `cannot patch "${operation.path}": hunk at patch line ${failure.hunkLineNumber} (${failure.stage}) does not match — ${formatPreview(failure.pattern)}`,
        'PatchMismatchError',
      )
    }
    const content = applied.after
    const hadCrlf = source.hadCrlf

    if (operation.moveTo !== undefined) {
      const destAbs = resolve(this.ctx.cwd, operation.moveTo)
      if (samePath(srcAbs, destAbs)) {
        throw new ToolFailure(
          'PATCH_SAME_TARGET',
          `cannot move "${operation.path}" to itself`,
          'PatchError',
        )
      }
      const destination = await this.state(destAbs)
      if (destination.isDirectory) {
        throw new ToolFailure(
          'EISDIR',
          `cannot move "${operation.path}" to "${operation.moveTo}": destination is a directory`,
          'IsDirectoryError',
        )
      }
      if (destination.exists && !destination.isFile) {
        throw new ToolFailure(
          'EISDIR',
          `cannot move "${operation.path}" to "${operation.moveTo}": destination is not a regular file`,
          'IsDirectoryError',
        )
      }
      this.requireDestinationObservation(destination)

      source.exists = false
      source.isFile = false
      source.isDirectory = false
      source.content = undefined
      source.touched = true
      source.size = 0
      source.mtimeMs = 0

      destination.exists = true
      destination.isFile = true
      destination.isDirectory = false
      destination.isSymbolicLink = false
      destination.content = content
      destination.hadCrlf = hadCrlf
      destination.touched = true
      destination.size = Buffer.byteLength(content, 'utf8')
      return {
        kind: 'move',
        srcPath: operation.path,
        srcAbs,
        destPath: operation.moveTo,
        destAbs,
        content,
        hadCrlf,
      }
    }

    source.content = content
    source.touched = true
    source.size = Buffer.byteLength(content, 'utf8')
    return { kind: 'update', path: operation.path, abs: srcAbs, content, hadCrlf }
  }
}

/* ────────────────────────────── 应用与观测记录 ────────────────────────────── */

function renderContent(content: string, hadCrlf: boolean): string {
  return hadCrlf ? content.replace(/\n/g, '\r\n') : content
}

async function recordPresent(ctx: ToolContext, abs: string): Promise<void> {
  const info = await statSafe(abs)
  ctx.observations.record({ path: abs, exists: true, mtimeMs: info.mtimeMs, size: info.size })
}

function recordAbsent(ctx: ToolContext, abs: string): void {
  ctx.observations.record({ path: abs, exists: false, mtimeMs: 0, size: 0 })
}

function describePlan(plan: PlannedOperation): string {
  switch (plan.kind) {
    case 'add':
      return `新增 ${plan.path}`
    case 'delete':
      return `删除 ${plan.path}`
    case 'update':
      return `修改 ${plan.path}`
    case 'move':
      return `移动 ${plan.srcPath} -> ${plan.destPath}`
  }
}

async function commitPlans(plans: readonly PlannedOperation[], ctx: ToolContext): Promise<string> {
  const completed: string[] = []
  for (const [index, plan] of plans.entries()) {
    try {
      switch (plan.kind) {
        case 'add':
        case 'update':
          await atomicWrite(plan.abs, renderContent(plan.content, plan.kind === 'update' ? plan.hadCrlf : false))
          await recordPresent(ctx, plan.abs)
          break
        case 'delete':
          await unlink(plan.abs)
          recordAbsent(ctx, plan.abs)
          break
        case 'move':
          await atomicWrite(plan.destAbs, renderContent(plan.content, plan.hadCrlf))
          await unlink(plan.srcAbs)
          await recordPresent(ctx, plan.destAbs)
          recordAbsent(ctx, plan.srcAbs)
          break
      }
      completed.push(describePlan(plan))
    } catch (error) {
      const rawCode = (error as NodeJS.ErrnoException).code
      const code = rawCode !== undefined && rawCode !== '' ? rawCode : 'PATCH_COMMIT_FAILED'
      const reason = error instanceof Error ? error.message : String(error)
      const done = completed.length === 0 ? '无' : completed.join('；')
      throw new ToolFailure(
        code,
        `apply_patch 应用失败（第 ${index + 1}/${plans.length} 个操作）：${reason}\n` +
          `已完成 ${completed.length} 个操作，未回滚：${done}。请重新 read_file 受影响的文件后再重试。`,
        'PatchCommitError',
      )
    }
  }
  return `补丁已应用（共 ${plans.length} 个操作）：\n${completed.map((line) => `- ${line}`).join('\n')}`
}

/* ────────────────────────────── 工具定义 ────────────────────────────── */

export const applyPatchTool: ToolDefinition = {
  name: 'apply_patch',
  description:
    '用一份补丁新增、更新、删除或移动 UTF-8 文本文件；跨文件或多个分离区域时优先于多次 edit_file。' +
    '补丁以 `*** Begin Patch` 开始、`*** End Patch` 结束：`*** Add File: 路径` 后接 `+` 行；' +
    '`*** Update File: 路径` 可跟 `*** Move to: 路径`，用 `@@` 或 `@@ 上下文` 分块，' +
    '行首空格=上下文、`+`=新增、`-`=删除，`*** End of File` 锚定文件末尾；`*** Delete File: 路径` 删除。' +
    '路径相对工作目录。修改/删除/移动已有文件前必须先 read_file（否则 FS_NOT_OBSERVED）；' +
    '整份补丁会先做只读预检，任一失败则不改任何文件；开始应用后按顺序执行、遇错即停且不回滚，' +
    '重试前请重新 read_file 受影响的文件。',
  category: 'fs',
  mutating: true,
  parameters: {
    type: 'object',
    properties: {
      input: {
        type: 'string',
        description:
          '补丁文本：以 `*** Begin Patch` 开始、`*** End Patch` 结束；支持 Add File / Update File（+ Move to / End of File）/ Delete File。',
      },
    },
    required: ['input'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.input === 'string' ? patchAffectedPaths(args.input) : []),
  promptSections: [
    {
      name: 'tool:apply_patch',
      order: PROMPT_ORDERS.TOOL_APPLY_PATCH,
      text: (ctx) => {
        if (!ctx.tools.includes('apply_patch')) return ''
        const lines = [
          'apply_patch 用一份补丁批量新增/更新/删除/移动文件；跨文件或多个分离区域优先用它，不要多次 edit_file。',
          '格式：*** Begin Patch / *** End Patch；*** Add File: 路径（+ 开头）；*** Update File: 路径（可选 *** Move to: 路径；@@ 分块，空格=上下文、+=新增、-=删除）；*** Delete File: 路径。',
        ]
        lines.push(
          ctx.tools.includes('read_file')
            ? '修改、删除、移动已有文件前必须先 read_file；新建不存在的文件可直接 Add File。'
            : '修改、删除、移动已有文件前必须先读取；新建不存在的文件可直接 Add File。',
        )
        lines.push('整份补丁先预检，任一失败则不改任何文件；应用时按顺序执行、遇错即停且不回滚，重试前重新读取受影响的文件。')
        return lines.join('\n')
      },
    },
  ],
  async execute(args, ctx) {
    const input = stringArg(args, 'input')
    let operations: PatchOperation[]
    try {
      operations = parsePatch(input)
    } catch (error) {
      if (error instanceof PatchParseError) {
        throw new ToolFailure('PATCH_SYNTAX', error.message, 'PatchParseError')
      }
      throw error
    }
    if (operations.length === 0) return '补丁没有包含任何文件操作。'

    const planner = new PatchPlanner(ctx)
    const plans: PlannedOperation[] = []
    const refusals: PatchRefusal[] = []
    for (const [index, operation] of operations.entries()) {
      try {
        let plan: PlannedOperation
        if (operation.kind === 'add') plan = await planner.planAdd(operation)
        else if (operation.kind === 'delete') plan = await planner.planDelete(operation)
        else plan = await planner.planUpdate(operation)
        plans.push(plan)
      } catch (error) {
        if (error instanceof ToolFailure) {
          refusals.push({ index: index + 1, code: error.code, message: error.message })
        } else {
          throw error
        }
      }
    }
    if (refusals.length > 0) {
      const first = refusals[0]
      const code = first?.code ?? 'PATCH_PREFLIGHT_FAILED'
      const detail = refusals
        .map((refusal) => `- 操作 ${refusal.index}: [${refusal.code}] ${refusal.message}`)
        .join('\n')
      throw new ToolFailure(
        code,
        `apply_patch 预检失败，未修改任何文件：\n${detail}`,
        'PatchPreflightError',
      )
    }
    return await commitPlans(plans, ctx)
  },
}
