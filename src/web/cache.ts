import type { WebSearchResult } from './types.js'

interface CacheEntry {
  expiresAt: number
  result: WebSearchResult
}

/** 进程内短 TTL 搜索缓存；只缓存成功结果，不落盘。 */
export function createSearchCache(ttlMs: number, maxEntries = 200) {
  const entries = new Map<string, CacheEntry>()
  return {
    get(key: string): WebSearchResult | undefined {
      if (ttlMs <= 0) return undefined
      const entry = entries.get(key)
      if (entry === undefined) return undefined
      if (entry.expiresAt <= Date.now()) {
        entries.delete(key)
        return undefined
      }
      return { ...entry.result, cached: true }
    },
    set(key: string, result: WebSearchResult): void {
      if (ttlMs <= 0) return
      entries.delete(key)
      entries.set(key, { expiresAt: Date.now() + ttlMs, result })
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
    },
  }
}
