/**
 * PorterAI Harness · 大输出落盘（spill）
 *
 * 一次 `cat` 十万行、一次 `web_fetch` 整页 HTML，如果原样进上下文，这一轮之后的
 * **每一次**请求都要为它付钱，而且很快会撑爆窗口。
 *
 * `SpillRef` 三个字段：
 *   - `locator`：模型可见句柄（本地后端就是相对工作目录的路径）；
 *   - `bytes`：精确的 UTF-8 字节数；
 *   - `hint`：告诉模型怎么读回来。
 *
 * 消费方只渲染 locator + hint，**不解析 locator**——将来换对象存储时消费方不用改。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export interface SpillRef {
  locator: string
  bytes: number
  hint: string
}

export interface SpillRequest {
  cwd: string
  dir: string
  sessionId: string
  callId: string
  text: string
}

export function spillText(request: SpillRequest): SpillRef {
  const file = spillFilePath(request)
  writeFileSync(file, request.text, 'utf8')
  const rel = relative(request.cwd, file)
  const inside = rel !== '' && !rel.startsWith('..') && !rel.startsWith('/') && !rel.startsWith('\\')
  const locator = inside ? rel.replaceAll('\\', '/') : file
  return {
    locator,
    bytes: Buffer.byteLength(request.text, 'utf8'),
    hint: `完整内容已落盘（${locator}）。用 read_file 读取它，或用 grep 在该文件里搜索。`,
  }
}

/** Resolve the stable spill file path for one tool call; creates its directory. */
export function spillFilePath(
  request: Pick<SpillRequest, 'dir' | 'sessionId' | 'callId'>,
  suffix = '',
): string {
  const targetDir = join(request.dir, sanitize(request.sessionId))
  mkdirSync(targetDir, { recursive: true })
  return join(targetDir, `${sanitize(request.callId)}${suffix}.txt`)
}

/** 文件名只能是安全片段：callId 来自模型，不可信。 */
function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'spill'
}

/** 落盘目录（会话隔离），供 doctor 清理统计。 */
export function spillDirFor(stateDir: string): string {
  return resolve(stateDir, 'spill')
}
