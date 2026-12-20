/**
 * PorterAI Harness · 路径与遍历工具
 *
 * 零依赖的 glob：支持 `**`、`*`、`?`、`{a,b}`、`[abc]`。够 coding agent 用，
 * 也避免了引入一个几百 KB 的 glob 库。遍历时默认跳过 `.git` / `node_modules` / `.porterai`。
 */

import { readdir, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

export function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** 把 glob 翻译成正则。`**` 跨目录，`*` 不跨。 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = toPosix(pattern)
  let out = '^'
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        // `**/` 匹配零层或多层目录；`**` 匹配任意字符
        if (normalized[index + 2] === '/') {
          out += '(?:.*/)?'
          index += 2
        } else {
          out += '.*'
          index += 1
        }
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      out += '[^/]'
      continue
    }
    if (char === '{') {
      const close = normalized.indexOf('}', index)
      if (close !== -1) {
        const body = normalized.slice(index + 1, close)
        out += `(?:${body.split(',').map(escapeRegExp).join('|')})`
        index = close
        continue
      }
    }
    if (char === '[') {
      const close = normalized.indexOf(']', index)
      if (close !== -1) {
        out += normalized.slice(index, close + 1)
        index = close
        continue
      }
    }
    out += escapeRegExp(char ?? '')
  }
  out += '$'
  return new RegExp(out, process.platform === 'win32' ? 'i' : '')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export const DEFAULT_IGNORED_NAMES = new Set(['.git', 'node_modules', '.porterai', '.DS_Store'])

export interface WalkOptions {
  /** 额外忽略的 glob（相对 root，POSIX 分隔） */
  ignore?: readonly string[]
  /** 最多返回多少个文件（防止误扫整个磁盘） */
  maxFiles?: number
  /** 单个文件大小上限（字节），超出跳过 */
  maxFileBytes?: number
  signal?: AbortSignal
}

export interface WalkedFile {
  abs: string
  rel: string
  size: number
}

export async function walkFiles(root: string, options: WalkOptions = {}): Promise<WalkedFile[]> {
  const ignorePatterns = (options.ignore ?? []).map(globToRegExp)
  const maxFiles = options.maxFiles ?? 20_000
  const maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024
  const files: WalkedFile[] = []
  const base = resolve(root)
  const aborted = (): boolean => options.signal?.aborted === true

  const ignored = (rel: string, name: string, isDir: boolean): boolean => {
    if (DEFAULT_IGNORED_NAMES.has(name)) return true
    const candidates = [rel, `${rel}/`, name, isDir ? `${name}/` : name]
    return ignorePatterns.some((pattern) => candidates.some((candidate) => pattern.test(candidate)))
  }

  async function visit(dir: string): Promise<void> {
    if (aborted() || files.length >= maxFiles) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (aborted() || files.length >= maxFiles) return
      const abs = join(dir, entry.name)
      const rel = toPosix(relative(base, abs))
      if (ignored(rel, entry.name, entry.isDirectory())) continue
      if (entry.isSymbolicLink()) continue // 避免符号链接成环 / 逃出工作区
      if (entry.isDirectory()) {
        await visit(abs)
        continue
      }
      if (!entry.isFile()) continue
      let info
      try {
        info = await stat(abs)
      } catch {
        continue
      }
      if (info.size > maxFileBytes) continue
      files.push({ abs, rel, size: info.size })
    }
  }

  await visit(base)
  return files
}

/** 判断相对路径是否命中 ignore 列表（供 list_dir 用）。 */
export function isIgnoredPath(rel: string, ignore: readonly string[] = []): boolean {
  const posix = toPosix(rel)
  return ignore.some((pattern) => {
    const regex = globToRegExp(pattern)
    return regex.test(posix) || regex.test(`${posix}/`)
  })
}
