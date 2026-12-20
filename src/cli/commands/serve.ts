/**
 * CLI · serve：启动 Web UI（HTTP + SSE）
 *
 * 默认 127.0.0.1:5678；绑定非回环地址必须给 token（配置层已强制）。
 * 服务关闭时依次：断开 SSE → 关闭会话（释放文件锁）→ 关闭 MCP → 退出。
 */

import type { CliOptions } from '../args.js'
import { createApp, printError } from '../context.js'
import { startServer } from '../../server/server.js'
import { ui } from '../ui.js'
import { join } from 'node:path'

export async function commandServe(options: CliOptions): Promise<number> {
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
