/**
 * PorterAI Harness · 本轮工作区改动
 *
 * Git 优先：工作区在 git 仓库内时，turn 开始/结束时用临时 index + 临时 object 目录拍
 * tree 快照，不碰用户真实的 index/objects/refs；不在仓库内时，退化为捕获文件工具修改的
 * 目标文件，并用 git diff --no-index 比较。变更摘要写入 Session 的 log-only 事件。
 */

import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Logger } from './logger.js'
import type { WorkspaceChangedFile, WorkspaceChangesSummary, WorkspaceFileDiff } from './types.js'

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 8 * 1024 * 1024
const DEFAULT_MAX_FILES = 500
const DEFAULT_MAX_PATCH_CHARS = 500_000
const DEFAULT_MAX_FILE_BYTES = 2_000_000

interface RepoInfo {
  root: string
  workspace: string
  indexFile: string
  /** 真实仓库 object 目录，作为 alternates 只读挂载 */
  objectsDir: string
  exclude: string[]
}

interface StoredFile extends WorkspaceChangedFile {
  repoPath: string
  /** 非 git 回退模式在 turn 结束时算好的 diff */
  patch?: string
  patchTruncated?: boolean
}

interface StoredTurn {
  repo: RepoInfo | null
  baseTree?: string
  headTree?: string
  files: StoredFile[]
}

interface Capture {
  absolute: string
  before: Buffer | null
}

export interface WorkspaceTurnStart {
  sessionId: string
  turn: number
  repo: RepoInfo | null
  baseTree?: string
  captures: Map<string, Capture>
}

export interface WorkspaceChangeOptions {
  workspace: string
  stateDir?: string
  logger: Logger
  timeoutMs?: number
  maxFiles?: number
  maxPatchChars?: number
  maxFileBytes?: number
}

interface NumstatEntry {
  repoPath: string
  additions?: number
  deletions?: number
  binary?: boolean
}

function publicFile(file: StoredFile): WorkspaceChangedFile {
  const { repoPath: _repoPath, patch: _patch, patchTruncated: _patchTruncated, ...rest } = file
  return rest
}

function gitEnv(base: NodeJS.ProcessEnv, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  return { ...env, ...extra }
}

function runGit(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  maxBuffer: number,
  allowedExitCodes: readonly number[] = [],
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      [...args],
      { cwd, env, timeout: timeoutMs, maxBuffer, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as { code?: string | number }).code
          if (typeof code === 'number' && allowedExitCodes.includes(code)) {
            resolvePromise(typeof stdout === 'string' ? stdout : String(stdout))
            return
          }
          const detail = typeof stderr === 'string' && stderr.trim() !== '' ? stderr.trim() : error.message
          reject(new Error(detail))
          return
        }
        resolvePromise(typeof stdout === 'string' ? stdout : String(stdout))
      },
    )
  })
}

function parseNumstat(text: string): NumstatEntry[] {
  const entries: NumstatEntry[] = []
  for (const chunk of text.split('\0')) {
    if (chunk === '') continue
    const first = chunk.indexOf('\t')
    const second = first < 0 ? -1 : chunk.indexOf('\t', first + 1)
    if (first < 0 || second < 0) continue
    const rawAdd = chunk.slice(0, first)
    const rawDelete = chunk.slice(first + 1, second)
    const repoPath = chunk.slice(second + 1)
    if (repoPath === '') continue
    const binary = rawAdd === '-' || rawDelete === '-'
    if (binary) {
      entries.push({ repoPath, binary: true })
      continue
    }
    const additions = Number(rawAdd)
    const deletions = Number(rawDelete)
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue
    entries.push({ repoPath, additions, deletions })
  }
  return entries
}

/** git diff --no-index 的 --numstat -z 会先给 add/del，再单独给两个路径；这里只取计数。 */
function parseNumstatCounts(text: string): { additions?: number; deletions?: number; binary?: boolean } | undefined {
  const chunk = text.split('\0')[0]
  if (chunk === undefined || chunk === '') return undefined
  const first = chunk.indexOf('\t')
  const second = first < 0 ? -1 : chunk.indexOf('\t', first + 1)
  if (first < 0 || second < 0) return undefined
  const rawAdd = chunk.slice(0, first)
  const rawDelete = chunk.slice(first + 1, second)
  if (rawAdd === '-' || rawDelete === '-') return { binary: true }
  const additions = Number(rawAdd)
  const deletions = Number(rawDelete)
  if (!Number.isFinite(additions) || !Number.isFinite(deletions)) return undefined
  return { additions, deletions }
}

