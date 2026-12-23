/**
 * HTTP fetch service used by the web_fetch tool. Keeps all SSRF and redirect
 * checks in one place independent of the tool formatting layer.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const MAX_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 4

export class WebFetchError extends Error {
  readonly code: string
  readonly infoName: string

  constructor(code: string, message: string, infoName = 'WebError') {
    super(message)
    this.name = 'WebFetchError'
    this.code = code
    this.infoName = infoName
  }
}

export interface WebFetchRequest {
  url: string
  maxChars: number
}

export interface WebFetchResult {
  url: string
  status: number
  statusText: string
  contentType: string
  title?: string
  text: string
  truncated: boolean
  totalBytes: number
}

export interface WebFetchProvider {
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}

export function createHttpFetchProvider(): WebFetchProvider {
  return {
    async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
      let current: URL
      try {
        current = new URL(request.url)
      } catch {
        throw new WebFetchError('INVALID_ARGS', `web_fetch: 不是合法 URL：${request.url}`, 'InvalidArgsError')
      }

      const controller = new AbortController()
      const onAbort = (): void => controller.abort()
      if (signal?.aborted === true) controller.abort()
      signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
      try {
        let response: Response | undefined
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
          if (current.protocol !== 'http:' && current.protocol !== 'https:') {
            throw new WebFetchError('WEB_BLOCKED', `只允许 http/https，拒绝：${current.protocol}`, 'WebBlockedError')
          }
          await assertPublicHost(current.hostname)
          response = await fetch(current, {
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'user-agent': 'PorterAI-Harness/0.1 (+https://github.com/grenouille-tony/porterai-harness)',
              accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
            },
          })
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location')
            if (location === null) break
            current = new URL(location, current)
            continue
          }
          break
        }
        if (response === undefined) throw new WebFetchError('WEB_ERROR', 'web_fetch: 没有拿到响应')

        const contentType = response.headers.get('content-type') ?? ''
        const chunks: Buffer[] = []
        let total = 0
        if (response.body !== null) {
          const reader = response.body.getReader()
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              total += value.byteLength
              if (total > MAX_BYTES) {
                chunks.push(Buffer.from(value.slice(0, Math.max(0, value.byteLength - (total - MAX_BYTES)))))
                break
              }
              chunks.push(Buffer.from(value))
            }
          } finally {
            reader.releaseLock()
          }
        }
        const raw = Buffer.concat(chunks).toString('utf8')
        const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1]?.trim()
        let body = contentType.includes('text/html') || raw.trimStart().startsWith('<') ? htmlToText(raw) : raw
        let truncated = false
        if (body.length > request.maxChars) {
          body = body.slice(0, request.maxChars)
          truncated = true
        }
        return {
          url: current.toString(),
          status: response.status,
          statusText: response.statusText,
          contentType,
          ...(title === undefined || title === '' ? {} : { title: decodeEntities(title) }),
          text: body,
          truncated,
          totalBytes: total,
        }
      } catch (error) {
        if (error instanceof WebFetchError) throw error
        if (controller.signal.aborted) {
          throw new WebFetchError(
            'TOOL_ABORTED',
            `web_fetch: 请求超时或已取消（${current.toString()}）`,
            'AbortError',
          )
        }
        throw new WebFetchError(
          'WEB_ERROR',
          `web_fetch 失败（${current.toString()}）：${error instanceof Error ? error.message : String(error)}`,
        )
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    },
  }
}

async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new WebFetchError('WEB_BLOCKED', '拒绝访问本机地址（localhost）', 'WebBlockedError')
  }
  if (isIP(host) !== 0) {
    if (isPrivateAddress(host)) {
      throw new WebFetchError('WEB_BLOCKED', `拒绝访问私有/回环地址：${host}`, 'WebBlockedError')
    }
    return
  }
  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    throw new WebFetchError('WEB_ERROR', `DNS 解析失败：${host}`)
  }
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new WebFetchError(
        'WEB_BLOCKED',
        `主机 ${host} 解析到私有/回环地址 ${entry.address}，已拒绝（SSRF 防护）。`,
        'WebBlockedError',
      )
    }
  }
}

export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase()
  if (ip === '::1' || ip === '::' || ip === '0.0.0.0') return true
  if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true
  if (ip.startsWith('::ffff:')) return isPrivateAddress(ip.slice('::ffff:'.length))
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false
  const [a = 0, b = 0] = parts
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  return false
}

/** 极简 HTML → 文本：去脚本/样式/注释，块级标签转行，解码常见实体。 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(br|hr)\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre|blockquote|table|ul|ol)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
}
