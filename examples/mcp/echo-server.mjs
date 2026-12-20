#!/usr/bin/env node
/**
 * 示例 MCP server（stdio，零依赖）
 *
 * 协议：JSON-RPC 2.0，一行一条 JSON；日志只能写 stderr（stdout 是协议流）。
 *
 * 在 porterai.config.json 里这样接：
 *   "mcpServers": [
 *     { "name": "echo", "command": "node", "args": ["examples/mcp/echo-server.mjs"] }
 *   ]
 *
 * 接上后会出现 mcp__echo__echo / mcp__echo__now 两个工具，
 * 它们自动获得参数校验、沙箱、超时与大输出落盘。
 */

import { createInterface } from 'node:readline'

const serverInfo = { name: 'porterai-echo', version: '0.1.0' }
const tools = [
  {
    name: 'echo',
    description: '回显一段文本（示例工具）',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'now',
    description: '返回服务器当前时间（ISO 8601）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function text(id, value, isError = false) {
  send({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: String(value) }], ...(isError ? { isError: true } : {}) },
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    process.stderr.write(`ignoring non-JSON line: ${line.slice(0, 120)}\n`)
    return
  }
  if (message.id === undefined) return // notification

  switch (message.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo,
        },
      })
      return
    case 'tools/list':
      send({ jsonrpc: '2.0', id: message.id, result: { tools } })
      return
    case 'tools/call': {
      const params = message.params ?? {}
      const args = params.arguments ?? {}
      if (params.name === 'echo') {
        text(message.id, args.text ?? '')
        return
      }
      if (params.name === 'now') {
        text(message.id, new Date().toISOString())
        return
      }
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `unknown tool: ${params.name}` } })
      return
    }
    default:
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `unknown method: ${message.method}` } })
  }
})

rl.on('close', () => process.exit(0))
process.stderr.write('porterai-echo MCP server ready\n')
