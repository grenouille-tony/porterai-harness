#!/usr/bin/env node
/**
 * `npm start`：第一次自动安装/构建，然后启动 Web UI 并打开浏览器。
 * 之后同一条命令直接启动；工作区、模型、API key 在页面里配置。 
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const cli = join(root, 'dist', 'cli', 'main.js')

function run(command, args, label) {
  if (label !== undefined) console.log(`\n==> ${label}`)
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    // Windows 上不能直接 spawn npm.cmd（Node 会报 EINVAL），需要经由 shell。
    shell: process.platform === 'win32',
  })
  if (result.error !== undefined) {
    console.error(`无法执行 ${command}：${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (!existsSync(join(root, 'node_modules', 'typescript'))) {
  run(npm, ['install'], '第一次启动：安装依赖（只需要一次）')
}
if (!existsSync(cli)) {
  run(npm, ['run', 'build'], '第一次启动：构建（只需要一次）')
}

const result = spawnSync(process.execPath, [cli, 'start', ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
})
if (result.error !== undefined) {
  console.error(`启动失败：${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
