/**
 * PorterAI Harness · 会话持久化
 *
 * 三条约定，也是最容易做错的三条：
 *   1. **文件名带格式版本**：`session.v1.jsonl`。升级格式就写新文件，绝不原地改写旧代；
 *   2. **首行是 header，第一次追加才产生业务事件**；
 *   3. **崩溃只影响尾部**：不完整的最后一行丢弃，已提交的记录绝不重写。
 *
 * 额外做了两件生产环境需要的小事：
 *   - **会话锁**：同一会话同时只允许一个写者（CLI 与 Web 同时跑会互相覆盖）；
 *   - **fsync 开关**：默认每条事件落盘后 fsync；追求吞吐可关掉（`PORTERAI_FSYNC=0`）。
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { HarnessError } from './errors.js'
import type { SessionEvent } from './events.js'
import { SessionLog } from './session.js'

export const SESSION_FORMAT = 1
export const SESSION_APP = 'porterai-harness'

export interface SessionHeader {
  type: 'header'
  format: number
  sessionId: string
  createdAt: number
  cwd: string
  app: string
  version: string
  /** 子代理会话：指向父会话 id（UI 默认不把它们列为主会话） */
  parentSessionId?: string
}

export interface LoadedSession {
  header: SessionHeader
  events: SessionEvent[]
  /** 尾部是否有一行残缺记录被丢弃（崩溃的典型痕迹） */
  tornTail: boolean
}

export interface SessionSummary {
  id: string
  title: string
  cwd: string
  createdAt: number
  updatedAt: number
  turns: number
  events: number
  messages: number
  lastStatus: 'idle' | 'running' | 'ended'
  tornTail: boolean
  parentSessionId?: string
}

interface LockRecord {
  pid: number
  host: string
  startedAt: number
}

export function sessionDir(root: string, id: string): string {
  return join(root, id)
}

/** 文件名即格式版本：`session.v1.jsonl`、将来 `session.v2.jsonl`。 */
export function sessionPath(root: string, id: string): string {
  return join(sessionDir(root, id), `session.v${SESSION_FORMAT}.jsonl`)
}

/** 会话 id：可读、按时间排序、目录名安全（没有路径分隔符）。 */
export function createSessionId(now: number = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  const salt = Math.random().toString(36).slice(2, 6)
  return `s-${stamp}-${salt}`
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM 表示进程存在但无权限发信号；ESRCH 才是真的没了。
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 会话锁。用 `wx` 原子创建；发现旧锁时检查 pid 是否还活着，死了就接管。
 * 这是"宁可拒绝，也不要让两份日志写进同一个文件"的实现。
 */
class SessionLock {
  private readonly path: string
  private released = false

  private constructor(path: string) {
    this.path = path
  }

  static acquire(dir: string): SessionLock {
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'session.lock')
    const record: LockRecord = { pid: process.pid, host: hostname(), startedAt: Date.now() }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(path, 'wx')
        writeSync(fd, JSON.stringify(record))
        closeSync(fd)
        return new SessionLock(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new HarnessError('SESSION_LOCKED', `无法创建会话锁：${path}`, { cause: error })
        }
        const existing = readLock(path)
        if (existing !== undefined && existing.host === record.host && processAlive(existing.pid)) {
          throw new HarnessError(
            'SESSION_LOCKED',
            `会话正被进程 ${existing.pid} 使用（${path}）。请关闭该进程后重试。`,
            { details: { path, pid: existing.pid } },
          )
        }
        // 旧锁：进程已死或来自另一台机器（共享目录场景），接管。
        try {
          unlinkSync(path)
        } catch {
          // 并发接管时可能已被别人删掉，重试一次即可。
        }
      }
    }
    throw new HarnessError('SESSION_LOCKED', `无法获得会话锁：${path}`)
  }

  release(): void {
    if (this.released) return
    this.released = true
    try {
      unlinkSync(this.path)
    } catch {
      // 锁文件可能已被清理，不影响正确性。
    }
  }
}

function readLock(path: string): LockRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockRecord>
    if (typeof parsed.pid !== 'number' || typeof parsed.host !== 'string') return undefined
    return { pid: parsed.pid, host: parsed.host, startedAt: parsed.startedAt ?? 0 }
  } catch {
    return undefined
  }
}

export interface SessionFileOptions {
  fsync?: boolean
  version?: string
  parentSessionId?: string
}

export class SessionFile {
  readonly path: string
  readonly dir: string
  readonly header: SessionHeader
  private readonly fd: number
  private readonly fsyncEnabled: boolean
  private readonly lock: SessionLock
  private closed = false

