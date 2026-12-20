/**
 * PorterAI Harness · MCP 客户端
 *
 * 只做三件事：initialize、列工具（处理分页）、调工具。协议细节（id 配对、超时、
 * 取消、子进程退出）都在这里；上层（bridge）只看到"有一批工具，可以 callTool"。
 *
 * 工程实现要点：
 *   - 支持**分页** `tools/list`（cursor）；
 *   - 每个请求都有超时，`callTool` 还能接整轮取消信号；
 *   - 连接断开时**拒绝挂起请求**，而不是让循环永远等下去。
 */

import { HarnessError } from '../../core/errors.js'
import type { RpcMessage, Transport } from './transport.js'

export interface McpToolDef {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

export interface McpServerInfo {
  name: string
  version?: string
}

export interface McpCallResult {
  text: string
  isError: boolean
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const PROTOCOL_VERSION = '2024-11-05'
const DEFAULT_TIMEOUT_MS = 60_000

export class McpClient {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly transport: Transport
  private readonly requestTimeoutMs: number
  readonly serverName: string
  private closed = false

  constructor(transport: Transport, serverName: string, options: { requestTimeoutMs?: number } = {}) {
    this.transport = transport
    this.serverName = serverName
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS
    transport.onMessage((message) => this.route(message))
    transport.onClose((reason) => this.closeWithError(new Error(`MCP 连接关闭：${reason}`)))
  }

  private route(message: RpcMessage): void {
    if (message.id === undefined) return // 通知：本实现不消费
    const id = Number(message.id)
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (message.error !== undefined) {
      entry.reject(
        new HarnessError('MCP_ERROR', `MCP 错误 ${message.error.code}: ${message.error.message}`, {
          details: { server: this.serverName },
        }),
      )
      return
    }
    entry.resolve(message.result)
  }

  private request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new HarnessError('MCP_ERROR', `MCP 连接已关闭：${this.serverName}`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new HarnessError('MCP_TIMEOUT', `MCP 请求超时（${this.serverName}/${method}，${this.requestTimeoutMs}ms）`))
      }, this.requestTimeoutMs)
      const onAbort = (): void => {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new HarnessError('MCP_ERROR', `MCP 请求已取消（${this.serverName}/${method}）`))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
        timer,
      })
      try {
        this.transport.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new HarnessError('MCP_ERROR', `发送 MCP 请求失败：${error instanceof Error ? error.message : String(error)}`))
      }
    })
  }

  private notify(method: string, params: unknown): void {
    this.transport.send({ jsonrpc: '2.0', method, params })
  }

  async initialize(): Promise<{ protocolVersion: string; serverInfo: McpServerInfo }> {
    const result = (await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'porterai-harness', version: '0.1.0' },
    })) as { protocolVersion?: string; serverInfo?: McpServerInfo }
    this.notify('notifications/initialized', {})
    return {
      protocolVersion: result.protocolVersion ?? PROTOCOL_VERSION,
      serverInfo: result.serverInfo ?? { name: this.serverName },
    }
  }

  async listTools(): Promise<McpToolDef[]> {
    const tools: McpToolDef[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const result = (await this.request('tools/list', cursor === undefined ? {} : { cursor })) as {
        tools?: McpToolDef[]
        nextCursor?: string
      }
      tools.push(...(result.tools ?? []))
      if (result.nextCursor === undefined || result.nextCursor === '') break
      cursor = result.nextCursor
    }
    return tools
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpCallResult> {
    const result = (await this.request('tools/call', { name, arguments: args }, options.signal)) as {
      content?: Array<{ type: string; text?: string }>
      isError?: boolean
    }
    const text = (result.content ?? [])
      .map((block) => (block.type === 'text' ? block.text ?? '' : `[${block.type}]`))
      .join('\n')
    return { text: text === '' ? '(无输出)' : text, isError: result.isError === true }
  }

  close(): void {
    this.closed = true
    this.closeWithError(new Error('MCP 客户端已关闭'))
    this.transport.close()
  }

  private closeWithError(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
      this.pending.delete(id)
    }
  }
}
