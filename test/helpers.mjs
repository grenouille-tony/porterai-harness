/**
 * 测试辅助：临时工作区 + 测试配置 + 常用断言数据。
 * 所有测试都跑在临时目录，不依赖本机 ~/.porterai 或项目配置。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../dist/core/config.js'

export function makeConfig(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-test-'))
  const loaded = loadConfig({ cwd: dir, isolated: true })
  const config = loaded.config
  Object.assign(config, {
    provider: 'mock',
    model: 'test-model',
    workspace: dir,
    stateDir: join(dir, '.porterai'),
    streaming: false,
    sessionFsync: false,
    instructions: [],
    skillsDirs: [],
    plugins: [],
    mcpServers: [],
    maxSteps: 8,
    toolTimeoutMs: 5000,
    approval: 'auto',
    sandbox: 'workspace-write',
    ignore: ['**/node_modules/**', '**/.git/**', '**/.porterai/**'],
  })
  return {
    dir,
    config,
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function collectEvents(session, type) {
  return session.events.filter((event) => event.type === type)
}

export function toolResults(session, name) {
  return session.events.filter((event) => event.type === 'tool/result' && (name === undefined || event.data.name === name))
}

export function lastToolResult(session, name) {
  return toolResults(session, name).at(-1)
}

export function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error('waitFor 超时'))
      }
    }, intervalMs)
  })
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
