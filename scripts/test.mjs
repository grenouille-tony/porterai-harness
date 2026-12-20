/**
 * 测试入口：按文件名顺序在同一进程内加载所有 `*.test.mjs`。
 *
 * 为什么不用 `node --test test`？
 *   - 它在部分受限环境里会为每个文件 spawn 子进程，遇到 EPERM 直接失败；
 *   - `--experimental-test-isolation=none` 是新版本 flag，Node 20 上不保证存在。
 *
 * 这些测试只依赖临时目录，不需要进程隔离；同进程加载更快、跨 Node 20/22 都可用。
 */

import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(root, 'test')
const files = readdirSync(testDir)
  .filter((file) => file.endsWith('.test.mjs'))
  .sort()

for (const file of files) {
  await import(pathToFileURL(join(testDir, file)).href)
}