export class WorkspaceChangeRecorder {
  private readonly workspace: string
  private readonly stateDir?: string
  private readonly logger: Logger
  private readonly timeoutMs: number
  private readonly maxFiles: number
  private readonly maxPatchChars: number
  private readonly maxFileBytes: number
  private repo?: RepoInfo | null
  private gitAvailable?: boolean
  private tempRoot?: string
  private objectsDir?: string
  private readonly records = new Map<string, StoredTurn>()
  private readonly activeTurns = new Map<string, WorkspaceTurnStart>()

  constructor(options: WorkspaceChangeOptions) {
    this.workspace = resolve(options.workspace)
    this.stateDir = options.stateDir === undefined ? undefined : resolve(options.stateDir)
    this.logger = options.logger
    this.timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES)
    this.maxPatchChars = Math.max(1_000, options.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS)
    this.maxFileBytes = Math.max(1_000, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES)
  }

  async beginTurn(sessionId: string, turn: number): Promise<WorkspaceTurnStart | undefined> {
    const repo = await this.resolveRepo()
    if (repo === null && this.gitAvailable !== true) return undefined
    if (repo === null) {
      const start: WorkspaceTurnStart = { sessionId, turn, repo: null, captures: new Map() }
      this.activeTurns.set(this.key(sessionId, turn), start)
      return start
    }
    try {
      const baseTree = await this.snapshot(repo)
      return { sessionId, turn, repo, baseTree, captures: new Map() }
    } catch (error) {
      this.logger.warn('workspace changes: 无法记录本轮改动', { turn, error: String(error) })
      return undefined
    }
  }

  /** 文件工具执行前调用；非 git 工作区用它捕获目标文件在本轮首次修改前的内容。 */
  captureBefore(sessionId: string, turn: number, absolutePath: string): void {
    const start = this.activeTurns.get(this.key(sessionId, turn))
    if (start === undefined || start.repo !== null || start.captures.has(absolutePath)) return
    const before = this.readCaptureFile(absolutePath)
    if (before === undefined) return
    start.captures.set(absolutePath, { absolute: absolutePath, before })
  }

  async finishTurn(start: WorkspaceTurnStart): Promise<WorkspaceChangesSummary | undefined> {
    const key = this.key(start.sessionId, start.turn)
    try {
      if (start.repo === null) return await this.finishCaptureTurn(start)
      const repo = start.repo
      const baseTree = start.baseTree
      if (baseTree === undefined) return undefined
      const headTree = await this.snapshot(repo)
      const raw = await runGit(
        [
          '-C',
          repo.workspace,
          'diff-tree',
          '-r',
          '--no-renames',
          '--numstat',
          '-z',
          baseTree,
          headTree,
          '--',
          '.',
          ...repo.exclude,
        ],
        repo.workspace,
        this.gitEnv(repo),
        this.timeoutMs,
        GIT_MAX_BUFFER,
      )
      const entries = parseNumstat(raw)
      if (entries.length === 0) return undefined
      const files: StoredFile[] = entries
        .map((entry) => ({
          path: this.displayPath(repo, entry.repoPath),
          repoPath: entry.repoPath,
          ...(entry.additions === undefined ? {} : { additions: entry.additions }),
          ...(entry.deletions === undefined ? {} : { deletions: entry.deletions }),
          ...(entry.binary === true ? { binary: true } : {}),
        }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      const selected = files.slice(0, this.maxFiles)
      this.records.set(this.key(start.sessionId, start.turn), {
        repo,
        baseTree,
        headTree,
        files: selected,
      })
      return {
        turn: start.turn,
        files: selected.map(publicFile),
        total: files.length,
        ...(files.length > selected.length ? { truncated: true } : {}),
      }
    } catch (error) {
      this.logger.warn('workspace changes: 无法汇总本轮改动', { turn: start.turn, error: String(error) })
      return undefined
    } finally {
      this.activeTurns.delete(key)
    }
  }

  private async finishCaptureTurn(start: WorkspaceTurnStart): Promise<WorkspaceChangesSummary | undefined> {
    const files: StoredFile[] = []
    for (const capture of start.captures.values()) {
      const after = this.readCaptureFile(capture.absolute)
      if (after === undefined) continue
      if (capture.before === null && after === null) continue
      if (capture.before !== null && after !== null && capture.before.equals(after)) continue
      const display = this.displayAbsolute(capture.absolute)
      try {
        const computed = await this.captureDiff(display, capture.before, after)
        files.push({
          path: display,
          repoPath: capture.absolute,
          ...(computed.additions === undefined ? {} : { additions: computed.additions }),
          ...(computed.deletions === undefined ? {} : { deletions: computed.deletions }),
          ...(computed.binary === true ? { binary: true } : {}),
          ...(computed.patch === undefined ? {} : { patch: computed.patch }),
          ...(computed.truncated === true ? { patchTruncated: true } : {}),
        })
      } catch (error) {
        this.logger.debug('workspace changes: 对比捕获文件失败', { path: display, error: String(error) })
      }
    }
    if (files.length === 0) return undefined
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const selected = files.slice(0, this.maxFiles)
    this.records.set(this.key(start.sessionId, start.turn), { repo: null, files: selected })
    return {
      turn: start.turn,
      files: selected.map(publicFile),
      total: files.length,
      ...(files.length > selected.length ? { truncated: true } : {}),
    }
  }

  private async captureDiff(
    display: string,
    before: Buffer | null,
    after: Buffer | null,
  ): Promise<{ additions?: number; deletions?: number; binary?: boolean; patch?: string; truncated?: boolean }> {
    const root = this.ensureTempRoot()
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const beforeFile = join(root, `before-${tag}`)
    const afterFile = join(root, `after-${tag}`)
    writeFileSync(beforeFile, before ?? Buffer.alloc(0))
    writeFileSync(afterFile, after ?? Buffer.alloc(0))
    try {
      const env = gitEnv(process.env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' })
      const numstat = await runGit(
        ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-renames', '--numstat', '-z', '--', beforeFile, afterFile],
        this.workspace,
        env,
        this.timeoutMs,
        GIT_MAX_BUFFER,
        [1],
      )
      const raw = await runGit(
        ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-renames', '--no-ext-diff', '--no-color', '--', beforeFile, afterFile],
        this.workspace,
        env,
        this.timeoutMs,
        GIT_MAX_BUFFER,
        [1],
      )
      const counts = parseNumstatCounts(numstat)
      if (counts?.binary === true) return { binary: true, patch: '' }
      const hunkStart = raw.indexOf('\n@@')
      const body = hunkStart < 0 ? '' : raw.slice(hunkStart)
      const patch = `--- a/${display}\n+++ b/${display}${body}`
      const truncated = patch.length > this.maxPatchChars
      return {
        ...(counts?.additions === undefined ? {} : { additions: counts.additions }),
        ...(counts?.deletions === undefined ? {} : { deletions: counts.deletions }),
        patch: truncated ? `${patch.slice(0, this.maxPatchChars)}\n…（对比已截断）` : patch,
        ...(truncated ? { truncated: true } : {}),
      }
    } finally {
      try {
        rmSync(beforeFile, { force: true })
        rmSync(afterFile, { force: true })
      } catch {
        // 临时文件清理失败可忽略
      }
    }
  }

  private readCaptureFile(absolutePath: string): Buffer | null | undefined {
    try {
      const stat = statSync(absolutePath)
      if (!stat.isFile() || stat.size > this.maxFileBytes) return undefined
      return readFileSync(absolutePath)
    } catch (error) {
      const code = (error as { code?: string }).code
      return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined
    }
  }

  async diff(sessionId: string, turn: number, index: number): Promise<WorkspaceFileDiff | undefined> {
    const record = this.records.get(this.key(sessionId, turn))
    const file = record?.files[index]
    if (record === undefined || file === undefined) return undefined
    if (record.repo === null) {
      return {
        path: file.path,
        diff: file.patch ?? '',
        ...(file.binary === true ? { binary: true } : {}),
        ...(file.patchTruncated === true ? { truncated: true } : {}),
      }
    }
    if (record.baseTree === undefined || record.headTree === undefined) return undefined
    try {
      const patch = await runGit(
        [
          '-C',
          record.repo.workspace,
          'diff-tree',
          '-p',
          '--no-renames',
          '--no-ext-diff',
          '--no-color',
          record.baseTree,
          record.headTree,
          '--',
          file.repoPath,
        ],
        record.repo.workspace,
        this.gitEnv(record.repo),
        this.timeoutMs,
        GIT_MAX_BUFFER,
      )
      const truncated = patch.length > this.maxPatchChars
      return {
        path: file.path,
        diff: truncated ? `${patch.slice(0, this.maxPatchChars)}\n…（对比已截断）` : patch,
        ...(file.binary === true ? { binary: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      }
    } catch (error) {
      this.logger.debug('workspace changes: 读取文件对比失败', { path: file.path, error: String(error) })
      return file.binary === true
        ? { path: file.path, diff: '', binary: true }
        : { path: file.path, diff: '', truncated: true }
    }
  }

  close(): void {
    this.records.clear()
    this.activeTurns.clear()
    if (this.tempRoot !== undefined) {
      try {
        rmSync(this.tempRoot, { recursive: true, force: true })
      } catch {
        // 临时目录清理失败不影响退出
      }
    }
    this.tempRoot = undefined
    this.objectsDir = undefined
  }

  private async resolveRepo(): Promise<RepoInfo | null> {
    if (this.repo !== undefined) return this.repo
    try {
      const rootOut = await runGit(
        ['-C', this.workspace, 'rev-parse', '--show-toplevel'],
        this.workspace,
        process.env,
        this.timeoutMs,
        GIT_MAX_BUFFER,
      )
      const root = resolve(rootOut.trim())
      const indexOut = await runGit(
        ['-C', this.workspace, 'rev-parse', '--git-path', 'index'],
        this.workspace,
        process.env,
        this.timeoutMs,
        GIT_MAX_BUFFER,
      )
      const objectsOut = await runGit(
        ['-C', this.workspace, 'rev-parse', '--git-path', 'objects'],
        this.workspace,
        process.env,
        this.timeoutMs,
        GIT_MAX_BUFFER,
      )
      const indexFile = isAbsolute(indexOut.trim()) ? indexOut.trim() : resolve(this.workspace, indexOut.trim())
      const objectsDir = isAbsolute(objectsOut.trim()) ? objectsOut.trim() : resolve(this.workspace, objectsOut.trim())
      const tempRoot = this.ensureTempRoot()
      this.objectsDir = join(tempRoot, 'objects')
      mkdirSync(this.objectsDir, { recursive: true })
      const exclude: string[] = []
      if (this.stateDir !== undefined) {
        const rel = relative(this.workspace, this.stateDir)
        if (rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) {
          exclude.push(`:(exclude,literal)${rel.split(sep).join('/')}`)
        }
      }
      this.repo = { root, workspace: this.workspace, indexFile, objectsDir, exclude }
      this.gitAvailable = true
      return this.repo
    } catch (error) {
      try {
        await runGit(['--version'], this.workspace, process.env, this.timeoutMs, GIT_MAX_BUFFER)
        this.gitAvailable = true
        this.ensureTempRoot()
        this.repo = null
        return null
      } catch (gitError) {
        this.logger.debug('workspace changes: git 不可用，关闭改动记录', {
          error: String(error),
          gitError: String(gitError),
        })
        this.gitAvailable = false
        this.repo = null
        return null
      }
    }
  }

  private async snapshot(repo: RepoInfo): Promise<string> {
    const indexFile = join(this.tempRoot ?? tmpdir(), `index-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    if (existsSync(repo.indexFile)) copyFileSync(repo.indexFile, indexFile)
    try {
      await runGit(
        ['-C', repo.workspace, 'add', '-A', '--ignore-errors', '--', '.', ...repo.exclude],
        repo.workspace,
        this.gitEnv(repo, indexFile),
        this.timeoutMs,
        GIT_MAX_BUFFER,
      )
      const tree = await runGit(
        ['-C', repo.workspace, 'write-tree'],
        repo.workspace,
        this.gitEnv(repo, indexFile),
        this.timeoutMs,
        GIT_MAX_BUFFER,
      )
      return tree.trim()
    } finally {
      try {
        rmSync(indexFile, { force: true })
      } catch {
        // 临时 index 删除失败可忽略
      }
    }
  }

  private gitEnv(repo: RepoInfo, indexFile?: string): NodeJS.ProcessEnv {
    const env = gitEnv(process.env, {
      GIT_OBJECT_DIRECTORY: this.objectsDir ?? '',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.objectsDir,
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }),
    })
    return env
  }

  private displayPath(repo: RepoInfo, repoPath: string): string {
    const absolute = resolve(repo.root, repoPath)
    const rel = relative(repo.workspace, absolute)
    if (rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) return rel.split(sep).join('/')
    return absolute
  }

  private displayAbsolute(absolute: string): string {
    const rel = relative(this.workspace, absolute)
    if (rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) return rel.split(sep).join('/')
    return absolute
  }

  private ensureTempRoot(): string {
    if (this.tempRoot === undefined) {
      this.tempRoot = mkdtempSync(join(tmpdir(), 'porterai-workspace-changes-'))
    }
    return this.tempRoot
  }

  private key(sessionId: string, turn: number): string {
    return `${sessionId}:${turn}`
  }
}
