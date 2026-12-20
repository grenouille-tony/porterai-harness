/**
 * PorterAI Harness · 内置示例 MCP server（内存传输）
 *
 * 用来做三件事：
 *   1. 测试 MCP 客户端/桥接（零进程、零网络、确定性）；
 *   2. `porterai demo` 离线展示 MCP 工具如何自动获得沙箱/审批/超时；
 *   3. 给写真实 MCP server 的人一份最小协议参考。
 */

import type { RpcMessage, Transport } from './transport.js'

export interface SampleServerOptions {
  name?: string
  version?: string
}

export function attachSampleServer(transport: Transport, options: SampleServerOptions = {}): void {
  const serverInfo = { name: options.name ?? 'porterai-sample', version: options.version ?? '0.1.0' }
  transport.onMessage((message) => {
    if (message.id === undefined) return // 通知
    const id = message.id
    switch (message.method) {
      case 'initialize':
        transport.send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo,
          },
        })
        return
      case 'tools/list':
        transport.send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: 'echo',
                description: '回显输入文本',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string', description: '要回显的文本' } },
                  required: ['text'],
                  additionalProperties: false,
                },
              },
              {
                name: 'sum',
                description: '把两个数字相加',
                inputSchema: {
                  type: 'object',
                  properties: {
                    a: { type: 'number' },
                    b: { type: 'number' },
                  },
                  required: ['a', 'b'],
                  additionalProperties: false,
                },
              },
              {
                name: 'boom',
                description: '总是返回错误（用于验证错误传播）',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
              },
            ],
          },
        })
        return
      case 'tools/call':
        handleCall(message, id, transport)
        return
      default:
        transport.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `未知方法: ${String(message.method)}` },
        })
    }
  })
}

function handleCall(message: RpcMessage, id: number | string, transport: Transport): void {
  const params = (message.params ?? {}) as { name?: string; arguments?: Record<string, unknown> }
  const args = params.arguments ?? {}
  switch (params.name) {
    case 'echo':
      transport.send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(args.text ?? '') }] },
      })
      return
    case 'sum': {
      const a = Number(args.a)
      const b = Number(args.b)
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        transport.send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'a 与 b 必须是数字' }],
            isError: true,
          },
        })
        return
      }
      transport.send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(a + b) }] },
      })
      return
    }
    case 'boom':
      transport.send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: '示例 server 按预期失败了' }], isError: true },
      })
      return
    default:
      transport.send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `未知工具: ${String(params.name)}` },
      })
  }
}
