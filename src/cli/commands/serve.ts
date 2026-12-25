/**
 * CLI · serve：启动 Web UI（HTTP + SSE）
 *
 * 默认 127.0.0.1:5678；绑定非回环地址必须给 token（配置层已强制）。
 * 服务关闭时依次：断开 SSE → 关闭会话（释放文件锁）→ 关闭 MCP → 退出。
 */

import type { CliOptions } from '../args.js'
import { createApp, printError } from '../context.js'
import { startServer } from '../../server/server.js'
import { readServerSettings } from '../../core/config.js'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { ui } from '../ui.js'
import { join } from 'node:path'

function openBrowser(url: string): void {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch {
    // 浏览器打不开不影响服务；终端里仍会打印地址。
  }
}

const OPEN_REUSE_WAIT_MS = 1600

/** 等服务启动后短时间观察是否已有浏览器页面自动重连（SSE/心跳），避免重复开标签页。 */
async function waitForExistingPage(
  server: Awaited<ReturnType<typeof startServer>>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (server.hasActiveClients()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return server.hasActiveClients()
}

export async function commandServe(options: CliOptions): Promise<number> {
  if (options.workspace === undefined && process.env.PORTERAI_WORKSPACE === undefined) {
    const saved = readServerSettings()
    if (saved !== undefined && existsSync(saved.workspace)) options.workspace = saved.workspace
  }
  const context = await createApp(options)
  let server: Awaited<ReturnType<typeof startServer>> | undefined
  try {
    server = await startServer(context.app, {
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.token === undefined ? {} : { token: options.token }),
    })
    console.log(ui.bold('\nPorterAI Harness Web UI'))
    console.log(`  ${ui.cyan(server.url)}`)
    console.log(ui.dim(`  workspace ${context.config.workspace}`))
    console.log(ui.dim(`  sessions  ${join(context.config.stateDir, 'sessions')}`))
    if (context.config.provider === 'mock') console.log(ui.yellow('  离线模式：不会调用真实模型（--mock）'))
    console.log(ui.dim('\n  按 Ctrl+C 停止。浏览器打开上面的地址即可开始。'))
    if (options.open) {
      if (await waitForExistingPage(server, OPEN_REUSE_WAIT_MS)) {
        console.log(ui.dim('  检测到浏览器已有页面在线，跳过自动打开。'))
      } else {
        openBrowser(server.url)
        console.log(ui.dim(`  已尝试打开浏览器：${server.url}`))
      }
    }

    await new Promise<void>((resolve) => {
      const shutdown = (): void => {
        console.log(ui.dim('\n正在关闭...'))
        resolve()
      }
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
    })
    return 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      console.error(`${ui.red('✗')} 端口 ${options.port ?? context.config.server.port} 已被占用。换个端口：porterai serve --port 5679`)
      return 1
    }
    printError(error)
    return 1
  } finally {
    if (server !== undefined) await server.close()
    await context.app.close()
  }
}
