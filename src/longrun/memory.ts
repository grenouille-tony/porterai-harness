/**
 * PorterAI Harness · 跨会话记忆（检索证据，而不是"让模型记住"）
 *
 * 设计取舍：
 *   - 不引入向量库/嵌入模型（依赖与成本都不适合"开箱即用"）。用**倒排索引 + 中英文分词**
 *     （英文按词、中文按二元组）做关键词检索，结果带 sessionId/seq/原文片段；
 *   - 索引持久化在 `.porterai/memory/index.json`，启动不扫描历史（懒构建）；
 *   - 每轮结束后增量索引当前会话，避免"刚说过就搜不到"。
 *
 * 纪律：返回的是**证据**（带出处的片段），模型引用时要标 sessionId——不要让模型把
 * 检索结果当成"自己记得"。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Logger } from '../core/logger.js'
import type { SessionStore } from '../core/persistence.js'
import type { SessionLog } from '../core/session.js'
import type { MemoryHit, MemorySearch } from '../tools/types.js'

interface MemoryDoc {
  sessionId: string
  seq: number
  role: string
  text: string
  at: number
}

interface MemoryFile {
  version: 1
  builtAt: number
  docs: MemoryDoc[]
  /** term → 文档下标 */
  postings: Record<string, number[]>
}

const MAX_DOCS = 20_000
const MAX_TEXT = 1_500

export class MemoryIndex implements MemorySearch {
  private readonly path: string
  private readonly store: SessionStore
  private readonly logger: Logger
  private docs: MemoryDoc[] = []
  private postings = new Map<string, Set<number>>()
  private builtAt = 0
  private built = false

  constructor(stateDir: string, store: SessionStore, logger: Logger) {
    this.path = join(stateDir, 'memory', 'index.json')
    this.store = store
    this.logger = logger.child('memory')
    this.load()
  }

  private load(): void {
    if (!existsSync(this.path)) return
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as MemoryFile
      if (parsed.version !== 1 || !Array.isArray(parsed.docs)) return
      this.docs = parsed.docs
      this.builtAt = parsed.builtAt
      for (const [term, indexes] of Object.entries(parsed.postings ?? {})) {
        this.postings.set(term, new Set(indexes))
      }
      this.built = true
      this.logger.info('memory index loaded', { docs: this.docs.length })
    } catch (error) {
      this.logger.warn('memory index 无法读取，将重建', { error: String(error) })
    }
  }

  /** 首次检索时构建（启动不扫历史）。 */
  ensureBuilt(): void {
    if (this.built) return
    this.reindex()
  }

  /** 全量重建：扫描所有会话的 surface 消息（只收 user/assistant）。 */
  reindex(): { docs: number; sessions: number } {
    this.docs = []
    let sessions = 0
    for (const summary of this.store.list()) {
      if (this.docs.length >= MAX_DOCS) break
      try {
        const { session } = this.store.read(summary.id)
        this.collect(session)
        sessions += 1
      } catch {
        // 损坏的会话跳过；doctor 会单独报。
      }
    }
    this.rebuildPostings()
    this.builtAt = Date.now()
    this.built = true
    this.save()
    this.logger.info('memory reindexed', { docs: this.docs.length, sessions })
    return { docs: this.docs.length, sessions }
  }

  /** 增量索引一个会话（每轮结束后调用）。 */
  indexSession(session: SessionLog): void {
    this.docs = this.docs.filter((doc) => doc.sessionId !== session.id)
    this.collect(session)
    this.rebuildPostings()
    this.builtAt = Date.now()
    this.built = true
    this.save()
  }

  private collect(session: SessionLog): void {
    for (const seq of session.surfaceNodes()) {
      if (this.docs.length >= MAX_DOCS) return
      const event = session.eventAt(seq)
      if (event === undefined) continue
      let role: string
      let text: string
      if (event.type === 'user/message') {
        if (event.data.source !== 'user') continue
        role = 'user'
        text = event.data.text
      } else if (event.type === 'assistant/message') {
        if (event.data.text.trim() === '') continue
        role = 'assistant'
        text = event.data.text
      } else {
        continue
      }
      this.docs.push({
        sessionId: session.id,
        seq,
        role,
        text: text.slice(0, MAX_TEXT),
        at: event.time,
      })
    }
  }

  private rebuildPostings(): void {
    this.postings = new Map()
    this.docs.forEach((doc, index) => {
      for (const term of tokenize(doc.text)) {
        let bucket = this.postings.get(term)
        if (bucket === undefined) {
          bucket = new Set()
          this.postings.set(term, bucket)
        }
        bucket.add(index)
      }
    })
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const data: MemoryFile = {
      version: 1,
      builtAt: this.builtAt,
      docs: this.docs,
      postings: Object.fromEntries([...this.postings.entries()].map(([term, set]) => [term, [...set]])),
    }
    const temp = `${this.path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(data), 'utf8')
    renameSync(temp, this.path)
  }

  search(query: string, limit = 5): MemoryHit[] {
    this.ensureBuilt()
    const terms = tokenize(query)
    if (terms.length === 0) return []
    const scores = new Map<number, number>()
    for (const term of terms) {
      const bucket = this.postings.get(term)
      if (bucket === undefined) continue
      for (const index of bucket) scores.set(index, (scores.get(index) ?? 0) + 1)
    }
    const ranked = [...scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, Math.max(1, limit))
    return ranked.map(([index, score]) => {
      const doc = this.docs[index]
      if (doc === undefined) return { sessionId: '', role: '', snippet: '', score }
      return {
        sessionId: doc.sessionId,
        role: doc.role,
        snippet: snippetAround(doc.text, terms),
        score,
      }
    })
  }

  stats(): { docs: number; terms: number; builtAt: number } {
    return { docs: this.docs.length, terms: this.postings.size, builtAt: this.builtAt }
  }
}

/** 英文按词，中文按二元组；都小写。 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase()
  const terms = new Set<string>()
  for (const word of lower.match(/[a-z0-9_]{2,}/g) ?? []) terms.add(word)
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let index = 0; index < run.length - 1; index += 1) {
      terms.add(run.slice(index, index + 2))
    }
  }
  return [...terms]
}

function snippetAround(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase()
  let index = -1
  for (const term of terms) {
    const found = lower.indexOf(term)
    if (found >= 0 && (index === -1 || found < index)) index = found
  }
  if (index === -1) return text.slice(0, 140)
  const start = Math.max(0, index - 60)
  const snippet = text.slice(start, start + 160).replace(/\s+/g, ' ')
  return `${start > 0 ? '…' : ''}${snippet}${start + 160 < text.length ? '…' : ''}`
}