  private constructor(path: string, dir: string, header: SessionHeader, fd: number, lock: SessionLock, fsyncEnabled: boolean) {
    this.path = path
    this.dir = dir
    this.header = header
    this.fd = fd
    this.lock = lock
    this.fsyncEnabled = fsyncEnabled
  }

  static create(
    root: string,
    id: string,
    cwd: string,
    options: SessionFileOptions = {},
    now: number = Date.now(),
  ): SessionFile {
    const dir = sessionDir(root, id)
    mkdirSync(dir, { recursive: true })
    const lock = SessionLock.acquire(dir)
    const path = sessionPath(root, id)
    const header: SessionHeader = {
      type: 'header',
      format: SESSION_FORMAT,
      sessionId: id,
      createdAt: now,
      cwd,
      app: SESSION_APP,
      version: options.version ?? '0.0.0',
      ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
    }
    try {
      // wx：同名会话已存在时直接失败，而不是把两份日志混在一个文件里。
      const fd = openSync(path, 'wx')
      writeSync(fd, `${JSON.stringify(header)}\n`)
      if (options.fsync !== false) fsyncSync(fd)
      return new SessionFile(path, dir, header, fd, lock, options.fsync !== false)
    } catch (error) {
      lock.release()
      throw new HarnessError('SESSION_LOCKED', `无法创建会话文件（可能已存在）：${path}`, { cause: error })
    }
  }

  static open(root: string, id: string, options: SessionFileOptions = {}): { file: SessionFile; loaded: LoadedSession } {
    const dir = sessionDir(root, id)
    const path = sessionPath(root, id)
    if (!existsSync(path)) {
      throw new HarnessError('SESSION_NOT_FOUND', `找不到会话 ${id}（${path}）`)
    }
    // 先拿锁再读：否则"读完之后、拿锁之前"可能有另一个进程追加，导致内存日志缺行、
    // 后续 append 用重复 seq 覆盖账本。
    const lock = SessionLock.acquire(dir)
    let loaded: LoadedSession
    try {
      loaded = readSessionFile(path)
      if (loaded.header.format !== SESSION_FORMAT) {
        throw new HarnessError(
          'SESSION_FORMAT_UNSUPPORTED',
          `会话 ${id} 使用格式 v${loaded.header.format}，当前版本只支持 v${SESSION_FORMAT}。请升级 PorterAI。`,
        )
      }
    } catch (error) {
      lock.release()
      throw error
    }
    const fd = openSync(path, 'a')
    return { file: new SessionFile(path, dir, loaded.header, fd, lock, options.fsync !== false), loaded }
  }

  append(event: SessionEvent): void {
    if (this.closed) throw new HarnessError('SESSION_CORRUPT', `会话 ${this.header.sessionId} 已关闭，不能再写入`)
    writeSync(this.fd, `${JSON.stringify(event)}\n`)
    if (this.fsyncEnabled) fsyncSync(this.fd)
  }

  size(): number {
    try {
      return fstatSync(this.fd).size
    } catch {
      return 0
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      closeSync(this.fd)
    } finally {
      this.lock.release()
    }
  }
}

/** 读取会话文件；只容忍"最后一行"残缺（写到一半）。 */
export function readSessionFile(path: string): LoadedSession {
  if (!existsSync(path)) throw new HarnessError('SESSION_NOT_FOUND', `会话文件不存在: ${path}`)
  const text = readFileSync(path, 'utf8')
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  const first = lines.shift()
  if (first === undefined) throw new HarnessError('SESSION_CORRUPT', `会话文件是空的: ${path}`)
  const header = parseJson<SessionHeader>(first, path, 1)
  if (header.type !== 'header' || typeof header.sessionId !== 'string') {
    throw new HarnessError('SESSION_CORRUPT', `首行不是合法 header（格式版本不匹配？）: ${path}`)
  }

  const events: SessionEvent[] = []
  let tornTail = false
  lines.forEach((line, index) => {
    try {
      events.push(parseJson<SessionEvent>(line, path, index + 2))
    } catch (error) {
      const isLast = index === lines.length - 1
      // 中间行坏掉 = 文件损坏，必须报错；只有最后一行允许是"写到一半"。
      if (!isLast) {
        throw new HarnessError('SESSION_CORRUPT', `会话文件第 ${index + 2} 行损坏：${path}`, {
          cause: error,
        })
      }
      tornTail = true
    }
  })
  return { header, events, tornTail }
}

function parseJson<T>(line: string, path: string, lineNumber: number): T {
  try {
    return JSON.parse(line) as T
  } catch {
    throw new Error(`${path}:${lineNumber} 不是合法 JSON（文件可能损坏或写到一半）`)
  }
}

/**
 * 会话仓库：目录 + 索引。写操作由 `SessionFile` 负责锁，读操作不加锁。
 */
export class SessionStore {
  readonly root: string
  private readonly fsyncEnabled: boolean
  private readonly version: string

  constructor(root: string, options: SessionFileOptions = {}) {
    this.root = resolve(root)
    this.fsyncEnabled = options.fsync !== false
    this.version = options.version ?? '0.0.0'
    mkdirSync(this.root, { recursive: true })
  }

  pathOf(id: string): string {
    return sessionPath(this.root, id)
  }

  exists(id: string): boolean {
    return existsSync(this.pathOf(id))
  }

  create(
    cwd: string,
    id: string = createSessionId(),
    options: { parentSessionId?: string } = {},
  ): { file: SessionFile; session: SessionLog } {
    const file = SessionFile.create(this.root, id, cwd, {
      fsync: this.fsyncEnabled,
      version: this.version,
      ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
    })
    const session = SessionLog.create(id)
    session.attachSink((event) => file.append(event))
    return { file, session }
  }

  open(id: string): { file: SessionFile; session: SessionLog; loaded: LoadedSession } {
    const { file, loaded } = SessionFile.open(this.root, id, {
      fsync: this.fsyncEnabled,
      version: this.version,
    })
    const session = new SessionLog(id, loaded.events)
    session.attachSink((event) => file.append(event))
    return { file, session, loaded }
  }

  /** 只读加载（replay/inspect/project 用），不拿锁、不写盘。 */
  read(id: string): { session: SessionLog; loaded: LoadedSession } {
    const path = this.pathOf(id)
    if (!existsSync(path)) throw new HarnessError('SESSION_NOT_FOUND', `找不到会话 ${id}（${path}）`)
    const loaded = readSessionFile(path)
    return { session: new SessionLog(id, loaded.events), loaded }
  }

  /** 列出会话（按创建时间倒序）。坏掉的目录不会让整个列表失败。 */
  list(): SessionSummary[] {
    if (!existsSync(this.root)) return []
    const summaries: SessionSummary[] = []
    for (const entry of readdirSync(this.root)) {
      const path = join(this.root, entry, `session.v${SESSION_FORMAT}.jsonl`)
      if (!existsSync(path) || !statSync(path).isFile()) continue
      try {
        const loaded = readSessionFile(path)
        const session = new SessionLog(loaded.header.sessionId, loaded.events)
        const stats = session.stats()
        let lastStatus: SessionSummary['lastStatus'] = 'idle'
        if (stats.turns > 0) lastStatus = session.openTail() === null ? 'ended' : 'running'
        const last = loaded.events.at(-1)
        summaries.push({
          id: loaded.header.sessionId,
          title: session.title(),
          cwd: loaded.header.cwd,
          createdAt: loaded.header.createdAt,
          updatedAt: last?.time ?? loaded.header.createdAt,
          turns: stats.turns,
          events: stats.events,
          messages: stats.messages,
          lastStatus,
          tornTail: loaded.tornTail,
          ...(loaded.header.parentSessionId === undefined
            ? {}
            : { parentSessionId: loaded.header.parentSessionId }),
        })
      } catch {
        // 损坏的会话目录：跳过，但 doctor 能单独报出来。
      }
    }
    return summaries.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** 完整性检查（doctor 用）：返回每个会话的问题列表。 */
  audit(): Array<{ id: string; ok: boolean; problems: string[] }> {
    const results: Array<{ id: string; ok: boolean; problems: string[] }> = []
    if (!existsSync(this.root)) return results
    for (const entry of readdirSync(this.root)) {
      const path = join(this.root, entry, `session.v${SESSION_FORMAT}.jsonl`)
      if (!existsSync(path)) continue
      const problems: string[] = []
      try {
        const loaded = readSessionFile(path)
        if (loaded.tornTail) problems.push('尾部有未写完的记录（引擎会忽略该行）')
        const session = new SessionLog(loaded.header.sessionId, loaded.events)
        if (session.openTail() !== null) problems.push('存在未闭合的 turn（可用 resume 自动修复）')
        results.push({ id: loaded.header.sessionId, ok: problems.length === 0, problems })
      } catch (error) {
        results.push({
          id: entry,
          ok: false,
          problems: [error instanceof Error ? error.message : String(error)],
        })
      }
    }
    return results
  }
}
